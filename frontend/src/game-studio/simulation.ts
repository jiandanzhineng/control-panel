import type { Role } from './api'

export interface Model { type: string; name: string; capabilities: string[] }
export interface SimulatedDevice { model: Model; roles: Role[]; index: number }
export type Mapping = Record<string, string>

export function modelList(configs: Record<string, { name: string; capabilities?: unknown }>): Model[] {
  return Object.entries(configs).flatMap(([type, config]) => {
    if (!Array.isArray(config?.capabilities)) return []
    return [{ type, name: config.name, capabilities: config.capabilities.filter(c => typeof c === 'string') }]
  })
}

export function choices(models: Model[], role: Role) {
  return models.filter(m => m.capabilities.includes(role.capability))
}

export const preferenceKey = (role: Role) => `${role.id}:${role.capability}`
export const unitKey = (role: Role) => `${role.id}:unit`

export function defaultMapping(roles: Role[], models: Model[], saved: Mapping = {}): Mapping {
  const result: Mapping = {}
  const priority: Mapping = { strength: 'CUNZHI01', shock: 'CUNZHI01', buttonInput: 'QTZ' }
  // Keep explicit role choices. Fill in the rest with compatible models, preferring shared hardware.
  for (const role of roles) {
    const options = choices(models, role)
    const selected = [saved[preferenceKey(role)], role.model, priority[role.capability]]
      .find(type => type && options.some(m => m.type === type))
    if (selected) result[role.id] = selected
  }
  for (const role of roles) {
    if (result[role.id]) continue
    const options = choices(models, role)
    const assigned = Object.values(result)
    const analog = role.capability === 'tiptoePressure' &&
      (assigned.includes('CUNZHI01') || roles.some(r => r.capability === 'sphincterPressure'))
    const selected = (analog && options.find(m => m.type === 'CUNZHI01')) ||
      options.find(m => assigned.includes(m.type)) || options[0]
    if (selected) result[role.id] = selected.type
  }
  for (const role of roles) {
    const unit = saved[unitKey(role)]
    if (unit && /^[1-8]$/.test(unit) && saved[preferenceKey(role)] === result[role.id]) result[unitKey(role)] = unit
  }
  return result
}

export function groupDevices(roles: Role[], models: Model[], mapping: Mapping): SimulatedDevice[] {
  const devices: SimulatedDevice[] = []
  for (const role of roles) {
    const model = choices(models, role).find(m => m.type === mapping[role.id])
    if (!model) continue
    const same = roles.filter(r => mapping[r.id] === model.type)
    const ambiguous = new Set(same.map(r => r.capability)).size !== same.length
    // Never infer cross-player links. Ambiguous groups stay separate until explicitly paired.
    const unit = Number(mapping[unitKey(role)])
    let index = Number.isInteger(unit) && unit > 0 && unit <= same.length ? unit : ambiguous ? same.indexOf(role) + 1 : 1
    const existing = () => devices.find(d => d.model.type === model.type && d.index === index)
    if (existing()?.roles.some(r => r.capability === role.capability)) {
      index = 1
      while (existing()) index++
    }
    const device = existing()
    if (device) device.roles.push(role)
    else devices.push({ model, index, roles: [role] })
  }
  const output = (device: SimulatedDevice) => device.roles.some(r => ['strength', 'shock'].includes(r.capability))
  return devices.sort((a, b) => Number(output(b)) - Number(output(a)))
}

// The QTZ exposes a binary foot switch via the pressure capability, not an analog sensor.
export function inputValues(device: SimulatedDevice, role: Role, value: number): Record<string, number> {
  if (device.model.type !== 'QTZ' || !['buttonInput', 'tiptoePressure'].includes(role.capability))
    return { [role.id]: value }
  const updates: Record<string, number> = {}
  for (const r of device.roles) {
    if (r.capability === 'buttonInput') updates[r.id] = value ? 1 : 0
    if (r.capability === 'tiptoePressure') updates[r.id] = value ? 200 : 0
  }
  return updates
}
