import assert from 'node:assert/strict'
import test from 'node:test'

import { decideRemoteHostLaunch, remoteGameVersionMatches } from '../src/remote/remoteHostLaunch.ts'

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
