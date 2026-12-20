<template>
  <aside ref="panel" class="monitor dock" :class="{ folded }" :style="offset" :aria-label="tr('模拟设备', 'Simulated devices')">
    <div class="grip" @pointerdown="drag" @pointermove="move" @lostpointercapture="origin = undefined">
      <el-icon><Monitor /></el-icon>
      <b>{{ tr('模拟设备', 'Simulated') }} · {{ roles.length }}</b>
      <span v-if="active" class="active">{{ tr('触发中', 'Active') }}</span>
      <button class="fold" :title="folded ? tr('展开', 'Expand') : tr('收起', 'Collapse')"
        :aria-expanded="!folded" @pointerdown.stop @click="folded = !folded">
        <el-icon><ArrowUp v-if="folded" /><ArrowDown v-else /></el-icon>
      </button>
    </div>
    <div v-show="!folded" class="readings">
      <div v-for="(role, i) in roles" :key="role.id" class="reading" :data-capability="role.capability">
        <div class="row">
          <span class="name" :title="role.id">{{ i + 1 }} · {{ label(role.capability) }}</span>
          <template v-if="isOutput(role)">
            <output :class="{ active: values[role.id] }">
              {{ values[role.id] ? format(role, values[role.id]!) : tr('待机', 'Idle') }}
            </output>
          </template>
          <button v-else-if="role.capability === 'buttonInput'" class="press" :aria-pressed="!!values[role.id]"
            @pointerdown="press($event,role.id)" @lostpointercapture="input(role.id,0)"
            @keydown.space.prevent="input(role.id,1)" @keyup.space.prevent="input(role.id,0)"
            @blur="input(role.id,0)">{{ values[role.id] ? tr('已按下', 'Pressed') : tr('按住', 'Hold') }}</button>
          <output v-else>{{ values[role.id] }} {{ units[role.capability] }}</output>
        </div>
        <template v-if="isOutput(role)">
          <div class="level"><i :style="{ width: `${(values[role.id] || 0) * (role.capability === 'strength' ? 5 : 1)}%` }" /></div>
          <div class="last">
            <span>{{ history[role.id]?.count || 0 }} {{ tr('次', 'hits') }}</span>
            <span v-if="history[role.id]">{{ tr('上次', 'Last') }} {{ format(role,history[role.id]!.value) }} · {{ history[role.id]!.time }}</span>
            <span v-else>{{ tr('尚未触发', 'No activity') }}</span>
          </div>
        </template>
        <input v-else-if="role.capability !== 'buttonInput'" type="range" min="0" :max="limits[role.capability] || 200"
          :aria-label="role.id" :value="values[role.id] || 0" @input="input(role.id,+($event.target as HTMLInputElement).value)" />
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowDown, ArrowUp, Monitor } from '@element-plus/icons-vue'
import type { Role } from './api'

const props = defineProps<{
  roles: Role[]
  values: Record<string, number | null>
  history: Record<string, { count: number; value: number; time: string }>
  label: (cap: string) => string
}>()
const emit = defineEmits<{ input: [id: string, value: number] }>()
const { locale } = useI18n()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const limits: Record<string,number> = { heartRate: 240, distance: 2000, weight: 5000 }
const units: Record<string,string> = { heartRate: 'bpm', distance: 'mm', weight: 'g', sphincterPressure: 'kPa', tiptoePressure: 'kPa' }
const isOutput = (role: Role) => ['strength', 'shock'].includes(role.capability)
const format = (role: Role, n: number) => role.capability === 'strength' ? `${n}%` : tr(`等级 ${n}`, `Level ${n}`)
const active = computed(() => props.roles.some(r => isOutput(r) && props.values[r.id]))
const folded = ref(false)
const panel = ref<HTMLElement>()
const offset = ref<{ right: string; bottom: string }>()
let origin: { x: number; y: number; right: number; bottom: number } | undefined
let observer: ResizeObserver | undefined

function input(id: string, value: number) {
  if (props.values[id] !== value) emit('input', id, value)
}
function press(event: PointerEvent, id: string) {
  if (event.button !== 0) return
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  input(id, 1)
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
.monitor { position:absolute; right:12px; bottom:12px; display:flex; flex-direction:column; width:min(226px,calc(100% - 24px)); max-height:calc(100% - 24px); font-size:13px; color:var(--text-primary); background:var(--bg-surface); border:1px solid var(--border-strong); border-radius:8px; box-shadow:0 4px 18px #0003; overflow:hidden; user-select:none }
.monitor.folded { width:auto }
.grip,.row,.last { display:flex; align-items:center; gap:8px }
.grip { padding:6px 8px 6px 12px; cursor:grab; touch-action:none; background:var(--bg-app); min-height:36px }
.grip:active { cursor:grabbing }
.grip b { font-weight:600 }
.grip > .el-icon,.active { color:var(--accent) }
button { display:grid; place-items:center; margin-left:auto; background:none; color:inherit; cursor:pointer; border:0; border-radius:5px; touch-action:none }
.fold { width:24px; height:24px }
.fold:hover,.press[aria-pressed=true] { background:var(--accent-glow); color:var(--accent) }
.readings { overflow:auto }
.reading { border-top:1px solid var(--border-subtle); padding:9px 12px }
.row,.last { justify-content:space-between; font-variant-numeric:tabular-nums }
.name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.press { border:1px solid var(--border-strong); min-width:72px; padding:4px 10px; font-size:13px }
input { width:100%; accent-color:var(--accent); margin:6px 0 0 }
.level { height:4px; border-radius:2px; margin:7px 0; background:var(--border-subtle); overflow:hidden }
.level i { display:block; height:100%; background:var(--accent) }
.last { color:var(--text-secondary); font-size:12px; flex-wrap:wrap }
output { white-space:nowrap; font-weight:500 }
</style>
