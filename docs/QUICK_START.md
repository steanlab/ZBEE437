# ZBee437 Quick Start Guide
**Hanshow Nebular Pro 437Q-N** · 4.37" 4-Color E-Paper Display (Zigbee 3.0)

**Requires:** **Zigbee2MQTT** *(Home Assistant is supported via Zigbee2MQTT; ZHA is not supported).*

---

### 1. Add the Converter to Zigbee2MQTT *(First-Time Setup)*
1. Download `z2m/zbee437.mjs` from **`https://github.com/steanlab/ZBEE437`** *(add a QR code here)*.
2. Place it in your `zigbee2mqtt/external_converters/` folder.
3. **Restart Zigbee2MQTT** before pairing, or the tag will show as unsupported.

### 2. Pair the Tag
1. Enable **Permit join** in Zigbee2MQTT.
2. Pull the battery tab / insert the battery. The LED will flash **green twice**, and the screen will display **`ZBee437 / Waiting...`**.
3. Wait **20–30 seconds** for pairing and device interview to finish.

### 3. Everyday Use
* **28-Second Refresh:** A full Black/White/Yellow/Red refresh takes ~28 seconds in two passes. Do not remove the battery during an update.
* **NFC Wake & Action:** Tap any NFC-enabled phone to the tag to flash the green LED, send a **`toggle`** action to Zigbee2MQTT / Home Assistant, and keep the tag awake for **30 seconds** so queued commands or custom images upload right away.
* **Instant LED Alerts:** Use `notify_led` (`red`, `green`, `blue`, `yellow`) for a 5-second blink without spending energy on a screen refresh.
* **Layouts (`layout`):** `classic`, `sensor`, `alert`, `qr`, `chart`, `dashboard` (up to 4 `Label|Value` tiles), and `custom` (4-color image). Supports 32 inline icons (e.g. `[thermometer] 72°F`) and `0° / 90° / 180° / 270°` rotation.
* **OTA Updates:** Wireless firmware updates are available directly through Zigbee2MQTT OTA.

### Important Battery & Care Notes
* Powered by a **non-rechargeable** `CF332544` `3.0 V` Li-CFx primary lithium battery. **DO NOT RECHARGE.**
* To maximize battery life, avoid refreshing the screen more often than every **5–15 minutes** (use `notify_led` for frequent alerts). Below `2.55 V`, screen refreshes are safely skipped (`low_battery_skip`).

**Docs, Converters & Home Assistant Blueprints:**  
`https://github.com/steanlab/ZBEE437`
