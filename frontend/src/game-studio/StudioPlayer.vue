<template>
  <section class="player">
    <header>
      <strong>{{ game.title }}</strong>
      <el-radio-group :model-value="live ? 'live' : 'mock'" :disabled="busy || switching" @change="switchMode">
        <el-radio-button value="mock">{{ tr('模拟设备', 'Simulated') }}</el-radio-button>
        <el-radio-button value="live" :disabled="!game.devices.length">{{ tr('真实设备', 'Hardware') }}</el-radio-button>
      </el-radio-group>
      <el-button v-if="live" type="danger" :icon="SwitchButton" @click="stop">{{ tr('停止', 'Stop') }}</el-button>
      <el-button v-else :icon="RefreshRight" :title="tr('重新试玩', 'Restart')" :disabled="switching" @click="restart" />
    </header>
    <iframe v-if="mounted" :key="generation" ref="frame" sandbox="allow-scripts"
      :title="game.title" :srcdoc="source" referrerpolicy="no-referrer" @load="attach" />
    <div v-else class="stopped">{{ tr('试玩已停止', 'Preview stopped') }}</div>
    <div v-if="fault" role="alert" class="fault">{{ fault }}</div>
    <section v-if="game.devices.length" class="dock">
      <div v-for="role of game.devices" :key="role.id" class="role">
        <span :title="role.id">{{ label(role.capability) }}</span>
        <template v-if="role.capability === 'strength'">
          <meter min="0" max="20" :value="values[role.id] || 0" />
          <output>{{ values[role.id] || 0 }}%</output>
        </template>
        <output v-else-if="live">{{ values[role.id] ?? '—' }}</output>
        <button v-else-if="role.capability === 'buttonInput'" class="press"
          @pointerdown="press($event,role.id)" @lostpointercapture="setValue(role.id,0)"
          @keydown.space.prevent="setValue(role.id,1)" @keyup.space.prevent="setValue(role.id,0)"
          @blur="setValue(role.id,0)">{{ values[role.id] ? tr('已按下', 'Pressed') : tr('按住', 'Hold') }}</button>
        <template v-else>
          <input type="range" min="0" :max="limits[role.capability] || 200"
            :aria-label="role.id" :value="values[role.id] || 0" @input="setValue(role.id, +($event.target as HTMLInputElement).value)" />
          <output>{{ values[role.id] }}</output>
        </template>
      </div>
    </section>
    <el-dialog :model-value="choosing" :title="tr('选择真实设备', 'Select hardware')" width="480px"
      append-to-body :close-on-click-modal="false" @close="cancelSelection">
      <el-alert v-if="!devices.length" type="info" :closable="false"
        :title="tr('未发现已连接的本机设备', 'No connected local devices')" />
      <el-form label-position="top">
        <el-form-item v-for="role in game.devices" :key="role.id" :label="`${label(role.capability)} · ${role.id}`">
          <el-select v-model="binding[role.id]" :placeholder="tr('选择设备', 'Select device')">
            <el-option v-for="d in devices.filter(d => d.capabilities.includes(role.capability))" :key="keyOf(d)"
              :label="`${d.name} · ${d.id.slice(-6)}`" :value="keyOf(d)" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="game.devices.some(d => d.capability === 'strength')"
          :label="tr('电机反馈上限（%，每次最长 1 秒）', 'Motor limit (%, max 1 second)')">
          <el-input-number v-model="limit" :min="1" :max="20" :precision="0" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="cancelSelection">{{ tr('取消', 'Cancel') }}</el-button>
        <el-button type="primary" :disabled="!canStart || switching" @click="start">{{ tr('授权本局并开始', 'Allow and start') }}</el-button>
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
import { call, type Device, type Snapshot, type Version } from './api'
import bridge from './page-bridge.js?raw'

const props = defineProps<{ game: Version; busy: boolean }>()
const { locale } = useI18n()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const { activePlay } = useActivePlay()
const { isOperatorRemote } = useRemoteSession()
const labels: Record<string,string> = { buttonInput: '按键', heartRate: '心率', strength: '电机', distance: '距离', weight: '重量', sphincterPressure: '压力', tiptoePressure: '脚踏压力' }
const limits: Record<string,number> = { heartRate: 240, distance: 2000, weight: 5000 }
const label = (cap: string) => tr(labels[cap] || cap, cap)
const live = ref(false), choosing = ref(false), switching = ref(false), mounted = ref(true)
const generation = ref(0), limit = ref(10), fault = ref('')
const devices = ref<Device[]>([]), binding = ref<Record<string,string>>({})
const frame = ref<HTMLIFrameElement>()
const values = ref<Record<string,number | null>>({})
const keyOf = (d: Device) => JSON.stringify([d.id, d.epoch])
const selected = computed(() => props.game.devices.map(role => devices.value.find(d =>
  keyOf(d) === binding.value[role.id] && d.capabilities.includes(role.capability))))
const canStart = computed(() => selected.value.every(Boolean))
const source = computed(() => `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; base-uri 'none'; form-action 'none'"><script>${bridge}<\/script>${props.game.html.replace(/^\s*<!doctype html>/i, '')}`)
let port: MessagePort | undefined
let session = ''
let leaving = false
let timer: ReturnType<typeof setTimeout>
let closing: Promise<void> | undefined
const feedback = new Map<string, ReturnType<typeof setTimeout>>()
function setValue(id: string, value: number) {
  values.value[id] = value
  port?.postMessage({ values: { [id]: value } })
}
function press(event: PointerEvent, id: string) {
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  setValue(id, 1)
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
  if (!live.value) values.value = Object.fromEntries(props.game.devices.map(d => [d.id, d.capability === 'heartRate' ? 75 : 0]))
  generation.value++
  mounted.value = true
}
function attach() {
  if (leaving || !frame.value?.contentWindow) return
  if (port) { void fail(tr('游戏尝试跳转，已停止', 'Navigation blocked')); return }
  const { port1, port2 } = new MessageChannel()
  port = port1
  port1.onmessage = async ({ data }) => {
    if (port1 !== port || !data || typeof data !== 'object') return
    if (typeof data.error === 'string') { void fail(data.error.slice(0, 240)); return }
    const { id, request, value } = data
    if (!Number.isSafeInteger(request) || !Number.isInteger(value) || value < 0 || value > 20 ||
        !props.game.devices.some(d => d.id === id && d.capability === 'strength')) {
      port1.postMessage({ request, error: 'Invalid motor feedback' })
      return
    }
    try {
      if (live.value) {
        if (document.hidden || !session || activePlay.value || isOperatorRemote.value) throw new Error('Device unavailable')
        const result = await call<{ skipped: boolean } | undefined>('devices.pulse', { session, id, value })
        if (result?.skipped) { port1.postMessage({ request }); return }
      }
      if (port1 !== port) return
      setValue(id, live.value ? Math.min(limit.value, value) : value)
      clearTimeout(feedback.get(id))
      feedback.set(id, setTimeout(() => setValue(id, 0), 650))
      port1.postMessage({ request })
    } catch (e) { if (port === port1) void fail(String(e)) }
  }
  frame.value.contentWindow.postMessage('game-studio', '*', [port2])
  port1.postMessage({ values: { ...values.value } })
}
async function release() {
  clearTimeout(timer)
  choosing.value = false
  const old = session
  session = ''
  if (old) closing = call('devices.close', { session: old }).finally(() => { closing = undefined })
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
    const snapshot = await call<Snapshot>('devices.sync', { session: token })
    if (token !== session) return
    devices.value = snapshot.devices
    if (live.value) {
      Object.assign(values.value, snapshot.values)
      port?.postMessage({ values: snapshot.values })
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
    const result = await call<Snapshot>('devices.open')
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
  const roles = props.game.devices.map((role, i) => ({ ...role, target: selected.value[i]!.id, epoch: selected.value[i]!.epoch }))
  try {
    const result = await call<Snapshot>('devices.start', { session, roles, limit: limit.value })
    if (token !== session || leaving) return
    choosing.value = false
    live.value = true
    values.value = Object.fromEntries(roles.map(r => [r.id, result.values[r.id] ?? null]))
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
defineExpose({ stop, isLive: () => !!session || switching.value })
</script>

<style scoped>
.player { min-width:0; min-height:0; display:flex; flex-direction:column; height:100% }
header,.role { display:flex; align-items:center; gap:10px; flex-wrap:wrap }
header { padding:13px 16px; border-bottom:1px solid var(--border-subtle) }
strong { flex:1; min-width:85px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-size:15px }
iframe,.stopped { width:100%; flex:1; border:0; min-height:230px; background:white }
.stopped { display:grid; place-items:center; background:var(--bg-app) }
.fault { font-size:13px; padding:10px; color:var(--el-color-danger); overflow-wrap:anywhere }
.dock { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(198px,100%),1fr)); gap:10px; padding:16px; border-top:1px solid var(--border-subtle); max-height:155px; overflow:auto }
.role { font-size:13px; color:var(--text-secondary); padding:5px 0 }
meter,input { width:80px; flex:1; min-width:38px; accent-color:var(--accent) }
output { font-family:var(--font-mono); min-width:35px }
.press { padding:7px 24px; border-radius:6px; background:var(--bg-elevated); border:1px solid var(--border-strong); color:var(--text-primary); cursor:pointer; touch-action:none }
.press:active { background:var(--accent-glow); color:var(--accent) }
</style>
