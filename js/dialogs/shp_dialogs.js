/**
 * Advanced MIX Editor — SHP Export, Creation, Conversion, Clipboard & Resize Dialogs
 */

import {
    SHP_FPS_PRESETS,
    SHP_RESIZE_ALGORITHMS,
    PALETTE_APPLY_MODES
} from '../core/constants.js';
import {
    isMixLocation,
    isBagLocation,
    getDialogPref,
    saveDialogPref
} from '../core/state.js';
import { escapeHtml } from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    _DLG_ILLEGAL_CHARS_RE,
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker,
    _dlgRenderPalettePickerHtml,
    _dlgBindPalettePicker,
    _dlgPaletteEntryKey
} from './dialog_base.js';

const _SDLG_ANCHORS = [
    { id: 'topLeft', key: 'shp_anchor_tl' },
    { id: 'topCenter', key: 'shp_anchor_tc' },
    { id: 'topRight', key: 'shp_anchor_tr' },
    { id: 'middleLeft', key: 'shp_anchor_ml' },
    { id: 'center', key: 'shp_anchor_c' },
    { id: 'middleRight', key: 'shp_anchor_mr' },
    { id: 'bottomLeft', key: 'shp_anchor_bl' },
    { id: 'bottomCenter', key: 'shp_anchor_bc' },
    { id: 'bottomRight', key: 'shp_anchor_br' }
];

const _SDLG_FIT_MODES = [
    { id: 'center', key: 'shp_fit_center' },
    { id: 'topLeft', key: 'shp_fit_top_left' },
    { id: 'crop', key: 'shp_fit_crop' },
    { id: 'expandCanvas', key: 'shp_fit_expand' },
    { id: 'scaleToFit', key: 'shp_fit_scale_fit' },
    { id: 'scaleStretch', key: 'shp_fit_scale_stretch' }
];

const _SDLG_COLOR_KEY_MODES = [
    { id: 'none', key: 'shp_ck_none' },
    { id: 'topLeftPixel', key: 'shp_ck_top_left' },
    { id: 'magenta', key: 'shp_ck_magenta' },
    { id: 'paletteZero', key: 'shp_ck_pal_zero' },
    { id: 'custom', key: 'shp_ck_custom' }
];

const _SDLG_IMAGE_FORMATS = [
    { id: 'png', ext: '.png', label: 'PNG' },
    { id: 'pcx', ext: '.pcx', label: 'PCX' },
    { id: 'bmp', ext: '.bmp', label: 'BMP' }
];

const _SDLG_PERCENT_CHIPS = [50, 100, 150, 200, 400];

function _sdlgSafeDest(loc) {
    if (!loc) return null;
    if (isBagLocation(loc)) return loc.parent || null;
    return loc;
}

function _sdlgNormalizeSelected(selectedFrames, frameCount) {
    const max = Math.max(0, Number(frameCount) || 0);
    if (!Array.isArray(selectedFrames) || max === 0) return [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < selectedFrames.length; i++) {
        const idx = Math.floor(Number(selectedFrames[i]));
        if (Number.isInteger(idx) && idx >= 0 && idx < max && !seen.has(idx)) {
            seen.add(idx);
            out.push(idx);
        }
    }
    out.sort((a, b) => a - b);
    return out;
}

function _sdlgClampFrame(idx, frameCount) {
    const max = Math.max(1, Number(frameCount) || 1);
    const n = Math.floor(Number(idx) || 0);
    return Math.max(0, Math.min(max - 1, n));
}

function _sdlgResolveFrameIndices(scope, currentFrame, selectedList, from1, to1, frameCount) {
    const total = Math.max(0, Number(frameCount) || 0);
    if (total === 0) return [];
    if (scope === 'current') {
        return [_sdlgClampFrame(currentFrame, total)];
    }
    if (scope === 'selected' && selectedList.length > 0) {
        return selectedList.slice();
    }
    if (scope === 'range') {
        const a = Math.max(1, Math.min(total, Math.floor(Number(from1) || 1)));
        const b = Math.max(a, Math.min(total, Math.floor(Number(to1) || total)));
        const arr = [];
        for (let i = a - 1; i < b; i++) arr.push(i);
        return arr;
    }
    const all = [];
    for (let i = 0; i < total; i++) all.push(i);
    return all;
}

function _sdlgHexToRgb(hex) {
    const clean = String(hex || '#000000').trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
        return [
            parseInt(clean.slice(0, 2), 16),
            parseInt(clean.slice(2, 4), 16),
            parseInt(clean.slice(4, 6), 16)
        ];
    }
    return [0, 0, 0];
}

function _sdlgEnsureExt(fileName, ext) {
    const trimmed = String(fileName || '').trim();
    if (!ext) return trimmed;
    const lowerExt = ext.toLowerCase();
    if (trimmed.toLowerCase().endsWith(lowerExt)) return trimmed;
    return `${trimmed}${lowerExt}`;
}

function _sdlgSwapExt(fileName, ext) {
    const { stem } = _dlgSplitStemExt(String(fileName || '').trim());
    return stem ? `${stem}${ext}` : `output${ext}`;
}

function _sdlgPad4(num) {
    return String(Math.max(0, Math.floor(Number(num) || 0))).padStart(4, '0');
}

function _sdlgRenderFitOptions(selected = 'center') {
    return _SDLG_FIT_MODES.map(
        (m) => `<option value="${m.id}" ${m.id === selected ? 'selected' : ''}>${escapeHtml(t(m.key))}</option>`
    ).join('');
}

function _sdlgRenderResizeAlgOptions(selected = 'nearest') {
    return SHP_RESIZE_ALGORITHMS.map(
        (a) => `<option value="${a.id}" ${a.id === selected ? 'selected' : ''}>${escapeHtml(a.labelKey ? t(a.labelKey) : a.label)}</option>`
    ).join('');
}

function _sdlgRenderApplyModeOptions(selected = 'perceptualRedmean', includeDirect = false) {
    const opts = [];
    if (includeDirect) {
        opts.push(`<option value="directIndex" ${selected === 'directIndex' ? 'selected' : ''}>${escapeHtml(t('shp_pal_mode_direct'))}</option>`);
    }
    for (let i = 0; i < PALETTE_APPLY_MODES.length; i++) {
        const m = PALETTE_APPLY_MODES[i];
        opts.push(`<option value="${m.id}" ${m.id === selected ? 'selected' : ''}>${escapeHtml(m.labelKey ? t(m.labelKey) : m.label)}</option>`);
    }
    return opts.join('');
}

function _sdlgRenderShadowOptions(selected = 'normal') {
    return `
        <option value="normal" ${selected === 'normal' ? 'selected' : ''}>${escapeHtml(t('shp_shadow_normal'))}</option>
        <option value="shadowOnly" ${selected === 'shadowOnly' ? 'selected' : ''}>${escapeHtml(t('shp_shadow_only'))}</option>
        <option value="composite" ${selected === 'composite' ? 'selected' : ''}>${escapeHtml(t('shp_shadow_composite'))}</option>
    `;
}

function _sdlgRenderConflictOptions(selected = 'rename') {
    return `
        <option value="rename" ${selected === 'rename' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_keep_both'))}</option>
        <option value="overwrite" ${selected === 'overwrite' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_overwrite'))}</option>
        <option value="skip" ${selected === 'skip' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_skip'))}</option>
    `;
}

function _sdlgRenderShpFormatOptions(selected = 'ts') {
    const val = selected === 'td' ? 'td' : 'ts';
    return `
        <option value="ts" ${val === 'ts' ? 'selected' : ''}>${escapeHtml(t('shp_fmt_ts'))}</option>
        <option value="td" ${val === 'td' ? 'selected' : ''}>${escapeHtml(t('shp_fmt_td'))}</option>
    `;
}

function _sdlgFindInitialPalette(palettes, activePaletteId) {
    if (!Array.isArray(palettes) || palettes.length === 0) return null;
    if (activePaletteId !== null && activePaletteId !== undefined && String(activePaletteId) !== '') {
        const want = String(activePaletteId);
        for (let i = 0; i < palettes.length; i++) {
            const p = palettes[i];
            if (!p) continue;
            if (p.id !== undefined && p.id !== null && String(p.id) === want) return p;
            if (_dlgPaletteEntryKey(p) === want) return p;
            if (String(i) === want) return p;
        }
    }
    return palettes[0] || null;
}

function _sdlgPaletteReturnId(pal, list) {
    if (!pal) return null;
    if (pal.id !== undefined && pal.id !== null) return String(pal.id);
    const idx = Array.isArray(list) ? list.indexOf(pal) : -1;
    return idx >= 0 ? String(idx) : null;
}

function _sdlgRenderScopeHtml(idPrefix, frameCount, currentFrame, selectedList, defaultScope) {
    const total = Math.max(1, Number(frameCount) || 1);
    const cur1 = _sdlgClampFrame(currentFrame, total) + 1;
    const hasSelected = selectedList.length > 0;
    const scope = (defaultScope === 'selected' && !hasSelected) ? 'all' : defaultScope;
    const rangeStart = hasSelected ? (selectedList[0] + 1) : 1;
    const rangeEnd = hasSelected ? (selectedList[selectedList.length - 1] + 1) : total;

    return `
        <div class="form-row">
            <label class="form-label" for="${idPrefix}Scope">${escapeHtml(t('shp_dlg_scope_label'))}</label>
            <div class="form-control shp-dlg-inline">
                <select id="${idPrefix}Scope" class="select-dark" style="flex:1; min-width:150px;" data-tooltip="${escapeHtml(t('tt_shp_dlg_scope'))}">
                    <option value="all" ${scope === 'all' ? 'selected' : ''}>${escapeHtml(t('shp_scope_all', { count: total }))}</option>
                    <option value="current" ${scope === 'current' ? 'selected' : ''}>${escapeHtml(t('shp_scope_current', { index: cur1 }))}</option>
                    <option value="selected" ${scope === 'selected' ? 'selected' : ''} ${hasSelected ? '' : 'disabled'}>${escapeHtml(t('shp_scope_selected', { count: selectedList.length }))}</option>
                    <option value="range" ${scope === 'range' ? 'selected' : ''}>${escapeHtml(t('shp_scope_range'))}</option>
                </select>
                <div class="shp-dlg-frame-range" id="${idPrefix}RangeWrap" style="display:${scope === 'range' ? 'flex' : 'none'};">
                    <input type="number" id="${idPrefix}RangeFrom" class="input-dark mono" min="1" max="${total}" value="${rangeStart}" aria-label="${escapeHtml(t('shp_scope_from'))}">
                    <span>–</span>
                    <input type="number" id="${idPrefix}RangeTo" class="input-dark mono" min="1" max="${total}" value="${rangeEnd}" aria-label="${escapeHtml(t('shp_scope_to'))}">
                </div>
            </div>
        </div>
    `;
}

function _sdlgValidateScopeRange(scopeSel, fromEl, toEl, frameCount) {
    if (scopeSel.value !== 'range') return null;
    const total = Math.max(1, Number(frameCount) || 1);
    const a = Number(fromEl.value);
    const b = Number(toEl.value);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > total || a > b) {
        return t('shp_dlg_err_range', { max: total });
    }
    return null;
}

function _sdlgRenderColorKeyHtml(idPrefix) {
    const opts = _SDLG_COLOR_KEY_MODES.map(
        (m) => `<option value="${m.id}" ${m.id === 'none' ? 'selected' : ''}>${escapeHtml(t(m.key))}</option>`
    ).join('');
    return `
        <div class="form-row">
            <label class="form-label" for="${idPrefix}CkMode">${escapeHtml(t('shp_dlg_color_key_label'))}</label>
            <div class="form-control shp-dlg-color-row">
                <select id="${idPrefix}CkMode" class="select-dark" style="flex:1;" data-tooltip="${escapeHtml(t('tt_shp_dlg_color_key'))}">${opts}</select>
                <input type="color" id="${idPrefix}CkColor" class="shp-dlg-color-input" value="#ff00ff" style="display:none;" data-tooltip="${escapeHtml(t('tt_shp_dlg_color_key_pick'))}">
            </div>
        </div>
        <div class="form-row" id="${idPrefix}CkTolRow" style="display:none;">
            <label class="form-label" for="${idPrefix}CkTol">${escapeHtml(t('shp_dlg_ck_tol_label'))}</label>
            <div class="form-control vid-slider-row">
                <input type="range" id="${idPrefix}CkTol" class="vid-range-slider" min="0" max="128" step="1" value="8" data-tooltip="${escapeHtml(t('tt_shp_dlg_ck_tol'))}">
                <span id="${idPrefix}CkTolVal" class="vid-slider-badge">8</span>
            </div>
        </div>
    `;
}

function _sdlgBindColorKey(dialog, idPrefix) {
    const modeSel = dialog.querySelector(`#${idPrefix}CkMode`);
    const colorInput = dialog.querySelector(`#${idPrefix}CkColor`);
    const tolRow = dialog.querySelector(`#${idPrefix}CkTolRow`);
    const tolInput = dialog.querySelector(`#${idPrefix}CkTol`);
    const tolVal = dialog.querySelector(`#${idPrefix}CkTolVal`);

    const sync = () => {
        const mode = modeSel.value;
        colorInput.style.display = mode === 'custom' ? 'inline-block' : 'none';
        tolRow.style.display = (mode === 'none' || mode === 'paletteZero') ? 'none' : 'flex';
        tolVal.textContent = String(Math.max(0, Math.min(255, Math.round(Number(tolInput.value) || 0))));
    };

    modeSel.addEventListener('change', sync);
    tolInput.addEventListener('input', sync);
    sync();

    return () => {
        const kind = modeSel.value || 'none';
        const tolerance = Math.max(0, Math.min(255, Math.round(Number(tolInput.value) || 0)));
        const colorKey = kind === 'custom'
            ? { kind: 'custom', rgb: _sdlgHexToRgb(colorInput.value) }
            : { kind };
        return { colorKey, colorKeyTolerance: tolerance };
    };
}

function _sdlgIsScaleFit(fitMode) {
    return fitMode === 'scaleToFit' || fitMode === 'scaleStretch';
}

function _sdlgRenderFilePreviewList(names, maxShow = 10) {
    const shown = names.slice(0, maxShow);
    const rows = shown.map((n) => `<div class="dialog-preview-row"><span class="new-name">${escapeHtml(n)}</span></div>`).join('');
    const extra = names.length > shown.length
        ? `<div class="dialog-preview-row"><em>${escapeHtml(t('dlg_preview_more', { count: names.length - shown.length }))}</em></div>`
        : '';
    return `<div class="dialog-preview-list" style="max-height:105px;">${rows}${extra}</div>`;
}

function _sdlgFormatSequenceBadge(seq) {
    if (!seq || !Array.isArray(seq.names) || seq.names.length <= 1) return '';
    const start = _sdlgPad4(seq.startNumber ?? 0);
    const end = _sdlgPad4(seq.endNumber ?? (seq.names.length - 1));
    return t('shp_dlg_seq_badge', { count: seq.names.length, start, end });
}

/* ==========================================================================
   EXPORT SHP FRAMES (0000 SEQUENCE) DIALOG
   ========================================================================== */

export function showExportShpFramesDialog({
    info = null,
    currentFrame = 0,
    selectedFrames = [],
    baseName = 'sprite',
    defaultDestLocation = null,
    partnerLocation = null,
    hasRemap = false
} = {}) {
    const frameCount = Math.max(1, Number(info && info.frameCount) || 1);
    const selList = _sdlgNormalizeSelected(selectedFrames, frameCount);
    const defaultScope = selList.length > 1 ? 'selected' : (frameCount === 1 ? 'current' : 'all');
    const canShadow = frameCount >= 2 && (frameCount % 2 === 0);
    const safeBase = String(baseName || 'sprite').trim() || 'sprite';
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _sdlgSafeDest(defaultDestLocation);
    const safePartner = _sdlgSafeDest(partnerLocation);

    const pref = getDialogPref('shpExportFrames', {
        separator: ' ',
        format: 'png',
        shadowMode: 'normal',
        indexed: true,
        transparentZero: true,
        conflictPolicy: 'rename'
    });
    const initFmt = _SDLG_IMAGE_FORMATS.some((f) => f.id === pref.format) ? pref.format : 'png';
    const initSep = (pref.separator === ' ' || pref.separator === '_' || pref.separator === '-' || pref.separator === '')
        ? pref.separator
        : ' ';

    const fmtOpts = _SDLG_IMAGE_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === initFmt ? 'selected' : ''}>${escapeHtml(f.label)}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_exp_frames_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${_sdlgRenderScopeHtml('sdlgEf', frameCount, currentFrame, selList, defaultScope)}
            <div class="shp-dlg-card">
                <div class="shp-dlg-grid-3">
                    <div class="form-field-stack">
                        <label for="sdlgEfBase">${escapeHtml(t('shp_dlg_base_name'))}</label>
                        <input type="text" id="sdlgEfBase" class="input-dark mono" value="${escapeHtml(safeBase)}" autocomplete="off" spellcheck="false" data-tooltip="${escapeHtml(t('tt_shp_dlg_base_name'))}">
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgEfSep">${escapeHtml(t('shp_dlg_separator'))}</label>
                        <select id="sdlgEfSep" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_separator'))}">
                            <option value=" " ${initSep === ' ' ? 'selected' : ''}>${escapeHtml(t('shp_sep_space'))}</option>
                            <option value="_" ${initSep === '_' ? 'selected' : ''}>${escapeHtml(t('shp_sep_underscore'))}</option>
                            <option value="-" ${initSep === '-' ? 'selected' : ''}>${escapeHtml(t('shp_sep_hyphen'))}</option>
                            <option value="" ${initSep === '' ? 'selected' : ''}>${escapeHtml(t('shp_sep_none'))}</option>
                        </select>
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgEfFmt">${escapeHtml(t('dlg_conv_img_out_fmt'))}</label>
                        <select id="sdlgEfFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_out_fmt'))}">${fmtOpts}</select>
                    </div>
                </div>
                <div class="dialog-path-pill" id="sdlgEfPreview"></div>
            </div>
            <div class="shp-dlg-card">
                <div class="form-row">
                    <label class="form-label" for="sdlgEfShadow">${escapeHtml(t('shp_dlg_shadow_mode'))}</label>
                    <div class="form-control">
                        <select id="sdlgEfShadow" class="select-dark" ${canShadow ? '' : 'disabled'} data-tooltip="${escapeHtml(t('tt_shp_dlg_shadow_mode'))}">${_sdlgRenderShadowOptions(pref.shadowMode)}</select>
                    </div>
                </div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_indexed'))}">
                    <input type="checkbox" id="sdlgEfIndexed" ${pref.indexed ? 'checked' : ''}>
                    <span>${escapeHtml(t('shp_dlg_indexed_8bit'))}</span>
                </label>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_transp_zero'))}">
                    <input type="checkbox" id="sdlgEfTransp" ${pref.transparentZero ? 'checked' : ''}>
                    <span>${escapeHtml(t('dlg_ext_pal_idx0'))}</span>
                </label>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_apply_remap'))}">
                    <input type="checkbox" id="sdlgEfRemap" ${hasRemap ? 'checked' : ''}>
                    <span>${escapeHtml(t('shp_dlg_apply_remap'))}</span>
                </label>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('sdlgEf', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="sdlgEfConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="sdlgEfConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_sdlgRenderConflictOptions(pref.conflictPolicy)}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="sdlgEfErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_exp_frames_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const scopeSel = dialog.querySelector('#sdlgEfScope');
        const rangeWrap = dialog.querySelector('#sdlgEfRangeWrap');
        const rangeFrom = dialog.querySelector('#sdlgEfRangeFrom');
        const rangeTo = dialog.querySelector('#sdlgEfRangeTo');
        const baseInput = dialog.querySelector('#sdlgEfBase');
        const sepSel = dialog.querySelector('#sdlgEfSep');
        const fmtSel = dialog.querySelector('#sdlgEfFmt');
        const previewEl = dialog.querySelector('#sdlgEfPreview');
        const shadowSel = dialog.querySelector('#sdlgEfShadow');
        const indexedChk = dialog.querySelector('#sdlgEfIndexed');
        const transpChk = dialog.querySelector('#sdlgEfTransp');
        const remapChk = dialog.querySelector('#sdlgEfRemap');
        const conflictSel = dialog.querySelector('#sdlgEfConflict');
        const errEl = dialog.querySelector('#sdlgEfErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let getDest = () => safeDest;

        const updatePreview = () => {
            const stem = String(baseInput.value || '').trim() || safeBase;
            const sep = sepSel.value;
            const ext = `.${fmtSel.value}`;
            const indices = _sdlgResolveFrameIndices(scopeSel.value, currentFrame, selList, rangeFrom.value, rangeTo.value, frameCount);
            if (indices.length <= 1) {
                const idx = indices[0] ?? 0;
                previewEl.textContent = `${stem}${sep}${_sdlgPad4(idx)}${ext}`;
            } else {
                previewEl.textContent = `${stem}${sep}${_sdlgPad4(indices[0])}${ext} … ${stem}${sep}${_sdlgPad4(indices[indices.length - 1])}${ext} (${indices.length})`;
            }
        };

        const syncFormat = () => {
            if (fmtSel.value === 'pcx') {
                indexedChk.checked = true;
                indexedChk.disabled = true;
            } else {
                indexedChk.disabled = false;
            }
            updatePreview();
        };

        const validate = () => {
            rangeWrap.style.display = scopeSel.value === 'range' ? 'flex' : 'none';
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const rangeErr = _sdlgValidateScopeRange(scopeSel, rangeFrom, rangeTo, frameCount);
            if (rangeErr) {
                errEl.textContent = rangeErr;
                btnOk.disabled = true;
                return false;
            }
            const dest = getDest();
            const nameErr = _dlgValidateFileName(baseInput.value, { isMixEntry: isMixLocation(dest) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            updatePreview();
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'sdlgEf', safeDest, safePartner, validate);
        }

        [scopeSel, rangeFrom, rangeTo, baseInput, sepSel].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });
        fmtSel.addEventListener('change', () => {
            syncFormat();
            validate();
        });

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            const scope = scopeSel.value;
            const rf = Number(rangeFrom.value) || 1;
            const rt = Number(rangeTo.value) || frameCount;
            saveDialogPref('shpExportFrames', {
                separator: sepSel.value,
                format: fmtSel.value,
                shadowMode: canShadow ? shadowSel.value : pref.shadowMode,
                indexed: !!indexedChk.checked,
                transparentZero: !!transpChk.checked,
                conflictPolicy: conflictSel.value
            });
            finish({
                scope,
                frameIndices: _sdlgResolveFrameIndices(scope, currentFrame, selList, rf, rt, frameCount),
                rangeFrom: rf,
                rangeTo: rt,
                baseName: baseInput.value.trim(),
                format: fmtSel.value,
                separator: sepSel.value,
                indexed: !!indexedChk.checked,
                transparentZero: !!transpChk.checked,
                shadowMode: canShadow ? shadowSel.value : 'normal',
                applyRemap: !!remapChk.checked,
                conflictPolicy: conflictSel.value,
                destLocation: getDest()
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        syncFormat();
        requestAnimationFrame(() => {
            baseInput.focus();
            baseInput.select();
            validate();
        });
    });
}

/* ==========================================================================
   EXPORT SHP SPRITE SHEET DIALOG
   ========================================================================== */

export function showExportShpSpriteSheetDialog({
    info = null,
    currentFrame = 0,
    selectedFrames = [],
    defaultFileName = 'sprite_sheet.png',
    defaultDestLocation = null,
    partnerLocation = null,
    hasRemap = false
} = {}) {
    const frameCount = Math.max(1, Number(info && info.frameCount) || 1);
    const selList = _sdlgNormalizeSelected(selectedFrames, frameCount);
    const defaultScope = selList.length > 1 ? 'selected' : 'all';
    const defaultCols = Math.min(8, Math.max(1, Math.ceil(Math.sqrt(selList.length > 1 ? selList.length : frameCount))));
    const canShadow = frameCount >= 2 && (frameCount % 2 === 0);
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _sdlgSafeDest(defaultDestLocation);
    const safePartner = _sdlgSafeDest(partnerLocation);

    const pref = getDialogPref('shpExportSheet', {
        layout: 'grid',
        padding: 0,
        format: 'png',
        shadowMode: 'normal',
        indexed: false,
        transparentZero: true,
        conflictPolicy: 'rename'
    });
    const initFmt = _SDLG_IMAGE_FORMATS.some((f) => f.id === pref.format) ? pref.format : 'png';
    const initLayout = (pref.layout === 'horizontal' || pref.layout === 'vertical') ? pref.layout : 'grid';
    const initPad = Math.max(0, Math.min(128, Math.floor(Number(pref.padding) || 0)));

    const fmtOpts = _SDLG_IMAGE_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === initFmt ? 'selected' : ''}>${escapeHtml(f.label)}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_exp_sheet_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${_sdlgRenderScopeHtml('sdlgEs', frameCount, currentFrame, selList, defaultScope)}
            <div class="shp-dlg-card">
                <div class="shp-dlg-grid-3">
                    <div class="form-field-stack">
                        <label for="sdlgEsLayout">${escapeHtml(t('shp_dlg_sheet_layout'))}</label>
                        <select id="sdlgEsLayout" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_sheet_layout'))}">
                            <option value="grid" ${initLayout === 'grid' ? 'selected' : ''}>${escapeHtml(t('shp_layout_grid'))}</option>
                            <option value="horizontal" ${initLayout === 'horizontal' ? 'selected' : ''}>${escapeHtml(t('shp_layout_horizontal'))}</option>
                            <option value="vertical" ${initLayout === 'vertical' ? 'selected' : ''}>${escapeHtml(t('shp_layout_vertical'))}</option>
                        </select>
                    </div>
                    <div class="form-field-stack" id="sdlgEsColsWrap">
                        <label for="sdlgEsCols">${escapeHtml(t('shp_dlg_columns'))}</label>
                        <input type="number" id="sdlgEsCols" class="input-dark mono" min="1" max="1024" value="${defaultCols}" data-tooltip="${escapeHtml(t('tt_shp_dlg_columns'))}">
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgEsPad">${escapeHtml(t('shp_dlg_padding'))}</label>
                        <input type="number" id="sdlgEsPad" class="input-dark mono" min="0" max="128" value="${initPad}" data-tooltip="${escapeHtml(t('tt_shp_dlg_padding'))}">
                    </div>
                </div>
                <div class="shp-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="sdlgEsFmt">${escapeHtml(t('dlg_conv_img_out_fmt'))}</label>
                        <select id="sdlgEsFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_out_fmt'))}">${fmtOpts}</select>
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgEsShadow">${escapeHtml(t('shp_dlg_shadow_mode'))}</label>
                        <select id="sdlgEsShadow" class="select-dark" ${canShadow ? '' : 'disabled'} data-tooltip="${escapeHtml(t('tt_shp_dlg_shadow_mode'))}">${_sdlgRenderShadowOptions(pref.shadowMode)}</select>
                    </div>
                </div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_indexed'))}">
                    <input type="checkbox" id="sdlgEsIndexed" ${pref.indexed ? 'checked' : ''}>
                    <span>${escapeHtml(t('shp_dlg_indexed_8bit'))}</span>
                </label>
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_transp_zero'))}">
                        <input type="checkbox" id="sdlgEsTransp" ${pref.transparentZero ? 'checked' : ''}>
                        <span>${escapeHtml(t('dlg_ext_pal_idx0'))}</span>
                    </label>
                    <div class="shp-dlg-color-row" id="sdlgEsBgWrap" style="margin-left:auto; display:none;">
                        <label for="sdlgEsBgColor" style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(t('shp_dlg_bg_color'))}</label>
                        <input type="color" id="sdlgEsBgColor" class="shp-dlg-color-input" value="#000000" data-tooltip="${escapeHtml(t('tt_shp_dlg_bg_color'))}">
                    </div>
                </div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_apply_remap'))}">
                    <input type="checkbox" id="sdlgEsRemap" ${hasRemap ? 'checked' : ''}>
                    <span>${escapeHtml(t('shp_dlg_apply_remap'))}</span>
                </label>
            </div>
            <div class="form-row">
                <label class="form-label" for="sdlgEsName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="sdlgEsName" class="input-dark mono" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('sdlgEs', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="sdlgEsConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="sdlgEsConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_sdlgRenderConflictOptions(pref.conflictPolicy)}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="sdlgEsErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_exp_sheet_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const scopeSel = dialog.querySelector('#sdlgEsScope');
        const rangeWrap = dialog.querySelector('#sdlgEsRangeWrap');
        const rangeFrom = dialog.querySelector('#sdlgEsRangeFrom');
        const rangeTo = dialog.querySelector('#sdlgEsRangeTo');
        const layoutSel = dialog.querySelector('#sdlgEsLayout');
        const colsInput = dialog.querySelector('#sdlgEsCols');
        const padInput = dialog.querySelector('#sdlgEsPad');
        const fmtSel = dialog.querySelector('#sdlgEsFmt');
        const shadowSel = dialog.querySelector('#sdlgEsShadow');
        const indexedChk = dialog.querySelector('#sdlgEsIndexed');
        const transpChk = dialog.querySelector('#sdlgEsTransp');
        const bgWrap = dialog.querySelector('#sdlgEsBgWrap');
        const bgColor = dialog.querySelector('#sdlgEsBgColor');
        const remapChk = dialog.querySelector('#sdlgEsRemap');
        const nameInput = dialog.querySelector('#sdlgEsName');
        const conflictSel = dialog.querySelector('#sdlgEsConflict');
        const errEl = dialog.querySelector('#sdlgEsErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let getDest = () => safeDest;

        const syncUi = () => {
            colsInput.disabled = layoutSel.value !== 'grid';
            bgWrap.style.display = transpChk.checked ? 'none' : 'flex';
            if (fmtSel.value === 'pcx') {
                indexedChk.checked = true;
                indexedChk.disabled = true;
            } else {
                indexedChk.disabled = false;
            }
        };

        const validate = () => {
            rangeWrap.style.display = scopeSel.value === 'range' ? 'flex' : 'none';
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const rangeErr = _sdlgValidateScopeRange(scopeSel, rangeFrom, rangeTo, frameCount);
            if (rangeErr) {
                errEl.textContent = rangeErr;
                btnOk.disabled = true;
                return false;
            }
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
            getDest = _dlgBindDestPicker(dialog, 'sdlgEs', safeDest, safePartner, validate);
        }

        fmtSel.addEventListener('change', () => {
            nameInput.value = _sdlgSwapExt(nameInput.value, `.${fmtSel.value}`);
            syncUi();
            validate();
        });
        layoutSel.addEventListener('change', () => {
            syncUi();
            validate();
        });
        transpChk.addEventListener('change', syncUi);
        [scopeSel, rangeFrom, rangeTo, colsInput, padInput, nameInput].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            const scope = scopeSel.value;
            const rf = Number(rangeFrom.value) || 1;
            const rt = Number(rangeTo.value) || frameCount;
            const fmt = fmtSel.value;
            const rgb = _sdlgHexToRgb(bgColor.value);
            const transparentZero = !!transpChk.checked;
            saveDialogPref('shpExportSheet', {
                layout: layoutSel.value,
                padding: Math.max(0, Math.min(128, Math.floor(Number(padInput.value) || 0))),
                format: fmt,
                shadowMode: canShadow ? shadowSel.value : pref.shadowMode,
                indexed: !!indexedChk.checked,
                transparentZero,
                conflictPolicy: conflictSel.value
            });
            finish({
                scope,
                frameIndices: _sdlgResolveFrameIndices(scope, currentFrame, selList, rf, rt, frameCount),
                rangeFrom: rf,
                rangeTo: rt,
                format: fmt,
                layout: layoutSel.value,
                columns: Math.max(1, Math.min(1024, Math.floor(Number(colsInput.value) || 8))),
                padding: Math.max(0, Math.min(128, Math.floor(Number(padInput.value) || 0))),
                indexed: !!indexedChk.checked,
                transparentZero,
                bgColorHex: bgColor.value || '#000000',
                bgRgba: transparentZero ? [0, 0, 0, 0] : [rgb[0], rgb[1], rgb[2], 255],
                shadowMode: canShadow ? shadowSel.value : 'normal',
                applyRemap: !!remapChk.checked,
                fileName: _sdlgEnsureExt(nameInput.value, `.${fmt}`),
                conflictPolicy: conflictSel.value,
                destLocation: getDest()
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        syncUi();
        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   EXPORT SHP ANIMATED / SINGLE-FRAME GIF89a DIALOG
   ========================================================================== */

export function showExportShpGifDialog({
    info = null,
    currentFrame = 0,
    selectedFrames = [],
    defaultFileName = 'sprite.gif',
    defaultFps = 15,
    defaultDestLocation = null,
    partnerLocation = null,
    hasRemap = false
} = {}) {
    const frameCount = Math.max(1, Number(info && info.frameCount) || 1);
    const selList = _sdlgNormalizeSelected(selectedFrames, frameCount);
    const defaultScope = selList.length >= 1 && selList.length < frameCount ? 'selected' : (frameCount === 1 ? 'current' : 'all');
    const canShadow = frameCount >= 2 && (frameCount % 2 === 0);
    const initFps = SHP_FPS_PRESETS.includes(Number(defaultFps)) ? Number(defaultFps) : 15;
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _sdlgSafeDest(defaultDestLocation);
    const safePartner = _sdlgSafeDest(partnerLocation);

    const fpsOpts = SHP_FPS_PRESETS.map(
        (f) => `<option value="${f}" ${f === initFps ? 'selected' : ''}>${f} fps</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_exp_gif_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${_sdlgRenderScopeHtml('sdlgEg', frameCount, currentFrame, selList, defaultScope)}
            <div class="dialog-info-box" id="sdlgEgSingleNote" style="display:none;">${escapeHtml(t('shp_dlg_gif_single_note'))}</div>
            <div class="shp-dlg-card">
                <div class="shp-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="sdlgEgFps">${escapeHtml(t('shp_dlg_gif_fps'))}</label>
                        <select id="sdlgEgFps" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_fps'))}">${fpsOpts}</select>
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgEgShadow">${escapeHtml(t('shp_dlg_shadow_mode'))}</label>
                        <select id="sdlgEgShadow" class="select-dark" ${canShadow ? '' : 'disabled'} data-tooltip="${escapeHtml(t('tt_shp_dlg_shadow_mode'))}">${_sdlgRenderShadowOptions('normal')}</select>
                    </div>
                </div>
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_loop'))}">
                        <input type="checkbox" id="sdlgEgLoopInf" checked>
                        <span>${escapeHtml(t('shp_dlg_gif_loop_inf'))}</span>
                    </label>
                    <div class="shp-dlg-inline" id="sdlgEgLoopCustomWrap" style="margin-left:auto; display:none;">
                        <label for="sdlgEgLoopCount" style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(t('shp_dlg_gif_loop_count'))}</label>
                        <input type="number" id="sdlgEgLoopCount" class="input-dark mono" style="width:82px;" min="0" max="65535" value="1" placeholder="0" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_loop_count'))}">
                    </div>
                </div>
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_gif_transp'))}">
                        <input type="checkbox" id="sdlgEgTransp" checked>
                        <span>${escapeHtml(t('shp_dlg_gif_transp_bg'))}</span>
                    </label>
                    <div class="shp-dlg-color-row" id="sdlgEgBgWrap" style="margin-left:auto; display:none;">
                        <label for="sdlgEgBgColor" style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(t('shp_dlg_bg_color'))}</label>
                        <input type="color" id="sdlgEgBgColor" class="shp-dlg-color-input" value="#000000" data-tooltip="${escapeHtml(t('tt_shp_dlg_bg_color'))}">
                    </div>
                </div>
                <div class="dlg-checkbox-hint" id="sdlgEgShadowHint" style="display:none;"></div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_apply_remap'))}">
                    <input type="checkbox" id="sdlgEgRemap" ${hasRemap ? 'checked' : ''}>
                    <span>${escapeHtml(t('shp_dlg_apply_remap'))}</span>
                </label>
            </div>
            <div class="form-row">
                <label class="form-label" for="sdlgEgName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="sdlgEgName" class="input-dark mono" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('sdlgEg', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="sdlgEgConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="sdlgEgConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_sdlgRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="sdlgEgErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_exp_gif_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const scopeSel = dialog.querySelector('#sdlgEgScope');
        const rangeWrap = dialog.querySelector('#sdlgEgRangeWrap');
        const rangeFrom = dialog.querySelector('#sdlgEgRangeFrom');
        const rangeTo = dialog.querySelector('#sdlgEgRangeTo');
        const singleNote = dialog.querySelector('#sdlgEgSingleNote');
        const fpsSel = dialog.querySelector('#sdlgEgFps');
        const shadowSel = dialog.querySelector('#sdlgEgShadow');
        const loopInfChk = dialog.querySelector('#sdlgEgLoopInf');
        const loopCustomWrap = dialog.querySelector('#sdlgEgLoopCustomWrap');
        const loopCountInput = dialog.querySelector('#sdlgEgLoopCount');
        const transpChk = dialog.querySelector('#sdlgEgTransp');
        const bgWrap = dialog.querySelector('#sdlgEgBgWrap');
        const bgColor = dialog.querySelector('#sdlgEgBgColor');
        const shadowHint = dialog.querySelector('#sdlgEgShadowHint');
        const remapChk = dialog.querySelector('#sdlgEgRemap');
        const nameInput = dialog.querySelector('#sdlgEgName');
        const conflictSel = dialog.querySelector('#sdlgEgConflict');
        const errEl = dialog.querySelector('#sdlgEgErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let getDest = () => safeDest;

        const syncUi = () => {
            loopCustomWrap.style.display = loopInfChk.checked ? 'none' : 'flex';
            bgWrap.style.display = transpChk.checked ? 'none' : 'flex';
            const isComp = canShadow && shadowSel.value === 'composite';
            if (isComp) {
                shadowHint.style.display = 'block';
                shadowHint.textContent = transpChk.checked
                    ? t('shp_dlg_gif_shadow_dither_hint')
                    : t('shp_dlg_gif_shadow_blend_hint');
            } else {
                shadowHint.style.display = 'none';
            }
            const indices = _sdlgResolveFrameIndices(scopeSel.value, currentFrame, selList, rangeFrom.value, rangeTo.value, frameCount);
            singleNote.style.display = indices.length === 1 ? 'block' : 'none';
        };

        const validate = () => {
            rangeWrap.style.display = scopeSel.value === 'range' ? 'flex' : 'none';
            syncUi();
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const rangeErr = _sdlgValidateScopeRange(scopeSel, rangeFrom, rangeTo, frameCount);
            if (rangeErr) {
                errEl.textContent = rangeErr;
                btnOk.disabled = true;
                return false;
            }
            if (!loopInfChk.checked) {
                const lcRaw = String(loopCountInput.value || '').trim();
                if (lcRaw !== '') {
                    const lc = Number(lcRaw);
                    if (!Number.isInteger(lc) || lc < 0 || lc > 65535) {
                        errEl.textContent = t('shp_dlg_err_loop_count');
                        btnOk.disabled = true;
                        return false;
                    }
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
            getDest = _dlgBindDestPicker(dialog, 'sdlgEg', safeDest, safePartner, validate);
        }

        [scopeSel, rangeFrom, rangeTo, loopInfChk, loopCountInput, transpChk, shadowSel, nameInput].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            const scope = scopeSel.value;
            const rf = Number(rangeFrom.value) || 1;
            const rt = Number(rangeTo.value) || frameCount;
            const loopInfinite = !!loopInfChk.checked;
            let loopCount = 0;
            if (!loopInfinite) {
                const raw = String(loopCountInput.value || '').trim();
                const parsed = raw === '' ? 0 : Math.floor(Number(raw) || 0);
                loopCount = parsed > 0 ? parsed : null;
            }
            finish({
                scope,
                frameIndices: _sdlgResolveFrameIndices(scope, currentFrame, selList, rf, rt, frameCount),
                rangeFrom: rf,
                rangeTo: rt,
                fps: Math.max(1, Math.min(60, Number(fpsSel.value) || 15)),
                loopInfinite,
                loopCount,
                shadowMode: canShadow ? shadowSel.value : 'normal',
                transparentBg: !!transpChk.checked,
                bgColorHex: bgColor.value || '#000000',
                bgRgb: _sdlgHexToRgb(bgColor.value),
                applyRemap: !!remapChk.checked,
                fileName: _sdlgEnsureExt(nameInput.value, '.gif'),
                conflictPolicy: conflictSel.value,
                destLocation: getDest()
            });
        });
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
   CREATE / CONVERT IMAGES TO SHP DIALOG
   ========================================================================== */

export function showCreateShpDialog({
    sources = [],
    detectedSequence = null,
    palettes = [],
    activePaletteId = null,
    defaultFileName = 'new.shp',
    defaultFormat = 'ts',
    allowSpriteSheet = false,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const srcNames = Array.isArray(sources)
        ? sources.map((s) => (typeof s === 'string' ? s : (s && (s.name || s.entryName || String(s.path || '').split(/[\\/]/).pop()) || ''))).filter(Boolean)
        : [];
    const hasSeq = !!(detectedSequence && Array.isArray(detectedSequence.names) && detectedSequence.names.length > 1);
    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _sdlgSafeDest(defaultDestLocation);
    const safePartner = _sdlgSafeDest(partnerLocation);

    const seqHtml = hasSeq ? `
        <div class="shp-dlg-card">
            <div class="shp-dlg-inline">
                <span class="shp-dlg-seq-badge">${escapeHtml(_sdlgFormatSequenceBadge(detectedSequence))}</span>
            </div>
            <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_use_seq'))}">
                <input type="checkbox" id="sdlgCrUseSeq" checked>
                <span>${escapeHtml(t('shp_dlg_use_seq', { count: detectedSequence.names.length }))}</span>
            </label>
        </div>
    ` : '';

    const sourceInfoHtml = srcNames.length === 1 && !hasSeq
        ? `<div class="dialog-info-box">${t('dlg_conv_pal_source_html', { name: escapeHtml(srcNames[0]) })}</div>`
        : (srcNames.length > 1
            ? `<div class="dialog-info-box">${t('shp_dlg_create_count_html', { count: srcNames.length })}</div>${_sdlgRenderFilePreviewList(srcNames, 8)}`
            : '');

    const sheetHtml = allowSpriteSheet ? `
        <div class="shp-dlg-card" id="sdlgCrSheetCard">
            <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_slice_sheet'))}">
                <input type="checkbox" id="sdlgCrUseSheet">
                <span>${escapeHtml(t('shp_dlg_slice_sheet'))}</span>
            </label>
            <div id="sdlgCrSheetFields" style="display:none; flex-direction:column; gap:8px;">
                <div class="form-row">
                    <label class="form-label" for="sdlgCrSheetMode">${escapeHtml(t('shp_dlg_slice_mode'))}</label>
                    <div class="form-control">
                        <select id="sdlgCrSheetMode" class="select-dark">
                            <option value="tileSize" selected>${escapeHtml(t('shp_slice_tile_size'))}</option>
                            <option value="grid">${escapeHtml(t('shp_slice_grid'))}</option>
                        </select>
                    </div>
                </div>
                <div class="shp-dlg-grid-2" id="sdlgCrTileRow">
                    <div class="form-field-stack">
                        <label for="sdlgCrTileW">${escapeHtml(t('shp_dlg_tile_w'))}</label>
                        <input type="number" id="sdlgCrTileW" class="input-dark mono" min="1" max="4096" value="32">
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgCrTileH">${escapeHtml(t('shp_dlg_tile_h'))}</label>
                        <input type="number" id="sdlgCrTileH" class="input-dark mono" min="1" max="4096" value="32">
                    </div>
                </div>
                <div class="shp-dlg-grid-2" id="sdlgCrGridRow" style="display:none;">
                    <div class="form-field-stack">
                        <label for="sdlgCrGridCols">${escapeHtml(t('shp_dlg_columns'))}</label>
                        <input type="number" id="sdlgCrGridCols" class="input-dark mono" min="1" max="512" value="4">
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgCrGridRows">${escapeHtml(t('shp_dlg_rows'))}</label>
                        <input type="number" id="sdlgCrGridRows" class="input-dark mono" min="1" max="512" value="1">
                    </div>
                </div>
                <div class="shp-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="sdlgCrSheetPad">${escapeHtml(t('shp_dlg_padding'))}</label>
                        <input type="number" id="sdlgCrSheetPad" class="input-dark mono" min="0" max="128" value="0">
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgCrSheetMax">${escapeHtml(t('shp_dlg_max_frames'))}</label>
                        <input type="number" id="sdlgCrSheetMax" class="input-dark mono" min="1" max="65535" placeholder="${escapeHtml(t('shp_dlg_all_placeholder'))}">
                    </div>
                </div>
            </div>
        </div>
    ` : '';

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_create_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${sourceInfoHtml}
            ${seqHtml}
            ${sheetHtml}
            <div class="shp-dlg-card">
                <div class="shp-dlg-section-title">${escapeHtml(t('shp_dlg_sec_format'))}</div>
                <div class="form-row">
                    <label class="form-label" for="sdlgCrFmt">${escapeHtml(t('shp_dlg_output_fmt'))}</label>
                    <div class="form-control">
                        <select id="sdlgCrFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_shp_fmt'))}">${_sdlgRenderShpFormatOptions(defaultFormat)}</select>
                    </div>
                </div>
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_compress'))}">
                        <input type="checkbox" id="sdlgCrComp" checked>
                        <span>${escapeHtml(t('shp_dlg_use_compression'))}</span>
                    </label>
                    <label class="checkbox-row" id="sdlgCrTrimRow" data-tooltip="${escapeHtml(t('tt_shp_dlg_auto_trim'))}">
                        <input type="checkbox" id="sdlgCrTrim" checked>
                        <span>${escapeHtml(t('shp_dlg_auto_trim'))}</span>
                    </label>
                    <label class="checkbox-row" id="sdlgCrRadarRow" data-tooltip="${escapeHtml(t('tt_shp_dlg_auto_radar'))}">
                        <input type="checkbox" id="sdlgCrRadar" checked>
                        <span>${escapeHtml(t('shp_dlg_auto_radar'))}</span>
                    </label>
                </div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_append_shadows'))}">
                    <input type="checkbox" id="sdlgCrShadows">
                    <span>${escapeHtml(t('shp_dlg_append_shadows'))}</span>
                </label>
            </div>
            <div class="shp-dlg-card">
                <div class="shp-dlg-section-title">${escapeHtml(t('shp_dlg_sec_palette'))}</div>
                <div class="form-row">
                    <label class="form-label" for="sdlgCrPal">${escapeHtml(t('shp_dlg_palette_label'))}</label>
                    <div class="form-control">
                        ${_dlgRenderPalettePickerHtml({
                            id: 'sdlgCrPal',
                            dataAttr: 'data-sdlg-cr-pal-bar',
                            showBrowse: true,
                            tooltip: t('tt_shp_dlg_palette'),
                            initialName: t('dlg_conv_img_pal_active')
                        })}
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="sdlgCrApply">${escapeHtml(t('dlg_conv_img_mode'))}</label>
                    <div class="form-control">
                        <select id="sdlgCrApply" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_apply_mode'))}">${_sdlgRenderApplyModeOptions('perceptualRedmean', false)}</select>
                    </div>
                </div>
                <div class="shp-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="sdlgCrFit">${escapeHtml(t('shp_dlg_fit_mode'))}</label>
                        <select id="sdlgCrFit" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_fit_mode'))}">${_sdlgRenderFitOptions('center')}</select>
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgCrAlg">${escapeHtml(t('shp_dlg_resize_alg'))}</label>
                        <select id="sdlgCrAlg" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_resize_alg'))}">${_sdlgRenderResizeAlgOptions('nearest')}</select>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="sdlgCrAlpha">${escapeHtml(t('shp_dlg_alpha_thresh'))}</label>
                    <div class="form-control vid-slider-row">
                        <input type="range" id="sdlgCrAlpha" class="vid-range-slider" min="0" max="255" step="1" value="128" data-tooltip="${escapeHtml(t('tt_shp_dlg_alpha_thresh'))}">
                        <span id="sdlgCrAlphaVal" class="vid-slider-badge">128</span>
                    </div>
                </div>
                ${_sdlgRenderColorKeyHtml('sdlgCr')}
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_protect_remap'))}">
                    <input type="checkbox" id="sdlgCrProtectRemap" checked>
                    <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
                </label>
            </div>
            <div class="form-row">
                <label class="form-label" for="sdlgCrName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="sdlgCrName" class="input-dark mono" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('sdlgCr', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="sdlgCrConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="sdlgCrConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_sdlgRenderConflictOptions('rename')}</select>
                </div>
            </div>
            <div class="dialog-error-msg" id="sdlgCrErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_create_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const useSeqChk = dialog.querySelector('#sdlgCrUseSeq');
        const sheetCard = dialog.querySelector('#sdlgCrSheetCard');
        const useSheetChk = dialog.querySelector('#sdlgCrUseSheet');
        const sheetFields = dialog.querySelector('#sdlgCrSheetFields');
        const sheetMode = dialog.querySelector('#sdlgCrSheetMode');
        const tileRow = dialog.querySelector('#sdlgCrTileRow');
        const gridRow = dialog.querySelector('#sdlgCrGridRow');
        const tileW = dialog.querySelector('#sdlgCrTileW');
        const tileH = dialog.querySelector('#sdlgCrTileH');
        const gridCols = dialog.querySelector('#sdlgCrGridCols');
        const gridRows = dialog.querySelector('#sdlgCrGridRows');
        const sheetPad = dialog.querySelector('#sdlgCrSheetPad');
        const sheetMax = dialog.querySelector('#sdlgCrSheetMax');
        const fmtSel = dialog.querySelector('#sdlgCrFmt');
        const compChk = dialog.querySelector('#sdlgCrComp');
        const trimRow = dialog.querySelector('#sdlgCrTrimRow');
        const trimChk = dialog.querySelector('#sdlgCrTrim');
        const radarRow = dialog.querySelector('#sdlgCrRadarRow');
        const radarChk = dialog.querySelector('#sdlgCrRadar');
        const shadowsChk = dialog.querySelector('#sdlgCrShadows');
        let crPalList = Array.isArray(palettes) ? palettes.slice() : [];
        const crPalPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-sdlg-cr-pal-bar]'),
            getPalettes: () => crPalList,
            setPalettes: (next) => { crPalList = next; },
            initialPalette: _sdlgFindInitialPalette(crPalList, activePaletteId),
            emptyLabel: t('dlg_conv_img_pal_active'),
            defaultTooltip: t('tt_shp_dlg_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null
        });
        const applySel = dialog.querySelector('#sdlgCrApply');
        const fitSel = dialog.querySelector('#sdlgCrFit');
        const algSel = dialog.querySelector('#sdlgCrAlg');
        const alphaSlider = dialog.querySelector('#sdlgCrAlpha');
        const alphaVal = dialog.querySelector('#sdlgCrAlphaVal');
        const protectChk = dialog.querySelector('#sdlgCrProtectRemap');
        const nameInput = dialog.querySelector('#sdlgCrName');
        const conflictSel = dialog.querySelector('#sdlgCrConflict');
        const errEl = dialog.querySelector('#sdlgCrErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const readColorKey = _sdlgBindColorKey(dialog, 'sdlgCr');
        let getDest = () => safeDest;

        const syncUi = () => {
            const isTs = fmtSel.value === 'ts';
            trimChk.disabled = !isTs;
            radarChk.disabled = !isTs;
            trimRow.classList.toggle('disabled', !isTs);
            radarRow.classList.toggle('disabled', !isTs);
            algSel.disabled = !_sdlgIsScaleFit(fitSel.value);
            alphaVal.textContent = String(Math.max(0, Math.min(255, Math.round(Number(alphaSlider.value) || 0))));

            if (sheetCard && useSheetChk && sheetFields) {
                const seqActive = !!(useSeqChk && useSeqChk.checked);
                sheetCard.style.display = seqActive ? 'none' : 'flex';
                const on = !seqActive && useSheetChk.checked;
                sheetFields.style.display = on ? 'flex' : 'none';
                if (sheetMode && tileRow && gridRow) {
                    const byTile = sheetMode.value === 'tileSize';
                    tileRow.style.display = byTile ? 'grid' : 'none';
                    gridRow.style.display = byTile ? 'none' : 'grid';
                }
            }
        };

        const validate = () => {
            syncUi();
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const seqActive = !!(useSeqChk && useSeqChk.checked);
            if (useSheetChk && !seqActive && useSheetChk.checked) {
                if (sheetMode.value === 'tileSize') {
                    const tw = Number(tileW.value);
                    const th = Number(tileH.value);
                    if (!Number.isInteger(tw) || tw < 1 || tw > 4096 || !Number.isInteger(th) || th < 1 || th > 4096) {
                        errEl.textContent = t('shp_dlg_err_dims');
                        btnOk.disabled = true;
                        return false;
                    }
                } else {
                    const gc = Number(gridCols.value);
                    const gr = Number(gridRows.value);
                    if (!Number.isInteger(gc) || gc < 1 || gc > 512 || !Number.isInteger(gr) || gr < 1 || gr > 512) {
                        errEl.textContent = t('shp_dlg_err_columns');
                        btnOk.disabled = true;
                        return false;
                    }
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
            getDest = _dlgBindDestPicker(dialog, 'sdlgCr', safeDest, safePartner, validate);
        }

        [useSeqChk, useSheetChk, sheetMode, tileW, tileH, gridCols, gridRows, sheetPad, sheetMax, fmtSel, fitSel, alphaSlider, nameInput]
            .filter(Boolean)
            .forEach((el) => {
                el.addEventListener('input', validate);
                el.addEventListener('change', validate);
            });

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            const useFullSequence = !!(useSeqChk && useSeqChk.checked);
            let spriteSheet = null;
            if (useSheetChk && !useFullSequence && useSheetChk.checked) {
                const maxRaw = String(sheetMax.value || '').trim();
                const maxNum = maxRaw ? Math.max(1, Math.floor(Number(maxRaw) || 0)) : null;
                spriteSheet = {
                    mode: sheetMode.value,
                    tileWidth: Math.max(1, Math.floor(Number(tileW.value) || 32)),
                    tileHeight: Math.max(1, Math.floor(Number(tileH.value) || 32)),
                    columns: Math.max(1, Math.floor(Number(gridCols.value) || 1)),
                    rows: Math.max(1, Math.floor(Number(gridRows.value) || 1)),
                    padding: Math.max(0, Math.floor(Number(sheetPad.value) || 0)),
                    maxFrames: maxNum
                };
            }
            const isTs = fmtSel.value === 'ts';
            const { colorKey, colorKeyTolerance } = readColorKey();
            finish({
                useFullSequence,
                spriteSheet,
                outputFormat: fmtSel.value,
                useCompression: !!compChk.checked,
                autoTrim: isTs && !!trimChk.checked,
                autoRadar: isTs && !!radarChk.checked,
                paletteId: _sdlgPaletteReturnId(crPalPicker.getPalette(), crPalList),
                paletteSource: crPalPicker.getPalette(),
                applyMode: applySel.value,
                fitMode: fitSel.value,
                resizeAlg: algSel.value,
                targetWidth: null,
                targetHeight: null,
                alphaThreshold: Math.max(0, Math.min(255, Math.round(Number(alphaSlider.value) || 0))),
                colorKey,
                colorKeyTolerance,
                protectRemapBand: !!protectChk.checked,
                appendEmptyShadows: !!shadowsChk.checked,
                fileName: _sdlgEnsureExt(nameInput.value, '.shp'),
                conflictPolicy: conflictSel.value,
                destLocation: getDest()
            });
        });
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
   BATCH CONVERT SHP (TD <-> TS) DIALOG
   ========================================================================== */

export function showBatchConvertShpDialog({
    entries = [],
    palettes = [],
    activePaletteId = null,
    defaultFormat = 'ts',
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const names = Array.isArray(entries)
        ? entries.map((e) => (typeof e === 'string' ? e : (e && e.name) || '')).filter(Boolean)
        : [];
    if (names.length === 0) return Promise.resolve(null);

    const hasDestPicker = !!(defaultDestLocation || partnerLocation);
    const safeDest = _sdlgSafeDest(defaultDestLocation);
    const safePartner = _sdlgSafeDest(partnerLocation);

    const dialog = _dlgMountDialog({
        title: names.length === 1
            ? t('shp_dlg_batch_title_single')
            : t('shp_dlg_batch_title_many', { count: names.length }),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">${t(names.length === 1 ? 'dlg_conv_pal_source_html' : 'shp_dlg_batch_summary_html', { name: escapeHtml(names[0]), count: names.length })}</div>
            ${names.length > 1 ? _sdlgRenderFilePreviewList(names, 10) : ''}
            <div class="shp-dlg-card">
                <div class="form-row">
                    <label class="form-label" for="sdlgBcFmt">${escapeHtml(t('shp_dlg_output_fmt'))}</label>
                    <div class="form-control">
                        <select id="sdlgBcFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_shp_fmt'))}">${_sdlgRenderShpFormatOptions(defaultFormat)}</select>
                    </div>
                </div>
                <div class="shp-dlg-inline">
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_compress'))}">
                        <input type="checkbox" id="sdlgBcComp" checked>
                        <span>${escapeHtml(t('shp_dlg_use_compression'))}</span>
                    </label>
                    <label class="checkbox-row" id="sdlgBcTrimRow" data-tooltip="${escapeHtml(t('tt_shp_dlg_auto_trim'))}">
                        <input type="checkbox" id="sdlgBcTrim" checked>
                        <span>${escapeHtml(t('shp_dlg_auto_trim'))}</span>
                    </label>
                    <label class="checkbox-row" id="sdlgBcRadarRow" data-tooltip="${escapeHtml(t('tt_shp_dlg_auto_radar'))}">
                        <input type="checkbox" id="sdlgBcRadar" checked>
                        <span>${escapeHtml(t('shp_dlg_auto_radar'))}</span>
                    </label>
                </div>
            </div>
            <div class="shp-dlg-card">
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_repalette'))}">
                    <input type="checkbox" id="sdlgBcRepal">
                    <span>${escapeHtml(t('shp_dlg_repalette_toggle'))}</span>
                </label>
                <div id="sdlgBcRepalBox" style="display:none; flex-direction:column; gap:8px;">
                    <div class="shp-dlg-grid-2">
                        <div class="form-field-stack">
                            <label for="sdlgBcSrcPal">${escapeHtml(t('shp_dlg_src_palette'))}</label>
                            ${_dlgRenderPalettePickerHtml({
                                id: 'sdlgBcSrcPal',
                                dataAttr: 'data-sdlg-bc-src-bar',
                                tooltip: t('shp_dlg_src_palette'),
                                initialName: t('dlg_conv_img_pal_active')
                            })}
                        </div>
                        <div class="form-field-stack">
                            <label for="sdlgBcDstPal">${escapeHtml(t('shp_dlg_dst_palette'))}</label>
                            ${_dlgRenderPalettePickerHtml({
                                id: 'sdlgBcDstPal',
                                dataAttr: 'data-sdlg-bc-dst-bar',
                                tooltip: t('shp_dlg_dst_palette'),
                                initialName: t('dlg_conv_img_pal_active')
                            })}
                        </div>
                    </div>
                    <div class="form-row">
                        <label class="form-label" for="sdlgBcApply">${escapeHtml(t('dlg_conv_img_mode'))}</label>
                        <div class="form-control">
                            <select id="sdlgBcApply" class="select-dark">${_sdlgRenderApplyModeOptions('perceptualRedmean', false)}</select>
                        </div>
                    </div>
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_protect_remap'))}">
                        <input type="checkbox" id="sdlgBcProtectRemap" checked>
                        <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
                    </label>
                </div>
            </div>
            <div class="shp-dlg-grid-2">
                <div class="form-field-stack">
                    <label for="sdlgBcSuffix">${escapeHtml(t('shp_dlg_suffix_label'))}</label>
                    <input type="text" id="sdlgBcSuffix" class="input-dark mono" value="" placeholder="${escapeHtml(t('shp_dlg_suffix_ph'))}" autocomplete="off" spellcheck="false" data-tooltip="${escapeHtml(t('tt_shp_dlg_suffix'))}">
                </div>
                <div class="form-field-stack">
                    <label for="sdlgBcConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                    <select id="sdlgBcConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">${_sdlgRenderConflictOptions('rename')}</select>
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('sdlgBc', safeDest, safePartner) : ''}
            <div class="dialog-error-msg" id="sdlgBcErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(names.length === 1 ? t('shp_dlg_batch_ok_single') : t('shp_dlg_batch_ok_many', { count: names.length }))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#sdlgBcFmt');
        const compChk = dialog.querySelector('#sdlgBcComp');
        const trimRow = dialog.querySelector('#sdlgBcTrimRow');
        const trimChk = dialog.querySelector('#sdlgBcTrim');
        const radarRow = dialog.querySelector('#sdlgBcRadarRow');
        const radarChk = dialog.querySelector('#sdlgBcRadar');
        const repalChk = dialog.querySelector('#sdlgBcRepal');
        const repalBox = dialog.querySelector('#sdlgBcRepalBox');
        let bcPalList = Array.isArray(palettes) ? palettes.slice() : [];
        const bcInitPal = _sdlgFindInitialPalette(bcPalList, activePaletteId);
        let bcDstPicker = null;
        const bcSrcPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-sdlg-bc-src-bar]'),
            getPalettes: () => bcPalList,
            setPalettes: (next) => { bcPalList = next; },
            initialPalette: bcInitPal,
            emptyLabel: t('dlg_conv_img_pal_active'),
            defaultTooltip: t('shp_dlg_src_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null,
            onListChanged: () => { if (bcDstPicker) bcDstPicker.sync(); }
        });
        bcDstPicker = _dlgBindPalettePicker({
            dialog,
            barEl: dialog.querySelector('[data-sdlg-bc-dst-bar]'),
            getPalettes: () => bcPalList,
            setPalettes: (next) => { bcPalList = next; },
            initialPalette: bcInitPal,
            emptyLabel: t('dlg_conv_img_pal_active'),
            defaultTooltip: t('shp_dlg_dst_palette'),
            discoverLocation: safeDest || null,
            partnerLocation: safePartner || null,
            onListChanged: () => bcSrcPicker.sync()
        });
        const applySel = dialog.querySelector('#sdlgBcApply');
        const protectChk = dialog.querySelector('#sdlgBcProtectRemap');
        const suffixInput = dialog.querySelector('#sdlgBcSuffix');
        const conflictSel = dialog.querySelector('#sdlgBcConflict');
        const errEl = dialog.querySelector('#sdlgBcErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let getDest = () => safeDest;

        const syncUi = () => {
            const isTs = fmtSel.value === 'ts';
            trimChk.disabled = !isTs;
            radarChk.disabled = !isTs;
            trimRow.classList.toggle('disabled', !isTs);
            radarRow.classList.toggle('disabled', !isTs);
            repalBox.style.display = repalChk.checked ? 'flex' : 'none';
        };

        const validate = () => {
            syncUi();
            if (hasDestPicker && !getDest()) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const suf = String(suffixInput.value || '');
            if (suf && _DLG_ILLEGAL_CHARS_RE.test(suf)) {
                errEl.textContent = t('dlg_dup_err_suffix_illegal');
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'sdlgBc', safeDest, safePartner, validate);
        }

        [fmtSel, repalChk, suffixInput].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            const isTs = fmtSel.value === 'ts';
            const repalette = !!repalChk.checked;
            finish({
                outputFormat: fmtSel.value,
                useCompression: !!compChk.checked,
                autoTrim: isTs && !!trimChk.checked,
                autoRadar: isTs && !!radarChk.checked,
                repalette,
                sourcePaletteId: repalette ? _sdlgPaletteReturnId(bcSrcPicker.getPalette(), bcPalList) : null,
                targetPaletteId: repalette ? _sdlgPaletteReturnId(bcDstPicker.getPalette(), bcPalList) : null,
                sourcePaletteSource: repalette ? bcSrcPicker.getPalette() : null,
                targetPaletteSource: repalette ? bcDstPicker.getPalette() : null,
                applyMode: repalette ? applySel.value : 'directIndex',
                protectRemapBand: !!protectChk.checked,
                suffix: String(suffixInput.value || ''),
                conflictPolicy: conflictSel.value,
                destLocation: getDest()
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        syncUi();
        requestAnimationFrame(() => {
            fmtSel.focus();
            validate();
        });
    });
}

/* ==========================================================================
   SHP CLIPBOARD PASTE OPTIONS DIALOG
   ========================================================================== */

export function showShpPasteOptionsDialog({
    clipSummary = null,
    targetInfo = null,
    currentFrame = 0
} = {}) {
    if (!clipSummary) return Promise.resolve(null);
    const clipW = Number(clipSummary.width || 0);
    const clipH = Number(clipSummary.height || 0);
    const clipCount = Number(clipSummary.frameCount || 0);
    const hasShadows = !!clipSummary.hasShadows;
    const dstW = Number(targetInfo && targetInfo.width) || clipW;
    const dstH = Number(targetInfo && targetInfo.height) || clipH;
    const total = Math.max(1, Number(targetInfo && targetInfo.frameCount) || 1);
    const cur1 = _sdlgClampFrame(currentFrame, total) + 1;
    const sizeMismatch = clipW !== dstW || clipH !== dstH;

    const pref = getDialogPref('shpPaste', {
        mode: 'insertAfter',
        fitMode: 'center',
        resizeAlg: 'nearest',
        paletteMode: 'directIndex',
        protectRemapBand: true,
        pastePairedShadows: true
    });
    const initMode = (pref.mode === 'insertBefore' || pref.mode === 'replace') ? pref.mode : 'insertAfter';

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_paste_title'),
        bodyHtml: `
            <div class="shp-dlg-inline">
                <span class="shp-dlg-seq-badge">${escapeHtml(t('shp_dlg_clip_pill', {
                    source: clipSummary.sourceName || 'SHP',
                    count: clipCount,
                    w: clipW,
                    h: clipH
                }))}</span>
                ${hasShadows ? `<span class="shp-viewer-badge shp-viewer-badge-shadow">${escapeHtml(t('shp_badge_shadows'))}</span>` : ''}
            </div>
            ${sizeMismatch ? `<div class="dialog-warning-box">${escapeHtml(t('shp_dlg_paste_size_warn', { cw: clipW, ch: clipH, tw: dstW, th: dstH }))}</div>` : ''}
            <div class="form-row">
                <label class="form-label" for="sdlgPaMode">${escapeHtml(t('shp_dlg_paste_mode'))}</label>
                <div class="form-control">
                    <select id="sdlgPaMode" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_paste_mode'))}">
                        <option value="insertAfter" ${initMode === 'insertAfter' ? 'selected' : ''}>${escapeHtml(t('shp_paste_after', { index: cur1 }))}</option>
                        <option value="insertBefore" ${initMode === 'insertBefore' ? 'selected' : ''}>${escapeHtml(t('shp_paste_before', { index: cur1 }))}</option>
                        <option value="replace" ${initMode === 'replace' ? 'selected' : ''}>${escapeHtml(t('shp_paste_replace', { index: cur1 }))}</option>
                    </select>
                </div>
            </div>
            <div class="shp-dlg-grid-2">
                <div class="form-field-stack">
                    <label for="sdlgPaFit">${escapeHtml(t('shp_dlg_fit_mode'))}</label>
                    <select id="sdlgPaFit" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_fit_mode'))}">${_sdlgRenderFitOptions(pref.fitMode)}</select>
                </div>
                <div class="form-field-stack">
                    <label for="sdlgPaAlg">${escapeHtml(t('shp_dlg_resize_alg'))}</label>
                    <select id="sdlgPaAlg" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_resize_alg'))}">${_sdlgRenderResizeAlgOptions(pref.resizeAlg)}</select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="sdlgPaPalMode">${escapeHtml(t('shp_dlg_pal_mode'))}</label>
                <div class="form-control">
                    <select id="sdlgPaPalMode" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_pal_mode'))}">${_sdlgRenderApplyModeOptions(pref.paletteMode, true)}</select>
                </div>
            </div>
            <label class="checkbox-row" id="sdlgPaProtectRow" data-tooltip="${escapeHtml(t('tt_shp_dlg_protect_remap'))}">
                <input type="checkbox" id="sdlgPaProtect" ${pref.protectRemapBand ? 'checked' : ''}>
                <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
            </label>
            <label class="checkbox-row${hasShadows ? '' : ' disabled'}" data-tooltip="${escapeHtml(t('tt_shp_dlg_paste_shadows'))}">
                <input type="checkbox" id="sdlgPaShadows" ${hasShadows ? (pref.pastePairedShadows ? 'checked' : '') : 'disabled'}>
                <span>${escapeHtml(t('shp_dlg_paste_shadows'))}</span>
            </label>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_paste_ok', { count: clipCount }))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const modeSel = dialog.querySelector('#sdlgPaMode');
        const fitSel = dialog.querySelector('#sdlgPaFit');
        const algSel = dialog.querySelector('#sdlgPaAlg');
        const palModeSel = dialog.querySelector('#sdlgPaPalMode');
        const protectRow = dialog.querySelector('#sdlgPaProtectRow');
        const protectChk = dialog.querySelector('#sdlgPaProtect');
        const shadowsChk = dialog.querySelector('#sdlgPaShadows');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const syncUi = () => {
            algSel.disabled = !_sdlgIsScaleFit(fitSel.value);
            const isDirect = palModeSel.value === 'directIndex';
            protectChk.disabled = isDirect;
            protectRow.classList.toggle('disabled', isDirect);
        };

        fitSel.addEventListener('change', syncUi);
        palModeSel.addEventListener('change', syncUi);
        btnOk.addEventListener('click', () => {
            saveDialogPref('shpPaste', {
                mode: modeSel.value,
                fitMode: fitSel.value,
                resizeAlg: algSel.value,
                paletteMode: palModeSel.value,
                protectRemapBand: !!protectChk.checked,
                pastePairedShadows: hasShadows ? !!shadowsChk.checked : pref.pastePairedShadows
            });
            finish({
                mode: modeSel.value,
                fitMode: fitSel.value,
                resizeAlg: algSel.value,
                paletteMode: palModeSel.value,
                protectRemapBand: !!protectChk.checked,
                pastePairedShadows: hasShadows && !!shadowsChk.checked
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        syncUi();
        requestAnimationFrame(() => modeSel.focus());
    });
}

/* ==========================================================================
   INSERT EXTERNAL IMAGES INTO SHP DIALOG
   ========================================================================== */

export function showShpInsertImagesDialog({
    fileNames = [],
    targetInfo = null,
    currentFrame = 0,
    hasGif = false,
    detectedSequence = null
} = {}) {
    const names = Array.isArray(fileNames) ? fileNames.map((n) => String(n || '').trim()).filter(Boolean) : [];
    const total = Math.max(1, Number(targetInfo && targetInfo.frameCount) || 1);
    const cur1 = _sdlgClampFrame(currentFrame, total) + 1;
    const hasSeq = !!(detectedSequence && Array.isArray(detectedSequence.names) && detectedSequence.names.length > 1);

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_insert_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">${t('shp_dlg_insert_summary_html', {
                count: names.length,
                w: Number(targetInfo && targetInfo.width) || 0,
                h: Number(targetInfo && targetInfo.height) || 0
            })}</div>
            ${names.length > 0 ? _sdlgRenderFilePreviewList(names, 8) : ''}
            ${hasSeq ? `
                <div class="shp-dlg-card">
                    <span class="shp-dlg-seq-badge">${escapeHtml(_sdlgFormatSequenceBadge(detectedSequence))}</span>
                    <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_use_seq'))}">
                        <input type="checkbox" id="sdlgInUseSeq" checked>
                        <span>${escapeHtml(t('shp_dlg_use_seq', { count: detectedSequence.names.length }))}</span>
                    </label>
                </div>
            ` : ''}
            <div class="form-row">
                <label class="form-label" for="sdlgInPos">${escapeHtml(t('shp_dlg_insert_pos'))}</label>
                <div class="form-control">
                    <select id="sdlgInPos" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_insert_pos'))}">
                        <option value="after" selected>${escapeHtml(t('shp_paste_after', { index: cur1 }))}</option>
                        <option value="before">${escapeHtml(t('shp_paste_before', { index: cur1 }))}</option>
                        <option value="replace">${escapeHtml(t('shp_paste_replace', { index: cur1 }))}</option>
                    </select>
                </div>
            </div>
            ${hasGif ? `
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_expand_gif'))}">
                    <input type="checkbox" id="sdlgInExpandGif" checked>
                    <span>${escapeHtml(t('shp_dlg_expand_gif'))}</span>
                </label>
            ` : ''}
            <div class="shp-dlg-card">
                <div class="shp-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="sdlgInFit">${escapeHtml(t('shp_dlg_fit_mode'))}</label>
                        <select id="sdlgInFit" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_fit_mode'))}">${_sdlgRenderFitOptions('center')}</select>
                    </div>
                    <div class="form-field-stack">
                        <label for="sdlgInAlg">${escapeHtml(t('shp_dlg_resize_alg'))}</label>
                        <select id="sdlgInAlg" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_resize_alg'))}">${_sdlgRenderResizeAlgOptions('nearest')}</select>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="sdlgInApply">${escapeHtml(t('dlg_conv_img_mode'))}</label>
                    <div class="form-control">
                        <select id="sdlgInApply" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_apply_mode'))}">${_sdlgRenderApplyModeOptions('perceptualRedmean', false)}</select>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="sdlgInAlpha">${escapeHtml(t('shp_dlg_alpha_thresh'))}</label>
                    <div class="form-control vid-slider-row">
                        <input type="range" id="sdlgInAlpha" class="vid-range-slider" min="0" max="255" step="1" value="128" data-tooltip="${escapeHtml(t('tt_shp_dlg_alpha_thresh'))}">
                        <span id="sdlgInAlphaVal" class="vid-slider-badge">128</span>
                    </div>
                </div>
                ${_sdlgRenderColorKeyHtml('sdlgIn')}
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_protect_remap'))}">
                    <input type="checkbox" id="sdlgInProtect" checked>
                    <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
                </label>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_insert_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const useSeqChk = dialog.querySelector('#sdlgInUseSeq');
        const posSel = dialog.querySelector('#sdlgInPos');
        const expandGifChk = dialog.querySelector('#sdlgInExpandGif');
        const fitSel = dialog.querySelector('#sdlgInFit');
        const algSel = dialog.querySelector('#sdlgInAlg');
        const applySel = dialog.querySelector('#sdlgInApply');
        const alphaSlider = dialog.querySelector('#sdlgInAlpha');
        const alphaVal = dialog.querySelector('#sdlgInAlphaVal');
        const protectChk = dialog.querySelector('#sdlgInProtect');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const readColorKey = _sdlgBindColorKey(dialog, 'sdlgIn');

        const syncUi = () => {
            algSel.disabled = !_sdlgIsScaleFit(fitSel.value);
            alphaVal.textContent = String(Math.max(0, Math.min(255, Math.round(Number(alphaSlider.value) || 0))));
        };

        fitSel.addEventListener('change', syncUi);
        alphaSlider.addEventListener('input', syncUi);

        btnOk.addEventListener('click', () => {
            const position = posSel.value;
            const { colorKey, colorKeyTolerance } = readColorKey();
            finish({
                position,
                replace: position === 'replace',
                expandGif: expandGifChk ? !!expandGifChk.checked : true,
                useFullSequence: !!(useSeqChk && useSeqChk.checked),
                fitMode: fitSel.value,
                resizeAlg: algSel.value,
                applyMode: applySel.value,
                alphaThreshold: Math.max(0, Math.min(255, Math.round(Number(alphaSlider.value) || 0))),
                colorKey,
                colorKeyTolerance,
                protectRemapBand: !!protectChk.checked
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        syncUi();
        requestAnimationFrame(() => posSel.focus());
    });
}

/* ==========================================================================
   RESIZE SHP CANVAS DIALOG (3x3 ANCHOR GRID + MANUAL OFFSET)
   ========================================================================== */

export function showShpResizeCanvasDialog({ width = 1, height = 1 } = {}) {
    const origW = Math.max(1, Math.floor(Number(width) || 1));
    const origH = Math.max(1, Math.floor(Number(height) || 1));

    const anchorCellsHtml = _SDLG_ANCHORS.map(
        (a) => `<button type="button" class="shp-anchor-cell${a.id === 'center' ? ' active' : ''}" data-shp-anchor="${a.id}" aria-label="${escapeHtml(t(a.key))}" data-tooltip="${escapeHtml(t(a.key))}"></button>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_canvas_title'),
        bodyHtml: `
            <div class="dialog-info-box">${escapeHtml(t('shp_dlg_current_size', { w: origW, h: origH }))}</div>
            <div class="shp-dlg-grid-2">
                <div class="form-field-stack">
                    <label for="sdlgRcW">${escapeHtml(t('shp_dlg_new_width'))}</label>
                    <input type="number" id="sdlgRcW" class="input-dark mono" min="1" max="4096" value="${origW}">
                </div>
                <div class="form-field-stack">
                    <label for="sdlgRcH">${escapeHtml(t('shp_dlg_new_height'))}</label>
                    <input type="number" id="sdlgRcH" class="input-dark mono" min="1" max="4096" value="${origH}">
                </div>
            </div>
            <div class="shp-dlg-card">
                <div class="shp-dlg-anchor-layout">
                    <div class="form-field-stack">
                        <label>${escapeHtml(t('shp_dlg_anchor_label'))}</label>
                        <div class="shp-anchor-grid" id="sdlgRcAnchorGrid" role="radiogroup" aria-label="${escapeHtml(t('shp_dlg_anchor_label'))}">
                            ${anchorCellsHtml}
                        </div>
                    </div>
                    <div style="flex:1; min-width:150px; display:flex; flex-direction:column; gap:8px;">
                        <div class="form-field-stack">
                            <label for="sdlgRcOx">${escapeHtml(t('shp_dlg_offset_x'))}</label>
                            <input type="number" id="sdlgRcOx" class="input-dark mono" min="-4096" max="4096" value="0" data-tooltip="${escapeHtml(t('tt_shp_dlg_offset_xy'))}">
                        </div>
                        <div class="form-field-stack">
                            <label for="sdlgRcOy">${escapeHtml(t('shp_dlg_offset_y'))}</label>
                            <input type="number" id="sdlgRcOy" class="input-dark mono" min="-4096" max="4096" value="0" data-tooltip="${escapeHtml(t('tt_shp_dlg_offset_xy'))}">
                        </div>
                    </div>
                </div>
                <div class="dlg-checkbox-hint" id="sdlgRcDelta"></div>
            </div>
            <div class="dialog-error-msg" id="sdlgRcErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_canvas_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const wInput = dialog.querySelector('#sdlgRcW');
        const hInput = dialog.querySelector('#sdlgRcH');
        const oxInput = dialog.querySelector('#sdlgRcOx');
        const oyInput = dialog.querySelector('#sdlgRcOy');
        const anchorBtns = Array.from(dialog.querySelectorAll('[data-shp-anchor]'));
        const deltaEl = dialog.querySelector('#sdlgRcDelta');
        const errEl = dialog.querySelector('#sdlgRcErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let selectedAnchor = 'center';

        const validate = () => {
            const nw = Number(wInput.value);
            const nh = Number(hInput.value);
            const ox = Number(oxInput.value || 0);
            const oy = Number(oyInput.value || 0);
            if (!Number.isInteger(nw) || nw < 1 || nw > 4096 || !Number.isInteger(nh) || nh < 1 || nh > 4096) {
                errEl.textContent = t('shp_dlg_err_dims');
                btnOk.disabled = true;
                return false;
            }
            if (!Number.isInteger(ox) || ox < -4096 || ox > 4096 || !Number.isInteger(oy) || oy < -4096 || oy > 4096) {
                errEl.textContent = t('shp_dlg_err_offset');
                btnOk.disabled = true;
                return false;
            }
            const dw = nw - origW;
            const dh = nh - origH;
            const fmtDelta = (d) => (d > 0 ? `+${d}` : String(d));
            deltaEl.textContent = `${origW}×${origH} → ${nw}×${nh} (${fmtDelta(dw)}, ${fmtDelta(dh)})`;
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        anchorBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                selectedAnchor = btn.getAttribute('data-shp-anchor') || 'center';
                anchorBtns.forEach((b) => b.classList.toggle('active', b === btn));
            });
        });

        [wInput, hInput, oxInput, oyInput].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            finish({
                width: Math.floor(Number(wInput.value)),
                height: Math.floor(Number(hInput.value)),
                anchor: selectedAnchor,
                offsetX: Math.floor(Number(oxInput.value || 0)),
                offsetY: Math.floor(Number(oyInput.value || 0))
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => {
            wInput.focus();
            wInput.select();
            validate();
        });
    });
}

/* ==========================================================================
   RESIZE SHP IMAGE (10 PIXEL-ART ALGORITHMS) DIALOG
   ========================================================================== */

export function showShpResizeImageDialog({
    width = 1,
    height = 1,
    currentFrame = 0,
    selectedFrames = [],
    frameCount = 1
} = {}) {
    const origW = Math.max(1, Math.floor(Number(width) || 1));
    const origH = Math.max(1, Math.floor(Number(height) || 1));
    const total = Math.max(1, Math.floor(Number(frameCount) || 1));
    const selList = _sdlgNormalizeSelected(selectedFrames, total);

    const chipsHtml = _SDLG_PERCENT_CHIPS.map(
        (pct) => `<button type="button" class="suffix-chip-btn" data-shp-pct="${pct}">${pct}%</button>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('shp_dlg_resize_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="shp-dlg-inline">
                <span class="shp-dlg-seq-badge" id="sdlgRiSummary">${origW}×${origH} → ${origW}×${origH}</span>
            </div>
            <div class="shp-dlg-card">
                <div class="vid-rate-radios">
                    <label class="vid-radio-pill" data-tooltip="${escapeHtml(t('tt_shp_dlg_resize_pct'))}">
                        <input type="radio" name="sdlgRiMode" value="percent" checked>
                        <span>${escapeHtml(t('shp_dlg_mode_percent'))}</span>
                    </label>
                    <label class="vid-radio-pill" data-tooltip="${escapeHtml(t('tt_shp_dlg_resize_abs'))}">
                        <input type="radio" name="sdlgRiMode" value="absolute">
                        <span>${escapeHtml(t('shp_dlg_mode_absolute'))}</span>
                    </label>
                </div>
                <div id="sdlgRiPctBox" style="display:flex; flex-direction:column; gap:7px;">
                    <div class="form-row">
                        <label class="form-label" for="sdlgRiPct">${escapeHtml(t('shp_dlg_scale_percent'))}</label>
                        <div class="form-control shp-dlg-inline">
                            <input type="number" id="sdlgRiPct" class="input-dark mono" style="width:120px;" min="1" max="1600" step="5" value="100.00">
                            <span>%</span>
                        </div>
                    </div>
                    <div class="suffix-chips">${chipsHtml}</div>
                </div>
                <div id="sdlgRiAbsBox" style="display:none; flex-direction:column; gap:7px;">
                    <div class="shp-dlg-grid-2">
                        <div class="form-field-stack">
                            <label for="sdlgRiW">${escapeHtml(t('shp_dlg_new_width'))}</label>
                            <input type="number" id="sdlgRiW" class="input-dark mono" min="1" max="4096" value="${origW}">
                        </div>
                        <div class="form-field-stack">
                            <label for="sdlgRiH">${escapeHtml(t('shp_dlg_new_height'))}</label>
                            <input type="number" id="sdlgRiH" class="input-dark mono" min="1" max="4096" value="${origH}">
                        </div>
                    </div>
                    <label class="checkbox-row">
                        <input type="checkbox" id="sdlgRiAspect" checked>
                        <span>${escapeHtml(t('shp_dlg_maintain_aspect'))}</span>
                    </label>
                </div>
            </div>
            <div class="shp-dlg-card">
                <div class="form-row">
                    <label class="form-label" for="sdlgRiAlg">${escapeHtml(t('shp_dlg_resize_alg'))}</label>
                    <div class="form-control">
                        <select id="sdlgRiAlg" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_resize_alg'))}">${_sdlgRenderResizeAlgOptions('smart')}</select>
                    </div>
                </div>
                ${_sdlgRenderScopeHtml('sdlgRi', total, currentFrame, selList, 'all')}
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_preserve_zero'))}">
                    <input type="checkbox" id="sdlgRiZero" checked>
                    <span>${escapeHtml(t('shp_dlg_preserve_zero'))}</span>
                </label>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_shp_dlg_protect_remap'))}">
                    <input type="checkbox" id="sdlgRiRemap" checked>
                    <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
                </label>
            </div>
            <div class="dialog-error-msg" id="sdlgRiErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('shp_dlg_resize_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const modeRadios = Array.from(dialog.querySelectorAll('input[name="sdlgRiMode"]'));
        const pctBox = dialog.querySelector('#sdlgRiPctBox');
        const absBox = dialog.querySelector('#sdlgRiAbsBox');
        const pctInput = dialog.querySelector('#sdlgRiPct');
        const pctChips = Array.from(dialog.querySelectorAll('[data-shp-pct]'));
        const wInput = dialog.querySelector('#sdlgRiW');
        const hInput = dialog.querySelector('#sdlgRiH');
        const aspectChk = dialog.querySelector('#sdlgRiAspect');
        const algSel = dialog.querySelector('#sdlgRiAlg');
        const scopeSel = dialog.querySelector('#sdlgRiScope');
        const rangeWrap = dialog.querySelector('#sdlgRiRangeWrap');
        const rangeFrom = dialog.querySelector('#sdlgRiRangeFrom');
        const rangeTo = dialog.querySelector('#sdlgRiRangeTo');
        const zeroChk = dialog.querySelector('#sdlgRiZero');
        const remapChk = dialog.querySelector('#sdlgRiRemap');
        const summaryEl = dialog.querySelector('#sdlgRiSummary');
        const errEl = dialog.querySelector('#sdlgRiErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const getMode = () => {
            const c = modeRadios.find((r) => r.checked);
            return c ? c.value : 'percent';
        };

        const computeDims = () => {
            if (getMode() === 'percent') {
                const p = Number(pctInput.value);
                if (!Number.isFinite(p) || p <= 0) return { w: NaN, h: NaN, p };
                return {
                    w: Math.max(1, Math.round((origW * p) / 100)),
                    h: Math.max(1, Math.round((origH * p) / 100)),
                    p
                };
            }
            const w = Number(wInput.value);
            const h = Number(hInput.value);
            const p = Number.isFinite(w) && origW > 0 ? Number(((w / origW) * 100).toFixed(2)) : 100;
            return { w, h, p };
        };

        const validate = () => {
            const mode = getMode();
            pctBox.style.display = mode === 'percent' ? 'flex' : 'none';
            absBox.style.display = mode === 'absolute' ? 'flex' : 'none';
            rangeWrap.style.display = scopeSel.value === 'range' ? 'flex' : 'none';

            const { w, h, p } = computeDims();
            if (mode === 'percent' && (!Number.isFinite(p) || p < 1 || p > 1600)) {
                errEl.textContent = t('shp_dlg_err_percent');
                btnOk.disabled = true;
                return false;
            }
            if (!Number.isInteger(w) || w < 1 || w > 4096 || !Number.isInteger(h) || h < 1 || h > 4096) {
                errEl.textContent = t('shp_dlg_err_dims');
                btnOk.disabled = true;
                return false;
            }
            const rangeErr = _sdlgValidateScopeRange(scopeSel, rangeFrom, rangeTo, total);
            if (rangeErr) {
                errEl.textContent = rangeErr;
                btnOk.disabled = true;
                return false;
            }
            summaryEl.textContent = `${origW}×${origH} → ${w}×${h} (${Number(p).toFixed(2).replace(/\.00$/, '')}%)`;
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        modeRadios.forEach((r) => {
            r.addEventListener('change', () => {
                if (getMode() === 'absolute') {
                    const p = Number(pctInput.value);
                    if (Number.isFinite(p) && p > 0) {
                        wInput.value = String(Math.max(1, Math.min(4096, Math.round((origW * p) / 100))));
                        hInput.value = String(Math.max(1, Math.min(4096, Math.round((origH * p) / 100))));
                    }
                }
                validate();
            });
        });

        pctChips.forEach((chip) => {
            chip.addEventListener('click', () => {
                const v = Number(chip.getAttribute('data-shp-pct'));
                if (Number.isFinite(v)) {
                    pctInput.value = v.toFixed(2);
                    validate();
                }
            });
        });

        wInput.addEventListener('input', () => {
            if (aspectChk.checked) {
                const nw = Number(wInput.value);
                if (Number.isFinite(nw) && nw >= 1) {
                    hInput.value = String(Math.max(1, Math.min(4096, Math.round((nw * origH) / origW))));
                }
            }
            validate();
        });

        hInput.addEventListener('input', () => {
            if (aspectChk.checked) {
                const nh = Number(hInput.value);
                if (Number.isFinite(nh) && nh >= 1) {
                    wInput.value = String(Math.max(1, Math.min(4096, Math.round((nh * origW) / origH))));
                }
            }
            validate();
        });

        [pctInput, aspectChk, scopeSel, rangeFrom, rangeTo].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            const mode = getMode();
            const { w, h, p } = computeDims();
            const scope = scopeSel.value;
            const rf = Number(rangeFrom.value) || 1;
            const rt = Number(rangeTo.value) || total;
            finish({
                mode,
                percent: Number(p),
                width: w,
                height: h,
                maintainAspect: !!aspectChk.checked,
                algorithm: algSel.value,
                scope,
                frameIndices: _sdlgResolveFrameIndices(scope, currentFrame, selList, rf, rt, total),
                rangeFrom: rf,
                rangeTo: rt,
                preserveZero: !!zeroChk.checked,
                protectRemapBand: !!remapChk.checked
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => {
            pctInput.focus();
            pctInput.select();
            validate();
        });
    });
}
