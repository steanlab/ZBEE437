# ZBee437 web flasher

Browser-based flashing/backup tool for the Hanshow Nebular Pro 437Q-N
(4.37" BWRY e-paper tag, Telink TLSR8258), over an RP2040-based USB-to-SWire
("SWS") bridge (adapted from
[gerard780/hanshow-rp2040-programmer](https://github.com/gerard780/hanshow-rp2040-programmer),
MIT-licensed, with added `681013` JEDEC ID support).

Firmware source (not published here): private repo `ZBEE437-src`. This repo
holds only the flasher (`docs/flasher.html` + `docs/flasher-sws.js` +
`docs/flasher-437.js`), meant to be opened directly from GitHub Pages or
served locally.

## Requirements

- A browser with the Web Serial API (Chrome or Edge; Firefox/Safari are not
  supported).
- An RP2040 USB-to-SWire bridge running **bridge firmware v1.6**
  (`installZBee437()`/`restoreFromBackup()` both refuse to run against any
  other version).
- One of 460800 / 921600 / 1500000 baud (flashing refuses any other rate).

## Before you connect

**Power-cycle the tag right as you start the connection attempt** (pull and
reinsert the battery, or toggle its power). The TLSR8258's SWire debug port
is only reliably reachable for a short window right after a hardware
reset/power-up; once the tag's own firmware settles back into deep sleep
between NFC/Zigbee events, the port stops responding and the browser will
sit on "Stopping CPU and calibrating SWS..." followed by a serial timeout.
This reproduces on stock (factory) firmware just as much as on ZBee437 --
it is a property of the chip's sleep behaviour, not a bug in either
firmware. The connect step itself now retries automatically (up to 5
reset-pulse + calibration attempts, logged as "Reset pulse N/5" /
"Connect retry N/5"), as do `readFlash()` and the backup verification
pass once a session is open -- but if all 5 connect attempts are
exhausted, power-cycle the tag again and press Connect once more rather
than waiting on it.

## What the flasher actually does

- Always reads the full 512 KiB flash **twice** and compares them before
  touching anything, and confirms the tag identifies as a genuine 437Q-N
  (factory geometry record + model byte) before allowing a write.
- Unlocks the SPI flash's protect bits (SR1/SR2) only for the duration of
  the write, and restores them afterwards -- on both success and failure.
- Never touches the factory-protected region (serials, RF calibration,
  display waveform table at `0x78000-0x7FFFF`) during a normal install; a
  separate, explicit "restore waveform" path exists for recovering from a
  bad waveform CRC using a known-good donor backup.
- Writes only the sectors that actually differ from the current image,
  verifies the full image afterwards, and automatically restores any
  sector it touched if something fails partway through.
- Refuses to write a binary that doesn't look like a Telink firmware image
  for this board (header + CRC check), and requires an explicit override
  to flash anything that doesn't identify itself as `ZBee437`.

## Backups

Always take a backup before flashing new firmware. Keep it -- it is a full,
verified 512 KiB dump (two independent reads, compared byte-for-byte) and
is the only way back if something goes wrong.

## If a backup or flash keeps failing intermittently

See [`docs/RELIABILITY.md`](docs/RELIABILITY.md) -- it documents why the
browser-based flasher is occasionally less reliable than a native CLI tool
for this chip's single-wire debug protocol, what was fixed here, and what to
check if it's still happening.
