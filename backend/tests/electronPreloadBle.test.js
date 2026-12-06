jest.mock('electron', () => ({
  ipcRenderer: {
    invoke: jest.fn(),
    on: jest.fn(),
    removeListener: jest.fn(),
    send: jest.fn(),
  },
}));

const { BLE_UUIDS, UNDERSILICON_BLE_NAME_PREFIXES } = require('../../electron/ble/protocol');

describe('Electron BLE preload API', () => {
  const originalWindow = global.window;
  const originalNavigator = Object.getOwnPropertyDescriptor(global, 'navigator');

  afterEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
    if (originalWindow === undefined) delete global.window;
    else global.window = originalWindow;

    if (originalNavigator) Object.defineProperty(global, 'navigator', originalNavigator);
    else delete global.navigator;
  });

  it('scans BLUFI, UnderSilicon names and the firmware service on Windows', async () => {
    const { ipcRenderer } = require('electron');
    const cancelled = Object.assign(new Error('Selection cancelled'), { name: 'NotFoundError' });
    const requestDevice = jest.fn().mockRejectedValue(cancelled);
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice } },
    });

    require('../../electron/preload');

    await expect(global.window.bleApi.connect()).rejects.toBe(cancelled);
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(1, 'ble:begin-scan', 'device');
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(2, 'ble:end-scan', undefined);
    expect(ipcRenderer.invoke.mock.invocationCallOrder[0]).toBeLessThan(requestDevice.mock.invocationCallOrder[0]);
    expect(requestDevice).toHaveBeenCalledWith({
      filters: [
        { namePrefix: 'BLUFI' }, { services: [BLE_UUIDS.service] },
        ...UNDERSILICON_BLE_NAME_PREFIXES.map((namePrefix) => ({ namePrefix })),
      ],
      optionalServices: [BLE_UUIDS.service],
    });
  });

  it('routes OTA start, progress, failure, success and abort through the connected client', async () => {
    const { ipcRenderer } = require('electron');
    const { BleDeviceClient } = require('../../electron/ble/deviceClient');
    const id = 'ble:mock-ota';
    const run = jest.spyOn(BleDeviceClient.prototype, 'runBleOta').mockImplementation(async (_, options) => {
      options.onProgress({ stage: 'start' });
      return { ok: true };
    });
    const abort = jest.spyOn(BleDeviceClient.prototype, 'abortBleOta').mockResolvedValue({ ok: true, aborted: true });
    jest.spyOn(BleDeviceClient.prototype, 'connect').mockResolvedValue({ id, otaSupported: true });
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: async () => ({ id, gatt: {} }) } },
    });
    require('../../electron/preload');
    await global.window.bleApi.connect();
    const invoke = (channel, request) => ipcRenderer.on.mock.calls.find(([key]) => key === channel)[1]({}, request);
    const request = { id, requestId: 'r1', payload: { wireData: Uint8Array.of(1) } };
    await invoke('ble:ota-start', request);
    expect(run).toHaveBeenCalledWith(request.payload, { requestId: 'r1', onProgress: expect.any(Function) });
    expect(ipcRenderer.send).toHaveBeenNthCalledWith(1, 'ble:ota-progress', {
      id, requestId: 'r1', progress: { stage: 'starting', progress: 0, msg: '正在准备设备蓝牙升级...' },
    });
    expect(ipcRenderer.send.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
    expect(ipcRenderer.send).toHaveBeenCalledWith('ble:ota-progress', { id, requestId: 'r1', progress: { stage: 'start' } });
    expect(ipcRenderer.send).toHaveBeenCalledWith('ble:ota-result', { id, requestId: 'r1', ok: true, result: { ok: true } });
    await invoke('ble:ota-abort', { id, requestId: 'r1', abortRequestId: 'a1' });
    expect(abort).toHaveBeenCalledWith('r1');
    expect(ipcRenderer.send).toHaveBeenLastCalledWith('ble:ota-abort-result', {
      id, requestId: 'r1', abortRequestId: 'a1', ok: true, aborted: true,
    });
    run.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { code: 'BLE_OTA_ABORTED' }));
    await invoke('ble:ota-start', request);
    expect(ipcRenderer.send).toHaveBeenLastCalledWith('ble:ota-result', { id, requestId: 'r1', ok: false, code: 'BLE_OTA_ABORTED', error: 'cancelled' });
    await invoke('ble:ota-start', { ...request, id: 'missing' });
    expect(ipcRenderer.send).toHaveBeenLastCalledWith('ble:ota-result', expect.objectContaining({
      id: 'missing', requestId: 'r1', ok: false, code: 'BLE_DEVICE_NOT_CONNECTED',
    }));
    jest.restoreAllMocks();
  });

  it('wraps only the BLUFI provisioning scan and clears its scan ID on cancellation', async () => {
    const { ipcRenderer } = require('electron');
    ipcRenderer.invoke.mockResolvedValueOnce({ ok: true, scanId: 13 });
    const requestDevice = jest.fn().mockRejectedValue(new Error('cancelled'));
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', { configurable: true, value: { bluetooth: { requestDevice } } });
    require('../../electron/preload');
    await expect(global.window.provisionApi.provision({ ssid: 'test', password: 'test' })).rejects.toThrow();
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(1, 'ble:begin-scan', 'blufi');
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(2, 'ble:end-scan', 13);
    expect(ipcRenderer.invoke.mock.invocationCallOrder[0]).toBeLessThan(requestDevice.mock.invocationCallOrder[0]);
  });

  it('exposes provisioning device selection and scan result IPC', async () => {
    const { ipcRenderer } = require('electron');
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: jest.fn() } },
    });
    ipcRenderer.invoke.mockResolvedValue({ ok: true });

    require('../../electron/preload');

    expect(global.window.provisionApi.isSupported()).toBe(true);
    await global.window.provisionApi.selectDevice('device-1');
    await global.window.provisionApi.cancelSelection();
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(1, 'ble:select-device', 'device-1');
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(2, 'ble:cancel-selection');

    const callback = jest.fn();
    const dispose = global.window.provisionApi.onScanResults(callback);
    const listener = ipcRenderer.on.mock.calls.find(([channel]) => channel === 'ble:scan-results')[1];
    listener({}, [{ id: 'device-1', name: 'BLUFI_DEVICE' }]);
    expect(callback).toHaveBeenCalledWith([{ id: 'device-1', name: 'BLUFI_DEVICE' }]);

    dispose();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('ble:scan-results', listener);
  });

  it('includes the official YCY EMS service for Windows Web Bluetooth', async () => {
    const cancelled = Object.assign(new Error('Selection cancelled'), { name: 'NotFoundError' });
    const requestDevice = jest.fn().mockRejectedValue(cancelled);
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice } },
    });

    require('../../electron/preload');

    await expect(global.window.ycyBleApi.connect()).rejects.toBe(cancelled);
    expect(requestDevice).toHaveBeenCalledWith(expect.objectContaining({
      acceptAllDevices: true,
      optionalServices: expect.arrayContaining(['98a9cd00-ca0a-4cf8-9f85-e93949467558']),
    }));
  });

  it('brandBle connect scans all nearby brand devices without namePrefix', async () => {
    const cancelled = Object.assign(new Error('Selection cancelled'), { name: 'NotFoundError' });
    const requestDevice = jest.fn().mockRejectedValue(cancelled);
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice } },
    });
    jest.resetModules();
    require('../../electron/preload');
    await expect(global.window.brandBleApi.connect()).rejects.toBe(cancelled);
    expect(requestDevice).toHaveBeenCalledWith(expect.objectContaining({
      acceptAllDevices: true,
      optionalServices: expect.arrayContaining([
        '955a180b-0fe2-f5aa-a094-84b8d4f3e8ad',
        '0000ff40-0000-1000-8000-00805f9b34fb',
      ]),
    }));
  });

  it('getKnownDevices 用 getDevices，不弹选择框', async () => {
    const requestDevice = jest.fn();
    const getDevices = jest.fn().mockResolvedValue([{ id: 'chrome-1', name: 'YCY-FJB-03' }]);
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice, getDevices } },
    });
    require('../../electron/preload');
    await expect(global.window.brandBleApi.getKnownDevices()).resolves.toEqual([
      { id: 'chrome-1', name: 'YCY-FJB-03' },
    ]);
    expect(requestDevice).not.toHaveBeenCalled();
  });

  it('connectKnown 找不到已授权设备时不调用 requestDevice', async () => {
    const requestDevice = jest.fn();
    const getDevices = jest.fn().mockResolvedValue([]);
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice, getDevices } },
    });
    require('../../electron/preload');
    await expect(global.window.brandBleApi.connectKnown('chrome-1')).rejects.toThrow(/不可见/);
    expect(requestDevice).not.toHaveBeenCalled();
  });

  it('autoConnectScan 先 begin-auto-select 再 requestDevice', async () => {
    const { ipcRenderer } = require('electron');
    const cancelled = Object.assign(new Error('Selection cancelled'), { name: 'NotFoundError' });
    const requestDevice = jest.fn().mockRejectedValue(cancelled);
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice } },
    });
    ipcRenderer.invoke.mockResolvedValue({ ok: true });
    require('../../electron/preload');
    await expect(global.window.brandBleApi.autoConnectScan()).rejects.toBe(cancelled);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('brandBle:begin-auto-select');
    expect(requestDevice).toHaveBeenCalled();
  });
});

// 回归：preload 判「是不是郊狼」的名单曾漏 YSKJ，导致 YSKJ* 广播的郊狼设备
// 被 YcyBleClient 接管，用役次元 0x35 帧写郊狼 GATT（连上却不响应）。
// 名单改为复用后端权威定义，此处守住该契约。
describe('品牌分派名单', () => {
  const { DGLAB_V2_NAMES } = require('../../electron/ble/brandDeviceClient');
  const { DGLAB_V2_NAMES: backendNames } = require('../brands/protocols/dglabV2');

  it('preload 侧名单与后端权威定义同源', () => {
    expect(DGLAB_V2_NAMES).toEqual(backendNames);
  });

  it('YSKJ 归郊狼，役次元各型号不受影响', () => {
    const keys = [...DGLAB_V2_NAMES, '47L'];
    const isDglab = (name) => keys.some((k) => String(name).toUpperCase().includes(String(k).toUpperCase()));
    expect(isDglab('YSKJ-1234')).toBe(true);
    expect(isDglab('D-LAB ESTIM01')).toBe(true);
    expect(isDglab('47L-xx')).toBe(true);
    expect(isDglab('YCY-FJB-03')).toBe(false);
    expect(isDglab('YISK-003V3')).toBe(false);
    expect(isDglab('YYC-DJ-V2')).toBe(false);
  });
});
