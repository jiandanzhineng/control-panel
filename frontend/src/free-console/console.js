/* global ConsoleModel */
(() => {
  'use strict'
  const M = ConsoleModel
  const $ = id => document.getElementById(id)
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c])
  let english = false, mobile = false, mixed = true, selected = '', draft = null
  let prefs = { order: [], devices: {} }, locked = true, error = '', session = ''
  let devices = new Map(), layout = '', port, requestId = 0, seq = 0, generation = 0, reason = ''
  let unresolved = []
  const pending = new Map(), runs = new Map(), logs = []
  const t = (zh, en) => english ? en : zh
  const fields = {
    ...M.levels, rhythm: ['震动节奏', 'Rhythm'], presets: ['快捷档位', 'Presets'],
    timer: ['定时停止', 'Auto stop'], release: ['释放', 'Release'], pump: ['泵', 'Pump'],
  }
  const modes = [['恒定', 'Steady'], ['波浪', 'Wave'], ['脉冲', 'Pulse'], ['渐强', 'Rise']]
  const tempo = [['慢', 'Slow'], ['中', 'Mid'], ['快', 'Fast']]
  const icons = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`
  const keyOf = d => JSON.stringify([d.type, d.id])
  const profile = (d, group = mixed) => M.profile(d, prefs.devices[keyOf(d)], group)
  const rawMotor = (d, k = 'power') => !mobile && d.type === 'CUNZHI01' && k === 'power'
  const levelMax = (d, k) => k === 'pump' ? 1 : rawMotor(d, k) ? 255 : 100
  const presetValue = (d, percent) => Math.round(percent * levelMax(d, 'power') / 100)
  const nameOf = d => `${d.name || d.type} · ${d.id.slice(-4)}`
  const outputs = d => M.fields(d).keys.filter(k => k in M.levels || k === 'pump')
  const canStop = d => outputs(d).length || d.capabilities.includes('stop')
  const limited = r => !!(r.levels.shock || r.levels.estimA || r.levels.estimB || r.levels.axis || r.levels.pump)
  const stamp = value => `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`
  const ready = r => Object.values(r.levels).some(n => n > 0)
  const hiddenLevels = d => {
    const p = profile(d), r = state(d)
    return outputs(d).filter(k => r.levels[k] > 0 && p.hidden.includes(k) &&
      !(k === 'power' && p.order.includes('presets') && !p.hidden.includes('presets')))
  }
  const current = (d, r) => devices.get(d.id)?.epoch === d.epoch && runs.get(d.id) === r
  const active = r => r.running || r.pending || r.uncertain
  function state(d) {
    if (!runs.has(d.id)) runs.set(d.id, {
      levels: {}, mode: 0, speed: 1, duration: 300, running: false, paused: false,
      pending: false, uncertain: false, version: 0, phase: 0, end: 0, remaining: 0,
    })
    return runs.get(d.id)
  }
  function record(d, message) {
    logs.unshift({ time: new Date().toLocaleTimeString(), text: `${nameOf(d)} · ${message}` })
    logs.splice(8)
  }
  function fail(text) {
    error = text
    notice()
  }
  window.consoleReply = (id, result) => {
    const task = pending.get(id)
    if (!task) return
    pending.delete(id)
    clearTimeout(task.timer)
    if (!result || result.error) task.reject(new Error(result?.error || 'Invalid response'))
    else task.resolve(result)
  }
  function rpc(method, payload = {}) {
    const id = ++requestId
    return new Promise((resolve, reject) => {
      const msg = { session, ...payload, method, requestId: id }
      const timer = setTimeout(() => window.consoleReply(id, { error: 'timeout' }), 3200)
      pending.set(id, { timer, resolve, reject })
      try {
        if (port) port.postMessage(msg)
        else window.ConsoleHost.postMessage(JSON.stringify(msg))
      } catch {
        window.consoleReply(id, { error: 'offline' })
      }
    })
  }
  function save() {
    rpc('save', { prefs }).catch(() => fail(t('布局保存失败', 'Could not save layout')))
  }
  const unconfirmed = () => t('停止未确认，请检查设备', 'Stop unconfirmed. Check the device.')
  async function stop(d, pause = false) {
    const r = state(d)
    const version = ++r.version
    if (r.running) {
      r.phase += performance.now() - r.start
      r.remaining = Math.max(0, r.end - performance.now())
    }
    r.running = r.paused = false
    r.confirming = false
    r.pending = true
    r.stopping = true
    if (!pause) r.levels = {}
    try {
      const result = await rpc('send', { id: d.id, epoch: d.epoch, kind: 'stop', seq: ++seq })
      if (!result.ok) throw new Error('stop')
      if (!current(d, r) || r.version !== version) return
      r.uncertain = false
      r.paused = pause && r.remaining > 0
      record(d, r.paused ? t('已暂停', 'Paused') : t('已发送停止', 'Stop sent'))
    } catch {
      if (current(d, r) && r.version === version) {
        r.uncertain = true
        fail(`${nameOf(d)} · ${unconfirmed()}`)
      }
    } finally {
      if (current(d, r) && r.version === version) {
        r.stopping = r.pending = false
        render()
      }
    }
  }
  function stopAll() {
    for (const d of devices.values()) {
      const r = state(d)
      if (d.connected && canStop(d)) void stop(d)
      else {
        r.levels = {}
        r.paused = r.confirming = false
      }
    }
    render()
  }
  // A device has one in-flight set. A stop invalidates completions, including
  // coalesced slider changes. Never replay a delayed sample or a failed write.
  async function send(d, tick = false) {
    const r = state(d)
    if (!r.running || locked || !d.connected || document.hidden || !current(d, r)) return
    if (r.pending) { if (!tick) r.changed = true; return }
    const now = performance.now()
    if (now >= r.end) return stop(d)
    // Send only changed channels during a run. A motor adjustment must not
    // re-trigger a previously confirmed protected output.
    const levels = r.dirty?.size
      ? Object.fromEntries([...r.dirty].map(k => [k, r.levels[k]]))
      : { ...r.levels }
    r.dirty?.clear()
    if (d.type === 'TD01' && r.mode) {
      levels.power = M.sample(M.patterns[r.mode], r.speed, now - r.start + r.phase, levels.power || 0)
    }
    if (tick && r.lastPower === levels.power) return
    r.lastPower = levels.power
    r.changed = false
    r.pending = true
    const version = r.version
    const seconds = Math.max(1, Math.ceil((r.end - now) / 1000))
    try {
      const scale = rawMotor(d) && Object.hasOwn(levels, 'power') ? { powerScale: 255 } : {}
      const result = await rpc('send', { id: d.id, epoch: d.epoch, kind: 'set', levels, ...scale, seconds, seq: ++seq })
      if (!result.ok) throw new Error('rejected')
      if (r.version !== version || !current(d, r)) return
      r.pending = false
      if (!tick) {
        record(d, t('指令已发送', 'Command sent'))
        updateLive()
      }
      if (r.changed) void send(d)
    } catch {
      if (!current(d, r) || version !== r.version) return
      fail(`${nameOf(d)} · ${t('发送失败，正在停止', 'Write failed; stopping')}`)
      void stop(d)
    }
  }
  function start(d) {
    const r = state(d)
    if (locked || !d.connected || active(r) || !ready(r) || document.hidden) return
    if (hiddenLevels(d).length) return
    const duration = Math.min(limited(r) ? 10 : 900, r.duration)
    if (limited(r) && !r.confirming) { r.confirming = true; render(); return }
    r.confirming = false
    if (!r.paused) r.phase = 0
    r.start = performance.now()
    r.end = r.start + (r.paused ? Math.min(r.remaining, duration * 1000) : duration * 1000)
    r.running = true
    r.paused = false
    r.dirty?.clear()
    r.version++
    void send(d)
    render()
  }
  function adjust(d, k, value) {
    const r = state(d)
    if (locked || !d.connected || r.uncertain || r.stopping || !outputs(d).includes(k)) return
    const next = Math.min(levelMax(d, k), Math.max(0, Math.round(value)))
    const restricted = ['shock', 'estimA', 'estimB', 'pump', 'axis'].includes(k)
    if (restricted && r.running && next > (r.levels[k] || 0)) {
      fail(t('请先暂停，再调整并确认启动', 'Pause before increasing this output'))
      render()
      return
    }
    r.confirming = false
    r.levels[k] = next
    if (r.running && !ready(r)) void stop(d)
    else if (r.running) {
      if (rawMotor(d)) (r.dirty ??= new Set()).add(k)
      void send(d)
    } else if (M.directLevel(k, mobile) && next > 0) {
      // A direct start replaces staged settings, never resumes another channel.
      r.levels = { [k]: next }
      start(d)
      return
    } else if (!ready(r)) {
      r.paused = false
    }
    render()
  }
  setInterval(() => {
    const now = performance.now()
    for (const d of devices.values()) {
      const r = state(d)
      if (!r.running) continue
      if (now >= r.end) void stop(d)
      else if (d.type === 'TD01' && r.mode && now - (r.tick || 0) >= 400) {
        r.tick = now
        void send(d, true)
      }
    }
    updateTimes()
  }, 100)

  function appearance(config) {
    english = config.locale?.startsWith('en') || false
    mobile = !!config.mobile
    document.documentElement.lang = english ? 'en' : 'zh'
    document.documentElement.className = `${mobile ? 'mobile' : 'desktop'} ${config.theme === 'light' ? 'light' : ''}`
  }
  let syncing = false, reopenRequired = false
  async function sync() {
    if (!session || syncing || document.hidden) return
    syncing = true
    const rev = generation
    try {
      const reply = await rpc('sync')
      if (rev !== generation) return
      const next = new Map(reply.devices.map(d => [d.id, d]))
      for (const [id, old] of devices) {
        const d = next.get(id)
        const changed = d && M.fields(d).keys.join() !== M.fields(old).keys.join()
        if (!d || old.type !== d.type || d.epoch !== old.epoch || !d.connected || changed) {
          const r = runs.get(id)
          if (changed && d.connected && old.epoch === d.epoch && r && active(r) && !reply.locked) {
            shutdown(true)
            return
          }
          if (r && active(r)) fail(`${nameOf(old)} · ${unconfirmed()}`)
          runs.delete(id)
        }
      }
      devices = next
      // The host invalidates its runs on takeover. Do not send an explicit
      // device-wide stop into the new owner's session.
      if (reply.locked && !locked) runs.clear()
      locked = !!reply.locked
      reason = reply.reason || ''
      unresolved = reply.unresolved || []
      if (unresolved.length && error.endsWith(unconfirmed())) error = ''
      reopenRequired = !!reply.reopenRequired
      const signature = JSON.stringify([locked, reason, unresolved, reopenRequired, ...[...devices.values()].map(d =>
        [d.id, d.type, d.name, d.epoch, d.connected, d.connectionType, M.fields(d)])])
      if (!devices.has(selected)) selected = devices.keys().next().value || ''
      if (signature !== layout) {
        layout = signature
        draft = null
        render()
      } else updateLive()
    } catch {
      if (rev === generation) shutdown(true)
    } finally {
      if (rev === generation) syncing = false
    }
  }
  async function open() {
    if (document.hidden) return
    const rev = ++generation
    try {
      const config = await rpc('open')
      if (rev !== generation) {
        void rpc('close', { session: config.session }).catch(() => {})
        return
      }
      session = config.session
      appearance(config)
      if (config.prefs?.devices && typeof config.prefs.devices === 'object' && !Array.isArray(config.prefs.devices))
        prefs = config.prefs
      await sync()
    } catch {
      if (rev === generation) shutdown(true)
    }
  }
  function shutdown(failed) {
    ++generation
    if (session) void rpc('close').catch(() => {})
    if ([...runs.values()].some(active)) error = unconfirmed()
    else if (failed) error = t('设备服务连接中断', 'Device service unavailable')
    session = layout = reason = ''
    unresolved = []
    reopenRequired = false
    syncing = false
    locked = true
    draft = null
    devices.clear()
    runs.clear()
    render()
  }
  document.addEventListener('visibilitychange', () => document.hidden ? shutdown(false) : open())
  window.addEventListener('pagehide', () => shutdown(false))
  setInterval(sync, 1000)

  const button = (action, label, style = '', disabled = false, attrs = '') =>
    `<button type="button" data-action="${action}" class="${style}" ${disabled ? 'disabled' : ''} ${attrs}>${label}</button>`
  const pressed = yes => `aria-pressed="${yes}"`
  const title = text => `title="${esc(text)}" aria-label="${esc(text)}"`
  const options = (values, value, label) => values.map(v =>
    `<option value="${v}" ${v === value ? 'selected' : ''}>${label(v)}</option>`).join('')
  const deviceAttr = d => `data-device="${esc(d.id)}"`
  const sorted = () => M.order([...devices.keys()], prefs.order).map(id => devices.get(id))
  const caption = (d, k) => {
    if (k === 'power' && d.type === 'TD01' && state(d).mode) return t('震动上限', 'Peak intensity')
    if (k === 'power' && d.type !== 'TD01') return t('电机强度', 'Motor intensity')
    if (k === 'axis' && mobile) return t('加热', 'Heat')
    return t(...fields[k])
  }
  function status(d) {
    const r = state(d)
    if (!d.connected) return t('离线', 'Offline')
    if (r.stopping) return t('正在停止', 'Stopping')
    if (r.uncertain || unresolved.some(item => item.id === d.id)) return t('停止未确认', 'Check device')
    if (r.running) return t('运行中', 'Running')
    if (r.paused) return t('已暂停', 'Paused')
    if (locked) return t('只读', 'Read only')
    return canStop(d) ? t('待机', 'Idle') : t('在线', 'Online')
  }
  function avatar(d) {
    const key = new Map([['TD01', 'pebble'], ['DGLAB', 'duo'], ['YCY_EMS', 'duo'], ['HRM', 'heart']]).get(d.type)
    return key ? `<svg class="device-image" aria-hidden="true"><use href="#pic-${key}"/></svg>` :
      `<span class="generic">${icons(canStop(d) ? 'Cpu' : 'Activity')}</span>`
  }
  function deviceTitle(d) {
    const r = state(d)
    return `${avatar(d)}<span class="name"><b>${esc(d.name || d.type)}</b>
      <small class="${r.running ? 'live' : ''}">${esc(d.type)} · ${esc(d.id.slice(-4))} · ${status(d)}
      ${r.running || r.paused ? '<time data-remaining></time>' : ''}</small></span>`
  }
  function reading(d, k) {
    const data = d.data || {}, v = data[k]
    if (!d.connected || v == null || v === '') return '—'
    if (['heart_rate', 'rr_interval'].includes(k) && (v <= 0 || (data.hr_status && data.hr_status !== 'ok'))) return '—'
    if (k === 'hr_status') return ({ stale: t('无新数据', 'Stale'), no_contact: t('未接触', 'No contact'), ok: t('正常', 'OK') })[v] || v
    if (k === 'open') return Number(v) === 1 ? t('已释放', 'Open') : t('已闭合', 'Closed')
    const value = typeof v === 'object' ? JSON.stringify(v) : typeof v === 'number' ? Number(v.toFixed(2)) : v
    return `${String(value).slice(0, 96)} ${M.sensors[k][2] || ''}`.trim()
  }
  function readings() {
    const result = []
    for (const d of sorted()) {
      const scope = profile(d).scope
      for (const [key, area] of Object.entries(scope)) {
        if (mixed ? !area : selected !== d.id && area !== 2) continue
        const label = t(...M.sensors[key])
        const pin = area === 2 ? t('取消常驻', 'Unpin') : t('控制台常驻', 'Pin to console')
        result.push(`<div class="reading ${key === 'heart_rate' ? 'heart' : ''}" ${deviceAttr(d)}>
          <div>${button('unit', `${icons(key === 'heart_rate' ? 'HeartPulse' : 'Activity')}${label}`, 'link', !!draft)}
            <small>${esc(nameOf(d))}</small></div>
          <strong data-reading="${key}">${esc(reading(d, key))}</strong>
          ${button('pin:' + key, icons(area === 2 ? 'PinOff' : 'Pin'), 'icon-btn', !!draft, title(pin) + ' ' + pressed(area === 2))}
        </div>`)
      }
    }
    return result.join('')
  }
  function rhythm(d, disabled) {
    const r = state(d), peak = r.levels.power || 0
    const symbols = ['M2 10H46', 'M2 10Q7.5 -5 13 10T24 10T35 10T46 10',
      'M2 17H9V3H18V17H28V3H37V17H46', 'M2 17L30 3H46']
    const points = Array.from({ length: 161 }, (_, i) =>
      `${i},${33 - .3 * M.sample(M.patterns[r.mode], r.speed, i * 50, peak)}`).join(' ')
    return `<div class="rhythm">
      <div class="line"><b>${t(...fields.rhythm)}</b>
      <div class="tabs">${tempo.map((pair, i) => button('speed:' + i, t(...pair), '', disabled || !r.mode, pressed(i === r.speed))).join('')}</div></div>
      <div class="grid">${modes.map((pair, i) => button('mode:' + i,
        `<svg viewBox="0 0 48 20" aria-hidden="true"><path d="${symbols[i]}"/></svg>${t(...pair)}`, 'mode', disabled, pressed(i === r.mode))).join('')}</div>
      <div class="preview">${button('preview', icons('CirclePlay') + t('目标预览', 'Preview'), 'link')}
        <svg viewBox="0 0 160 36" preserveAspectRatio="none" aria-hidden="true">
          <polyline points="${points}"/><path class="playhead" d="M0 0V36"/></svg>
        <span data-target>${peak}%</span></div>
    </div>`
  }
  function field(d, k, p, disabled) {
    const r = state(d), v = r.levels[k] || 0
    if (k === 'rhythm') return rhythm(d, disabled)
    if (k === 'presets') return `<div class="grid">${[1, 2, 3, 4].map(i => {
      const value = presetValue(d, i * p.preset)
      return button('preset:' + value, rawMotor(d) ? value : `${value}%`, '', disabled, pressed(value === r.levels.power))
    }).join('')}</div>`
    if (k === 'timer') {
      const restricted = limited(r)
      return `<label class="line">${icons('Timer')}${t(...fields.timer)}
        <select data-field="timer" ${disabled || r.running ? 'disabled' : ''}>${options(
          restricted ? [1, 3, 5, 10] : [5, 10, 30, 60, 180, 300, 600, 900],
          restricted ? Math.min(r.duration, 10) : r.duration, n => n < 60 ? `${n} s` : `${n / 60} min`)}</select></label>`
    }
    if (k === 'release') return button('release', icons('LockOpen') + t('释放锁', 'Release lock'), 'release', disabled)
    if (k === 'pump') return `<label class="line">${t('泵 · 注水', 'Water pump')}<input data-field="pump" type="checkbox" ${v ? 'checked' : ''} ${disabled || r.running ? 'disabled' : ''}></label>`
    const label = caption(d, k), max = levelMax(d, k)
    return `<div class="level">
      <b>${label}${rawMotor(d, k) ? '<small>0–255</small>' : ''}</b><output data-num="${k}">${v}${max === 100 ? '%' : ''}</output>
      <div class="slider">${button('minus:' + k, icons('Minus'), 'round', disabled || !v, title(t('降低', 'Decrease ') + label))}
      <input type="range" aria-label="${label}" min="0" max="${max}" value="${v}" data-level="${k}" style="--value:${v * 100 / max}%" ${disabled ? 'disabled' : ''}>
      ${button('plus:' + k, icons('Plus'), 'round', disabled || v === max, title(t('提高', 'Increase ') + label))}</div></div>`
  }
  function panel(d) {
    const p = profile(d), r = state(d)
    const visible = p.order.filter(k => !p.hidden.includes(k))
    const needsStop = unresolved.some(item => item.id === d.id)
    const disabled = locked || !d.connected || r.uncertain || r.stopping || needsStop
    if (mixed && !visible.length && !active(r) && !r.paused && !canStop(d) && M.fields(d).reads.length) return ''
    const hidden = hiddenLevels(d)
    if (mixed && !visible.length && !needsStop && !active(r) && !r.paused && !hidden.length && p.order.length) return ''
    const toggle = r.running ? t('暂停', 'Pause') : r.paused ? t('继续', 'Resume') : t('开始', 'Start')
    const showToggle = r.running || r.paused || limited(r) || !outputs(d).some(k => M.directLevel(k, mobile))
    const duration = Math.min(r.duration, limited(r) ? 10 : 900)
    return `<article ${deviceAttr(d)}>
      <div class="device-head">
        ${button('unit', deviceTitle(d), 'device-name', false, title(nameOf(d)))}
        <div class="commands">
        ${outputs(d).length && showToggle ? button('toggle', icons(r.running ? 'Pause' : 'Play') + toggle,
          'primary', disabled || (!r.running && (!ready(r) || hidden.length > 0))) : ''}
        ${canStop(d) ? button('stop', icons('CircleStop') + t('停止', 'Stop'), '', locked || !d.connected || r.stopping) : ''}
        </div>
      </div>
      ${!mixed ? `<div class="detail">${esc(d.connectionType)} · ${esc(d.id)}</div>` : ''}
      ${hidden.length ? `<div class="hidden-levels">${t('隐藏通道有设定值', 'Hidden settings')}: ${hidden.map(k => caption(d, k)).join(', ')}</div>` : ''}
      ${r.confirming && !hidden.length ? `<div class="confirm">${t('确认启动', 'Confirm start')} · ${duration} s
        ${button('abort', t('取消', 'Cancel'))}${button('confirm', t('确认', 'Confirm'), 'primary', disabled)}</div>` : ''}
      ${visible.length ? `<div class="fields">${visible.map(k => field(d, k, p, disabled)).join('')}</div>` : ''}
      ${!visible.length && !M.fields(d).reads.length ? `<div class="detail">${canStop(d) ? t('仅支持停止', 'Stop only') : t('无可用的直接控制项', 'Direct control unavailable')}</div>` : ''}
    </article>`
  }
  function move(k, i, length) {
    return `<div class="move">${button('up:' + k, icons('ArrowUp'), 'icon-btn', i === 0, title(t('上移', 'Move up')))}
      ${button('down:' + k, icons('ArrowDown'), 'icon-btn', i === length - 1, title(t('下移', 'Move down')))}</div>`
  }
  function editPanel(d, i, count) {
    const p = draft.profiles.get(d.id)
    const scopes = [t('仅本设备', 'This device'), t('设备＋混合', 'Device + mix'), t('控制台常驻', 'Always visible')]
    return `<article ${deviceAttr(d)} data-drag="device">
      <div class="device-head">${mixed ? grip() : ''}<b>${esc(nameOf(d))}</b>${mixed ? move('device', i, count) : ''}</div>
      ${p.order.map((k, pos) => `<div class="edit-row" data-drag="${k}">${grip()}
        <label><input type="checkbox" data-slot="${k}" ${p.hidden.includes(k) ? '' : 'checked'}>${caption(d, k)}</label>
        ${move(k, pos, p.order.length)}</div>`).join('')}
      ${outputs(d).some(k => !rawMotor(d, k)) ? `<label class="edit-row">${rawMotor(d) ? t('百分比通道步长', 'Percentage step') : t('加减步长', 'Step')}<select data-field="step">${options([1, 5, 10], p.step, n => n + '%')}</select></label>` : ''}
      ${p.order.includes('presets') && !p.hidden.includes('presets') ? `<label class="edit-row">${t(...fields.presets)}
        <select data-field="preset">${options([10, 15, 20], p.preset, n => [1, 2, 3, 4].map(x => presetValue(d, n * x)).join(' / ') + (rawMotor(d) ? '' : '%'))}</select></label>` : ''}
      ${Object.entries(p.scope).map(([k, val]) => `<label class="edit-row">${t(...M.sensors[k])}
        <select data-scope="${k}">${options([0, 1, 2], val, n => scopes[n])}</select></label>`).join('')}
    </article>`
  }
  function grip() {
    return `<span draggable="true" class="handle" title="${t('拖动排序', 'Drag to reorder')}">${icons('GripVertical')}</span>`
  }
  function beginEdit(reset = false) {
    draft = {
      order: reset ? [...devices.keys()] : sorted().map(d => d.id),
      profiles: new Map([...devices].map(([id, d]) => [id, reset ? M.profile(d, null, mixed) : profile(d)])),
    }
  }
  function applyEdit() {
    if (mixed) prefs.order = M.order([...draft.order, ...(Array.isArray(prefs.order) ? prefs.order : [])], draft.order)
    for (const [id, p] of draft.profiles) {
      if (!mixed && id !== selected) continue
      const key = keyOf(devices.get(id))
      const { scope, ...layout } = p
      prefs.devices[key] = { ...prefs.devices[key], scope, [mixed ? 'mixed' : 'single']: layout }
    }
    draft = null
    save()
  }
  function notice() {
    const reopen = reopenRequired || reason === 'reopen-required'
    const warning = unresolved.length ? unresolved.map(d => `${nameOf(d)} · ${d.connected
      ? t('停止未确认，请再次点击停止', 'Stop unconfirmed. Press Stop again.')
      : t('停止未确认，请重连设备后点击停止', 'Stop unconfirmed. Reconnect the device and press Stop.')}`).join('；') :
      reason === 'stop-unconfirmed' ? unconfirmed() :
      reopen ? t('控制会话已结束', 'Session ended') :
      locked && session ? t('游戏、远程或升级占用中，当前只读', 'Read only during play, remote sessions or updates') : ''
    const msg = error || warning
    const action = reopen ? button('retry', t('重新连接', 'Reconnect')) :
      error && session ? button('dismiss', icons('X'), 'icon-btn', false, title(t('关闭', 'Dismiss'))) : ''
    $('notice').innerHTML = msg ? `<span>${esc(msg)}</span>${action}` : ''
  }
  const deviceAt = el => devices.get(el.closest('[data-device]')?.dataset.device)
  function updateTimes() {
    document.querySelectorAll('[data-remaining]').forEach(el => {
      const d = deviceAt(el)
      if (!d) return
      const r = state(d)
      const value = stamp(Math.ceil(Math.max(0, r.paused ? r.remaining : r.end - performance.now()) / 1000))
      if (el.textContent !== value) el.textContent = value
    })
  }
  function updateLive() {
    document.querySelectorAll('[data-reading]').forEach(el => {
      const d = deviceAt(el)
      el.textContent = d ? reading(d, el.dataset.reading) : '—'
    })
    const log = $('log')
    if (log) log.innerHTML = logs.map(item => `<div>${esc(item.text)}<small>${esc(item.time)}</small></div>`).join('')
    updateTimes()
  }
  const stopButton = () => button('all', icons('CircleStop') + t('全部停止', 'Stop all'), 'stop-all',
    locked || !session || ![...devices.values()].some(d => d.connected && canStop(d)))
  function render() {
    const list = draft ? draft.order.map(id => devices.get(id)).filter(Boolean) : sorted()
    const focus = document.activeElement
    const last = focus?.dataset, id = focus?.closest('[data-device]')?.dataset.device
    const tabs = `<div class="tabs">${button('mix', icons('LayoutGrid') + t('混合控制', 'Mix'), '', !!draft, pressed(mixed))}
      ${button('single', icons('Cpu') + t('单设备', 'Device'), '', !!draft, pressed(!mixed))}</div>`
    const actions = draft ? `${button('reset', icons('RotateCcw'), 'icon-btn', false, title(t('恢复默认', 'Reset layout')))}
      ${button('cancel', t('取消', 'Cancel'))}${button('save', icons('Check') + t('保存', 'Save'), 'primary')}` :
      button('edit', icons('SlidersHorizontal') + t('编辑面板', 'Edit'), 'edit', !list.length)
    const heading = mobile ? `${list.filter(d => d.connected).length} ${t('台在线', 'online')}` : t('自由控制台', 'Free console')
    $('top').innerHTML = `<div class="bar"><h1>${draft ? t('编辑面板', 'Edit layout') : heading}</h1>
      <div class="commands">${actions}${mobile ? '' : stopButton()}</div></div>${mobile ? tabs : ''}`
    notice()
    $('devices').innerHTML = `${mobile ? '' : tabs}${!mobile || !mixed ? `<div class="devices">${list.map(d =>
      button('unit', deviceTitle(d), 'unit', !!draft, `${deviceAttr(d)} ${pressed(!mixed && selected === d.id)}`)).join('')}</div>` : ''}`
    const visible = list.filter(d => mixed || selected === d.id)
    const body = visible.map((d, i) => draft ? editPanel(d, i, visible.length) : panel(d)).join('')
    const metrics = draft ? '' : readings()
    const empty = !session ? (error ? button('retry', t('重新连接', 'Reconnect')) : t('正在连接…', 'Connecting…')) :
      list.length ? t('未选择控件', 'No controls selected') : t('暂无设备，请在设备管理中连接', 'No devices. Connect a device in Devices.')
    $('content').innerHTML = body || (metrics ? '' : `<div class="empty">${empty}</div>`)
    $('info').innerHTML = `${metrics ? `<section class="readings">${metrics}</section>` : ''}
      ${!mobile && list.length ? `<section class="history"><b>${icons('History')}${t('操作记录', 'Activity')}</b><div id="log"></div></section>` : ''}`
    const activeNames = list.filter(d => state(d).running && (!mixed && d.id !== selected || draft)).map(nameOf)
    $('foot').innerHTML = mobile ? `${activeNames.length ? `<small>${esc(activeNames.join(', '))} · ${t('运行中', 'Running')}</small>` : ''}${stopButton()}` : ''
    updateLive()
    if (last) {
      const key = ['level', 'action', 'field', 'scope', 'slot'].find(k => last[k])
      if (key) [...document.querySelectorAll(`[data-${key}]`)].find(el =>
        el.dataset[key] === last[key] && el.closest('[data-device]')?.dataset.device === id)?.focus({ preventScroll: true })
    }
  }
  function reorder(d, k, delta) {
    const list = k === 'device' ? draft.order : draft.profiles.get(d.id).order
    const index = list.indexOf(k === 'device' ? d.id : k)
    const target = index + delta
    if (index >= 0 && target >= 0 && target < list.length) list.splice(target, 0, list.splice(index, 1)[0])
  }
  let dragging
  document.addEventListener('dragstart', e => {
    const item = e.target.closest('.handle')?.closest('[data-drag]')
    if (!draft || !item) return e.preventDefault()
    dragging = item
    e.dataTransfer.setData('text/plain', item.dataset.drag)
    e.dataTransfer.effectAllowed = 'move'
  })
  function dropTarget(e) {
    if (!draft || !dragging?.isConnected) return null
    const el = e.target.closest(dragging.dataset.drag === 'device' ? 'article' : '.edit-row[data-drag]')
    return el?.parentElement === dragging.parentElement ? el : null
  }
  function clearMark() {
    document.querySelector('.drop')?.classList.remove('drop')
  }
  document.addEventListener('dragover', e => {
    const el = dropTarget(e)
    clearMark()
    if (el) { e.preventDefault(); el.classList.add('drop') }
  })
  document.addEventListener('dragend', () => { dragging = null; clearMark() })
  document.addEventListener('drop', e => {
    e.preventDefault()
    const el = dropTarget(e)
    if (!el) return
    const siblings = [...el.parentElement.children].filter(item => item.dataset.drag)
    reorder(deviceAt(dragging), dragging.dataset.drag, siblings.indexOf(el) - siblings.indexOf(dragging))
    dragging = null
    render()
  })
  function preview(button, r) {
    const container = button.closest('.preview')
    const head = container.querySelector('.playhead'), value = container.querySelector('[data-target]')
    const start = performance.now(), peak = r.levels.power || 0
    button.disabled = true
    function frame(now) {
      if (!head.isConnected) return
      const dt = now - start
      if (dt >= 8000) {
        button.disabled = false
        head.style.opacity = 0
        value.textContent = `${peak}%`
        return
      }
      value.textContent = `${M.sample(M.patterns[r.mode], r.speed, dt, peak)}%`
      head.setAttribute('transform', `translate(${dt / 50} 0)`)
      head.style.opacity = 1
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  }
  document.addEventListener('input', e => {
    const el = e.target
    if (!el.dataset.level) return
    el.style.setProperty('--value', el.value * 100 / el.max + '%')
    el.closest('.level').querySelector('output').textContent = el.value + (el.max === '100' ? '%' : '')
  })
  document.addEventListener('change', e => {
    const el = e.target, d = deviceAt(el)
    if (!d) return
    const { field, slot, scope, level } = el.dataset
    if (draft) {
      const p = draft.profiles.get(d.id)
      if (slot) p.hidden = el.checked ? p.hidden.filter(k => k !== slot) : [...p.hidden, slot]
      if (scope) p.scope[scope] = Number(el.value)
      if (field === 'step' || field === 'preset') p[field] = Number(el.value)
      render()
    } else if (level) adjust(d, level, Number(el.value))
    else if (field === 'pump') adjust(d, 'pump', Number(el.checked))
    else if (field === 'timer' && !state(d).running) {
      state(d).duration = Number(el.value)
      state(d).confirming = false
      render()
    }
  })
  document.addEventListener('click', async e => {
    const btn = e.target.closest('button[data-action]')
    if (!btn || btn.disabled) return
    const [action, key] = btn.dataset.action.split(':')
    const d = deviceAt(btn), r = d && state(d)
    if (['mix', 'single', 'unit', 'edit'].includes(action)) {
      for (const entry of runs.values()) entry.confirming = false
    }
    switch (action) {
      case 'retry': error = ''; shutdown(false); void open(); return
      case 'dismiss': error = ''; break
      case 'mix': mixed = true; break
      case 'single': mixed = false; break
      case 'unit': selected = d.id; mixed = false; break
      case 'all': stopAll(); return
      case 'stop': void stop(d); break
      case 'toggle':
        if (r.running) void stop(d, true)
        else if (!r.confirming) start(d)
        break
      case 'abort': r.confirming = false; break
      case 'confirm': if (r.confirming) start(d); break
      case 'preview': preview(btn, r); return
      case 'plus': case 'minus':
        adjust(d, key, (r.levels[key] || 0) + (action === 'plus' ? 1 : -1) * (rawMotor(d, key) ? 1 : profile(d).step))
        return
      case 'preset': adjust(d, 'power', Number(key)); return
      case 'mode': case 'speed':
        r[action] = Number(key)
        r.phase = 0
        r.start = performance.now()
        if (r.running) void send(d)
        break
      case 'release':
        btn.disabled = true
        try {
          const reply = await rpc('send', { id: d.id, epoch: d.epoch, kind: 'release', seq: ++seq })
          if (!reply.ok) throw new Error('release')
          record(d, t('已发送释放请求', 'Release sent'))
        } catch { fail(t('释放未确认', 'Release unconfirmed')) }
        break
      case 'pin': {
        const id = keyOf(d), p = profile(d)
        p.scope[key] = p.scope[key] === 2 ? 1 : 2
        prefs.devices[id] = { ...prefs.devices[id], scope: p.scope }
        save()
        break
      }
      case 'edit': beginEdit(); break
      case 'reset': beginEdit(true); break
      case 'cancel': draft = null; break
      case 'save': applyEdit(); break
      case 'up': case 'down': reorder(d, key, action === 'up' ? -1 : 1); break
    }
    render()
  })
  if (window.ConsoleHost) void open()
  else window.addEventListener('message', e => {
    if (port || e.source !== parent || e.data !== 'free-console' || !e.ports[0]) return
    port = e.ports[0]
    port.onmessage = ({ data }) => {
      if (data.requestId) window.consoleReply(data.requestId, data.result)
      else { appearance(data); render() }
    }
    void open()
  })
})()
