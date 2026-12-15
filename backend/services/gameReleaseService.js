// 游戏站、游戏库共用选版。安装记录与游玩历史分开更新，不将下载失败记成已安装。
const games = require('./gameService');
const registry = require('./gameRegistryService');
const cache = require('./gameCacheService');
const resolver = require('../game-runtime/gameCoreResolver');

function failure(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

function changed() {
  return failure('GAME_RELEASE_CHANGED', '游戏版本已变化，请重新打开配置页');
}

function unavailable() {
  return failure('GAME_CACHE_UNAVAILABLE', '需要联网下载或修复游戏，请确认网络后重试', 503);
}

function preferLocal(local, remote) {
  if (!local || (!local.cached && local.source !== 'builtin')) return false;
  if (!remote) return true;
  if (games.newerVersion(remote.version, local.version)) return false;
  return local.source === 'builtin' || local.version !== remote.version;
}

async function launchDetail(id) {
  const local = games.getGameById(id);
  // 未下载成功的新版仍可能留在离线目录，不应挡住已安装的游戏。
  const remote = await registry.getGameById(id, { freshOnly: !!local?.cached || local?.source === 'builtin' });
  return preferLocal(local, remote) ? local : remote;
}

function assertSelection(game, { version, packageSha256, gamePath } = {}) {
  if (!game || (version && game.version !== version) ||
      (packageSha256 && String(game.packageSha256).toLowerCase() !== String(packageSha256).toLowerCase()) ||
      (gamePath && game.gamePath !== gamePath)) throw changed();
}

function assertInstalled(game, expected) {
  assertSelection(game, expected);
  if (game.cached) {
    const manifest = cache.verifiedCache(game.id, game.version, game.packageSha256);
    if (!manifest) throw unavailable();
    resolver.assertCompatible(game, manifest);
  }
}

function checkBusy(id, previous, next) {
  if (!previous) return;
  const active = require('../game-runtime/gameHostService').getStatus();
  const samePath = previous.cached && previous.version === next.version;
  if ((active.running && active.gameId === id) ||
      (samePath && require('./bridgeService').getActiveSessions?.().length)) {
    throw failure('GAME_RELEASE_BUSY', '请先停止当前游戏再更新');
  }
}

function localStatus(game) {
  const builtin = game.source === 'builtin';
  const installed = builtin || !!cache.verifiedCache(game.id, game.version, game.packageSha256);
  return {
    id: game.id, version: game.version, builtin, cacheable: true, installed,
    localGamePath: installed ? game.gamePath : null,
    packageSha256: game.packageSha256 || null, needsUpdate: !installed, error: null,
  };
}

async function getStatus(id) {
  const selected = await launchDetail(id);
  if (selected?.source === 'builtin' || selected?.cached) return localStatus(selected);
  return cache.getStatus(id);
}

async function prepare(id, expected = {}) {
  const source = registry.getSource();
  const selected = await launchDetail(id);
  if (!selected) throw unavailable();
  assertSelection(selected, expected);
  if (selected.source === 'builtin' || selected.cached) {
    assertInstalled(selected, expected);
    return localStatus(selected);
  }

  let installed;
  try {
    if (registry.getSource() !== source) throw changed();
    installed = await cache.installEntry(selected, (manifest, dir) => {
      if (registry.getSource() !== source) throw changed();
      resolver.assertCompatible(selected, manifest, dir);
      checkBusy(id, games.getGameById(id), selected);
    });
  } catch (error) {
    if (error.status === 400 || error.status === 409) throw error;
    throw unavailable();
  }
  if (registry.getSource() !== source) throw changed();
  assertSelection(installed, {
    version: selected.version, packageSha256: selected.packageSha256,
  });
  const manifest = cache.verifiedCache(id, installed.version, installed.packageSha256);
  if (!manifest) throw unavailable();
  const entry = {
    ...manifest, gamePath: installed.localGamePath, externalUrl: selected.externalUrl,
    packageSha256: installed.packageSha256, origin: 'remote', cached: true,
  };
  resolver.assertCompatible({ ...entry, runtime: selected.runtime }, manifest);
  // 不把一个刚下载好的包切入正在运行的同名游戏。
  const current = games.getGameById(id);
  if (current?.cached && current.gamePath === entry.gamePath && current.packageSha256 === entry.packageSha256) return installed;
  checkBusy(id, current, entry);
  const saved = games.saveInstalledGame(entry);
  assertSelection(saved, entry);
  resolver.clearCache();
  return installed;
}

module.exports = { getStatus, prepare, launchDetail, assertInstalled };
