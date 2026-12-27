/**
 * Advanced MIX Editor — VXL / HVA 3D Modal Viewer, Export, Quick-Edit, Batch Audit & Progress Dialogs
 */

import {
    ICONS,
    SHP_FPS_PRESETS,
    SHP_REMAP_SWATCHES,
    PALETTE_APPLY_MODES,
    PALETTE_FORMATS
} from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { isMixLocation, isBagLocation, getDialogPref, saveDialogPref } from '../core/state.js';
import { escapeHtml, refreshTooltips, showNotification, watchDevicePixelRatio } from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker,
    _dlgRenderPalettePickerHtml,
    _dlgBindPalettePicker,
    _dlgPaletteEntryKey,
    _dlgBuiltinGameTag
} from './dialog_base.js';
import {
    createVxlRenderer,
    vxlParsePartMeshBinary
} from '../viewers/vxl_renderer.js';

const _VXLD_BG_MODES = ['checker', 'dark', 'black', 'blue', 'magenta'];
const _VXLD_GRID_MODES = ['off', 'ts', 'ra2'];
const _VXLD_VIEW_MODES = [
    { id: 'color', key: 'vxl_dlg_mode_color' },
    { id: 'normals', key: 'vxl_dlg_mode_normals' },
    { id: 'depth', key: 'vxl_dlg_mode_depth' },
    { id: 'sections', key: 'vxl_dlg_mode_sections' },
    { id: 'shadow', key: 'vxl_dlg_mode_shadow' }
];
const _VXLD_CAM_PRESETS = [
    { id: 'game', key: 'vxl_cam_game' },
    { id: 'top', key: 'vxl_dlg_cam_top' },
    { id: 'front', key: 'vxl_dlg_cam_front' },
    { id: 'side', key: 'vxl_dlg_cam_side' },
    { id: 'reset', key: 'vxl_dlg_cam_reset' }
];
const _VXLD_TURNTABLE_FRAME_CHIPS = [8, 16, 32, 64];
const _VXLD_FACINGS_OPTIONS = [8, 16, 32, 64];
const _VXLD_SUPERSAMPLE_OPTIONS = [1, 2, 4];
const _VXLD_SHP_SIZE_CHIPS = [64, 96, 128, 192, 256];
const _VXLD_IDENTITY_3X4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const _VXLD_MAX_SECTION_NAME_BYTES = 16;

/* ==========================================================================
   PRIVATE HELPERS (_vxld*)
   ========================================================================== */

function _vxldSafeDest(loc) {
    if (!loc) return null;
    if (isBagLocation(loc)) return loc.parent || null;
    return loc;
}

function _vxldReadBoolPref(val, fallback) {
    if (val === true || val === 'true' || val === '1' || val === 1) return true;
    if (val === false || val === 'false' || val === '0' || val === 0) return false;
    return fallback;
}

function _vxldApplySelectPref(sel, val) {
    if (!sel || val === undefined || val === null) return;
    const str = String(val);
    const opt = Array.from(sel.options || []).find((o) => o.value === str && !o.disabled);
    if (opt) sel.value = str;
}

function _vxldIcon(name, fallback = '') {
    if (ICONS && ICONS[name]) return ICONS[name];
    if (fallback && ICONS && ICONS[fallback]) return ICONS[fallback];
    return '';
}

function _vxldEnsureExt(fileName, ext) {
    const trimmed = String(fileName || '').trim();
    if (!ext) return trimmed;
    if (trimmed.toLowerCase().endsWith(ext.toLowerCase())) return trimmed;
    return `${trimmed}${ext}`;
}

function _vxldSwapExt(fileName, ext, defaultStem = 'output') {
    const trimmed = String(fileName || '').trim();
    const { stem } = _dlgSplitStemExt(trimmed);
    const base = stem || defaultStem;
    return ext ? `${base}${ext}` : base;
}

function _vxldPad4(num) {
    return String(Math.max(0, Math.floor(Number(num) || 0))).padStart(4, '0');
}

function _vxldFormatFloat(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '0';
    if (Object.is(n, -0) || Math.abs(n) < 1e-12) return '0';
    return String(Number(n.toFixed(6)));
}

function _vxldSanitizeMatrix12(raw) {
    const out = _VXLD_IDENTITY_3X4.slice();
    if (Array.isArray(raw) && raw.length >= 12) {
        for (let i = 0; i < 12; i++) {
            const n = Number(raw[i]);
            out[i] = Number.isFinite(n) ? n : _VXLD_IDENTITY_3X4[i];
        }
    }
    return out;
}

function _vxldValidateSectionNameAscii(name) {
    const s = String(name ?? '');
    if (s.length === 0) return t('vxl_dlg_qe_err_sec_name_empty');
    if (s.length > _VXLD_MAX_SECTION_NAME_BYTES) return t('vxl_dlg_qe_err_sec_name_ascii');
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code < 0x20 || code > 0x7E) {
            return t('vxl_dlg_qe_err_sec_name_ascii');
        }
    }
    return null;
}

function _vxldRenderConflictOptions(selected = 'rename') {
    return `
        <option value="rename" ${selected === 'rename' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_keep_both'))}</option>
        <option value="overwrite" ${selected === 'overwrite' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_overwrite'))}</option>
        <option value="skip" ${selected === 'skip' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_skip'))}</option>
    `;
}

function _vxldRenderApplyModeOptions(selected = 'perceptualRedmean', includeIndexSwap = false) {
    const modes = includeIndexSwap
        ? PALETTE_APPLY_MODES
        : PALETTE_APPLY_MODES.filter((m) => m.id !== 'indexSwap');
    return modes.map(
        (m) => `<option value="${m.id}" ${m.id === selected ? 'selected' : ''}>${escapeHtml(m.labelKey ? t(m.labelKey) : m.label)}</option>`
    ).join('');
}

function _vxldRenderPalFormatOptions(selected = 'westwood6Bit') {
    return PALETTE_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === selected ? 'selected' : ''}>${escapeHtml(f.labelKey ? t(f.labelKey) : f.label)}</option>`
    ).join('');
}

function _vxldRenderFpsOptions(selected = 15) {
    const init = Math.max(1, Math.min(60, Math.round(Number(selected) || 15)));
    const values = SHP_FPS_PRESETS.slice();
    if (!values.includes(init)) {
        values.push(init);
        values.sort((a, b) => a - b);
    }
    return values.map(
        (f) => `<option value="${f}" ${f === init ? 'selected' : ''}>${escapeHtml(t('vv_fps_val', { fps: f }))}</option>`
    ).join('');
}

function _vxldRenderSupersampleOptions(selected = 2) {
    const val = _VXLD_SUPERSAMPLE_OPTIONS.includes(Number(selected)) ? Number(selected) : 2;
    return _VXLD_SUPERSAMPLE_OPTIONS.map(
        (s) => `<option value="${s}" ${s === val ? 'selected' : ''}>${s}×</option>`
    ).join('');
}

function _vxldNormalizeRgb8(raw) {
    if (!Array.isArray(raw) || raw.length < 256) return null;
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = raw[i];
        if (!Array.isArray(c) || c.length < 3) return null;
        out[i] = [
            Math.max(0, Math.min(255, Math.round(Number(c[0]) || 0))),
            Math.max(0, Math.min(255, Math.round(Number(c[1]) || 0))),
            Math.max(0, Math.min(255, Math.round(Number(c[2]) || 0)))
        ];
    }
    return out;
}

function _vxldBuildPreviewStrip(colorsRgb8) {
    if (!Array.isArray(colorsRgb8) || colorsRgb8.length === 0) return [];
    const out = [];
    const n = colorsRgb8.length;
    for (let i = 0; i < 16; i++) {
        const idx = Math.min(n - 1, Math.round((i / 15) * (n - 1)));
        const c = colorsRgb8[idx];
        out.push(Array.isArray(c) ? [Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0] : [0, 0, 0]);
    }
    return out;
}

function _vxldFindInitialPalette(palettes, activePalette) {
    const list = Array.isArray(palettes) ? palettes : [];
    if (activePalette && typeof activePalette === 'object') {
        const wantKey = _dlgPaletteEntryKey(activePalette);
        if (wantKey) {
            const match = list.find((p) => p && _dlgPaletteEntryKey(p) === wantKey);
            if (match) return match;
        }
        return activePalette;
    }
    if (activePalette !== null && activePalette !== undefined && String(activePalette) !== '') {
        const want = String(activePalette);
        const match = list.find((p, i) => {
            if (!p) return false;
            if (p.id !== undefined && p.id !== null && String(p.id) === want) return true;
            if (_dlgPaletteEntryKey(p) === want) return true;
            return String(i) === want;
        });
        if (match) return match;
    }
    const contextual = list.find((p) => p && p.originKind !== 'builtin');
    return contextual || list[0] || null;
}

async function _vxldResolvePaletteRgb8(palObj) {
    if (!palObj || typeof palObj !== 'object') return null;
    if (Array.isArray(palObj.colorsRgb8) && palObj.colorsRgb8.length >= 256) {
        return _vxldNormalizeRgb8(palObj.colorsRgb8);
    }
    if (Array.isArray(palObj.colors) && palObj.colors.length >= 256) {
        return _vxldNormalizeRgb8(palObj.colors);
    }
    if (palObj.target && typeof api.readPalette === 'function') {
        const info = await api.readPalette({ target: palObj.target });
        return _vxldNormalizeRgb8(info && info.colorsRgb8);
    }
    return null;
}

function _vxldIsEmbeddedPaletteUsable(rgb8) {
    if (!Array.isArray(rgb8) || rgb8.length < 256) return false;
    for (let i = 0; i < 256; i++) {
        const c = rgb8[i];
        if (Array.isArray(c) && ((Number(c[0]) || 0) !== 0 || (Number(c[1]) || 0) !== 0 || (Number(c[2]) || 0) !== 0)) {
            return true;
        }
    }
    return false;
}

function _vxldDescribeTarget(target) {
    if (!target) return '';
    if (typeof target === 'string') return target;
    if (target.kind === 'builtinPalette') {
        const idStr = String(target.id || '').trim();
        const fileName = idStr.includes('/') ? idStr.split('/').pop() : (target.name || idStr);
        const tag = _dlgBuiltinGameTag(target);
        const origLabel = t('mv_popover_tab_original');
        return tag ? `${origLabel} · ${tag} · ${fileName}` : `${origLabel} · ${fileName}`;
    }
    if (target.kind === 'mixEntry') {
        const root = String(target.rootPath || '').split(/[\\/]/).pop() || target.rootPath || '';
        const name = target.entryName || target.name || `0x${(Number(target.entryId) >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
        return root ? `MIX: ${root} › ${name}` : name;
    }
    return String(target.path || target.name || '');
}

async function _vxldCopyToClipboard(text, hostEl = null) {
    const val = String(text ?? '');
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(val);
            return true;
        }
    } catch (_) {}
    try {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.pointerEvents = 'none';
        const mount = (hostEl && hostEl.isConnected) ? hostEl : document.body;
        mount.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        mount.removeChild(ta);
        return !!ok;
    } catch (_) {
        return false;
    }
}

function _vxldSanitizeTsvCell(v) {
    return String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

function _vxldRgbToHex(rgb) {
    if (!Array.isArray(rgb) || rgb.length < 3) return '';
    const hex2 = (n) => Math.max(0, Math.min(255, Math.round(Number(n) || 0))).toString(16).padStart(2, '0').toUpperCase();
    return `#${hex2(rgb[0])}${hex2(rgb[1])}${hex2(rgb[2])}`;
}

function _vxldNormalizeHex(hex, fallback = '#000000') {
    const clean = String(hex || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(clean)) return clean.toLowerCase();
    return fallback;
}

/* ==========================================================================
   ENLARGED INTERACTIVE MODAL 3D VIEWER
   ========================================================================== */

export function openVxlModalViewer({
    title = '',
    subtitle = '',
    rendererFactory = null,
    initialState = {},
    onStateSync = null,
    onCapturePng = null,
    onCopyPng = null,
    onOpenTurntable = null,
    onOpenRenderShp = null
} = {}) {
    const st = {
        bgMode: _VXLD_BG_MODES.includes(initialState.bgMode) ? initialState.bgMode : 'checker',
        viewMode: _VXLD_VIEW_MODES.some((m) => m.id === initialState.viewMode) ? initialState.viewMode : 'color',
        showShadow: initialState.showShadow !== false,
        showAxes: !!initialState.showAxes,
        isoGrid: _VXLD_GRID_MODES.includes(initialState.isoGrid) ? initialState.isoGrid : 'off',
        useVpl: initialState.useVpl !== false,
        remapId: String(initialState.remapId || 'original'),
        fps: Math.max(1, Math.min(60, Math.round(Number(initialState.fps) || 15))),
        loop: initialState.loop !== false,
        interpolateHva: initialState.interpolateHva !== false,
        autoSpin: !!initialState.autoSpin,
        playing: !!initialState.playing,
        frame: Math.max(0, Number(initialState.frame ?? initialState.currentFrame) || 0),
        maxFrames: Math.max(1, Math.floor(Number(initialState.maxFrames ?? initialState.frameCount) || 1)),
        turretYaw: Number.isFinite(Number(initialState.turretYaw)) ? Number(initialState.turretYaw) : 0,
        barrelPitch: Number.isFinite(Number(initialState.barrelPitch)) ? Number(initialState.barrelPitch) : 0,
        hasTurret: !!initialState.hasTurret,
        hasBarrel: !!initialState.hasBarrel,
        hasVpl: initialState.hasVpl !== false,
        showRemap: initialState.showRemap !== false,
        yaw: initialState.yaw,
        pitch: initialState.pitch,
        zoom: initialState.zoom,
        panX: initialState.panX,
        panY: initialState.panY
    };

    const hasAnim = st.maxFrames > 1;
    const displayTitle = String(title || '').trim() || t('vxl_dlg_modal_title_default');
    const subText = String(subtitle || '').trim();

    const camBtnsHtml = _VXLD_CAM_PRESETS.map(
        (p) => `<button type="button" class="vxl-seg-btn" data-vxl-m-cam="${p.id}">${escapeHtml(t(p.key))}</button>`
    ).join('');

    const modeBtnsHtml = _VXLD_VIEW_MODES.map(
        (m) => `<button type="button" class="vxl-seg-btn${m.id === st.viewMode ? ' active' : ''}" data-vxl-m-mode="${m.id}">${escapeHtml(t(m.key))}</button>`
    ).join('');

    const remapHtml = st.showRemap ? `
        <div class="shp-remap-strip" data-vxl-m-remap-strip style="margin-left:auto;">
            ${SHP_REMAP_SWATCHES.map((sw) => {
                const bg = sw.rgb ? `rgb(${sw.rgb[0]},${sw.rgb[1]},${sw.rgb[2]})` : 'linear-gradient(135deg,#cbd5e1 0%,#4a5568 100%)';
                const label = sw.labelKey ? t(sw.labelKey) : sw.label;
                return `<button type="button" class="shp-remap-swatch${sw.id === st.remapId ? ' active' : ''}" data-vxl-m-remap="${sw.id}" style="background:${bg};" aria-label="${escapeHtml(label)}" data-tooltip="${escapeHtml(`${t('shp_remap_label')}: ${label}`)}"></button>`;
            }).join('')}
        </div>
    ` : '';

    const actionBtnsHtml = [
        typeof onCapturePng === 'function'
            ? `<button type="button" class="btn btn-sm" data-vxl-m-act="capture" data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_capture'))}">${_vxldIcon('camera')}<span>${escapeHtml(t('vxl_dlg_modal_capture_png'))}</span></button>`
            : '',
        typeof onCopyPng === 'function'
            ? `<button type="button" class="btn btn-sm" data-vxl-m-act="copy" data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_copy'))}">${_vxldIcon('copy')}<span>${escapeHtml(t('shp_btn_copy_image'))}</span></button>`
            : '',
        typeof onOpenTurntable === 'function'
            ? `<button type="button" class="btn btn-sm" data-vxl-m-act="turntable" data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_turntable'))}">${_vxldIcon('film')}<span>${escapeHtml(t('vxl_dlg_modal_turntable'))}</span></button>`
            : '',
        typeof onOpenRenderShp === 'function'
            ? `<button type="button" class="btn btn-sm btn-primary" data-vxl-m-act="renderShp" data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_render_shp'))}">${_vxldIcon('layers')}<span>${escapeHtml(t('vxl_dlg_modal_render_shp'))}</span></button>`
            : ''
    ].filter(Boolean).join('');

    const articulationHtml = (st.hasTurret || st.hasBarrel) ? `
        <div class="vxl-transport-row" style="gap:12px;">
            ${st.hasTurret ? `
                <label class="shp-dlg-inline" style="font-size:11px; color:var(--text-muted); flex:1; min-width:170px;">
                    <span>${escapeHtml(t('vxl_dlg_modal_turret_yaw'))}</span>
                    <input type="range" class="vxl-range" data-vxl-m-turret min="-180" max="180" step="1" value="${Math.round(st.turretYaw)}">
                    <span class="mono" data-vxl-m-turret-val style="width:40px; text-align:right;">${Math.round(st.turretYaw)}°</span>
                </label>
            ` : ''}
            ${st.hasBarrel ? `
                <label class="shp-dlg-inline" style="font-size:11px; color:var(--text-muted); flex:1; min-width:170px;">
                    <span>${escapeHtml(t('vxl_dlg_modal_barrel_pitch'))}</span>
                    <input type="range" class="vxl-range" data-vxl-m-barrel min="-15" max="45" step="1" value="${Math.round(st.barrelPitch)}">
                    <span class="mono" data-vxl-m-barrel-val style="width:36px; text-align:right;">${Math.round(st.barrelPitch)}°</span>
                </label>
            ` : ''}
        </div>
    ` : '';

    const transportHtml = (hasAnim || st.hasTurret || st.hasBarrel) ? `
        <div class="vxl-transport">
            ${hasAnim ? `
                <div class="vxl-transport-row">
                    <button type="button" class="media-btn media-btn-icon" data-vxl-m-play data-tooltip="${escapeHtml(t('tt_shp_play'))}">${_vxldIcon('play')}</button>
                    <button type="button" class="media-btn media-btn-icon" data-vxl-m-stop data-tooltip="${escapeHtml(t('tt_shp_stop'))}">${_vxldIcon('stop')}</button>
                    <button type="button" class="media-btn media-btn-icon" data-vxl-m-prev data-tooltip="${escapeHtml(t('tt_shp_prev'))}">${_vxldIcon('stepBack')}</button>
                    <button type="button" class="media-btn media-btn-icon" data-vxl-m-next data-tooltip="${escapeHtml(t('tt_shp_next'))}">${_vxldIcon('stepForward')}</button>
                    <button type="button" class="vxl-chip-btn${st.loop ? ' active' : ''}" data-vxl-m-loop data-tooltip="${escapeHtml(t('tt_shp_loop'))}">${_vxldIcon('repeat')}</button>
                    <select class="select-dark" data-vxl-m-fps style="width:auto; height:24px; padding:0 6px; font-size:11px;" data-tooltip="${escapeHtml(t('tt_shp_fps'))}">${_vxldRenderFpsOptions(st.fps)}</select>
                    <button type="button" class="vxl-chip-btn${st.interpolateHva ? ' active' : ''}" data-vxl-m-slerp data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_slerp'))}">${escapeHtml(t('vxl_dlg_modal_slerp'))}</button>
                    <input type="range" class="vxl-frame-slider" data-vxl-m-slider min="0" max="${Math.max(0, st.maxFrames - 1)}" step="1" value="${Math.min(st.maxFrames - 1, Math.floor(st.frame))}">
                    <span class="vxl-frame-readout" data-vxl-m-readout>${escapeHtml(t('shp_frame_readout', { current: Math.min(st.maxFrames, Math.floor(st.frame) + 1), total: st.maxFrames }))}</span>
                </div>
            ` : ''}
            ${articulationHtml}
        </div>
    ` : '';

    const dialog = _dlgMountDialog({
        title: displayTitle,
        dialogClass: 'vxl-modal-dialog',
        bodyHtml: `
            <div class="vxl-modal-toolbar">
                <div class="vxl-seg-group" role="group">${camBtnsHtml}</div>
                <div class="vxl-seg-group" role="group">${modeBtnsHtml}</div>
                <button type="button" class="vxl-chip-btn${st.showShadow ? ' active' : ''}" data-vxl-m-shadow data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_shadow'))}">${escapeHtml(t('vxl_dlg_modal_shadow'))}</button>
                <button type="button" class="vxl-chip-btn${st.showAxes ? ' active' : ''}" data-vxl-m-axes data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_axes'))}">${escapeHtml(t('vxl_dlg_modal_axes'))}</button>
                <button type="button" class="vxl-chip-btn${st.isoGrid !== 'off' ? ' active' : ''}" data-vxl-m-grid data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_grid'))}">${_vxldIcon('grid')}<span data-vxl-m-grid-lbl></span></button>
                ${st.hasVpl ? `<button type="button" class="vxl-chip-btn${st.useVpl ? ' active' : ''}" data-vxl-m-vpl data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_vpl'))}">${escapeHtml(t('vxl_dlg_modal_vpl'))}</button>` : ''}
                <button type="button" class="vxl-chip-btn${st.autoSpin ? ' active' : ''}" data-vxl-m-spin data-tooltip="${escapeHtml(t('tt_vxl_dlg_modal_spin'))}">${_vxldIcon('rotateCw', 'refresh')}<span>${escapeHtml(t('vxl_dlg_modal_spin'))}</span></button>
                <button type="button" class="media-btn media-btn-icon" data-vxl-modal-bg data-bg-mode="${escapeHtml(st.bgMode)}" data-tooltip="${escapeHtml(t('tt_shp_bg'))}">${_vxldIcon('eye')}</button>
                ${remapHtml}
            </div>
            <div class="vxl-modal-stage bg-${escapeHtml(st.bgMode)}" data-vxl-m-stage>
                <canvas data-vxl-m-canvas></canvas>
                <div class="vxl-stage-hud">
                    <span class="vxl-stage-corner-badge" data-vxl-m-backend hidden></span>
                </div>
                <div class="vxl-stage-zoom-btns">
                    <button type="button" class="vxl-stage-zoom-btn" data-vxl-m-zoom-out aria-label="${escapeHtml(t('mv_btn_zoom_out_tip').split('\n')[0])}" data-tooltip="${escapeHtml(t('mv_btn_zoom_out_tip'))}">−</button>
                    <button type="button" class="vxl-stage-zoom-btn" data-vxl-m-zoom-in aria-label="${escapeHtml(t('mv_btn_zoom_in_tip').split('\n')[0])}" data-tooltip="${escapeHtml(t('mv_btn_zoom_in_tip'))}">+</button>
                </div>
            </div>
            ${transportHtml}
            <div class="vxl-modal-statusbar">
                <div class="vxl-modal-statusbar-left">
                    <div class="shp-eyedropper-bar is-idle" data-vxl-m-eye style="border:none; background:transparent; padding:0; min-height:18px;">
                        <span class="shp-eye-swatch is-empty" data-vxl-m-eye-sw hidden></span>
                        <span data-vxl-m-eye-txt>${escapeHtml(t('vxl_dlg_modal_hint'))}</span>
                    </div>
                </div>
                <div class="vxl-modal-statusbar-right">
                    ${subText ? `<span class="shp-viewer-badge">${escapeHtml(subText)}</span>` : ''}
                </div>
            </div>
        `,
        footerHtml: `
            <div class="shp-dlg-inline dialog-footer-spacer">${actionBtnsHtml}</div>
            <button type="button" class="btn btn-cancel" id="dlgBtnClose">${escapeHtml(t('dlg_btn_close'))}</button>
        `
    });

    if (subText) {
        const hdrH3 = dialog.querySelector('.dialog-header h3');
        if (hdrH3) {
            hdrH3.innerHTML = `${escapeHtml(displayTitle)} <span style="font-size:11px; font-weight:500; color:var(--text-muted); text-transform:none; letter-spacing:0; margin-left:6px;">${escapeHtml(subText)}</span>`;
        }
    }

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const stageEl = dialog.querySelector('[data-vxl-m-stage]');
        const canvasEl = dialog.querySelector('[data-vxl-m-canvas]');
        const backendBadge = dialog.querySelector('[data-vxl-m-backend]');
        const eyeBar = dialog.querySelector('[data-vxl-m-eye]');
        const eyeSwatch = dialog.querySelector('[data-vxl-m-eye-sw]');
        const eyeTxt = dialog.querySelector('[data-vxl-m-eye-txt]');
        const shadowBtn = dialog.querySelector('[data-vxl-m-shadow]');
        const axesBtn = dialog.querySelector('[data-vxl-m-axes]');
        const gridBtn = dialog.querySelector('[data-vxl-m-grid]');
        const gridLbl = dialog.querySelector('[data-vxl-m-grid-lbl]');
        const vplBtn = dialog.querySelector('[data-vxl-m-vpl]');
        const spinBtn = dialog.querySelector('[data-vxl-m-spin]');
        const bgBtn = dialog.querySelector('[data-vxl-modal-bg]');
        const zoomInBtn = dialog.querySelector('[data-vxl-m-zoom-in]');
        const zoomOutBtn = dialog.querySelector('[data-vxl-m-zoom-out]');
        const playBtn = dialog.querySelector('[data-vxl-m-play]');
        const stopBtn = dialog.querySelector('[data-vxl-m-stop]');
        const prevBtn = dialog.querySelector('[data-vxl-m-prev]');
        const nextBtn = dialog.querySelector('[data-vxl-m-next]');
        const loopBtn = dialog.querySelector('[data-vxl-m-loop]');
        const fpsSel = dialog.querySelector('[data-vxl-m-fps]');
        const slerpBtn = dialog.querySelector('[data-vxl-m-slerp]');
        const sliderEl = dialog.querySelector('[data-vxl-m-slider]');
        const readoutEl = dialog.querySelector('[data-vxl-m-readout]');
        const turretSlider = dialog.querySelector('[data-vxl-m-turret]');
        const turretVal = dialog.querySelector('[data-vxl-m-turret-val]');
        const barrelSlider = dialog.querySelector('[data-vxl-m-barrel]');
        const barrelVal = dialog.querySelector('[data-vxl-m-barrel-val]');
        const btnClose = dialog.querySelector('#dlgBtnClose');

        let renderer = null;
        let disposed = false;
        let rafId = null;
        let lastTs = 0;
        let isScrubbingSlider = false;
        let dragMode = null; // 'orbit' | 'pan' | null
        let lastPtrX = 0;
        let lastPtrY = 0;
        let hoverRaf = null;
        let pendingHover = null;
        let resizeObs = null;
        let unsubDpr = null;

        const snapshotState = () => {
            const out = { ...st };
            if (renderer && typeof renderer.getState === 'function') {
                try {
                    const rs = renderer.getState();
                    if (rs && typeof rs === 'object') {
                        Object.assign(out, rs, {
                            bgMode: st.bgMode,
                            viewMode: st.viewMode,
                            showShadow: st.showShadow,
                            showAxes: st.showAxes,
                            isoGrid: st.isoGrid,
                            useVpl: st.useVpl,
                            remapId: st.remapId,
                            fps: st.fps,
                            loop: st.loop,
                            interpolateHva: st.interpolateHva,
                            autoSpin: st.autoSpin,
                            playing: st.playing,
                            frame: st.frame,
                            maxFrames: st.maxFrames,
                            turretYaw: st.turretYaw,
                            barrelPitch: st.barrelPitch
                        });
                    }
                } catch (_) {}
            }
            return out;
        };

        const emitSync = () => {
            if (typeof onStateSync === 'function') {
                try {
                    onStateSync(snapshotState());
                } catch (_) {}
            }
        };

        const requestRender = () => {
            if (disposed || !renderer) return;
            try {
                if (typeof renderer.requestRender === 'function') renderer.requestRender();
                else if (typeof renderer.render === 'function') renderer.render();
            } catch (_) {}
        };

        const pushStateToRenderer = (partial) => {
            if (disposed || !renderer || !partial) return;
            try {
                if (typeof renderer.setState === 'function') {
                    renderer.setState(partial);
                } else if (typeof renderer.updateState === 'function') {
                    renderer.updateState(partial);
                } else {
                    if ('viewMode' in partial && typeof renderer.setViewMode === 'function') renderer.setViewMode(partial.viewMode);
                    if ('bgMode' in partial && typeof renderer.setBgMode === 'function') renderer.setBgMode(partial.bgMode);
                    if ('showShadow' in partial && typeof renderer.setShowShadow === 'function') renderer.setShowShadow(partial.showShadow);
                    if ('showAxes' in partial && typeof renderer.setShowAxes === 'function') renderer.setShowAxes(partial.showAxes);
                    if ('isoGrid' in partial && typeof renderer.setIsoGrid === 'function') renderer.setIsoGrid(partial.isoGrid);
                    if ('useVpl' in partial && typeof renderer.setUseVpl === 'function') renderer.setUseVpl(partial.useVpl);
                    if ('remapId' in partial && typeof renderer.setRemapId === 'function') renderer.setRemapId(partial.remapId);
                    if ('frame' in partial && typeof renderer.setFrame === 'function') renderer.setFrame(partial.frame);
                    if ('interpolateHva' in partial && typeof renderer.setInterpolateHva === 'function') renderer.setInterpolateHva(partial.interpolateHva);
                    if ('turretYaw' in partial && typeof renderer.setTurretYaw === 'function') renderer.setTurretYaw(partial.turretYaw);
                    if ('barrelPitch' in partial && typeof renderer.setBarrelPitch === 'function') renderer.setBarrelPitch(partial.barrelPitch);
                }
            } catch (_) {}
            requestRender();
        };

        const syncGridLabel = () => {
            if (!gridLbl || !gridBtn) return;
            const suffix = st.isoGrid === 'ts' ? ' TS' : (st.isoGrid === 'ra2' ? ' RA2' : '');
            gridLbl.textContent = `${t('vxl_dlg_modal_grid')}${suffix}`;
            gridBtn.classList.toggle('active', st.isoGrid !== 'off');
        };

        const syncFrameUi = () => {
            const clamped = Math.max(0, Math.min(Math.max(0, st.maxFrames - 1), st.frame));
            const intFrame = Math.floor(clamped + 1e-6) % st.maxFrames;
            if (sliderEl && !isScrubbingSlider) {
                sliderEl.value = String(intFrame);
            }
            if (readoutEl) {
                readoutEl.textContent = t('shp_frame_readout', { current: intFrame + 1, total: st.maxFrames });
            }
        };

        const syncPlayBtn = () => {
            if (!playBtn) return;
            playBtn.innerHTML = st.playing ? _vxldIcon('pause') : _vxldIcon('play');
            playBtn.classList.toggle('active', st.playing);
        };

        const setIdleEye = () => {
            if (!eyeBar || !eyeTxt) return;
            eyeBar.classList.add('is-idle');
            if (eyeSwatch) eyeSwatch.hidden = true;
            eyeTxt.textContent = t('vxl_dlg_modal_hint');
        };

        const updateLoopActive = () => {
            const needLoop = !disposed && (st.playing || st.autoSpin);
            if (needLoop && rafId === null) {
                lastTs = performance.now();
                rafId = requestAnimationFrame(tick);
            } else if (!needLoop && rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
        };

        const stopPlayback = (resetToZero = true) => {
            st.playing = false;
            if (resetToZero && hasAnim) {
                st.frame = 0;
                pushStateToRenderer({ frame: 0 });
                syncFrameUi();
            }
            syncPlayBtn();
            updateLoopActive();
            emitSync();
        };

        const tick = (now) => {
            if (disposed) {
                rafId = null;
                return;
            }
            const dt = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
            lastTs = now;
            let dirty = false;

            if (st.playing && hasAnim) {
                let next = st.frame + dt * st.fps;
                if (next >= st.maxFrames) {
                    if (st.loop) {
                        next = next % st.maxFrames;
                    } else {
                        next = st.maxFrames - 1;
                        st.playing = false;
                        syncPlayBtn();
                    }
                }
                st.frame = next;
                pushStateToRenderer({ frame: st.interpolateHva ? st.frame : Math.floor(st.frame) });
                syncFrameUi();
                dirty = true;
            }

            if (st.autoSpin && renderer && !dragMode) {
                const spinRad = dt * 0.9;
                try {
                    if (typeof renderer.orbit === 'function') {
                        renderer.orbit(spinRad * 90, 0);
                    } else if (typeof renderer.spinBy === 'function') {
                        renderer.spinBy(spinRad);
                    } else if (typeof renderer.setCamera === 'function' && Number.isFinite(st.yaw)) {
                        st.yaw += spinRad;
                        renderer.setCamera({ yaw: st.yaw });
                    }
                } catch (_) {}
                dirty = true;
            }

            if (dirty) requestRender();
            if (st.playing || st.autoSpin) {
                rafId = requestAnimationFrame(tick);
            } else {
                rafId = null;
            }
        };

        const resizeCanvas = () => {
            if (disposed || !stageEl || !canvasEl) return;
            const rect = stageEl.getBoundingClientRect();
            const cssW = Math.max(1, Math.floor(rect.width));
            const cssH = Math.max(1, Math.floor(rect.height));
            const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
            const pxW = Math.max(1, Math.round(cssW * dpr));
            const pxH = Math.max(1, Math.round(cssH * dpr));
            if (canvasEl.width !== pxW || canvasEl.height !== pxH) {
                canvasEl.width = pxW;
                canvasEl.height = pxH;
            }
            if (renderer) {
                try {
                    if (typeof renderer.resize === 'function') renderer.resize(pxW, pxH, dpr);
                    else if (typeof renderer.setSize === 'function') renderer.setSize(pxW, pxH, dpr);
                } catch (_) {}
                requestRender();
            }
        };

        const applyZoomFactor = (factor) => {
            if (!renderer) return;
            try {
                if (typeof renderer.zoomBy === 'function') renderer.zoomBy(factor);
                else if (typeof renderer.zoom === 'function') renderer.zoom(factor);
                else if (Number.isFinite(st.zoom)) {
                    st.zoom = Math.max(0.1, Math.min(20, st.zoom * factor));
                    pushStateToRenderer({ zoom: st.zoom });
                }
            } catch (_) {}
            requestRender();
            emitSync();
        };

        const stepFrame = (delta) => {
            if (!hasAnim) return;
            const cur = Math.floor(st.frame + 1e-6);
            const next = ((cur + delta) % st.maxFrames + st.maxFrames) % st.maxFrames;
            stopPlayback(false);
            st.frame = next;
            pushStateToRenderer({ frame: next });
            syncFrameUi();
            emitSync();
        };

        const cleanupAndFinish = () => {
            if (disposed) return;
            const finalSnapshot = snapshotState();
            disposed = true;
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (hoverRaf !== null) {
                cancelAnimationFrame(hoverRaf);
                hoverRaf = null;
            }
            if (resizeObs) {
                try { resizeObs.disconnect(); } catch (_) {}
                resizeObs = null;
            }
            if (typeof unsubDpr === 'function') {
                try { unsubDpr(); } catch (_) {}
                unsubDpr = null;
            }
            window.removeEventListener('mousemove', onWinMouseMove);
            window.removeEventListener('mouseup', onWinMouseUp);
            if (typeof onStateSync === 'function') {
                try { onStateSync(finalSnapshot); } catch (_) {}
            }
            if (renderer) {
                try {
                    if (typeof renderer.dispose === 'function') renderer.dispose();
                    else if (typeof renderer.destroy === 'function') renderer.destroy();
                } catch (_) {}
                renderer = null;
            }
            finish(finalSnapshot);
        };

        // Ensure native close button and Esc key also run renderer cleanup
        const headerCloseBtn = dialog.querySelector('[data-dlg-close]');
        if (headerCloseBtn) {
            headerCloseBtn.addEventListener('click', (e) => {
                e.stopImmediatePropagation();
                cleanupAndFinish();
            }, true);
        }
        dialog.addEventListener('cancel', (e) => {
            e.preventDefault();
            e.stopImmediatePropagation();
            cleanupAndFinish();
        }, true);
        if (btnClose) {
            btnClose.addEventListener('click', cleanupAndFinish);
        }

        // Toolbar controls
        dialog.querySelectorAll('[data-vxl-m-cam]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const preset = btn.getAttribute('data-vxl-m-cam');
                if (!renderer) return;
                try {
                    if (preset === 'reset' && typeof renderer.resetCamera === 'function') {
                        renderer.resetCamera();
                    } else if (typeof renderer.setCameraPreset === 'function') {
                        renderer.setCameraPreset(preset);
                    }
                } catch (_) {}
                requestRender();
                emitSync();
            });
        });

        dialog.querySelectorAll('[data-vxl-m-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const mode = btn.getAttribute('data-vxl-m-mode');
                st.viewMode = mode;
                dialog.querySelectorAll('[data-vxl-m-mode]').forEach((b) => b.classList.toggle('active', b === btn));
                pushStateToRenderer({ viewMode: mode });
                emitSync();
            });
        });

        if (shadowBtn) {
            shadowBtn.addEventListener('click', () => {
                st.showShadow = !st.showShadow;
                shadowBtn.classList.toggle('active', st.showShadow);
                pushStateToRenderer({ showShadow: st.showShadow });
                emitSync();
            });
        }
        if (axesBtn) {
            axesBtn.addEventListener('click', () => {
                st.showAxes = !st.showAxes;
                axesBtn.classList.toggle('active', st.showAxes);
                pushStateToRenderer({ showAxes: st.showAxes });
                emitSync();
            });
        }
        if (gridBtn) {
            gridBtn.addEventListener('click', () => {
                const idx = _VXLD_GRID_MODES.indexOf(st.isoGrid);
                st.isoGrid = _VXLD_GRID_MODES[(idx + 1) % _VXLD_GRID_MODES.length];
                syncGridLabel();
                pushStateToRenderer({ isoGrid: st.isoGrid });
                emitSync();
            });
        }
        if (vplBtn) {
            vplBtn.addEventListener('click', () => {
                st.useVpl = !st.useVpl;
                vplBtn.classList.toggle('active', st.useVpl);
                pushStateToRenderer({ useVpl: st.useVpl });
                emitSync();
            });
        }
        if (spinBtn) {
            spinBtn.addEventListener('click', () => {
                st.autoSpin = !st.autoSpin;
                spinBtn.classList.toggle('active', st.autoSpin);
                updateLoopActive();
                emitSync();
            });
        }
        if (bgBtn) {
            bgBtn.addEventListener('click', () => {
                const idx = _VXLD_BG_MODES.indexOf(st.bgMode);
                const next = _VXLD_BG_MODES[(idx + 1) % _VXLD_BG_MODES.length];
                _VXLD_BG_MODES.forEach((m) => stageEl.classList.remove(`bg-${m}`));
                st.bgMode = next;
                stageEl.classList.add(`bg-${next}`);
                bgBtn.setAttribute('data-bg-mode', next);
                pushStateToRenderer({ bgMode: next });
                emitSync();
            });
        }

        dialog.querySelectorAll('[data-vxl-m-remap]').forEach((sw) => {
            sw.addEventListener('click', () => {
                const id = sw.getAttribute('data-vxl-m-remap') || 'original';
                st.remapId = id;
                dialog.querySelectorAll('[data-vxl-m-remap]').forEach((b) => b.classList.toggle('active', b === sw));
                pushStateToRenderer({ remapId: id });
                emitSync();
            });
        });

        if (zoomInBtn) zoomInBtn.addEventListener('click', () => applyZoomFactor(1.2));
        if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => applyZoomFactor(1 / 1.2));

        // Transport bindings (slider rule: read value BEFORE stopPlayback(false)!)
        if (playBtn) {
            playBtn.addEventListener('click', () => {
                if (!hasAnim) return;
                if (!st.playing && !st.loop && st.frame >= st.maxFrames - 1) {
                    st.frame = 0;
                    pushStateToRenderer({ frame: 0 });
                    syncFrameUi();
                }
                st.playing = !st.playing;
                syncPlayBtn();
                updateLoopActive();
                emitSync();
            });
        }
        if (stopBtn) stopBtn.addEventListener('click', () => stopPlayback(true));
        if (prevBtn) prevBtn.addEventListener('click', () => stepFrame(-1));
        if (nextBtn) nextBtn.addEventListener('click', () => stepFrame(1));
        if (loopBtn) {
            loopBtn.addEventListener('click', () => {
                st.loop = !st.loop;
                loopBtn.classList.toggle('active', st.loop);
                emitSync();
            });
        }
        if (fpsSel) {
            fpsSel.addEventListener('change', () => {
                st.fps = Math.max(1, Math.min(60, Math.round(Number(fpsSel.value) || 15)));
                emitSync();
            });
        }
        if (slerpBtn) {
            slerpBtn.addEventListener('click', () => {
                st.interpolateHva = !st.interpolateHva;
                slerpBtn.classList.toggle('active', st.interpolateHva);
                pushStateToRenderer({ interpolateHva: st.interpolateHva });
                emitSync();
            });
        }
        if (sliderEl) {
            const onScrub = () => {
                const targetFrame = Math.max(0, Math.min(st.maxFrames - 1, Math.floor(Number(sliderEl.value) || 0)));
                isScrubbingSlider = true;
                stopPlayback(false);
                st.frame = targetFrame;
                pushStateToRenderer({ frame: targetFrame });
                if (readoutEl) {
                    readoutEl.textContent = t('shp_frame_readout', { current: targetFrame + 1, total: st.maxFrames });
                }
                isScrubbingSlider = false;
                emitSync();
            };
            sliderEl.addEventListener('input', onScrub);
            sliderEl.addEventListener('change', onScrub);
        }

        if (turretSlider) {
            turretSlider.addEventListener('input', () => {
                const v = Number(turretSlider.value) || 0;
                st.turretYaw = v;
                if (turretVal) turretVal.textContent = `${Math.round(v)}°`;
                pushStateToRenderer({ turretYaw: v });
                emitSync();
            });
        }
        if (barrelSlider) {
            barrelSlider.addEventListener('input', () => {
                const v = Number(barrelSlider.value) || 0;
                st.barrelPitch = v;
                if (barrelVal) barrelVal.textContent = `${Math.round(v)}°`;
                pushStateToRenderer({ barrelPitch: v });
                emitSync();
            });
        }

        // Footer quick actions
        dialog.querySelectorAll('[data-vxl-m-act]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const act = btn.getAttribute('data-vxl-m-act');
                const snap = snapshotState();
                if (act === 'capture' && typeof onCapturePng === 'function') onCapturePng({ renderer, state: snap, canvas: canvasEl });
                if (act === 'copy' && typeof onCopyPng === 'function') onCopyPng({ renderer, state: snap, canvas: canvasEl });
                if (act === 'turntable' && typeof onOpenTurntable === 'function') onOpenTurntable({ renderer, state: snap });
                if (act === 'renderShp' && typeof onOpenRenderShp === 'function') onOpenRenderShp({ renderer, state: snap });
            });
        });

        // Interactive 3D stage pointer & plain-wheel zoom (NEVER trap inspector scroll; inside modal plain wheel zooms!)
        const onWinMouseMove = (e) => {
            if (!dragMode || disposed || !renderer || renderer.handlesPointer) return;
            const dx = e.clientX - lastPtrX;
            const dy = e.clientY - lastPtrY;
            lastPtrX = e.clientX;
            lastPtrY = e.clientY;
            try {
                if (dragMode === 'orbit' && typeof renderer.orbit === 'function') {
                    renderer.orbit(dx, dy);
                } else if (dragMode === 'pan' && typeof renderer.pan === 'function') {
                    renderer.pan(dx, dy);
                }
            } catch (_) {}
            requestRender();
        };

        const onWinMouseUp = () => {
            if (!dragMode) return;
            dragMode = null;
            stageEl.classList.remove('is-dragging');
            emitSync();
        };

        window.addEventListener('mousemove', onWinMouseMove);
        window.addEventListener('mouseup', onWinMouseUp);

        canvasEl.addEventListener('contextmenu', (e) => e.preventDefault());

        canvasEl.addEventListener('mousedown', (e) => {
            if (!renderer || renderer.handlesPointer) return;
            if (e.button === 0 && !e.shiftKey) {
                dragMode = 'orbit';
            } else if (e.button === 2 || (e.button === 0 && e.shiftKey) || e.button === 1) {
                dragMode = 'pan';
            } else {
                return;
            }
            e.preventDefault();
            lastPtrX = e.clientX;
            lastPtrY = e.clientY;
            stageEl.classList.add('is-dragging');
        });

        canvasEl.addEventListener('dblclick', () => {
            if (!renderer || renderer.handlesPointer) return;
            try {
                if (typeof renderer.resetCamera === 'function') renderer.resetCamera();
                else if (typeof renderer.setCameraPreset === 'function') renderer.setCameraPreset('game');
            } catch (_) {}
            requestRender();
            emitSync();
        });

        stageEl.addEventListener('wheel', (e) => {
            if (renderer && renderer.handlesPointer) return;
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.12 : (1 / 1.12);
            applyZoomFactor(factor);
        }, { passive: false });

        const runHoverPick = () => {
            hoverRaf = null;
            if (disposed || dragMode || !renderer || !pendingHover) return;
            const { clientX, clientY } = pendingHover;
            pendingHover = null;
            const rect = canvasEl.getBoundingClientRect();
            const localX = clientX - rect.left;
            const localY = clientY - rect.top;
            let hit = null;
            try {
                if (typeof renderer.pickAt === 'function') {
                    hit = renderer.pickAt(clientX, clientY, localX, localY);
                } else if (typeof renderer.pick === 'function') {
                    hit = renderer.pick(localX, localY);
                }
            } catch (_) {
                hit = null;
            }
            if (!hit || hit.colorIdx === undefined || hit.colorIdx === null) {
                setIdleEye();
                return;
            }
            const parts = [];
            if (hit.secName) parts.push(String(hit.secName));
            else if (Number.isInteger(hit.secIdx)) parts.push(`#${hit.secIdx}`);
            if (hit.x !== undefined && hit.y !== undefined && hit.z !== undefined) {
                parts.push(`(${hit.x},${hit.y},${hit.z})`);
            }
            parts.push(`idx ${hit.colorIdx}`);
            if (hit.normalIdx !== undefined && hit.normalIdx !== null) {
                parts.push(`n${hit.normalIdx}`);
            }
            const hex = hit.hex || _vxldRgbToHex(hit.rgb);
            if (hex) parts.push(hex);
            eyeBar.classList.remove('is-idle');
            if (eyeSwatch) {
                eyeSwatch.hidden = !hex;
                eyeSwatch.classList.toggle('is-empty', !hex);
                if (hex) eyeSwatch.style.backgroundColor = hex;
            }
            eyeTxt.textContent = parts.join(' · ');
        };

        canvasEl.addEventListener('mousemove', (e) => {
            if (dragMode || !renderer) return;
            if (typeof renderer.pickAt !== 'function' && typeof renderer.pick !== 'function') return;
            pendingHover = { clientX: e.clientX, clientY: e.clientY };
            if (hoverRaf === null) {
                hoverRaf = requestAnimationFrame(runHoverPick);
            }
        });

        canvasEl.addEventListener('mouseleave', () => {
            pendingHover = null;
            setIdleEye();
        });

        dialog.addEventListener('keydown', (e) => {
            const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
            if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
            if (e.key === ' ') {
                e.preventDefault();
                if (hasAnim && playBtn) playBtn.click();
                else if (spinBtn) spinBtn.click();
            } else if (e.key === 'ArrowLeft' && hasAnim) {
                e.preventDefault();
                stepFrame(-1);
            } else if (e.key === 'ArrowRight' && hasAnim) {
                e.preventDefault();
                stepFrame(1);
            } else if (e.key === 'r' || e.key === 'R') {
                e.preventDefault();
                if (renderer && typeof renderer.resetCamera === 'function') {
                    renderer.resetCamera();
                    requestRender();
                    emitSync();
                }
            } else if (e.key === '+' || e.key === '=') {
                e.preventDefault();
                applyZoomFactor(1.15);
            } else if (e.key === '-') {
                e.preventDefault();
                applyZoomFactor(1 / 1.15);
            }
        });

        syncGridLabel();
        syncPlayBtn();
        syncFrameUi();
        setIdleEye();

        // Mount renderer once modal layout has non-zero dimensions
        requestAnimationFrame(async () => {
            if (disposed) return;
            resizeCanvas();
            if (typeof ResizeObserver === 'function') {
                resizeObs = new ResizeObserver(() => resizeCanvas());
                resizeObs.observe(stageEl);
            }
            unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
                if (dprChanged && !disposed) resizeCanvas();
            });
            if (typeof rendererFactory !== 'function') {
                if (eyeTxt) eyeTxt.textContent = t('vxl_dlg_modal_no_renderer');
                return;
            }
            try {
                const created = await rendererFactory(canvasEl, { ...st }, stageEl);
                if (disposed) {
                    if (created && typeof created.dispose === 'function') created.dispose();
                    else if (created && typeof created.destroy === 'function') created.destroy();
                    return;
                }
                renderer = created || null;
                if (renderer && backendBadge) {
                    const label = renderer.backendLabel || (renderer.isWebGL2 === false ? 'Canvas2D' : (renderer.isWebGL2 === true ? 'WebGL2' : ''));
                    if (label) {
                        backendBadge.textContent = label;
                        backendBadge.classList.toggle('is-fallback', renderer.isWebGL2 === false);
                        backendBadge.hidden = false;
                    }
                }
                resizeCanvas();
                pushStateToRenderer({
                    bgMode: st.bgMode,
                    viewMode: st.viewMode,
                    showShadow: st.showShadow,
                    showAxes: st.showAxes,
                    isoGrid: st.isoGrid,
                    useVpl: st.useVpl,
                    remapId: st.remapId,
                    frame: st.frame,
                    interpolateHva: st.interpolateHva,
                    turretYaw: st.turretYaw,
                    barrelPitch: st.barrelPitch
                });
                updateLoopActive();
            } catch (err) {
                if (eyeTxt) {
                    eyeTxt.textContent = (err && err.message) ? err.message : t('vxl_dlg_modal_no_renderer');
                }
            }
        });
    });
}

/* ==========================================================================
   RECORD VXL TURNTABLE DIALOG (GIF89a / PNG SEQUENCE / SPRITE SHEET)
   ========================================================================== */

export function showVxlTurntableDialog({
    fileName = 'model.vxl',
    hasHva = false,
    hvaFrameCount = 1,
    defaultDestLocation = null,
    partnerLocation = null,
    defaultFps = 15
} = {}) {
    const safeHvaFrames = Math.max(1, Math.floor(Number(hvaFrameCount) || 1));
    const canHvaAnim = !!hasHva && safeHvaFrames > 1;
    const { stem } = _dlgSplitStemExt(fileName || 'model.vxl');
    const safeStem = stem || 'model';
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _vxldSafeDest(defaultDestLocation);
    const safePartner = _vxldSafeDest(partnerLocation);

    const frameChipsHtml = _VXLD_TURNTABLE_FRAME_CHIPS.map(
        (n) => `<button type="button" class="suffix-chip-btn" data-vxld-tt-frames="${n}">${n}</button>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('vxl_dlg_tt_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">
                ${t('dlg_conv_pal_source_html', { name: escapeHtml(fileName) })}
                ${canHvaAnim ? ` <span class="shp-viewer-badge" style="margin-left:6px;">HVA · ${safeHvaFrames}f</span>` : ''}
            </div>
            <div class="form-row">
                <label class="form-label" for="vxldTtFmt">${escapeHtml(t('dlg_conv_img_out_fmt'))}</label>
                <div class="form-control">
                    <select id="vxldTtFmt" class="select-dark">
                        <option value="gif" selected>${escapeHtml(t('vxl_dlg_tt_fmt_gif'))}</option>
                        <option value="pngSeq">${escapeHtml(t('vxl_dlg_tt_fmt_png_seq'))}</option>
                        <option value="spriteSheet">${escapeHtml(t('vxl_dlg_tt_fmt_sheet'))}</option>
                    </select>
                </div>
            </div>
            <div class="vxl-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('vxl_dlg_tt_sec_anim'))}</div>
                <div class="form-row">
                    <label class="form-label" for="vxldTtAnimMode">${escapeHtml(t('vxl_dlg_tt_anim_mode'))}</label>
                    <div class="form-control">
                        <select id="vxldTtAnimMode" class="select-dark" data-tooltip="${escapeHtml(t('tt_vxl_dlg_tt_anim_mode'))}">
                            <option value="rotate" selected>${escapeHtml(t('vxl_dlg_tt_anim_rotate'))}</option>
                            <option value="hva" ${canHvaAnim ? '' : 'disabled'}>${escapeHtml(t('vxl_dlg_tt_anim_hva', { count: safeHvaFrames }))}</option>
                            <option value="combined" ${canHvaAnim ? '' : 'disabled'}>${escapeHtml(t('vxl_dlg_tt_anim_combined'))}</option>
                        </select>
                    </div>
                </div>
                <div class="vxl-dlg-grid-3">
                    <div class="form-field-stack">
                        <label for="vxldTtFrames">${escapeHtml(t('vxl_dlg_tt_frames'))}</label>
                        <input type="number" id="vxldTtFrames" class="input-dark mono" min="4" max="360" value="32">
                    </div>
                    <div class="form-field-stack" id="vxldTtDirWrap">
                        <label for="vxldTtDir">${escapeHtml(t('vxl_dlg_tt_direction'))}</label>
                        <select id="vxldTtDir" class="select-dark">
                            <option value="cw" selected>${escapeHtml(t('vxl_dlg_tt_dir_cw'))}</option>
                            <option value="ccw">${escapeHtml(t('vxl_dlg_tt_dir_ccw'))}</option>
                        </select>
                    </div>
                    <div class="form-field-stack" id="vxldTtFpsWrap">
                        <label for="vxldTtFps">${escapeHtml(t('shp_dlg_gif_fps'))}</label>
                        <select id="vxldTtFps" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_fps'))}">${_vxldRenderFpsOptions(defaultFps)}</select>
                    </div>
                </div>
                <div class="suffix-chips" id="vxldTtFrameChips">${frameChipsHtml}</div>
            </div>
            <div class="vxl-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('vxl_dlg_tt_sec_render'))}</div>
                <div class="vxl-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="vxldTtSs">${escapeHtml(t('vxl_dlg_supersample'))}</label>
                        <select id="vxldTtSs" class="select-dark" data-tooltip="${escapeHtml(t('tt_vxl_dlg_supersample'))}">${_vxldRenderSupersampleOptions(2)}</select>
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldTtDown">${escapeHtml(t('vxl_dlg_tt_downscale'))}</label>
                        <select id="vxldTtDown" class="select-dark" data-tooltip="${escapeHtml(t('tt_vxl_dlg_tt_downscale'))}">
                            <option value="native" selected>${escapeHtml(t('vxl_dlg_tt_down_native'))}</option>
                            <option value="half">${escapeHtml(t('vxl_dlg_tt_down_half'))}</option>
                            <option value="full">${escapeHtml(t('vxl_dlg_tt_down_full'))}</option>
                        </select>
                    </div>
                </div>
                <label class="checkbox-row">
                    <input type="checkbox" id="vxldTtShadow" checked>
                    <span>${escapeHtml(t('vxl_dlg_tt_include_shadow'))}</span>
                </label>
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_transp'))}">
                        <input type="checkbox" id="vxldTtTransp" checked>
                        <span>${escapeHtml(t('shp_dlg_gif_transp_bg'))}</span>
                    </label>
                    <div class="shp-dlg-color-row" id="vxldTtBgWrap" style="margin-left:auto; display:none;">
                        <label for="vxldTtBgColor" style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(t('shp_dlg_bg_color'))}</label>
                        <input type="color" id="vxldTtBgColor" class="shp-dlg-color-input" value="#000000" data-tooltip="${escapeHtml(t('tt_shp_dlg_bg_color'))}">
                    </div>
                </div>
                <div class="dlg-checkbox-hint" id="vxldTtShadowHint" style="display:none;"></div>
            </div>
            <div class="vxl-dlg-card" id="vxldTtGifCard">
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_loop'))}">
                        <input type="checkbox" id="vxldTtLoopInf" checked>
                        <span>${escapeHtml(t('shp_dlg_gif_loop_inf'))}</span>
                    </label>
                    <div class="shp-dlg-inline" id="vxldTtLoopWrap" style="margin-left:auto; display:none;">
                        <label for="vxldTtLoopCount" style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(t('shp_dlg_gif_loop_count'))}</label>
                        <input type="number" id="vxldTtLoopCount" class="input-dark mono" style="width:82px;" min="0" max="65535" value="1" placeholder="0" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_loop_count'))}">
                    </div>
                </div>
            </div>
            <div class="vxl-dlg-card" id="vxldTtSeqCard" style="display:none;">
                <div class="form-row">
                    <label class="form-label" for="vxldTtSep">${escapeHtml(t('shp_dlg_separator'))}</label>
                    <div class="form-control">
                        <select id="vxldTtSep" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_separator'))}">
                            <option value="_" selected>${escapeHtml(t('shp_sep_underscore'))}</option>
                            <option value=" ">${escapeHtml(t('shp_sep_space'))}</option>
                            <option value="-">${escapeHtml(t('shp_sep_hyphen'))}</option>
                            <option value="">${escapeHtml(t('shp_sep_none'))}</option>
                        </select>
                    </div>
                </div>
                <div class="dialog-path-pill" id="vxldTtSeqPreview"></div>
            </div>
            <div class="vxl-dlg-card" id="vxldTtSheetCard" style="display:none;">
                <div class="vxl-dlg-grid-3">
                    <div class="form-field-stack">
                        <label for="vxldTtLayout">${escapeHtml(t('shp_dlg_sheet_layout'))}</label>
                        <select id="vxldTtLayout" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_sheet_layout'))}">
                            <option value="grid" selected>${escapeHtml(t('shp_layout_grid'))}</option>
                            <option value="horizontal">${escapeHtml(t('shp_layout_horizontal'))}</option>
                            <option value="vertical">${escapeHtml(t('shp_layout_vertical'))}</option>
                        </select>
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldTtCols">${escapeHtml(t('shp_dlg_columns'))}</label>
                        <input type="number" id="vxldTtCols" class="input-dark mono" min="1" max="1024" value="8" data-tooltip="${escapeHtml(t('tt_shp_dlg_columns'))}">
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldTtPad">${escapeHtml(t('shp_dlg_padding'))}</label>
                        <input type="number" id="vxldTtPad" class="input-dark mono" min="0" max="128" value="0" data-tooltip="${escapeHtml(t('tt_shp_dlg_padding'))}">
                    </div>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" id="vxldTtNameLbl" for="vxldTtName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="vxldTtName" class="input-dark mono" value="${escapeHtml(`${safeStem}_turntable.gif`)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('vxldTt', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="vxldTtConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="vxldTtConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_vxldRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxldTtErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('vxl_dlg_tt_ok'))}</button>
        `
    });

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#vxldTtFmt');
        const animSel = dialog.querySelector('#vxldTtAnimMode');
        const framesInput = dialog.querySelector('#vxldTtFrames');
        const dirSel = dialog.querySelector('#vxldTtDir');
        const fpsSel = dialog.querySelector('#vxldTtFps');
        const frameChips = Array.from(dialog.querySelectorAll('[data-vxld-tt-frames]'));
        const ssSel = dialog.querySelector('#vxldTtSs');
        const downSel = dialog.querySelector('#vxldTtDown');
        const shadowChk = dialog.querySelector('#vxldTtShadow');
        const transpChk = dialog.querySelector('#vxldTtTransp');
        const bgWrap = dialog.querySelector('#vxldTtBgWrap');
        const bgColor = dialog.querySelector('#vxldTtBgColor');
        const shadowHint = dialog.querySelector('#vxldTtShadowHint');
        const gifCard = dialog.querySelector('#vxldTtGifCard');
        const loopInfChk = dialog.querySelector('#vxldTtLoopInf');
        const loopWrap = dialog.querySelector('#vxldTtLoopWrap');
        const loopCountInput = dialog.querySelector('#vxldTtLoopCount');
        const seqCard = dialog.querySelector('#vxldTtSeqCard');
        const sepSel = dialog.querySelector('#vxldTtSep');
        const seqPreview = dialog.querySelector('#vxldTtSeqPreview');
        const sheetCard = dialog.querySelector('#vxldTtSheetCard');
        const layoutSel = dialog.querySelector('#vxldTtLayout');
        const colsInput = dialog.querySelector('#vxldTtCols');
        const padInput = dialog.querySelector('#vxldTtPad');
        const nameLbl = dialog.querySelector('#vxldTtNameLbl');
        const nameInput = dialog.querySelector('#vxldTtName');
        const conflictSel = dialog.querySelector('#vxldTtConflict');
        const errEl = dialog.querySelector('#vxldTtErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const savedTt = getDialogPref('vxlTurntable', {
            format: fmtSel.value,
            animMode: animSel.value,
            frames: Number(framesInput.value) || 32,
            direction: dirSel.value,
            fps: Number(fpsSel.value) || defaultFps,
            supersample: Number(ssSel.value) || 2,
            downscale: downSel.value,
            includeShadow: !!shadowChk.checked,
            transparentBg: !!transpChk.checked,
            bgHex: bgColor.value,
            loopInfinite: !!loopInfChk.checked,
            loopCount: Number(loopCountInput.value) || 1,
            separator: sepSel.value,
            layout: layoutSel.value,
            columns: Number(colsInput.value) || 8,
            padding: Number(padInput.value) || 0,
            conflictPolicy: conflictSel.value
        });
        _vxldApplySelectPref(fmtSel, savedTt.format);
        _vxldApplySelectPref(animSel, savedTt.animMode);
        if (Number.isFinite(Number(savedTt.frames)) && Number(savedTt.frames) >= 4 && Number(savedTt.frames) <= 360) {
            framesInput.value = String(Math.floor(Number(savedTt.frames)));
        }
        _vxldApplySelectPref(dirSel, savedTt.direction);
        _vxldApplySelectPref(fpsSel, savedTt.fps);
        _vxldApplySelectPref(ssSel, savedTt.supersample);
        _vxldApplySelectPref(downSel, savedTt.downscale);
        shadowChk.checked = _vxldReadBoolPref(savedTt.includeShadow, shadowChk.checked);
        transpChk.checked = _vxldReadBoolPref(savedTt.transparentBg, transpChk.checked);
        if (typeof savedTt.bgHex === 'string' && /^#[0-9a-fA-F]{6}$/.test(savedTt.bgHex)) {
            bgColor.value = savedTt.bgHex;
        }
        loopInfChk.checked = _vxldReadBoolPref(savedTt.loopInfinite, loopInfChk.checked);
        if (Number.isFinite(Number(savedTt.loopCount)) && Number(savedTt.loopCount) >= 0) {
            loopCountInput.value = String(Math.floor(Number(savedTt.loopCount)));
        }
        _vxldApplySelectPref(sepSel, savedTt.separator);
        _vxldApplySelectPref(layoutSel, savedTt.layout);
        if (Number.isFinite(Number(savedTt.columns)) && Number(savedTt.columns) >= 1) {
            colsInput.value = String(Math.floor(Number(savedTt.columns)));
        }
        if (Number.isFinite(Number(savedTt.padding)) && Number(savedTt.padding) >= 0) {
            padInput.value = String(Math.floor(Number(savedTt.padding)));
        }
        _vxldApplySelectPref(conflictSel, savedTt.conflictPolicy);

        let userEditedName = false;
        let userEditedCols = false;
        let getDest = () => safeDest;

        const defaultNameForFormat = (fmt) => {
            if (fmt === 'pngSeq') return safeStem;
            if (fmt === 'spriteSheet') return `${safeStem}_sheet.png`;
            return `${safeStem}_turntable.gif`;
        };
        nameInput.value = defaultNameForFormat(fmtSel.value);

        const syncFilename = () => {
            const fmt = fmtSel.value;
            if (!userEditedName) {
                nameInput.value = defaultNameForFormat(fmt);
            } else if (fmt === 'gif') {
                nameInput.value = _vxldSwapExt(nameInput.value, '.gif', safeStem);
            } else if (fmt === 'spriteSheet') {
                nameInput.value = _vxldSwapExt(nameInput.value, '.png', safeStem);
            } else {
                const { stem: curStem } = _dlgSplitStemExt(nameInput.value.trim());
                if (curStem) nameInput.value = curStem;
            }
        };

        const syncUi = () => {
            const fmt = fmtSel.value;
            const anim = animSel.value;
            gifCard.style.display = fmt === 'gif' ? 'flex' : 'none';
            seqCard.style.display = fmt === 'pngSeq' ? 'flex' : 'none';
            sheetCard.style.display = fmt === 'spriteSheet' ? 'flex' : 'none';
            nameLbl.textContent = fmt === 'pngSeq' ? t('shp_dlg_base_name') : t('dlg_media_filename');

            dirSel.disabled = anim === 'hva';
            fpsSel.disabled = fmt !== 'gif';
            framesInput.min = anim === 'hva' ? '1' : '4';

            bgWrap.style.display = transpChk.checked ? 'none' : 'flex';
            loopWrap.style.display = loopInfChk.checked ? 'none' : 'flex';
            colsInput.disabled = layoutSel.value !== 'grid';

            if (fmt === 'gif' && shadowChk.checked) {
                shadowHint.style.display = 'block';
                shadowHint.textContent = transpChk.checked
                    ? t('shp_dlg_gif_shadow_dither_hint')
                    : t('shp_dlg_gif_shadow_blend_hint');
            } else {
                shadowHint.style.display = 'none';
            }

            const nFrames = Math.max(1, Math.min(360, Math.floor(Number(framesInput.value) || 1)));
            if (!userEditedCols) {
                colsInput.value = String(Math.min(8, Math.max(1, Math.ceil(Math.sqrt(nFrames)))));
            }
            if (fmt === 'pngSeq') {
                const base = String(nameInput.value || '').trim() || safeStem;
                const sep = sepSel.value;
                seqPreview.textContent = nFrames <= 1
                    ? `${base}${sep}0000.png`
                    : `${base}${sep}0000.png … ${base}${sep}${_vxldPad4(nFrames - 1)}.png (${nFrames})`;
            }
        };

        const validate = () => {
            syncUi();
            const fmt = fmtSel.value;
            const anim = animSel.value;
            const minFrames = anim === 'hva' ? 1 : 4;

            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const frames = Number(framesInput.value);
            if (!Number.isInteger(frames) || frames < minFrames || frames > 360) {
                errEl.textContent = t('vxl_dlg_tt_err_frames', { min: minFrames });
                btnOk.disabled = true;
                return false;
            }
            if (fmt === 'gif' && !loopInfChk.checked) {
                const rawLc = String(loopCountInput.value || '').trim();
                if (rawLc !== '') {
                    const lc = Number(rawLc);
                    if (!Number.isInteger(lc) || lc < 0 || lc > 65535) {
                        errEl.textContent = t('shp_dlg_err_loop_count');
                        btnOk.disabled = true;
                        return false;
                    }
                }
            }
            if (fmt === 'spriteSheet') {
                const cols = Number(colsInput.value);
                if (layoutSel.value === 'grid' && (!Number.isInteger(cols) || cols < 1 || cols > 1024)) {
                    errEl.textContent = t('shp_dlg_err_columns');
                    btnOk.disabled = true;
                    return false;
                }
                const pad = Number(padInput.value);
                if (!Number.isInteger(pad) || pad < 0 || pad > 128) {
                    errEl.textContent = t('shp_dlg_err_padding');
                    btnOk.disabled = true;
                    return false;
                }
            }
            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(getDest()) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'vxldTt', safeDest, safePartner, validate);
        }

        fmtSel.addEventListener('change', () => {
            syncFilename();
            validate();
        });
        animSel.addEventListener('change', () => {
            if (animSel.value === 'hva' && canHvaAnim) {
                framesInput.value = String(Math.min(360, safeHvaFrames));
            } else if (Number(framesInput.value) < 4) {
                framesInput.value = '32';
            }
            validate();
        });
        frameChips.forEach((chip) => {
            chip.addEventListener('click', () => {
                framesInput.value = chip.getAttribute('data-vxld-tt-frames') || '32';
                validate();
            });
        });
        colsInput.addEventListener('input', () => {
            userEditedCols = true;
            validate();
        });
        nameInput.addEventListener('input', () => {
            userEditedName = true;
            validate();
        });
        [framesInput, dirSel, fpsSel, ssSel, downSel, shadowChk, transpChk, loopInfChk, loopCountInput, sepSel, layoutSel, padInput]
            .forEach((el) => {
                el.addEventListener('input', validate);
                el.addEventListener('change', validate);
            });

        const submit = () => {
            if (!validate()) return;
            const fmt = fmtSel.value;
            const loopInfinite = !!loopInfChk.checked;
            const rawLc = String(loopCountInput.value || '').trim();
            const parsedLc = Math.max(0, Math.min(65535, Math.floor(Number(rawLc) || 0)));
            const loopCount = loopInfinite ? 0 : (parsedLc > 0 ? parsedLc : null);
            const outName = fmt === 'gif'
                ? _vxldEnsureExt(nameInput.value, '.gif')
                : (fmt === 'spriteSheet' ? _vxldEnsureExt(nameInput.value, '.png') : nameInput.value.trim());

            const resultPayload = {
                format: fmt,
                animMode: animSel.value,
                frames: Math.floor(Number(framesInput.value)),
                clockwise: dirSel.value !== 'ccw',
                fps: Math.max(1, Math.min(60, Math.round(Number(fpsSel.value) || 15))),
                supersample: _VXLD_SUPERSAMPLE_OPTIONS.includes(Number(ssSel.value)) ? Number(ssSel.value) : 2,
                downscale: downSel.value || 'native',
                includeShadow: !!shadowChk.checked,
                transparentBg: !!transpChk.checked,
                bgHex: _vxldNormalizeHex(bgColor.value, '#000000'),
                layout: layoutSel.value || 'grid',
                columns: Math.max(1, Math.min(1024, Math.floor(Number(colsInput.value) || 8))),
                padding: Math.max(0, Math.min(128, Math.floor(Number(padInput.value) || 0))),
                separator: sepSel.value,
                loopInfinite,
                loopCount,
                fileName: outName,
                destLocation: getDest(),
                conflictPolicy: conflictSel.value
            };
            saveDialogPref('vxlTurntable', {
                format: resultPayload.format,
                animMode: resultPayload.animMode,
                frames: resultPayload.frames,
                direction: dirSel.value || 'cw',
                fps: resultPayload.fps,
                supersample: resultPayload.supersample,
                downscale: resultPayload.downscale,
                includeShadow: resultPayload.includeShadow,
                transparentBg: resultPayload.transparentBg,
                bgHex: resultPayload.bgHex,
                layout: resultPayload.layout,
                columns: resultPayload.columns,
                padding: resultPayload.padding,
                separator: resultPayload.separator,
                loopInfinite: resultPayload.loopInfinite,
                loopCount: parsedLc,
                conflictPolicy: resultPayload.conflictPolicy
            });
            finish(resultPayload);
        };

        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   RENDER VXL TO SHP DIALOG (TS / TD, 8/16/32/64 FACINGS + SHADOW HALF)
   ========================================================================== */

export function showVxlRenderToShpDialog({
    fileName = 'model.vxl',
    hasHva = false,
    hvaFrameCount = 1,
    palettes = [],
    activePalette = null,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const safeHvaFrames = Math.max(1, Math.floor(Number(hvaFrameCount) || 1));
    const canHvaAnim = !!hasHva && safeHvaFrames > 1;
    const { stem } = _dlgSplitStemExt(fileName || 'model.vxl');
    const safeStem = stem || 'model';
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _vxldSafeDest(defaultDestLocation);
    const safePartner = _vxldSafeDest(partnerLocation);

    const facingsOpts = _VXLD_FACINGS_OPTIONS.map(
        (n) => `<option value="${n}" ${n === 32 ? 'selected' : ''}>${n}</option>`
    ).join('');
    const sizeChipsHtml = _VXLD_SHP_SIZE_CHIPS.map(
        (px) => `<button type="button" class="suffix-chip-btn" data-vxld-shp-size="${px}">${px}×${px}</button>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('vxl_dlg_shp_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="shp-dlg-inline" style="justify-content:space-between;">
                <div class="dialog-info-box" style="flex:1; min-width:180px;">${t('dlg_conv_pal_source_html', { name: escapeHtml(fileName) })}</div>
                <span class="shp-dlg-seq-badge" id="vxldShpTotalBadge"></span>
            </div>
            <div class="dialog-warning-box" id="vxldShpLargeWarn" style="display:none;"></div>
            <div class="vxl-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('shp_dlg_sec_format'))}</div>
                <div class="form-row">
                    <label class="form-label" for="vxldShpFmt">${escapeHtml(t('shp_dlg_output_fmt'))}</label>
                    <div class="form-control">
                        <select id="vxldShpFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_shp_fmt'))}">
                            <option value="shpTs" selected>${escapeHtml(t('shp_fmt_ts'))}</option>
                            <option value="shpTd">${escapeHtml(t('shp_fmt_td'))}</option>
                        </select>
                    </div>
                </div>
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_compress'))}">
                        <input type="checkbox" id="vxldShpComp" checked>
                        <span>${escapeHtml(t('shp_dlg_use_compression'))}</span>
                    </label>
                    <label class="checkbox-row" id="vxldShpTrimRow" data-tooltip="${escapeHtml(t('tt_shp_dlg_auto_trim'))}">
                        <input type="checkbox" id="vxldShpTrim" checked>
                        <span>${escapeHtml(t('shp_dlg_auto_trim'))}</span>
                    </label>
                    <label class="checkbox-row" id="vxldShpRadarRow" data-tooltip="${escapeHtml(t('tt_shp_dlg_auto_radar'))}">
                        <input type="checkbox" id="vxldShpRadar" checked>
                        <span>${escapeHtml(t('shp_dlg_auto_radar'))}</span>
                    </label>
                </div>
            </div>
            <div class="vxl-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('vxl_dlg_shp_sec_capture'))}</div>
                <div class="vxl-dlg-grid-3">
                    <div class="form-field-stack">
                        <label for="vxldShpAnim">${escapeHtml(t('vxl_dlg_tt_anim_mode'))}</label>
                        <select id="vxldShpAnim" class="select-dark">
                            <option value="facings" selected>${escapeHtml(t('vxl_dlg_shp_anim_facings'))}</option>
                            <option value="hva" ${canHvaAnim ? '' : 'disabled'}>${escapeHtml(t('vxl_dlg_shp_anim_hva', { count: safeHvaFrames }))}</option>
                            <option value="combined" ${canHvaAnim ? '' : 'disabled'}>${escapeHtml(t('vxl_dlg_shp_anim_combined'))}</option>
                        </select>
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldShpFacings">${escapeHtml(t('vxl_dlg_shp_facings'))}</label>
                        <select id="vxldShpFacings" class="select-dark" data-tooltip="${escapeHtml(t('tt_vxl_dlg_shp_facings'))}">${facingsOpts}</select>
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldShpStep">${escapeHtml(t('vxl_dlg_shp_hva_step'))}</label>
                        <input type="number" id="vxldShpStep" class="input-dark mono" min="1" max="${safeHvaFrames}" value="1" ${canHvaAnim ? '' : 'disabled'} data-tooltip="${escapeHtml(t('tt_vxl_dlg_shp_hva_step'))}">
                    </div>
                </div>
                <div class="vxl-dlg-grid-3">
                    <div class="form-field-stack">
                        <label for="vxldShpW">${escapeHtml(t('shp_dlg_new_width'))}</label>
                        <input type="number" id="vxldShpW" class="input-dark mono" min="16" max="1024" value="128">
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldShpH">${escapeHtml(t('shp_dlg_new_height'))}</label>
                        <input type="number" id="vxldShpH" class="input-dark mono" min="16" max="1024" value="128">
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldShpSs">${escapeHtml(t('vxl_dlg_supersample'))}</label>
                        <select id="vxldShpSs" class="select-dark" data-tooltip="${escapeHtml(t('tt_vxl_dlg_supersample'))}">${_vxldRenderSupersampleOptions(2)}</select>
                    </div>
                </div>
                <div class="suffix-chips">${sizeChipsHtml}</div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_vxl_dlg_shp_shadows'))}">
                    <input type="checkbox" id="vxldShpShadows" checked>
                    <span>${escapeHtml(t('vxl_dlg_shp_include_shadows'))}</span>
                </label>
            </div>
            <div class="vxl-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('vxl_dlg_shp_sec_palette'))}</div>
                <div class="form-row">
                    <label class="form-label" for="vxldShpPal">${escapeHtml(t('shp_dlg_palette_label'))}</label>
                    <div class="form-control">
                        ${_dlgRenderPalettePickerHtml({
                            id: 'vxldShpPal',
                            dataAttr: 'data-vxld-shp-pal-bar',
                            showBrowse: true,
                            tooltip: t('tt_shp_dlg_palette'),
                            initialName: t('dlg_conv_img_pal_active')
                        })}
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldShpApply">${escapeHtml(t('dlg_conv_img_mode'))}</label>
                    <div class="form-control">
                        <select id="vxldShpApply" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_apply_mode'))}">${_vxldRenderApplyModeOptions('perceptualRedmean', false)}</select>
                    </div>
                </div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_protect_remap'))}">
                    <input type="checkbox" id="vxldShpRemap" checked>
                    <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
                </label>
            </div>
            <div class="form-row">
                <label class="form-label" for="vxldShpName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="vxldShpName" class="input-dark mono" value="${escapeHtml(`${safeStem}.shp`)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('vxldShp', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="vxldShpConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="vxldShpConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_vxldRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxldShpErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('vxl_dlg_shp_ok'))}</button>
        `
    });

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const totalBadge = dialog.querySelector('#vxldShpTotalBadge');
        const largeWarn = dialog.querySelector('#vxldShpLargeWarn');
        const fmtSel = dialog.querySelector('#vxldShpFmt');
        const compChk = dialog.querySelector('#vxldShpComp');
        const trimRow = dialog.querySelector('#vxldShpTrimRow');
        const trimChk = dialog.querySelector('#vxldShpTrim');
        const radarRow = dialog.querySelector('#vxldShpRadarRow');
        const radarChk = dialog.querySelector('#vxldShpRadar');
        const animSel = dialog.querySelector('#vxldShpAnim');
        const facingsSel = dialog.querySelector('#vxldShpFacings');
        const stepInput = dialog.querySelector('#vxldShpStep');
        const wInput = dialog.querySelector('#vxldShpW');
        const hInput = dialog.querySelector('#vxldShpH');
        const ssSel = dialog.querySelector('#vxldShpSs');
        const sizeChips = Array.from(dialog.querySelectorAll('[data-vxld-shp-size]'));
        const shadowsChk = dialog.querySelector('#vxldShpShadows');
        const applySel = dialog.querySelector('#vxldShpApply');
        const remapChk = dialog.querySelector('#vxldShpRemap');
        const nameInput = dialog.querySelector('#vxldShpName');
        const conflictSel = dialog.querySelector('#vxldShpConflict');
        const errEl = dialog.querySelector('#vxldShpErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const savedShp = getDialogPref('vxlRenderShp', {
            outputFormat: fmtSel.value,
            useCompression: !!compChk.checked,
            autoTrim: !!trimChk.checked,
            autoRadar: !!radarChk.checked,
            animMode: animSel.value,
            facings: Number(facingsSel.value) || 32,
            hvaStep: Number(stepInput.value) || 1,
            width: Number(wInput.value) || 128,
            height: Number(hInput.value) || 128,
            supersample: Number(ssSel.value) || 2,
            includeShadows: !!shadowsChk.checked,
            applyMode: applySel.value,
            protectRemapBand: !!remapChk.checked,
            conflictPolicy: conflictSel.value
        });
        _vxldApplySelectPref(fmtSel, savedShp.outputFormat);
        compChk.checked = _vxldReadBoolPref(savedShp.useCompression, compChk.checked);
        trimChk.checked = _vxldReadBoolPref(savedShp.autoTrim, trimChk.checked);
        radarChk.checked = _vxldReadBoolPref(savedShp.autoRadar, radarChk.checked);
        _vxldApplySelectPref(animSel, savedShp.animMode);
        _vxldApplySelectPref(facingsSel, savedShp.facings);
        if (canHvaAnim && Number.isFinite(Number(savedShp.hvaStep)) && Number(savedShp.hvaStep) >= 1) {
            stepInput.value = String(Math.min(safeHvaFrames, Math.floor(Number(savedShp.hvaStep))));
        }
        if (Number.isFinite(Number(savedShp.width)) && Number(savedShp.width) >= 16 && Number(savedShp.width) <= 1024) {
            wInput.value = String(Math.floor(Number(savedShp.width)));
        }
        if (Number.isFinite(Number(savedShp.height)) && Number(savedShp.height) >= 16 && Number(savedShp.height) <= 1024) {
            hInput.value = String(Math.floor(Number(savedShp.height)));
        }
        _vxldApplySelectPref(ssSel, savedShp.supersample);
        shadowsChk.checked = _vxldReadBoolPref(savedShp.includeShadows, shadowsChk.checked);
        _vxldApplySelectPref(applySel, savedShp.applyMode);
        remapChk.checked = _vxldReadBoolPref(savedShp.protectRemapBand, remapChk.checked);
        _vxldApplySelectPref(conflictSel, savedShp.conflictPolicy);

        let palList = Array.isArray(palettes) ? palettes.slice() : [];
        const initPal = _vxldFindInitialPalette(palList, activePalette);
        if (initPal && !palList.some((p) => p && _dlgPaletteEntryKey(p) === _dlgPaletteEntryKey(initPal))) {
            palList.unshift(initPal);
        }
        const palPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-vxld-shp-pal-bar]'),
            getPalettes: () => palList,
            setPalettes: (next) => { palList = next; },
            initialPalette: initPal,
            emptyLabel: t('dlg_conv_img_pal_active'),
            defaultTooltip: t('tt_shp_dlg_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null
        });

        let getDest = () => safeDest;

        const syncUi = () => {
            const isTs = fmtSel.value === 'shpTs';
            trimChk.disabled = !isTs;
            radarChk.disabled = !isTs;
            trimRow.classList.toggle('disabled', !isTs);
            radarRow.classList.toggle('disabled', !isTs);

            const anim = animSel.value;
            facingsSel.disabled = anim === 'hva';
            stepInput.disabled = !canHvaAnim || anim === 'facings';

            const facings = Number(facingsSel.value) || 32;
            const step = Math.max(1, Math.min(safeHvaFrames, Math.floor(Number(stepInput.value) || 1)));
            const sampledHva = Math.max(1, Math.ceil(safeHvaFrames / step));
            const baseFrames = anim === 'facings'
                ? facings
                : (anim === 'hva' ? sampledHva : facings * sampledHva);
            const withShadows = !!shadowsChk.checked;
            const total = withShadows ? baseFrames * 2 : baseFrames;

            totalBadge.textContent = withShadows
                ? t('vxl_dlg_shp_total_badge_shadows', { base: baseFrames, total })
                : t('vxl_dlg_shp_total_badge', { total });

            if (total > 512) {
                largeWarn.style.display = 'block';
                largeWarn.textContent = t('vxl_dlg_shp_large_warn', { total });
            } else {
                largeWarn.style.display = 'none';
            }
        };

        const validate = () => {
            syncUi();
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (canHvaAnim && animSel.value !== 'facings') {
                const stp = Number(stepInput.value);
                if (!Number.isInteger(stp) || stp < 1 || stp > safeHvaFrames) {
                    errEl.textContent = t('vxl_dlg_shp_err_step', { max: safeHvaFrames });
                    btnOk.disabled = true;
                    return false;
                }
            }
            const w = Number(wInput.value);
            const h = Number(hInput.value);
            if (!Number.isInteger(w) || w < 16 || w > 1024 || !Number.isInteger(h) || h < 16 || h > 1024) {
                errEl.textContent = t('vxl_dlg_shp_err_dims');
                btnOk.disabled = true;
                return false;
            }
            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(getDest()) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'vxldShp', safeDest, safePartner, validate);
        }

        sizeChips.forEach((chip) => {
            chip.addEventListener('click', () => {
                const px = chip.getAttribute('data-vxld-shp-size') || '128';
                wInput.value = px;
                hInput.value = px;
                validate();
            });
        });

        [fmtSel, animSel, facingsSel, stepInput, wInput, hInput, ssSel, shadowsChk, nameInput]
            .forEach((el) => {
                el.addEventListener('input', validate);
                el.addEventListener('change', validate);
            });

        const submit = () => {
            if (!validate()) return;
            const isTs = fmtSel.value === 'shpTs';
            const facingsNum = Number(facingsSel.value);
            const resultPayload = {
                outputFormat: isTs ? 'shpTs' : 'shpTd',
                facings: _VXLD_FACINGS_OPTIONS.includes(facingsNum) ? facingsNum : 32,
                animMode: animSel.value,
                hvaStep: Math.max(1, Math.min(safeHvaFrames, Math.floor(Number(stepInput.value) || 1))),
                width: Math.floor(Number(wInput.value)),
                height: Math.floor(Number(hInput.value)),
                supersample: _VXLD_SUPERSAMPLE_OPTIONS.includes(Number(ssSel.value)) ? Number(ssSel.value) : 2,
                includeShadows: !!shadowsChk.checked,
                paletteSource: palPicker.getPalette(),
                applyMode: applySel.value,
                protectRemapBand: !!remapChk.checked,
                useCompression: !!compChk.checked,
                autoTrim: isTs && !!trimChk.checked,
                autoRadar: isTs && !!radarChk.checked,
                fileName: _vxldEnsureExt(nameInput.value, '.shp'),
                destLocation: getDest(),
                conflictPolicy: conflictSel.value
            };
            saveDialogPref('vxlRenderShp', {
                outputFormat: resultPayload.outputFormat,
                facings: resultPayload.facings,
                animMode: resultPayload.animMode,
                hvaStep: resultPayload.hvaStep,
                width: resultPayload.width,
                height: resultPayload.height,
                supersample: resultPayload.supersample,
                includeShadows: resultPayload.includeShadows,
                applyMode: resultPayload.applyMode,
                protectRemapBand: resultPayload.protectRemapBand,
                useCompression: resultPayload.useCompression,
                autoTrim: !!trimChk.checked,
                autoRadar: !!radarChk.checked,
                conflictPolicy: resultPayload.conflictPolicy
            });
            finish(resultPayload);
        };

        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   EXPORT VXL GEOMETRY / REPORT / EMBEDDED PALETTE DIALOG
   ========================================================================== */

export function showVxlExportGeoDialog({
    fileName = 'model.vxl',
    hasEmbeddedPal = false,
    parts = [],
    currentFrame = 0,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const partList = Array.isArray(parts) ? parts : [];
    const { stem } = _dlgSplitStemExt(fileName || 'model.vxl');
    const safeStem = stem || 'model';
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _vxldSafeDest(defaultDestLocation);
    const safePartner = _vxldSafeDest(partnerLocation);

    let maxFrames = 1;
    for (let i = 0; i < partList.length; i++) {
        const nf = Number(partList[i] && partList[i].hva && partList[i].hva.numFrames) || 1;
        if (nf > maxFrames) maxFrames = nf;
    }
    const initFrame1 = Math.max(1, Math.min(maxFrames, Math.floor(Number(currentFrame) || 0) + 1));

    const anyDefaultVis = partList.some((p) => p && p.defaultVisible !== false);
    const partsHtml = partList.length > 0 ? partList.map((p, i) => {
        const idx = Number.isInteger(p.index) ? p.index : i;
        const checked = anyDefaultVis ? (p.defaultVisible !== false) : true;
        const role = p.role ? `<span class="shp-viewer-badge">${escapeHtml(String(p.role))}</span>` : '';
        const vox = Number.isFinite(Number(p.totalVoxels))
            ? `<span style="margin-left:auto; color:var(--text-muted); font-family:var(--font-mono); font-size:10.5px;">${escapeHtml(t('vxl_dlg_geo_voxels_count', { count: Number(p.totalVoxels) }))}</span>`
            : '';
        return `
            <label class="vxl-dlg-part-item">
                <input type="checkbox" data-vxld-geo-part="${idx}" ${checked ? 'checked' : ''} style="accent-color:var(--accent); margin:0;">
                <span class="mono" style="font-weight:600;">${escapeHtml(p.name || `#${idx}`)}</span>
                ${role}
                ${vox}
            </label>
        `;
    }).join('') : '';

    const dialog = _dlgMountDialog({
        title: t('vxl_dlg_geo_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">${t('dlg_conv_pal_source_html', { name: escapeHtml(fileName) })}</div>
            <div class="form-row">
                <label class="form-label" for="vxldGeoFmt">${escapeHtml(t('dlg_conv_img_out_fmt'))}</label>
                <div class="form-control">
                    <select id="vxldGeoFmt" class="select-dark">
                        <option value="obj" selected>${escapeHtml(t('vxl_dlg_geo_fmt_obj'))}</option>
                        <option value="ply">${escapeHtml(t('vxl_dlg_geo_fmt_ply'))}</option>
                        <option value="report">${escapeHtml(t('vxl_dlg_geo_fmt_report'))}</option>
                        <option value="embeddedPal" ${hasEmbeddedPal ? '' : 'disabled'}>${escapeHtml(t('vxl_dlg_geo_fmt_pal'))}</option>
                    </select>
                </div>
            </div>
            <div class="vxl-dlg-note" id="vxldGeoObjHint">${escapeHtml(t('vxl_dlg_geo_obj_hint'))}</div>
            ${!hasEmbeddedPal ? `<div class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_geo_no_embedded_pal'))}</div>` : ''}
            <div class="vxl-dlg-card" id="vxldGeoMeshCard">
                <div class="form-row" id="vxldGeoFrameRow">
                    <label class="form-label" for="vxldGeoFrame">${escapeHtml(t('vxl_dlg_geo_frame'))}</label>
                    <div class="form-control shp-dlg-inline">
                        <input type="number" id="vxldGeoFrame" class="input-dark mono" style="width:100px;" min="1" max="${maxFrames}" value="${initFrame1}" ${maxFrames <= 1 ? 'disabled' : ''} data-tooltip="${escapeHtml(t('tt_vxl_dlg_geo_frame'))}">
                        <span style="font-size:11.5px; color:var(--text-muted); font-family:var(--font-mono);">/ ${maxFrames}</span>
                    </div>
                </div>
                ${partList.length > 0 ? `
                    <div class="form-field-stack">
                        <div class="shp-dlg-inline" style="justify-content:space-between;">
                            <label>${escapeHtml(t('vxl_dlg_geo_parts'))}</label>
                            <button type="button" class="suffix-chip-btn" id="vxldGeoSelAll">${escapeHtml(t('vxl_dlg_geo_select_all'))}</button>
                        </div>
                        <div class="vxl-dlg-part-checklist">${partsHtml}</div>
                    </div>
                ` : ''}
            </div>
            <div class="vxl-dlg-card" id="vxldGeoPalCard" style="display:none;">
                <div class="form-row">
                    <label class="form-label" for="vxldGeoPalFmt">${escapeHtml(t('dlg_ext_pal_fmt'))}</label>
                    <div class="form-control">
                        <select id="vxldGeoPalFmt" class="select-dark">${_vxldRenderPalFormatOptions('westwood6Bit')}</select>
                    </div>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="vxldGeoName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="vxldGeoName" class="input-dark mono" value="${escapeHtml(`${safeStem}.obj`)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('vxldGeo', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="vxldGeoConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="vxldGeoConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_vxldRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxldGeoErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('vxl_dlg_geo_ok'))}</button>
        `
    });

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#vxldGeoFmt');
        const objHint = dialog.querySelector('#vxldGeoObjHint');
        const meshCard = dialog.querySelector('#vxldGeoMeshCard');
        const frameRow = dialog.querySelector('#vxldGeoFrameRow');
        const frameInput = dialog.querySelector('#vxldGeoFrame');
        const selAllBtn = dialog.querySelector('#vxldGeoSelAll');
        const partChecks = Array.from(dialog.querySelectorAll('[data-vxld-geo-part]'));
        const palCard = dialog.querySelector('#vxldGeoPalCard');
        const palFmtSel = dialog.querySelector('#vxldGeoPalFmt');
        const nameInput = dialog.querySelector('#vxldGeoName');
        const conflictSel = dialog.querySelector('#vxldGeoConflict');
        const errEl = dialog.querySelector('#vxldGeoErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const savedGeo = getDialogPref('vxlExportGeo', {
            format: fmtSel.value,
            palFormat: palFmtSel.value,
            conflictPolicy: conflictSel.value
        });
        _vxldApplySelectPref(fmtSel, savedGeo.format);
        _vxldApplySelectPref(palFmtSel, savedGeo.palFormat);
        _vxldApplySelectPref(conflictSel, savedGeo.conflictPolicy);

        let userEditedName = false;
        let getDest = () => safeDest;

        const extForFormat = (fmt) => {
            if (fmt === 'ply') return '.ply';
            if (fmt === 'report') return '.txt';
            if (fmt === 'embeddedPal') return '.pal';
            return '.obj';
        };

        const defaultNameForFormat = (fmt) => {
            if (fmt === 'report') return `${safeStem}_report.txt`;
            return `${safeStem}${extForFormat(fmt)}`;
        };
        nameInput.value = defaultNameForFormat(fmtSel.value);

        const getSelectedParts = () => {
            if (partChecks.length === 0) return [0];
            return partChecks
                .filter((c) => c.checked)
                .map((c) => Number(c.getAttribute('data-vxld-geo-part')))
                .filter((n) => Number.isInteger(n) && n >= 0);
        };

        const syncUi = () => {
            const fmt = fmtSel.value;
            const isMesh = fmt === 'obj' || fmt === 'ply';
            const isReport = fmt === 'report';
            const isPal = fmt === 'embeddedPal';
            objHint.style.display = fmt === 'obj' ? 'block' : 'none';
            meshCard.style.display = (isMesh || (isReport && partList.length > 0)) ? 'flex' : 'none';
            frameRow.style.display = isMesh ? 'flex' : 'none';
            palCard.style.display = isPal ? 'flex' : 'none';
        };

        const validate = () => {
            syncUi();
            const fmt = fmtSel.value;
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (fmt === 'obj' || fmt === 'ply') {
                const f1 = Number(frameInput.value);
                if (maxFrames > 1 && (!Number.isInteger(f1) || f1 < 1 || f1 > maxFrames)) {
                    errEl.textContent = t('vxl_dlg_geo_err_frame', { max: maxFrames });
                    btnOk.disabled = true;
                    return false;
                }
                if (partChecks.length > 0 && getSelectedParts().length === 0) {
                    errEl.textContent = t('vxl_dlg_geo_err_no_parts');
                    btnOk.disabled = true;
                    return false;
                }
            }
            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(getDest()) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'vxldGeo', safeDest, safePartner, validate);
        }

        fmtSel.addEventListener('change', () => {
            const fmt = fmtSel.value;
            if (!userEditedName) {
                nameInput.value = defaultNameForFormat(fmt);
            } else {
                nameInput.value = _vxldSwapExt(nameInput.value, extForFormat(fmt), safeStem);
            }
            validate();
        });
        nameInput.addEventListener('input', () => {
            userEditedName = true;
            validate();
        });
        if (selAllBtn) {
            selAllBtn.addEventListener('click', () => {
                partChecks.forEach((c) => { c.checked = true; });
                validate();
            });
        }
        partChecks.forEach((c) => c.addEventListener('change', validate));
        frameInput.addEventListener('input', validate);
        frameInput.addEventListener('change', validate);

        const submit = () => {
            if (!validate()) return;
            const fmt = fmtSel.value;
            const f1 = Math.max(1, Math.min(maxFrames, Math.floor(Number(frameInput.value) || 1)));
            const resultPayload = {
                format: fmt,
                palFormat: palFmtSel.value === 'jascPal' ? 'jascPal' : 'westwood6Bit',
                partIndices: getSelectedParts(),
                frameIndex: f1 - 1,
                fileName: _vxldEnsureExt(nameInput.value, extForFormat(fmt)),
                destLocation: getDest(),
                conflictPolicy: conflictSel.value
            };
            saveDialogPref('vxlExportGeo', {
                format: resultPayload.format,
                palFormat: resultPayload.palFormat,
                conflictPolicy: resultPayload.conflictPolicy
            });
            finish(resultPayload);
        };

        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   VXL QUICK EDIT DIALOG (5 TABS: NORMALS, RE-PALETTE, EMBEDDED PAL, META, IDENTITY HVA)
   ========================================================================== */

export function showVxlQuickEditDialog({
    fileName = 'model.vxl',
    vxlPart = null,
    palettes = [],
    activePalette = null,
    embeddedPaletteRgb8 = null,
    defaultDestLocation = null,
    partnerLocation = null,
    initialMode = 'convertNormals'
} = {}) {
    const validModes = ['convertNormals', 'repalette', 'setEmbeddedPalette', 'updateSectionMeta', 'generateIdentityHva'];
    let activeMode = validModes.includes(initialMode) ? initialMode : 'convertNormals';

    const sections = Array.isArray(vxlPart && vxlPart.sections) ? vxlPart.sections : [];
    const curNormalType = Number(vxlPart && vxlPart.normalType) === 2 ? 2 : 4;
    const defaultTargetType = curNormalType === 2 ? 4 : 2;
    const rawEmbedded = embeddedPaletteRgb8 || (vxlPart && vxlPart.embeddedPaletteRgb8) || null;
    const hasEmbedded = _vxldIsEmbeddedPaletteUsable(rawEmbedded);
    const embeddedEntry = hasEmbedded ? {
        id: '__vxl_embedded__',
        name: t('vxl_dlg_qe_embedded_name'),
        originKind: 'currentMix',
        originLabel: fileName,
        fullPathTooltip: `${fileName} ${t('vxl_dlg_qe_embedded_name')}`,
        colorsRgb8: _vxldNormalizeRgb8(rawEmbedded),
        previewStrip: _vxldBuildPreviewStrip(rawEmbedded)
    } : null;

    const { stem } = _dlgSplitStemExt(fileName || 'model.vxl');
    const safeStem = stem || 'model';
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _vxldSafeDest(defaultDestLocation);
    const safePartner = _vxldSafeDest(partnerLocation);

    const tabsSpec = [
        { id: 'convertNormals', key: 'vxl_dlg_qe_tab_normals' },
        { id: 'repalette', key: 'vxl_dlg_qe_tab_repalette' },
        { id: 'setEmbeddedPalette', key: 'vxl_dlg_qe_tab_embedded' },
        { id: 'updateSectionMeta', key: 'vxl_dlg_qe_tab_meta' },
        { id: 'generateIdentityHva', key: 'vxl_dlg_qe_tab_id_hva' }
    ];
    const tabsHtml = tabsSpec.map(
        (tb) => `<button type="button" class="vxl-dlg-tab${tb.id === activeMode ? ' active' : ''}" data-vxld-qe-tab="${tb.id}" role="tab" aria-selected="${tb.id === activeMode ? 'true' : 'false'}">${escapeHtml(t(tb.key))}</button>`
    ).join('');

    const sectionOptsHtml = sections.map((sec, i) => {
        const idx = Number.isInteger(sec.index) ? sec.index : i;
        const sz = Array.isArray(sec.size) && sec.size.length >= 3 ? ` (${sec.size[0]}×${sec.size[1]}×${sec.size[2]})` : '';
        return `<option value="${idx}">#${idx}: ${escapeHtml(sec.name || `SEC_${idx}`)}${escapeHtml(sz)}</option>`;
    }).join('');

    const matrixInputsHtml = Array.from({ length: 12 }, (_, i) => {
        const r = Math.floor(i / 4);
        const c = i % 4;
        return `<input type="number" step="any" class="input-dark mono" data-vxld-qe-m="${i}" value="${_VXLD_IDENTITY_3X4[i]}" aria-label="m[${r}][${c}]">`;
    }).join('');

    const secListPreviewHtml = sections.length > 0
        ? sections.map((sec, i) => `<div class="dialog-preview-row"><span>#${i}</span><span class="new-name">${escapeHtml(sec.name || `SEC_${i}`)}</span></div>`).join('')
        : `<div class="dialog-preview-row"><em>${escapeHtml(t('vxl_dlg_qe_no_sections'))}</em></div>`;

    const defaultOutName = activeMode === 'generateIdentityHva' ? `${safeStem}.hva` : _vxldEnsureExt(fileName || `${safeStem}.vxl`, '.vxl');

    const dialog = _dlgMountDialog({
        title: t('vxl_dlg_qe_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">${t('dlg_conv_pal_source_html', { name: escapeHtml(fileName) })}</div>
            <div class="vxl-dlg-tabs" role="tablist">${tabsHtml}</div>

            <div class="vxl-dlg-card" data-vxld-qe-panel="convertNormals">
                <div class="shp-dlg-inline">
                    <span class="shp-viewer-badge shp-viewer-badge-fmt">${escapeHtml(t('vxl_dlg_qe_cur_normals', { label: curNormalType === 2 ? 'TS · 36' : 'RA2 · 244' }))}</span>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldQeNormTarget">${escapeHtml(t('vxl_dlg_qe_target_normals'))}</label>
                    <div class="form-control">
                        <select id="vxldQeNormTarget" class="select-dark">
                            <option value="2" ${defaultTargetType === 2 ? 'selected' : ''}>${escapeHtml(t('vxl_dlg_qe_norm_ts'))}</option>
                            <option value="4" ${defaultTargetType === 4 ? 'selected' : ''}>${escapeHtml(t('vxl_dlg_qe_norm_ra2'))}</option>
                        </select>
                    </div>
                </div>
                <label class="checkbox-row checkbox-row-stacked" data-tooltip="${escapeHtml(t('tt_vxl_dlg_qe_bake'))}">
                    <input type="checkbox" id="vxldQeNormBake">
                    <span class="dlg-checkbox-text">
                        <span>${escapeHtml(t('vxl_dlg_qe_bake_normals'))}</span>
                        <span class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_qe_bake_hint'))}</span>
                    </span>
                </label>
            </div>

            <div class="vxl-dlg-card" data-vxld-qe-panel="repalette" style="display:none;">
                <div class="vxl-dlg-grid-2">
                    <div class="form-field-stack">
                        <div class="shp-dlg-inline" style="justify-content:space-between;">
                            <label for="vxldQeSrcPal">${escapeHtml(t('shp_dlg_src_palette'))}</label>
                            ${embeddedEntry ? `<button type="button" class="suffix-chip-btn" id="vxldQeUseEmbSrc">${escapeHtml(t('vxl_dlg_qe_use_embedded_src'))}</button>` : ''}
                        </div>
                        ${_dlgRenderPalettePickerHtml({
                            id: 'vxldQeSrcPal',
                            dataAttr: 'data-vxld-qe-src-bar',
                            showBrowse: true,
                            tooltip: t('shp_dlg_src_palette'),
                            initialName: t('dlg_conv_img_pal_active')
                        })}
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldQeDstPal">${escapeHtml(t('shp_dlg_dst_palette'))}</label>
                        ${_dlgRenderPalettePickerHtml({
                            id: 'vxldQeDstPal',
                            dataAttr: 'data-vxld-qe-dst-bar',
                            showBrowse: true,
                            tooltip: t('shp_dlg_dst_palette'),
                            initialName: t('dlg_conv_img_pal_active')
                        })}
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldQeApply">${escapeHtml(t('dlg_conv_img_mode'))}</label>
                    <div class="form-control">
                        <select id="vxldQeApply" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_apply_mode'))}">${_vxldRenderApplyModeOptions('perceptualRedmean', true)}</select>
                    </div>
                </div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_preserve_zero'))}">
                    <input type="checkbox" id="vxldQeZero" checked>
                    <span>${escapeHtml(t('shp_dlg_preserve_zero'))}</span>
                </label>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_protect_remap'))}">
                    <input type="checkbox" id="vxldQeRemap" checked>
                    <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
                </label>
                <div class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_qe_repal_hint'))}</div>
            </div>

            <div class="vxl-dlg-card" data-vxld-qe-panel="setEmbeddedPalette" style="display:none;">
                <div class="vid-rate-radios">
                    <label class="vid-radio-pill">
                        <input type="radio" name="vxldQeEmbAction" value="set" checked>
                        <span>${escapeHtml(t('vxl_dlg_qe_emb_set'))}</span>
                    </label>
                    <label class="vid-radio-pill">
                        <input type="radio" name="vxldQeEmbAction" value="clear">
                        <span>${escapeHtml(t('vxl_dlg_qe_emb_clear'))}</span>
                    </label>
                </div>
                <div class="form-row" id="vxldQeEmbPickRow">
                    <label class="form-label" for="vxldQeEmbPal">${escapeHtml(t('shp_dlg_palette_label'))}</label>
                    <div class="form-control">
                        ${_dlgRenderPalettePickerHtml({
                            id: 'vxldQeEmbPal',
                            dataAttr: 'data-vxld-qe-emb-bar',
                            showBrowse: true,
                            tooltip: t('tt_shp_dlg_palette'),
                            initialName: t('dlg_conv_img_pal_active')
                        })}
                    </div>
                </div>
                <div class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_qe_emb_hint'))}</div>
            </div>

            <div class="vxl-dlg-card" data-vxld-qe-panel="updateSectionMeta" style="display:none;">
                ${sections.length > 0 ? `
                    <div class="form-row">
                        <label class="form-label" for="vxldQeSecSel">${escapeHtml(t('vxl_dlg_qe_section_label'))}</label>
                        <div class="form-control">
                            <select id="vxldQeSecSel" class="select-dark mono">${sectionOptsHtml}</select>
                        </div>
                    </div>
                    <div class="vxl-dlg-grid-2">
                        <div class="form-field-stack">
                            <div class="shp-dlg-inline" style="justify-content:space-between;">
                                <label for="vxldQeSecName">${escapeHtml(t('vxl_dlg_qe_sec_name'))}</label>
                                <span class="mono" id="vxldQeSecBytes" style="font-size:10.5px; color:var(--text-muted);">0 / 16 Bytes</span>
                            </div>
                            <input type="text" id="vxldQeSecName" class="input-dark mono" maxlength="16" autocomplete="off" spellcheck="false" data-tooltip="${escapeHtml(t('tt_vxl_dlg_qe_sec_name'))}">
                        </div>
                        <div class="form-field-stack">
                            <label for="vxldQeSecScale">${escapeHtml(t('vxl_dlg_qe_sec_scale'))}</label>
                            <input type="number" step="any" id="vxldQeSecScale" class="input-dark mono" value="0.083333">
                        </div>
                    </div>
                    <div class="form-field-stack">
                        <label>${escapeHtml(t('vxl_dlg_qe_min_bounds'))}</label>
                        <div class="vxl-dlg-vec3">
                            <input type="number" step="any" id="vxldQeMinX" class="input-dark mono" aria-label="Min X">
                            <input type="number" step="any" id="vxldQeMinY" class="input-dark mono" aria-label="Min Y">
                            <input type="number" step="any" id="vxldQeMinZ" class="input-dark mono" aria-label="Min Z">
                        </div>
                    </div>
                    <div class="form-field-stack">
                        <label>${escapeHtml(t('vxl_dlg_qe_max_bounds'))}</label>
                        <div class="vxl-dlg-vec3">
                            <input type="number" step="any" id="vxldQeMaxX" class="input-dark mono" aria-label="Max X">
                            <input type="number" step="any" id="vxldQeMaxY" class="input-dark mono" aria-label="Max Y">
                            <input type="number" step="any" id="vxldQeMaxZ" class="input-dark mono" aria-label="Max Z">
                        </div>
                    </div>
                    <div class="dlg-checkbox-hint mono" id="vxldQeSecDims"></div>
                    <div class="form-field-stack">
                        <div class="shp-dlg-inline" style="justify-content:space-between;">
                            <label>${escapeHtml(t('vxl_dlg_qe_transform'))}</label>
                            <button type="button" class="suffix-chip-btn" id="vxldQeResetId" data-tooltip="${escapeHtml(t('tt_vxl_dlg_qe_identity'))}">${escapeHtml(t('vxl_dlg_qe_reset_identity'))}</button>
                        </div>
                        <div class="vxl-dlg-matrix-grid">${matrixInputsHtml}</div>
                    </div>
                ` : `<div class="dialog-warning-box">${escapeHtml(t('vxl_dlg_qe_no_sections'))}</div>`}
            </div>

            <div class="vxl-dlg-card" data-vxld-qe-panel="generateIdentityHva" style="display:none;">
                <div class="vxl-dlg-note">${escapeHtml(t('vxl_dlg_qe_id_hva_info', { count: sections.length }))}</div>
                <div class="dialog-preview-list" style="max-height:140px;">${secListPreviewHtml}</div>
            </div>

            <div class="form-row">
                <label class="form-label" for="vxldQeName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="vxldQeName" class="input-dark mono" value="${escapeHtml(defaultOutName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('vxldQe', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="vxldQeConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="vxldQeConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_vxldRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxldQeErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(activeMode === 'generateIdentityHva' ? t('vxl_dlg_qe_ok_hva') : t('vxl_dlg_qe_ok'))}</button>
        `
    });

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const tabBtns = Array.from(dialog.querySelectorAll('[data-vxld-qe-tab]'));
        const panels = Array.from(dialog.querySelectorAll('[data-vxld-qe-panel]'));
        const normTargetSel = dialog.querySelector('#vxldQeNormTarget');
        const normBakeChk = dialog.querySelector('#vxldQeNormBake');
        const useEmbSrcBtn = dialog.querySelector('#vxldQeUseEmbSrc');
        const applySel = dialog.querySelector('#vxldQeApply');
        const zeroChk = dialog.querySelector('#vxldQeZero');
        const remapChk = dialog.querySelector('#vxldQeRemap');
        const embRadios = Array.from(dialog.querySelectorAll('input[name="vxldQeEmbAction"]'));
        const embPickRow = dialog.querySelector('#vxldQeEmbPickRow');
        const secSel = dialog.querySelector('#vxldQeSecSel');
        const secNameInput = dialog.querySelector('#vxldQeSecName');
        const secBytesEl = dialog.querySelector('#vxldQeSecBytes');
        const secScaleInput = dialog.querySelector('#vxldQeSecScale');
        const minInputs = ['#vxldQeMinX', '#vxldQeMinY', '#vxldQeMinZ'].map((s) => dialog.querySelector(s));
        const maxInputs = ['#vxldQeMaxX', '#vxldQeMaxY', '#vxldQeMaxZ'].map((s) => dialog.querySelector(s));
        const secDimsEl = dialog.querySelector('#vxldQeSecDims');
        const resetIdBtn = dialog.querySelector('#vxldQeResetId');
        const matInputs = Array.from(dialog.querySelectorAll('[data-vxld-qe-m]'));
        const nameInput = dialog.querySelector('#vxldQeName');
        const conflictSel = dialog.querySelector('#vxldQeConflict');
        const errEl = dialog.querySelector('#vxldQeErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const savedQe = getDialogPref('vxlQuickEdit', {
            bakeFromGeometry: !!normBakeChk.checked,
            applyMode: applySel.value,
            preserveZero: !!zeroChk.checked,
            protectRemapBand: !!remapChk.checked,
            conflictPolicy: conflictSel.value
        });
        normBakeChk.checked = _vxldReadBoolPref(savedQe.bakeFromGeometry, normBakeChk.checked);
        _vxldApplySelectPref(applySel, savedQe.applyMode);
        zeroChk.checked = _vxldReadBoolPref(savedQe.preserveZero, zeroChk.checked);
        remapChk.checked = _vxldReadBoolPref(savedQe.protectRemapBand, remapChk.checked);
        _vxldApplySelectPref(conflictSel, savedQe.conflictPolicy);

        let palList = Array.isArray(palettes) ? palettes.slice() : [];
        const initPal = _vxldFindInitialPalette(palList, activePalette);
        if (initPal && !palList.some((p) => p && _dlgPaletteEntryKey(p) === _dlgPaletteEntryKey(initPal))) {
            palList.unshift(initPal);
        }
        let srcPalList = embeddedEntry
            ? [embeddedEntry, ...palList.filter((p) => p && p.id !== '__vxl_embedded__')]
            : palList.slice();

        let srcPicker = null;
        let dstPicker = null;
        let embPicker = null;
        const syncLists = (updated) => {
            palList = updated.filter((p) => p && p.id !== '__vxl_embedded__');
            srcPalList = embeddedEntry ? [embeddedEntry, ...palList] : palList.slice();
            if (srcPicker) srcPicker.sync();
            if (dstPicker) dstPicker.sync();
            if (embPicker) embPicker.sync();
        };

        srcPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-vxld-qe-src-bar]'),
            getPalettes: () => srcPalList,
            setPalettes: syncLists,
            initialPalette: initPal || embeddedEntry,
            emptyLabel: t('dlg_conv_img_pal_active'),
            defaultTooltip: t('shp_dlg_src_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null,
            onChange: () => validate()
        });
        dstPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-vxld-qe-dst-bar]'),
            getPalettes: () => palList,
            setPalettes: syncLists,
            initialPalette: initPal,
            emptyLabel: t('dlg_conv_img_pal_active'),
            defaultTooltip: t('shp_dlg_dst_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null,
            onChange: () => validate()
        });
        embPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-vxld-qe-emb-bar]'),
            getPalettes: () => palList,
            setPalettes: syncLists,
            initialPalette: initPal,
            emptyLabel: t('dlg_conv_img_pal_active'),
            defaultTooltip: t('tt_shp_dlg_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null,
            onChange: () => validate()
        });

        let userEditedName = false;
        let isBusy = false;
        let getDest = () => safeDest;

        const getEmbAction = () => {
            const c = embRadios.find((r) => r.checked);
            return c ? c.value : 'set';
        };

        const findSelectedSection = () => {
            if (!secSel || sections.length === 0) return null;
            const want = Number(secSel.value);
            return sections.find((s, i) => (Number.isInteger(s.index) ? s.index : i) === want) || sections[0];
        };

        const updateSectionDimsPreview = () => {
            if (!secDimsEl) return;
            const sec = findSelectedSection();
            if (!sec || !Array.isArray(sec.size) || sec.size.length < 3) {
                secDimsEl.textContent = '';
                return;
            }
            const sx = Math.max(1, Number(sec.size[0]) || 1);
            const sy = Math.max(1, Number(sec.size[1]) || 1);
            const sz = Math.max(1, Number(sec.size[2]) || 1);
            const bx = (Number(maxInputs[0].value) - Number(minInputs[0].value)) / sx;
            const by = (Number(maxInputs[1].value) - Number(minInputs[1].value)) / sy;
            const bz = (Number(maxInputs[2].value) - Number(minInputs[2].value)) / sz;
            secDimsEl.textContent = t('vxl_dlg_qe_sec_dims', {
                x: sec.size[0],
                y: sec.size[1],
                z: sec.size[2],
                bx: _vxldFormatFloat(bx),
                by: _vxldFormatFloat(by),
                bz: _vxldFormatFloat(bz)
            });
        };

        const loadSectionFields = () => {
            const sec = findSelectedSection();
            if (!sec || !secNameInput) return;
            secNameInput.value = String(sec.name || '').slice(0, _VXLD_MAX_SECTION_NAME_BYTES);
            secScaleInput.value = _vxldFormatFloat(Number.isFinite(Number(sec.scale)) ? sec.scale : (1 / 12));
            const mn = Array.isArray(sec.minBounds) && sec.minBounds.length >= 3 ? sec.minBounds : [0, 0, 0];
            const mx = Array.isArray(sec.maxBounds) && sec.maxBounds.length >= 3 ? sec.maxBounds : [1, 1, 1];
            for (let i = 0; i < 3; i++) {
                minInputs[i].value = _vxldFormatFloat(mn[i]);
                maxInputs[i].value = _vxldFormatFloat(mx[i]);
            }
            const mat = _vxldSanitizeMatrix12(sec.transform);
            matInputs.forEach((inp, idx) => { inp.value = _vxldFormatFloat(mat[idx]); });
            updateSectionDimsPreview();
        };

        const syncModeUi = () => {
            tabBtns.forEach((b) => {
                const isAct = b.getAttribute('data-vxld-qe-tab') === activeMode;
                b.classList.toggle('active', isAct);
                b.setAttribute('aria-selected', isAct ? 'true' : 'false');
            });
            panels.forEach((p) => {
                p.style.display = p.getAttribute('data-vxld-qe-panel') === activeMode ? 'flex' : 'none';
            });
            if (embPickRow) {
                embPickRow.style.display = getEmbAction() === 'clear' ? 'none' : 'flex';
            }
            if (!isBusy) {
                btnOk.textContent = activeMode === 'generateIdentityHva' ? t('vxl_dlg_qe_ok_hva') : t('vxl_dlg_qe_ok');
            }
            if (secNameInput && secBytesEl) {
                const rawName = String(secNameInput.value || '');
                const byteLen = typeof TextEncoder === 'function'
                    ? new TextEncoder().encode(rawName).length
                    : rawName.length;
                const bad = !!_vxldValidateSectionNameAscii(rawName);
                secBytesEl.textContent = `${byteLen} / ${_VXLD_MAX_SECTION_NAME_BYTES} Bytes`;
                secBytesEl.style.color = bad ? '#feb2b2' : 'var(--text-muted)';
            }
            updateSectionDimsPreview();
        };

        const validate = () => {
            syncModeUi();
            if (isBusy) {
                btnOk.disabled = true;
                return false;
            }
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            saveDialogPref('vxlQuickEdit', {
                applyMode: applySel.value,
                preserveZero: !!zeroChk.checked,
                protectRemapBand: !!remapChk.checked,
                conflictPolicy
            });
            if (activeMode === 'repalette') {
                if (!srcPicker.getPalette() || !dstPicker.getPalette()) {
                    errEl.textContent = t('vxl_dlg_qe_err_no_pal');
                    btnOk.disabled = true;
                    return false;
                }
            } else if (activeMode === 'setEmbeddedPalette') {
                if (getEmbAction() === 'set' && !embPicker.getPalette()) {
                    errEl.textContent = t('vxl_dlg_qe_err_no_emb_pal');
                    btnOk.disabled = true;
                    return false;
                }
            } else if (activeMode === 'updateSectionMeta') {
                if (sections.length === 0) {
                    errEl.textContent = t('vxl_dlg_qe_no_sections');
                    btnOk.disabled = true;
                    return false;
                }
                const secNameErr = _vxldValidateSectionNameAscii(secNameInput.value);
                if (secNameErr) {
                    errEl.textContent = secNameErr;
                    btnOk.disabled = true;
                    return false;
                }
                const scale = Number(secScaleInput.value);
                if (String(secScaleInput.value).trim() === '' || !Number.isFinite(scale) || scale <= 0) {
                    errEl.textContent = t('vxl_dlg_qe_err_sec_scale');
                    btnOk.disabled = true;
                    return false;
                }
                for (let i = 0; i < 3; i++) {
                    const aRaw = String(minInputs[i].value).trim();
                    const bRaw = String(maxInputs[i].value).trim();
                    const a = Number(aRaw);
                    const b = Number(bRaw);
                    if (!aRaw || !bRaw || !Number.isFinite(a) || !Number.isFinite(b) || a > b) {
                        errEl.textContent = t('vxl_dlg_qe_err_bounds');
                        btnOk.disabled = true;
                        return false;
                    }
                }
                for (let i = 0; i < 12; i++) {
                    const raw = String(matInputs[i].value).trim();
                    if (!raw || !Number.isFinite(Number(raw))) {
                        errEl.textContent = t('vxl_dlg_qe_err_matrix');
                        btnOk.disabled = true;
                        return false;
                    }
                }
            } else if (activeMode === 'generateIdentityHva' && sections.length === 0) {
                errEl.textContent = t('vxl_dlg_qe_no_sections');
                btnOk.disabled = true;
                return false;
            }

            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(getDest()) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'vxldQe', safeDest, safePartner, validate);
        }

        tabBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                const nextMode = btn.getAttribute('data-vxld-qe-tab');
                if (!nextMode || nextMode === activeMode) return;
                const wasHva = activeMode === 'generateIdentityHva';
                const nowHva = nextMode === 'generateIdentityHva';
                activeMode = nextMode;
                if (wasHva !== nowHva) {
                    const ext = nowHva ? '.hva' : '.vxl';
                    if (!userEditedName) {
                        nameInput.value = `${safeStem}${ext}`;
                    } else {
                        nameInput.value = _vxldSwapExt(nameInput.value, ext, safeStem);
                    }
                }
                validate();
            });
        });

        if (useEmbSrcBtn && embeddedEntry) {
            useEmbSrcBtn.addEventListener('click', () => {
                srcPicker.setPalette(embeddedEntry, true);
                validate();
            });
        }
        embRadios.forEach((r) => r.addEventListener('change', validate));
        if (secSel) {
            secSel.addEventListener('change', () => {
                loadSectionFields();
                validate();
            });
        }
        if (resetIdBtn) {
            resetIdBtn.addEventListener('click', () => {
                matInputs.forEach((inp, i) => { inp.value = String(_VXLD_IDENTITY_3X4[i]); });
                validate();
            });
        }
        [secNameInput, secScaleInput, ...minInputs, ...maxInputs, ...matInputs]
            .filter(Boolean)
            .forEach((el) => {
                el.addEventListener('input', validate);
                el.addEventListener('change', validate);
            });
        nameInput.addEventListener('input', () => {
            userEditedName = true;
            validate();
        });

        const submit = async () => {
            if (!validate()) return;
            const ext = activeMode === 'generateIdentityHva' ? '.hva' : '.vxl';
            const outFileName = _vxldEnsureExt(nameInput.value, ext);
            const destLocation = getDest();
            const conflictPolicy = conflictSel.value;

            saveDialogPref('vxlQuickEdit', {
                bakeFromGeometry: !!normBakeChk.checked,
                applyMode: applySel.value,
                preserveZero: !!zeroChk.checked,
                protectRemapBand: !!remapChk.checked,
                conflictPolicy
            });

            if (activeMode === 'convertNormals') {
                finish({
                    op: {
                        kind: 'convertNormals',
                        targetType: Number(normTargetSel.value) === 2 ? 2 : 4,
                        bakeFromGeometry: !!normBakeChk.checked
                    },
                    fileName: outFileName,
                    destLocation,
                    conflictPolicy
                });
                return;
            }

            if (activeMode === 'repalette') {
                isBusy = true;
                btnOk.disabled = true;
                btnOk.textContent = t('vxl_dlg_qe_loading_pal');
                errEl.textContent = '';
                try {
                    const [srcRgb8, dstRgb8] = await Promise.all([
                        _vxldResolvePaletteRgb8(srcPicker.getPalette()),
                        _vxldResolvePaletteRgb8(dstPicker.getPalette())
                    ]);
                    if (!srcRgb8 || !dstRgb8) {
                        isBusy = false;
                        syncModeUi();
                        errEl.textContent = t('mv_palette_read_error');
                        btnOk.disabled = false;
                        return;
                    }
                    finish({
                        op: {
                            kind: 'repalette',
                            sourcePaletteRgb8: srcRgb8,
                            targetPaletteRgb8: dstRgb8,
                            applyMode: applySel.value,
                            preserveZero: !!zeroChk.checked,
                            protectRemapBand: !!remapChk.checked
                        },
                        fileName: outFileName,
                        destLocation,
                        conflictPolicy
                    });
                } catch (err) {
                    isBusy = false;
                    syncModeUi();
                    errEl.textContent = (err && err.message) ? err.message : t('mv_palette_read_error');
                    btnOk.disabled = false;
                }
                return;
            }

            if (activeMode === 'setEmbeddedPalette') {
                if (getEmbAction() === 'clear') {
                    finish({
                        op: { kind: 'setEmbeddedPalette', paletteRgb8: null },
                        fileName: outFileName,
                        destLocation,
                        conflictPolicy
                    });
                    return;
                }
                isBusy = true;
                btnOk.disabled = true;
                btnOk.textContent = t('vxl_dlg_qe_loading_pal');
                errEl.textContent = '';
                try {
                    const rgb8 = await _vxldResolvePaletteRgb8(embPicker.getPalette());
                    if (!rgb8) {
                        isBusy = false;
                        syncModeUi();
                        errEl.textContent = t('mv_palette_read_error');
                        btnOk.disabled = false;
                        return;
                    }
                    finish({
                        op: { kind: 'setEmbeddedPalette', paletteRgb8: rgb8 },
                        fileName: outFileName,
                        destLocation,
                        conflictPolicy
                    });
                } catch (err) {
                    isBusy = false;
                    syncModeUi();
                    errEl.textContent = (err && err.message) ? err.message : t('mv_palette_read_error');
                    btnOk.disabled = false;
                }
                return;
            }

            if (activeMode === 'updateSectionMeta') {
                finish({
                    op: {
                        kind: 'updateSectionMeta',
                        sectionIndex: Math.max(0, Math.floor(Number(secSel.value) || 0)),
                        name: String(secNameInput.value),
                        scale: Number(secScaleInput.value),
                        minBounds: [Number(minInputs[0].value), Number(minInputs[1].value), Number(minInputs[2].value)],
                        maxBounds: [Number(maxInputs[0].value), Number(maxInputs[1].value), Number(maxInputs[2].value)],
                        transform: matInputs.map((inp) => Number(inp.value))
                    },
                    fileName: outFileName,
                    destLocation,
                    conflictPolicy
                });
                return;
            }

            finish({
                op: { kind: 'generateIdentityHva' },
                fileName: outFileName,
                destLocation,
                conflictPolicy
            });
        };

        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        loadSectionFields();
        requestAnimationFrame(() => validate());
    });
}

/* ==========================================================================
   HVA QUICK EDIT DIALOG (7 TABS: SYNC, TRANSLATE, TRIM, REVERSE, DUP/DEL, SLERP, CSV)
   ========================================================================== */

export function showHvaEditDialog({
    fileName = 'model.hva',
    hvaInfo = null,
    hasPairedVxl = false,
    pairedVxlTarget = null,
    defaultDestLocation = null,
    partnerLocation = null,
    initialMode = null
} = {}) {
    const numFrames = Math.max(1, Math.floor(Number(hvaInfo && hvaInfo.numFrames) || 1));
    const rawSections = Array.isArray(hvaInfo && hvaInfo.sections)
        ? hvaInfo.sections
        : (Array.isArray(hvaInfo && hvaInfo.sectionNames)
            ? hvaInfo.sectionNames.map((n, i) => ({ index: i, name: n }))
            : []);
    const numSections = Math.max(rawSections.length, Math.floor(Number(hvaInfo && hvaInfo.numSections) || 0));

    let initFrameOp = 'duplicateFrame';
    let activeMode = (hasPairedVxl && pairedVxlTarget) ? 'syncSectionsFromVxl' : 'transformTranslations';
    if (initialMode === 'duplicateFrame' || initialMode === 'deleteFrame') {
        activeMode = 'frameOp';
        initFrameOp = initialMode;
    } else if (['syncSectionsFromVxl', 'transformTranslations', 'trimFrames', 'reverseFrames', 'frameOp', 'resampleSlerp', 'importCsv'].includes(initialMode)) {
        activeMode = initialMode;
    }

    const { stem } = _dlgSplitStemExt(fileName || 'model.hva');
    const safeStem = stem || 'model';
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _vxldSafeDest(defaultDestLocation);
    const safePartner = _vxldSafeDest(partnerLocation);

    const tabsSpec = [
        { id: 'syncSectionsFromVxl', key: 'vxl_dlg_hva_tab_sync' },
        { id: 'transformTranslations', key: 'vxl_dlg_hva_tab_xform' },
        { id: 'trimFrames', key: 'vxl_dlg_hva_tab_trim' },
        { id: 'reverseFrames', key: 'vxl_dlg_hva_tab_reverse' },
        { id: 'frameOp', key: 'vxl_dlg_hva_tab_frame' },
        { id: 'resampleSlerp', key: 'vxl_dlg_hva_tab_resample' },
        { id: 'importCsv', key: 'vxl_dlg_hva_tab_csv' }
    ];
    const tabsHtml = tabsSpec.map(
        (tb) => `<button type="button" class="vxl-dlg-tab${tb.id === activeMode ? ' active' : ''}" data-vxld-hva-tab="${tb.id}" role="tab" aria-selected="${tb.id === activeMode ? 'true' : 'false'}">${escapeHtml(t(tb.key))}</button>`
    ).join('');

    const sectionOptsHtml = [
        `<option value="all" selected>${escapeHtml(t('vxl_dlg_hva_all_sections', { count: numSections }))}</option>`,
        ...rawSections.map((s, i) => {
            const idx = Number.isInteger(s.index) ? s.index : i;
            return `<option value="${idx}">#${idx}: ${escapeHtml(s.name || `SEC_${idx}`)}</option>`;
        })
    ].join('');

    const defaultResample = Math.max(2, Math.min(1024, numFrames * 2));

    const dialog = _dlgMountDialog({
        title: t('vxl_dlg_hva_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">
                ${t('dlg_conv_pal_source_html', { name: escapeHtml(fileName) })}
                <span class="shp-viewer-badge" style="margin-left:6px;">${escapeHtml(t('vxl_dlg_hva_summary', { frames: numFrames, sections: numSections }))}</span>
            </div>
            <div class="vxl-dlg-tabs" role="tablist">${tabsHtml}</div>

            <div class="vxl-dlg-card" data-vxld-hva-panel="syncSectionsFromVxl">
                <div class="form-field-stack">
                    <div class="shp-dlg-inline" style="justify-content:space-between;">
                        <label>${escapeHtml(t('vxl_dlg_hva_sync_label'))}</label>
                        <button type="button" class="btn btn-sm" id="vxldHvaPickVxl">${_vxldIcon('folder')}<span>${escapeHtml(t('dlg_prof_browse'))}</span></button>
                    </div>
                    <div class="dialog-path-pill" id="vxldHvaVxlPreview"></div>
                </div>
                <div class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_hva_sync_hint'))}</div>
            </div>

            <div class="vxl-dlg-card" data-vxld-hva-panel="transformTranslations" style="display:none;">
                <div class="form-row">
                    <label class="form-label" for="vxldHvaSecSel">${escapeHtml(t('vxl_dlg_qe_section_label'))}</label>
                    <div class="form-control">
                        <select id="vxldHvaSecSel" class="select-dark mono">${sectionOptsHtml}</select>
                    </div>
                </div>
                <div class="form-field-stack">
                    <div class="shp-dlg-inline" style="justify-content:space-between;">
                        <label>${escapeHtml(t('vxl_dlg_hva_scale_xyz'))}</label>
                        <button type="button" class="suffix-chip-btn" id="vxldHvaResetXform">${escapeHtml(t('vxl_dlg_cam_reset'))}</button>
                    </div>
                    <div class="vxl-dlg-vec3">
                        <input type="number" step="any" id="vxldHvaSx" class="input-dark mono" value="1" aria-label="Scale X">
                        <input type="number" step="any" id="vxldHvaSy" class="input-dark mono" value="1" aria-label="Scale Y">
                        <input type="number" step="any" id="vxldHvaSz" class="input-dark mono" value="1" aria-label="Scale Z">
                    </div>
                </div>
                <div class="form-field-stack">
                    <label>${escapeHtml(t('vxl_dlg_hva_offset_xyz'))}</label>
                    <div class="vxl-dlg-vec3">
                        <input type="number" step="any" id="vxldHvaOx" class="input-dark mono" value="0" aria-label="Offset X">
                        <input type="number" step="any" id="vxldHvaOy" class="input-dark mono" value="0" aria-label="Offset Y">
                        <input type="number" step="any" id="vxldHvaOz" class="input-dark mono" value="0" aria-label="Offset Z">
                    </div>
                </div>
                <div class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_hva_xform_hint'))}</div>
            </div>

            <div class="vxl-dlg-card" data-vxld-hva-panel="trimFrames" style="display:none;">
                <div class="vxl-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="vxldHvaTrimStart">${escapeHtml(t('shp_scope_from'))}</label>
                        <input type="number" id="vxldHvaTrimStart" class="input-dark mono" min="1" max="${numFrames}" value="1">
                    </div>
                    <div class="form-field-stack">
                        <label for="vxldHvaTrimEnd">${escapeHtml(t('shp_scope_to'))}</label>
                        <input type="number" id="vxldHvaTrimEnd" class="input-dark mono" min="1" max="${numFrames}" value="${numFrames}">
                    </div>
                </div>
                <div class="vxl-dlg-note" id="vxldHvaTrimNote"></div>
            </div>

            <div class="vxl-dlg-card" data-vxld-hva-panel="reverseFrames" style="display:none;">
                ${numFrames > 1
                    ? `<div class="vxl-dlg-note">${escapeHtml(t('vxl_dlg_hva_reverse_info', { count: numFrames }))}</div>`
                    : `<div class="dialog-warning-box">${escapeHtml(t('vxl_dlg_hva_reverse_single'))}</div>`}
            </div>

            <div class="vxl-dlg-card" data-vxld-hva-panel="frameOp" style="display:none;">
                <div class="vid-rate-radios">
                    <label class="vid-radio-pill">
                        <input type="radio" name="vxldHvaFrameAct" value="duplicateFrame" ${initFrameOp === 'duplicateFrame' ? 'checked' : ''}>
                        <span>${escapeHtml(t('vxl_dlg_hva_dup_frame'))}</span>
                    </label>
                    <label class="vid-radio-pill${numFrames <= 1 ? ' disabled' : ''}">
                        <input type="radio" name="vxldHvaFrameAct" value="deleteFrame" ${initFrameOp === 'deleteFrame' && numFrames > 1 ? 'checked' : ''} ${numFrames <= 1 ? 'disabled' : ''}>
                        <span>${escapeHtml(t('vxl_dlg_hva_del_frame'))}</span>
                    </label>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldHvaFrameIdx">${escapeHtml(t('vxl_dlg_hva_frame_index', { max: numFrames }))}</label>
                    <div class="form-control">
                        <input type="number" id="vxldHvaFrameIdx" class="input-dark mono" style="width:110px;" min="1" max="${numFrames}" value="1">
                    </div>
                </div>
                ${numFrames <= 1 ? `<div class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_hva_del_disabled'))}</div>` : ''}
            </div>

            <div class="vxl-dlg-card" data-vxld-hva-panel="resampleSlerp" style="display:none;">
                <div class="form-row">
                    <label class="form-label" for="vxldHvaTargetFrames">${escapeHtml(t('vxl_dlg_hva_target_frames'))}</label>
                    <div class="form-control shp-dlg-inline">
                        <input type="number" id="vxldHvaTargetFrames" class="input-dark mono" style="width:110px;" min="1" max="1024" value="${defaultResample}">
                        <div class="suffix-chips">
                            <button type="button" class="suffix-chip-btn" data-vxld-hva-res="${Math.max(1, Math.min(1024, Math.round(numFrames / 2)))}">÷2</button>
                            <button type="button" class="suffix-chip-btn" data-vxld-hva-res="${Math.max(1, Math.min(1024, numFrames * 2))}">×2</button>
                            <button type="button" class="suffix-chip-btn" data-vxld-hva-res="16">16</button>
                            <button type="button" class="suffix-chip-btn" data-vxld-hva-res="32">32</button>
                            <button type="button" class="suffix-chip-btn" data-vxld-hva-res="64">64</button>
                        </div>
                    </div>
                </div>
                <div class="vxl-dlg-note" id="vxldHvaResNote"></div>
            </div>

            <div class="vxl-dlg-card" data-vxld-hva-panel="importCsv" style="display:none;">
                <div class="form-field-stack">
                    <div class="shp-dlg-inline" style="justify-content:space-between;">
                        <label>${escapeHtml(t('vxl_dlg_hva_csv_label'))}</label>
                        <button type="button" class="btn btn-sm" id="vxldHvaPickCsv">${_vxldIcon('folder')}<span>${escapeHtml(t('dlg_prof_browse'))}</span></button>
                    </div>
                    <div class="dialog-path-pill" id="vxldHvaCsvPreview">${escapeHtml(t('vxl_dlg_hva_csv_none'))}</div>
                </div>
                <div class="dlg-checkbox-hint">${escapeHtml(t('vxl_dlg_hva_csv_hint'))}</div>
            </div>

            <div class="form-row">
                <label class="form-label" for="vxldHvaName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="vxldHvaName" class="input-dark mono" value="${escapeHtml(_vxldEnsureExt(fileName || `${safeStem}.hva`, '.hva'))}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('vxldHva', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="vxldHvaConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="vxldHvaConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_vxldRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxldHvaErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('vxl_dlg_qe_ok'))}</button>
        `
    });

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const tabBtns = Array.from(dialog.querySelectorAll('[data-vxld-hva-tab]'));
        const panels = Array.from(dialog.querySelectorAll('[data-vxld-hva-panel]'));
        const pickVxlBtn = dialog.querySelector('#vxldHvaPickVxl');
        const vxlPreviewEl = dialog.querySelector('#vxldHvaVxlPreview');
        const secSel = dialog.querySelector('#vxldHvaSecSel');
        const resetXformBtn = dialog.querySelector('#vxldHvaResetXform');
        const sInputs = ['#vxldHvaSx', '#vxldHvaSy', '#vxldHvaSz'].map((s) => dialog.querySelector(s));
        const oInputs = ['#vxldHvaOx', '#vxldHvaOy', '#vxldHvaOz'].map((s) => dialog.querySelector(s));
        const trimStart = dialog.querySelector('#vxldHvaTrimStart');
        const trimEnd = dialog.querySelector('#vxldHvaTrimEnd');
        const trimNote = dialog.querySelector('#vxldHvaTrimNote');
        const frameActRadios = Array.from(dialog.querySelectorAll('input[name="vxldHvaFrameAct"]'));
        const frameIdxInput = dialog.querySelector('#vxldHvaFrameIdx');
        const targetFramesInput = dialog.querySelector('#vxldHvaTargetFrames');
        const resChips = Array.from(dialog.querySelectorAll('[data-vxld-hva-res]'));
        const resNote = dialog.querySelector('#vxldHvaResNote');
        const pickCsvBtn = dialog.querySelector('#vxldHvaPickCsv');
        const csvPreviewEl = dialog.querySelector('#vxldHvaCsvPreview');
        const nameInput = dialog.querySelector('#vxldHvaName');
        const conflictSel = dialog.querySelector('#vxldHvaConflict');
        const errEl = dialog.querySelector('#vxldHvaErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const savedHva = getDialogPref('hvaEdit', {
            conflictPolicy: conflictSel.value
        });
        _vxldApplySelectPref(conflictSel, savedHva.conflictPolicy);

        let chosenVxlTarget = (hasPairedVxl && pairedVxlTarget) ? pairedVxlTarget : null;
        let chosenCsvPath = '';
        let getDest = () => safeDest;

        const getFrameAct = () => {
            const c = frameActRadios.find((r) => r.checked && !r.disabled);
            return c ? c.value : 'duplicateFrame';
        };

        const syncUi = () => {
            tabBtns.forEach((b) => {
                const isAct = b.getAttribute('data-vxld-hva-tab') === activeMode;
                b.classList.toggle('active', isAct);
                b.setAttribute('aria-selected', isAct ? 'true' : 'false');
            });
            panels.forEach((p) => {
                p.style.display = p.getAttribute('data-vxld-hva-panel') === activeMode ? 'flex' : 'none';
            });
            const vxlDesc = chosenVxlTarget ? _vxldDescribeTarget(chosenVxlTarget) : '';
            vxlPreviewEl.textContent = vxlDesc || t('vxl_dlg_hva_sync_none');
            vxlPreviewEl.setAttribute('data-tooltip', vxlDesc);

            csvPreviewEl.textContent = chosenCsvPath || t('vxl_dlg_hva_csv_none');
            csvPreviewEl.setAttribute('data-tooltip', chosenCsvPath);

            const ts1 = Math.max(1, Math.min(numFrames, Math.floor(Number(trimStart.value) || 1)));
            const te1 = Math.max(ts1, Math.min(numFrames, Math.floor(Number(trimEnd.value) || numFrames)));
            trimNote.textContent = t('vxl_dlg_hva_trim_summary', {
                count: te1 - ts1 + 1,
                total: numFrames,
                start: ts1,
                end: te1
            });

            const tf = Math.max(1, Math.min(1024, Math.floor(Number(targetFramesInput.value) || 1)));
            resNote.textContent = t('vxl_dlg_hva_resample_hint', { from: numFrames, to: tf });
        };

        const validate = () => {
            syncUi();
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (activeMode === 'syncSectionsFromVxl' && !chosenVxlTarget) {
                errEl.textContent = t('vxl_dlg_hva_err_no_vxl');
                btnOk.disabled = true;
                return false;
            }
            if (activeMode === 'transformTranslations') {
                const allInputs = [...sInputs, ...oInputs];
                for (let i = 0; i < allInputs.length; i++) {
                    const raw = String(allInputs[i].value).trim();
                    if (!raw || !Number.isFinite(Number(raw))) {
                        errEl.textContent = t('vxl_dlg_hva_err_xform');
                        btnOk.disabled = true;
                        return false;
                    }
                }
            }
            if (activeMode === 'trimFrames') {
                const a = Number(trimStart.value);
                const b = Number(trimEnd.value);
                if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > numFrames || a > b) {
                    errEl.textContent = t('shp_dlg_err_range', { max: numFrames });
                    btnOk.disabled = true;
                    return false;
                }
            }
            if (activeMode === 'reverseFrames' && numFrames <= 1) {
                errEl.textContent = t('vxl_dlg_hva_reverse_single');
                btnOk.disabled = true;
                return false;
            }
            if (activeMode === 'frameOp') {
                const idx1 = Number(frameIdxInput.value);
                if (!Number.isInteger(idx1) || idx1 < 1 || idx1 > numFrames) {
                    errEl.textContent = t('vxl_dlg_hva_err_frame', { max: numFrames });
                    btnOk.disabled = true;
                    return false;
                }
                if (getFrameAct() === 'deleteFrame' && numFrames <= 1) {
                    errEl.textContent = t('vxl_dlg_hva_del_disabled');
                    btnOk.disabled = true;
                    return false;
                }
            }
            if (activeMode === 'resampleSlerp') {
                const tf = Number(targetFramesInput.value);
                if (!Number.isInteger(tf) || tf < 1 || tf > 1024) {
                    errEl.textContent = t('vxl_dlg_hva_err_resample');
                    btnOk.disabled = true;
                    return false;
                }
            }
            if (activeMode === 'importCsv' && !chosenCsvPath) {
                errEl.textContent = t('vxl_dlg_hva_err_no_csv');
                btnOk.disabled = true;
                return false;
            }
            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(getDest()) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'vxldHva', safeDest, safePartner, validate);
        }

        tabBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.getAttribute('data-vxld-hva-tab');
                if (next && next !== activeMode) {
                    activeMode = next;
                    validate();
                }
            });
        });

        pickVxlBtn.addEventListener('click', async () => {
            try {
                const picked = await api.pickVxlCompanionFile({ kind: 'vxl' });
                if (picked) {
                    chosenVxlTarget = typeof picked === 'string' ? { kind: 'disk', path: picked } : picked;
                    validate();
                }
            } catch (err) {
                errEl.textContent = (err && err.message) ? err.message : t('vxl_dlg_hva_err_picker');
            }
        });

        pickCsvBtn.addEventListener('click', async () => {
            try {
                const picked = await api.pickVxlCompanionFile({ kind: 'csv' });
                if (picked) {
                    const p = typeof picked === 'string' ? picked : String(picked.path || '');
                    if (p) {
                        chosenCsvPath = p;
                        validate();
                    }
                }
            } catch (err) {
                errEl.textContent = (err && err.message) ? err.message : t('vxl_dlg_hva_err_picker');
            }
        });

        resetXformBtn.addEventListener('click', () => {
            sInputs.forEach((inp) => { inp.value = '1'; });
            oInputs.forEach((inp) => { inp.value = '0'; });
            validate();
        });

        resChips.forEach((chip) => {
            chip.addEventListener('click', () => {
                targetFramesInput.value = chip.getAttribute('data-vxld-hva-res') || String(defaultResample);
                validate();
            });
        });

        [secSel, ...sInputs, ...oInputs, trimStart, trimEnd, ...frameActRadios, frameIdxInput, targetFramesInput, nameInput]
            .forEach((el) => {
                el.addEventListener('input', validate);
                el.addEventListener('change', validate);
            });

        const submit = () => {
            if (!validate()) return;
            let op = null;
            if (activeMode === 'syncSectionsFromVxl') {
                op = { kind: 'syncSectionsFromVxl', vxlTarget: chosenVxlTarget };
            } else if (activeMode === 'transformTranslations') {
                const secVal = secSel.value;
                op = {
                    kind: 'transformTranslations',
                    scale: [Number(sInputs[0].value), Number(sInputs[1].value), Number(sInputs[2].value)],
                    offset: [Number(oInputs[0].value), Number(oInputs[1].value), Number(oInputs[2].value)],
                    sectionIndex: secVal === 'all' ? null : Math.max(0, Math.floor(Number(secVal) || 0))
                };
            } else if (activeMode === 'trimFrames') {
                op = {
                    kind: 'trimFrames',
                    start: Math.floor(Number(trimStart.value)) - 1,
                    end: Math.floor(Number(trimEnd.value)) - 1
                };
            } else if (activeMode === 'reverseFrames') {
                op = { kind: 'reverseFrames' };
            } else if (activeMode === 'frameOp') {
                op = {
                    kind: getFrameAct(),
                    index: Math.floor(Number(frameIdxInput.value)) - 1
                };
            } else if (activeMode === 'resampleSlerp') {
                op = {
                    kind: 'resampleSlerp',
                    targetFrames: Math.floor(Number(targetFramesInput.value))
                };
            } else {
                op = {
                    kind: 'importCsv',
                    csvPath: chosenCsvPath
                };
            }

            saveDialogPref('hvaEdit', {
                conflictPolicy: conflictSel.value
            });
            finish({
                op,
                fileName: _vxldEnsureExt(nameInput.value, '.hva'),
                destLocation: getDest(),
                conflictPolicy: conflictSel.value
            });
        };

        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => validate());
    });
}

/* ==========================================================================
   VXL / HVA BATCH AUDIT REPORT DIALOG (FILTERABLE + COPY TSV)
   ========================================================================== */

export function showVxlBatchAuditDialog({ result = null } = {}) {
    const items = Array.isArray(result && result.items) ? result.items : [];
    const checkedCount = Number.isFinite(Number(result && result.checkedCount))
        ? Number(result.checkedCount)
        : items.length;

    const flatRows = [];
    let itemWarnCount = 0;
    let itemErrCount = 0;
    let healthyCount = 0;
    let diagWarnTotal = 0;
    let diagErrTotal = 0;

    for (let i = 0; i < items.length; i++) {
        const it = items[i] || {};
        const name = String(it.name || `#${i + 1}`);
        const fileType = String(it.fileType || '').toUpperCase() || 'BIN';
        const diags = Array.isArray(it.diagnostics) ? it.diagnostics : [];
        let hasWarn = false;
        let hasErr = it.ok === false;

        for (let j = 0; j < diags.length; j++) {
            const sev = String(diags[j] && diags[j].severity || 'info').toLowerCase();
            if (sev === 'error') { hasErr = true; diagErrTotal++; }
            else if (sev === 'warn') { hasWarn = true; diagWarnTotal++; }
        }
        if (hasErr) itemErrCount++;
        else if (hasWarn) itemWarnCount++;
        else healthyCount++;

        if (diags.length === 0) {
            const status = hasErr ? 'error' : 'ok';
            flatRows.push({
                name,
                fileType,
                status,
                severity: status,
                code: hasErr ? 'ERROR' : 'OK',
                section: '',
                message: String(it.summary || t('vxl_dlg_audit_no_issues'))
            });
        } else {
            for (let j = 0; j < diags.length; j++) {
                const d = diags[j] || {};
                const sevRaw = String(d.severity || 'info').toLowerCase();
                const sev = (sevRaw === 'error' || sevRaw === 'warn') ? sevRaw : 'info';
                flatRows.push({
                    name,
                    fileType,
                    status: hasErr ? 'error' : (hasWarn ? 'warn' : 'ok'),
                    severity: sev,
                    code: String(d.code || ''),
                    section: String(d.sectionName || ''),
                    message: String(d.message || '')
                });
            }
        }
    }

    const totalWarnDisplay = Number.isFinite(Number(result && result.warnCount))
        ? Number(result.warnCount)
        : diagWarnTotal;
    const totalErrDisplay = Number.isFinite(Number(result && result.errorCount))
        ? Number(result.errorCount)
        : diagErrTotal;

    const allRowCount = flatRows.length;
    const warnRowCount = flatRows.filter((r) => r.severity === 'warn').length;
    const errRowCount = flatRows.filter((r) => r.severity === 'error').length;

    const dialog = _dlgMountDialog({
        title: t('vxl_dlg_audit_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-stats-grid" style="grid-template-columns:repeat(4, minmax(0, 1fr));">
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('vxl_dlg_audit_checked'))}</span>
                    <span class="dialog-stat-value">${checkedCount}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('vxl_dlg_audit_healthy'))}</span>
                    <span class="dialog-stat-value repair-badge-ok">${healthyCount}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('vxl_dlg_audit_warnings'))}</span>
                    <span class="dialog-stat-value ${totalWarnDisplay > 0 ? 'repair-badge-warn' : ''}">${totalWarnDisplay}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('vxl_dlg_audit_errors'))}</span>
                    <span class="dialog-stat-value ${totalErrDisplay > 0 ? 'repair-badge-err' : ''}">${totalErrDisplay}</span>
                </div>
            </div>
            <div class="vxl-audit-toolbar">
                <div class="vxl-audit-filters" role="group">
                    <button type="button" class="vxl-audit-filter-btn active" data-vxld-audit-flt="all">${escapeHtml(t('vxl_dlg_audit_filter_all', { count: allRowCount }))}</button>
                    <button type="button" class="vxl-audit-filter-btn" data-vxld-audit-flt="warn">${escapeHtml(t('vxl_dlg_audit_filter_warn', { count: warnRowCount }))}</button>
                    <button type="button" class="vxl-audit-filter-btn" data-vxld-audit-flt="error">${escapeHtml(t('vxl_dlg_audit_filter_err', { count: errRowCount }))}</button>
                </div>
                <input type="text" id="vxldAuditSearch" class="input-dark" style="flex:1; min-width:170px; height:26px; padding:2px 8px; font-size:11.5px;" placeholder="${escapeHtml(t('vxl_dlg_audit_search_ph'))}" autocomplete="off" spellcheck="false">
                <span class="vxl-audit-summary" id="vxldAuditCount"></span>
            </div>
            <div class="vxl-audit-table-wrap">
                <table class="vxl-audit-table">
                    <thead>
                        <tr>
                            <th>${escapeHtml(t('mxv_col_name'))}</th>
                            <th>${escapeHtml(t('mxv_col_type'))}</th>
                            <th>${escapeHtml(t('vxl_dlg_audit_col_status'))}</th>
                            <th>${escapeHtml(t('vxl_dlg_audit_col_code'))}</th>
                            <th>${escapeHtml(t('vxl_dlg_audit_col_section'))}</th>
                            <th>${escapeHtml(t('vxl_dlg_audit_col_msg'))}</th>
                        </tr>
                    </thead>
                    <tbody id="vxldAuditBody"></tbody>
                </table>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn dialog-footer-spacer" id="vxldAuditCopy" data-tooltip="${escapeHtml(t('tt_vxl_dlg_audit_copy'))}">${_vxldIcon('copy')}<span>${escapeHtml(t('vxl_dlg_audit_copy_tsv'))}</span></button>
            <button type="button" class="btn btn-accent" id="dlgBtnClose">${escapeHtml(t('dlg_btn_close'))}</button>
        `
    });

    return _dlgRunModal(dialog, undefined, (finish) => {
        const filterBtns = Array.from(dialog.querySelectorAll('[data-vxld-audit-flt]'));
        const searchInput = dialog.querySelector('#vxldAuditSearch');
        const countEl = dialog.querySelector('#vxldAuditCount');
        const bodyEl = dialog.querySelector('#vxldAuditBody');
        const copyBtn = dialog.querySelector('#vxldAuditCopy');
        const closeBtn = dialog.querySelector('#dlgBtnClose');

        let sevFilter = 'all';

        const getVisibleRows = () => {
            const q = String(searchInput.value || '').trim().toLowerCase();
            return flatRows.filter((r) => {
                if (sevFilter === 'warn' && r.severity !== 'warn') return false;
                if (sevFilter === 'error' && r.severity !== 'error') return false;
                if (!q) return true;
                return (
                    r.name.toLowerCase().includes(q)
                    || r.fileType.toLowerCase().includes(q)
                    || r.code.toLowerCase().includes(q)
                    || r.section.toLowerCase().includes(q)
                    || r.message.toLowerCase().includes(q)
                );
            });
        };

        const renderBadge = (sev) => {
            if (sev === 'error') {
                return `<span class="vxl-audit-badge is-error">${escapeHtml(t('vxl_dlg_audit_status_err'))}</span>`;
            }
            if (sev === 'warn') {
                return `<span class="vxl-audit-badge is-warn">${escapeHtml(t('vxl_dlg_audit_status_warn'))}</span>`;
            }
            if (sev === 'info') {
                return `<span class="vxl-audit-badge">INFO</span>`;
            }
            return `<span class="vxl-audit-badge is-ok">${escapeHtml(t('vxl_dlg_audit_status_ok'))}</span>`;
        };

        const renderTable = () => {
            const rows = getVisibleRows();
            countEl.textContent = `${rows.length} / ${flatRows.length}`;
            copyBtn.disabled = rows.length === 0;

            if (rows.length === 0) {
                bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="6">${escapeHtml(t('vxl_dlg_audit_empty'))}</td></tr>`;
                return;
            }
            bodyEl.innerHTML = rows.map((r) => `
                <tr>
                    <td style="font-weight:600; white-space:nowrap;">${escapeHtml(r.name)}</td>
                    <td style="white-space:nowrap; color:var(--text-muted);">${escapeHtml(r.fileType)}</td>
                    <td style="white-space:nowrap;">${renderBadge(r.severity)}</td>
                    <td style="white-space:nowrap; color:var(--text-muted);">${escapeHtml(r.code)}</td>
                    <td style="white-space:nowrap; color:var(--text-muted);">${escapeHtml(r.section || '—')}</td>
                    <td style="word-break:break-word;">${escapeHtml(r.message)}</td>
                </tr>
            `).join('');
        };

        filterBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                sevFilter = btn.getAttribute('data-vxld-audit-flt') || 'all';
                filterBtns.forEach((b) => b.classList.toggle('active', b === btn));
                renderTable();
            });
        });

        searchInput.addEventListener('input', renderTable);

        copyBtn.addEventListener('click', async () => {
            const rows = getVisibleRows();
            const header = ['File', 'Type', 'Status', 'Severity', 'Code', 'Section', 'Message'].join('\t');
            const lines = rows.map((r) => [
                _vxldSanitizeTsvCell(r.name),
                _vxldSanitizeTsvCell(r.fileType),
                _vxldSanitizeTsvCell(r.status.toUpperCase()),
                _vxldSanitizeTsvCell(r.severity.toUpperCase()),
                _vxldSanitizeTsvCell(r.code),
                _vxldSanitizeTsvCell(r.section),
                _vxldSanitizeTsvCell(r.message)
            ].join('\t'));
            const ok = await _vxldCopyToClipboard([header, ...lines].join('\n'), dialog);
            if (ok) {
                showNotification(t('vxl_dlg_audit_copied', { count: rows.length }), 'success', 2600);
            }
        });

        closeBtn.addEventListener('click', () => finish(undefined));

        // Keep counters visible; default to errors/warnings only when convenient? Stay on All per spec.
        void itemWarnCount;
        void itemErrCount;
        renderTable();
        requestAnimationFrame(() => closeBtn.focus());
    });
}

/* ==========================================================================
   NON-FREEZING LIVE CAPTURE PROGRESS MODAL
   ========================================================================== */

export function showVxlProgressModal({
    title = '',
    total = 100
} = {}) {
    const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
    const displayTitle = String(title || '').trim() || t('vxl_dlg_prog_title_default');

    const dialog = _dlgMountDialog({
        title: displayTitle,
        bodyHtml: `
            <div class="vxl-progress-box">
                <div class="vxl-progress-meta">
                    <span id="vxldProgText">${escapeHtml(t('vjob_phase_preparing'))}</span>
                    <span id="vxldProgCount">${escapeHtml(t('vxl_dlg_prog_count', { done: 0, total: safeTotal, percent: 0 }))}</span>
                </div>
                <div class="vxl-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${safeTotal}" aria-valuenow="0" id="vxldProgTrack">
                    <div class="vxl-progress-fill" id="vxldProgFill"></div>
                </div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-danger" id="vxldProgCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
        `
    });

    const textEl = dialog.querySelector('#vxldProgText');
    const countEl = dialog.querySelector('#vxldProgCount');
    const trackEl = dialog.querySelector('#vxldProgTrack');
    const fillEl = dialog.querySelector('#vxldProgFill');
    const cancelBtn = dialog.querySelector('#vxldProgCancel');
    const closeBtn = dialog.querySelector('[data-dlg-close]');

    let cancelled = false;
    let closed = false;

    const triggerCancel = () => {
        if (closed || cancelled) return;
        cancelled = true;
        if (cancelBtn) {
            cancelBtn.disabled = true;
            cancelBtn.textContent = t('vjob_cancelling');
        }
        if (textEl) {
            textEl.textContent = t('vjob_cancelling');
        }
    };

    if (cancelBtn) cancelBtn.addEventListener('click', triggerCancel);
    if (closeBtn) closeBtn.addEventListener('click', triggerCancel);
    dialog.addEventListener('cancel', (e) => {
        e.preventDefault();
        triggerCancel();
    });

    try {
        dialog.showModal();
    } catch (_) {}
    refreshTooltips(dialog);

    return {
        update(done, text) {
            if (closed) return;
            const d = Math.max(0, Math.floor(Number(done) || 0));
            const pct = safeTotal > 0
                ? Math.max(0, Math.min(100, Math.round((d / safeTotal) * 100)))
                : 0;
            if (fillEl) fillEl.style.width = `${pct}%`;
            if (trackEl) trackEl.setAttribute('aria-valuenow', String(Math.min(safeTotal, d)));
            if (countEl) {
                countEl.textContent = t('vxl_dlg_prog_count', {
                    done: safeTotal > 0 ? Math.min(safeTotal, d) : d,
                    total: safeTotal,
                    percent: pct
                });
            }
            if (!cancelled && textEl && text !== undefined && text !== null) {
                textEl.textContent = String(text);
            }
        },
        isCancelled() {
            return cancelled;
        },
        close() {
            if (closed) return;
            closed = true;
            try {
                if (dialog.open) dialog.close();
            } catch (_) {}
            if (dialog.parentNode) {
                dialog.parentNode.removeChild(dialog);
            }
        }
    };
}

/* ==========================================================================
   CREATE NEW VPL DIALOG
   ========================================================================== */

const _VXLD_VPL_PRESETS = [
    { id: 'vanilla_ra2', key: 'vple_preset_vanilla_ra2' },
    { id: 'high_contrast', key: 'vple_preset_high_contrast' },
    { id: 'bright_matte', key: 'vple_preset_bright_matte' },
    { id: 'metallic_gloss', key: 'vple_preset_metallic_gloss' },
    { id: 'unlit_glow', key: 'vple_preset_unlit_glow' },
    { id: 'identity', key: 'vple_preset_identity' }
];
const _VXLD_VPL_SECTION_CHIPS = [16, 32, 64];

export function showCreateVplDialog({
    defaultFileName = 'voxels.vpl',
    palettes = [],
    activePalette = null,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const safeDest = _vxldSafeDest(defaultDestLocation);
    const safePartner = _vxldSafeDest(partnerLocation);
    const hasDestPicker = !!(safeDest || safePartner);
    const initialName = _vxldEnsureExt(String(defaultFileName || 'voxels.vpl').trim() || 'voxels.vpl', '.vpl');

    const presetOptionsHtml = _VXLD_VPL_PRESETS.map((p) => (
        `<option value="${escapeHtml(p.id)}"${p.id === 'vanilla_ra2' ? ' selected' : ''}>${escapeHtml(t(p.key))}</option>`
    )).join('');

    const sectionChipsHtml = _VXLD_VPL_SECTION_CHIPS.map((n) => (
        `<button type="button" class="suffix-chip-btn${n === 32 ? ' active' : ''}" data-vxld-vpl-sec="${n}">${n}</button>`
    )).join('');

    const dialog = _dlgMountDialog({
        title: t('vple_new_dlg_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">${escapeHtml(t('vple_new_dlg_hint'))}</div>
            <div class="vxl-dlg-card">
                <div class="form-row">
                    <label class="form-label" for="vxldVplPreset">${escapeHtml(t('vple_preset_label'))}</label>
                    <div class="form-control">
                        <select id="vxldVplPreset" class="select-dark" data-tooltip="${escapeHtml(t('tt_vple_preset'))}">${presetOptionsHtml}</select>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldVplPal">${escapeHtml(t('shp_dlg_palette_label'))}</label>
                    <div class="form-control">
                        ${_dlgRenderPalettePickerHtml({
                            id: 'vxldVplPal',
                            dataAttr: 'data-vxld-vpl-pal-bar',
                            showBrowse: true,
                            tooltip: t('tt_vple_new_palette'),
                            initialName: t('vple_new_pal_default')
                        })}
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldVplSections">${escapeHtml(t('vple_new_sections_label'))}</label>
                    <div class="form-control shp-dlg-inline">
                        <input type="number" id="vxldVplSections" class="input-dark mono" style="width:86px;" min="1" max="64" step="1" value="32" data-tooltip="${escapeHtml(t('tt_vple_new_sections'))}">
                        <div class="vple-presets-row">${sectionChipsHtml}</div>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldVplRemapStart">${escapeHtml(t('shp_remap_label'))}</label>
                    <div class="form-control vple-range-inputs">
                        <input type="number" id="vxldVplRemapStart" class="input-dark mono" style="width:74px;" min="0" max="255" step="1" value="16" aria-label="${escapeHtml(t('vple_remap_start'))}" data-tooltip="${escapeHtml(t('tt_vple_remap_range'))}">
                        <span>–</span>
                        <input type="number" id="vxldVplRemapEnd" class="input-dark mono" style="width:74px;" min="0" max="255" step="1" value="31" aria-label="${escapeHtml(t('vple_remap_end'))}" data-tooltip="${escapeHtml(t('tt_vple_remap_range'))}">
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="vxldVplBits">${escapeHtml(t('dlg_ext_pal_fmt'))}</label>
                    <div class="form-control">
                        <select id="vxldVplBits" class="select-dark" data-tooltip="${escapeHtml(t('tt_vple_bit_depth'))}">
                            <option value="6" selected>${escapeHtml(t('mv_pal_6bit'))}</option>
                            <option value="8">${escapeHtml(t('mv_pal_8bit'))}</option>
                        </select>
                    </div>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="vxldVplName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="vxldVplName" class="input-dark mono" value="${escapeHtml(initialName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('vxldVpl', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="vxldVplConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="vxldVplConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_vxldRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxldVplErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('vple_new_dlg_ok'))}</button>
        `
    });

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const presetSel = dialog.querySelector('#vxldVplPreset');
        const secInput = dialog.querySelector('#vxldVplSections');
        const secChips = Array.from(dialog.querySelectorAll('[data-vxld-vpl-sec]'));
        const remapStartInput = dialog.querySelector('#vxldVplRemapStart');
        const remapEndInput = dialog.querySelector('#vxldVplRemapEnd');
        const bitsSel = dialog.querySelector('#vxldVplBits');
        const nameInput = dialog.querySelector('#vxldVplName');
        const conflictSel = dialog.querySelector('#vxldVplConflict');
        const errEl = dialog.querySelector('#vxldVplErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const savedVpl = getDialogPref('vxlCreateVpl', {
            preset: presetSel.value,
            sectionCount: Number(secInput.value) || 32,
            remapStart: Number(remapStartInput.value) || 16,
            remapEnd: Number(remapEndInput.value) || 31,
            bits: bitsSel.value,
            conflictPolicy: conflictSel.value
        });
        _vxldApplySelectPref(presetSel, savedVpl.preset);
        if (Number.isFinite(Number(savedVpl.sectionCount)) && Number(savedVpl.sectionCount) >= 1 && Number(savedVpl.sectionCount) <= 64) {
            secInput.value = String(Math.floor(Number(savedVpl.sectionCount)));
        }
        if (Number.isFinite(Number(savedVpl.remapStart)) && Number(savedVpl.remapStart) >= 0 && Number(savedVpl.remapStart) <= 255) {
            remapStartInput.value = String(Math.floor(Number(savedVpl.remapStart)));
        }
        if (Number.isFinite(Number(savedVpl.remapEnd)) && Number(savedVpl.remapEnd) >= 0 && Number(savedVpl.remapEnd) <= 255) {
            remapEndInput.value = String(Math.floor(Number(savedVpl.remapEnd)));
        }
        _vxldApplySelectPref(bitsSel, savedVpl.bits);
        _vxldApplySelectPref(conflictSel, savedVpl.conflictPolicy);

        let palList = Array.isArray(palettes) ? palettes.slice() : [];
        const initPal = _vxldFindInitialPalette(palList, activePalette);
        if (initPal && !palList.some((p) => p && _dlgPaletteEntryKey(p) === _dlgPaletteEntryKey(initPal))) {
            palList.unshift(initPal);
        }
        const palPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-vxld-vpl-pal-bar]'),
            getPalettes: () => palList,
            setPalettes: (next) => { palList = next; },
            initialPalette: initPal,
            emptyLabel: t('vple_new_pal_default'),
            defaultTooltip: t('tt_vple_new_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null
        });

        let getDest = () => safeDest;

        const syncChips = () => {
            const val = Number.parseInt(secInput.value, 10);
            secChips.forEach((btn) => {
                btn.classList.toggle('active', Number.parseInt(btn.getAttribute('data-vxld-vpl-sec'), 10) === val);
            });
        };

        const validate = () => {
            syncChips();
            const sec = Number.parseInt(secInput.value, 10);
            if (!Number.isInteger(sec) || sec < 1 || sec > 64) {
                errEl.textContent = t('vple_err_sections_range');
                btnOk.disabled = true;
                return false;
            }
            const rStart = Number.parseInt(remapStartInput.value, 10);
            const rEnd = Number.parseInt(remapEndInput.value, 10);
            if (!Number.isInteger(rStart) || !Number.isInteger(rEnd) || rStart < 0 || rEnd > 255 || rStart > rEnd) {
                errEl.textContent = t('vple_err_remap_range');
                btnOk.disabled = true;
                return false;
            }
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
            const rawName = String(nameInput.value || '').trim();
            const candidate = rawName ? _vxldEnsureExt(rawName, '.vpl') : '';
            const nameErr = _dlgValidateFileName(candidate, { isMixEntry: isMixLocation(destLoc) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'vxldVpl', safeDest, safePartner, validate);
        }

        secChips.forEach((btn) => {
            btn.addEventListener('click', () => {
                secInput.value = btn.getAttribute('data-vxld-vpl-sec') || '32';
                validate();
            });
        });

        [secInput, remapStartInput, remapEndInput, nameInput].forEach((el) => {
            el.addEventListener('input', validate);
        });

        const submit = () => {
            if (!validate()) return;
            const destLoc = getDest();
            const finalName = _vxldEnsureExt(String(nameInput.value || '').trim(), '.vpl');
            const selPal = palPicker && typeof palPicker.getPalette === 'function' ? palPicker.getPalette() : null;
            const vplPayload = {
                preset: String(presetSel.value || 'vanilla_ra2'),
                sectionCount: Number.parseInt(secInput.value, 10),
                remapStart: Number.parseInt(remapStartInput.value, 10),
                remapEnd: Number.parseInt(remapEndInput.value, 10),
                isSixBit: bitsSel.value !== '8',
                paletteTarget: selPal && selPal.target ? selPal.target : null,
                dest: {
                    location: destLoc,
                    fileName: finalName,
                    overwrite: conflictSel.value === 'overwrite'
                }
            };
            saveDialogPref('vxlCreateVpl', {
                preset: vplPayload.preset,
                sectionCount: vplPayload.sectionCount,
                remapStart: vplPayload.remapStart,
                remapEnd: vplPayload.remapEnd,
                bits: bitsSel.value === '8' ? '8' : '6',
                conflictPolicy: conflictSel.value
            });
            finish(vplPayload);
        };

        btnCancel.addEventListener('click', () => finish(null));
        btnOk.addEventListener('click', submit);
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });

        validate();
        refreshTooltips(dialog);
        setTimeout(() => {
            if (nameInput && document.contains(nameInput)) {
                nameInput.focus();
                const dot = nameInput.value.lastIndexOf('.');
                if (dot > 0) nameInput.setSelectionRange(0, dot);
                else nameInput.select();
            }
        }, 0);
    });
}

const _VXLD_SECTION_DOT_COLORS = [
    '#00f2ad', '#3db8ff', '#ffc73d', '#fa6b85',
    '#b885ff', '#6bf25c', '#ff8f3d', '#47f0f0',
    '#ff7adb', '#c7f24d', '#8aa8ff', '#f2ad85'
];

function _vxldImpTargetKey(tgt) {
    if (!tgt || typeof tgt !== 'object') return '';
    if (tgt.kind === 'disk') return `disk:${String(tgt.path || '').toLowerCase()}`;
    if (tgt.kind === 'mixEntry') {
        const ch = Array.isArray(tgt.nestedChain) ? tgt.nestedChain.map((s) => Number(s.id) >>> 0).join('/') : '';
        return `mix:${String(tgt.rootPath || '').toLowerCase()}|${ch}|${Number(tgt.entryId) >>> 0}|${String(tgt.entryName || '').toLowerCase()}`;
    }
    return '';
}

function _vxldImpLocationFromTarget(tgt, fallbackLoc) {
    if (!tgt || typeof tgt !== 'object') return fallbackLoc || null;
    if (tgt.kind === 'mixEntry') {
        return {
            kind: 'mix',
            rootPath: String(tgt.rootPath || ''),
            nestedChain: Array.isArray(tgt.nestedChain)
                ? tgt.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
                : []
        };
    }
    if (tgt.kind === 'disk' && tgt.path) {
        const full = String(tgt.path);
        const sep = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/'));
        if (sep > 0) {
            const parent = (sep === 2 && full[1] === ':') ? `${full.slice(0, 2)}\\` : full.slice(0, sep);
            return { kind: 'dir', path: parent };
        }
    }
    return fallbackLoc || null;
}

function _vxldBindMiniOrbitStage(stageEl, canvasEl, renderer) {
    if (!stageEl || !canvasEl || !renderer) return () => {};
    let dragMode = null;
    let pointerId = null;
    let lastX = 0;
    let lastY = 0;
    const onDown = (e) => {
        if (e.target && e.target.closest && e.target.closest('button, select, input')) return;
        if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) dragMode = 'pan';
        else if (e.button === 0) dragMode = 'orbit';
        else return;
        pointerId = e.pointerId;
        lastX = e.clientX;
        lastY = e.clientY;
        try { canvasEl.setPointerCapture(e.pointerId); } catch (_) {}
        stageEl.classList.add('is-dragging');
    };
    const onMove = (e) => {
        if (!dragMode || e.pointerId !== pointerId) return;
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        if (dragMode === 'orbit') renderer.orbitBy(-dx * 0.65, dy * 0.55);
        else renderer.panByCssPixels(dx, dy);
    };
    const onUp = (e) => {
        if (!dragMode || e.pointerId !== pointerId) return;
        dragMode = null;
        pointerId = null;
        try { canvasEl.releasePointerCapture(e.pointerId); } catch (_) {}
        stageEl.classList.remove('is-dragging');
    };
    const onWheel = (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.14 : (1 / 1.14);
        renderer.zoomByFactor(factor);
    };
    const onCtx = (e) => { e.preventDefault(); };
    canvasEl.addEventListener('pointerdown', onDown);
    canvasEl.addEventListener('pointermove', onMove);
    canvasEl.addEventListener('pointerup', onUp);
    canvasEl.addEventListener('pointercancel', onUp);
    canvasEl.addEventListener('wheel', onWheel, { passive: false });
    stageEl.addEventListener('contextmenu', onCtx);
    return () => {
        canvasEl.removeEventListener('pointerdown', onDown);
        canvasEl.removeEventListener('pointermove', onMove);
        canvasEl.removeEventListener('pointerup', onUp);
        canvasEl.removeEventListener('pointercancel', onUp);
        canvasEl.removeEventListener('wheel', onWheel);
        stageEl.removeEventListener('contextmenu', onCtx);
    };
}

/**
 * Modal dialog to pick another `.vxl` (from context or disk), check one or more sections,
 * inspect them in a live interactive 3D preview (isolated or overlaid onto the destination VXL),
 * and import them with optional normal conversion and companion `.hva` synchronization.
 */
export async function showVxlImportSectionsDialog({
    destEntryName = 'model.vxl',
    destPrimaryPart = null,
    destParsedMesh = null,
    destHasPairedHva = false,
    destHvaName = '',
    defaultSyncHva = true,
    selectedDestSectionIdx = -1,
    candidateSources = [],
    fallbackLocation = null,
    partnerLocation = null,
    profileDir = null,
    normalTables = null,
    paletteColorsRgb8 = null,
    parsedVpl = null,
    rendererPrefs = null,
    aoMode = 'contact',
    aoQuality = 'low'
} = {}) {
    const destNormalType = Number(destPrimaryPart && destPrimaryPart.normalType) === 2 ? 2 : 4;
    const destSecList = (destPrimaryPart && Array.isArray(destPrimaryPart.sections)) ? destPrimaryPart.sections : [];
    const validDestSel = selectedDestSectionIdx >= 0 && selectedDestSectionIdx < destSecList.length
        ? selectedDestSectionIdx
        : -1;
    const sources = Array.isArray(candidateSources) ? candidateSources.slice() : [];
    const bgMode = (rendererPrefs && _VXLD_BG_MODES.includes(rendererPrefs.bgMode)) ? rendererPrefs.bgMode : 'blue';

    const buildSourceOptsHtml = (selectedIdx) => {
        if (sources.length === 0) {
            return `<option value="">${escapeHtml(t('vxl_imp_no_sources'))}</option>`;
        }
        return sources.map((s, idx) => (
            `<option value="${idx}"${idx === selectedIdx ? ' selected' : ''}>${escapeHtml(s.label || s.name)}</option>`
        )).join('');
    };

    const insertPosOpts = [
        `<option value="append">${escapeHtml(t('vxl_imp_pos_append'))}</option>`,
        ...(validDestSel >= 0 ? [
            `<option value="after">${escapeHtml(t('vxl_imp_pos_after', {
                name: destSecList[validDestSel].name || `#${validDestSel}`
            }))}</option>`
        ] : []),
        `<option value="start">${escapeHtml(t('vxl_imp_pos_start'))}</option>`
    ].join('');

    const dialog = _dlgMountDialog({
        title: t('vxl_imp_dlg_title', { name: destEntryName }),
        maxWidth: '880px',
        bodyHtml: `
            <div class="vxl-imp-source-bar">
                <label class="vxl-imp-src-label" for="vxldImpSource">${escapeHtml(t('vxl_imp_source_label'))}</label>
                <select id="vxldImpSource" class="select-dark vxl-imp-src-select">${buildSourceOptsHtml(sources.length > 0 ? 0 : -1)}</select>
                <button type="button" class="btn btn-cancel vxl-imp-browse-btn" id="vxldImpBrowse">${_vxldIcon('folder')}<span>${escapeHtml(t('vxl_imp_btn_browse'))}</span></button>
            </div>
            <div class="vxl-imp-grid">
                <div class="vxl-imp-left">
                    <div class="vxl-imp-meta-strip" id="vxldImpSrcMeta">${escapeHtml(t('vxl_imp_pick_hint'))}</div>
                    <div class="vxl-imp-list-hdr">
                        <span id="vxldImpSelCount">0 / 0</span>
                        <div class="vxl-imp-list-btns">
                            <button type="button" class="vxl-chip-btn" id="vxldImpSelAll">${escapeHtml(t('vxl_imp_btn_all'))}</button>
                            <button type="button" class="vxl-chip-btn" id="vxldImpSelNone">${escapeHtml(t('vxl_imp_btn_none'))}</button>
                        </div>
                    </div>
                    <div class="vxl-imp-sec-list" id="vxldImpSecList">
                        <div class="vxl-imp-empty">${escapeHtml(t('vxl_imp_pick_hint'))}</div>
                    </div>
                    <div class="vxl-imp-options">
                        <div class="vxl-imp-opt-row">
                            <label for="vxldImpInsertPos">${escapeHtml(t('vxl_imp_insert_pos'))}</label>
                            <select id="vxldImpInsertPos" class="select-dark">${insertPosOpts}</select>
                        </div>
                        <label class="vxl-imp-check-row is-warn" id="vxldImpNormWrap" hidden>
                            <input type="checkbox" id="vxldImpConvNorm" checked>
                            <span id="vxldImpNormLabel"></span>
                        </label>
                        <label class="vxl-imp-check-row" id="vxldImpHvaWrap"${destHasPairedHva ? '' : ' hidden'}>
                            <input type="checkbox" id="vxldImpSyncHva"${defaultSyncHva ? ' checked' : ''}>
                            <span id="vxldImpHvaLabel">${escapeHtml(t('vxl_sec_sync_hva', { name: destHvaName || '.hva' }))}</span>
                        </label>
                    </div>
                </div>
                <div class="vxl-imp-right">
                    <div class="vxl-imp-preview-bar">
                        <div class="vxl-seg-group" role="group">
                            <button type="button" class="vxl-seg-btn active" data-vxld-imp-mode="selected">${escapeHtml(t('vxl_imp_prev_selected'))}</button>
                            <button type="button" class="vxl-seg-btn" data-vxld-imp-mode="combined">${escapeHtml(t('vxl_imp_prev_combined'))}</button>
                        </div>
                        <button type="button" class="vxl-toggle-pill active" id="vxldImpGhost" hidden data-tooltip="${escapeHtml(t('tt_vxl_imp_ghost'))}">${escapeHtml(t('vxl_imp_prev_ghost'))}</button>
                        <div class="vxl-seg-group vxl-imp-cam-group" role="group">
                            <button type="button" class="vxl-seg-btn" data-vxld-imp-cam="game">${escapeHtml(t('vxl_cam_game'))}</button>
                            <button type="button" class="vxl-seg-btn" data-vxld-imp-cam="front">${escapeHtml(t('vxl_cam_front'))}</button>
                            <button type="button" class="vxl-seg-btn" data-vxld-imp-cam="side">${escapeHtml(t('vxl_cam_side'))}</button>
                            <button type="button" class="vxl-seg-btn" data-vxld-imp-cam="top">${escapeHtml(t('vxl_dlg_cam_top'))}</button>
                            <button type="button" class="vxl-seg-btn" data-vxld-imp-cam="reset">${escapeHtml(t('vxl_dlg_cam_reset'))}</button>
                        </div>
                    </div>
                    <div class="vxl-stage vxl-imp-stage bg-${escapeHtml(bgMode)}" id="vxldImpStage">
                        <canvas class="vxl-stage-canvas" id="vxldImpCanvas"></canvas>
                        <div class="vxl-imp-stage-overlay" id="vxldImpOverlay" hidden></div>
                        <span class="vxl-stage-hint">${escapeHtml(t('vxl_stage_hint'))}</span>
                    </div>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxldImpErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk" disabled>${escapeHtml(t('vxl_imp_btn_import'))}</button>
        `
    });

    let cleanupRef = null;
    return _dlgRunModal(dialog, null, (finish) => {
        const srcSel = dialog.querySelector('#vxldImpSource');
        const browseBtn = dialog.querySelector('#vxldImpBrowse');
        const metaEl = dialog.querySelector('#vxldImpSrcMeta');
        const selCountEl = dialog.querySelector('#vxldImpSelCount');
        const selAllBtn = dialog.querySelector('#vxldImpSelAll');
        const selNoneBtn = dialog.querySelector('#vxldImpSelNone');
        const secListEl = dialog.querySelector('#vxldImpSecList');
        const insertPosSel = dialog.querySelector('#vxldImpInsertPos');
        const normWrapEl = dialog.querySelector('#vxldImpNormWrap');
        const convNormChk = dialog.querySelector('#vxldImpConvNorm');
        const normLabelEl = dialog.querySelector('#vxldImpNormLabel');
        const syncHvaChk = dialog.querySelector('#vxldImpSyncHva');
        const hvaLabelEl = dialog.querySelector('#vxldImpHvaLabel');
        const ghostBtn = dialog.querySelector('#vxldImpGhost');
        const stageEl = dialog.querySelector('#vxldImpStage');
        const canvasEl = dialog.querySelector('#vxldImpCanvas');
        const overlayEl = dialog.querySelector('#vxldImpOverlay');
        const errEl = dialog.querySelector('#vxldImpErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let previewMode = 'selected'; // 'selected' | 'combined'
        let ghostDest = true;
        let loadSeq = 0;
        let disposed = false;
        let activeSrcSessionId = null;
        let activeSourceEntry = null;
        let activeSrcAssembly = null;
        let activeSrcPart = null;
        let activeSrcMesh = null;
        const checkedSet = new Set();

        const pRenderer = createVxlRenderer(canvasEl, {
            bgMode,
            viewMode: 'color',
            normalSource: (rendererPrefs && rendererPrefs.normalSource) || 'file',
            useVpl: rendererPrefs ? !!rendererPrefs.useVpl : true,
            showShadow: rendererPrefs ? !!rendererPrefs.showShadow : true,
            showAxes: true,
            showBbox: false,
            isoGrid: (rendererPrefs && rendererPrefs.isoGrid) || 'off',
            lightFrame: (rendererPrefs && rendererPrefs.lightFrame) || 'camera',
            lightAz: rendererPrefs && Number.isFinite(Number(rendererPrefs.lightAz)) ? Number(rendererPrefs.lightAz) : 311,
            lightEl: rendererPrefs && Number.isFinite(Number(rendererPrefs.lightEl)) ? Number(rendererPrefs.lightEl) : 21,
            ambient: rendererPrefs && Number.isFinite(Number(rendererPrefs.ambient)) ? Number(rendererPrefs.ambient) : 35,
            diffuse: rendererPrefs && Number.isFinite(Number(rendererPrefs.diffuse)) ? Number(rendererPrefs.diffuse) : 75,
            specular: rendererPrefs && Number.isFinite(Number(rendererPrefs.specular)) ? Number(rendererPrefs.specular) : 25,
            aoStrength: rendererPrefs && Number.isFinite(Number(rendererPrefs.aoStrength)) ? Number(rendererPrefs.aoStrength) : 40
        });
        if (normalTables) pRenderer.setNormalTables(normalTables);
        if (paletteColorsRgb8) pRenderer.setPalette(paletteColorsRgb8, true);
        if (parsedVpl) pRenderer.setVpl(parsedVpl, true);

        const unbindOrbit = _vxldBindMiniOrbitStage(stageEl, canvasEl, pRenderer);
        const ro = typeof ResizeObserver === 'function'
            ? new ResizeObserver(() => { if (!disposed) pRenderer.resize(); })
            : null;
        if (ro && stageEl) ro.observe(stageEl);
        const unsubImpDpr = watchDevicePixelRatio(({ dprChanged }) => {
            if (dprChanged && !disposed) pRenderer.resize();
        });

        const closeActiveSrcSession = () => {
            if (!activeSrcSessionId) return;
            const sid = activeSrcSessionId;
            activeSrcSessionId = null;
            api.closeVxlSession({ sessionId: sid }).catch(() => {});
        };

        const cleanupAndFinish = (val) => {
            if (disposed) return;
            disposed = true;
            closeActiveSrcSession();
            unbindOrbit();
            if (ro) { try { ro.disconnect(); } catch (_) {} }
            if (typeof unsubImpDpr === 'function') { try { unsubImpDpr(); } catch (_) {} }
            try { pRenderer.dispose(); } catch (_) {}
            finish(val);
        };
        cleanupRef = cleanupAndFinish;

        const setOverlay = (text) => {
            if (!overlayEl) return;
            if (text) {
                overlayEl.textContent = text;
                overlayEl.hidden = false;
            } else {
                overlayEl.hidden = true;
            }
        };

        const applyPreviewScene = (resetCam = false) => {
            if (disposed) return;
            const hasDest = !!(destPrimaryPart && destParsedMesh);
            const hasSrc = !!(activeSrcPart && activeSrcMesh);
            if (!hasSrc) {
                pRenderer.setAssembly({ parts: [] });
                pRenderer.render();
                return;
            }

            const parts = [];
            let destIdx = -1;
            let srcIdx = -1;
            if (hasDest) {
                destIdx = parts.length;
                parts.push(Object.assign({}, destPrimaryPart, { role: 'body', defaultVisible: previewMode === 'combined' }));
            }
            srcIdx = parts.length;
            parts.push(Object.assign({}, activeSrcPart, { role: 'other', defaultVisible: true }));

            const wbMin = (activeSrcAssembly && activeSrcAssembly.worstBoundsMin) || [-12, -12, 0];
            const wbMax = (activeSrcAssembly && activeSrcAssembly.worstBoundsMax) || [12, 12, 12];
            const wbCtr = (activeSrcAssembly && activeSrcAssembly.worstCenter) || [0, 0, 6];
            const wbRad = (activeSrcAssembly && activeSrcAssembly.worstRadius) || 16;

            pRenderer.setAssembly({
                parts,
                worstBoundsMin: wbMin,
                worstBoundsMax: wbMax,
                worstCenter: wbCtr,
                worstRadius: wbRad
            });
            if (destIdx >= 0) {
                pRenderer.setPartMesh(destIdx, destParsedMesh, true);
                pRenderer.setPartVisible(destIdx, previewMode === 'combined');
                pRenderer.setPartOpacityMode(destIdx, (previewMode === 'combined' && ghostDest) ? 'half' : 'opaque', true);
            }
            pRenderer.setPartMesh(srcIdx, activeSrcMesh, true);
            pRenderer.setPartVisible(srcIdx, true);

            const secCount = Array.isArray(activeSrcPart.sections) ? activeSrcPart.sections.length : 0;
            for (let i = 0; i < secCount; i++) {
                pRenderer.setSectionVisible(srcIdx, i, checkedSet.has(i));
            }

            // Re-frame camera bounds tightly around visible geometry
            const targets = [];
            if (previewMode === 'combined' && destIdx >= 0 && Array.isArray(destPrimaryPart.sections)) {
                destPrimaryPart.sections.forEach((_, si) => targets.push({ partIndex: destIdx, secIndex: si }));
            }
            checkedSet.forEach((si) => targets.push({ partIndex: srcIdx, secIndex: si }));
            if (targets.length > 0 && typeof pRenderer.getOccupiedWorldBounds === 'function') {
                const wb = pRenderer.getOccupiedWorldBounds(targets, { useOriginal: true });
                if (wb && wb.min && wb.max) {
                    const ctr = [
                        (wb.min[0] + wb.max[0]) * 0.5,
                        (wb.min[1] + wb.max[1]) * 0.5,
                        (wb.min[2] + wb.max[2]) * 0.5
                    ];
                    const rad = Math.max(4, Math.hypot(wb.max[0] - wb.min[0], wb.max[1] - wb.min[1], wb.max[2] - wb.min[2]) * 0.55);
                    pRenderer.setBounds(wb.min, wb.max, ctr, rad);
                }
            }
            if (resetCam) pRenderer.resetCamera('game');
            else pRenderer.render();

            if (checkedSet.size === 0) setOverlay(t('vxl_imp_none_checked'));
            else setOverlay('');
        };

        const syncSelectionUi = (reframe = false) => {
            const total = (activeSrcPart && Array.isArray(activeSrcPart.sections)) ? activeSrcPart.sections.length : 0;
            if (selCountEl) selCountEl.textContent = t('vxl_imp_sel_count', { selected: checkedSet.size, total });
            const maxAllowed = 256 - destSecList.length;
            if (checkedSet.size > maxAllowed) {
                errEl.textContent = t('vxl_imp_err_limit', { max: 256, avail: Math.max(0, maxAllowed) });
                btnOk.disabled = true;
            } else {
                errEl.textContent = '';
                btnOk.disabled = !(activeSourceEntry && checkedSet.size > 0);
            }
            if (ghostBtn) ghostBtn.hidden = previewMode !== 'combined';
            applyPreviewScene(reframe);
        };

        const renderSectionChecklist = () => {
            if (!secListEl) return;
            const secs = (activeSrcPart && Array.isArray(activeSrcPart.sections)) ? activeSrcPart.sections : [];
            if (secs.length === 0) {
                secListEl.innerHTML = `<div class="vxl-imp-empty">${escapeHtml(t('vxl_imp_pick_hint'))}</div>`;
                return;
            }
            const hvaMap = (activeSrcPart.hva && Array.isArray(activeSrcPart.hva.sectionMapping))
                ? activeSrcPart.hva.sectionMapping
                : [];
            secListEl.innerHTML = secs.map((sec, idx) => {
                const dotCol = _VXLD_SECTION_DOT_COLORS[idx % _VXLD_SECTION_DOT_COLORS.length];
                const sz = Array.isArray(sec.size) ? sec.size : [0, 0, 0];
                const pair = hvaMap.find((p) => p && Number(p.vxlSectionIndex) === idx);
                const hasTrack = !!(pair && pair.hvaSectionIndex !== null && pair.hvaSectionIndex !== undefined);
                const checked = checkedSet.has(idx);
                return `
                    <label class="vxl-imp-sec-row${checked ? ' is-checked' : ''}">
                        <input type="checkbox" data-vxld-imp-chk="${idx}"${checked ? ' checked' : ''}>
                        <span class="vxl-section-dot" style="background:${dotCol};"></span>
                        <span class="vxl-imp-sec-name">${escapeHtml(sec.name || `#${idx}`)}</span>
                        <span class="vxl-imp-sec-dims">${sz[0]}×${sz[1]}×${sz[2]}</span>
                        <span class="vxl-imp-sec-vox">${Number(sec.voxelCount || 0)}v</span>
                        ${hasTrack ? '<span class="vxl-imp-hva-pill">HVA</span>' : ''}
                    </label>
                `;
            }).join('');

            secListEl.querySelectorAll('[data-vxld-imp-chk]').forEach((chk) => {
                chk.addEventListener('change', () => {
                    const idx = Number(chk.getAttribute('data-vxld-imp-chk'));
                    if (chk.checked) checkedSet.add(idx);
                    else checkedSet.delete(idx);
                    const row = chk.closest('.vxl-imp-sec-row');
                    if (row) row.classList.toggle('is-checked', chk.checked);
                    syncSelectionUi(false);
                });
            });
        };

        const loadSourceIndex = async (srcIndex) => {
            const seq = ++loadSeq;
            const entry = sources[srcIndex] || null;
            closeActiveSrcSession();
            activeSourceEntry = entry;
            activeSrcAssembly = null;
            activeSrcPart = null;
            activeSrcMesh = null;
            checkedSet.clear();
            errEl.textContent = '';

            if (!entry || !entry.target) {
                if (metaEl) metaEl.textContent = t('vxl_imp_pick_hint');
                renderSectionChecklist();
                syncSelectionUi(false);
                return;
            }

            setOverlay(t('vxl_loading'));
            if (metaEl) metaEl.textContent = t('vxl_loading');
            if (secListEl) secListEl.innerHTML = `<div class="vxl-imp-empty">${escapeHtml(t('vxl_loading'))}</div>`;
            btnOk.disabled = true;

            try {
                const srcLoc = entry.location || _vxldImpLocationFromTarget(entry.target, fallbackLocation);
                const asm = await api.inspectVxlAssembly({
                    target: entry.target,
                    location: srcLoc,
                    partnerLocation,
                    profileDir,
                    includeParentBody: false,
                    aoMode,
                    aoQuality
                });
                if (disposed || seq !== loadSeq) {
                    if (asm && asm.sessionId) api.closeVxlSession({ sessionId: asm.sessionId }).catch(() => {});
                    return;
                }
                const sid = asm && asm.sessionId ? String(asm.sessionId) : null;
                const p0 = (asm && Array.isArray(asm.parts) && asm.parts[0]) ? asm.parts[0] : null;
                if (!sid || !p0) {
                    if (sid) api.closeVxlSession({ sessionId: sid }).catch(() => {});
                    throw new Error(t('vxl_load_error'));
                }
                activeSrcSessionId = sid;
                const buf = await api.getVxlPartMesh({ sessionId: sid, partIndex: 0, aoMode, aoQuality });
                if (disposed || seq !== loadSeq) {
                    closeActiveSrcSession();
                    return;
                }
                activeSrcAssembly = asm;
                activeSrcPart = p0;
                activeSrcMesh = vxlParsePartMeshBinary(buf);

                const secs = Array.isArray(p0.sections) ? p0.sections : [];
                for (let i = 0; i < secs.length; i++) checkedSet.add(i);

                const srcNorm = Number(p0.normalType) === 2 ? 2 : 4;
                const normTag = srcNorm === 2 ? 'TS (36)' : 'RA2/YR (244)';
                const hvaInfo = p0.hva
                    ? `${p0.hva.name} (${p0.hva.numFrames}f)`
                    : t('vxl_imp_no_hva');
                if (metaEl) {
                    metaEl.innerHTML = `
                        <strong>${escapeHtml(entry.name || p0.name)}</strong>
                        <span class="vxl-imp-meta-pill">${escapeHtml(normTag)}</span>
                        <span class="vxl-imp-meta-pill">${escapeHtml(hvaInfo)}</span>
                    `;
                }
                if (normWrapEl && normLabelEl) {
                    const mismatch = srcNorm !== destNormalType;
                    normWrapEl.hidden = !mismatch;
                    if (mismatch) {
                        const fromLbl = srcNorm === 2 ? 'TS (36)' : 'RA2/YR (244)';
                        const toLbl = destNormalType === 2 ? 'TS (36)' : 'RA2/YR (244)';
                        normLabelEl.textContent = t('vxl_imp_convert_normals', { from: fromLbl, to: toLbl });
                        if (convNormChk) convNormChk.checked = true;
                    }
                }
                if (hvaLabelEl && destHasPairedHva) {
                    hvaLabelEl.textContent = p0.hva
                        ? t('vxl_imp_sync_hva_with_tracks', { name: destHvaName || '.hva', srcHva: p0.hva.name })
                        : t('vxl_sec_sync_hva', { name: destHvaName || '.hva' });
                }

                renderSectionChecklist();
                syncSelectionUi(true);
            } catch (err) {
                if (disposed || seq !== loadSeq) return;
                setOverlay('');
                errEl.textContent = err && err.message ? err.message : t('vxl_load_error');
                if (secListEl) secListEl.innerHTML = `<div class="vxl-imp-empty">${escapeHtml(errEl.textContent)}</div>`;
                btnOk.disabled = true;
            }
        };

        if (srcSel) {
            srcSel.addEventListener('change', () => {
                const idx = Number(srcSel.value);
                if (Number.isInteger(idx) && idx >= 0 && idx < sources.length) {
                    loadSourceIndex(idx);
                }
            });
        }
        if (browseBtn) {
            browseBtn.addEventListener('click', async () => {
                try {
                    const picked = await api.pickVxlCompanionFile({ kind: 'vxl' });
                    if (!picked || disposed) return;
                    const name = picked.entryName || String(picked.path || '').split(/[\\/]/).pop() || 'external.vxl';
                    const key = _vxldImpTargetKey(picked);
                    let idx = sources.findIndex((s) => _vxldImpTargetKey(s.target) === key);
                    if (idx < 0) {
                        sources.unshift({
                            name,
                            originLabel: t('vxl_imp_origin_external'),
                            label: `${name} (${t('vxl_imp_origin_external')})`,
                            target: picked,
                            location: _vxldImpLocationFromTarget(picked, fallbackLocation)
                        });
                        idx = 0;
                    }
                    if (srcSel) srcSel.innerHTML = buildSourceOptsHtml(idx);
                    loadSourceIndex(idx);
                } catch (err) {
                    showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 4000);
                }
            });
        }
        if (selAllBtn) {
            selAllBtn.addEventListener('click', () => {
                const secs = (activeSrcPart && Array.isArray(activeSrcPart.sections)) ? activeSrcPart.sections : [];
                checkedSet.clear();
                for (let i = 0; i < secs.length; i++) checkedSet.add(i);
                renderSectionChecklist();
                syncSelectionUi(false);
            });
        }
        if (selNoneBtn) {
            selNoneBtn.addEventListener('click', () => {
                checkedSet.clear();
                renderSectionChecklist();
                syncSelectionUi(false);
            });
        }

        dialog.querySelectorAll('[data-vxld-imp-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const mode = btn.getAttribute('data-vxld-imp-mode') === 'combined' ? 'combined' : 'selected';
                if (mode === previewMode) return;
                previewMode = mode;
                dialog.querySelectorAll('[data-vxld-imp-mode]').forEach((b) => {
                    b.classList.toggle('active', b.getAttribute('data-vxld-imp-mode') === previewMode);
                });
                syncSelectionUi(true);
            });
        });
        if (ghostBtn) {
            ghostBtn.addEventListener('click', () => {
                ghostDest = !ghostDest;
                ghostBtn.classList.toggle('active', ghostDest);
                applyPreviewScene(false);
            });
        }
        dialog.querySelectorAll('[data-vxld-imp-cam]').forEach((btn) => {
            btn.addEventListener('click', () => {
                pRenderer.resetCamera(btn.getAttribute('data-vxld-imp-cam') || 'game');
            });
        });

        btnCancel.addEventListener('click', () => cleanupAndFinish(null));
        btnOk.addEventListener('click', () => {
            if (!activeSourceEntry || !activeSrcPart || checkedSet.size === 0) return;
            const sectionIndices = Array.from(checkedSet).sort((a, b) => a - b);
            const posMode = insertPosSel ? insertPosSel.value : 'append';
            let insertAt = null;
            if (posMode === 'start') insertAt = 0;
            else if (posMode === 'after' && validDestSel >= 0) insertAt = validDestSel + 1;
            cleanupAndFinish({
                sourceTarget: activeSourceEntry.target,
                sourceHvaTarget: (activeSrcPart.hva && activeSrcPart.hva.target) ? activeSrcPart.hva.target : null,
                sourceName: activeSourceEntry.name || activeSrcPart.name,
                sectionIndices,
                insertAt,
                convertNormals: !!(convNormChk && !normWrapEl.hidden && convNormChk.checked),
                syncHva: !!(destHasPairedHva && syncHvaChk && syncHvaChk.checked)
            });
        });

        refreshTooltips(dialog);
        if (sources.length > 0) {
            loadSourceIndex(0);
        } else {
            pRenderer.resize();
            pRenderer.render();
        }
    }, {
        beforeCancel: (fin) => {
            if (typeof cleanupRef === 'function') cleanupRef(null);
            else fin(null);
        }
    });
}
