const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { checkGame, parseReply, buildMessages } = require('./game');
const { buildPackage, newGameId, GAME_ID } = require('./package');
const { createClient } = require('./publish');
const { abortable, createWatchdog, readStream, timeoutError, TRUNCATED, IDLE_MS } = require('./stream');

const TOTAL_MS = 15 * 60 * 1000;

const projectId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const FREE_CONFIG = { baseUrl: 'https://mqtt.undersilicon.cn:8790/v1/game-studio', model: 'deepseek-v4.1-flash', free: true };
const freeErrors = {
  AUTH_REQUIRED: '未登录或登录已失效，请重新登录',
  FREE_QUOTA: '免费额度已用完，请在「模型设置」中配置自己的 API 继续使用。',
  BUSY: '正在保存或生成作品，请稍后再试',
  FREE_UNAVAILABLE: '免费服务暂时不可用，请稍后重试。',
};
const freeError = code => Object.assign(new Error(freeErrors[code]), { code });

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请填写完整的 API 地址'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new Error('仅支持 HTTPS 或本机 HTTP，地址不能包含凭据、参数或片段');
  }
  const base = url.href.replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

// Streams the reply (stream: true). Times out after IDLE_MS without response headers or
// without any body byte; the caller's signal carries cancel and the total limit.
// A personal provider that rejects stream (400/422) is retried once without stream.
async function complete(config, key, messages, signal, onStatus = () => {}, onProgress = () => {},
  { idleMs = IDLE_MS, progressMs } = {}) {
  const url = endpoint(config.free ? FREE_CONFIG.baseUrl : config.baseUrl);
  const watchdog = createWatchdog(signal);
  const fail = () => config.free ? freeError('FREE_UNAVAILABLE') : new Error('模型服务中断，请稍后重试');
  const send = stream => {
    watchdog.arm(idleMs);
    return fetch(url, {
      method: 'POST', redirect: 'error', signal: watchdog.signal,
      headers: { 'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream, application/json' : 'application/json',
        ...(key && { Authorization: `Bearer ${key}` }) },
      body: JSON.stringify({ model: config.model,
        ...(stream && { stream: true }),
        ...(stream && !config.free && { stream_options: { include_usage: true } }), messages }),
    });
  };
  try {
    let stream = true;
    let response = await send(true);
    onStatus(response.status);
    if (!config.free && (response.status === 400 || response.status === 422)) {
      await response.body?.cancel().catch(() => {});
      stream = false;
      response = await send(false);
      onStatus(response.status);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (config.free) {
        if (response.status === 401) throw freeError('AUTH_REQUIRED');
        if (response.status === 429) throw freeError(response.headers.get('x-studio-limit') === 'global' ? 'FREE_QUOTA' : 'BUSY');
        if (response.status >= 500) throw freeError('FREE_UNAVAILABLE');
      }
      throw new Error(`模型请求失败 (HTTP ${response.status})，请检查地址、模型、密钥和额度`);
    }
    if (!response.body) throw new Error('接口未返回兼容的对话响应');
    // A provider without streaming support answers with the old JSON body.
    const json = !stream || /application\/json/i.test(response.headers.get('content-type') || '');
    const text = json
      ? await readJson(response, watchdog, idleMs)
      : await readStream(response, { signal: watchdog.signal, arm: watchdog.arm, fail, onProgress, idleMs, progressMs });
    if (typeof text !== 'string' || !text.trim() || (key && text.includes(key))) throw new Error('模型响应为空或包含敏感信息');
    return text;
  } catch (error) {
    if (watchdog.fired() && !signal?.aborted) throw timeoutError();
    throw error;
  } finally { watchdog.stop(); }
}

async function readJson(response, watchdog, idleMs) {
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      watchdog.arm(idleMs);
      const { done, value } = await abortable(reader.read(), watchdog.signal);
      if (done) break;
      bytes += value.length;
      if (bytes > 2 * 1024 * 1024) throw new Error('模型响应过大');
      chunks.push(value);
    }
  } finally { reader.cancel().catch(() => {}); }
  let choice;
  try { choice = JSON.parse(Buffer.concat(chunks).toString('utf8')).choices[0]; }
  catch { throw new Error('接口未返回兼容的对话响应'); }
  if (choice?.finish_reason === 'length') throw new Error(TRUNCATED);
  return choice?.message?.content;
}

async function atomicWrite(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(() => {}); }
}

// deviceContext: the "user's devices" prompt paragraph, or '' when the host cannot list devices.
function createStore(directory, secureStorage, completion = complete, record = () => {}, platform = createClient,
  deviceContext = () => '') {
  const configFile = path.join(directory, 'model.json');
  const projects = path.join(directory, 'projects');
  let generation;
  let writing = false;
  function file(id) {
    if (typeof id !== 'string' || !projectId.test(id)) throw new Error('作品编号无效');
    return path.join(projects, `${id}.json`);
  }
  async function read(id) {
    const p = JSON.parse(await fs.readFile(file(id), 'utf8'));
    if (p.id !== id || !Array.isArray(p.turns) || !Array.isArray(p.versions)) throw new Error('作品文件损坏');
    return p;
  }
  async function list() {
    const rows = [];
    const entries = await fs.readdir(projects).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      try {
        const { id, title, current, updated } = await read(name.slice(0, -5));
        rows.push({ id, title, updated, current });
      } catch { /* An unreadable document must not hide the rest of the library. */ }
    }
    return rows.sort((a, b) => b.updated - a.updated);
  }
  async function config() {
    try {
      const cfg = JSON.parse(await fs.readFile(configFile, 'utf8'));
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return {};
      if (['baseUrl', 'model', 'secret'].some(field => cfg[field] != null && typeof cfg[field] !== 'string')) return {};
      return { ...cfg, free: cfg.free === true };
    } catch (error) {
      // Never reroute a personal conversation to the free service on a read or parse failure.
      return error.code === 'ENOENT' ? { free: true } : {};
    }
  }
  const publicConfig = cfg => ({
    baseUrl: cfg.baseUrl || '', model: cfg.model || '', hasKey: Boolean(cfg.secret), free: cfg.free === true,
  });
  async function selectFree() {
    const prev = await config();
    const next = { ...prev, free: true };
    await atomicWrite(configFile, next);
    return publicConfig(next);
  }
  async function configure({ baseUrl, model, key = '' }) {
    baseUrl = baseUrl.trim();
    model = model.trim();
    const address = endpoint(baseUrl);
    if (!model || model.length > 200) throw new Error('请填写模型名称');
    const prev = await config();
    let secret = '';
    if (key.trim()) {
      if (!secureStorage.isEncryptionAvailable() || secureStorage.getSelectedStorageBackend?.() === 'basic_text')
        throw new Error('系统安全存储不可用，未保存密钥');
      secret = secureStorage.encryptString(key.trim()).toString('base64');
    } else if (prev.secret && address === endpoint(prev.baseUrl)) {
      secret = prev.secret;
    } else if (!address.startsWith('http:')) {
      throw new Error('请为这个 API 地址输入密钥');
    }
    const next = { ...prev, baseUrl, model, secret, free: false };
    await atomicWrite(configFile, next);
    return publicConfig(next);
  }
  // Builds the official package. The gameId is created once and saved before anything is sent.
  async function release(method, project, data, attempt) {
    const chosen = project.versions.find(v => v.version === data.version);
    if (!chosen) throw new Error('版本不存在');
    if (!GAME_ID.test(project.gameId || '')) {
      project.gameId = newGameId();
      await atomicWrite(file(project.id), project);
    }
    const trace = { project: project.id, version: chosen.version, trace: attempt.trace };
    if (method === 'export') {
      const pack = buildPackage(chosen, project.gameId);
      record('game.export', { ...trace, ms: Date.now() - attempt.start });
      return { project, name: pack.name, zip: pack.zip };
    }
    try {
      const result = await publish(project, chosen, data);
      record('game.publish', { ...trace, ms: Date.now() - attempt.start });
      return result;
    } catch (error) {
      record('publish.failed', { ...trace, status: error.status, ms: Date.now() - attempt.start });
      throw error;
    }
  }
  // Each version keeps its submission and how far it got, so a retry resumes instead of filing a duplicate.
  async function publish(project, chosen, data) {
    // game-platform createSubmission counts UTF-8 bytes: author 2~40, title 2~100, description up to 2000.
    const field = value => typeof value === 'string' ? value.trim() : '';
    const bytes = value => Buffer.byteLength(value, 'utf8');
    const meta = { title: field(data.title) || chosen.title, description: field(data.description), authorName: field(data.authorName) };
    if (bytes(meta.authorName) < 2 || bytes(meta.authorName) > 40) throw new Error('作者名需为 2~40 字节（约 1~13 个汉字）');
    if (bytes(meta.title) < 2 || bytes(meta.title) > 100) throw new Error('标题需为 2~100 字节（约 1~33 个汉字）');
    if (bytes(meta.description) > 2000) throw new Error('简介过长（最多约 660 个汉字）');
    const last = (project.publishes || []).findLast(p => p.version === chosen.version);
    if (last && last.status !== 'draft') throw new Error('该版本已提交审核');
    const client = platform({ token: data.token });
    const pack = buildPackage(chosen, project.gameId, meta);
    const hash = createHash('sha256').update(pack.zip).digest('hex');
    const save = () => { project.updated = Date.now(); return atomicWrite(file(project.id), project); };
    project.author = meta.authorName;
    let entry = last;
    let ticket = entry?.mode === 'local' ? { mode: 'local' } : null;
    // An OSS ticket expires and cannot be fetched again: only an OSS draft that already holds this exact package can resume.
    if (entry?.mode === 'oss-form' && !(entry.stage === 'uploaded' && entry.hash === hash)) {
      entry.status = 'abandoned';
      entry = null;
    }
    if (!entry) {
      const { id, upload } = await client.create(meta);
      ticket = upload;
      entry = { version: chosen.version, gameVersion: pack.manifest.version, submissionId: id, mode: upload.mode,
        stage: 'created', status: 'draft', at: Date.now() };
      project.publishes = [...(project.publishes || []), entry];
      await save();
    }
    if (entry.stage !== 'uploaded' || entry.hash !== hash) {
      await client.upload(entry.submissionId, ticket, pack.zip, pack.name);
      Object.assign(entry, { stage: 'uploaded', hash });
      await save();
    }
    Object.assign(entry, { status: await client.complete(entry.submissionId), stage: 'submitted', at: Date.now() });
    await save();
    return { project, submission: { submissionId: entry.submissionId, status: entry.status } };
  }
  async function update(method, data, attempt, onProgress) {
    if (method === 'configure') return configure(data);
    if (method === 'selectFree') return selectFree();
    if (method === 'clear') {
      await fs.unlink(configFile).catch(e => { if (e.code !== 'ENOENT') throw e; });
      return publicConfig(await config());
    }
    if (method === 'delete') {
      await fs.unlink(file(data.id));
      record('game.delete', { project: data.id });
      return;
    }
    const controller = method === 'chat' ? (generation = new AbortController()) : null;
    const project = data.id ? await read(data.id) : { id: randomUUID(), versions: [], turns: [], current: 0 };
    if (controller?.signal.aborted) throw new Error('已取消生成');
    if (method === 'export' || method === 'publish') return release(method, project, data, attempt);
    if (method === 'checkout') {
      const chosen = project.versions.find(v => v.version === data.version);
      if (!chosen) throw new Error('版本不存在');
      project.current = chosen.version;
      project.title = chosen.title;
    } else {
      let result;
      const prompt = data.prompt?.trim();
      if (method === 'chat') {
        Object.assign(attempt, { project: project.id, base: project.current, reason: 'config' });
        record('chat.begin', { ...attempt, reason: undefined, chars: prompt?.length });
        if (!prompt || prompt.length > 6000) throw new Error('请输入 1 到 6000 字的描述');
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TOTAL_MS)]);
        const saved = await config();
        if (controller.signal.aborted) throw new Error('已取消生成');
        const free = saved.free === true;
        // The renderer may have stale settings. Never pair a login token with a personal URL.
        if (free !== (data.token != null) || (free && typeof data.token !== 'string')) throw new Error('请先配置模型');
        const cfg = free ? { ...FREE_CONFIG } : saved;
        if (!cfg.model) throw new Error('请先配置模型');
        const personalKey = saved.secret ? secureStorage.decryptString(Buffer.from(saved.secret, 'base64')) : '';
        const key = free ? data.token.trim() : personalKey;
        if (free && !key) throw freeError('AUTH_REQUIRED');
        let devices = '';
        try { devices = deviceContext(); } catch { /* a device list failure must not block the chat */ }
        const messages = buildMessages(project, prompt, devices);
        if (messages.some(({ content }) => (key && content.includes(key)) || (personalKey && content.includes(personalKey)))) {
          throw new Error('不要在对话中输入密钥');
        }
        try {
          attempt.reason = 'request';
          const raw = await completion(cfg, key, messages, signal, status => {
            attempt.status = status;
            attempt.reason = 'response';
            record('chat.http', { ...attempt, reason: undefined, ms: Date.now() - attempt.start });
          }, onProgress);
          signal.throwIfAborted();
          record('chat.reply', { ...attempt, reason: undefined, chars: raw.length, ms: Date.now() - attempt.start });
          attempt.reason = 'validation';
          result = parseReply(raw);
        } catch (error) {
          // error.timeout: the connect/idle watchdog or the relay's STUDIO_TIMEOUT event.
          if (signal.aborted || (error?.timeout && !generation.signal.aborted)) {
            attempt.reason = generation.signal.aborted ? undefined : 'timeout';
            throw new Error(generation.signal.aborted ? '已取消生成' : '模型响应超时');
          }
          if (error instanceof TypeError) throw new Error('无法连接模型服务，请检查地址和网络');
          throw error;
        }
        project.turns.push({ prompt, reply: result.reply, base: project.current,
          ...(result.questions && { questions: result.questions }) });
        project.title ||= prompt.slice(0, 36);
      } else if (method === 'import' && !data.id) {
        result = { game: checkGame(data.html) };
      } else throw new Error('不支持的操作');
      if (result.game) {
        const version = project.versions.length + 1;
        project.versions.push({ ...result.game, version, created: Date.now() });
        project.title = result.game.title;
        project.current = version;
        if (method === 'chat') project.turns.at(-1).version = version;
      }
    }
    project.updated = Date.now();
    attempt.reason = 'storage';
    await atomicWrite(file(project.id), project);
    record(method === 'chat' ? 'chat.saved' : `game.${method}`, {
      project: project.id, version: project.current, trace: attempt.trace, ms: Date.now() - attempt.start,
    });
    return project;
  }
  // onProgress({ thinking, lines }) receives chat streaming progress.
  return async (method, data = {}, onProgress = () => {}) => {
    if (method === 'config') return publicConfig(await config());
    if (method === 'list') return list();
    if (method === 'get') return read(data.id);
    if (method === 'cancel') return generation?.abort();
    if (writing) throw new Error('正在保存或生成作品，请稍后再试');
    writing = true;
    const attempt = { trace: randomUUID(), start: Date.now(), reason: 'storage' };
    try { return await update(method, data, attempt, onProgress); }
    catch (error) {
      if (method === 'chat') record(generation?.signal.aborted ? 'chat.cancelled' : 'chat.failed',
        { ...attempt, ms: Date.now() - attempt.start });
      throw error;
    }
    finally { generation = null; writing = false; }
  };
}

module.exports = { createStore, endpoint, complete, FREE_CONFIG };
