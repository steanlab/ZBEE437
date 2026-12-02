# ZBee437

Zigbee 3.0 firmware distribution, flashing tools, Zigbee2MQTT converter, Home Assistant blueprints, and OTA feed for the **Hanshow Nebular Pro 437Q-N** (4.37-inch four-color BWRY e-paper ESL, Telink TLSR8258).

## Getting Started (Choose Your Case)

### Case 1: Your Tag Already Runs ZBee437 (Pairing & Wireless OTA)
If your tag was already flashed with ZBee437, you do not need an RP2040 programmer or Python.

1. **Add the Zigbee2MQTT external converter:** Copy `z2m/zbee437.js` into your Z2M `external_converters` directory and restart Zigbee2MQTT.
2. **Pair the tag:** Enable Permit Join in Z2M and power the tag (or tap your phone via NFC to wake it).
3. **Enable automatic Zigbee OTA updates:** Add the following to your Zigbee2MQTT `configuration.yaml`:
   ```yaml
   ota:
     zigbee_ota_override_index_location: https://steanlab.github.io/ZBEE437/ota/index.json
   ```
   Whenever a new firmware version is published in [Releases](https://github.com/steanlab/ZBEE437/releases), Zigbee2MQTT will offer a one-click OTA update.
4. **Home Assistant:** Import the blueprints from `ha/` (`zbee437_dashboard.yaml`, `zbee437_sensor.yaml`, `zbee437_alert.yaml`, `zbee437_nfc_tap.yaml`).

### Case 2: Your Tag Still Runs Stock / BLE / OEPL Firmware (Initial Wired Flash)
* **Flashing (writing) works reliably only via the Python CLI tool `tools/nebular_debug_437.py`** with an RP2040-Zero or Pico running bridge firmware v1.6.
* **Web Flasher (`https://steanlab.github.io/ZBEE437/`):** Use it **only for read-only 512 KiB backups**. Browser WebSerial timing is unreliable for erase and write operations on 437Q-N tags (see [RELIABILITY.md](RELIABILITY.md)).

Quick initial flash summary (see [docs/FLASHING.md](docs/FLASHING.md) for wiring, `udev` permissions, and recovery details):

1. Disconnect or desolder the `CF332544` battery (`3.0 V` Li-CFx, never charge).
2. Wire RP2040 bridge v1.6 (`GP0` via `1 kOhm` to `SWS`, `GP1` to `SWS`, `GP2` to `NRST`, `3V3` to `VCC`, `GND` to `GND`).
3. Download `ZBee437.bin` from [Releases](https://github.com/steanlab/ZBEE437/releases).
4. Install Python dependencies and run the flasher:
   ```bash
   python3 -m pip install pyserial pyusb libusb-package
   python3 tools/nebular_debug_437.py --apply --custom-firmware ZBee437.bin --seconds 15
   ```
5. Disconnect `SWS` and `NRST`, then apply `3.0-3.3 V` power. The green LED flashes twice and the screen refreshes within ~28 seconds.

## Repository Contents

* `tools/nebular_debug_437.py` — RP2040-bridge CLI flasher with verified dual 512 KiB backup, upper-flash `>= 0x78000` protection, NV cleanup, and `0x78FC` lock recovery
* `tools/probe_437.py` — read-only SWire runtime diagnostics
* `docs/flasher.html` — read-only WebSerial backup tool (`https://steanlab.github.io/ZBEE437/`)
* `docs/FLASHING.md` — full hardware wiring, backup, flashing, and recovery manual
* `docs/ota/index.json` — Zigbee2MQTT OTA manifest updated automatically on every release
* `z2m/zbee437.js` — Zigbee2MQTT converter (`classic`, `sensor`, `alert`, `qr`, `chart`, `dashboard`, `custom_image`, `0/90/180/270` rotation, `nfc_tap`)
* `ha/` — Home Assistant automation blueprints
