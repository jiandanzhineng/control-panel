// 被控端自动打开远程托管游戏画面的纯逻辑，不依赖 Vue / DOM，便于 node 单测。
import type { RemoteSessionRole } from './remoteSessionTypes'

export const OWNER_GAME_RUNTIME_PATH = '/plays/game/runtime'

export interface OwnerGameRuntimeState {
  active?: boolean | null
  source?: string | null
  sessionId?: string | null
  gameId?: string | null
}

export interface OwnerGameState {
  role?: RemoteSessionRole | null
  live?: boolean
  remoteSessionId?: string | null
  runtime?: OwnerGameRuntimeState | null
}

/** 当前是否处于「被控端会话 live + 远控托管游戏运行中」 */
export function isOwnerRemoteGameActive(state: OwnerGameState | null | undefined): boolean {
  return state?.role === 'owner'
    && !!state?.live
    && !!state?.runtime?.active
    && state?.runtime?.source === 'remote'
}

/** 唯一标识一次「远程会话 + 远控游戏局」，同局只自动打开一次 */
export function ownerGameKey(state: OwnerGameState | null | undefined): string | null {
  if (!isOwnerRemoteGameActive(state)) return null
  const sessionPart = String(state?.remoteSessionId || '').trim() || '(no-session)'
  const gamePart = String(state?.runtime?.sessionId || state?.runtime?.gameId || '').trim() || '(no-game)'
  return `${sessionPart}:${gamePart}`
}

/**
 * 是否应自动跳到 /plays/game/runtime：
 * - 仅被控端（owner）会话 live 且游戏状态 active && source === 'remote' 时触发
 * - 按「会话 id + 游戏 sessionId」只自动跳一次，用户手动退出后不反复拉回
 * - 新局（sessionId 变化）或新会话时再次触发
 */
export function shouldOpenOwnerGame(
  prev: OwnerGameState | null | undefined,
  next: OwnerGameState | null | undefined,
  handledKey: string | null | undefined,
): boolean {
  const nextKey = ownerGameKey(next)
  if (!nextKey) return false
  if (handledKey && handledKey === nextKey) return false
  if (ownerGameKey(prev) === nextKey) return false
  return true
}

/**
 * 远程托管游戏结束（由 active 变 inactive 或会话不再 live）且当前正停在 runtime 页时，
 * 自动退回 /remote；本机游戏（source !== 'remote'）结束不走此路径。
 */
export function shouldExitOwnerGame(
  prev: OwnerGameState | null | undefined,
  next: OwnerGameState | null | undefined,
  currentPath: string,
): boolean {
  if (!isOwnerRemoteGameActive(prev)) return false
  if (isOwnerRemoteGameActive(next)) return false
  return String(currentPath || '') === OWNER_GAME_RUNTIME_PATH
}

/**
 * 游戏库 loadStatus() 是否应把当前活跃的宿主托管局写入本地 activePlay：
 * - 仅在被控端远程会话 live 时忽略 source === 'remote'，避免远控期间误写本地恢复记录
 * - 远程会话已结束但托管局仍在跑时保留写入，确保 /plays 仍有恢复/停止入口
 */
export function shouldRecordActiveHostPlay(
  status: { active?: boolean | null; runtimeMode?: string | null; source?: string | null } | null | undefined,
  sessionUi: { isOwner?: boolean; live?: boolean } | null | undefined,
): boolean {
  if (!status?.active || status.runtimeMode !== 'host') return false
  return !(status.source === 'remote' && !!sessionUi?.isOwner && !!sessionUi?.live)
}
