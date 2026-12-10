<template>
  <PlayCarrierShell mode="iframe" :stoppable="true" :stopping="stopping" @stop="stop">
    <div class="remote-host-runtime">
      <el-alert v-if="error" class="runtime-error" type="error" :title="error" show-icon @close="error = ''" />
      <div v-if="!running" class="page-hint">{{ t('remoteHostRun.waitingStart') }}</div>
      <GameRuntimeView
        v-else
        source="remote"
        embedded
        :navigate-on-end="false"
        :authorized="!!status.authorized"
        :connection="connection"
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
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import PlayCarrierShell from '../components/PlayCarrierShell.vue'
import GameRuntimeView from './GameRuntimeView.vue'
import { clearActivePlay } from '../composables/useActivePlay'
import { getRemoteGameStatus, sendRemoteGameCommand, type RemoteGameStatus } from '../api/remoteGame'
import { createGameStateStream, type GameStateStreamHandle } from '../play/gameStateStreamClient'
import { resolveGamePagePath } from '../play/gamePagePath'
import { friendlyMessage } from '../api/errorMessage'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const status = ref<RemoteGameStatus>({ active: false })
const connection = ref<'live' | 'reconnecting'>('live')
const stopping = ref(false)
const error = ref('')
const pagePath = ref('')
const gameId = computed(() => String(status.value.snapshot?.gameId || route.query.id || ''))
const queryId = String(route.query.id || '')
// 本局会话 id（game.start 回执）：只认这一局，被控端重开同一游戏视为本局已结束
const querySessionId = String(route.query.gameSessionId || '')
const sessionId = computed(() => querySessionId || status.value.gameSessionId || undefined)
const running = computed(() => !!status.value.snapshot?.running
  && (!queryId || status.value.snapshot?.gameId === queryId)
  && (!querySessionId || !status.value.gameSessionId || status.value.gameSessionId === querySessionId))
const paramsSchema = computed(() => (status.value.games || []).find((game) => game.id === gameId.value)?.params || [])
let stream: GameStateStreamHandle | null = null
let seenRunning = false
let left = false
let graceTimer: ReturnType<typeof setInterval> | null = null
// 启动命令已被被控端确认，但快照可能晚一拍到；超过这个时间仍未运行就视为已结束
const START_GRACE_MS = 15000
const mountedAt = Date.now()

function leave() {
  if (left) return
  left = true
  clearActivePlay()
  if (route.name === 'game_remote_runtime') router.push('/plays')
}

function checkEnded() {
  if (running.value) { seenRunning = true; return }
  // 被控端游戏结束 / 会话断开：回到游戏库；刚启动时给快照一点到达时间
  if (seenRunning || !status.value.active || Date.now() - mountedAt > START_GRACE_MS) leave()
}

function applyStatus(next: any) {
  status.value = next || { active: false }
  checkEnded()
}

watch(() => [running.value, gameId.value], async () => {
  if (!running.value || !gameId.value || pagePath.value) return
  // 画面用本机安装的同一游戏包（与被控端同版本，启动前已校验）
  for (let attempt = 1; attempt <= 3 && !pagePath.value; attempt += 1) {
    try { pagePath.value = await resolveGamePagePath(gameId.value) } catch (_) { /* 重试 */ }
    if (!pagePath.value && attempt < 3) await new Promise((resolve) => setTimeout(resolve, 800 * attempt))
  }
  if (!pagePath.value) error.value = t('gameRuntime.pageUnavailable')
})

async function saveParams(value: Record<string, unknown>) {
  try {
    await sendRemoteGameCommand('game.setParams', { params: value, gameSessionId: sessionId.value })
    error.value = ''
  } catch (e: any) { error.value = friendlyMessage(e, (key) => t(key), t('remoteGame.commandFailed')) }
}

async function stop() {
  if (stopping.value) return
  stopping.value = true
  try {
    await sendRemoteGameCommand('game.stop', {
      gameSessionId: sessionId.value,
      gameId: gameId.value || undefined,
      gameName: status.value.snapshot?.title || undefined,
    })
    leave()
  } catch (e: any) {
    error.value = friendlyMessage(e, (key) => t(key), t('remoteGame.commandFailed'))
  } finally {
    stopping.value = false
  }
}

onMounted(() => {
  stream = createGameStateStream({
    url: '/api/remote-game/stream',
    poll: () => getRemoteGameStatus(),
    onState: (next) => applyStatus(next),
    onConnection: (state) => { connection.value = state },
  })
  stream.start()
  // 状态没变化时 SSE 不再推送：定时补一次结束判定，避免一直停在「等待开始」
  graceTimer = setInterval(checkEnded, 2000)
})
onBeforeUnmount(() => {
  stream?.stop(); stream = null
  if (graceTimer) clearInterval(graceTimer)
  graceTimer = null
})
</script>

<style scoped>
.remote-host-runtime { display: flex; flex-direction: column; height: 100%; background: #f8fafc; }
.remote-host-runtime :deep(.runtime-view.embedded) { flex: 1; height: 100%; min-height: 0; }
.remote-host-runtime :deep(.runtime-view.embedded .frame-wrap) { min-height: 0; }
.runtime-error { margin: 12px 16px 0; width: auto; }
.page-hint { padding: 48px 16px; text-align: center; color: #64748b; }
</style>
