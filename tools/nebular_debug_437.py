#!/usr/bin/env python3
"""Back up and flash a 437Q-N tag with the Hanshow RP2040 bridge (ZBee437-safe)."""
import argparse
import codecs
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import struct
import sys
import threading
import time
import traceback
import urllib.request
import zipfile

PROGRAMMER_COMMIT = "6a044d631763308db7dfca55a9e2ec87ba63513b"
FIRMWARE_COMMIT = "bc0d0aa5f00a1f11add0038e2012f557b8419056"
DEPENDENCIES = {
    "tools/speed/benchmark_readback.py": "db45b4242f76da6856c92551143c47394dd08b37416e712618718d1e4db247e0",
    "tools/speed/flash_backend.py": "14e9eebbbc2191449bedf57b338fc44344d2fe06af1b2699457a7eed5c062101",
    "tools/speed/write_validation.py": "bcd4faba70930438e3b977354d1a4fd02fc825667feb28883c86b23dd1ee6139",
    "vendor/TLSR825xComFlasher.py": "2ea1b7c5266821e5d384a263daa7916bb4020fcdfb8f1ec0bed5842dcb94ca18",
}
FIRMWARE = {
    "3": (123620, "6e45a8652b54fb90faeab0bb24cc80fc3b930d3570c1979c7d0c26979c6f54a8"),
    "4": (123684, "91c75fe5f2e6745a976208c88deb94e59891c481f807e5deaf2c936501e1dc97"),
    "5": (126676, "4ae6960339678dbee606bddec9f8e6690d822d2f74d766b2f58f3e7b0eeefa8a"),
}
PRODUCT = bytes.fromhex(
    "61d70c0c210301000000000000020b000e00b000e001b501750018100000000000000000000000000000000087040a2b611040001000000f000f00000000ee020a00f21d8a2300000000000000000000000000000000000000000000"
)
FLASH_SIZE, APP_LIMIT, SECTOR = 0x80000, 0x2E000, 4096
REV2_RECORD = bytes({0: 0x9C, 1: 0x2F, 46: 0x03}.get(i, b) for i, b in enumerate(PRODUCT))

# Зоны старых прошивок, которые ZBee437 использует под Zigbee NV, счётчик сбросов и MAC/F_Cfg.
# Строго ниже 0x78000 (waveform / factory / калибровки Hanshow не затрагиваются).
WIPE_RANGES = (
    (0x34000, 0x42000),  # NV_1 (0x34000..0x3FFFF) + начало OTA B (0x40000..0x41FFF)
    (0x6E000, 0x78000),  # CFG_PRE_INSTALL_CODE, CFG_FACTORY_RST_CNT, NV_2, MAC, F_Cfg
)

MODELS = {
    "437": dict(
        flash_size=FLASH_SIZE,
        app_limit=APP_LIMIT,
        product_offset=0x7E000,
        product=PRODUCT,
        jedecs=("eb6013", "681013"),
        factory_start=0x78000,
        default_version="5",
    ),
}


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def utc():
    return datetime.now(timezone.utc).isoformat()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def durable(path, data):
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def json_file(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def checked_download(url, path, digest):
    if path.exists():
        data = path.read_bytes()
    else:
        print("Downloading " + path.name, flush=True)
        request = urllib.request.Request(url, headers={"User-Agent": "Nebular-437-debug/1"})
        with urllib.request.urlopen(request, timeout=60) as response:
            data = response.read(2 * 1024 * 1024 + 1)
        require(len(data) <= 2 * 1024 * 1024, "Unexpectedly large dependency")
        require(sha(data) == digest, "Download hash mismatch: " + path.name)
        durable(path, data)
    require(sha(data) == digest, "Cached dependency hash mismatch: " + path.name)
    return data


def load_tools(cache):
    cache.mkdir(parents=True, exist_ok=True)
    base = "https://raw.githubusercontent.com/gerard780/hanshow-rp2040-programmer/" + PROGRAMMER_COMMIT + "/"
    for relative, digest in DEPENDENCIES.items():
        checked_download(base + relative, cache / Path(relative).name, digest)
    sys.path.insert(0, str(cache.resolve()))
    import benchmark_readback as bench
    from write_validation import MeasuredFlash, ConservativeFlash
    import flash_backend as fb

    factory_start = MODELS["437"]["factory_start"]
    fb.APPLICATION_LIMIT = factory_start
    orig_spi = fb.Flash.spi

    def safe_spi(self, command, count=0):
        cmd = bytes(command)
        if cmd:
            if cmd[0] in (0x60, 0xC7):
                raise PermissionError("Chip erase is forbidden on 437Q-N!")
            if cmd[0] in (0x02, 0x20, 0x52, 0xD8) and len(cmd) >= 4:
                addr = int.from_bytes(cmd[1:4], "big")
                end = addr + max(0, len(cmd) - 4) if cmd[0] == 0x02 else addr + 1
                if addr >= factory_start or end > factory_start:
                    raise PermissionError(f"REFUSED write/erase at 0x{addr:06X} (>= 0x{factory_start:06X})!")
        return orig_spi(self, cmd, count)

    fb.Flash.spi = safe_spi

    spec = importlib.util.spec_from_file_location("nebular_sws_reader", cache / "TLSR825xComFlasher.py")
    reader = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reader)
    return bench, MeasuredFlash, ConservativeFlash, reader


def get_firmware(version, supplied, cache, model="437", custom=None, allow_non_zbee=False):
    require(model in MODELS, "Unknown model")
    if custom:
        data = Path(custom).read_bytes()
        require(
            len(data) >= 0x28 and data[8:12] == b"KNLT" and struct.unpack_from("<I", data, 24)[0] == len(data),
            "Custom firmware: invalid TLNK header or length field",
        )
        require(len(data) <= MODELS[model]["app_limit"], "Custom firmware is too large for the application area (> 184 KiB)")
        if not allow_non_zbee:
            require(
                b"ZBee437" in data,
                "Binary does not contain 'ZBee437' (wrong BOARD_ZBEE437 build?). Use --allow-non-zbee to override.",
            )
        return data
    require(version in FIRMWARE, "Unsupported build")
    size, digest = FIRMWARE[version]
    name = "EXPERIMENTAL_ATC_Nebular_" + model + "Q_N_v" + version + ".bin"
    if supplied:
        data = supplied.read_bytes()
    else:
        cache.mkdir(parents=True, exist_ok=True)
        url = "https://raw.githubusercontent.com/gerard780/nebular-pro-qn-atc-oepl/" + FIRMWARE_COMMIT + "/firmware/" + name
        data = checked_download(url, cache / name, digest)
    require(len(data) == size and sha(data) == digest, "Firmware differs from the pinned v" + version + " build")
    return data


def plan(before, firmware, model="437", wipe_nv=True):
    profile = MODELS[model]
    require(len(before) == profile["flash_size"], "Incomplete full backup for model " + model)
    offset = profile["product_offset"]
    rec = before[offset:offset + 92]
    is_437 = (rec in (profile["product"], REV2_RECORD)) or (
        rec[0x12:0x18] == bytes.fromhex("b000e001b501") and rec[0x2F] == 0x2B
    )
    require(is_437, "Factory record does not match 437Q-N; no writes")
    padded = firmware + b"\xff" * (-len(firmware) % SECTOR)
    require(SECTOR <= len(padded) <= profile["app_limit"], "Application crosses " + hex(profile["app_limit"]))

    buf = bytearray(before)
    buf[:len(padded)] = padded
    if wipe_nv:
        for start, end in WIPE_RANGES:
            require(end <= profile["factory_start"], "Wipe range crosses factory_start")
            buf[start:end] = b"\xff" * (end - start)
    expected = bytes(buf)
    require(
        expected[profile["factory_start"]:] == before[profile["factory_start"]:],
        "Factory area (>= 0x78000) would be modified!",
    )

    sectors = list(range(SECTOR, profile["factory_start"], SECTOR)) + [0]
    order = [off for off in sectors if before[off:off + SECTOR] != expected[off:off + SECTOR]]
    return padded, expected, order


def role(port):
    text = " ".join(str(getattr(port, field, "") or "") for field in ("interface", "hwid", "device", "description"))
    if re.search(r"SWS|MI_00|if00|:1\.0(?:\b|$)", text, re.I):
        return "sws"
    if re.search(r"Tag UART|MI_02|if02|:1\.2(?:\b|$)", text, re.I):
        return "uart"
    return "unknown"


def port_rows(ports):
    return [
        dict(
            device=p.device,
            serial=p.serial_number,
            vid=p.vid,
            pid=p.pid,
            description=p.description,
            interface=p.interface,
            hwid=p.hwid,
            role=role(p),
        )
        for p in ports
    ]


def select_ports(ports, args):
    candidates = [
        p
        for p in ports
        if (p.vid, p.pid) == (0xCAFE, 0x4012) and (not args.bridge_serial or p.serial_number == args.bridge_serial)
    ]
    serials = {p.serial_number for p in candidates}
    require(
        len(serials) == 1 and None not in serials,
        "Expected one Hanshow Zero; use --bridge-serial if several are connected",
    )
    board = next(iter(serials))
    selected = []
    for desired, explicit in (("sws", args.flash_port), ("uart", args.uart_port)):
        matches = (
            [p for p in candidates if p.device == explicit]
            if explicit
            else [p for p in candidates if role(p) == desired]
        )
        require(len(matches) == 1, "Cannot identify " + desired + " port. Run --list-ports, then specify --flash-port and --uart-port")
        require(role(matches[0]) in (desired, "unknown"), "Selected port has the wrong interface role")
        selected.append(matches[0].device)
    require(selected[0] != selected[1], "SWS and UART must be separate ports")
    return board, selected[0], selected[1]


def usb_status(device):
    raw = bytes(device.ctrl_transfer(0xC0, 1, 0, 0, 40, timeout=2000))
    require(len(raw) == 40, "Incomplete programmer status")
    magic, version, flags, sws_baud, uart_baud, rx, tx, faults, uart_rx, uart_drops = struct.unpack("<10I", raw)
    require(magic == 0x31505348, "Unexpected programmer USB protocol")
    return dict(
        version=f"{version >> 16}.{version & 65535}",
        reset_enabled=bool(flags & 1),
        reset_asserted=bool(flags & 2),
        sws_open=bool(flags & 4),
        uart_open=bool(flags & 8),
        sws_baud=sws_baud,
        uart_baud=uart_baud,
        sws_rx=rx,
        sws_tx=tx,
        sws_faults=faults,
        uart_rx=uart_rx,
        uart_drops=uart_drops,
    )


class Uart:
    def __init__(self, serial_module, port, baud, output, log):
        self.serial_module, self.port, self.baud, self.output, self.log = serial_module, port, baud, output, log
        self.stop = threading.Event()
        self.ready = threading.Event()
        self.error = None
        self.thread = threading.Thread(target=self.run, daemon=True)

    def start(self):
        self.thread.start()
        require(self.ready.wait(10), "UART did not open")
        self.check()

    def check(self):
        if self.error:
            raise RuntimeError("UART capture failed: " + self.error)

    def close(self):
        self.stop.set()
        self.thread.join(5)

    def run(self):
        try:
            port = self.serial_module.Serial(port=None, baudrate=self.baud, timeout=0.1)
            port.dtr, port.rts = True, False
            port.port = self.port
            with port, (self.output / "uart.bin").open("xb") as raw, \
                    (self.output / "uart.txt").open("x", encoding="utf-8") as text, \
                    (self.output / "uart-timed.jsonl").open("x", encoding="utf-8") as timed:
                decoder = codecs.getincrementaldecoder("utf-8")("replace")
                started = time.monotonic()
                offset = 0
                self.log("uart_opened", port=self.port, baud=self.baud, receive_only=True)
                self.ready.set()
                while not self.stop.is_set():
                    data = port.read(4096)
                    if not data:
                        continue
                    decoded = decoder.decode(data)
                    raw.write(data)
                    text.write(decoded)
                    timed.write(
                        json.dumps(
                            dict(
                                utc=utc(),
                                elapsed=time.monotonic() - started,
                                offset=offset,
                                count=len(data),
                                raw_hex=data.hex(),
                                text=decoded,
                            )
                        )
                        + "\n"
                    )
                    raw.flush()
                    text.flush()
                    timed.flush()
                    if decoded:
                        self.log("uart_received", offset=offset, count=len(data), text=decoded)
                    offset += len(data)
                text.write(decoder.decode(b"", final=True))
                self.log("uart_finished", bytes=offset)
        except BaseException as error:
            self.error = f"{type(error).__name__}: {error}"
            self.ready.set()
            self.log("uart_failed", error=self.error)


def snapshot(flash, output, name, log, model="437"):
    flash_size = MODELS[model]["flash_size"]
    data = bytearray()
    with (output / name).open("xb") as stream:
        for offset in range(0, flash_size, SECTOR):
            sector = flash.read_sector(offset)
            require(len(sector) == SECTOR, "Short flash read")
            stream.write(sector)
            data.extend(sector)
            if (offset // SECTOR) % 16 == 15:
                stream.flush()
                log("read_progress", file=name, bytes=len(data), total=flash_size)
        stream.flush()
        os.fsync(stream.fileno())
    log("snapshot_saved", file=name, sha256=sha(data), md5=hashlib.md5(data).hexdigest())
    return bytes(data)


def capture_failed_sector(flash, offset, expected, output, log, model="437"):
    require(0 <= offset < MODELS[model]["factory_start"] and offset % SECTOR == 0, "Diagnostic read outside writable area")
    wanted = expected[offset:offset + SECTOR]
    reads = []
    for attempt in (1, 2):
        actual = flash.read_sector(offset)
        require(len(actual) == SECTOR, "Short failed-sector capture")
        name = f"failed-sector-{offset:05x}-read{attempt}.bin"
        durable(output / name, actual)
        mismatches = [(index, a, b) for index, (a, b) in enumerate(zip(wanted, actual)) if a != b]
        reads.append(dict(file=name, sha256=sha(actual), mismatch_bytes=len(mismatches)))
    result = dict(
        offset=hex(offset),
        expected_sha256=sha(wanted),
        reads=reads,
        two_reads_equal=reads[0]["sha256"] == reads[1]["sha256"],
    )
    json_file(output / "failed-sector.json", result)
    log("failed_sector_captured", **result)


def install(flash, before, expected, order, output, log, halted, *, conservative=False, model="437"):
    touched = []
    verified = True
    try:
        if order:
            verified = False
            flash.unlock()
            for offset in order:
                halted()
                flash.begin_measurement()
                touched.append(offset)
                writer = flash.rewrite_sector if conservative else flash.write_sector
                writer(offset, expected[offset:offset + SECTOR], expected_before=before[offset:offset + SECTOR])
                log("sector_verified", offset=hex(offset), completed=len(touched), total=len(order))
        after = snapshot(flash, output, "after.bin", log, model)
        require(after == expected, "Whole-flash readback differs from expected bytes")
        verified = True
        log(
            "whole_flash_verified",
            sha256=sha(after),
            factory_and_upper_flash_equal=after[MODELS[model]["factory_start"]:] == before[MODELS[model]["factory_start"]:],
        )
        return dict(ok=True, image_verified=True, touched=touched)
    except BaseException as error:
        log("install_failed", error=f"{type(error).__name__}: {error}")
        if touched:
            try:
                capture_failed_sector(flash, touched[-1], expected, output, log, model)
            except BaseException as capture_error:
                log("failed_sector_capture_failed", error=f"{type(capture_error).__name__}: {capture_error}")
        try:
            flash.prepare_recovery()
            recovery = flash.recovery()
            for offset in sorted(set(touched) - {0}) + ([0] if 0 in touched else []):
                halted()
                recovery.begin_measurement()
                recovery.rewrite_sector(offset, before[offset:offset + SECTOR], recovery.read_sector(offset))
                log("rollback_sector_verified", offset=hex(offset))
            restored = snapshot(recovery, output, "recovered.bin", log, model)
            require(restored == before, "Flash rollback mismatch")
            verified = True
            log("rollback_verified", sha256=sha(restored))
        except BaseException as recovery_error:
            verified = False
            log("rollback_failed", error=f"{type(recovery_error).__name__}: {recovery_error}")
        return dict(ok=False, image_verified=verified, touched=touched, error=f"{type(error).__name__}: {error}")


def flash_437_class(base):
    class Flash437(base):
        def unlock(self):
            if not self.allow_writes:
                raise PermissionError("Flash writes are disabled")
            if self.protection is not None:
                raise RuntimeError("Session already saved a protection value")
            value = self.status()
            if value not in (0x2C, 0x382C, 0x00, 0x3800):
                print(f"WARNING: clearing unexpected flash protection layout {hex(value)}", flush=True)
            if value & 0x40FC:
                for cmd in ([0x01, 0x00, 0x00], [0x01, 0x00], [0x31, 0x00]):
                    self.spi([0x06])
                    self.spi(cmd)
                    for _ in range(50):
                        if not (self.spi([0x05], 1)[0] & 1):
                            break
                        time.sleep(0.005)
                    if not (self.status() & 0x40FC):
                        break
            unlocked = self.status()
            if unlocked & 0x40FC:
                raise RuntimeError(
                    f"Failed to clear flash protection: {hex(unlocked)} "
                    f"(sr1={hex(unlocked & 0xFF)}, sr2={hex(unlocked >> 8)})"
                )
            self.protection = (unlocked & 0x3800) | 0x2C
            self.unlocked = True
    return Flash437


def run_flash(args, output, device, tools, firmware, log, uart):
    import serial
    bench, MeasuredFlash, ConservativeFlash, reader = tools
    model = getattr(args, "model", "437")
    profile = MODELS[model]
    MeasuredFlash = flash_437_class(MeasuredFlash)
    ConservativeFlash = flash_437_class(ConservativeFlash)
    bench.select_825x_width(device)
    result = dict(ok=False, cpu_reset_verified=False, image_verified=False, protection_verified=True)
    connection = serial.Serial(port=None, baudrate=args.baud, timeout=0.1, write_timeout=3)
    connection.dtr, connection.rts = False, False
    connection.port = args.flash_port
    with connection as port:
        FlashClass = ConservativeFlash if args.write_mode == "conservative" else MeasuredFlash
        flash = FlashClass(reader, port, device, allow_writes=args.apply)

        def halted():
            require(bench.block_read(reader, port, device, 0x602, 1) == b"\x05", "CPU halt does not verify")

        def slow_transport():
            device.ctrl_transfer(0x40, 0x12, 0, 0, b"", timeout=2000)
            time.sleep(0.06)
            port.reset_input_buffer()
            require(reader.rd_wr_usbcom_blk(port, reader.sws_code_end()), "Speed-change stop echo failed")
            port.baudrate = 921600
            require(reader.set_sws_speed(port, 24000000), "Slow speed calibration failed")
            halted()

        def prepare_recovery():
            slow_transport()
            require(flash.spi([0x4B, 0, 0, 0, 0], 16).hex() == result["flash_uid"], "Recovery target changed")

        def recovery():
            backend = ConservativeFlash(reader, port, device, allow_writes=True)
            backend.unlocked = True
            return backend

        flash.prepare_recovery, flash.recovery = prepare_recovery, recovery
        try:
            reader.activate(port, 3000)
            require(reader.set_sws_auto_speed(port) and reader.set_sws_speed(port, 24000000), "SWS calibration failed")
            halted()
            require(reader.sws_read_data(port, 0x7D, 3) == [2, 0x62, 0x55], "Unsupported MCU")
            _j = flash.spi([0x9F], 3)
            require(_j.hex() in profile["jedecs"], "Flash does not match --model " + model + ": read " + _j.hex())
            uid = flash.spi([0x4B, 0, 0, 0, 0], 16)
            require(uid not in (bytes(16), b"\xff" * 16) and uid == flash.spi([0x4B, 0, 0, 0, 0], 16), "Flash UID does not repeat")

            sr1 = flash.spi([0x05], 1)[0]
            if sr1 & 0x02 and not sr1 & 0x01:
                flash.spi([0x04])
                log("stale_write_enable_cleared", status_before=hex(sr1), status_after=hex(flash.spi([0x05], 1)[0]))

            protection = flash.status()
            sr1_now = flash.spi([0x05], 1)[0]
            sr2_now = flash.spi([0x35], 1)[0]
            if protection not in (0x2C, 0x382C, 0x00, 0x3800):
                log("unexpected_flash_protection", status=hex(protection), sr1=hex(sr1_now), sr2=hex(sr2_now))

            result.update(
                model=model,
                flash_bytes=profile["flash_size"],
                chip_id="026255",
                jedec=_j.hex(),
                flash_uid=uid.hex(),
                protection_original=hex(protection),
            )
            log("device_verified", **result)
            before = snapshot(flash, output, "before-1.bin", log, model)
            second = snapshot(flash, output, "before-2.bin", log, model)
            require(before == second, "The two full backups differ; writes refused")
            result["image_verified"] = True
            wipe_nv = not args.no_wipe_nv
            padded, expected, order = plan(before, firmware, model, wipe_nv=wipe_nv)
            durable(output / "recovery-application.bin", before[:len(padded)])
            durable(output / "application-padded.bin", padded)
            result.update(
                backup_sha256=sha(before),
                firmware_sha256=sha(firmware),
                firmware_bytes=len(firmware),
                write_bytes=len(padded),
                preserve_start=hex(len(padded)),
                wipe_nv=wipe_nv,
                factory_tail_sha256=sha(before[profile["factory_start"]:]),
                planned_sectors=[hex(x) for x in order],
            )
            json_file(output / "identity.json", result)
            log("plan_verified", sectors=len(order), apply=args.apply, wipe_nv=wipe_nv, preserve_start=hex(len(padded)))
            if args.apply:
                uart.check()
                require(flash.spi([0x4B, 0, 0, 0, 0], 16) == uid, "Identity changed before unlock")
                if args.write_mode == "conservative":
                    slow_transport()
                result.update(
                    write_mode=args.write_mode,
                    write_baud=port.baudrate,
                    program_chunk_bytes=64 if args.write_mode == "conservative" else 256,
                )
                log(
                    "write_transport_selected",
                    mode=result["write_mode"],
                    baud=result["write_baud"],
                    program_chunk_bytes=result["program_chunk_bytes"],
                )
                result["image_verified"] = False
                result.update(
                    install(
                        flash,
                        before,
                        expected,
                        order,
                        output,
                        log,
                        halted,
                        conservative=args.write_mode == "conservative",
                        model=model,
                    )
                )
            else:
                result["ok"] = True
                log("backup_only_no_flash_writes")
        except BaseException as error:
            result.update(ok=False, error=f"{type(error).__name__}: {error}")
            log("flash_session_failed", error=result["error"])
        finally:
            if flash.protection is not None:
                result["protection_verified"] = False
                try:
                    flash.restore_protection()
                    require(flash.status() == flash.protection, "Restored protection did not repeat")
                    result.update(protection_verified=True, protection_final=hex(flash.status()))
                    log("protection_restored", status=result["protection_final"])
                except BaseException as error:
                    result.update(ok=False, cleanup_error=str(error))
                    log("protection_restore_failed", error=str(error))
            try:
                device.ctrl_transfer(0x40, 0x12, 0, 0, b"", timeout=2000)
                time.sleep(0.06)
                port.reset_input_buffer()
                require(reader.rd_wr_usbcom_blk(port, reader.sws_code_end()), "Stop echo failed")
                flash.checked(0x0D, [1])
                flash.checked(0xB3, [0])
                if result["image_verified"] and result["protection_verified"]:
                    uart.check()
                    log("cpu_reset_requested_uart_running")
                    flash.checked(0x6F, [0x20])
                    port.flush()
                    result["cpu_reset_verified"] = True
                    log("cpu_reset_verified")
                else:
                    log("cpu_kept_halted_for_recovery")
            except BaseException as error:
                result.update(ok=False, cleanup_error=str(error))
                log("cleanup_failed", error=str(error))
    return result


def share_bundle(output):
    names = ["report.json", "events.jsonl", "uart.bin", "uart.txt", "uart-timed.jsonl", "failed-sector.json"]
    path = output / "debug-share.zip"
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in names:
            if (output / name).exists():
                archive.write(output / name, name)
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Install the selected application; otherwise back up only")
    parser.add_argument("--monitor-only", action="store_true", help="Capture UART without SWire/reset/flash operations")
    parser.add_argument("--list-ports", action="store_true")
    parser.add_argument("--model", choices=tuple(MODELS), default="437")
    parser.add_argument("--version", choices=("3", "4", "5"), default="5")
    parser.add_argument("--firmware", type=Path)
    parser.add_argument("--custom-firmware", type=Path)
    parser.add_argument("--no-wipe-nv", action="store_true", help="Do not clear 0x34000..0x41FFF and 0x6E000..0x77FFF")
    parser.add_argument("--allow-non-zbee", action="store_true", help="Allow flashing custom binaries without 'ZBee437' signature")
    parser.add_argument("--flash-port")
    parser.add_argument("--uart-port")
    parser.add_argument("--bridge-serial")
    parser.add_argument("--baud", type=int, choices=(921600, 1500000, 2000000), default=2000000)
    parser.add_argument("--write-mode", choices=("conservative", "fast"), default="conservative")
    parser.add_argument("--uart-baud", type=int, default=115200)
    parser.add_argument("--seconds", type=int, default=60)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--cache", type=Path, default=Path("nebular-debug-cache"))
    parser.add_argument("--no-questions", action="store_true")
    args = parser.parse_args()

    try:
        import serial
        from serial.tools import list_ports
    except ImportError:
        raise SystemExit("Install dependencies: python -m pip install pyserial pyusb libusb-package")
    ports = list(list_ports.comports())
    if args.list_ports:
        print(json.dumps(port_rows(ports), indent=2))
        return 0
    output = args.output or Path("nebular-debug-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    output.mkdir(parents=True, exist_ok=False)
    lock = threading.Lock()

    def log(event, **details):
        row = dict(utc=utc(), event=event, **details)
        with lock:
            with (output / "events.jsonl").open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(row) + "\n")
                stream.flush()
                os.fsync(stream.fileno())
            print(json.dumps(row), flush=True)

    result = dict(
        script_version=6,
        started_utc=utc(),
        os=platform.platform(),
        python=sys.version,
        apply=args.apply,
        monitor_only=args.monitor_only,
        model=args.model,
        ok=False,
    )
    uart, device = None, None
    exit_code = 1
    try:
        if args.monitor_only:
            require(args.uart_port, "--monitor-only needs --uart-port")
        else:
            board, args.flash_port, args.uart_port = select_ports(ports, args)
            result.update(bridge_serial=board, flash_port=args.flash_port, uart_port=args.uart_port)
            import usb.core
            import usb.backend.libusb1
            try:
                import libusb_package
                backend = usb.backend.libusb1.get_backend(find_library=libusb_package.find_library)
            except ImportError:
                backend = usb.backend.libusb1.get_backend()
            require(backend is not None, "No libusb backend")
            devices = [
                d
                for d in usb.core.find(find_all=True, idVendor=0xCAFE, idProduct=0x4012, backend=backend)
                if d.serial_number == board
            ]
            require(len(devices) == 1, "USB device does not match selected serial ports")
            device = devices[0]
            result["bridge_before"] = usb_status(device)
            tools = load_tools(args.cache)
            firmware = get_firmware(
                args.version,
                args.firmware,
                args.cache,
                args.model,
                args.custom_firmware,
                allow_non_zbee=args.allow_non_zbee,
            )
        uart = Uart(serial, args.uart_port, args.uart_baud, output, log)
        uart.start()
        if not args.monitor_only:
            result["flash"] = run_flash(args, output, device, tools, firmware, log, uart)
            require(result["flash"]["ok"] and result["flash"]["cpu_reset_verified"], "Flash session failed; see report")
        log("monitor_started", seconds=args.seconds)
        deadline = time.monotonic() + args.seconds
        while time.monotonic() < deadline:
            uart.check()
            time.sleep(min(0.25, max(0, deadline - time.monotonic())))
        result["ok"] = True
        exit_code = 0
    except BaseException as error:
        result["error"] = f"{type(error).__name__}: {error}"
        result["traceback"] = traceback.format_exc()
        log("run_failed", error=result["error"])
    finally:
        if uart:
            uart.close()
        if device:
            try:
                result["bridge_after"] = usb_status(device)
            except BaseException as error:
                result.update(ok=False, bridge_status_error=str(error))
                exit_code = 1
        result["finished_utc"] = utc()
        json_file(output / "report.json", result)
        bundle = share_bundle(output)
        print("Send back: " + str(bundle.resolve()), flush=True)
        print("Keep the full backup directory: " + str(output.resolve()), flush=True)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())