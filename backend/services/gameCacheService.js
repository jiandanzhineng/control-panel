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
      : new URL(entry.packageUrl, gameRegistryService.getSource());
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

function readVerifiedCache(entry, allowUpgrade) {
  try {
    if (!isSha256(entry.packageSha256)) return null;
    const dir = gameCacheDir(entry.id, entry.version);
    const file = path.join(dir, META_FILE);
    if (!fs.lstatSync(file).isFile()) return null;
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (meta.id !== entry.id || meta.version !== entry.version || !isSha256(meta.packageSha256)
      || meta.packageSha256.toLowerCase() !== entry.packageSha256.toLowerCase()) return null;

    // 旧版没有清单时，只有同包的原始 registry.files 能作为校验依据。
    const legacy = meta.files === undefined;
    if (legacy && !(allowUpgrade && Array.isArray(entry.files) && entry.files.length)) return null;
    const { manifest, files } = verifyDirectory(dir, entry, meta.files);
    if (legacy) writeMeta(dir, { ...meta, files });
    return manifest;
  } catch (_) {
    return null;
  }
}

// 同步、只读、离线；仅返回实际通过校验的 index.html 中的原始 manifest。
function verifiedCache(id, version, packageSha256) {
  return readVerifiedCache({ id, version, packageSha256 }, false);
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
  return statusForEntry(entry, installed);
}

async function downloadPackage(url) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(cacheError('GAME_CACHE_DOWNLOAD_TIMEOUT', '游戏包下载超时', 504));
      controller.abort();
    }, DOWNLOAD_TIMEOUT_MS);
  });
  async function download() {
    const response = await fetch(url, { redirect: 'follow', signal: controller.signal });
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

async function installPackage(entry, beforeCommit) {
  const packageUrl = packageUrlFor(entry);
  const buffer = await downloadPackage(packageUrl);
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

async function installEntry(entry, beforeCommit) {
  if (!isCacheable(entry)) {
    throw cacheError('GAME_CACHE_NOT_CACHEABLE', '该游戏未提供完整缓存包', 400);
  }
  const dir = gameCacheDir(entry.id, entry.version);
  const key = entry.packageSha256.toLowerCase();
  const pending = installs.get(dir);
  if (pending) {
    if (pending.key !== key) throw cacheError('GAME_RELEASE_CHANGED', '游戏包已变化，请重新打开配置', 409);
    return pending.job;
  }
  if (readVerifiedCache(entry, true)) return statusForEntry(entry, true);

  const job = installPackage(entry, beforeCommit).finally(() => installs.delete(dir));
  installs.set(dir, { key, job });
  return job;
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
  verifiedCache,
  deleteCache,
  deleteGameCaches,
  getCacheRoot,
  resetTempRoot,
  localGamePath,
  gameCacheDir,
};
