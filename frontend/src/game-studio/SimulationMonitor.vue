<template>
  <aside ref="panel" class="monitor dock" :class="{ folded }" :style="offset" :aria-label="tr('模拟设备', 'Simulated devices')">
    <div class="grip" @pointerdown="drag" @pointermove="move" @lostpointercapture="origin = undefined">
      <el-icon><Monitor /></el-icon>
      <b>{{ tr('模拟设备', 'Simulated') }} · {{ devices.length }}</b>
      <span v-if="active" class="active">{{ tr('触发中', 'Active') }}</span>
      <button class="choose" :disabled="disabled" @pointerdown.stop @click="choose">
        <el-icon><Operation /></el-icon>{{ tr('选型号', 'Models') }}
      </button>
      <button class="fold" :title="folded ? tr('展开', 'Expand') : tr('收起', 'Collapse')"
        :aria-expanded="!folded" @pointerdown.stop @click="folded = !folded">
        <el-icon><ArrowUp v-if="folded" /><ArrowDown v-else /></el-icon>
      </button>
    </div>
    <div v-show="!folded" class="readings">
      <section v-for="device in devices" :key="`${device.model.type}:${device.index}`" class="sim-device" :data-model="device.model.type">
        <div class="model-line">
          <strong>{{ device.model.type }}{{ devices.some(d => d !== device && d.model.type === device.model.type) || device.index > 1 ? ` #${device.index}` : '' }}</strong>
          <span :title="modelName(device.model)">{{ modelName(device.model) }}</span>
        </div>
        <div v-for="role in device.roles" :key="role.id" class="reading" :data-capability="role.capability">
        <div class="row">
          <span class="name" :title="role.id">{{ roleLabel(role) }}</span>
          <template v-if="isOutput(role)">
            <output :class="{ active: values[role.id] }">
              {{ values[role.id] ? format(role, values[role.id]!) : tr('待机', 'Idle') }}
            </output>
          </template>
          <button v-else-if="role.capability === 'buttonInput' || binaryFoot(device, role)" class="press" :aria-pressed="!!values[role.id]"
            @pointerdown="press($event,device,role)" @lostpointercapture="input(device,role,0)"
            @keydown.space.prevent="input(device,role,1)" @keyup.space.prevent="input(device,role,0)"
            @blur="input(device,role,0)">{{ values[role.id] ? tr('已按下', 'Pressed') : tr('按住', 'Hold') }}</button>
          <output v-else>{{ values[role.id] }} {{ units[role.capability] }}</output>
        </div>
        <template v-if="isOutput(role)">
          <div class="level"><i :style="{ width: `${outputPercent(role.capability, values[role.id] || 0, official)}%` }" /></div>
          <div class="last">
            <span>{{ history[role.id]?.count || 0 }} {{ tr('次', 'hits') }}</span>
            <span v-if="history[role.id]">{{ tr('上次', 'Last') }} {{ format(role,history[role.id]!.value) }} · {{ history[role.id]!.time }}</span>
            <span v-else>{{ tr('尚未触发', 'No activity') }}</span>
          </div>
        </template>
        <input v-else-if="role.capability !== 'buttonInput' && !binaryFoot(device, role)" type="range" min="0" :max="limits[role.capability] || 200"
          :aria-label="role.id" :value="values[role.id] || 0" @input="input(device,role,+($event.target as HTMLInputElement).value)" />
        </div>
        <div v-if="unused(device)" class="unused">{{ tr('未使用', 'Unused') }} · {{ unused(device) }}</div>
      </section>
    </div>
  </aside>
  <el-dialog v-model="selecting" :title="tr('选择模拟设备型号', 'Select simulated models')" width="min(460px,94vw)"
    class="model-picker" append-to-body destroy-on-close>
    <el-form label-position="top">
      <el-form-item v-for="role in roles" :key="role.id" :label="roleLabel(role)">
        <el-select v-model="draft[role.id]" :data-role="role.id" class="type-select" @change="remap">
          <el-option v-for="model in choices(models,role)" :key="model.type" :value="model.type"
            :label="`${model.type} · ${modelName(model)}`" />
        </el-select>
        <el-select v-if="sameType(role).length > 1" v-model="draft[unitKey(role)]" class="unit-select"
          :aria-label="tr('设备编号', 'Unit')">
          <el-option v-for="n in sameType(role).length" :key="n" :value="String(n)" :label="`#${n}`"
            :disabled="sameType(role).some(r => r.id !== role.id && r.capability === role.capability && draft[unitKey(r)] === String(n))" />
        </el-select>
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="selecting = false">{{ tr('取消', 'Cancel') }}</el-button>
      <el-button type="primary" :disabled="disabled" @click="apply">{{ tr('应用并重新试玩', 'Apply and restart') }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowDown, ArrowUp, Monitor, Operation } from '@element-plus/icons-vue'
import type { Role } from './api'
import { choices, groupDevices, inputValues, unitKey, type Mapping, type Model, type SimulatedDevice } from './simulation'
import { formatOutput, outputPercent } from './official'

const props = defineProps<{
  devices: SimulatedDevice[]
  models: Model[]
  disabled: boolean
  values: Record<string, number | null>
  history: Record<string, { count: number; value: number; time: string }>
  label: (cap: string) => string
  // v2 values are raw official ones: strength 0~255 shows as a percent, shock shows its voltage.
  official?: boolean
}>()
const emit = defineEmits<{ input: [updates: Record<string, number>]; apply: [mapping: Mapping] }>()
const { locale, t, te } = useI18n()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const limits: Record<string,number> = { heartRate: 240, distance: 2000, weight: 5000 }
const units: Record<string,string> = { heartRate: 'bpm', distance: 'mm', weight: 'g', sphincterPressure: 'kPa', tiptoePressure: 'kPa' }
const isOutput = (role: Role) => ['strength', 'shock'].includes(role.capability)
const format = (role: Role, n: number) => formatOutput(role.capability, n, props.official)
const roles = computed(() => props.devices.flatMap(d => d.roles))
const roleLabel = (role: Role) => role.label || (roles.value.some(r => r.id !== role.id && r.capability === role.capability)
  ? `${props.label(role.capability)} · ${role.id}` : props.label(role.capability))
const active = computed(() => roles.value.some(r => isOutput(r) && props.values[r.id]))
const modelName = (m: Model) => te(`deviceTypes.${m.type}`) ? t(`deviceTypes.${m.type}`) : m.name
const binaryFoot = (d: SimulatedDevice, r: Role) => d.model.type === 'QTZ' && r.capability === 'tiptoePressure'
const unused = (d: SimulatedDevice) => d.model.capabilities.filter(cap =>
  (cap in units || ['buttonInput', 'shock', 'strength'].includes(cap)) && !d.roles.some(r => r.capability === cap)
).map(props.label).join(' / ')
const selecting = ref(false)
const draft = ref<Mapping>({})
const sameType = (role: Role) => roles.value.filter(r => draft.value[r.id] === draft.value[role.id])
function fillDraft(devices: SimulatedDevice[]) {
  const next: Mapping = {}
  for (const d of devices) {
    for (const r of d.roles) {
      next[r.id] = d.model.type
      next[unitKey(r)] = String(d.index)
    }
  }
  draft.value = next
}
function remap(type: string) {
  for (const r of roles.value) if (draft.value[r.id] === type) delete draft.value[unitKey(r)]
  fillDraft(groupDevices(roles.value, props.models, draft.value))
}
function choose() {
  fillDraft(props.devices)
  selecting.value = true
}
function apply() {
  selecting.value = false
  emit('apply', draft.value)
}
const folded = ref(false)
const panel = ref<HTMLElement>()
const offset = ref<{ right: string; bottom: string }>()
let origin: { x: number; y: number; right: number; bottom: number } | undefined
let observer: ResizeObserver | undefined

function input(device: SimulatedDevice, role: Role, value: number) {
  const updates = inputValues(device, role, value)
  if (Object.entries(updates).some(([id, n]) => props.values[id] !== n)) emit('input', updates)
}
function press(event: PointerEvent, device: SimulatedDevice, role: Role) {
  if (event.button !== 0) return
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  input(device, role, 1)
}
function place(right: number, bottom: number) {
  const el = panel.value
  if (!el?.parentElement) return
  const box = el.parentElement
  offset.value = {
    right: `${Math.max(4, Math.min(right, box.clientWidth - el.offsetWidth - 4))}px`,
    bottom: `${Math.max(4, Math.min(bottom, box.clientHeight - el.offsetHeight - 4))}px`,
  }
}
function drag(event: PointerEvent) {
  if (event.button !== 0 || !panel.value) return
  const style = getComputedStyle(panel.value)
  origin = { x: event.clientX, y: event.clientY, right: parseFloat(style.right), bottom: parseFloat(style.bottom) }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}
function move(event: PointerEvent) {
  if (origin && (event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId))
    place(origin.right + origin.x - event.clientX, origin.bottom + origin.y - event.clientY)
}
onMounted(() => {
  if (!panel.value?.parentElement) return
  observer = new ResizeObserver(() => {
    if (offset.value) place(parseFloat(offset.value.right), parseFloat(offset.value.bottom))
  })
  observer.observe(panel.value)
  observer.observe(panel.value.parentElement)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<style scoped>
.type-select { flex:1; min-width:0 }
.unit-select { width:82px; margin-left:8px }
.monitor { position:absolute; right:10px; bottom:10px; display:flex; flex-direction:column; width:min(238px,calc(100% - 20px)); max-height:calc(100% - 20px); font-size:13px; color:var(--text-primary); background:var(--bg-surface); border:1px solid var(--border-strong); border-radius:8px; box-shadow:0 4px 18px #0003; overflow:hidden; user-select:none }
.monitor.folded { width:auto }
.grip,.row,.last { display:flex; align-items:center; gap:8px }
.grip { padding:6px 8px 6px 12px; cursor:grab; touch-action:none; background:var(--bg-app); min-height:36px }
.grip:active { cursor:grabbing }
.grip b { font-weight:600 }
.grip > .el-icon,.active { color:var(--accent) }
:where(.monitor) button { display:grid; place-items:center; margin-left:auto; background:none; color:inherit; cursor:pointer; border:0; border-radius:5px; touch-action:none }
.choose { display:flex; gap:3px; align-items:center; color:var(--accent); font-size:12px; height:24px }
.choose:disabled { opacity:.5; cursor:default }
.fold { width:22px; height:24px; margin:0 }
.grip { gap:5px; white-space:nowrap }
.grip .active { font-size:11px }
.fold:hover,.press[aria-pressed=true] { background:var(--accent-glow); color:var(--accent) }
.readings { overflow:auto }
.sim-device { padding:10px 12px; border-top:1px solid var(--border-subtle) }
.model-line { display:flex; gap:7px; align-items:center }
.model-line strong { font-size:13px; white-space:nowrap }
.model-line span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
.model-line span,.unused { color:var(--text-muted); font-size:12px }
.unused { margin-top:6px; line-height:1.5 }
.reading { margin-top:6px }
.row,.last { justify-content:space-between; font-variant-numeric:tabular-nums }
.name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.press { border:1px solid var(--border-strong); min-width:72px; padding:4px 10px; font-size:13px }
input { width:100%; accent-color:var(--accent); margin:6px 0 0 }
.level { height:4px; border-radius:2px; margin:7px 0; background:var(--border-subtle); overflow:hidden }
.level i { display:block; height:100%; background:var(--accent) }
.last { color:var(--text-secondary); font-size:12px; flex-wrap:wrap }
output { white-space:nowrap; font-weight:500 }
</style>
