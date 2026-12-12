'use strict';

/**
 * Vehicle Status Notifier
 *
 * Single place that turns a vehicle status update into user notifications.
 * It compares the previous status with the new one and, for every change,
 * sends BOTH a Socket.IO event (via gpsEventEmitter) and an FCM push.
 *
 *   Status changes  → socket 'gps:status_change' + push type 'STATUS_CHANGE'
 *     IGNITION_ON / IGNITION_OFF   (accOn changed)
 *     DOOR_OPEN   / DOOR_CLOSED    (doorOpen changed)
 *
 *   Alarms          → socket 'gps:alarm' + push type 'ALARM'
 *     Sent only when an alarm is newly raised (it was not active in the
 *     previous status), so a held alarm bit does not re-notify on every report.
 *
 * Status changes need a known previous value: the first report after a server
 * restart only sets the baseline. Alarms have no such requirement: an alarm
 * already active in the first report is sent once.
 */

const { logger } = require('../logger');
const { gpsEventEmitter } = require('../gpsEvents');
const {
  sendDeviceAlarmNotification,
  sendDeviceStatusNotification,
  getAlarmNotificationContent,
} = require('./fcmService');

/**
 * Work out which notifications a status update produces.
 *
 * @param {object|null} prevStatus  last known vehicle status (or null)
 * @param {object|null} nextStatus  newly parsed vehicle status
 * @returns {{ statusChanges: string[], newAlarms: string[] }}
 */
function diffVehicleStatus(prevStatus, nextStatus) {
  const statusChanges = [];
  const newAlarms = [];

  if (!nextStatus || nextStatus.known === false) {
    return { statusChanges, newAlarms };
  }

  const prevKnown = prevStatus && prevStatus.known !== false;

  if (prevKnown) {
    if (typeof prevStatus.accOn === 'boolean' && typeof nextStatus.accOn === 'boolean'
      && prevStatus.accOn !== nextStatus.accOn) {
      statusChanges.push(nextStatus.accOn ? 'IGNITION_ON' : 'IGNITION_OFF');
    }
    if (typeof prevStatus.doorOpen === 'boolean' && typeof nextStatus.doorOpen === 'boolean'
      && prevStatus.doorOpen !== nextStatus.doorOpen) {
      statusChanges.push(nextStatus.doorOpen ? 'DOOR_OPEN' : 'DOOR_CLOSED');
    }
  }

  const prevAlarms = new Set(prevKnown && Array.isArray(prevStatus.alarms) ? prevStatus.alarms : []);
  for (const alarm of nextStatus.alarms || []) {
    if (!prevAlarms.has(alarm)) newAlarms.push(alarm);
  }

  return { statusChanges, newAlarms };
}

/**
 * Compare statuses and dispatch socket + push notifications for every change.
 *
 * @param {object} args
 * @param {string} args.imei
 * @param {object|null} args.prevStatus
 * @param {object|null} args.nextStatus
 * @param {string} [args.deviceName]
 * @param {string} [args.protocol]
 * @param {number|null} [args.latitude]
 * @param {number|null} [args.longitude]
 * @param {number} [args.speed]       km/h
 * @param {string} [args.timestamp]
 * @param {object} [args.basePayload] extra fields merged into socket payloads
 * @returns {{ statusChanges: string[], newAlarms: string[] }}
 */
function notifyVehicleStatus({
  imei,
  prevStatus,
  nextStatus,
  deviceName = '',
  protocol = '',
  latitude = null,
  longitude = null,
  speed = 0,
  timestamp,
  basePayload = {},
}) {
  const result = diffVehicleStatus(prevStatus, nextStatus);
  if (!imei) return result;

  const ts = timestamp || new Date().toISOString();
  const location = { latitude, longitude, speed_kmh: speed };

  // ── Ignition / door changes ────────────────────────────────────────────────
  for (const statusType of result.statusChanges) {
    const { title, body } = getAlarmNotificationContent(statusType, deviceName, imei, speed);

    gpsEventEmitter.emit('gps:status_change', {
      ...basePayload,
      event: 'VEHICLE_STATUS_CHANGE',
      imei,
      protocol: basePayload.protocol || protocol,
      statusType,
      title,
      body,
      accOn: nextStatus.accOn,
      doorOpen: nextStatus.doorOpen,
      ...location,
      timestamp: ts,
    });

    logger.info('VEHICLE_STATUS_CHANGE', { imei, statusType, protocol });

    sendDeviceStatusNotification({
      imei,
      deviceName,
      statusType,
      latitude,
      longitude,
      speed,
      timestamp: ts,
    }).catch((e) => {
      logger.error('FCM_STATUS_DISPATCH_FAILED', { imei, statusType, error: e.message });
    });
  }

  // ── Newly raised alarms ────────────────────────────────────────────────────
  if (result.newAlarms.length > 0) {
    gpsEventEmitter.emit('gps:alarm', {
      ...basePayload,
      imei,
      protocol: basePayload.protocol || protocol,
      alarms: result.newAlarms,
      activeAlarms: nextStatus.alarms,
      ...location,
      timestamp: basePayload.timestamp || ts,
    });

    logger.info('VEHICLE_ALARM_RAISED', { imei, alarms: result.newAlarms, protocol });

    for (const alarmType of result.newAlarms) {
      sendDeviceAlarmNotification({
        imei,
        deviceName,
        alarmType,
        latitude,
        longitude,
        speed,
        timestamp: ts,
      }).catch((e) => {
        logger.error('FCM_ALARM_DISPATCH_FAILED', { imei, alarmType, error: e.message });
      });
    }
  }

  return result;
}

module.exports = { diffVehicleStatus, notifyVehicleStatus };
