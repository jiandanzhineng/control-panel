<template>
  <section class="player">
    <header>
      <strong>{{ game.title }}</strong>
      <el-radio-group :model-value="live ? 'live' : 'mock'" :disabled="busy || switching" @change="switchMode">
        <el-radio-button value="mock">{{ tr('模拟试玩', 'Simulated play') }}</el-radio-button>
        <el-radio-button value="live" :disabled="!game.devices.length">{{ tr('实机试玩', 'Hardware play') }}</el-radio-button>
      </el-radio-group>
      <el-button v-if="live" type="danger" :icon="SwitchButton" @click="stop">{{ tr('停止', 'Stop') }}</el-button>
      <el-button v-else :icon="RefreshRight" :title="tr('重新试玩', 'Restart')" :disabled="switching" @click="restart" />
    </header>
    <div v-if="!official" class="notice">{{ tr('这版用的是旧接口，请让 AI 更新到新接口后再发布', 'This version uses the old API. Ask the AI to update it before publishing.') }}</div>
    <div class="stage">
      <div v-if="!live && !simulationReady" class="stopped">
        <el-button v-if="catalogError" @click="loadModels">{{ tr('设备型号加载失败，重试', 'Retry loading device models') }}</el-button>
        <span v-else>{{ tr('正在读取设备型号…', 'Loading device models…') }}</span>
      </div>
      <iframe v-else-if="mounted" :key="generation" ref="frame" sandbox="allow-scripts"
        :title="game.title" :srcdoc="source" referrerpolicy="no-referrer" @load="attach" />
      <div v-else class="stopped">{{ tr('试玩已停止', 'Preview stopped') }}</div>
      <SimulationMonitor v-if="mounted && !live && simulationReady && game.devices.length"
        :devices="simulated" :models="models" :disabled="busy || switching || choosing" :official="official"
        :values="values" :history="history" :label="label" @input="input" @apply="applyModels" />
    </div>
    <div v-if="fault" role="alert" class="fault">{{ fault }}</div>
    <section v-if="live" class="dock">
      <div v-for="role of game.devices" :key="role.id" class="role">
        <span :title="role.id">{{ roleName(role) }}</span>
        <output v-if="!(role.id in values)">{{ tr('未连接', 'Not mapped') }}</output>
        <template v-else-if="isOutput(role.capability)">
          <!-- Hardware shows what was actually sent: a percent, or the protected shock voltage (0~36 V). -->
          <meter min="0" max="100" :value="units[role.id] === 'V' ? (values[role.id] || 0) * 100 / 36 : values[role.id] || 0" />
          <output>{{ values[role.id] || 0 }}{{ units[role.id] === 'V' ? ' V' : '%' }}</output>
        </template>
        <output v-else>{{ values[role.id] ?? '—' }}</output>
      </div>
    </section>
    <el-dialog :model-value="choosing" :title="tr('选择真实设备', 'Select hardware')" width="480px"
      append-to-body :close-on-click-modal="false" @close="cancelSelection">
      <el-alert v-if="!devices.length" type="info" :closable="false"
        :title="tr('未发现已连接的本机设备', 'No connected local devices')" />
      <el-form label-position="top">
        <el-form-item v-for="role in game.devices" :key="role.id" :label="`${roleName(role)} · ${role.id}`">
          <el-select v-model="binding[role.id]" :clearable="official && !isRequired(role)"
            :placeholder="official && !isRequired(role) ? tr('可不选', 'Optional') : tr('选择设备', 'Select device')">
            <el-option v-for="d in devices.filter(d => d.capabilities.includes(role.capability))" :key="keyOf(d)"
              :label="`${d.name} · ${d.id.slice(-6)}`" :value="keyOf(d)" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="game.devices.some(d => isOutput(d.capability))"
          :label="tr('输出强度上限（%）', 'Output limit (%)')">
          <el-input-number v-model="limit" :min="1" :max="100" :precision="0" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="cancelSelection">{{ tr('取消', 'Cancel') }}</el-button>
        <el-button type="primary" :disabled="!canStart || switching" @click="start">{{ tr('开始试玩', 'Start') }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RefreshRight, SwitchButton } from '@element-plus/icons-vue'
import { useActivePlay } from '../composables/useActivePlay'
import { useRemoteSession } from '../composables/useRemoteSession'
import { getDeviceTypeConfigs } from '../api/devices'
import { call, type Device, type Snapshot, type Version } from './api'
import { defaultMapping, groupDevices, modelList, preferenceKey, unitKey, type Mapping, type Model } from './simulation'
import { bridgeScript, buttonEvents, isOfficial, isOutput, isRequired, paramDefaults, SHOCK_MS, virtualDevice, type BridgeRoles,
  stripBridge, validRequest } from './official'
import SimulationMonitor from './SimulationMonitor.vue'
import bridge from './page-bridge.js?raw'

const props = defineProps<{ game: Version; projectId: string; busy: boolean }>()
const { locale } = useI18n()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const { activePlay } = useActivePlay()
const { isOperatorRemote } = useRemoteSession()
const labels: Record<string,string> = { buttonInput: '按键', heartRate: '心率', strength: '电机', shock: '电击', distance: '距离', weight: '重量', sphincterPressure: '压力', tiptoePressure: '脚踏压力' }
const label = (cap: string) => tr(labels[cap] || cap, cap)
const official = isOfficial(props.game)
const roleName = (role: { capability: string; label?: string }) => role.label || label(role.capability)
const live = ref(false), choosing = ref(false), switching = ref(false), mounted = ref(true)
const generation = ref(0), limit = ref(100), fault = ref('')
const devices = ref<Device[]>([]), binding = ref<Record<string,string>>({})
const frame = ref<HTMLIFrameElement>()
const values = ref<Record<string,number | null>>({})
const history = ref<Record<string,{ count: number; value: number; time: string }>>({})
const models = ref<Model[]>([]), mapping = ref<Mapping>({})
const catalogError = ref(false)
const simulated = computed(() => groupDevices(props.game.devices, models.value, mapping.value))
const simulationReady = computed(() => simulated.value.reduce((sum, d) => sum + d.roles.length, 0) === props.game.devices.length)
const storageKey = `studio:models:${props.projectId}:v${props.game.version}`
function preferences(): Mapping {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}')
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved
  } catch { /* Defaults remain usable without storage. */ }
  return {}
}
async function loadModels() {
  if (!props.game.devices.length) return
  catalogError.value = false
  try {
    let catalog: Model[]
    try { catalog = modelList(await getDeviceTypeConfigs()) } catch { catalog = [] }
    if (props.game.devices.some(role => !catalog.some(m => m.capabilities.includes(role.capability))))
      catalog = await call<Model[]>('models')
    if (leaving) return
    models.value = catalog
    mapping.value = defaultMapping(props.game.devices, catalog, preferences())
    catalogError.value = !simulationReady.value
  } catch { catalogError.value = true }
}
function applyModels(next: Mapping) {
  if (live.value || switching.value || choosing.value || session || props.busy) return
  const saved = preferences()
  for (const role of props.game.devices) {
    saved[preferenceKey(role)] = next[role.id]!
    saved[unitKey(role)] = next[unitKey(role)]!
  }
  mapping.value = defaultMapping(props.game.devices, models.value, saved)
  try { localStorage.setItem(storageKey, JSON.stringify(saved)) } catch { /* Session only. */ }
  restart()
}
const keyOf = (d: Device) => JSON.stringify([d.id, d.epoch])
const selected = computed(() => props.game.devices.map(role => devices.value.find(d =>
  keyOf(d) === binding.value[role.id] && d.capabilities.includes(role.capability))))
// Optional roles of a v2 game may stay unbound; the game sees them as unmapped.
const canStart = computed(() => selected.value.some(Boolean) &&
  props.game.devices.every((role, i) => selected.value[i] || (official && !isRequired(role))))
// Changes only together with generation, so a new document is a new frame, never a navigation.
const bridgeRoles = ref<BridgeRoles>({})
const shim = computed(() => bridgeScript(bridge, official, official ? paramDefaults(props.game) : {}, bridgeRoles.value))
// Live mode: the selected physical device of each bound role, and the unit of each output reading.
let targets: Record<string, string> = {}
const units = ref<Record<string, 'V' | '%'>>({})
const pressedAt = new Map<string, number>()
const source = computed(() => `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; base-uri 'none'; form-action 'none'"><script>${shim.value}<\/script>${(official ? stripBridge(props.game.html) : props.game.html).replace(/<!doctype html>/i, '')}`)
const context = { project: props.projectId, version: props.game.version }
function deviceCall<T = void>(method: string, payload: object = {}) {
  return call<T>(method, { ...context, ...payload })
}
function trace(event: string, details: object = {}) {
  void call('trace', { ...context, event, mode: live.value ? 'live' : 'mock', ...details }).catch(() => {})
}
let port: MessagePort | undefined
let session = ''
let leaving = false
let timer: ReturnType<typeof setTimeout>
let closing: Promise<void> | undefined
const feedback = new Map<string, ReturnType<typeof setTimeout>>()
const lastTrace = new Map<string, number>()
function deviceEvent(event: string, id: string, value?: number) {
  const i = props.game.devices.findIndex(d => d.id === id)
  const capability = props.game.devices[i]?.capability
  const key = `${event}:${i}`
  const now = performance.now()
  if (capability !== 'buttonInput' && now - (lastTrace.get(key) ?? -Infinity) < 100) return
  lastTrace.set(key, now)
  trace(event, { slot: i + 1, capability, model: live.value ? undefined : mapping.value[id], value: live.value ? undefined : value })
}
function setValue(id: string, value: number) {
  values.value[id] = value
  port?.postMessage({ values: { [id]: value } })
}
function input(updates: Record<string, number>) {
  if (live.value || !mounted.value) return
  const events: Record<string, string[]> = {}
  for (const [id, value] of Object.entries(updates)) {
    if (values.value[id] === value) continue
    values.value[id] = value
    deviceEvent('device.input', id, value)
    // v2 buttons are events: holding sends pushDown and pushUp, and a quick release adds pressed.
    if (!official || props.game.devices.find(d => d.id === id)?.capability !== 'buttonInput') continue
    events[id] = buttonEvents(value === 1, pressedAt.get(id), performance.now())
    if (value === 1) pressedAt.set(id, performance.now())
    else pressedAt.delete(id)
  }
  port?.postMessage({ values: updates, events })
}
function detach() {
  port?.close()
  port = undefined
  for (const item of feedback.values()) clearTimeout(item)
  feedback.clear()
}
function restart() {
  detach()
  fault.value = ''
  history.value = {}
  lastTrace.clear()
  if (!live.value) values.value = Object.fromEntries(props.game.devices.map(d => [d.id, d.capability === 'heartRate' ? 75 : 0]))
  pressedAt.clear()
  bridgeRoles.value = Object.fromEntries(props.game.devices.filter(d => d.id in values.value)
    .map(d => [d.id, { capability: d.capability, physical: live.value ? targets[d.id]! : virtualDevice(d.id) }]))
  generation.value++
  mounted.value = true
}
function attach() {
  if (leaving || !frame.value?.contentWindow) return
  if (port) { trace('game.error', { reason: 'navigation' }); void fail(tr('游戏尝试跳转，已停止', 'Navigation blocked')); return }
  const { port1, port2 } = new MessageChannel()
  port = port1
  port1.onmessage = async ({ data }) => {
    if (port1 !== port || !data || typeof data !== 'object') return
    if (typeof data.error === 'string') {
      trace('game.error', { reason: typeof data.reason === 'string' ? data.reason : 'Error',
        line: Number.isInteger(data.line) ? Math.max(1, data.line - bridge.split('\n').length + 1) : undefined,
        column: Number.isInteger(data.column) ? data.column : undefined })
      void fail(data.error.slice(0, 240))
      return
    }
    const { id, request, value, capability, seconds } = data
    if (!validRequest(data, props.game.devices, official) || (live.value && !(id in values.value))) {
      deviceEvent('device.rejected', id)
      port1.postMessage({ request, error: 'Invalid device feedback' })
      return
    }
    try {
      let shown = value
      if (live.value) {
        if (document.hidden || !session || activePlay.value || isOperatorRemote.value) throw new Error('Device unavailable')
        // v2 strength holds until stop and the main process renews it; v2 shock stops 10 s after the last start.
        const result = await deviceCall<{ skipped?: boolean; level?: number; voltage?: number } | undefined>(
          official ? 'devices.output' : 'devices.pulse', official ? { session, id, value } : { session, id, value, seconds })
        if (port1 !== port) return
        if (result?.skipped) { port1.postMessage({ request }); return }
        // Show what reached the device, not what the game asked for.
        shown = official ? result?.voltage ?? result?.level ?? 0 : Math.min(limit.value, value)
        if (official) units.value[id] = result?.voltage !== undefined ? 'V' : '%'
      }
      if (port1 !== port) return
      clearTimeout(feedback.get(id))
      setValue(id, shown)
      deviceEvent(value ? 'device.output' : 'device.idle', id, value)
      if (value && !live.value) history.value[id] = { value, count: (history.value[id]?.count || 0) + 1,
        time: new Date().toLocaleTimeString('en-GB', { hour12: false }) }
      const ends = !value ? 0 : official ? (capability === 'shock' ? SHOCK_MS : 0) : seconds * 1000
      if (ends) feedback.set(id, setTimeout(() => {
        setValue(id, 0)
        deviceEvent('device.idle', id, 0)
      }, ends))
      port1.postMessage({ request })
    } catch (e) { if (port === port1) void fail(String(e)) }
  }
  frame.value.contentWindow.postMessage('game-studio', '*', [port2])
  port1.postMessage({ values: { ...values.value } })
  trace('game.ready', { count: live.value ? new Set(Object.values(binding.value)).size : simulated.value.length })
}
async function release() {
  clearTimeout(timer)
  choosing.value = false
  const old = session
  session = ''
  if (old) closing = deviceCall('devices.close', { session: old }).finally(() => { closing = undefined })
  return closing
}
async function stop() {
  detach()
  mounted.value = false
  live.value = false
  switching.value = true
  try {
    await release()
    if (!leaving) restart()
    return true
  } catch {
    fault.value = tr('停止未确认，请检查设备', 'Stop unconfirmed. Check hardware.')
    return false
  } finally { switching.value = false }
}
async function fail(message: string) {
  detach()
  mounted.value = false
  live.value = false
  fault.value = message
  try { await release() } catch { fault.value += tr('，停止未确认，请检查设备', ' · Stop unconfirmed') }
}
async function poll(token: string) {
  if (!token || token !== session) return
  try {
    const snapshot = await deviceCall<Snapshot>('devices.sync', { session: token })
    if (token !== session) return
    devices.value = snapshot.devices
    if (live.value) {
      Object.assign(values.value, snapshot.values)
      port?.postMessage({ values: snapshot.values, events: snapshot.events })
    }
    timer = setTimeout(() => poll(token), live.value ? 100 : 700)
  } catch (err) { if (session === token) void fail(String(err)) }
}
async function switchMode(mode: unknown) {
  if (mode !== 'live') return stop()
  if (switching.value || choosing.value || live.value || props.busy) return
  switching.value = true
  binding.value = {}
  try {
    if (activePlay.value || isOperatorRemote.value) throw new Error(tr('请先结束当前玩法或远程会话', 'Stop the active session first'))
    const result = await deviceCall<Snapshot>('devices.open')
    session = result.session!
    if (leaving || document.hidden || props.busy) return await release()
    devices.value = result.devices
    choosing.value = true
    void poll(session)
  } catch (e) { fault.value = String(e) }
  finally { switching.value = false }
}
async function cancelSelection() {
  if (choosing.value && !switching.value) {
    try { await release() } catch (e) { fault.value = String(e) }
  }
}
async function start() {
  if (!canStart.value || switching.value || !session || props.busy) return
  const token = session
  switching.value = true
  const roles = props.game.devices.flatMap((role, i) => selected.value[i]
    ? [{ id: role.id, capability: role.capability, target: selected.value[i]!.id, epoch: selected.value[i]!.epoch }] : [])
  try {
    const result = await deviceCall<Snapshot>('devices.start', { session, roles, limit: limit.value })
    if (token !== session || leaving) return
    choosing.value = false
    live.value = true
    values.value = Object.fromEntries(roles.map(r => [r.id, result.values[r.id] ?? null]))
    targets = Object.fromEntries(roles.map(r => [r.id, r.target]))
    units.value = {}
    restart()
  } catch (e) { await fail(String(e)) }
  finally { switching.value = false }
}
function visibility() {
  if (document.hidden && session) void stop()
}
watch([activePlay, isOperatorRemote], () => { if (session) void stop() })
onMounted(() => document.addEventListener('visibilitychange', visibility))
onBeforeUnmount(() => {
  leaving = true
  detach()
  document.removeEventListener('visibilitychange', visibility)
  void release().catch(() => {})
})
restart()
void loadModels()
defineExpose({ stop, isLive: () => live.value || switching.value || choosing.value || !!session })
</script>

<style scoped>
.player { min-width:0; min-height:0; display:flex; flex-direction:column; height:100% }
header,.role { display:flex; align-items:center; gap:10px; flex-wrap:wrap }
header { padding:13px 16px; border-bottom:1px solid var(--border-subtle) }
strong { flex:1; min-width:85px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-size:15px }
.stage { position:relative; flex:1; min-height:180px }
iframe,.stopped { width:100%; height:100%; display:block; border:0; background:white }
.notice { font-size:13px; background:var(--bg-app); padding:7px 16px; color:var(--text-secondary); display:flex; align-items:center; flex-wrap:wrap; gap:8px }
.stopped { display:grid; place-items:center; background:var(--bg-app) }
.fault { font-size:13px; padding:10px; color:var(--el-color-danger); overflow-wrap:anywhere }
.player > .dock { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(198px,100%),1fr)); gap:10px; padding:16px; border-top:1px solid var(--border-subtle); max-height:155px; overflow:auto }
.role { font-size:13px; color:var(--text-secondary); padding:5px 0 }
meter { width:80px; flex:1; min-width:38px; accent-color:var(--accent) }
output { font-family:var(--font-mono); min-width:35px }
</style>
