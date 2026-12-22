'use strict';

// Reading a project must never import its JS or write build output into its tree.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Script } = require('node:vm');
const AdmZip = require('adm-zip');

const MB = 1024 * 1024;
const allowed = /\.(html|js|css|json|txt|png|jpe?g|gif|svg|webp|avif|mp3|wav|ogg|m4a|woff2?|ttf)$/i;
const skip = name => name.startsWith('.') || /^(node_modules|dist|build|tmp|coverage|target|tests?|__tests__|fixtures?)$/i.test(name) ||
  /(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|private|settings|config|package(?:-lock)?|tsconfig|tests?|spec)(?:[._-]|$)/i.test(name);
const fail = message => { throw new Error(message); };
const within = (root, file) => {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
};

async function entries(dir) {
  const items = await fs.readdir(dir, { withFileTypes: true });
  if (items.length > 2048) fail('目录条目过多，请选择具体的游戏目录');
  return items.filter(item => item.isDirectory()
    ? !item.name.startsWith('.') && !['node_modules','dist','build','tmp','coverage','target','__tests__','fixtures'].includes(item.name)
    : !skip(item.name)).sort((a, b) => a.name.localeCompare(b.name));
}

async function discover(root) {
  const dirs = await entries(root);
  if (dirs.some(d => d.name === 'index.html')) return [root];
  const base = dirs.some(d => d.isDirectory() && d.name === 'games') ? path.join(root, 'games') : root;
  const candidates = (base === root ? dirs : await entries(base)).filter(d => d.isDirectory());
  if (candidates.length > 128) fail('子目录超过 128 个，请缩小范围');
  const result = [];
  for (const item of candidates) {
    const dir = path.join(base, item.name);
    if (await fs.lstat(path.join(dir, 'index.html')).catch(() => null)) result.push(dir);
  }
  return result;
}

async function load(root) {
  const files = new Map();
  const names = new Set();
  let total = 0;
  let count = 0;
  async function walk(dir, depth) {
    if (depth > 10 || ++count > 200) fail('资源层级或子目录过多');
    if (await fs.realpath(dir) !== dir) fail('不支持链接目录');
    for (const item of await entries(dir)) {
      const file = path.join(dir, item.name);
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (item.isSymbolicLink() || !within(root, file) || /[\\:\x00-\x1f]/.test(rel)) fail(`不支持链接或特殊路径：${rel}`);
      if (item.isDirectory()) { await walk(file, depth + 1); continue; }
      if (!allowed.test(item.name)) continue;
      if (!item.isFile() || names.has(rel.toLowerCase())) fail(`非法或重名文件：${rel}`);
      names.add(rel.toLowerCase());
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || await fs.realpath(file) !== file) fail(`不能打包链接：${rel}`);
      if (files.size >= 200 || stat.size + total > 24 * MB) fail('调试包最多 200 个文件、24 MiB');
      const handle = await fs.open(file, 'r');
      try {
        const opened = await handle.stat();
        if (stat.ino !== opened.ino || stat.dev !== opened.dev || stat.size !== opened.size) fail('文件更新中，请重试');
        const data = Buffer.alloc(stat.size);
        if ((await handle.read(data, 0, data.length, 0)).bytesRead !== data.length) fail('文件更新中，请重试');
        total += data.length;
        files.set(rel, data);
      } finally { await handle.close(); }
    }
  }
  await walk(root, 0);
  const html = files.get('index.html')?.toString() || '';
  const tags = [...html.matchAll(/<script\b[^>]*\bid\s*=\s*["']game-manifest["'][^>]*>(.*?)<\/script>/gis)];
  if (tags.length !== 1) fail('index.html 需要唯一的 game-manifest');
  const meta = JSON.parse(tags[0][1]);
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(meta.id) || typeof meta.id !== 'string' ||
      typeof meta.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(meta.version) || typeof meta.title !== 'string' || !meta.title.trim()) {
    fail('清单需要有效的 id、title 和三段式 version');
  }
  for (const [list, field] of [['devices', 'id'], ['params', 'key']]) {
    const rows = meta[list] ?? [];
    if (!Array.isArray(rows) || rows.length > 256 || rows.some(row => !row || typeof row[field] !== 'string') ||
      new Set(rows.map(row => row[field])).size !== rows.length) fail(`清单 ${list} 格式错误或重复`);
  }
  if (meta.runtime && !['host', 'page'].includes(meta.runtime)) fail('未知 runtime');
  for (const [, raw] of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    const name = raw.split(/[?#]/)[0].replace(/^\.\//, '');
    if (name && !name.startsWith('/bridge-api/') && !name.startsWith('data:') && !files.has(name)) fail(`缺少或不允许的资源：${name}`);
  }
  if (meta.runtime === 'host') {
    if ((meta.core || 'game-core.js') !== 'game-core.js' || !files.has('game-core.js')) fail('托管游戏缺少 game-core.js');
    if (!html.includes('/bridge-api/game-runtime-bridge.js')) fail('缺少托管桥接脚本');
    // Same local manifest dependency supported by the independent games repository.
    const dependency = `${meta.id}-manifest.js`;
    if (files.has(dependency)) {
      const source = `(function(module){function require(name){if(name!=="./${meta.id}-manifest")throw Error("Unsupported import");` +
        `return (function(module){\n${files.get(dependency)}\nreturn module.exports;})({exports:{}});}\n${files.get('game-core.js')}\n})(module);`;
      files.set('game-core.js', Buffer.from(source));
      files.delete(dependency);
    }
    new Script(`(function(module){\n${files.get('game-core.js')}\n})`, { filename: 'game-core.js' });
  } else if (files.has('game-core.js')) fail('存在核心文件但未声明 runtime: host');
  const digest = createHash('sha256');
  for (const [name, data] of files) digest.update(JSON.stringify([name, data.length])).update(data);
  return { meta, files, hash: digest.digest('hex'), size: total };
}

async function scan(selected) {
  const root = await fs.realpath(selected);
  const rows = [];
  const seen = new Map();
  let total = 0;
  for (const dir of await discover(root)) {
    const folder = path.basename(dir);
    try {
      const pkg = await load(dir);
      if ((total += pkg.size) > 96 * MB) fail('工作区超过 96 MiB，请选择更小的目录');
      const { id, version, title, runtime } = pkg.meta;
      const row = { folder, id, version, title, mode: runtime || 'page', hash: pkg.hash, pkg };
      if (seen.has(id)) {
        seen.get(id).error = row.error = `重复的游戏 ID：${id}`;
      } else seen.set(id, row);
      rows.push(row);
    } catch (error) { rows.push({ folder, error: String(error.message).slice(0, 240) }); }
  }
  return { root, rows };
}

function pack(pkg) {
  const zip = new AdmZip();
  for (const [name, data] of pkg.files) zip.addFile(name, data);
  const bytes = zip.toBuffer();
  if (bytes.length > 20 * MB) fail('ZIP 超过 20 MiB');
  return bytes;
}

module.exports = { scan, pack, within };
