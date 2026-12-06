import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canCancelBleOta, getOtaTransportLabelKey, isLegacyBleOta, isOtaActive,
  isOtaProgressTimedOut, isOtaStale, isUpgradedVersionConfirmed,
} from '../src/utils/firmwareOta.ts';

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
