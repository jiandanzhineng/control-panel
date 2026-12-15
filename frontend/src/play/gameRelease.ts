export interface GameMetadata {
  source?: string
  origin?: string
  version?: string
  gamePath?: string
  localGamePath?: string
  externalUrl?: string
  cached?: boolean
  cacheable?: boolean
  packageSha256?: string
}

export interface GameRelease {
  gamePath: string
  version: string
  packageSha256: string
  cached: boolean
}

export function gameMetadataUrl(id: string, source: string, externalUrl: string): string {
  const key = encodeURIComponent(id)
  if (source === 'remote') return `/api/game-registry/${key}?launch=1`
  if (source !== 'saved' && source !== 'builtin' && externalUrl) {
    return `/api/games/external/meta?url=${encodeURIComponent(externalUrl)}`
  }
  return `/api/games/${key}`
}

// 入口只是选版请求。以返回的包为准；旧 remote 记录即便只有代理路径也不能当成普通外链。
export function needsGamePreparation(meta: GameMetadata): boolean {
  if (meta.cached || meta.gamePath?.startsWith('/games/cache/') || meta.localGamePath?.startsWith('/games/cache/')) return true
  if (meta.source === 'builtin') return false
  if (meta.source === 'remote' || meta.origin === 'remote' || meta.cacheable || meta.packageSha256) return true
  return !!meta.gamePath?.startsWith('/games/proxy/') && meta.origin !== 'external'
}

export function releaseError(code: string, message = '') {
  return Object.assign(new Error(message), { code })
}

export function checkCachePath(path: string, id: string, version: string) {
  const expected = `/games/cache/${encodeURIComponent(id)}/${encodeURIComponent(version)}/index.html`
  if (!version || typeof path !== 'string' || path.split(/[?#]/, 1)[0] !== expected) {
    throw releaseError('GAME_RELEASE_CHANGED')
  }
}

// 只有托管页确认本地没有此游戏时才允许不指定版本。已选版的失败绝不再按 id 重选。
export async function prepareGameRelease(id: string, meta?: GameMetadata): Promise<GameRelease> {
  const version = meta?.version || ''
  const packageSha256 = meta?.packageSha256 || ''
  if (meta && !version) throw releaseError('GAME_RELEASE_CHANGED')
  const response = await fetch(`/api/game-cache/prepare/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(meta ? { version, packageSha256 } : {}),
  }).catch(() => { throw releaseError('GAME_CACHE_UNAVAILABLE') })
  const data = await response.json().catch(() => null)
  if (!response.ok || !data || data.error || data.ok === false) {
    throw releaseError(data?.error?.code || 'GAME_CACHE_UNAVAILABLE', data?.error?.message)
  }
  if (typeof data.version !== 'string' || !data.version || (version && data.version !== version)
    || (data.id && data.id !== id)) throw releaseError('GAME_RELEASE_CHANGED')
  if (!meta && data.builtin === true && /^\/games\/(?!proxy\/|cache\/)[^/?#\\]+\/index\.html$/.test(data.localGamePath)) {
    return { gamePath: data.localGamePath, version: data.version, packageSha256: '', cached: false }
  }
  if (typeof data.packageSha256 !== 'string' || !data.packageSha256
    || (packageSha256 && packageSha256.toLowerCase() !== data.packageSha256.toLowerCase())) {
    throw releaseError('GAME_RELEASE_CHANGED')
  }
  checkCachePath(data.localGamePath, id, data.version)
  return { gamePath: data.localGamePath, version: data.version, packageSha256: data.packageSha256, cached: true }
}

export async function selectGameRelease(id: string, meta: GameMetadata): Promise<GameRelease> {
  if (needsGamePreparation(meta)) return prepareGameRelease(id, meta)
  return { gamePath: meta.gamePath || '', version: meta.version || '', packageSha256: '', cached: false }
}
