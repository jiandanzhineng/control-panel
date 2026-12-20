import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { bridgeScript, formatOutput, limitOutput, outputPercent, paramDefaults, stripBridge, validRequest } from '../src/game-studio/official.ts'

const shim = readFileSync(new URL('../src/game-studio/page-bridge.js', import.meta.url), 'utf8')
const motor = { id: 'motor', capability: 'strength' }
const spark = { id: 'spark', capability: 'shock' }

test('preview removes only the official bridge tag and keeps line numbers', () => {
  const html = '<head>\n<script src="/bridge-api/device-api-bridge.js"></script>\n<script>x()</script>'
  assert.equal(stripBridge(html), '<head>\n\n<script>x()</script>')
  assert.equal(stripBridge("<script src='/bridge-api/device-api-bridge.js' ></script >"), '')
  assert.equal(stripBridge('<script src="/bridge-api/other.js"></script>'), '<script src="/bridge-api/other.js"></script>')
  assert.equal(bridgeScript(shim, true, { a: '</script>' }, ['motor']).split('\n').length, shim.split('\n').length)
  assert(!bridgeScript(shim, true, { a: '</script>' }, []).includes('</script>'))
  assert.deepEqual(paramDefaults({ params: [{ key: 'rounds', type: 'number', default: 5 }] }), { rounds: 5 })
})

test('v2 values show strength as a percent of 255 and shock as voltage; the limit is a percent of full scale', () => {
  assert.equal(formatOutput('strength', 255, true), '100%')
  assert.equal(formatOutput('strength', 128, true), '50%')
  assert.equal(formatOutput('shock', 30, true), '30 V')
  assert.equal(formatOutput('strength', 40), '40%')
  assert.equal(outputPercent('shock', 30, true), 30)
  assert.equal(limitOutput('strength', 255, 50, true), 128)
  assert.equal(limitOutput('shock', 80, 50, true), 50)
  assert.equal(limitOutput('strength', 80, 50, false), 50)
})

test('host validation accepts only the official actions and ranges for v2, durations for old games', () => {
  const roles = [motor, spark]
  const ok = (data: object, official = true) => validRequest({ request: 1, value: 0, ...data } as never, roles, official)
  assert(ok({ id: 'motor', capability: 'strength', action: 'set', value: 255 }))
  assert(ok({ id: 'spark', capability: 'shock', action: 'start', value: 100 }))
  assert(ok({ id: 'spark', capability: 'shock', action: 'stop' }))
  assert(!ok({ id: 'motor', capability: 'strength', action: 'set', value: 256 }))
  assert(!ok({ id: 'spark', capability: 'shock', action: 'start', value: 101 }))
  assert(!ok({ id: 'spark', capability: 'shock', action: 'set', value: 10 }))
  assert(!ok({ id: 'motor', capability: 'strength', action: 'stop', value: 3 }))
  assert(!ok({ id: 'motor', capability: 'shock', action: 'start', value: 3 }))
  assert(!ok({ id: 'motor', capability: 'strength', action: 'set', value: 3, seconds: 2 }))
  assert(ok({ id: 'motor', capability: 'strength', value: 40, seconds: 60 }, false))
  assert(!ok({ id: 'motor', capability: 'strength', value: 101, seconds: 1 }, false))
  assert(!ok({ id: 'spark', capability: 'shock', value: 10, seconds: 11 }, false))
})

// Values from the vm realm have other prototypes; compare their plain JSON form.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
// Run the injected shim against a fake frame and host port.
function frame(official: boolean, mapped: string[]) {
  const handlers: Record<string, (event: unknown) => void> = {}
  const posted: Record<string, unknown>[] = []
  const window: Record<string, unknown> = {}
  const parent = {}
  const port = { onmessage: undefined as undefined | ((e: { data: unknown }) => void),
    postMessage(data: Record<string, unknown>) {
      posted.push(data)
      if (data.request) queueMicrotask(() => port.onmessage!({ data: { request: data.request } }))
    } }
  runInNewContext(bridgeScript(shim, official, { rounds: 3 }, mapped), {
    window, parent, console, queueMicrotask,
    addEventListener: (name: string, fn: (event: unknown) => void) => { handlers[name] = fn },
  })
  handlers.message!({ source: parent, data: 'game-studio', ports: [port] })
  const send = (values: Record<string, number>) => port.onmessage!({ data: { values } })
  return { api: window.DeviceAPI as any, posted, send }
}

test('the v2 shim mirrors the official DeviceAPI subset', async () => {
  const { api, posted, send } = frame(true, ['key', 'motor', 'spark'])
  assert.deepEqual({ ...api.params }, { rounds: 3 })
  const key = api.device('key')
  const calls: unknown[][] = []
  key.onValue('buttonInput', (...args: unknown[]) => calls.push(args))
  send({ key: 0, motor: 0, spark: 0 })
  await api.ready
  send({ key: 1 })
  assert.deepEqual(calls, [[1, 0, 'key']])
  assert.deepEqual(plain(await key.readValue('buttonInput')), [1])
  assert.deepEqual(plain(await api.device('ghost').readValue('buttonInput')), [])
  assert.equal(api.device('ghost').isMapped(), false)
  await api.device('motor').invoke('strength', 'set', { value: 300.4 })
  await api.device('spark').invoke('shock', 'start', {})
  await api.device('spark').invoke('shock', 'stop')
  assert.deepEqual(posted.map(({ id, capability, action, value }) => [id, capability, action, value]),
    [['motor', 'strength', 'set', 255], ['spark', 'shock', 'start', 24], ['spark', 'shock', 'stop', 0]])
  await assert.rejects(api.device('spark').invoke('shock', 'pulse', { level: 3 }))
  await assert.rejects(api.device('ghost').invoke('strength', 'set', { value: 1 }))
})

test('an unbound optional device is unmapped from the start; old games keep the old API', async () => {
  const optional = frame(true, ['key'])
  assert.equal(optional.api.device('motor').isMapped(), false)
  assert.equal(optional.api.device('key').isMapped(), true)
  const old = frame(false, ['key', 'motor'])
  old.send({ key: 1, motor: 0 })
  await old.api.ready
  assert.equal(await old.api.device('key').readValue('buttonInput'), 1)
  await old.api.device('motor').invoke('strength', 'set', { value: 40, seconds: 3 })
  assert.deepEqual(plain(old.posted.at(-1)), { request: 1, id: 'motor', capability: 'strength', value: 40, seconds: 3 })
})
