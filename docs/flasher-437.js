/* Guarded ZBee437 / 437Q-N flasher module over RP2040 v1.6 SWS bridge.
 * Mirrors nebular_debug_custom.py + make_tolerant_script.py + make_donor_script.py.
 * Hard-protects 0x7B000..0x7FFFF (serials, Factory Record, MAC/RF calibration). */
(function (root) {
  'use strict';
  const dump = root.FirmwareDump;
  const {equal, hex} = dump;

  const SECTOR = 4096, PAGE = 256, LIMIT = 0x2E000, SIZE = 524288;
  const ALLOWED_JEDEC = ['eb6013', '681013', 'c86013', '856013', '5e3213', '514013'];
  const requireValue = (cond, msg) => { if (!cond) throw new Error(msg); };
  const digest = async data => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
  const cancelled = signal => { if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError'); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function crc32(data) {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function crc16Ccitt(data) {
    let crc = 0x1d0f;
    for (const b of data) {
      crc ^= (b << 8);
      for (let k = 0; k < 8; k++) crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xffff) : ((crc << 1) & 0xffff);
    }
    return crc;
  }

  function inspect437Tag(full512k) {
    requireValue(full512k.length === SIZE, 'Backup must be 512 KiB');
    const rec = full512k.subarray(0x7e000, 0x7e000 + 92);
    const geomHex = hex(rec.subarray(0x12, 0x18));
    const model = rec[0x2f];
    const is437 = (geomHex === 'b000e001b501' && model === 0x2b);
    let rev = 'unknown';
    if (is437) rev = (rec[0] === 0x61 && rec[1] === 0xd7 && rec[46] === 0x0a) ? 'A' : (rec[0] === 0x9c && rec[1] === 0x2f && rec[46] === 0x03) ? 'B' : 'variant';
    const wfStored = full512k[0x78000] | (full512k[0x78001] << 8);
    const wfCalc = crc16Ccitt(full512k.subarray(0x78002, 0x7b000));
    return {is437, rev, geomHex, model, wfOk: wfStored === wfCalc, wfStored, wfCalc};
  }

  async function inspectBackups(first, second) {
    requireValue(first.length === SIZE && second.length === SIZE, 'Incomplete full backups');
    const reads = await Promise.all([first, second].map(async bytes => ({
      sha256: await digest(bytes),
      allZero: bytes.every(b => b === 0),
      allFF: bytes.every(b => b === 255),
    })));
    let mismatchedBytes = 0;
    for (let i = 0; i < SIZE; i++) if (first[i] !== second[i]) mismatchedBytes++;
    return {reads, mismatchedBytes, valid: mismatchedBytes === 0 && reads.every(r => !r.allZero && !r.allFF)};
  }

  async function validateBinary(input, {allowNonZBee437 = false} = {}) {
    const bytes = Uint8Array.from(input);
    requireValue(bytes.length >= 32 && bytes.length <= LIMIT, `Firmware size (${bytes.length} B) must be 32..${LIMIT} B (184 KiB max)`);
    requireValue(hex(bytes.subarray(8, 12)) === '4b4e4c54', 'Not a Telink firmware (missing KNLT header at +0x08)');
    const view = new DataView(bytes.buffer);
    const hdrLen = view.getUint32(24, true);
    requireValue(hdrLen >= 32 && hdrLen <= bytes.length, 'Invalid header length field at +0x18');
    if (hdrLen === bytes.length) {
      const c1 = crc32(bytes.subarray(0, hdrLen - 4));
      const c2 = (c1 ^ 0xffffffff) >>> 0;
      const tail = view.getUint32(hdrLen - 4, true);
      requireValue(tail === c1 || tail === c2, 'Firmware trailer CRC-32 mismatch');
    }
    const ascii = new TextDecoder('latin1').decode(bytes);
    const isZBee437 = ascii.includes('ZBee437');
    requireValue(isZBee437 || allowNonZBee437, 'Binary does not contain "ZBee437" identifier (enable override if flashing another 437 image)');

    const paddedLen = Math.ceil(bytes.length / SECTOR) * SECTOR;
    requireValue(paddedLen <= LIMIT, 'Padded length exceeds 0x2E000');
    const application = new Uint8Array(paddedLen);
    application.fill(255);
    application.set(bytes);
    return {application, firmwareBytes: bytes.length, firmwareSha256: await digest(bytes), isZBee437};
  }

  class FlashSession {
    constructor(reader, {allowRestore = false, allowWaveformWrite = false, legacyRead = false, onLog = () => {}} = {}) {
      this.reader = reader;
      this.protection = null;
      this.unlocked = false;
      this.allowWrites = false;
      this.allowRestore = allowRestore;
      this.allowWaveformWrite = allowWaveformWrite;
      this.legacyRead = legacyRead;
      this.onLog = onLog;
    }
    isAllowed(addr, size) {
      if (this.allowRestore) {
        if (addr >= 0 && addr + size <= 0x76000) return true;
        if (this.allowWaveformWrite && addr >= 0x78000 && addr + size <= 0x7b000) return true;
        return false;
      }
      if (addr >= 0 && addr + size <= LIMIT) return true;
      if (addr >= 0x34000 && addr + size <= 0x42000) return true; // NV_1 + old OTA slot 0x40000
      if (addr >= 0x70000 && addr + size <= 0x76000) return true; // NV_2
      return false;
    }
    async spi(command, count = 0, {legacyStatus = false} = {}) {
      const opcode = command[0];
      requireValue([3, 5, 0x35, 0x9f, 0x4b, 1, 2, 6, 0x20].includes(opcode), 'Disallowed SPI opcode');
      if ([1, 2, 6, 0x20].includes(opcode)) requireValue(this.allowWrites, 'Flash writes disabled');
      if ([2, 0x20].includes(opcode)) {
        const addr = command[1] * 65536 + command[2] * 256 + command[3];
        requireValue(this.unlocked && addr >= 0 && addr < 0x7b000, 'Write outside permitted < 0x7B000 region');
        if (opcode === 0x20) {
          requireValue(addr % SECTOR === 0 && this.isAllowed(addr, SECTOR), `Erase at 0x${addr.toString(16)} blocked by 437 safety policy`);
        } else {
          const len = command.length - 4;
          requireValue(len >= 1 && len <= PAGE && (addr % PAGE) + len <= PAGE && this.isAllowed(addr, len), `Program at 0x${addr.toString(16)} blocked by 437 safety policy`);
        }
      }
      if (opcode === 1) {
        const val = command[1] | (command[2] << 8);
        requireValue(this.protection !== null && [this.protection, this.protection & ~0x407c].includes(val), 'Unexpected SR16 value');
      }
      // Every step here (register writes and the final read) goes over the
      // single-wire SWS link, which has shown occasional transient glitches
      // (e.g. "Serial echo mismatch... check wiring/baud") unrelated to the
      // fast vs. legacy read path. A single glitch used to abort the whole
      // multi-minute backup/flash job outright; retry the short, idempotent
      // setup+read sequence a few times first, resyncing in between, the
      // same way RP2040Reader.readFlash() already does in flasher-sws.js.
      let lastError;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await this.reader.reg(0xb3, [0x80]); await this.reader.reg(0x0d, [0]);
          await this.reader.reg(0x0c, [...command, ...(count ? [0] : [])]);
          if (!count) return new Uint8Array();
          await this.reader.reg(0x0d, [0x0a]);
          return legacyStatus ? await this.reader.read(0x0c, count) : await this.reader.blockRead(0x0c, count);
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          lastError = error;
          if (attempt < 3) {
            this.onLog(`SPI retry ${attempt}/3 (opcode 0x${opcode.toString(16)}): ${error.message}`);
            try {
              if (typeof this.reader.resynchronize === 'function') await this.reader.resynchronize();
              else await sleep(200);
            } catch (e) {
              this.onLog(`Resync failed: ${e.message}`);
              await sleep(200);
            }
          }
        } finally {
          // Best-effort cleanup only: these two writes can themselves hit the
          // same transient glitch, and must never mask the real error/result
          // above or abort the retry loop by throwing here.
          try { await this.reader.reg(0x0d, [1]); } catch (e) { /* ignored, see above */ }
          try { await this.reader.reg(0xb3, [0]); } catch (e) { /* ignored, see above */ }
        }
      }
      throw lastError;
    }
    async status() { return (await this.spi([5], 1))[0] | ((await this.spi([0x35], 1))[0] << 8); }
    async ready(legacyStatus = false) {
      const deadline = performance.now() + 10000;
      while ((await this.spi([5], 1, {legacyStatus}))[0] & 1) {
        if (performance.now() > deadline) throw new Error('Flash busy timeout');
        await new Promise(r => setTimeout(r, 1));
      }
    }
    async setStatus(value) {
      await this.spi([6]); await this.spi([1, value & 255, value >> 8]); await this.ready();
      requireValue(await this.status() === value, 'SR16 verify failed');
    }
    async unlock() {
      const value = await this.status();
      requireValue([0x2c, 0x382c, 0x00, 0x3800].includes(value), `Unsupported protection SR=0x${value.toString(16)}`);
      this.protection = value | 0x2c;
      if (value & 0x407c) await this.setStatus(value & ~0x407c);
      this.unlocked = true;
    }
    async restoreProtection() {
      if (this.protection !== null) {
        this.unlocked = false;
        await this.setStatus(this.protection);
      }
    }
    readSector(offset) { return this.spi([3, offset >> 16, (offset >> 8) & 255, offset & 255], SECTOR, {legacyStatus: this.legacyRead}); }
    async eraseSector(offset) {
      await this.spi([6]);
      await this.spi([0x20, offset >> 16, (offset >> 8) & 255, offset & 255]);
      await this.ready();
      requireValue((await this.readSector(offset)).every(b => b === 255), `Sector 0x${offset.toString(16)} failed blank check`);
    }
    async writeSector(offset, data, before) {
      requireValue(equal(await this.readSector(offset), before), `Sector 0x${offset.toString(16)} changed before write`);
      await this.eraseSector(offset);
      for (let i = 0; i < SECTOR; i += PAGE) {
        const page = data.subarray(i, i + PAGE), addr = offset + i;
        if (page.every(b => b === 255)) continue;
        await this.spi([6]);
        await this.spi([2, addr >> 16, (addr >> 8) & 255, addr & 255, ...page]);
        await this.ready();
      }
      const actual = await this.readSector(offset);
      if (!equal(actual, data)) throw new Error(`Verify mismatch at sector 0x${offset.toString(16)}`);
    }
    async fullRead(phase, signal, progress) {
      const data = new Uint8Array(SIZE);
      for (let off = 0; off < SIZE; off += SECTOR) {
        cancelled(signal);
        data.set(await this.readSector(off), off);
        progress({phase, done: off + SECTOR, total: SIZE});
      }
      return data;
    }
  }

  async function installZBee437(reader, binBytes, options = {}) {
    const {signal, progress = () => {}, wipeNv = false, allowNonZBee437 = false, allowBadWf = false, legacyRead = false, onLog = () => {}} = options;
    const binary = await validateBinary(binBytes, {allowNonZBee437});
    const flash = new FlashSession(reader, {legacyRead, onLog});
    const touched = [];
    let before = null, failure = null, imageVerified = true, protectionVerified = true;

    try {
      const bridge = await reader.bridge.status();
      requireValue(bridge.version === '1.6', 'RP2040 bridge v1.6 required for flashing');
      requireValue([460800, 921600, 1500000].includes(reader.baudRate), 'Flashing requires 460800, 921600, or 1500000 baud');

      await reader.activate(options);
      const jedec = hex(await flash.spi([0x9f], 3));
      requireValue(ALLOWED_JEDEC.includes(jedec), `Unsupported flash JEDEC ${jedec}`);
      await flash.spi([0x4b, 0, 0, 0, 0], 16);
      const sr = await flash.status();
      onLog(`Tag connected: JEDEC=${jedec}, SR=0x${sr.toString(16).padStart(4, '0')}`);

      const r1 = await flash.fullRead('Backup read 1', signal, progress);
      const r2 = await flash.fullRead('Backup read 2', signal, progress);
      const val = await inspectBackups(r1, r2);
      requireValue(val.valid, 'Backup read 1 & 2 did not match! Check wiring/speed.');
      before = r1;

      const tagInfo = inspect437Tag(before);
      requireValue(tagInfo.is437, `Target is NOT a 437Q-N (geom=${tagInfo.geomHex}, model=0x${tagInfo.model.toString(16)})`);
      onLog(`437Q-N confirmed (Factory Rev ${tagInfo.rev}), Waveform 0x78000: ${tagInfo.wfOk ? 'OK' : 'BAD CRC'}`);
      if (!tagInfo.wfOk && !allowBadWf) {
        throw new Error('Waveform block (0x78000) has bad CRC! Use "Restore / Repair Waveform" below.');
      }

      const expected = before.slice();
      expected.set(binary.application, 0);
      const order = [];
      for (let off = SECTOR; off < binary.application.length; off += SECTOR) {
        if (!equal(before.subarray(off, off + SECTOR), expected.subarray(off, off + SECTOR))) order.push(off);
      }
      if (!equal(before.subarray(0, SECTOR), expected.subarray(0, SECTOR))) order.push(0);

      const nvEraseList = [];
      if (wipeNv) {
        for (let a = 0x34000; a < 0x42000; a += SECTOR) {
          if (!before.subarray(a, a + SECTOR).every(b => b === 255)) { nvEraseList.push(a); expected.fill(255, a, a + SECTOR); }
        }
        for (let a = 0x70000; a < 0x76000; a += SECTOR) {
          if (!before.subarray(a, a + SECTOR).every(b => b === 255)) { nvEraseList.push(a); expected.fill(255, a, a + SECTOR); }
        }
      }

      onLog(`Writing ${order.length} firmware sector(s), clearing ${nvEraseList.length} NV sector(s)...`);

      if (order.length || nvEraseList.length) {
        imageVerified = false; protectionVerified = false; flash.allowWrites = true;
        await flash.unlock();

        for (let i = 0; i < nvEraseList.length; i++) {
          cancelled(signal);
          await flash.eraseSector(nvEraseList[i]);
          progress({phase: 'Clearing Zigbee NV', done: i + 1, total: nvEraseList.length});
        }
        for (let i = 0; i < order.length; i++) {
          cancelled(signal);
          const off = order[i];
          touched.push(off);
          await flash.writeSector(off, expected.subarray(off, off + SECTOR), before.subarray(off, off + SECTOR));
          progress({phase: 'Programming firmware', done: i + 1, total: order.length});
        }
        const after = await flash.fullRead('Verifying complete flash', signal, progress);
        requireValue(equal(after, expected), 'Final full-flash verification mismatch!');
        requireValue(equal(after.subarray(0x78000), before.subarray(0x78000)), 'CRITICAL: Protected upper flash check failed!');
        imageVerified = true;
      }
      return {backup: before, jedec, tagInfo, writtenSectors: order.length, wipedNv: nvEraseList.length};
    } catch (e) {
      failure = e;
      if (touched.length && before) {
        try {
          await reader.resynchronize();
          for (const off of touched) {
            await flash.writeSector(off, before.subarray(off, off + SECTOR), await flash.readSector(off));
          }
          imageVerified = true;
          onLog('Original firmware sectors restored after failure.');
        } catch (recErr) {
          onLog('Auto-restore failed: ' + recErr.message);
        }
      }
    } finally {
      if (flash.protection !== null) {
        try {
          if (failure) await reader.resynchronize();
          await flash.restoreProtection();
          protectionVerified = true;
        } catch (pe) {
          protectionVerified = false;
          onLog('Protection restore failed: ' + pe.message);
        }
      }
      if (imageVerified && protectionVerified) await reader.restore();
      else await reader.bridge.output(0x12);
    }
    if (failure) { failure.backup = before; throw failure; }
  }

  async function restoreFromBackup(reader, backupBytes, options = {}) {
    const {signal, progress = () => {}, repairWaveform = false, legacyRead = false, onLog = () => {}} = options;
    const srcInfo = inspect437Tag(backupBytes);
    requireValue(srcInfo.is437, 'Selected backup file is NOT a 437Q-N 512 KiB dump');
    if (repairWaveform) requireValue(srcInfo.wfOk, 'Donor backup waveform block (0x78000) does not have a valid CRC!');

    const flash = new FlashSession(reader, {allowRestore: true, allowWaveformWrite: repairWaveform, legacyRead, onLog});
    const touched = [];
    let before = null, failure = null, imageVerified = true, protectionVerified = true;

    try {
      const bridge = await reader.bridge.status();
      requireValue(bridge.version === '1.6', 'RP2040 bridge v1.6 required');
      await reader.activate(options);
      const jedec = hex(await flash.spi([0x9f], 3));
      requireValue(ALLOWED_JEDEC.includes(jedec), `Unsupported flash JEDEC ${jedec}`);

      const r1 = await flash.fullRead('Backup read 1', signal, progress);
      const r2 = await flash.fullRead('Backup read 2', signal, progress);
      requireValue((await inspectBackups(r1, r2)).valid, 'Pre-restore readback mismatch');
      before = r1;

      const curInfo = inspect437Tag(before);
      requireValue(curInfo.is437, 'Connected tag is NOT a 437Q-N');

      const expected = before.slice();
      expected.set(backupBytes.subarray(0, 0x76000), 0);
      if (repairWaveform) expected.set(backupBytes.subarray(0x78000, 0x7b000), 0x78000);

      const order = [];
      for (let off = SECTOR; off < 0x76000; off += SECTOR) {
        if (!equal(before.subarray(off, off + SECTOR), expected.subarray(off, off + SECTOR))) order.push(off);
      }
      if (repairWaveform) {
        for (let off = 0x78000; off < 0x7b000; off += SECTOR) {
          if (!equal(before.subarray(off, off + SECTOR), expected.subarray(off, off + SECTOR))) order.push(off);
        }
      }
      if (!equal(before.subarray(0, SECTOR), expected.subarray(0, SECTOR))) order.push(0);

      onLog(`Restore plan: ${order.length} sector(s) (0x7B000..0x7FFFF preserved).`);
      if (order.length) {
        imageVerified = false; protectionVerified = false; flash.allowWrites = true;
        await flash.unlock();
        for (let i = 0; i < order.length; i++) {
          cancelled(signal);
          const off = order[i];
          touched.push(off);
          await flash.writeSector(off, expected.subarray(off, off + SECTOR), before.subarray(off, off + SECTOR));
          progress({phase: 'Restoring backup', done: i + 1, total: order.length});
        }
        const after = await flash.fullRead('Verifying complete flash', signal, progress);
        requireValue(equal(after, expected), 'Final restore verification mismatch!');
        imageVerified = true;
      }
      return {backup: before, jedec, writtenSectors: order.length};
    } catch (e) {
      failure = e;
      if (touched.length && before) {
        try {
          await reader.resynchronize();
          for (const off of touched) await flash.writeSector(off, before.subarray(off, off + SECTOR), await flash.readSector(off));
          imageVerified = true;
        } catch (_) {}
      }
    } finally {
      if (flash.protection !== null) {
        try {
          if (failure) await reader.resynchronize();
          await flash.restoreProtection();
          protectionVerified = true;
        } catch (_) { protectionVerified = false; }
      }
      if (imageVerified && protectionVerified) await reader.restore();
      else await reader.bridge.output(0x12);
    }
    if (failure) { failure.backup = before; throw failure; }
  }

  root.FirmwareFlash437 = {LIMIT, SIZE, inspect437Tag, validateBinary, installZBee437, restoreFromBackup, digest, crc16Ccitt};
})(globalThis);
