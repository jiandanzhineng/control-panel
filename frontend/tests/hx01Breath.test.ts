import assert from 'node:assert/strict'
import test from 'node:test'

import { computeBreathStats, decodeBreathState, decodeHx01Telemetry } from '../src/utils/hx01Breath.ts'

test('decodes HX01 breath states and clamps telemetry fields', () => {
  assert.deepEqual(decodeBreathState(0), { stateCode: 0, phase: 'none' })
  assert.deepEqual(decodeBreathState(1), { stateCode: 1, phase: 'exhale' })
  assert.deepEqual(decodeBreathState(2), { stateCode: 2, phase: 'inhale' })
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
    phase: 'exhale',
    isBreathing: true,
    intensity: 100,
    sensitivity: 0,
    actionEnabled: true,
    buttonPressed: true,
    battery: 88,
    reportDelayMs: 200,
  })
})

test('computes breath count and BPM from phase transitions', () => {
  const base = 1_700_000_000_000
  const stats = computeBreathStats([
    { timestamp: base, phase: 'none' },
    { timestamp: base + 1000, phase: 'inhale' },
    { timestamp: base + 3000, phase: 'exhale' },
    { timestamp: base + 3500, phase: 'exhale' },
    { timestamp: base + 5000, phase: 'inhale' },
    { timestamp: base + 7000, phase: 'exhale' },
    { timestamp: base + 9000, phase: 'inhale' },
    { timestamp: base + 11000, phase: 'exhale' },
  ], base + 12000)

  assert.equal(stats.exhaleCount, 3)
  assert.equal(stats.inhaleCount, 3)
  assert.equal(stats.breathCount, 3)
  assert.equal(stats.bpm, 15)
})

test('returns null BPM when fewer than two breath cycles exist', () => {
  const base = 1_700_000_000_000
  const stats = computeBreathStats([
    { timestamp: base, phase: 'exhale' },
  ], base + 5000)

  assert.equal(stats.breathCount, 1)
  assert.equal(stats.bpm, null)
})

test('clears stale BPM after silence and preserves cumulative totals', () => {
  const base = 1_700_000_000_000
  const events = [
    { timestamp: base + 1000, phase: 'exhale' as const },
    { timestamp: base + 5000, phase: 'exhale' as const },
  ]
  const staleStats = computeBreathStats(events, base + 25_000, 60_000, { exhaleCount: 100, inhaleCount: 98 })
  assert.equal(staleStats.bpm, null)
  assert.equal(staleStats.breathCount, 100)
  assert.equal(staleStats.exhaleCount, 100)
  assert.equal(staleStats.inhaleCount, 98)
})

