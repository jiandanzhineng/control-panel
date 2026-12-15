import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyConfirmedVersionToFirmware, canCancelBleOta, canUpgradeBatchRow, compareFirmwareVersions,
  getBleDisconnectFeedback, getOtaStatusMessageKey, getOtaTransportLabelKey,
  isAwaitingRebootConfirmation, isLegacyBleOta, isOtaActive, isOtaProgressTimedOut,
  isOtaStale, isSameFirmwareVersion, isUpgradedVersionConfirmed, isValidFirmwareVersion,
  nextOfflineSuccessTracking, resolveSnapshotFirmware, shouldTrackBatchRowRefresh,
} from '../src/utils/firmwareOta.ts';
import { friendlyMessage } from '../src/api/errorMessage.ts';
import zh from '../src/i18n/locales/zh.ts';
import en from '../src/i18n/locales/en.ts';

test('BLE OTA requires an explicit false flag to disable upgrading on a BLE control connection', () => {
  const legacy = { type: 'ble', connected: true, otaSupported: false };
  assert.equal(isLegacyBleOta({ controlConnection: 'mqtt', connections: [legacy] }), false);
  assert.equal(isLegacyBleOta({ controlConnection: 'ble', connections: [legacy] }), true);
  assert.equal(isLegacyBleOta({ connectionType: 'ble', connections: [{ ...legacy, otaSupported: undefined }] }), false);
  assert.equal(isLegacyBleOta({ controlConnection: 'ble', connections: [{ ...legacy, otaSupported: true }] }), false);
  assert.equal(getOtaTransportLabelKey('ble'), 'firmware.transportBle');
  assert.equal(getOtaTransportLabelKey('mqtt'), 'firmware.transportWifi');
  assert.equal(getOtaTransportLabelKey('serial'), 'devices.serial');
});

test('stale BLE progress stays locked until authoritative status becomes inactive', () => {
  const updatedAt = '2026-12-06T00:00:00.000Z';
  const now = Date.parse(updatedAt) + 100_000;
  const ble = { status: 'downloading', stage: 'transferring', transport: 'ble', updatedAt };
  assert.equal(isOtaActive(ble, now), true);
  assert.equal(isOtaStale(ble, now), true);
  assert.equal(isOtaStale({ ...ble, status: 'requested', stage: 'queued' }, now), false);
  assert.equal(isOtaActive({ ...ble, active: false }, now), false);
  assert.equal(isOtaActive({ ...ble, status: 'success' }, now), false);
  assert.equal(isOtaStale({ ...ble, status: 'failed' }, now), false);
  assert.equal(isOtaActive({ ...ble, transport: 'mqtt' }, now), false);
  assert.equal(isOtaStale({ ...ble, transport: 'mqtt' }, now), false);
});

test('only active BLE OTA stages before verification are cancellable', () => {
  const ble = { status: 'downloading', transport: 'ble', updatedAt: null };
  assert.equal(canCancelBleOta({ ...ble, status: 'requested', stage: 'queued' }), true);
  assert.equal(canCancelBleOta({ ...ble, stage: 'transferring', progress: 98 }), true);
  assert.equal(canCancelBleOta({ ...ble, progress: 99 }), false);
  assert.equal(canCancelBleOta({ ...ble, stage: 'verifying' }), false);
  assert.equal(canCancelBleOta({ ...ble, stage: 'finishing' }), false);
  assert.equal(canCancelBleOta({ ...ble, active: false }), false);
  assert.equal(canCancelBleOta({ ...ble, transport: 'mqtt' }), false);
});

test('upgraded firmware requires a connected device with a confirmed version', () => {
  const target = 'v1.1.33';
  assert.equal(isUpgradedVersionConfirmed(false, { currentVersion: target, updateAvailable: false }, target), false);
  assert.equal(isUpgradedVersionConfirmed(true, { currentVersion: 'v1.1.30', updateAvailable: true }, target), false);
  assert.equal(isUpgradedVersionConfirmed(true, { currentVersion: null, updateAvailable: false }, target), false);
  assert.equal(isUpgradedVersionConfirmed(true, { currentVersion: target, updateAvailable: true }, target), true);
  assert.equal(isUpgradedVersionConfirmed(true, { currentVersion: 'v1.1.34', updateAvailable: false }, target), true);
});

test('queued BLE OTA stays active and BLE transfer uses a longer progress timeout', () => {
  const updatedAt = '2026-12-06T00:00:00.000Z';
  const start = Date.parse(updatedAt);
  assert.equal(isOtaProgressTimedOut({ status: 'requested', transport: 'ble', updatedAt }, start + 600_000), false);
  assert.equal(isOtaProgressTimedOut({ status: 'start', transport: 'ble', updatedAt }, start + 90_000), false);
  assert.equal(isOtaProgressTimedOut({ status: 'downloading', transport: 'ble', updatedAt }, start + 90_001), true);
  assert.equal(isOtaProgressTimedOut({ status: 'requested', transport: 'mqtt', updatedAt }, start + 20_001), true);
  assert.equal(isOtaProgressTimedOut({ status: 'success', transport: 'ble', updatedAt }, start + 600_000), false);
});

test('awaiting_reboot stays active, non-cancellable, and blocks re-triggering until confirmed', () => {
  const updatedAt = '2026-12-06T00:00:00.000Z';
  const now = Date.parse(updatedAt) + 10_000;
  const rebootDeadlineAt = new Date(Date.parse(updatedAt) + 90_000).toISOString();
  const awaiting = {
    status: 'awaiting_reboot',
    stage: 'confirming_version',
    active: true,
    progress: 99,
    transport: 'ble',
    doneConfirmed: false,
    versionConfirmed: false,
    rebootDeadlineAt,
    updatedAt,
  };
  const firmware = {
    supported: true,
    updateAvailable: true,
    currentVersion: 'v1.1.30',
    latestVersion: 'v1.1.33',
  };
  assert.equal(isOtaActive(awaiting, now), true);
  assert.equal(canCancelBleOta(awaiting), false);
  assert.equal(isAwaitingRebootConfirmation(awaiting, true, firmware, now), true);
  assert.equal(isOtaProgressTimedOut(awaiting, Date.parse(rebootDeadlineAt) + 1000), false);
  assert.equal(isOtaProgressTimedOut(awaiting, Date.parse(rebootDeadlineAt) + 6000), true);
  assert.equal(canUpgradeBatchRow({
    device: { connected: true, controlConnection: 'ble', connections: [{ type: 'ble', connected: true, otaSupported: true }] },
    firmware,
    status: awaiting,
  }, now), false);
});

test('canUpgradeBatchRow unlocks newer releases after a previous confirmed success', () => {
  const updatedAt = '2026-12-06T00:00:00.000Z';
  const now = Date.parse(updatedAt) + 5_000;
  const device = {
    connected: true,
    controlConnection: 'ble',
    connections: [{ type: 'ble', connected: true, otaSupported: true }],
  };

  // Previous BLE upgrade confirmed v1.1.33, then manifest advances to v1.1.34.
  assert.equal(canUpgradeBatchRow({
    device,
    firmware: {
      supported: true,
      updateAvailable: true,
      currentVersion: 'v1.1.33',
      latestVersion: 'v1.1.34',
    },
    status: {
      status: 'success',
      stage: 'confirmed',
      active: false,
      transport: 'ble',
      firmwareVersion: 'v1.1.33',
      versionConfirmed: true,
      confirmedVersion: 'v1.1.33',
      updatedAt,
    },
  }, now), true);

  // Already on latest version -> stays disabled.
  assert.equal(canUpgradeBatchRow({
    device,
    firmware: {
      supported: true,
      updateAvailable: false,
      currentVersion: 'v1.1.34',
      latestVersion: 'v1.1.34',
    },
    status: {
      status: 'success',
      stage: 'confirmed',
      active: false,
      transport: 'ble',
      firmwareVersion: 'v1.1.34',
      versionConfirmed: true,
      confirmedVersion: 'v1.1.34',
      updatedAt,
    },
  }, now), false);

  // Recent unconfirmed MQTT success still waiting for device reboot to v1.1.33 -> stays locked.
  assert.equal(canUpgradeBatchRow({
    device: { connected: true, controlConnection: 'mqtt', connections: [{ type: 'mqtt', connected: true }] },
    firmware: {
      supported: true,
      updateAvailable: true,
      currentVersion: 'v1.1.30',
      latestVersion: 'v1.1.33',
    },
    status: {
      status: 'success',
      active: false,
      transport: 'mqtt',
      firmwareVersion: 'v1.1.33',
      updatedAt,
    },
  }, now), false);
});

test('normalized SemVer comparison ignores v-prefix and build metadata and orders prereleases properly', () => {
  assert.equal(compareFirmwareVersions('v1.2.3-rc.1', 'v1.2.3') < 0, true);
  assert.equal(compareFirmwareVersions('1.2.3+aaa', '1.2.3+bbb'), 0);
  assert.equal(isSameFirmwareVersion('1.1.33', 'v1.1.33'), true);
  assert.equal(isUpgradedVersionConfirmed(true, { currentVersion: '1.1.33', updateAvailable: true }, 'v1.1.33'), true);

  const updated = applyConfirmedVersionToFirmware({
    currentVersion: 'v1.1.30',
    latestVersion: 'v1.1.33',
    updateAvailable: true,
  }, '1.1.33');
  assert.equal(updated.currentVersion, '1.1.33');
  assert.equal(updated.updateAvailable, false);
});

test('shouldTrackBatchRowRefresh keeps refreshing confirmed rows until device snapshot recovers online', () => {
  const confirmedStatus = {
    status: 'success',
    stage: 'confirmed',
    active: false,
    versionConfirmed: true,
    confirmedVersion: '1.1.33',
    firmwareVersion: 'v1.1.33',
    updatedAt: '2026-12-06T00:00:00.000Z',
  };
  const firmware = {
    currentVersion: '1.1.33',
    latestVersion: 'v1.1.33',
    updateAvailable: false,
    supported: true,
  };
  assert.equal(shouldTrackBatchRowRefresh({ device: { connected: false }, firmware, status: confirmedStatus }), true);
  assert.equal(shouldTrackBatchRowRefresh({ device: { connected: true }, firmware, status: confirmedStatus }), false);
});

test('BLE disconnect feedback and BLE_OTA_DEVICE_MISMATCH map to localized warning and error keys', () => {
  assert.equal(getBleDisconnectFeedback({ ok: true, safeStopConfirmed: true, linkClosed: true }), 'safe');
  assert.equal(getBleDisconnectFeedback({ ok: false, safeStopConfirmed: false, linkClosed: true }), 'unconfirmed');
  assert.equal(getBleDisconnectFeedback({ ok: false, safeStopConfirmed: true, linkClosed: false }), 'failed');
  assert.equal(getBleDisconnectFeedback({ ok: false, safeStopConfirmed: false, linkClosed: false }), 'failed');
  assert.equal(getBleDisconnectFeedback({ ok: true }), 'unconfirmed');
  assert.ok(zh.devices.bleOffUnconfirmed);
  assert.ok(en.devices.bleOffUnconfirmed);

  assert.equal(
    getOtaStatusMessageKey({ status: 'failed', code: 'BLE_OTA_DEVICE_MISMATCH', updatedAt: null }),
    'firmware.deviceMismatch',
  );
  const tZh = (key: string) => key === 'firmware.deviceMismatch' ? zh.firmware.deviceMismatch : key;
  const tEn = (key: string) => key === 'firmware.deviceMismatch' ? en.firmware.deviceMismatch : key;
  assert.equal(friendlyMessage({ code: 'BLE_OTA_DEVICE_MISMATCH' }, tZh), zh.firmware.deviceMismatch);
  assert.equal(friendlyMessage({ code: 'BLE_OTA_DEVICE_MISMATCH' }, tEn), en.firmware.deviceMismatch);
});

test('strict SemVer 2.0 comparison and batch snapshot / attempt guards prevent stale overwrites', () => {
  assert.equal(compareFirmwareVersions('1.2.3-ALPHA', '1.2.3-alpha') < 0, true);
  assert.equal(compareFirmwareVersions('1.2.3-9007199254740992', '1.2.3-9007199254740993') < 0, true);
  assert.equal(isValidFirmwareVersion('1..2.3'), false);
  assert.equal(compareFirmwareVersions('1..2.3', '1.2.3') === 0, false);
  assert.equal(isSameFirmwareVersion('1..2.3', '1.2.3'), false);

  // Repeated offline success with the same task must not reset attempts from 15 back to 0.
  const first = nextOfflineSuccessTracking(undefined, 'v1.2.3', '2026-12-07T00:00:00.000Z');
  assert.equal(first.entry.attempts, 0);
  assert.equal(first.shouldTriggerImmediateRefresh, true);
  const maxed = { ...first.entry, attempts: 15 };
  const duplicate = nextOfflineSuccessTracking(maxed, 'v1.2.3', '2026-12-07T00:00:00.000Z');
  assert.equal(duplicate.entry.attempts, 15);
  assert.equal(duplicate.shouldTriggerImmediateRefresh, false);

  // Late snapshot reporting old v1.2.2 must not regress SSE-confirmed v1.2.3.
  const resolved = resolveSnapshotFirmware(
    { currentVersion: 'v1.2.3', latestVersion: 'v1.2.3', updateAvailable: false, supported: true },
    { status: 'success', versionConfirmed: true, confirmedVersion: 'v1.2.3', updatedAt: '2026-12-07T00:00:00.000Z' },
    'v1.2.2',
  );
  assert.equal(resolved.currentVersion, 'v1.2.3');
  assert.equal(resolved.updateAvailable, false);
});
