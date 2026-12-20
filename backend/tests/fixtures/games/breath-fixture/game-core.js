'use strict';
// 宿主契约测试用的最小 events:v2 核心：开局把 HX01 上报间隔设为 200ms，
// 记录收到的事件；breath_state 从 0 变成非 0 时电击 800ms。
class BreathFixtureCore {
  constructor() {
    this.running = false;
    this.events = [];
    this.breaths = 0;
  }
  _result(effects = []) { return { ok: true, snapshot: this.snapshot(), effects }; }
  start() {
    this.running = true;
    return this._result([{ type: 'device.set-report-delay', role: 'sensor', ms: 200 }]);
  }
  step({ events = [] } = {}) {
    const effects = [];
    for (const event of events) {
      this.events.push(event);
      const value = event.type === 'device-property' ? event.value : event.payload?.value;
      const key = event.type === 'device-property' ? event.name : event.payload?.key;
      if (key === 'breath_state' && Number(value) !== 0 && !event.seed) {
        this.breaths += 1;
        effects.push({ type: 'device.shock', role: 'shock', voltage: 12, durationMs: 800 });
      }
    }
    return this._result(effects);
  }
  snapshot() {
    return { gameId: 'breath-fixture', running: this.running, breaths: this.breaths, seen: this.events.slice() };
  }
  pause() { return this._result([{ type: 'device.shock-stop', role: 'shock' }]); }
  resume() { return this._result([]); }
  stop() { this.running = false; return this._result([{ type: 'device.shock-stop', role: 'shock' }]); }
  setParams() { return this._result([]); }
  action() { return this._result([]); }
}
module.exports = BreathFixtureCore;
