<template>
  <PlayCarrierShell mode="iframe" :stoppable="!!target?.gameSessionId" :stopping="stopping" @stop="stop">
    <div class="remote-host-runtime">
      <el-alert v-if="error" class="runtime-error" type="error" :title="error" show-icon @close="error = ''" />
      <div v-if="!status" class="page-hint" role="status">{{ t(waitingMessage) }}</div>
      <GameRuntimeView
        v-else
        source="remote"
        embedded
        :navigate-on-end="false"
        :authorized="!!status.authorized"
        connection="live"
        :snapshot="status.snapshot || null"
        :params-schema="paramsSchema"
        :page-path="pagePath"
        @params="saveParams"
      />
    </div>
  </PlayCarrierShell>
</template>

<script setup lang="ts">
// 主控端远程模式下的分离式游戏运行页：逻辑在被控端跑，这里只渲染被控端快照，
// 改参 / 停止经主房间命令（game.setParams / game.stop）发往被控端。
import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import PlayCarrierShell from '../components/PlayCarrierShell.vue'
import GameRuntimeView from './GameRuntimeView.vue'
import { clearActivePlay, useActivePlay } from '../composables/useActivePlay'
import { getRemoteGameStatus, sendRemoteGameCommand } from '../api/remoteGame'
import { createGameStateStream } from '../play/gameStateStreamClient'
import { classifyRemoteHostFrame, isRemoteHostStopGoneError, remoteHostStopPayload, type RemoteHostRunStatus, type RemoteHostRunTarget } from '../remote/remoteHostRun'
import { readRemoteGame } from '../play/gamePagePath'
import { parseRelease } from '../play/gameCatalog'
import { matchesRemoteRelease, sessionRemoteRelease } from '../remote/remoteHostLaunch'
import { errorCode, friendlyMessage } from '../api/errorMessage'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const { activePlay } = useActivePlay()
const target = shallowRef<RemoteHostRunTarget | null>(null)
const status = shallowRef<RemoteHostRunStatus | null>(null)
const reconnecting = ref(false)
const delayed = ref(false)
const stopping = ref(false)
const error = ref('')
const pagePath = ref('')
let loadingPageFor: RemoteHostRunTarget | null = null
const gameId = computed(() => status.value?.snapshot?.gameId || target.value?.gameId || '')
const paramsSchema = ref<any[]>([])
const waitingMessage = computed(() => {
  if (!target.value?.gameSessionId) return 'remoteHostRun.sessionIdMissing'
  if (reconnecting.value) return 'gameRuntime.reconnecting'
  return delayed.value ? 'remoteHostRun.waitingDelayed' : 'remoteHostRun.waitingStart'
})
const routeGameId = computed(() => typeof route.query.id === 'string' ? route.query.id : '')
const routeSessionId = computed(() => typeof route.query.gameSessionId === 'string' ? route.query.gameSessionId.trim() : '')

function isCurrent(run: RemoteHostRunTarget) {
  return target.value === run
    && route.name === 'game_remote_runtime'
    && routeGameId.value === run.gameId
    && routeSessionId.value === run.gameSessionId
}

function leave(run: RemoteHostRunTarget) {
  if (!isCurrent(run)) return
  status.value = null
  target.value = null
  stopping.value = false
  const card = activePlay.value
  if (card) {
    const resume = card.resume
    // 旧局的结束帧或命令回执不能清掉已经登记的新局。
    if (!card.remoteHost || typeof resume !== 'object' || !('name' in resume) || resume.name !== route.name
      || (run.gameId && card.id !== run.gameId) || resume.query?.gameSessionId !== run.gameSessionId) return
    clearActivePlay()
  }
  void router.push('/plays')
}

watch([() => !!status.value, gameId, target], async () => {
  const run = target.value
  const id = gameId.value
  if (!run || !status.value || !id || pagePath.value || loadingPageFor === run) return
  loadingPageFor = run
  // 画面用本机安装的同一游戏包（与被控端同版本，启动前已校验）
  try {
    const requested = parseRelease(route.query.release)
    const remote = sessionRemoteRelease(id, status.value) || (requested && { release: requested })
    if (!remote || (requested && !matchesRemoteRelease(requested, remote))) {
      error.value = t('playConfig.releaseChanged')
      return
    }
    for (let attempt = 1; attempt <= 3 && isCurrent(run); attempt += 1) {
      const local = await readRemoteGame(id, remote, requested).catch(() => null)
      if (!isCurrent(run)) return
      if (local) {
        paramsSchema.value = local.params || []
        pagePath.value = local.gamePath
        return
      }
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 800 * attempt))
    }
    if (isCurrent(run)) error.value = t('gameRuntime.pageUnavailable')
  } catch {
    if (isCurrent(run)) error.value = t('gameRuntime.pageUnavailable')
  } finally {
    if (loadingPageFor === run) loadingPageFor = null
  }
})

async function saveParams(value: Record<string, unknown>) {
  const run = target.value
  if (!run?.gameSessionId || !isCurrent(run) || !status.value?.authorized) return
  try {
    await sendRemoteGameCommand('game.setParams', { params: value, gameSessionId: run.gameSessionId })
    if (isCurrent(run)) error.value = ''
  } catch (e) {
    if (isCurrent(run)) error.value = friendlyMessage(e, t, t('remoteGame.commandFailed'))
  }
}

async function stop() {
  const run = target.value
  if (!run || !isCurrent(run) || stopping.value) return
  const payload = remoteHostStopPayload(run, status.value?.snapshot?.title)
  if (!payload) return
  error.value = ''
  stopping.value = true
  try {
    const result = await sendRemoteGameCommand('game.stop', payload)
    if (result?.ok !== true) throw new Error(t('remoteHostRun.stopUnconfirmed'))
    leave(run)
  } catch (e) {
    if (!isCurrent(run)) return
    if (isRemoteHostStopGoneError(errorCode(e))) leave(run)
    else error.value = friendlyMessage(e, t, t('remoteGame.commandFailed'))
  } finally {
    if (isCurrent(run)) stopping.value = false
  }
}

onMounted(() => {
  // Vue Router 可能复用此组件。每个目标用独立的流和计时器，忽略旧局的异步回调。
  watch([() => route.name, routeGameId, routeSessionId], ([name, id, gameSessionId], _, onCleanup) => {
    if (name !== 'game_remote_runtime') return
    const run = { gameId: id, gameSessionId }
    target.value = run
    status.value = null
    reconnecting.value = delayed.value = stopping.value = false
    error.value = pagePath.value = ''
    paramsSchema.value = []
    if (!gameSessionId) return

    let matchedStartMs: number | undefined
    let frameEpoch = 0
    let seenSession = false
    let seenRun = false
    const stream = createGameStateStream({
      url: '/api/remote-game/stream',
      poll: async () => {
        // SSE 恢复后，不让更早发出的轮询覆盖最新画面或结束判断。
        const epoch = frameEpoch
        try {
          const next = await getRemoteGameStatus()
          if (epoch === frameEpoch && isCurrent(run)) return next
        } catch (e) {
          if (epoch === frameEpoch && isCurrent(run)) throw e
        }
      },
      onState: (next: RemoteHostRunStatus | null) => {
        if (!isCurrent(run)) return
        frameEpoch += 1
        if (next?.active === true && next.role !== 'owner' && next.authorized !== false) {
          seenSession = true
        }
        const frame = classifyRemoteHostFrame(run, next, matchedStartMs, { seenSession, seenRun })
        reconnecting.value = frame === 'reconnecting'
        if (frame === 'ended') { leave(run); return }
        // 部分游戏从按键待命切入正式运行时会更新 startedAtMs，但会话 ID 不变。
        const visible = frame === 'preparing' || frame === 'running'
        if (visible) {
          seenRun = true
          matchedStartMs = next?.snapshot?.startedAtMs || matchedStartMs
        }
        status.value = visible ? next : null
      },
      onConnection: (state) => {
        if (!isCurrent(run) || state !== 'reconnecting') return
        reconnecting.value = true
        status.value = null
      },
    })
    // 只更新提示；没有首帧不等于结束，不能清运行卡或撤掉本局停止入口。
    const timer = setTimeout(() => { if (isCurrent(run)) delayed.value = true }, 15000)
    onCleanup(() => {
      target.value = null
      clearTimeout(timer)
      stream.stop()
    })
    stream.start()
  }, { immediate: true })
})
</script>

<style scoped>
.remote-host-runtime { display: flex; flex-direction: column; height: 100%; background: #f8fafc; }
.remote-host-runtime :deep(.runtime-view.embedded) { flex: 1; height: 100%; min-height: 0; }
.remote-host-runtime :deep(.runtime-view.embedded .frame-wrap) { min-height: 0; }
.runtime-error { margin: 12px 16px 0; width: auto; }
.page-hint { padding: 48px 16px; text-align: center; color: #64748b; }
</style>
