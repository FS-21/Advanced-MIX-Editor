/**
 * Advanced MIX Editor — Map Preview Export, [PreviewPack] Injection & VFS Details Dialogs
 */

import {
    cloneLocation,
    isMixLocation,
    isBagLocation,
    getDialogPref,
    saveDialogPref
} from '../core/state.js';
import { escapeHtml, refreshTooltips, showNotification } from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from './dialog_base.js';

const _MAPD_EXPORT_MODES = ['terrain', 'embedded'];
const _MAPD_EXPORT_RES_PRESETS = [
    { value: 1024, label: '1024 px' },
    { value: 2048, label: '2048 px' },
    { value: 4096, label: '4096 px' },
    { value: 8192, label: '8192 px' },
    { value: 0, labelKey: 'mapd_res_native' }
];
const _MAPD_CONFLICT_POLICIES = ['rename', 'overwrite'];
const _MAPD_THUMB_MIN = 64;
const _MAPD_THUMB_MAX = 1024;
const _MAPD_THUMB_PRESETS = [200, 320, 400, 512];
const _MAPD_JPG_MIN = 60;
const _MAPD_JPG_MAX = 100;
const _MAPD_DEFAULT_JPG_QUALITY = 92;
const _MAPD_DEFAULT_ASPECT = 2.0;

function _mapdSafeDest(loc) {
    if (!loc || typeof loc !== 'object') return null;
    if (isBagLocation(loc)) return loc.parent ? cloneLocation(loc.parent) : null;
    return cloneLocation(loc);
}

function _mapdClampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function _mapdSanitizeAspect(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return _MAPD_DEFAULT_ASPECT;
    return Math.max(0.25, Math.min(4.0, n));
}

function _mapdParsePreviewSize(raw) {
    if (!raw) return null;
    let w = 0;
    let h = 0;
    if (Array.isArray(raw) && raw.length >= 2) {
        w = Number(raw[0]);
        h = Number(raw[1]);
    } else if (typeof raw === 'object') {
        w = Number(raw.width ?? raw.w);
        h = Number(raw.height ?? raw.h);
    }
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        return { width: Math.round(w), height: Math.round(h) };
    }
    return null;
}

function _mapdEnsureImageExt(fileName, format) {
    const trimmed = String(fileName || '').trim();
    const ext = format === 'jpg' ? '.jpg' : '.png';
    const lower = trimmed.toLowerCase();
    if (format === 'jpg' && (lower.endsWith('.jpg') || lower.endsWith('.jpeg'))) return trimmed;
    if (format === 'png' && lower.endsWith('.png')) return trimmed;
    return `${trimmed}${ext}`;
}

function _mapdSwapImageExt(fileName, format, fallbackStem) {
    const trimmed = String(fileName || '').trim();
    const ext = format === 'jpg' ? '.jpg' : '.png';
    if (!trimmed) return `${fallbackStem}${ext}`;
    const lower = trimmed.toLowerCase();
    if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
        const { stem } = _dlgSplitStemExt(trimmed);
        return `${stem || fallbackStem}${ext}`;
    }
    return trimmed;
}

function _mapdEnsureMapExt(fileName, fallbackExt) {
    const trimmed = String(fileName || '').trim();
    if (!trimmed) return trimmed;
    const { ext } = _dlgSplitStemExt(trimmed);
    if (ext) return trimmed;
    return `${trimmed}${fallbackExt || '.map'}`;
}

function _mapdNormalizeExportRes(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return 2048;
    const rounded = Math.round(n);
    if (rounded === 0) return 0;
    const presetValues = [1024, 2048, 4096, 8192];
    if (presetValues.includes(rounded)) return rounded;
    return Math.max(256, Math.min(8192, rounded));
}

function _mapdFormatInt(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '0';
    try {
        return Math.round(n).toLocaleString();
    } catch (_) {
        return String(Math.round(n));
    }
}

function _mapdFormatEngineLabel(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'unknown') return t('mapd_vfs_unknown');
    return s.toUpperCase();
}

function _mapdRenderConflictOptions(selected = 'rename') {
    const safe = _MAPD_CONFLICT_POLICIES.includes(selected) ? selected : 'rename';
    return `
        <option value="rename"${safe === 'rename' ? ' selected' : ''}>${escapeHtml(t('tmpv_dlg_conflict_rename'))}</option>
        <option value="overwrite"${safe === 'overwrite' ? ' selected' : ''}>${escapeHtml(t('tmpv_dlg_conflict_overwrite'))}</option>
    `;
}

async function _mapdCopyText(text, hostEl = null) {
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

/* ==========================================================================
   EXPORT MAP PREVIEW IMAGE DIALOG (PNG / JPEG)
   ========================================================================== */

export function showExportMapImageDialog({
    fileName = 'map.map',
    defaultDest = null,
    defaultDestLocation = null,
    partnerLocation = null,
    defaultMode = 'terrain',
    defaultCropMode = 'local',
    defaultMaxDim = 2048,
    defaultMaxWidth = 0,
    defaultMaxHeight = 0,
    hasVfs = false,
    hasEmbeddedPreview = true,
    defaultFormat = 'png',
    defaultJpgQuality = _MAPD_DEFAULT_JPG_QUALITY,
    defaultConflictPolicy = 'rename',
    defaultShowObjects = true,
    defaultShowShadows = true,
    defaultShowAlphaLights = true
} = {}) {
    const safeName = String(fileName || 'map.map').trim() || 'map.map';
    const { stem } = _dlgSplitStemExt(safeName);
    const safeStem = stem || 'map';
    const rawDest = defaultDest || defaultDestLocation || null;
    const initialDest = _mapdSafeDest(rawDest);
    const safePartner = _mapdSafeDest(partnerLocation);

    const savedPref = getDialogPref('mapExport', {
        format: defaultFormat,
        jpgQuality: defaultJpgQuality,
        conflictPolicy: defaultConflictPolicy,
        maxWidth: defaultMaxWidth,
        maxHeight: defaultMaxHeight
    });

    const allowEmbedded = hasEmbeddedPreview !== false;
    const coercedMode = defaultMode === 'minimap' ? 'terrain' : defaultMode;
    let initMode = _MAPD_EXPORT_MODES.includes(coercedMode) ? coercedMode : 'terrain';
    if (initMode === 'embedded' && !allowEmbedded) {
        initMode = 'terrain';
    }
    let initCrop = defaultCropMode === 'full' ? 'full' : 'local';
    let initMaxDim = _mapdNormalizeExportRes(defaultMaxDim);
    const initMaxW = _mapdClampInt(defaultMaxWidth > 0 ? defaultMaxWidth : savedPref.maxWidth, 0, 16384, 0);
    const initMaxH = _mapdClampInt(defaultMaxHeight > 0 ? defaultMaxHeight : savedPref.maxHeight, 0, 16384, 0);
    const prefFmt = String(savedPref.format || defaultFormat || '').toLowerCase();
    let initFormat = (prefFmt === 'jpg' || prefFmt === 'jpeg') ? 'jpg' : 'png';
    const initQuality = _mapdClampInt(savedPref.jpgQuality ?? defaultJpgQuality, _MAPD_JPG_MIN, _MAPD_JPG_MAX, _MAPD_DEFAULT_JPG_QUALITY);
    const initPolicy = _MAPD_CONFLICT_POLICIES.includes(savedPref.conflictPolicy)
        ? savedPref.conflictPolicy
        : (_MAPD_CONFLICT_POLICIES.includes(defaultConflictPolicy) ? defaultConflictPolicy : 'rename');
    const defaultOutName = `${safeStem}.${initFormat}`;

    const hasExactPreset = _MAPD_EXPORT_RES_PRESETS.some((p) => p.value === initMaxDim);
    if (!hasExactPreset) initMaxDim = 2048;

    const resChipsHtml = _MAPD_EXPORT_RES_PRESETS.map((p) => {
        const label = p.labelKey ? t(p.labelKey) : p.label;
        const isAct = p.value === initMaxDim;
        return `<button type="button" class="mapd-preset-btn${isAct ? ' active' : ''}" data-mapd-res="${p.value}">${escapeHtml(label)}</button>`;
    }).join('');

    const dialog = _dlgMountDialog({
        title: t('mapd_export_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="mapd-body">
                <div class="mapd-info-box">
                    ${escapeHtml(t('mapd_export_source', { name: safeName }))}
                </div>

                <div class="form-row">
                    <label class="form-label">${escapeHtml(t('mapd_mode_label'))}</label>
                    <div class="form-control">
                        <div class="mapd-seg-group" data-mapd-mode-group role="radiogroup" aria-label="${escapeHtml(t('mapd_mode_label'))}">
                            <button type="button" class="mapd-seg-btn${initMode === 'terrain' ? ' active' : ''}" data-mapd-mode="terrain">${escapeHtml(t('mapd_mode_terrain'))}</button>
                            <button type="button" class="mapd-seg-btn${initMode === 'embedded' ? ' active' : ''}" data-mapd-mode="embedded"${allowEmbedded ? '' : ` disabled data-tooltip="${escapeHtml(t('mapd_mode_embedded_missing'))}"`}>${escapeHtml(t('mapd_mode_embedded'))}</button>
                        </div>
                    </div>
                </div>

                <div class="mapd-warn-box" id="mapdExpVfsWarn" hidden>
                    ${escapeHtml(t('mapd_warn_no_vfs'))}
                </div>
                <div class="mapd-info-box" id="mapdExpEmbHint" hidden>
                    ${escapeHtml(t('mapd_mode_embedded_hint'))}
                </div>

                <div class="mapd-section mapd-dest-wrap" id="mapdExpRenderOpts">
                    <div class="form-row">
                        <label class="form-label">${escapeHtml(t('mapd_crop_label'))}</label>
                        <div class="form-control">
                            <div class="mapd-seg-group" data-mapd-crop-group role="radiogroup" aria-label="${escapeHtml(t('mapd_crop_label'))}">
                                <button type="button" class="mapd-seg-btn${initCrop === 'local' ? ' active' : ''}" data-mapd-crop="local" data-tooltip="${escapeHtml(t('tt_mapd_crop_local'))}">${escapeHtml(t('mapd_crop_local'))}</button>
                                <button type="button" class="mapd-seg-btn${initCrop === 'full' ? ' active' : ''}" data-mapd-crop="full" data-tooltip="${escapeHtml(t('tt_mapd_crop_full'))}">${escapeHtml(t('mapd_crop_full'))}</button>
                            </div>
                        </div>
                    </div>

                    <div class="form-row">
                        <label class="form-label">${escapeHtml(t('mapd_res_label'))}</label>
                        <div class="form-control mapd-field">
                            <div class="mapd-presets" data-mapd-res-group>${resChipsHtml}</div>
                            <div class="mapv-maxdim-group" data-tooltip="${escapeHtml(t('map_max_dim_hint'))}">
                                <label for="mapdExpMaxW">${escapeHtml(t('map_max_width'))}</label>
                                <input type="number" id="mapdExpMaxW" class="input-dark mono" min="0" max="16384" step="64" value="${initMaxW}">
                                <label for="mapdExpMaxH">${escapeHtml(t('map_max_height'))}</label>
                                <input type="number" id="mapdExpMaxH" class="input-dark mono" min="0" max="16384" step="64" value="${initMaxH}">
                            </div>
                            <div class="mapd-label" id="mapdExpNativeHint" hidden>${escapeHtml(t('mapd_res_native_hint'))}</div>
                        </div>
                    </div>

                    <div class="form-row">
                        <label class="form-label">${escapeHtml(t('mapd_objects_label'))}</label>
                        <div class="form-control">
                            <div class="mapd-checkbox-grid">
                                <label class="mapd-checkbox-row checkbox-row">
                                    <input type="checkbox" id="mapdExpObjects"${defaultShowObjects !== false ? ' checked' : ''}>
                                    <span>${escapeHtml(t('mapd_opt_objects'))}</span>
                                </label>
                                <label class="mapd-checkbox-row checkbox-row" data-mapd-exp-obj-sub>
                                    <input type="checkbox" id="mapdExpShadows"${defaultShowShadows !== false ? ' checked' : ''}>
                                    <span>${escapeHtml(t('mapd_opt_shadows'))}</span>
                                </label>
                                <label class="mapd-checkbox-row checkbox-row" data-mapd-exp-obj-sub>
                                    <input type="checkbox" id="mapdExpAlphaLights"${defaultShowAlphaLights !== false ? ' checked' : ''}>
                                    <span>${escapeHtml(t('mapd_opt_alpha_lights'))}</span>
                                </label>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="form-row">
                    <label class="form-label">${escapeHtml(t('mapd_fmt_label'))}</label>
                    <div class="form-control">
                        <div class="mapd-seg-group" data-mapd-fmt-group role="radiogroup" aria-label="${escapeHtml(t('mapd_fmt_label'))}">
                            <button type="button" class="mapd-seg-btn${initFormat === 'png' ? ' active' : ''}" data-mapd-fmt="png">${escapeHtml(t('mapd_fmt_png'))}</button>
                            <button type="button" class="mapd-seg-btn${initFormat === 'jpg' ? ' active' : ''}" data-mapd-fmt="jpg">${escapeHtml(t('mapd_fmt_jpg'))}</button>
                        </div>
                    </div>
                </div>

                <div class="form-row" id="mapdExpQualityRow"${initFormat === 'jpg' ? '' : ' hidden'}>
                    <label class="form-label" for="mapdExpQuality">${escapeHtml(t('mapd_jpg_quality'))}</label>
                    <div class="form-control">
                        <div class="mapd-slider-row">
                            <input type="range" id="mapdExpQuality" min="${_MAPD_JPG_MIN}" max="${_MAPD_JPG_MAX}" step="1" value="${initQuality}">
                            <span class="mapd-slider-val" id="mapdExpQualityVal">${initQuality}%</span>
                        </div>
                    </div>
                </div>

                <div class="form-row">
                    <label class="form-label" for="mapdExpName">${escapeHtml(t('dlg_media_filename'))}</label>
                    <div class="form-control">
                        <input type="text" id="mapdExpName" class="input-dark mono" value="${escapeHtml(defaultOutName)}" autocomplete="off" spellcheck="false">
                    </div>
                </div>

                ${_dlgRenderDestPickerHtml('mapdExp', initialDest, safePartner)}

                <div class="form-row">
                    <label class="form-label" for="mapdExpConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                    <div class="form-control">
                        <select id="mapdExpConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">
                            ${_mapdRenderConflictOptions(initPolicy)}
                        </select>
                    </div>
                </div>

                <div class="dialog-error-msg" id="mapdExpErr"></div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="mapdExpCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="mapdExpOk">${escapeHtml(t('mapd_export_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        let mode = initMode;
        let cropMode = initCrop;
        let maxDimension = initMaxDim;
        let format = initFormat;

        const vfsWarnEl = dialog.querySelector('#mapdExpVfsWarn');
        const embHintEl = dialog.querySelector('#mapdExpEmbHint');
        const renderOptsEl = dialog.querySelector('#mapdExpRenderOpts');
        const maxWInput = dialog.querySelector('#mapdExpMaxW');
        const maxHInput = dialog.querySelector('#mapdExpMaxH');
        const nativeHintEl = dialog.querySelector('#mapdExpNativeHint');
        const expObjectsChk = dialog.querySelector('#mapdExpObjects');
        const expShadowsChk = dialog.querySelector('#mapdExpShadows');
        const expLightsChk = dialog.querySelector('#mapdExpAlphaLights');
        const expObjSubRows = dialog.querySelectorAll('[data-mapd-exp-obj-sub]');
        const qualityRowEl = dialog.querySelector('#mapdExpQualityRow');
        const qualityInput = dialog.querySelector('#mapdExpQuality');
        const qualityValEl = dialog.querySelector('#mapdExpQualityVal');
        const nameInput = dialog.querySelector('#mapdExpName');
        const conflictSel = dialog.querySelector('#mapdExpConflict');
        const errEl = dialog.querySelector('#mapdExpErr');
        const btnOk = dialog.querySelector('#mapdExpOk');
        const btnCancel = dialog.querySelector('#mapdExpCancel');

        let getDest = () => initialDest;

        const readMaxDims = () => ({
            maxW: _mapdClampInt(maxWInput ? maxWInput.value : 0, 0, 16384, 0),
            maxH: _mapdClampInt(maxHInput ? maxHInput.value : 0, 0, 16384, 0)
        });

        const syncUi = () => {
            const { maxW, maxH } = readMaxDims();
            const hasExplicitCap = maxW > 0 || maxH > 0;
            dialog.querySelectorAll('[data-mapd-mode]').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-mapd-mode') === mode);
            });
            dialog.querySelectorAll('[data-mapd-crop]').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-mapd-crop') === cropMode);
                b.disabled = mode === 'embedded';
            });
            dialog.querySelectorAll('[data-mapd-res]').forEach((b) => {
                b.classList.toggle('active', !hasExplicitCap && Number(b.getAttribute('data-mapd-res')) === maxDimension);
                b.disabled = mode === 'embedded';
            });
            if (maxWInput) maxWInput.disabled = mode === 'embedded';
            if (maxHInput) maxHInput.disabled = mode === 'embedded';
            dialog.querySelectorAll('[data-mapd-fmt]').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-mapd-fmt') === format);
            });
            if (renderOptsEl) renderOptsEl.classList.toggle('is-disabled', mode === 'embedded');
            const isEmb = mode === 'embedded';
            const subObjDisabled = mode !== 'terrain' || !(expObjectsChk && expObjectsChk.checked);
            if (expObjectsChk) expObjectsChk.disabled = isEmb;
            if (expShadowsChk) expShadowsChk.disabled = subObjDisabled;
            if (expLightsChk) expLightsChk.disabled = subObjDisabled;
            expObjSubRows.forEach((row) => row.classList.toggle('disabled', subObjDisabled));
            if (vfsWarnEl) vfsWarnEl.hidden = !(!hasVfs && mode === 'terrain');
            if (embHintEl) embHintEl.hidden = mode !== 'embedded';
            if (nativeHintEl) nativeHintEl.hidden = !(mode !== 'embedded' && !hasExplicitCap && maxDimension === 0);
            if (qualityRowEl) qualityRowEl.hidden = format !== 'jpg';
            if (qualityInput) qualityInput.disabled = format !== 'jpg';
            if (qualityValEl && qualityInput) {
                qualityValEl.textContent = `${_mapdClampInt(qualityInput.value, _MAPD_JPG_MIN, _MAPD_JPG_MAX, _MAPD_DEFAULT_JPG_QUALITY)}%`;
            }
        };

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (isBagLocation(destLoc)) {
                errEl.textContent = t('tmpv_err_bag_ro');
                btnOk.disabled = true;
                return false;
            }
            const err = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(destLoc) });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            return !err;
        };

        getDest = _dlgBindDestPicker(dialog, 'mapdExp', initialDest, safePartner, validate);

        dialog.querySelectorAll('[data-mapd-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.disabled) return;
                const next = btn.getAttribute('data-mapd-mode');
                if (_MAPD_EXPORT_MODES.includes(next)) {
                    mode = next;
                    syncUi();
                }
            });
        });

        dialog.querySelectorAll('[data-mapd-crop]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.disabled) return;
                cropMode = btn.getAttribute('data-mapd-crop') === 'full' ? 'full' : 'local';
                syncUi();
            });
        });

        dialog.querySelectorAll('[data-mapd-res]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.disabled) return;
                maxDimension = _mapdNormalizeExportRes(btn.getAttribute('data-mapd-res'));
                if (maxWInput) maxWInput.value = '0';
                if (maxHInput) maxHInput.value = '0';
                syncUi();
            });
        });

        [maxWInput, maxHInput].forEach((el) => {
            if (!el) return;
            el.addEventListener('input', syncUi);
            el.addEventListener('change', syncUi);
        });

        dialog.querySelectorAll('[data-mapd-fmt]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.getAttribute('data-mapd-fmt') === 'jpg' ? 'jpg' : 'png';
                if (next === format) return;
                format = next;
                nameInput.value = _mapdSwapImageExt(nameInput.value, format, safeStem);
                syncUi();
                validate();
            });
        });

        if (qualityInput) {
            qualityInput.addEventListener('input', () => {
                if (qualityValEl) {
                    qualityValEl.textContent = `${_mapdClampInt(qualityInput.value, _MAPD_JPG_MIN, _MAPD_JPG_MAX, _MAPD_DEFAULT_JPG_QUALITY)}%`;
                }
            });
        }

        if (expObjectsChk) {
            expObjectsChk.addEventListener('change', syncUi);
        }

        nameInput.addEventListener('input', validate);

        const submit = () => {
            if (!validate()) return;
            const destLoc = cloneLocation(getDest());
            const conflictPolicy = _MAPD_CONFLICT_POLICIES.includes(conflictSel.value)
                ? conflictSel.value
                : 'rename';
            const outName = _mapdEnsureImageExt(nameInput.value, format);
            const jpgQuality = _mapdClampInt(
                qualityInput ? qualityInput.value : initQuality,
                _MAPD_JPG_MIN,
                _MAPD_JPG_MAX,
                _MAPD_DEFAULT_JPG_QUALITY
            );
            const showObjects = Boolean(expObjectsChk && expObjectsChk.checked);
            const { maxW, maxH } = readMaxDims();
            saveDialogPref('mapExport', {
                format,
                jpgQuality,
                conflictPolicy,
                maxWidth: maxW,
                maxHeight: maxH
            });
            finish({
                mode,
                cropMode,
                maxDimension,
                maxWidth: maxW > 0 ? maxW : null,
                maxHeight: maxH > 0 ? maxH : null,
                format,
                jpgQuality,
                showObjects,
                showShadows: Boolean(showObjects && expShadowsChk && expShadowsChk.checked),
                showAlphaLights: Boolean(showObjects && expLightsChk && expLightsChk.checked),
                dest: {
                    location: destLoc,
                    fileName: outName,
                    overwrite: conflictPolicy === 'overwrite'
                },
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

        syncUi();
        refreshTooltips(dialog);
        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   INJECT [PREVIEWPACK] THUMBNAIL DIALOG
   ========================================================================== */

export function showInjectMapPreviewDialog({
    fileName = 'map.map',
    defaultDest = null,
    defaultDestLocation = null,
    partnerLocation = null,
    mapAspect = _MAPD_DEFAULT_ASPECT,
    currentPreviewSize = null,
    hasVfs = false,
    isReadOnlyBag = false,
    defaultMode = null,
    defaultShowMarkers = true,
    defaultShowLighting = true,
    defaultIonLighting = false,
    defaultShowOverlays = true,
    defaultShowOre = true,
    defaultShowSmudges = true,
    defaultShowObjects = true,
    defaultShowShadows = true,
    defaultShowAlphaLights = true
} = {}) {
    const safeName = String(fileName || 'map.map').trim() || 'map.map';
    const { stem, ext } = _dlgSplitStemExt(safeName);
    const safeStem = stem || 'map';
    const safeExt = ext || '.map';
    const rawDest = defaultDest || defaultDestLocation || null;
    const bagReadOnly = Boolean(isReadOnlyBag || (rawDest && isBagLocation(rawDest)));
    const canSaveInPlace = Boolean(!bagReadOnly && rawDest);
    const initialDest = _mapdSafeDest(rawDest);
    const safePartner = _mapdSafeDest(partnerLocation);

    const aspect = _mapdSanitizeAspect(mapAspect);
    const curPrev = _mapdParsePreviewSize(currentPreviewSize);
    const curPrevText = curPrev
        ? t('mapd_inject_current_size', { w: curPrev.width, h: curPrev.height })
        : t('mapd_inject_current_none');

    const injPref = getDialogPref('mapInject', {
        thumbWidth: 320,
        lockAspect: true
    });
    const initWidth = _mapdClampInt(injPref.thumbWidth, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, 320);
    const initHeight = _mapdClampInt(initWidth / aspect, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, 160);
    const defaultCopyName = `${safeStem}_preview${safeExt}`;

    const widthChipsHtml = _MAPD_THUMB_PRESETS.map((w) => (
        `<button type="button" class="mapd-preset-btn${w === initWidth ? ' active' : ''}" data-mapd-tw="${w}">${w} px</button>`
    )).join('');

    const dialog = _dlgMountDialog({
        title: t('mapd_inject_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="mapd-body">
                <div class="mapd-info-box">
                    <div>${escapeHtml(t('mapd_inject_source', { name: safeName, current: curPrevText }))}</div>
                    <div>${escapeHtml(t('mapd_inject_lossless_hint'))}</div>
                </div>

                <div class="mapd-warn-box" id="mapdInjVfsWarn" hidden>
                    ${escapeHtml(t('mapd_warn_no_vfs'))}
                </div>

                <div class="mapd-section">
                    <div class="form-row">
                        <label class="form-label">${escapeHtml(t('mapd_inject_presets_label'))}</label>
                        <div class="form-control">
                            <div class="mapd-presets" data-mapd-tw-group>${widthChipsHtml}</div>
                        </div>
                    </div>

                    <div class="form-row">
                        <label class="form-label" for="mapdInjWidth">${escapeHtml(t('mapd_inject_size_label'))}</label>
                        <div class="form-control mapd-field">
                            <div class="mapd-aspect-row">
                                <div class="mapd-dim-inputs">
                                    <input type="number" id="mapdInjWidth" min="${_MAPD_THUMB_MIN}" max="${_MAPD_THUMB_MAX}" step="1" value="${initWidth}">
                                    <span class="mapd-dim-x" aria-hidden="true">×</span>
                                    <input type="number" id="mapdInjHeight" min="${_MAPD_THUMB_MIN}" max="${_MAPD_THUMB_MAX}" step="1" value="${initHeight}">
                                </div>
                                <label class="mapd-checkbox-row" data-tooltip="${escapeHtml(t('tt_mapd_lock_aspect'))}">
                                    <input type="checkbox" id="mapdInjLockAspect"${injPref.lockAspect ? ' checked' : ''}>
                                    <span>${escapeHtml(t('mapd_inject_lock_aspect'))}</span>
                                </label>
                                <span class="mapd-size-badge" id="mapdInjSizeBadge">${escapeHtml(t('mapd_inject_size_badge', { w: initWidth, h: initHeight }))}</span>
                            </div>
                            <div class="mapd-label" id="mapdInjSizeRaw"></div>
                        </div>
                    </div>
                </div>

                <div class="mapd-section">
                    <div class="mapd-section-title">${escapeHtml(t('mapd_inject_layers_title'))}</div>
                    <div class="mapd-checkbox-grid">
                        <label class="mapd-checkbox-row checkbox-row">
                            <input type="checkbox" id="mapdInjMarkers"${defaultShowMarkers ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_markers'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row">
                            <input type="checkbox" id="mapdInjOre"${defaultShowOre ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_ore'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row" data-mapd-terrain-row>
                            <input type="checkbox" id="mapdInjLighting"${defaultShowLighting ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_lighting'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row" data-mapd-ion-row>
                            <input type="checkbox" id="mapdInjIon"${defaultIonLighting ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_ion'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row" data-mapd-terrain-row>
                            <input type="checkbox" id="mapdInjOverlays"${defaultShowOverlays ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_overlays'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row" data-mapd-terrain-row>
                            <input type="checkbox" id="mapdInjSmudges"${defaultShowSmudges ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_smudges'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row">
                            <input type="checkbox" id="mapdInjObjects"${defaultShowObjects !== false ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_objects'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row" data-mapd-inj-obj-sub>
                            <input type="checkbox" id="mapdInjShadows"${defaultShowShadows !== false ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_shadows'))}</span>
                        </label>
                        <label class="mapd-checkbox-row checkbox-row" data-mapd-inj-obj-sub>
                            <input type="checkbox" id="mapdInjAlphaLights"${defaultShowAlphaLights !== false ? ' checked' : ''}>
                            <span>${escapeHtml(t('mapd_opt_alpha_lights'))}</span>
                        </label>
                    </div>
                </div>

                <div class="form-row">
                    <label class="form-label">${escapeHtml(t('mapd_inject_target_label'))}</label>
                    <div class="form-control">
                        <div class="mapd-seg-group" data-mapd-target-group role="radiogroup" aria-label="${escapeHtml(t('mapd_inject_target_label'))}">
                            <button type="button" class="mapd-seg-btn${canSaveInPlace ? ' active' : ''}" data-mapd-save-mode="inplace"${canSaveInPlace ? ` data-tooltip="${escapeHtml(t('tt_mapd_inplace'))}"` : ` disabled data-tooltip="${escapeHtml(t('mapd_inject_bag_hint'))}"`}>${escapeHtml(t('mapd_inject_inplace'))}</button>
                            <button type="button" class="mapd-seg-btn${canSaveInPlace ? '' : ' active'}" data-mapd-save-mode="copy" data-tooltip="${escapeHtml(t('tt_mapd_save_copy'))}">${escapeHtml(t('mapd_inject_save_copy'))}</button>
                        </div>
                    </div>
                </div>

                ${bagReadOnly ? `<div class="mapd-warn-box">${escapeHtml(t('mapd_inject_bag_hint'))}</div>` : ''}

                <div class="mapd-section mapd-dest-wrap${canSaveInPlace ? ' is-disabled' : ''}" id="mapdInjDestGroup">
                    <div class="form-row">
                        <label class="form-label" for="mapdInjName">${escapeHtml(t('dlg_media_filename'))}</label>
                        <div class="form-control">
                            <input type="text" id="mapdInjName" class="input-dark mono" value="${escapeHtml(defaultCopyName)}" autocomplete="off" spellcheck="false"${canSaveInPlace ? ' disabled' : ''}>
                        </div>
                    </div>
                    ${_dlgRenderDestPickerHtml('mapdInj', initialDest, safePartner)}
                    <div class="form-row">
                        <label class="form-label" for="mapdInjConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                        <div class="form-control">
                            <select id="mapdInjConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}"${canSaveInPlace ? ' disabled' : ''}>
                                ${_mapdRenderConflictOptions('rename')}
                            </select>
                        </div>
                    </div>
                </div>

                <div class="dialog-error-msg" id="mapdInjErr"></div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="mapdInjCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="mapdInjOk">${escapeHtml(t('mapd_inject_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const mode = 'terrain';
        let saveInPlace = canSaveInPlace;

        const vfsWarnEl = dialog.querySelector('#mapdInjVfsWarn');
        const widthInput = dialog.querySelector('#mapdInjWidth');
        const heightInput = dialog.querySelector('#mapdInjHeight');
        const lockChk = dialog.querySelector('#mapdInjLockAspect');
        const sizeBadgeEl = dialog.querySelector('#mapdInjSizeBadge');
        const sizeRawEl = dialog.querySelector('#mapdInjSizeRaw');
        const markersChk = dialog.querySelector('#mapdInjMarkers');
        const oreChk = dialog.querySelector('#mapdInjOre');
        const lightingChk = dialog.querySelector('#mapdInjLighting');
        const ionChk = dialog.querySelector('#mapdInjIon');
        const overlaysChk = dialog.querySelector('#mapdInjOverlays');
        const smudgesChk = dialog.querySelector('#mapdInjSmudges');
        const objectsChk = dialog.querySelector('#mapdInjObjects');
        const shadowsChk = dialog.querySelector('#mapdInjShadows');
        const alphaLightsChk = dialog.querySelector('#mapdInjAlphaLights');
        const injObjSubRows = dialog.querySelectorAll('[data-mapd-inj-obj-sub]');
        const ionRowEl = dialog.querySelector('[data-mapd-ion-row]');
        const destGroupEl = dialog.querySelector('#mapdInjDestGroup');
        const nameInput = dialog.querySelector('#mapdInjName');
        const conflictSel = dialog.querySelector('#mapdInjConflict');
        const errEl = dialog.querySelector('#mapdInjErr');
        const btnOk = dialog.querySelector('#mapdInjOk');
        const btnCancel = dialog.querySelector('#mapdInjCancel');

        let getDest = () => initialDest;

        const readDims = () => {
            const wRaw = String(widthInput.value || '').trim();
            const hRaw = String(heightInput.value || '').trim();
            const w = Number(wRaw);
            const h = Number(hRaw);
            const valid = /^\d+$/.test(wRaw) && /^\d+$/.test(hRaw)
                && Number.isInteger(w) && Number.isInteger(h)
                && w >= _MAPD_THUMB_MIN && w <= _MAPD_THUMB_MAX
                && h >= _MAPD_THUMB_MIN && h <= _MAPD_THUMB_MAX;
            return { w, h, valid };
        };

        const syncSizeReadout = () => {
            const { w, h, valid } = readDims();
            const showW = valid ? w : _mapdClampInt(w, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initWidth);
            const showH = valid ? h : _mapdClampInt(h, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initHeight);
            dialog.querySelectorAll('[data-mapd-tw]').forEach((b) => {
                b.classList.toggle('active', valid && Number(b.getAttribute('data-mapd-tw')) === w);
            });
            if (sizeBadgeEl) {
                sizeBadgeEl.textContent = t('mapd_inject_size_badge', { w: showW, h: showH });
            }
            if (sizeRawEl) {
                const kb = Math.max(1, Math.round((showW * showH * 3) / 1024));
                sizeRawEl.textContent = t('mapd_inject_size_raw', { kb: _mapdFormatInt(kb) });
            }
        };

        const syncUi = () => {
            dialog.querySelectorAll('[data-mapd-save-mode]').forEach((b) => {
                const isInPlaceBtn = b.getAttribute('data-mapd-save-mode') === 'inplace';
                b.classList.toggle('active', isInPlaceBtn ? saveInPlace : !saveInPlace);
            });
            if (vfsWarnEl) vfsWarnEl.hidden = !!hasVfs;

            const ionDisabled = !lightingChk.checked;
            if (ionChk) ionChk.disabled = ionDisabled;
            if (ionRowEl) ionRowEl.classList.toggle('disabled', ionDisabled);

            const objSubDisabled = !(objectsChk && objectsChk.checked);
            if (shadowsChk) shadowsChk.disabled = objSubDisabled;
            if (alphaLightsChk) alphaLightsChk.disabled = objSubDisabled;
            injObjSubRows.forEach((row) => row.classList.toggle('disabled', objSubDisabled));

            if (destGroupEl) {
                destGroupEl.classList.toggle('is-disabled', saveInPlace);
                const destModeSel = destGroupEl.querySelector('#mapdInjDestMode');
                if (destModeSel) destModeSel.disabled = saveInPlace;
            }
            if (nameInput) nameInput.disabled = saveInPlace;
            if (conflictSel) conflictSel.disabled = saveInPlace;

            syncSizeReadout();
        };

        const validate = () => {
            const dims = readDims();
            if (!dims.valid) {
                errEl.textContent = t('mapd_inject_err_dims');
                btnOk.disabled = true;
                return false;
            }
            if (saveInPlace) {
                if (!canSaveInPlace || !initialDest) {
                    errEl.textContent = bagReadOnly ? t('tmpv_err_bag_ro') : t('dlg_media_err_no_dest');
                    btnOk.disabled = true;
                    return false;
                }
                errEl.textContent = '';
                btnOk.disabled = false;
                return true;
            }
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (isBagLocation(destLoc)) {
                errEl.textContent = t('tmpv_err_bag_ro');
                btnOk.disabled = true;
                return false;
            }
            const err = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(destLoc) });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            return !err;
        };

        getDest = _dlgBindDestPicker(dialog, 'mapdInj', initialDest, safePartner, validate);

        dialog.querySelectorAll('[data-mapd-tw]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const w = _mapdClampInt(btn.getAttribute('data-mapd-tw'), _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initWidth);
                widthInput.value = String(w);
                if (lockChk.checked) {
                    heightInput.value = String(_mapdClampInt(w / aspect, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initHeight));
                }
                syncSizeReadout();
                validate();
            });
        });

        widthInput.addEventListener('input', () => {
            const w = Number(widthInput.value);
            if (lockChk.checked && Number.isFinite(w) && w > 0) {
                heightInput.value = String(_mapdClampInt(w / aspect, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initHeight));
            }
            syncSizeReadout();
            validate();
        });

        heightInput.addEventListener('input', () => {
            const h = Number(heightInput.value);
            if (lockChk.checked && Number.isFinite(h) && h > 0) {
                widthInput.value = String(_mapdClampInt(h * aspect, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initWidth));
            }
            syncSizeReadout();
            validate();
        });

        lockChk.addEventListener('change', () => {
            if (lockChk.checked) {
                const w = _mapdClampInt(widthInput.value, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initWidth);
                widthInput.value = String(w);
                heightInput.value = String(_mapdClampInt(w / aspect, _MAPD_THUMB_MIN, _MAPD_THUMB_MAX, initHeight));
                syncSizeReadout();
                validate();
            }
        });

        lightingChk.addEventListener('change', syncUi);
        if (objectsChk) objectsChk.addEventListener('change', syncUi);

        dialog.querySelectorAll('[data-mapd-save-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.disabled) return;
                saveInPlace = btn.getAttribute('data-mapd-save-mode') === 'inplace';
                syncUi();
                validate();
                if (!saveInPlace && nameInput) {
                    nameInput.focus();
                    const parts = _dlgSplitStemExt(nameInput.value);
                    nameInput.setSelectionRange(0, parts.stem.length);
                }
            });
        });

        nameInput.addEventListener('input', validate);

        const submit = () => {
            if (!validate()) return;
            const { w, h } = readDims();
            const conflictPolicy = saveInPlace
                ? 'overwrite'
                : (_MAPD_CONFLICT_POLICIES.includes(conflictSel.value) ? conflictSel.value : 'rename');
            const targetLoc = saveInPlace ? cloneLocation(rawDest) : cloneLocation(getDest());
            const targetFileName = saveInPlace ? safeName : _mapdEnsureMapExt(nameInput.value, safeExt);
            const showObjects = Boolean(objectsChk && objectsChk.checked);
            saveDialogPref('mapInject', {
                thumbWidth: w,
                lockAspect: Boolean(lockChk && lockChk.checked)
            });
            finish({
                mode,
                thumbWidth: w,
                thumbHeight: h,
                showMarkers: Boolean(markersChk.checked),
                showLighting: Boolean(lightingChk.checked),
                ionLighting: Boolean(lightingChk.checked && ionChk.checked),
                showOverlays: Boolean(overlaysChk.checked),
                showOre: Boolean(oreChk.checked),
                showSmudges: Boolean(smudgesChk.checked),
                showObjects,
                showShadows: Boolean(showObjects && shadowsChk && shadowsChk.checked),
                showAlphaLights: Boolean(showObjects && alphaLightsChk && alphaLightsChk.checked),
                saveInPlace,
                dest: {
                    location: targetLoc,
                    fileName: targetFileName,
                    overwrite: saveInPlace || conflictPolicy === 'overwrite'
                },
                conflictPolicy
            });
        };

        const onEnter = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        };
        widthInput.addEventListener('keydown', onEnter);
        heightInput.addEventListener('keydown', onEnter);
        nameInput.addEventListener('keydown', onEnter);
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        syncUi();
        refreshTooltips(dialog);
        requestAnimationFrame(() => {
            if (saveInPlace) {
                widthInput.focus();
                widthInput.select();
            } else {
                nameInput.focus();
                const parts = _dlgSplitStemExt(nameInput.value);
                nameInput.setSelectionRange(0, parts.stem.length);
            }
            validate();
        });
    });
}

/* ==========================================================================
   MAP ASSET VFS DETAILS READ-ONLY MODAL
   ========================================================================== */

export function showMapVfsDetailsDialog(options = {}) {
    const probe = (options && options.probeResult !== undefined)
        ? options.probeResult
        : ((options && typeof options === 'object' && ('loadedArchives' in options || 'engine' in options)) ? options : null);

    const hasProbe = Boolean(probe && typeof probe === 'object');
    const engineLabel = hasProbe ? _mapdFormatEngineLabel(probe.engine) : t('mapd_vfs_unknown');
    const theaterLabel = (hasProbe && probe.theater) ? String(probe.theater).trim().toUpperCase() : '—';
    const roots = hasProbe && Array.isArray(probe.roots) ? probe.roots.map((r) => String(r)) : [];
    const archives = hasProbe && Array.isArray(probe.loadedArchives) ? probe.loadedArchives.map((a) => String(a)) : [];
    const indexedEntries = hasProbe ? (Number(probe.indexedEntries) || 0) : 0;
    const usingBuiltin = Boolean(hasProbe && probe.usingBuiltinPalette);
    const warnings = hasProbe && Array.isArray(probe.warnings) ? probe.warnings.map((w) => String(w)).filter(Boolean) : [];

    const renderKeyFileRow = (labelKey, value, allowBuiltinBadge = false) => {
        const clean = value ? String(value).trim() : '';
        let valHtml;
        if (clean) {
            valHtml = `<span class="mapd-vfs-val is-found" data-tooltip="${escapeHtml(clean)}">${escapeHtml(clean)}</span>`;
        } else if (allowBuiltinBadge && usingBuiltin) {
            valHtml = `<span class="mapd-vfs-val is-builtin"><span class="palette-orig-badge">${escapeHtml(t('mapd_vfs_builtin_badge'))}</span></span>`;
        } else {
            valHtml = `<span class="mapd-vfs-val is-missing">${escapeHtml(t('mapd_vfs_not_found'))}</span>`;
        }
        return `
            <span class="mapd-vfs-key">${escapeHtml(t(labelKey))}</span>
            ${valHtml}
        `;
    };

    const rootsHtml = roots.length > 0
        ? `<div class="mapd-vfs-roots">${roots.map((r, i) => (
            `<div class="mapd-vfs-item" data-tooltip="${escapeHtml(r)}">`
            + `<span class="mapd-vfs-idx">${i + 1}</span>`
            + `<span class="mapd-vfs-name">${escapeHtml(r)}</span>`
            + '</div>'
        )).join('')}</div>`
        : `<div class="mapd-vfs-empty">${escapeHtml(t('mapd_vfs_no_roots'))}</div>`;

    const warningsHtml = warnings.length > 0
        ? `
            <div class="mapd-section">
                <div class="mapd-section-title">${escapeHtml(t('mapd_vfs_warnings_title', { count: warnings.length }))}</div>
                <div class="mapd-warn-box">
                    <ul class="mapd-vfs-warnings">${warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>
                </div>
            </div>
        `
        : '';

    const bodyHtml = !hasProbe
        ? `<div class="mapd-body"><div class="mapd-info-box">${escapeHtml(t('mapd_vfs_empty'))}</div></div>`
        : `
            <div class="mapd-body">
                <div class="dialog-stats-grid">
                    <div class="dialog-stat-item">
                        <span class="dialog-stat-label">${escapeHtml(t('mapd_vfs_engine'))}</span>
                        <span class="dialog-stat-value">${escapeHtml(engineLabel)}</span>
                    </div>
                    <div class="dialog-stat-item">
                        <span class="dialog-stat-label">${escapeHtml(t('mapd_vfs_theater'))}</span>
                        <span class="dialog-stat-value">${escapeHtml(theaterLabel)}</span>
                    </div>
                    <div class="dialog-stat-item">
                        <span class="dialog-stat-label">${escapeHtml(t('mapd_vfs_archives_count'))}</span>
                        <span class="dialog-stat-value">${escapeHtml(_mapdFormatInt(archives.length))}</span>
                    </div>
                    <div class="dialog-stat-item">
                        <span class="dialog-stat-label">${escapeHtml(t('mapd_vfs_entries_count'))}</span>
                        <span class="dialog-stat-value">${escapeHtml(_mapdFormatInt(indexedEntries))}</span>
                    </div>
                </div>

                <div class="mapd-section">
                    <div class="mapd-label">
                        <span class="mapd-section-title">${escapeHtml(t('mapd_vfs_key_files'))}</span>
                        ${usingBuiltin ? `<span class="palette-orig-badge">${escapeHtml(t('mapd_vfs_builtin_badge'))}</span>` : ''}
                    </div>
                    <div class="mapd-vfs-grid">
                        ${renderKeyFileRow('mapd_vfs_file_theater_ini', probe.foundTheaterIni)}
                        ${renderKeyFileRow('mapd_vfs_file_iso_pal', probe.foundIsoPal, true)}
                        ${renderKeyFileRow('mapd_vfs_file_theater_pal', probe.foundTheaterPal, true)}
                        ${renderKeyFileRow('mapd_vfs_file_rules_ini', probe.foundRulesIni)}
                        ${renderKeyFileRow('mapd_vfs_file_art_ini', probe.foundArtIni)}
                    </div>
                </div>

                <div class="mapd-section">
                    <div class="mapd-section-title">${escapeHtml(t('mapd_vfs_roots_title', { count: roots.length }))}</div>
                    ${rootsHtml}
                </div>

                <div class="mapd-section">
                    <div class="mapd-section-title">${escapeHtml(t('mapd_vfs_archives_title', { count: archives.length }))}</div>
                    ${archives.length > 8
                        ? `<input type="text" id="mapdVfsFilter" class="input-dark" placeholder="${escapeHtml(t('mapd_vfs_filter_placeholder'))}" autocomplete="off" spellcheck="false">`
                        : ''}
                    <div class="mapd-vfs-list" id="mapdVfsArchiveList"></div>
                </div>

                ${warningsHtml}
            </div>
        `;

    const dialog = _dlgMountDialog({
        title: t('mapd_vfs_title'),
        dialogClass: 'dialog-wide',
        bodyHtml,
        footerHtml: `
            ${hasProbe ? `<button type="button" class="btn btn-sm" id="mapdVfsCopy" data-tooltip="${escapeHtml(t('tt_mapd_copy_vfs'))}">${escapeHtml(t('mapd_vfs_btn_copy'))}</button><span class="dialog-footer-spacer"></span>` : ''}
            <button type="button" class="btn btn-accent" id="mapdVfsClose">${escapeHtml(t('dlg_btn_close'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const archiveListEl = dialog.querySelector('#mapdVfsArchiveList');
        const filterInput = dialog.querySelector('#mapdVfsFilter');
        const copyBtn = dialog.querySelector('#mapdVfsCopy');
        const closeBtn = dialog.querySelector('#mapdVfsClose');

        const renderArchives = (query = '') => {
            if (!archiveListEl) return;
            if (archives.length === 0) {
                archiveListEl.innerHTML = `<div class="mapd-vfs-empty">${escapeHtml(t('mapd_vfs_no_archives'))}</div>`;
                return;
            }
            const q = String(query || '').trim().toLowerCase();
            const items = [];
            for (let i = 0; i < archives.length; i++) {
                const a = archives[i];
                if (q && !a.toLowerCase().includes(q)) continue;
                items.push(
                    `<div class="mapd-vfs-item" data-tooltip="${escapeHtml(a)}">`
                    + `<span class="mapd-vfs-idx">${i + 1}</span>`
                    + `<span class="mapd-vfs-name">${escapeHtml(a)}</span>`
                    + '</div>'
                );
            }
            if (items.length === 0) {
                archiveListEl.innerHTML = `<div class="mapd-vfs-empty">${escapeHtml(t('mapd_vfs_no_filter_matches'))}</div>`;
                return;
            }
            archiveListEl.innerHTML = items.join('');
            refreshTooltips(archiveListEl);
        };

        renderArchives();
        if (filterInput) {
            filterInput.addEventListener('input', () => renderArchives(filterInput.value));
        }

        if (copyBtn && hasProbe) {
            copyBtn.addEventListener('click', async () => {
                const lines = [
                    `Engine: ${engineLabel}`,
                    `Theater: ${theaterLabel}`,
                    `Loaded Archives: ${archives.length}`,
                    `Indexed Entries: ${indexedEntries}`,
                    `Using Built-in Palette: ${usingBuiltin ? 'yes' : 'no'}`,
                    `Theater INI: ${probe.foundTheaterIni || '(not found)'}`,
                    `Isometric Palette: ${probe.foundIsoPal || (usingBuiltin ? '(built-in fallback)' : '(not found)')}`,
                    `Theater Palette: ${probe.foundTheaterPal || (usingBuiltin ? '(built-in fallback)' : '(not found)')}`,
                    `Rules INI: ${probe.foundRulesIni || '(not found)'}`,
                    `Art INI: ${probe.foundArtIni || '(not found)'}`,
                    '',
                    `Roots (${roots.length}):`,
                    ...(roots.length ? roots.map((r, i) => `  ${i + 1}. ${r}`) : ['  (none)']),
                    '',
                    `Archives (${archives.length}):`,
                    ...(archives.length ? archives.map((a, i) => `  ${i + 1}. ${a}`) : ['  (none)'])
                ];
                if (warnings.length > 0) {
                    lines.push('', `Warnings (${warnings.length}):`, ...warnings.map((w) => `  - ${w}`));
                }
                const ok = await _mapdCopyText(lines.join('\n'), dialog);
                showNotification(
                    ok ? t('mapd_vfs_copied') : t('mapd_vfs_copy_err'),
                    ok ? 'success' : 'warning',
                    2400
                );
            });
        }

        if (closeBtn) closeBtn.addEventListener('click', () => finish(null));
        refreshTooltips(dialog);
        requestAnimationFrame(() => {
            if (closeBtn) closeBtn.focus();
        });
    });
}
