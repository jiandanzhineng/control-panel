<template>
  <div
    v-if="spec && spec.kind === 'live' && availability.visible"
    class="param-test-live"
    :class="{ 'param-test-live--exceeded': exceeded }"
  >
    <span class="param-test-live__text">{{ displayText }}</span>
    <el-tooltip v-if="spec.fill" :disabled="!fillReason" :content="fillReason" placement="top">
      <span class="param-test-live__wrap">
        <el-button
          link
          type="primary"
          size="small"
          class="param-test-live__fill"
          :disabled="!canFill"
          @click="useCurrent"
        >{{ t('playConfig.testUseCurrent') }}</el-button>
      </span>
    </el-tooltip>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  extractLiveReading,
  formatLiveNumber,
  liveCompareExceeded,
  normalizeLiveFillValue,
  parseParamTest,
  scaleLiveReading,
  testAvailability,
  type ParamTestDevice,
} from '../play/paramTest'
import { liveStreamsSuspended, registerLiveStream } from '../play/paramTestRuntime'

const props = defineProps<{
  param: Record<string, any>
  value: unknown
  mapping: Record<string, string[]>
  devices: ParamTestDevice[]
  running: boolean
  remoteMode: boolean
}>()

const emit = defineEmits<{
  (e: 'fill', value: number): void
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
const liveDeviceId = computed(() => {
  const s = spec.value
  return s?.kind === 'live' && availability.value.available ? availability.value.targets[0]?.id || '' : ''
})

const current = ref<number | null>(null)
let source: EventSource | null = null
let subscribedId = ''
let unregisterLiveStream: (() => void) | null = null

const displayText = computed(() => {
  const s = spec.value
  if (!s || s.kind !== 'live') return ''
  const number = formatLiveNumber(current.value, s.unit)
  const text = current.value === null ? number : (s.unit ? `${number} ${s.unit}` : number)
  return t('playConfig.testCurrent', { value: text })
})
const exceeded = computed(() => {
  const s = spec.value
  return !!s && s.kind === 'live' && s.compare && liveCompareExceeded(current.value, props.value)
})
const canFill = computed(() => availability.value.available && current.value !== null)
const fillReason = computed(() => {
  if (!availability.value.visible) return ''
  if (availability.value.reason === 'running') return t('playConfig.testGameRunning')
  if (availability.value.reason === 'no-device') return t('playConfig.testConnectDevice')
  if (current.value === null) return t('playConfig.testNoReading')
  return ''
})

function closeStream() {
  if (unregisterLiveStream) {
    unregisterLiveStream()
    unregisterLiveStream = null
  }
  if (source) {
    source.close()
    source = null
  }
  subscribedId = ''
  current.value = null
}

function openStream(id: string) {
  closeStream()
  if (typeof EventSource !== 'function') return
  subscribedId = id
  const es = new EventSource(`/api/devices/${encodeURIComponent(id)}/monitor-stream`)
  source = es
  unregisterLiveStream = registerLiveStream(closeStream)
  const onData = (event: Event) => {
    const s = spec.value
    if (source !== es || !s || s.kind !== 'live') return
    try {
      const payload = JSON.parse(String((event as MessageEvent).data))
      current.value = scaleLiveReading(extractLiveReading(payload, s.value), s.scale)
    } catch (_) {
      // 忽略坏报文，保留上一次读数
    }
  }
  es.addEventListener('history', onData)
  es.addEventListener('update', onData)
  es.onmessage = onData
  es.onerror = () => {
    if (source === es) current.value = null
  }
}

function syncStream() {
  const s = spec.value
  const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
  const id = s?.kind === 'live' && availability.value.available && !hidden && !liveStreamsSuspended.value
    ? liveDeviceId.value : ''
  if (!id) {
    closeStream()
    return
  }
  if (source && subscribedId === id) return
  openStream(id)
}

function useCurrent() {
  const s = spec.value
  if (!s || s.kind !== 'live' || !canFill.value) return
  const normalized = normalizeLiveFillValue(current.value, props.param)
  if (normalized === null) return
  emit('fill', normalized)
}

watch(
  [
    () => (spec.value?.kind === 'live' ? spec.value.value : ''),
    liveDeviceId,
    () => availability.value.available,
    liveStreamsSuspended,
  ],
  syncStream,
  { immediate: true },
)

onMounted(() => {
  document.addEventListener('visibilitychange', syncStream)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', syncStream)
  closeStream()
})
</script>

<style scoped>
.param-test-live {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

.param-test-live--exceeded {
  color: var(--el-color-warning);
  font-weight: 600;
}

.param-test-live__wrap {
  display: inline-flex;
}

.param-test-live__fill {
  padding: 0;
  height: auto;
}
</style>


