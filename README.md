# ZBee437

[![Release](https://img.shields.io/github/v/release/steanlab/ZBEE437)](https://github.com/steanlab/ZBEE437/releases)
[![License](https://img.shields.io/github/license/steanlab/ZBEE437)](LICENSE)
![Zigbee](https://img.shields.io/badge/Zigbee-3.0-EB0443?logo=zigbee&logoColor=white)
![Z2M](https://img.shields.io/badge/Zigbee2MQTT-converter-blue)
![HA](https://img.shields.io/badge/Home%20Assistant-blueprints-18BCF2?logo=homeassistant&logoColor=white)
![Tag](https://img.shields.io/badge/Hanshow-Nebular%20Pro%20437Q--N-lightgrey)
![Display](https://img.shields.io/badge/Display-4.37%22%20516x368%20BWRY-lightgrey)
![SoC](https://img.shields.io/badge/SoC-Telink%20TLSR8258-orange)

Native **Zigbee 3.0** firmware distribution, RP2040 flashing tools, Zigbee2MQTT converter, Home Assistant blueprints, and OTA feed for the **Hanshow Nebular Pro 437Q-N** (4.37-inch four-color BWRY e-paper ESL, Telink TLSR8258).

> **Project links & ZBee family:** [Hackaday.io](https://hackaday.io/project/207589-zbee437-437-4-color-e-ink-displays-on-zigbee) | [GitHub Releases](https://github.com/steanlab/ZBEE437/releases) | [Web Backup Tool](https://steanlab.github.io/ZBEE437/) | [ZBee154 (1.54" / 1.60")](https://github.com/steanlab/ZBee154) | [ZBee213 (2.13")](https://github.com/steanlab/ZBee213)

## Getting Started

### Case 1: Your Tag Already Runs ZBee437 (Pairing & Wireless OTA)

If your tag was already flashed with ZBee437, you do not need an RP2040 programmer or Python. Copy `z2m/zbee437.js` into your Zigbee2MQTT `external_converters` directory and restart Zigbee2MQTT, then enable Permit Join and power the tag (or tap your phone via NFC to wake it).

To enable automatic Zigbee OTA updates, add the OTA override index to your Zigbee2MQTT `configuration.yaml` so every new release in [Releases](https://github.com/steanlab/ZBEE437/releases) appears as a one-click update:

```yaml
ota:
  zigbee_ota_override_index_location: https://steanlab.github.io/ZBEE437/ota/index.json
```

For Home Assistant automations, import the ready-made blueprints from `ha/` (`zbee437_dashboard.yaml`, `zbee437_sensor.yaml`, `zbee437_alert.yaml`, and `zbee437_nfc_tap.yaml`).

### Case 2: Your Tag Still Runs Stock, BLE, or OEPL Firmware (Initial Wired Flash)

Reliable flashing (erasing and writing) works only through the Python CLI tool `tools/nebular_debug_437.py` with an RP2040-Zero or Raspberry Pi Pico running bridge firmware v1.6. Use the [Web Flasher](https://steanlab.github.io/ZBEE437/) **only for read-only 512 KiB backups**, because browser WebSerial timing is unreliable for erase and write operations on 437Q-N tags (see [RELIABILITY.md](RELIABILITY.md)).

To perform the initial wired flash (see [docs/FLASHING.md](docs/FLASHING.md) for detailed wiring, `udev` rules, and recovery steps), first disconnect or desolder the `CF332544` battery (`3.0 V` Li-CFx, never attempt to charge it). Wire the RP2040 bridge v1.6 with `GP0` through a `1 kOhm` resistor to `SWS`, `GP1` directly to `SWS`, `GP2` to `NRST`, `3V3` to `VCC`, and `GND` to `GND`. Download `ZBee437.bin` from [Releases](https://github.com/steanlab/ZBEE437/releases), install the Python dependencies, and run the flasher:

```bash
python3 -m pip install pyserial pyusb libusb-package
python3 tools/nebular_debug_437.py --apply --custom-firmware ZBee437.bin --seconds 15
```

After verification finishes, disconnect `SWS` and `NRST`, then apply `3.0-3.3 V` power. The green LED flashes twice and the display refreshes within ~28 seconds.

## Repository Contents

| Path | Description |
| :--- | :--- |
| [`tools/nebular_debug_437.py`](tools/nebular_debug_437.py) | RP2040-bridge CLI flasher with verified dual 512 KiB backup, upper-flash `>= 0x78000` protection, NV cleanup, and `0x78FC` lock recovery |
| [`tools/probe_437.py`](tools/probe_437.py) | Read-only SWire runtime diagnostics |
| [`docs/flasher.html`](docs/flasher.html) | Read-only WebSerial backup tool hosted at `https://steanlab.github.io/ZBEE437/` |
| [`docs/FLASHING.md`](docs/FLASHING.md) | Full hardware wiring, backup, flashing, and recovery manual |
| [`docs/ota/index.json`](docs/ota/index.json) | Zigbee2MQTT OTA manifest updated automatically on every release |
| [`z2m/zbee437.js`](z2m/zbee437.js) | Zigbee2MQTT converter supporting `classic`, `sensor`, `alert`, `qr`, `chart`, `dashboard`, `custom_image`, `0/90/180/270` rotation, and `nfc_tap` |
| [`ha/`](ha/) | Home Assistant automation blueprints |

## ZBee Firmware Family

| Project | Display Size | Target Hardware |
| :--- | :--- | :--- |
| **[ZBee154](https://github.com/steanlab/ZBee154)** | `1.54" / 1.60"` | Hanshow Nebular 154 / 154R-N, Stellar Pro-154R-N, Polaris Pro-160SQ-NP |
| **[ZBee213](https://github.com/steanlab/ZBee213)** | `2.13"` (`250x122` BWR) | Hanshow Stellar Pro-213R-N-E4LW, Stellar-M3N-E31HA (`JD79656`, `SSD1680`, `UC`) |
| **[ZBEE437](https://github.com/steanlab/ZBEE437)** | `4.37"` (`516x368` BWRY) | Hanshow Nebular Pro-437Q-N (`TLSR8258`) |
