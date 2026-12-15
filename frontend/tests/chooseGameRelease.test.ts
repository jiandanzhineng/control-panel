import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as vue from 'vue'
import * as catalog from '../src/play/gameCatalog.ts'
import * as library from '../src/play/library.ts'
import * as releaseHelpers from '../src/play/gameRelease.ts'
import * as errors from '../src/api/errorMessage.ts'
import type { chooseGameRelease } from '../src/composables/chooseGameRelease.ts'

const { outputText } = ts.transpileModule(readFileSync(new URL('../src/composables/chooseGameRelease.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const release = { kind: 'registry', version: '2.0.0', registrySource: 'https://example.test/registry.json', packageSha256: 'a'.repeat(64) } as const
const latest = { id: 'demo', release, cacheable: true, compatible: true }
const current = { id: 'demo', release: { kind: 'builtin', version: '1.0.0' } as catalog.ReleaseIdentity }
const status: catalog.GameSelection = { current, latest, previous: null, builtin: current, hasUpdate: true }

function setup(actions: Array<'confirm' | 'cancel' | 'close'>, onFirst?: (options: any) => void) {
  const shown: Array<{ title: string; message: string | (() => vue.VNode) }> = []
  const remember = test.mock.fn()
  const setInstalling = test.mock.fn()
  const modules: Record<string, unknown> = {
    vue, '../api/errorMessage': errors, '../play/gameCatalog': catalog, '../play/library': library, '../play/gameRelease': releaseHelpers,
    'element-plus': { ElCheckbox: { name: 'ElCheckbox' }, ElMessageBox: async (options: typeof shown[number]) => {
      shown.push(options)
      if (shown.length === 1) onFirst?.(options)
      const action = actions.shift()
      assert.ok(action, 'unexpected dialog')
      if (action === 'confirm') return action
      throw action
    } },
  }
  const exports = {} as { chooseGameRelease: typeof chooseGameRelease }
  runInNewContext(outputText, { exports, require: (name: string) => modules[name] })
  return { shown, remember, setInstalling, choose: (s = status) => exports.chooseGameRelease(s,
    (key, values) => key + (values?.permissions ? `: ${values.permissions}` : values?.version ? `: ${values.version}` : ''),
    { manual: false, isCurrent: () => true, skip: () => false, remember, setInstalling }) }
}

test('choosing old with the checkbox records just that target; closing and choosing old never download', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected install') })
  const old = setup(['cancel'], ({ message }) => message().children[2].props['onUpdate:modelValue'](true))
  assert.equal(await old.choose(), current)
  assert.equal(old.remember.mock.calls[0].arguments[0], latest)
  const closed = setup(['close'])
  assert.equal(await closed.choose(), null)
  assert.equal(fetch.mock.callCount(), 0)
})

test('new permissions disclosed by verification require fresh consent for the same pinned target', async (t) => {
  const candidate = { ...latest, requiresPermissionConsent: true, permissionChanges: { added: ['declared'], removed: [] } }
  const installed = { ...release, kind: 'cache' }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ game: {
    id: 'demo', gamePath: '/games/cache/demo/2.0.0/index.html', release: installed,
  }, release: installed }))
  fetch.mock.mockImplementationOnce(async () => Response.json({ error: { code: 'GAME_PERMISSION_CONSENT_REQUIRED',
    details: { addedPermissions: ['declared', 'actual'], removedPermissions: ['removed'] } } }, { status: 409 }))
  const flow = setup(['confirm', 'confirm', 'confirm'])
  assert.deepEqual((await flow.choose({ ...status, latest: candidate }))?.release, installed)
  assert.deepEqual(flow.shown.map(d => d.title), ['gameCatalog.updateTitle', 'gameCatalog.permissionTitle', 'gameCatalog.permissionTitle'])
  assert.deepEqual(fetch.mock.calls.map(c => JSON.parse(c.arguments[1].body)), [
    { release, acceptPermissions: true, acceptedPermissions: ['declared'] },
    { release, acceptPermissions: true, acceptedPermissions: ['declared', 'actual', 'removed'] },
  ])
})

test('failed download allows old release fallback and never automatically retries', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { code: 'GAME_CACHE_UNAVAILABLE' } }, { status: 503 }))
  assert.equal(await setup(['confirm', 'cancel']).choose(), current)
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), { release })
})

test('offline damaged v2 with stale latest offers verified v1, selecting it only after confirmation', async (t) => {
  const prior = { ...release, kind: 'cache', version: '1.0.0', packageSha256: 'b'.repeat(64) } as const
  const previous = { id: 'demo', release: prior, gamePath: '/games/cache/demo/1.0.0/index.html' }
  const damaged = { id: 'demo', current: null, builtin: null, previous, latest, hasUpdate: false,
    registryStale: true, error: 'current package unavailable' }
  const fetch = t.mock.method(globalThis, 'fetch', async (path: string) => Response.json(
    path.includes('/status/') ? damaged : { game: previous, release: prior },
  ))
  const selection = await catalog.getGameSelection('demo')
  const cancel = setup(['cancel'])
  assert.equal(await cancel.choose(selection), null)
  assert.equal(cancel.shown[0].message, 'gameCatalog.recoverPrevious: 1.0.0')
  assert.equal(fetch.mock.callCount(), 1)
  const confirmed = setup(['confirm'])
  assert.deepEqual(await confirmed.choose(selection), previous)
  assert.equal(confirmed.remember.mock.calls[0].arguments[0], selection.latest)
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), ['/api/game-cache/status/demo', '/api/game-cache/select/demo'])
  assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body), { release: prior })
  await assert.rejects(setup([]).choose({ ...selection, previous: null }), { code: 'GAME_CACHE_UNAVAILABLE' })
  assert.equal(fetch.mock.callCount(), 2)
})
