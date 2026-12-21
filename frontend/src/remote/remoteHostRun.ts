import type { GameRuntimeSnapshot } from '../api/gameRuntime'
import type { RemoteGameStatus } from '../api/remoteGame'

export interface RemoteHostRunTarget {
  gameId: string
  gameSessionId: string
}

export type RemoteHostRunStatus = RemoteGameStatus & {
  snapshot?: (GameRuntimeSnapshot & { gameSessionId?: string | null }) | null
}

// active 只代表房间还在。桥用外层 ID 发命令；client.snapshot 可能没有内层 ID，
// 而 game.snapshot 在结束后仍会携带原局 ID。
export function activeRemoteGameSessionId(status: RemoteHostRunStatus | null | undefined): string | null {
  const snapshot = status?.snapshot
  if (!status?.active || !status.gameSessionId || !snapshot || snapshot.ended) return null
  if (status.role === 'operator' && status.authorized === false) return null
  if (snapshot.gameSessionId && snapshot.gameSessionId !== status.gameSessionId) return null
  return status.gameSessionId
}

export function classifyRemoteHostFrame(
  target: RemoteHostRunTarget,
  status: RemoteHostRunStatus | null | undefined,
  matchedStartMs?: number,
): 'waiting' | 'reconnecting' | 'preparing' | 'running' | 'ended' {
  if (status?.connected === false || status?.waitingForHost) return 'reconnecting'
  const snapshot = status?.snapshot
  if (!target.gameSessionId || status?.active !== true || status.role === 'owner' || status.authorized === false || !snapshot) return 'waiting'
  if (target.gameId && snapshot.gameId && snapshot.gameId !== target.gameId) return 'waiting'

  const { gameSessionId } = target
  if (snapshot.ended === true) {
    if ((status.gameSessionId && status.gameSessionId !== gameSessionId)
      || (snapshot.gameSessionId && snapshot.gameSessionId !== gameSessionId)) return 'waiting'
    if (snapshot.gameSessionId === gameSessionId) return 'ended'
    // 宿主结束时会清空 sessionId；本机外层还可能留着缓存 ID。
    // 是无 ID 的结束帧时，须与已确认的本局快照对应。
    if (matchedStartMs && snapshot.startedAtMs === matchedStartMs && snapshot.gameId === target.gameId) return 'ended'
    if (snapshot.gameSessionId === undefined && status.gameSessionId === gameSessionId
      && (!matchedStartMs || !snapshot.startedAtMs || snapshot.startedAtMs === matchedStartMs)) return 'ended'
    return 'waiting'
  }
  if (activeRemoteGameSessionId(status) !== gameSessionId) return 'waiting'
  return snapshot.running === true ? 'running' : 'preparing'
}

export function remoteHostStopPayload(target: RemoteHostRunTarget, gameName?: string) {
  // 不从状态流补停止 ID：它可能是上局、同名新局或重连后其他房间的缓存。
  if (!target.gameSessionId) return null
  return { gameSessionId: target.gameSessionId, gameId: target.gameId || undefined, gameName }
}
