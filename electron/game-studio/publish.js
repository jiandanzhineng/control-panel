const DEFAULT_API = 'https://game-api.undersilicon.cn';
const AUTHOR_PAGE = 'https://game.undersilicon.cn/author.html';

function apiBase(value = process.env.GAME_PLATFORM_API_BASE) {
  const raw = (value || DEFAULT_API).trim();
  let url;
  try { url = new URL(raw); } catch { throw new Error('游戏站接口地址无效'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash)
    throw new Error('游戏站接口地址无效');
  return url.href.replace(/\/+$/, '');
}

// The server's message is shown as is: version conflicts, taken ids and expired sign-ins all come from there.
async function failure(response, stage) {
  let message = '';
  try {
    const body = await response.text();
    try {
      const data = JSON.parse(body);
      message = data?.error?.message || data?.message || (typeof data?.error === 'string' ? data.error : '');
    } catch { message = /^\s*</.test(body) ? '' : body.trim().slice(0, 300); }
  } catch { /* Fall back to the status. */ }
  const error = new Error(message || `${stage}失败 (HTTP ${response.status})`);
  error.status = response.status;
  if (response.status === 401) error.code = 'AUTH_REQUIRED';
  return error;
}

async function request(fetcher, url, options, stage) {
  let response;
  try { response = await fetcher(url, { redirect: 'error', ...options }); }
  catch { throw new Error(`${stage}失败：无法连接游戏站`); }
  if (!response.ok) throw await failure(response, stage);
  return response;
}

// Requests come from the main process: no Origin header, so the API's CORS gate does not apply.
// game-platform has no route to fetch an upload ticket again, so callers keep the one create returns.
function createClient({ token, base = apiBase(), fetcher = fetch }) {
  if (typeof token !== 'string' || !token.trim() || token.length > 4096) {
    throw Object.assign(new Error('请先登录账号'), { code: 'AUTH_REQUIRED' });
  }
  const auth = { Authorization: `Bearer ${token.trim()}` };
  const json = { ...auth, 'Content-Type': 'application/json' };
  const at = id => `${base}/api/submissions/${encodeURIComponent(id)}`;
  return {
    async create({ authorName, title, description }) {
      const created = await (await request(fetcher, `${base}/api/submissions`, { method: 'POST', headers: json,
        body: JSON.stringify({ authorName, title, description, kind: 'zip', gitUrl: '' }) }, '创建投稿')).json();
      const id = created?.submission?.id;
      const upload = created?.upload;
      if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id) || !['oss-form', 'local'].includes(upload?.mode))
        throw new Error('游戏站返回的投稿信息无效');
      return { id, upload };
    },
    // A local upload needs no ticket: the route takes the token, so a draft can be uploaded again later.
    async upload(id, upload, zip, name) {
      const form = new FormData();
      const file = new Blob([zip], { type: 'application/zip' });
      if (upload.mode === 'oss-form') {
        const action = new URL(upload.action);
        if (action.protocol !== 'https:') throw new Error('游戏站返回的上传地址无效');
        for (const [key, value] of Object.entries(upload.fields || {})) form.append(key, String(value));
        form.append('file', file, name);
        await request(fetcher, action.href, { method: 'POST', body: form }, '上传游戏包');
      } else if (upload.mode === 'local') {
        form.append('file', file, name);
        await request(fetcher, `${at(id)}/local-upload`, { method: 'POST', headers: auth, body: form }, '上传游戏包');
      } else throw new Error('游戏站返回了未知的上传方式');
    },
    async complete(id) {
      const done = await (await request(fetcher, `${at(id)}/complete`, { method: 'POST', headers: json, body: '{}' }, '提交审核')).json();
      return typeof done?.submission?.status === 'string' ? done.submission.status : 'pending';
    },
  };
}

async function submit({ zip, name, ...options }) {
  const client = createClient(options);
  const { id, upload } = await client.create(options);
  await client.upload(id, upload, zip, name);
  return { submissionId: id, status: await client.complete(id) };
}

module.exports = { createClient, submit, apiBase, AUTHOR_PAGE, DEFAULT_API };
