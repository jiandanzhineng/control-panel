const { Script } = require('node:vm');
const { parse } = require('acorn');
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

const instructions = `你是硅基之下游戏工坊的游戏开发者。按用户当前要求制作可反复玩的完整游戏。
需要用户做关键选择、或用户只想讨论时只回简短文字；否则一句话说明本次变化，接一个完整的 html 代码块。
修改时保留用户未要求改变的内容，始终返回完整文件，不要省略旧代码。使用用户的语言。
输出 <!doctype html> 到 </html> 的单文件页面，包含内联 CSS、普通内联 JS、响应式布局、计分、开始和重玩。
必须在 head 内含清单，例如 <script id="game-manifest" type="application/json">{"title":"节奏挑战","devices":[{"id":"key","capabilities":["buttonInput"]},{"id":"motor","capabilities":["strength"]}]}</script>。
纯屏幕游戏 devices 为 []。仅声明需要的角色，最多 8 个，每个 id 为唯一英文标识符，每角色只有一种能力。
用户指定型号时在相应角色加 model 字段，如 {"id":"pressure","model":"CUNZHI01","capabilities":["sphincterPressure"]}。同一设备的不同功能用相同型号、不同 id。未指定型号时可省略 model。
工坊支持的型号和对应能力：${JSON.stringify(modelCapabilities)}。不要虚构型号或功能，屏幕按钮不需要设备。CUNZHI01 不支持 buttonInput。
全局已注入 DeviceAPI，不要导入任何脚本。const d=DeviceAPI.device("key"); await DeviceAPI.ready;
传感器用 d.onValue("buttonInput", value=>{}) 监听数值变化，或 await d.readValue("buttonInput") 取当前数值（可能 null）。
输入支持 buttonInput(0松开/1按下)、heartRate(bpm)、sphincterPressure(kPa)、tiptoePressure(kPa)、distance(mm)、weight(g)。
唯一硬件输出为短时电机反馈：DeviceAPI.device("motor").invoke("strength","set",{value:15})，value 为 0~20 的整数百分比，最长 1 秒，间隔至少 3 秒。
电击或电刺激只能模拟：清单用 {"id":"spark","capabilities":["shock"]}，调用 DeviceAPI.device("spark").invoke("shock","pulse",{level:15})，level 为 1~100 的整数模拟等级。明确说明仅模拟，不得用电机代替。包含 shock 的游戏仅可模拟试玩。
只在玩家主动开始后反馈。提供屏幕按钮等可独立操作的替代方案。不要假设有任何其他 API。
禁止外部资源、联网、跳转、存储、弹窗、访问父页面、动态执行代码、无限循环。不要写入个人信息或密钥。`;

function checkGame(html) {
  if (typeof html !== 'string' || html.length > MAX_HTML || !/^\s*(?:<!doctype html>\s*)?<html\b/i.test(html)
      || !/<\/html>\s*$/i.test(html)) throw new Error('游戏文件不完整或过大');
  if (/<(?:iframe|object|embed|base|form|link)\b|<meta\b[^>]*http-equiv|<script\b[^>]*\bsrc\s*=|\b(?:fetch|eval|WebSocket|XMLHttpRequest)\s*\(/i.test(html))
    throw new Error('游戏需使用离线内联资源，不能联网、跳转或嵌入外部页面');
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
    return { id, capability: caps[0], ...(model && { model }) };
  });
  return { html, title: manifest.title.trim(), devices };
}

function rewriteMotorCalls(body, id) {
  const unsupported = () => { throw new Error('无法自动转换，请让模型改为纯模拟电击'); };
  const direct = node => node?.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
    !node.callee.computed && node.callee.object.name === 'DeviceAPI' && node.callee.property.name === 'device' &&
    node.arguments.length === 1 && node.arguments[0].value === id;
  const names = new Set();
  const ambiguous = new Set();
  const calls = [];
  const stack = [];
  try { stack.push(parse(body, { ecmaVersion: 'latest' })); } catch { unsupported(); }
  while (stack.length) {
    const node = stack.pop();
    if (node.type === 'VariableDeclarator' || node.type === 'AssignmentExpression') {
      const target = node.id || node.left;
      const value = node.init || node.right;
      if (target.type === 'Identifier' && value && value.value !== null) {
        if (direct(value)) names.add(target.name);
        else ambiguous.add(target.name);
      }
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
      const member = node.callee;
      if ((member.computed ? member.property.value : member.property.name) === 'invoke') calls.push(node);
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) stack.push(item);
      } else if (child?.type) stack.push(child);
    }
  }
  let pulses = 0;
  for (const call of calls.sort((a, b) => b.start - a.start)) {
    const target = call.callee.object;
    const [cap, action, params] = call.arguments;
    if (!(direct(target) || (target.type === 'Identifier' && names.has(target.name) && !ambiguous.has(target.name))) ||
        cap?.value !== 'strength' || call.callee.computed) unsupported();
    let level = 0;
    if (action?.value === 'set' && call.arguments.length === 3) {
      const field = params.type === 'ObjectExpression' && params.properties[0];
      if (!field || params.properties.length !== 1 || field.computed || (field.key?.name ?? field.key?.value) !== 'value')
        unsupported();
      level = field.value.value;
      if (!Number.isInteger(level) || level < 0 || level > 20) unsupported();
    } else if (action?.value !== 'stop' || call.arguments.length !== 2) unsupported();
    if (level) pulses++;
    const replacement = level ? `('shock','pulse',{level:${level}})` : "('shock','stop')";
    body = body.slice(0, call.callee.end) + replacement + body.slice(call.end);
  }
  return { body, pulses };
}

// Only translate the old, unambiguous single-motor contract. Never run model code here.
function convertLegacyFeedback(html) {
  const { devices } = checkGame(html);
  const outputs = devices.filter(d => ['strength', 'shock'].includes(d.capability));
  if (outputs.length !== 1 || outputs[0].capability !== 'strength' || !/电击|电刺激/.test(html))
    throw new Error('不是可转换的旧版电击游戏');
  let pulses = 0;
  const next = html.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi, (_, open, body, close) => {
    if (/\bid\s*=\s*["']game-manifest["']/i.test(open)) {
      const manifest = JSON.parse(body);
      const role = manifest.devices.find(d => d.id === outputs[0].id);
      role.capabilities = ['shock'];
      if (role.model && !modelCapabilities[outputs[0].model]?.includes('shock')) delete role.model;
      return open + JSON.stringify(manifest).replace(/</g, '\\u003c') + close;
    }
    const script = rewriteMotorCalls(body, outputs[0].id);
    pulses += script.pulses;
    return open + script.body + close;
  });
  if (!pulses) throw new Error('没有找到可转换的电机调用，请让模型改为纯模拟电击');
  return checkGame(next);
}

function parseReply(raw) {
  const text = raw.trim();
  const fenced = /```(?:html|htm)?\s*\r?\n([\s\S]*?)```/i.exec(text);
  const start = text.search(/<!doctype\s+html\b|<html\b/i);
  if (!fenced && start < 0 && !/```|<script\b/i.test(text)) {
    if (!text || text.length > 4000) throw new Error('模型未返回有效内容');
    return { reply: text };
  }
  const html = fenced ? fenced[1].trim() : text.slice(start).trim();
  const note = text.slice(0, fenced ? fenced.index : Math.max(0, start)).trim();
  const game = checkGame(html);
  return { reply: note.slice(0, 2000) || game.title, game };
}

function buildMessages(project, prompt) {
  const messages = [{ role: 'system', content: instructions }];
  for (const turn of project?.turns.slice(-6) || []) {
    messages.push({ role: 'user', content: turn.prompt }, { role: 'assistant', content: turn.reply });
  }
  const base = project?.versions.find(v => v.version === project.current);
  messages.push({ role: 'user', content: base
    ? `当前选择的是第 ${base.version} 版，以此为准：\n${base.html}\n\n本次要求：${prompt}` : prompt });
  return messages;
}

module.exports = { inputs, capabilities, checkGame, parseReply, buildMessages, convertLegacyFeedback };
