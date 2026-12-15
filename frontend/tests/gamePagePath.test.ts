import assert from 'node:assert/strict'
import test from 'node:test'
import { buildGameRuntimePageSrc, readRemoteGame, resolveGamePagePath } from '../src/play/gamePagePath.ts'
import { pinnedGameUrl, type ReleaseIdentity } from '../src/play/gameCatalog.ts'

const gamePath = '/games/cache/demo/1.3.0/index.html'
const release: ReleaseIdentity = { kind: 'cache', version: '1.3.0', packageSha256: 'a'.repeat(64), registrySource: 'https://example.test/registry.json' }
const meta = { id: 'demo', gamePath, version: release.version, release }

test('runtime page preserves the release path and appends mode and language', () => {
  assert.equal(buildGameRuntimePageSrc('/games/demo/index.html', 'host', 'zh', 'zh-CN'), '/games/demo/index.html?runtime=host&locale=zh&localeTag=zh-CN')
  assert.equal(buildGameRuntimePageSrc(`${gamePath}?x=1`, 'remote'), `${gamePath}?x=1&runtime=remote`)
  assert.equal(buildGameRuntimePageSrc('', 'host'), '')
})

test('existing unpinned metadata is revalidated with the exact local release', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(meta))
  assert.equal(await resolveGamePagePath('demo'), gamePath)
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), ['/api/games/demo', pinnedGameUrl('demo', release)])
})

test('room entry verifies the local release for a mobile peer and never downloads on a mismatch', async (t) => {
  const builtin = { kind: 'builtin', version: release.version } as const
  const row = { version: builtin.version }
  const local = { id: 'demo', gamePath: '/games/demo/index.html', release: builtin, params: [{ key: 'rounds' }] }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(local))
  assert.deepEqual(await readRemoteGame('demo', row), local)
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), ['/api/games/demo', pinnedGameUrl('demo', builtin)])
  fetch.mock.mockImplementation(async () => Response.json(meta))
  assert.equal(await readRemoteGame('demo', row), null)
  assert.equal(await readRemoteGame('demo', { ...row, packageSha256: 'b'.repeat(64) }), null)
  assert.deepEqual(await readRemoteGame('demo', { ...row, packageSha256: release.packageSha256 }), meta)
  assert.ok(fetch.mock.calls.every(c => String(c.arguments[0]).startsWith('/api/games/') && !c.arguments[1]))
})

test('missing, corrupt, legacy proxy and mismatched builds never download or fall back', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 404 }))
  assert.equal(await resolveGamePagePath('demo'), '')
  fetch.mock.mockImplementation(async () => Response.json({ ...meta, release: undefined, origin: 'remote', gamePath: '/games/proxy/demo' }))
  assert.equal(await resolveGamePagePath('demo'), '')
  fetch.mock.mockImplementation(async () => Response.json({ ...meta, release: { ...release, version: '2.0.0' } }))
  assert.equal(await resolveGamePagePath('demo', release), '')
  fetch.mock.mockImplementation(async () => Response.json({ ...meta, release: { ...release, packageSha256: 'b'.repeat(64) } }))
  assert.equal(await resolveGamePagePath('demo', release), '')
  fetch.mock.mockImplementation(async () => Response.json(meta))
  assert.equal(await resolveGamePagePath('demo', release, '1.3.0'), gamePath)
  assert.equal(await resolveGamePagePath('demo', release, '1.4.0'), '')
  assert.equal(await resolveGamePagePath('demo', { ...release, kind: 'registry' }), '')
  assert.equal(fetch.mock.callCount(), 6)
  assert.ok(fetch.mock.calls.every(c => String(c.arguments[0]).startsWith('/api/games/')))
})
