const { createBleMainIntegration } = require('../../electron/ble/mainIntegration');

function createIpcMain() {
  const handles = new Map();
  const listeners = new Map();
  return {
    handle: jest.fn((channel, handler) => handles.set(channel, handler)),
    on: jest.fn((channel, handler) => listeners.set(channel, handler)),
    invoke(channel, event, ...args) {
      return handles.get(channel)(event, ...args);
    },
    emit(channel, event, ...args) {
      return listeners.get(channel)(event, ...args);
    },
  };
}

describe('Electron BLE main integration', () => {
  function setupOta(options = {}) {
    const ipcMain = createIpcMain();
    const events = new Map();
    const sender = {
      id: 7, send: jest.fn(), isDestroyed: () => false,
      on: (channel, handler) => events.set(channel, handler),
    };
    const deviceService = {
      connectTransportDevice: jest.fn((_, adapter) => adapter),
      disconnectTransportDevice: jest.fn(),
      handleTransportProperty: jest.fn(),
      handleTransportMessage: jest.fn(),
    };
    const integration = createBleMainIntegration({ ipcMain, getDeviceService: () => deviceService, ...options });
    integration.registerHandlers();
    const window = { webContents: sender };
    integration.attachWindow(window);
    const event = { sender };
    const metadata = { id: 'device', connectionType: 'ble' };
    const connect = (generation) => ipcMain.invoke('ble:connected', event, metadata, generation);
    return { ipcMain, events, sender, event, connect, deviceService, integration, window };
  }

  it.each([
    [(navigate) => navigate({}, 'https://app.example', false, true)],
    [(navigate) => navigate({ isInPlace: false, isMainFrame: true })],
    [(navigate) => navigate({ isSameDocument: false, isMainFrame: true })],
  ])('cleans up a top-level cross-document navigation and fences old events (%#)', async (navigate) => {
    const ctx = setupOta();
    const { ipcMain, event, events, connect, integration, window, sender, deviceService } = ctx;
    const adapter = connect(1);
    const progress = jest.fn();
    const run = adapter.startBleOta({}, progress);
    const oldRequest = sender.send.mock.lastCall[1];
    const command = adapter.send({});
    const abort = adapter.abortBleOta();
    const disconnect = integration.requestDisconnectAll(window);
    ipcMain.invoke('ble:begin-scan', event, 'device');
    const choice = jest.fn();
    events.get('select-bluetooth-device')({ preventDefault: jest.fn() }, [], choice);
    events.get('did-start-navigation')({}, '#hash', true, true);
    events.get('did-start-navigation')({ isSameDocument: true, isMainFrame: true });
    events.get('did-start-navigation')({ isInPlace: false, isMainFrame: false });
    expect(choice).not.toHaveBeenCalled();
    navigate(events.get('did-start-navigation'));

    await expect(run).rejects.toMatchObject({ code: 'BLE_RENDERER_NAVIGATED' });
    await expect(command).rejects.toMatchObject({ code: 'BLE_RENDERER_NAVIGATED' });
    await expect(abort).resolves.toMatchObject({ ok: false, code: 'BLE_RENDERER_NAVIGATED' });
    await expect(disconnect).resolves.toMatchObject({ ok: false, code: 'BLE_RENDERER_NAVIGATED' });
    expect(choice).toHaveBeenCalledWith('');
    expect(integration.hasActiveScan(sender.id)).toBe(false);
    expect(deviceService.disconnectTransportDevice).toHaveBeenCalledTimes(1);
    expect(() => connect(1)).toThrow(/navigated/);
    expect(connect(2)).toBeDefined();
    ipcMain.emit('ble:ota-progress', event, { ...oldRequest, progress: { stage: 'starting' } });
    ipcMain.emit('ble:property', event, { id: 'device', generation: 1, key: 'power', value: 1 });
    ipcMain.emit('ble:message', event, { id: 'device', generation: 1, message: {} });
    ipcMain.emit('ble:disconnected', event, { id: 'device', generation: 1 });
    expect(progress).not.toHaveBeenCalled();
    expect(deviceService.handleTransportProperty).not.toHaveBeenCalled();
    expect(deviceService.handleTransportMessage).not.toHaveBeenCalled();
    expect(deviceService.disconnectTransportDevice).toHaveBeenCalledTimes(1);
  });

  it('times out silent OTA starts and stalled transfers while accepting retry heartbeats', async () => {
    jest.useFakeTimers();
    try {
      const { ipcMain, sender, event, connect } = setupOta({ otaStartTimeoutMs: 20, otaStallTimeoutMs: 45, abortTimeoutMs: 4 });
      const adapter = connect(1);
      const unacknowledged = adapter.startBleOta({});
      const first = sender.send.mock.lastCall[1];
      const startFailure = expect(unacknowledged).rejects.toMatchObject({ code: 'BLE_OTA_START_TIMEOUT' });
      const abort = adapter.abortBleOta();
      const request = sender.send.mock.lastCall[1];
      ipcMain.emit('ble:ota-abort-result', event, { ...request, requestId: 'wrong', ok: true });
      await jest.advanceTimersByTimeAsync(20);
      await startFailure;
      await expect(abort).resolves.toMatchObject({ code: 'BLE_OTA_ABORT_TIMEOUT' });
      expect(sender.send).toHaveBeenLastCalledWith('ble:ota-abort', { id: 'device', requestId: first.requestId });

      const progress = jest.fn();
      const stalled = adapter.startBleOta({}, progress);
      const second = sender.send.mock.lastCall[1];
      const stallFailure = expect(stalled).rejects.toMatchObject({ code: 'BLE_OTA_TIMEOUT' });
      ipcMain.emit('ble:ota-progress', event, { ...second, progress: { stage: 'starting' } });
      await jest.advanceTimersByTimeAsync(44);
      ipcMain.emit('ble:ota-progress', event, { ...second, progress: { stage: 'downloading', retrying: true } });
      await jest.advanceTimersByTimeAsync(44);
      expect(sender.send).toHaveBeenLastCalledWith('ble:ota-start', second);
      await jest.advanceTimersByTimeAsync(1);
      await stallFailure;
      expect(progress).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('selects admitted candidates and bridges the connected transport', async () => {
    const ipcMain = createIpcMain();
    const deviceService = {
      connectTransportDevice: jest.fn(),
      handleTransportProperty: jest.fn(),
      handleTransportMessage: jest.fn(),
      disconnectTransportDevice: jest.fn(),
    };
    const webContentsHandlers = new Map();
    const webContents = {
      id: 7,
      send: jest.fn(),
      on: jest.fn((event, handler) => webContentsHandlers.set(event, handler)),
      isDestroyed: jest.fn(() => false),
    };
    const integration = createBleMainIntegration({
      ipcMain,
      getDeviceService: () => deviceService,
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    integration.registerHandlers();
    integration.attachWindow({ webContents });

    const select = jest.fn();
    const senderEvent = { sender: webContents };
    const selectionEvent = { preventDefault: jest.fn() };
    const chooser = webContentsHandlers.get('select-bluetooth-device');
    const devices = [
        { deviceId: 'esp32', deviceName: 'BLUFI' },
        { deviceId: 'dan', deviceName: 'DAN01_3508' },
        { deviceId: 'rt', deviceName: 'rt01_ABCD' },
        { deviceId: 'hx', deviceName: 'HX01_1234' },
        { deviceId: 'future', deviceName: 'FUTURE_xyz' },
        { deviceId: 'short', deviceName: '' },
    ];
    chooser(selectionEvent, devices, select);
    expect(selectionEvent.preventDefault).not.toHaveBeenCalled();
    expect(webContents.send).not.toHaveBeenCalled();
    const { scanId } = ipcMain.invoke('ble:begin-scan', senderEvent, 'blufi');
    chooser(selectionEvent, devices, select);
    expect(webContents.send).toHaveBeenLastCalledWith('ble:scan-results', [{ id: 'esp32', name: 'BLUFI' }]);
    expect(() => ipcMain.invoke('ble:select-device', senderEvent, 'future')).toThrow(/candidate/);
    const { generation } = ipcMain.invoke('ble:begin-scan', senderEvent, 'device');
    ipcMain.invoke('ble:end-scan', senderEvent, scanId);
    chooser(selectionEvent, devices, select);

    expect(selectionEvent.preventDefault).toHaveBeenCalled();
    expect(webContents.send).toHaveBeenCalledWith('ble:scan-results', [
      { id: 'esp32', name: 'BLUFI' },
      { id: 'dan', name: 'DAN01_3508' },
      { id: 'rt', name: 'rt01_ABCD' },
      { id: 'hx', name: 'HX01_1234' },
      { id: 'future', name: 'FUTURE_xyz' },
      { id: 'short', name: 'UnderSilicon' },
    ]);
    expect(() => ipcMain.invoke('ble:select-device', { sender: webContents }, 'wrong')).toThrow(/candidate/);
    await ipcMain.invoke('ble:select-device', { sender: webContents }, 'esp32');
    expect(select).toHaveBeenCalledWith('esp32');

    const metadata = {
      id: 'ble:esp32',
      name: 'BLUFI',
      type: 'TD01',
      connectionType: 'ble',
      data: { power: 0 },
    };
    await ipcMain.invoke('ble:connected', senderEvent, metadata, generation);
    expect(deviceService.connectTransportDevice).toHaveBeenCalledWith(
      metadata,
      expect.objectContaining({ kind: 'ble', send: expect.any(Function) }),
    );

    const transport = deviceService.connectTransportDevice.mock.calls[0][1];
    const sending = transport.send({ method: 'update', power: 128 });
    expect(webContents.send).toHaveBeenCalledWith('ble:command', expect.objectContaining({
      id: 'ble:esp32',
      message: { method: 'update', power: 128 },
      requestId: expect.any(String),
    }));
    const request = webContents.send.mock.calls.find(([channel]) => channel === 'ble:command')[1];
    ipcMain.emit('ble:command-result', { sender: webContents }, {
      id: 'ble:esp32', requestId: request.requestId, ok: true,
    });
    await expect(sending).resolves.toEqual({ ok: true });

    ipcMain.emit('ble:property', { sender: webContents }, {
      id: 'ble:esp32', key: 'power', value: 64, generation,
    });
    expect(deviceService.handleTransportProperty)
      .toHaveBeenCalledWith('ble:esp32', 'power', 64, 'ble');
  });

  it('owns OTA progress/results, forwards cancel, and rejects pending OTA when the renderer is destroyed', async () => {
    const ipcMain = createIpcMain();
    const deviceService = { connectTransportDevice: jest.fn(), disconnectTransportDevice: jest.fn() };
    const events = new Map();
    const sender = {
      id: 7, send: jest.fn(), isDestroyed: () => false,
      on: (channel, handler) => events.set(channel, handler),
    };
    const integration = createBleMainIntegration({ ipcMain, getDeviceService: () => deviceService });
    integration.registerHandlers();
    integration.attachWindow({ webContents: sender });
    const connect = () => ipcMain.invoke('ble:connected', { sender }, {
      id: 'device', type: 'DAN01', connectionType: 'ble', otaSupported: true,
    }, 1);
    connect();
    const adapter = deviceService.connectTransportDevice.mock.calls[0][1];
    expect(adapter.otaSupported).toBe(true);
    const payload = { wireData: Uint8Array.of(1) };
    const progress = jest.fn();
    const run = adapter.startBleOta(payload, progress);
    const [[channel, { requestId }]] = sender.send.mock.calls;
    expect(channel).toBe('ble:ota-start');
    expect(sender.send).toHaveBeenCalledWith(channel, { id: 'device', requestId, payload });
    const event = { id: 'device', requestId, progress: { stage: 'start' } };
    ipcMain.emit('ble:ota-progress', { sender: { id: 99 } }, event);
    ipcMain.emit('ble:ota-result', { sender }, { ...event, id: 'other', ok: false });
    ipcMain.emit('ble:ota-progress', { sender }, { ...event, id: 'other' });
    expect(progress).not.toHaveBeenCalled();
    ipcMain.emit('ble:ota-progress', { sender }, event);
    expect(progress).toHaveBeenCalledWith(event.progress);
    expect(await adapter.abortBleOta('wrong-request')).toEqual({ ok: true, aborted: false });
    const abort = adapter.abortBleOta();
    const abortRequest = sender.send.mock.lastCall[1];
    expect(sender.send).toHaveBeenLastCalledWith('ble:ota-abort', {
      id: 'device', requestId, abortRequestId: expect.any(String),
    });
    ipcMain.emit('ble:ota-abort-result', { sender }, { ...abortRequest, ok: true, aborted: true });
    await expect(abort).resolves.toMatchObject({ ok: true, aborted: true });
    ipcMain.emit('ble:ota-result', { sender }, { ...event, ok: false, code: 'BLE_OTA_ABORTED', error: 'cancelled' });
    await expect(run).rejects.toMatchObject({ code: 'BLE_OTA_ABORTED' });

    const succeeded = adapter.startBleOta(payload, progress);
    const successRequest = sender.send.mock.lastCall[1];
    ipcMain.emit('ble:disconnected', { sender }, { id: 'device', generation: 1, expectedReboot: true });
    ipcMain.emit('ble:ota-result', { sender }, { ...successRequest, ok: true, result: { ok: true } });
    await expect(succeeded).resolves.toEqual({ ok: true });

    connect();
    const disconnected = adapter.startBleOta(payload, progress);
    ipcMain.emit('ble:disconnected', { sender }, { id: 'device', generation: 1 });
    await expect(disconnected).rejects.toMatchObject({ code: 'BLE_OTA_DISCONNECTED' });

    connect();
    const pending = adapter.startBleOta(payload, progress);
    events.get('destroyed')();
    await expect(pending).rejects.toMatchObject({ code: 'BLE_RENDERER_DESTROYED' });
    expect(deviceService.disconnectTransportDevice).toHaveBeenCalledWith('device', 'ble');
  });

  it('returns renderer BLE write failures to the caller', async () => {
    const ipcMain = createIpcMain();
    const deviceService = {
      connectTransportDevice: jest.fn(),
      handleTransportProperty: jest.fn(),
      handleTransportMessage: jest.fn(),
      disconnectTransportDevice: jest.fn(),
    };
    const webContents = {
      id: 8,
      send: jest.fn(),
      on: jest.fn(),
      isDestroyed: jest.fn(() => false),
    };
    const integration = createBleMainIntegration({
      ipcMain,
      getDeviceService: () => deviceService,
    });
    integration.registerHandlers();
    integration.attachWindow({ webContents });
    const metadata = {
      id: 'ble:esp32', type: 'TD01', connectionType: 'ble', data: {},
    };
    await ipcMain.invoke('ble:connected', { sender: webContents }, metadata, 1);
    const transport = deviceService.connectTransportDevice.mock.calls[0][1];

    const sending = transport.send({ method: 'update', power: 128 });
    const request = webContents.send.mock.calls[0][1];
    ipcMain.emit('ble:command-result', { sender: webContents }, {
      id: 'ble:esp32',
      requestId: request.requestId,
      ok: false,
      code: 'BLE_PROPERTY_NOT_WRITABLE',
      error: 'power is not writable',
    });

    await expect(sending).rejects.toMatchObject({
      code: 'BLE_PROPERTY_NOT_WRITABLE',
      message: 'power is not writable',
    });
  });

  it('waits for the BLE renderer to safely disconnect every device', async () => {
    const ipcMain = createIpcMain();
    const webContents = {
      id: 9,
      send: jest.fn(),
      on: jest.fn(),
      isDestroyed: jest.fn(() => false),
    };
    const integration = createBleMainIntegration({
      ipcMain,
      getDeviceService: () => ({ disconnectTransportDevice: jest.fn() }),
    });
    integration.registerHandlers();
    integration.attachWindow({ webContents });

    const disconnecting = integration.requestDisconnectAll({ webContents }, { timeoutMs: 100 });
    expect(webContents.send).toHaveBeenCalledWith(
      'ble:disconnect-all',
      expect.objectContaining({ requestId: expect.any(String) }),
    );

    const request = webContents.send.mock.calls.find(([channel]) => channel === 'ble:disconnect-all')[1];
    ipcMain.emit('ble:disconnect-all-complete', { sender: webContents }, {
      requestId: request.requestId,
      ok: true,
    });

    await expect(disconnecting).resolves.toEqual({ ok: true });
  });
});
