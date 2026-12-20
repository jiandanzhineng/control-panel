// Injected before the game. The host alone knows the selected physical devices.
(() => {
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
  window.DeviceAPI = {
    ready,
    device(id) {
      return {
        isMapped: () => values.has(id),
        readValue: async () => values.get(id) ?? null,
        onValue(capability, fn) {
          if (!listeners.has(id)) listeners.set(id, new Set())
          listeners.get(id).add(fn)
        },
        offValue(capability, fn) { listeners.get(id)?.delete(fn) },
        async invoke(capability, action, params) {
          await ready
          const shock = capability === 'shock'
          if ((!shock && capability !== 'strength') || (action !== 'stop' && action !== 'set' && action !== 'pulse'))
            throw new Error('不支持的操作')
          // Round and clamp model-written numbers; the host validates the result again.
          const clamp = (n, min, max, fallback) => Number.isFinite(Number(n)) ? Math.min(max, Math.max(min, Math.round(Number(n)))) : fallback
          const value = action === 'stop' ? 0 : clamp(params?.level ?? params?.value, 0, 100, 0)
          const seconds = clamp(params?.seconds, 1, shock ? 10 : 60, 1)
          const request = ++next
          return new Promise((done, fail) => {
            pending.set(request, { done, fail })
            port.postMessage({ request, id, capability, value, seconds })
          })
        },
      }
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
      for (const [id, value] of sample) values.set(id, value)
      for (const [id, value] of changes) listeners.get(id)?.forEach(fn => fn(value))
      resolve()
    }
  })
})()
