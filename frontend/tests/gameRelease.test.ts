import assert from 'node:assert/strict'
import test from 'node:test'
import { gameMetadataUrl, selectGameRelease } from '../src/play/gameRelease.ts'
import { gameLaunchWarning, isHostRuntime, requestGameStart } from '../src/play/launchGame.ts'
import { friendlyMessage } from '../src/api/errorMessage.ts'

const version = '2.0.0'
const packageSha256 = 'a'.repeat(64)
const localGamePath = '/games/cache/demo/2.0.0/index.html'
const prepared = { localGamePath, version, packageSha256 }
const externalUrl = 'https://example.test/demo'
const proxy = '/games/proxy/https/example.test/demo'
const remote = { source: 'remote', version, packageSha256, externalUrl, gamePath: proxy }

test('cache launches always confirm the downloaded package even when the registry supplies an external URL', () => {
  const release = { kind: 'cache' as const, version, packageSha256 }
  assert.equal(gameLaunchWarning({ release, externalUrl }), 'package')
  assert.equal(gameLaunchWarning({ release }), 'package')
  assert.equal(gameLaunchWarning({ externalUrl }), 'page')
  assert.equal(gameLaunchWarning({ release: { kind: 'builtin', version } }), null)
})

test('remote requests launch selection, saved games ignore stale URL hints, pure links use external metadata', () => {
  assert.equal(gameMetadataUrl('a+b', 'remote', ''), '/api/game-registry/a%2Bb?launch=1')
  for (const source of ['saved', 'builtin', '']) {
    assert.equal(gameMetadataUrl('demo', source, source ? externalUrl : ''), '/api/games/demo')
  }
  assert.equal(gameMetadataUrl('external', '', externalUrl), `/api/games/external/meta?url=${encodeURIComponent(externalUrl)}`)
})

test('selected builtins and explicit external links skip prepare', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  for (const meta of [
    { source: 'builtin', version, gamePath: '/games/demo/index.html' },
    { source: 'saved', origin: 'external', version, gamePath: proxy, externalUrl },
  ]) {
    assert.deepEqual(await selectGameRelease('demo', meta), {
      version, gamePath: meta.gamePath, cached: false, packageSha256: '',
    })
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('remote, cached, and old proxy records all prepare the selected version even without a cacheable flag', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(prepared))
  for (const meta of [
    { ...remote, cacheable: false },
    { source: 'saved', origin: 'remote', cached: true, version, localGamePath, packageSha256 },
    { gamePath: localGamePath, version, packageSha256 },
    { source: 'saved', origin: 'remote', gamePath: proxy, version, externalUrl, packageSha256: '' },
  ]) {
    const release = await selectGameRelease('demo', meta)
    assert.deepEqual(release, { gamePath: localGamePath, cached: true, version, packageSha256 })
    const [url, init] = fetch.mock.calls.at(-1).arguments
    assert.equal(url, '/api/game-cache/prepare/demo')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body), { version, packageSha256: meta.packageSha256 })
  }
  assert.equal(fetch.mock.callCount(), 4)
})

test('offline, error responses and invalid releases stop launch without returning the proxy', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  await assert.rejects(selectGameRelease('demo', remote), { code: 'GAME_CACHE_UNAVAILABLE' })
  fetch.mock.mockImplementation(async () => Response.json({ error: { code: 'GAME_CORE_INVALID', message: 'detail' } }, { status: 409 }))
  await assert.rejects(selectGameRelease('demo', remote), { code: 'GAME_CORE_INVALID', message: 'detail' })
  for (const patch of [
    { localGamePath: proxy }, { localGamePath: externalUrl }, { localGamePath: '' },
    { version: '2.1.0' }, { packageSha256: 'b'.repeat(64) },
    { localGamePath: '/games/cache/demo/1.0.0/index.html' },
    { localGamePath: '/games/cache/other/2.0.0/index.html' },
  ]) {
    fetch.mock.mockImplementation(async () => Response.json({ ...prepared, ...patch }))
    await assert.rejects(selectGameRelease('demo', remote), { code: 'GAME_RELEASE_CHANGED' })
  }
  assert.equal(fetch.mock.callCount(), 9)
})

test('deferred start posts the selected path and version and returns the host path from the acknowledgement', async (t) => {
  const gamePath = localGamePath + '?session=1'
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: true, deferred: true, gamePath, runtime: { mode: 'host' },
  }))
  const result = await requestGameStart('demo', {}, { rounds: 3 }, true, { gamePath: localGamePath, version })
  assert.equal(isHostRuntime(result), true)
  assert.equal(result.deferred, true)
  assert.equal(result.gamePath, gamePath)
  assert.equal(result.version, version)
  const [url, init] = fetch.mock.calls[0].arguments
  assert.equal(url, '/api/games/demo/start')
  assert.equal(init.method, 'POST')
  assert.deepEqual(JSON.parse(init.body), {
    deviceMapping: {}, parameters: { rounds: 3 }, source: 'local', defer: true, gamePath: localGamePath, version,
  })
})

test('start rejects a proxy or changed version and preserves localized backend errors', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, gamePath: proxy }))
  const start = () => requestGameStart('demo', {}, {}, false, { gamePath: localGamePath, version })
  await assert.rejects(start(), { code: 'GAME_RELEASE_CHANGED' })
  fetch.mock.mockImplementation(async () => Response.json({ ok: true }))
  await assert.rejects(start(), { code: 'GAME_RELEASE_CHANGED' })
  fetch.mock.mockImplementation(async () => Response.json({ gamePath: localGamePath, version: '1.0.0' }))
  await assert.rejects(start(), { code: 'GAME_RELEASE_CHANGED' })
  for (const [code, key] of Object.entries({
    GAME_CACHE_UNAVAILABLE: 'cacheUnavailable', GAME_RELEASE_CHANGED: 'releaseChanged',
    GAME_RUNTIME_INCOMPATIBLE: 'runtimeIncompatible', GAME_CORE_INVALID: 'coreInvalid',
  })) {
    fetch.mock.mockImplementation(async () => Response.json({ error: { code, message: 'raw' } }, { status: 409 }))
    await assert.rejects(start(), (error) => friendlyMessage(error, k => k) === `playConfig.${key}`)
  }
})
