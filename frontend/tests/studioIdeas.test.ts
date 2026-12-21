import assert from 'node:assert/strict'
import test from 'node:test'
import { pickIdeas, STUDIO_IDEAS } from '../src/game-studio/ideas.ts'

const ids = (devices?: { capabilities?: string[] }[]) => pickIdeas(devices).map(idea => idea.id)

test('without devices the welcome shows the generic device ideas', () => {
  assert.deepEqual(ids(), ['bird', 'rhythm'])
  assert.deepEqual(ids([]), ['bird', 'rhythm'])
  assert.deepEqual(ids([{ capabilities: [] }, {}]), ['bird', 'rhythm'])
})

test('ideas follow the capabilities of the user devices', () => {
  // CUNZHI01: pressure, foot pressure, motor, shock.
  assert.deepEqual(ids([{ capabilities: ['sphincterPressure', 'tiptoePressure', 'strength', 'shock'] }]),
    ['bird', 'tiptoe', 'vibe'])
  assert.deepEqual(ids([{ capabilities: ['heartRate'] }]), ['heart', 'bird', 'rhythm'])
  assert.deepEqual(ids([{ capabilities: ['buttonInput'] }]), ['rhythm', 'bird'])
  assert.deepEqual(ids([{ capabilities: ['buttonInput'] }, { capabilities: ['shock', 'strength'] }]),
    ['rhythm', 'reaction', 'vibe'])
  assert.deepEqual(ids([{ capabilities: ['weight'] }, { capabilities: ['distance'] }]), ['distance', 'weight', 'bird'])
})

test('a shock-only device does not get the reaction idea without a button', () => {
  assert.deepEqual(ids([{ capabilities: ['shock'] }]), ['bird', 'rhythm'])
})

test('every idea uses a device and the list has both languages', () => {
  for (const idea of STUDIO_IDEAS) {
    assert(idea.needs.length && idea.needs.every(c => idea.uses.includes(c)), idea.id)
    assert(idea.zh && idea.en, idea.id)
  }
  assert.equal(new Set(STUDIO_IDEAS.map(idea => idea.id)).size, STUDIO_IDEAS.length)
})
