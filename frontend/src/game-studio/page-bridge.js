// Injected before the game. The host alone knows the selected physical devices.
// official: the game targets the game site's DeviceAPI (v2), so this mirrors its names and semantics.
// mapped: role ids bound to a device, known before the game runs like the official deviceMap.
((official, params, mapped) => {
  const values = new Map()
  const listeners = new Map()
  const pending = new Map()
  let port
  let next = 0
  let resolve
  const ready = new Promise(done => { resolve = done })
  const report = (message, reason, line, column) => {
    const text = String(message || '游戏运行出错').slice(0, 240)
    const send = () => port.postMessage({ error: text, reason, line, column })
    if (port) send()
    else ready.then(send)
  }
  addEventListener('error', event => report(event.message, event.error?.name, event.lineno, event.colno))
  addEventListener('unhandledrejection', event => report(event.reason?.message, 'rejection'))
  // Round and clamp model-written numbers; the host validates the result again.
  const clamp = (n, min, max, fallback) => Number.isFinite(Number(n)) ? Math.min(max, Math.max(min, Math.round(Number(n)))) : fallback
  // Old studio games: percent levels with a duration.
  function legacy(capability, action, input) {
    const shock = capability === 'shock'
    if ((!shock && capability !== 'strength') || (action !== 'stop' && action !== 'set' && action !== 'pulse'))
      throw new Error('不支持的操作')
    const value = action === 'stop' ? 0 : clamp(input?.level ?? input?.value, 0, 100, 0)
    return { capability, value, seconds: clamp(input?.seconds, 1, shock ? 10 : 60, 1) }
  }
  // Official runtime: strength.set {value 0~255}, shock.start {voltage 0~100, default 24}; both hold until stop.
  function v2(capability, action, input) {
    if (capability === 'strength' && (action === 'set' || action === 'stop'))
      return { capability, action, value: action === 'stop' ? 0 : clamp(Number(input?.value) || 0, 0, 255, 0) }
    if (capability === 'shock' && (action === 'start' || action === 'stop'))
      return { capability, action, value: action === 'stop' ? 0 : clamp(input?.voltage ?? 24, 0, 100, 0) }
    throw new Error('不支持的操作')
  }
  window.DeviceAPI = {
    ready,
    device(id) {
      return {
        isMapped: () => mapped.includes(id),
        readValue: async () => official ? (values.has(id) ? [values.get(id)] : []) : values.get(id) ?? null,
        onValue(capability, fn) {
          if (!listeners.has(id)) listeners.set(id, new Set())
          listeners.get(id).add(fn)
        },
        offValue(capability, fn) { listeners.get(id)?.delete(fn) },
        async invoke(capability, action, input) {
          await ready
          if (official && !mapped.includes(id)) throw new Error('设备未映射')
          const body = official ? v2(capability, action, input) : legacy(capability, action, input)
          const request = ++next
          return new Promise((done, fail) => {
            pending.set(request, { done, fail })
            port.postMessage({ request, id, ...body })
          })
        },
      }
    },
    params,
    log(level, message) {
      const method = ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'log'
      console[method](String(message))
    },
  }
  addEventListener('message', event => {
    if (event.source !== parent || port || event.data !== 'game-studio' || !event.ports[0]) return
    port = event.ports[0]
    port.onmessage = ({ data }) => {
      if (data.request) {
        const waiter = pending.get(data.request)
        pending.delete(data.request)
        if (data.error) waiter?.fail(new Error(data.error))
        else waiter?.done({ ok: true })
        return
      }
      // Apply a device's whole sample before notifying any of its role listeners.
      const sample = Object.entries(data.values)
      const changes = sample.filter(([id, value]) => values.has(id) && value !== values.get(id) && value !== null)
        .map(([id, value]) => [id, value, values.get(id)])
      for (const [id, value] of sample) values.set(id, value)
      for (const [id, value, old] of changes) listeners.get(id)?.forEach(fn => official ? fn(value, old, id) : fn(value))
      resolve()
    }
  })
})(__STUDIO_OFFICIAL__, __STUDIO_PARAMS__, __STUDIO_MAPPED__)
