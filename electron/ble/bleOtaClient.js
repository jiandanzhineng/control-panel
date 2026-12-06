const {
  BLE_OTA_FLAGS, BLE_OTA_LIMITS, packOtaStart, packOtaFinish, packOtaSync, packOtaAbort,
  packOtaDataPacket, unpackOtaNotification, calcMaxDataPayload, packOtaLinkInfo,
} = require('./protocol');

const CANNOT_ABORT_FINISHING = {
  aborted: false, committed: true, code: 'BLE_OTA_CANNOT_ABORT_FINISHING',
  message: '固件正在校验提交，无法取消，请等待设备完成',
};

function bleOtaError(code, message) {
  return Object.assign(new Error(message), { code });
}

function write(characteristic, method, bytes) {
  const writer = characteristic[method] || characteristic.writeValue;
  return writer.call(characteristic, bytes);
}

class BleOtaClient {
  constructor({
    controlCharacteristic, dataCharacteristic, isConnected = () => true,
    ackTimeoutMs = 4000, syncTimeoutMs = 4000, readyTimeoutMs = 15000, finishTimeoutMs = 15000,
    maxRetriesPerWindow = 12, paceBackoffStepMs = 0.5, paceBackoffMaxMs = 5,
    clientMtu, maxWriteLen, linkInfoTimeoutMs = 2000, abortAckTimeoutMs = 3000,
    now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    Object.assign(this, {
      controlCharacteristic, dataCharacteristic, isConnected, ackTimeoutMs, syncTimeoutMs,
      readyTimeoutMs, finishTimeoutMs, maxRetriesPerWindow,
      clientMtu, maxWriteLen, linkInfoTimeoutMs, abortAckTimeoutMs,
      paceBackoffStepMs, paceBackoffMaxMs, now, sleep,
    });
    this.events = [];
    this.completed = false;
    this.aborted = false;
    this.active = false;
    this.started = false;
    this.finishing = false;
    this.failure = null;
    this.waiter = null;
    this.abortAck = null;
    this.resolveAbortAck = null;
    this.onNotification = (event) => {
      try {
        const reply = unpackOtaNotification(event.target.value);
        if (this.aborted && reply.type === 'ack' && reply.status === 0xfe) {
          this.resolveAbortAck?.();
          return;
        }
        if (this.failure || this.completed) return;
        // Older peers may report an unsupported probe as a device error.
        if (this.probingLink && reply.type !== 'link') return;
        if (reply.type === 'ack' && reply.status !== 0 && reply.status !== 1) {
          this.interrupt(bleOtaError('BLE_OTA_DEVICE_ERROR', `设备蓝牙升级错误: ${reply.statusName}`));
          return;
        }
        if (reply.type === 'done') {
          if (!this.finishing) return;
          if (reply.status !== 0) {
            this.interrupt(bleOtaError('BLE_OTA_VERIFY_FAILED', `设备固件校验失败: ${reply.statusName}`));
            return;
          }
          // The GATT disconnect can arrive before the FINISH write resolves.
          this.completed = true;
        }
        if (reply.type === 'link' && !this.probingLink) return;
        this.events.push(reply);
        this.waiter?.wake?.();
      } catch (error) {
        if (!this.probingLink && !this.aborted) {
          this.interrupt(bleOtaError('BLE_OTA_PROTOCOL_ERROR', error.message));
        }
      }
    };
  }

  interrupt(error) {
    this.failure ||= error;
    this.waiter?.reject(this.failure);
  }

  check() {
    if (this.failure) throw this.failure;
    if (!this.completed && !this.isConnected()) {
      this.notifyDisconnected();
      throw this.failure;
    }
  }

  // A single interruptible operation at a time keeps notification, timeout and
  // disconnect handling ordered without retaining Promise.race handlers per packet.
  wait(register, timeoutMs, onTimeout) {
    this.check();
    return new Promise((resolve, reject) => {
      const finish = (callback) => (value) => {
        if (this.waiter !== waiter) return;
        this.waiter = null;
        clearTimeout(timer);
        callback(value);
      };
      const waiter = { resolve: finish(resolve), reject: finish(reject) };
      const timer = setTimeout(() => onTimeout(waiter), timeoutMs);
      this.waiter = waiter;
      try { register(waiter); } catch (error) { waiter.reject(error); }
    });
  }

  runOperation(operation, timeoutMs, code, wakeOnDone = false) {
    return this.wait((waiter) => {
      if (wakeOnDone) waiter.wake = () => { if (this.completed) waiter.resolve(); };
      Promise.resolve(operation()).then(waiter.resolve, waiter.reject);
    }, timeoutMs, ({ reject }) => reject(bleOtaError(code, '蓝牙 GATT 操作超时')));
  }

  nextEvent(type, deadline) {
    const take = () => {
      const index = this.events.findIndex((event) => event.type === type);
      return index < 0 ? null : this.events.splice(index, 1)[0];
    };
    this.check();
    const event = take();
    const remaining = deadline - performance.now();
    if (event || remaining <= 0) return event;
    return this.wait((waiter) => {
      waiter.wake = () => {
        const reply = take();
        if (reply) waiter.resolve(reply);
      };
    }, remaining, ({ resolve }) => resolve(null));
  }

  writeControl(bytes, timeoutMs, code, wakeOnDone = false) {
    return this.runOperation(
      () => write(this.controlCharacteristic, 'writeValueWithResponse', bytes), timeoutMs, code, wakeOnDone,
    );
  }

  async waitForAck(winStart, winEnd, timeoutMs, sync = false) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const ack = await this.nextEvent('ack', deadline);
      if (!ack) return null;
      if (sync && ack.status !== 1) continue;
      if (ack.wireOffset < winStart) continue;
      if (ack.wireOffset > winEnd) {
        throw bleOtaError('BLE_OTA_PROTOCOL_ERROR', `EVT_ACK offset ${ack.wireOffset} exceeds window end ${winEnd}`);
      }
      if (sync || (ack.status === 0 && ack.wireOffset === winEnd)) return ack;
    }
  }

  async probeLink(timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    this.probingLink = true;
    try {
      await this.writeControl(packOtaLinkInfo(), timeoutMs, 'BLE_OTA_LINK_TIMEOUT');
      return await this.nextEvent('link', deadline);
    } catch (_) {
      this.check();
      return null;
    } finally {
      this.probingLink = false;
      this.events = this.events.filter((event) => event.type !== 'link');
    }
  }

  async run({
    wireData, rawSize, expectedSha256, flags = BLE_OTA_FLAGS.DEFAULT,
    windowSize = BLE_OTA_LIMITS.DEFAULT_WINDOW_SIZE, onProgress = () => {},
    clientMtu = this.clientMtu, maxWriteLen = this.maxWriteLen, linkInfoTimeoutMs = this.linkInfoTimeoutMs,
  }) {
    if (this.active || this.started) throw bleOtaError('BLE_OTA_IN_PROGRESS', '蓝牙升级会话已启动');
    if (!ArrayBuffer.isView(wireData)) throw new TypeError('wireData must be a Uint8Array');
    const wireBytes = wireData instanceof Uint8Array
      ? wireData
      : new Uint8Array(wireData.buffer, wireData.byteOffset, wireData.byteLength);
    const wireSize = wireBytes.byteLength;
    const start = packOtaStart({ flags, windowSize, rawSize, wireSize, expectedSha256 });
    const startedAt = this.now();
    const control = this.controlCharacteristic;
    this.active = true;
    try {
      this.check();
      control.addEventListener('characteristicvaluechanged', this.onNotification);
      await this.runOperation(() => control.startNotifications(), this.readyTimeoutMs, 'BLE_OTA_READY_TIMEOUT');
      const probedMtu = (await this.probeLink(linkInfoTimeoutMs))?.mtu || 0;
      this.check();
      if (maxWriteLen != null && maxWriteLen < start.byteLength) {
        throw bleOtaError('BLE_OTA_MTU_TOO_SMALL', `蓝牙写入上限 (${maxWriteLen}) 无法容纳 44 字节启动帧`);
      }
      this.started = true;
      try {
        await this.writeControl(start, this.readyTimeoutMs, 'BLE_OTA_READY_TIMEOUT');
      } catch (error) {
        this.check();
        if (error.code !== 'BLE_OTA_READY_TIMEOUT'
            && ((probedMtu > 0 && probedMtu < 47) || (clientMtu > 0 && clientMtu < 47))) {
          throw bleOtaError('BLE_OTA_MTU_TOO_SMALL',
            `当前蓝牙 MTU (${probedMtu || clientMtu}) 过小，无法写入 44 字节启动帧（需要至少 47 字节或长写支持）`);
        }
        throw error;
      }
      const ready = await this.nextEvent('ready', performance.now() + this.readyTimeoutMs);
      if (!ready) throw bleOtaError('BLE_OTA_READY_TIMEOUT', '等待设备蓝牙升级就绪超时');
      if (ready.status !== 0) {
        throw bleOtaError('BLE_OTA_READY_FAILED', `设备未能准备蓝牙升级: ${ready.statusName}`);
      }
      const grantedWindowSize = Math.max(BLE_OTA_LIMITS.MIN_WINDOW_SIZE,
        Math.min(BLE_OTA_LIMITS.MAX_WINDOW_SIZE, ready.windowSize));
      const maxPayload = calcMaxDataPayload(ready.mtu, { clientMtu, maxWriteLen });
      onProgress({
        stage: 'start', progress: 0, msg: '设备已就绪，开始蓝牙传输固件...',
        mtu: ready.mtu, windowSize: grantedWindowSize, eraseMs: ready.eraseMs,
      });
      const transferAt = this.now();
      let wireOffset = 0;
      let retries = 0;
      let windowRetries = 0;
      let consecutiveRetries = 0;
      let paceMs = 0;
      const speed = () => (wireOffset / 1024) * 1000 / Math.max(1, this.now() - transferAt);
      const progressAtOffset = () => Math.min(98, Math.floor(wireOffset / wireSize * 100));

      while (wireOffset < wireSize) {
        this.check();
        const winStart = wireOffset;
        const winEnd = Math.min(winStart + grantedWindowSize, wireSize);
        this.events = this.events.filter((event) => event.type !== 'ack');
        for (let offset = winStart; offset < winEnd; offset += maxPayload) {
          const packet = packOtaDataPacket(offset, wireBytes.subarray(offset, Math.min(offset + maxPayload, winEnd)));
          await this.runOperation(() => write(this.dataCharacteristic, 'writeValueWithoutResponse', packet),
            this.ackTimeoutMs, 'BLE_OTA_WRITE_TIMEOUT');
          if (paceMs > 0 && offset + maxPayload < winEnd) await this.sleep(paceMs);
        }
        let ack = await this.waitForAck(winStart, winEnd, this.ackTimeoutMs);
        if (!ack) {
          retries += 1;
          windowRetries += 1;
          consecutiveRetries += 1;
          if (windowRetries > this.maxRetriesPerWindow) {
            throw bleOtaError('BLE_OTA_MAX_RETRIES', '蓝牙固件传输重试次数已达上限');
          }
          if (consecutiveRetries >= 2) paceMs = Math.min(paceMs + this.paceBackoffStepMs, this.paceBackoffMaxMs);
          onProgress({
            stage: 'downloading', retrying: true, retries, progress: progressAtOffset(),
            wireOffset, wireSize, speedKBs: speed(),
            msg: `蓝牙传输同步重试中（第 ${retries} 次）...`,
          });
          await this.writeControl(packOtaSync(), this.syncTimeoutMs, 'BLE_OTA_SYNC_TIMEOUT');
          ack = await this.waitForAck(winStart, winEnd, this.syncTimeoutMs, true);
          if (!ack) throw bleOtaError('BLE_OTA_SYNC_TIMEOUT', '等待设备蓝牙传输同步超时');
        }
        wireOffset = ack.wireOffset;
        if (wireOffset === winEnd) {
          windowRetries = 0;
          consecutiveRetries = 0;
        }
        if (wireOffset > winStart) {
          const speedKBs = speed();
          onProgress({
            stage: 'downloading', progress: Math.max(1, progressAtOffset()), wireOffset, wireSize, rawWritten: ack.rawWritten,
            rawSize, speedKBs, dropCnt: ack.dropCnt, retries,
            msg: `正在通过蓝牙传输固件 (${speedKBs.toFixed(1)} KB/s)`,
          });
        }
      }

      const speedKBs = speed();
      const finalProgress = { wireOffset, wireSize, rawWritten: rawSize, rawSize, speedKBs };
      this.finishing = true;
      onProgress({ stage: 'verifying', progress: 99, ...finalProgress, msg: '正在校验固件并写入启动区...' });
      try {
        await this.writeControl(packOtaFinish(), this.finishTimeoutMs, 'BLE_OTA_FINISH_TIMEOUT', true);
      } catch (error) {
        if (!this.completed) throw error;
      }
      const done = await this.nextEvent('done', performance.now() + this.finishTimeoutMs);
      if (!done) throw bleOtaError('BLE_OTA_FINISH_TIMEOUT', '等待设备固件校验超时');
      onProgress({ stage: 'success', progress: 100, ...finalProgress, msg: '蓝牙固件升级成功，设备正在重启' });
      return {
        ok: true, rawSize, wireSize, elapsedMs: this.now() - startedAt, speedKBs,
        totalDeviceMs: done.totalDeviceMs, flashWriteMs: done.flashWriteMs, minFreeHeap: done.minFreeHeap,
        dropCnt: done.dropCnt, retries, txPhy: done.txPhy, rxPhy: done.rxPhy,
        mtu: ready.mtu, windowSize: grantedWindowSize,
      };
    } finally {
      try {
        await this.sendAbortAndWaitAck();
      } finally {
        control.removeEventListener('characteristicvaluechanged', this.onNotification);
        this.active = false;
      }
    }
  }

  async abort({ timeoutMs = this.abortAckTimeoutMs } = {}) {
    if (this.finishing) return { ...CANNOT_ABORT_FINISHING };
    if (!this.active || this.completed) return { aborted: false };
    this.aborted = true;
    this.interrupt(bleOtaError('BLE_OTA_ABORTED', '蓝牙升级已取消'));
    await this.sendAbortAndWaitAck(timeoutMs);
    return { aborted: true };
  }

  notifyDisconnected() {
    this.resolveAbortAck?.();
    if (this.active && !this.completed && !this.aborted) {
      this.interrupt(bleOtaError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接'));
    }
  }

  sendAbortAndWaitAck(timeoutMs = this.abortAckTimeoutMs) {
    if (this.abortAck) return this.abortAck;
    if (!this.started || this.finishing || this.completed || !this.isConnected()) return;
    this.aborted = true;
    this.abortAck = new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.resolveAbortAck = null;
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.resolveAbortAck = finish;
      Promise.resolve().then(() => {
        if (this.resolveAbortAck) return write(this.controlCharacteristic, 'writeValueWithResponse', packOtaAbort());
      }).catch(() => {});
    });
    return this.abortAck;
  }
}

module.exports = { BleOtaClient, bleOtaError };
