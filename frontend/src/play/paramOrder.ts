// 参数先后约束（如「中间压必须低于临界压」）按清单判断，不按游戏 ID 写死。
// 清单参数可声明 lessThan: '<另一个参数键>'；旧清单没有声明时，
// 同时带 midPressure 与 criticalPressure 的游戏沿用「中间压低于临界压」。
export interface OrderedParamSpec {
  key?: string
  lessThan?: string
}

export function paramOrderPairs(specs: OrderedParamSpec[] = []): Array<[string, string]> {
  const pairs = specs
    .filter((spec) => typeof spec?.key === 'string' && typeof spec?.lessThan === 'string')
    .map((spec) => [spec.key as string, spec.lessThan as string] as [string, string])
  const keys = new Set(specs.map((spec) => spec?.key))
  if (!pairs.length && keys.has('midPressure') && keys.has('criticalPressure')) pairs.push(['midPressure', 'criticalPressure'])
  return pairs
}

export function paramOrderViolated(specs: OrderedParamSpec[] = [], values: Record<string, unknown> = {}): boolean {
  return paramOrderPairs(specs).some(([low, high]) => Number(values[low]) >= Number(values[high]))
}
