// Shared by the desktop renderer and the offline Flutter asset. No transport access.
const ConsoleModel = (() => {
  const levels = {
    power: ['震动强度', 'Intensity'], vibration: ['震动', 'Vibration'],
    suction: ['吸吮', 'Suction'], stroke: ['旋转', 'Rotation'], vibe: ['震动', 'Vibration'],
    a: ['电机 A', 'Motor A'], b: ['电机 B', 'Motor B'], c: ['电机 C', 'Motor C'],
    estimA: ['通道 A', 'Channel A'], estimB: ['通道 B', 'Channel B'],
    shock: ['电刺激', 'Stimulation'], axis: ['第三通道', 'Third channel'],
  }
  const sensors = {
    heart_rate: ['心率', 'Heart rate', 'bpm'], rr_interval: ['RR 间期', 'RR interval', 'ms'],
    pressure: ['压力', 'Pressure', 'kPa'], pressure1: ['踮脚压力', 'Foot pressure', 'kPa'],
    distance: ['距离', 'Distance', 'mm'], weight: ['重量', 'Weight', 'g'],
    button0: ['按键 1', 'Button 1'], button1: ['按键 2', 'Button 2'],
    temperature: ['温度', 'Temperature', '°C'], height: ['高度', 'Height', 'm'],
    quat: ['姿态', 'Attitude'], accel: ['加速度', 'Acceleration'], gyro: ['角速度', 'Gyroscope'],
    mag: ['磁场', 'Magnetic field'], open: ['锁状态', 'Lock state'],
    battery: ['电量', 'Battery', '%'], report_delay_ms: ['上报间隔', 'Report interval', 'ms'],
    motor: ['电机', 'Motor'], target_pressure: ['目标压力', 'Target pressure'],
    deflate: ['泄压状态', 'Vent state'], hr_status: ['信号状态', 'Contact'],
    power: ['上报强度', 'Reported level'], shock: ['输出状态', 'Output status'],
    heating: ['加热状态', 'Heating status'], mag_accuracy: ['磁力计精度', 'Magnetic accuracy'],
    hr_contact: ['接触状态', 'Skin contact'], breath_state: ['呼吸状态', 'Breathing state'],
    breath_intensity: ['呼吸强度', 'Breathing intensity', '%'],
    sensitivity: ['灵敏度', 'Sensitivity'],
    breath_action_en: ['呼吸事件上报', 'Breathing event reporting'],
  }
  const metrics = {
    heartRate: ['heart_rate', 'rr_interval', 'hr_status'],
    sphincterPressure: ['pressure'], tiptoePressure: ['pressure1'],
    distance: ['distance'], weight: ['weight'], attitude: ['quat', 'temperature'],
    buttonInput: ['button0'], lock: ['open'],
  }
  function fields(device) {
    const caps = new Set(device.capabilities)
    const keys = []
    if (caps.has('motors') && device.type === 'YCY_CUP') keys.push('stroke', 'vibe', 'axis')
    else if (caps.has('motors') && device.type === 'YCY_TOY') keys.push('a', 'b', 'c')
    else if (caps.has('vibration')) keys.push('vibration')
    else if (caps.has('strength')) keys.push('power')
    if (caps.has('suction')) keys.push('suction')
    if (caps.has('estim')) keys.push('estimA', 'estimB')
    else if (caps.has('shock')) keys.push('shock')
    if (caps.has('pump')) keys.push('pump')
    if (Array.isArray(device.writableLevels)) {
      for (let i = keys.length - 1; i >= 0; i--) {
        if (!device.writableLevels.includes(keys[i])) keys.splice(i, 1)
      }
    }
    if (caps.has('lock')) keys.push('release')
    if (device.type === 'TD01' && keys.includes('power')) keys.push('rhythm')
    if (keys.includes('power')) keys.push('presets')
    if (keys.some(k => k in levels || k === 'pump')) keys.push('timer')
    const reads = new Set()
    for (const cap of caps) {
      if (cap === 'tiptoePressure' && device.type === 'QTZ') continue
      for (const key of metrics[cap] || []) reads.add(key)
    }
    for (const key of Object.keys(device.data || {})) {
      if (Object.prototype.hasOwnProperty.call(sensors, key)) reads.add(key)
    }
    return { keys, reads: [...reads] }
  }
  const patterns = ['constant', 'wave', 'pulse', 'rise']
  const directChannels = new Set(['power', 'vibration', 'suction', 'stroke', 'vibe', 'a', 'b', 'c'])
  function directLevel(key, mobile) {
    return !mobile && directChannels.has(key)
  }
  const periods = [8000, 4000, 8000 / 3]
  function sample(mode, speed, elapsed, peak) {
    const t = Math.max(0, elapsed) / periods[speed]
    const gain = mode === 'wave' ? .65 - .35 * Math.cos(t * 2 * Math.PI)
      : mode === 'pulse' ? (t % 1 < .5 ? 1 : 0)
        : mode === 'rise' ? Math.min(1, t / 2) : 1
    return Math.round(peak * gain)
  }
  function order(keys, saved) {
    const list = Array.isArray(saved) ? saved.filter(k => keys.includes(k)) : []
    return [...new Set([...list, ...keys])]
  }
  function profile(device, prefs, mixed) {
    const { keys, reads } = fields(device)
    const saved = prefs?.[mixed ? 'mixed' : 'single'] || {}
    const hidden = Array.isArray(saved.hidden) ? saved.hidden : (mixed ? ['presets', 'timer'] : [])
    const scope = {}
    for (const k of reads) {
      const v = prefs?.scope?.[k]
      scope[k] = [0, 1, 2].includes(v) ? v : (['heart_rate', 'pressure', 'pressure1', 'distance', 'weight', 'quat', 'breath_intensity', 'open', 'button0', 'button1'].includes(k) ? 1 : 0)
    }
    return {
      order: order(keys, saved.order), hidden: keys.filter(k => hidden.includes(k)),
      step: [1, 5, 10].includes(saved.step) ? saved.step : 5,
      preset: [10, 15, 20].includes(saved.preset) ? saved.preset : 20, scope,
    }
  }
  return { levels, sensors, fields, patterns, sample, periods, order, profile, directLevel }
})()
if (typeof module !== 'undefined') module.exports = ConsoleModel
