jest.mock('../services/mqttClientService', () => ({
  publish: jest.fn(),
}));

jest.mock('../utils/fileStorage', () => ({
  getItem: jest.fn(() => null),
  setItem: jest.fn(),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/logService', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/nicknameService', () => ({
  getNickname: jest.fn(() => null),
}));

jest.mock('../services/firmwareOtaService', () => ({
  recordOtaStatus: jest.fn(),
  getActiveOtaTransport: jest.fn(),
}));

const deviceService = require('../services/deviceService');
const deviceConnections = require('../services/deviceConnectionService');
const fileStorage = require('../utils/fileStorage');
const firmwareOtaService = require('../services/firmwareOtaService');

describe('device transport routing', () => {
  beforeEach(() => {
    deviceService.state.devices = [];
    deviceService.clearRuntimeTransports();
    deviceService.stopOfflineCheck();
    fileStorage.getItem.mockReturnValue(null);
    firmwareOtaService.getActiveOtaTransport.mockReset();
    firmwareOtaService.recordOtaStatus.mockClear();
  });

  it('isolates console reports by active control epoch including fallback and adapter replacement', () => {
    const add = (kind, data = {}) => deviceService.connectTransportDevice({
      id: 'multi', name: 'Test', type: 'CUNZHI01', connectionType: kind, data,
    }, { kind, send() {} });
    const read = () => deviceService.getConsoleProperties('multi');
    add('ble', { safe: 1 });
    add('serial', { safe: 0 });
    expect(read()).toEqual({ safe: 1 });
    deviceConnections.setControlConnection('multi', 'serial');
    expect(read()).toEqual({});
    deviceService.handleTransportProperty('multi', 'safe', 1, 'ble');
    expect(read()).toEqual({});
    deviceService.handleTransportMessage('multi', { method: 'update', key: 'safe', value: 1 }, 'serial');
    expect(read()).toEqual({ safe: 1 });
    add('serial');
    expect(read()).toEqual({});
    deviceConnections.unregisterConnection('multi', 'serial');
    expect(read()).toEqual({});
  });

  it('routes an existing device operation through its connected BLE transport', () => {
    const sent = [];
    deviceService.connectTransportDevice({
      id: 'ble:esp32-c3',
      name: '偏轴电机控制器-C3',
      type: 'TD01',
      connectionType: 'ble',
      data: { battery: 91, power: 0 },
    }, {
      send(message) {
        sent.push(message);
      },
    });

    expect(deviceService.getDeviceForApi('ble:esp32-c3')).toMatchObject({
      id: 'ble:esp32-c3',
      type: 'TD01',
      connected: true,
      connectionType: 'ble',
      data: { battery: 91, power: 0 },
    });

    deviceService.executeDeviceOperation('ble:esp32-c3', 'start');

    expect(sent).toEqual([{ method: 'update', power: 255 }]);
  });

  it('waits for the selected control transport before confirming an operation', async () => {
    const sent = [];
    deviceService.connectTransportDevice({
      id: 'remote-device',
      name: 'Remote motor',
      type: 'TD01',
      connectionType: 'remote',
    }, {
      async send(message) {
        sent.push(message);
      },
    });

    await expect(deviceService.executeDeviceOperationAndWait(
      'remote-device',
      'stop',
    )).resolves.toEqual({ success: true, message: '操作执行成功' });
    expect(sent).toEqual([{ method: 'update', power: 0 }]);
  });

  it('emits device list changes as local transports connect and disconnect', () => {
    const events = [];
    const unsubscribe = deviceService.onDeviceListChange((event) => events.push(event));
    deviceService.connectTransportDevice({
      id: 'dynamic-device',
      name: 'Dynamic motor',
      type: 'TD01',
      connectionType: 'ble',
    }, { send() {} });
    deviceService.connectTransportDevice({
      id: 'dynamic-device',
      name: 'Dynamic motor',
      type: 'TD01',
      connectionType: 'ble',
    }, { send() {} });
    deviceService.disconnectTransportDevice('dynamic-device', 'ble');
    unsubscribe();

    expect(events).toEqual([
      { reason: 'connected', deviceId: 'dynamic-device' },
      { reason: 'disconnected', deviceId: 'dynamic-device' },
    ]);
  });

  it('ignores persisted runtime connection fields from old records', () => {
    fileStorage.getItem.mockReturnValue(JSON.stringify([{
      id: 'old-device', name: 'saved', type: 'TD01', data: { power: 3 },
      connected: true, connectionType: 'ble', controlConnection: 'ble',
      connections: [{ type: 'ble' }],
    }]));
    deviceService.initDeviceList();
    expect(deviceService.getDeviceForApi('old-device')).toMatchObject({
      id: 'old-device', name: 'saved', type: 'TD01', data: { power: 3 },
      connected: false, connectionType: null, controlConnection: null, connections: [],
    });
    deviceService.stopOfflineCheck();
  });

  it('exposes only values reported since reconnect, including unchanged reports', () => {
    const sensor = { id: 'qtz', type: 'QTZ', connectionType: 'ble' };
    deviceService.connectTransportDevice({ ...sensor, data: { distance: 400, button0: 0 } }, { send() {} });
    expect(deviceService.getReportedProperties(sensor.id)).toEqual({ distance: 400, button0: 0 });
    deviceService.disconnectTransportDevice(sensor.id, 'ble');
    deviceService.connectTransportDevice(sensor, { send() {} });
    expect(deviceService.getReportedProperties(sensor.id)).toEqual({});
    deviceService.handleTransportProperty(sensor.id, 'distance', 400, 'ble');
    expect(deviceService.getReportedProperties(sensor.id)).toEqual({ distance: 400 });
    deviceService.handleTransportProperty(sensor.id, 'button0', 1, 'ble');
    expect(deviceService.getReportedProperties(sensor.id)).toEqual({ distance: 400, button0: 1 });
  });

  it('publishes BLE property changes and disconnect state through the device API', () => {
    const changes = [];
    deviceService.onDeviceDataChange((event) => changes.push(event));
    deviceService.connectTransportDevice({
      id: 'ble:esp32-c3',
      name: '偏轴电机控制器-C3',
      type: 'TD01',
      connectionType: 'ble',
      data: { power: 0 },
    }, { send() {} });

    deviceService.handleTransportProperty(
      'ble:esp32-c3',
      'power',
      128,
      'ble',
    );
    deviceService.disconnectTransportDevice('ble:esp32-c3', 'ble');

    expect(deviceService.getDeviceForApi('ble:esp32-c3')).toMatchObject({
      connected: false,
      connectionType: null,
      controlConnection: null,
      connections: [],
      data: { power: 128 },
    });
    expect(changes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        deviceId: 'ble:esp32-c3',
        changes: { power: { old: 0, new: 128 } },
      }),
    ]));
  });

  it('merges MQTT, serial and BLE for one device and keeps all upstream messages', async () => {
    await deviceService.handleDeviceMessage({
      topic: '/dpub/aabbccddeeff',
      text: JSON.stringify({ method: 'report', device_type: 'TD01', power: 0 }),
    });
    const serialSent = [];
    const bleSent = [];
    deviceService.connectTransportDevice({
      id: 'aabbccddeeff', type: 'TD01', connectionType: 'serial',
      firmwareVersion: 'v1.2.3', transportMetadata: { portPath: 'COM5' },
    }, { send: (message) => serialSent.push(message) });
    deviceService.connectTransportDevice({
      id: 'aabbccddeeff', type: 'TD01', connectionType: 'ble', firmwareVersion: 'v1.2.3',
    }, { send: (message) => bleSent.push(message) });

    expect(deviceService.getDeviceForApi('aabbccddeeff')).toMatchObject({
      connected: true,
      controlConnection: 'mqtt',
      connections: [
        { type: 'mqtt' },
        { type: 'serial', portPath: 'COM5' },
        { type: 'ble' },
      ],
    });
    expect(deviceService.handleTransportMessage(
      'aabbccddeeff', { method: 'update', key: 'power', value: 10 }, 'serial',
    )).toBe(true);
    expect(deviceService.handleTransportMessage(
      'aabbccddeeff', { method: 'update', key: 'power', value: 20 }, 'ble',
    )).toBe(true);
    expect(deviceService.getDeviceById('aabbccddeeff').data.power).toBe(20);

    deviceService.setControlConnection('aabbccddeeff', 'serial');
    deviceService.publishDeviceMessage('aabbccddeeff', { method: 'stop' });
    expect(serialSent).toEqual([{ method: 'stop' }]);
    expect(bleSent).toEqual([]);
  });

  it('does not replace a known device type with a serial identity placeholder', () => {
    deviceService.connectTransportDevice(
      { id: 'aabbccddeeff', name: 'Known device', type: 'CUNZHI01', connectionType: 'mqtt' },
      { send() {} },
    );
    deviceService.connectTransportDevice(
      { id: 'aabbccddeeff', type: 'base', connectionType: 'serial' },
      { send() {} },
    );

    expect(deviceService.getDeviceForApi('aabbccddeeff')).toMatchObject({
      type: 'CUNZHI01',
      controlConnection: 'mqtt',
      connections: [{ type: 'mqtt' }, { type: 'serial' }],
    });
  });

  it('blocks control-transport changes during OTA and labels status with the actual source', () => {
    const id = 'aabbccddeeff';
    for (const connectionType of ['ble', 'serial']) {
      deviceService.connectTransportDevice({ id, type: 'TD01', connectionType }, { send() {} });
    }
    firmwareOtaService.getActiveOtaTransport.mockReturnValue('ble');
    expect(() => deviceService.setControlConnection(id, 'serial')).toThrow(/固件升级/);
    expect(deviceConnections.getControlConnection(id).type).toBe('ble');
    expect(deviceService.setControlConnection(id, 'ble').controlConnection).toBe('ble');

    const payload = { method: 'ota_status', status: 'downloading', progress: 1, transport: 'ble' };
    deviceService.handleTransportMessage(id, payload, 'serial');
    expect(firmwareOtaService.recordOtaStatus).toHaveBeenCalledWith(id, payload, { sourceTransport: 'serial' });
    firmwareOtaService.getActiveOtaTransport.mockReturnValue(null);
    expect(deviceService.setControlConnection(id, 'serial').controlConnection).toBe('serial');
  });

  it('expires only MQTT while serial and BLE keep the physical device online', async () => {
    await deviceService.handleDeviceMessage({
      topic: '/dpub/aabbccddeeff',
      text: JSON.stringify({ method: 'report', device_type: 'TD01' }),
    });
    deviceService.connectTransportDevice(
      { id: 'aabbccddeeff', type: 'TD01', connectionType: 'serial' },
      { send() {} },
    );
    deviceService.connectTransportDevice(
      { id: 'aabbccddeeff', type: 'TD01', connectionType: 'ble' },
      { send() {} },
    );
    const mqtt = deviceConnections.listConnectionRecords('aabbccddeeff')
      .find((connection) => connection.type === 'mqtt');
    mqtt.lastActivity = Date.now() - deviceService.state.DEVICE_OFFLINE_TIMEOUT - 1;
    deviceService.checkDevicesOfflineStatus();

    expect(deviceService.getDeviceForApi('aabbccddeeff')).toMatchObject({
      connected: true,
      controlConnection: 'serial',
      connections: [{ type: 'serial' }, { type: 'ble' }],
    });
  });

  it('waits for the transport handle to close before deleting a device', async () => {
    let releaseDisconnect;
    const disconnect = jest.fn(() => new Promise((resolve) => {
      releaseDisconnect = resolve;
    }));
    deviceService.connectTransportDevice({
      id: 'serial-device',
      name: 'Serial device',
      type: 'QTZ',
      connectionType: 'serial',
    }, { kind: 'serial', send: jest.fn(), disconnect });

    const deleting = deviceService.deleteDeviceById('serial-device');
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(deviceService.getDeviceById('serial-device')).toBeTruthy();

    releaseDisconnect();
    await expect(deleting).resolves.toBe(true);
    expect(deviceService.getDeviceById('serial-device')).toBeUndefined();
    expect(deviceService.getDeviceForApi('serial-device')).toBeNull();
  });
  it('removes the right devices when several remote devices are deleted at once', async () => {
    deviceService.addDevice({ id: 'local-1', name: 'local', type: 'TD01' });
    const ids = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
    for (const id of ids) {
      deviceService.connectTransportDevice({ id, name: id, type: 'TD01', connectionType: 'remote' }, {
        kind: 'remote', send() {},
      });
    }
    // 投影收尾：同时删多台（不逐个 await），曾因 await 前取的下标过期删错、漏删 r2/r4/r6
    await Promise.all(ids.map((id) => deviceService.deleteDeviceById(id)));
    expect(deviceService.state.devices.map((device) => device.id)).toEqual(['local-1']);
  });

  it('prevents a stale BLE sessionId from evicting or mutating a newer BLE session', () => {
    const id = 'aabbccddeeff';
    const oldAdapter = { kind: 'ble', sessionId: 'ble-s1', send: jest.fn() };
    const newAdapter = { kind: 'ble', sessionId: 'ble-s2', send: jest.fn() };

    deviceService.connectTransportDevice({
      id, name: 'RT01', type: 'RT01', connectionType: 'ble', sessionId: 'ble-s1', data: { motor: 0 },
    }, oldAdapter);
    deviceService.connectTransportDevice({
      id, name: 'RT01', type: 'RT01', connectionType: 'ble', sessionId: 'ble-s2', data: { motor: 1 },
    }, newAdapter);

    expect(deviceService.handleTransportProperty(id, 'motor', 99, 'ble', { sessionId: 'ble-s1' })).toBe(false);
    expect(deviceService.handleTransportMessage(id, { method: 'update', motor: 88 }, 'ble', { sessionId: 'ble-s1' })).toBe(false);
    expect(deviceService.disconnectTransportDevice(id, 'ble', { sessionId: 'ble-s1', adapter: oldAdapter })).toBe(false);

    expect(deviceService.getDeviceForApi(id)).toMatchObject({
      connected: true,
      controlConnection: 'ble',
      data: { motor: 1 },
    });

    expect(deviceService.handleTransportProperty(id, 'motor', 5, 'ble', { sessionId: 'ble-s2' })).toBe(true);
    expect(deviceService.getDeviceById(id).data.motor).toBe(5);
    expect(deviceService.disconnectTransportDevice(id, 'ble', { sessionId: 'ble-s2', adapter: newAdapter })).toBe(true);
    expect(deviceService.getDeviceForApi(id).connected).toBe(false);
  });

  it('exposes control connection epoch and attaches source metadata to raw messages', () => {
    const id = 'hx-meta';
    const rawEvents = [];
    const unsubscribe = deviceService.onDeviceRawMessage((event) => rawEvents.push(event));
    try {
      expect(deviceService.getControlConnection(id)).toBeNull();
      deviceService.connectTransportDevice({
        id, name: 'HX01', type: 'HX01', connectionType: 'ble', sessionId: 'ble-1',
      }, { kind: 'ble', sessionId: 'ble-1', send() {} });
      const first = deviceService.getControlConnection(id);
      expect(first).toEqual(expect.objectContaining({ type: 'ble', sessionId: 'ble-1' }));
      expect(typeof first.connectionSeq).toBe('number');

      deviceService.handleTransportMessage(id, { method: 'update', key: 'breath_state', value: 1 }, 'ble', { sessionId: 'ble-1' });
      deviceService.emitRawMessage(id, { method: 'custom' });

      expect(rawEvents).toEqual([
        expect.objectContaining({
          deviceId: id,
          payload: { method: 'update', key: 'breath_state', value: 1 },
          connectionType: 'ble',
          connectionSeq: first.connectionSeq,
          sessionId: 'ble-1',
        }),
        { deviceId: id, payload: { method: 'custom' } },
      ]);

      deviceService.disconnectTransportDevice(id, 'ble', { sessionId: 'ble-1' });
      expect(deviceService.getControlConnection(id)).toBeNull();
    } finally {
      unsubscribe();
    }
  });
});
