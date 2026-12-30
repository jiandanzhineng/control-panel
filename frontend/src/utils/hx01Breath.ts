export type Hx01BreathStateCode = 0 | 1
export type Hx01RawBreathStateCode = 0 | 1 | 2
export type Hx01BreathPhase = 'none' | 'breathing'

export interface Hx01Telemetry {
  stateCode: Hx01BreathStateCode
  rawStateCode: Hx01RawBreathStateCode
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
  rawStateCode?: Hx01RawBreathStateCode
}

export interface BreathTotals {
  detectedCount: number
}

export interface BreathStats {
  detectedCount: number
  recentCount: number
  avgIntervalSec: number | null
}

export const BREATH_WINDOW_MS = 60_000
export const BREATH_INTERVAL_STALE_MS = 15_000

function toFiniteNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function decodeRawBreathState(value: unknown): Hx01RawBreathStateCode {
  const num = toFiniteNumber(value)
  if (num === 1) return 1
  if (num === 2) return 2
  return 0
}

/**
 * 将固件上报的 breath_state 统一解码为二态：
 * 0 -> none（静默）；1 及老固件可能发来的 2 -> breathing（呼吸中）。
 */
export function decodeBreathState(value: unknown): { stateCode: Hx01BreathStateCode; phase: Hx01BreathPhase } {
  const raw = decodeRawBreathState(value)
  if (raw === 1 || raw === 2) return { stateCode: 1, phase: 'breathing' }
  return { stateCode: 0, phase: 'none' }
}

export function decodeHx01Telemetry(data: Record<string, unknown> = {}): Hx01Telemetry {
  const rawStateCode = decodeRawBreathState(data.breath_state)
  const { stateCode, phase } = decodeBreathState(rawStateCode)
  const rawIntensity = toFiniteNumber(data.breath_intensity)
  const rawSensitivity = toFiniteNumber(data.sensitivity)
  const rawActionEn = toFiniteNumber(data.breath_action_en)
  const rawBattery = toFiniteNumber(data.battery)
  const rawReportDelay = toFiniteNumber(data.report_delay_ms)
  const rawButton = toFiniteNumber(data.button0)

  return {
    stateCode,
    rawStateCode,
    phase,
    isBreathing: phase === 'breathing',
    intensity: rawIntensity === null ? 0 : Math.round(clamp(rawIntensity, 0, 100)),
    sensitivity: rawSensitivity === null ? null : Math.round(clamp(rawSensitivity, 0, 100)),
    actionEnabled: rawActionEn === null ? null : rawActionEn !== 0,
    buttonPressed: rawButton === 1,
    battery: rawBattery === null ? null : Math.round(clamp(rawBattery, 0, 100)),
    reportDelayMs: rawReportDelay === null ? null : Math.round(Math.max(0, rawReportDelay)),
  }
}

/**
 * 根据二态跳变序列统计呼吸检测次数与触发间隔。
 * 二态模式下不区分吸气/呼气，单次完整呼吸可能触发 1~2 次进入呼吸态，
 * 因此仅统计客观的检测次数（累计 / 近窗口）与平均触发间隔，避免 BPM 翻倍误报。
 */
export function computeBreathStats(
  events: BreathEventPoint[],
  nowMs = Date.now(),
  windowMs = BREATH_WINDOW_MS,
  totals?: BreathTotals,
  staleMs = BREATH_INTERVAL_STALE_MS,
): BreathStats {
  const triggerTimes: number[] = []

  let prevKey: Hx01RawBreathStateCode | null = null
  for (const evt of events) {
    const key: Hx01RawBreathStateCode = evt.rawStateCode ?? (evt.phase === 'breathing' ? 1 : 0)
    if (key === prevKey) continue
    if (evt.phase === 'breathing') {
      triggerTimes.push(evt.timestamp)
    }
    prevKey = key
  }

  const cutoff = nowMs - windowMs
  const recentTriggers = triggerTimes.filter((t) => t >= cutoff && t <= nowMs)
  const detectedCount = totals ? totals.detectedCount : triggerTimes.length
  const recentCount = recentTriggers.length

  let avgIntervalSec: number | null = null
  const first = recentTriggers[0]
  const last = recentTriggers[recentTriggers.length - 1]
  if (recentTriggers.length >= 2 && first !== undefined && last !== undefined) {
    const spanMs = last - first
    if (spanMs > 0 && nowMs - last <= staleMs) {
      const avgMs = spanMs / (recentTriggers.length - 1)
      avgIntervalSec = Math.round((avgMs / 1000) * 10) / 10
    }
  }

  return {
    detectedCount,
    recentCount,
    avgIntervalSec,
  }
}
