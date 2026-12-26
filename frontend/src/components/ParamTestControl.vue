<template>
  <span
    v-if="availability.visible && spec && (spec.kind === 'hold' || spec.kind === 'pulse')"
    class="param-test-control"
    :aria-label="t('playConfig.testTry')"
  >
    <el-tooltip :disabled="!disabledReason" :content="disabledReason" placement="top">
      <span class="param-test-control__wrap">
        <el-button
          v-if="spec.kind === 'hold'"
          size="small"
          class="param-test-btn"
          :class="{ 'is-active': holding }"
          :disabled="!holdEnabled"
          @pointerdown.prevent="startHold"
          @pointerup="stopHold"
          @pointerleave="stopHold"
          @pointercancel="stopHold"
          @contextmenu.prevent
        >{{ t('playConfig.testHold') }}</el-button>
        <el-button
          v-else
          size="small"
          class="param-test-btn"
          :disabled="!pulseEnabled"
          :loading="pulsing"
          @click="triggerPulse"
        >{{ pulsing ? t('playConfig.testPulsing') : t('playConfig.testPulse') }}</el-button>
      </span>
    </el-tooltip>
  </span>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage, ElMessageBox } from 'element-plus'
import { invokeCapability } from '../api/devices'
import {
  HOLD_MAX_MS,
  PULSE_COOLDOWN_MS,
  holdStrengthValue,
  isParamValueInRange,
  parseParamTest,
  pulseDurationMs,
  pulseDurationValid,
  pulseSafetyCheck,
  pulseVoltageForDevice,
  testAvailability,
  type ParamTestDevice,
} from '../play/paramTest'
import {
  acquireDeviceTest,
  deviceTestBlock,
  releaseDeviceTest,
  testSerialRunner,
} from '../play/paramTestRuntime'

const props = defineProps<{
  param: Record<string, any>
  value: unknown
  values: Record<string, any>
  paramDefs: Array<Record<string, any>>
  mapping: Record<string, string[]>
  devices: ParamTestDevice[]
  running: boolean
  remoteMode: boolean
  unsafeConfirmed: boolean
}>()

const emit = defineEmits<{
  (e: 'unsafe-confirmed'): void
}>()

const { t } = useI18n()
const spec = computed(() => parseParamTest(props.param?.test))
const availability = computed(() => testAvailability({
  spec: spec.value,
  mapping: props.mapping,
  devices: props.devices,
  running: props.running,
  remoteMode: props.remoteMode,
}))
const targets = computed(() => availability.value.targets)
const targetIds = computed(() => targets.value.map((device) => device.id))
const valueValid = computed(() => isParamValueInRange(props.value, props.param))
const durationValid = computed(() => {
  const s = spec.value
  if (!s || s.kind !== 'pulse') return true
  return pulseDurationValid(props.values, s, props.paramDefs)
})
const block = computed(() => deviceTestBlock(targetIds.value))

async function sendToTargets(
  list: ParamTestDevice[],
  capability: string,
  action: string,
  paramsFor: (device: ParamTestDevice) => Record<string, unknown>,
) {
  if (!list.length) return
  const results = await Promise.allSettled(
    list.map((device) => testSerialRunner(device.id, () => (
      invokeCapability(device.id, capability, action, paramsFor(device), { localOnly: true })
    ))),
  )
  if (results.some((result) => result.status === 'rejected')) {
    ElMessage.warning(t('playConfig.testSendFailed'))
  }
}

// ---------- hold ----------
const holding = ref(false)
let holdTimer: ReturnType<typeof setTimeout> | null = null
let holdTargets: ParamTestDevice[] = []
let holdOwner = 0
let holdSeq = 0
let holdActiveOp = 0

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    stopHold()
    if (pulsing.value) void stopPulse()
  }
}

function startHold(event?: PointerEvent) {
  const current = spec.value
  if (!current || current.kind !== 'hold' || !availability.value.available || !valueValid.value || holding.value) return
  if (event && event.button !== 0) return
  const list = [...targets.value]
  if (!list.length) return
  const acquired = acquireDeviceTest(list.map((device) => device.id), 'hold')
  if (!acquired.ok) return
  const value = holdStrengthValue(props.value)
  const op = ++holdSeq
  holdActiveOp = op
  holding.value = true
  holdOwner = acquired.owner
  holdTargets = list
  // 按设备串行：松手后入队的 stop 一定等这次 set 完成后再发（set 未完成时 stop 即补发）。
  void sendToTargets(list, 'strength', 'set', () => ({ value }))
  holdTimer = setTimeout(() => { if (holdActiveOp === op) stopHold() }, HOLD_MAX_MS)
  window.addEventListener('pointerup', stopHold)
  window.addEventListener('blur', stopHold)
}

function stopHold() {
  if (!holding.value) return
  holding.value = false
  holdActiveOp = 0
  if (holdTimer) { clearTimeout(holdTimer); holdTimer = null }
  window.removeEventListener('pointerup', stopHold)
  window.removeEventListener('blur', stopHold)
  const list = holdTargets
  const owner = holdOwner
  holdTargets = []
  holdOwner = 0
  if (list.length) void sendToTargets(list, 'strength', 'stop', () => ({}))
  if (owner) releaseDeviceTest(list.map((device) => device.id), owner)
}

// ---------- pulse ----------
const pulsing = ref(false)
let pulseTimer: ReturnType<typeof setTimeout> | null = null
let pulseTargets: ParamTestDevice[] = []
let pulseOwner = 0
let pulseSeq = 0
let disposed = false

const holdEnabled = computed(() => availability.value.available && valueValid.value && (holding.value || !block.value))
const pulseEnabled = computed(() => (
  availability.value.available && valueValid.value && durationValid.value && !pulsing.value && !block.value
))
const disabledReason = computed(() => {
  if (!availability.value.visible) return ''
  if (availability.value.reason === 'running') return t('playConfig.testGameRunning')
  if (availability.value.reason === 'no-device') return t('playConfig.testConnectDevice')
  if (!valueValid.value) return t('playConfig.testInvalidValue')
  if (spec.value?.kind === 'pulse') {
    if (pulsing.value) return t('playConfig.testPulsing')
    if (!durationValid.value) return t('playConfig.testInvalidValue')
  }
  if (spec.value?.kind === 'hold' && holding.value) return ''
  if (block.value?.reason === 'busy') return t('playConfig.testDeviceBusy')
  if (block.value?.reason === 'cooldown') return t('playConfig.testCooldown')
  return ''
})

async function stopPulse() {
  if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null }
  const list = pulseTargets
  const wasPulsing = pulsing.value
  const owner = pulseOwner
  pulsing.value = false
  pulseTargets = []
  pulseOwner = 0
  if (!wasPulsing && !list.length) return
  const stopPromise = list.length ? sendToTargets(list, 'shock', 'stop', () => ({})) : Promise.resolve()
  // 先入队 stop 再进入共享冷却：stop 请求一定排在已发出的 start 之后。
  if (owner) releaseDeviceTest(list.map((device) => device.id), owner, disposed ? 0 : PULSE_COOLDOWN_MS)
  await stopPromise
}

async function triggerPulse() {
  const current = spec.value
  if (!current || current.kind !== 'pulse' || !pulseEnabled.value) return
  if (!valueValid.value || !durationValid.value) {
    ElMessage.warning(t('playConfig.testInvalidValue'))
    return
  }
  const voltage = Number(props.value)
  const durationMs = pulseDurationMs(props.values?.[current.durationKey], current.durationUnit)
  const safety = pulseSafetyCheck({ voltage, unsafeKey: current.unsafeKey, values: props.values })
  if (safety.kind === 'blocked') {
    ElMessage.warning(t('playConfig.testUnsafeBlocked'))
    return
  }
  if (safety.kind === 'confirm' && !props.unsafeConfirmed) {
    try {
      await ElMessageBox.confirm(
        t('playConfig.testOver30Confirm', { voltage }),
        t('playConfig.testOver30Title'),
        { confirmButtonText: t('common.confirm'), cancelButtonText: t('common.cancel'), type: 'warning' },
      )
      emit('unsafe-confirmed')
    } catch (_) {
      return
    }
  }
  if (disposed || spec.value?.kind !== 'pulse' || !pulseEnabled.value) return
  const list = [...targets.value]
  if (!list.length) return
  const acquired = acquireDeviceTest(list.map((device) => device.id), 'pulse')
  if (!acquired.ok) return
  const op = ++pulseSeq
  pulsing.value = true
  pulseOwner = acquired.owner
  pulseTargets = list
  pulseTimer = setTimeout(() => { if (pulseSeq === op && pulsing.value) void stopPulse() }, durationMs)
  await sendToTargets(list, 'shock', 'start', (device) => ({
    voltage: pulseVoltageForDevice(voltage, device, props.param?.max),
  }))
  // 若 start 返回前已经 stop/卸载（例如刚点就离开页面），再补一次 stop，避免设备停在输出状态。
  if (disposed || !pulsing.value) {
    await sendToTargets(list, 'shock', 'stop', () => ({}))
  }
}

watch(() => availability.value.available, (available) => {
  if (available) return
  stopHold()
  if (pulsing.value) void stopPulse()
})
// 参数值变化会让父级重建 param 对象，这里只按 test 定义本身判断是否换了控件；
// 按住期间改输入值不应打断（按下的值在 pointerdown 时已固定）。
watch(() => JSON.stringify(spec.value), () => {
  stopHold()
  if (pulsing.value) void stopPulse()
})

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onBeforeUnmount(() => {
  disposed = true
  document.removeEventListener('visibilitychange', onVisibilityChange)
  stopHold()
  void stopPulse()
})
</script>

<style scoped>
.param-test-control {
  display: inline-flex;
  align-items: center;
}

.param-test-control__wrap {
  display: inline-flex;
}

.param-test-btn {
  touch-action: none;
  user-select: none;
}

.param-test-btn.is-active {
  border-color: var(--el-color-warning);
  color: var(--el-color-warning);
}
</style>




