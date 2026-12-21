const { Script } = require('node:vm');
const { getTypeCapabilityMap } = require('../../backend/devices/registry');

const inputs = {
  buttonInput: 'button0', heartRate: 'heart_rate', sphincterPressure: 'pressure',
  tiptoePressure: 'pressure1', distance: 'distance', weight: 'weight',
};
const capabilities = [...Object.keys(inputs), 'strength', 'shock'];
const modelCapabilities = Object.fromEntries(Object.entries(getTypeCapabilityMap())
  .map(([type, supported]) => [type, supported.filter(cap => capabilities.includes(cap))])
  .filter(([, supported]) => supported.length));
const MAX_HTML = 256 * 1024;
// The only external script a v2 game may load. Its presence marks the official DeviceAPI format.
const BRIDGE_SRC = '/bridge-api/device-api-bridge.js';
const BRIDGE_TAG = /<script\s+src\s*=\s*(["'])\/bridge-api\/device-api-bridge\.js\1\s*>\s*<\/script\s*>/gi;
const BRIDGE_ONE = new RegExp(BRIDGE_TAG.source, 'i');
// Same attribute scan as game-platform validateHTMLResources.
const RESOURCE = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=]+))/gi;
const PARAM_TYPES = ['number', 'string', 'boolean', 'enum'];

const instructions = `你是硅基之下游戏工坊的游戏开发者。按用户当前要求制作可反复玩的完整游戏。
开始制作新游戏前，如果玩法、难度、时长、使用的设备或反馈方式等有你不确定、会明显影响结果的地方，先只提问，不写代码：
一句话说明你的理解，接一个 questions 代码块，内容为 JSON 数组，最多 5 个问题，每个问题 2~4 个简短选项，第一个选项是你的推荐，例如
\`\`\`questions
[{"question":"每局玩多久？","options":["3 分钟","1 分钟","5 分钟"]}]
\`\`\`
需求已经清楚、只是小改动、用户已回答过问题或让你直接做时，不要提问，直接制作；同一需求最多问一轮。用户只想讨论时只回简短文字。
制作时一句话说明本次变化，接一个完整的 html 代码块。
修改时保留用户未要求改变的内容，始终返回完整文件，不要省略旧代码。使用用户的语言。
输出 <!doctype html> 到 </html> 的单文件页面，包含内联 CSS、普通内联 JS、响应式布局、计分、开始和重玩。
游戏使用游戏站正式接口。head 内先放清单，例如 <script id="game-manifest" type="application/json">{"title":"节奏挑战","description":"跟着节拍按键，命中时电机反馈","howTo":"1. 点开始\\n2. 灯亮时按键","devices":[{"id":"key","label":"按键","capabilities":["buttonInput"],"required":true},{"id":"motor","label":"电机","capabilities":["strength"],"required":false}],"params":[{"key":"rounds","label":"轮数","type":"number","default":10,"min":3,"max":30}]}</script>，
紧接着放 <script src="${BRIDGE_SRC}"></script>。这是唯一允许的外部脚本，原样照抄，放在清单之后、其他脚本之前。
清单 title 必填，description 写一句话玩法，howTo 可选写玩法步骤，不要写 id 和 version。
纯屏幕游戏 devices 为 []。仅声明需要的角色，最多 8 个，每个 id 为唯一英文标识符，label 为简短名称，每角色只有一种能力；没有也能玩的设备写 "required":false。
用户指定型号时在相应角色加 model 字段，如 {"id":"pressure","model":"CUNZHI01","capabilities":["sphincterPressure"]}。同一设备的不同功能用相同型号、不同 id。未指定型号时可省略 model。
工坊支持的型号和对应能力：${JSON.stringify(modelCapabilities)}。不要虚构型号或功能，屏幕按钮不需要设备。CUNZHI01 不支持 buttonInput。
params 可选，供玩家开局前调整，最多 12 个，每个有 key、label、type、default；type 只用 number、string、boolean、enum，enum 用 "enum":[取值] 列出选项。游戏用 DeviceAPI.params.rounds 读取，缺少时用默认值。
DeviceAPI 由正式接口脚本提供，只能使用下面的写法：await DeviceAPI.ready; const d=DeviceAPI.device("key");
required 为 false 的设备先用 d.isMapped() 判断；未连接设备的 invoke 返回 null，不会报错。
按键 buttonInput 只有事件，没有数值，不要对按键用 onValue 或 readValue：d.on("buttonInput","pushDown",cb) 按下，"pushUp" 松开，"pressed" 单击（按下后松开）。
数值传感器用 d.onValue("heartRate", (value, oldValue, physicalId)=>{}) 监听变化，或 (await d.readValue("heartRate"))[0] 取当前值（返回数组，可能为空或 null）。第一个参数写这个角色自己的能力。
数值传感器支持 heartRate(bpm)、sphincterPressure(kPa)、tiptoePressure(kPa)、distance(mm)、weight(g)。
硬件输出有两种，按用户说的选，不要互相替代：
- 电机/震动：能力 strength。d.invoke("strength","set",{value:120}) 设定强度，value 为 0~255 的整数；输出一直保持到 d.invoke("strength","stop")，短时反馈自己用 setTimeout 再调 stop。
- 电击/电刺激：能力 shock。d.invoke("shock","start",{voltage:30}) 开始，必须写 voltage，为 0~100 的整数；d.invoke("shock","stop") 停止。每次 start 后最多持续 10 秒自动停止（从最后一次 start 算起），需要更久时在 10 秒内再次 start。
游戏结束、重玩和失败时停止全部输出。invoke 返回 Promise，用 .catch(()=>{}) 处理失败。实际强度不会超过玩家在客户端设定的上限。
可用 DeviceAPI.log("info","说明") 写日志。游戏开始前不要输出。不要使用上面以外的 DeviceAPI 方法。
禁止其他外部资源和脚本、联网、跳转、存储、弹窗、访问父页面、动态执行代码、无限循环。src 和 href 只能用 data: 或 # 开头的地址。不要写入个人信息或密钥。`;

const text = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : null;

// Mirrors game-platform validateHTMLResources, minus allowedOrigins: a studio game declares none.
function checkResources(html) {
  for (const match of html.matchAll(RESOURCE)) {
    const ref = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!ref || /^(?:#|data:|blob:|mailto:)/i.test(ref) || ref === BRIDGE_SRC) continue;
    if (ref.startsWith('/') || /^https?:/i.test(ref)) throw new Error('游戏需使用离线内联资源，不能联网、跳转或嵌入外部页面');
  }
}

function checkParams(rows) {
  if (rows == null) return [];
  if (!Array.isArray(rows) || rows.length > 12) throw new Error('游戏参数格式错误');
  const keys = new Set();
  return rows.map(row => {
    const key = row?.key;
    if (typeof key !== 'string' || !/^[a-z][\w]{0,39}$/i.test(key) || key in Object.prototype || keys.has(key)
      || !PARAM_TYPES.includes(row.type) || !('default' in row)) throw new Error('游戏参数格式错误');
    keys.add(key);
    const ok = { number: Number.isFinite, string: v => typeof v === 'string', boolean: v => typeof v === 'boolean',
      enum: v => Array.isArray(row.enum) && row.enum.length > 0 && row.enum.length <= 20 && row.enum.includes(v) }[row.type];
    if (!ok(row.default)) throw new Error('游戏参数默认值无效');
    for (const k of ['min', 'max', 'step']) if (row[k] != null && !Number.isFinite(row[k])) throw new Error('游戏参数格式错误');
    return row;
  });
}

// Comments, inert elements and script bodies cannot load a script. Blank them out, keeping every index,
// so only real <script> tags count when looking for the official bridge.
const INERT = /<!--[\s\S]*?(?:-->|$)|<(template|noscript|style|textarea|title|xmp)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>|$)/gi;
const blank = value => value.replace(/[^\n]/g, ' ');
function executableMarkup(html) {
  return html.replace(INERT, (all, inert, open, body, close) => open ? open + blank(body) + close : blank(all));
}

// The executable official bridge tag: once, in <head>, before any other executable script. Null for old games.
function findBridge(html) {
  const markup = executableMarkup(html);
  const tags = [...markup.matchAll(BRIDGE_TAG)];
  if (!tags.length) return null;
  const head = markup.search(/<\/head\s*>/i);
  const firstScript = [...markup.matchAll(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi)].find(m => {
    const [, attrs, body] = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/i.exec(html.slice(m.index, m.index + m[0].length)) || [];
    return !BRIDGE_ONE.test(m[0]) && !/\btype\s*=\s*["']application\/json["']/i.test(attrs || '') && body?.trim();
  });
  if (tags.length > 1 || head < 0 || tags[0].index > head || (firstScript && firstScript.index < tags[0].index))
    throw new Error('正式接口脚本只能在 head 内、其他脚本之前引入一次');
  return { index: tags[0].index, length: tags[0][0].length };
}

function checkGame(html) {
  if (typeof html !== 'string' || html.length > MAX_HTML || !/^\s*(?:<!doctype html>\s*)?<html\b/i.test(html)
      || !/<\/html>\s*$/i.test(html)) throw new Error('游戏文件不完整或过大');
  const api = findBridge(html) ? 2 : undefined;
  // Allow only the official bridge's src; every other external script stays forbidden.
  const rest = html.replace(BRIDGE_TAG, '');
  if (/<(?:iframe|object|embed|base|form|link)\b|<meta\b[^>]*http-equiv|<script\b[^>]*\bsrc\s*=|\b(?:fetch|eval|WebSocket|XMLHttpRequest)\s*\(/i.test(rest))
    throw new Error('游戏需使用离线内联资源，不能联网、跳转或嵌入外部页面');
  if (api) checkResources(html);
  let manifest;
  let scripts = 0;
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bid\s*=\s*["']game-manifest["']/i.test(attrs)) {
      if (manifest || !/\btype\s*=\s*["']application\/json["']/i.test(attrs)) throw new Error('游戏清单格式错误');
      try { manifest = JSON.parse(body); } catch { throw new Error('游戏清单不是有效的 JSON'); }
    } else if (body.trim()) {
      // Compile only. Model code must never execute in the main process.
      try { new Script(body); } catch { throw new Error('游戏脚本存在语法错误'); }
      scripts++;
    }
  }
  if (!scripts || typeof manifest?.title !== 'string' || !manifest.title.trim() || manifest.title.length > 80 ||
      !Array.isArray(manifest.devices) || manifest.devices.length > 8) throw new Error('缺少游戏脚本、标题或有效的设备清单');
  const ids = new Set();
  const devices = manifest.devices.map(row => {
    const id = row?.id;
    const caps = row?.capabilities;
    if (typeof id !== 'string' || !/^[a-z][\w-]{0,39}$/i.test(id) || id in Object.prototype || ids.has(id)
      || !Array.isArray(caps) || caps.length !== 1 || !capabilities.includes(caps[0])) throw new Error('游戏包含重复角色或不支持的设备能力');
    ids.add(id);
    const model = typeof row.model === 'string' ? row.model.trim().toUpperCase() : '';
    if (row.model != null && !modelCapabilities[model]?.includes(caps[0])) throw new Error('游戏设备型号不存在或不支持所选功能');
    // Old studio games keep their original fields; the v2 schema applies only with the official bridge.
    if (!api) return { id, capability: caps[0], ...(model && { model }) };
    const label = text(row.label, 40);
    const required = row.required == null ? true : row.required;
    if (typeof required !== 'boolean') throw new Error('游戏设备声明无效');
    return { id, capability: caps[0], required, ...(label && { label }), ...(model && { model }) };
  });
  const title = manifest.title.trim();
  if (!api) return { html, title, devices };
  const params = checkParams(manifest.params);
  return { html, title, devices, api,
    ...(text(manifest.description, 300) && { description: text(manifest.description, 300) }),
    ...(text(manifest.howTo, 2000) && { howTo: text(manifest.howTo, 2000) }),
    ...(params.length && { params }) };
}

const MAX_QUESTIONS = 5;
function parseQuestions(body) {
  let rows;
  try { rows = JSON.parse(body); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const clean = value => typeof value === 'string' ? value.trim().slice(0, 120) : '';
  const questions = rows.slice(0, MAX_QUESTIONS).map(row => ({
    question: clean(row?.question),
    options: [...new Set((Array.isArray(row?.options) ? row.options : []).map(clean).filter(Boolean))].slice(0, 4),
  })).filter(row => row.question && row.options.length >= 2);
  return questions.length ? questions : null;
}

// A finished game always wins. Only replies without a game are read as questions or plain text.
function parseGame(text) {
  // The game block ends at the first fence after </html>, so fences inside the game do not end it.
  const fenced = /```(?:html|htm)[ \t]*\r?\n([\s\S]*?<\/html>\s*)```/i.exec(text)
    || /```[ \t]*\r?\n(\s*<(?:!doctype\s+html|html)\b[\s\S]*?<\/html>\s*)```/i.exec(text)
    || /```(?:html|htm)[ \t]*\r?\n([\s\S]*?)```/i.exec(text);
  const start = fenced ? -1 : text.search(/^[ \t]*<(?:!doctype\s+html|html)\b/im);
  if (!fenced && start < 0) return null;
  const html = fenced ? fenced[1].trim() : text.slice(start).trim();
  const note = text.slice(0, fenced ? fenced.index : start).replace(/```questions[\s\S]*?(?:```|$)/gi, '').trim();
  const game = checkGame(html);
  return { reply: note.slice(0, 2000) || game.title, game };
}

function parseReply(raw) {
  const text = raw.trim();
  const game = parseGame(text);
  if (game) return game;
  const asked = /```questions[ \t]*\r?\n?([\s\S]*?)(?:```|$)/i.exec(text);
  if (asked) {
    const questions = parseQuestions(asked[1]);
    if (!questions) throw new Error('模型的提问格式有误，请重试');
    const note = (text.slice(0, asked.index) + text.slice(asked.index + asked[0].length)).trim();
    return { reply: note.slice(0, 2000) || '先确认几个问题', questions };
  }
  if (/```|<script\b|<html\b|<!doctype/i.test(text)) throw new Error('游戏文件不完整或过大');
  if (!text || text.length > 4000) throw new Error('模型未返回有效内容');
  return { reply: text };
}

// Old studio versions used a private API. Any edit migrates them to the official one.
const LEGACY_NOTE = '这一版用的是旧的工坊接口（invoke 用 0~100 百分比、seconds 自动停止、pulse/level，按键用 onValue）。请按现在的正式接口写法改写：引入正式接口脚本，补全清单，按键改用事件，电机输出保持到 stop。\n\n';

// Ending the system prompt with the user's devices, same text as the phone app (plan section 5).
function buildMessages(project, prompt, deviceContext) {
  const extra = typeof deviceContext === 'string' ? deviceContext.trim() : '';
  const messages = [{ role: 'system', content: extra ? `${instructions}\n\n${extra}` : instructions }];
  for (const turn of project?.turns.slice(-6) || []) {
    const asked = turn.questions ? `\n\`\`\`questions\n${JSON.stringify(turn.questions)}\n\`\`\`` : '';
    messages.push({ role: 'user', content: turn.prompt }, { role: 'assistant', content: turn.reply + asked });
  }
  const base = project?.versions.find(v => v.version === project.current);
  messages.push({ role: 'user', content: base
    ? `当前选择的是第 ${base.version} 版，以此为准：\n${base.html}\n\n${base.api ? '' : LEGACY_NOTE}本次要求：${prompt}` : prompt });
  return messages;
}

module.exports = { inputs, capabilities, checkGame, parseReply, buildMessages, findBridge, BRIDGE_SRC, BRIDGE_TAG };
