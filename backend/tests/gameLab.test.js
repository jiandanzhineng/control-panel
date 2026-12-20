const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const AdmZip = require('adm-zip');
const { scan } = require('../../electron/game-lab/catalog');
const { documentFor } = require('../../electron/game-lab/preview');
const { Workspace } = require('../../electron/game-lab/workspace');

const meta = { id: 'lab', title: 'Draft', version: '1.0.0' };
let root, ws;
async function project(folder, manifest = meta) {
  const dir = path.join(root, folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'index.html'),
    `<script id="game-manifest" type="application/json">${JSON.stringify(manifest)}</script><script src="game.js"></script>`);
  await fs.writeFile(path.join(dir, 'game.js'), 'throw Error("must not run in Node")');
  return dir;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'game-lab-test-'));
  ws = new Workspace(() => {});
});
afterEach(async () => {
  ws.close();
  await fs.rm(root, { recursive: true, force: true });
});

test('single game and repository roots; broken siblings do not prevent discovery', async () => {
  const dir = await project('games/good');
  await project('games/bad', { ...meta, version: 'dev' });
  expect((await scan(dir)).rows[0].id).toBe('lab');
  const { rows } = await scan(root);
  expect(rows).toHaveLength(2);
  expect(rows.filter(r => r.error)).toHaveLength(1);
  expect(rows.find(r => r.id)?.hash).toHaveLength(64);
});

test('reject both duplicate IDs, missing assets, and hardlinks', async () => {
  const a = await project('a');
  const b = await project('b');
  expect((await scan(root)).rows.every(r => r.error?.includes('重复'))).toBe(true);
  await fs.unlink(path.join(a, 'game.js'));
  expect((await scan(a)).rows[0].error).toMatch(/资源/);
  await fs.link(path.join(b, 'game.js'), path.join(a, 'game.js'));
  expect((await scan(a)).rows[0].error).toMatch(/链接/);
});

test('hash changes at the same version; older snapshot remains immutable and cannot be selected again', async () => {
  const dir = await project('first');
  const original = (await ws.open(dir)).rows[0];
  const old = ws.package(original.id, original.hash);
  await fs.writeFile(path.join(dir, 'game.js'), 'console.log(2)');
  const next = (await ws.refresh()).rows[0];
  expect(next.hash).not.toBe(original.hash);
  expect(old.files.get('game.js').toString()).toMatch(/must not run/);
  expect(() => ws.package(original.id, original.hash)).toThrow();
  expect(ws.view().rows[0].pkg).toBeUndefined();
});

test('export only to a new external ZIP; no hidden files, inline scripts or source changes', async () => {
  const dir = await project('first');
  await fs.writeFile(path.join(dir, '.secret.json'), 'x');
  await fs.writeFile(path.join(dir, 'credentials.json'), 'private');
  await fs.writeFile(path.join(dir, 'game.test.js'), 'test');
  await fs.writeFile(path.join(dir, 'game.js'), '</script><script>danger()</script>');
  const { id, hash } = (await ws.open(dir)).rows[0];
  const out = path.join(root, 'test.zip');
  await expect(ws.export(id, hash, path.join(dir, 'wrong.zip'))).rejects.toThrow();
  await ws.export(id, hash, out);
  await expect(ws.export(id, hash, out)).rejects.toThrow();
  expect(new AdmZip(out).getEntries().map(e => e.entryName).sort()).toEqual(['game.js', 'index.html']);
  const html = documentFor(ws.package(id, hash));
  expect(html).not.toContain('danger()');
  expect(html).toContain("frame.sandbox = 'allow-scripts'");
});

test('temporary TLS receiver only gets the selected game, then 304 and revocation', async () => {
  await project('first');
  await project('second', { ...meta, id: 'two', title: 'PrivateNeighbour' });
  const row = (await ws.open(root)).rows.find(r => r.id === 'lab');
  const { code } = await ws.pair(row.id, row.hash, '127.0.0.1');
  const [, host, port, pin, key] = code.split(':');
  function get(token, hash = '') {
    return new Promise((resolve, reject) => {
      // The test client inspects the self-signed session fingerprint below.
      https.get({ host, port, path: '/preview', rejectUnauthorized: false, agent: false,
        headers: { Authorization: `Bearer ${token}`, 'If-None-Match': hash } }, response => {
        const peer = crypto.createHash('sha256').update(response.socket.getPeerCertificate().raw).digest('hex');
        let body = '';
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body, peer }));
      }).on('error', reject);
    });
  }
  expect((await get('no')).status).toBe(403);
  const res = await get(key);
  expect(res.status).toBe(200);
  expect(res.peer).toBe(pin);
  expect(res.body).not.toContain('PrivateNeighbour');
  expect((await get(key, row.hash)).status).toBe(304);
  await fs.writeFile(path.join(root, 'first', 'unapproved.txt'), 'not shared');
  await ws.refresh();
  expect((await get(key)).status).toBe(409);
  ws.unpair();
  await expect(get(key)).rejects.toThrow();
}, 15000);
