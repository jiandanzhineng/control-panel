import { isHostRuntime } from './gameRuntimeSession.ts'
import { checkCachePath, releaseError } from './gameRelease.ts'
import type { ReleaseIdentity } from './gameCatalog.ts'

export { isHostRuntime }

// 下载包保留的 externalUrl 是来源，并非本次将打开的网页。
export function gameLaunchWarning(meta: { release?: ReleaseIdentity; externalUrl?: string }) {
  if (meta.release?.kind === 'cache') return 'package'
  return meta.externalUrl ? 'page' : null
}

export async function requestGameStart(
  id: string,
  deviceMapping: Record<string, unknown>,
  parameters: Record<string, unknown>,
  defer = false,
  extra: { gamePath?: string; externalUrl?: string; version?: string; packageSha256?: string; release?: ReleaseIdentity } = {},
) {
  const response = await fetch(`/api/games/${encodeURIComponent(id)}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceMapping, parameters, source: 'local', defer, ...extra }),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok || !data || data.ok === false || data.error) {
    // 错误码透出给界面：远程模式下被控端本地玩法在跑时会以 HOST_PLAY_ACTIVE 拒绝启动
    throw releaseError(data?.error?.code || 'GAME_START_FAILED', data?.error?.message)
  }
  // 注册表包必须由后端确认路径；旧内置托管延迟启动的回执可能没有路径。
  if (extra.version && data.version && data.version !== extra.version) throw releaseError('GAME_RELEASE_CHANGED')
  if (extra.gamePath?.startsWith('/games/cache/')) checkCachePath(data.gamePath, id, extra.version || '')
  return { ...data, gamePath: data.gamePath || extra.gamePath || '', version: data.version || extra.version || '' }
}
