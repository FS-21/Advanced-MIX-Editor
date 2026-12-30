/**
 * Advanced MIX Editor — TMP Terrain Inspector & Sub-Tile Metadata Editor
 * Registers 'tmp' (priority 25) on ViewerRegistry for isometric TS (48x24)
 * and RA2/YR (60x30) TMP templates as well as read-only classic TD/RA1 (24x24).
 *
 * Multi-instance safe: all per-viewer state is stored in WeakMap<HTMLElement, ctx>
 * so docked Inspector and floating PiP windows remain strictly isolated.
 */

import { ICONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import { matchesHotkey, getActionTooltip, getPalettePillTooltip } from '../core/hotkeys.js';
import {
    state,
    normalizePathKey,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    locationKey,
    resolveProfileForLocation,
    getActiveTab,
    getPartnerPane,
    savePersistedState,
    paletteTargetKey,
    rememberViewerPalette,
    clearRememberedViewerPalette,
    getRememberedViewerPalette,
    consumeExplicitActivePalette
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    showContextMenu,
    refreshTooltips,
    toggleInspectorDrawer,
    hideAllPopups,
    setupAutoRepeat,
    createZoomStepper,
    getDevicePixelRatio,
    snapElementToPixel,
    watchDevicePixelRatio
} from '../core/ui.js';
import {
    joinDiskPath,
    handleSwapLockedResult
} from '../explorer/operations.js';
import {
    reloadPane,
    renderInspectorSlot
} from '../explorer/pane.js';
import {
    _dlgMountDialog,
    _dlgRunModal,
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from '../dialogs/dialog_base.js';
import { registerViewer } from './registry.js';
import { TMP_RAMP_IMAGES, TMP_PREDEFINED_ZDATA } from './tmp_assets.js';

/* ==========================================================================
   CONSTANTS & STATIC TABLES
   ========================================================================== */

const _TMPV_EXTENSIONS = new Set([
    'tmp', 'tem', 'sno', 'urb', 'ubn', 'des', 'lun',
    'jun', 'juv', 'win', 'int', 'icn'
]);

const _TMPV_PRIMARY_MODES = Object.freeze([
    { id: 'normal', labelKey: 'tmpv_mode_normal', tipKey: 'tt_tmpv_mode_normal' },
    { id: 'zdata', labelKey: 'tmpv_mode_zdata', tipKey: 'tt_tmpv_mode_zdata' },
    { id: 'placeholders', labelKey: 'tmpv_mode_placeholders', tipKey: 'tt_tmpv_mode_placeholders' }
]);

const _TMPV_SECONDARY_MODES = Object.freeze([
    { id: 'real_zdata', labelKey: 'tmpv_mode_real_zdata', tipKey: 'tt_tmpv_mode_real_zdata' },
    { id: 'depth_audit', labelKey: 'tmpv_mode_depth_audit', tipKey: 'tt_tmpv_mode_depth_audit' },
    { id: 'height', labelKey: 'tmpv_mode_height', tipKey: 'tt_tmpv_mode_height' },
    { id: 'land_type', labelKey: 'tmpv_mode_land_type', tipKey: 'tt_tmpv_mode_land_type' },
    { id: 'radar', labelKey: 'tmpv_mode_radar', tipKey: 'tt_tmpv_mode_radar' }
]);
const _TMPV_ZTEST_ORIGIN = 0x4000;
const _TMPV_ZTEST_SPRITE_CACHE = new Map();
const _TMPV_ISOGRID_TILE_CACHE = new Map();

const _TMPV_AUDIT_HAS_MAIN = 0x01;
const _TMPV_AUDIT_HAS_MAIN_Z = 0x02;
const _TMPV_AUDIT_HAS_EXTRA_PX = 0x04;
const _TMPV_AUDIT_HAS_EXTRA_Z = 0x08;
const _TMPV_AUDIT_MAIN_ROW_REPEAT = 0x10;
const _TMPV_AUDIT_SEAM_EQUAL_Z = 0x20;
const _TMPV_AUDIT_EXTRA_BEHIND = 0x40;
const _TMPV_AUDIT_MASK_GAP = 0x80;
const _TMPV_AUDIT_EXTRA_WINS = 0x01;
const _TMPV_AUDIT_HEAT_STOPS = Object.freeze([
    [0.0, 26, 20, 74],
    [0.2, 34, 96, 214],
    [0.4, 18, 194, 212],
    [0.6, 46, 204, 113],
    [0.8, 245, 176, 36],
    [1.0, 255, 246, 218]
]);

const _TMPV_VIEW_MODES = Object.freeze([..._TMPV_PRIMARY_MODES, ..._TMPV_SECONDARY_MODES]);
const _TMPV_VALID_MODES = new Set(_TMPV_VIEW_MODES.map((m) => m.id));
const _TMPV_GRID_STYLES = Object.freeze(['none', 'light', 'dark']);
const _TMPV_BG_MODES = Object.freeze(['checker', 'dark', 'black', 'blue', 'magenta']);
const _TMPV_ZOOM_MIN_PCT = 25;
const _TMPV_ZOOM_MAX_PCT = 1600;
const _TMPV_ZOOM_STEP_PCT = 25;
const _TMPV_ZPRE_CELL_IDS = Object.freeze([21, 22]);
const _TMPV_ZPRE_EXTRA_IDS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
const _TMPV_ZIMG_MODES = Object.freeze([
    { id: 'vdown', labelKey: 'tmpv_zimg_vdown', grad: 'linear-gradient(180deg, #1b1b1b 0%, #f0f0f0 100%)' },
    { id: 'vup', labelKey: 'tmpv_zimg_vup', grad: 'linear-gradient(0deg, #1b1b1b 0%, #f0f0f0 100%)' },
    { id: 'hright', labelKey: 'tmpv_zimg_hright', grad: 'linear-gradient(90deg, #1b1b1b 0%, #f0f0f0 100%)' },
    { id: 'hleft', labelKey: 'tmpv_zimg_hleft', grad: 'linear-gradient(270deg, #1b1b1b 0%, #f0f0f0 100%)' },
    { id: 'mirrorv', labelKey: 'tmpv_zimg_mirrorv', grad: 'linear-gradient(180deg, #f0f0f0 0%, #1b1b1b 50%, #f0f0f0 100%)' },
    { id: 'mirrorv_inv', labelKey: 'tmpv_zimg_mirrorv_inv', grad: 'linear-gradient(180deg, #1b1b1b 0%, #f0f0f0 50%, #1b1b1b 100%)' },
    { id: 'mirrorh', labelKey: 'tmpv_zimg_mirrorh', grad: 'linear-gradient(90deg, #f0f0f0 0%, #1b1b1b 50%, #f0f0f0 100%)' },
    { id: 'mirrorh_inv', labelKey: 'tmpv_zimg_mirrorh_inv', grad: 'linear-gradient(90deg, #1b1b1b 0%, #f0f0f0 50%, #1b1b1b 100%)' },
    { id: 'canonical_face', labelKey: 'tmpv_zimg_canonical_face', grad: 'linear-gradient(90deg, #4b5563 0%, #f0f0f0 50%, #4b5563 100%)' }
]);
const _TMPV_Z_PRESETS = Object.freeze([
    { id: 'flat', labelKey: 'tmpv_zpreset_flat' },
    { id: 'slope_n', labelKey: 'tmpv_zpreset_slope_n' },
    { id: 'slope_s', labelKey: 'tmpv_zpreset_slope_s' },
    { id: 'slope_e', labelKey: 'tmpv_zpreset_slope_e' },
    { id: 'slope_w', labelKey: 'tmpv_zpreset_slope_w' },
    { id: 'slope_nw', labelKey: 'tmpv_zpreset_slope_nw' },
    { id: 'slope_ne', labelKey: 'tmpv_zpreset_slope_ne' },
    { id: 'slope_se', labelKey: 'tmpv_zpreset_slope_se' },
    { id: 'slope_sw', labelKey: 'tmpv_zpreset_slope_sw' },
    { id: 'peak', labelKey: 'tmpv_zpreset_peak' },
    { id: 'valley', labelKey: 'tmpv_zpreset_valley' },
    { id: 'cone', labelKey: 'tmpv_zpreset_cone' },
    { id: 'cliff_left', labelKey: 'tmpv_zpreset_cliff_left' },
    { id: 'cliff_right', labelKey: 'tmpv_zpreset_cliff_right' },
    { id: 'mirror_peak', labelKey: 'tmpv_zpreset_mirror_peak' },
    { id: 'mirror_valley', labelKey: 'tmpv_zpreset_mirror_valley' },
    { id: 'clear_void', labelKey: 'tmpv_zpreset_clear_void' }
]);
const _TMPV_MAX_PAL_CACHE = 24;
const _TMPV_THUMB_MAX_W = 60;
const _TMPV_THUMB_MAX_H = 32;
const _TMPV_CONTEXT_ORIGINS = new Set([
    'currentMix', 'parentMix', 'currentDir', 'siblingMix', 'partner', 'external'
]);

const _TMPV_BUILTIN_GROUPS = Object.freeze([
    { tag: 'TD', labelKey: 'mv_pal_group_td' },
    { tag: 'RA1', labelKey: 'mv_pal_group_ra1' },
    { tag: 'TS', labelKey: 'mv_pal_group_ts' },
    { tag: 'RA2', labelKey: 'mv_pal_group_ra2' },
    { tag: 'YR', labelKey: 'mv_pal_group_yr' }
]);

const _TMPV_LAND_TYPES = Object.freeze([
    { id: 0, key: 'tmpv_land_0', color: '#4c9e4c' },
    { id: 1, key: 'tmpv_land_1', color: '#5cae5c' },
    { id: 2, key: 'tmpv_land_2', color: '#8ad6ee' },
    { id: 3, key: 'tmpv_land_3', color: '#74c6e4' },
    { id: 4, key: 'tmpv_land_4', color: '#62b8da' },
    { id: 5, key: 'tmpv_land_5', color: '#7a5ca8' },
    { id: 6, key: 'tmpv_land_6', color: '#b0804a' },
    { id: 7, key: 'tmpv_land_7', color: '#868a92' },
    { id: 8, key: 'tmpv_land_8', color: '#6e727a' },
    { id: 9, key: 'tmpv_land_9', color: '#2e76ce' },
    { id: 10, key: 'tmpv_land_10', color: '#e0c67e' },
    { id: 11, key: 'tmpv_land_11', color: '#525660' },
    { id: 12, key: 'tmpv_land_12', color: '#606470' },
    { id: 13, key: 'tmpv_land_13', color: '#6cbc6c' },
    { id: 14, key: 'tmpv_land_14', color: '#927c48' },
    { id: 15, key: 'tmpv_land_15', color: '#ba4e42' }
]);

// Corner elevation offsets [N, E, S, W] in isometric tile slope notation (0..2)
const _TMPV_RAMP_CORNERS = Object.freeze([
    [0, 0, 0, 0], // 0: Flat
    [1, 0, 0, 1], // 1: NW high
    [1, 1, 0, 0], // 2: NE high
    [0, 1, 1, 0], // 3: SE high
    [0, 0, 1, 1], // 4: SW high
    [1, 1, 0, 1], // 5: Inner S low
    [1, 1, 1, 0], // 6: Inner W low
    [0, 1, 1, 1], // 7: Inner N low
    [1, 0, 1, 1], // 8: Inner E low
    [1, 0, 0, 0], // 9: Outer N high
    [0, 1, 0, 0], // 10: Outer E high
    [0, 0, 1, 0], // 11: Outer S high
    [0, 0, 0, 1], // 12: Outer W high
    [2, 1, 0, 1], // 13: Double N->S
    [1, 2, 1, 0], // 14: Double E->W
    [0, 1, 2, 1], // 15: Double S->N
    [1, 0, 1, 2], // 16: Double W->E
    [1, 0, 1, 0], // 17: Saddle N+S
    [0, 1, 0, 1], // 18: Saddle E+W
    [2, 0, 0, 0], // 19: Steep N peak
    [0, 2, 0, 0]  // 20: Steep E peak
]);

function _tmpvRampName(rampId) {
    const id = Math.min(20, Math.max(0, Number.parseInt(rampId, 10) || 0));
    return t(`tmpv_ramp_${id}`);
}

function _tmpvLandNameOnly(landId) {
    const id = Number(landId) || 0;
    const meta = _TMPV_LAND_TYPES[id];
    return meta ? t(meta.key) : '';
}

const _TMPV_SVG = Object.freeze({
    saveAs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7"/><path d="M7 3v5h8V3"/><path d="M18 14v7"/><path d="M14.5 17.5h7"/></svg>',
    clearExtra: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="14" height="12" rx="1.5"/><line x1="14" y1="14" x2="21" y2="21"/><line x1="21" y1="14" x2="14" y2="21"/></svg>',
    bond: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    grip: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>',
    close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>'
});

// Multi-instance state keyed strictly by mount element
const _tmpvInstances = new WeakMap();
let _tmpvDockedMountEl = null;
const _tmpvPendingRebind = new Map();
let _tmpvSeqCounter = 0;

// Shared read-only palette color cache (LRU)
const _tmpvPalColorsCache = new Map();

// Single active floating palette popover instance (top-layer safe across docked & PiP)
let _tmpvPopoverEl = null;
let _tmpvPopoverOwnerCtx = null;
let _tmpvPopoverAnchorEl = null;
let _tmpvPopoverGlobalsBound = false;
let _tmpvViewPopEl = null;
let _tmpvViewPopOwnerCtx = null;
let _tmpvRampPopEl = null;
let _tmpvRampPopOwnerCtx = null;
let _tmpvZToolPopEl = null;
let _tmpvZToolPopOwnerCtx = null;
let _tmpvZToolPopKind = null;
let _tmpvZToolPopRefreshFn = null;
const _tmpvZToolLastPos = new Map();
const _tmpvZPreDecodedCache = new Map();
let _tmpvFloatPopGlobalsBound = false;
let _tmpvLastActiveCtx = null;

/* ==========================================================================
   HELPERS: EXTENSIONS, TARGETS, PREFS, COLORS & BINARY UNPACKERS
   ========================================================================== */

function _tmpvExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _tmpvIsTmpEntry(entry, pane) {
    if (!entry || entry.isDir || entry.isMix) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const ft = String(entry.fileType || '').trim().toUpperCase();
    if (ft === 'TMP') return true;
    if (ft && ft !== 'BIN') return false;
    return _TMPV_EXTENSIONS.has(_tmpvExtNoDot(entry.name));
}

function _tmpvBuildTarget(pane, entry) {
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

function _tmpvNormalizeBuiltinId(raw) {
    return String(raw || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function _tmpvResolveBuiltinTag(pal) {
    if (!pal) return '';
    const direct = String(pal.gameTag || '').trim().toUpperCase();
    if (direct) return direct;
    if (pal.target && pal.target.kind === 'builtinPalette') {
        const norm = _tmpvNormalizeBuiltinId(pal.target.id);
        const slash = norm.indexOf('/');
        if (slash > 0) {
            const prefix = norm.slice(0, slash).toUpperCase();
            if (_TMPV_BUILTIN_GROUPS.some((g) => g.tag === prefix)) {
                return prefix;
            }
        }
    }
    return '';
}

function _tmpvFormatOrigBadge(tag) {
    return tag ? t('mv_pal_badge_orig_tag', { tag }) : t('mv_pal_badge_orig');
}

function _tmpvTargetKey(target) {
    return paletteTargetKey(target);
}

function _tmpvLooseKey(loc, fileName) {
    if (!loc) return '';
    return `${locationKey(loc)}::${normalizePathKey(String(fileName || ''))}`;
}

function _tmpvCloneMediaTarget(target) {
    if (!target || typeof target !== 'object') return null;
    if (target.kind === 'builtinPalette') {
        return { kind: 'builtinPalette', id: _tmpvNormalizeBuiltinId(target.id) };
    }
    if (target.kind === 'mixEntry') {
        return {
            kind: 'mixEntry',
            rootPath: String(target.rootPath || ''),
            nestedChain: Array.isArray(target.nestedChain)
                ? target.nestedChain.map((s) => ({
                    id: Number(s.id) >>> 0,
                    name: String(s.name || '')
                }))
                : [],
            entryId: Number(target.entryId) >>> 0,
            entryName: String(target.entryName || '')
        };
    }
    if (target.kind === 'bagEntry') {
        return {
            kind: 'bagEntry',
            parent: cloneLocation(target.parent),
            bagName: String(target.bagName || ''),
            idxName: String(target.idxName || ''),
            entryName: String(target.entryName || '')
        };
    }
    if (target.kind === 'disk') {
        return { kind: 'disk', path: String(target.path || '') };
    }
    return null;
}

function _tmpvFormatCount(n) {
    const locale = getCurrentLanguage() || 'en';
    return (Number(n) || 0).toLocaleString(locale);
}

function _tmpvClampByte(v) {
    const n = Math.round(Number(v) || 0);
    if (n < 0) return 0;
    if (n > 255) return 255;
    return n;
}

function _tmpvRgbToHex(rgb) {
    const r = _tmpvClampByte(Array.isArray(rgb) ? rgb[0] : 0);
    const g = _tmpvClampByte(Array.isArray(rgb) ? rgb[1] : 0);
    const b = _tmpvClampByte(Array.isArray(rgb) ? rgb[2] : 0);
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase();
}

function _tmpvHexToRgb(hex) {
    const m = String(hex || '').trim().match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!m) return [0, 0, 0];
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

function _tmpvBuildGrayscalePalette() {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        out[i] = [i, i, i];
    }
    return out;
}

function _tmpvNormalizeColors256(raw) {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = Array.isArray(raw) && Array.isArray(raw[i]) ? raw[i] : [i, i, i];
        out[i] = [_tmpvClampByte(c[0]), _tmpvClampByte(c[1]), _tmpvClampByte(c[2])];
    }
    return out;
}

function _tmpvSamplePreviewStrip(colorsRgb8) {
    const strip = [];
    const src = Array.isArray(colorsRgb8) ? colorsRgb8 : [];
    for (let i = 0; i < 32; i++) {
        const idx = Math.min(255, i * 8);
        const c = src[idx] || [idx, idx, idx];
        strip.push([_tmpvClampByte(c[0]), _tmpvClampByte(c[1]), _tmpvClampByte(c[2])]);
    }
    return strip;
}

function _tmpvBuildStripSpansHtml(strip) {
    if (!Array.isArray(strip) || strip.length === 0) return '';
    const parts = [];
    const count = Math.min(32, strip.length);
    for (let i = 0; i < count; i++) {
        const c = strip[i] || [0, 0, 0];
        parts.push(`<span style="flex:1;background:rgb(${_tmpvClampByte(c[0])},${_tmpvClampByte(c[1])},${_tmpvClampByte(c[2])});"></span>`);
    }
    return parts.join('');
}

function _tmpvReadPrefs() {
    const p = (state && state.prefs) || {};
    const rawMode = String(p.tmpViewMode || 'normal').toLowerCase();
    const mappedMode = rawMode === 'extra_only' ? 'normal' : rawMode;
    const viewMode = _TMPV_VALID_MODES.has(mappedMode) ? mappedMode : 'normal';
    const zRaw = String(p.tmpZoom ?? 'fit').toLowerCase();
    const zNum = Number(zRaw);
    const zoom = zRaw === 'fit'
        ? 'fit'
        : (Number.isFinite(zNum) && zNum >= _TMPV_ZOOM_MIN_PCT / 100 && zNum <= _TMPV_ZOOM_MAX_PCT / 100 ? Math.round(zNum * 100) / 100 : 'fit');
    const bgMode = _TMPV_BG_MODES.includes(p.tmpBgMode) ? p.tmpBgMode : 'checker';
    const rawGrid = String(p.tmpGridStyle || '').toLowerCase();
    const gridStyle = _TMPV_GRID_STYLES.includes(rawGrid)
        ? rawGrid
        : (p.tmpShowGrid ? 'light' : 'none');
    return {
        viewMode,
        zoom,
        bgMode,
        showExtra: p.tmpShowExtra !== false,
        gridStyle,
        flatCells: Boolean(p.tmpFlatCells),
        bondSelection: p.tmpBondSelection !== false,
        showEmpty: Boolean(p.tmpShowEmpty)
    };
}

function _tmpvPersistPrefs(ctx) {
    if (!state || !state.prefs || !ctx) return;
    state.prefs.tmpViewMode = ctx.viewMode;
    state.prefs.tmpZoom = ctx.zoom === 'fit' ? 'fit' : String(ctx.zoom);
    state.prefs.tmpBgMode = ctx.bgMode;
    state.prefs.tmpShowExtra = Boolean(ctx.showExtra);
    state.prefs.tmpGridStyle = _TMPV_GRID_STYLES.includes(ctx.gridStyle) ? ctx.gridStyle : 'none';
    state.prefs.tmpShowGrid = state.prefs.tmpGridStyle !== 'none';
    state.prefs.tmpFlatCells = Boolean(ctx.flatCells);
    state.prefs.tmpBondSelection = Boolean(ctx.bondSelection);
    state.prefs.tmpShowEmpty = Boolean(ctx.showEmpty);
    savePersistedState();
}

function _tmpvUnpackRgba(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 8) {
        return { width: 0, height: 0, rgba: new Uint8ClampedArray(0) };
    }
    const dv = new DataView(buffer);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const expected = width * height * 4;
    if (width === 0 || height === 0 || 8 + expected > buffer.byteLength) {
        return { width: 0, height: 0, rgba: new Uint8ClampedArray(0) };
    }
    return {
        width,
        height,
        rgba: new Uint8ClampedArray(buffer, 8, expected)
    };
}

function _tmpvUnpackPickBuffer(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 8) {
        return null;
    }
    const dv = new DataView(buffer);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const expected = width * height * 5;
    if (width === 0 || height === 0 || 8 + expected > buffer.byteLength) {
        return null;
    }
    return { width, height, dv };
}

function _tmpvUnpackTileThumbs(buffer) {
    const out = new Map();
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 4) {
        return out;
    }
    const dv = new DataView(buffer);
    const count = dv.getUint32(0, true);
    let offset = 4;
    for (let i = 0; i < count; i++) {
        if (offset + 9 > buffer.byteLength) break;
        const slot = dv.getUint32(offset, true);
        const kind = dv.getUint8(offset + 4);
        const w = dv.getUint16(offset + 5, true);
        const h = dv.getUint16(offset + 7, true);
        offset += 9;
        const byteLen = w * h * 4;
        if (offset + byteLen > buffer.byteLength) break;
        if (w > 0 && h > 0 && kind <= 3) {
            out.set(`${slot}:${kind}`, {
                w,
                h,
                rgba: new Uint8ClampedArray(buffer.slice(offset, offset + byteLen))
            });
        }
        offset += byteLen;
    }
    return out;
}

function _tmpvClampZ(v, fallback) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    if (n < 0) return 0;
    if (n > 254) return 254;
    return n;
}

function _tmpvParseIntField(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    const n = Number.parseInt(s, 10);
    return Number.isFinite(n) ? n : null;
}

function _tmpvBuildRampSvg(rampId) {
    const corners = _TMPV_RAMP_CORNERS[rampId] || _TMPV_RAMP_CORNERS[0];
    const step = 2.6;
    const baseY = 9.8;
    const nx = 11;
    const ny = baseY - 4.2 - corners[0] * step;
    const ex = 20;
    const ey = baseY - corners[1] * step;
    const sx = 11;
    const sy = baseY + 3.4 - corners[2] * step;
    const wx = 2;
    const wy = baseY - corners[3] * step;
    const maxC = Math.max(corners[0], corners[1], corners[2], corners[3]);
    const minC = Math.min(corners[0], corners[1], corners[2], corners[3]);
    const fill = maxC === minC
        ? 'rgba(148,163,184,0.18)'
        : (maxC >= 2 ? 'rgba(0,255,170,0.34)' : 'rgba(56,189,248,0.28)');
    const highDots = [];
    const pts = [[nx, ny, corners[0]], [ex, ey, corners[1]], [sx, sy, corners[2]], [wx, wy, corners[3]]];
    for (let i = 0; i < 4; i++) {
        if (pts[i][2] > minC) {
            highDots.push(`<circle cx="${pts[i][0].toFixed(1)}" cy="${pts[i][1].toFixed(1)}" r="${pts[i][2] >= 2 ? 1.5 : 1.1}" fill="currentColor"/>`);
        }
    }
    const ridgeLine = maxC > minC
        ? `<line x1="${wx.toFixed(1)}" y1="${wy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="currentColor" stroke-width="0.6" stroke-opacity="0.45"/>`
        : '';
    return `<svg viewBox="0 0 22 14" aria-hidden="true"><polygon points="${nx.toFixed(1)},${ny.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)} ${sx.toFixed(1)},${sy.toFixed(1)} ${wx.toFixed(1)},${wy.toFixed(1)}" fill="${fill}" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/>${ridgeLine}${highDots.join('')}</svg>`;
}

function _tmpvLandLabel(landId) {
    const id = Number(landId) || 0;
    const meta = _TMPV_LAND_TYPES[id];
    if (meta) return `${id}: ${t(meta.key)}`;
    return `${id}`;
}

function _tmpvVariantLabel(variant, bw, bh) {
    const v = String(variant || '').toLowerCase();
    const dims = (bw && bh) ? ` ${bw}×${bh}` : '';
    if (v === 'ts') return `${t('tmpv_variant_ts')}${dims}`;
    if (v === 'ra2') return `${t('tmpv_variant_ra2')}${dims}`;
    if (v === 'custom') return `${t('tmpv_variant_custom')}${dims}`;
    if (v === 'classic_td') return `${t('tmpv_variant_td')}${dims}`;
    if (v === 'classic_ra') return `${t('tmpv_variant_ra')}${dims}`;
    return `TMP${dims}`;
}

function _tmpvOpenInspectorForEntry(pane) {
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        toggleInspectorDrawer(true);
        return true;
    }
    renderInspectorSlot(pane);
    return true;
}

/* ==========================================================================
   PALETTE DISCOVERY, STRICT FALLBACK PRIORITY & POPOVER
   ========================================================================== */

function _tmpvOriginRank(originKind) {
    if (originKind === 'currentMix' || originKind === 'currentDir') return 0;
    if (originKind === 'parentMix') return 1;
    if (originKind === 'siblingMix') return 2;
    if (originKind === 'partner') return 3;
    if (originKind === 'favorite') return 4;
    if (originKind === 'external') return 5;
    if (originKind === 'profile') return 6;
    if (originKind === 'builtin') return 99;
    return 50;
}

function _tmpvFormatOriginLabel(p) {
    if (!p) return '';
    const k = p.originKind;
    if (k === 'builtin') return p.originLabel || _tmpvFormatOrigBadge(_tmpvResolveBuiltinTag(p));
    if (k === 'currentMix') return t('mv_origin_current_mix');
    if (k === 'parentMix') return t('mv_origin_parent_mix');
    if (k === 'siblingMix') return p.originLabel || t('mv_origin_sibling_mix');
    if (k === 'currentDir') return t('mv_origin_current_dir');
    if (k === 'partner') return p.originLabel || t('mv_origin_partner');
    if (k === 'external') return t('mv_origin_external');
    if (k === 'favorite') return t('mv_origin_favorite');
    if (k === 'profile') return p.originLabel || t('mv_origin_profile');
    return p.originLabel || k || '';
}

function _tmpvMatchesFilter(pal, queryText) {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return true;
    const hay = `${pal.name || ''} ${pal.originLabel || ''} ${pal.gameTag || ''} ${pal.fullPathTooltip || ''}`.toLowerCase();
    if (q.includes('*') || q.includes('?')) {
        const esc = q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
        try {
            const re = new RegExp(esc, 'i');
            return re.test(pal.name || '') || re.test(hay);
        } catch (_) {}
    }
    return hay.includes(q);
}

function _tmpvGetPartnerPaneFor(pane) {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer' || !tab.splitEnabled) return null;
    if (pane && (tab.leftPane === pane || pane.id === (tab.leftPane && tab.leftPane.id))) {
        return tab.rightPane || null;
    }
    if (pane && (tab.rightPane === pane || pane.id === (tab.rightPane && tab.rightPane.id))) {
        return tab.leftPane || null;
    }
    return getPartnerPane(tab);
}

function _tmpvGetPartnerLocationForPane(pane) {
    const partner = _tmpvGetPartnerPaneFor(pane);
    if (!partner || !partner.location) return null;
    if (pane && pane.location && locationsEqual(partner.location, pane.location)) return null;
    return cloneLocation(partner.location);
}

async function _tmpvDiscoverPalettes(ctx, forceRefresh = false) {
    if (!ctx || !ctx.pane || !ctx.pane.location) return [];
    const profile = resolveProfileForLocation(ctx.pane.location);
    const profileDir = profile && profile.path ? profile.path : null;
    const partnerLocation = _tmpvGetPartnerLocationForPane(ctx.pane);
    const prevExt = (ctx.palettes || []).filter((p) => p && p.originKind === 'external' && p.target);

    try {
        const list = await api.discoverContextPalettes({
            location: ctx.pane.location,
            profileDir,
            partnerLocation,
            forceRefresh: Boolean(forceRefresh)
        });
        const fresh = Array.isArray(list) ? list : [];
        const seen = new Set(fresh.map((p) => _tmpvTargetKey(p && p.target)));
        const keptExt = [];
        for (let i = 0; i < prevExt.length; i++) {
            const k = _tmpvTargetKey(prevExt[i].target);
            if (k && !seen.has(k)) {
                seen.add(k);
                keptExt.push(prevExt[i]);
            }
        }
        ctx.palettes = keptExt.concat(fresh);
        return ctx.palettes;
    } catch (_) {
        ctx.palettes = prevExt;
        return ctx.palettes;
    }
}

async function _tmpvTryLoadPaletteColors(palSource) {
    if (!palSource || !palSource.target) {
        return null;
    }
    const key = _tmpvTargetKey(palSource.target);
    if (!key) return null;
    if (_tmpvPalColorsCache.has(key)) {
        const cached = _tmpvPalColorsCache.get(key);
        _tmpvPalColorsCache.delete(key);
        _tmpvPalColorsCache.set(key, cached);
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _tmpvSamplePreviewStrip(cached);
        }
        return cached;
    }
    try {
        const palInfo = await api.readPalette({ target: palSource.target });
        if (!palInfo || !Array.isArray(palInfo.colorsRgb8) || palInfo.colorsRgb8.length === 0) {
            return null;
        }
        const colors = _tmpvNormalizeColors256(palInfo.colorsRgb8);
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _tmpvSamplePreviewStrip(colors);
        }
        if (_tmpvPalColorsCache.size >= _TMPV_MAX_PAL_CACHE) {
            const oldest = _tmpvPalColorsCache.keys().next().value;
            if (oldest !== undefined) _tmpvPalColorsCache.delete(oldest);
        }
        _tmpvPalColorsCache.set(key, colors);
        return colors;
    } catch (_) {
        return null;
    }
}

async function _tmpvLoadPaletteColors(palSource) {
    const colors = await _tmpvTryLoadPaletteColors(palSource);
    return colors || _tmpvBuildGrayscalePalette();
}

function _tmpvPickBestByName(pool, wantedLower, preferredTagUpper) {
    if (!wantedLower || !Array.isArray(pool) || pool.length === 0) return null;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < pool.length; i++) {
        const p = pool[i];
        if (!p || !p.target) continue;
        const nameLower = String(p.name || '').trim().toLowerCase();
        if (nameLower !== wantedLower) continue;
        const tagUpper = String(p.gameTag || '').trim().toUpperCase();
        const tagPenalty = (preferredTagUpper && tagUpper === preferredTagUpper) ? 0 : 10;
        const score = _tmpvOriginRank(p.originKind) * 20 + tagPenalty;
        if (score < bestScore) {
            bestScore = score;
            best = p;
        }
    }
    return best;
}

function _tmpvSelectAutoPalette(palettes, info) {
    const list = Array.isArray(palettes) ? palettes : [];
    const nonBuiltin = list.filter((p) => p && p.target && p.originKind !== 'builtin');
    const builtins = list.filter((p) => p && p.target && p.originKind === 'builtin');
    const wantedName = String(info && info.suggestedPaletteName || '').trim().toLowerCase();
    const wantedTag = String(info && info.suggestedGameTag || '').trim().toUpperCase();

    if (wantedName) {
        const ctxMatch = _tmpvPickBestByName(nonBuiltin, wantedName, wantedTag);
        if (ctxMatch) return ctxMatch;
    }

    if (wantedName) {
        if (wantedTag) {
            const exactBuiltin = builtins.find((p) =>
                String(p.name || '').trim().toLowerCase() === wantedName
                && String(p.gameTag || '').trim().toUpperCase() === wantedTag
            );
            if (exactBuiltin) return exactBuiltin;
        }
        const anyBuiltin = builtins.find((p) =>
            String(p.name || '').trim().toLowerCase() === wantedName
        );
        if (anyBuiltin) return anyBuiltin;
    }

    if (nonBuiltin.length > 0) return nonBuiltin[0];

    if (wantedTag) {
        const tagBuiltin = builtins.find((p) =>
            String(p.gameTag || '').trim().toUpperCase() === wantedTag
        );
        if (tagBuiltin) return tagBuiltin;
    }
    if (builtins.length > 0) return builtins[0];
    return null;
}

async function _tmpvResolveInitialPaletteAndColors(ctx, palettes, info, isPip) {
    const list = Array.isArray(palettes) ? palettes : [];
    const tryCandidate = async (candidate, clearRememberedOnFail) => {
        if (!candidate || !candidate.target) return null;
        const colors = await _tmpvTryLoadPaletteColors(candidate);
        if (colors) {
            const key = _tmpvTargetKey(candidate.target);
            if (ctx && key && !(ctx.palettes || []).some((p) => p && _tmpvTargetKey(p.target) === key)) {
                ctx.palettes = [candidate].concat(ctx.palettes || []);
            }
            return { palette: candidate, colors };
        }
        if (clearRememberedOnFail) {
            clearRememberedViewerPalette('tmp');
        }
        return null;
    };

    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
        const pinnedHit = await tryCandidate(tab.pinnedPalette, false);
        if (pinnedHit) return pinnedHit;
    }

    if (!isPip) {
        const explicitPal = consumeExplicitActivePalette('tmp', list);
        if (explicitPal) {
            const explicitHit = await tryCandidate(explicitPal, true);
            if (explicitHit) return explicitHit;
        }
    }

    const remembered = getRememberedViewerPalette('tmp', list);
    if (remembered) {
        const rememberedHit = await tryCandidate(remembered, true);
        if (rememberedHit) return rememberedHit;
    }

    const autoPal = _tmpvSelectAutoPalette(list, info);
    const autoColors = await _tmpvLoadPaletteColors(autoPal);
    return { palette: autoPal, colors: autoColors };
}

function _tmpvToggleFavoritePalette(palSource, pane) {
    if (!palSource || !palSource.target) return false;
    const key = _tmpvTargetKey(palSource.target);
    if (!key) return false;
    if (!Array.isArray(state.favoritePalettes)) {
        state.favoritePalettes = [];
    }
    const existingIdx = state.favoritePalettes.findIndex((f) => f && _tmpvTargetKey(f.target) === key);
    if (existingIdx >= 0) {
        state.favoritePalettes.splice(existingIdx, 1);
        savePersistedState();
        return false;
    }
    const isBuiltin = palSource.originKind === 'builtin' || palSource.target.kind === 'builtinPalette';
    const profile = (!isBuiltin && pane && pane.location) ? resolveProfileForLocation(pane.location) : null;
    const resolvedTag = isBuiltin ? (_tmpvResolveBuiltinTag(palSource) || null) : (palSource.gameTag || null);
    state.favoritePalettes.push({
        id: key,
        alias: String(palSource.name || 'palette.pal'),
        target: _tmpvCloneMediaTarget(palSource.target),
        profileId: isBuiltin ? null : (profile ? profile.id : null),
        gameTag: resolvedTag
    });
    savePersistedState();
    return true;
}

async function _tmpvBrowseExternalPalette(ctx) {
    try {
        const picked = await api.pickPaletteFile();
        if (!picked) return null;
        if (picked.target) {
            const key = _tmpvTargetKey(picked.target);
            ctx.palettes = [picked].concat((ctx.palettes || []).filter((p) => p && _tmpvTargetKey(p.target) !== key));
            return picked;
        }
        const path = typeof picked === 'string' ? picked : (picked.path || '');
        if (!path) return null;
        const target = { kind: 'disk', path };
        const palInfo = await api.readPalette({ target });
        const name = path.split(/[\\/]/).pop() || path;
        const src = {
            id: _tmpvTargetKey(target),
            name,
            originKind: 'external',
            originLabel: t('mv_origin_external'),
            fullPathTooltip: path,
            target,
            previewStrip: _tmpvSamplePreviewStrip(palInfo && palInfo.colorsRgb8),
            gameTag: null
        };
        const key = _tmpvTargetKey(target);
        ctx.palettes = [src].concat((ctx.palettes || []).filter((p) => p && _tmpvTargetKey(p.target) !== key));
        return src;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_palette_load_error'), 'error', 4000);
        return null;
    }
}

function _tmpvClosePalettePopover(revertHover = true, ownerFilter = null) {
    if (ownerFilter && _tmpvPopoverOwnerCtx !== ownerFilter) return false;
    const wasOpen = Boolean(_tmpvPopoverEl && _tmpvPopoverEl.classList.contains('active'));
    const owner = _tmpvPopoverOwnerCtx;
    _tmpvPopoverOwnerCtx = null;
    _tmpvPopoverAnchorEl = null;
    if (_tmpvPopoverEl) {
        _tmpvPopoverEl.classList.remove('active');
    }
    document.querySelectorAll('[data-tmpv-pal-btn].active').forEach((el) => el.classList.remove('active'));
    if (wasOpen && revertHover && owner && !owner.disposed) {
        _tmpvRevertHoverPalette(owner);
    }
    return wasOpen;
}

function _tmpvEnsurePopoverEl(anchorEl) {
    const dialogHost = anchorEl && anchorEl.closest ? anchorEl.closest('dialog[open]') : null;
    const host = dialogHost || document.body;
    if (!_tmpvPopoverEl) {
        _tmpvPopoverEl = document.createElement('div');
        _tmpvPopoverEl.id = 'ameTmpPalettePopover';
        _tmpvPopoverEl.className = 'palette-popover';
        _tmpvPopoverEl.setAttribute('role', 'dialog');
        _tmpvPopoverEl.setAttribute('aria-label', t('mv_popover_aria'));
    }
    if (_tmpvPopoverEl.parentElement !== host) {
        host.appendChild(_tmpvPopoverEl);
    }
    if (!_tmpvPopoverGlobalsBound) {
        _tmpvPopoverGlobalsBound = true;
        document.addEventListener('mousedown', (e) => {
            if (!_tmpvPopoverEl || !_tmpvPopoverEl.classList.contains('active')) return;
            if (_tmpvPopoverEl.contains(e.target)) return;
            if (e.target && e.target.closest && e.target.closest('[data-tmpv-pal-btn]')) return;
            _tmpvClosePalettePopover(true);
        }, true);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && _tmpvPopoverEl && _tmpvPopoverEl.classList.contains('active')) {
                e.preventDefault();
                e.stopPropagation();
                _tmpvClosePalettePopover(true);
            }
        }, true);
        window.addEventListener('ame:popups-hidden', () => {
            _tmpvClosePalettePopover(true);
        });
    }
    return _tmpvPopoverEl;
}

function _tmpvBuildBuiltinGroupedHtml(rows, startIdxRef, { curKey, pinnedKey, favKeys, isPip, rowLookup }) {
    const buckets = new Map();
    for (let i = 0; i < _TMPV_BUILTIN_GROUPS.length; i++) {
        buckets.set(_TMPV_BUILTIN_GROUPS[i].tag, []);
    }
    const other = [];
    for (let i = 0; i < rows.length; i++) {
        const p = rows[i];
        const tag = _tmpvResolveBuiltinTag(p);
        if (buckets.has(tag)) buckets.get(tag).push(p);
        else other.push(p);
    }

    const parts = [];
    const emitRow = (p) => {
        const idx = startIdxRef.value++;
        rowLookup[idx] = p;
        const pKey = _tmpvTargetKey(p.target);
        const isAct = pKey === curKey;
        const isFav = favKeys.has(pKey);
        const isPin = !isPip && pKey === pinnedKey;
        const tag = _tmpvResolveBuiltinTag(p);
        const badgeText = _tmpvFormatOrigBadge(tag);
        const pinBtnHtml = isPip
            ? ''
            : `<button type="button" class="palette-pin-btn${isPin ? ' pinned' : ''}" data-row-act="pin" data-tooltip="${escapeHtml(isPin ? t('mv_popover_unpin_tip') : t('mv_popover_pin_tip'))}">${ICONS.pin}</button>`;
        return `
            <div class="palette-list-row is-builtin${isAct ? ' active' : ''}" data-pal-idx="${idx}" data-tooltip="${escapeHtml(p.fullPathTooltip || p.name)}">
                <div class="palette-strip-bar">${_tmpvBuildStripSpansHtml(p.previewStrip)}</div>
                <div class="palette-row-info">
                    <div class="palette-row-name">${escapeHtml(p.name)}</div>
                    <div class="palette-origin-badge is-builtin"><span class="palette-orig-badge">${escapeHtml(badgeText)}</span></div>
                </div>
                <div class="palette-row-actions">
                    <button type="button" class="history-star-btn${isFav ? ' favorite' : ''}" data-row-act="fav" data-tooltip="${escapeHtml(isFav ? t('mv_popover_unfav_tip') : t('mv_popover_fav_tip'))}">${isFav ? '★' : '☆'}</button>
                    ${pinBtnHtml}
                </div>
            </div>
        `;
    };

    for (let g = 0; g < _TMPV_BUILTIN_GROUPS.length; g++) {
        const grp = _TMPV_BUILTIN_GROUPS[g];
        const items = buckets.get(grp.tag);
        if (!items || items.length === 0) continue;
        parts.push(`
            <div class="palette-group-header">
                <span class="palette-group-title">
                    <span class="palette-group-tag">${escapeHtml(grp.tag)}</span>
                    <span>${escapeHtml(t(grp.labelKey))}</span>
                </span>
                <span class="palette-group-count">${items.length}</span>
            </div>
        `);
        for (let i = 0; i < items.length; i++) {
            parts.push(emitRow(items[i]));
        }
    }
    for (let i = 0; i < other.length; i++) {
        parts.push(emitRow(other[i]));
    }
    return parts.join('');
}

async function _tmpvOpenPalettePopover(anchorEl, ctx) {
    const isSame = _tmpvPopoverAnchorEl === anchorEl && _tmpvPopoverEl && _tmpvPopoverEl.classList.contains('active');
    if (isSame) {
        _tmpvClosePalettePopover(true);
        return;
    }
    hideAllPopups();

    const pop = _tmpvEnsurePopoverEl(anchorEl);
    _tmpvPopoverOwnerCtx = ctx;
    _tmpvPopoverAnchorEl = anchorEl;
    if (anchorEl) anchorEl.classList.add('active');

    let scopeTab = 'all';
    let filterText = '';
    let hoverTimer = null;
    const isPip = Boolean(ctx.isPip);
    const isAutoActive = () => !getRememberedViewerPalette('tmp');

    pop.innerHTML = `
        <div class="palette-popover-header">
            <input type="text" class="palette-popover-filter" placeholder="${escapeHtml(t('mv_popover_filter_placeholder'))}" autocomplete="off" spellcheck="false">
            <button type="button" class="palette-popover-auto-btn${isAutoActive() ? ' active' : ''}" data-pop-act="auto" data-tooltip="${escapeHtml(t('shp_popover_auto_tip'))}">${escapeHtml(t('shp_ed_btn_auto'))}</button>
            <button type="button" class="palette-popover-browse-btn" data-pop-act="browse" data-tooltip="${escapeHtml(t('mv_popover_browse_tip'))}">${ICONS.folder}</button>
            <button type="button" class="media-btn media-btn-icon" data-pop-act="refresh" data-tooltip="${escapeHtml(t('mv_popover_refresh_tip'))}">${ICONS.refresh}</button>
            <button type="button" class="media-btn media-btn-icon" data-pop-act="close" data-tooltip="${escapeHtml(t('mv_popover_close_tip'))}">${ICONS.close}</button>
        </div>
        <div class="palette-popover-tabs">
            <button type="button" class="palette-scope-tab" data-pop-scope="favorites">${escapeHtml(t('mv_popover_tab_favs'))}</button>
            <button type="button" class="palette-scope-tab" data-pop-scope="context">${escapeHtml(t('mv_popover_tab_context'))}</button>
            <button type="button" class="palette-scope-tab" data-pop-scope="profile">${escapeHtml(t('mv_popover_tab_game'))}</button>
            <button type="button" class="palette-scope-tab" data-pop-scope="builtin">${escapeHtml(t('mv_popover_tab_original'))}</button>
            <button type="button" class="palette-scope-tab active" data-pop-scope="all">${escapeHtml(t('mv_popover_tab_all'))}</button>
        </div>
        <div class="palette-popover-list">
            <div class="search-history-empty">${escapeHtml(t('mv_popover_scanning'))}</div>
        </div>
        <div class="palette-popover-footer">
            <span data-pop-count>${escapeHtml(t('mv_popover_count_many', { count: 0 }))}</span>
            <span>${escapeHtml(t('mv_popover_footer_hint'))}</span>
        </div>
    `;

    pop.classList.add('active');
    const pad = 10;
    const popRect = pop.getBoundingClientRect();
    const pipWinEl = anchorEl && anchorEl.closest ? anchorEl.closest('.pip-window') : null;
    const inDialog = Boolean(anchorEl && anchorEl.closest && anchorEl.closest('dialog[open]'));
    const drawerEl = document.getElementById('inspectorDrawer');
    const aRect = anchorEl ? anchorEl.getBoundingClientRect() : null;

    const isPipHost = Boolean(document.body && document.body.classList.contains('ame-pip-host'));
    let left = pad;
    let top = 80;
    if ((inDialog || isPipHost) && aRect) {
        left = Math.min(window.innerWidth - popRect.width - pad, Math.max(pad, aRect.left));
        top = Math.min(window.innerHeight - popRect.height - pad, Math.max(pad, aRect.bottom + 6));
    } else if (pipWinEl) {
        const pRect = pipWinEl.getBoundingClientRect();
        left = pRect.left - popRect.width - 10;
        if (left < pad) left = pRect.right + 10;
        if (left + popRect.width > window.innerWidth - pad) {
            left = Math.max(pad, window.innerWidth - popRect.width - pad);
        }
        top = aRect
            ? Math.min(window.innerHeight - popRect.height - pad, Math.max(46, aRect.top - 10))
            : Math.max(46, pRect.top);
    } else if (drawerEl && !drawerEl.classList.contains('collapsed')) {
        const dRect = drawerEl.getBoundingClientRect();
        left = dRect.left - popRect.width - 10;
        if (left < pad) left = Math.max(pad, window.innerWidth - popRect.width - pad);
        top = aRect ? Math.min(window.innerHeight - popRect.height - pad, Math.max(46, aRect.top - 10)) : 80;
    } else if (aRect) {
        left = Math.min(window.innerWidth - popRect.width - pad, Math.max(pad, aRect.left));
        top = Math.min(window.innerHeight - popRect.height - pad, aRect.bottom + 6);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    const filterInput = pop.querySelector('.palette-popover-filter');
    const listEl = pop.querySelector('.palette-popover-list');
    const countEl = pop.querySelector('[data-pop-count]');
    const autoBtn = pop.querySelector('[data-pop-act="auto"]');

    const commitPalette = async (palSource, togglePin = false, closeAfter = true) => {
        if (hoverTimer) {
            clearTimeout(hoverTimer);
            hoverTimer = null;
        }
        if (!isPip) {
            rememberViewerPalette('tmp', palSource);
            const tab = getActiveTab();
            if (tab && tab.kind === 'explorer') {
                if (togglePin) {
                    const same = tab.pinnedPalette && _tmpvTargetKey(tab.pinnedPalette.target) === _tmpvTargetKey(palSource.target);
                    tab.pinnedPalette = same ? null : palSource;
                } else if (tab.pinnedPalette) {
                    tab.pinnedPalette = palSource;
                }
            }
        }
        if (autoBtn) {
            autoBtn.classList.toggle('active', isAutoActive());
        }
        if (closeAfter) {
            _tmpvClosePalettePopover(false);
        }
        await _tmpvApplyPalette(ctx, palSource, false);
    };

    const renderList = () => {
        const allPals = Array.isArray(ctx.palettes) ? ctx.palettes : [];
        const favKeys = new Set((state.favoritePalettes || []).map((f) => _tmpvTargetKey(f && f.target)));
        const filtered = allPals.filter((p) => {
            if (!p || !p.target) return false;
            if (scopeTab === 'favorites') {
                if (!favKeys.has(_tmpvTargetKey(p.target))) return false;
            } else if (scopeTab === 'context') {
                if (!_TMPV_CONTEXT_ORIGINS.has(p.originKind)) return false;
            } else if (scopeTab === 'profile') {
                if (p.originKind !== 'profile') return false;
            } else if (scopeTab === 'builtin') {
                if (p.originKind !== 'builtin' && !(p.target && p.target.kind === 'builtinPalette')) return false;
            }
            return _tmpvMatchesFilter(p, filterText);
        });

        if (countEl) {
            countEl.textContent = filtered.length === 1
                ? t('mv_popover_count_one')
                : t('mv_popover_count_many', { count: filtered.length });
        }
        if (filtered.length === 0) {
            listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_empty'))}</div>`;
            return;
        }

        const curKey = ctx.activePalette ? _tmpvTargetKey(ctx.activePalette.target) : '';
        const tab = !isPip ? getActiveTab() : null;
        const pinnedKey = (tab && tab.pinnedPalette) ? _tmpvTargetKey(tab.pinnedPalette.target) : '';
        const rowLookup = [];
        const idxRef = { value: 0 };

        const emitNormalRow = (p) => {
            const idx = idxRef.value++;
            rowLookup[idx] = p;
            const pKey = _tmpvTargetKey(p.target);
            const isAct = pKey === curKey;
            const isFav = favKeys.has(pKey);
            const isPin = !isPip && pKey === pinnedKey;
            const pinBtnHtml = isPip
                ? ''
                : `<button type="button" class="palette-pin-btn${isPin ? ' pinned' : ''}" data-row-act="pin" data-tooltip="${escapeHtml(isPin ? t('mv_popover_unpin_tip') : t('mv_popover_pin_tip'))}">${ICONS.pin}</button>`;
            const isBuiltinTarget = p.originKind === 'builtin' || (p.target && p.target.kind === 'builtinPalette');
            const origTag = _tmpvResolveBuiltinTag(p);
            const originHtml = isBuiltinTarget
                ? `<span class="palette-orig-badge">${escapeHtml(_tmpvFormatOrigBadge(origTag))}</span>`
                : escapeHtml(_tmpvFormatOriginLabel(p));
            return `
                <div class="palette-list-row${isBuiltinTarget ? ' is-builtin' : ''}${isAct ? ' active' : ''}" data-pal-idx="${idx}" data-tooltip="${escapeHtml(p.fullPathTooltip || p.name)}">
                    <div class="palette-strip-bar">${_tmpvBuildStripSpansHtml(p.previewStrip)}</div>
                    <div class="palette-row-info">
                        <div class="palette-row-name">${escapeHtml(p.name)}</div>
                        <div class="palette-origin-badge${isBuiltinTarget ? ' is-builtin' : ''}">${originHtml}</div>
                    </div>
                    <div class="palette-row-actions">
                        <button type="button" class="history-star-btn${isFav ? ' favorite' : ''}" data-row-act="fav" data-tooltip="${escapeHtml(isFav ? t('mv_popover_unfav_tip') : t('mv_popover_fav_tip'))}">${isFav ? '★' : '☆'}</button>
                        ${pinBtnHtml}
                    </div>
                </div>
            `;
        };

        if (scopeTab === 'builtin') {
            listEl.innerHTML = _tmpvBuildBuiltinGroupedHtml(filtered, idxRef, {
                curKey, pinnedKey, favKeys, isPip, rowLookup
            });
        } else if (scopeTab === 'all') {
            const regularRows = filtered.filter((p) => p.originKind !== 'builtin');
            const builtinRows = filtered.filter((p) => p.originKind === 'builtin');
            const htmlParts = regularRows.map(emitNormalRow);
            if (builtinRows.length > 0) {
                if (regularRows.length > 0) {
                    htmlParts.push(`<div class="palette-section-divider"><span>${escapeHtml(t('mv_popover_tab_original'))}</span></div>`);
                }
                htmlParts.push(_tmpvBuildBuiltinGroupedHtml(builtinRows, idxRef, {
                    curKey, pinnedKey, favKeys, isPip, rowLookup
                }));
            }
            listEl.innerHTML = htmlParts.join('');
        } else {
            listEl.innerHTML = filtered.map(emitNormalRow).join('');
        }

        listEl.querySelectorAll('.palette-list-row').forEach((rowEl) => {
            const idx = Number(rowEl.getAttribute('data-pal-idx'));
            const pal = rowLookup[idx];
            if (!pal) return;
            rowEl.addEventListener('mouseenter', () => {
                if (hoverTimer) clearTimeout(hoverTimer);
                hoverTimer = setTimeout(() => {
                    hoverTimer = null;
                    if (pop.classList.contains('active') && !ctx.disposed) {
                        _tmpvApplyPalette(ctx, pal, true);
                    }
                }, 45);
            });
            rowEl.addEventListener('click', (ev) => {
                if (ev.target && ev.target.closest && ev.target.closest('[data-row-act]')) return;
                commitPalette(pal, false, true);
            });
            const favBtn = rowEl.querySelector('[data-row-act="fav"]');
            if (favBtn) {
                favBtn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    _tmpvToggleFavoritePalette(pal, ctx.pane);
                    renderList();
                });
            }
            const pinBtn = rowEl.querySelector('[data-row-act="pin"]');
            if (pinBtn && !isPip) {
                pinBtn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    commitPalette(pal, true, false);
                    renderList();
                });
            }
        });
        refreshTooltips(listEl);
    };

    listEl.addEventListener('mouseleave', () => {
        if (hoverTimer) {
            clearTimeout(hoverTimer);
            hoverTimer = null;
        }
        if (pop.classList.contains('active') && !ctx.disposed) {
            _tmpvRevertHoverPalette(ctx);
        }
    });

    pop.querySelectorAll('[data-pop-scope]').forEach((btn) => {
        btn.addEventListener('click', () => {
            scopeTab = btn.getAttribute('data-pop-scope') || 'all';
            pop.querySelectorAll('[data-pop-scope]').forEach((b) => {
                b.classList.toggle('active', b === btn);
            });
            renderList();
        });
    });

    if (filterInput) {
        filterInput.addEventListener('input', () => {
            filterText = filterInput.value;
            renderList();
        });
        filterInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                const firstRow = listEl.querySelector('.palette-list-row');
                if (firstRow) firstRow.click();
            }
        });
        setTimeout(() => filterInput.focus(), 0);
    }

    if (autoBtn) {
        autoBtn.addEventListener('click', async () => {
            if (!isPip) {
                clearRememberedViewerPalette('tmp');
            }
            autoBtn.classList.toggle('active', isAutoActive());
            const tab = !isPip ? getActiveTab() : null;
            if (!(tab && tab.kind === 'explorer' && tab.pinnedPalette) && !ctx.disposed) {
                const autoPal = _tmpvSelectAutoPalette(ctx.palettes, ctx.info);
                if (autoPal) {
                    await _tmpvApplyPalette(ctx, autoPal, false);
                }
            }
            if (!ctx.disposed && pop.classList.contains('active')) {
                renderList();
            }
        });
    }
    const browseBtn = pop.querySelector('[data-pop-act="browse"]');
    if (browseBtn) {
        browseBtn.addEventListener('click', async () => {
            const ext = await _tmpvBrowseExternalPalette(ctx);
            if (ext && !ctx.disposed) {
                await commitPalette(ext, false, true);
            }
        });
    }
    const refreshBtn = pop.querySelector('[data-pop-act="refresh"]');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
            listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_updating'))}</div>`;
            await _tmpvDiscoverPalettes(ctx, true);
            if (!ctx.disposed && pop.classList.contains('active')) {
                renderList();
            }
        });
    }
    const closeBtn = pop.querySelector('[data-pop-act="close"]');
    if (closeBtn) {
        closeBtn.addEventListener('click', () => _tmpvClosePalettePopover(true));
    }

    refreshTooltips(pop);
    if (!Array.isArray(ctx.palettes) || ctx.palettes.length === 0) {
        await _tmpvDiscoverPalettes(ctx, false);
    }
    if (!ctx.disposed && pop.classList.contains('active')) {
        renderList();
    }
}

/* ==========================================================================
   INSTANCE LIFECYCLE & PUBLIC EXPORTS
   ========================================================================== */

function _tmpvSetDirty(ctx, nextDirty) {
    const val = Boolean(nextDirty);
    if (ctx.dirty === val) return;
    ctx.dirty = val;
    if (typeof ctx.onDirtyChange === 'function') {
        try {
            ctx.onDirtyChange(val);
        } catch (_) {}
    }
}

function _tmpvAllSurfaces(ctx) {
    return (ctx && ctx.inlineSurface) ? [ctx.inlineSurface] : [];
}

function _tmpvIsReadOnly(ctx) {
    return Boolean(!ctx || ctx.isClassicReadOnly || ctx.isBag);
}

function _tmpvDisposeSurface(surface) {
    if (!surface) return;
    if (typeof surface.unsubDpr === 'function') {
        try {
            surface.unsubDpr();
        } catch (_) {}
        surface.unsubDpr = null;
    }
    if (surface.resizeObserver) {
        try {
            surface.resizeObserver.disconnect();
        } catch (_) {}
        surface.resizeObserver = null;
    }
    if (typeof surface.cancelDrag === 'function') {
        try {
            surface.cancelDrag();
        } catch (_) {}
        surface.cancelDrag = null;
    }
}

export function cleanupTmpInspector(mountEl = null) {
    const targetEl = mountEl || _tmpvDockedMountEl;
    if (!targetEl) return;
    const ctx = _tmpvInstances.get(targetEl);
    if (ctx) {
        if (_tmpvLastActiveCtx === ctx) _tmpvLastActiveCtx = null;
        _tmpvClosePalettePopover(false, ctx);
        _tmpvCloseFloatPopovers(ctx);
        if (ctx.pipKeyHost && ctx.pipKeyHandler) {
            ctx.pipKeyHost.removeEventListener('keydown', ctx.pipKeyHandler);
            ctx.pipKeyHost = null;
            ctx.pipKeyHandler = null;
        }
        _tmpvDisposeSurface(ctx.inlineSurface);
        ctx.inlineSurface = null;

        if (!ctx.rebindInProgress) {
            ctx.seq = -1;
            ctx.disposed = true;
            if (ctx.sessionId) {
                const sid = ctx.sessionId;
                ctx.sessionId = null;
                if (typeof ctx.onSessionId === 'function') {
                    try {
                        ctx.onSessionId('tmp', null);
                    } catch (_) {}
                }
                if (api && typeof api.closeTmpSession === 'function') {
                    api.closeTmpSession({ sessionId: sid }).catch(() => {});
                }
            }
        }
        _tmpvInstances.delete(targetEl);
    }
    if (targetEl === _tmpvDockedMountEl) {
        _tmpvDockedMountEl = null;
    }
}

export function isActiveTmpViewer(mountEl = null) {
    if (!mountEl) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) return false;
    }
    const el = mountEl || _tmpvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _tmpvInstances.get(el);
    return Boolean(ctx && !ctx.disposed && ctx.loaded);
}

export async function saveActiveTmpViewer(mountEl = null) {
    const el = mountEl || _tmpvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _tmpvInstances.get(el);
    if (!ctx || ctx.disposed || !ctx.loaded) return false;
    return await _tmpvRequestSave(ctx);
}

export function hasUnsavedTmpChanges(mountEl = null) {
    const el = mountEl || _tmpvDockedMountEl;
    if (!el) return false;
    const ctx = _tmpvInstances.get(el);
    return Boolean(ctx && !ctx.disposed && ctx.loaded && ctx.dirty);
}

export function openActiveTmpPalettePopover(mountEl = null) {
    if (!mountEl) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) return false;
    }
    const el = mountEl || _tmpvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _tmpvInstances.get(el);
    if (!ctx || ctx.disposed || !ctx.loaded) return false;
    const surf = ctx.inlineSurface;
    const anchorBtn = surf && surf.dom ? surf.dom.palBtn : null;
    if (!anchorBtn || !document.contains(anchorBtn)) return false;
    _tmpvOpenPalettePopover(anchorBtn, ctx);
    return true;
}

export function cycleActiveTmpPalette(delta = 1, mountEl = null) {
    if (!mountEl) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) return false;
    }
    const el = mountEl || _tmpvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _tmpvInstances.get(el);
    if (!ctx || ctx.disposed || !ctx.loaded) return false;
    _tmpvStepPalette(ctx, Number(delta) || 1);
    return true;
}

/* ==========================================================================
   MULTI-SELECTION MODEL (BASE / EXTRA / BOND)
   ========================================================================== */

function _tmpvPartKey(slot, part) {
    return `${Number(slot)}:${part === 'extra' ? 'extra' : 'base'}`;
}

function _tmpvParsePartKey(key) {
    const idx = String(key || '').indexOf(':');
    if (idx < 0) return null;
    const slot = Number.parseInt(key.slice(0, idx), 10);
    if (!Number.isFinite(slot) || slot < 0) return null;
    const part = key.slice(idx + 1) === 'extra' ? 'extra' : 'base';
    return { slot, part };
}

function _tmpvVisibleRowKeys(ctx) {
    const out = [];
    const tiles = (ctx && ctx.info && Array.isArray(ctx.info.tiles)) ? ctx.info.tiles : [];
    const isClassic = Boolean(ctx && ctx.isClassicReadOnly);
    for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        if (!tile || !tile.present) continue;
        out.push(_tmpvPartKey(tile.slot, 'base'));
        if (!isClassic && tile.hasExtra) {
            out.push(_tmpvPartKey(tile.slot, 'extra'));
        }
    }
    return out;
}

function _tmpvSelectedSlots(ctx) {
    if (!ctx || !(ctx.selectedKeys instanceof Set) || ctx.selectedKeys.size === 0) return [];
    const seen = new Set();
    ctx.selectedKeys.forEach((key) => {
        const parsed = _tmpvParsePartKey(key);
        if (!parsed) return;
        const tile = _tmpvFindTile(ctx, parsed.slot);
        if (tile && tile.present) seen.add(Number(tile.slot));
    });
    return Array.from(seen).sort((a, b) => a - b);
}

function _tmpvPresentSlots(ctx) {
    const tiles = (ctx && ctx.info && Array.isArray(ctx.info.tiles)) ? ctx.info.tiles : [];
    const out = [];
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i] && tiles[i].present) out.push(Number(tiles[i].slot));
    }
    return out;
}

function _tmpvBuildSelectedParts(ctx) {
    if (!ctx || !(ctx.selectedKeys instanceof Set) || ctx.selectedKeys.size === 0) return [];
    const bySlot = new Map();
    ctx.selectedKeys.forEach((key) => {
        const parsed = _tmpvParsePartKey(key);
        if (!parsed) return;
        const tile = _tmpvFindTile(ctx, parsed.slot);
        if (!tile || !tile.present) return;
        let entry = bySlot.get(tile.slot);
        if (!entry) {
            entry = { base: false, extra: false, hasExtra: Boolean(!ctx.isClassicReadOnly && tile.hasExtra) };
            bySlot.set(tile.slot, entry);
        }
        if (parsed.part === 'extra' && entry.hasExtra) entry.extra = true;
        else entry.base = true;
    });
    const slots = Array.from(bySlot.keys()).sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const e = bySlot.get(slot);
        if (ctx.isClassicReadOnly) {
            out.push({ slot, part: 'base' });
        } else if (ctx.bondSelection) {
            out.push({ slot, part: e.hasExtra ? 'both' : 'base' });
        } else if (e.base && e.extra) {
            out.push({ slot, part: 'both' });
        } else if (e.extra) {
            out.push({ slot, part: 'extra' });
        } else {
            out.push({ slot, part: 'base' });
        }
    }
    return out;
}

function _tmpvSetSingleSelection(ctx, slot, part = 'base') {
    ctx.selectedKeys.clear();
    const tile = _tmpvFindTile(ctx, slot);
    if (!tile || !tile.present) {
        ctx.selectedSlot = null;
        ctx.activePart = 'base';
        ctx.anchorKey = null;
        return;
    }
    const usePart = (!ctx.isClassicReadOnly && part === 'extra' && tile.hasExtra) ? 'extra' : 'base';
    const key = _tmpvPartKey(tile.slot, usePart);
    if (ctx.bondSelection && !ctx.isClassicReadOnly) {
        ctx.selectedKeys.add(_tmpvPartKey(tile.slot, 'base'));
        if (tile.hasExtra) ctx.selectedKeys.add(_tmpvPartKey(tile.slot, 'extra'));
    } else {
        ctx.selectedKeys.add(key);
    }
    ctx.selectedSlot = Number(tile.slot);
    ctx.activePart = usePart;
    ctx.anchorKey = key;
}

function _tmpvAddSlotsToSelection(ctx, slots) {
    ctx.selectedKeys.clear();
    let firstSlot = null;
    for (let i = 0; i < slots.length; i++) {
        const tile = _tmpvFindTile(ctx, slots[i]);
        if (!tile || !tile.present) continue;
        if (firstSlot === null) firstSlot = Number(tile.slot);
        ctx.selectedKeys.add(_tmpvPartKey(tile.slot, 'base'));
        if (ctx.bondSelection && !ctx.isClassicReadOnly && tile.hasExtra) {
            ctx.selectedKeys.add(_tmpvPartKey(tile.slot, 'extra'));
        }
    }
    ctx.selectedSlot = firstSlot;
    ctx.activePart = 'base';
    ctx.anchorKey = firstSlot !== null ? _tmpvPartKey(firstSlot, 'base') : null;
}

function _tmpvSyncBondSelection(ctx) {
    if (!ctx || ctx.isClassicReadOnly || !ctx.bondSelection) return;
    const slots = _tmpvSelectedSlots(ctx);
    ctx.selectedKeys.clear();
    for (let i = 0; i < slots.length; i++) {
        const tile = _tmpvFindTile(ctx, slots[i]);
        if (!tile || !tile.present) continue;
        ctx.selectedKeys.add(_tmpvPartKey(tile.slot, 'base'));
        if (tile.hasExtra) ctx.selectedKeys.add(_tmpvPartKey(tile.slot, 'extra'));
    }
}

function _tmpvPruneSelection(ctx) {
    const next = new Set();
    ctx.selectedKeys.forEach((key) => {
        const parsed = _tmpvParsePartKey(key);
        if (!parsed) return;
        const tile = _tmpvFindTile(ctx, parsed.slot);
        if (!tile || !tile.present) return;
        if (parsed.part === 'extra' && (ctx.isClassicReadOnly || !tile.hasExtra)) {
            next.add(_tmpvPartKey(tile.slot, 'base'));
        } else {
            next.add(_tmpvPartKey(tile.slot, parsed.part));
        }
    });
    ctx.selectedKeys = next;
    if (ctx.bondSelection && !ctx.isClassicReadOnly) {
        _tmpvSyncBondSelection(ctx);
    }
    if (ctx.selectedKeys.size === 0) {
        const present = _tmpvPresentSlots(ctx);
        if (present.length > 0) {
            _tmpvSetSingleSelection(ctx, present[0], 'base');
        } else {
            ctx.selectedSlot = null;
            ctx.activePart = 'base';
            ctx.anchorKey = null;
        }
        return;
    }
    const activeTile = _tmpvFindTile(ctx, ctx.selectedSlot);
    if (!activeTile || !activeTile.present || !_tmpvSelectedSlots(ctx).includes(activeTile.slot)) {
        const slots = _tmpvSelectedSlots(ctx);
        ctx.selectedSlot = slots.length > 0 ? slots[0] : null;
        ctx.activePart = 'base';
    } else if (ctx.activePart === 'extra' && !activeTile.hasExtra) {
        ctx.activePart = 'base';
    }
}

function _tmpvIsRowSelected(ctx, slot, part) {
    if (!ctx || !(ctx.selectedKeys instanceof Set)) return false;
    if (ctx.bondSelection && !ctx.isClassicReadOnly) {
        return ctx.selectedKeys.has(_tmpvPartKey(slot, 'base'))
            || ctx.selectedKeys.has(_tmpvPartKey(slot, 'extra'));
    }
    return ctx.selectedKeys.has(_tmpvPartKey(slot, part));
}

function _tmpvApplySelectionClick(ctx, slot, part = 'base', { ctrl = false, shift = false, scrollRow = false } = {}) {
    const tile = _tmpvFindTile(ctx, slot);
    if (!tile || !tile.present) return;
    const prevPrimary = ctx.selectedSlot;
    const usePart = (!ctx.isClassicReadOnly && part === 'extra' && tile.hasExtra) ? 'extra' : 'base';
    const targetKey = _tmpvPartKey(tile.slot, usePart);

    if (shift && ctx.anchorKey) {
        const order = _tmpvVisibleRowKeys(ctx);
        const aIdx = order.indexOf(ctx.anchorKey);
        const bIdx = order.indexOf(targetKey);
        if (aIdx >= 0 && bIdx >= 0) {
            const lo = Math.min(aIdx, bIdx);
            const hi = Math.max(aIdx, bIdx);
            if (!ctrl) ctx.selectedKeys.clear();
            for (let i = lo; i <= hi; i++) {
                const p = _tmpvParsePartKey(order[i]);
                if (!p) continue;
                const tRow = _tmpvFindTile(ctx, p.slot);
                if (!tRow || !tRow.present) continue;
                if (ctx.bondSelection && !ctx.isClassicReadOnly) {
                    ctx.selectedKeys.add(_tmpvPartKey(tRow.slot, 'base'));
                    if (tRow.hasExtra) ctx.selectedKeys.add(_tmpvPartKey(tRow.slot, 'extra'));
                } else {
                    ctx.selectedKeys.add(order[i]);
                }
            }
            ctx.selectedSlot = Number(tile.slot);
            ctx.activePart = usePart;
        } else {
            _tmpvSetSingleSelection(ctx, tile.slot, usePart);
        }
    } else if (ctrl) {
        if (ctx.bondSelection && !ctx.isClassicReadOnly) {
            const bKey = _tmpvPartKey(tile.slot, 'base');
            const eKey = _tmpvPartKey(tile.slot, 'extra');
            const had = ctx.selectedKeys.has(bKey) || ctx.selectedKeys.has(eKey);
            if (had) {
                ctx.selectedKeys.delete(bKey);
                ctx.selectedKeys.delete(eKey);
                if (ctx.selectedSlot === tile.slot) {
                    const rem = _tmpvSelectedSlots(ctx);
                    ctx.selectedSlot = rem.length > 0 ? rem[0] : null;
                    ctx.activePart = 'base';
                }
            } else {
                ctx.selectedKeys.add(bKey);
                if (tile.hasExtra) ctx.selectedKeys.add(eKey);
                ctx.selectedSlot = Number(tile.slot);
                ctx.activePart = usePart;
                ctx.anchorKey = targetKey;
            }
        } else {
            if (ctx.selectedKeys.has(targetKey)) {
                ctx.selectedKeys.delete(targetKey);
                if (ctx.selectedSlot === tile.slot && ctx.activePart === usePart) {
                    const first = ctx.selectedKeys.values().next().value;
                    const parsed = first ? _tmpvParsePartKey(first) : null;
                    ctx.selectedSlot = parsed ? parsed.slot : null;
                    ctx.activePart = parsed ? parsed.part : 'base';
                }
            } else {
                ctx.selectedKeys.add(targetKey);
                ctx.selectedSlot = Number(tile.slot);
                ctx.activePart = usePart;
                ctx.anchorKey = targetKey;
            }
        }
    } else {
        _tmpvSetSingleSelection(ctx, tile.slot, usePart);
    }

    _tmpvRefreshAllChrome(ctx);
    _tmpvRenderComposite(ctx, { refreshPick: Boolean(ctx.isolateSelected && prevPrimary !== ctx.selectedSlot) });

    if (scrollRow && ctx.inlineSurface && ctx.inlineSurface.dom && ctx.inlineSurface.dom.tileList) {
        const rowEl = ctx.inlineSurface.dom.tileList.querySelector(
            `[data-tmpv-slot="${tile.slot}"][data-tmpv-part="${usePart}"]`
        );
        if (rowEl && typeof rowEl.scrollIntoView === 'function') {
            rowEl.scrollIntoView({ block: 'nearest' });
        }
    }
}

/* ==========================================================================
   COMPOSITE RENDERING, THUMBNAILS, PICK BUFFER & PALETTE APPLICATION
   ========================================================================== */

function _tmpvBuildRenderOptions(ctx, { includeSelection = true } = {}) {
    const iso = (ctx.isolateSelected && ctx.selectedSlot !== null && ctx.selectedSlot >= 0)
        ? ctx.selectedSlot
        : null;
    const gridStyle = _TMPV_GRID_STYLES.includes(ctx.gridStyle) ? ctx.gridStyle : 'none';
    return {
        showExtra: Boolean(ctx.showExtra),
        showGrid: gridStyle !== 'none',
        gridStyle,
        showEmptySlots: false,
        showDamaged: false,
        isolateTile: iso,
        selectedParts: includeSelection ? _tmpvBuildSelectedParts(ctx) : [],
        flatCells: Boolean(!ctx.isClassicReadOnly && ctx.flatCells)
    };
}

function _tmpvEffectivePalette(ctx) {
    return ctx.hoverPalette || ctx.activePalette || null;
}

function _tmpvEffectiveShowExtra(ctx) {
    if (!ctx) return false;
    const mode = ctx.viewMode;
    if (mode === 'height' || mode === 'land_type' || mode === 'radar') return false;
    return Boolean(ctx.showExtra);
}

function _tmpvIsModeAllowedForDoc(ctx, modeId) {
    if (!ctx || !ctx.isClassicReadOnly) return true;
    if (modeId === 'normal' || modeId === 'radar') return true;
    const variant = String(ctx.info && ctx.info.variant || '').toLowerCase();
    return modeId === 'land_type' && variant === 'classic_ra';
}

function _tmpvPickCacheKey(ctx) {
    const iso = (ctx.isolateSelected && ctx.selectedSlot !== null && ctx.selectedSlot >= 0)
        ? ctx.selectedSlot
        : -1;
    const effExtra = _tmpvEffectiveShowExtra(ctx) ? 1 : 0;
    const flat = (!ctx.isClassicReadOnly && ctx.flatCells) ? 1 : 0;
    return `${ctx.sessionId}|${ctx.mutationRev}|${effExtra}|${iso}|${flat}`;
}

async function _tmpvEnsurePickBuffer(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return null;
    const key = _tmpvPickCacheKey(ctx);
    if (ctx.pickCacheKey === key && ctx.pickBuffer) {
        return ctx.pickBuffer;
    }
    const reqId = ++ctx.pickSeq;
    const iso = (ctx.isolateSelected && ctx.selectedSlot !== null && ctx.selectedSlot >= 0)
        ? ctx.selectedSlot
        : null;
    const effExtra = _tmpvEffectiveShowExtra(ctx);
    const flatCells = Boolean(!ctx.isClassicReadOnly && ctx.flatCells);
    try {
        const buf = await api.getTmpPickBuffer({
            sessionId: ctx.sessionId,
            showExtra: effExtra,
            isolateTile: iso,
            flatCells
        });
        if (ctx.disposed || reqId !== ctx.pickSeq) return null;
        const unpacked = _tmpvUnpackPickBuffer(buf);
        ctx.pickCacheKey = key;
        ctx.pickBuffer = unpacked;
        if (ctx.zPreview && ctx.zPreview.active) {
            _tmpvRenderAllZPreviewOverlays(ctx);
        }
        return unpacked;
    } catch (_) {
        return null;
    }
}

async function _tmpvRefreshTileThumbs(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    const reqId = ++ctx.thumbSeq;
    const pal = ctx.activePalette || null;
    const paletteTarget = pal && pal.target ? pal.target : null;
    try {
        const buf = await api.renderTmpTileThumbs({
            sessionId: ctx.sessionId,
            paletteTarget,
            slots: null
        });
        if (ctx.disposed || reqId !== ctx.thumbSeq) return;
        ctx.thumbMap = _tmpvUnpackTileThumbs(buf);
        _tmpvPaintAllThumbCanvases(ctx);
    } catch (_) {
        // Leave existing cached thumbnails untouched on transient failure.
    }
}

function _tmpvPaintThumbCanvas(canvas, rec) {
    if (!canvas) return;
    if (!rec || rec.w <= 0 || rec.h <= 0) {
        canvas.hidden = true;
        return;
    }
    canvas.hidden = false;
    const dpr = getDevicePixelRatio();
    const boxEl = canvas.parentElement;
    const boxCssW = (boxEl && boxEl.clientWidth > 0) ? boxEl.clientWidth : _TMPV_THUMB_MAX_W;
    const boxCssH = (boxEl && boxEl.clientHeight > 0) ? boxEl.clientHeight : _TMPV_THUMB_MAX_H;
    const boxPhysW = Math.max(1, Math.round(boxCssW * dpr));
    const boxPhysH = Math.max(1, Math.round(boxCssH * dpr));

    if (canvas.width !== boxPhysW || canvas.height !== boxPhysH) {
        canvas.width = boxPhysW;
        canvas.height = boxPhysH;
    }
    canvas.style.width = `${boxPhysW / dpr}px`;
    canvas.style.height = `${boxPhysH / dpr}px`;

    const g = canvas.getContext('2d');
    if (g) {
        g.clearRect(0, 0, boxPhysW, boxPhysH);
        const img = new ImageData(new Uint8ClampedArray(rec.rgba), rec.w, rec.h);
        if (rec.w <= boxPhysW && rec.h <= boxPhysH) {
            const dx = Math.floor((boxPhysW - rec.w) / 2);
            const dy = Math.floor((boxPhysH - rec.h) / 2);
            g.putImageData(img, dx, dy);
        } else {
            const scale = Math.min(1, boxPhysW / rec.w, boxPhysH / rec.h);
            const drawW = Math.max(1, Math.round(rec.w * scale));
            const drawH = Math.max(1, Math.round(rec.h * scale));
            const dx = Math.floor((boxPhysW - drawW) / 2);
            const dy = Math.floor((boxPhysH - drawH) / 2);
            const off = document.createElement('canvas');
            off.width = rec.w;
            off.height = rec.h;
            const og = off.getContext('2d');
            if (og) {
                og.putImageData(img, 0, 0);
                g.imageSmoothingEnabled = false;
                g.drawImage(off, 0, 0, rec.w, rec.h, dx, dy, drawW, drawH);
            }
        }
    }
    snapElementToPixel(canvas);
}

function _tmpvSnapSurfaceThumbs(surface) {
    const listEl = surface && surface.dom && surface.dom.tileList;
    if (!listEl) return;
    const canvases = listEl.querySelectorAll('canvas[data-thumb-key]');
    for (let i = 0; i < canvases.length; i++) {
        if (!canvases[i].hidden) snapElementToPixel(canvases[i]);
    }
}

function _tmpvPaintAllThumbCanvases(ctx) {
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let s = 0; s < surfaces.length; s++) {
        const listEl = surfaces[s].dom && surfaces[s].dom.tileList;
        if (!listEl) continue;
        const canvases = listEl.querySelectorAll('canvas[data-thumb-key]');
        for (let i = 0; i < canvases.length; i++) {
            const c = canvases[i];
            const key = c.getAttribute('data-thumb-key');
            const rec = key && ctx.thumbMap ? ctx.thumbMap.get(key) : null;
            _tmpvPaintThumbCanvas(c, rec);
        }
        const surfRef = surfaces[s];
        requestAnimationFrame(() => {
            if (!ctx.disposed) _tmpvSnapSurfaceThumbs(surfRef);
        });
    }
}

function _tmpvComputeDisplaySize(surface, srcW, srcH, zoom) {
    if (srcW <= 0 || srcH <= 0) return { dw: 0, dh: 0, physW: 0, physH: 0, scale: 1 };
    const dpr = getDevicePixelRatio();
    if (zoom === 'fit') {
        const stage = surface && surface.dom && surface.dom.stage;
        const availPhysW = stage ? Math.max(48, Math.floor((stage.clientWidth - 24) * dpr)) : Math.round(280 * dpr);
        const availPhysH = stage ? Math.max(48, Math.floor((stage.clientHeight - 24) * dpr)) : Math.round(240 * dpr);
        const ratio = Math.min(availPhysW / srcW, availPhysH / srcH);
        const scale = Math.max(0.1, Math.min(_TMPV_ZOOM_MAX_PCT / 100, ratio));
        const physW = Math.max(1, Math.round(srcW * scale));
        const physH = Math.max(1, Math.round(srcH * scale));
        return {
            dw: physW / dpr,
            dh: physH / dpr,
            physW,
            physH,
            scale
        };
    }
    const factor = Number(zoom) || 1;
    const physW = Math.max(1, Math.round(srcW * factor));
    const physH = Math.max(1, Math.round(srcH * factor));
    return {
        dw: physW / dpr,
        dh: physH / dpr,
        physW,
        physH,
        scale: factor
    };
}

function _tmpvSyncPixelGridOverlay(surface, ctx) {
    if (!surface || !surface.dom) return;
    const pgridEl = surface.dom.pgridCanvas;
    const stage = surface.dom.stage;
    const canvas = surface.dom.canvas;
    if (!pgridEl || !stage || !canvas) return;
    const scale = Number(surface.lastScale) || 0;
    const vw = stage.clientWidth;
    const vh = stage.clientHeight;
    const showPGrid = Boolean(ctx && ctx.pixelGrid && scale >= 2 && !canvas.hidden && vw > 0 && vh > 0);
    pgridEl.hidden = !showPGrid;
    if (!showPGrid) return;

    const dpr = getDevicePixelRatio();
    const physVw = Math.max(1, Math.round(vw * dpr));
    const physVh = Math.max(1, Math.round(vh * dpr));
    if (pgridEl.width !== physVw || pgridEl.height !== physVh) {
        pgridEl.width = physVw;
        pgridEl.height = physVh;
    }
    pgridEl.style.left = `${stage.offsetLeft}px`;
    pgridEl.style.top = `${stage.offsetTop}px`;
    pgridEl.style.width = `${physVw / dpr}px`;
    pgridEl.style.height = `${physVh / dpr}px`;
    snapElementToPixel(pgridEl);

    const g = pgridEl.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, physVw, physVh);

    const pgRect = pgridEl.getBoundingClientRect();
    const cvRect = canvas.getBoundingClientRect();
    const baseX = (cvRect.left - pgRect.left) * dpr;
    const baseY = (cvRect.top - pgRect.top) * dpr;
    const startGx = Math.floor(-baseX / scale);
    const endGx = Math.ceil((physVw - baseX) / scale);
    const startGy = Math.floor(-baseY / scale);
    const endGy = Math.ceil((physVh - baseY) / scale);

    g.fillStyle = 'rgba(255, 255, 255, 0.18)';
    for (let gx = startGx; gx <= endGx; gx++) {
        const x = Math.round(baseX + gx * scale);
        if (x >= 0 && x < physVw) g.fillRect(x, 0, 1, physVh);
    }
    for (let gy = startGy; gy <= endGy; gy++) {
        const y = Math.round(baseY + gy * scale);
        if (y >= 0 && y < physVh) g.fillRect(0, y, physVw, 1);
    }
}

function _tmpvSyncIsoGridOverlay(surface, ctx) {
    if (!surface || !surface.dom) return;
    const igridEl = surface.dom.igridCanvas;
    const stage = surface.dom.stage;
    const canvas = surface.dom.canvas;
    if (!igridEl || !stage || !canvas || !ctx || !ctx.info) return;
    const gStyle = ctx.gridStyle || 'none';
    const scale = Number(surface.lastScale) || 0;
    const vw = stage.clientWidth;
    const vh = stage.clientHeight;
    const show = Boolean(gStyle !== 'none' && scale > 0 && !canvas.hidden && vw > 0 && vh > 0);
    igridEl.hidden = !show;
    if (!show) return;

    const dpr = getDevicePixelRatio();
    const physVw = Math.max(1, Math.round(vw * dpr));
    const physVh = Math.max(1, Math.round(vh * dpr));
    if (igridEl.width !== physVw || igridEl.height !== physVh) {
        igridEl.width = physVw;
        igridEl.height = physVh;
    }
    igridEl.style.left = `${stage.offsetLeft}px`;
    igridEl.style.top = `${stage.offsetTop}px`;
    igridEl.style.width = `${physVw / dpr}px`;
    igridEl.style.height = `${physVh / dpr}px`;
    snapElementToPixel(igridEl);

    const g = igridEl.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, physVw, physVh);

    const igRect = igridEl.getBoundingClientRect();
    const cvRect = canvas.getBoundingClientRect();
    const baseOffX = (cvRect.left - igRect.left) * dpr;
    const baseOffY = (cvRect.top - igRect.top) * dpr;

    const info = ctx.info;
    const bw = Math.max(4, Number(info.blockWidth) || 60);
    const bh = Math.max(2, Number(info.blockHeight) || 30);
    const isClassic = Boolean(ctx.isClassicReadOnly);
    const { originX, originY } = _tmpvComputeProjectedOrigin(ctx);
    const halfBh = Math.floor(bh / 2);

    const tiles = Array.isArray(info.tiles) ? info.tiles : [];
    const firstTile = tiles.find((tile) => tile && tile.present) || null;
    let refX = -originX;
    let refY = -originY;
    if (firstTile) {
        const elev = (isClassic || ctx.flatCells) ? 0 : (Number(firstTile.height) || 0) * halfBh;
        refX = (Number(firstTile.x) || 0) - originX;
        refY = (Number(firstTile.y) || 0) - elev - originY;
    }

    const tileKey = `${bw}x${bh}:${gStyle}:${isClassic ? 'c' : 'i'}`;
    let tileCv = _TMPV_ISOGRID_TILE_CACHE.get(tileKey);
    if (!tileCv) {
        tileCv = document.createElement('canvas');
        tileCv.width = bw;
        tileCv.height = bh;
        const tg = tileCv.getContext('2d');
        if (tg) {
            const img = tg.createImageData(bw, bh);
            const data = img.data;
            const c = gStyle === 'dark' ? 0 : 255;
            const alpha = 102;
            const plot = (x, y) => {
                if (x < 0 || y < 0 || x >= bw || y >= bh) return;
                const off = (y * bw + x) * 4;
                data[off] = c;
                data[off + 1] = c;
                data[off + 2] = c;
                data[off + 3] = alpha;
            };
            if (isClassic) {
                for (let x = 0; x < bw; x++) plot(x, 0);
                for (let y = 0; y < bh; y++) plot(0, y);
            } else {
                const halfW = Math.floor(bw / 2);
                const halfH = Math.floor(bh / 2);
                const stampDiamond = (bx, by) => {
                    for (let y = 0; y < bh; y++) {
                        const ry = y < halfH ? y : (bh - 2 - y);
                        if (ry < 0) continue;
                        const xOfs = halfW - (ry + 1) * 2;
                        const cxLine = (ry + 1) * 4;
                        if (cxLine <= 0) continue;
                        const py = by + y;
                        const lx = bx + xOfs;
                        const rx = bx + xOfs + cxLine - 2;
                        plot(lx, py);
                        plot(lx + 1, py);
                        plot(rx, py);
                        plot(rx + 1, py);
                    }
                };
                stampDiamond(0, 0);
                stampDiamond(-halfW, -halfH);
                stampDiamond(halfW, -halfH);
                stampDiamond(-halfW, halfH);
                stampDiamond(halfW, halfH);
            }
            tg.putImageData(img, 0, 0);
        }
        _TMPV_ISOGRID_TILE_CACHE.set(tileKey, tileCv);
    }

    const startCol = Math.floor((-baseOffX / scale - refX) / bw) - 1;
    const endCol = Math.ceil(((physVw - baseOffX) / scale - refX) / bw) + 1;
    const startRow = Math.floor((-baseOffY / scale - refY) / bh) - 1;
    const endRow = Math.ceil(((physVh - baseOffY) / scale - refY) / bh) + 1;
    g.imageSmoothingEnabled = false;
    for (let row = startRow; row <= endRow; row++) {
        const sy = Math.round(baseOffY + (refY + row * bh) * scale);
        const syNext = Math.round(baseOffY + (refY + (row + 1) * bh) * scale);
        const dh = syNext - sy;
        if (sy + dh <= 0 || sy >= physVh || dh <= 0) continue;
        for (let col = startCol; col <= endCol; col++) {
            const sx = Math.round(baseOffX + (refX + col * bw) * scale);
            const sxNext = Math.round(baseOffX + (refX + (col + 1) * bw) * scale);
            const dw = sxNext - sx;
            if (sx + dw <= 0 || sx >= physVw || dw <= 0) continue;
            g.drawImage(tileCv, 0, 0, bw, bh, sx, sy, dw, dh);
        }
    }

    // Only clear the tileset rectangle when the Rust composite already baked the isometric grid into the image.
    const compositeHasBakedGrid = ctx.viewMode !== 'depth_audit'
        && !(ctx.viewMode === 'real_zdata' && ctx.zTest && ctx.zTest.bg === 'zbuffer');
    if (compositeHasBakedGrid) {
        g.clearRect(Math.round(baseOffX), Math.round(baseOffY), Math.round(cvRect.width * dpr), Math.round(cvRect.height * dpr));
    }
}

function _tmpvBlitCompositeToSurface(surface, ctx, opts = null) {
    if (!surface || !surface.dom || !surface.dom.canvas) return;
    const canvas = surface.dom.canvas;
    const canvasStack = surface.dom.canvasStack;
    const stage = surface.dom.stage;
    const emptyEl = surface.dom.emptyEl;
    const srcW = ctx.compositeWidth || 0;
    const srcH = ctx.compositeHeight || 0;

    if (srcW <= 0 || srcH <= 0 || !ctx.compositeCanvas) {
        canvas.hidden = true;
        surface.lastScale = 0;
        if (emptyEl) emptyEl.hidden = false;
        _tmpvSyncPixelGridOverlay(surface, ctx);
        return;
    }

    const keepCenter = Boolean(opts && opts.keepCenter && stage);
    let centerRatioX = 0.5;
    let centerRatioY = 0.5;
    if (keepCenter) {
        const prevMaxX = stage.scrollWidth - stage.clientWidth;
        const prevMaxY = stage.scrollHeight - stage.clientHeight;
        if (prevMaxX > 0) {
            centerRatioX = (stage.scrollLeft + stage.clientWidth * 0.5) / stage.scrollWidth;
        }
        if (prevMaxY > 0) {
            centerRatioY = (stage.scrollTop + stage.clientHeight * 0.5) / stage.scrollHeight;
        }
    }

    canvas.hidden = false;
    if (emptyEl) emptyEl.hidden = true;

    if (canvas.width !== srcW || canvas.height !== srcH) {
        canvas.width = srcW;
        canvas.height = srcH;
    }
    const g = canvas.getContext('2d');
    if (g) {
        g.clearRect(0, 0, srcW, srcH);
        g.drawImage(ctx.compositeCanvas, 0, 0);
    }

    const { dw, dh, scale } = _tmpvComputeDisplaySize(surface, srcW, srcH, ctx.zoom);
    surface.lastScale = scale;
    if (surface.zoomCtrl) {
        surface.zoomCtrl.setZoom(Math.round(scale * 100), ctx.zoom === 'fit');
    }
    canvas.style.width = `${dw}px`;
    canvas.style.height = `${dh}px`;
    if (canvasStack) {
        canvasStack.style.width = `${dw}px`;
        canvasStack.style.height = `${dh}px`;
    }

    if (stage) {
        const zoomedOverflow = ctx.zoom !== 'fit' && (dw > stage.clientWidth - 16 || dh > stage.clientHeight - 16);
        stage.classList.toggle('is-zoomed', zoomedOverflow);
        if (keepCenter) {
            const nextMaxX = Math.max(0, stage.scrollWidth - stage.clientWidth);
            const nextMaxY = Math.max(0, stage.scrollHeight - stage.clientHeight);
            stage.scrollLeft = nextMaxX > 0
                ? Math.max(0, Math.min(nextMaxX, Math.round(centerRatioX * stage.scrollWidth - stage.clientWidth * 0.5)))
                : 0;
            stage.scrollTop = nextMaxY > 0
                ? Math.max(0, Math.min(nextMaxY, Math.round(centerRatioY * stage.scrollHeight - stage.clientHeight * 0.5)))
                : 0;
        }
    }

    snapElementToPixel(canvasStack || canvas);
    _tmpvSyncPixelGridOverlay(surface, ctx);
    _tmpvSyncIsoGridOverlay(surface, ctx);
    _tmpvRenderZPreviewOverlay(surface, ctx);
    _tmpvRenderZTestOverlay(surface, ctx);
    requestAnimationFrame(() => {
        if (ctx.disposed || !surface.dom || !surface.dom.canvas || surface.dom.canvas.hidden) return;
        snapElementToPixel(surface.dom.canvasStack || surface.dom.canvas);
        if (ctx.pixelGrid) _tmpvSyncPixelGridOverlay(surface, ctx);
        if (ctx.gridStyle && ctx.gridStyle !== 'none') _tmpvSyncIsoGridOverlay(surface, ctx);
    });
}

function _tmpvGetZTestSprite(kind, bw = 60, bh = 30) {
    if (kind === 'overlay') {
        const ow = Math.max(16, Math.min(128, Math.round(Number(bw) || 60)));
        const oh = Math.max(8, Math.min(64, Math.round(Number(bh) || 30)));
        const cacheKey = `overlay:${ow}x${oh}`;
        const cachedOv = _TMPV_ZTEST_SPRITE_CACHE.get(cacheKey);
        if (cachedOv) return cachedOv;
        const pixels = new Uint8ClampedArray(ow * oh * 4);
        const put = (x, y, r, g, b) => {
            if (x < 0 || x >= ow || y < 0 || y >= oh) return;
            const off = (y * ow + x) * 4;
            pixels[off] = r;
            pixels[off + 1] = g;
            pixels[off + 2] = b;
            pixels[off + 3] = 255;
        };
        const cx = (ow - 1) * 0.5;
        const cy = (oh - 1) * 0.5;
        const rx = Math.max(4, ow * 0.5 - 1);
        const ry = Math.max(2, oh * 0.5 - 0.5);
        for (let y = 0; y < oh; y++) {
            const ny = Math.abs(y - cy) / ry;
            for (let x = 0; x < ow; x++) {
                const nx = Math.abs(x - cx) / rx;
                const d = nx + ny;
                if (d > 0.96) continue;
                if (d > 0.84) {
                    put(x, y, 16, 46, 26);
                } else {
                    const checker = ((x + y) & 1) === 0;
                    put(x, y, checker ? 22 : 18, checker ? 74 : 62, checker ? 38 : 32);
                }
            }
        }
        const crystals = [
            { ux: 0.0, uy: -0.05, s: 1.0 },
            { ux: -0.34, uy: 0.06, s: 0.78 },
            { ux: 0.34, uy: 0.02, s: 0.82 },
            { ux: -0.14, uy: -0.34, s: 0.68 },
            { ux: 0.18, uy: -0.30, s: 0.66 },
            { ux: -0.16, uy: 0.32, s: 0.72 },
            { ux: 0.20, uy: 0.30, s: 0.70 }
        ];
        const baseH = Math.max(4, Math.round(oh * 0.28));
        const baseW = Math.max(2, Math.round(ow * 0.065));
        for (let i = 0; i < crystals.length; i++) {
            const c = crystals[i];
            const bx = Math.round(cx + c.ux * rx);
            const by = Math.round(cy + c.uy * ry);
            const ch = Math.max(3, Math.round(baseH * c.s));
            const cwHalf = Math.max(1, Math.round(baseW * c.s));
            for (let sx = -cwHalf; sx <= cwHalf + 1; sx++) {
                put(bx + sx, by + 1, 10, 32, 18);
            }
            for (let dy = 0; dy < ch; dy++) {
                const py = by - dy;
                const frac = dy / Math.max(1, ch - 1);
                const halfSpan = Math.max(0, Math.round(cwHalf * (1 - frac * 0.82)));
                for (let sx = -halfSpan; sx <= halfSpan; sx++) {
                    const px = bx + sx;
                    const nx = Math.abs(px - cx) / rx;
                    const ny = Math.abs(py - cy) / ry;
                    if (nx + ny > 0.96) continue;
                    if (sx === 0 && frac >= 0.25 && frac <= 0.88) {
                        put(px, py, 206, 255, 186);
                    } else if (sx <= 0) {
                        put(px, py, 74, 242, 104);
                    } else {
                        put(px, py, 28, 178, 72);
                    }
                }
            }
        }
        if (_TMPV_ZTEST_SPRITE_CACHE.size > 24) {
            for (const k of _TMPV_ZTEST_SPRITE_CACHE.keys()) {
                if (k.startsWith('overlay:')) _TMPV_ZTEST_SPRITE_CACHE.delete(k);
            }
        }
        const sprite = { w: ow, h: oh, footX: Math.floor(ow / 2), footY: Math.floor(oh / 2), pixels };
        _TMPV_ZTEST_SPRITE_CACHE.set(cacheKey, sprite);
        return sprite;
    }
    const key = kind === 'vehicle' || kind === 'pillar' ? kind : 'infantry';
    const cached = _TMPV_ZTEST_SPRITE_CACHE.get(key);
    if (cached) return cached;
    let w = 12;
    let h = 22;
    if (key === 'vehicle') {
        w = 30;
        h = 22;
    } else if (key === 'pillar') {
        w = 14;
        h = 54;
    }
    const pixels = new Uint8ClampedArray(w * h * 4);
    const put = (x, y, r, g, b) => {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const off = (y * w + x) * 4;
        pixels[off] = r;
        pixels[off + 1] = g;
        pixels[off + 2] = b;
        pixels[off + 3] = 255;
    };
    const fillRect = (x0, y0, rw, rh, fill, border) => {
        for (let y = y0; y < y0 + rh; y++) {
            for (let x = x0; x < x0 + rw; x++) {
                const isEdge = x === x0 || x === x0 + rw - 1 || y === y0 || y === y0 + rh - 1;
                const col = isEdge && border ? border : fill;
                put(x, y, col[0], col[1], col[2]);
            }
        }
    };
    const outline = [10, 18, 28];
    if (key === 'infantry') {
        fillRect(4, 1, 4, 4, [250, 214, 165], outline);
        fillRect(3, 5, 6, 8, [0, 235, 160], outline);
        fillRect(1, 6, 2, 6, [0, 190, 132], outline);
        fillRect(9, 6, 2, 6, [0, 190, 132], outline);
        fillRect(3, 13, 3, 8, [56, 189, 248], outline);
        fillRect(6, 13, 3, 8, [56, 189, 248], outline);
        fillRect(2, 20, 4, 2, [245, 158, 11], outline);
        fillRect(6, 20, 4, 2, [245, 158, 11], outline);
    } else if (key === 'vehicle') {
        fillRect(2, 13, 26, 8, [38, 52, 70], outline);
        for (let wx = 4; wx < 25; wx += 4) {
            fillRect(wx, 15, 3, 4, [148, 163, 184], outline);
        }
        fillRect(1, 8, 28, 7, [0, 224, 152], outline);
        fillRect(7, 3, 14, 6, [56, 189, 248], outline);
        fillRect(20, 4, 9, 3, [226, 232, 240], outline);
    } else {
        fillRect(2, 1, 10, 52, [0, 224, 152], outline);
        for (let y = 6; y < 50; y += 6) {
            fillRect(3, y, 8, 2, (y % 12 === 0) ? [56, 189, 248] : [16, 120, 96], null);
        }
        fillRect(1, 1, 12, 3, [245, 158, 11], outline);
        fillRect(1, 50, 12, 3, [245, 158, 11], outline);
    }
    const sprite = { w, h, footX: Math.floor(w / 2), footY: h - 1, pixels };
    _TMPV_ZTEST_SPRITE_CACHE.set(key, sprite);
    return sprite;
}

function _tmpvDecodeRealDepthBuffer(ctx, width, height, rgba) {
    const count = width * height;
    const depth = new Uint16Array(count);
    const elev = new Uint8Array(count);
    const kind = new Uint8Array(count);
    let minZ = 0xFFFF;
    for (let i = 0; i < count; i++) {
        const off = i * 4;
        const a = rgba[off + 3];
        if (a === 255) {
            const d = (rgba[off] << 8) | rgba[off + 1];
            depth[i] = d;
            elev[i] = rgba[off + 2];
            kind[i] = 1;
            if (d < minZ) minZ = d;
        } else if (a === 1) {
            depth[i] = 0xFFFF;
            kind[i] = 2;
        } else {
            depth[i] = 0xFFFF;
            kind[i] = 0;
        }
    }

    let maxZ = minZ;
    let clampedMaxZ = minZ;
    let hasInRange = false;
    if (minZ < 0xFFFF) {
        const outlierLimit = minZ + 180;
        for (let i = 0; i < count; i++) {
            if (kind[i] !== 1) continue;
            const d = depth[i];
            if (d > maxZ) maxZ = d;
            if (d <= outlierLimit) {
                if (!hasInRange || d > clampedMaxZ) clampedMaxZ = d;
                hasInRange = true;
            }
        }
    }
    const visMax = hasInRange ? clampedMaxZ : maxZ;
    const span = Math.max(1, visMax - minZ);
    const visRgba = new Uint8ClampedArray(count * 4);
    for (let i = 0; i < count; i++) {
        const off = i * 4;
        const k = kind[i];
        if (k === 1) {
            const norm = Math.max(0, Math.min(1, 1 - (depth[i] - minZ) / span));
            const v = Math.round(22 + norm * 228);
            visRgba[off] = Math.max(0, v - 8);
            visRgba[off + 1] = v;
            visRgba[off + 2] = Math.min(255, v + 10);
            visRgba[off + 3] = 255;
        } else if (k === 2) {
            const x = i % width;
            const y = Math.floor(i / width);
            const checker = ((x >> 1) + (y >> 1)) & 1;
            visRgba[off] = checker ? 185 : 95;
            visRgba[off + 1] = 24;
            visRgba[off + 2] = checker ? 135 : 70;
            visRgba[off + 3] = 255;
        }
    }

    if (!ctx.realZVisCanvas) {
        ctx.realZVisCanvas = document.createElement('canvas');
    }
    ctx.realZVisCanvas.width = width;
    ctx.realZVisCanvas.height = height;
    const vg = ctx.realZVisCanvas.getContext('2d');
    if (vg) {
        vg.putImageData(new ImageData(visRgba, width, height), 0, 0);
    }
    ctx.realZDepth = depth;
    ctx.realZHeight = elev;
    ctx.realZState = kind;
    ctx.realZWidth = width;
    ctx.realZHeightPx = height;
}

function _tmpvSyncRealZCompositeSource(ctx) {
    if (!ctx || ctx.viewMode !== 'real_zdata') return;
    const src = (ctx.zTest && ctx.zTest.bg === 'zbuffer')
        ? ctx.realZVisCanvas
        : ctx.realZNormalCanvas;
    if (!src || src.width <= 0 || src.height <= 0) return;
    if (!ctx.compositeCanvas) {
        ctx.compositeCanvas = document.createElement('canvas');
    }
    ctx.compositeCanvas.width = src.width;
    ctx.compositeCanvas.height = src.height;
    const g = ctx.compositeCanvas.getContext('2d');
    if (g) {
        g.clearRect(0, 0, src.width, src.height);
        g.drawImage(src, 0, 0);
    }
}

function _tmpvSyncZTestBarUi(surface, ctx, footZ = null) {
    const d = surface && surface.dom;
    if (!d || !d.ztestBar) return;
    const active = ctx.viewMode === 'real_zdata';
    d.ztestBar.hidden = !active;
    if (!active) {
        if (ctx.zTest) {
            ctx.zTest.active = false;
            ctx.zTest.autoPlaced = false;
            ctx.zTest.pinned = false;
        }
        return;
    }
    if (!ctx.zTest) return;
    const zt = ctx.zTest;
    if (d.ztestSpriteSel && d.ztestSpriteSel.value !== zt.sprite) d.ztestSpriteSel.value = zt.sprite;
    if (d.ztestBgSel && d.ztestBgSel.value !== zt.bg) d.ztestBgSel.value = zt.bg;
    if (d.ztestAutoH && d.ztestAutoH.checked !== zt.autoHeight) d.ztestAutoH.checked = zt.autoHeight;
    if (d.ztestHeightIn) {
        d.ztestHeightIn.disabled = Boolean(zt.autoHeight);
        if (document.activeElement !== d.ztestHeightIn) {
            d.ztestHeightIn.value = String(zt.height);
        }
    }
    if (d.ztestAdjustIn && document.activeElement !== d.ztestAdjustIn) {
        d.ztestAdjustIn.value = String(zt.zAdjust);
    }
    if (d.ztestGradSel) {
        const isOv = zt.sprite === 'overlay';
        d.ztestGradSel.disabled = isOv;
        const targetGrad = isOv ? 'ground' : zt.gradient;
        if (d.ztestGradSel.value !== targetGrad) d.ztestGradSel.value = targetGrad;
    }
    if (d.ztestStatus) {
        d.ztestStatus.classList.toggle('is-pinned', Boolean(zt.pinned));
        const pinTxt = zt.pinned ? t('tmpv_ztest_hint_pinned') : t('tmpv_ztest_hint_hover');
        const zTxt = Number.isFinite(footZ)
            ? t('tmpv_ztest_foot_readout', { z: footZ - _TMPV_ZTEST_ORIGIN })
            : t('tmpv_ztest_foot_void');
        d.ztestStatus.textContent = `${pinTxt} · ${zTxt}`;
    }
}

function _tmpvRenderZTestOverlay(surface, ctx) {
    const d = surface && surface.dom;
    if (!d || !d.ztestLayer) return;
    const layer = d.ztestLayer;
    const cw = ctx.compositeWidth || 0;
    const ch = ctx.compositeHeight || 0;
    const zt = ctx.zTest;
    if (ctx.viewMode === 'real_zdata' && zt && !zt.active && !zt.pinned
        && cw > 0 && ch > 0 && ctx.realZDepth && ctx.realZState
        && ctx.realZWidth === cw && ctx.realZHeightPx === ch) {
        let bx0 = cw, by0 = ch, bx1 = -1, by1 = -1;
        for (let py = 0; py < ch; py++) {
            const rb = py * cw;
            for (let px = 0; px < cw; px++) {
                if (ctx.realZState[rb + px] === 1) {
                    if (px < bx0) bx0 = px;
                    if (px > bx1) bx1 = px;
                    if (py < by0) by0 = py;
                    if (py > by1) by1 = py;
                }
            }
        }
        zt.footX = bx1 >= bx0 ? Math.round((bx0 + bx1) / 2) : Math.floor(cw / 2);
        zt.footY = by1 >= by0 ? Math.round((by0 + by1) / 2) : Math.floor(ch / 2);
        zt.active = true;
        zt.autoPlaced = true;
    }
    if (ctx.viewMode !== 'real_zdata' || !zt || !zt.active || cw <= 0 || ch <= 0 || !ctx.realZDepth) {
        layer.hidden = true;
        _tmpvSyncZTestBarUi(surface, ctx, null);
        return;
    }
    if (ctx.realZWidth !== cw || ctx.realZHeightPx !== ch) {
        layer.hidden = true;
        return;
    }

    const footX = Math.max(0, Math.min(cw - 1, Math.round(zt.footX)));
    const footY = Math.max(0, Math.min(ch - 1, Math.round(zt.footY)));
    const footIdx = footY * cw + footX;
    if (zt.autoHeight && ctx.realZState && ctx.realZState[footIdx] === 1) {
        zt.height = ctx.realZHeight[footIdx];
    }

    const bw = Number(ctx.info && ctx.info.blockWidth) || 60;
    const bh = Number(ctx.info && ctx.info.blockHeight) || 30;
    const halfBh = Math.floor(bh / 2);
    const spriteElev = ctx.flatCells ? 0 : (zt.height * halfBh);
    const bottomZ = _TMPV_ZTEST_ORIGIN - footY - spriteElev + zt.zAdjust;
    const isOverlay = zt.sprite === 'overlay';
    const sprite = _tmpvGetZTestSprite(zt.sprite, bw, bh);

    if (layer.width !== cw || layer.height !== ch) {
        layer.width = cw;
        layer.height = ch;
    }
    layer.hidden = false;
    const g = layer.getContext('2d');
    if (!g) return;
    const out = g.createImageData(cw, ch);
    const dst = out.data;
    const startX = footX - sprite.footX;
    const startY = footY - sprite.footY;

    for (let sy = 0; sy < sprite.h; sy++) {
        const cy = startY + sy;
        if (cy < 0 || cy >= ch) continue;
        const dy = sprite.footY - sy;
        let rowZ = bottomZ;
        if (isOverlay) {
            rowZ = _TMPV_ZTEST_ORIGIN - cy - spriteElev + zt.zAdjust;
        } else if (zt.gradient === 'deg90') {
            rowZ = bottomZ - Math.floor(dy / 3);
        } else if (zt.gradient === 'deg45') {
            rowZ = bottomZ + Math.floor((dy * 2) / 3);
        } else {
            rowZ = bottomZ + dy;
        }
        const rowBase = cy * cw;
        const srcRow = sy * sprite.w;
        for (let sx = 0; sx < sprite.w; sx++) {
            const cx = startX + sx;
            if (cx < 0 || cx >= cw) continue;
            const sOff = (srcRow + sx) * 4;
            if (sprite.pixels[sOff + 3] === 0) continue;
            const pIdx = rowBase + cx;
            const dOff = pIdx * 4;
            const occluded = ctx.realZState[pIdx] === 1
                && (isOverlay ? (rowZ >= ctx.realZDepth[pIdx]) : (rowZ > ctx.realZDepth[pIdx]));
            if (occluded) {
                if (((cx + cy) & 1) === 0) {
                    dst[dOff] = 255;
                    dst[dOff + 1] = 72;
                    dst[dOff + 2] = 108;
                    dst[dOff + 3] = 96;
                }
            } else {
                dst[dOff] = sprite.pixels[sOff];
                dst[dOff + 1] = sprite.pixels[sOff + 1];
                dst[dOff + 2] = sprite.pixels[sOff + 2];
                dst[dOff + 3] = 255;
            }
        }
    }

    // Highlight exact bottom-center foot pixel for alignment checks.
    for (let ox = -2; ox <= 2; ox++) {
        const cx = footX + ox;
        if (cx < 0 || cx >= cw) continue;
        const dOff = (footY * cw + cx) * 4;
        dst[dOff] = 255;
        dst[dOff + 1] = 230;
        dst[dOff + 2] = 64;
        dst[dOff + 3] = 230;
    }
    g.putImageData(out, 0, 0);
    _tmpvSyncZTestBarUi(surface, ctx, bottomZ);
}

function _tmpvRenderAllZTestOverlays(ctx) {
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvRenderZTestOverlay(surfaces[i], ctx);
    }
}

function _tmpvAuditCacheKey(ctx) {
    const iso = (ctx.isolateSelected && ctx.selectedSlot !== null && ctx.selectedSlot >= 0)
        ? ctx.selectedSlot
        : -1;
    const showEx = ctx.showExtra ? 1 : 0;
    const flat = (!ctx.isClassicReadOnly && ctx.flatCells) ? 1 : 0;
    return `${ctx.sessionId}|${ctx.mutationRev}|${showEx}|${iso}|${flat}`;
}

function _tmpvAuditExpectedMainZ(localY, blockH, refProfile) {
    const flatExp = Math.max(0, (blockH - 1) - localY);
    if (refProfile === 'capped') {
        return Math.min(Math.floor(blockH / 2), flatExp);
    }
    return flatExp;
}

function _tmpvAuditExpectedFaceZ(relExtraX, blockW, blockH) {
    const maxX = Math.max(0, blockW - 1);
    const clamped = Math.max(0, Math.min(maxX, relExtraX));
    const edgeDist = Math.min(clamped, maxX - clamped);
    return Math.floor(blockH / 2) + Math.floor(edgeDist / 2);
}

function _tmpvAuditHeatColor(tNorm, outRgb) {
    const clamped = Math.max(0, Math.min(1, tNorm));
    const stops = _TMPV_AUDIT_HEAT_STOPS;
    for (let i = 0; i < stops.length - 1; i++) {
        const a = stops[i];
        const b = stops[i + 1];
        if (clamped <= b[0] || i === stops.length - 2) {
            const f = b[0] > a[0] ? (clamped - a[0]) / (b[0] - a[0]) : 0;
            outRgb[0] = Math.round(a[1] + (b[1] - a[1]) * f);
            outRgb[1] = Math.round(a[2] + (b[2] - a[2]) * f);
            outRgb[2] = Math.round(a[3] + (b[3] - a[3]) * f);
            return;
        }
    }
}

function _tmpvAuditActiveStripes(da) {
    if (!da || !da.stats) return 0;
    return da.refProfile === 'capped' ? da.stats.countStripesCapped : da.stats.countStripesFlat;
}

function _tmpvParseDepthAuditBuffer(ctx, buffer, cacheKey) {
    const da = ctx.depthAudit;
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 20) {
        da.width = 0;
        da.height = 0;
        da.blockW = 0;
        da.blockH = 0;
        da.flags = 0;
        da.dv = null;
        da.stats = null;
        da.cacheKey = cacheKey;
        da.hoverX = -1;
        da.hoverY = -1;
        ctx.compositeWidth = 0;
        ctx.compositeHeight = 0;
        return false;
    }
    const dv = new DataView(buffer);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const blockW = dv.getUint32(8, true);
    const blockH = dv.getUint32(12, true);
    const flags = dv.getUint32(16, true);
    const pixelCount = width * height;
    if (width === 0 || height === 0 || 20 + pixelCount * 16 > buffer.byteLength) {
        da.width = 0;
        da.height = 0;
        da.blockW = blockW;
        da.blockH = blockH;
        da.flags = flags;
        da.dv = null;
        da.stats = null;
        da.cacheKey = cacheKey;
        da.hoverX = -1;
        da.hoverY = -1;
        ctx.compositeWidth = 0;
        ctx.compositeHeight = 0;
        return false;
    }

    let hasAnyZ = false;
    let hasNonVoidZ = false;
    let minNonVoidZ = 255;
    let maxNonVoidZ = 0;
    let minAllZ = 255;
    let maxAllZ = 0;
    let totalOpaque = 0;
    let countGt31 = 0;
    let countStripesFlat = 0;
    let countStripesCapped = 0;
    let countRepeats = 0;
    let countSeams = 0;
    let countBehind = 0;
    let countGaps = 0;
    let countNoZ = 0;
    const halfBh = Math.floor(blockH / 2);

    for (let i = 0; i < pixelCount; i++) {
        const off = 20 + i * 16;
        const st = dv.getUint8(off);
        const hasMain = (st & _TMPV_AUDIT_HAS_MAIN) !== 0;
        const hasMainZ = (st & _TMPV_AUDIT_HAS_MAIN_Z) !== 0;
        const hasExtraPx = (st & _TMPV_AUDIT_HAS_EXTRA_PX) !== 0;
        const hasExtraZ = (st & _TMPV_AUDIT_HAS_EXTRA_Z) !== 0;

        if ((st & _TMPV_AUDIT_MASK_GAP) !== 0) {
            countGaps++;
        }
        if (!hasMain && !hasExtraPx) continue;
        totalOpaque++;

        if ((hasMain && !hasMainZ) || (hasExtraPx && !hasExtraZ)) {
            countNoZ++;
        }
        if ((st & _TMPV_AUDIT_MAIN_ROW_REPEAT) !== 0) {
            countRepeats++;
        }
        if ((st & _TMPV_AUDIT_SEAM_EQUAL_Z) !== 0) {
            countSeams++;
        }
        if ((st & _TMPV_AUDIT_EXTRA_BEHIND) !== 0) {
            countBehind++;
        }

        if (hasMainZ || hasExtraZ) {
            const effZ = dv.getUint8(off + 7);
            hasAnyZ = true;
            if (effZ < minAllZ) minAllZ = effZ;
            if (effZ > maxAllZ) maxAllZ = effZ;
            if (effZ < 255) {
                hasNonVoidZ = true;
                if (effZ < minNonVoidZ) minNonVoidZ = effZ;
                if (effZ > maxNonVoidZ) maxNonVoidZ = effZ;
                if (effZ > 31) countGt31++;
            }
        }

        if (hasMainZ && blockH > 0) {
            const localY = dv.getUint16(off + 12, true);
            if (localY !== 0xFFFF) {
                const mainZ = dv.getUint8(off + 5);
                const expFlat = Math.max(0, (blockH - 1) - localY);
                const expCapped = Math.min(halfBh, expFlat);
                if (mainZ < expFlat) countStripesFlat++;
                if (mainZ < expCapped) countStripesCapped++;
            }
        }
    }

    da.width = width;
    da.height = height;
    da.blockW = blockW;
    da.blockH = blockH;
    da.flags = flags;
    da.dv = dv;
    da.cacheKey = cacheKey;
    da.stats = {
        hasAnyZ,
        minZ: hasNonVoidZ ? minNonVoidZ : (hasAnyZ ? minAllZ : 0),
        maxZ: hasNonVoidZ ? maxNonVoidZ : (hasAnyZ ? maxAllZ : 0),
        totalOpaque,
        countGt31,
        countStripesFlat,
        countStripesCapped,
        countRepeats,
        countSeams,
        countBehind,
        countGaps,
        countNoZ
    };
    if (da.hoverX >= width || da.hoverY >= height) {
        da.hoverX = -1;
        da.hoverY = -1;
    }
    ctx.compositeWidth = width;
    ctx.compositeHeight = height;
    return true;
}

function _tmpvRenderDepthAuditCanvas(ctx) {
    if (!ctx || !ctx.depthAudit) return;
    const da = ctx.depthAudit;
    const w = da.width;
    const h = da.height;
    const dv = da.dv;
    if (!dv || w <= 0 || h <= 0 || !da.stats) {
        ctx.compositeWidth = 0;
        ctx.compositeHeight = 0;
        return;
    }

    if (!ctx.compositeCanvas) {
        ctx.compositeCanvas = document.createElement('canvas');
    }
    ctx.compositeCanvas.width = w;
    ctx.compositeCanvas.height = h;
    const og = ctx.compositeCanvas.getContext('2d');
    if (!og) return;

    const imgData = og.createImageData(w, h);
    const dst = imgData.data;
    const subMode = da.subMode || 'true_depth';
    const scale = da.scale || 'cell';
    const refProfile = da.refProfile || 'flat';
    const blockW = Math.max(1, da.blockW || 60);
    const blockH = Math.max(2, da.blockH || 30);
    const cellDenom = Math.max(1, blockH - 1);
    const autoMin = da.stats.minZ;
    const autoSpan = da.stats.maxZ - autoMin;
    const heatMax = Math.max(cellDenom, da.stats.maxZ);
    const halfBh = Math.floor(blockH / 2);
    const heatRgb = [0, 0, 0];

    for (let y = 0; y < h; y++) {
        const rowBase = y * w;
        for (let x = 0; x < w; x++) {
            const idx = rowBase + x;
            const off = 20 + idx * 16;
            const pOff = idx * 4;
            const st = dv.getUint8(off);
            const hasMain = (st & _TMPV_AUDIT_HAS_MAIN) !== 0;
            const hasMainZ = (st & _TMPV_AUDIT_HAS_MAIN_Z) !== 0;
            const hasExtraPx = (st & _TMPV_AUDIT_HAS_EXTRA_PX) !== 0;
            const hasExtraZ = (st & _TMPV_AUDIT_HAS_EXTRA_Z) !== 0;

            if (subMode === 'seams' && (st & _TMPV_AUDIT_MASK_GAP) !== 0) {
                dst[pOff] = 255;
                dst[pOff + 1] = 48;
                dst[pOff + 2] = 200;
                dst[pOff + 3] = 255;
                continue;
            }
            if (!hasMain && !hasExtraPx) continue;

            if (!hasMainZ && !hasExtraZ) {
                const checker = ((x >> 1) + (y >> 1)) & 1;
                dst[pOff] = checker ? 185 : 95;
                dst[pOff + 1] = 24;
                dst[pOff + 2] = checker ? 135 : 70;
                dst[pOff + 3] = 255;
                continue;
            }

            const exFlags = dv.getUint8(off + 1);
            const extraWins = (exFlags & _TMPV_AUDIT_EXTRA_WINS) !== 0;
            const effZ = dv.getUint8(off + 7);

            if (subMode === 'true_depth') {
                if (scale === 'literal') {
                    dst[pOff] = effZ;
                    dst[pOff + 1] = effZ;
                    dst[pOff + 2] = effZ;
                } else if (scale === 'auto') {
                    const normAuto = autoSpan > 0
                        ? Math.max(0, Math.min(1, (effZ - autoMin) / autoSpan))
                        : Math.max(0, Math.min(1, effZ / cellDenom));
                    const v = Math.round(normAuto * 255);
                    dst[pOff] = v;
                    dst[pOff + 1] = v;
                    dst[pOff + 2] = v;
                } else if (scale === 'heat') {
                    _tmpvAuditHeatColor(effZ / heatMax, heatRgb);
                    dst[pOff] = heatRgb[0];
                    dst[pOff + 1] = heatRgb[1];
                    dst[pOff + 2] = heatRgb[2];
                } else {
                    if (effZ <= cellDenom) {
                        const v = Math.round((effZ / cellDenom) * 255);
                        dst[pOff] = v;
                        dst[pOff + 1] = v;
                        dst[pOff + 2] = v;
                    } else {
                        const over = Math.min(1, (effZ - cellDenom) / Math.max(1, 255 - cellDenom));
                        dst[pOff] = Math.round(165 - over * 75);
                        dst[pOff + 1] = Math.round(215 - over * 35);
                        dst[pOff + 2] = 255;
                    }
                }
                dst[pOff + 3] = 255;
            } else if (subMode === 'overlay_check') {
                if (hasExtraZ && (extraWins || !hasMainZ)) {
                    const relExtraX = dv.getInt16(off + 14, true);
                    if (relExtraX !== -32768) {
                        const extraZ = dv.getUint8(off + 6);
                        const faceExp = _tmpvAuditExpectedFaceZ(relExtraX, blockW, blockH);
                        const fDelta = extraZ - faceExp;
                        if (fDelta === 0) {
                            dst[pOff] = 58;
                            dst[pOff + 1] = 134;
                            dst[pOff + 2] = 114;
                        } else if (fDelta < 0) {
                            dst[pOff] = 186;
                            dst[pOff + 1] = 112;
                            dst[pOff + 2] = 86;
                        } else {
                            dst[pOff] = 82;
                            dst[pOff + 1] = 118;
                            dst[pOff + 2] = 176;
                        }
                    } else {
                        dst[pOff] = 96;
                        dst[pOff + 1] = 110;
                        dst[pOff + 2] = 132;
                    }
                    dst[pOff + 3] = 255;
                } else if (hasMainZ) {
                    const localY = dv.getUint16(off + 12, true);
                    const mainZ = dv.getUint8(off + 5);
                    if (localY !== 0xFFFF) {
                        const flatExp = Math.max(0, cellDenom - localY);
                        const exp = refProfile === 'capped' ? Math.min(halfBh, flatExp) : flatExp;
                        const delta = mainZ - exp;
                        const isRep = (st & _TMPV_AUDIT_MAIN_ROW_REPEAT) !== 0;
                        if (delta <= -2) {
                            dst[pOff] = 232;
                            dst[pOff + 1] = 68;
                            dst[pOff + 2] = 76;
                        } else if (delta === -1 || isRep) {
                            dst[pOff] = 245;
                            dst[pOff + 1] = 180;
                            dst[pOff + 2] = 32;
                        } else if (delta > 0) {
                            dst[pOff] = 46;
                            dst[pOff + 1] = 178;
                            dst[pOff + 2] = 224;
                        } else {
                            dst[pOff] = 38;
                            dst[pOff + 1] = 178;
                            dst[pOff + 2] = 102;
                        }
                    } else {
                        dst[pOff] = 96;
                        dst[pOff + 1] = 110;
                        dst[pOff + 2] = 132;
                    }
                    dst[pOff + 3] = 255;
                } else {
                    const checker = ((x >> 1) + (y >> 1)) & 1;
                    dst[pOff] = checker ? 185 : 95;
                    dst[pOff + 1] = 24;
                    dst[pOff + 2] = checker ? 135 : 70;
                    dst[pOff + 3] = 255;
                }
            } else {
                // Seams & Mask Audit
                if ((st & _TMPV_AUDIT_SEAM_EQUAL_Z) !== 0) {
                    dst[pOff] = 255;
                    dst[pOff + 1] = 204;
                    dst[pOff + 2] = 24;
                } else if ((st & _TMPV_AUDIT_EXTRA_BEHIND) !== 0) {
                    dst[pOff] = 235;
                    dst[pOff + 1] = 64;
                    dst[pOff + 2] = 80;
                } else if (effZ === 0) {
                    dst[pOff] = 56;
                    dst[pOff + 1] = 214;
                    dst[pOff + 2] = 255;
                } else if (effZ === 255) {
                    dst[pOff] = 148;
                    dst[pOff + 1] = 86;
                    dst[pOff + 2] = 232;
                } else if (hasExtraZ && hasMainZ && extraWins) {
                    dst[pOff] = 34;
                    dst[pOff + 1] = 197;
                    dst[pOff + 2] = 150;
                } else {
                    const norm = Math.max(0, Math.min(1, effZ / cellDenom));
                    const v = Math.round(28 + norm * 88);
                    dst[pOff] = v;
                    dst[pOff + 1] = v;
                    dst[pOff + 2] = v;
                }
                dst[pOff + 3] = 255;
            }
        }
    }

    og.putImageData(imgData, 0, 0);
    ctx.compositeWidth = w;
    ctx.compositeHeight = h;
}

function _tmpvRenderAuditReadout(surface, ctx) {
    const d = surface && surface.dom;
    if (!d || !d.auditReadout || !ctx || !ctx.depthAudit) return;
    const da = ctx.depthAudit;
    const hx = da.hoverX;
    const hy = da.hoverY;
    if (!da.dv || hx < 0 || hy < 0 || hx >= da.width || hy >= da.height) {
        d.auditReadout.innerHTML = `<span class="tmpv-audit-hint">${escapeHtml(t('tmpv_audit_hover_hint'))}</span>`;
        return;
    }

    const off = 20 + (hy * da.width + hx) * 16;
    if (off + 16 > da.dv.byteLength) {
        d.auditReadout.innerHTML = `<span class="tmpv-audit-hint">${escapeHtml(t('tmpv_audit_hover_hint'))}</span>`;
        return;
    }

    const st = da.dv.getUint8(off);
    const hasMain = (st & _TMPV_AUDIT_HAS_MAIN) !== 0;
    const hasMainZ = (st & _TMPV_AUDIT_HAS_MAIN_Z) !== 0;
    const hasExtraPx = (st & _TMPV_AUDIT_HAS_EXTRA_PX) !== 0;
    const hasExtraZ = (st & _TMPV_AUDIT_HAS_EXTRA_Z) !== 0;
    const isRepeat = (st & _TMPV_AUDIT_MAIN_ROW_REPEAT) !== 0;
    const isSeam = (st & _TMPV_AUDIT_SEAM_EQUAL_Z) !== 0;
    const isBehind = (st & _TMPV_AUDIT_EXTRA_BEHIND) !== 0;
    const isGap = (st & _TMPV_AUDIT_MASK_GAP) !== 0;

    if (!hasMain && !hasExtraPx && !isGap) {
        d.auditReadout.innerHTML = `<span class="tmpv-audit-hint">(${hx},${hy}) · ${escapeHtml(t('tmpv_audit_hover_hint'))}</span>`;
        return;
    }

    if (isGap) {
        d.auditReadout.innerHTML = `<span class="tmpv-audit-rd-item">(${hx},${hy})</span>`
            + `<span class="tmpv-audit-tags"><span class="tmpv-audit-tag is-magenta">${escapeHtml(t('tmpv_audit_tag_gap'))}</span></span>`;
        return;
    }

    const slot = da.dv.getUint16(off + 2, true);
    const tileH = da.dv.getUint8(off + 4);
    const mainZ = da.dv.getUint8(off + 5);
    const extraZ = da.dv.getUint8(off + 6);
    const effZ = da.dv.getUint8(off + 7);
    const finalDepth = da.dv.getUint16(off + 8, true);
    const localX = da.dv.getUint16(off + 10, true);
    const localY = da.dv.getUint16(off + 12, true);
    const relExtraX = da.dv.getInt16(off + 14, true);

    const hex2 = (v) => `#${(v & 0xFF).toString(16).toUpperCase().padStart(2, '0')}`;
    const fmtDelta = (v) => (v > 0 ? `+${v}` : String(v));

    const items = [];
    if (slot !== 0xFFFF) {
        items.push(escapeHtml(t('tmpv_audit_rd_tile', { slot, h: tileH })));
    }
    if (hasMain && localX !== 0xFFFF && localY !== 0xFFFF) {
        items.push(`(${localX},${localY})`);
    } else {
        items.push(`(${hx},${hy})`);
    }
    if (hasMainZ) {
        items.push(escapeHtml(t('tmpv_audit_rd_main', { z: mainZ, hex: hex2(mainZ) })));
    }
    if (hasExtraZ) {
        items.push(escapeHtml(t('tmpv_audit_rd_extra', { z: extraZ, hex: hex2(extraZ) })));
    }
    if (finalDepth !== 0xFFFF) {
        items.push(escapeHtml(t('tmpv_audit_rd_final', { depth: finalDepth })));
    }

    let mainDelta = null;
    if (hasMainZ && localY !== 0xFFFF && da.blockH > 0) {
        const exp = _tmpvAuditExpectedMainZ(localY, da.blockH, da.refProfile);
        mainDelta = mainZ - exp;
        items.push(escapeHtml(t('tmpv_audit_rd_exp', { exp, delta: fmtDelta(mainDelta) })));
    }
    if (hasExtraZ && relExtraX !== -32768 && da.blockW > 0 && da.blockH > 0) {
        const faceExp = _tmpvAuditExpectedFaceZ(relExtraX, da.blockW, da.blockH);
        const faceDelta = extraZ - faceExp;
        items.push(escapeHtml(t('tmpv_audit_rd_face', { exp: faceExp, delta: fmtDelta(faceDelta) })));
    }

    const tags = [];
    if ((hasMain && !hasMainZ) || (hasExtraPx && !hasExtraZ)) {
        tags.push({ cls: 'is-danger', text: t('tmpv_audit_tag_noz') });
    }
    if (isBehind) {
        tags.push({ cls: 'is-danger', text: t('tmpv_audit_tag_behind') });
    }
    if (isSeam) {
        tags.push({ cls: 'is-warn', text: t('tmpv_audit_tag_seam') });
    }
    if (isRepeat) {
        tags.push({ cls: 'is-warn', text: t('tmpv_audit_tag_repeat') });
    }
    if (mainDelta !== null) {
        if (mainDelta === -1) {
            tags.push({ cls: 'is-warn', text: t('tmpv_audit_tag_stripe') });
        } else if (mainDelta <= -2) {
            tags.push({ cls: 'is-danger', text: t('tmpv_audit_tag_closer') });
        } else if (mainDelta > 0) {
            tags.push({ cls: 'is-info', text: t('tmpv_audit_tag_deeper') });
        }
    }
    if (hasMainZ || hasExtraZ) {
        if (effZ === 0) {
            tags.push({ cls: 'is-cyan', text: t('tmpv_audit_tag_z0') });
        } else if (effZ === 255) {
            tags.push({ cls: 'is-violet', text: t('tmpv_audit_tag_z255') });
        }
    }
    if (tags.length === 0) {
        tags.push({ cls: 'is-ok', text: t('tmpv_audit_tag_ok') });
    }

    const itemsHtml = items
        .map((txt) => `<span class="tmpv-audit-rd-item">${txt}</span>`)
        .join('<span class="tmpv-audit-rd-sep">·</span>');
    const tagsHtml = tags
        .map((tg) => `<span class="tmpv-audit-tag ${tg.cls}">${escapeHtml(tg.text)}</span>`)
        .join('');
    d.auditReadout.innerHTML = `${itemsHtml}<span class="tmpv-audit-tags">${tagsHtml}</span>`;
}

function _tmpvSyncAuditBarUi(surface, ctx) {
    const d = surface && surface.dom;
    if (!d || !d.auditBar) return;
    const active = ctx.viewMode === 'depth_audit';
    d.auditBar.hidden = !active;
    if (!active || !ctx.depthAudit) return;

    const da = ctx.depthAudit;
    if (Array.isArray(d.auditSubBtns)) {
        for (let i = 0; i < d.auditSubBtns.length; i++) {
            const btn = d.auditSubBtns[i];
            btn.classList.toggle('is-active', btn.getAttribute('data-tmpv-audit-sub') === da.subMode);
        }
    }
    if (d.auditScaleSel) {
        d.auditScaleSel.hidden = da.subMode !== 'true_depth';
        if (d.auditScaleSel.value !== da.scale) d.auditScaleSel.value = da.scale;
    }
    if (d.auditRefSel) {
        d.auditRefSel.hidden = da.subMode !== 'overlay_check';
        if (d.auditRefSel.value !== da.refProfile) d.auditRefSel.value = da.refProfile;
    }
    if (d.auditChips) {
        const st = da.stats;
        if (!st) {
            d.auditChips.innerHTML = '';
        } else {
            const chips = [];
            if (st.hasAnyZ) {
                chips.push(`<span class="tmpv-audit-chip">${escapeHtml(t('tmpv_audit_chip_range', { min: st.minZ, max: st.maxZ }))}</span>`);
            }
            if (st.countGt31 > 0) {
                chips.push(`<span class="tmpv-audit-chip is-info">${escapeHtml(t('tmpv_audit_chip_gt31', { count: _tmpvFormatCount(st.countGt31) }))}</span>`);
            }
            const stripes = _tmpvAuditActiveStripes(da);
            if (stripes > 0) {
                chips.push(`<span class="tmpv-audit-chip is-warn">${escapeHtml(t('tmpv_audit_chip_stripes', { count: _tmpvFormatCount(stripes) }))}</span>`);
            }
            if (st.countRepeats > 0) {
                chips.push(`<span class="tmpv-audit-chip is-warn">${escapeHtml(t('tmpv_audit_chip_repeats', { count: _tmpvFormatCount(st.countRepeats) }))}</span>`);
            }
            if (st.countSeams > 0) {
                chips.push(`<span class="tmpv-audit-chip is-warn">${escapeHtml(t('tmpv_audit_chip_seams', { count: _tmpvFormatCount(st.countSeams) }))}</span>`);
            }
            if (st.countBehind > 0) {
                chips.push(`<span class="tmpv-audit-chip is-danger">${escapeHtml(t('tmpv_audit_chip_behind', { count: _tmpvFormatCount(st.countBehind) }))}</span>`);
            }
            if (st.countGaps > 0) {
                chips.push(`<span class="tmpv-audit-chip is-magenta">${escapeHtml(t('tmpv_audit_chip_gaps', { count: _tmpvFormatCount(st.countGaps) }))}</span>`);
            }
            if (st.countNoZ > 0) {
                chips.push(`<span class="tmpv-audit-chip is-danger">${escapeHtml(t('tmpv_audit_chip_noz', { count: _tmpvFormatCount(st.countNoZ) }))}</span>`);
            }
            if (
                st.totalOpaque > 0
                && stripes === 0
                && st.countRepeats === 0
                && st.countSeams === 0
                && st.countBehind === 0
                && st.countGaps === 0
                && st.countNoZ === 0
            ) {
                chips.push(`<span class="tmpv-audit-chip is-ok">${escapeHtml(t('tmpv_audit_chip_clean'))}</span>`);
            }
            d.auditChips.innerHTML = chips.join('');
        }
    }
    _tmpvRenderAuditReadout(surface, ctx);
}

function _tmpvRefreshAllAuditBars(ctx) {
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvSyncAuditBarUi(surfaces[i], ctx);
    }
}

function _tmpvRedrawDepthAudit(ctx) {
    if (!ctx || ctx.disposed || ctx.viewMode !== 'depth_audit') return;
    _tmpvRenderDepthAuditCanvas(ctx);
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvBlitCompositeToSurface(surfaces[i], ctx);
        _tmpvSyncAuditBarUi(surfaces[i], ctx);
    }
    _tmpvNotifyZToolPopover(ctx);
}

function _tmpvUpdateAuditHover(surface, ctx, px, py) {
    if (!ctx || ctx.viewMode !== 'depth_audit' || !ctx.depthAudit) return;
    const da = ctx.depthAudit;
    if (da.hoverX === px && da.hoverY === py) return;
    da.hoverX = px;
    da.hoverY = py;
    _tmpvRenderAuditReadout(surface, ctx);
}

function _tmpvClearAuditHover(surface, ctx) {
    if (!ctx || !ctx.depthAudit) return;
    const da = ctx.depthAudit;
    if (da.hoverX === -1 && da.hoverY === -1) return;
    da.hoverX = -1;
    da.hoverY = -1;
    if (ctx.viewMode === 'depth_audit') {
        _tmpvRenderAuditReadout(surface, ctx);
    }
}

async function _tmpvRenderComposite(ctx, { refreshPick = false } = {}) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    const reqId = ++ctx.renderSeq;
    const effPal = _tmpvEffectivePalette(ctx);
    const paletteTarget = effPal && effPal.target ? effPal.target : null;
    const options = _tmpvBuildRenderOptions(ctx);

    try {
        if (ctx.viewMode === 'real_zdata') {
            const [normBuf, depthBuf] = await Promise.all([
                api.renderTmpComposite({
                    sessionId: ctx.sessionId,
                    paletteTarget,
                    mode: 'normal',
                    options
                }),
                api.renderTmpComposite({
                    sessionId: ctx.sessionId,
                    paletteTarget: null,
                    mode: 'real_zdata',
                    options
                })
            ]);
            if (ctx.disposed || reqId !== ctx.renderSeq) return;
            const norm = _tmpvUnpackRgba(normBuf);
            const depth = _tmpvUnpackRgba(depthBuf);
            ctx.compositeWidth = norm.width;
            ctx.compositeHeight = norm.height;
            if (norm.width > 0 && norm.height > 0) {
                if (!ctx.realZNormalCanvas) {
                    ctx.realZNormalCanvas = document.createElement('canvas');
                }
                ctx.realZNormalCanvas.width = norm.width;
                ctx.realZNormalCanvas.height = norm.height;
                const ng = ctx.realZNormalCanvas.getContext('2d');
                if (ng) {
                    ng.putImageData(new ImageData(new Uint8ClampedArray(norm.rgba), norm.width, norm.height), 0, 0);
                }
                if (depth.width === norm.width && depth.height === norm.height) {
                    _tmpvDecodeRealDepthBuffer(ctx, depth.width, depth.height, depth.rgba);
                }
                _tmpvSyncRealZCompositeSource(ctx);
            }
        } else if (ctx.viewMode === 'depth_audit') {
            const auditKey = _tmpvAuditCacheKey(ctx);
            if (!ctx.depthAudit.dv || ctx.depthAudit.cacheKey !== auditKey) {
                const iso = (ctx.isolateSelected && ctx.selectedSlot !== null && ctx.selectedSlot >= 0)
                    ? ctx.selectedSlot
                    : null;
                const auditBuf = await api.getTmpDepthAuditBuffer({
                    sessionId: ctx.sessionId,
                    showExtra: Boolean(ctx.showExtra),
                    isolateTile: iso,
                    flatCells: Boolean(!ctx.isClassicReadOnly && ctx.flatCells)
                });
                if (ctx.disposed || reqId !== ctx.renderSeq) return;
                _tmpvParseDepthAuditBuffer(ctx, auditBuf, auditKey);
            }
            _tmpvRenderDepthAuditCanvas(ctx);
            _tmpvRefreshAllAuditBars(ctx);
        } else {
            const buf = await api.renderTmpComposite({
                sessionId: ctx.sessionId,
                paletteTarget,
                mode: ctx.viewMode,
                options
            });
            if (ctx.disposed || reqId !== ctx.renderSeq) return;
            const { width, height, rgba } = _tmpvUnpackRgba(buf);
            ctx.compositeWidth = width;
            ctx.compositeHeight = height;
            if (width > 0 && height > 0) {
                if (!ctx.compositeCanvas) {
                    ctx.compositeCanvas = document.createElement('canvas');
                }
                ctx.compositeCanvas.width = width;
                ctx.compositeCanvas.height = height;
                const og = ctx.compositeCanvas.getContext('2d');
                if (og) {
                    const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
                    og.putImageData(imgData, 0, 0);
                }
            }
        }
        const surfaces = _tmpvAllSurfaces(ctx);
        for (let i = 0; i < surfaces.length; i++) {
            _tmpvBlitCompositeToSurface(surfaces[i], ctx);
        }
        if (refreshPick || ctx.pickCacheKey !== _tmpvPickCacheKey(ctx)) {
            _tmpvEnsurePickBuffer(ctx);
        }
    } catch (err) {
        if (ctx.disposed || reqId !== ctx.renderSeq) return;
        showNotification(err && err.message ? err.message : t('tmpv_render_error'), 'error', 3600);
    }
}

async function _tmpvApplyPalette(ctx, palSource, isHover = false) {
    if (!ctx || ctx.disposed) return;
    if (isHover) {
        ctx.hoverPalette = palSource;
    } else {
        ctx.hoverPalette = null;
        ctx.activePalette = palSource;
    }
    const colors = await _tmpvLoadPaletteColors(palSource);
    if (ctx.disposed) return;
    if (isHover) {
        if (ctx.hoverPalette !== palSource) return;
        ctx.hoverPaletteColors = colors;
    } else {
        ctx.activePaletteColors = colors;
        ctx.hoverPaletteColors = null;
    }
    _tmpvRefreshAllPaletteUi(ctx);
    await _tmpvRenderComposite(ctx, { refreshPick: false });
    if (!isHover && !ctx.disposed) {
        _tmpvRefreshTileThumbs(ctx);
    }
}

function _tmpvRevertHoverPalette(ctx) {
    if (!ctx || !ctx.hoverPalette) return;
    ctx.hoverPalette = null;
    ctx.hoverPaletteColors = null;
    _tmpvRefreshAllPaletteUi(ctx);
    _tmpvRenderComposite(ctx, { refreshPick: false });
}

function _tmpvStepPalette(ctx, delta) {
    const list = Array.isArray(ctx.palettes) ? ctx.palettes : [];
    if (list.length === 0) return;
    const curKey = ctx.activePalette ? _tmpvTargetKey(ctx.activePalette.target) : '';
    let idx = list.findIndex((p) => p && _tmpvTargetKey(p.target) === curKey);
    if (idx < 0) idx = delta > 0 ? 0 : list.length - 1;
    else idx = (idx + delta + list.length) % list.length;
    const next = list[idx];
    if (!next) return;
    if (!ctx.isPip) {
        rememberViewerPalette('tmp', next);
        const tab = getActiveTab();
        if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
            tab.pinnedPalette = next;
        }
    }
    _tmpvApplyPalette(ctx, next, false);
}

/* ==========================================================================
   SAVE, SAVE AS, EXPORT PNG & METADATA MUTATIONS
   ========================================================================== */

function _tmpvFindExpectedGeneration(destLocation, fallbackPane) {
    if (!destLocation || !isMixLocation(destLocation)) return null;
    const activeTab = getActiveTab();
    const tabsToScan = [];
    if (activeTab) tabsToScan.push(activeTab);
    if (Array.isArray(state.tabs)) {
        for (let i = 0; i < state.tabs.length; i++) {
            if (state.tabs[i] && state.tabs[i] !== activeTab) {
                tabsToScan.push(state.tabs[i]);
            }
        }
    }
    for (let tIdx = 0; tIdx < tabsToScan.length; tIdx++) {
        const tab = tabsToScan[tIdx];
        if (!tab || tab.kind !== 'explorer') continue;
        const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
        for (let i = 0; i < panes.length; i++) {
            if (locationsEqual(panes[i].location, destLocation)) {
                return panes[i].generation ?? null;
            }
        }
    }
    if (fallbackPane && !fallbackPane.isPipSnapshot && locationsEqual(fallbackPane.location, destLocation)) {
        return fallbackPane.generation ?? null;
    }
    return null;
}

async function _tmpvHandleSwapLocked(res, pane) {
    if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, pane);
        if (!recovered || recovered.status === 'cancelled') return 'cancelled';
        if (recovered.status === 'savedCopy') return 'savedCopy';
        return recovered.status === 'ok' ? 'ok' : 'cancelled';
    }
    return 'ok';
}

function _tmpvReleaseUnboundSession(ctx) {
    if (!ctx || !ctx.isDocked || ctx.disposed) return;
    const stillMounted = Boolean(
        ctx.mountEl && _tmpvInstances.get(ctx.mountEl) === ctx && ctx.inlineSurface
    );
    if (!stillMounted && ctx.sessionId) {
        const sid = ctx.sessionId;
        ctx.sessionId = null;
        ctx.disposed = true;
        if (api && typeof api.closeTmpSession === 'function') {
            api.closeTmpSession({ sessionId: sid }).catch(() => {});
        }
    }
}

async function _tmpvReloadMatchingPanes(destLocation, selectName = null) {
    if (!destLocation) return;
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer') return;
    const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
    for (let i = 0; i < panes.length; i++) {
        if (locationsEqual(panes[i].location, destLocation)) {
            await reloadPane(panes[i], { selectName });
        }
    }
}

function _tmpvShowDestDialog({ title, okLabel, defaultDestLocation, partnerLocation, defaultName, forcePngExt = false }) {
    const idPrefix = forcePngExt ? 'tmpvExportPng' : 'tmpvSaveAs';
    const initialDest = defaultDestLocation && !isBagLocation(defaultDestLocation)
        ? defaultDestLocation
        : (defaultDestLocation && isBagLocation(defaultDestLocation) ? defaultDestLocation.parent : null);

    const bodyHtml = `
        <div class="form-row">
            <label class="form-label" for="${idPrefix}Name">${escapeHtml(t('tmpv_dlg_name_label'))}</label>
            <div class="form-control">
                <input type="text" id="${idPrefix}Name" class="input-dark" value="${escapeHtml(defaultName)}" autocomplete="off" spellcheck="false">
            </div>
        </div>
        ${_dlgRenderDestPickerHtml(idPrefix, initialDest, partnerLocation)}
        <div class="form-row">
            <label class="form-label" for="${idPrefix}Conflict">${escapeHtml(t('tmpv_dlg_conflict_label'))}</label>
            <div class="form-control">
                <select id="${idPrefix}Conflict" class="select-dark">
                    <option value="rename" selected>${escapeHtml(t('tmpv_dlg_conflict_rename'))}</option>
                    <option value="overwrite">${escapeHtml(t('tmpv_dlg_conflict_overwrite'))}</option>
                </select>
            </div>
        </div>
        <div class="dialog-error-msg" id="${idPrefix}Err" hidden></div>
    `;
    const footerHtml = `
        <button type="button" class="btn" data-tmpv-dlg-cancel>${escapeHtml(t('dlg_btn_cancel'))}</button>
        <button type="button" class="btn btn-accent" data-tmpv-dlg-ok>${escapeHtml(okLabel)}</button>
    `;
    const dlg = _dlgMountDialog({ title, bodyHtml, footerHtml });

    return _dlgRunModal(dlg, null, (finish) => {
        const nameInput = dlg.querySelector(`#${idPrefix}Name`);
        const conflictSel = dlg.querySelector(`#${idPrefix}Conflict`);
        const errEl = dlg.querySelector(`#${idPrefix}Err`);
        const cancelBtn = dlg.querySelector('[data-tmpv-dlg-cancel]');
        const okBtn = dlg.querySelector('[data-tmpv-dlg-ok]');
        const getDest = _dlgBindDestPicker(dlg, idPrefix, initialDest, partnerLocation, () => {
            if (errEl) {
                errEl.hidden = true;
                errEl.textContent = '';
            }
        });

        const submit = () => {
            const destLocation = getDest();
            if (!destLocation || isBagLocation(destLocation)) {
                if (errEl) {
                    errEl.textContent = t('tmpv_err_bag_ro');
                    errEl.hidden = false;
                }
                return;
            }
            let fileName = String(nameInput ? nameInput.value : '').trim();
            if (forcePngExt && fileName && !fileName.toLowerCase().endsWith('.png')) {
                fileName += '.png';
            }
            const err = _dlgValidateFileName(fileName, { isMixEntry: isMixLocation(destLocation) });
            if (err) {
                if (errEl) {
                    errEl.textContent = err;
                    errEl.hidden = false;
                }
                if (nameInput) nameInput.focus();
                return;
            }
            finish({
                destLocation: cloneLocation(destLocation),
                fileName,
                overwrite: conflictSel ? conflictSel.value === 'overwrite' : false
            });
        };

        if (cancelBtn) cancelBtn.addEventListener('click', () => finish(null));
        if (okBtn) okBtn.addEventListener('click', submit);
        if (nameInput) {
            nameInput.addEventListener('input', () => {
                if (errEl) {
                    errEl.hidden = true;
                    errEl.textContent = '';
                }
            });
            nameInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                }
            });
            setTimeout(() => {
                nameInput.focus();
                const dot = nameInput.value.lastIndexOf('.');
                nameInput.setSelectionRange(0, dot > 0 ? dot : nameInput.value.length);
            }, 0);
        }
    });
}

function _tmpvRemapSelection(ctx, oldToNew) {
    if (!ctx || !(oldToNew instanceof Map) || oldToNew.size === 0) return;
    const nextKeys = new Set();
    ctx.selectedKeys.forEach((key) => {
        const parsed = _tmpvParsePartKey(key);
        if (!parsed) return;
        const mapped = oldToNew.has(parsed.slot) ? oldToNew.get(parsed.slot) : parsed.slot;
        nextKeys.add(_tmpvPartKey(mapped, parsed.part));
    });
    ctx.selectedKeys = nextKeys;
    if (ctx.selectedSlot !== null && ctx.selectedSlot !== undefined && oldToNew.has(ctx.selectedSlot)) {
        ctx.selectedSlot = oldToNew.get(ctx.selectedSlot);
    }
    if (ctx.anchorKey) {
        const ap = _tmpvParsePartKey(ctx.anchorKey);
        if (ap) {
            const mapped = oldToNew.has(ap.slot) ? oldToNew.get(ap.slot) : ap.slot;
            ctx.anchorKey = _tmpvPartKey(mapped, ap.part);
        }
    }
}

function _tmpvBuildStepReorder(ctx, dir) {
    const total = Array.isArray(ctx && ctx.info && ctx.info.tiles) ? ctx.info.tiles.length : 0;
    const present = _tmpvPresentSlots(ctx);
    const selSlots = _tmpvSelectedSlots(ctx);
    if (total <= 1 || present.length <= 1 || selSlots.length === 0) return null;
    const selSet = new Set(selSlots);
    const curAtOcc = present.slice();
    let moved = false;
    if (dir < 0) {
        for (let k = 1; k < curAtOcc.length; k++) {
            if (selSet.has(curAtOcc[k]) && !selSet.has(curAtOcc[k - 1])) {
                const tmp = curAtOcc[k - 1];
                curAtOcc[k - 1] = curAtOcc[k];
                curAtOcc[k] = tmp;
                moved = true;
            }
        }
    } else {
        for (let k = curAtOcc.length - 2; k >= 0; k--) {
            if (selSet.has(curAtOcc[k]) && !selSet.has(curAtOcc[k + 1])) {
                const tmp = curAtOcc[k + 1];
                curAtOcc[k + 1] = curAtOcc[k];
                curAtOcc[k] = tmp;
                moved = true;
            }
        }
    }
    if (!moved) return null;
    const order = Array.from({ length: total }, (_, i) => i);
    for (let k = 0; k < present.length; k++) {
        order[present[k]] = curAtOcc[k];
    }
    const oldToNew = new Map();
    for (let dst = 0; dst < order.length; dst++) {
        oldToNew.set(order[dst], dst);
    }
    return { order, oldToNew };
}

function _tmpvBuildDropReorder(ctx, draggedSlots, targetSlot, insertAfter) {
    const total = Array.isArray(ctx && ctx.info && ctx.info.tiles) ? ctx.info.tiles.length : 0;
    const present = _tmpvPresentSlots(ctx);
    if (total <= 1 || present.length <= 1 || !Array.isArray(draggedSlots) || draggedSlots.length === 0) return null;
    const dragSet = new Set(draggedSlots);
    if (dragSet.has(targetSlot)) return null;
    const dragged = present.filter((s) => dragSet.has(s));
    const remaining = present.filter((s) => !dragSet.has(s));
    if (dragged.length === 0 || remaining.length === 0) return null;
    const targetPos = remaining.indexOf(targetSlot);
    if (targetPos < 0) return null;
    const insertPos = insertAfter ? targetPos + 1 : targetPos;
    const curAtOcc = [
        ...remaining.slice(0, insertPos),
        ...dragged,
        ...remaining.slice(insertPos)
    ];
    let changed = false;
    for (let k = 0; k < present.length; k++) {
        if (curAtOcc[k] !== present[k]) {
            changed = true;
            break;
        }
    }
    if (!changed) return null;
    const order = Array.from({ length: total }, (_, i) => i);
    for (let k = 0; k < present.length; k++) {
        order[present[k]] = curAtOcc[k];
    }
    const oldToNew = new Map();
    for (let dst = 0; dst < order.length; dst++) {
        oldToNew.set(order[dst], dst);
    }
    return { order, oldToNew };
}

function _tmpvApplyMutationResult(ctx, res, { selectSlots = null, remapSelectionMap = null, refreshThumbs = true } = {}) {
    if (!ctx || !res) return;
    if (res.canvasWidth != null) ctx.info.canvasWidth = Number(res.canvasWidth) || 0;
    if (res.canvasHeight != null) ctx.info.canvasHeight = Number(res.canvasHeight) || 0;
    if (res.originX != null) ctx.info.originX = Number(res.originX) || 0;
    if (res.originY != null) ctx.info.originY = Number(res.originY) || 0;
    if (res.blocksX != null) ctx.info.blocksX = Number(res.blocksX) || ctx.info.blocksX;
    if (res.blocksY != null) ctx.info.blocksY = Number(res.blocksY) || ctx.info.blocksY;
    if (Array.isArray(res.tiles)) {
        ctx.info.tiles = res.tiles;
        ctx.info.totalSlots = res.tiles.length;
        let validCount = 0;
        let maxGy = 0;
        let maxGx = 0;
        for (let i = 0; i < res.tiles.length; i++) {
            const tile = res.tiles[i];
            if (!tile) continue;
            if (tile.present) validCount++;
            if (Number(tile.gridX) > maxGx) maxGx = Number(tile.gridX);
            if (Number(tile.gridY) > maxGy) maxGy = Number(tile.gridY);
        }
        ctx.info.validTileCount = res.validTileCount != null ? Number(res.validTileCount) : validCount;
        if (res.blocksX == null && res.tiles.length > 0) {
            ctx.info.blocksX = Math.max(1, maxGx + 1);
        }
        if (res.blocksY == null && res.tiles.length > 0) {
            ctx.info.blocksY = Math.max(1, maxGy + 1);
        }
    }
    if (res.extraTileCount != null) ctx.info.extraTileCount = Number(res.extraTileCount) || 0;
    if (res.zDataTileCount != null) ctx.info.zDataTileCount = Number(res.zDataTileCount) || 0;
    if (res.damagedTileCount != null) ctx.info.damagedTileCount = Number(res.damagedTileCount) || 0;
    ctx.canUndo = Boolean(res.canUndo);
    ctx.canRedo = Boolean(res.canRedo);
    ctx.mutationRev += 1;
    ctx.pickCacheKey = '';
    if (ctx.depthAudit) ctx.depthAudit.cacheKey = '';

    if (remapSelectionMap instanceof Map && remapSelectionMap.size > 0) {
        _tmpvRemapSelection(ctx, remapSelectionMap);
    } else if (Array.isArray(selectSlots) && selectSlots.length > 0) {
        _tmpvAddSlotsToSelection(ctx, selectSlots);
    }
    _tmpvPruneSelection(ctx);
    _tmpvSetDirty(ctx, Boolean(res.dirty));
    _tmpvRefreshAllChrome(ctx);
    _tmpvRenderComposite(ctx, { refreshPick: true });
    if (refreshThumbs) {
        _tmpvRefreshTileThumbs(ctx);
    }
}

async function _tmpvRunStructureOp(ctx, op, { afterSelect = null, remapSelectionMap = null, refreshThumbs = true } = {}) {
    if (!ctx || ctx.disposed || !ctx.sessionId || _tmpvIsReadOnly(ctx) || ctx.mutating || ctx.saving) return null;
    const beforePresent = new Set(_tmpvPresentSlots(ctx));
    ctx.mutating = true;
    try {
        const res = await api.editTmpStructure({
            sessionId: ctx.sessionId,
            op
        });
        if (ctx.disposed) return null;
        let nextSel = null;
        if (typeof afterSelect === 'function') {
            nextSel = afterSelect(res, beforePresent);
        } else if (Array.isArray(afterSelect)) {
            nextSel = afterSelect;
        }
        _tmpvApplyMutationResult(ctx, res, { selectSlots: nextSel, remapSelectionMap, refreshThumbs });
        return res;
    } catch (err) {
        if (!ctx.disposed) {
            showNotification(err && err.message ? err.message : t('tmpv_mutate_error'), 'error', 4200);
            _tmpvRefreshAllEditorForms(ctx);
            _tmpvAllSurfaces(ctx).forEach((s) => _tmpvBlitCompositeToSurface(s, ctx));
        }
        return null;
    } finally {
        ctx.mutating = false;
    }
}

async function _tmpvApplyBatchMeta(ctx, fields) {
    if (!ctx || _tmpvIsReadOnly(ctx)) return;
    const slots = ctx.applyAll ? _tmpvPresentSlots(ctx) : _tmpvSelectedSlots(ctx);
    if (slots.length === 0) return;
    await _tmpvRunStructureOp(ctx, Object.assign({ kind: 'applyBatchMeta', slots }, fields), {
        refreshThumbs: false
    });
}

async function _tmpvUndoRedo(ctx, action) {
    if (!ctx || ctx.disposed || !ctx.sessionId || _tmpvIsReadOnly(ctx) || ctx.mutating || ctx.saving) return;
    if (action === 'undo' && !ctx.canUndo) return;
    if (action === 'redo' && !ctx.canRedo) return;
    ctx.mutating = true;
    try {
        const res = await api.undoRedoTmpSession({
            sessionId: ctx.sessionId,
            action
        });
        if (ctx.disposed) return;
        _tmpvApplyMutationResult(ctx, res);
    } catch (err) {
        if (!ctx.disposed) {
            showNotification(err && err.message ? err.message : t('tmpv_mutate_error'), 'error', 3800);
        }
    } finally {
        ctx.mutating = false;
    }
}

async function _tmpvRequestSave(ctx) {
    if (!ctx || ctx.disposed || !ctx.loaded || !ctx.sessionId) return false;
    if (ctx.isClassicReadOnly) {
        showNotification(t('tmpv_err_readonly'), 'warning', 3600);
        return false;
    }
    if (ctx.isBag || !ctx.destLocation || isBagLocation(ctx.destLocation)) {
        showNotification(t('tmpv_err_bag_ro'), 'warning', 3800);
        return false;
    }
    if (!ctx.dirty) return true;
    return await _tmpvSaveInPlace(ctx);
}

async function _tmpvSaveInPlace(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId || ctx.saving || _tmpvIsReadOnly(ctx)) return false;
    ctx.saving = true;
    _tmpvRefreshAllChrome(ctx);

    const saveStartRev = ctx.mutationRev;
    const oldLoose = _tmpvLooseKey(ctx.destLocation, ctx.fileName);
    try {
        const res = await api.saveTmpSession({
            sessionId: ctx.sessionId,
            dest: {
                location: cloneLocation(ctx.destLocation),
                fileName: ctx.fileName,
                overwrite: true
            },
            expectedDestGeneration: _tmpvFindExpectedGeneration(ctx.destLocation, ctx.pane),
            sourcePaneId: ctx.pane ? ctx.pane.id : null
        });
        const swapOutcome = await _tmpvHandleSwapLocked(res, ctx.pane);
        if (swapOutcome === 'cancelled') {
            return false;
        }
        if (swapOutcome === 'savedCopy') {
            return true;
        }
        const transferSkipped = Boolean(
            res && res.transferResult && res.transferResult.status === 'ok'
            && Number(res.transferResult.transferred || 0) === 0
        );
        const savedName = (res && res.savedName) ? String(res.savedName) : ctx.fileName;
        ctx.fileName = savedName;
        if (!transferSkipped && ctx.mutationRev === saveStartRev) {
            _tmpvSetDirty(ctx, false);
        }

        const newLoose = _tmpvLooseKey(ctx.destLocation, savedName);
        if (ctx.isDocked) {
            ctx.rebindInProgress = true;
            _tmpvPendingRebind.set(oldLoose, ctx);
            _tmpvPendingRebind.set(newLoose, ctx);
        }
        try {
            await _tmpvReloadMatchingPanes(ctx.destLocation, null);
        } finally {
            _tmpvPendingRebind.delete(oldLoose);
            _tmpvPendingRebind.delete(newLoose);
            ctx.rebindInProgress = false;
            _tmpvReleaseUnboundSession(ctx);
        }

        showNotification(t('tmpv_saved_toast', { name: savedName }), 'success', 3000);
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_save_error'), 'error', 5200);
        return false;
    } finally {
        ctx.saving = false;
        if (!ctx.disposed) {
            _tmpvRefreshAllChrome(ctx);
        }
    }
}

async function _tmpvSaveAs(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId || ctx.saving) return false;
    if (ctx.isClassicReadOnly) {
        showNotification(t('tmpv_err_readonly'), 'warning', 3600);
        return false;
    }
    const partner = _tmpvGetPartnerPaneFor(ctx.pane);
    const dlgRes = await _tmpvShowDestDialog({
        title: t('tmpv_save_as_title'),
        okLabel: t('tmpv_btn_save_as'),
        defaultDestLocation: cloneLocation(ctx.destLocation || (ctx.pane && ctx.pane.location)),
        partnerLocation: partner && partner.location && !isBagLocation(partner.location)
            ? cloneLocation(partner.location)
            : null,
        defaultName: ctx.fileName || 'terrain.tmp',
        forcePngExt: false
    });
    if (!dlgRes) return false;

    const saveStartRev = ctx.mutationRev;
    ctx.saving = true;
    _tmpvRefreshAllChrome(ctx);
    try {
        const res = await api.saveTmpSession({
            sessionId: ctx.sessionId,
            dest: {
                location: cloneLocation(dlgRes.destLocation),
                fileName: dlgRes.fileName,
                overwrite: Boolean(dlgRes.overwrite)
            },
            expectedDestGeneration: _tmpvFindExpectedGeneration(dlgRes.destLocation, ctx.pane),
            sourcePaneId: ctx.pane ? ctx.pane.id : null
        });
        const swapOutcome = await _tmpvHandleSwapLocked(res, ctx.pane);
        if (swapOutcome === 'cancelled') {
            return false;
        }
        if (swapOutcome === 'savedCopy') {
            return true;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : dlgRes.fileName;
        const curLoose = _tmpvLooseKey(ctx.destLocation, ctx.fileName);
        const sameLoc = locationsEqual(dlgRes.destLocation, ctx.destLocation);
        const sameFile = sameLoc && savedName.toLowerCase() === String(ctx.fileName || '').toLowerCase();
        const transferSkipped = Boolean(
            res && res.transferResult && res.transferResult.status === 'ok'
            && Number(res.transferResult.transferred || 0) === 0
        );

        // Mirror backend clean-guard: only overwriting the active source marks this session clean
        if (sameFile && !transferSkipped && ctx.mutationRev === saveStartRev) {
            ctx.fileName = savedName;
            _tmpvSetDirty(ctx, false);
        }

        if (ctx.isDocked && sameLoc) {
            ctx.rebindInProgress = true;
            _tmpvPendingRebind.set(curLoose, ctx);
        }
        try {
            await _tmpvReloadMatchingPanes(dlgRes.destLocation, null);
        } finally {
            _tmpvPendingRebind.delete(curLoose);
            ctx.rebindInProgress = false;
            if (sameLoc) _tmpvReleaseUnboundSession(ctx);
        }

        showNotification(t('tmpv_saved_as_toast', { name: savedName }), 'success', 3400);
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_save_error'), 'error', 5200);
        return false;
    } finally {
        ctx.saving = false;
        if (!ctx.disposed) {
            _tmpvRefreshAllChrome(ctx);
        }
    }
}

async function _tmpvExportPng(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId || ctx.saving) return false;
    const { stem } = _dlgSplitStemExt(ctx.fileName || 'terrain.tmp');
    const partner = _tmpvGetPartnerPaneFor(ctx.pane);
    const dlgRes = await _tmpvShowDestDialog({
        title: t('tmpv_export_png_title'),
        okLabel: t('tmpv_dlg_export_ok'),
        defaultDestLocation: cloneLocation(ctx.destLocation || (ctx.pane && ctx.pane.location)),
        partnerLocation: partner && partner.location && !isBagLocation(partner.location)
            ? cloneLocation(partner.location)
            : null,
        defaultName: `${stem || 'terrain'}.png`,
        forcePngExt: true
    });
    if (!dlgRes) return false;

    const effPal = ctx.activePalette || null;
    try {
        const res = await api.exportTmpPng({
            sessionId: ctx.sessionId,
            paletteTarget: effPal && effPal.target ? effPal.target : null,
            mode: ctx.viewMode,
            options: _tmpvBuildRenderOptions(ctx, { includeSelection: false }),
            dest: {
                location: cloneLocation(dlgRes.destLocation),
                fileName: dlgRes.fileName,
                overwrite: Boolean(dlgRes.overwrite)
            },
            expectedDestGeneration: _tmpvFindExpectedGeneration(dlgRes.destLocation, ctx.pane),
            sourcePaneId: ctx.pane ? ctx.pane.id : null
        });
        const swapOutcome = await _tmpvHandleSwapLocked(res, ctx.pane);
        if (swapOutcome === 'cancelled') {
            return false;
        }
        if (swapOutcome === 'savedCopy') {
            return true;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : dlgRes.fileName;
        if (ctx.isDocked && locationsEqual(dlgRes.destLocation, ctx.destLocation)) {
            const curLoose = _tmpvLooseKey(ctx.destLocation, ctx.fileName);
            ctx.rebindInProgress = true;
            _tmpvPendingRebind.set(curLoose, ctx);
            try {
                await _tmpvReloadMatchingPanes(dlgRes.destLocation, null);
            } finally {
                _tmpvPendingRebind.delete(curLoose);
                ctx.rebindInProgress = false;
                _tmpvReleaseUnboundSession(ctx);
            }
        } else {
            await _tmpvReloadMatchingPanes(dlgRes.destLocation, null);
        }
        showNotification(t('tmpv_exported_png_toast', { name: savedName }), 'success', 3200);
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_export_error'), 'error', 5000);
        return false;
    }
}

/* ==========================================================================
   SURFACE HTML BUILDERS & LIVE SYNC
   ========================================================================== */

function _tmpvBuildLandOptionsHtml() {
    const opts = [`<option value="" hidden>${escapeHtml(t('tmpv_mixed_opt'))}</option>`];
    for (let i = 0; i < _TMPV_LAND_TYPES.length; i++) {
        const lt = _TMPV_LAND_TYPES[i];
        opts.push(`<option value="${lt.id}">${lt.id} — ${escapeHtml(t(lt.key))}</option>`);
    }
    return opts.join('');
}

function _tmpvBuildZPresetOptionsHtml(currentPreset) {
    return _TMPV_Z_PRESETS.map((p) => {
        const sel = p.id === currentPreset ? ' selected' : '';
        return `<option value="${p.id}"${sel}>${escapeHtml(t(p.labelKey))}</option>`;
    }).join('');
}

function _tmpvBuildLandLegendHtml() {
    return _TMPV_LAND_TYPES.map((lt) =>
        `<span class="tmpv-land-chip"><span class="tmpv-land-dot" style="background:${lt.color};"></span><span>${lt.id}:${escapeHtml(t(lt.key))}</span></span>`
    ).join('');
}

function _tmpvBuildRampButtonsHtml() {
    const parts = [];
    for (let r = 0; r <= 20; r++) {
        const label = _tmpvRampName(r);
        parts.push(
            `<button type="button" class="tmpv-ramp-btn" data-tmpv-ramp="${r}" data-tooltip="${escapeHtml(t('tt_tmpv_ramp_btn', { id: r, name: label }))}">${_tmpvBuildRampSvg(r)}<span>${r}</span></button>`
        );
    }
    return parts.join('');
}

function _tmpvGridStyleLabel(gridStyle) {
    if (gridStyle === 'light') return t('tmpv_grid_light');
    if (gridStyle === 'dark') return t('tmpv_grid_dark');
    return t('tmpv_grid_none');
}

function _tmpvBuildModeOptionsHtml(ctx) {
    return _TMPV_VIEW_MODES.map((m) => {
        const disabled = !_tmpvIsModeAllowedForDoc(ctx, m.id);
        return `<option value="${m.id}"${ctx.viewMode === m.id ? ' selected' : ''}${disabled ? ' disabled' : ''}>${escapeHtml(t(m.labelKey))}</option>`;
    }).join('');
}

function _tmpvIsCustomIso(info) {
    return Boolean(info && String(info.variant || '').toLowerCase() === 'custom');
}

function _tmpvGameTypeForInfo(info) {
    if (!info) return 'ra2';
    const v = String(info.variant || '').toLowerCase();
    const bw = Number(info.blockWidth) || 0;
    if (v === 'ts' || bw === 48) return 'ts';
    if (v === 'custom' && bw > 0 && (bw % 48) === 0 && (bw % 60) !== 0) return 'ts';
    return 'ra2';
}

function _tmpvDefaultZRangeForInfo(info) {
    const bw = Number(info && info.blockWidth) || 0;
    const bh = Number(info && info.blockHeight) || 0;
    if (bw === 48 && bh === 24) return { min: 13, max: 24 };
    if (bw === 60 && bh === 30) return { min: 15, max: 30 };
    if (bh > 0) {
        return {
            min: Math.min(254, Math.floor(bh / 2)),
            max: Math.min(254, Math.max(1, bh - 1))
        };
    }
    return _tmpvGameTypeForInfo(info) === 'ts' ? { min: 13, max: 24 } : { min: 15, max: 30 };
}

function _tmpvDefaultProceduralMaxZ(info) {
    const bh = Number(info && info.blockHeight) || 30;
    return Math.min(254, Math.max(1, bh - 1));
}

const _TMPV_DYN_CELL_Z_PREV_CACHE = new Map();

function _tmpvBuildDynamicCellZPreviewUri(bw, bh, id) {
    const safeBw = Math.max(4, Number(bw) || 60);
    const safeBh = Math.max(2, Number(bh) || 30);
    const isHalf = Number(id) === 22;
    const key = `${safeBw}x${safeBh}:${isHalf ? 22 : 21}`;
    const cached = _TMPV_DYN_CELL_Z_PREV_CACHE.get(key);
    if (cached) return cached;

    const pw = safeBw <= 60 ? safeBw : 60;
    const ph = Math.max(2, Math.floor(pw / 2));
    const halfW = Math.floor(pw / 2);
    const halfH = Math.floor(ph / 2);
    const cv = document.createElement('canvas');
    cv.width = pw;
    cv.height = ph;
    const g = cv.getContext('2d');
    if (!g) return '';
    const img = g.createImageData(pw, ph);
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
        data[i + 3] = 255;
    }
    const lastRow = Math.max(1, ph - 2);
    for (let row = 0; row < ph; row++) {
        const ry = row < halfH ? row : (ph - 2 - row);
        if (ry < 0) continue;
        const xOff = halfW - (ry + 1) * 2;
        const rowW = (ry + 1) * 4;
        let zVal;
        const maxCellZ = Math.min(254, Math.max(1, safeBh - 1));
        if (safeBh <= 2) {
            zVal = 1;
        } else {
            const mappedRow = Math.round((row * Math.max(1, safeBh - 2)) / lastRow);
            const full = Math.max(0, Math.min(maxCellZ, maxCellZ - mappedRow));
            zVal = isHalf ? Math.min(full, Math.min(254, Math.floor(safeBh / 2))) : full;
        }
        const gray = Math.round((zVal * 255) / maxCellZ);
        for (let j = 0; j < rowW; j++) {
            const x = xOff + j;
            if (x < 0 || x >= pw) continue;
            const off = (row * pw + x) * 4;
            data[off] = gray;
            data[off + 1] = gray;
            data[off + 2] = gray;
            data[off + 3] = 255;
        }
    }
    g.putImageData(img, 0, 0);
    const uri = cv.toDataURL('image/png');
    if (_TMPV_DYN_CELL_Z_PREV_CACHE.size > 32) _TMPV_DYN_CELL_Z_PREV_CACHE.clear();
    _TMPV_DYN_CELL_Z_PREV_CACHE.set(key, uri);
    return uri;
}

function _tmpvHexByte2(v) {
    return `#${(Math.max(0, Math.min(255, Math.round(Number(v) || 0)))).toString(16).toUpperCase().padStart(2, '0')}`;
}

function _tmpvComputeIsoCellZRow(row, bh, isHalf) {
    const safeBh = Math.max(2, Number(bh) || 30);
    const maxZ = Math.min(255, Math.max(0, safeBh - 1));
    const full = Math.max(0, maxZ - row);
    return isHalf ? Math.min(full, Math.min(255, Math.floor(safeBh / 2))) : full;
}

function _tmpvEvalZPresetByte(preset, u, v, minVal, maxVal, invert) {
    const key = String(preset || '').trim().toLowerCase();
    if (key === 'clear_void') return 255;
    const ca = Math.max(0, Math.min(254, Math.round(Number(minVal) || 0)));
    const cb = Math.max(0, Math.min(254, Math.round(Number(maxVal) || 0)));
    const lo = Math.min(ca, cb);
    const hi = Math.max(ca, cb);
    let tVal = 0;
    if (key === 'flat') {
        tVal = 0;
    } else if (key === 'slope_n' || key === 'cell_full') {
        tVal = 1 - v;
    } else if (key === 'cell_half') {
        tVal = Math.min(1 - v, 0.5);
    } else if (key === 'slope_s') {
        tVal = v;
    } else if (key === 'slope_w') {
        tVal = 1 - u;
    } else if (key === 'slope_e') {
        tVal = u;
    } else if (key === 'slope_nw') {
        tVal = 1 - 0.5 * (u + v);
    } else if (key === 'slope_ne') {
        tVal = 0.5 * (u + (1 - v));
    } else if (key === 'slope_se') {
        tVal = 0.5 * (u + v);
    } else if (key === 'slope_sw') {
        tVal = 0.5 * ((1 - u) + v);
    } else if (key === 'peak') {
        tVal = Math.max(0, Math.min(1, 1 - (Math.abs(u - 0.5) + Math.abs(v - 0.5))));
    } else if (key === 'valley') {
        tVal = Math.max(0, Math.min(1, Math.abs(u - 0.5) + Math.abs(v - 0.5)));
    } else if (key === 'cone') {
        tVal = Math.max(0, Math.min(1, 1 - Math.hypot(u - 0.5, v - 0.5) * 2));
    } else if (key === 'cliff_left') {
        tVal = Math.max(0, Math.min(1, 1 - Math.max(0, Math.min(1, (u - 0.35) / 0.3))));
    } else if (key === 'cliff_right') {
        tVal = Math.max(0, Math.min(1, (u - 0.35) / 0.3));
    } else if (key === 'mirror_peak') {
        tVal = Math.max(0, Math.min(1, 1 - 2 * Math.abs(u - 0.5)));
    } else if (key === 'mirror_valley') {
        tVal = Math.max(0, Math.min(1, 2 * Math.abs(u - 0.5)));
    }
    if (invert) tVal = 1 - tVal;
    const clampedT = Math.max(0, Math.min(1, tVal));
    return Math.max(0, Math.min(254, Math.round(lo + (hi - lo) * clampedT)));
}

function _tmpvEvalExtraZModeByte(mode, px, py, ew, eh, minVal, maxVal, relExtraOffsetX, bw, bh) {
    const key = String(mode || '').trim().toLowerCase();
    const safeBw = Math.max(4, Number(bw) || 60);
    const safeBh = Math.max(2, Number(bh) || 30);
    if (key === 'canonical_face') {
        const maxRelX = Math.max(0, safeBw - 1);
        const relX = px + relExtraOffsetX;
        const clampedX = Math.max(0, Math.min(maxRelX, relX));
        const edgeDist = Math.min(clampedX, maxRelX - clampedX);
        return Math.max(0, Math.min(254, Math.floor(safeBh / 2) + Math.floor(edgeDist / 2)));
    }
    const ca = Math.max(0, Math.min(254, Math.round(Number(minVal) || 0)));
    const cb = Math.max(0, Math.min(254, Math.round(Number(maxVal) || 0)));
    const lo = Math.min(ca, cb);
    const hi = Math.max(ca, cb);
    const wDenom = ew > 1 ? (ew - 1) : 0;
    const hDenom = eh > 1 ? (eh - 1) : 0;
    const midX = wDenom * 0.5;
    const midY = hDenom * 0.5;
    let factor = 0;
    if (key === 'vdown') {
        factor = hDenom > 0 ? py / hDenom : 0;
    } else if (key === 'vup') {
        factor = hDenom > 0 ? 1 - (py / hDenom) : 0;
    } else if (key === 'hright') {
        factor = wDenom > 0 ? px / wDenom : 0;
    } else if (key === 'hleft') {
        factor = wDenom > 0 ? 1 - (px / wDenom) : 0;
    } else if (key === 'mirrorv') {
        factor = midY > 0 ? Math.min(1, Math.abs(py - midY) / midY) : 0;
    } else if (key === 'mirrorv_inv') {
        factor = midY > 0 ? Math.max(0, Math.min(1, 1 - Math.abs(py - midY) / midY)) : 0;
    } else if (key === 'mirrorh') {
        factor = midX > 0 ? Math.min(1, Math.abs(px - midX) / midX) : 0;
    } else if (key === 'mirrorh_inv') {
        factor = midX > 0 ? Math.max(0, Math.min(1, 1 - Math.abs(px - midX) / midX)) : 0;
    }
    const curved = Math.pow(Math.max(0, Math.min(1, factor)), 0.9);
    return Math.max(lo, Math.min(hi, Math.floor(lo + curved * (hi - lo))));
}

function _tmpvMapPreviewZColor(z, x, y, ctx, cellDenom, refMax, outRgb) {
    const mode = (ctx && ctx.viewMode) || 'normal';
    if (z === 255) {
        if (mode === 'zdata') {
            outRgb[0] = 0;
            outRgb[1] = 0;
            outRgb[2] = 0;
            return;
        }
        if (mode === 'depth_audit' && ctx.depthAudit && ctx.depthAudit.subMode === 'seams') {
            outRgb[0] = 148;
            outRgb[1] = 86;
            outRgb[2] = 232;
            return;
        }
        const chk = (((x >> 1) + (y >> 1)) & 1) === 0;
        outRgb[0] = chk ? 132 : 64;
        outRgb[1] = 22;
        outRgb[2] = chk ? 110 : 54;
        return;
    }
    if (mode === 'zdata') {
        if (z < 32) {
            const g = Math.floor((z * 255 + 15) / 31);
            outRgb[0] = g;
            outRgb[1] = g;
            outRgb[2] = g;
        } else {
            outRgb[0] = 255;
            outRgb[1] = 0;
            outRgb[2] = 0;
        }
        return;
    }
    if (mode === 'depth_audit' && ctx.depthAudit) {
        const scale = ctx.depthAudit.scale || 'cell';
        if (scale === 'literal') {
            outRgb[0] = z;
            outRgb[1] = z;
            outRgb[2] = z;
            return;
        }
        if (scale === 'heat') {
            _tmpvAuditHeatColor(z / Math.max(1, refMax), outRgb);
            return;
        }
        if (scale === 'auto') {
            const v = Math.round(Math.max(0, Math.min(1, z / Math.max(1, refMax))) * 255);
            outRgb[0] = v;
            outRgb[1] = v;
            outRgb[2] = v;
            return;
        }
        if (z <= cellDenom) {
            const v = Math.round((z / Math.max(1, cellDenom)) * 255);
            outRgb[0] = v;
            outRgb[1] = v;
            outRgb[2] = v;
        } else {
            const over = Math.min(1, (z - cellDenom) / Math.max(1, 255 - cellDenom));
            outRgb[0] = Math.round(165 - over * 75);
            outRgb[1] = Math.round(215 - over * 35);
            outRgb[2] = 255;
        }
        return;
    }
    const denom = Math.max(1, cellDenom, refMax);
    const v = Math.round(Math.max(0, Math.min(1, z / denom)) * 255);
    outRgb[0] = v;
    outRgb[1] = v;
    outRgb[2] = v;
}

function _tmpvRenderZPreviewOverlay(surface, ctx) {
    const d = surface && surface.dom;
    if (!d || !d.zpreviewLayer) return;
    const layer = d.zpreviewLayer;
    const zp = ctx && ctx.zPreview;
    const cw = ctx ? (ctx.compositeWidth || 0) : 0;
    const ch = ctx ? (ctx.compositeHeight || 0) : 0;
    if (!zp || !zp.active || !ctx.info || cw <= 0 || ch <= 0) {
        layer.hidden = true;
        return;
    }

    const bw = Math.max(4, Number(ctx.info.blockWidth) || 60);
    const bh = Math.max(2, Number(ctx.info.blockHeight) || 30);
    const halfW = Math.floor(bw / 2);
    const halfH = Math.floor(bh / 2);
    const cellDenom = Math.max(1, bh - 1);
    const uDenom = Math.max(1, bw - 1);
    const vDenom = Math.max(1, bh - 2);
    const flat = Boolean(!ctx.isClassicReadOnly && ctx.flatCells);
    const iso = (ctx.isolateSelected && ctx.selectedSlot !== null && ctx.selectedSlot >= 0)
        ? ctx.selectedSlot
        : null;
    const { originX, originY } = _tmpvComputeProjectedOrigin(ctx);

    const hasPick = Boolean(ctx.pickBuffer && ctx.pickBuffer.width === cw && ctx.pickBuffer.height === ch);
    const hasAudit = Boolean(ctx.depthAudit && ctx.depthAudit.dv && ctx.depthAudit.width === cw && ctx.depthAudit.height === ch);
    const pickDv = hasPick ? ctx.pickBuffer.dv : null;
    const auditDv = hasAudit ? ctx.depthAudit.dv : null;

    if (layer.width !== cw || layer.height !== ch) {
        layer.width = cw;
        layer.height = ch;
    }
    const g = layer.getContext('2d');
    if (!g) {
        layer.hidden = true;
        return;
    }
    const img = g.createImageData(cw, ch);
    const dst = img.data;
    const rgb = [0, 0, 0];
    let paintedAny = false;

    const isExtraPixelOpaque = (slot, cx, cy, exLocal, eyLocal, ew, eh, thumbRec) => {
        if (hasAudit) {
            const aOff = 20 + (cy * cw + cx) * 16;
            const aSt = auditDv.getUint8(aOff);
            const aSlot = auditDv.getUint16(aOff + 2, true);
            if (aSlot === slot && (aSt & _TMPV_AUDIT_HAS_EXTRA_PX) !== 0) return true;
        }
        if (hasPick) {
            const pOff = 8 + (cy * cw + cx) * 5;
            const pSlot = pickDv.getInt16(pOff, true);
            const pLayer = pickDv.getUint8(pOff + 2);
            if (pSlot === slot && pLayer === 2) return true;
            if (pLayer === 0) return false;
            if (pSlot === slot && pLayer === 1) return false;
        }
        if (thumbRec && thumbRec.w > 0 && thumbRec.h > 0 && thumbRec.rgba) {
            const tx = Math.min(thumbRec.w - 1, Math.max(0, Math.floor((exLocal * thumbRec.w) / Math.max(1, ew))));
            const ty = Math.min(thumbRec.h - 1, Math.max(0, Math.floor((eyLocal * thumbRec.h) / Math.max(1, eh))));
            return thumbRec.rgba[(ty * thumbRec.w + tx) * 4 + 3] > 0;
        }
        return true;
    };

    const canPaintBasePixel = (slot, cx, cy, previewExtraForSlot) => {
        if (!hasPick) return true;
        const pOff = 8 + (cy * cw + cx) * 5;
        const pSlot = pickDv.getInt16(pOff, true);
        const pLayer = pickDv.getUint8(pOff + 2);
        if (pLayer === 0) return true;
        if (pSlot !== slot) return false;
        if (pLayer === 2 && !previewExtraForSlot) return false;
        return true;
    };

    const refMax = Math.max(cellDenom, Number(zp.maxZ) || 0, 31);

    if (zp.kind === 'procedural') {
        const targets = _tmpvBuildSelectedParts(ctx);
        for (let i = 0; i < targets.length; i++) {
            const tgt = targets[i];
            if (iso !== null && tgt.slot !== iso) continue;
            const tile = _tmpvFindTile(ctx, tgt.slot);
            if (!tile || !tile.present) continue;
            const elev = flat ? 0 : (Number(tile.height) || 0) * halfH;
            const doBase = tgt.part === 'base' || tgt.part === 'both';
            const doExtra = Boolean((tgt.part === 'extra' || tgt.part === 'both') && ctx.showExtra && tile.hasExtra);

            if (doBase) {
                const bx = (Number(tile.x) || 0) - originX;
                const by = ((Number(tile.y) || 0) - elev) - originY;
                for (let row = 0; row < bh; row++) {
                    const ry = row < halfH ? row : (bh - 2 - row);
                    if (ry < 0) continue;
                    const cy = by + row;
                    if (cy < 0 || cy >= ch) continue;
                    const xOff = halfW - (ry + 1) * 2;
                    const rowW = (ry + 1) * 4;
                    const v = Math.max(0, Math.min(1, row / vDenom));
                    for (let j = 0; j < rowW; j++) {
                        const lx = xOff + j;
                        const cx = bx + lx;
                        if (cx < 0 || cx >= cw) continue;
                        if (!canPaintBasePixel(tgt.slot, cx, cy, doExtra)) continue;
                        const u = Math.max(0, Math.min(1, lx / uDenom));
                        const z = _tmpvEvalZPresetByte(zp.preset, u, v, zp.minZ, zp.maxZ, zp.invert);
                        _tmpvMapPreviewZColor(z, cx, cy, ctx, cellDenom, refMax, rgb);
                        const dOff = (cy * cw + cx) * 4;
                        dst[dOff] = rgb[0];
                        dst[dOff + 1] = rgb[1];
                        dst[dOff + 2] = rgb[2];
                        dst[dOff + 3] = 255;
                        paintedAny = true;
                    }
                }
            }

            if (doExtra) {
                const ew = Number(tile.extraWidth) || 0;
                const eh = Number(tile.extraHeight) || 0;
                if (ew > 0 && eh > 0) {
                    const ex = (Number(tile.extraX) || 0) - originX;
                    const ey = ((Number(tile.extraY) || 0) - elev) - originY;
                    const euDenom = Math.max(1, ew - 1);
                    const evDenom = Math.max(1, eh - 1);
                    const thumbRec = ctx.thumbMap ? ctx.thumbMap.get(`${tgt.slot}:2`) : null;
                    for (let py = 0; py < eh; py++) {
                        const cy = ey + py;
                        if (cy < 0 || cy >= ch) continue;
                        const v = Math.max(0, Math.min(1, py / evDenom));
                        for (let px = 0; px < ew; px++) {
                            const cx = ex + px;
                            if (cx < 0 || cx >= cw) continue;
                            if (!isExtraPixelOpaque(tgt.slot, cx, cy, px, py, ew, eh, thumbRec)) continue;
                            const u = Math.max(0, Math.min(1, px / euDenom));
                            const z = _tmpvEvalZPresetByte(zp.preset, u, v, zp.minZ, zp.maxZ, zp.invert);
                            _tmpvMapPreviewZColor(z, cx, cy, ctx, cellDenom, refMax, rgb);
                            const dOff = (cy * cw + cx) * 4;
                            dst[dOff] = rgb[0];
                            dst[dOff + 1] = rgb[1];
                            dst[dOff + 2] = rgb[2];
                            dst[dOff + 3] = 255;
                            paintedAny = true;
                        }
                    }
                }
            }
        }
    } else if (zp.kind === 'extra_image' && ctx.showExtra) {
        const slots = _tmpvSelectedSlots(ctx);
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i];
            if (iso !== null && slot !== iso) continue;
            const tile = _tmpvFindTile(ctx, slot);
            if (!tile || !tile.present || !tile.hasExtra) continue;
            const ew = Number(tile.extraWidth) || 0;
            const eh = Number(tile.extraHeight) || 0;
            if (ew <= 0 || eh <= 0) continue;
            const elev = flat ? 0 : (Number(tile.height) || 0) * halfH;
            const ex = (Number(tile.extraX) || 0) - originX;
            const ey = ((Number(tile.extraY) || 0) - elev) - originY;
            const relOffX = (Number(tile.extraX) || 0) - (Number(tile.x) || 0);
            const thumbRec = ctx.thumbMap ? ctx.thumbMap.get(`${slot}:2`) : null;
            for (let py = 0; py < eh; py++) {
                const cy = ey + py;
                if (cy < 0 || cy >= ch) continue;
                for (let px = 0; px < ew; px++) {
                    const cx = ex + px;
                    if (cx < 0 || cx >= cw) continue;
                    if (!isExtraPixelOpaque(slot, cx, cy, px, py, ew, eh, thumbRec)) continue;
                    const z = _tmpvEvalExtraZModeByte(zp.mode, px, py, ew, eh, zp.minZ, zp.maxZ, relOffX, bw, bh);
                    _tmpvMapPreviewZColor(z, cx, cy, ctx, cellDenom, refMax, rgb);
                    const dOff = (cy * cw + cx) * 4;
                    dst[dOff] = rgb[0];
                    dst[dOff + 1] = rgb[1];
                    dst[dOff + 2] = rgb[2];
                    dst[dOff + 3] = 255;
                    paintedAny = true;
                }
            }
        }
    } else if (zp.kind === 'predef') {
        const slots = _tmpvSelectedSlots(ctx);
        const isBase = zp.target !== 'extra';
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i];
            if (iso !== null && slot !== iso) continue;
            const tile = _tmpvFindTile(ctx, slot);
            if (!tile || !tile.present) continue;
            const elev = flat ? 0 : (Number(tile.height) || 0) * halfH;
            if (isBase) {
                const bx = (Number(tile.x) || 0) - originX;
                const by = ((Number(tile.y) || 0) - elev) - originY;
                for (let row = 0; row < bh; row++) {
                    const ry = row < halfH ? row : (bh - 2 - row);
                    if (ry < 0) continue;
                    const cy = by + row;
                    if (cy < 0 || cy >= ch) continue;
                    const xOff = halfW - (ry + 1) * 2;
                    const rowW = (ry + 1) * 4;
                    for (let j = 0; j < rowW; j++) {
                        const lx = xOff + j;
                        const cx = bx + lx;
                        if (cx < 0 || cx >= cw) continue;
                        if (!canPaintBasePixel(slot, cx, cy, false)) continue;
                        let z = 0;
                        if (zp.dynamicMode === 'cell_full' || zp.dynamicMode === 'cell_half') {
                            z = _tmpvComputeIsoCellZRow(row, bh, zp.dynamicMode === 'cell_half');
                        } else if (zp.decoded && zp.decoded.width === bw && zp.decoded.height === bh) {
                            z = zp.decoded.data[row * bw + lx];
                        } else {
                            continue;
                        }
                        _tmpvMapPreviewZColor(z, cx, cy, ctx, cellDenom, refMax, rgb);
                        const dOff = (cy * cw + cx) * 4;
                        dst[dOff] = rgb[0];
                        dst[dOff + 1] = rgb[1];
                        dst[dOff + 2] = rgb[2];
                        dst[dOff + 3] = 255;
                        paintedAny = true;
                    }
                }
            } else if (ctx.showExtra && zp.decoded && zp.decoded.width > 0 && zp.decoded.height > 0) {
                const ew = zp.decoded.width;
                const eh = zp.decoded.height;
                const ex = (tile.hasExtra ? (Number(tile.extraX) || 0) : (Number(tile.x) || 0)) - originX;
                const ey = ((tile.hasExtra ? (Number(tile.extraY) || 0) : (Number(tile.y) || 0)) - elev) - originY;
                for (let py = 0; py < eh; py++) {
                    const cy = ey + py;
                    if (cy < 0 || cy >= ch) continue;
                    for (let px = 0; px < ew; px++) {
                        const cx = ex + px;
                        if (cx < 0 || cx >= cw) continue;
                        const z = zp.decoded.data[py * ew + px];
                        if (z === 255) continue;
                        _tmpvMapPreviewZColor(z, cx, cy, ctx, cellDenom, refMax, rgb);
                        const dOff = (cy * cw + cx) * 4;
                        dst[dOff] = rgb[0];
                        dst[dOff + 1] = rgb[1];
                        dst[dOff + 2] = rgb[2];
                        dst[dOff + 3] = 255;
                        paintedAny = true;
                    }
                }
            }
        }
    }

    if (!paintedAny) {
        layer.hidden = true;
        return;
    }
    g.putImageData(img, 0, 0);
    const opaqueMode = ctx.viewMode === 'zdata' || ctx.viewMode === 'depth_audit';
    layer.style.opacity = opaqueMode ? '1' : '0.84';
    layer.hidden = false;
}

function _tmpvRenderAllZPreviewOverlays(ctx) {
    if (!ctx || ctx.disposed) return;
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvRenderZPreviewOverlay(surfaces[i], ctx);
    }
}

function _tmpvClearZPreview(ctx) {
    if (!ctx) return;
    if (!ctx.zPreview) return;
    ctx.zPreview = null;
    _tmpvRenderAllZPreviewOverlays(ctx);
}

function _tmpvFocusSurfaceRoot(ctx) {
    if (!ctx || ctx.disposed) return;
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        const r = surfaces[i] && surfaces[i].dom && surfaces[i].dom.root;
        if (r && r.isConnected && r.offsetParent !== null) {
            try { r.focus({ preventScroll: true }); } catch (_) {}
            return;
        }
    }
}

function _tmpvNotifyZToolPopover(ctx) {
    if (!ctx || !_tmpvZToolPopEl || _tmpvZToolPopOwnerCtx !== ctx) return;
    const undoBtn = _tmpvZToolPopEl.querySelector('[data-tmpv-pop-undo]');
    if (undoBtn) {
        undoBtn.disabled = Boolean(ctx.saving || _tmpvIsReadOnly(ctx) || !ctx.canUndo);
    }
    if (typeof _tmpvZToolPopRefreshFn === 'function') {
        try {
            _tmpvZToolPopRefreshFn();
        } catch (_) {}
    }
}

function _tmpvPositionFixedPopover(popEl, anchorEl, minW = 200) {
    if (!popEl || !anchorEl) return;
    const rect = typeof anchorEl.getBoundingClientRect === 'function'
        ? anchorEl.getBoundingClientRect()
        : { left: Number(anchorEl.x) || 8, top: Number(anchorEl.y) || 8, bottom: Number(anchorEl.y) || 8 };
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    popEl.style.left = '0px';
    popEl.style.top = '0px';
    popEl.style.visibility = 'hidden';
    const pw = Math.max(minW, popEl.offsetWidth || minW);
    const ph = popEl.offsetHeight || 220;
    let left = rect.left;
    if (left + pw > vw - 8) left = Math.max(8, vw - pw - 8);
    let top = rect.bottom + 4;
    if (top + ph > vh - 8) {
        const above = rect.top - ph - 4;
        top = above >= 8 ? above : Math.max(8, vh - ph - 8);
    }
    popEl.style.left = `${Math.round(left)}px`;
    popEl.style.top = `${Math.round(top)}px`;
    popEl.style.visibility = '';
}

function _tmpvClampZToolPosition(popEl) {
    if (!popEl) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const pw = popEl.offsetWidth || 300;
    const ph = popEl.offsetHeight || 220;
    const curL = Number.parseFloat(popEl.style.left) || 8;
    const curT = Number.parseFloat(popEl.style.top) || 8;
    const nextL = Math.max(8, Math.min(Math.max(8, vw - pw - 8), curL));
    const nextT = Math.max(8, Math.min(Math.max(8, vh - ph - 8), curT));
    popEl.style.left = `${Math.round(nextL)}px`;
    popEl.style.top = `${Math.round(nextT)}px`;
}

function _tmpvPositionZToolPopover(popEl, ctx, kind, fallbackAnchor, minW = 290) {
    if (!popEl) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    popEl.style.left = '0px';
    popEl.style.top = '0px';
    popEl.style.visibility = 'hidden';
    const pw = Math.max(minW, popEl.offsetWidth || minW);
    const ph = popEl.offsetHeight || 240;

    let left = 12;
    let top = 48;
    const saved = kind ? _tmpvZToolLastPos.get(kind) : null;
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        left = saved.left;
        top = saved.top;
    } else {
        const stageEl = ctx && ctx.inlineSurface && ctx.inlineSurface.dom && ctx.inlineSurface.dom.stage;
        const stRect = stageEl && typeof stageEl.getBoundingClientRect === 'function'
            ? stageEl.getBoundingClientRect()
            : null;
        if (stRect && stRect.width > 0 && stRect.height > 0) {
            const margin = 12;
            const fitsLeft = (stRect.left - pw - margin) >= 8;
            const fitsRight = (stRect.right + margin + pw) <= (vw - 8);
            top = Math.max(8, Math.min(vh - ph - 8, stRect.top));
            if (ctx && ctx.isPip && fitsRight) {
                left = stRect.right + margin;
            } else if (fitsLeft) {
                left = stRect.left - pw - margin;
            } else if (fitsRight) {
                left = stRect.right + margin;
            } else {
                left = vw - pw - margin;
                top = Math.max(8, Math.min(vh - ph - 8, stRect.bottom - ph));
            }
        } else if (fallbackAnchor && typeof fallbackAnchor.getBoundingClientRect === 'function') {
            const r = fallbackAnchor.getBoundingClientRect();
            left = r.left;
            top = r.bottom + 6;
        } else {
            left = vw - pw - 14;
            top = 56;
        }
    }

    left = Math.max(8, Math.min(Math.max(8, vw - pw - 8), left));
    top = Math.max(8, Math.min(Math.max(8, vh - ph - 8), top));
    popEl.style.left = `${Math.round(left)}px`;
    popEl.style.top = `${Math.round(top)}px`;
    popEl.style.visibility = '';
}

function _tmpvBindDraggableZToolHeader(popEl, kind) {
    if (!popEl) return;
    const hdr = popEl.querySelector('[data-tmpv-zpop-drag]');
    const closeBtn = popEl.querySelector('[data-tmpv-zpop-close]');
    if (closeBtn) {
        closeBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _tmpvCloseFloatPopovers(null, 'ztool');
        });
    }
    if (!hdr) return;

    let dragPtrId = null;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;

    const endDrag = (e) => {
        if (dragPtrId === null || (e && e.pointerId !== dragPtrId)) return;
        const pid = dragPtrId;
        dragPtrId = null;
        popEl.classList.remove('is-dragging');
        try {
            if (hdr.hasPointerCapture(pid)) hdr.releasePointerCapture(pid);
        } catch (_) {}
    };

    hdr.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest('[data-tmpv-zpop-close]')) return;
        e.preventDefault();
        const rect = popEl.getBoundingClientRect();
        dragPtrId = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        startLeft = rect.left;
        startTop = rect.top;
        popEl.classList.add('is-dragging');
        try {
            hdr.setPointerCapture(e.pointerId);
        } catch (_) {}
    });

    hdr.addEventListener('pointermove', (e) => {
        if (dragPtrId === null || e.pointerId !== dragPtrId) return;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        const pw = popEl.offsetWidth || 300;
        const ph = popEl.offsetHeight || 220;
        const nextL = Math.max(8, Math.min(Math.max(8, vw - pw - 8), startLeft + (e.clientX - startX)));
        const nextT = Math.max(8, Math.min(Math.max(8, vh - ph - 8), startTop + (e.clientY - startY)));
        popEl.style.left = `${Math.round(nextL)}px`;
        popEl.style.top = `${Math.round(nextT)}px`;
        if (kind) {
            _tmpvZToolLastPos.set(kind, { left: Math.round(nextL), top: Math.round(nextT) });
        }
    });

    hdr.addEventListener('pointerup', endDrag);
    hdr.addEventListener('pointercancel', endDrag);
    hdr.addEventListener('lostpointercapture', endDrag);
}

function _tmpvBindFloatPopGlobals() {
    if (_tmpvFloatPopGlobalsBound) return;
    _tmpvFloatPopGlobalsBound = true;
    document.addEventListener('mousedown', (e) => {
        const target = e.target;
        if (_tmpvViewPopEl && !_tmpvViewPopEl.contains(target) && (!target || !target.closest || !target.closest('[data-tmpv-view-btn]'))) {
            _tmpvCloseFloatPopovers(null, 'view');
        }
        if (_tmpvRampPopEl && !_tmpvRampPopEl.contains(target) && (!target || !target.closest || !target.closest('[data-tmpv-ramp-trigger]'))) {
            _tmpvCloseFloatPopovers(null, 'ramp');
        }
    }, true);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && (_tmpvViewPopEl || _tmpvRampPopEl || _tmpvZToolPopEl)) {
            e.preventDefault();
            e.stopPropagation();
            if (_tmpvViewPopEl || _tmpvRampPopEl) {
                _tmpvCloseFloatPopovers(null, 'view');
                _tmpvCloseFloatPopovers(null, 'ramp');
            } else {
                _tmpvCloseFloatPopovers(null, 'ztool');
            }
            return;
        }
        const ctrl = e.ctrlKey || e.metaKey;
        if (!ctrl || e.altKey) return;
        const k = String(e.key || '').toLowerCase();
        const isUndo = k === 'z' && !e.shiftKey;
        const isRedo = (k === 'y' && !e.shiftKey) || (k === 'z' && e.shiftKey);
        if (!isUndo && !isRedo) return;
        const tgt = e.target;
        const tag = tgt && tgt.tagName ? tgt.tagName.toUpperCase() : '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (tgt && tgt.isContentEditable)) return;
        if (document.querySelector('.dialog-overlay')) return;
        if (tgt && tgt.closest) {
            if (tgt.closest('.tmpv-root')) return;
            if (tgt.closest('.fnt-root, .ced-root, .csf-root, .vxl-ws, .shp-viewer, .hexed-root')) return;
        }
        const targetCtx = (_tmpvZToolPopOwnerCtx && !_tmpvZToolPopOwnerCtx.disposed)
            ? _tmpvZToolPopOwnerCtx
            : (_tmpvLastActiveCtx && !_tmpvLastActiveCtx.disposed ? _tmpvLastActiveCtx : null);
        if (!targetCtx || !targetCtx.loaded || _tmpvIsReadOnly(targetCtx)) return;
        const hasVisibleSurface = _tmpvAllSurfaces(targetCtx).some(
            (s) => Boolean(s && s.dom && s.dom.root && s.dom.root.isConnected && s.dom.root.offsetParent !== null)
        );
        if (!hasVisibleSurface) return;
        if (isUndo && targetCtx.canUndo) {
            e.preventDefault();
            e.stopPropagation();
            _tmpvUndoRedo(targetCtx, 'undo');
        } else if (isRedo && targetCtx.canRedo) {
            e.preventDefault();
            e.stopPropagation();
            _tmpvUndoRedo(targetCtx, 'redo');
        }
    }, true);
    window.addEventListener('resize', () => {
        _tmpvCloseFloatPopovers(null, 'view');
        _tmpvCloseFloatPopovers(null, 'ramp');
        if (_tmpvZToolPopEl) _tmpvClampZToolPosition(_tmpvZToolPopEl);
    });
}

function _tmpvCloseFloatPopovers(ownerFilter = null, which = 'all') {
    if ((which === 'all' || which === 'view') && _tmpvViewPopEl && (!ownerFilter || _tmpvViewPopOwnerCtx === ownerFilter)) {
        _tmpvViewPopEl.remove();
        _tmpvViewPopEl = null;
        _tmpvViewPopOwnerCtx = null;
    }
    if ((which === 'all' || which === 'ramp') && _tmpvRampPopEl && (!ownerFilter || _tmpvRampPopOwnerCtx === ownerFilter)) {
        _tmpvRampPopEl.remove();
        _tmpvRampPopEl = null;
        _tmpvRampPopOwnerCtx = null;
    }
    if ((which === 'all' || which === 'ztool') && _tmpvZToolPopEl && (!ownerFilter || _tmpvZToolPopOwnerCtx === ownerFilter)) {
        const prevOwner = _tmpvZToolPopOwnerCtx;
        _tmpvZToolPopEl.remove();
        _tmpvZToolPopEl = null;
        _tmpvZToolPopOwnerCtx = null;
        _tmpvZToolPopKind = null;
        _tmpvZToolPopRefreshFn = null;
        if (prevOwner) {
            _tmpvClearZPreview(prevOwner);
            _tmpvFocusSurfaceRoot(prevOwner);
        }
    }
}

function _tmpvOpenViewPopover(anchorEl, ctx) {
    if (!anchorEl || !ctx || ctx.disposed) return;
    if (_tmpvViewPopEl && _tmpvViewPopOwnerCtx === ctx) {
        _tmpvCloseFloatPopovers(null, 'view');
        return;
    }
    _tmpvCloseFloatPopovers(null, 'view');
    _tmpvCloseFloatPopovers(null, 'ramp');
    _tmpvClosePalettePopover(true);
    _tmpvBindFloatPopGlobals();

    const isClassic = Boolean(ctx.isClassicReadOnly);
    const hasSel = Boolean(_tmpvFindTile(ctx, ctx.selectedSlot));
    const pop = document.createElement('div');
    pop.className = 'tmpv-float-popover tmpv-view-popover';

    const bgChips = _TMPV_BG_MODES.map((bg) => (
        `<button type="button" class="tmpv-bg-btn${ctx.bgMode === bg ? ' is-active' : ''}" data-tmpv-vpop-bg="${bg}" aria-label="${bg}"><span class="tmpv-bg-swatch is-${bg}"></span></button>`
    )).join('');

    pop.innerHTML = `
        <div class="tmpv-vpop-section">
            <label class="tmpv-vpop-check${isClassic ? ' is-disabled' : ''}">
                <input type="checkbox" data-tmpv-vpop-chk="extra"${ctx.showExtra ? ' checked' : ''}${isClassic ? ' disabled' : ''}>
                <span>${escapeHtml(t('tmpv_ov_extra'))}</span>
            </label>
            <label class="tmpv-vpop-check">
                <input type="checkbox" data-tmpv-vpop-chk="pixelGrid"${ctx.pixelGrid ? ' checked' : ''}>
                <span>${escapeHtml(t('tmpv_ov_pixel_grid'))}</span>
            </label>
            <label class="tmpv-vpop-check${isClassic ? ' is-disabled' : ''}">
                <input type="checkbox" data-tmpv-vpop-chk="flat"${ctx.flatCells ? ' checked' : ''}${isClassic ? ' disabled' : ''}>
                <span>${escapeHtml(t('tmpv_ov_flat'))}</span>
            </label>
            <label class="tmpv-vpop-check${!hasSel ? ' is-disabled' : ''}">
                <input type="checkbox" data-tmpv-vpop-chk="isolate"${(ctx.isolateSelected && hasSel) ? ' checked' : ''}${!hasSel ? ' disabled' : ''}>
                <span>${escapeHtml(t('tmpv_ov_isolate'))}</span>
            </label>
            <label class="tmpv-vpop-check">
                <input type="checkbox" data-tmpv-vpop-chk="table"${ctx.tableOpen ? ' checked' : ''}>
                <span>${escapeHtml(t('tmpv_btn_table'))}</span>
            </label>
        </div>
        <div class="tmpv-vpop-sep"></div>
        <div class="tmpv-vpop-row">
            <span class="tmpv-vpop-lbl">${escapeHtml(t('tmpv_ov_game_grid'))}</span>
            <div class="tmpv-vpop-seg">
                <button type="button" class="tmpv-vpop-seg-btn${ctx.gridStyle === 'none' ? ' is-active' : ''}" data-tmpv-vpop-grid="none">${escapeHtml(t('tmpv_grid_none'))}</button>
                <button type="button" class="tmpv-vpop-seg-btn${ctx.gridStyle === 'light' ? ' is-active' : ''}" data-tmpv-vpop-grid="light">${escapeHtml(t('tmpv_grid_light'))}</button>
                <button type="button" class="tmpv-vpop-seg-btn${ctx.gridStyle === 'dark' ? ' is-active' : ''}" data-tmpv-vpop-grid="dark">${escapeHtml(t('tmpv_grid_dark'))}</button>
            </div>
        </div>
        <div class="tmpv-vpop-row">
            <span class="tmpv-vpop-lbl">${escapeHtml(t('tmpv_bg_label'))}</span>
            <div class="tmpv-vpop-bgs">${bgChips}</div>
        </div>
    `;

    pop.addEventListener('change', (e) => {
        const chk = e.target && e.target.closest ? e.target.closest('[data-tmpv-vpop-chk]') : null;
        if (!chk) return;
        const k = chk.getAttribute('data-tmpv-vpop-chk');
        const val = Boolean(chk.checked);
        let needRender = true;
        let pickChanged = false;
        if (k === 'extra') { ctx.showExtra = val; pickChanged = true; }
        else if (k === 'pixelGrid') { ctx.pixelGrid = val; needRender = false; }
        else if (k === 'flat') { ctx.flatCells = val; pickChanged = true; }
        else if (k === 'empty') { ctx.showEmpty = val; }
        else if (k === 'damaged') { ctx.showDamaged = val; }
        else if (k === 'isolate') { ctx.isolateSelected = val; pickChanged = true; }
        else if (k === 'table') { ctx.tableOpen = val; needRender = false; }
        _tmpvPersistPrefs(ctx);
        _tmpvRefreshAllChrome(ctx);
        if (needRender) {
            _tmpvRenderComposite(ctx, { refreshPick: pickChanged });
        } else {
            const all = _tmpvAllSurfaces(ctx);
            for (let i = 0; i < all.length; i++) _tmpvBlitCompositeToSurface(all[i], ctx);
        }
    });

    pop.addEventListener('click', (e) => {
        const gBtn = e.target && e.target.closest ? e.target.closest('[data-tmpv-vpop-grid]') : null;
        if (gBtn) {
            const gStyle = gBtn.getAttribute('data-tmpv-vpop-grid');
            if (_TMPV_GRID_STYLES.includes(gStyle)) {
                ctx.gridStyle = gStyle;
                pop.querySelectorAll('[data-tmpv-vpop-grid]').forEach((b) => {
                    b.classList.toggle('is-active', b.getAttribute('data-tmpv-vpop-grid') === gStyle);
                });
                _tmpvPersistPrefs(ctx);
                _tmpvRefreshAllChrome(ctx);
                _tmpvRenderComposite(ctx, { refreshPick: false });
            }
            return;
        }
        const bgBtn = e.target && e.target.closest ? e.target.closest('[data-tmpv-vpop-bg]') : null;
        if (bgBtn) {
            const bg = bgBtn.getAttribute('data-tmpv-vpop-bg');
            if (_TMPV_BG_MODES.includes(bg)) {
                ctx.bgMode = bg;
                pop.querySelectorAll('[data-tmpv-vpop-bg]').forEach((b) => {
                    b.classList.toggle('is-active', b.getAttribute('data-tmpv-vpop-bg') === bg);
                });
                _tmpvPersistPrefs(ctx);
                _tmpvRefreshAllChrome(ctx);
            }
        }
    });

    document.body.appendChild(pop);
    _tmpvViewPopEl = pop;
    _tmpvViewPopOwnerCtx = ctx;
    _tmpvPositionFixedPopover(pop, anchorEl, 224);
}

function _tmpvOpenRampPopover(anchorEl, ctx, currentRampId) {
    if (!anchorEl || !ctx || ctx.disposed || _tmpvIsReadOnly(ctx)) return;
    if (_tmpvRampPopEl && _tmpvRampPopOwnerCtx === ctx) {
        _tmpvCloseFloatPopovers(null, 'ramp');
        return;
    }
    _tmpvCloseFloatPopovers(null, 'view');
    _tmpvCloseFloatPopovers(null, 'ramp');
    _tmpvClosePalettePopover(true);
    _tmpvBindFloatPopGlobals();

    const pop = document.createElement('div');
    pop.className = 'tmpv-float-popover tmpv-ramp-popover';

    const items = [];
    for (let r = 0; r <= 20; r++) {
        const imgSrc = TMP_RAMP_IMAGES[r] || '';
        const rName = _tmpvRampName(r);
        const activeCls = (currentRampId !== null && r === currentRampId) ? ' is-active' : '';
        items.push(
            `<button type="button" class="tmpv-ramp-opt${activeCls}" data-tmpv-rpop-id="${r}">`
            + `<img src="${imgSrc}" class="tmpv-ramp-img" alt="${r}">`
            + `<span class="tmpv-ramp-opt-num">#${r}</span>`
            + `<span class="tmpv-ramp-opt-name">${escapeHtml(rName)}</span>`
            + '</button>'
        );
    }
    pop.innerHTML = `<div class="tmpv-ramp-pop-grid">${items.join('')}</div>`;

    pop.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-tmpv-rpop-id]') : null;
        if (!btn) return;
        const rampType = Math.min(20, Math.max(0, Number.parseInt(btn.getAttribute('data-tmpv-rpop-id'), 10) || 0));
        _tmpvCloseFloatPopovers(null, 'ramp');
        _tmpvApplyBatchMeta(ctx, { rampType });
    });

    document.body.appendChild(pop);
    _tmpvRampPopEl = pop;
    _tmpvRampPopOwnerCtx = ctx;
    _tmpvPositionFixedPopover(pop, anchorEl, 312);
}

function _tmpvDecodeDataUriToZData(dataUri, scaleFactor = 1) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            const srcW = img.naturalWidth || img.width || 0;
            const srcH = img.naturalHeight || img.height || 0;
            if (srcW <= 0 || srcH <= 0) {
                reject(new Error('Invalid Z-Data image dimensions'));
                return;
            }
            let w = srcW;
            let h = srcH;
            if (Number.isFinite(scaleFactor) && Math.abs(scaleFactor - 1) > 0.001) {
                let s = scaleFactor;
                const maxEdge = 1024;
                const maxPixels = 262144;
                let tw = Math.max(1, Math.round(srcW * s));
                let th = Math.max(1, Math.round(srcH * s));
                if (tw > maxEdge || th > maxEdge) {
                    const edgeRatio = Math.min(maxEdge / tw, maxEdge / th);
                    tw = Math.max(1, Math.floor(tw * edgeRatio));
                    th = Math.max(1, Math.floor(th * edgeRatio));
                }
                if (tw * th > maxPixels) {
                    const areaRatio = Math.sqrt(maxPixels / (tw * th));
                    tw = Math.max(1, Math.floor(tw * areaRatio));
                    th = Math.max(1, Math.floor(th * areaRatio));
                }
                w = tw;
                h = th;
            }
            const off = document.createElement('canvas');
            off.width = w;
            off.height = h;
            const g = off.getContext('2d');
            if (!g) {
                reject(new Error('Canvas context unavailable'));
                return;
            }
            g.clearRect(0, 0, w, h);
            g.imageSmoothingEnabled = false;
            g.drawImage(img, 0, 0, w, h);
            const px = g.getImageData(0, 0, w, h).data;
            const data = new Array(w * h);
            for (let i = 0, p = 0; i < data.length; i++, p += 4) {
                const a = px[p + 3];
                if (a < 128) {
                    data[i] = 255;
                } else {
                    data[i] = Math.max(0, Math.min(31, Math.round((px[p] * 31) / 255)));
                }
            }
            resolve({ width: w, height: h, data });
        };
        img.onerror = () => reject(new Error('Failed to decode Z-Data preset image'));
        img.src = dataUri;
    });
}

function _tmpvBuildZToolHeaderHtml(titleText, badgeText) {
    return `
        <div class="tmpv-zpop-hdr" data-tmpv-zpop-drag title="${escapeHtml(t('tmpv_zgen_drag_hint'))}">
            <span class="tmpv-zpop-grip">${_TMPV_SVG.grip}</span>
            <span class="tmpv-zpop-title">${escapeHtml(titleText)}</span>
            <span class="tmpv-badge">${escapeHtml(badgeText)}</span>
            <button type="button" class="tmpv-zpop-close" data-tmpv-zpop-close aria-label="${escapeHtml(t('dlg_btn_close'))}" title="${escapeHtml(t('dlg_btn_close'))}">${_TMPV_SVG.close}</button>
        </div>
    `;
}

function _tmpvDecodePredefCached(dataUri, scaleFactor) {
    const key = `${scaleFactor}:${dataUri.length}:${dataUri.slice(-24)}`;
    const cached = _tmpvZPreDecodedCache.get(key);
    if (cached) return Promise.resolve(cached);
    return _tmpvDecodeDataUriToZData(dataUri, scaleFactor).then((decoded) => {
        if (_tmpvZPreDecodedCache.size > 40) _tmpvZPreDecodedCache.clear();
        _tmpvZPreDecodedCache.set(key, decoded);
        return decoded;
    });
}

function _tmpvOpenPredefZPopover(anchorEl, ctx) {
    if (!ctx || ctx.disposed || !ctx.info || _tmpvIsReadOnly(ctx)) return;
    _tmpvCloseFloatPopovers();
    _tmpvClosePalettePopover(true);
    _tmpvBindFloatPopGlobals();

    const gt = _tmpvGameTypeForInfo(ctx.info);
    const isCustom = _tmpvIsCustomIso(ctx.info);
    const bw = Number(ctx.info.blockWidth) || 60;
    const bh = Number(ctx.info.blockHeight) || 30;
    const zDict = TMP_PREDEFINED_ZDATA[gt] || TMP_PREDEFINED_ZDATA.ra2;
    const badgeLabel = isCustom ? `${bw}×${bh}` : gt.toUpperCase();

    const pop = document.createElement('div');
    pop.className = 'tmpv-float-popover tmpv-zpre-popover tmpv-ztool-popover';
    pop.innerHTML = `
        ${_tmpvBuildZToolHeaderHtml(t('tmpv_zpre_title'), badgeLabel)}
        <div class="tmpv-zpop-body" data-tmpv-zpre-body></div>
        <div class="tmpv-toolbar-row" style="justify-content:space-between;align-items:center;gap:6px;padding:6px 10px 8px;border-top:1px solid rgba(74,85,104,0.45);">
            <button type="button" class="tmpv-btn" data-tmpv-pop-undo${ctx.canUndo ? '' : ' disabled'}>${ICONS.undo || ''}<span>${escapeHtml(t('tmpv_btn_undo'))}</span></button>
            <button type="button" class="tmpv-btn" data-tmpv-pop-cancel>${escapeHtml(t('dlg_btn_close'))}</button>
        </div>
    `;
    const bodyEl = pop.querySelector('[data-tmpv-zpre-body]');
    const preUndoBtn = pop.querySelector('[data-tmpv-pop-undo]');
    const preCancelBtn = pop.querySelector('[data-tmpv-pop-cancel]');
    if (preUndoBtn) preUndoBtn.addEventListener('click', () => _tmpvUndoRedo(ctx, 'undo'));
    if (preCancelBtn) preCancelBtn.addEventListener('click', () => _tmpvCloseFloatPopovers(ctx, 'ztool'));
    let hoverToken = 0;

    const rebuildBody = () => {
        if (!bodyEl || ctx.disposed) return;
        const selSlots = _tmpvSelectedSlots(ctx);
        const hasBaseSel = selSlots.length > 0 && (ctx.bondSelection || Array.from(ctx.selectedKeys).some((k) => k.endsWith(':base')));
        const hasExtraSel = selSlots.length > 0 && (ctx.bondSelection || Array.from(ctx.selectedKeys).some((k) => k.endsWith(':extra')));
        const parts = [];
        if (!hasBaseSel && !hasExtraSel) {
            parts.push(`<div class="tmpv-zpre-empty">${escapeHtml(t('tmpv_zpre_empty'))}</div>`);
        } else {
            parts.push(`<div class="tmpv-zpop-hint">${escapeHtml(t('tmpv_zimg_hover_hint'))}</div>`);
            if (hasBaseSel) {
                const btns = _TMPV_ZPRE_CELL_IDS.map((id) => {
                    const src = isCustom ? (_tmpvBuildDynamicCellZPreviewUri(bw, bh, id) || zDict[id]) : zDict[id];
                    return `<button type="button" class="tmpv-zpre-btn" data-tmpv-zpre-id="${id}" data-tmpv-zpre-target="base"><img src="${src}" alt="#${id}"><span>#${id}</span></button>`;
                }).join('');
                parts.push(`<div class="tmpv-zpre-group"><div class="tmpv-zpre-subhdr">${escapeHtml(t('tmpv_zpre_cell'))}</div><div class="tmpv-zpre-grid">${btns}</div></div>`);
            }
            if (hasExtraSel) {
                const btns = _TMPV_ZPRE_EXTRA_IDS.map((id) => (
                    `<button type="button" class="tmpv-zpre-btn" data-tmpv-zpre-id="${id}" data-tmpv-zpre-target="extra"><img src="${zDict[id]}" alt="#${id}"><span>#${id}</span></button>`
                )).join('');
                parts.push(`<div class="tmpv-zpre-group" style="margin-top:8px;"><div class="tmpv-zpre-subhdr">${escapeHtml(t('tmpv_zpre_extra'))}</div><div class="tmpv-zpre-grid">${btns}</div></div>`);
            }
        }
        bodyEl.innerHTML = parts.join('');
    };

    const previewPredefBtn = (btn) => {
        const tok = ++hoverToken;
        if (!btn) {
            _tmpvClearZPreview(ctx);
            return;
        }
        const id = Number.parseInt(btn.getAttribute('data-tmpv-zpre-id'), 10);
        const target = btn.getAttribute('data-tmpv-zpre-target') || 'base';
        if (!Number.isFinite(id)) return;
        if (target !== 'extra' && isCustom && (id === 21 || id === 22)) {
            ctx.zPreview = {
                active: true,
                kind: 'predef',
                target: 'base',
                dynamicMode: id === 22 ? 'cell_half' : 'cell_full',
                maxZ: Math.min(254, Math.max(1, bh - 1))
            };
            _tmpvRenderAllZPreviewOverlays(ctx);
            return;
        }
        const dataUri = zDict[id];
        if (!dataUri) return;
        const refBw = gt === 'ts' ? 48 : 60;
        const scaleFactor = (target === 'extra' && isCustom && bw > 0) ? (bw / refBw) : 1;
        _tmpvDecodePredefCached(dataUri, scaleFactor).then((decoded) => {
            if (ctx.disposed || tok !== hoverToken || _tmpvZToolPopEl !== pop) return;
            ctx.zPreview = {
                active: true,
                kind: 'predef',
                target,
                decoded,
                maxZ: 31
            };
            _tmpvRenderAllZPreviewOverlays(ctx);
        }).catch(() => {});
    };

    pop.addEventListener('pointerover', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-tmpv-zpre-id]') : null;
        if (btn) {
            previewPredefBtn(btn);
        } else {
            hoverToken++;
            _tmpvClearZPreview(ctx);
        }
    });
    pop.addEventListener('pointerleave', () => {
        hoverToken++;
        _tmpvClearZPreview(ctx);
    });
    pop.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-tmpv-zpre-id]') : null;
        if (!btn) return;
        const id = Number.parseInt(btn.getAttribute('data-tmpv-zpre-id'), 10);
        const target = btn.getAttribute('data-tmpv-zpre-target') || 'base';
        hoverToken++;
        _tmpvClearZPreview(ctx);
        if (Number.isFinite(id)) _tmpvApplyPredefinedZ(ctx, id, target);
    });

    rebuildBody();
    document.body.appendChild(pop);
    _tmpvZToolPopEl = pop;
    _tmpvZToolPopOwnerCtx = ctx;
    _tmpvZToolPopKind = 'predef';
    _tmpvZToolPopRefreshFn = () => {
        rebuildBody();
        if (ctx.zPreview && ctx.zPreview.active) _tmpvRenderAllZPreviewOverlays(ctx);
    };
    _tmpvBindDraggableZToolHeader(pop, 'predef');
    _tmpvPositionZToolPopover(pop, ctx, 'predef', anchorEl, 324);
}

function _tmpvRenderProceduralInlinePreview(canvasEl, ctx, preset, minVal, maxVal, invert, extraOnlyTile) {
    if (!canvasEl || !ctx || !ctx.info) return { minOut: 0, maxOut: 0, isVoid: false };
    const bw = Math.max(4, Number(ctx.info.blockWidth) || 60);
    const bh = Math.max(2, Number(ctx.info.blockHeight) || 30);
    const cellDenom = Math.max(1, bh - 1);
    const isVoid = String(preset || '').trim().toLowerCase() === 'clear_void';
    const refMax = Math.max(cellDenom, Number(minVal) || 0, Number(maxVal) || 0, 31);
    const rgb = [0, 0, 0];

    let pw = bw;
    let ph = bh;
    let drawRect = false;
    if (extraOnlyTile && extraOnlyTile.hasExtra && Number(extraOnlyTile.extraWidth) > 0 && Number(extraOnlyTile.extraHeight) > 0) {
        pw = Math.min(160, Math.max(8, Number(extraOnlyTile.extraWidth)));
        ph = Math.min(96, Math.max(8, Number(extraOnlyTile.extraHeight)));
        drawRect = true;
    }

    if (canvasEl.width !== pw || canvasEl.height !== ph) {
        canvasEl.width = pw;
        canvasEl.height = ph;
    }
    const dpr = getDevicePixelRatio();
    const maxPhysW = Math.round(192 * dpr);
    const maxPhysH = Math.round(88 * dpr);
    const ratio = Math.min(maxPhysW / pw, maxPhysH / ph);
    const scale = ratio >= 1 ? Math.max(1, Math.min(4, Math.floor(ratio))) : ratio;
    canvasEl.style.width = `${Math.max(24, Math.round(pw * scale)) / dpr}px`;
    canvasEl.style.height = `${Math.max(16, Math.round(ph * scale)) / dpr}px`;
    requestAnimationFrame(() => snapElementToPixel(canvasEl));

    const g = canvasEl.getContext('2d');
    if (!g) return { minOut: 0, maxOut: 0, isVoid };
    const img = g.createImageData(pw, ph);
    const dst = img.data;
    let minOut = 255;
    let maxOut = 0;

    if (drawRect) {
        const uDenom = Math.max(1, pw - 1);
        const vDenom = Math.max(1, ph - 1);
        for (let py = 0; py < ph; py++) {
            const v = Math.max(0, Math.min(1, py / vDenom));
            for (let px = 0; px < pw; px++) {
                const u = Math.max(0, Math.min(1, px / uDenom));
                const z = _tmpvEvalZPresetByte(preset, u, v, minVal, maxVal, invert);
                if (z < minOut) minOut = z;
                if (z > maxOut) maxOut = z;
                _tmpvMapPreviewZColor(z, px, py, ctx, cellDenom, refMax, rgb);
                const off = (py * pw + px) * 4;
                dst[off] = rgb[0];
                dst[off + 1] = rgb[1];
                dst[off + 2] = rgb[2];
                dst[off + 3] = 255;
            }
        }
    } else {
        const halfW = Math.floor(pw / 2);
        const halfH = Math.floor(ph / 2);
        const uDenom = Math.max(1, pw - 1);
        const vDenom = Math.max(1, ph - 2);
        for (let row = 0; row < ph; row++) {
            const ry = row < halfH ? row : (ph - 2 - row);
            if (ry < 0) continue;
            const xOff = halfW - (ry + 1) * 2;
            const rowW = (ry + 1) * 4;
            const v = Math.max(0, Math.min(1, row / vDenom));
            for (let j = 0; j < rowW; j++) {
                const lx = xOff + j;
                if (lx < 0 || lx >= pw) continue;
                const u = Math.max(0, Math.min(1, lx / uDenom));
                const z = _tmpvEvalZPresetByte(preset, u, v, minVal, maxVal, invert);
                if (z < minOut) minOut = z;
                if (z > maxOut) maxOut = z;
                _tmpvMapPreviewZColor(z, lx, row, ctx, cellDenom, refMax, rgb);
                const off = (row * pw + lx) * 4;
                dst[off] = rgb[0];
                dst[off + 1] = rgb[1];
                dst[off + 2] = rgb[2];
                dst[off + 3] = 255;
            }
        }
    }
    g.putImageData(img, 0, 0);
    if (minOut > maxOut) {
        minOut = 0;
        maxOut = 0;
    }
    return { minOut, maxOut, isVoid };
}

function _tmpvOpenProceduralZPopover(anchorEl, ctx) {
    if (!ctx || ctx.disposed || !ctx.info || _tmpvIsReadOnly(ctx)) return;
    _tmpvCloseFloatPopovers();
    _tmpvClosePalettePopover(true);
    _tmpvBindFloatPopGlobals();

    const bw = Number(ctx.info.blockWidth) || 60;
    const bh = Number(ctx.info.blockHeight) || 30;
    const defMax = _tmpvDefaultProceduralMaxZ(ctx.info);
    const curPreset = ctx.zgenPreset || 'slope_n';
    const minVal = _tmpvClampZ(ctx.zgenProcMin, 0);
    const maxVal = _tmpvClampZ(ctx.zgenProcMax, defMax);
    const invVal = Boolean(ctx.zgenInvert);
    const liveVal = ctx.zgenLivePreview !== false;
    ctx.zgenPreset = curPreset;
    ctx.zgenProcMin = minVal;
    ctx.zgenProcMax = maxVal;
    ctx.zgenInvert = invVal;
    ctx.zgenLivePreview = liveVal;

    const pop = document.createElement('div');
    pop.className = 'tmpv-float-popover tmpv-zimg-popover tmpv-ztool-popover';
    pop.innerHTML = `
        ${_tmpvBuildZToolHeaderHtml(t('tmpv_zgen_title'), `${bw}×${bh}`)}
        <div class="tmpv-zpop-body">
            <div class="tmpv-zgen-preview">
                <div class="tmpv-zgen-preview-stage">
                    <canvas class="tmpv-zgen-preview-canvas" data-tmpv-pop-prev-cv></canvas>
                </div>
                <div class="tmpv-zgen-preview-meta">
                    <span class="tmpv-zgen-preview-range" data-tmpv-pop-prev-range></span>
                    <span class="tmpv-zgen-preview-targets" data-tmpv-pop-prev-tgts></span>
                </div>
                <div class="tmpv-zgen-preview-warn" data-tmpv-pop-prev-warn hidden>${escapeHtml(t('tmpv_zgen_gt31_warn'))}</div>
            </div>
            <div class="tmpv-field">
                <span class="tmpv-label">${escapeHtml(t('tmpv_zgen_preset'))}</span>
                <select class="tmpv-select" data-tmpv-pop-zpreset>
                    ${_tmpvBuildZPresetOptionsHtml(curPreset)}
                </select>
            </div>
            <div class="tmpv-zgen-range">
                <label class="tmpv-field">
                    <span class="tmpv-label">${escapeHtml(t('tmpv_zgen_min'))}</span>
                    <input type="number" class="tmpv-input" data-tmpv-pop-pmin min="0" max="254" step="1" value="${minVal}">
                </label>
                <label class="tmpv-field">
                    <span class="tmpv-label">${escapeHtml(t('tmpv_zgen_max'))}</span>
                    <input type="number" class="tmpv-input" data-tmpv-pop-pmax min="0" max="254" step="1" value="${maxVal}">
                </label>
            </div>
            <div class="tmpv-zgen-checks">
                <label class="tmpv-checkbox-row">
                    <input type="checkbox" data-tmpv-pop-pinv${invVal ? ' checked' : ''}>
                    <span>${escapeHtml(t('tmpv_zgen_invert'))}</span>
                </label>
                <label class="tmpv-checkbox-row">
                    <input type="checkbox" data-tmpv-pop-plive${liveVal ? ' checked' : ''}>
                    <span>${escapeHtml(t('tmpv_zgen_live_preview'))}</span>
                </label>
            </div>
            <div class="tmpv-toolbar-row" style="justify-content:space-between;align-items:center;gap:6px;padding-top:4px;border-top:1px solid rgba(74,85,104,0.45);">
                <button type="button" class="tmpv-btn" data-tmpv-pop-undo${ctx.canUndo ? '' : ' disabled'}>${ICONS.undo || ''}<span>${escapeHtml(t('tmpv_btn_undo'))}</span></button>
                <div style="display:inline-flex;align-items:center;gap:6px;">
                    <button type="button" class="tmpv-btn" data-tmpv-pop-cancel>${escapeHtml(t('dlg_btn_cancel'))}</button>
                    <button type="button" class="tmpv-btn tmpv-btn-accent" data-tmpv-pop-papply>${escapeHtml(t('tmpv_zgen_apply'))}</button>
                </div>
            </div>
        </div>
    `;

    const prevCv = pop.querySelector('[data-tmpv-pop-prev-cv]');
    const prevRangeEl = pop.querySelector('[data-tmpv-pop-prev-range]');
    const prevTgtsEl = pop.querySelector('[data-tmpv-pop-prev-tgts]');
    const prevWarnEl = pop.querySelector('[data-tmpv-pop-prev-warn]');
    const presetSel = pop.querySelector('[data-tmpv-pop-zpreset]');
    const minIn = pop.querySelector('[data-tmpv-pop-pmin]');
    const maxIn = pop.querySelector('[data-tmpv-pop-pmax]');
    const invIn = pop.querySelector('[data-tmpv-pop-pinv]');
    const liveIn = pop.querySelector('[data-tmpv-pop-plive]');
    const undoBtn = pop.querySelector('[data-tmpv-pop-undo]');
    const cancelBtn = pop.querySelector('[data-tmpv-pop-cancel]');
    const applyBtn = pop.querySelector('[data-tmpv-pop-papply]');
    if (undoBtn) undoBtn.addEventListener('click', () => _tmpvUndoRedo(ctx, 'undo'));
    if (cancelBtn) cancelBtn.addEventListener('click', () => _tmpvCloseFloatPopovers(ctx, 'ztool'));

    let stageOverlayActive = liveVal;

    const readLiveNum = (el, fallback) => {
        if (!el) return fallback;
        const parsed = Number.parseInt(String(el.value).trim(), 10);
        if (!Number.isFinite(parsed)) return fallback;
        return Math.max(0, Math.min(254, parsed));
    };

    const refreshPreview = ({ normalizeInputs = false, activateOverlay = false } = {}) => {
        if (ctx.disposed) return;
        if (presetSel) ctx.zgenPreset = presetSel.value || 'slope_n';
        ctx.zgenProcMin = readLiveNum(minIn, ctx.zgenProcMin);
        ctx.zgenProcMax = readLiveNum(maxIn, ctx.zgenProcMax);
        if (normalizeInputs) {
            if (minIn) minIn.value = String(ctx.zgenProcMin);
            if (maxIn) maxIn.value = String(ctx.zgenProcMax);
        }
        if (invIn) ctx.zgenInvert = Boolean(invIn.checked);
        if (liveIn) ctx.zgenLivePreview = Boolean(liveIn.checked);
        if (activateOverlay) stageOverlayActive = ctx.zgenLivePreview;
        if (!ctx.zgenLivePreview) stageOverlayActive = false;

        const isVoid = ctx.zgenPreset === 'clear_void';
        if (minIn) minIn.disabled = isVoid;
        if (maxIn) maxIn.disabled = isVoid;
        if (invIn) invIn.disabled = isVoid;

        const curTargets = _tmpvBuildSelectedParts(ctx);
        if (applyBtn) applyBtn.disabled = curTargets.length === 0;

        let partCount = 0;
        let hasBaseTgt = false;
        let firstExtraTile = null;
        for (let i = 0; i < curTargets.length; i++) {
            const p = curTargets[i];
            if (p.part === 'both') {
                partCount += 2;
                hasBaseTgt = true;
            } else {
                partCount += 1;
                if (p.part === 'base') hasBaseTgt = true;
                else if (!firstExtraTile) firstExtraTile = _tmpvFindTile(ctx, p.slot);
            }
        }
        const extraOnlyTile = (!hasBaseTgt && firstExtraTile && firstExtraTile.hasExtra) ? firstExtraTile : null;
        const stats = _tmpvRenderProceduralInlinePreview(
            prevCv,
            ctx,
            ctx.zgenPreset,
            ctx.zgenProcMin,
            ctx.zgenProcMax,
            ctx.zgenInvert,
            extraOnlyTile
        );

        if (prevRangeEl) {
            if (stats.isVoid) {
                prevRangeEl.textContent = `Z: 255 (${_tmpvHexByte2(255)})`;
            } else if (stats.minOut === stats.maxOut) {
                prevRangeEl.textContent = `Z: ${stats.minOut} (${_tmpvHexByte2(stats.minOut)})`;
            } else {
                prevRangeEl.textContent = `Z: ${stats.minOut} (${_tmpvHexByte2(stats.minOut)}) – ${stats.maxOut} (${_tmpvHexByte2(stats.maxOut)})`;
            }
        }
        if (prevTgtsEl) {
            prevTgtsEl.textContent = t('tmpv_zgen_targets', { count: partCount });
        }
        if (prevWarnEl) {
            prevWarnEl.hidden = !(ctx.viewMode === 'zdata' && !stats.isVoid && stats.maxOut > 31);
        }

        if (stageOverlayActive && curTargets.length > 0) {
            ctx.zPreview = {
                active: true,
                kind: 'procedural',
                preset: ctx.zgenPreset,
                minZ: ctx.zgenProcMin,
                maxZ: ctx.zgenProcMax,
                invert: ctx.zgenInvert
            };
            _tmpvRenderAllZPreviewOverlays(ctx);
        } else {
            _tmpvClearZPreview(ctx);
        }
    };

    const onEditLive = () => refreshPreview({ normalizeInputs: false, activateOverlay: true });
    const onEditCommit = () => refreshPreview({ normalizeInputs: true, activateOverlay: true });

    if (presetSel) {
        presetSel.addEventListener('change', onEditCommit);
        presetSel.addEventListener('input', onEditLive);
    }
    if (minIn) {
        minIn.addEventListener('input', onEditLive);
        minIn.addEventListener('change', onEditCommit);
    }
    if (maxIn) {
        maxIn.addEventListener('input', onEditLive);
        maxIn.addEventListener('change', onEditCommit);
    }
    if (invIn) invIn.addEventListener('change', onEditCommit);
    if (liveIn) {
        liveIn.addEventListener('change', () => {
            ctx.zgenLivePreview = Boolean(liveIn.checked);
            stageOverlayActive = ctx.zgenLivePreview;
            refreshPreview({ normalizeInputs: false, activateOverlay: false });
        });
    }
    if (applyBtn) {
        applyBtn.addEventListener('click', async () => {
            refreshPreview({ normalizeInputs: true, activateOverlay: false });
            const curTargets = _tmpvBuildSelectedParts(ctx);
            if (curTargets.length === 0) return;
            stageOverlayActive = false;
            _tmpvClearZPreview(ctx);
            const ok = await _tmpvRunStructureOp(ctx, {
                kind: 'applyZDataPreset',
                targets: curTargets,
                preset: ctx.zgenPreset,
                minZ: ctx.zgenProcMin,
                maxZ: ctx.zgenProcMax,
                invert: ctx.zgenInvert
            }, { refreshThumbs: true });
            if (ok) {
                const pDef = _TMPV_Z_PRESETS.find((p) => p.id === ctx.zgenPreset);
                const label = pDef ? t(pDef.labelKey) : ctx.zgenPreset;
                showNotification(t('tmpv_zgen_applied', { preset: label }), 'success', 2000);
            }
        });
    }

    document.body.appendChild(pop);
    _tmpvZToolPopEl = pop;
    _tmpvZToolPopOwnerCtx = ctx;
    _tmpvZToolPopKind = 'procedural';
    _tmpvZToolPopRefreshFn = () => refreshPreview({ normalizeInputs: false, activateOverlay: false });
    refreshPreview({ normalizeInputs: true, activateOverlay: true });
    _tmpvBindDraggableZToolHeader(pop, 'procedural');
    _tmpvPositionZToolPopover(pop, ctx, 'procedural', anchorEl, 304);
}

function _tmpvRenderExtraInlinePreview(canvasEl, ctx, modeId, minVal, maxVal) {
    if (!canvasEl || !ctx || !ctx.info) return { minOut: 0, maxOut: 0 };
    const bw = Math.max(4, Number(ctx.info.blockWidth) || 60);
    const bh = Math.max(2, Number(ctx.info.blockHeight) || 30);
    const cellDenom = Math.max(1, bh - 1);
    const selSlots = _tmpvSelectedSlots(ctx);
    let sampleTile = null;
    for (let i = 0; i < selSlots.length; i++) {
        const tl = _tmpvFindTile(ctx, selSlots[i]);
        if (tl && tl.present && tl.hasExtra && Number(tl.extraWidth) > 0 && Number(tl.extraHeight) > 0) {
            sampleTile = tl;
            break;
        }
    }
    const rawW = sampleTile ? Number(sampleTile.extraWidth) : bw;
    const rawH = sampleTile ? Number(sampleTile.extraHeight) : Math.max(bh, Math.round(bw * 0.75));
    const maxW = 144;
    const maxH = 72;
    const fitRatio = Math.min(maxW / rawW, maxH / rawH, 1);
    const pw = Math.max(12, Math.round(rawW * fitRatio));
    const ph = Math.max(12, Math.round(rawH * fitRatio));
    const relOffX = sampleTile ? ((Number(sampleTile.extraX) || 0) - (Number(sampleTile.x) || 0)) : 0;
    const thumbRec = (sampleTile && ctx.thumbMap) ? ctx.thumbMap.get(`${sampleTile.slot}:2`) : null;

    if (canvasEl.width !== pw || canvasEl.height !== ph) {
        canvasEl.width = pw;
        canvasEl.height = ph;
    }
    const dpr = getDevicePixelRatio();
    const dispRatio = Math.min((180 * dpr) / pw, (74 * dpr) / ph);
    const dispScale = dispRatio >= 1 ? Math.max(1, Math.min(3, Math.floor(dispRatio))) : dispRatio;
    canvasEl.style.width = `${Math.max(24, Math.round(pw * dispScale)) / dpr}px`;
    canvasEl.style.height = `${Math.max(16, Math.round(ph * dispScale)) / dpr}px`;
    requestAnimationFrame(() => snapElementToPixel(canvasEl));

    const g = canvasEl.getContext('2d');
    if (!g) return { minOut: 0, maxOut: 0 };
    const img = g.createImageData(pw, ph);
    const dst = img.data;
    const rgb = [0, 0, 0];
    const refMax = Math.max(cellDenom, Number(minVal) || 0, Number(maxVal) || 0, 31);
    let minOut = 255;
    let maxOut = 0;

    for (let py = 0; py < ph; py++) {
        const srcY = Math.min(rawH - 1, Math.floor((py * rawH) / ph));
        for (let px = 0; px < pw; px++) {
            const srcX = Math.min(rawW - 1, Math.floor((px * rawW) / pw));
            if (thumbRec && thumbRec.w > 0 && thumbRec.h > 0 && thumbRec.rgba) {
                const tx = Math.min(thumbRec.w - 1, Math.floor((srcX * thumbRec.w) / rawW));
                const ty = Math.min(thumbRec.h - 1, Math.floor((srcY * thumbRec.h) / rawH));
                if (thumbRec.rgba[(ty * thumbRec.w + tx) * 4 + 3] === 0) continue;
            }
            const z = _tmpvEvalExtraZModeByte(modeId, srcX, srcY, rawW, rawH, minVal, maxVal, relOffX, bw, bh);
            if (z < minOut) minOut = z;
            if (z > maxOut) maxOut = z;
            _tmpvMapPreviewZColor(z, px, py, ctx, cellDenom, refMax, rgb);
            const off = (py * pw + px) * 4;
            dst[off] = rgb[0];
            dst[off + 1] = rgb[1];
            dst[off + 2] = rgb[2];
            dst[off + 3] = 255;
        }
    }
    g.putImageData(img, 0, 0);
    if (minOut > maxOut) {
        minOut = Math.min(minVal, maxVal);
        maxOut = Math.max(minVal, maxVal);
    }
    return { minOut, maxOut };
}

function _tmpvOpenExtraZGenPopover(anchorEl, ctx) {
    if (!ctx || ctx.disposed || !ctx.info || _tmpvIsReadOnly(ctx)) return;
    _tmpvCloseFloatPopovers();
    _tmpvClosePalettePopover(true);
    _tmpvBindFloatPopGlobals();

    const defRange = _tmpvDefaultZRangeForInfo(ctx.info);
    const minVal = _tmpvClampZ(ctx.zgenMin, defRange.min);
    const maxVal = _tmpvClampZ(ctx.zgenMax, defRange.max);
    ctx.zgenMin = minVal;
    ctx.zgenMax = maxVal;
    const badgeLabel = _tmpvIsCustomIso(ctx.info)
        ? `${ctx.info.blockWidth}×${ctx.info.blockHeight}`
        : _tmpvGameTypeForInfo(ctx.info).toUpperCase();

    const btnsHtml = _TMPV_ZIMG_MODES.map((m) => (
        `<button type="button" class="tmpv-zimg-btn" data-tmpv-zimg="${m.id}">`
        + `<span class="tmpv-zimg-swatch" style="background:${m.grad};"></span>`
        + `<span>${escapeHtml(t(m.labelKey))}</span>`
        + '</button>'
    )).join('');

    const pop = document.createElement('div');
    pop.className = 'tmpv-float-popover tmpv-zimg-popover tmpv-ztool-popover';
    pop.innerHTML = `
        ${_tmpvBuildZToolHeaderHtml(t('tmpv_zimg_title'), badgeLabel)}
        <div class="tmpv-zpop-body">
            <div class="tmpv-zgen-preview">
                <div class="tmpv-zgen-preview-stage is-compact">
                    <canvas class="tmpv-zgen-preview-canvas" data-tmpv-zimg-prev-cv></canvas>
                </div>
                <div class="tmpv-zgen-preview-meta">
                    <span class="tmpv-zgen-preview-range" data-tmpv-zimg-prev-range></span>
                    <span class="tmpv-zgen-preview-targets" data-tmpv-zimg-prev-mode></span>
                </div>
            </div>
            <div class="tmpv-zgen-range">
                <label class="tmpv-field">
                    <span class="tmpv-label">${escapeHtml(t('tmpv_zgen_min'))}</span>
                    <input type="number" class="tmpv-input" data-tmpv-pop-zmin min="0" max="254" step="1" value="${minVal}">
                </label>
                <label class="tmpv-field">
                    <span class="tmpv-label">${escapeHtml(t('tmpv_zgen_max'))}</span>
                    <input type="number" class="tmpv-input" data-tmpv-pop-zmax min="0" max="254" step="1" value="${maxVal}">
                </label>
            </div>
            <div class="tmpv-zpop-hint">${escapeHtml(t('tmpv_zimg_hover_hint'))}</div>
            <div class="tmpv-zimg-grid">${btnsHtml}</div>
            <div class="tmpv-toolbar-row" style="justify-content:space-between;align-items:center;gap:6px;padding-top:4px;border-top:1px solid rgba(74,85,104,0.45);">
                <button type="button" class="tmpv-btn" data-tmpv-pop-undo${ctx.canUndo ? '' : ' disabled'}>${ICONS.undo || ''}<span>${escapeHtml(t('tmpv_btn_undo'))}</span></button>
                <button type="button" class="tmpv-btn" data-tmpv-pop-cancel>${escapeHtml(t('dlg_btn_close'))}</button>
            </div>
        </div>
    `;
    const prevCv = pop.querySelector('[data-tmpv-zimg-prev-cv]');
    const prevRangeEl = pop.querySelector('[data-tmpv-zimg-prev-range]');
    const prevModeEl = pop.querySelector('[data-tmpv-zimg-prev-mode]');
    const minIn = pop.querySelector('[data-tmpv-pop-zmin]');
    const maxIn = pop.querySelector('[data-tmpv-pop-zmax]');
    const exUndoBtn = pop.querySelector('[data-tmpv-pop-undo]');
    const exCancelBtn = pop.querySelector('[data-tmpv-pop-cancel]');
    if (exUndoBtn) exUndoBtn.addEventListener('click', () => _tmpvUndoRedo(ctx, 'undo'));
    if (exCancelBtn) exCancelBtn.addEventListener('click', () => _tmpvCloseFloatPopovers(ctx, 'ztool'));

    let activePreviewMode = _TMPV_ZIMG_MODES[0] ? _TMPV_ZIMG_MODES[0].id : 'vdown';
    let hoverOnCanvas = false;

    const readLiveNum = (el, fallback) => {
        if (!el) return fallback;
        const parsed = Number.parseInt(String(el.value).trim(), 10);
        if (!Number.isFinite(parsed)) return fallback;
        return Math.max(0, Math.min(254, parsed));
    };

    const refreshExtraPreview = ({ normalizeInputs = false } = {}) => {
        if (ctx.disposed) return;
        ctx.zgenMin = readLiveNum(minIn, ctx.zgenMin);
        ctx.zgenMax = readLiveNum(maxIn, ctx.zgenMax);
        if (normalizeInputs) {
            if (minIn) minIn.value = String(ctx.zgenMin);
            if (maxIn) maxIn.value = String(ctx.zgenMax);
        }
        const mDef = _TMPV_ZIMG_MODES.find((m) => m.id === activePreviewMode);
        const stats = _tmpvRenderExtraInlinePreview(prevCv, ctx, activePreviewMode, ctx.zgenMin, ctx.zgenMax);
        if (prevRangeEl) {
            prevRangeEl.textContent = stats.minOut === stats.maxOut
                ? `Z: ${stats.minOut} (${_tmpvHexByte2(stats.minOut)})`
                : `Z: ${stats.minOut} (${_tmpvHexByte2(stats.minOut)}) – ${stats.maxOut} (${_tmpvHexByte2(stats.maxOut)})`;
        }
        if (prevModeEl) {
            prevModeEl.textContent = mDef ? t(mDef.labelKey) : activePreviewMode;
        }
        if (hoverOnCanvas) {
            ctx.zPreview = {
                active: true,
                kind: 'extra_image',
                mode: activePreviewMode,
                minZ: ctx.zgenMin,
                maxZ: ctx.zgenMax
            };
            _tmpvRenderAllZPreviewOverlays(ctx);
        } else {
            _tmpvClearZPreview(ctx);
        }
    };

    if (minIn) {
        minIn.addEventListener('input', () => refreshExtraPreview({ normalizeInputs: false }));
        minIn.addEventListener('change', () => refreshExtraPreview({ normalizeInputs: true }));
    }
    if (maxIn) {
        maxIn.addEventListener('input', () => refreshExtraPreview({ normalizeInputs: false }));
        maxIn.addEventListener('change', () => refreshExtraPreview({ normalizeInputs: true }));
    }
    pop.addEventListener('pointerover', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-tmpv-zimg]') : null;
        if (!btn) return;
        const mode = btn.getAttribute('data-tmpv-zimg');
        if (!mode) return;
        activePreviewMode = mode;
        hoverOnCanvas = true;
        pop.querySelectorAll('[data-tmpv-zimg]').forEach((b) => {
            b.classList.toggle('is-preview', b === btn);
        });
        refreshExtraPreview({ normalizeInputs: false });
    });
    pop.addEventListener('pointerleave', () => {
        hoverOnCanvas = false;
        pop.querySelectorAll('[data-tmpv-zimg].is-preview').forEach((b) => b.classList.remove('is-preview'));
        _tmpvClearZPreview(ctx);
    });
    pop.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-tmpv-zimg]') : null;
        if (!btn) return;
        refreshExtraPreview({ normalizeInputs: true });
        const mode = btn.getAttribute('data-tmpv-zimg');
        hoverOnCanvas = false;
        _tmpvClearZPreview(ctx);
        if (mode) _tmpvRunExtraZFromImage(ctx, mode);
    });

    document.body.appendChild(pop);
    _tmpvZToolPopEl = pop;
    _tmpvZToolPopOwnerCtx = ctx;
    _tmpvZToolPopKind = 'extra_image';
    _tmpvZToolPopRefreshFn = () => refreshExtraPreview({ normalizeInputs: false });
    refreshExtraPreview({ normalizeInputs: true });
    _tmpvBindDraggableZToolHeader(pop, 'extra_image');
    _tmpvPositionZToolPopover(pop, ctx, 'extra_image', anchorEl, 344);
}

async function _tmpvApplyPredefinedZ(ctx, id, target) {
    if (!ctx || ctx.disposed || !ctx.sessionId || _tmpvIsReadOnly(ctx)) return;
    const slots = _tmpvSelectedSlots(ctx);
    if (slots.length === 0) return;
    const isCustom = _tmpvIsCustomIso(ctx.info);
    if (target !== 'extra' && isCustom && (id === 21 || id === 22)) {
        const bh = Number(ctx.info && ctx.info.blockHeight) || 30;
        try {
            const ok = await _tmpvRunStructureOp(ctx, {
                kind: 'applyZDataPreset',
                targets: slots.map((slot) => ({ slot, part: 'base' })),
                preset: id === 22 ? 'cell_half' : 'cell_full',
                minZ: 0,
                maxZ: Math.min(254, Math.max(1, bh - 1)),
                invert: false
            }, { refreshThumbs: true });
            if (ok) {
                showNotification(t('tmpv_zpre_applied', { id }), 'success', 2000);
            }
        } catch (err) {
            showNotification(err && err.message ? err.message : t('tmpv_mutate_error'), 'error', 3600);
        }
        return;
    }
    const gt = _tmpvGameTypeForInfo(ctx.info);
    const dataUri = TMP_PREDEFINED_ZDATA[gt] && TMP_PREDEFINED_ZDATA[gt][id];
    if (!dataUri) return;
    const refBw = gt === 'ts' ? 48 : 60;
    const bw = Number(ctx.info && ctx.info.blockWidth) || refBw;
    const scaleFactor = (target === 'extra' && isCustom && bw > 0) ? (bw / refBw) : 1;
    try {
        const decoded = await _tmpvDecodeDataUriToZData(dataUri, scaleFactor);
        if (ctx.disposed) return;
        const ok = await _tmpvRunStructureOp(ctx, {
            kind: 'applyZDataBuffer',
            slots,
            target: target === 'extra' ? 'extra' : 'base',
            width: decoded.width,
            height: decoded.height,
            data: decoded.data
        }, { refreshThumbs: true });
        if (ok) {
            showNotification(t('tmpv_zpre_applied', { id }), 'success', 2000);
        }
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_mutate_error'), 'error', 3600);
    }
}

async function _tmpvRunExtraZFromImage(ctx, modeId) {
    if (!ctx || ctx.disposed || !ctx.sessionId || _tmpvIsReadOnly(ctx)) return;
    const slots = _tmpvSelectedSlots(ctx).filter((s) => {
        const tile = _tmpvFindTile(ctx, s);
        return Boolean(tile && tile.present && tile.hasExtra);
    });
    if (slots.length === 0) {
        showNotification(t('tmpv_zimg_no_extra'), 'warning', 2600);
        return;
    }
    const defRange = _tmpvDefaultZRangeForInfo(ctx.info);
    const minZ = _tmpvClampZ(ctx.zgenMin, defRange.min);
    const maxZ = _tmpvClampZ(ctx.zgenMax, defRange.max);
    const ok = await _tmpvRunStructureOp(ctx, {
        kind: 'generateExtraZFromImage',
        slots,
        mode: modeId,
        minZ,
        maxZ
    }, { refreshThumbs: true });
    if (ok) {
        const mDef = _TMPV_ZIMG_MODES.find((m) => m.id === modeId);
        const modeLabel = mDef ? t(mDef.labelKey) : modeId;
        showNotification(t('tmpv_zimg_applied', { mode: modeLabel }), 'success', 2000);
    }
}

async function _tmpvOpenNewExtraDialog(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId || _tmpvIsReadOnly(ctx)) return;
    const slots = _tmpvSelectedSlots(ctx);
    if (slots.length === 0) return;
    const firstTile = _tmpvFindTile(ctx, slots[0]);
    const defW = (firstTile && firstTile.hasExtra && firstTile.extraWidth > 0)
        ? firstTile.extraWidth
        : (ctx.info && ctx.info.blockWidth ? ctx.info.blockWidth : 60);
    const defH = (firstTile && firstTile.hasExtra && firstTile.extraHeight > 0)
        ? firstTile.extraHeight
        : (ctx.info && ctx.info.blockHeight ? ctx.info.blockHeight : 30);

    const dialog = _dlgMountDialog({
        title: t('tmpv_dlg_extra_title'),
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="tmpvExtraW">${escapeHtml(t('tmpv_dlg_extra_w'))}</label>
                <div class="form-control">
                    <input type="number" id="tmpvExtraW" class="input-dark mono" min="1" max="4096" step="1" value="${defW}">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="tmpvExtraH">${escapeHtml(t('tmpv_dlg_extra_h'))}</label>
                <div class="form-control">
                    <input type="number" id="tmpvExtraH" class="input-dark mono" min="1" max="4096" step="1" value="${defH}">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="tmpvExtraOx">${escapeHtml(t('tmpv_dlg_extra_ox'))}</label>
                <div class="form-control">
                    <input type="number" id="tmpvExtraOx" class="input-dark mono" step="1" value="0">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="tmpvExtraOy">${escapeHtml(t('tmpv_dlg_extra_oy'))}</label>
                <div class="form-control">
                    <input type="number" id="tmpvExtraOy" class="input-dark mono" step="1" value="0">
                </div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('tmpv_dlg_extra_apply'))}</button>
        `
    });

    const cfg = await _dlgRunModal(dialog, null, (finish) => {
        const wIn = dialog.querySelector('#tmpvExtraW');
        const hIn = dialog.querySelector('#tmpvExtraH');
        const oxIn = dialog.querySelector('#tmpvExtraOx');
        const oyIn = dialog.querySelector('#tmpvExtraOy');
        const okBtn = dialog.querySelector('#dlgBtnOk');
        const cancelBtn = dialog.querySelector('#dlgBtnCancel');
        const submit = () => {
            const width = Math.max(1, Math.min(4096, Math.floor(Number(wIn.value) || 0)));
            const height = Math.max(1, Math.min(4096, Math.floor(Number(hIn.value) || 0)));
            const offsetX = Math.trunc(Number(oxIn.value) || 0);
            const offsetY = Math.trunc(Number(oyIn.value) || 0);
            finish({ width, height, offsetX, offsetY });
        };
        okBtn.addEventListener('click', submit);
        cancelBtn.addEventListener('click', () => finish(null));
        [wIn, hIn, oxIn, oyIn].forEach((el) => {
            el.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); submit(); }
            });
        });
        setTimeout(() => { if (wIn) { wIn.focus(); wIn.select(); } }, 0);
    });
    if (!cfg || ctx.disposed) return;

    const ok = await _tmpvRunStructureOp(ctx, {
        kind: 'createExtra',
        slots,
        width: cfg.width,
        height: cfg.height,
        offsetX: cfg.offsetX,
        offsetY: cfg.offsetY
    }, { refreshThumbs: true });
    if (ok) {
        showNotification(t('tmpv_toast_extra_created', { w: cfg.width, h: cfg.height }), 'success', 2200);
    }
}

function _tmpvSelectAll(ctx) {
    const present = _tmpvPresentSlots(ctx);
    if (present.length === 0) return;
    _tmpvAddSlotsToSelection(ctx, present);
    _tmpvRefreshAllChrome(ctx);
    _tmpvRenderComposite(ctx, { refreshPick: false });
}

function _tmpvDeselectAll(ctx) {
    ctx.selectedKeys.clear();
    ctx.selectedSlot = null;
    ctx.anchorKey = null;
    _tmpvRefreshAllChrome(ctx);
    _tmpvRenderComposite(ctx, { refreshPick: false });
}

function _tmpvInvertSelection(ctx) {
    const present = _tmpvPresentSlots(ctx);
    const curSlots = new Set(_tmpvSelectedSlots(ctx));
    const nextSlots = present.filter((s) => !curSlots.has(s));
    ctx.selectedKeys.clear();
    ctx.selectedSlot = null;
    ctx.anchorKey = null;
    if (nextSlots.length > 0) {
        _tmpvAddSlotsToSelection(ctx, nextSlots);
    }
    _tmpvRefreshAllChrome(ctx);
    _tmpvRenderComposite(ctx, { refreshPick: false });
}

function _tmpvBase64ToBlob(b64, mime = 'image/png') {
    const bin = atob(String(b64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}

function _tmpvArrayBufferToBase64(buf) {
    const u8 = new Uint8Array(buf);
    const chunk = 0x6000;
    const parts = [];
    for (let i = 0; i < u8.length; i += chunk) {
        parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + chunk)));
    }
    return btoa(parts.join(''));
}

async function _tmpvClipboardOp(ctx, op, mode, label = '') {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    if ((op === 'cut' || op === 'paste' || op === 'pasteInto') && _tmpvIsReadOnly(ctx)) return;
    const slots = _tmpvSelectedSlots(ctx);
    if ((op === 'copy' || op === 'cut' || op === 'pasteInto') && slots.length === 0) return;
    const effPal = _tmpvEffectivePalette(ctx);
    const paletteTarget = effPal && effPal.target ? _tmpvCloneMediaTarget(effPal.target) : null;
    try {
        const res = await api.tmpTileClipboard({
            op,
            sessionId: ctx.sessionId,
            slots,
            mode,
            paletteTarget
        });
        if (ctx.disposed) return;
        if (res && res.edited) {
            _tmpvApplyMutationResult(ctx, res.edited, { refreshThumbs: true });
        }
        if (op === 'copy') {
            showNotification(t('tmpv_toast_copied', { label: label || mode }), 'success', 2000);
        } else if (op === 'cut') {
            showNotification(t('tmpv_toast_cut'), 'success', 2000);
        } else if (op === 'paste' || op === 'pasteInto') {
            if (res && res.edited) {
                showNotification(t('tmpv_toast_pasted'), 'success', 2000);
            } else {
                showNotification(t('tmpv_toast_clip_empty'), 'warning', 2600);
            }
        }
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_toast_clip_empty'), 'warning', 3200);
    }
}

async function _tmpvCopyLayerPngToClipboard(ctx, layer, scope) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    const slot = scope === 'canvas' ? null : ctx.selectedSlot;
    if (scope !== 'canvas' && slot === null) return;
    if (scope === 'extra') {
        const tile = _tmpvFindTile(ctx, slot);
        if (!tile || !tile.hasExtra) {
            showNotification(t('tmpv_toast_no_extra_slot'), 'warning', 2600);
            return;
        }
    }
    const effPal = _tmpvEffectivePalette(ctx);
    const paletteTarget = effPal && effPal.target ? _tmpvCloneMediaTarget(effPal.target) : null;
    try {
        const res = await api.exportTmpLayerPng({
            sessionId: ctx.sessionId,
            paletteTarget,
            layer,
            scope,
            slot,
            transparentBg: true,
            destPath: null
        });
        if (ctx.disposed) return;
        if (res && res.pngBase64 && navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem === 'function') {
            const blob = _tmpvBase64ToBlob(res.pngBase64, 'image/png');
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        }
        if (layer === 'image' || layer === 'zdata' || layer === 'zdata_raw') {
            const clipMode = `${layer === 'image' ? 'img' : 'z'}_${scope === 'canvas' ? 'merged' : scope}`;
            const slots = _tmpvSelectedSlots(ctx);
            if (slots.length > 0 && scope !== 'canvas') {
                api.tmpTileClipboard({ op: 'copy', sessionId: ctx.sessionId, slots, mode: clipMode, paletteTarget }).catch(() => {});
            }
        }
        showNotification(t('tmpv_toast_copied_png'), 'success', 2000);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_export_error'), 'error', 3600);
    }
}

async function _tmpvSaveLayerPngToDisk(ctx, layer, scope) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    const slot = scope === 'canvas' ? null : ctx.selectedSlot;
    if (scope !== 'canvas' && slot === null) return;
    if (scope === 'extra') {
        const tile = _tmpvFindTile(ctx, slot);
        if (!tile || !tile.hasExtra) {
            showNotification(t('tmpv_toast_no_extra_slot'), 'warning', 2600);
            return;
        }
    }
    const baseStem = _dlgSplitStemExt(ctx.fileName || 'tile.tmp').stem || 'tile';
    const suffix = `${layer}_${scope}${slot !== null ? `_s${slot}` : ''}`;
    const defaultName = `${baseStem}_${suffix}.png`;
    let folder = (ctx.destLocation && !isMixLocation(ctx.destLocation) && !isBagLocation(ctx.destLocation) && ctx.destLocation.path)
        ? ctx.destLocation.path
        : (state && state.lastDir ? state.lastDir : '');
    try {
        const pickedDir = await api.pickFolder({ defaultDir: folder || null });
        if (!pickedDir || ctx.disposed) return;
        folder = String(pickedDir);
    } catch (_) {
        return;
    }
    const destPath = joinDiskPath(folder, defaultName);
    const effPal = _tmpvEffectivePalette(ctx);
    const paletteTarget = effPal && effPal.target ? _tmpvCloneMediaTarget(effPal.target) : null;
    try {
        const res = await api.exportTmpLayerPng({
            sessionId: ctx.sessionId,
            paletteTarget,
            layer,
            scope,
            slot,
            transparentBg: true,
            destPath
        });
        if (ctx.disposed) return;
        showNotification(t('tmpv_toast_exported_layer', { w: res.width, h: res.height }), 'success', 2800);
        await _tmpvReloadMatchingPanes({ kind: 'dir', path: folder }, defaultName);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_export_error'), 'error', 3800);
    }
}

async function _tmpvLoadLayerImageFromDisk(ctx, layer, scope, label) {
    if (!ctx || ctx.disposed || !ctx.sessionId || _tmpvIsReadOnly(ctx)) return;
    const slots = scope === 'canvas' ? _tmpvPresentSlots(ctx) : _tmpvSelectedSlots(ctx);
    if (slots.length === 0) return;
    let paths = null;
    try {
        paths = await api.shpPickExternalImages();
    } catch (_) {
        return;
    }
    if (!Array.isArray(paths) || paths.length === 0 || ctx.disposed) return;
    const effPal = _tmpvEffectivePalette(ctx);
    const paletteTarget = effPal && effPal.target ? _tmpvCloneMediaTarget(effPal.target) : null;
    try {
        const res = await api.importTmpLayerImage({
            sessionId: ctx.sessionId,
            paletteTarget,
            layer,
            scope,
            slots,
            sourcePath: paths[0],
            imageBase64: null
        });
        if (ctx.disposed) return;
        _tmpvApplyMutationResult(ctx, res, { refreshThumbs: true });
        showNotification(t('tmpv_toast_imported', { label: label || `${layer} (${scope})` }), 'success', 2200);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_mutate_error'), 'error', 3800);
    }
}

async function _tmpvPasteOsClipboardImage(ctx, layer, scope) {
    if (!ctx || ctx.disposed || !ctx.sessionId || _tmpvIsReadOnly(ctx)) return;
    const slots = _tmpvSelectedSlots(ctx);
    if (slots.length === 0) return;
    let imgBlob = null;
    try {
        if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
            const items = await navigator.clipboard.read();
            for (let i = 0; i < items.length; i++) {
                const pngType = items[i].types.find((tp) => tp === 'image/png' || tp.startsWith('image/'));
                if (pngType) {
                    imgBlob = await items[i].getType(pngType);
                    break;
                }
            }
        }
    } catch (_) {
        imgBlob = null;
    }
    if (!imgBlob) {
        showNotification(t('tmpv_toast_clip_empty'), 'warning', 2600);
        return;
    }
    const effPal = _tmpvEffectivePalette(ctx);
    const paletteTarget = effPal && effPal.target ? _tmpvCloneMediaTarget(effPal.target) : null;
    try {
        const buf = await imgBlob.arrayBuffer();
        const imageBase64 = _tmpvArrayBufferToBase64(buf);
        const res = await api.importTmpLayerImage({
            sessionId: ctx.sessionId,
            paletteTarget,
            layer,
            scope,
            slots,
            sourcePath: null,
            imageBase64
        });
        if (ctx.disposed) return;
        _tmpvApplyMutationResult(ctx, res, { refreshThumbs: true });
        showNotification(t('tmpv_toast_pasted'), 'success', 2000);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('tmpv_mutate_error'), 'error', 3800);
    }
}

function _tmpvBuildToolsMenuItems(ctx, surface = null, anchorOverride = null, { zDataOnly = false } = {}) {
    const ro = _tmpvIsReadOnly(ctx);
    const popAnchor = anchorOverride || (surface && surface.dom && (surface.dom.toolsBtn || surface.dom.stage)) || null;
    const defRange = _tmpvDefaultZRangeForInfo(ctx.info);
    const curMin = _tmpvClampZ(ctx.zgenMin, defRange.min);
    const curMax = _tmpvClampZ(ctx.zgenMax, defRange.max);
    const selSlots = _tmpvSelectedSlots(ctx);
    const hasSel = selSlots.length > 0;
    const hasExtraSel = selSlots.some((s) => {
        const tile = _tmpvFindTile(ctx, s);
        return Boolean(tile && tile.present && tile.hasExtra);
    });
    const hasPresent = _tmpvPresentSlots(ctx).length > 0;

    const scopeCopyChildren = (layer) => ([
        { label: t('tmpv_ctx_scope_merged'), disabled: !hasSel, onClick: () => _tmpvCopyLayerPngToClipboard(ctx, layer, 'merged') },
        { label: t('tmpv_ctx_scope_cell'), disabled: !hasSel, onClick: () => _tmpvCopyLayerPngToClipboard(ctx, layer, 'cell') },
        { label: t('tmpv_ctx_scope_extra'), disabled: !hasExtraSel, onClick: () => _tmpvCopyLayerPngToClipboard(ctx, layer, 'extra') },
        { label: t('tmpv_ctx_scope_canvas'), disabled: !hasPresent, onClick: () => _tmpvCopyLayerPngToClipboard(ctx, layer, 'canvas') }
    ]);

    const scopeSaveChildren = (layer) => ([
        { label: t('tmpv_ctx_scope_merged'), disabled: !hasSel, onClick: () => _tmpvSaveLayerPngToDisk(ctx, layer, 'merged') },
        { label: t('tmpv_ctx_scope_cell'), disabled: !hasSel, onClick: () => _tmpvSaveLayerPngToDisk(ctx, layer, 'cell') },
        { label: t('tmpv_ctx_scope_extra'), disabled: !hasExtraSel, onClick: () => _tmpvSaveLayerPngToDisk(ctx, layer, 'extra') },
        { label: t('tmpv_ctx_scope_canvas'), disabled: !hasPresent, onClick: () => _tmpvSaveLayerPngToDisk(ctx, layer, 'canvas') }
    ]);

    const scopeLoadChildren = (layer, groupLbl) => ([
        { label: t('tmpv_ctx_scope_merged'), disabled: ro || !hasSel, onClick: () => _tmpvLoadLayerImageFromDisk(ctx, layer, 'merged', `${groupLbl} (${t('tmpv_ctx_scope_merged')})`) },
        { label: t('tmpv_ctx_scope_cell'), disabled: ro || !hasSel, onClick: () => _tmpvLoadLayerImageFromDisk(ctx, layer, 'cell', `${groupLbl} (${t('tmpv_ctx_scope_cell')})`) },
        { label: t('tmpv_ctx_scope_extra'), disabled: ro || !hasSel, onClick: () => _tmpvLoadLayerImageFromDisk(ctx, layer, 'extra', `${groupLbl} (${t('tmpv_ctx_scope_extra')})`) },
        { label: t('tmpv_ctx_scope_canvas'), disabled: ro || !hasPresent, onClick: () => _tmpvLoadLayerImageFromDisk(ctx, layer, 'canvas', `${groupLbl} (${t('tmpv_ctx_scope_canvas')})`) }
    ]);

    const zGenChildren = [
        {
            label: t('tmpv_zpre_title'),
            icon: 'layers',
            disabled: ro || Boolean(ctx.isClassicReadOnly),
            onClick: () => {
                setTimeout(() => {
                    if (!ctx.disposed) _tmpvOpenPredefZPopover(popAnchor, ctx);
                }, 0);
            }
        },
        {
            label: t('tmpv_zgen_title'),
            icon: 'sliders',
            disabled: ro || Boolean(ctx.isClassicReadOnly) || !hasSel,
            onClick: () => {
                setTimeout(() => {
                    if (!ctx.disposed) _tmpvOpenProceduralZPopover(popAnchor, ctx);
                }, 0);
            }
        },
        {
            label: t('tmpv_zimg_title'),
            icon: 'sparkles',
            disabled: ro || Boolean(ctx.isClassicReadOnly) || !hasExtraSel,
            children: [
                {
                    label: t('tmpv_zimg_configure', { min: curMin, max: curMax }),
                    icon: 'sliders',
                    disabled: ro || !hasExtraSel,
                    onClick: () => {
                        setTimeout(() => {
                            if (!ctx.disposed) _tmpvOpenExtraZGenPopover(popAnchor, ctx);
                        }, 0);
                    }
                },
                { type: 'separator' },
                ..._TMPV_ZIMG_MODES.map((m) => ({
                    label: t(m.labelKey),
                    disabled: ro || !hasExtraSel,
                    onClick: () => _tmpvRunExtraZFromImage(ctx, m.id)
                }))
            ]
        }
    ];

    const undoRedoItems = ro ? [] : [
        { label: t('tmpv_btn_undo'), icon: 'undo', shortcut: 'Ctrl+Z', disabled: !ctx.canUndo || Boolean(ctx.saving), onClick: () => _tmpvUndoRedo(ctx, 'undo') },
        { label: t('tmpv_btn_redo'), icon: 'redo', shortcut: 'Ctrl+Y', disabled: !ctx.canRedo || Boolean(ctx.saving), onClick: () => _tmpvUndoRedo(ctx, 'redo') },
        { type: 'separator' }
    ];

    if (zDataOnly && !ctx.isClassicReadOnly) {
        return [
            ...undoRedoItems,
            ...zGenChildren,
            { type: 'separator' },
            {
                label: t('tmpv_ctx_copy'),
                icon: 'copy',
                children: [
                    ...scopeCopyChildren('zdata'),
                    { type: 'separator' },
                    { label: t('tmpv_ctx_z_raw_group'), children: scopeCopyChildren('zdata_raw') }
                ]
            },
            {
                label: t('tmpv_ctx_paste_into'),
                icon: 'paste',
                disabled: ro || !hasSel,
                children: [
                    { label: t('tmpv_ctx_z_group'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'z_merged') },
                    { label: t('tmpv_ctx_img_into_z'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'img_into_z') },
                    { label: t('tmpv_ctx_z_into_img'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'z_into_img') },
                    { type: 'separator' },
                    { label: t('tmpv_ctx_paste_os_z_cell'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata', 'cell') },
                    { label: t('tmpv_ctx_paste_os_z_extra'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata', 'extra') },
                    { label: t('tmpv_ctx_paste_os_z_raw_cell'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata_raw', 'cell') },
                    { label: t('tmpv_ctx_paste_os_z_raw_extra'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata_raw', 'extra') }
                ]
            },
            { type: 'separator' },
            {
                label: t('tmpv_ctx_load'),
                icon: 'image',
                disabled: ro,
                children: [
                    ...scopeLoadChildren('zdata', t('tmpv_ctx_z_group')),
                    { type: 'separator' },
                    { label: t('tmpv_ctx_z_raw_group'), children: scopeLoadChildren('zdata_raw', t('tmpv_ctx_z_raw_group')) }
                ]
            },
            {
                label: t('tmpv_ctx_save'),
                icon: 'download',
                children: [
                    ...scopeSaveChildren('zdata'),
                    { type: 'separator' },
                    { label: t('tmpv_ctx_z_raw_group'), children: scopeSaveChildren('zdata_raw') }
                ]
            }
        ];
    }

    return [
        ...undoRedoItems,
        {
            label: t('tmpv_zgen_title'),
            icon: 'sparkles',
            disabled: ro || Boolean(ctx.isClassicReadOnly),
            children: zGenChildren
        },
        { type: 'separator' },
        {
            label: t('tmpv_ctx_copy'),
            icon: 'copy',
            children: [
                { label: t('tmpv_ctx_full'), disabled: !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'copy', 'full', t('tmpv_ctx_full')) },
                { label: t('tmpv_ctx_only_cell'), disabled: !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'copy', 'cell', t('tmpv_ctx_only_cell')) },
                { label: t('tmpv_ctx_only_extra'), disabled: !hasExtraSel, onClick: () => _tmpvClipboardOp(ctx, 'copy', 'extra', t('tmpv_ctx_only_extra')) },
                { type: 'separator' },
                { label: t('tmpv_ctx_img_group'), children: scopeCopyChildren('image') },
                { label: t('tmpv_ctx_z_group'), disabled: Boolean(ctx.isClassicReadOnly), children: scopeCopyChildren('zdata') },
                { label: t('tmpv_ctx_z_raw_group'), disabled: Boolean(ctx.isClassicReadOnly), children: scopeCopyChildren('zdata_raw') },
                { label: t('tmpv_ctx_ph_group'), disabled: Boolean(ctx.isClassicReadOnly), children: scopeCopyChildren('placeholders') }
            ]
        },
        {
            label: t('tmpv_ctx_cut'),
            icon: 'cut',
            disabled: ro || !hasSel,
            onClick: () => _tmpvClipboardOp(ctx, 'cut', 'full', t('tmpv_ctx_full'))
        },
        {
            label: t('tmpv_ctx_paste'),
            icon: 'paste',
            disabled: ro,
            children: [
                { label: t('tmpv_ctx_full'), disabled: ro, onClick: () => _tmpvClipboardOp(ctx, 'paste', 'full') },
                { label: t('tmpv_ctx_only_cell'), disabled: ro, onClick: () => _tmpvClipboardOp(ctx, 'paste', 'cell') },
                { label: t('tmpv_ctx_only_extra'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'paste', 'extra') }
            ]
        },
        {
            label: t('tmpv_ctx_paste_into'),
            icon: 'paste',
            disabled: ro || !hasSel,
            children: [
                { label: t('tmpv_ctx_full'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'full') },
                { label: t('tmpv_ctx_only_cell'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'cell') },
                { label: t('tmpv_ctx_only_extra'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'extra') },
                { type: 'separator' },
                { label: t('tmpv_ctx_img_group'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'img_merged') },
                { label: t('tmpv_ctx_z_group'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'z_merged') },
                { label: t('tmpv_ctx_img_into_z'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'img_into_z') },
                { label: t('tmpv_ctx_z_into_img'), disabled: ro || !hasSel, onClick: () => _tmpvClipboardOp(ctx, 'pasteInto', 'z_into_img') },
                { type: 'separator' },
                { label: t('tmpv_ctx_paste_os_img'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'image', 'cell') },
                { label: t('tmpv_ctx_paste_os_extra'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'image', 'extra') },
                { label: t('tmpv_ctx_paste_os_z_cell'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata', 'cell') },
                { label: t('tmpv_ctx_paste_os_z_extra'), disabled: ro || !hasSel, onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata', 'extra') },
                { label: t('tmpv_ctx_paste_os_z_raw_cell'), disabled: ro || !hasSel || Boolean(ctx.isClassicReadOnly), onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata_raw', 'cell') },
                { label: t('tmpv_ctx_paste_os_z_raw_extra'), disabled: ro || !hasSel || Boolean(ctx.isClassicReadOnly), onClick: () => _tmpvPasteOsClipboardImage(ctx, 'zdata_raw', 'extra') }
            ]
        },
        { type: 'separator' },
        {
            label: t('tmpv_ctx_load'),
            icon: 'image',
            disabled: ro,
            children: [
                { label: t('tmpv_ctx_img_group'), children: scopeLoadChildren('image', t('tmpv_ctx_img_group')) },
                { label: t('tmpv_ctx_z_group'), disabled: Boolean(ctx.isClassicReadOnly), children: scopeLoadChildren('zdata', t('tmpv_ctx_z_group')) },
                { label: t('tmpv_ctx_z_raw_group'), disabled: Boolean(ctx.isClassicReadOnly), children: scopeLoadChildren('zdata_raw', t('tmpv_ctx_z_raw_group')) }
            ]
        },
        {
            label: t('tmpv_ctx_save'),
            icon: 'download',
            children: [
                { label: t('tmpv_ctx_img_group'), children: scopeSaveChildren('image') },
                { label: t('tmpv_ctx_z_group'), disabled: Boolean(ctx.isClassicReadOnly), children: scopeSaveChildren('zdata') },
                { label: t('tmpv_ctx_z_raw_group'), disabled: Boolean(ctx.isClassicReadOnly), children: scopeSaveChildren('zdata_raw') }
            ]
        },
        { type: 'separator' },
        { label: t('tmpv_btn_new_extra'), icon: 'plus', disabled: ro || !hasSel, onClick: () => _tmpvOpenNewExtraDialog(ctx) },
        { label: t('tmpv_btn_clear_extra'), icon: 'trash', disabled: ro || !hasExtraSel, onClick: () => _tmpvRunListAction(ctx, 'clear-extra') },
        { label: t('tmpv_btn_dup_tile'), icon: 'duplicate', disabled: ro || !hasSel, onClick: () => _tmpvRunListAction(ctx, 'duplicate') },
        { label: t('tmpv_btn_del_tile'), icon: 'trash', disabled: ro || !hasSel, onClick: () => _tmpvRunListAction(ctx, 'delete') },
        { type: 'separator' },
        {
            label: t('tmpv_ctx_select'),
            icon: 'grid',
            children: [
                { label: t('tmpv_ctx_sel_all'), shortcut: 'Ctrl+A', disabled: !hasPresent, onClick: () => _tmpvSelectAll(ctx) },
                { label: t('tmpv_ctx_sel_none'), disabled: !hasSel, onClick: () => _tmpvDeselectAll(ctx) },
                { label: t('tmpv_ctx_sel_inv'), disabled: !hasPresent, onClick: () => _tmpvInvertSelection(ctx) }
            ]
        }
    ];
}

function _tmpvBuildSurfaceHtml(ctx) {
    const isClassic = Boolean(ctx.isClassicReadOnly);
    const isPip = Boolean(ctx.isPip);

    const pinBtnHtml = isPip
        ? ''
        : `<button type="button" class="palette-pin-btn" data-tmpv-pal-pin data-tooltip="${escapeHtml(t('mv_btn_pin_tip'))}">${ICONS.pin}</button>`;

    const editToolbarHtml = isClassic ? '' : `
        <span class="tmpv-toolbar-sep" aria-hidden="true"></span>
        <div class="tmpv-toolbar-group">
            <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-undo data-tooltip="${escapeHtml(t('tt_tmpv_undo'))}" aria-label="${escapeHtml(t('tmpv_btn_undo'))}" disabled>${ICONS.undo || ''}</button>
            <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-redo data-tooltip="${escapeHtml(t('tt_tmpv_redo'))}" aria-label="${escapeHtml(t('tmpv_btn_redo'))}" disabled>${ICONS.redo || ''}</button>
            <button type="button" class="tmpv-btn" data-tmpv-save data-tooltip="${escapeHtml(t('tt_tmpv_save'))}" disabled>${ICONS.save || ''}<span>${escapeHtml(t('tmpv_btn_save'))}</span></button>
            <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-save-as data-tooltip="${escapeHtml(t('tt_tmpv_save_as'))}" aria-label="${escapeHtml(t('tmpv_btn_save_as'))}">${_TMPV_SVG.saveAs}</button>
        </div>
    `;

    const moveToolBtnHtml = isClassic ? '' : `
        <button type="button" class="tmpv-toggle-btn" data-tmpv-move-tool data-tooltip="${escapeHtml(t('tt_tmpv_tool_move'))}" aria-label="${escapeHtml(t('tmpv_tool_move'))}">${ICONS.move || ''}<span>${escapeHtml(t('tmpv_tool_move'))}</span></button>
    `;

    const headerHtml = `
        <div class="tmpv-header">
            <div class="tmpv-title-row">
                <div class="tmpv-badges" data-tmpv-badges>
                    <span class="tmpv-badge tmpv-badge-variant" data-tmpv-b-var></span>
                    <span class="tmpv-badge" data-tmpv-b-grid></span>
                    <span class="tmpv-badge" data-tmpv-b-tiles></span>
                    <span class="tmpv-badge" data-tmpv-b-dims></span>
                    <span class="tmpv-stat-chip" data-tmpv-b-extra hidden></span>
                    <span class="tmpv-stat-chip" data-tmpv-b-zdata hidden></span>
                    <span class="tmpv-stat-chip" data-tmpv-b-dmg hidden></span>
                    <span class="tmpv-stat-chip is-overlap" data-tmpv-b-ovl hidden></span>
                    <span class="tmpv-stat-chip is-invalid-z" data-tmpv-b-badz hidden></span>
                    <span class="tmpv-badge tmpv-badge-dirty" data-tmpv-b-dirty hidden>${escapeHtml(t('tmpv_badge_dirty'))}</span>
                    <span class="tmpv-readonly-badge" data-tmpv-b-ro hidden>${escapeHtml(t('tmpv_badge_readonly'))}</span>
                </div>
            </div>
            <div class="tmpv-readonly-banner" data-tmpv-ro-banner hidden>
                <span>${escapeHtml(isClassic ? t('tmpv_classic_ro_banner') : t('tmpv_bag_ro_banner'))}</span>
            </div>
        </div>
    `;

    const toolbarHtml = `
        <div class="tmpv-toolbar">
            <div class="tmpv-toolbar-row">
                <div class="palette-pill-bar">
                    <button type="button" class="media-btn media-btn-icon" data-tmpv-pal-prev data-hk-tip-action="palette-prev" data-hk-tip-key="mv_btn_pal_prev_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_prev_tip', 'palette-prev'))}">◀</button>
                    <button type="button" class="palette-pill" data-tmpv-pal-btn data-hk-pal-pill data-hk-pal-fallback="tt_tmpv_palette" data-hk-pal-path="" data-tooltip="${escapeHtml(getPalettePillTooltip({ defaultTipKey: 'tt_tmpv_palette' }))}">
                        <span class="palette-strip-mini" data-tmpv-pal-strip></span>
                        <span class="palette-pill-name" data-tmpv-pal-label>${escapeHtml(t('tmpv_no_palette'))}</span>
                        <span aria-hidden="true">▾</span>
                    </button>
                    <button type="button" class="media-btn media-btn-icon" data-tmpv-pal-next data-hk-tip-action="palette-next" data-hk-tip-key="mv_btn_pal_next_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_next_tip', 'palette-next'))}">▶</button>
                    ${pinBtnHtml}
                </div>
                <select class="tmpv-select tmpv-mode-select" data-tmpv-mode-sel aria-label="${escapeHtml(t('tmpv_mode_label'))}">
                    ${_tmpvBuildModeOptionsHtml(ctx)}
                </select>
                <button type="button" class="tmpv-btn" data-tmpv-view-btn data-tooltip="${escapeHtml(t('tt_tmpv_menu_view'))}"><span>${escapeHtml(t('tmpv_menu_view'))}</span><span aria-hidden="true">▾</span></button>
                <button type="button" class="tmpv-btn" data-tmpv-tools-btn data-tooltip="${escapeHtml(t('tt_tmpv_menu_tools'))}"><span>${escapeHtml(t('tmpv_menu_tools'))}</span><span aria-hidden="true">▾</span></button>
                ${moveToolBtnHtml}
                <span class="tmpv-toolbar-sep" aria-hidden="true"></span>
                <span class="tmpv-zoom-slot" data-tmpv-zoom-slot></span>
                <button type="button" class="tmpv-btn tmpv-btn-icon${ctx.tableOpen ? ' is-active' : ''}" data-tmpv-table-toggle data-tooltip="${escapeHtml(t('tt_tmpv_btn_table'))}" aria-label="${escapeHtml(t('tmpv_btn_table'))}">${ICONS.grid || '⊞'}</button>
                ${editToolbarHtml}
            </div>
        </div>
    `;

    const palDrawerHtml = `
        <div class="tmpv-pal-drawer" data-tmpv-pal-drawer${ctx.palDrawerOpen ? '' : ' hidden'}>
            <div class="tmpv-label">
                <span>${escapeHtml(t('tmpv_pal_drawer_title'))}</span>
                <span data-tmpv-pal-drawer-name>${escapeHtml(t('tmpv_no_palette'))}</span>
            </div>
            <div class="tmpv-pal-grid" data-tmpv-pal-grid></div>
            <div class="tmpv-eyedropper is-idle" data-tmpv-pal-readout>
                <span class="tmpv-eye-swatch" data-tmpv-pal-rswatch></span>
                <span data-tmpv-pal-rtext>${escapeHtml(t('tmpv_pal_drawer_idle'))}</span>
            </div>
        </div>
    `;

    const stageHtml = `
        <div class="tmpv-stage-wrap">
            <div class="tmpv-ztest-bar" data-tmpv-ztest-bar${ctx.viewMode === 'real_zdata' ? '' : ' hidden'}>
                <label class="tmpv-ztest-field">
                    <span>${escapeHtml(t('tmpv_ztest_sprite'))}</span>
                    <select class="tmpv-select tmpv-ztest-sel" data-tmpv-ztest-sprite>
                        <option value="infantry">${escapeHtml(t('tmpv_ztest_sprite_infantry'))}</option>
                        <option value="vehicle">${escapeHtml(t('tmpv_ztest_sprite_vehicle'))}</option>
                        <option value="pillar">${escapeHtml(t('tmpv_ztest_sprite_pillar'))}</option>
                        <option value="overlay">${escapeHtml(t('tmpv_ztest_sprite_overlay'))}</option>
                    </select>
                </label>
                <label class="tmpv-ztest-field">
                    <span>${escapeHtml(t('tmpv_ztest_bg'))}</span>
                    <select class="tmpv-select tmpv-ztest-sel" data-tmpv-ztest-bg>
                        <option value="normal">${escapeHtml(t('tmpv_ztest_bg_normal'))}</option>
                        <option value="zbuffer">${escapeHtml(t('tmpv_ztest_bg_zbuffer'))}</option>
                    </select>
                </label>
                <label class="tmpv-ztest-check">
                    <input type="checkbox" data-tmpv-ztest-autoh${ctx.zTest.autoHeight ? ' checked' : ''}>
                    <span>${escapeHtml(t('tmpv_ztest_auto_height'))}</span>
                </label>
                <label class="tmpv-ztest-field">
                    <span>${escapeHtml(t('tmpv_ztest_height'))}</span>
                    <input type="number" class="tmpv-input tmpv-ztest-num" data-tmpv-ztest-height min="0" max="15" step="1" value="${ctx.zTest.height}">
                </label>
                <label class="tmpv-ztest-field">
                    <span>${escapeHtml(t('tmpv_ztest_adjust'))}</span>
                    <input type="number" class="tmpv-input tmpv-ztest-num" data-tmpv-ztest-adjust min="-64" max="64" step="1" value="${ctx.zTest.zAdjust}">
                </label>
                <label class="tmpv-ztest-field">
                    <span>${escapeHtml(t('tmpv_ztest_gradient'))}</span>
                    <select class="tmpv-select tmpv-ztest-sel" data-tmpv-ztest-grad>
                        <option value="deg90">${escapeHtml(t('tmpv_ztest_grad_90'))}</option>
                        <option value="deg45">${escapeHtml(t('tmpv_ztest_grad_45'))}</option>
                        <option value="ground">${escapeHtml(t('tmpv_ztest_grad_0'))}</option>
                    </select>
                </label>
                <span class="tmpv-ztest-status" data-tmpv-ztest-status></span>
            </div>
            <div class="tmpv-audit-bar" data-tmpv-audit-bar${ctx.viewMode === 'depth_audit' ? '' : ' hidden'}>
                <div class="tmpv-audit-row">
                    <div class="tmpv-audit-seg" role="group">
                        <button type="button" class="tmpv-audit-seg-btn${ctx.depthAudit.subMode === 'true_depth' ? ' is-active' : ''}" data-tmpv-audit-sub="true_depth">${escapeHtml(t('tmpv_audit_sub_depth'))}</button>
                        <button type="button" class="tmpv-audit-seg-btn${ctx.depthAudit.subMode === 'overlay_check' ? ' is-active' : ''}" data-tmpv-audit-sub="overlay_check">${escapeHtml(t('tmpv_audit_sub_overlay'))}</button>
                        <button type="button" class="tmpv-audit-seg-btn${ctx.depthAudit.subMode === 'seams' ? ' is-active' : ''}" data-tmpv-audit-sub="seams">${escapeHtml(t('tmpv_audit_sub_seams'))}</button>
                    </div>
                    <select class="tmpv-select tmpv-audit-sel" data-tmpv-audit-scale${ctx.depthAudit.subMode === 'true_depth' ? '' : ' hidden'}>
                        <option value="cell">${escapeHtml(t('tmpv_audit_scale_cell'))}</option>
                        <option value="auto">${escapeHtml(t('tmpv_audit_scale_auto'))}</option>
                        <option value="literal">${escapeHtml(t('tmpv_audit_scale_literal'))}</option>
                        <option value="heat">${escapeHtml(t('tmpv_audit_scale_heat'))}</option>
                    </select>
                    <select class="tmpv-select tmpv-audit-sel" data-tmpv-audit-ref${ctx.depthAudit.subMode === 'overlay_check' ? '' : ' hidden'}>
                        <option value="flat">${escapeHtml(t('tmpv_audit_ref_flat'))}</option>
                        <option value="capped">${escapeHtml(t('tmpv_audit_ref_capped'))}</option>
                    </select>
                    <div class="tmpv-audit-chips" data-tmpv-audit-chips></div>
                </div>
                <div class="tmpv-audit-readout" data-tmpv-audit-readout>
                    <span class="tmpv-audit-hint">${escapeHtml(t('tmpv_audit_hover_hint'))}</span>
                </div>
            </div>
            <div class="tmpv-stage bg-${escapeHtml(ctx.bgMode)}${ctx.gridStyle !== 'none' ? ' has-isogrid' : ''}" data-tmpv-stage>
                <div class="tmpv-canvas-stack bg-${escapeHtml(ctx.bgMode)}" data-tmpv-canvas-stack>
                    <canvas class="tmpv-canvas" data-tmpv-canvas></canvas>
                    <canvas class="tmpv-zpreview-overlay" data-tmpv-zpreview-layer hidden></canvas>
                    <canvas class="tmpv-ztest-overlay" data-tmpv-ztest-layer hidden></canvas>
                </div>
                <div class="tmpv-stage-empty" data-tmpv-empty hidden>${escapeHtml(t('tmpv_empty_canvas'))}</div>
            </div>
            <canvas class="tmpv-igrid-overlay" data-tmpv-igrid hidden></canvas>
            <canvas class="tmpv-pgrid-overlay" data-tmpv-pgrid hidden></canvas>
            <canvas class="tmpv-drag-overlay" data-tmpv-drag-layer hidden></canvas>
            <div class="tmpv-marquee-box" data-tmpv-marquee hidden></div>
            <div class="tmpv-drag-badge" data-tmpv-drag-badge hidden></div>
            <div class="tmpv-z-legend" data-tmpv-z-legend hidden>
                <span class="tmpv-z-chip"><span class="tmpv-z-swatch is-gray"></span><span>${escapeHtml(t('tmpv_z_leg_gray'))}</span></span>
                <span class="tmpv-z-chip"><span class="tmpv-z-swatch is-void"></span><span>${escapeHtml(t('tmpv_z_leg_void'))}</span></span>
                <span class="tmpv-z-chip"><span class="tmpv-z-swatch is-invalid"></span><span>${escapeHtml(t('tmpv_z_leg_invalid'))}</span></span>
            </div>
            <div class="tmpv-land-legend" data-tmpv-land-legend hidden>
                ${_tmpvBuildLandLegendHtml()}
            </div>
        </div>
        <div class="tmpv-eyedropper is-idle" data-tmpv-eye-bar>
            <span class="tmpv-eye-swatch" data-tmpv-eye-swatch></span>
            <span data-tmpv-eye-text>${escapeHtml(t('tmpv_eye_idle'))}</span>
        </div>
    `;

    const listToolbarHtml = isClassic ? '' : `
        <div class="tmpv-list-toolbar">
            <div class="tmpv-toolbar-group">
                <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-act="add" data-tooltip="${escapeHtml(t('tt_tmpv_add_tile'))}" aria-label="${escapeHtml(t('tmpv_btn_add_tile'))}">${ICONS.plus || '+'}</button>
                <button type="button" class="tmpv-btn" data-tmpv-new-extra data-tooltip="${escapeHtml(t('tt_tmpv_new_extra'))}"><span>+ ${escapeHtml(t('tmpv_ov_extra'))}</span></button>
                <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-act="duplicate" data-tooltip="${escapeHtml(t('tt_tmpv_dup_tile'))}" aria-label="${escapeHtml(t('tmpv_btn_dup_tile'))}">${ICONS.duplicate || ''}</button>
                <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-act="delete" data-tooltip="${escapeHtml(t('tt_tmpv_del_tile'))}" aria-label="${escapeHtml(t('tmpv_btn_del_tile'))}">${ICONS.trash || ''}</button>
                <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-act="clear-extra" data-tooltip="${escapeHtml(t('tt_tmpv_clear_extra'))}" aria-label="${escapeHtml(t('tmpv_btn_clear_extra'))}">${_TMPV_SVG.clearExtra}</button>
                <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-act="move-up" data-tooltip="${escapeHtml(t('tt_tmpv_move_up'))}" aria-label="${escapeHtml(t('tmpv_btn_move_up'))}">${ICONS.chevronUp || '▲'}</button>
                <button type="button" class="tmpv-btn tmpv-btn-icon" data-tmpv-act="move-down" data-tooltip="${escapeHtml(t('tt_tmpv_move_down'))}" aria-label="${escapeHtml(t('tmpv_btn_move_down'))}">${ICONS.chevronDown || '▼'}</button>
            </div>
            <button type="button" class="tmpv-toggle-btn${ctx.bondSelection ? ' is-active' : ''}" data-tmpv-bond data-tooltip="${escapeHtml(t('tt_tmpv_bond'))}">${_TMPV_SVG.bond}<span>${escapeHtml(t('tmpv_btn_bond'))}</span></button>
        </div>
    `;

    const stripHtml = `
        <div class="tmpv-strip-section tmpv-ws-tiles-card">
            <div class="tmpv-strip-header" data-tmpv-strip-hdr role="button" tabindex="0">
                <span class="tmpv-strip-toggle">
                    <span data-tmpv-strip-chev>${ctx.stripOpen ? '▾' : '▸'}</span>
                    <span>${escapeHtml(t('tmpv_strip_title'))}</span>
                </span>
                <span class="tmpv-badge" data-tmpv-strip-sel hidden></span>
            </div>
            <div class="tmpv-strip-body" data-tmpv-strip-body${ctx.stripOpen ? '' : ' hidden'}>
                ${listToolbarHtml}
                <div class="tmpv-tile-list" data-tmpv-tile-list></div>
            </div>
        </div>
    `;

    const editorHtml = isClassic ? '' : `
        <div class="tmpv-editor" data-tmpv-editor-box>
            <div class="tmpv-editor-header is-static">
                <span class="tmpv-strip-toggle">
                    <span>${escapeHtml(t('tmpv_editor_title'))}</span>
                </span>
                <span class="tmpv-badge" data-tmpv-ed-slot hidden></span>
            </div>
            <div class="tmpv-editor-body" data-tmpv-ed-body>
                <div class="tmpv-eye-idle" data-tmpv-ed-empty hidden>${escapeHtml(t('tmpv_editor_none'))}</div>
                <div data-tmpv-ed-form>
                    <div class="tmpv-form-grid">
                        <div class="tmpv-field is-full">
                            <span class="tmpv-label">${escapeHtml(t('tmpv_field_position'))}</span>
                            <div class="tmpv-pos-grid">
                                <label class="tmpv-field">
                                    <span class="tmpv-label">${escapeHtml(t('tmpv_field_pos_x'))}</span>
                                    <div class="ame-num-stepper">
                                        <button type="button" class="ame-step-btn is-minus" data-tmpv-pos-step="x:-1" tabindex="-1" aria-label="Decrease">−</button>
                                        <input type="number" class="tmpv-input" data-tmpv-in-x data-no-stepper step="1">
                                        <button type="button" class="ame-step-btn is-plus" data-tmpv-pos-step="x:1" tabindex="-1" aria-label="Increase">+</button>
                                    </div>
                                </label>
                                <label class="tmpv-field">
                                    <span class="tmpv-label">${escapeHtml(t('tmpv_field_pos_y'))}</span>
                                    <div class="ame-num-stepper">
                                        <button type="button" class="ame-step-btn is-minus" data-tmpv-pos-step="y:-1" tabindex="-1" aria-label="Decrease">−</button>
                                        <input type="number" class="tmpv-input" data-tmpv-in-y data-no-stepper step="1">
                                        <button type="button" class="ame-step-btn is-plus" data-tmpv-pos-step="y:1" tabindex="-1" aria-label="Increase">+</button>
                                    </div>
                                </label>
                                <label class="tmpv-field">
                                    <span class="tmpv-label">${escapeHtml(t('tmpv_field_pos_ex'))}</span>
                                    <div class="ame-num-stepper">
                                        <button type="button" class="ame-step-btn is-minus" data-tmpv-pos-step="ex:-1" tabindex="-1" aria-label="Decrease">−</button>
                                        <input type="number" class="tmpv-input" data-tmpv-in-ex data-no-stepper step="1">
                                        <button type="button" class="ame-step-btn is-plus" data-tmpv-pos-step="ex:1" tabindex="-1" aria-label="Increase">+</button>
                                    </div>
                                </label>
                                <label class="tmpv-field">
                                    <span class="tmpv-label">${escapeHtml(t('tmpv_field_pos_ey'))}</span>
                                    <div class="ame-num-stepper">
                                        <button type="button" class="ame-step-btn is-minus" data-tmpv-pos-step="ey:-1" tabindex="-1" aria-label="Decrease">−</button>
                                        <input type="number" class="tmpv-input" data-tmpv-in-ey data-no-stepper step="1">
                                        <button type="button" class="ame-step-btn is-plus" data-tmpv-pos-step="ey:1" tabindex="-1" aria-label="Increase">+</button>
                                    </div>
                                </label>
                            </div>
                        </div>
                        <label class="tmpv-field">
                            <span class="tmpv-label">${escapeHtml(t('tmpv_field_height'))}</span>
                            <input type="number" class="tmpv-input" data-tmpv-in-height min="0" max="255" step="1">
                        </label>
                        <label class="tmpv-field">
                            <span class="tmpv-label">${escapeHtml(t('tmpv_field_land'))}</span>
                            <select class="tmpv-select" data-tmpv-in-land>
                                ${_tmpvBuildLandOptionsHtml()}
                            </select>
                        </label>
                        <div class="tmpv-field is-full">
                            <span class="tmpv-label">${escapeHtml(t('tmpv_field_ramp'))}</span>
                            <button type="button" class="tmpv-ramp-trigger" data-tmpv-ramp-trigger data-tooltip="${escapeHtml(t('tmpv_ramp_pick_tip'))}">
                                <img src="${TMP_RAMP_IMAGES[0]}" class="tmpv-ramp-thumb" data-tmpv-ramp-thumb alt="">
                                <span class="tmpv-ramp-trigger-label" data-tmpv-ramp-val>0 — Flat</span>
                                <span class="tmpv-ramp-trigger-chev" aria-hidden="true">▾</span>
                            </button>
                        </div>
                        <div class="tmpv-field is-full">
                            <span class="tmpv-label">
                                <span>${escapeHtml(t('tmpv_field_radar'))}</span>
                                <button type="button" class="tmpv-btn" data-tmpv-auto-radar data-tooltip="${escapeHtml(t('tt_tmpv_auto_radar'))}">${ICONS.sparkles || ''}<span>${escapeHtml(t('tmpv_btn_auto_radar'))}</span></button>
                            </span>
                            <div class="tmpv-radar-row">
                                <label class="tmpv-color-pair">
                                    <span>${escapeHtml(t('tmpv_radar_low'))}</span>
                                    <input type="color" class="tmpv-color-input" data-tmpv-in-rleft value="#000000">
                                    <span class="tmpv-color-rgb" data-tmpv-lbl-rleft>0,0,0</span>
                                </label>
                                <label class="tmpv-color-pair">
                                    <span>${escapeHtml(t('tmpv_radar_high'))}</span>
                                    <input type="color" class="tmpv-color-input" data-tmpv-in-rright value="#000000">
                                    <span class="tmpv-color-rgb" data-tmpv-lbl-rright>0,0,0</span>
                                </label>
                            </div>
                        </div>
                        <div class="tmpv-field is-full">
                            <div class="tmpv-toolbar-row" style="gap:12px;">
                                <label class="tmpv-checkbox-row">
                                    <input type="checkbox" data-tmpv-in-dmg>
                                    <span>${escapeHtml(t('tmpv_field_damaged'))}</span>
                                </label>
                                <label class="tmpv-checkbox-row" data-tooltip="${escapeHtml(t('tt_tmpv_apply_all'))}">
                                    <input type="checkbox" data-tmpv-in-apply-all${ctx.applyAll ? ' checked' : ''}>
                                    <span>${escapeHtml(t('tmpv_field_apply_all'))}</span>
                                </label>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;

    const tableHtml = `
        <div class="tmpv-strip-section tmpv-table-section" data-tmpv-table-box>
            <div class="tmpv-strip-header" data-tmpv-table-hdr role="button" tabindex="0">
                <span class="tmpv-strip-toggle">
                    <span data-tmpv-table-chev>${ctx.tableOpen ? '▾' : '▸'}</span>
                    <span>${escapeHtml(t('tmpv_table_title'))}</span>
                </span>
                <span class="tmpv-table-hdr-controls">
                    <label class="tmpv-tbl-only-sel" data-tmpv-table-only-wrap>
                        <input type="checkbox" data-tmpv-table-only${ctx.tableOnlySelected ? ' checked' : ''}>
                        <span>${escapeHtml(t('tmpv_tbl_only_selected'))}</span>
                    </label>
                    <span class="tmpv-table-count-label" data-tmpv-table-count>0</span>
                </span>
            </div>
            <div class="tmpv-table-wrap" data-tmpv-table-wrap${ctx.tableOpen ? '' : ' hidden'}>
                <table class="tmpv-data-table">
                    <thead>
                        <tr>
                            <th>${escapeHtml(t('tmpv_tbl_index'))}</th>
                            <th>${escapeHtml(t('tmpv_field_pos_x'))}</th>
                            <th>${escapeHtml(t('tmpv_field_pos_y'))}</th>
                            <th>${escapeHtml(t('tmpv_tbl_height'))}</th>
                            <th>${escapeHtml(t('tmpv_tbl_extra_x'))}</th>
                            <th>${escapeHtml(t('tmpv_tbl_extra_y'))}</th>
                            <th>${escapeHtml(t('tmpv_tbl_land'))}</th>
                            <th>${escapeHtml(t('tmpv_tbl_ramp'))}</th>
                        </tr>
                    </thead>
                    <tbody data-tmpv-table-body></tbody>
                </table>
            </div>
        </div>
    `;

    return `
        <div class="tmpv-root" tabindex="-1" data-tmpv-root>
            ${headerHtml}
            ${toolbarHtml}
            ${palDrawerHtml}
            <div class="tmpv-workstation">
                <div class="tmpv-ws-tiles">${stripHtml}</div>
                <div class="tmpv-ws-center">
                    ${stageHtml}
                    ${tableHtml}
                </div>
                <div class="tmpv-ws-right">
                    ${editorHtml}
                </div>
            </div>
        </div>
    `;
}

function _tmpvQuerySurfaceDom(container) {
    return {
        root: container.querySelector('[data-tmpv-root]'),
        bVar: container.querySelector('[data-tmpv-b-var]'),
        bGrid: container.querySelector('[data-tmpv-b-grid]'),
        bTiles: container.querySelector('[data-tmpv-b-tiles]'),
        bDims: container.querySelector('[data-tmpv-b-dims]'),
        bExtra: container.querySelector('[data-tmpv-b-extra]'),
        bZdata: container.querySelector('[data-tmpv-b-zdata]'),
        bDmg: container.querySelector('[data-tmpv-b-dmg]'),
        bOvl: container.querySelector('[data-tmpv-b-ovl]'),
        bBadZ: container.querySelector('[data-tmpv-b-badz]'),
        bDirty: container.querySelector('[data-tmpv-b-dirty]'),
        bRo: container.querySelector('[data-tmpv-b-ro]'),
        roBanner: container.querySelector('[data-tmpv-ro-banner]'),
        palPrevBtn: container.querySelector('[data-tmpv-pal-prev]'),
        palBtn: container.querySelector('[data-tmpv-pal-btn]'),
        palStrip: container.querySelector('[data-tmpv-pal-strip]'),
        palLabel: container.querySelector('[data-tmpv-pal-label]'),
        palNextBtn: container.querySelector('[data-tmpv-pal-next]'),
        palPinBtn: container.querySelector('[data-tmpv-pal-pin]'),
        palDrawerBtn: container.querySelector('[data-tmpv-pal-drawer-btn]'),
        palDrawer: container.querySelector('[data-tmpv-pal-drawer]'),
        palDrawerName: container.querySelector('[data-tmpv-pal-drawer-name]'),
        palGrid: container.querySelector('[data-tmpv-pal-grid]'),
        palReadout: container.querySelector('[data-tmpv-pal-readout]'),
        palRSwatch: container.querySelector('[data-tmpv-pal-rswatch]'),
        palRText: container.querySelector('[data-tmpv-pal-rtext]'),
        modeSel: container.querySelector('[data-tmpv-mode-sel]'),
        viewBtn: container.querySelector('[data-tmpv-view-btn]'),
        toolsBtn: container.querySelector('[data-tmpv-tools-btn]'),
        moveToolBtn: container.querySelector('[data-tmpv-move-tool]'),
        zoomSlot: container.querySelector('[data-tmpv-zoom-slot]'),
        tableToggleBtn: container.querySelector('[data-tmpv-table-toggle]'),
        undoBtn: container.querySelector('[data-tmpv-undo]'),
        redoBtn: container.querySelector('[data-tmpv-redo]'),
        saveBtn: container.querySelector('[data-tmpv-save]'),
        saveAsBtn: container.querySelector('[data-tmpv-save-as]'),
        stage: container.querySelector('[data-tmpv-stage]'),
        canvasStack: container.querySelector('[data-tmpv-canvas-stack]'),
        canvas: container.querySelector('[data-tmpv-canvas]'),
        zpreviewLayer: container.querySelector('[data-tmpv-zpreview-layer]'),
        ztestLayer: container.querySelector('[data-tmpv-ztest-layer]'),
        ztestBar: container.querySelector('[data-tmpv-ztest-bar]'),
        ztestSpriteSel: container.querySelector('[data-tmpv-ztest-sprite]'),
        ztestBgSel: container.querySelector('[data-tmpv-ztest-bg]'),
        ztestAutoH: container.querySelector('[data-tmpv-ztest-autoh]'),
        ztestHeightIn: container.querySelector('[data-tmpv-ztest-height]'),
        ztestAdjustIn: container.querySelector('[data-tmpv-ztest-adjust]'),
        ztestGradSel: container.querySelector('[data-tmpv-ztest-grad]'),
        ztestStatus: container.querySelector('[data-tmpv-ztest-status]'),
        auditBar: container.querySelector('[data-tmpv-audit-bar]'),
        auditSubBtns: Array.from(container.querySelectorAll('[data-tmpv-audit-sub]')),
        auditScaleSel: container.querySelector('[data-tmpv-audit-scale]'),
        auditRefSel: container.querySelector('[data-tmpv-audit-ref]'),
        auditChips: container.querySelector('[data-tmpv-audit-chips]'),
        auditReadout: container.querySelector('[data-tmpv-audit-readout]'),
        igridCanvas: container.querySelector('[data-tmpv-igrid]'),
        pgridCanvas: container.querySelector('[data-tmpv-pgrid]'),
        dragLayer: container.querySelector('[data-tmpv-drag-layer]'),
        marqueeBox: container.querySelector('[data-tmpv-marquee]'),
        emptyEl: container.querySelector('[data-tmpv-empty]'),
        dragBadge: container.querySelector('[data-tmpv-drag-badge]'),
        zLegend: container.querySelector('[data-tmpv-z-legend]'),
        landLegend: container.querySelector('[data-tmpv-land-legend]'),
        eyeBar: container.querySelector('[data-tmpv-eye-bar]'),
        eyeSwatch: container.querySelector('[data-tmpv-eye-swatch]'),
        eyeText: container.querySelector('[data-tmpv-eye-text]'),
        stripHdr: container.querySelector('[data-tmpv-strip-hdr]'),
        stripChev: container.querySelector('[data-tmpv-strip-chev]'),
        stripSel: container.querySelector('[data-tmpv-strip-sel]'),
        stripBody: container.querySelector('[data-tmpv-strip-body]'),
        actBtns: Array.from(container.querySelectorAll('[data-tmpv-act]')),
        newExtraBtn: container.querySelector('[data-tmpv-new-extra]'),
        bondBtn: container.querySelector('[data-tmpv-bond]'),
        tileList: container.querySelector('[data-tmpv-tile-list]'),
        edSlot: container.querySelector('[data-tmpv-ed-slot]'),
        edBody: container.querySelector('[data-tmpv-ed-body]'),
        edEmpty: container.querySelector('[data-tmpv-ed-empty]'),
        edForm: container.querySelector('[data-tmpv-ed-form]'),
        inX: container.querySelector('[data-tmpv-in-x]'),
        inY: container.querySelector('[data-tmpv-in-y]'),
        inEX: container.querySelector('[data-tmpv-in-ex]'),
        inEY: container.querySelector('[data-tmpv-in-ey]'),
        posStepBtns: Array.from(container.querySelectorAll('[data-tmpv-pos-step]')),
        inHeight: container.querySelector('[data-tmpv-in-height]'),
        inLand: container.querySelector('[data-tmpv-in-land]'),
        rampTrigger: container.querySelector('[data-tmpv-ramp-trigger]'),
        rampThumb: container.querySelector('[data-tmpv-ramp-thumb]'),
        rampVal: container.querySelector('[data-tmpv-ramp-val]'),
        autoRadarBtn: container.querySelector('[data-tmpv-auto-radar]'),
        inRLeft: container.querySelector('[data-tmpv-in-rleft]'),
        lblRLeft: container.querySelector('[data-tmpv-lbl-rleft]'),
        inRRight: container.querySelector('[data-tmpv-in-rright]'),
        lblRRight: container.querySelector('[data-tmpv-lbl-rright]'),
        inDmg: container.querySelector('[data-tmpv-in-dmg]'),
        inApplyAll: container.querySelector('[data-tmpv-in-apply-all]'),
        zgenBox: container.querySelector('[data-tmpv-zgen-box]'),
        zgenHdr: container.querySelector('[data-tmpv-zgen-hdr]'),
        zgenChev: container.querySelector('[data-tmpv-zgen-chev]'),
        zgenBadge: container.querySelector('[data-tmpv-zgen-badge]'),
        zgenBody: container.querySelector('[data-tmpv-zgen-body]'),
        zpreEmpty: container.querySelector('[data-tmpv-zpre-empty]'),
        zpreCellGrp: container.querySelector('[data-tmpv-zpre-cell-grp]'),
        zpreCellGrid: container.querySelector('[data-tmpv-zpre-cell-grid]'),
        zpreExtraGrp: container.querySelector('[data-tmpv-zpre-extra-grp]'),
        zpreExtraGrid: container.querySelector('[data-tmpv-zpre-extra-grid]'),
        zgenMin: container.querySelector('[data-tmpv-zgen-min]'),
        zgenMax: container.querySelector('[data-tmpv-zgen-max]'),
        zimgBtns: Array.from(container.querySelectorAll('[data-tmpv-zimg]')),
        tableHdr: container.querySelector('[data-tmpv-table-hdr]'),
        tableChev: container.querySelector('[data-tmpv-table-chev]'),
        tableOnlyWrap: container.querySelector('[data-tmpv-table-only-wrap]'),
        tableOnlyChk: container.querySelector('[data-tmpv-table-only]'),
        tableCount: container.querySelector('[data-tmpv-table-count]'),
        tableWrap: container.querySelector('[data-tmpv-table-wrap]'),
        tableBody: container.querySelector('[data-tmpv-table-body]')
    };
}

function _tmpvFindTile(ctx, slot) {
    if (!ctx || !ctx.info || !Array.isArray(ctx.info.tiles) || slot === null || slot === undefined || slot < 0) {
        return null;
    }
    const direct = ctx.info.tiles[slot];
    if (direct && Number(direct.slot) === Number(slot)) return direct;
    return ctx.info.tiles.find((tile) => tile && Number(tile.slot) === Number(slot)) || null;
}

function _tmpvRenderPaletteDrawer(surface, ctx) {
    if (!surface || !surface.dom || !surface.dom.palGrid) return;
    const d = surface.dom;
    const colors = ctx.hoverPaletteColors || ctx.activePaletteColors || _tmpvBuildGrayscalePalette();
    const effPal = _tmpvEffectivePalette(ctx);
    if (d.palDrawerName) {
        d.palDrawerName.textContent = effPal ? effPal.name : t('tmpv_no_palette');
    }
    if (d.palDrawer) {
        d.palDrawer.hidden = !ctx.palDrawerOpen;
    }
    if (!ctx.palDrawerOpen) return;

    if (d.palGrid.children.length !== 256) {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < 256; i++) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tmpv-pal-swatch';
            btn.setAttribute('data-sw-idx', String(i));
            frag.appendChild(btn);
        }
        d.palGrid.innerHTML = '';
        d.palGrid.appendChild(frag);
    }
    const nodes = d.palGrid.children;
    for (let i = 0; i < 256; i++) {
        const c = colors[i] || [i, i, i];
        nodes[i].style.backgroundColor = `rgb(${c[0]},${c[1]},${c[2]})`;
    }
}

function _tmpvRefreshPaletteUiOnSurface(surface, ctx) {
    if (!surface || !surface.dom) return;
    const d = surface.dom;
    const effPal = _tmpvEffectivePalette(ctx);
    const label = effPal ? effPal.name : t('tmpv_no_palette');
    const strip = effPal && Array.isArray(effPal.previewStrip) && effPal.previewStrip.length > 0
        ? effPal.previewStrip
        : _tmpvSamplePreviewStrip(ctx.hoverPaletteColors || ctx.activePaletteColors);
    if (d.palLabel) d.palLabel.textContent = label;
    if (d.palStrip) d.palStrip.innerHTML = _tmpvBuildStripSpansHtml(strip);
    if (d.palBtn) {
        const palPath = effPal ? (effPal.fullPathTooltip || effPal.name || '') : '';
        d.palBtn.setAttribute('data-hk-pal-path', palPath);
        d.palBtn.setAttribute('data-tooltip', getPalettePillTooltip({ path: palPath, defaultTipKey: 'tt_tmpv_palette' }));
    }
    if (d.palPinBtn && !ctx.isPip) {
        const tab = getActiveTab();
        const isPinned = Boolean(
            tab && tab.pinnedPalette && ctx.activePalette
            && _tmpvTargetKey(tab.pinnedPalette.target) === _tmpvTargetKey(ctx.activePalette.target)
        );
        d.palPinBtn.classList.toggle('pinned', isPinned);
    }
    if (d.palDrawerBtn) d.palDrawerBtn.classList.toggle('is-active', Boolean(ctx.palDrawerOpen));
    _tmpvRenderPaletteDrawer(surface, ctx);
}

function _tmpvRefreshAllPaletteUi(ctx) {
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvRefreshPaletteUiOnSurface(surfaces[i], ctx);
    }
}

function _tmpvSyncTileListSelectionClasses(listEl, ctx) {
    if (!listEl) return;
    const ro = _tmpvIsReadOnly(ctx);
    const rows = listEl.querySelectorAll('.tmpv-tile-row[data-tmpv-slot]');
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const slot = Number(row.getAttribute('data-tmpv-slot'));
        const part = row.getAttribute('data-tmpv-part') === 'extra' ? 'extra' : 'base';
        const isSel = _tmpvIsRowSelected(ctx, slot, part);
        const isAct = ctx.selectedSlot === slot && (ctx.bondSelection || ctx.activePart === part);
        const isHov = ctx.hoveredSlot === slot;
        const canDrag = !ro && !ctx.saving && (part === 'base' || (!ctx.bondSelection && part === 'extra'));
        row.draggable = canDrag;
        row.classList.toggle('is-draggable', canDrag);
        row.classList.toggle('is-selected', isSel);
        row.classList.toggle('is-active', isAct);
        row.classList.toggle('is-hovered', isHov);
        row.setAttribute('aria-selected', isSel ? 'true' : 'false');
    }
    const imgBoxes = listEl.querySelectorAll('.tmpv-thumb-box.is-img');
    for (let i = 0; i < imgBoxes.length; i++) {
        const box = imgBoxes[i];
        for (let b = 0; b < _TMPV_BG_MODES.length; b++) {
            box.classList.toggle(`bg-${_TMPV_BG_MODES[b]}`, ctx.bgMode === _TMPV_BG_MODES[b]);
        }
    }
}

function _tmpvRenderTileList(surface, ctx) {
    if (!surface || !surface.dom || !surface.dom.tileList || !ctx.info) return;
    const d = surface.dom;
    const tiles = Array.isArray(ctx.info.tiles) ? ctx.info.tiles : [];
    const isClassic = Boolean(ctx.isClassicReadOnly);
    const sig = `${ctx.sessionId}|${ctx.mutationRev}|${isClassic ? 1 : 0}`;

    if (surface.tileListSig !== sig) {
        surface.tileListSig = sig;
        const parts = [];
        let presentCount = 0;
        for (let i = 0; i < tiles.length; i++) {
            const tile = tiles[i];
            if (!tile || !tile.present) continue;
            presentCount++;
            const slot = Number(tile.slot);
            const hasOvl = Boolean(tile.overlapping);
            const badZ = Number(tile.invalidZCount) || 0;
            const flags = [];
            if (hasOvl) flags.push(`<span class="tmpv-pill is-overlap">${escapeHtml(t('tmpv_pill_overlap'))}</span>`);
            if (badZ > 0) flags.push(`<span class="tmpv-pill is-invalid-z">${escapeHtml(t('tmpv_pill_invalid_z', { count: badZ }))}</span>`);
            if (!isClassic && tile.hasDamaged) flags.push(`<span class="tmpv-pill is-dmg">${escapeHtml(t('tmpv_pill_dmg'))}</span>`);
            const zBoxHtml = isClassic ? '' : (
                tile.hasZData
                    ? `<span class="tmpv-thumb-box is-z"><canvas class="tmpv-thumb-canvas" data-thumb-key="${slot}:1"></canvas></span>`
                    : `<span class="tmpv-thumb-box is-z"><span class="tmpv-thumb-empty">—</span></span>`
            );
            const rowCls = `tmpv-tile-row is-base${hasOvl ? ' is-overlap' : ''}${badZ > 0 ? ' is-invalid-z' : ''}`;
            parts.push(`
                <div class="${rowCls}" role="option" tabindex="-1" data-tmpv-slot="${slot}" data-tmpv-part="base">
                    <span class="tmpv-row-idx">#${slot}</span>
                    <div class="tmpv-thumb-pair">
                        <span class="tmpv-thumb-box is-img bg-${escapeHtml(ctx.bgMode)}"><canvas class="tmpv-thumb-canvas" data-thumb-key="${slot}:0"></canvas></span>
                        ${zBoxHtml}
                    </div>
                    ${flags.length > 0 ? `<div class="tmpv-row-meta"><div class="tmpv-row-badges">${flags.join('')}</div></div>` : ''}
                </div>
            `);

            if (!isClassic && tile.hasExtra) {
                const ezBoxHtml = tile.hasExtraZ
                    ? `<span class="tmpv-thumb-box is-z"><canvas class="tmpv-thumb-canvas" data-thumb-key="${slot}:3"></canvas></span>`
                    : `<span class="tmpv-thumb-box is-z"><span class="tmpv-thumb-empty">—</span></span>`;
                const exCls = `tmpv-tile-row is-extra${hasOvl ? ' is-overlap' : ''}${badZ > 0 ? ' is-invalid-z' : ''}`;
                parts.push(`
                    <div class="${exCls}" role="option" tabindex="-1" data-tmpv-slot="${slot}" data-tmpv-part="extra">
                        <div class="tmpv-thumb-pair">
                            <span class="tmpv-thumb-box is-img bg-${escapeHtml(ctx.bgMode)}"><canvas class="tmpv-thumb-canvas" data-thumb-key="${slot}:2"></canvas></span>
                            ${ezBoxHtml}
                        </div>
                    </div>
                `);
            }
        }
        d.tileList.innerHTML = presentCount > 0
            ? parts.join('')
            : `<div class="tmpv-eye-idle">${escapeHtml(t('tmpv_list_empty'))}</div>`;
        _tmpvPaintAllThumbCanvases(ctx);
    }

    _tmpvSyncTileListSelectionClasses(d.tileList, ctx);

    const selSlots = _tmpvSelectedSlots(ctx);
    if (d.stripSel) {
        if (selSlots.length > 1) {
            d.stripSel.textContent = t('tmpv_sel_count', { count: selSlots.length });
            d.stripSel.hidden = false;
        } else if (selSlots.length === 1) {
            const st = _tmpvFindTile(ctx, selSlots[0]);
            if (st && st.present) {
                d.stripSel.textContent = `${t('tmpv_eye_tile')} #${st.slot}`;
                d.stripSel.hidden = false;
            } else {
                d.stripSel.hidden = true;
            }
        } else {
            d.stripSel.hidden = true;
        }
    }

    const ro = _tmpvIsReadOnly(ctx);
    const presentSlots = _tmpvPresentSlots(ctx);
    const selSet = new Set(selSlots);
    let canMoveUp = false;
    let canMoveDown = false;
    if (selSlots.length > 0 && presentSlots.length > 1) {
        for (let k = 1; k < presentSlots.length; k++) {
            if (selSet.has(presentSlots[k]) && !selSet.has(presentSlots[k - 1])) {
                canMoveUp = true;
                break;
            }
        }
        for (let k = 0; k < presentSlots.length - 1; k++) {
            if (selSet.has(presentSlots[k]) && !selSet.has(presentSlots[k + 1])) {
                canMoveDown = true;
                break;
            }
        }
    }
    const anySelHasExtra = selSlots.some((s) => {
        const tile = _tmpvFindTile(ctx, s);
        return Boolean(tile && tile.hasExtra);
    });
    for (let i = 0; i < d.actBtns.length; i++) {
        const btn = d.actBtns[i];
        const act = btn.getAttribute('data-tmpv-act');
        if (act === 'add') btn.disabled = ro || ctx.saving;
        else if (act === 'duplicate') btn.disabled = ro || ctx.saving || selSlots.length === 0;
        else if (act === 'delete') btn.disabled = ro || ctx.saving || selSlots.length === 0;
        else if (act === 'clear-extra') btn.disabled = ro || ctx.saving || !anySelHasExtra;
        else if (act === 'move-up') btn.disabled = ro || ctx.saving || !canMoveUp;
        else if (act === 'move-down') btn.disabled = ro || ctx.saving || !canMoveDown;
    }
    if (d.bondBtn) {
        d.bondBtn.classList.toggle('is-active', Boolean(ctx.bondSelection));
    }
}

function _tmpvRenderDataTable(surface, ctx) {
    if (!surface || !surface.dom || !ctx.info) return;
    const d = surface.dom;
    const tiles = Array.isArray(ctx.info.tiles) ? ctx.info.tiles : [];
    const present = tiles.filter((tile) => tile && tile.present);
    const selSet = new Set(_tmpvSelectedSlots(ctx));
    const selectedCount = present.reduce((acc, tile) => acc + (selSet.has(Number(tile.slot)) ? 1 : 0), 0);
    const onlySel = Boolean(ctx.tableOnlySelected);
    const visible = onlySel ? present.filter((tile) => selSet.has(Number(tile.slot))) : present;

    if (d.tableOnlyChk) d.tableOnlyChk.checked = onlySel;
    if (d.tableCount) {
        if (onlySel) {
            d.tableCount.textContent = t('tmpv_tbl_shown', { count: _tmpvFormatCount(visible.length) });
        } else if (selectedCount > 0) {
            d.tableCount.textContent = t('tmpv_tbl_sel_total', {
                selected: _tmpvFormatCount(selectedCount),
                total: _tmpvFormatCount(present.length)
            });
        } else {
            d.tableCount.textContent = t('tmpv_tbl_total', { total: _tmpvFormatCount(present.length) });
        }
    }
    if (d.tableWrap) d.tableWrap.hidden = !ctx.tableOpen;
    if (d.tableChev) d.tableChev.textContent = ctx.tableOpen ? '▾' : '▸';
    if (!ctx.tableOpen || !d.tableBody) return;

    if (visible.length === 0) {
        d.tableBody.innerHTML = `<tr><td colspan="8" class="is-empty-msg">${escapeHtml(t('tmpv_tbl_empty'))}</td></tr>`;
        return;
    }

    const isClassic = Boolean(ctx.isClassicReadOnly);
    const rows = [];
    for (let i = 0; i < visible.length; i++) {
        const tile = visible[i];
        const slot = Number(tile.slot);
        const isSel = selSet.has(slot);
        const isAct = ctx.selectedSlot === slot;
        const hasOvl = Boolean(tile.overlapping);
        const badZ = Number(tile.invalidZCount) || 0;
        const hasEx = !isClassic && Boolean(tile.hasExtra);
        const exX = hasEx ? String(Number(tile.extraX) || 0) : '-';
        const exY = hasEx ? String(Number(tile.extraY) || 0) : '-';
        const landId = Number(tile.landType) || 0;
        const landName = _tmpvLandNameOnly(landId);
        const landLabel = landName ? `${landId} - ${landName}` : String(landId);
        const rampId = Number(tile.rampType) || 0;
        const rampLabel = isClassic ? '-' : `${rampId} - ${_tmpvRampName(rampId)}`;
        const cls = `tmpv-data-row${isSel ? ' is-selected' : ''}${isAct ? ' is-active' : ''}${hasOvl ? ' is-overlap' : ''}${badZ > 0 ? ' is-invalid-z' : ''}`;
        rows.push(`
            <tr class="${cls}" data-tmpv-tbl-slot="${slot}">
                <td class="is-idx">${slot}</td>
                <td>${Number(tile.x) || 0}</td>
                <td>${Number(tile.y) || 0}</td>
                <td>${isClassic ? '-' : (Number(tile.height) || 0)}</td>
                <td class="is-extra-coord">${escapeHtml(exX)}</td>
                <td class="is-extra-coord">${escapeHtml(exY)}</td>
                <td class="is-label">${escapeHtml(landLabel)}</td>
                <td class="is-label">${escapeHtml(rampLabel)}</td>
            </tr>
        `);
    }
    d.tableBody.innerHTML = rows.join('');
}

function _tmpvUniformProp(tiles, getter) {
    if (!tiles || tiles.length === 0) return { mixed: false, value: null };
    const first = getter(tiles[0]);
    for (let i = 1; i < tiles.length; i++) {
        if (getter(tiles[i]) !== first) return { mixed: true, value: null };
    }
    return { mixed: false, value: first };
}

function _tmpvRefreshEditorForm(surface, ctx) {
    if (!surface || !surface.dom || ctx.isClassicReadOnly) return;
    const d = surface.dom;
    const selSlots = _tmpvSelectedSlots(ctx);
    const targetSlots = ctx.applyAll ? _tmpvPresentSlots(ctx) : selSlots;
    const targetTiles = targetSlots.map((s) => _tmpvFindTile(ctx, s)).filter((tile) => tile && tile.present);
    const hasValid = targetTiles.length > 0;
    const isSingle = selSlots.length === 1;
    const singleTile = isSingle ? _tmpvFindTile(ctx, selSlots[0]) : null;
    const ro = _tmpvIsReadOnly(ctx);

    if (d.edSlot) {
        if (selSlots.length > 1) {
            d.edSlot.textContent = t('tmpv_sel_count', { count: selSlots.length });
            d.edSlot.hidden = false;
        } else if (singleTile && singleTile.present) {
            d.edSlot.textContent = `#${singleTile.slot} (${Number(singleTile.x) || 0},${Number(singleTile.y) || 0})`;
            d.edSlot.hidden = false;
        } else {
            d.edSlot.hidden = true;
        }
    }
    if (d.edEmpty) d.edEmpty.hidden = hasValid;
    if (d.edForm) d.edForm.hidden = !hasValid;

    // Sync Z-Data panel header, predefined PNG grids, and Extra-Image generator
    const selectedParts = _tmpvBuildSelectedParts(ctx);
    const hasBaseSel = selSlots.length > 0 && (ctx.bondSelection || Array.from(ctx.selectedKeys).some((k) => k.endsWith(':base')));
    const hasExtraPartSel = selSlots.length > 0 && (ctx.bondSelection || Array.from(ctx.selectedKeys).some((k) => k.endsWith(':extra')));
    const hasExtraTiles = selSlots.some((s) => {
        const tile = _tmpvFindTile(ctx, s);
        return Boolean(tile && tile.present && tile.hasExtra);
    });
    const gt = _tmpvGameTypeForInfo(ctx.info);
    const isCustom = _tmpvIsCustomIso(ctx.info);
    const bw = Number(ctx.info && ctx.info.blockWidth) || 60;
    const bh = Number(ctx.info && ctx.info.blockHeight) || 30;
    const zpreKey = isCustom ? `custom:${bw}x${bh}:${gt}` : gt;

    if (d.zgenBody) d.zgenBody.hidden = !ctx.zgenOpen;
    if (d.zgenChev) d.zgenChev.textContent = ctx.zgenOpen ? '▾' : '▸';
    if (d.zgenBadge) {
        d.zgenBadge.textContent = t('tmpv_zgen_targets', { count: selectedParts.length });
    }
    if (d.zpreEmpty) d.zpreEmpty.hidden = hasBaseSel || hasExtraPartSel;
    if (d.zpreCellGrp) d.zpreCellGrp.hidden = !hasBaseSel;
    if (d.zpreExtraGrp) d.zpreExtraGrp.hidden = !hasExtraPartSel;
    if (surface.zpreGameType !== zpreKey) {
        surface.zpreGameType = zpreKey;
        const zDict = TMP_PREDEFINED_ZDATA[gt] || TMP_PREDEFINED_ZDATA.ra2;
        if (d.zpreCellGrid) {
            d.zpreCellGrid.innerHTML = _TMPV_ZPRE_CELL_IDS.map((id) => {
                const src = isCustom ? (_tmpvBuildDynamicCellZPreviewUri(bw, bh, id) || zDict[id]) : zDict[id];
                return `<button type="button" class="tmpv-zpre-btn" data-tmpv-zpre-id="${id}" data-tmpv-zpre-target="base"><img src="${src}" alt="#${id}"><span>#${id}</span></button>`;
            }).join('');
        }
        if (d.zpreExtraGrid) {
            d.zpreExtraGrid.innerHTML = _TMPV_ZPRE_EXTRA_IDS.map((id) => (
                `<button type="button" class="tmpv-zpre-btn" data-tmpv-zpre-id="${id}" data-tmpv-zpre-target="extra"><img src="${zDict[id]}" alt="#${id}"><span>#${id}</span></button>`
            )).join('');
        }
    }
    if (d.zpreCellGrid) {
        d.zpreCellGrid.querySelectorAll('[data-tmpv-zpre-id]').forEach((b) => { b.disabled = ro || ctx.saving || !hasBaseSel; });
    }
    if (d.zpreExtraGrid) {
        d.zpreExtraGrid.querySelectorAll('[data-tmpv-zpre-id]').forEach((b) => { b.disabled = ro || ctx.saving || !hasExtraPartSel; });
    }
    if (d.zgenMin) {
        if (document.activeElement !== d.zgenMin) d.zgenMin.value = String(ctx.zgenMin);
        d.zgenMin.disabled = ro || ctx.saving || !hasExtraTiles;
    }
    if (d.zgenMax) {
        if (document.activeElement !== d.zgenMax) d.zgenMax.value = String(ctx.zgenMax);
        d.zgenMax.disabled = ro || ctx.saving || !hasExtraTiles;
    }
    if (d.zimgBtns) {
        for (let i = 0; i < d.zimgBtns.length; i++) {
            d.zimgBtns[i].disabled = ro || ctx.saving || !hasExtraTiles;
        }
    }

    if (!hasValid) return;

    const canEditPos = !ro && !ctx.saving && Boolean(singleTile && singleTile.present);
    const canStepBasePos = !ro && !ctx.saving && selSlots.length > 0;
    const canEditExtraPos = canEditPos && Boolean(singleTile && singleTile.hasExtra);
    const canStepExtraPos = !ro && !ctx.saving && hasExtraTiles;
    const syncStepperWrap = (inp, stepDisabled) => {
        const wrap = inp && inp.closest ? inp.closest('.ame-num-stepper') : null;
        if (wrap) wrap.classList.toggle('is-disabled', Boolean(stepDisabled));
    };
    if (d.inX && document.activeElement !== d.inX) {
        d.inX.value = singleTile ? String(Number(singleTile.x) || 0) : '';
        d.inX.placeholder = singleTile ? '' : '—';
        d.inX.disabled = !canEditPos;
    }
    syncStepperWrap(d.inX, !canStepBasePos);
    if (d.inY && document.activeElement !== d.inY) {
        d.inY.value = singleTile ? String(Number(singleTile.y) || 0) : '';
        d.inY.placeholder = singleTile ? '' : '—';
        d.inY.disabled = !canEditPos;
    }
    syncStepperWrap(d.inY, !canStepBasePos);
    if (d.inEX && document.activeElement !== d.inEX) {
        d.inEX.value = (singleTile && singleTile.hasExtra) ? String(Number(singleTile.extraX) || 0) : '';
        d.inEX.placeholder = '—';
        d.inEX.disabled = !canEditExtraPos;
    }
    syncStepperWrap(d.inEX, !canStepExtraPos);
    if (d.inEY && document.activeElement !== d.inEY) {
        d.inEY.value = (singleTile && singleTile.hasExtra) ? String(Number(singleTile.extraY) || 0) : '';
        d.inEY.placeholder = '—';
        d.inEY.disabled = !canEditExtraPos;
    }
    syncStepperWrap(d.inEY, !canStepExtraPos);
    if (Array.isArray(d.posStepBtns)) {
        for (let i = 0; i < d.posStepBtns.length; i++) {
            const btn = d.posStepBtns[i];
            const spec = btn.getAttribute('data-tmpv-pos-step') || '';
            const isExtraStep = spec.startsWith('ex:') || spec.startsWith('ey:');
            btn.disabled = isExtraStep ? !canStepExtraPos : !canStepBasePos;
        }
    }

    const uHeight = _tmpvUniformProp(targetTiles, (tile) => _tmpvClampByte(tile.height));
    if (d.inHeight && document.activeElement !== d.inHeight) {
        d.inHeight.value = uHeight.mixed ? '' : String(uHeight.value);
        d.inHeight.placeholder = uHeight.mixed ? '—' : '';
        d.inHeight.disabled = ro || ctx.saving;
    }

    const uLand = _tmpvUniformProp(targetTiles, (tile) => (Number(tile.landType) || 0) & 0x0F);
    if (d.inLand) {
        d.inLand.value = uLand.mixed ? '' : String(uLand.value);
        d.inLand.disabled = ro || ctx.saving;
    }

    const uRamp = _tmpvUniformProp(targetTiles, (tile) => Number(tile.rampType) || 0);
    if (d.rampVal) {
        if (uRamp.mixed) {
            d.rampVal.textContent = t('tmpv_mixed_opt');
        } else {
            const rName = _tmpvRampName(uRamp.value);
            d.rampVal.textContent = `${uRamp.value} - ${rName}`;
        }
    }
    if (d.rampThumb) {
        const imgIdx = uRamp.mixed ? 0 : Math.min(20, Math.max(0, uRamp.value));
        d.rampThumb.src = TMP_RAMP_IMAGES[imgIdx] || TMP_RAMP_IMAGES[0];
        d.rampThumb.style.opacity = uRamp.mixed ? '0.45' : '1';
    }
    if (d.rampTrigger) {
        d.rampTrigger.disabled = ro || ctx.saving;
        d.rampTrigger.dataset.currentRamp = uRamp.mixed ? '' : String(uRamp.value);
    }

    const refTile = singleTile || targetTiles[0];
    const rLeft = Array.isArray(refTile.radarLeft) ? refTile.radarLeft : [0, 0, 0];
    const rRight = Array.isArray(refTile.radarRight) ? refTile.radarRight : [0, 0, 0];
    const uRL = _tmpvUniformProp(targetTiles, (tile) => _tmpvRgbToHex(tile.radarLeft || [0, 0, 0]));
    const uRR = _tmpvUniformProp(targetTiles, (tile) => _tmpvRgbToHex(tile.radarRight || [0, 0, 0]));
    if (d.inRLeft) {
        d.inRLeft.value = _tmpvRgbToHex(rLeft).toLowerCase();
        d.inRLeft.disabled = ro || ctx.saving;
    }
    if (d.lblRLeft) {
        d.lblRLeft.textContent = uRL.mixed
            ? '—'
            : `${_tmpvClampByte(rLeft[0])},${_tmpvClampByte(rLeft[1])},${_tmpvClampByte(rLeft[2])}`;
    }
    if (d.inRRight) {
        d.inRRight.value = _tmpvRgbToHex(rRight).toLowerCase();
        d.inRRight.disabled = ro || ctx.saving;
    }
    if (d.lblRRight) {
        d.lblRRight.textContent = uRR.mixed
            ? '—'
            : `${_tmpvClampByte(rRight[0])},${_tmpvClampByte(rRight[1])},${_tmpvClampByte(rRight[2])}`;
    }
    if (d.autoRadarBtn) d.autoRadarBtn.disabled = ro || ctx.saving;

    const uDmg = _tmpvUniformProp(targetTiles, (tile) => Boolean(tile.hasDamaged));
    if (d.inDmg) {
        d.inDmg.indeterminate = uDmg.mixed;
        d.inDmg.checked = !uDmg.mixed && Boolean(uDmg.value);
        d.inDmg.disabled = ro || ctx.saving;
    }
    if (d.inApplyAll) {
        d.inApplyAll.checked = Boolean(ctx.applyAll);
        d.inApplyAll.disabled = ro || ctx.saving;
    }
}

function _tmpvRefreshAllEditorForms(ctx) {
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvRefreshEditorForm(surfaces[i], ctx);
    }
}

function _tmpvRefreshSurfaceChrome(surface, ctx) {
    if (!surface || !surface.dom || !ctx || !ctx.info) return;
    const d = surface.dom;
    const info = ctx.info;
    const ro = _tmpvIsReadOnly(ctx);
    const tiles = Array.isArray(info.tiles) ? info.tiles : [];

    let ovlCount = 0;
    let badZTotal = 0;
    for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        if (!tile || !tile.present) continue;
        if (tile.overlapping) ovlCount++;
        badZTotal += Number(tile.invalidZCount) || 0;
    }

    if (d.bVar) d.bVar.textContent = _tmpvVariantLabel(info.variant, info.blockWidth, info.blockHeight);
    if (d.bGrid) d.bGrid.textContent = `${info.blocksX}×${info.blocksY}`;
    if (d.bTiles) {
        d.bTiles.textContent = t('tmpv_badge_tiles', {
            valid: _tmpvFormatCount(info.validTileCount),
            total: _tmpvFormatCount(info.totalSlots)
        });
    }
    if (d.bDims) d.bDims.textContent = `${info.canvasWidth}×${info.canvasHeight}`;
    if (d.bExtra) {
        const n = Number(info.extraTileCount) || 0;
        d.bExtra.hidden = n <= 0;
        if (n > 0) d.bExtra.textContent = t('tmpv_badge_extra', { count: _tmpvFormatCount(n) });
    }
    if (d.bZdata) {
        const n = Number(info.zDataTileCount) || 0;
        d.bZdata.hidden = n <= 0;
        if (n > 0) d.bZdata.textContent = t('tmpv_badge_zdata', { count: _tmpvFormatCount(n) });
    }
    if (d.bDmg) {
        const n = Number(info.damagedTileCount) || 0;
        d.bDmg.hidden = n <= 0;
        if (n > 0) d.bDmg.textContent = t('tmpv_badge_damaged', { count: _tmpvFormatCount(n) });
    }
    if (d.bOvl) {
        d.bOvl.hidden = ovlCount <= 0;
        if (ovlCount > 0) d.bOvl.textContent = t('tmpv_badge_overlap', { count: _tmpvFormatCount(ovlCount) });
    }
    if (d.bBadZ) {
        d.bBadZ.hidden = badZTotal <= 0;
        if (badZTotal > 0) d.bBadZ.textContent = t('tmpv_badge_invalid_z', { count: _tmpvFormatCount(badZTotal) });
    }
    if (d.bDirty) d.bDirty.hidden = !ctx.dirty;
    if (d.bRo) d.bRo.hidden = !ro;
    if (d.roBanner) d.roBanner.hidden = !ro;

    if (d.modeSel) {
        if (d.modeSel.value !== ctx.viewMode) d.modeSel.value = ctx.viewMode;
        Array.from(d.modeSel.options).forEach((opt) => {
            opt.disabled = !_tmpvIsModeAllowedForDoc(ctx, opt.value);
        });
        const modeDef = _TMPV_VIEW_MODES.find((m) => m.id === ctx.viewMode);
        if (modeDef && modeDef.tipKey) {
            d.modeSel.setAttribute('data-tooltip', t(modeDef.tipKey));
        }
    }

    if (d.moveToolBtn) {
        d.moveToolBtn.disabled = ro || ctx.saving;
        d.moveToolBtn.classList.toggle('is-active', Boolean(!ro && ctx.moveTool));
    }
    if (d.tableToggleBtn) {
        d.tableToggleBtn.classList.toggle('is-active', Boolean(ctx.tableOpen));
    }
    if (d.newExtraBtn) {
        d.newExtraBtn.disabled = ro || ctx.saving || _tmpvSelectedSlots(ctx).length === 0;
    }

    if (d.zLegend) d.zLegend.hidden = ctx.viewMode !== 'zdata';
    if (d.landLegend) d.landLegend.hidden = ctx.viewMode !== 'land_type';
    _tmpvSyncZTestBarUi(surface, ctx);
    _tmpvSyncAuditBarUi(surface, ctx);

    if (d.stage) {
        const hasIsoGrid = Boolean(ctx.gridStyle && ctx.gridStyle !== 'none');
        d.stage.classList.toggle('has-isogrid', hasIsoGrid);
        for (let i = 0; i < _TMPV_BG_MODES.length; i++) {
            const activeBg = ctx.bgMode === _TMPV_BG_MODES[i];
            d.stage.classList.toggle(`bg-${_TMPV_BG_MODES[i]}`, activeBg);
            if (d.canvasStack) {
                d.canvasStack.classList.toggle(`bg-${_TMPV_BG_MODES[i]}`, activeBg);
            }
        }
        d.stage.classList.toggle('is-move-mode', Boolean(!ro && ctx.moveTool));
    }
    if (surface.zoomCtrl) {
        const pct = ctx.zoom === 'fit'
            ? Math.round((surface.lastScale || 1) * 100)
            : Math.round((Number(ctx.zoom) || 1) * 100);
        surface.zoomCtrl.setZoom(pct, ctx.zoom === 'fit');
    }

    const canSave = Boolean(!ctx.saving && !ro && ctx.dirty);
    const canUndo = Boolean(!ctx.saving && !ro && ctx.canUndo);
    const canRedo = Boolean(!ctx.saving && !ro && ctx.canRedo);
    if (d.undoBtn) d.undoBtn.disabled = !canUndo;
    if (d.redoBtn) d.redoBtn.disabled = !canRedo;
    if (d.saveBtn) {
        d.saveBtn.disabled = !canSave;
        d.saveBtn.classList.toggle('tmpv-btn-dirty', canSave);
    }
    if (d.saveAsBtn) d.saveAsBtn.disabled = Boolean(ctx.saving || ctx.isClassicReadOnly);

    if (d.stripBody) d.stripBody.hidden = !ctx.stripOpen;
    if (d.stripChev) d.stripChev.textContent = ctx.stripOpen ? '▾' : '▸';

    _tmpvRefreshPaletteUiOnSurface(surface, ctx);
    _tmpvRenderTileList(surface, ctx);
    _tmpvRefreshEditorForm(surface, ctx);
    _tmpvRenderDataTable(surface, ctx);
}

function _tmpvRefreshAllChrome(ctx) {
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvRefreshSurfaceChrome(surfaces[i], ctx);
    }
    _tmpvNotifyZToolPopover(ctx);
}

function _tmpvHighlightHoveredListRow(surface, prevSlot, nextSlot) {
    if (!surface || !surface.dom || !surface.dom.tileList) return;
    if (prevSlot !== null && prevSlot >= 0) {
        surface.dom.tileList.querySelectorAll(`[data-tmpv-slot="${prevSlot}"]`).forEach((el) => {
            el.classList.remove('is-hovered');
        });
    }
    if (nextSlot !== null && nextSlot >= 0) {
        surface.dom.tileList.querySelectorAll(`[data-tmpv-slot="${nextSlot}"]`).forEach((el) => {
            el.classList.add('is-hovered');
        });
    }
}

function _tmpvHighlightHoveredPalSwatch(surface, prevIdx, nextIdx) {
    if (!surface || !surface.dom || !surface.dom.palGrid) return;
    const nodes = surface.dom.palGrid.children;
    if (prevIdx >= 0 && prevIdx < nodes.length) nodes[prevIdx].classList.remove('is-hovered');
    if (nextIdx >= 0 && nextIdx < nodes.length) nodes[nextIdx].classList.add('is-hovered');
}

function _tmpvSampleCanvasPixel(surface, clientX, clientY) {
    if (!surface || !surface.dom || !surface.dom.canvas) return null;
    const canvas = surface.dom.canvas;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
    if (clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) return null;
    const px = Math.min(canvas.width - 1, Math.max(0, Math.floor(((clientX - rect.left) / rect.width) * canvas.width)));
    const py = Math.min(canvas.height - 1, Math.max(0, Math.floor(((clientY - rect.top) / rect.height) * canvas.height)));
    return { px, py };
}

function _tmpvPickAt(ctx, px, py) {
    const pick = ctx && ctx.pickBuffer;
    if (!pick || px < 0 || py < 0 || px >= pick.width || py >= pick.height) return null;
    const base = 8 + (py * pick.width + px) * 5;
    if (base + 5 > pick.dv.byteLength) return null;
    return {
        slot: pick.dv.getInt16(base, true),
        layer: pick.dv.getUint8(base + 2),
        colorIdx: pick.dv.getUint8(base + 3),
        zVal: pick.dv.getUint8(base + 4)
    };
}

function _tmpvComputeProjectedOrigin(ctx) {
    const info = ctx && ctx.info;
    if (!info || !Array.isArray(info.tiles)) {
        return { originX: 0, originY: 0 };
    }
    const flat = Boolean(!ctx.isClassicReadOnly && ctx.flatCells);
    if (!flat) {
        return { originX: Number(info.originX) || 0, originY: Number(info.originY) || 0 };
    }
    const bw = Number(info.blockWidth) || 60;
    const bh = Number(info.blockHeight) || 30;
    let minX = Infinity;
    let minY = Infinity;
    for (let i = 0; i < info.tiles.length; i++) {
        const tile = info.tiles[i];
        if (!tile || !tile.present) continue;
        const tx = Number(tile.x) || 0;
        const ty = Number(tile.y) || 0;
        if (tx < minX) minX = tx;
        if (ty < minY) minY = ty;
        if (tile.hasExtra && tile.extraWidth > 0 && tile.extraHeight > 0) {
            const ex = Number(tile.extraX) || 0;
            const ey = Number(tile.extraY) || 0;
            if (ex < minX) minX = ex;
            if (ey < minY) minY = ey;
        }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
        return { originX: 0, originY: 0, bw, bh };
    }
    return { originX: minX, originY: minY };
}

function _tmpvMakeThumbSprite(rec, maskDiamondBw, maskDiamondBh, isExtraZ) {
    if (!rec || rec.w <= 0 || rec.h <= 0 || !rec.rgba) return null;
    const c = document.createElement('canvas');
    c.width = rec.w;
    c.height = rec.h;
    const cg = c.getContext('2d');
    if (!cg) return null;
    const copy = new Uint8ClampedArray(rec.rgba);
    if (maskDiamondBw > 0 && maskDiamondBh > 0) {
        if (rec.w === maskDiamondBw && rec.h === maskDiamondBh) {
            const halfW = Math.floor(maskDiamondBw / 2);
            const halfH = Math.floor(maskDiamondBh / 2);
            for (let y = 0; y < maskDiamondBh; y++) {
                const ry = y < halfH ? y : (maskDiamondBh - 2 - y);
                const xOff = ry >= 0 ? halfW - (ry + 1) * 2 : maskDiamondBw;
                const xEnd = ry >= 0 ? xOff + (ry + 1) * 4 : -1;
                const rowBase = y * maskDiamondBw;
                for (let x = 0; x < maskDiamondBw; x++) {
                    if (x < xOff || x >= xEnd) {
                        copy[(rowBase + x) * 4 + 3] = 0;
                    }
                }
            }
        } else {
            const rx = rec.w * 0.5;
            const ry = rec.h * 0.5;
            for (let y = 0; y < rec.h; y++) {
                const dy = Math.abs((y + 0.5) - ry) / ry;
                const rowBase = y * rec.w;
                for (let x = 0; x < rec.w; x++) {
                    const dx = Math.abs((x + 0.5) - rx) / rx;
                    if (dx + dy > 1.02) {
                        copy[(rowBase + x) * 4 + 3] = 0;
                    }
                }
            }
        }
    } else if (isExtraZ) {
        for (let i = 0; i < copy.length; i += 4) {
            if (copy[i] === 0 && copy[i + 1] === 0 && copy[i + 2] === 0) {
                copy[i + 3] = 0;
            }
        }
    }
    cg.putImageData(new ImageData(copy, rec.w, rec.h), 0, 0);
    return c;
}

function _tmpvStrokeIsoDiamondPixels(g, ox, oy, bw, bh, scale, color) {
    const halfW = Math.floor(bw / 2);
    const halfH = Math.floor(bh / 2);
    const pxW = Math.max(1, Math.ceil(scale * 2));
    const pxH = Math.max(1, Math.ceil(scale));
    g.fillStyle = color;
    for (let y = 0; y < bh; y++) {
        const ry = y < halfH ? y : (bh - 2 - y);
        if (ry < 0) continue;
        const xOff = halfW - (ry + 1) * 2;
        const rowW = (ry + 1) * 4;
        if (rowW <= 0) continue;
        const sy = Math.round(oy + y * scale);
        g.fillRect(Math.round(ox + xOff * scale), sy, pxW, pxH);
        g.fillRect(Math.round(ox + (xOff + rowW - 2) * scale), sy, pxW, pxH);
    }
}

function _tmpvBuildDragCache(ctx, targets) {
    const info = ctx && ctx.info;
    if (!info || !Array.isArray(targets) || targets.length === 0) return null;
    const bw = Number(info.blockWidth) || 60;
    const bh = Number(info.blockHeight) || 30;
    const halfH = Math.floor(bh / 2);
    const flat = Boolean(ctx.flatCells);
    const mode = ctx.viewMode || 'normal';
    const isZ = mode === 'zdata';
    const isPh = mode === 'placeholders';
    const useThumbPixels = (mode === 'normal' || isZ) && ctx.thumbMap && ctx.thumbMap.size > 0;
    const { originX, originY } = _tmpvComputeProjectedOrigin(ctx);

    const draggedMap = new Map();
    for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const prev = draggedMap.get(t.slot) || { base: false, extra: false };
        if (t.part === 'base' || t.part === 'both') prev.base = true;
        if (t.part === 'extra' || t.part === 'both') prev.extra = true;
        draggedMap.set(t.slot, prev);
    }

    const cw = ctx.compositeWidth || 0;
    const ch = ctx.compositeHeight || 0;
    let staticCanvas = null;
    const movingItems = [];
    const tiles = Array.isArray(info.tiles) ? info.tiles : [];
    const iso = (ctx.isolateSelected && ctx.selectedSlot !== null && ctx.selectedSlot >= 0) ? ctx.selectedSlot : null;

    if (cw > 0 && ch > 0 && (useThumbPixels || isPh)) {
        staticCanvas = document.createElement('canvas');
        staticCanvas.width = cw;
        staticCanvas.height = ch;
        const sg = staticCanvas.getContext('2d');
        if (sg) {
            sg.imageSmoothingEnabled = false;
            if (isZ) {
                sg.fillStyle = '#000000';
                sg.fillRect(0, 0, cw, ch);
            }
            for (let i = 0; i < tiles.length; i++) {
                const tile = tiles[i];
                if (!tile || !tile.present) continue;
                const slot = Number(tile.slot);
                if (iso !== null && iso !== slot) continue;
                const dragFlags = draggedMap.get(slot);
                const elev = flat ? 0 : (Number(tile.height) || 0) * halfH;
                const bx = (Number(tile.x) || 0) - originX;
                const by = ((Number(tile.y) || 0) - elev) - originY;

                if (dragFlags && dragFlags.base) {
                    const spr = useThumbPixels
                        ? _tmpvMakeThumbSprite(ctx.thumbMap.get(`${slot}:${isZ ? 1 : 0}`), isZ ? bw : 0, isZ ? bh : 0, false)
                        : null;
                    movingItems.push({ isBase: true, wx: bx, wy: by, w: bw, h: bh, sprite: spr });
                } else if (isPh) {
                    _tmpvStrokeIsoDiamondPixels(sg, bx, by, bw, bh, 1, '#00ff00');
                } else if (useThumbPixels) {
                    const spr = _tmpvMakeThumbSprite(ctx.thumbMap.get(`${slot}:${isZ ? 1 : 0}`), isZ ? bw : 0, isZ ? bh : 0, false);
                    if (spr) sg.drawImage(spr, bx, by, bw, bh);
                }

                if (ctx.showExtra && tile.hasExtra) {
                    const ew = Number(tile.extraWidth) || 0;
                    const eh = Number(tile.extraHeight) || 0;
                    if (ew > 0 && eh > 0) {
                        const ex = (Number(tile.extraX) || 0) - originX;
                        const ey = ((Number(tile.extraY) || 0) - elev) - originY;
                        if (dragFlags && dragFlags.extra) {
                            const spr = useThumbPixels
                                ? _tmpvMakeThumbSprite(ctx.thumbMap.get(`${slot}:${isZ ? 3 : 2}`), 0, 0, isZ)
                                : null;
                            movingItems.push({ isBase: false, wx: ex, wy: ey, w: ew, h: eh, sprite: spr });
                        } else if (isPh) {
                            sg.fillStyle = '#00ff00';
                            sg.fillRect(ex, ey, ew, 1);
                            sg.fillRect(ex, ey + eh - 1, ew, 1);
                            sg.fillRect(ex, ey, 1, eh);
                            sg.fillRect(ex + ew - 1, ey, 1, eh);
                        } else if (useThumbPixels) {
                            const spr = _tmpvMakeThumbSprite(ctx.thumbMap.get(`${slot}:${isZ ? 3 : 2}`), 0, 0, isZ);
                            if (spr) sg.drawImage(spr, ex, ey, ew, eh);
                        }
                    }
                }
            }
        }
    } else {
        for (let i = 0; i < targets.length; i++) {
            const tgt = targets[i];
            const tile = _tmpvFindTile(ctx, tgt.slot);
            if (!tile || !tile.present) continue;
            const elev = flat ? 0 : (Number(tile.height) || 0) * halfH;
            if (tgt.part === 'base' || tgt.part === 'both') {
                movingItems.push({
                    isBase: true,
                    wx: (Number(tile.x) || 0) - originX,
                    wy: ((Number(tile.y) || 0) - elev) - originY,
                    w: bw,
                    h: bh,
                    sprite: null
                });
            }
            if ((tgt.part === 'extra' || tgt.part === 'both') && tile.hasExtra) {
                const ew = Number(tile.extraWidth) || 0;
                const eh = Number(tile.extraHeight) || 0;
                if (ew > 0 && eh > 0) {
                    movingItems.push({
                        isBase: false,
                        wx: (Number(tile.extraX) || 0) - originX,
                        wy: ((Number(tile.extraY) || 0) - elev) - originY,
                        w: ew,
                        h: eh,
                        sprite: null
                    });
                }
            }
        }
    }

    return { staticCanvas, movingItems, staticApplied: false };
}

function _tmpvRenderLiveDragFrame(surface, ctx, dragCache, dx, dy) {
    if (!surface || !surface.dom || !dragCache) return;
    const { canvas, stage, dragLayer } = surface.dom;
    if (!canvas || !stage || !dragLayer) return;

    if (dragCache.staticCanvas && !dragCache.staticApplied) {
        const cg = canvas.getContext('2d');
        if (cg) {
            cg.clearRect(0, 0, canvas.width, canvas.height);
            cg.drawImage(dragCache.staticCanvas, 0, 0);
        }
        dragCache.staticApplied = true;
    }

    const vw = stage.clientWidth;
    const vh = stage.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    const dpr = getDevicePixelRatio();
    const physVw = Math.max(1, Math.round(vw * dpr));
    const physVh = Math.max(1, Math.round(vh * dpr));
    if (dragLayer.width !== physVw || dragLayer.height !== physVh) {
        dragLayer.width = physVw;
        dragLayer.height = physVh;
    }
    dragLayer.style.left = `${stage.offsetLeft}px`;
    dragLayer.style.top = `${stage.offsetTop}px`;
    dragLayer.style.width = `${physVw / dpr}px`;
    dragLayer.style.height = `${physVh / dpr}px`;
    dragLayer.hidden = false;
    snapElementToPixel(dragLayer);

    const dg = dragLayer.getContext('2d');
    if (!dg) return;
    dg.clearRect(0, 0, physVw, physVh);
    dg.imageSmoothingEnabled = false;

    const dlRect = dragLayer.getBoundingClientRect();
    const cvRect = canvas.getBoundingClientRect();
    const baseOffX = (cvRect.left - dlRect.left) * dpr;
    const baseOffY = (cvRect.top - dlRect.top) * dpr;
    const scale = canvas.width > 0 ? (cvRect.width * dpr) / canvas.width : 1;
    const borderPx = Math.max(1, Math.round(scale));

    for (let i = 0; i < dragCache.movingItems.length; i++) {
        const item = dragCache.movingItems[i];
        const sx = baseOffX + (item.wx + dx) * scale;
        const sy = baseOffY + (item.wy + dy) * scale;
        const sw = Math.max(1, Math.round(item.w * scale));
        const sh = Math.max(1, Math.round(item.h * scale));
        if (item.sprite) {
            dg.drawImage(item.sprite, Math.round(sx), Math.round(sy), sw, sh);
        }
        if (item.isBase) {
            _tmpvStrokeIsoDiamondPixels(dg, sx, sy, item.w, item.h, scale, '#ffffff');
        } else {
            const rx = Math.round(sx);
            const ry = Math.round(sy);
            dg.fillStyle = '#ffffff';
            dg.fillRect(rx, ry, sw, borderPx);
            dg.fillRect(rx, ry + sh - borderPx, sw, borderPx);
            dg.fillRect(rx, ry, borderPx, sh);
            dg.fillRect(rx + sw - borderPx, ry, borderPx, sh);
        }
    }
}

function _tmpvUpdateEyedropper(surface, ctx, px, py) {
    const d = surface.dom;
    if (!d.eyeBar || !d.eyeText || !d.eyeSwatch) return;
    const hit = _tmpvPickAt(ctx, px, py);
    if (!hit) {
        _tmpvClearEyedropper(surface, ctx);
        return;
    }
    const { slot, layer, colorIdx, zVal } = hit;

    const prevSlot = ctx.hoveredSlot;
    const nextSlot = slot >= 0 ? slot : null;
    if (prevSlot !== nextSlot) {
        ctx.hoveredSlot = nextSlot;
        _tmpvHighlightHoveredListRow(surface, prevSlot, nextSlot);
    }

    if (slot < 0 || layer === 0) {
        const prevSw = surface.hoveredSwatchIdx;
        surface.hoveredSwatchIdx = -1;
        _tmpvHighlightHoveredPalSwatch(surface, prevSw, -1);
        d.eyeBar.classList.add('is-idle');
        d.eyeSwatch.style.backgroundColor = 'transparent';
        d.eyeText.textContent = t('tmpv_eye_empty', { x: px, y: py });
        return;
    }

    const colors = ctx.hoverPaletteColors || ctx.activePaletteColors || _tmpvBuildGrayscalePalette();
    const rgb = colors[colorIdx] || [colorIdx, colorIdx, colorIdx];
    d.eyeBar.classList.remove('is-idle');
    d.eyeSwatch.style.backgroundColor = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;

    const prevSw = surface.hoveredSwatchIdx;
    surface.hoveredSwatchIdx = colorIdx;
    if (ctx.palDrawerOpen && prevSw !== colorIdx) {
        _tmpvHighlightHoveredPalSwatch(surface, prevSw, colorIdx);
    }

    const tile = _tmpvFindTile(ctx, slot);
    const layerLabel = layer === 1
        ? t('tmpv_eye_layer_diamond')
        : (layer === 2 ? t('tmpv_eye_layer_extra') : t('tmpv_eye_layer_classic'));

    const parts = [
        `<span class="tmpv-eye-item"><span class="tmpv-eye-key">${escapeHtml(t('tmpv_eye_tile'))}</span><span class="tmpv-eye-val">#${slot}</span>${tile ? `<span>(${Number(tile.x) || 0},${Number(tile.y) || 0})</span>` : ''}</span>`,
        '<span class="tmpv-eye-sep">·</span>',
        `<span class="tmpv-eye-item"><span>(${px},${py})</span></span>`,
        '<span class="tmpv-eye-sep">·</span>',
        `<span class="tmpv-eye-item"><span class="tmpv-eye-val">${escapeHtml(layerLabel)}</span></span>`,
        '<span class="tmpv-eye-sep">·</span>',
        `<span class="tmpv-eye-item"><span class="tmpv-eye-key">${escapeHtml(t('tmpv_eye_idx'))}</span><span class="tmpv-eye-val">${colorIdx}</span><span>(${rgb[0]},${rgb[1]},${rgb[2]})</span></span>`
    ];
    d.eyeText.innerHTML = parts.join('');
}

function _tmpvClearEyedropper(surface, ctx) {
    if (!surface || !surface.dom) return;
    const prevSlot = ctx.hoveredSlot;
    if (prevSlot !== null) {
        ctx.hoveredSlot = null;
        _tmpvHighlightHoveredListRow(surface, prevSlot, null);
    }
    if (surface.hoveredSwatchIdx >= 0) {
        _tmpvHighlightHoveredPalSwatch(surface, surface.hoveredSwatchIdx, -1);
        surface.hoveredSwatchIdx = -1;
    }
    if (surface.dom.eyeBar) surface.dom.eyeBar.classList.add('is-idle');
    if (surface.dom.eyeSwatch) surface.dom.eyeSwatch.style.backgroundColor = 'transparent';
    if (surface.dom.eyeText) surface.dom.eyeText.textContent = t('tmpv_eye_idle');
}

function _tmpvApplyZoom(ctx, nextZoom, keepCenter = true) {
    ctx.zoom = nextZoom;
    _tmpvPersistPrefs(ctx);
    _tmpvRefreshAllChrome(ctx);
    const surfaces = _tmpvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _tmpvBlitCompositeToSurface(surfaces[i], ctx, { keepCenter });
    }
}

function _tmpvStepZoom(ctx, delta) {
    const surfaces = _tmpvAllSurfaces(ctx);
    const baseScale = ctx.zoom === 'fit'
        ? (surfaces[0] && surfaces[0].lastScale > 0 ? surfaces[0].lastScale : 1)
        : (Number(ctx.zoom) || 1);
    const basePct = Math.round(baseScale * 100);
    const stepped = delta > 0
        ? (Math.floor(basePct / _TMPV_ZOOM_STEP_PCT) + 1) * _TMPV_ZOOM_STEP_PCT
        : (Math.ceil(basePct / _TMPV_ZOOM_STEP_PCT) - 1) * _TMPV_ZOOM_STEP_PCT;
    const clamped = Math.max(_TMPV_ZOOM_MIN_PCT, Math.min(_TMPV_ZOOM_MAX_PCT, stepped));
    _tmpvApplyZoom(ctx, Math.round(clamped) / 100, true);
}

async function _tmpvRunListAction(ctx, action) {
    if (!ctx || _tmpvIsReadOnly(ctx) || ctx.saving || ctx.mutating) return;
    const selSlots = _tmpvSelectedSlots(ctx);
    if (action === 'add') {
        await _tmpvRunStructureOp(ctx, { kind: 'addTile', gridX: null, gridY: null }, {
            afterSelect: (res, before) => {
                const added = (res && Array.isArray(res.tiles) ? res.tiles : [])
                    .filter((tile) => tile && tile.present && !before.has(Number(tile.slot)))
                    .map((tile) => Number(tile.slot));
                return added.length > 0 ? added : null;
            },
            refreshThumbs: true
        });
    } else if (action === 'duplicate' && selSlots.length > 0) {
        await _tmpvRunStructureOp(ctx, { kind: 'duplicateTiles', slots: selSlots }, {
            afterSelect: (res, before) => {
                const added = (res && Array.isArray(res.tiles) ? res.tiles : [])
                    .filter((tile) => tile && tile.present && !before.has(Number(tile.slot)))
                    .map((tile) => Number(tile.slot));
                return added.length > 0 ? added : null;
            },
            refreshThumbs: true
        });
    } else if (action === 'delete' && selSlots.length > 0) {
        await _tmpvRunStructureOp(ctx, { kind: 'deleteTiles', slots: selSlots }, {
            refreshThumbs: true
        });
    } else if (action === 'clear-extra' && selSlots.length > 0) {
        const withExtra = selSlots.filter((s) => {
            const tile = _tmpvFindTile(ctx, s);
            return Boolean(tile && tile.hasExtra);
        });
        if (withExtra.length === 0) return;
        await _tmpvRunStructureOp(ctx, { kind: 'clearExtra', slots: withExtra }, {
            refreshThumbs: true
        });
    } else if ((action === 'move-up' || action === 'move-down') && selSlots.length > 0) {
        const plan = _tmpvBuildStepReorder(ctx, action === 'move-up' ? -1 : 1);
        if (!plan) return;
        await _tmpvRunStructureOp(ctx, { kind: 'reorderTiles', order: plan.order }, {
            remapSelectionMap: plan.oldToNew,
            refreshThumbs: true
        });
    }
}

function _tmpvBindCanvasInteraction(surface, ctx) {
    const d = surface.dom;
    const canvas = d.canvas;
    const stage = d.stage;
    if (!canvas) return;

    let dragging = false;
    let pointerId = null;
    let startClientX = 0;
    let startClientY = 0;
    let scaleX = 1;
    let scaleY = 1;
    let dragTargets = [];
    let dragCache = null;
    let dragRaf = null;
    let lastDx = 0;
    let lastDy = 0;
    let suppressNextClick = false;

    const finishDragVisual = (keepOverlay = false) => {
        dragging = false;
        if (dragRaf !== null) {
            cancelAnimationFrame(dragRaf);
            dragRaf = null;
        }
        if (stage) stage.classList.remove('is-dragging');
        if (d.dragBadge) d.dragBadge.hidden = true;
        if (!keepOverlay && d.dragLayer) d.dragLayer.hidden = true;
        if (pointerId !== null) {
            try {
                if (canvas.hasPointerCapture(pointerId)) {
                    canvas.releasePointerCapture(pointerId);
                }
            } catch (_) {}
            pointerId = null;
        }
    };

    const cancelDrag = () => {
        if (!dragging) return;
        finishDragVisual(false);
        dragTargets = [];
        dragCache = null;
        lastDx = 0;
        lastDy = 0;
        _tmpvBlitCompositeToSurface(surface, ctx);
    };

    canvas.addEventListener('pointerdown', (e) => {
        if (d.root && typeof d.root.focus === 'function') {
            d.root.focus({ preventScroll: true });
        }
        if (e.button !== 0 || ctx.viewMode === 'real_zdata' || _tmpvIsReadOnly(ctx) || !ctx.moveTool || ctx.mutating || ctx.saving) return;
        const pt = _tmpvSampleCanvasPixel(surface, e.clientX, e.clientY);
        const rect = canvas.getBoundingClientRect();
        if (!pt || rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return;

        const hit = _tmpvPickAt(ctx, pt.px, pt.py);
        if (hit && hit.slot >= 0 && hit.layer > 0) {
            const hitPart = hit.layer === 2 ? 'extra' : 'base';
            const alreadySel = _tmpvIsRowSelected(ctx, hit.slot, hitPart);
            if (!alreadySel && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                _tmpvApplySelectionClick(ctx, hit.slot, hitPart, { scrollRow: true });
            }
        }

        const targets = _tmpvBuildSelectedParts(ctx);
        if (targets.length === 0) return;

        dragging = true;
        pointerId = e.pointerId;
        startClientX = e.clientX;
        startClientY = e.clientY;
        scaleX = rect.width / canvas.width;
        scaleY = rect.height / canvas.height;
        dragTargets = targets;
        dragCache = _tmpvBuildDragCache(ctx, targets);
        lastDx = 0;
        lastDy = 0;
        if (stage) stage.classList.add('is-dragging');
        try {
            canvas.setPointerCapture(pointerId);
        } catch (_) {}
        e.preventDefault();
    });

    canvas.addEventListener('pointermove', (e) => {
        if (ctx.viewMode === 'real_zdata' && ctx.zTest && !ctx.zTest.pinned) {
            const zpt = _tmpvSampleCanvasPixel(surface, e.clientX, e.clientY);
            if (zpt) {
                ctx.zTest.autoPlaced = false;
                ctx.zTest.active = true;
                ctx.zTest.footX = zpt.px;
                ctx.zTest.footY = zpt.py;
                if (!surface.ztestRaf) {
                    surface.ztestRaf = requestAnimationFrame(() => {
                        surface.ztestRaf = null;
                        if (!ctx.disposed) _tmpvRenderZTestOverlay(surface, ctx);
                    });
                }
            }
        }
        if (dragging && e.pointerId === pointerId) {
            const dx = Math.round((e.clientX - startClientX) / Math.max(0.05, scaleX));
            const dy = Math.round((e.clientY - startClientY) / Math.max(0.05, scaleY));
            if (dx !== lastDx || dy !== lastDy) {
                lastDx = dx;
                lastDy = dy;
                if (dragRaf === null) {
                    dragRaf = requestAnimationFrame(() => {
                        dragRaf = null;
                        if (!dragging || !dragCache) return;
                        _tmpvRenderLiveDragFrame(surface, ctx, dragCache, lastDx, lastDy);
                    });
                }
                if (d.dragBadge) {
                    const sx = dx > 0 ? `+${dx}` : String(dx);
                    const sy = dy > 0 ? `+${dy}` : String(dy);
                    d.dragBadge.textContent = t('tmpv_drag_delta', { dx: sx, dy: sy });
                    d.dragBadge.hidden = false;
                }
            }
            return;
        }
        const pt = _tmpvSampleCanvasPixel(surface, e.clientX, e.clientY);
        if (!pt) {
            _tmpvClearEyedropper(surface, ctx);
            _tmpvClearAuditHover(surface, ctx);
            return;
        }
        _tmpvUpdateEyedropper(surface, ctx, pt.px, pt.py);
        if (ctx.viewMode === 'depth_audit') {
            _tmpvUpdateAuditHover(surface, ctx, pt.px, pt.py);
        }
    });

    canvas.addEventListener('pointerup', (e) => {
        if (!dragging || e.pointerId !== pointerId) return;
        const targets = dragTargets;
        const dx = lastDx;
        const dy = lastDy;
        const moved = dx !== 0 || dy !== 0;
        finishDragVisual(moved);
        dragTargets = [];
        dragCache = null;
        lastDx = 0;
        lastDy = 0;
        if (moved) {
            suppressNextClick = true;
            _tmpvRunStructureOp(ctx, { kind: 'moveTiles', targets, dx, dy }, { refreshThumbs: false })
                .finally(() => {
                    if (d.dragLayer) d.dragLayer.hidden = true;
                });
        } else {
            _tmpvBlitCompositeToSurface(surface, ctx);
        }
    });

    canvas.addEventListener('pointercancel', cancelDrag);
    canvas.addEventListener('lostpointercapture', cancelDrag);
    canvas.addEventListener('mouseleave', () => {
        if (!dragging) {
            _tmpvClearEyedropper(surface, ctx);
            _tmpvClearAuditHover(surface, ctx);
        }
    });

    canvas.addEventListener('pointerleave', () => {
        if (ctx.viewMode === 'real_zdata' && ctx.zTest && !ctx.zTest.pinned && !ctx.zTest.autoPlaced) {
            ctx.zTest.active = false;
            _tmpvRenderZTestOverlay(surface, ctx);
        }
        if (ctx.viewMode === 'depth_audit') {
            _tmpvClearAuditHover(surface, ctx);
        }
    });

    canvas.addEventListener('click', (e) => {
        if (ctx.viewMode === 'real_zdata' && ctx.zTest) {
            const zpt = _tmpvSampleCanvasPixel(surface, e.clientX, e.clientY);
            if (!zpt) return;
            ctx.zTest.autoPlaced = false;
            ctx.zTest.pinned = !ctx.zTest.pinned;
            ctx.zTest.active = true;
            ctx.zTest.footX = zpt.px;
            ctx.zTest.footY = zpt.py;
            _tmpvRenderAllZTestOverlays(ctx);
            return;
        }
        if (suppressNextClick) {
            suppressNextClick = false;
            return;
        }
        const pt = _tmpvSampleCanvasPixel(surface, e.clientX, e.clientY);
        if (!pt) return;
        const hit = _tmpvPickAt(ctx, pt.px, pt.py);
        if (hit && hit.slot >= 0 && hit.layer > 0) {
            const part = hit.layer === 2 ? 'extra' : 'base';
            _tmpvApplySelectionClick(ctx, hit.slot, part, {
                ctrl: Boolean(e.ctrlKey || e.metaKey),
                shift: Boolean(e.shiftKey),
                scrollRow: true
            });
        }
    });

    // Stage area / marquee selection when not in Move mode
    let marqActive = false;
    let marqMoved = false;
    let marqPointerId = null;
    let marqStartX = 0;
    let marqStartY = 0;
    let marqCurX = 0;
    let marqCurY = 0;
    let marqCtrl = false;
    let marqStartedOnStageBg = false;

    const finishMarqueeVisual = () => {
        marqActive = false;
        marqMoved = false;
        marqStartedOnStageBg = false;
        if (d.marqueeBox) d.marqueeBox.hidden = true;
        if (stage && marqPointerId !== null) {
            try {
                if (stage.hasPointerCapture(marqPointerId)) {
                    stage.releasePointerCapture(marqPointerId);
                }
            } catch (_) {}
            marqPointerId = null;
        }
    };

    const selectTilesInMarquee = (cX1, cY1, cX2, cY2, additive) => {
        if (!ctx.info || !canvas || canvas.hidden) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return;
        const sx = rect.width / canvas.width;
        const sy = rect.height / canvas.height;
        const rx1 = (Math.min(cX1, cX2) - rect.left) / sx;
        const ry1 = (Math.min(cY1, cY2) - rect.top) / sy;
        const rx2 = (Math.max(cX1, cX2) - rect.left) / sx;
        const ry2 = (Math.max(cY1, cY2) - rect.top) / sy;

        const prevPrimary = ctx.selectedSlot;
        if (!additive) {
            ctx.selectedKeys.clear();
            ctx.selectedSlot = null;
        }

        const bw = Number(ctx.info.blockWidth) || 60;
        const bh = Number(ctx.info.blockHeight) || 30;
        const halfBh = Math.floor(bh / 2);
        const isClassic = Boolean(ctx.isClassicReadOnly);
        const { originX, originY } = _tmpvComputeProjectedOrigin(ctx);
        const tiles = Array.isArray(ctx.info.tiles) ? ctx.info.tiles : [];
        let firstHit = null;

        for (let i = 0; i < tiles.length; i++) {
            const tile = tiles[i];
            if (!tile || !tile.present) continue;
            const slot = Number(tile.slot);
            const elev = (isClassic || ctx.flatCells) ? 0 : (Number(tile.height) || 0) * halfBh;
            const bx = (Number(tile.x) || 0) - originX;
            const by = (Number(tile.y) || 0) - elev - originY;
            const baseHits = bx < rx2 && (bx + bw) > rx1 && by < ry2 && (by + bh) > ry1;

            let extraHits = false;
            if (!isClassic && ctx.showExtra && tile.hasExtra) {
                const ew = Number(tile.extraWidth) || 0;
                const eh = Number(tile.extraHeight) || 0;
                if (ew > 0 && eh > 0) {
                    const ex = (Number(tile.extraX) || 0) - originX;
                    const ey = (Number(tile.extraY) || 0) - elev - originY;
                    extraHits = ex < rx2 && (ex + ew) > rx1 && ey < ry2 && (ey + eh) > ry1;
                }
            }

            if (ctx.bondSelection) {
                if (baseHits || extraHits) {
                    ctx.selectedKeys.add(`${slot}:base`);
                    if (tile.hasExtra) ctx.selectedKeys.add(`${slot}:extra`);
                    if (firstHit === null) firstHit = slot;
                }
            } else {
                if (baseHits) {
                    ctx.selectedKeys.add(`${slot}:base`);
                    if (firstHit === null) firstHit = slot;
                }
                if (extraHits) {
                    ctx.selectedKeys.add(`${slot}:extra`);
                    if (firstHit === null) firstHit = slot;
                }
            }
        }

        if (firstHit !== null && (!additive || ctx.selectedSlot === null)) {
            ctx.selectedSlot = firstHit;
        }
        _tmpvRefreshAllChrome(ctx);
        _tmpvRenderComposite(ctx, { refreshPick: Boolean(ctx.isolateSelected && prevPrimary !== ctx.selectedSlot) });
    };

    if (stage) {
        stage.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || ctx.viewMode === 'real_zdata' || ctx.moveTool || ctx.mutating || ctx.saving) return;
            const stRect = stage.getBoundingClientRect();
            if (e.clientX - stRect.left > stage.clientWidth || e.clientY - stRect.top > stage.clientHeight) return;
            if (d.root && typeof d.root.focus === 'function') {
                d.root.focus({ preventScroll: true });
            }
            marqActive = true;
            marqMoved = false;
            marqPointerId = e.pointerId;
            marqStartX = e.clientX;
            marqStartY = e.clientY;
            marqCurX = e.clientX;
            marqCurY = e.clientY;
            marqCtrl = Boolean(e.ctrlKey || e.metaKey);
            marqStartedOnStageBg = e.target === stage;
        });
        stage.addEventListener('pointermove', (e) => {
            if (!marqActive || e.pointerId !== marqPointerId) return;
            marqCurX = e.clientX;
            marqCurY = e.clientY;
            if (!marqMoved && (Math.abs(marqCurX - marqStartX) >= 4 || Math.abs(marqCurY - marqStartY) >= 4)) {
                marqMoved = true;
                try {
                    stage.setPointerCapture(marqPointerId);
                } catch (_) {}
            }
            if (marqMoved && d.marqueeBox) {
                const stRect = stage.getBoundingClientRect();
                const left = Math.max(0, Math.min(marqStartX, marqCurX) - stRect.left);
                const top = Math.max(0, Math.min(marqStartY, marqCurY) - stRect.top);
                const right = Math.min(stage.clientWidth, Math.max(marqStartX, marqCurX) - stRect.left);
                const bottom = Math.min(stage.clientHeight, Math.max(marqStartY, marqCurY) - stRect.top);
                d.marqueeBox.style.left = `${stage.offsetLeft + left}px`;
                d.marqueeBox.style.top = `${stage.offsetTop + top}px`;
                d.marqueeBox.style.width = `${Math.max(1, right - left)}px`;
                d.marqueeBox.style.height = `${Math.max(1, bottom - top)}px`;
                d.marqueeBox.hidden = false;
            }
        });
        stage.addEventListener('pointerup', (e) => {
            if (!marqActive || e.pointerId !== marqPointerId) return;
            const didMove = marqMoved;
            const onBg = marqStartedOnStageBg;
            const x1 = marqStartX;
            const y1 = marqStartY;
            const x2 = e.clientX;
            const y2 = e.clientY;
            const additive = marqCtrl;
            finishMarqueeVisual();
            if (didMove) {
                suppressNextClick = true;
                selectTilesInMarquee(x1, y1, x2, y2, additive);
            } else if (onBg && !additive && ctx.selectedKeys.size > 0) {
                const prevPrimary = ctx.selectedSlot;
                ctx.selectedKeys.clear();
                ctx.selectedSlot = null;
                _tmpvRefreshAllChrome(ctx);
                _tmpvRenderComposite(ctx, { refreshPick: Boolean(ctx.isolateSelected && prevPrimary !== null) });
            }
        });
        stage.addEventListener('pointercancel', finishMarqueeVisual);
        stage.addEventListener('lostpointercapture', finishMarqueeVisual);
    }

    surface.cancelDrag = () => {
        cancelDrag();
        finishMarqueeVisual();
    };
}

function _tmpvMountSurface(ctx, container, mode) {
    container.innerHTML = _tmpvBuildSurfaceHtml(ctx);
    const d = _tmpvQuerySurfaceDom(container);

    const surface = {
        mode,
        container,
        dom: d,
        resizeObserver: null,
        unsubDpr: null,
        cancelDrag: null,
        hoveredSwatchIdx: -1,
        tileListSig: ''
    };

    // Palette controls
    if (d.palPrevBtn) d.palPrevBtn.addEventListener('click', () => _tmpvStepPalette(ctx, -1));
    if (d.palNextBtn) d.palNextBtn.addEventListener('click', () => _tmpvStepPalette(ctx, 1));
    if (d.palBtn) d.palBtn.addEventListener('click', () => _tmpvOpenPalettePopover(d.palBtn, ctx));
    if (d.palPinBtn && !ctx.isPip) {
        d.palPinBtn.addEventListener('click', () => {
            const tab = getActiveTab();
            if (!tab || tab.kind !== 'explorer' || !ctx.activePalette) return;
            const same = tab.pinnedPalette && _tmpvTargetKey(tab.pinnedPalette.target) === _tmpvTargetKey(ctx.activePalette.target);
            tab.pinnedPalette = same ? null : ctx.activePalette;
            if (tab.pinnedPalette) {
                rememberViewerPalette('tmp', ctx.activePalette);
            }
            _tmpvRefreshAllPaletteUi(ctx);
        });
    }
    if (d.palDrawerBtn) {
        d.palDrawerBtn.addEventListener('click', () => {
            ctx.palDrawerOpen = !ctx.palDrawerOpen;
            _tmpvRefreshAllPaletteUi(ctx);
        });
    }
    if (d.palGrid) {
        d.palGrid.addEventListener('mousemove', (e) => {
            const sw = e.target && e.target.closest ? e.target.closest('[data-sw-idx]') : null;
            if (!sw) return;
            const idx = Number(sw.getAttribute('data-sw-idx'));
            if (!Number.isFinite(idx) || idx < 0 || idx > 255) return;
            const colors = ctx.hoverPaletteColors || ctx.activePaletteColors || _tmpvBuildGrayscalePalette();
            const rgb = colors[idx] || [idx, idx, idx];
            if (d.palReadout) d.palReadout.classList.remove('is-idle');
            if (d.palRSwatch) d.palRSwatch.style.backgroundColor = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
            if (d.palRText) {
                d.palRText.textContent = t('tmpv_pal_drawer_readout', {
                    idx,
                    r: rgb[0],
                    g: rgb[1],
                    b: rgb[2],
                    hex: _tmpvRgbToHex(rgb)
                });
            }
        });
        d.palGrid.addEventListener('mouseleave', () => {
            if (d.palReadout) d.palReadout.classList.add('is-idle');
            if (d.palRSwatch) d.palRSwatch.style.backgroundColor = 'transparent';
            if (d.palRText) d.palRText.textContent = t('tmpv_pal_drawer_idle');
        });
    }

    // View mode dropdown, View popover, Tools menu, Move, Zoom, Table, Undo/Redo, Save
    if (d.modeSel) {
        d.modeSel.addEventListener('change', () => {
            const next = d.modeSel.value;
            if (!next || !_TMPV_VALID_MODES.has(next) || next === ctx.viewMode) return;
            if (!_tmpvIsModeAllowedForDoc(ctx, next)) return;
            const prevExtra = _tmpvEffectiveShowExtra(ctx);
            ctx.viewMode = next;
            const nextExtra = _tmpvEffectiveShowExtra(ctx);
            _tmpvPersistPrefs(ctx);
            _tmpvRefreshAllChrome(ctx);
            _tmpvRenderComposite(ctx, { refreshPick: prevExtra !== nextExtra });
        });
    }
    if (d.viewBtn) {
        d.viewBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _tmpvOpenViewPopover(d.viewBtn, ctx);
        });
    }
    if (d.toolsBtn) {
        d.toolsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _tmpvCloseFloatPopovers();
            const r = d.toolsBtn.getBoundingClientRect();
            showContextMenu(r.left, r.bottom + 2, _tmpvBuildToolsMenuItems(ctx, surface));
        });
    }
    if (d.moveToolBtn) {
        d.moveToolBtn.addEventListener('click', () => {
            if (_tmpvIsReadOnly(ctx)) return;
            ctx.moveTool = !ctx.moveTool;
            _tmpvRefreshAllChrome(ctx);
        });
    }
    if (d.tableToggleBtn) {
        d.tableToggleBtn.addEventListener('click', () => {
            ctx.tableOpen = !ctx.tableOpen;
            _tmpvRefreshAllChrome(ctx);
            const all = _tmpvAllSurfaces(ctx);
            for (let i = 0; i < all.length; i++) _tmpvBlitCompositeToSurface(all[i], ctx);
        });
    }
    if (d.zoomSlot) {
        const initPct = ctx.zoom === 'fit' ? 100 : Math.round((Number(ctx.zoom) || 1) * 100);
        surface.zoomCtrl = createZoomStepper({
            min: _TMPV_ZOOM_MIN_PCT,
            max: _TMPV_ZOOM_MAX_PCT,
            step: _TMPV_ZOOM_STEP_PCT,
            value: initPct,
            showFit: true,
            onChange: (pct) => _tmpvApplyZoom(ctx, Math.round(pct) / 100, true),
            onFit: () => _tmpvApplyZoom(ctx, 'fit', false)
        });
        d.zoomSlot.appendChild(surface.zoomCtrl.el);
    }
    if (d.root) {
        d.root.addEventListener('keydown', (e) => {
            if ((!e.ctrlKey && !e.metaKey) || e.altKey) return;
            const tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
            if (e.key === '0') {
                e.preventDefault();
                _tmpvApplyZoom(ctx, 'fit', false);
            } else if (e.key === '1') {
                e.preventDefault();
                _tmpvApplyZoom(ctx, 1, true);
            }
        });
    }

    if (d.undoBtn) d.undoBtn.addEventListener('click', () => _tmpvUndoRedo(ctx, 'undo'));
    if (d.redoBtn) d.redoBtn.addEventListener('click', () => _tmpvUndoRedo(ctx, 'redo'));
    if (d.saveBtn) d.saveBtn.addEventListener('click', () => _tmpvRequestSave(ctx));
    if (d.saveAsBtn) d.saveAsBtn.addEventListener('click', () => _tmpvSaveAs(ctx));

    // Stage focus, Ctrl+Wheel zoom, and canvas right-click context menu
    if (d.stage) {
        d.stage.addEventListener('mousedown', () => {
            if (d.root && typeof d.root.focus === 'function') {
                d.root.focus({ preventScroll: true });
            }
        });
        d.stage.addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                _tmpvStepZoom(ctx, e.deltaY < 0 ? 1 : -1);
            }
        }, { passive: false });
        d.stage.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const pt = _tmpvSampleCanvasPixel(surface, e.clientX, e.clientY);
            if (pt) {
                const picked = _tmpvPickAt(ctx, pt.px, pt.py);
                if (picked && picked.slot >= 0 && !_tmpvIsRowSelected(ctx, picked.slot, picked.part || 'base')) {
                    _tmpvApplySelectionClick(ctx, picked.slot, picked.part || 'base', { ctrl: false, shift: false });
                }
            }
            showContextMenu(e.clientX, e.clientY, _tmpvBuildToolsMenuItems(ctx, surface, { x: e.clientX, y: e.clientY }));
        });
    }
    _tmpvBindCanvasInteraction(surface, ctx);

    if (d.ztestSpriteSel) {
        d.ztestSpriteSel.addEventListener('change', () => {
            const nextSprite = d.ztestSpriteSel.value;
            ctx.zTest.sprite = nextSprite;
            if (nextSprite === 'overlay') {
                ctx.zTest.zAdjust = -2;
            }
            _tmpvRenderAllZTestOverlays(ctx);
        });
    }
    if (d.ztestBgSel) {
        d.ztestBgSel.addEventListener('change', () => {
            ctx.zTest.bg = d.ztestBgSel.value === 'zbuffer' ? 'zbuffer' : 'normal';
            _tmpvSyncRealZCompositeSource(ctx);
            const surfaces = _tmpvAllSurfaces(ctx);
            for (let i = 0; i < surfaces.length; i++) {
                _tmpvBlitCompositeToSurface(surfaces[i], ctx);
            }
        });
    }
    if (d.ztestAutoH) {
        d.ztestAutoH.addEventListener('change', () => {
            ctx.zTest.autoHeight = Boolean(d.ztestAutoH.checked);
            _tmpvRenderAllZTestOverlays(ctx);
        });
    }
    if (d.ztestHeightIn) {
        const applyH = () => {
            const parsed = Number.parseInt(d.ztestHeightIn.value, 10);
            ctx.zTest.height = Number.isFinite(parsed) ? Math.max(0, Math.min(15, parsed)) : 0;
            d.ztestHeightIn.value = String(ctx.zTest.height);
            _tmpvRenderAllZTestOverlays(ctx);
        };
        d.ztestHeightIn.addEventListener('input', applyH);
        d.ztestHeightIn.addEventListener('change', applyH);
    }
    if (d.ztestAdjustIn) {
        const applyAdj = () => {
            const parsed = Number.parseInt(d.ztestAdjustIn.value, 10);
            ctx.zTest.zAdjust = Number.isFinite(parsed) ? Math.max(-64, Math.min(64, parsed)) : 0;
            _tmpvRenderAllZTestOverlays(ctx);
        };
        d.ztestAdjustIn.addEventListener('input', applyAdj);
        d.ztestAdjustIn.addEventListener('change', applyAdj);
    }
    if (d.ztestGradSel) {
        d.ztestGradSel.addEventListener('change', () => {
            ctx.zTest.gradient = d.ztestGradSel.value;
            _tmpvRenderAllZTestOverlays(ctx);
        });
    }
    if (Array.isArray(d.auditSubBtns) && d.auditSubBtns.length > 0) {
        d.auditSubBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                const nextSub = btn.getAttribute('data-tmpv-audit-sub');
                if (!nextSub || !ctx.depthAudit || ctx.depthAudit.subMode === nextSub) return;
                ctx.depthAudit.subMode = nextSub;
                _tmpvRedrawDepthAudit(ctx);
            });
        });
    }
    if (d.auditScaleSel) {
        d.auditScaleSel.addEventListener('change', () => {
            if (!ctx.depthAudit) return;
            ctx.depthAudit.scale = d.auditScaleSel.value || 'cell';
            _tmpvRedrawDepthAudit(ctx);
        });
    }
    if (d.auditRefSel) {
        d.auditRefSel.addEventListener('change', () => {
            if (!ctx.depthAudit) return;
            ctx.depthAudit.refProfile = d.auditRefSel.value === 'capped' ? 'capped' : 'flat';
            _tmpvRedrawDepthAudit(ctx);
        });
    }

    if (d.stage) {
        d.stage.addEventListener('scroll', () => {
            if (ctx.disposed) return;
            if (ctx.pixelGrid) _tmpvSyncPixelGridOverlay(surface, ctx);
            if (ctx.gridStyle && ctx.gridStyle !== 'none') _tmpvSyncIsoGridOverlay(surface, ctx);
        }, { passive: true });
    }

    // ResizeObserver for crisp Fit zoom scaling and full-stage grid alignment
    if (d.stage && typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => {
            if (ctx.disposed) return;
            if (ctx.zoom === 'fit') {
                _tmpvBlitCompositeToSurface(surface, ctx);
            } else {
                snapElementToPixel(d.canvasStack || d.canvas);
                if (ctx.pixelGrid) _tmpvSyncPixelGridOverlay(surface, ctx);
                if (ctx.gridStyle && ctx.gridStyle !== 'none') _tmpvSyncIsoGridOverlay(surface, ctx);
            }
            _tmpvSnapSurfaceThumbs(surface);
        });
        ro.observe(d.stage);
        surface.resizeObserver = ro;
    }

    surface.unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (ctx.disposed) return;
        if (dprChanged) {
            _tmpvBlitCompositeToSurface(surface, ctx, { keepCenter: true });
            _tmpvPaintAllThumbCanvases(ctx);
        } else {
            snapElementToPixel(d.canvasStack || d.canvas);
            if (ctx.pixelGrid) _tmpvSyncPixelGridOverlay(surface, ctx);
            if (ctx.gridStyle && ctx.gridStyle !== 'none') _tmpvSyncIsoGridOverlay(surface, ctx);
            _tmpvSnapSurfaceThumbs(surface);
        }
    });

    const bindCollapsible = (hdr, onToggle) => {
        if (!hdr) return;
        hdr.addEventListener('click', onToggle);
        hdr.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onToggle();
            }
        });
    };

    // Collapsible dual-thumbnail tile list, actions & Bond toggle
    bindCollapsible(d.stripHdr, () => {
        ctx.stripOpen = !ctx.stripOpen;
        _tmpvRefreshAllChrome(ctx);
        if (ctx.stripOpen) {
            requestAnimationFrame(() => {
                if (!ctx.disposed) _tmpvSnapSurfaceThumbs(surface);
            });
        }
    });
    d.actBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const act = btn.getAttribute('data-tmpv-act');
            if (act) _tmpvRunListAction(ctx, act);
        });
    });
    if (d.newExtraBtn) {
        d.newExtraBtn.addEventListener('click', () => _tmpvOpenNewExtraDialog(ctx));
    }
    if (d.bondBtn) {
        d.bondBtn.addEventListener('click', () => {
            ctx.bondSelection = !ctx.bondSelection;
            if (ctx.bondSelection) {
                _tmpvSyncBondSelection(ctx);
            }
            _tmpvPersistPrefs(ctx);
            _tmpvRefreshAllChrome(ctx);
            _tmpvRenderComposite(ctx, { refreshPick: false });
        });
    }
    if (d.tileList) {
        d.tileList.addEventListener('click', (e) => {
            const row = e.target && e.target.closest ? e.target.closest('.tmpv-tile-row[data-tmpv-slot]') : null;
            if (!row) return;
            if (d.root && typeof d.root.focus === 'function') {
                d.root.focus({ preventScroll: true });
            }
            const slot = Number(row.getAttribute('data-tmpv-slot'));
            const part = row.getAttribute('data-tmpv-part') === 'extra' ? 'extra' : 'base';
            if (Number.isFinite(slot) && slot >= 0) {
                _tmpvApplySelectionClick(ctx, slot, part, {
                    ctrl: Boolean(e.ctrlKey || e.metaKey),
                    shift: Boolean(e.shiftKey)
                });
            }
        });
        d.tileList.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const row = e.target && e.target.closest ? e.target.closest('.tmpv-tile-row[data-tmpv-slot]') : null;
            if (row) {
                const slot = Number(row.getAttribute('data-tmpv-slot'));
                const part = row.getAttribute('data-tmpv-part') === 'extra' ? 'extra' : 'base';
                if (Number.isFinite(slot) && slot >= 0 && !_tmpvIsRowSelected(ctx, slot, part)) {
                    _tmpvApplySelectionClick(ctx, slot, part, { ctrl: false, shift: false });
                }
            }
            const clickedZThumb = Boolean(e.target && e.target.closest && e.target.closest('.tmpv-thumb-box.is-z'));
            showContextMenu(
                e.clientX,
                e.clientY,
                _tmpvBuildToolsMenuItems(ctx, surface, { x: e.clientX, y: e.clientY }, { zDataOnly: clickedZThumb })
            );
        });

        let listDrag = null;
        const clearListDropClasses = () => {
            d.tileList.querySelectorAll('.is-drag-over-above, .is-drag-over-below, .is-implant-target').forEach((el) => {
                el.classList.remove('is-drag-over-above', 'is-drag-over-below', 'is-implant-target');
            });
        };
        const clearAllListDragState = () => {
            listDrag = null;
            clearListDropClasses();
            d.tileList.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
        };

        d.tileList.addEventListener('dragstart', (e) => {
            if (_tmpvIsReadOnly(ctx) || ctx.saving || ctx.mutating) {
                e.preventDefault();
                return;
            }
            const row = e.target && e.target.closest ? e.target.closest('.tmpv-tile-row[data-tmpv-slot]') : null;
            if (!row) {
                e.preventDefault();
                return;
            }
            const slot = Number(row.getAttribute('data-tmpv-slot'));
            const part = row.getAttribute('data-tmpv-part') === 'extra' ? 'extra' : 'base';
            if (!Number.isFinite(slot) || slot < 0 || (part === 'extra' && ctx.bondSelection)) {
                e.preventDefault();
                return;
            }
            if (part === 'extra') {
                if (!_tmpvIsRowSelected(ctx, slot, 'extra')) {
                    _tmpvApplySelectionClick(ctx, slot, 'extra', { ctrl: false, shift: false });
                }
                listDrag = { kind: 'extra', fromSlot: slot };
                row.classList.add('is-dragging');
            } else {
                if (!_tmpvIsRowSelected(ctx, slot, 'base')) {
                    _tmpvApplySelectionClick(ctx, slot, 'base', { ctrl: false, shift: false });
                }
                const slots = _tmpvSelectedSlots(ctx);
                if (slots.length === 0) {
                    e.preventDefault();
                    return;
                }
                listDrag = { kind: 'base', slots };
                const dragSet = new Set(slots);
                d.tileList.querySelectorAll('.tmpv-tile-row[data-tmpv-slot]').forEach((el) => {
                    if (dragSet.has(Number(el.getAttribute('data-tmpv-slot')))) {
                        el.classList.add('is-dragging');
                    }
                });
            }
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                try {
                    e.dataTransfer.setData('text/plain', `${listDrag.kind}:${slot}`);
                } catch (_) {}
            }
        });

        d.tileList.addEventListener('dragover', (e) => {
            if (!listDrag || _tmpvIsReadOnly(ctx)) return;
            const rawRow = e.target && e.target.closest ? e.target.closest('.tmpv-tile-row[data-tmpv-slot]') : null;
            clearListDropClasses();
            if (!rawRow) return;
            const slot = Number(rawRow.getAttribute('data-tmpv-slot'));
            const part = rawRow.getAttribute('data-tmpv-part') === 'extra' ? 'extra' : 'base';
            if (!Number.isFinite(slot) || slot < 0) return;

            if (listDrag.kind === 'extra') {
                const tile = _tmpvFindTile(ctx, slot);
                if (part === 'base' && slot !== listDrag.fromSlot && tile && tile.present && !tile.hasExtra) {
                    e.preventDefault();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                    rawRow.classList.add('is-implant-target');
                }
                return;
            }

            if (listDrag.slots.includes(slot)) return;
            const targetRow = part === 'base'
                ? rawRow
                : (d.tileList.querySelector(`.tmpv-tile-row[data-tmpv-slot="${slot}"][data-tmpv-part="base"]`) || rawRow);
            const rect = targetRow.getBoundingClientRect();
            const insertAfter = part === 'extra' || (e.clientY > rect.top + rect.height * 0.5);
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            targetRow.classList.add(insertAfter ? 'is-drag-over-below' : 'is-drag-over-above');
        });

        d.tileList.addEventListener('dragleave', (e) => {
            if (!listDrag) return;
            if (!e.relatedTarget || !d.tileList.contains(e.relatedTarget)) {
                clearListDropClasses();
            }
        });

        d.tileList.addEventListener('drop', (e) => {
            if (!listDrag || _tmpvIsReadOnly(ctx)) return;
            const dragSnapshot = listDrag;
            const rawRow = e.target && e.target.closest ? e.target.closest('.tmpv-tile-row[data-tmpv-slot]') : null;
            clearAllListDragState();
            if (!rawRow) return;
            const targetSlot = Number(rawRow.getAttribute('data-tmpv-slot'));
            const part = rawRow.getAttribute('data-tmpv-part') === 'extra' ? 'extra' : 'base';
            if (!Number.isFinite(targetSlot) || targetSlot < 0) return;

            if (dragSnapshot.kind === 'extra') {
                const tile = _tmpvFindTile(ctx, targetSlot);
                if (part === 'base' && targetSlot !== dragSnapshot.fromSlot && tile && tile.present && !tile.hasExtra) {
                    e.preventDefault();
                    _tmpvRunStructureOp(ctx, {
                        kind: 'implantExtra',
                        fromSlot: dragSnapshot.fromSlot,
                        toSlot: targetSlot
                    }, {
                        afterSelect: [targetSlot],
                        refreshThumbs: true
                    });
                }
                return;
            }

            if (dragSnapshot.slots.includes(targetSlot)) return;
            const targetRow = part === 'base'
                ? rawRow
                : (d.tileList.querySelector(`.tmpv-tile-row[data-tmpv-slot="${targetSlot}"][data-tmpv-part="base"]`) || rawRow);
            const rect = targetRow.getBoundingClientRect();
            const insertAfter = part === 'extra' || (e.clientY > rect.top + rect.height * 0.5);
            const plan = _tmpvBuildDropReorder(ctx, dragSnapshot.slots, targetSlot, insertAfter);
            if (!plan) return;
            e.preventDefault();
            _tmpvRunStructureOp(ctx, { kind: 'reorderTiles', order: plan.order }, {
                remapSelectionMap: plan.oldToNew,
                refreshThumbs: true
            });
        });

        d.tileList.addEventListener('dragend', clearAllListDragState);
    }

    // Batch property editor & Bond/multi-select position bindings
    const applyBasePosDelta = (dx, dy) => {
        if ((dx === 0 && dy === 0) || _tmpvIsReadOnly(ctx)) return;
        const targets = _tmpvSelectedSlots(ctx)
            .map((slot) => {
                const tile = _tmpvFindTile(ctx, slot);
                if (!tile || !tile.present) return null;
                return { slot, part: (ctx.bondSelection && tile.hasExtra) ? 'both' : 'base' };
            })
            .filter(Boolean);
        if (targets.length === 0) return;
        _tmpvRunStructureOp(ctx, { kind: 'moveTiles', targets, dx, dy }, { refreshThumbs: false });
    };

    const applyExtraPosDelta = (dx, dy) => {
        if ((dx === 0 && dy === 0) || _tmpvIsReadOnly(ctx)) return;
        const targets = _tmpvSelectedSlots(ctx)
            .filter((s) => {
                const tile = _tmpvFindTile(ctx, s);
                return Boolean(tile && tile.present && tile.hasExtra);
            })
            .map((slot) => ({ slot, part: 'extra' }));
        if (targets.length === 0) return;
        _tmpvRunStructureOp(ctx, { kind: 'moveTiles', targets, dx, dy }, { refreshThumbs: false });
    };

    const bindPosInput = (inputEl, fieldKey) => {
        if (!inputEl) return;
        inputEl.addEventListener('change', () => {
            const selSlots = _tmpvSelectedSlots(ctx);
            if (selSlots.length !== 1 || _tmpvIsReadOnly(ctx)) return;
            const val = _tmpvParseIntField(inputEl.value);
            const tile = _tmpvFindTile(ctx, selSlots[0]);
            if (val === null || !tile || !tile.present) {
                _tmpvRefreshAllEditorForms(ctx);
                return;
            }
            if ((fieldKey === 'x' || fieldKey === 'y') && ctx.bondSelection && tile.hasExtra) {
                const dx = fieldKey === 'x' ? val - (Number(tile.x) || 0) : 0;
                const dy = fieldKey === 'y' ? val - (Number(tile.y) || 0) : 0;
                if (dx === 0 && dy === 0) {
                    _tmpvRefreshAllEditorForms(ctx);
                    return;
                }
                applyBasePosDelta(dx, dy);
                return;
            }
            const op = { kind: 'setTilePos', slot: selSlots[0] };
            op[fieldKey] = val;
            _tmpvRunStructureOp(ctx, op, { refreshThumbs: false });
        });
    };
    bindPosInput(d.inX, 'x');
    bindPosInput(d.inY, 'y');
    bindPosInput(d.inEX, 'extraX');
    bindPosInput(d.inEY, 'extraY');

    if (Array.isArray(d.posStepBtns)) {
        d.posStepBtns.forEach((btn) => {
            const [axis, rawDir] = String(btn.getAttribute('data-tmpv-pos-step') || '').split(':');
            const dir = Number(rawDir) || 0;
            if (!axis || !dir) return;
            setupAutoRepeat(btn, (ev) => {
                if (btn.disabled || _tmpvIsReadOnly(ctx)) return;
                const big = Math.max(1, Math.round((Number(ctx.info && ctx.info.blockWidth) || 60) / 12));
                const step = (ev && (ev.ctrlKey || ev.metaKey || ev.shiftKey)) ? big : 1;
                const delta = dir * step;
                if (axis === 'x') applyBasePosDelta(delta, 0);
                else if (axis === 'y') applyBasePosDelta(0, delta);
                else if (axis === 'ex') applyExtraPosDelta(delta, 0);
                else if (axis === 'ey') applyExtraPosDelta(0, delta);
            });
        });
    }

    if (d.inApplyAll) {
        d.inApplyAll.addEventListener('change', () => {
            ctx.applyAll = Boolean(d.inApplyAll.checked);
            _tmpvRefreshAllEditorForms(ctx);
        });
    }
    if (d.inHeight) {
        d.inHeight.addEventListener('change', () => {
            if (_tmpvIsReadOnly(ctx)) return;
            const parsed = _tmpvParseIntField(d.inHeight.value);
            if (parsed === null) {
                _tmpvRefreshAllEditorForms(ctx);
                return;
            }
            const height = _tmpvClampByte(parsed);
            d.inHeight.value = String(height);
            _tmpvApplyBatchMeta(ctx, { height });
        });
    }
    if (d.inLand) {
        d.inLand.addEventListener('change', () => {
            if (_tmpvIsReadOnly(ctx) || d.inLand.value === '') return;
            const landType = Math.min(15, Math.max(0, Number.parseInt(d.inLand.value, 10) || 0));
            _tmpvApplyBatchMeta(ctx, { landType });
        });
    }
    if (d.rampTrigger) {
        d.rampTrigger.addEventListener('click', (e) => {
            e.stopPropagation();
            if (_tmpvIsReadOnly(ctx)) return;
            const raw = d.rampTrigger.dataset.currentRamp;
            const cur = raw !== '' && raw !== undefined ? Number.parseInt(raw, 10) : null;
            _tmpvOpenRampPopover(d.rampTrigger, ctx, Number.isFinite(cur) ? cur : null);
        });
    }
    if (d.inRLeft) {
        d.inRLeft.addEventListener('change', () => {
            if (_tmpvIsReadOnly(ctx)) return;
            _tmpvApplyBatchMeta(ctx, { radarLeft: _tmpvHexToRgb(d.inRLeft.value) });
        });
    }
    if (d.inRRight) {
        d.inRRight.addEventListener('change', () => {
            if (_tmpvIsReadOnly(ctx)) return;
            _tmpvApplyBatchMeta(ctx, { radarRight: _tmpvHexToRgb(d.inRRight.value) });
        });
    }
    if (d.autoRadarBtn) {
        d.autoRadarBtn.addEventListener('click', () => {
            if (_tmpvIsReadOnly(ctx)) return;
            if (!ctx.activePalette || !ctx.activePalette.target) {
                showNotification(t('tmpv_auto_radar_no_pal'), 'warning', 3200);
                return;
            }
            _tmpvApplyBatchMeta(ctx, {
                autoRadarPaletteTarget: _tmpvCloneMediaTarget(ctx.activePalette.target)
            });
        });
    }
    if (d.inDmg) {
        d.inDmg.addEventListener('change', () => {
            if (_tmpvIsReadOnly(ctx)) return;
            d.inDmg.indeterminate = false;
            _tmpvApplyBatchMeta(ctx, { hasDamaged: Boolean(d.inDmg.checked) });
        });
    }

    // Collapsible Z-Data panel (Predefined PNGs + Generate from Extra Image)
    bindCollapsible(d.zgenHdr, () => {
        ctx.zgenOpen = !ctx.zgenOpen;
        _tmpvRefreshAllEditorForms(ctx);
    });
    const bindPredefGrid = (gridEl) => {
        if (!gridEl) return;
        gridEl.addEventListener('click', (e) => {
            const btn = e.target && e.target.closest ? e.target.closest('[data-tmpv-zpre-id]') : null;
            if (!btn || btn.disabled) return;
            const id = Number.parseInt(btn.getAttribute('data-tmpv-zpre-id'), 10);
            const target = btn.getAttribute('data-tmpv-zpre-target') || 'base';
            if (Number.isFinite(id)) _tmpvApplyPredefinedZ(ctx, id, target);
        });
    };
    bindPredefGrid(d.zpreCellGrid);
    bindPredefGrid(d.zpreExtraGrid);

    if (d.zgenMin) {
        d.zgenMin.addEventListener('change', () => {
            const defRange = _tmpvDefaultZRangeForInfo(ctx.info);
            ctx.zgenMin = _tmpvClampZ(d.zgenMin.value, defRange.min);
            d.zgenMin.value = String(ctx.zgenMin);
        });
    }
    if (d.zgenMax) {
        d.zgenMax.addEventListener('change', () => {
            const defRange = _tmpvDefaultZRangeForInfo(ctx.info);
            ctx.zgenMax = _tmpvClampZ(d.zgenMax.value, defRange.max);
            d.zgenMax.value = String(ctx.zgenMax);
        });
    }
    d.zimgBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const modeId = btn.getAttribute('data-tmpv-zimg');
            if (modeId) _tmpvRunExtraZFromImage(ctx, modeId);
        });
    });

    // Collapsible Cell Data Table
    if (d.tableOnlyWrap) {
        d.tableOnlyWrap.addEventListener('click', (e) => e.stopPropagation());
    }
    if (d.tableOnlyChk) {
        d.tableOnlyChk.addEventListener('change', (e) => {
            e.stopPropagation();
            ctx.tableOnlySelected = Boolean(d.tableOnlyChk.checked);
            const all = _tmpvAllSurfaces(ctx);
            for (let i = 0; i < all.length; i++) _tmpvRenderDataTable(all[i], ctx);
        });
    }
    bindCollapsible(d.tableHdr, () => {
        ctx.tableOpen = !ctx.tableOpen;
        _tmpvRefreshAllChrome(ctx);
        const all = _tmpvAllSurfaces(ctx);
        for (let i = 0; i < all.length; i++) _tmpvBlitCompositeToSurface(all[i], ctx);
    });
    if (d.tableBody) {
        d.tableBody.addEventListener('click', (e) => {
            const tr = e.target && e.target.closest ? e.target.closest('tr[data-tmpv-tbl-slot]') : null;
            if (!tr) return;
            const slot = Number(tr.getAttribute('data-tmpv-tbl-slot'));
            if (Number.isFinite(slot) && slot >= 0) {
                _tmpvApplySelectionClick(ctx, slot, 'base', {
                    ctrl: Boolean(e.ctrlKey || e.metaKey),
                    shift: Boolean(e.shiftKey),
                    scrollRow: true
                });
            }
        });
    }

    // Surface-scoped keyboard shortcuts (Ctrl+S/Z/Y/A/[/], M, Arrow nudge)
    _tmpvLastActiveCtx = ctx;
    _tmpvBindFloatPopGlobals();
    if (d.root) {
        d.root.addEventListener('pointerdown', () => { _tmpvLastActiveCtx = ctx; });
        d.root.addEventListener('focusin', () => { _tmpvLastActiveCtx = ctx; });
        d.root.addEventListener('keydown', (e) => _tmpvHandleShortcutKeyDown(e, ctx));
    }

    _tmpvRefreshSurfaceChrome(surface, ctx);
    if (ctx.compositeCanvas && ctx.compositeWidth > 0 && ctx.compositeHeight > 0) {
        _tmpvBlitCompositeToSurface(surface, ctx);
    }
    refreshTooltips(container);
    return surface;
}

function _tmpvHandleShortcutKeyDown(e, ctx) {
    if (!ctx || ctx.disposed || !ctx.loaded) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const k = String(e.key || '').toLowerCase();

    if (ctrl && !e.altKey && k === 's' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        _tmpvRequestSave(ctx);
        return;
    }

    const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
    const inTextInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (inTextInput) return;

    if (matchesHotkey('palette-prev', e)) {
        e.preventDefault();
        e.stopPropagation();
        _tmpvStepPalette(ctx, -1);
        return;
    }
    if (matchesHotkey('palette-next', e)) {
        e.preventDefault();
        e.stopPropagation();
        _tmpvStepPalette(ctx, 1);
        return;
    }

    if (!e.altKey && !_tmpvIsReadOnly(ctx) && ctx.moveTool && (
        e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown'
    )) {
        const targets = _tmpvBuildSelectedParts(ctx);
        if (targets.length === 0) return;
        const bigStep = Math.max(1, Math.round((Number(ctx.info && ctx.info.blockWidth) || 60) / 12));
        const step = ctrl ? bigStep : (e.shiftKey ? 4 : 1);
        const dx = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
        const dy = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
        e.preventDefault();
        e.stopPropagation();
        _tmpvRunStructureOp(ctx, { kind: 'moveTiles', targets, dx, dy }, { refreshThumbs: false });
        return;
    }

    if (ctrl && !e.altKey) {
        if (k === 'z' && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            _tmpvUndoRedo(ctx, 'undo');
        } else if ((k === 'y' && !e.shiftKey) || (k === 'z' && e.shiftKey)) {
            e.preventDefault();
            e.stopPropagation();
            _tmpvUndoRedo(ctx, 'redo');
        } else if (k === 'a' && !e.shiftKey) {
            const present = _tmpvPresentSlots(ctx);
            if (present.length > 0) {
                e.preventDefault();
                e.stopPropagation();
                _tmpvAddSlotsToSelection(ctx, present);
                _tmpvRefreshAllChrome(ctx);
                _tmpvRenderComposite(ctx, { refreshPick: false });
            }
        }
        return;
    }

    if (!ctrl && !e.altKey) {
        if (k === 'm' && !e.shiftKey && !_tmpvIsReadOnly(ctx)) {
            e.preventDefault();
            e.stopPropagation();
            ctx.moveTool = !ctx.moveTool;
            _tmpvRefreshAllChrome(ctx);
            return;
        }
    }
}

/* ==========================================================================
   INSPECTOR ENTRY POINT & REGISTRY REGISTRATION
   ========================================================================== */

function _tmpvRenderInspector(pane, entry, mountEl, opts = {}) {
    const isPip = Boolean(opts && opts.mode === 'pip');
    if (!pane || !entry || !mountEl) {
        if (!isPip) cleanupTmpInspector();
        return () => {};
    }
    const target = _tmpvBuildTarget(pane, entry);
    if (!target) return () => {};

    const looseKey = _tmpvLooseKey(pane.location, entry.name);

    // Rebind live session across docked in-place self-save to preserve sessionId and undo history
    if (!isPip && _tmpvPendingRebind.has(looseKey)) {
        const existing = _tmpvPendingRebind.get(looseKey);
        _tmpvPendingRebind.delete(looseKey);
        if (existing && existing.loaded && existing.sessionId) {
            if (_tmpvDockedMountEl && _tmpvDockedMountEl !== mountEl) {
                _tmpvInstances.delete(_tmpvDockedMountEl);
            }
            existing.pane = pane;
            existing.entry = entry;
            existing.destLocation = cloneLocation(pane.location);
            existing.isBag = isBagLocation(pane.location);
            existing.fileName = String(entry.name || existing.fileName);
            existing.target = target;
            existing.mountEl = mountEl;
            existing.disposed = false;
            existing.rebindInProgress = false;
            if (opts && typeof opts.onDirtyChange === 'function') {
                existing.onDirtyChange = opts.onDirtyChange;
            }
            if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
                try {
                    opts.onRegisterDirtyCheck(() => Boolean(existing && !existing.disposed && existing.loaded && existing.dirty));
                } catch (_) {}
            }
            _tmpvInstances.set(mountEl, existing);
            _tmpvDockedMountEl = mountEl;
            existing.inlineSurface = _tmpvMountSurface(existing, mountEl, 'docked');
            return () => cleanupTmpInspector(mountEl);
        }
    }

    cleanupTmpInspector(mountEl);
    if (!isPip && _tmpvDockedMountEl && _tmpvDockedMountEl !== mountEl) {
        cleanupTmpInspector(_tmpvDockedMountEl);
    }

    const prefs = _tmpvReadPrefs();
    const seq = ++_tmpvSeqCounter;
    const ctx = {
        seq,
        isPip,
        isDocked: !isPip,
        disposed: false,
        rebindInProgress: false,
        loaded: false,
        dirty: false,
        canUndo: false,
        canRedo: false,
        saving: false,
        mutating: false,
        pane,
        entry,
        mountEl,
        destLocation: cloneLocation(pane.location),
        isBag: isBagLocation(pane.location),
        fileName: String(entry.name || ''),
        target,
        sessionId: null,
        info: null,
        isClassicReadOnly: false,
        palettes: [],
        activePalette: null,
        activePaletteColors: _tmpvBuildGrayscalePalette(),
        hoverPalette: null,
        hoverPaletteColors: null,
        palDrawerOpen: false,
        viewMode: prefs.viewMode,
        showExtra: prefs.showExtra,
        gridStyle: prefs.gridStyle,
        flatCells: prefs.flatCells,
        bondSelection: prefs.bondSelection,
        showEmpty: prefs.showEmpty,
        pixelGrid: false,
        showDamaged: false,
        isolateSelected: false,
        moveTool: false,
        bgMode: prefs.bgMode,
        zoom: prefs.zoom,
        stripOpen: true,
        zgenOpen: isPip,
        tableOpen: false,
        zgenMin: 15,
        zgenMax: 30,
        zgenPreset: 'slope_n',
        zgenProcMin: 0,
        zgenProcMax: 30,
        zgenInvert: false,
        zgenLivePreview: true,
        zPreview: null,
        zTest: {
            sprite: 'infantry',
            bg: 'normal',
            autoHeight: true,
            height: 0,
            zAdjust: 0,
            gradient: 'deg90',
            pinned: false,
            active: false,
            footX: 0,
            footY: 0
        },
        depthAudit: {
            subMode: 'true_depth',
            scale: 'cell',
            refProfile: 'flat',
            width: 0,
            height: 0,
            blockW: 0,
            blockH: 0,
            flags: 0,
            cacheKey: '',
            dv: null,
            stats: null,
            hoverX: -1,
            hoverY: -1
        },
        applyAll: false,
        selectedKeys: new Set(),
        selectedSlot: null,
        activePart: 'base',
        anchorKey: null,
        hoveredSlot: null,
        mutationRev: 0,
        renderSeq: 0,
        thumbSeq: 0,
        thumbMap: new Map(),
        pickSeq: 0,
        pickCacheKey: '',
        pickBuffer: null,
        compositeCanvas: null,
        compositeWidth: 0,
        compositeHeight: 0,
        inlineSurface: null,
        pipKeyHost: null,
        pipKeyHandler: null,
        onDirtyChange: (opts && typeof opts.onDirtyChange === 'function') ? opts.onDirtyChange : null,
        onSessionId: (opts && typeof opts.onSessionId === 'function') ? opts.onSessionId : null
    };

    if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
        try {
            opts.onRegisterDirtyCheck(() => Boolean(ctx && !ctx.disposed && ctx.loaded && ctx.dirty));
        } catch (_) {}
    }

    if (isPip) {
        const pipWin = (mountEl.closest ? mountEl.closest('.pip-window') : null) || window;
        const onPipKey = (e) => {
            if (ctx.disposed || !ctx.loaded) return;
            if (!document.contains(mountEl) || (mountEl.closest && mountEl.closest('[hidden]'))) return;
            if (e.target && e.target.closest && e.target.closest('.modal-overlay')) return;
            const ctrl = e.ctrlKey || e.metaKey;
            if (ctrl && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 's') {
                e.preventDefault();
                e.stopPropagation();
                _tmpvRequestSave(ctx);
            }
        };
        pipWin.addEventListener('keydown', onPipKey);
        ctx.pipKeyHost = pipWin;
        ctx.pipKeyHandler = onPipKey;
    }

    _tmpvInstances.set(mountEl, ctx);
    if (!isPip) {
        _tmpvDockedMountEl = mountEl;
    }

    const isStale = () => ctx.disposed || _tmpvInstances.get(mountEl) !== ctx || ctx.seq !== seq || !document.contains(mountEl);
    mountEl.innerHTML = `<div class="tmpv-stage-loading">${escapeHtml(t('tmpv_loading'))}</div>`;

    (async () => {
        let info;
        try {
            const expectedGen = _tmpvFindExpectedGeneration(pane.location, pane);
            info = await api.openTmpSession({
                target,
                location: cloneLocation(pane.location),
                expectedGeneration: expectedGen
            });
        } catch (err) {
            if (isStale()) return;
            const detail = err && err.message ? err.message : t('tmpv_load_error');
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(detail)}</div>`;
            return;
        }
        if (isStale()) {
            if (info && info.sessionId) {
                api.closeTmpSession({ sessionId: info.sessionId }).catch(() => {});
            }
            return;
        }

        ctx.sessionId = info.sessionId;
        ctx.info = info;
        ctx.isClassicReadOnly = Boolean(info.isClassicReadOnly);
        ctx.canUndo = Boolean(info.canUndo);
        ctx.canRedo = Boolean(info.canRedo);
        const zRange = _tmpvDefaultZRangeForInfo(info);
        ctx.zgenMin = zRange.min;
        ctx.zgenMax = zRange.max;
        ctx.zgenProcMin = 0;
        ctx.zgenProcMax = _tmpvDefaultProceduralMaxZ(info);
        if (!_tmpvIsModeAllowedForDoc(ctx, ctx.viewMode)) {
            ctx.viewMode = 'normal';
        }
        const firstPresent = Array.isArray(info.tiles) ? info.tiles.find((tile) => tile && tile.present) : null;
        if (firstPresent) {
            _tmpvSetSingleSelection(ctx, Number(firstPresent.slot), 'base');
        }
        _tmpvSetDirty(ctx, Boolean(info.dirty));

        if (typeof ctx.onSessionId === 'function' && ctx.sessionId) {
            try {
                ctx.onSessionId('tmp', ctx.sessionId);
            } catch (_) {}
        }

        await _tmpvDiscoverPalettes(ctx, false);
        if (isStale()) return;

        const resolvedPal = await _tmpvResolveInitialPaletteAndColors(ctx, ctx.palettes, info, isPip);
        ctx.activePalette = resolvedPal.palette;
        ctx.activePaletteColors = resolvedPal.colors;
        if (isStale()) return;

        ctx.loaded = true;
        ctx.inlineSurface = _tmpvMountSurface(ctx, mountEl, isPip ? 'pip' : 'docked');
        await Promise.all([
            _tmpvRenderComposite(ctx, { refreshPick: true }),
            _tmpvRefreshTileThumbs(ctx)
        ]);
    })();

    return () => cleanupTmpInspector(mountEl);
}

export function registerTmpViewer() {
    registerViewer({
        id: 'tmp',
        priority: 25,
        labelKey: 'viewer_label_tmp',
        inspectAsSelectable: true,
        canHandle(entry, pane) {
            return _tmpvIsTmpEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _tmpvRenderInspector(pane, entry, mountEl, opts);
        },
        cleanup: cleanupTmpInspector,
        getRowIconKey() {
            return 'grid';
        },
        onDoubleClick(pane) {
            return _tmpvOpenInspectorForEntry(pane);
        }
    });
}
