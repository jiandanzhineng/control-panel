import assert from 'node:assert/strict'
import test from 'node:test'
import {
  autoUpdateCandidate, getGameSelection, isSkippedRelease, launchChoice, mutateRelease,
  parseRelease, skipRelease, type CatalogGame, type GameSelection, type ReleaseIdentity,
} from '../src/play/gameCatalog.ts'
import { compatibleParameters } from '../src/play/compatibleParameters.ts'

const id = 'demo'
const release: ReleaseIdentity = { kind: 'registry', version: '2.1.0', registrySource: 'https://example.test/registry.json', packageSha256: 'a'.repeat(64) }
const current: CatalogGame = { id, release: { kind: 'builtin', version: '1.0.0' }, gamePath: '/games/demo/index.html' }
const latest: CatalogGame = { id, release, cacheable: true, compatible: true, requiresPermissionConsent: false, permissionChanges: { added: [], removed: [] } }
const status: GameSelection = { current, builtin: current, previous: null, latest, hasUpdate: true }
const noSkip = () => false

test('before start, updates are opt-in and offline keeps the current package', () => {
  assert.equal(launchChoice(status, false, noSkip), 'update')
  assert.equal(launchChoice(status, false, () => true), 'local')
  assert.equal(launchChoice(status, true, () => true), 'update')
  assert.equal(launchChoice({ ...status, registryStale: true }, true, noSkip), 'local')
  assert.equal(launchChoice({ ...status, latest: { ...latest, compatible: false } }, true, noSkip), 'local')
  assert.equal(launchChoice({ ...status, latest: { ...latest, conflict: true } }, true, noSkip), 'local')
  assert.equal(launchChoice({ ...status, current: null }, false, noSkip), 'download')
  assert.equal(launchChoice({ ...status, current: null, registryStale: true }, false, noSkip), 'unavailable')
})

test('automatic updates require an installed package, no pin, and positively unchanged permissions', () => {
  assert.equal(autoUpdateCandidate(status, noSkip), latest)
  for (const patch of [{ current: null }, { automaticAllowed: false }, { registryStale: true },
    { latest: { ...latest, permissionChanges: { added: ['feature'], removed: [] } } },
    { latest: { ...latest, permissionChanges: { added: [], removed: ['feature'] } } },
    { latest: { ...latest, requiresPermissionConsent: undefined } }]) {
    assert.equal(autoUpdateCandidate({ ...status, ...patch }, noSkip), null)
  }
  assert.equal(autoUpdateCandidate(status, () => true), null)
})

test('mute/rollback suppression is scoped to release version, source and digest', () => {
  const values = new Map<string, string>()
  const storage = { setItem: (k: string, v: string) => values.set(k, v), getItem: (k: string) => values.get(k) } as Storage
  skipRelease(id, release, storage)
  assert.equal(isSkippedRelease(id, { ...release, kind: 'cache' }, storage), true)
  assert.equal(isSkippedRelease(id, { ...release, version: '3.0.0' }, storage), false)
  assert.equal(isSkippedRelease(id, { ...release, registrySource: 'https://other.test' }, storage), false)
  assert.equal(isSkippedRelease(id, { ...release, packageSha256: 'f'.repeat(64) }, storage), false)
  assert.deepEqual(parseRelease(JSON.stringify(release)), release)
  assert.throws(() => parseRelease(JSON.stringify({ ...release, packageSha256: '' })), { code: 'GAME_RELEASE_CHANGED' })
})

test('selection API separates official requests, user consent, auto updates, and local rollback', async (t) => {
  const installed = { ...release, kind: 'cache' }
  const game = { id, gamePath: `/games/cache/${id}/${release.version}/index.html`, release: installed }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ game, release: installed }))
  await getGameSelection('a+b', { official: true, refresh: true })
  assert.equal(fetch.mock.calls[0].arguments[0], '/api/game-cache/status/a%2Bb?refresh=1&official=1')
  assert.deepEqual(await mutateRelease(id, release, { acceptedPermissions: ['feature'] }), game)
  await mutateRelease(id, release, { automatic: true, acceptedPermissions: ['feature'] })
  await mutateRelease(id, installed as ReleaseIdentity, { rollback: true })
  assert.deepEqual(fetch.mock.calls.slice(1).map(c => [c.arguments[0], JSON.parse(c.arguments[1].body)]), [
    ['/api/game-cache/prepare/demo', { release, acceptPermissions: true, acceptedPermissions: ['feature'] }],
    ['/api/game-cache/prepare/demo', { release, automatic: true }],
    ['/api/game-cache/select/demo', { release: installed }],
  ])
  fetch.mock.mockImplementation(async () => Response.json({ game, release: { ...installed, registrySource: 'https://other.test' } }))
  await assert.rejects(mutateRelease(id, release), { code: 'GAME_RELEASE_CHANGED' })
  fetch.mock.mockImplementation(async () => Response.json({ error: { code: 'GAME_PERMISSION_CONSENT_REQUIRED', details: { addedPermissions: ['feature'] } } }, { status: 409 }))
  await assert.rejects(mutateRelease(id, release), { code: 'GAME_PERMISSION_CONSENT_REQUIRED', details: { addedPermissions: ['feature'] } })
})

test('configuration migration keeps only compatible keys and does not mutate the saved data', () => {
  const fields = [{ key: 'rounds', type: 'number', min: 1, max: 3, default: 2 }, { key: 'flag', type: 'boolean', default: false },
    { key: 'mode', type: 'enum', enum: ['a'], default: 'a' }, { key: 'new', type: 'string', default: 'default' },
    { key: 'limit', type: 'number', unit: 'ms', device: 'input', default: 100 }]
  const old = fields.filter(f => f.key !== 'new').map(f => f.key === 'limit' ? { ...f, unit: 's' } : f)
  const saved = { rounds: 8, flag: true, mode: 'b', removed: 'keep disk', limit: 2 }
  assert.deepEqual(compatibleParameters(fields, saved, old), { rounds: 2, flag: true, mode: 'a', new: 'default', limit: 100 })
  assert.equal(saved.removed, 'keep disk')
})
