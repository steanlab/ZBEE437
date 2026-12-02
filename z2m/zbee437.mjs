import * as m from 'zigbee-herdsman-converters/lib/modernExtend';
import * as exposes from 'zigbee-herdsman-converters/lib/exposes';
import {Zcl} from 'zigbee-herdsman';

const e = exposes.presets;
const ea = exposes.access;

const PANEL_CLUSTER = 'manuSpecificZBee437Panel';
const SEND_OPTS = {sendWhen: 'active'};
const IMG_MAX_BYTES = 12032;
const IMG_CHUNK_SIZE = 52;

const ACCENT_MAP = {normal: 0, yellow: 1, red: 2};
const LED_MAP = {off: 0, red: 1, green: 2, blue: 3, yellow: 4};
const LAYOUT_MAP = {classic: 0, sensor: 1, alert: 2, qr: 3, chart: 4, custom: 5, dashboard: 6};
const ROTATION_MAP = {'0': 0, '90': 1, '180': 2, '270': 3};
const STATUS_NAMES = ['ok', 'refreshing', 'low_battery_skip', 'busy_timeout', 'qr_error', 'waveform_bad', 'image_error'];

const ICON_MAP = {
    none: 0, thermometer: 1, humidity: 2, door_open: 3, door_closed: 4,
    window_open: 5, lock: 6, unlock: 7, sun: 8, cloud: 9, rain: 10, snow: 11,
    trash: 12, washer: 13, water_drop: 14, flame: 15, wifi: 16, battery_low: 17,
    alert: 18, check: 19, cross: 20, bell: 21, lightbulb: 22, plug: 23, home: 24,
    battery_full: 25, motion: 26, garage: 27, fan: 28, air: 29, moon: 30, mail: 31, energy: 32,
};

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function xorLines44(raw21120) {
    const out = Buffer.alloc(21120);
    const prev = new Uint8Array(44);
    for (let y = 0; y < 480; y++) {
        const base = y * 44;
        for (let i = 0; i < 44; i++) {
            const b = raw21120[base + i];
            out[base + i] = b ^ prev[i];
            prev[i] = b;
        }
    }
    return out;
}

function lzCompress(src) {
    const len = src.length;
    const head = new Int32Array(4096).fill(-1);
    const out = [];
    let anchor = 0;
    let pos = 0;

    const pushLen = (n) => {
        while (n >= 255) {
            out.push(255);
            n -= 255;
        }
        out.push(n);
    };

    while (pos + 4 <= len) {
        const h = ((((src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) * 2654435761) >>> 20) & 0xFFF);
        const m = head[h];
        head[h] = pos;
        if (m >= 0 && (pos - m) >= 1 && (pos - m) <= 2048 &&
            src[m] === src[pos] && src[m + 1] === src[pos + 1] &&
            src[m + 2] === src[pos + 2] && src[m + 3] === src[pos + 3]) {
            let ml = 4;
            while (pos + ml < len && src[m + ml] === src[pos + ml]) ml++;

            const litLen = pos - anchor;
            const mlCode = ml - 4;
            out.push(((litLen >= 15 ? 15 : litLen) << 4) | (mlCode >= 15 ? 15 : mlCode));
            if (litLen >= 15) pushLen(litLen - 15);
            for (let i = anchor; i < pos; i++) out.push(src[i]);

            const off = pos - m;
            out.push(off & 0xFF, (off >> 8) & 0xFF);
            if (mlCode >= 15) pushLen(mlCode - 15);

            for (let i = pos + 1; i < pos + ml && i + 4 <= len; i++) {
                const hi = ((((src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24)) * 2654435761) >>> 20) & 0xFFF);
                head[hi] = i;
            }
            pos += ml;
            anchor = pos;
            continue;
        }
        pos++;
    }

    const rem = len - anchor;
    if (rem > 0) {
        out.push((rem >= 15 ? 15 : rem) << 4);
        if (rem >= 15) pushLen(rem - 15);
        for (let i = anchor; i < len; i++) out.push(src[i]);
    }
    return Buffer.from(out);
}

// Преобразование 84480 байт (1 байт/пиксель: 0=чёрный, 1=белый, 2=жёлтый, 3=красный)
// в 21120 байт (480x44) с учётом ориентации панели.
function packPixels84480(pxBuf, rot) {
    const out = Buffer.alloc(21120);
    for (let scanY = 0; scanY < 480; scanY++) {
        const rowBase = scanY * 44;
        for (let px = 0; px < 176; px++) {
            let c;
            if (rot === 1) { // 90° портрет 176x480
                c = pxBuf[scanY * 176 + px] & 3;
            } else if (rot === 3) { // 270° портрет 176x480
                c = pxBuf[(479 - scanY) * 176 + (175 - px)] & 3;
            } else if (rot === 2) { // 180° альбом 480x176
                c = pxBuf[px * 480 + (479 - scanY)] & 3;
            } else { // 0° альбом 480x176
                c = pxBuf[(175 - px) * 480 + scanY] & 3;
            }
            out[rowBase + (px >> 2)] |= (c << (6 - 2 * (px & 3)));
        }
    }
    return out;
}

function resolveIcon(val) {
    if (typeof val === 'number') return Math.max(0, Math.min(32, Math.round(val)));
    if (typeof val === 'string') {
        const key = val.replace(/^mdi:/, '').replace(/-/g, '_').toLowerCase();
        if (key in ICON_MAP) return ICON_MAP[key];
    }
    return 0;
}

const fzZBee437 = {
    panel: {
        cluster: PANEL_CLUSTER,
        type: ['attributeReport', 'readResponse'],
        convert: (model, msg) => {
            const res = {};
            if (msg.data.panelTimeouts !== undefined) res.panel_timeouts = msg.data.panelTimeouts;
            if (msg.data.refreshSeq !== undefined) res.refresh_seq = msg.data.refreshSeq;
            if (msg.data.panelStatus !== undefined) {
                res.panel_status = STATUS_NAMES[msg.data.panelStatus] ?? `unknown_${msg.data.panelStatus}`;
            }
            if (msg.data.panelTempRaw !== undefined) {
                const raw = msg.data.panelTempRaw;
                const hi = (raw >> 8) & 0xFF;
                const deg = (hi & 0x80) ? (hi - 256) : hi;
                const frac = (raw & 0xFF) / 256;
                res.panel_temp = Math.round((deg + frac) * 10) / 10;
            }
            return res;
        },
    },
};

const tzZBee437 = {
    panel: {
        key: ['layout', 'rotation', 'icon', 'line1', 'line2', 'line3', 'line4', 'accent', 'invert', 'notify_led'],
        convertSet: async (entity, key, value, meta) => {
            const state = meta.mapped ? meta.message : {[key]: value};
            const payload = {};
            const stateOut = {};

            for (const k of ['layout', 'rotation', 'icon', 'line1', 'line2', 'line3', 'line4', 'accent', 'invert', 'notify_led']) {
                if (state[k] === undefined) continue;
                if (k === 'layout' && state[k] in LAYOUT_MAP) {
                    payload.layout = LAYOUT_MAP[state[k]];
                    stateOut.layout = state[k];
                } else if (k === 'rotation' && String(state[k]) in ROTATION_MAP) {
                    const rk = String(state[k]);
                    payload.rotation = ROTATION_MAP[rk];
                    stateOut.rotation = rk;
                } else if (k === 'icon') {
                    const id = resolveIcon(state[k]);
                    payload.icon = id;
                    const name = Object.keys(ICON_MAP).find((n) => ICON_MAP[n] === id);
                    stateOut.icon = name ?? 'none';
                } else if (k === 'accent' && state[k] in ACCENT_MAP) {
                    payload.accent = ACCENT_MAP[state[k]];
                    stateOut.accent = state[k];
                } else if (k === 'invert') {
                    payload.invert = state[k] ? 1 : 0;
                    stateOut.invert = !!state[k];
                } else if (k === 'notify_led' && state[k] in LED_MAP) {
                    payload.notifyLed = LED_MAP[state[k]];
                    stateOut.notify_led = state[k];
                } else if (k.startsWith('line')) {
                    let s = state[k];
                    if (k === 'line4' && Array.isArray(s)) {
                        s = s.slice(0, 44).map((v) => String.fromCharCode(32 + Math.max(0, Math.min(92, Math.round(Number(v) || 0))))).join('');
                    } else {
                        s = String(s ?? '');
                    }
                    payload[k] = s;
                    stateOut[k] = state[k];
                }
            }

            let batch = {};
            let batchBytes = 0;
            for (const [attr, val] of Object.entries(payload)) {
                const sz = typeof val === 'string' ? (Buffer.byteLength(val, 'utf8') + 4) : 5;
                if (batchBytes > 0 && batchBytes + sz > 60) {
                    await entity.write(PANEL_CLUSTER, batch, SEND_OPTS);
                    batch = {};
                    batchBytes = 0;
                }
                batch[attr] = val;
                batchBytes += sz;
            }
            if (batchBytes > 0) {
                await entity.write(PANEL_CLUSTER, batch, SEND_OPTS);
            }
            return {state: stateOut};
        },
    },
    customImage: {
        key: ['custom_image'],
        convertSet: async (entity, key, value, meta) => {
            let opts = {};
            if (typeof value === 'string') {
                const trimmed = value.trim();
                opts = trimmed.startsWith('{') ? JSON.parse(trimmed) : {data: trimmed};
            } else if (value && typeof value === 'object') {
                opts = value;
            } else {
                throw new Error('custom_image expects base64 string or JSON object');
            }
            if (!opts.data) throw new Error('custom_image missing data field');

            const raw = Buffer.from(opts.data, 'base64');
            let payload;
            let format = opts.format ?? 2;

            if (opts.compressed) {
                if (format !== 1 && format !== 2) throw new Error('compressed custom_image format must be 1 or 2');
                payload = raw;
            } else {
                let packed21120;
                if (raw.length === 21120) {
                    packed21120 = raw;
                } else if (raw.length === 84480) {
                    const rot = ROTATION_MAP[String(opts.rotation ?? meta.state?.rotation ?? '0')] ?? 0;
                    packed21120 = packPixels84480(raw, rot);
                } else {
                    throw new Error(`custom_image invalid length ${raw.length} (expected 21120 packed, 84480 1Bpp, or compressed=true)`);
                }
                const src = (format === 2) ? xorLines44(packed21120) : packed21120;
                payload = lzCompress(src);
            }

            if (payload.length === 0 || payload.length > IMG_MAX_BYTES) {
                throw new Error(`Compressed custom_image (${payload.length} B) exceeds 12032 B slot`);
            }

            const checksum = crc32(payload);
            await entity.command(PANEL_CLUSTER, 'imgBegin', {length: payload.length, crc32: checksum, format}, {sendWhen: 'active', timeout: 30000});
            try {
                for (let offset = 0; offset < payload.length; offset += IMG_CHUNK_SIZE) {
                    const chunk = payload.subarray(offset, Math.min(offset + IMG_CHUNK_SIZE, payload.length));
                    await entity.command(PANEL_CLUSTER, 'imgData', {offset, data: Array.from(chunk)}, {timeout: 15000});
                }
                await entity.command(PANEL_CLUSTER, 'imgEnd', {}, {timeout: 15000});
            } catch (err) {
                try {
                    await entity.command(PANEL_CLUSTER, 'imgAbort', {}, {timeout: 5000});
                } catch (_) {
                    // ignore abort errors
                }
                throw err;
            }

            if (opts.show !== false && meta.state?.layout !== 'custom') {
                await entity.write(PANEL_CLUSTER, {layout: LAYOUT_MAP.custom}, {timeout: 15000});
                return {state: {layout: 'custom'}};
            }
            return {};
        },
    },
};

export default {
    zigbeeModel: ['ZBee437'],
    model: 'ZBee437',
    vendor: 'steanlab',
    description: 'Hanshow Nebular Pro 437Q-N 4.37" BWRY e-paper tag (Zigbee 3.0)',
    ota: true,
    fromZigbee: [fzZBee437.panel],
    toZigbee: [tzZBee437.panel, tzZBee437.customImage],
    exposes: [
        e.enum('layout', ea.SET, Object.keys(LAYOUT_MAP)),
        e.enum('rotation', ea.SET, Object.keys(ROTATION_MAP)),
        e.enum('icon', ea.SET, Object.keys(ICON_MAP)),
        e.text('line1', ea.SET),
        e.text('line2', ea.SET),
        e.text('line3', ea.SET),
        e.text('line4', ea.SET),
        e.enum('accent', ea.SET, Object.keys(ACCENT_MAP)),
        e.binary('invert', ea.SET, true, false),
        e.enum('notify_led', ea.SET, Object.keys(LED_MAP)),
        e.text('custom_image', ea.SET),
        e.numeric('panel_temp', ea.STATE).withUnit('°C').withCategory('diagnostic'),
        e.numeric('panel_timeouts', ea.STATE).withCategory('diagnostic'),
        e.numeric('refresh_seq', ea.STATE).withCategory('diagnostic'),
        e.enum('panel_status', ea.STATE, STATUS_NAMES).withCategory('diagnostic'),
    ],
    extend: [
        m.battery({voltage: true, percentage: true}),
        m.identify(),
        m.commandsOnOff({commands: ['toggle'], bind: true}),
        m.deviceAddCustomCluster(PANEL_CLUSTER, {
            ID: 0xFC00,
            attributes: {
                line1: {name: 'line1', ID: 0x0000, type: Zcl.DataType.CHAR_STR, write: true},
                line2: {name: 'line2', ID: 0x0001, type: Zcl.DataType.CHAR_STR, write: true},
                line3: {name: 'line3', ID: 0x0002, type: Zcl.DataType.CHAR_STR, write: true},
                line4: {name: 'line4', ID: 0x0003, type: Zcl.DataType.CHAR_STR, write: true},
                accent: {name: 'accent', ID: 0x0004, type: Zcl.DataType.UINT8, write: true, max: 2},
                panelTimeouts: {name: 'panelTimeouts', ID: 0x0005, type: Zcl.DataType.UINT8, max: 0xFF},
                notifyLed: {name: 'notifyLed', ID: 0x0006, type: Zcl.DataType.UINT8, write: true, max: 4},
                panelTempRaw: {name: 'panelTempRaw', ID: 0x0007, type: Zcl.DataType.UINT16, max: 0xFFFF},
                invert: {name: 'invert', ID: 0x0008, type: Zcl.DataType.BOOLEAN, write: true},
                icon: {name: 'icon', ID: 0x0009, type: Zcl.DataType.UINT16, write: true, max: 32},
                layout: {name: 'layout', ID: 0x000A, type: Zcl.DataType.UINT8, write: true, max: 6},
                refreshSeq: {name: 'refreshSeq', ID: 0x000B, type: Zcl.DataType.UINT16, max: 0xFFFF},
                panelStatus: {name: 'panelStatus', ID: 0x000C, type: Zcl.DataType.UINT8, max: 6},
                rotation: {name: 'rotation', ID: 0x000D, type: Zcl.DataType.UINT8, write: true, max: 3},
            },
            commands: {
                imgBegin: {
                    name: 'imgBegin',
                    ID: 0x10,
                    parameters: [
                        {name: 'length', type: Zcl.DataType.UINT32},
                        {name: 'crc32', type: Zcl.DataType.UINT32},
                        {name: 'format', type: Zcl.DataType.UINT8},
                    ],
                },
                imgData: {
                    name: 'imgData',
                    ID: 0x11,
                    parameters: [
                        {name: 'offset', type: Zcl.DataType.UINT32},
                        {name: 'data', type: Zcl.BuffaloZclDataType.LIST_UINT8},
                    ],
                },
                imgEnd: {
                    name: 'imgEnd',
                    ID: 0x12,
                    parameters: [],
                },
                imgAbort: {
                    name: 'imgAbort',
                    ID: 0x13,
                    parameters: [],
                },
            },
            commandsResponse: {},
        }),
    ],
};