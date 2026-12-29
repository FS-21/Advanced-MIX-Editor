/**
 * Advanced MIX Editor — C&C FNT Format Inspector & Visual Diff Studio
 * Registers 'fnt' (priority 45) on ViewerRegistry for WWFont v3 (TD / RA1, 4bpp),
 * WWFont v4 (TS / FS, 8bpp), and BitFont Unicode (RA2 / YR, 1bpp).
 *
 * Provides interactive glyph atlas browsing with lazy-loaded Unicode block accordions,
 * zoomed pixel detail inspection with grid and cell bounds overlays, live multi-line
 * text preview with spacing/wrap/drop-shadow, PNG sheet & preview export, and a
 * side-by-side 2-font visual diff studio with 3-canvas pixel delta overlay.
 *
 * Multi-instance safe: all per-viewer state is stored in WeakMap<HTMLElement, ctx>
 * so docked Inspector and floating PiP windows remain strictly isolated.
 */

import { ICONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    getPartnerPane,
    resolveProfileForLocation,
    formatBytes,
    getDialogPref,
    saveDialogPref
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    toggleInspectorDrawer,
    createZoomStepper,
    enhanceNumberSteppers,
    getDevicePixelRatio,
    snapElementToPixel,
    watchDevicePixelRatio
} from '../core/ui.js';
import {
    joinDiskPath,
    handleSwapLockedResult
} from '../explorer/operations.js';
import {
    reloadPane
} from '../explorer/pane.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from '../dialogs/dialog_base.js';
import { openPipWindow } from './pip_manager.js';
import { registerViewer } from './registry.js';

/* ==========================================================================
   CONSTANTS, ENCODING TABLES & MULTI-INSTANCE REGISTRY
   ========================================================================== */

const _FNTV_INSTANCES = new WeakMap();
let _fntvDockedMountEl = null;
let _fntvSeqCounter = 0;
let _fntvGlyphClipboard = null; // { width, height, yOffset, bpp, pixels: Uint8Array }

const _FNTV_DEFAULT_PREVIEW_TEXT =
    'Command & Conquer 12345\n$99,990 - Ready & Waiting!\nThe quick brown fox jumps over the lazy dog.';

const _FNTV_DIFF_PAGE_SIZE = 200;
const _FNTV_GLYPH_FETCH_BATCH = 4096;
const _FNTV_ATLAS_VIRTUAL_THRESHOLD = 512;
const _FNTV_ATLAS_PAGE_SIZE = 512;
const _FNTV_IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4;

const _FNTV_MONO_PRESETS = Object.freeze([
    { id: 'white', label: 'White (#FFFFFF)', hex: '#FFFFFF' },
    { id: 'gold', label: 'Gold (#FFAA00)', hex: '#FFAA00' },
    { id: 'yellow', label: 'Yellow (#FFFF00)', hex: '#FFFF00' },
    { id: 'green', label: 'Green (#00FF00)', hex: '#00FF00' },
    { id: 'cyan', label: 'Cyan (#00FFFF)', hex: '#00FFFF' },
    { id: 'red', label: 'Red (#FF4444)', hex: '#FF4444' },
    { id: 'blue', label: 'Blue (#66A3FF)', hex: '#66A3FF' }
]);

// 128-entry high-byte Unicode lookup tables (0x80..0xFF) for 8-bit legacy fonts
const _FNTV_CP437_HIGH = String.fromCharCode(
    0x00C7, 0x00FC, 0x00E9, 0x00E2, 0x00E4, 0x00E0, 0x00E5, 0x00E7,
    0x00EA, 0x00EB, 0x00E8, 0x00EF, 0x00EE, 0x00EC, 0x00C4, 0x00C5,
    0x00C9, 0x00E6, 0x00C6, 0x00F4, 0x00F6, 0x00F2, 0x00FB, 0x00F9,
    0x00FF, 0x00D6, 0x00DC, 0x00A2, 0x00A3, 0x00A5, 0x20A7, 0x0192,
    0x00E1, 0x00ED, 0x00F3, 0x00FA, 0x00F1, 0x00D1, 0x00AA, 0x00BA,
    0x00BF, 0x2310, 0x00AC, 0x00BD, 0x00BC, 0x00A1, 0x00AB, 0x00BB,
    0x2591, 0x2592, 0x2593, 0x2502, 0x2524, 0x2561, 0x2562, 0x2556,
    0x2555, 0x2563, 0x2551, 0x2557, 0x255D, 0x255C, 0x255B, 0x2510,
    0x2514, 0x2534, 0x252C, 0x251C, 0x2500, 0x253C, 0x255E, 0x255F,
    0x255A, 0x2554, 0x2569, 0x2566, 0x2560, 0x2550, 0x256C, 0x2567,
    0x2568, 0x2564, 0x2565, 0x2559, 0x2558, 0x2552, 0x2553, 0x256B,
    0x256A, 0x2518, 0x250C, 0x2588, 0x2584, 0x258C, 0x2590, 0x2580,
    0x03B1, 0x00DF, 0x0393, 0x03C0, 0x03A3, 0x03C3, 0x00B5, 0x03C4,
    0x03A6, 0x0398, 0x03A9, 0x03B4, 0x221E, 0x03C6, 0x03B5, 0x2229,
    0x2261, 0x00B1, 0x2265, 0x2264, 0x2320, 0x2321, 0x00F7, 0x2248,
    0x00B0, 0x2219, 0x00B7, 0x221A, 0x207F, 0x00B2, 0x25A0, 0x00A0
);

const _FNTV_WIN1252_HIGH = String.fromCharCode(
    0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
    0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
    0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
    0x00A0, 0x00A1, 0x00A2, 0x00A3, 0x00A4, 0x00A5, 0x00A6, 0x00A7,
    0x00A8, 0x00A9, 0x00AA, 0x00AB, 0x00AC, 0x00AD, 0x00AE, 0x00AF,
    0x00B0, 0x00B1, 0x00B2, 0x00B3, 0x00B4, 0x00B5, 0x00B6, 0x00B7,
    0x00B8, 0x00B9, 0x00BA, 0x00BB, 0x00BC, 0x00BD, 0x00BE, 0x00BF,
    0x00C0, 0x00C1, 0x00C2, 0x00C3, 0x00C4, 0x00C5, 0x00C6, 0x00C7,
    0x00C8, 0x00C9, 0x00CA, 0x00CB, 0x00CC, 0x00CD, 0x00CE, 0x00CF,
    0x00D0, 0x00D1, 0x00D2, 0x00D3, 0x00D4, 0x00D5, 0x00D6, 0x00D7,
    0x00D8, 0x00D9, 0x00DA, 0x00DB, 0x00DC, 0x00DD, 0x00DE, 0x00DF,
    0x00E0, 0x00E1, 0x00E2, 0x00E3, 0x00E4, 0x00E5, 0x00E6, 0x00E7,
    0x00E8, 0x00E9, 0x00EA, 0x00EB, 0x00EC, 0x00ED, 0x00EE, 0x00EF,
    0x00F0, 0x00F1, 0x00F2, 0x00F3, 0x00F4, 0x00F5, 0x00F6, 0x00F7,
    0x00F8, 0x00F9, 0x00FA, 0x00FB, 0x00FC, 0x00FD, 0x00FE, 0x00FF
);

const _FNTV_WIN1251_HIGH = String.fromCharCode(
    0x0402, 0x0403, 0x201A, 0x0453, 0x201E, 0x2026, 0x2020, 0x2021,
    0x20AC, 0x2030, 0x0409, 0x2039, 0x040A, 0x040C, 0x040B, 0x040F,
    0x0452, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x0098, 0x2122, 0x0459, 0x203A, 0x045A, 0x045C, 0x045B, 0x045F,
    0x00A0, 0x040E, 0x045E, 0x0408, 0x00A4, 0x0490, 0x00A6, 0x00A7,
    0x0401, 0x00A9, 0x0404, 0x00AB, 0x00AC, 0x00AD, 0x00AE, 0x0407,
    0x00B0, 0x00B1, 0x0406, 0x0456, 0x0491, 0x00B5, 0x00B6, 0x00B7,
    0x0451, 0x2116, 0x0454, 0x00BB, 0x0458, 0x0405, 0x0455, 0x0457,
    0x0410, 0x0411, 0x0412, 0x0413, 0x0414, 0x0415, 0x0416, 0x0417,
    0x0418, 0x0419, 0x041A, 0x041B, 0x041C, 0x041D, 0x041E, 0x041F,
    0x0420, 0x0421, 0x0422, 0x0423, 0x0424, 0x0425, 0x0426, 0x0427,
    0x0428, 0x0429, 0x042A, 0x042B, 0x042C, 0x042D, 0x042E, 0x042F,
    0x0430, 0x0431, 0x0432, 0x0433, 0x0434, 0x0435, 0x0436, 0x0437,
    0x0438, 0x0439, 0x043A, 0x043B, 0x043C, 0x043D, 0x043E, 0x043F,
    0x0440, 0x0441, 0x0442, 0x0443, 0x0444, 0x0445, 0x0446, 0x0447,
    0x0448, 0x0449, 0x044A, 0x044B, 0x044C, 0x044D, 0x044E, 0x044F
);

const _FNTV_WIN1250_HIGH = String.fromCharCode(
    0x20AC, 0x0081, 0x201A, 0x0083, 0x201E, 0x2026, 0x2020, 0x2021,
    0x0088, 0x2030, 0x0160, 0x2039, 0x015A, 0x0164, 0x017D, 0x0179,
    0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x0098, 0x2122, 0x0161, 0x203A, 0x015B, 0x0165, 0x017E, 0x017A,
    0x00A0, 0x02C7, 0x02D8, 0x0141, 0x00A4, 0x0104, 0x00A6, 0x00A7,
    0x00A8, 0x00A9, 0x015E, 0x00AB, 0x00AC, 0x00AD, 0x00AE, 0x017B,
    0x00B0, 0x00B1, 0x02DB, 0x0142, 0x00B4, 0x00B5, 0x00B6, 0x00B7,
    0x00B8, 0x0105, 0x015F, 0x00BB, 0x013D, 0x02DD, 0x013E, 0x017C,
    0x0154, 0x00C1, 0x00C2, 0x0102, 0x00C4, 0x0139, 0x0106, 0x00C7,
    0x010C, 0x00C9, 0x0118, 0x00CB, 0x011A, 0x00CD, 0x00CE, 0x010E,
    0x0110, 0x0143, 0x0147, 0x00D3, 0x00D4, 0x0150, 0x00D6, 0x00D7,
    0x0158, 0x016E, 0x00DA, 0x0170, 0x00DC, 0x00DD, 0x0162, 0x00DF,
    0x0155, 0x00E1, 0x00E2, 0x0103, 0x00E4, 0x013A, 0x0107, 0x00E7,
    0x010D, 0x00E9, 0x0119, 0x00EB, 0x011B, 0x00ED, 0x00EE, 0x010F,
    0x0111, 0x0144, 0x0148, 0x00F3, 0x00F4, 0x0151, 0x00F6, 0x00F7,
    0x0159, 0x016F, 0x00FA, 0x0171, 0x00FC, 0x00FD, 0x0163, 0x02D9
);

const _FNTV_ENCODINGS = Object.freeze({
    cp437: _FNTV_CP437_HIGH,
    win1252: _FNTV_WIN1252_HIGH,
    win1251: _FNTV_WIN1251_HIGH,
    win1250: _FNTV_WIN1250_HIGH
});

const _fntvReverseEncCache = new Map();
const _fntvPaletteCache = new Map();

/* ==========================================================================
   PURE HELPERS: TARGETS, ENCODINGS, PALETTES, BASE64 & RENDERING
   ========================================================================== */

function _fntvIsFntEntry(entry) {
    if (!entry || entry.isDir || !entry.name) return false;
    return /\.fnt$/i.test(String(entry.name));
}

function _fntvBuildTarget(pane, entry) {
    if (!pane || !pane.location || !entry) return null;
    if (isBagLocation(pane.location)) {
        return {
            kind: 'bagEntry',
            parent: cloneLocation(pane.location.parent),
            bagName: String(pane.location.bagName || ''),
            idxName: String(pane.location.idxName || ''),
            entryName: String(entry.name || '')
        };
    }
    if (isMixLocation(pane.location)) {
        const chain = Array.isArray(pane.location.nestedChain)
            ? pane.location.nestedChain.map((s) => ({
                id: Number(s.id) >>> 0,
                name: String(s.name || '')
            }))
            : [];
        return {
            kind: 'mixEntry',
            rootPath: String(pane.location.rootPath || ''),
            nestedChain: chain,
            entryId: Number(entry.id) >>> 0,
            entryName: String(entry.name || '')
        };
    }
    return {
        kind: 'disk',
        path: joinDiskPath(pane.location.path, entry.name)
    };
}

function _fntvTargetKey(target) {
    if (!target || typeof target !== 'object') return '';
    return JSON.stringify(target);
}

function _fntvGetProfileDir(pane) {
    if (!pane || !pane.location) return null;
    const prof = resolveProfileForLocation(pane.location);
    return (prof && prof.dir) ? String(prof.dir) : null;
}

function _fntvGetPartnerLocation(pane) {
    const partner = pane ? getPartnerPane(pane) : null;
    if (!partner || !partner.location || isBagLocation(partner.location)) return null;
    return cloneLocation(partner.location);
}

function _fntvDecodeCodePoint(code, isUnicode, encoding = 'cp437') {
    const cp = Number(code) || 0;
    if (isUnicode) {
        if (cp < 0x20 || (cp >= 0x7F && cp <= 0x9F) || (cp >= 0xD800 && cp <= 0xDFFF)) return '';
        try {
            return String.fromCodePoint(cp);
        } catch (_) {
            return '';
        }
    }
    if (cp >= 0x20 && cp <= 0x7E) return String.fromCharCode(cp);
    if (cp >= 0x80 && cp <= 0xFF) {
        const table = _FNTV_ENCODINGS[encoding] || _FNTV_CP437_HIGH;
        const ch = table[cp - 0x80] || '';
        const cc = ch.charCodeAt(0);
        if (!ch || (cc >= 0x80 && cc <= 0x9F)) return '';
        return ch;
    }
    return '';
}

function _fntvGetReverseEncMap(encoding) {
    const enc = _FNTV_ENCODINGS[encoding] ? encoding : 'cp437';
    if (_fntvReverseEncCache.has(enc)) return _fntvReverseEncCache.get(enc);
    const map = new Map();
    for (let c = 0x20; c <= 0x7E; c++) {
        map.set(String.fromCharCode(c), c);
    }
    const table = _FNTV_ENCODINGS[enc];
    for (let i = 0; i < table.length; i++) {
        const ch = table[i];
        if (ch && !map.has(ch)) map.set(ch, 0x80 + i);
    }
    _fntvReverseEncCache.set(enc, map);
    return map;
}

function _fntvEncodeCharToCode(ch, isUnicode, encoding = 'cp437') {
    if (!ch) return null;
    if (isUnicode) {
        const cp = ch.codePointAt(0);
        return (cp !== undefined && cp >= 0 && cp <= 0xFFFF) ? cp : null;
    }
    const map = _fntvGetReverseEncMap(encoding);
    if (map.has(ch)) return map.get(ch);
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp >= 0 && cp <= 0xFF) return cp;
    return null;
}

function _fntvFormatCodeLabel(code, isUnicode) {
    const n = Number(code) || 0;
    if (isUnicode) {
        return `U+${n.toString(16).toUpperCase().padStart(4, '0')}`;
    }
    return `0x${n.toString(16).toUpperCase().padStart(2, '0')} (${n})`;
}

function _fntvParseSearchCode(raw, isUnicode, encoding) {
    const str = String(raw || '');
    const trimmed = str.trim();
    if (!trimmed) return null;
    const uMatch = /^u\+([0-9a-f]{1,6})$/i.exec(trimmed);
    if (uMatch) {
        const val = Number.parseInt(uMatch[1], 16);
        return (Number.isInteger(val) && val >= 0 && val <= (isUnicode ? 0xFFFF : 0xFF)) ? val : null;
    }
    const hexMatch = /^0x([0-9a-f]{1,6})$/i.exec(trimmed);
    if (hexMatch) {
        const val = Number.parseInt(hexMatch[1], 16);
        return (Number.isInteger(val) && val >= 0 && val <= (isUnicode ? 0xFFFF : 0xFF)) ? val : null;
    }
    if (/^\d{1,5}$/.test(trimmed) && trimmed.length > 1) {
        const val = Number.parseInt(trimmed, 10);
        if (Number.isInteger(val) && val >= 0 && val <= (isUnicode ? 0xFFFF : 0xFF)) return val;
    }
    const chars = Array.from(str);
    if (chars.length === 1) {
        const code = _fntvEncodeCharToCode(chars[0], isUnicode, encoding);
        if (code !== null) return code;
    }
    if (/^\d$/.test(trimmed)) {
        return _fntvEncodeCharToCode(trimmed, isUnicode, encoding);
    }
    return null;
}

function _fntvParseHexRgb(hex, fallback = [255, 170, 0]) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return fallback.slice();
    const v = Number.parseInt(m[1], 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function _fntvHslToRgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = ((h % 360) + 360) % 360 / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r = 0; let g = 0; let b = 0;
    if (hp < 1) { r = c; g = x; }
    else if (hp < 2) { r = x; g = c; }
    else if (hp < 3) { g = c; b = x; }
    else if (hp < 4) { g = x; b = c; }
    else if (hp < 5) { r = x; b = c; }
    else { r = c; b = x; }
    const m = l - c * 0.5;
    return [
        Math.round((r + m) * 255),
        Math.round((g + m) * 255),
        Math.round((b + m) * 255)
    ];
}

function _fntvBuildBuiltinPalette(presetId, bpp = 4) {
    const out = new Array(256);
    out[0] = [0, 0, 0];
    if (presetId === 'gold') {
        const gold16 = [
            [0, 0, 0],
            [64, 38, 12], [96, 58, 16], [128, 78, 18], [160, 100, 20],
            [192, 124, 24], [218, 148, 28], [240, 172, 34], [255, 194, 48],
            [255, 212, 82], [255, 226, 118], [255, 238, 156], [255, 246, 192],
            [255, 250, 218], [255, 253, 236], [255, 255, 255]
        ];
        for (let i = 1; i < 256; i++) {
            if (i < 16) {
                out[i] = gold16[i];
            } else {
                const u = i / 255;
                out[i] = [
                    Math.min(255, Math.round(90 + 165 * Math.pow(u, 0.7))),
                    Math.min(255, Math.round(45 + 195 * Math.pow(u, 0.95))),
                    Math.min(255, Math.round(12 + 210 * Math.pow(u, 1.8)))
                ];
            }
        }
        return out;
    }
    if (presetId === 'gray') {
        for (let i = 1; i < 256; i++) {
            const v = bpp <= 4 && i < 16
                ? Math.round((i / 15) * 255)
                : i;
            out[i] = [v, v, v];
        }
        return out;
    }
    // High-contrast 16-color rainbow ramp (default 'ramp')
    const ramp16 = [
        [0, 0, 0],
        [48, 60, 82], [255, 92, 112], [255, 152, 66], [255, 206, 68],
        [156, 234, 84], [52, 245, 122], [0, 255, 170], [56, 217, 255],
        [92, 162, 255], [156, 126, 255], [220, 118, 255], [255, 126, 210],
        [255, 196, 172], [218, 234, 252], [255, 255, 255]
    ];
    for (let i = 1; i < 256; i++) {
        out[i] = i < 16 ? ramp16[i] : _fntvHslToRgb((i * 137.5) % 360, 0.78, 0.58);
    }
    return out;
}

function _fntvNormalizePalette(raw) {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = Array.isArray(raw) && raw[i];
        out[i] = Array.isArray(c) && c.length >= 3
            ? [Number(c[0]) & 255, Number(c[1]) & 255, Number(c[2]) & 255]
            : [i, i, i];
    }
    return out;
}

function _fntvDecodeBase64(b64) {
    if (!b64 || typeof b64 !== 'string') return new Uint8Array(0);
    try {
        const bin = atob(b64);
        const len = bin.length;
        const out = new Uint8Array(len);
        for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i) & 255;
        return out;
    } catch (_) {
        return new Uint8Array(0);
    }
}

function _fntvBytesToBase64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunk = 0x8000;
    let out = '';
    for (let i = 0; i < u8.length; i += chunk) {
        const sub = u8.subarray(i, Math.min(u8.length, i + chunk));
        out += String.fromCharCode.apply(null, sub);
    }
    return btoa(out);
}

function _fntvDecodeGlyphDto(dto) {
    if (!dto) return null;
    const width = Math.max(0, Number(dto.width) || 0);
    const height = Math.max(0, Number(dto.height) || 0);
    return {
        code: Number(dto.code) || 0,
        width,
        height,
        yOffset: Number(dto.yOffset) || 0,
        blockIndex: Number(dto.blockIndex) || 0,
        sharedCount: Math.max(1, Number(dto.sharedCount) || 1),
        pixels: _fntvDecodeBase64(dto.pixelsB64)
    };
}

function _fntvBlitGlyphIntoRgba(rgba, imgW, imgH, glyph, dx, dy, renderStyle, overrideColor = null) {
    if (!glyph || glyph.width <= 0 || glyph.height <= 0 || !glyph.pixels) return;
    const { isUnicode, paletteRgb8, fgRgb } = renderStyle;
    const gw = glyph.width;
    const gh = glyph.height;
    const px = glyph.pixels;
    for (let y = 0; y < gh; y++) {
        const ty = dy + y;
        if (ty < 0 || ty >= imgH) continue;
        for (let x = 0; x < gw; x++) {
            const tx = dx + x;
            if (tx < 0 || tx >= imgW) continue;
            const val = px[y * gw + x] || 0;
            if (val === 0) continue;
            let rgb;
            if (overrideColor) {
                rgb = overrideColor;
            } else if (isUnicode) {
                rgb = fgRgb;
            } else {
                rgb = (paletteRgb8 && paletteRgb8[val]) || [255, 255, 255];
            }
            const o = (ty * imgW + tx) * 4;
            rgba[o] = rgb[0];
            rgba[o + 1] = rgb[1];
            rgba[o + 2] = rgb[2];
            rgba[o + 3] = 255;
        }
    }
}

function _fntvBlitGlyphIntoRgbaScaled(rgba, imgW, imgH, glyph, dx, dy, scale, renderStyle) {
    if (!glyph || glyph.width <= 0 || glyph.height <= 0 || !glyph.pixels) return;
    const s = Math.max(1, scale | 0);
    const { isUnicode, paletteRgb8, fgRgb } = renderStyle;
    const gw = glyph.width;
    const gh = glyph.height;
    const px = glyph.pixels;
    const fg0 = fgRgb[0];
    const fg1 = fgRgb[1];
    const fg2 = fgRgb[2];
    if (s === 1) {
        for (let y = 0; y < gh; y++) {
            const ty = dy + y;
            if (ty < 0 || ty >= imgH) continue;
            const srcRow = y * gw;
            const dstRow = ty * imgW;
            for (let x = 0; x < gw; x++) {
                const val = px[srcRow + x];
                if (!val) continue;
                const tx = dx + x;
                if (tx < 0 || tx >= imgW) continue;
                const o = (dstRow + tx) * 4;
                if (isUnicode) {
                    rgba[o] = fg0;
                    rgba[o + 1] = fg1;
                    rgba[o + 2] = fg2;
                } else {
                    const rgb = (paletteRgb8 && paletteRgb8[val]) || [255, 255, 255];
                    rgba[o] = rgb[0];
                    rgba[o + 1] = rgb[1];
                    rgba[o + 2] = rgb[2];
                }
                rgba[o + 3] = 255;
            }
        }
        return;
    }
    for (let y = 0; y < gh; y++) {
        const srcRow = y * gw;
        const baseY = dy + y * s;
        for (let x = 0; x < gw; x++) {
            const val = px[srcRow + x];
            if (!val) continue;
            let r;
            let g;
            let b;
            if (isUnicode) {
                r = fg0;
                g = fg1;
                b = fg2;
            } else {
                const rgb = (paletteRgb8 && paletteRgb8[val]) || [255, 255, 255];
                r = rgb[0];
                g = rgb[1];
                b = rgb[2];
            }
            const baseX = dx + x * s;
            for (let sy = 0; sy < s; sy++) {
                const ty = baseY + sy;
                if (ty < 0 || ty >= imgH) continue;
                const dstRow = ty * imgW;
                for (let sx = 0; sx < s; sx++) {
                    const tx = baseX + sx;
                    if (tx < 0 || tx >= imgW) continue;
                    const o = (dstRow + tx) * 4;
                    rgba[o] = r;
                    rgba[o + 1] = g;
                    rgba[o + 2] = b;
                    rgba[o + 3] = 255;
                }
            }
        }
    }
}

function _fntvRenderGlyphRgba(glyph, summary, renderStyle, { includeCellBounds = false, transparentBg = true, bgRgb = [15, 17, 26] } = {}) {
    const w = includeCellBounds
        ? Math.max(1, Number(summary && summary.fontWidth) || 1, glyph ? glyph.width : 0)
        : Math.max(1, glyph ? glyph.width : 1);
    const h = includeCellBounds
        ? Math.max(1, Number(summary && summary.fontHeight) || 1, glyph ? (glyph.yOffset + glyph.height) : 0)
        : Math.max(1, glyph ? glyph.height : 1);
    const rgba = new Uint8ClampedArray(w * h * 4);
    if (!transparentBg) {
        for (let i = 0; i < rgba.length; i += 4) {
            rgba[i] = bgRgb[0];
            rgba[i + 1] = bgRgb[1];
            rgba[i + 2] = bgRgb[2];
            rgba[i + 3] = 255;
        }
    }
    if (glyph && glyph.width > 0 && glyph.height > 0) {
        _fntvBlitGlyphIntoRgba(rgba, w, h, glyph, 0, includeCellBounds ? glyph.yOffset : 0, renderStyle);
    }
    return { width: w, height: h, rgba };
}

function _fntvRenderTextRgba(text, summary, glyphCache, renderStyle, opts = {}) {
    const isUnicode = Boolean(summary && summary.isUnicode);
    const encoding = opts.encoding || 'cp437';
    const spacing = Number.isFinite(Number(opts.spacing)) ? Math.round(Number(opts.spacing)) : (isUnicode ? 1 : 0);
    const lineHeight = Math.max(4, Number(summary && summary.fontHeight) || 12);
    const lineGap = Math.max(2, Math.round(lineHeight * 0.25));
    const spaceAdv = (() => {
        const sp = glyphCache.get(0x20);
        if (sp && sp.width > 0) return sp.width;
        return Math.max(3, Math.round((Number(summary && summary.fontWidth) || 8) * 0.45));
    })();
    const useShadow = Boolean(opts.shadow);
    const shX = useShadow ? Math.max(-4, Math.min(4, Math.round(Number(opts.shadowX) || 0))) : 0;
    const shY = useShadow ? Math.max(-4, Math.min(4, Math.round(Number(opts.shadowY) || 0))) : 0;
    const shRgb = _fntvParseHexRgb(opts.shadowColor || '#000000', [0, 0, 0]);
    const pad = Math.max(6, Math.abs(shX) + 4, Math.abs(shY) + 4);
    const wrapPx = (opts.wrap && Number(opts.maxWidthPx) > pad * 2 + 16)
        ? Math.max(16, Math.floor(Number(opts.maxWidthPx)) - pad * 2)
        : 0;

    const rawLines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const layoutLines = [];

    const measureChar = (ch) => {
        const code = _fntvEncodeCharToCode(ch, isUnicode, encoding);
        const glyph = code !== null ? glyphCache.get(code) : null;
        if (ch === ' ') {
            return { glyph: glyph && glyph.width > 0 ? glyph : null, adv: spaceAdv };
        }
        if (glyph && glyph.width > 0) {
            return { glyph, adv: glyph.width };
        }
        return { glyph: null, adv: Math.max(3, Math.round(spaceAdv * 0.85)) };
    };

    for (let li = 0; li < rawLines.length; li++) {
        const lineStr = rawLines[li];
        if (lineStr.length === 0) {
            layoutLines.push({ items: [], width: 0 });
            continue;
        }
        let curItems = [];
        let curX = 0;
        const pushChar = (ch) => {
            const m = measureChar(ch);
            const nextX = curX + (curItems.length > 0 ? spacing : 0) + m.adv;
            if (wrapPx > 0 && curItems.length > 0 && nextX > wrapPx) {
                layoutLines.push({ items: curItems, width: curX });
                curItems = [];
                curX = 0;
            }
            const x = curItems.length > 0 ? curX + spacing : 0;
            curItems.push({ x, glyph: m.glyph });
            curX = x + m.adv;
        };

        if (wrapPx <= 0) {
            const chars = Array.from(lineStr);
            for (let ci = 0; ci < chars.length; ci++) pushChar(chars[ci]);
        } else {
            const tokens = lineStr.match(/(\s+|\S+)/g) || [];
            for (let ti = 0; ti < tokens.length; ti++) {
                const tok = tokens[ti];
                const isSpace = /^\s+$/.test(tok);
                const tokChars = Array.from(tok);
                let tokW = 0;
                for (let ci = 0; ci < tokChars.length; ci++) {
                    tokW += (ci > 0 ? spacing : 0) + measureChar(tokChars[ci]).adv;
                }
                if (isSpace) {
                    if (curItems.length === 0) continue;
                    const nextWithSpace = curX + spacing + tokW;
                    if (nextWithSpace > wrapPx) {
                        layoutLines.push({ items: curItems, width: curX });
                        curItems = [];
                        curX = 0;
                        continue;
                    }
                    for (let ci = 0; ci < tokChars.length; ci++) pushChar(tokChars[ci]);
                } else {
                    const needX = curItems.length > 0 ? curX + spacing + tokW : tokW;
                    if (curItems.length > 0 && needX > wrapPx && tokW <= wrapPx) {
                        layoutLines.push({ items: curItems, width: curX });
                        curItems = [];
                        curX = 0;
                    }
                    for (let ci = 0; ci < tokChars.length; ci++) pushChar(tokChars[ci]);
                }
            }
        }
        layoutLines.push({ items: curItems, width: curX });
    }

    let maxLineW = 16;
    for (let i = 0; i < layoutLines.length; i++) {
        if (layoutLines[i].width > maxLineW) maxLineW = layoutLines[i].width;
    }
    const totalW = Math.min(8192, Math.max(16, maxLineW + pad * 2));
    const totalH = Math.min(8192, Math.max(lineHeight + pad * 2, layoutLines.length * (lineHeight + lineGap) - lineGap + pad * 2));
    const rgba = new Uint8ClampedArray(totalW * totalH * 4);
    if (!opts.transparentBg) {
        const bg = _fntvParseHexRgb(opts.bgColor || '#0f111a', [15, 17, 26]);
        for (let i = 0; i < rgba.length; i += 4) {
            rgba[i] = bg[0];
            rgba[i + 1] = bg[1];
            rgba[i + 2] = bg[2];
            rgba[i + 3] = 255;
        }
    }

    if (useShadow && (shX !== 0 || shY !== 0)) {
        for (let li = 0; li < layoutLines.length; li++) {
            const baseY = pad + li * (lineHeight + lineGap);
            const items = layoutLines[li].items;
            for (let j = 0; j < items.length; j++) {
                const it = items[j];
                if (!it.glyph) continue;
                _fntvBlitGlyphIntoRgba(
                    rgba, totalW, totalH, it.glyph,
                    pad + it.x + shX, baseY + it.glyph.yOffset + shY,
                    renderStyle, shRgb
                );
            }
        }
    }

    for (let li = 0; li < layoutLines.length; li++) {
        const baseY = pad + li * (lineHeight + lineGap);
        const items = layoutLines[li].items;
        for (let j = 0; j < items.length; j++) {
            const it = items[j];
            if (!it.glyph) continue;
            _fntvBlitGlyphIntoRgba(
                rgba, totalW, totalH, it.glyph,
                pad + it.x, baseY + it.glyph.yOffset,
                renderStyle
            );
        }
    }

    return { width: totalW, height: totalH, rgba };
}

function _fntvRenderSheetRgba(glyphs, summary, renderStyle, { cols = 16, transparentBg = true, bgColor = '#0f111a' } = {}) {
    const list = Array.isArray(glyphs) ? glyphs : [];
    const safeCols = Math.max(1, Math.min(64, Math.floor(Number(cols) || 16)));
    const cellW = Math.max(4, Number(summary && summary.fontWidth) || 8);
    const cellH = Math.max(4, Number(summary && summary.fontHeight) || 12);
    const pad = 2;
    const strideW = cellW + pad * 2;
    const strideH = cellH + pad * 2;
    const count = Math.max(1, list.length);
    const rows = Math.ceil(count / safeCols);
    const imgW = Math.min(16384, safeCols * strideW);
    const imgH = Math.min(16384, rows * strideH);
    const rgba = new Uint8ClampedArray(imgW * imgH * 4);
    if (!transparentBg) {
        const bg = _fntvParseHexRgb(bgColor, [15, 17, 26]);
        for (let i = 0; i < rgba.length; i += 4) {
            rgba[i] = bg[0];
            rgba[i + 1] = bg[1];
            rgba[i + 2] = bg[2];
            rgba[i + 3] = 255;
        }
    }
    for (let i = 0; i < list.length; i++) {
        const g = list[i];
        if (!g || g.width <= 0 || g.height <= 0) continue;
        const c = i % safeCols;
        const r = Math.floor(i / safeCols);
        const dx = c * strideW + pad;
        const dy = r * strideH + pad + g.yOffset;
        if (dy >= imgH) break;
        _fntvBlitGlyphIntoRgba(rgba, imgW, imgH, g, dx, dy, renderStyle);
    }
    return { width: imgW, height: imgH, rgba };
}

function _fntvBuildDiffTriRgba(glyphA, glyphB, styleA, styleB) {
    const wA = glyphA ? glyphA.width : 0;
    const hA = glyphA ? (glyphA.yOffset + glyphA.height) : 0;
    const wB = glyphB ? glyphB.width : 0;
    const hB = glyphB ? (glyphB.yOffset + glyphB.height) : 0;
    const w = Math.max(1, wA, wB);
    const h = Math.max(1, hA, hB);
    const rgbaA = new Uint8ClampedArray(w * h * 4);
    const rgbaB = new Uint8ClampedArray(w * h * 4);
    const rgbaDiff = new Uint8ClampedArray(w * h * 4);

    if (glyphA) _fntvBlitGlyphIntoRgba(rgbaA, w, h, glyphA, 0, glyphA.yOffset, styleA);
    if (glyphB) _fntvBlitGlyphIntoRgba(rgbaB, w, h, glyphB, 0, glyphB.yOffset, styleB);

    const sampleIdx = (g, x, y) => {
        if (!g || x < 0 || x >= g.width) return 0;
        const gy = y - g.yOffset;
        if (gy < 0 || gy >= g.height) return 0;
        return g.pixels[gy * g.width + x] || 0;
    };

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const vA = sampleIdx(glyphA, x, y);
            const vB = sampleIdx(glyphB, x, y);
            if (vA === 0 && vB === 0) continue;
            const o = (y * w + x) * 4;
            if (vA === vB) {
                rgbaDiff[o] = rgbaA[o];
                rgbaDiff[o + 1] = rgbaA[o + 1];
                rgbaDiff[o + 2] = rgbaA[o + 2];
                rgbaDiff[o + 3] = 90;
            } else if (vA === 0 && vB > 0) {
                rgbaDiff[o] = 0;
                rgbaDiff[o + 1] = 255;
                rgbaDiff[o + 2] = 170;
                rgbaDiff[o + 3] = 255;
            } else if (vA > 0 && vB === 0) {
                rgbaDiff[o] = 255;
                rgbaDiff[o + 1] = 85;
                rgbaDiff[o + 2] = 119;
                rgbaDiff[o + 3] = 255;
            } else {
                rgbaDiff[o] = 236;
                rgbaDiff[o + 1] = 201;
                rgbaDiff[o + 2] = 75;
                rgbaDiff[o + 3] = 255;
            }
        }
    }
    return { width: w, height: h, rgbaA, rgbaB, rgbaDiff };
}

async function _fntvCopyRgbaAsPng(rgba, width, height) {
    if (!rgba || width <= 0 || height <= 0) return false;
    try {
        const tmp = document.createElement('canvas');
        tmp.width = width;
        tmp.height = height;
        const g = tmp.getContext('2d');
        g.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
        const blob = await new Promise((resolve) => tmp.toBlob(resolve, 'image/png'));
        if (!blob || !navigator.clipboard || typeof ClipboardItem === 'undefined') {
            showNotification(t('fnt_load_error'), 'error', 3200);
            return false;
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showNotification(t('fnt_copied_png_toast'), 'success', 2200);
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('fnt_load_error'), 'error', 3600);
        return false;
    }
}

async function _fntvCopyTextToClipboard(text) {
    const str = String(text ?? '');
    if (!str) return false;
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(str);
        } else {
            const ta = document.createElement('textarea');
            ta.value = str;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
        showNotification(t('fnt_copied_text_toast', { value: str }), 'success', 1800);
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('fnt_load_error'), 'error', 3000);
        return false;
    }
}

function _fntvTargetOriginLabel(target) {
    if (!target || typeof target !== 'object') return '';
    if (target.kind === 'mix') {
        const root = String(target.rootPath || '').split(/[\\/]/).filter(Boolean).pop() || 'MIX';
        return root;
    }
    if (target.kind === 'disk') {
        const parts = String(target.path || '').split(/[\\/]/).filter(Boolean);
        return parts.length >= 2 ? parts[parts.length - 2] : (parts[0] || '');
    }
    return '';
}

function _fntvLatinBaseChar(cp) {
    const map = {
        0x00C0: 0x41, 0x00C1: 0x41, 0x00C2: 0x41, 0x00C3: 0x41, 0x00C4: 0x41, 0x00C5: 0x41,
        0x00C7: 0x43, 0x00C8: 0x45, 0x00C9: 0x45, 0x00CA: 0x45, 0x00CB: 0x45,
        0x00CC: 0x49, 0x00CD: 0x49, 0x00CE: 0x49, 0x00CF: 0x49, 0x00D0: 0x44, 0x00D1: 0x4E,
        0x00D2: 0x4F, 0x00D3: 0x4F, 0x00D4: 0x4F, 0x00D5: 0x4F, 0x00D6: 0x4F, 0x00D8: 0x4F,
        0x00D9: 0x55, 0x00DA: 0x55, 0x00DB: 0x55, 0x00DC: 0x55, 0x00DD: 0x59,
        0x00E0: 0x61, 0x00E1: 0x61, 0x00E2: 0x61, 0x00E3: 0x61, 0x00E4: 0x61, 0x00E5: 0x61,
        0x00E7: 0x63, 0x00E8: 0x65, 0x00E9: 0x65, 0x00EA: 0x65, 0x00EB: 0x65,
        0x00EC: 0x69, 0x00ED: 0x69, 0x00EE: 0x69, 0x00EF: 0x69, 0x00F0: 0x64, 0x00F1: 0x6E,
        0x00F2: 0x6F, 0x00F3: 0x6F, 0x00F4: 0x6F, 0x00F5: 0x6F, 0x00F6: 0x6F, 0x00F8: 0x6F,
        0x00F9: 0x75, 0x00FA: 0x75, 0x00FB: 0x75, 0x00FC: 0x75, 0x00FD: 0x79, 0x00FF: 0x79,
        0x00A1: 0x21, 0x00BF: 0x3F
    };
    return map[cp] ?? null;
}

function _fntvParseGlyphCodeList(rawText, isUnicode, encoding) {
    const text = String(rawText || '').trim();
    if (!text) return [];
    const maxCode = isUnicode ? 0xFFFF : 0xFF;
    const out = new Set();
    const tokens = text.split(/[\s,;]+/).filter(Boolean);
    const parseOneHex = (tok) => {
        const m = tok.match(/^(?:U\+|0x)([0-9a-fA-F]{1,4})$/i);
        if (!m) return null;
        const n = parseInt(m[1], 16);
        return Number.isInteger(n) && n >= 0 && n <= maxCode ? n : null;
    };
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const rangeMatch = tok.match(/^(?:U\+|0x)?([0-9a-fA-F]{2,4})\s*[-–..]+\s*(?:U\+|0x)?([0-9a-fA-F]{2,4})$/i);
        if (rangeMatch && (/^(?:U\+|0x)/i.test(tok) || tok.includes('-') || tok.includes('..'))) {
            const a = parseInt(rangeMatch[1], 16);
            const b = parseInt(rangeMatch[2], 16);
            if (Number.isInteger(a) && Number.isInteger(b) && a <= b && b <= maxCode && (b - a) <= 2048) {
                for (let c = a; c <= b; c++) out.add(c);
                continue;
            }
        }
        const singleHex = parseOneHex(tok);
        if (singleHex !== null) {
            out.add(singleHex);
            continue;
        }
        const chars = Array.from(tok);
        for (let ci = 0; ci < chars.length; ci++) {
            const c = _fntvEncodeCharToCode(chars[ci], isUnicode, encoding);
            if (c !== null && c >= 0 && c <= maxCode) out.add(c);
        }
    }
    return Array.from(out).sort((a, b) => a - b);
}

function _fntvDrawRgbaToZoomCanvas(canvas, rgba, srcW, srcH, zoomPct, {
    showGrid = false,
    cellW = 0,
    cellH = 0,
    glyphW = 0,
    glyphH = 0,
    glyphY = 0,
    showBounds = false,
    bgColor = null,
    ghostGlyph = null,
    showAutoGuides = false,
    autoGuides = null
} = {}) {
    if (!canvas) return;
    const scale = Math.max(1, Math.round(Number(zoomPct) / 100));
    const drawW = Math.max(1, srcW * scale);
    const drawH = Math.max(1, srcH * scale);
    const dpr = getDevicePixelRatio();
    canvas.width = drawW;
    canvas.height = drawH;
    canvas.style.width = `${drawW / dpr}px`;
    canvas.style.height = `${drawH / dpr}px`;
    const g = canvas.getContext('2d');
    if (!g) return;
    g.imageSmoothingEnabled = false;
    g.clearRect(0, 0, drawW, drawH);
    if (bgColor) {
        g.fillStyle = bgColor;
        g.fillRect(0, 0, drawW, drawH);
    }
    // Optional translucent reference ghost (onion-skin) behind the active glyph
    if (ghostGlyph && ghostGlyph.width > 0 && ghostGlyph.height > 0 && ghostGlyph.pixels) {
        const gw = ghostGlyph.width;
        const gh = ghostGlyph.height;
        const gyOff = showBounds ? (ghostGlyph.yOffset || 0) : 0;
        g.save();
        g.fillStyle = 'rgba(0, 212, 255, 0.28)';
        for (let y = 0; y < gh; y++) {
            const ty = y + gyOff;
            if (ty < 0 || ty >= srcH) continue;
            const row = y * gw;
            for (let x = 0; x < gw && x < srcW; x++) {
                if (ghostGlyph.pixels[row + x]) {
                    g.fillRect(x * scale, ty * scale, scale, scale);
                }
            }
        }
        g.restore();
    }
    if (rgba && srcW > 0 && srcH > 0) {
        const tmp = document.createElement('canvas');
        tmp.width = srcW;
        tmp.height = srcH;
        const tg = tmp.getContext('2d');
        tg.putImageData(new ImageData(new Uint8ClampedArray(rgba), srcW, srcH), 0, 0);
        g.drawImage(tmp, 0, 0, srcW, srcH, 0, 0, drawW, drawH);
    }
    if (showGrid && scale >= 4) {
        g.fillStyle = 'rgba(255, 255, 255, 0.14)';
        for (let x = 1; x < srcW; x++) {
            g.fillRect(x * scale, 0, 1, drawH);
        }
        for (let y = 1; y < srcH; y++) {
            g.fillRect(0, y * scale, drawW, 1);
        }
    }
    if (showAutoGuides && autoGuides && scale >= 2) {
        const yBaseOff = showBounds ? 0 : (glyphY || 0);
        const guideSpecs = [
            [autoGuides.capTop, 'rgba(99, 179, 237, 0.78)'],
            [autoGuides.xTop, 'rgba(183, 148, 244, 0.72)'],
            [autoGuides.baseline, 'rgba(246, 173, 85, 0.92)'],
            [autoGuides.descenderBottom, 'rgba(252, 129, 129, 0.72)']
        ];
        g.save();
        g.lineWidth = 1;
        g.setLineDash([4, 3]);
        for (let i = 0; i < guideSpecs.length; i++) {
            const [rowVal, color] = guideSpecs[i];
            if (rowVal === null || rowVal === undefined) continue;
            const relY = Number(rowVal) - yBaseOff;
            if (relY < 0 || relY > srcH) continue;
            const py = Math.max(0.5, Math.min(drawH - 0.5, relY * scale + 0.5));
            g.strokeStyle = color;
            g.beginPath();
            g.moveTo(0, py);
            g.lineTo(drawW, py);
            g.stroke();
        }
        g.restore();
    }
    if (showBounds && cellW > 0 && cellH > 0) {
        g.save();
        // Dashed neutral frame for the global maximum font cell
        g.strokeStyle = 'rgba(160, 174, 192, 0.72)';
        g.lineWidth = 1;
        g.setLineDash([4, 3]);
        g.strokeRect(0.5, 0.5, Math.min(drawW - 1, cellW * scale - 1), Math.min(drawH - 1, cellH * scale - 1));
        // Solid accent frame tightly fitted around the glyph's own dimensions and vertical offset
        if (glyphW > 0 && glyphH > 0) {
            g.setLineDash([]);
            g.strokeStyle = 'rgba(0, 255, 170, 0.92)';
            g.lineWidth = 1.5;
            const gx = 0.75;
            const gy = Math.max(0.75, glyphY * scale + 0.75);
            const gw = Math.max(1, Math.min(drawW - 1.5, glyphW * scale - 1.5));
            const gh = Math.max(1, Math.min(drawH - gy - 0.75, glyphH * scale - 1.5));
            g.strokeRect(gx, gy, gw, gh);
        }
        g.restore();
    }
    snapElementToPixel(canvas);
    requestAnimationFrame(() => snapElementToPixel(canvas));
}

/* ==========================================================================
   EXPORT PNG MODAL (SHEET OR TEXT PREVIEW)
   ========================================================================== */

function _fntvShowExportPngDialog({
    title,
    defaultFileName,
    isSheet = false,
    defaultDestLocation = null,
    partnerLocation = null
}) {
    const safeDest = (defaultDestLocation && !isBagLocation(defaultDestLocation))
        ? cloneLocation(defaultDestLocation)
        : (defaultDestLocation && defaultDestLocation.parent ? cloneLocation(defaultDestLocation.parent) : null);
    const safePartner = (partnerLocation && !isBagLocation(partnerLocation)) ? cloneLocation(partnerLocation) : null;
    const saved = getDialogPref('fntExport', {
        cols: 16,
        transparentBg: true,
        conflictPolicy: 'rename'
    });

    const dialog = _dlgMountDialog({
        title,
        bodyHtml: `
            ${isSheet ? `
                <div class="form-row">
                    <label class="form-label" for="fntvExpCols">${escapeHtml(t('fnt_export_cols'))}</label>
                    <div class="form-control">
                        <input type="number" id="fntvExpCols" class="input-dark mono" min="4" max="64" step="1" value="${Math.max(4, Math.min(64, Math.floor(Number(saved.cols) || 16)))}">
                    </div>
                </div>
            ` : ''}
            <label class="checkbox-row" style="margin-bottom:8px;">
                <input type="checkbox" id="fntvExpTransp"${saved.transparentBg ? ' checked' : ''}>
                <span>${escapeHtml(t('fnt_export_bg_transparent'))}</span>
            </label>
            <div class="form-row">
                <label class="form-label" for="fntvExpName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="fntvExpName" class="input-dark mono" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${_dlgRenderDestPickerHtml('fntvExp', safeDest, safePartner)}
            <div class="form-row">
                <label class="form-label" for="fntvExpConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="fntvExpConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">
                        <option value="rename"${saved.conflictPolicy === 'rename' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_rename'))}</option>
                        <option value="overwrite"${saved.conflictPolicy === 'overwrite' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_overwrite'))}</option>
                        <option value="skip"${saved.conflictPolicy === 'skip' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_skip'))}</option>
                    </select>
                </div>
            </div>
            <div class="dialog-error-msg" id="fntvExpErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('vxl_btn_export'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const colsInput = dialog.querySelector('#fntvExpCols');
        const transpChk = dialog.querySelector('#fntvExpTransp');
        const nameInput = dialog.querySelector('#fntvExpName');
        const conflictSel = dialog.querySelector('#fntvExpConflict');
        const errEl = dialog.querySelector('#fntvExpErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        let getDest = () => safeDest;

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (isBagLocation(destLoc)) {
                errEl.textContent = t('txted_bag_readonly_banner');
                btnOk.disabled = true;
                return false;
            }
            let fileName = String(nameInput.value || '').trim();
            if (fileName && !/\.png$/i.test(fileName)) fileName += '.png';
            const nameErr = _dlgValidateFileName(fileName, { isMixEntry: isMixLocation(destLoc) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        getDest = _dlgBindDestPicker(dialog, 'fntvExp', safeDest, safePartner, validate);
        nameInput.addEventListener('input', validate);
        if (colsInput) colsInput.addEventListener('input', validate);

        const submit = () => {
            if (!validate()) return;
            let fileName = String(nameInput.value || '').trim();
            if (!/\.png$/i.test(fileName)) fileName += '.png';
            const cols = colsInput ? Math.max(4, Math.min(64, Math.floor(Number(colsInput.value) || 16))) : 16;
            const transparentBg = Boolean(transpChk && transpChk.checked);
            const conflictPolicy = conflictSel ? conflictSel.value : 'rename';
            saveDialogPref('fntExport', { cols, transparentBg, conflictPolicy });
            finish({
                cols,
                transparentBg,
                fileName,
                destLocation: getDest(),
                conflictPolicy
            });
        };

        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        validate();
    });
}

/* ==========================================================================
   EDITING MODALS (SAVE AS, ADD GLYPHS, BATCH PARAMS, CSF/LANGUAGE COVERAGE)
   ========================================================================== */

function _fntvShowSaveAsDialog({
    defaultFileName = 'font.fnt',
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const safeDest = defaultDestLocation ? cloneLocation(defaultDestLocation) : null;
    const safePartner = partnerLocation ? cloneLocation(partnerLocation) : null;
    const saved = getDialogPref('fntSaveAs', { conflictPolicy: 'overwrite' });

    const dialog = _dlgMountDialog({
        title: t('fnt_save_as_dlg_title'),
        iconHtml: ICONS.download,
        widthPx: 500,
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="fntvSaveName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="fntvSaveName" class="input-dark mono" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${_dlgRenderDestPickerHtml('fntvSave', safeDest, safePartner)}
            <div class="form-row">
                <label class="form-label" for="fntvSaveConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="fntvSaveConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">
                        <option value="overwrite"${saved.conflictPolicy === 'overwrite' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_overwrite'))}</option>
                        <option value="rename"${saved.conflictPolicy === 'rename' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_rename'))}</option>
                        <option value="skip"${saved.conflictPolicy === 'skip' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_skip'))}</option>
                    </select>
                </div>
            </div>
            <div class="dialog-error-msg" id="fntvSaveErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('fnt_btn_save'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const nameInput = dialog.querySelector('#fntvSaveName');
        const conflictSel = dialog.querySelector('#fntvSaveConflict');
        const errEl = dialog.querySelector('#fntvSaveErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        let getDest = () => safeDest;

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (isBagLocation(destLoc)) {
                errEl.textContent = t('txted_bag_readonly_banner');
                btnOk.disabled = true;
                return false;
            }
            let fileName = String(nameInput.value || '').trim();
            if (fileName && !/\.fnt$/i.test(fileName)) fileName += '.fnt';
            const nameErr = _dlgValidateFileName(fileName, { isMixEntry: isMixLocation(destLoc) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        getDest = _dlgBindDestPicker(dialog, 'fntvSave', safeDest, safePartner, validate);
        nameInput.addEventListener('input', validate);

        const submit = () => {
            if (!validate()) return;
            let fileName = String(nameInput.value || '').trim();
            if (!/\.fnt$/i.test(fileName)) fileName += '.fnt';
            const conflictPolicy = conflictSel ? conflictSel.value : 'overwrite';
            saveDialogPref('fntSaveAs', { conflictPolicy });
            finish({ fileName, destLocation: getDest(), conflictPolicy });
        };

        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        validate();
    });
}

function _fntvShowAddGlyphsDialog({ isUnicode = true, encoding = 'cp437', defaultWidth = 8 } = {}) {
    const dialog = _dlgMountDialog({
        title: t('fnt_add_glyphs_title'),
        iconHtml: ICONS.plus,
        widthPx: 460,
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="fntvAddInput">${escapeHtml(t('fnt_add_glyphs_input_label'))}</label>
                <div class="form-control">
                    <textarea id="fntvAddInput" class="input-dark mono fnt-dlg-textarea" rows="3" placeholder="${escapeHtml(t('fnt_add_glyphs_placeholder'))}" spellcheck="false"></textarea>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="fntvAddWidth">${escapeHtml(t('fnt_add_glyphs_width_label'))}</label>
                <div class="form-control">
                    <input type="number" id="fntvAddWidth" class="input-dark mono" min="1" max="255" step="1" value="${Math.max(1, Math.min(255, Number(defaultWidth) || 8))}">
                </div>
            </div>
            <label class="dialog-check-row">
                <input type="checkbox" id="fntvAddPrefill" checked>
                <span>${escapeHtml(t('fnt_add_glyphs_prefill_base'))}</span>
            </label>
            <label class="dialog-check-row">
                <input type="checkbox" id="fntvAddOverwrite">
                <span>${escapeHtml(t('fnt_add_glyphs_overwrite'))}</span>
            </label>
            <div class="fnt-dlg-hint" id="fntvAddPreview"></div>
            <div class="dialog-error-msg" id="fntvAddErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('fnt_btn_add_glyphs'))}</button>
        `
    });
    enhanceNumberSteppers(dialog);

    return _dlgRunModal(dialog, null, (finish) => {
        const inputEl = dialog.querySelector('#fntvAddInput');
        const widthEl = dialog.querySelector('#fntvAddWidth');
        const prefillEl = dialog.querySelector('#fntvAddPrefill');
        const overwriteEl = dialog.querySelector('#fntvAddOverwrite');
        const previewEl = dialog.querySelector('#fntvAddPreview');
        const errEl = dialog.querySelector('#fntvAddErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const validate = () => {
            const codes = _fntvParseGlyphCodeList(inputEl.value, isUnicode, encoding);
            if (codes.length === 0) {
                previewEl.textContent = '';
                errEl.textContent = t('fnt_add_glyphs_empty_err');
                btnOk.disabled = true;
                return null;
            }
            errEl.textContent = '';
            const sample = codes.slice(0, 12).map((c) => _fntvFormatCodeLabel(c, isUnicode)).join(', ');
            previewEl.textContent = t('fnt_add_glyphs_count_preview', {
                count: codes.length,
                sample: codes.length > 12 ? `${sample}…` : sample
            });
            btnOk.disabled = false;
            return codes;
        };

        inputEl.addEventListener('input', validate);
        btnOk.addEventListener('click', () => {
            const codes = validate();
            if (!codes) return;
            finish({
                codes,
                defaultWidth: Math.max(1, Math.min(255, Math.round(Number(widthEl.value) || defaultWidth || 8))),
                prefillBase: Boolean(prefillEl && prefillEl.checked),
                overwriteExisting: Boolean(overwriteEl && overwriteEl.checked)
            });
        });
        btnCancel.addEventListener('click', () => finish(null));
        validate();
    });
}

function _fntvShowFixedWidthDialog({ defaultWidth = 8 } = {}) {
    const dialog = _dlgMountDialog({
        title: t('fnt_batch_fixed_width_title'),
        iconHtml: ICONS.resize,
        widthPx: 380,
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="fntvFwVal">${escapeHtml(t('fnt_edit_width'))}</label>
                <div class="form-control">
                    <input type="number" id="fntvFwVal" class="input-dark mono" min="1" max="255" step="1" value="${Math.max(1, Math.min(255, Number(defaultWidth) || 8))}">
                </div>
            </div>
            <label class="dialog-check-row">
                <input type="checkbox" id="fntvFwCenter" checked>
                <span>${escapeHtml(t('fnt_batch_center_after'))}</span>
            </label>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_btn_apply'))}</button>
        `
    });
    enhanceNumberSteppers(dialog);

    return _dlgRunModal(dialog, null, (finish) => {
        const valEl = dialog.querySelector('#fntvFwVal');
        const centerEl = dialog.querySelector('#fntvFwCenter');
        dialog.querySelector('#dlgBtnOk').addEventListener('click', () => {
            finish({
                width: Math.max(1, Math.min(255, Math.round(Number(valEl.value) || 8))),
                center: Boolean(centerEl && centerEl.checked)
            });
        });
        dialog.querySelector('#dlgBtnCancel').addEventListener('click', () => finish(null));
    });
}

function _fntvShowReplaceColorDialog({ bpp = 4, paletteRgb8 = null } = {}) {
    const maxIdx = bpp <= 4 ? 15 : 255;
    const dialog = _dlgMountDialog({
        title: t('fnt_batch_replace_color_title'),
        iconHtml: ICONS.palette,
        widthPx: 390,
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="fntvRcFrom">${escapeHtml(t('fnt_batch_color_from'))}</label>
                <div class="form-control fnt-rc-row">
                    <span class="fnt-color-chip" id="fntvRcFromChip"></span>
                    <input type="number" id="fntvRcFrom" class="input-dark mono" min="0" max="${maxIdx}" step="1" value="1">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="fntvRcTo">${escapeHtml(t('fnt_batch_color_to'))}</label>
                <div class="form-control fnt-rc-row">
                    <span class="fnt-color-chip" id="fntvRcToChip"></span>
                    <input type="number" id="fntvRcTo" class="input-dark mono" min="0" max="${maxIdx}" step="1" value="${Math.min(15, maxIdx)}">
                </div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_btn_apply'))}</button>
        `
    });
    enhanceNumberSteppers(dialog);

    return _dlgRunModal(dialog, null, (finish) => {
        const fromEl = dialog.querySelector('#fntvRcFrom');
        const toEl = dialog.querySelector('#fntvRcTo');
        const fromChip = dialog.querySelector('#fntvRcFromChip');
        const toChip = dialog.querySelector('#fntvRcToChip');
        const syncChips = () => {
            const fIdx = Math.max(0, Math.min(maxIdx, Math.round(Number(fromEl.value) || 0)));
            const tIdx = Math.max(0, Math.min(maxIdx, Math.round(Number(toEl.value) || 0)));
            const fRgb = (paletteRgb8 && paletteRgb8[fIdx]) || [255, 255, 255];
            const tRgb = (paletteRgb8 && paletteRgb8[tIdx]) || [255, 255, 255];
            if (fromChip) fromChip.style.background = `rgb(${fRgb[0]},${fRgb[1]},${fRgb[2]})`;
            if (toChip) toChip.style.background = `rgb(${tRgb[0]},${tRgb[1]},${tRgb[2]})`;
        };
        fromEl.addEventListener('input', syncChips);
        toEl.addEventListener('input', syncChips);
        syncChips();
        dialog.querySelector('#dlgBtnOk').addEventListener('click', () => {
            finish({
                fromIndex: Math.max(0, Math.min(maxIdx, Math.round(Number(fromEl.value) || 0))),
                toIndex: Math.max(0, Math.min(maxIdx, Math.round(Number(toEl.value) || 0)))
            });
        });
        dialog.querySelector('#dlgBtnCancel').addEventListener('click', () => finish(null));
    });
}

function _fntvCollectPaneCsfCandidates(pane) {
    const out = [];
    const seen = new Set();
    const addFromPane = (p, originTag) => {
        if (!p || !p.location || !Array.isArray(p.entries)) return;
        for (let i = 0; i < p.entries.length; i++) {
            const e = p.entries[i];
            if (!e || e.isDir) continue;
            const nm = String(e.name || '');
            if (!nm.toLowerCase().endsWith('.csf') && String(e.fileType || '').toUpperCase() !== 'CSF') continue;
            const target = _fntvBuildTarget(p, e);
            const key = _fntvTargetKey(target);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push({
                key,
                name: nm,
                label: originTag ? `${nm} (${originTag})` : nm,
                target
            });
        }
    };
    addFromPane(pane, '');
    const partner = pane ? getPartnerPane(pane) : null;
    if (partner && partner !== pane) {
        addFromPane(partner, partner.location && partner.location.kind === 'mix' ? 'MIX' : 'Pane');
    }
    return out;
}

function _fntvShowCoverageDialog({
    sessionId,
    compareSessionId = null,
    compareName = '',
    pane = null,
    isUnicode = true,
    encoding = 'cp437'
} = {}) {
    const csfCandidates = _fntvCollectPaneCsfCandidates(pane);
    const defaultMode = csfCandidates.length > 0 ? 'csf' : 'preset';
    const csfOptionsHtml = csfCandidates.length > 0
        ? csfCandidates.map((c, idx) => `<option value="${idx}">${escapeHtml(c.label)}</option>`).join('')
        : `<option value="">${escapeHtml(t('fnt_cov_csf_empty'))}</option>`;

    const dialog = _dlgMountDialog({
        title: t('fnt_cov_dlg_title'),
        iconHtml: ICONS.csf,
        widthPx: 620,
        bodyHtml: `
            <div class="fnt-cov-mode-tabs">
                <button type="button" class="fnt-tab-btn${defaultMode === 'preset' ? ' active' : ''}" data-cov-mode="preset">${escapeHtml(t('fnt_cov_tab_preset'))}</button>
                <button type="button" class="fnt-tab-btn${defaultMode === 'csf' ? ' active' : ''}" data-cov-mode="csf">${escapeHtml(t('fnt_cov_tab_csf'))}</button>
                <button type="button" class="fnt-tab-btn" data-cov-mode="text">${escapeHtml(t('fnt_cov_tab_text'))}</button>
            </div>
            <div class="fnt-cov-source-pane" data-cov-pane="preset"${defaultMode === 'preset' ? '' : ' hidden'}>
                <div class="form-row">
                    <label class="form-label" for="fntvCovPreset">${escapeHtml(t('fnt_cov_preset_label'))}</label>
                    <div class="form-control">
                        <select id="fntvCovPreset" class="select-dark">
                            <option value="es">${escapeHtml(t('fnt_cov_preset_es'))}</option>
                            <option value="fr">${escapeHtml(t('fnt_cov_preset_fr'))}</option>
                            <option value="de">${escapeHtml(t('fnt_cov_preset_de'))}</option>
                            <option value="pt">${escapeHtml(t('fnt_cov_preset_pt'))}</option>
                            <option value="it">${escapeHtml(t('fnt_cov_preset_it'))}</option>
                            <option value="pl">${escapeHtml(t('fnt_cov_preset_pl'))}</option>
                            <option value="ru">${escapeHtml(t('fnt_cov_preset_ru'))}</option>
                            <option value="digits_ui">${escapeHtml(t('fnt_cov_preset_digits'))}</option>
                        </select>
                    </div>
                </div>
            </div>
            <div class="fnt-cov-source-pane" data-cov-pane="csf"${defaultMode === 'csf' ? '' : ' hidden'}>
                <div class="fnt-cov-csf-row">
                    <select id="fntvCovCsfSel" class="select-dark">${csfOptionsHtml}</select>
                    <button type="button" class="btn" id="fntvCovBrowseCsf">${ICONS.folder}<span>${escapeHtml(t('fnt_cov_browse_csf'))}</span></button>
                </div>
                <div class="fnt-dlg-hint" id="fntvCovCsfPath"></div>
            </div>
            <div class="fnt-cov-source-pane" data-cov-pane="text" hidden>
                <textarea id="fntvCovText" class="input-dark mono fnt-dlg-textarea" rows="3" placeholder="${escapeHtml(t('fnt_cov_text_placeholder'))}" spellcheck="false"></textarea>
            </div>
            <div class="fnt-cov-scan-row">
                <button type="button" class="btn btn-accent" id="fntvCovScanBtn">${ICONS.search}<span>${escapeHtml(t('fnt_cov_btn_scan'))}</span></button>
                <div class="fnt-cov-summary" id="fntvCovSummary"></div>
            </div>
            <div class="fnt-cov-results" id="fntvCovResults"></div>
            <div class="dialog-error-msg" id="fntvCovErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_close'))}</button>
            <button type="button" class="btn" id="fntvCovActWalk" disabled>${escapeHtml(t('fnt_cov_btn_walk'))}</button>
            <button type="button" class="btn" id="fntvCovActImportB" hidden>${escapeHtml(t('fnt_cov_btn_import_b', { count: 0 }))}</button>
            <button type="button" class="btn" id="fntvCovActAddBlank" disabled>${escapeHtml(t('fnt_cov_btn_add_blank'))}</button>
            <button type="button" class="btn btn-accent" id="fntvCovActAddBase" disabled>${escapeHtml(t('fnt_cov_btn_add_base'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        let mode = defaultMode;
        let pickedDiskCsf = null;
        let lastReport = null;

        const presetSel = dialog.querySelector('#fntvCovPreset');
        const csfSel = dialog.querySelector('#fntvCovCsfSel');
        const csfPathEl = dialog.querySelector('#fntvCovCsfPath');
        const textEl = dialog.querySelector('#fntvCovText');
        const scanBtn = dialog.querySelector('#fntvCovScanBtn');
        const summaryEl = dialog.querySelector('#fntvCovSummary');
        const resultsEl = dialog.querySelector('#fntvCovResults');
        const errEl = dialog.querySelector('#fntvCovErr');
        const btnWalk = dialog.querySelector('#fntvCovActWalk');
        const btnImportB = dialog.querySelector('#fntvCovActImportB');
        const btnAddBlank = dialog.querySelector('#fntvCovActAddBlank');
        const btnAddBase = dialog.querySelector('#fntvCovActAddBase');

        const getActionCodes = () => {
            if (!lastReport) return [];
            return [...(lastReport.missing || []), ...(lastReport.placeholder || [])];
        };

        const renderReport = (rep) => {
            lastReport = rep;
            const miss = Array.isArray(rep && rep.missing) ? rep.missing : [];
            const ph = Array.isArray(rep && rep.placeholder) ? rep.placeholder : [];
            const availB = Array.isArray(rep && rep.availableInCompare) ? rep.availableInCompare : [];
            const totalNeed = miss.length + ph.length;

            summaryEl.innerHTML = `
                <span class="fnt-meta-pill is-accent">${escapeHtml(t('fnt_cov_present_pill', { present: rep.presentCount || 0, total: rep.totalUnique || 0 }))}</span>
                <span class="fnt-meta-pill${miss.length > 0 ? ' is-warn' : ''}">${escapeHtml(t('fnt_cov_missing_pill', { count: miss.length }))}</span>
                ${ph.length > 0 ? `<span class="fnt-meta-pill is-warn">${escapeHtml(t('fnt_cov_placeholder_pill', { count: ph.length }))}</span>` : ''}
            `;

            btnWalk.disabled = totalNeed === 0;
            btnAddBlank.disabled = totalNeed === 0;
            btnAddBase.disabled = totalNeed === 0;
            if (compareSessionId && availB.length > 0) {
                btnImportB.hidden = false;
                btnImportB.textContent = t('fnt_cov_btn_import_b', { count: availB.length });
                btnImportB.title = compareName || '';
            } else {
                btnImportB.hidden = true;
            }

            if (totalNeed === 0) {
                resultsEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('fnt_cov_all_present'))}</div>`;
                return;
            }

            const renderChipSection = (title, codes, cls) => {
                if (codes.length === 0) return '';
                const shown = codes.slice(0, 180);
                const chips = shown.map((c) => {
                    const ch = _fntvDecodeCodePoint(c, isUnicode, encoding);
                    const lbl = ch ? `${ch} (${_fntvFormatCodeLabel(c, isUnicode)})` : _fntvFormatCodeLabel(c, isUnicode);
                    return `<button type="button" class="fnt-cov-chip ${cls}" data-cov-jump="${c}">${escapeHtml(lbl)}</button>`;
                }).join('');
                const more = codes.length > shown.length ? `<span class="fnt-meta-pill">+${codes.length - shown.length}</span>` : '';
                return `
                    <div class="fnt-cov-group">
                        <div class="fnt-cov-group-title">${escapeHtml(title)} (${codes.length})</div>
                        <div class="fnt-cov-chips">${chips}${more}</div>
                    </div>
                `;
            };

            resultsEl.innerHTML =
                renderChipSection(t('fnt_cov_group_missing'), miss, 'is-missing') +
                renderChipSection(t('fnt_cov_group_placeholder'), ph, 'is-placeholder');

            resultsEl.querySelectorAll('[data-cov-jump]').forEach((chip) => {
                chip.addEventListener('click', () => {
                    const cp = Number(chip.getAttribute('data-cov-jump'));
                    finish({ action: 'jump', code: cp, allCodes: getActionCodes() });
                });
            });
        };

        const runScan = async () => {
            errEl.textContent = '';
            let source = null;
            if (mode === 'preset') {
                source = { kind: 'preset', presetId: presetSel.value || 'es' };
            } else if (mode === 'text') {
                const txt = String(textEl.value || '').trim();
                if (!txt) {
                    errEl.textContent = t('fnt_cov_err_empty_text');
                    return;
                }
                source = { kind: 'text', text: txt };
            } else {
                let target = pickedDiskCsf;
                if (!target && csfSel && csfSel.value !== '') {
                    const cand = csfCandidates[Number(csfSel.value)];
                    if (cand) target = cand.target;
                }
                if (!target) {
                    errEl.textContent = t('fnt_cov_err_no_csf');
                    return;
                }
                source = { kind: 'csf', target };
            }
            scanBtn.disabled = true;
            resultsEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('fnt_loading'))}</div>`;
            try {
                const rep = await api.fntCheckCoverage({ sessionId, source, compareSessionId });
                renderReport(rep);
            } catch (err) {
                resultsEl.innerHTML = '';
                errEl.textContent = err && err.message ? err.message : t('fnt_load_error');
            } finally {
                scanBtn.disabled = false;
            }
        };

        dialog.querySelectorAll('[data-cov-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                mode = btn.getAttribute('data-cov-mode') || 'preset';
                dialog.querySelectorAll('[data-cov-mode]').forEach((b) => b.classList.toggle('active', b === btn));
                dialog.querySelectorAll('[data-cov-pane]').forEach((p) => {
                    p.hidden = p.getAttribute('data-cov-pane') !== mode;
                });
                if (mode === 'preset' || (mode === 'csf' && (pickedDiskCsf || csfCandidates.length > 0))) {
                    runScan();
                }
            });
        });
        presetSel.addEventListener('change', runScan);
        if (csfSel) {
            csfSel.addEventListener('change', () => {
                pickedDiskCsf = null;
                if (csfPathEl) csfPathEl.textContent = '';
                runScan();
            });
        }
        dialog.querySelector('#fntvCovBrowseCsf').addEventListener('click', async () => {
            try {
                const p = await api.pickFntFile({ kind: 'csf' });
                if (!p) return;
                pickedDiskCsf = { kind: 'disk', path: String(p) };
                if (csfPathEl) csfPathEl.textContent = String(p);
                runScan();
            } catch (err) {
                errEl.textContent = err && err.message ? err.message : t('fnt_load_error');
            }
        });
        scanBtn.addEventListener('click', runScan);
        btnWalk.addEventListener('click', () => finish({ action: 'walk', codes: getActionCodes() }));
        btnAddBlank.addEventListener('click', () => finish({ action: 'add', codes: getActionCodes(), prefillBase: false }));
        btnAddBase.addEventListener('click', () => finish({ action: 'add', codes: getActionCodes(), prefillBase: true }));
        btnImportB.addEventListener('click', () => finish({ action: 'importB', codes: (lastReport && lastReport.availableInCompare) || [] }));
        dialog.querySelector('#dlgBtnCancel').addEventListener('click', () => finish(null));

        runScan();
    });
}

/* ==========================================================================
   FORMAT CONVERSION & SYSTEM / TRUETYPE FONT RASTERIZATION MODALS
   ========================================================================== */

let _fntvCachedSystemFonts = null;
let _fntvFontFaceSeq = 0;

function _fntvPresetChars(presetId) {
    let ascii = '';
    for (let cp = 0x20; cp <= 0x7E; cp++) ascii += String.fromCharCode(cp);
    const fromCodes = (arr) => String.fromCharCode(...arr);
    switch (presetId) {
        case 'ascii':
            return ascii;
        case 'es':
            return ascii + fromCodes([
                0x00C1, 0x00C9, 0x00CD, 0x00D3, 0x00DA, 0x00DC, 0x00D1,
                0x00E1, 0x00E9, 0x00ED, 0x00F3, 0x00FA, 0x00FC, 0x00F1,
                0x00A1, 0x00BF, 0x00BA, 0x00AA, 0x20AC, 0x00AB, 0x00BB
            ]);
        case 'fr':
            return ascii + fromCodes([
                0x00C0, 0x00C2, 0x00C4, 0x00C6, 0x00C7, 0x00C8, 0x00C9, 0x00CA, 0x00CB,
                0x00CE, 0x00CF, 0x00D4, 0x00D6, 0x0152, 0x00D9, 0x00DB, 0x00DC, 0x0178,
                0x00E0, 0x00E2, 0x00E4, 0x00E6, 0x00E7, 0x00E8, 0x00E9, 0x00EA, 0x00EB,
                0x00EE, 0x00EF, 0x00F4, 0x00F6, 0x0153, 0x00F9, 0x00FB, 0x00FC, 0x00FF,
                0x20AC, 0x00AB, 0x00BB
            ]);
        case 'de':
            return ascii + fromCodes([
                0x00C4, 0x00D6, 0x00DC, 0x00E4, 0x00F6, 0x00FC, 0x00DF, 0x20AC, 0x201E, 0x201C
            ]);
        case 'pt':
            return ascii + fromCodes([
                0x00C1, 0x00C2, 0x00C3, 0x00C0, 0x00C7, 0x00C9, 0x00CA, 0x00CD, 0x00D3, 0x00D4, 0x00D5, 0x00DA,
                0x00E1, 0x00E2, 0x00E3, 0x00E0, 0x00E7, 0x00E9, 0x00EA, 0x00ED, 0x00F3, 0x00F4, 0x00F5, 0x00FA,
                0x00BA, 0x00AA, 0x20AC
            ]);
        case 'it':
            return ascii + fromCodes([
                0x00C0, 0x00C8, 0x00C9, 0x00CC, 0x00CD, 0x00CE, 0x00D2, 0x00D3, 0x00D9, 0x00DA,
                0x00E0, 0x00E8, 0x00E9, 0x00EC, 0x00ED, 0x00EE, 0x00F2, 0x00F3, 0x00F9, 0x00FA,
                0x20AC
            ]);
        case 'pl':
            return ascii + fromCodes([
                0x0104, 0x0106, 0x0118, 0x0141, 0x0143, 0x00D3, 0x015A, 0x0179, 0x017B,
                0x0105, 0x0107, 0x0119, 0x0142, 0x0144, 0x00F3, 0x015B, 0x017A, 0x017C
            ]);
        case 'ru': {
            let cyr = '';
            for (let cp = 0x0410; cp <= 0x044F; cp++) cyr += String.fromCharCode(cp);
            return ascii + cyr + fromCodes([0x0401, 0x0451, 0x2116, 0x00AB, 0x00BB]);
        }
        case 'digits_ui':
            return '0123456789$%+-:/.!,?()';
        default:
            return ascii;
    }
}

function _fntvBase64ToUint8(b64) {
    const bin = atob(String(b64 || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function _fntvRasterizeGlyphToBlock(offCtx, ch, code, opts) {
    const {
        fontSpec,
        targetH,
        maxW,
        baselineY,
        rightPad,
        isUnicode,
        bpp,
        renderMode,
        threshold,
        fgIndex,
        outlineEnabled,
        outlineIndex,
        rampStart,
        rampEnd
    } = opts;

    const canvasW = offCtx.canvas.width;
    const canvasH = offCtx.canvas.height;
    const originX = 24;
    offCtx.clearRect(0, 0, canvasW, canvasH);
    offCtx.font = fontSpec;
    offCtx.textBaseline = 'alphabetic';
    offCtx.textAlign = 'left';
    offCtx.fillStyle = '#ffffff';

    if (code === 0x20) {
        const spW = Math.max(2, Math.min(maxW, Math.round(offCtx.measureText(' ').width) || Math.max(3, Math.round(targetH * 0.35))));
        return {
            code,
            width: spW,
            height: isUnicode ? targetH : 0,
            yOffset: 0,
            pixels: new Uint8Array(isUnicode ? spW * targetH : 0)
        };
    }

    offCtx.fillText(ch, originX, baselineY);
    const scanH = Math.max(1, Math.min(canvasH, targetH));
    const img = offCtx.getImageData(0, 0, canvasW, scanH).data;
    const maxPalIdx = bpp <= 4 ? 15 : 255;
    const safeFg = Math.max(1, Math.min(maxPalIdx, Math.round(fgIndex) || 15));
    const safeOut = Math.max(1, Math.min(maxPalIdx, Math.round(outlineIndex) || 1));
    const safeRampA = Math.max(1, Math.min(maxPalIdx, Math.round(rampStart) || 1));
    const safeRampB = Math.max(1, Math.min(maxPalIdx, Math.round(rampEnd) || safeFg));

    const grid = new Uint8Array(canvasW * scanH);
    let minX = canvasW;
    let maxX = -1;
    let minY = scanH;
    let maxY = -1;

    for (let y = 0; y < scanH; y++) {
        const rowOff = y * canvasW;
        for (let x = 0; x < canvasW; x++) {
            const a = img[(rowOff + x) * 4 + 3];
            let val = 0;
            if (isUnicode) {
                if (a >= threshold) val = 1;
            } else if (renderMode === 'ramp') {
                if (a >= 24) {
                    const frac = (a - 24) / (255 - 24);
                    val = Math.max(1, Math.min(maxPalIdx, Math.round(safeRampA + frac * (safeRampB - safeRampA))));
                }
            } else if (a >= threshold) {
                val = safeFg;
            }
            if (val !== 0) {
                grid[rowOff + x] = val;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }

    if (maxX < minX || maxY < minY) {
        return null;
    }

    // Optional 1px dark/colored border around crisp WWFont glyphs
    if (!isUnicode && renderMode === 'crisp' && outlineEnabled && safeOut > 0) {
        const copy = new Uint8Array(grid);
        const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
        for (let y = Math.max(0, minY - 1); y <= Math.min(scanH - 1, maxY + 1); y++) {
            for (let x = Math.max(0, minX - 1); x <= Math.min(canvasW - 1, maxX + 1); x++) {
                const idx = y * canvasW + x;
                if (copy[idx] !== 0) continue;
                let nearInk = false;
                for (let d = 0; d < dirs.length; d++) {
                    const nx = x + dirs[d][0];
                    const ny = y + dirs[d][1];
                    if (nx >= 0 && nx < canvasW && ny >= 0 && ny < scanH && copy[ny * canvasW + nx] !== 0) {
                        nearInk = true;
                        break;
                    }
                }
                if (nearInk) {
                    grid[idx] = safeOut;
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }
    }

    const inkW = maxX - minX + 1;
    const outW = Math.max(1, Math.min(maxW, inkW + Math.max(0, Math.min(4, rightPad))));
    const outYStart = isUnicode ? 0 : minY;
    const outH = isUnicode ? scanH : Math.max(1, maxY - minY + 1);
    const outPx = new Uint8Array(outW * outH);
    const copyW = Math.min(inkW, outW);

    for (let y = 0; y < outH; y++) {
        const sy = outYStart + y;
        const srcRow = sy * canvasW;
        const dstRow = y * outW;
        for (let x = 0; x < copyW; x++) {
            outPx[dstRow + x] = grid[srcRow + minX + x];
        }
    }

    return {
        code,
        width: outW,
        height: outH,
        yOffset: isUnicode ? 0 : outYStart,
        pixels: outPx
    };
}

function _fntvShowConvertDialog({
    summary,
    currentEncoding = 'win1252',
    defaultFileName = 'converted.fnt',
    defaultDestLocation = null,
    partnerLocation = null,
    paletteRgb8 = null
} = {}) {
    const safeDest = defaultDestLocation ? cloneLocation(defaultDestLocation) : null;
    const safePartner = partnerLocation ? cloneLocation(partnerLocation) : null;
    const curFmt = (summary && summary.formatId) || 'bitfontUnicode';
    const allFormats = [
        { id: 'bitfontUnicode', label: t('fnt_fmt_bitfont_unicode'), suffix: '_ra2' },
        { id: 'wwfontV4', label: t('fnt_fmt_wwfont_v4'), suffix: '_ts' },
        { id: 'wwfontV3', label: t('fnt_fmt_wwfont_v3'), suffix: '_td' }
    ].filter((f) => f.id !== curFmt);

    const saved = getDialogPref('fntConvert', {
        targetFormat: allFormats[0].id,
        encoding: currentEncoding || 'win1252',
        fgIndex: 15,
        remapDepth: false,
        conflictPolicy: 'rename'
    });
    const initFmt = allFormats.some((f) => f.id === saved.targetFormat) ? saved.targetFormat : allFormats[0].id;
    const baseStem = String(defaultFileName || 'font.fnt').replace(/\.fnt$/i, '');
    const initSuffix = (allFormats.find((f) => f.id === initFmt) || allFormats[0]).suffix;
    const initFileName = `${baseStem}${initSuffix}.fnt`;

    const dialog = _dlgMountDialog({
        title: t('fnt_convert_dlg_title'),
        iconHtml: ICONS.refresh,
        widthPx: 520,
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="fntvConvFmt">${escapeHtml(t('fnt_convert_target_format'))}</label>
                <div class="form-control">
                    <select id="fntvConvFmt" class="select-dark">
                        ${allFormats.map((f) => `<option value="${f.id}"${f.id === initFmt ? ' selected' : ''}>${escapeHtml(f.label)}</option>`).join('')}
                    </select>
                </div>
            </div>
            <div class="form-row" id="fntvConvEncRow">
                <label class="form-label" for="fntvConvEnc">${escapeHtml(t('fnt_convert_encoding'))}</label>
                <div class="form-control">
                    <select id="fntvConvEnc" class="select-dark">
                        <option value="win1252"${saved.encoding === 'win1252' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_win1252'))}</option>
                        <option value="cp437"${saved.encoding === 'cp437' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_cp437'))}</option>
                        <option value="win1251"${saved.encoding === 'win1251' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_win1251'))}</option>
                        <option value="win1250"${saved.encoding === 'win1250' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_win1250'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row" id="fntvConvFgRow">
                <label class="form-label" for="fntvConvFg">${escapeHtml(t('fnt_convert_fg_index'))}</label>
                <div class="form-control fnt-rc-row">
                    <span class="fnt-color-chip" id="fntvConvFgChip"></span>
                    <input type="number" id="fntvConvFg" class="input-dark mono" min="1" max="255" step="1" value="${Math.max(1, Math.min(255, Number(saved.fgIndex) || 15))}">
                </div>
            </div>
            <label class="dialog-check-row" id="fntvConvRemapRow">
                <input type="checkbox" id="fntvConvRemap"${saved.remapDepth ? ' checked' : ''}>
                <span>${escapeHtml(t('fnt_convert_remap_depth'))}</span>
            </label>
            <div class="fnt-dlg-hint" id="fntvConvWarn" hidden></div>
            <div class="form-row">
                <label class="form-label" for="fntvConvName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="fntvConvName" class="input-dark mono" value="${escapeHtml(initFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${_dlgRenderDestPickerHtml('fntvConv', safeDest, safePartner)}
            <div class="form-row">
                <label class="form-label" for="fntvConvConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="fntvConvConflict" class="select-dark">
                        <option value="rename"${saved.conflictPolicy === 'rename' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_rename'))}</option>
                        <option value="overwrite"${saved.conflictPolicy === 'overwrite' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_overwrite'))}</option>
                        <option value="skip"${saved.conflictPolicy === 'skip' ? ' selected' : ''}>${escapeHtml(t('nfd_conflict_skip'))}</option>
                    </select>
                </div>
            </div>
            <div class="dialog-error-msg" id="fntvConvErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('fnt_convert_btn_run'))}</button>
        `
    });
    enhanceNumberSteppers(dialog);

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#fntvConvFmt');
        const encRow = dialog.querySelector('#fntvConvEncRow');
        const encSel = dialog.querySelector('#fntvConvEnc');
        const fgRow = dialog.querySelector('#fntvConvFgRow');
        const fgInp = dialog.querySelector('#fntvConvFg');
        const fgChip = dialog.querySelector('#fntvConvFgChip');
        const remapRow = dialog.querySelector('#fntvConvRemapRow');
        const remapChk = dialog.querySelector('#fntvConvRemap');
        const warnEl = dialog.querySelector('#fntvConvWarn');
        const nameInput = dialog.querySelector('#fntvConvName');
        const conflictSel = dialog.querySelector('#fntvConvConflict');
        const errEl = dialog.querySelector('#fntvConvErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        let getDest = () => safeDest;

        const syncChip = () => {
            const targetFmt = fmtSel.value;
            const maxIdx = targetFmt === 'wwfontV3' ? 15 : 255;
            fgInp.max = String(maxIdx);
            const idx = Math.max(1, Math.min(maxIdx, Math.round(Number(fgInp.value) || 15)));
            if (Number(fgInp.value) > maxIdx) fgInp.value = String(idx);
            const rgb = (paletteRgb8 && paletteRgb8[idx]) || [Math.min(255, idx * 17), Math.min(255, idx * 17), Math.min(255, idx * 17)];
            fgChip.style.background = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
        };

        const syncVisibility = () => {
            const targetFmt = fmtSel.value;
            const srcIsUni = curFmt === 'bitfontUnicode';
            const dstIsUni = targetFmt === 'bitfontUnicode';
            encRow.hidden = srcIsUni === dstIsUni;
            fgRow.hidden = !(srcIsUni && !dstIsUni);
            remapRow.hidden = srcIsUni || dstIsUni;
            if (srcIsUni && !dstIsUni) {
                warnEl.textContent = t('fnt_convert_warn_unicode_to_ansi');
                warnEl.hidden = false;
            } else if (curFmt === 'wwfontV4' && targetFmt === 'wwfontV3') {
                warnEl.textContent = t('fnt_convert_warn_v4_to_v3');
                warnEl.hidden = false;
            } else {
                warnEl.hidden = true;
            }
            syncChip();
        };

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (isBagLocation(destLoc)) {
                errEl.textContent = t('txted_bag_readonly_banner');
                btnOk.disabled = true;
                return false;
            }
            let fileName = String(nameInput.value || '').trim();
            if (fileName && !/\.fnt$/i.test(fileName)) fileName += '.fnt';
            const nameErr = _dlgValidateFileName(fileName, { isMixEntry: isMixLocation(destLoc) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        getDest = _dlgBindDestPicker(dialog, 'fntvConv', safeDest, safePartner, validate);
        fmtSel.addEventListener('change', () => {
            const nextInfo = allFormats.find((f) => f.id === fmtSel.value);
            if (nextInfo) {
                const curName = String(nameInput.value || '').trim();
                const stripped = curName.replace(/(_ra2|_ts|_td)?\.fnt$/i, '');
                if (stripped) nameInput.value = `${stripped}${nextInfo.suffix}.fnt`;
            }
            syncVisibility();
            validate();
        });
        fgInp.addEventListener('input', syncChip);
        nameInput.addEventListener('input', validate);

        const submit = () => {
            if (!validate()) return;
            let fileName = String(nameInput.value || '').trim();
            if (!/\.fnt$/i.test(fileName)) fileName += '.fnt';
            const targetFormat = fmtSel.value;
            const encoding = encSel.value || 'win1252';
            const maxIdx = targetFormat === 'wwfontV3' ? 15 : 255;
            const fgIndex = Math.max(1, Math.min(maxIdx, Math.round(Number(fgInp.value) || 15)));
            const remapDepth = Boolean(remapChk && remapChk.checked);
            const conflictPolicy = conflictSel ? conflictSel.value : 'rename';
            saveDialogPref('fntConvert', { targetFormat, encoding, fgIndex, remapDepth, conflictPolicy });
            finish({
                targetFormat,
                encoding,
                fgIndex,
                remapDepth,
                fileName,
                destLocation: getDest(),
                conflictPolicy
            });
        };

        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));
        syncVisibility();
        validate();
    });
}

function _fntvShowImportTtfDialog({
    sessionId,
    summary,
    pane,
    encoding = 'win1252',
    renderStyle,
    bgColor = '#0f111a'
} = {}) {
    const isUnicode = Boolean(summary && summary.isUnicode);
    const bpp = Number((summary && summary.bpp) || (isUnicode ? 1 : 4));
    const maxPalIdx = bpp <= 4 ? 15 : 255;
    const defaultSize = Math.max(8, Math.min(48, Number((summary && summary.fontHeight) || 16) - 2));
    const csfCandidates = _fntvCollectPaneCsfCandidates(pane);
    const saved = getDialogPref('fntImportTtf', {
        fontSize: defaultSize,
        bold: false,
        italic: false,
        yNudge: 0,
        rightPad: 1,
        alignGuides: true,
        threshold: 128,
        renderMode: 'crisp',
        fgIndex: Math.min(maxPalIdx, 15),
        outlineEnabled: false,
        outlineIndex: 1,
        rampStart: 1,
        rampEnd: Math.min(maxPalIdx, 15),
        charMode: 'preset',
        presetId: 'es',
        overwriteExisting: false
    });

    const dialog = _dlgMountDialog({
        title: t('fnt_ttf_dlg_title'),
        iconHtml: ICONS.font,
        widthPx: 660,
        bodyHtml: `
            <div class="fnt-ttf-layout">
                <div class="fnt-ttf-col">
                    <div class="fnt-cov-mode-tabs">
                        <button type="button" class="fnt-seg-btn active" data-ttf-src="system">${escapeHtml(t('fnt_ttf_source_system'))}</button>
                        <button type="button" class="fnt-seg-btn" data-ttf-src="file">${escapeHtml(t('fnt_ttf_source_file'))}</button>
                    </div>
                    <div data-ttf-src-pane="system">
                        <input type="text" id="fntvTtfFilter" class="input-dark" placeholder="${escapeHtml(t('fnt_ttf_filter_placeholder'))}" autocomplete="off" spellcheck="false" style="margin-bottom:6px;">
                        <select id="fntvTtfSysSel" class="select-dark" style="width:100%;"></select>
                    </div>
                    <div data-ttf-src-pane="file" hidden>
                        <div class="fnt-cov-csf-row">
                            <button type="button" class="media-btn" id="fntvTtfBrowse">${ICONS.folder}<span>${escapeHtml(t('fnt_ttf_browse_btn'))}</span></button>
                            <span class="fnt-dlg-hint" id="fntvTtfFileName" style="margin:0;">${escapeHtml(t('fnt_ttf_no_file'))}</span>
                        </div>
                    </div>

                    <div class="fnt-ttf-grid">
                        <label class="fnt-color-label">
                            <span>${escapeHtml(t('fnt_ttf_size_label'))}</span>
                            <input type="number" id="fntvTtfSize" class="input-dark mono" min="6" max="48" step="1" value="${Math.max(6, Math.min(48, Number(saved.fontSize) || defaultSize))}">
                        </label>
                        <label class="fnt-color-label">
                            <span>${escapeHtml(t('fnt_ttf_y_nudge'))}</span>
                            <input type="number" id="fntvTtfYNudge" class="input-dark mono" min="-20" max="20" step="1" value="${Math.max(-20, Math.min(20, Number(saved.yNudge) || 0))}">
                        </label>
                        <label class="fnt-color-label">
                            <span>${escapeHtml(t('fnt_autofit_pad'))}</span>
                            <input type="number" id="fntvTtfPad" class="input-dark mono" min="0" max="4" step="1" value="${Math.max(0, Math.min(4, Number(saved.rightPad) ?? 1))}">
                        </label>
                    </div>
                    <div class="fnt-ttf-checks">
                        <label class="fnt-check-label"><input type="checkbox" id="fntvTtfBold"${saved.bold ? ' checked' : ''}><span>${escapeHtml(t('fnt_ttf_bold'))}</span></label>
                        <label class="fnt-check-label"><input type="checkbox" id="fntvTtfItalic"${saved.italic ? ' checked' : ''}><span>${escapeHtml(t('fnt_ttf_italic'))}</span></label>
                        <label class="fnt-check-label"><input type="checkbox" id="fntvTtfAlign"${saved.alignGuides !== false ? ' checked' : ''}><span>${escapeHtml(t('fnt_ttf_align_guides'))}</span></label>
                    </div>

                    ${!isUnicode ? `
                    <div class="form-row" style="margin-top:4px;">
                        <label class="form-label" for="fntvTtfMode">${escapeHtml(t('fnt_ttf_render_mode'))}</label>
                        <div class="form-control">
                            <select id="fntvTtfMode" class="select-dark">
                                <option value="crisp"${saved.renderMode !== 'ramp' ? ' selected' : ''}>${escapeHtml(t('fnt_ttf_mode_crisp'))}</option>
                                <option value="ramp"${saved.renderMode === 'ramp' ? ' selected' : ''}>${escapeHtml(t('fnt_ttf_mode_ramp'))}</option>
                            </select>
                        </div>
                    </div>` : ''}

                    <div class="fnt-ttf-slider-row" id="fntvTtfThreshRow">
                        <span>${escapeHtml(t('fnt_ttf_threshold'))}</span>
                        <input type="range" id="fntvTtfThresh" min="16" max="240" step="4" value="${Math.max(16, Math.min(240, Number(saved.threshold) || 128))}">
                        <span class="mono" id="fntvTtfThreshVal">${Math.max(16, Math.min(240, Number(saved.threshold) || 128))}</span>
                    </div>

                    ${!isUnicode ? `
                    <div class="fnt-ttf-grid" id="fntvTtfCrispOpts">
                        <label class="fnt-color-label">
                            <span>${escapeHtml(t('fnt_convert_fg_index'))}</span>
                            <input type="number" id="fntvTtfFg" class="input-dark mono" min="1" max="${maxPalIdx}" step="1" value="${Math.max(1, Math.min(maxPalIdx, Number(saved.fgIndex) || 15))}">
                        </label>
                        <label class="fnt-check-label">
                            <input type="checkbox" id="fntvTtfOutline"${saved.outlineEnabled ? ' checked' : ''}>
                            <span>${escapeHtml(t('fnt_ttf_outline_enable'))}</span>
                        </label>
                        <label class="fnt-color-label">
                            <span>${escapeHtml(t('fnt_ttf_outline_index'))}</span>
                            <input type="number" id="fntvTtfOutIdx" class="input-dark mono" min="1" max="${maxPalIdx}" step="1" value="${Math.max(1, Math.min(maxPalIdx, Number(saved.outlineIndex) || 1))}">
                        </label>
                    </div>
                    <div class="fnt-ttf-grid" id="fntvTtfRampOpts" hidden>
                        <label class="fnt-color-label">
                            <span>${escapeHtml(t('fnt_ttf_ramp_start'))}</span>
                            <input type="number" id="fntvTtfRampA" class="input-dark mono" min="1" max="${maxPalIdx}" step="1" value="${Math.max(1, Math.min(maxPalIdx, Number(saved.rampStart) || 1))}">
                        </label>
                        <label class="fnt-color-label">
                            <span>${escapeHtml(t('fnt_ttf_ramp_end'))}</span>
                            <input type="number" id="fntvTtfRampB" class="input-dark mono" min="1" max="${maxPalIdx}" step="1" value="${Math.max(1, Math.min(maxPalIdx, Number(saved.rampEnd) || 15))}">
                        </label>
                    </div>` : ''}
                </div>

                <div class="fnt-ttf-col">
                    <div class="fnt-cov-group-title">${escapeHtml(t('fnt_ttf_chars_section'))}</div>
                    <div class="fnt-cov-mode-tabs">
                        <button type="button" class="fnt-seg-btn${saved.charMode !== 'csf' && saved.charMode !== 'text' ? ' active' : ''}" data-ttf-chars="preset">${escapeHtml(t('fnt_cov_tab_preset'))}</button>
                        <button type="button" class="fnt-seg-btn${saved.charMode === 'csf' ? ' active' : ''}" data-ttf-chars="csf">${escapeHtml(t('fnt_cov_tab_csf'))}</button>
                        <button type="button" class="fnt-seg-btn${saved.charMode === 'text' ? ' active' : ''}" data-ttf-chars="text">${escapeHtml(t('fnt_cov_tab_text'))}</button>
                    </div>
                    <div data-ttf-chars-pane="preset"${saved.charMode === 'csf' || saved.charMode === 'text' ? ' hidden' : ''}>
                        <select id="fntvTtfPreset" class="select-dark" style="width:100%;">
                            <option value="ascii"${saved.presetId === 'ascii' ? ' selected' : ''}>${escapeHtml(t('fnt_ttf_preset_ascii'))}</option>
                            <option value="es"${saved.presetId === 'es' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_es'))}</option>
                            <option value="fr"${saved.presetId === 'fr' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_fr'))}</option>
                            <option value="de"${saved.presetId === 'de' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_de'))}</option>
                            <option value="pt"${saved.presetId === 'pt' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_pt'))}</option>
                            <option value="it"${saved.presetId === 'it' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_it'))}</option>
                            <option value="pl"${saved.presetId === 'pl' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_pl'))}</option>
                            <option value="ru"${saved.presetId === 'ru' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_ru'))}</option>
                            <option value="digits_ui"${saved.presetId === 'digits_ui' ? ' selected' : ''}>${escapeHtml(t('fnt_cov_preset_digits'))}</option>
                        </select>
                    </div>
                    <div data-ttf-chars-pane="csf"${saved.charMode !== 'csf' ? ' hidden' : ''}>
                        <div class="fnt-cov-csf-row">
                            <select id="fntvTtfCsfSel" class="select-dark">
                                ${csfCandidates.length === 0
                                    ? `<option value="">${escapeHtml(t('fnt_cov_csf_empty'))}</option>`
                                    : csfCandidates.map((c, i) => `<option value="${i}">${escapeHtml(c.label)}</option>`).join('')}
                            </select>
                            <button type="button" class="media-btn" id="fntvTtfBrowseCsf">${ICONS.folder}<span>${escapeHtml(t('fnt_cov_browse_csf'))}</span></button>
                        </div>
                        <div class="fnt-dlg-hint" id="fntvTtfCsfHint"></div>
                    </div>
                    <div data-ttf-chars-pane="text"${saved.charMode !== 'text' ? ' hidden' : ''}>
                        <textarea id="fntvTtfText" class="input-dark mono fnt-dlg-textarea" rows="3" placeholder="${escapeHtml(t('fnt_add_glyphs_placeholder'))}" spellcheck="false"></textarea>
                    </div>
                    <label class="dialog-check-row" style="margin-top:6px;">
                        <input type="checkbox" id="fntvTtfOverwrite"${saved.overwriteExisting ? ' checked' : ''}>
                        <span>${escapeHtml(t('fnt_add_glyphs_overwrite'))}</span>
                    </label>

                    <div class="fnt-cov-group-title" style="margin-top:8px;">${escapeHtml(t('fnt_ttf_preview_label'))}</div>
                    <div class="fnt-ttf-preview-pair">
                        <div class="fnt-ttf-preview-strip"><canvas id="fntvTtfPvStrip"></canvas></div>
                        <div class="fnt-ttf-preview-zoom"><canvas id="fntvTtfPvZoom"></canvas></div>
                    </div>
                    <div class="fnt-dlg-hint" id="fntvTtfCountHint"></div>
                </div>
            </div>
            <div class="dialog-error-msg" id="fntvTtfErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('fnt_ttf_btn_import'))}</button>
        `
    });
    enhanceNumberSteppers(dialog);

    return _dlgRunModal(dialog, null, (finish) => {
        const filterInp = dialog.querySelector('#fntvTtfFilter');
        const sysSel = dialog.querySelector('#fntvTtfSysSel');
        const browseBtn = dialog.querySelector('#fntvTtfBrowse');
        const fileNameEl = dialog.querySelector('#fntvTtfFileName');
        const sizeInp = dialog.querySelector('#fntvTtfSize');
        const yNudgeInp = dialog.querySelector('#fntvTtfYNudge');
        const padInp = dialog.querySelector('#fntvTtfPad');
        const boldChk = dialog.querySelector('#fntvTtfBold');
        const italicChk = dialog.querySelector('#fntvTtfItalic');
        const alignChk = dialog.querySelector('#fntvTtfAlign');
        const modeSel = dialog.querySelector('#fntvTtfMode');
        const threshRow = dialog.querySelector('#fntvTtfThreshRow');
        const threshInp = dialog.querySelector('#fntvTtfThresh');
        const threshValEl = dialog.querySelector('#fntvTtfThreshVal');
        const crispOpts = dialog.querySelector('#fntvTtfCrispOpts');
        const rampOpts = dialog.querySelector('#fntvTtfRampOpts');
        const fgInp = dialog.querySelector('#fntvTtfFg');
        const outlineChk = dialog.querySelector('#fntvTtfOutline');
        const outIdxInp = dialog.querySelector('#fntvTtfOutIdx');
        const rampAInp = dialog.querySelector('#fntvTtfRampA');
        const rampBInp = dialog.querySelector('#fntvTtfRampB');
        const presetSel = dialog.querySelector('#fntvTtfPreset');
        const csfSel = dialog.querySelector('#fntvTtfCsfSel');
        const browseCsfBtn = dialog.querySelector('#fntvTtfBrowseCsf');
        const csfHintEl = dialog.querySelector('#fntvTtfCsfHint');
        const textEl = dialog.querySelector('#fntvTtfText');
        const overwriteChk = dialog.querySelector('#fntvTtfOverwrite');
        const pvStrip = dialog.querySelector('#fntvTtfPvStrip');
        const pvZoom = dialog.querySelector('#fntvTtfPvZoom');
        const countHintEl = dialog.querySelector('#fntvTtfCountHint');
        const errEl = dialog.querySelector('#fntvTtfErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let srcMode = 'system';
        let charMode = (saved.charMode === 'csf' || saved.charMode === 'text') ? saved.charMode : 'preset';
        let allSysFonts = [];
        let activeLoadedFace = null;
        let activeFontCssFamily = 'sans-serif';
        let hasValidFont = false;
        let pickedDiskCsf = null;
        let csfResolvedCodes = [];
        let alive = true;

        const offCanvas = document.createElement('canvas');
        offCanvas.width = 192;
        offCanvas.height = 192;
        const offCtx = offCanvas.getContext('2d', { willReadFrequently: true });

        const releaseFace = () => {
            if (activeLoadedFace && document.fonts) {
                try { document.fonts.delete(activeLoadedFace); } catch (_) {}
            }
            activeLoadedFace = null;
        };

        const done = (val) => {
            alive = false;
            releaseFace();
            finish(val);
        };

        const loadFontFromPath = async (fontPath, fallbackFamily, isCollection) => {
            releaseFace();
            errEl.textContent = '';
            if (!fontPath) {
                hasValidFont = false;
                renderPreview();
                return;
            }
            try {
                if (isCollection && fallbackFamily) {
                    activeFontCssFamily = `"${fallbackFamily.replace(/"/g, '\\"')}", sans-serif`;
                    hasValidFont = true;
                    renderPreview();
                    return;
                }
                const data = await api.readFontFaceBytes({ path: fontPath });
                if (!alive) return;
                if (data.isCollection && fallbackFamily) {
                    activeFontCssFamily = `"${fallbackFamily.replace(/"/g, '\\"')}", sans-serif`;
                    hasValidFont = true;
                    renderPreview();
                    return;
                }
                const rawBytes = _fntvBase64ToUint8(data.bytesB64);
                _fntvFontFaceSeq += 1;
                const famName = `AmeImportFace_${_fntvFontFaceSeq}`;
                const face = new FontFace(famName, rawBytes);
                await face.load();
                if (!alive) return;
                document.fonts.add(face);
                activeLoadedFace = face;
                activeFontCssFamily = `"${famName}", sans-serif`;
                hasValidFont = true;
                if (srcMode === 'file' && fileNameEl) {
                    fileNameEl.textContent = data.fileName || fontPath;
                }
                renderPreview();
            } catch (err) {
                if (fallbackFamily) {
                    activeFontCssFamily = `"${fallbackFamily.replace(/"/g, '\\"')}", sans-serif`;
                    hasValidFont = true;
                    renderPreview();
                } else {
                    hasValidFont = false;
                    errEl.textContent = err && err.message ? err.message : t('fnt_ttf_err_no_font');
                    renderPreview();
                }
            }
        };

        const resolveTargetCodes = () => {
            const maxCode = isUnicode ? 0xFFFF : 255;
            if (charMode === 'csf') {
                return csfResolvedCodes.filter((c) => c >= 0 && c <= maxCode);
            }
            if (charMode === 'text') {
                return _fntvParseGlyphCodeList(textEl ? textEl.value : '', isUnicode, encoding);
            }
            const chars = Array.from(_fntvPresetChars(presetSel ? presetSel.value : 'ascii'));
            const out = new Set();
            for (let i = 0; i < chars.length; i++) {
                const cp = _fntvEncodeCharToCode(chars[i], isUnicode, encoding);
                if (cp !== null && cp >= 0 && cp <= maxCode) out.add(cp);
            }
            return Array.from(out).sort((a, b) => a - b);
        };

        const getRasterOpts = () => {
            const fontSize = Math.max(6, Math.min(48, Math.round(Number(sizeInp.value) || defaultSize)));
            const targetH = Math.max(fontSize, Number((summary && summary.fontHeight) || fontSize));
            const maxW = isUnicode ? 256 : 255;
            const yNudge = Math.max(-20, Math.min(20, Math.round(Number(yNudgeInp.value) || 0)));
            const rightPad = Math.max(0, Math.min(4, Math.round(Number(padInp.value) || 0)));
            const bold = Boolean(boldChk && boldChk.checked);
            const italic = Boolean(italicChk && italicChk.checked);
            const alignGuides = Boolean(alignChk && alignChk.checked);
            const guides = summary && summary.autoGuides;
            const baseGuide = (alignGuides && guides && guides.baseline !== null && guides.baseline !== undefined)
                ? Number(guides.baseline)
                : Math.round(targetH * 0.78);
            const baselineY = Math.max(4, Math.min(targetH + 16, baseGuide + yNudge));
            const fontSpec = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${fontSize}px ${activeFontCssFamily}`;
            const renderMode = (!isUnicode && modeSel && modeSel.value === 'ramp') ? 'ramp' : 'crisp';
            const threshold = Math.max(16, Math.min(240, Math.round(Number(threshInp.value) || 128)));
            const fgIndex = fgInp ? Math.max(1, Math.min(maxPalIdx, Math.round(Number(fgInp.value) || 15))) : 1;
            const outlineEnabled = Boolean(outlineChk && outlineChk.checked);
            const outlineIndex = outIdxInp ? Math.max(1, Math.min(maxPalIdx, Math.round(Number(outIdxInp.value) || 1))) : 1;
            const rampStart = rampAInp ? Math.max(1, Math.min(maxPalIdx, Math.round(Number(rampAInp.value) || 1))) : 1;
            const rampEnd = rampBInp ? Math.max(1, Math.min(maxPalIdx, Math.round(Number(rampBInp.value) || 15))) : 15;
            return {
                fontSize,
                fontSpec,
                targetH,
                maxW,
                yNudge,
                baselineY,
                rightPad,
                bold,
                italic,
                alignGuides,
                isUnicode,
                bpp,
                renderMode,
                threshold,
                fgIndex,
                outlineEnabled,
                outlineIndex,
                rampStart,
                rampEnd
            };
        };

        const syncRenderModeRows = () => {
            if (!isUnicode && modeSel) {
                const isRamp = modeSel.value === 'ramp';
                if (threshRow) threshRow.hidden = isRamp;
                if (crispOpts) crispOpts.hidden = isRamp;
                if (rampOpts) rampOpts.hidden = !isRamp;
            }
            if (threshValEl && threshInp) threshValEl.textContent = String(threshInp.value);
        };

        const renderPreview = () => {
            syncRenderModeRows();
            const codes = resolveTargetCodes();
            if (countHintEl) {
                countHintEl.textContent = codes.length > 0
                    ? t('fnt_ttf_count_ready', { count: codes.length })
                    : t('fnt_ttf_err_no_chars');
            }
            btnOk.disabled = !hasValidFont || codes.length === 0;
            if (!hasValidFont || !offCtx) return;

            const ropts = getRasterOpts();
            const sampleChars = codes
                .filter((c) => c !== 0x20)
                .slice(0, 18)
                .map((c) => ({ code: c, ch: _fntvDecodeCodePoint(c, isUnicode, encoding) }))
                .filter((x) => x.ch);
            if (sampleChars.length === 0) {
                'Abc123'.split('').forEach((ch) => sampleChars.push({ code: ch.charCodeAt(0), ch }));
            }

            const tempCache = new Map();
            let sampleText = '';
            let firstGl = null;
            for (let i = 0; i < sampleChars.length; i++) {
                const gl = _fntvRasterizeGlyphToBlock(offCtx, sampleChars[i].ch, sampleChars[i].code, ropts);
                if (gl) {
                    tempCache.set(gl.code, gl);
                    sampleText += sampleChars[i].ch;
                    if (!firstGl) firstGl = gl;
                }
            }
            const pvSum = { ...summary, fontHeight: ropts.targetH };
            const strip = _fntvRenderTextRgba(sampleText || 'A', pvSum, tempCache, renderStyle, {
                encoding,
                spacing: 1,
                wrap: false,
                maxWidthPx: 400,
                shadow: false,
                transparentBg: false,
                bgColor
            });
            _fntvDrawRgbaToZoomCanvas(pvStrip, strip.rgba, strip.width, strip.height, 200);

            if (firstGl) {
                const raw = _fntvRenderGlyphRgba(firstGl, pvSum, renderStyle, {
                    includeCellBounds: true,
                    transparentBg: true
                });
                _fntvDrawRgbaToZoomCanvas(pvZoom, raw.rgba, raw.width, raw.height, 600, {
                    showGrid: true,
                    showBounds: true,
                    cellW: Math.max(summary.fontWidth || 8, firstGl.width),
                    cellH: ropts.targetH,
                    glyphW: firstGl.width,
                    glyphH: firstGl.height,
                    glyphY: firstGl.yOffset,
                    bgColor,
                    showAutoGuides: true,
                    autoGuides: summary.autoGuides || null
                });
            }
        };

        const scanCsfTarget = async () => {
            if (!csfHintEl) return;
            let target = pickedDiskCsf;
            if (!target && csfSel && csfSel.value !== '') {
                const cand = csfCandidates[Number(csfSel.value)];
                if (cand) target = cand.target;
            }
            if (!target) {
                csfResolvedCodes = [];
                csfHintEl.textContent = t('fnt_cov_err_no_csf');
                renderPreview();
                return;
            }
            csfHintEl.textContent = t('fnt_loading');
            try {
                const rep = await api.fntCheckCoverage({ sessionId, source: { kind: 'csf', target }, compareSessionId: null });
                if (!alive) return;
                csfResolvedCodes = [...(rep.missing || []), ...(rep.placeholder || [])];
                csfHintEl.textContent = t('fnt_cov_missing_pill', { count: csfResolvedCodes.length });
                renderPreview();
            } catch (err) {
                if (!alive) return;
                csfResolvedCodes = [];
                csfHintEl.textContent = err && err.message ? err.message : t('fnt_load_error');
                renderPreview();
            }
        };

        const populateSysFonts = (filterText = '') => {
            const qStr = String(filterText || '').trim().toLowerCase();
            const list = qStr
                ? allSysFonts.filter((f) => f.displayName.toLowerCase().includes(qStr) || f.family.toLowerCase().includes(qStr))
                : allSysFonts;
            const prevPath = sysSel.value;
            sysSel.innerHTML = list.map((f) => (
                `<option value="${escapeHtml(f.path)}">${escapeHtml(f.displayName)}</option>`
            )).join('');
            if (prevPath && list.some((f) => f.path === prevPath)) {
                sysSel.value = prevPath;
            } else if (list.length > 0) {
                const pref = list.find((f) => /^arial$/i.test(f.family) || /^segoe ui$/i.test(f.family) || /^tahoma$/i.test(f.family)) || list[0];
                sysSel.value = pref.path;
                loadFontFromPath(pref.path, pref.family, pref.isCollection);
            }
        };

        dialog.querySelectorAll('[data-ttf-src]').forEach((btn) => {
            btn.addEventListener('click', () => {
                srcMode = btn.getAttribute('data-ttf-src') || 'system';
                dialog.querySelectorAll('[data-ttf-src]').forEach((b) => b.classList.toggle('active', b === btn));
                dialog.querySelectorAll('[data-ttf-src-pane]').forEach((p) => {
                    p.hidden = p.getAttribute('data-ttf-src-pane') !== srcMode;
                });
                if (srcMode === 'system' && sysSel.value) {
                    const hit = allSysFonts.find((f) => f.path === sysSel.value);
                    if (hit) loadFontFromPath(hit.path, hit.family, hit.isCollection);
                }
            });
        });

        dialog.querySelectorAll('[data-ttf-chars]').forEach((btn) => {
            btn.addEventListener('click', () => {
                charMode = btn.getAttribute('data-ttf-chars') || 'preset';
                dialog.querySelectorAll('[data-ttf-chars]').forEach((b) => b.classList.toggle('active', b === btn));
                dialog.querySelectorAll('[data-ttf-chars-pane]').forEach((p) => {
                    p.hidden = p.getAttribute('data-ttf-chars-pane') !== charMode;
                });
                if (charMode === 'csf') scanCsfTarget();
                else renderPreview();
            });
        });

        if (filterInp) filterInp.addEventListener('input', () => populateSysFonts(filterInp.value));
        if (sysSel) {
            sysSel.addEventListener('change', () => {
                const hit = allSysFonts.find((f) => f.path === sysSel.value);
                if (hit) loadFontFromPath(hit.path, hit.family, hit.isCollection);
            });
        }
        if (browseBtn) {
            browseBtn.addEventListener('click', async () => {
                try {
                    const p = await api.pickFontFaceFile();
                    if (!p || !alive) return;
                    await loadFontFromPath(String(p), '', false);
                } catch (err) {
                    errEl.textContent = err && err.message ? err.message : t('fnt_ttf_err_no_font');
                }
            });
        }
        if (csfSel) {
            csfSel.addEventListener('change', () => {
                pickedDiskCsf = null;
                scanCsfTarget();
            });
        }
        if (browseCsfBtn) {
            browseCsfBtn.addEventListener('click', async () => {
                try {
                    const p = await api.pickFntFile({ kind: 'csf' });
                    if (!p || !alive) return;
                    pickedDiskCsf = { kind: 'disk', path: String(p) };
                    scanCsfTarget();
                } catch (err) {
                    errEl.textContent = err && err.message ? err.message : t('fnt_load_error');
                }
            });
        }

        [sizeInp, yNudgeInp, padInp, boldChk, italicChk, alignChk, modeSel, threshInp, fgInp, outlineChk, outIdxInp, rampAInp, rampBInp, presetSel, textEl]
            .filter(Boolean)
            .forEach((el) => {
                el.addEventListener('input', renderPreview);
                el.addEventListener('change', renderPreview);
            });

        btnOk.addEventListener('click', () => {
            const codes = resolveTargetCodes();
            if (!hasValidFont || codes.length === 0) return;
            const ropts = getRasterOpts();
            const glyphs = [];
            for (let i = 0; i < codes.length; i++) {
                const code = codes[i];
                const ch = _fntvDecodeCodePoint(code, isUnicode, encoding);
                if (!ch && code !== 0x20) continue;
                const gl = _fntvRasterizeGlyphToBlock(offCtx, code === 0x20 ? ' ' : ch, code, ropts);
                if (!gl) continue;
                glyphs.push({
                    code: gl.code,
                    width: gl.width,
                    height: gl.height,
                    yOffset: gl.yOffset,
                    pixelsB64: _fntvBytesToBase64(gl.pixels)
                });
            }
            if (glyphs.length === 0) {
                errEl.textContent = t('fnt_ttf_err_no_chars');
                return;
            }
            const overwriteExisting = Boolean(overwriteChk && overwriteChk.checked);
            saveDialogPref('fntImportTtf', {
                fontSize: ropts.fontSize,
                bold: ropts.bold,
                italic: ropts.italic,
                yNudge: ropts.yNudge,
                rightPad: ropts.rightPad,
                alignGuides: ropts.alignGuides,
                threshold: ropts.threshold,
                renderMode: ropts.renderMode,
                fgIndex: ropts.fgIndex,
                outlineEnabled: ropts.outlineEnabled,
                outlineIndex: ropts.outlineIndex,
                rampStart: ropts.rampStart,
                rampEnd: ropts.rampEnd,
                charMode,
                presetId: presetSel ? presetSel.value : 'es',
                overwriteExisting
            });
            done({ glyphs, overwriteExisting });
        });
        btnCancel.addEventListener('click', () => done(null));

        (async () => {
            try {
                if (!_fntvCachedSystemFonts) {
                    const list = await api.listSystemFonts();
                    _fntvCachedSystemFonts = Array.isArray(list) ? list : [];
                }
                if (!alive) return;
                allSysFonts = _fntvCachedSystemFonts;
                populateSysFonts('');
                if (charMode === 'csf') scanCsfTarget();
            } catch (err) {
                if (!alive) return;
                errEl.textContent = err && err.message ? err.message : t('fnt_ttf_err_no_font');
            }
        })();
    });
}

/* ==========================================================================
   DISCOVERY HELPERS (SIBLING .FNT CANDIDATES & GAME PALETTES)
   ========================================================================== */

function _fntvCollectPaneFntCandidates(pane, excludeTargetKey) {
    const out = [];
    const seen = new Set();
    if (excludeTargetKey) seen.add(excludeTargetKey);

    const addFromPane = (p, originTag) => {
        if (!p || !p.location || !Array.isArray(p.entries)) return;
        for (let i = 0; i < p.entries.length; i++) {
            const e = p.entries[i];
            if (!_fntvIsFntEntry(e)) continue;
            const target = _fntvBuildTarget(p, e);
            const key = _fntvTargetKey(target);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push({
                key,
                name: String(e.name || ''),
                label: originTag ? `${e.name} (${originTag})` : String(e.name || ''),
                target
            });
        }
    };

    addFromPane(pane, '');
    const partner = pane ? getPartnerPane(pane) : null;
    if (partner && partner !== pane) {
        addFromPane(partner, partner.location && partner.location.kind === 'mix' ? 'MIX' : 'Pane');
    }
    return out;
}

async function _fntvDiscoverPalettes(pane) {
    if (!pane || !pane.location) return [];
    try {
        const list = await api.discoverContextPalettes({
            location: pane.location,
            profileDir: _fntvGetProfileDir(pane),
            partnerLocation: _fntvGetPartnerLocation(pane),
            forceRefresh: false
        });
        return Array.isArray(list) ? list : [];
    } catch (_) {
        return [];
    }
}

async function _fntvLoadPaletteRgb8(palEntry) {
    if (!palEntry || !palEntry.target) return null;
    const key = _fntvTargetKey(palEntry.target);
    if (_fntvPaletteCache.has(key)) return _fntvPaletteCache.get(key);
    try {
        const info = await api.readPalette({ target: palEntry.target });
        const cols = _fntvNormalizePalette(info && info.colorsRgb8);
        if (_fntvPaletteCache.size >= 32) {
            const oldest = _fntvPaletteCache.keys().next().value;
            _fntvPaletteCache.delete(oldest);
        }
        _fntvPaletteCache.set(key, cols);
        return cols;
    } catch (_) {
        return null;
    }
}

/* ==========================================================================
   MAIN FNT INSPECTOR & COMPARE STUDIO
   ========================================================================== */

function _fntvBeginMount(mountEl, opts = {}) {
    const isPip = Boolean(opts && opts.mode === 'pip');
    if (_FNTV_INSTANCES.has(mountEl)) {
        cleanupFntInspector(mountEl);
    }
    if (!isPip && _fntvDockedMountEl && _fntvDockedMountEl !== mountEl) {
        cleanupFntInspector(_fntvDockedMountEl);
    }
    const ctx = {
        seq: ++_fntvSeqCounter,
        isPip,
        disposed: false,
        sessionId: null,
        compareSessionId: null,
        cleanup: null
    };
    _FNTV_INSTANCES.set(mountEl, ctx);
    if (!isPip) _fntvDockedMountEl = mountEl;
    return ctx;
}

function _fntvRenderInspector(pane, entry, mountEl, opts = {}) {
    if (!pane || !entry || !mountEl) return () => {};
    const target = _fntvBuildTarget(pane, entry);
    if (!target) return () => {};
    const ctx = _fntvBeginMount(mountEl, opts);
    _fntvMountAsync(pane, entry, mountEl, target, opts, ctx);
    return () => cleanupFntInspector(mountEl);
}

async function _fntvMountAsync(pane, entry, mountEl, target, opts, ctx) {
    const isStale = () => ctx.disposed || _FNTV_INSTANCES.get(mountEl) !== ctx || !document.contains(mountEl);
    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('fnt_loading'))}</div>`;

    let summary = null;
    let discoveredPals = [];
    try {
        summary = await api.openFntSession({ target });
        if (isStale()) {
            if (summary && summary.sessionId) api.closeFntSession({ sessionId: summary.sessionId }).catch(() => {});
            return;
        }
        if (!summary || !summary.sessionId) {
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(t('fnt_load_error'))}</div>`;
            return;
        }
        if (!summary.isUnicode) {
            discoveredPals = await _fntvDiscoverPalettes(pane);
            if (isStale()) {
                api.closeFntSession({ sessionId: summary.sessionId }).catch(() => {});
                return;
            }
        }
    } catch (err) {
        if (isStale()) return;
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('fnt_load_error'))}</div>`;
        return;
    }

    ctx.sessionId = summary.sessionId;
    if (opts && typeof opts.onSessionId === 'function') {
        try { opts.onSessionId('fnt', summary.sessionId); } catch (_) {}
    }

    const locale = getCurrentLanguage() || 'en';
    const savedPrefs = getDialogPref('fntViewer', {
        encoding: 'cp437',
        palId: 'gold',
        fgColor: '#FFFFFF',
        bgColor: '#0f111a',
        showShared: true,
        showGrid: true,
        showBounds: true,
        previewWrap: true,
        previewSpacing: summary.isUnicode ? 1 : 0,
        previewShadow: true,
        shadowX: 1,
        shadowY: 1,
        shadowColor: '#cc2222',
        showAutoGuides: true,
        autoUnlink: true
    });

    let activeTab = opts && opts.initialTab === 'compare' ? 'compare' : 'glyphs';
    const defaultEncForFormat = summary.formatId === 'wwfontV4' ? 'win1252' : 'cp437';
    let encoding = _FNTV_ENCODINGS[savedPrefs.encoding] ? savedPrefs.encoding : defaultEncForFormat;
    let activePalId = String(savedPrefs.palId || 'gold');
    let activePaletteRgb8 = _fntvBuildBuiltinPalette(
        (activePalId === 'ramp' || activePalId === 'gray' || activePalId === 'gold') ? activePalId : 'gold',
        summary.bpp
    );
    let fgColor = /^#[0-9a-f]{6}$/i.test(savedPrefs.fgColor) ? savedPrefs.fgColor : '#FFFFFF';
    let bgColor = /^#[0-9a-f]{6}$/i.test(savedPrefs.bgColor) ? savedPrefs.bgColor : '#0f111a';
    let showShared = Boolean(savedPrefs.showShared);
    let showGrid = Boolean(savedPrefs.showGrid);
    let showBounds = Boolean(savedPrefs.showBounds);
    let showAutoGuides = savedPrefs.showAutoGuides !== false;
    let autoUnlink = savedPrefs.autoUnlink !== false;
    let detailZoomPct = 1000;
    let previewZoomPct = 200;
    let diffZoomPct = 1000;
    let previewText = _FNTV_DEFAULT_PREVIEW_TEXT;
    let previewWrap = Boolean(savedPrefs.previewWrap);
    let previewSpacing = Math.max(-2, Math.min(8, Math.round(Number(savedPrefs.previewSpacing) || 0)));
    let previewShadow = Boolean(savedPrefs.previewShadow);
    let shadowX = Math.max(-4, Math.min(4, Math.round(Number(savedPrefs.shadowX) || 1)));
    let shadowY = Math.max(-4, Math.min(4, Math.round(Number(savedPrefs.shadowY) || 1)));
    let shadowColor = /^#[0-9a-f]{6}$/i.test(savedPrefs.shadowColor) ? savedPrefs.shadowColor : '#cc2222';

    // Guided editor, batch selection & missing-glyph walkthrough state
    let editMode = false;
    let activeTool = 'pencil'; // 'pencil' | 'eraser' | 'fill' | 'eyedropper'
    let brushSize = 1;
    let paintColorIdx = summary.isUnicode ? 1 : (summary.bpp <= 4 ? 15 : 15);
    let ghostChar = '';
    let ghostCode = null;
    let shiftExpand = false;
    let autoFitPad = 1;
    let multiSelectMode = false;
    const batchSelectedCodes = new Set();
    let lastBatchAnchor = null;
    let walkQueue = [];
    let walkIdx = 0;
    const diffCheckedCodes = new Set();
    let isDrawingStroke = false;
    let strokeWorkingGlyph = null;
    let strokeOrigGlyph = null;
    let strokeChanged = false;
    let strokeErase = false;
    let editOpChain = Promise.resolve();

    // Per-session decoded glyph caches
    const glyphCacheA = new Map();
    const loadedBlocks = new Map(); // blockIdx -> Glyph[]
    let selectedCode = null;
    let primaryTarget = target;
    let primaryName = String(entry.name || '');

    // Compare session state
    let compareTarget = null;
    let compareName = '';
    let compareSummary = null;
    let compareDiff = null;
    const glyphCacheB = new Map();
    let diffFilter = 'all';
    let diffSearch = '';
    let diffPage = 0;
    let selectedDiffCode = null;
    let previewTimer = null;
    let resizeRaf = 0;
    let layoutObserver = null;
    let unsubDpr = null;

    const closePrimaryOnce = () => {
        if (ctx.sessionId) {
            const sid = ctx.sessionId;
            ctx.sessionId = null;
            api.closeFntSession({ sessionId: sid }).catch(() => {});
        }
    };
    const closeCompareOnce = () => {
        if (ctx.compareSessionId) {
            const sid = ctx.compareSessionId;
            ctx.compareSessionId = null;
            api.closeFntSession({ sessionId: sid }).catch(() => {});
        }
    };

    ctx.cleanup = () => {
        if (previewTimer) {
            clearTimeout(previewTimer);
            previewTimer = null;
        }
        if (resizeRaf) {
            cancelAnimationFrame(resizeRaf);
            resizeRaf = 0;
        }
        if (layoutObserver) {
            try { layoutObserver.disconnect(); } catch (_) {}
            layoutObserver = null;
        }
        if (typeof unsubDpr === 'function') {
            try { unsubDpr(); } catch (_) {}
            unsubDpr = null;
        }
        atlasRegistry.forEach((meta) => {
            if (meta.scrollRaf) {
                cancelAnimationFrame(meta.scrollRaf);
                meta.scrollRaf = 0;
            }
            if (meta.fetchTimer) {
                clearTimeout(meta.fetchTimer);
                meta.fetchTimer = null;
            }
        });
        atlasRegistry.clear();
        closePrimaryOnce();
        closeCompareOnce();
    };

    const getRenderStyle = (sum) => ({
        isUnicode: Boolean(sum && sum.isUnicode),
        paletteRgb8: activePaletteRgb8,
        fgRgb: _fntvParseHexRgb(fgColor, [255, 255, 255])
    });

    const persistPrefs = () => {
        saveDialogPref('fntViewer', {
            encoding,
            palId: activePalId,
            fgColor,
            bgColor,
            showShared,
            showGrid,
            showBounds,
            previewWrap,
            previewSpacing,
            previewShadow,
            shadowX,
            shadowY,
            shadowColor,
            showAutoGuides,
            autoUnlink
        });
    };

    // Build initial shell markup
    const renderMetaBarHtml = (sum) => {
        const pills = [
            `<span class="fnt-meta-pill is-accent">${escapeHtml(sum.formatLabel || sum.formatId)}</span>`,
            `<span class="fnt-meta-pill">${escapeHtml(t('fnt_meta_bpp', { bpp: sum.bpp }))}</span>`,
            `<span class="fnt-meta-pill">${sum.fontWidth}×${sum.fontHeight}</span>`,
            `<span class="fnt-meta-pill">${escapeHtml(t('fnt_meta_glyphs', { count: (Number(sum.definedGlyphCount) || 0).toLocaleString(locale) }))}</span>`,
            `<span class="fnt-meta-pill">${escapeHtml(t('fnt_meta_unique', { count: (Number(sum.uniqueGlyphCount) || 0).toLocaleString(locale) }))}</span>`
        ];
        if (Number(sum.sharedGlyphCount) > 0) {
            pills.push(`<span class="fnt-meta-pill is-warn">${escapeHtml(t('fnt_meta_shared', { count: Number(sum.sharedGlyphCount).toLocaleString(locale) }))}</span>`);
        }
        if (sum.isUnicode && Number(sum.stride) > 0) {
            pills.push(`<span class="fnt-meta-pill">${escapeHtml(t('fnt_meta_stride', { stride: sum.stride }))}</span>`);
        }
        if (ctx.isPip) {
            pills.push(`<span class="fnt-meta-pill">${escapeHtml(formatBytes(sum.fileSize || entry.size || 0))}</span>`);
        }
        return pills.join('');
    };

    const renderDiagHtml = (sum) => {
        const list = Array.isArray(sum && sum.diagnostics) ? sum.diagnostics : [];
        if (list.length === 0) return '';
        const rows = list.map((d) => {
            const sevCls = d.severity === 'error' || d.severity === 'warn' || d.severity === 'warning' ? 'is-warning' : 'is-info';
            return `<div class="fnt-diag-item ${sevCls}"><span class="fnt-diag-code">${escapeHtml(d.code || 'INFO')}</span><span>${escapeHtml(d.message || '')}</span></div>`;
        }).join('');
        return `
            <details class="fnt-diag-banner">
                <summary class="fnt-diag-summary">${escapeHtml(t('fnt_diag_title', { count: list.length }))}</summary>
                <div class="fnt-diag-list">${rows}</div>
            </details>
        `;
    };

    const buildPaletteOptionsHtml = () => {
        const optsList = [
            `<option value="gold"${activePalId === 'gold' ? ' selected' : ''}>${escapeHtml(t('fnt_pal_builtin_gold'))}</option>`,
            `<option value="ramp"${activePalId === 'ramp' ? ' selected' : ''}>${escapeHtml(t('fnt_pal_builtin_ramp'))}</option>`,
            `<option value="gray"${activePalId === 'gray' ? ' selected' : ''}>${escapeHtml(t('fnt_pal_builtin_gray'))}</option>`
        ];
        discoveredPals.forEach((p, idx) => {
            if (!p || !p.target) return;
            const id = `disc:${idx}`;
            const label = p.originLabel ? `${p.name} (${p.originLabel})` : p.name;
            optsList.push(`<option value="${id}"${activePalId === id ? ' selected' : ''}>${escapeHtml(label)}</option>`);
        });
        return optsList.join('');
    };

    const monoPresetsHtml = _FNTV_MONO_PRESETS.map((p) => (
        `<option value="${p.hex}"${fgColor.toUpperCase() === p.hex ? ' selected' : ''}>${escapeHtml(p.label)}</option>`
    )).join('');

    const formatControlsHtml = summary.isUnicode
        ? `
            <label class="fnt-color-label">
                <span>${escapeHtml(t('fnt_fg_color'))}</span>
                <input type="color" class="fnt-color-input" data-fnt-fg value="${escapeHtml(fgColor)}">
            </label>
            <label class="fnt-color-label">
                <span>${escapeHtml(t('fnt_color_preset'))}</span>
                <select class="fnt-select" data-fnt-fg-preset>${monoPresetsHtml}</select>
            </label>
            <label class="fnt-color-label">
                <span>${escapeHtml(t('fnt_bg_color'))}</span>
                <input type="color" class="fnt-color-input" data-fnt-bg value="${escapeHtml(bgColor)}">
            </label>
            <label class="fnt-check-label">
                <input type="checkbox" data-fnt-show-shared${showShared ? ' checked' : ''}>
                <span>${escapeHtml(t('fnt_show_shared'))}</span>
            </label>
        `
        : `
            <label class="fnt-color-label">
                <span>${escapeHtml(t('shp_dlg_palette_label'))}</span>
                <select class="fnt-select" data-fnt-pal-sel>${buildPaletteOptionsHtml()}</select>
            </label>
            <label class="fnt-color-label">
                <span>${escapeHtml(t('fnt_bg_color'))}</span>
                <input type="color" class="fnt-color-input" data-fnt-bg value="${escapeHtml(bgColor)}">
            </label>
            <label class="fnt-check-label">
                <input type="checkbox" data-fnt-show-shared${showShared ? ' checked' : ''}>
                <span>${escapeHtml(t('fnt_show_shared'))}</span>
            </label>
        `;

    const previewEncodingHtml = !summary.isUnicode
        ? `
            <label class="fnt-color-label">
                <span>${escapeHtml(t('fnt_encoding_label'))}</span>
                <select class="fnt-select" data-fnt-enc-sel>
                    <option value="cp437"${encoding === 'cp437' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_cp437'))}</option>
                    <option value="win1252"${encoding === 'win1252' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_win1252'))}</option>
                    <option value="win1251"${encoding === 'win1251' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_win1251'))}</option>
                    <option value="win1250"${encoding === 'win1250' ? ' selected' : ''}>${escapeHtml(t('fnt_enc_win1250'))}</option>
                </select>
            </label>
        `
        : '';

    mountEl.innerHTML = `
        <div class="fnt-viewer" data-fnt-root tabindex="-1">
            <div data-fnt-diag-host>${renderDiagHtml(summary)}</div>

            <div class="fnt-toolbar">
                <div class="fnt-tabs" role="tablist">
                    <button type="button" class="fnt-tab-btn${activeTab === 'glyphs' ? ' active' : ''}" data-fnt-tab="glyphs" role="tab">${escapeHtml(t('fnt_tab_glyphs'))}</button>
                    <button type="button" class="fnt-tab-btn${activeTab === 'compare' ? ' active' : ''}" data-fnt-tab="compare" role="tab">${escapeHtml(t('fnt_tab_compare'))}</button>
                </div>
                <div class="fnt-toolbar-group">${formatControlsHtml}</div>
                <div class="fnt-toolbar-group">
                    <button type="button" class="media-btn" data-fnt-edit-toggle data-tooltip="${escapeHtml(t('fnt_edit_toggle_tip'))}">${ICONS.edit}<span>${escapeHtml(t('fnt_btn_edit_mode'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-import-ttf data-tooltip="${escapeHtml(t('fnt_import_ttf_btn_tip'))}">${ICONS.font}<span>${escapeHtml(t('fnt_btn_import_ttf'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-convert data-tooltip="${escapeHtml(t('fnt_convert_btn_tip'))}">${ICONS.refresh}<span>${escapeHtml(t('fnt_btn_convert'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-coverage-btn data-tooltip="${escapeHtml(t('fnt_cov_btn_tip'))}">${ICONS.csf}<span>${escapeHtml(t('fnt_btn_coverage'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-export-sheet>${ICONS.download}<span>${escapeHtml(t('fnt_btn_export_sheet'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-export-preview>${ICONS.image}<span>${escapeHtml(t('fnt_btn_export_preview'))}</span></button>
                </div>
            </div>

            <div class="fnt-edit-bar" data-fnt-edit-bar hidden>
                <div class="fnt-toolbar-group">
                    <button type="button" class="media-btn" data-fnt-undo disabled data-tooltip="${escapeHtml(t('fnt_undo_tip'))}">↶<span>${escapeHtml(t('fnt_btn_undo'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-redo disabled data-tooltip="${escapeHtml(t('fnt_redo_tip'))}">↷<span>${escapeHtml(t('fnt_btn_redo'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-add-glyphs>${ICONS.plus}<span>${escapeHtml(t('fnt_btn_add_glyphs'))}</span></button>
                </div>
                <div class="fnt-toolbar-group fnt-edit-save-group">
                    <span class="fnt-meta-pill is-warn" data-fnt-dirty-pill hidden>${escapeHtml(t('fnt_unsaved_badge'))}</span>
                    <button type="button" class="media-btn btn-accent" data-fnt-save disabled>${ICONS.check}<span>${escapeHtml(t('fnt_btn_save'))}</span></button>
                    <button type="button" class="media-btn" data-fnt-save-as>${ICONS.download}<span>${escapeHtml(t('fnt_btn_save_as'))}</span></button>
                </div>
            </div>

            <div class="fnt-tab-pane" data-fnt-pane="glyphs"${activeTab === 'glyphs' ? '' : ' hidden'}>
                <div class="fnt-glyph-studio">
                    <div class="fnt-browser-col">
                        <div class="fnt-search-row">
                            <input type="text" class="input-dark fnt-search-input" data-fnt-search placeholder="${escapeHtml(t('fnt_search_placeholder'))}" autocomplete="off" spellcheck="false">
                            <span class="fnt-atlas-hover-bar" data-fnt-hover-readout></span>
                        </div>
                        <div class="fnt-batch-bar" data-fnt-batch-bar hidden>
                            <div class="fnt-batch-row">
                                <button type="button" class="media-btn" data-fnt-batch-toggle>${ICONS.check}<span>${escapeHtml(t('fnt_batch_select_mode'))}</span></button>
                                <span class="fnt-meta-pill" data-fnt-batch-count>0</span>
                                <button type="button" class="media-btn" data-fnt-batch-clear disabled>${escapeHtml(t('fnt_batch_clear_sel'))}</button>
                                <button type="button" class="media-btn" data-fnt-batch-eq-digits data-tooltip="${escapeHtml(t('fnt_batch_eq_digits_tip'))}">0–9</button>
                            </div>
                            <div class="fnt-batch-row">
                                <button type="button" class="media-btn" data-fnt-batch-act="fixedWidth" disabled>${escapeHtml(t('fnt_batch_fixed_width'))}</button>
                                <button type="button" class="media-btn" data-fnt-batch-act="center" disabled>${escapeHtml(t('fnt_edit_center'))}</button>
                                <button type="button" class="media-btn" data-fnt-batch-act="autoFit" disabled>${escapeHtml(t('fnt_edit_autofit'))}</button>
                                <button type="button" class="media-btn" data-fnt-batch-act="shiftL" disabled data-tooltip="${escapeHtml(t('fnt_shift_left_tip'))}">←</button>
                                <button type="button" class="media-btn" data-fnt-batch-act="shiftU" disabled data-tooltip="${escapeHtml(t('fnt_shift_up_tip'))}">↑</button>
                                <button type="button" class="media-btn" data-fnt-batch-act="shiftD" disabled data-tooltip="${escapeHtml(t('fnt_shift_down_tip'))}">↓</button>
                                <button type="button" class="media-btn" data-fnt-batch-act="shiftR" disabled data-tooltip="${escapeHtml(t('fnt_shift_right_tip'))}">→</button>
                                ${!summary.isUnicode ? `<button type="button" class="media-btn" data-fnt-batch-act="replaceColor" disabled>${escapeHtml(t('fnt_batch_replace_color'))}</button>` : ''}
                                <button type="button" class="media-btn" data-fnt-batch-act="clearPixels" disabled>${escapeHtml(t('fnt_batch_clear_pixels'))}</button>
                                <button type="button" class="media-btn is-danger" data-fnt-batch-act="delete" disabled>${ICONS.trash}<span>${escapeHtml(t('fnt_batch_delete'))}</span></button>
                            </div>
                        </div>
                        <div class="fnt-blocks-list" data-fnt-blocks></div>
                    </div>

                    <div class="fnt-detail-col">
                        <div class="fnt-walk-bar" data-fnt-walk-bar hidden>
                            <span class="fnt-walk-label" data-fnt-walk-label></span>
                            <div class="fnt-toolbar-group">
                                <button type="button" class="media-btn" data-fnt-walk-prev>◀</button>
                                <button type="button" class="media-btn" data-fnt-walk-next>▶</button>
                                <button type="button" class="media-btn" data-fnt-walk-close>×</button>
                            </div>
                        </div>
                        <div class="fnt-detail-card" data-fnt-detail>
                            <div class="fnt-detail-controls">
                                <div data-fnt-detail-zoom-host></div>
                                <label class="fnt-check-label">
                                    <input type="checkbox" data-fnt-grid-chk${showGrid ? ' checked' : ''}>
                                    <span>${escapeHtml(t('fnt_show_grid'))}</span>
                                </label>
                                <label class="fnt-check-label">
                                    <input type="checkbox" data-fnt-bounds-chk${showBounds ? ' checked' : ''}>
                                    <span>${escapeHtml(t('fnt_show_bounds'))}</span>
                                </label>
                                <label class="fnt-check-label" data-fnt-guides-wrap hidden data-tooltip="${escapeHtml(t('fnt_auto_guides_tip'))}">
                                    <input type="checkbox" data-fnt-guides-chk${showAutoGuides ? ' checked' : ''}>
                                    <span>${escapeHtml(t('fnt_auto_guides'))}</span>
                                </label>
                                <label class="fnt-color-label fnt-ghost-wrap" data-fnt-ghost-wrap hidden data-tooltip="${escapeHtml(t('fnt_ghost_tip'))}">
                                    <span>${escapeHtml(t('fnt_ghost_label'))}</span>
                                    <input type="text" class="input-dark mono fnt-ghost-input" data-fnt-ghost-inp maxlength="1" placeholder="A" autocomplete="off" spellcheck="false">
                                </label>
                                <button type="button" class="media-btn" data-fnt-copy-glyph>${ICONS.copy}<span>${escapeHtml(t('fnt_btn_copy_glyph'))}</span></button>
                            </div>
                            <div class="fnt-draw-bar" data-fnt-draw-bar hidden>
                                <div class="fnt-tool-seg" role="group">
                                    <button type="button" class="fnt-seg-btn active" data-fnt-tool="pencil" data-tooltip="${escapeHtml(t('fnt_tool_pencil_tip'))}">${escapeHtml(t('fnt_tool_pencil'))}</button>
                                    <button type="button" class="fnt-seg-btn" data-fnt-tool="eraser" data-tooltip="${escapeHtml(t('fnt_tool_eraser_tip'))}">${escapeHtml(t('fnt_tool_eraser'))}</button>
                                    <button type="button" class="fnt-seg-btn" data-fnt-tool="fill" data-tooltip="${escapeHtml(t('fnt_tool_fill_tip'))}">${escapeHtml(t('fnt_tool_fill'))}</button>
                                    ${!summary.isUnicode ? `<button type="button" class="fnt-seg-btn" data-fnt-tool="eyedropper" data-tooltip="${escapeHtml(t('fnt_tool_eyedropper_tip'))}">${escapeHtml(t('fnt_tool_eyedropper'))}</button>` : ''}
                                </div>
                                <div class="fnt-tool-seg" role="group" data-tooltip="${escapeHtml(t('fnt_brush_size_tip'))}">
                                    <button type="button" class="fnt-seg-btn active" data-fnt-brush="1">1px</button>
                                    <button type="button" class="fnt-seg-btn" data-fnt-brush="2">2px</button>
                                    <button type="button" class="fnt-seg-btn" data-fnt-brush="3">3px</button>
                                </div>
                                ${!summary.isUnicode ? `
                                <label class="fnt-color-label" data-tooltip="${escapeHtml(t('fnt_paint_index_tip'))}">
                                    <span class="fnt-color-chip" data-fnt-paint-chip></span>
                                    <input type="number" class="input-dark mono" data-fnt-paint-idx min="0" max="${summary.bpp <= 4 ? 15 : 255}" step="1" value="${paintColorIdx}">
                                </label>` : ''}
                                <button type="button" class="media-btn" data-fnt-paste-glyph data-tooltip="${escapeHtml(t('fnt_paste_glyph_tip'))}">${ICONS.paste}<span>${escapeHtml(t('fnt_btn_paste_glyph'))}</span></button>
                                <button type="button" class="media-btn" data-fnt-clone-base data-tooltip="${escapeHtml(t('fnt_clone_base_tip'))}">${ICONS.duplicate}<span data-fnt-clone-base-lbl>${escapeHtml(t('fnt_btn_clone_base'))}</span></button>
                                <button type="button" class="media-btn" data-fnt-restore-orig data-tooltip="${escapeHtml(t('fnt_restore_orig_tip'))}">${ICONS.refresh}<span>${escapeHtml(t('fnt_btn_restore'))}</span></button>
                            </div>
                            <div class="fnt-detail-body">
                                <div class="fnt-glyph-stage" data-fnt-glyph-stage>
                                    <canvas data-fnt-detail-canvas></canvas>
                                    <div class="fnt-diff-empty" data-fnt-detail-empty>${escapeHtml(t('fnt_glyph_select_hint'))}</div>
                                </div>
                                <div class="fnt-guides-legend" data-fnt-guides-legend hidden></div>
                                <div class="fnt-edit-metrics-bar" data-fnt-edit-metrics hidden>
                                    <label class="fnt-color-label">
                                        <span>${escapeHtml(t('fnt_edit_width'))}</span>
                                        <input type="number" class="input-dark mono" data-fnt-ed-w min="0" max="255" step="1" value="0">
                                    </label>
                                    ${!summary.isUnicode ? `
                                    <label class="fnt-color-label">
                                        <span>${escapeHtml(t('fnt_edit_height'))}</span>
                                        <input type="number" class="input-dark mono" data-fnt-ed-h min="0" max="255" step="1" value="0">
                                    </label>
                                    <label class="fnt-color-label">
                                        <span>${escapeHtml(t('fnt_edit_yoffset'))}</span>
                                        <input type="number" class="input-dark mono" data-fnt-ed-y min="0" max="255" step="1" value="0">
                                    </label>` : ''}
                                    <div class="fnt-nudge-group">
                                        <button type="button" class="media-btn" data-fnt-shift="-1,0" data-tooltip="${escapeHtml(t('fnt_shift_left_tip'))}">←</button>
                                        <button type="button" class="media-btn" data-fnt-shift="0,-1" data-tooltip="${escapeHtml(t('fnt_shift_up_tip'))}">↑</button>
                                        <button type="button" class="media-btn" data-fnt-shift="0,1" data-tooltip="${escapeHtml(t('fnt_shift_down_tip'))}">↓</button>
                                        <button type="button" class="media-btn" data-fnt-shift="1,0" data-tooltip="${escapeHtml(t('fnt_shift_right_tip'))}">→</button>
                                        <label class="fnt-check-label" data-tooltip="${escapeHtml(t('fnt_shift_expand_tip'))}">
                                            <input type="checkbox" data-fnt-shift-expand>
                                            <span>${escapeHtml(t('fnt_shift_expand'))}</span>
                                        </label>
                                    </div>
                                    <div class="fnt-nudge-group">
                                        <button type="button" class="media-btn" data-fnt-autofit-one data-tooltip="${escapeHtml(t('fnt_edit_autofit_tip'))}">${ICONS.crop}<span>${escapeHtml(t('fnt_edit_autofit'))}</span></button>
                                        <label class="fnt-color-label" data-tooltip="${escapeHtml(t('fnt_autofit_pad_tip'))}">
                                            <span>${escapeHtml(t('fnt_autofit_pad'))}</span>
                                            <input type="number" class="input-dark mono" data-fnt-autofit-pad min="0" max="4" step="1" value="${autoFitPad}">
                                        </label>
                                        <button type="button" class="media-btn" data-fnt-center-one data-tooltip="${escapeHtml(t('fnt_edit_center_tip'))}">${ICONS.center}<span>${escapeHtml(t('fnt_edit_center'))}</span></button>
                                    </div>
                                    ${summary.isUnicode ? `
                                    <div class="fnt-nudge-group">
                                        <label class="fnt-check-label" data-tooltip="${escapeHtml(t('fnt_auto_unlink_tip'))}">
                                            <input type="checkbox" data-fnt-auto-unlink${autoUnlink ? ' checked' : ''}>
                                            <span>${escapeHtml(t('fnt_auto_unlink'))}</span>
                                        </label>
                                        <button type="button" class="media-btn" data-fnt-unlink-now hidden>${escapeHtml(t('fnt_btn_unlink_now'))}</button>
                                    </div>` : ''}
                                </div>
                                <div class="fnt-metrics-grid" data-fnt-metrics></div>
                            </div>
                        </div>

                        <div class="fnt-preview-panel">
                            <div class="fnt-preview-header">
                                <span class="fnt-preview-title">${escapeHtml(t('fnt_preview_title'))}</span>
                                <div class="fnt-preview-controls">
                                    <div data-fnt-preview-zoom-host></div>
                                    <label class="fnt-check-label">
                                        <input type="checkbox" data-fnt-pv-wrap${previewWrap ? ' checked' : ''}>
                                        <span>${escapeHtml(t('fnt_preview_wrap'))}</span>
                                    </label>
                                    <label class="fnt-color-label">
                                        <span>${escapeHtml(t('fnt_preview_spacing'))}</span>
                                        <input type="number" class="input-dark mono" data-fnt-pv-spacing min="-2" max="8" step="1" value="${previewSpacing}">
                                    </label>
                                    <label class="fnt-check-label">
                                        <input type="checkbox" data-fnt-pv-shadow${previewShadow ? ' checked' : ''}>
                                        <span>${escapeHtml(t('fnt_preview_shadow'))}</span>
                                    </label>
                                    <label class="fnt-color-label">
                                        <span>${escapeHtml(t('fnt_preview_shadow_x'))}</span>
                                        <input type="number" class="input-dark mono" data-fnt-pv-shx min="-4" max="4" step="1" value="${shadowX}">
                                    </label>
                                    <label class="fnt-color-label">
                                        <span>${escapeHtml(t('fnt_preview_shadow_y'))}</span>
                                        <input type="number" class="input-dark mono" data-fnt-pv-shy min="-4" max="4" step="1" value="${shadowY}">
                                    </label>
                                    <label class="fnt-color-label">
                                        <span>${escapeHtml(t('fnt_preview_shadow_color'))}</span>
                                        <input type="color" class="fnt-color-input" data-fnt-pv-shcol value="${escapeHtml(shadowColor)}">
                                    </label>
                                    ${previewEncodingHtml}
                                    <button type="button" class="media-btn" data-fnt-copy-preview>${ICONS.copy}<span>${escapeHtml(t('fnt_btn_copy_preview'))}</span></button>
                                </div>
                            </div>
                            <div class="fnt-preview-body">
                                <textarea class="fnt-preview-textarea" data-fnt-pv-text rows="3" placeholder="${escapeHtml(t('fnt_preview_placeholder'))}" spellcheck="false">${escapeHtml(previewText)}</textarea>
                                <div class="fnt-preview-stage" data-fnt-pv-stage>
                                    <canvas data-fnt-pv-canvas></canvas>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="fnt-tab-pane" data-fnt-pane="compare"${activeTab === 'compare' ? '' : ' hidden'}>
                <div class="fnt-diff-studio" data-fnt-diff-studio>
                    <div class="fnt-diff-picker-bar">
                        <span class="fnt-preview-title">${escapeHtml(t('fnt_diff_title'))}</span>
                        <select class="fnt-select" data-fnt-diff-sel></select>
                        <button type="button" class="media-btn" data-fnt-diff-browse>${ICONS.folder}<span>${escapeHtml(t('fnt_diff_btn_browse'))}</span></button>
                        <button type="button" class="media-btn" data-fnt-diff-swap disabled>${ICONS.refresh}<span>${escapeHtml(t('fnt_diff_btn_swap'))}</span></button>
                        <button type="button" class="media-btn" data-fnt-diff-close disabled>${ICONS.close}<span>${escapeHtml(t('fnt_diff_btn_close'))}</span></button>
                    </div>
                    <div class="fnt-diff-content" data-fnt-diff-content>
                        <div class="fnt-diff-empty">${escapeHtml(t('fnt_diff_pick_prompt'))}</div>
                    </div>
                </div>
            </div>
            <div class="fnt-meta-bar" data-fnt-meta>${renderMetaBarHtml(summary)}</div>
        </div>
    `;

    const q = (sel) => mountEl.querySelector(sel);
    const rootEl = q('[data-fnt-root]');
    const metaEl = q('[data-fnt-meta]');
    const diagHostEl = q('[data-fnt-diag-host]');
    const searchInput = q('[data-fnt-search]');
    const hoverReadoutEl = q('[data-fnt-hover-readout]');
    const blocksHostEl = q('[data-fnt-blocks]');
    const detailCanvas = q('[data-fnt-detail-canvas]');
    const detailEmptyEl = q('[data-fnt-detail-empty]');
    const detailStageEl = q('[data-fnt-glyph-stage]');
    const guidesLegendEl = q('[data-fnt-guides-legend]');
    const metricsEl = q('[data-fnt-metrics]');
    const pvTextEl = q('[data-fnt-pv-text]');
    const pvStageEl = q('[data-fnt-pv-stage]');
    const pvCanvas = q('[data-fnt-pv-canvas]');
    const diffSelEl = q('[data-fnt-diff-sel]');
    const diffBrowseBtn = q('[data-fnt-diff-browse]');
    const diffSwapBtn = q('[data-fnt-diff-swap]');
    const diffCloseBtn = q('[data-fnt-diff-close]');
    const diffContentEl = q('[data-fnt-diff-content]');
    const editToggleBtn = q('[data-fnt-edit-toggle]');
    const importTtfBtn = q('[data-fnt-import-ttf]');
    const convertBtn = q('[data-fnt-convert]');
    const coverageBtn = q('[data-fnt-coverage-btn]');
    const editBarEl = q('[data-fnt-edit-bar]');
    const undoBtn = q('[data-fnt-undo]');
    const redoBtn = q('[data-fnt-redo]');
    const addGlyphsBtn = q('[data-fnt-add-glyphs]');
    const dirtyPillEl = q('[data-fnt-dirty-pill]');
    const saveBtn = q('[data-fnt-save]');
    const saveAsBtn = q('[data-fnt-save-as]');
    const batchBarEl = q('[data-fnt-batch-bar]');
    const batchToggleBtn = q('[data-fnt-batch-toggle]');
    const batchCountEl = q('[data-fnt-batch-count]');
    const batchClearBtn = q('[data-fnt-batch-clear]');
    const batchEqDigitsBtn = q('[data-fnt-batch-eq-digits]');
    const walkBarEl = q('[data-fnt-walk-bar]');
    const walkLabelEl = q('[data-fnt-walk-label]');
    const guidesWrapEl = q('[data-fnt-guides-wrap]');
    const guidesChk = q('[data-fnt-guides-chk]');
    const ghostWrapEl = q('[data-fnt-ghost-wrap]');
    const ghostInp = q('[data-fnt-ghost-inp]');
    const drawBarEl = q('[data-fnt-draw-bar]');
    const paintChipEl = q('[data-fnt-paint-chip]');
    const paintIdxInp = q('[data-fnt-paint-idx]');
    const pasteGlyphBtn = q('[data-fnt-paste-glyph]');
    const cloneBaseBtn = q('[data-fnt-clone-base]');
    const cloneBaseLbl = q('[data-fnt-clone-base-lbl]');
    const restoreOrigBtn = q('[data-fnt-restore-orig]');
    const editMetricsBarEl = q('[data-fnt-edit-metrics]');
    const edWidthInp = q('[data-fnt-ed-w]');
    const edHeightInp = q('[data-fnt-ed-h]');
    const edYOffInp = q('[data-fnt-ed-y]');
    const shiftExpandChk = q('[data-fnt-shift-expand]');
    const autoFitOneBtn = q('[data-fnt-autofit-one]');
    const autoFitPadInp = q('[data-fnt-autofit-pad]');
    const centerOneBtn = q('[data-fnt-center-one]');
    const autoUnlinkChk = q('[data-fnt-auto-unlink]');
    const unlinkNowBtn = q('[data-fnt-unlink-now]');
    enhanceNumberSteppers(mountEl);

    // Zoom steppers (min 100% so 1:1 view and Reset-to-100% always work cleanly)
    const detailZoomCtrl = createZoomStepper({
        min: 100,
        max: 2400,
        step: 100,
        value: detailZoomPct,
        showFit: true,
        onChange: (pct) => {
            detailZoomPct = pct;
            renderDetailGlyph();
        },
        onFit: () => {
            const g = selectedCode !== null ? glyphCacheA.get(selectedCode) : null;
            const sw = showBounds ? Math.max(1, summary.fontWidth || 8) : Math.max(1, g ? g.width : 8);
            const sh = showBounds ? Math.max(1, summary.fontHeight || 12) : Math.max(1, g ? g.height : 12);
            const dpr = getDevicePixelRatio();
            const availW = Math.max(80, Math.floor(((detailStageEl ? detailStageEl.clientWidth : 200) - 24) * dpr));
            const availH = Math.max(80, Math.floor(((detailStageEl ? detailStageEl.clientHeight : 160) - 24) * dpr));
            const fit = Math.max(100, Math.min(2400, Math.floor(Math.min(availW / sw, availH / sh)) * 100));
            detailZoomPct = fit;
            detailZoomCtrl.setZoom(fit, true);
            renderDetailGlyph();
        }
    });
    const detailZoomHost = q('[data-fnt-detail-zoom-host]');
    if (detailZoomHost) detailZoomHost.appendChild(detailZoomCtrl.el);

    const previewZoomCtrl = createZoomStepper({
        min: 100,
        max: 600,
        step: 100,
        value: previewZoomPct,
        showFit: true,
        onChange: (pct) => {
            previewZoomPct = pct;
            renderTextPreview();
        },
        onFit: () => {
            previewZoomPct = 200;
            previewZoomCtrl.setZoom(200, true);
            renderTextPreview();
        }
    });
    const previewZoomHost = q('[data-fnt-preview-zoom-host]');
    if (previewZoomHost) previewZoomHost.appendChild(previewZoomCtrl.el);

    // ----- Glyph Fetching & Caching ------------------------------------------

    const fetchGlyphCodes = async (sessionId, cacheMap, codes) => {
        if (!sessionId || !Array.isArray(codes) || codes.length === 0) return;
        const missing = [];
        const seen = new Set();
        for (let i = 0; i < codes.length; i++) {
            const c = Number(codes[i]);
            if (!Number.isInteger(c) || c < 0 || c > 0xFFFF) continue;
            if (cacheMap.has(c) || seen.has(c)) continue;
            seen.add(c);
            missing.push(c);
        }
        for (let off = 0; off < missing.length; off += _FNTV_GLYPH_FETCH_BATCH) {
            if (isStale()) return;
            const slice = missing.slice(off, off + _FNTV_GLYPH_FETCH_BATCH);
            const resp = await api.getFntGlyphs({ sessionId, codes: slice });
            if (isStale()) return;
            const found = new Set();
            const list = (resp && Array.isArray(resp.glyphs)) ? resp.glyphs : [];
            for (let j = 0; j < list.length; j++) {
                const decoded = _fntvDecodeGlyphDto(list[j]);
                if (decoded) {
                    cacheMap.set(decoded.code, decoded);
                    found.add(decoded.code);
                }
            }
            // Mark unmapped requested codes as null so we do not repeatedly refetch them
            for (let j = 0; j < slice.length; j++) {
                if (!found.has(slice[j])) cacheMap.set(slice[j], null);
            }
        }
    };

    const fetchGlyphRange = async (sessionId, cacheMap, start, end) => {
        const result = [];
        let offset = 0;
        while (!isStale()) {
            const resp = await api.getFntGlyphs({
                sessionId,
                start,
                end,
                offset,
                limit: _FNTV_GLYPH_FETCH_BATCH
            });
            if (isStale()) return result;
            const batch = (resp && Array.isArray(resp.glyphs)) ? resp.glyphs : [];
            for (let i = 0; i < batch.length; i++) {
                const decoded = _fntvDecodeGlyphDto(batch[i]);
                if (decoded) {
                    cacheMap.set(decoded.code, decoded);
                    result.push(decoded);
                }
            }
            const total = Number(resp && resp.totalMatching) || result.length;
            offset += batch.length;
            if (batch.length === 0 || offset >= total) break;
        }
        return result;
    };

    // ----- Atlas Canvas Rendering & Selection (Virtualized Viewport) ---------

    const atlasRegistry = new Map(); // blockKey -> virtualized atlas metadata

    const clearAtlasRegistry = () => {
        atlasRegistry.forEach((meta) => {
            if (meta.scrollRaf) {
                cancelAnimationFrame(meta.scrollRaf);
                meta.scrollRaf = 0;
            }
            if (meta.fetchTimer) {
                clearTimeout(meta.fetchTimer);
                meta.fetchTimer = null;
            }
        });
        atlasRegistry.clear();
        loadedBlocks.clear();
    };

    const computeAtlasCols = (wrapEl, tileW, isVirtual = false) => {
        const rawW = (wrapEl && wrapEl.clientWidth > 0)
            ? wrapEl.clientWidth - 10
            : (blocksHostEl && blocksHostEl.clientWidth > 0 ? blocksHostEl.clientWidth - (isVirtual ? 40 : 26) : 360);
        return Math.max(4, Math.floor(Math.max(tileW, rawW) / Math.max(1, tileW)));
    };

    const fetchAtlasPage = async (meta, pageIdx) => {
        if (!meta || isStale() || !ctx.sessionId) return;
        if (meta.loadedPages.has(pageIdx) || meta.inFlightPages.has(pageIdx)) return;
        const offset = pageIdx * _FNTV_ATLAS_PAGE_SIZE;
        if (offset >= meta.totalCount) {
            meta.loadedPages.add(pageIdx);
            return;
        }
        meta.inFlightPages.add(pageIdx);
        const sessionAtCall = ctx.sessionId;
        try {
            const limit = Math.min(_FNTV_ATLAS_PAGE_SIZE, meta.totalCount - offset);
            const resp = await api.getFntGlyphs({
                sessionId: sessionAtCall,
                start: meta.start,
                end: meta.end,
                offset,
                limit
            });
            if (isStale() || ctx.sessionId !== sessionAtCall || atlasRegistry.get(meta.blockIdx) !== meta) return;
            const batch = (resp && Array.isArray(resp.glyphs)) ? resp.glyphs : [];
            const actualTotal = Number(resp && resp.totalMatching);
            if (Number.isInteger(actualTotal) && actualTotal >= 0 && actualTotal !== meta.totalCount) {
                meta.totalCount = actualTotal;
                meta.slots.length = actualTotal;
            }
            for (let i = 0; i < batch.length; i++) {
                const decoded = _fntvDecodeGlyphDto(batch[i]);
                if (decoded) {
                    meta.slots[offset + i] = decoded;
                    glyphCacheA.set(decoded.code, decoded);
                }
            }
            meta.loadedPages.add(pageIdx);
            if (!meta.bodyEl || !meta.bodyEl.hidden) {
                paintAtlasCanvas(meta, { fetchMissing: false });
            }
        } catch (_) {
            // Leave page unmarked so a subsequent scroll or retry can reload it.
        } finally {
            meta.inFlightPages.delete(pageIdx);
        }
    };

    const ensureVisiblePages = (meta, firstIdx, lastIdx, immediate = false) => {
        if (!meta || meta.totalCount <= 0 || firstIdx > lastIdx) return;
        const firstPage = Math.floor(Math.max(0, firstIdx) / _FNTV_ATLAS_PAGE_SIZE);
        const lastPage = Math.floor(Math.min(meta.totalCount - 1, lastIdx) / _FNTV_ATLAS_PAGE_SIZE);
        const missing = [];
        for (let p = firstPage; p <= lastPage; p++) {
            if (!meta.loadedPages.has(p) && !meta.inFlightPages.has(p)) {
                missing.push(p);
            }
        }
        if (missing.length === 0) return;
        const dispatch = () => {
            meta.fetchTimer = null;
            if (isStale() || atlasRegistry.get(meta.blockIdx) !== meta) return;
            if (meta.bodyEl && meta.bodyEl.hidden) return;
            const curFirst = meta.viewStartRow * meta.cols;
            const curLast = Math.min(meta.totalCount - 1, (meta.viewStartRow + meta.viewRows) * meta.cols - 1);
            const pLo = Math.floor(Math.max(0, curFirst) / _FNTV_ATLAS_PAGE_SIZE);
            const pHi = Math.floor(Math.min(meta.totalCount - 1, curLast) / _FNTV_ATLAS_PAGE_SIZE);
            for (let p = pLo; p <= pHi; p++) {
                if (!meta.loadedPages.has(p) && !meta.inFlightPages.has(p)) {
                    fetchAtlasPage(meta, p);
                }
            }
        };
        if (meta.fetchTimer) {
            clearTimeout(meta.fetchTimer);
            meta.fetchTimer = null;
        }
        if (immediate) {
            dispatch();
        } else {
            meta.fetchTimer = setTimeout(dispatch, 32);
        }
    };

    const paintAtlasCanvas = (meta, opts = {}) => {
        if (!meta || !meta.canvas) return;
        if (meta.bodyEl && meta.bodyEl.hidden) return;
        const { fetchMissing = true, immediateFetch = false } = opts;
        const { wrap, spacer, canvas, cellW, cellH, scale, isVirtual } = meta;
        const pad = 3;
        const tileW = cellW * scale + pad * 2;
        const tileH = cellH * scale + pad * 2;
        const dpr = getDevicePixelRatio();
        const cssTileW = tileW / dpr;
        const cssTileH = tileH / dpr;
        const count = Math.max(1, meta.totalCount);

        let cols = computeAtlasCols(wrap, cssTileW, isVirtual);
        let totalRows = Math.ceil(count / cols);
        let totalW = cols * tileW;
        let totalH = totalRows * tileH;

        if (isVirtual && spacer) {
            spacer.style.width = `${totalW / dpr}px`;
            spacer.style.height = `${totalH / dpr}px`;
            // Re-check width once spacer triggers the vertical scrollbar so no horizontal scrollbar appears.
            const adjustedCols = computeAtlasCols(wrap, cssTileW, true);
            if (adjustedCols !== cols) {
                cols = adjustedCols;
                totalRows = Math.ceil(count / cols);
                totalW = cols * tileW;
                totalH = totalRows * tileH;
                spacer.style.width = `${totalW / dpr}px`;
                spacer.style.height = `${totalH / dpr}px`;
            }
        }

        meta.cols = cols;
        meta.tileW = tileW;
        meta.tileH = tileH;

        let startRow = 0;
        let endRow = totalRows - 1;
        if (isVirtual && wrap) {
            const viewH = Math.max(cssTileH * 4, wrap.clientHeight || 360);
            const scrollTop = Math.max(0, wrap.scrollTop || 0);
            const overscan = 2;
            startRow = Math.max(0, Math.floor(scrollTop / cssTileH) - overscan);
            endRow = Math.min(totalRows - 1, Math.ceil((scrollTop + viewH) / cssTileH) + overscan);
        }

        const viewRows = Math.max(1, endRow - startRow + 1);
        const canvasW = totalW;
        const canvasH = viewRows * tileH;
        const canvasTopCss = (startRow * tileH) / dpr;
        meta.viewStartRow = startRow;
        meta.viewRows = viewRows;
        meta.canvasTopPx = canvasTopCss;

        if (canvas.width !== canvasW || canvas.height !== canvasH) {
            canvas.width = canvasW;
            canvas.height = canvasH;
            meta.imgData = null;
        }
        canvas.style.width = `${canvasW / dpr}px`;
        canvas.style.height = `${canvasH / dpr}px`;
        if (isVirtual) {
            canvas.style.top = `${canvasTopCss}px`;
        }
        snapElementToPixel(canvas);

        const g = canvas.getContext('2d');
        if (!g) return;
        g.imageSmoothingEnabled = false;

        if (!meta.imgData || meta.imgData.width !== canvasW || meta.imgData.height !== canvasH) {
            meta.imgData = g.createImageData(canvasW, canvasH);
        }
        const rgba = meta.imgData.data;
        const bgRgb = _fntvParseHexRgb(bgColor, [15, 17, 26]);
        if (_FNTV_IS_LITTLE_ENDIAN) {
            const packedBg = ((255 << 24) | (bgRgb[2] << 16) | (bgRgb[1] << 8) | bgRgb[0]) >>> 0;
            new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2).fill(packedBg);
        } else {
            for (let p = 0; p < rgba.length; p += 4) {
                rgba[p] = bgRgb[0];
                rgba[p + 1] = bgRgb[1];
                rgba[p + 2] = bgRgb[2];
                rgba[p + 3] = 255;
            }
        }

        const style = getRenderStyle(summary);
        const firstIdx = startRow * cols;
        const lastIdx = Math.min(meta.totalCount - 1, (endRow + 1) * cols - 1);
        const sharedCoords = [];
        const batchRects = [];
        let selectedCellRect = null;

        for (let i = firstIdx; i <= lastIdx; i++) {
            const gl = meta.slots[i];
            if (!gl) continue;
            const c = i % cols;
            const localR = Math.floor(i / cols) - startRow;
            const x0 = c * tileW;
            const y0 = localR * tileH;

            if (gl.width > 0 && gl.height > 0) {
                const offX = x0 + pad + Math.max(0, Math.floor((cellW - gl.width) * 0.5)) * scale;
                const offY = y0 + pad + Math.min(Math.max(0, cellH - gl.height), gl.yOffset) * scale;
                _fntvBlitGlyphIntoRgbaScaled(rgba, canvasW, canvasH, gl, offX, offY, scale, style);
            }
            if (showShared && gl.sharedCount > 1) {
                sharedCoords.push(x0 + tileW - 6, y0 + 2);
            }
            if (batchSelectedCodes.size > 0 && batchSelectedCodes.has(gl.code)) {
                batchRects.push(x0 + 1, y0 + 1, tileW - 2, tileH - 2);
            }
            if (gl.code === selectedCode) {
                selectedCellRect = [x0 + 1, y0 + 1, tileW - 2, tileH - 2];
            }
        }

        g.putImageData(meta.imgData, 0, 0);

        if (batchRects.length > 0) {
            g.fillStyle = 'rgba(0, 212, 255, 0.22)';
            g.strokeStyle = 'rgba(0, 212, 255, 0.85)';
            g.lineWidth = 1;
            for (let j = 0; j < batchRects.length; j += 4) {
                g.fillRect(batchRects[j], batchRects[j + 1], batchRects[j + 2], batchRects[j + 3]);
                g.strokeRect(batchRects[j] + 0.5, batchRects[j + 1] + 0.5, batchRects[j + 2] - 1, batchRects[j + 3] - 1);
            }
        }

        // Single batched path for subtle cell grid lines across the visible viewport.
        g.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        g.lineWidth = 1;
        g.beginPath();
        for (let c = 0; c <= cols; c++) {
            const lx = Math.min(canvasW - 0.5, c * tileW + 0.5);
            g.moveTo(lx, 0);
            g.lineTo(lx, canvasH);
        }
        for (let r = 0; r <= viewRows; r++) {
            const ly = Math.min(canvasH - 0.5, r * tileH + 0.5);
            g.moveTo(0, ly);
            g.lineTo(canvasW, ly);
        }
        g.stroke();

        if (sharedCoords.length > 0) {
            g.fillStyle = '#ecc94b';
            for (let j = 0; j < sharedCoords.length; j += 2) {
                g.fillRect(sharedCoords[j], sharedCoords[j + 1], 4, 4);
            }
        }
        if (selectedCellRect) {
            g.strokeStyle = '#00ffaa';
            g.lineWidth = 2;
            g.strokeRect(selectedCellRect[0], selectedCellRect[1], selectedCellRect[2], selectedCellRect[3]);
        }

        if (fetchMissing && meta.totalCount > 0) {
            ensureVisiblePages(meta, firstIdx, lastIdx, immediateFetch);
        }
    };

    const repaintAllAtlases = () => {
        atlasRegistry.forEach((meta) => {
            if (!meta.bodyEl || !meta.bodyEl.hidden) {
                paintAtlasCanvas(meta, { fetchMissing: true, immediateFetch: false });
            }
        });
    };

    const bindAtlasInteractions = (meta) => {
        const { canvas, wrap, isVirtual } = meta;
        const pickSlotAt = (ev) => {
            const rect = canvas.getBoundingClientRect();
            const scaleX = canvas.width / Math.max(1, rect.width);
            const scaleY = canvas.height / Math.max(1, rect.height);
            const x = (ev.clientX - rect.left) * scaleX;
            const y = (ev.clientY - rect.top) * scaleY;
            const col = Math.floor(x / Math.max(1, meta.tileW));
            const localRow = Math.floor(y / Math.max(1, meta.tileH));
            if (col < 0 || col >= meta.cols || localRow < 0) return null;
            const row = meta.viewStartRow + localRow;
            const idx = row * meta.cols + col;
            const gl = (idx >= 0 && idx < meta.totalCount) ? (meta.slots[idx] || null) : null;
            return gl ? { gl, idx } : null;
        };
        canvas.addEventListener('mousemove', (ev) => {
            const hit = pickSlotAt(ev);
            const gl = hit ? hit.gl : null;
            if (!hoverReadoutEl) return;
            if (!gl) {
                hoverReadoutEl.textContent = '';
                return;
            }
            const ch = _fntvDecodeCodePoint(gl.code, summary.isUnicode, encoding);
            hoverReadoutEl.textContent = `${_fntvFormatCodeLabel(gl.code, summary.isUnicode)}${ch ? ` "${ch}"` : ''} · ${gl.width}×${gl.height}`;
        });
        canvas.addEventListener('mouseleave', () => {
            if (hoverReadoutEl) hoverReadoutEl.textContent = '';
        });
        canvas.addEventListener('click', (ev) => {
            const hit = pickSlotAt(ev);
            if (!hit) return;
            const { gl, idx } = hit;
            if (editMode && ev.shiftKey && lastBatchAnchor && lastBatchAnchor.meta === meta) {
                const lo = Math.min(lastBatchAnchor.idx, idx);
                const hi = Math.max(lastBatchAnchor.idx, idx);
                for (let k = lo; k <= hi; k++) {
                    if (meta.slots[k]) batchSelectedCodes.add(meta.slots[k].code);
                }
                syncBatchChrome();
                paintAtlasCanvas(meta, { fetchMissing: false });
                return;
            }
            if (editMode && (multiSelectMode || ev.ctrlKey || ev.metaKey)) {
                if (batchSelectedCodes.has(gl.code)) batchSelectedCodes.delete(gl.code);
                else batchSelectedCodes.add(gl.code);
                lastBatchAnchor = { meta, idx };
                syncBatchChrome();
                paintAtlasCanvas(meta, { fetchMissing: false });
                return;
            }
            lastBatchAnchor = { meta, idx };
            selectGlyph(gl.code);
        });
        if (isVirtual && wrap) {
            wrap.addEventListener('scroll', () => {
                if (meta.scrollRaf) return;
                meta.scrollRaf = requestAnimationFrame(() => {
                    meta.scrollRaf = 0;
                    if (isStale() || atlasRegistry.get(meta.blockIdx) !== meta) return;
                    paintAtlasCanvas(meta, { fetchMissing: true, immediateFetch: false });
                });
            }, { passive: true });
        }
    };

    // ----- Selected Glyph Detail Card & Guided Pixel Editor ------------------

    const syncPaintChip = () => {
        if (!paintChipEl) return;
        const rgb = (activePaletteRgb8 && activePaletteRgb8[paintColorIdx]) || [255, 255, 255];
        paintChipEl.style.background = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    };

    const syncBatchChrome = () => {
        const n = batchSelectedCodes.size;
        if (batchToggleBtn) batchToggleBtn.classList.toggle('btn-accent', multiSelectMode);
        if (batchCountEl) batchCountEl.textContent = t('fnt_batch_selected_count', { count: n });
        if (batchClearBtn) batchClearBtn.disabled = n === 0;
        mountEl.querySelectorAll('[data-fnt-batch-act]').forEach((btn) => {
            btn.disabled = n === 0;
        });
    };

    const syncWalkBar = () => {
        if (!walkBarEl || !walkLabelEl) return;
        if (walkQueue.length === 0) {
            walkBarEl.hidden = true;
            return;
        }
        walkIdx = Math.max(0, Math.min(walkQueue.length - 1, walkIdx));
        const cp = walkQueue[walkIdx];
        const ch = _fntvDecodeCodePoint(cp, summary.isUnicode, encoding);
        walkBarEl.hidden = false;
        walkLabelEl.textContent = t('fnt_walk_status', {
            current: walkIdx + 1,
            total: walkQueue.length,
            code: _fntvFormatCodeLabel(cp, summary.isUnicode) + (ch ? ` "${ch}"` : '')
        });
    };

    const syncGuidesLegend = () => {
        if (!guidesLegendEl) return;
        const g = summary && summary.autoGuides;
        if (!editMode || !showAutoGuides || !g) {
            guidesLegendEl.hidden = true;
            return;
        }
        const entries = [
            { val: g.capTop, cls: 'is-cap', label: t('fnt_guide_cap_top') },
            { val: g.xTop, cls: 'is-x', label: t('fnt_guide_x_top') },
            { val: g.baseline, cls: 'is-base', label: t('fnt_guide_baseline') },
            { val: g.descenderBottom, cls: 'is-desc', label: t('fnt_guide_descender') }
        ].filter((item) => item.val !== null && item.val !== undefined);
        if (entries.length === 0) {
            guidesLegendEl.hidden = true;
            return;
        }
        guidesLegendEl.innerHTML = entries.map((item) => (
            `<span class="fnt-guide-legend-item"><span class="fnt-guide-swatch ${item.cls}"></span><span>${escapeHtml(item.label)} (Y=${Number(item.val)})</span></span>`
        )).join('');
        guidesLegendEl.hidden = false;
    };

    const syncEditChrome = () => {
        const isDirty = Boolean(summary && summary.dirty);
        if (editToggleBtn) {
            editToggleBtn.classList.toggle('btn-accent', editMode);
            editToggleBtn.classList.toggle('is-dirty', isDirty);
        }
        if (editBarEl) editBarEl.hidden = !editMode && !isDirty;
        if (undoBtn) undoBtn.disabled = !summary || !summary.canUndo;
        if (redoBtn) redoBtn.disabled = !summary || !summary.canRedo;
        if (dirtyPillEl) dirtyPillEl.hidden = !isDirty;
        if (saveBtn) saveBtn.disabled = !isDirty;
        if (batchBarEl) batchBarEl.hidden = !editMode;
        if (guidesWrapEl) guidesWrapEl.hidden = !editMode;
        if (ghostWrapEl) ghostWrapEl.hidden = !editMode;
        if (drawBarEl) drawBarEl.hidden = !editMode;
        if (editMetricsBarEl) editMetricsBarEl.hidden = !editMode;
        if (detailCanvas) detailCanvas.classList.toggle('is-editable', editMode);
        syncGuidesLegend();
        syncPaintChip();
        syncBatchChrome();
        syncWalkBar();
    };

    const setEditMode = (nextOn) => {
        editMode = Boolean(nextOn);
        syncEditChrome();
        renderDetailGlyph();
    };

    const renderDetailGlyph = () => {
        if (!detailCanvas || !metricsEl) return;
        const gl = strokeWorkingGlyph && strokeWorkingGlyph.code === selectedCode
            ? strokeWorkingGlyph
            : (selectedCode !== null ? glyphCacheA.get(selectedCode) : null);
        if (!gl) {
            detailCanvas.hidden = true;
            if (detailEmptyEl) {
                detailEmptyEl.hidden = false;
                detailEmptyEl.textContent = t('fnt_glyph_select_hint');
            }
            metricsEl.innerHTML = '';
            if (unlinkNowBtn) unlinkNowBtn.hidden = true;
            return;
        }
        detailCanvas.hidden = false;
        if (detailEmptyEl) detailEmptyEl.hidden = true;
        const style = getRenderStyle(summary);
        const includeBounds = showBounds || editMode;
        const raw = _fntvRenderGlyphRgba(gl, summary, style, {
            includeCellBounds: includeBounds,
            transparentBg: true
        });
        const ghostGl = (editMode && ghostCode !== null && ghostCode !== gl.code)
            ? (glyphCacheA.get(ghostCode) || null)
            : null;
        _fntvDrawRgbaToZoomCanvas(detailCanvas, raw.rgba, raw.width, raw.height, detailZoomPct, {
            showGrid,
            showBounds: includeBounds,
            cellW: summary.fontWidth,
            cellH: summary.fontHeight,
            glyphW: gl.width,
            glyphH: gl.height,
            glyphY: gl.yOffset,
            bgColor,
            ghostGlyph: ghostGl,
            showAutoGuides: editMode && showAutoGuides,
            autoGuides: summary.autoGuides || null
        });
        syncGuidesLegend();

        // Sync editable metric steppers & base-clone hint
        if (edWidthInp && document.activeElement !== edWidthInp) edWidthInp.value = String(gl.width);
        if (edHeightInp && document.activeElement !== edHeightInp) edHeightInp.value = String(gl.height);
        if (edYOffInp && document.activeElement !== edYOffInp) edYOffInp.value = String(gl.yOffset);
        if (unlinkNowBtn) unlinkNowBtn.hidden = !(summary.isUnicode && gl.sharedCount > 1);
        if (cloneBaseLbl) {
            const baseCp = _fntvLatinBaseChar(gl.code);
            if (baseCp !== null) {
                cloneBaseLbl.textContent = t('fnt_btn_clone_base_hint', { ch: String.fromCharCode(baseCp) });
            } else {
                cloneBaseLbl.textContent = t('fnt_btn_clone_base');
            }
        }

        const ch = _fntvDecodeCodePoint(gl.code, summary.isUnicode, encoding);
        const codeLabel = _fntvFormatCodeLabel(gl.code, summary.isUnicode);
        const sharedText = gl.sharedCount > 1
            ? t('fnt_glyph_shared_info', { count: gl.sharedCount })
            : t('fnt_glyph_unique_info');
        const codeChipsHtml =
            `<button type="button" class="fnt-copy-chip" data-fnt-copy-text="${escapeHtml(codeLabel)}" data-tooltip="${escapeHtml(t('fnt_copy_code_tip'))}">${escapeHtml(codeLabel)}${ICONS.copy}</button>` +
            (ch ? `<button type="button" class="fnt-copy-chip is-char" data-fnt-copy-text="${escapeHtml(ch)}" data-tooltip="${escapeHtml(t('fnt_copy_char_tip'))}">&quot;${escapeHtml(ch)}&quot;${ICONS.copy}</button>` : '');
        const rows = [
            [t('fnt_glyph_size'), gl.width > 0 && gl.height > 0 ? `${gl.width} × ${gl.height} px` : t('fnt_glyph_empty')],
            [t('fnt_glyph_yoffset'), `${gl.yOffset} px`],
            [t('fnt_glyph_block'), `#${gl.blockIndex} · ${sharedText}`]
        ];
        metricsEl.innerHTML =
            `<span class="fnt-metrics-key">${escapeHtml(t('fnt_glyph_code'))}</span><span class="fnt-metrics-val">${codeChipsHtml}</span>` +
            rows.map(([k, v]) => (
                `<span class="fnt-metrics-key">${escapeHtml(k)}</span><span class="fnt-metrics-val">${escapeHtml(v)}</span>`
            )).join('');
        metricsEl.querySelectorAll('[data-fnt-copy-text]').forEach((btn) => {
            btn.addEventListener('click', () => _fntvCopyTextToClipboard(btn.getAttribute('data-fnt-copy-text')));
        });
        refreshTooltips(metricsEl);
    };

    const selectGlyph = (code) => {
        const prevCode = selectedCode;
        selectedCode = code;
        atlasRegistry.forEach((meta) => {
            if (meta.bodyEl && meta.bodyEl.hidden) return;
            const hitPrev = prevCode !== null && prevCode >= meta.start && prevCode <= meta.end;
            const hitNext = code !== null && code >= meta.start && code <= meta.end;
            if (hitPrev || hitNext) {
                paintAtlasCanvas(meta, { fetchMissing: false });
            }
        });
        renderDetailGlyph();
    };

    // ----- Blocks & Atlas Builder --------------------------------------------

    const renderBlocksList = async () => {
        if (!blocksHostEl) return;
        clearAtlasRegistry();
        blocksHostEl.innerHTML = '';

        const cellW = Math.max(6, Math.min(32, Number(summary.fontWidth) || 8));
        const cellH = Math.max(6, Math.min(32, Number(summary.fontHeight) || 12));
        const atlasScale = (cellW <= 12 && cellH <= 14) ? 2 : 1;

        if (!summary.isUnicode) {
            const endCode = Math.max(255, (Number(summary.symbolCount) || 256) - 1);
            const glyphs = await fetchGlyphRange(ctx.sessionId, glyphCacheA, 0, endCode);
            if (isStale()) return;
            loadedBlocks.set(0, glyphs);
            const wrap = document.createElement('div');
            wrap.className = 'fnt-atlas-canvas-wrap';
            const cvs = document.createElement('canvas');
            cvs.className = 'fnt-atlas-canvas';
            wrap.appendChild(cvs);
            blocksHostEl.appendChild(wrap);
            const meta = {
                blockIdx: 0,
                start: 0,
                end: endCode,
                totalCount: glyphs.length,
                isVirtual: false,
                bodyEl: null,
                wrap,
                spacer: null,
                canvas: cvs,
                slots: glyphs,
                loadedPages: new Set([0]),
                inFlightPages: new Set(),
                scrollRaf: 0,
                fetchTimer: null,
                cols: 16,
                cellW,
                cellH,
                scale: atlasScale,
                tileW: cellW * atlasScale + 6,
                tileH: cellH * atlasScale + 6,
                viewStartRow: 0,
                viewRows: 0,
                canvasTopPx: 0,
                imgData: null
            };
            atlasRegistry.set(0, meta);
            bindAtlasInteractions(meta);
            paintAtlasCanvas(meta, { fetchMissing: false });
            const firstNonEmpty = glyphs.find((g) => g.code >= 0x41 && g.width > 0) || glyphs.find((g) => g.width > 0) || glyphs[0];
            if (firstNonEmpty) selectGlyph(firstNonEmpty.code);
            return;
        }

        const blocks = Array.isArray(summary.blocks) && summary.blocks.length > 0
            ? summary.blocks
            : [{ name: 'Unicode', start: 0, end: 0xFFFF, count: summary.definedGlyphCount || 0, sharedCount: summary.sharedGlyphCount || 0 }];

        const loadBlockIntoBody = async (idx, block, bodyEl) => {
            const existing = atlasRegistry.get(idx);
            if (existing) {
                paintAtlasCanvas(existing, { fetchMissing: true, immediateFetch: true });
                return existing;
            }
            const totalCount = Math.max(0, Number(block.count ?? block.glyphCount ?? 0));
            const isVirtual = totalCount > _FNTV_ATLAS_VIRTUAL_THRESHOLD;
            bodyEl.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = isVirtual ? 'fnt-atlas-canvas-wrap is-virtual' : 'fnt-atlas-canvas-wrap';
            const cvs = document.createElement('canvas');
            cvs.className = isVirtual ? 'fnt-atlas-canvas is-virtual' : 'fnt-atlas-canvas';
            let spacer = null;
            if (isVirtual) {
                spacer = document.createElement('div');
                spacer.className = 'fnt-atlas-spacer';
                spacer.appendChild(cvs);
                wrap.appendChild(spacer);
            } else {
                wrap.appendChild(cvs);
            }
            bodyEl.appendChild(wrap);
            const meta = {
                blockIdx: idx,
                start: Number(block.start || 0),
                end: Number(block.end || 0xFFFF),
                totalCount,
                isVirtual,
                bodyEl,
                wrap,
                spacer,
                canvas: cvs,
                slots: new Array(totalCount),
                loadedPages: new Set(),
                inFlightPages: new Set(),
                scrollRaf: 0,
                fetchTimer: null,
                cols: 16,
                cellW,
                cellH,
                scale: atlasScale,
                tileW: cellW * atlasScale + 6,
                tileH: cellH * atlasScale + 6,
                viewStartRow: 0,
                viewRows: 0,
                canvasTopPx: 0,
                imgData: null
            };
            atlasRegistry.set(idx, meta);
            loadedBlocks.set(idx, meta.slots);
            bindAtlasInteractions(meta);
            paintAtlasCanvas(meta, { fetchMissing: false });
            if (totalCount > 0) {
                await fetchAtlasPage(meta, 0);
                if (!isStale() && atlasRegistry.get(idx) === meta) {
                    paintAtlasCanvas(meta, { fetchMissing: true, immediateFetch: true });
                }
            }
            return meta;
        };

        blocks.forEach((blk, idx) => {
            const acc = document.createElement('div');
            acc.className = 'fnt-block-acc';
            acc.setAttribute('data-fnt-block-idx', String(idx));
            const sharedBadge = Number(blk.sharedCount) > 0
                ? `<span class="fnt-block-shared-badge">${escapeHtml(t('fnt_block_shared_badge', { count: Number(blk.sharedCount).toLocaleString(locale) }))}</span>`
                : '';
            const countNum = Number(blk.count ?? blk.glyphCount ?? 0);
            acc.innerHTML = `
                <button type="button" class="fnt-block-header" data-fnt-block-toggle="${idx}">
                    <span class="fnt-block-title"><span class="fnt-block-chevron">${idx === 0 ? '▾' : '▸'}</span> ${escapeHtml(blk.name || `Block ${idx}`)}</span>
                    <span class="fnt-block-counts">U+${Number(blk.start || 0).toString(16).toUpperCase().padStart(4, '0')}–U+${Number(blk.end || 0).toString(16).toUpperCase().padStart(4, '0')} · ${countNum.toLocaleString(locale)} ${sharedBadge}</span>
                </button>
                <div class="fnt-block-body"${idx === 0 ? '' : ' hidden'}></div>
            `;
            const hdr = acc.querySelector('[data-fnt-block-toggle]');
            const chev = acc.querySelector('.fnt-block-chevron');
            const body = acc.querySelector('.fnt-block-body');
            hdr.addEventListener('click', () => {
                const opening = body.hidden;
                body.hidden = !opening;
                chev.textContent = opening ? '▾' : '▸';
                if (opening) loadBlockIntoBody(idx, blk, body);
            });
            blocksHostEl.appendChild(acc);
        });

        // Auto-load first Unicode block (typically Basic Latin)
        const firstBody = blocksHostEl.querySelector('[data-fnt-block-idx="0"] .fnt-block-body');
        if (firstBody && blocks[0]) {
            const meta = await loadBlockIntoBody(0, blocks[0], firstBody);
            if (!isStale() && meta && meta.slots.length > 0) {
                const pick = meta.slots.find((g) => g && g.code === 0x41 && g.width > 0)
                    || meta.slots.find((g) => g && g.width > 0)
                    || meta.slots[0];
                if (pick) selectGlyph(pick.code);
            }
        }
    };

    // ----- Live Multi-Line Text Preview --------------------------------------

    const collectCodesForText = (text, sum) => {
        const codes = [];
        const chars = Array.from(String(text || ''));
        for (let i = 0; i < chars.length; i++) {
            const ch = chars[i];
            if (ch === '\n' || ch === '\r') continue;
            const code = _fntvEncodeCharToCode(ch, Boolean(sum && sum.isUnicode), encoding);
            if (code !== null) codes.push(code);
        }
        return codes;
    };

    const renderTextPreview = async () => {
        if (!pvCanvas || isStale()) return;
        const needed = collectCodesForText(previewText, summary);
        await fetchGlyphCodes(ctx.sessionId, glyphCacheA, needed);
        if (isStale()) return;
        const zoomFactor = Math.max(0.25, (Number(previewZoomPct) || 200) / 100);
        const dpr = getDevicePixelRatio();
        const stageInnerW = pvStageEl && pvStageEl.clientWidth > 0
            ? Math.max(80, pvStageEl.clientWidth - 36)
            : 440;
        const rendered = _fntvRenderTextRgba(previewText, summary, glyphCacheA, getRenderStyle(summary), {
            encoding,
            spacing: previewSpacing,
            wrap: previewWrap,
            maxWidthPx: Math.floor((stageInnerW * dpr) / zoomFactor),
            shadow: previewShadow,
            shadowX,
            shadowY,
            shadowColor,
            transparentBg: false,
            bgColor
        });
        _fntvDrawRgbaToZoomCanvas(pvCanvas, rendered.rgba, rendered.width, rendered.height, previewZoomPct);
    };

    const scheduleTextPreview = () => {
        if (previewTimer) clearTimeout(previewTimer);
        previewTimer = setTimeout(() => {
            previewTimer = null;
            renderTextPreview();
            if (activeTab === 'compare' && compareSummary) renderDiffTextStack();
        }, 60);
    };

    // ----- Compare Tab (2-FNT Visual Diff & Merge Studio) --------------------

    let diffZoomCtrl = null;

    const getDisplayFontNames = () => {
        const sameName = primaryName && compareName && primaryName.toLowerCase() === compareName.toLowerCase();
        if (!sameName) {
            return { labelA: primaryName, labelB: compareName };
        }
        const origA = _fntvTargetOriginLabel(primaryTarget);
        const origB = _fntvTargetOriginLabel(compareTarget);
        return {
            labelA: origA ? `${primaryName} (${origA})` : primaryName,
            labelB: origB ? `${compareName} (${origB})` : compareName
        };
    };

    const syncDiffBatchBar = () => {
        const applyBtn = mountEl.querySelector('[data-fnt-diff-apply-sel]');
        const clearBtn = mountEl.querySelector('[data-fnt-diff-clear-sel]');
        const n = diffCheckedCodes.size;
        if (applyBtn) {
            applyBtn.disabled = n === 0;
            applyBtn.textContent = t('fnt_diff_apply_selected', { count: n });
        }
        if (clearBtn) clearBtn.disabled = n === 0;
    };

    const applyDiffMergeCodes = async (codes) => {
        if (!ctx.compareSessionId || !Array.isArray(codes) || codes.length === 0) return;
        const applied = await applyEditOpAndSync({
            kind: 'applyDiffFromSession',
            sourceSessionId: ctx.compareSessionId,
            codes,
            allowDelete: true
        }, {
            toastMsg: t('fnt_diff_merged_toast', { count: codes.length })
        });
        if (applied) {
            codes.forEach((c) => diffCheckedCodes.delete(c));
        }
    };

    const populateDiffPicker = () => {
        if (!diffSelEl) return;
        const candidates = _fntvCollectPaneFntCandidates(pane, _fntvTargetKey(primaryTarget));
        if (candidates.length === 0) {
            diffSelEl.innerHTML = `<option value="">${escapeHtml(t('fnt_diff_pick_pane_empty'))}</option>`;
            return;
        }
        const curKey = compareTarget ? _fntvTargetKey(compareTarget) : '';
        diffSelEl.innerHTML = [
            `<option value="">${escapeHtml(t('fnt_diff_pick_pane_ph'))}</option>`,
            ...candidates.map((c, idx) => (
                `<option value="${idx}"${c.key === curKey ? ' selected' : ''}>${escapeHtml(c.label)}</option>`
            ))
        ].join('');
        diffSelEl._candidates = candidates;
    };

    const getFilteredDiffEntries = () => {
        if (!compareDiff || !Array.isArray(compareDiff.entries)) return [];
        const qCode = diffSearch.trim()
            ? _fntvParseSearchCode(diffSearch, Boolean(summary.isUnicode || (compareSummary && compareSummary.isUnicode)), encoding)
            : null;
        const qLower = diffSearch.trim().toLowerCase();
        return compareDiff.entries.filter((item) => {
            if (diffFilter !== 'all' && item.status !== diffFilter) return false;
            if (!qLower) return true;
            if (qCode !== null && item.code === qCode) return true;
            const hex = item.code.toString(16).toLowerCase();
            return hex.includes(qLower) || String(item.code).includes(qLower);
        });
    };

    const renderDiffTextStack = async () => {
        const stackA = mountEl.querySelector('[data-fnt-diff-txt-a]');
        const stackB = mountEl.querySelector('[data-fnt-diff-txt-b]');
        if (!stackA || !stackB || !compareSummary || !ctx.compareSessionId) return;
        const codesA = collectCodesForText(previewText, summary);
        const codesB = collectCodesForText(previewText, compareSummary);
        await Promise.all([
            fetchGlyphCodes(ctx.sessionId, glyphCacheA, codesA),
            fetchGlyphCodes(ctx.compareSessionId, glyphCacheB, codesB)
        ]);
        if (isStale()) return;
        const diffStage = stackA.parentElement;
        const diffInnerW = diffStage && diffStage.clientWidth > 0 ? Math.max(80, diffStage.clientWidth - 36) : 440;
        const diffMaxW = Math.floor(diffInnerW / 2);
        const rA = _fntvRenderTextRgba(previewText, summary, glyphCacheA, getRenderStyle(summary), {
            encoding, spacing: previewSpacing, wrap: previewWrap, maxWidthPx: diffMaxW, shadow: previewShadow, shadowX, shadowY, shadowColor, transparentBg: false, bgColor
        });
        const rB = _fntvRenderTextRgba(previewText, compareSummary, glyphCacheB, getRenderStyle(compareSummary), {
            encoding, spacing: previewSpacing, wrap: previewWrap, maxWidthPx: diffMaxW, shadow: previewShadow, shadowX, shadowY, shadowColor, transparentBg: false, bgColor
        });
        _fntvDrawRgbaToZoomCanvas(stackA, rA.rgba, rA.width, rA.height, 200);
        _fntvDrawRgbaToZoomCanvas(stackB, rB.rgba, rB.width, rB.height, 200);
    };

    const renderDiffDetail = async () => {
        const triWrap = mountEl.querySelector('[data-fnt-diff-detail]');
        if (!triWrap || !compareDiff || !compareSummary) return;
        const entryItem = (compareDiff.entries || []).find((e) => e.code === selectedDiffCode);
        if (!entryItem) {
            triWrap.innerHTML = `<div class="search-history-empty">${escapeHtml(t('fnt_glyph_select_hint'))}</div>`;
            return;
        }
        await Promise.all([
            fetchGlyphCodes(ctx.sessionId, glyphCacheA, [entryItem.code]),
            fetchGlyphCodes(ctx.compareSessionId, glyphCacheB, [entryItem.code])
        ]);
        if (isStale()) return;
        const gA = glyphCacheA.get(entryItem.code) || null;
        const gB = glyphCacheB.get(entryItem.code) || null;
        const tri = _fntvBuildDiffTriRgba(gA, gB, getRenderStyle(summary), getRenderStyle(compareSummary));
        const isUni = Boolean(summary.isUnicode || compareSummary.isUnicode);
        const ch = _fntvDecodeCodePoint(entryItem.code, isUni, encoding);
        const diffCodeLabel = _fntvFormatCodeLabel(entryItem.code, isUni);
        const { labelA, labelB } = getDisplayFontNames();
        const mergeBtnLabel = entryItem.status === 'removed'
            ? t('fnt_diff_merge_delete_a')
            : (entryItem.status === 'added' ? t('fnt_diff_merge_add_a') : t('fnt_diff_merge_replace_a'));

        triWrap.innerHTML = `
            <div class="fnt-detail-header">
                <button type="button" class="fnt-copy-chip" data-fnt-copy-text="${escapeHtml(diffCodeLabel)}" data-tooltip="${escapeHtml(t('fnt_copy_code_tip'))}">${escapeHtml(diffCodeLabel)}${ICONS.copy}</button>
                ${ch ? `<button type="button" class="fnt-copy-chip is-char" data-fnt-copy-text="${escapeHtml(ch)}" data-tooltip="${escapeHtml(t('fnt_copy_char_tip'))}">&quot;${escapeHtml(ch)}&quot;${ICONS.copy}</button>` : ''}
                <span class="fnt-diff-status is-${escapeHtml(entryItem.status)}">${escapeHtml(t(`fnt_diff_status_${entryItem.status}`))}</span>
                <span class="fnt-meta-pill">${escapeHtml(t('fnt_diff_changed_pixels', { count: entryItem.changedPixels || 0 }))}</span>
                <button type="button" class="media-btn ${entryItem.status === 'removed' ? 'is-danger' : 'btn-accent'}" data-fnt-diff-merge-one>${ICONS.check}<span>${escapeHtml(mergeBtnLabel)}</span></button>
                <div data-fnt-diff-zoom-host style="margin-left:auto;"></div>
            </div>
            <div class="fnt-diff-tri-grid">
                <div class="fnt-diff-canvas-card">
                    <div class="fnt-diff-canvas-label">${escapeHtml(t('fnt_diff_font_a'))}: ${escapeHtml(labelA)}</div>
                    <div class="fnt-diff-canvas-stage"><canvas data-fnt-tri-a></canvas></div>
                </div>
                <div class="fnt-diff-canvas-card">
                    <div class="fnt-diff-canvas-label">${escapeHtml(t('fnt_diff_font_b'))}: ${escapeHtml(labelB)}</div>
                    <div class="fnt-diff-canvas-stage"><canvas data-fnt-tri-b></canvas></div>
                </div>
                <div class="fnt-diff-canvas-card">
                    <div class="fnt-diff-canvas-label">${escapeHtml(t('fnt_diff_overlay'))}</div>
                    <div class="fnt-diff-canvas-stage"><canvas data-fnt-tri-d></canvas></div>
                </div>
            </div>
            <div class="fnt-diff-copy-row">
                <button type="button" class="media-btn" data-fnt-copy-tri="a">${ICONS.copy}<span>${escapeHtml(t('fnt_diff_copy_a'))}</span></button>
                <button type="button" class="media-btn" data-fnt-copy-tri="b">${ICONS.copy}<span>${escapeHtml(t('fnt_diff_copy_b'))}</span></button>
                <button type="button" class="media-btn" data-fnt-copy-tri="d">${ICONS.copy}<span>${escapeHtml(t('fnt_diff_copy_overlay'))}</span></button>
            </div>
            <div class="fnt-diff-legend">
                <span class="fnt-diff-legend-item"><span class="fnt-diff-legend-swatch is-added"></span>${escapeHtml(t('fnt_diff_legend_added'))}</span>
                <span class="fnt-diff-legend-item"><span class="fnt-diff-legend-swatch is-removed"></span>${escapeHtml(t('fnt_diff_legend_removed'))}</span>
                <span class="fnt-diff-legend-item"><span class="fnt-diff-legend-swatch is-modified"></span>${escapeHtml(t('fnt_diff_legend_modified'))}</span>
            </div>
            <div class="fnt-metrics-grid">
                <span class="fnt-metrics-key">${escapeHtml(t('fnt_diff_font_a'))}</span>
                <span class="fnt-metrics-val">${entryItem.leftWidth}×${entryItem.leftHeight} (Y: ${entryItem.leftYOffset})</span>
                <span class="fnt-metrics-key">${escapeHtml(t('fnt_diff_font_b'))}</span>
                <span class="fnt-metrics-val">${entryItem.rightWidth}×${entryItem.rightHeight} (Y: ${entryItem.rightYOffset})</span>
            </div>
        `;

        const drawTri = () => {
            const drawOpts = { showGrid, bgColor };
            _fntvDrawRgbaToZoomCanvas(triWrap.querySelector('[data-fnt-tri-a]'), tri.rgbaA, tri.width, tri.height, diffZoomPct, drawOpts);
            _fntvDrawRgbaToZoomCanvas(triWrap.querySelector('[data-fnt-tri-b]'), tri.rgbaB, tri.width, tri.height, diffZoomPct, drawOpts);
            _fntvDrawRgbaToZoomCanvas(triWrap.querySelector('[data-fnt-tri-d]'), tri.rgbaDiff, tri.width, tri.height, diffZoomPct, drawOpts);
        };
        diffZoomCtrl = createZoomStepper({
            min: 100,
            max: 2000,
            step: 100,
            value: diffZoomPct,
            showFit: true,
            onChange: (pct) => { diffZoomPct = pct; drawTri(); },
            onFit: () => {
                const stEl = triWrap.querySelector('.fnt-diff-canvas-stage');
                const dpr = getDevicePixelRatio();
                const availW = Math.max(60, Math.floor(((stEl ? stEl.clientWidth : 160) - 20) * dpr));
                const availH = Math.max(60, Math.floor(((stEl ? stEl.clientHeight : 140) - 20) * dpr));
                const sw = Math.max(1, tri.width || 8);
                const sh = Math.max(1, tri.height || 12);
                const fit = Math.max(100, Math.min(2000, Math.floor(Math.min(availW / sw, availH / sh)) * 100));
                diffZoomPct = fit;
                diffZoomCtrl.setZoom(fit, true);
                drawTri();
            }
        });
        const zHost = triWrap.querySelector('[data-fnt-diff-zoom-host]');
        if (zHost) zHost.appendChild(diffZoomCtrl.el);
        drawTri();

        const mergeOneBtn = triWrap.querySelector('[data-fnt-diff-merge-one]');
        if (mergeOneBtn) {
            mergeOneBtn.addEventListener('click', () => applyDiffMergeCodes([entryItem.code]));
        }

        triWrap.querySelectorAll('[data-fnt-copy-text]').forEach((btn) => {
            btn.addEventListener('click', () => _fntvCopyTextToClipboard(btn.getAttribute('data-fnt-copy-text')));
        });
        triWrap.querySelectorAll('[data-fnt-copy-tri]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const which = btn.getAttribute('data-fnt-copy-tri');
                if (which === 'a') _fntvCopyRgbaAsPng(tri.rgbaA, tri.width, tri.height);
                else if (which === 'b') _fntvCopyRgbaAsPng(tri.rgbaB, tri.width, tri.height);
                else _fntvCopyRgbaAsPng(tri.rgbaDiff, tri.width, tri.height);
            });
        });
        refreshTooltips(triWrap);
    };

    const renderDiffListPage = async () => {
        const listEl = mountEl.querySelector('[data-fnt-diff-list]');
        const pagerEl = mountEl.querySelector('[data-fnt-diff-pager]');
        if (!listEl || !compareDiff) return;
        const filtered = getFilteredDiffEntries();
        if (filtered.length === 0) {
            listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(compareDiff.entries.length === 0 ? t('fnt_diff_identical') : t('fnt_diff_no_matches'))}</div>`;
            if (pagerEl) pagerEl.innerHTML = '';
            return;
        }
        const totalPages = Math.max(1, Math.ceil(filtered.length / _FNTV_DIFF_PAGE_SIZE));
        diffPage = Math.max(0, Math.min(totalPages - 1, diffPage));
        const slice = filtered.slice(diffPage * _FNTV_DIFF_PAGE_SIZE, (diffPage + 1) * _FNTV_DIFF_PAGE_SIZE);
        const pageCodes = slice.map((e) => e.code);
        await Promise.all([
            fetchGlyphCodes(ctx.sessionId, glyphCacheA, pageCodes),
            fetchGlyphCodes(ctx.compareSessionId, glyphCacheB, pageCodes)
        ]);
        if (isStale()) return;

        const isUni = Boolean(summary.isUnicode || (compareSummary && compareSummary.isUnicode));
        listEl.innerHTML = slice.map((item) => {
            const ch = _fntvDecodeCodePoint(item.code, isUni, encoding);
            const isActive = item.code === selectedDiffCode;
            const isChecked = diffCheckedCodes.has(item.code);
            return `
                <div class="fnt-diff-row${isActive ? ' active' : ''}" data-fnt-diff-code="${item.code}" role="button" tabindex="0">
                    <input type="checkbox" class="fnt-diff-chk" data-fnt-diff-chk="${item.code}"${isChecked ? ' checked' : ''} aria-label="${escapeHtml(_fntvFormatCodeLabel(item.code, isUni))}">
                    <span class="fnt-diff-status is-${escapeHtml(item.status)}">${escapeHtml(t(`fnt_diff_status_${item.status}`))}</span>
                    <span class="fnt-diff-mini-pair">
                        <canvas class="fnt-diff-mini-canvas" data-mini-a="${item.code}" width="20" height="20"></canvas>
                        <canvas class="fnt-diff-mini-canvas" data-mini-b="${item.code}" width="20" height="20"></canvas>
                    </span>
                    <span class="fnt-diff-row-info">
                        <span class="fnt-diff-row-code">${escapeHtml(_fntvFormatCodeLabel(item.code, isUni))}${ch ? ` "${escapeHtml(ch)}"` : ''}</span>
                        <span class="fnt-diff-row-delta">${item.leftWidth}×${item.leftHeight} → ${item.rightWidth}×${item.rightHeight} · ${item.changedPixels}px</span>
                    </span>
                </div>
            `;
        }).join('');

        const styleA = getRenderStyle(summary);
        const styleB = getRenderStyle(compareSummary);
        for (let i = 0; i < slice.length; i++) {
            const item = slice[i];
            const cA = listEl.querySelector(`[data-mini-a="${item.code}"]`);
            const cB = listEl.querySelector(`[data-mini-b="${item.code}"]`);
            const gA = glyphCacheA.get(item.code);
            const gB = glyphCacheB.get(item.code);
            if (cA) {
                const rA = _fntvRenderGlyphRgba(gA, summary, styleA, { includeCellBounds: false, transparentBg: false, bgRgb: _fntvParseHexRgb(bgColor, [15, 17, 26]) });
                _fntvDrawRgbaToZoomCanvas(cA, rA.rgba, rA.width, rA.height, 100);
            }
            if (cB) {
                const rB = _fntvRenderGlyphRgba(gB, compareSummary, styleB, { includeCellBounds: false, transparentBg: false, bgRgb: _fntvParseHexRgb(bgColor, [15, 17, 26]) });
                _fntvDrawRgbaToZoomCanvas(cB, rB.rgba, rB.width, rB.height, 100);
            }
        }

        listEl.querySelectorAll('[data-fnt-diff-chk]').forEach((chk) => {
            chk.addEventListener('click', (ev) => ev.stopPropagation());
            chk.addEventListener('change', () => {
                const cp = Number(chk.getAttribute('data-fnt-diff-chk'));
                if (chk.checked) diffCheckedCodes.add(cp);
                else diffCheckedCodes.delete(cp);
                syncDiffBatchBar();
            });
        });

        listEl.querySelectorAll('[data-fnt-diff-code]').forEach((row) => {
            row.addEventListener('click', () => {
                selectedDiffCode = Number(row.getAttribute('data-fnt-diff-code'));
                listEl.querySelectorAll('[data-fnt-diff-code]').forEach((r) => r.classList.toggle('active', r === row));
                renderDiffDetail();
            });
        });
        syncDiffBatchBar();

        if (pagerEl) {
            if (totalPages <= 1) {
                pagerEl.innerHTML = '';
            } else {
                pagerEl.innerHTML = `
                    <button type="button" class="media-btn" data-diff-pg="prev"${diffPage <= 0 ? ' disabled' : ''}>${escapeHtml(t('shp_btn_prev'))}</button>
                    <span class="fnt-meta-pill">${diffPage + 1} / ${totalPages}</span>
                    <button type="button" class="media-btn" data-diff-pg="next"${diffPage >= totalPages - 1 ? ' disabled' : ''}>${escapeHtml(t('shp_btn_next'))}</button>
                `;
                pagerEl.querySelectorAll('[data-diff-pg]').forEach((b) => {
                    b.addEventListener('click', () => {
                        diffPage += b.getAttribute('data-diff-pg') === 'next' ? 1 : -1;
                        renderDiffListPage();
                    });
                });
            }
        }
    };

    const renderCompareWorkspace = async () => {
        if (!diffContentEl) return;
        if (!compareDiff || !compareSummary) {
            if (diffSwapBtn) diffSwapBtn.disabled = true;
            if (diffCloseBtn) diffCloseBtn.disabled = true;
            diffContentEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('fnt_diff_pick_prompt'))}</div>`;
            return;
        }
        if (diffSwapBtn) diffSwapBtn.disabled = false;
        if (diffCloseBtn) diffCloseBtn.disabled = false;

        const totalDiff = (compareDiff.entries || []).length;
        const { labelA, labelB } = getDisplayFontNames();
        diffContentEl.innerHTML = `
            <div class="fnt-diff-summary">
                <span class="fnt-meta-pill is-accent">${escapeHtml(t('fnt_diff_font_a'))}: ${escapeHtml(labelA)} (${summary.fontWidth}×${summary.fontHeight})</span>
                <span class="fnt-meta-pill">${escapeHtml(t('fnt_diff_font_b'))}: ${escapeHtml(labelB)} (${compareSummary.fontWidth}×${compareSummary.fontHeight})</span>
                <span class="fnt-meta-pill">${escapeHtml(t('fnt_diff_unchanged_pill', { count: (compareDiff.unchangedCount || 0).toLocaleString(locale) }))}</span>
            </div>
            <div class="fnt-diff-filters">
                <button type="button" class="fnt-filter-chip${diffFilter === 'all' ? ' active' : ''}" data-fnt-df="all">${escapeHtml(t('fnt_diff_filter_all', { count: totalDiff.toLocaleString(locale) }))}</button>
                <button type="button" class="fnt-filter-chip is-changed${diffFilter === 'changed' ? ' active' : ''}" data-fnt-df="changed">${escapeHtml(t('fnt_diff_filter_changed', { count: (compareDiff.changedCount || 0).toLocaleString(locale) }))}</button>
                <button type="button" class="fnt-filter-chip is-added${diffFilter === 'added' ? ' active' : ''}" data-fnt-df="added">${escapeHtml(t('fnt_diff_filter_added', { count: (compareDiff.addedCount || 0).toLocaleString(locale) }))}</button>
                <button type="button" class="fnt-filter-chip is-removed${diffFilter === 'removed' ? ' active' : ''}" data-fnt-df="removed">${escapeHtml(t('fnt_diff_filter_removed', { count: (compareDiff.removedCount || 0).toLocaleString(locale) }))}</button>
                <input type="text" class="input-dark fnt-search-input" data-fnt-diff-search value="${escapeHtml(diffSearch)}" placeholder="${escapeHtml(t('fnt_search_placeholder'))}" autocomplete="off" spellcheck="false">
            </div>
            <div class="fnt-diff-merge-bar">
                <button type="button" class="media-btn" data-fnt-diff-sel-vis>${escapeHtml(t('fnt_diff_select_visible'))}</button>
                <button type="button" class="media-btn" data-fnt-diff-clear-sel disabled>${escapeHtml(t('fnt_batch_clear_sel'))}</button>
                <button type="button" class="media-btn btn-accent" data-fnt-diff-apply-sel disabled>${escapeHtml(t('fnt_diff_apply_selected', { count: diffCheckedCodes.size }))}</button>
            </div>
            <div class="fnt-diff-body">
                <div class="fnt-diff-list-col">
                    <div class="fnt-diff-list" data-fnt-diff-list></div>
                    <div class="fnt-atlas-load-more" data-fnt-diff-pager></div>
                </div>
                <div class="fnt-diff-detail" data-fnt-diff-detail></div>
            </div>
            <div class="fnt-diff-text-stack">
                <div class="fnt-preview-title">${escapeHtml(t('fnt_diff_text_compare'))}</div>
                <div class="fnt-diff-text-row">
                    <span class="fnt-diff-text-row-label">${escapeHtml(t('fnt_diff_font_a'))}: ${escapeHtml(labelA)}</span>
                    <div class="fnt-preview-stage"><canvas data-fnt-diff-txt-a></canvas></div>
                </div>
                <div class="fnt-diff-text-row">
                    <span class="fnt-diff-text-row-label">${escapeHtml(t('fnt_diff_font_b'))}: ${escapeHtml(labelB)}</span>
                    <div class="fnt-preview-stage"><canvas data-fnt-diff-txt-b></canvas></div>
                </div>
            </div>
        `;

        diffContentEl.querySelectorAll('[data-fnt-df]').forEach((btn) => {
            btn.addEventListener('click', () => {
                diffFilter = btn.getAttribute('data-fnt-df') || 'all';
                diffPage = 0;
                diffContentEl.querySelectorAll('[data-fnt-df]').forEach((b) => b.classList.toggle('active', b === btn));
                renderDiffListPage();
            });
        });
        const dsInput = diffContentEl.querySelector('[data-fnt-diff-search]');
        if (dsInput) {
            dsInput.addEventListener('input', () => {
                diffSearch = dsInput.value;
                diffPage = 0;
                renderDiffListPage();
            });
        }
        const selVisBtn = diffContentEl.querySelector('[data-fnt-diff-sel-vis]');
        const clearSelBtn = diffContentEl.querySelector('[data-fnt-diff-clear-sel]');
        const applySelBtn = diffContentEl.querySelector('[data-fnt-diff-apply-sel]');
        if (selVisBtn) {
            selVisBtn.addEventListener('click', () => {
                const filtered = getFilteredDiffEntries();
                for (let i = 0; i < filtered.length; i++) diffCheckedCodes.add(filtered[i].code);
                renderDiffListPage();
            });
        }
        if (clearSelBtn) {
            clearSelBtn.addEventListener('click', () => {
                diffCheckedCodes.clear();
                renderDiffListPage();
            });
        }
        if (applySelBtn) {
            applySelBtn.addEventListener('click', () => {
                if (diffCheckedCodes.size === 0) return;
                applyDiffMergeCodes(Array.from(diffCheckedCodes));
            });
        }

        if (selectedDiffCode === null && compareDiff.entries && compareDiff.entries.length > 0) {
            selectedDiffCode = compareDiff.entries[0].code;
        }
        await renderDiffListPage();
        await renderDiffDetail();
        await renderDiffTextStack();
    };

    const loadComparisonFont = async (targetB, nameB) => {
        if (!targetB || isStale()) return;
        closeCompareOnce();
        glyphCacheB.clear();
        compareSummary = null;
        compareDiff = null;
        compareTarget = targetB;
        compareName = String(nameB || '');
        selectedDiffCode = null;
        diffPage = 0;
        if (diffContentEl) {
            diffContentEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('fnt_loading'))}</div>`;
        }
        try {
            const sumB = await api.openFntSession({ target: targetB });
            if (isStale()) {
                if (sumB && sumB.sessionId) api.closeFntSession({ sessionId: sumB.sessionId }).catch(() => {});
                return;
            }
            ctx.compareSessionId = sumB.sessionId;
            compareSummary = sumB;
            const diff = await api.compareFntSessions({
                leftSessionId: ctx.sessionId,
                rightSessionId: ctx.compareSessionId
            });
            if (isStale()) return;
            compareDiff = diff;
            populateDiffPicker();
            await renderCompareWorkspace();
        } catch (err) {
            closeCompareOnce();
            if (!isStale() && diffContentEl) {
                diffContentEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('fnt_load_error'))}</div>`;
            }
        }
    };

    // ----- PNG Export (Sheet & Preview) --------------------------------------

    const runExportPng = async (isSheet) => {
        const { stem } = _dlgSplitStemExt(primaryName || 'font.fnt');
        const dlg = await _fntvShowExportPngDialog({
            title: isSheet ? t('fnt_export_sheet_dlg_title') : t('fnt_export_preview_dlg_title'),
            defaultFileName: isSheet ? `${stem || 'font'}_sheet.png` : `${stem || 'font'}_preview.png`,
            isSheet,
            defaultDestLocation: pane.location,
            partnerLocation: _fntvGetPartnerLocation(pane)
        });
        if (!dlg || isStale()) return;
        try {
            let img;
            if (isSheet) {
                const allGlyphs = await fetchGlyphRange(
                    ctx.sessionId,
                    glyphCacheA,
                    0,
                    summary.isUnicode ? 0xFFFF : Math.max(255, (Number(summary.symbolCount) || 256) - 1)
                );
                if (isStale()) return;
                img = _fntvRenderSheetRgba(allGlyphs, summary, getRenderStyle(summary), {
                    cols: dlg.cols,
                    transparentBg: dlg.transparentBg,
                    bgColor
                });
            } else {
                const needed = collectCodesForText(previewText, summary);
                await fetchGlyphCodes(ctx.sessionId, glyphCacheA, needed);
                if (isStale()) return;
                img = _fntvRenderTextRgba(previewText, summary, glyphCacheA, getRenderStyle(summary), {
                    encoding,
                    spacing: previewSpacing,
                    wrap: previewWrap,
                    maxWidthPx: 512,
                    shadow: previewShadow,
                    shadowX,
                    shadowY,
                    shadowColor,
                    transparentBg: dlg.transparentBg,
                    bgColor
                });
            }
            const rgbaB64 = _fntvBytesToBase64(img.rgba);
            const expectedGen = isMixLocation(dlg.destLocation) && locationsEqual(dlg.destLocation, pane.location)
                ? pane.generation
                : null;
            const res = await api.exportFntPng({
                width: img.width,
                height: img.height,
                rgbaB64,
                dest: {
                    location: dlg.destLocation,
                    fileName: dlg.fileName,
                    overwrite: dlg.conflictPolicy === 'overwrite'
                },
                conflictPolicy: dlg.conflictPolicy,
                expectedDestGeneration: expectedGen,
                sourcePaneId: pane.id
            });
            if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
                await handleSwapLockedResult(res.transferResult, pane);
                return;
            }
            const savedName = (res && res.savedName) || dlg.fileName;
            showNotification(t('fnt_exported_png_toast', { name: savedName }), 'success', 3200);
            if (locationsEqual(dlg.destLocation, pane.location)) {
                await reloadPane(pane);
            }
        } catch (err) {
            showNotification(err && err.message ? err.message : t('fnt_load_error'), 'error', 4800);
        }
    };

    // ----- Event Wiring ------------------------------------------------------

    mountEl.querySelectorAll('[data-fnt-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const tab = btn.getAttribute('data-fnt-tab');
            if (tab !== 'glyphs' && tab !== 'compare') return;
            activeTab = tab;
            mountEl.querySelectorAll('[data-fnt-tab]').forEach((b) => b.classList.toggle('active', b === btn));
            mountEl.querySelectorAll('[data-fnt-pane]').forEach((pn) => {
                pn.hidden = pn.getAttribute('data-fnt-pane') !== activeTab;
            });
            if (activeTab === 'compare') {
                populateDiffPicker();
                if (compareSummary) renderDiffTextStack();
            }
        });
    });

    const refreshVisuals = () => {
        persistPrefs();
        repaintAllAtlases();
        renderDetailGlyph();
        renderTextPreview();
        if (activeTab === 'compare' && compareSummary) {
            renderDiffListPage();
            renderDiffDetail();
            renderDiffTextStack();
        }
    };

    const fgInput = q('[data-fnt-fg]');
    const fgPresetSel = q('[data-fnt-fg-preset]');
    const bgInput = q('[data-fnt-bg]');
    const palSel = q('[data-fnt-pal-sel]');
    const encSel = q('[data-fnt-enc-sel]');
    const sharedChk = q('[data-fnt-show-shared]');
    const gridChk = q('[data-fnt-grid-chk]');
    const boundsChk = q('[data-fnt-bounds-chk]');

    if (fgInput) {
        fgInput.addEventListener('input', () => {
            fgColor = fgInput.value || '#FFFFFF';
            if (fgPresetSel) {
                const match = _FNTV_MONO_PRESETS.find((p) => p.hex === fgColor.toUpperCase());
                if (match) fgPresetSel.value = match.hex;
            }
            refreshVisuals();
        });
    }
    if (fgPresetSel) {
        fgPresetSel.addEventListener('change', () => {
            fgColor = fgPresetSel.value || '#FFFFFF';
            if (fgInput) fgInput.value = fgColor;
            refreshVisuals();
        });
    }
    if (bgInput) {
        bgInput.addEventListener('input', () => {
            bgColor = bgInput.value || '#0f111a';
            refreshVisuals();
        });
    }
    if (palSel) {
        palSel.addEventListener('change', async () => {
            activePalId = palSel.value || 'gold';
            if (activePalId.startsWith('disc:')) {
                const idx = Number(activePalId.slice(5));
                const loaded = await _fntvLoadPaletteRgb8(discoveredPals[idx]);
                if (isStale()) return;
                if (loaded) activePaletteRgb8 = loaded;
            } else {
                activePaletteRgb8 = _fntvBuildBuiltinPalette(activePalId, summary.bpp);
            }
            refreshVisuals();
        });
    }
    if (encSel) {
        encSel.addEventListener('change', () => {
            encoding = _FNTV_ENCODINGS[encSel.value] ? encSel.value : 'cp437';
            refreshVisuals();
        });
    }
    if (sharedChk) {
        sharedChk.addEventListener('change', () => {
            showShared = Boolean(sharedChk.checked);
            persistPrefs();
            repaintAllAtlases();
        });
    }
    if (gridChk) {
        gridChk.addEventListener('change', () => {
            showGrid = Boolean(gridChk.checked);
            persistPrefs();
            renderDetailGlyph();
            if (activeTab === 'compare' && compareSummary) renderDiffDetail();
        });
    }
    if (boundsChk) {
        boundsChk.addEventListener('change', () => {
            showBounds = Boolean(boundsChk.checked);
            persistPrefs();
            renderDetailGlyph();
        });
    }

    if (searchInput) {
        searchInput.addEventListener('keydown', async (ev) => {
            if (ev.key !== 'Enter') return;
            const code = _fntvParseSearchCode(searchInput.value, summary.isUnicode, encoding);
            if (code === null) return;
            let targetBlockIdx = -1;
            if (summary.isUnicode && Array.isArray(summary.blocks)) {
                targetBlockIdx = summary.blocks.findIndex((b) => code >= b.start && code <= b.end);
                if (targetBlockIdx >= 0) {
                    const acc = blocksHostEl && blocksHostEl.querySelector(`[data-fnt-block-idx="${targetBlockIdx}"]`);
                    const body = acc && acc.querySelector('.fnt-block-body');
                    const toggle = acc && acc.querySelector('[data-fnt-block-toggle]');
                    if (body && body.hidden && toggle) toggle.click();
                    if (acc) acc.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }
            }
            await fetchGlyphCodes(ctx.sessionId, glyphCacheA, [code]);
            if (isStale()) return;
            if (glyphCacheA.get(code)) {
                selectGlyph(code);
                if (targetBlockIdx >= 0) {
                    const meta = atlasRegistry.get(targetBlockIdx);
                    if (meta && meta.isVirtual && meta.wrap && ctx.sessionId) {
                        try {
                            const posResp = await api.getFntGlyphs({
                                sessionId: ctx.sessionId,
                                start: meta.start,
                                end: code,
                                offset: 0,
                                limit: 1
                            });
                            if (!isStale() && atlasRegistry.get(targetBlockIdx) === meta && posResp && posResp.totalMatching > 0) {
                                const slotIdx = posResp.totalMatching - 1;
                                const row = Math.floor(slotIdx / Math.max(1, meta.cols));
                                const targetTop = Math.max(0, row * meta.tileH - Math.floor((meta.wrap.clientHeight || 360) * 0.4));
                                meta.wrap.scrollTop = targetTop;
                                paintAtlasCanvas(meta, { fetchMissing: true, immediateFetch: true });
                            }
                        } catch (_) {}
                    }
                }
            }
        });
    }

    const copyGlyphBtn = q('[data-fnt-copy-glyph]');
    if (copyGlyphBtn) {
        copyGlyphBtn.addEventListener('click', () => {
            const gl = selectedCode !== null ? glyphCacheA.get(selectedCode) : null;
            if (!gl) return;
            _fntvGlyphClipboard = {
                width: gl.width,
                height: gl.height,
                yOffset: gl.yOffset,
                bpp: summary.bpp,
                pixels: new Uint8Array(gl.pixels)
            };
            const raw = _fntvRenderGlyphRgba(gl, summary, getRenderStyle(summary), {
                includeCellBounds: showBounds,
                transparentBg: true
            });
            _fntvCopyRgbaAsPng(raw.rgba, raw.width, raw.height);
        });
    }

    // ----- Editing Sync, Interactive Painting, Save & Coverage ---------------

    const jumpAndSelectCode = async (code) => {
        if (code === null || code === undefined || isStale()) return;
        let targetBlockIdx = -1;
        if (summary.isUnicode && Array.isArray(summary.blocks)) {
            targetBlockIdx = summary.blocks.findIndex((b) => code >= b.start && code <= b.end);
            if (targetBlockIdx >= 0) {
                const acc = blocksHostEl && blocksHostEl.querySelector(`[data-fnt-block-idx="${targetBlockIdx}"]`);
                const body = acc && acc.querySelector('.fnt-block-body');
                const toggle = acc && acc.querySelector('[data-fnt-block-toggle]');
                if (body && body.hidden && toggle) toggle.click();
                if (acc) acc.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        }
        await fetchGlyphCodes(ctx.sessionId, glyphCacheA, [code]);
        if (isStale()) return;
        selectGlyph(code);
        if (glyphCacheA.get(code)) {
            if (targetBlockIdx >= 0) {
                const meta = atlasRegistry.get(targetBlockIdx);
                if (meta && meta.isVirtual && meta.wrap && ctx.sessionId) {
                    try {
                        const posResp = await api.getFntGlyphs({
                            sessionId: ctx.sessionId,
                            start: meta.start,
                            end: code,
                            offset: 0,
                            limit: 1
                        });
                        if (!isStale() && atlasRegistry.get(targetBlockIdx) === meta && posResp && posResp.totalMatching > 0) {
                            const slotIdx = posResp.totalMatching - 1;
                            const row = Math.floor(slotIdx / Math.max(1, meta.cols));
                            meta.wrap.scrollTop = Math.max(0, row * meta.tileH - Math.floor((meta.wrap.clientHeight || 360) * 0.4));
                            paintAtlasCanvas(meta, { fetchMissing: true, immediateFetch: true });
                        }
                    } catch (_) {}
                }
            }
        }
    };

    const syncAfterEditResult = async (res, { selectAfter = null, toastMsg = null } = {}) => {
        if (!res || !res.summary || isStale()) return false;
        const prevDefined = summary.definedGlyphCount;
        const prevBlockCount = Array.isArray(summary.blocks) ? summary.blocks.length : 0;
        const prevFontW = summary.fontWidth;
        const prevFontH = summary.fontHeight;
        summary = res.summary;
        if (metaEl) metaEl.innerHTML = renderMetaBarHtml(summary);
        if (diagHostEl) diagHostEl.innerHTML = renderDiagHtml(summary);
        syncEditChrome();

        const structuralChange = Boolean(res.fullRefresh)
            || summary.definedGlyphCount !== prevDefined
            || (Array.isArray(summary.blocks) ? summary.blocks.length : 0) !== prevBlockCount
            || summary.fontWidth !== prevFontW
            || summary.fontHeight !== prevFontH;

        if (structuralChange) {
            const keepSelected = selectAfter !== null ? selectAfter : selectedCode;
            const openBlockIds = new Set();
            if (blocksHostEl) {
                blocksHostEl.querySelectorAll('.fnt-block-acc').forEach((acc) => {
                    const body = acc.querySelector('.fnt-block-body');
                    if (body && !body.hidden) {
                        const bIdx = Number(acc.getAttribute('data-fnt-block-idx'));
                        if (Number.isInteger(bIdx)) openBlockIds.add(bIdx);
                    }
                });
            }
            glyphCacheA.clear();
            await renderBlocksList();
            if (isStale()) return false;
            if (keepSelected !== null) {
                await jumpAndSelectCode(keepSelected);
            }
        } else {
            const updatedMap = new Map();
            const list = Array.isArray(res.updatedGlyphs) ? res.updatedGlyphs : [];
            for (let i = 0; i < list.length; i++) {
                const dec = _fntvDecodeGlyphDto(list[i]);
                if (dec) {
                    glyphCacheA.set(dec.code, dec);
                    updatedMap.set(dec.code, dec);
                }
            }
            const affected = Array.isArray(res.affectedCodes) ? res.affectedCodes : [];
            for (let i = 0; i < affected.length; i++) {
                const cp = affected[i];
                if (!updatedMap.has(cp)) glyphCacheA.set(cp, null);
            }
            // Surgically patch cached atlas slots and repaint only affected open blocks
            atlasRegistry.forEach((meta) => {
                let touched = false;
                for (let s = 0; s < meta.slots.length; s++) {
                    const existing = meta.slots[s];
                    if (existing && updatedMap.has(existing.code)) {
                        meta.slots[s] = updatedMap.get(existing.code);
                        touched = true;
                    }
                }
                if (touched && (!meta.bodyEl || !meta.bodyEl.hidden)) {
                    paintAtlasCanvas(meta, { fetchMissing: false });
                }
            });
            if (selectAfter !== null) {
                await jumpAndSelectCode(selectAfter);
            } else {
                renderDetailGlyph();
            }
        }

        scheduleTextPreview();
        if (compareSummary && ctx.compareSessionId) {
            try {
                compareDiff = await api.compareFntSessions({
                    leftSessionId: ctx.sessionId,
                    rightSessionId: ctx.compareSessionId
                });
                if (!isStale() && activeTab === 'compare') {
                    await renderCompareWorkspace();
                }
            } catch (_) {}
        }
        if (toastMsg) showNotification(toastMsg, 'success', 2600);
        return true;
    };

    const formatFriendlyEditError = (err) => {
        const raw = err && err.message ? String(err.message) : '';
        if (!raw || /invalid args|missing field|unknown variant/i.test(raw)) {
            if (raw) console.error('[FNT edit]', raw);
            return t('fnt_edit_error_generic');
        }
        return raw;
    };

    const enqueueEditTask = (fn) => {
        const next = editOpChain.then(fn, fn);
        editOpChain = next.catch(() => {});
        return next;
    };

    const applyEditOpAndSync = (op, opts = {}) => enqueueEditTask(async () => {
        if (!ctx.sessionId || isStale()) return false;
        if (!editMode) setEditMode(true);
        try {
            const res = await api.fntEditOp({ sessionId: ctx.sessionId, op });
            return await syncAfterEditResult(res, opts);
        } catch (err) {
            showNotification(formatFriendlyEditError(err), 'error', 4200);
            return false;
        }
    });

    const runUndoRedo = (direction) => enqueueEditTask(async () => {
        if (!ctx.sessionId || isStale()) return;
        if (direction === 'undo' && (!summary || !summary.canUndo)) return;
        if (direction === 'redo' && (!summary || !summary.canRedo)) return;
        try {
            const res = await api.fntUndoRedo({ sessionId: ctx.sessionId, direction });
            await syncAfterEditResult(res);
        } catch (err) {
            showNotification(formatFriendlyEditError(err), 'error', 3600);
        }
    });

    const runSaveSession = async (saveAs = false) => {
        if (!ctx.sessionId || isStale()) return;
        let destLocation = pane && pane.location ? cloneLocation(pane.location) : null;
        let fileName = primaryName || 'font.fnt';
        let conflictPolicy = 'overwrite';
        let markClean = true;

        if (!saveAs && primaryTarget && primaryTarget.kind === 'disk') {
            const norm = String(primaryTarget.path || '');
            const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
            if (idx > 0) {
                destLocation = { kind: 'dir', path: norm.slice(0, idx) };
                fileName = norm.slice(idx + 1) || fileName;
            }
        }

        if (saveAs || !destLocation || isBagLocation(destLocation)) {
            const dlg = await _fntvShowSaveAsDialog({
                defaultFileName: fileName,
                defaultDestLocation: destLocation,
                partnerLocation: _fntvGetPartnerLocation(pane)
            });
            if (!dlg || isStale()) return;
            destLocation = dlg.destLocation;
            fileName = dlg.fileName;
            conflictPolicy = dlg.conflictPolicy;
            markClean = locationsEqual(destLocation, pane.location) && fileName.toLowerCase() === primaryName.toLowerCase();
        }

        try {
            const expectedGen = isMixLocation(destLocation) && locationsEqual(destLocation, pane.location)
                ? pane.generation
                : null;
            const res = await api.fntSaveSession({
                sessionId: ctx.sessionId,
                dest: {
                    location: destLocation,
                    fileName,
                    overwrite: conflictPolicy === 'overwrite'
                },
                conflictPolicy,
                expectedDestGeneration: expectedGen,
                sourcePaneId: pane ? pane.id : null,
                markClean
            });
            if (isStale()) return;
            if (res && res.saveResult && res.saveResult.transferResult && res.saveResult.transferResult.status === 'swapLocked') {
                await handleSwapLockedResult(res.saveResult.transferResult, pane);
                return;
            }
            if (res && res.summary) {
                summary = res.summary;
                if (metaEl) metaEl.innerHTML = renderMetaBarHtml(summary);
                syncEditChrome();
            }
            const savedName = (res && res.saveResult && res.saveResult.savedName) || fileName;
            showNotification(t('fnt_saved_toast', { name: savedName }), 'success', 3200);
            if (pane && locationsEqual(destLocation, pane.location)) {
                await reloadPane(pane);
            }
        } catch (err) {
            showNotification(err && err.message ? err.message : t('fnt_load_error'), 'error', 4800);
        }
    };

    // ----- 60fps Interactive Pointer Painting on detailCanvas ----------------

    const detailCanvasCoords = (ev) => {
        if (!detailCanvas || !strokeWorkingGlyph) return null;
        const scale = Math.max(1, Math.round(detailZoomPct / 100));
        const rect = detailCanvas.getBoundingClientRect();
        const cx = Math.floor(((ev.clientX - rect.left) * (detailCanvas.width / Math.max(1, rect.width))) / scale);
        const cy = Math.floor(((ev.clientY - rect.top) * (detailCanvas.height / Math.max(1, rect.height))) / scale);
        return { cx, cy };
    };

    const expandWorkingGlyphForPoint = (gl, cx, cy) => {
        const maxW = summary.isUnicode ? 256 : 255;
        const maxH = summary.isUnicode ? Math.max(1, summary.fontHeight || gl.height || 16) : 255;
        const tx = Math.max(0, Math.min(maxW - 1, cx));
        const ty = Math.max(0, Math.min(maxH - 1, cy));

        if (summary.isUnicode) {
            const targetH = Math.max(1, summary.fontHeight || gl.height || 16);
            const needW = Math.max(gl.width, tx + 1);
            if (needW !== gl.width || gl.height !== targetH) {
                const nextPx = new Uint8Array(needW * targetH);
                const copyW = Math.min(gl.width, needW);
                const copyH = Math.min(gl.height, targetH);
                for (let y = 0; y < copyH; y++) {
                    for (let x = 0; x < copyW; x++) {
                        nextPx[y * needW + x] = gl.pixels[y * gl.width + x] || 0;
                    }
                }
                gl.width = needW;
                gl.height = targetH;
                gl.yOffset = 0;
                gl.pixels = nextPx;
            }
            return { gx: tx, gy: Math.min(targetH - 1, ty) };
        }

        // WWFont v3/v4: expand bounding box automatically inside cell bounds when drawing outside current rect
        const includeBounds = showBounds || editMode;
        const absY = includeBounds ? ty : (gl.yOffset + ty);
        const curTop = gl.yOffset;
        const curBot = gl.yOffset + gl.height;
        const nextTop = gl.height === 0 ? absY : Math.min(curTop, absY);
        const nextBot = gl.height === 0 ? (absY + 1) : Math.max(curBot, absY + 1);
        const nextW = Math.max(gl.width, tx + 1);
        const nextH = Math.max(1, nextBot - nextTop);
        if (nextW !== gl.width || nextH !== gl.height || nextTop !== gl.yOffset) {
            const nextPx = new Uint8Array(nextW * nextH);
            const dyShift = gl.yOffset - nextTop;
            for (let y = 0; y < gl.height; y++) {
                for (let x = 0; x < gl.width; x++) {
                    nextPx[(y + dyShift) * nextW + x] = gl.pixels[y * gl.width + x] || 0;
                }
            }
            gl.width = nextW;
            gl.height = nextH;
            gl.yOffset = nextTop;
            gl.pixels = nextPx;
        }
        return { gx: tx, gy: absY - gl.yOffset };
    };

    const applyBrushAt = (cx, cy, erase) => {
        if (!strokeWorkingGlyph) return;
        const gl = strokeWorkingGlyph;
        const drawVal = erase ? 0 : (summary.isUnicode ? 1 : paintColorIdx);
        const radius = Math.floor(brushSize / 2);
        const maxBoundX = Math.max(summary.fontWidth || 16, gl.width) - 1;
        const maxBoundY = Math.max(summary.fontHeight || 16, gl.yOffset + gl.height) - 1;
        let dirtyPx = false;

        for (let oy = -radius; oy < -radius + brushSize; oy++) {
            for (let ox = -radius; ox < -radius + brushSize; ox++) {
                const px = cx + ox;
                const py = cy + oy;
                if (px < 0 || py < 0 || px > maxBoundX || py > maxBoundY) continue;
                let gx;
                let gy;
                if (!erase) {
                    const pt = expandWorkingGlyphForPoint(gl, px, py);
                    gx = pt.gx;
                    gy = pt.gy;
                } else {
                    const includeBounds = showBounds || editMode;
                    gx = px;
                    gy = includeBounds ? (py - gl.yOffset) : py;
                    if (gx < 0 || gx >= gl.width || gy < 0 || gy >= gl.height) continue;
                }
                const idx = gy * gl.width + gx;
                if (gl.pixels[idx] !== drawVal) {
                    gl.pixels[idx] = drawVal;
                    dirtyPx = true;
                }
            }
        }
        if (dirtyPx) {
            strokeChanged = true;
            glyphCacheA.set(gl.code, gl);
            atlasRegistry.forEach((meta) => {
                if (meta.bodyEl && meta.bodyEl.hidden) return;
                if (gl.code < meta.start || gl.code > meta.end) return;
                for (let i = 0; i < meta.slots.length; i++) {
                    if (meta.slots[i] && meta.slots[i].code === gl.code) {
                        meta.slots[i] = gl;
                        paintAtlasCanvas(meta, { fetchMissing: false });
                        break;
                    }
                }
            });
            renderDetailGlyph();
            scheduleTextPreview();
        }
    };

    const runFloodFillAt = (cx, cy, erase) => {
        if (!strokeWorkingGlyph) return;
        const gl = strokeWorkingGlyph;
        const drawVal = erase ? 0 : (summary.isUnicode ? 1 : paintColorIdx);
        const pt = !erase
            ? expandWorkingGlyphForPoint(gl, cx, cy)
            : { gx: cx, gy: (showBounds || editMode) ? (cy - gl.yOffset) : cy };
        if (pt.gx < 0 || pt.gx >= gl.width || pt.gy < 0 || pt.gy >= gl.height) return;
        const targetVal = gl.pixels[pt.gy * gl.width + pt.gx];
        if (targetVal === drawVal) return;

        const w = gl.width;
        const h = gl.height;
        const stack = [pt.gx, pt.gy];
        while (stack.length > 0) {
            const y = stack.pop();
            const x = stack.pop();
            const idx = y * w + x;
            if (gl.pixels[idx] !== targetVal) continue;
            gl.pixels[idx] = drawVal;
            if (x > 0) stack.push(x - 1, y);
            if (x + 1 < w) stack.push(x + 1, y);
            if (y > 0) stack.push(x, y - 1);
            if (y + 1 < h) stack.push(x, y + 1);
        }
        strokeChanged = true;
        glyphCacheA.set(gl.code, gl);
        renderDetailGlyph();
        scheduleTextPreview();
    };

    const patchAtlasGlyphLocal = (gl) => {
        if (!gl) return;
        atlasRegistry.forEach((meta) => {
            if (meta.bodyEl && meta.bodyEl.hidden) return;
            if (gl.code < meta.start || gl.code > meta.end) return;
            for (let i = 0; i < meta.slots.length; i++) {
                if (meta.slots[i] && meta.slots[i].code === gl.code) {
                    meta.slots[i] = gl;
                    paintAtlasCanvas(meta, { fetchMissing: false });
                    break;
                }
            }
        });
    };

    const commitActiveStroke = async () => {
        if (!isDrawingStroke) return;
        isDrawingStroke = false;
        const gl = strokeWorkingGlyph;
        const orig = strokeOrigGlyph;
        const didChange = strokeChanged;
        strokeWorkingGlyph = null;
        strokeOrigGlyph = null;
        strokeChanged = false;
        if (!gl || !didChange) return;
        const ok = await applyEditOpAndSync({
            kind: 'setGlyphPixels',
            code: gl.code,
            width: gl.width,
            height: gl.height,
            yOffset: gl.yOffset,
            pixelsB64: _fntvBytesToBase64(gl.pixels),
            autoUnlink
        });
        if (!ok && orig && !isStale()) {
            glyphCacheA.set(orig.code, orig);
            patchAtlasGlyphLocal(orig);
            renderDetailGlyph();
            scheduleTextPreview();
        }
    };

    if (detailCanvas) {
        detailCanvas.addEventListener('contextmenu', (ev) => {
            if (editMode) ev.preventDefault();
        });
        detailCanvas.addEventListener('pointerdown', (ev) => {
            if (!editMode || selectedCode === null) return;
            const src = glyphCacheA.get(selectedCode);
            if (!src) return;
            if (ev.button !== 0 && ev.button !== 2) return;
            ev.preventDefault();
            if (rootEl && document.activeElement !== rootEl) {
                rootEl.focus({ preventScroll: true });
            }

            strokeOrigGlyph = {
                ...src,
                pixels: new Uint8Array(src.pixels)
            };
            strokeWorkingGlyph = {
                ...src,
                pixels: new Uint8Array(src.pixels)
            };
            const pt = detailCanvasCoords(ev);
            if (!pt) {
                strokeWorkingGlyph = null;
                strokeOrigGlyph = null;
                return;
            }

            // Eyedropper tool or Ctrl+Click picks palette index in 4bpp/8bpp
            if (!summary.isUnicode && (activeTool === 'eyedropper' || ev.ctrlKey)) {
                const includeBounds = showBounds || editMode;
                const gx = pt.cx;
                const gy = includeBounds ? (pt.cy - src.yOffset) : pt.cy;
                if (gx >= 0 && gx < src.width && gy >= 0 && gy < src.height) {
                    paintColorIdx = src.pixels[gy * src.width + gx] || 0;
                    if (paintIdxInp) paintIdxInp.value = String(paintColorIdx);
                    syncPaintChip();
                }
                strokeWorkingGlyph = null;
                strokeOrigGlyph = null;
                return;
            }

            strokeErase = ev.button === 2 || activeTool === 'eraser';
            strokeChanged = false;
            isDrawingStroke = true;

            if (activeTool === 'fill') {
                runFloodFillAt(pt.cx, pt.cy, strokeErase);
                commitActiveStroke();
                return;
            }

            try { detailCanvas.setPointerCapture(ev.pointerId); } catch (_) {}
            applyBrushAt(pt.cx, pt.cy, strokeErase);
        });
        detailCanvas.addEventListener('pointermove', (ev) => {
            if (!isDrawingStroke || !strokeWorkingGlyph) return;
            const pt = detailCanvasCoords(ev);
            if (!pt) return;
            applyBrushAt(pt.cx, pt.cy, strokeErase);
        });
        detailCanvas.addEventListener('pointerup', () => commitActiveStroke());
        detailCanvas.addEventListener('pointercancel', () => commitActiveStroke());
    }

    // ----- Editor Toolbar, Batch, Coverage & Walkthrough Events --------------

    if (editToggleBtn) {
        editToggleBtn.addEventListener('click', () => setEditMode(!editMode));
    }
    if (importTtfBtn) {
        importTtfBtn.addEventListener('click', async () => {
            if (!ctx.sessionId || isStale()) return;
            const res = await _fntvShowImportTtfDialog({
                sessionId: ctx.sessionId,
                summary,
                pane,
                encoding,
                renderStyle: getRenderStyle(summary),
                bgColor
            });
            if (!res || isStale() || !Array.isArray(res.glyphs) || res.glyphs.length === 0) return;
            await applyEditOpAndSync({
                kind: 'importRasterizedGlyphs',
                glyphs: res.glyphs,
                overwriteExisting: Boolean(res.overwriteExisting)
            }, {
                selectAfter: res.glyphs[0].code,
                toastMsg: t('fnt_ttf_imported_toast', { count: res.glyphs.length })
            });
        });
    }
    if (convertBtn) {
        convertBtn.addEventListener('click', async () => {
            if (!ctx.sessionId || isStale()) return;
            const defaultDest = pane && pane.location && !isBagLocation(pane.location)
                ? cloneLocation(pane.location)
                : null;
            const dlg = await _fntvShowConvertDialog({
                summary,
                currentEncoding: encoding,
                defaultFileName: primaryName || 'font.fnt',
                defaultDestLocation: defaultDest,
                partnerLocation: _fntvGetPartnerLocation(pane),
                paletteRgb8: activePaletteRgb8
            });
            if (!dlg || isStale()) return;
            try {
                const expectedGen = isMixLocation(dlg.destLocation) && pane && locationsEqual(dlg.destLocation, pane.location)
                    ? pane.generation
                    : null;
                const res = await api.fntConvertSession({
                    sessionId: ctx.sessionId,
                    targetFormat: dlg.targetFormat,
                    encoding: dlg.encoding,
                    fgIndex: dlg.fgIndex,
                    remapDepth: dlg.remapDepth,
                    dest: {
                        location: dlg.destLocation,
                        fileName: dlg.fileName,
                        overwrite: dlg.conflictPolicy === 'overwrite'
                    },
                    conflictPolicy: dlg.conflictPolicy,
                    expectedDestGeneration: expectedGen,
                    sourcePaneId: pane ? pane.id : null
                });
                if (isStale()) return;
                if (res && res.saveResult && res.saveResult.transferResult && res.saveResult.transferResult.status === 'swapLocked') {
                    await handleSwapLockedResult(res.saveResult.transferResult, pane);
                    return;
                }
                const savedName = (res && res.saveResult && res.saveResult.savedName) || dlg.fileName;
                const convCount = (res && res.stats && res.stats.convertedGlyphs) || 0;
                const omitCount = (res && res.stats && res.stats.omittedGlyphs) || 0;
                const msg = omitCount > 0
                    ? t('fnt_converted_omitted_toast', { count: convCount, omitted: omitCount, name: savedName })
                    : t('fnt_converted_toast', { count: convCount, name: savedName });
                showNotification(msg, 'success', 4200);
                if (pane && locationsEqual(dlg.destLocation, pane.location)) {
                    await reloadPane(pane);
                }
            } catch (err) {
                showNotification(formatFriendlyEditError(err), 'error', 4800);
            }
        });
    }
    if (undoBtn) undoBtn.addEventListener('click', () => runUndoRedo('undo'));
    if (redoBtn) redoBtn.addEventListener('click', () => runUndoRedo('redo'));
    if (saveBtn) saveBtn.addEventListener('click', () => runSaveSession(false));
    if (saveAsBtn) saveAsBtn.addEventListener('click', () => runSaveSession(true));

    if (addGlyphsBtn) {
        addGlyphsBtn.addEventListener('click', async () => {
            const dlg = await _fntvShowAddGlyphsDialog({
                isUnicode: summary.isUnicode,
                encoding,
                defaultWidth: Math.max(4, Math.min(16, summary.fontWidth || 8))
            });
            if (!dlg || isStale()) return;
            await applyEditOpAndSync({
                kind: 'addGlyphs',
                codes: dlg.codes,
                prefillBase: dlg.prefillBase,
                defaultWidth: dlg.defaultWidth,
                overwriteExisting: dlg.overwriteExisting
            }, {
                selectAfter: dlg.codes[0],
                toastMsg: t('fnt_added_glyphs_toast', { count: dlg.codes.length })
            });
        });
    }

    if (coverageBtn) {
        coverageBtn.addEventListener('click', async () => {
            const res = await _fntvShowCoverageDialog({
                sessionId: ctx.sessionId,
                compareSessionId: ctx.compareSessionId,
                compareName,
                pane,
                isUnicode: summary.isUnicode,
                encoding
            });
            if (!res || isStale()) return;
            if (res.action === 'jump') {
                setEditMode(true);
                walkQueue = Array.isArray(res.allCodes) ? res.allCodes.slice() : [res.code];
                walkIdx = Math.max(0, walkQueue.indexOf(res.code));
                syncWalkBar();
                await jumpAndSelectCode(res.code);
            } else if (res.action === 'walk' && Array.isArray(res.codes) && res.codes.length > 0) {
                setEditMode(true);
                walkQueue = res.codes.slice();
                walkIdx = 0;
                syncWalkBar();
                await jumpAndSelectCode(walkQueue[0]);
            } else if (res.action === 'add' && Array.isArray(res.codes) && res.codes.length > 0) {
                await applyEditOpAndSync({
                    kind: 'addGlyphs',
                    codes: res.codes,
                    prefillBase: Boolean(res.prefillBase),
                    defaultWidth: Math.max(4, Math.min(16, summary.fontWidth || 8)),
                    overwriteExisting: false
                }, {
                    selectAfter: res.codes[0],
                    toastMsg: t('fnt_added_glyphs_toast', { count: res.codes.length })
                });
                walkQueue = res.codes.slice();
                walkIdx = 0;
                syncWalkBar();
            } else if (res.action === 'importB' && ctx.compareSessionId && Array.isArray(res.codes) && res.codes.length > 0) {
                await applyEditOpAndSync({
                    kind: 'applyDiffFromSession',
                    sourceSessionId: ctx.compareSessionId,
                    codes: res.codes,
                    allowDelete: false
                }, {
                    selectAfter: res.codes[0],
                    toastMsg: t('fnt_diff_merged_toast', { count: res.codes.length })
                });
            }
        });
    }

    const walkPrevBtn = q('[data-fnt-walk-prev]');
    const walkNextBtn = q('[data-fnt-walk-next]');
    const walkCloseBtn = q('[data-fnt-walk-close]');
    if (walkPrevBtn) {
        walkPrevBtn.addEventListener('click', () => {
            if (walkQueue.length === 0) return;
            walkIdx = (walkIdx - 1 + walkQueue.length) % walkQueue.length;
            syncWalkBar();
            jumpAndSelectCode(walkQueue[walkIdx]);
        });
    }
    if (walkNextBtn) {
        walkNextBtn.addEventListener('click', () => {
            if (walkQueue.length === 0) return;
            walkIdx = (walkIdx + 1) % walkQueue.length;
            syncWalkBar();
            jumpAndSelectCode(walkQueue[walkIdx]);
        });
    }
    if (walkCloseBtn) {
        walkCloseBtn.addEventListener('click', () => {
            walkQueue = [];
            walkIdx = 0;
            syncWalkBar();
        });
    }

    if (guidesChk) {
        guidesChk.addEventListener('change', () => {
            showAutoGuides = Boolean(guidesChk.checked);
            persistPrefs();
            renderDetailGlyph();
        });
    }
    if (ghostInp) {
        ghostInp.addEventListener('focus', () => {
            try { ghostInp.select(); } catch (_) {}
        });
        ghostInp.addEventListener('input', async () => {
            const trimmed = String(ghostInp.value || '').trim();
            if (!trimmed) {
                ghostChar = '';
                ghostCode = null;
                if (ghostInp.value !== '') ghostInp.value = '';
                renderDetailGlyph();
                return;
            }
            const chars = Array.from(trimmed);
            const firstCh = chars[chars.length - 1] || chars[0];
            ghostChar = firstCh;
            if (ghostInp.value !== firstCh) ghostInp.value = firstCh;
            const cp = _fntvEncodeCharToCode(firstCh, summary.isUnicode, encoding);
            ghostCode = cp;
            if (cp !== null && !glyphCacheA.has(cp)) {
                await fetchGlyphCodes(ctx.sessionId, glyphCacheA, [cp]);
                if (isStale()) return;
            }
            renderDetailGlyph();
        });
    }

    mountEl.querySelectorAll('[data-fnt-tool]').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeTool = btn.getAttribute('data-fnt-tool') || 'pencil';
            mountEl.querySelectorAll('[data-fnt-tool]').forEach((b) => b.classList.toggle('active', b === btn));
        });
    });
    mountEl.querySelectorAll('[data-fnt-brush]').forEach((btn) => {
        btn.addEventListener('click', () => {
            brushSize = Math.max(1, Math.min(3, Number(btn.getAttribute('data-fnt-brush')) || 1));
            mountEl.querySelectorAll('[data-fnt-brush]').forEach((b) => b.classList.toggle('active', b === btn));
        });
    });
    if (paintIdxInp) {
        paintIdxInp.addEventListener('input', () => {
            const maxIdx = summary.bpp <= 4 ? 15 : 255;
            paintColorIdx = Math.max(0, Math.min(maxIdx, Math.round(Number(paintIdxInp.value) || 0)));
            syncPaintChip();
        });
    }

    if (pasteGlyphBtn) {
        pasteGlyphBtn.addEventListener('click', async () => {
            if (selectedCode === null) return;
            // Prefer internal glyph clipboard; fall back to OS clipboard PNG image
            if (_fntvGlyphClipboard && _fntvGlyphClipboard.pixels) {
                const clip = _fntvGlyphClipboard;
                const px = new Uint8Array(clip.pixels.length);
                for (let i = 0; i < clip.pixels.length; i++) {
                    const v = clip.pixels[i];
                    if (v === 0) px[i] = 0;
                    else if (summary.isUnicode) px[i] = 1;
                    else if (clip.bpp === 1) px[i] = 15;
                    else px[i] = summary.bpp <= 4 ? ((v & 0x0F) || 1) : v;
                }
                await applyEditOpAndSync({
                    kind: 'setGlyphPixels',
                    code: selectedCode,
                    width: clip.width,
                    height: clip.height,
                    yOffset: summary.isUnicode ? 0 : clip.yOffset,
                    pixelsB64: _fntvBytesToBase64(px),
                    autoUnlink
                }, { toastMsg: t('fnt_pasted_glyph_toast') });
                return;
            }
            if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
                try {
                    const items = await navigator.clipboard.read();
                    for (let i = 0; i < items.length; i++) {
                        const pngType = items[i].types.find((tp) => tp.startsWith('image/'));
                        if (!pngType) continue;
                        const blob = await items[i].getType(pngType);
                        const bmp = await createImageBitmap(blob);
                        const w = Math.min(255, bmp.width);
                        const h = Math.min(255, bmp.height);
                        const cvs = document.createElement('canvas');
                        cvs.width = w;
                        cvs.height = h;
                        const g2 = cvs.getContext('2d');
                        g2.drawImage(bmp, 0, 0, w, h);
                        const idata = g2.getImageData(0, 0, w, h).data;
                        const px = new Uint8Array(w * h);
                        for (let k = 0; k < w * h; k++) {
                            const r = idata[k * 4];
                            const gr = idata[k * 4 + 1];
                            const b = idata[k * 4 + 2];
                            const a = idata[k * 4 + 3];
                            if (a < 128) continue;
                            const luma = 0.299 * r + 0.587 * gr + 0.114 * b;
                            if (luma < 40) continue;
                            px[k] = summary.isUnicode ? 1 : (summary.bpp <= 4 ? Math.max(1, Math.min(15, Math.round(luma / 17))) : Math.max(1, Math.round(luma)));
                        }
                        await applyEditOpAndSync({
                            kind: 'setGlyphPixels',
                            code: selectedCode,
                            width: w,
                            height: h,
                            yOffset: 0,
                            pixelsB64: _fntvBytesToBase64(px),
                            autoUnlink
                        }, { toastMsg: t('fnt_pasted_glyph_toast') });
                        return;
                    }
                } catch (_) {}
            }
            showNotification(t('fnt_clipboard_empty_toast'), 'info', 2400);
        });
    }

    if (cloneBaseBtn) {
        cloneBaseBtn.addEventListener('click', async () => {
            if (selectedCode === null) return;
            let srcCode = _fntvLatinBaseChar(selectedCode);
            if (srcCode === null && ghostCode !== null && ghostCode !== selectedCode) {
                srcCode = ghostCode;
            }
            if (srcCode === null) {
                showNotification(t('fnt_clone_base_hint_toast'), 'info', 3000);
                if (ghostInp) ghostInp.focus();
                return;
            }
            await applyEditOpAndSync({
                kind: 'cloneGlyph',
                targetCode: selectedCode,
                sourceCode: srcCode,
                autoUnlink
            }, { toastMsg: t('fnt_cloned_base_toast') });
        });
    }

    if (restoreOrigBtn) {
        restoreOrigBtn.addEventListener('click', async () => {
            if (selectedCode === null) return;
            await applyEditOpAndSync({
                kind: 'restoreGlyphOriginal',
                code: selectedCode
            }, { toastMsg: t('fnt_restored_glyph_toast') });
        });
    }

    const commitMetrics = async () => {
        if (selectedCode === null) return;
        const gl = glyphCacheA.get(selectedCode);
        if (!gl) return;
        const nw = edWidthInp ? Math.max(0, Math.min(255, Math.round(Number(edWidthInp.value) || 0))) : gl.width;
        const nh = edHeightInp ? Math.max(0, Math.min(255, Math.round(Number(edHeightInp.value) || 0))) : gl.height;
        const ny = edYOffInp ? Math.max(0, Math.min(255, Math.round(Number(edYOffInp.value) || 0))) : gl.yOffset;
        if (nw === gl.width && nh === gl.height && ny === gl.yOffset) return;
        const ok = await applyEditOpAndSync({
            kind: 'setGlyphMetrics',
            code: selectedCode,
            width: nw,
            height: nh,
            yOffset: ny,
            autoUnlink
        });
        if (!ok && !isStale()) renderDetailGlyph();
    };
    if (edWidthInp) edWidthInp.addEventListener('change', commitMetrics);
    if (edHeightInp) edHeightInp.addEventListener('change', commitMetrics);
    if (edYOffInp) edYOffInp.addEventListener('change', commitMetrics);

    if (shiftExpandChk) {
        shiftExpandChk.addEventListener('change', () => { shiftExpand = Boolean(shiftExpandChk.checked); });
    }
    mountEl.querySelectorAll('[data-fnt-shift]').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (selectedCode === null) return;
            const [dx, dy] = String(btn.getAttribute('data-fnt-shift') || '0,0').split(',').map(Number);
            applyEditOpAndSync({
                kind: 'shiftGlyph',
                code: selectedCode,
                dx: dx || 0,
                dy: dy || 0,
                expand: shiftExpand,
                autoUnlink
            });
        });
    });
    if (autoFitPadInp) {
        autoFitPadInp.addEventListener('input', () => {
            autoFitPad = Math.max(0, Math.min(4, Math.round(Number(autoFitPadInp.value) || 0)));
        });
    }
    if (autoFitOneBtn) {
        autoFitOneBtn.addEventListener('click', () => {
            if (selectedCode === null) return;
            applyEditOpAndSync({
                kind: 'autoFitWidth',
                codes: [selectedCode],
                padding: autoFitPad,
                autoUnlink
            });
        });
    }
    if (centerOneBtn) {
        centerOneBtn.addEventListener('click', () => {
            if (selectedCode === null) return;
            applyEditOpAndSync({
                kind: 'batchOp',
                codes: [selectedCode],
                action: 'centerHorizontal',
                autoUnlink
            });
        });
    }
    if (autoUnlinkChk) {
        autoUnlinkChk.addEventListener('change', () => {
            autoUnlink = Boolean(autoUnlinkChk.checked);
            persistPrefs();
        });
    }
    if (unlinkNowBtn) {
        unlinkNowBtn.addEventListener('click', () => {
            if (selectedCode === null) return;
            applyEditOpAndSync({ kind: 'unlinkShared', code: selectedCode }, {
                toastMsg: t('fnt_unlinked_toast')
            });
        });
    }

    // Batch toolbar actions
    if (batchToggleBtn) {
        batchToggleBtn.addEventListener('click', () => {
            multiSelectMode = !multiSelectMode;
            syncBatchChrome();
        });
    }
    if (batchClearBtn) {
        batchClearBtn.addEventListener('click', () => {
            batchSelectedCodes.clear();
            syncBatchChrome();
            repaintAllAtlases();
        });
    }
    if (batchEqDigitsBtn) {
        batchEqDigitsBtn.addEventListener('click', () => {
            applyEditOpAndSync({
                kind: 'batchOp',
                codes: [],
                action: 'equalizeDigits',
                autoUnlink
            }, { toastMsg: t('fnt_batch_eq_digits_toast') });
        });
    }
    mountEl.querySelectorAll('[data-fnt-batch-act]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            if (batchSelectedCodes.size === 0) return;
            const act = btn.getAttribute('data-fnt-batch-act');
            const codes = Array.from(batchSelectedCodes);
            if (act === 'fixedWidth') {
                const dlg = await _fntvShowFixedWidthDialog({ defaultWidth: summary.fontWidth || 8 });
                if (!dlg || isStale()) return;
                await applyEditOpAndSync({
                    kind: 'batchOp',
                    codes,
                    action: 'setFixedWidth',
                    width: dlg.width,
                    center: dlg.center,
                    autoUnlink
                });
            } else if (act === 'center') {
                await applyEditOpAndSync({ kind: 'batchOp', codes, action: 'centerHorizontal', autoUnlink });
            } else if (act === 'autoFit') {
                await applyEditOpAndSync({ kind: 'batchOp', codes, action: 'autoFitWidth', padding: autoFitPad, autoUnlink });
            } else if (act === 'shiftL' || act === 'shiftR' || act === 'shiftU' || act === 'shiftD') {
                const dx = act === 'shiftL' ? -1 : (act === 'shiftR' ? 1 : 0);
                const dy = act === 'shiftU' ? -1 : (act === 'shiftD' ? 1 : 0);
                await applyEditOpAndSync({ kind: 'batchOp', codes, action: 'shift', dx, dy, expand: shiftExpand, autoUnlink });
            } else if (act === 'replaceColor') {
                const dlg = await _fntvShowReplaceColorDialog({ bpp: summary.bpp, paletteRgb8: activePaletteRgb8 });
                if (!dlg || isStale()) return;
                await applyEditOpAndSync({
                    kind: 'batchOp',
                    codes,
                    action: 'replaceColor',
                    fromIndex: dlg.fromIndex,
                    toIndex: dlg.toIndex,
                    autoUnlink
                });
            } else if (act === 'clearPixels') {
                await applyEditOpAndSync({ kind: 'batchOp', codes, action: 'clearPixels', autoUnlink });
            } else if (act === 'delete') {
                await applyEditOpAndSync({ kind: 'deleteGlyphs', codes }, {
                    toastMsg: t('fnt_deleted_glyphs_toast', { count: codes.length })
                });
                batchSelectedCodes.clear();
                syncBatchChrome();
            }
        });
    });

    // Keyboard shortcuts (Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z, Ctrl+S) scoped cleanly to this viewer
    mountEl.addEventListener('keydown', (ev) => {
        if (!editMode && !(summary && summary.dirty)) return;
        const tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : '';
        const inpType = tag === 'input' ? String(ev.target.type || 'text').toLowerCase() : '';
        const isTextEntry = tag === 'textarea'
            || tag === 'select'
            || (tag === 'input' && inpType !== 'checkbox' && inpType !== 'range' && inpType !== 'button' && inpType !== 'color');
        if (isTextEntry) return;
        if (!(ev.ctrlKey || ev.metaKey)) return;
        const k = String(ev.key || '').toLowerCase();
        if (k === 'z' && !ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            runUndoRedo('undo');
        } else if (k === 'y' || (k === 'z' && ev.shiftKey)) {
            ev.preventDefault();
            ev.stopPropagation();
            runUndoRedo('redo');
        } else if (k === 's') {
            ev.preventDefault();
            ev.stopPropagation();
            if (summary && summary.dirty) runSaveSession(false);
        }
    });

    syncEditChrome();

    const copyPreviewBtn = q('[data-fnt-copy-preview]');
    if (copyPreviewBtn) {
        copyPreviewBtn.addEventListener('click', async () => {
            const needed = collectCodesForText(previewText, summary);
            await fetchGlyphCodes(ctx.sessionId, glyphCacheA, needed);
            if (isStale()) return;
            const raw = _fntvRenderTextRgba(previewText, summary, glyphCacheA, getRenderStyle(summary), {
                encoding,
                spacing: previewSpacing,
                wrap: previewWrap,
                maxWidthPx: 512,
                shadow: previewShadow,
                shadowX,
                shadowY,
                shadowColor,
                transparentBg: true
            });
            _fntvCopyRgbaAsPng(raw.rgba, raw.width, raw.height);
        });
    }

    const expSheetBtn = q('[data-fnt-export-sheet]');
    const expPreviewBtn = q('[data-fnt-export-preview]');
    if (expSheetBtn) expSheetBtn.addEventListener('click', () => runExportPng(true));
    if (expPreviewBtn) expPreviewBtn.addEventListener('click', () => runExportPng(false));

    if (pvTextEl) {
        pvTextEl.addEventListener('input', () => {
            previewText = pvTextEl.value;
            scheduleTextPreview();
        });
    }
    const pvWrapChk = q('[data-fnt-pv-wrap]');
    const pvSpacingInp = q('[data-fnt-pv-spacing]');
    const pvShadowChk = q('[data-fnt-pv-shadow]');
    const pvShxInp = q('[data-fnt-pv-shx]');
    const pvShyInp = q('[data-fnt-pv-shy]');
    const pvShcolInp = q('[data-fnt-pv-shcol]');
    if (pvWrapChk) pvWrapChk.addEventListener('change', () => { previewWrap = Boolean(pvWrapChk.checked); persistPrefs(); scheduleTextPreview(); });
    if (pvSpacingInp) pvSpacingInp.addEventListener('input', () => { previewSpacing = Math.max(-2, Math.min(8, Math.round(Number(pvSpacingInp.value) || 0))); persistPrefs(); scheduleTextPreview(); });
    if (pvShadowChk) pvShadowChk.addEventListener('change', () => { previewShadow = Boolean(pvShadowChk.checked); persistPrefs(); scheduleTextPreview(); });
    if (pvShxInp) pvShxInp.addEventListener('input', () => { shadowX = Math.max(-4, Math.min(4, Math.round(Number(pvShxInp.value) || 0))); persistPrefs(); scheduleTextPreview(); });
    if (pvShyInp) pvShyInp.addEventListener('input', () => { shadowY = Math.max(-4, Math.min(4, Math.round(Number(pvShyInp.value) || 0))); persistPrefs(); scheduleTextPreview(); });
    if (pvShcolInp) pvShcolInp.addEventListener('input', () => { shadowColor = pvShcolInp.value || '#cc2222'; persistPrefs(); scheduleTextPreview(); });

    if (diffSelEl) {
        diffSelEl.addEventListener('change', () => {
            const idx = Number(diffSelEl.value);
            const list = diffSelEl._candidates || [];
            if (Number.isInteger(idx) && list[idx]) {
                loadComparisonFont(list[idx].target, list[idx].name);
            }
        });
    }
    if (diffBrowseBtn) {
        diffBrowseBtn.addEventListener('click', async () => {
            try {
                const pickedPath = await api.pickFntFile();
                if (!pickedPath || isStale()) return;
                const name = String(pickedPath).split(/[\\/]/).pop() || 'font.fnt';
                await loadComparisonFont({ kind: 'disk', path: String(pickedPath) }, name);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('fnt_load_error'), 'error', 3600);
            }
        });
    }
    if (diffSwapBtn) {
        diffSwapBtn.addEventListener('click', async () => {
            if (!compareSummary || !ctx.compareSessionId) return;
            const oldSidA = ctx.sessionId;
            ctx.sessionId = ctx.compareSessionId;
            ctx.compareSessionId = oldSidA;
            const oldSum = summary;
            summary = compareSummary;
            compareSummary = oldSum;
            const oldTarget = primaryTarget;
            primaryTarget = compareTarget;
            compareTarget = oldTarget;
            const oldName = primaryName;
            primaryName = compareName;
            compareName = oldName;

            const oldCacheA = new Map(glyphCacheA);
            glyphCacheA.clear();
            glyphCacheB.forEach((v, k) => glyphCacheA.set(k, v));
            glyphCacheB.clear();
            oldCacheA.forEach((v, k) => glyphCacheB.set(k, v));
            clearAtlasRegistry();
            diffCheckedCodes.clear();
            batchSelectedCodes.clear();
            selectedCode = null;
            selectedDiffCode = null;
            diffPage = 0;

            if (metaEl) metaEl.innerHTML = renderMetaBarHtml(summary);
            if (diagHostEl) diagHostEl.innerHTML = renderDiagHtml(summary);
            syncEditChrome();
            try {
                compareDiff = await api.compareFntSessions({
                    leftSessionId: ctx.sessionId,
                    rightSessionId: ctx.compareSessionId
                });
                if (isStale()) return;
                populateDiffPicker();
                await renderBlocksList();
                await renderTextPreview();
                await renderCompareWorkspace();
            } catch (err) {
                showNotification(err && err.message ? err.message : t('fnt_load_error'), 'error', 4200);
            }
        });
    }
    if (diffCloseBtn) {
        diffCloseBtn.addEventListener('click', () => {
            closeCompareOnce();
            glyphCacheB.clear();
            compareTarget = null;
            compareName = '';
            compareSummary = null;
            compareDiff = null;
            selectedDiffCode = null;
            diffCheckedCodes.clear();
            populateDiffPicker();
            renderCompareWorkspace();
        });
    }

    // Load initial palette if a discovered one was remembered
    if (!summary.isUnicode && activePalId.startsWith('disc:')) {
        const idx = Number(activePalId.slice(5));
        const loaded = await _fntvLoadPaletteRgb8(discoveredPals[idx]);
        if (!isStale() && loaded) activePaletteRgb8 = loaded;
    }

    populateDiffPicker();
    await renderBlocksList();
    if (isStale()) return;
    await renderTextPreview();
    if (isStale()) return;

    // Dynamically reflow glyph atlases and wrapped text preview when drawer/PiP resizes
    if (typeof ResizeObserver === 'function') {
        let lastObservedBlocksW = blocksHostEl ? blocksHostEl.clientWidth : 0;
        let lastObservedPvW = pvStageEl ? pvStageEl.clientWidth : 0;
        layoutObserver = new ResizeObserver(() => {
            if (isStale()) return;
            if (resizeRaf) cancelAnimationFrame(resizeRaf);
            resizeRaf = requestAnimationFrame(() => {
                resizeRaf = 0;
                if (isStale()) return;
                const curBlocksW = blocksHostEl ? blocksHostEl.clientWidth : 0;
                if (curBlocksW > 0 && Math.abs(curBlocksW - lastObservedBlocksW) >= 4) {
                    lastObservedBlocksW = curBlocksW;
                    repaintAllAtlases();
                }
                const curPvW = pvStageEl ? pvStageEl.clientWidth : 0;
                if (curPvW > 0 && Math.abs(curPvW - lastObservedPvW) >= 4) {
                    lastObservedPvW = curPvW;
                    if (previewWrap) scheduleTextPreview();
                }
            });
        });
        if (blocksHostEl) layoutObserver.observe(blocksHostEl);
        if (pvStageEl) layoutObserver.observe(pvStageEl);
    }

    unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (isStale()) return;
        if (dprChanged) {
            repaintAllAtlases();
            renderDetailGlyph();
            renderTextPreview();
            if (activeTab === 'compare' && compareSummary) {
                renderDiffListPage();
                renderDiffDetail();
                renderDiffTextStack();
            }
        } else {
            mountEl.querySelectorAll('canvas').forEach(snapElementToPixel);
        }
    });

    if (opts && opts.initialCompareTarget) {
        await loadComparisonFont(opts.initialCompareTarget, opts.initialCompareName || 'Font B');
    }
    refreshTooltips(mountEl);
}

/* ==========================================================================
   PUBLIC EXPORTS
   ========================================================================== */

export function cleanupFntInspector(mountEl = null) {
    const targetEl = mountEl || _fntvDockedMountEl;
    if (!targetEl) return;
    const ctx = _FNTV_INSTANCES.get(targetEl);
    if (ctx) {
        ctx.disposed = true;
        _FNTV_INSTANCES.delete(targetEl);
        if (typeof ctx.cleanup === 'function') {
            const fn = ctx.cleanup;
            ctx.cleanup = null;
            try { fn(); } catch (_) {}
        }
    }
    if (_fntvDockedMountEl === targetEl) {
        _fntvDockedMountEl = null;
    }
}

export function renderFntCompareInspector(pane, entryA, entryB, mountEl, opts = {}) {
    if (!pane || !entryA || !entryB || !mountEl) return () => {};
    const targetB = _fntvBuildTarget(pane, entryB);
    return _fntvRenderInspector(pane, entryA, mountEl, {
        ...opts,
        initialTab: 'compare',
        initialCompareTarget: targetB,
        initialCompareName: String(entryB.name || '')
    });
}

export function registerFntViewer() {
    registerViewer({
        id: 'fnt',
        priority: 45,
        labelKey: 'inspect_as_fnt',
        inspectAsSelectable: true,
        canHandle(entry) {
            return _fntvIsFntEntry(entry);
        },
        getRowIconKey() {
            return 'font';
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _fntvRenderInspector(pane, entry, mountEl, opts);
        },
        cleanup: cleanupFntInspector,
        onDoubleClick(pane) {
            const drawer = document.getElementById('inspectorDrawer');
            if (drawer && drawer.classList.contains('collapsed')) {
                toggleInspectorDrawer(true);
            }
            return true;
        },
        getContextMenuItems(pane, selectedEntries) {
            const list = Array.isArray(selectedEntries) ? selectedEntries : [];
            if (list.length === 1 && _fntvIsFntEntry(list[0])) {
                const entry = list[0];
                return [
                    {
                        label: t('fnt_ctx_open_pip'),
                        icon: 'pip',
                        tooltip: t('tt_fnt_open_pip'),
                        onClick: () => openPipWindow({ pane, entry, forcedViewerId: 'fnt' })
                    },
                    {
                        label: t('fnt_ctx_compare'),
                        icon: 'font',
                        onClick: () => {
                            const drawer = document.getElementById('inspectorDrawer');
                            if (drawer && drawer.classList.contains('collapsed')) {
                                toggleInspectorDrawer(true);
                            }
                            const slot = document.getElementById('inspectorToolSlot');
                            if (slot) _fntvRenderInspector(pane, entry, slot, { initialTab: 'compare' });
                        }
                    }
                ];
            }
            if (list.length === 2 && _fntvIsFntEntry(list[0]) && _fntvIsFntEntry(list[1])) {
                return [
                    {
                        label: t('fnt_ctx_compare_selected'),
                        icon: 'font',
                        onClick: () => {
                            const drawer = document.getElementById('inspectorDrawer');
                            if (drawer && drawer.classList.contains('collapsed')) {
                                toggleInspectorDrawer(true);
                            }
                            const slot = document.getElementById('inspectorToolSlot');
                            if (slot) renderFntCompareInspector(pane, list[0], list[1], slot);
                        }
                    }
                ];
            }
            return [];
        }
    });
}
