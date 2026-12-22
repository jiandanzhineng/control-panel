// Streaming chat completion reader: SSE parsing, idle/connect timers and progress.
// Only delta.content is kept; reasoning text is counted for progress and dropped.
const IDLE_MS = 120000;
const MAX_CONTENT = 4 * 1024 * 1024;
// A single SSE event (or an unterminated line) larger than this is not a sane chat chunk.
const MAX_PENDING = 8 * 1024 * 1024;

const timeoutError = () => Object.assign(new Error('模型响应超时'), { timeout: true });
const tooLarge = () => new Error('模型响应过大');

// Incremental SSE decoder: feed text, get back the data payload of each completed event.
// Handles LF, CRLF and CR line ends split across chunks, comments and multi-line data.
function createSseParser() {
  let buffer = '';
  let data = null;
  function line(text, out) {
    if (text === '') {
      if (data !== null) out.push(data);
      data = null;
      return;
    }
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    if (field !== 'data') return;
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    data = data === null ? value : `${data}\n${value}`;
    if (data.length > MAX_PENDING) throw tooLarge();
  }
  function push(text, end = false) {
    buffer += text;
    const out = [];
    const pattern = /\r\n|\r|\n/g;
    let start = 0;
    let match;
    while ((match = pattern.exec(buffer))) {
      // A trailing CR may be the first half of a CRLF in the next chunk.
      if (match[0] === '\r' && match.index === buffer.length - 1 && !end) break;
      line(buffer.slice(start, match.index), out);
      start = pattern.lastIndex;
    }
    buffer = buffer.slice(start);
    if (buffer.length > MAX_PENDING) throw tooLarge();
    if (end) { if (buffer) line(buffer, out); buffer = ''; line('', out); }
    return out;
  }
  return { push, end: () => push('', true) };
}

// One timer for both phases: arm(IDLE_MS) before fetch (waiting for response headers) and before
// each read. Node fetch cannot time TCP/TLS connect separately, so the header wait uses IDLE_MS.
function createWatchdog(signal) {
  const controller = new AbortController();
  let timer;
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    arm(ms) { clearTimeout(timer); timer = setTimeout(() => controller.abort(timeoutError()), ms); },
    stop() { clearTimeout(timer); },
    fired: () => controller.signal.aborted,
  };
}

// A mocked or already-received body does not watch the fetch signal, so race each read.
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function handle(data, state, fail) {
  if (data === '[DONE]') { state.done = true; return; }
  let chunk;
  try { chunk = JSON.parse(data); } catch { throw new Error('接口未返回兼容的对话响应'); }
  if (chunk?.error) throw chunk.error.code === 'STUDIO_TIMEOUT' ? timeoutError() : fail();
  const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined;
  const delta = choice?.delta;
  if (typeof delta?.content === 'string' && delta.content) {
    state.bytes += Buffer.byteLength(delta.content);
    if (state.bytes > MAX_CONTENT) throw tooLarge();
    state.text += delta.content;
    state.newlines += delta.content.split('\n').length - 1;
  }
  if (typeof delta?.reasoning_content === 'string') state.thinking += delta.reasoning_content.length;
  if (choice?.finish_reason) state.finish = choice.finish_reason;
}

// Reads an SSE chat completion and returns the full reply text.
// fail(): the error for an upstream error event or a stream that ends without finishing.
// onProgress({ thinking, lines }) is throttled to one call per PROGRESS_MS.
const PROGRESS_MS = 250;
async function readStream(response, { signal, arm = () => {}, fail, onProgress = () => {}, idleMs = IDLE_MS,
  progressMs = PROGRESS_MS }) {
  const parser = createSseParser();
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  const state = { text: '', bytes: 0, newlines: 0, thinking: 0, finish: null, done: false };
  let reported = { thinking: 0, lines: 0 }, last = 0;
  try {
    while (!state.done) {
      arm(idleMs);
      const { done, value } = await abortable(reader.read(), signal);
      const events = done ? parser.end() : parser.push(decoder.decode(value, { stream: true }));
      for (const data of events) {
        handle(data, state, fail);
        if (state.done) break;
      }
      const progress = { thinking: state.thinking, lines: state.text ? state.newlines + 1 : 0 };
      if ((progress.thinking !== reported.thinking || progress.lines !== reported.lines) &&
          Date.now() - last >= progressMs) {
        reported = progress;
        last = Date.now();
        onProgress(progress);
      }
      if (done) break;
    }
  } finally { reader.cancel().catch(() => {}); }
  if (!state.done && !state.finish) throw fail();
  if (state.finish === 'length') throw new Error(TRUNCATED);
  return state.text;
}

const TRUNCATED = '模型输出被截断，请简化需求或换用支持更长输出的模型';
module.exports = { abortable, createSseParser, createWatchdog, readStream, timeoutError, TRUNCATED, IDLE_MS, MAX_CONTENT };
