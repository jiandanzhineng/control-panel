// 启动 / 停止一次玩法。抽出来供 HTTP 路由与客户端控制（/api/client/games/:id/launch）复用，
// 保证「用户在界面点开始」与「agent 启动」走同一条路径（含远程占用登记、停本机其它载体）。
const bridgeService = require('./bridgeService');
const gameHost = require('../game-runtime/gameHostService');
const remoteSession = require('./remoteSessionService');
const gameLaunchTokenService = require('./gameLaunchTokenService');
const roomGameTrust = require('./roomGameTrust');
const localAppProcessService = require('./localAppProcessService');
const releases = require('./gameReleaseService');

async function occupyRemotePlay(id, game) {
  if (!remoteSession.isOperatorRemoteMode()) return null;
  return remoteSession.occupyPlay({ gameId: id, gameName: game?.name || game?.title || id });
}

async function releaseRemotePlay(id) {
  if (!remoteSession.isOperatorRemoteMode()) return;
  if (!remoteSession.localPlay?.()) return;
  await remoteSession.releasePlay({ gameId: id }).catch(() => {});
}

function normalizeDeviceMap(deviceMapping = {}) {
  const normalized = {};
  if (!deviceMapping || typeof deviceMapping !== 'object' || Array.isArray(deviceMapping)) return normalized;
  for (const [key, value] of Object.entries(deviceMapping)) {
    normalized[key] = Array.isArray(value) ? value : (value ? [value] : []);
  }
  return normalized;
}

/**
 * 启动一次玩法（与 POST /api/games/:id/start 同语义）。
 * @returns {Promise<object>} 路由原回包（ok/gamePath/deviceMap/params/runtime）
 */
async function startGame({
  gameId,
  deviceMapping = {},
  parameters = {},
  source = 'local',
  defer = false,
  gamePath = null,
  version = null,
  packageSha256 = null,
  release = null,
  externalUrl = null,
  agentClientId = null,
} = {}) {
  const id = String(gameId || '').trim();
  const normalizedMap = normalizeDeviceMap(deviceMapping);
  const game = id ? releases.resolveLaunch(id, { gamePath, version, packageSha256, release }) : null;

  if (id && gameHost.isHostGame(id, game)) {
    // 主控端远程：分离式游戏的逻辑必须在被控端跑（§4.5，经 /api/remote-game/command game.start），
    // 不允许在主控端本机起 HostRuntime 再隔网络驱动被控端设备。
    if (remoteSession.isOperatorRemoteMode()) {
      const error = new Error('该游戏在被控端运行，请从游戏库重新启动');
      error.code = 'REMOTE_HOST_GAME';
      throw error;
    }
    if (defer) {
      return {
        ok: true,
        deferred: true,
        version: game?.version,
        release: game?.release,
        gamePath: game?.gamePath || null,
        deviceMap: normalizedMap,
        params: parameters,
        runtime: { mode: 'host', gameId: id },
      };
    }
    await occupyRemotePlay(id, game);
    await localAppProcessService.stopAll();
    await require('./consoleHandoff').prepare({ deviceMap: normalizedMap });
    try { bridgeService.exitCurrent(); } catch (_) {}
    const started = gameHost.start({
      gameId: id,
      version: game?.version,
      packageSha256: game?.packageSha256,
      gamePath: game?.gamePath,
      release: game?.release,
      deviceMap: normalizedMap,
      params: parameters,
      source,
      agentClientId,
    });
    return {
      ok: true,
      version: game?.version,
      release: game?.release,
      gamePath: game?.gamePath || null,
      deviceMap: started.deviceMap,
      params: started.snapshot?.params || parameters,
      runtime: { mode: 'host', ...started },
    };
  }

  if (!game && !gamePath && !externalUrl) {
    const error = new Error('游戏不存在');
    error.code = 'GAME_NOT_FOUND';
    throw error;
  }
  // agent 发起的页面游戏靠启动令牌把 bridge 会话关联到 agent 限幅；
  // 未登记的外部页面签不出令牌，限幅会失效，所以 agent 只能启动已登记的游戏。
  if (agentClientId && !game?.id) {
    const error = new Error('agent 只能启动游戏库中已登记的游戏');
    error.code = 'AGENT_GAME_NOT_REGISTERED';
    throw error;
  }
  await occupyRemotePlay(id, game);
  await localAppProcessService.stopAll();
  await require('./consoleHandoff').prepare({ deviceMap: normalizedMap });
  if (game?.release) releases.resolveLocal(id, game.release, game);
  // 页面游戏云存档的 gameId 由宿主持有：签发一次启动令牌，前端拼进 iframe URL。
  // 只给已登记的游戏签令牌（未登记的外部页面不带云存档身份），与原路由一致。
  // 联机房间身份按实际启动的版本写进令牌：gameId/gameVersion 由宿主定，页面不能指定。
  // 本机离线口令权限也按实际启动的这一版清单写进令牌，换版本不会沿用另一版的权限。
  const speechCommands = Array.isArray(game?.permissions) && game.permissions.includes('speech-commands');
  const gameToken = gameLaunchTokenService.issue(game?.id, { agentClientId, room: roomGameTrust.describe(game), speechCommands });
  return {
    ok: true,
    version: game?.version,
    release: game?.release,
    gamePath: game?.gamePath || gamePath || null,
    deviceMap: normalizedMap,
    params: parameters,
    runtime: gameToken ? { mode: 'iframe', gameToken } : { mode: 'iframe' },
  };
}

/** 停当前玩法（与 POST /api/games/stop-current 同语义）。 */
async function stopCurrentPlay({ gameId = null, reason = 'explicit-exit' } = {}) {
  await releaseRemotePlay(gameId);
  await localAppProcessService.stopAll();
  const host = gameHost.stop({ reason });
  const bridge = bridgeService.exitCurrent();
  return { ...bridge, host };
}

module.exports = {
  startGame,
  stopCurrentPlay,
  normalizeDeviceMap,
};
