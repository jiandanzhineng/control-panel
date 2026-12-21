// 被控端远程托管游戏状态跟踪（模块级单例）：RemoteSessionBar 与 RemoteSessionView 共用一份流。
// 仅在 role === 'owner' && live 时订阅 /api/game-runtime/stream（失败自动回落 /api/game-runtime/status 轮询）。
import { computed, shallowRef } from 'vue'
import { getGameRuntimeStatus, type GameRuntimeStatus } from '../api/gameRuntime'
import { createGameStateStream, type GameStateStreamHandle } from '../play/gameStateStreamClient'
import { isOwnerRemoteGameActive, type OwnerGameState } from '../remote/remoteOwnerGame'
import { useRemoteSession } from './useRemoteSession'

const runtimeStatus = shallowRef<GameRuntimeStatus | null>(null)
let stream: GameStateStreamHandle | null = null
let generation = 0

function startTracking(): void {
  if (stream) return
  const token = ++generation
  let hasStreamState = false
  void getGameRuntimeStatus()
    .then((status) => {
      if (token === generation && !hasStreamState) runtimeStatus.value = status
    })
    .catch(() => {})
  stream = createGameStateStream({
    url: '/api/game-runtime/stream',
    poll: () => getGameRuntimeStatus(),
    onState: (next) => {
      if (token !== generation) return
      hasStreamState = true
      runtimeStatus.value = next as GameRuntimeStatus
    },
  })
  stream.start()
}

function stopTracking(): void {
  generation += 1
  if (stream) {
    stream.stop()
    stream = null
  }
  runtimeStatus.value = null
}

export function useOwnerRemoteGame() {
  const session = useRemoteSession()
  const state = computed<OwnerGameState>(() => ({
    role: session.role.value,
    live: session.ui.value.live,
    remoteSessionId: session.sessionId.value,
    runtime: runtimeStatus.value,
  }))
  const active = computed(() => isOwnerRemoteGameActive(state.value))

  return {
    status: computed(() => runtimeStatus.value),
    state,
    active,
    startTracking,
    stopTracking,
  }
}
