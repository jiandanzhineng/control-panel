import { readonly, ref } from 'vue'
import { autoUpdateCandidate, AUTO_GAME_UPDATE, getGameSelection, mutateRelease, readPreference, writePreference } from '../play/gameCatalog'
import { mergeGames, sameGameSource, isTestGame, type LocalGame, type RemoteGame } from '../play/library'

const cacheKey = 'gameCatalog:directory'
type Directory = { games: RemoteGame[]; source: string; officialSource: boolean; stale: boolean; failed: boolean }

function readLastDirectory(): Directory {
  const empty = { games: [], source: '', officialSource: false, stale: false, failed: false }
  try {
    const data = JSON.parse(readPreference(cacheKey))
    if (!Array.isArray(data?.games) || typeof data.source !== 'string') return empty
    return { games: data.games, source: data.source, officialSource: data.officialSource === true, stale: true, failed: false }
  } catch { return empty }
}

const snapshot = ref<Directory>(readLastDirectory())
const syncing = ref(false)
const automatic = ref(readPreference(AUTO_GAME_UPDATE) === '1')
const changed = ref(0)
let pending: Promise<void> | null = null
let updating = false

export async function localGameList(): Promise<LocalGame[]> {
  const res = await fetch('/api/games')
  const data = await res.json()
  if (!res.ok || !Array.isArray(data)) throw new Error()
  return data
}

export function refreshCatalog(force = false): Promise<void> {
  if (pending) return pending
  syncing.value = true
  pending = (async () => {
    try {
      const res = await fetch(`/api/game-registry${force ? '?refresh=1' : ''}`)
      const data = await res.json()
      if (!res.ok || (data?.error && !data?.stale) || !Array.isArray(data?.games) || typeof data.source !== 'string') throw new Error()
      if (data.stale && !data.games.length && !data.fetchedAt) {
        if (snapshot.value.source !== data.source) snapshot.value = { games: [], source: data.source, officialSource: false, stale: true, failed: true }
        throw new Error()
      }
      const officialSource = data.officialSource === true
      snapshot.value = {
        games: data.games.map((g: RemoteGame) => ({ ...g, official: officialSource && g.official === true })),
        source: data.source,
        officialSource, stale: !!data.stale, failed: false,
      }
      if (!data.stale) writePreference(cacheKey, JSON.stringify(snapshot.value))
    } catch {
      snapshot.value = { ...snapshot.value, stale: true, failed: true }
    } finally {
      syncing.value = false
      pending = null
    }
  })()
  return pending
}

export async function runGameAutoUpdates(canUpdate: (id?: string) => boolean) {
  if (!automatic.value || updating || snapshot.value.stale || !canUpdate()) return
  updating = true
  try {
    const local = await localGameList()
    const { games, officialSource, stale } = snapshot.value
    if (stale) return
    for (const card of mergeGames(local, games, stale, officialSource)) {
      if (!automatic.value || !canUpdate()) break
      if (!card.updateAvailable || isTestGame(card) || !canUpdate(card.id)) continue
      try {
        const status = await getGameSelection<LocalGame>(card.id)
        const target = autoUpdateCandidate(status)
        if (!automatic.value || !canUpdate(card.id) || !target?.release || !status.current ||
          !sameGameSource(status.current, target, officialSource)) continue
        await mutateRelease<LocalGame>(card.id, target.release, { automatic: true })
        changed.value++
      } catch { /* current package remains selected; the normal entry still offers a manual attempt */ }
    }
  } catch { /* local service unavailable */ }
  finally { updating = false }
}

export function setGameAutoUpdate(value: boolean) {
  automatic.value = value
  writePreference(AUTO_GAME_UPDATE, value ? '1' : '0')
}

export const useGameCatalog = () => ({ catalog: readonly(snapshot), syncing: readonly(syncing), automatic: readonly(automatic), changed: readonly(changed) })
