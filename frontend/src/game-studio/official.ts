import type { Role, Version } from './api'

// Same tag the main process accepts in checkGame. Only this exact script may load the official bridge.
const BRIDGE_TAG = /<script\s+src\s*=\s*(["'])\/bridge-api\/device-api-bridge\.js\1\s*>\s*<\/script\s*>/gi

export const isOfficial = (game: Pick<Version, 'api'>) => game.api === 2
export const isOutput = (cap: string) => cap === 'strength' || cap === 'shock'
export const isRequired = (role: Role) => role.required !== false

// The preview has no bridge server. The host removes the tag and injects its own DeviceAPI instead.
export function stripBridge(html: string) {
  return html.replace(BRIDGE_TAG, '')
}

export function paramDefaults(game: Pick<Version, 'params'>) {
  return Object.fromEntries((game.params || []).map(p => [p.key, p.default]))
}

// Literal values only; "<" is escaped so nothing can close the injected script element.
const literal = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')
export type BridgeRoles = Record<string, { capability: string; physical: string }>
// One pass with a callback: no "$&"-style replacement patterns, and injected text is never scanned again.
export function bridgeScript(bridge: string, official: boolean, params: Record<string, unknown>, roles: BridgeRoles) {
  const slots: Record<string, unknown> = { OFFICIAL: official, PARAMS: params, ROLES: roles }
  return bridge.replace(/__STUDIO_(OFFICIAL|PARAMS|ROLES)__/g, (_, key: string) => literal(slots[key]))
}

// The official runtime reports the physical device; simulated roles get a stable virtual one.
export const virtualDevice = (role: string) => `virtual:${role}`

// A release this soon after the press also counts as a click, like the device's key_clicked message.
export const CLICK_MS = 600
export function buttonEvents(down: boolean, pressedAt: number | undefined, now: number) {
  if (down) return ['pushDown']
  return pressedAt !== undefined && now - pressedAt <= CLICK_MS ? ['pushUp', 'pressed'] : ['pushUp']
}

// Official shock stops by itself this long after the last start.
export const SHOCK_MS = 10000

// Highest raw value a v2 output accepts: strength.set value 0~255, shock.start voltage 0~100.
export const outputMax = (cap: string) => cap === 'shock' ? 100 : 255

// Percent of full scale, used for bars and for the hardware limit.
export function outputPercent(cap: string, value: number, official = false) {
  return official ? Math.round(value * 100 / outputMax(cap)) : value
}

// The player's limit is a percent of full scale for both outputs.
export function limitOutput(cap: string, value: number, limit: number, official: boolean) {
  return official ? Math.min(value, Math.round(outputMax(cap) * limit / 100)) : Math.min(value, limit)
}

export function formatOutput(cap: string, value: number, official = false, voltage = 'V') {
  if (official && cap === 'shock') return `${value} ${voltage}`
  return `${outputPercent(cap, value, official)}%`
}

export interface OutputRequest { request: number; id: string; capability: string; value: number; action?: string; seconds?: number }

// Validate a frame message again on the host. v2 requests carry no duration: they hold until stop.
export function validRequest(data: OutputRequest, roles: Role[], official: boolean) {
  const { id, request, value, capability, seconds, action } = data
  if (!Number.isSafeInteger(request) || !Number.isInteger(value) || value < 0 || !isOutput(capability) ||
      !roles.some(d => d.id === id && d.capability === capability)) return false
  if (official) return value <= outputMax(capability) && seconds === undefined &&
    (action === 'stop' ? value === 0 : action === (capability === 'shock' ? 'start' : 'set'))
  return value <= 100 && Number.isInteger(seconds) && seconds! >= 1 && seconds! <= (capability === 'shock' ? 10 : 60)
}
