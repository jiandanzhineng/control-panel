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
必须在 head 内含清单，例如 <script id="game-manifest" type="application/json">{"title":"节奏挑战","devices":[{"id":"key","capabilities":["buttonInput"]},{"id":"motor","capabilities":["strength"]}]}</script>。
纯屏幕游戏 devices 为 []。仅声明需要的角色，最多 8 个，每个 id 为唯一英文标识符，每角色只有一种能力。
用户指定型号时在相应角色加 model 字段，如 {"id":"pressure","model":"CUNZHI01","capabilities":["sphincterPressure"]}。同一设备的不同功能用相同型号、不同 id。未指定型号时可省略 model。
工坊支持的型号和对应能力：${JSON.stringify(modelCapabilities)}。不要虚构型号或功能，屏幕按钮不需要设备。CUNZHI01 不支持 buttonInput。
全局已注入 DeviceAPI，不要导入任何脚本。const d=DeviceAPI.device("key"); await DeviceAPI.ready;
传感器用 d.onValue("buttonInput", value=>{}) 监听数值变化，或 await d.readValue("buttonInput") 取当前数值（可能 null）。
输入支持 buttonInput(0松开/1按下)、heartRate(bpm)、sphincterPressure(kPa)、tiptoePressure(kPa)、distance(mm)、weight(g)。
硬件输出有两种，按用户说的选，不要互相替代：
- 电机/震动：能力 strength，如 DeviceAPI.device("motor").invoke("strength","set",{value:40,seconds:3})。value 为 0~100 的整数强度百分比，seconds 为持续秒数（1~60 的整数，默认 1），到时自动停止；invoke("strength","stop") 立即停止。
- 电击/电刺激：能力 shock，如 DeviceAPI.device("spark").invoke("shock","pulse",{level:30,seconds:1})。level 为 1~100 的整数强度百分比，seconds 为 1~10 的整数（默认 1）；invoke("shock","stop") 立即停止。
同一角色再次调用会覆盖上一次的强度和时长；需要持续输出时在到时前再次调用。实际强度不会超过玩家在客户端设定的上限。
游戏开始前不要输出。不要假设有任何其他 API。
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

function buildMessages(project, prompt) {
  const messages = [{ role: 'system', content: instructions }];
  for (const turn of project?.turns.slice(-6) || []) {
    const asked = turn.questions ? `\n\`\`\`questions\n${JSON.stringify(turn.questions)}\n\`\`\`` : '';
    messages.push({ role: 'user', content: turn.prompt }, { role: 'assistant', content: turn.reply + asked });
  }
  const base = project?.versions.find(v => v.version === project.current);
  messages.push({ role: 'user', content: base
    ? `当前选择的是第 ${base.version} 版，以此为准：\n${base.html}\n\n本次要求：${prompt}` : prompt });
  return messages;
}

module.exports = { inputs, capabilities, checkGame, parseReply, buildMessages };
