const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

jest.mock('../utils/logger', () => ({}));
jest.mock('../services/gameRegistryService', () => ({
  getGameById: jest.fn(),
  getCachedPackage: jest.fn(),
  getSource: jest.fn(() => 'https://registry.example.test/root/registry.json'),
}));

const registry = require('../services/gameRegistryService');
const service = require('../services/gameCacheService');
const ID = 'demo-game';
const VERSION = '1.0.0';

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function createPackage(entries) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) {
    zip.addFile(name, Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

function createUnsafePackage(name) {
  const zip = new AdmZip();
  zip.addFile('index.html', Buffer.from(indexHtml(), 'utf8'));
  zip.addFile('evil.js', Buffer.from('bad', 'utf8'));
  zip.getEntries().find((entry) => entry.entryName === 'evil.js').entryName = name;
  return zip.toBuffer();
}

function filesOf(entries) {
  return Object.entries(entries).map(([name, data]) => ({
    path: name, size: Buffer.byteLength(data), sha256: sha256(data),
  }));
}

const entries = {
  'index.html': indexHtml(),
  'game.js': 'throw new Error("must not execute");',
  'assets/sample.bin': Buffer.from([0, 255, 1, 128]),
};

function indexHtml(id = 'demo-game', version = '1.0.0') {
  return `<!doctype html><html><head>
<script id="game-manifest" type="application/json">
{ "id": "${id}", "title": "Demo", "version": "${version}", "devices": [], "params": [] }
</script>
</head><body><script src="game.js"></script></body></html>`;
}

describe('gameCacheService', () => {
  let tempDir;
  let previousDataDir;
  let previousFetch;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-cache-service-'));
    previousDataDir = process.env.BACKEND_DATA_DIR;
    previousFetch = global.fetch;
    process.env.BACKEND_DATA_DIR = path.join(tempDir, 'data');
    registry.getGameById.mockReset();
    registry.getCachedPackage.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    restoreEnv('BACKEND_DATA_DIR', previousDataDir);
    global.fetch = previousFetch;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function cachedPath(name = '') {
    return path.join(process.env.BACKEND_DATA_DIR, 'game-cache', ID, VERSION, name);
  }

  function readMeta() {
    return JSON.parse(fs.readFileSync(cachedPath('.cache-meta.json'), 'utf8'));
  }

  function writeMeta(meta) {
    fs.writeFileSync(cachedPath('.cache-meta.json'), JSON.stringify(meta));
  }

  function legacyCache(hash) {
    for (const [name, data] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(cachedPath(name)), { recursive: true });
      fs.writeFileSync(cachedPath(name), data);
    }
    writeMeta({ id: ID, version: VERSION, packageSha256: hash, installedAt: 1234 });
  }

  function mockRegistryWithPackage(buffer, overrides = {}) {
    const digest = sha256(buffer);
    registry.getGameById.mockResolvedValue({
      id: 'demo-game',
      title: 'Demo',
      version: '1.0.0',
      packageUrl: 'https://example.test/demo-game-1.0.0.zip',
      packageSha256: digest,
      source: 'remote',
      ...overrides,
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => buffer,
    });
    return digest;
  }

  it('installs a valid package and reports cache hit on second install', async () => {
    const buffer = createPackage({
      'index.html': indexHtml(),
      'game.js': 'window.demo = true;\n',
    });
    const digest = mockRegistryWithPackage(buffer);
    const first = await service.installGame('demo-game');
    expect(first).toMatchObject({
      id: 'demo-game',
      cacheable: true,
      installed: true,
      version: '1.0.0',
      packageSha256: digest,
      localGamePath: '/games/cache/demo-game/1.0.0/index.html',
    });
    expect(fs.existsSync(path.join(process.env.BACKEND_DATA_DIR, 'game-cache', 'demo-game', '1.0.0', 'index.html'))).toBe(true);

    const second = await service.installGame('demo-game');
    expect(second.installed).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('resolves relative packageUrl against the registry source URL', async () => {
    const buffer = createPackage({
      'index.html': indexHtml(),
      'game.js': 'window.demo = true;\n',
    });
    mockRegistryWithPackage(buffer, {
      externalUrl: 'https://registry.example.test/root/games/demo-game/index.html',
      packageUrl: 'packages/demo-game-1.0.0-abcd1234.zip',
    });
    await service.installGame('demo-game');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://registry.example.test/root/packages/demo-game-1.0.0-abcd1234.zip',
      { redirect: 'follow', signal: expect.any(AbortSignal) },
    );
  });

  it('rejects packages with a sha256 mismatch', async () => {
    const buffer = createPackage({
      'index.html': indexHtml(),
      'game.js': 'window.demo = true;\n',
    });
    mockRegistryWithPackage(buffer, { packageSha256: '0'.repeat(64) });
    await expect(service.installGame('demo-game')).rejects.toMatchObject({ code: 'GAME_CACHE_SHA_MISMATCH' });
    expect(fs.existsSync(path.join(process.env.BACKEND_DATA_DIR, 'game-cache', 'demo-game', '1.0.0'))).toBe(false);
  });

  it.each([
    '../evil.js', 'assets/./evil.js', 'assets//evil.js', 'a\\..\\evil.js', '/evil.js',
    'C:/evil.js', 'file:stream', 'aux.js', 'assets./evil.js', '.CACHE-META.JSON', 'INDEX.html',
  ])('rejects unsafe or colliding zip entry %s', async (name) => {
    const buffer = createUnsafePackage(name);
    mockRegistryWithPackage(buffer);
    await expect(service.installGame('demo-game')).rejects.toMatchObject({ code: 'GAME_CACHE_UNSAFE_ZIP' });
    expect(fs.existsSync(cachedPath())).toBe(false);
  });

  it.each([
    ['malformed ZIP', Buffer.from('not a ZIP')],
    ['missing index.html', createPackage({ 'game.js': 'window.demo = true;\n' })],
    ['missing manifest', createPackage({ 'index.html': '<html></html>' })],
  ])('rejects a matching package hash with %s', async (_, buffer) => {
    mockRegistryWithPackage(buffer);
    await expect(service.installGame(ID)).rejects.toMatchObject({ code: 'GAME_CACHE_INVALID_PACKAGE' });
    expect(fs.existsSync(cachedPath())).toBe(false);
  });

  it('rejects manifest id or version mismatches', async () => {
    const buffer = createPackage({
      'index.html': indexHtml('other-game', '1.0.0'),
      'game.js': 'window.demo = true;\n',
    });
    mockRegistryWithPackage(buffer);
    await expect(service.installGame('demo-game')).rejects.toMatchObject({ code: 'GAME_CACHE_MANIFEST_MISMATCH' });
  });

  it.each([
    ['v2', filesOf(entries)],
    ['v1', []],
  ])('persists every %s file and returns only the original manifest offline', async (_, files) => {
    const digest = mockRegistryWithPackage(createPackage(entries), { files, title: 'Registry only' });
    await service.installGame(ID);
    expect(readMeta().files).toEqual(expect.arrayContaining(filesOf(entries)));
    registry.getGameById.mockClear();
    global.fetch.mockClear();
    expect(service.verifiedCache(ID, VERSION, digest.toUpperCase())).toEqual({
      id: ID, version: VERSION, title: 'Demo', devices: [], params: [],
    });
    expect(service.verifiedCache(ID, VERSION, '0'.repeat(64))).toBeNull();
    expect(service.verifiedCache(ID, VERSION)).toBeNull();
    expect(service.verifiedCache(ID, '1.0.1', digest)).toBeNull();
    expect(registry.getGameById).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    fs.writeFileSync(cachedPath('game.js'), 'broken');
    expect(service.verifiedCache(ID, VERSION, digest)).toBeNull();
    expect((await service.getStatus(ID)).installed).toBe(false);
  });

  it.each([
    ['wrong digest', (files) => { files[1].sha256 = '0'.repeat(64); }],
    ['wrong size', (files) => { files[2].size++; }],
    ['no digest', (files) => { delete files[1].sha256; }],
    ['missing file', (files) => { files[1].path = 'missing.js'; }],
    ['unlisted file', (files) => { files.pop(); }],
    ['duplicate file', (files) => { files.push(files[1]); }],
    ['unsafe path', (files) => { files[1].path = 'assets/../game.js'; }],
  ])('rejects a valid ZIP with registry mismatch: %s', async (_, change) => {
    const files = filesOf(entries);
    change(files);
    mockRegistryWithPackage(createPackage(entries), { files });
    await expect(service.installGame(ID)).rejects.toMatchObject({ code: 'GAME_CACHE_FILE_MISMATCH' });
    expect(fs.existsSync(cachedPath())).toBe(false);
  });

  it.each([
    ['missing file', () => fs.unlinkSync(cachedPath('game.js'))],
    ['same-size corruption', () => fs.writeFileSync(cachedPath('assets/sample.bin'), Buffer.alloc(4))],
    ['extra file', () => fs.writeFileSync(cachedPath('injected.js'), 'bad')],
    ['bad metadata', () => fs.writeFileSync(cachedPath('.cache-meta.json'), '{')],
    ['missing manifest', () => fs.writeFileSync(cachedPath('index.html'), '<html>')],
  ])('misses and repairs %s on reinstall', async (_, damage) => {
    const digest = mockRegistryWithPackage(createPackage(entries), { files: filesOf(entries) });
    await service.installGame(ID);
    damage();
    expect(service.verifiedCache(ID, VERSION, digest)).toBeNull();
    expect(await service.getStatus(ID)).toMatchObject({ installed: false, needsUpdate: true, localGamePath: null });
    expect((await service.installGame(ID)).installed).toBe(true);
    expect(service.verifiedCache(ID, VERSION, digest)).toMatchObject({ id: ID });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('checks manifest identity even when the recorded file digest matches', async () => {
    const hash = 'a'.repeat(64);
    legacyCache(hash);
    const html = indexHtml(ID, '2.0.0');
    fs.writeFileSync(cachedPath('index.html'), html);
    writeMeta({ ...readMeta(), files: filesOf({ ...entries, 'index.html': html }) });
    expect(service.verifiedCache(ID, VERSION, hash)).toBeNull();
  });

  it('checks the current registry even if local digests were changed along with the files', async () => {
    mockRegistryWithPackage(createPackage(entries), { files: filesOf(entries) });
    await service.installGame(ID);
    fs.writeFileSync(cachedPath('game.js'), 'changed');
    writeMeta({ ...readMeta(), files: filesOf({ ...entries, 'game.js': 'changed' }) });
    expect((await service.getStatus(ID)).installed).toBe(false);
  });

  it('only upgrades a legacy cache after checking the original registry inventory', async () => {
    const hash = mockRegistryWithPackage(createPackage(entries), { files: filesOf(entries) });
    legacyCache(hash);
    expect(service.verifiedCache(ID, VERSION, hash)).toBeNull();
    expect(readMeta()).not.toHaveProperty('files');
    expect((await service.getStatus(ID)).installed).toBe(true);
    expect(readMeta()).toMatchObject({ files: expect.arrayContaining(filesOf(entries)), installedAt: 1234 });
    expect(service.verifiedCache(ID, VERSION, hash)).toMatchObject({ id: ID });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('redownloads a legacy package without a registry inventory instead of trusting local bytes', async () => {
    const hash = mockRegistryWithPackage(createPackage(entries), { files: [] });
    legacyCache(hash);
    fs.writeFileSync(cachedPath('game.js'), 'changed');
    await service.installGame(ID);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(cachedPath('game.js'), 'utf8')).toBe(entries['game.js']);
    expect(service.verifiedCache(ID, VERSION, hash)).toMatchObject({ id: ID });
  });

  it('uses verified ZIP bytes to detect damage during extraction even without registry files', async () => {
    mockRegistryWithPackage(createPackage(entries), { files: [] });
    const write = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      const bytes = path.basename(file) === 'game.js' ? Buffer.alloc(data.length) : data;
      return write(file, bytes, options);
    });
    await expect(service.installGame(ID)).rejects.toMatchObject({ code: 'GAME_CACHE_FILE_MISMATCH' });
    expect(fs.existsSync(cachedPath())).toBe(false);
  });

  it.each(['absent list', 'wrong package hash', 'damaged file', 'incomplete list'])(
    'does not bless legacy contents with %s', async (reason) => {
      const files = filesOf(entries);
      if (reason === 'absent list') files.length = 0;
      if (reason === 'incomplete list') files.pop();
      const hash = mockRegistryWithPackage(createPackage(entries), { files });
      legacyCache(reason === 'wrong package hash' ? '0'.repeat(64) : hash);
      if (reason === 'damaged file') fs.writeFileSync(cachedPath('game.js'), 'changed');
      expect((await service.getStatus(ID)).installed).toBe(false);
      global.fetch.mockResolvedValueOnce({ ok: false, status: 503 });
      await expect(service.installGame(ID)).rejects.toMatchObject({ code: 'GAME_CACHE_DOWNLOAD_FAILED' });
      expect(readMeta()).not.toHaveProperty('files');
      expect(service.verifiedCache(ID, VERSION, hash)).toBeNull();
    },
  );

  it('shares a single download between concurrent installs of the same package', async () => {
    mockRegistryWithPackage(createPackage(entries), { files: filesOf(entries) });
    const results = await Promise.all([service.installGame(ID), service.installGame(ID)]);
    expect(results[0].installed).toBe(true);
    expect(results[1]).toEqual(results[0]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['headers', 'body'])('aborts stalled %s, clears the in-flight job and permits retry', async (stage) => {
    jest.useFakeTimers();
    mockRegistryWithPackage(createPackage(entries));
    const never = new Promise(() => {});
    global.fetch.mockImplementationOnce(async () => stage === 'headers' ? never : { ok: true, arrayBuffer: () => never });
    const failure = expect(service.installGame(ID)).rejects.toMatchObject({ code: 'GAME_CACHE_DOWNLOAD_TIMEOUT', status: 504 });
    await jest.advanceTimersByTimeAsync(61000);
    await failure;
    expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect((await service.installGame(ID)).installed).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps a working package when a same-version replacement fails validation or promotion', async () => {
    const oldHash = mockRegistryWithPackage(createPackage(entries));
    await service.installGame(ID);
    const replacement = { ...entries, 'game.js': 'new' };
    const buffer = createPackage(replacement);
    mockRegistryWithPackage(buffer, { files: filesOf(entries) });
    await expect(service.installGame(ID)).rejects.toMatchObject({ code: 'GAME_CACHE_FILE_MISMATCH' });
    expect(service.verifiedCache(ID, VERSION, oldHash)).toMatchObject({ id: ID });

    const newHash = mockRegistryWithPackage(buffer, { files: filesOf(replacement) });
    const rename = fs.renameSync;
    const spy = jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (path.basename(source) === 'unpack' && target === cachedPath()) throw new Error('promotion failed');
      return rename(source, target);
    });
    await expect(service.installGame(ID)).rejects.toThrow('promotion failed');
    spy.mockRestore();
    expect(service.verifiedCache(ID, VERSION, oldHash)).toMatchObject({ id: ID });
    expect(service.verifiedCache(ID, VERSION, newHash)).toBeNull();
    await service.installGame(ID);
    expect(service.verifiedCache(ID, VERSION, newHash)).toMatchObject({ id: ID });
  });

  it.each(['.', '..', '...', 'x.', ' x', 'AUX', 'con.txt', 'C:', 'a/b', 'a\\b', 'name\0'])(
    'rejects unsafe id or version %j before touching disk', (part) => {
      expect(() => service.gameCacheDir(part, VERSION)).toThrow(expect.objectContaining({ code: 'GAME_CACHE_INVALID_ID' }));
      expect(() => service.deleteCache(ID, part)).toThrow(expect.objectContaining({ code: 'GAME_CACHE_INVALID_ID' }));
      expect(() => service.deleteGameCaches(part)).toThrow(expect.objectContaining({ code: 'GAME_CACHE_INVALID_ID' }));
      expect(service.verifiedCache(ID, part, 'a'.repeat(64))).toBeNull();
    },
  );

  it('never follows a linked resource directory even if its content matches', async () => {
    const hash = mockRegistryWithPackage(createPackage(entries), { files: filesOf(entries) });
    await service.installGame(ID);
    const outside = path.join(tempDir, 'outside');
    fs.renameSync(cachedPath('assets'), outside);
    fs.symlinkSync(outside, cachedPath('assets'), 'junction');
    expect(service.verifiedCache(ID, VERSION, hash)).toBeNull();
    expect((await service.getStatus(ID)).installed).toBe(false);
  });

  it('refuses to read, replace or delete through a linked game root', async () => {
    const hash = mockRegistryWithPackage(createPackage(entries));
    await service.installGame(ID);
    const root = path.dirname(cachedPath());
    const outside = path.join(tempDir, 'outside');
    fs.renameSync(root, outside);
    fs.symlinkSync(outside, root, 'junction');
    expect(service.verifiedCache(ID, VERSION, hash)).toBeNull();
    await expect(service.installGame(ID)).rejects.toMatchObject({ code: 'GAME_CACHE_UNSAFE_PATH' });
    expect(() => service.deleteCache(ID, VERSION)).toThrow(expect.objectContaining({ code: 'GAME_CACHE_UNSAFE_PATH' }));
    expect(fs.existsSync(path.join(outside, VERSION, 'index.html'))).toBe(true);
  });

  it('deletes installed cache and reports uninstalled status', async () => {
    const buffer = createPackage({
      'index.html': indexHtml(),
      'game.js': 'window.demo = true;\n',
    });
    mockRegistryWithPackage(buffer);
    await service.installGame('demo-game');
    expect(service.deleteCache('demo-game', '1.0.0')).toEqual({ ok: true });
    const status = await service.getStatus('demo-game');
    expect(status).toMatchObject({ installed: false, cacheable: true, version: '1.0.0' });
  });

  it('deletes every cached version for a game', () => {
    const gameCacheRoot = path.join(process.env.BACKEND_DATA_DIR, 'game-cache', 'demo-game');
    fs.mkdirSync(path.join(gameCacheRoot, '1.0.0'), { recursive: true });
    fs.mkdirSync(path.join(gameCacheRoot, '2.0.0'), { recursive: true });

    expect(service.deleteGameCaches('demo-game')).toEqual({ ok: true });
    expect(fs.existsSync(gameCacheRoot)).toBe(false);
    expect(service.deleteGameCaches('demo-game')).toEqual({ ok: false, notFound: true });
  });
});
