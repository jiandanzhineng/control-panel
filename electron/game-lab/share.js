'use strict';
const crypto = require('node:crypto');
const https = require('node:https');
const os = require('node:os');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');

const ttl = 15 * 60 * 1000;
function addresses() {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter(row => row.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(row.address))
    .map(row => row.address);
  return [...new Set([...ips, '127.0.0.1'])];
}

// The receiver pins this session's certificate before sending its bearer.
// No directory server, account, device bridge, or general-purpose RPC is exposed.
async function share(address, getPreview, onClose) {
  if (!addresses().includes(address)) throw Error('请选择本机局域网地址');
  const tls = await selfsigned.generate([{ name: 'commonName', value: 'local-game-lab' }], { keySize: 2048, algorithm: 'sha256' });
  const pin = new crypto.X509Certificate(tls.cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const secret = crypto.randomBytes(24).toString('hex');
  const expires = Date.now() + ttl;
  const server = https.createServer({ key: tls.private, cert: tls.cert, handshakeTimeout: 5000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' || req.url !== '/preview' || Date.now() >= expires ||
        req.headers.authorization !== `Bearer ${secret}`) return res.writeHead(403).end();
    const current = getPreview();
    if (!current) return res.writeHead(409).end();
    if (req.headers['if-none-match'] === current.hash) return res.writeHead(304).end();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ETag: current.hash }).end(current.html);
  });
  server.maxConnections = 6;
  server.headersTimeout = 6000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, address, resolve);
  });
  const code = `USLAB1:${address}:${server.address().port}:${pin}:${secret}`;
  const close = () => {
    if (!server.listening) return;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    onClose?.();
  };
  const timer = setTimeout(close, ttl);
  try {
    const qr = await QRCode.toDataURL(code, { margin: 3, width: 272 });
    return { code, qr, expires, close };
  } catch (error) { close(); throw error; }
}
module.exports = { addresses, share };
