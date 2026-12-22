// gameRegistryService.js — 远程游戏仓库（play-registry）的拉取、缓存、解析、版本比对。
//
// 设计要点（见 control-panel 仓 plan）：
//  - 源 URL：env GAME_REGISTRY_URL > fileStorage['game-registry-source'] > DEFAULT_SOURCE
//  - 双层缓存：内存(TTL 60s) + fileStorage 持久(断网降级，标 stale:true)
//  - 每条游戏的 gamePath 预解析成 /games/proxy/<proto>/<host><pathname>，复用 gameProxy 语义
//  - 目录只提供候选，不改变本机已选版本。
const semver = require('semver');
const fileStorage = require('../utils/fileStorage');
const logger = require('../utils/logger');
const gameService = require('./gameService');
const { withPlayI18n } = require('../utils/playI18n');

const SOURCE_KEY = 'game-registry-source';
const CACHE_KEY = 'game-registry-cache';
const OFFICIAL_CACHE_KEY = 'game-registry-official-cache';
const CACHE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const KNOWN_SCHEMA_VERSION = 2;
const PACKAGE_HISTORY_LIMIT = 128;

// 默认源：play-registry 的 OSS/CDN 站点（同一产物也会部署到 GitHub Pages）。
// 可被 env GAME_REGISTRY_URL 或 fileStorage['game-registry-source'] 覆盖。
const DEFAULT_SOURCE = 'https://game.undersilicon.cn/registry.json';
const CLIENT_VERSION = require('../package.json').version;
const isOfficialSource = (source) => source === DEFAULT_SOURCE;
// 与 scripts/bundle_official_games.py 的 COMMUNITY_ALLOWLIST 一致：这些社区游戏随客户端内置，
// 只有官方目录里 id 与作者都对上的条目才当作官方基线（可在线更新内置副本）。
const COMMUNITY_BASELINES = Object.freeze({ 'surge-edging': 'DK' });
const isBundledCommunity = (entry) => typeof entry?.id === 'string'
  && Object.hasOwn(COMMUNITY_BASELINES, entry.id) && entry.authorName === COMMUNITY_BASELINES[entry.id];
const CLIENT_PLATFORM = 'desktop';
const meetsClientVersion = (minimum) => minimum == null || minimum === '' ||
  (!!semver.valid(minimum) && !!semver.valid(CLIENT_VERSION) && semver.gte(CLIENT_VERSION, minimum));
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// 本端最低客户端版本：清单带 minClientVersions 对象时只看本端键（缺键视为不限），
// 忽略旧的 minClientVersion；没有这个对象才回落到 minClientVersion（旧客户端只认它）。
function clientFloor(meta) {
  if (!isPlainObject(meta)) return undefined;
  if (isPlainObject(meta.minClientVersions)) {
    const floor = meta.minClientVersions[CLIENT_PLATFORM];
    return floor == null || floor === '' ? null : floor;
  }
  return meta.minClientVersion;
}

// 站点条目：顶层与内嵌 manifest 谁带分平台对象就以谁为准，其次才是旧字段。
function entryFloor(entry) {
  const manifest = isPlainObject(entry?.manifest) ? entry.manifest : {};
  if (isPlainObject(entry?.minClientVersions)) return clientFloor(entry);
  if (isPlainObject(manifest.minClientVersions)) return clientFloor(manifest);
  return entry?.minClientVersion ?? manifest.minClientVersion;
}

const meetsClientRequirement = (meta) => meetsClientVersion(clientFloor(meta));

let memCache = null; // { source, fetchedAt, data, stale, schemaWarning }
let inFlight = null; // { source, promise }，只有当前请求可以更新两层缓存
let officialInFlight = null;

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

function readPersistentCache(source, key = CACHE_KEY) {
  const raw = fileStorage.getItem(key);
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
      packages.set(key, { id, version, packageSha256, packageUrl, files,
        official: row.official, test: row.test ?? row.manifest?.test, minClientVersion: entryFloor(row) });
    } else {
      newer.packageUrl ||= packageUrl;
      if (!hasInventory(newer) && hasInventory(row)) newer.files = files;
    }
  }
  return [...packages.values()].slice(0, PACKAGE_HISTORY_LIMIT);
}

// Only called for an exact built-in id. Old catalogs predate `official` but not the source URL.
function getBuiltinUpgradeEvidence(game) {
  const key = packageKey(game);
  if (!key) return null;
  const snapshots = [memCache, readPersistentCache(DEFAULT_SOURCE), readPersistentCache(DEFAULT_SOURCE, OFFICIAL_CACHE_KEY)];
  for (const snapshot of snapshots) {
    if (snapshot?.source !== DEFAULT_SOURCE) continue;
    const rows = [...snapshot.data.games, ...historyOf(snapshot)].filter((row) => row && packageKey(row) === key);
    if (!rows.length) continue;
    const [entry] = rows;
    if (rows.some((row) => row.official !== undefined && row.official !== true)) return null;
    return {
      registrySource: DEFAULT_SOURCE, official: true, test: entry.test ?? entry.manifest?.test,
      minClientVersion: entryFloor(entry),
      files: rows.find(hasInventory)?.files, packageUrl: rows.find((row) => row.packageUrl)?.packageUrl,
    };
  }
  return null;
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
  const resp = await fetch(source, { redirect: isOfficialSource(source) ? 'error' : 'follow', signal });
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
  if (inFlight?.source === source && (!force || inFlight.force)) return inFlight.promise;

  const request = { source, force };
  inFlight = request;
  request.promise = refreshRegistry(request).finally(() => {
    if (inFlight === request) inFlight = null;
  });
  return request.promise;
}

async function loadOfficial({ force = false } = {}) {
  if (isOfficialSource(getSource())) return loadRegistry({ force, retryStale: true });
  const cached = readPersistentCache(DEFAULT_SOURCE, OFFICIAL_CACHE_KEY);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached;
  if (officialInFlight) return officialInFlight;
  officialInFlight = (async () => {
    try {
      const data = await fetchFresh(DEFAULT_SOURCE);
      const snapshot = { source: DEFAULT_SOURCE, data, fetchedAt: Date.now() };
      try { fileStorage.setItem(OFFICIAL_CACHE_KEY, snapshot); } catch (_) { /* usable in this request */ }
      return snapshot;
    } catch (error) {
      return cached ? { ...cached, stale: true, error: error.message } : emptyRegistry(DEFAULT_SOURCE, error.message);
    }
  })().finally(() => { officialInFlight = null; });
  return officialInFlight;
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
  memCache = { source, fetchedAt, data, packageHistory, stale: !!error, schemaWarning, error };
  return memCache;
}

// 新版运行与展示元数据在 manifest 中；旧条目可能直接放在顶层。
function gameForClient(entry, source, builtinIds) {
  const manifest = entry.manifest || {};
  const version = entry.version || manifest.version || '0.0.0';
  const packageSha256 = typeof entry.packageSha256 === 'string' ? entry.packageSha256.toLowerCase() : '';
  const official = isOfficialSource(source) && (isBundledCommunity(entry) || (typeof entry.official === 'boolean' ? entry.official
    : entry.source === 'builtin' || builtinIds.has(entry.id.toLowerCase())));
  // minClientVersion 在客户端内部始终是「本端生效的最低版本」，已按 minClientVersions 解析过。
  const minClientVersion = entryFloor(entry);
  return withPlayI18n({
    id: entry.id,
    title: entry.title || manifest.title || entry.id,
    description: entry.description ?? manifest.description ?? '',
    version,
    devices: entry.devices ?? manifest.devices ?? [],
    params: entry.params ?? manifest.params ?? [],
    runtime: manifest.runtime ?? entry.runtime,
    core: manifest.core ?? entry.core,
    howTo: manifest.howTo ?? entry.howTo ?? '',
    models: manifest.models ?? entry.models ?? [],
    permissions: manifest.permissions ?? entry.permissions ?? [],
    official,
    test: typeof entry.test === 'boolean' ? entry.test : manifest.test === true,
    releaseNotes: entry.releaseNotes ?? manifest.releaseNotes,
    minClientVersion,
    compatible: meetsClientVersion(minClientVersion),
    category: manifest.category ?? entry.category ?? '',
    tags: manifest.tags ?? entry.tags ?? [],
    ...resolveGamePath(entry, source),
    sha256: entry.sha256,
    size: entry.size,
    packageUrl: entry.packageUrl || '',
    packageSha256,
    packageSize: Number(entry.packageSize || 0),
    cacheable: !!(entry.cacheable && entry.packageUrl && packageKey({ id: entry.id, version, packageSha256 })),
    ...normalizeV2Fields(entry),
    source: 'remote',
    registrySource: source,
    release: { kind: 'registry', version, packageSha256, registrySource: source },
  }, manifest.i18n || entry.i18n);
}

function clientGames(reg) {
  const builtinIds = new Map(gameService.scanHtmlGames().map((game) => [game.id.toLowerCase(), game.id]));
  const counts = new Map();
  for (const entry of reg.data.games) {
    if (typeof entry?.id !== 'string') continue;
    const key = entry.id.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return reg.data.games.flatMap((entry) => {
    if (typeof entry?.id !== 'string' || !entry.id || typeof entry.path !== 'string' ||
        counts.get(entry.id.toLowerCase()) !== 1) return [];
    try {
      const game = gameForClient(entry, reg.source, builtinIds);
      const builtinId = builtinIds.get(game.id.toLowerCase());
      return builtinId && (!game.official || game.id !== builtinId) ? [] : [game];
    } catch (_) { return []; }
  });
}

async function listForClient({ force = false, officialOnly = false } = {}) {
  const reg = await (officialOnly ? loadOfficial({ force }) : loadRegistry({ force }));
  return {
    source: reg.source,
    officialSource: isOfficialSource(reg.source),
    clientVersion: CLIENT_VERSION,
    stale: !!reg.stale,
    fetchedAt: reg.fetchedAt,
    schemaWarning: reg.schemaWarning || null,
    error: reg.error || null,
    games: clientGames(reg),
  };
}

async function getGameById(id, options = {}) {
  // The website IPC sends only an id. Do not interpret it against a selected third-party catalog.
  const reg = await (options.officialOnly ? loadOfficial(options) : loadRegistry(options));
  if (options.freshOnly && reg.stale) return null;
  const game = clientGames(reg).find((g) => g.id === id);
  return game ? { ...game, external: true } : null;
}


// Compatibility endpoint for legacy clients; compare versions only for the same source.
async function checkUpdates() {
  const reg = await loadRegistry();
  const remote = clientGames(reg);
  const local = new Map(gameService.listGames().map((game) => [game.id, game]));
  const out = [];
  for (const r of remote) {
    const rv = semver.valid(r.version) ? r.version : null;
    const game = local.get(r.id);
    const lv = semver.valid(game?.version);
    const related = game?.source === 'builtin' ? r.official : game?.release?.registrySource === reg.source;
    out.push({
      id: r.id,
      remoteVersion: rv,
      localVersion: lv,
      isNew: !lv,                 // 本地没有 = 新增游戏
      hasUpdate: !!(related && r.cacheable && r.compatible && rv && lv && semver.gt(rv, lv)),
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
  getBuiltinUpgradeEvidence,
  checkUpdates,
  resolveGamePath, // 供测试
  DEFAULT_SOURCE,
  isOfficialSource,
  meetsClientVersion,
  meetsClientRequirement,
  clientFloor,
  entryFloor,
  CLIENT_PLATFORM,
};
