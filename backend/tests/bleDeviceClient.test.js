const { BleDeviceClient, SAFE_DISCONNECT_PROPERTIES } = require('../../electron/ble/deviceClient');
const { BLE_UUIDS } = require('../../electron/ble/protocol');

function dataView(bytes) {
  const value = Uint8Array.from(bytes);
  return new DataView(value.buffer);
}

function textView(value) {
  return dataView(new TextEncoder().encode(value));
}

function characteristic(uuid, {
  name,
  value = [0, 0, 0, 0],
  text,
  readError,
  notifyValue,
  read = false,
  write = false,
  notify = false,
} = {}) {
  const listeners = new Map();
  return {
    uuid,
    properties: { read, write, writeWithoutResponse: false, notify },
    writes: [],
    async getDescriptors() {
      if (!name) return [];
      return [{ uuid: BLE_UUIDS.userDescription, readValue: async () => textView(name) }];
    },
    async readValue() {
      if (readError) throw readError;
      if (text !== undefined) return textView(text);
      return name === 'device_type' ? textView('TD01') : dataView(value);
    },
    async writeValueWithResponse(bytes) {
      this.writes.push([...new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)]);
    },
    addEventListener(event, handler) {
      listeners.set(event, handler);
    },
    removeEventListener(event) {
      listeners.delete(event);
    },
    async startNotifications() {
      if (notifyValue) this.emit(notifyValue);
      return this;
    },
    emit(bytes) {
      listeners.get('characteristicvaluechanged')?.({ target: { value: dataView(bytes) } });
    },
  };
}

describe('Electron BLE device client', () => {
  it('admits firmware service, routes updates, and emits property notifications', async () => {
    const mode = characteristic(BLE_UUIDS.mode, { write: true });
    const message = characteristic(BLE_UUIDS.message, { read: true, notify: true });
    const command = characteristic(BLE_UUIDS.command, { write: true });
    const deviceType = characteristic('0000ff10-0000-1000-8000-00805f9b34fb', {
      name: 'device_type', read: true,
    });
    const power = characteristic('0000ff11-0000-1000-8000-00805f9b34fb', {
      name: 'power', value: [0, 0, 0, 0], read: true, write: true, notify: true,
    });
    const gameDuration = characteristic('0000ff12-0000-1000-8000-00805f9b34fb', {
      name: 'game_duration', value: [30, 0, 0, 0], read: true, notify: true,
    });
    const line1Text = characteristic('0000ff13-0000-1000-8000-00805f9b34fb', {
      name: 'line1_text', text: 'Ready', read: true, notify: true,
    });
    const pressure1 = characteristic('0000ff14-0000-1000-8000-00805f9b34fb', {
      name: 'pressure1',
      read: true,
      notify: true,
      readError: new Error('GATT busy'),
      notifyValue: [0, 0, 32, 64],
    });
    const service = {
      getCharacteristics: async () => [
        message, mode, command, deviceType, power, gameDuration, line1Text, pressure1,
      ],
    };
    const server = { getPrimaryService: jest.fn(async () => service) };
    const disconnectListeners = new Map();
    const device = {
      id: 'esp32-c3-browser-id',
      name: 'BLUFI',
      gatt: {
        connected: false,
        connect: jest.fn(async () => {
          device.gatt.connected = true;
          return server;
        }),
        disconnect: jest.fn(() => {
          device.gatt.connected = false;
        }),
      },
      addEventListener: jest.fn((event, handler) => disconnectListeners.set(event, handler)),
      removeEventListener: jest.fn((event) => disconnectListeners.delete(event)),
    };
    const events = [];
    const client = new BleDeviceClient(device, {
      modeSwitchDelayMs: 0,
      onEvent: (event, payload) => events.push({ event, payload }),
    });

    const connected = await client.connect();
    expect(connected).toMatchObject({
      id: 'ble:esp32-c3-browser-id',
      name: 'BLUFI',
      type: 'TD01',
      connectionType: 'ble',
      data: {
        device_type: 'TD01',
        power: 0,
        game_duration: 30,
        line1_text: 'Ready',
        pressure1: 2.5,
      },
      firmwareVersion: null,
      legacyIdentity: true,
      browserDeviceId: 'esp32-c3-browser-id',
    });
    expect(server.getPrimaryService).toHaveBeenCalledWith(BLE_UUIDS.service);
    expect(mode.writes).toEqual([[1]]);

    await client.send({ method: 'update', power: 128 });
    expect(power.writes).toEqual([[128, 0, 0, 0]]);

    power.emit([64, 0, 0, 0]);
    gameDuration.emit([45, 0, 0, 0]);
    line1Text.emit(new TextEncoder().encode('Running'));
    expect(events).toContainEqual({
      event: 'property',
      payload: { id: 'ble:esp32-c3-browser-id', key: 'power', value: 64 },
    });
    expect(events).toContainEqual({
      event: 'property',
      payload: { id: 'ble:esp32-c3-browser-id', key: 'game_duration', value: 45 },
    });
    expect(events).toContainEqual({
      event: 'property',
      payload: { id: 'ble:esp32-c3-browser-id', key: 'line1_text', value: 'Running' },
    });

    await client.disconnect();
    expect(mode.writes.at(-1)).toEqual([0]);
    expect(device.gatt.disconnect).toHaveBeenCalled();
  });

  it('uses the firmware identity instead of the Chromium device id', async () => {
    const mode = characteristic(BLE_UUIDS.mode, { write: true });
    const command = characteristic(BLE_UUIDS.command, { write: true });
    const identity = characteristic(BLE_UUIDS.identity, {
      read: true,
      text: JSON.stringify({
        device_id: 'aabbccddeeff',
        firmware_version: 'v1.1.38',
      }),
    });
    const deviceType = characteristic('0000ff10-0000-1000-8000-00805f9b34fb', {
      name: 'device_type', read: true,
    });
    const device = {
      id: 'chromium-private-id',
      name: 'BLUFI',
      gatt: {
        connected: false,
        connect: jest.fn(async () => {
          device.gatt.connected = true;
          return {
            getPrimaryService: async () => ({
              getCharacteristics: async () => [mode, command, identity, deviceType],
            }),
          };
        }),
        disconnect: jest.fn(() => { device.gatt.connected = false; }),
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    const client = new BleDeviceClient(device, { modeSwitchDelayMs: 0 });
    await expect(client.connect()).resolves.toMatchObject({
      id: 'aabbccddeeff',
      firmwareVersion: 'v1.1.38',
      legacyIdentity: false,
      browserDeviceId: 'chromium-private-id',
      data: { ver: 'v1.1.38' },
    });
  });

  it('rejects a present but malformed identity characteristic', async () => {
    const mode = characteristic(BLE_UUIDS.mode, { write: true });
    const command = characteristic(BLE_UUIDS.command, { write: true });
    const identity = characteristic(BLE_UUIDS.identity, {
      read: true,
      text: '{"device_id":"bad"}',
    });
    const device = {
      id: 'chromium-private-id',
      name: 'BLUFI',
      gatt: {
        connected: true,
        connect: jest.fn(async () => ({
          getPrimaryService: async () => ({
            getCharacteristics: async () => [mode, command, identity],
          }),
        })),
        disconnect: jest.fn(() => { device.gatt.connected = false; }),
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };

    const client = new BleDeviceClient(device, { modeSwitchDelayMs: 0 });
    await expect(client.connect()).rejects.toThrow(/device_id/);
    expect(mode.writes).toEqual([]);
    expect(device.gatt.disconnect).toHaveBeenCalled();
  });

  it('restores WiFi mode when GATT admission fails after switching modes', async () => {
    const mode = characteristic(BLE_UUIDS.mode, { write: true });
    const command = characteristic(BLE_UUIDS.command, { write: true });
    const service = { getCharacteristics: async () => [mode, command] };
    const device = {
      id: 'unsupported-device',
      name: 'BLUFI',
      gatt: {
        connected: true,
        connect: jest.fn(async () => ({
          getPrimaryService: async () => service,
        })),
        disconnect: jest.fn(() => {
          device.gatt.connected = false;
        }),
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
    const client = new BleDeviceClient(device, { modeSwitchDelayMs: 0 });

    await expect(client.connect()).rejects.toThrow(/device_type/);

    expect(mode.writes).toEqual([[1], [0]]);
    expect(device.gatt.disconnect).toHaveBeenCalled();
  });

  it('makes concurrent callers wait for the same safe disconnect', async () => {
    const mode = characteristic(BLE_UUIDS.mode, { write: true });
    const command = characteristic(BLE_UUIDS.command, { write: true });
    const deviceType = characteristic('0000ff10-0000-1000-8000-00805f9b34fb', {
      name: 'device_type', read: true,
    });
    let releaseModeWrite;
    const writeMode = mode.writeValueWithResponse.bind(mode);
    mode.writeValueWithResponse = async (bytes) => {
      await writeMode(bytes);
      if (bytes[0] === 0) {
        await new Promise((resolve) => { releaseModeWrite = resolve; });
      }
    };
    const device = {
      id: 'concurrent-disconnect',
      name: 'BLUFI',
      gatt: {
        connected: false,
        connect: jest.fn(async () => {
          device.gatt.connected = true;
          return {
            getPrimaryService: async () => ({
              getCharacteristics: async () => [mode, command, deviceType],
            }),
          };
        }),
        disconnect: jest.fn(() => { device.gatt.connected = false; }),
      },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
    const client = new BleDeviceClient(device, { modeSwitchDelayMs: 0 });
    await client.connect();

    const first = client.disconnect();
    while (!releaseModeWrite) await Promise.resolve();
    let secondFinished = false;
    const second = client.disconnect().then(() => { secondFinished = true; });
    await Promise.resolve();

    expect(secondFinished).toBe(false);
    releaseModeWrite();
    await Promise.all([first, second]);
    expect(mode.writes).toEqual([[1], [0]]);
    expect(device.gatt.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('Electron BLE device OTA', () => {
  const payload = { wireData: Uint8Array.of(42), rawSize: 1, expectedSha256: new Uint8Array(32) };

  async function connect({ hasControl = true, hasData = true, deviceType = 'TD01', safeNames = ['power'] } = {}) {
    const mode = characteristic(BLE_UUIDS.mode, { write: true });
    const command = characteristic(BLE_UUIDS.command, { write: true });
    const type = characteristic('test-type', { name: 'device_type', read: true, text: deviceType });
    const safety = Object.fromEntries(safeNames.map((name) => [name, characteristic(`test-${name}`, { name, write: true })]));
    const control = characteristic(BLE_UUIDS.otaControl, { name: 'invalid-control-property', notify: true });
    const data = characteristic(BLE_UUIDS.otaData, { name: 'invalid-data-property' });
    const characteristics = [mode, command, type, ...Object.values(safety), ...(hasControl ? [control] : []), ...(hasData ? [data] : [])];
    const listeners = new Map();
    const device = {
      id: 'mock-ota-device',
      gatt: {
        connected: false,
        async connect() {
          this.connected = true;
          return { getPrimaryService: async () => ({ getCharacteristics: async () => characteristics }) };
        },
        disconnect() {
          this.connected = false;
          listeners.get('gattserverdisconnected')?.();
        },
      },
      addEventListener: (event, handler) => listeners.set(event, handler),
      removeEventListener: (event) => listeners.delete(event),
    };
    const onEvent = jest.fn();
    const client = new BleDeviceClient(device, { onEvent, modeSwitchDelayMs: 0 });
    const metadata = await client.connect();
    return { client, device, mode, command, ...safety, safety, control, data, onEvent, metadata };
  }

  function emitLink(control) {
    const link = Buffer.alloc(14);
    link.set([0x84, 0, 5, 2]);
    control.emit(link);
  }

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'reports OTA support for control=%s data=%s without exposing OTA as properties',
    async (hasControl, hasData) => {
      const { client, metadata } = await connect({ hasControl, hasData });
      expect(metadata.otaSupported).toBe(hasControl && hasData);
      expect(metadata.properties.map(({ name }) => name)).toEqual(['device_type', 'power']);
      if (!metadata.otaSupported) await expect(client.runBleOta(payload)).rejects.toMatchObject({ code: 'BLE_OTA_NOT_SUPPORTED' });
    },
  );

  it.each([true, false])('drains queued writes and skips mode/safety writes during reboot (immediate=%s)', async (immediate) => {
    const { client, device, mode, command, power, control, data, onEvent } = await connect();
    let release;
    command.writeValueWithResponse = () => new Promise((resolve) => { release = resolve; });
    control.writeValueWithResponse = async (bytes) => {
      if (bytes[0] === 5) emitLink(control);
      if (bytes[0] === 1) {
        expect(power.writes).toEqual([[0, 0, 0, 0]]);
        const ready = Buffer.alloc(20);
        ready.set([0x81, 0, 5, 2, 0, 4]);
        control.emit(ready);
      } else if (bytes[0] === 2) {
        const done = Buffer.alloc(18);
        done[0] = 0x83;
        control.emit(done);
        if (immediate) device.gatt.disconnect();
      }
    };
    // Exercise writeValue fallback for the data characteristic.
    data.writeValue = async () => {
      const ack = Buffer.alloc(16);
      ack.set([0x82, 0, 1]);
      control.emit(ack);
    };
    const commandResult = client.send({ method: 'action', action: 'blink' });
    await Promise.resolve();
    await Promise.resolve();
    const result = client.runBleOta(payload);
    await expect(client.send({ method: 'update', power: 1 })).rejects.toMatchObject({ code: 'BLE_OTA_IN_PROGRESS' });
    await expect(client.runBleOta(payload)).rejects.toMatchObject({ code: 'BLE_OTA_IN_PROGRESS' });
    expect(client.activeOtaClient).toBeNull();
    expect(power.writes).toEqual([]);
    release();
    await commandResult;
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(client.expectingOtaReboot).toBe(true);
    expect(client.otaActive).toBe(false);
    if (!immediate) await client.disconnect();
    expect(mode.writes).toEqual([[1]]);
    expect(power.writes).toEqual([[0, 0, 0, 0]]);
    expect(onEvent.mock.calls).toEqual([['disconnected', { id: client.id, expectedReboot: true }]]);
  });

  it('aborts an active OTA and returns to normal writes', async () => {
    const { client, control, power } = await connect();
    let started;
    const start = new Promise((resolve) => { started = resolve; });
    const write = control.writeValueWithResponse.bind(control);
    control.writeValueWithResponse = async (bytes) => {
      await write(bytes);
      if (bytes[0] === 5) emitLink(control);
      if (bytes[0] === 1) started();
      if (bytes[0] === 4) {
        const ack = Buffer.alloc(16);
        ack.set([0x82, 0xfe]);
        control.emit(ack);
      }
    };
    expect(await client.abortBleOta()).toEqual({ ok: true, aborted: false });
    const run = client.runBleOta(payload, { requestId: 'current' });
    const assertion = expect(run).rejects.toMatchObject({ code: 'BLE_OTA_ABORTED' });
    await start;
    expect(await client.abortBleOta('old')).toEqual({ ok: true, aborted: false });
    expect(await client.abortBleOta('current')).toEqual({ ok: true, aborted: true });
    await assertion;
    expect(control.writes.map(([command]) => command)).toEqual([5, 1, 4]);
    await client.send({ method: 'update', power: 1 });
    expect(power.writes).toEqual([[0, 0, 0, 0], [1, 0, 0, 0]]);
  });

  it('waits for RT01 motor and pressure stop acknowledgements before START', async () => {
    const { client, safety, control, data } = await connect({ deviceType: 'RT01', safeNames: ['motor', 'target_pressure'] });
    const order = [];
    let releaseMotor;
    const motorWritten = new Promise((resolve) => {
      safety.motor.writeValueWithResponse = (bytes) => new Promise((release) => {
        expect([...bytes]).toEqual([0, 0, 0, 0]);
        order.push('motor');
        releaseMotor = release;
        resolve();
      });
    });
    safety.target_pressure.writeValueWithResponse = async (bytes) => {
      expect([...bytes]).toEqual([0, 0, 0, 0]);
      order.push('target_pressure');
    };
    control.writeValueWithResponse = async ([cmd]) => {
      if (cmd === 5) emitLink(control);
      if (cmd === 1) {
        order.push('START');
        const ready = Buffer.alloc(20);
        ready.set([0x81, 0, 5, 2, 0, 4]);
        control.emit(ready);
      }
      if (cmd === 2) {
        const done = Buffer.alloc(18);
        done[0] = 0x83;
        control.emit(done);
      }
    };
    data.writeValueWithoutResponse = async () => {
      const ack = Buffer.alloc(16);
      ack.set([0x82, 0, 1]);
      control.emit(ack);
    };
    const run = client.runBleOta({ ...payload, safeStopProperties: { motor: 100 } });
    await motorWritten;
    expect(order).toEqual(['motor']);
    releaseMotor();
    await expect(run).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(['motor', 'target_pressure', 'START']);
  });

  it('rejects OTA without sending START when safe stop fails', async () => {
    const { client, power, control } = await connect();
    power.writeValueWithResponse = async () => { throw new Error('GATT safe stop rejected'); };
    await expect(client.runBleOta(payload)).rejects.toMatchObject({
      code: 'BLE_OTA_SAFE_STOP_FAILED', message: expect.stringContaining('GATT safe stop rejected'),
    });
    expect(control.writes).toEqual([]);
    expect(client.otaActive).toBe(false);
  });

  it('waits for FINISH during an explicit disconnect and skips safety and mode writes after DONE', async () => {
    const { client, mode, power, control, data } = await connect();
    let onFinish;
    const finishing = new Promise((resolve) => { onFinish = resolve; });
    const write = control.writeValueWithResponse.bind(control);
    control.writeValueWithResponse = async (bytes) => {
      await write(bytes);
      if (bytes[0] === 5) emitLink(control);
      if (bytes[0] === 1) {
        const ready = Buffer.alloc(20);
        ready.set([0x81, 0, 5, 2, 0, 4]);
        control.emit(ready);
      }
      if (bytes[0] === 2) onFinish();
    };
    data.writeValueWithoutResponse = async () => {
      const ack = Buffer.alloc(16);
      ack.set([0x82, 0, 1]);
      control.emit(ack);
    };
    const run = client.runBleOta(payload);
    await finishing;
    const disconnect = client.disconnect();
    const done = Buffer.alloc(18);
    done[0] = 0x83;
    control.emit(done);
    await expect(run).resolves.toMatchObject({ ok: true });
    await disconnect;
    expect(control.writes.map(([cmd]) => cmd)).toEqual([5, 1, 2]);
    expect(mode.writes).toEqual([[1]]);
    expect(power.writes).toEqual([[0, 0, 0, 0]]);
  });

  it('cancels before queued writes settle without sending an OTA command', async () => {
    const { client, control, command } = await connect();
    let release;
    command.writeValueWithResponse = () => new Promise((resolve) => { release = resolve; });
    const pending = client.send({ method: 'action', action: 'blink' });
    const run = client.runBleOta(payload);
    const assertion = expect(run).rejects.toMatchObject({ code: 'BLE_OTA_ABORTED' });
    expect(await client.abortBleOta()).toEqual({ ok: true, aborted: true });
    await assertion;
    expect(control.writes).toEqual([]);
    expect(client.otaActive).toBe(false);
    release();
    await pending;
  });

  it('defines safe disconnect properties for every UnderSilicon type', () => {
    expect(Object.keys(SAFE_DISCONNECT_PROPERTIES).sort()).toEqual([
      'CUNZHI01', 'DAN01', 'DIANJI', 'DZC01', 'HX01', 'OSR6', 'PJ01', 'QIYA', 'QTZ', 'RT01', 'TD01', 'ZIDONGSUO',
    ]);
    expect(SAFE_DISCONNECT_PROPERTIES.RT01).toEqual({ motor: 0, target_pressure: 0 });
    expect(SAFE_DISCONNECT_PROPERTIES.HX01).toEqual({ report_delay_ms: 200 });
  });
});

describe('役次元型号分类', () => {
  const { resolveType } = require('../../electron/ble/ycyDeviceClient');

  test('未知型号默认电击型，YISK 识别为灌肠型', () => {
    expect(resolveType('YSKJ-2024')).toBe('YCY_EMS');
    expect(resolveType('YYC-DJ-V2')).toBe('YCY_EMS');
    expect(resolveType('YISK-003V3')).toBe('YCY_ENEMA');
    expect(resolveType('YCY-FJB-03')).toBe('YCY_CUP');
    expect(resolveType('YCY-FJB-01')).toBe('YCY_TOY');
  });
});
