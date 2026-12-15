/**
 * 郊狼 3.0：连上写 BF，之后 100ms 写 B0。品牌命令仍是 setPattern/setEstim/stopPattern。
 */
const dglabV3 = require('./protocols/dglabV3');

class DGLabV3Connection {
  constructor({ deviceId, send, intervalMs = dglabV3.B0_INTERVAL_MS, timers } = {}) {
    this.brand = 'dglab';
    this.deviceId = deviceId;
    this.mode = 'native';
    this.v3 = true;
    this._transportSend = typeof send === 'function' ? send : null;
    this._intervalMs = intervalMs;
    this._timers = timers || { setInterval, clearInterval };
    this._ab = { a: 0, b: 0 };
    this._timer = null;
    this._idleTicks = 0;
  }

  onStatus(cb) {
    this._statusCb = cb;
    return this;
  }

  async _write(bytes) {
    if (typeof this._transportSend !== 'function') throw new Error('郊狼 3.0 传输未就绪');
    const result = await this._transportSend({
      value: bytes,
      write: dglabV3.V3_UUIDS.write,
    });
    if (result === false || result?.ok === false) throw new Error('郊狼 3.0 传输拒绝写入');
  }

  _tick() {
    const idle = this._ab.a === 0 && this._ab.b === 0;
    this._idleTicks = idle ? this._idleTicks + 1 : 0;
    if (idle && this._idleTicks >= 3) this._stopLoop();
    return this._write(dglabV3.nextB0(this._ab));
  }

  _ensureLoop() {
    if (this._timer != null) return;
    this._idleTicks = 0;
    this._timer = this._timers.setInterval(() => {
      this._tick().catch(error => this._statusCb?.('error', { error: error?.message || String(error) }));
    }, this._intervalMs);
  }

  _stopLoop() {
    if (this._timer != null) this._timers.clearInterval(this._timer);
    this._timer = null;
  }

  async start() {
    await this._write(dglabV3.packBf());
    this._ensureLoop();
    try { await this._tick(); } catch (error) {
      this._stopLoop();
      throw error;
    }
    return this;
  }

  send(brandCommand) {
    this._ab = dglabV3.applyCommand(this._ab, brandCommand);
    this._ensureLoop();
    return this._tick();
  }

  disconnect() {
    this._ab = { a: 0, b: 0 };
    this._stopLoop();
  }

  toMetadata() {
    return {
      brand: 'dglab',
      mode: 'native',
      kind: 'dglab-v3-noble',
      v3: true,
    };
  }
}

module.exports = { DGLabV3Connection };
