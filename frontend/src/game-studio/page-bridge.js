// Injected before the game. The host alone knows the selected physical devices.
// official: the game targets the game site's DeviceAPI (v2), so this mirrors its names and semantics.
// roles: { [role id]: { capability, physical } } for roles bound to a device, like the official deviceMap.
((official, params, roles) => {
  const values = new Map()
  // v2 subscriptions are keyed by capability (and event), like device-api-bridge.js. Old games key by role.
  const listeners = new Map()
  const listen = (key, fn) => { if (!listeners.has(key)) listeners.set(key, new Set()); listeners.get(key).add(fn) }
  const emit = (key, ...args) => listeners.get(key)?.forEach(fn => fn(...args))
  const mapped = id => Object.hasOwn(roles, id)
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
        isMapped: () => mapped(id),
        async readValue(capability) {
          if (!official) return values.get(id) ?? null
          if (!mapped(id)) return []
          if (roles[id].capability !== capability) throw new Error('设备不支持该能力')
          return [capability === 'buttonInput' ? null : values.get(id) ?? null]
        },
        onValue(capability, fn) { listen(official ? `${id}:${capability}` : id, fn) },
        offValue(capability, fn) { listeners.get(official ? `${id}:${capability}` : id)?.delete(fn) },
        // buttonInput events: pushDown, pushUp and pressed.
        on(capability, event, fn) { if (official) listen(`${id}:${capability}:${event}`, fn) },
        off(capability, event, fn) { listeners.get(`${id}:${capability}:${event}`)?.delete(fn) },
        async invoke(capability, action, input) {
          await ready
          // The official runtime answers null for a device the player did not map.
          if (official && !mapped(id)) return null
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
      const physical = id => roles[id]?.physical
      for (const [id, names] of Object.entries(data.events || {})) {
        for (const name of names) emit(`${id}:buttonInput:${name}`, { props: {}, changed: null,
          msg: name === 'pressed' ? { method: 'action', action: 'key_clicked' } : { method: name === 'pushDown' ? 'low' : 'high' },
          physicalId: physical(id) })
      }
      // Apply a device's whole sample before notifying any of its role listeners. v2 buttons carry no value.
      const sample = Object.entries(data.values || {}).filter(([id]) => !official || roles[id]?.capability !== 'buttonInput')
      const changes = sample.filter(([id, value]) => values.has(id) && value !== values.get(id) && value !== null)
        .map(([id, value]) => [id, value, values.get(id)])
      for (const [id, value] of sample) values.set(id, value)
      for (const [id, value, old] of changes) {
        if (official) emit(`${id}:${roles[id]?.capability}`, value, old, physical(id))
        else emit(id, value)
      }
      resolve()
    }
  })
})(__STUDIO_OFFICIAL__, __STUDIO_PARAMS__, __STUDIO_ROLES__)
