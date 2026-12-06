const {
  BLE_UUIDS,
  decodeIdentity,
  decodeMessage,
  decodePropertyValue,
  encodeMessage,
  encodePropertyValue,
  propertyType,
} = require('./protocol');
const { BleOtaClient, bleOtaError } = require('./bleOtaClient');

const SAFE_DISCONNECT_PROPERTIES = Object.freeze({
  PJ01: { power: 0 },
  TD01: { power: 0 },
  OSR6: { power: 0 },
  QIYA: { report_delay_ms: 5000 },
  DIANJI: { shock: 0, voltage: 0 },
  ZIDONGSUO: { open: 1 },
  QTZ: { report_delay_ms: 10000 },
  DZC01: { report_delay_ms: 5000 },
  CUNZHI01: {
    game_mode: 0,
    shock: 0,
    voltage: 0,
    power: 0,
    report_delay_ms: 5000,
  },
  DAN01: { report_delay_ms: 200 },
  RT01: { motor: 0, target_pressure: 0 },
  HX01: { report_delay_ms: 200 },
});

function bytesFromDataView(value) {
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function sameUuid(actual, expected) {
  return String(actual || '').toLowerCase() === expected;
}

async function writeCharacteristic(characteristic, value) {
  if (typeof characteristic.writeValueWithResponse === 'function') {
    await characteristic.writeValueWithResponse(value);
    return;
  }
  if (typeof characteristic.writeValue === 'function') {
    await characteristic.writeValue(value);
    return;
  }
  if (typeof characteristic.writeValueWithoutResponse === 'function') {
    await characteristic.writeValueWithoutResponse(value);
    return;
  }
  throw new Error(`Characteristic ${characteristic.uuid} is not writable`);
}

async function waitForPreparation(operation, signal) {
  signal.throwIfAborted();
  let onAbort;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

class BleDeviceClient {
  constructor(device, { onEvent = () => {}, modeSwitchDelayMs = 200 } = {}) {
    if (!device?.gatt) throw new TypeError('Bluetooth device requires GATT');
    this.device = device;
    this.id = `ble:${device.id}`;
    this.browserDeviceId = device.id;
    this.firmwareVersion = null;
    this.legacyIdentity = true;
    this.onEvent = onEvent;
    this.modeSwitchDelayMs = modeSwitchDelayMs;
    this.type = '';
    this.connected = false;
    this.modeCharacteristic = null;
    this.messageCharacteristic = null;
    this.commandCharacteristic = null;
    this.otaControlCharacteristic = null;
    this.otaDataCharacteristic = null;
    this.otaSupported = false;
    this.otaActive = false;
    this.activeOtaClient = null;
    this.activeOtaRequestId = null;
    this.otaPreparationAbort = null;
    this.otaRun = null;
    this.expectingOtaReboot = false;
    this.properties = new Map();
    this.reportedValues = {};
    this.notificationListeners = [];
    this.writeChain = Promise.resolve();
    this.disconnectPromise = null;
    this.onGattDisconnected = () => this.handleGattDisconnected();
  }

  async connect() {
    let modeEnabled = false;
    this.reportedValues = {};
    this.expectingOtaReboot = false;
    try {
      const server = await this.device.gatt.connect();
      const service = await server.getPrimaryService(BLE_UUIDS.service);
      const characteristics = await service.getCharacteristics();

      this.modeCharacteristic = characteristics.find((item) => sameUuid(item.uuid, BLE_UUIDS.mode));
      this.messageCharacteristic = characteristics.find((item) => sameUuid(item.uuid, BLE_UUIDS.message));
      this.commandCharacteristic = characteristics.find((item) => sameUuid(item.uuid, BLE_UUIDS.command));
      this.otaControlCharacteristic = characteristics.find((item) => sameUuid(item.uuid, BLE_UUIDS.otaControl));
      this.otaDataCharacteristic = characteristics.find((item) => sameUuid(item.uuid, BLE_UUIDS.otaData));
      this.otaSupported = Boolean(this.otaControlCharacteristic && this.otaDataCharacteristic);
      const identityCharacteristic = characteristics.find((item) => sameUuid(item.uuid, BLE_UUIDS.identity));
      if (!this.modeCharacteristic) throw new Error('Characteristic 0xFF02 not found');
      if (!this.commandCharacteristic) throw new Error('Characteristic 0xFF03 not found');

      if (identityCharacteristic) {
        if (!identityCharacteristic.properties.read) {
          throw new Error('Characteristic 0xFF04 is not readable');
        }
        const identity = decodeIdentity(
          bytesFromDataView(await identityCharacteristic.readValue()),
        );
        this.id = identity.deviceId;
        this.firmwareVersion = identity.firmwareVersion;
        this.legacyIdentity = false;
      }

      await writeCharacteristic(this.modeCharacteristic, Uint8Array.of(1));
      modeEnabled = true;
      if (this.modeSwitchDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.modeSwitchDelayMs));
      }

      await this.discoverProperties(characteristics);
      const deviceType = this.properties.get('device_type');
      if (!deviceType?.characteristic.properties.read) {
        throw new Error('Readable device_type property not found');
      }
      this.type = decodePropertyValue(
        'device_type',
        bytesFromDataView(await deviceType.characteristic.readValue()),
      );
      if (!this.type) throw new Error('device_type is empty');

      await this.subscribeMessageChannel();
      const data = await this.readInitialValues();
      if (this.firmwareVersion) data.ver = this.firmwareVersion;
      this.connected = true;
      this.device.addEventListener('gattserverdisconnected', this.onGattDisconnected);

      return {
        id: this.id,
        name: this.device.name || this.type,
        type: this.type,
        connectionType: 'ble',
        firmwareVersion: this.firmwareVersion,
        otaSupported: this.otaSupported,
        legacyIdentity: this.legacyIdentity,
        browserDeviceId: this.browserDeviceId,
        data,
        properties: [...this.properties.values()].map((entry) => ({
          name: entry.name,
          type: propertyType(entry.name),
          read: !!entry.characteristic.properties.read,
          write: !!(entry.characteristic.properties.write || entry.characteristic.properties.writeWithoutResponse),
          notify: !!entry.characteristic.properties.notify,
        })),
      };
    } catch (error) {
      if (modeEnabled && this.modeCharacteristic) {
        try { await writeCharacteristic(this.modeCharacteristic, Uint8Array.of(0)); } catch (_) {}
      }
      if (this.device.gatt.connected) {
        try { this.device.gatt.disconnect(); } catch (_) {}
      }
      this.connected = false;
      this.cleanupListeners();
      throw error;
    }
  }

  async discoverProperties(characteristics) {
    this.properties.clear();
    for (const characteristic of characteristics) {
      if (
        sameUuid(characteristic.uuid, BLE_UUIDS.mode)
        || sameUuid(characteristic.uuid, BLE_UUIDS.message)
        || sameUuid(characteristic.uuid, BLE_UUIDS.command)
        || sameUuid(characteristic.uuid, BLE_UUIDS.identity)
        || sameUuid(characteristic.uuid, BLE_UUIDS.otaControl)
        || sameUuid(characteristic.uuid, BLE_UUIDS.otaData)
      ) {
        continue;
      }

      let descriptors = [];
      try {
        descriptors = await characteristic.getDescriptors(BLE_UUIDS.userDescription);
      } catch (_) {
        try { descriptors = await characteristic.getDescriptors(); } catch (_) {}
      }
      const descriptor = descriptors.find((item) => sameUuid(item.uuid, BLE_UUIDS.userDescription));
      if (!descriptor) continue;
      const name = new TextDecoder().decode(bytesFromDataView(await descriptor.readValue())).trim();
      if (!name) continue;

      this.properties.set(name, { name, characteristic });
      // Firmware emits per-property notifications in BLE mode rather than an
      // aggregate report, so every readable/notifiable property participates
      // in the client-side report snapshot.
      if (characteristic.properties.notify) {
        await this.subscribeProperty(name, characteristic);
      }
    }
  }

  async subscribeProperty(name, characteristic) {
    const listener = (event) => {
      try {
        const value = decodePropertyValue(name, bytesFromDataView(event.target.value));
        this.reportedValues[name] = value;
        this.onEvent('property', { id: this.id, key: name, value });
      } catch (error) {
        this.onEvent('error', { id: this.id, operation: 'property-notification', error: error.message });
      }
    };
    characteristic.addEventListener('characteristicvaluechanged', listener);
    try {
      await characteristic.startNotifications();
      this.notificationListeners.push({ characteristic, listener });
    } catch (error) {
      characteristic.removeEventListener('characteristicvaluechanged', listener);
      this.onEvent('error', { id: this.id, operation: 'subscribe-property', property: name, error: error.message });
    }
  }

  async subscribeMessageChannel() {
    const characteristic = this.messageCharacteristic;
    if (!characteristic?.properties.notify) return;
    const listener = (event) => {
      try {
        const message = decodeMessage(bytesFromDataView(event.target.value));
        if (message) this.onEvent('message', { id: this.id, message });
      } catch (error) {
        this.onEvent('error', { id: this.id, operation: 'message-notification', error: error.message });
      }
    };
    characteristic.addEventListener('characteristicvaluechanged', listener);
    try {
      await characteristic.startNotifications();
      this.notificationListeners.push({ characteristic, listener });
    } catch (error) {
      characteristic.removeEventListener('characteristicvaluechanged', listener);
      this.onEvent('error', { id: this.id, operation: 'subscribe-message', error: error.message });
    }
  }

  async readInitialValues() {
    const data = {};
    for (const [name, entry] of this.properties) {
      if (!entry?.characteristic.properties.read) continue;
      try {
        data[name] = decodePropertyValue(
          name,
          bytesFromDataView(await entry.characteristic.readValue()),
        );
      } catch (error) {
        this.onEvent('error', { id: this.id, operation: 'initial-read', property: name, error: error.message });
      }
    }
    // Notifications can arrive before the backend has registered the device,
    // and a busy sensor can make a concurrent GATT read fail. Preserve those
    // values in the initial report, preferring the newer notification value.
    Object.assign(data, this.reportedValues);
    this.reportedValues = { ...data };
    return data;
  }

  enqueueWrite(operation) {
    const result = this.writeChain.catch(() => {}).then(operation);
    this.writeChain = result;
    return result;
  }

  async send(message) {
    if (this.otaActive || this.expectingOtaReboot) {
      throw bleOtaError('BLE_OTA_IN_PROGRESS', '蓝牙升级正在进行或设备即将重启');
    }
    if (!this.connected || this.disconnectPromise) throw new Error(`BLE device is not connected: ${this.id}`);
    if (message?.method === 'update') {
      const updates = Object.entries(message).filter(([key]) => key !== 'method');
      return this.enqueueWrite(async () => {
        for (const [name, value] of updates) {
          const entry = this.properties.get(name);
          if (!entry) throw new Error(`BLE property not found: ${name}`);
          if (!(entry.characteristic.properties.write || entry.characteristic.properties.writeWithoutResponse)) {
            throw new Error(`BLE property is not writable: ${name}`);
          }
          await writeCharacteristic(entry.characteristic, encodePropertyValue(name, value));
        }
      });
    }

    return this.enqueueWrite(() => writeCharacteristic(
      this.commandCharacteristic,
      encodeMessage(message),
    ));
  }

  async safeStopProperties(overrides, { signal, bestEffort = false } = {}) {
    // Safety defaults take precedence over options supplied with a job.
    const safe = { ...overrides, ...SAFE_DISCONNECT_PROPERTIES[this.type] };
    for (const [name, value] of Object.entries(safe)) {
      signal?.throwIfAborted();
      const characteristic = this.properties.get(name)?.characteristic;
      if (!characteristic || !(characteristic.properties.write || characteristic.properties.writeWithoutResponse)) continue;
      try {
        if (!bestEffort && !characteristic.properties.write) {
          throw new Error(`BLE property does not support acknowledged writes: ${name}`);
        }
        await writeCharacteristic(characteristic, encodePropertyValue(name, value));
      } catch (error) {
        if (!bestEffort) throw error;
      }
    }
  }

  async runBleOta(payload, { requestId, onProgress, ...options } = {}) {
    const isConnected = () => this.connected && this.device.gatt.connected;
    if (!isConnected() || this.disconnectPromise) {
      throw bleOtaError('BLE_DEVICE_NOT_CONNECTED', '蓝牙设备未连接');
    }
    if (!this.otaSupported) throw bleOtaError('BLE_OTA_NOT_SUPPORTED', '当前设备固件不支持蓝牙升级');
    if (this.otaActive || this.expectingOtaReboot) {
      throw bleOtaError('BLE_OTA_IN_PROGRESS', '蓝牙升级正在进行或设备即将重启');
    }

    // Reserve before yielding so no new command can overtake the queued writes.
    this.otaActive = true;
    this.expectingOtaReboot = false;
    this.activeOtaRequestId = requestId;
    const preparation = new AbortController();
    this.otaPreparationAbort = preparation;
    const safeStop = this.enqueueWrite(async () => {
      preparation.signal.throwIfAborted();
      if (!isConnected()) throw bleOtaError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接');
      try {
        await this.safeStopProperties(payload?.safeStopProperties, { signal: preparation.signal });
      } catch (error) {
        preparation.signal.throwIfAborted();
        if (!isConnected()) throw bleOtaError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接');
        throw bleOtaError('BLE_OTA_SAFE_STOP_FAILED', `蓝牙升级前安全停机失败: ${error.message}`);
      }
    });
    this.otaRun = (async () => {
      await waitForPreparation(safeStop, preparation.signal);
      preparation.signal.throwIfAborted();
      const client = new BleOtaClient({
        ...options, controlCharacteristic: this.otaControlCharacteristic,
        dataCharacteristic: this.otaDataCharacteristic, isConnected,
      });
      this.activeOtaClient = client;
      const result = await client.run({ ...payload, onProgress });
      this.expectingOtaReboot = true;
      return result;
    })().finally(() => {
      this.otaActive = false;
      this.activeOtaClient = null;
      this.activeOtaRequestId = null;
      this.otaPreparationAbort = null;
      this.otaRun = null;
    });
    return this.otaRun;
  }

  async abortBleOta(requestId) {
    if (!this.otaActive || (requestId != null && requestId !== this.activeOtaRequestId)) {
      return { ok: true, aborted: false };
    }
    if (this.activeOtaClient) return { ok: true, ...await this.activeOtaClient.abort() };
    this.otaPreparationAbort.abort(bleOtaError('BLE_OTA_ABORTED', '蓝牙升级已取消'));
    return { ok: true, aborted: true };
  }

  async disconnect() {
    if (this.disconnectPromise) return this.disconnectPromise;
    this.disconnectPromise = this.performDisconnect();
    try {
      return await this.disconnectPromise;
    } finally {
      this.disconnectPromise = null;
    }
  }

  async performDisconnect() {
    try {
      if (this.otaActive) {
        const run = this.otaRun;
        await this.abortBleOta();
        await run?.catch(() => {});
      }
      if (this.connected && !this.expectingOtaReboot) {
        try {
          await this.writeChain.catch(() => {});
          await this.safeStopProperties(undefined, { bestEffort: true });
          await writeCharacteristic(this.modeCharacteristic, Uint8Array.of(0));
        } catch (_) {}
      }
      if (this.device.gatt.connected) this.device.gatt.disconnect();
    } finally {
      this.handleGattDisconnected();
    }
  }

  handleGattDisconnected() {
    if (!this.connected) return;
    if (this.activeOtaClient?.completed) this.expectingOtaReboot = true;
    this.activeOtaClient?.notifyDisconnected();
    this.connected = false;
    this.cleanupListeners();
    this.onEvent('disconnected', { id: this.id, ...(this.expectingOtaReboot ? { expectedReboot: true } : {}) });
  }

  cleanupListeners() {
    this.device.removeEventListener('gattserverdisconnected', this.onGattDisconnected);
    for (const { characteristic, listener } of this.notificationListeners) {
      characteristic.removeEventListener('characteristicvaluechanged', listener);
    }
    this.notificationListeners = [];
  }
}

module.exports = {
  BleDeviceClient,
  SAFE_DISCONNECT_PROPERTIES,
};
