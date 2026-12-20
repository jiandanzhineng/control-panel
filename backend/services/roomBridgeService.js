// 游戏页 ⇄ 后端房间服务的通道：/bridge/room WebSocket（room-sdk.js 连这里）。
// 访问控制比 /bridge 更严：必须带 Electron / vite 代理加的内部头，且 Origin 是控制台自身；
// 本地开发模式放行的外部来源（externalGameAccessService）、已授权浏览器 origin 都不放行。
// 游戏身份只认启动令牌里的 room 条目（roomGameTrust 在启动时判定）。
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { BRIDGE_INTERNAL_HEADER } = require('../constants/bridgeAccess');
const { getTrustedBrowserOrigins, normalizeOrigin } = require('../middleware/browserApiAccess');
const gameLaunchTokenService = require('./gameLaunchTokenService');
const roomGameTrust = require('./roomGameTrust');
const wsUpgradeRouter = require('./wsUpgradeRouter');

const ROOM_WS_PATH = '/bridge/room';
// 远大于 64 KiB 的消息上限：页面侧已先行拦截，这里只防滥用（超出会断开通道）
const MAX_FRAME_BYTES = 1024 * 1024;
const SDK_FILE = path.join(__dirname, '..', 'public', 'room-sdk.js');
const UNAVAILABLE_SCRIPT = '/* UnderSiliconRoom is not available for this page */\n';

function isConsoleOrigin(origin) {
  const normalized = normalizeOrigin(origin);
  return !!normalized && getTrustedBrowserOrigins().has(normalized);
}

/** 握手校验：内部头 + 控制台 origin。 */
function verifyRoomClient(info) {
  try {
    const req = info.req;
    if (req.headers[BRIDGE_INTERNAL_HEADER] !== '1') return false;
    return isConsoleOrigin(info.origin || req.headers.origin);
  } catch (_) {
    return false;
  }
}

function isRoomUpgradePath(url) {
  const raw = String(url || '');
  const index = raw.indexOf('?');
  return (index === -1 ? raw : raw.slice(0, index)) === ROOM_WS_PATH;
}

/** 启动令牌 → 房间身份；不受信或没声明 room 返回 null。 */
function resolveRoomIdentity(gameToken) {
  const room = gameLaunchTokenService.resolveEntry(gameToken)?.room;
  return room && room.gameId && room.gameVersion ? room : null;
}

// 网页可调的方法 → RoomPage 调用。参数一律按位置取，多余的忽略。
const METHODS = {
  create: (page, args) => page.create(args[0]),
  join: (page, args) => page.join(args[0]),
  current: (page) => page.current(),
  refresh: (page) => page.refresh(),
  activate: (page) => page.activate(),
  kick: (page, args) => page.kick(args[0]),
  leave: (page) => page.leave(),
  publishEvent: (page, args) => page.publish('event', null, args[0], args[1]),
  publishPrivate: (page, args) => page.publish('private', args[0], args[1], args[2]),
  publishCommand: (page, args) => page.publish('command', null, args[0], args[1]),
  requestSync: (page, args) => {
    const seq = args[0];
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return Promise.reject(Object.assign(new Error('lastEventSeq 须为非负整数'), { code: 'ROOM_INVALID_ARGUMENT' }));
    }
    return page.publish('command', null, 'sync.request', { lastEventSeq: seq });
  },
};

function send(ws, data) {
  try { if (ws.readyState === 1) ws.send(JSON.stringify(data)); } catch (_) { /* 已断开 */ }
}

function sendError(ws, id, error) {
  const code = typeof error?.code === 'string' && error.code.startsWith('ROOM_') ? error.code : 'ROOM_UNAVAILABLE';
  send(ws, { id, error: { code, message: error?.message || code } });
}

function handleConnection(ws, service) {
  let page = null;
  ws.on('message', async (raw) => {
    if (raw.length > MAX_FRAME_BYTES) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    const { id, action } = msg;
    if (action === 'init') {
      if (page) return send(ws, { id, result: { ready: true } });
      const identity = resolveRoomIdentity(msg.gameToken);
      if (!identity) {
        sendError(ws, id, { code: 'ROOM_FORBIDDEN', message: '当前游戏不能使用联机房间' });
        return ws.close(4003, 'room not allowed');
      }
      page = service.openPage({ ...identity, emit: (event, data) => send(ws, { event, data }) });
      return send(ws, { id, result: { ready: true } });
    }
    if (action !== 'call') return;
    if (!page) return sendError(ws, id, { code: 'ROOM_FORBIDDEN', message: '房间通道未初始化' });
    const method = Object.prototype.hasOwnProperty.call(METHODS, msg.method) ? METHODS[msg.method] : null;
    if (!method) return sendError(ws, id, { code: 'ROOM_INVALID_ARGUMENT', message: '未知方法' });
    try {
      const result = await method(page, Array.isArray(msg.args) ? msg.args : []);
      send(ws, { id, result: result === undefined ? null : result });
    } catch (error) {
      sendError(ws, id, error);
    }
  });
  ws.on('close', () => { if (page) void page.close(); });
  ws.on('error', () => {});
}

/** Referer 指向的游戏页目录是否属于一个带房间身份、仍有效的启动令牌。 */
function isRoomGamePage(referer) {
  let url;
  try { url = new URL(String(referer || '')); } catch (_) { return false; }
  if (!isConsoleOrigin(url.origin)) return false;
  const pagePath = decodeURIComponent(url.pathname);
  return gameLaunchTokenService.liveRoomEntries().some((entry) => {
    const dir = roomGameTrust.gameDirectory(entry.room.gamePath);
    return !!dir && pagePath.startsWith(dir);
  });
}

/**
 * GET /bridge-api/room-sdk.js：挂在通用 /bridge-api 静态目录之前。
 * 开发放行的外部来源拿不到（403）；其他页面拿到空脚本，只有受信的联机游戏页拿到真实脚本。
 * 真正的权限检查仍在 /bridge/room 的 init（按启动令牌）。
 */
function serveRoomSdk(req, res) {
  if (req.get(BRIDGE_INTERNAL_HEADER) !== '1') {
    res.status(403).json({ error: 'Room SDK access denied' });
    return;
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Referer');
  let allowed = false;
  try { allowed = isRoomGamePage(req.get('Referer')); } catch (_) { allowed = false; }
  if (!allowed) {
    res.send(UNAVAILABLE_SCRIPT);
    return;
  }
  fs.readFile(SDK_FILE, 'utf8', (error, text) => {
    if (error) res.status(500).send(UNAVAILABLE_SCRIPT);
    else res.send(text);
  });
}

let wss = null;

function init(server, service = require('./roomGameService')) {
  if (wss) return wss;
  wss = new WebSocketServer({ noServer: true, verifyClient: verifyRoomClient, maxPayload: MAX_FRAME_BYTES });
  wss.on('connection', (ws) => handleConnection(ws, service));
  wsUpgradeRouter.register('room', isRoomUpgradePath, (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wsUpgradeRouter.attach(server);
  return wss;
}

module.exports = {
  ROOM_WS_PATH,
  init,
  verifyRoomClient,
  isRoomUpgradePath,
  isRoomGamePage,
  serveRoomSdk,
  handleConnection,
  resolveRoomIdentity,
};
