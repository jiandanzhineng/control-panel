export interface ParamSignature {
  key: string
  type: string
  default?: unknown
  min?: number
  max?: number
  enum?: unknown[]
  device?: string
  unit?: string
  step?: number
}

function compatibleValue(field: ParamSignature, value: unknown) {
  switch (field.type) {
    case 'number': return typeof value === 'number' && Number.isFinite(value) &&
      (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max)
    case 'boolean': return typeof value === 'boolean'
    case 'string': return typeof value === 'string'
    case 'enum': return !!field.enum?.includes(value)
    default: return false
  }
}

// 原版配置不改写；未知/变化的字段用当前版默认值，不直接套用旧设备参数。
export function compatibleParameters(fields: ParamSignature[] = [], saved?: Record<string, unknown>, oldSchema?: ParamSignature[], migrating = false) {
  const old = new Map(oldSchema?.map((field) => [field.key, field]))
  return Object.fromEntries(fields.flatMap((field) => {
    const prior = old.get(field.key)
    const unchanged = oldSchema ? !!prior && prior.type === field.type && prior.device === field.device &&
      prior.unit === field.unit && prior.step === field.step : !migrating || !field.device
    if (unchanged && saved && Object.hasOwn(saved, field.key) && compatibleValue(field, saved[field.key])) {
      return [[field.key, saved[field.key]]]
    }
    return Object.hasOwn(field, 'default') ? [[field.key, field.default]] : []
  }))
}
