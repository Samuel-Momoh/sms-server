'use strict';

/**
 * Vehicle status notifications: ignition on/off, door open/closed and alarms
 * must each produce a socket event AND an FCM push, once per change.
 */

const assert = require('assert');
const {
  parseEquStatus,
  parseGt06TerminalInfo,
  crc16,
  _processBuffer,
  deviceRegistry,
  deviceStates,
} = require('../src/gt06Server');
const { diffVehicleStatus } = require('../src/services/vehicleStatusNotifier');
const { getAlarmNotificationContent } = require('../src/services/fcmService');
const { gpsEventEmitter } = require('../src/gpsEvents');
const { logger } = require('../src/logger');

function createMockSocket() {
  const written = [];
  const handlers = {};
  const socket = {
    remoteAddress: '127.0.0.1',
    remotePort: 40000,
    written,
    setTimeout: () => {},
    setKeepAlive: () => {},
    setNoDelay: () => {},
    on: (evt, h) => { (handlers[evt] = handlers[evt] || []).push(h); return socket; },
    emit: (evt, ...args) => (handlers[evt] || []).forEach((h) => h(...args)),
    write: (data, cb) => { written.push(data); if (cb) cb(null); },
    destroy: () => {},
  };
  return socket;
}

// ── Capture socket events and push dispatches ────────────────────────────────
const socketEvents = [];
const onStatus = (p) => socketEvents.push({ name: 'gps:status_change', p });
const onAlarm = (p) => socketEvents.push({ name: 'gps:alarm', p });
gpsEventEmitter.on('gps:status_change', onStatus);
gpsEventEmitter.on('gps:alarm', onAlarm);

// No FCM tokens are registered in tests, so every push attempt ends in
// FCM_NO_TOKENS_FOR_DEVICE: that log proves the push path ran.
const pushAttempts = [];
const origInfo = logger.info;
const origWarn = logger.warn;
const origError = logger.error;
logger.info = (event, data) => {
  if (event === 'FCM_NO_TOKENS_FOR_DEVICE') pushAttempts.push(data.statusType || data.alarmType);
};
logger.warn = () => {};
logger.error = () => {};

const flush = () => new Promise((r) => setTimeout(r, 30));

function reset() {
  socketEvents.length = 0;
  pushAttempts.length = 0;
}

function sendHq(socket, state, message) {
  state.buffer = Buffer.concat([state.buffer || Buffer.alloc(0), Buffer.from(message)]);
  _processBuffer(socket, state);
}

function v1(imei, equ) {
  return `*HQ,${imei},V1,120000,A,0453.2879,N,00654.7874,E,10.00,90,121226,${equ}#`;
}

function gt06Frame(proto, body) {
  const len = 1 + body.length + 2 + 2; // proto + body + serial + crc
  const payload = Buffer.concat([Buffer.from([len, proto]), body, Buffer.from([0x00, 0x01])]);
  const crc = Buffer.alloc(2);
  crc.writeUInt16BE(crc16(payload), 0);
  return Buffer.concat([Buffer.from([0x78, 0x78]), payload, crc, Buffer.from([0x0d, 0x0a])]);
}

async function run() {
  // ── 1. Parser ───────────────────────────────────────────────────────────────
  console.log('Test 1: equ_status parsing (door, ACC, 0x00 bytes, invalid hex)');
  const closedOff = parseEquStatus('FFFFFBFF');
  assert.strictEqual(closedOff.known, true);
  assert.strictEqual(closedOff.accOn, false);
  assert.strictEqual(closedOff.doorOpen, false);
  const openOn = parseEquStatus('FFFFFEFF');
  assert.strictEqual(openOn.accOn, true);
  assert.strictEqual(openOn.doorOpen, true);
  // A 0x00 byte is a real reading, not "missing": every alarm in it is active.
  const allByte4 = parseEquStatus('FFFFFF00');
  assert(allByte4.alarms.includes('OVERSPEED') && allByte4.alarms.includes('FENCE_IN') && allByte4.alarms.includes('FENCE_OUT'),
    'Expected byte 0x00 to raise all byte-4 alarms');
  assert.strictEqual(parseEquStatus('ZZZZ').known, false);
  assert.strictEqual(parseEquStatus(undefined).known, false);
  console.log('✔ Test 1 Passed');

  // ── 2. Diff rules ─────────────────────────────────────────────────────────────
  console.log('Test 2: status diff rules');
  assert.deepStrictEqual(diffVehicleStatus(null, closedOff), { statusChanges: [], newAlarms: [] },
    'First reading only sets the baseline');
  assert.deepStrictEqual(diffVehicleStatus(closedOff, openOn).statusChanges, ['IGNITION_ON', 'DOOR_OPEN']);
  assert.deepStrictEqual(diffVehicleStatus(closedOff, parseEquStatus(undefined)).statusChanges, [],
    'Unknown reading must not create changes');
  for (const t of ['IGNITION_ON', 'IGNITION_OFF', 'DOOR_OPEN', 'DOOR_CLOSED']) {
    const c = getAlarmNotificationContent(t, 'Camry', '867232054850970', 0);
    assert(c.title && !c.title.startsWith('⚠️ Alert'), `Expected dedicated push text for ${t}`);
  }
  console.log('✔ Test 2 Passed');

  // ── 3. HQ V1 sequence: socket + push for each change, once ─────────────────────
  console.log('Test 3: HQ V1 reports → ignition/door/alarm socket + push');
  const imei = '867000000000101';
  const sock = createMockSocket();
  const state = { protocol: null, buffer: Buffer.alloc(0) };
  sock._trackerState = state;

  reset();
  sendHq(sock, state, v1(imei, 'FFFFFBFF')); // baseline: ACC off, door closed
  await flush();
  assert.strictEqual(socketEvents.length, 0, 'Baseline report must not notify');

  const steps = [
    ['FFFFFFFF', 'IGNITION_ON'],
    ['FFFFFEFF', 'DOOR_OPEN'],
    ['FFFFFFFF', 'DOOR_CLOSED'],
    ['FFFFFBFF', 'IGNITION_OFF'],
  ];
  for (const [equ, expected] of steps) {
    reset();
    sendHq(sock, state, v1(imei, equ));
    await flush();
    assert.strictEqual(socketEvents.length, 1, `Expected one socket event for ${expected}`);
    assert.strictEqual(socketEvents[0].name, 'gps:status_change');
    assert.strictEqual(socketEvents[0].p.statusType, expected);
    assert.strictEqual(socketEvents[0].p.imei, imei);
    assert(socketEvents[0].p.title, 'Socket payload should carry a title');
    assert.deepStrictEqual(pushAttempts, [expected], `Expected one push for ${expected}`);
  }

  // Same status again → nothing
  reset();
  sendHq(sock, state, v1(imei, 'FFFFFBFF'));
  await flush();
  assert.strictEqual(socketEvents.length, 0, 'Unchanged status must not notify');

  // Battery removed → one alarm, not repeated while held
  reset();
  sendHq(sock, state, v1(imei, 'EFFFFBFF'));
  await flush();
  assert.strictEqual(socketEvents.length, 1);
  assert.strictEqual(socketEvents[0].name, 'gps:alarm');
  assert.deepStrictEqual(socketEvents[0].p.alarms, ['BATTERY_REMOVED']);
  assert.deepStrictEqual(pushAttempts, ['BATTERY_REMOVED']);

  reset();
  sendHq(sock, state, v1(imei, 'EFFFFBFF'));
  await flush();
  assert.strictEqual(socketEvents.length, 0, 'Held alarm must not re-notify');
  assert.strictEqual(pushAttempts.length, 0);

  // Cleared, then raised again → notifies again
  sendHq(sock, state, v1(imei, 'FFFFFBFF'));
  reset();
  sendHq(sock, state, v1(imei, 'EFFFFBFF'));
  await flush();
  assert.deepStrictEqual(pushAttempts, ['BATTERY_REMOVED'], 'Re-raised alarm must notify again');
  console.log('✔ Test 3 Passed');

  // ── 4. HQ V4 status-only reply → socket + push ───────────────────────────────
  console.log('Test 4: V4 reply without GPS still notifies over socket and push');
  reset();
  sendHq(sock, state, `*HQ,${imei},V4,S20,DONE,EFFFFFFF#`); // ignition on, battery still removed
  await flush();
  const v4Status = socketEvents.find((e) => e.name === 'gps:status_change');
  assert(v4Status && v4Status.p.statusType === 'IGNITION_ON', 'Expected IGNITION_ON socket event from V4');
  assert(pushAttempts.includes('IGNITION_ON'), 'Expected IGNITION_ON push from V4');
  console.log('✔ Test 4 Passed');

  // ── 5. GT06 binary heartbeat + 0x16 alarm ───────────────────────────────────
  console.log('Test 5: GT06 heartbeat ACC change and 0x16 alarm packet');
  assert.strictEqual(parseGt06TerminalInfo(0x02).accOn, true);
  assert.deepStrictEqual(parseGt06TerminalInfo(0x20).alarms, ['SOS']);

  const gImei = '0123456789012399';
  const gSock = createMockSocket();
  const gState = { protocol: null, buffer: Buffer.alloc(0) };
  gSock._trackerState = gState;
  gState.buffer = gt06Frame(0x01, Buffer.from('0123456789012399', 'hex'));
  _processBuffer(gSock, gState);
  assert.strictEqual(gState.imei, gImei, 'GT06 login should set IMEI');

  const heartbeat = (info) => gt06Frame(0x13, Buffer.from([info, 0x04, 0x04, 0x00, 0x02]));

  reset();
  gState.buffer = heartbeat(0x40); // ACC off (baseline)
  _processBuffer(gSock, gState);
  gState.buffer = heartbeat(0x42); // ACC on
  _processBuffer(gSock, gState);
  await flush();
  assert.deepStrictEqual(socketEvents.map((e) => e.p.statusType), ['IGNITION_ON']);
  assert.deepStrictEqual(pushAttempts, ['IGNITION_ON']);

  // 0x16: GPS(18) + LBS(9) + info, voltage, GSM, alarm, language
  const gps = Buffer.alloc(18);
  gps.set([26, 12, 12, 12, 0, 0, 0xC6], 0);
  gps.writeUInt32BE(Math.round(4.888 * 1800000), 7);
  gps.writeUInt32BE(Math.round(6.913 * 1800000), 11);
  gps[15] = 20;
  gps.writeUInt16BE(0x1400, 16);
  const lbs = Buffer.from([0x09, 0x02, 0x6E, 0x01, 0x00, 0x01, 0x00, 0x00, 0x01]);
  const alarmFrame = gt06Frame(0x16, Buffer.concat([gps, lbs, Buffer.from([0x42, 0x04, 0x04, 0x01, 0x02])]));

  for (let i = 0; i < 2; i++) {
    reset();
    gState.buffer = alarmFrame;
    const writesBefore = gSock.written.length;
    _processBuffer(gSock, gState);
    await flush();
    assert.strictEqual(gSock.written.length, writesBefore + 1, '0x16 alarm must be ACKed');
    const alarmEvt = socketEvents.find((e) => e.name === 'gps:alarm');
    assert(alarmEvt && alarmEvt.p.alarms.includes('SOS'), `Expected SOS socket alarm (packet ${i + 1})`);
    assert.strictEqual(alarmEvt.p.latitude, 4.888);
    assert.deepStrictEqual(pushAttempts, ['SOS'], `Each 0x16 alarm packet is a new event (packet ${i + 1})`);
  }
  console.log('✔ Test 5 Passed');

  deviceRegistry.clear();
  deviceStates.clear();
  console.log('🎉 Vehicle status notification tests passed');
}

run()
  .catch((err) => {
    logger.info = origInfo;
    logger.warn = origWarn;
    logger.error = origError;
    console.error('Test failed:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    logger.info = origInfo;
    logger.warn = origWarn;
    logger.error = origError;
    gpsEventEmitter.removeListener('gps:status_change', onStatus);
    gpsEventEmitter.removeListener('gps:alarm', onAlarm);
  });
