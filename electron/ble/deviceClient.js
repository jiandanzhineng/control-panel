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
  SK02: { open: 1 },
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
  RT01: { motor: 0, target_pressure: 0, deflate: 0 },
  HX01: { report_delay_ms: 200 },
});

const DEFAULT_WRITE_TIMEOUT_MS = 5000;
const DEFAULT_QUEUE_TIMEOUT_MS = 15000;
const DEFAULT_SAFE_STOP_TIMEOUT_MS = 4000;
const DEFAULT_DISCONNECT_TIMEOUT_MS = 2500;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_CONNECT_ROLLBACK_TIMEOUT_MS = 2000;
const DEFAULT_OTA_REBOOT_TIMEOUT_MS = 30000;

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

async function runBoundedOperation(operation, { timeoutMs, signal, createTimeoutError, onAbandoned } = {}) {
  signal?.throwIfAborted();
  let settled = false;
  let timer = null;
  let onAbort = null;
  let opPromise;
  try {
    opPromise = Promise.resolve(operation());
  } catch (error) {
    opPromise = Promise.reject(error);
  }
  opPromise.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  try {
    const racers = [opPromise];
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      racers.push(new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (!settled) {
            onAbandoned?.('timeout');
            reject(createTimeoutError());
          }
        }, timeoutMs);
        timer.unref?.();
      }));
    }
    if (signal) {
      racers.push(new Promise((_, reject) => {
        onAbort = () => {
          if (!settled) {
            onAbandoned?.('abort');
            reject(signal.reason);
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

class BleDeviceClient {
  constructor(device, {
    onEvent = () => {},
    modeSwitchDelayMs = 200,
    writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS,
    queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS,
    safeStopTimeoutMs = DEFAULT_SAFE_STOP_TIMEOUT_MS,
    disconnectTimeoutMs = DEFAULT_DISCONNECT_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    connectRollbackTimeoutMs = DEFAULT_CONNECT_ROLLBACK_TIMEOUT_MS,
    otaRebootTimeoutMs = DEFAULT_OTA_REBOOT_TIMEOUT_MS,
    sessionId = null,
  } = {}) {
    if (!device?.gatt) throw new TypeError('Bluetooth device requires GATT');
    this.device = device;
    this.id = `ble:${device.id}`;
    this.browserDeviceId = device.id;
    this.sessionId = sessionId;
    this.firmwareVersion = null;
    this.legacyIdentity = true;
    this.onEvent = onEvent;
    this.modeSwitchDelayMs = modeSwitchDelayMs;
    this.writeTimeoutMs = writeTimeoutMs;
    this.queueTimeoutMs = queueTimeoutMs;
    this.safeStopTimeoutMs = safeStopTimeoutMs;
    this.disconnectTimeoutMs = disconnectTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.connectRollbackTimeoutMs = connectRollbackTimeoutMs;
    this.otaRebootTimeoutMs = otaRebootTimeoutMs;
    this.type = '';
    this.connected = false;
    this.circuitBreakerTripped = false;
    this.disconnectedEmitted = false;
    this.connectionGeneration = 0;
    this.pendingDisconnectOtaFailure = null;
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
    this.otaRebootTimer = null;
    this.properties = new Map();
    this.reportedValues = {};
    this.notificationListeners = [];
    this.writeChain = Promise.resolve();
    this.pendingWrites = 0;
    this.disconnectPromise = null;
    this.onGattDisconnected = () => {
      if (this.device.gatt.connected) return;
      this.handleGattDisconnected({ forceEmit: true });
    };
  }

  clearOtaRebootTimer() {
    if (this.otaRebootTimer) {
      clearTimeout(this.otaRebootTimer);
      this.otaRebootTimer = null;
    }
  }

  setExpectingOtaReboot(enabled) {
    this.clearOtaRebootTimer();
    this.expectingOtaReboot = Boolean(enabled);
    if (!this.expectingOtaReboot || !this.connected) return;
    if (Number.isFinite(this.otaRebootTimeoutMs) && this.otaRebootTimeoutMs > 0) {
      const generation = this.connectionGeneration;
      this.otaRebootTimer = setTimeout(() => {
        this.otaRebootTimer = null;
        if (generation !== this.connectionGeneration) return;
        this.expectingOtaReboot = false;
      }, this.otaRebootTimeoutMs);
      this.otaRebootTimer.unref?.();
    }
  }

  tripGattCircuitBreaker(expectedGeneration, { forcedReason = null, otaFailure = null } = {}) {
    if (expectedGeneration != null && expectedGeneration !== this.connectionGeneration) return;
    if (this.activeOtaClient && !this.activeOtaClient.completed && !this.activeOtaClient.failure) {
      this.activeOtaClient.failOnForcedDisconnect?.(
        forcedReason || bleOtaError('BLE_OTA_DISCONNECTED', '蓝牙连接被强制断开'),
      );
    }
    this.circuitBreakerTripped = true;
    this.connectionGeneration += 1;
    this.writeChain = Promise.resolve();
    this.pendingWrites = 0;
    this.clearOtaRebootTimer();
    this.expectingOtaReboot = false;
    if (otaFailure) this.pendingDisconnectOtaFailure = otaFailure;
    if (this.device.gatt.connected) {
      try { this.device.gatt.disconnect(); } catch (_) {}
    }
    if (!this.device.gatt.connected) {
      this.handleGattDisconnected({ otaFailure });
    } else {
      this.connected = false;
      this.pendingDisconnectOtaFailure = null;
    }
  }

  runConnectStep(operation, deadline, stepName, onAbandoned) {
    if (!deadline) return Promise.resolve().then(operation);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(
        bleOtaError('BLE_CONNECT_TIMEOUT', `BLE connect timed out during ${stepName}: ${this.id}`),
      );
    }
    return runBoundedOperation(operation, {
      timeoutMs: remaining,
      createTimeoutError: () => bleOtaError('BLE_CONNECT_TIMEOUT', `BLE connect timed out during ${stepName}: ${this.id}`),
      onAbandoned,
    });
  }

  async connect() {
    let modeEnabled = false;
    let connectAbandoned = false;
    this.reportedValues = {};
    this.clearOtaRebootTimer();
    this.expectingOtaReboot = false;
    this.circuitBreakerTripped = false;
    this.disconnectedEmitted = false;
    this.pendingDisconnectOtaFailure = null;
    this.writeChain = Promise.resolve();
    this.pendingWrites = 0;
    this.connectionGeneration += 1;
    const deadline = Date.now() + this.connectTimeoutMs;
    try {
      const server = await this.runConnectStep(() => {
        const p = Promise.resolve().then(() => this.device.gatt.connect());
        p.then((resolvedServer) => {
          if (connectAbandoned && (resolvedServer?.connected ?? this.device.gatt.connected)) {
            try { (resolvedServer?.disconnect ? resolvedServer : this.device.gatt).disconnect(); } catch (_) {}
          }
        }, () => {});
        return p;
      }, deadline, 'gatt-connect', () => { connectAbandoned = true; });
      const service = await this.runConnectStep(() => server.getPrimaryService(BLE_UUIDS.service), deadline, 'primary-service');
      const characteristics = await this.runConnectStep(() => service.getCharacteristics(), deadline, 'get-characteristics');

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
          bytesFromDataView(await this.runConnectStep(() => identityCharacteristic.readValue(), deadline, 'read-identity')),
        );
        this.id = identity.deviceId;
        this.firmwareVersion = identity.firmwareVersion;
        this.legacyIdentity = false;
      }

      await this.runConnectStep(() => writeCharacteristic(this.modeCharacteristic, Uint8Array.of(1)), deadline, 'enable-ble-mode');
      modeEnabled = true;
      if (this.modeSwitchDelayMs > 0) {
        await this.runConnectStep(() => new Promise((resolve) => setTimeout(resolve, this.modeSwitchDelayMs)), deadline, 'mode-switch-delay');
      }

      await this.discoverProperties(characteristics, deadline);
      const deviceType = this.properties.get('device_type');
      if (!deviceType?.characteristic.properties.read) {
        throw new Error('Readable device_type property not found');
      }
      this.type = decodePropertyValue(
        'device_type',
        bytesFromDataView(await this.runConnectStep(() => deviceType.characteristic.readValue(), deadline, 'read-device-type')),
      );
      if (!this.type) throw new Error('device_type is empty');

      await this.subscribeMessageChannel(deadline);
      const data = await this.readInitialValues(deadline);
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
      connectAbandoned = true;
      if (modeEnabled && this.modeCharacteristic) {
        try {
          await runBoundedOperation(
            () => writeCharacteristic(this.modeCharacteristic, Uint8Array.of(0)),
            {
              timeoutMs: this.connectRollbackTimeoutMs,
              createTimeoutError: () => bleOtaError('BLE_CONNECT_TIMEOUT', 'BLE mode rollback timed out'),
            },
          );
        } catch (_) {}
      }
      if (this.device.gatt.connected) {
        try { this.device.gatt.disconnect(); } catch (_) {}
      }
      this.connected = false;
      this.cleanupListeners();
      throw error;
    }
  }

  async discoverProperties(characteristics, deadline = null) {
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
        descriptors = await this.runConnectStep(() => characteristic.getDescriptors(BLE_UUIDS.userDescription), deadline, 'get-descriptors');
      } catch (error) {
        if (error?.code === 'BLE_CONNECT_TIMEOUT') throw error;
        try {
          descriptors = await this.runConnectStep(() => characteristic.getDescriptors(), deadline, 'get-descriptors-all');
        } catch (fallbackError) {
          if (fallbackError?.code === 'BLE_CONNECT_TIMEOUT') throw fallbackError;
        }
      }
      const descriptor = descriptors.find((item) => sameUuid(item.uuid, BLE_UUIDS.userDescription));
      if (!descriptor) continue;
      const descriptorValue = await this.runConnectStep(() => descriptor.readValue(), deadline, 'read-descriptor');
      const name = new TextDecoder().decode(bytesFromDataView(descriptorValue)).trim();
      if (!name) continue;

      this.properties.set(name, { name, characteristic });
      // Firmware emits per-property notifications in BLE mode rather than an
      // aggregate report, so every readable/notifiable property participates
      // in the client-side report snapshot.
      if (characteristic.properties.notify) {
        await this.subscribeProperty(name, characteristic, deadline);
      }
    }
  }

  async subscribeProperty(name, characteristic, deadline = null) {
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
      await this.runConnectStep(() => characteristic.startNotifications(), deadline, `subscribe-${name}`);
      this.notificationListeners.push({ characteristic, listener });
    } catch (error) {
      characteristic.removeEventListener('characteristicvaluechanged', listener);
      if (error?.code === 'BLE_CONNECT_TIMEOUT') throw error;
      this.onEvent('error', { id: this.id, operation: 'subscribe-property', property: name, error: error.message });
    }
  }

  async subscribeMessageChannel(deadline = null) {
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
      await this.runConnectStep(() => characteristic.startNotifications(), deadline, 'subscribe-message');
      this.notificationListeners.push({ characteristic, listener });
    } catch (error) {
      characteristic.removeEventListener('characteristicvaluechanged', listener);
      if (error?.code === 'BLE_CONNECT_TIMEOUT') throw error;
      this.onEvent('error', { id: this.id, operation: 'subscribe-message', error: error.message });
    }
  }

  async readInitialValues(deadline = null) {
    const data = {};
    for (const [name, entry] of this.properties) {
      if (!entry?.characteristic.properties.read) continue;
      try {
        const rawValue = await this.runConnectStep(() => entry.characteristic.readValue(), deadline, `initial-read-${name}`);
        data[name] = decodePropertyValue(name, bytesFromDataView(rawValue));
      } catch (error) {
        if (error?.code === 'BLE_CONNECT_TIMEOUT') throw error;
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

  enqueueWrite(operation, {
    timeoutMs = this.writeTimeoutMs,
    queueTimeoutMs = this.queueTimeoutMs,
    signal,
    manageOperationTimeout = true,
    onQueued,
    onStart,
  } = {}) {
    const generation = this.connectionGeneration;
    const prev = this.writeChain;
    const hadPending = this.pendingWrites > 0;
    this.pendingWrites += 1;
    let cancelled = false;
    if (hadPending && typeof onQueued === 'function') {
      try { onQueued(); } catch (_) {}
    }

    const waitForTurn = hadPending
      ? runBoundedOperation(() => prev.catch(() => {}), {
        timeoutMs: queueTimeoutMs,
        signal,
        createTimeoutError: () => bleOtaError('BLE_GATT_QUEUE_TIMEOUT', `BLE GATT write queue timed out: ${this.id}`),
        onAbandoned: () => {
          cancelled = true;
        },
      })
      : Promise.resolve();

    const execution = waitForTurn.then(() => {
      if (cancelled) {
        throw signal?.aborted
          ? signal.reason
          : bleOtaError('BLE_GATT_QUEUE_TIMEOUT', `BLE GATT write queue timed out: ${this.id}`);
      }
      if (generation !== this.connectionGeneration || !this.connected) {
        throw bleOtaError('BLE_DEVICE_NOT_CONNECTED', `BLE device is not connected: ${this.id}`);
      }
      signal?.throwIfAborted();
      if (typeof onStart === 'function') {
        try { onStart(); } catch (_) {}
      }
      if (!manageOperationTimeout) {
        return operation(generation);
      }
      return runBoundedOperation(() => operation(generation), {
        timeoutMs,
        signal,
        createTimeoutError: () => bleOtaError('BLE_GATT_WRITE_TIMEOUT', `BLE GATT write timed out: ${this.id}`),
        onAbandoned: () => {
          this.tripGattCircuitBreaker(generation);
        },
      });
    }).finally(() => {
      if (generation === this.connectionGeneration && this.pendingWrites > 0) {
        this.pendingWrites -= 1;
      }
    });

    const chainTail = prev.catch(() => {}).then(() => execution.catch(() => {}));
    chainTail.catch(() => {});
    if (generation === this.connectionGeneration) {
      this.writeChain = chainTail;
    }
    return execution;
  }

  async send(message, {
    timeoutMs = this.writeTimeoutMs,
    queueTimeoutMs = this.queueTimeoutMs,
    onQueued,
    onStart,
  } = {}) {
    if (this.otaActive || this.expectingOtaReboot) {
      throw bleOtaError('BLE_OTA_IN_PROGRESS', '蓝牙升级正在进行或设备即将重启');
    }
    if (!this.connected || this.disconnectPromise) throw new Error(`BLE device is not connected: ${this.id}`);
    if (message?.method === 'update') {
      const updates = Object.entries(message).filter(([key]) => key !== 'method');
      return this.enqueueWrite(async (generation) => {
        for (const [name, value] of updates) {
          if (generation !== this.connectionGeneration || !this.connected) {
            throw bleOtaError('BLE_DEVICE_NOT_CONNECTED', `BLE device is not connected: ${this.id}`);
          }
          const entry = this.properties.get(name);
          if (!entry) throw new Error(`BLE property not found: ${name}`);
          if (!(entry.characteristic.properties.write || entry.characteristic.properties.writeWithoutResponse)) {
            throw new Error(`BLE property is not writable: ${name}`);
          }
          await runBoundedOperation(
            () => writeCharacteristic(entry.characteristic, encodePropertyValue(name, value)),
            {
              timeoutMs,
              createTimeoutError: () => bleOtaError('BLE_GATT_WRITE_TIMEOUT', `BLE GATT write timed out: ${name}`),
              onAbandoned: () => {
                this.tripGattCircuitBreaker(generation);
              },
            },
          );
        }
      }, { timeoutMs, queueTimeoutMs, manageOperationTimeout: false, onQueued, onStart });
    }

    return this.enqueueWrite(() => writeCharacteristic(
      this.commandCharacteristic,
      encodeMessage(message),
    ), { timeoutMs, queueTimeoutMs, onQueued, onStart });
  }

  async safeStopProperties(overrides, {
    signal, bestEffort = false, timeoutMs = this.safeStopTimeoutMs, deadlineAt = null,
  } = {}) {
    // Safety defaults take precedence over options supplied with a job.
    const safe = { ...overrides, ...SAFE_DISCONNECT_PROPERTIES[this.type] };
    const entries = Object.entries(safe);
    const generation = this.connectionGeneration;
    let confirmed = true;
    let timedOut = false;
    const failedProperties = [];
    const appendRemainingFailed = (startIndex) => {
      for (let idx = startIndex; idx < entries.length; idx += 1) {
        const propName = entries[idx][0];
        if (!failedProperties.includes(propName)) failedProperties.push(propName);
      }
    };

    for (let index = 0; index < entries.length; index += 1) {
      const [name, value] = entries[index];
      if (signal?.aborted) {
        confirmed = false;
        timedOut = true;
        appendRemainingFailed(index);
        if (bestEffort) {
          this.tripGattCircuitBreaker(generation);
          return { confirmed: false, timedOut: true, failedProperties };
        }
        signal.throwIfAborted();
      }
      if (generation !== this.connectionGeneration) {
        confirmed = false;
        appendRemainingFailed(index);
        if (bestEffort) return { confirmed: false, timedOut, failedProperties };
        throw bleOtaError('BLE_DEVICE_NOT_CONNECTED', `BLE device is not connected: ${this.id}`);
      }
      const characteristic = this.properties.get(name)?.characteristic;
      if (!characteristic) {
        confirmed = false;
        failedProperties.push(name);
        if (bestEffort) continue;
        throw bleOtaError('BLE_SAFE_STOP_PROPERTY_MISSING', `Required BLE safe-stop property not found: ${name}`);
      }
      if (!(characteristic.properties.write || characteristic.properties.writeWithoutResponse)) {
        confirmed = false;
        failedProperties.push(name);
        if (bestEffort) continue;
        throw bleOtaError('BLE_SAFE_STOP_PROPERTY_NOT_WRITABLE', `BLE safe-stop property is not writable: ${name}`);
      }
      const stepTimeoutMs = Number.isFinite(deadlineAt) ? Math.min(timeoutMs, deadlineAt - Date.now()) : timeoutMs;
      if (Number.isFinite(deadlineAt) && stepTimeoutMs <= 0) {
        timedOut = true;
        confirmed = false;
        appendRemainingFailed(index);
        this.tripGattCircuitBreaker(generation);
        if (bestEffort) return { confirmed: false, timedOut: true, failedProperties };
        throw bleOtaError('BLE_GATT_WRITE_TIMEOUT', `BLE safe-stop write timed out: ${name}`);
      }
      try {
        if (!bestEffort && !characteristic.properties.write) {
          throw new Error(`BLE property does not support acknowledged writes: ${name}`);
        }
        await runBoundedOperation(
          () => writeCharacteristic(characteristic, encodePropertyValue(name, value)),
          {
            timeoutMs: stepTimeoutMs,
            signal,
            createTimeoutError: () => bleOtaError('BLE_GATT_WRITE_TIMEOUT', `BLE safe-stop write timed out: ${name}`),
            onAbandoned: (reason) => {
              if (reason === 'timeout' || reason === 'abort') timedOut = true;
              confirmed = false;
              this.tripGattCircuitBreaker(generation);
            },
          },
        );
        if (bestEffort && !characteristic.properties.write) {
          confirmed = false;
          failedProperties.push(name);
        }
      } catch (error) {
        confirmed = false;
        if (!failedProperties.includes(name)) failedProperties.push(name);
        if (error?.code === 'BLE_GATT_WRITE_TIMEOUT' || error?.code === 'BLE_DISCONNECT_TIMEOUT') timedOut = true;
        if (!bestEffort) throw error;
        if (timedOut || generation !== this.connectionGeneration || signal?.aborted) {
          appendRemainingFailed(index + 1);
          return { confirmed: false, timedOut, failedProperties };
        }
      }
    }
    return { confirmed: confirmed && !timedOut, timedOut, failedProperties };
  }

  async runBleOta(payload, { requestId, onProgress, ...options } = {}) {
    const runGeneration = this.connectionGeneration;
    const isConnected = () => this.connected && this.device.gatt.connected && this.connectionGeneration === runGeneration;
    if (!isConnected() || this.disconnectPromise) {
      throw bleOtaError('BLE_DEVICE_NOT_CONNECTED', '蓝牙设备未连接');
    }
    if (!this.otaSupported) throw bleOtaError('BLE_OTA_NOT_SUPPORTED', '当前设备固件不支持蓝牙升级');
    if (this.otaActive || this.expectingOtaReboot) {
      throw bleOtaError('BLE_OTA_IN_PROGRESS', '蓝牙升级正在进行或设备即将重启');
    }

    // Reserve before yielding so no new command can overtake the queued writes.
    this.otaActive = true;
    this.clearOtaRebootTimer();
    this.expectingOtaReboot = false;
    this.activeOtaRequestId = requestId;
    const preparation = new AbortController();
    this.otaPreparationAbort = preparation;
    const safeStop = this.enqueueWrite(async (generation) => {
      preparation.signal.throwIfAborted();
      if (generation !== runGeneration || !isConnected()) {
        throw bleOtaError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接');
      }
      try {
        await this.safeStopProperties(payload?.safeStopProperties, {
          signal: preparation.signal,
          timeoutMs: this.safeStopTimeoutMs,
        });
      } catch (error) {
        preparation.signal.throwIfAborted();
        if (!isConnected()) throw bleOtaError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接');
        throw bleOtaError('BLE_OTA_SAFE_STOP_FAILED', `蓝牙升级前安全停机失败: ${error.message}`);
      }
    }, {
      signal: preparation.signal,
      queueTimeoutMs: this.queueTimeoutMs,
      manageOperationTimeout: false,
    });
    // Attach a rejection handler synchronously so cancelling while prevChain is pending
    // can never emit an UnhandledPromiseRejection.
    safeStop.catch(() => {});

    let client = null;
    let enteredExpectedReboot = false;
    let settledFailure = null;
    this.otaRun = (async () => {
      try {
        await runBoundedOperation(() => safeStop, { signal: preparation.signal });
      } catch (error) {
        if (error?.code === 'BLE_GATT_QUEUE_TIMEOUT') {
          const queueErr = bleOtaError('BLE_OTA_SAFE_STOP_FAILED', '等待蓝牙写队列排空超时，已断开旧连接');
          settledFailure = queueErr;
          this.tripGattCircuitBreaker(runGeneration, {
            otaFailure: requestId != null
              ? { requestId, code: queueErr.code, error: queueErr.message }
              : null,
          });
          throw queueErr;
        }
        settledFailure = error;
        throw error;
      }
      preparation.signal.throwIfAborted();
      if (!isConnected()) {
        const discErr = bleOtaError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接');
        settledFailure = discErr;
        throw discErr;
      }
      client = new BleOtaClient({
        ...options,
        controlCharacteristic: this.otaControlCharacteristic,
        dataCharacteristic: this.otaDataCharacteristic,
        isConnected,
      });
      this.activeOtaClient = client;
      try {
        const result = await client.run({ ...payload, onProgress });
        if (this.connected && this.connectionGeneration === runGeneration && (result?.committed || result?.awaitingReboot)) {
          this.setExpectingOtaReboot(true);
          enteredExpectedReboot = true;
        }
        return result;
      } catch (error) {
        settledFailure = error;
        throw error;
      }
    })().finally(() => {
      const wedged = Boolean(client?.gattWedged);
      const hadFailure = Boolean(client?.failure || settledFailure);
      const failureForEvent = settledFailure || client?.failure || null;
      this.otaActive = false;
      this.activeOtaClient = null;
      this.activeOtaRequestId = null;
      this.otaPreparationAbort = null;
      this.otaRun = null;
      if (hadFailure && !enteredExpectedReboot) this.expectingOtaReboot = false;
      if (wedged && !enteredExpectedReboot && !this.expectingOtaReboot
          && this.connected && this.connectionGeneration === runGeneration) {
        this.tripGattCircuitBreaker(runGeneration, {
          otaFailure: requestId != null && failureForEvent
            ? {
              requestId,
              code: failureForEvent.code || 'BLE_OTA_FAILED',
              error: failureForEvent.message || String(failureForEvent),
            }
            : null,
        });
      }
    });
    return this.otaRun;
  }

  async abortBleOta(requestId) {
    if (!this.otaActive || (requestId != null && requestId !== this.activeOtaRequestId)) {
      return { ok: true, aborted: false };
    }
    if (this.activeOtaClient) {
      const client = this.activeOtaClient;
      const res = await client.abort();
      if ((res?.aborted || res?.code === 'BLE_OTA_ABORT_UNCONFIRMED') && client.gattWedged && this.connected) {
        this.tripGattCircuitBreaker(this.connectionGeneration);
      }
      return { ok: true, ...res };
    }
    this.otaPreparationAbort.abort(bleOtaError('BLE_OTA_ABORTED', '蓝牙升级已取消'));
    return { ok: true, aborted: true };
  }

  async disconnect(options = {}) {
    if (!this.disconnectPromise) {
      this.disconnectPromise = this.performDisconnect(options).finally(() => {
        this.disconnectPromise = null;
      });
    }
    return this.disconnectPromise;
  }

  async performDisconnect({ totalTimeoutMs, deadlineAt } = {}) {
    const generation = this.connectionGeneration;
    if (!this.connected && !this.otaActive) {
      if (this.device.gatt.connected) {
        try { this.device.gatt.disconnect(); } catch (_) {}
      }
      const linkClosed = !this.device.gatt.connected;
      if (linkClosed) this.handleGattDisconnected({ forceEmit: true });
      const safeStopConfirmed = !this.circuitBreakerTripped;
      return {
        ok: safeStopConfirmed && linkClosed,
        alreadyDisconnected: linkClosed,
        safeStopConfirmed,
        linkClosed,
        ...(this.circuitBreakerTripped ? { forcedDisconnect: true } : {}),
      };
    }

    const startedAt = Date.now();
    const deadline = Number.isFinite(deadlineAt)
      ? deadlineAt
      : (Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0 ? startedAt + totalTimeoutMs : null);
    const totalBudgetWindow = deadline == null ? null : Math.max(1, deadline - startedAt);
    const remainingBudget = (fallbackMs) => (
      deadline == null ? fallbackMs : Math.max(0, Math.min(fallbackMs, deadline - Date.now()))
    );
    const requiredSafeStopKeys = Object.keys(SAFE_DISCONNECT_PROPERTIES[this.type] || {});

    let queueTimedOut = false;
    let safeStopTimedOut = false;
    let safeStopConfirmed = false;
    let failedSafeStopProperties = [];
    let modeCloseTimedOut = false;
    let forcedDisconnect = false;
    let linkClosed = false;

    try {
      if (this.otaActive) {
        const run = this.otaRun;
        const abortBudget = remainingBudget(this.disconnectTimeoutMs);
        const abortResult = abortBudget > 0
          ? await runBoundedOperation(() => this.abortBleOta(), {
            timeoutMs: abortBudget,
            createTimeoutError: () => bleOtaError('BLE_DISCONNECT_TIMEOUT', 'BLE OTA abort timed out during disconnect'),
            onAbandoned: () => {
              forcedDisconnect = true;
              this.tripGattCircuitBreaker(generation, {
                forcedReason: bleOtaError('BLE_DISCONNECT_TIMEOUT', 'BLE OTA abort timed out during disconnect'),
              });
            },
          }).catch(() => null)
          : null;
        if (run && generation === this.connectionGeneration) {
          const baseWaitMs = abortResult?.code === 'BLE_OTA_CANNOT_ABORT_FINISHING'
            ? Math.max(this.disconnectTimeoutMs, 15000)
            : this.disconnectTimeoutMs;
          const waitMs = remainingBudget(baseWaitMs);
          if (waitMs > 0) {
            await runBoundedOperation(() => run.catch(() => {}), {
              timeoutMs: waitMs,
              createTimeoutError: () => bleOtaError('BLE_DISCONNECT_TIMEOUT', 'BLE OTA finish timed out during disconnect'),
              onAbandoned: () => {
                forcedDisconnect = true;
                this.tripGattCircuitBreaker(generation, {
                  forcedReason: bleOtaError('BLE_OTA_FINISH_TIMEOUT', '断开连接时等待固件提交超时'),
                });
              },
            }).catch(() => {});
          } else {
            forcedDisconnect = true;
            this.tripGattCircuitBreaker(generation, {
              forcedReason: bleOtaError('BLE_OTA_FINISH_TIMEOUT', '断开连接时等待固件提交超时'),
            });
          }
        }
      }

      if (this.expectingOtaReboot) {
        safeStopConfirmed = true;
      } else if (this.connected && generation === this.connectionGeneration) {
        if (this.pendingWrites > 0) {
          const drainBudget = totalBudgetWindow != null
            ? Math.min(remainingBudget(this.disconnectTimeoutMs), Math.max(1, Math.floor(totalBudgetWindow * 0.3)))
            : this.disconnectTimeoutMs;
          if (drainBudget > 0) {
            await runBoundedOperation(() => this.writeChain.catch(() => {}), {
              timeoutMs: drainBudget,
              createTimeoutError: () => bleOtaError('BLE_DISCONNECT_TIMEOUT', 'BLE write queue drain timed out'),
              onAbandoned: () => {
                queueTimedOut = true;
                forcedDisconnect = true;
                this.tripGattCircuitBreaker(generation);
              },
            }).catch(() => {});
          } else {
            queueTimedOut = true;
            forcedDisconnect = true;
            this.tripGattCircuitBreaker(generation);
          }
        }

        if (this.connected && generation === this.connectionGeneration) {
          const safeStopBudget = totalBudgetWindow != null
            ? Math.min(remainingBudget(this.safeStopTimeoutMs), Math.max(1, Math.floor(totalBudgetWindow * 0.5)))
            : Math.min(this.safeStopTimeoutMs, this.disconnectTimeoutMs);
          if (safeStopBudget > 0) {
            const safeStop = await this.safeStopProperties(undefined, {
              bestEffort: true,
              timeoutMs: safeStopBudget,
              deadlineAt: deadline != null ? Date.now() + safeStopBudget : null,
            });
            safeStopConfirmed = safeStop.confirmed;
            safeStopTimedOut = safeStop.timedOut;
            failedSafeStopProperties = safeStop.failedProperties || [];
            if (safeStopTimedOut) forcedDisconnect = true;
          } else {
            safeStopTimedOut = true;
            failedSafeStopProperties = [...requiredSafeStopKeys];
            forcedDisconnect = true;
            this.tripGattCircuitBreaker(generation);
          }
        } else if (requiredSafeStopKeys.length) {
          failedSafeStopProperties = [...requiredSafeStopKeys];
        }

        if (this.connected && generation === this.connectionGeneration && this.modeCharacteristic) {
          const modeBudget = remainingBudget(this.disconnectTimeoutMs);
          if (modeBudget > 0) {
            try {
              await runBoundedOperation(
                () => writeCharacteristic(this.modeCharacteristic, Uint8Array.of(0)),
                {
                  timeoutMs: modeBudget,
                  createTimeoutError: () => bleOtaError('BLE_DISCONNECT_TIMEOUT', 'BLE mode close timed out'),
                  onAbandoned: () => {
                    modeCloseTimedOut = true;
                    forcedDisconnect = true;
                    this.tripGattCircuitBreaker(generation);
                  },
                },
              );
            } catch (_) {
              modeCloseTimedOut = true;
            }
          } else {
            modeCloseTimedOut = true;
            forcedDisconnect = true;
            this.tripGattCircuitBreaker(generation);
          }
        }
      } else if (requiredSafeStopKeys.length) {
        failedSafeStopProperties = [...requiredSafeStopKeys];
      }

      if (this.device.gatt.connected) {
        try { this.device.gatt.disconnect(); } catch (_) {}
      }
    } finally {
      linkClosed = !this.device.gatt.connected;
      if (linkClosed) {
        this.handleGattDisconnected({ forceEmit: true });
      } else {
        this.connected = false;
        this.connectionGeneration += 1;
        this.writeChain = Promise.resolve();
        this.pendingWrites = 0;
      }
    }

    return {
      ok: safeStopConfirmed && linkClosed && !queueTimedOut && !safeStopTimedOut && !modeCloseTimedOut,
      safeStopConfirmed,
      safeStopTimedOut,
      modeCloseTimedOut,
      queueTimedOut,
      forcedDisconnect,
      linkClosed,
      ...(failedSafeStopProperties.length ? { failedSafeStopProperties } : {}),
    };
  }

  handleGattDisconnected({ otaFailure = null, forceEmit = false } = {}) {
    this.clearOtaRebootTimer();
    if (!this.connected && !(forceEmit && !this.disconnectedEmitted)) return;
    const otaClient = this.activeOtaClient;
    const activeOtaFailure = otaClient?.failure && this.activeOtaRequestId != null
      ? {
        requestId: this.activeOtaRequestId,
        code: otaClient.failure.code || 'BLE_OTA_FAILED',
        error: otaClient.failure.message || String(otaClient.failure),
      }
      : null;
    const effectiveOtaFailure = otaFailure || this.pendingDisconnectOtaFailure || activeOtaFailure || null;
    this.pendingDisconnectOtaFailure = null;
    otaClient?.notifyDisconnected();
    if (otaClient) {
      if (otaClient.failure) {
        this.expectingOtaReboot = false;
      } else if (otaClient.completed || (otaClient.finishDispatched && otaClient.awaitingReboot)) {
        this.expectingOtaReboot = true;
      } else {
        this.expectingOtaReboot = false;
      }
    }
    this.connected = false;
    this.disconnectedEmitted = true;
    this.connectionGeneration += 1;
    this.writeChain = Promise.resolve();
    this.pendingWrites = 0;
    this.cleanupListeners();
    this.onEvent('disconnected', {
      id: this.id,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.expectingOtaReboot ? { expectedReboot: true } : {}),
      ...(effectiveOtaFailure ? { otaFailure: effectiveOtaFailure } : {}),
    });
  }

  cleanupListeners() {
    this.device.removeEventListener?.('gattserverdisconnected', this.onGattDisconnected);
    for (const { characteristic, listener } of this.notificationListeners) {
      characteristic.removeEventListener?.('characteristicvaluechanged', listener);
    }
    this.notificationListeners = [];
  }
}

module.exports = {
  BleDeviceClient,
  SAFE_DISCONNECT_PROPERTIES,
};
