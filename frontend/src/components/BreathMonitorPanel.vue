<template>
  <div class="breath-dashboard" data-testid="hx01-breath-dashboard">
    <section class="breath-hero" :class="`phase-${telemetry.phase}`">
      <div class="section-heading">
        <h4>{{ t('monitor.breathLive') }}</h4>
        <el-tag :type="phaseTagType" effect="dark" size="small" data-testid="hx01-breath-badge">
          {{ telemetry.isBreathing ? t('monitor.breathingYes') : t('monitor.breathingNo') }}
        </el-tag>
      </div>

      <div class="breath-visual">
        <div class="breath-orb-wrap">
          <div class="breath-ring" :style="ringStyle" />
          <div class="breath-orb" :style="orbStyle">
            <span class="breath-phase-label" data-testid="hx01-breath-phase">{{ phaseLabel }}</span>
            <span class="breath-intensity-num" data-testid="hx01-breath-intensity">{{ telemetry.intensity }}%</span>
          </div>
        </div>

        <div class="intensity-meter">
          <div class="meter-head">
            <span>{{ t('monitor.breathIntensity') }}</span>
            <span>{{ telemetry.intensity }} / 100</span>
          </div>
          <div class="meter-track">
            <div class="meter-fill" :style="{ width: `${telemetry.intensity}%` }" />
          </div>
        </div>
      </div>
    </section>

    <div class="breath-side">
      <section class="side-section">
        <div class="section-heading">
          <h4>{{ t('monitor.breathStats') }}</h4>
          <el-button link type="primary" size="small" @click="$emit('reset-stats')">
            {{ t('monitor.resetStats') }}
          </el-button>
        </div>
        <dl class="stats-grid">
          <div>
            <dt>{{ t('monitor.breathRate') }}</dt>
            <dd data-testid="hx01-breath-bpm">
              {{ stats.bpm !== null ? `${stats.bpm} ${t('monitor.bpmUnit')}` : '--' }}
            </dd>
          </div>
          <div>
            <dt>{{ t('monitor.breathCount') }}</dt>
            <dd data-testid="hx01-breath-count">{{ stats.breathCount }}</dd>
          </div>
          <div>
            <dt>{{ t('monitor.exhaleInhaleCount') }}</dt>
            <dd>{{ stats.exhaleCount }} / {{ stats.inhaleCount }}</dd>
          </div>
          <div>
            <dt>{{ t('monitor.battery') }}</dt>
            <dd>{{ telemetry.battery !== null ? `${telemetry.battery}%` : '--' }}</dd>
          </div>
          <div>
            <dt>{{ t('monitor.button') }}</dt>
            <dd>{{ telemetry.buttonPressed ? t('monitor.pressed') : t('monitor.released') }}</dd>
          </div>
          <div>
            <dt>{{ t('monitor.reportDelay') }}</dt>
            <dd>{{ telemetry.reportDelayMs !== null ? `${telemetry.reportDelayMs} ms` : '--' }}</dd>
          </div>
        </dl>
      </section>

      <section class="side-section controls-section">
        <div class="section-heading">
          <h4>{{ t('monitor.breathControls') }}</h4>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>{{ t('monitor.sensitivity') }}</span>
            <strong>{{ localSensitivity }}</strong>
          </div>
          <el-slider
            v-model="localSensitivity"
            :min="0"
            :max="100"
            :disabled="!deviceId || sensitivityBusy"
            @change="applySensitivity"
          />
        </div>

        <div class="control-actions">
          <div class="action-switch">
            <span>{{ t('monitor.breathActionEn') }}</span>
            <el-switch
              v-model="localActionEnabled"
              :loading="actionEnBusy"
              :disabled="!deviceId"
              @change="applyActionEnabled"
            />
          </div>
          <el-button
            type="primary"
            plain
            size="small"
            :loading="calibrateBusy"
            :disabled="!deviceId"
            data-testid="hx01-calibrate-btn"
            @click="triggerCalibrateNoise"
          >
            {{ t('ops.calibrateNoise') }}
          </el-button>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import type { BreathStats, Hx01Telemetry } from '../utils/hx01Breath'

const { t } = useI18n()

const props = defineProps<{
  deviceId?: string
  telemetry: Hx01Telemetry
  stats: BreathStats
}>()

defineEmits<{
  (e: 'reset-stats'): void
}>()

const localSensitivity = ref(50)
const localActionEnabled = ref(false)
const sensitivityBusy = ref(false)
const actionEnBusy = ref(false)
const calibrateBusy = ref(false)

watch(
  () => props.telemetry.sensitivity,
  (val) => {
    if (val !== null && !sensitivityBusy.value) {
      localSensitivity.value = val
    }
  },
  { immediate: true }
)

watch(
  () => props.telemetry.actionEnabled,
  (val) => {
    if (val !== null && !actionEnBusy.value) {
      localActionEnabled.value = val
    }
  },
  { immediate: true }
)

const phaseLabel = computed(() => {
  if (props.telemetry.phase === 'exhale') return t('monitor.breathExhale')
  if (props.telemetry.phase === 'inhale') return t('monitor.breathInhale')
  return t('monitor.breathNone')
})

const phaseTagType = computed(() => {
  if (props.telemetry.phase === 'exhale') return 'warning'
  if (props.telemetry.phase === 'inhale') return 'success'
  return 'info'
})

const orbScale = computed(() => {
  const ratio = props.telemetry.intensity / 100
  if (props.telemetry.phase === 'inhale') return 1 + ratio * 0.24
  if (props.telemetry.phase === 'exhale') return 0.96 + ratio * 0.16
  return 0.92
})

const orbStyle = computed(() => ({
  transform: `scale(${orbScale.value.toFixed(3)})`,
}))

const ringStyle = computed(() => ({
  transform: `scale(${(orbScale.value + 0.16).toFixed(3)})`,
  opacity: props.telemetry.isBreathing ? Math.max(0.25, props.telemetry.intensity / 100) : 0.12,
}))

async function invokeBreathAction(action: string, input: Record<string, unknown>) {
  if (!props.deviceId) return
  const res = await fetch(
    `/api/devices/${encodeURIComponent(props.deviceId)}/capabilities/breath/actions/${action}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }
  )
  const payload = await res.json().catch(() => ({}))
  if (!res.ok || payload?.error) {
    throw new Error(payload?.error?.message || payload?.message || t('monitor.controlFailed'))
  }
}

async function applySensitivity(val: number | number[]) {
  const nextVal = Array.isArray(val) ? val[0] : val
  sensitivityBusy.value = true
  try {
    await invokeBreathAction('setSensitivity', { value: nextVal })
    ElMessage.success(t('monitor.sensitivitySaved', { value: nextVal }))
  } catch (err: any) {
    ElMessage.error(err?.message || t('monitor.controlFailed'))
  } finally {
    sensitivityBusy.value = false
  }
}

async function applyActionEnabled(val: boolean | string | number) {
  const enabled = Boolean(val)
  actionEnBusy.value = true
  try {
    await invokeBreathAction('setActionEnabled', { enabled })
  } catch (err: any) {
    localActionEnabled.value = !enabled
    ElMessage.error(err?.message || t('monitor.controlFailed'))
  } finally {
    actionEnBusy.value = false
  }
}

async function triggerCalibrateNoise() {
  calibrateBusy.value = true
  try {
    await invokeBreathAction('calibrateNoise', {})
    ElMessage.success(t('monitor.calibrateStarted'))
  } catch (err: any) {
    ElMessage.error(err?.message || t('monitor.controlFailed'))
  } finally {
    calibrateBusy.value = false
  }
}
</script>

<style scoped>
.breath-dashboard {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(300px, 1fr);
  gap: 20px;
  margin-bottom: 20px;
}

.breath-hero,
.side-section {
  border: 1px solid var(--border-color, #e4e7ed);
  border-radius: 8px;
  padding: 16px;
  background-color: var(--bg-surface);
}

.breath-hero {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  transition: border-color 0.25s ease, box-shadow 0.25s ease;
}

.breath-hero.phase-exhale {
  border-color: #e6a23c;
  box-shadow: inset 0 0 28px rgba(230, 162, 60, 0.08);
}

.breath-hero.phase-inhale {
  border-color: #67c23a;
  box-shadow: inset 0 0 28px rgba(103, 194, 58, 0.08);
}

.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}

.section-heading h4 {
  margin: 0;
  font-size: 14px;
  color: var(--text-primary);
}

.breath-visual {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18px;
}

.breath-orb-wrap {
  position: relative;
  width: 148px;
  height: 148px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.breath-ring {
  position: absolute;
  inset: 14px;
  border-radius: 50%;
  background: rgba(144, 147, 153, 0.24);
  transition: transform 0.22s ease, opacity 0.22s ease, background-color 0.25s ease;
}

.breath-orb {
  position: relative;
  width: 112px;
  height: 112px;
  border-radius: 50%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #909399, #606266);
  color: #fff;
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.14);
  transition: transform 0.22s ease, background 0.25s ease;
}

.phase-exhale .breath-ring {
  background: rgba(230, 162, 60, 0.32);
}

.phase-exhale .breath-orb {
  background: linear-gradient(135deg, #f0b95b, #e6a23c);
}

.phase-inhale .breath-ring {
  background: rgba(103, 194, 58, 0.32);
}

.phase-inhale .breath-orb {
  background: linear-gradient(135deg, #85ce61, #529b2e);
}

.breath-phase-label {
  font-size: 16px;
  font-weight: 700;
  letter-spacing: 0.5px;
}

.breath-intensity-num {
  margin-top: 4px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  opacity: 0.92;
}

.intensity-meter {
  width: 100%;
}

.meter-head {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 6px;
  font-variant-numeric: tabular-nums;
}

.meter-track {
  height: 10px;
  border-radius: 999px;
  background: var(--bg-app, #f2f3f5);
  overflow: hidden;
}

.meter-fill {
  height: 100%;
  border-radius: 999px;
  background: #909399;
  transition: width 0.15s ease, background-color 0.25s ease;
}

.phase-exhale .meter-fill {
  background: linear-gradient(90deg, #f3d19e, #e6a23c);
}

.phase-inhale .meter-fill {
  background: linear-gradient(90deg, #b3e19d, #67c23a);
}

.breath-side {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin: 0;
}

.stats-grid div {
  min-width: 0;
}

.stats-grid dt {
  font-size: 11px;
  color: var(--text-muted);
}

.stats-grid dd {
  margin: 4px 0 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.control-row {
  margin-bottom: 12px;
}

.control-label {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-secondary);
  margin-bottom: 4px;
}

.control-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.action-switch {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

@media (max-width: 768px) {
  .breath-dashboard {
    grid-template-columns: minmax(0, 1fr);
  }

  .stats-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
