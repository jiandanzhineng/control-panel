// 配置页参数「试一下」的页面级共享运行态：物理设备互斥/冷却、按设备串行队列、live 订阅挂起。
import { reactive, ref } from 'vue'
import {
  createSerialRunner,
  deviceTestBlockReason,
  type DeviceTestActivity,
  type DeviceTestBlock,
  type DeviceTestLockState,
} from './paramTest'

export const deviceTestLocks = reactive<Record<string, DeviceTestLockState>>({})
export const deviceTestNow = ref(Date.now())
export const testSerialRunner = createSerialRunner()
let cooldownTicker: ReturnType<typeof setInterval> | null = null
let ownerSeq = 0

function ensureCooldownTicker() {
  if (cooldownTicker) return
  cooldownTicker = setInterval(() => {
    const now = Date.now()
    deviceTestNow.value = now
    const active = Object.values(deviceTestLocks).some((lock) => lock && (lock.cooldownUntil || 0) > now)
    if (!active && cooldownTicker) {
      clearInterval(cooldownTicker)
      cooldownTicker = null
    }
  }, 100)
}

export function deviceTestBlock(deviceIds: string[]): DeviceTestBlock {
  return deviceTestBlockReason(deviceIds, deviceTestLocks, deviceTestNow.value)
}

export function acquireDeviceTest(
  deviceIds: string[],
  kind: DeviceTestActivity,
): { ok: true; owner: number } | { ok: false; block: NonNullable<DeviceTestBlock> } {
  const block = deviceTestBlock(deviceIds)
  if (block) return { ok: false, block }
  const owner = ++ownerSeq
  for (const id of deviceIds) {
    const existing = deviceTestLocks[id]
    deviceTestLocks[id] = {
      busy: kind,
      owner,
      cooldownUntil: existing?.cooldownUntil || 0,
    }
  }
  return { ok: true, owner }
}

export function releaseDeviceTest(deviceIds: string[], owner: number, cooldownMs = 0) {
  const until = cooldownMs > 0 ? Date.now() + cooldownMs : 0
  for (const id of deviceIds) {
    const lock = deviceTestLocks[id]
    if (!lock || lock.owner !== owner) continue
    lock.busy = null
    lock.owner = null
    if (until > 0) lock.cooldownUntil = Math.max(lock.cooldownUntil || 0, until)
  }
  if (until > 0) {
    deviceTestNow.value = Date.now()
    ensureCooldownTicker()
  }
}

type LiveStreamEntry = { close: () => void }
const liveStreams = new Set<LiveStreamEntry>()
export const liveStreamsSuspended = ref(false)

export function registerLiveStream(close: () => void): () => void {
  const entry = { close }
  liveStreams.add(entry)
  return () => { liveStreams.delete(entry) }
}

// 开局前先关掉所有 live SSE 并等后端收到断开（否则清理会把 report_delay 写回 5000ms）。
export async function suspendLiveStreams(): Promise<void> {
  if (liveStreamsSuspended.value) return
  liveStreamsSuspended.value = true
  const had = liveStreams.size > 0
  for (const entry of [...liveStreams]) {
    try { entry.close() } catch (_) {}
  }
  if (had) await new Promise((resolve) => setTimeout(resolve, 120))
}

export function resumeLiveStreams(): void {
  if (liveStreamsSuspended.value) liveStreamsSuspended.value = false
}
