import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { choices, defaultMapping, groupDevices, inputValues, modelList } from '../src/game-studio/simulation.ts'

const registry = createRequire(import.meta.url)('../../backend/devices/registry.js')
const models = modelList(registry.getAllDeviceTypeConfigs())
const key = { id: 'key', capability: 'buttonInput' }
const shock = { id: 'spark', capability: 'shock' }
const motor = { id: 'motor', capability: 'strength' }
const foot = { id: 'foot', capability: 'tiptoePressure' }
const pressure = { id: 'sensor', capability: 'sphincterPressure' }

test('one simulated CUNZHI01 exposes four studio functions and does not pretend to have a button', () => {
  const roles = [key, pressure, foot, motor, shock]
  const grouped = groupDevices(roles, models, defaultMapping(roles, models))
  assert.deepEqual(grouped.map(d => d.model.type), ['CUNZHI01', 'QTZ'])
  assert.deepEqual(grouped[0].roles, [pressure, foot, motor, shock])
  assert(!choices(models, key).some(m => m.type === 'CUNZHI01'))
  assert.deepEqual(choices(models, shock).map(m => m.type), registry.getTypesByCapability('shock'))
  assert.deepEqual(inputValues(grouped[0], foot, 37), { foot: 37 })
})

test('explicit choices win over defaults, stale preferences cannot assign unsupported models', () => {
  const preferred = { ...shock, model: 'DIANJI' }
  assert.equal(defaultMapping([preferred], models).spark, 'DIANJI')
  assert.equal(defaultMapping([preferred], models, { 'spark:shock': 'CUNZHI01' }).spark, 'CUNZHI01')
  assert.equal(defaultMapping([preferred], models, { 'spark:shock': 'QTZ' }).spark, 'DIANJI')
  assert.equal(defaultMapping([key], models, { 'key:buttonInput': 'old-type' }).key, 'QTZ')
  assert.deepEqual(groupDevices([key], models, { key: 'CUNZHI01' }), [])
  assert.deepEqual(defaultMapping([key], []), {})
})

test('same model used by two players has independent inputs; QTZ pressure follows its switch', () => {
  const roles = [key, { ...key, id: 'keyB' }, foot]
  const isolated = groupDevices(roles, models, defaultMapping(roles, models))
  assert.deepEqual(isolated.map(d => d.index), [1, 2, 3])
  assert.deepEqual(inputValues(isolated[0], key, 1), { key: 1 })
  const mapping = defaultMapping(roles, models, { 'foot:tiptoePressure': 'QTZ', 'foot:unit': '2' })
  const groups = groupDevices(roles, models, mapping)
  assert.deepEqual(groups.map(d => d.index), [1, 2])
  assert.deepEqual(inputValues(groups[0], key, 1), { key: 1 })
  assert.deepEqual(inputValues(groups[1], foot, 0), { keyB: 0, foot: 0 })
  assert.deepEqual(inputValues(groups[1], roles[1], 1), { keyB: 1, foot: 200 })
})
