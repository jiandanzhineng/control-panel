import assert from 'node:assert/strict'
import test from 'node:test'

import { buildGameRuntimePageSrc, resolveGamePagePath } from '../src/play/gamePagePath.ts'

test('buildGameRuntimePageSrc appends runtime mode and locale', () => {
  const src = buildGameRuntimePageSrc('/games/pressure-edging-v2/index.html', 'host', 'zh', 'zh-CN')
  assert.equal(src, '/games/pressure-edging-v2/index.html?runtime=host&locale=zh&localeTag=zh-CN')
  const remote = buildGameRuntimePageSrc('/games/cache/surge-edging/1.3.0/index.html?x=1', 'remote')
  assert.equal(remote, '/games/cache/surge-edging/1.3.0/index.html?x=1&runtime=remote')
  assert.equal(buildGameRuntimePageSrc('', 'host'), '')
})

const localGamePath = '/games/cache/demo/1.3.0/index.html'
const proxy = '/games/proxy/https/example.test/demo/index.html'
const selection = { version: '1.3.0', packageSha256: 'a'.repeat(64) }
const prepared = { localGamePath, ...selection }

test('builtin pages need no package request', async (t) => {
  const path = '/games/demo/index.html'
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ gamePath: path }))
  assert.equal(await resolveGamePagePath('demo'), path)
  assert.equal(fetch.mock.callCount(), 1)
})

test('only a missing local game allows unpinned preparation', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => url === '/api/games/demo'
    ? Response.json({}, { status: 404 }) : Response.json(prepared))
  assert.equal(await resolveGamePagePath('demo'), localGamePath)
  const [url, init] = fetch.mock.calls[1].arguments
  assert.equal(url, '/api/game-cache/prepare/demo')
  assert.equal(init.method, 'POST')
  assert.deepEqual(JSON.parse(init.body), {})
})

test('a builtin discovered during prepare is valid only without an existing package selection', async (t) => {
  const builtin = { builtin: true, version: selection.version, localGamePath: '/games/demo/index.html' }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(builtin))
  fetch.mock.mockImplementationOnce(async () => Response.json({}, { status: 404 }))
  assert.equal(await resolveGamePagePath('demo'), builtin.localGamePath)
  fetch.mock.mockImplementationOnce(async () => Response.json({ ...selection, cached: true, localGamePath }))
  assert.equal(await resolveGamePagePath('demo'), '')
})

test('failed lookup, malformed metadata and explicit external pages never trigger an unpinned install', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 500 }))
  fetch.mock.mockImplementationOnce(async () => { throw new Error('offline') })
  fetch.mock.mockImplementationOnce(async () => new Response('not json'), 1)
  fetch.mock.mockImplementationOnce(async () => Response.json({ origin: 'external', gamePath: proxy }), 2)
  assert.equal(await resolveGamePagePath(''), '')
  for (let i = 0; i < 4; i++) assert.equal(await resolveGamePagePath('demo'), '')
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), Array(4).fill('/api/games/demo'))
})

for (const gamePath of [localGamePath, proxy]) {
  test(`revalidate saved ${gamePath} before rendering, with no fallback on failure`, async (t) => {
    const meta = { version: selection.version, gamePath, origin: 'remote', packageSha256: gamePath === proxy ? '' : selection.packageSha256 }
    const fetch = t.mock.method(globalThis, 'fetch', async (url) => url === '/api/games/demo'
      ? Response.json(meta) : Response.json(prepared))
    fetch.mock.mockImplementationOnce(async () => Response.json({}, { status: 503 }), 1)
    assert.equal(await resolveGamePagePath('demo'), '')
    assert.equal(fetch.mock.callCount(), 2)
    assert.equal(await resolveGamePagePath('demo'), localGamePath)
    for (const index of [1, 3]) {
      const [url, init] = fetch.mock.calls[index].arguments
      assert.equal(url, '/api/game-cache/prepare/demo')
      assert.deepEqual(JSON.parse(init.body), { version: meta.version, packageSha256: meta.packageSha256 })
    }
  })
}

test('a different version from prepare cannot replace the saved package', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => url === '/api/games/demo'
    ? Response.json({ ...selection, cached: true, localGamePath })
    : Response.json({ ...prepared, version: '1.4.0', localGamePath: '/games/cache/demo/1.4.0/index.html' }))
  assert.equal(await resolveGamePagePath('demo'), '')
  assert.equal(fetch.mock.callCount(), 2)
})
