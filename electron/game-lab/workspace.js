'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { scan, pack, within } = require('./catalog');
const { documentFor } = require('./preview');
const { share, addresses } = require('./share');

class Workspace {
  constructor(notify) {
    this.notify = notify;
    this.rows = [];
    this.root = '';
    this.revision = 0;
    this.watching = false;
  }

  view() {
    return { root: this.root, rows: this.rows.map(({pkg, ...row}) => row),
      watching: this.watching, error: this.error, addresses: addresses(), sharing: this.sharedId };
  }

  async open(root) {
    this.close();
    this.root = root;
    const generation = this.revision;
    await this.refresh();
    if (generation !== this.revision || !this.root) return this.view();
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.refresh(), 400);
      });
      this.watcher.on('error', () => {
        this.watching = false;
        this.watcher?.close();
        this.notify(this.view());
      });
      this.watching = true;
    } catch { this.watching = false; }
    return this.view();
  }

  async refresh() {
    if (!this.root) return this.view();
    const ticket = ++this.ticketNumber;
    const generation = this.revision;
    const current = () => generation === this.revision && ticket === this.ticketNumber;
    try {
      const result = await scan(this.root);
      if (!current()) return this.view();
      if (this.watching && result.root !== this.root) throw Error('目录路径已更改，请重新打开');
      this.root = result.root;
      this.rows = result.rows;
      this.error = '';
    } catch (error) {
      if (!current()) return this.view();
      this.error = String(error.message);
      this.rows = [];
    }
    this.notify(this.view());
    return this.view();
  }

  package(id, hash) {
    const row = this.rows.find(r => !r.error && r.id === id && r.hash === hash);
    if (!row) throw Error('游戏已变更或不可用，请刷新');
    return row.pkg;
  }

  async pair(id, hash, address) {
    const approved = new Set(this.package(id, hash).files.keys());
    this.unpair();
    const serial = this.pairSerial;
    const folder = this.rows.find(r => r.id === id).folder;
    let cached;
    const session = await share(address, () => {
      if (serial !== this.pairSerial) return null;
      const row = this.rows.find(r => !r.error && r.id === id && r.folder === folder);
      if (!row || [...row.pkg.files.keys()].some(key => !approved.has(key))) return null;
      if (cached?.hash !== row.hash) cached = { hash: row.hash, html: documentFor(row.pkg) };
      return cached;
    }, () => {
      if (serial !== this.pairSerial) return;
      this.sharedId = null;
      this.notify(this.view());
    });
    if (serial !== this.pairSerial) { session.close(); throw Error('配对已取消'); }
    this.sharedId = id;
    this.session = session;
    return { code: session.code, qr: session.qr, expires: session.expires };
  }

  unpair() {
    this.pairSerial = (this.pairSerial || 0) + 1;
    this.session?.close();
    this.session = this.sharedId = null;
  }

  async export(id, hash, file) {
    const pkg = this.package(id, hash);
    const parent = await fs.promises.realpath(path.dirname(file));
    if (within(this.root, parent) || path.extname(file).toLowerCase() !== '.zip') throw Error('请选择游戏目录之外的新 ZIP 路径');
    await fs.promises.writeFile(file, pack(pkg), { flag: 'wx' });
  }

  close() {
    this.revision++;
    this.ticketNumber = 0;
    this.unpair();
    clearTimeout(this.timer);
    this.watcher?.close();
    this.watching = false;
    this.rows = [];
    this.error = this.root = '';
  }
}
module.exports = { Workspace };
