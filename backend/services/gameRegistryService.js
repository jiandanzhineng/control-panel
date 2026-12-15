// gameRegistryService.js — 远程游戏仓库（play-registry）的拉取、缓存、解析、版本比对。
//
// 设计要点（见 control-panel 仓 plan）：
//  - 源 URL：env GAME_REGISTRY_URL > fileStorage['game-registry-source'] > DEFAULT_SOURCE
//  - 双层缓存：内存(TTL 60s) + fileStorage 持久(断网降级，标 stale:true)
//  - 每条游戏的 gamePath 预解析成 /games/proxy/<proto>/<host><pathname>，复用 gameProxy 语义
//  - 版本比对用 semver；远程为权威源，本地 backend/games 为离线兜底
const semver = require('semver');
const fileStorage = require('../utils/fileStorage');
const logger = require('../utils/logger');
const gameService = require('./gameService');
const { withPlayI18n } = require('../utils/playI18n');

const SOURCE_KEY = 'game-registry-source';
const CACHE_KEY = 'game-registry-cache';
const CACHE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const KNOWN_SCHEMA_VERSION = 2;
const PACKAGE_HISTORY_LIMIT = 128;

// 默认源：play-registry 的 OSS/CDN 站点（同一产物也会部署到 GitHub Pages）。
// 可被 env GAME_REGISTRY_URL 或 fileStorage['game-registry-source'] 覆盖。
const DEFAULT_SOURCE = 'https://game.undersilicon.cn/registry.json';

let memCache = null; // { source, fetchedAt, data, stale, schemaWarning }
let inFlight = null; // { source, promise }，只有当前请求可以更新两层缓存

function getSource() {
  if (process.env.GAME_REGISTRY_URL) return process.env.GAME_REGISTRY_URL;
  const stored = fileStorage.getItem(SOURCE_KEY);
  if (stored) {
    try { const o = JSON.parse(stored); if (o && o.url) return o.url; } catch (_) {}
    return String(stored);
  }
  return DEFAULT_SOURCE;
}

function setSource(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('源 URL 必须是 http(s)');
  fileStorage.setItem(SOURCE_KEY, JSON.stringify({ url, updatedAt: Date.now() }));
  memCache = null; // 换源立即失效缓存
  inFlight = null;
  return getSource();
}

function readPersistentCache(source) {
  const raw = fileStorage.getItem(CACHE_KEY);
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    return o?.source === source && Array.isArray(o.data?.games) ? o : null;
  } catch (_) { return null; }
}

function packageKey({ id, version, packageSha256 } = {}) {
  if (typeof id !== 'string' || typeof version !== 'string' ||
      typeof packageSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(packageSha256)) return null;
  return JSON.stringify([id, version, packageSha256.toLowerCase()]);
}

const hasInventory = ({ files }) => files !== undefined && (!Array.isArray(files) || files.length > 0);
const historyOf = (snapshot) => Array.isArray(snapshot?.packageHistory) ? snapshot.packageHistory : [];

function rememberPackages(previous) {
  const packages = new Map();
  for (const row of [...(previous?.data.games || []), ...historyOf(previous)]) {
    if (!row) continue;
    const key = packageKey(row);
    if (!key) continue;
    const { id, version, packageSha256, packageUrl, files } = row;
    const newer = packages.get(key);
    if (!newer) {
      packages.set(key, { id, version, packageSha256, packageUrl, files });
    } else {
      newer.packageUrl ||= packageUrl;
      if (!hasInventory(newer) && hasInventory(row)) newer.files = files;
    }
  }
  return [...packages.values()].slice(0, PACKAGE_HISTORY_LIMIT);
}

// 已持久化的 registry 沿用离线目录的信任边界；不从解压目录读取清单、包 URL 或历史记录。
function getCachedPackage(game) {
  const key = packageKey(game);
  if (!key) return null;
  const source = getSource();
  const snapshot = memCache?.source === source ? memCache : readPersistentCache(source);
  const matches = [...(snapshot?.data.games || []), ...historyOf(snapshot)]
    .filter((row) => row && packageKey(row) === key);
  if (!matches.length) return null;
  return {
    id: game.id, version: game.version, packageSha256: game.packageSha256,
    packageUrl: matches.find((row) => row.packageUrl)?.packageUrl,
    files: matches.find(hasInventory)?.files,
  };
}

function emptyRegistry(source, error) {
  return { source, fetchedAt: 0, data: { games: [] }, stale: true, schemaWarning: null, error };
}

// entry.path(相对 registryUrl) → 面板 gameProxy 前缀路径 + 绝对外部 URL
function resolveGamePath(entry, registryUrl) {
  const abs = new URL(entry.path, registryUrl);
  const proto = abs.protocol.replace(':', '');
  const proxyPath = `/games/proxy/${proto}/${abs.host}${abs.pathname}`;
  return { gamePath: proxyPath, externalUrl: `${abs.origin}${abs.pathname}` };
}

function normalizeV2Fields(entry) {
  return {
    allowedOrigins: Array.isArray(entry.allowedOrigins) ? entry.allowedOrigins : [],
    files: Array.isArray(entry.files) ? entry.files : [],
  };
}

async function fetchRegistry(source, signal) {
  const resp = await fetch(source, { redirect: 'follow', signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data || !Array.isArray(data.games)) throw new Error('registry.json 缺少 games 数组');
  return data;
}

async function fetchFresh(source) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('timeout'));
      controller.abort();
    }, FETCH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([fetchRegistry(source, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// 拉取（带缓存）。force=true 跳过内存 TTL。
async function loadRegistry({ force = false, retryStale = false } = {}) {
  const source = getSource();
  if (!force && memCache?.source === source && !(retryStale && memCache.stale)
      && (Date.now() - memCache.fetchedAt) < CACHE_TTL_MS) {
    return memCache;
  }
  if (!force && inFlight?.source === source) return inFlight.promise;

  const request = { source };
  inFlight = request;
  request.promise = refreshRegistry(request).finally(() => {
    if (inFlight === request) inFlight = null;
  });
  return request.promise;
}

async function refreshRegistry(request) {
  const { source } = request;
  let data;
  let error;
  try {
    data = await fetchFresh(source);
  } catch (e) {
    error = e?.message || String(e);
  }

  // 也检查实际源，覆盖环境变量变更及 A → B → A 期间的迟到响应。
  const current = getSource();
  if (request !== inFlight || source !== current) {
    return memCache?.source === current ? memCache : emptyRegistry(current, 'registry request superseded');
  }

  const cached = memCache?.source === source ? memCache : readPersistentCache(source);
  let packageHistory = historyOf(cached);
  let fetchedAt = Date.now();
  if (!data) {
    logger.warn('Game registry fetch failed, trying cache', { source, err: error });
    if (!cached) return emptyRegistry(source, error);
    data = cached.data;
    fetchedAt = cached.fetchedAt || 0;
  } else {
    packageHistory = rememberPackages(cached);
    try {
      fileStorage.setItem(CACHE_KEY, JSON.stringify({ source, fetchedAt, data, packageHistory }));
    } catch (e) {
      logger.warn('Game registry cache write failed', { source, err: e?.message });
    }
  }
  const schemaWarning = (typeof data.schemaVersion === 'number' && data.schemaVersion > KNOWN_SCHEMA_VERSION)
    ? `仓库 schemaVersion=${data.schemaVersion} 高于面板已知 ${KNOWN_SCHEMA_VERSION}，建议升级面板`
    : null;
  memCache = { source, fetchedAt, data, packageHistory, stale: !!error, schemaWarning };
  return memCache;
}

// 新版运行与展示元数据在 manifest 中；旧条目可能直接放在顶层。
function gameForClient(entry, source) {
  const manifest = entry.manifest || {};
  return withPlayI18n({
    id: entry.id,
    title: entry.title || manifest.title || entry.id,
    description: entry.description ?? manifest.description ?? '',
    version: entry.version || manifest.version || '0.0.0',
    devices: entry.devices ?? manifest.devices ?? [],
    params: entry.params ?? manifest.params ?? [],
    runtime: manifest.runtime ?? entry.runtime,
    core: manifest.core ?? entry.core,
    howTo: manifest.howTo ?? entry.howTo ?? '',
    models: manifest.models ?? entry.models ?? [],
    permissions: manifest.permissions ?? entry.permissions ?? [],
    test: manifest.test ?? entry.test ?? false,
    category: manifest.category ?? entry.category ?? '',
    tags: manifest.tags ?? entry.tags ?? [],
    ...resolveGamePath(entry, source),
    sha256: entry.sha256,
    size: entry.size,
    packageUrl: entry.packageUrl || '',
    packageSha256: entry.packageSha256 || '',
    packageSize: Number(entry.packageSize || 0),
    cacheable: !!(entry.cacheable && entry.packageUrl && entry.packageSha256),
    ...normalizeV2Fields(entry),
    source: 'remote',
  }, manifest.i18n || entry.i18n);
}

async function listForClient({ force = false } = {}) {
  const reg = await loadRegistry({ force });
  return {
    source: reg.source,
    stale: !!reg.stale,
    fetchedAt: reg.fetchedAt,
    schemaWarning: reg.schemaWarning || null,
    error: reg.error || null,
    games: reg.data.games.map((entry) => gameForClient(entry, reg.source)),
  };
}

async function getGameById(id, options = {}) {
  const reg = await loadRegistry(options);
  const entry = reg.data.games.find((g) => g.id === id);
  if (!entry) return null;
  if (options.freshOnly && reg.stale) return null;
  return { ...gameForClient(entry, reg.source), external: true };
}

// 本地兜底 vs registry 的版本差
async function checkUpdates() {
  const reg = await loadRegistry();
  const remote = reg.data.games || [];
  const local = gameService.listGames(); // [{id, version, ...}]
  const localVer = (id) => {
    const g = local.find((x) => x.id === id);
    return (g && semver.valid(g.version)) ? g.version : null;
  };
  const out = [];
  for (const r of remote) {
    const rv = semver.valid(r.version) ? r.version : null;
    const lv = localVer(r.id);
    out.push({
      id: r.id,
      remoteVersion: rv,
      localVersion: lv,
      isNew: !lv,                 // 本地没有 = 新增游戏
      hasUpdate: !!(rv && lv && semver.gt(rv, lv)),
    });
  }
  return { source: reg.source, stale: !!reg.stale, updates: out };
}

module.exports = {
  getSource,
  setSource,
  loadRegistry,
  listForClient,
  getGameById,
  getCachedPackage,
  checkUpdates,
  resolveGamePath, // 供测试
  DEFAULT_SOURCE,
};
