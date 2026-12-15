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

async function launchDetail(id, { local = games.getGameById(id), retryStale = false } = {}) {
  // 未下载成功的新版仍可能留在离线目录，不应挡住已安装的游戏。
  const remote = await registry.getGameById(id, {
    freshOnly: !!local?.cached || local?.source === 'builtin', retryStale,
  });
  return preferLocal(local, remote) ? local : remote;
}

function matchesSelection(game, { version, packageSha256, gamePath } = {}) {
  return !!game && (!version || game.version === version) && (!gamePath || game.gamePath === gamePath)
    && (!packageSha256 || String(game.packageSha256).toLowerCase() === String(packageSha256).toLowerCase());
}

function assertSelection(game, expected) {
  if (!matchesSelection(game, expected)) throw changed();
}

function assertInstalled(game, expected) {
  assertSelection(game, expected);
  if (game.cached) {
    const manifest = cache.verifiedCache(game.id, game.version, game.packageSha256) || cache.migrateLegacyCache(game);
    if (!manifest) throw cache.needsLegacyRepair(game) ? cache.repairRequired() : unavailable();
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

function localStatus(game, manifest) {
  const builtin = game.source === 'builtin';
  const installed = builtin || !!manifest;
  return {
    id: game.id, version: game.version, builtin, cacheable: true, installed,
    localGamePath: installed ? game.gamePath : null,
    packageSha256: game.packageSha256 || null, needsUpdate: !installed,
    error: !installed && cache.needsLegacyRepair(game) ? cache.repairRequired().message : null,
  };
}

async function getStatus(id) {
  const selected = await launchDetail(id);
  if (selected?.source === 'builtin') return localStatus(selected);
  if (selected?.cached) {
    const manifest = cache.migrateLegacyCache(selected) || cache.verifiedCache(id, selected.version, selected.packageSha256);
    return localStatus(selected, manifest);
  }
  return cache.getStatus(id);
}

async function prepareLocal(game, source, manifest) {
  if (game.source === 'builtin') return localStatus(game);
  manifest ||= cache.migrateLegacyCache(game) || cache.verifiedCache(game.id, game.version, game.packageSha256);
  if (!manifest) {
    if (!cache.needsLegacyRepair(game)) throw unavailable();
    try {
      await cache.repairLegacyCache(game, (original, dir) => {
        if (registry.getSource() !== source) throw changed();
        resolver.assertCompatible(game, original, dir);
        const current = games.getGameById(game.id);
        assertSelection(current, game);
        checkBusy(game.id, current, game);
      });
    } catch (error) {
      if (error.status === 409) throw error;
      throw cache.repairRequired();
    }
    if (registry.getSource() !== source) throw changed();
    assertSelection(games.getGameById(game.id), game);
    resolver.clearCache();
    manifest = cache.verifiedCache(game.id, game.version, game.packageSha256);
    if (!manifest) throw cache.repairRequired();
  }
  resolver.assertCompatible(game, manifest);
  return localStatus(game, manifest);
}

async function prepare(id, expected = {}) {
  const source = registry.getSource();
  const local = games.getGameById(id);
  const legacy = !!local?.cached && cache.needsLegacyRepair(local);
  // 已指定旧版时原地修复，不因仓库上架新版而改变配置对应的版本或摘要。
  const pinnedLegacy = legacy && (expected.version || expected.packageSha256 || expected.gamePath)
    && matchesSelection(local, expected);
  let selected;
  if (pinnedLegacy) {
    // 先看同源历史清单，只有缺可信材料才等待仓库；联网重试可跳过陈旧的缓存 TTL。
    const manifest = cache.migrateLegacyCache(local);
    if (manifest) return prepareLocal(local, source, manifest);
    await registry.loadRegistry({ retryStale: true });
    selected = games.getGameById(id);
    assertSelection(selected, local);
  } else {
    const retryStale = legacy || (!local?.cached && local?.source !== 'builtin');
    selected = await launchDetail(id, { local, retryStale });
  }
  if (registry.getSource() !== source) throw changed();
  if (!selected) throw unavailable();
  assertSelection(selected, expected);
  if (selected.source === 'builtin' || selected.cached) {
    return prepareLocal(selected, source);
  }

  const repairingRemote = cache.needsLegacyRepair(selected);
  let installed;
  try {
    if (registry.getSource() !== source) throw changed();
    installed = await cache.installEntry(selected, (manifest, dir) => {
      if (registry.getSource() !== source) throw changed();
      resolver.assertCompatible(selected, manifest, dir);
      checkBusy(id, games.getGameById(id), selected);
    });
  } catch (error) {
    if (repairingRemote && error.status !== 409) throw cache.repairRequired();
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
