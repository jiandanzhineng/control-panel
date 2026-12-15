import { h, ref } from 'vue'
import { ElCheckbox, ElMessageBox } from 'element-plus'
import { errorCode, friendlyMessage } from '../api/errorMessage'
import { downloadable, launchChoice, mutateRelease, type CatalogGame, type GameSelection } from '../play/gameCatalog'
import { formatSize } from '../play/library'
import { releaseError } from '../play/gameRelease'

type Translate = (key: string, values?: Record<string, unknown>) => string
type Detail = CatalogGame & { gamePath?: string }

async function ask(title: string, message: string | (() => ReturnType<typeof h>), confirm: string, cancel: string) {
  return ElMessageBox({
    title, message, confirmButtonText: confirm, cancelButtonText: cancel, showCancelButton: true,
    distinguishCancelAndClose: true, closeOnClickModal: false, autofocus: false,
    type: 'info',
  }).then(() => 'confirm' as const, (action) => action === 'cancel' ? 'cancel' as const : 'close' as const)
}

export async function chooseGameRelease<T extends Detail>(
  status: GameSelection<T>, t: Translate, options: { manual: boolean; isCurrent: () => boolean; skip: NonNullable<Parameters<typeof launchChoice>[2]>; remember: (game: T) => void; setInstalling: (value: boolean) => void },
): Promise<T | null> {
  const { current, latest, previous } = status
  if (!current && !status.builtin && previous?.release && previous.release.kind !== 'registry') {
    const result = await ask(t('gameCatalog.rollback'),
      t('gameCatalog.recoverPrevious', { version: previous.release.version }),
      t('gameCatalog.rollback'), t('common.cancel'))
    if (result !== 'confirm' || !options.isCurrent()) return null
    const restored = await mutateRelease<T>(previous.id, previous.release, { rollback: true })
    if (latest?.release) options.remember(latest)
    return restored
  }
  const choice = launchChoice(status, options.manual, options.skip)
  if (choice === 'local') return current
  if (choice === 'unavailable' || !latest?.release) {
    throw releaseError(latest?.compatible === false ? 'GAME_RUNTIME_INCOMPATIBLE' : latest && !downloadable(latest)
      ? 'GAME_CACHE_NOT_CACHEABLE' : 'GAME_CACHE_UNAVAILABLE')
  }
  const target = latest.release
  const oldLabel = t('gameCatalog.useOld', { version: current?.release?.version || '' })
  const action = t(choice === 'download' ? 'gameCatalog.downloadStart' : 'gameCatalog.updateStart')
  const mute = ref(false)
  const title = t(choice === 'download' ? 'gameCatalog.downloadTitle' : 'gameCatalog.updateTitle', { name: latest.title || latest.name || latest.id })
  const result = await ask(title, () => h('div', [
    h('p', [current?.release ? `${current.release.version} → ${target.version}` : `v${target.version}`, formatSize(latest.packageSize)].filter(Boolean).join(' · ')),
    latest.releaseNotes ? h('p', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '12em', overflowY: 'auto' } }, latest.releaseNotes) : null,
    choice === 'update' ? h(ElCheckbox, { modelValue: mute.value, 'onUpdate:modelValue': (value) => { mute.value = value === true } },
      () => t('gameCatalog.skipVersion')) : null,
  ]), action, current ? oldLabel : t('common.cancel'))
  if (!options.isCurrent() || result === 'close') return null
  if (result === 'cancel') {
    if (current && mute.value) options.remember(latest)
    return current
  }

  const permissions = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
  const advertised = { added: permissions(latest.permissionChanges?.added), removed: permissions(latest.permissionChanges?.removed) }
  let changes = latest.requiresPermissionConsent || advertised.added.length || advertised.removed.length ? advertised : null
  let accepted: string[] | undefined
  while (options.isCurrent()) {
    if (changes) {
      const delta = changes
      const approval = await ask(t('gameCatalog.permissionTitle'), () => h('div', [
        delta.added.length ? h('p', t('gameCatalog.permissionsAdded', { permissions: delta.added.join(', ') })) : null,
        delta.removed.length ? h('p', t('gameCatalog.permissionsRemoved', { permissions: delta.removed.join(', ') })) : null,
        h('p', t('gameCatalog.permissionBody')),
      ]), t('gameCatalog.allowAndDownload'), current ? oldLabel : t('common.cancel'))
      if (!options.isCurrent() || approval === 'close') return null
      if (approval === 'cancel') return current
      accepted = [...new Set([...delta.added, ...delta.removed])]
      changes = null
    }
    try {
      options.setInstalling(true)
      return await mutateRelease<T>(latest.id, target, { acceptedPermissions: accepted }).finally(() => options.setInstalling(false))
    } catch (error) {
      if (!options.isCurrent()) return null
      if (errorCode(error) === 'GAME_PERMISSION_CONSENT_REQUIRED') {
        const details = (error as { details?: { addedPermissions?: unknown; removedPermissions?: unknown } }).details
        const delta = { added: permissions(details?.addedPermissions), removed: permissions(details?.removedPermissions) }
        if (details && (!accepted || [...delta.added, ...delta.removed].some((permission) => !accepted?.includes(permission)))) {
          changes = delta
          continue
        }
      }
      if (errorCode(error) === 'GAME_RELEASE_CHANGED') throw error
      const retry = await ask(t('gameCatalog.downloadFailed'), friendlyMessage(error, t, t('gameCatalog.downloadFailed')),
        t('common.retry'), current ? oldLabel : t('common.cancel'))
      if (!options.isCurrent() || retry === 'close') return null
      if (retry === 'cancel') return current
    }
  }
  return null
}
