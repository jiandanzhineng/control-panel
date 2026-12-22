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

export interface ClassifyRemoteHostOptions {
  /** 本页是否已确认过有效远程会话（已授权且非房主，或已进入过本局运行态） */
  seenSession?: boolean
  /** 本页是否已见到过当前 gameSessionId 的运行/准备帧 */
  seenRun?: boolean
}

export function classifyRemoteHostFrame(
  target: RemoteHostRunTarget,
  status: RemoteHostRunStatus | null | undefined,
  matchedStartMs?: number,
  options?: ClassifyRemoteHostOptions,
): 'waiting' | 'reconnecting' | 'preparing' | 'running' | 'ended' {
  if (status?.connected === false || status?.waitingForHost) return 'reconnecting'
  const snapshot = status?.snapshot
  if (!target.gameSessionId) return 'waiting'
  // 一旦本页已见过活跃的远程会话，会话失活 / 撤权即意味着远控已结束，不再死等
  if (options?.seenSession && (status?.active === false || status?.authorized === false)) return 'ended'
  if (status?.active !== true || status.role === 'owner' || status.authorized === false) return 'waiting'
  // 房主在宽限期内恢复但局已停：仅在宿主状态读取有效（hostStatusKnown !== false）且明确返回空快照、无 gameSessionId 时结束本局
  if (!snapshot) {
    if (options?.seenRun && !status.gameSessionId && status.hostStatusKnown !== false) return 'ended'
    return 'waiting'
  }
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

const REMOTE_HOST_STOP_GONE_CODES = new Set([
  'STALE_GAME_SESSION',
  'NOT_OPERATOR',
  'SESSION_REVOKED',
  'CONTROL_NOT_AUTHORIZED',
])

/** 停止远程托管局时，这些错误码表明远端局/会话已不存在或失权，可直接清理本地 activePlay 避免横幅死锁 */
export function isRemoteHostStopGoneError(code: string | null | undefined): boolean {
  return !!code && REMOTE_HOST_STOP_GONE_CODES.has(code)
}

export function remoteHostStopPayload(target: RemoteHostRunTarget, gameName?: string) {
  // 不从状态流补停止 ID：它可能是上局、同名新局或重连后其他房间的缓存。
  if (!target.gameSessionId) return null
  return { gameSessionId: target.gameSessionId, gameId: target.gameId || undefined, gameName }
}
