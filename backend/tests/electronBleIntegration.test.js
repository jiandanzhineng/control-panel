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
      expect(sender.send).toHaveBeenLastCalledWith('ble:ota-abort', {
        id: 'device', sessionId: first.sessionId, requestId: first.requestId,
      });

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

  it('keeps OTA watchdog alive on packet heartbeats but enforces the total duration deadline', async () => {
    jest.useFakeTimers();
    try {
      const { ipcMain, sender, event, connect } = setupOta({
        otaStartTimeoutMs: 20, otaStallTimeoutMs: 45, otaMaxDurationMs: 100,
      });
      const adapter = connect(1);
      const progress = jest.fn();
      const run = adapter.startBleOta({}, progress);
      const req = sender.send.mock.lastCall[1];
      const deadlineFailure = expect(run).rejects.toMatchObject({ code: 'BLE_OTA_TOTAL_TIMEOUT' });

      ipcMain.emit('ble:ota-progress', event, { ...req, progress: { stage: 'start' } });
      await jest.advanceTimersByTimeAsync(40);
      ipcMain.emit('ble:ota-progress', event, { ...req, progress: { stage: 'downloading', heartbeat: true, sentOffset: 512 } });
      await jest.advanceTimersByTimeAsync(40);
      ipcMain.emit('ble:ota-progress', event, { ...req, progress: { stage: 'downloading', heartbeat: true, sentOffset: 1024 } });
      await jest.advanceTimersByTimeAsync(20);
      await deadlineFailure;

      expect(progress).toHaveBeenCalledTimes(3);
      expect(sender.send).toHaveBeenLastCalledWith('ble:ota-abort', {
        id: 'device', sessionId: req.sessionId, requestId: req.requestId,
      });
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
      id: 'ble:esp32', sessionId: request.sessionId, requestId: request.requestId, ok: true,
    });
    await expect(sending).resolves.toEqual({ ok: true });

    ipcMain.emit('ble:property', { sender: webContents }, {
      id: 'ble:esp32', sessionId: transport.sessionId, key: 'power', value: 64, generation,
    });
    expect(deviceService.handleTransportProperty)
      .toHaveBeenCalledWith('ble:esp32', 'power', 64, 'ble', { sessionId: transport.sessionId });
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
    const connect = () => {
      ipcMain.invoke('ble:connected', { sender }, {
        id: 'device', type: 'DAN01', connectionType: 'ble', otaSupported: true,
      }, 1);
      return deviceService.connectTransportDevice.mock.calls.at(-1)[1];
    };
    let adapter = connect();
    expect(adapter.otaSupported).toBe(true);
    const payload = { wireData: Uint8Array.of(1) };
    const progress = jest.fn();
    const run = adapter.startBleOta(payload, progress);
    const [[channel, { requestId, sessionId }]] = sender.send.mock.calls;
    expect(channel).toBe('ble:ota-start');
    expect(sender.send).toHaveBeenCalledWith(channel, { id: 'device', sessionId, requestId, payload });
    const event = { id: 'device', sessionId, requestId, progress: { stage: 'start' } };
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
      id: 'device', sessionId, requestId, abortRequestId: expect.any(String),
    });
    ipcMain.emit('ble:ota-abort-result', { sender }, { ...abortRequest, ok: true, aborted: true });
    await expect(abort).resolves.toMatchObject({ ok: true, aborted: true });
    ipcMain.emit('ble:ota-result', { sender }, { ...event, ok: false, code: 'BLE_OTA_ABORTED', error: 'cancelled' });
    await expect(run).rejects.toMatchObject({ code: 'BLE_OTA_ABORTED' });

    const succeeded = adapter.startBleOta(payload, progress);
    const successRequest = sender.send.mock.lastCall[1];
    ipcMain.emit('ble:disconnected', { sender }, { id: 'device', sessionId, generation: 1, expectedReboot: true });
    ipcMain.emit('ble:ota-result', { sender }, { ...successRequest, ok: true, result: { ok: true } });
    await expect(succeeded).resolves.toEqual({ ok: true });

    adapter = connect();
    const disconnected = adapter.startBleOta(payload, progress);
    ipcMain.emit('ble:disconnected', { sender }, { id: 'device', sessionId: adapter.sessionId, generation: 1 });
    await expect(disconnected).rejects.toMatchObject({ code: 'BLE_OTA_DISCONNECTED' });

    adapter = connect();
    const pending = adapter.startBleOta(payload, progress);
    events.get('destroyed')();
    await expect(pending).rejects.toMatchObject({ code: 'BLE_RENDERER_DESTROYED' });
    expect(deviceService.disconnectTransportDevice).toHaveBeenLastCalledWith('device', 'ble', {
      sessionId: adapter.sessionId,
      adapter,
    });
  });

  it('isolates BLE sessions by sessionId so a late old disconnect cannot evict a new session', async () => {
    const { ipcMain, sender, event, deviceService } = setupOta();
    const first = ipcMain.invoke('ble:connected', event, {
      id: 'device', type: 'RT01', connectionType: 'ble', sessionId: 'session-old',
    }, 1);
    const second = ipcMain.invoke('ble:connected', event, {
      id: 'device', type: 'RT01', connectionType: 'ble', sessionId: 'session-new',
    }, 1);

    ipcMain.emit('ble:property', event, { id: 'device', generation: 1, sessionId: 'session-old', key: 'motor', value: 1 });
    ipcMain.emit('ble:message', event, { id: 'device', generation: 1, sessionId: 'session-old', message: { method: 'report' } });
    ipcMain.emit('ble:disconnected', event, { id: 'device', generation: 1, sessionId: 'session-old' });

    expect(deviceService.handleTransportProperty).not.toHaveBeenCalled();
    expect(deviceService.handleTransportMessage).not.toHaveBeenCalled();
    expect(deviceService.disconnectTransportDevice).not.toHaveBeenCalled();

    await expect(first.send({ method: 'update', motor: 0 })).rejects.toMatchObject({ code: 'BLE_DEVICE_NOT_CONNECTED' });
    const sending = second.send({ method: 'update', motor: 0 });
    const req = sender.send.mock.lastCall[1];
    expect(req.sessionId).toBe('session-new');
    ipcMain.emit('ble:command-result', event, {
      id: 'device', sessionId: 'session-new', requestId: req.requestId, ok: true,
    });
    await expect(sending).resolves.toEqual({ ok: true });
  });

  it('requests renderer session disconnect when a BLE command times out in main', async () => {
    jest.useFakeTimers();
    try {
      const { ipcMain, sender, event } = setupOta();
      const adapter = ipcMain.invoke('ble:connected', event, {
        id: 'device', type: 'RT01', connectionType: 'ble', sessionId: 'session-hung',
      }, 1);
      const sending = adapter.send({ method: 'update', motor: 0 });
      const rejection = expect(sending).rejects.toMatchObject({ code: 'BLE_COMMAND_TIMEOUT' });
      await jest.advanceTimersByTimeAsync(8000);
      await rejection;
      expect(sender.send).toHaveBeenLastCalledWith('ble:disconnect-session', {
        id: 'device',
        sessionId: 'session-hung',
      });
    } finally {
      jest.useRealTimers();
    }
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
      sessionId: request.sessionId,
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
    expect(request.timeoutMs).toBeGreaterThan(0);
    ipcMain.emit('ble:disconnect-all-complete', { sender: webContents }, {
      requestId: request.requestId,
      ok: true,
    });

    await expect(disconnecting).resolves.toEqual({ ok: true });

    const disconnectingUnconfirmed = integration.requestDisconnectAll({ webContents }, { timeoutMs: 3000 });
    const req2 = webContents.send.mock.calls.filter(([channel]) => channel === 'ble:disconnect-all').at(-1)[1];
    expect(req2.timeoutMs).toBeLessThan(3000);
    ipcMain.emit('ble:disconnect-all-complete', { sender: webContents }, {
      requestId: req2.requestId,
      ok: false,
      safeStopConfirmed: false,
      linkClosed: true,
      unconfirmedDeviceIds: ['rt01-1'],
    });
    await expect(disconnectingUnconfirmed).resolves.toMatchObject({
      ok: false,
      safeStopConfirmed: false,
      linkClosed: true,
      unconfirmedDeviceIds: ['rt01-1'],
    });
  });

  it('queues concurrent commands per session so queued expiration does not disconnect a healthy link (P1-D)', async () => {
    jest.useFakeTimers();
    try {
      const { ipcMain, sender, event } = setupOta({
        commandTimeoutMs: 60,
        commandQueueTimeoutMs: 40,
      });
      const adapter = ipcMain.invoke('ble:connected', event, {
        id: 'device', type: 'RT01', connectionType: 'ble', sessionId: 'sess-q',
      }, 1);

      const first = adapter.send({ method: 'update', motor: 10 });
      const second = adapter.send({ method: 'update', deflate: 0 });
      expect(sender.send).toHaveBeenCalledTimes(1);
      const firstReq = sender.send.mock.calls[0][1];

      // Second command expires in queue at 40ms without triggering ble:disconnect-session.
      const secondRejection = expect(second).rejects.toMatchObject({ code: 'BLE_GATT_QUEUE_TIMEOUT' });
      await jest.advanceTimersByTimeAsync(40);
      await secondRejection;
      expect(sender.send).not.toHaveBeenCalledWith('ble:disconnect-session', expect.anything());

      // First command completes cleanly at 50ms.
      await jest.advanceTimersByTimeAsync(10);
      ipcMain.emit('ble:command-result', event, {
        id: 'device', sessionId: 'sess-q', requestId: firstReq.requestId, ok: true,
      });
      await expect(first).resolves.toEqual({ ok: true });

      // Healthy sequential commands each receive their own execution timeout budget.
      const cmdA = adapter.send({ method: 'update', motor: 20 });
      const cmdB = adapter.send({ method: 'update', deflate: 1 });
      const reqA = sender.send.mock.calls[1][1];
      await jest.advanceTimersByTimeAsync(35);
      ipcMain.emit('ble:command-result', event, {
        id: 'device', sessionId: 'sess-q', requestId: reqA.requestId, ok: true,
      });
      await expect(cmdA).resolves.toEqual({ ok: true });
      const reqB = sender.send.mock.calls[2][1];
      await jest.advanceTimersByTimeAsync(35);
      ipcMain.emit('ble:command-result', event, {
        id: 'device', sessionId: 'sess-q', requestId: reqB.requestId, ok: true,
      });
      await expect(cmdB).resolves.toEqual({ ok: true });
      expect(sender.send).not.toHaveBeenCalledWith('ble:disconnect-session', expect.anything());
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps FINISH/verifying OTA request alive through a bounded grace window when total duration expires (P2-A)', async () => {
    jest.useFakeTimers();
    try {
      const { ipcMain, sender, event, connect } = setupOta({
        otaStartTimeoutMs: 20, otaStallTimeoutMs: 45, otaMaxDurationMs: 100, otaFinishGraceTimeoutMs: 50,
      });
      const adapter = connect(1);
      const run = adapter.startBleOta({}, jest.fn());
      const req = sender.send.mock.lastCall[1];

      ipcMain.emit('ble:ota-progress', event, { ...req, progress: { stage: 'downloading', progress: 50 } });
      await jest.advanceTimersByTimeAsync(40);
      ipcMain.emit('ble:ota-progress', event, { ...req, progress: { stage: 'verifying', progress: 99 } });
      await jest.advanceTimersByTimeAsync(60);

      // Total duration hit at t=100ms during verifying must NOT abort or discard the pending result.
      expect(sender.send).not.toHaveBeenCalledWith('ble:ota-abort', expect.anything());

      ipcMain.emit('ble:ota-result', event, {
        ...req, ok: true, result: { ok: true, committed: true, awaitingReboot: true, doneConfirmed: true },
      });
      await expect(run).resolves.toMatchObject({ ok: true, committed: true, doneConfirmed: true });

      // If no result arrives within the grace window, fail cleanly with BLE_OTA_FINISH_TIMEOUT.
      const hungRun = adapter.startBleOta({}, jest.fn());
      const hungReq = sender.send.mock.lastCall[1];
      const hungFailure = expect(hungRun).rejects.toMatchObject({ code: 'BLE_OTA_FINISH_TIMEOUT' });
      ipcMain.emit('ble:ota-progress', event, { ...hungReq, progress: { stage: 'verifying', progress: 99 } });
      await jest.advanceTimersByTimeAsync(150);
      await hungFailure;
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('preserves finishing old OTA request when a new BLE session connects early (P1-3)', async () => {
    jest.useFakeTimers();
    try {
      const { ipcMain, sender, event } = setupOta({ otaFinishGraceTimeoutMs: 50 });
      const oldAdapter = ipcMain.invoke('ble:connected', event, {
        id: 'device', type: 'RT01', connectionType: 'ble', otaSupported: true, sessionId: 'sess-old',
      }, 1);
      const run = oldAdapter.startBleOta({ wireData: Uint8Array.of(1) }, jest.fn());
      const req = sender.send.mock.lastCall[1];

      ipcMain.emit('ble:ota-progress', event, {
        ...req, progress: { stage: 'awaiting_reboot', progress: 99, committed: true, doneConfirmed: true },
      });

      // New BLE session registers BEFORE old session sends ble:ota-result.
      ipcMain.invoke('ble:connected', event, {
        id: 'device', type: 'RT01', connectionType: 'ble', otaSupported: true, sessionId: 'sess-new',
      }, 1);

      // Old session's late ble:ota-result must still resolve cleanly!
      ipcMain.emit('ble:ota-result', event, {
        ...req, ok: true, result: { ok: true, committed: true, awaitingReboot: true, doneConfirmed: true },
      });
      await expect(run).resolves.toMatchObject({ ok: true, committed: true, doneConfirmed: true });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not amplify short disconnectAll exit budgets beyond caller timeoutMs (P0-A)', async () => {
    const ipcMain = createIpcMain();
    const webContents = { id: 19, send: jest.fn(), on: jest.fn(), isDestroyed: jest.fn(() => false) };
    const integration = createBleMainIntegration({
      ipcMain,
      getDeviceService: () => ({ disconnectTransportDevice: jest.fn() }),
    });
    integration.registerHandlers();
    integration.attachWindow({ webContents });

    const disconnecting = integration.requestDisconnectAll({ webContents }, { timeoutMs: 15 });
    const req = webContents.send.mock.calls.find(([ch]) => ch === 'ble:disconnect-all')[1];
    expect(req.timeoutMs).toBeLessThanOrEqual(15);
    expect(req.timeoutMs).toBeGreaterThan(0);
    expect(req.deadlineAt).toBeGreaterThan(0);

    ipcMain.emit('ble:disconnect-all-complete', { sender: webContents }, {
      requestId: req.requestId, ok: true, safeStopConfirmed: true, linkClosed: true,
    });
    await expect(disconnecting).resolves.toMatchObject({ ok: true, safeStopConfirmed: true, linkClosed: true });
  });

  it('switches command timer on renderer queued/started receipts and scales 8-property batch updates (P1-6 / P2-B)', async () => {
    jest.useFakeTimers();
    try {
      const { ipcMain, sender, event } = setupOta({
        commandTimeoutMs: 80,
        commandQueueTimeoutMs: 200,
      });
      const adapter = ipcMain.invoke('ble:connected', event, {
        id: 'device', type: 'CUNZHI01', connectionType: 'ble', sessionId: 'sess-batch',
      }, 1);

      // Command queued in renderer for 120ms (> 80ms exec budget, < 200ms queue budget), then executes for 50ms.
      const queuedCmd = adapter.send({ method: 'update', power: 10 });
      const queuedReq = sender.send.mock.lastCall[1];
      ipcMain.emit('ble:command-queued', event, {
        id: 'device', sessionId: 'sess-batch', requestId: queuedReq.requestId,
      });
      await jest.advanceTimersByTimeAsync(120);
      expect(sender.send).not.toHaveBeenCalledWith('ble:disconnect-session', expect.anything());
      ipcMain.emit('ble:command-started', event, {
        id: 'device', sessionId: 'sess-batch', requestId: queuedReq.requestId,
      });
      await jest.advanceTimersByTimeAsync(50);
      ipcMain.emit('ble:command-result', event, {
        id: 'device', sessionId: 'sess-batch', requestId: queuedReq.requestId, ok: true,
      });
      await expect(queuedCmd).resolves.toEqual({ ok: true });

      // 8-property batch update taking 352ms (8 * 44ms) must not be killed by a 300ms cap.
      const batchCmd = adapter.send({
        method: 'update',
        p1: 1, p2: 2, p3: 3, p4: 4, p5: 5, p6: 6, p7: 7, p8: 8,
      });
      const batchReq = sender.send.mock.lastCall[1];
      ipcMain.emit('ble:command-started', event, {
        id: 'device', sessionId: 'sess-batch', requestId: batchReq.requestId,
      });
      await jest.advanceTimersByTimeAsync(352);
      expect(sender.send).not.toHaveBeenCalledWith('ble:disconnect-session', expect.anything());
      ipcMain.emit('ble:command-result', event, {
        id: 'device', sessionId: 'sess-batch', requestId: batchReq.requestId, ok: true,
      });
      await expect(batchCmd).resolves.toEqual({ ok: true });

      // Verify default finish grace window covers >= 35s (40s > 15s + 15s + 1.5s).
      const defaultSetup = setupOta({ otaMaxDurationMs: 100 });
      const defAdapter = defaultSetup.connect(1);
      const defRun = defAdapter.startBleOta({}, jest.fn());
      const defReq = defaultSetup.sender.send.mock.lastCall[1];
      defaultSetup.ipcMain.emit('ble:ota-progress', defaultSetup.event, {
        ...defReq, progress: { stage: 'verifying', progress: 99 },
      });
      await jest.advanceTimersByTimeAsync(35000);
      defaultSetup.ipcMain.emit('ble:ota-result', defaultSetup.event, {
        ...defReq, ok: true, result: { ok: true, committed: true, awaitingReboot: true, doneConfirmed: true },
      });
      await expect(defRun).resolves.toMatchObject({ ok: true, committed: true });
    } finally {
      jest.useRealTimers();
    }
  });
});
