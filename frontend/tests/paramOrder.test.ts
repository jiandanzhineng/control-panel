import test from 'node:test'
import assert from 'node:assert/strict'
import { paramOrderPairs, paramOrderViolated } from '../src/play/paramOrder.ts'

test('legacy pressure manifests keep the mid < critical rule without an ID check', () => {
  const specs = [{ key: 'criticalPressure' }, { key: 'midPressure' }]
  assert.deepEqual(paramOrderPairs(specs), [['midPressure', 'criticalPressure']])
  assert.equal(paramOrderViolated(specs, { midPressure: 20, criticalPressure: 20 }), true)
  assert.equal(paramOrderViolated(specs, { midPressure: 19.2, criticalPressure: 20 }), false)
})

test('declared lessThan pairs replace the legacy fallback', () => {
  const specs = [{ key: 'low', lessThan: 'high' }, { key: 'high' }, { key: 'midPressure' }, { key: 'criticalPressure' }]
  assert.deepEqual(paramOrderPairs(specs), [['low', 'high']])
  assert.equal(paramOrderViolated(specs, { low: 3, high: 2, midPressure: 30, criticalPressure: 1 }), true)
  assert.equal(paramOrderViolated(specs, { low: 1, high: 2, midPressure: 30, criticalPressure: 1 }), false)
})

test('games without ordered params never block', () => {
  assert.equal(paramOrderViolated([{ key: 'duration' }], { duration: 5 }), false)
})
