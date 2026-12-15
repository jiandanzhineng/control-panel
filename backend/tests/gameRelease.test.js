const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const AdmZip = require('adm-zip');

jest.mock('../services/localAppProcessService', () => ({ stopAll: async () => {} }));
jest.mock('../services/remoteSessionService', () => ({ isOperatorRemoteMode: () => false }));
jest.mock('../services/bridgeService', () => ({ exitCurrent: jest.fn() }));
jest.mock('../services/deviceService', () => ({}));

const before = { ...process.env };
const fetchBefore = global.fetch;
const id = 'web-counter';
const officialSource = 'https://game.undersilicon.cn/registry.json';
let app, games, host, root, entry, downloads, failure;

function pack(version, { hosted = true, bridge = true, gameId = id, marker = '', inventory = false,
  permissions = [], params = [], allowedOrigins = [], badCore = false, transformCore } = {}) {
  const manifest = { id: gameId, title: 'Counter', version, devices: [], params, permissions, allowedOrigins };
  if (hosted) manifest.runtime = 'host';
  const files = {
    'index.html': `<script id="game-manifest">${JSON.stringify(manifest)}</script>` +
      (bridge ? '<script src="/bridge-api/game-runtime-bridge.js"></script>' : ''),
    'game.js': `window.version = '${version}'${marker}`,
  };
  if (hosted) files['game-core.js'] = badCore ? 'const =' : `module.exports = class Counter {
    start() { this.running = true; return this.step() }
    step() { return { snapshot: this.snapshot(), effects: [] } }
    snapshot() { return { running: this.running, paused: this.paused, gameId: '${gameId}', version: '${version}' } }
    pause() { this.paused = true; return this.step() }
    resume() { this.paused = false; return this.step() }
    stop() { this.running = false; return this.step() }
    setParams() {} action() {}
  }`;
  if (transformCore) files['game-core.js'] = transformCore(files['game-core.js']);
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(files)) zip.addFile(name, Buffer.from(data));
  const bytes = zip.toBuffer();
  return { files, bytes, meta: {
    ...manifest, manifest, path: `games/${gameId}/${version}/index.html`, cacheable: true,
    packageUrl: `packages/${gameId}-${version}.zip`,
    packageSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    ...(inventory && { files: Object.entries(files).map(([name, data]) => ({
      path: name, size: Buffer.byteLength(data), sha256: crypto.createHash('sha256').update(data).digest('hex'),
    })) }),
  } };
}

function builtin(pkg) {
  const dir = path.join(process.env.BACKEND_GAMES_DIR, pkg.meta.id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(pkg.files)) fs.writeFileSync(path.join(dir, name), data);
}

beforeEach(() => {
  jest.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
  process.env.BACKEND_DATA_DIR = path.join(root, 'data');
  process.env.BACKEND_GAMES_DIR = path.join(root, 'builtin');
  process.env.GAME_REGISTRY_URL = officialSource;
  entry = pack('1.0.0');
  failure = false;
  downloads = 0;
  global.fetch = jest.fn(async (url) => {
    if (url === process.env.GAME_REGISTRY_URL) return { ok: true, json: async () => ({ games: [entry.meta] }) };
    downloads += 1;
    return failure ? { ok: false, status: 503 } : { ok: true, arrayBuffer: async () => entry.bytes };
  });
  app = express();
  app.use(express.json());
  app.use('/games', require('../routes/games'));
  app.use('/cache', require('../routes/gameCache'));
  app.use('/registry', require('../routes/gameRegistry'));
  app.use('/runtime', require('../routes/gameRuntime'));
  games = require('../services/gameService');
  host = require('../game-runtime/gameHostService');
});

afterEach(() => {
  host.stop();
  global.fetch = fetchBefore;
  for (const key of ['BACKEND_DATA_DIR', 'BACKEND_GAMES_DIR', 'GAME_REGISTRY_URL']) {
    if (before[key] == null) delete process.env[key];
    else process.env[key] = before[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const prepare = (expected = {}) => request(app).post(`/cache/prepare/${entry.meta.id}`).send(expected);
const refresh = () => request(app).get('/registry?refresh=1').expect(200);
const onlineRelease = () => ({ kind: 'registry', version: entry.meta.version, packageSha256: entry.meta.packageSha256,
  registrySource: process.env.GAME_REGISTRY_URL });
const update = (options = {}) => prepare({ release: onlineRelease(), ...options });
const detail = (release) => request(app).get(`/games/${id}`).query({ release: JSON.stringify(release) });
const select = (release) => request(app).post(`/cache/select/${id}`).send({ release });
const status = () => request(app).get(`/cache/status/${id}`).expect(200);
const start = (release) => request(app).post(`/games/${id}/start`).send({ release });

function legacyCache(pkg, { saved = true } = {}) {
  const { id: gameId, version, packageSha256 } = pkg.meta;
  const gamePath = `/games/cache/${gameId}/${version}/index.html`;
  const dir = path.join(process.env.BACKEND_DATA_DIR, 'game-cache', gameId, version);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(pkg.files)) fs.writeFileSync(path.join(dir, name), data);
  const metaPath = path.join(dir, '.cache-meta.json');
  // 1.0.43 的磁盘格式，没有 files，只有解压文件和包元数据。
  fs.writeFileSync(metaPath, JSON.stringify({
    id: gameId, version, packageSha256, installedAt: 1234, packageUrl: 'https://untrusted.example.test/cache-meta.zip',
  }));
  if (saved) games.savePlayedGame({ ...pkg.meta, gamePath });
  return { metaPath, dir, expected: { version, packageSha256 } };
}

function persistLegacyRegistry(pkg) {
  require('../utils/fileStorage').setItem('game-registry-cache', {
    source: process.env.GAME_REGISTRY_URL, fetchedAt: Date.now(), data: { schemaVersion: 2, games: [pkg.meta] },
  });
}

test.each([true, false])('offline upgrade keeps the newer verified legacy package and its config (history=%s)', async (history) => {
  builtin(entry);
  const pkg = pack('2.0.0', { inventory: true, params: [{ key: 'v2' }] });
  const { metaPath } = legacyCache(pkg);
  fs.writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaPath)), files: pkg.meta.files }));
  games.savePlayedGame({ id, version: '2.0.0', parameters: { v2: 9 } });
  persistLegacyRegistry(pkg);
  if (history) {
    entry = pack('3.0.0');
    await refresh();
  }
  global.fetch.mockReset().mockRejectedValue(new Error('offline'));
  const selected = (await request(app).get(`/games/${id}`).expect(200)).body;
  expect(selected).toMatchObject({
    version: '2.0.0', official: true, previous: { version: '1.0.0' }, lastParams: { v2: 9 },
    release: { kind: 'cache', registrySource: officialSource, packageSha256: pkg.meta.packageSha256 },
  });
  expect(JSON.parse(fs.readFileSync(metaPath)).registrySource).toBe(officialSource);
  expect((await start(selected.release).expect(200)).body.runtime.snapshot).toMatchObject({
    version: '2.0.0', packageSha256: pkg.meta.packageSha256,
  });
  host.stop();
  expect((await request(app).get('/runtime/games')).body.find((game) => game.id === id))
    .toMatchObject({ version: '2.0.0', packageSha256: pkg.meta.packageSha256 });
  require('../utils/fileStorage').setItem('game-registry-cache', '');
  jest.resetModules();
  expect(require('../services/gameReleaseService').resolveLocal(id, selected.release))
    .toMatchObject({ version: '2.0.0', lastParams: { v2: 9 } });
  expect(global.fetch).not.toHaveBeenCalled();
  await select(selected.previous.release).expect(200);
  jest.resetModules();
  expect(require('../services/gameService').getGameById(id).version).toBe('1.0.0');
});

test.each(['missing', 'custom', 'community', 'digest', 'files', 'source'])('rejects untrusted legacy upgrade: %s', (reason) => {
  builtin(entry);
  const pkg = pack('2.0.0', { inventory: true });
  const { metaPath, dir } = legacyCache(pkg);
  const meta = { ...JSON.parse(fs.readFileSync(metaPath)), files: pkg.meta.files };
  if (reason === 'custom') process.env.GAME_REGISTRY_URL = 'https://custom.example.test/registry.json';
  if (reason === 'source') meta.registrySource = 'https://custom.example.test/registry.json';
  if (reason === 'community') pkg.meta.official = false;
  if (reason === 'digest') pkg.meta.packageSha256 = 'f'.repeat(64);
  if (reason === 'files') fs.writeFileSync(path.join(dir, 'game.js'), 'changed');
  fs.writeFileSync(metaPath, JSON.stringify(meta));
  if (reason !== 'missing') persistLegacyRegistry(pkg);
  expect(games.getGameById(id).release).toEqual({ kind: 'builtin', version: '1.0.0' });
  expect(games.getReleaseState(id)).toBeNull();
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each([true, false])('migrates the 1.0.43 cache using its persisted inventory offline (registered=%s)', async (saved) => {
  entry = pack('1.0.0', { inventory: true });
  persistLegacyRegistry(entry);
  const old = legacyCache(entry, { saved });
  global.fetch.mockResolvedValue({ ok: false, status: 503 });
  await prepare(old.expected).expect(200);
  expect(JSON.parse(fs.readFileSync(old.metaPath))).toMatchObject({ installedAt: 1234, files: expect.arrayContaining(entry.meta.files) });
  await request(app).get(`/cache/status/${id}`).expect(200).expect(({ body }) => expect(body.installed).toBe(true));
  await request(app).post(`/games/${id}/start`).send(old.expected).expect(200);
  expect(global.fetch.mock.calls.every(([url]) => url === process.env.GAME_REGISTRY_URL)).toBe(true);
});

test('uses the old inventory after a newer catalog was saved and the client restarted', async () => {
  entry = pack('1.0.0', { inventory: true });
  persistLegacyRegistry(entry);
  const old = legacyCache(entry);
  entry = pack('1.1.0', { inventory: true });
  await refresh();
  jest.resetModules();
  global.fetch.mockRejectedValue(new Error('offline'));
  const result = await require('../services/gameReleaseService').prepare(id, old.expected);
  expect(result).toMatchObject({ ...old.expected, installed: true });
  expect(global.fetch).not.toHaveBeenCalled(); // 重启后只读旧目录，不等待网络
  expect(JSON.parse(fs.readFileSync(old.metaPath))).toHaveProperty('files');
  expect(games.getGameById(id).version).toBe('1.0.0');
});

test('preserves legacy files offline, then repairs from the exact historical ZIP when online', async () => {
  const original = entry;
  const old = legacyCache(original);
  persistLegacyRegistry(original);
  fs.writeFileSync(path.join(old.dir, 'game.js'), 'changed');
  const offline = global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 });
  const denied = await prepare(old.expected).expect(503);
  expect(denied.body.error).toMatchObject({ code: 'GAME_CACHE_REPAIR_REQUIRED', message: expect.stringContaining('联网') });
  expect(JSON.parse(fs.readFileSync(old.metaPath))).not.toHaveProperty('files');
  expect(fs.readFileSync(path.join(old.dir, 'game.js'), 'utf8')).toBe('changed');

  entry = pack('1.1.0');
  const registryUrl = process.env.GAME_REGISTRY_URL;
  const originalUrl = new URL(original.meta.packageUrl, registryUrl).href;
  offline.mockImplementation(async (url) => url === registryUrl
    ? { ok: true, json: async () => ({ games: [entry.meta] }) }
    : { ok: true, arrayBuffer: async () => url === originalUrl ? original.bytes : entry.bytes });
  const repaired = (await prepare(old.expected).expect(200)).body;
  expect(repaired).toMatchObject({ ...old.expected, installed: true });
  expect(fs.readFileSync(path.join(old.dir, 'game.js'), 'utf8')).toBe(original.files['game.js']);
  expect(offline.mock.calls.map(([url]) => url)).toEqual([registryUrl, originalUrl, registryUrl, originalUrl]);
  expect(games.getGameById(id)).toMatchObject({ ...old.expected, playCount: 1 });
});

test('default-source historical ZIP fallback requires a full digest match and leaves failures untouched', async () => {
  const source = process.env.GAME_REGISTRY_URL = require('../services/gameRegistryService').DEFAULT_SOURCE;
  const original = entry;
  const old = legacyCache(original);
  const beforeMeta = fs.readFileSync(old.metaPath, 'utf8');
  entry = pack('1.1.0', { inventory: true });
  const originalUrl = new URL(`packages/${id}-1.0.0-${original.meta.packageSha256.slice(0, 8)}.zip`, source).href;
  const zip = jest.fn().mockResolvedValueOnce(entry.bytes).mockResolvedValueOnce(original.bytes);
  global.fetch = jest.fn(async (url, options) => {
    if (url === source) return { ok: true, json: async () => ({ games: [entry.meta] }) };
    expect(url).toBe(originalUrl);
    expect(options.redirect).toBe('error');
    return { ok: true, arrayBuffer: zip };
  });
  expect((await prepare(old.expected).expect(503)).body.error.code).toBe('GAME_CACHE_REPAIR_REQUIRED');
  expect(fs.readFileSync(old.metaPath, 'utf8')).toBe(beforeMeta);
  await prepare(old.expected).expect(200);
  expect(global.fetch.mock.calls.map(([url]) => url)).toEqual([source, originalUrl, originalUrl]);
  expect(games.getGameById(id).version).toBe('1.0.0');
});

test('rejects damaged legacy files when the trusted inventory is available but ZIP download is not', async () => {
  entry = pack('1.0.0', { inventory: true });
  const old = legacyCache(entry);
  persistLegacyRegistry(entry);
  const current = entry.files['game.js'];
  fs.writeFileSync(path.join(old.dir, 'game.js'), '!'.repeat(current.length));
  global.fetch.mockResolvedValue({ ok: false, status: 503 });
  expect((await prepare(old.expected).expect(503)).body.error.code).toBe('GAME_CACHE_REPAIR_REQUIRED');
  expect(JSON.parse(fs.readFileSync(old.metaPath))).not.toHaveProperty('files');
});

test('without same-source evidence a custom registry cannot trigger a download to the legacy metadata URL', async () => {
  persistLegacyRegistry(entry);
  const old = legacyCache(entry);
  const source = process.env.GAME_REGISTRY_URL = 'https://other.example.test/registry.json';
  global.fetch.mockResolvedValue({ ok: false, status: 503 });
  const result = await prepare(old.expected).expect(503);
  expect(result.body.error.code).toBe('GAME_CACHE_REPAIR_REQUIRED');
  expect(global.fetch.mock.calls.map(([url]) => url)).toEqual([source]);
  expect(JSON.parse(fs.readFileSync(old.metaPath))).not.toHaveProperty('files');
});

test('a download-only legacy cache picks up the original inventory on the first online retry', async () => {
  persistLegacyRegistry(entry);
  const old = legacyCache(entry, { saved: false });
  global.fetch.mockResolvedValue({ ok: false, status: 503 });
  expect((await prepare(old.expected).expect(503)).body.error.code).toBe('GAME_CACHE_REPAIR_REQUIRED');
  entry.meta.files = Object.entries(entry.files).map(([file, data]) => ({
    path: file, size: Buffer.byteLength(data), sha256: crypto.createHash('sha256').update(data).digest('hex'),
  }));
  const registryUrl = process.env.GAME_REGISTRY_URL;
  global.fetch.mockClear().mockImplementation(async (url) => url === registryUrl
    ? { ok: true, json: async () => ({ games: [entry.meta] }) }
    : { ok: false, status: 503 });
  await prepare(old.expected).expect(200);
  expect(global.fetch.mock.calls.map(([url]) => url)).toEqual([registryUrl]);
  expect(JSON.parse(fs.readFileSync(old.metaPath))).toHaveProperty('files');
});

test('a legacy installed copy does not block a deliberately selected newer release', async () => {
  legacyCache(entry);
  persistLegacyRegistry(entry);
  entry = pack('1.1.0', { inventory: true });
  const result = await prepare({ version: entry.meta.version, packageSha256: entry.meta.packageSha256 }).expect(200);
  expect(result.body).toMatchObject({ version: '1.1.0', installed: true });
  expect(games.getGameById(id).version).toBe('1.1.0');
});

test('older saved and website releases never override a newer builtin', async () => {
  builtin(pack('2.0.0'));
  games.savePlayedGame({ ...entry.meta, gamePath: `/games/cache/${id}/1.0.0/index.html`, cached: true });
  const detail = await request(app).get(`/registry/${id}?launch=1`).expect(200);
  expect(detail.body).toMatchObject({ version: '2.0.0', source: 'builtin', gamePath: `/games/${id}/index.html` });
  expect(detail.body.localGamePath).toBeFalsy();
  const installed = (await prepare().expect(200)).body;
  expect(installed).toMatchObject({ installed: true, builtin: true, version: '2.0.0' });
  expect((await status()).body).toMatchObject({ installed: true, builtin: { version: '2.0.0' }, hasUpdate: false });
  expect(downloads).toBe(0);
  await request(app).post(`/games/${id}/start`).send({ version: '1.0.0' }).expect(409);
});

test('updating a builtin pins config, renderer, core and session to one verified release', async () => {
  builtin(entry);
  await request(app).get('/runtime/games').expect(200);
  entry = pack('1.1.0');
  const result = await prepare({ version: '1.1.0' }).expect(200);
  const gamePath = result.body.localGamePath;
  expect(games.getGameById(id)).toMatchObject({ version: '1.1.0', gamePath, lastPlayed: null, playCount: 0 });
  expect((await request(app).get('/runtime/games')).body.find(g => g.id === id).version).toBe('1.1.0');
  const started = await request(app).post(`/games/${id}/start`).send({ gamePath, version: '1.1.0' }).expect(200);
  expect(started.body).toMatchObject({ gamePath, runtime: { mode: 'host', snapshot: { version: '1.1.0' } } });
  expect(host.getStatus().gamePath).toBe(gamePath);
  expect(host.pause().snapshot.paused).toBe(true);
  expect(host.resume().snapshot.paused).toBe(false);
  await request(app).post('/runtime/stop').send({}).expect(200);
  expect(host.getStatus().running).toBe(false);
  await prepare().expect(200);
  expect(downloads).toBe(1);
});

test('503 and stale configuration cannot silently switch version', async () => {
  const first = (await prepare().expect(200)).body.game;
  entry = pack('1.1.0');
  await refresh();
  await prepare({ release: first.release }).expect(200);
  failure = true;
  await update().expect(503);
  expect(games.getGameById(id)).toMatchObject({ gamePath: first.gamePath, version: '1.0.0', lastPlayed: null });
  failure = false;
  await update().expect(200);
  await request(app).post('/runtime/start').send({ gameId: id, gamePath: first.gamePath, version: first.version }).expect(409);
  expect(host.getStatus().running).toBe(false);
  expect(games.getGameById(id).version).toBe('1.1.0');
  expect((await start(first.release).expect(200)).body.runtime.snapshot.version).toBe('1.0.0');
});

test('after a failed upgrade an offline restart can prepare the installed version without a download', async () => {
  const first = (await prepare().expect(200)).body;
  entry = pack('1.1.0');
  await refresh();
  failure = true;
  await update().expect(503);
  const offline = global.fetch = jest.fn(async () => ({ ok: false, status: 503 }));
  expect((await refresh()).body.stale).toBe(true);
  const result = (await request(app).get(`/registry/${id}?launch=1`).expect(200)).body;
  expect(result.version).toBe('1.0.0');
  await prepare(first).expect(200);
  // Exact old release is independent of catalog state; network is still needed for a missing new ZIP.
  await prepare({ release: first.release }).expect(200);
  await update({ automatic: true }).expect(409);
  expect(offline.mock.calls.every(([url]) => url === process.env.GAME_REGISTRY_URL)).toBe(true);
});

test('missing assets and entire cache repair before a repeat launch', async () => {
  entry = pack('1.0.0', { hosted: false });
  await request(app).post(`/cache/install/${id}`).send({}).expect(200);
  const dir = path.join(root, 'data', 'game-cache', id, '1.0.0');
  fs.unlinkSync(path.join(dir, 'game.js'));
  await prepare().expect(200);
  expect(fs.readFileSync(path.join(dir, 'game.js'), 'utf8')).toBe(entry.files['game.js']);
  await request(app).delete(`/cache/${id}/1.0.0`).expect(200);
  failure = true;
  await prepare().expect(503);
  failure = false;
  await prepare().expect(200);
  expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(true);
});

test('incompatible package cannot replace the selected version', async () => {
  await prepare().expect(200);
  entry = pack('1.2.0', { bridge: false });
  await refresh();
  expect((await update().expect(409)).body.error.code).toBe('GAME_RUNTIME_INCOMPATIBLE');
  expect(games.getGameById(id).version).toBe('1.0.0');
  entry = pack('1.3.0', { badCore: true });
  await refresh();
  expect((await update().expect(409)).body.error.code).toBe('GAME_RUNTIME_INCOMPATIBLE');
  expect(games.getGameById(id).version).toBe('1.0.0');
  entry = pack('200.0.0', { gameId: 'surge-edging', hosted: false });
  entry.meta.source = 'builtin';
  await refresh();
  await update().expect(409);
});

test('same version with a different digest is a conflict even when nothing is running', async () => {
  await prepare().expect(200);
  const previous = games.getGameById(id);
  const start = () => request(app).post(`/games/${id}/start`).send(previous);
  entry = pack('1.0.0', { bridge: false });
  await refresh();
  expect((await update().expect(409)).body.error.code).toBe('GAME_RELEASE_CONFLICT');
  await start().expect(200);
  entry = pack('1.0.0', { marker: ';/* replacement */' });
  await refresh();
  expect((await update().expect(409)).body.error.code).toBe('GAME_RELEASE_CONFLICT');
  host.stop();
  await update().expect(409);
  expect(games.getGameById(id).packageSha256).toBe(previous.packageSha256);
  await start().expect(200);
});

test.each(['missing method', 'start throws', 'constructor throws'])('failed core rolls back without starting another game: %s', async (reason) => {
  const first = (await update().expect(200)).body.release;
  const marker = path.join(root, 'loaded');
  entry = pack('2.0.0', { transformCore: (code) => {
    const replacement = reason === 'missing method' ? 'notStart()' :
      reason === 'start throws' ? 'start() { throw Error("failed"); } unused()' :
        'constructor() { throw Error("failed"); } start()';
    return `require("fs").writeFileSync(${JSON.stringify(marker)}, "loaded");\n` + code.replace('start()', replacement);
  } });
  await refresh();
  const bad = (await update({ automatic: true }).expect(200)).body.release;
  expect(fs.existsSync(marker)).toBe(false);
  global.fetch.mockClear();
  const failed = await start(bad).expect(409);
  expect(failed.body.error).toMatchObject({ code: 'GAME_RELEASE_ROLLED_BACK', message: expect.stringContaining(first.version) });
  expect(fs.existsSync(marker)).toBe(true);
  expect(host.getStatus().running).toBe(false);
  expect(games.getReleaseState(id)).toMatchObject({ current: { release: first }, pinned: true });
  await detail(bad).expect(409);
  expect((await start(first).expect(200)).body.runtime.snapshot.version).toBe(first.version);
  expect(global.fetch).not.toHaveBeenCalled();
});

test('an invalid auto-upgrade of a builtin restores it and blocks an automatic retry', async () => {
  builtin(entry);
  entry = pack('2.0.0', { transformCore: () => 'module.exports = class {}' });
  const bad = (await update({ automatic: true }).expect(200)).body.release;
  const failed = await request(app).post('/runtime/start').send({ gameId: id, release: bad }).expect(409);
  expect(failed.body.error.code).toBe('GAME_RELEASE_ROLLED_BACK');
  expect((await status()).body).toMatchObject({ current: { release: { kind: 'builtin', version: '1.0.0' } },
    previous: null, automaticAllowed: false });
  expect((await update({ automatic: true }).expect(409)).body.error.code).toBe('GAME_AUTO_UPDATE_NOT_ALLOWED');
});

test('warm install checks the online file list even if the local hash list matches', async () => {
  await prepare().expect(200);
  entry.meta.files = [{ path: 'index.html', sha256: 'f'.repeat(64) }];
  await refresh();
  const res = await update().expect(400);
  expect(res.body.error.code).toBe('GAME_CACHE_FILE_MISMATCH');
});

test('new directory releases do not change renderer, configuration or the core of a pinned built-in', async () => {
  builtin(pack('1.0.0', { params: [{ key: 'old', default: 1 }] }));
  const fixed = { kind: 'builtin', version: '1.0.0' };
  entry = pack('1.1.0', { params: [{ key: 'new', default: 2 }] });
  const installed = (await update().expect(200)).body;
  expect((await detail(fixed).expect(200)).body.params).toEqual([{ key: 'old', default: 1 }]);
  expect((await detail(installed.release).expect(200)).body.params).toEqual([{ key: 'new', default: 2 }]);
  entry = pack('1.2.0');
  await refresh();
  global.fetch.mockClear();
  await prepare({ release: fixed }).expect(200);
  expect((await start(fixed).expect(200)).body).toMatchObject({ release: fixed,
    gamePath: `/games/${id}/index.html`, runtime: { snapshot: { version: '1.0.0' } } });
  expect(global.fetch).not.toHaveBeenCalled();
  expect(games.getGameById(id).version).toBe('1.1.0');
  await request(app).post('/runtime/start').send({ gameId: id, release: fixed, gamePath: installed.localGamePath }).expect(409);
});

test('explicit rollback changes the next selection, leaves the running session and both configs unchanged, and persists', async () => {
  builtin(entry);
  entry = pack('1.1.0');
  const v1 = (await update().expect(200)).body.release;
  entry = pack('1.2.0');
  await refresh();
  const v2 = (await update().expect(200)).body.release;
  const played = (release, value) => request(app).post('/games/played').send({ id, release, parameters: { value } });
  await played(v1, 11).expect(200);
  await played(v2, 22).expect(200);
  await start(v2).expect(200);
  const sessionId = host.getStatus().sessionId;
  await select(v1).expect(200);
  expect(host.getStatus()).toMatchObject({ running: true, sessionId, snapshot: { version: '1.2.0', release: v2 } });
  expect((await status()).body).toMatchObject({ current: { release: v1 }, previous: { release: v2 }, automaticAllowed: false });
  expect((await detail(v1).expect(200)).body.lastParams).toEqual({ value: 11 });
  expect((await detail(v2).expect(200)).body.lastParams).toEqual({ value: 22 });
  host.stop();
  expect((await update({ automatic: true }).expect(409)).body.error.code).toBe('GAME_AUTO_UPDATE_NOT_ALLOWED');
  await select({ kind: 'builtin', version: '1.0.0' }).expect(200);
  expect((await detail(v2).expect(200)).body.version).toBe('1.2.0');
  jest.resetModules();
  expect(require('../services/gameService').getGameById(id).version).toBe('1.0.0');
});

test('automatic update cannot first install, run over a live session, or accept permissions on someone’s behalf', async () => {
  expect((await update({ automatic: true }).expect(409)).body.error.code).toBe('GAME_AUTO_UPDATE_NOT_ALLOWED');
  const v1 = (await update().expect(200)).body.release;
  await start(v1).expect(200);
  entry = pack('1.1.0');
  await refresh();
  expect((await update({ automatic: true }).expect(409)).body.error.code).toBe('GAME_RELEASE_BUSY');
  host.stop();
  await update({ automatic: true }).expect(200);
  entry = pack('1.2.0', { permissions: ['microphone'] });
  // A missing registry declaration cannot hide a permission in the verified archive.
  entry.meta.permissions = [];
  entry.meta.manifest = { ...entry.meta.manifest, permissions: [] };
  await refresh();
  const refused = await update({ automatic: true, acceptPermissions: true }).expect(409);
  expect(refused.body.error).toMatchObject({ code: 'GAME_PERMISSION_CONSENT_REQUIRED',
    details: { addedPermissions: ['microphone'], removedPermissions: [] } });
  expect(fs.existsSync(path.join(process.env.BACKEND_DATA_DIR, 'game-cache', id, '1.2.0'))).toBe(false);
  await update({ acceptPermissions: true }).expect(409);
  await update({ acceptPermissions: true, acceptedPermissions: ['unrelated'] }).expect(409);
  await update({ acceptPermissions: true, acceptedPermissions: ['microphone'] }).expect(200);
  expect(games.getGameById(id).permissions).toEqual(['microphone']);
  entry = pack('1.3.0');
  await refresh();
  expect((await status()).body.latest).toMatchObject({ requiresPermissionConsent: true, permissionChanges: { removed: ['microphone'] } });
  await update({ automatic: true }).expect(409);
});

test('an automatic download cannot activate if the old release starts during the download', async () => {
  const { release } = (await update().expect(200)).body;
  entry = pack('1.1.0');
  await refresh();
  let begin, finish;
  const downloading = new Promise((resolve) => { begin = resolve; });
  const reply = new Promise((resolve) => { finish = resolve; });
  global.fetch.mockImplementation(async () => { begin(); return reply; });
  const pending = update({ automatic: true }).then((res) => res);
  await downloading;
  try {
    await start(release).expect(200);
  } finally {
    finish({ ok: true, arrayBuffer: async () => entry.bytes });
  }
  const refused = await pending;
  expect(refused.status).toBe(409);
  expect(refused.body.error.code).toBe('GAME_RELEASE_BUSY');
  expect(host.getStatus().snapshot.release).toEqual(release);
  expect(games.getGameById(id).release).toEqual(release);
  expect(fs.existsSync(path.join(process.env.BACKEND_DATA_DIR, 'game-cache', id, '1.1.0'))).toBe(false);
});

test('website install uses only the official directory and registers reviewed community games without launching', async () => {
  const official = pack('1.0.0', { hosted: false });
  official.meta.official = false;
  const custom = pack('9.0.0', { hosted: false });
  custom.meta.official = true;
  const source = process.env.GAME_REGISTRY_URL = 'https://example.test/catalog.json';
  global.fetch.mockImplementation(async (url) => {
    if (url === source) return { ok: true, json: async () => ({ games: [custom.meta] }) };
    if (url === officialSource) return { ok: true, json: async () => ({ games: [official.meta] }) };
    expect(url).toBe(new URL(official.meta.packageUrl, officialSource).href);
    return { ok: true, arrayBuffer: async () => official.bytes };
  });
  expect((await refresh()).body).toMatchObject({ officialSource: false, games: [{ official: false }] });
  expect((await request(app).get(`/cache/status/${id}?official=1&refresh=1`).expect(200)).body)
    .toMatchObject({ officialSource: true, latest: { official: false, release: { registrySource: officialSource, version: '1.0.0' } } });
  const installed = (await request(app).post(`/cache/install/${id}`).expect(200)).body;
  expect((await request(app).get('/games').expect(200)).body).toEqual([expect.objectContaining({
    id, official: false, release: { ...installed.release, registrySource: officialSource }, lastPlayed: null,
  })]);
  expect(host.getStatus().running).toBe(false);
  expect((await request(app).get(`/registry/${id}?launch=1`).expect(200)).body.release).toEqual(installed.release);
  const switchedSource = { ...installed.release, registrySource: source };
  await detail(switchedSource).expect(409);
  await select(switchedSource).expect(409);
  const falseUpdate = { ...switchedSource, kind: 'registry', version: custom.meta.version, packageSha256: custom.meta.packageSha256 };
  expect((await prepare({ release: falseUpdate }).expect(409)).body.error.code).toBe('GAME_RELEASE_CONFLICT');
});

test('pinned reads never fetch, repair or start a corrupted package; explicit repair rechecks its ZIP', async () => {
  const { release } = (await update().expect(200)).body;
  fs.unlinkSync(path.join(process.env.BACKEND_DATA_DIR, 'game-cache', id, '1.0.0', 'game.js'));
  global.fetch.mockClear();
  await detail(release).expect(503);
  await prepare({ release }).expect(503);
  await start(release).expect(503);
  expect(global.fetch).not.toHaveBeenCalled();
  await update().expect(200);
  await detail(release).expect(200);
});

test('a client version requirement is exposed and rejects installation before download', async () => {
  entry.meta.minClientVersion = '200.0.0';
  expect((await status()).body.latest).toMatchObject({ minClientVersion: '200.0.0', compatible: false });
  expect((await update().expect(409)).body.error.code).toBe('GAME_RUNTIME_INCOMPATIBLE');
  expect(downloads).toBe(0);
});

test('bundled legacy renderers ship with matching core versions and runtime bridge', () => {
  delete process.env.BACKEND_GAMES_DIR;
  for (const key of ['pressure-edging-v2', 'surge-edging']) {
    const game = games.getGameById(key);
    const dir = key === 'surge-edging' ? games.bundledRenderer : path.join(games.getGameRoot(), key);
    expect(game.version).toBe(host.coreResolver.createCore(key).snapshot().version);
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf8')).toContain('/bridge-api/game-runtime-bridge.js');
  }
});
