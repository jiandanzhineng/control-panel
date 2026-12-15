const express = require('express');
const request = require('supertest');

jest.mock('../services/deviceService', () => ({
  getDeviceById: jest.fn(),
  listDevicesForApi: jest.fn(),
  setControlConnection: jest.fn(),
}));

jest.mock('../services/firmwareOtaService', () => ({
  getLatestFirmwareForDevice: jest.fn(),
  getLatestFirmwareForDevices: jest.fn(),
  updateDeviceToLatest: jest.fn(),
  updateDevicesToLatest: jest.fn(),
  abortDeviceOta: jest.fn(),
  blinkLatestDevices: jest.fn(),
  getOtaStatus: jest.fn(),
  onOtaStatus: jest.fn(),
}));

jest.mock('../services/nicknameService', () => ({
  setNickname: jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
}));

const deviceService = require('../services/deviceService');
const firmwareOtaService = require('../services/firmwareOtaService');

function createApp(remoteAddress) {
  const app = express();
  if (remoteAddress) app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress, configurable: true });
    next();
  });
  app.use(express.json());
  app.use('/api/devices', require('../routes/devices'));
  return app;
}

describe('device firmware routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['/firmware/batch/update-latest', '/dev01/firmware/update-latest', '/dev01/firmware/abort'])(
    'rejects non-loopback firmware mutations on %s', async (path) => {
      const res = await request(createApp('192.0.2.5')).post(`/api/devices${path}`).set('X-Forwarded-For', '127.0.0.1');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('REMOTE_LOCAL_ONLY');
      expect(firmwareOtaService.abortDeviceOta).not.toHaveBeenCalled();
      expect(firmwareOtaService.updateDeviceToLatest).not.toHaveBeenCalled();
      expect(firmwareOtaService.updateDevicesToLatest).not.toHaveBeenCalled();
    },
  );

  it('maps an in-progress OTA control-connection lock to 409', async () => {
    deviceService.setControlConnection.mockImplementationOnce(() => {
      throw Object.assign(new Error('OTA in progress'), { code: 'OTA_ALREADY_IN_PROGRESS' });
    });
    const res = await request(createApp()).put('/api/devices/dev01/control-connection').send({ type: 'ble' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OTA_ALREADY_IN_PROGRESS');
  });

  it('GET latest firmware returns service result', async () => {
    const device = { id: 'dev01', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.28' } };
    const latest = {
      supported: true,
      currentVersion: 'v1.1.28',
      latestVersion: 'v1.1.33',
      updateAvailable: true,
      firmware: { filename: 'under_silicon_CUNZHI01_v1.1.33.bin' },
    };

    deviceService.getDeviceById.mockReturnValue(device);
    firmwareOtaService.getLatestFirmwareForDevice.mockResolvedValue(latest);

    const res = await request(createApp()).get('/api/devices/dev01/firmware/latest');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(latest);
    expect(firmwareOtaService.getLatestFirmwareForDevice).toHaveBeenCalledWith(device);
  });

  it('POST update-latest maps service errors to HTTP status and code', async () => {
    const error = new Error('当前设备已是最新固件版本');
    error.code = 'ALREADY_LATEST';
    error.status = 409;

    deviceService.getDeviceById.mockReturnValue({ id: 'dev01', type: 'CUNZHI01', connected: true, data: {} });
    firmwareOtaService.updateDeviceToLatest.mockRejectedValue(error);

    const res = await request(createApp())
      .post('/api/devices/dev01/firmware/update-latest')
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ALREADY_LATEST',
      message: '当前设备已是最新固件版本',
    });
  });

  it('returns 404 when device does not exist', async () => {
    deviceService.getDeviceById.mockReturnValue(null);

    const res = await request(createApp()).get('/api/devices/missing/firmware/status');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('DEVICE_NOT_FOUND');
  });

  it('POST abort returns the current BLE OTA status', async () => {
    const result = { ok: true, aborted: true, status: { status: 'failed', transport: 'ble' } };
    deviceService.getDeviceById.mockReturnValue({ id: 'ble:dev' });
    firmwareOtaService.abortDeviceOta.mockResolvedValue(result);
    const res = await request(createApp()).post('/api/devices/ble%3Adev/firmware/abort');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(firmwareOtaService.abortDeviceOta).toHaveBeenCalledWith('ble:dev');
  });

  it('POST abort returns 404 for a missing device', async () => {
    deviceService.getDeviceById.mockReturnValue(null);
    const res = await request(createApp()).post('/api/devices/missing/firmware/abort');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('DEVICE_NOT_FOUND');
    expect(firmwareOtaService.abortDeviceOta).not.toHaveBeenCalled();
  });

  it('POST abort preserves service errors', async () => {
    deviceService.getDeviceById.mockReturnValue({ id: 'dev01' });
    firmwareOtaService.abortDeviceOta.mockRejectedValue(Object.assign(new Error('Cannot cancel'), { code: 'CANCEL_FAILED', status: 409 }));
    const res = await request(createApp()).post('/api/devices/dev01/firmware/abort');
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({ code: 'CANCEL_FAILED', message: 'Cannot cancel' });
  });

  it('GET batch firmware checks online devices and includes OTA status', async () => {
    const devices = [
      { id: 'dev01', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.28' } },
      { id: 'dev02', type: 'CUNZHI01', connected: false, data: { ver: 'v1.1.28' } },
    ];
    const latest = [{
      supported: true,
      currentVersion: 'v1.1.28',
      latestVersion: 'v1.1.33',
      updateAvailable: true,
      firmware: { filename: 'under_silicon_CUNZHI01_v1.1.33.bin' },
    }];
    const status = { deviceId: 'dev01', status: 'idle', progress: null };

    deviceService.listDevicesForApi.mockReturnValue(devices);
    firmwareOtaService.getLatestFirmwareForDevices.mockResolvedValue(latest);
    firmwareOtaService.getOtaStatus.mockReturnValue(status);

    const res = await request(createApp()).get('/api/devices/firmware/batch?scope=online');

    expect(res.status).toBe(200);
    expect(res.body.scope).toBe('online');
    expect(res.body.total).toBe(1);
    expect(res.body.devices[0]).toEqual({
      device: devices[0],
      firmware: latest[0],
      status,
    });
    expect(firmwareOtaService.getLatestFirmwareForDevices).toHaveBeenCalledWith([devices[0]]);
  });

  it('POST batch update requires device ids', async () => {
    const res = await request(createApp())
      .post('/api/devices/firmware/batch/update-latest')
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('DEVICE_IDS_REQUIRED');
  });

  it('POST batch update returns per-device results and missing devices', async () => {
    const device = { id: 'dev01', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.28' } };
    const result = {
      ok: true,
      requestedCount: 1,
      skippedCount: 0,
      failedCount: 0,
      results: [{ deviceId: 'dev01', ok: true, skipped: false, failed: false }],
    };

    deviceService.getDeviceById.mockImplementation((id) => (id === 'dev01' ? device : null));
    firmwareOtaService.updateDevicesToLatest.mockResolvedValue(result);

    const res = await request(createApp())
      .post('/api/devices/firmware/batch/update-latest')
      .send({ deviceIds: ['dev01', 'missing', 'dev01'] });

    expect(res.status).toBe(200);
    expect(res.body.requestedCount).toBe(1);
    expect(res.body.failedCount).toBe(1);
    expect(res.body.results).toHaveLength(2);
    expect(res.body.missing[0].deviceId).toBe('missing');
    expect(firmwareOtaService.updateDevicesToLatest).toHaveBeenCalledWith([device], { force: false });
  });

  it('POST batch blink latest checks online devices and publishes via device action helper', async () => {
    const devices = [
      { id: 'latest', type: 'CUNZHI01', connected: true, data: { ver: 'v1.1.33' } },
      { id: 'offline', type: 'CUNZHI01', connected: false, data: { ver: 'v1.1.33' } },
    ];
    const result = {
      ok: true,
      requestedCount: 1,
      skippedCount: 0,
      failedCount: 0,
      results: [{ deviceId: 'latest', ok: true, skipped: false, failed: false }],
    };

    deviceService.listDevicesForApi.mockReturnValue(devices);
    deviceService.publishDeviceAction = jest.fn();
    firmwareOtaService.blinkLatestDevices.mockResolvedValue(result);

    const res = await request(createApp())
      .post('/api/devices/firmware/batch/blink-latest')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(firmwareOtaService.blinkLatestDevices).toHaveBeenCalledWith(
      [devices[0]],
      expect.any(Function)
    );

    const publisher = firmwareOtaService.blinkLatestDevices.mock.calls[0][1];
    publisher('latest', 'blink');
    expect(deviceService.publishDeviceAction).toHaveBeenCalledWith('latest', 'blink');
  });
});
