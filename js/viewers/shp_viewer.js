/**
 * Advanced MIX Editor — Interactive SHP Sprite Inspector, Cross-SHP Frame Clipboard,
 * Sequence Detection, Export & Batch Conversion Module.
 * Supports SHP (TS/RA2/YR R/W), SHP (TD/RA1 R/W), and Dune II SHP (R/O).
 * Plugs into ViewerRegistry ('shp', priority 26).
 */

import {
    ICONS,
    SHP_EXTENSIONS,
    WSA_EXTENSIONS,
    SHP_FPS_PRESETS,
    SHP_REMAP_SWATCHES
} from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import { getActionTooltip, getPalettePillTooltip } from '../core/hotkeys.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    normalizePathKey,
    resolveProfileForLocation,
    getActiveTab,
    getPartnerPane,
    formatBytes,
    savePersistedState,
    getDialogPref,
    saveDialogPref,
    paletteTargetKey,
    rememberViewerPalette,
    clearRememberedViewerPalette,
    getRememberedViewerPalette,
    consumeExplicitActivePalette
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    hideAllPopups,
    toggleInspectorDrawer,
    createZoomStepper,
    showContextMenu,
    getDevicePixelRatio,
    snapElementToPixel,
    watchDevicePixelRatio
} from '../core/ui.js';
import {
    _dlgIsBuiltinPaletteTarget,
    _dlgIsBuiltinPalette,
    _dlgNormalizeGameTag,
    _dlgBuiltinGameTag,
    _dlgBuiltinGroupLabel,
    _dlgBuiltinGameMatchRank,
    _dlgFormatBuiltinBadgeText,
    _dlgRenderPaletteOriginBadgeHtml,
    _dlgRenderGroupedPaletteRows,
    _dlgPaletteTargetKey
} from '../dialogs/dialog_base.js';
import {
    showExportShpFramesDialog,
    showExportShpSpriteSheetDialog,
    showExportShpGifDialog,
    showCreateShpDialog,
    showBatchConvertShpDialog,
    showShpPasteOptionsDialog
} from '../dialogs/shp_dialogs.js';
import { openShpEditorDialog } from '../dialogs/shp_editor_dialog.js';
import {
    joinDiskPath,
    handleSwapLockedResult
} from '../explorer/operations.js';
import { reloadPane, renderInspectorSlot } from '../explorer/pane.js';
import {
    registerViewer,
    buildInspectorFileMetaRows,
    renderInspectorFileMetaCardHtml
} from './registry.js';

const _SHPV_BG_MODES = ['checker', 'dark', 'black', 'blue', 'magenta'];
const _SHPV_ZOOM_MIN_PCT = 25;
const _SHPV_ZOOM_MAX_PCT = 1600;
const _SHPV_ZOOM_STEP_PCT = 25;
const _SHPV_CONVERTIBLE_IMAGE_EXTS = new Set([
    'png', 'pcx', 'bmp', 'tga', 'dds', 'jpg', 'jpeg', 'webp', 'gif', 'cps'
]);
const _SHPV_CONVERTIBLE_IMAGE_TYPES = new Set([
    'PNG', 'PCX', 'BMP', 'TGA', 'DDS', 'JPG', 'JPEG', 'WEBP', 'GIF', 'CPS'
]);
const _SHPV_COMMON_PAL_NAMES = [
    'unittem.pal', 'temperat.pal', 'cameo.pal', 'anim.pal', 'mousepal.pal',
    'isotem.pal', 'snow.pal', 'urban.pal', 'lunar.pal', 'desert.pal', 'interior.pal', 'palet.pal'
];
const _SHPV_CONTEXT_ORIGIN_KINDS = new Set([
    'currentMix', 'parentMix', 'currentDir', 'siblingMix', 'partner', 'external'
]);
const _SHPV_THEATRE_TO_CLASSIC = {
    tem: 'temperat.pal',
    sno: 'snow.pal',
    urb: 'urban.pal',
    ubn: 'urbann.pal',
    lun: 'lunar.pal',
    des: 'desert.pal'
};
const _SHPV_EXT_THEATRE_MAP = Object.freeze({
    tem: { iso: 'tem', classic: ['temperat.pal'] },
    sno: { iso: 'sno', classic: ['snow.pal'] },
    win: { iso: 'sno', classic: ['winter.pal', 'snow.pal', 'temperat.pal'] },
    urb: { iso: 'urb', classic: ['urban.pal'] },
    ubn: { iso: 'ubn', classic: ['urbann.pal', 'urban.pal'] },
    des: { iso: 'des', classic: ['desert.pal'] },
    lun: { iso: 'lun', classic: ['lunar.pal'] },
    int: { iso: null, classic: ['interior.pal', 'temperat.pal'] },
    jun: { iso: 'tem', classic: ['jungle.pal', 'temperat.pal'] },
    juv: { iso: 'tem', classic: ['jungle.pal', 'temperat.pal'] }
});
const _SHPV_DEFAULT_REMAP_CURVE = [
    1.000, 0.937, 0.875, 0.812, 0.749, 0.686, 0.624, 0.561,
    0.498, 0.435, 0.373, 0.310, 0.247, 0.184, 0.125, 0.071
];
const _SHPV_MAX_PAL_CACHE = 48;
const _SHPV_MAX_INDICES_CACHE = 16;
const _SHPV_THUMB_BATCH_SIZE = 64;

const _shpvInstances = new WeakMap();
let _shpvDockedMountEl = null;
let _shpvSeqCounter = 0;
let _shpvPopoverOwnerCtx = null;
let _shpvPopoverAnchorEl = null;
let _shpvDiscoveredPalettes = [];

function _shpvGetDockedCtx() {
    if (!_shpvDockedMountEl || !document.contains(_shpvDockedMountEl)) return null;
    const rec = _shpvInstances.get(_shpvDockedMountEl);
    return (rec && !rec.disposed) ? rec.ctx : null;
}
let _shpvPopoverEl = null;
let _shpvPopoverGlobalBound = false;
let _shpvAutoSelect = true;
let _shpvLastTheatre = 'tem';
let _shpvLastDiscoveredKey = '';
const _shpvPaletteColorsCache = new Map();

// UI preferences (hydrated from and persisted to Advanced-MIX-Editor.ini via state.prefs)
const _shpvUiPrefs = {
    zoom: 'fit',
    bgMode: 'checker',
    transparentZero: false,
    showBbox: false,
    thumbsExpanded: true,
    palGridExpanded: false,
    fps: 15,
    loop: true,
    remapId: 'original',
    shadowMode: 'normal',
    gameGrid: 'none',
    gameGridW: 96,
    gameGridH: 48
};

function _shpvClampGridDim(val, fallback, minVal, maxVal) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n) || n < minVal) return fallback;
    return Math.min(maxVal, n);
}

function _shpvHydrateUiPrefsFromState() {
    const p = state && state.prefs;
    if (!p) return;
    const zRaw = String(p.shpZoom ?? 'fit').toLowerCase();
    const zNum = Number(zRaw);
    _shpvUiPrefs.zoom = zRaw === 'fit'
        ? 'fit'
        : (Number.isFinite(zNum) && zNum >= _SHPV_ZOOM_MIN_PCT / 100 && zNum <= _SHPV_ZOOM_MAX_PCT / 100 ? Math.round(zNum * 100) / 100 : 'fit');
    _shpvUiPrefs.bgMode = _SHPV_BG_MODES.includes(p.shpBgMode) ? p.shpBgMode : 'checker';
    _shpvUiPrefs.transparentZero = !!p.shpTransparentZero;
    _shpvUiPrefs.showBbox = !!p.shpShowBbox;
    _shpvUiPrefs.thumbsExpanded = p.shpThumbsExpanded !== false;
    _shpvUiPrefs.palGridExpanded = !!p.shpPalGridExpanded;
    const fpsNum = Number(p.shpFps);
    _shpvUiPrefs.fps = SHP_FPS_PRESETS.includes(fpsNum) ? fpsNum : 15;
    _shpvUiPrefs.loop = p.shpLoop !== false;
    _shpvUiPrefs.remapId = SHP_REMAP_SWATCHES.some((s) => s.id === p.shpRemapId) ? p.shpRemapId : 'original';
    _shpvUiPrefs.shadowMode = (p.shpShadowMode === 'shadowOnly' || p.shpShadowMode === 'composite')
        ? p.shpShadowMode
        : 'normal';
    if (typeof p.shpLastTheatre === 'string' && _SHPV_THEATRE_TO_CLASSIC[p.shpLastTheatre]) {
        _shpvLastTheatre = p.shpLastTheatre;
    }
    const gridPref = getDialogPref('shpViewer', { gameGrid: 'none', gameGridW: 96, gameGridH: 48 });
    _shpvUiPrefs.gameGrid = (gridPref.gameGrid === 'ts' || gridPref.gameGrid === 'ra2' || gridPref.gameGrid === 'custom')
        ? gridPref.gameGrid
        : 'none';
    _shpvUiPrefs.gameGridW = _shpvClampGridDim(gridPref.gameGridW, 96, 4, 4096);
    _shpvUiPrefs.gameGridH = _shpvClampGridDim(gridPref.gameGridH, 48, 2, 2048);
}

function _shpvPersistUiPrefs() {
    if (!state || !state.prefs) return;
    state.prefs.shpZoom = _shpvUiPrefs.zoom === 'fit' ? 'fit' : String(_shpvUiPrefs.zoom);
    state.prefs.shpBgMode = _shpvUiPrefs.bgMode;
    state.prefs.shpTransparentZero = !!_shpvUiPrefs.transparentZero;
    state.prefs.shpShowBbox = !!_shpvUiPrefs.showBbox;
    state.prefs.shpThumbsExpanded = !!_shpvUiPrefs.thumbsExpanded;
    state.prefs.shpPalGridExpanded = !!_shpvUiPrefs.palGridExpanded;
    state.prefs.shpFps = Number(_shpvUiPrefs.fps) || 15;
    state.prefs.shpLoop = !!_shpvUiPrefs.loop;
    state.prefs.shpRemapId = _shpvUiPrefs.remapId || 'original';
    state.prefs.shpShadowMode = _shpvUiPrefs.shadowMode || 'normal';
    state.prefs.shpLastTheatre = _shpvLastTheatre || 'tem';
    savePersistedState();
}

/* ==========================================================================
   ENTRY CLASSIFICATION, TARGETS & WIRE DECODERS
   ========================================================================== */

function _shpvExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _shpvIsInsideStageClientBox(el, clientX, clientY) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const lx = clientX - rect.left - el.clientLeft;
    const ly = clientY - rect.top - el.clientTop;
    return lx >= 0 && ly >= 0 && lx < el.clientWidth && ly < el.clientHeight;
}

function _shpvFindInspectorScroller(el) {
    if (!el) return null;
    const body = el.closest ? el.closest('.inspector-body') : null;
    if (body) return body;
    let cur = el.parentElement;
    while (cur) {
        const cs = getComputedStyle(cur);
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight) {
            return cur;
        }
        cur = cur.parentElement;
    }
    return null;
}

function _shpvWheelDeltaToPx(delta, deltaMode, pagePx) {
    if (deltaMode === 1) return delta * 16;
    if (deltaMode === 2) return delta * Math.max(1, pagePx || 400);
    return delta;
}

function _shpvAttachStagePanAndWheel(stageEl, options = {}) {
    if (!stageEl) {
        return { syncPannable() {}, isDragging() { return false; }, cleanup() {} };
    }
    const DRAG_THRESHOLD_SQ = 16; // 4 px
    const onSingleClick = typeof options.onSingleClick === 'function' ? options.onSingleClick : null;
    const isPlayable = typeof options.isPlayable === 'function' ? options.isPlayable : () => false;
    const onZoomStep = typeof options.onZoomStep === 'function' ? options.onZoomStep : null;

    let drag = null;
    let suppressNextClick = false;
    let suppressTimer = null;

    const canPan = () =>
        (stageEl.scrollWidth - stageEl.clientWidth > 1) ||
        (stageEl.scrollHeight - stageEl.clientHeight > 1);

    const syncPannable = () => {
        const pannable = canPan();
        stageEl.classList.toggle('is-pannable', pannable);
        stageEl.classList.toggle('is-playable', !pannable && Boolean(isPlayable()));
    };

    const detachWindowListeners = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerEnd);
        window.removeEventListener('pointercancel', onPointerEnd);
        window.removeEventListener('blur', onPointerEnd);
    };

    const endDrag = (scheduleSuppress) => {
        if (!drag) return;
        const wasMoved = drag.moved;
        const capId = drag.captured ? drag.pointerId : null;
        drag = null;
        detachWindowListeners();
        stageEl.classList.remove('is-dragging');
        if (capId !== null && typeof stageEl.releasePointerCapture === 'function') {
            try {
                if (!stageEl.hasPointerCapture || stageEl.hasPointerCapture(capId)) {
                    stageEl.releasePointerCapture(capId);
                }
            } catch (_) {}
        }
        if (wasMoved && scheduleSuppress) {
            suppressNextClick = true;
            if (suppressTimer !== null) clearTimeout(suppressTimer);
            suppressTimer = setTimeout(() => {
                suppressNextClick = false;
                suppressTimer = null;
            }, 0);
        }
    };

    const onPointerMove = (e) => {
        if (!drag || e.pointerId !== drag.pointerId) return;
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        if (!drag.moved) {
            if ((dx * dx + dy * dy) < DRAG_THRESHOLD_SQ) return;
            drag.moved = true;
            stageEl.classList.add('is-dragging');
            if (typeof stageEl.setPointerCapture === 'function') {
                try {
                    stageEl.setPointerCapture(drag.pointerId);
                    drag.captured = true;
                } catch (_) {}
            }
        }
        e.preventDefault();
        stageEl.scrollLeft = drag.startLeft - dx;
        stageEl.scrollTop = drag.startTop - dy;
    };

    const onPointerEnd = (e) => {
        if (!drag) return;
        if (e && e.type !== 'blur' && e.pointerId !== undefined && e.pointerId !== drag.pointerId) return;
        endDrag(true);
    };

    const onPointerDown = (e) => {
        if (e.button !== 0) return;
        if (!_shpvIsInsideStageClientBox(stageEl, e.clientX, e.clientY)) return;
        if (!canPan()) return;
        if (drag) endDrag(false);
        drag = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            startLeft: stageEl.scrollLeft,
            startTop: stageEl.scrollTop,
            moved: false,
            captured: false
        };
        window.addEventListener('pointermove', onPointerMove, { passive: false });
        window.addEventListener('pointerup', onPointerEnd);
        window.addEventListener('pointercancel', onPointerEnd);
        window.addEventListener('blur', onPointerEnd);
    };

    const onDragStart = (e) => {
        e.preventDefault();
    };

    const onWheel = (e) => {
        if (e.ctrlKey) {
            if (onZoomStep && e.deltaY !== 0) {
                e.preventDefault();
                onZoomStep(e.deltaY < 0 ? 1 : -1);
            }
            return;
        }
        if (stageEl.scrollHeight <= stageEl.clientHeight && stageEl.scrollWidth <= stageEl.clientWidth) {
            return;
        }
        e.preventDefault();
        const scroller = _shpvFindInspectorScroller(stageEl);
        if (scroller) {
            const dy = _shpvWheelDeltaToPx(e.deltaY, e.deltaMode, scroller.clientHeight);
            if (dy !== 0) scroller.scrollTop += dy;
        }
    };

    const onClick = (e) => {
        if (suppressNextClick) {
            suppressNextClick = false;
            if (suppressTimer !== null) {
                clearTimeout(suppressTimer);
                suppressTimer = null;
            }
            return;
        }
        if (e.detail > 0 && !_shpvIsInsideStageClientBox(stageEl, e.clientX, e.clientY)) {
            return;
        }
        if (onSingleClick) onSingleClick(e);
    };

    stageEl.addEventListener('pointerdown', onPointerDown);
    stageEl.addEventListener('dragstart', onDragStart);
    stageEl.addEventListener('wheel', onWheel, { passive: false });
    if (onSingleClick) stageEl.addEventListener('click', onClick);
    syncPannable();

    return {
        syncPannable,
        isDragging: () => Boolean(drag && drag.moved),
        cleanup() {
            endDrag(false);
            if (suppressTimer !== null) {
                clearTimeout(suppressTimer);
                suppressTimer = null;
            }
            suppressNextClick = false;
            stageEl.removeEventListener('pointerdown', onPointerDown);
            stageEl.removeEventListener('dragstart', onDragStart);
            stageEl.removeEventListener('wheel', onWheel);
            if (onSingleClick) stageEl.removeEventListener('click', onClick);
        }
    };
}

function _shpvSplitStem(name) {
    const s = String(name || 'sprite');
    const dot = s.lastIndexOf('.');
    return dot > 0 ? s.slice(0, dot) : s;
}

function _shpvIsWsaEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const ft = String(entry.fileType || '').toUpperCase();
    if (ft === 'WSA') return true;
    return WSA_EXTENSIONS.has(_shpvExtNoDot(entry.name));
}

function _shpvIsShpEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const ft = String(entry.fileType || '').toUpperCase();
    if (ft === 'SHP' || ft === 'WSA') return true;
    const ext = _shpvExtNoDot(entry.name);
    return SHP_EXTENSIONS.has(ext) || WSA_EXTENSIONS.has(ext);
}

function _shpvMakeEmbeddedWsaPalette(info, entryName = '') {
    if (!info || !Array.isArray(info.embeddedPaletteRgb8) || info.embeddedPaletteRgb8.length === 0) {
        return null;
    }
    const colors = _shpvNormalizeColors256(info.embeddedPaletteRgb8);
    return {
        id: '__wsa_embedded__',
        name: t('wsa_embedded_pal_name'),
        originKind: 'embedded',
        originLabel: 'WSA',
        fullPathTooltip: entryName ? `${entryName} (${t('wsa_embedded_pal_name')})` : t('wsa_embedded_pal_name'),
        target: null,
        colorsRgb8: colors,
        previewStrip: _shpvSampleStripColors(colors, 32)
    };
}

function _shpvIsConvertibleImageEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const ft = String(entry.fileType || '').toUpperCase();
    if (_SHPV_CONVERTIBLE_IMAGE_TYPES.has(ft)) return true;
    return _SHPV_CONVERTIBLE_IMAGE_EXTS.has(_shpvExtNoDot(entry.name));
}

function _shpvBuildTarget(pane, entry) {
    if (!pane || !pane.location || !entry) return null;
    if (isMixLocation(pane.location)) {
        const chain = Array.isArray(pane.location.nestedChain)
            ? pane.location.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
            : [];
        return {
            kind: 'mixEntry',
            rootPath: pane.location.rootPath,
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

function _shpvTargetKey(target) {
    return paletteTargetKey(target);
}

function _shpvGameHintForPane(pane) {
    if (!pane || !pane.location) return null;
    if (pane.mixMeta && pane.mixMeta.game) {
        return String(pane.mixMeta.game).toLowerCase();
    }
    const profile = resolveProfileForLocation(pane.location);
    if (profile && profile.game && profile.game !== 'other') {
        return String(profile.game).toLowerCase();
    }
    return null;
}

function _shpvToUint8Array(buffer) {
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    if (ArrayBuffer.isView(buffer)) {
        return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    if (Array.isArray(buffer)) return new Uint8Array(buffer);
    throw new Error(t('mv_bin_invalid'));
}

function _shpvDecodeBinaryRgba(buffer) {
    const bytes = _shpvToUint8Array(buffer);
    if (bytes.byteLength < 16) {
        throw new Error(t('mv_bin_short_header'));
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const needed = width * height * 4;
    if (bytes.byteLength < 16 + needed) {
        throw new Error(t('mv_bin_short_pixels'));
    }
    const rgba = needed > 0
        ? new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 16, needed)
        : new Uint8ClampedArray(0);
    return { width, height, rgba };
}

function _shpvDecodeBinaryThumbnails(buffer) {
    const bytes = _shpvToUint8Array(buffer);
    if (bytes.byteLength < 4) return [];
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = dv.getUint32(0, true);
    let offset = 4;
    const out = [];
    for (let i = 0; i < count; i++) {
        if (offset + 12 > bytes.byteLength) break;
        const frameIndex = dv.getUint32(offset, true);
        const tw = dv.getUint32(offset + 4, true);
        const th = dv.getUint32(offset + 8, true);
        offset += 12;
        const byteLen = tw * th * 4;
        if (offset + byteLen > bytes.byteLength) break;
        const rgba = byteLen > 0
            ? new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + offset, byteLen)
            : new Uint8ClampedArray(0);
        offset += byteLen;
        out.push({ frameIndex, width: tw, height: th, rgba });
    }
    return out;
}

function _shpvDecodeFrameIndices(buffer) {
    const bytes = _shpvToUint8Array(buffer);
    if (bytes.byteLength < 12) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const canvasW = dv.getUint16(0, true);
    const canvasH = dv.getUint16(2, true);
    const cx = dv.getUint16(4, true);
    const cy = dv.getUint16(6, true);
    const cw = dv.getUint16(8, true);
    const ch = dv.getUint16(10, true);
    const need = cw * ch;
    const avail = Math.min(need, Math.max(0, bytes.byteLength - 12));
    const indices = avail > 0
        ? new Uint8Array(bytes.buffer, bytes.byteOffset + 12, avail)
        : new Uint8Array(0);
    return { canvasW, canvasH, cx, cy, cw, ch, indices };
}

function _shpvSampleSubrectIndex(frameData, x, y) {
    if (!frameData || frameData.cw <= 0 || frameData.ch <= 0) return 0;
    const rx = x - frameData.cx;
    const ry = y - frameData.cy;
    if (rx < 0 || ry < 0 || rx >= frameData.cw || ry >= frameData.ch) return 0;
    const pos = ry * frameData.cw + rx;
    return pos < frameData.indices.length ? frameData.indices[pos] : 0;
}

function _shpvPaletteHasRemapRamp(colorsRgb8) {
    if (!Array.isArray(colorsRgb8) || colorsRgb8.length < 32) return false;
    const vals = new Array(16);
    for (let i = 0; i < 16; i++) {
        const c = colorsRgb8[16 + i];
        if (!Array.isArray(c) || c.length < 3) return false;
        vals[i] = Math.max(Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0);
    }
    if (vals[0] < 160 || vals[15] > 96 || (vals[0] - vals[15]) < 120) {
        return false;
    }
    for (let i = 0; i < 15; i++) {
        if (vals[i + 1] > vals[i] + 4) return false;
    }
    const r0 = Number(colorsRgb8[16][0]) || 0;
    const g0 = Number(colorsRgb8[16][1]) || 0;
    const b0 = Number(colorsRgb8[16][2]) || 0;
    const n0 = Math.hypot(r0, g0, b0);
    if (n0 <= 0) return false;
    const u0r = r0 / n0;
    const u0g = g0 / n0;
    const u0b = b0 / n0;

    let satOk = 0;
    for (let i = 0; i < 12; i++) {
        const c = colorsRgb8[16 + i];
        const r = Number(c[0]) || 0;
        const g = Number(c[1]) || 0;
        const b = Number(c[2]) || 0;
        const mx = Math.max(r, g, b);
        const mn = Math.min(r, g, b);
        if (mx > 0 && ((mx - mn) / mx) >= 0.75) {
            satOk += 1;
        }
        if (i > 0) {
            const len = Math.hypot(r, g, b);
            if (len <= 0) return false;
            const dot = ((r / len) * u0r) + ((g / len) * u0g) + ((b / len) * u0b);
            if (dot < 0.96) return false;
        }
    }
    return satOk >= 10;
}

function _shpvPalettePillTagInfo(palSource) {
    if (!palSource || typeof palSource !== 'object') return null;
    if (_dlgIsBuiltinPalette(palSource)) {
        const tag = _dlgBuiltinGameTag(palSource);
        return {
            text: tag || _dlgFormatBuiltinBadgeText(palSource) || t('mv_origin_builtin'),
            isBuiltin: true
        };
    }
    const label = _shpvFormatOriginLabel(palSource);
    if (label) {
        return { text: label, isBuiltin: false };
    }
    if (palSource.gameTag) {
        return { text: String(palSource.gameTag), isBuiltin: false };
    }
    return null;
}

function _shpvApplyRemapToPalette(basePal, remapRgb) {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = basePal && basePal[i];
        out[i] = Array.isArray(c) && c.length >= 3 ? [c[0], c[1], c[2]] : [i, i, i];
    }
    if (!Array.isArray(remapRgb) || remapRgb.length < 3) return out;

    const tr = Number(remapRgb[0]) || 0;
    const tg = Number(remapRgb[1]) || 0;
    const tb = Number(remapRgb[2]) || 0;
    const baseV = new Array(16);
    let maxV = 0;
    for (let i = 0; i < 16; i++) {
        const c = out[16 + i];
        const v = Math.max(c[0], c[1], c[2]);
        baseV[i] = v;
        if (v > maxV) maxV = v;
    }
    const useBaseCurve = maxV >= 64 && baseV[0] > baseV[15];
    for (let i = 0; i < 16; i++) {
        const scale = useBaseCurve
            ? Math.max(0.05, Math.min(1.0, baseV[i] / maxV))
            : _SHPV_DEFAULT_REMAP_CURVE[i];
        out[16 + i] = [
            Math.max(0, Math.min(255, Math.round(tr * scale))),
            Math.max(0, Math.min(255, Math.round(tg * scale))),
            Math.max(0, Math.min(255, Math.round(tb * scale)))
        ];
    }
    return out;
}

function _shpvRoleForPaletteIndex(idx) {
    if (idx === 0) return { cls: 'is-zero', label: t('shp_eye_tag_trans') };
    if (idx === 1) return { cls: 'is-shadow', label: t('shp_eye_tag_shadow') };
    if (idx >= 16 && idx <= 31) return { cls: 'is-remap', label: t('shp_eye_tag_remap') };
    return null;
}

function _shpvHexToRgb(hex, fallback = [0, 0, 0]) {
    const clean = String(hex || '').trim().replace(/^#/, '');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback.slice();
    return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16)
    ];
}

function _shpvRgbToHex(rgb) {
    if (!Array.isArray(rgb) || rgb.length < 3) return '#000000';
    const toH = (v) => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).toUpperCase().padStart(2, '0');
    return `#${toH(rgb[0])}${toH(rgb[1])}${toH(rgb[2])}`;
}

function _shpvFormatCompression(raw) {
    const c = String(raw || '').toLowerCase();
    if (c === 'rlezero') return 'RLE0';
    if (c === 'lcw') return 'LCW';
    if (c === 'xorprev') return 'XOR40 (prev)';
    if (c === 'xorref') return 'XOR40 (ref)';
    if (c === 'dune2lcwrle') return 'LCW+RLE';
    if (c === 'dune2rle') return 'RLE';
    if (c === 'raw') return 'Raw';
    if (c === 'empty') return t('shp_comp_empty');
    return raw || '—';
}

function _shpvFormatShortBadge(info) {
    const f = String(info && info.format || '').toLowerCase();
    if (f === 'ts') return 'SHP TS';
    if (f === 'td') return 'SHP TD';
    if (f === 'dune2') return 'Dune II';
    if (f === 'wsa') return 'WSA';
    return (info && info.formatLabel) ? String(info.formatLabel) : 'SHP';
}

function _shpvDefaultOutputFormatForPane(pane) {
    const hint = _shpvGameHintForPane(pane);
    if (hint === 'td' || hint === 'ra1') return 'td';
    return 'ts';
}

function _shpvHasShadowHalf(info) {
    if (String(info && info.format || '').toLowerCase() === 'wsa') return false;
    const n = Number(info && info.frameCount) || 0;
    return n >= 2 && (n % 2 === 0);
}

function _shpvCompositeGridOverlay(baseRgba, outRgba, w, h, gameGrid, transparentZero, frameIndices, pal0Rgb, shadowMode = 'normal', customW = 96, customH = 48) {
    outRgba.set(baseRgba);
    let cellW = 0;
    let cellH = 0;
    if (gameGrid === 'ts') {
        cellW = 48;
        cellH = 24;
    } else if (gameGrid === 'ra2') {
        cellW = 60;
        cellH = 30;
    } else if (gameGrid === 'custom') {
        cellW = _shpvClampGridDim(customW, 96, 4, 4096);
        cellH = _shpvClampGridDim(customH, 48, 2, 2048);
    } else {
        return;
    }
    const isIso2to1 = cellW === cellH * 2;
    const period = cellW * cellH;
    const edgeThresh = Math.max(cellW, cellH);
    const cx = Math.floor(w / 2);
    const cy = h;
    const hasFlatIdx = frameIndices && typeof frameIndices.length === 'number' && frameIndices.length === w * h;
    const hasSubrect = !hasFlatIdx && frameIndices && typeof frameIndices === 'object' && (frameIndices.mainData || frameIndices.shadowData);
    const mainData = hasSubrect ? frameIndices.mainData : null;
    const shadowData = hasSubrect ? frameIndices.shadowData : null;
    const p0r = Array.isArray(pal0Rgb) ? pal0Rgb[0] : 0;
    const p0g = Array.isArray(pal0Rgb) ? pal0Rgb[1] : 0;
    const p0b = Array.isArray(pal0Rgb) ? pal0Rgb[2] : 0;
    const p0sr = p0r >> 1;
    const p0sg = p0g >> 1;
    const p0sb = p0b >> 1;
    const a = 180 / 255;
    const invA = 1 - a;

    for (let py = 0; py < h; py++) {
        const dy = py - cy;
        const dy2 = 2 * dy;
        const wy = cellW * dy;
        const rowOff = py * w;
        for (let px = 0; px < w; px++) {
            const dx = px - cx;
            if (isIso2to1) {
                const u = dx + dy2;
                const v = dy2 - dx;
                const mu = ((u % cellW) + cellW) % cellW;
                const mv = ((v % cellW) + cellW) % cellW;
                if (mu >= 2 && mv >= 2) continue;
            } else {
                const hx = cellH * dx;
                const u = hx + wy;
                const v = wy - hx;
                const mu = ((u % period) + period) % period;
                const mv = ((v % period) + period) % period;
                if (mu >= edgeThresh && mv >= edgeThresh) continue;
            }

            const k = rowOff + px;
            const off = k * 4;
            if (transparentZero) {
                const srcA = baseRgba[off + 3];
                if (srcA >= 255) continue;
                if (srcA === 0) {
                    outRgba[off] = 255;
                    outRgba[off + 1] = 255;
                    outRgba[off + 2] = 255;
                    outRgba[off + 3] = 180;
                } else {
                    // Composite translucent foreground (e.g. 50% shadow) over the ground grid line.
                    const sa = srcA / 255;
                    const invSa = 1 - sa;
                    const outA = sa + a * invSa;
                    const srcW = sa / outA;
                    const dstW = (a * invSa) / outA;
                    outRgba[off] = Math.min(255, Math.round(baseRgba[off] * srcW + 255 * dstW));
                    outRgba[off + 1] = Math.min(255, Math.round(baseRgba[off + 1] * srcW + 255 * dstW));
                    outRgba[off + 2] = Math.min(255, Math.round(baseRgba[off + 2] * srcW + 255 * dstW));
                    outRgba[off + 3] = Math.min(255, Math.round(outA * 255));
                }
            } else {
                let hasSprite = false;
                let isShadowOnlyPx = false;
                if (hasFlatIdx) {
                    hasSprite = frameIndices[k] !== 0;
                } else if (hasSubrect) {
                    const mIdx = mainData ? _shpvSampleSubrectIndex(mainData, px, py) : 0;
                    const sIdx = shadowData ? _shpvSampleSubrectIndex(shadowData, px, py) : 0;
                    hasSprite = mIdx !== 0;
                    isShadowOnlyPx = !hasSprite && sIdx !== 0;
                } else {
                    const isBg0 = baseRgba[off] === p0r && baseRgba[off + 1] === p0g && baseRgba[off + 2] === p0b;
                    isShadowOnlyPx = !isBg0
                        && shadowMode !== 'normal'
                        && baseRgba[off] === p0sr
                        && baseRgba[off + 1] === p0sg
                        && baseRgba[off + 2] === p0sb;
                    hasSprite = !isBg0 && !isShadowOnlyPx;
                }
                if (hasSprite) continue;
                if (isShadowOnlyPx) {
                    outRgba[off] = Math.min(255, Math.round((p0r * invA + 255 * a) * 0.5));
                    outRgba[off + 1] = Math.min(255, Math.round((p0g * invA + 255 * a) * 0.5));
                    outRgba[off + 2] = Math.min(255, Math.round((p0b * invA + 255 * a) * 0.5));
                    outRgba[off + 3] = 255;
                } else {
                    outRgba[off] = Math.min(255, Math.round(baseRgba[off] * invA + 255 * a));
                    outRgba[off + 1] = Math.min(255, Math.round(baseRgba[off + 1] * invA + 255 * a));
                    outRgba[off + 2] = Math.min(255, Math.round(baseRgba[off + 2] * invA + 255 * a));
                    outRgba[off + 3] = 255;
                }
            }
        }
    }
}

function _shpvResolveScopeIndices(dlgRes, frameCount, currentFrame, selectedSet) {
    const total = Math.max(0, Number(frameCount) || 0);
    if (total === 0) return [];
    if (dlgRes && Array.isArray(dlgRes.frameIndices) && dlgRes.frameIndices.length > 0) {
        return Array.from(new Set(
            dlgRes.frameIndices
                .map((x) => Number(x))
                .filter((x) => Number.isInteger(x) && x >= 0 && x < total)
        )).sort((a, b) => a - b);
    }
    const scope = String((dlgRes && dlgRes.scope) || 'all');
    if (scope === 'current') {
        return [Math.max(0, Math.min(total - 1, currentFrame))];
    }
    if (scope === 'selected') {
        const arr = Array.from(selectedSet || [])
            .filter((x) => Number.isInteger(x) && x >= 0 && x < total)
            .sort((a, b) => a - b);
        return arr.length > 0 ? arr : [Math.max(0, Math.min(total - 1, currentFrame))];
    }
    if (scope === 'range') {
        const rawFrom = Number(dlgRes.rangeFrom ?? dlgRes.from ?? 1);
        const rawTo = Number(dlgRes.rangeTo ?? dlgRes.to ?? total);
        const a = Math.max(0, Math.min(total - 1, Math.floor(Math.min(rawFrom, rawTo)) - 1));
        const b = Math.max(0, Math.min(total - 1, Math.floor(Math.max(rawFrom, rawTo)) - 1));
        const out = [];
        for (let i = a; i <= b; i++) out.push(i);
        return out.length > 0 ? out : [Math.max(0, Math.min(total - 1, currentFrame))];
    }
    const all = [];
    for (let i = 0; i < total; i++) all.push(i);
    return all;
}

function _shpvGetRemapRgb(remapId) {
    const sw = SHP_REMAP_SWATCHES.find((s) => s.id === remapId);
    return sw && Array.isArray(sw.rgb) ? sw.rgb : null;
}

function _shpvGetBgRgba(bgMode) {
    if (bgMode === 'black') return [0, 0, 0, 255];
    if (bgMode === 'dark') return [11, 14, 23, 255];
    if (bgMode === 'blue') return [0, 0, 255, 255];
    if (bgMode === 'magenta') return [255, 0, 255, 255];
    return [0, 0, 0, 0];
}

/* ==========================================================================
   PALETTE DISCOVERY, SMART HINT RESOLUTION, CACHE & FLOATING POPOVER
   ========================================================================== */

function _shpvBuildGrayscalePalette() {
    const arr = new Array(256);
    for (let i = 0; i < 256; i++) {
        arr[i] = [i, i, i];
    }
    return arr;
}

function _shpvNormalizeColors256(rawColors) {
    if (!Array.isArray(rawColors) || rawColors.length === 0) {
        return _shpvBuildGrayscalePalette();
    }
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = rawColors[i];
        if (Array.isArray(c) && c.length >= 3) {
            out[i] = [
                Math.max(0, Math.min(255, Number(c[0]) || 0)),
                Math.max(0, Math.min(255, Number(c[1]) || 0)),
                Math.max(0, Math.min(255, Number(c[2]) || 0))
            ];
        } else {
            out[i] = [i, i, i];
        }
    }
    return out;
}

function _shpvBuildStripSpansHtml(colors) {
    if (!Array.isArray(colors) || colors.length === 0) return '';
    return colors.slice(0, 32).map((rgb) => {
        const r = Number(rgb[0]) || 0;
        const g = Number(rgb[1]) || 0;
        const b = Number(rgb[2]) || 0;
        return `<span style="background:rgb(${r},${g},${b});"></span>`;
    }).join('');
}

function _shpvSampleStripColors(colorsRgb8, count = 16) {
    if (!Array.isArray(colorsRgb8) || colorsRgb8.length === 0) return [];
    const total = colorsRgb8.length;
    const step = Math.max(1, Math.floor(total / Math.max(1, count)));
    const out = [];
    for (let i = 0; i < total && out.length < count; i += step) {
        const c = colorsRgb8[i];
        out.push(Array.isArray(c) && c.length >= 3 ? [Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0] : [0, 0, 0]);
    }
    return out;
}

function _shpvFormatOriginLabel(p) {
    if (!p) return '';
    if (p.originKind === 'currentMix') {
        return (p.originLabel && p.originLabel !== 'this MIX') ? p.originLabel : t('mv_origin_current_mix');
    }
    if (p.originKind === 'parentMix') {
        return (p.originLabel && p.originLabel !== 'parent MIX') ? p.originLabel : t('mv_origin_parent_mix');
    }
    if (p.originKind === 'currentDir') return t('mv_origin_current_dir');
    if (p.originKind === 'siblingMix') return p.originLabel || t('mv_origin_sibling_mix');
    if (p.originKind === 'partner') return p.originLabel || t('mv_origin_partner');
    if (p.originKind === 'external') return t('mv_origin_external');
    if (p.originKind === 'favorite') return t('mv_origin_favorite');
    if (p.originKind === 'profile') return p.originLabel || t('mv_origin_profile');
    if (p.originKind === 'builtin') return _dlgFormatBuiltinBadgeText(p) || p.originLabel || t('mv_origin_builtin');
    return p.originLabel || p.originKind || '';
}

function _shpvIsAutoSelect() {
    _shpvAutoSelect = !(state && state.prefs && state.prefs.shpAutoPalette === false);
    return _shpvAutoSelect;
}

function _shpvSetAutoSelect(enabled) {
    _shpvAutoSelect = !!enabled;
    if (state && state.prefs) {
        state.prefs.shpAutoPalette = _shpvAutoSelect;
    }
    savePersistedState();
}

function _shpvContainerKey(pane) {
    if (!pane || !pane.location) return '';
    if (isMixLocation(pane.location)) {
        return `mix:${normalizePathKey(pane.location.rootPath)}`;
    }
    if (pane.location.path) {
        return `dir:${normalizePathKey(pane.location.path)}`;
    }
    return '';
}

function _shpvLocationSig(loc) {
    if (!loc || typeof loc !== 'object') return '';
    if (isMixLocation(loc)) {
        const chain = Array.isArray(loc.nestedChain)
            ? loc.nestedChain.map((s) => `${Number(s.id) >>> 0}`).join('/')
            : '';
        return `mix:${normalizePathKey(loc.rootPath)}::${chain}`;
    }
    if (isBagLocation(loc)) {
        return `bag:${_shpvLocationSig(loc.parent)}::${String(loc.bagName || '').toLowerCase()}`;
    }
    return `dir:${normalizePathKey(loc.path)}`;
}

function _shpvGetPartnerLocationForPane(pane) {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer' || !tab.splitEnabled || !tab.leftPane || !tab.rightPane) {
        return null;
    }
    let partner = null;
    if (pane && (pane === tab.leftPane || pane.id === tab.leftPane.id)) {
        partner = tab.rightPane;
    } else if (pane && (pane === tab.rightPane || pane.id === tab.rightPane.id)) {
        partner = tab.leftPane;
    } else {
        partner = getPartnerPane(tab);
    }
    if (!partner || !partner.location) return null;
    if (pane && pane.location && locationsEqual(partner.location, pane.location)) return null;
    return cloneLocation(partner.location);
}

function _shpvExtractTheatreFromPalName(name) {
    const clean = String(name || '').trim().toLowerCase().replace(/\.pal$/, '');
    if (!clean) return null;
    const m = clean.match(/^(?:unit|iso)(tem|sno|urb|ubn|lun|des)$/);
    if (m) return m[1];
    if (clean === 'temperat') return 'tem';
    if (clean === 'snow') return 'sno';
    if (clean === 'urban') return 'urb';
    if (clean === 'urbann') return 'ubn';
    if (clean === 'lunar') return 'lun';
    if (clean === 'desert') return 'des';
    return null;
}

function _shpvRememberUserPalette(pane, palSource) {
    if (!palSource || !palSource.target) return;
    rememberViewerPalette('shp', palSource);
    const th = _shpvExtractTheatreFromPalName(palSource.name);
    if (th && th !== _shpvLastTheatre) {
        _shpvLastTheatre = th;
        if (state && state.prefs) {
            state.prefs.shpLastTheatre = th;
            savePersistedState();
        }
    }
}

function _shpvPrependUniquePalette(palSource) {
    if (!palSource || !palSource.target) return;
    const key = _shpvTargetKey(palSource.target);
    if (!key) return;
    _shpvDiscoveredPalettes = _shpvDiscoveredPalettes.filter(
        (item) => item && _shpvTargetKey(item.target) !== key
    );
    _shpvDiscoveredPalettes.unshift(palSource);
}

function _shpvToggleFavoriteTarget({ target, alias, gameTag = null, profileId = null }) {
    if (!target) return false;
    if (!Array.isArray(state.favoritePalettes)) state.favoritePalettes = [];
    const key = _shpvTargetKey(target);
    const idx = state.favoritePalettes.findIndex((f) => _shpvTargetKey(f.target) === key);
    if (idx >= 0) {
        state.favoritePalettes.splice(idx, 1);
        savePersistedState(true);
        return false;
    }
    state.favoritePalettes.push({
        id: `favpal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        alias: String(alias || t('mv_palette_default_alias')),
        target,
        profileId: profileId || null,
        gameTag: gameTag || null
    });
    savePersistedState(true);
    return true;
}

async function _shpvDiscoverPalettesForPane(pane, forceRefresh = false) {
    if (!pane || !pane.location) return [];
    const profile = resolveProfileForLocation(pane.location);
    const profileDir = profile && profile.path ? profile.path : null;
    const partnerLocation = _shpvGetPartnerLocationForPane(pane);
    const discKey = `${_shpvLocationSig(pane.location)}|${_shpvLocationSig(partnerLocation)}|${profileDir ? normalizePathKey(profileDir) : ''}`;
    const prevExternals = _shpvDiscoveredPalettes.filter((p) => p && p.originKind === 'external' && p.target);
    try {
        const list = await api.discoverContextPalettes({
            location: pane.location,
            profileDir,
            partnerLocation,
            forceRefresh: !!forceRefresh
        });
        const fresh = Array.isArray(list) ? list : [];
        const seen = new Set(fresh.map((p) => _shpvTargetKey(p && p.target)));
        const keptExt = [];
        for (let i = 0; i < prevExternals.length; i++) {
            const ext = prevExternals[i];
            const k = _shpvTargetKey(ext.target);
            if (k && !seen.has(k)) {
                seen.add(k);
                keptExt.push(ext);
            }
        }
        _shpvDiscoveredPalettes = keptExt.concat(fresh);
        _shpvLastDiscoveredKey = discKey;
        return _shpvDiscoveredPalettes;
    } catch (err) {
        console.warn('[shp_viewer] discoverContextPalettes failed:', err);
        _shpvDiscoveredPalettes = prevExternals;
        return _shpvDiscoveredPalettes;
    }
}

async function _shpvTryLoadPaletteColors(palSource) {
    if (palSource && palSource.originKind === 'embedded' && Array.isArray(palSource.colorsRgb8) && palSource.colorsRgb8.length > 0) {
        const colors = _shpvNormalizeColors256(palSource.colorsRgb8);
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _shpvSampleStripColors(colors, 32);
        }
        return colors;
    }
    if (!palSource || !palSource.target) {
        return null;
    }
    const key = _shpvTargetKey(palSource.target);
    if (!key) return null;
    if (_shpvPaletteColorsCache.has(key)) {
        const cached = _shpvPaletteColorsCache.get(key);
        _shpvPaletteColorsCache.delete(key);
        _shpvPaletteColorsCache.set(key, cached);
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _shpvSampleStripColors(cached, 32);
        }
        return cached;
    }
    try {
        const palInfo = await api.readPalette({ target: palSource.target });
        if (!palInfo || !Array.isArray(palInfo.colorsRgb8) || palInfo.colorsRgb8.length === 0) {
            return null;
        }
        const colors = _shpvNormalizeColors256(palInfo.colorsRgb8);
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _shpvSampleStripColors(colors, 32);
        }
        if (_shpvPaletteColorsCache.size >= _SHPV_MAX_PAL_CACHE) {
            const oldestKey = _shpvPaletteColorsCache.keys().next().value;
            if (oldestKey !== undefined) _shpvPaletteColorsCache.delete(oldestKey);
        }
        _shpvPaletteColorsCache.set(key, colors);
        return colors;
    } catch (err) {
        console.warn('[shp_viewer] readPalette failed:', err);
        return null;
    }
}

async function _shpvLoadPaletteColors(palSource) {
    const colors = await _shpvTryLoadPaletteColors(palSource);
    return colors || _shpvBuildGrayscalePalette();
}

function _shpvOriginRank(originKind) {
    if (originKind === 'embedded') return -1;
    if (originKind === 'currentMix' || originKind === 'currentDir') return 0;
    if (originKind === 'parentMix') return 1;
    if (originKind === 'siblingMix') return 2;
    if (originKind === 'partner') return 3;
    if (originKind === 'favorite') return 4;
    if (originKind === 'external') return 5;
    if (originKind === 'profile') return 6;
    if (originKind === 'builtin') return 99;
    return 7;
}

function _shpvPickBestMatchingPalette(palettes, wantedLowerName, preferredGameTag = null) {
    if (!Array.isArray(palettes) || palettes.length === 0 || !wantedLowerName) return null;
    const matches = palettes.filter((p) => String(p && p.name || '').toLowerCase() === wantedLowerName);
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
        const diff = _shpvOriginRank(a.originKind) - _shpvOriginRank(b.originKind);
        if (diff !== 0) return diff;
        if (a.originKind === 'builtin' && b.originKind === 'builtin') {
            return _dlgBuiltinGameMatchRank(a, preferredGameTag) - _dlgBuiltinGameMatchRank(b, preferredGameTag);
        }
        return 0;
    });
    return matches[0];
}

function _shpvBuildSmartHintCandidates(suggestedHint, entryName = '') {
    const th = _shpvLastTheatre || 'tem';
    const classicPal = _SHPV_THEATRE_TO_CLASSIC[th] || 'temperat.pal';
    const rawHint = String(suggestedHint || '').trim().toLowerCase();
    const hint = rawHint ? (rawHint.endsWith('.pal') ? rawHint : `${rawHint}.pal`) : '';
    const leaf = String(entryName || '').trim().toLowerCase();
    const out = [];
    const push = (nm) => {
        if (nm && !out.includes(nm)) out.push(nm);
    };

    const extSpec = _SHPV_EXT_THEATRE_MAP[_shpvExtNoDot(leaf)] || null;
    const isClassicHint = hint === 'temperat.pal' || hint === 'snow.pal' || hint === 'urban.pal'
        || hint === 'urbann.pal' || hint === 'lunar.pal' || hint === 'desert.pal' || hint === 'interior.pal';

    if (hint === 'cameo.pal' || hint === 'anim.pal' || hint === 'mousepal.pal') {
        push(hint);
    } else if (extSpec) {
        if (isClassicHint || !extSpec.iso) {
            extSpec.classic.forEach(push);
            if (extSpec.iso) push(`iso${extSpec.iso}.pal`);
            ['temperat.pal', 'snow.pal', 'urban.pal', 'urbann.pal', 'lunar.pal', 'desert.pal', 'interior.pal'].forEach(push);
        } else {
            push(`iso${extSpec.iso}.pal`);
            extSpec.classic.forEach(push);
            push(`unit${extSpec.iso}.pal`);
            ['isotem.pal', 'isosno.pal', 'isourb.pal', 'isoubn.pal', 'isolun.pal', 'isodes.pal'].forEach(push);
            push(hint);
        }
    } else if (hint.startsWith('iso') || (!hint && leaf.includes('iso'))) {
        push(`iso${th}.pal`);
        push(hint);
        ['isotem.pal', 'isosno.pal', 'isourb.pal', 'isoubn.pal', 'isolun.pal', 'isodes.pal'].forEach(push);
    } else if (hint.startsWith('unit')) {
        push(`unit${th}.pal`);
        push(hint);
        ['unittem.pal', 'unitsno.pal', 'uniturb.pal', 'unitubn.pal', 'unitlun.pal', 'unitdes.pal'].forEach(push);
    } else if (isClassicHint) {
        push(hint === 'interior.pal' ? 'interior.pal' : classicPal);
        push(hint);
        ['temperat.pal', 'snow.pal', 'urban.pal', 'urbann.pal', 'lunar.pal', 'desert.pal', 'interior.pal'].forEach(push);
    } else if (hint) {
        push(hint);
    }
    return out;
}

function _shpvPickSmartHintFromPool(pool, candidates, preferredGameTag = null) {
    if (!Array.isArray(pool) || pool.length === 0) return null;
    for (let i = 0; i < candidates.length; i++) {
        const hit = _shpvPickBestMatchingPalette(pool, candidates[i], preferredGameTag);
        if (hit) return hit;
    }
    return null;
}

function _shpvPickSmartHintPalette(palettes, suggestedHint, entryName = '', preferredGameTag = null) {
    const list = Array.isArray(palettes) ? palettes : [];
    const candidates = _shpvBuildSmartHintCandidates(suggestedHint, entryName);
    const nonBuiltin = list.filter((p) => p && p.originKind !== 'builtin');
    const ctxHit = _shpvPickSmartHintFromPool(nonBuiltin, candidates, preferredGameTag);
    if (ctxHit) return ctxHit;
    const builtin = list.filter((p) => p && p.originKind === 'builtin');
    return _shpvPickSmartHintFromPool(builtin, candidates, preferredGameTag);
}

function _shpvSelectAutoPalette(palettes, suggestedHint, pane = null, entryName = '') {
    const list = Array.isArray(palettes) ? palettes : [];
    const nonBuiltin = list.filter((p) => p && p.originKind !== 'builtin');
    const builtin = list.filter((p) => p && p.originKind === 'builtin');
    const preferredTag = _dlgNormalizeGameTag(_shpvGameHintForPane(pane));
    const candidates = _shpvBuildSmartHintCandidates(suggestedHint, entryName);
    const pickByCascade = (pool) => {
        if (pool.length === 0) return null;
        const th = _shpvLastTheatre || 'tem';
        const theatrePreferred = _shpvPickBestMatchingPalette(pool, `unit${th}.pal`, preferredTag);
        if (theatrePreferred) return theatrePreferred;
        for (let i = 0; i < _SHPV_COMMON_PAL_NAMES.length; i++) {
            const found = _shpvPickBestMatchingPalette(pool, _SHPV_COMMON_PAL_NAMES[i], preferredTag);
            if (found) return found;
        }
        return pool[0] || null;
    };

    const ctxHint = _shpvPickSmartHintFromPool(nonBuiltin, candidates, preferredTag);
    if (ctxHint) return ctxHint;
    const ctxFallback = pickByCascade(nonBuiltin);
    if (ctxFallback) return ctxFallback;
    const builtinHint = _shpvPickSmartHintFromPool(builtin, candidates, preferredTag);
    if (builtinHint) return builtinHint;
    return pickByCascade(builtin);
}

function _shpvSelectInitialPalette(palettes, suggestedHint, pane = null, entryName = '', opts = {}) {
    const list = Array.isArray(palettes) ? palettes : [];
    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
        return tab.pinnedPalette;
    }
    if (opts && opts.consumeExplicit) {
        const explicitPal = consumeExplicitActivePalette('shp', list);
        if (explicitPal) return explicitPal;
    }
    const remembered = getRememberedViewerPalette('shp', list);
    if (remembered) return remembered;
    return _shpvSelectAutoPalette(list, suggestedHint, pane, entryName);
}

async function _shpvResolveInitialPaletteAndColors(palettes, suggestedHint, pane = null, entryName = '', opts = {}) {
    const list = Array.isArray(palettes) ? palettes : [];
    const consumeExplicit = Boolean(opts && opts.consumeExplicit);
    const tryCandidate = async (candidate, clearRememberedOnFail) => {
        if (!candidate || !candidate.target) return null;
        const colors = await _shpvTryLoadPaletteColors(candidate);
        if (colors) {
            const key = _shpvTargetKey(candidate.target);
            if (key && !_shpvDiscoveredPalettes.some((p) => p && _shpvTargetKey(p.target) === key)) {
                _shpvPrependUniquePalette(candidate);
            }
            return { palette: candidate, colors };
        }
        if (clearRememberedOnFail) {
            clearRememberedViewerPalette('shp');
        }
        return null;
    };

    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
        const pinnedHit = await tryCandidate(tab.pinnedPalette, false);
        if (pinnedHit) return pinnedHit;
    }
    if (consumeExplicit) {
        const explicitPal = consumeExplicitActivePalette('shp', list);
        if (explicitPal) {
            const explicitHit = await tryCandidate(explicitPal, true);
            if (explicitHit) {
                const th = _shpvExtractTheatreFromPalName(explicitHit.palette.name);
                if (th && th !== _shpvLastTheatre) {
                    _shpvLastTheatre = th;
                    if (state && state.prefs) {
                        state.prefs.shpLastTheatre = th;
                        savePersistedState();
                    }
                }
                return explicitHit;
            }
        }
    }
    const remembered = getRememberedViewerPalette('shp', list);
    if (remembered) {
        const rememberedHit = await tryCandidate(remembered, true);
        if (rememberedHit) return rememberedHit;
    }
    const autoPal = _shpvSelectAutoPalette(list, suggestedHint, pane, entryName);
    const autoColors = await _shpvLoadPaletteColors(autoPal);
    return { palette: autoPal, colors: autoColors };
}

function _shpvFindPaletteById(palettes, palId) {
    if (!palId) return null;
    const needle = String(palId);
    for (let i = 0; i < palettes.length; i++) {
        const p = palettes[i];
        if (!p) continue;
        if (String(p.id || '') === needle || _shpvTargetKey(p.target) === needle) {
            return p;
        }
    }
    if (state.activePalette) {
        if (String(state.activePalette.id || '') === needle || _shpvTargetKey(state.activePalette.target) === needle) {
            return state.activePalette;
        }
    }
    return null;
}

function _shpvMatchesPaletteFilter(pal, queryText) {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return true;
    const name = String(pal.name || '').toLowerCase();
    const origin = String(_shpvFormatOriginLabel(pal) || pal.originLabel || '').toLowerCase();
    const tip = String(pal.fullPathTooltip || '').toLowerCase();
    const gameTag = String(pal.gameTag || _dlgBuiltinGameTag(pal) || '').toLowerCase();
    const groupLabel = _dlgIsBuiltinPalette(pal) ? String(_dlgBuiltinGroupLabel(pal) || '').toLowerCase() : '';
    const origBadge = _dlgIsBuiltinPalette(pal) ? String(_dlgFormatBuiltinBadgeText(pal) || '').toLowerCase() : '';
    if (q.includes('*') || q.includes('?')) {
        const escaped = q
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        try {
            if (new RegExp(`^${escaped}$`, 'i').test(name)) return true;
        } catch (_) {}
    }
    return name.includes(q)
        || origin.includes(q)
        || tip.includes(q)
        || (!!gameTag && gameTag.includes(q))
        || (!!groupLabel && groupLabel.includes(q))
        || (!!origBadge && origBadge.includes(q));
}

function _shpvEnsurePopoverEl() {
    if (_shpvPopoverEl && document.contains(_shpvPopoverEl)) {
        return _shpvPopoverEl;
    }
    _shpvPopoverEl = document.createElement('div');
    _shpvPopoverEl.id = 'ameShpPalettePopover';
    _shpvPopoverEl.className = 'palette-popover';
    _shpvPopoverEl.setAttribute('role', 'dialog');
    _shpvPopoverEl.setAttribute('aria-label', t('mv_popover_aria'));
    document.body.appendChild(_shpvPopoverEl);

    if (!_shpvPopoverGlobalBound) {
        _shpvPopoverGlobalBound = true;
        document.addEventListener('mousedown', (e) => {
            if (!_shpvPopoverEl || !_shpvPopoverEl.classList.contains('active')) return;
            if (_shpvPopoverEl.contains(e.target)) return;
            if (e.target && e.target.closest && e.target.closest('[data-shp-pal-btn]')) return;
            _shpvClosePalettePopover(true);
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && _shpvPopoverEl && _shpvPopoverEl.classList.contains('active')) {
                e.preventDefault();
                e.stopPropagation();
                _shpvClosePalettePopover(true);
            }
        });
        window.addEventListener('ame:popups-hidden', () => {
            _shpvClosePalettePopover(true);
        });
    }
    return _shpvPopoverEl;
}

function _shpvClosePalettePopover(revertHover = true) {
    const owner = _shpvPopoverOwnerCtx;
    _shpvPopoverOwnerCtx = null;
    _shpvPopoverAnchorEl = null;
    if (_shpvPopoverEl) {
        _shpvPopoverEl.classList.remove('active');
    }
    document.querySelectorAll('[data-shp-pal-btn].active').forEach((el) => el.classList.remove('active'));
    if (revertHover && owner && typeof owner.revertHoverPalette === 'function') {
        owner.revertHoverPalette();
    }
}

async function _shpvOpenPalettePopover(anchorEl, ctx) {
    const pop = _shpvEnsurePopoverEl();
    const isSameAnchor = _shpvPopoverAnchorEl === anchorEl;
    if (pop.classList.contains('active')) {
        _shpvClosePalettePopover(true);
        if (isSameAnchor) return;
    }

    hideAllPopups();
    _shpvPopoverOwnerCtx = ctx || null;
    _shpvPopoverAnchorEl = anchorEl || null;
    if (anchorEl) anchorEl.classList.add('active');

    let scopeTab = 'all';
    let filterText = '';
    let hoverTimer = null;
    let lastOrderedRows = [];
    const isAutoActive = () => !getRememberedViewerPalette('shp');
    const autoInitOn = isAutoActive();

    pop.innerHTML = `
        <div class="palette-popover-header">
            <input type="text" class="palette-popover-filter" placeholder="${escapeHtml(t('mv_popover_filter_placeholder'))}" autocomplete="off" spellcheck="false">
            <button type="button" class="palette-popover-auto-btn${autoInitOn ? ' active' : ''}" data-pop-act="auto" data-tooltip="${escapeHtml(t('shp_popover_auto_tip'))}">${escapeHtml(t('shp_ed_btn_auto'))}</button>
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
    const isPipHost = Boolean(document.body && document.body.classList.contains('ame-pip-host'));
    const isPipOwner = Boolean(isPipHost || pipWinEl || (ctx && ctx.isPip));
    const drawerEl = document.getElementById('inspectorDrawer');
    const anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : (drawerEl ? drawerEl.getBoundingClientRect() : null);

    let left = pad;
    let top = 80;
    if (isPipHost && anchorRect) {
        left = Math.min(window.innerWidth - popRect.width - pad, Math.max(pad, anchorRect.left));
        top = Math.min(window.innerHeight - popRect.height - pad, Math.max(pad, anchorRect.bottom + 6));
    } else if (pipWinEl) {
        const pRect = pipWinEl.getBoundingClientRect();
        left = pRect.left - popRect.width - 10;
        if (left < pad) left = pRect.right + 10;
        if (left + popRect.width > window.innerWidth - pad) {
            left = Math.max(pad, window.innerWidth - popRect.width - pad);
        }
        top = anchorRect ? Math.min(window.innerHeight - popRect.height - pad, Math.max(46, anchorRect.top - 10)) : Math.max(46, pRect.top);
    } else if (drawerEl && !drawerEl.classList.contains('collapsed')) {
        const dRect = drawerEl.getBoundingClientRect();
        left = dRect.left - popRect.width - 10;
        if (left < pad) left = Math.max(pad, window.innerWidth - popRect.width - pad);
        top = anchorRect ? Math.min(window.innerHeight - popRect.height - pad, Math.max(46, anchorRect.top - 10)) : 80;
    } else if (anchorRect) {
        left = Math.min(window.innerWidth - popRect.width - pad, Math.max(pad, anchorRect.left));
        top = Math.min(window.innerHeight - popRect.height - pad, anchorRect.bottom + 6);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    const filterInput = pop.querySelector('.palette-popover-filter');
    const listEl = pop.querySelector('.palette-popover-list');
    const countEl = pop.querySelector('[data-pop-count]');
    const autoBtn = pop.querySelector('[data-pop-act="auto"]');

    const getFiltered = () => {
        const favKeys = new Set((state.favoritePalettes || []).map((f) => _shpvTargetKey(f.target)));
        const emb = (ctx && typeof ctx.getEmbeddedPalette === 'function') ? ctx.getEmbeddedPalette() : null;
        const pool = emb ? [emb, ..._shpvDiscoveredPalettes] : _shpvDiscoveredPalettes;
        return pool.filter((p) => {
            if (scopeTab === 'favorites') {
                if (!favKeys.has(_shpvTargetKey(p.target))) return false;
            } else if (scopeTab === 'context') {
                if (p.originKind !== 'embedded' && !_SHPV_CONTEXT_ORIGIN_KINDS.has(p.originKind)) return false;
            } else if (scopeTab === 'profile') {
                if (p.originKind !== 'profile') return false;
            } else if (scopeTab === 'builtin') {
                if (!_dlgIsBuiltinPalette(p)) return false;
            }
            return _shpvMatchesPaletteFilter(p, filterText);
        });
    };

    const commitPalette = (palSource, togglePin = false, closePopover = true) => {
        if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
        if (!isPipOwner) {
            const tab = getActiveTab();
            _shpvRememberUserPalette(ctx ? ctx.pane : null, palSource);
            if (tab && tab.kind === 'explorer') {
                if (togglePin) {
                    const samePinned = tab.pinnedPalette && _shpvTargetKey(tab.pinnedPalette.target) === _shpvTargetKey(palSource.target);
                    tab.pinnedPalette = samePinned ? null : palSource;
                } else if (tab.pinnedPalette) {
                    tab.pinnedPalette = palSource;
                }
            }
        }
        if (autoBtn) {
            autoBtn.classList.toggle('active', isAutoActive());
        }
        if (closePopover) {
            _shpvClosePalettePopover(false);
        }
        if (ctx && typeof ctx.applyPalette === 'function') {
            ctx.applyPalette(palSource);
        }
    };

    const renderList = () => {
        const rows = getFiltered();
        const curPal = ctx ? ctx.getActivePalette() : null;
        const curKey = curPal ? _shpvTargetKey(curPal.target) : '';
        const tab = getActiveTab();
        const pinnedKey = (tab && tab.pinnedPalette) ? _shpvTargetKey(tab.pinnedPalette.target) : '';
        const favKeys = new Set((state.favoritePalettes || []).map((f) => _shpvTargetKey(f.target)));

        if (countEl) {
            countEl.textContent = rows.length === 1
                ? t('mv_popover_count_one')
                : t('mv_popover_count_many', { count: rows.length });
        }
        if (rows.length === 0) {
            lastOrderedRows = [];
            listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_empty'))}</div>`;
            return;
        }
        const grouped = _dlgRenderGroupedPaletteRows(rows, scopeTab, (p, idx) => {
            const pKey = _shpvTargetKey(p.target);
            const isAct = pKey === curKey;
            const isFav = favKeys.has(pKey);
            const isPin = pKey === pinnedKey;
            const isBuiltinRow = p.originKind === 'builtin' || (scopeTab === 'builtin' && _dlgIsBuiltinPalette(p));
            const stripHtml = _shpvBuildStripSpansHtml(p.previewStrip);
            const badgeHtml = _dlgRenderPaletteOriginBadgeHtml(p, _shpvFormatOriginLabel(p));
            return `
                <div class="palette-list-row${isAct ? ' active' : ''}${isBuiltinRow ? ' is-builtin' : ''}" data-pal-idx="${idx}" data-tooltip="${escapeHtml(p.fullPathTooltip || p.name)}">
                    <div class="palette-strip-bar">${stripHtml}</div>
                    <div class="palette-row-info">
                        <div class="palette-row-name">${escapeHtml(p.name)}</div>
                        ${badgeHtml}
                    </div>
                    <div class="palette-row-actions">
                        <button type="button" class="history-star-btn${isFav ? ' favorite' : ''}" data-row-act="fav" data-tooltip="${escapeHtml(isFav ? t('mv_popover_unfav_tip') : t('mv_popover_fav_tip'))}">${isFav ? '★' : '☆'}</button>
                        <button type="button" class="palette-pin-btn${isPin ? ' pinned' : ''}" data-row-act="pin" data-tooltip="${escapeHtml(isPin ? t('mv_popover_unpin_tip') : t('mv_popover_pin_tip'))}">${ICONS.pin}</button>
                    </div>
                </div>
            `;
        });
        lastOrderedRows = grouped.orderedRows;
        listEl.innerHTML = grouped.html;

        listEl.querySelectorAll('.palette-list-row').forEach((rowEl) => {
            const idx = Number(rowEl.getAttribute('data-pal-idx'));
            const pal = lastOrderedRows[idx];
            if (!pal) return;
            rowEl.addEventListener('mouseenter', () => {
                if (hoverTimer) clearTimeout(hoverTimer);
                hoverTimer = setTimeout(() => {
                    hoverTimer = null;
                    if (pop.classList.contains('active') && ctx && typeof ctx.previewHoverPalette === 'function') {
                        ctx.previewHoverPalette(pal);
                    }
                }, 45);
            });
            rowEl.addEventListener('click', (e) => {
                if (e.target && e.target.closest && e.target.closest('[data-row-act]')) return;
                commitPalette(pal, false);
            });
            const favBtn = rowEl.querySelector('[data-row-act="fav"]');
            if (favBtn) {
                favBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const isBuiltinTarget = _dlgIsBuiltinPaletteTarget(pal.target);
                    const profile = isBuiltinTarget ? null : resolveProfileForLocation(ctx.pane.location);
                    _shpvToggleFavoriteTarget({
                        target: pal.target,
                        alias: pal.name,
                        gameTag: pal.gameTag || (isBuiltinTarget ? _dlgBuiltinGameTag(pal) : null) || null,
                        profileId: profile ? profile.id : null
                    });
                    renderList();
                });
            }
            const pinBtn = rowEl.querySelector('[data-row-act="pin"]');
            if (pinBtn) {
                pinBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    commitPalette(pal, true);
                });
            }
        });
        refreshTooltips(listEl);
    };

    listEl.addEventListener('mouseleave', () => {
        if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
        if (ctx && typeof ctx.revertHoverPalette === 'function') {
            ctx.revertHoverPalette();
        }
    });
    pop.querySelectorAll('[data-pop-scope]').forEach((btn) => {
        btn.addEventListener('click', () => {
            scopeTab = btn.getAttribute('data-pop-scope') || 'all';
            pop.querySelectorAll('[data-pop-scope]').forEach((b) => b.classList.toggle('active', b === btn));
            renderList();
        });
    });
    if (autoBtn) {
        autoBtn.addEventListener('click', async () => {
            if (!isPipOwner) {
                clearRememberedViewerPalette('shp');
                _shpvSetAutoSelect(true);
            }
            autoBtn.classList.toggle('active', isAutoActive());
            const tab = !isPipOwner ? getActiveTab() : null;
            if (!(tab && tab.kind === 'explorer' && tab.pinnedPalette) && ctx && typeof ctx.applyAutoHintPalette === 'function') {
                await ctx.applyAutoHintPalette();
                if (pop.classList.contains('active')) {
                    renderList();
                }
            }
        });
    }
    const browseBtn = pop.querySelector('[data-pop-act="browse"]');
    if (browseBtn) {
        browseBtn.addEventListener('click', async () => {
            try {
                const picked = await api.pickPaletteFile();
                if (!picked || !picked.target) return;
                _shpvPrependUniquePalette(picked);
                commitPalette(picked, false, false);
                showNotification(t('mv_active_palette_set', { name: picked.name }), 'success', 2600);
                if (pop.classList.contains('active')) {
                    if (scopeTab === 'favorites' || scopeTab === 'profile' || scopeTab === 'builtin') {
                        scopeTab = 'all';
                        pop.querySelectorAll('[data-pop-scope]').forEach((b) => {
                            b.classList.toggle('active', b.getAttribute('data-pop-scope') === 'all');
                        });
                    }
                    if (filterText && !_shpvMatchesPaletteFilter(picked, filterText)) {
                        filterText = '';
                        if (filterInput) filterInput.value = '';
                    }
                    renderList();
                    listEl.scrollTop = 0;
                }
            } catch (err) {
                showNotification(err && err.message ? err.message : t('mv_palette_load_error'), 'error', 4000);
            }
        });
    }
    const closeBtn = pop.querySelector('[data-pop-act="close"]');
    if (closeBtn) closeBtn.addEventListener('click', () => _shpvClosePalettePopover(true));
    const refreshBtn = pop.querySelector('[data-pop-act="refresh"]');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
            listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_updating'))}</div>`;
            await _shpvDiscoverPalettesForPane(ctx.pane, true);
            renderList();
        });
    }
    if (filterInput) {
        filterInput.addEventListener('input', () => {
            filterText = filterInput.value;
            renderList();
        });
        filterInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (lastOrderedRows.length > 0) commitPalette(lastOrderedRows[0], false, true);
            }
        });
        filterInput.focus();
    }

    const profNow = resolveProfileForLocation(ctx.pane.location);
    const profDirNow = profNow && profNow.path ? profNow.path : null;
    const expectedDiscKey = `${_shpvLocationSig(ctx.pane.location)}|${_shpvLocationSig(_shpvGetPartnerLocationForPane(ctx.pane))}|${profDirNow ? normalizePathKey(profDirNow) : ''}`;
    if (_shpvDiscoveredPalettes.length === 0 || _shpvLastDiscoveredKey !== expectedDiscKey) {
        await _shpvDiscoverPalettesForPane(ctx.pane, false);
    }
    renderList();
    refreshTooltips(pop);
}

/* ==========================================================================
   SHARED EXPORT, CREATE & BATCH CONVERT ACTION HANDLERS
   ========================================================================== */

async function _shpvReloadMatchingPanes(destLocation, selectName = null) {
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

async function _shpvHandleSaveResultSwapLocked(res, pane) {
    if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, pane);
        return !!(recovered && recovered.status !== 'cancelled');
    }
    return true;
}

async function _shpvRunExportFrames({ pane, entry, sessionId, info, currentFrame, selectedSet, paletteColorsRgb8, remapRgb }) {
    const selectedArr = Array.from(selectedSet || []).sort((a, b) => a - b);
    const baseName = _shpvSplitStem(entry.name);
    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showExportShpFramesDialog({
        info,
        currentFrame,
        selectedFrames: selectedArr.length > 0 ? selectedArr : [currentFrame],
        baseName,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner && partner.location ? cloneLocation(partner.location) : null,
        hasRemap: !!remapRgb
    });
    if (!dlgRes) return;

    const frameIndices = _shpvResolveScopeIndices(dlgRes, info.frameCount, currentFrame, selectedSet);
    const destLocation = dlgRes.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    try {
        const res = await api.exportShpFrames({
            sessionId,
            frameIndices,
            format: dlgRes.format || 'png',
            destLocation,
            baseName: String(dlgRes.baseName || baseName),
            separator: dlgRes.separator !== undefined ? String(dlgRes.separator) : ' ',
            indexed: dlgRes.indexed !== false,
            paletteColorsRgb8,
            transparentZero: dlgRes.transparentZero !== false,
            remapRgb: dlgRes.applyRemap ? remapRgb : null,
            shadowMode: dlgRes.shadowMode || 'normal',
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        const count = Number(res && res.exportedCount != null ? res.exportedCount : frameIndices.length);
        const firstFile = res && Array.isArray(res.files) && res.files.length > 0 ? res.files[0] : null;
        await _shpvReloadMatchingPanes(destLocation, firstFile);
        showNotification(t('shp_export_frames_done', { count }), 'success', 3800);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_export_error'), 'error', 5000);
    }
}

async function _shpvRunExportSpriteSheet({ pane, entry, sessionId, info, currentFrame, selectedSet, paletteColorsRgb8, remapRgb }) {
    const selectedArr = Array.from(selectedSet || []).sort((a, b) => a - b);
    const defaultFileName = `${_shpvSplitStem(entry.name)}_sheet.png`;
    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showExportShpSpriteSheetDialog({
        info,
        currentFrame,
        selectedFrames: selectedArr.length > 0 ? selectedArr : [currentFrame],
        defaultFileName,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner && partner.location ? cloneLocation(partner.location) : null,
        hasRemap: !!remapRgb
    });
    if (!dlgRes) return;

    const frameIndices = _shpvResolveScopeIndices(dlgRes, info.frameCount, currentFrame, selectedSet);
    const destLocation = dlgRes.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    const transparentZero = dlgRes.transparentZero !== false;
    const bgRgb = _shpvHexToRgb(dlgRes.bgColorHex || '#000000', [0, 0, 0]);
    const bgRgba = transparentZero ? [0, 0, 0, 0] : [bgRgb[0], bgRgb[1], bgRgb[2], 255];

    try {
        const res = await api.exportShpSpriteSheet({
            sessionId,
            frameIndices,
            format: dlgRes.format || 'png',
            destLocation,
            fileName: String(dlgRes.fileName || defaultFileName),
            layout: dlgRes.layout || 'grid',
            columns: Math.max(1, Number(dlgRes.columns) || 8),
            padding: Math.max(0, Number(dlgRes.padding) || 0),
            indexed: !!dlgRes.indexed,
            paletteColorsRgb8,
            transparentZero,
            bgRgba,
            remapRgb: dlgRes.applyRemap ? remapRgb : null,
            shadowMode: dlgRes.shadowMode || 'normal',
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        if (!(await _shpvHandleSaveResultSwapLocked(res, pane))) return;
        const savedName = (res && res.savedName) ? res.savedName : String(dlgRes.fileName || defaultFileName);
        await _shpvReloadMatchingPanes(destLocation, savedName);
        showNotification(t('shp_export_sheet_done', { name: savedName }), 'success', 3800);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_export_error'), 'error', 5000);
    }
}

async function _shpvRunExportGif({ pane, entry, sessionId, info, currentFrame, selectedSet, paletteColorsRgb8, remapRgb, defaultFps }) {
    const selectedArr = Array.from(selectedSet || []).sort((a, b) => a - b);
    const defaultFileName = `${_shpvSplitStem(entry.name)}.gif`;
    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showExportShpGifDialog({
        info,
        currentFrame,
        selectedFrames: selectedArr.length > 0 ? selectedArr : [currentFrame],
        defaultFileName,
        defaultFps: defaultFps || _shpvUiPrefs.fps || 15,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner && partner.location ? cloneLocation(partner.location) : null,
        hasRemap: !!remapRgb
    });
    if (!dlgRes) return;

    const frameIndices = _shpvResolveScopeIndices(dlgRes, info.frameCount, currentFrame, selectedSet);
    const destLocation = dlgRes.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    const transparentBg = dlgRes.transparentBg !== false;
    const bgRgb = _shpvHexToRgb(dlgRes.bgColorHex || '#000000', [0, 0, 0]);
    const loopCount = dlgRes.loopInfinite !== false
        ? 0
        : (dlgRes.loopCount === null || dlgRes.loopCount === undefined ? null : Math.max(0, Number(dlgRes.loopCount) || 0));

    try {
        const res = await api.exportShpGif({
            sessionId,
            frameIndices,
            destLocation,
            fileName: String(dlgRes.fileName || defaultFileName),
            fps: Math.max(1, Number(dlgRes.fps) || 15),
            loopCount,
            paletteColorsRgb8,
            remapRgb: dlgRes.applyRemap ? remapRgb : null,
            shadowMode: dlgRes.shadowMode || 'normal',
            transparentBg,
            bgRgb,
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        if (!(await _shpvHandleSaveResultSwapLocked(res, pane))) return;
        const savedName = (res && res.savedName) ? res.savedName : String(dlgRes.fileName || defaultFileName);
        await _shpvReloadMatchingPanes(destLocation, savedName);
        showNotification(t('shp_export_gif_done', { name: savedName }), 'success', 3800);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_export_error'), 'error', 5000);
    }
}

async function _shpvWithTransientSession(pane, entry, fn) {
    const target = _shpvBuildTarget(pane, entry);
    if (!target) return;
    const key = _shpvTargetKey(target);
    const dockedCtx = _shpvGetDockedCtx();
    if (dockedCtx && dockedCtx.targetKey === key) {
        await fn({
            sessionId: dockedCtx.sessionId,
            info: dockedCtx.getInfo(),
            currentFrame: dockedCtx.getCurrentFrame(),
            selectedSet: dockedCtx.getSelectedSet(),
            paletteColorsRgb8: dockedCtx.getPaletteColors(),
            remapRgb: dockedCtx.getRemapRgb(),
            palettes: _shpvDiscoveredPalettes,
            activePalette: dockedCtx.getActivePalette()
        });
        return;
    }

    let sessionId = null;
    try {
        const opened = await api.openShpSession({
            target,
            gameHint: _shpvGameHintForPane(pane)
        });
        sessionId = opened && opened.sessionId ? String(opened.sessionId) : null;
        const info = opened && opened.info ? opened.info : null;
        if (!sessionId || !info) throw new Error(t('shp_load_error'));
        const discPalettes = await _shpvDiscoverPalettesForPane(pane);
        const embeddedPal = _shpvMakeEmbeddedWsaPalette(info, entry.name);
        const palettes = embeddedPal ? [embeddedPal, ...discPalettes] : discPalettes;
        let activePalette = embeddedPal;
        let paletteColorsRgb8 = embeddedPal ? embeddedPal.colorsRgb8 : null;
        if (!activePalette) {
            const resolvedPal = await _shpvResolveInitialPaletteAndColors(palettes, info.suggestedPaletteHint, pane, entry.name, { consumeExplicit: false });
            activePalette = resolvedPal.palette;
            paletteColorsRgb8 = resolvedPal.colors;
        }
        await fn({
            sessionId,
            info,
            currentFrame: 0,
            selectedSet: new Set([0]),
            paletteColorsRgb8,
            remapRgb: _shpvGetRemapRgb(_shpvUiPrefs.remapId),
            palettes,
            activePalette
        });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_load_error'), 'error', 4800);
    } finally {
        if (sessionId) {
            api.closeShpSession({ sessionId }).catch(() => {});
        }
    }
}

async function _shpvOpenEditorForEntry(pane, entry) {
    const target = _shpvBuildTarget(pane, entry);
    if (!target) return;
    const key = _shpvTargetKey(target);
    let palettes = _shpvDiscoveredPalettes;
    let activePalette = null;
    let paletteColorsRgb8 = null;
    let treatSecondHalfAsShadows = false;

    const dockedCtx = _shpvGetDockedCtx();
    if (dockedCtx && dockedCtx.targetKey === key) {
        activePalette = dockedCtx.getActivePalette();
        paletteColorsRgb8 = dockedCtx.getPaletteColors();
        treatSecondHalfAsShadows = Boolean(dockedCtx.getTreatSecondHalfAsShadows && dockedCtx.getTreatSecondHalfAsShadows());
    } else {
        palettes = await _shpvDiscoverPalettesForPane(pane);
        const resolvedPal = await _shpvResolveInitialPaletteAndColors(palettes, null, pane, entry.name, { consumeExplicit: false });
        activePalette = resolvedPal.palette;
        paletteColorsRgb8 = resolvedPal.colors;
    }

    await openShpEditorDialog({
        pane,
        entry,
        paletteColorsRgb8,
        palettes,
        activePalette,
        treatSecondHalfAsShadows,
        onSaved: async (savedInfo) => {
            const destLoc = (savedInfo && savedInfo.destLocation) || pane.location;
            const savedName = (savedInfo && savedInfo.savedName) || entry.name;
            await _shpvReloadMatchingPanes(destLoc, savedName);
            renderInspectorSlot(pane, true);
        },
        onExported: async (exportInfo) => {
            const destLoc = (exportInfo && exportInfo.destLocation) || pane.location;
            const keepSel = locationsEqual(destLoc, pane.location)
                ? entry.name
                : ((exportInfo && exportInfo.savedName) || null);
            await _shpvReloadMatchingPanes(destLoc, keepSel);
        }
    });
}

async function _shpvRunBatchConvertAction(pane, shpEntries) {
    if (!pane || !pane.location || !Array.isArray(shpEntries) || shpEntries.length === 0) return;
    const palettes = await _shpvDiscoverPalettesForPane(pane);
    const activePalette = _shpvSelectInitialPalette(palettes, null, pane, '');
    const defaultFormat = _shpvDefaultOutputFormatForPane(pane);

    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showBatchConvertShpDialog({
        entries: shpEntries,
        palettes,
        activePaletteId: activePalette ? (activePalette.id || _shpvTargetKey(activePalette.target)) : null,
        defaultFormat,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner && partner.location ? cloneLocation(partner.location) : null
    });
    if (!dlgRes) return;

    const targets = shpEntries.map((e) => _shpvBuildTarget(pane, e)).filter(Boolean);
    if (targets.length === 0) return;

    let sourcePaletteRgb8 = null;
    let targetPaletteRgb8 = null;
    if (dlgRes.repalette || dlgRes.sourcePaletteSource || dlgRes.targetPaletteSource || dlgRes.sourcePaletteId || dlgRes.targetPaletteId) {
        const srcPal = dlgRes.sourcePaletteSource || _shpvFindPaletteById(palettes, dlgRes.sourcePaletteId);
        const dstPal = dlgRes.targetPaletteSource || _shpvFindPaletteById(palettes, dlgRes.targetPaletteId);
        if (srcPal) sourcePaletteRgb8 = await _shpvLoadPaletteColors(srcPal);
        if (dstPal) targetPaletteRgb8 = await _shpvLoadPaletteColors(dstPal);
    } else if (dlgRes.autoRadar !== false && activePalette) {
        targetPaletteRgb8 = await _shpvLoadPaletteColors(activePalette);
    }

    const destLocation = dlgRes.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;

    try {
        const res = await api.batchConvertShp({
            targets,
            outputFormat: dlgRes.outputFormat === 'td' ? 'td' : 'ts',
            useCompression: dlgRes.useCompression !== false,
            autoTrim: dlgRes.autoTrim !== false,
            autoRadar: dlgRes.autoRadar !== false,
            sourcePaletteRgb8,
            targetPaletteRgb8,
            applyMode: dlgRes.applyMode || 'directIndex',
            protectRemapBand: dlgRes.protectRemapBand !== false,
            destLocation,
            suffix: String(dlgRes.suffix || ''),
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        await _shpvReloadMatchingPanes(destLocation, null);
        const ok = Number(res && res.converted || 0);
        const fail = Number(res && res.failed || 0);
        if (fail > 0) {
            showNotification(t('shp_batch_convert_partial', { ok, failed: fail }), ok > 0 ? 'warning' : 'error', 5500);
        } else {
            showNotification(t('shp_batch_convert_done', { count: ok }), 'success', 3800);
        }
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_batch_convert_error'), 'error', 5200);
    }
}

async function _shpvRunCreateFromImagesAction(pane, imageEntries) {
    if (!pane || !pane.location || !Array.isArray(imageEntries) || imageEntries.length === 0) return;

    let detectedSequence = null;
    if (imageEntries.length === 1) {
        try {
            const seq = await api.detectImageSequence({
                location: pane.location,
                anchorName: imageEntries[0].name
            });
            if (seq && Array.isArray(seq.names) && seq.names.length > 1) {
                detectedSequence = seq;
            }
        } catch (err) {
            console.warn('[shp_viewer] detectImageSequence warning:', err);
        }
    }

    const palettes = await _shpvDiscoverPalettesForPane(pane);
    const activePalette = _shpvSelectInitialPalette(palettes, null, pane, imageEntries[0] ? imageEntries[0].name : '');
    const baseStem = detectedSequence && detectedSequence.stem
        ? String(detectedSequence.stem)
        : _shpvSplitStem(imageEntries[0].name);
    const defaultFileName = `${baseStem}.shp`;

    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showCreateShpDialog({
        sources: imageEntries.map((e) => e.name),
        detectedSequence,
        palettes,
        activePaletteId: activePalette ? (activePalette.id || _shpvTargetKey(activePalette.target)) : null,
        defaultFileName,
        defaultFormat: _shpvDefaultOutputFormatForPane(pane),
        allowSpriteSheet: imageEntries.length === 1,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner && partner.location ? cloneLocation(partner.location) : null
    });
    if (!dlgRes) return;

    let sourceTargets = [];
    if (detectedSequence && dlgRes.useFullSequence) {
        const entryByLower = new Map();
        const paneEntries = Array.isArray(pane.entries) ? pane.entries : [];
        for (let i = 0; i < paneEntries.length; i++) {
            const pe = paneEntries[i];
            if (pe && !pe.isDir && pe.name) {
                entryByLower.set(String(pe.name).toLowerCase(), pe);
            }
        }
        for (let i = 0; i < detectedSequence.names.length; i++) {
            const nm = String(detectedSequence.names[i]);
            if (isMixLocation(pane.location)) {
                const match = entryByLower.get(nm.toLowerCase());
                if (match) sourceTargets.push(_shpvBuildTarget(pane, match));
            } else {
                sourceTargets.push({ kind: 'disk', path: joinDiskPath(pane.location.path, nm) });
            }
        }
    } else {
        sourceTargets = imageEntries.map((e) => _shpvBuildTarget(pane, e)).filter(Boolean);
    }
    if (sourceTargets.length === 0) return;

    const chosenPal = dlgRes.paletteSource || _shpvFindPaletteById(palettes, dlgRes.paletteId) || activePalette;
    const paletteColorsRgb8 = await _shpvLoadPaletteColors(chosenPal);

    let colorKey = { kind: 'none' };
    if (dlgRes.colorKey && typeof dlgRes.colorKey === 'object' && dlgRes.colorKey.kind) {
        colorKey = dlgRes.colorKey;
    } else if (typeof dlgRes.colorKey === 'string' && dlgRes.colorKey !== 'none') {
        colorKey = dlgRes.colorKey === 'custom'
            ? { kind: 'custom', rgb: _shpvHexToRgb(dlgRes.colorKeyHex || '#ff00ff', [255, 0, 255]) }
            : { kind: dlgRes.colorKey };
    }

    const destLocation = dlgRes.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;

    try {
        const res = await api.createShpFromImages({
            sources: sourceTargets,
            spriteSheet: dlgRes.spriteSheet || null,
            outputFormat: dlgRes.outputFormat === 'td' ? 'td' : 'ts',
            useCompression: dlgRes.useCompression !== false,
            autoTrim: dlgRes.autoTrim !== false,
            autoRadar: dlgRes.autoRadar !== false,
            paletteColorsRgb8,
            applyMode: dlgRes.applyMode || 'perceptualRedmean',
            fitMode: dlgRes.fitMode || 'center',
            resizeAlg: dlgRes.resizeAlg || 'nearest',
            targetWidth: Number(dlgRes.targetWidth) > 0 ? Number(dlgRes.targetWidth) : null,
            targetHeight: Number(dlgRes.targetHeight) > 0 ? Number(dlgRes.targetHeight) : null,
            alphaThreshold: Math.max(0, Math.min(255, Number(dlgRes.alphaThreshold ?? 128))),
            colorKey,
            colorKeyTolerance: Math.max(0, Math.min(255, Number(dlgRes.colorKeyTolerance ?? 8))),
            protectRemapBand: dlgRes.protectRemapBand !== false,
            appendEmptyShadows: !!dlgRes.appendEmptyShadows,
            destLocation,
            fileName: String(dlgRes.fileName || defaultFileName),
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        if (!(await _shpvHandleSaveResultSwapLocked(res, pane))) return;
        const savedName = (res && res.savedName) ? res.savedName : String(dlgRes.fileName || defaultFileName);
        await _shpvReloadMatchingPanes(destLocation, savedName);
        showNotification(t('shp_create_done', { name: savedName }), 'success', 3800);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_create_error'), 'error', 5200);
    }
}

/* ==========================================================================
   INSPECTOR SHP VIEWER RENDERER
   ========================================================================== */

function _shpvRenderInspector(pane, entry, mountEl, opts = {}) {
    if (!pane || !entry || !mountEl) return () => {};

    const isPip = Boolean(opts && opts.mode === 'pip');
    if (_shpvInstances.has(mountEl)) {
        cleanupShpInspector(mountEl);
    }
    if (!isPip && _shpvDockedMountEl && _shpvDockedMountEl !== mountEl) {
        cleanupShpInspector(_shpvDockedMountEl);
    }

    const target = _shpvBuildTarget(pane, entry);
    if (!target) return () => {};

    const rec = {
        seq: ++_shpvSeqCounter,
        isPip,
        disposed: false,
        ctx: null,
        cleanup: null,
        sessionId: null
    };
    _shpvInstances.set(mountEl, rec);
    if (!isPip) {
        _shpvDockedMountEl = mountEl;
    }

    _shpvMountInspectorAsync(pane, entry, mountEl, target, opts, rec);
    return () => cleanupShpInspector(mountEl);
}

async function _shpvMountInspectorAsync(pane, entry, mountEl, target, opts, rec) {
    const targetKey = _shpvTargetKey(target);

    _shpvHydrateUiPrefsFromState();

    const isStale = () => rec.disposed || _shpvInstances.get(mountEl) !== rec || !document.contains(mountEl);

    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('shp_loading'))}</div>`;

    let opened;
    try {
        opened = await api.openShpSession({
            target,
            gameHint: _shpvGameHintForPane(pane)
        });
    } catch (err) {
        if (isStale()) return;
        const detail = err && err.message ? err.message : t('shp_load_error');
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(detail)}</div>${renderInspectorFileMetaCardHtml(pane, entry, { includeType: true })}`;
        return;
    }

    const sessionId = opened && opened.sessionId ? String(opened.sessionId) : null;
    if (isStale()) {
        if (sessionId) api.closeShpSession({ sessionId }).catch(() => {});
        return;
    }

    let info = (opened && opened.info) ? opened.info : null;
    if (!sessionId || !info) {
        if (sessionId) api.closeShpSession({ sessionId }).catch(() => {});
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(t('shp_load_error'))}</div>${renderInspectorFileMetaCardHtml(pane, entry, { includeType: true })}`;
        return;
    }

    let sessionClosed = false;
    const closeSessionOnce = () => {
        if (sessionClosed) return;
        sessionClosed = true;
        api.closeShpSession({ sessionId }).catch(() => {});
    };
    rec.sessionId = sessionId;
    rec.cleanup = closeSessionOnce;
    if (opts && typeof opts.onSessionId === 'function') {
        try { opts.onSessionId('shp', sessionId); } catch (_) {}
    }

    let palettes = [];
    let embeddedPal = null;
    let activePalette = null;
    let paletteColorsRgb8 = _shpvBuildGrayscalePalette();
    let hoverPaletteColors = null;
    let hoverPaletteName = null;
    let hoverPaletteSource = null;
    let clipSummary = null;

    try {
        const [discList, clip] = await Promise.all([
            _shpvDiscoverPalettesForPane(pane),
            api.shpClipboardInfo().catch(() => null)
        ]);
        if (isStale()) {
            closeSessionOnce();
            return;
        }
        embeddedPal = _shpvMakeEmbeddedWsaPalette(info, entry.name);
        palettes = embeddedPal ? [embeddedPal, ...discList] : discList;
        clipSummary = clip || null;
        const tabForPin = getActiveTab();
        const hasPinnedPal = Boolean(tabForPin && tabForPin.kind === 'explorer' && tabForPin.pinnedPalette);
        if (embeddedPal && !hasPinnedPal) {
            activePalette = embeddedPal;
            paletteColorsRgb8 = embeddedPal.colorsRgb8;
        } else {
            const resolvedPal = await _shpvResolveInitialPaletteAndColors(palettes, info.suggestedPaletteHint, pane, entry.name, { consumeExplicit: !rec.isPip });
            activePalette = resolvedPal.palette;
            paletteColorsRgb8 = resolvedPal.colors;
        }
        if (isStale()) {
            closeSessionOnce();
            return;
        }
    } catch (_) {}

    let currentFrame = 0;
    let selectedSet = new Set([0]);
    let selectionAnchor = 0;
    let isPlaying = false;
    let rafId = null;
    let lastTickMs = 0;
    let isRenderingFrame = false;
    let pendingFrameRender = false;
    let thumbRenderGen = 0;
    let cachedImageData = null;
    let lastRenderedRgba = null;
    let lastRenderedW = 0;
    let lastRenderedH = 0;

    let treatSecondHalfAsShadows = false;
    let shadowMode = 'normal';
    let gameGrid = (_shpvUiPrefs.gameGrid === 'ts' || _shpvUiPrefs.gameGrid === 'ra2' || _shpvUiPrefs.gameGrid === 'custom')
        ? _shpvUiPrefs.gameGrid
        : 'none';
    let gameGridW = _shpvClampGridDim(_shpvUiPrefs.gameGridW, 96, 4, 4096);
    let gameGridH = _shpvClampGridDim(_shpvUiPrefs.gameGridH, 48, 2, 2048);
    let activeRemapId = _shpvPaletteHasRemapRamp(paletteColorsRgb8) ? _shpvUiPrefs.remapId : 'original';
    const locale = getCurrentLanguage() || 'en';
    const canShowShadows = _shpvHasShadowHalf(info);
    const isReadOnly = !!info.readOnly;

    const fpsOptionsHtml = SHP_FPS_PRESETS.map((fps) => (
        `<option value="${fps}"${Number(_shpvUiPrefs.fps) === fps ? ' selected' : ''}>${fps} FPS</option>`
    )).join('');

    const remapHtml = SHP_REMAP_SWATCHES.map((sw) => {
        const isOrig = sw.rgb === null;
        const isAct = activeRemapId === sw.id;
        const styleAttr = isOrig ? '' : ` style="background:rgb(${sw.rgb[0]},${sw.rgb[1]},${sw.rgb[2]});"`;
        const label = t(sw.labelKey);
        return `<button type="button" class="shp-remap-swatch${isOrig ? ' is-original' : ''}${isAct ? ' active' : ''}" data-shp-remap="${escapeHtml(sw.id)}"${styleAttr} aria-label="${escapeHtml(label)}" data-tooltip="${escapeHtml(label)}"></button>`;
    }).join('');

    const shadowRowHtml = `
        <div class="shp-viewer-shadow-row" data-shp-shadow-row${canShowShadows ? '' : ' hidden'}>
            <div class="shp-viewer-shadow-head">
                <span class="shp-viewer-row-label">${escapeHtml(t('shp_shadow_label'))}</span>
                <button type="button" class="shp-shadow-half-toggle" data-shp-shadow-half aria-pressed="false" data-tooltip="${escapeHtml(t('tt_shp_shadow_half_toggle'))}">${escapeHtml(t('shp_shadow_half_toggle'))}</button>
            </div>
            <div class="shp-seg-group" data-shp-shadow-modes hidden>
                <button type="button" class="shp-seg-btn active" data-shp-shadow="normal" data-tooltip="${escapeHtml(t('tt_shp_shadow_normal'))}">${escapeHtml(t('shp_shadow_normal'))}</button>
                <button type="button" class="shp-seg-btn" data-shp-shadow="shadowOnly" data-tooltip="${escapeHtml(t('tt_shp_shadow_only'))}">${escapeHtml(t('shp_shadow_only'))}</button>
                <button type="button" class="shp-seg-btn" data-shp-shadow="composite" data-tooltip="${escapeHtml(t('tt_shp_shadow_composite'))}">${escapeHtml(t('shp_shadow_composite'))}</button>
            </div>
        </div>
    `;

    const palNameText = activePalette ? activePalette.name : t('shp_pal_grayscale');
    const roBadgeHtml = isReadOnly
        ? `<span class="shp-viewer-badge shp-viewer-badge-ro">${escapeHtml(t('shp_badge_readonly'))}</span>`
        : '';
    const shadowBadgeHtml = `<span class="shp-viewer-badge shp-viewer-badge-shadow" data-shp-badge-shadow hidden>${escapeHtml(t('shp_badge_shadows'))}</span>`;

    mountEl.innerHTML = `
        <div class="shp-viewer">
            <div class="shp-viewer-main">
                <div class="shp-viewer-toolbar">
                    <div class="shp-viewer-toolbar-row shp-viewer-top-row">
                        <div class="palette-pill-bar">
                            <button type="button" class="media-btn media-btn-icon" data-shp-pal-prev data-hk-tip-action="palette-prev" data-hk-tip-key="mv_btn_pal_prev_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_prev_tip', 'palette-prev'))}">◀</button>
                            <button type="button" class="palette-pill" data-shp-pal-btn data-hk-pal-pill data-hk-pal-fallback="tt_shp_palette" data-hk-pal-path="" data-tooltip="${escapeHtml(getPalettePillTooltip({ defaultTipKey: 'tt_shp_palette' }))}">
                                <span class="palette-strip-mini" data-shp-pal-strip></span>
                                <span class="palette-pill-name" data-shp-pal-label>${escapeHtml(palNameText)}</span>
                                <span class="palette-pill-tag" data-shp-pal-tag hidden></span>
                                <span aria-hidden="true">▾</span>
                            </button>
                            <button type="button" class="media-btn media-btn-icon" data-shp-pal-next data-hk-tip-action="palette-next" data-hk-tip-key="mv_btn_pal_next_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_next_tip', 'palette-next'))}">▶</button>
                            <button type="button" class="palette-pin-btn" data-shp-pal-pin data-tooltip="${escapeHtml(t('mv_btn_pin_tip'))}">${ICONS.pin}</button>
                        </div>
                        <div class="shp-viewer-badges">
                            <span class="shp-viewer-badge shp-viewer-badge-fmt" data-shp-badge-fmt>${escapeHtml(_shpvFormatShortBadge(info))}</span>
                            ${roBadgeHtml}
                            ${shadowBadgeHtml}
                            <span class="shp-viewer-badge" data-shp-badge-dims>${info.width}×${info.height}</span>
                            <span class="shp-viewer-badge" data-shp-badge-count>${escapeHtml(t('shp_frames_badge', { count: info.frameCount }))}</span>
                        </div>
                    </div>
                    <div class="shp-viewer-toolbar-row shp-viewer-controls-row">
                        <span class="shp-zoom-slot" data-shp-zoom-slot></span>
                        <select class="media-select shp-grid-select" data-shp-grid aria-label="${escapeHtml(t('shp_grid_label'))}" data-tooltip="${escapeHtml(t('tt_shp_grid'))}">
                            <option value="none"${gameGrid === 'none' ? ' selected' : ''}>${escapeHtml(t('shp_grid_none'))}</option>
                            <option value="ts"${gameGrid === 'ts' ? ' selected' : ''}>${escapeHtml(t('shp_grid_ts'))}</option>
                            <option value="ra2"${gameGrid === 'ra2' ? ' selected' : ''}>${escapeHtml(t('shp_grid_ra2'))}</option>
                            <option value="custom" data-shp-grid-custom-opt${gameGrid === 'custom' ? ' selected' : ''}>${escapeHtml(t('shp_grid_custom', { w: gameGridW, h: gameGridH }))}</option>
                        </select>
                        <span class="shp-grid-custom-wrap" data-shp-grid-custom${gameGrid === 'custom' ? '' : ' hidden'}>
                            <input type="number" class="shp-grid-dim-inp" data-shp-grid-w min="4" max="4096" step="2" value="${gameGridW}" aria-label="${escapeHtml(t('tt_shp_grid_w'))}" data-tooltip="${escapeHtml(t('tt_shp_grid_w'))}">
                            <span class="shp-grid-dim-x">×</span>
                            <input type="number" class="shp-grid-dim-inp" data-shp-grid-h min="2" max="2048" step="2" value="${gameGridH}" aria-label="${escapeHtml(t('tt_shp_grid_h'))}" data-tooltip="${escapeHtml(t('tt_shp_grid_h'))}">
                        </span>
                        <button type="button" class="media-btn media-btn-icon" data-shp-bg data-bg-mode="${escapeHtml(_shpvUiPrefs.bgMode)}" data-tooltip="${escapeHtml(t('tt_shp_bg'))}">${ICONS.eye}</button>
                        <button type="button" class="media-btn media-btn-icon${_shpvUiPrefs.transparentZero ? ' btn-accent' : ''}" data-shp-trans0 data-tooltip="${escapeHtml(t('tt_shp_trans0'))}">0</button>
                        <button type="button" class="media-btn media-btn-icon${_shpvUiPrefs.showBbox ? ' btn-accent' : ''}" data-shp-bbox-btn data-tooltip="${escapeHtml(t('tt_shp_bbox'))}">${ICONS.crop}</button>
                        <button type="button" class="media-btn media-btn-icon${_shpvUiPrefs.thumbsExpanded ? ' btn-accent' : ''}" data-shp-thumbs-btn data-tooltip="${escapeHtml(t('tt_shp_thumbs'))}">${ICONS.grid}</button>
                    </div>
                </div>

                <div class="shp-viewer-stage bg-${escapeHtml(_shpvUiPrefs.bgMode)}" data-shp-stage>
                    <div class="shp-viewer-canvas-wrap" data-shp-canvas-wrap>
                        <canvas class="shp-viewer-canvas" data-shp-canvas></canvas>
                        <div class="shp-viewer-bbox" data-shp-bbox hidden></div>
                    </div>
                    <div class="shp-viewer-empty-label" data-shp-empty-label hidden>${escapeHtml(t('shp_frame_empty'))}</div>
                </div>

                <div class="shp-viewer-footer">
                    <div class="shp-eyedropper-bar is-idle" data-shp-eye-bar>
                        <span class="shp-eye-swatch is-empty" data-shp-eye-swatch></span>
                        <span data-shp-eye-text>${escapeHtml(t('shp_eye_idle'))}</span>
                        <span class="shp-eye-tag" data-shp-eye-tag hidden></span>
                    </div>

                    <div class="shp-viewer-transport">
                        <div class="shp-viewer-transport-row">
                            <button type="button" class="audio-play-btn" data-shp-play aria-label="${escapeHtml(t('av_btn_play'))}" data-tooltip="${escapeHtml(t('tt_shp_play'))}">${ICONS.play}</button>
                            <button type="button" class="audio-toggle-btn" data-shp-stop aria-label="${escapeHtml(t('av_btn_stop'))}" data-tooltip="${escapeHtml(t('tt_shp_stop'))}">${ICONS.stop}</button>
                            <button type="button" class="audio-toggle-btn" data-shp-prev aria-label="${escapeHtml(t('shp_btn_prev'))}" data-tooltip="${escapeHtml(t('tt_shp_prev'))}">${ICONS.stepBack}</button>
                            <button type="button" class="audio-toggle-btn" data-shp-next aria-label="${escapeHtml(t('shp_btn_next'))}" data-tooltip="${escapeHtml(t('tt_shp_next'))}">${ICONS.stepForward}</button>
                            <button type="button" class="audio-toggle-btn${_shpvUiPrefs.loop ? ' active' : ''}" data-shp-loop aria-label="${escapeHtml(t('av_btn_loop'))}" data-tooltip="${escapeHtml(t('tt_shp_loop'))}">${ICONS.repeat}</button>
                            <select class="shp-viewer-fps-select" data-shp-fps aria-label="FPS" data-tooltip="${escapeHtml(t('tt_shp_fps'))}">
                                ${fpsOptionsHtml}
                            </select>
                            <span class="shp-viewer-frame-readout" data-shp-readout></span>
                        </div>
                        <input type="range" class="shp-viewer-frame-slider" data-shp-slider min="0" max="${Math.max(0, info.frameCount - 1)}" step="1" value="0"${info.frameCount <= 1 ? ' disabled' : ''}>
                    </div>
                </div>
            </div>

            <div class="shp-viewer-side">
                <div class="shp-viewer-side-card">
                    <div class="shp-viewer-remap-row">
                        <span class="shp-viewer-row-label">${escapeHtml(t('shp_remap_label'))}</span>
                        <div class="shp-remap-strip">${remapHtml}</div>
                    </div>

                    ${shadowRowHtml}
                </div>

                <div class="shp-thumb-section">
                    <button type="button" class="shp-thumb-toggle" data-shp-thumb-toggle>
                        <span data-shp-thumb-title>${escapeHtml(t('shp_thumbs_header', { count: info.frameCount }))}</span>
                        <span data-shp-thumb-chev>${_shpvUiPrefs.thumbsExpanded ? '▾' : '▸'}</span>
                    </button>
                    <div class="shp-thumb-strip${_shpvUiPrefs.thumbsExpanded ? '' : ' collapsed'}" data-shp-thumb-strip></div>
                </div>

                <div class="shp-viewer-actions-block">
                    <div class="shp-viewer-actions">
                        <button type="button" class="media-btn${isReadOnly ? '' : ' btn-accent'} shp-act-primary" data-shp-edit${isReadOnly ? ' disabled' : ''} data-tooltip="${escapeHtml(isReadOnly ? t('tt_shp_edit_readonly') : t('tt_shp_edit'))}">
                            ${ICONS.edit}<span>${escapeHtml(t('shp_btn_edit'))}</span>
                        </button>
                        <button type="button" class="media-btn" data-shp-copy-frames data-tooltip="${escapeHtml(t('tt_shp_copy_frames'))}">
                            ${ICONS.copy}<span>${escapeHtml(t('shp_btn_copy_frames'))}</span>
                        </button>
                        <button type="button" class="media-btn" data-shp-paste-frames${(isReadOnly || !clipSummary) ? ' disabled' : ''} data-tooltip="${escapeHtml(t('tt_shp_paste_frames'))}">
                            ${ICONS.paste}<span>${escapeHtml(t('shp_btn_paste_frames'))}</span>
                        </button>
                        <button type="button" class="media-btn" data-shp-copy-img data-tooltip="${escapeHtml(t('tt_shp_copy_image'))}">
                            ${ICONS.camera}<span>${escapeHtml(t('shp_btn_copy_image'))}</span>
                        </button>
                    </div>
                    <div class="shp-viewer-actions">
                        <button type="button" class="media-btn" data-shp-exp-frames data-tooltip="${escapeHtml(t('tt_shp_export_frames'))}">
                            ${ICONS.download}<span>${escapeHtml(t('shp_btn_export_frames'))}</span>
                        </button>
                        <button type="button" class="media-btn" data-shp-exp-sheet data-tooltip="${escapeHtml(t('tt_shp_export_sheet'))}">
                            ${ICONS.grid}<span>${escapeHtml(t('shp_btn_export_sheet'))}</span>
                        </button>
                        <button type="button" class="media-btn" data-shp-exp-gif data-tooltip="${escapeHtml(t('tt_shp_export_gif'))}">
                            ${ICONS.film}<span>${escapeHtml(t('shp_btn_export_gif'))}</span>
                        </button>
                    </div>
                </div>

                <div class="inspector-specs-section">
                    ${entry && entry.name ? `<div class="inspector-specs-title">${escapeHtml(entry.name)}</div>` : ''}
                    <div class="shp-viewer-specs" data-shp-specs></div>
                </div>
            </div>
        </div>
    `;

    const palPrevBtn = mountEl.querySelector('[data-shp-pal-prev]');
    const palBtn = mountEl.querySelector('[data-shp-pal-btn]');
    const palStripEl = mountEl.querySelector('[data-shp-pal-strip]');
    const palLabelEl = mountEl.querySelector('[data-shp-pal-label]');
    const palTagEl = mountEl.querySelector('[data-shp-pal-tag]');
    const palNextBtn = mountEl.querySelector('[data-shp-pal-next]');
    const palPinBtn = mountEl.querySelector('[data-shp-pal-pin]');
    const zoomSlotEl = mountEl.querySelector('[data-shp-zoom-slot]');
    const gridSel = mountEl.querySelector('[data-shp-grid]');
    const gridCustomWrap = mountEl.querySelector('[data-shp-grid-custom]');
    const gridCustomOpt = mountEl.querySelector('[data-shp-grid-custom-opt]');
    const gridWInp = mountEl.querySelector('[data-shp-grid-w]');
    const gridHInp = mountEl.querySelector('[data-shp-grid-h]');
    const bgBtn = mountEl.querySelector('[data-shp-bg]');
    const trans0Btn = mountEl.querySelector('[data-shp-trans0]');
    const bboxBtn = mountEl.querySelector('[data-shp-bbox-btn]');
    const thumbsBtn = mountEl.querySelector('[data-shp-thumbs-btn]');
    const stageEl = mountEl.querySelector('[data-shp-stage]');
    const canvasWrapEl = mountEl.querySelector('[data-shp-canvas-wrap]');
    const canvasEl = mountEl.querySelector('[data-shp-canvas]');
    const bboxEl = mountEl.querySelector('[data-shp-bbox]');
    const emptyLabelEl = mountEl.querySelector('[data-shp-empty-label]');
    const eyeBarEl = mountEl.querySelector('[data-shp-eye-bar]');
    const eyeSwatchEl = mountEl.querySelector('[data-shp-eye-swatch]');
    const eyeTextEl = mountEl.querySelector('[data-shp-eye-text]');
    const eyeTagEl = mountEl.querySelector('[data-shp-eye-tag]');
    const playBtn = mountEl.querySelector('[data-shp-play]');
    const stopBtn = mountEl.querySelector('[data-shp-stop]');
    const prevBtn = mountEl.querySelector('[data-shp-prev]');
    const nextBtn = mountEl.querySelector('[data-shp-next]');
    const loopBtn = mountEl.querySelector('[data-shp-loop]');
    const fpsSel = mountEl.querySelector('[data-shp-fps]');
    const readoutEl = mountEl.querySelector('[data-shp-readout]');
    const sliderEl = mountEl.querySelector('[data-shp-slider]');
    const thumbToggleBtn = mountEl.querySelector('[data-shp-thumb-toggle]');
    const thumbTitleEl = mountEl.querySelector('[data-shp-thumb-title]');
    const thumbChevEl = mountEl.querySelector('[data-shp-thumb-chev]');
    const thumbStripEl = mountEl.querySelector('[data-shp-thumb-strip]');
    const editBtn = mountEl.querySelector('[data-shp-edit]');
    const copyFramesBtn = mountEl.querySelector('[data-shp-copy-frames]');
    const pasteFramesBtn = mountEl.querySelector('[data-shp-paste-frames]');
    const copyImgBtn = mountEl.querySelector('[data-shp-copy-img]');
    const expFramesBtn = mountEl.querySelector('[data-shp-exp-frames]');
    const expSheetBtn = mountEl.querySelector('[data-shp-exp-sheet]');
    const expGifBtn = mountEl.querySelector('[data-shp-exp-gif]');
    const specsEl = mountEl.querySelector('[data-shp-specs]');
    const badgeShadowEl = mountEl.querySelector('[data-shp-badge-shadow]');
    const badgeDimsEl = mountEl.querySelector('[data-shp-badge-dims]');
    const badgeCountEl = mountEl.querySelector('[data-shp-badge-count]');
    const shadowRowEl = mountEl.querySelector('[data-shp-shadow-row]');
    const shadowHalfBtn = mountEl.querySelector('[data-shp-shadow-half]');
    const shadowModesEl = mountEl.querySelector('[data-shp-shadow-modes]');

    const syncRemapSwatchButtons = () => {
        mountEl.querySelectorAll('[data-shp-remap]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-shp-remap') === activeRemapId);
        });
    };
    const getEffectivePaletteColors = () => hoverPaletteColors || paletteColorsRgb8;
    const getEffectiveRemapRgb = () => {
        if (hoverPaletteColors) {
            return _shpvPaletteHasRemapRamp(hoverPaletteColors) ? _shpvGetRemapRgb(activeRemapId) : null;
        }
        return _shpvGetRemapRgb(activeRemapId);
    };
    const getEffectiveRemappedColors = () => _shpvApplyRemapToPalette(
        getEffectivePaletteColors(),
        getEffectiveRemapRgb()
    );
    let effectiveRemappedColors = getEffectiveRemappedColors();

    // Cached raw palette indices per frame (zero IPC per mousemove)
    const frameIndicesCache = new Map();
    const inFlightIndices = new Map();
    let indicesGen = 0;
    let lastCanvasHover = null; // { x, y }

    const getShadowHalfCount = () => {
        const n = Math.max(0, Number(info.frameCount) || 0);
        return _shpvHasShadowHalf(info) ? Math.floor(n / 2) : 0;
    };

    const isShadowOnlyHalf = () => treatSecondHalfAsShadows && shadowMode === 'shadowOnly' && _shpvHasShadowHalf(info);
    const isCompositeHalf = () => treatSecondHalfAsShadows && shadowMode === 'composite' && _shpvHasShadowHalf(info);
    const isHalfListMode = () => isShadowOnlyHalf() || isCompositeHalf();

    const syncShadowUi = () => {
        const hasEven = _shpvHasShadowHalf(info);
        if (!hasEven && treatSecondHalfAsShadows) {
            treatSecondHalfAsShadows = false;
        }
        if (!treatSecondHalfAsShadows && shadowMode !== 'normal') {
            shadowMode = 'normal';
        }
        if (shadowRowEl) shadowRowEl.hidden = !hasEven;
        if (shadowHalfBtn) {
            shadowHalfBtn.classList.toggle('active', hasEven && treatSecondHalfAsShadows);
            shadowHalfBtn.setAttribute('aria-pressed', (hasEven && treatSecondHalfAsShadows) ? 'true' : 'false');
        }
        if (shadowModesEl) shadowModesEl.hidden = !(hasEven && treatSecondHalfAsShadows);
        if (badgeShadowEl) badgeShadowEl.hidden = !(hasEven && treatSecondHalfAsShadows);
        mountEl.querySelectorAll('[data-shp-shadow]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-shp-shadow') === shadowMode);
        });
    };

    const getVisibleFrameCount = () => {
        const n = Math.max(0, Number(info.frameCount) || 0);
        return isHalfListMode() ? Math.floor(n / 2) : n;
    };

    const resolveSourceFrameIndex = (displayIdx) => {
        const n = Math.max(0, Number(info.frameCount) || 0);
        if (n <= 0) return 0;
        if (isShadowOnlyHalf()) {
            const half = Math.floor(n / 2);
            const clamped = Math.max(0, Math.min(half - 1, displayIdx));
            return half + clamped;
        }
        const vis = getVisibleFrameCount();
        return Math.max(0, Math.min(Math.max(0, vis - 1), displayIdx));
    };

    const getPairedShadowIndex = (frameIdx) => {
        if (!treatSecondHalfAsShadows) return null;
        const n = Number(info.frameCount) || 0;
        if (n >= 2 && (n & 1) === 0 && frameIdx >= 0 && frameIdx < n / 2) {
            return frameIdx + (n / 2);
        }
        return null;
    };

    const resetEyedropperIdle = () => {
        if (eyeBarEl) eyeBarEl.classList.add('is-idle');
        if (eyeSwatchEl) {
            eyeSwatchEl.className = 'shp-eye-swatch is-empty';
            eyeSwatchEl.style.backgroundColor = '';
        }
        if (eyeTextEl) eyeTextEl.textContent = t('shp_eye_idle');
        if (eyeTagEl) eyeTagEl.hidden = true;
    };

    const updateEyedropperAt = (px, py) => {
        if (!eyeBarEl || !eyeSwatchEl || !eyeTextEl || !eyeTagEl) return;
        const total = Math.max(0, Number(info.frameCount) || 0);
        if (total <= 0) {
            resetEyedropperIdle();
            return;
        }
        const fIdx = resolveSourceFrameIndex(currentFrame);
        const pairIdx = getPairedShadowIndex(fIdx);
        let sampleIdx = 0;
        let isShadowOverlay = false;

        if (shadowMode === 'shadowOnly') {
            const sIdx = pairIdx !== null ? pairIdx : fIdx;
            const sData = frameIndicesCache.get(sIdx);
            if (!sData) return;
            sampleIdx = _shpvSampleSubrectIndex(sData, px, py);
            isShadowOverlay = sampleIdx !== 0;
        } else if (shadowMode === 'composite') {
            const mData = frameIndicesCache.get(fIdx);
            if (!mData) return;
            const spIdx = _shpvSampleSubrectIndex(mData, px, py);
            if (spIdx !== 0) {
                sampleIdx = spIdx;
            } else if (pairIdx !== null) {
                const sData = frameIndicesCache.get(pairIdx);
                const shIdx = sData ? _shpvSampleSubrectIndex(sData, px, py) : 0;
                if (shIdx !== 0) {
                    sampleIdx = shIdx;
                    isShadowOverlay = true;
                }
            }
        } else {
            const mData = frameIndicesCache.get(fIdx);
            if (!mData) return;
            sampleIdx = _shpvSampleSubrectIndex(mData, px, py);
        }

        const rgb = effectiveRemappedColors[sampleIdx] || [0, 0, 0];
        const hex = _shpvRgbToHex(rgb);
        eyeBarEl.classList.remove('is-idle');
        if (sampleIdx === 0 && _shpvUiPrefs.transparentZero) {
            eyeSwatchEl.className = 'shp-eye-swatch is-zero';
            eyeSwatchEl.style.backgroundColor = '';
        } else if (isShadowOverlay) {
            eyeSwatchEl.className = 'shp-eye-swatch';
            eyeSwatchEl.style.backgroundColor = 'rgba(0, 0, 0, 0.55)';
        } else {
            eyeSwatchEl.className = 'shp-eye-swatch';
            eyeSwatchEl.style.backgroundColor = hex;
        }
        eyeTextEl.textContent = `(${px}, ${py}) · #${sampleIdx} · ${hex}`;

        if (isShadowOverlay) {
            eyeTagEl.className = 'shp-eye-tag is-shadow';
            eyeTagEl.textContent = sampleIdx === 1 ? t('shp_eye_tag_shadow') : t('shp_eye_tag_shadow_px');
            eyeTagEl.hidden = false;
        } else {
            const role = _shpvRoleForPaletteIndex(sampleIdx);
            if (role) {
                eyeTagEl.className = `shp-eye-tag ${role.cls}`;
                eyeTagEl.textContent = role.label;
                eyeTagEl.hidden = false;
            } else {
                eyeTagEl.hidden = true;
            }
        }
    };

    const syncPalettePill = () => {
        const shownPal = hoverPaletteSource || activePalette;
        const shownName = hoverPaletteName || (activePalette ? activePalette.name : t('shp_pal_grayscale'));
        if (palStripEl) {
            const sampled = _shpvSampleStripColors(effectiveRemappedColors, 16);
            const fallbackStrip = (shownPal && Array.isArray(shownPal.previewStrip) && shownPal.previewStrip.length > 0)
                ? _shpvSampleStripColors(shownPal.previewStrip, 16)
                : [];
            palStripEl.innerHTML = _shpvBuildStripSpansHtml(sampled.length > 0 ? sampled : fallbackStrip);
        }
        if (palLabelEl) {
            palLabelEl.textContent = shownName;
        }
        if (palTagEl) {
            const tagInfo = _shpvPalettePillTagInfo(shownPal);
            if (tagInfo && tagInfo.text) {
                palTagEl.textContent = tagInfo.text;
                palTagEl.classList.toggle('is-builtin', !!tagInfo.isBuiltin);
                palTagEl.hidden = false;
            } else {
                palTagEl.textContent = '';
                palTagEl.classList.remove('is-builtin');
                palTagEl.hidden = true;
            }
        }
        if (palBtn) {
            const palPath = shownPal ? (shownPal.fullPathTooltip || shownPal.name || '') : '';
            palBtn.setAttribute('data-hk-pal-path', palPath);
            palBtn.setAttribute(
                'data-tooltip',
                getPalettePillTooltip({ path: palPath, defaultTipKey: 'tt_shp_palette' })
            );
        }
        if (palPinBtn) {
            const tab = getActiveTab();
            const isPinned = !!(tab && tab.kind === 'explorer' && tab.pinnedPalette);
            palPinBtn.classList.toggle('pinned', isPinned);
            palPinBtn.setAttribute('data-tooltip', isPinned ? t('mv_popover_unpin_tip') : t('mv_btn_pin_tip'));
        }
    };

    const syncPaletteGridColors = () => {
        effectiveRemappedColors = getEffectiveRemappedColors();
        syncPalettePill();
        if (lastCanvasHover) {
            updateEyedropperAt(lastCanvasHover.x, lastCanvasHover.y);
        }
    };

    const fetchSingleFrameIndices = (frameIdx) => {
        if (frameIndicesCache.has(frameIdx)) {
            const cached = frameIndicesCache.get(frameIdx);
            frameIndicesCache.delete(frameIdx);
            frameIndicesCache.set(frameIdx, cached);
            return Promise.resolve(cached);
        }
        if (inFlightIndices.has(frameIdx)) {
            return inFlightIndices.get(frameIdx);
        }
        const myGen = indicesGen;
        const promise = api.getShpFrameIndices({ sessionId, frameIndex: frameIdx })
            .then((buf) => {
                if (isStale() || myGen !== indicesGen) return null;
                const decoded = _shpvDecodeFrameIndices(buf);
                if (decoded) {
                    if (frameIndicesCache.size >= _SHPV_MAX_INDICES_CACHE) {
                        const oldest = frameIndicesCache.keys().next().value;
                        if (oldest !== undefined) frameIndicesCache.delete(oldest);
                    }
                    frameIndicesCache.set(frameIdx, decoded);
                }
                return decoded;
            })
            .catch(() => null)
            .finally(() => {
                if (inFlightIndices.get(frameIdx) === promise) {
                    inFlightIndices.delete(frameIdx);
                }
            });
        inFlightIndices.set(frameIdx, promise);
        return promise;
    };

    const ensureFrameIndicesLoaded = (displayFrameIdx) => {
        const total = Math.max(0, Number(info.frameCount) || 0);
        if (total <= 0 || isStale()) return;
        const fIdx = resolveSourceFrameIndex(displayFrameIdx);
        const needed = [];
        const pairIdx = getPairedShadowIndex(fIdx);
        if (shadowMode === 'shadowOnly') {
            needed.push(pairIdx !== null ? pairIdx : fIdx);
        } else if (shadowMode === 'composite') {
            needed.push(fIdx);
            if (pairIdx !== null) needed.push(pairIdx);
        } else {
            needed.push(fIdx);
        }
        const missing = needed.filter((idx) => !frameIndicesCache.has(idx));
        if (missing.length === 0) {
            if (lastCanvasHover) updateEyedropperAt(lastCanvasHover.x, lastCanvasHover.y);
            return;
        }
        Promise.all(missing.map(fetchSingleFrameIndices)).then(() => {
            if (!isStale() && resolveSourceFrameIndex(currentFrame) === fIdx) {
                if (lastCanvasHover) updateEyedropperAt(lastCanvasHover.x, lastCanvasHover.y);
                if (gameGrid !== 'none' && !_shpvUiPrefs.transparentZero) {
                    paintCanvasFromLastRgba();
                }
            }
        });
    };

    const invalidateFrameIndicesCache = () => {
        indicesGen += 1;
        frameIndicesCache.clear();
        inFlightIndices.clear();
    };

    const getPlayableCount = () => getVisibleFrameCount();

    let hasCenteredInitialScroll = false;
    let stagePanCtrl = null;
    let lastDisplayedScale = 1;
    let zoomCtrl = null;

    const setManualZoomPct = (pct, recenterMode = 'preserve') => {
        const clamped = Math.max(_SHPV_ZOOM_MIN_PCT, Math.min(_SHPV_ZOOM_MAX_PCT, Math.round(Number(pct) || 100)));
        _shpvUiPrefs.zoom = Math.round((clamped / 100) * 100) / 100;
        _shpvPersistUiPrefs();
        applyCanvasDisplaySize(recenterMode);
    };

    const setFitZoom = (recenterMode = 'center') => {
        _shpvUiPrefs.zoom = 'fit';
        _shpvPersistUiPrefs();
        applyCanvasDisplaySize(recenterMode);
    };

    if (zoomSlotEl) {
        const initPct = _shpvUiPrefs.zoom === 'fit'
            ? 100
            : Math.round((Number(_shpvUiPrefs.zoom) || 1) * 100);
        zoomCtrl = createZoomStepper({
            min: _SHPV_ZOOM_MIN_PCT,
            max: _SHPV_ZOOM_MAX_PCT,
            step: _SHPV_ZOOM_STEP_PCT,
            value: initPct,
            showFit: true,
            onChange: (pct) => setManualZoomPct(pct, 'preserve'),
            onFit: () => setFitZoom('center')
        });
        zoomSlotEl.appendChild(zoomCtrl.el);
    }

    const applyCanvasDisplaySize = (recenterMode = 'none') => {
        if (!canvasEl || !stageEl) return;
        const w = Math.max(1, Number(info.width) || canvasEl.width || 1);
        const h = Math.max(1, Number(info.height) || canvasEl.height || 1);
        const dpr = getDevicePixelRatio();
        const prevW = stageEl.scrollWidth;
        const prevH = stageEl.scrollHeight;
        const ratioX = (recenterMode === 'preserve' && prevW > stageEl.clientWidth + 1)
            ? (stageEl.scrollLeft + stageEl.clientWidth / 2) / prevW
            : 0.5;
        const ratioY = (recenterMode === 'preserve' && prevH > stageEl.clientHeight + 1)
            ? (stageEl.scrollTop + stageEl.clientHeight / 2) / prevH
            : 0.5;

        let scale = 1;
        if (_shpvUiPrefs.zoom === 'fit') {
            const availPhysW = Math.max(32, Math.floor(((stageEl.clientWidth || 260) - 24) * dpr));
            const availPhysH = Math.max(32, Math.floor(((stageEl.clientHeight || 200) - 24) * dpr));
            const fitScale = Math.min(availPhysW / w, availPhysH / h);
            scale = Math.max(0.1, Math.min(_SHPV_ZOOM_MAX_PCT / 100, fitScale));
        } else {
            scale = Math.max(_SHPV_ZOOM_MIN_PCT / 100, Math.min(_SHPV_ZOOM_MAX_PCT / 100, Number(_shpvUiPrefs.zoom) || 1));
        }
        lastDisplayedScale = scale;
        if (zoomCtrl) {
            zoomCtrl.setZoom(Math.round(scale * 100), _shpvUiPrefs.zoom === 'fit');
        }
        const physW = Math.max(1, Math.round(w * scale));
        const physH = Math.max(1, Math.round(h * scale));
        const dispW = physW / dpr;
        const dispH = physH / dpr;
        canvasEl.style.width = `${dispW}px`;
        canvasEl.style.height = `${dispH}px`;
        if (canvasWrapEl) {
            canvasWrapEl.style.width = `${dispW}px`;
            canvasWrapEl.style.height = `${dispH}px`;
        }

        if (stageEl.clientWidth > 0 && stageEl.clientHeight > 0) {
            const shouldPosition = !hasCenteredInitialScroll || recenterMode === 'preserve' || recenterMode === 'center';
            if (shouldPosition) {
                hasCenteredInitialScroll = true;
                const maxL = Math.max(0, stageEl.scrollWidth - stageEl.clientWidth);
                const maxT = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
                stageEl.scrollLeft = maxL > 0
                    ? Math.max(0, Math.min(maxL, Math.round(ratioX * stageEl.scrollWidth - stageEl.clientWidth / 2)))
                    : 0;
                stageEl.scrollTop = maxT > 0
                    ? Math.max(0, Math.min(maxT, Math.round(ratioY * stageEl.scrollHeight - stageEl.clientHeight / 2)))
                    : 0;
            }
        }
        if (stagePanCtrl) stagePanCtrl.syncPannable();
        updateBboxOverlay();
        snapElementToPixel(canvasWrapEl || canvasEl);
        requestAnimationFrame(() => {
            if (!isStale()) snapElementToPixel(canvasWrapEl || canvasEl);
        });
    };

    const updateBboxOverlay = () => {
        if (!bboxEl) return;
        const frames = Array.isArray(info.frames) ? info.frames : [];
        const srcIdx = resolveSourceFrameIndex(currentFrame);
        let fm = frames[srcIdx];
        if (isCompositeHalf() && (!fm || fm.isEmpty || fm.cw <= 0 || fm.ch <= 0)) {
            const pairIdx = getPairedShadowIndex(srcIdx);
            if (pairIdx !== null && frames[pairIdx]) {
                fm = frames[pairIdx];
            }
        }
        const w = Number(info.width) || 0;
        const h = Number(info.height) || 0;
        if (!_shpvUiPrefs.showBbox || !fm || fm.isEmpty || fm.cw <= 0 || fm.ch <= 0 || w <= 0 || h <= 0) {
            bboxEl.hidden = true;
            return;
        }
        bboxEl.hidden = false;
        bboxEl.style.left = `${(fm.cx / w) * 100}%`;
        bboxEl.style.top = `${(fm.cy / h) * 100}%`;
        bboxEl.style.width = `${(fm.cw / w) * 100}%`;
        bboxEl.style.height = `${(fm.ch / h) * 100}%`;
    };

    const updateSpecsGrid = () => {
        if (!specsEl) return;
        const frames = Array.isArray(info.frames) ? info.frames : [];
        const fm = frames[resolveSourceFrameIndex(currentFrame)] || null;
        const fmtStr = info.formatLabel || _shpvFormatShortBadge(info);
        const rows = [
            [t('shp_spec_format'), escapeHtml(isReadOnly ? `${fmtStr} (${t('shp_badge_readonly')})` : fmtStr)],
            [t('shp_spec_dims'), escapeHtml(`${info.width} × ${info.height} px`)],
            [t('shp_spec_frames'), escapeHtml(Number(info.frameCount || 0).toLocaleString(locale))]
        ];
        if (fm) {
            rows.push([t('shp_spec_compression'), escapeHtml(_shpvFormatCompression(fm.compression))]);
            rows.push([
                t('shp_spec_bbox'),
                escapeHtml(fm.isEmpty ? t('shp_comp_empty') : `${fm.cx}, ${fm.cy} · ${fm.cw}×${fm.ch}`)
            ]);
            if (info.format === 'ts' && Array.isArray(fm.radarColor) && fm.radarColor.length >= 3) {
                const rc = fm.radarColor;
                const hex = _shpvRgbToHex(rc);
                rows.push([
                    t('shp_spec_radar'),
                    `<span class="shp-radar-chip" style="background:rgb(${rc[0]},${rc[1]},${rc[2]});"></span><span>${escapeHtml(hex)}</span>`
                ]);
            }
        }
        const palSpecOrigin = activePalette ? _shpvFormatOriginLabel(activePalette) : '';
        const palSpecHtml = activePalette
            ? `${escapeHtml(activePalette.name)}${palSpecOrigin ? ` <span class="palette-pill-tag${_dlgIsBuiltinPalette(activePalette) ? ' is-builtin' : ''}">${escapeHtml(palSpecOrigin)}</span>` : ''}`
            : escapeHtml(t('shp_pal_grayscale'));
        rows.push([t('shp_spec_palette'), palSpecHtml]);
        const fileRows = buildInspectorFileMetaRows(pane, entry, {
            includeType: false,
            includeSize: true,
            sizeOverride: info.fileSize
        });
        for (let i = 0; i < fileRows.length; i++) {
            rows.push([fileRows[i][0], escapeHtml(fileRows[i][1])]);
        }
        specsEl.innerHTML = rows.map(([k, vHtml]) => (
            `<span class="shp-viewer-specs-key">${escapeHtml(k)}</span><span class="shp-viewer-specs-val">${vHtml}</span>`
        )).join('');
    };

    let isScrubbingSlider = false;

    const updateTransportUi = () => {
        const total = Math.max(0, Number(info.frameCount) || 0);
        const visCount = getVisibleFrameCount();
        if (visCount > 0 && currentFrame >= visCount) {
            currentFrame = visCount - 1;
        }
        if (playBtn) {
            playBtn.innerHTML = isPlaying ? ICONS.pause : ICONS.play;
            playBtn.classList.toggle('playing', isPlaying);
            playBtn.disabled = getPlayableCount() <= 1;
            playBtn.setAttribute('aria-label', isPlaying ? t('av_btn_pause') : t('av_btn_play'));
        }
        if (readoutEl) {
            readoutEl.textContent = visCount > 0
                ? t('shp_frame_readout', { current: currentFrame + 1, total: visCount })
                : t('shp_frame_readout', { current: 0, total: 0 });
        }
        if (sliderEl) {
            const maxStr = String(Math.max(0, visCount - 1));
            if (sliderEl.max !== maxStr) sliderEl.max = maxStr;
            if (!isScrubbingSlider) {
                sliderEl.value = String(Math.max(0, Math.min(visCount - 1, currentFrame)));
            }
            sliderEl.disabled = visCount <= 1;
        }
        if (badgeDimsEl) badgeDimsEl.textContent = `${info.width}×${info.height}`;
        if (badgeCountEl) {
            if (isShadowOnlyHalf()) {
                badgeCountEl.textContent = t('shp_shadows_count_info', { count: visCount, total });
            } else if (isCompositeHalf()) {
                badgeCountEl.textContent = t('shp_frames_badge', { count: visCount });
            } else {
                badgeCountEl.textContent = t('shp_frames_badge', { count: total });
            }
        }
        if (thumbTitleEl) {
            thumbTitleEl.textContent = selectedSet.size > 1
                ? t('shp_thumbs_header_sel', { count: visCount, selected: selectedSet.size })
                : t('shp_thumbs_header', { count: visCount });
        }
        if (pasteFramesBtn) {
            pasteFramesBtn.disabled = isReadOnly || !clipSummary;
        }
        updateBboxOverlay();
        updateSpecsGrid();
    };

    const updateThumbSelectionClasses = () => {
        if (!thumbStripEl) return;
        thumbStripEl.querySelectorAll('.shp-thumb-item.active, .shp-thumb-item.selected').forEach((item) => {
            const idx = Number(item.getAttribute('data-frame-idx'));
            if (idx !== currentFrame) item.classList.remove('active');
            if (!selectedSet.has(idx)) item.classList.remove('selected');
        });
        selectedSet.forEach((idx) => {
            const el = thumbStripEl.querySelector(`.shp-thumb-item[data-frame-idx="${idx}"]`);
            if (el) el.classList.add('selected');
        });
        const curEl = thumbStripEl.querySelector(`.shp-thumb-item[data-frame-idx="${currentFrame}"]`);
        if (curEl) curEl.classList.add('active');
    };

    const paintCanvasFromLastRgba = () => {
        if (!canvasEl || !lastRenderedRgba || lastRenderedW <= 0 || lastRenderedH <= 0) return;
        const w = lastRenderedW;
        const h = lastRenderedH;
        if (lastRenderedRgba.length !== w * h * 4) return;
        const ctx2d = canvasEl.getContext('2d');
        if (!ctx2d) return;
        if (!cachedImageData || cachedImageData.width !== w || cachedImageData.height !== h) {
            cachedImageData = ctx2d.createImageData(w, h);
        }
        let frameIdxData = null;
        if (gameGrid !== 'none' && !_shpvUiPrefs.transparentZero) {
            const fIdx = resolveSourceFrameIndex(currentFrame);
            const pairIdx = getPairedShadowIndex(fIdx);
            if (shadowMode === 'shadowOnly') {
                const sIdx = pairIdx !== null ? pairIdx : fIdx;
                const sData = frameIndicesCache.get(sIdx) || null;
                if (sData) frameIdxData = { mainData: null, shadowData: sData };
            } else if (shadowMode === 'composite') {
                const mData = frameIndicesCache.get(fIdx) || null;
                const sData = pairIdx !== null ? (frameIndicesCache.get(pairIdx) || null) : null;
                if (mData || sData) frameIdxData = { mainData: mData, shadowData: sData };
            } else {
                const mData = frameIndicesCache.get(fIdx) || null;
                if (mData) frameIdxData = { mainData: mData, shadowData: null };
            }
        }
        const pal0Rgb = (effectiveRemappedColors && effectiveRemappedColors[0]) || [0, 0, 0];
        _shpvCompositeGridOverlay(
            lastRenderedRgba,
            cachedImageData.data,
            w,
            h,
            gameGrid,
            !!_shpvUiPrefs.transparentZero,
            frameIdxData,
            pal0Rgb,
            shadowMode,
            gameGridW,
            gameGridH
        );
        ctx2d.putImageData(cachedImageData, 0, 0);
    };

    const renderCurrentFrame = async () => {
        if (isStale() || !canvasEl) return;
        const visCount = getVisibleFrameCount();
        if (visCount <= 0) {
            canvasEl.width = 1;
            canvasEl.height = 1;
            if (emptyLabelEl) emptyLabelEl.hidden = false;
            if (canvasWrapEl) canvasWrapEl.hidden = true;
            return;
        }
        if (isRenderingFrame) {
            pendingFrameRender = true;
            return;
        }
        isRenderingFrame = true;
        try {
            do {
                pendingFrameRender = false;
                const displayIdx = Math.max(0, Math.min(getVisibleFrameCount() - 1, currentFrame));
                const frameIdx = resolveSourceFrameIndex(displayIdx);
                const raw = await api.renderShpFrame({
                    sessionId,
                    frameIndex: frameIdx,
                    paletteColorsRgb8: getEffectivePaletteColors(),
                    transparentZero: !!_shpvUiPrefs.transparentZero,
                    remapRgb: getEffectiveRemapRgb(),
                    shadowMode,
                    bgRgba: _shpvUiPrefs.transparentZero ? [0, 0, 0, 0] : _shpvGetBgRgba(_shpvUiPrefs.bgMode)
                });
                if (isStale()) return;
                const decoded = _shpvDecodeBinaryRgba(raw);
                const w = Math.max(1, decoded.width);
                const h = Math.max(1, decoded.height);
                if (canvasEl.width !== w || canvasEl.height !== h) {
                    canvasEl.width = w;
                    canvasEl.height = h;
                    cachedImageData = null;
                }
                if (decoded.rgba.length === w * h * 4) {
                    lastRenderedRgba = new Uint8ClampedArray(decoded.rgba);
                    lastRenderedW = w;
                    lastRenderedH = h;
                    paintCanvasFromLastRgba();
                }
                const frames = Array.isArray(info.frames) ? info.frames : [];
                const fm = frames[frameIdx] || null;
                let isEmptyFrame = false;
                if (isCompositeHalf()) {
                    const pairIdx = getPairedShadowIndex(frameIdx);
                    const sfm = pairIdx !== null ? frames[pairIdx] : null;
                    isEmptyFrame = !!(fm && fm.isEmpty && (!sfm || sfm.isEmpty));
                } else {
                    isEmptyFrame = !!(fm && fm.isEmpty);
                }
                if (emptyLabelEl) emptyLabelEl.hidden = !isEmptyFrame;
                if (canvasWrapEl) canvasWrapEl.hidden = false;
                applyCanvasDisplaySize();
                if ((!isPlaying && !isScrubbingSlider) || (gameGrid !== 'none' && !_shpvUiPrefs.transparentZero)) {
                    ensureFrameIndicesLoaded(displayIdx);
                }
            } while (pendingFrameRender && !isStale());
        } catch (err) {
            if (!isStale()) {
                console.warn('[shp_viewer] renderShpFrame failed:', err);
            }
        } finally {
            isRenderingFrame = false;
        }
    };

    let suppressNextThumbClick = false;
    let isCommittingReorder = false;

    const commitDisplayFrameReorder = async (newDisplayOrder, movedSet) => {
        if (isReadOnly || isCommittingReorder || isStale()) return;
        const visCount = getVisibleFrameCount();
        if (!Array.isArray(newDisplayOrder) || newDisplayOrder.length !== visCount || visCount <= 1) return;
        let isIdentity = true;
        for (let i = 0; i < newDisplayOrder.length; i++) {
            if (newDisplayOrder[i] !== i) {
                isIdentity = false;
                break;
            }
        }
        if (isIdentity) return;

        let fullOrder = newDisplayOrder;
        if (isCompositeHalf()) {
            const half = getShadowHalfCount();
            fullOrder = [
                ...newDisplayOrder,
                ...newDisplayOrder.map((idx) => idx + half)
            ];
        } else if (shadowMode !== 'normal') {
            return;
        }

        isCommittingReorder = true;
        let mutated = false;
        try {
            const updatedInfo = await api.shpEditFrames({
                sessionId,
                op: { kind: 'reorder', newOrder: fullOrder },
                paletteColorsRgb8
            });
            mutated = true;
            const expectedDestGeneration = isMixLocation(pane.location) ? pane.generation : null;
            const saveRes = await api.shpSaveSession({
                sessionId,
                destLocation: cloneLocation(pane.location),
                fileName: entry.name,
                outputFormat: info.format === 'td' ? 'td' : 'ts',
                useCompression: true,
                autoTrim: true,
                autoRadar: true,
                paletteColorsRgb8,
                conflictPolicy: 'overwrite',
                expectedDestGeneration,
                sourcePaneId: pane.id
            });
            if (!(await _shpvHandleSaveResultSwapLocked(saveRes, pane))) {
                await api.shpSessionUndo({ sessionId }).catch(() => {});
                return;
            }
            if (updatedInfo) info = updatedInfo;
            invalidateFrameIndicesCache();

            const nextSelected = new Set();
            let nextCurrent = currentFrame;
            for (let pos = 0; pos < newDisplayOrder.length; pos++) {
                const oldIdx = newDisplayOrder[pos];
                if (movedSet.has(oldIdx)) nextSelected.add(pos);
                if (oldIdx === currentFrame) nextCurrent = pos;
            }
            currentFrame = Math.max(0, Math.min(getVisibleFrameCount() - 1, nextCurrent));
            selectedSet = nextSelected.size > 0 ? nextSelected : new Set([currentFrame]);
            selectionAnchor = currentFrame;

            await _shpvReloadMatchingPanes(pane.location, entry.name);
            if (!isStale()) {
                updateTransportUi();
                renderCurrentFrame();
                rebuildThumbnailStrip();
            }
        } catch (err) {
            if (mutated) {
                await api.shpSessionUndo({ sessionId }).catch(() => {});
            }
            showNotification(err && err.message ? err.message : t('shp_clip_error'), 'error', 4200);
        } finally {
            isCommittingReorder = false;
        }
    };

    const rebuildThumbnailStrip = async () => {
        if (!thumbStripEl || isStale()) return;
        const myGen = ++thumbRenderGen;
        const total = Math.max(0, Number(info.frameCount) || 0);
        const visCount = getVisibleFrameCount();
        const half = _shpvHasShadowHalf(info) ? Math.floor(total / 2) : -1;
        const showDivider = treatSecondHalfAsShadows && shadowMode === 'normal' && half > 0;
        const frames = Array.isArray(info.frames) ? info.frames : [];

        const htmlParts = [];
        for (let i = 0; i < visCount; i++) {
            if (showDivider && i === half) {
                htmlParts.push(`<div class="shp-thumb-shadow-divider">${escapeHtml(t('shp_shadow_divider'))}</div>`);
            }
            const srcIdx = resolveSourceFrameIndex(i);
            const fm = frames[srcIdx];
            const sfm = isCompositeHalf() && half > 0 ? frames[srcIdx + half] : null;
            const isShadow = isShadowOnlyHalf() || (showDivider && i >= half);
            const isEmpty = isCompositeHalf()
                ? !!(fm && fm.isEmpty && (!sfm || sfm.isEmpty))
                : !!(fm && fm.isEmpty);
            const cls = [
                'shp-thumb-item',
                i === currentFrame ? 'active' : '',
                selectedSet.has(i) ? 'selected' : '',
                isShadow ? 'is-shadow' : '',
                isEmpty ? 'is-empty' : ''
            ].filter(Boolean).join(' ');
            htmlParts.push(
                `<div class="${cls}" data-frame-idx="${i}"><canvas class="shp-thumb-canvas" data-thumb-canvas="${i}" width="48" height="48"></canvas><span class="shp-thumb-idx">${i + 1}</span></div>`
            );
        }
        thumbStripEl.innerHTML = htmlParts.join('');

        thumbStripEl.querySelectorAll('.shp-thumb-item').forEach((item) => {
            item.addEventListener('click', (e) => {
                if (suppressNextThumbClick) {
                    suppressNextThumbClick = false;
                    return;
                }
                const idx = Number(item.getAttribute('data-frame-idx'));
                if (!Number.isInteger(idx) || idx < 0 || idx >= getVisibleFrameCount()) return;
                stopPlayback(false);
                if (e.shiftKey) {
                    const a = Math.min(selectionAnchor, idx);
                    const b = Math.max(selectionAnchor, idx);
                    if (!e.ctrlKey && !e.metaKey) selectedSet.clear();
                    for (let k = a; k <= b; k++) selectedSet.add(k);
                } else if (e.ctrlKey || e.metaKey) {
                    if (selectedSet.has(idx) && selectedSet.size > 1) {
                        selectedSet.delete(idx);
                    } else {
                        selectedSet.add(idx);
                    }
                    selectionAnchor = idx;
                } else {
                    selectedSet.clear();
                    selectedSet.add(idx);
                    selectionAnchor = idx;
                }
                currentFrame = idx;
                updateThumbSelectionClasses();
                updateTransportUi();
                renderCurrentFrame();
            });
        });

        if (!_shpvUiPrefs.thumbsExpanded || visCount === 0) return;

        const dpr = getDevicePixelRatio();
        const boxCssW = 48;
        const boxCssH = 40;
        const maxThumbPhysW = Math.min(128, Math.max(16, Math.round(boxCssW * dpr)));
        const maxThumbPhysH = Math.min(128, Math.max(16, Math.round(boxCssH * dpr)));
        const reqThumbSize = Math.min(128, Math.max(48, Math.max(maxThumbPhysW, maxThumbPhysH)));

        for (let start = 0; start < visCount; start += _SHPV_THUMB_BATCH_SIZE) {
            if (isStale() || myGen !== thumbRenderGen || !_shpvUiPrefs.thumbsExpanded) return;
            const count = Math.min(_SHPV_THUMB_BATCH_SIZE, visCount - start);
            const apiStartIndex = isShadowOnlyHalf() && half > 0 ? half + start : start;
            try {
                const raw = await api.renderShpThumbnails({
                    sessionId,
                    startIndex: apiStartIndex,
                    count,
                    thumbSize: reqThumbSize,
                    paletteColorsRgb8: getEffectivePaletteColors(),
                    transparentZero: !!_shpvUiPrefs.transparentZero,
                    remapRgb: getEffectiveRemapRgb(),
                    shadowMode
                });
                if (isStale() || myGen !== thumbRenderGen) return;
                const thumbs = _shpvDecodeBinaryThumbnails(raw);
                for (let j = 0; j < thumbs.length; j++) {
                    const th = thumbs[j];
                    const displayIdx = isShadowOnlyHalf() && half > 0 ? (th.frameIndex - half) : th.frameIndex;
                    const cEl = thumbStripEl.querySelector(`[data-thumb-canvas="${displayIdx}"]`);
                    if (!cEl || th.width <= 0 || th.height <= 0) continue;
                    cEl.width = maxThumbPhysW;
                    cEl.height = maxThumbPhysH;
                    cEl.style.width = `${maxThumbPhysW / dpr}px`;
                    cEl.style.height = `${maxThumbPhysH / dpr}px`;
                    const c2d = cEl.getContext('2d');
                    if (c2d && th.rgba.length === th.width * th.height * 4) {
                        c2d.clearRect(0, 0, maxThumbPhysW, maxThumbPhysH);
                        const imgData = new ImageData(new Uint8ClampedArray(th.rgba), th.width, th.height);
                        if (th.width <= maxThumbPhysW && th.height <= maxThumbPhysH) {
                            const dx = Math.floor((maxThumbPhysW - th.width) / 2);
                            const dy = Math.floor((maxThumbPhysH - th.height) / 2);
                            c2d.putImageData(imgData, dx, dy);
                        } else {
                            const fitS = Math.min(1, maxThumbPhysW / th.width, maxThumbPhysH / th.height);
                            const drawW = Math.max(1, Math.round(th.width * fitS));
                            const drawH = Math.max(1, Math.round(th.height * fitS));
                            const dx = Math.floor((maxThumbPhysW - drawW) / 2);
                            const dy = Math.floor((maxThumbPhysH - drawH) / 2);
                            const off = document.createElement('canvas');
                            off.width = th.width;
                            off.height = th.height;
                            const og = off.getContext('2d');
                            if (og) {
                                og.putImageData(imgData, 0, 0);
                                c2d.imageSmoothingEnabled = false;
                                c2d.drawImage(off, 0, 0, th.width, th.height, dx, dy, drawW, drawH);
                            }
                        }
                    }
                    snapElementToPixel(cEl);
                }
            } catch (err) {
                console.warn('[shp_viewer] renderShpThumbnails warning:', err);
                break;
            }
            await new Promise((r) => setTimeout(r, 0));
        }
    };

    const stopPlayback = (rewind = false) => {
        isPlaying = false;
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        if (rewind) {
            currentFrame = 0;
            selectedSet = new Set([0]);
            selectionAnchor = 0;
            updateThumbSelectionClasses();
            renderCurrentFrame();
        } else {
            ensureFrameIndicesLoaded(currentFrame);
        }
        updateTransportUi();
    };

    const tickPlayback = (nowMs) => {
        if (isStale() || !isPlaying) {
            rafId = null;
            return;
        }
        const playable = getPlayableCount();
        if (playable <= 1) {
            stopPlayback(false);
            return;
        }
        const intervalMs = 1000 / Math.max(1, Number(_shpvUiPrefs.fps) || 15);
        if (nowMs - lastTickMs >= intervalMs) {
            const steps = Math.max(1, Math.floor((nowMs - lastTickMs) / intervalMs));
            lastTickMs += steps * intervalMs;
            let next = currentFrame + steps;
            if (next >= playable) {
                if (_shpvUiPrefs.loop) {
                    next = next % playable;
                } else {
                    currentFrame = playable - 1;
                    updateThumbSelectionClasses();
                    updateTransportUi();
                    renderCurrentFrame();
                    stopPlayback(false);
                    return;
                }
            }
            currentFrame = next;
            updateThumbSelectionClasses();
            updateTransportUi();
            renderCurrentFrame();
        }
        rafId = requestAnimationFrame(tickPlayback);
    };

    const togglePlayback = () => {
        if (isPlaying) {
            stopPlayback(false);
            return;
        }
        const playable = getPlayableCount();
        if (playable <= 1) return;
        if (currentFrame >= playable - 1 && !_shpvUiPrefs.loop) {
            currentFrame = 0;
        }
        isPlaying = true;
        lastTickMs = performance.now();
        updateTransportUi();
        rafId = requestAnimationFrame(tickPlayback);
    };

    const stepFrame = (delta) => {
        const limit = getVisibleFrameCount();
        if (limit <= 1) return;
        stopPlayback(false);
        currentFrame = ((currentFrame + delta) % limit + limit) % limit;
        selectedSet = new Set([currentFrame]);
        selectionAnchor = currentFrame;
        updateThumbSelectionClasses();
        updateTransportUi();
        renderCurrentFrame();
    };

    const applyCommittedPalette = async (palSource) => {
        activePalette = palSource;
        hoverPaletteColors = null;
        hoverPaletteName = null;
        hoverPaletteSource = null;
        if (palLabelEl) {
            palLabelEl.textContent = palSource ? palSource.name : t('shp_pal_grayscale');
        }
        paletteColorsRgb8 = await _shpvLoadPaletteColors(palSource);
        if (isStale()) return;
        if (!_shpvPaletteHasRemapRamp(paletteColorsRgb8) && activeRemapId !== 'original') {
            activeRemapId = 'original';
            syncRemapSwatchButtons();
        }
        syncPaletteGridColors();
        updateSpecsGrid();
        renderCurrentFrame();
        rebuildThumbnailStrip();
    };

    const applyAutoHintPalette = async () => {
        const picked = _shpvSelectAutoPalette(_shpvDiscoveredPalettes, info.suggestedPaletteHint, pane, entry.name);
        if (!picked) return;
        const curKey = activePalette ? _shpvTargetKey(activePalette.target) : '';
        if (_shpvTargetKey(picked.target) === curKey) return;
        await applyCommittedPalette(picked);
    };

    const previewHoverPalette = async (palSource) => {
        const colors = await _shpvLoadPaletteColors(palSource);
        if (isStale()) return;
        hoverPaletteColors = colors;
        hoverPaletteName = palSource ? palSource.name : null;
        hoverPaletteSource = palSource || null;
        syncPaletteGridColors();
        renderCurrentFrame();
    };

    const revertHoverPalette = () => {
        if (!hoverPaletteColors) return;
        hoverPaletteColors = null;
        hoverPaletteName = null;
        hoverPaletteSource = null;
        syncPaletteGridColors();
        renderCurrentFrame();
    };

    const cyclePalette = async (delta) => {
        if (_shpvDiscoveredPalettes.length === 0) {
            await _shpvDiscoverPalettesForPane(pane);
        }
        if (isStale()) return;
        const pool = embeddedPal ? [embeddedPal, ..._shpvDiscoveredPalettes] : _shpvDiscoveredPalettes;
        if (pool.length === 0) {
            showNotification(t('mv_cycle_no_palettes'), 'info', 2500);
            return;
        }
        const palMatchKey = (p) => (p && p.originKind === 'embedded' ? '__wsa_embedded__' : _shpvTargetKey(p && p.target));
        const curKey = activePalette ? palMatchKey(activePalette) : '';
        let idx = pool.findIndex((p) => palMatchKey(p) === curKey);
        idx = idx < 0 ? 0 : ((idx + delta) % pool.length + pool.length) % pool.length;
        const nextPal = pool[idx];
        if (!rec.isPip && nextPal.originKind !== 'embedded') {
            _shpvRememberUserPalette(pane, nextPal);
            const tab = getActiveTab();
            if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
                tab.pinnedPalette = nextPal;
            }
        }
        await applyCommittedPalette(nextPal);
    };

    const ctxObj = {
        pane,
        entry,
        isPip: rec.isPip,
        targetKey,
        sessionId,
        getInfo: () => info,
        getCurrentFrame: () => currentFrame,
        getSelectedSet: () => selectedSet,
        getEmbeddedPalette: () => embeddedPal,
        getActivePalette: () => activePalette,
        getPaletteColors: () => paletteColorsRgb8,
        getRemapRgb: () => _shpvGetRemapRgb(activeRemapId),
        getTreatSecondHalfAsShadows: () => treatSecondHalfAsShadows,
        applyPalette: applyCommittedPalette,
        applyAutoHintPalette,
        previewHoverPalette,
        revertHoverPalette,
        openPalettePopover: () => _shpvOpenPalettePopover(palBtn, ctxObj),
        cyclePalette,
        togglePlayback,
        stepFrame
    };

    const snapShpThumbs = () => {
        if (!thumbStripEl) return;
        thumbStripEl.querySelectorAll('canvas[data-thumb-canvas]').forEach(snapElementToPixel);
    };

    const resizeObserver = typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (isStale()) return;
            if (_shpvUiPrefs.zoom === 'fit') {
                applyCanvasDisplaySize();
            } else {
                if (stagePanCtrl) stagePanCtrl.syncPannable();
                snapElementToPixel(canvasWrapEl || canvasEl);
            }
            snapShpThumbs();
        })
        : null;
    if (resizeObserver && stageEl) {
        resizeObserver.observe(stageEl);
    }

    const unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (isStale()) return;
        if (dprChanged) {
            applyCanvasDisplaySize('preserve');
            if (_shpvUiPrefs.thumbsExpanded) {
                renderThumbStrip();
            }
        } else {
            snapElementToPixel(canvasWrapEl || canvasEl);
            snapShpThumbs();
        }
    });

    let thumbDragState = null;

    const clearThumbDropIndicators = () => {
        if (!thumbStripEl) return;
        thumbStripEl.classList.remove('is-dragging-thumbs');
        thumbStripEl.querySelectorAll('.shp-thumb-item.is-drop-before, .shp-thumb-item.is-drop-after, .shp-thumb-item.is-drag-source').forEach((el) => {
            el.classList.remove('is-drop-before', 'is-drop-after', 'is-drag-source');
        });
    };

    const detachThumbDragListeners = () => {
        window.removeEventListener('pointermove', onThumbPointerMove);
        window.removeEventListener('pointerup', onThumbPointerEnd);
        window.removeEventListener('pointercancel', onThumbPointerCancel);
        window.removeEventListener('blur', onThumbPointerCancel);
    };

    const onThumbPointerMove = (e) => {
        if (!thumbDragState || e.pointerId !== thumbDragState.pointerId) return;
        const dx = e.clientX - thumbDragState.startX;
        const dy = e.clientY - thumbDragState.startY;
        if (!thumbDragState.moved) {
            if ((dx * dx + dy * dy) < 25) return;
            thumbDragState.moved = true;
            if (!selectedSet.has(thumbDragState.originIdx)) {
                selectedSet = new Set([thumbDragState.originIdx]);
                selectionAnchor = thumbDragState.originIdx;
                currentFrame = thumbDragState.originIdx;
                updateThumbSelectionClasses();
                updateTransportUi();
            }
            if (thumbStripEl) {
                thumbStripEl.classList.add('is-dragging-thumbs');
                selectedSet.forEach((idx) => {
                    const srcEl = thumbStripEl.querySelector(`.shp-thumb-item[data-frame-idx="${idx}"]`);
                    if (srcEl) srcEl.classList.add('is-drag-source');
                });
            }
        }
        e.preventDefault();
        if (!thumbStripEl) return;
        thumbStripEl.querySelectorAll('.shp-thumb-item.is-drop-before, .shp-thumb-item.is-drop-after').forEach((el) => {
            el.classList.remove('is-drop-before', 'is-drop-after');
        });
        const under = document.elementFromPoint(e.clientX, e.clientY);
        const targetItem = under && under.closest ? under.closest('.shp-thumb-item') : null;
        if (!targetItem || !thumbStripEl.contains(targetItem)) {
            thumbDragState.targetIdx = null;
            return;
        }
        const tIdx = Number(targetItem.getAttribute('data-frame-idx'));
        if (!Number.isInteger(tIdx) || tIdx < 0 || tIdx >= getVisibleFrameCount()) {
            thumbDragState.targetIdx = null;
            return;
        }
        const rect = targetItem.getBoundingClientRect();
        const placeAfter = e.clientX > (rect.left + rect.width / 2);
        thumbDragState.targetIdx = tIdx;
        thumbDragState.placeAfter = placeAfter;
        targetItem.classList.add(placeAfter ? 'is-drop-after' : 'is-drop-before');
    };

    const onThumbPointerCancel = () => {
        if (!thumbDragState) return;
        const wasMoved = thumbDragState.moved;
        thumbDragState = null;
        detachThumbDragListeners();
        clearThumbDropIndicators();
        if (wasMoved) {
            suppressNextThumbClick = true;
            setTimeout(() => { suppressNextThumbClick = false; }, 0);
        }
    };

    const onThumbPointerEnd = (e) => {
        if (!thumbDragState || (e && e.pointerId !== undefined && e.pointerId !== thumbDragState.pointerId)) return;
        const st = thumbDragState;
        thumbDragState = null;
        detachThumbDragListeners();
        clearThumbDropIndicators();
        if (!st.moved) return;
        suppressNextThumbClick = true;
        setTimeout(() => { suppressNextThumbClick = false; }, 0);
        if (st.targetIdx === null || st.targetIdx === undefined) return;
        const visCount = getVisibleFrameCount();
        const moving = Array.from(selectedSet)
            .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < visCount)
            .sort((a, b) => a - b);
        if (moving.length === 0) return;
        const movingSet = new Set(moving);
        if (movingSet.has(st.targetIdx)) return;

        const remaining = [];
        for (let i = 0; i < visCount; i++) {
            if (!movingSet.has(i)) remaining.push(i);
        }
        const anchorPos = remaining.indexOf(st.targetIdx);
        if (anchorPos < 0) return;
        const insertPos = st.placeAfter ? anchorPos + 1 : anchorPos;
        const newDisplayOrder = [
            ...remaining.slice(0, insertPos),
            ...moving,
            ...remaining.slice(insertPos)
        ];
        commitDisplayFrameReorder(newDisplayOrder, movingSet);
    };

    const onShpZoomKeyDown = (e) => {
        if (isStale() || (!e.ctrlKey && !e.metaKey) || e.altKey) return;
        const isPipHostActive = Boolean(rec.isPip && document.body && document.body.classList.contains('ame-pip-host'));
        if (!isPipHostActive && (!isActiveShpViewer() || _shpvGetDockedCtx() !== ctxObj)) return;
        const tag = document.activeElement && document.activeElement.tagName
            ? document.activeElement.tagName.toLowerCase()
            : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        if (document.querySelector('.modal-overlay')) return;
        if (e.key === '0') {
            e.preventDefault();
            setFitZoom('center');
        } else if (e.key === '1') {
            e.preventDefault();
            setManualZoomPct(100, 'preserve');
        }
    };
    window.addEventListener('keydown', onShpZoomKeyDown);

    rec.ctx = ctxObj;
    rec.cleanup = () => {
        isPlaying = false;
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
        thumbRenderGen += 1;
        detachThumbDragListeners();
        thumbDragState = null;
        window.removeEventListener('keydown', onShpZoomKeyDown);
        if (stagePanCtrl) {
            try { stagePanCtrl.cleanup(); } catch (_) {}
            stagePanCtrl = null;
        }
        if (resizeObserver) {
            try { resizeObserver.disconnect(); } catch (_) {}
        }
        if (typeof unsubDpr === 'function') {
            try { unsubDpr(); } catch (_) {}
        }
        if (_shpvPopoverOwnerCtx === ctxObj) {
            _shpvClosePalettePopover(false);
        }
        closeSessionOnce();
        rec.ctx = null;
    };

    // Wire toolbar controls
    if (palPrevBtn) {
        palPrevBtn.addEventListener('click', () => cyclePalette(-1));
    }
    if (palBtn) {
        palBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _shpvOpenPalettePopover(palBtn, ctxObj);
        });
    }
    if (palNextBtn) {
        palNextBtn.addEventListener('click', () => cyclePalette(1));
    }
    if (palPinBtn) {
        palPinBtn.addEventListener('click', () => {
            const tab = getActiveTab();
            if (!tab || tab.kind !== 'explorer') return;
            if (tab.pinnedPalette) {
                tab.pinnedPalette = null;
                showNotification(t('mv_pal_unpinned'), 'info', 2200);
            } else if (activePalette && activePalette.target) {
                tab.pinnedPalette = activePalette;
                if (!rec.isPip) _shpvRememberUserPalette(pane, activePalette);
                showNotification(t('mv_pal_pinned', { name: activePalette.name }), 'success', 2400);
            } else {
                _shpvOpenPalettePopover(palBtn, ctxObj);
                return;
            }
            syncPalettePill();
        });
    }
    const applyCustomGridDims = () => {
        if (gridWInp) {
            gameGridW = _shpvClampGridDim(gridWInp.value, gameGridW, 4, 4096);
        }
        if (gridHInp) {
            gameGridH = _shpvClampGridDim(gridHInp.value, gameGridH, 2, 2048);
        }
        _shpvUiPrefs.gameGridW = gameGridW;
        _shpvUiPrefs.gameGridH = gameGridH;
        if (gridCustomOpt) {
            gridCustomOpt.textContent = t('shp_grid_custom', { w: gameGridW, h: gameGridH });
        }
        saveDialogPref('shpViewer', { gameGrid, gameGridW, gameGridH });
        if (gameGrid === 'custom') {
            paintCanvasFromLastRgba();
            if (!_shpvUiPrefs.transparentZero) {
                ensureFrameIndicesLoaded(currentFrame);
            }
        }
    };
    if (gridSel) {
        gridSel.addEventListener('change', () => {
            const val = gridSel.value;
            gameGrid = (val === 'ts' || val === 'ra2' || val === 'custom') ? val : 'none';
            _shpvUiPrefs.gameGrid = gameGrid;
            if (gridCustomWrap) {
                gridCustomWrap.hidden = gameGrid !== 'custom';
            }
            saveDialogPref('shpViewer', { gameGrid, gameGridW, gameGridH });
            paintCanvasFromLastRgba();
            if (gameGrid !== 'none' && !_shpvUiPrefs.transparentZero) {
                ensureFrameIndicesLoaded(currentFrame);
            }
        });
    }
    if (gridWInp) {
        gridWInp.addEventListener('input', applyCustomGridDims);
        gridWInp.addEventListener('change', () => {
            applyCustomGridDims();
            gridWInp.value = String(gameGridW);
        });
    }
    if (gridHInp) {
        gridHInp.addEventListener('input', applyCustomGridDims);
        gridHInp.addEventListener('change', () => {
            applyCustomGridDims();
            gridHInp.value = String(gameGridH);
        });
    }
    if (bgBtn && stageEl) {
        bgBtn.addEventListener('click', () => {
            const i = _SHPV_BG_MODES.indexOf(_shpvUiPrefs.bgMode);
            const next = _SHPV_BG_MODES[(i + 1) % _SHPV_BG_MODES.length];
            stageEl.classList.remove(`bg-${_shpvUiPrefs.bgMode}`);
            _shpvUiPrefs.bgMode = next;
            stageEl.classList.add(`bg-${next}`);
            bgBtn.setAttribute('data-bg-mode', next);
            _shpvPersistUiPrefs();
            if (!_shpvUiPrefs.transparentZero) {
                renderCurrentFrame();
            }
        });
    }
    if (trans0Btn) {
        trans0Btn.addEventListener('click', () => {
            _shpvUiPrefs.transparentZero = !_shpvUiPrefs.transparentZero;
            trans0Btn.classList.toggle('btn-accent', _shpvUiPrefs.transparentZero);
            _shpvPersistUiPrefs();
            syncPaletteGridColors();
            renderCurrentFrame();
            rebuildThumbnailStrip();
        });
    }
    if (bboxBtn) {
        bboxBtn.addEventListener('click', () => {
            _shpvUiPrefs.showBbox = !_shpvUiPrefs.showBbox;
            bboxBtn.classList.toggle('btn-accent', _shpvUiPrefs.showBbox);
            _shpvPersistUiPrefs();
            updateBboxOverlay();
        });
    }
    if (canvasEl) {
        canvasEl.addEventListener('mouseenter', () => {
            if (!isPlaying) ensureFrameIndicesLoaded(currentFrame);
        });
        canvasEl.addEventListener('mousemove', (e) => {
            if (stagePanCtrl && stagePanCtrl.isDragging()) return;
            const rect = canvasEl.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const cw = Math.max(1, Number(info.width) || canvasEl.width || 1);
            const ch = Math.max(1, Number(info.height) || canvasEl.height || 1);
            const px = Math.max(0, Math.min(cw - 1, Math.floor(((e.clientX - rect.left) / rect.width) * cw)));
            const py = Math.max(0, Math.min(ch - 1, Math.floor(((e.clientY - rect.top) / rect.height) * ch)));
            lastCanvasHover = { x: px, y: py };
            updateEyedropperAt(px, py);
        });
        canvasEl.addEventListener('mouseleave', () => {
            lastCanvasHover = null;
            resetEyedropperIdle();
        });
    }
    const toggleThumbs = () => {
        _shpvUiPrefs.thumbsExpanded = !_shpvUiPrefs.thumbsExpanded;
        if (thumbStripEl) thumbStripEl.classList.toggle('collapsed', !_shpvUiPrefs.thumbsExpanded);
        if (thumbsBtn) thumbsBtn.classList.toggle('btn-accent', _shpvUiPrefs.thumbsExpanded);
        if (thumbChevEl) thumbChevEl.textContent = _shpvUiPrefs.thumbsExpanded ? '▾' : '▸';
        _shpvPersistUiPrefs();
        if (_shpvUiPrefs.thumbsExpanded) {
            rebuildThumbnailStrip();
        }
    };
    if (thumbsBtn) thumbsBtn.addEventListener('click', toggleThumbs);
    if (thumbToggleBtn) thumbToggleBtn.addEventListener('click', toggleThumbs);

    if (stageEl) {
        stagePanCtrl = _shpvAttachStagePanAndWheel(stageEl, {
            onZoomStep: (dir) => {
                const basePct = Math.round(lastDisplayedScale * 100);
                const stepped = dir > 0
                    ? (Math.floor(basePct / _SHPV_ZOOM_STEP_PCT) + 1) * _SHPV_ZOOM_STEP_PCT
                    : (Math.ceil(basePct / _SHPV_ZOOM_STEP_PCT) - 1) * _SHPV_ZOOM_STEP_PCT;
                setManualZoomPct(stepped, 'preserve');
            }
        });
    }
    if (playBtn) playBtn.addEventListener('click', togglePlayback);
    if (stopBtn) stopBtn.addEventListener('click', () => stopPlayback(true));
    if (prevBtn) prevBtn.addEventListener('click', () => stepFrame(-1));
    if (nextBtn) nextBtn.addEventListener('click', () => stepFrame(1));
    if (loopBtn) {
        loopBtn.addEventListener('click', () => {
            _shpvUiPrefs.loop = !_shpvUiPrefs.loop;
            loopBtn.classList.toggle('active', _shpvUiPrefs.loop);
            _shpvPersistUiPrefs();
        });
    }
    if (fpsSel) {
        fpsSel.addEventListener('change', () => {
            _shpvUiPrefs.fps = Math.max(1, Number(fpsSel.value) || 15);
            _shpvPersistUiPrefs();
            lastTickMs = performance.now();
        });
    }
    if (sliderEl) {
        const applySliderFrame = (commit) => {
            const visCount = getVisibleFrameCount();
            if (visCount <= 0) return;
            const rawVal = Number(sliderEl.value);
            const idx = Number.isFinite(rawVal)
                ? Math.max(0, Math.min(visCount - 1, Math.round(rawVal)))
                : currentFrame;
            currentFrame = idx;
            selectedSet = new Set([idx]);
            selectionAnchor = idx;
            if (isPlaying) {
                stopPlayback(false);
            }
            if (commit || !isScrubbingSlider) {
                updateThumbSelectionClasses();
                ensureFrameIndicesLoaded(idx);
            }
            updateTransportUi();
            renderCurrentFrame();
        };
        const finishScrub = () => {
            if (!isScrubbingSlider) return;
            isScrubbingSlider = false;
            applySliderFrame(true);
        };
        sliderEl.addEventListener('pointerdown', () => {
            isScrubbingSlider = true;
        });
        sliderEl.addEventListener('input', () => {
            applySliderFrame(false);
        });
        sliderEl.addEventListener('change', () => {
            isScrubbingSlider = false;
            applySliderFrame(true);
        });
        sliderEl.addEventListener('pointerup', finishScrub);
        sliderEl.addEventListener('pointercancel', finishScrub);
        sliderEl.addEventListener('keydown', (e) => {
            if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                e.stopPropagation();
            }
        });
    }

    mountEl.querySelectorAll('[data-shp-remap]').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeRemapId = btn.getAttribute('data-shp-remap') || 'original';
            _shpvUiPrefs.remapId = activeRemapId;
            syncRemapSwatchButtons();
            _shpvPersistUiPrefs();
            syncPaletteGridColors();
            renderCurrentFrame();
            rebuildThumbnailStrip();
        });
    });

    if (shadowHalfBtn) {
        shadowHalfBtn.addEventListener('click', () => {
            if (!_shpvHasShadowHalf(info)) return;
            const prevMode = shadowMode;
            const half = getShadowHalfCount();
            const total = Math.max(0, Number(info.frameCount) || 0);
            if (!treatSecondHalfAsShadows) {
                treatSecondHalfAsShadows = true;
                shadowMode = 'normal';
                syncShadowUi();
                updateTransportUi();
                rebuildThumbnailStrip();
                return;
            }
            treatSecondHalfAsShadows = false;
            shadowMode = 'normal';
            if (prevMode === 'shadowOnly' && half > 0) {
                currentFrame = Math.min(total - 1, currentFrame + half);
                const mapped = new Set();
                selectedSet.forEach((idx) => {
                    const m = Math.min(total - 1, idx + half);
                    if (m >= 0 && m < total) mapped.add(m);
                });
                selectedSet = mapped.size > 0 ? mapped : new Set([currentFrame]);
                selectionAnchor = currentFrame;
            }
            const visCount = getVisibleFrameCount();
            if (visCount > 0) {
                currentFrame = Math.max(0, Math.min(visCount - 1, currentFrame));
                const clampedSel = new Set();
                selectedSet.forEach((idx) => {
                    if (idx >= 0 && idx < visCount) clampedSel.add(idx);
                });
                selectedSet = clampedSel.size > 0 ? clampedSel : new Set([currentFrame]);
                selectionAnchor = Math.max(0, Math.min(visCount - 1, selectionAnchor));
            }
            syncShadowUi();
            updateTransportUi();
            renderCurrentFrame();
            if (!isPlaying) ensureFrameIndicesLoaded(currentFrame);
            rebuildThumbnailStrip();
        });
    }

    mountEl.querySelectorAll('[data-shp-shadow]').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (!treatSecondHalfAsShadows || !_shpvHasShadowHalf(info)) return;
            const nextMode = btn.getAttribute('data-shp-shadow') || 'normal';
            if (nextMode === shadowMode) return;
            const prevMode = shadowMode;
            const half = getShadowHalfCount();
            const total = Math.max(0, Number(info.frameCount) || 0);
            shadowMode = nextMode;
            _shpvUiPrefs.shadowMode = nextMode;
            syncShadowUi();
            _shpvPersistUiPrefs();

            const visCount = getVisibleFrameCount();
            if (half > 0) {
                if (prevMode === 'normal' && (nextMode === 'composite' || nextMode === 'shadowOnly')) {
                    if (currentFrame >= half) {
                        currentFrame = currentFrame - half;
                    }
                    const mapped = new Set();
                    selectedSet.forEach((idx) => {
                        const m = idx >= half ? idx - half : idx;
                        if (m >= 0 && m < visCount) mapped.add(m);
                    });
                    selectedSet = mapped.size > 0 ? mapped : new Set([currentFrame]);
                } else if (prevMode === 'shadowOnly' && nextMode === 'normal') {
                    currentFrame = Math.min(total - 1, currentFrame + half);
                    const mapped = new Set();
                    selectedSet.forEach((idx) => {
                        const m = Math.min(total - 1, idx + half);
                        if (m >= 0 && m < total) mapped.add(m);
                    });
                    selectedSet = mapped.size > 0 ? mapped : new Set([currentFrame]);
                }
            }
            if (visCount > 0) {
                currentFrame = Math.max(0, Math.min(visCount - 1, currentFrame));
                const clampedSel = new Set();
                selectedSet.forEach((idx) => {
                    if (idx >= 0 && idx < visCount) clampedSel.add(idx);
                });
                selectedSet = clampedSel.size > 0 ? clampedSel : new Set([currentFrame]);
                selectionAnchor = Math.max(0, Math.min(visCount - 1, selectionAnchor));
            }
            updateTransportUi();
            renderCurrentFrame();
            if (!isPlaying) ensureFrameIndicesLoaded(currentFrame);
            rebuildThumbnailStrip();
        });
    });

    // Quick Action Buttons
    if (editBtn) {
        editBtn.addEventListener('click', async () => {
            if (isReadOnly) return;
            stopPlayback(false);
            await openShpEditorDialog({
                pane,
                entry,
                paletteColorsRgb8,
                palettes: _shpvDiscoveredPalettes,
                activePalette,
                treatSecondHalfAsShadows,
                onSaved: async (savedInfo) => {
                    const destLoc = (savedInfo && savedInfo.destLocation) || pane.location;
                    const savedName = (savedInfo && savedInfo.savedName) || entry.name;
                    await _shpvReloadMatchingPanes(destLoc, savedName);
                    renderInspectorSlot(pane, true);
                },
                onExported: async (exportInfo) => {
                    const destLoc = (exportInfo && exportInfo.destLocation) || pane.location;
                    const keepSel = locationsEqual(destLoc, pane.location)
                        ? entry.name
                        : ((exportInfo && exportInfo.savedName) || null);
                    await _shpvReloadMatchingPanes(destLoc, keepSel);
                }
            });
            // Refresh clipboard button state in case user copied inside the modal editor
            if (!isStale()) {
                clipSummary = await api.shpClipboardInfo().catch(() => null);
                updateTransportUi();
            }
        });
    }

    const getSourceSelectedSet = () => {
        const out = new Set();
        const visCount = getVisibleFrameCount();
        selectedSet.forEach((idx) => {
            if (idx >= 0 && idx < visCount) out.add(resolveSourceFrameIndex(idx));
        });
        if (out.size === 0 && info.frameCount > 0) {
            out.add(resolveSourceFrameIndex(currentFrame));
        }
        return out;
    };

    const runCopyFrames = async () => {
        const visCount = getVisibleFrameCount();
        const displayIndices = Array.from(selectedSet)
            .filter((x) => x >= 0 && x < visCount)
            .sort((a, b) => a - b);
        const chosenDisplay = displayIndices.length > 0 ? displayIndices : [Math.max(0, Math.min(visCount - 1, currentFrame))];
        const finalIdx = chosenDisplay.map((i) => resolveSourceFrameIndex(i));
        const half = getShadowHalfCount();
        const includePairedShadows = !!(
            treatSecondHalfAsShadows &&
            !isShadowOnlyHalf() &&
            half > 0 &&
            finalIdx.every((i) => i < half)
        );
        try {
            clipSummary = await api.shpClipboardCopy({
                sessionId,
                frameIndices: finalIdx,
                includePairedShadows,
                sourcePaletteRgb8: paletteColorsRgb8,
                sourceName: entry.name
            });
            updateTransportUi();
            showNotification(t('shp_clip_copied', { count: finalIdx.length }), 'success', 2800);
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_clip_error'), 'error', 4200);
        }
    };

    const runPasteFrames = async () => {
        if (isReadOnly) return;
        const latestClip = await api.shpClipboardInfo().catch(() => null);
        clipSummary = latestClip;
        if (!latestClip) {
            updateTransportUi();
            showNotification(t('shp_clip_empty'), 'info', 2600);
            return;
        }
        const sourceInsertAt = resolveSourceFrameIndex(currentFrame);
        const dlgRes = await showShpPasteOptionsDialog({
            clipSummary: latestClip,
            targetInfo: info,
            currentFrame: sourceInsertAt
        });
        if (!dlgRes || isStale()) return;

        let pasted = false;
        try {
            const updatedInfo = await api.shpClipboardPaste({
                sessionId,
                insertAt: sourceInsertAt,
                mode: dlgRes.mode || 'insertAfter',
                fitMode: dlgRes.fitMode || 'center',
                resizeAlg: dlgRes.resizeAlg || 'nearest',
                paletteMode: dlgRes.paletteMode || 'directIndex',
                targetPaletteRgb8: paletteColorsRgb8,
                protectRemapBand: dlgRes.protectRemapBand !== false,
                pastePairedShadows: !!dlgRes.pastePairedShadows
            });
            pasted = true;
            const expectedDestGeneration = isMixLocation(pane.location) ? pane.generation : null;
            const saveRes = await api.shpSaveSession({
                sessionId,
                destLocation: cloneLocation(pane.location),
                fileName: entry.name,
                outputFormat: info.format === 'td' ? 'td' : 'ts',
                useCompression: true,
                autoTrim: true,
                autoRadar: true,
                paletteColorsRgb8,
                conflictPolicy: 'overwrite',
                expectedDestGeneration,
                sourcePaneId: pane.id
            });
            if (!(await _shpvHandleSaveResultSwapLocked(saveRes, pane))) {
                await api.shpSessionUndo({ sessionId }).catch(() => {});
                return;
            }
            if (updatedInfo) info = updatedInfo;
            invalidateFrameIndicesCache();
            await _shpvReloadMatchingPanes(pane.location, entry.name);
            showNotification(t('shp_clip_pasted_saved', { count: latestClip.frameCount }), 'success', 3400);
            if (!isStale()) {
                syncShadowUi();
                const maxVis = Math.max(0, getVisibleFrameCount() - 1);
                currentFrame = Math.min(currentFrame, maxVis);
                selectedSet = new Set([currentFrame]);
                selectionAnchor = currentFrame;
                updateTransportUi();
                renderCurrentFrame();
                rebuildThumbnailStrip();
            }
        } catch (err) {
            if (pasted) {
                await api.shpSessionUndo({ sessionId }).catch(() => {});
            }
            showNotification(err && err.message ? err.message : t('shp_clip_error'), 'error', 4800);
        }
    };

    if (thumbStripEl) {
        thumbStripEl.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || isReadOnly || isCommittingReorder) return;
            if (!isCompositeHalf() && shadowMode !== 'normal') return;
            if (getVisibleFrameCount() <= 1) return;
            const item = e.target && e.target.closest ? e.target.closest('.shp-thumb-item') : null;
            if (!item || !thumbStripEl.contains(item)) return;
            const originIdx = Number(item.getAttribute('data-frame-idx'));
            if (!Number.isInteger(originIdx) || originIdx < 0 || originIdx >= getVisibleFrameCount()) return;
            thumbDragState = {
                pointerId: e.pointerId,
                startX: e.clientX,
                startY: e.clientY,
                originIdx,
                moved: false,
                targetIdx: null,
                placeAfter: false
            };
            window.addEventListener('pointermove', onThumbPointerMove, { passive: false });
            window.addEventListener('pointerup', onThumbPointerEnd);
            window.addEventListener('pointercancel', onThumbPointerCancel);
            window.addEventListener('blur', onThumbPointerCancel);
        });

        thumbStripEl.addEventListener('contextmenu', (e) => {
            const item = e.target && e.target.closest ? e.target.closest('.shp-thumb-item') : null;
            if (!item || !thumbStripEl.contains(item)) return;
            e.preventDefault();
            e.stopPropagation();
            const idx = Number(item.getAttribute('data-frame-idx'));
            if (Number.isInteger(idx) && idx >= 0 && idx < getVisibleFrameCount() && !selectedSet.has(idx)) {
                selectedSet = new Set([idx]);
                selectionAnchor = idx;
                currentFrame = idx;
                updateThumbSelectionClasses();
                updateTransportUi();
                renderCurrentFrame();
            }
            showContextMenu(e.clientX, e.clientY, [
                {
                    label: t('shp_btn_copy_frames'),
                    icon: ICONS.copy,
                    onClick: () => runCopyFrames()
                },
                {
                    label: t('shp_btn_paste_frames'),
                    icon: ICONS.paste,
                    disabled: isReadOnly || !clipSummary,
                    onClick: () => runPasteFrames()
                },
                { separator: true },
                {
                    label: t('shp_btn_export_frames'),
                    icon: ICONS.download,
                    onClick: () => _shpvRunExportFrames({
                        pane,
                        entry,
                        sessionId,
                        info,
                        currentFrame: resolveSourceFrameIndex(currentFrame),
                        selectedSet: getSourceSelectedSet(),
                        paletteColorsRgb8,
                        remapRgb: _shpvGetRemapRgb(activeRemapId)
                    })
                },
                {
                    label: t('shp_btn_export_sheet'),
                    icon: ICONS.grid,
                    onClick: () => _shpvRunExportSpriteSheet({
                        pane,
                        entry,
                        sessionId,
                        info,
                        currentFrame: resolveSourceFrameIndex(currentFrame),
                        selectedSet: getSourceSelectedSet(),
                        paletteColorsRgb8,
                        remapRgb: _shpvGetRemapRgb(activeRemapId)
                    })
                },
                {
                    label: t('shp_btn_export_gif'),
                    icon: ICONS.film,
                    onClick: () => _shpvRunExportGif({
                        pane,
                        entry,
                        sessionId,
                        info,
                        currentFrame: resolveSourceFrameIndex(currentFrame),
                        selectedSet: getSourceSelectedSet(),
                        paletteColorsRgb8,
                        remapRgb: _shpvGetRemapRgb(activeRemapId),
                        defaultFps: _shpvUiPrefs.fps
                    })
                }
            ]);
        });
    }

    if (copyFramesBtn) {
        copyFramesBtn.addEventListener('click', () => runCopyFrames());
    }

    if (pasteFramesBtn) {
        pasteFramesBtn.addEventListener('click', () => runPasteFrames());
    }

    if (copyImgBtn) {
        copyImgBtn.addEventListener('click', async () => {
            if (!lastRenderedRgba || lastRenderedW <= 0 || lastRenderedH <= 0) {
                showNotification(t('shp_copy_image_error'), 'warning', 3000);
                return;
            }
            try {
                const off = document.createElement('canvas');
                off.width = lastRenderedW;
                off.height = lastRenderedH;
                const o2d = off.getContext('2d');
                const imgData = o2d.createImageData(lastRenderedW, lastRenderedH);
                imgData.data.set(lastRenderedRgba);
                o2d.putImageData(imgData, 0, 0);
                const blob = await new Promise((resolve) => off.toBlob(resolve, 'image/png'));
                if (!blob || !navigator.clipboard || typeof navigator.clipboard.write !== 'function' || typeof ClipboardItem !== 'function') {
                    throw new Error(t('shp_copy_image_error'));
                }
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                showNotification(t('shp_copy_image_done'), 'success', 2600);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('shp_copy_image_error'), 'error', 4200);
            }
        });
    }

    if (expFramesBtn) {
        expFramesBtn.addEventListener('click', () => _shpvRunExportFrames({
            pane,
            entry,
            sessionId,
            info,
            currentFrame: resolveSourceFrameIndex(currentFrame),
            selectedSet: getSourceSelectedSet(),
            paletteColorsRgb8,
            remapRgb: _shpvGetRemapRgb(activeRemapId)
        }));
    }
    if (expSheetBtn) {
        expSheetBtn.addEventListener('click', () => _shpvRunExportSpriteSheet({
            pane,
            entry,
            sessionId,
            info,
            currentFrame: resolveSourceFrameIndex(currentFrame),
            selectedSet: getSourceSelectedSet(),
            paletteColorsRgb8,
            remapRgb: _shpvGetRemapRgb(activeRemapId)
        }));
    }
    if (expGifBtn) {
        expGifBtn.addEventListener('click', () => _shpvRunExportGif({
            pane,
            entry,
            sessionId,
            info,
            currentFrame: resolveSourceFrameIndex(currentFrame),
            selectedSet: getSourceSelectedSet(),
            paletteColorsRgb8,
            remapRgb: _shpvGetRemapRgb(activeRemapId),
            defaultFps: _shpvUiPrefs.fps
        }));
    }

    syncShadowUi();
    syncPaletteGridColors();
    updateTransportUi();
    refreshTooltips(mountEl);
    await renderCurrentFrame();
    if (!isStale() && _shpvUiPrefs.thumbsExpanded) {
        rebuildThumbnailStrip();
    }
}

/* ==========================================================================
   EXPORTED LIFECYCLE, SHORTCUT HOOKS & VIEWER REGISTRATION
   ========================================================================== */

export function cleanupShpInspector(mountEl = null) {
    const targetEl = mountEl || _shpvDockedMountEl;
    if (!targetEl) return;
    const rec = _shpvInstances.get(targetEl);
    if (rec) {
        rec.disposed = true;
        _shpvInstances.delete(targetEl);
        if (typeof rec.cleanup === 'function') {
            const fn = rec.cleanup;
            rec.cleanup = null;
            try { fn(); } catch (_) {}
        }
        rec.ctx = null;
    }
    if (_shpvDockedMountEl === targetEl) {
        _shpvDockedMountEl = null;
    }
}

export function isActiveShpViewer() {
    if (!_shpvGetDockedCtx()) return false;
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) return false;
    return true;
}

export function toggleActiveShpPlayback() {
    if (!isActiveShpViewer()) return false;
    const ctx = _shpvGetDockedCtx();
    if (!ctx) return false;
    ctx.togglePlayback();
    return true;
}

export function stepActiveShpFrame(delta) {
    if (!isActiveShpViewer()) return false;
    const ctx = _shpvGetDockedCtx();
    if (!ctx) return false;
    ctx.stepFrame(Number(delta) || 0);
    return true;
}

export function openPalettePopoverForActiveShpViewer() {
    if (!isActiveShpViewer()) return false;
    const ctx = _shpvGetDockedCtx();
    if (!ctx) return false;
    ctx.openPalettePopover();
    return true;
}

export function cycleActiveShpPalette(delta) {
    if (!isActiveShpViewer()) return false;
    const ctx = _shpvGetDockedCtx();
    if (!ctx) return false;
    ctx.cyclePalette(Number(delta) || 1);
    return true;
}

export function registerShpViewer() {
    registerViewer({
        id: 'shp',
        priority: 26,
        labelKey: 'viewer_label_shp',
        inspectAsSelectable: true,
        includesFileMeta: true,
        canHandle(entry, pane) {
            return _shpvIsShpEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _shpvRenderInspector(pane, entry, mountEl, opts);
        },
        cleanup() {
            cleanupShpInspector();
        },
        getRowIconKey() {
            return 'layers';
        },
        onDoubleClick(pane) {
            const drawer = document.getElementById('inspectorDrawer');
            if (drawer && drawer.classList.contains('collapsed')) {
                toggleInspectorDrawer(true);
                return true;
            }
            renderInspectorSlot(pane);
            return true;
        },
        getContextMenuItems(pane, selectedEntries) {
            if (!pane || !pane.location || isBagLocation(pane.location)) return [];
            if (!Array.isArray(selectedEntries) || selectedEntries.length === 0) return [];

            const shpSelected = selectedEntries.filter((e) => _shpvIsShpEntry(e, pane));
            if (shpSelected.length > 0 && shpSelected.length === selectedEntries.length) {
                if (shpSelected.length === 1) {
                    const ent = shpSelected[0];
                    const isWsa = _shpvIsWsaEntry(ent, pane);
                    const children = [];
                    if (!isWsa) {
                        children.push(
                            {
                                label: t('shp_ctx_edit'),
                                icon: 'edit',
                                onClick: () => _shpvOpenEditorForEntry(pane, ent)
                            },
                            { type: 'separator' }
                        );
                    }
                    children.push(
                        {
                            label: t('shp_ctx_export_frames'),
                            icon: 'download',
                            onClick: () => _shpvWithTransientSession(pane, ent, (s) => _shpvRunExportFrames({
                                pane, entry: ent, ...s
                            }))
                        },
                        {
                            label: t('shp_ctx_export_sheet'),
                            icon: 'grid',
                            onClick: () => _shpvWithTransientSession(pane, ent, (s) => _shpvRunExportSpriteSheet({
                                pane, entry: ent, ...s
                            }))
                        },
                        {
                            label: t('shp_ctx_export_gif'),
                            icon: 'film',
                            onClick: () => _shpvWithTransientSession(pane, ent, (s) => _shpvRunExportGif({
                                pane, entry: ent, ...s, defaultFps: _shpvUiPrefs.fps
                            }))
                        }
                    );
                    if (!isWsa) {
                        children.push(
                            { type: 'separator' },
                            {
                                label: t('shp_ctx_convert_single'),
                                icon: 'layers',
                                onClick: () => _shpvRunBatchConvertAction(pane, shpSelected)
                            }
                        );
                    }
                    return [{
                        label: isWsa ? t('wsa_ctx_menu') : t('shp_ctx_menu'),
                        icon: isWsa ? 'film' : 'layers',
                        children
                    }];
                }
                const convertibleShps = shpSelected.filter((e) => !_shpvIsWsaEntry(e, pane));
                if (convertibleShps.length === shpSelected.length) {
                    return [{
                        label: t('shp_ctx_menu'),
                        icon: 'layers',
                        children: [
                            {
                                label: t('shp_ctx_convert_batch', { count: shpSelected.length }),
                                icon: 'layers',
                                onClick: () => _shpvRunBatchConvertAction(pane, shpSelected)
                            }
                        ]
                    }];
                }
            }

            const imgSelected = selectedEntries.filter((e) => _shpvIsConvertibleImageEntry(e, pane));
            if (imgSelected.length > 0 && imgSelected.length === selectedEntries.length) {
                return [{
                    label: t('shp_ctx_menu'),
                    icon: 'layers',
                    children: [
                        {
                            label: imgSelected.length === 1
                                ? t('shp_ctx_create_from_image')
                                : t('shp_ctx_create_from_images', { count: imgSelected.length }),
                            icon: 'layers',
                            onClick: () => _shpvRunCreateFromImagesAction(pane, imgSelected)
                        }
                    ]
                }];
            }

            return [];
        }
    });
}
