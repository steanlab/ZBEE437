# Why the web flasher is less reliable than a native CLI tool

This note documents an investigation (Dec 2026) into intermittent failures of
the browser-based flasher (`docs/flasher.html` + `flasher-sws.js` +
`flasher-437.js`) when reading or writing a full 512 KiB image, and why a
native Python tool performing the *same* operations over the *same*
RP2040 bridge firmware is measurably more reliable. It also records two
hardcoded assumptions in the upstream Python tooling that broke specifically
for ZBee437's larger firmware image, in case anyone else hits them.

## Symptoms observed

Across several debugging sessions against a real 437Q-N tag (stock firmware
and ZBee437 alike), the web flasher produced, in no particular order:

- `SWS calibration failed` / `Serial timeout (N/9 bytes); check RX -> SWS
  wiring` -- divisor-scan never got a reply at all.
- `Readback mismatch near 0x... after 3 attempts; backup rejected` (thrown by
  `capture()` in `flasher-sws.js`).
- `Backup read 1 & 2 did not match! Check wiring/speed.` (thrown by
  `FlashSession.fullRead()`/`inspectBackups()` in `flasher-437.js` -- a
  *separate* dual-read check from the one above, see "Three independent
  verified-read layers" below).
- `RP2040 block read failed (state N)` -- a failure specifically inside the
  bridge's bulk block-read USB protocol.
- `Serial echo mismatch at byte N: expected 0x80, got 0xfe; check
  wiring/baud` -- the single-wire SWS line's own loopback echo not matching
  what was sent.

None of these reproduced on every run; the same tag, same wiring, same
command would sometimes complete cleanly and sometimes not.

## Three independent verified-read layers

Before concluding anything was actually wrong on the wire, it's worth noting
the codebase already double- and triple-checks full-flash reads, so a
transient glitch surfaces as an explicit error rather than silent
corruption:

1. `capture(reader, options)` in `flasher-sws.js` (used by the Backup/Inspect
   buttons): reads the whole flash once, then re-reads and compares
   block-by-block with up to 3 retries per block.
2. `FlashSession.fullRead()` in `flasher-437.js` (used inside
   `installZBee437()`/`restoreFromBackup()`): reads the whole flash **twice**
   ("Backup read 1" / "Backup read 2") and compares them via
   `inspectBackups()` before any write is allowed.
3. A third `fullRead()` pass after writing ("Verifying complete flash"),
   comparing the final image against the expected one.

Both (1) and (2) ultimately read sectors through the same underlying
transport (see next section), so the same transient problem can surface as
either error message depending on which button triggered it.

## Finding 1 (retracted): the fast bulk block-read path is *not* unique to the web flasher

Early in the investigation it looked like the likely culprit was the
flasher's custom fast bulk-read path: `RP2040Reader.blockRead()` /
`USBBridge.block()` in `flasher-sws.js`, which drives the RP2040 bridge's own
USB vendor control-transfer protocol (request `0x10` to start a block
capture, `0x11` to poll status, `0x13` to fetch the payload) instead of
reading the SWS bus one byte at a time. The hypothesis was that this path
exists only in the browser tool and has no equivalent in a known-working
reference, so it was unverified and suspect.

That turned out to be wrong. The native Python tooling this project also
uses (forked from
[gerard780/hanshow-rp2040-programmer](https://github.com/gerard780/hanshow-rp2040-programmer)'s
`tools/speed/` helpers) uses the *exact same* USB vendor protocol for its own
fast reads and writes: `benchmark_readback.py`'s `block_read()` issues the
identical `0x10`/`0x11`/`0x13` control transfers with the identical
state-polling loop (`state == 2` success, `state == 3` failure, anything else
keep polling), and `flash_backend.py`'s `Flash.spi()` calls it for every
flash read during install/restore. (The simpler `vendor/TLSR825xComFlasher.py`
reference, which *does* only do slow byte-by-byte reads, is a separate, older
tool in the same upstream repo and isn't what the install path actually
uses.)

So the bulk block-read protocol itself is sound -- it's exercised
successfully by a tool that has flashed this exact tag model. The real
difference lies elsewhere.

## Finding 2: a stricter echo check than the reference needs

`SerialIO.send()` in `flasher-sws.js` verifies, byte-for-byte, that every
write to the SWS line echoes back identically (SWS is a single wire, so
whatever is transmitted should be seen again on the same line). The
Python reference's equivalent (`rd_wr_usbcom_blk`) only checks that the
*same number* of bytes came back, never their *values*:

```python
def rd_wr_usbcom_blk(serialPort, blk):
    i = wr_usbcom_blk(serialPort, blk)
    return i == len(serialPort.read(i))
```

A transient single-bit glitch on the wire that flips a byte without
changing the byte count would pass the Python check silently and fail the
JS one loudly. This makes the web flasher's check *stricter*, not buggy --
but it also means some of the extra visible failures are glitches the
reference tool was simply never built to notice, not failures unique to the
browser implementation.

## Finding 3: the actual architectural difference

The SWire protocol here is a tightly-timed single-wire bus: the chip's debug
port answers inside a narrow window after reset, and read/write framing
depends on fairly immediate round-trip timing. The meaningful difference
between the two tools is not the protocol but what sits underneath it:

- The Python tooling talks to the RP2040 bridge via `pyserial` (for the CDC
  SWS port) and `pyusb`/`libusb` (for the vendor control transfers) --
  effectively a thin layer directly over the OS's own USB driver stack, in a
  single native process.
- The web flasher talks to the same bridge via the WebSerial and WebUSB
  browser APIs. Every serial read/write and every `controlTransferIn`/`Out`
  call is mediated by the browser's own internal device-access service
  (e.g. Chrome's Device Service, a separate process reached over IPC), not a
  direct kernel call. On top of that, the flasher itself runs inside a
  single-threaded JS event loop, where garbage collection, tab scheduling,
  or other script execution can introduce additional jitter into `await`-based
  timing.

Neither of these is a bug in a particular browser or in this code; it's an
inherent property of how WebSerial/WebUSB are implemented. For a protocol
with generous timing margins it wouldn't matter. For SWire's narrower
margins, the extra and more variable latency is enough to occasionally turn
what a native process would absorb into a visible failure in the browser.

## Mitigations applied to the web flasher (this investigation)

- Bounded the SWS divisor-calibration scan (`scanDeadlineMs`/`probeTimeoutMs`
  in `Reader.activate()`) so a bad connection attempt fails within ~5s
  instead of working through all ~70 possible divisors at the base serial
  timeout each.
- Added a retry-with-resync loop to `FlashSession.spi()` in
  `flasher-437.js` (3 attempts), matching the retry logic
  `RP2040Reader.readFlash()` already had in `flasher-sws.js`. Previously, a
  single transient fault on a register write or block read during
  install/restore aborted the whole multi-minute operation outright, with no
  retry at all -- this is very likely why the Backup button (which went
  through the already-retrying path) tended to recover from glitches that
  killed a Flash/Restore run.
- Added an opt-in "slow/reliable reads" mode that bypasses the WebUSB bulk
  block-read path entirely for full-flash reads, falling back to the same
  byte-by-byte method the Python reference always uses. Trades speed
  (minutes instead of seconds for 512 KiB) for removing WebUSB from the data
  path altogether, for diagnosing or working around flaky connections.

One previously-tried fix was deliberately **reverted in reasoning** (the code
was left in place as a harmless no-op, but the justification for it no longer
holds): a periodic re-halt (`reg 0x602 = 5`) during `capture()`'s long read,
originally added on the theory that a stock tag's CPU resumes between halt
pulses and overwrites its own flash mid-dump. That was falsified: the status
LED blinks identically during the Python tool's own successful reads, so
CPU activity alone does not explain the mismatches seen on the web flasher.

## Unrelated hardware note: the LED pin is the debug pin

On this board, `LED_BLUE` is `GPIO_PA7`, which is also `GPIO_SWS` -- the same
physical pin used for the SWire debug connection (see `board_zbee437.h` and
the Telink SDK's `gpio.h`). Watching the LED while a debugger/programmer is
attached to that same pin is not a reliable way to judge connection state;
reading the tag's own UART output (where available) is a better signal than
the LED for anything happening while SWS is in use.

## A note for anyone adapting the upstream Python tooling to a larger image

The upstream Python tooling (and this project's own fork of it) hardcodes an
"application size" ceiling sized for the original, smaller ATC-class
firmware those tools were built against: `0x20000` (128 KiB), enforced in two
independent places -- the script's own `MODELS["437"]["app_limit"]`, and a
second, separately pinned-by-hash dependency,
`tools/speed/flash_backend.py`'s `APPLICATION_LIMIT`. ZBee437's image is
larger (~164 KiB padded), so both need raising -- we used `0x2E000` (184 KiB),
matching this repo's own `flasher-437.js`/`flasher-sws.js` `LIMIT` constant.
That image still sits well clear of both the old NV/OTA slot
(`0x34000`-`0x42000`) and the protected factory tail (`0x78000`+), so raising
the ceiling doesn't touch either.

If `flash_backend.py` is patched locally, note that the Python script
re-verifies that dependency's SHA-256 against a pinned value **on every
run, including from its local cache** (`checked_download()`), not just on
first download -- so the pinned hash in the script needs updating to match
the patched file, or every subsequent run fails with `Cached dependency hash
mismatch`.

## Practical takeaway

- For a quick status check or a single backup, the web flasher (optionally
  with "slow/reliable reads" enabled) is convenient and doesn't require
  installing anything.
- For the actual firmware install, a native tool over `pyserial`/`pyusb`
  currently has a real reliability advantage for this specific chip/protocol,
  for the architectural reasons above -- not because the web flasher's logic
  is wrong, but because the browser APIs it must use add latency and jitter
  that a native process doesn't have.
