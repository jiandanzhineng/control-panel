const fs = require('fs');
const os = require('os');
const path = require('path');

// Keep log flushing timers out of the request deadline assertions.
jest.mock('../utils/logger', () => ({ warn: jest.fn() }));

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

describe('gameRegistryService', () => {
  let tempDir;
  let previousDataDir;
  let previousSource;
  let previousFetch;
  let previousGamesDir;

  beforeEach(() => {
    previousGamesDir = process.env.BACKEND_GAMES_DIR;
    process.env.BACKEND_GAMES_DIR = require('./helpers/hostFixtureEnv').FIXTURE_GAMES_DIR;
    jest.resetModules();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-registry-service-'));
    previousDataDir = process.env.BACKEND_DATA_DIR;
    previousSource = process.env.GAME_REGISTRY_URL;
    previousFetch = global.fetch;
    process.env.BACKEND_DATA_DIR = path.join(tempDir, 'data');
    process.env.GAME_REGISTRY_URL = 'https://game.example.test/registry.json';
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    restoreEnv('BACKEND_DATA_DIR', previousDataDir);
    restoreEnv('GAME_REGISTRY_URL', previousSource);
    restoreEnv('BACKEND_GAMES_DIR', previousGamesDir);
    global.fetch = previousFetch;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function mockRegistry(data) {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => data,
    });
  }

  function registry(version = '1.0.0') {
    return { games: [{ id: 'demo', version, path: 'games/demo/index.html' }] };
  }

  it('loads schema v2 registry entries without warning and preserves v2 fields', async () => {
    mockRegistry({
      schemaVersion: 2,
      games: [{
        id: 'demo-game',
        title: 'Demo Game',
        description: 'Demo',
        version: '1.2.3',
        path: 'games/demo-game/index.html',
        sha256: 'b'.repeat(64),
        size: 32,
        packageUrl: 'packages/demo-game-1.2.3-abcd1234.zip',
        packageSha256: 'a'.repeat(64),
        packageSize: 512,
        cacheable: true,
        allowedOrigins: ['https://api.example.test'],
        files: [
          { path: 'index.html', sha256: 'c'.repeat(64), size: 20 },
          { path: 'game.js', sha256: 'd'.repeat(64), size: 12 },
        ],
      }],
    });

    const service = require('../services/gameRegistryService');
    const list = await service.listForClient({ force: true });
    expect(list.schemaWarning).toBeNull();
    expect(list.games[0]).toMatchObject({
      id: 'demo-game',
      gamePath: '/games/proxy/https/game.example.test/games/demo-game/index.html',
      externalUrl: 'https://game.example.test/games/demo-game/index.html',
      allowedOrigins: ['https://api.example.test'],
      files: [
        { path: 'index.html', sha256: 'c'.repeat(64), size: 20 },
        { path: 'game.js', sha256: 'd'.repeat(64), size: 12 },
      ],
    });

    const detail = await service.getGameById('demo-game');
    expect(detail).toMatchObject({
      id: 'demo-game',
      external: true,
      allowedOrigins: ['https://api.example.test'],
      files: [
        { path: 'index.html', sha256: 'c'.repeat(64), size: 20 },
        { path: 'game.js', sha256: 'd'.repeat(64), size: 12 },
      ],
    });
  });

  it('carries i18n from entry.manifest and falls back to top-level i18n', async () => {
    mockRegistry({
      schemaVersion: 2,
      games: [
        {
          id: 'with-manifest',
          title: 'With Manifest',
          version: '1.0.0',
          path: 'games/with-manifest/index.html',
          devices: [{ id: 'role', label: 'Role' }],
          manifest: {
            i18n: {
              en: { title: 'Manifest EN', description: 'EN desc', devices: { role: 'English role' } },
            },
          },
        },
        {
          id: 'legacy',
          title: 'Legacy',
          version: '1.0.0',
          path: 'games/legacy/index.html',
          i18n: { zh: { title: '旧条目' } },
        },
      ],
    });

    const service = require('../services/gameRegistryService');
    const list = await service.listForClient({ force: true });
    const withManifest = list.games.find((g) => g.id === 'with-manifest');
    expect(withManifest.i18n.en).toMatchObject({
      title: 'Manifest EN',
      description: 'EN desc',
      devices: { role: 'English role' },
    });
    const legacy = list.games.find((g) => g.id === 'legacy');
    expect(legacy.i18n.zh.title).toBe('旧条目');

    const detail = await service.getGameById('with-manifest');
    expect(detail.i18n.en.title).toBe('Manifest EN');
  });

  it('trusts official flags and legacy builtin hints only from the exact official source', async () => {
    const service = require('../services/gameRegistryService');
    const builtin = require('../services/gameService').scanHtmlGames()[0];
    const row = (id, extra) => ({ ...registry().games[0], id, ...extra });
    mockRegistry({ schemaVersion: 2, games: [
      row(builtin.id, {}),
      row('former-builtin', { source: 'builtin' }),
      row('reviewed-community', { source: 'builtin', official: false, test: true, manifest: { test: false } }),
      row('official-v2', { official: true, test: false, manifest: { test: true }, releaseNotes: 'New', minClientVersion: '200.0.0' }),
      row('unmarked-community', { source: 'online' }),
    ] });
    expect((await service.listForClient()).games).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: builtin.id })]));
    expect((await service.getGameById('official-v2')).official).toBe(false);
    process.env.GAME_REGISTRY_URL = service.DEFAULT_SOURCE;
    const official = await service.listForClient({ force: true });
    expect(official).toMatchObject({ officialSource: true, clientVersion: expect.any(String) });
    expect(official.games).toMatchObject([
      { id: builtin.id, official: true }, { official: true }, { official: false, test: true },
      { official: true, test: false, releaseNotes: 'New', minClientVersion: '200.0.0', compatible: false }, { official: false },
    ]);
    expect(global.fetch).toHaveBeenLastCalledWith(service.DEFAULT_SOURCE, expect.objectContaining({ redirect: 'error' }));
  });

  it('uses the desktop key of minClientVersions and ignores the legacy floor when it exists', async () => {
    const service = require('../services/gameRegistryService');
    const row = (id, extra) => ({ ...registry().games[0], id, ...extra });
    mockRegistry({ schemaVersion: 2, games: [
      row('both', { minClientVersion: '200.0.0', minClientVersions: { desktop: '0.0.1', mobile: '200.0.0' } }),
      row('pc-too-old', { minClientVersions: { desktop: '200.0.0' } }),
      row('mobile-only-floor', { minClientVersion: '200.0.0', minClientVersions: { mobile: '200.0.0' } }),
      row('in-manifest', { minClientVersion: '200.0.0', manifest: { minClientVersions: { desktop: '0.0.1' } } }),
      row('legacy', { minClientVersion: '200.0.0' }),
    ] });
    const games = Object.fromEntries((await service.listForClient({ force: true })).games.map((g) => [g.id, g]));
    expect(games.both).toMatchObject({ minClientVersion: '0.0.1', compatible: true });
    expect(games['pc-too-old']).toMatchObject({ minClientVersion: '200.0.0', compatible: false });
    expect(games['mobile-only-floor']).toMatchObject({ minClientVersion: null, compatible: true });
    expect(games['in-manifest']).toMatchObject({ compatible: true });
    expect(games.legacy).toMatchObject({ compatible: false });
    expect(service.meetsClientRequirement({ minClientVersion: '200.0.0', minClientVersions: {} })).toBe(true);
    expect(service.meetsClientRequirement({ minClientVersions: { desktop: '200.0.0' } })).toBe(false);
    expect(service.meetsClientRequirement({ minClientVersion: '0.0.1' })).toBe(true);
  });

  it('treats the bundled community baseline as official only from the official source with the right author', async () => {
    const service = require('../services/gameRegistryService');
    const row = (id, extra) => ({ ...registry().games[0], id, ...extra });
    const games = [row('surge-edging', { official: false, authorName: 'DK' }), row('other', { official: false, authorName: 'DK' })];
    mockRegistry({ schemaVersion: 2, games });
    expect((await service.listForClient({ force: true })).games.map((g) => g.official)).toEqual([false, false]);
    process.env.GAME_REGISTRY_URL = service.DEFAULT_SOURCE;
    expect((await service.listForClient({ force: true })).games.map((g) => [g.id, g.official]))
      .toEqual([['surge-edging', true], ['other', false]]);
    games[0].authorName = 'someone';
    expect((await service.listForClient({ force: true })).games[0].official).toBe(false);
  });

  it('coalesces concurrent forced requests without committing an obsolete response', async () => {
    const service = require('../services/gameRegistryService');
    let finish;
    global.fetch = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
    const list = service.listForClient({ force: true });
    const detail = service.getGameById('demo', { force: true });
    finish({ ok: true, json: async () => registry('2.0.0') });
    expect((await list).games[0].version).toBe('2.0.0');
    expect((await detail).version).toBe('2.0.0');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('returns the fetch error when no cached registry is available', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    const service = require('../services/gameRegistryService');
    const list = await service.listForClient({ force: true });
    expect(list.games).toEqual([]);
    expect(list.stale).toBe(true);
    expect(list.error).toMatch(/offline/);
  });

  it.each(['manifest', 'legacy'])('shares %s metadata between list and detail', async (format) => {
    const metadata = {
      runtime: 'host', core: 'game-core.js', howTo: 'Instructions',
      models: [{ task: 'speech' }], permissions: ['microphone'],
      test: true, category: 'practice', tags: ['demo'],
    };
    const entry = registry().games[0];
    mockRegistry({ games: [format === 'manifest'
      ? { ...entry, runtime: 'legacy', manifest: { ...metadata, id: 'other', source: 'local' } }
      : { ...entry, ...metadata }] });
    const service = require('../services/gameRegistryService');
    const [game] = (await service.listForClient()).games;
    expect(game).toMatchObject({ ...metadata, id: 'demo', source: 'remote' });
    expect(game).not.toHaveProperty('i18n');
    expect(await service.getGameById('demo')).toEqual({ ...game, external: true });
  });

  it('can force a detail refresh within the TTL and updates the list too', async () => {
    mockRegistry(registry());
    const service = require('../services/gameRegistryService');
    await service.listForClient();
    mockRegistry(registry('2.0.0'));
    expect((await service.getGameById('demo')).version).toBe('1.0.0');
    expect((await service.getGameById('demo', { force: true })).version).toBe('2.0.0');
    expect((await service.listForClient()).games[0].version).toBe('2.0.0');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('only falls back to the exact source URL, including after restart', async () => {
    const original = process.env.GAME_REGISTRY_URL;
    mockRegistry(registry());
    const fresh = await require('../services/gameRegistryService').listForClient();
    jest.resetModules();
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    const service = require('../services/gameRegistryService');
    process.env.GAME_REGISTRY_URL = 'https://game.example.test/beta/registry.json';
    expect(await service.listForClient()).toMatchObject({
      source: process.env.GAME_REGISTRY_URL, games: [], stale: true, error: 'offline',
    });
    process.env.GAME_REGISTRY_URL = original;
    expect(await service.listForClient()).toMatchObject({
      source: original, games: fresh.games, fetchedAt: fresh.fetchedAt, stale: true,
    });
  });

  it('recovers only same-source, same-id, same-version and same-digest package evidence', async () => {
    const source = process.env.GAME_REGISTRY_URL;
    const old = {
      ...registry().games[0], packageSha256: 'a'.repeat(64), packageUrl: 'packages/old.zip',
      files: [{ path: 'index.html', size: 42, sha256: 'c'.repeat(64) }],
    };
    require('../utils/fileStorage').setItem('game-registry-cache', { source, data: { games: [old] } });
    mockRegistry({ games: [{ ...old, packageSha256: 'b'.repeat(64), files: undefined, packageUrl: 'packages/new.zip' }] });
    await require('../services/gameRegistryService').loadRegistry({ force: true });
    jest.resetModules();
    const service = require('../services/gameRegistryService');
    const fetch = global.fetch.mockClear();
    expect(service.getCachedPackage({ ...old, packageSha256: old.packageSha256.toUpperCase() }))
      .toMatchObject({ packageUrl: old.packageUrl, files: old.files });
    expect(service.getCachedPackage({ ...old, packageSha256: 'b'.repeat(64) }).files).toBeUndefined();
    expect(service.getCachedPackage({ ...old, version: '2.0.0' })).toBeNull();
    expect(service.getCachedPackage({ ...old, id: 'other' })).toBeNull();
    process.env.GAME_REGISTRY_URL = 'https://other.example.test/registry.json';
    expect(service.getCachedPackage(old)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps historical inventory for the same package if a subsequent catalog omits it', async () => {
    const row = {
      ...registry().games[0], packageSha256: 'a'.repeat(64), packageUrl: 'packages/old.zip',
      files: [{ path: 'index.html', size: 42, sha256: 'c'.repeat(64) }],
    };
    const service = require('../services/gameRegistryService');
    mockRegistry({ games: [row] });
    await service.loadRegistry();
    for (const files of [undefined, []]) {
      mockRegistry({ games: [{ ...row, files }] });
      await service.loadRegistry({ force: true });
      expect(service.getCachedPackage(row).files).toEqual(row.files);
    }
  });

  it.each([
    { data: registry() },
    { source: 'https://game.example.test/registry.json', data: { games: {} } },
  ])('ignores unscoped or invalid persisted data: %j', async (cache) => {
    require('../utils/fileStorage').setItem('game-registry-cache', cache);
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    const service = require('../services/gameRegistryService');
    expect(await service.listForClient()).toMatchObject({ games: [], stale: true, error: 'offline' });
  });

  it('keeps a successful refresh when the cache cannot be written', async () => {
    mockRegistry(registry());
    const service = require('../services/gameRegistryService');
    jest.spyOn(require('../utils/fileStorage'), 'setItem').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(await service.listForClient()).toMatchObject({ stale: false, games: [{ id: 'demo' }] });
    expect(await service.getGameById('demo')).toMatchObject({ id: 'demo' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('uses one timeout for headers and body and aborts even if json ignores the signal', async () => {
    const service = require('../services/gameRegistryService');
    jest.useFakeTimers();
    const json = jest.fn(() => new Promise(() => {}));
    global.fetch = jest.fn(() => new Promise((resolve) => {
      setTimeout(() => resolve({ ok: true, json }), 4000);
    }));
    const pending = service.listForClient();
    await jest.advanceTimersByTimeAsync(4999);
    expect(json).toHaveBeenCalledTimes(1);
    const { signal } = global.fetch.mock.calls[0][1];
    expect(signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(await pending).toMatchObject({ stale: true, games: [], error: 'timeout' });
  });

  it('releases the timeout on success and HTTP failure', async () => {
    const service = require('../services/gameRegistryService');
    jest.useFakeTimers();
    mockRegistry(registry());
    await service.loadRegistry();
    expect(jest.getTimerCount()).toBe(0);
    global.fetch.mockResolvedValueOnce({ ok: false, status: 503 });
    expect((await service.loadRegistry({ force: true })).stale).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('shares a pending non-forced fetch between list and detail', async () => {
    mockRegistry(registry());
    const service = require('../services/gameRegistryService');
    const [list, detail] = await Promise.all([service.listForClient(), service.getGameById('demo')]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(detail).toEqual({ ...list.games[0], external: true });
  });

  it('discards the old response if the environment source changes before any new request', async () => {
    mockRegistry(registry());
    const service = require('../services/gameRegistryService');
    const pending = service.listForClient();
    const source = 'https://other.example.test/registry.json';
    process.env.GAME_REGISTRY_URL = source;
    expect(await pending).toMatchObject({ source, stale: true, games: [] });
    expect(require('../utils/fileStorage').getItem('game-registry-cache')).toBeNull();
  });

  it.each(['success', 'failure'])('ignores a late %s from the previous source', async (result) => {
    delete process.env.GAME_REGISTRY_URL;
    const service = require('../services/gameRegistryService');
    service.setSource('https://old.example.test/registry.json');
    let finishOld;
    global.fetch = jest.fn(() => new Promise((resolve, reject) => {
      finishOld = () => result === 'success'
        ? resolve({ ok: true, json: async () => registry() })
        : reject(new Error('old failure'));
    }));
    const old = service.loadRegistry();
    const source = service.setSource('https://new.example.test/registry.json');
    mockRegistry(registry('2.0.0'));
    const current = await service.loadRegistry();
    finishOld();
    await old;
    expect(await service.loadRegistry()).toEqual(current);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(require('../utils/fileStorage').getItem('game-registry-cache'));
    expect(stored).toMatchObject({ source, data: registry('2.0.0') });
  });

  it('does not let an earlier response overwrite a newer forced refresh of the same source', async () => {
    const service = require('../services/gameRegistryService');
    let finish;
    global.fetch = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
    const old = service.loadRegistry();
    mockRegistry(registry('2.0.0'));
    await service.loadRegistry({ force: true });
    finish({ ok: true, json: async () => registry() });
    await old;
    expect((await service.getGameById('demo')).version).toBe('2.0.0');
    expect(JSON.parse(require('../utils/fileStorage').getItem('game-registry-cache')).data).toEqual(registry('2.0.0'));
  });
});
