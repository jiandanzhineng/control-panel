const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gameRegistryService = require('./gameRegistryService');
const {
  META_FILE, cacheError, sha256, isSha256, safeSegment, extractAndVerify, verifyDirectory,
} = require('./gameCacheIntegrity');

const fallbackDataDir = path.resolve(__dirname, '..', 'data');
const DOWNLOAD_TIMEOUT_MS = 60000;
const installs = new Map();
const REPAIR_MESSAGE = '旧版游戏缓存缺少可信校验记录。请联网后重新启动游戏以自动修复；若原包已下架，请从游戏库选择可用的新版本。';

function repairRequired() {
  return cacheError('GAME_CACHE_REPAIR_REQUIRED', REPAIR_MESSAGE, 503);
}

function dataDir() {
  return process.env.BACKEND_DATA_DIR ? path.resolve(process.env.BACKEND_DATA_DIR) : fallbackDataDir;
}

function cacheRoot() {
  return path.join(dataDir(), 'game-cache');
}

function tempRoot() {
  return path.join(dataDir(), 'game-cache-tmp');
}

function checkedDir(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw cacheError('GAME_CACHE_UNSAFE_PATH', '游戏缓存路径不是普通目录');
  }
  return dir;
}

function cleanPathPart(value, label) {
  if (!safeSegment(value) || !/^[a-zA-Z0-9._+-]+$/.test(value)) {
    throw cacheError('GAME_CACHE_INVALID_ID', `${label} contains unsafe characters`);
  }
  return value;
}

function gameRoot(id) {
  return checkedDir(path.join(checkedDir(cacheRoot()), cleanPathPart(id, 'id')));
}

function gameCacheDir(id, version) {
  return checkedDir(path.join(gameRoot(id), cleanPathPart(version, 'version')));
}

function localGamePath(id, version) {
  return `/games/cache/${encodeURIComponent(cleanPathPart(id, 'id'))}/${encodeURIComponent(cleanPathPart(version, 'version'))}/index.html`;
}

function isCacheable(entry) {
  return !!(entry?.packageUrl && isSha256(entry.packageSha256));
}

function packageUrlFor(entry) {
  try {
    const url = /^https?:\/\//i.test(entry.packageUrl)
      ? new URL(entry.packageUrl)
      : new URL(entry.packageUrl, entry.registrySource || gameRegistryService.getSource());
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString();
  } catch (_) {
    // Invalid URL.
  }
  throw cacheError('GAME_CACHE_INVALID_PACKAGE_URL', '游戏包地址无效');
}

function writeMeta(dir, meta) {
  const target = path.join(dir, META_FILE);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readMatchingMeta(entry) {
  try {
    if (!isSha256(entry.packageSha256)) return null;
    const dir = gameCacheDir(entry.id, entry.version);
    const file = path.join(dir, META_FILE);
    if (!fs.lstatSync(file).isFile()) return null;
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (meta.id !== entry.id || meta.version !== entry.version || !isSha256(meta.packageSha256)
      || meta.packageSha256.toLowerCase() !== entry.packageSha256.toLowerCase()) return null;
    if (entry.registrySource !== undefined && (meta.registrySource ?? null) !== entry.registrySource) return null;
    return { dir, meta };
  } catch (_) {
    return null;
  }
}

function needsLegacyRepair(entry) {
  const cached = readMatchingMeta(entry);
  return !!cached && cached.meta.files === undefined;
}

function readVerifiedCache(entry, allowUpgrade) {
  try {
    const cached = readMatchingMeta(entry);
    if (!cached) return null;
    const { dir, meta } = cached;
    const legacy = meta.files === undefined;
    if (legacy && !allowUpgrade) return null;
    const missingInventory = entry.files === undefined || (Array.isArray(entry.files) && !entry.files.length);
    const trusted = legacy && missingInventory ? gameRegistryService.getCachedPackage(entry) : null;
    // verifyDirectory 先校验完整清单，再读解压文件；无清单时绝不回写本地摘要。
    const { manifest, files } = verifyDirectory(dir, trusted || entry, meta.files);
    if (legacy) writeMeta(dir, { ...meta, files });
    return manifest;
  } catch (_) {
    return null;
  }
}

function migrateLegacyCache(entry) {
  return needsLegacyRepair(entry) ? readVerifiedCache(entry, true) : null;
}

// 同步、只读、离线；仅返回实际通过校验的 index.html 中的原始 manifest。
function verifiedCache(id, version, packageSha256, registrySource) {
  return readVerifiedCache({ id, version, packageSha256, registrySource }, false);
}

function assertCacheIdentity(entry) {
  const target = gameCacheDir(entry.id, entry.version);
  const metaPath = path.join(target, META_FILE);
  if (!fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile()) return;
  let meta;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (_) { return; }
  if ((isSha256(meta.packageSha256) && meta.packageSha256.toLowerCase() !== entry.packageSha256.toLowerCase()) ||
      (meta.registrySource && meta.registrySource !== entry.registrySource)) {
    throw cacheError('GAME_RELEASE_CONFLICT', '本机已有同版本但摘要或来源不同的游戏包', 409);
  }
}

function adoptLegacyCache(entry, beforeCommit) {
  const cached = readMatchingMeta({ ...entry, registrySource: null });
  if (!cached || cached.meta.registrySource || !Array.isArray(entry.files) || !entry.files.length) return false;
  let verified;
  try { verified = verifyDirectory(cached.dir, entry, cached.meta.files); } catch (_) { return false; }
  beforeCommit?.(verified.manifest, cached.dir);
  writeMeta(cached.dir, { ...cached.meta, files: verified.files, registrySource: entry.registrySource, packageUrl: packageUrlFor(entry) });
  return true;
}

function verifyBuiltinUpgrade(entry, validate) {
  // A crash can leave the cache source stamped, but the selection not yet persisted.
  const cached = readMatchingMeta(entry) || readMatchingMeta({ ...entry, registrySource: null });
  if (!cached) return null;
  const { dir, meta } = cached;
  // Without registry files, only accept the old ZIP-derived inventory and the matching official
  // package location. The saved URL alone is never evidence and is never fetched here.
  if (entry.files === undefined && (!meta.files || !entry.packageUrl || meta.packageUrl !== packageUrlFor(entry))) return null;
  const { manifest, files } = verifyDirectory(dir, entry, meta.files);
  validate(manifest, dir);
  if (!meta.registrySource || !meta.files) writeMeta(dir, { ...meta, files, registrySource: entry.registrySource });
  return manifest;
}

function statusForEntry(entry, installed) {
  const cacheable = isCacheable(entry);
  const version = String(entry?.version || '');
  return {
    id: entry?.id,
    cacheable,
    installed: !!installed,
    version,
    localGamePath: installed && entry?.id && version ? localGamePath(entry.id, version) : null,
    needsUpdate: cacheable && !installed,
    packageSha256: entry?.packageSha256 || null,
    error: null,
  };
}

async function getStatus(id) {
  cleanPathPart(id, 'id');
  const entry = await gameRegistryService.getGameById(id);
  if (!entry) {
    throw cacheError('GAME_CACHE_GAME_NOT_FOUND', '远程仓库无此游戏', 404);
  }
  const installed = isCacheable(entry) && !!readVerifiedCache(entry, true);
  const status = statusForEntry(entry, installed);
  if (!installed && needsLegacyRepair(entry)) status.error = REPAIR_MESSAGE;
  return status;
}

async function downloadPackage(url, redirect) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(cacheError('GAME_CACHE_DOWNLOAD_TIMEOUT', '游戏包下载超时', 504));
      controller.abort();
    }, DOWNLOAD_TIMEOUT_MS);
  });
  async function download() {
    const response = await fetch(url, { redirect, signal: controller.signal });
    if (!response.ok) {
      throw cacheError('GAME_CACHE_DOWNLOAD_FAILED', `游戏包下载失败: HTTP ${response.status}`, 502);
    }
    return Buffer.from(await response.arrayBuffer());
  }
  try {
    return await Promise.race([download(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function replaceDirectory(source, target, backup) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const hadCache = fs.existsSync(target);
  if (hadCache) fs.renameSync(target, backup);
  try {
    fs.renameSync(source, target);
  } catch (error) {
    // 备份独立于待清理的解压目录；即便恢复失败，也保留旧包。
    if (hadCache) fs.renameSync(backup, target);
    throw error;
  }
  if (hadCache) cleanup(backup);
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    // 临时文件占用不应改变已完成的安装结果。
  }
}

async function installPackage(entry, beforeCommit, redirect) {
  const packageUrl = packageUrlFor(entry);
  const buffer = await downloadPackage(packageUrl, redirect);
  if (sha256(buffer) !== entry.packageSha256.toLowerCase()) {
    throw cacheError('GAME_CACHE_SHA_MISMATCH', '游戏包校验失败');
  }
  fs.mkdirSync(checkedDir(tempRoot()), { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tempRoot(), 'install-'));
  const unpackDir = path.join(tmpDir, 'unpack');
  try {
    const { files, manifest } = extractAndVerify(buffer, unpackDir, entry);
    beforeCommit?.(manifest, unpackDir);
    writeMeta(unpackDir, {
      id: entry.id,
      version: entry.version,
      packageSha256: entry.packageSha256,
      registrySource: entry.registrySource,
      packageUrl,
      installedAt: Date.now(),
      files,
    });
    replaceDirectory(unpackDir, gameCacheDir(entry.id, entry.version), `${tmpDir}-previous`);
    return statusForEntry(entry, true);
  } finally {
    cleanup(tmpDir);
  }
}

async function installGame(id) {
  cleanPathPart(id, 'id');
  const entry = await gameRegistryService.getGameById(id);
  if (!entry) {
    throw cacheError('GAME_CACHE_GAME_NOT_FOUND', '远程仓库无此游戏', 404);
  }
  return installEntry(entry);
}

async function installEntry(entry, beforeCommit, { redirect = 'follow', immutable = false } = {}) {
  if (!isCacheable(entry)) {
    throw cacheError('GAME_CACHE_NOT_CACHEABLE', '该游戏未提供完整缓存包', 400);
  }
  const dir = gameCacheDir(entry.id, entry.version);
  if (immutable) assertCacheIdentity(entry);
  const key = JSON.stringify([entry.packageSha256.toLowerCase(), entry.registrySource]);
  const lock = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const pending = installs.get(lock);
  if (pending) {
    if (pending.key !== key) throw cacheError('GAME_RELEASE_CHANGED', '游戏包已变化，请重新打开配置', 409);
    return pending.job;
  }
  const manifest = readVerifiedCache(entry, true);
  if (manifest) {
    beforeCommit?.(manifest, dir);
    return statusForEntry(entry, true);
  }
  if (immutable && adoptLegacyCache(entry, beforeCommit)) return statusForEntry(entry, true);

  const job = installPackage(entry, beforeCommit, redirect).finally(() => installs.delete(lock));
  installs.set(lock, { key, job });
  return job;
}

async function repairLegacyCache(entry, beforeCommit) {
  const trusted = gameRegistryService.getCachedPackage(entry);
  if (trusted?.packageUrl) return installEntry(trusted, beforeCommit);

  // 公开默认源采用内容寻址。没有历史目录时只允许从官方 HTTPS 站点直接取包，
  // 不访问本地元数据里的 URL，也不跟随重定向；解压前仍须核对已登记的完整摘要。
  if (gameRegistryService.getSource() !== gameRegistryService.DEFAULT_SOURCE || !isSha256(entry.packageSha256)) {
    throw repairRequired();
  }
  const id = cleanPathPart(entry.id, 'id');
  const version = cleanPathPart(entry.version, 'version');
  const prefix = entry.packageSha256.slice(0, 8).toLowerCase();
  const packageUrl = new URL(`packages/${id}-${version}-${prefix}.zip`, gameRegistryService.DEFAULT_SOURCE).href;
  return installEntry({ ...trusted, id, version, packageUrl, packageSha256: entry.packageSha256 }, beforeCommit, { redirect: 'error' });
}

function deleteCache(id, version) {
  const dir = gameCacheDir(id, version);
  if (!fs.existsSync(dir)) return { ok: false, notFound: true };
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true };
}

function deleteGameCaches(id) {
  const dir = gameRoot(id);
  if (!fs.existsSync(dir)) return { ok: false, notFound: true };
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true };
}

function getCacheRoot() {
  fs.mkdirSync(checkedDir(cacheRoot()), { recursive: true });
  return cacheRoot();
}

function resetTempRoot() {
  fs.rmSync(checkedDir(tempRoot()), { recursive: true, force: true });
}

module.exports = {
  getStatus,
  installGame,
  installEntry,
  migrateLegacyCache,
  verifyBuiltinUpgrade,
  needsLegacyRepair,
  repairLegacyCache,
  repairRequired,
  verifiedCache,
  deleteCache,
  deleteGameCaches,
  getCacheRoot,
  resetTempRoot,
  localGamePath,
  gameCacheDir,
};
