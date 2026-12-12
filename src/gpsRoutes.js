'use strict';

const express = require('express');
const {
  getConnectedDevices,
  getDeviceState,
  sendDeviceCommand,
  sendRawDeviceCommand,
  isDeviceConnected,
  buildCantrackCommand,
  buildSecumoreCommand,
  sanitizeCommandString,
  updateDeviceState,
  deviceRegistry,
  deviceStates,
} = require('./gt06Server');
const {
  enqueueCommand,
  getQueuedCommands,
  cancelQueuedCommand,
  clearQueue,
  flushQueuedCommands,
} = require('./services/commandQueue');
const {
  createUser,
  findUserByEmailOrUsername,
  findUserByUsername,
  findUserById,
  deleteUser,
  updateUserPassword,
  saveDeletionOtp,
  getDeletionOtp,
  removeDeletionOtp,
  savePasswordResetOtp,
  getPasswordResetOtp,
  removePasswordResetOtp,
  registerNewDevice,
  getAllDevices,
  getDeviceByImei,
  getDevicesByUser,
  updateDeviceInfo,
  deleteDevice,
  getLocationHistory,
  getLocationHistoryCount,
  getCommandLogs,
  upsertDevice,
  saveLocationHistory,
  saveUserFcmToken,
  getUserFcmTokens,
  deleteUserFcmToken,
  getDeviceOwnerFcmTokens,
  getAppVersionConfig,
  getAllAppVersionConfigs,
  upsertAppVersionConfig,
  normalizePlatform,
} = require('./db/mysql');
const { fetchPlayStoreVersion } = require('./services/playStore');
const { sendAccountDeletionOtp, sendPasswordResetOtp, sendDuplicateDeviceRegistrationAlert } = require('./services/emailService');
const {
  sendDeviceAlarmNotification,
  sendDeviceStatusNotification,
  sendDeviceCommandConfirmNotification,
  sendPushNotification,
  getAlarmNotificationContent,
  getCommandConfirmNotificationContent,
} = require('./services/fcmService');

const VEHICLE_STATUS_TYPES = ['IGNITION_ON', 'IGNITION_OFF', 'DOOR_OPEN', 'DOOR_CLOSED'];
const { gpsEventEmitter } = require('./gpsEvents');
const {
  adminAuth,
  generateToken,
  verifyPassword,
  requireAdmin,
} = require('./adminAuth');
const { logger, getRecentLogs, clearRecentLogs } = require('./logger');

const router = express.Router();

/**
 * Check if the authenticated user has permission to view or control the specified IMEI.
 * - Admin: Can control and view all IMEIs.
 * - User: Can only control and view devices registered to their userId.
 */
async function checkDeviceAccess(imei, user) {
  if (!imei || !user) return false;
  if (user.role === 'admin') return true;

  const targetImei = String(imei).trim();

  // 1. Check in-memory state
  const memState = getDeviceState(targetImei);
  if (memState && memState.userId && String(memState.userId) === String(user.id)) {
    return true;
  }

  // 2. Check MySQL database record
  const dbDevice = await getDeviceByImei(targetImei);
  if (dbDevice && dbDevice.user_id && String(dbDevice.user_id) === String(user.id)) {
    return true;
  }

  return false;
}

/**
 * Middleware ensuring the requester has permission to access or command the device specified in req.params.imei.
 */
async function requireDeviceAccess(req, res, next) {
  const { imei } = req.params;
  const hasAccess = await checkDeviceAccess(imei, req.user);

  if (!hasAccess) {
    logger.warn('DEVICE_ACCESS_DENIED', {
      imei,
      userId: req.user?.id,
      username: req.user?.username,
      role: req.user?.role,
      path: req.path,
    });
    return res.status(403).json({
      success: false,
      error: `Forbidden: You do not have permission to control or view device ${imei}. Contact an administrator or register the device to your account.`,
    });
  }

  next();
}

// Helper to send command immediately or queue if device is sleeping/offline
async function dispatchOrQueue(imei, cmdCode, params = [], req, res, sendFn = sendDeviceCommand) {
  const result = await enqueueCommand(imei, cmdCode, params, {}, sendFn, isDeviceConnected);
  if (!result.success && !result.queued) {
    return res.status(500).json(result);
  }
  return res.json({
    success: true,
    queued: result.queued || false,
    message: result.message || `Command ${cmdCode} processed successfully for device ${imei}`,
    result,
  });
}

// ── 1. POST /api/gps/auth/register (User Registration with Email & Password) ─
router.post('/auth/register', async (req, res) => {
  const { email, password, name = '', phone = '', username = '', role = 'user' } = req.body || {};
  const userEmail = (email || username || '').trim().toLowerCase();

  if (!userEmail || !password) {
    return res.status(400).json({
      success: false,
      error: 'email and password are required',
    });
  }

  // Validate email format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(userEmail)) {
    return res.status(400).json({
      success: false,
      error: 'Please provide a valid email address',
    });
  }

  if (password.length < 6) {
    return res.status(400).json({
      success: false,
      error: 'Password must be at least 6 characters long',
    });
  }

  try {
    // Only admins can create another admin account
    const requestedRole = (role === 'admin' && req.user?.role === 'admin') ? 'admin' : 'user';
    const newUser = await createUser({
      email: userEmail,
      username: username ? username.trim().toLowerCase() : userEmail,
      password,
      name: name ? name.trim() : '',
      phone: phone ? phone.trim() : '',
      role: requestedRole,
    });

    const jwtToken = generateToken({
      id: newUser.id,
      email: newUser.email,
      username: newUser.username,
      name: newUser.name,
      role: newUser.role,
    });

    logger.info('USER_REGISTERED_SUCCESS', {
      userId: newUser.id,
      email: newUser.email,
      role: newUser.role,
      ip: req.socket.remoteAddress,
    });

    res.status(201).json({
      success: true,
      message: 'User registered successfully',
      token: jwtToken,
      auth: {
        type: 'Bearer',
        token: jwtToken,
        header: `Bearer ${jwtToken}`,
        expiresIn: '24h',
      },
      user: {
        id: newUser.id,
        email: newUser.email,
        username: newUser.username,
        name: newUser.name,
        phone: newUser.phone,
        role: newUser.role,
      },
    });
  } catch (err) {
    logger.warn('USER_REGISTRATION_FAILED', { email: userEmail, error: err.message });
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to register user',
    });
  }
});

// ── 2. POST /api/gps/auth/login (User & Admin Login) ──────────────────────────
router.post('/auth/login', async (req, res) => {
  const adminUser = (process.env.ADMIN_USER || process.env.GATEWAY_USERNAME || 'momohofficial@gmail.com').toLowerCase();
  const adminPwd  = process.env.ADMIN_PWD  || process.env.GATEWAY_PASSWORD || '@Samuel196';

  let user = req.body?.email || req.body?.username || req.body?.adminUser || req.body?.admin_user;
  let pwd  = req.body?.password || req.body?.adminPwd  || req.body?.admin_pwd;
  const isRememberMe = Boolean(
    req.body?.rememberMe === true ||
    req.body?.remember_me === true ||
    req.body?.rememberMe === 'true' ||
    req.body?.remember_me === 'true'
  );

  const authHeader = req.headers['authorization'];
  if ((!user || !pwd) && authHeader && authHeader.startsWith('Basic ')) {
    try {
      const credentials = Buffer.from(authHeader.substring(6), 'base64').toString('utf8');
      const colonIdx = credentials.indexOf(':');
      if (colonIdx !== -1) {
        user = credentials.substring(0, colonIdx);
        pwd  = credentials.substring(colonIdx + 1);
      }
    } catch (_) {}
  }

  if (!user || !pwd) {
    user = req.headers['x-admin-user'] || user;
    pwd  = req.headers['x-admin-pwd'] || pwd;
  }

  if (!user || !pwd) {
    return res.status(400).json({ success: false, error: 'email/username and password are required' });
  }

  const cleanIdentifier = String(user).trim().toLowerCase();

  // 1. Check MySQL / In-memory user store first
  const dbUser = await findUserByEmailOrUsername(cleanIdentifier);
  if (dbUser && verifyPassword(pwd, dbUser.password_hash)) {
    const jwtToken = generateToken({
      id: dbUser.id,
      email: dbUser.email,
      username: dbUser.username,
      name: dbUser.name,
      role: dbUser.role || 'user',
      rememberMe: isRememberMe,
    });
    logger.info('USER_LOGIN_SUCCESS', {
      user: dbUser.email || dbUser.username,
      role: dbUser.role,
      rememberMe: isRememberMe,
      ip: req.socket.remoteAddress,
    });

    return res.json({
      success: true,
      message: 'Authenticated successfully',
      token: jwtToken,
      auth: {
        type: 'Bearer',
        token: jwtToken,
        header: `Bearer ${jwtToken}`,
        expiresIn: isRememberMe ? '3650d' : '24h',
        rememberMe: isRememberMe,
      },
      user: {
        id: dbUser.id,
        email: dbUser.email,
        username: dbUser.username,
        name: dbUser.name,
        phone: dbUser.phone,
        role: dbUser.role,
      },
    });
  }

  // 2. Fallback: Check environment admin credentials
  if (cleanIdentifier === adminUser && pwd === adminPwd) {
    const jwtToken = generateToken({
      username: cleanIdentifier,
      email: cleanIdentifier,
      role: 'admin',
      rememberMe: isRememberMe,
    });
    const basicToken = Buffer.from(`${cleanIdentifier}:${pwd}`).toString('base64');
    logger.info('ADMIN_LOGIN_SUCCESS', {
      user: cleanIdentifier,
      rememberMe: isRememberMe,
      ip: req.socket.remoteAddress,
    });

    return res.json({
      success: true,
      message: 'Admin authenticated successfully',
      token: jwtToken,
      auth: {
        type: 'Bearer',
        token: jwtToken,
        header: `Bearer ${jwtToken}`,
        expiresIn: isRememberMe ? '3650d' : '24h',
        rememberMe: isRememberMe,
        basicToken,
      },
      user: {
        username: cleanIdentifier,
        email: cleanIdentifier,
        role: 'admin',
      },
    });
  }

  logger.warn('LOGIN_FAILED', { user, ip: req.socket.remoteAddress });
  return res.status(401).json({ success: false, error: 'Invalid username or password' });
});

// ── 3. POST /api/gps/auth/forgot-password & /api/gps/auth/reset-password ───────
/**
 * Two-Step Password Recovery Flow:
 *
 * Step 1: Request Reset Code (POST /forgot-password or POST /reset-password with verify: false)
 *   Body: { "email": "user@example.com" }
 *   Action: Generates 6-digit OTP code, stores for 15 mins, and sends email via SendGrid.
 *
 * Step 2: Set New Password (POST /reset-password with code & newPassword)
 *   Body: { "email": "user@example.com", "code": "123456", "newPassword": "newSecretPassword123" }
 *   Action: Validates OTP, updates password in database, and returns fresh JWT token.
 */
async function handleForgotPassword(req, res) {
  const { email, username } = req.body || {};
  const targetEmail = (email || username || '').trim().toLowerCase();

  if (!targetEmail) {
    return res.status(400).json({
      success: false,
      error: 'email is required to request a password reset code',
    });
  }

  // Validate email format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(targetEmail)) {
    return res.status(400).json({
      success: false,
      error: 'Please provide a valid email address',
    });
  }

  const user = await findUserByEmailOrUsername(targetEmail);
  if (!user) {
    return res.status(404).json({
      success: false,
      error: `No registered account found with email '${targetEmail}'.`,
    });
  }

  // Generate secure 6-digit random code
  const generatedCode = Math.floor(100000 + Math.random() * 900000).toString();

  // Save OTP in memory with 15-minute expiration
  savePasswordResetOtp(targetEmail, {
    code: generatedCode,
    expiresAt: Date.now() + 15 * 60 * 1000,
  });

  logger.info('PASSWORD_RESET_OTP_GENERATED', {
    email: targetEmail,
    ip: req.socket.remoteAddress,
  });

  // Dispatch email via SendGrid
  const emailSent = await sendPasswordResetOtp(targetEmail, generatedCode);

  return res.json({
    success: true,
    verify: false,
    email: targetEmail,
    message: 'A 6-digit verification code has been sent to your email. Please submit the code with your new password to reset your account.',
    expiresInMinutes: 15,
    emailDispatched: emailSent,
  });
}

async function handleResetPassword(req, res) {
  const {
    email,
    username,
    code = '',
    newPassword = '',
    password = '',
    verify = false,
  } = req.body || {};

  const targetEmail = (email || username || '').trim().toLowerCase();
  const cleanPassword = (newPassword || password || '').trim();
  const cleanCode = String(code || '').trim();

  // If called without code or newPassword, treat as Step 1 request
  if (!cleanCode && !cleanPassword && (!verify || verify === 'false')) {
    return handleForgotPassword(req, res);
  }

  if (!targetEmail) {
    return res.status(400).json({
      success: false,
      error: 'email is required',
    });
  }

  if (!cleanCode) {
    return res.status(400).json({
      success: false,
      error: '6-digit verification code (code) is required',
    });
  }

  if (!cleanPassword || cleanPassword.length < 6) {
    return res.status(400).json({
      success: false,
      error: 'newPassword is required and must be at least 6 characters long',
    });
  }

  const stored = getPasswordResetOtp(targetEmail);
  if (!stored) {
    return res.status(400).json({
      success: false,
      error: 'Verification code has expired or was not requested. Please request a new code.',
    });
  }

  if (String(stored.code).trim() !== cleanCode) {
    logger.warn('PASSWORD_RESET_INVALID_CODE', {
      email: targetEmail,
      attemptedCode: cleanCode,
      ip: req.socket.remoteAddress,
    });
    return res.status(400).json({
      success: false,
      error: 'Invalid verification code. Please check your email and try again.',
    });
  }

  const user = await findUserByEmailOrUsername(targetEmail);
  if (!user) {
    removePasswordResetOtp(targetEmail);
    return res.status(404).json({
      success: false,
      error: 'No registered account found with this email address.',
    });
  }

  try {
    // Update password in database and memory
    await updateUserPassword(user.id || targetEmail, cleanPassword);
    removePasswordResetOtp(targetEmail);

    logger.info('PASSWORD_RESET_SUCCESS', {
      email: targetEmail,
      userId: user.id,
      ip: req.socket.remoteAddress,
    });

    const jwtToken = generateToken({
      id: user.id,
      email: user.email,
      username: user.username,
      name: user.name,
      role: user.role || 'user',
    });

    return res.json({
      success: true,
      verify: true,
      message: 'Password has been reset successfully. You are now logged in.',
      token: jwtToken,
      auth: {
        type: 'Bearer',
        token: jwtToken,
        header: `Bearer ${jwtToken}`,
        expiresIn: '24h',
      },
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        name: user.name,
        phone: user.phone,
        role: user.role || 'user',
      },
    });
  } catch (err) {
    logger.error('PASSWORD_RESET_FAILED', { email: targetEmail, error: err.message });
    return res.status(500).json({
      success: false,
      error: 'Failed to reset password: ' + err.message,
    });
  }
}

router.post('/auth/forgot-password', handleForgotPassword);
router.post('/auth/reset-password', handleResetPassword);

// ── 3. POST /api/gps/auth/delete-account (2-Step Account Deletion Flow) ───────
/**
 * Two-Step Account Deletion Flow:
 *
 * Step 1: Request Deletion Code
 *   Body: { "email": "user@example.com", "reason": "No longer needed", "verify": false }
 *   Action: Validates user existence, generates 6-digit OTP code, stores code for 15 mins,
 *           and dispatches verification code email via SendGrid (SEND_API_KEY).
 *
 * Step 2: Confirm Deletion with Code
 *   Body: { "email": "user@example.com", "code": "123456", "verify": true, "reason": "..." }
 *   Action: Validates OTP code against email, permanently purges user account and all
 *           registered GPS trackers and location history.
 */
async function handleAccountDeletion(req, res) {
  const {
    email,
    username,
    reason = '',
    code = '',
    verify = false,
  } = req.body || {};

  const targetEmail = (email || username || req.user?.email || '').trim().toLowerCase();

  if (!targetEmail) {
    return res.status(400).json({
      success: false,
      error: 'email is required for account deletion',
    });
  }

  // Validate email format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(targetEmail)) {
    return res.status(400).json({
      success: false,
      error: 'Please provide a valid email address',
    });
  }

  const isVerifyStep = verify === true || verify === 'true' || Boolean(code && String(code).trim());

  // ── STEP 2: Verify OTP & Permanently Delete Account ──────────────────────────
  if (isVerifyStep) {
    const cleanCode = String(code).trim();
    if (!cleanCode) {
      return res.status(400).json({
        success: false,
        error: 'Verification code (code) is required when verify is true',
      });
    }

    const stored = getDeletionOtp(targetEmail);
    if (!stored) {
      return res.status(400).json({
        success: false,
        error: 'Verification code has expired or was not requested. Please request a new code.',
      });
    }

    if (String(stored.code).trim() !== cleanCode) {
      logger.warn('ACCOUNT_DELETION_INVALID_CODE', {
        email: targetEmail,
        attemptedCode: cleanCode,
        ip: req.socket.remoteAddress,
      });
      return res.status(400).json({
        success: false,
        error: 'Invalid verification code. Please check your email and try again.',
      });
    }

    // Verify user exists in database
    const user = await findUserByEmailOrUsername(targetEmail);
    if (!user) {
      removeDeletionOtp(targetEmail);
      return res.status(404).json({
        success: false,
        error: 'No registered account found with this email address.',
      });
    }

    try {
      // Permanently purge user account and all owned devices
      await deleteUser(user.id || targetEmail);
      removeDeletionOtp(targetEmail);

      logger.info('ACCOUNT_DELETION_CONFIRMED', {
        email: targetEmail,
        userId: user.id,
        reason: reason || stored.reason || 'None provided',
        ip: req.socket.remoteAddress,
      });

      return res.json({
        success: true,
        verify: true,
        message: 'Your account and all associated GPS devices and data have been permanently deleted.',
        email: targetEmail,
        deletedAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.error('ACCOUNT_DELETION_FAILED', { email: targetEmail, error: err.message });
      return res.status(500).json({
        success: false,
        error: 'Failed to complete account deletion: ' + err.message,
      });
    }
  }

  // ── STEP 1: Generate & Dispatch 6-Digit OTP via SendGrid ─────────────────────
  const user = await findUserByEmailOrUsername(targetEmail);
  if (!user) {
    return res.status(404).json({
      success: false,
      error: `No registered account found with email '${targetEmail}'.`,
    });
  }

  // Generate secure 6-digit random code
  const generatedCode = Math.floor(100000 + Math.random() * 900000).toString();

  // Store in memory OTP map with 15-minute expiration
  saveDeletionOtp(targetEmail, {
    code: generatedCode,
    reason: reason ? String(reason).trim() : '',
    expiresAt: Date.now() + 15 * 60 * 1000,
  });

  logger.info('ACCOUNT_DELETION_OTP_GENERATED', {
    email: targetEmail,
    ip: req.socket.remoteAddress,
  });

  // Dispatch email via SendGrid
  const emailSent = await sendAccountDeletionOtp(targetEmail, generatedCode, reason);

  return res.json({
    success: true,
    verify: false,
    email: targetEmail,
    message: 'A 6-digit verification code has been sent to your email. Please submit the code with verify: true to confirm permanent deletion.',
    expiresInMinutes: 15,
    emailDispatched: emailSent,
  });
}

router.post('/auth/delete-account', handleAccountDeletion);
router.post('/auth/account/delete', handleAccountDeletion);

// ── Mobile App Version Check (Public — no authentication) ────────────────────

/**
 * Parse a version string such as "v1.12.3-beta" into a numeric segment array [1, 12, 3].
 */
function parseVersion(version) {
  const cleaned = String(version || '').trim().replace(/^v/i, '').split(/[-+ ]/)[0];
  if (!cleaned) return null;
  const parts = cleaned.split('.').map((p) => parseInt(p, 10));
  if (parts.length === 0 || parts.some((n) => Number.isNaN(n))) return null;
  return parts;
}

/**
 * Compare two version strings. Returns -1 if a < b, 0 if equal, 1 if a > b, null if unparsable.
 */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;

  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i] || 0;
    const r = right[i] || 0;
    if (l < r) return -1;
    if (l > r) return 1;
  }
  return 0;
}

/**
 * GET /api/gps/app-version
 */
async function handleAppVersionCheck(req, res) {
  const source = { ...(req.query || {}), ...(req.body || {}) };
  const platform = normalizePlatform(req.params.platform || source.platform || source.os || source.deviceType || 'android');
  const installedVersion = String(
    source.version || source.installedVersion || source.appVersion || source.current_version || ''
  ).trim();
  const rawBuild = source.build || source.buildNumber || source.build_number || source.versionCode;
  const installedBuild = rawBuild === undefined || rawBuild === null || rawBuild === '' ? null : Number(rawBuild);

  try {
    const config = await getAppVersionConfig(platform);

    if (!config) {
      return res.status(404).json({
        success: false,
        error: `No version record configured for platform '${platform}'. Supported platforms: android, ios.`,
      });
    }

    let store = null;
    let storeError = null;
    if (platform === 'android' && config.packageName) {
      try {
        store = await fetchPlayStoreVersion(config.packageName);
      } catch (err) {
        storeError = err.message;
        logger.warn('PLAY_STORE_API_LOOKUP_FAILED', {
          packageName: config.packageName,
          error: err.message,
        });
      }
    }

    const currentVersion = (store && store.version) || config.latestVersion || null;
    const currentBuild = (store && store.build) || config.latestBuild || null;

    const updatePayload = {};
    if (store && store.version && store.version !== config.latestVersion) updatePayload.latestVersion = store.version;
    if (store && store.build && store.build !== config.latestBuild) updatePayload.latestBuild = store.build;
    if (Object.keys(updatePayload).length > 0) {
      await upsertAppVersionConfig(platform, updatePayload);
    }

    let forceUpgrade = false;
    let needsUpdate = false;

    if (installedVersion) {
      const vsMinimum = compareVersions(installedVersion, config.minimumVersion);
      if (vsMinimum !== null && vsMinimum < 0) forceUpgrade = true;

      const vsCurrent = compareVersions(installedVersion, currentVersion);
      if (vsCurrent !== null && vsCurrent < 0) needsUpdate = true;
    }

    if (Number.isFinite(installedBuild)) {
      if (Number.isFinite(config.minimumBuild) && installedBuild < config.minimumBuild) forceUpgrade = true;
      if (Number.isFinite(currentBuild) && installedBuild < currentBuild) needsUpdate = true;
    }

    if (forceUpgrade) needsUpdate = true;

    return res.json({
      success: true,
      platform,
      packageName: config.packageName || null,

      currentVersion,
      currentBuild,
      source: store && store.version ? 'google-play-api' : 'database',
      storeCheckedAt: store ? store.fetchedAt : null,
      storeError,

      minimumVersion: config.minimumVersion,
      minimumBuild: config.minimumBuild,

      installedVersion: installedVersion || null,
      installedBuild: Number.isFinite(installedBuild) ? installedBuild : null,

      forceUpgrade,
      needsUpdate,
    });

  } catch (err) {
    logger.error('APP_VERSION_CHECK_FAILED', { error: err.message });
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

/**
 * PUT /api/gps/app-version/minimum
 * Set the minimum supported version/build. Installs below either value get forceUpgrade: true.
 */
async function handleSetMinimumAppVersion(req, res) {
  const body = req.body || {};
  const platform = normalizePlatform(body.platform || 'android');

  if (platform !== 'android' && platform !== 'ios') {
    return res.status(400).json({ success: false, error: "platform must be 'android' or 'ios'" });
  }

  const hasVersion = body.minimumVersion !== undefined;
  const hasBuild = body.minimumBuild !== undefined;
  if (!hasVersion && !hasBuild) {
    return res.status(400).json({ success: false, error: 'Provide minimumVersion and/or minimumBuild' });
  }

  const updates = {};

  if (hasVersion) {
    const minimumVersion = String(body.minimumVersion || '').trim();
    if (!parseVersion(minimumVersion)) {
      return res.status(400).json({ success: false, error: 'minimumVersion must look like 1.4.0' });
    }
    updates.minimumVersion = minimumVersion;
  }

  if (hasBuild) {
    if (body.minimumBuild === null || body.minimumBuild === '') {
      updates.minimumBuild = null;
    } else {
      const minimumBuild = Number(body.minimumBuild);
      if (!Number.isInteger(minimumBuild) || minimumBuild < 0) {
        return res.status(400).json({ success: false, error: 'minimumBuild must be a non-negative integer or null' });
      }
      updates.minimumBuild = minimumBuild;
    }
  }

  try {
    const config = await upsertAppVersionConfig(platform, updates);
    logger.info('APP_MINIMUM_VERSION_UPDATED', { platform, ...updates, by: req.user?.username });
    return res.json({
      success: true,
      platform,
      minimumVersion: config.minimumVersion,
      minimumBuild: config.minimumBuild,
      updatedAt: config.updatedAt,
    });
  } catch (err) {
    logger.error('APP_MINIMUM_VERSION_UPDATE_FAILED', { platform, error: err.message });
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

/**
 * GET /api/gps/app-version/all
 * Stored version records for every platform. Does not call the Play Store.
 */
async function handleListAppVersions(_req, res) {
  try {
    const records = await getAllAppVersionConfigs();
    return res.json({ success: true, count: records.length, records });
  } catch (err) {
    logger.error('APP_VERSION_LIST_FAILED', { error: err.message });
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

// These sit above router.use(adminAuth) so the version check stays public; the admin
// routes authenticate themselves. Both are registered before '/app-version/:platform'
// so "minimum" and "all" are not treated as platform names.
router.put('/app-version/minimum', adminAuth, requireAdmin, handleSetMinimumAppVersion);
router.get('/app-version/all', adminAuth, requireAdmin, handleListAppVersions);

router.get('/app-version', handleAppVersionCheck);
router.put('/app-version', handleAppVersionCheck);
router.post('/app-version/check', handleAppVersionCheck);
router.get('/app-version/:platform', handleAppVersionCheck);
router.put('/app-version/:platform', handleAppVersionCheck);


// ── Apply Authentication to All Protected Endpoints ──────────────────────────
router.use(adminAuth);

// ── GET /api/gps/auth/me (Current User Profile) ───────────────────────────────
router.get('/auth/me', async (req, res) => {
  try {
    const rawUser = req.user || {};
    const identifier = rawUser.id || rawUser.email || rawUser.username || rawUser.sub;

    let dbUser = null;
    if (rawUser.id) {
      dbUser = await findUserById(rawUser.id);
    }
    if (!dbUser && (rawUser.email || rawUser.username || rawUser.sub)) {
      dbUser = await findUserByEmailOrUsername(rawUser.email || rawUser.username || rawUser.sub);
    }

    const userId = dbUser?.id || rawUser.id || identifier;

    let tokens = [];
    if (userId) {
      const userTokens = await getUserFcmTokens(userId);
      if (Array.isArray(userTokens)) {
        tokens = tokens.concat(userTokens);
      }
    }
    if (rawUser.id && rawUser.id !== userId) {
      const extra = await getUserFcmTokens(rawUser.id);
      if (Array.isArray(extra)) tokens = tokens.concat(extra);
    }
    if (rawUser.email && rawUser.email !== userId) {
      const extra = await getUserFcmTokens(rawUser.email);
      if (Array.isArray(extra)) tokens = tokens.concat(extra);
    }
    if (rawUser.username && rawUser.username !== userId) {
      const extra = await getUserFcmTokens(rawUser.username);
      if (Array.isArray(extra)) tokens = tokens.concat(extra);
    }
    if (rawUser.sub && rawUser.sub !== userId) {
      const extra = await getUserFcmTokens(rawUser.sub);
      if (Array.isArray(extra)) tokens = tokens.concat(extra);
    }

    const registeredTokens = Array.from(new Set(tokens.filter(Boolean)));

    return res.json({
      success: true,
      user: {
        ...rawUser,
        ...(dbUser ? {
          id: dbUser.id,
          email: dbUser.email,
          username: dbUser.username,
          name: dbUser.name || rawUser.name,
          phone: dbUser.phone || rawUser.phone,
          role: dbUser.role || rawUser.role,
        } : {}),
        registeredTokens,
      },
    });
  } catch (err) {
    logger.error('AUTH_ME_ERROR', { error: err.message });
    return res.json({
      success: true,
      user: {
        ...(req.user || {}),
        registeredTokens: [],
      },
    });
  }
});


// ── GET /api/gps/devices ──────────────────────────────────────────────────────
router.get('/devices', async (req, res) => {
  try {
    // 1. Fetch persistent devices from MySQL database
    const dbDevices = req.user?.role === 'admin'
      ? await getAllDevices()
      : await getDevicesByUser(req.user?.id);

    // 2. Map of in-memory active TCP sockets & states
    const memoryStates = new Map();
    for (const [imei, state] of deviceStates.entries()) {
      memoryStates.set(String(imei), {
        ...state,
        connected: deviceRegistry.has(imei),
      });
    }

    // 3. Merge database records with in-memory state
    const mergedMap = new Map();

    // Add all DB devices first
    for (const d of dbDevices) {
      const imei = String(d.imei);
      const memState = memoryStates.get(imei);
      const isAccOn = memState?.vehicleStatus?.accOn !== undefined
        ? memState.vehicleStatus.accOn
        : Boolean(d.acc_on);

      const loc = memState?.lastLocation ? { ...memState.lastLocation } : {
        latitude: d.last_latitude ? parseFloat(d.last_latitude) : null,
        longitude: d.last_longitude ? parseFloat(d.last_longitude) : null,
        speed_kmh: isAccOn ? (d.speed_kmh ? parseFloat(d.speed_kmh) : 0) : 0,
        direction: d.direction ? parseInt(d.direction, 10) : 0,
        gpsStatus: d.gps_status || 'A',
        timestamp: d.last_seen_at || null,
      };

      if (!isAccOn && loc) {
        loc.speed_kmh = 0;
        loc.speed_knots = 0;
      }

      mergedMap.set(imei, {
        imei,
        name: d.name || `Vehicle ${imei.slice(-4)}`,
        plateNumber: d.plate_number || d.plateNumber || '',
        simNumber: d.sim_number || d.simNumber || '',
        model: d.model || 'Cantrack G02',
        protocol: d.protocol || 'HQ',
        userId: d.user_id || d.userId || null,
        icon: d.icon || null,
        connected: memState ? memState.connected : Boolean(d.connected),
        lastSeenAt: memState?.lastActivityAt || d.last_seen_at || d.updated_at || null,
        lastLocation: loc,
        vehicleStatus: memState?.vehicleStatus || {
          accOn: isAccOn,
          isOilCut: Boolean(d.is_oil_cut),
          isBackupBattery: Boolean(d.is_backup_battery),
          gpsFixed: d.gps_status === 'A',
          doorOpen: false,
          alarms: [],
        },
      });
    }

    // Also include any in-memory devices not yet in DB (e.g. freshly connected)
    for (const [imei, memState] of memoryStates.entries()) {
      if (!mergedMap.has(imei)) {
        if (req.user?.role === 'admin' || (memState.userId && String(memState.userId) === String(req.user?.id))) {
          const isAccOn = memState?.vehicleStatus?.accOn !== undefined ? memState.vehicleStatus.accOn : true;
          const loc = memState.lastLocation ? { ...memState.lastLocation } : null;
          if (!isAccOn && loc) {
            loc.speed_kmh = 0;
            loc.speed_knots = 0;
          }
          mergedMap.set(imei, {
            ...memState,
            lastLocation: loc,
          });
        }
      }
    }

    const deviceList = Array.from(mergedMap.values());

    res.json({
      success: true,
      count: deviceList.length,
      devices: deviceList,
    });
  } catch (err) {
    logger.error('GET_DEVICES_ROUTE_ERROR', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/gps/devices (Register New Device) ────────────────────────────────
router.post('/devices', async (req, res) => {
  const {
    imei,
    name = '',
    plateNumber,
    plate_number,
    simNumber,
    sim_number,
    model = 'Cantrack G02',
    userId,
    user_id,
    protocol = 'HQ',
    icon = null,
  } = req.body || {};

  if (!imei || typeof imei !== 'string') {
    return res.status(400).json({ success: false, error: '15-digit imei is required' });
  }

  const cleanImei = imei.trim();
  if (!/^\d{11,16}$/.test(cleanImei)) {
    return res.status(400).json({ success: false, error: 'Invalid IMEI format. Must be numeric 11-16 digits.' });
  }

  const finalPlate = (plateNumber || plate_number || '').trim();
  const finalSim = (simNumber || sim_number || '').trim();
  const finalModel = (model || 'Cantrack G02').trim();
  const reqUserId = userId !== undefined ? userId : user_id;
  const finalIcon = icon !== undefined && icon !== null ? (typeof icon === 'string' ? icon.trim() : JSON.stringify(icon)) : null;

  // Non-admins can only register devices to themselves
  const assignedUserId = req.user?.role === 'admin' ? (reqUserId || req.user?.id || null) : req.user?.id;

  try {
    // 1. Prevent duplicate registration of the same IMEI
    const existingDevice = await getDeviceByImei(cleanImei);
    if (existingDevice) {
      const ownerUserId = existingDevice.user_id || existingDevice.userId;
      let ownerEmail = null;
      if (ownerUserId) {
        const owner = await findUserById(ownerUserId);
        ownerEmail = owner?.email || null;
      }

      const alertEmail = ownerEmail || process.env.ADMIN_USER || 'momohofficial@gmail.com';

      // Send security alert email to the registered owner in the background
      if (alertEmail) {
        sendDuplicateDeviceRegistrationAlert(alertEmail, {
          imei: cleanImei,
          deviceName: existingDevice.name || '',
          attemptedBy: req.user?.email || req.user?.username || 'Unknown User',
          ip: req.ip || req.socket?.remoteAddress || '',
          timestamp: new Date().toUTCString(),
        }).catch((e) => {
          logger.error('DUPLICATE_REGISTRATION_EMAIL_ALERT_ERROR', { imei: cleanImei, error: e.message });
        });
      }

      logger.warn('DEVICE_REGISTRATION_DUPLICATE_BLOCKED', {
        imei: cleanImei,
        ownerUserId,
        ownerEmail: alertEmail,
        attemptedByUserId: req.user?.id,
        attemptedByUsername: req.user?.username,
        ip: req.ip,
      });

      return res.status(409).json({
        success: false,
        error: 'IMEI number is registered already',
        message: 'IMEI number is registered already',
      });
    }

    const registered = await registerNewDevice({
      imei: cleanImei,
      name: name.trim() || `Vehicle ${cleanImei.slice(-4)}`,
      plateNumber: finalPlate,
      simNumber: finalSim,
      model: finalModel,
      protocol: protocol.trim() || 'HQ',
      icon: finalIcon,
      userId: assignedUserId,
      registeredBy: req.user?.username,
    });

    // Update in-memory state cache
    updateDeviceState(cleanImei, {
      imei: cleanImei,
      name: registered.name,
      plateNumber: registered.plateNumber,
      simNumber: registered.simNumber,
      model: registered.model,
      userId: registered.userId,
      protocol: registered.protocol,
      icon: registered.icon,
    });

    logger.info('DEVICE_REGISTERED', {
      imei: cleanImei,
      name: registered.name,
      plateNumber: registered.plateNumber,
      userId: assignedUserId,
      registeredBy: req.user?.username,
    });

    res.status(201).json({
      success: true,
      message: `Device ${cleanImei} registered successfully`,
      device: {
        ...registered,
        connected: isDeviceConnected(cleanImei),
      },
    });
  } catch (err) {
    logger.error('DEVICE_REGISTRATION_FAILED', { imei: cleanImei, error: err.message });
    return res.status(500).json({
      success: false,
      error: err.message || 'Failed to register device',
    });
  }
});

// ── GET /api/gps/devices/:imei ────────────────────────────────────────────────
router.get('/devices/:imei', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const memDevice = getDeviceState(imei);
  const dbDevice = await getDeviceByImei(imei);

  if (!memDevice && !dbDevice) {
    return res.status(404).json({
      success: false,
      error: `Device ${imei} not found in registry or database`,
      connected: false,
    });
  }

  const isConnected = isDeviceConnected(imei);
  const isAccOn = memDevice?.vehicleStatus?.accOn !== undefined
    ? memDevice.vehicleStatus.accOn
    : Boolean(dbDevice?.acc_on);

  const loc = memDevice?.lastLocation ? { ...memDevice.lastLocation } : (dbDevice?.last_latitude ? {
    latitude: parseFloat(dbDevice.last_latitude),
    longitude: parseFloat(dbDevice.last_longitude),
    speed_kmh: isAccOn ? (dbDevice.speed_kmh ? parseFloat(dbDevice.speed_kmh) : 0) : 0,
    speed_knots: isAccOn ? parseFloat(((dbDevice.speed_kmh || 0) / 1.852).toFixed(2)) : 0,
    direction: dbDevice.direction ? parseInt(dbDevice.direction, 10) : 0,
    gpsStatus: dbDevice.gps_status || 'A',
    timestamp: dbDevice.last_seen_at || null,
  } : null);

  if (!isAccOn && loc) {
    loc.speed_kmh = 0;
    loc.speed_knots = 0;
  }

  const device = {
    ...(memDevice || {}),
    imei: String(imei),
    name: dbDevice?.name || memDevice?.name || `Vehicle ${String(imei).slice(-4)}`,
    plateNumber: dbDevice?.plate_number || dbDevice?.plateNumber || memDevice?.plateNumber || '',
    simNumber: dbDevice?.sim_number || dbDevice?.simNumber || memDevice?.simNumber || '',
    model: dbDevice?.model || memDevice?.model || 'Cantrack G02',
    protocol: dbDevice?.protocol || memDevice?.protocol || 'HQ',
    userId: dbDevice?.user_id || dbDevice?.userId || memDevice?.userId || null,
    icon: dbDevice?.icon || memDevice?.icon || null,
    connected: isConnected,
    lastSeenAt: memDevice?.lastActivityAt || dbDevice?.last_seen_at || dbDevice?.updated_at || null,
    lastLocation: loc,
    vehicleStatus: memDevice?.vehicleStatus || {
      accOn: isAccOn,
      isOilCut: Boolean(dbDevice?.is_oil_cut),
      isBackupBattery: Boolean(dbDevice?.is_backup_battery),
      gpsFixed: dbDevice?.gps_status === 'A',
      doorOpen: false,
      alarms: [],
    },
  };

  res.json({ success: true, device });
});

// ── PUT /api/gps/devices/:imei (Update Device Metadata) ───────────────────────
router.put('/devices/:imei', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const {
    name,
    plateNumber,
    plate_number,
    simNumber,
    sim_number,
    model,
    userId,
    user_id,
    icon,
  } = req.body || {};

  const finalPlate = plateNumber !== undefined ? plateNumber : plate_number;
  const finalSim = simNumber !== undefined ? simNumber : sim_number;
  const reqUserId = userId !== undefined ? userId : user_id;
  const finalIcon = icon !== undefined ? (icon !== null && typeof icon === 'string' ? icon.trim() : icon) : undefined;

  // Non-admins cannot transfer device ownership
  const targetUserId = req.user?.role === 'admin' ? reqUserId : undefined;

  try {
    await updateDeviceInfo(imei, {
      name,
      plateNumber: finalPlate,
      simNumber: finalSim,
      model,
      userId: targetUserId,
      icon: finalIcon,
    });

    updateDeviceState(imei, {
      ...(name !== undefined ? { name } : {}),
      ...(finalPlate !== undefined ? { plateNumber: finalPlate } : {}),
      ...(finalSim !== undefined ? { simNumber: finalSim } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(targetUserId !== undefined ? { userId: targetUserId } : {}),
      ...(finalIcon !== undefined ? { icon: finalIcon } : {}),
    });

    logger.info('DEVICE_UPDATED', { imei, updates: req.body });
    res.json({
      success: true,
      message: `Device ${imei} updated successfully`,
      device: getDeviceState(imei),
    });
  } catch (err) {
    logger.error('DEVICE_UPDATE_FAILED', { imei, error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── DELETE /api/gps/devices/:imei (Delete Device & Purge All Records) ───────
router.delete('/devices/:imei', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const targetImei = String(imei).trim();

  try {
    // 1. Clear queued commands in Redis
    await clearQueue(targetImei).catch(() => {});

    // 2. Permanently purge from MySQL (devices, location_history, command_logs)
    await deleteDevice(targetImei);

    // 3. Destroy active TCP socket if connected
    const socket = deviceRegistry.get(targetImei);
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
    deviceRegistry.delete(targetImei);
    deviceStates.delete(targetImei);

    // 4. Emit event so real-time dashboards immediately remove device
    gpsEventEmitter.emit('gps:device_deleted', { imei: targetImei });

    logger.info('DEVICE_AND_RECORDS_DELETED', {
      imei: targetImei,
      deletedBy: req.user?.email || req.user?.username,
      role: req.user?.role,
    });

    res.json({
      success: true,
      message: `Device ${targetImei} and all its records (location history, command logs, queue) were deleted successfully.`,
      imei: targetImei,
    });
  } catch (err) {
    logger.error('DEVICE_DELETE_FAILED', { imei: targetImei, error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Unified Command Router: POST /api/gps/command/:imei/:cmd ──────────────────
router.post('/command/:imei/:cmd', requireDeviceAccess, async (req, res) => {
  const { imei, cmd } = req.params;
  const body = req.body || {};

  let cmdCode = cmd;
  let params = [];

  switch (cmd) {
    case 'cut_fuel':
    case 'cut-fuel':
    case 'stopoil':
    case 'cut_elec':
    case 'cut-elec':
    case 'stopelec': {
      cmdCode = 'S20';
      const isDynamic = body.dynamic !== undefined ? Boolean(body.dynamic) : (body.mode === 'dynamic' || body.long === true);
      params = Array.isArray(body.params) && body.params.length > 0
        ? body.params
        : (isDynamic ? [1, 3, 10, 3, 5, 5, 3, 5, 3, 5, 3, 5] : [1, 1]);
      break;
    }
    case 'resume_fuel':
    case 'resume-fuel':
    case 'restore-fuel':
    case 'restore_fuel':
    case 'supplyoil':
    case 'resume_elec':
    case 'resume-elec':
    case 'restore_elec':
    case 'restore-elec':
    case 'supplyelec':
      cmdCode = 'S20';
      params = [1, 0]; // C=1 (Static), time1=0 (Enable fuel)
      break;
    case 'restart':
    case 'reset':
    case 'begin':
      cmdCode = 'R1';
      params = [];
      break;
    case 'set_upload_interval':
    case 'set-upload-interval':
    case 'interval':
    case 'at':
      cmdCode = 'D1';
      params = [body.interval || body.intervalSeconds || 30];
      break;
    case 'set_tracker_mode':
    case 'set-tracker-mode':
    case 'tracker':
    case 'working_mode':
    case 'working-mode':
      cmdCode = 'WKMD';
      params = [body.mode !== undefined ? body.mode : 0];
      break;
    case 'set_apn':
    case 'set-apn':
      cmdCode = 'S24';
      params = [body.apn || '', body.username || body.apnUser || '', body.password || body.apnPassword || ''];
      break;
    case 'set_ip':
    case 'set-ip':
      cmdCode = 'S23';
      const rawIp = body.ip || '140.238.88.183';
      const ipParts = rawIp.includes(',') ? rawIp.split(',')[0].replace(/\./g, ',') : rawIp.replace(/\./g, ',');
      const port = body.port || (rawIp.includes(',') ? rawIp.split(',')[1] : '5022');
      params = [ipParts, port];
      break;
    case 'set_center_number':
    case 'set-center-number':
    case 'center':
      cmdCode = 'S2';
      params = [body.phoneNumber || body.number || ''];
      break;
    case 'set_sos_numbers':
    case 'set-sos-numbers':
    case 'admin':
    case 'set_admin':
      cmdCode = 'S3';
      params = Array.isArray(body.phoneNumbers || body.numbers)
        ? (body.phoneNumbers || body.numbers).slice(0, 5)
        : [(body.phoneNumber || body.number || '')];
      break;
    case 'set_speed_alarm':
    case 'set-speed-alarm':
    case 'speed':
    case 'overspeed':
      cmdCode = 'S33';
      params = [body.speedLimit || body.speed || 80];
      break;
    case 'clear_speed_alarm':
    case 'clear-speed-alarm':
    case 'nospeed':
      cmdCode = 'S33';
      params = [0];
      break;
    case 'set_geofence':
    case 'set-geofence':
    case 'geofence':
      cmdCode = 'S21';
      params = [body.radius || 1000, body.mode || 1];
      break;
    case 'clear_geofence':
    case 'clear-geofence':
      cmdCode = 'S21';
      params = [0, 1];
      break;
    case 'check_location':
    case 'check-location':
    case 'fast_locate':
    case 'fast-locate':
      cmdCode = 'D2';
      params = [body.seconds || body.openGpsSeconds || 180];
      break;
    case 'check_status':
    case 'check-status':
    case 'read_state':
    case 'read-state':
      cmdCode = 'S26';
      params = [0];
      break;
    case 'check_params':
    case 'check-params':
      cmdCode = 'S26';
      params = [1];
      break;
    case 'check_lbs':
    case 'check-lbs':
    case 'lbs_check':
    case 'lbs-check':
      cmdCode = 'S80';
      params = [body.baseNumber || body.baseCount || 3];
      break;
    case 'set_alarm_mode':
    case 'set-alarm-mode':
    case 'alarm_mode':
    case 'alarm-mode':
      cmdCode = 'S18';
      params = [body.mode !== undefined ? body.mode : 1];
      break;
    case 'set_alarm_type':
    case 'set-alarm-type':
    case 'alarm_type':
    case 'alarm-type':
      cmdCode = 'S19';
      params = [body.alarmType || 1, body.enable !== undefined ? (body.enable ? 1 : 0) : 1];
      break;
    case 'set_power_alarm':
    case 'set-power-alarm':
      cmdCode = 'S19';
      params = [0, 1];
      break;
    case 'clear_power_alarm':
    case 'clear-power-alarm':
      cmdCode = 'S19';
      params = [0, 0];
      break;
    case 'factory_reset':
    case 'factory-reset':
      cmdCode = 'S25';
      params = [];
      break;
    case 'change_password':
    case 'change-password':
    case 'password':
      cmdCode = 'S1';
      params = [body.oldPassword || '123456', body.newPassword || '000000'];
      break;
    case 'raw':
      cmdCode = sanitizeCommandString(body.rawCommand || body.command || body.raw || '');
      params = Array.isArray(body.params) ? body.params : [];
      return dispatchOrQueue(imei, cmdCode, params, req, res, sendRawDeviceCommand);
    default:
      cmdCode = cmd;
      params = Array.isArray(body.params) ? body.params : (body.param !== undefined ? [body.param] : []);
      break;
  }

  return dispatchOrQueue(imei, cmdCode, params, req, res);
});

// ── Specific Command Endpoints ────────────────────────────────────────────────
router.post('/devices/:imei/password', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { oldPassword = '123456', newPassword } = req.body || {};
  if (!newPassword) {
    return res.status(400).json({ success: false, error: 'newPassword is required' });
  }
  return dispatchOrQueue(imei, 'S1', [oldPassword, newPassword], req, res);
});

router.post('/devices/:imei/center-number', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { number } = req.body || {};
  if (!number) {
    return res.status(400).json({ success: false, error: 'number is required' });
  }
  return dispatchOrQueue(imei, 'S2', [number], req, res);
});

router.post('/devices/:imei/admin-numbers', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { numbers = [] } = req.body || {};
  const numList = Array.isArray(numbers) ? numbers : [numbers];
  if (numList.length === 0 || !numList[0]) {
    return res.status(400).json({ success: false, error: 'numbers array (up to 5 phone numbers) is required' });
  }
  return dispatchOrQueue(imei, 'S3', numList.slice(0, 5), req, res);
});

router.post('/devices/:imei/alarm-mode', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { mode = 0 } = req.body || {};
  return dispatchOrQueue(imei, 'S18', [mode], req, res);
});

router.post(['/devices/:imei/alarm-type', '/devices/:imei/alarm-types'], requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { alarmType = 0 } = req.body || {};
  const isEnabled = req.body?.enable !== undefined
    ? Boolean(req.body.enable)
    : (req.body?.enabled !== undefined ? Boolean(req.body.enabled) : true);
  return dispatchOrQueue(imei, 'S19', [alarmType, isEnabled ? 1 : 0], req, res);
});

router.post('/devices/:imei/cut-fuel', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const isDynamic = req.body?.dynamic !== undefined ? Boolean(req.body.dynamic) : (req.body?.mode === 'dynamic' || req.body?.long === true);
  const params = Array.isArray(req.body?.params) && req.body.params.length > 0
    ? req.body.params
    : (isDynamic ? [1, 3, 10, 3, 5, 5, 3, 5, 3, 5, 3, 5] : [1, 1]);
  return dispatchOrQueue(imei, 'S20', params, req, res);
});

router.post(['/devices/:imei/resume-fuel', '/devices/:imei/restore-fuel'], requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  return dispatchOrQueue(imei, 'S20', [1, 0], req, res);
});

router.post('/devices/:imei/geofence', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { radiusMeters = 1000, mode = 1 } = req.body || {};
  return dispatchOrQueue(imei, 'S21', [radiusMeters, mode], req, res);
});

router.post(['/devices/:imei/ip-port', '/devices/:imei/server-address'], requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { ip, port = 5022 } = req.body || {};
  if (!ip) {
    return res.status(400).json({ success: false, error: 'ip is required' });
  }
  const ipParts = ip.replace(/\./g, ',');
  return dispatchOrQueue(imei, 'S23', [ipParts, port], req, res);
});

router.post('/devices/:imei/apn', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { apn } = req.body || {};
  const username = req.body?.apnUser || req.body?.username || '';
  const password = req.body?.apnPassword || req.body?.password || '';
  if (!apn) {
    return res.status(400).json({ success: false, error: 'apn is required' });
  }
  return dispatchOrQueue(imei, 'S24', [apn, username, password], req, res);
});

router.post('/devices/:imei/factory-reset', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  return dispatchOrQueue(imei, 'S25', [], req, res);
});

router.post('/devices/:imei/read-state', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { queryType = 0 } = req.body || {};
  return dispatchOrQueue(imei, 'S26', [queryType], req, res);
});

router.post('/devices/:imei/overspeed', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { speedKmh = 0 } = req.body || {};
  return dispatchOrQueue(imei, 'S33', [speedKmh], req, res);
});

router.post('/devices/:imei/check-lbs', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const baseCount = req.body?.baseCount !== undefined ? req.body.baseCount : (req.body?.baseNumber || 3);
  return dispatchOrQueue(imei, 'S80', [baseCount], req, res);
});

router.post('/devices/:imei/interval', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { intervalSeconds = 30, interval = 30 } = req.body || {};
  const secs = parseInt(intervalSeconds || interval, 10) || 30;
  updateDeviceState(imei, { trackingInterval: secs });
  return dispatchOrQueue(imei, 'D1', [secs], req, res);
});

router.post('/devices/:imei/fast-locate', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { openGpsSeconds = 180 } = req.body || {};
  const seconds = parseInt(openGpsSeconds, 10) || 180;
  return dispatchOrQueue(imei, 'D2', [seconds], req, res);
});

router.post('/devices/:imei/restart', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  return dispatchOrQueue(imei, 'R1', [], req, res);
});

router.post('/devices/:imei/working-mode', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { mode = 0 } = req.body || {};
  return dispatchOrQueue(imei, 'WKMD', [mode], req, res);
});

router.post('/devices/:imei/raw', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const { command, rawCommand, raw, params = [] } = req.body || {};
  const cmdToSend = rawCommand || command || raw;
  if (!cmdToSend) {
    return res.status(400).json({ success: false, error: 'command or rawCommand is required (e.g. "*HQ,867232054850970,S20,130305,1,1#")' });
  }
  const cleanCmd = sanitizeCommandString(cmdToSend);
  return dispatchOrQueue(imei, cleanCmd, params, req, res, sendRawDeviceCommand);
});

// ── Queue Management Endpoints ───────────────────────────────────────────────
router.get('/devices/:imei/queue', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const queued = await getQueuedCommands(imei);
  res.json({
    success: true,
    imei,
    count: queued.length,
    queued,
  });
});

router.delete('/devices/:imei/queue/:commandId', requireDeviceAccess, async (req, res) => {
  const { imei, commandId } = req.params;
  const cancelled = await cancelQueuedCommand(imei, commandId);
  res.json({
    success: true,
    cancelled,
    message: cancelled ? `Cancelled queued command ${commandId}` : `Command ${commandId} not found in queue`,
  });
});

router.delete('/devices/:imei/queue', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  await clearQueue(imei);
  res.json({
    success: true,
    message: `Cleared all queued commands for device ${imei}`,
  });
});

// ── Historical Trajectory & Command Logs (MySQL) ────────────────────────────
async function handleGetLocationHistory(req, res) {
  const targetImei = (req.params.imei || req.query.imei || '').trim();

  if (!targetImei) {
    return res.status(400).json({
      success: false,
      error: 'Device IMEI is required. Specify it as /devices/:imei/history, /history/:imei, or ?imei=<IMEI>',
    });
  }

  const hasAccess = await checkDeviceAccess(targetImei, req.user);
  if (!hasAccess) {
    return res.status(403).json({
      success: false,
      error: `Forbidden: You do not have permission to view location history for device ${targetImei}.`,
    });
  }

  const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 1000);
  const offset = req.query.offset !== undefined
    ? Math.max(parseInt(req.query.offset, 10) || 0, 0)
    : (req.query.page ? Math.max((parseInt(req.query.page, 10) || 1) - 1, 0) * limit : 0);
  const page = Math.floor(offset / limit) + 1;

  const since = req.query.since || req.query.from || req.query.startDate || null;
  const until = req.query.until || req.query.to || req.query.endDate || null;
  const order = (req.query.order || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

  const [history, total] = await Promise.all([
    getLocationHistory(targetImei, {
      limit,
      offset,
      since,
      until,
      order,
    }),
    getLocationHistoryCount(targetImei, { since, until }),
  ]);

  const totalPages = Math.ceil(total / limit);

  return res.json({
    success: true,
    imei: targetImei,
    count: history.length,
    total,
    pagination: {
      limit,
      offset,
      page,
      totalPages: totalPages || (history.length > 0 ? 1 : 0),
      hasMore: offset + history.length < total,
    },
    filter: {
      since: since || undefined,
      until: until || undefined,
      order,
    },
    history,
  });
}

router.get('/devices/:imei/history', handleGetLocationHistory);
router.get('/history/:imei', handleGetLocationHistory);
router.get('/history', handleGetLocationHistory);

router.get('/devices/:imei/command-logs', requireDeviceAccess, async (req, res) => {
  const { imei } = req.params;
  const limit = parseInt(req.query.limit || '50', 10);
  const logs = await getCommandLogs(imei, limit);
  res.json({
    success: true,
    imei,
    count: logs.length,
    logs,
  });
});

// ── GET /api/gps/logs (Server & TCP Logs - Admin Only) ─────────────────────────
router.get('/logs', requireAdmin, (req, res) => {
  const limit = parseInt(req.query.limit || '200', 10);
  const level = req.query.level || null;
  const logs = getRecentLogs(limit, level);

  res.json({
    success: true,
    count: logs.length,
    logs,
  });
});

// ── DELETE /api/gps/logs (Clear Log Buffer - Admin Only) ───────────────────────
router.delete('/logs', requireAdmin, (_req, res) => {
  clearRecentLogs();
  res.json({
    success: true,
    message: 'Server log buffer cleared successfully',
  });
});

// ── Simulation Engine: POST /api/gps/simulate or /api/gps/devices/:imei/simulate
async function handleSimulateTelemetry(req, res) {
  const targetImei = (req.params.imei || req.body?.imei || req.query?.imei || '867232054850970').trim();

  // Validate user access
  const hasAccess = await checkDeviceAccess(targetImei, req.user);
  if (!hasAccess) {
    return res.status(403).json({
      success: false,
      error: `Forbidden: You do not have permission to simulate telemetry for device ${targetImei}`,
    });
  }

  const {
    accOn = true,
    speed = 42.5,
    speed_kmh = speed,
    latitude = 4.888188,
    longitude = 6.913182,
    direction = 170,
    batteryLevel = 100,
    steps = 1,
    delayMs = 1000,
  } = req.body || {};

  const numSteps = Math.min(Math.max(parseInt(steps, 10) || 1, 1), 50);
  const baseLat = parseFloat(latitude) || 4.888188;
  const baseLng = parseFloat(longitude) || 6.913182;
  const currentSpeed = parseFloat(speed_kmh !== undefined ? speed_kmh : speed) || 42.5;
  const currentDir = parseFloat(direction) || 170;
  const isAccOn = accOn !== undefined ? Boolean(accOn) : true;

  const generatedPoints = [];

  for (let i = 0; i < numSteps; i++) {
    const ts = new Date(Date.now() + i * 10000);
    const dateStr = ts.toISOString().replace('T', ' ').replace('Z', ' UTC');
    const timeFormatted = ts.toISOString().slice(11, 19).replace(/:/g, ''); // HHMMSS
    const dateFormatted = ts.toISOString().slice(8, 10) + ts.toISOString().slice(5, 7) + ts.toISOString().slice(2, 4); // DDMMYY

    // Calculate small trajectory drift along heading for multi-step simulation
    const rad = (currentDir * Math.PI) / 180;
    const latOffset = (i * 0.00015 * Math.cos(rad));
    const lngOffset = (i * 0.00015 * Math.sin(rad));

    const ptLat = Number((baseLat + latOffset).toFixed(6));
    const ptLng = Number((baseLng + lngOffset).toFixed(6));

    // Convert decimal lat/lng to NMEA format (DDMM.MMMM) for raw string simulation
    const latDeg = Math.floor(Math.abs(ptLat));
    const latMin = ((Math.abs(ptLat) - latDeg) * 60).toFixed(4).padStart(7, '0');
    const nmeaLat = `${String(latDeg).padStart(2, '0')}${latMin}`;

    const lngDeg = Math.floor(Math.abs(ptLng));
    const lngMin = ((Math.abs(ptLng) - lngDeg) * 60).toFixed(4).padStart(7, '0');
    const nmeaLng = `${String(lngDeg).padStart(3, '0')}${lngMin}`;

    const knots = (currentSpeed / 1.852).toFixed(2);
    const equStatusHex = isAccOn ? 'FFFFFBFF' : 'FFFFF7FF';

    // Raw Cantrack HQ packet: *HQ,IMEI,V1,HHMMSS,A,lat,N,lng,E,speed,dir,DDMMYY,status#
    const rawAscii = `*HQ,${targetImei},V1,${timeFormatted},A,${nmeaLat},N,${nmeaLng},E,${knots},${Math.round(currentDir)},${dateFormatted},${equStatusHex}#`;

    const point = {
      protocol: 'HQ',
      cmd: 'V1',
      imei: targetImei,
      remote: 'simulation:virtual',
      latitude: ptLat,
      longitude: ptLng,
      speed: currentSpeed,
      speed_knots: parseFloat(knots),
      speed_kmh: currentSpeed,
      direction: currentDir,
      gpsStatus: 'A',
      accOn: isAccOn,
      isBackupBattery: false,
      isOilCut: false,
      equStatusHex,
      batteryLevel: parseInt(batteryLevel, 10) || 100,
      timestamp: dateStr,
      connected: true,
      lastSeen: ts.toISOString(),
      raw_hex: Buffer.from(rawAscii, 'ascii').toString('hex'),
      raw_ascii: rawAscii,
    };

    // 1. Update in-memory runtime cache for real-time live map & socket state
    updateDeviceState(targetImei, point);

    // 2. Log events (marked as simulated) for server stream
    logger.info('HQ_RAW', {
      remote: 'simulation:virtual',
      ascii: rawAscii,
      hex: Buffer.from(rawAscii, 'ascii').toString('hex'),
      simulated: true,
    });

    logger.info('HQ_GPS_UPDATE', {
      ...point,
      simulated: true,
    });

    // 3. Emit real-time event to WebSockets & connected clients (in-memory test broadcast only)
    gpsEventEmitter.emit('gps:update', point);

    generatedPoints.push(point);
  }

  res.json({
    success: true,
    message: `Simulated car ${isAccOn ? 'IGNITION ON (Driving)' : 'IGNITION OFF (Parked)'} telemetry successfully for device ${targetImei} (in-memory test only; database & Redis untouched)`,
    simulated: true,
    imei: targetImei,
    accOn: isAccOn,
    pointsCount: generatedPoints.length,
    latestTelemetry: generatedPoints[generatedPoints.length - 1],
    points: generatedPoints,
  });
}

// ── Continuous Coordinate Array Route Simulator (In-Memory Testing) ───────────
const activeSimulations = new Map(); // imei -> { timer, isRunning, currentIndex, totalPoints, intervalMs }

function stopTripSimulation(imei) {
  const cleanImei = String(imei || '').trim();
  const sim = activeSimulations.get(cleanImei);
  if (sim && sim.timer) {
    clearInterval(sim.timer);
    activeSimulations.delete(cleanImei);
    logger.info('GPS_TRIP_SIMULATION_STOPPED', { imei: cleanImei });
    return true;
  }
  return false;
}

function handleSimulateTrip(req, res) {
  // Support both object wrapper { imei, coordinates: [...] } and raw array in body [...]
  const bodyIsArray = Array.isArray(req.body);
  const rawCoords = bodyIsArray
    ? req.body
    : (req.body?.coordinates || req.body?.coords || req.body?.points || req.body?.path || req.body?.items || req.body?.telemetry || []);

  const firstItemImei = Array.isArray(rawCoords) && rawCoords[0]?.imei ? String(rawCoords[0].imei).trim() : '';
  const targetImei = (req.params?.imei || (!bodyIsArray ? (req.body?.imei || req.body?.deviceImei) : '') || firstItemImei || '').trim();

  let intervalMs = 10000;
  if (!bodyIsArray && req.body?.intervalMs) {
    intervalMs = parseInt(req.body.intervalMs, 10);
  } else if (!bodyIsArray && req.body?.intervalSeconds) {
    intervalMs = parseInt(req.body.intervalSeconds, 10) * 1000;
  } else if (req.query?.intervalMs) {
    intervalMs = parseInt(req.query.intervalMs, 10);
  } else if (req.query?.intervalSeconds) {
    intervalMs = parseInt(req.query.intervalSeconds, 10) * 1000;
  }
  if (isNaN(intervalMs) || intervalMs < 100) intervalMs = 10000;

  const isLoop = Boolean(!bodyIsArray && (req.body?.loop === true || req.body?.loop === 'true'));
  const defaultSpeed = parseFloat((!bodyIsArray && (req.body?.speed || req.body?.speedKmh)) || 40);
  const defaultAccOn = (!bodyIsArray && req.body?.accOn !== undefined) ? Boolean(req.body.accOn) : true;

  if (!targetImei) {
    return res.status(400).json({
      success: false,
      error: 'imei is required (either in URL, body.imei, or inside each coordinate object)',
    });
  }

  if (!Array.isArray(rawCoords) || rawCoords.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'coordinates must be a non-empty array of telemetry objects or [latitude, longitude] pairs',
    });
  }

  // Parse and normalize coordinate items
  const normalizedCoords = [];
  for (let i = 0; i < rawCoords.length; i++) {
    const item = rawCoords[i];
    let lat, lon;
    let speed = defaultSpeed;
    let speedKnots = 0;
    let speedKmh = defaultSpeed;
    let heading = 0;
    let accOn = defaultAccOn;
    let gpsStatus = 'A';
    let isBackupBattery = false;
    let isOilCut = false;
    let equStatusHex = 'FFFFFBFF';
    let timestamp = '';
    let rawObj = {};

    if (Array.isArray(item)) {
      if (item.length >= 2) {
        lat = parseFloat(item[0]);
        lon = parseFloat(item[1]);
      }
    } else if (typeof item === 'object' && item !== null) {
      rawObj = item;
      lat = parseFloat(item.latitude !== undefined ? item.latitude : item.lat);
      lon = parseFloat(item.longitude !== undefined ? item.longitude : (item.lon !== undefined ? item.lon : item.lng));

      if (item.speed_kmh !== undefined) speedKmh = parseFloat(item.speed_kmh);
      else if (item.speed !== undefined) speedKmh = parseFloat(item.speed);
      else if (item.speedKmh !== undefined) speedKmh = parseFloat(item.speedKmh);

      if (item.speed_knots !== undefined) speedKnots = parseFloat(item.speed_knots);
      else speedKnots = parseFloat((speedKmh / 1.852).toFixed(2));

      if (item.direction !== undefined) heading = parseInt(item.direction, 10) || 0;
      else if (item.heading !== undefined) heading = parseInt(item.heading, 10) || 0;

      if (item.accOn !== undefined) accOn = Boolean(item.accOn);
      if (item.gpsStatus) gpsStatus = String(item.gpsStatus).trim();
      if (item.isBackupBattery !== undefined) isBackupBattery = Boolean(item.isBackupBattery);
      if (item.isOilCut !== undefined) isOilCut = Boolean(item.isOilCut);
      if (item.equStatusHex) equStatusHex = String(item.equStatusHex).trim();
      if (item.timestamp) timestamp = String(item.timestamp).trim();
    }

    if (!isNaN(lat) && !isNaN(lon)) {
      // Auto compute heading between successive points if not explicitly specified
      if (heading === 0 && normalizedCoords.length > 0) {
        const prev = normalizedCoords[normalizedCoords.length - 1];
        const dLat = lat - prev.latitude;
        const dLon = lon - prev.longitude;
        const angle = Math.atan2(dLon, dLat) * (180 / Math.PI);
        heading = Math.round((angle + 360) % 360);
      }

      normalizedCoords.push({
        ...rawObj,
        latitude: parseFloat(lat.toFixed(6)),
        longitude: parseFloat(lon.toFixed(6)),
        speed: speedKmh,
        speed_knots: isNaN(speedKnots) ? 0 : speedKnots,
        speed_kmh: isNaN(speedKmh) ? 0 : speedKmh,
        direction: heading,
        gpsStatus,
        accOn,
        isBackupBattery,
        isOilCut,
        equStatusHex,
        timestamp,
      });
    }
  }

  if (normalizedCoords.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'No valid latitude/longitude coordinates could be parsed from input array',
    });
  }

  // Stop any ongoing simulation for this device
  stopTripSimulation(targetImei);

  // Emit virtual connection status
  gpsEventEmitter.emit('gps:connected', {
    imei: targetImei,
    connected: true,
    protocol: 'HQ',
    remote: 'simulation:virtual',
    timestamp: new Date().toISOString(),
    isSimulation: true,
  });

  let currentIndex = 0;

  function broadcastNextPoint() {
    if (currentIndex >= normalizedCoords.length) {
      if (isLoop) {
        currentIndex = 0;
      } else {
        stopTripSimulation(targetImei);
        gpsEventEmitter.emit('gps:simulation_finished', {
          imei: targetImei,
          totalPoints: normalizedCoords.length,
          timestamp: new Date().toISOString(),
        });
        logger.info('GPS_TRIP_SIMULATION_COMPLETED', {
          imei: targetImei,
          totalPoints: normalizedCoords.length,
        });
        return;
      }
    }

    const pt = normalizedCoords[currentIndex];
    const now = new Date();
    const formattedTs = pt.timestamp || (now.toISOString().replace('T', ' ').substring(0, 19) + ' UTC');

    const payload = {
      id: pt.id || `${Date.now()}_sim${currentIndex}`,
      ts: pt.ts || now.toISOString(),
      level: pt.level || 'INFO',
      event: 'HQ_GPS_UPDATE',
      protocol: pt.protocol || 'HQ',
      cmd: pt.cmd || 'V1',
      imei: targetImei,
      remote: pt.remote || 'simulation:virtual',
      latitude: pt.latitude,
      longitude: pt.longitude,
      speed: pt.speed !== undefined ? pt.speed : pt.speed_kmh,
      speed_knots: pt.speed_knots,
      speed_kmh: pt.speed_kmh,
      direction: pt.direction || 0,
      gpsStatus: pt.gpsStatus || 'A',
      accOn: pt.accOn,
      isBackupBattery: pt.isBackupBattery,
      isOilCut: pt.isOilCut,
      equStatusHex: pt.equStatusHex,
      timestamp: formattedTs,
      isSimulation: true,
      step: currentIndex + 1,
      totalSteps: normalizedCoords.length,
    };

    // 1. Update in-memory device state cache (for instant GET /devices/:imei queries)
    updateDeviceState(targetImei, {
      lastLocation: {
        latitude: pt.latitude,
        longitude: pt.longitude,
        speed_kmh: pt.speed_kmh,
        speed_knots: pt.speed_knots,
        direction: pt.direction || 0,
        gpsStatus: pt.gpsStatus || 'A',
        timestamp: formattedTs,
      },
      vehicleStatus: {
        accOn: pt.accOn,
        isOilCut: pt.isOilCut,
        isBackupBattery: pt.isBackupBattery,
        gpsFixed: pt.gpsStatus === 'A',
        alarms: [],
      },
      connected: true,
      lastActivityAt: now.toISOString(),
    });

    // 2. Stream live update to WebSockets (Socket.io room for device IMEI + admin 'all' room)
    // Note: saveLocationHistory is intentionally omitted so database remains untouched!
    gpsEventEmitter.emit('gps:update', payload);

    logger.info('GPS_TRIP_SIMULATION_TICK', {
      imei: targetImei,
      step: `${currentIndex + 1}/${normalizedCoords.length}`,
      lat: pt.latitude,
      lon: pt.longitude,
      speed_kmh: pt.speed_kmh,
      accOn: pt.accOn,
    });

    currentIndex++;
  }

  // Immediately send the first coordinate
  broadcastNextPoint();

  // Schedule subsequent coordinate emissions at the configured interval
  const timer = setInterval(broadcastNextPoint, intervalMs);
  activeSimulations.set(targetImei, {
    timer,
    isRunning: true,
    totalPoints: normalizedCoords.length,
    intervalMs,
    loop: isLoop,
    startedAt: new Date().toISOString(),
  });

  logger.info('GPS_TRIP_SIMULATION_STARTED', {
    imei: targetImei,
    totalPoints: normalizedCoords.length,
    intervalMs,
    loop: isLoop,
  });

  return res.json({
    success: true,
    message: `Trip simulation started for device ${targetImei}. Coordinates are streaming live to 'gps:update' every ${intervalMs}ms. Database remains completely untouched.`,
    imei: targetImei,
    totalPoints: normalizedCoords.length,
    intervalMs,
    loop: isLoop,
    firstPoint: normalizedCoords[0],
    lastPoint: normalizedCoords[normalizedCoords.length - 1],
  });
}

function handleStopSimulateTrip(req, res) {
  const targetImei = (req.params?.imei || req.body?.imei || req.body?.deviceImei || '').trim();
  if (!targetImei) {
    return res.status(400).json({
      success: false,
      error: 'imei is required to stop trip simulation',
    });
  }

  const wasStopped = stopTripSimulation(targetImei);
  return res.json({
    success: true,
    message: wasStopped
      ? `Trip simulation stopped for device ${targetImei}.`
      : `No active trip simulation was running for device ${targetImei}.`,
    imei: targetImei,
    wasRunning: wasStopped,
  });
}

// ── Test Socket Emitter for Mobile & Web App Testing ───────────────────────────
function handleTestEmit(req, res) {
  const targetImei = (req.params?.imei || req.body?.imei || req.query?.imei || '867232054850970').toString().trim();
  const rawAlarms = req.body?.alarms || req.body?.alarm || req.query?.alarms || req.query?.alarm;
  
  let alarms = [];
  if (Array.isArray(rawAlarms)) {
    alarms = rawAlarms.map((a) => String(a).trim().toUpperCase());
  } else if (typeof rawAlarms === 'string' && rawAlarms.trim()) {
    alarms = rawAlarms.split(',').map((a) => a.trim().toUpperCase());
  }

  const isAccOn = req.body?.accOn !== undefined ? Boolean(req.body.accOn) : true;
  const isOilCut = req.body?.isOilCut !== undefined ? Boolean(req.body.isOilCut) : false;
  const isBackupBattery = req.body?.isBackupBattery !== undefined ? Boolean(req.body.isBackupBattery) : false;
  const doorOpen = req.body?.doorOpen !== undefined ? Boolean(req.body.doorOpen) : false;

  const lat = req.body?.latitude !== undefined ? parseFloat(req.body.latitude) : 4.898115;
  const lon = req.body?.longitude !== undefined ? parseFloat(req.body.longitude) : 6.907373;
  const speed = req.body?.speed_kmh !== undefined ? parseFloat(req.body.speed_kmh) : (req.body?.speed !== undefined ? parseFloat(req.body.speed) : (isAccOn ? 45.0 : 0.0));
  const dir = req.body?.direction !== undefined ? parseInt(req.body.direction, 10) : 160;
  const gpsStatus = req.body?.gpsStatus || 'A';

  const nowIso = new Date().toISOString();
  const nowUtc = nowIso.replace('T', ' ').replace('Z', ' UTC').substring(0, 19) + ' UTC';

  const vehicleStatus = {
    raw: 'FFFFFBFF',
    accOn: isAccOn,
    gpsFixed: gpsStatus === 'A',
    isBackupBattery,
    isOilCut,
    doorOpen,
    alarms,
  };

  const payload = {
    event: 'HQ_GPS_UPDATE',
    protocol: 'HQ',
    cmd: 'V1',
    imei: targetImei,
    remote: 'simulation:test_api',
    latitude: lat,
    longitude: lon,
    speed,
    speed_knots: parseFloat((speed / 1.852).toFixed(2)),
    speed_kmh: speed,
    direction: dir,
    gpsStatus,
    accOn: isAccOn,
    isBackupBattery,
    isOilCut,
    doorOpen,
    alarms: alarms.length > 0 ? alarms : undefined,
    equStatusHex: 'FFFFFBFF',
    timestamp: nowUtc,
    isTestEmit: true,
  };

  // 1. Update in-memory state cache
  updateDeviceState(targetImei, {
    connected: true,
    lastLocation: {
      latitude: lat,
      longitude: lon,
      speed_kmh: speed,
      speed_knots: parseFloat((speed / 1.852).toFixed(2)),
      direction: dir,
      gpsStatus,
      timestamp: nowUtc,
    },
    vehicleStatus,
    lastActivityAt: nowIso,
  });

  // 2. Emit to live socket streams
  const emittedEvents = ['gps:update'];
  gpsEventEmitter.emit('gps:update', payload);

  if (alarms.length > 0) {
    emittedEvents.push('gps:alarm');
    gpsEventEmitter.emit('gps:alarm', payload);

    // Also trigger FCM Push Notification in background
    const devState = getDeviceState(targetImei);
    const devName = devState?.name || '';
    for (const alarmType of alarms) {
      sendDeviceAlarmNotification({
        imei: targetImei,
        deviceName: devName,
        alarmType,
        latitude: lat,
        longitude: lon,
        speed,
        timestamp: nowUtc,
      }).catch(() => {});
    }
  }

  // Simulate ignition / door changes: statusType=IGNITION_ON|IGNITION_OFF|DOOR_OPEN|DOOR_CLOSED (comma-separated ok)
  const rawStatus = req.body?.statusType || req.query?.statusType;
  const statusTypes = (Array.isArray(rawStatus) ? rawStatus : String(rawStatus || '').split(','))
    .map((t) => String(t).trim().toUpperCase())
    .filter((t) => VEHICLE_STATUS_TYPES.includes(t));
  if (statusTypes.length > 0) {
    emittedEvents.push('gps:status_change');
    const devName = getDeviceState(targetImei)?.name || '';
    for (const statusType of statusTypes) {
      const { title, body } = getAlarmNotificationContent(statusType, devName, targetImei, speed);
      gpsEventEmitter.emit('gps:status_change', {
        event: 'VEHICLE_STATUS_CHANGE',
        protocol: 'HQ',
        imei: targetImei,
        statusType,
        title,
        body,
        accOn: statusType.startsWith('IGNITION') ? statusType === 'IGNITION_ON' : isAccOn,
        doorOpen: statusType.startsWith('DOOR') ? statusType === 'DOOR_OPEN' : doorOpen,
        latitude: lat,
        longitude: lon,
        speed_kmh: speed,
        timestamp: nowUtc,
        isTestEmit: true,
      });
      sendDeviceStatusNotification({
        imei: targetImei,
        deviceName: devName,
        statusType,
        latitude: lat,
        longitude: lon,
        speed,
        timestamp: nowUtc,
      }).catch(() => {});
    }
  }

  const customEvent = req.body?.event || req.query?.event;
  if (customEvent && !emittedEvents.includes(customEvent)) {
    emittedEvents.push(customEvent);
    gpsEventEmitter.emit(customEvent, payload);
  }

  logger.info('TEST_SOCKET_EMIT', {
    imei: targetImei,
    emittedEvents,
    alarms,
    payload,
  });

  res.json({
    success: true,
    message: `Test telemetry and alarms broadcasted successfully to Socket.IO & Push Notifications for device ${targetImei}`,
    emittedEvents,
    targetRooms: [`device room: ${targetImei}`, 'admin room: all'],
    payload,
  });
}

// ── FCM Device Token Management Handlers ─────────────────────────────────────
async function handleRegisterFcmToken(req, res) {
  const token = (req.body?.token || req.body?.fcmToken || '').trim();
  const deviceType = req.body?.deviceType || req.body?.platform || 'android';

  if (!token) {
    return res.status(400).json({ success: false, error: 'FCM token is required' });
  }

  try {
    let userId = req.user?.id;
    if (!userId && (req.user?.email || req.user?.username || req.user?.sub)) {
      const dbUser = await findUserByEmailOrUsername(req.user.email || req.user.username || req.user.sub);
      if (dbUser?.id) {
        userId = dbUser.id;
      }
    }
    if (!userId) {
      userId = req.user?.sub || req.user?.email || req.user?.username || 'admin';
    }

    await saveUserFcmToken(userId, token, deviceType);
    logger.info('FCM_TOKEN_REGISTERED', { userId, deviceType });
    return res.json({
      success: true,
      message: 'FCM device token registered successfully for push notifications',
      userId,
      deviceType,
    });
  } catch (err) {
    logger.error('FCM_TOKEN_REGISTER_ERROR', { userId: req.user?.id, error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to save FCM token' });
  }
}

async function handleDeleteFcmToken(req, res) {
  const token = (req.body?.token || req.body?.fcmToken || req.query?.token || '').trim();

  if (!token) {
    return res.status(400).json({ success: false, error: 'FCM token is required' });
  }

  try {
    let userId = req.user?.id;
    if (!userId && (req.user?.email || req.user?.username || req.user?.sub)) {
      const dbUser = await findUserByEmailOrUsername(req.user.email || req.user.username || req.user.sub);
      if (dbUser?.id) {
        userId = dbUser.id;
      }
    }
    if (!userId) {
      userId = req.user?.sub || req.user?.email || req.user?.username;
    }

    await deleteUserFcmToken(userId, token);
    logger.info('FCM_TOKEN_DELETED', { userId });
    return res.json({
      success: true,
      message: 'FCM device token removed successfully',
    });
  } catch (err) {
    logger.error('FCM_TOKEN_DELETE_ERROR', { userId: req.user?.id, error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to delete FCM token' });
  }
}

async function handleTestFcm(req, res) {
  const token = (req.body?.token || req.query?.token || '').trim();
  const imei = (req.body?.imei || req.params?.imei || req.query?.imei || '').trim();
  const userId = req.body?.userId || req.query?.userId;
  const customTitle = req.body?.title;
  const customBody = req.body?.body;
  const type = (req.body?.type || 'ALARM').toUpperCase();
  const rawAlarms = req.body?.alarms || req.body?.alarm || ['SOS'];
  const alarms = Array.isArray(rawAlarms) ? rawAlarms : [rawAlarms];
  const cmdConfirmed = req.body?.cmdConfirmed || req.body?.cmd;
  const status = req.body?.status || 'OK';
  const details = req.body?.details || req.body?.params || [];

  // PURE PUSH NOTIFICATION ONLY (Zero WebSocket events emitted)

  if (token) {
    let title = customTitle || '🚨 E-Track Push Alert';
    let body = customBody || 'Test push notification received successfully!';

    if (!customTitle && type === 'COMMAND_CONFIRM' && cmdConfirmed) {
      const content = getCommandConfirmNotificationContent(cmdConfirmed, status, details, '', imei || '867232054850970');
      title = content.title;
      body = content.body;
    } else if (!customTitle && alarms.length > 0) {
      const content = getAlarmNotificationContent(alarms[0], '', imei || '867232054850970', 45);
      title = content.title;
      body = content.body;
    }

    const result = await sendPushNotification([token], {
      title,
      body,
      data: {
        type,
        imei: imei || '867232054850970',
        alarmType: String(alarms[0] || 'SOS').toUpperCase(),
        cmdConfirmed: cmdConfirmed ? String(cmdConfirmed).toUpperCase() : '',
        status,
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    });

    return res.json({
      success: result.success,
      message: result.success ? 'Pure push notification sent to target token (zero socket events)' : 'Failed to deliver push notification',
      socketEmitted: false,
      result,
    });
  }

  if (userId) {
    const tokens = await getUserFcmTokens(userId);
    if (!tokens || tokens.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No registered FCM tokens found for userId ${userId}`,
        socketEmitted: false,
      });
    }

    const title = customTitle || '🚨 E-Track Push Alert';
    const body = customBody || 'Test push notification received successfully!';
    const result = await sendPushNotification(tokens, {
      title,
      body,
      data: {
        type,
        userId: String(userId),
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    });

    return res.json({
      success: result.success,
      message: `Pure push notification sent to ${tokens.length} token(s) for userId ${userId} (zero socket events)`,
      tokensCount: tokens.length,
      socketEmitted: false,
      result,
    });
  }

  if (imei) {
    const cleanImei = String(imei).trim();
    const tokens = await getDeviceOwnerFcmTokens(cleanImei);
    if (!tokens || tokens.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No registered FCM tokens found for owner of device ${cleanImei}. Register an FCM token via POST /api/gps/users/fcm-token first.`,
        socketEmitted: false,
      });
    }

    if (type === 'COMMAND_CONFIRM' && cmdConfirmed) {
      await sendDeviceCommandConfirmNotification({
        imei: cleanImei,
        cmdConfirmed,
        status,
        details,
      });
      return res.json({
        success: true,
        message: `Command confirmation push notification (${cmdConfirmed}) dispatched to device ${cleanImei} owner's ${tokens.length} registered phone(s) (zero socket events)`,
        tokensCount: tokens.length,
        socketEmitted: false,
      });
    }

    for (const alarm of alarms) {
      // IGNITION_ON/OFF and DOOR_OPEN/CLOSED go out as type STATUS_CHANGE
      if (VEHICLE_STATUS_TYPES.includes(alarm)) {
        await sendDeviceStatusNotification({
          imei: cleanImei,
          statusType: alarm,
          latitude: 4.898115,
          longitude: 6.907373,
          speed: 45,
        });
        continue;
      }
      await sendDeviceAlarmNotification({
        imei: cleanImei,
        alarmType: alarm,
        latitude: 4.898115,
        longitude: 6.907373,
        speed: 45,
      });
    }

    return res.json({
      success: true,
      message: `Pure Push Notification (${alarms.join(', ')}) dispatched to device ${cleanImei} owner's ${tokens.length} registered phone(s) (zero socket events)`,
      tokensCount: tokens.length,
      socketEmitted: false,
    });
  }

  return res.status(400).json({
    success: false,
    error: 'Either "token", "imei", or "userId" is required in request body.',
    socketEmitted: false,
  });
}

router.post('/simulate', handleSimulateTelemetry);
router.post('/devices/:imei/simulate', handleSimulateTelemetry);

router.post('/devices/simulate-trip', handleSimulateTrip);
router.post('/devices/:imei/simulate-trip', handleSimulateTrip);
router.post('/devices/simulate-trip/stop', handleStopSimulateTrip);
router.post('/devices/:imei/simulate-trip/stop', handleStopSimulateTrip);

// Test Socket Emitter Endpoints (Emit to Sockets + Push)
router.post('/test/emit', handleTestEmit);
router.post('/test/alert', handleTestEmit);
router.post('/devices/:imei/test-emit', handleTestEmit);
router.post('/devices/:imei/test-alert', handleTestEmit);

// Pure Push Notification Test Endpoints (Zero Socket Events)
router.post('/test/fcm', handleTestFcm);
router.post('/test/push', handleTestFcm);
router.post('/devices/:imei/test-fcm', handleTestFcm);
router.post('/devices/:imei/test-push', handleTestFcm);

// FCM Device Token Management (Authenticated)
router.post('/users/fcm-token', adminAuth, handleRegisterFcmToken);
router.delete('/users/fcm-token', adminAuth, handleDeleteFcmToken);

module.exports = router;

