// Registry discovery, a persistent local selection and an immutable launch identity are separate.
const semver = require('semver');
const games = require('./gameService');
const registry = require('./gameRegistryService');
const cache = require('./gameCacheService');
const config = require('./gameConfigService');
const resolver = require('../game-runtime/gameCoreResolver');
const { isSha256 } = require('./gameCacheIntegrity');
const { withPlayI18n } = require('../utils/playI18n');
const installing = new Set();

const failure = (code, message, status = 409, details) => Object.assign(new Error(message), { code, status, details });
const changed = () => failure('GAME_RELEASE_CHANGED', '游戏版本或来源已变化，请重新选择游戏版本');
const unavailable = () => failure('GAME_CACHE_UNAVAILABLE', '所选游戏包不完整，请手动重新安装或切换版本', 503);
const busy = () => failure('GAME_RELEASE_BUSY', '请先停止当前游戏再更新');

function normalizeRelease(value) {
  if (typeof value === 'string' && value.length <= 4096) {
    try { value = JSON.parse(value); } catch (_) { throw changed(); }
  }
  if (!value || typeof value.version !== 'string' || !semver.valid(value.version)) throw changed();
  if (value.kind === 'builtin') return { kind: value.kind, version: value.version };
  const { kind, version, registrySource, packageSha256 } = value;
  if (kind !== 'cache' && kind !== 'registry' || !isSha256(packageSha256) ||
      (kind === 'registry' && !registrySource) ||
      (registrySource != null && (typeof registrySource !== 'string' || !/^https?:\/\//i.test(registrySource)))) throw changed();
  return { kind, version, packageSha256: packageSha256.toLowerCase(), registrySource: registrySource ?? null };
}

function sameRelease(a, b) {
  return !!a && !!b && a.kind === b.kind && a.version === b.version &&
    (a.packageSha256 ?? null) === (b.packageSha256 ?? null) && (a.registrySource ?? null) === (b.registrySource ?? null);
}

function matchesFields(game, { version, packageSha256, gamePath } = {}) {
  return !!game && (!version || game.version === version) && (!gamePath || game.gamePath === gamePath) &&
    (!packageSha256 || (isSha256(packageSha256) && game.packageSha256 === packageSha256.toLowerCase()));
}

function legacyRelease(game) {
  return { kind: 'cache', version: game.version, packageSha256: game.packageSha256.toLowerCase(), registrySource: null };
}

function localCandidates(id) {
  const current = games.getGameById(id);
  const state = games.getReleaseState(id);
  return { current, previous: state?.previous || null, known: state?.known || [], builtin: games.getBuiltinGame(id) };
}

function materialize(game, manifest) {
  const { id, version, release, gamePath, registrySource, packageSha256, official, test, minClientVersion, releaseNotes } = game;
  const title = manifest.title || id;
  return withPlayI18n({
    id, version, release, gamePath, registrySource, packageSha256, official: official === true,
    test: test === true || (test == null && manifest.test === true),
    minClientVersion, releaseNotes, title, name: title, description: manifest.description || '', howTo: manifest.howTo || '',
    source: 'saved', origin: 'remote', type: 'html', cached: true, localGamePath: gamePath, externalUrl: game.externalUrl,
    devices: manifest.devices || [], params: manifest.params || [], models: manifest.models || [],
    permissions: manifest.permissions || [], allowedOrigins: manifest.allowedOrigins || [],
    runtime: manifest.runtime, core: manifest.core, category: manifest.category, tags: manifest.tags || [],
    lastPlayed: null, playCount: 0,
    ...(game.release?.registrySource == null && { lastPlayed: game.lastPlayed || null, playCount: game.playCount || 0,
      lastDeviceMap: game.lastDeviceMap || {}, lastParams: game.lastParams || {} }),
    ...config.getReleasePlay(id, release),
  }, manifest);
}

function migrateBuiltinUpgrade(builtin, saved) {
  const evidence = registry.getBuiltinUpgradeEvidence(saved);
  if (!evidence || !registry.meetsClientVersion(evidence.minClientVersion)) return null;
  const { id, version } = saved;
  const release = { kind: 'cache', version, registrySource: evidence.registrySource, packageSha256: saved.packageSha256.toLowerCase() };
  const entry = { ...saved, ...evidence, release, packageSha256: release.packageSha256 };
  try {
    const manifest = cache.verifyBuiltinUpgrade(entry, (verified, dir) => {
      if (!registry.meetsClientVersion(verified.minClientVersion)) throw incompatible();
      resolver.assertCompatible(entry, verified, dir);
    });
    if (!manifest) return null;
    const game = materialize(entry, manifest);
    config.migrateReleasePlay(id, release, saved);
    setCurrent(id, game, builtin);
    return games.getReleaseState(id);
  } catch (_) {
    // Never let an unverifiable old download displace the built-in copy or block the rest of the library.
    return null;
  }
}

function assertInstalled(game, expected = {}) {
  if (!matchesFields(game, expected)) throw changed();
  if (!game.cached) return game;
  if (!registry.meetsClientVersion(game.minClientVersion)) throw incompatible();
  const entry = { ...game, registrySource: game.registrySource ?? null };
  const manifest = cache.verifiedCache(game.id, game.version, game.packageSha256, entry.registrySource) || cache.migrateLegacyCache(entry);
  if (!manifest) throw cache.needsLegacyRepair(game) ? cache.repairRequired() : unavailable();
  if (!registry.meetsClientVersion(manifest.minClientVersion)) throw incompatible();
  resolver.assertCompatible(game, manifest);
  return materialize({ ...game, release: game.release || legacyRelease(game) }, manifest);
}

function resolveLocal(id, selection, fields = {}) {
  const release = normalizeRelease(selection);
  if (release.kind === 'registry') throw changed();
  const { current, previous, known, builtin } = localCandidates(id);
  const choices = release.kind === 'builtin' ? [builtin, current] : [current, previous, ...known];
  for (let game of choices) {
    if (!game) continue;
    if (!game.release && game.cached && isSha256(game.packageSha256)) game = { ...game, release: legacyRelease(game) };
    if (!sameRelease(game.release, release)) continue;
    // The built-in id is reserved even when hidden, and an old unscoped cache cannot replace it.
    if (release.kind === 'cache' && games.isBuiltinId(id) && !game.official) throw changed();
    return assertInstalled(game, fields);
  }
  throw changed();
}

function resolveLaunch(id, expected = {}) {
  if (expected.release != null) return resolveLocal(id, expected.release, expected);
  const game = games.getGameById(id);
  if (game?.cached || expected.packageSha256 || String(expected.gamePath || '').startsWith('/games/cache/') ||
      (expected.version && game) || (game?.release && expected.gamePath)) return assertInstalled(game, expected);
  return game;
}

function compatibleLocal(game) {
  if (!game?.release && !game?.cached) return null;
  try { return assertInstalled(game); } catch (_) { return null; }
}

function related(current, remote) {
  if (!current || !remote) return false;
  if (current.source === 'builtin') return remote.official;
  return current.cached && (current.registrySource === remote.registrySource ||
    (current.registrySource == null && remote.registrySource === registry.getSource() && !!registry.getCachedPackage(current)));
}

function websiteLocal(game) {
  return game?.source === 'builtin' || game?.registrySource === registry.DEFAULT_SOURCE;
}

async function launchDetail(id) {
  const local = games.getGameById(id);
  // Website and legacy quick-start entry: use the installed selection, never the current online
  // recommendation. The first launch of an uninstalled website game can still offer installation.
  if (websiteLocal(local)) return compatibleLocal(local) || local;
  return registry.getGameById(id, { officialOnly: true });
}

function privileges(game) {
  const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
  return new Set([...strings(game?.permissions),
    ...strings(game?.allowedOrigins).map((origin) => `origin:${origin}`),
    ...(game?.runtime === 'host' ? ['runtime:host'] : []),
    ...(Array.isArray(game?.devices) ? game.devices.flatMap((role) => strings(role?.capabilities)
      .map((capability) => `device:${capability}`)) : []),
  ]);
}

function permissionChanges(from, to) {
  const previous = privileges(from);
  const next = privileges(to);
  return { added: [...next].filter((p) => !previous.has(p)).sort(), removed: [...previous].filter((p) => !next.has(p)).sort() };
}

function incompatible() {
  return failure('GAME_RUNTIME_INCOMPATIBLE', '游戏与当前客户端不兼容，请更新客户端');
}

function localStatus(game) {
  return {
    id: game.id, version: game.version, builtin: game.source === 'builtin', installed: true, cacheable: true,
    localGamePath: game.gamePath, packageSha256: game.packageSha256 || null, needsUpdate: false, error: null,
    game, release: game.release,
  };
}

async function getStatus(id, { force = false, officialOnly = false } = {}) {
  const catalog = await registry.listForClient({ force, officialOnly });
  const candidates = localCandidates(id);
  const current = !officialOnly || websiteLocal(candidates.current) ? compatibleLocal(candidates.current) : null;
  const previous = !officialOnly || websiteLocal(candidates.previous) ? compatibleLocal(candidates.previous) : null;
  const builtin = compatibleLocal(candidates.builtin);
  const remote = catalog.games.find((row) => row.id === id);
  if (!remote && !current && !builtin && !previous && !candidates.current?.cached) {
    throw failure('GAME_CACHE_GAME_NOT_FOUND', '远程仓库无此游戏', 404);
  }
  const baseline = current || builtin;
  const changes = permissionChanges(related(baseline, remote) ? baseline : null, remote);
  const conflict = !!(remote?.cacheable && candidates.current?.cached &&
    (!related(candidates.current, remote) || (candidates.current.version === remote.version &&
      candidates.current.packageSha256 !== remote.packageSha256)));
  const latest = remote ? { ...remote, conflict, permissionChanges: changes,
    requiresPermissionConsent: !!baseline && (changes.added.length > 0 || changes.removed.length > 0) } : null;
  const hasUpdate = !!(baseline && remote?.cacheable && related(baseline, remote) && games.newerVersion(remote.version, baseline.version));
  return { ...(baseline ? localStatus(baseline) : {
    id, version: remote?.version || candidates.current?.version, installed: false, builtin: false,
    localGamePath: null, cacheable: !!remote?.cacheable, packageSha256: remote?.packageSha256 || null,
    error: candidates.current?.cached ? unavailable().message : null,
  }), current: current || (officialOnly ? builtin : null), previous, builtin, latest, hasUpdate,
  automaticAllowed: !games.getReleaseState(id)?.pinned,
  needsUpdate: hasUpdate || (!baseline && !!remote?.cacheable), registryStale: catalog.stale,
  registrySource: catalog.source, officialSource: catalog.officialSource };
}

function isGameRunning(id) {
  const active = require('../game-runtime/gameHostService').getStatus();
  if ((active.sessionId || active.active || active.running) && active.gameId === id) return true;
  // An untagged bridge session cannot be mapped safely to an id; conservatively defer updates.
  const resolve = require('./gameLaunchTokenService').resolve;
  return !!require('./bridgeService').getActiveSessions?.().some((session) => {
    const runningId = resolve(session.gameToken);
    return !runningId || runningId === id;
  });
}

function setCurrent(id, game, previous, pinned = false) {
  const strip = ({ previous: _p, lastParams: _lp, lastDeviceMap: _lm, ...value }) => value;
  const known = [];
  for (const candidate of [game, previous, ...(games.getReleaseState(id)?.known || [])]) {
    if (candidate?.cached && !known.some((row) => sameRelease(row.release, candidate.release))) known.push(strip(candidate));
  }
  games.setReleaseState(id, { current: strip(game), previous: previous && previous.gamePath !== game.gamePath ? strip(previous) : null,
    known, pinned });
  resolver.clearCache();
}

function select(id, { release } = {}) {
  const game = resolveLocal(id, release);
  const { current: selected, previous } = localCandidates(id);
  const current = compatibleLocal(selected);
  setCurrent(id, game, sameRelease(current?.release, game.release) ? compatibleLocal(previous) : current, true);
  return localStatus(game);
}

// Called only by an actual launch, never by catalog refresh or installation. Do not retry the
// launch with another version's parameters, or undo a newer selection made during configuration.
function recoverFailedCore(game, error) {
  if (game?.release?.kind !== 'cache') return error;
  const state = games.getReleaseState(game.id);
  if (!sameRelease(state?.current?.release, game.release)) return error;
  const builtin = games.getBuiltinGame(game.id);
  const previous = state.previous?.cached && state.previous.registrySource === game.registrySource
    ? compatibleLocal(state.previous) : null;
  const restored = previous || (game.official && builtin);
  if (!restored || sameRelease(restored.release, game.release)) return error;
  const known = (state.known || []).filter((row) => !sameRelease(row.release, game.release));
  games.setReleaseState(game.id, {
    current: restored, previous: previous ? builtin : null, known, pinned: true,
  });
  resolver.clearCache();
  return failure('GAME_RELEASE_ROLLED_BACK',
    `游戏 ${game.version} 启动失败，已恢复到 ${restored.version}，请重新打开配置页再启动`);
}

function forgetCache(id, version) {
  const state = games.getReleaseState(id);
  if (!state) return;
  const removed = (row) => row?.cached && row.version === version;
  const previous = removed(state.previous) ? null : state.previous;
  const current = removed(state.current) ? compatibleLocal(previous) || games.getBuiltinGame(id) : state.current;
  games.setReleaseState(id, current ? { current, previous: current === previous ? null : previous,
    known: (state.known || []).filter((row) => !removed(row)), pinned: state.pinned } : null);
}

function savePlayed(id, body) {
  if (typeof id !== 'string' || !id) throw changed();
  const game = resolveLocal(id, body.release);
  return { ...game, ...config.saveReleasePlay(id, game.release, body) };
}

function assertPermissionPolicy(current, remote, manifest, options) {
  const { automatic, acceptPermissions, acceptedPermissions, release } = options;
  // Be conservative if registry already advertises a new permission; also check the actual ZIP
  // before promotion. Registry metadata must never hide permissions of the verified package.
  const base = related(current, remote) ? current : null;
  const declared = permissionChanges(base, remote);
  const actual = manifest ? permissionChanges(base, manifest) : declared;
  const added = [...new Set([...declared.added, ...actual.added])].sort();
  const removed = [...new Set([...declared.removed, ...actual.removed])].sort();
  const acknowledged = new Set(Array.isArray(acceptedPermissions) ? acceptedPermissions : []);
  if ((current || automatic) && (added.length || removed.length) &&
      (automatic || acceptPermissions !== true || !release || [...added, ...removed].some((p) => !acknowledged.has(p)))) {
    throw failure('GAME_PERMISSION_CONSENT_REQUIRED', '游戏权限有变更，请确认后手动更新', 409,
      { addedPermissions: added, removedPermissions: removed });
  }
}

function checkInstallPolicy(id, current, remote, options, original) {
  if (!remote.compatible) throw incompatible();
  if (current && !related(current, remote)) {
    throw failure('GAME_RELEASE_CONFLICT', '本机游戏与站点版本不属于同一来源', 409);
  }
  if (current?.cached && current.version === remote.version && current.packageSha256 !== remote.packageSha256) {
    throw failure('GAME_RELEASE_CONFLICT', '游戏站发布了同版本、不同摘要的游戏包', 409);
  }
  if (current && games.newerVersion(current.version, remote.version)) throw changed();
  if (options.automatic && (!current || !games.newerVersion(remote.version, current.version))) {
    throw failure('GAME_AUTO_UPDATE_NOT_ALLOWED', '仅已安装游戏可自动升级');
  }
  if (options.automatic && (current?.test || remote.test)) {
    throw failure('GAME_AUTO_UPDATE_NOT_ALLOWED', '测试游戏只能手动更新');
  }
  if (options.automatic && games.getReleaseState(id)?.pinned) {
    throw failure('GAME_AUTO_UPDATE_NOT_ALLOWED', '本机已固定版本，请手动选择更新');
  }
  if (original && !sameRelease(current?.release, original.release)) throw changed();
  if (isGameRunning(id)) throw busy();
}

async function legacyRepair(id, game) {
  const repaired = compatibleLocal(game);
  if (repaired) return localStatus(repaired);
  const source = registry.getSource();
  if (game.registrySource && game.registrySource !== source) throw changed();
  if (!cache.needsLegacyRepair(game) && !game.release) throw unavailable();
  await registry.loadRegistry({ retryStale: true });
  if (registry.getSource() !== source) throw changed();
  try {
    await cache.repairLegacyCache(game, (manifest, dir) => {
      if (registry.getSource() !== source) throw changed();
      if (isGameRunning(id)) throw busy();
      resolver.assertCompatible(game, manifest, dir);
    });
  } catch (error) {
    if (error.status === 409) throw error;
    throw cache.repairRequired();
  }
  resolver.clearCache();
  return localStatus(assertInstalled(game));
}

async function prepare(id, options = {}) {
  const requested = options.release == null ? null : normalizeRelease(options.release);
  if (options.automatic && requested?.kind !== 'registry') throw failure('GAME_AUTO_UPDATE_NOT_ALLOWED', '自动更新必须指定发行包');
  if (requested && requested.kind !== 'registry') return localStatus(resolveLocal(id, requested));
  const lock = id.toLowerCase();
  if (installing.has(lock)) throw busy();
  installing.add(lock);
  try { return await preparePackage(id, options, requested); }
  finally { installing.delete(lock); }
}

async function preparePackage(id, options, requested) {
  const candidates = localCandidates(id);
  const local = candidates.current;
  const specified = options.version || options.packageSha256 || options.gamePath;
  // Legacy prepare versions remain supported separately; the fixed-release protocol never repairs on read.
  if (!requested && !options.websiteInstall && local?.source === 'builtin' && (!specified || matchesFields(local, options))) return localStatus(local);
  if (!requested && !options.websiteInstall && local?.cached && (!specified || matchesFields(local, options))) {
    const available = compatibleLocal(local);
    if (available) return localStatus(available);
    if (cache.needsLegacyRepair(local)) return legacyRepair(id, local);
  }

  const officialOnly = requested?.registrySource === registry.DEFAULT_SOURCE || (!!options.websiteInstall && !requested && !specified);
  const source = registry.getSource();
  const remote = await registry.getGameById(id, { retryStale: true, officialOnly, freshOnly: !!options.automatic });
  if (registry.getSource() !== source) throw changed();
  if (!remote && options.websiteInstall && websiteLocal(local)) {
    const available = compatibleLocal(local);
    if (available) return localStatus(available);
  }
  if (!remote) throw requested || specified ? changed() : unavailable();
  if (requested ? !sameRelease(remote.release, requested) : !matchesFields(remote, options)) throw changed();
  if (!remote.cacheable || !semver.valid(remote.version)) throw failure('GAME_CACHE_NOT_CACHEABLE', '该游戏未提供完整缓存包', 400);
  const current = (local?.cached || local?.source === 'builtin') ? compatibleLocal(local) || local : null;
  if (options.websiteInstall && websiteLocal(local) && local?.source === 'builtin' && !games.newerVersion(remote.version, local.version)) {
    return localStatus(local);
  }
  const originalState = JSON.stringify(candidates.current?.release ?? null);
  function validate(manifest, dir) {
    if (registry.getSource() !== source) throw changed();
    const now = localCandidates(id);
    if (JSON.stringify(now.current?.release ?? null) !== originalState) throw changed();
    if ([now.current, now.previous, ...now.known].some((row) => row?.cached && row.version === remote.version &&
        (row.packageSha256 !== remote.packageSha256 || (row.registrySource && row.registrySource !== remote.registrySource)))) {
      throw failure('GAME_RELEASE_CONFLICT', '本机已登记同版本但摘要或来源不同的游戏包');
    }
    const candidate = compatibleLocal(now.current);
    const baseline = candidate || (now.current?.cached ? now.current : null);
    if (options.automatic && !candidate) throw failure('GAME_AUTO_UPDATE_NOT_ALLOWED', '仅已验证的本机游戏可自动升级');
    checkInstallPolicy(id, baseline, remote, options, current);
    assertPermissionPolicy(current, remote, manifest, options);
    if (manifest) {
      if (!registry.meetsClientVersion(manifest.minClientVersion)) throw incompatible();
      resolver.assertCompatible(remote, manifest, dir);
    }
  }
  validate();
  let installed;
  const legacy = cache.needsLegacyRepair({ ...remote, registrySource: null });
  try {
    installed = await cache.installEntry(remote, validate, { immutable: true });
  } catch (error) {
    if (error.status === 400 || error.status === 409) throw error;
    if (legacy) throw cache.repairRequired();
    throw unavailable();
  }
  const manifest = cache.verifiedCache(id, installed.version, installed.packageSha256, remote.registrySource);
  if (!manifest) throw unavailable();
  const game = materialize({ ...remote, release: { ...remote.release, kind: 'cache' }, gamePath: installed.localGamePath }, manifest);
  // Install requests for an identical already-selected package need not rewrite the pointer or history.
  if (sameRelease(games.getGameById(id)?.release, game.release)) return localStatus(game);
  validate(manifest, cache.gameCacheDir(id, game.version));
  setCurrent(id, game, current);
  return localStatus(game);
}

module.exports = { getStatus, prepare, launchDetail, assertInstalled, resolveLocal, resolveLaunch, select, savePlayed,
  forgetCache, isGameRunning, migrateBuiltinUpgrade, recoverFailedCore };
