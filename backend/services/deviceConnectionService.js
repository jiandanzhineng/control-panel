const VALID_TRANSPORTS = new Set(['mqtt', 'serial', 'ble', 'remote', 'brand', 'brandBle']);
const agentControl = require('./agentControlService');

const devices = new Map();
const beforeControlChange = new Set();
let connectionSequence = 0;

function notifyBeforeControlChange(deviceId) {
  for (const handler of beforeControlChange) {
    try { handler(deviceId); } catch (_) {}
  }
}

function createError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireTransport(type) {
  if (!VALID_TRANSPORTS.has(type)) {
    throw createError('INVALID_TRANSPORT', `Unsupported device transport: ${type}`);
  }
}

function getOrCreateDevice(deviceId) {
  let entry = devices.get(deviceId);
  if (!entry) {
    entry = { controlConnection: null, connections: new Map() };
    devices.set(deviceId, entry);
  }
  return entry;
}

function matchesConnection(connection, matcher) {
  if (!connection) return false;
  if (!matcher) return true;
  if (typeof matcher.send === 'function') {
    return connection.adapter === matcher;
  }
  if (matcher.adapter && connection.adapter !== matcher.adapter) return false;
  if (matcher.sessionId != null && connection.sessionId !== matcher.sessionId) return false;
  return true;
}

function registerConnection(deviceId, type, adapter, details = {}) {
  if (!deviceId) throw createError('DEVICE_ID_REQUIRED', 'Device id is required');
  requireTransport(type);
  if (!adapter || typeof adapter.send !== 'function') {
    throw createError('INVALID_TRANSPORT_ADAPTER', 'Transport adapter requires send(message)');
  }

  const now = Date.now();
  const device = getOrCreateDevice(deviceId);
  const existing = device.connections.get(type);
  const sessionId = details.sessionId ?? adapter.sessionId ?? details.metadata?.sessionId ?? null;
  const isNewSession = Boolean(existing && (sessionId != null ? existing.sessionId !== sessionId :
    type !== 'mqtt' && type !== 'remote' && existing.adapter !== adapter));
  if (isNewSession && device.controlConnection === type) notifyBeforeControlChange(deviceId);
  const isNewConnection = !existing || isNewSession;
  const baseMetadata = isNewSession ? {} : (existing?.metadata || {});
  const connectionSeq = isNewConnection ? ++connectionSequence : existing.connectionSeq;
  const connection = {
    type,
    adapter,
    sessionId: sessionId ?? (isNewSession ? null : existing?.sessionId ?? null),
    connectionSeq,
    // Control epochs may change without a new physical connection. OTA uses only link evidence.
    linkConnectionSeq: isNewConnection ? connectionSeq : existing.linkConnectionSeq,
    connectedAt: isNewConnection ? now : (existing?.connectedAt || now),
    lastActivity: now,
    firmwareVersion: details.firmwareVersion ?? (isNewSession ? null : existing?.firmwareVersion ?? null),
    metadata: {
      ...baseMetadata,
      ...(details.metadata || {}),
      ...(sessionId != null ? { sessionId } : {}),
    },
  };
  device.connections.set(type, connection);

  // A newly discovered transport must never steal control from an existing one.
  if (!device.controlConnection) device.controlConnection = type;
  return getDeviceConnections(deviceId);
}

function touchConnection(deviceId, type, details = {}) {
  const connection = devices.get(deviceId)?.connections.get(type);
  if (!matchesConnection(connection, details)) return false;
  connection.lastActivity = Date.now();
  if (details.firmwareVersion !== undefined) {
    connection.firmwareVersion = details.firmwareVersion;
  }
  if (details.metadata) {
    connection.metadata = { ...connection.metadata, ...details.metadata };
  }
  return true;
}

function unregisterConnection(deviceId, type, matcher = null) {
  const device = devices.get(deviceId);
  const connection = device?.connections.get(type);
  if (!matchesConnection(connection, matcher)) return false;

  device.connections.delete(type);
  if (device.controlConnection === type) {
    const fallback = [...device.connections.values()]
      .sort((left, right) => left.connectedAt - right.connectedAt)[0];
    if (fallback) fallback.connectionSeq = ++connectionSequence;
    device.controlConnection = fallback?.type || null;
  }
  if (device.connections.size === 0) devices.delete(deviceId);
  return true;
}

function setControlConnection(deviceId, type) {
  requireTransport(type);
  const device = devices.get(deviceId);
  if (!device?.connections.has(type)) {
    throw createError('CONNECTION_NOT_AVAILABLE', `${type} connection is not online`);
  }
  if (device.controlConnection !== type) {
    // Listeners may dispatch a stop while the old control connection still owns writes.
    notifyBeforeControlChange(deviceId);
    device.connections.get(type).connectionSeq = ++connectionSequence;
    device.controlConnection = type;
  }
  return getDeviceConnections(deviceId);
}

function onBeforeControlChange(handler) {
  beforeControlChange.add(handler);
  return () => beforeControlChange.delete(handler);
}

function getControlConnection(deviceId) {
  const device = devices.get(deviceId);
  if (!device?.controlConnection) return null;
  return device.connections.get(device.controlConnection) || null;
}

function send(deviceId, message = {}, { wait = false } = {}) {
  const connection = getControlConnection(deviceId);
  if (!connection) {
    throw createError('DEVICE_OFFLINE', `Device ${deviceId} has no active connection`);
  }

  // 最终汇聚点：所有 transport（MQTT/串口/BLE/品牌/远程投影）下发前的最后一道闸门。
  // agent 来源（请求上下文或玩法标记）在这里按租约逐字段钳制；手动操作原样透传。
  let outbound = message;
  const agentClientId = agentControl.currentClientId();
  if (agentClientId) {
    // 延迟 require：deviceService 在模块顶层 require 本文件，避免循环依赖。
    const device = require('./deviceService').getDeviceById(deviceId);
    outbound = agentControl.guardDeviceMessage({
      clientId: agentClientId, device, message,
    }).message;
  }

  // Never retry on another transport: the command may have executed before a
  // transport reported an error.
  const result = wait && typeof connection.adapter.sendAndWait === 'function'
    ? connection.adapter.sendAndWait(outbound) : connection.adapter.send(outbound);
  connection.lastActivity = Date.now();
  return {
    ok: true,
    connectionType: connection.type,
    controlConnection: connection.type,
    message: outbound,
    result,
  };
}

function hasConnection(deviceId, type, matcher = null) {
  const connection = devices.get(deviceId)?.connections.get(type);
  return matchesConnection(connection, matcher);
}

function getConnectionRecord(deviceId, type) {
  return devices.get(deviceId)?.connections.get(type) || null;
}

function listConnectionRecords(deviceId) {
  return [...(devices.get(deviceId)?.connections.values() || [])];
}

function toPublicConnection(connection) {
  return {
    ...connection.metadata,
    type: connection.type,
    connected: true,
    connectedAt: new Date(connection.connectedAt).toISOString(),
    lastActivity: new Date(connection.lastActivity).toISOString(),
    ...(connection.firmwareVersion ? { firmwareVersion: connection.firmwareVersion } : {}),
  };
}

function getDeviceConnections(deviceId) {
  const device = devices.get(deviceId);
  if (!device) return { controlConnection: null, connections: [] };
  return {
    controlConnection: device.controlConnection,
    connections: [...device.connections.values()]
      .sort((left, right) => left.connectedAt - right.connectedAt)
      .map(toPublicConnection),
  };
}

function getConnectionSequence() {
  return connectionSequence;
}

function clear() {
  devices.clear();
}

module.exports = {
  VALID_TRANSPORTS,
  registerConnection,
  touchConnection,
  unregisterConnection,
  setControlConnection,
  onBeforeControlChange,
  getControlConnection,
  getConnectionRecord,
  getConnectionSequence,
  getDeviceConnections,
  listConnectionRecords,
  hasConnection,
  send,
  clear,
};
