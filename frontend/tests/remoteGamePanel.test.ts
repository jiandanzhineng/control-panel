import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { compileScript, parse } from 'vue/compiler-sfc'
import * as vue from 'vue'
import ts from 'typescript'
import * as runtime from '../src/remote/remoteHostRun.ts'
import * as remoteLaunch from '../src/remote/remoteHostLaunch.ts'
import * as gameCatalog from '../src/play/gameCatalog.ts'
import * as gameRuntimeSession from '../src/play/gameRuntimeSession.ts'
import type { GameStateStreamOptions } from '../src/play/gameStateStreamClient.ts'

const gameId = 'example-game'
const release = { kind: 'builtin', version: '1.0.0' } as const
const ready = {
  active: true, authorized: true, role: 'operator', gameSessionId: 'a',
  snapshot: { gameId, running: false, ended: false, release },
} as const
const path = '/games/example-game/index.html'

// 和 remoteHostRuntime.test.ts 一样编译实际组件，模拟状态流和本机包查询。
const { descriptor } = parse(readFileSync(new URL('../src/components/RemoteGamePanel.vue', import.meta.url), 'utf8'))
const { outputText } = ts.transpileModule(compileScript(descriptor, { id: 'remote-panel-test', inlineTemplate: true }).content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})

async function mount(t: test.TestContext) {
  let mounted!: () => void
  let stream!: GameStateStreamOptions
  let state: runtime.RemoteHostRunStatus = { active: false }
  const emit = test.mock.fn()
  const lookup = test.mock.fn(async () => ({ gamePath: path, params: [] }))
  const send = test.mock.fn(async (_type: string, _payload: { gameSessionId: string; gameId: string }) => ({ ok: true }))
  const stop = test.mock.fn(async () => ({}))
  const shell = {}, bar = {}, game = {}
  const imports: Record<string, unknown> = {
    vue: { ...vue, onMounted: (fn: () => void) => { mounted = fn }, onUnmounted() {}, resolveComponent: (key: string) => key },
    'vue-i18n': { useI18n: () => ({ t: (key: string) => key }) },
    'element-plus': {}, '@element-plus/icons-vue': {},
    './PlayParamsForm.vue': {}, './RemoteDevicePanel.vue': {}, './RemoteRunBar.vue': bar,
    './PlayCarrierShell.vue': shell, '../views/GameRuntimeView.vue': game,
    '../api/remoteGame': { getRemoteGameStatus: async () => state, sendRemoteGameCommand: send },
    '../api/gameRuntime': { stopGameRuntime: stop },
    '../play/gameStateStreamClient': { createGameStateStream: (opts: GameStateStreamOptions) => { stream = opts; return { start() {} } } },
    '../play/gamePagePath': { readRemoteGame: lookup },
    '../remote/remoteHostRun': runtime, '../remote/remoteHostLaunch': remoteLaunch,
    '../play/gameCatalog': gameCatalog, '../play/gameRuntimeSession': gameRuntimeSession,
    '../api/errorMessage': {}, '../play/compatibleParameters': {}, '../play/paramOrder': {}, '../utils/paramVisibility': {},
  }
  const exports = {} as { default: { setup: (props: object, ctx: object) => (ctx: object, cache: unknown[]) => vue.VNode } }
  runInNewContext(outputText, { exports, localStorage: { getItem: () => null }, require: (id: string) => {
    assert.ok(id in imports, `unexpected SFC import: ${id}`)
    return id.endsWith('.vue') ? { default: imports[id] } : imports[id]
  } })
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const render = scope.run(() => exports.default.setup({ standalone: true }, { emit, expose() {} }))!
  mounted()
  await setImmediate() // 等待 onMounted 的首次 refresh
  const update = async (next: runtime.RemoteHostRunStatus) => {
    state = next
    stream.onState(state)
    await setImmediate()
  }
  const layer = () => {
    const root = render({}, [])
    const carrier = root.type === shell ? root : (root.children as vue.VNode[]).find(node => node.type === shell)
    const nodes = (carrier?.children as vue.Slots)?.default?.()[0]?.children as vue.VNode[] | undefined
    return { carrier, bar: nodes?.find(node => node.type === bar), game: nodes?.find(node => node.type === game) }
  }
  return { update, layer, emit, lookup, send, stop }
}

test('operator mounts the preparing page, keeps it through start and unmounts on end', async (t) => {
  const panel = await mount(t)
  await panel.update({ ...ready, gameSessionId: null })
  await panel.update({ ...ready, snapshot: { ...ready.snapshot, gameSessionId: 'old' } })
  assert.equal(panel.lookup.mock.callCount(), 0)
  assert.equal(panel.layer().carrier, undefined)
  await panel.update(ready)
  const { carrier, bar, game } = panel.layer()
  assert.equal(carrier?.props?.stoppable, true)
  assert.ok(bar)
  assert.equal(game?.props?.source, 'remote')
  assert.equal(game?.props?.['page-path'], path)
  assert.equal(game?.props?.snapshot.running, false)
  await panel.update({ ...ready, snapshot: { ...ready.snapshot, running: true } })
  assert.equal(panel.layer().game?.props?.['page-path'], path)
  assert.equal(panel.lookup.mock.callCount(), 1)
  await panel.update({ ...ready, snapshot: { ...ready.snapshot, ended: true } })
  assert.equal(panel.layer().carrier, undefined)
  assert.deepEqual(panel.emit.mock.calls.map(c => Array.from(c.arguments)), [['running', false], ['running', true], ['running', false]])
})

test('both roles can stop a preparing game from the fullscreen shell', async (t) => {
  const panel = await mount(t)
  await panel.update(ready)
  await panel.layer().carrier?.props?.onStop()
  const request = panel.send.mock.calls[0]?.arguments
  assert.equal(request?.[0], 'game.stop')
  assert.equal(request?.[1].gameSessionId, 'a')
  assert.equal(request?.[1].gameId, gameId)
  await panel.update({ ...ready, role: 'owner', authorized: false })
  const { carrier, bar, game } = panel.layer()
  assert.ok(bar)
  assert.equal(game?.props?.source, 'local')
  assert.equal(carrier?.props?.stoppable, true)
  await carrier?.props?.onStop()
  assert.equal(panel.stop.mock.callCount(), 1)
})
