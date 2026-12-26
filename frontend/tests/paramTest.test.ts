import assert from 'node:assert/strict'
import test from 'node:test'

import {
  cooldownRemaining,
  createSerialRunner,
  deviceTestBlockReason,
  extractLiveReading,
  formatLiveNumber,
  holdStrengthValue,
  isParamValueInRange,
  isProtectedOutputDevice,
  isRemoteDevice,
  liveCompareExceeded,
  liveValueAttr,
  normalizeLiveFillValue,
  parseParamTest,
  pulseCooldownRemaining,
  pulseDurationMs,
  pulseDurationValid,
  pulseSafetyCheck,
  pulseVoltageForDevice,
  scaleLiveReading,
  testAvailability,
} from '../src/play/paramTest.ts'

test('parseParamTest accepts hold/pulse/live and rejects malformed specs', () => {
  assert.deepEqual(parseParamTest({ kind: 'hold', device: 'motor' }), { kind: 'hold', device: 'motor' })
  assert.deepEqual(parseParamTest({ kind: 'pulse', device: 'shock', durationKey: 'shockDuration', durationUnit: 's', unsafeKey: 'allowHigh' }),
    { kind: 'pulse', device: 'shock', durationKey: 'shockDuration', durationUnit: 's', unsafeKey: 'allowHigh' })
  assert.deepEqual(parseParamTest({ kind: 'pulse', device: 'shock', durationKey: 'ms', durationUnit: 'ms' }),
    { kind: 'pulse', device: 'shock', durationKey: 'ms', durationUnit: 'ms' })
  assert.deepEqual(parseParamTest({ kind: 'live', device: 'sensor', value: 'sphincterPressure', unit: 'kPa', fill: true, compare: true }),
    { kind: 'live', device: 'sensor', value: 'sphincterPressure', unit: 'kPa', fill: true, compare: true, scale: 1 })
  // unit 缺省时用映射表里的单位；fill/compare 缺省为 false；scale 缺省为 1
  assert.deepEqual(parseParamTest({ kind: 'live', device: 'sensor', value: 'heartRate' }),
    { kind: 'live', device: 'sensor', value: 'heartRate', unit: 'bpm', fill: false, compare: false, scale: 1 })
  assert.deepEqual(parseParamTest({ kind: 'live', device: 'qtz', value: 'distance', unit: 'cm', scale: 0.1 }),
    { kind: 'live', device: 'qtz', value: 'distance', unit: 'cm', fill: false, compare: false, scale: 0.1 })
  assert.equal((parseParamTest({ kind: 'live', device: 'qtz', value: 'distance', scale: 0 }) as any).scale, 1)
  assert.equal((parseParamTest({ kind: 'live', device: 'qtz', value: 'distance', scale: -2 }) as any).scale, 1)
  assert.equal(parseParamTest({ kind: 'live', device: 'sensor', value: 'unknownValue' }), null)
  assert.equal(parseParamTest({ kind: 'pulse', device: 'shock', durationKey: 'd', durationUnit: 'min' }), null)
  assert.equal(parseParamTest({ kind: 'pulse', device: 'shock', durationUnit: 's' }), null)
  assert.equal(parseParamTest({ kind: 'hold' }), null)
  assert.equal(parseParamTest({ kind: 'other', device: 'x' }), null)
  assert.equal(parseParamTest(null), null)
})

const holdSpec = { kind: 'hold' as const, device: 'motor' }
const devices = [
  { id: 'td-1', type: 'TD01', connected: true, connections: [{ type: 'ble' }] },
  { id: 'td-2', type: 'TD01', connected: false, connections: [{ type: 'ble' }] },
  { id: 'remote-1', type: 'TD01', connected: true, connections: [{ type: 'remote' }] },
]

test('isRemoteDevice treats remote-only links as remote and keeps local links', () => {
  assert.equal(isRemoteDevice(devices[0]), false)
  assert.equal(isRemoteDevice(devices[2]), true)
  assert.equal(isRemoteDevice({ id: 'mixed', connections: [{ type: 'remote' }, { type: 'mqtt' }] }), false)
  // 实际控制连接决定归属：同时有本地和远程连接时以 controlConnection 为准
  assert.equal(isRemoteDevice({
    id: 'mixed-remote',
    connections: [{ type: 'remote' }, { type: 'mqtt' }],
    controlConnection: 'remote',
  }), true)
  assert.equal(isRemoteDevice({
    id: 'mixed-local',
    connections: [{ type: 'remote' }, { type: 'mqtt' }],
    controlConnection: 'mqtt',
  }), false)
  assert.equal(isRemoteDevice({ id: 'legacy', connectionType: 'remote' }), true)
  assert.equal(isRemoteDevice(null), false)
})

test('testAvailability requires a mapped connected local device', () => {
  const unmapped = testAvailability({ spec: holdSpec, mapping: {}, devices })
  assert.equal(unmapped.visible, true)
  assert.equal(unmapped.available, false)
  assert.equal(unmapped.reason, 'no-device')

  const connected = testAvailability({ spec: holdSpec, mapping: { motor: ['td-1'] }, devices })
  assert.equal(connected.available, true)
  assert.deepEqual(connected.targets.map((d) => d.id), ['td-1'])

  const offline = testAvailability({ spec: holdSpec, mapping: { motor: ['td-2'] }, devices })
  assert.equal(offline.available, false)
  assert.equal(offline.reason, 'no-device')

  const remote = testAvailability({ spec: holdSpec, mapping: { motor: ['remote-1'] }, devices })
  assert.equal(remote.visible, false)
  assert.equal(remote.available, false)

  const mixed = testAvailability({ spec: holdSpec, mapping: { motor: ['remote-1', 'td-1'] }, devices })
  assert.equal(mixed.available, true)
  assert.deepEqual(mixed.targets.map((d) => d.id), ['td-1'])
})

test('testAvailability hides controls in remote mode and disables while a game runs', () => {
  const mapping = { motor: ['td-1'] }
  const remoteMode = testAvailability({ spec: holdSpec, mapping, devices, remoteMode: true })
  assert.equal(remoteMode.visible, false)
  const running = testAvailability({ spec: holdSpec, mapping, devices, running: true })
  assert.equal(running.visible, true)
  assert.equal(running.available, false)
  assert.equal(running.reason, 'running')
  assert.equal(testAvailability({ spec: null, mapping, devices }).visible, false)
})

test('holdStrengthValue clamps strength.set value to 0~255', () => {
  assert.equal(holdStrengthValue(120), 120)
  assert.equal(holdStrengthValue('300'), 255)
  assert.equal(holdStrengthValue(-5), 0)
  assert.equal(holdStrengthValue(12.6), 13)
  assert.equal(holdStrengthValue('abc'), 0)
})

test('pulseDurationMs converts s/ms and caps at 2 seconds', () => {
  assert.equal(pulseDurationMs(0.8, 's'), 800)
  assert.equal(pulseDurationMs(500, 'ms'), 500)
  assert.equal(pulseDurationMs(5, 's'), 2000)
  assert.equal(pulseDurationMs(5000, 'ms'), 2000)
  assert.equal(pulseDurationMs(0, 's'), 0)
  assert.equal(pulseDurationMs(-1, 'ms'), 0)
  assert.equal(pulseDurationMs('abc', 's'), 0)
})

test('pulseCooldownRemaining keeps the button disabled for 1s after a pulse', () => {
  assert.equal(pulseCooldownRemaining(1000, 1500), 500)
  assert.equal(pulseCooldownRemaining(1000, 2000), 0)
  assert.equal(pulseCooldownRemaining(1000, 2500), 0)
  assert.equal(pulseCooldownRemaining(null, 1000), 0)
})

test('pulseSafetyCheck blocks >30V unless unsafeKey is enabled and asks for confirmation', () => {
  assert.deepEqual(pulseSafetyCheck({ voltage: 30 }), { kind: 'ok' })
  assert.deepEqual(pulseSafetyCheck({ voltage: 50 }), { kind: 'confirm' })
  assert.deepEqual(pulseSafetyCheck({ voltage: 50, unsafeKey: 'allow', values: { allow: false } }),
    { kind: 'blocked', reason: 'unsafe-disabled' })
  assert.deepEqual(pulseSafetyCheck({ voltage: 50, unsafeKey: 'allow', values: { allow: true } }), { kind: 'confirm' })
  assert.deepEqual(pulseSafetyCheck({ voltage: 50, unsafeKey: 'allow', values: {} }), { kind: 'confirm' })
  assert.deepEqual(pulseSafetyCheck({ voltage: 20, unsafeKey: 'allow', values: { allow: false } }), { kind: 'ok' })
})

test('protected output devices clamp pulse voltage to 36V', () => {
  const protectedDianji = { id: 'd1', type: 'DIANJI', data: { safe: 1 } }
  const protectedCunzhi = { id: 'c1', type: 'CUNZHI01', data: { safe: 1 } }
  const unsafeDianji = { id: 'd2', type: 'DIANJI', data: { safe: 0 } }
  const otherType = { id: 't1', type: 'TD01', data: { safe: 1 } }
  assert.equal(isProtectedOutputDevice(protectedDianji), true)
  assert.equal(isProtectedOutputDevice(unsafeDianji), false)
  assert.equal(pulseVoltageForDevice(50, protectedDianji), 36)
  assert.equal(pulseVoltageForDevice(20, protectedCunzhi), 20)
  assert.equal(pulseVoltageForDevice(24.5, protectedCunzhi), 24.5)
  assert.equal(pulseVoltageForDevice(50, unsafeDianji), 50)
  assert.equal(pulseVoltageForDevice(50, otherType), 50)
  assert.equal(pulseVoltageForDevice(150, otherType), 100)
  assert.equal(pulseVoltageForDevice(-3, otherType), 0)
})

test('live value names map to backend device properties', () => {
  assert.deepEqual(liveValueAttr('sphincterPressure'), { attr: 'pressure', unit: 'kPa' })
  assert.deepEqual(liveValueAttr('tiptoePressure'), { attr: 'pressure1', unit: 'kPa' })
  assert.deepEqual(liveValueAttr('heartRate'), { attr: 'heart_rate', unit: 'bpm' })
  assert.deepEqual(liveValueAttr('weight'), { attr: 'weight', unit: 'g' })
  assert.deepEqual(liveValueAttr('distance'), { attr: 'distance', unit: 'mm' })
  assert.equal(liveValueAttr('temperature'), null)
})

test('extractLiveReading reads history/update payload snapshots', () => {
  assert.equal(extractLiveReading({ deviceId: 'q1', data: { pressure: 12.34 } }, 'sphincterPressure'), 12.34)
  assert.equal(extractLiveReading({ deviceId: 'q1', data: { pressure1: 55 } }, 'tiptoePressure'), 55)
  assert.equal(extractLiveReading({ data: { heart_rate: 88 } }, 'heartRate'), 88)
  assert.equal(extractLiveReading({ weight: '1234' }, 'weight'), 1234)
  assert.equal(extractLiveReading({ data: { distance: 300 } }, 'distance'), 300)
  assert.equal(extractLiveReading({ data: { pressure: null } }, 'sphincterPressure'), null)
  assert.equal(extractLiveReading({ data: {} }, 'sphincterPressure'), null)
  assert.equal(extractLiveReading({ data: { pressure: 'bad' } }, 'sphincterPressure'), null)
  assert.equal(extractLiveReading({ data: { pressure: 1 } }, 'unknown'), null)
})

test('scaleLiveReading multiplies raw readings for display, compare and fill', () => {
  assert.equal(scaleLiveReading(1234, 0.1), 123.4)
  assert.equal(scaleLiveReading(500, 1), 500)
  assert.equal(scaleLiveReading(500, undefined), 500)
  assert.equal(scaleLiveReading(null, 0.1), null)
  assert.equal(scaleLiveReading('bad' as any, 0.1), null)
  // compare 与「用当前值」都基于换算后的值
  assert.equal(liveCompareExceeded(scaleLiveReading(900, 0.1), 80), true)
  assert.equal(liveCompareExceeded(scaleLiveReading(700, 0.1), 80), false)
  assert.equal(normalizeLiveFillValue(scaleLiveReading(900, 0.1), { min: 1, max: 200, step: 1 }), 90)
})

test('formatLiveNumber and liveCompareExceeded format and compare readings', () => {
  assert.equal(formatLiveNumber(12.34, 'kPa'), '12.3')
  assert.equal(formatLiveNumber(12, 'kPa'), '12.0')
  assert.equal(formatLiveNumber(null, 'kPa'), '--')
  assert.equal(formatLiveNumber(88, 'bpm'), '88')
  assert.equal(formatLiveNumber(12.34, 'g'), '12.3')
  assert.equal(formatLiveNumber(Number.NaN, 'bpm'), '--')
  assert.equal(liveCompareExceeded(12.3, 10), true)
  assert.equal(liveCompareExceeded(10, 10), true)
  assert.equal(liveCompareExceeded(9.9, 10), false)
  assert.equal(liveCompareExceeded(null, 10), false)
  assert.equal(liveCompareExceeded(12, ''), false)
  assert.equal(liveCompareExceeded(12, 'abc'), false)
})

test('normalizeLiveFillValue rounds to min/max/step', () => {
  assert.equal(normalizeLiveFillValue(12.34, { min: 1, max: 100, step: 0.5 }), 12.5)
  assert.equal(normalizeLiveFillValue(12.34, { min: 0, max: 100, step: 1 }), 12)
  assert.equal(normalizeLiveFillValue(12.6, { min: 1, max: 100, step: 1 }), 13)
  assert.equal(normalizeLiveFillValue(12.34, { min: 0, max: 10, step: 1 }), 10)
  assert.equal(normalizeLiveFillValue(-5, { min: 1, max: 100, step: 1 }), 1)
  assert.equal(normalizeLiveFillValue(12.34, { min: 0, max: 100, step: 0.1 }), 12.3)
  assert.equal(normalizeLiveFillValue(12.34, {}), 12.34)
  assert.equal(normalizeLiveFillValue(null, { min: 0, step: 1 }), null)
  assert.equal(normalizeLiveFillValue('bad', { min: 0, step: 1 }), null)
})

test('isParamValueInRange rejects empty/non-numeric/out-of-range values', () => {
  const def = { min: 1, max: 85 }
  assert.equal(isParamValueInRange(24, def), true)
  assert.equal(isParamValueInRange('24.5', def), true)
  assert.equal(isParamValueInRange(1, def), true)
  assert.equal(isParamValueInRange(85, def), true)
  assert.equal(isParamValueInRange(0, def), false)
  assert.equal(isParamValueInRange(86, def), false)
  assert.equal(isParamValueInRange('', def), false)
  assert.equal(isParamValueInRange(null, def), false)
  assert.equal(isParamValueInRange(undefined, def), false)
  assert.equal(isParamValueInRange('abc', def), false)
  assert.equal(isParamValueInRange(false, def), false)
  assert.equal(isParamValueInRange({}, def), false)
  assert.equal(isParamValueInRange(120, { min: 0, max: 255 }), true)
})

test('pulseDurationValid checks the duration parameter range and positivity', () => {
  const spec = { kind: 'pulse' as const, device: 'shock', durationKey: 'shockDuration', durationUnit: 's' as const }
  const defs = [{ key: 'shockDuration', min: 0.5, max: 5 }]
  assert.equal(pulseDurationValid({ shockDuration: 1 }, spec, defs), true)
  assert.equal(pulseDurationValid({ shockDuration: 5 }, spec, defs), true)
  assert.equal(pulseDurationValid({ shockDuration: 0.5 }, spec, defs), true)
  assert.equal(pulseDurationValid({ shockDuration: 0 }, spec, defs), false)
  assert.equal(pulseDurationValid({ shockDuration: -1 }, spec, defs), false)
  assert.equal(pulseDurationValid({ shockDuration: 6 }, spec, defs), false)
  assert.equal(pulseDurationValid({ shockDuration: '' }, spec, defs), false)
  assert.equal(pulseDurationValid({}, spec, defs), false)
  assert.equal(pulseDurationValid({ shockDuration: 'abc' }, spec, defs), false)
  const msSpec = { kind: 'pulse' as const, device: 'shock', durationKey: 'shockDurationMs', durationUnit: 'ms' as const }
  assert.equal(pulseDurationValid({ shockDurationMs: 500 }, msSpec, [{ key: 'shockDurationMs', min: 100, max: 1000 }]), true)
  assert.equal(pulseDurationValid({ shockDurationMs: 50 }, msSpec, [{ key: 'shockDurationMs', min: 100, max: 1000 }]), false)
  assert.equal(pulseDurationValid({ shockDuration: 1 }, null, defs), false)
})

test('pulseVoltageForDevice clamps to the parameter max before the protected 36V cap', () => {
  const protectedDianji = { id: 'd1', type: 'DIANJI', data: { safe: 1 } }
  const plain = { id: 'd2', type: 'DIANJI', data: { safe: 0 } }
  assert.equal(pulseVoltageForDevice(50, plain, 30), 30)
  assert.equal(pulseVoltageForDevice(24.5, plain, 30), 24.5)
  assert.equal(pulseVoltageForDevice(50, protectedDianji, 85), 36)
  assert.equal(pulseVoltageForDevice(50, protectedDianji, 30), 30)
  assert.equal(pulseVoltageForDevice(50, plain, 85), 50)
  assert.equal(pulseVoltageForDevice(50, plain, '85'), 50)
  assert.equal(pulseVoltageForDevice(50, plain, null), 50)
})

test('cooldownRemaining and deviceTestBlockReason share per-device busy/cooldown state', () => {
  assert.equal(cooldownRemaining(2000, 1500), 500)
  assert.equal(cooldownRemaining(2000, 2000), 0)
  assert.equal(cooldownRemaining(2000, 2500), 0)
  assert.equal(cooldownRemaining(null, 1000), 0)
  const locks = {
    a: { busy: 'pulse' as const, owner: 1, cooldownUntil: 0 },
    b: { busy: null, owner: null, cooldownUntil: 2000 },
  }
  assert.deepEqual(deviceTestBlockReason(['a'], locks, 1000), { reason: 'busy', deviceId: 'a' })
  assert.deepEqual(deviceTestBlockReason(['b'], locks, 1000), { reason: 'cooldown', deviceId: 'b' })
  assert.equal(deviceTestBlockReason(['b'], locks, 2000), null)
  assert.deepEqual(deviceTestBlockReason(['c', 'a'], locks, 1000), { reason: 'busy', deviceId: 'a' })
  assert.deepEqual(deviceTestBlockReason(['b', 'c'], locks, 1000), { reason: 'cooldown', deviceId: 'b' })
  assert.equal(deviceTestBlockReason([], locks, 1000), null)
})

test('createSerialRunner serializes requests per device and keeps other devices independent', async () => {
  const run = createSerialRunner()
  const order: string[] = []
  let releaseSet: () => void = () => {}
  const setGate = new Promise<void>((resolve) => { releaseSet = resolve })
  const setTask = run('dev-a', async () => {
    order.push('a:set:start')
    await setGate
    order.push('a:set:end')
    return 'set'
  })
  const stopTask = run('dev-a', () => {
    order.push('a:stop')
    return 'stop'
  })
  const otherTask = run('dev-b', () => {
    order.push('b:start')
    return 'b'
  })
  assert.equal(await otherTask, 'b')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(order, ['a:set:start', 'b:start'])
  releaseSet()
  assert.equal(await setTask, 'set')
  assert.equal(await stopTask, 'stop')
  assert.deepEqual(order, ['a:set:start', 'b:start', 'a:set:end', 'a:stop'])
})

test('createSerialRunner continues after a rejected request', async () => {
  const run = createSerialRunner()
  const order: string[] = []
  const failed = run('dev-a', async () => {
    order.push('first')
    throw new Error('boom')
  })
  const next = run('dev-a', () => {
    order.push('second')
    return 'ok'
  })
  await assert.rejects(failed, /boom/)
  assert.equal(await next, 'ok')
  assert.deepEqual(order, ['first', 'second'])
})




