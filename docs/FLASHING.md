# Flashing, Backup, and Recovery Guide (ZBee437 / Hanshow 437Q-N)

## Web Flasher vs. Python CLI

Wired flashing (sector erase and page programming) is supported exclusively through `tools/nebular_debug_437.py`. As documented in `RELIABILITY.md` in [https://github.com/steanlab/ZBEE437](https://github.com/steanlab/ZBEE437), browser-based WebSerial timing is sensitive to USB-CDC latency and host scheduling jitter. On 437Q-N hardware, the WebSerial tool (`steanlab.github.io/ZBEE437/`) works reliably only for reading and downloading a full `512 KiB` flash backup. Attempting wired writes from the browser is unsupported.

After initial wired installation via `tools/nebular_debug_437.py`, subsequent firmware updates deploy wirelessly over Zigbee OTA (`.zigbee`, `IMAGE_TYPE = 0x8437`, `MANUFACTURER_CODE = 0x1141`).

## Hardware and Software Prerequisites

The programmer requires an RP2040-Zero or Raspberry Pi Pico running **bridge firmware v1.6** (adapted from `gerard780/hanshow-rp2040-programmer` with `681013` JEDEC support, linked from [https://github.com/steanlab/ZBEE437](https://github.com/steanlab/ZBEE437)). On the host machine (Linux, macOS, or Windows with Python 3.10+), install the required USB and serial libraries.

```bash
python3 -m pip install pyserial pyusb libusb-package
```

On first execution, `tools/nebular_debug_437.py` downloads and SHA-256 verifies four helper modules from `gerard780/hanshow-rp2040-programmer` (commit `6a044d631763308db7dfca55a9e2ec87ba63513b`) into `nebular-debug-cache/`: `benchmark_readback.py`, `flash_backend.py`, `write_validation.py`, and `TLSR825xComFlasher.py`.

The RP2040 bridge exposes two USB CDC interfaces (`if00` for SWS and `if02` for Tag UART). `tools/nebular_debug_437.py` requires both CDC ports to enumerate even when the tag `TX`/`RX` pads are not wired, and sends USB control transfers directly via `pyusb`. On Linux, run with `sudo` or add a `udev` rule (`ATTRS{idVendor}=="cafe", ATTRS{idProduct}=="4012", MODE="0666"`) so non-root users can open the bridge without `Access denied` errors.

If you are re-flashing an existing `ZBee437` installation over wire and want to keep Zigbee network pairing and saved display state intact, append `--no-wipe-nv` to the command instead of wiping `0x34000..0x41FFF` and `0x6E000..0x77FFF`.

## Mandatory Safety Rules and Wiring

Disconnect or desolder the `CF332544` pouch battery before attaching any programmer leads. The `CF332544` is a primary `3.0 V` Li-CFx cell that cannot be charged and must never see external `3.3 V` back-feeding. Power the tag exclusively from the RP2040 `3V3` pin (never `5 V`). Connect only to the MCU-side debug pads (`NRST`, `SWS`, `VCC`, `GND`) and never touch the FPC-side high-voltage charge-pump test pads (`VGH`, `VGL`, `VSH1`, `VSH2`, `VSL`, `VCOM`).

| RP2040-Zero Pin | Wiring | 437Q-N Tag Pad (MCU Side) |
|---|---|---|
| `GP0` | Through `1 kOhm` resistor | `SWS` |
| `GP1` | Direct wire | `SWS` (tag side of resistor) |
| `GP2` | Direct wire | `NRST` |
| `3V3` | Direct wire (never `5 V`) | `VCC` (battery disconnected) |
| `GND` | Direct wire | `GND` |

## What `tools/nebular_debug_437.py` Enforces

1. **Identity and Dual Backup Verification:** Reads chip ID (`02 62 55`), JEDEC flash ID (`eb6013` or `681013`), and 16-byte flash UID. Captures two independent `512 KiB` snapshots (`before-1.bin` and `before-2.bin`) and aborts if they differ by a single byte.
2. **437Q-N Factory Record Verification:** Checks `0x7E000` (`92` bytes) for `0x12..0x17 == b000e001b501` (`176 x 480`) and model code `0x2B` at `+0x2F` (supports both Revision A and Revision B records).
3. **Hard Upper-Flash Guard (`>= 0x78000`):** Patches `flash_backend.Flash.spi` in memory to raise `PermissionError` on full chip erase (`0x60`, `0xC7`) and on any write or erase command (`0x02`, `0x20`, `0x52`, `0xD8`) targeting `>= 0x78000`. The factory waveform (`0x78000..0x7AFFF`), factory table, serial strings, and Hanshow MAC/calibration (`0x7F000`) remain read-only.
4. **Application Size Ceiling (`0x2E000`):** Validates the Telink `KNLT` header and length field (`offset 24`), ensures the binary contains `ZBee437` unless `--allow-non-zbee` is passed, and rejects images exceeding `188,416` bytes (`0x2E000`).
5. **Safe NV and Stale-Slot Cleanup:** Automatically erases `0x34000..0x41FFF` (`NV_1` and the start of OTA B) and `0x6E000..0x77FFF` (`CFG_PRE_INSTALL_CODE`, `CFG_FACTORY_RST_CNT`, `NV_2`, `MAC`, `F_Cfg`) unless `--no-wipe-nv` is specified. Leaving stock or BLE/OEPL bytes in those regions causes `nv_init()` and `factoryRst` errors on cold boot.
6. **Status Register Unlock and `0x78FC` Recovery:** Clears standard (`0x002C`, `0x382C`) or accidental full-chip (`0x78FC`, `SR1=0xFC`, `SR2=0x78`) software protection via direct SPI WRSR sequences (`[0x01, 0x00, 0x00]`, `[0x01, 0x00]`, `[0x31, 0x00]`), then restores clean `0x002C` or `0x382C` after verification.
7. **Whole-Flash Readback and Rollback:** Verifies every written sector in conservative mode (`64`-byte chunks at `921600` baud), reads back the full `512 KiB` into `after.bin`, asserts `after[0x78000:] == before[0x78000:]`, and rolls back touched sectors from `before-1.bin` on any failure before resetting the CPU via `0x6F = 0x20`.

## Step-by-Step Usage

### Step 1: Read-Only Factory Backup

Always capture and archive a factory backup before your first flash. Note that TLSR8258 firmware enters deep sleep quickly between events, so SWire activation is most reliable immediately after toggling `3V3` power to the tag.

```bash
python3 tools/nebular_debug_437.py --list-ports
python3 tools/nebular_debug_437.py --custom-firmware ZBee437.bin --seconds 5
```

Keep the resulting `nebular-debug-<timestamp>/before-1.bin` in permanent storage. You can verify the waveform CRC-16 (`0x78000..0x7AFFF`) offline with Python.

```bash
python3 - <<'EOF'
import struct
from pathlib import Path
wf = Path("before-1.bin").read_bytes()[0x78000:0x7B000]
stored = struct.unpack_from("<H", wf, 0)[0]
crc = 0x1D0F
for b in wf[2:]:
    crc ^= b << 8
    for _ in range(8):
        crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else (crc << 1) & 0xFFFF
print(f"stored=0x{stored:04X} calc=0x{crc:04X} ok={stored == crc}")
EOF
```

### Step 2: Flashing `ZBee437.bin`

```bash
python3 tools/nebular_debug_437.py --apply --custom-firmware ZBee437.bin --seconds 15
```

If the tool stalls at `Activate (3000 ms)...`, briefly disconnect and reconnect `3V3` on the tag and re-run the command. A successful session logs `whole_flash_verified`, `protection_restored` (`0x2c` or `0x382c`), and `cpu_reset_verified`.

The RP2040 bridge exposes two USB CDC interfaces (`if00` for SWS and `if02` for Tag UART). `tools/nebular_debug_437.py` requires both CDC ports to enumerate even when the tag `TX`/`RX` pads are not wired, and sends USB control transfers directly via `pyusb`. On Linux, run with `sudo` or add a `udev` rule (`ATTRS{idVendor}=="cafe", ATTRS{idProduct}=="4012", MODE="0666"`) so non-root users can open the bridge without `Access denied` errors.

If you are re-flashing an existing `ZBee437` installation over wire and want to keep Zigbee network pairing and saved display state intact, append `--no-wipe-nv` to the command instead of wiping `0x34000..0x41FFF` and `0x6E000..0x77FFF`.

### Step 3: Standalone Verification

Disconnect `SWS` and `NRST` from the tag after the script finishes. Because `PA7` is shared between `SWS` and the blue LED, leaving the programmer attached interferes with `PA7` and can trigger spurious blue flashes during reset. Power the tag with a fresh `3.0 V` battery or bench `3.3 V` supply. Within 1 second the green LED (`PD3`) pulses twice, and within ~28 seconds the two-pass refresh renders the `ZBee437 / Waiting...` boot splash showing the build version and `ID 8437`.

## Runtime SWire Diagnostics (`tools/probe_437.py`)

If a newly built binary fails to boot or blink LEDs, `tools/probe_437.py` performs a non-destructive read-only runtime check over SWire. It halts the chip, records `chip_id`, `flash_status`, and `0x840000` SRAM, issues a soft reset (`0x6F = 0x20`), and polls registers without pulsing `NRST` at `t+0.2s`, `0.5s`, `1.5s`, and `3.0s`.

```bash
python3 tools/probe_437.py
```

Key register fields in `probe_437.py` output:
`0x0602` reports CPU stall/wait state (`05` when SWire-halted). `cpu600` bytes `+8..+11` (`0x0608`) show the little-endian CPU program counter (can be mapped directly in `ZigbeeTLc/build/ZBee437.lst` or via `tc32-elf-addr2line`). `gpio` (`0x0580..0x059F`) shows port `PA..PD` configuration (`in`, `ie`, `oen`, `out`) to confirm whether `gpio_init()` completed. `NO SWIRE` responses after reset indicate the MCU entered deep sleep normally (expected once boot splash and LED pulse finish).

## Restoring Stock or Prior Firmware

To restore the application area (`<= 184 KiB`) from a saved `before-1.bin` backup without wiping existing NV or checking for the `ZBee437` string:

```bash
python3 - <<'EOF'
from pathlib import Path
Path("factory_app.bin").write_bytes(Path("before-1.bin").read_bytes()[:0x2E000])
EOF
python3 tools/nebular_debug_437.py --apply --custom-firmware factory_app.bin --allow-non-zbee --no-wipe-nv --seconds 10
```