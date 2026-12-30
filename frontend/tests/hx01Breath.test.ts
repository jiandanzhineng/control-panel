import assert from 'node:assert/strict'
import test from 'node:test'

import { computeBreathStats, decodeBreathState, decodeHx01Telemetry } from '../src/utils/hx01Breath.ts'

test('decodes HX01 binary breath states (with legacy 2 compat) and clamps telemetry fields', () => {
  assert.deepEqual(decodeBreathState(0), { stateCode: 0, phase: 'none' })
  assert.deepEqual(decodeBreathState(1), { stateCode: 1, phase: 'breathing' })
  assert.deepEqual(decodeBreathState(2), { stateCode: 1, phase: 'breathing' })
  assert.deepEqual(decodeBreathState('2'), { stateCode: 1, phase: 'breathing' })
  assert.deepEqual(decodeBreathState('invalid'), { stateCode: 0, phase: 'none' })

  const telemetry = decodeHx01Telemetry({
    breath_state: 1,
    breath_intensity: 135,
    sensitivity: -5,
    breath_action_en: 1,
    button0: 1,
    battery: 88,
    report_delay_ms: 200,
  })
  assert.deepEqual(telemetry, {
    stateCode: 1,
    rawStateCode: 1,
    phase: 'breathing',
    isBreathing: true,
    intensity: 100,
    sensitivity: 0,
    actionEnabled: true,
    buttonPressed: true,
    battery: 88,
    reportDelayMs: 200,
  })

  const legacyTelemetry = decodeHx01Telemetry({ breath_state: 2, breath_intensity: 42 })
  assert.equal(legacyTelemetry.stateCode, 1)
  assert.equal(legacyTelemetry.rawStateCode, 2)
  assert.equal(legacyTelemetry.phase, 'breathing')
  assert.equal(legacyTelemetry.isBreathing, true)
  assert.equal(legacyTelemetry.intensity, 42)
})

test('computes detected count, recent count, and avg interval from binary transitions', () => {
  const base = 1_700_000_000_000
  const stats = computeBreathStats([
    { timestamp: base, phase: 'none' },
    { timestamp: base + 1000, phase: 'breathing' },
    { timestamp: base + 1500, phase: 'breathing' },
    { timestamp: base + 2500, phase: 'none' },
    { timestamp: base + 4000, phase: 'breathing' },
    { timestamp: base + 5500, phase: 'none' },
    { timestamp: base + 7000, phase: 'breathing' },
  ], base + 8000)

  assert.equal(stats.detectedCount, 3)
  assert.equal(stats.recentCount, 3)
  assert.equal(stats.avgIntervalSec, 3)
})

test('returns null avgIntervalSec when fewer than two breath triggers exist', () => {
  const base = 1_700_000_000_000
  const stats = computeBreathStats([
    { timestamp: base, phase: 'breathing' },
  ], base + 5000)

  assert.equal(stats.detectedCount, 1)
  assert.equal(stats.recentCount, 1)
  assert.equal(stats.avgIntervalSec, null)
})

test('clears stale interval after silence, scopes recentCount to window, and preserves cumulative totals', () => {
  const base = 1_700_000_000_000
  const events = [
    { timestamp: base + 1000, phase: 'breathing' as const },
    { timestamp: base + 2000, phase: 'none' as const },
    { timestamp: base + 5000, phase: 'breathing' as const },
  ]
  const staleStats = computeBreathStats(events, base + 25_000, 60_000, { detectedCount: 100 })
  assert.equal(staleStats.avgIntervalSec, null)
  assert.equal(staleStats.detectedCount, 100)
  assert.equal(staleStats.recentCount, 2)

  const agedStats = computeBreathStats(events, base + 70_000, 60_000, { detectedCount: 100 })
  assert.equal(agedStats.detectedCount, 100)
  assert.equal(agedStats.recentCount, 0)
  assert.equal(agedStats.avgIntervalSec, null)
})

test('counts legacy direct 1<->2 transitions and supports short positive intervals', () => {
  const base = 1_700_000_000_000
  const legacyStats = computeBreathStats([
    { timestamp: base, phase: 'none', rawStateCode: 0 },
    { timestamp: base + 1000, phase: 'breathing', rawStateCode: 1 },
    { timestamp: base + 1200, phase: 'breathing', rawStateCode: 1 },
    { timestamp: base + 3000, phase: 'breathing', rawStateCode: 2 },
    { timestamp: base + 5000, phase: 'breathing', rawStateCode: 1 },
    { timestamp: base + 7000, phase: 'breathing', rawStateCode: 2 },
  ], base + 8000)

  assert.equal(legacyStats.detectedCount, 4)
  assert.equal(legacyStats.recentCount, 4)
  assert.equal(legacyStats.avgIntervalSec, 2)

  const shortStats = computeBreathStats([
    { timestamp: base, phase: 'none', rawStateCode: 0 },
    { timestamp: base + 100, phase: 'breathing', rawStateCode: 1 },
    { timestamp: base + 175, phase: 'none', rawStateCode: 0 },
    { timestamp: base + 250, phase: 'breathing', rawStateCode: 1 },
  ], base + 300)

  assert.equal(shortStats.detectedCount, 2)
  assert.equal(shortStats.recentCount, 2)
  assert.equal(shortStats.avgIntervalSec, 0.2)
})

