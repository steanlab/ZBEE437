/* Adapted from gerard780/hanshow-rp2040-programmer (MIT) for ZBee437 (437Q-N).
 * Adds 681013 (BY25D40 512 KiB) JEDEC ID support. */
(function (root) {
  'use strict';
  const revision = 'zbee437-1.0';
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  function check(signal) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  }
  function encode(values) {
    const out = new Uint8Array(values.length * 10);
    values.forEach((value, i) => {
      out[i * 10] = i === 0 ? 0x80 : 0xfe;
      for (let bit = 0; bit < 8; bit++) out[i * 10 + bit + 1] = value & (0x80 >> bit) ? 0x80 : 0xfe;
      out[i * 10 + 9] = 0xfe;
    });
    return out;
  }
  const stop = () => encode([0xff]);
  const baudRates = [460800, 921600, 1500000, 2000000];
  function defaultBaud(version) { return 921600; }
  const header = (address, mode) => [0x5a, (address >> 16) & 255, (address >> 8) & 255, address & 255, mode];
  function writePacket(address, data) {
    const body = encode([...header(address, 0), ...data]);
    const out = new Uint8Array(body.length + 10);
    out.set(body); out.set(stop(), body.length);
    return out;
  }
  function decode(bytes) {
    if (bytes.length !== 9 || (bytes[8] & 0xfe) !== 0xfe) throw new Error('Invalid SWS reply');
    let value = 0;
    for (let i = 0; i < 8; i++) value = (value << 1) | ((bytes[i] & (i === 0 ? 0x20 : 0x10)) === 0 ? 1 : 0);
    return value;
  }
  async function bounded(promise, timeout, message) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeout);
      })]);
    } finally { clearTimeout(timer); }
  }

  class SerialIO {
    constructor(port, timeout = 1500) {
      this.port = port; this.timeout = timeout;
      this.reader = port.readable.getReader();
      this.writer = port.writable.getWriter();
      this.queue = []; this.available = 0; this.waiter = null;
      this.error = null; this.closing = false;
      this.pumpTask = this.pump();
    }
    wake() { if (this.waiter) { const wake = this.waiter; this.waiter = null; wake(); } }
    async pump() {
      try {
        while (!this.closing) {
          const {value, done} = await this.reader.read();
          if (done) break;
          if (value?.length) {
            this.queue.push(value); this.available += value.length;
            if (this.available > 65536) throw new Error('Receive buffer overflow');
            this.wake();
          }
        }
        if (!this.closing) this.error = new Error('Serial device disconnected');
      } catch (error) { this.error = error; }
      finally { this.reader.releaseLock(); this.readerReleased = true; this.wake(); }
    }
    clear() { this.queue = []; this.available = 0; }
    async settle() { await sleep(25); this.clear(); }
    async readExactly(count, timeout = this.timeout) {
      const deadline = performance.now() + timeout;
      while (this.available < count) {
        if (this.error) throw this.error;
        if (this.closing) throw new Error('Serial port closing');
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`Serial timeout (${this.available}/${count} bytes); check RX -> SWS wiring`);
        let timer;
        await new Promise(resolve => {
          const wake = () => { clearTimeout(timer); if (this.waiter === wake) this.waiter = null; resolve(); };
          this.waiter = wake; timer = setTimeout(wake, remaining);
        });
      }
      if (this.error) throw this.error;
      const out = new Uint8Array(count);
      let offset = 0;
      while (offset < count) {
        const first = this.queue[0], take = Math.min(first.length, count - offset);
        out.set(first.subarray(0, take), offset); offset += take; this.available -= take;
        if (take === first.length) this.queue.shift(); else this.queue[0] = first.subarray(take);
      }
      return out;
    }
    async send(bytes, echo = true) {
      if (this.error) throw this.error;
      for (let offset = 0; offset < bytes.length; offset += 60) {
        const chunk = bytes.subarray(offset, offset + 60);
        try {
          await bounded(this.writer.write(chunk), 2000, 'Serial write timed out');
        } catch (error) { this.error = error; throw error; }
        if (echo) {
          const received = await this.readExactly(chunk.length);
          if (!equal(received, chunk)) {
            const first = chunk.findIndex((byte, i) => byte !== received[i]);
            throw new Error(`Serial echo mismatch at byte ${offset + first}: expected 0x${hex(chunk.subarray(first, first + 1))}, got 0x${hex(received.subarray(first, first + 1))}; check wiring/baud`);
          }
        }
      }
    }
    async close() {
      this.closing = true; this.wake();
      const errors = [];
      if (!this.readerReleased) {
        try { await bounded(this.reader.cancel(), 2000, 'Reader stop timeout'); } catch (e) { errors.push(e.message); }
      }
      try { await bounded(this.pumpTask, 2000, 'Reader lock timeout'); } catch (e) { errors.push(e.message); }
      try { this.writer.releaseLock(); } catch (e) { errors.push(e.message); }
      try { await bounded(this.port.close(), 3000, 'Port close timeout'); } catch (e) { errors.push(e.message); }
      if (errors.length) throw new Error(errors.join('; '));
    }
  }

  const flashSizes = Object.freeze({
    'eb6013': 524288, '681013': 524288, 'c86013': 524288,
    '856013': 524288, '5e3213': 524288, '514013': 524288,
    'c86014': 1048576, '5e3214': 1048576, 'c86010': 65536,
  });
  function flashSize(jedec) {
    const size = flashSizes[hex(jedec)];
    if (!size) throw new Error(`Unsupported flash JEDEC ID ${hex(jedec)}`);
    return size;
  }

  class Reader {
    constructor(io, log = () => {}, baudRate = 921600) {
      if (!baudRates.includes(baudRate)) throw new Error('Unsupported SWS baud rate');
      this.io = io; this.log = log; this.baudRate = baudRate;
    }
    reg(address, data) { return this.io.send(writePacket(address, data)); }
    async read(address, count, signal, timeoutMs) {
      await sleep(50); this.io.clear();
      await this.io.send(encode(header(address, 0x80)));
      const out = new Uint8Array(count);
      try {
        for (let i = 0; i < count; i++) {
          check(signal);
          await this.io.send(Uint8Array.of(0xfe), false);
          out[i] = decode(await this.io.readExactly(9, timeoutMs));
        }
      } finally {
        await this.io.settle();
        await this.io.send(stop());
      }
      return out;
    }
    async activate({activationMs = 3000, pulseReset = false, haltOnly = false, signal, scanDeadlineMs = 5000, probeTimeoutMs = 250} = {}) {
      check(signal);
      if (pulseReset && !haltOnly) {
        await this.io.port.setSignals({dataTerminalReady: true, requestToSend: true});
        await sleep(100);
        await this.io.port.setSignals({dataTerminalReady: false, requestToSend: false});
      }
      this.log(haltOnly ? 'Pausing tag CPU...' : 'Stopping CPU and calibrating SWS...');
      let pendingEchoBytes = 0;
      if (!haltOnly) {
        const packet = writePacket(0x6f, [0x20]);
        await this.io.send(packet, false); pendingEchoBytes += packet.length;
      }
      const deadline = performance.now() + activationMs;
      while (performance.now() < deadline) {
        check(signal);
        for (let i = 0; i < 5; i++) {
          const packet = writePacket(0x602, [5]);
          await this.io.send(packet, false); pendingEchoBytes += packet.length;
        }
        if (this.drainActivationEcho) {
          await this.drainActivationEcho(pendingEchoBytes, signal); pendingEchoBytes = 0;
        }
        this.io.clear();
        await sleep(5);
      }
      if (pendingEchoBytes && this.drainActivationEcho) await this.drainActivationEcho(pendingEchoBytes, signal);
      await this.io.settle(); await this.io.send(stop()); await this.reg(0x602, [5]);
      let diagLogged = false;
      let triedCount = 0;
      // Bounded per-attempt scan time: if the chip isn't answering at all
      // (asleep, or no RX continuity), there is no point burning the full
      // 1500ms-per-divisor timeout across all ~70 candidate divisors --
      // that alone can take 60-100s and leaves nothing of a short wake
      // window for a *retried* attempt to land in. Give up on this scan
      // quickly instead, so the caller (RP2040Reader.activate's retry
      // loop) gets several short, cheap tries rather than one long one.
      const scanDeadline = performance.now() + scanDeadlineMs;
      for (let divisor = Math.round(32000000 / this.baudRate); divisor <= Math.round(96000000 / this.baudRate); divisor++) {
        if (performance.now() > scanDeadline) break;
        check(signal); await this.io.settle();
        await this.reg(0xb2, [divisor]);
        triedCount++;
        try {
          const gotDiv = await this.read(0xb2, 1, signal, probeTimeoutMs);
          if (!equal(gotDiv, Uint8Array.of(divisor))) {
            if (!diagLogged) { diagLogged = true; this.log(`SWS diag (div=${divisor}): read(0xb2) got 0x${hex(gotDiv)}`); }
            continue;
          }
          const ids = [];
          for (let i = 0; i < 3; i++) ids.push(await this.read(0x7d, 3, signal, probeTimeoutMs));
          if (!equal(ids[0], ids[1]) || !equal(ids[0], ids[2])) {
            if (!diagLogged) { diagLogged = true; this.log(`SWS diag (div=${divisor}): unstable 0x7d = ${hex(ids[0])}/${hex(ids[1])}`); }
            continue;
          }
          if (ids[0][1] !== 0x62 || ids[0][2] !== 0x55) throw new Error(`Unsupported chip ${hex(ids[0])}`);
          this.log(`Chip ${hex(ids[0])}, SWS divider ${divisor}`);
          await this.reg(0x0d, [0]); await this.reg(0x0c, [0xab, 1]); await this.reg(0x0d, [1]);
          await sleep(1);
          return {chipId: hex(ids[0]), divisor};
        } catch (error) {
          if (!diagLogged) { diagLogged = true; this.log(`SWS diag (div=${divisor}): ${error.message}`); }
          if (signal?.aborted || this.io.error || error.message.startsWith('Unsupported chip')) throw error;
        }
      }
      this.log(`SWS calibration: 0/${triedCount} divisors answered within ${scanDeadlineMs}ms`);
      throw new Error('SWS calibration failed. Check wiring, 3.3V power (no battery), and reset.');
    }
    async spiRead(command, count, signal, readData = this.read.bind(this)) {
      await this.reg(0xb3, [0x80]);
      try {
        await this.reg(0x0d, [0]); await this.reg(0x0c, [...command, 0]);
        await this.reg(0x0d, [0x0a]);
        return await readData(0x0c, count, signal);
      } finally { await this.reg(0x0d, [1]); await this.reg(0xb3, [0]); }
    }
    readFlash(address, count, signal) {
      return this.spiRead([3, (address >> 16) & 255, (address >> 8) & 255, address & 255], count, signal);
    }
    async restore() {
      const warnings = [];
      const attempt = async op => { try { await op(); } catch (e) { warnings.push(e.message); } };
      await attempt(() => this.io.settle());
      await attempt(() => this.io.send(stop()));
      await attempt(() => this.reg(0x0d, [1]));
      await attempt(() => this.reg(0xb3, [0]));
      await attempt(() => this.reg(0x6f, [0x22]));
      await attempt(() => this.io.port.setSignals({dataTerminalReady: false, requestToSend: false}));
      return warnings;
    }
  }

  class USBBridge {
    constructor(device) { this.device = device; }
    setup(request, value = 0) { return {requestType: 'vendor', recipient: 'device', request, value, index: 0}; }
    async input(request, length, value = 0) {
      const reply = await bounded(this.device.controlTransferIn(this.setup(request, value), length), 2000, 'RP2040 USB timeout');
      if (reply.status !== 'ok' || reply.data?.byteLength !== length) throw new Error(`Incomplete RP2040 USB reply (0x${request.toString(16)})`);
      return reply.data;
    }
    async output(request, value = 0) {
      const reply = await bounded(this.device.controlTransferOut(this.setup(request, value)), 2000, 'RP2040 USB timeout');
      if (reply.status !== 'ok') throw new Error(`RP2040 USB request 0x${request.toString(16)} failed`);
    }
    async status() {
      const data = await this.input(1, 40);
      if (data.getUint32(0, true) !== 0x31505348) throw new Error('Unexpected RP2040 firmware');
      const version = data.getUint32(4, true);
      if (![0x10003, 0x10004, 0x10005, 0x10006].includes(version)) throw new Error('Install RP2040 bridge v1.6 UF2');
      return {version: `${version >>> 16}.${version & 0xffff}`, flags: data.getUint32(8, true), tx: data.getUint32(24, true), faults: data.getUint32(28, true), baudRate: data.getUint32(12, true)};
    }
    async open() {
      if (this.device.vendorId !== 0xcafe || this.device.productId !== 0x4012) throw new Error('Select Hanshow RP2040 bridge');
      await this.device.open();
      if (!this.device.configuration) await this.device.selectConfiguration(1);
      await this.device.claimInterface(4);
      const status = await this.status();
      if (['1.5', '1.6'].includes(status.version)) {
        const width = (await this.input(0x21, 4)).getUint32(0, true);
        if (width !== 3) {
          await this.output(0x21, 3);
          if ((await this.input(0x21, 4)).getUint32(0, true) !== 3) throw new Error('SWS width verify failed');
        }
      }
      return status;
    }
    async block(count, signal) {
      let completed = false;
      try {
        check(signal); await this.output(0x10, count);
        const deadline = performance.now() + 10000;
        while (performance.now() < deadline) {
          check(signal);
          const data = await this.input(0x11, 8);
          const state = data.getUint32(0, true), received = data.getUint32(4, true);
          if (state === 2) {
            if (received !== count) throw new Error(`RP2040 returned ${received}/${count} bytes`);
            const payload = await this.input(0x13, count);
            completed = true;
            return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength).slice();
          }
          if (state !== 1) throw new Error(`RP2040 block read failed (state ${state})`);
          await sleep(5);
        }
        throw new Error('RP2040 block read timed out');
      } finally {
        if (!completed) { await this.output(0x12); await sleep(60); }
      }
    }
    async close() {
      if (this.device.opened) await bounded(this.device.close(), 3000, 'RP2040 USB close timeout');
    }
  }

  class RP2040Reader extends Reader {
    constructor(io, bridge, log, baudRate = 921600) { super(io, log, baudRate); this.bridge = bridge; this.blockSize = 4096; }
    async drainActivationEcho(count, signal) {
      check(signal);
      const timeout = Math.max(this.io.timeout, Math.ceil(count * 10000 / this.baudRate) + 250);
      await this.io.readExactly(count, timeout); check(signal);
    }
    async resynchronize() {
      if (!this.paired) throw new Error('Unpaired programmer');
      await this.bridge.output(0x12); await sleep(60);
      await this.io.settle();
      await this.io.send(stop(), false); await this.io.settle();
      await this.io.send(stop());
      await this.reg(0x0d, [1]); await this.reg(0xb3, [0]);
      if (!equal(await this.read(0x602, 1), Uint8Array.of(5))) throw new Error('CPU halt verify failed');
    }
    async activate(options = {}) {
      await this.io.port.setSignals({dataTerminalReady: false, requestToSend: false});
      await sleep(50);
      await this.io.settle();
      const before = await this.bridge.status();
      await this.io.send(stop()); await sleep(25);
      const after = await this.bridge.status();
      if (((after.tx - before.tx) >>> 0) !== 10) throw new Error('Wrong serial port selected; choose this RP2040 SWS port (if00)');
      this.paired = true;
      if (after.baudRate !== this.baudRate) throw new Error(`RP2040 baud ${after.baudRate} != selected ${this.baudRate}`);

      // The TLSR8258's SWire debug port only answers for a short window
      // right after a reset/power-up; a sleepy Zigbee end device (stock
      // firmware or ZBee437 alike) settles back into deep sleep between
      // wake events and stops responding again. One reset pulse does not
      // reliably land inside that window, so -- unlike the port-selection
      // checks above, which are not transient and should fail fast --
      // the halt+calibrate step itself is retried with a fresh pulse each
      // time instead of surfacing the first timeout to the user.
      const maxAttempts = options.haltOnly ? 1 : 5;
      let lastError;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        check(options.signal);
        if (!options.haltOnly) {
          await this.io.port.setSignals({dataTerminalReady: true, requestToSend: true});
          await sleep(100);
          const held = await this.bridge.status();
          this.log(`Reset pulse ${attempt}/${maxAttempts}: flags 0x${held.flags.toString(16)} (bit1 = reset_asserted)`);
          await this.io.port.setSignals({dataTerminalReady: false, requestToSend: false});
          await sleep(20);
          const freed = await this.bridge.status();
          this.log(`After pulse: flags 0x${freed.flags.toString(16)}`);
        }
        try {
          const identity = await super.activate({...options, pulseReset: false});
          const divisor = Math.round(48000000 / this.baudRate);
          await this.reg(0xb2, [divisor]);
          if (!equal(await this.read(0xb2, 1, options.signal), Uint8Array.of(divisor))) throw new Error('RP2040 SWS divider verify failed');
          identity.divisor = divisor;
          this.baseline = await this.bridge.status();
          return identity;
        } catch (error) {
          if (options.signal?.aborted || error.name === 'AbortError') throw error;
          lastError = error;
          if (attempt < maxAttempts) {
            this.log(`Connect retry ${attempt}/${maxAttempts}: ${error.message}`);
            await sleep(150);
          }
        }
      }
      throw lastError;
    }
    async blockRead(address, count, signal) {
      await this.io.send(encode(header(address, 0x80)));
      try { return await this.bridge.block(count, signal); }
      finally { await this.io.send(stop()); }
    }
    async readFlash(address, count, signal) {
      let lastError;
      const readData = this.legacyRead ? this.read.bind(this) : this.blockRead.bind(this);
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          return await this.spiRead([3, (address >> 16) & 255, (address >> 8) & 255, address & 255], count, signal, readData);
        } catch (error) {
          if (signal?.aborted || error.name === 'AbortError') throw error;
          lastError = error;
          this.log(`Read retry ${attempt}/4 at 0x${address.toString(16)}: ${error.message}`);
          try {
            await this.resynchronize();
            this.baseline = await this.bridge.status();
          } catch (e) {
            this.log(`Resync failed: ${e.message}`);
            await sleep(200);
          }
        }
      }
      throw lastError;
    }
    async verifyTransport() {
      const final = await this.bridge.status();
      if (final.faults !== this.baseline.faults) throw new Error('RP2040 reported transport faults');
    }
    async restore() {
      if (!this.paired) return [];
      return super.restore();
    }
  }

  async function capture(reader, options = {}) {
    const {signal, fullVerify = true, progress = () => {}, legacyRead = false} = options;
    reader.legacyRead = legacyRead;
    let result, failure;
    const started = new Date().toISOString();
    try {
      const identity = await reader.activate(options);
      const jedec = await reader.spiRead([0x9f], 3, signal);
      const size = flashSize(jedec);
      reader.log(`Flash ${hex(jedec)}: ${size.toLocaleString()} bytes. Reading${legacyRead ? ' (slow/legacy mode)' : ''}...`);
      const data = new Uint8Array(size);
      const blockSize = reader.blockSize || 256;
      // activate() only spends its first 3s repeatedly asserting halt
      // (reg 0x602=5); nothing re-asserts it for the rest of a long dump.
      // This was suspected as the cause of readback mismatches on a stock
      // tag whose LED kept blinking throughout the read, but that theory
      // was ruled out: the LED blinks identically during a known-good
      // read with the reference Python tool, so CPU activity (as shown by
      // the LED) does not by itself explain the mismatches. The periodic
      // re-halt below is kept anyway as a cheap precaution, not because it
      // is confirmed to fix anything.
      const haltIntervalMs = 800;
      let lastHalt = performance.now();
      async function keepHalted() {
        if (performance.now() - lastHalt >= haltIntervalMs) {
          await reader.reg(0x602, [5]);
          lastHalt = performance.now();
        }
      }
      for (let address = 0; address < size; address += blockSize) {
        check(signal);
        await keepHalted();
        const count = Math.min(blockSize, size - address);
        const block = await reader.readFlash(address, count, signal);
        if (block.length !== count) throw new Error(`Incomplete flash read at 0x${address.toString(16)}`);
        data.set(block, address);
        progress({phase: 'Reading pass 1', done: address + count, total: size});
      }
      const samples = [];
      if (!fullVerify) {
        for (let address = 0; address < size; address += 65536) samples.push(address);
        if (!samples.includes(size - 256)) samples.push(size - 256);
      }
      const verificationTotal = fullVerify ? size : samples.length * 256;
      const verifyBlockSize = fullVerify ? blockSize : 256;
      for (let done = 0; done < verificationTotal; done += verifyBlockSize) {
        check(signal);
        await keepHalted();
        const address = fullVerify ? done : samples[done / 256];
        const count = Math.min(verifyBlockSize, verificationTotal - done);
        const first = data.subarray(address, address + count);
        let verified = false, lastMismatch = null;
        for (let attempt = 1; attempt <= 3 && !verified; attempt++) {
          const fresh = await reader.readFlash(address, count, signal);
          if (fresh.length === count && equal(fresh, first)) {
            verified = true;
          } else {
            lastMismatch = address;
            if (attempt < 3) {
              reader.log(`Verify retry ${attempt}/3 at 0x${address.toString(16)}`);
              await sleep(100);
            }
          }
        }
        if (!verified) {
          throw new Error(`Readback mismatch near 0x${lastMismatch.toString(16)} after 3 attempts; backup rejected`);
        }
        progress({phase: 'Verifying pass 2', done: done + count, total: verificationTotal});
      }
      check(signal);
      if (reader.verifyTransport) await reader.verifyTransport();
      result = {data, metadata: {webDumperRevision: revision, ...identity, jedecId: hex(jedec), baudRate: reader.baudRate, started, captured: new Date().toISOString()}};
    } catch (error) { failure = error; }
    const warnings = await reader.restore();
    if (failure) { failure.cleanupWarnings = warnings; throw failure; }
    return result;
  }

  const api = {encode, writePacket, decode, SerialIO, Reader, USBBridge, RP2040Reader, capture, flashSize, hex, equal, defaultBaud, revision};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FirmwareDump = api;
})(globalThis);
