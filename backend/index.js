const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const logger = require('./utils/logger');
const deviceService = require('./services/deviceService');
const deviceWatchdogService = require('./services/deviceWatchdogService');
const mqttService = require('./services/mqttService');
const mdnsService = require('./services/mdnsService');
const logService = require('./services/logService');
const eventBus = require('./services/eventBus');
const bridgeService = require('./services/bridgeService');
const voiceTriggerWs = require('./services/voiceTriggerWs');
const gameService = require('./services/gameService');
const gameCacheService = require('./services/gameCacheService');
const localAppProcessService = require('./services/localAppProcessService');
const { BRIDGE_INTERNAL_HEADER } = require('./constants/bridgeAccess');
const { browserApiCors } = require('./middleware/browserApiAccess');
const { loopbackOnly } = require('./middleware/loopbackOnly');
const externalGameAccessService = require('./services/externalGameAccessService');
const serialConnectionService = require('./services/serialConnectionService');
const remoteProjectionService = require('./services/remoteProjectionService');
const remoteGameService = require('./services/remoteGameService');
const remoteSessionService = require('./services/remoteSessionService');
const roomGameService = require('./services/roomGameService');
const roomBridgeService = require('./services/roomBridgeService');
const { remoteSessionFilter } = require('./middleware/remoteSessionFilter');
const { agentRequestFilter } = require('./middleware/agentRequestFilter');
const gameHostService = require('./game-runtime/gameHostService');
const deviceConnections = require('./services/deviceConnectionService');
const firmwareOta = require('./services/firmwareOtaService');
const virtualDevices = require('./services/virtualDeviceService');
const playCarrierBus = require('./services/playCarrierBus');
const { createFreeConsole } = require('./services/freeConsoleService');
const { installElectronFreeConsoleAccess } = require('./middleware/freeConsoleAccess');

const app = express();
const PORT = process.env.PORT || 3000;

const freeConsole = createFreeConsole({
  devices: deviceService, connections: deviceConnections, bridge: bridgeService,
  isVirtual: virtualDevices.isVirtualDevice,
  isPortBusy(target) {
    const port = deviceConnections.getControlConnection(target.id)?.metadata?.portPath;
    return target.connectionType === 'serial' && Boolean(port && serialConnectionService.isFirmwarePortLocked?.(port));
  },
  getLock() {
    if (remoteSessionService.state || remoteGameService.session || remoteProjectionService.session) return 'remote-session';
    if (gameHostService.session || bridgeService.getActiveSessions?.().length) return 'game-active';
    if (serialConnectionService.hasFirmwarePortLocks?.() || firmwareOta.hasAnyActiveOta()) return 'firmware-update';
    return null;
  },
  onStopFailure(target, error) {
    logger.error('Free console stop unconfirmed', { deviceId: target.id, error: error?.message });
  },
});
require('./services/consoleHandoff').bind(freeConsole);
deviceConnections.onBeforeControlChange(freeConsole.beforeControlChange);
deviceService.onDeviceListChange?.(freeConsole.sweep);
playCarrierBus.onPlayCarrierChange(event => { if (event.action === 'start') freeConsole.sweep(); });
eventBus.subscribe(event => {
  if (event.type === 'session.mode' || event.type === 'client.route' || event.type === 'client.window') {
    if ((event.type === 'client.route' && !/^\/(?:free-console|plays\/studio)(?:[/?#]|$)/.test(event.path))
      || (event.type === 'client.window' && (!event.visible || event.minimized))) freeConsole.suspend();
    else freeConsole.sweep();
  }
});
if (process.versions.electron && process.type === 'browser') {
  installElectronFreeConsoleAccess(require('electron'));
}
// Own parser and trust gate: ordinary API CORS, grants and agent leases do not apply here.
app.use('/api/free-console', require('./routes/freeConsole')(freeConsole));

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    return callback(null, false);
  },
  credentials: false,
  preflightContinue: true,
}));
app.use('/api', browserApiCors);
app.use('/v1', require('./routes/voiceCompletions'));
app.use(express.json());

const activeResponses = new Set();
app.use((req, res, next) => {
  activeResponses.add(res);
  res.once('close', () => activeResponses.delete(res));
  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    logger.info(`${req.method} ${req.originalUrl} -> ${res.statusCode} (${ms}ms)`);
  });
  next();
});

try {
  const mqttClient = require('./services/mqttClientService');
  mqttClient.init();
  mqttClient.onMessage(deviceService.handleDeviceMessage);
} catch (e) {
  logger.warn('MQTT client init failed', e?.message || e);
}

deviceService.initDeviceList();
// 全局事件流：设备侧由 deviceService 直接发布；游戏启停/状态在这里挂到载体总线与 HostRuntime。
eventBus.attachGameCarrier();
eventBus.attachGameHost(gameHostService);

let runtimeServicesStartPromise = null;
let runtimeServicesStopPromise = null;
let backendShutdownPromise = null;

function startRuntimeServices() {
  if (runtimeServicesStartPromise) return runtimeServicesStartPromise;
  runtimeServicesStopPromise = null;

  runtimeServicesStartPromise = Promise.all([
    mqttService.start()
      .then((result) => {
        if (result.running) {
          logger.info('MQTT service started successfully', {
            broker: result.broker, pid: result.pid, port: result.port || 1883,
          });
        }
        return result;
      })
      .catch((error) => {
        logger.warn('Failed to start MQTT service, continuing without it', { error: error.message });
        return { running: false, error: error.message };
      }),
    mdnsService.publish()
      .then((result) => {
        if (result.running) {
          logger.info('mDNS service started', { pid: result.pid, ip: result.ip });
        }
        return result;
      })
      .catch((error) => {
        logger.warn('mDNS service start failed', error?.message || error);
        return { running: false, error: error?.message || String(error) };
      }),
    serialConnectionService.start()
      .catch((error) => {
        logger.warn('Serial connection service start failed', error?.message || error);
        return { autoConnect: false, error: error?.message || String(error) };
      }),
  ]).then(([mqtt, mdns, serial]) => {
    try { require('./brands/brandService').startAutoConnect(); } catch (error) {
      logger.warn('Brand BLE auto-connect start failed', error?.message || error);
    }
    return { mqtt, mdns, serial };
  });

  return runtimeServicesStartPromise;
}

function stopRuntimeServices() {
  if (runtimeServicesStopPromise) return runtimeServicesStopPromise;

  runtimeServicesStopPromise = (async () => {
    if (runtimeServicesStartPromise) await runtimeServicesStartPromise;
    try { require('./brands/brandService').stopAutoConnect(); } catch (_) { /* 无自动连 */ }
    const serial = await serialConnectionService.shutdown()
      .then(() => ({ running: false }))
      .catch((error) => ({ running: false, error: error?.message || String(error) }));
    const [mqtt, mdns] = await Promise.all([
      mqttService.stop({ onlyOwned: true }).catch(() => ({ running: false })),
      mdnsService.unpublish().catch(() => ({ running: false })),
    ]);
    runtimeServicesStartPromise = null;
    return { mqtt, mdns, serial };
  })();

  return runtimeServicesStopPromise;
}

function closeHttpServer() {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    // Electron 退出时窗口还在订阅 SSE。只结束这些长响应，普通请求仍由 server.close 等待完成。
    for (const res of activeResponses) {
      if (res.headersSent && !res.writableEnded && /^text\/event-stream(?:;|$)/i.test(res.getHeader('content-type'))) {
        // close() 首次清理空闲连接时 SSE 尚未结束，写完后再清理一次，避免窗口继续复用。
        res.end(() => server.closeIdleConnections());
      }
    }
  });
}

function shutdownBackend(reason = 'backend-shutdown', {
  closeServer = true,
  beforeTransportShutdown = null,
} = {}) {
  if (backendShutdownPromise) return backendShutdownPromise;

  backendShutdownPromise = (async () => {
    await freeConsole.shutdown();
    await deviceWatchdogService.shutdown(reason);
    await localAppProcessService.stopAll().catch(() => ({ ok: false }));
    await remoteSessionService.shutdown();
    await remoteGameService.shutdown();
    // 联机游戏房间：客户端退出即离开（房主即关房），停心跳、断 MQTT
    await roomGameService.shutdown().catch(() => {});
    await gameHostService.shutdown();
    await remoteProjectionService.shutdown();
    voiceTriggerWs.closeAll();
    try { require('./model-runtime').workerHost.stopAll(); } catch (_) {}
    if (typeof beforeTransportShutdown === 'function') {
      await beforeTransportShutdown();
    }
    await stopRuntimeServices();
    await deviceService.cleanup();
    if (closeServer) await closeHttpServer();
    await logService.flush();
  })().finally(() => {
    backendShutdownPromise = null;
  });

  return backendShutdownPromise;
}

function requireInternalBridgeAccess(req, res, next) {
  if (req.get(BRIDGE_INTERNAL_HEADER) === '1') return next();
  // 同源 <script src> 不发送 Origin，因此开发模式需回退到浏览器控制的 Referer。
  // 显式 Origin 始终优先，避免用可信 Referer 覆盖不受信的跨源请求。
  const origin = externalGameAccessService.normalizeOrigin(req.get('Origin'));
  const sourceOrigin = origin
    || externalGameAccessService.normalizeOrigin(req.get('Referer'));
  if (sourceOrigin) {
    try {
      if (externalGameAccessService.isTrustedDevOrigin(sourceOrigin)) {
        if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', origin ? 'Origin' : 'Referer');
        return next();
      }
    } catch (_) {}
  }
  res.status(403).json({ error: 'Bridge script access denied' });
}

// 联机房间脚本单独把关（开发放行的外部来源拿不到），必须在通用 /bridge-api 静态目录之前
app.get('/bridge-api/room-sdk.js', roomBridgeService.serveRoomSdk);
// Static: bridge script and game files
app.use('/bridge-api', requireInternalBridgeAccess, express.static(path.join(__dirname, 'public')));
// 第三方游戏前缀反向代理（须在静态 /games 之前，避免被 static 捕获）
app.use('/games/proxy', require('./routes/gameProxy'));
app.use('/games/cache', express.static(gameCacheService.getCacheRoot()));
app.use('/games', express.static(gameService.getGameRoot()));

// Routes
// 主控端远程模式过滤：设备接口只返回本会话投影来的设备、本机专属接口 423（不在远程模式时直接放行）
app.use('/api', remoteSessionFilter);
// agent 请求标记：X-Agent-Client 校验租约，并把来源放进异步上下文供输出层限幅。
app.use('/api', agentRequestFilter);
app.use('/api/mqtt', require('./routes/mqtt'));
app.use('/api/network', require('./routes/network'));
app.use('/api/mdns', require('./routes/mdns'));
app.use('/api/mqtt-client', require('./routes/mqttClient'));
app.use('/api/devices', require('./routes/devices'));
app.use('/api/serial', require('./routes/serialConnections'));
app.use('/api/wired-flash', require('./routes/wiredFlash'));
app.use('/api/device-watchdog', require('./routes/deviceWatchdog'));
app.use('/api/events', require('./routes/events'));
app.use('/api/client', require('./routes/client'));
app.use('/api/device-types', require('./routes/deviceTypes'));
app.use('/api/device-capabilities', require('./routes/deviceCapabilities'));
app.use('/api/games', require('./routes/games'));
app.use('/api/game-registry', require('./routes/gameRegistry'));
app.use('/api/game-cache', require('./routes/gameCache'));
app.use('/api/local-apps', require('./routes/localApps'));
app.use('/api/plugins', require('./routes/plugins'));
app.use('/api/logs', require('./routes/logs'));
app.use('/api/test', require('./routes/test'));
app.use('/api/virtual-devices', require('./routes/virtualDevices'));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/voice', require('./routes/voice'));
app.use('/api/models', require('./routes/models'));
// 远控接口只服务本机（审查报告 §2.4 的纵深防御；后端本身也已只绑回环）。
app.use('/api/remote-projection', loopbackOnly, require('./routes/remoteProjection'));
app.use('/api/game-runtime', require('./routes/gameRuntime'));
app.use('/api/remote-game', loopbackOnly, require('./routes/remoteGame'));
app.use('/api/remote-session', loopbackOnly, require('./routes/remoteSession'));
// agent 租约：写入接口只服务本机（插件也在本机），读状态同样只允许回环。
app.use('/api/agent-control', loopbackOnly, require('./routes/agentControl'));
// agent 租约：写入接口只服务本机（插件也在本机）。
app.use('/api/agent-control', loopbackOnly, require('./routes/agentControl'));
app.use('/api/dev-access', require('./routes/devAccess'));
app.use('/api/brands', require('./routes/brands'));

app.get('/api/hello', (req, res) => { res.json({ message: 'Hello from Express backend!' }); });
app.get('/api', (req, res) => { res.send('Backend is running'); });

app.use((err, req, res, next) => {
  logger.error('Unhandled error:', err?.message || err);
  next(err);
});

const server = http.createServer(app);
bridgeService.init(server);
// 联机游戏房间通道 /bridge/room（与 /bridge 共用 upgrade 分发）
roomBridgeService.init(server, roomGameService);
roomGameService.attachLifecycle(roomGameService);
// 「语音开始」WS 与 /bridge 共用同一 server：各自 noServer，在 upgrade 里按路径分发
voiceTriggerWs.init(server);
server.on('listening', () => {
  freeConsole.enable();
  startRuntimeServices();
});
server.on('close', () => {
  if (!backendShutdownPromise) {
    void shutdownBackend('server-close', { closeServer: false });
  }
});

if (require.main === module) {
  logService.cleanOldLogs();
  // 只绑回环：局域网/公网不能直达未鉴权的 /api 与 /bridge（审查报告 §2.4）。
  // 需要局域网访问时显式设 BACKEND_HOST=0.0.0.0。
  const HOST = process.env.BACKEND_HOST || '127.0.0.1';
  server.listen(PORT, HOST, () => {
    logger.info(`Backend server running at http://${HOST}:${PORT}`);
  });
}

async function handleTerminationSignal(signal) {
  logger.info(`Received ${signal}, cleaning up...`);
  try {
    await shutdownBackend(signal.toLowerCase());
    process.exit(0);
  } catch (error) {
    logger.error('Backend shutdown failed', error?.message || error);
    await logService.flush().catch(() => {});
    process.exit(1);
  }
}

if (require.main === module) {
  process.on('SIGINT', () => { void handleTerminationSignal('SIGINT'); });
  process.on('SIGTERM', () => { void handleTerminationSignal('SIGTERM'); });
}

// 默认导出仍是 express app（supertest、api.test.js 依赖此）。
// 额外挂上 server：它是 http.createServer(app) 且已 bridgeService.init(server) 挂好 /bridge WS。
// electron 场景必须 listen 这个 server（而非对 app 重新 listen），否则新建的 server 不带 WS，
// 导致 /bridge 握手 404、插件设备连不上。
module.exports = app;
module.exports.server = server;
module.exports.freeConsole = freeConsole;
module.exports.startRuntimeServices = startRuntimeServices;
// A close event may already be draining the console and watchdog. External
// cleanup must join that sequence, not close the transports ahead of it.
module.exports.stopRuntimeServices = () => backendShutdownPromise
  ? backendShutdownPromise.then(() => runtimeServicesStopPromise)
  : stopRuntimeServices();
module.exports.shutdownBackend = shutdownBackend;
module.exports.BRIDGE_INTERNAL_HEADER = BRIDGE_INTERNAL_HEADER;
