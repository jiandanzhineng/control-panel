const MOTOR_KEYS = { YCY_TOY: ['a', 'b', 'c'], YCY_CUP: ['stroke', 'vibe', 'axis'] };
const EXECUTION = new Set(['strength', 'motors', 'vibration', 'suction', 'shock', 'estim', 'pump']);
const LIMITED = new Set(['shock', 'estimA', 'estimB', 'pump', 'axis']);

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function requireShape(value, keys) {
  if (!isObject(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw failure(400, 'FREE_CONSOLE_INVALID_REQUEST', '请求字段无效');
  }
}

function validateSend(body) {
  requireShape(body, ['session', 'id', 'epoch', 'seq', 'kind', 'levels', 'seconds', 'powerScale']);
  if (typeof body.id !== 'string' || !body.id.trim() || body.id.length > 256
    || typeof body.epoch !== 'string' || !/^[1-9]\d{0,15}$/.test(body.epoch)
    || !Number.isSafeInteger(body.seq) || body.seq < 1
    || !['set', 'stop', 'release'].includes(body.kind)) {
    throw failure(400, 'FREE_CONSOLE_INVALID_REQUEST', 'id、epoch、seq 或 kind 无效');
  }
  if (body.kind === 'set') {
    if (!isObject(body.levels) || Object.keys(body.levels).length === 0
      || !Number.isInteger(body.seconds) || body.seconds < 1 || body.seconds > 900) {
      throw failure(400, 'FREE_CONSOLE_INVALID_LEVELS', '需要非空通道和 1–900 秒的整数时长');
    }
  } else if (Object.hasOwn(body, 'levels') || Object.hasOwn(body, 'seconds') || Object.hasOwn(body, 'powerScale')) {
    throw failure(400, 'FREE_CONSOLE_INVALID_REQUEST', '停止和释放不接受通道或时长');
  }
}

function canStop(device) {
  // The YCY API bridge only offers a global stop, not a stop scoped to this device.
  return !device.bridge && (device.type === 'RT01' || device.capabilities.some(key => EXECUTION.has(key)));
}

function writableFields(device) {
  if (device.bridge) return [];
  const caps = new Set(device.capabilities);
  const motors = caps.has('motors') && Object.hasOwn(MOTOR_KEYS, device.type) ? MOTOR_KEYS[device.type] : [];
  const keys = [...motors];
  if (keys.length === 0) {
    if (caps.has('vibration')) keys.push('vibration');
    else if (caps.has('strength')) keys.push('power');
  }
  if (caps.has('suction')) keys.push('suction');
  if (caps.has('estim') && device.splitChannels) keys.push('estimA', 'estimB');
  if (caps.has('shock') && !caps.has('estim') && device.protectedOutput) keys.push('shock');
  if (caps.has('pump') && device.directBrand) keys.push('pump');
  return keys.filter(key => key !== 'axis' || device.directBrand);
}

function publicCapabilities(device) {
  const levels = writableFields(device);
  const caps = device.capabilities.filter(key => {
    if (!EXECUTION.has(key)) return true;
    if (key === 'estim') return levels.includes('estimA');
    if (key === 'motors') return Object.hasOwn(MOTOR_KEYS, device.type) && MOTOR_KEYS[device.type].some(level => levels.includes(level));
    return levels.includes(key === 'strength' ? 'power' : key);
  });
  if (canStop(device)) caps.push('stop');
  return caps;
}

function validateLevels(device, levels, seconds, powerScale) {
  const keys = writableFields(device);
  if (powerScale !== undefined && (powerScale !== 255 || device.type !== 'CUNZHI01' || !Object.hasOwn(levels, 'power'))) {
    throw failure(400, 'FREE_CONSOLE_INVALID_LEVELS', '电机量程无效');
  }
  for (const [key, level] of Object.entries(levels)) {
    const max = key === 'pump' ? 1 : key === 'power' && powerScale === 255 ? 255 : 100;
    if (!keys.includes(key)
      || !Number.isInteger(level) || level < 0 || level > max) {
      throw failure(400, 'FREE_CONSOLE_INVALID_LEVELS', '设备不支持该通道，或通道数值无效');
    }
    if (level > 0 && LIMITED.has(key) && seconds > 10) {
      throw failure(422, 'FREE_CONSOLE_DURATION', '该通道只支持短时操作');
    }
  }
}

// Inputs have already been validated; command names and payload shape never come from clients.
function buildSet(device, levels, seconds, powerScale) {
  const commands = [];
  const usedMotors = (Object.hasOwn(MOTOR_KEYS, device.type) ? MOTOR_KEYS[device.type] : [])
    .filter(key => Object.hasOwn(levels, key));
  const to255 = value => Math.round(value * 255 / 100);
  if (usedMotors.length) {
    const channels = Object.fromEntries(usedMotors.map(key => [key, to255(levels[key])]));
    // The transport merges partial motor frames with state from other pages. Never carry heat forward.
    if (device.type === 'YCY_CUP') channels.axis ??= 0;
    commands.push({ capability: 'motors', action: 'set', input: { channels }, keys: usedMotors });
  }
  for (const key of ['estimA', 'estimB']) {
    if (!Object.hasOwn(levels, key)) continue;
    commands.push({ capability: 'estim', action: 'set',
      input: { channel: key.slice(-1), intensity: to255(levels[key]) }, keys: [key] });
  }
  if (Object.hasOwn(levels, 'pump')) {
    commands.push({ capability: 'pump', action: levels.pump ? 'start' : 'stop',
      input: levels.pump ? { ss: seconds } : {}, keys: ['pump'] });
  }
  if (Object.hasOwn(levels, 'shock')) {
    // Only expose the existing protected range. Never change the device's
    // protection setting, or use an operation's nonzero default.
    const voltage = Math.round(levels.shock * 36 / 100);
    commands.push({ capability: 'shock', action: voltage ? 'start' : 'stop',
      input: voltage ? { voltage } : {}, keys: ['shock'] });
  }
  for (const key of ['power', 'vibration', 'suction']) {
    if (!Object.hasOwn(levels, key)) continue;
    commands.push({ capability: key === 'power' ? 'strength' : key, action: 'set',
      input: { value: key === 'power' && powerScale !== 255 ? to255(levels[key]) : levels[key] }, keys: [key] });
  }
  if (!commands.length) throw failure(422, 'FREE_CONSOLE_STOP_ONLY', '请用 stop 停止只读通道');
  return commands;
}

module.exports = { buildSet, canStop, failure, isObject, publicCapabilities, requireShape,
  validateLevels, validateSend, writableFields };
