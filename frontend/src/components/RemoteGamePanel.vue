<template>
  <section v-if="!running" class="remote-game" :class="{ standalone }">
    <div v-if="!standalone" class="head">
      <div>
        <span class="eyebrow">CONTROL PANEL / REMOTE WORKSPACE</span>
        <h2>{{ t('remoteGame.title') }}</h2>
        <p>{{ t('remoteGame.desc') }}</p>
      </div>
      <el-button :icon="Refresh" circle :loading="loading" @click="refresh" />
    </div>
    <el-alert v-if="error" type="error" :title="error" show-icon @close="error = ''" />

    <div v-if="status.active" class="remote-steps" aria-label="remote game steps">
      <span class="step" :class="{ current: !status.authorized && !status.snapshot?.running }">1 · {{ t('remoteGame.roomStep') }}</span>
      <span class="step" :class="{ current: status.authorized && !status.snapshot?.running }">2 · {{ t('remoteGame.authStep') }}</span>
      <span class="step" :class="{ current: !!status.snapshot?.running }">3 · {{ t('remoteGame.gameStep') }}</span>
    </div>

    <template v-if="!status.active">
      <el-radio-group v-model="mode" class="mode">
        <el-radio-button value="owner">{{ t('remoteGame.create') }}</el-radio-button>
        <el-radio-button value="operator">{{ t('remoteGame.join') }}</el-radio-button>
      </el-radio-group>
      <el-button v-if="mode === 'owner'" type="primary" :loading="busy" @click="create">{{ t('remoteGame.create') }}</el-button>
      <div v-else class="join">
        <el-input v-model="joinCode" :placeholder="t('remoteGame.code')" @keyup.enter="join" />
        <el-button type="primary" :loading="busy" @click="join">{{ t('remoteGame.join') }}</el-button>
      </div>
    </template>

    <template v-else>
      <div class="session">
        <strong v-if="status.joinCode">{{ status.joinCode }}</strong>
        <span>{{ status.authorized ? t('remoteGame.authorized') : t('remoteGame.waiting') }}</span>
        <span v-if="status.role === 'owner'">{{ status.operatorOnline ? t('remoteGame.operator') : t('remoteGame.offline') }}</span>
        <el-button v-if="status.role === 'owner'" @click="toggleAuth">
          {{ status.authorized ? t('remoteGame.revoke') : t('remoteGame.authorize') }}
        </el-button>
        <el-button type="danger" plain @click="leave">{{ t('remoteGame.leave') }}</el-button>
      </div>

      <!-- 授权对象：授权绑定到具体 userId，房主必须看得见对方是谁 -->
      <div v-if="status.role === 'owner' && operatorRows.length" class="operators">
        <div class="operators-head">{{ t('remoteGame.members') }}</div>
        <div v-for="row in operatorRows" :key="row.userId" class="operator-row">
          <span class="operator-id">{{ row.displayName }}</span>
          <el-tag size="small" :type="row.online ? 'success' : 'info'">
            {{ row.online ? t('remoteGame.online') : t('remoteGame.offline') }}
          </el-tag>
          <el-tag v-if="row.authorized" size="small" type="warning">{{ t('remoteGame.authorized') }}</el-tag>
          <el-button size="small" type="danger" plain :loading="busy" @click="kick(row.userId)">
            {{ t('remoteGame.kick') }}
          </el-button>
        </div>
      </div>

      <RemoteDevicePanel
        v-if="status.authorized"
        :devices="status.devices || []"
        :authorized="!!status.authorized"
        :connected="status.connected !== false"
        :busy="busy"
        :running="!!status.snapshot?.running"
        :members="memberRows"
        :authorized-user-id="status.role === 'owner' ? (status.operatorUserId || null) : null"
        @authorize="authorizeMember"
        @revoke="revokeMember"
        @kick="kick"
        @command="sendDeviceCommand"
      />

      <template v-if="!status.snapshot?.running">
        <el-alert v-if="!status.authorized" type="info" :closable="false" :title="t('gameRuntime.waitAuth')" show-icon />
        <div v-if="status.authorized && !status.snapshot?.running" class="setup">
          <div class="setup-section">
            <h3>{{ t('remoteGame.games') }}</h3>
            <el-select v-model="gameId" :placeholder="t('remoteGame.games')" class="game-select">
              <el-option v-for="game in hostGames" :key="game.id" :label="game.title || game.id" :value="game.id" />
            </el-select>
          </div>
          <template v-if="selectedGame">
            <div class="setup-section">
              <h3>{{ t('playConfig.mapping') }}</h3>
              <div v-for="role in selectedGame.devices || []" :key="role.id" class="map-row">
                <div class="role-name">
                  <strong>{{ role.label || role.id }}</strong>
                  <el-tag size="small" :type="role.required ? 'danger' : 'info'">{{ role.required ? t('common.required') : t('common.optional') }}</el-tag>
                </div>
                <el-checkbox-group v-model="deviceMap[role.id]" class="device-options">
                  <el-checkbox v-for="device in availableDevices(role)" :key="device.id" :value="device.id">{{ device.name || device.id }}</el-checkbox>
                  <span v-if="!availableDevices(role).length" class="muted">{{ t('remoteGame.noDevice') }}</span>
                </el-checkbox-group>
              </div>
            </div>
            <div class="setup-section">
              <h3>{{ t('playConfig.params') }}</h3>
              <PlayParamsForm :params="visibleParams" :model="params" :show-submit="false" :show-reset="true" @reset="resetParams" />
            </div>
            <el-alert v-if="blocking.length" type="warning" :closable="false" :title="blocking.join('；')" show-icon />
            <div class="start-row">
              <el-button type="primary" :loading="busy" :disabled="!controls.start || blocking.length > 0" @click="startGame">{{ t('remoteGame.start') }}</el-button>
            </div>
          </template>
        </div>
      </template>
    </template>
  </section>

  <!-- 运行中：和本地玩一样的全屏运行层（盖住侧边栏，只露出 40px 标题栏），停止用壳自带的浮动按钮 -->
  <PlayCarrierShell v-else mode="iframe" :stoppable="canStop && !leaveConfirming" :stopping="stopping" @stop="stopRunningGame">
    <div class="remote-run">
      <RemoteRunBar
        :game-name="runningGameName"
        :role="status.role || ''"
        :reconnecting="status.connected === false || connection === 'reconnecting'"
        :peer-offline="status.role === 'owner' && status.operatorOnline === false"
        :authorized="!!status.authorized"
        :device-count="(status.devices || []).length"
        :busy="busy"
        @toggle-auth="toggleAuth"
        @leave="confirmLeave"
      >
        <template #devices>
          <!-- 运行层（2000）上的报错被抽屉遮罩（3000）盖住：抽屉里再显示一份 -->
          <el-alert v-if="error" class="drawer-error" type="error" :title="error" show-icon @close="error = ''" />
          <RemoteDevicePanel
            v-if="status.authorized"
            open
            :devices="status.devices || []"
            :authorized="!!status.authorized"
            :connected="status.connected !== false"
            :busy="busy"
            :running="!!status.snapshot?.running"
            :members="memberRows"
            :authorized-user-id="status.role === 'owner' ? (status.operatorUserId || null) : null"
            @authorize="authorizeMember"
            @revoke="revokeMember"
            @kick="kick"
            @command="sendDeviceCommand"
          />
          <!-- 房主撤销授权后仍要能看见并踢出成员（与运行前工作区一致） -->
          <div v-else-if="status.role === 'owner' && operatorRows.length" class="operators">
            <div class="operators-head">{{ t('remoteGame.members') }}</div>
            <div v-for="row in operatorRows" :key="row.userId" class="operator-row">
              <span class="operator-id">{{ row.displayName }}</span>
              <el-tag size="small" :type="row.online ? 'success' : 'info'">
                {{ row.online ? t('remoteGame.online') : t('remoteGame.offline') }}
              </el-tag>
              <el-button size="small" type="danger" plain :loading="busy" @click="kick(row.userId)">
                {{ t('remoteGame.kick') }}
              </el-button>
            </div>
          </div>
          <p v-else-if="status.role !== 'owner'" class="muted">{{ t('gameRuntime.waitAuth') }}</p>
        </template>
      </RemoteRunBar>
      <el-alert v-if="error" class="run-error" type="error" :title="error" show-icon @close="error = ''" />
      <GameRuntimeView v-if="status.role === 'owner'" source="local" embedded :navigate-on-end="false" />
      <GameRuntimeView
        v-else
        source="remote"
        embedded
        :navigate-on-end="false"
        :authorized="!!status.authorized"
        :connection="connection"
        :snapshot="status.snapshot || null"
        :params-schema="runningParamsSchema"
        :page-path="operatorPagePath"
        @params="saveParams"
      />
    </div>
  </PlayCarrierShell>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Refresh } from '@element-plus/icons-vue'
import { ElMessageBox } from 'element-plus'
import PlayParamsForm from './PlayParamsForm.vue'
import RemoteDevicePanel from './RemoteDevicePanel.vue'
import RemoteRunBar from './RemoteRunBar.vue'
import PlayCarrierShell from './PlayCarrierShell.vue'
import GameRuntimeView from '../views/GameRuntimeView.vue'
import { stopGameRuntime } from '../api/gameRuntime'
import { readRemoteGame } from '../play/gamePagePath'
import { paramOrderViolated } from '../play/paramOrder'
import { releaseKey } from '../play/gameCatalog'
import { remoteReleaseKey, remoteStartFields, sessionRemoteRelease, type RemoteRelease } from '../remote/remoteHostLaunch'
import { friendlyMessage } from '../api/errorMessage'
import { compatibleParameters } from '../play/compatibleParameters'
import { createGameStateStream, type GameStateStreamHandle } from '../play/gameStateStreamClient'
import {
  authorizeRemoteGame,
  createRemoteGame,
  getRemoteGameRoom,
  getRemoteGameStatus,
  joinRemoteGame,
  kickRemoteGameMember,
  revokeRemoteGame,
  sendRemoteGameCommand,
  stopRemoteGame,
  type RemoteGameStatus,
} from '../api/remoteGame'
import { controlsEnabled } from '../play/gameRuntimeSession'
import { withHiddenDefaults } from '../utils/paramVisibility'

const { t } = useI18n()
const props = withDefaults(defineProps<{ standalone?: boolean }>(), { standalone: false })
const standalone = computed(() => props.standalone)
const emit = defineEmits<{ running: [value: boolean] }>()
const mode = ref<'owner' | 'operator'>('owner')
const joinCode = ref('')
const status = ref<RemoteGameStatus>({ active: false })
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const gameId = ref(localStorage.getItem('remoteGame:selectedGame') || '')
const deviceMap = reactive<Record<string, string[]>>({})
const params = reactive<Record<string, any>>({})
let timer: ReturnType<typeof setInterval> | null = null
let stream: GameStateStreamHandle | null = null
let configuredGameKey = ''
const connection = ref<'live' | 'reconnecting'>('live')

const hostGames = computed(() => (status.value.games || []).filter((game) => game.runtimeMode === 'host'))
const selectedGame = computed(() => hostGames.value.find((game) => game.id === gameId.value))
const selectedConfigKey = computed(() => configKey(gameId.value, selectedGame.value))
const operatorPagePath = ref('')
const runningParamsSchema = ref<any[]>([])
let resolvingPageFor = ''
let pagePathFor = ''

// 房主侧操作方列表：userId + 房间成员里的显示名 + 授权状态
const memberNames = computed<Record<string, string>>(() => {
  const rows: Record<string, string> = {}
  for (const member of status.value.members || []) {
    const name = (member as any).displayName || (member as any).name || (member as any).nickname
    if (member?.userId && name) rows[member.userId] = String(name)
  }
  return rows
})
const operatorRows = computed(() => (status.value.operators || []).map((row) => ({
  ...row,
  displayName: memberNames.value[row.userId] || row.userId,
})))
// RemoteDevicePanel 的成员/授权区（房主用；操作方看不到别人的 userId）
const memberRows = computed(() => (status.value.role === 'owner' ? operatorRows.value : []))
const visibleParams = computed(() => (selectedGame.value?.params || []).filter((param) => (
  !param.device || (selectedGame.value?.devices || []).find((role) => role.id === param.device)?.required !== false
    || !!deviceMap[param.device]?.length
)))
// 运行中切到全屏运行层；控制端未授权时不给停止按钮（与原「停止游戏」按钮的禁用条件一致）
const running = computed(() => !!(status.value.active && status.value.snapshot?.running))
const leaveConfirming = ref(false)
const canStop = computed(() => !(status.value.role === 'operator' && !status.value.authorized))
const runningGameName = computed(() => String((status.value.snapshot as any)?.gameName || status.value.snapshot?.title
  || selectedGame.value?.title || status.value.snapshot?.gameId || gameId.value || ''))
const stopping = ref(false)
watch(running, (value) => {
  emit('running', value)
}, { immediate: true })

// 离开确认放在面板里：局结束、运行层卸载后面板仍在，用户作答后 finally 一定会复位 leaveConfirming（不调用会误关其它弹框的 ElMessageBox.close()）；确认框 z-index 约 2001 起，低于停止按钮 2100，打开期间先收起停止按钮
async function confirmLeave() {
  leaveConfirming.value = true
  try {
    await ElMessageBox.confirm(t('remoteGame.leaveConfirm'), t('remoteGame.leave'), {
      type: 'warning',
      confirmButtonText: t('remoteGame.leave'),
      cancelButtonText: t('common.cancel'),
    })
  } catch { return } finally { leaveConfirming.value = false }
  await leave()
}
const controls = computed(() => controlsEnabled({
  authorized: !!status.value.authorized,
  running: !!status.value.snapshot?.running,
  paused: !!status.value.snapshot?.paused,
  connection: status.value.connected === false ? 'reconnecting' : 'live',
}))

function availableDevices(role: any) {
  const required = Array.isArray(role.capabilities) ? role.capabilities : []
  return (status.value.devices || []).filter((device) => device.connected !== false
    && required.every((capability: string) => device.capabilities?.includes(capability)))
}

const blocking = computed(() => {
  if (!selectedGame.value) return [t('remoteGame.pickGame')]
  const items: string[] = []
  for (const role of selectedGame.value.devices || []) {
    const ids = deviceMap[role.id] || []
    if (role.required && !ids.length) items.push(t('playConfig.requiredUnmapped', { role: role.label || role.id }))
    for (const id of ids) {
      if (!availableDevices(role).some((device) => device.id === id)) {
        items.push(t('playConfig.deviceOffline', { role: role.label || role.id }))
      }
    }
  }
  for (const spec of selectedGame.value.params || []) {
    const value = params[spec.key]
    if (spec.required && (value === undefined || value === null || value === '')) items.push(t('playConfig.paramRequired', { name: spec.label || spec.key }))
    if (spec.type === 'number' && value !== undefined && (!Number.isFinite(Number(value))
      || (spec.min !== undefined && Number(value) < spec.min)
      || (spec.max !== undefined && Number(value) > spec.max))) items.push(t('playConfig.paramTypeNumber', { key: spec.label || spec.key }))
  }
  if (paramOrderViolated(selectedGame.value.params || [], params)) items.push(t('remoteGame.thresholdOrder'))
  return items
})

function configKey(id: string, game?: RemoteRelease) {
  const key = game?.release ? releaseKey(game.release) : game && remoteReleaseKey(game)
  return `gameConfig:remoteRoom:${JSON.stringify([id, key])}`
}

function resetParams() {
  for (const key of Object.keys(params)) delete params[key]
  for (const spec of selectedGame.value?.params || []) params[spec.key] = spec.default
}

function configureGame(id: string) {
  for (const key of Object.keys(deviceMap)) delete deviceMap[key]
  resetParams()
  const game = hostGames.value.find((item) => item.id === id)
  if (!game) return
  configuredGameKey = configKey(id, game)
  localStorage.setItem('remoteGame:selectedGame', id)
  let saved: any = null
  try { saved = JSON.parse(localStorage.getItem(configuredGameKey) || 'null') } catch (_) {}
  for (const role of game.devices || []) {
    const options = availableDevices(role)
    const prior = saved?.deviceMap?.[role.id]
    deviceMap[role.id] = Array.isArray(prior)
      ? prior.filter((deviceId: string) => options.some((device) => device.id === deviceId))
      : (options[0] ? [options[0].id] : [])
  }
  Object.assign(params, compatibleParameters(game.params?.filter((spec) => spec?.hidden !== true), saved?.params));
}

watch(selectedConfigKey, (key) => {
  if (key !== configuredGameKey && !status.value.snapshot?.running) configureGame(gameId.value)
})

function applyStatus(next: any) {
  status.value = next || { active: false }
  if (status.value.snapshot?.running && status.value.snapshot.gameId) gameId.value = status.value.snapshot.gameId
  if (!hostGames.value.some((game) => game.id === gameId.value)) gameId.value = hostGames.value[0]?.id || ''
  if (gameId.value && !status.value.snapshot?.running && configuredGameKey !== selectedConfigKey.value) configureGame(gameId.value)
}

// 状态来自 SSE（先全量后增量）；失败由流客户端自己回落轮询，这里只负责兜错
async function refresh() {
  loading.value = true
  try {
    applyStatus(await getRemoteGameStatus())
    error.value = ''
  } catch (e: any) {
    error.value = e?.message || t('remote.loadFailed')
  } finally {
    loading.value = false
  }
}

async function create() {
  busy.value = true
  try { status.value = await createRemoteGame(); error.value = '' } catch (e: any) { error.value = e?.message || t('remote.createFailed') }
  finally { busy.value = false }
}

async function join() {
  busy.value = true
  try { status.value = await joinRemoteGame(joinCode.value.trim()); await refresh(); error.value = '' } catch (e: any) { error.value = e?.message || t('remote.joinFailed') }
  finally { busy.value = false }
}

async function toggleAuth() {
  busy.value = true
  try { status.value = status.value.authorized ? await revokeRemoteGame() : await authorizeRemoteGame(); error.value = '' }
  catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
  finally { busy.value = false }
}

async function kick(userId: string) {
  if (busy.value) return
  busy.value = true
  try {
    status.value = await kickRemoteGameMember(userId)
    error.value = ''
    await refresh()
  } catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
  finally { busy.value = false }
}

// 按成员授权：房间容量是 2，同一时刻只有一个非房主成员，服务端 authorize()
// 绑定到该成员；这里再核对一次绑定对象，避免万一授权给别人。
async function authorizeMember(userId: string) {
  if (busy.value) return
  busy.value = true
  try {
    const next = await authorizeRemoteGame()
    status.value = next
    if (next.operatorUserId && next.operatorUserId !== userId) {
      error.value = t('remoteGame.authorizeFailed')
    } else {
      error.value = ''
    }
    await refresh()
  } catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
  finally { busy.value = false }
}

async function revokeMember() {
  if (busy.value) return
  busy.value = true
  try { status.value = await revokeRemoteGame(); error.value = '' }
  catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
  finally { busy.value = false }
}

async function leave() {
  busy.value = true
  try { status.value = await stopRemoteGame(); error.value = '' }
  catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
  finally { busy.value = false }
}

async function startGame() {
  if (blocking.value.length || busy.value) return
  busy.value = true
  try {
    const game = selectedGame.value
    const id = gameId.value
    const key = selectedConfigKey.value
    const local = game && await readRemoteGame(id, game)
    if (!game || !local?.release) throw new Error(t('gameCatalog.remoteLocalMissing'))
    if (key !== selectedConfigKey.value || !controls.value.start || blocking.value.length) return
    await sendRemoteGameCommand('game.start', { gameId: id, gameName: game.title, ...remoteStartFields(local.release, game),
      deviceMap: { ...deviceMap }, params: withHiddenDefaults(game.params, params) })
    localStorage.setItem(key, JSON.stringify({ deviceMap, params }))
    error.value = ''
    await refresh()
  } catch (e) { error.value = friendlyMessage(e, t, t('remoteGame.commandFailed')) }
  finally { busy.value = false }
}

async function saveParams(value: Record<string, unknown>) {
  try {
    if (status.value.snapshot?.running) {
      await sendRemoteGameCommand('game.setParams', { params: value, gameSessionId: status.value.gameSessionId || undefined })
    }
    Object.assign(params, value)
    error.value = ''
    await refresh()
  } catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
}

// 停止不受其它操作（授权、设备命令）的 busy 影响：按钮可点就必须真的发出停止
async function stopRunningGame() {
  if (stopping.value) return
  stopping.value = true
  try {
    if (status.value.role === 'owner') await stopGameRuntime('user_stop')
    else await sendRemoteGameCommand('game.stop', { gameSessionId: status.value.gameSessionId || undefined, gameId: status.value.snapshot?.gameId || gameId.value || undefined, gameName: selectedGame.value?.title || undefined })
    error.value = ''
    await refresh()
  } catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
  finally { stopping.value = false }
}

// 远程主控画面只查询本机相同发行包，不后台安装。
async function ensureOperatorPage(id: string, remote: RemoteRelease, target: string) {
  if (resolvingPageFor === target || (operatorPagePath.value && pagePathFor === target)) return
  resolvingPageFor = target
  let attempt = 0
  while (attempt < 3) {
    attempt += 1
    try {
      const local = await readRemoteGame(id, remote)
      if (resolvingPageFor !== target) return
      if (local) {
        runningParamsSchema.value = Array.isArray(local.params) ? local.params : []
        operatorPagePath.value = local.gamePath
        pagePathFor = target
        error.value = ''
        resolvingPageFor = ''
        return
      }
    } catch (_) { /* 继续重试 */ }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 800 * attempt))
  }
  if (resolvingPageFor !== target) return
  operatorPagePath.value = ''
  runningParamsSchema.value = []
  pagePathFor = ''
  resolvingPageFor = ''
  error.value = t('gameRuntime.pageUnavailable')
}

const operatorRelease = computed(() => sessionRemoteRelease(status.value.snapshot?.gameId || '', status.value))
const operatorRenderKey = computed(() => operatorRelease.value
  ? JSON.stringify([status.value.gameSessionId, status.value.snapshot?.gameId, remoteReleaseKey(operatorRelease.value)]) : '')
watch([() => status.value.role, () => status.value.snapshot?.gameId, () => status.value.snapshot?.running, operatorRenderKey], () => {
  const id = status.value.snapshot?.gameId || ''
  if (status.value.role !== 'operator' || !status.value.snapshot?.running || !id) {
    operatorPagePath.value = ''
    runningParamsSchema.value = []
    resolvingPageFor = ''
    pagePathFor = ''
    return
  }
  const remote = operatorRelease.value
  if (pagePathFor !== operatorRenderKey.value) {
    operatorPagePath.value = ''
    runningParamsSchema.value = []
  }
  if (!remote) {
    resolvingPageFor = ''
    error.value = t('gameCatalog.remoteLocalMissing')
    return
  }
  void ensureOperatorPage(id, remote, operatorRenderKey.value)
})

async function sendDeviceCommand(type: string, payload: Record<string, unknown>) {
  if (busy.value) return
  busy.value = true
  try { await sendRemoteGameCommand(type, payload); error.value = ''; await refresh() }
  catch (e: any) { error.value = e?.message || t('remoteGame.commandFailed') }
  finally { busy.value = false }
}

// 房主打开时拉一次房间成员，用于显示操作方身份
async function refreshMembers() {
  if (status.value.role !== 'owner') return
  try {
    const room = await getRemoteGameRoom()
    if (Array.isArray(room?.members)) status.value.members = room.members
  } catch (_) { /* 成员信息是增强项，失败不报错 */ }
}

onMounted(() => {
  void refresh().then(() => refreshMembers())
  // 状态走推送（SSE snapshot+patch）；EventSource 不可用时自动回落轮询
  stream = createGameStateStream({
    url: '/api/remote-game/stream',
    poll: () => getRemoteGameStatus(),
    onState: (next) => applyStatus(next),
    onConnection: (state) => { connection.value = state },
  })
  stream.start()
})
onUnmounted(() => {
  stream?.stop()
  stream = null
  if (timer) clearInterval(timer)
})
</script>

<style scoped>
.remote-game { display: grid; gap: 16px; margin-top: 20px; padding: 20px; border: 1px solid #dbe4ef; border-radius: 18px; background: linear-gradient(135deg, #f8fbff, #eef4fb); }
.remote-game.standalone { max-width: 960px; margin: 0 auto; padding: 24px; border: 1px solid #dbe4ef; box-shadow: 0 8px 30px rgba(30, 64, 175, .08); }
.head { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
.eyebrow { display: block; margin-bottom: 4px; color: #64748b; font-size: 11px; letter-spacing: .08em; }
.head h2 { margin: 0; font-size: 22px; color: #0f172a; }
.head p, .muted { margin: 4px 0 0; color: var(--el-text-color-secondary); }
.remote-steps { display: flex; flex-wrap: wrap; gap: 8px; }
.step { padding: 6px 10px; border: 1px solid #dbe4ef; border-radius: 99px; color: #64748b; background: rgba(255,255,255,.72); font-size: 12px; }
.step.current { border-color: #93c5fd; color: #1d4ed8; background: #eff6ff; font-weight: 600; }
.mode, .join, .session { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.session { padding: 10px 12px; border: 1px solid #dbe4ef; border-radius: 12px; background: rgba(255,255,255,.78); }
.join .el-input { flex: 1; min-width: 180px; }
.setup { display: grid; gap: 16px; }
.operators { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid #dbe4ef; border-radius: 12px; background: rgba(255,255,255,.78); }
.operators-head { color: #64748b; font-size: 12px; letter-spacing: .04em; }
.operator-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.operator-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #0f172a; }
.setup-section { border-top: 1px solid var(--el-border-color-lighter); padding-top: 12px; }
.setup-section h3 { margin: 0 0 10px; font-size: 15px; }
.game-select { width: min(100%, 360px); }
.map-row { display: grid; grid-template-columns: minmax(150px, 210px) 1fr; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--el-border-color-lighter); }
.role-name { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.device-options { display: flex; gap: 8px 16px; align-items: center; flex-wrap: wrap; }
.start-row { display: flex; justify-content: flex-end; }
@media (max-width: 650px) { .map-row { grid-template-columns: 1fr; gap: 6px; } }
/* 全屏运行层：状态栏 + 游戏撑满剩余高度；只在这里覆盖 GameRuntimeView 的 embedded 样式 */
.drawer-error { margin-bottom: 12px; }
.remote-run { flex: 1; min-height: 0; display: flex; flex-direction: column; background: #f8fafc; }
.run-error { flex: 0 0 auto; width: auto; margin: 8px 12px 0; }
.remote-run :deep(.runtime-view.embedded) { flex: 1; min-height: 0; height: auto; }
.remote-run :deep(.runtime-view.embedded .frame-wrap) { flex: 1; min-height: 0; }
/* 右下角浮动停止按钮会压住参数面板，留位置（同本地玩非 embedded 的做法） */
.remote-run :deep(.runtime-view.embedded .params-panel) { max-height: 55%; overflow-y: auto; }
.remote-run :deep(.runtime-view.embedded .params-panel summary) { flex-wrap: wrap; align-items: center; row-gap: 4px; padding-right: 152px; }
.remote-run :deep(.runtime-view.embedded .params-panel .params-form) { padding-bottom: 64px; }
</style>
