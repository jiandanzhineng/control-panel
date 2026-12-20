export type Hx01BreathStateCode = 0 | 1 | 2
export type Hx01BreathPhase = 'none' | 'exhale' | 'inhale'

export interface Hx01Telemetry {
  stateCode: Hx01BreathStateCode
  phase: Hx01BreathPhase
  isBreathing: boolean
  intensity: number
  sensitivity: number | null
  actionEnabled: boolean | null
  buttonPressed: boolean
  battery: number | null
  reportDelayMs: number | null
}

export interface BreathEventPoint {
  timestamp: number
  phase: Hx01BreathPhase
}

export interface BreathTotals {
  exhaleCount: number
  inhaleCount: number
}

export interface BreathStats {
  breathCount: number
  bpm: number | null
  exhaleCount: number
  inhaleCount: number
}

export const BREATH_BPM_WINDOW_MS = 60_000
export const BREATH_BPM_STALE_MS = 15_000

function toFiniteNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function decodeBreathState(value: unknown): { stateCode: Hx01BreathStateCode; phase: Hx01BreathPhase } {
  const num = toFiniteNumber(value)
  if (num === 1) return { stateCode: 1, phase: 'exhale' }
  if (num === 2) return { stateCode: 2, phase: 'inhale' }
  return { stateCode: 0, phase: 'none' }
}

export function decodeHx01Telemetry(data: Record<string, unknown> = {}): Hx01Telemetry {
  const { stateCode, phase } = decodeBreathState(data.breath_state)
  const rawIntensity = toFiniteNumber(data.breath_intensity)
  const rawSensitivity = toFiniteNumber(data.sensitivity)
  const rawActionEn = toFiniteNumber(data.breath_action_en)
  const rawBattery = toFiniteNumber(data.battery)
  const rawReportDelay = toFiniteNumber(data.report_delay_ms)
  const rawButton = toFiniteNumber(data.button0)

  return {
    stateCode,
    phase,
    isBreathing: stateCode === 1 || stateCode === 2,
    intensity: rawIntensity === null ? 0 : Math.round(clamp(rawIntensity, 0, 100)),
    sensitivity: rawSensitivity === null ? null : Math.round(clamp(rawSensitivity, 0, 100)),
    actionEnabled: rawActionEn === null ? null : rawActionEn !== 0,
    buttonPressed: rawButton === 1,
    battery: rawBattery === null ? null : Math.round(clamp(rawBattery, 0, 100)),
    reportDelayMs: rawReportDelay === null ? null : Math.round(Math.max(0, rawReportDelay)),
  }
}

/**
 * 根据状态跳变序列计算呼吸次数与呼吸频率（次/分）。
 * 支持传入独立的累计计数（totals），避免窗口裁剪后丢失历史累计次数；
 * 若超过 staleMs 未检测到新的呼吸事件，则 bpm 归空。
 */
export function computeBreathStats(
  events: BreathEventPoint[],
  nowMs = Date.now(),
  windowMs = BREATH_BPM_WINDOW_MS,
  totals?: BreathTotals,
  staleMs = BREATH_BPM_STALE_MS,
): BreathStats {
  let windowExhaleCount = 0
  let windowInhaleCount = 0
  const exhaleTimes: number[] = []
  const inhaleTimes: number[] = []

  let prevPhase: Hx01BreathPhase | null = null
  for (const evt of events) {
    if (evt.phase === prevPhase) continue
    if (evt.phase === 'exhale') {
      windowExhaleCount += 1
      exhaleTimes.push(evt.timestamp)
    } else if (evt.phase === 'inhale') {
      windowInhaleCount += 1
      inhaleTimes.push(evt.timestamp)
    }
    prevPhase = evt.phase
  }

  const exhaleCount = totals ? totals.exhaleCount : windowExhaleCount
  const inhaleCount = totals ? totals.inhaleCount : windowInhaleCount
  const breathCount = Math.max(exhaleCount, inhaleCount)

  const cutoff = nowMs - windowMs
  const recentExhales = exhaleTimes.filter((t) => t >= cutoff)
  const recentInhales = inhaleTimes.filter((t) => t >= cutoff)
  const series = recentExhales.length >= 2 ? recentExhales : recentInhales

  let bpm: number | null = null
  const first = series[0]
  const last = series[series.length - 1]
  if (series.length >= 2 && first !== undefined && last !== undefined) {
    const spanMs = last - first
    if (spanMs >= 1000 && nowMs - last <= staleMs) {
      const avgCycleMs = spanMs / (series.length - 1)
      bpm = Math.round((60_000 / avgCycleMs) * 10) / 10
    }
  }

  return {
    breathCount,
    bpm,
    exhaleCount,
    inhaleCount,
  }
}
