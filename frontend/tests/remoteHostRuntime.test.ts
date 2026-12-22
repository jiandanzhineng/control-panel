import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { compileScript, parse } from 'vue/compiler-sfc'
import * as vue from 'vue'
import ts from 'typescript'
import * as runtime from '../src/remote/remoteHostRun.ts'
import * as errorMessage from '../src/api/errorMessage.ts'
import * as gameCatalog from '../src/play/gameCatalog.ts'
import * as remoteLaunch from '../src/remote/remoteHostLaunch.ts'
import type { GameStateStreamOptions } from '../src/play/gameStateStreamClient.ts'

const name = 'game_remote_runtime'
const gameId = 'example-game'
const release = { kind: 'builtin', version: '1.0.0' } as const
const running = { active: true, authorized: true, gameSessionId: 'a', snapshot: { gameId, running: true, startedAtMs: 10, release } }
const preparing = { ...running, snapshot: { ...running.snapshot, gameSessionId: 'a', running: false, startedAtMs: 0 } }
const ended = { active: true, gameSessionId: 'a', snapshot: { gameId, running: false, ended: true, startedAtMs: 10 } }

// 执行实际 SFC 的 setup 和渲染函数；只替换 I/O 与子组件，不依赖 DOM。
const source = readFileSync(new URL('../src/views/RemoteHostRuntimeView.vue', import.meta.url), 'utf8')
const { descriptor, errors } = parse(source)
assert.deepEqual(errors, [])
const { outputText } = ts.transpileModule(compileScript(descriptor, { id: 'remote-host-test', inlineTemplate: true }).content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})

function mount() {
  const card = (gameSessionId: string) => ({ id: gameId, remoteHost: true, resume: { name, query: { id: gameId, gameSessionId } } })
  const activePlay = vue.ref<ReturnType<typeof card> | null>(card('a'))
  const route = vue.reactive({ name, query: { id: gameId, gameSessionId: 'a', release: JSON.stringify(release) } })
  const pushes: string[] = []
  const streams: Array<GameStateStreamOptions & { stopped: boolean }> = []
  const send = test.mock.fn(async (_type: string, _payload: unknown): Promise<unknown> => ({ ok: true }))
  const poll = test.mock.fn(async (): Promise<unknown> => null)
  const pageLookup = test.mock.fn(async (_id: string, _remote: remoteLaunch.RemoteRelease, _release?: gameCatalog.ReleaseIdentity) => ({ gamePath: '/games/example/index.html', params: [] }))
  const shell = { name: 'Shell' }
  const game = { name: 'Game' }
  let onMounted = () => {}
  const imports: Record<string, unknown> = {
    vue: { ...vue, onMounted: (fn: () => void) => { onMounted = fn }, resolveComponent: (key: string) => key },
    'vue-i18n': { useI18n: () => ({ t: (key: string) => key }) },
    'vue-router': { useRoute: () => route, useRouter: () => ({ push: (path: string) => pushes.push(path) }) },
    '../components/PlayCarrierShell.vue': shell,
    './GameRuntimeView.vue': game,
    '../composables/useActivePlay': { useActivePlay: () => ({ activePlay }), clearActivePlay: () => { activePlay.value = null } },
    '../api/remoteGame': { getRemoteGameStatus: poll, sendRemoteGameCommand: send },
    '../api/errorMessage': errorMessage,
    '../remote/remoteHostRun': runtime,
    '../play/gameCatalog': gameCatalog,
    '../remote/remoteHostLaunch': remoteLaunch,
    '../play/gamePagePath': { readRemoteGame: pageLookup },
    '../play/gameStateStreamClient': { createGameStateStream: (options: GameStateStreamOptions) => {
      const stream = { ...options, stopped: false }
      streams.push(stream)
      return { start() {}, stop() { stream.stopped = true } }
    } },
  }
  const exports = {} as { default: { setup: (props: object, ctx: object) => () => vue.VNode } }
  runInNewContext(outputText, { exports, setTimeout, clearTimeout, require: (id: string) => {
    assert.ok(id in imports, `unexpected SFC import: ${id}`)
    return id.endsWith('.vue') ? { default: imports[id] } : imports[id]
  } })
  const scope = vue.effectScope()
  const render = scope.run(() => {
    const render = exports.default.setup({}, { expose() {} })
    onMounted()
    return render
  })!
  const root = () => (render as unknown as (ctx: object, cache: unknown[]) => vue.VNode)({}, [])
  const content = () => (root().children as { default: () => Array<{ children: vue.VNode[] }> }).default()[0]!.children
  return { card, activePlay, route, pushes, streams, send, poll, pageLookup, root, content, game, unmount: () => scope.stop() }
}

test('a preparing frame must belong to the current, authorized game session', () => {
  const classify = (status: runtime.RemoteHostRunStatus) => runtime.classifyRemoteHostFrame({ gameId, gameSessionId: 'a' }, status)
  assert.equal(classify(preparing), 'preparing')
  assert.equal(classify({ ...preparing, gameSessionId: null }), 'waiting')
  assert.equal(classify({ ...preparing, gameSessionId: 'b' }), 'waiting')
  assert.equal(classify({ ...preparing, snapshot: { ...preparing.snapshot, gameSessionId: 'b' } }), 'waiting')
  assert.equal(classify({ ...preparing, snapshot: { ...preparing.snapshot, gameId: 'other' } }), 'waiting')
  assert.equal(classify({ ...preparing, authorized: false }), 'waiting')
  assert.equal(classify({ ...preparing, connected: false }), 'reconnecting')
  assert.equal(classify({ ...preparing, snapshot: { ...preparing.snapshot, ended: true } }), 'ended')
})

test('a preparing game renders before the timer starts, with a session-bound stop', async (t) => {
  const view = mount()
  t.after(view.unmount)
  view.streams[0]!.onState(preparing)
  await setImmediate() // 等待跨 VM 的包查询和 Vue watcher 都结算
  assert.equal(view.content()[1]?.type, view.game)
  assert.equal(view.content()[1]?.props?.['page-path'], '/games/example/index.html')
  assert.equal(view.root().props?.stoppable, true)
  await view.root().props?.onStop()
  assert.equal(view.send.mock.calls[0]?.arguments[0], 'game.stop')
  assert.deepEqual(view.send.mock.calls[0]?.arguments[1], { gameSessionId: 'a', gameId, gameName: undefined })
  assert.deepEqual(view.pushes, ['/plays'])
})

test('the runtime loads only the selected local build; a different remote release cannot switch the iframe', async (t) => {
  const view = mount()
  t.after(view.unmount)
  view.streams[0]!.onState({ ...running, snapshot: { ...running.snapshot, release: { ...release, version: '2.0.0' } } })
  await vue.nextTick()
  assert.equal(view.pageLookup.mock.callCount(), 0)
  assert.equal(view.content()[0]?.props?.title, 'playConfig.releaseChanged')
})

test('mobile snapshot without release uses same-game row and preserves the local route pin', async (t) => {
  const view = mount()
  t.after(view.unmount)
  const row = { id: gameId, runtimeMode: 'host', version: release.version, source: 'builtin' }
  view.streams[0]!.onState({ ...running, games: [row], snapshot: { gameId, running: true, startedAtMs: 10 } })
  await vue.nextTick()
  assert.equal(view.pageLookup.mock.callCount(), 1)
  assert.deepEqual(Array.from(view.pageLookup.mock.calls[0]!.arguments), [gameId, row, release])
})

test('first-frame delay past 2s and 15s keeps the run card and a session-bound stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const view = mount()
  t.after(view.unmount)
  t.mock.timers.tick(2000)
  assert.equal(view.content()[1]?.children, 'remoteHostRun.waitingStart')
  view.streams[0]!.onState({ active: false })
  view.streams[0]!.onState({ active: true, snapshot: null })
  t.mock.timers.tick(13000)
  assert.equal(view.content()[1]?.children, 'remoteHostRun.waitingDelayed')
  assert.ok(view.activePlay.value)
  assert.equal(view.root().props?.stoppable, true)
  assert.deepEqual(view.pushes, [])
  await view.root().props?.onStop()
  assert.deepEqual(Array.from(view.send.mock.calls[0]!.arguments), ['game.stop', {
    gameSessionId: 'a', gameId, gameName: undefined,
  }])
  assert.equal(view.activePlay.value, null)
  assert.deepEqual(view.pushes, ['/plays'])
})

test('reconnect and a foreign frame keep the current run; a confirmed end clears it', async (t) => {
  const view = mount()
  t.after(view.unmount)
  const stream = view.streams[0]!
  stream.onConnection?.('reconnecting')
  assert.equal(view.content()[1]?.children, 'gameRuntime.reconnecting')
  stream.onState({ ...ended, gameSessionId: null }) // 无身份、未见过本局的结束帧
  stream.onState({ ...running, gameSessionId: 'b' }) // 同游戏的新局不是本局
  assert.ok(view.activePlay.value)
  assert.notEqual(view.content()[1]?.type, view.game)
  stream.onState(running)
  assert.equal(view.content()[1]?.type, view.game)
  stream.onState({ ...ended, snapshot: { ...ended.snapshot, gameSessionId: null, startedAtMs: 9 } })
  assert.deepEqual(view.pushes, []) // 外层残留本局 ID，内部是旧结束帧
  stream.onState({ ...running, snapshot: { ...running.snapshot, startedAtMs: 20 } })
  assert.equal(view.content()[1]?.type, view.game) // 按键开始可刷新时间而不换局
  stream.onState({ ...ended, connected: false })
  assert.equal(view.root().props?.stoppable, true)
  assert.deepEqual(view.pushes, [])
  stream.onState({ ...ended, gameSessionId: null, snapshot: { ...ended.snapshot, startedAtMs: 20 } })
  assert.equal(view.activePlay.value, null)
  assert.deepEqual(view.pushes, ['/plays'])
})

test('a same-session explicit end can arrive before the first running frame', async (t) => {
  const view = mount()
  t.after(view.unmount)
  view.streams[0]!.onState(ended)
  assert.equal(view.activePlay.value, null)
  assert.deepEqual(view.pushes, ['/plays'])
})

test('a late first frame after the warning still opens the game', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const view = mount()
  t.after(view.unmount)
  t.mock.timers.tick(16000)
  view.streams[0]!.onState(running)
  assert.equal(view.content()[1]?.type, view.game)
  assert.ok(view.activePlay.value)
  assert.deepEqual(view.pushes, [])
})

test('switching route sessions ignores late status and stop replies from the old run', async (t) => {
  const view = mount()
  t.after(view.unmount)
  const reply = Promise.withResolvers<unknown>()
  view.send.mock.mockImplementationOnce(() => reply.promise)
  const oldStop = view.root().props?.onStop()
  view.activePlay.value = view.card('b')
  view.route.query.gameSessionId = 'b'
  await vue.nextTick()
  assert.equal(view.streams[0]?.stopped, true)
  view.streams[0]!.onState(ended)
  reply.resolve({ ok: true })
  await oldStop
  assert.equal(view.activePlay.value?.resume.query.gameSessionId, 'b')
  assert.deepEqual(view.pushes, [])
  assert.equal(view.root().props?.stopping, false)
})

test('a newer run card survives the old route receiving a late termination', (t) => {
  const view = mount()
  t.after(view.unmount)
  view.activePlay.value = view.card('b')
  view.streams[0]!.onState(ended)
  assert.equal(view.activePlay.value?.resume.query.gameSessionId, 'b')
  assert.deepEqual(view.pushes, [])
})

test('a late fallback poll cannot override a recovered stream', async (t) => {
  const view = mount()
  t.after(view.unmount)
  const stream = view.streams[0]!
  const reply = Promise.withResolvers<unknown>()
  view.poll.mock.mockImplementationOnce(() => reply.promise)
  const pending = stream.poll()
  stream.onState(running)
  reply.resolve(ended)
  assert.equal(await pending, undefined)
  assert.equal(view.content()[1]?.type, view.game)
  assert.deepEqual(view.pushes, [])
})

test('an unconfirmed stop is retryable and a route without a session cannot send one', async (t) => {
  const view = mount()
  t.after(view.unmount)
  view.send.mock.mockImplementationOnce(async () => ({}))
  await view.root().props?.onStop()
  assert.equal(view.content()[0]?.props?.title, 'remoteHostRun.stopUnconfirmed')
  assert.ok(view.activePlay.value)
  assert.equal(view.root().props?.stopping, false)
  view.route.query.gameSessionId = ''
  await vue.nextTick()
  assert.equal(view.root().props?.stoppable, false)
  await view.root().props?.onStop()
  assert.equal(view.send.mock.callCount(), 1)
})

test('a stale stop response closes only the old run and never retries unbound', async (t) => {
  const view = mount()
  t.after(view.unmount)
  view.streams[0]!.onState({ ...running, gameSessionId: 'b' })
  view.send.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('stale'), { code: 'STALE_GAME_SESSION' })
  })
  await view.root().props?.onStop()
  assert.equal(view.send.mock.callCount(), 1)
  assert.deepEqual(view.send.mock.calls[0]?.arguments[1], { gameSessionId: 'a', gameId, gameName: undefined })
  assert.equal(view.activePlay.value, null)
  assert.deepEqual(view.pushes, ['/plays'])
})

test('classifyRemoteHostFrame handles waitingForHost, session teardown, and empty recovery snapshot', () => {
  const target = { gameId, gameSessionId: 'a' }
  assert.equal(runtime.classifyRemoteHostFrame(target, { ...running, waitingForHost: true }), 'reconnecting')
  assert.equal(runtime.classifyRemoteHostFrame(target, { active: false }, undefined, { seenSession: false }), 'waiting')
  assert.equal(runtime.classifyRemoteHostFrame(target, { active: false }, undefined, { seenSession: true }), 'ended')
  assert.equal(runtime.classifyRemoteHostFrame(target, { ...running, authorized: false }, undefined, { seenSession: true }), 'ended')
  assert.equal(
    runtime.classifyRemoteHostFrame(target, { active: true, authorized: true, gameSessionId: null, snapshot: null }, undefined, { seenSession: true, seenRun: false }),
    'waiting',
  )
  assert.equal(
    runtime.classifyRemoteHostFrame(target, { active: true, authorized: true, gameSessionId: null, snapshot: null }, undefined, { seenSession: true, seenRun: true }),
    'ended',
  )
  assert.equal(
    runtime.classifyRemoteHostFrame(
      target,
      { active: true, authorized: true, hostStatusKnown: false, gameSessionId: null, snapshot: null },
      undefined,
      { seenSession: true, seenRun: true },
    ),
    'waiting',
  )
})

test('isRemoteHostStopGoneError recognizes dead-session and unauthorized stop errors', () => {
  for (const code of ['STALE_GAME_SESSION', 'NOT_OPERATOR', 'SESSION_REVOKED', 'CONTROL_NOT_AUTHORIZED']) {
    assert.equal(runtime.isRemoteHostStopGoneError(code), true)
  }
  assert.equal(runtime.isRemoteHostStopGoneError('INTERNAL_ERROR'), false)
  assert.equal(runtime.isRemoteHostStopGoneError(null), false)
  assert.equal(runtime.isRemoteHostStopGoneError(undefined), false)
})

test('waitingForHost shows reconnecting and grace timeout clears activePlay', (t) => {
  const view = mount()
  t.after(view.unmount)
  const stream = view.streams[0]!
  stream.onState(running)
  assert.equal(view.content()[1]?.type, view.game)
  stream.onState({ ...running, waitingForHost: true })
  assert.equal(view.content()[1]?.children, 'gameRuntime.reconnecting')
  assert.ok(view.activePlay.value)
  assert.deepEqual(view.pushes, [])
  stream.onState({ active: false })
  assert.equal(view.activePlay.value, null)
  assert.deepEqual(view.pushes, ['/plays'])
})

test('host recovery with cleared snapshot exits the runtime and clears activePlay', (t) => {
  const view = mount()
  t.after(view.unmount)
  const stream = view.streams[0]!
  stream.onState(running)
  assert.equal(view.content()[1]?.type, view.game)
  stream.onState({ ...running, waitingForHost: true })
  assert.equal(view.content()[1]?.children, 'gameRuntime.reconnecting')
  stream.onState({ active: true, authorized: true, waitingForHost: false, gameSessionId: null, snapshot: null })
  assert.equal(view.activePlay.value, null)
  assert.deepEqual(view.pushes, ['/plays'])
})

test('stop clears activePlay when backend reports session already revoked or unauthorized', async (t) => {
  for (const code of ['NOT_OPERATOR', 'SESSION_REVOKED', 'CONTROL_NOT_AUTHORIZED']) {
    const view = mount()
    t.after(view.unmount)
    view.send.mock.mockImplementationOnce(async () => {
      throw Object.assign(new Error(code), { code })
    })
    await view.root().props?.onStop()
    assert.equal(view.activePlay.value, null)
    assert.deepEqual(view.pushes, ['/plays'])
  }
})

test('transient hostStatusKnown=false empty status keeps activePlay and stop control', (t) => {
  const view = mount()
  t.after(view.unmount)
  const stream = view.streams[0]!
  stream.onState(running)
  assert.equal(view.content()[1]?.type, view.game)
  stream.onState({ active: true, authorized: true, hostStatusKnown: false, gameSessionId: null, snapshot: null })
  assert.ok(view.activePlay.value)
  assert.equal(view.root().props?.stoppable, true)
  assert.deepEqual(view.pushes, [])
  stream.onState(running)
  assert.equal(view.content()[1]?.type, view.game)
})
