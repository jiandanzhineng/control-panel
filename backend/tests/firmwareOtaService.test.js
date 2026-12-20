jest.mock('../services/mqttClientService', () => ({
  publish: jest.fn(),
}));

jest.mock('../services/logService', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const mqttClient = require('../services/mqttClientService');
const deviceConnections = require('../services/deviceConnectionService');
const firmwareOtaService = require('../services/firmwareOtaService');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

function connectMqtt(deviceId) {
  deviceConnections.registerConnection(deviceId, 'mqtt', {
    send: (message) => mqttClient.publish(`/drecv/${deviceId}`, message),
  });
}

const manifest = {
  latest_version: 'v1.1.33',
  generated_at: '2026-05-09T15:47:14.729626+00:00',
  commit: '91824601b8ed818e1ef468dcff5db22f19c46a0a',
  firmwares: [
    {
      device: 'CUNZHI01',
      kind: 'app',
      filename: 'under_silicon_CUNZHI01_v1.1.33.bin',
      object_key: 'firmware/latest/under_silicon_CUNZHI01_v1.1.33.bin',
      size_bytes: 1528112,
      sha256: 'eef7e8995f0b867acaffe4d537a47584df6e929a2c86aba287286ac34614de5d',
    },
    {
      device: 'CUNZHI01',
      kind: 'merged',
      filename: 'under_silicon_CUNZHI01_v1.1.33_merged.bin',
      object_key: 'firmware/latest/under_silicon_CUNZHI01_v1.1.33_merged.bin',
      size_bytes: 1593648,
      sha256: '70ce854d0b5ea519706f64a0c096088b1d7b9427cdd3936455bf48e8e5fe95a8',
    },
  ],
};

describe('firmwareOtaService', () => {
  beforeEach(() => {
    firmwareOtaService.resetForTests();
    deviceConnections.clear();
    mqttClient.publish.mockReset();
    firmwareOtaService.setManifestFetcher(async () => manifest);
  });

  afterEach(() => {
    firmwareOtaService.resetForTests();
    deviceConnections.clear();
  });

  it('matches app firmware and ignores merged firmware', async () => {
    const result = await firmwareOtaService.getLatestFirmwareForDevice({
      id: 'dev01',
      type: 'CUNZHI01',
      connected: true,
      data: { ver: 'v1.1.28' },
    });

    expect(result.supported).toBe(true);
    expect(result.latestVersion).toBe('v1.1.33');
    expect(result.updateAvailable).toBe(true);
    expect(result.firmware.filename).toBe('under_silicon_CUNZHI01_v1.1.33.bin');
    expect(result.firmware.kind).toBe('app');
    expect(result.firmware.url).toBe('http://firmware.undersilicon.cn/firmware/latest/under_silicon_CUNZHI01_v1.1.33.bin');
  });

  it('returns unsupported when no app firmware exists', async () => {
    const result = await firmwareOtaService.getLatestFirmwareForDevice({
      id: 'dev02',
      type: 'OSR6',
      connected: true,
      data: { ver: 'v1.1.28' },
    });

    expect(result.supported).toBe(false);
    expect(result.updateAvailable).toBe(false);
    expect(result.firmware).toBe(null);
  });

  it('checks multiple devices with one manifest fetch', async () => {
    let fetchCount = 0;
    firmwareOtaService.setManifestFetcher(async () => {
      fetchCount += 1;
      return manifest;
    });

    const result = await firmwareOtaService.getLatestFirmwareForDevices([
      { id: 'dev01', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.28' } },
      { id: 'dev02', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.33' } },
      { id: 'dev03', type: 'OSR6', connected: true, data: { ver: 'v1.1.28' } },
    ]);

    expect(fetchCount).toBe(1);
    expect(result).toHaveLength(3);
    expect(result[0].updateAvailable).toBe(true);
    expect(result[1].updateAvailable).toBe(false);
    expect(result[2].supported).toBe(false);
  });

  it('publishes exact OTA payload when updating to latest', async () => {
    connectMqtt('dev01');
    const result = await firmwareOtaService.updateDeviceToLatest({
      id: 'dev01',
      type: 'CUNZHI01',
      connected: true,
      data: { ver: 'v1.1.28' },
    });

    expect(mqttClient.publish).toHaveBeenCalledWith('/drecv/dev01', {
      method: 'ota_update',
      url: 'http://firmware.undersilicon.cn/firmware/latest/under_silicon_CUNZHI01_v1.1.33.bin',
    });
    expect(result.status.status).toBe('requested');
    expect(result.status.filename).toBe('under_silicon_CUNZHI01_v1.1.33.bin');
  });

  it('rejects offline devices', async () => {
    await expect(firmwareOtaService.updateDeviceToLatest({
      id: 'dev01',
      type: 'CUNZHI01',
      connected: false,
      data: { ver: 'v1.1.28' },
    })).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', status: 409 });
  });

  it('rejects legacy BLE without falling back to MQTT', async () => {
    deviceConnections.registerConnection('ble:dev01', 'ble', { send: jest.fn() });
    deviceConnections.registerConnection('ble:dev01', 'mqtt', { send: jest.fn() });
    await expect(firmwareOtaService.updateDeviceToLatest({
      id: 'ble:dev01',
      type: 'CUNZHI01',
      connected: true,
      connectionType: 'ble',
      data: { ver: 'v1.1.28' },
    })).rejects.toMatchObject({
      code: 'BLE_OTA_NOT_SUPPORTED',
      status: 409,
    });
    expect(mqttClient.publish).not.toHaveBeenCalled();
  });

  it('uses the unified publisher when serial is the control connection', async () => {
    const send = jest.fn();
    deviceConnections.registerConnection('dev-serial', 'serial', { send });
    const result = await firmwareOtaService.updateDeviceToLatest({
      id: 'dev-serial',
      type: 'CUNZHI01',
      connected: true,
      controlConnection: 'serial',
      data: { ver: 'v1.1.28' },
    });
    expect(send).toHaveBeenCalledWith({
      method: 'ota_update',
      url: 'http://firmware.undersilicon.cn/firmware/latest/under_silicon_CUNZHI01_v1.1.33.bin',
    });
    expect(result.connectionType).toBe('serial');
    expect(result.topic).toBeUndefined();
  });

  it('rejects devices already on latest version by default', async () => {
    connectMqtt('dev01');
    await expect(firmwareOtaService.updateDeviceToLatest({
      id: 'dev01',
      type: 'CUNZHI01',
      connected: true,
      data: { ver: 'v1.1.33' },
    })).rejects.toMatchObject({ code: 'ALREADY_LATEST', status: 409 });
  });

  it('updates multiple devices and keeps per-device failures isolated', async () => {
    mqttClient.publish.mockImplementation((topic) => {
      if (topic === '/drecv/dev05') throw new Error('mqtt unavailable');
    });
    connectMqtt('dev01');
    connectMqtt('dev02');
    connectMqtt('dev03');
    connectMqtt('dev05');

    const result = await firmwareOtaService.updateDevicesToLatest([
      { id: 'dev01', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.28' } },
      { id: 'dev02', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.33' } },
      { id: 'dev03', type: 'OSR6', connected: true, data: { ver: 'v1.1.28' } },
      { id: 'dev04', type: 'CUNZHI01', connected: false, data: { ver: 'v1.1.28' } },
      { id: 'dev05', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.28' } },
    ]);

    expect(result.requestedCount).toBe(1);
    expect(result.skippedCount).toBe(3);
    expect(result.failedCount).toBe(1);
    expect(result.results.find((item) => item.deviceId === 'dev01').ok).toBe(true);
    expect(result.results.find((item) => item.deviceId === 'dev02').error.code).toBe('ALREADY_LATEST');
    expect(result.results.find((item) => item.deviceId === 'dev03').error.code).toBe('FIRMWARE_NOT_SUPPORTED');
    expect(result.results.find((item) => item.deviceId === 'dev04').error.code).toBe('DEVICE_OFFLINE');
    expect(result.results.find((item) => item.deviceId === 'dev05').error.code).toBe('OTA_PUBLISH_FAILED');
  });

  it('blinks only online devices confirmed to be on latest firmware', async () => {
    const publisher = jest.fn((deviceId, action) => ({
      topic: `/drecv/${deviceId}`,
      message: { method: 'action', action },
    }));

    const result = await firmwareOtaService.blinkLatestDevices([
      { id: 'latest', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.33' } },
      { id: 'old', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.28' } },
      { id: 'unknown', type: 'CUNZHI01', connected: true, data: {} },
      { id: 'unsupported', type: 'OSR6', connected: true, data: { ver: 'v1.1.33' } },
      { id: 'offline', type: 'CUNZHI01', connected: false, data: { ver: 'v1.1.33' } },
    ], publisher);

    expect(result.requestedCount).toBe(1);
    expect(result.skippedCount).toBe(4);
    expect(result.failedCount).toBe(0);
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(publisher).toHaveBeenCalledWith('latest', 'blink');
    expect(result.results.find((item) => item.deviceId === 'latest').message).toEqual({
      method: 'action',
      action: 'blink',
    });
    expect(result.results.find((item) => item.deviceId === 'old').error.code).toBe('FIRMWARE_UPDATE_AVAILABLE');
    expect(result.results.find((item) => item.deviceId === 'unknown').error.code).toBe('FIRMWARE_VERSION_UNKNOWN');
    expect(result.results.find((item) => item.deviceId === 'unsupported').error.code).toBe('FIRMWARE_NOT_SUPPORTED');
    expect(result.results.find((item) => item.deviceId === 'offline').error.code).toBe('DEVICE_OFFLINE');
  });

  it('keeps blinking other latest devices when one publish fails', async () => {
    const publisher = jest.fn((deviceId, action) => {
      if (deviceId === 'failed') throw new Error('mqtt unavailable');
      return {
        topic: `/drecv/${deviceId}`,
        message: { method: 'action', action },
      };
    });

    const result = await firmwareOtaService.blinkLatestDevices([
      { id: 'ok', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.33' } },
      { id: 'failed', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.33' } },
    ], publisher);

    expect(result.requestedCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(result.results.find((item) => item.deviceId === 'failed').error.code).toBe('DEVICE_ACTION_PUBLISH_FAILED');
  });

  it('records and emits OTA status updates', () => {
    const handler = jest.fn();
    const unsubscribe = firmwareOtaService.onOtaStatus('dev01', handler);

    const status = firmwareOtaService.recordOtaStatus('dev01', {
      status: 'downloading',
      progress: 41.4,
      msg: 'Downloading',
    });

    expect(status).toMatchObject({
      deviceId: 'dev01',
      status: 'downloading',
      progress: 41,
      msg: 'Downloading',
    });
    expect(handler).toHaveBeenCalledWith(status);
    expect(firmwareOtaService.getOtaStatus('dev01')).toBe(status);

    unsubscribe();
  });

  it.each(['brand', 'brandBle', 'remote'])('excludes %s devices even when their type matches an app', async (type) => {
    const send = jest.fn();
    const device = { id: 'third-party', type: 'CUNZHI01', connected: true, data: { ver: '1.0.0' } };
    deviceConnections.registerConnection(device.id, type, { send });
    await expect(firmwareOtaService.getLatestFirmwareForDevice(device)).resolves.toMatchObject({
      supported: false, currentVersion: '1.0.0', latestVersion: manifest.latest_version, firmware: null, updateAvailable: false,
    });
    await expect(firmwareOtaService.updateDeviceToLatest(device)).rejects.toMatchObject({
      code: 'FIRMWARE_TRANSPORT_UNSUPPORTED', status: 409,
    });
    const batch = await firmwareOtaService.updateDevicesToLatest([device]);
    expect(batch.results[0]).toMatchObject({ error: { code: 'FIRMWARE_TRANSPORT_UNSUPPORTED' } });
    expect(send).not.toHaveBeenCalled();
    deviceConnections.clear();
    await expect(firmwareOtaService.getLatestFirmwareForDevice({
      ...device, connected: false, connections: [{ type, connected: false }],
    })).resolves.toMatchObject({ supported: false });
  });

  it('locks MQTT updates per device, refreshes the lock with matching progress and expires a silent job', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const one = { id: 'one', type: 'CUNZHI01', connected: true, data: { ver: '1.0.0' } };
      const two = { ...one, id: 'two' };
      connectMqtt(one.id);
      connectMqtt(two.id);
      const { status } = await firmwareOtaService.updateDeviceToLatest(one);
      expect(status).toMatchObject({ status: 'requested', stage: 'requested', transport: 'mqtt', active: true });
      await expect(firmwareOtaService.updateDeviceToLatest(two)).resolves.toMatchObject({ ok: true });
      expect(firmwareOtaService.recordOtaStatus(one.id, { status: 'success' }, { sourceTransport: 'serial' })).toBe(status);
      clock.mockReturnValue(110_000);
      firmwareOtaService.recordOtaStatus(one.id, { status: 'downloading', progress: 20 }, { sourceTransport: 'mqtt' });
      clock.mockReturnValue(122_000);
      expect(firmwareOtaService.getActiveOtaTransport(one.id)).toBe('mqtt');
      expect(firmwareOtaService.hasActiveOta(two.id)).toBe(false);
      await expect(firmwareOtaService.updateDeviceToLatest(one, { force: true })).rejects.toMatchObject({
        code: 'OTA_ALREADY_IN_PROGRESS', status: 409,
      });
      const done = firmwareOtaService.recordOtaStatus(one.id, { status: 'success' }, { sourceTransport: 'mqtt' });
      expect(done).toMatchObject({ stage: 'success', active: false });
      expect(firmwareOtaService.hasActiveOta(one.id)).toBe(false);
      await expect(firmwareOtaService.updateDeviceToLatest(two)).resolves.toMatchObject({ ok: true });
    } finally {
      clock.mockRestore();
    }
  });
});

describe('firmwareOtaService BLE queue', () => {
  const raw = Buffer.from('a realistic test image '.repeat(1000));
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  const entry = { ...manifest.firmwares[0], size_bytes: raw.length, sha256 };
  const binaryFetcher = jest.fn();
  const version = { ver: 'v1.1.28' };

  function connectBle(id, overrides = {}, deviceFields = {}, metadata = { otaSupported: true }) {
    const adapter = { send: jest.fn(), startBleOta: jest.fn(async () => ({ ok: true })), ...overrides };
    deviceConnections.registerConnection(id, 'ble', adapter, { metadata });
    return [{ id, type: 'CUNZHI01', connected: true, controlConnection: 'ble', data: version, ...deviceFields }, adapter];
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  beforeEach(() => {
    firmwareOtaService.resetForTests();
    deviceConnections.clear();
    mqttClient.publish.mockReset();
    firmwareOtaService.setManifestFetcher(async () => ({ ...manifest, firmwares: [entry] }));
    firmwareOtaService.setBinaryFetcher(binaryFetcher.mockReset().mockResolvedValue(raw));
  });

  afterEach(async () => {
    await firmwareOtaService.waitForBleOtaIdle();
    firmwareOtaService.resetForTests();
    deviceConnections.clear();
  });

  it('downloads, verifies, zlib-compresses and streams BLE progress through OTA status subscribers', async () => {
    const events = [];
    const [device, adapter] = connectBle('ble1', {
      startBleOta: jest.fn(async (ota, progress) => {
        expect(Buffer.from(ota.wireData)).toEqual(zlib.deflateSync(raw, { level: 6 }));
        expect(zlib.inflateSync(ota.wireData)).toEqual(raw);
        expect(Buffer.from(ota.expectedSha256).toString('hex')).toBe(sha256);
        expect(ota).toMatchObject({ rawSize: raw.length, wireSize: ota.wireData.length, flags: 5, windowSize: 16384 });
        progress({ stage: 'starting', progress: 0, msg: 'starting renderer' });
        progress({ stage: 'start', progress: 0, msg: 'device ready' });
        progress({ stage: 'downloading', progress: 77, speedKBs: 13.25, retrying: true, retries: 2, msg: 'transferring' });
        progress({ stage: 'verifying', progress: 99, msg: 'verifying' });
        progress({ stage: 'success', progress: 100, msg: 'rebooting' });
        return { ok: true };
      }),
    });
    firmwareOtaService.onOtaStatus(device.id, (event) => events.push(event));
    expect(firmwareOtaService.getOtaStatus(device.id).transport).toBeNull();
    const result = await firmwareOtaService.updateDeviceToLatest(device);
    expect(result).toMatchObject({ ok: true, connectionType: 'ble', transport: 'ble', status: { status: 'requested', transport: 'ble' } });
    await firmwareOtaService.waitForBleOtaIdle();
    expect(binaryFetcher).toHaveBeenCalledWith(result.firmware.url, {
      signal: expect.anything(), maxBytes: 4 * 1024 * 1024, expectedSizeBytes: raw.length,
    });
    expect(adapter.startBleOta).toHaveBeenCalledTimes(1);
    expect(adapter.send).not.toHaveBeenCalled();
    expect(events.map(({ status, progress, transport }) => [status, progress, transport])).toEqual([
      ['requested', 0, 'ble'], ['start', 0, 'ble'], ['start', 0, 'ble'], ['downloading', 0, 'ble'],
      ['downloading', 77, 'ble'], ['downloading', 99, 'ble'], ['awaiting_reboot', 99, 'ble'],
    ]);
    expect(events.map(({ stage, active }) => [stage, active])).toEqual([
      ['queued', true], ['downloading_firmware', true], ['starting', true], ['transferring', true],
      ['transferring', true], ['verifying', true], ['awaiting_reboot', true],
    ]);
    expect(events[4]).toMatchObject({ speedKBs: 13.25, msg: 'transferring', retrying: true, retries: 2 });
    expect(events[6]).toMatchObject({
      status: 'awaiting_reboot',
      doneConfirmed: true,
      versionConfirmed: false,
      committed: true,
      rebootDeadlineAt: expect.any(String),
    });
    expect(firmwareOtaService.recordOtaStatus(device.id, { status: 'success' }).transport).toBe('ble');
  });

  it.each([
    ['metadata', {}, {}, { otaSupported: false }],
    ['adapter', { otaSupported: false }, {}, {}],
    ['no entry point', { startBleOta: undefined }, {}, {}],
    ['device', {}, { otaSupported: false }, {}],
    ['public connection', {}, { connections: [{ type: 'ble', otaSupported: false }] }, {}],
  ])('rejects unsupported BLE signaled through %s', async (_, adapter, fields, metadata) => {
    const [device] = connectBle('legacy', adapter, fields, metadata);
    await expect(firmwareOtaService.updateDeviceToLatest(device)).rejects.toMatchObject({ code: 'BLE_OTA_NOT_SUPPORTED', status: 409 });
    expect(binaryFetcher).not.toHaveBeenCalled();
  });

  it('serializes BLE jobs, skips legacy BLE in a mixed batch and publishes MQTT immediately', async () => {
    const started = deferred();
    const finish = deferred();
    const [one, oneAdapter] = connectBle('one', { startBleOta: jest.fn(() => { started.resolve(); return finish.promise; }) });
    const [two, twoAdapter] = connectBle('two');
    const [legacy] = connectBle('legacy', { otaSupported: false });
    connectMqtt('wifi');
    const wifi = { id: 'wifi', type: 'CUNZHI01', connected: true, data: version };
    try {
      const result = await firmwareOtaService.updateDevicesToLatest([one, two, legacy, wifi]);
      expect(result).toMatchObject({ requestedCount: 3, skippedCount: 1, failedCount: 0 });
      expect(result.results[2]).toMatchObject({ skipped: true, error: { code: 'BLE_OTA_NOT_SUPPORTED' } });
      expect(mqttClient.publish).toHaveBeenCalledWith('/drecv/wifi', expect.objectContaining({ method: 'ota_update' }));
      expect(firmwareOtaService.getOtaStatus('wifi').transport).toBe('mqtt');
      await started.promise;
      expect(oneAdapter.startBleOta).toHaveBeenCalledTimes(1);
      expect(twoAdapter.startBleOta).not.toHaveBeenCalled();
      for (const device of [one, two]) {
        await expect(firmwareOtaService.updateDeviceToLatest(device)).rejects.toMatchObject({ code: 'OTA_ALREADY_IN_PROGRESS', status: 409 });
      }
    } finally {
      finish.resolve({ ok: true });
    }
    await firmwareOtaService.waitForBleOtaIdle();
    expect(twoAdapter.startBleOta).toHaveBeenCalledTimes(1);
    expect(firmwareOtaService.getOtaStatus('two')).toMatchObject({
      status: 'awaiting_reboot',
      transport: 'ble',
      active: true,
      versionConfirmed: false,
    });
  });

  it('reports an unacknowledged cancellation timeout without releasing the active job', async () => {
    const started = deferred();
    const active = deferred();
    const abort = jest.fn(async () => ({ ok: false, aborted: false, code: 'BLE_OTA_ABORT_TIMEOUT' }));
    const [device] = connectBle('one', {
      startBleOta: () => { started.resolve(); return active.promise; },
      abortBleOta: abort,
    });
    try {
      await firmwareOtaService.updateDeviceToLatest(device);
      await started.promise;
      const before = firmwareOtaService.getOtaStatus(device.id);
      jest.useFakeTimers();
      const check = expect(firmwareOtaService.abortDeviceOta(device.id)).rejects.toMatchObject({
        code: 'BLE_OTA_ABORT_TIMEOUT', status: 504,
      });
      await Promise.all([check, jest.advanceTimersByTimeAsync(4000)]);
      expect(firmwareOtaService.getOtaStatus(device.id)).toBe(before);
      await expect(firmwareOtaService.updateDeviceToLatest(device)).rejects.toMatchObject({
        code: 'OTA_ALREADY_IN_PROGRESS',
      });
    } finally {
      jest.useRealTimers();
      active.resolve({ ok: true });
    }
  });

  it.each([
    ['missing adapter', undefined, 'BLE_OTA_ABORT_UNCONFIRMED'],
    ['not aborted', async () => ({ ok: true, aborted: false }), 'BLE_OTA_ABORT_UNCONFIRMED'],
    ['negative ACK', async () => ({ ok: false, aborted: true }), 'BLE_OTA_ABORT_UNCONFIRMED'],
    ['rejected request', async () => { throw new Error('cancel transport lost'); }, 'BLE_OTA_ABORT_UNCONFIRMED'],
  ])('reports %s without changing live progress', async (_, abortBleOta, code) => {
    const started = deferred();
    const active = deferred();
    const [device] = connectBle('one', {
      startBleOta: (_, progress) => { started.resolve(progress); return active.promise; },
      abortBleOta,
    });
    try {
      await firmwareOtaService.updateDeviceToLatest(device);
      const progress = await started.promise;
      progress({ stage: 'downloading', progress: 10 });
      await expect(firmwareOtaService.abortDeviceOta(device.id)).rejects.toMatchObject({ code, status: 409 });
      progress({ stage: 'downloading', progress: 20 });
      expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({ active: true, progress: 20 });
    } finally {
      active.resolve({ ok: true });
    }
  });

  it('cancels queued and active OTA, then frees the slot for the next device', async () => {
    const started = deferred();
    const active = deferred();
    const abortBleOta = jest.fn(async () => {
      active.reject(Object.assign(new Error('蓝牙升级已取消'), { code: 'BLE_OTA_ABORTED' }));
      return { ok: true, aborted: true };
    });
    const [one] = connectBle('one', { startBleOta: () => { started.resolve(); return active.promise; }, abortBleOta });
    const [two, twoAdapter] = connectBle('two');
    const [three, threeAdapter] = connectBle('three');
    try {
      await firmwareOtaService.updateDevicesToLatest([one, two, three]);
      await started.promise;
      await expect(firmwareOtaService.abortDeviceOta('two')).resolves.toMatchObject({
        ok: true, aborted: true, status: { status: 'failed', transport: 'ble', msg: '蓝牙升级已取消' },
      });
      expect(abortBleOta).not.toHaveBeenCalled();
      await expect(firmwareOtaService.abortDeviceOta('one')).resolves.toMatchObject({
        ok: true, aborted: true, status: { active: false, code: 'BLE_OTA_ABORTED' },
      });
      expect(abortBleOta).toHaveBeenCalledTimes(1);
    } finally {
      active.resolve({ ok: true });
    }
    await firmwareOtaService.waitForBleOtaIdle();
    expect(twoAdapter.startBleOta).not.toHaveBeenCalled();
    expect(threeAdapter.startBleOta).toHaveBeenCalledTimes(1);
    expect(firmwareOtaService.getOtaStatus('one')).toMatchObject({ status: 'failed', transport: 'ble', msg: '蓝牙升级已取消' });
    await expect(firmwareOtaService.abortDeviceOta('one')).resolves.toMatchObject({ ok: true, aborted: false });
  });

  it('cancels an active download even when the injected fetcher ignores the signal', async () => {
    const stuck = deferred();
    binaryFetcher.mockImplementationOnce(() => stuck.promise);
    const [one, oneAdapter] = connectBle('one');
    const [two, twoAdapter] = connectBle('two');
    try {
      await firmwareOtaService.updateDevicesToLatest([one, two]);
      await expect(firmwareOtaService.abortDeviceOta('one')).resolves.toMatchObject({ aborted: true });
    } finally {
      stuck.resolve(raw);
    }
    await firmwareOtaService.waitForBleOtaIdle();
    expect(oneAdapter.startBleOta).not.toHaveBeenCalled();
    expect(twoAdapter.startBleOta).toHaveBeenCalledTimes(1);
    expect(firmwareOtaService.getOtaStatus('one')).toMatchObject({ status: 'failed', msg: '蓝牙升级已取消' });
  });

  it.each(['acknowledged', 'silent'])('holds the slot after a %s cancel times out and allows retry', async (ack) => {
    const started = deferred();
    const active = deferred();
    const firstRequest = deferred();
    const retryRequest = deferred();
    const abortBleOta = jest.fn()
      .mockReturnValueOnce(ack === 'silent' ? firstRequest.promise : Promise.resolve({ ok: true, aborted: true }))
      .mockReturnValueOnce(retryRequest.promise);
    const [device] = connectBle('one', {
      startBleOta: () => { started.resolve(); return active.promise; }, abortBleOta,
    });
    const [next, nextAdapter] = connectBle('next');
    try {
      await firmwareOtaService.updateDevicesToLatest([device, next]);
      await started.promise;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
      const cancel = () => firmwareOtaService.abortDeviceOta(device.id);
      const timeout = { code: 'BLE_OTA_ABORT_TIMEOUT', status: 504 };
      const first = expect(cancel()).rejects.toMatchObject(timeout);
      const concurrent = expect(cancel()).rejects.toMatchObject(timeout);
      await Promise.all([first, concurrent, jest.advanceTimersByTimeAsync(4000)]);
      expect(abortBleOta).toHaveBeenCalledTimes(1);
      expect(firmwareOtaService.getOtaStatus(device.id).active).toBe(true);
      expect(nextAdapter.startBleOta).not.toHaveBeenCalled();

      const retry = expect(cancel()).resolves.toMatchObject({
        ok: true, aborted: true, status: { active: false, code: 'BLE_OTA_ABORTED' },
      });
      firstRequest.resolve({ ok: false, aborted: false });
      active.reject(Object.assign(new Error('蓝牙升级已取消'), { code: 'BLE_OTA_ABORTED' }));
      retryRequest.resolve({ ok: true, aborted: true });
      await retry;
      expect(abortBleOta).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
      firstRequest.resolve({ ok: false });
      retryRequest.resolve({ ok: true, aborted: false });
      active.resolve({ ok: true });
    }
    await firmwareOtaService.waitForBleOtaIdle();
    expect(nextAdapter.startBleOta).toHaveBeenCalledTimes(1);
  });

  it('filters OTA reports by owner and refuses dual-transport starts until the current job settles', async () => {
    const started = deferred();
    const finish = deferred();
    const [device] = connectBle('dual', { startBleOta: () => { started.resolve(); return finish.promise; } });
    connectMqtt(device.id);
    deviceConnections.setControlConnection(device.id, 'mqtt');
    await firmwareOtaService.updateDeviceToLatest(device);
    deviceConnections.setControlConnection(device.id, 'ble');
    await expect(firmwareOtaService.updateDeviceToLatest(device)).rejects.toMatchObject({ code: 'OTA_ALREADY_IN_PROGRESS' });
    firmwareOtaService.recordOtaStatus(device.id, { status: 'failed' }, { sourceTransport: 'mqtt' });
    try {
      await firmwareOtaService.updateDeviceToLatest(device);
      await started.promise;
      const before = firmwareOtaService.getOtaStatus(device.id);
      expect(firmwareOtaService.recordOtaStatus(device.id, { status: 'success' }, { sourceTransport: 'mqtt' })).toBe(before);
      deviceConnections.setControlConnection(device.id, 'mqtt');
      await expect(firmwareOtaService.updateDeviceToLatest(device)).rejects.toMatchObject({ code: 'OTA_ALREADY_IN_PROGRESS' });
      expect(mqttClient.publish).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve({ ok: true });
    }
  });

  it.each(['queued', 'downloading'])('rejects a direct transport switch while a BLE job is %s', async (stage) => {
    const barrier = deferred();
    const started = deferred();
    const [device, adapter] = connectBle('dual');
    connectMqtt(device.id);
    try {
      if (stage === 'queued') {
        const [first] = connectBle('first', { startBleOta: () => { started.resolve(); return barrier.promise; } });
        await firmwareOtaService.updateDevicesToLatest([first, device]);
      } else {
        binaryFetcher.mockImplementationOnce(() => { started.resolve(); return barrier.promise; });
        await firmwareOtaService.updateDeviceToLatest(device);
      }
      await started.promise;
      deviceConnections.setControlConnection(device.id, 'mqtt');
    } finally {
      barrier.resolve(stage === 'queued' ? { ok: true } : raw);
    }
    await firmwareOtaService.waitForBleOtaIdle();
    expect(adapter.startBleOta).not.toHaveBeenCalled();
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'failed', active: false, code: 'BLE_OTA_TRANSPORT_CHANGED',
    });
  });

  it.each(['progress', 'adapter code', 'adapter committed flag'])('refuses cancellation after FINISH as detected by %s', async (source) => {
    const started = deferred();
    const finish = deferred();
    const abort = jest.fn(async () => (source === 'adapter committed flag'
      ? { ok: true, aborted: false, committed: true }
      : { ok: true, aborted: false, code: 'BLE_OTA_CANNOT_ABORT_FINISHING' }));
    const [device] = connectBle('finishing', {
      startBleOta: (_, progress) => {
        if (source === 'progress') progress({ stage: 'verifying', progress: 99 });
        started.resolve();
        return finish.promise;
      },
      abortBleOta: abort,
    });
    try {
      await firmwareOtaService.updateDeviceToLatest(device);
      await started.promise;
      await expect(firmwareOtaService.abortDeviceOta(device.id)).rejects.toMatchObject({
        code: 'BLE_OTA_CANNOT_ABORT_FINISHING', status: 409,
      });
      expect(abort).toHaveBeenCalledTimes(source === 'progress' ? 0 : 1);
      expect(firmwareOtaService.hasActiveOta(device.id)).toBe(true);
    } finally {
      finish.resolve({ ok: true });
    }
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'awaiting_reboot',
      active: true,
      doneConfirmed: true,
      versionConfirmed: false,
    });
    await expect(firmwareOtaService.abortDeviceOta(device.id)).rejects.toMatchObject({
      code: 'BLE_OTA_CANNOT_ABORT_FINISHING', status: 409,
    });
  });

  it.each(['progress after ACK', 'result before ACK'])('keeps commit authoritative with %s', async (race) => {
    const started = deferred();
    const finish = deferred();
    const ack = deferred();
    const [device] = connectBle('finishing', {
      startBleOta: (_, progress) => { started.resolve(progress); return finish.promise; },
      abortBleOta: () => ack.promise,
    });
    try {
      await firmwareOtaService.updateDeviceToLatest(device);
      const progress = await started.promise;
      const cancel = expect(firmwareOtaService.abortDeviceOta(device.id)).rejects.toMatchObject({
        code: 'BLE_OTA_CANNOT_ABORT_FINISHING', status: 409,
      });
      if (race === 'progress after ACK') {
        ack.resolve({ ok: true, aborted: true });
        await new Promise((resolve) => setImmediate(resolve));
        progress({ stage: 'verifying', progress: 99 });
        expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({ stage: 'verifying' });
      }
      finish.resolve({ ok: true, committed: true });
      await cancel;
      expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({ active: true, stage: 'awaiting_reboot' });
    } finally {
      ack.resolve({ ok: true, aborted: true });
      finish.resolve({ ok: true });
    }
  });

  it('does not accept local cancellation before a negative device acknowledgement', async () => {
    const started = deferred();
    const active = deferred();
    const ack = deferred();
    const [device] = connectBle('one', {
      startBleOta: () => { started.resolve(); return active.promise; },
      abortBleOta: () => ack.promise,
    });
    await firmwareOtaService.updateDeviceToLatest(device);
    await started.promise;
    const cancel = expect(firmwareOtaService.abortDeviceOta(device.id)).rejects.toMatchObject({
      code: 'BLE_OTA_ABORT_UNCONFIRMED', status: 409,
    });
    active.reject(Object.assign(new Error('interrupted locally'), { code: 'BLE_OTA_ABORTED' }));
    await firmwareOtaService.waitForBleOtaIdle();
    ack.resolve({ ok: false, aborted: false });
    await cancel;
  });

  it('does not count a link failure following a positive abort ACK as a confirmed cancellation', async () => {
    const started = deferred();
    const active = deferred();
    const [device] = connectBle('one', {
      startBleOta: () => { started.resolve(); return active.promise; },
      abortBleOta: async () => ({ ok: true, aborted: true }),
    });
    try {
      await firmwareOtaService.updateDeviceToLatest(device);
      await started.promise;
      const cancel = expect(firmwareOtaService.abortDeviceOta(device.id)).rejects.toMatchObject({
        code: 'BLE_OTA_ABORT_UNCONFIRMED', status: 409,
      });
      active.reject(Object.assign(new Error('fake link closed'), { code: 'BLE_OTA_DISCONNECTED' }));
      await cancel;
      expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({ active: false, code: 'BLE_OTA_DISCONNECTED' });
    } finally {
      active.resolve({ ok: true });
    }
  });

  it.each(['manifest', 'custom'])('enforces the firmware cap on the %s size before GATT', async (source) => {
    const size = firmwareOtaService.MAX_BLE_FIRMWARE_BYTES + 1;
    if (source === 'manifest') {
      firmwareOtaService.setManifestFetcher(async () => ({ ...manifest, firmwares: [{ ...entry, size_bytes: size }] }));
    } else {
      binaryFetcher.mockResolvedValueOnce(Buffer.alloc(size));
    }
    const [device, adapter] = connectBle('large');
    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(binaryFetcher).toHaveBeenCalledTimes(source === 'custom' ? 1 : 0);
    expect(adapter.startBleOta).not.toHaveBeenCalled();
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({ status: 'failed', code: 'FIRMWARE_TOO_LARGE' });
  });

  it.each([
    ['declared oversize', 4 * 1024 * 1024 + 1, 'FIRMWARE_TOO_LARGE'],
    ['declared mismatch', 1, 'FIRMWARE_SIZE_MISMATCH'],
    ['chunked oversize', null, 'FIRMWARE_SIZE_MISMATCH'],
  ])('cancels the default download immediately on %s', async (_, contentLength, code) => {
    const reader = {
      read: jest.fn().mockResolvedValue({ done: false, value: new Uint8Array(raw.length + 1) }),
      cancel: jest.fn().mockResolvedValue(undefined), releaseLock: jest.fn(),
    };
    const body = { getReader: jest.fn(() => reader), cancel: jest.fn().mockResolvedValue(undefined) };
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true, headers: { get: () => contentLength }, body,
    });
    firmwareOtaService.setBinaryFetcher();
    const [device, adapter] = connectBle('large');
    try {
      await firmwareOtaService.updateDeviceToLatest(device);
      await firmwareOtaService.waitForBleOtaIdle();
      expect(adapter.startBleOta).not.toHaveBeenCalled();
      expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({ status: 'failed', code });
      if (contentLength != null) {
        expect(body.cancel).toHaveBeenCalledTimes(1);
        expect(body.getReader).not.toHaveBeenCalled();
      } else {
        expect(reader.read).toHaveBeenCalledTimes(1);
        expect(reader.cancel).toHaveBeenCalledTimes(1);
        expect(reader.releaseLock).toHaveBeenCalledTimes(1);
      }
    } finally {
      fetch.mockRestore();
    }
  });

  it.each([
    [{ size_bytes: raw.length + 1 }, null, /大小/],
    [{ size_bytes: undefined }, null, /大小/],
    [{ sha256: '0'.repeat(64) }, null, /SHA-256/],
    [{ sha256: undefined }, null, /SHA-256/],
    [{}, new Error('download failed'), /download failed/],
  ])('fails invalid downloads with %j before writing over BLE', async (fields, fetchError, message) => {
    firmwareOtaService.setManifestFetcher(async () => ({ ...manifest, firmwares: [{ ...entry, ...fields }] }));
    if (fetchError) binaryFetcher.mockRejectedValueOnce(fetchError);
    const [device, adapter] = connectBle('device');
    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(adapter.startBleOta).not.toHaveBeenCalled();
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'failed', transport: 'ble', msg: expect.stringMatching(message),
    });
  });

  it('resolves all hardware types and a future manifest-only type without case/space restrictions', async () => {
    const types = ['TD01', 'DIANJI', 'QTZ', 'ZIDONGSUO', 'PJ01', 'QIYA', 'DZC01', 'CUNZHI01', 'RT01', 'DAN01', 'HX01', 'OSR6', 'FUTURE_99'];
    firmwareOtaService.setManifestFetcher(async () => ({
      ...manifest,
      firmwares: types.map((type) => ({ ...entry, device: ` ${type.toLowerCase()} ` })),
    }));
    const results = await firmwareOtaService.getLatestFirmwareForDevices(types.map((type) => ({ type: ` ${type} `, data: version })));
    expect(results.map((result) => result.firmware?.device.trim().toUpperCase())).toEqual(types);
    const [future, adapter] = connectBle('future', {}, { type: 'FUTURE_99' });
    await firmwareOtaService.updateDeviceToLatest(future);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(adapter.startBleOta).toHaveBeenCalledTimes(1);
  });

  it('settles awaiting_reboot to success when a new session confirms the target version (including lost DONE)', async () => {
    const [device] = connectBle('confirm-ok', {
      startBleOta: jest.fn(async () => ({ ok: true, committed: true, awaitingReboot: true, doneConfirmed: false })),
    }, {}, { sessionId: 'ble-s1' });

    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'awaiting_reboot',
      stage: 'confirming_version',
      active: true,
      doneConfirmed: false,
      versionConfirmed: false,
    });
    expect(firmwareOtaService.hasActiveOta(device.id)).toBe(true);

    // Pre-reboot session reporting old version must not settle the confirmation.
    const oldConn = deviceConnections.getConnectionRecord(device.id, 'ble');
    expect(firmwareOtaService.handleDeviceConnected(device.id, {
      connectionType: 'ble', sessionId: 'ble-s1', firmwareVersion: 'v1.1.0', connection: oldConn,
    })).toBeNull();
    expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

    // Reconnecting with the target version confirms success and releases the lock.
    firmwareOtaService.handleDeviceConnected(device.id, {
      connectionType: 'ble', sessionId: 'ble-s2', firmwareVersion: manifest.latest_version,
    });
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'success',
      stage: 'confirmed',
      active: false,
      progress: 100,
      doneConfirmed: false,
      versionConfirmed: true,
      confirmedVersion: manifest.latest_version,
    });
    expect(firmwareOtaService.hasActiveOta(device.id)).toBe(false);
  });

  it('marks awaiting_reboot as failed with BLE_OTA_ROLLBACK_DETECTED when device reconnects on the old version', async () => {
    const [device] = connectBle('confirm-rollback', {
      startBleOta: jest.fn(async () => ({ ok: true, committed: true, awaitingReboot: true, doneConfirmed: true })),
    }, {}, { sessionId: 'ble-old' });

    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

    firmwareOtaService.handleDeviceConnected(device.id, {
      connectionType: 'ble', sessionId: 'ble-new', firmwareVersion: 'v1.1.0',
    });

    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'failed',
      active: false,
      code: 'BLE_OTA_ROLLBACK_DETECTED',
      doneConfirmed: true,
      versionConfirmed: false,
      reportedVersion: 'v1.1.0',
    });
    expect(firmwareOtaService.hasActiveOta(device.id)).toBe(false);
  });

  it.each([
    [true, 'BLE_OTA_REBOOT_UNCONFIRMED'],
    [false, 'BLE_OTA_REBOOT_TIMEOUT'],
  ])('times out awaiting_reboot (doneConfirmed=%s) with %s and releases active lock', async (doneConfirmed, expectedCode) => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    try {
      firmwareOtaService.setRebootConfirmTimeoutMs(100);
      const [device] = connectBle(`timeout-${doneConfirmed}`, {
        startBleOta: jest.fn(async () => ({ ok: true, committed: true, awaitingReboot: true, doneConfirmed })),
      });
      await firmwareOtaService.updateDeviceToLatest(device);
      await firmwareOtaService.waitForBleOtaIdle();
      expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

      await jest.advanceTimersByTimeAsync(100);

      expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
        status: 'failed',
        active: false,
        code: expectedCode,
        doneConfirmed,
        versionConfirmed: false,
      });
      expect(firmwareOtaService.hasActiveOta(device.id)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts hung manifest fetches after the configured timeout with FIRMWARE_MANIFEST_TIMEOUT', async () => {
    const manifestService = require('../services/firmwareManifestService');
    expect(manifestService.DEFAULT_MANIFEST_TIMEOUT_MS).toBe(15000);
    jest.useFakeTimers();
    try {
      let abortedSignal = null;
      manifestService.setManifestTimeoutMs(50);
      manifestService.setManifestFetcher((_url, { signal }) => new Promise((_, reject) => {
        abortedSignal = signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));

      const fetching = firmwareOtaService.getLatestFirmwareForDevice({ type: 'CUNZHI01', data: version });
      const rejection = expect(fetching).rejects.toMatchObject({
        code: 'FIRMWARE_MANIFEST_TIMEOUT',
        status: 504,
      });
      await jest.advanceTimersByTimeAsync(50);
      await rejection;
      expect(abortedSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('replays early fresh BLE reconnects that arrive before startBleOta resolves (P1-B)', async () => {
    const deviceService = require('../services/deviceService');
    const [device] = connectBle('early-reconnect', {
      startBleOta: jest.fn(async (_payload, onProgress) => {
        onProgress({ stage: 'verifying', progress: 99 });
        // Device reboots and reconnects with a fresh BLE session BEFORE the final IPC arrives.
        deviceConnections.registerConnection('early-reconnect', 'ble', {
          kind: 'ble',
          sessionId: 'ble-s2',
          send: jest.fn(),
        }, { sessionId: 'ble-s2', firmwareVersion: manifest.latest_version });
        const newConn = deviceConnections.getConnectionRecord('early-reconnect', 'ble');
        firmwareOtaService.handleDeviceConnected('early-reconnect', {
          connectionType: 'ble',
          sessionId: 'ble-s2',
          firmwareVersion: manifest.latest_version,
          connection: newConn,
          isNewConnection: true,
        });
        return { ok: true, committed: true, awaitingReboot: true, doneConfirmed: true };
      }),
    }, {}, { sessionId: 'ble-s1' });
    expect(deviceService).toBeDefined();

    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();

    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'success',
      stage: 'confirmed',
      active: false,
      versionConfirmed: true,
      confirmedVersion: manifest.latest_version,
    });
    expect(firmwareOtaService.hasActiveOta(device.id)).toBe(false);
  });

  it('rejects pre-existing serial/MQTT version reports without fresh session evidence and accepts post-disconnect reconnects (P1-B)', async () => {
    const [device] = connectBle('multi-channel', {
      startBleOta: jest.fn(async (_payload, onProgress) => {
        onProgress({ stage: 'verifying', progress: 99 });
        return { ok: true, committed: true, awaitingReboot: true, doneConfirmed: true };
      }),
    }, {}, { sessionId: 'ble-s1' });
    // Pre-existing serial & MQTT channels established before FINISH.
    deviceConnections.registerConnection(device.id, 'serial', { kind: 'serial', send: jest.fn() }, { firmwareVersion: 'v1.1.0' });
    deviceConnections.registerConnection(device.id, 'mqtt', { kind: 'mqtt', send: jest.fn() }, { firmwareVersion: 'v1.1.0' });
    const oldSerial = deviceConnections.getConnectionRecord(device.id, 'serial');
    const oldMqtt = deviceConnections.getConnectionRecord(device.id, 'mqtt');

    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

    // Pre-existing serial reporting target version while old BLE is still registered must be ignored.
    expect(firmwareOtaService.handleDeviceVersionReport(device.id, {
      connectionType: 'serial', firmwareVersion: manifest.latest_version, connection: oldSerial,
    })).toBeNull();
    expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

    // Old BLE disconnects, then stale pre-existing MQTT reports old version -> must NOT falsely mark rollback.
    const oldBle = deviceConnections.getConnectionRecord(device.id, 'ble');
    deviceConnections.unregisterConnection(device.id, 'ble');
    firmwareOtaService.handleDeviceDisconnected(device.id, {
      connectionType: 'ble', sessionId: 'ble-s1', connection: oldBle,
    });
    expect(firmwareOtaService.handleDeviceVersionReport(device.id, {
      connectionType: 'mqtt', firmwareVersion: 'v1.1.0', connection: oldMqtt,
    })).toBeNull();
    expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

    // Serial actually disconnects and reconnects after reboot with target version -> confirms success.
    deviceConnections.unregisterConnection(device.id, 'serial');
    deviceConnections.registerConnection(device.id, 'serial', { kind: 'serial', send: jest.fn() }, {
      firmwareVersion: manifest.latest_version,
    });
    const freshSerial = deviceConnections.getConnectionRecord(device.id, 'serial');
    firmwareOtaService.handleDeviceConnected(device.id, {
      connectionType: 'serial',
      firmwareVersion: manifest.latest_version,
      connection: freshSerial,
      isNewConnection: true,
    });
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'success',
      versionConfirmed: true,
      confirmedVersion: manifest.latest_version,
    });
  });

  it('orders SemVer prereleases and build metadata strictly and keeps forced same-version reflash unconfirmed without image evidence (P1-B)', async () => {
    expect(firmwareOtaService.compareVersions('v1.2.3-rc.1', 'v1.2.3')).toBe(-1);
    expect(firmwareOtaService.compareVersions('v1.2.3', 'v1.2.3-rc.1')).toBe(1);
    expect(firmwareOtaService.compareVersions('1.2.3+aaa', '1.2.3+bbb')).toBe(0);
    expect(firmwareOtaService.compareVersions('1.2.3-rc.2', '1.2.3-rc.10')).toBe(-1);
    expect(firmwareOtaService.isUpdateAvailable('v1.2.3-rc.1', 'v1.2.3')).toBe(true);
    expect(firmwareOtaService.isUpdateAvailable('v1.2.3+aaa', 'v1.2.3+bbb')).toBe(false);

    // Forced same-version reflash without boot/image change evidence stays awaiting_reboot.
    const [device] = connectBle('same-ver-reflash', {
      startBleOta: jest.fn(async () => ({ ok: true, committed: true, awaitingReboot: true, doneConfirmed: true })),
    }, { data: { ver: manifest.latest_version } }, { sessionId: 'ble-s1', firmwareVersion: manifest.latest_version });

    await firmwareOtaService.updateDeviceToLatest(device, { force: true });
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

    expect(firmwareOtaService.handleDeviceConnected(device.id, {
      connectionType: 'ble', sessionId: 'ble-s2', firmwareVersion: manifest.latest_version,
    })).toBeNull();
    expect(firmwareOtaService.getOtaStatus(device.id).status).toBe('awaiting_reboot');

    // Distinct image/build evidence allows confirmation.
    firmwareOtaService.handleDeviceConnected(device.id, {
      connectionType: 'ble',
      sessionId: 'ble-s3',
      firmwareVersion: manifest.latest_version,
      imageChanged: true,
    });
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'success',
      versionConfirmed: true,
    });
  });

  it('deduplicates concurrent in-flight manifest fetches and recovers cleanly after timeout (P2-C)', async () => {
    const manifestService = require('../services/firmwareManifestService');
    jest.useFakeTimers();
    try {
      let calls = 0;
      let capturedSignal = null;
      manifestService.setManifestTimeoutMs(40);
      manifestService.setManifestFetcher((_url, { signal }) => {
        calls += 1;
        capturedSignal = signal;
        if (calls === 1) {
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return Promise.resolve(manifest);
      });

      const req1 = firmwareOtaService.getLatestFirmwareForDevice({ type: 'CUNZHI01', data: version });
      const req2 = firmwareOtaService.getLatestFirmwareForDevice({ type: 'CUNZHI01', data: version });
      expect(calls).toBe(1);

      const rej1 = expect(req1).rejects.toMatchObject({ code: 'FIRMWARE_MANIFEST_TIMEOUT', status: 504 });
      const rej2 = expect(req2).rejects.toMatchObject({ code: 'FIRMWARE_MANIFEST_TIMEOUT', status: 504 });
      await jest.advanceTimersByTimeAsync(40);
      await Promise.all([rej1, rej2]);
      expect(capturedSignal?.aborted).toBe(true);

      // Subsequent retry succeeds with a fresh fetch.
      const recovered = await firmwareOtaService.getLatestFirmwareForDevice({ type: 'CUNZHI01', data: version });
      expect(calls).toBe(2);
      expect(recovered.latestVersion).toBe(manifest.latest_version);
    } finally {
      jest.useRealTimers();
    }
  });

  it('surfaces BLE_OTA_DEVICE_MISMATCH with clear error code and message (#54)', async () => {
    const [device] = connectBle('mismatch-dev', {
      startBleOta: jest.fn(async () => {
        throw Object.assign(new Error('待刷固件机型与当前设备不匹配，设备已拒绝升级'), {
          code: 'BLE_OTA_DEVICE_MISMATCH',
        });
      }),
    });

    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus(device.id)).toMatchObject({
      status: 'failed',
      code: 'BLE_OTA_DEVICE_MISMATCH',
      msg: expect.stringContaining('不匹配'),
    });
  });

  it('confirms dual-mode MQTT+BLE OTA within 60s when MQTT reuses unchanged connectionSeq with new target version (P1-2)', async () => {
    firmwareOtaService.setManifestFetcher(async () => ({ ...manifest, latest_version: 'v1.1.43', firmwares: [entry] }));
    // 1. Device initially online over MQTT with v1.1.42 (connectionSeq = 1).
    deviceConnections.registerConnection('dual-mode', 'mqtt', { kind: 'mqtt', send: jest.fn() }, {
      firmwareVersion: 'v1.1.42',
    });
    const mqttRecord = deviceConnections.getConnectionRecord('dual-mode', 'mqtt');
    const [device] = connectBle('dual-mode', {
      startBleOta: jest.fn(async (_payload, onProgress) => {
        onProgress({ stage: 'verifying', progress: 99 });
        return { ok: true, committed: true, awaitingReboot: true, doneConfirmed: true };
      }),
    }, { data: { ver: 'v1.1.42' } }, { sessionId: 'ble-s1', firmwareVersion: 'v1.1.42' });
    deviceConnections.setControlConnection('dual-mode', 'ble');

    await firmwareOtaService.updateDeviceToLatest(device);
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus('dual-mode').status).toBe('awaiting_reboot');

    // Old BLE disconnects.
    const oldBle = deviceConnections.getConnectionRecord('dual-mode', 'ble');
    deviceConnections.unregisterConnection('dual-mode', 'ble');
    firmwareOtaService.handleDeviceDisconnected('dual-mode', {
      connectionType: 'ble', sessionId: 'ble-s1', connection: oldBle,
    });

    // Stale MQTT heartbeat carrying old version v1.1.42 (unchanged connectionSeq) must NOT mark rollback.
    expect(firmwareOtaService.handleDeviceVersionReport('dual-mode', {
      connectionType: 'mqtt', firmwareVersion: 'v1.1.42', connection: mqttRecord,
    })).toBeNull();
    expect(firmwareOtaService.getOtaStatus('dual-mode').status).toBe('awaiting_reboot');

    // Within 60s, device reboots and publishes MQTT report with new target version (same MQTT record, unchanged seq).
    deviceConnections.registerConnection('dual-mode', 'mqtt', { kind: 'mqtt', send: jest.fn() }, {
      firmwareVersion: 'v1.1.43',
    });
    const reusedMqtt = deviceConnections.getConnectionRecord('dual-mode', 'mqtt');
    expect(reusedMqtt.connectionSeq).toBe(mqttRecord.connectionSeq);
    firmwareOtaService.handleDeviceVersionReport('dual-mode', {
      connectionType: 'mqtt', firmwareVersion: 'v1.1.43', connection: reusedMqtt,
    });

    expect(firmwareOtaService.getOtaStatus('dual-mode')).toMatchObject({
      status: 'success',
      stage: 'confirmed',
      active: false,
      versionConfirmed: true,
      confirmedVersion: 'v1.1.43',
    });
    expect(firmwareOtaService.hasActiveOta('dual-mode')).toBe(false);
  });

  it('does not replay pre-disconnect MQTT reports as rollback, blocks MQTT ota_status during pending reboot, and rejects missing-target downgrade (P1-3)', async () => {
    firmwareOtaService.setManifestFetcher(async () => ({ ...manifest, latest_version: 'v1.1.43', firmwares: [entry] }));
    // 1. Pre-disconnect first-time MQTT report during verifying must NOT trigger BLE_OTA_ROLLBACK_DETECTED.
    let finishOta;
    let onVerifying;
    const verifyingEntered = new Promise((resolve) => { onVerifying = resolve; });
    const [dev1] = connectBle('pre-disc-mqtt', {
      startBleOta: jest.fn((_payload, onProgress) => new Promise((resolve) => {
        onProgress({ stage: 'verifying', progress: 99 });
        onVerifying();
        finishOta = () => resolve({ ok: true, committed: true, awaitingReboot: true, doneConfirmed: true });
      })),
    }, { data: { ver: 'v1.1.42' } }, { sessionId: 'ble-1', firmwareVersion: 'v1.1.42' });

    await firmwareOtaService.updateDeviceToLatest(dev1);
    await verifyingEntered;

    // Brand-new MQTT arrives BEFORE old BLE disconnects, still reporting old version.
    deviceConnections.registerConnection('pre-disc-mqtt', 'mqtt', { kind: 'mqtt', send: jest.fn() }, {
      firmwareVersion: 'v1.1.42',
    });
    const preDiscMqtt = deviceConnections.getConnectionRecord('pre-disc-mqtt', 'mqtt');
    firmwareOtaService.handleDeviceConnected('pre-disc-mqtt', {
      connectionType: 'mqtt', firmwareVersion: 'v1.1.42', connection: preDiscMqtt, isNewConnection: true,
    });

    // Now old BLE disconnects and OTA finishes into awaiting_reboot.
    const oldBle1 = deviceConnections.getConnectionRecord('pre-disc-mqtt', 'ble');
    deviceConnections.unregisterConnection('pre-disc-mqtt', 'ble');
    firmwareOtaService.handleDeviceDisconnected('pre-disc-mqtt', {
      connectionType: 'ble', sessionId: 'ble-1', connection: oldBle1,
    });
    finishOta();
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus('pre-disc-mqtt').status).toBe('awaiting_reboot');

    // 2. While pendingRebootConfirmations is active, late MQTT ota_status must NOT overwrite status.
    firmwareOtaService.recordOtaStatus('pre-disc-mqtt', { status: 'success', progress: 100, msg: 'stale mqtt' }, {
      sourceTransport: 'mqtt',
    });
    expect(firmwareOtaService.getOtaStatus('pre-disc-mqtt').status).toBe('awaiting_reboot');

    // 3. Missing targetVersion must NOT confirm a downgrade (1.2.2 -> 0.9.9).
    firmwareOtaService.setManifestFetcher(async () => ({ ...manifest, latest_version: null, firmwares: [entry] }));
    const [dev2] = connectBle('missing-target', {
      startBleOta: jest.fn(async () => ({ ok: true, committed: true, awaitingReboot: true, doneConfirmed: true })),
    }, { data: { ver: 'v1.2.2' } }, { sessionId: 'ble-mt-1', firmwareVersion: 'v1.2.2' });
    await firmwareOtaService.updateDeviceToLatest(dev2, { force: true });
    await firmwareOtaService.waitForBleOtaIdle();
    expect(firmwareOtaService.getOtaStatus('missing-target').status).toBe('awaiting_reboot');

    expect(firmwareOtaService.handleDeviceConnected('missing-target', {
      connectionType: 'ble', sessionId: 'ble-mt-2', firmwareVersion: 'v0.9.9',
    })).toBeNull();
    expect(firmwareOtaService.getOtaStatus('missing-target').status).toBe('awaiting_reboot');
  });

  it('enforces strict SemVer 2.0 comparison and per-caller AbortSignal on manifest fetch (P2)', async () => {
    const manifestService = require('../services/firmwareManifestService');
    expect(manifestService.compareVersions('1.2.3-ALPHA', '1.2.3-alpha')).toBeLessThan(0);
    expect(manifestService.compareVersions('1.2.3-9007199254740992', '1.2.3-9007199254740993')).toBeLessThan(0);
    expect(manifestService.isValidVersion('1..2.3')).toBe(false);
    expect(manifestService.compareVersions('1..2.3', '1.2.3')).not.toBe(0);
    expect(manifestService.isSameReleaseVersion('1..2.3', '1.2.3')).toBe(false);

    // Caller AbortSignal releases only its own waiter without aborting other concurrent waiters.
    let resolveFetch;
    let sharedSignal = null;
    manifestService.setManifestFetcher((_url, { signal }) => {
      sharedSignal = signal;
      return new Promise((resolve) => { resolveFetch = () => resolve(manifest); });
    });
    const controller = new AbortController();
    const abortedCall = manifestService.fetchLatestManifest({ signal: controller.signal });
    const survivorCall = manifestService.fetchLatestManifest();
    controller.abort(new Error('caller cancelled'));
    await expect(abortedCall).rejects.toMatchObject({ code: 'FIRMWARE_MANIFEST_ABORTED' });
    expect(sharedSignal?.aborted).toBe(false);
    resolveFetch();
    await expect(survivorCall).resolves.toEqual(manifest);
  });
});
