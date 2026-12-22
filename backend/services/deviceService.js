// 后端设备存储与状态管理（去除 Pinia，保留原功能）
const {
  deviceTypeMap,
  getDeviceTypeName,
  hasOperations,
  getDeviceTypeConfig
} = require('../config/deviceTypes');
const deviceRegistry = require('../devices/registry');
const fileStorage = require('../utils/fileStorage');
const logger = require('./logService');
const mqttClient = require('./mqttClientService');
const deviceConnections = require('./deviceConnectionService');
const nicknameService = require('./nicknameService');
const firmwareOtaService = require('./firmwareOtaService');
const eventBus = require('./eventBus');

const SAVE_DELAY_MS = 1000;
// device.data 保留跨连接的历史值；游戏基线只能使用本次连接实际收到的字段。
const reportedKeys = new WeakMap();
// Device data is merged across links. Console writes must only rely on
// telemetry actually received on the current control epoch.
const controlReports = new WeakMap();
function getControlConnection(deviceId) {
  const active = deviceConnections.getControlConnection(deviceId);
  if (!active) return null;
  return {
    type: active.type,
    connectionSeq: active.connectionSeq,
    linkConnectionSeq: active.linkConnectionSeq,
    sessionId: active.sessionId ?? null,
  };
}
function getConsoleProperties(deviceId) {
  const device = getDeviceById(deviceId);
  const report = controlReports.get(device);
  const active = deviceConnections.getControlConnection(deviceId);
  return active && report?.epoch === active.connectionSeq ? { ...report.data } : {};
}
function getReportedProperties(deviceId) {
  const device = getDeviceById(deviceId);
  if (!device?.connected) return {};
  const keys = reportedKeys.get(device);
  return keys ? Object.fromEntries(Array.from(keys, (key) => [key, device.data[key]])) : {};
}
let saveTimer = null;
let savePending = false;
let savePromise = null;

const state = {
  devices: [],
  selectedDeviceId: null,
  DEVICE_OFFLINE_TIMEOUT: 60000, // 60秒
  deviceTypeMap,
  offlineCheckInterval: null, // 离线检查定时器
  OFFLINE_CHECK_INTERVAL: 3000, // 3秒检查一次
  // 运行期数据变更回调（不持久化）
  dataChangeHandlers: [],
};

// ====== Getter 等价实现 ======
function getDeviceById(id) {
  return state.devices.find(device => device.id === id);
}

function connectedDevices() {
  return state.devices.filter(device => deviceConnections.getDeviceConnections(device.id).connections.length > 0);
}

function disconnectedDevices() {
  return state.devices.filter(device => deviceConnections.getDeviceConnections(device.id).connections.length === 0);
}

// ====== Actions 等价实现 ======
function initDeviceList() {
  const savedDevices = fileStorage.getItem('devices');
  if (savedDevices) {
    try {
      const parsed = JSON.parse(savedDevices);
      state.devices = Array.isArray(parsed) ? parsed.map((device) => ({
        id: device.id,
        name: device.name,
        type: device.type,
        connected: false,
        lastReport: device.lastReport || null,
        data: device.data || {},
      })) : [];
      // 检查已保存设备的离线状态
      checkDevicesOfflineStatus();
    } catch (error) {
      console.error('Failed to load devices from fileStorage:', error);
      state.devices = [];
    }
  }

  // 启动离线检查循环
  startOfflineCheck();
}

function addDevice(deviceData) {
  const newDevice = {
    id: deviceData.id,
    name: deviceData.name,
    type: deviceData.type,
    connected: false,
    lastReport: null,
    data: deviceData.data || {}
  };

  state.devices.push(newDevice);
  saveDevices();
  // 只进全局事件流，不走 deviceListChangeHandlers：added 是事件流新增语义，
  // 既有订阅方（投影/远程）只关心 connected/disconnected/removed，保持原行为。
  eventBus.publish('device.added', { deviceId: newDevice.id, device: toApiDevice(newDevice) });
}

async function disconnectDeviceConnections(deviceId, connectionType = null) {
  const connections = deviceConnections.listConnectionRecords(deviceId)
    .filter((connection) => connectionType == null || connection.type === connectionType);
  await Promise.allSettled(connections.map(async (connection) => {
    await connection.adapter.disconnect?.();
    deviceConnections.unregisterConnection(deviceId, connection.type, connection.adapter);
  }));
  const device = getDeviceById(deviceId);
  if (device && connections.length) {
    refreshDeviceRuntimeState(device);
    device.lastReport = Date.now();
    saveDevices();
    emitDeviceListChange('disconnected', deviceId);
  }
}

async function removeDevice(deviceId) {
  if (state.devices.some(device => device.id === deviceId)) {
    await disconnectDeviceConnections(deviceId);
    // 等待断开期间设备表可能被并发删除改动过（投影收尾会同时删多台）：
    // 必须在 await 之后重新定位，用旧下标 splice 会删错设备、漏删本该删的那台。
    const index = state.devices.findIndex(device => device.id === deviceId);
    if (index === -1) return;
    const removedSnapshot = toApiDevice(state.devices[index]);
    state.devices.splice(index, 1);
    saveDevices();

    if (state.selectedDeviceId === deviceId) {
      state.selectedDeviceId = null;
    }
    emitDeviceListChange('removed', deviceId, removedSnapshot);
  }
}

async function clearAllDevices() {
  await Promise.all(state.devices.map((device) => disconnectDeviceConnections(device.id)));
  deviceConnections.clear();
  state.devices = [];
  state.selectedDeviceId = null;
  saveDevices();
  emitDeviceListChange('cleared');
}

function updateDeviceData(deviceId, data, source) {
  const device = getDeviceById(deviceId);
  if (!device) return;

  const prevData = device.data || {};
  const changes = {};
  let changed = false;

  const incoming = data || {};
  let sourceMeta = null;
  if (source) {
    const sourceConn = deviceConnections.getConnectionRecord?.(deviceId, source) || null;
    sourceMeta = {
      connectionType: source,
      ...(sourceConn?.connectionSeq != null ? { connectionSeq: sourceConn.connectionSeq } : {}),
      ...(sourceConn?.sessionId != null ? { sessionId: sourceConn.sessionId } : {}),
    };
    const active = deviceConnections.getControlConnection(deviceId);
    if (active && active.type === source) {
      let report = controlReports.get(device);
      if (report?.epoch !== active.connectionSeq) {
        report = { epoch: active.connectionSeq, data: Object.create(null) };
        controlReports.set(device, report);
      }
      Object.assign(report.data, incoming);
    }
  }
  for (const [key, newVal] of Object.entries(incoming)) {
    const oldVal = prevData[key];
    if (!deepEqual(oldVal, newVal)) {
      changes[key] = { old: oldVal, new: newVal };
      changed = true;
    }
  }

  // 合并数据
  device.data = { ...prevData, ...incoming };
  device.lastReport = Date.now();
  refreshDeviceRuntimeState(device);
  if (device.connected) {
    const keys = reportedKeys.get(device) || new Set();
    for (const key of Object.keys(incoming)) keys.add(key);
    reportedKeys.set(device, keys);
  }
  scheduleSaveDevices();

  // 若有差异则触发回调
  if (changed && state.dataChangeHandlers.length) {
    try {
      emitDeviceDataChange(device, changes, prevData, device.data, sourceMeta);
    } catch (e) {
      logger.warn('Device', '触发数据变更回调失败');
    }
  }
}

function markDeviceOffline(deviceId) {
  const device = getDeviceById(deviceId);
  if (device && deviceConnections.hasConnection(deviceId, 'mqtt')) {
    deviceConnections.unregisterConnection(deviceId, 'mqtt');
    refreshDeviceRuntimeState(device);
    saveDevices();
    emitDeviceListChange('disconnected', deviceId);
    console.log(`设备 ${deviceId} 超过${state.DEVICE_OFFLINE_TIMEOUT/1000}秒未上报，已标记为离线`);
  }
}

function checkDevicesOfflineStatus() {
  const currentTime = Date.now();
  state.devices.forEach(device => {
    const mqtt = deviceConnections.listConnectionRecords(device.id)
      .find((connection) => connection.type === 'mqtt');
    if (mqtt && currentTime - mqtt.lastActivity > state.DEVICE_OFFLINE_TIMEOUT) {
      markDeviceOffline(device.id);
    }
  });
}

function startOfflineCheck() {
  if (state.offlineCheckInterval) {
    return; // 已经启动了
  }

  state.offlineCheckInterval = setInterval(() => {
    checkDevicesOfflineStatus();
  }, state.OFFLINE_CHECK_INTERVAL);

  console.log(`离线检查循环已启动，每${state.OFFLINE_CHECK_INTERVAL/1000}秒检查一次`);
}

function stopOfflineCheck() {
  if (state.offlineCheckInterval) {
    clearInterval(state.offlineCheckInterval);
    state.offlineCheckInterval = null;
    console.log('离线检查循环已停止');
  }
}

function selectDevice(deviceId) {
  state.selectedDeviceId = deviceId;
}

function saveDevices() {
  savePending = true;
  void flushDevices().catch(reportSaveError);
}

function reportSaveError(error) {
  console.error('Failed to save devices to fileStorage:', error);
  scheduleSaveDevices();
}

function scheduleSaveDevices() {
  savePending = true;
  if (saveTimer) return;
  // A fixed window also saves under continuous reporting; it is not a debounce.
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushDevices().catch(reportSaveError);
  }, SAVE_DELAY_MS);
  saveTimer.unref?.();
}

function flushDevices() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (savePromise) return savePromise;
  if (!savePending) return Promise.resolve();

  // Serialize snapshots so an older write cannot restore a deleted device.
  savePromise = (async () => {
    while (savePending) {
      const persisted = state.devices.map((device) => ({
        id: device.id,
        name: device.name,
        type: device.type,
        lastReport: device.lastReport || null,
        data: device.data || {},
      }));
      savePending = false;
      try {
        await fileStorage.setItemAsync('devices', JSON.stringify(persisted));
      } catch (error) {
        savePending = true;
        throw error;
      }
    }
  })().finally(() => {
    savePromise = null;
  });
  return savePromise;
}

async function cleanup() {
  stopOfflineCheck();
  deviceConnections.clear();
  try {
    await flushDevices();
  } catch (error) {
    console.error('Failed to save devices to fileStorage:', error);
    throw error;
  }
}

function refreshDeviceRuntimeState(device) {
  if (!device) return;
  const runtime = deviceConnections.getDeviceConnections(device.id);
  device.connected = runtime.connections.length > 0;
  if (!device.connected) reportedKeys.delete(device);
  // Compatibility for current BLE/front-end callers; new code uses
  // controlConnection and connections from toApiDevice().
  device.connectionType = runtime.controlConnection;
  device.controlConnection = runtime.controlConnection;
}

// ====== 数据变更回调机制 ======
function deepEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  const ta = typeof a;
  const tb = typeof b;
  if (ta !== 'object' || tb !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch (_) {
    return false;
  }
}

function onDeviceDataChange(handler) {
  if (typeof handler === 'function') {
    state.dataChangeHandlers.push(handler);
    logger.info('Device', '设备数据变更回调已注册');
  }
}

// 原始消息监听（供 Bridge 等订阅，覆盖真实 MQTT 与虚拟设备注入两条来源）
const rawMessageHandlers = [];
const deviceListChangeHandlers = [];

function onDeviceListChange(handler) {
  if (typeof handler !== 'function') return () => {};
  deviceListChangeHandlers.push(handler);
  return () => {
    const index = deviceListChangeHandlers.indexOf(handler);
    if (index >= 0) deviceListChangeHandlers.splice(index, 1);
  };
}

function emitDeviceListChange(reason, deviceId = null, deviceSnapshot = null) {
  for (const handler of deviceListChangeHandlers) {
    try { handler({ reason, deviceId }); } catch (_) {}
  }
  // 全局事件流：只把增删/上下线映射为对外事件（type-changed 等内部变更不单列）
  if (!deviceId) return;
  const typeByReason = {
    removed: 'device.removed',
    connected: 'device.connected',
    disconnected: 'device.disconnected',
  };
  const type = typeByReason[reason];
  if (!type) return;
  const device = deviceSnapshot || (reason === 'removed' ? null : toApiDevice(getDeviceById(deviceId)));
  eventBus.publish(type, { deviceId, device });
}

function onDeviceRawMessage(handler) {
  if (typeof handler !== 'function') return () => {};
  rawMessageHandlers.push(handler);
  return () => {
    const index = rawMessageHandlers.indexOf(handler);
    if (index >= 0) rawMessageHandlers.splice(index, 1);
  };
}
function emitRawMessage(deviceId, payload, meta = null) {
  const event = meta && typeof meta === 'object'
    ? { deviceId, payload, ...meta }
    : { deviceId, payload };
  for (const h of rawMessageHandlers) {
    try { h(event); } catch (_) {}
  }
}

function emitDeviceDataChange(device, changes, prevData, nextData, meta = null) {
  const event = meta && typeof meta === 'object'
    ? { deviceId: device.id, device, changes, prevData, nextData, ...meta }
    : { deviceId: device.id, device, changes, prevData, nextData };
  for (const fn of state.dataChangeHandlers) {
    try {
      fn(event);
    } catch (e) {
      logger.warn('Device', '设备数据变更回调执行错误');
    }
  }
  // 同设备 200ms 合并（eventBus 内部节流），避免高频上报刷爆事件流
  eventBus.publishDeviceUpdated(device.id, changes, nextData || device.data || {});
}

// 可选：提供只读快照（避免外部直接修改内部 state）
function getStateSnapshot() {
  return {
    devices: JSON.parse(JSON.stringify(state.devices)),
    selectedDeviceId: state.selectedDeviceId,
    DEVICE_OFFLINE_TIMEOUT: state.DEVICE_OFFLINE_TIMEOUT,
    OFFLINE_CHECK_INTERVAL: state.OFFLINE_CHECK_INTERVAL,
  };
}

async function handleDeviceMessage(message) {
  try {
    // 支持 mqttClientService 的回调对象：{ topic, payload, text, packet }
    const topic = message?.topic;
    if (typeof topic !== 'string') return;

    // 检查是否是 dpub 设备主题格式: /dpub/XXXX
    const topicMatch = topic.match(/^\/dpub\/(.+)$/);
    if (!topicMatch) {
      // logger.debug('Device', '忽略非设备主题');
      return; // 不是设备topic，忽略
    }
    const deviceId = topicMatch[1];

    // 解析消息内容（优先使用 text，其次 payload Buffer）
    let payloadObj;
    const rawText = typeof message?.text === 'string' ? message.text : (message?.payload ? message.payload.toString('utf8') : '');
    logger.info('Device', `解析MQTT消息内容 ${topic}: ${rawText}`);
    try {
      payloadObj = JSON.parse(rawText);
    } catch (e) {
      logger.error('Device', `解析MQTT消息失败: ${e?.message || e}`);
      return;
    }

    // 检查设备是否已存在
    let device = getDeviceById(deviceId);

    if (!device) {
      // 设备不存在，自动添加（仅在 report 消息时添加）
      if (payloadObj.method === 'report') {
        const devType = payloadObj.device_type || 'base';
        const deviceData = {
          id: deviceId,
          name: `${getDeviceTypeName(devType)}-${String(deviceId).slice(-4)}`,
          type: devType,
        };
        addDevice(deviceData);
        logger.info('Device', '自动添加设备');
        device = getDeviceById(deviceId);
      } else {
        // 非 report 消息且设备不存在
        return;
      }
    }

    connectTransportDevice({
      id: deviceId,
      name: device.name,
      type: payloadObj.device_type || device.type,
      connectionType: 'mqtt',
      firmwareVersion: payloadObj.ver,
    }, {
      kind: 'mqtt',
      send: (outbound) => mqttClient.publish(`/drecv/${deviceId}`, outbound),
      sendAndWait: mqttClient.publishAndWait && ((outbound) => mqttClient.publishAndWait(`/drecv/${deviceId}`, outbound)),
    });
    handleTransportMessage(deviceId, payloadObj, 'mqtt');
  } catch (error) {
    logger.error('Device', '处理设备消息失败');
  }
}
// ====== API 适配器与业务方法（供路由层调用） ======
function toApiDevice(device) {
  if (!device) return null;
  const last = device.lastReport ? new Date(device.lastReport).toISOString() : null;
  const nickname = nicknameService.getNickname(device.id);
  const runtime = deviceConnections.getDeviceConnections(device.id);
  return {
    id: device.id,
    name: device.name,
    nickname: nickname,
    type: device.type,
    connected: runtime.connections.length > 0,
    connectionType: runtime.controlConnection,
    controlConnection: runtime.controlConnection,
    connections: runtime.connections,
    lastReport: last,
    data: device.data || {},
  };
}

function listDevicesForApi() {
  return state.devices.map(d => toApiDevice(d));
}

function getDeviceForApi(id) {
  const dev = getDeviceById(id);
  return dev ? toApiDevice(dev) : null;
}

function updateDeviceMeta(id, patch = {}) {
  const dev = getDeviceById(id);
  if (!dev) return null;
  if (typeof patch.name === 'string') {
    dev.name = patch.name;
  }
  dev.lastReport = Date.now();
  saveDevices();
  return dev;
}

function sendDeviceMessage(id, message = {}) {
  const result = deviceConnections.send(id, message || {});
  if (result.result && typeof result.result.catch === 'function') {
    result.result.catch((error) => {
      logger.warn('Device', `异步设备写入失败: ${error?.message || error}`);
    });
  }
  if (result.connectionType === 'mqtt') result.topic = `/drecv/${id}`;
  delete result.result;
  return result;
}

async function sendDeviceMessageAndWait(id, message = {}) {
  const result = deviceConnections.send(id, message || {}, { wait: true });
  const outcome = await result.result;
  if (outcome === false || outcome?.ok === false) throw new Error('设备传输拒绝写入');
  if (result.connectionType === 'mqtt') result.topic = `/drecv/${id}`;
  delete result.result;
  return result;
}

function notifyDeviceUpdate(id, patch = {}) {
  const payload = { method: 'update', ...patch };
  return sendDeviceMessage(id, payload);
}

function publishDeviceAction(id, action, payload = {}) {
  const message = { method: 'action', action, ...payload };
  return sendDeviceMessage(id, message);
}

function publishDeviceMessage(id, message = {}) {
  return sendDeviceMessage(id, message || {});
}

async function deleteDeviceById(id) {
  if (!getDeviceById(id)) return false;
  await removeDevice(id);
  return true;
}

async function clearDevices() {
  await clearAllDevices();
  return true;
}

function getDeviceTypesForApi() {
  return { ...state.deviceTypeMap };
}

// ====== 设备操作相关功能 ======
function devicePublishFn(deviceId, message) {
  return sendDeviceMessage(deviceId, message);
}

function deviceConnectionFingerprint(deviceId) {
  const device = getDeviceForApi(deviceId);
  if (!device) return '';
  return JSON.stringify({
    type: device.type,
    connected: device.connected,
    controlConnection: device.controlConnection,
    connections: (device.connections || []).map((connection) => connection.type).sort(),
  });
}

function connectTransportDevice(deviceData, transport) {
  if (!deviceData?.id || !deviceData?.type) {
    throw new TypeError('Transport device requires id and type');
  }
  if (!transport || typeof transport.send !== 'function') {
    throw new TypeError('Transport requires send(message)');
  }

  const kind = deviceData.connectionType || transport.kind;
  if (!kind) throw new TypeError('Transport device requires connectionType');

  const previousFingerprint = deviceConnectionFingerprint(deviceData.id);
  let device = getDeviceById(deviceData.id);
  if (!device) {
    addDevice({
      id: deviceData.id,
      name: deviceData.name || `${getDeviceTypeName(deviceData.type)}-${String(deviceData.id).slice(-4)}`,
      type: deviceData.type,
      connectionType: kind,
    });
    device = getDeviceById(deviceData.id);
  }

  const sessionId = deviceData.sessionId ?? transport.sessionId ?? deviceData.transportMetadata?.sessionId ?? null;
  const previousRecord = deviceConnections.getConnectionRecord?.(device.id, kind) || null;
  deviceConnections.registerConnection(device.id, kind, transport, {
    firmwareVersion: deviceData.firmwareVersion,
    sessionId,
    metadata: {
      ...(deviceData.transportMetadata || {}),
      ...(deviceData.portPath ? { portPath: deviceData.portPath } : {}),
      ...(deviceData.browserDeviceId ? { browserDeviceId: deviceData.browserDeviceId } : {}),
      ...(deviceData.legacyIdentity !== undefined ? { legacyIdentity: !!deviceData.legacyIdentity } : {}),
      ...(deviceData.otaSupported !== undefined ? { otaSupported: !!deviceData.otaSupported } : {}),
      ...(sessionId != null ? { sessionId } : {}),
    },
  });
  device.name = deviceData.name || device.name;
  if (deviceData.type !== 'base' || !device.type || device.type === 'base') {
    device.type = deviceData.type;
  }
  device.lastReport = Date.now();
  refreshDeviceRuntimeState(device);
  const registeredConnection = deviceConnections.getConnectionRecord?.(device.id, kind) || null;
  const isNewConnection = Boolean(
    registeredConnection
    && (!previousRecord || previousRecord.linkConnectionSeq !== registeredConnection.linkConnectionSeq),
  );
  if (device.type === 'SK02' && isNewConnection && device.data) {
    delete device.data.game_guard;
    delete device.data.lock_ttl;
  }
  updateDeviceData(device.id, deviceData.data || {}, kind);
  firmwareOtaService.handleDeviceConnected?.(device.id, {
    connectionType: kind,
    sessionId,
    firmwareVersion: deviceData.firmwareVersion ?? deviceData.data?.ver ?? null,
    connection: registeredConnection,
    isNewConnection,
  });
  if (previousFingerprint !== deviceConnectionFingerprint(device.id)) {
    emitDeviceListChange('connected', device.id);
  }
  return toApiDevice(device);
}

function handleTransportProperty(deviceId, key, value, connectionType, options = {}) {
  const device = getDeviceById(deviceId);
  const matcher = options && (options.sessionId != null || options.adapter) ? options : null;
  if (!device || !deviceConnections.hasConnection(deviceId, connectionType, matcher)) return false;
  if (!deviceConnections.touchConnection(deviceId, connectionType, matcher || {})) return false;
  updateDeviceData(deviceId, { [key]: value }, connectionType);
  return true;
}

function handleTransportMessage(deviceId, payload, connectionType, options = {}) {
  const device = getDeviceById(deviceId);
  const matcher = options && (options.sessionId != null || options.adapter) ? options : null;
  if (!device || !deviceConnections.hasConnection(deviceId, connectionType, matcher)
      || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }

  const previousType = device.type;
  if (payload.method === 'report' || payload.method === 'update') {
    if (payload.method === 'report' && typeof payload.device_type === 'string' && payload.device_type) {
      device.type = payload.device_type;
    }
    const update = { ...payload };
    delete update.method;
    if (typeof update.key === 'string' && Object.prototype.hasOwnProperty.call(update, 'value')) {
      updateDeviceData(deviceId, { [update.key]: update.value }, connectionType);
    } else {
      updateDeviceData(deviceId, update, connectionType);
    }
  } else if (payload.method === 'ota_status') {
    firmwareOtaService.recordOtaStatus(deviceId, payload, { sourceTransport: connectionType });
  }
  deviceConnections.touchConnection(deviceId, connectionType, {
    ...(matcher || {}),
    firmwareVersion: payload.ver,
  });
  if (payload.ver !== undefined && payload.ver !== null && payload.ver !== '') {
    firmwareOtaService.handleDeviceVersionReport?.(deviceId, {
      connectionType,
      sessionId: options?.sessionId ?? null,
      firmwareVersion: String(payload.ver),
      connection: deviceConnections.getConnectionRecord?.(deviceId, connectionType) || null,
    });
  }
  device.lastReport = Date.now();
  refreshDeviceRuntimeState(device);
  scheduleSaveDevices();
  const sourceConn = deviceConnections.getConnectionRecord?.(deviceId, connectionType) || null;
  const rawMeta = {
    connectionType,
    ...(sourceConn?.connectionSeq != null ? { connectionSeq: sourceConn.connectionSeq } : {}),
    ...(sourceConn?.sessionId != null
      ? { sessionId: sourceConn.sessionId }
      : (options?.sessionId != null ? { sessionId: options.sessionId } : {})),
  };
  emitRawMessage(deviceId, payload, rawMeta);
  if (device.type !== previousType) emitDeviceListChange('type-changed', deviceId);
  return true;
}

function disconnectTransportDevice(deviceId, connectionType, options = {}) {
  const device = getDeviceById(deviceId);
  const matcher = options && (options.sessionId != null || options.adapter || typeof options.send === 'function')
    ? options
    : null;
  const previousRecord = deviceConnections.getConnectionRecord?.(deviceId, connectionType) || null;
  const removed = deviceConnections.unregisterConnection(deviceId, connectionType, matcher);
  if (!device || !removed) return false;
  firmwareOtaService.handleDeviceDisconnected?.(deviceId, {
    connectionType,
    sessionId: previousRecord?.sessionId ?? options?.sessionId ?? null,
    connection: previousRecord,
  });
  refreshDeviceRuntimeState(device);
  device.lastReport = Date.now();
  saveDevices();
  emitDeviceListChange('disconnected', deviceId);
  return true;
}

function clearRuntimeTransports() {
  deviceConnections.clear();
  state.devices.forEach(refreshDeviceRuntimeState);
  emitDeviceListChange('runtime-cleared');
}

function setControlConnection(deviceId, connectionType) {
  const device = getDeviceById(deviceId);
  if (!device) {
    const error = new Error('设备不存在');
    error.code = 'DEVICE_NOT_FOUND';
    throw error;
  }
  const activeTransport = firmwareOtaService.getActiveOtaTransport?.(deviceId);
  if (activeTransport && activeTransport !== connectionType) {
    const error = new Error('该设备正在进行固件升级，无法切换控制通道');
    error.code = 'OTA_ALREADY_IN_PROGRESS';
    throw error;
  }
  deviceConnections.setControlConnection(deviceId, connectionType);
  refreshDeviceRuntimeState(device);
  emitDeviceListChange('control-connection-changed', deviceId);
  return toApiDevice(device);
}

function executeDeviceOperation(deviceId, operationKey, params = {}) {
  const device = getDeviceById(deviceId);
  if (!device) {
    const error = new Error('设备不存在');
    error.code = 'DEVICE_NOT_FOUND';
    throw error;
  }
  const deviceType = deviceRegistry.getDeviceType(device.type);
  try {
    deviceType.invokeOperation(deviceId, operationKey, params, (id, message) => {
      if (_interceptVirtualWrite(id, message)) return message;
      return devicePublishFn(id, message);
    });
    return { success: true, message: '操作执行成功' };
  } catch (error) {
    const wrappedError = new Error(`操作执行失败: ${error.message}`);
    wrappedError.code = error.code || 'OPERATION_FAILED';
    throw wrappedError;
  }
}

async function executeDeviceOperationAndWait(deviceId, operationKey, params = {}) {
  const device = getDeviceById(deviceId);
  if (!device) {
    const error = new Error('设备不存在');
    error.code = 'DEVICE_NOT_FOUND';
    throw error;
  }
  const deviceType = deviceRegistry.getDeviceType(device.type);
  const pending = [];
  try {
    deviceType.invokeOperation(deviceId, operationKey, params, (id, message) => {
      // 虚拟设备与不等待的 executeDeviceOperation 一致：落到模拟器（含 agent 限幅）。
      if (_interceptVirtualWrite(id, message)) return message;
      pending.push(sendDeviceMessageAndWait(id, message));
      return message;
    });
    await Promise.all(pending);
    return { success: true, message: '操作执行成功' };
  } catch (error) {
    const wrappedError = new Error(`操作执行失败: ${error.message}`);
    wrappedError.code = error.code || 'OPERATION_FAILED';
    throw wrappedError;
  }
}

// 虚拟设备没有订阅 /drecv 的 MQTT 端，直接把能力指令落到模拟器
// （记 commandLog + 反映 properties），否则测试里看不到电击真的发生。
// 真实设备照旧走 MQTT。返回 true 表示已被虚拟设备拦截。
function _interceptVirtualWrite(deviceId, message) {
  let vds = null;
  try { vds = require('./virtualDeviceService'); } catch (_) {}
  if (!vds || !vds.isVirtualDevice(deviceId)) return false;
  const props = { ...(message || {}) };
  delete props.method;
  vds.interceptCommand(deviceId, { action: 'writeProps', props });
  return true;
}

function requireGameGuard(device, message) {
  if (device.type !== 'SK02' || !message.game_guard) return;
  if (device.connected === false || ![0, 1].includes(device.data?.game_guard) ||
      !Number.isInteger(device.data?.lock_ttl)) {
    throw new Error('SK02 未上报失联释放能力，请检查设备固件');
  }
}

function invokeDeviceCapability(deviceId, capabilityKey, actionName, input = {}) {
  const device = getDeviceById(deviceId);
  if (!device) {
    const error = new Error('设备不存在');
    error.code = 'DEVICE_NOT_FOUND';
    throw error;
  }
  const deviceType = deviceRegistry.getDeviceType(device.type);
  deviceType.invokeCapability(deviceId, capabilityKey, actionName, input || {}, (id, message) => {
    requireGameGuard(device, message);
    if (_interceptVirtualWrite(id, message)) return message;
    return sendDeviceMessage(id, message);
  });
  return { ok: true };
}

async function invokeDeviceCapabilityAndWait(deviceId, capabilityKey, actionName, input = {}) {
  const device = getDeviceById(deviceId);
  if (!device) {
    const error = new Error('设备不存在');
    error.code = 'DEVICE_NOT_FOUND';
    throw error;
  }
  const pending = [];
  const deviceType = deviceRegistry.getDeviceType(device.type);
  deviceType.invokeCapability(deviceId, capabilityKey, actionName, input || {}, (id, message) => {
    requireGameGuard(device, message);
    if (_interceptVirtualWrite(id, message)) return message;
    pending.push(sendDeviceMessageAndWait(id, message));
    return message;
  });
  await Promise.all(pending);
  return { ok: true };
}

function invokeDeviceClose(deviceId) {
  const device = getDeviceById(deviceId);
  if (!device) return;
  const deviceType = deviceRegistry.getDeviceType(device.type);
  try {
    return deviceType.invokeClose(deviceId, devicePublishFn);
  } catch (_) {}
}

// 关机、watchdog 和用户断开需要确认 Web Bluetooth 的异步 GATT 写入已经完成。
// 普通控制仍使用 invokeDeviceClose/sendDeviceMessage 的即发语义，避免改变旧调用方。
async function invokeDeviceCloseAndWait(deviceId) {
  const device = getDeviceById(deviceId);
  if (!device) return null;
  const deviceType = deviceRegistry.getDeviceType(device.type);
  const pending = [];
  let command = null;
  command = deviceType.invokeClose(deviceId, (id, message) => {
    if (_interceptVirtualWrite(id, message)) return message;
    pending.push(sendDeviceMessageAndWait(id, message));
    return message;
  });
  await Promise.all(pending);
  return command;
}

const EXECUTION_STOP_CAPABILITIES = ['shock', 'strength', 'vibration', 'suction', 'motors', 'estim', 'pump'];

function resolveExecutionStop(deviceType) {
  const capabilities = EXECUTION_STOP_CAPABILITIES.filter((key) => deviceType.hasCapability(key));
  return {
    eligible: capabilities.length > 0 || Boolean(deviceType.executionStop),
    capabilities,
  };
}

function stopExecutionDevice(deviceId) {
  const device = getDeviceById(deviceId);
  if (!device) {
    const error = new Error('设备不存在');
    error.code = 'DEVICE_NOT_FOUND';
    throw error;
  }

  const deviceType = deviceRegistry.getDeviceType(device.type);
  const { eligible, capabilities } = resolveExecutionStop(deviceType);
  if (!eligible) {
    return {
      deviceId,
      eligible: false,
      capabilities: [],
      commandSent: false,
      confirmed: false,
    };
  }

  const command = deviceType.invokeClose(deviceId, devicePublishFn);
  if (!command) {
    const error = new Error(`设备类型 ${device.type} 未定义执行输出复位`);
    error.code = 'DEVICE_STOP_NOT_SUPPORTED';
    throw error;
  }

  return {
    deviceId,
    eligible: true,
    capabilities,
    commandSent: true,
    confirmed: false,
    command,
  };
}

async function stopExecutionDeviceAndWait(deviceId) {
  const device = getDeviceById(deviceId);
  if (!device) {
    const error = new Error('设备不存在');
    error.code = 'DEVICE_NOT_FOUND';
    throw error;
  }

  const deviceType = deviceRegistry.getDeviceType(device.type);
  const { eligible, capabilities } = resolveExecutionStop(deviceType);
  if (!eligible) {
    return {
      deviceId,
      eligible: false,
      capabilities: [],
      commandSent: false,
      confirmed: false,
    };
  }

  const command = await invokeDeviceCloseAndWait(deviceId);
  if (!command) {
    const error = new Error(`设备类型 ${device.type} 未定义执行输出复位`);
    error.code = 'DEVICE_STOP_NOT_SUPPORTED';
    throw error;
  }
  return {
    deviceId,
    eligible: true,
    capabilities,
    commandSent: true,
    confirmed: true,
    command,
  };
}

// 获取设备类型配置
function getDeviceTypeConfigForApi(type) {
  return getDeviceTypeConfig(type);
}

function deviceHasOperations(deviceId) {
  const device = getDeviceById(deviceId);
  return device ? hasOperations(device.type) : false;
}

function deviceHasCapabilities(deviceId, capabilities = []) {
  const device = getDeviceById(deviceId);
  return device ? deviceRegistry.hasCapabilities(device.type, capabilities) : false;
}

function _batchThrow(code, message, status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  throw error;
}

function _batchResolveTargets(typeKey, deviceIds) {
  const ofType = listDevicesForApi().filter((d) => d.type === typeKey);
  const requested = Array.isArray(deviceIds)
    ? [...new Set(deviceIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];
  if (requested.length === 0) return ofType.filter((d) => d.connected);
  const targets = requested.map((id) => ofType.find((d) => d.id === id) || getDeviceForApi(id) || { id, missing: true });
  const mismatch = targets.find((d) => !d.missing && d.type !== typeKey);
  if (mismatch) _batchThrow('DEVICE_TYPE_MISMATCH', `设备 ${mismatch.id} 不是类型 ${typeKey}`);
  return targets;
}

function batchExecuteOperation({ type, operationKey, deviceIds, params = {} } = {}) {
  const typeKey = String(type || '').trim();
  const opKey = String(operationKey || '').trim();
  if (!typeKey) _batchThrow('DEVICE_TYPE_REQUIRED', '缺少设备类型');
  if (!opKey) _batchThrow('DEVICE_OPERATION_REQUIRED', '缺少操作');
  const deviceType = deviceRegistry.getDeviceType(typeKey);
  const supported = (deviceType.operations || []).some((op) => op && op.key === opKey);
  if (!supported) _batchThrow('DEVICE_OPERATION_NOT_SUPPORTED', `设备类型 ${typeKey} 不支持操作: ${opKey}`);
  const results = [];
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  for (const device of _batchResolveTargets(typeKey, deviceIds)) {
    const id = device.id;
    if (device.missing) {
      results.push({ id, ok: false, error: { code: 'DEVICE_NOT_FOUND', message: '设备不存在' } });
      failed += 1;
      continue;
    }
    if (!device.connected) {
      results.push({ id, ok: false, skipped: true });
      skipped += 1;
      continue;
    }
    try {
      executeDeviceOperation(id, opKey, params);
      results.push({ id, ok: true });
      ok += 1;
    } catch (error) {
      results.push({ id, ok: false, error: { code: error.code || 'OPERATION_FAILED', message: error.message } });
      failed += 1;
    }
  }
  return { type: typeKey, operationKey: opKey, total: results.length, ok, failed, skipped, results };
}

module.exports = {
  // 状态与快照
  state,
  getStateSnapshot,
  // Getter 对应
  getDeviceById,
  getControlConnection,
  getReportedProperties,
  getConsoleProperties,
  connectedDevices,
  disconnectedDevices,
  // Actions 对应
  initDeviceList,
  addDevice,
  removeDevice,
  disconnectDeviceConnections,
  clearAllDevices,
  updateDeviceData,
  markDeviceOffline,
  checkDevicesOfflineStatus,
  startOfflineCheck,
  stopOfflineCheck,
  selectDevice,
  saveDevices,
  flushDevices,
  cleanup,
  // 数据变更回调
  onDeviceDataChange,
  onDeviceRawMessage,
  emitRawMessage,
  onDeviceListChange,
  // 新增：MQTT消息处理
  handleDeviceMessage,
  connectTransportDevice,
  handleTransportProperty,
  handleTransportMessage,
  disconnectTransportDevice,
  clearRuntimeTransports,
  setControlConnection,
  // API 适配器与业务方法
  toApiDevice,
  listDevicesForApi,
  getDeviceForApi,
  updateDeviceMeta,
  notifyDeviceUpdate,
  publishDeviceAction,
  publishDeviceMessage,
  sendDeviceMessageAndWait,
  deleteDeviceById,
  clearDevices,
  getDeviceTypesForApi,
  // 设备操作和监控数据相关
  executeDeviceOperation,
  executeDeviceOperationAndWait,
  batchExecuteOperation,
  invokeDeviceCapability,
  invokeDeviceCapabilityAndWait,
  invokeDeviceClose,
  invokeDeviceCloseAndWait,
  stopExecutionDevice,
  stopExecutionDeviceAndWait,
  devicePublishFn,
  getDeviceTypeConfigForApi,
  deviceHasOperations,
  deviceHasCapabilities,
}
