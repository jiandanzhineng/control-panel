// routes/auth.js — 账号相关 API：把 /api/auth/* 转发到远程账号服务。
// token 不落本地后端，由前端持有，受保护接口从这里透传 Authorization 头。
const express = require('express');
const accountService = require('../services/accountService');
const localSession = require('../services/localSessionService');
const wechatQr = require('../services/wechatQrService');
const { sendError } = require('../utils/http');

const router = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function extractBearer(req) {
  const header = req.get('authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

function validateEmailPassword(req, res, { checkPasswordLength = false } = {}) {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || !EMAIL_RE.test(email)) {
    sendError(res, 'INVALID_EMAIL', '邮箱格式不正确', 400);
    return null;
  }
  if (typeof password !== 'string' || !password) {
    sendError(res, 'INVALID_PASSWORD', '密码不能为空', 400);
    return null;
  }
  if (checkPasswordLength && (password.length < 8 || password.length > 128)) {
    sendError(res, 'INVALID_PASSWORD', '密码长度须为 8-128 位', 400);
    return null;
  }
  return { email, password };
}

function requireToken(req, res) {
  const token = extractBearer(req);
  if (!token) sendError(res, 'MISSING_TOKEN', '缺少 Bearer token', 401);
  return token;
}

function handleUpstreamError(res, e) {
  if (e instanceof accountService.UpstreamError) {
    sendError(res, e.code, e.message, e.status);
  } else {
    sendError(res, 'AUTH_FAILED', e?.message || '账号服务异常');
  }
}

router.get('/phone/status',async (_req,res)=>{try{const {data}=await accountService.phoneStatus();res.json(data);}catch(e){handleUpstreamError(res,e);}});
for(const action of ['code','login','bind']) router.post('/phone/'+action,async (req,res)=>{
 const body=req.body||{};const token=extractBearer(req);
 if((action==='bind'||(action==='code'&&body.purpose&&body.purpose!=='login'))&&!token) return sendError(res,'MISSING_TOKEN','缺少 Bearer token',401);
 const input=action==='code'?{phone:body.phone,purpose:body.purpose||'login'}:{challengeId:body.challengeId,code:body.code,...(action==='bind'?{oldChallengeId:body.oldChallengeId,oldCode:body.oldCode}:{})};
 try{const {status,data}=await accountService[action==='code'?'phoneCode':action==='bind'?'phoneBind':'phoneLogin'](input,token);res.status(status).json(data);}catch(e){handleUpstreamError(res,e);}
});

router.post('/wechat/qr/start', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(await wechatQr.start()); } catch (e) { handleUpstreamError(res, e); }
});
router.post('/wechat/qr/status', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { id, secret } = req.body || {};
  if (typeof id !== 'string' || !/^[A-Za-z0-9]{8,32}$/.test(id) || typeof secret !== 'string' || !/^[A-Za-z0-9]{24}$/.test(secret))
    return sendError(res, 'INVALID_QR', '无效二维码', 400);
  try { res.json(await wechatQr.status({ id, secret })); } catch (e) { handleUpstreamError(res, e); }
});

router.post('/register' , async (req, res) => {
  const input = validateEmailPassword(req, res, { checkPasswordLength: true });
  if (!input) return;
  try {
    const { status, data } = await accountService.register(input.email, input.password);
    res.status(status).json(data);
  } catch (e) {
    handleUpstreamError(res, e);
  }
});

router.post('/login', async (req, res) => {
  const input = validateEmailPassword(req, res);
  if (!input) return;
  try {
    const { status, data } = await accountService.login(input.email, input.password);
    res.status(status).json(data);
  } catch (e) {
    handleUpstreamError(res, e);
  }
});

// 退出登录前先离开联机房间：等账号 token 被撤销后就离不开了（最多等 3 秒，不挡退出）。
function leaveRoomsBeforeLogout() {
  const leaving = require('../services/roomGameService').leaveAll('logout').catch(() => {});
  return Promise.race([leaving, new Promise((resolve) => setTimeout(resolve, 3000).unref?.())]);
}

router.post('/logout', async (req, res) => {
  const token = requireToken(req, res);
  if (!token) return;
  await leaveRoomsBeforeLogout();
  try {
    await accountService.logout(token);
    res.status(204).end();
  } catch (e) {
    handleUpstreamError(res, e);
  }
});

router.post('/recovery', async (req, res) => {
  const { email } = req.body || {};
  if (typeof email !== 'string' || !EMAIL_RE.test(email)) {
    sendError(res, 'INVALID_EMAIL', '邮箱格式不正确', 400);
    return;
  }
  try {
    await accountService.recovery(email);
    res.status(204).end();
  } catch (e) {
    handleUpstreamError(res, e);
  }
});

router.get('/me', async (req, res) => {
  const token = requireToken(req, res);
  if (!token) return;
  try {
    const { data } = await accountService.getMe(token);
    res.json(data);
  } catch (e) {
    handleUpstreamError(res, e);
  }
});

router.delete('/me', async (req, res) => {
  const token = requireToken(req, res);
  if (!token) return;
  try {
    await leaveRoomsBeforeLogout();
    await accountService.deleteMe(token);
    res.status(204).end();
  } catch (e) {
    handleUpstreamError(res, e);
  }
});

// 诊断用：当前配置的账号服务地址
router.get('/status', (req, res) => {
  res.json({ baseUrl: accountService.getBaseUrl() });
});

function userFromMe(data) {
  return (data && data.user) || data || {};
}

// 面板前端登录后寄存 JWT，给本机数字人走 mimo-relay。
router.post('/local-session', async (req, res) => {
  const token = requireToken(req, res);
  if (!token) return;
  try {
    const { data } = await accountService.getMe(token);
    const user = userFromMe(data);
    localSession.deposit(token, user);
    res.json({ ok: true, user: { id: user.id || null, email: user.email || null } });
  } catch (e) {
    handleUpstreamError(res, e);
  }
});

router.delete('/local-session', (_req, res) => {
  localSession.clear();
  res.status(204).end();
});

// 只许本机读取。JWT 能在公网 relay 花额度。
router.get('/relay-credential', async (req, res) => {
  if (!localSession.isLoopback(req)) {
    return sendError(res, 'LOCAL_ONLY', '仅本机可读取登录凭据', 403);
  }
  const session = localSession.get();
  if (!session || !session.token) {
    return sendError(res, 'NOT_SIGNED_IN', '控制面板未登录', 401);
  }
  try {
    const { data } = await accountService.getMe(session.token);
    const user = userFromMe(data);
    localSession.deposit(session.token, user);
    res.json({
      relay_url: localSession.getRelayUrl(),
      token: session.token,
      user: { id: user.id || session.user?.id || null,
              email: user.email || session.user?.email || null },
    });
  } catch (e) {
    if (e instanceof accountService.UpstreamError && e.status === 401) {
      localSession.clear();
    }
    handleUpstreamError(res, e);
  }
});

module.exports = router;
