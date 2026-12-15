const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const semver = require('semver');
const fileStorage = require('../utils/fileStorage');
const logger = require('../utils/logger');
const { withPlayI18n } = require('../utils/playI18n');

const backendRoot = path.resolve(__dirname, '..');
const projectRoot = path.resolve(backendRoot, '..');
const newGameDir = path.resolve(backendRoot, 'games');
// 老版独立核心的渲染页仍由游戏站目录维护，打包时仅带上对应页面资源。
const bundledRenderer = path.join(projectRoot, 'play-registry', 'games', 'surge-edging');
const SAVED_GAMES_KEY = 'games';
const REMOVED_BUILTIN_GAMES_KEY = 'removedBuiltinGames';
const RELEASES_KEY = 'game-local-releases';

function getGameRoot() {
  return process.env.BACKEND_GAMES_DIR
    ? path.resolve(process.env.BACKEND_GAMES_DIR)
    : newGameDir;
}

function ensureGameDir() {
  const gameRoot = getGameRoot();
  if (!fs.existsSync(gameRoot)) fs.mkdirSync(gameRoot, { recursive: true });
}

function readGames() {
  const raw = fileStorage.getItem(SAVED_GAMES_KEY);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}

function writeGames(rows) {
  fileStorage.setItem(SAVED_GAMES_KEY, JSON.stringify(rows || []));
}

function readReleaseStates() {
  try {
    const rows = JSON.parse(fileStorage.getItem(RELEASES_KEY));
    return Array.isArray(rows) ? rows : [];
  } catch (_) { return []; }
}

function getReleaseState(id) {
  return readReleaseStates().find((row) => row.id === id) || null;
}

function setReleaseState(id, state) {
  const rows = readReleaseStates().filter((row) => row.id !== id);
  if (state) rows.push({ id, ...state });
  fileStorage.setItemAtomic(RELEASES_KEY, rows);
}

function readRemovedBuiltinGameIds() {
  const raw = fileStorage.getItem(REMOVED_BUILTIN_GAMES_KEY);
  if (!raw) return [];
  try {
    const ids = JSON.parse(raw);
    return Array.isArray(ids) ? ids.map(String) : [];
  } catch (_) { return []; }
}

function markBuiltinGameRemoved(id) {
  const ids = new Set(readRemovedBuiltinGameIds());
  ids.add(String(id));
  fileStorage.setItem(REMOVED_BUILTIN_GAMES_KEY, JSON.stringify(Array.from(ids)));
}

function stableIdForPath(relPath) {
  const h = crypto.createHash('md5').update(relPath).digest('hex').slice(0, 12);
  return `game_${h}`;
}

function extractManifestFromHtml(htmlContent) {
  // 与 play-registry/scripts/build-registry.js 的正则保持一致（test/extract.test.js 双端锁定）。
  // 用 [^>]*\bid= 而非旧 [^>]+id=：后者要求 id 前至少一字符，id 写在最前时会失配。
  const m = htmlContent.match(/<script[^>]*\bid\s*=\s*["']game-manifest["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (_) { return null; }
}

function scanHtmlGames() {
  const results = [];
  const gameRoot = getGameRoot();
  const entries = fs.existsSync(gameRoot) ? fs.readdirSync(gameRoot, { withFileTypes: true }) : [];
  const folders = entries.filter((ent) => ent.isDirectory()).map((ent) => path.join(gameRoot, ent.name));
  if (!process.env.BACKEND_GAMES_DIR && !entries.some((ent) => ent.name === 'surge-edging')) {
    folders.push(bundledRenderer);
  }
  for (const dir of folders) {
    const folder = path.basename(dir);
    const indexPath = path.join(dir, 'index.html');
    if (!fs.existsSync(indexPath)) continue;
    try {
      const html = fs.readFileSync(indexPath, 'utf8');
      const manifest = extractManifestFromHtml(html);
      if (!manifest) continue;
      const gameId = manifest.id || folder;
      results.push(withPlayI18n({
        id: gameId,
        name: manifest.title || folder,
        title: manifest.title || folder,
        runtime: manifest.runtime,
        core: manifest.core,
        permissions: asArray(manifest.permissions),
        allowedOrigins: asArray(manifest.allowedOrigins),
        test: manifest.test === true || /^(qa|zz)-/i.test(gameId) || /联调|[（(]测试[)）]|测试版|\bQA\b/i.test(manifest.title || ''),
        official: true,
        category: manifest.category,
        tags: asArray(manifest.tags),
        description: manifest.description || '',
        howTo: typeof manifest.howTo === 'string' ? manifest.howTo : '',
        status: 'idle',
        type: 'html',
        gamePath: `/games/${folder}/index.html`,
        folder,
        devices: manifest.devices || [],
        params: manifest.params || [],
        models: manifest.models || [],
        version: manifest.version || '1.0.0',
        createdAt: Date.now(),
        lastPlayed: null,
      }, manifest));
    } catch (e) {
      logger.warn('Scan HTML game failed', { dir: folder, err: e?.message });
    }
  }
  return results;
}

function newerVersion(candidate, baseline) {
  return !!semver.valid(candidate) && (!semver.valid(baseline) || semver.gt(candidate, baseline));
}

function listGames() {
  const removedBuiltinIds = new Set(readRemovedBuiltinGameIds());
  const scanned = scanHtmlGames();
  const htmlGames = scanned.filter((game) => !removedBuiltinIds.has(String(game.id)));
  const byId = new Map(htmlGames.map((g) => [g.id, asBuiltin(g)]));
  const builtinIds = new Set(scanned.map((g) => g.id.toLowerCase()));
  const states = new Map(readReleaseStates().map((row) => [row.id, row]));
  for (const saved of readGames()) {
    const normalized = normalizeSavedGame(saved, { existing: saved, markPlayed: false });
    if (!normalized) continue;
    const current = byId.get(normalized.id);
    if (!current && builtinIds.has(normalized.id.toLowerCase())) continue;
    if (current) {
      if (current.source === 'builtin' && !states.has(current.id) && normalized.cached &&
          newerVersion(normalized.version, current.version)) {
        const state = require('./gameReleaseService').migrateBuiltinUpgrade(current, normalized);
        if (state) states.set(current.id, state);
      }
      const sameRelease = current.version === normalized.version && current.gamePath === normalized.gamePath;
      byId.set(normalized.id, {
        ...current,
        ...(sameRelease && { lastPlayed: normalized.lastPlayed, lastDeviceMap: normalized.lastDeviceMap,
          lastParams: normalized.lastParams, savedAt: normalized.savedAt, playCount: normalized.playCount }),
      });
    } else {
      byId.set(normalized.id, normalized);
    }
  }
  for (const { id, current, previous } of states.values()) {
    if (!current) continue;
    const baseline = htmlGames.find((row) => row.id === id);
    if (builtinIds.has(id.toLowerCase()) && (!baseline || !current.official)) continue;
    if (current.release.kind === 'builtin' && !baseline) continue;
    const game = current.release.kind === 'builtin' ? asBuiltin(baseline) : current;
    byId.set(id, { ...game, previous });
  }
  return Array.from(byId.values(), (game) => {
    const release = game.release || (game.cached && /^[a-f0-9]{64}$/i.test(game.packageSha256) ? {
      kind: 'cache', version: game.version, packageSha256: game.packageSha256.toLowerCase(), registrySource: null,
    } : null);
    return release ? { ...game, release, ...require('./gameConfigService').getReleasePlay(game.id, release) } : game;
  });
}

function asBuiltin(game) {
  return { ...game, source: 'builtin', release: { kind: 'builtin', version: game.version } };
}

function getBuiltinGame(id) {
  if (readRemovedBuiltinGameIds().includes(id)) return null;
  const game = scanHtmlGames().find((row) => row.id === id);
  return game ? asBuiltin(game) : null;
}

function isBuiltinId(id) {
  return scanHtmlGames().some((game) => game.id.toLowerCase() === id.toLowerCase());
}

function getGameById(id) {
  const games = listGames();
  return games.find((g) => g.id === id) || null;
}

function reloadGames() {
  ensureGameDir();
  const removedBuiltinIds = new Set(readRemovedBuiltinGameIds());
  const games = scanHtmlGames().filter((game) => !removedBuiltinIds.has(String(game.id)));
  return { ok: true, count: games.length, games };
}

function deleteGameById(id, { removeFile } = {}) {
  const game = getGameById(id);
  if (!game) return { ok: false, notFound: true };
  if (getReleaseState(id)) setReleaseState(id, null);
  const saved = readGames();
  const nextSaved = saved.filter((g) => g && String(g.id) !== String(id));
  if (nextSaved.length !== saved.length) writeGames(nextSaved);
  if (game.folder) markBuiltinGameRemoved(id);
  if (removeFile && game.folder) {
    const dir = path.join(getGameRoot(), game.folder);
    if (fs.existsSync(dir)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        // Packaged Electron resources may be read-only. The persisted removal marker
        // still prevents the deleted game from being rediscovered on refresh.
        logger.warn('Remove built-in game files failed; keeping game hidden', {
          id,
          dir,
          err: error?.message,
        });
      }
    }
  }
  return { ok: true };
}

function updateGameById(id, changes = {}) {
  return { ok: true };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function cleanString(value, fallback = '') {
  const s = String(value == null ? '' : value).trim();
  return s || fallback;
}

function normalizeSavedGame(input, { existing = null, markPlayed = true } = {}) {
  if (!input || typeof input !== 'object') return null;
  const externalUrl = cleanString(input.externalUrl || existing?.externalUrl);
  const gamePath = cleanString(input.gamePath || existing?.gamePath);
  const id = cleanString(input.id || existing?.id || (externalUrl ? stableIdForPath(externalUrl) : ''));
  if (!id || (!gamePath && !externalUrl)) return null;

  const now = Date.now();
  const title = cleanString(input.title || input.name || existing?.title || existing?.name, id);
  const lastDeviceMap = asObject(input.deviceMap || input.lastDeviceMap || existing?.lastDeviceMap);
  const lastParams = asObject(input.parameters || input.paramsValues || input.lastParams || existing?.lastParams);
  // 修复旧版本把代理地址、新版本号和旧缓存路径拼成一条记录的情况。
  const version = cleanString(input.version || existing?.version, '1.0.0');
  const cached = gamePath === `/games/cache/${encodeURIComponent(id)}/${encodeURIComponent(version)}/index.html`;
  const localGamePath = cached ? gamePath : '';
  const packageSha256 = cached ? cleanString(input.packageSha256) : '';

  return withPlayI18n({
    id,
    title,
    name: title,
    description: cleanString(input.description || existing?.description),
    howTo: cleanString(input.howTo || existing?.howTo),
    status: 'idle',
    type: 'html',
    source: 'saved',
    origin: cleanString(input.origin || existing?.origin, externalUrl ? 'external' : 'remote'),
    gamePath,
    externalUrl,
    cached,
    localGamePath,
    packageSha256,
    devices: asArray(input.devices || existing?.devices),
    params: asArray(input.params || existing?.params),
    version,
    runtime: input.runtime,
    models: asArray(input.models),
    permissions: asArray(input.permissions),
    test: input.test === true,
    category: cleanString(input.category),
    tags: asArray(input.tags),
    createdAt: Number(existing?.createdAt || input.createdAt || now),
    savedAt: markPlayed ? now : Number(input.savedAt || existing?.savedAt || now),
    lastPlayed: markPlayed ? now : Number(input.lastPlayed || existing?.lastPlayed || 0) || null,
    playCount: Number(existing?.playCount || input.playCount || 0) + (markPlayed ? 1 : 0),
    lastDeviceMap,
    lastParams,
  }, input.i18n || existing?.i18n);
}

function saveGame(input, markPlayed) {
  const rows = readGames();
  const idx = rows.findIndex((g) => g && String(g.id) === String(input?.id));
  const existing = idx >= 0 ? rows[idx] : null;
  const normalized = normalizeSavedGame(input, { existing, markPlayed });
  if (!normalized) {
    const error = new Error('需提供 id 以及 gamePath 或 externalUrl');
    error.code = 'INVALID_PLAYED_GAME';
    throw error;
  }
  // 游玩记录只更新历史；不允许迟到的 /played 或旧包下载把已安装版本降级。
  if (existing?.cached && (newerVersion(existing.version, normalized.version)
    || (markPlayed && existing.gamePath === normalized.gamePath && existing.version === normalized.version))) {
    if (!markPlayed) return existing;
    const history = {
      lastPlayed: normalized.lastPlayed, savedAt: normalized.savedAt, playCount: normalized.playCount,
      lastDeviceMap: normalized.lastDeviceMap, lastParams: normalized.lastParams,
    };
    Object.assign(normalized, existing, history);
  }
  if (idx >= 0) rows[idx] = normalized;
  else rows.push(normalized);
  writeGames(rows);
  return normalized;
}

module.exports = {
  listGames,
  getGameById,
  reloadGames,
  deleteGameById,
  ensureGameDir,
  updateGameById,
  savePlayedGame: (input) => saveGame(input, true),
  saveInstalledGame: (input) => saveGame(input, false),
  newerVersion,
  bundledRenderer,
  getGameRoot,
  extractManifestFromHtml,
  scanHtmlGames,
  getBuiltinGame,
  isBuiltinId,
  getReleaseState,
  setReleaseState,
};
