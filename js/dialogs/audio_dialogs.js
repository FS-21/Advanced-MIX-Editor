/**
 * Advanced MIX Editor — Audio Conversion & Audio Bank (.bag / .idx) Dialogs
 */

import {
    AUDIO_OUTPUT_FORMATS,
    AUDIO_CHANNEL_MODES,
    AUDIO_SAMPLE_RATES
} from '../core/constants.js';
import { isMixLocation, isBagLocation } from '../core/state.js';
import { escapeHtml } from '../core/ui.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgDestFullTooltip,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from './dialog_base.js';

function _dlgFormatAudioHz(hz) {
    const n = Number(hz);
    if (!Number.isFinite(n) || n <= 0) return '';
    const loc = getCurrentLanguage() || 'en';
    try {
        return `${Math.round(n).toLocaleString(loc)} Hz`;
    } catch (_) {
        return `${Math.round(n).toLocaleString('en')} Hz`;
    }
}

function _dlgStripBagExt(raw) {
    return String(raw || '').trim().replace(/\.(bag|idx)$/i, '').trim();
}

const _DLG_AUDIO_DEFAULT_FORMAT = 'wavPcm16';

const _DLG_AUDIO_FORMAT_DEFAULTS = {
    wavPcm16: { channelMode: 'mono', sampleRate: 22050 },
    wavImaAdpcm: { channelMode: 'mono', sampleRate: 22050 },
    audImaAdpcm: { channelMode: 'mono', sampleRate: 22050 }
};

const _dlgAudioSessionState = {
    lastOutputFormat: _DLG_AUDIO_DEFAULT_FORMAT,
    byFormat: {
        wavPcm16: { ..._DLG_AUDIO_FORMAT_DEFAULTS.wavPcm16 },
        wavImaAdpcm: { ..._DLG_AUDIO_FORMAT_DEFAULTS.wavImaAdpcm },
        audImaAdpcm: { ..._DLG_AUDIO_FORMAT_DEFAULTS.audImaAdpcm }
    }
};

export function getSessionAudioFormatPrefs(fmtId) {
    const base = _DLG_AUDIO_FORMAT_DEFAULTS[fmtId] || _DLG_AUDIO_FORMAT_DEFAULTS.wavPcm16;
    const saved = _dlgAudioSessionState.byFormat[fmtId];
    if (!saved) {
        return { ...base };
    }
    const validCh = AUDIO_CHANNEL_MODES.some((c) => c.id === saved.channelMode)
        ? saved.channelMode
        : base.channelMode;
    const validSr = AUDIO_SAMPLE_RATES.some((r) => r.value === saved.sampleRate)
        ? saved.sampleRate
        : base.sampleRate;
    return {
        channelMode: fmtId === 'audImaAdpcm' ? 'mono' : validCh,
        sampleRate: validSr
    };
}

export function saveSessionAudioFormatPrefs(fmtId, prefs, { rememberFormat = false } = {}) {
    if (!AUDIO_OUTPUT_FORMATS.some((f) => f.id === fmtId)) return;
    if (rememberFormat) {
        _dlgAudioSessionState.lastOutputFormat = fmtId;
    }
    const cur = getSessionAudioFormatPrefs(fmtId);
    const nextCh = prefs && AUDIO_CHANNEL_MODES.some((c) => c.id === prefs.channelMode)
        ? prefs.channelMode
        : cur.channelMode;
    const rawSr = prefs && Number.isFinite(Number(prefs.sampleRate))
        ? Number(prefs.sampleRate)
        : cur.sampleRate;
    const nextSr = AUDIO_SAMPLE_RATES.some((r) => r.value === rawSr) ? rawSr : cur.sampleRate;
    _dlgAudioSessionState.byFormat[fmtId] = {
        channelMode: fmtId === 'audImaAdpcm' ? 'mono' : nextCh,
        sampleRate: nextSr
    };
}

/* ==========================================================================
   CONVERT AUDIO DIALOG (SINGLE & BATCH)
   ========================================================================== */

export function showConvertAudioDialog({
    sourceNames = [],
    audioInfo = null,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const names = Array.isArray(sourceNames)
        ? sourceNames.map((n) => String(n || '').trim()).filter(Boolean)
        : [];
    if (names.length === 0) return Promise.resolve(null);

    const isBatch = names.length > 1;
    const singleName = names[0];
    const { stem } = _dlgSplitStemExt(singleName);
    const defaultFmt = AUDIO_OUTPUT_FORMATS.some((f) => f.id === _dlgAudioSessionState.lastOutputFormat)
        ? _dlgAudioSessionState.lastOutputFormat
        : _DLG_AUDIO_DEFAULT_FORMAT;
    const initPrefs = getSessionAudioFormatPrefs(defaultFmt);

    const fmtOptions = AUDIO_OUTPUT_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === defaultFmt ? 'selected' : ''}>${escapeHtml(f.labelKey ? t(f.labelKey) : f.label)}</option>`
    ).join('');

    const chOptions = AUDIO_CHANNEL_MODES.map(
        (c) => `<option value="${c.id}" ${c.id === initPrefs.channelMode ? 'selected' : ''}>${escapeHtml(c.labelKey ? t(c.labelKey) : c.label)}</option>`
    ).join('');

    const srOptions = AUDIO_SAMPLE_RATES.map(
        (r) => `<option value="${r.value}" ${r.value === initPrefs.sampleRate ? 'selected' : ''}>${escapeHtml(r.labelKey ? t(r.labelKey) : _dlgFormatAudioHz(r.value))}</option>`
    ).join('');

    let sourceHeaderHtml = '';
    if (isBatch) {
        const shown = names.slice(0, 12);
        const listRows = shown.map((n) => `<div class="dialog-preview-row"><span class="new-name">${escapeHtml(n)}</span></div>`).join('');
        const extra = names.length > shown.length
            ? `<div class="dialog-preview-row"><em>${escapeHtml(t('dlg_preview_more', { count: names.length - shown.length }))}</em></div>`
            : '';
        sourceHeaderHtml = `
            <div class="dialog-info-box">${t('dlg_audio_batch_summary_html', { count: names.length })}</div>
            <div class="dialog-preview-list" style="max-height:115px;">${listRows}${extra}</div>
        `;
    } else {
        const specs = [];
        if (audioInfo && audioInfo.codec) specs.push(audioInfo.codec);
        if (audioInfo && audioInfo.sampleRate) specs.push(_dlgFormatAudioHz(audioInfo.sampleRate));
        if (audioInfo && audioInfo.channels) {
            specs.push(audioInfo.channels === 1 ? t('av_mono') : (audioInfo.channels === 2 ? t('av_stereo') : `${audioInfo.channels} ch`));
        }
        const metaSuffix = specs.length > 0 ? ` <span style="color:var(--text-muted);">(${escapeHtml(specs.join(' · '))})</span>` : '';
        sourceHeaderHtml = `
            <div class="dialog-info-box">
                ${t('dlg_audio_source_html', { name: escapeHtml(singleName) })}${metaSuffix}
            </div>
        `;
    }

    const fileNameRowHtml = isBatch ? '' : `
        <div class="form-row">
            <label class="form-label" for="dlgAudioName">${escapeHtml(t('dlg_media_filename'))}</label>
            <div class="form-control">
                <input type="text" id="dlgAudioName" class="input-dark mono" value="${escapeHtml(`${stem}.wav`)}" data-tooltip="${escapeHtml(t('tt_dlg_audio_filename'))}" autocomplete="off" spellcheck="false">
            </div>
        </div>
    `;

    const dialog = _dlgMountDialog({
        title: isBatch
            ? t('dlg_audio_title_batch', { count: names.length })
            : t('dlg_audio_title_single'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${sourceHeaderHtml}
            <div class="form-row">
                <label class="form-label" for="dlgAudioFmt">${escapeHtml(t('dlg_audio_fmt_label'))}</label>
                <div class="form-control">
                    <select id="dlgAudioFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_audio_fmt'))}">${fmtOptions}</select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgAudioCh">${escapeHtml(t('dlg_audio_ch_label'))}</label>
                <div class="form-control">
                    <select id="dlgAudioCh" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_audio_ch'))}">${chOptions}</select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgAudioSr">${escapeHtml(t('dlg_audio_sr_label'))}</label>
                <div class="form-control">
                    <select id="dlgAudioSr" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_audio_sr'))}">${srOptions}</select>
                </div>
            </div>
            <div id="dlgAudioAudNote" class="dialog-info-box" style="display:none;">${escapeHtml(t('dlg_audio_aud_mono_note'))}</div>
            ${fileNameRowHtml}
            ${_dlgRenderDestPickerHtml('dlgAudio', defaultDestLocation, partnerLocation)}
            <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_dlg_audio_overwrite'))}">
                <input type="checkbox" id="dlgAudioOverwrite">
                <span>${escapeHtml(t('dlg_audio_overwrite'))}</span>
            </label>
            <div class="dialog-error-msg" id="dlgAudioErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(isBatch ? t('dlg_audio_ok_batch', { count: names.length }) : t('dlg_audio_ok_single'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#dlgAudioFmt');
        const chSel = dialog.querySelector('#dlgAudioCh');
        const srSel = dialog.querySelector('#dlgAudioSr');
        const audNote = dialog.querySelector('#dlgAudioAudNote');
        const nameInput = dialog.querySelector('#dlgAudioName');
        const overwriteChk = dialog.querySelector('#dlgAudioOverwrite');
        const errEl = dialog.querySelector('#dlgAudioErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let userEditedStem = false;
        let getDest = () => defaultDestLocation;
        const draftByFormat = {
            wavPcm16: getSessionAudioFormatPrefs('wavPcm16'),
            wavImaAdpcm: getSessionAudioFormatPrefs('wavImaAdpcm'),
            audImaAdpcm: getSessionAudioFormatPrefs('audImaAdpcm')
        };

        const getFmtExt = () => {
            const found = AUDIO_OUTPUT_FORMATS.find((f) => f.id === fmtSel.value);
            return found ? found.ext : '.wav';
        };

        const sourceIsStereo = Boolean(audioInfo && Number(audioInfo.channels) > 1);

        const syncFormatUi = () => {
            const curFmt = fmtSel.value;
            const isAud = curFmt === 'audImaAdpcm';
            audNote.style.display = (isAud && sourceIsStereo) ? 'block' : 'none';
            const fmtPrefs = draftByFormat[curFmt] || getSessionAudioFormatPrefs(curFmt);
            if (chSel) {
                chSel.value = isAud ? 'mono' : fmtPrefs.channelMode;
                chSel.disabled = isAud;
            }
            if (srSel) {
                srSel.value = String(fmtPrefs.sampleRate);
            }
            if (nameInput) {
                const ext = getFmtExt();
                if (!userEditedStem) {
                    nameInput.value = `${stem}${ext}`;
                } else {
                    const cur = _dlgSplitStemExt(nameInput.value.trim());
                    if (cur.stem) {
                        nameInput.value = `${cur.stem}${ext}`;
                    }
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
            if (nameInput) {
                const isArchiveDest = isMixLocation(destLoc) || isBagLocation(destLoc);
                const err = _dlgValidateFileName(nameInput.value, { isMixEntry: isArchiveDest });
                if (err) {
                    errEl.textContent = err;
                    btnOk.disabled = true;
                    return false;
                }
                if (isBagLocation(destLoc)) {
                    const baseStem = _dlgSplitStemExt(nameInput.value.trim()).stem;
                    if (baseStem.length > 15 || !/^[\x20-\x7E]+$/.test(baseStem)) {
                        errEl.textContent = t('dlg_audio_err_bag_stem');
                        btnOk.disabled = true;
                        return false;
                    }
                }
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        getDest = _dlgBindDestPicker(dialog, 'dlgAudio', defaultDestLocation, partnerLocation, validate);

        if (chSel) {
            chSel.addEventListener('change', () => {
                const curFmt = fmtSel.value;
                if (curFmt !== 'audImaAdpcm' && draftByFormat[curFmt]) {
                    draftByFormat[curFmt].channelMode = chSel.value;
                }
            });
        }

        if (srSel) {
            srSel.addEventListener('change', () => {
                const curFmt = fmtSel.value;
                if (draftByFormat[curFmt]) {
                    draftByFormat[curFmt].sampleRate = Number(srSel.value) || 0;
                }
            });
        }

        fmtSel.addEventListener('change', () => {
            syncFormatUi();
            validate();
        });

        if (nameInput) {
            nameInput.addEventListener('input', () => {
                userEditedStem = true;
                validate();
            });
            nameInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                }
            });
        }

        const submit = () => {
            if (!validate()) return;
            let fileName = null;
            if (nameInput) {
                fileName = nameInput.value.trim();
                const ext = getFmtExt();
                if (!fileName.toLowerCase().endsWith(ext)) {
                    fileName += ext;
                }
            }
            const rawSr = Number(srSel.value);
            const targetSampleRate = (Number.isFinite(rawSr) && rawSr > 0) ? rawSr : null;
            const resolvedCh = fmtSel.value === 'audImaAdpcm' ? 'mono' : (chSel.value || 'mono');
            if (draftByFormat[fmtSel.value]) {
                draftByFormat[fmtSel.value].channelMode = resolvedCh;
                draftByFormat[fmtSel.value].sampleRate = Number.isFinite(rawSr) ? rawSr : 0;
            }
            Object.keys(draftByFormat).forEach((fid) => {
                saveSessionAudioFormatPrefs(fid, draftByFormat[fid], { rememberFormat: fid === fmtSel.value });
            });
            finish({
                outputFormat: fmtSel.value,
                channelMode: resolvedCh,
                targetSampleRate,
                fileName,
                destLocation: getDest(),
                overwrite: !!overwriteChk.checked
            });
        };

        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        syncFormatUi();
        requestAnimationFrame(() => {
            if (nameInput) {
                nameInput.focus();
                const parts = _dlgSplitStemExt(nameInput.value);
                nameInput.setSelectionRange(0, parts.stem.length);
            } else {
                fmtSel.focus();
            }
            validate();
        });
    });
}

/* ==========================================================================
   CREATE AUDIO BANK (.BAG / .IDX) DIALOG
   ========================================================================== */

export function showCreateBagDialog({ parentLocation = null } = {}) {
    const parentTip = _dlgDestFullTooltip(parentLocation);
    const inMix = isMixLocation(parentLocation);

    const dialog = _dlgMountDialog({
        title: t('dlg_bag_create_title'),
        bodyHtml: `
            <div class="form-field-stack">
                <label>${escapeHtml(t('dlg_bag_create_dest'))}</label>
                <div class="dialog-path-pill" data-tooltip="${escapeHtml(parentTip)}">${escapeHtml(parentTip)}</div>
            </div>
            <div class="form-field-stack">
                <label for="dlgBagBaseName">${escapeHtml(t('dlg_bag_create_name'))}</label>
                <input type="text" id="dlgBagBaseName" class="input-dark mono" value="audio" placeholder="${escapeHtml(t('dlg_bag_create_ph'))}" data-tooltip="${escapeHtml(t('tt_dlg_bag_name'))}" autocomplete="off" spellcheck="false">
                <div class="dialog-error-msg" id="dlgBagErr"></div>
            </div>
            <div class="dialog-info-box" id="dlgBagPreview"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_bag_create_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const input = dialog.querySelector('#dlgBagBaseName');
        const errEl = dialog.querySelector('#dlgBagErr');
        const previewEl = dialog.querySelector('#dlgBagPreview');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const validate = () => {
            const base = _dlgStripBagExt(input.value);
            const err = _dlgValidateFileName(base, { isMixEntry: inMix });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            const shownBase = base || 'audio';
            previewEl.innerHTML = t('dlg_bag_create_preview_html', {
                bag: escapeHtml(`${shownBase}.bag`),
                idx: escapeHtml(`${shownBase}.idx`)
            });
            return !err;
        };

        const submit = () => {
            if (!validate()) return;
            finish({ baseName: _dlgStripBagExt(input.value) });
        };

        input.addEventListener('input', validate);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => {
            input.focus();
            input.select();
            validate();
        });
    });
}
