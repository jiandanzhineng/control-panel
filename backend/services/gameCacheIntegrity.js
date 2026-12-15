const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const gameService = require('./gameService');

const META_FILE = '.cache-meta.json';

function cacheError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

// Windows 还会解析设备名、文件流和末尾的点/空格。所有平台使用同一套规则。
function safeSegment(part) {
  return typeof part === 'string' && part.length > 0 && !/[. ]$/.test(part)
    && !/[\x00-\x1f<>:"/\\|?*]/.test(part)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)
    && part.toLowerCase() !== META_FILE;
}

function safeRelativePath(name) {
  return typeof name === 'string' && name.split('/').every(safeSegment);
}

function fileMismatch(name) {
  return cacheError('GAME_CACHE_FILE_MISMATCH', `游戏包文件校验失败: ${name}`);
}

function fileIndex(files) {
  if (!Array.isArray(files) || !files.length) throw fileMismatch('files');
  const index = new Map();
  const seen = new Set();
  for (const file of files) {
    if (!safeRelativePath(file?.path) || !isSha256(file.sha256)
      || (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size < 0))
      || seen.has(file.path.toLowerCase())) {
      throw fileMismatch('files');
    }
    seen.add(file.path.toLowerCase());
    index.set(file.path, file);
  }
  return index;
}

function registryIndex({ files }) {
  if (files === undefined || (Array.isArray(files) && !files.length)) return null;
  return fileIndex(files);
}

function checkSize(expected, name, size) {
  if (!expected || (expected.size !== undefined && expected.size !== size)) throw fileMismatch(name);
}

// 必须先有可信清单才能读取目录；有本地和 registry 两份清单时，两份都必须完整匹配。
function verifyDirectory(dir, entry, savedFiles, registry = registryIndex(entry)) {
  const checks = registry ? [registry] : [];
  if (savedFiles !== undefined) checks.push(fileIndex(savedFiles));
  if (!checks.length) throw fileMismatch('files');

  const files = [];
  let html;
  function walk(folder, prefix) {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const name = prefix + item.name;
      if (name === META_FILE) continue;
      if (!safeSegment(item.name)) throw fileMismatch(name);
      const fullPath = path.join(folder, item.name);
      if (item.isDirectory()) {
        walk(fullPath, `${name}/`);
        continue;
      }
      if (!item.isFile()) throw fileMismatch(name);
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile()) throw fileMismatch(name);
      for (const check of checks) checkSize(check.get(name), name, stat.size);
      const data = fs.readFileSync(fullPath);
      const digest = sha256(data);
      for (const check of checks) {
        const expected = check.get(name);
        if (expected.sha256.toLowerCase() !== digest) throw fileMismatch(name);
        check.delete(name);
      }
      files.push({ path: name, size: data.length, sha256: digest });
      if (name === 'index.html') html = data.toString('utf8');
    }
  }
  walk(dir, '');
  for (const check of checks) {
    if (check.size) throw fileMismatch(check.keys().next().value);
  }
  if (html === undefined) throw cacheError('GAME_CACHE_INVALID_PACKAGE', '游戏包缺少 index.html');
  const manifest = gameService.extractManifestFromHtml(html);
  if (!manifest) throw cacheError('GAME_CACHE_INVALID_PACKAGE', '游戏包缺少 game-manifest');
  if (manifest.id !== entry.id || manifest.version !== entry.version) {
    throw cacheError('GAME_CACHE_MANIFEST_MISMATCH', '游戏包 manifest 与 registry 不一致');
  }
  return { manifest, files };
}

function readZip(read) {
  try {
    return read();
  } catch (_) {
    throw cacheError('GAME_CACHE_INVALID_PACKAGE', '游戏包 ZIP 格式无效或内容损坏');
  }
}

// 仅接收已通过整包 SHA-256 的 ZIP。v1 没有 files 时，摘要来自 ZIP 字节，不从缓存反推。
function extractAndVerify(buffer, dir, entry) {
  const members = readZip(() => new AdmZip(buffer).getEntries());
  const registry = registryIndex(entry);
  const zipFiles = registry ? undefined : [];
  const seen = new Set();
  fs.mkdirSync(dir);
  for (const member of members) {
    const name = member.isDirectory ? member.entryName.replace(/\/$/, '') : member.entryName;
    const key = name.toLowerCase();
    const isSymlink = (member.attr >>> 28) === 0xa;
    if (!safeRelativePath(name) || seen.has(key) || isSymlink) {
      throw cacheError('GAME_CACHE_UNSAFE_ZIP', '游戏包包含不安全或重复路径');
    }
    seen.add(key);
    if (member.isDirectory) continue;
    const target = path.join(dir, name);
    if (registry) checkSize(registry.get(name), name, member.header.size);
    const data = readZip(() => member.getData());
    zipFiles?.push({ path: name, size: data.length, sha256: sha256(data) });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { flag: 'wx' });
  }
  return verifyDirectory(dir, entry, zipFiles, registry);
}

module.exports = {
  META_FILE, cacheError, sha256, isSha256, safeSegment, extractAndVerify, verifyDirectory,
};
