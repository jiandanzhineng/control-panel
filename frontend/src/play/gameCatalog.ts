import { checkCachePath, releaseError } from './gameRelease.ts'

export interface ReleaseIdentity {
  kind: 'builtin' | 'cache' | 'registry'
  version: string
  packageSha256?: string
  registrySource?: string | null
}

export interface CatalogGame {
  id: string
  title?: string
  name?: string
  gamePath?: string
  cacheable?: boolean
  conflict?: boolean
  release?: ReleaseIdentity
  compatible?: boolean
  releaseNotes?: string
  minClientVersion?: string
  packageSize?: number
  requiresPermissionConsent?: boolean
  permissionChanges?: { added: string[]; removed: string[] }
}

export interface GameSelection<T extends CatalogGame = CatalogGame> {
  current: T | null
  builtin: T | null
  previous: T | null
  latest: T | null
  hasUpdate: boolean
  registryStale?: boolean
  automaticAllowed?: boolean
}

export interface ReleaseMutation<T> { game: T; release: ReleaseIdentity }

export function releaseKey(release: ReleaseIdentity): string {
  return JSON.stringify([release.version, release.registrySource || '', release.packageSha256?.toLowerCase() || '',
    release.kind === 'builtin' ? 'builtin' : 'package'])
}

export function parseRelease(value: unknown): ReleaseIdentity | undefined {
  const raw = typeof value === 'string' ? value : ''
  if (!raw) return undefined
  try {
    const r = JSON.parse(raw)
    if (r && ['builtin', 'cache', 'registry'].includes(r.kind) && typeof r.version === 'string' && r.version
      && (r.kind === 'builtin' || (typeof r.packageSha256 === 'string' && /^[a-f0-9]{64}$/i.test(r.packageSha256)))) {
      return { kind: r.kind, version: r.version, ...(r.packageSha256 ? { packageSha256: r.packageSha256 } : {}),
        ...(typeof r.registrySource === 'string' ? { registrySource: r.registrySource } : {}) }
    }
  } catch { /* invalid selection */ }
  throw releaseError('GAME_RELEASE_CHANGED')
}

export function pinnedGameUrl(id: string, release: ReleaseIdentity): string {
  return `/api/games/${encodeURIComponent(id)}?release=${encodeURIComponent(JSON.stringify(release))}`
}

async function readJson<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => { throw releaseError('GAME_CACHE_UNAVAILABLE') })
  const data = await response.json().catch(() => null)
  // 状态查询成功时，error 字符串可能只描述损坏的当前包，previous 仍是已验证候选。
  const localWarning = body === undefined && typeof data?.error === 'string' && 'current' in data && 'previous' in data
  if (!response.ok || !data || (data.error && !localWarning) || data.ok === false) {
    throw Object.assign(releaseError(data?.error?.code || 'GAME_CACHE_UNAVAILABLE'), { details: data?.error?.details })
  }
  return data
}

export function getGameSelection<T extends CatalogGame>(id: string, { refresh = false, official = false } = {}) {
  const query = new URLSearchParams()
  if (refresh) query.set('refresh', '1')
  if (official) query.set('official', '1')
  return readJson<GameSelection<T>>(`/api/game-cache/status/${encodeURIComponent(id)}${query.size ? `?${query}` : ''}`)
}

export function assertLocalRelease(id: string, expected: ReleaseIdentity, game: CatalogGame & { gamePath?: string }) {
  const r = game.release
  const kind = expected.kind === 'builtin' ? 'builtin' : 'cache'
  if (game.id !== id || !r || r.kind !== kind || releaseKey(r) !== releaseKey(expected)) {
    throw releaseError('GAME_RELEASE_CHANGED')
  }
  if (kind === 'cache') checkCachePath(game.gamePath || '', id, r.version)
  else if (!/^\/games\/(?!cache\/|proxy\/)[^/?#\\]+\/index\.html$/.test(game.gamePath || '')) {
    throw releaseError('GAME_RELEASE_CHANGED')
  }
}

export async function mutateRelease<T extends CatalogGame & { gamePath?: string }>(
  id: string, release: ReleaseIdentity, options: { rollback?: boolean; automatic?: boolean; acceptedPermissions?: string[] } = {},
) {
  const { rollback, automatic, acceptedPermissions } = options
  const data = await readJson<ReleaseMutation<T>>(`/api/game-cache/${rollback ? 'select' : 'prepare'}/${encodeURIComponent(id)}`, {
    release, ...(automatic ? { automatic: true } : acceptedPermissions ? { acceptPermissions: true, acceptedPermissions } : {}),
  })
  if (!data.game || !data.release) throw releaseError('GAME_RELEASE_CHANGED')
  const game = { ...data.game, release: data.release }
  assertLocalRelease(id, release, game)
  return game
}

export function readPreference(key: string, storage = globalThis.localStorage): string {
  try { return storage?.getItem(key) || '' } catch { return '' }
}

export function writePreference(key: string, value: string, storage = globalThis.localStorage) {
  try { storage?.setItem(key, value) } catch { /* storage disabled */ }
}

export const AUTO_GAME_UPDATE = 'gameCatalog:autoUpdate'
export const OFFICIAL_REGISTRY = 'https://game.undersilicon.cn/registry.json'
const skippedKey = (id: string, release: ReleaseIdentity) => `gameCatalog:skip:${JSON.stringify([id, releaseKey(release)])}`
export const isSkippedRelease = (id: string, release: ReleaseIdentity, storage?: Storage) =>
  readPreference(skippedKey(id, release), storage) === '1'
export const skipRelease = (id: string, release: ReleaseIdentity, storage?: Storage) =>
  writePreference(skippedKey(id, release), '1', storage)

export function downloadable(game?: CatalogGame | null): boolean {
  return game?.cacheable === true && game.release?.kind === 'registry' &&
    !!game.release.registrySource && /^[a-f0-9]{64}$/i.test(game.release.packageSha256 || '')
}

export function launchChoice<T extends CatalogGame>(status: GameSelection<T>, manual = false, skip = isSkippedRelease) {
  const { current, latest } = status
  if (!latest?.release || !downloadable(latest) || status.registryStale || latest.compatible === false || latest.conflict) return current ? 'local' : 'unavailable'
  if (!current) return 'download'
  if (!status.hasUpdate || (!manual && skip(latest.id, latest.release))) return 'local'
  return 'update'
}

export function autoUpdateCandidate<T extends CatalogGame>(status: GameSelection<T>, skip = isSkippedRelease): T | null {
  const { current, latest } = status
  return status.automaticAllowed !== false && current?.release && launchChoice(status, false, skip) === 'update' &&
    latest?.requiresPermissionConsent === false && latest.permissionChanges?.added.length === 0 &&
    latest.permissionChanges.removed.length === 0 ? latest : null
}
