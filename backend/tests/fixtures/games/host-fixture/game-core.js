'use strict';
// 宿主契约测试用的最小托管核心（legacy 事件通道，只收 sensor 事件）。
// 规则固定：开局上锁并按 motorValue 启动电机；气压 >= shockAt 或动作 shockOnce 时电击一次；
// 到 duration 分钟自然结束。没有计时器、DOM 或网络，便于宿主测试逐步驱动。
const DEFAULTS = { duration: 10, shockAt: 13, motorValue: 200, shockVoltage: 20, shockDuration: 3, minSurgeMs: 1000 };

class HostFixtureCore {
  constructor({ params } = {}) {
    this.params = { ...DEFAULTS, ...(params || {}) };
    this.running = false;
    this.paused = false;
    this.ended = false;
    this.startMs = 0;
    this.currentPressure = 0;
    this.shockCount = 0;
    this.logs = [];
  }

  _result(effects = []) {
    return { ok: true, snapshot: this.snapshot(), effects };
  }

  start(nowMs = 0) {
    this.running = true;
    this.startMs = nowMs;
    this.logs.push('start');
    return this._result([
      { type: 'device.lock', role: 'lock', open: false },
      { type: 'device.set-strength', role: 'motor', value: this.params.motorValue },
    ]);
  }

  step({ nowMs = 0, events = [] } = {}) {
    const effects = [];
    if (!this.running) return this._result(effects);
    for (const event of events) {
      if (event?.type !== 'sensor') continue;
      this.currentPressure = Number(event.value);
      if (!this.paused && this.currentPressure >= this.params.shockAt) {
        this.shockCount += 1;
        effects.push({ type: 'device.stop-strength', role: 'motor' });
        effects.push({ type: 'device.shock', role: 'punish', voltage: this.params.shockVoltage,
          durationMs: this.params.shockDuration * 1000 });
      }
    }
    if (nowMs - this.startMs >= this.params.duration * 60000) {
      this.running = false;
      this.ended = true;
      this.endReason = 'completed';
    }
    return this._result(effects);
  }

  snapshot() {
    return {
      gameId: 'host-fixture', running: this.running, paused: this.paused, ended: this.ended,
      endReason: this.endReason, phase: 'INITIAL_CALM', currentPressure: this.currentPressure,
      shockCount: this.shockCount, params: { ...this.params }, logs: this.logs.slice(),
    };
  }

  pause() {
    this.paused = true;
    this.logs.push('pause');
    return this._result([{ type: 'device.stop-strength', role: 'motor' }]);
  }

  resume() {
    this.paused = false;
    this.logs.push('resume');
    return this._result([{ type: 'device.set-strength', role: 'motor', value: this.params.motorValue }]);
  }

  stop(_nowMs, reason) {
    this.running = false;
    this.ended = true;
    this.endReason = reason || 'stopped';
    return this._result([]);
  }

  setParams(params) {
    Object.assign(this.params, params || {});
    return this._result([]);
  }

  action(name) {
    if (name !== 'shockOnce' || !this.running) return this._result([]);
    this.shockCount += 1;
    return this._result([{ type: 'device.shock', role: 'punish', voltage: this.params.shockVoltage,
      durationMs: this.params.shockDuration * 1000 }]);
  }
}

module.exports = HostFixtureCore;
