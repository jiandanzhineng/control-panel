import type { GameRuntimeSnapshot } from '../api/gameRuntime'
import type { RemoteGameStatus } from '../api/remoteGame'

export interface RemoteHostRunTarget {
  gameId: string
  gameSessionId: string
}

export type RemoteHostRunStatus = RemoteGameStatus & {
  snapshot?: (GameRuntimeSnapshot & { gameSessionId?: string | null }) | null
}

export function classifyRemoteHostFrame(
  target: RemoteHostRunTarget,
  status: RemoteHostRunStatus | null | undefined,
  matchedStartMs?: number,
): 'waiting' | 'reconnecting' | 'running' | 'ended' {
  if (status?.connected === false || status?.waitingForHost) return 'reconnecting'
  const snapshot = status?.snapshot
  if (!target.gameSessionId || status?.active !== true || status.role === 'owner' || status.authorized === false || !snapshot) return 'waiting'
  if (target.gameId && snapshot.gameId && snapshot.gameId !== target.gameId) return 'waiting'

  const { gameSessionId } = target
  if ((status.gameSessionId && status.gameSessionId !== gameSessionId)
    || (snapshot.gameSessionId && snapshot.gameSessionId !== gameSessionId)) return 'waiting'

  if (snapshot.ended === true) {
    if (snapshot.gameSessionId === gameSessionId) return 'ended'
    // 宿主结束时会清空 sessionId；本机外层还可能留着缓存 ID。
    // 是无 ID 的结束帧时，须与已确认的本局快照对应。
    if (matchedStartMs && snapshot.startedAtMs === matchedStartMs && snapshot.gameId === target.gameId) return 'ended'
    if (snapshot.gameSessionId === undefined && status.gameSessionId === gameSessionId
      && (!matchedStartMs || !snapshot.startedAtMs || snapshot.startedAtMs === matchedStartMs)) return 'ended'
    return 'waiting'
  }
  // 游戏 iframe 的桥只读取外层 ID，外层没确认本局时不能挂载它。
  return status.gameSessionId === gameSessionId && snapshot.running === true ? 'running' : 'waiting'
}

export function remoteHostStopPayload(target: RemoteHostRunTarget, gameName?: string) {
  // 不从状态流补停止 ID：它可能是上局、同名新局或重连后其他房间的缓存。
  if (!target.gameSessionId) return null
  return { gameSessionId: target.gameSessionId, gameId: target.gameId || undefined, gameName }
}
