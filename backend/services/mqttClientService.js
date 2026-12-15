const mqtt = require('mqtt');
const os = require('os');
const logService = require('./logService');

/**
 * 单例 MQTT 客户端服务
 * - 自动连接到 mqtt://127.0.0.1:1883
 * - 支持订阅、发布、取消订阅
 * - 支持注册消息处理回调（多个）
 * - 具有重连与状态查询
 */

const BROKER_URL = process.env.MQTT_CLIENT_URL || 'mqtt://127.0.0.1:1883';
const CLIENT_ID = process.env.MQTT_CLIENT_ID || `fb-client-${os.hostname()}-${Date.now()}`;

let state = {
  client: null,
  connected: false,
  connecting: false,
  lastError: null,
  subscriptions: new Set(),
  handlers: [],
  heartbeatTimer: null,
};

function init() {
  if (state.client) return state.client;

  const opts = {
    clientId: CLIENT_ID,
    clean: true,
    keepalive: 60,
    reconnectPeriod: 3000, // 自动重连周期
    connectTimeout: 8000,
  };

  logService.info('mqttClient', `MQTT client init - url: ${BROKER_URL}, clientId: ${CLIENT_ID}`);
  const client = mqtt.connect(BROKER_URL, opts);
  state.client = client;
  state.connecting = true;

  client.on('connect', () => {
    state.connected = true;
    state.connecting = false;
    state.lastError = null;
    logService.info('mqttClient', `MQTT client connected - url: ${BROKER_URL}`);
    // 默认订阅：如果已有订阅，重新订阅；否则可选择订阅通配符
    if (state.subscriptions.size === 0) {
      trySubscribe('#'); // 可按需改为具体主题
    } else {
      for (const t of state.subscriptions) trySubscribe(t);
    }
    startHeartbeat();
  });

  client.on('reconnect', () => {
    state.connecting = true;
    logService.info('mqttClient', `MQTT client reconnecting... - url: ${BROKER_URL}`);
  });

  client.on('close', () => {
    state.connected = false;
    logService.warn('mqttClient', 'MQTT client connection closed');
    stopHeartbeat();
  });

  client.on('error', (err) => {
    state.lastError = err?.message || String(err);
    logService.error('mqttClient', `MQTT client error: ${state.lastError}`);
    stopHeartbeat();
  });

  client.on('message', (topic, payload, packet) => {
    const text = safePayloadToString(payload);
    // 内部日志（截断以防过长）
    // logger.debug('MQTT message', { topic, payload: text.slice(0, 500) });
    // 调用用户注册的处理器
    for (const fn of state.handlers) {
      try { fn({ topic, payload, text, packet }); } catch (e) {
        logService.warn('mqttClient', `MQTT handler error: ${e?.message || e}`);
      }
    }
  });

  return client;
}

function safePayloadToString(buf) {
  if (!buf) return '';
  try { return buf.toString('utf8'); } catch (_) { return ''; }
}

function serializePayload(message) {
  if (typeof message === 'string') return message;
  return JSON.stringify(message);
}

function normalizePublishOptions(options = {}) {
  return {
    qos: typeof options?.qos === 'number' ? options.qos : 0,
    retain: !!options?.retain,
  };
}

function formatOutboundLog(topic, payload, options) {
  return `topic: ${topic}, qos: ${options.qos}, retain: ${options.retain}, payload: ${payload}`;
}

function trySubscribe(topic, qos = 0) {
  if (!state.client) return;
  state.client.subscribe(topic, { qos }, (err) => {
    if (err) {
      logService.warn('mqttClient', `MQTT subscribe failed - topic: ${topic}, error: ${err?.message || err}`);
    } else {
      state.subscriptions.add(topic);
      logService.info('mqttClient', `MQTT subscribed - topic: ${topic}, qos: ${qos}`);
    }
  });
}

function subscribe(topic, qos = 0) { trySubscribe(topic, qos); }

function unsubscribe(topic) {
  if (!state.client) return;
  state.client.unsubscribe(topic, (err) => {
    if (err) {
      logService.warn('mqttClient', `MQTT unsubscribe failed - topic: ${topic}, error: ${err?.message || err}`);
    } else {
      state.subscriptions.delete(topic);
      logService.info('mqttClient', `MQTT unsubscribed - topic: ${topic}`);
    }
  });
}

function publish(topic, message, options = { qos: 0, retain: false }, callback) {
  if (!state.client) {
    const error = new Error('MQTT client not initialized');
    error.code = 'MQTT_CLIENT_NOT_INITIALIZED';
    throw error;
  }
  
  if (!state.connected) {
    const error = new Error('MQTT client not connected');
    error.code = 'MQTT_CLIENT_NOT_CONNECTED';
    error.details = {
      connecting: state.connecting,
      lastError: state.lastError,
      brokerUrl: BROKER_URL
    };
    throw error;
  }

  const publishOptions = normalizePublishOptions(options);
  const payload = serializePayload(message);
  const auditContext = formatOutboundLog(topic, payload, publishOptions);
  
  // 使用同步方式检查发布状态
  try {
    state.client.publish(topic, payload, publishOptions, (err) => {
      if (err) {
        logService.warn('mqttClient', `MQTT outbound failed (async) - ${auditContext}, error: ${err?.message || err}, connected: ${state.connected}, clientState: ${state.client?.connected}`);
      }
      callback?.(err);
    });
    logService.info('mqttClient', `MQTT outbound queued - ${auditContext}`);
    
    // 立即检查客户端状态
    if (!state.client.connected) {
      const error = new Error('MQTT client disconnected during publish');
      error.code = 'MQTT_CLIENT_DISCONNECTED';
      throw error;
    }
    
  } catch (syncError) {
    logService.error('mqttClient', `MQTT outbound failed (sync) - ${auditContext}, error: ${syncError.message}, connected: ${state.connected}, clientConnected: ${state.client?.connected}`);
    throw syncError;
  }
}

function publishAndWait(topic, message, options) {
  return new Promise((resolve, reject) => {
    publish(topic, message, options, err => err ? reject(err) : resolve());
  });
}

function startHeartbeat() {
  if (state.heartbeatTimer) return;
  state.heartbeatTimer = setInterval(() => {
    if (state.client && state.client.connected) {
      const heartbeatMessage = { message: 'Master controller is online' };
      try {
        publish('/all', heartbeatMessage);
        logService.info('mqttClient', `Heartbeat message sent to /all`);
      } catch (e) {
        logService.warn('mqttClient', `Heartbeat publish failed: ${e?.message || e}`);
      }
    }
  }, 60000);
  logService.info('mqttClient', 'Heartbeat timer started, sending every 60s to /all');
}

function stopHeartbeat() {
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
    logService.info('mqttClient', 'Heartbeat timer stopped');
  }
}

function onMessage(handler) {
  if (typeof handler === 'function') {
    state.handlers.push(handler);
    logService.info('mqttClient', `MQTT handler registered - count: ${state.handlers.length}`);
  }
}

function status() {
  return {
    url: BROKER_URL,
    clientId: CLIENT_ID,
    connected: state.connected,
    connecting: state.connecting,
    subscriptions: Array.from(state.subscriptions),
    handlerCount: state.handlers.length,
    lastError: state.lastError || null,
  };
}

function disconnect() {
  if (!state.client) return;
  try { state.client.end(true); } catch (_) {}
  state.connected = false;
  state.connecting = false;
  logService.info('mqttClient', 'MQTT client disconnected');
  stopHeartbeat();
}

module.exports = {
  init,
  subscribe,
  unsubscribe,
  publish,
  publishAndWait,
  onMessage,
  status,
  disconnect,
};
