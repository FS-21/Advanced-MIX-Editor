/**
 * Advanced MIX Editor — Image & Palette Conversion Modal Dialogs
 */

import { PALETTE_APPLY_MODES, OUTPUT_IMAGE_FORMATS, PALETTE_FORMATS } from '../core/constants.js';
import { isMixLocation, getDialogPref, saveDialogPref } from '../core/state.js';
import { escapeHtml } from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker,
    _dlgBuildMiniStripHtml
} from './dialog_base.js';

/* ==========================================================================
   CONVERT PALETTE DIALOG (WESTWOOD 6-BIT <-> JASC-PAL)
   ========================================================================== */

function _mdlgDetectPaletteFormatId(formatStr, isSixBit) {
    const s = String(formatStr || '').trim().toLowerCase();
    if (s.includes('jasc')) return 'jascPal';
    if (s.includes('8-bit') || s.includes('8bit') || s === 'westwood8bit') return 'westwood8Bit';
    if (s.includes('6-bit') || s.includes('6bit') || s === 'westwood6bit' || isSixBit === true) return 'westwood6Bit';
    return isSixBit === false ? 'westwood8Bit' : 'westwood6Bit';
}

function _mdlgPaletteSuffix(fmtId) {
    if (fmtId === 'jascPal') return '_jasc';
    if (fmtId === 'westwood8Bit') return '_8bit';
    return '_ww';
}

export function showConvertPaletteDialog({
    sourceName = 'palette.pal',
    currentFormat = '',
    isSixBit = null,
    initialTargetFormat = null,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const saved = getDialogPref('convertPalette', {});
    const allFormats = [
        ...PALETTE_FORMATS.filter((f) => f.id === 'westwood6Bit'),
        { id: 'westwood8Bit', label: 'Westwood PAL (8-bit, 768 bytes)', labelKey: 'pal_format_8bit', ext: '.pal' },
        ...PALETTE_FORMATS.filter((f) => f.id === 'jascPal')
    ];
    const sourceFormatId = currentFormat
        ? _mdlgDetectPaletteFormatId(currentFormat, isSixBit)
        : (isSixBit === true ? 'westwood6Bit' : (isSixBit === false ? 'westwood8Bit' : null));
    const availableFormats = sourceFormatId
        ? allFormats.filter((f) => f.id !== sourceFormatId)
        : allFormats;
    const validIds = new Set(availableFormats.map((f) => f.id));
    const defaultTargetFmt = (initialTargetFormat && validIds.has(initialTargetFormat))
        ? initialTargetFormat
        : availableFormats[0].id;
    const savedOverwrite = saved.overwrite === 'true' || saved.overwrite === true;
    const { stem } = _dlgSplitStemExt(sourceName);
    const defaultFileName = `${stem}${_mdlgPaletteSuffix(defaultTargetFmt)}.pal`;

    const fmtOptions = availableFormats.map(
        (f) => `<option value="${f.id}" ${f.id === defaultTargetFmt ? 'selected' : ''}>${escapeHtml(f.labelKey ? t(f.labelKey) : f.label)}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('dlg_conv_pal_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">
                ${t('dlg_conv_pal_source_html', { name: escapeHtml(sourceName) })}${currentFormat ? ` (${escapeHtml(currentFormat)})` : ''}
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgConvPalFmt">${escapeHtml(t('dlg_conv_pal_fmt'))}</label>
                <div class="form-control">
                    <select id="dlgConvPalFmt" class="select-dark">${fmtOptions}</select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgConvPalName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="dlgConvPalName" class="input-dark mono" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${_dlgRenderDestPickerHtml('dlgConvPal', defaultDestLocation, partnerLocation)}
            <label class="checkbox-row">
                <input type="checkbox" id="dlgConvPalOverwrite"${savedOverwrite ? ' checked' : ''}>
                <span>${escapeHtml(t('dlg_conv_pal_overwrite'))}</span>
            </label>
            <div class="dialog-error-msg" id="dlgConvPalErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_conv_pal_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#dlgConvPalFmt');
        const nameInput = dialog.querySelector('#dlgConvPalName');
        const overwriteChk = dialog.querySelector('#dlgConvPalOverwrite');
        const errEl = dialog.querySelector('#dlgConvPalErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        let userEditedName = false;

        let getDest = () => defaultDestLocation;

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const err = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(destLoc) });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            return !err;
        };

        getDest = _dlgBindDestPicker(dialog, 'dlgConvPal', defaultDestLocation, partnerLocation, validate);

        fmtSel.addEventListener('change', () => {
            if (!userEditedName) {
                nameInput.value = `${stem}${_mdlgPaletteSuffix(fmtSel.value)}.pal`;
            }
            validate();
        });

        nameInput.addEventListener('input', () => {
            userEditedName = true;
            validate();
        });

        const submit = () => {
            if (!validate()) return;
            let fileName = nameInput.value.trim();
            if (!fileName.toLowerCase().endsWith('.pal')) {
                fileName += '.pal';
            }
            saveDialogPref('convertPalette', { overwrite: overwriteChk.checked ? 'true' : 'false' });
            finish({
                targetFormat: fmtSel.value,
                dest: {
                    location: getDest(),
                    fileName,
                    overwrite: overwriteChk.checked
                }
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

        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   EXTRACT PALETTE FROM IMAGE DIALOG
   ========================================================================== */

export function showExtractPaletteDialog({
    sourceName = 'image.png',
    imageInfo = {},
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const info = imageInfo || {};
    const saved = getDialogPref('extractPalette', {});
    const { stem } = _dlgSplitStemExt(sourceName);
    const defaultFileName = `${stem}.pal`;
    const defaultFmtId = PALETTE_FORMATS.some((f) => f.id === saved.format) ? saved.format : PALETTE_FORMATS[0].id;
    const defaultOverwrite = saved.overwrite === 'true' || saved.overwrite === true;
    const defaultTransparent0 = !!info.hasAlpha;
    const uniqueCount = typeof info.uniqueColors === 'number' ? info.uniqueColors : null;
    const maxColorsInit = defaultTransparent0 ? 255 : 256;

    const fmtOptions = PALETTE_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === defaultFmtId ? 'selected' : ''}>${escapeHtml(f.labelKey ? t(f.labelKey) : f.label)}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('dlg_ext_pal_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-stats-grid">
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_ext_pal_src'))}</span>
                    <span class="dialog-stat-value">${escapeHtml(sourceName)}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_ext_pal_fmt_size'))}</span>
                    <span class="dialog-stat-value">${escapeHtml(info.format || '?')} · ${info.width || 0}×${info.height || 0}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_ext_pal_color_type'))}</span>
                    <span class="dialog-stat-value">${escapeHtml(info.isIndexed ? t('dlg_ext_pal_indexed') : t('dlg_ext_pal_rgb'))}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_ext_pal_unique'))}</span>
                    <span class="dialog-stat-value" id="dlgExtPalUniqueVal">${escapeHtml(uniqueCount !== null ? `${uniqueCount}` : t('dlg_ext_pal_computed_on_extract'))}</span>
                </div>
            </div>
            <div id="dlgExtPalWarn" class="dialog-warning-box" style="display:none;"></div>
            <div class="form-row">
                <label class="form-label" for="dlgExtPalFmt">${escapeHtml(t('dlg_ext_pal_fmt'))}</label>
                <div class="form-control">
                    <select id="dlgExtPalFmt" class="select-dark">${fmtOptions}</select>
                </div>
            </div>
            <label class="checkbox-row">
                <input type="checkbox" id="dlgExtPalIdx0" ${defaultTransparent0 ? 'checked' : ''}>
                <span>${escapeHtml(t('dlg_ext_pal_idx0'))} <span id="dlgExtPalIdx0Hint" style="color:var(--text-muted); font-size:11.5px;">${escapeHtml(t('dlg_ext_pal_idx0_hint_init', { max: maxColorsInit }))}</span></span>
            </label>
            <div class="form-row">
                <label class="form-label" for="dlgExtPalName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="dlgExtPalName" class="input-dark mono" value="${escapeHtml(defaultFileName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${_dlgRenderDestPickerHtml('dlgExtPal', defaultDestLocation, partnerLocation)}
            <label class="checkbox-row">
                <input type="checkbox" id="dlgExtPalOverwrite"${defaultOverwrite ? ' checked' : ''}>
                <span>${escapeHtml(t('dlg_ext_pal_overwrite'))}</span>
            </label>
            <div class="dialog-error-msg" id="dlgExtPalErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_ext_pal_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#dlgExtPalFmt');
        const idx0Chk = dialog.querySelector('#dlgExtPalIdx0');
        const idx0Hint = dialog.querySelector('#dlgExtPalIdx0Hint');
        const warnBox = dialog.querySelector('#dlgExtPalWarn');
        const nameInput = dialog.querySelector('#dlgExtPalName');
        const overwriteChk = dialog.querySelector('#dlgExtPalOverwrite');
        const errEl = dialog.querySelector('#dlgExtPalErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let getDest = () => defaultDestLocation;

        const validate = () => {
            const treatIdx0 = idx0Chk.checked;
            const maxAllowed = info.hasAlpha ? 256 : (treatIdx0 ? 255 : 256);
            idx0Hint.textContent = info.hasAlpha
                ? t('dlg_ext_pal_idx0_hint_alpha')
                : (treatIdx0
                    ? t('dlg_ext_pal_idx0_hint_255')
                    : t('dlg_ext_pal_idx0_hint_256'));

            const tooMany = !info.isIndexed && uniqueCount !== null && uniqueCount > maxAllowed;
            if (tooMany) {
                warnBox.style.display = 'block';
                warnBox.className = 'dialog-danger-box';
                warnBox.textContent = t('dlg_ext_pal_too_many', { unique: uniqueCount, max: maxAllowed });
            } else {
                warnBox.style.display = 'none';
            }

            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(destLoc) });
            errEl.textContent = nameErr || '';
            btnOk.disabled = !!(nameErr || tooMany);
            return !(nameErr || tooMany);
        };

        getDest = _dlgBindDestPicker(dialog, 'dlgExtPal', defaultDestLocation, partnerLocation, validate);
        idx0Chk.addEventListener('change', validate);
        nameInput.addEventListener('input', validate);

        const submit = () => {
            if (!validate()) return;
            let fileName = nameInput.value.trim();
            if (!fileName.toLowerCase().endsWith('.pal')) {
                fileName += '.pal';
            }
            saveDialogPref('extractPalette', {
                format: fmtSel.value,
                overwrite: overwriteChk.checked ? 'true' : 'false'
            });
            finish({
                targetFormat: fmtSel.value,
                treatIndex0Transparent: idx0Chk.checked,
                dest: {
                    location: getDest(),
                    fileName,
                    overwrite: overwriteChk.checked
                }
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

        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   CONVERT IMAGE WITH PALETTE DIALOG (8-BIT INDEXED PNG / PCX / BMP)
   ========================================================================== */

export function showConvertImageWithPaletteDialog({
    sourceName = 'image.png',
    imageInfo = {},
    paletteSource = null,
    initialMode = 'perceptualRedmean',
    initialIndex0Transparent = false,
    initialProtectRemap = false,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const info = imageInfo || {};
    const saved = getDialogPref('convertImageWithPalette', {});
    const { stem } = _dlgSplitStemExt(sourceName);
    const defaultFmt = OUTPUT_IMAGE_FORMATS.some((f) => f.id === saved.format) ? saved.format : 'png';
    const defaultCopySuffix = saved.copySuffix !== 'false' && saved.copySuffix !== false;
    const availableModes = info.isIndexed
        ? PALETTE_APPLY_MODES
        : PALETTE_APPLY_MODES.filter((m) => m.id !== 'indexSwap');
    const validMode = availableModes.some((m) => m.id === initialMode)
        ? initialMode
        : 'perceptualRedmean';
    const initExt = (OUTPUT_IMAGE_FORMATS.find((f) => f.id === defaultFmt) || OUTPUT_IMAGE_FORMATS[0]).ext;
    const initOutName = defaultCopySuffix ? `${stem}_pal${initExt}` : `${stem}${initExt}`;

    const fmtOptions = OUTPUT_IMAGE_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === defaultFmt ? 'selected' : ''}>${escapeHtml(f.labelKey ? t(f.labelKey) : f.label)}</option>`
    ).join('');

    const modeOptions = availableModes.map(
        (m) => `<option value="${m.id}" ${m.id === validMode ? 'selected' : ''}>${escapeHtml(m.labelKey ? t(m.labelKey) : m.label)}</option>`
    ).join('');

    const palName = paletteSource ? (paletteSource.name || t('dlg_conv_img_pal_active')) : t('dlg_conv_img_pal_none');
    const palStrip = paletteSource ? _dlgBuildMiniStripHtml(paletteSource.previewStrip) : '';

    const dialog = _dlgMountDialog({
        title: t('dlg_conv_img_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box" style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                <span>${t('dlg_conv_img_src_html', { name: escapeHtml(sourceName), width: info.width || 0, height: info.height || 0 })}</span>
                <span style="display:inline-flex; align-items:center; gap:6px;">
                    <span>${escapeHtml(t('dlg_conv_img_pal_label'))}</span>
                    ${palStrip}
                    <strong style="color:var(--accent);">${escapeHtml(palName)}</strong>
                </span>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgConvImgFmt">${escapeHtml(t('dlg_conv_img_out_fmt'))}</label>
                <div class="form-control">
                    <select id="dlgConvImgFmt" class="select-dark">${fmtOptions}</select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgConvImgMode">${escapeHtml(t('dlg_conv_img_mode'))}</label>
                <div class="form-control">
                    <select id="dlgConvImgMode" class="select-dark">${modeOptions}</select>
                </div>
            </div>
            <div class="form-field-stack">
                <label class="checkbox-row">
                    <input type="checkbox" id="dlgConvImgIdx0" ${initialIndex0Transparent ? 'checked' : ''}>
                    <span>${escapeHtml(t('dlg_conv_img_idx0'))}</span>
                </label>
                <label class="checkbox-row">
                    <input type="checkbox" id="dlgConvImgRemap" ${initialProtectRemap ? 'checked' : ''}>
                    <span>${escapeHtml(t('dlg_conv_img_remap'))}</span>
                </label>
                <label class="checkbox-row">
                    <input type="checkbox" id="dlgConvImgCopySuffix"${defaultCopySuffix ? ' checked' : ''}>
                    <span>${escapeHtml(t('dlg_conv_img_copy_suffix'))}</span>
                </label>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgConvImgName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="dlgConvImgName" class="input-dark mono" value="${escapeHtml(initOutName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${_dlgRenderDestPickerHtml('dlgConvImg', defaultDestLocation, partnerLocation)}
            <div class="dialog-error-msg" id="dlgConvImgErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_conv_img_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#dlgConvImgFmt');
        const modeSel = dialog.querySelector('#dlgConvImgMode');
        const idx0Chk = dialog.querySelector('#dlgConvImgIdx0');
        const remapChk = dialog.querySelector('#dlgConvImgRemap');
        const copySuffixChk = dialog.querySelector('#dlgConvImgCopySuffix');
        const nameInput = dialog.querySelector('#dlgConvImgName');
        const errEl = dialog.querySelector('#dlgConvImgErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let userEditedStem = false;
        let getDest = () => defaultDestLocation;

        const getFmtExt = () => {
            const found = OUTPUT_IMAGE_FORMATS.find((f) => f.id === fmtSel.value);
            return found ? found.ext : '.png';
        };

        const syncFilename = () => {
            const ext = getFmtExt();
            if (!userEditedStem) {
                nameInput.value = copySuffixChk.checked ? `${stem}_pal${ext}` : `${stem}${ext}`;
            } else {
                const cur = _dlgSplitStemExt(nameInput.value.trim());
                if (cur.stem) {
                    nameInput.value = `${cur.stem}${ext}`;
                }
            }
        };

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const err = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(destLoc) });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            return !err;
        };

        getDest = _dlgBindDestPicker(dialog, 'dlgConvImg', defaultDestLocation, partnerLocation, validate);

        fmtSel.addEventListener('change', () => {
            syncFilename();
            validate();
        });
        copySuffixChk.addEventListener('change', () => {
            userEditedStem = false;
            syncFilename();
            validate();
        });
        nameInput.addEventListener('input', () => {
            userEditedStem = true;
            validate();
        });

        const submit = () => {
            if (!validate()) return;
            let fileName = nameInput.value.trim();
            const ext = getFmtExt();
            if (!fileName.toLowerCase().endsWith(ext)) {
                fileName += ext;
            }
            saveDialogPref('convertImageWithPalette', {
                format: fmtSel.value,
                copySuffix: copySuffixChk.checked ? 'true' : 'false'
            });
            finish({
                outputFormat: fmtSel.value,
                mode: modeSel.value,
                treatIndex0Transparent: idx0Chk.checked,
                protectRemapBand: remapChk.checked,
                dest: {
                    location: getDest(),
                    fileName,
                    overwrite: !copySuffixChk.checked
                }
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

        requestAnimationFrame(() => {
            nameInput.focus();
            const parts = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, parts.stem.length);
            validate();
        });
    });
}
