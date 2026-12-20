// 本机登录会话保管箱：面板前端登录后把 JWT 寄存在后端，
// 本机数字人再来取，用来打 mimo-relay。token 不进 Git。
const fs = require('fs');
const path = require('path');

const DEFAULT_RELAY = 'https://mqtt.undersilicon.cn:8790/v1';

let memory = undefined;
// 会话变化（寄存 / 清除）订阅：联机房间据此在退出登录或换账号时自动离开。
const changeHandlers = new Set();

function onChange(handler) {
  if (typeof handler !== 'function') return () => {};
  changeHandlers.add(handler);
  return () => changeHandlers.delete(handler);
}

function emitChange(previous, next) {
  for (const handler of changeHandlers) {
    try { handler({ previous, next }); } catch (_) { /* 订阅方自己兜异常 */ }
  }
}

function filePath() {
  if (process.env.LOCAL_SESSION_PATH) {
    return path.resolve(process.env.LOCAL_SESSION_PATH);
  }
  if (process.env.BACKEND_DATA_DIR) {
    return path.join(path.resolve(process.env.BACKEND_DATA_DIR), 'local-session.json');
  }
  return path.join(path.resolve(__dirname, '..'), 'data', 'local-session.json');
}

function load() {
  if (memory !== undefined) return memory;
  try {
    memory = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
  } catch {
    memory = null;
  }
  return memory;
}

function persist(session) {
  const previous = load();
  memory = session;
  const dest = filePath();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (session) {
    fs.writeFileSync(dest, JSON.stringify(session, null, 2) + '\n', 'utf8');
  } else {
    try { fs.unlinkSync(dest); } catch { /* 没有文件也算清掉 */ }
  }
  emitChange(previous, session);
}

function deposit(token, user) {
  // nickname 给页面游戏云存档的 DeviceAPI.cloud.status() 用；上游没有就存 null。
  const nickname = typeof user?.nickname === 'string' && user.nickname ? user.nickname : null;
  persist({
    token,
    user: { id: user?.id || null, email: user?.email || null, nickname },
    depositedAt: Date.now(),
  });
  return memory;
}

function get() { return load(); }
function clear() { persist(null); }

function getRelayUrl() {
  return String(process.env.MIMO_RELAY_URL || DEFAULT_RELAY).replace(/\/+$/, '');
}

function isLoopback(req) {
  const ip = req.socket?.remoteAddress || req.ip || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === ':ffff:127.0.0.1'
    || ip === '::ffff:127.0.0.1';
}

function _resetForTests() { memory = undefined; }

module.exports = {
  deposit, get, clear, onChange, getRelayUrl, isLoopback, _resetForTests, DEFAULT_RELAY,
};
