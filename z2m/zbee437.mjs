import * as m from 'zigbee-herdsman-converters/lib/modernExtend';
import * as exposes from 'zigbee-herdsman-converters/lib/exposes';
import {Zcl} from 'zigbee-herdsman';

const e = exposes.presets;
const ea = exposes.access;

const PANEL_CLUSTER = 'manuSpecificZBee437Panel';
const SEND_OPTS = {sendPolicy: 'keep-payload'};
const IMG_MAX_BYTES = 12032;
const IMG_CHUNK_SIZE = 52;

const MAX_LINE1_LEN = 106;
const MAX_LINE_LEN = 72;
const MAX_QR_LEN = 106;
const MAX_ZCL_BYTES = 64;

const ACCENT_BY_NAME = {normal: 0, yellow: 1, red: 2};
const ACCENT_BY_VALUE = {0: 'normal', 1: 'yellow', 2: 'red'};

const LED_BY_NAME = {off: 0, red: 1, green: 2, blue: 3, yellow: 4};
const LED_BY_VALUE = {0: 'off', 1: 'red', 2: 'green', 3: 'blue', 4: 'yellow'};

const LAYOUT_BY_NAME = {classic: 0, sensor: 1, alert: 2, qr: 3, chart: 4, custom: 5, dashboard: 6};
const LAYOUT_BY_VALUE = {0: 'classic', 1: 'sensor', 2: 'alert', 3: 'qr', 4: 'chart', 5: 'custom', 6: 'dashboard'};

const ROTATION_BY_NAME = {'0': 0, '90': 1, '180': 2, '270': 3};
const ROTATION_BY_VALUE = {0: '0', 1: '90', 2: '180', 3: '270'};

const STATUS_BY_VALUE = {
    0: 'ok',
    1: 'refreshing',
    2: 'low_battery_skip',
    3: 'busy_timeout',
    4: 'qr_error',
    5: 'waveform_bad',
    6: 'image_error',
};

const ICON_BY_NAME = {
    none: 0, thermometer: 1, humidity: 2, door_open: 3, door_closed: 4,
    window_open: 5, lock: 6, unlock: 7, sun: 8, cloud: 9, rain: 10, snow: 11,
    trash: 12, washer: 13, water_drop: 14, flame: 15, wifi: 16, battery_low: 17,
    alert: 18, check: 19, cross: 20, bell: 21, lightbulb: 22, plug: 23, home: 24,
    battery_full: 25, motion: 26, garage: 27, fan: 28, air: 29, moon: 30, mail: 31, energy: 32,
};
const ICON_BY_VALUE = Object.fromEntries(Object.entries(ICON_BY_NAME).map(([k, v]) => [v, k]));

const PANEL_KEYS = ['layout', 'rotation', 'icon', 'line1', 'line2', 'line3', 'line4', 'accent', 'notify_led', 'invert'];
const LINE_KEYS = ['line1', 'line2', 'line3', 'line4'];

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

function packPixels84480(pxBuf, rot) {
    const out = Buffer.alloc(21120);
    for (let scanY = 0; scanY < 480; scanY++) {
        const rowBase = scanY * 44;
        for (let px = 0; px < 176; px++) {
            let c;
            if (rot === 1) c = pxBuf[scanY * 176 + px] & 3;
            else if (rot === 3) c = pxBuf[(479 - scanY) * 176 + (175 - px)] & 3;
            else if (rot === 2) c = pxBuf[px * 480 + (479 - scanY)] & 3;
            else c = pxBuf[(175 - px) * 480 + scanY] & 3;
            out[rowBase + (px >> 2)] |= (c << (6 - 2 * (px & 3)));
        }
    }
    return out;
}

const resolveIconId = (val) => {
    if (typeof val === 'number') return Math.max(0, Math.min(32, Math.round(val)));
    const clean = String(val ?? 'none').trim().toLowerCase().replace(/^mdi:/, '').replace(/-/g, '_');
    return Object.hasOwn(ICON_BY_NAME, clean) ? ICON_BY_NAME[clean] : 0;
};

const encodeInlineIcon = (str) => str.replace(/^\[([a-z0-9_:-]+)\]\s*/i, (full, name) => {
    const id = resolveIconId(name);
    return id > 0 ? String.fromCharCode(0x1C, 0x40 + id) : full;
});

const decodeInlineIcon = (str) => {
    if (typeof str === 'string' && str.length >= 2 && str.charCodeAt(0) === 0x1C) {
        const id = str.charCodeAt(1) - 0x40;
        const name = ICON_BY_VALUE[id];
        if (name) return `[${name}] ${str.slice(2)}`;
    }
    return str;
};

const normalizeText = (rawVal, maxChars) => {
    if (rawVal === null || rawVal === undefined) return '';
    return Array.from(String(rawVal)).slice(0, maxChars).join('');
};

const encodeChartPoints = (rawVal) => {
    if (Array.isArray(rawVal)) {
        const nums = rawVal.map((v) => Number(v)).filter((v) => Number.isFinite(v)).slice(0, 44);
        if (nums.length === 0) return '';
        const min = Math.min(...nums);
        const max = Math.max(...nums);
        const span = max - min;
        return nums.map((v) => {
            const scaled = span > 0 ? 8 + ((v - min) / span) * 82 : 46;
            return String.fromCharCode(32 + Math.max(0, Math.min(92, Math.round(scaled))));
        }).join('');
    }
    return String(rawVal ?? '').slice(0, 44);
};

const estimateAttrBytes = (attrName, val) => {
    if (['accent', 'notifyLed', 'invert', 'layout', 'rotation', 'panelStatus'].includes(attrName)) return 4;
    if (['icon', 'panelTempRaw', 'refreshSeq'].includes(attrName)) return 5;
    return 4 + Buffer.byteLength(String(val), 'utf8');
};

function zbee437Panel() {
    const fromZigbee = [
        {
            cluster: PANEL_CLUSTER,
            type: ['attributeReport', 'readResponse'],
            convert: (_model, msg) => {
                const result = {};
                for (const key of LINE_KEYS) {
                    if (msg.data[key] !== undefined) result[key] = decodeInlineIcon(msg.data[key]);
                }
                if (msg.data.accent !== undefined) result.accent = ACCENT_BY_VALUE[msg.data.accent] ?? 'normal';
                if (msg.data.panelTimeouts !== undefined) result.panel_timeouts = msg.data.panelTimeouts;
                if (msg.data.notifyLed !== undefined) result.notify_led = LED_BY_VALUE[msg.data.notifyLed] ?? 'off';
                if (msg.data.panelTempRaw !== undefined) {
                    result.panel_temp_raw = msg.data.panelTempRaw;
                    const signed = msg.data.panelTempRaw > 0x7FFF ? msg.data.panelTempRaw - 0x10000 : msg.data.panelTempRaw;
                    result.panel_temp = Math.round((signed / 256) * 10) / 10;
                }
                if (msg.data.invert !== undefined) result.invert = Boolean(msg.data.invert);
                if (msg.data.icon !== undefined) result.icon = ICON_BY_VALUE[msg.data.icon] ?? 'none';
                if (msg.data.layout !== undefined) result.layout = LAYOUT_BY_VALUE[msg.data.layout] ?? 'classic';
                if (msg.data.rotation !== undefined) result.rotation = ROTATION_BY_VALUE[msg.data.rotation] ?? '0';
                if (msg.data.refreshSeq !== undefined) result.refresh_seq = msg.data.refreshSeq;
                if (msg.data.panelStatus !== undefined) result.panel_status = STATUS_BY_VALUE[msg.data.panelStatus] ?? 'ok';
                return Object.keys(result).length ? result : undefined;
            },
        },
    ];

    const toZigbee = [
        {
            key: [...PANEL_KEYS],
            convertSet: async (entity, key, value, meta) => {
                const msg = meta.message ?? {};
                const presentKeys = PANEL_KEYS.filter((k) => Object.hasOwn(msg, k) && msg[k] !== undefined);
                if (presentKeys.length > 0 && presentKeys[0] !== key) return;

                const keysToSend = (presentKeys.length > 0 ? presentKeys : [key])
                    .filter((k) => !(k === 'layout' && msg[k] === 'custom' && msg.custom_image !== undefined));
                if (keysToSend.length === 0) return;

                const activeLayout = typeof msg.layout === 'string'
                    ? msg.layout
                    : (typeof meta.state?.layout === 'string' ? meta.state.layout : 'classic');
                const entries = [];
                const state = {};

                for (const k of keysToSend) {
                    const rawVal = presentKeys.length > 0 ? msg[k] : value;
                    if (k === 'accent') {
                        const keyStr = String(rawVal ?? 'normal');
                        const num = Object.hasOwn(ACCENT_BY_NAME, keyStr) ? ACCENT_BY_NAME[keyStr] : 0;
                        entries.push(['accent', num]);
                        state.accent = ACCENT_BY_VALUE[num];
                    } else if (k === 'notify_led') {
                        const keyStr = String(rawVal ?? 'off');
                        const num = Object.hasOwn(LED_BY_NAME, keyStr) ? LED_BY_NAME[keyStr] : 0;
                        entries.push(['notifyLed', num]);
                    } else if (k === 'invert') {
                        const boolVal = typeof rawVal === 'boolean'
                            ? rawVal
                            : (rawVal === 'true' || rawVal === 1 || rawVal === 'ON' || rawVal === '1');
                        entries.push(['invert', boolVal]);
                        state.invert = boolVal;
                    } else if (k === 'layout') {
                        const keyStr = String(rawVal ?? 'classic');
                        const num = Object.hasOwn(LAYOUT_BY_NAME, keyStr) ? LAYOUT_BY_NAME[keyStr] : 0;
                        entries.push(['layout', num]);
                        state.layout = LAYOUT_BY_VALUE[num];
                    } else if (k === 'rotation') {
                        const keyStr = String(rawVal ?? '0');
                        const num = Object.hasOwn(ROTATION_BY_NAME, keyStr) ? ROTATION_BY_NAME[keyStr] : 0;
                        entries.push(['rotation', num]);
                        state.rotation = ROTATION_BY_VALUE[num];
                    } else if (k === 'icon') {
                        const num = resolveIconId(rawVal);
                        entries.push(['icon', num]);
                        state.icon = ICON_BY_VALUE[num] ?? 'none';
                    } else if (k === 'line1' && activeLayout === 'qr') {
                        const str = normalizeText(rawVal, MAX_QR_LEN);
                        entries.push(['line1', str]);
                        state.line1 = str;
                    } else if (k === 'line4' && activeLayout === 'chart') {
                        const str = encodeChartPoints(rawVal);
                        entries.push(['line4', str]);
                        state.line4 = str;
                    } else {
                        const displayStr = normalizeText(rawVal, k === 'line1' ? MAX_LINE1_LEN : MAX_LINE_LEN);
                        entries.push([k, encodeInlineIcon(displayStr)]);
                        state[k] = displayStr;
                    }
                }

                const chunks = [];
                let currentEntries = [];
                let currentBytes = 3;
                for (const [attrName, attrVal] of entries) {
                    const attrBytes = estimateAttrBytes(attrName, attrVal);
                    if (currentEntries.length > 0 && currentBytes + attrBytes > MAX_ZCL_BYTES) {
                        chunks.push(Object.fromEntries(currentEntries));
                        currentEntries = [];
                        currentBytes = 3;
                    }
                    currentEntries.push([attrName, attrVal]);
                    currentBytes += attrBytes;
                }
                if (currentEntries.length > 0) chunks.push(Object.fromEntries(currentEntries));

                for (const chunk of chunks) {
                    await entity.write(PANEL_CLUSTER, chunk, SEND_OPTS);
                }
                return Object.keys(state).length ? {state} : undefined;
            },
            convertGet: async (entity, key) => {
                const attrMap = {
                    notify_led: 'notifyLed',
                    line1: 'line1', line2: 'line2', line3: 'line3', line4: 'line4',
                    accent: 'accent', invert: 'invert', icon: 'icon',
                    layout: 'layout', rotation: 'rotation',
                };
                if (attrMap[key]) await entity.read(PANEL_CLUSTER, [attrMap[key]]);
            },
        },
        {
            key: ['panel_timeouts', 'panel_temp_raw', 'panel_temp', 'refresh_seq', 'panel_status'],
            convertGet: async (entity, key) => {
                const attrMap = {
                    panel_timeouts: 'panelTimeouts',
                    panel_temp_raw: 'panelTempRaw',
                    panel_temp: 'panelTempRaw',
                    refresh_seq: 'refreshSeq',
                    panel_status: 'panelStatus',
                };
                if (attrMap[key]) await entity.read(PANEL_CLUSTER, [attrMap[key]]);
            },
        },
        {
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
                const format = opts.format ?? 2;

                if (opts.compressed) {
                    if (format !== 1 && format !== 2) throw new Error('compressed custom_image format must be 1 or 2');
                    payload = raw;
                } else {
                    let packed21120;
                    if (raw.length === 21120) {
                        packed21120 = raw;
                    } else if (raw.length === 84480) {
                        const rot = ROTATION_BY_NAME[String(opts.rotation ?? meta.state?.rotation ?? '0')] ?? 0;
                        packed21120 = packPixels84480(raw, rot);
                    } else {
                        throw new Error(`custom_image invalid length ${raw.length} (expected 21120, 84480, or compressed=true)`);
                    }
                    const src = (format === 2) ? xorLines44(packed21120) : packed21120;
                    payload = lzCompress(src);
                }

                if (payload.length === 0 || payload.length > IMG_MAX_BYTES) {
                    throw new Error(`Compressed custom_image (${payload.length} B) exceeds 12032 B slot`);
                }

                const checksum = crc32(payload);
                await entity.command(PANEL_CLUSTER, 'imgBegin', {length: payload.length, crc32: checksum, format}, {sendPolicy: 'keep-payload', timeout: 30000});
                try {
                    for (let offset = 0; offset < payload.length; offset += IMG_CHUNK_SIZE) {
                        const chunk = payload.subarray(offset, Math.min(offset + IMG_CHUNK_SIZE, payload.length));
                        let sent = false;
                        let lastErr;
                        for (let attempt = 0; attempt < 3 && !sent; attempt++) {
                            try {
                                await entity.command(PANEL_CLUSTER, 'imgData', {offset, data: Array.from(chunk)}, {sendPolicy: 'keep-payload', timeout: 30000});
                                sent = true;
                            } catch (err) {
                                lastErr = err;
                            }
                        }
                        if (!sent) throw lastErr;
                    }
                    await entity.command(PANEL_CLUSTER, 'imgEnd', {}, {sendPolicy: 'keep-payload', timeout: 30000});
                } catch (err) {
                    try { await entity.command(PANEL_CLUSTER, 'imgAbort', {}, {timeout: 5000}); } catch {}
                    throw err;
                }

                if (opts.show !== false) {
                    await entity.write(PANEL_CLUSTER, {layout: LAYOUT_BY_NAME.custom}, {sendPolicy: 'keep-payload', timeout: 30000});
                    return {state: {layout: 'custom'}};
                }
                return {};
            },
        },
    ];

    const exposesList = [
        e.enum('layout', ea.ALL, Object.keys(LAYOUT_BY_NAME)).withDescription('Display layout mode'),
        e.enum('rotation', ea.ALL, Object.keys(ROTATION_BY_NAME)).withDescription('Screen rotation (degrees)'),
        e.enum('icon', ea.ALL, Object.keys(ICON_BY_NAME)).withDescription('Default icon for sensor/alert layouts'),
        e.text('line1', ea.ALL).withDescription('Optional [icon] prefix + text or Label|Value'),
        e.text('line2', ea.ALL).withDescription('Optional [icon] prefix + text or Label|Value'),
        e.text('line3', ea.ALL).withDescription('Optional [icon] prefix + text or Label|Value'),
        e.text('line4', ea.ALL).withDescription('Optional [icon] prefix + text, Label|Value, or chart array'),
        e.enum('accent', ea.ALL, ['normal', 'yellow', 'red']).withDescription('Accent / text color'),
        e.binary('invert', ea.ALL, true, false).withDescription('Dark theme'),
        e.enum('notify_led', ea.SET, ['off', 'red', 'green', 'blue', 'yellow']).withDescription('One-shot pulse-blink LED alert (5 s)'),
        e.text('custom_image', ea.SET).withDescription('Base64 or JSON {data, format, compressed, rotation} for custom layout'),
        e.enum('panel_status', ea.STATE_GET, Object.values(STATUS_BY_VALUE)).withCategory('diagnostic').withDescription('Last panel operation status'),
        e.numeric('panel_timeouts', ea.STATE_GET).withValueMin(0).withValueMax(255).withCategory('diagnostic').withDescription('Panel BUSY timeouts'),
        e.numeric('panel_temp', ea.STATE_GET).withUnit('°C').withCategory('diagnostic').withDescription('Panel controller temperature'),
        e.numeric('panel_temp_raw', ea.STATE_GET).withValueMin(0).withValueMax(65535).withCategory('diagnostic').withDescription('Raw CMD 0x40 register'),
        e.numeric('refresh_seq', ea.STATE_GET).withValueMin(0).withValueMax(65535).withCategory('diagnostic').withDescription('Increments when EPD refresh completes'),
    ];

    const configure = [
        async (device, coordinatorEndpoint) => {
            const endpoint = device.getEndpoint(1);
            if (endpoint?.supportsInputCluster('genPollCtrl')) {
                try {
                    await endpoint.bind('genPollCtrl', coordinatorEndpoint);
                } catch {
                    // Ignore if sleepy device is unreachable
                }
            }
        },
    ];

    return {exposes: exposesList, fromZigbee, toZigbee, configure, isModernExtend: true};
}

export default {
    fingerprint: [{modelID: 'ZBee437', manufacturerName: 'steanlab'}],
    model: 'ZBee437',
    vendor: 'steanlab',
    description: 'Hanshow Nebular Pro 437Q-N 4.37" BWRY e-paper tag (Zigbee 3.0)',
    ota: true,
    extend: [
        m.battery({percentage: true, voltage: true, voltageReporting: false}),
        m.identify(),
        m.commandsOnOff({commands: ['toggle'], bind: true}),
        m.deviceAddCustomCluster(PANEL_CLUSTER, {
            name: PANEL_CLUSTER,
            ID: 0xFC00,
            attributes: {
                line1: {name: 'line1', ID: 0x0000, type: Zcl.DataType.CHAR_STR, write: true},
                line2: {name: 'line2', ID: 0x0001, type: Zcl.DataType.CHAR_STR, write: true},
                line3: {name: 'line3', ID: 0x0002, type: Zcl.DataType.CHAR_STR, write: true},
                line4: {name: 'line4', ID: 0x0003, type: Zcl.DataType.CHAR_STR, write: true},
                accent: {name: 'accent', ID: 0x0004, type: Zcl.DataType.UINT8, write: true, max: 2},
                panelTimeouts: {name: 'panelTimeouts', ID: 0x0005, type: Zcl.DataType.UINT8},
                notifyLed: {name: 'notifyLed', ID: 0x0006, type: Zcl.DataType.UINT8, write: true, max: 4},
                panelTempRaw: {name: 'panelTempRaw', ID: 0x0007, type: Zcl.DataType.UINT16},
                invert: {name: 'invert', ID: 0x0008, type: Zcl.DataType.BOOLEAN, write: true},
                icon: {name: 'icon', ID: 0x0009, type: Zcl.DataType.UINT16, write: true, max: 32},
                layout: {name: 'layout', ID: 0x000A, type: Zcl.DataType.UINT8, write: true, max: 6},
                refreshSeq: {name: 'refreshSeq', ID: 0x000B, type: Zcl.DataType.UINT16},
                panelStatus: {name: 'panelStatus', ID: 0x000C, type: Zcl.DataType.UINT8},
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
                imgEnd: {name: 'imgEnd', ID: 0x12, parameters: []},
                imgAbort: {name: 'imgAbort', ID: 0x13, parameters: []},
            },
            commandsResponse: {},
        }),
        zbee437Panel(),
    ],
};