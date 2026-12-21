import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isOwnerRemoteGameActive,
  OWNER_GAME_RUNTIME_PATH,
  ownerGameKey,
  shouldExitOwnerGame,
  shouldOpenOwnerGame,
  shouldRecordActiveHostPlay,
  type OwnerGameState,
} from '../src/remote/remoteOwnerGame.ts'

function ownerState(patch: Partial<OwnerGameState> = {}): OwnerGameState {
  return {
    role: 'owner',
    live: true,
    remoteSessionId: 'remote-1',
    runtime: { active: false, source: null, sessionId: null, gameId: null },
    ...patch,
  }
}

test('first remote game start triggers auto-open for live owner', () => {
  const idle = ownerState()
  const started = ownerState({
    runtime: { active: true, source: 'remote', sessionId: 'game-1', gameId: 'rc-car' },
  })
  assert.equal(isOwnerRemoteGameActive(idle), false)
  assert.equal(isOwnerRemoteGameActive(started), true)
  assert.equal(ownerGameKey(started), 'remote-1:game-1')
  assert.equal(shouldOpenOwnerGame(idle, started, null), true)
  // 冷启动直接读到远程游戏在跑：同样触发首次跳转
  assert.equal(shouldOpenOwnerGame(null, started, null), true)
})

test('same session and game only auto-opens once (manual exit is not pulled back)', () => {
  const idle = ownerState()
  const running = ownerState({
    runtime: { active: true, source: 'remote', sessionId: 'game-1', gameId: 'rc-car' },
  })
  const key = ownerGameKey(running)
  assert.equal(key, 'remote-1:game-1')
  // 同局重复状态推送不触发
  assert.equal(shouldOpenOwnerGame(running, running, null), false)
  assert.equal(shouldOpenOwnerGame(running, running, key), false)
  // 用户手动退出后，即使状态流抖动或重新推回同一局，handledKey 阻止再次拉回
  assert.equal(shouldOpenOwnerGame(idle, running, key), false)
  assert.equal(shouldOpenOwnerGame(null, running, key), false)
})

test('a new game session or a new remote session auto-opens again', () => {
  const game1 = ownerState({
    runtime: { active: true, source: 'remote', sessionId: 'game-1', gameId: 'rc-car' },
  })
  const game2 = ownerState({
    runtime: { active: true, source: 'remote', sessionId: 'game-2', gameId: 'rc-car' },
  })
  const nextRemote = ownerState({
    remoteSessionId: 'remote-2',
    runtime: { active: true, source: 'remote', sessionId: 'game-1', gameId: 'rc-car' },
  })
  const key1 = ownerGameKey(game1)
  assert.equal(shouldOpenOwnerGame(game1, game2, key1), true)
  assert.equal(shouldOpenOwnerGame(ownerState(), game2, key1), true)
  assert.equal(shouldOpenOwnerGame(ownerState({ remoteSessionId: 'remote-2' }), nextRemote, key1), true)
})

test('operator, non-live session, and local games never trigger owner auto-open', () => {
  const operatorRunning: OwnerGameState = {
    role: 'operator',
    live: true,
    remoteSessionId: 'remote-1',
    runtime: { active: true, source: 'remote', sessionId: 'game-1', gameId: 'rc-car' },
  }
  const notLive = ownerState({
    live: false,
    runtime: { active: true, source: 'remote', sessionId: 'game-1', gameId: 'rc-car' },
  })
  const localGame = ownerState({
    runtime: { active: true, source: 'local', sessionId: 'game-1', gameId: 'rc-car' },
  })

  assert.equal(shouldOpenOwnerGame(null, operatorRunning, null), false)
  assert.equal(shouldOpenOwnerGame(null, notLive, null), false)
  assert.equal(shouldOpenOwnerGame(ownerState(), localGame, null), false)
})

test('remote game end exits runtime view back to /remote only when on runtime page', () => {
  const running = ownerState({
    runtime: { active: true, source: 'remote', sessionId: 'game-1', gameId: 'rc-car' },
  })
  const ended = ownerState({
    runtime: { active: false, source: null, sessionId: null, gameId: null },
  })
  const sessionEnded = ownerState({
    live: false,
    runtime: { active: false, source: null, sessionId: null, gameId: null },
  })
  const localRunning = ownerState({
    runtime: { active: true, source: 'local', sessionId: 'game-local', gameId: 'rc-car' },
  })

  assert.equal(shouldExitOwnerGame(running, ended, OWNER_GAME_RUNTIME_PATH), true)
  assert.equal(shouldExitOwnerGame(running, sessionEnded, OWNER_GAME_RUNTIME_PATH), true)
  // 已在其他页不再额外跳转
  assert.equal(shouldExitOwnerGame(running, ended, '/remote'), false)
  assert.equal(shouldExitOwnerGame(running, ended, '/home'), false)
  // 仍在运行不退出
  assert.equal(shouldExitOwnerGame(running, running, OWNER_GAME_RUNTIME_PATH), false)
  // 本机游戏结束不受影响
  assert.equal(shouldExitOwnerGame(localRunning, ended, OWNER_GAME_RUNTIME_PATH), false)
})

test('PlayLibrary only skips remote-sourced host game while owner remote session is live', () => {
  const remoteHostRunning = { active: true, runtimeMode: 'host', source: 'remote' }
  const localHostRunning = { active: true, runtimeMode: 'host', source: 'local' }
  const inactive = { active: false, runtimeMode: 'host', source: 'remote' }
  const bridgeRunning = { active: true, runtimeMode: 'bridge', source: 'remote' }

  // 被控端远控会话 live 期间：不写入本地 activePlay，避免游戏库出现本地运行横幅
  assert.equal(shouldRecordActiveHostPlay(remoteHostRunning, { isOwner: true, live: true }), false)
  // 远程会话结束后托管局仍在跑：必须写入 activePlay，保证 /plays 有恢复/停止入口
  assert.equal(shouldRecordActiveHostPlay(remoteHostRunning, { isOwner: false, live: false }), true)
  assert.equal(shouldRecordActiveHostPlay(remoteHostRunning, { isOwner: true, live: false }), true)
  assert.equal(shouldRecordActiveHostPlay(remoteHostRunning, null), true)
  // 本机托管局不受影响
  assert.equal(shouldRecordActiveHostPlay(localHostRunning, { isOwner: true, live: true }), true)
  // 非活跃或非 host 运行模式不写入
  assert.equal(shouldRecordActiveHostPlay(inactive, { isOwner: false, live: false }), false)
  assert.equal(shouldRecordActiveHostPlay(bridgeRunning, { isOwner: false, live: false }), false)
})
