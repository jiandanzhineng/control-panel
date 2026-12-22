const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createStore, complete, FREE_CONFIG } = require('../../electron/game-studio/store');
const { createSseParser, TRUNCATED } = require('../../electron/game-studio/stream');
const { createDiagnostics } = require('../../electron/game-studio/diagnostics');

const personal = { baseUrl: 'https://example.org/v1', model: 'example' };
const key = 'fake-test-credential';
const event = obj => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
const content = text => event({ choices: [{ delta: { content: text } }] });
const thinking = text => event({ choices: [{ delta: { reasoning_content: text } }] });
const finish = reason => event({ choices: [{ delta: {}, finish_reason: reason }] });

// A streaming response from byte chunks; hang keeps the body open after the last chunk.
function respond(chunks, { type = 'text/event-stream; charset=utf-8', hang = false } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? enc.encode(chunk) : chunk);
      if (!hang) controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': type } });
}
let fetcher;
const serve = response => { fetcher = jest.spyOn(global, 'fetch').mockResolvedValue(response); };
afterEach(() => fetcher?.mockRestore());

test('parser joins multi-line data, ignores comments and other fields, and accepts LF, CRLF and CR', () => {
  const parser = createSseParser();
  expect(parser.push(': ping\n\nevent: x\nid: 1\ndata: a\r\ndata:b\r\n\r\ndata: c\r\rdata: d')).toEqual(['a\nb', 'c']);
  expect(parser.end()).toEqual(['d']);
});

test('parser keeps a CR split from its LF across chunks as one line end', () => {
  const parser = createSseParser();
  expect(parser.push('data: a\r')).toEqual([]);
  expect(parser.push('\n\r')).toEqual([]);
  expect(parser.push('\ndata: b\n\n')).toEqual(['a', 'b']);
});

test('personal API streams: request asks for stream with usage; content concatenates, reasoning is dropped', async () => {
  serve(respond([': ping\n\n', thinking('想一想'), content('Hello'), 'data: {"choices":\ndata: [{"delta":{"content":" world"}}]}\n\n',
    event({ choices: [] }), finish('stop'), event('[DONE]')]));
  const onStatus = jest.fn();
  await expect(complete(personal, key, [{ role: 'user', content: 'hi' }], undefined, onStatus)).resolves.toBe('Hello world');
  const [url, options] = fetcher.mock.calls[0];
  expect(url).toBe('https://example.org/v1/chat/completions');
  expect(JSON.parse(options.body)).toEqual({ model: 'example', stream: true, stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'hi' }] });
  expect(options.headers.Authorization).toBe(`Bearer ${key}`);
  expect(onStatus).toHaveBeenCalledWith(200);
});

test('events split at every byte, including CRLF and multi-byte characters, still parse', async () => {
  const text = [thinking('思考'), content('第一行\n'), content('第二行 ✓'), finish('stop'), 'data: [DONE]\r\n\r\n']
    .join('').replace(/\n\n/g, '\r\n\r\n');
  const bytes = new TextEncoder().encode(text);
  serve(respond([...bytes].map(b => Uint8Array.of(b))));
  await expect(complete({ ...FREE_CONFIG }, 'account', [], undefined)).resolves.toBe('第一行\n第二行 ✓');
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ model: FREE_CONFIG.model, stream: true, messages: [] });
});

test('[DONE] ends the reply even when the connection stays open', async () => {
  serve(respond([content('done early'), event('[DONE]')], { hang: true }));
  await expect(complete(personal, key, [], undefined, undefined, undefined, { idleMs: 5000 })).resolves.toBe('done early');
});

test('relay error events map to the existing timeout and free-service errors', async () => {
  serve(respond([content('partial'), event({ error: { code: 'STUDIO_TIMEOUT' } })]));
  await expect(complete({ ...FREE_CONFIG }, 'account', [])).rejects.toMatchObject({ message: '模型响应超时', timeout: true });
  fetcher.mockRestore();
  for (const code of ['STUDIO_UPSTREAM', 'STUDIO_UNAVAILABLE']) {
    serve(respond([content('partial'), event({ error: { code } })]));
    await expect(complete({ ...FREE_CONFIG }, 'account', []))
      .rejects.toMatchObject({ code: 'FREE_UNAVAILABLE', message: '免费服务暂时不可用，请稍后重试。' });
    fetcher.mockRestore();
  }
  serve(respond([content('partial')]));
  await expect(complete({ ...FREE_CONFIG }, 'account', [])).rejects.toMatchObject({ code: 'FREE_UNAVAILABLE' });
});

test('a personal provider that rejects stream (400/422) is retried once without stream', async () => {
  const json = JSON.stringify({ choices: [{ message: { content: 'json reply' }, finish_reason: 'stop' }] });
  for (const status of [400, 422]) {
    fetcher = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('{"error":"bad stream"}', { status, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(respond([json], { type: 'application/json' }));
    await expect(complete(personal, key, [{ role: 'user', content: 'hi' }])).resolves.toBe('json reply');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ model: 'example', stream: true,
      stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] });
    const retry = JSON.parse(fetcher.mock.calls[1][1].body);
    expect(retry).toEqual({ model: 'example', messages: [{ role: 'user', content: 'hi' }] });
    expect(retry).not.toHaveProperty('stream');
    expect(retry).not.toHaveProperty('stream_options');
    fetcher.mockRestore();
  }
  // The free channel is never retried.
  serve(new Response('{"error":"bad"}', { status: 400, headers: { 'content-type': 'application/json' } }));
  await expect(complete({ ...FREE_CONFIG }, 'account', [])).rejects.toThrow('HTTP 400');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('a JSON response falls back to the non-streaming parser', async () => {
  serve(respond([JSON.stringify({ choices: [{ message: { content: 'json reply' }, finish_reason: 'stop' }] })],
    { type: 'application/json' }));
  await expect(complete(personal, key, [])).resolves.toBe('json reply');
  fetcher.mockRestore();
  serve(respond([JSON.stringify({ choices: [{ message: { content: 'cut' }, finish_reason: 'length' }] })],
    { type: 'application/json' }));
  await expect(complete(personal, key, [])).rejects.toThrow(TRUNCATED);
});

test('finish_reason length keeps the existing truncation error; oversized or leaking replies are refused', async () => {
  serve(respond([content('half a game'), finish('length'), event('[DONE]')]));
  await expect(complete(personal, key, [])).rejects.toThrow(TRUNCATED);
  fetcher.mockRestore();
  serve(respond([content(`echo ${key}`), finish('stop')]));
  await expect(complete(personal, key, [])).rejects.toThrow('敏感信息');
  fetcher.mockRestore();
  const big = 'x'.repeat(1024 * 1024);
  serve(respond([1, 2, 3, 4, 5].map(() => content(big))));
  await expect(complete(personal, key, [])).rejects.toThrow('模型响应过大');
});

test('progress reports reasoning characters, then reply lines', async () => {
  serve(respond([thinking('四个字儿'), content('a\nb'), content('\nc'), finish('stop'), event('[DONE]')]));
  const onProgress = jest.fn();
  await complete(personal, key, [], undefined, undefined, onProgress, { progressMs: 0 });
  expect(onProgress.mock.calls.map(([p]) => p)).toEqual([
    { thinking: 4, lines: 0 }, { thinking: 4, lines: 2 }, { thinking: 4, lines: 3 },
  ]);
});

test('idle and header-wait timeouts give the existing timeout error; cancel does not', async () => {
  serve(respond([': ping\n\n', thinking('...')], { hang: true }));
  await expect(complete(personal, key, [], undefined, undefined, undefined, { idleMs: 30 }))
    .rejects.toMatchObject({ message: '模型响应超时', timeout: true });
  fetcher.mockRestore();
  fetcher = jest.spyOn(global, 'fetch').mockImplementation((_url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  await expect(complete(personal, key, [], undefined, undefined, undefined, { idleMs: 30 }))
    .rejects.toMatchObject({ message: '模型响应超时', timeout: true });
  fetcher.mockRestore();
  serve(respond([thinking('...')], { hang: true }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const error = await complete(personal, key, [], controller.signal).catch(e => e);
  expect(error.timeout).toBeUndefined();
  expect(error.name).toBe('AbortError');
});

describe('store', () => {
  const secure = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value.split('').reverse().join('')),
    decryptString: buf => buf.toString().split('').reverse().join(''),
  };
  let dir;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-studio-stream-')); });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  test('an idle stream is logged as a timeout; a streamed game is saved and progress reaches the caller', async () => {
    const log = createDiagnostics(dir);
    const call = createStore(dir, secure, (...args) => complete(...args, { idleMs: 30, progressMs: 0 }), log.record);
    await call('configure', { ...personal, key });
    serve(respond([thinking('...')], { hang: true }));
    await expect(call('chat', { prompt: 'test' })).rejects.toThrow('模型响应超时');
    expect((await log.recent())[0]).toMatchObject({ event: 'chat.failed', reason: 'timeout' });
    fetcher.mockRestore();
    const html = await fs.readFile(path.join(__dirname, 'fixtures/studio-reaction.html'), 'utf8');
    serve(respond([thinking('想'), content('Done\n```html\n'), content(`${html}\n\`\`\``), finish('stop'), event('[DONE]')]));
    const onProgress = jest.fn();
    const project = await call('chat', { prompt: 'test' }, onProgress);
    expect(project.versions).toHaveLength(1);
    expect(onProgress).toHaveBeenCalledWith({ thinking: 1, lines: 0 });
    expect(onProgress.mock.calls.at(-1)[0].lines).toBeGreaterThan(2);
  });

  test('cancel during the config read stops before request or save', async () => {
    const completion = jest.fn();
    const call = createStore(dir, secure, completion);
    await call('configure', { ...personal, key });
    const original = fs.readFile;
    let entered;
    const enteredPromise = new Promise(resolve => { entered = resolve; });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const spy = jest.spyOn(fs, 'readFile').mockImplementation(async (file, ...args) => {
      if (String(file).endsWith('model.json')) {
        entered();
        await gate;
      }
      return original.call(fs, file, ...args);
    });
    try {
      const generating = call('chat', { prompt: 'test' });
      await enteredPromise;
      await call('cancel');
      release();
      await expect(generating).rejects.toThrow('已取消生成');
    } finally { spy.mockRestore(); }
    expect(completion).not.toHaveBeenCalled();
    expect(await call('list')).toEqual([]);
  });
});
