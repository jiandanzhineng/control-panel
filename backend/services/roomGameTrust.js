// 联机房间接口的信任规则（docs/plans/room-games.md「加载与实现」、ROOM_PROTOCOL.md 第 1 节）：
// 只给 manifest permissions 含 room、且是内置游戏或来自 game.undersilicon.cn（含其缓存）的游戏开放。
// 本地开发模式放行的外部页面、经 /games/proxy 的第三方页面、用户自己导入的游戏都不开放。
const OFFICIAL_HOST = 'game.undersilicon.cn';

function isOfficialRegistrySource(source) {
  if (typeof source !== 'string' || !source) return false;
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && url.hostname === OFFICIAL_HOST && !url.username && !url.password;
  } catch (_) {
    return false;
  }
}

function hasRoomPermission(game) {
  return Array.isArray(game?.permissions) && game.permissions.includes('room');
}

function isTrustedSource(game) {
  // 只认本机托管的游戏页（/games/... 或 /games/cache/...）；外部网址与 /games/proxy 代理页不算。
  // 官方缓存游戏的元数据里也可能带 externalUrl，所以按实际要加载的 gamePath 判断。
  if (!game || !gameDirectory(game.gamePath)) return false;
  if (game.source === 'builtin' || game.release?.kind === 'builtin') return true;
  return isOfficialRegistrySource(game.release?.registrySource ?? game.registrySource);
}

/**
 * 启动时按「实际要跑的那个版本」判定；可用时返回房间身份（写进启动令牌），否则 null。
 * gameId / gameVersion 由这里决定，页面无法指定。
 */
function describe(game) {
  if (!hasRoomPermission(game) || !isTrustedSource(game)) return null;
  const gameId = typeof game.id === 'string' ? game.id : '';
  const gameVersion = typeof game.version === 'string' && game.version ? game.version : '';
  if (!gameId || !gameVersion) return null;
  const gamePath = typeof game.gamePath === 'string' ? game.gamePath : '';
  return { gameId, gameVersion, gamePath };
}

/** 游戏页所在目录（用于按 Referer 判断 room-sdk.js 的请求方）；非本机托管返回空串。 */
function gameDirectory(gamePath) {
  const value = String(gamePath || '').split(/[?#]/)[0];
  if (!value.startsWith('/games/') || value.startsWith('/games/proxy/')) return '';
  const index = value.lastIndexOf('/');
  return index > 0 ? value.slice(0, index + 1) : '';
}

module.exports = {
  OFFICIAL_HOST,
  isOfficialRegistrySource,
  hasRoomPermission,
  isTrustedSource,
  describe,
  gameDirectory,
};
