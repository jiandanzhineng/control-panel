// 配置页参数「试一下」与实时读数（规格 docs/plans/param-test.md）的纯逻辑。
// 不依赖 Vue / DOM，便于 node --experimental-strip-types --test 直接覆盖。

export interface ParamTestHold { kind: 'hold'; device: string }
export interface ParamTestPulse { kind: 'pulse'; device: string; durationKey: string; durationUnit: 's' | 'ms'; unsafeKey?: string }
export interface ParamTestLive { kind: 'live'; device: string; value: string; unit: string; fill: boolean; compare: boolean; scale: number }
export type ParamTestSpec = ParamTestHold | ParamTestPulse | ParamTestLive

export interface ParamTestDevice {
  id: string
  type?: string
  connected?: boolean
  data?: Record<string, any>
  connections?: Array<{ type?: string; connected?: boolean }>
  controlConnection?: string | null
  connectionType?: string | null
}

export const HOLD_MAX_MS = 3000
export const PULSE_COOLDOWN_MS = 1000
export const PULSE_MAX_MS = 2000
export const PULSE_UNSAFE_VOLTAGE = 30
export const PROTECTED_MAX_VOLTAGE = 36
const PROTECTED_OUTPUT_TYPES = ['DIANJI', 'CUNZHI01']

const LIVE_VALUE_ATTRS: Record<string, { attr: string; unit: string }> = {
  sphincterPressure: { attr: 'pressure', unit: 'kPa' },
  tiptoePressure: { attr: 'pressure1', unit: 'kPa' },
  heartRate: { attr: 'heart_rate', unit: 'bpm' },
  weight: { attr: 'weight', unit: 'g' },
  distance: { attr: 'distance', unit: 'mm' },
}

export function liveValueAttr(value: unknown): { attr: string; unit: string } | null {
  if (typeof value !== 'string') return null
  return Object.prototype.hasOwnProperty.call(LIVE_VALUE_ATTRS, value) ? LIVE_VALUE_ATTRS[value] : null
}

// 解析 manifest 参数上的 test 字段；格式不合法或 live 值名映射不到设备属性时返回 null（不显示）。
export function parseParamTest(raw: unknown): ParamTestSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const device = typeof r.device === 'string' ? r.device.trim() : ''
  if (!device) return null
  if (r.kind === 'hold') return { kind: 'hold', device }
  if (r.kind === 'pulse') {
    const durationKey = typeof r.durationKey === 'string' ? r.durationKey.trim() : ''
    const durationUnit = r.durationUnit === 's' || r.durationUnit === 'ms' ? r.durationUnit : null
    if (!durationKey || !durationUnit) return null
    const unsafeKey = typeof r.unsafeKey === 'string' && r.unsafeKey.trim() ? r.unsafeKey.trim() : undefined
    return { kind: 'pulse', device, durationKey, durationUnit, ...(unsafeKey ? { unsafeKey } : {}) }
  }
  if (r.kind === 'live') {
    const attr = liveValueAttr(r.value)
    if (!attr) return null
    const unit = typeof r.unit === 'string' && r.unit.trim() ? r.unit.trim() : attr.unit
    const rawScale = Number(r.scale)
    const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1
    return { kind: 'live', device, value: String(r.value), unit, fill: r.fill === true, compare: r.compare === true, scale }
  }
  return null
}

// 以设备当前实际控制连接为准：同一 ID 同时有本地和远程连接时，控制连接是 remote 就按远程处理。
export function isRemoteDevice(device: ParamTestDevice | null | undefined): boolean {
  if (!device) return false
  const control = device.controlConnection || device.connectionType
  if (typeof control === 'string' && control) return control === 'remote'
  const connections = Array.isArray(device.connections) ? device.connections : []
  if (connections.length > 0) return connections.every((c) => c?.type === 'remote')
  return false
}

export interface TestDeviceResolution {
  mappedIds: string[]
  // 角色映射到了设备，但映射到的全是远程设备：整块控件都不显示。
  remoteOnly: boolean
  // 映射到且已连接的本地设备（hold/pulse 的下发目标，live 取第一台）。
  targets: ParamTestDevice[]
}

export function resolveTestDevices(
  roleId: string,
  mapping: Record<string, string[]> | null | undefined,
  devices: ParamTestDevice[] | null | undefined,
): TestDeviceResolution {
  const rawIds = roleId && mapping ? mapping[roleId] : undefined
  const mappedIds = Array.isArray(rawIds) ? rawIds.filter((id): id is string => typeof id === 'string' && !!id) : []
  const byId = new Map((devices || []).filter(Boolean).map((d) => [d.id, d]))
  const mappedDevices = mappedIds.map((id) => byId.get(id)).filter((d): d is ParamTestDevice => !!d)
  const local = mappedDevices.filter((d) => !isRemoteDevice(d))
  const targets = local.filter((d) => d.connected === true)
  return { mappedIds, remoteOnly: mappedDevices.length > 0 && local.length === 0, targets }
}

export type TestUnavailableReason = 'running' | 'no-device'
export interface TestAvailability {
  visible: boolean
  available: boolean
  reason: TestUnavailableReason | null
  targets: ParamTestDevice[]
  resolution: TestDeviceResolution
}

export function testAvailability(input: {
  spec: ParamTestSpec | null | undefined
  mapping?: Record<string, string[]> | null
  devices?: ParamTestDevice[] | null
  running?: boolean
  remoteMode?: boolean
}): TestAvailability {
  const spec = input.spec || null
  const resolution = spec
    ? resolveTestDevices(spec.device, input.mapping, input.devices)
    : { mappedIds: [], remoteOnly: false, targets: [] }
  if (!spec || input.remoteMode || resolution.remoteOnly) {
    return { visible: false, available: false, reason: null, targets: [], resolution }
  }
  if (input.running) return { visible: true, available: false, reason: 'running', targets: resolution.targets, resolution }
  if (resolution.targets.length === 0) return { visible: true, available: false, reason: 'no-device', targets: [], resolution }
  return { visible: true, available: true, reason: null, targets: resolution.targets, resolution }
}

function finiteNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null
  if (typeof raw === 'object') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

// 参数输入值必须是非空有限数字，且落在 manifest 声明的 min..max 内。
export function isParamValueInRange(raw: unknown, param?: { min?: unknown; max?: unknown } | null): boolean {
  const n = finiteNumber(raw)
  if (n === null) return false
  const min = finiteNumber(param?.min)
  const max = finiteNumber(param?.max)
  if (min !== null && n < min) return false
  if (max !== null && n > max) return false
  return true
}

// pulse 的时长参数：必须合法且在时长参数自身的 min..max 内，换算后 >0。
export function pulseDurationValid(
  values: Record<string, unknown> | null | undefined,
  spec: ParamTestPulse | null | undefined,
  paramDefs?: Array<Record<string, any>> | null,
): boolean {
  if (!spec || spec.kind !== 'pulse') return false
  const raw = values?.[spec.durationKey]
  const def = Array.isArray(paramDefs) ? paramDefs.find((p) => p && p.key === spec.durationKey) : null
  if (!isParamValueInRange(raw, def)) return false
  return pulseDurationMs(raw, spec.durationUnit) > 0
}

// hold：按住时下发的强度值（strength.set 0~255）。
export function holdStrengthValue(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 0
  return Math.min(255, Math.max(0, Math.round(n)))
}

// pulse：时长参数换算成毫秒并限制在 2 秒内；非法或非正数返回 0。
export function pulseDurationMs(raw: unknown, unit: 's' | 'ms'): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  const ms = unit === 's' ? n * 1000 : n
  return Math.max(0, Math.min(PULSE_MAX_MS, Math.round(ms)))
}

// 冷却从一次放电结束（发出 stop）后开始计算，剩余毫秒数。
export function pulseCooldownRemaining(
  lastFinishedAt: number | null | undefined,
  now: number,
  cooldownMs = PULSE_COOLDOWN_MS,
): number {
  if (!lastFinishedAt || !Number.isFinite(lastFinishedAt)) return 0
  const remain = lastFinishedAt + cooldownMs - now
  return remain > 0 ? Math.ceil(remain) : 0
}

export type PulseSafetyResult = { kind: 'ok' } | { kind: 'blocked'; reason: 'unsafe-disabled' } | { kind: 'confirm' }

// 超过 30V：unsafeKey 存在且当前值为 false 时拦截，否则需要本页面首次确认。
export function pulseSafetyCheck(input: {
  voltage: number
  unsafeKey?: string | null
  values?: Record<string, unknown> | null
}): PulseSafetyResult {
  const voltage = Number(input.voltage)
  if (!Number.isFinite(voltage) || voltage <= PULSE_UNSAFE_VOLTAGE) return { kind: 'ok' }
  const key = typeof input.unsafeKey === 'string' ? input.unsafeKey : ''
  if (key && input.values && input.values[key] === false) return { kind: 'blocked', reason: 'unsafe-disabled' }
  return { kind: 'confirm' }
}

// 与 PC 自由控制台 / 手机 safe==1 同一判据：DIANJI/CUNZHI01 上报 safe==1 即处于保护档。
export function isProtectedOutputDevice(device: ParamTestDevice | null | undefined): boolean {
  if (!device) return false
  if (!PROTECTED_OUTPUT_TYPES.includes(String(device.type || ''))) return false
  return Number(device.data?.safe) === 1
}

// 保护档下按现有规则限幅（最高 36V），不绕过；普通设备先按参数 max 夹取，再夹到 0~100。
export function pulseVoltageForDevice(
  voltage: number,
  device: ParamTestDevice | null | undefined,
  maxVoltage?: unknown,
): number {
  const n = Number(voltage)
  if (!Number.isFinite(n) || n <= 0) return 0
  const paramMax = finiteNumber(maxVoltage)
  let capped = paramMax !== null ? Math.min(n, paramMax) : n
  if (isProtectedOutputDevice(device)) capped = Math.min(capped, PROTECTED_MAX_VOLTAGE)
  return Math.max(0, Math.min(100, capped))
}

// 从 monitor-stream 的 history/update 报文（{deviceId, data} 或直接 data）取实时读数。
export function extractLiveReading(payload: unknown, valueName: string): number | null {
  const attr = liveValueAttr(valueName)
  if (!attr || !payload || typeof payload !== 'object') return null
  const obj = payload as Record<string, any>
  const data = obj.data && typeof obj.data === 'object' ? obj.data : obj
  const raw = data[attr.attr]
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

// 可选 scale：显示值 = 原始读数 × scale（如 QTZ distance 原始 mm，scale 0.1 显示 cm）。
export function scaleLiveReading(raw: number | null | undefined, scale: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) return null
  const factor = Number(scale)
  if (!Number.isFinite(factor) || factor <= 0) return Number(raw)
  return Number(raw) * factor
}

// 显示用数字：kPa 保留一位小数，其余整数原样、非整数保留一位小数；无读数显示 --。
export function formatLiveNumber(value: number | null | undefined, unit?: string): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--'
  const n = Number(value)
  if (String(unit || '').toLowerCase() === 'kpa') return n.toFixed(1)
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10)
}

// compare=true 且当前读数 ≥ 输入值时高亮。
export function liveCompareExceeded(current: number | null | undefined, input: unknown): boolean {
  if (current === null || current === undefined || !Number.isFinite(Number(current))) return false
  if (input === null || input === undefined || input === '') return false
  const target = Number(input)
  if (!Number.isFinite(target)) return false
  return Number(current) >= target
}

function stepDecimals(step: number): number {
  for (let d = 0; d < 6; d++) {
    const scaled = step * 10 ** d
    if (Math.abs(Math.round(scaled) - scaled) < 1e-9) return d
  }
  return 6
}

export interface LiveFillParam { min?: unknown; max?: unknown; step?: unknown }

// 「用当前值」：按参数 min/max/step 规整后填入。
export function normalizeLiveFillValue(current: unknown, param?: LiveFillParam | null): number | null {
  if (current === null || current === undefined || current === '' || !Number.isFinite(Number(current))) return null
  const num = (v: unknown) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null)
  const min = param ? num(param.min) : null
  const max = param ? num(param.max) : null
  let value = Number(current)
  if (min !== null) value = Math.max(min, value)
  if (max !== null) value = Math.min(max, value)
  const step = param ? num(param.step) : null
  if (step !== null && step > 0) {
    const base = min !== null ? min : 0
    value = base + Math.round((value - base) / step) * step
    value = Number(value.toFixed(Math.min(10, stepDecimals(step))))
    if (min !== null) value = Math.max(min, value)
    if (max !== null) value = Math.min(max, value)
  }
  return value
}

// 共享冷却：按绝对结束时间计算剩余毫秒数。
export function cooldownRemaining(cooldownUntil: number | null | undefined, now: number): number {
  if (!Number.isFinite(cooldownUntil) || !Number.isFinite(now)) return 0
  const remain = Number(cooldownUntil) - now
  return remain > 0 ? remain : 0
}

export type SerialRunner = <T>(key: string, task: () => Promise<T> | T) => Promise<T>

// 按 key（物理设备 id）串行执行异步请求：后入队的 stop 一定等前面的 set/start 完成后才发出。
export function createSerialRunner(): SerialRunner {
  const tails = new Map<string, Promise<unknown>>()
  return <T>(key: string, task: () => Promise<T> | T): Promise<T> => {
    const previous = tails.get(key) || Promise.resolve()
    const run = previous.catch(() => undefined).then(() => task())
    const tail = run.then(() => undefined, () => undefined)
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return run
  }
}

export type DeviceTestActivity = 'hold' | 'pulse'
export interface DeviceTestLockState {
  busy?: DeviceTestActivity | null
  owner?: number | null
  cooldownUntil?: number
}
export type DeviceTestBlock = { reason: 'busy' | 'cooldown'; deviceId: string } | null

// 页面级按物理设备互斥：任一目标设备正在 hold/pulse 优先报 busy，其次报冷却。
export function deviceTestBlockReason(
  deviceIds: string[],
  locks: Record<string, DeviceTestLockState | undefined> | null | undefined,
  now: number,
): DeviceTestBlock {
  if (!Array.isArray(deviceIds) || !locks) return null
  let cooldown: DeviceTestBlock = null
  for (const id of deviceIds) {
    const lock = locks[id]
    if (!lock) continue
    if (lock.busy) return { reason: 'busy', deviceId: id }
    if (cooldownRemaining(lock.cooldownUntil, now) > 0) {
      cooldown = cooldown || { reason: 'cooldown', deviceId: id }
    }
  }
  return cooldown
}
