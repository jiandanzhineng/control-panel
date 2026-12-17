import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInThisContext } from 'node:vm'

const source = new URL('../src/free-console/model.js', import.meta.url)
// Evaluate as a classic script, in the same realm as the assertions.
const model = runInThisContext(`(function (module) {\n${readFileSync(source, 'utf8')}\nreturn ConsoleModel\n})`, {
  filename: source.pathname,
})({ exports: {} })
const require = createRequire(import.meta.url)
const registry: { getAllDeviceTypeConfigs(): Record<string, {
  capabilities: string[]
  monitorData: { key: string }[]
}> } = require('../../backend/devices/registry.js')

// Columns: default controls, initial reads (before the first telemetry packet).
const expected = {
  PJ01: ['power presets timer', ''],
  TD01: ['power rhythm presets timer', ''],
  OSR6: ['power presets timer', ''],
  QIYA: ['', 'pressure'],
  DIANJI: ['shock timer', ''],
  SK02: ['release', 'open'],
  ZIDONGSUO: ['release', 'open button0'],
  QTZ: ['', 'distance button0'],
  DZC01: ['', 'weight'],
  CUNZHI01: ['power shock presets timer', 'pressure pressure1'],
  DAN01: ['', 'quat temperature button0'],
  RT01: ['', 'pressure button0'],
  HX01: ['', 'button0'],
  HRM: ['', 'heart_rate rr_interval hr_status'],
  DGLAB: ['estimA estimB timer', ''],
  YCY_EMS: ['estimA estimB timer', ''],
  YCY_TOY: ['a b c timer', ''],
  YCY_CUP: ['stroke vibe axis timer', ''],
  YCY_ENEMA: ['pump timer', ''],
  SOSEXY_PID0004: ['vibration suction shock timer', ''],
  GXP_XA9935: ['power presets timer', ''],
}

const words = (value: string) => value ? value.split(' ') : []

// QTZ maps the two foot switches to a synthetic pressure. Show the switches,
// not a fabricated kPa measurement.
const omittedMonitorFields: Record<string, string[]> = {
  QTZ: ['pressure1'],
}

test('covers all 21 PC registry types and accounts for each monitor field', async t => {
  const configs = registry.getAllDeviceTypeConfigs()
  assert.equal(Object.keys(configs).length, 21)
  assert.deepEqual(Object.keys(configs).sort(), Object.keys(expected).sort())

  for (const [type, [keys, reads]] of Object.entries(expected)) {
    await t.test(type, () => {
      const { capabilities, monitorData } = configs[type]
      const device = { type, capabilities }
      assert.deepEqual(model.fields(device), { keys: words(keys), reads: words(reads) })

      const monitorKeys = monitorData.map(({ key }) => key)
      const rawKeys = monitorKeys.filter(key => !(type === 'QTZ' && key === 'pressure1'))
      const data = Object.fromEntries([...rawKeys, 'unknownTelemetry'].map(key => [key, 0]))
      const withTelemetry = model.fields({ ...device, data })
      const omitted = omittedMonitorFields[type] ?? []
      assert.deepEqual(withTelemetry, {
        keys: words(keys),
        reads: [...new Set([...words(reads), ...monitorKeys.filter(key => !omitted.includes(key))])],
      })
    })
  }
})

test('prunes controls by advertised capabilities, not type or telemetry alone', () => {
  assert.deepEqual(model.fields({ type: 'YCY_CUP', capabilities: ['motors'],
    writableLevels: ['stroke', 'vibe'] }).keys, ['stroke', 'vibe', 'timer'])
  assert.deepEqual(model.fields({ type: 'TD01', capabilities: ['strength'],
    writableLevels: [] }).keys, [])
  assert.deepEqual(model.fields({ type: 'DGLAB', capabilities: ['stop'],
    writableLevels: [] }).keys, [])
  assert.deepEqual(model.fields({ type: 'TD01', capabilities: [], data: { power: 0 } }), {
    keys: [], reads: ['power'],
  })
  assert.deepEqual(model.fields({ type: 'YCY_CUP', capabilities: ['strength'] }).keys,
    ['power', 'presets', 'timer'])
  assert.deepEqual(model.fields({ type: 'SOSEXY_PID0004', capabilities: ['suction', 'suction'] }).keys,
    ['suction', 'timer'])
  assert.deepEqual(model.fields({ type: 'DAN01', capabilities: ['buttonInput'] }), {
    keys: [], reads: ['button0'],
  })
})

test('samples four rhythms at each of the three speeds with a synthetic peak', () => {
  assert.deepEqual(model.patterns, ['constant', 'wave', 'pulse', 'rise'])
  assert.deepEqual(model.periods, [8000, 4000, 8000 / 3])
  for (const [speed, period] of [8000, 4000, 8000 / 3].entries()) {
    const sample = (mode: string, elapsed: number) => model.sample(mode, speed, elapsed, 13)
    assert.equal(sample('constant', period), 13)
    assert.deepEqual([0, period / 4, period / 2, period].map(t => sample('wave', t)), [4, 8, 13, 4])
    assert.deepEqual([0, period / 2 - 1, period / 2, period].map(t => sample('pulse', t)), [13, 13, 0, 13])
    assert.deepEqual([-1, 0, period, 2 * period, 3 * period].map(t => sample('rise', t)), [0, 0, 7, 13, 13])
  }
})

const motor = { type: 'TD01', capabilities: ['strength'] }
const defaultOrder = ['power', 'rhythm', 'presets', 'timer']

test('only desktop motor, rotation, vibration and suction channels can start on adjustment', () => {
  for (const key of ['power', 'vibration', 'suction', 'stroke', 'vibe', 'a', 'b', 'c']) {
    assert.equal(model.directLevel(key, false), true)
    assert.equal(model.directLevel(key, true), false)
  }
  for (const key of ['shock', 'estimA', 'estimB', 'axis', 'pump', 'release', 'unknown']) {
    assert.equal(model.directLevel(key, false), false)
  }
})

test('accepts supported steps and presets and falls back for invalid saved values', () => {
  const defaults = model.profile(motor, undefined, false)
  assert.deepEqual([defaults.step, defaults.preset], [5, 20])
  for (const [step, preset] of [[1, 10], [5, 15], [10, 20]]) {
    const restored = model.profile(motor, { single: { step, preset } }, false)
    assert.deepEqual([restored.step, restored.preset], [step, preset])
  }
  for (const [step, preset] of [[0, 30], ['10', '15'], [null, null]]) {
    const restored = model.profile(motor, { single: { step, preset } }, false)
    assert.deepEqual([restored.step, restored.preset], [5, 20])
  }
})

test('restores and deduplicates layouts independently in single and mixed views', () => {
  const prefs = {
    single: { order: ['timer', 'old', 'timer', 'power'], hidden: ['old', 'rhythm', 'rhythm'] },
    mixed: { order: ['presets'], hidden: [], step: 10, preset: 15 },
  }
  assert.deepEqual(model.profile(motor, prefs, false), {
    order: ['timer', 'power', 'rhythm', 'presets'], hidden: ['rhythm'], step: 5, preset: 20, scope: {},
  })
  assert.deepEqual(model.profile(motor, prefs, true), {
    order: ['presets', 'power', 'rhythm', 'timer'], hidden: [], step: 10, preset: 15, scope: {},
  })
  const malformed = { order: 'timer', hidden: 'power' }
  assert.deepEqual(model.profile(motor, { single: malformed }, false).order, defaultOrder)
  assert.deepEqual(model.profile(motor, { single: malformed }, false).hidden, [])
  assert.deepEqual(model.profile(motor, { mixed: malformed }, true).hidden, ['presets', 'timer'])
  assert.deepEqual(prefs.single.order, ['timer', 'old', 'timer', 'power'])
})

test('defaults each reading scope and restores optional always-visible readings', () => {
  const device = {
    type: 'TEST',
    capabilities: ['heartRate', 'sphincterPressure', 'tiptoePressure', 'distance', 'weight', 'attitude'],
    data: { battery: 0, report_delay_ms: 0 },
  }
  const defaults = {
    heart_rate: 1, pressure: 1, pressure1: 1, distance: 1, weight: 1, quat: 1,
    rr_interval: 0, hr_status: 0, temperature: 0, battery: 0, report_delay_ms: 0,
  }
  const scope = { heart_rate: 0, rr_interval: 1, battery: 2, pressure: 3, weight: -1, quat: '2', missing: 2 }
  for (const mixed of [false, true]) {
    assert.deepEqual(model.profile(device, undefined, mixed).scope, defaults)
    assert.deepEqual(model.profile(device, { scope }, mixed).scope, {
      ...defaults, heart_rate: 0, rr_interval: 1, battery: 2,
    })
  }
})
