const {
  BLE_OTA_FLAGS, BLE_OTA_LIMITS, packOtaStart, packOtaFinish, packOtaSync, packOtaAbort,
  packOtaDataPacket, unpackOtaNotification, calcMaxDataPayload, packOtaLinkInfo,
} = require('./protocol');

const CANNOT_ABORT_FINISHING = {
  aborted: false, code: 'BLE_OTA_CANNOT_ABORT_FINISHING',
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
    heartbeatIntervalMs = 5000, stopNotificationsTimeoutMs = 1500,
    now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    Object.assign(this, {
      controlCharacteristic, dataCharacteristic, isConnected, ackTimeoutMs, syncTimeoutMs,
      readyTimeoutMs, finishTimeoutMs, maxRetriesPerWindow,
      clientMtu, maxWriteLen, linkInfoTimeoutMs, abortAckTimeoutMs,
      heartbeatIntervalMs, stopNotificationsTimeoutMs,
      paceBackoffStepMs, paceBackoffMaxMs, now, sleep,
    });
    this.events = [];
    this.phase = 'idle';
    this.completed = false;
    this.doneReceived = false;
    this.awaitingReboot = false;
    this.disconnectedDuringFinish = false;
    this.finishDispatched = false;
    this.finishWriteRejected = false;
    this.disconnectReason = null;
    this.notificationsStarted = false;
    this.ended = false;
    this.gattTimedOut = false;
    this.stopNotificationsFailed = false;
    this.abortWritePending = false;
    this.abortAckReceived = false;
    this.pendingGattOps = new Set();
    this.aborted = false;
    this.active = false;
    this.started = false;
    this.finishing = false;
    this.failure = null;
    this.waiter = null;
    this.abortAck = null;
    this.resolveAbortAck = null;
    this.onNotification = (event) => {
      if (this.ended || !this.active) return;
      try {
        const reply = unpackOtaNotification(event.target.value);
        if (this.aborted) {
          if (reply.type === 'ack' && reply.status === 0xfe) {
            this.abortAckReceived = true;
            this.resolveAbortAck?.();
          }
          return;
        }
        if (this.failure || this.completed) return;
        if (this.phase === 'idle') return;
        // Older peers may report an unsupported probe as a device error; filter strictly by phase.
        if (this.phase === 'probing') {
          if (reply.type === 'link') {
            this.events.push(reply);
            this.waiter?.wake?.();
          }
          return;
        }
        if (this.phase === 'starting') {
          if (reply.type === 'ready') {
            this.events.push(reply);
            this.waiter?.wake?.();
          }
          return;
        }
        if (this.phase === 'transferring') {
          if (reply.type !== 'ack') return;
          if (reply.status !== 0 && reply.status !== 1) {
            this.interrupt(bleOtaError('BLE_OTA_DEVICE_ERROR', `设备蓝牙升级错误: ${reply.statusName}`));
            return;
          }
          this.events.push(reply);
          this.waiter?.wake?.();
          return;
        }
        if (this.phase === 'finishing') {
          if (reply.type !== 'done') return;
          if (reply.status !== 0) {
            if (reply.status === 0x16) {
              this.interrupt(bleOtaError('BLE_OTA_DEVICE_MISMATCH', '待刷固件机型与当前设备不匹配，设备已拒绝升级'));
              return;
            }
            this.interrupt(bleOtaError('BLE_OTA_VERIFY_FAILED', `设备固件校验失败: ${reply.statusName}`));
            return;
          }
          // The GATT disconnect can arrive before the FINISH write resolves.
          this.completed = true;
          this.doneReceived = true;
          this.awaitingReboot = true;
          this.events.push(reply);
          this.waiter?.wake?.();
        }
      } catch (error) {
        if (this.phase !== 'probing' && !this.aborted && !this.ended) {
          this.interrupt(bleOtaError('BLE_OTA_PROTOCOL_ERROR', error.message));
        }
      }
    };
  }

  get gattWedged() {
    if (!this.isConnected()) return false;
    if (this.completed || (this.awaitingReboot && !this.failure)) return false;
    return this.gattTimedOut
      || this.stopNotificationsFailed
      || this.pendingGattOps.size > 0
      || (this.abortWritePending && !this.abortAckReceived);
  }

  failOnForcedDisconnect(error) {
    this.awaitingReboot = false;
    this.disconnectedDuringFinish = false;
    this.interrupt(error || bleOtaError('BLE_OTA_DISCONNECTED', '蓝牙连接被强制断开'));
  }

  interrupt(error) {
    this.failure ||= error;
    const waiter = this.waiter;
    waiter?.onCancel?.();
    waiter?.reject(this.failure);
  }

  check() {
    if (this.failure) throw this.failure;
    if (!this.completed && !this.awaitingReboot && !this.isConnected()) {
      this.notifyDisconnected();
      if (this.failure) throw this.failure;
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
    let settled = false;
    return this.wait((waiter) => {
      if (wakeOnDone) {
        waiter.wake = () => {
          if (this.completed || this.disconnectedDuringFinish) waiter.resolve();
        };
      }
      const opPromise = Promise.resolve().then(operation);
      this.pendingGattOps.add(opPromise);
      opPromise.then(
        (value) => {
          settled = true;
          this.pendingGattOps.delete(opPromise);
          waiter.resolve(value);
        },
        (error) => {
          settled = true;
          this.pendingGattOps.delete(opPromise);
          waiter.reject(error);
        },
      );
    }, timeoutMs, ({ reject }) => {
      if (!settled && this.isConnected()) this.gattTimedOut = true;
      const timeoutError = bleOtaError(code, '蓝牙 GATT 操作超时');
      if (this.phase === 'finishing') this.failure ||= timeoutError;
      reject(timeoutError);
    });
  }

  nextEvent(type, deadline) {
    const take = () => {
      const index = this.events.findIndex((event) => event.type === type);
      return index < 0 ? null : this.events.splice(index, 1)[0];
    };
    this.check();
    const event = take();
    if (event) return event;
    if (type === 'done' && this.disconnectedDuringFinish) return null;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    return this.wait((waiter) => {
      waiter.wake = () => {
        const reply = take();
        if (reply) {
          waiter.resolve(reply);
          return;
        }
        if (type === 'done' && this.disconnectedDuringFinish) {
          waiter.resolve(null);
        }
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
    this.phase = 'probing';
    this.probingLink = true;
    try {
      await this.writeControl(packOtaLinkInfo(), timeoutMs, 'BLE_OTA_LINK_TIMEOUT');
      return await this.nextEvent('link', deadline);
    } catch (_) {
      this.check();
      return null;
    } finally {
      this.probingLink = false;
      if (this.phase === 'probing') this.phase = 'idle';
      this.events = this.events.filter((event) => event.type !== 'link');
    }
  }

  async stopControlNotifications() {
    if (!this.notificationsStarted) return;
    this.notificationsStarted = false;
    const control = this.controlCharacteristic;
    if (!control || typeof control.stopNotifications !== 'function' || !this.isConnected()) return;
    const expectingReboot = Boolean(
      (this.completed || this.awaitingReboot || this.disconnectedDuringFinish) && !this.failure,
    );
    let settled = false;
    let timer = null;
    try {
      const stopPromise = Promise.resolve().then(() => control.stopNotifications());
      stopPromise.then(() => { settled = true; }, () => { settled = true; });
      await Promise.race([
        stopPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            if (!settled && this.isConnected() && !expectingReboot) this.gattTimedOut = true;
            resolve();
          }, this.stopNotificationsTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (_) {
      if (this.isConnected() && !expectingReboot) {
        this.stopNotificationsFailed = true;
      }
    } finally {
      if (timer) clearTimeout(timer);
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
    this.ended = false;
    this.phase = 'idle';
    let lastProgressAt = this.now();
    const emitProgress = (progress) => {
      lastProgressAt = this.now();
      onProgress(progress);
    };
    try {
      this.check();
      control.addEventListener('characteristicvaluechanged', this.onNotification);
      await this.runOperation(() => control.startNotifications(), this.readyTimeoutMs, 'BLE_OTA_READY_TIMEOUT');
      this.notificationsStarted = true;
      const probedMtu = (await this.probeLink(linkInfoTimeoutMs))?.mtu || 0;
      this.check();
      if (maxWriteLen != null && maxWriteLen < start.byteLength) {
        throw bleOtaError('BLE_OTA_MTU_TOO_SMALL', `蓝牙写入上限 (${maxWriteLen}) 无法容纳 44 字节启动帧`);
      }
      this.events = [];
      this.started = true;
      this.phase = 'starting';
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
      this.phase = 'transferring';
      const grantedWindowSize = Math.max(BLE_OTA_LIMITS.MIN_WINDOW_SIZE,
        Math.min(BLE_OTA_LIMITS.MAX_WINDOW_SIZE, ready.windowSize));
      const maxPayload = calcMaxDataPayload(ready.mtu, { clientMtu, maxWriteLen });
      emitProgress({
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
        let lastHeartbeatOffset = winStart;
        this.events = this.events.filter((event) => event.type !== 'ack');
        for (let offset = winStart; offset < winEnd; offset += maxPayload) {
          const chunkEnd = Math.min(offset + maxPayload, winEnd);
          const packet = packOtaDataPacket(offset, wireBytes.subarray(offset, chunkEnd));
          await this.runOperation(() => write(this.dataCharacteristic, 'writeValueWithoutResponse', packet),
            this.ackTimeoutMs, 'BLE_OTA_WRITE_TIMEOUT');
          if (chunkEnd > lastHeartbeatOffset
              && Number.isFinite(this.heartbeatIntervalMs) && this.heartbeatIntervalMs > 0
              && this.now() - lastProgressAt >= this.heartbeatIntervalMs) {
            lastHeartbeatOffset = chunkEnd;
            const speedKBs = speed();
            emitProgress({
              stage: 'downloading',
              heartbeat: true,
              progress: Math.max(1, progressAtOffset()),
              wireOffset,
              sentOffset: chunkEnd,
              wireSize,
              rawSize,
              speedKBs,
              retries,
              msg: `正在通过蓝牙传输固件 (${speedKBs.toFixed(1)} KB/s)`,
            });
          }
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
          emitProgress({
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
          emitProgress({
            stage: 'downloading', progress: Math.max(1, progressAtOffset()), wireOffset, wireSize, rawWritten: ack.rawWritten,
            rawSize, speedKBs, dropCnt: ack.dropCnt, retries,
            msg: `正在通过蓝牙传输固件 (${speedKBs.toFixed(1)} KB/s)`,
          });
        }
      }

      const speedKBs = speed();
      const finalProgress = { wireOffset, wireSize, rawWritten: rawSize, rawSize, speedKBs };
      this.check();
      emitProgress({ stage: 'verifying', progress: 99, ...finalProgress, msg: '正在校验固件并写入启动区...' });
      this.check();
      this.finishing = true;
      this.phase = 'finishing';
      try {
        await this.runOperation(() => {
          this.finishDispatched = true;
          return write(this.controlCharacteristic, 'writeValueWithResponse', packOtaFinish());
        }, this.finishTimeoutMs, 'BLE_OTA_FINISH_TIMEOUT', true);
      } catch (error) {
        if (!this.completed) {
          if (error?.code === 'BLE_OTA_FINISH_TIMEOUT' || this.failure) {
            this.failure ||= error;
            throw error;
          }
          if (this.finishDispatched && (this.disconnectedDuringFinish || !this.isConnected())) {
            this.disconnectedDuringFinish = true;
            this.awaitingReboot = true;
            this.disconnectReason = error?.message || 'disconnected_during_finish';
          } else {
            this.finishWriteRejected = true;
            this.failure ||= error;
            throw error;
          }
        }
      }
      const done = await this.nextEvent('done', performance.now() + this.finishTimeoutMs);
      if (!done) {
        if (this.finishDispatched && this.disconnectedDuringFinish && !this.failure) {
          this.awaitingReboot = true;
          emitProgress({
            stage: 'awaiting_reboot',
            progress: 99,
            awaitingReboot: true,
            committed: false,
            commitUncertain: true,
            doneConfirmed: false,
            ...(this.disconnectReason ? { disconnectReason: this.disconnectReason } : {}),
            ...finalProgress,
            msg: '已发送提交指令后连接断开，提交状态待确认，等待设备重连核验版本...',
          });
          return {
            ok: true,
            committed: false,
            commitUncertain: true,
            awaitingReboot: true,
            doneConfirmed: false,
            ...(this.disconnectReason ? { disconnectReason: this.disconnectReason } : {}),
            rawSize, wireSize, elapsedMs: this.now() - startedAt, speedKBs,
            retries, mtu: ready.mtu, windowSize: grantedWindowSize,
          };
        }
        const finishTimeout = bleOtaError('BLE_OTA_FINISH_TIMEOUT', '等待设备固件校验超时');
        this.failure ||= finishTimeout;
        throw finishTimeout;
      }
      emitProgress({
        stage: 'awaiting_reboot',
        progress: 99,
        awaitingReboot: true,
        committed: true,
        doneConfirmed: true,
        ...finalProgress,
        msg: '固件已写入启动区，等待设备重启并确认新版本...',
      });
      return {
        ok: true, committed: true, awaitingReboot: true, doneConfirmed: true,
        rawSize, wireSize, elapsedMs: this.now() - startedAt, speedKBs,
        totalDeviceMs: done.totalDeviceMs, flashWriteMs: done.flashWriteMs, minFreeHeap: done.minFreeHeap,
        dropCnt: done.dropCnt, retries, txPhy: done.txPhy, rxPhy: done.rxPhy,
        mtu: ready.mtu, windowSize: grantedWindowSize,
      };
    } catch (error) {
      this.failure ||= error;
      throw error;
    } finally {
      try {
        await this.sendAbortAndWaitAck();
        if (this.failure?.code === 'BLE_OTA_ABORTED' && this.started && !this.abortAckReceived) {
          this.failure.code = 'BLE_OTA_ABORT_UNCONFIRMED';
          this.failure.message = '传输已中断，设备未确认取消升级，请检查设备状态';
        }
      } finally {
        this.ended = true;
        this.phase = 'ended';
        control.removeEventListener('characteristicvaluechanged', this.onNotification);
        this.active = false;
        await this.stopControlNotifications();
      }
    }
  }

  async abort({ timeoutMs = this.abortAckTimeoutMs } = {}) {
    if (this.finishDispatched && !this.finishWriteRejected && !this.failure) {
      return { ...CANNOT_ABORT_FINISHING, committed: this.doneReceived === true };
    }
    if (!this.active || this.completed || this.awaitingReboot) return { aborted: false };
    this.aborted = true;
    this.interrupt(bleOtaError('BLE_OTA_ABORTED', '蓝牙升级已取消'));
    const ackPromise = this.sendAbortAndWaitAck(timeoutMs);
    if (ackPromise) {
      await ackPromise;
    } else if (this.pendingGattOps.size > 0) {
      await Promise.resolve();
    }
    if (this.started && !this.abortAckReceived) {
      return { ok: false, aborted: false, code: 'BLE_OTA_ABORT_UNCONFIRMED',
        message: '传输已中断，设备未确认取消升级，请检查设备状态' };
    }
    return { aborted: true };
  }

  notifyDisconnected() {
    this.resolveAbortAck?.();
    if (
      this.active
      && this.phase === 'finishing'
      && this.finishDispatched
      && !this.finishWriteRejected
      && !this.completed
      && !this.aborted
      && !this.failure
    ) {
      this.disconnectedDuringFinish = true;
      this.awaitingReboot = true;
      this.disconnectReason ||= 'gatt_disconnected_during_finish';
      this.waiter?.wake?.();
      return;
    }
    if (this.active && !this.completed && !this.awaitingReboot && !this.aborted) {
      this.interrupt(bleOtaError('BLE_OTA_DISCONNECTED', '设备在蓝牙升级过程中断开连接'));
    }
  }

  sendAbortAndWaitAck(timeoutMs = this.abortAckTimeoutMs) {
    if (this.abortAck) return this.abortAck;
    if (
      !this.started
      || (this.finishDispatched && !this.finishWriteRejected)
      || this.completed
      || this.awaitingReboot
      || !this.isConnected()
    ) return;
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
        if (!this.resolveAbortAck) return;
        this.abortWritePending = true;
        return Promise.resolve()
          .then(() => write(this.controlCharacteristic, 'writeValueWithResponse', packOtaAbort()))
          .finally(() => { this.abortWritePending = false; });
      }).catch(() => {});
    });
    return this.abortAck;
  }
}

module.exports = { BleOtaClient, bleOtaError };
