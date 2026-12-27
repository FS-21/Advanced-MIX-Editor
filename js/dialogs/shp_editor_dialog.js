/**
 * Advanced MIX Editor — Dedicated Modal SHP Frame Editor
 * Supports frame reorder (pointer drag-drop), duplicate, delete, insert empty,
 * insert external images / GIF / 0000 sequences, cross-SHP clipboard copy/paste,
 * undo/redo, nudge/center/flip/auto-trim, canvas & image resize (all 10 algorithms),
 * radar color, shadow utilities, palette index swap & re-palette, TS/TD format toggle,
 * atomic Save / Save As, and live export (Frames / Sprite Sheet / GIF).
 */

import {
    ICONS,
    SHP_FPS_PRESETS,
    SHP_REMAP_SWATCHES,
    PALETTE_APPLY_MODES
} from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t } from '../i18n/index.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    locationsEqual,
    normalizePathKey,
    resolveProfileForLocation,
    getActiveTab,
    getPartnerPane,
    savePersistedState,
    paletteTargetKey
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    getDevicePixelRatio,
    snapElementToPixel,
    watchDevicePixelRatio
} from '../core/ui.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker,
    _dlgRenderPalettePickerHtml,
    _dlgBindPalettePicker,
    _dlgClosePalettePopovers
} from './dialog_base.js';
import {
    showExportShpFramesDialog,
    showExportShpSpriteSheetDialog,
    showExportShpGifDialog,
    showShpPasteOptionsDialog,
    showShpInsertImagesDialog,
    showShpResizeCanvasDialog,
    showShpResizeImageDialog
} from './shp_dialogs.js';
import {
    joinDiskPath,
    dirnameOfPath,
    basenameOfPath,
    handleSwapLockedResult
} from '../explorer/operations.js';

const _SED_BG_MODES = ['checker', 'dark', 'black', 'blue', 'magenta'];
const _SED_ZOOM_LEVELS = ['fit', 1, 2, 3, 4, 6, 8];
const _SED_THUMB_BATCH_SIZE = 64;
const _SED_MAX_INDICES_CACHE = 16;
const _SED_DEFAULT_REMAP_CURVE = [
    1.000, 0.937, 0.875, 0.812, 0.749, 0.686, 0.624, 0.561,
    0.498, 0.435, 0.373, 0.310, 0.247, 0.184, 0.125, 0.071
];

/* ==========================================================================
   PRIVATE HELPERS
   ========================================================================== */

function _sedBuildGrayscalePalette() {
    const arr = new Array(256);
    for (let i = 0; i < 256; i++) arr[i] = [i, i, i];
    return arr;
}

function _sedNormalizeColors256(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return _sedBuildGrayscalePalette();
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = raw[i];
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

function _sedTargetKey(target) {
    return paletteTargetKey(target);
}

function _sedBuildEntryTarget(pane, entry) {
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

function _sedGameHintForPane(pane) {
    if (!pane || !pane.location) return null;
    if (pane.mixMeta && pane.mixMeta.game) return String(pane.mixMeta.game).toLowerCase();
    const profile = resolveProfileForLocation(pane.location);
    if (profile && profile.game && profile.game !== 'other') return String(profile.game).toLowerCase();
    return null;
}

function _sedToUint8Array(buffer) {
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    if (ArrayBuffer.isView(buffer)) return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (Array.isArray(buffer)) return new Uint8Array(buffer);
    throw new Error(t('mv_bin_invalid'));
}

function _sedDecodeBinaryRgba(buffer) {
    const bytes = _sedToUint8Array(buffer);
    if (bytes.byteLength < 16) throw new Error(t('mv_bin_short_header'));
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const needed = width * height * 4;
    if (bytes.byteLength < 16 + needed) throw new Error(t('mv_bin_short_pixels'));
    const rgba = needed > 0
        ? new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 16, needed)
        : new Uint8ClampedArray(0);
    return { width, height, rgba };
}

function _sedDecodeBinaryThumbnails(buffer) {
    const bytes = _sedToUint8Array(buffer);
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

function _sedDecodeFrameIndices(buffer) {
    const bytes = _sedToUint8Array(buffer);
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

function _sedSampleSubrectIndex(frameData, x, y) {
    if (!frameData || frameData.cw <= 0 || frameData.ch <= 0) return 0;
    const rx = x - frameData.cx;
    const ry = y - frameData.cy;
    if (rx < 0 || ry < 0 || rx >= frameData.cw || ry >= frameData.ch) return 0;
    const pos = ry * frameData.cw + rx;
    return pos < frameData.indices.length ? frameData.indices[pos] : 0;
}

function _sedApplyRemapToPalette(basePal, remapRgb) {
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
            : _SED_DEFAULT_REMAP_CURVE[i];
        out[16 + i] = [
            Math.max(0, Math.min(255, Math.round(tr * scale))),
            Math.max(0, Math.min(255, Math.round(tg * scale))),
            Math.max(0, Math.min(255, Math.round(tb * scale)))
        ];
    }
    return out;
}

function _sedRoleForPaletteIndex(idx) {
    if (idx === 0) return { cls: 'is-zero', label: t('shp_eye_tag_trans') };
    if (idx === 1) return { cls: 'is-shadow', label: t('shp_eye_tag_shadow') };
    if (idx >= 16 && idx <= 31) return { cls: 'is-remap', label: t('shp_eye_tag_remap') };
    return null;
}

function _sedBuildMiniStripHtml(colorsRgb8, count = 16) {
    if (!Array.isArray(colorsRgb8) || colorsRgb8.length === 0) return '';
    const total = colorsRgb8.length;
    const step = Math.max(1, Math.floor(total / Math.max(1, count)));
    const spans = [];
    for (let i = 0; i < total && spans.length < count; i += step) {
        const c = colorsRgb8[i];
        const r = Array.isArray(c) ? (Number(c[0]) || 0) : 0;
        const g = Array.isArray(c) ? (Number(c[1]) || 0) : 0;
        const b = Array.isArray(c) ? (Number(c[2]) || 0) : 0;
        spans.push(`<span style="background:rgb(${r},${g},${b});"></span>`);
    }
    return spans.join('');
}

function _sedHexToRgb(hex, fallback = [0, 0, 0]) {
    const clean = String(hex || '').trim().replace(/^#/, '');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback.slice();
    return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16)
    ];
}

function _sedRgbToHex(rgb) {
    if (!Array.isArray(rgb) || rgb.length < 3) return '#000000';
    const toH = (v) => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).toLowerCase().padStart(2, '0');
    return `#${toH(rgb[0])}${toH(rgb[1])}${toH(rgb[2])}`;
}

function _sedFormatComp(raw) {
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

function _sedIsEditableEl(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
        const typ = String(el.type || 'text').toLowerCase();
        return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(typ);
    }
    return !!el.isContentEditable;
}

function _sedGetRemapRgb(remapId) {
    const sw = SHP_REMAP_SWATCHES.find((s) => s.id === remapId);
    return sw && Array.isArray(sw.rgb) ? sw.rgb : null;
}

function _sedGetBgRgba(bgMode) {
    if (bgMode === 'black') return [0, 0, 0, 255];
    if (bgMode === 'dark') return [10, 13, 22, 255];
    if (bgMode === 'blue') return [0, 0, 255, 255];
    if (bgMode === 'magenta') return [255, 0, 255, 255];
    return [0, 0, 0, 0];
}

function _sedShowConfirmDiscardDialog() {
    const bodyHtml = `<div class="dialog-warning-box">${escapeHtml(t('shp_ed_discard_msg'))}</div>`;
    const footerHtml = `
        <button type="button" class="btn btn-sm" data-act="cancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
        <button type="button" class="btn btn-sm btn-danger" data-act="discard">${escapeHtml(t('shp_ed_btn_discard'))}</button>
    `;
    const dlg = _dlgMountDialog({
        title: t('shp_ed_discard_title'),
        bodyHtml,
        footerHtml
    });
    return _dlgRunModal(dlg, false, (finish) => {
        const btnCancel = dlg.querySelector('[data-act="cancel"]');
        const btnDiscard = dlg.querySelector('[data-act="discard"]');
        if (btnCancel) btnCancel.addEventListener('click', () => finish(false));
        if (btnDiscard) btnDiscard.addEventListener('click', () => finish(true));
    });
}

function _sedShowSaveAsDialog({ defaultFileName, defaultDestLocation, partnerLocation, defaultFormat }) {
    const bodyHtml = `
        <div class="shp-dlg-card">
            <div class="form-row">
                <label class="form-label" for="sedSaveAsName">${escapeHtml(t('shp_ed_save_as_name'))}</label>
                <div class="form-control">
                    <input type="text" id="sedSaveAsName" class="input-dark" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="sedSaveAsFmt">${escapeHtml(t('shp_ed_format_label'))}</label>
                <div class="form-control">
                    <select id="sedSaveAsFmt" class="select-dark">
                        <option value="ts"${defaultFormat !== 'td' ? ' selected' : ''}>${escapeHtml(t('shp_fmt_ts'))}</option>
                        <option value="td"${defaultFormat === 'td' ? ' selected' : ''}>${escapeHtml(t('shp_fmt_td'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="sedSaveAsConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="sedSaveAsConflict" class="select-dark">
                        <option value="rename" selected>${escapeHtml(t('dlg_conflict_act_keep_both'))}</option>
                        <option value="overwrite">${escapeHtml(t('dlg_conflict_act_overwrite'))}</option>
                    </select>
                </div>
            </div>
            <div class="shp-dlg-inline">
                <label class="checkbox-row"><input type="checkbox" id="sedSaveAsComp" checked><span>${escapeHtml(t('shp_dlg_use_compression'))}</span></label>
                <label class="checkbox-row"><input type="checkbox" id="sedSaveAsTrim" checked><span>${escapeHtml(t('shp_dlg_auto_trim'))}</span></label>
                <label class="checkbox-row"><input type="checkbox" id="sedSaveAsRadar" checked><span>${escapeHtml(t('shp_dlg_auto_radar'))}</span></label>
            </div>
            ${_dlgRenderDestPickerHtml('sedSaveAs', defaultDestLocation, partnerLocation)}
            <div class="dialog-error-msg" id="sedSaveAsErr" hidden></div>
        </div>
    `;
    const footerHtml = `
        <button type="button" class="btn btn-sm" data-act="cancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
        <button type="button" class="btn btn-sm btn-accent" data-act="ok">${escapeHtml(t('shp_ed_btn_save'))}</button>
    `;
    const dlg = _dlgMountDialog({
        title: t('shp_ed_save_as_title'),
        bodyHtml,
        footerHtml
    });
    return _dlgRunModal(dlg, null, (finish) => {
        const nameInput = dlg.querySelector('#sedSaveAsName');
        const fmtSel = dlg.querySelector('#sedSaveAsFmt');
        const conflictSel = dlg.querySelector('#sedSaveAsConflict');
        const compChk = dlg.querySelector('#sedSaveAsComp');
        const trimChk = dlg.querySelector('#sedSaveAsTrim');
        const radarChk = dlg.querySelector('#sedSaveAsRadar');
        const errEl = dlg.querySelector('#sedSaveAsErr');
        const btnOk = dlg.querySelector('[data-act="ok"]');
        const btnCancel = dlg.querySelector('[data-act="cancel"]');

        let destLoc = cloneLocation(defaultDestLocation);
        _dlgBindDestPicker(dlg, 'sedSaveAs', defaultDestLocation, partnerLocation, (loc) => {
            destLoc = loc;
        });

        const validate = () => {
            const raw = String(nameInput.value || '').trim();
            const finalName = /\.shp$/i.test(raw) ? raw : `${raw}.shp`;
            const err = _dlgValidateFileName(finalName, { isMixEntry: isMixLocation(destLoc) });
            if (err) {
                errEl.textContent = err;
                errEl.hidden = false;
                return null;
            }
            errEl.hidden = true;
            return finalName;
        };

        const submit = () => {
            const finalName = validate();
            if (!finalName || !destLoc) return;
            finish({
                fileName: finalName,
                destLocation: destLoc,
                outputFormat: fmtSel.value === 'td' ? 'td' : 'ts',
                conflictPolicy: conflictSel.value || 'rename',
                useCompression: !!compChk.checked,
                autoTrim: !!trimChk.checked,
                autoRadar: !!radarChk.checked
            });
        };

        if (btnCancel) btnCancel.addEventListener('click', () => finish(null));
        if (btnOk) btnOk.addEventListener('click', submit);
        if (nameInput) {
            nameInput.addEventListener('input', validate);
            nameInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                }
            });
            nameInput.focus();
            nameInput.select();
        }
    });
}

function _sedBuildReorderedOrder(totalCount, movedIndices, dropTargetIdx, placeAfter) {
    const movedSet = new Set(movedIndices);
    const movedSorted = Array.from(movedSet)
        .filter((i) => i >= 0 && i < totalCount)
        .sort((a, b) => a - b);
    const remaining = [];
    for (let i = 0; i < totalCount; i++) {
        if (!movedSet.has(i)) remaining.push(i);
    }
    let insertPos = remaining.indexOf(dropTargetIdx);
    if (insertPos < 0) {
        // Dropped onto one of the moved cards themselves -> no-op
        return null;
    }
    if (placeAfter) insertPos += 1;
    const order = remaining.slice(0, insertPos).concat(movedSorted, remaining.slice(insertPos));
    let changed = false;
    for (let i = 0; i < order.length; i++) {
        if (order[i] !== i) { changed = true; break; }
    }
    return changed ? order : null;
}

/* ==========================================================================
   MAIN EXPORTED MODAL SHP FRAME EDITOR
   ========================================================================== */

export async function openShpEditorDialog({
    pane,
    entry,
    sessionId = null,
    paletteColorsRgb8 = null,
    palettes = [],
    activePalette = null,
    treatSecondHalfAsShadows: initTreatSecondHalfAsShadows = false,
    onSaved = null,
    onExported = null
} = {}) {
    if (!pane || !pane.location || !entry) return { saved: false };

    const target = _sedBuildEntryTarget(pane, entry);
    if (!target) return { saved: false };

    let editSessionId = null;
    let ownsSession = false;
    let info = null;

    try {
        const opened = await api.openShpSession({
            target,
            gameHint: _sedGameHintForPane(pane)
        });
        editSessionId = opened && opened.sessionId ? String(opened.sessionId) : null;
        info = opened && opened.info ? opened.info : null;
        ownsSession = !!editSessionId;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_load_error'), 'error', 4800);
        return { saved: false };
    }

    if (!editSessionId || !info) {
        if (editSessionId && ownsSession) api.closeShpSession({ sessionId: editSessionId }).catch(() => {});
        showNotification(t('shp_load_error'), 'error', 4500);
        return { saved: false };
    }

    let palList = Array.isArray(palettes) ? palettes.filter((p) => p && p.target) : [];
    const palColorsCache = new Map();
    let curPalette = activePalette || null;
    let curPalColors = _sedNormalizeColors256(paletteColorsRgb8);
    let hoverPalette = null;
    let hoverPalColors = null;
    let hoverPalGen = 0;
    let repalTargetPalette = curPalette;
    if (curPalette && curPalette.target) {
        const curKey = _sedTargetKey(curPalette.target);
        palColorsCache.set(curKey, curPalColors);
        if (!palList.some((p) => _sedTargetKey(p.target) === curKey)) {
            palList.unshift(curPalette);
        }
    }
    const getPreviewPalColors = () => hoverPalColors || curPalColors;

    const loadPalColors = async (palObj) => {
        if (!palObj || !palObj.target) return _sedBuildGrayscalePalette();
        const k = _sedTargetKey(palObj.target);
        if (palColorsCache.has(k)) return palColorsCache.get(k);
        try {
            const pInfo = await api.readPalette({ target: palObj.target });
            const cols = _sedNormalizeColors256(pInfo && pInfo.colorsRgb8);
            palColorsCache.set(k, cols);
            return cols;
        } catch (_) {
            return _sedBuildGrayscalePalette();
        }
    };

    const getPartnerLocation = () => {
        const partner = getPartnerPane(getActiveTab());
        return partner && partner.location ? cloneLocation(partner.location) : null;
    };

    let clipSummary = await api.shpClipboardInfo().catch(() => null);
    let dirty = false;
    let everSaved = false;
    let lastSavedInfo = null;
    let currentFrame = 0;
    let selectedSet = new Set(info.frameCount > 0 ? [0] : []);
    let selectionAnchor = 0;
    const edPrefs = (state && state.prefs) || {};
    const initZoomRaw = String(edPrefs.shpEdZoom ?? 'fit').toLowerCase();
    const initZoomNum = Number(initZoomRaw);
    const canInitShadows = info.frameCount >= 2 && (info.frameCount % 2 === 0);

    let zoom = initZoomRaw === 'fit'
        ? 'fit'
        : (_SED_ZOOM_LEVELS.includes(initZoomNum) ? initZoomNum : 'fit');
    let bgMode = _SED_BG_MODES.includes(edPrefs.shpEdBgMode) ? edPrefs.shpEdBgMode : 'checker';
    let transparentZero = !!edPrefs.shpEdTransparentZero;
    let showGrid = !!edPrefs.shpEdShowGrid;
    let showCrosshair = !!edPrefs.shpEdShowCrosshair;
    let showBbox = edPrefs.shpEdShowBbox !== false;
    let remapId = SHP_REMAP_SWATCHES.some((s) => s.id === edPrefs.shpEdRemapId) ? edPrefs.shpEdRemapId : 'original';
    let treatSecondHalfAsShadows = Boolean(initTreatSecondHalfAsShadows) && canInitShadows;
    let shadowMode = 'normal';
    let fps = SHP_FPS_PRESETS.includes(Number(edPrefs.shpEdFps)) ? Number(edPrefs.shpEdFps) : 15;
    let loop = edPrefs.shpEdLoop !== false;

    const persistEditorPrefs = (includeShadow = false) => {
        if (!state || !state.prefs) return;
        state.prefs.shpEdZoom = zoom === 'fit' ? 'fit' : String(zoom);
        state.prefs.shpEdBgMode = bgMode;
        state.prefs.shpEdTransparentZero = !!transparentZero;
        state.prefs.shpEdShowGrid = !!showGrid;
        state.prefs.shpEdShowCrosshair = !!showCrosshair;
        state.prefs.shpEdShowBbox = !!showBbox;
        state.prefs.shpEdRemapId = remapId;
        if (includeShadow) state.prefs.shpEdShadowMode = shadowMode;
        state.prefs.shpEdFps = fps;
        state.prefs.shpEdLoop = !!loop;
        savePersistedState();
    };
    let isPlaying = false;
    let rafId = null;
    let lastTickMs = 0;
    let isRenderingFrame = false;
    let pendingRender = false;
    let thumbGen = 0;
    let nudgeStep = 1;
    let closed = false;
    let cachedImgData = null;

    const initialPalName = curPalette ? curPalette.name : t('shp_pal_grayscale');

    const applyModeOptsHtml = PALETTE_APPLY_MODES.map((m) => (
        `<option value="${escapeHtml(m.id)}"${m.id === 'perceptualRedmean' ? ' selected' : ''}>${escapeHtml(t(m.labelKey))}</option>`
    )).join('');

    const zoomOptsHtml = _SED_ZOOM_LEVELS.map((z) => {
        const label = z === 'fit' ? t('shp_zoom_fit') : `${z}×`;
        return `<option value="${z}"${String(zoom) === String(z) ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');

    const fpsOptsHtml = SHP_FPS_PRESETS.map((v) => (
        `<option value="${v}"${Number(fps) === v ? ' selected' : ''}>${v} FPS</option>`
    )).join('');

    const remapHtml = SHP_REMAP_SWATCHES.map((sw) => {
        const isOrig = sw.rgb === null;
        const isAct = remapId === sw.id;
        const st = isOrig ? '' : ` style="background:rgb(${sw.rgb[0]},${sw.rgb[1]},${sw.rgb[2]});"`;
        const lbl = t(sw.labelKey);
        return `<button type="button" class="shp-remap-swatch${isOrig ? ' is-original' : ''}${isAct ? ' active' : ''}" data-sed-remap="${escapeHtml(sw.id)}"${st} aria-label="${escapeHtml(lbl)}" data-tooltip="${escapeHtml(lbl)}"></button>`;
    }).join('');

    const bodyHtml = `
        <div class="shp-editor-shell">
            <div class="shp-editor-ro-banner" data-sed-ro-banner${info.readOnly ? '' : ' hidden'}>
                ${ICONS.lock}
                <span>${escapeHtml(t('shp_ed_readonly_banner'))}</span>
            </div>

            <div class="shp-editor-toolbar">
                <div class="shp-editor-tool-group">
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-undo disabled data-tooltip="${escapeHtml(t('tt_shp_ed_undo'))}">${ICONS.arrowLeft}</button>
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-redo disabled data-tooltip="${escapeHtml(t('tt_shp_ed_redo'))}">${ICONS.arrowRight}</button>
                </div>
                <div class="shp-editor-tool-sep"></div>
                <div class="shp-editor-tool-group">
                    <button type="button" class="shp-editor-btn" data-sed-insert-imgs data-tooltip="${escapeHtml(t('tt_shp_ed_insert_imgs'))}">${ICONS.image}<span>${escapeHtml(t('shp_ed_btn_insert_imgs'))}</span></button>
                    <button type="button" class="shp-editor-btn" data-sed-insert-empty data-tooltip="${escapeHtml(t('tt_shp_ed_insert_empty'))}">${ICONS.plus}<span>${escapeHtml(t('shp_ed_btn_empty'))}</span></button>
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-dup data-tooltip="${escapeHtml(t('tt_shp_ed_dup'))}">${ICONS.duplicate}</button>
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon danger" data-sed-del data-tooltip="${escapeHtml(t('tt_shp_ed_del'))}">${ICONS.trash}</button>
                </div>
                <div class="shp-editor-tool-sep"></div>
                <div class="shp-editor-tool-group">
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-copy data-tooltip="${escapeHtml(t('tt_shp_copy_frames'))}">${ICONS.copy}</button>
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-paste data-tooltip="${escapeHtml(t('tt_shp_paste_frames'))}">${ICONS.paste}</button>
                </div>
                <div class="shp-editor-tool-sep"></div>
                <div class="shp-editor-tool-group">
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-fliph data-tooltip="${escapeHtml(t('tt_shp_ed_fliph'))}">${ICONS.flipH}</button>
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-flipv data-tooltip="${escapeHtml(t('tt_shp_ed_flipv'))}">${ICONS.flipV}</button>
                    <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-center data-tooltip="${escapeHtml(t('tt_shp_ed_center'))}">${ICONS.center}</button>
                    <button type="button" class="shp-editor-btn" data-sed-autotrim data-tooltip="${escapeHtml(t('tt_shp_ed_autotrim'))}">${ICONS.crop}<span>${escapeHtml(t('shp_ed_btn_autotrim'))}</span></button>
                    <button type="button" class="shp-editor-btn" data-sed-resize-canvas data-tooltip="${escapeHtml(t('tt_shp_ed_resize_canvas'))}">${ICONS.maximize}<span>${escapeHtml(t('shp_ed_btn_canvas'))}</span></button>
                    <button type="button" class="shp-editor-btn" data-sed-resize-img data-tooltip="${escapeHtml(t('tt_shp_ed_resize_img'))}">${ICONS.resize}<span>${escapeHtml(t('shp_ed_btn_resize'))}</span></button>
                </div>
                <div class="shp-editor-tool-sep"></div>
                <div class="shp-editor-tool-group">
                    <select class="shp-viewer-fps-select" data-sed-format aria-label="${escapeHtml(t('shp_ed_format_label'))}" data-tooltip="${escapeHtml(t('tt_shp_ed_format'))}">
                        <option value="ts"${info.format !== 'td' ? ' selected' : ''}>SHP TS</option>
                        <option value="td"${info.format === 'td' ? ' selected' : ''}>SHP TD</option>
                    </select>
                </div>
                <span class="shp-editor-clipboard-pill" data-sed-clip-pill hidden></span>
            </div>

            <div class="shp-editor-main">
                <aside class="shp-editor-sidebar">
                    <div class="shp-editor-sidebar-header">
                        <span>${escapeHtml(t('shp_ed_frames_title'))}</span>
                        <span data-sed-sidebar-count></span>
                    </div>
                    <div class="shp-editor-frame-list" data-sed-frame-list></div>
                </aside>

                <section class="shp-editor-center">
                    <div class="shp-editor-toolbar">
                        <div class="shp-editor-tool-group">
                            ${_dlgRenderPalettePickerHtml({
                                dataAttr: 'data-sed-pal-bar',
                                showCycle: true,
                                showBrowse: true,
                                btnClass: 'shp-editor-btn shp-editor-btn-icon',
                                barStyle: 'width:auto;gap:3px;',
                                pillStyle: 'flex:0 1 auto;height:26px;padding:0 7px;gap:6px;min-width:140px;max-width:240px;',
                                tooltip: t('tt_shp_palette'),
                                initialName: initialPalName
                            })}
                            <select class="shp-viewer-fps-select" data-sed-zoom aria-label="${escapeHtml(t('shp_zoom_label'))}" data-tooltip="${escapeHtml(t('tt_shp_zoom'))}">
                                ${zoomOptsHtml}
                            </select>
                            <button type="button" class="shp-editor-btn shp-editor-btn-icon${showGrid ? ' active' : ''}" data-sed-grid data-tooltip="${escapeHtml(t('tt_shp_ed_grid'))}">${ICONS.grid}</button>
                            <button type="button" class="shp-editor-btn shp-editor-btn-icon${showCrosshair ? ' active' : ''}" data-sed-crosshair data-tooltip="${escapeHtml(t('tt_shp_ed_crosshair'))}">${ICONS.center}</button>
                            <button type="button" class="shp-editor-btn shp-editor-btn-icon${showBbox ? ' active' : ''}" data-sed-bbox-btn data-tooltip="${escapeHtml(t('tt_shp_bbox'))}">${ICONS.crop}</button>
                            <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-bg data-bg-mode="${escapeHtml(bgMode)}" data-tooltip="${escapeHtml(t('tt_shp_bg'))}">${ICONS.eye}</button>
                            <button type="button" class="shp-editor-btn shp-editor-btn-icon${transparentZero ? ' active' : ''}" data-sed-trans0 data-tooltip="${escapeHtml(t('tt_shp_trans0'))}">0</button>
                        </div>
                        <div class="shp-editor-tool-sep"></div>
                        <div class="shp-remap-strip">${remapHtml}</div>
                        <button type="button" class="shp-editor-btn shp-shadow-half-toggle${treatSecondHalfAsShadows ? ' active' : ''}" data-sed-shadow-half aria-pressed="${treatSecondHalfAsShadows ? 'true' : 'false'}" data-tooltip="${escapeHtml(t('tt_shp_shadow_half_toggle'))}"${canInitShadows ? '' : ' hidden'}>${escapeHtml(t('shp_shadow_half_toggle'))}</button>
                        <div class="shp-seg-group" data-sed-shadow-group${(canInitShadows && treatSecondHalfAsShadows) ? '' : ' hidden'}>
                            <button type="button" class="shp-seg-btn${shadowMode === 'normal' ? ' active' : ''}" data-sed-shadow="normal">${escapeHtml(t('shp_shadow_normal'))}</button>
                            <button type="button" class="shp-seg-btn${shadowMode === 'shadowOnly' ? ' active' : ''}" data-sed-shadow="shadowOnly">${escapeHtml(t('shp_shadow_only'))}</button>
                            <button type="button" class="shp-seg-btn${shadowMode === 'composite' ? ' active' : ''}" data-sed-shadow="composite">${escapeHtml(t('shp_shadow_composite'))}</button>
                        </div>
                    </div>

                    <div class="shp-editor-stage bg-${escapeHtml(bgMode)}" data-sed-stage>
                        <div class="shp-editor-canvas-wrap" data-sed-canvas-wrap>
                            <canvas class="shp-editor-canvas" data-sed-canvas></canvas>
                            <canvas class="shp-editor-grid-overlay" data-sed-grid-ov hidden></canvas>
                            <div class="shp-editor-crosshair" data-sed-cross-ov hidden></div>
                            <div class="shp-editor-bbox" data-sed-bbox-ov hidden></div>
                        </div>
                        <div class="shp-viewer-empty-label" data-sed-empty-ov hidden>${escapeHtml(t('shp_frame_empty'))}</div>
                    </div>

                    <div class="shp-editor-statusbar">
                        <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-play data-tooltip="${escapeHtml(t('tt_shp_play'))}">${ICONS.play}</button>
                        <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-stop data-tooltip="${escapeHtml(t('tt_shp_stop'))}">${ICONS.stop}</button>
                        <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-prev data-tooltip="${escapeHtml(t('tt_shp_prev'))}">${ICONS.stepBack}</button>
                        <button type="button" class="shp-editor-btn shp-editor-btn-icon" data-sed-next data-tooltip="${escapeHtml(t('tt_shp_next'))}">${ICONS.stepForward}</button>
                        <button type="button" class="shp-editor-btn shp-editor-btn-icon${loop ? ' active' : ''}" data-sed-loop data-tooltip="${escapeHtml(t('tt_shp_loop'))}">${ICONS.repeat}</button>
                        <select class="shp-viewer-fps-select" data-sed-fps data-tooltip="${escapeHtml(t('tt_shp_fps'))}">
                            ${fpsOptsHtml}
                        </select>
                        <input type="range" class="shp-viewer-frame-slider" data-sed-slider min="0" max="${Math.max(0, info.frameCount - 1)}" value="0" style="width:120px;">
                        <span data-sed-frame-readout></span>
                        <div class="shp-editor-statusbar-right">
                            <div class="shp-eyedropper-bar is-idle" data-sed-eye-bar>
                                <span class="shp-eye-swatch is-empty" data-sed-eye-swatch></span>
                                <span data-sed-eye-text>${escapeHtml(t('shp_eye_idle'))}</span>
                                <span class="shp-eye-tag" data-sed-eye-tag hidden></span>
                            </div>
                            <span data-sed-status-dims></span>
                            <span data-sed-status-bbox></span>
                        </div>
                    </div>
                </section>

                <aside class="shp-editor-props">
                    <div class="shp-editor-prop-card">
                        <div class="shp-editor-prop-title">${escapeHtml(t('shp_ed_card_info'))}</div>
                        <div class="shp-editor-prop-grid" data-sed-info-grid></div>
                    </div>

                    <div class="shp-editor-prop-card">
                        <div class="shp-editor-prop-title">${escapeHtml(t('shp_ed_card_nudge'))}</div>
                        <div class="shp-dlg-inline">
                            <span class="shp-editor-prop-key">${escapeHtml(t('shp_ed_nudge_step'))}</span>
                            <div class="shp-seg-group">
                                <button type="button" class="shp-seg-btn active" data-sed-step="1">1px</button>
                                <button type="button" class="shp-seg-btn" data-sed-step="4">4px</button>
                                <button type="button" class="shp-seg-btn" data-sed-step="8">8px</button>
                            </div>
                        </div>
                        <div class="shp-editor-nudge-pad">
                            <span></span>
                            <button type="button" class="shp-editor-btn" data-sed-nudge="0,-1" aria-label="Up">↑</button>
                            <span></span>
                            <button type="button" class="shp-editor-btn" data-sed-nudge="-1,0" aria-label="Left">←</button>
                            <button type="button" class="shp-editor-btn" data-sed-nudge-center data-tooltip="${escapeHtml(t('tt_shp_ed_center'))}">${ICONS.center}</button>
                            <button type="button" class="shp-editor-btn" data-sed-nudge="1,0" aria-label="Right">→</button>
                            <span></span>
                            <button type="button" class="shp-editor-btn" data-sed-nudge="0,1" aria-label="Down">↓</button>
                            <span></span>
                        </div>
                    </div>

                    <div class="shp-editor-prop-card" data-sed-radar-card${info.format === 'ts' ? '' : ' hidden'}>
                        <div class="shp-editor-prop-title">${escapeHtml(t('shp_spec_radar'))}</div>
                        <div class="shp-dlg-color-row">
                            <input type="color" class="shp-dlg-color-input" data-sed-radar-color value="#000000">
                            <button type="button" class="shp-editor-btn" data-sed-radar-apply>${escapeHtml(t('shp_ed_btn_apply'))}</button>
                            <button type="button" class="shp-editor-btn" data-sed-radar-auto data-tooltip="${escapeHtml(t('tt_shp_ed_radar_auto'))}">${escapeHtml(t('shp_ed_btn_auto'))}</button>
                        </div>
                    </div>

                    <div class="shp-editor-prop-card">
                        <div class="shp-editor-prop-title">${escapeHtml(t('shp_ed_card_shadows'))}</div>
                        <button type="button" class="shp-editor-btn" data-sed-gen-shadows>${escapeHtml(t('shp_ed_btn_gen_shadows'))}</button>
                        <button type="button" class="shp-editor-btn" data-sed-strip-shadows>${escapeHtml(t('shp_ed_btn_strip_shadows'))}</button>
                        <button type="button" class="shp-editor-btn" data-sed-to-shadow-mask>${escapeHtml(t('shp_ed_btn_shadow_mask'))}</button>
                    </div>

                    <div class="shp-editor-prop-card">
                        <div class="shp-editor-prop-title">${escapeHtml(t('shp_ed_card_palette'))}</div>
                        <div class="shp-dlg-inline">
                            <input type="number" class="input-dark" data-sed-swap-from min="0" max="255" value="1" style="width:56px;" aria-label="From">
                            <span>→</span>
                            <input type="number" class="input-dark" data-sed-swap-to min="0" max="255" value="2" style="width:56px;" aria-label="To">
                            <button type="button" class="shp-editor-btn" data-sed-swap-btn>${escapeHtml(t('shp_ed_btn_swap'))}</button>
                        </div>
                        <label class="checkbox-row"><input type="checkbox" data-sed-swap-replace><span>${escapeHtml(t('shp_ed_swap_replace_only'))}</span></label>
                        <div class="shp-editor-prop-key">${escapeHtml(t('shp_ed_repalette_label'))}</div>
                        ${_dlgRenderPalettePickerHtml({
                            dataAttr: 'data-sed-repal-bar',
                            pillStyle: 'height:26px;padding:0 7px;gap:6px;',
                            tooltip: t('shp_ed_repalette_label'),
                            initialName: initialPalName
                        })}
                        <select class="select-dark" data-sed-repal-mode>${applyModeOptsHtml}</select>
                        <label class="checkbox-row"><input type="checkbox" data-sed-repal-zero checked><span>${escapeHtml(t('shp_dlg_preserve_zero'))}</span></label>
                        <label class="checkbox-row"><input type="checkbox" data-sed-repal-remap checked><span>${escapeHtml(t('dlg_conv_img_remap'))}</span></label>
                        <button type="button" class="shp-editor-btn" data-sed-repal-apply${palList.length === 0 ? ' disabled' : ''}>${escapeHtml(t('shp_ed_btn_repalette'))}</button>
                    </div>

                    <div class="shp-editor-prop-card">
                        <div class="shp-editor-prop-title">${escapeHtml(t('shp_ed_card_export'))}</div>
                        <button type="button" class="shp-editor-btn" data-sed-exp-frames>${ICONS.download}<span>${escapeHtml(t('shp_btn_export_frames'))}</span></button>
                        <button type="button" class="shp-editor-btn" data-sed-exp-sheet>${ICONS.grid}<span>${escapeHtml(t('shp_btn_export_sheet'))}</span></button>
                        <button type="button" class="shp-editor-btn" data-sed-exp-gif>${ICONS.film}<span>${escapeHtml(t('shp_btn_export_gif'))}</span></button>
                    </div>
                </aside>
            </div>
        </div>
    `;

    const footerHtml = `
        <button type="button" class="btn btn-sm" data-sed-close>${escapeHtml(t('dlg_btn_close'))}</button>
        <button type="button" class="btn btn-sm" data-sed-save-as>${escapeHtml(t('shp_ed_btn_save_as'))}</button>
        <button type="button" class="btn btn-sm btn-accent" data-sed-save>${escapeHtml(t('shp_ed_btn_save'))}</button>
    `;

    const dialog = _dlgMountDialog({
        title: `${t('shp_ed_title')} — ${entry.name}`,
        dialogClass: 'shp-editor-dialog',
        bodyHtml,
        footerHtml
    });

    const headerTitleEl = dialog.querySelector('.dialog-header h3');
    const hdrCloseBtn = dialog.querySelector('[data-dlg-close]');
    const roBannerEl = dialog.querySelector('[data-sed-ro-banner]');
    const undoBtn = dialog.querySelector('[data-sed-undo]');
    const redoBtn = dialog.querySelector('[data-sed-redo]');
    const insertImgsBtn = dialog.querySelector('[data-sed-insert-imgs]');
    const insertEmptyBtn = dialog.querySelector('[data-sed-insert-empty]');
    const dupBtn = dialog.querySelector('[data-sed-dup]');
    const delBtn = dialog.querySelector('[data-sed-del]');
    const copyBtn = dialog.querySelector('[data-sed-copy]');
    const pasteBtn = dialog.querySelector('[data-sed-paste]');
    const flipHBtn = dialog.querySelector('[data-sed-fliph]');
    const flipVBtn = dialog.querySelector('[data-sed-flipv]');
    const centerBtn = dialog.querySelector('[data-sed-center]');
    const autoTrimBtn = dialog.querySelector('[data-sed-autotrim]');
    const resizeCanvasBtn = dialog.querySelector('[data-sed-resize-canvas]');
    const resizeImgBtn = dialog.querySelector('[data-sed-resize-img]');
    const formatSel = dialog.querySelector('[data-sed-format]');
    const clipPillEl = dialog.querySelector('[data-sed-clip-pill]');
    const sidebarCountEl = dialog.querySelector('[data-sed-sidebar-count]');
    const frameListEl = dialog.querySelector('[data-sed-frame-list]');
    const palBarEl = dialog.querySelector('[data-sed-pal-bar]');
    const zoomSel = dialog.querySelector('[data-sed-zoom]');
    const gridBtn = dialog.querySelector('[data-sed-grid]');
    const crossBtn = dialog.querySelector('[data-sed-crosshair]');
    const bboxBtn = dialog.querySelector('[data-sed-bbox-btn]');
    const bgBtn = dialog.querySelector('[data-sed-bg]');
    const trans0Btn = dialog.querySelector('[data-sed-trans0]');
    const shadowHalfBtn = dialog.querySelector('[data-sed-shadow-half]');
    const shadowGroupEl = dialog.querySelector('[data-sed-shadow-group]');
    const stageEl = dialog.querySelector('[data-sed-stage]');
    const canvasWrapEl = dialog.querySelector('[data-sed-canvas-wrap]');
    const canvasEl = dialog.querySelector('[data-sed-canvas]');
    const gridOvEl = dialog.querySelector('[data-sed-grid-ov]');
    const crossOvEl = dialog.querySelector('[data-sed-cross-ov]');
    const bboxOvEl = dialog.querySelector('[data-sed-bbox-ov]');
    const emptyOvEl = dialog.querySelector('[data-sed-empty-ov]');
    const playBtn = dialog.querySelector('[data-sed-play]');
    const stopBtn = dialog.querySelector('[data-sed-stop]');
    const prevBtn = dialog.querySelector('[data-sed-prev]');
    const nextBtn = dialog.querySelector('[data-sed-next]');
    const loopBtn = dialog.querySelector('[data-sed-loop]');
    const fpsSel = dialog.querySelector('[data-sed-fps]');
    const sliderEl = dialog.querySelector('[data-sed-slider]');
    const frameReadoutEl = dialog.querySelector('[data-sed-frame-readout]');
    const eyeBarEl = dialog.querySelector('[data-sed-eye-bar]');
    const eyeSwatchEl = dialog.querySelector('[data-sed-eye-swatch]');
    const eyeTextEl = dialog.querySelector('[data-sed-eye-text]');
    const eyeTagEl = dialog.querySelector('[data-sed-eye-tag]');
    const statusDimsEl = dialog.querySelector('[data-sed-status-dims]');
    const statusBboxEl = dialog.querySelector('[data-sed-status-bbox]');
    const infoGridEl = dialog.querySelector('[data-sed-info-grid]');
    const nudgeCenterBtn = dialog.querySelector('[data-sed-nudge-center]');
    const radarCardEl = dialog.querySelector('[data-sed-radar-card]');
    const radarColorInput = dialog.querySelector('[data-sed-radar-color]');
    const radarApplyBtn = dialog.querySelector('[data-sed-radar-apply]');
    const radarAutoBtn = dialog.querySelector('[data-sed-radar-auto]');
    const genShadowsBtn = dialog.querySelector('[data-sed-gen-shadows]');
    const stripShadowsBtn = dialog.querySelector('[data-sed-strip-shadows]');
    const toShadowMaskBtn = dialog.querySelector('[data-sed-to-shadow-mask]');
    const swapFromInput = dialog.querySelector('[data-sed-swap-from]');
    const swapToInput = dialog.querySelector('[data-sed-swap-to]');
    const swapBtn = dialog.querySelector('[data-sed-swap-btn]');
    const swapReplaceChk = dialog.querySelector('[data-sed-swap-replace]');
    const repalBarEl = dialog.querySelector('[data-sed-repal-bar]');
    const repalModeSel = dialog.querySelector('[data-sed-repal-mode]');
    const repalZeroChk = dialog.querySelector('[data-sed-repal-zero]');
    const repalRemapChk = dialog.querySelector('[data-sed-repal-remap]');
    const repalApplyBtn = dialog.querySelector('[data-sed-repal-apply]');
    const expFramesBtn = dialog.querySelector('[data-sed-exp-frames]');
    const expSheetBtn = dialog.querySelector('[data-sed-exp-sheet]');
    const expGifBtn = dialog.querySelector('[data-sed-exp-gif]');
    const saveBtn = dialog.querySelector('[data-sed-save]');
    const saveAsBtn = dialog.querySelector('[data-sed-save-as]');
    const closeFooterBtn = dialog.querySelector('[data-sed-close]');

    const getSelectedSorted = () => {
        const arr = Array.from(selectedSet)
            .filter((i) => Number.isInteger(i) && i >= 0 && i < info.frameCount)
            .sort((a, b) => a - b);
        if (arr.length > 0) return arr;
        return info.frameCount > 0 ? [Math.max(0, Math.min(info.frameCount - 1, currentFrame))] : [];
    };

    const hasEvenShadows = () => info.frameCount >= 2 && (info.frameCount % 2 === 0);
    const getPlayableCount = () => {
        const n = Math.max(0, Number(info.frameCount) || 0);
        return (treatSecondHalfAsShadows && shadowMode === 'composite' && hasEvenShadows()) ? Math.floor(n / 2) : n;
    };

    // Cached raw palette indices per frame (zero IPC per mousemove; cleared on any mutation/undo/redo)
    const frameIndicesCache = new Map();
    const inFlightIndices = new Map();
    let indicesGen = 0;
    let lastCanvasHover = null; // { x, y }
    let effectiveRemappedColors = _sedApplyRemapToPalette(curPalColors, _sedGetRemapRgb(remapId));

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
        const fIdx = Math.max(0, Math.min(total - 1, currentFrame));
        const pairIdx = getPairedShadowIndex(fIdx);
        let sampleIdx = 0;
        let isShadowOverlay = false;

        if (shadowMode === 'shadowOnly') {
            const sIdx = pairIdx !== null ? pairIdx : fIdx;
            const sData = frameIndicesCache.get(sIdx);
            if (!sData) return;
            sampleIdx = _sedSampleSubrectIndex(sData, px, py);
            isShadowOverlay = sampleIdx !== 0;
        } else if (shadowMode === 'composite') {
            const mData = frameIndicesCache.get(fIdx);
            if (!mData) return;
            const spIdx = _sedSampleSubrectIndex(mData, px, py);
            if (spIdx !== 0) {
                sampleIdx = spIdx;
            } else if (pairIdx !== null) {
                const sData = frameIndicesCache.get(pairIdx);
                const shIdx = sData ? _sedSampleSubrectIndex(sData, px, py) : 0;
                if (shIdx !== 0) {
                    sampleIdx = shIdx;
                    isShadowOverlay = true;
                }
            }
        } else {
            const mData = frameIndicesCache.get(fIdx);
            if (!mData) return;
            sampleIdx = _sedSampleSubrectIndex(mData, px, py);
        }

        const rgb = effectiveRemappedColors[sampleIdx] || [0, 0, 0];
        const hex = _sedRgbToHex(rgb).toUpperCase();
        eyeBarEl.classList.remove('is-idle');
        if (sampleIdx === 0 && transparentZero) {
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
            const role = _sedRoleForPaletteIndex(sampleIdx);
            if (role) {
                eyeTagEl.className = `shp-eye-tag ${role.cls}`;
                eyeTagEl.textContent = role.label;
                eyeTagEl.hidden = false;
            } else {
                eyeTagEl.hidden = true;
            }
        }
    };

    let mainPalPicker = null;
    let repalPicker = null;

    const syncRemappedColors = () => {
        effectiveRemappedColors = _sedApplyRemapToPalette(getPreviewPalColors(), _sedGetRemapRgb(remapId));
        if (mainPalPicker) {
            const shownPal = hoverPalColors ? hoverPalette : curPalette;
            mainPalPicker.sync(shownPal, effectiveRemappedColors);
        }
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
        const promise = api.getShpFrameIndices({ sessionId: editSessionId, frameIndex: frameIdx })
            .then((buf) => {
                if (closed || myGen !== indicesGen) return null;
                const decoded = _sedDecodeFrameIndices(buf);
                if (decoded) {
                    if (frameIndicesCache.size >= _SED_MAX_INDICES_CACHE) {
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

    const ensureFrameIndicesLoaded = (frameIdx) => {
        const total = Math.max(0, Number(info.frameCount) || 0);
        if (total <= 0 || closed) return;
        const fIdx = Math.max(0, Math.min(total - 1, frameIdx));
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
            if (!closed && lastCanvasHover && currentFrame === fIdx) {
                updateEyedropperAt(lastCanvasHover.x, lastCanvasHover.y);
            }
        });
    };

    const invalidateFrameIndicesCache = () => {
        indicesGen += 1;
        frameIndicesCache.clear();
        inFlightIndices.clear();
    };

    const updateTitleBar = () => {
        if (!headerTitleEl) return;
        headerTitleEl.innerHTML = `${escapeHtml(`${t('shp_ed_title')} — ${entry.name}`)}${dirty ? '<span class="shp-editor-dirty-dot"></span>' : ''}`;
    };

    const applyCanvasScale = () => {
        if (!canvasEl || !stageEl) return;
        const w = Math.max(1, Number(info.width) || canvasEl.width || 1);
        const h = Math.max(1, Number(info.height) || canvasEl.height || 1);
        const dpr = getDevicePixelRatio();
        let scale = 1;
        if (zoom === 'fit') {
            const availPhysW = Math.max(80, Math.floor(((stageEl.clientWidth || 420) - 44) * dpr));
            const availPhysH = Math.max(80, Math.floor(((stageEl.clientHeight || 360) - 44) * dpr));
            const f = Math.min(availPhysW / w, availPhysH / h);
            scale = f >= 1 ? Math.max(1, Math.min(8, Math.floor(f))) : Math.max(0.1, f);
        } else {
            scale = Math.max(1, Math.min(8, Number(zoom) || 1));
        }
        const physW = Math.max(1, Math.round(w * scale));
        const physH = Math.max(1, Math.round(h * scale));
        const cssW = physW / dpr;
        const cssH = physH / dpr;
        canvasEl.style.width = `${cssW}px`;
        canvasEl.style.height = `${cssH}px`;
        if (canvasWrapEl) {
            canvasWrapEl.style.width = `${cssW}px`;
            canvasWrapEl.style.height = `${cssH}px`;
        }
        if (gridOvEl) {
            const canShow = showGrid && scale >= 2;
            gridOvEl.hidden = !canShow;
            if (canShow) {
                if (gridOvEl.width !== physW || gridOvEl.height !== physH) {
                    gridOvEl.width = physW;
                    gridOvEl.height = physH;
                }
                gridOvEl.style.width = `${cssW}px`;
                gridOvEl.style.height = `${cssH}px`;
                const gg = gridOvEl.getContext('2d');
                if (gg) {
                    gg.clearRect(0, 0, physW, physH);
                    gg.fillStyle = 'rgba(255, 255, 255, 0.14)';
                    for (let gx = 1; gx < w; gx++) {
                        gg.fillRect(Math.round(gx * scale), 0, 1, physH);
                    }
                    for (let gy = 1; gy < h; gy++) {
                        gg.fillRect(0, Math.round(gy * scale), physW, 1);
                    }
                }
            }
        }
        if (crossOvEl) crossOvEl.hidden = !showCrosshair;
        if (bboxOvEl) {
            const fm = Array.isArray(info.frames) ? info.frames[currentFrame] : null;
            if (!showBbox || !fm || fm.isEmpty || fm.cw <= 0 || fm.ch <= 0 || w <= 0 || h <= 0) {
                bboxOvEl.hidden = true;
            } else {
                bboxOvEl.hidden = false;
                bboxOvEl.style.left = `${(fm.cx / w) * 100}%`;
                bboxOvEl.style.top = `${(fm.cy / h) * 100}%`;
                bboxOvEl.style.width = `${(fm.cw / w) * 100}%`;
                bboxOvEl.style.height = `${(fm.ch / h) * 100}%`;
            }
        }
        snapElementToPixel(canvasWrapEl || canvasEl);
        requestAnimationFrame(() => {
            if (!closed) snapElementToPixel(canvasWrapEl || canvasEl);
        });
    };

    let isScrubbingSlider = false;

    const syncControlsState = () => {
        const ro = !!info.readOnly;
        const total = Math.max(0, Number(info.frameCount) || 0);
        const selCount = getSelectedSorted().length;
        const fm = (Array.isArray(info.frames) && info.frames[currentFrame]) ? info.frames[currentFrame] : null;

        updateTitleBar();
        if (roBannerEl) roBannerEl.hidden = !ro;
        if (undoBtn) undoBtn.disabled = ro || !info.canUndo;
        if (redoBtn) redoBtn.disabled = ro || !info.canRedo;
        if (insertImgsBtn) insertImgsBtn.disabled = ro;
        if (insertEmptyBtn) insertEmptyBtn.disabled = ro;
        if (dupBtn) dupBtn.disabled = ro || total === 0;
        if (delBtn) delBtn.disabled = ro || total <= 1 || selCount >= total;
        if (copyBtn) copyBtn.disabled = total === 0;
        if (pasteBtn) pasteBtn.disabled = ro || !clipSummary;
        if (flipHBtn) flipHBtn.disabled = ro || total === 0;
        if (flipVBtn) flipVBtn.disabled = ro || total === 0;
        if (centerBtn) centerBtn.disabled = ro || total === 0;
        if (autoTrimBtn) autoTrimBtn.disabled = ro || total === 0;
        if (resizeCanvasBtn) resizeCanvasBtn.disabled = ro || total === 0;
        if (resizeImgBtn) resizeImgBtn.disabled = ro || total === 0;
        if (formatSel) {
            formatSel.disabled = ro;
            if (info.format === 'td' || info.format === 'ts') formatSel.value = info.format;
        }
        if (saveBtn) saveBtn.disabled = ro;
        if (saveAsBtn) saveAsBtn.disabled = total === 0;

        if (clipPillEl) {
            if (clipSummary) {
                clipPillEl.hidden = false;
                clipPillEl.textContent = t('shp_ed_clip_pill', {
                    count: clipSummary.frameCount,
                    w: clipSummary.width,
                    h: clipSummary.height
                });
            } else {
                clipPillEl.hidden = true;
            }
        }

        if (sidebarCountEl) {
            sidebarCountEl.textContent = selCount > 1 ? `${selCount}/${total}` : `${total}`;
        }
        const hasEven = hasEvenShadows();
        if (!hasEven && treatSecondHalfAsShadows) {
            treatSecondHalfAsShadows = false;
        }
        const showSh = hasEven && treatSecondHalfAsShadows;
        if (!showSh && shadowMode !== 'normal') {
            shadowMode = 'normal';
        }
        if (shadowHalfBtn) {
            shadowHalfBtn.hidden = !hasEven;
            shadowHalfBtn.classList.toggle('active', showSh);
            shadowHalfBtn.setAttribute('aria-pressed', showSh ? 'true' : 'false');
        }
        if (shadowGroupEl) {
            shadowGroupEl.hidden = !showSh;
        }
        dialog.querySelectorAll('[data-sed-shadow]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-sed-shadow') === shadowMode);
        });
        if (radarCardEl) radarCardEl.hidden = info.format !== 'ts';
        if (radarColorInput && fm && Array.isArray(fm.radarColor)) {
            radarColorInput.value = _sedRgbToHex(fm.radarColor);
        }
        if (radarApplyBtn) radarApplyBtn.disabled = ro || total === 0;
        if (radarAutoBtn) radarAutoBtn.disabled = ro || total === 0;
        if (genShadowsBtn) genShadowsBtn.disabled = ro || total === 0;
        if (stripShadowsBtn) stripShadowsBtn.disabled = ro || !hasEvenShadows();
        if (toShadowMaskBtn) toShadowMaskBtn.disabled = ro || total === 0;
        if (swapBtn) swapBtn.disabled = ro || total === 0;
        if (repalApplyBtn) repalApplyBtn.disabled = ro || total === 0 || palList.length === 0;
        dialog.querySelectorAll('[data-sed-nudge], [data-sed-nudge-center]').forEach((b) => {
            b.disabled = ro || total === 0;
        });

        if (playBtn) {
            playBtn.innerHTML = isPlaying ? ICONS.pause : ICONS.play;
            playBtn.classList.toggle('active', isPlaying);
            playBtn.disabled = getPlayableCount() <= 1;
        }
        if (sliderEl) {
            const maxStr = String(Math.max(0, total - 1));
            if (sliderEl.max !== maxStr) sliderEl.max = maxStr;
            if (!isScrubbingSlider) {
                sliderEl.value = String(Math.max(0, Math.min(total - 1, currentFrame)));
            }
            sliderEl.disabled = total <= 1;
        }
        if (frameReadoutEl) {
            frameReadoutEl.textContent = total > 0
                ? t('shp_frame_readout', { current: currentFrame + 1, total })
                : t('shp_frame_readout', { current: 0, total: 0 });
        }
        if (statusDimsEl) statusDimsEl.textContent = `${info.width}×${info.height}`;
        if (statusBboxEl) {
            statusBboxEl.textContent = fm
                ? (fm.isEmpty ? t('shp_comp_empty') : `(${fm.cx},${fm.cy}) ${fm.cw}×${fm.ch} · ${_sedFormatComp(fm.compression)}`)
                : '';
        }
        if (infoGridEl) {
            const rows = [
                [t('shp_spec_format'), info.formatLabel || String(info.format || '').toUpperCase()],
                [t('shp_spec_dims'), `${info.width} × ${info.height}`],
                [t('shp_spec_frames'), String(total)],
                [t('shp_ed_selected'), String(selCount)]
            ];
            if (fm) {
                rows.push([t('shp_spec_compression'), _sedFormatComp(fm.compression)]);
                rows.push([t('shp_spec_bbox'), fm.isEmpty ? t('shp_comp_empty') : `${fm.cx},${fm.cy} · ${fm.cw}×${fm.ch}`]);
            }
            infoGridEl.innerHTML = rows.map(([k, v]) => (
                `<span class="shp-editor-prop-key">${escapeHtml(k)}</span><span class="shp-editor-prop-val">${escapeHtml(v)}</span>`
            )).join('');
        }
    };

    const updateFrameCardClasses = () => {
        if (!frameListEl) return;
        frameListEl.querySelectorAll('.shp-editor-frame-card').forEach((card) => {
            const idx = Number(card.getAttribute('data-frame-idx'));
            card.classList.toggle('active', idx === currentFrame);
            card.classList.toggle('selected', selectedSet.has(idx));
        });
    };

    const renderFrame = async () => {
        if (closed || !canvasEl) return;
        if (info.frameCount <= 0) {
            if (emptyOvEl) emptyOvEl.hidden = false;
            if (canvasWrapEl) canvasWrapEl.hidden = true;
            return;
        }
        if (isRenderingFrame) {
            pendingRender = true;
            return;
        }
        isRenderingFrame = true;
        try {
            do {
                pendingRender = false;
                const idx = Math.max(0, Math.min(info.frameCount - 1, currentFrame));
                const raw = await api.renderShpFrame({
                    sessionId: editSessionId,
                    frameIndex: idx,
                    paletteColorsRgb8: getPreviewPalColors(),
                    transparentZero,
                    remapRgb: _sedGetRemapRgb(remapId),
                    shadowMode,
                    bgRgba: transparentZero ? [0, 0, 0, 0] : _sedGetBgRgba(bgMode)
                });
                if (closed) return;
                const decoded = _sedDecodeBinaryRgba(raw);
                const w = Math.max(1, decoded.width);
                const h = Math.max(1, decoded.height);
                if (canvasEl.width !== w || canvasEl.height !== h) {
                    canvasEl.width = w;
                    canvasEl.height = h;
                    cachedImgData = null;
                }
                const c2d = canvasEl.getContext('2d');
                if (c2d && decoded.rgba.length === w * h * 4) {
                    if (!cachedImgData || cachedImgData.width !== w || cachedImgData.height !== h) {
                        cachedImgData = c2d.createImageData(w, h);
                    }
                    cachedImgData.data.set(decoded.rgba);
                    c2d.putImageData(cachedImgData, 0, 0);
                }
                const fm = Array.isArray(info.frames) ? info.frames[idx] : null;
                if (emptyOvEl) emptyOvEl.hidden = !(fm && fm.isEmpty && shadowMode !== 'composite');
                if (canvasWrapEl) canvasWrapEl.hidden = false;
                applyCanvasScale();
                if (!isPlaying) {
                    ensureFrameIndicesLoaded(idx);
                }
            } while (pendingRender && !closed);
        } catch (err) {
            if (!closed) console.warn('[shp_editor_dialog] renderShpFrame failed:', err);
        } finally {
            isRenderingFrame = false;
        }
    };

    const stopPlayback = (rewind = false) => {
        isPlaying = false;
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
        if (rewind && info.frameCount > 0) {
            currentFrame = 0;
            selectedSet = new Set([0]);
            selectionAnchor = 0;
            updateFrameCardClasses();
            renderFrame();
        } else {
            ensureFrameIndicesLoaded(currentFrame);
        }
        syncControlsState();
    };

    const tickPlayback = (nowMs) => {
        if (closed || !isPlaying) { rafId = null; return; }
        const playable = getPlayableCount();
        if (playable <= 1) { stopPlayback(false); return; }
        const interval = 1000 / Math.max(1, fps);
        if (nowMs - lastTickMs >= interval) {
            const steps = Math.max(1, Math.floor((nowMs - lastTickMs) / interval));
            lastTickMs += steps * interval;
            let next = currentFrame + steps;
            if (next >= playable) {
                if (loop) {
                    next = next % playable;
                } else {
                    currentFrame = playable - 1;
                    updateFrameCardClasses();
                    syncControlsState();
                    renderFrame();
                    stopPlayback(false);
                    return;
                }
            }
            currentFrame = next;
            updateFrameCardClasses();
            syncControlsState();
            renderFrame();
        }
        rafId = requestAnimationFrame(tickPlayback);
    };

    const togglePlayback = () => {
        if (isPlaying) { stopPlayback(false); return; }
        const playable = getPlayableCount();
        if (playable <= 1) return;
        if (currentFrame >= playable - 1 && !loop) currentFrame = 0;
        isPlaying = true;
        lastTickMs = performance.now();
        syncControlsState();
        rafId = requestAnimationFrame(tickPlayback);
    };

    const stepFrame = (delta) => {
        if (info.frameCount <= 1) return;
        stopPlayback(false);
        const limit = Math.max(1, getPlayableCount());
        currentFrame = ((currentFrame + delta) % limit + limit) % limit;
        selectedSet = new Set([currentFrame]);
        selectionAnchor = currentFrame;
        updateFrameCardClasses();
        syncControlsState();
        renderFrame();
    };

    const applyUpdatedInfo = async (nextInfo, markDirty = true) => {
        if (!nextInfo) return;
        info = nextInfo;
        if (markDirty) dirty = true;
        invalidateFrameIndicesCache();
        const total = Math.max(0, Number(info.frameCount) || 0);
        if (total === 0) {
            currentFrame = 0;
            selectedSet.clear();
        } else {
            currentFrame = Math.max(0, Math.min(total - 1, currentFrame));
            const pruned = Array.from(selectedSet).filter((i) => i >= 0 && i < total);
            selectedSet = new Set(pruned.length > 0 ? pruned : [currentFrame]);
            selectionAnchor = Math.max(0, Math.min(total - 1, selectionAnchor));
        }
        syncControlsState();
        await renderFrame();
        rebuildFrameList();
    };

    const runEditOp = async (op) => {
        if (info.readOnly || closed) return false;
        stopPlayback(false);
        try {
            const nextInfo = await api.shpEditFrames({
                sessionId: editSessionId,
                op,
                paletteColorsRgb8: curPalColors
            });
            if (closed) return false;
            await applyUpdatedInfo(nextInfo, true);
            return true;
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_ed_op_error'), 'error', 4800);
            return false;
        }
    };

    const rebuildFrameList = async () => {
        if (!frameListEl || closed) return;
        const myGen = ++thumbGen;
        const total = Math.max(0, Number(info.frameCount) || 0);
        const half = (hasEvenShadows() && treatSecondHalfAsShadows) ? Math.floor(total / 2) : -1;
        const frames = Array.isArray(info.frames) ? info.frames : [];

        const html = [];
        for (let i = 0; i < total; i++) {
            if (i === half) {
                html.push(`<div class="shp-editor-shadow-sep">${escapeHtml(t('shp_shadow_divider'))}</div>`);
            }
            const fm = frames[i];
            const isSh = half > 0 && i >= half;
            const isEmp = !!(fm && fm.isEmpty);
            const cls = [
                'shp-editor-frame-card',
                i === currentFrame ? 'active' : '',
                selectedSet.has(i) ? 'selected' : '',
                isSh ? 'is-shadow' : '',
                isEmp ? 'is-empty' : ''
            ].filter(Boolean).join(' ');
            const tip = fm
                ? (fm.isEmpty
                    ? `#${i + 1} · ${t('shp_comp_empty')}`
                    : `#${i + 1} · ${fm.cw}×${fm.ch} (${fm.cx},${fm.cy}) · ${_sedFormatComp(fm.compression)}`)
                : `#${i + 1}`;
            html.push(
                `<div class="${cls}" data-frame-idx="${i}" data-tooltip="${escapeHtml(tip)}"><canvas class="shp-thumb-canvas" data-sed-thumb="${i}" width="48" height="48"></canvas><span class="shp-thumb-idx">${i + 1}</span></div>`
            );
        }
        frameListEl.innerHTML = html.join('');
        refreshTooltips(frameListEl);

        // Pointer-based selection & drag-and-drop reorder (no HTML5 draggable)
        let dragState = null;
        const clearDropIndicators = () => {
            frameListEl.querySelectorAll('.drop-before, .drop-after, .dragging').forEach((el) => {
                el.classList.remove('drop-before', 'drop-after', 'dragging');
            });
        };

        frameListEl.querySelectorAll('.shp-editor-frame-card').forEach((card) => {
            const idx = Number(card.getAttribute('data-frame-idx'));
            card.addEventListener('pointerdown', (e) => {
                if (e.button !== 0) return;
                dragState = {
                    originIdx: idx,
                    startX: e.clientX,
                    startY: e.clientY,
                    active: false,
                    movedIndices: [],
                    dropTargetIdx: -1,
                    placeAfter: false,
                    pointerId: e.pointerId,
                    cardEl: card
                };
            });

            card.addEventListener('click', (e) => {
                if (card.dataset.justDragged === '1') {
                    delete card.dataset.justDragged;
                    return;
                }
                stopPlayback(false);
                if (e.shiftKey) {
                    const a = Math.min(selectionAnchor, idx);
                    const b = Math.max(selectionAnchor, idx);
                    if (!e.ctrlKey && !e.metaKey) selectedSet.clear();
                    for (let k = a; k <= b; k++) selectedSet.add(k);
                } else if (e.ctrlKey || e.metaKey) {
                    if (selectedSet.has(idx) && selectedSet.size > 1) selectedSet.delete(idx);
                    else selectedSet.add(idx);
                    selectionAnchor = idx;
                } else {
                    selectedSet.clear();
                    selectedSet.add(idx);
                    selectionAnchor = idx;
                }
                currentFrame = idx;
                updateFrameCardClasses();
                syncControlsState();
                renderFrame();
            });
        });

        const onPointerMove = (e) => {
            if (!dragState || info.readOnly) return;
            const dx = e.clientX - dragState.startX;
            const dy = e.clientY - dragState.startY;
            if (!dragState.active) {
                if (Math.hypot(dx, dy) < 6) return;
                dragState.active = true;
                dragState.movedIndices = selectedSet.has(dragState.originIdx)
                    ? getSelectedSorted()
                    : [dragState.originIdx];
                dragState.movedIndices.forEach((mi) => {
                    const el = frameListEl.querySelector(`.shp-editor-frame-card[data-frame-idx="${mi}"]`);
                    if (el) el.classList.add('dragging');
                });
            }
            frameListEl.querySelectorAll('.drop-before, .drop-after').forEach((el) => {
                el.classList.remove('drop-before', 'drop-after');
            });
            const hit = document.elementFromPoint(e.clientX, e.clientY);
            const targetCard = hit && hit.closest ? hit.closest('.shp-editor-frame-card') : null;
            if (!targetCard || !frameListEl.contains(targetCard)) {
                dragState.dropTargetIdx = -1;
                return;
            }
            const tIdx = Number(targetCard.getAttribute('data-frame-idx'));
            const r = targetCard.getBoundingClientRect();
            const after = e.clientX >= r.left + r.width / 2;
            dragState.dropTargetIdx = tIdx;
            dragState.placeAfter = after;
            targetCard.classList.add(after ? 'drop-after' : 'drop-before');
        };

        const onPointerUp = () => {
            if (!dragState) return;
            const st = dragState;
            dragState = null;
            clearDropIndicators();
            if (!st.active) return;
            if (st.cardEl) st.cardEl.dataset.justDragged = '1';
            if (st.dropTargetIdx < 0 || info.readOnly) return;
            const newOrder = _sedBuildReorderedOrder(info.frameCount, st.movedIndices, st.dropTargetIdx, st.placeAfter);
            if (!newOrder) return;
            runEditOp({ kind: 'reorder', newOrder });
        };

        frameListEl.onpointermove = onPointerMove;
        frameListEl.onpointerup = onPointerUp;
        frameListEl.onpointercancel = onPointerUp;

        const dpr = getDevicePixelRatio();
        const maxThumbPhys = Math.min(128, Math.max(16, Math.round(48 * dpr)));
        for (let start = 0; start < total; start += _SED_THUMB_BATCH_SIZE) {
            if (closed || myGen !== thumbGen) return;
            const count = Math.min(_SED_THUMB_BATCH_SIZE, total - start);
            try {
                const raw = await api.renderShpThumbnails({
                    sessionId: editSessionId,
                    startIndex: start,
                    count,
                    thumbSize: maxThumbPhys,
                    paletteColorsRgb8: curPalColors,
                    transparentZero,
                    remapRgb: _sedGetRemapRgb(remapId),
                    shadowMode: shadowMode === 'composite' ? 'normal' : shadowMode
                });
                if (closed || myGen !== thumbGen) return;
                const thumbs = _sedDecodeBinaryThumbnails(raw);
                for (let j = 0; j < thumbs.length; j++) {
                    const th = thumbs[j];
                    const cEl = frameListEl.querySelector(`[data-sed-thumb="${th.frameIndex}"]`);
                    if (!cEl || th.width <= 0 || th.height <= 0) continue;
                    cEl.width = maxThumbPhys;
                    cEl.height = maxThumbPhys;
                    cEl.style.width = `${maxThumbPhys / dpr}px`;
                    cEl.style.height = `${maxThumbPhys / dpr}px`;
                    const c2d = cEl.getContext('2d');
                    if (c2d && th.rgba.length === th.width * th.height * 4) {
                        c2d.clearRect(0, 0, maxThumbPhys, maxThumbPhys);
                        const imgData = new ImageData(new Uint8ClampedArray(th.rgba), th.width, th.height);
                        if (th.width <= maxThumbPhys && th.height <= maxThumbPhys) {
                            const dx = Math.floor((maxThumbPhys - th.width) / 2);
                            const dy = Math.floor((maxThumbPhys - th.height) / 2);
                            c2d.putImageData(imgData, dx, dy);
                        } else {
                            const fitS = Math.min(1, maxThumbPhys / th.width, maxThumbPhys / th.height);
                            const drawW = Math.max(1, Math.round(th.width * fitS));
                            const drawH = Math.max(1, Math.round(th.height * fitS));
                            const dx = Math.floor((maxThumbPhys - drawW) / 2);
                            const dy = Math.floor((maxThumbPhys - drawH) / 2);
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
                console.warn('[shp_editor_dialog] renderShpThumbnails warning:', err);
                break;
            }
            await new Promise((r) => setTimeout(r, 0));
        }
    };

    const doUndo = async () => {
        if (info.readOnly || !info.canUndo || closed) return;
        stopPlayback(false);
        try {
            const nextInfo = await api.shpSessionUndo({ sessionId: editSessionId });
            await applyUpdatedInfo(nextInfo, true);
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_ed_op_error'), 'error', 4200);
        }
    };

    const doRedo = async () => {
        if (info.readOnly || !info.canRedo || closed) return;
        stopPlayback(false);
        try {
            const nextInfo = await api.shpSessionRedo({ sessionId: editSessionId });
            await applyUpdatedInfo(nextInfo, true);
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_ed_op_error'), 'error', 4200);
        }
    };

    const doCopyFrames = async (includePairedShadows = false) => {
        const frameIndices = getSelectedSorted();
        if (frameIndices.length === 0) return;
        try {
            clipSummary = await api.shpClipboardCopy({
                sessionId: editSessionId,
                frameIndices,
                includePairedShadows: !!(includePairedShadows && treatSecondHalfAsShadows && hasEvenShadows()),
                sourcePaletteRgb8: curPalColors,
                sourceName: entry.name
            });
            syncControlsState();
            showNotification(t('shp_clip_copied', { count: frameIndices.length }), 'success', 2600);
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_clip_error'), 'error', 4200);
        }
    };

    const doPasteFrames = async () => {
        if (info.readOnly || closed) return;
        const latestClip = await api.shpClipboardInfo().catch(() => null);
        clipSummary = latestClip;
        if (!latestClip) {
            syncControlsState();
            showNotification(t('shp_clip_empty'), 'info', 2500);
            return;
        }
        const dlgRes = await showShpPasteOptionsDialog({
            clipSummary: latestClip,
            targetInfo: info,
            currentFrame
        });
        if (!dlgRes || closed) return;
        stopPlayback(false);
        try {
            const nextInfo = await api.shpClipboardPaste({
                sessionId: editSessionId,
                insertAt: currentFrame,
                mode: dlgRes.mode || 'insertAfter',
                fitMode: dlgRes.fitMode || 'center',
                resizeAlg: dlgRes.resizeAlg || 'nearest',
                paletteMode: dlgRes.paletteMode || 'directIndex',
                targetPaletteRgb8: curPalColors,
                protectRemapBand: dlgRes.protectRemapBand !== false,
                pastePairedShadows: !!dlgRes.pastePairedShadows
            });
            await applyUpdatedInfo(nextInfo, true);
            showNotification(t('shp_ed_pasted_toast', { count: latestClip.frameCount }), 'success', 2600);
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_clip_error'), 'error', 4800);
        }
    };

    const doInsertExternalImages = async () => {
        if (info.readOnly || closed) return;
        stopPlayback(false);
        let picked;
        try {
            picked = await api.shpPickExternalImages();
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_ed_op_error'), 'error', 4200);
            return;
        }
        if (!Array.isArray(picked) || picked.length === 0 || closed) return;

        let detectedSequence = null;
        if (picked.length === 1) {
            const dir = dirnameOfPath(picked[0]);
            const anchorName = basenameOfPath(picked[0]);
            if (dir && anchorName) {
                try {
                    const seq = await api.detectImageSequence({
                        location: { kind: 'dir', path: dir },
                        anchorName
                    });
                    if (seq && Array.isArray(seq.names) && seq.names.length > 1) {
                        detectedSequence = seq;
                    }
                } catch (_) {}
            }
        }

        const hasGif = picked.some((p) => /\.gif$/i.test(String(p || '')));
        const dlgRes = await showShpInsertImagesDialog({
            fileNames: picked.map((p) => basenameOfPath(p)),
            targetInfo: info,
            currentFrame,
            hasGif,
            detectedSequence
        });
        if (!dlgRes || closed) return;

        let finalPaths = picked;
        if (detectedSequence && dlgRes.useFullSequence) {
            const dir = dirnameOfPath(picked[0]);
            finalPaths = detectedSequence.names.map((nm) => joinDiskPath(dir, nm));
        }

        const sources = finalPaths.map((p) => ({ kind: 'disk', path: p }));
        const insertAt = dlgRes.position === 'after' ? currentFrame + 1 : currentFrame;

        try {
            const nextInfo = await api.shpInsertExternalImages({
                sessionId: editSessionId,
                sources,
                insertAt,
                replace: !!dlgRes.replace,
                expandGif: dlgRes.expandGif !== false,
                paletteColorsRgb8: curPalColors,
                applyMode: dlgRes.applyMode || 'perceptualRedmean',
                fitMode: dlgRes.fitMode || 'center',
                resizeAlg: dlgRes.resizeAlg || 'nearest',
                alphaThreshold: Math.max(0, Math.min(255, Number(dlgRes.alphaThreshold ?? 128))),
                colorKey: dlgRes.colorKey || { kind: 'none' },
                colorKeyTolerance: Math.max(0, Math.min(255, Number(dlgRes.colorKeyTolerance ?? 8))),
                protectRemapBand: dlgRes.protectRemapBand !== false
            });
            await applyUpdatedInfo(nextInfo, true);
            showNotification(t('shp_ed_inserted_toast', { count: sources.length }), 'success', 2800);
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_ed_op_error'), 'error', 4800);
        }
    };

    const doSave = async (saveAs = false) => {
        if (closed) return false;
        let destLocation = cloneLocation(pane.location);
        let fileName = entry.name;
        let outputFormat = info.format === 'td' ? 'td' : 'ts';
        let conflictPolicy = 'overwrite';
        let useCompression = true;
        let autoTrim = true;
        let autoRadar = true;

        if (saveAs) {
            const { stem } = _dlgSplitStemExt(entry.name);
            const res = await _sedShowSaveAsDialog({
                defaultFileName: `${stem}_edit.shp`,
                defaultDestLocation: cloneLocation(pane.location),
                partnerLocation: getPartnerLocation(),
                defaultFormat: outputFormat
            });
            if (!res || closed) return false;
            destLocation = res.destLocation;
            fileName = res.fileName;
            outputFormat = res.outputFormat;
            conflictPolicy = res.conflictPolicy;
            useCompression = res.useCompression;
            autoTrim = res.autoTrim;
            autoRadar = res.autoRadar;
        } else if (info.readOnly) {
            return false;
        }

        const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
            ? pane.generation
            : null;

        try {
            const saved = await api.shpSaveSession({
                sessionId: editSessionId,
                destLocation,
                fileName,
                outputFormat,
                useCompression,
                autoTrim,
                autoRadar,
                paletteColorsRgb8: curPalColors,
                conflictPolicy,
                expectedDestGeneration,
                sourcePaneId: pane.id
            });
            if (saved && saved.transferResult && saved.transferResult.status === 'swapLocked') {
                const recovered = await handleSwapLockedResult(saved.transferResult, pane);
                if (!recovered || recovered.status === 'cancelled') return false;
            }
            const savedName = (saved && saved.savedName) ? saved.savedName : fileName;
            dirty = false;
            everSaved = true;
            lastSavedInfo = { destLocation, savedName };
            syncControlsState();
            showNotification(t('shp_ed_saved_toast', { name: savedName }), 'success', 3400);
            if (typeof onSaved === 'function') {
                await onSaved(lastSavedInfo);
            }
            return true;
        } catch (err) {
            showNotification(err && err.message ? err.message : t('shp_ed_save_error'), 'error', 5200);
            return false;
        }
    };

    const snapEditorThumbs = () => {
        if (!frameListEl) return;
        frameListEl.querySelectorAll('canvas[data-sed-thumb]').forEach(snapElementToPixel);
    };

    const resizeObserver = typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (closed) return;
            if (zoom === 'fit') applyCanvasScale();
            else snapElementToPixel(canvasWrapEl || canvasEl);
            snapEditorThumbs();
        })
        : null;
    if (resizeObserver && stageEl) resizeObserver.observe(stageEl);

    const unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (closed) return;
        if (dprChanged) {
            applyCanvasScale();
            renderFrameList();
        } else {
            snapElementToPixel(canvasWrapEl || canvasEl);
            snapEditorThumbs();
        }
    });

    return new Promise((resolve) => {
        const forceClose = () => {
            if (closed) return;
            closed = true;
            isPlaying = false;
            if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
            thumbGen += 1;
            if (resizeObserver) {
                try { resizeObserver.disconnect(); } catch (_) {}
            }
            if (typeof unsubDpr === 'function') {
                try { unsubDpr(); } catch (_) {}
            }
            if (ownsSession && editSessionId) {
                api.closeShpSession({ sessionId: editSessionId }).catch(() => {});
            }
            try { if (dialog.open) dialog.close(); } catch (_) {}
            if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
            resolve({ saved: everSaved, savedInfo: lastSavedInfo });
        };

        const attemptClose = async () => {
            if (closed) return;
            if (dirty) {
                const ok = await _sedShowConfirmDiscardDialog();
                if (!ok) return;
            }
            forceClose();
        };

        if (hdrCloseBtn) hdrCloseBtn.addEventListener('click', attemptClose);
        if (closeFooterBtn) closeFooterBtn.addEventListener('click', attemptClose);
        dialog.addEventListener('cancel', (e) => {
            e.preventDefault();
            if (_dlgClosePalettePopovers(dialog, true)) return;
            attemptClose();
        });

        // Keyboard shortcuts scoped cleanly inside the modal editor
        dialog.addEventListener('keydown', (e) => {
            const ctrl = e.ctrlKey || e.metaKey;
            const k = String(e.key || '').toLowerCase();
            if (_sedIsEditableEl(e.target)) return;

            if (ctrl && !e.altKey && !e.shiftKey && k === 'z') {
                e.preventDefault(); doUndo(); return;
            }
            if (ctrl && !e.altKey && (k === 'y' || (e.shiftKey && k === 'z'))) {
                e.preventDefault(); doRedo(); return;
            }
            if (ctrl && !e.altKey && !e.shiftKey && k === 's') {
                e.preventDefault(); if (!info.readOnly) doSave(false); return;
            }
            if (ctrl && !e.altKey && !e.shiftKey && k === 'c') {
                e.preventDefault(); doCopyFrames(false); return;
            }
            if (ctrl && !e.altKey && !e.shiftKey && k === 'v') {
                e.preventDefault(); doPasteFrames(); return;
            }
            if (ctrl && !e.altKey && !e.shiftKey && k === 'd') {
                e.preventDefault();
                if (!info.readOnly && info.frameCount > 0) runEditOp({ kind: 'duplicate', frameIndices: getSelectedSorted() });
                return;
            }
            if (ctrl && !e.altKey && !e.shiftKey && k === 'a') {
                e.preventDefault();
                selectedSet = new Set();
                for (let i = 0; i < info.frameCount; i++) selectedSet.add(i);
                updateFrameCardClasses();
                syncControlsState();
                return;
            }
            if (!ctrl && !e.altKey && !e.shiftKey && (e.key === 'Delete' || e.code === 'Delete')) {
                const sel = getSelectedSorted();
                if (!info.readOnly && info.frameCount > 1 && sel.length < info.frameCount) {
                    e.preventDefault();
                    runEditOp({ kind: 'delete', frameIndices: sel });
                }
                return;
            }
            if (!ctrl && !e.altKey && !e.shiftKey && (e.code === 'Space' || e.key === ' ')) {
                const tag = String(e.target && e.target.tagName || '').toLowerCase();
                if (!['button', 'a', 'select'].includes(tag)) {
                    e.preventDefault();
                    togglePlayback();
                }
                return;
            }
            if (!ctrl && !e.altKey && !e.shiftKey && e.key === 'ArrowLeft') {
                e.preventDefault(); stepFrame(-1); return;
            }
            if (!ctrl && !e.altKey && !e.shiftKey && e.key === 'ArrowRight') {
                e.preventDefault(); stepFrame(1);
            }
        });

        // Wire top toolbar buttons
        if (undoBtn) undoBtn.addEventListener('click', doUndo);
        if (redoBtn) redoBtn.addEventListener('click', doRedo);
        if (insertImgsBtn) insertImgsBtn.addEventListener('click', doInsertExternalImages);
        if (insertEmptyBtn) {
            insertEmptyBtn.addEventListener('click', () => runEditOp({
                kind: 'insertEmpty',
                insertAt: info.frameCount > 0 ? currentFrame + 1 : 0,
                count: 1
            }));
        }
        if (dupBtn) dupBtn.addEventListener('click', () => runEditOp({ kind: 'duplicate', frameIndices: getSelectedSorted() }));
        if (delBtn) {
            delBtn.addEventListener('click', () => {
                const sel = getSelectedSorted();
                if (info.frameCount <= 1 || sel.length >= info.frameCount) {
                    showNotification(t('shp_ed_err_keep_one'), 'warning', 3000);
                    return;
                }
                runEditOp({ kind: 'delete', frameIndices: sel });
            });
        }
        if (copyBtn) copyBtn.addEventListener('click', (e) => doCopyFrames(!!e.shiftKey));
        if (pasteBtn) pasteBtn.addEventListener('click', doPasteFrames);
        if (flipHBtn) flipHBtn.addEventListener('click', () => runEditOp({ kind: 'flip', frameIndices: getSelectedSorted(), horizontal: true, vertical: false }));
        if (flipVBtn) flipVBtn.addEventListener('click', () => runEditOp({ kind: 'flip', frameIndices: getSelectedSorted(), horizontal: false, vertical: true }));
        if (centerBtn) centerBtn.addEventListener('click', () => runEditOp({ kind: 'center', frameIndices: getSelectedSorted() }));
        if (autoTrimBtn) autoTrimBtn.addEventListener('click', () => runEditOp({ kind: 'autoTrimCanvas' }));
        if (resizeCanvasBtn) {
            resizeCanvasBtn.addEventListener('click', async () => {
                if (info.readOnly) return;
                const r = await showShpResizeCanvasDialog({ width: info.width, height: info.height });
                if (!r || closed) return;
                runEditOp({
                    kind: 'resizeCanvas',
                    width: r.width,
                    height: r.height,
                    anchor: r.anchor || 'center',
                    offsetX: Number(r.offsetX || 0),
                    offsetY: Number(r.offsetY || 0)
                });
            });
        }
        if (resizeImgBtn) {
            resizeImgBtn.addEventListener('click', async () => {
                if (info.readOnly) return;
                const r = await showShpResizeImageDialog({
                    width: info.width,
                    height: info.height,
                    currentFrame,
                    selectedFrames: getSelectedSorted(),
                    frameCount: info.frameCount
                });
                if (!r || closed) return;
                runEditOp({
                    kind: 'resizeImage',
                    width: r.width,
                    height: r.height,
                    algorithm: r.algorithm || 'nearest',
                    frameIndices: r.scope === 'all' ? null : (Array.isArray(r.frameIndices) ? r.frameIndices : getSelectedSorted()),
                    preserveZero: r.preserveZero !== false,
                    protectRemapBand: r.protectRemapBand !== false
                });
            });
        }
        if (formatSel) {
            formatSel.addEventListener('change', () => {
                const nextFmt = formatSel.value === 'td' ? 'td' : 'ts';
                if (nextFmt !== info.format) {
                    runEditOp({ kind: 'setFormat', format: nextFmt });
                }
            });
        }

        // Wire rich floating palette pickers (toolbar + Re-palette sidebar)
        mainPalPicker = _dlgBindPalettePicker({
            dialog,
            barEl: palBarEl,
            getPalettes: () => palList,
            setPalettes: (next) => { palList = next; },
            initialPalette: curPalette,
            allowGrayscale: true,
            defaultTooltip: t('tt_shp_palette'),
            discoverLocation: pane && pane.location ? pane.location : null,
            partnerLocation: getPartnerLocation(),
            getStripColors: () => effectiveRemappedColors,
            onHover: async (palObj) => {
                const g = ++hoverPalGen;
                const cols = await loadPalColors(palObj);
                if (closed || g !== hoverPalGen) return;
                hoverPalette = palObj || null;
                hoverPalColors = cols;
                syncRemappedColors();
                renderFrame();
            },
            onHoverEnd: () => {
                hoverPalGen += 1;
                if (hoverPalColors) {
                    hoverPalette = null;
                    hoverPalColors = null;
                    syncRemappedColors();
                    renderFrame();
                }
            },
            onChange: async (palObj) => {
                hoverPalGen += 1;
                hoverPalette = null;
                hoverPalColors = null;
                curPalette = palObj || null;
                curPalColors = await loadPalColors(curPalette);
                if (closed) return;
                syncRemappedColors();
                syncControlsState();
                renderFrame();
                rebuildFrameList();
            },
            onListChanged: () => {
                if (repalPicker) repalPicker.sync();
                syncControlsState();
            }
        });

        repalPicker = _dlgBindPalettePicker({
            dialog,
            barEl: repalBarEl,
            getPalettes: () => palList,
            setPalettes: (next) => { palList = next; },
            initialPalette: repalTargetPalette,
            allowGrayscale: true,
            defaultTooltip: t('shp_ed_repalette_label'),
            discoverLocation: pane && pane.location ? pane.location : null,
            partnerLocation: getPartnerLocation(),
            onChange: (palObj) => {
                repalTargetPalette = palObj || null;
            },
            onListChanged: () => {
                if (mainPalPicker) syncRemappedColors();
                syncControlsState();
            }
        });
        if (canvasEl) {
            canvasEl.addEventListener('mouseenter', () => {
                if (!isPlaying) ensureFrameIndicesLoaded(currentFrame);
            });
            canvasEl.addEventListener('mousemove', (e) => {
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
        if (zoomSel) {
            zoomSel.addEventListener('change', () => {
                zoom = zoomSel.value === 'fit' ? 'fit' : Number(zoomSel.value);
                persistEditorPrefs();
                applyCanvasScale();
            });
        }
        if (gridBtn) {
            gridBtn.addEventListener('click', () => {
                showGrid = !showGrid;
                gridBtn.classList.toggle('active', showGrid);
                persistEditorPrefs();
                applyCanvasScale();
            });
        }
        if (crossBtn) {
            crossBtn.addEventListener('click', () => {
                showCrosshair = !showCrosshair;
                crossBtn.classList.toggle('active', showCrosshair);
                persistEditorPrefs();
                applyCanvasScale();
            });
        }
        if (bboxBtn) {
            bboxBtn.addEventListener('click', () => {
                showBbox = !showBbox;
                bboxBtn.classList.toggle('active', showBbox);
                persistEditorPrefs();
                applyCanvasScale();
            });
        }
        if (bgBtn && stageEl) {
            bgBtn.addEventListener('click', () => {
                const i = _SED_BG_MODES.indexOf(bgMode);
                const next = _SED_BG_MODES[(i + 1) % _SED_BG_MODES.length];
                stageEl.classList.remove(`bg-${bgMode}`);
                bgMode = next;
                stageEl.classList.add(`bg-${next}`);
                bgBtn.setAttribute('data-bg-mode', next);
                persistEditorPrefs();
                if (!transparentZero) renderFrame();
            });
        }
        if (trans0Btn) {
            trans0Btn.addEventListener('click', () => {
                transparentZero = !transparentZero;
                trans0Btn.classList.toggle('active', transparentZero);
                persistEditorPrefs();
                syncRemappedColors();
                renderFrame();
                rebuildFrameList();
            });
        }
        dialog.querySelectorAll('[data-sed-remap]').forEach((btn) => {
            btn.addEventListener('click', () => {
                remapId = btn.getAttribute('data-sed-remap') || 'original';
                dialog.querySelectorAll('[data-sed-remap]').forEach((b) => b.classList.toggle('active', b === btn));
                persistEditorPrefs();
                syncRemappedColors();
                renderFrame();
                rebuildFrameList();
            });
        });
        if (shadowHalfBtn) {
            shadowHalfBtn.addEventListener('click', () => {
                if (!hasEvenShadows()) return;
                treatSecondHalfAsShadows = !treatSecondHalfAsShadows;
                if (!treatSecondHalfAsShadows) {
                    shadowMode = 'normal';
                }
                syncControlsState();
                renderFrame();
                if (!isPlaying) ensureFrameIndicesLoaded(currentFrame);
                rebuildFrameList();
            });
        }
        dialog.querySelectorAll('[data-sed-shadow]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (!hasEvenShadows() || !treatSecondHalfAsShadows) return;
                shadowMode = btn.getAttribute('data-sed-shadow') || 'normal';
                dialog.querySelectorAll('[data-sed-shadow]').forEach((b) => b.classList.toggle('active', b === btn));
                persistEditorPrefs(true);
                if (shadowMode === 'composite' && currentFrame >= getPlayableCount()) {
                    currentFrame = Math.max(0, getPlayableCount() - 1);
                }
                syncControlsState();
                renderFrame();
                if (!isPlaying) ensureFrameIndicesLoaded(currentFrame);
                rebuildFrameList();
            });
        });

        if (playBtn) playBtn.addEventListener('click', togglePlayback);
        if (stopBtn) stopBtn.addEventListener('click', () => stopPlayback(true));
        if (prevBtn) prevBtn.addEventListener('click', () => stepFrame(-1));
        if (nextBtn) nextBtn.addEventListener('click', () => stepFrame(1));
        if (loopBtn) {
            loopBtn.addEventListener('click', () => {
                loop = !loop;
                loopBtn.classList.toggle('active', loop);
                persistEditorPrefs();
            });
        }
        if (fpsSel) {
            fpsSel.addEventListener('change', () => {
                fps = Math.max(1, Number(fpsSel.value) || 15);
                persistEditorPrefs();
                lastTickMs = performance.now();
            });
        }
        if (sliderEl) {
            const applySliderFrame = (commit) => {
                const total = Math.max(0, Number(info.frameCount) || 0);
                if (total <= 0) return;
                const rawVal = Number(sliderEl.value);
                const idx = Number.isFinite(rawVal)
                    ? Math.max(0, Math.min(total - 1, Math.round(rawVal)))
                    : currentFrame;
                currentFrame = idx;
                selectedSet = new Set([idx]);
                selectionAnchor = idx;
                if (isPlaying) {
                    stopPlayback(false);
                }
                if (commit || !isScrubbingSlider) {
                    updateFrameCardClasses();
                    ensureFrameIndicesLoaded(idx);
                }
                syncControlsState();
                renderFrame();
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

        // Right sidebar controls
        dialog.querySelectorAll('[data-sed-step]').forEach((btn) => {
            btn.addEventListener('click', () => {
                nudgeStep = Math.max(1, Number(btn.getAttribute('data-sed-step')) || 1);
                dialog.querySelectorAll('[data-sed-step]').forEach((b) => b.classList.toggle('active', b === btn));
            });
        });
        dialog.querySelectorAll('[data-sed-nudge]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const parts = String(btn.getAttribute('data-sed-nudge') || '0,0').split(',');
                const dx = (Number(parts[0]) || 0) * nudgeStep;
                const dy = (Number(parts[1]) || 0) * nudgeStep;
                runEditOp({ kind: 'shift', frameIndices: getSelectedSorted(), dx, dy });
            });
        });
        if (nudgeCenterBtn) nudgeCenterBtn.addEventListener('click', () => runEditOp({ kind: 'center', frameIndices: getSelectedSorted() }));

        if (radarApplyBtn && radarColorInput) {
            radarApplyBtn.addEventListener('click', () => {
                runEditOp({
                    kind: 'setRadarColor',
                    frameIndices: getSelectedSorted(),
                    rgb: _sedHexToRgb(radarColorInput.value, [0, 0, 0])
                });
            });
        }
        if (radarAutoBtn) {
            radarAutoBtn.addEventListener('click', () => runEditOp({
                kind: 'autoRadarColor',
                frameIndices: getSelectedSorted()
            }));
        }

        if (genShadowsBtn) genShadowsBtn.addEventListener('click', () => runEditOp({ kind: 'generateEmptyShadows' }));
        if (stripShadowsBtn) stripShadowsBtn.addEventListener('click', () => runEditOp({ kind: 'stripShadowHalf' }));
        if (toShadowMaskBtn) {
            toShadowMaskBtn.addEventListener('click', () => runEditOp({
                kind: 'convertToShadowMask',
                frameIndices: getSelectedSorted(),
                shadowIndex: 1
            }));
        }

        if (swapBtn && swapFromInput && swapToInput) {
            swapBtn.addEventListener('click', () => {
                const fromIndex = Math.max(0, Math.min(255, Math.round(Number(swapFromInput.value) || 0)));
                const toIndex = Math.max(0, Math.min(255, Math.round(Number(swapToInput.value) || 0)));
                runEditOp({
                    kind: 'swapPaletteIndex',
                    frameIndices: getSelectedSorted(),
                    fromIndex,
                    toIndex,
                    replaceOnly: !!(swapReplaceChk && swapReplaceChk.checked)
                });
            });
        }

        if (repalApplyBtn) {
            repalApplyBtn.addEventListener('click', async () => {
                const targetPalObj = repalPicker ? repalPicker.getPalette() : repalTargetPalette;
                const targetCols = await loadPalColors(targetPalObj);
                if (closed) return;
                const ok = await runEditOp({
                    kind: 'remapPalette',
                    frameIndices: null,
                    sourcePaletteRgb8: curPalColors,
                    targetPaletteRgb8: targetCols,
                    applyMode: repalModeSel ? repalModeSel.value : 'perceptualRedmean',
                    preserveZero: !(repalZeroChk && !repalZeroChk.checked),
                    protectRemapBand: !(repalRemapChk && !repalRemapChk.checked)
                });
                if (!ok || closed) return;
                hoverPalGen += 1;
                hoverPalette = null;
                hoverPalColors = null;
                curPalette = targetPalObj || null;
                curPalColors = targetCols;
                if (mainPalPicker) mainPalPicker.setPalette(curPalette, false);
                syncRemappedColors();
                renderFrame();
                rebuildFrameList();
            });
        }

        // Export quick actions directly from the live editing session
        if (expFramesBtn) {
            expFramesBtn.addEventListener('click', async () => {
                const { stem } = _dlgSplitStemExt(entry.name);
                const remapRgb = _sedGetRemapRgb(remapId);
                const r = await showExportShpFramesDialog({
                    info,
                    currentFrame,
                    selectedFrames: getSelectedSorted(),
                    baseName: stem,
                    defaultDestLocation: cloneLocation(pane.location),
                    partnerLocation: getPartnerLocation(),
                    hasRemap: !!remapRgb
                });
                if (!r || closed) return;
                const destLocation = r.destLocation || cloneLocation(pane.location);
                try {
                    const out = await api.exportShpFrames({
                        sessionId: editSessionId,
                        frameIndices: r.frameIndices,
                        format: r.format || 'png',
                        destLocation,
                        baseName: r.baseName || stem,
                        separator: r.separator !== undefined ? String(r.separator) : ' ',
                        indexed: r.indexed !== false,
                        paletteColorsRgb8: curPalColors,
                        transparentZero: r.transparentZero !== false,
                        remapRgb: r.applyRemap ? remapRgb : null,
                        shadowMode: r.shadowMode || 'normal',
                        conflictPolicy: r.conflictPolicy || 'rename',
                        expectedDestGeneration: locationsEqual(destLocation, pane.location) && isMixLocation(pane.location) ? pane.generation : null,
                        sourcePaneId: pane.id
                    });
                    const firstFile = out && Array.isArray(out.files) && out.files.length > 0 ? out.files[0] : null;
                    if (typeof onExported === 'function') {
                        await onExported({ destLocation, savedName: firstFile });
                    }
                    showNotification(t('shp_export_frames_done', { count: Number(out && out.exportedCount != null ? out.exportedCount : r.frameIndices.length) }), 'success', 3400);
                } catch (err) {
                    showNotification(err && err.message ? err.message : t('shp_export_error'), 'error', 4800);
                }
            });
        }

        if (expSheetBtn) {
            expSheetBtn.addEventListener('click', async () => {
                const { stem } = _dlgSplitStemExt(entry.name);
                const remapRgb = _sedGetRemapRgb(remapId);
                const r = await showExportShpSpriteSheetDialog({
                    info,
                    currentFrame,
                    selectedFrames: getSelectedSorted(),
                    defaultFileName: `${stem}_sheet.png`,
                    defaultDestLocation: cloneLocation(pane.location),
                    partnerLocation: getPartnerLocation(),
                    hasRemap: !!remapRgb
                });
                if (!r || closed) return;
                const destLocation = r.destLocation || cloneLocation(pane.location);
                const t0 = r.transparentZero !== false;
                const rgb = _sedHexToRgb(r.bgColorHex || '#000000', [0, 0, 0]);
                try {
                    const out = await api.exportShpSpriteSheet({
                        sessionId: editSessionId,
                        frameIndices: r.frameIndices,
                        format: r.format || 'png',
                        destLocation,
                        fileName: r.fileName || `${stem}_sheet.png`,
                        layout: r.layout || 'grid',
                        columns: Math.max(1, Number(r.columns) || 8),
                        padding: Math.max(0, Number(r.padding) || 0),
                        indexed: !!r.indexed,
                        paletteColorsRgb8: curPalColors,
                        transparentZero: t0,
                        bgRgba: t0 ? [0, 0, 0, 0] : [rgb[0], rgb[1], rgb[2], 255],
                        remapRgb: r.applyRemap ? remapRgb : null,
                        shadowMode: r.shadowMode || 'normal',
                        conflictPolicy: r.conflictPolicy || 'rename',
                        expectedDestGeneration: locationsEqual(destLocation, pane.location) && isMixLocation(pane.location) ? pane.generation : null,
                        sourcePaneId: pane.id
                    });
                    if (out && out.transferResult && out.transferResult.status === 'swapLocked') {
                        const recovered = await handleSwapLockedResult(out.transferResult, pane);
                        if (!recovered || recovered.status === 'cancelled') return;
                    }
                    const savedSheetName = (out && out.savedName) || r.fileName;
                    if (typeof onExported === 'function') {
                        await onExported({ destLocation, savedName: savedSheetName });
                    }
                    showNotification(t('shp_export_sheet_done', { name: savedSheetName }), 'success', 3400);
                } catch (err) {
                    showNotification(err && err.message ? err.message : t('shp_export_error'), 'error', 4800);
                }
            });
        }

        if (expGifBtn) {
            expGifBtn.addEventListener('click', async () => {
                const { stem } = _dlgSplitStemExt(entry.name);
                const remapRgb = _sedGetRemapRgb(remapId);
                const r = await showExportShpGifDialog({
                    info,
                    currentFrame,
                    selectedFrames: getSelectedSorted(),
                    defaultFileName: `${stem}.gif`,
                    defaultFps: fps,
                    defaultDestLocation: cloneLocation(pane.location),
                    partnerLocation: getPartnerLocation(),
                    hasRemap: !!remapRgb
                });
                if (!r || closed) return;
                const destLocation = r.destLocation || cloneLocation(pane.location);
                const bgRgb = Array.isArray(r.bgRgb) ? r.bgRgb : _sedHexToRgb(r.bgColorHex || '#000000', [0, 0, 0]);
                const loopCount = r.loopInfinite !== false
                    ? 0
                    : (r.loopCount === null || r.loopCount === undefined ? null : Math.max(0, Number(r.loopCount) || 0));
                try {
                    const out = await api.exportShpGif({
                        sessionId: editSessionId,
                        frameIndices: r.frameIndices,
                        destLocation,
                        fileName: r.fileName || `${stem}.gif`,
                        fps: Math.max(1, Number(r.fps) || 15),
                        loopCount,
                        paletteColorsRgb8: curPalColors,
                        remapRgb: r.applyRemap ? remapRgb : null,
                        shadowMode: r.shadowMode || 'normal',
                        transparentBg: r.transparentBg !== false,
                        bgRgb,
                        conflictPolicy: r.conflictPolicy || 'rename',
                        expectedDestGeneration: locationsEqual(destLocation, pane.location) && isMixLocation(pane.location) ? pane.generation : null,
                        sourcePaneId: pane.id
                    });
                    if (out && out.transferResult && out.transferResult.status === 'swapLocked') {
                        const recovered = await handleSwapLockedResult(out.transferResult, pane);
                        if (!recovered || recovered.status === 'cancelled') return;
                    }
                    const savedGifName = (out && out.savedName) || r.fileName;
                    if (typeof onExported === 'function') {
                        await onExported({ destLocation, savedName: savedGifName });
                    }
                    showNotification(t('shp_export_gif_done', { name: savedGifName }), 'success', 3400);
                } catch (err) {
                    showNotification(err && err.message ? err.message : t('shp_export_error'), 'error', 4800);
                }
            });
        }

        if (saveBtn) saveBtn.addEventListener('click', () => doSave(false));
        if (saveAsBtn) saveAsBtn.addEventListener('click', () => doSave(true));

        dialog.showModal();
        syncRemappedColors();
        syncControlsState();
        renderFrame();
        rebuildFrameList();
    });
}
