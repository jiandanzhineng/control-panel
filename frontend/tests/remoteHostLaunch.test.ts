import assert from 'node:assert/strict'
import test from 'node:test'

import {
  decideRemoteHostLaunch, matchesRemoteRelease, remoteGameVersionMatches, remoteStartFields, sessionRemoteRelease,
} from '../src/remote/remoteHostLaunch.ts'

const remoteGames = [
  { id: 'maid-punishment', version: '1.2.0', runtimeMode: 'host' },
  { id: 'surge-edging', runtimeMode: 'host' },
  { id: 'page-game', version: '1.0.0', runtimeMode: 'page' },
]

test('not operator remote: always local', () => {
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: false, gameId: 'maid-punishment', localIsHost: true, localVersion: '1.2.0', remoteGames }), 'local')
})

test('operator remote + hosted on controlled side with same version: remote', () => {
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: true, gameId: 'maid-punishment', localIsHost: true, localVersion: '1.2.0', remoteGames }), 'remote')
})

test('remote did not report version: not blocked', () => {
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: true, gameId: 'surge-edging', localIsHost: true, localVersion: '', remoteGames }), 'remote')
})

test('version mismatch is reported, not silently run locally', () => {
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: true, gameId: 'maid-punishment', localIsHost: true, localVersion: '1.1.0', remoteGames }), 'version_mismatch')
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: true, gameId: 'maid-punishment', localIsHost: false, localVersion: '', remoteGames }), 'version_mismatch')
})

test('local host game missing on controlled side: not_hosted', () => {
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: true, gameId: 'new-host', localIsHost: true, localVersion: '1.0.0', remoteGames }), 'not_hosted')
})

test('page games stay local in remote mode', () => {
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: true, gameId: 'page-game', localIsHost: false, localVersion: '1.0.0', remoteGames }), 'local')
  assert.equal(decideRemoteHostLaunch({ isOperatorRemote: true, gameId: 'other', localIsHost: false, localVersion: '', remoteGames: [] }), 'local')
})

test('remoteGameVersionMatches trims and compares', () => {
  assert.equal(remoteGameVersionMatches(' 1.0.0 ', '1.0.0'), true)
  assert.equal(remoteGameVersionMatches('1.0.0', null), true)
  assert.equal(remoteGameVersionMatches('', '1.0.0'), false)
  assert.equal(remoteGameVersionMatches('1.0.1', '1.0.0'), false)
})

test('mobile rows use version for builtins and require matching package digests for installed games', () => {
  const version = '1.2.0'
  const builtin = { kind: 'builtin', version } as const
  const cache = { kind: 'cache', version, registrySource: 'https://example.test/registry.json', packageSha256: 'a'.repeat(64) } as const
  const row = { id: 'demo', runtimeMode: 'host', version, source: 'builtin' }
  const pkg = { ...row, source: 'package', packageSha256: 'A'.repeat(64) }
  assert.equal(matchesRemoteRelease(builtin, row), true)
  assert.equal(matchesRemoteRelease(builtin, { version }), true)
  assert.equal(matchesRemoteRelease(builtin, { version: '1.1.0' }), false)
  assert.equal(matchesRemoteRelease(builtin, {}), false)
  assert.equal(matchesRemoteRelease(builtin, pkg), false)
  assert.equal(matchesRemoteRelease(cache, row), false)
  assert.equal(matchesRemoteRelease(cache, pkg), true)
  assert.equal(matchesRemoteRelease(cache, { ...pkg, packageSha256: 'b'.repeat(64) }), false)
  assert.deepEqual(remoteStartFields(builtin, row), { version })
  assert.deepEqual(remoteStartFields(cache, pkg), { version, packageSha256: cache.packageSha256 })
  assert.deepEqual(remoteStartFields(cache, { release: cache }), { version, release: cache, packageSha256: cache.packageSha256 })
  assert.equal(matchesRemoteRelease(cache, { ...pkg, release: { ...cache, registrySource: 'https://other.test' } }), false)
  assert.equal(matchesRemoteRelease(cache, { ...pkg, release: cache, packageSha256: 'b'.repeat(64) }), false)
  assert.equal(matchesRemoteRelease(cache, { release: cache }), true)
  assert.equal(matchesRemoteRelease(cache, sessionRemoteRelease('demo', { games: [pkg], snapshot: {} })!), true)
  assert.equal(sessionRemoteRelease('missing', { games: [pkg], snapshot: {} }), undefined)
})

test('PC 对 PC：被控端内置托管包的行带 builtin 来源和发行身份时可以开局', () => {
  const version = '2.2.7'
  const builtin = { kind: 'builtin', version } as const
  const pcRow = { id: 'pressure-edging-v2', runtimeMode: 'host', version, source: 'builtin', release: builtin }
  assert.equal(matchesRemoteRelease(builtin, pcRow), true)
  assert.equal(matchesRemoteRelease(builtin, { ...pcRow, source: 'package' }), false)
})
