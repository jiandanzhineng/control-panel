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

  it('assigns unique sessionId per BLE connection and ignores stale disconnect events from superseded sessions', async () => {
    const { ipcRenderer } = require('electron');
    const { BleDeviceClient } = require('../../electron/ble/deviceClient');
    const id = 'aabbccddeeff';
    const createdClients = [];
    jest.spyOn(BleDeviceClient.prototype, 'connect').mockImplementation(async function mockConnect() {
      createdClients.push(this);
      this.id = id;
      this.connected = true;
      return { id, type: 'RT01', connectionType: 'ble', otaSupported: true };
    });
    const breakerSpy = jest.spyOn(BleDeviceClient.prototype, 'tripGattCircuitBreaker').mockImplementation(() => {});
    ipcRenderer.invoke.mockResolvedValue({ ok: true, scanId: 1, generation: 1 });
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: async () => ({ id: 'browser-dev', gatt: {} }) } },
    });

    require('../../electron/preload');
    const firstMeta = await global.window.bleApi.connect();
    const secondMeta = await global.window.bleApi.connect();

    expect(firstMeta.sessionId).toBeTruthy();
    expect(secondMeta.sessionId).toBeTruthy();
    expect(secondMeta.sessionId).not.toBe(firstMeta.sessionId);

    const [oldClient, newClient] = createdClients;
    ipcRenderer.send.mockClear();
    oldClient.onEvent('disconnected', { id });
    expect(ipcRenderer.send).not.toHaveBeenCalledWith('ble:disconnected', expect.anything());
    expect(global.window.bleApi.connectedDeviceIds()).toEqual([id]);

    const disconnectSession = ipcRenderer.on.mock.calls.find(([key]) => key === 'ble:disconnect-session')[1];
    disconnectSession({}, { id, sessionId: firstMeta.sessionId });
    expect(breakerSpy).not.toHaveBeenCalled();

    disconnectSession({}, { id, sessionId: secondMeta.sessionId });
    expect(breakerSpy).toHaveBeenCalledTimes(1);
    expect(breakerSpy.mock.instances[0]).toBe(newClient);
    jest.restoreAllMocks();
  });

  it('disconnects an existing session on the same BluetoothDevice before reconnecting and ignores stale session commands', async () => {
    const { ipcRenderer } = require('electron');
    const { BleDeviceClient } = require('../../electron/ble/deviceClient');
    const id = 'aabbccddeeff';
    const sharedDevice = {
      id: 'shared-browser-dev',
      gatt: { connected: true, disconnect: jest.fn(() => { sharedDevice.gatt.connected = false; }) },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
    let connectCount = 0;
    let releaseSecondConnect;
    const secondConnectStarted = new Promise((resolve) => { releaseSecondConnect = resolve; });
    let finishSecondConnect;
    const secondConnectGate = new Promise((resolve) => { finishSecondConnect = resolve; });

    jest.spyOn(BleDeviceClient.prototype, 'connect').mockImplementation(async function mockConnect() {
      connectCount += 1;
      if (connectCount === 2) {
        sharedDevice.gatt.connected = true;
        releaseSecondConnect();
        await secondConnectGate;
      }
      this.id = id;
      this.connected = true;
      return { id, type: 'RT01', connectionType: 'ble', otaSupported: true };
    });

    ipcRenderer.invoke.mockResolvedValue({ ok: true, scanId: 1, generation: 1 });
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: async () => sharedDevice } },
    });

    require('../../electron/preload');
    const firstMeta = await global.window.bleApi.connect();

    const secondPromise = global.window.bleApi.connect();
    await secondConnectStarted;

    // Old session was cleanly disconnected before starting the new handshake; stale sessionId commands must not disconnect the new link.
    expect(sharedDevice.gatt.disconnect).toHaveBeenCalledTimes(1);
    const disconnectSession = ipcRenderer.on.mock.calls.find(([key]) => key === 'ble:disconnect-session')[1];
    disconnectSession({}, { id, sessionId: firstMeta.sessionId });
    expect(sharedDevice.gatt.disconnect).toHaveBeenCalledTimes(1);

    finishSecondConnect();
    const secondMeta = await secondPromise;
    expect(secondMeta.sessionId).not.toBe(firstMeta.sessionId);
    expect(sharedDevice.gatt.connected).toBe(true);
    jest.restoreAllMocks();
  });

  it('aborts in-flight connects on disconnectAll and propagates itemized safeStopConfirmed results (P0-A / P1-C)', async () => {
    const { ipcRenderer } = require('electron');
    const { BleDeviceClient } = require('../../electron/ble/deviceClient');
    const id = 'rt01-dev';
    jest.spyOn(BleDeviceClient.prototype, 'connect').mockResolvedValue({
      id, type: 'RT01', connectionType: 'ble', otaSupported: true,
    });
    jest.spyOn(BleDeviceClient.prototype, 'disconnect').mockResolvedValue({
      ok: false,
      safeStopConfirmed: false,
      linkClosed: true,
      failedSafeStopProperties: ['motor'],
    });
    ipcRenderer.invoke.mockResolvedValue({ ok: true, scanId: 1, generation: 1 });
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: async () => ({ id: 'browser-rt01', gatt: {} }) } },
    });

    require('../../electron/preload');
    await global.window.bleApi.connect();
    const singleResult = await global.window.bleApi.disconnect(id);
    expect(singleResult).toMatchObject({
      ok: false,
      safeStopConfirmed: false,
      linkClosed: true,
      failedSafeStopProperties: ['motor'],
    });

    await global.window.bleApi.connect();
    const onDisconnectAll = ipcRenderer.on.mock.calls.find(([key]) => key === 'ble:disconnect-all')[1];
    await onDisconnectAll({}, { requestId: 'disc-1', timeoutMs: 2500 });
    expect(BleDeviceClient.prototype.disconnect).toHaveBeenLastCalledWith({ totalTimeoutMs: 2500 });
    expect(ipcRenderer.send).toHaveBeenLastCalledWith('ble:disconnect-all-complete', expect.objectContaining({
      requestId: 'disc-1',
      ok: false,
      safeStopConfirmed: false,
      linkClosed: true,
      unconfirmedDeviceIds: [id],
    }));
    jest.restoreAllMocks();
  });

  it('retains client when linkClosed=false so user can retry closing, and cancels in-flight connect on disconnectAll', async () => {
    const { ipcRenderer } = require('electron');
    const { BleDeviceClient } = require('../../electron/ble/deviceClient');
    const id = 'rt01-cb';
    const device = {
      id: 'browser-rt01-cb',
      gatt: {
        connected: true,
        disconnect: jest.fn(() => { device.gatt.connected = false; }),
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
    jest.spyOn(BleDeviceClient.prototype, 'connect').mockImplementation(async function mockConnect() {
      device.gatt.connected = true;
      this.id = id;
      this.type = 'RT01';
      this.connected = true;
      return { id, type: 'RT01', connectionType: 'ble', otaSupported: true };
    });
    ipcRenderer.invoke.mockResolvedValue({ ok: true, scanId: 1, generation: 1 });
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: async () => device } },
    });

    require('../../electron/preload');
    const meta = await global.window.bleApi.connect();

    // Circuit-break via ble:disconnect-session removes the client cleanly.
    const onDisconnectSession = ipcRenderer.on.mock.calls.find(([key]) => key === 'ble:disconnect-session')[1];
    onDisconnectSession({}, { id, sessionId: meta.sessionId });
    expect(global.window.bleApi.connectedDeviceIds()).toEqual([]);

    // Reconnect and simulate gatt.disconnect() throwing while link stays open.
    await global.window.bleApi.connect();
    jest.spyOn(BleDeviceClient.prototype, 'disconnect').mockResolvedValueOnce({
      ok: false,
      safeStopConfirmed: true,
      linkClosed: false,
    });
    const failedClose = await global.window.bleApi.disconnect(id);
    expect(failedClose).toMatchObject({
      ok: false,
      safeStopConfirmed: true,
      linkClosed: false,
    });
    // Client remains registered so the user can retry closing the link.
    expect(global.window.bleApi.connectedDeviceIds()).toEqual([id]);

    jest.spyOn(BleDeviceClient.prototype, 'disconnect').mockResolvedValueOnce({
      ok: true,
      alreadyDisconnected: true,
      safeStopConfirmed: true,
      linkClosed: true,
    });
    const retriedClose = await global.window.bleApi.disconnect(id);
    expect(retriedClose).toMatchObject({
      ok: true,
      safeStopConfirmed: true,
      linkClosed: true,
    });
    expect(global.window.bleApi.connectedDeviceIds()).toEqual([]);

    // disconnectAll invalidates an in-flight connect so it cannot register afterward.
    let releaseSlowConnect;
    BleDeviceClient.prototype.connect.mockImplementationOnce(async function slowConnect() {
      await new Promise((resolve) => { releaseSlowConnect = resolve; });
      this.id = id;
      this.connected = true;
      return { id, type: 'RT01', connectionType: 'ble', otaSupported: true };
    });
    const inflight = global.window.bleApi.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const allRes = await global.window.bleApi.disconnectAll();
    expect(allRes).toMatchObject({ ok: true, safeStopConfirmed: true, linkClosed: true });
    releaseSlowConnect();
    await expect(inflight).rejects.toMatchObject({ code: 'BLE_DEVICE_NOT_CONNECTED' });
    expect(global.window.bleApi.connectedDeviceIds()).toEqual([]);
    jest.restoreAllMocks();
  });

  it('preserves EVT_DONE(0x00) and 0x16 across preload + mainIntegration when stopNotifications fails (P1-1)', async () => {
    const { ipcRenderer } = require('electron');
    const { BleDeviceClient } = require('../../electron/ble/deviceClient');
    const { createBleMainIntegration } = require('../../electron/ble/mainIntegration');
    const ipcMainHandlers = new Map();
    const ipcMainListeners = new Map();
    const ipcMain = {
      handle: (ch, fn) => ipcMainHandlers.set(ch, fn),
      on: (ch, fn) => ipcMainListeners.set(ch, fn),
    };
    const preloadListeners = new Map();
    ipcRenderer.on.mockImplementation((ch, fn) => preloadListeners.set(ch, fn));
    const webContents = {
      id: 42,
      isDestroyed: () => false,
      on: jest.fn(),
      send: (ch, payload) => {
        const fn = preloadListeners.get(ch);
        if (fn) fn({}, payload);
      },
    };
    const deviceService = {
      connectTransportDevice: jest.fn((_m, adapter) => adapter),
      handleTransportProperty: jest.fn(),
      handleTransportMessage: jest.fn(),
      disconnectTransportDevice: jest.fn(),
    };
    const integration = createBleMainIntegration({ ipcMain, getDeviceService: () => deviceService });
    integration.registerHandlers();
    integration.attachWindow({ webContents });

    ipcRenderer.invoke.mockImplementation((ch, ...args) => ipcMainHandlers.get(ch)({ sender: webContents }, ...args));
    ipcRenderer.send.mockImplementation((ch, payload) => ipcMainListeners.get(ch)?.({ sender: webContents }, payload));

    const makeOtaDevice = (devId, doneStatus, stopMode) => {
      const charListeners = new Map();
      const emitCtrl = (bytes) => {
        const buf = Uint8Array.from(bytes);
        charListeners.get('ctrl')?.({ target: { value: new DataView(buf.buffer) } });
      };
      const mkChar = (uuid, props, extra = {}) => ({
        uuid,
        properties: { read: false, write: false, writeWithoutResponse: false, notify: false, ...props },
        getDescriptors: async () => [],
        readValue: async () => new DataView(new ArrayBuffer(4)),
        writeValueWithResponse: async () => {},
        addEventListener: (ev, fn) => { if (extra.tag) charListeners.set(extra.tag, fn); },
        removeEventListener: () => { if (extra.tag) charListeners.delete(extra.tag); },
        startNotifications: async () => {},
        stopNotifications: async () => {},
        ...extra,
      });
      const mode = mkChar(BLE_UUIDS.mode, { write: true });
      const cmd = mkChar(BLE_UUIDS.command, { write: true });
      const typeChar = mkChar('0000ff10-0000-1000-8000-00805f9b34fb', { read: true }, {
        getDescriptors: async () => [{
          uuid: BLE_UUIDS.userDescription,
          readValue: async () => new DataView(new TextEncoder().encode('device_type').buffer),
        }],
        readValue: async () => new DataView(new TextEncoder().encode('TD01').buffer),
      });
      const powerChar = mkChar('0000ff11-0000-1000-8000-00805f9b34fb', { write: true }, {
        getDescriptors: async () => [{
          uuid: BLE_UUIDS.userDescription,
          readValue: async () => new DataView(new TextEncoder().encode('power').buffer),
        }],
      });
      const ctrl = mkChar(BLE_UUIDS.otaControl, { write: true, notify: true }, {
        tag: 'ctrl',
        writeValueWithResponse: async (bytes) => {
          if (bytes[0] === 5) emitCtrl([0x84, 0, 5, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
          if (bytes[0] === 1) emitCtrl([0x81, 0, 5, 2, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
          if (bytes[0] === 2) {
            const done = new Uint8Array(18);
            done[0] = 0x83;
            done[1] = doneStatus;
            emitCtrl(done);
          }
        },
        stopNotifications: stopMode === 'reject'
          ? jest.fn().mockRejectedValue(new Error('CCCD error'))
          : jest.fn(() => new Promise(() => {})),
      });
      const data = mkChar(BLE_UUIDS.otaData, { writeWithoutResponse: true }, {
        writeValueWithoutResponse: async () => {
          const ack = new Uint8Array(16);
          ack.set([0x82, 0, 1]);
          emitCtrl(ack);
        },
      });
      const dev = {
        id: devId,
        name: 'TD01',
        gatt: {
          connected: false,
          connect: async () => {
            dev.gatt.connected = true;
            return { getPrimaryService: async () => ({ getCharacteristics: async () => [mode, cmd, typeChar, powerChar, ctrl, data] }) };
          },
          disconnect: () => { dev.gatt.connected = false; },
        },
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      return dev;
    };

    const otaPayload = { wireData: Uint8Array.of(42), rawSize: 1, expectedSha256: new Uint8Array(32) };
    const devicesToPick = [
      makeOtaDevice('dev-done-reject', 0x00, 'reject'),
      makeOtaDevice('dev-done-timeout', 0x00, 'timeout'),
      makeOtaDevice('dev-mismatch-reject', 0x16, 'reject'),
    ];
    let pickIdx = 0;
    const origRun = BleDeviceClient.prototype.runBleOta;
    jest.spyOn(BleDeviceClient.prototype, 'runBleOta').mockImplementation(function patched(p, opts) {
      return origRun.call(this, p, { ...opts, stopNotificationsTimeoutMs: 20 });
    });
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: async () => devicesToPick[pickIdx++] } },
    });

    require('../../electron/preload');

    // 1. EVT_DONE(0x00) + stopNotifications throw -> main resolves ok: true, committed: true
    await global.window.bleApi.connect();
    let adapter = deviceService.connectTransportDevice.mock.calls.at(-1)[1];
    await expect(adapter.startBleOta(otaPayload, jest.fn())).resolves.toMatchObject({
      ok: true, committed: true, awaitingReboot: true, doneConfirmed: true,
    });

    // 2. EVT_DONE(0x00) + stopNotifications timeout -> main resolves ok: true, committed: true
    await global.window.bleApi.connect();
    adapter = deviceService.connectTransportDevice.mock.calls.at(-1)[1];
    await expect(adapter.startBleOta(otaPayload, jest.fn())).resolves.toMatchObject({
      ok: true, committed: true, awaitingReboot: true, doneConfirmed: true,
    });

    // 3. EVT_DONE(0x16) + stopNotifications throw -> main preserves BLE_OTA_DEVICE_MISMATCH
    await global.window.bleApi.connect();
    adapter = deviceService.connectTransportDevice.mock.calls.at(-1)[1];
    await expect(adapter.startBleOta(otaPayload, jest.fn())).rejects.toMatchObject({
      code: 'BLE_OTA_DEVICE_MISMATCH',
    });
    jest.restoreAllMocks();
  });

  it('preserves EVT_DONE(0x16) and EVT_DONE(0x00) when natural gattserverdisconnected fires during stopNotifications (P1-1)', async () => {
    const { ipcRenderer } = require('electron');
    const { BleDeviceClient } = require('../../electron/ble/deviceClient');
    const { createBleMainIntegration } = require('../../electron/ble/mainIntegration');
    const ipcMainHandlers = new Map();
    const ipcMainListeners = new Map();
    const ipcMain = {
      handle: (ch, fn) => ipcMainHandlers.set(ch, fn),
      on: (ch, fn) => ipcMainListeners.set(ch, fn),
    };
    const preloadListeners = new Map();
    ipcRenderer.on.mockImplementation((ch, fn) => preloadListeners.set(ch, fn));
    const webContents = {
      id: 43,
      isDestroyed: () => false,
      on: jest.fn(),
      send: (ch, payload) => {
        const fn = preloadListeners.get(ch);
        if (fn) fn({}, payload);
      },
    };
    const deviceService = {
      connectTransportDevice: jest.fn((_m, adapter) => adapter),
      handleTransportProperty: jest.fn(),
      handleTransportMessage: jest.fn(),
      disconnectTransportDevice: jest.fn(),
    };
    const integration = createBleMainIntegration({ ipcMain, getDeviceService: () => deviceService });
    integration.registerHandlers();
    integration.attachWindow({ webContents });
    ipcRenderer.invoke.mockImplementation((ch, ...args) => ipcMainHandlers.get(ch)({ sender: webContents }, ...args));
    ipcRenderer.send.mockImplementation((ch, payload) => ipcMainListeners.get(ch)?.({ sender: webContents }, payload));

    const makeNaturalDropDevice = (devId, doneStatus) => {
      const charListeners = new Map();
      const devListeners = new Map();
      let dev;
      const emitCtrl = (bytes) => {
        const buf = Uint8Array.from(bytes);
        charListeners.get('ctrl')?.({ target: { value: new DataView(buf.buffer) } });
      };
      const mkChar = (uuid, props, extra = {}) => ({
        uuid,
        properties: { read: false, write: false, writeWithoutResponse: false, notify: false, ...props },
        getDescriptors: async () => [],
        readValue: async () => new DataView(new ArrayBuffer(4)),
        writeValueWithResponse: async () => {},
        addEventListener: (ev, fn) => { if (extra.tag) charListeners.set(extra.tag, fn); },
        removeEventListener: () => { if (extra.tag) charListeners.delete(extra.tag); },
        startNotifications: async () => {},
        stopNotifications: async () => {},
        ...extra,
      });
      const mode = mkChar(BLE_UUIDS.mode, { write: true });
      const cmd = mkChar(BLE_UUIDS.command, { write: true });
      const typeChar = mkChar('0000ff10-0000-1000-8000-00805f9b34fb', { read: true }, {
        getDescriptors: async () => [{
          uuid: BLE_UUIDS.userDescription,
          readValue: async () => new DataView(new TextEncoder().encode('device_type').buffer),
        }],
        readValue: async () => new DataView(new TextEncoder().encode('TD01').buffer),
      });
      const powerChar = mkChar('0000ff11-0000-1000-8000-00805f9b34fb', { write: true }, {
        getDescriptors: async () => [{
          uuid: BLE_UUIDS.userDescription,
          readValue: async () => new DataView(new TextEncoder().encode('power').buffer),
        }],
      });
      const ctrl = mkChar(BLE_UUIDS.otaControl, { write: true, notify: true }, {
        tag: 'ctrl',
        writeValueWithResponse: async (bytes) => {
          if (bytes[0] === 5) emitCtrl([0x84, 0, 5, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
          if (bytes[0] === 1) emitCtrl([0x81, 0, 5, 2, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
          if (bytes[0] === 2) {
            const done = new Uint8Array(18);
            done[0] = 0x83;
            done[1] = doneStatus;
            emitCtrl(done);
          }
        },
        stopNotifications: jest.fn(() => new Promise((resolve) => {
          setTimeout(() => {
            dev.gatt.connected = false;
            devListeners.get('gattserverdisconnected')?.();
            setTimeout(resolve, 10);
          }, 5);
        })),
      });
      const data = mkChar(BLE_UUIDS.otaData, { writeWithoutResponse: true }, {
        writeValueWithoutResponse: async () => {
          const ack = new Uint8Array(16);
          ack.set([0x82, 0, 1]);
          emitCtrl(ack);
        },
      });
      dev = {
        id: devId,
        name: 'TD01',
        gatt: {
          connected: false,
          connect: async () => {
            dev.gatt.connected = true;
            return { getPrimaryService: async () => ({ getCharacteristics: async () => [mode, cmd, typeChar, powerChar, ctrl, data] }) };
          },
          disconnect: () => { dev.gatt.connected = false; },
        },
        addEventListener: (ev, fn) => devListeners.set(ev, fn),
        removeEventListener: (ev, fn) => { if (devListeners.get(ev) === fn) devListeners.delete(ev); },
      };
      return dev;
    };

    const otaPayload = { wireData: Uint8Array.of(42), rawSize: 1, expectedSha256: new Uint8Array(32) };
    const devicesToPick = [
      makeNaturalDropDevice('dev-nat-drop-16', 0x16),
      makeNaturalDropDevice('dev-nat-drop-00', 0x00),
    ];
    let pickIdx = 0;
    const origRun = BleDeviceClient.prototype.runBleOta;
    jest.spyOn(BleDeviceClient.prototype, 'runBleOta').mockImplementation(function patched(p, opts) {
      return origRun.call(this, p, { ...opts, stopNotificationsTimeoutMs: 500 });
    });
    global.window = { fetch: jest.fn() };
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: { bluetooth: { requestDevice: async () => devicesToPick[pickIdx++] } },
    });
    require('../../electron/preload');

    await global.window.bleApi.connect();
    let adapter = deviceService.connectTransportDevice.mock.calls.at(-1)[1];
    await expect(adapter.startBleOta(otaPayload, jest.fn())).rejects.toMatchObject({
      code: 'BLE_OTA_DEVICE_MISMATCH',
    });

    await global.window.bleApi.connect();
    adapter = deviceService.connectTransportDevice.mock.calls.at(-1)[1];
    await expect(adapter.startBleOta(otaPayload, jest.fn())).resolves.toMatchObject({
      ok: true,
      committed: true,
      awaitingReboot: true,
      doneConfirmed: true,
    });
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
