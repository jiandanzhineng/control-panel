// 主控端远程模式下，分离式游戏（runtime: host）该在哪一端启动（纯逻辑，便于 node 单测）。
// 依据：docs/plans/2026-10-06-remote-session-mode.md §4.5 —— 分离式游戏逻辑跑在被控端，
// 两端各用自己安装的同一游戏包，版本不一致时提示旧的一端从游戏库更新（不静默退回本机跑）。
// 版本判据与手机端 lib/core/remote_session/remote_game_version.dart 一致。

import { releaseKey, type ReleaseIdentity } from '../play/gameCatalog.ts'

export interface RemoteRelease {
  version?: string
  packageSha256?: string | null
  source?: string
  release?: ReleaseIdentity
}

export interface HostGameRow extends RemoteRelease {
  id: string
  runtimeMode?: string
}

// PC 发行身份不能降级为只比版本。手机只发平铺字段，只有内置游戏可以没有包摘要。
export function matchesRemoteRelease(local: ReleaseIdentity, remote: RemoteRelease): boolean {
  const peer = remote.release
  if (local.kind === 'registry' || !local.version) return false
  if (peer && (local.kind !== peer.kind || releaseKey(local) !== releaseKey(peer))) return false
  if ((remote.version?.trim() || peer?.version) !== local.version) return false
  const hash = (remote.packageSha256 || peer?.packageSha256 || '').trim().toLowerCase()
  if (local.kind === 'builtin') return !hash && remote.source !== 'package'
  return /^[a-f0-9]{64}$/.test(hash) && hash === local.packageSha256?.toLowerCase()
}

export function remoteReleaseKey(remote: RemoteRelease): string {
  return JSON.stringify([remote.release && releaseKey(remote.release), remote.version, remote.packageSha256, remote.source])
}

// 手机 game.snapshot 可能只有局内状态；缺失的包身份取同一游戏的托管清单。
export function sessionRemoteRelease(id: string, status: {
  games?: HostGameRow[]; snapshot?: RemoteRelease | null; release?: ReleaseIdentity
}): RemoteRelease | undefined {
  const snapshot = status.snapshot
  const release = snapshot?.release || status.release
  if (release) return { release, version: snapshot?.version, packageSha256: snapshot?.packageSha256 }
  const row = status.games?.find((game) => game.id === id && game.runtimeMode === 'host')
  if (!snapshot?.version && !snapshot?.packageSha256) return row
  return { ...row, version: snapshot.version || row?.version, packageSha256: snapshot.packageSha256 || row?.packageSha256 }
}

export function remoteStartFields(local: ReleaseIdentity, remote: RemoteRelease) {
  return {
    version: local.version,
    ...(local.packageSha256 && { packageSha256: local.packageSha256 }),
    ...(remote.release && { release: local }),
  }
}

export interface RemoteHostLaunchInput {
  /** 当前是否为「主控端远程」模式 */
  isOperatorRemote: boolean
  gameId: string
  /** 本机是否把该游戏识别为分离式（本机 /api/game-runtime/games 里有它） */
  localIsHost: boolean
  /** 本机该游戏包版本（取不到传空串） */
  localVersion: string
  /** 被控端托管游戏清单（/api/remote-game/status 的 games） */
  remoteGames: HostGameRow[]
}

/**
 * - local：照常在本机启动（非远程模式，或两端都不是分离式的页面式游戏）
 * - remote：发 game.start 到被控端运行
 * - not_hosted：本机是分离式但被控端没有托管它（对方未安装或版本太旧）
 * - version_mismatch：两端都有但版本不一致
 */
export type RemoteHostLaunchDecision = 'local' | 'remote' | 'not_hosted' | 'version_mismatch'

/** 本机与被控端版本是否一致：对方没报版本不拦；本机没版本而对方有视为不一致。 */
export function remoteGameVersionMatches(localVersion: string, remoteVersion?: string | null): boolean {
  const remote = String(remoteVersion ?? '').trim()
  if (!remote) return true
  const local = String(localVersion ?? '').trim()
  if (!local) return false
  return local === remote
}

export function decideRemoteHostLaunch(input: RemoteHostLaunchInput): RemoteHostLaunchDecision {
  if (!input.isOperatorRemote) return 'local'
  const id = String(input.gameId || '').trim()
  if (!id) return 'local'
  const row = (input.remoteGames || []).find((game) => String(game?.id || '').trim() === id && game?.runtimeMode === 'host')
  if (!row) return input.localIsHost ? 'not_hosted' : 'local'
  return remoteGameVersionMatches(input.localVersion, row.version) ? 'remote' : 'version_mismatch'
}
