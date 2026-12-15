<template>
  <iframe ref="frame" sandbox="allow-scripts" :title="t('nav.freeConsole')"
    :srcdoc="html" class="free-console" @load="attach" />
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useActivePlay } from '../composables/useActivePlay'
import { useTheme } from '../composables/useTheme'
import page from '../free-console/index.html?raw'
import css from '../free-console/console.css?raw'
import model from '../free-console/model.js?raw'
import script from '../free-console/console.js?raw'

const { t, locale } = useI18n()
const { resolved } = useTheme()
const { activePlay } = useActivePlay()
const frame = ref<HTMLIFrameElement>()
const html = page.replace('<link rel="stylesheet" href="console.css">', () => `<style>${css}</style>`)
  .replace('<script src="model.js"><\/script>', () => `<script>${model}<\/script>`)
  .replace('<script src="console.js"><\/script>', () => `<script>${script}<\/script>`)
const storage = 'free-console.prefs.v1'
let port: MessagePort | null = null
let session = ''
let leaving = false

async function request(method: string, payload: object) {
  // Use the app's same-origin proxy. The legacy preload rewrites relative
  // string URLs to a different origin without the main-frame credential.
  const response = await fetch(new URL(`/api/free-console/${method}`, location.origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), keepalive: method === 'close',
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

function appearance() {
  return { locale: locale.value, theme: resolved.value, mobile: false }
}

function close() {
  const old = session
  session = ''
  if (old) void request('close', { session: old }).catch(() => {})
}

// The isolated renderer never has access to the Electron preload or the REST API.
function attach() {
  if (leaving || !frame.value?.contentWindow) return
  port?.close()
  close()
  const { port1, port2 } = new MessageChannel()
  port = port1
  port1.onmessage = async ({ data }) => {
    const { method, requestId, ...params } = data
    if (port !== port1 || leaving) return
    try {
      let result
      if (method === 'open') {
        close()
        const reply = await request('open', {})
        if (leaving || port !== port1) {
          await request('close', { session: reply.session })
          return
        }
        session = reply.session
        let prefs
        try { prefs = JSON.parse(localStorage.getItem(storage) || 'null') } catch { /* use defaults */ }
        result = { ...appearance(), session, prefs }
      } else {
        if (!session || params.session !== session) throw new Error('Session expired')
        if (method === 'save') {
          localStorage.setItem(storage, JSON.stringify(params.prefs))
          result = { ok: true }
        } else if (method === 'close') {
          close()
          result = { ok: true }
        } else if (method === 'sync' || method === 'send') {
          if (method === 'send' && params.kind === 'set' && (activePlay.value || document.hidden))
            throw new Error('Busy')
          result = await request(method, params)
          if (method === 'sync' && activePlay.value) result.locked = true
        } else throw new Error('Unsupported')
      }
      port1.postMessage({ requestId, result })
    } catch {
      port1.postMessage({ requestId, result: { error: 'request_failed' } })
    }
  }
  frame.value.contentWindow.postMessage('free-console', '*', [port2])
}
watch([locale, resolved], () => port?.postMessage(appearance()))
onBeforeUnmount(() => {
  leaving = true
  port?.close()
  close()
})
</script>

<style scoped>
.free-console { display: block; width: 100%; height: 100%; min-height: 360px; border: 0; }
</style>
