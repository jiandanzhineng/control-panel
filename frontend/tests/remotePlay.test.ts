import assert from 'node:assert/strict'
import test from 'node:test'

import { needsFrontendOccupy, playEndedMessageKey, playLabel, preemptedLocalPlay, shouldClearActivePlayOnRemoteEnd } from '../src/remote/remotePlay.ts'

test('preemptedLocalPlay returns the previous play only when it disappears', () => {
  const a = { gameId: 'a', gameName: 'A' }
  assert.deepEqual(preemptedLocalPlay(a, null), a)
  assert.deepEqual(preemptedLocalPlay(a, undefined), a)
  assert.equal(preemptedLocalPlay(a, a), null)
  assert.equal(preemptedLocalPlay(a, { gameId: 'b' }), null)
  assert.equal(preemptedLocalPlay(null, null), null)
  assert.equal(preemptedLocalPlay(undefined, a), null)
})

test('playLabel prefers gameName then gameId', () => {
  assert.equal(playLabel({ gameId: 'a', gameName: 'A' }), 'A')
  assert.equal(playLabel({ gameId: 'a', gameName: null }), 'a')
  assert.equal(playLabel(null), '')
})

test('needsFrontendOccupy only covers carriers the host cannot see', () => {
  // 页面式游戏与 HostRuntime 由后端启动接口登记（被拒即不启动）
  assert.equal(needsFrontendOccupy('game'), false)
  // 插件（以及缺省）在被控端没有载体事件，前端要自己登记
  assert.equal(needsFrontendOccupy('plugin'), true)
  assert.equal(needsFrontendOccupy(null), true)
  assert.equal(needsFrontendOccupy(undefined), true)
})

test('playEndedMessageKey distinguishes a host preempt from a host stop', () => {
  assert.equal(playEndedMessageKey('host-local-play'), 'remoteSession.play.preempted')
  assert.equal(playEndedMessageKey('host-stopped'), 'remoteSession.play.ended')
  assert.equal(playEndedMessageKey('remote-stop'), 'remoteSession.play.ended')
  assert.equal(playEndedMessageKey(null), 'remoteSession.play.ended')
})

test('shouldClearActivePlayOnRemoteEnd only clears plays owned by the ended remote session', () => {
  assert.equal(shouldClearActivePlayOnRemoteEnd(null, { sessionEnded: true, endedSessionId: 's1' }), false)
  // 远程托管局：随所属会话结束清理；其它会话结束不误清
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g1', carrierType: 'game', remoteHost: true, remoteSessionId: 's1' }, { sessionEnded: true, endedSessionId: 's1' }),
    true,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g1', carrierType: 'game', remoteHost: true, remoteSessionId: 's1' }, { sessionEnded: true, endedSessionId: 's2' }),
    false,
  )
  // 远控模式下启动的本机游戏/插件（带 remoteSessionId）：仅所属会话结束时清理
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g1', carrierType: 'game', remoteSessionId: 's1' }, { sessionEnded: true, endedSessionId: 's1' }),
    true,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'p1', carrierType: 'plugin', remoteSessionId: 's1' }, { sessionEnded: true, endedSessionId: 's1' }),
    true,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'p1', carrierType: 'plugin', remoteSessionId: 's1' }, { sessionEnded: true, endedSessionId: 's2' }),
    false,
  )
  // 待授权期间或本机模式启动的本机插件/游戏（无 remoteSessionId）：远程取消/结束时绝不误停误清
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'p1', carrierType: 'plugin' }, { sessionEnded: true, endedSessionId: 's1' }),
    false,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g1', carrierType: 'game' }, { sessionEnded: true, endedSessionId: 's1' }),
    false,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'app1', carrierType: 'local-app' }, { sessionEnded: true, endedSessionId: 's1' }),
    false,
  )
  // 显式被控端结束/顶替本机玩法：仅清对应 gameId 的非 remoteHost 玩法
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g1', carrierType: 'game' }, { sessionEnded: true, endedPlayGameId: 'g1' }),
    true,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g1', carrierType: 'game', remoteSessionId: 's1' }, { endedSessionId: 's1', endedPlayGameId: 'g1' }),
    true,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g1', carrierType: 'game', remoteHost: true }, { endedPlayGameId: 'g1' }),
    false,
  )
  assert.equal(
    shouldClearActivePlayOnRemoteEnd({ id: 'g2', carrierType: 'game' }, { endedPlayGameId: 'g1' }),
    false,
  )
})
