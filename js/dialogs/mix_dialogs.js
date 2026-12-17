/**
 * Advanced MIX Editor — MIX Creation, Properties & Diagnostics/Repair Dialogs
 */

import { MIX_EXTENSIONS, MIX_GAMES } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { formatBytes, resolveProfileForLocation } from '../core/state.js';
import { escapeHtml } from '../core/ui.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgDestFullTooltip
} from './dialog_base.js';

function _dlgFormatNumber(n) {
    const num = Number(n || 0);
    const locale = getCurrentLanguage() || 'en';
    try {
        return num.toLocaleString(locale);
    } catch (_) {
        return num.toLocaleString('en');
    }
}

/* ==========================================================================
   CREATE MIX DIALOG
   ========================================================================== */

export function showCreateMixDialog(dirPath = '', defaultGame = null) {
    let initialGame = defaultGame;
    if (!initialGame && dirPath) {
        const matched = resolveProfileForLocation({ kind: 'dir', path: dirPath });
        if (matched && MIX_GAMES.some((g) => g.id === matched.game)) {
            initialGame = matched.game;
        }
    }
    if (!MIX_GAMES.some((g) => g.id === initialGame)) {
        initialGame = 'ra2';
    }

    const gameOptions = MIX_GAMES.map(
        (g) => `<option value="${g.id}" ${g.id === initialGame ? 'selected' : ''}>${escapeHtml(g.label)}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('dlg_create_mix_title'),
        bodyHtml: `
            <div class="form-field-stack">
                <label>${escapeHtml(t('dlg_create_mix_dest'))}</label>
                <div class="dialog-path-pill">${escapeHtml(dirPath)}</div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgMixName">${escapeHtml(t('dlg_create_mix_name'))}</label>
                <div class="form-control">
                    <input type="text" id="dlgMixName" class="input-dark mono" value="${escapeHtml(t('dlg_create_mix_default_name'))}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgMixGame">${escapeHtml(t('dlg_create_mix_game'))}</label>
                <div class="form-control">
                    <select id="dlgMixGame" class="select-dark">${gameOptions}</select>
                </div>
            </div>
            <div class="form-field-stack">
                <label class="checkbox-row checkbox-row-stacked" data-tooltip="${escapeHtml(t('tt_create_mix_lmd'))}">
                    <input type="checkbox" id="dlgMixLmd" checked>
                    <span class="dlg-checkbox-text">
                        <span>${t('dlg_create_mix_lmd_html')}</span>
                        <span class="dlg-checkbox-hint">${escapeHtml(t('dlg_create_mix_lmd_hint'))}</span>
                    </span>
                </label>
            </div>
            <details class="dlg-advanced-details" id="dlgMixAdvanced">
                <summary data-tooltip="${escapeHtml(t('tt_create_mix_advanced'))}">${escapeHtml(t('dlg_create_mix_advanced'))}</summary>
                <div class="dlg-advanced-body">
                    <label class="checkbox-row checkbox-row-stacked" id="dlgMixEncRow" data-tooltip="${escapeHtml(t('tt_create_mix_enc'))}">
                        <input type="checkbox" id="dlgMixEnc">
                        <span class="dlg-checkbox-text">
                            <span>${escapeHtml(t('dlg_create_mix_enc'))}</span>
                            <span class="dlg-checkbox-hint">${escapeHtml(t('dlg_create_mix_enc_hint'))}</span>
                        </span>
                    </label>
                    <label class="checkbox-row checkbox-row-stacked" id="dlgMixShaRow" data-tooltip="${escapeHtml(t('tt_create_mix_sha'))}">
                        <input type="checkbox" id="dlgMixSha">
                        <span class="dlg-checkbox-text">
                            <span>${escapeHtml(t('dlg_create_mix_sha'))}</span>
                            <span class="dlg-checkbox-hint">${escapeHtml(t('dlg_create_mix_sha_hint'))}</span>
                        </span>
                    </label>
                </div>
            </details>
            <div class="dialog-info-box" id="dlgMixFormatHint"></div>
            <div class="dialog-error-msg" id="dlgMixErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_create_mix_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const nameInput = dialog.querySelector('#dlgMixName');
        const gameSel = dialog.querySelector('#dlgMixGame');
        const encChk = dialog.querySelector('#dlgMixEnc');
        const shaChk = dialog.querySelector('#dlgMixSha');
        const lmdChk = dialog.querySelector('#dlgMixLmd');
        const encRow = dialog.querySelector('#dlgMixEncRow');
        const shaRow = dialog.querySelector('#dlgMixShaRow');
        const hintEl = dialog.querySelector('#dlgMixFormatHint');
        const errEl = dialog.querySelector('#dlgMixErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const syncGameConstraints = () => {
            const g = gameSel.value;
            const isTd = g === 'td';
            encChk.disabled = isTd;
            shaChk.disabled = isTd;
            encRow.classList.toggle('disabled', isTd);
            shaRow.classList.toggle('disabled', isTd);
            if (isTd) {
                encChk.checked = false;
                shaChk.checked = false;
                hintEl.textContent = t('dlg_create_mix_hint_td');
            } else if (g === 'ra1') {
                hintEl.textContent = t('dlg_create_mix_hint_ra1');
            } else {
                hintEl.textContent = t('dlg_create_mix_hint_crc');
            }
        };

        const validate = () => {
            const err = _dlgValidateFileName(nameInput.value, { isMixEntry: false });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            return !err;
        };

        const submit = () => {
            if (!validate()) return;
            let fileName = nameInput.value.trim();
            const lower = fileName.toLowerCase();
            const hasMixExt = MIX_EXTENSIONS.some((ext) => lower.endsWith(ext));
            if (!hasMixExt) {
                fileName += '.mix';
            }
            const game = gameSel.value;
            const isTd = game === 'td';
            finish({
                fileName,
                game,
                encrypted: !isTd && encChk.checked,
                checksum: !isTd && shaChk.checked,
                includeLmd: lmdChk.checked
            });
        };

        gameSel.addEventListener('change', syncGameConstraints);
        nameInput.addEventListener('input', validate);
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        syncGameConstraints();
        requestAnimationFrame(() => {
            nameInput.focus();
            const { stem } = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   MIX PROPERTIES DIALOG
   ========================================================================== */

export function showMixPropertiesDialog(mixMeta, location) {
    const m = mixMeta || {};
    const currentGame = MIX_GAMES.some((g) => g.id === m.game) ? m.game : 'ra2';
    const gameOptions = MIX_GAMES.map(
        (g) => `<option value="${g.id}" ${g.id === currentGame ? 'selected' : ''}>${escapeHtml(g.label)}</option>`
    ).join('');

    const warningsHtml = Array.isArray(m.warnings) && m.warnings.length > 0
        ? `<div class="dialog-warning-box"><strong>${escapeHtml(t('dlg_mix_prop_warnings_title'))}</strong><br>${m.warnings.map((w) => escapeHtml(w)).join('<br>')}</div>`
        : '';

    const dialog = _dlgMountDialog({
        title: t('dlg_mix_prop_title', { name: m.displayName || '' }),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-path-pill" data-tooltip="${escapeHtml(m.rootPath || '')}">
                ${escapeHtml(m.rootPath || '')}${m.chainLabel && m.chainLabel !== m.displayName ? `  (${escapeHtml(m.chainLabel)})` : ''}
            </div>
            <div class="dialog-stats-grid">
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_mix_prop_entries'))}</span>
                    <span class="dialog-stat-value">${escapeHtml(_dlgFormatNumber(m.entryCount))}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_mix_prop_header'))}</span>
                    <span class="dialog-stat-value">${escapeHtml(m.isExtended ? t('dlg_mix_prop_header_ext') : t('dlg_mix_prop_header_classic'))}</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_mix_prop_data_size'))}</span>
                    <span class="dialog-stat-value">${escapeHtml(formatBytes(m.dataSize, 'auto'))} (${escapeHtml(_dlgFormatNumber(m.dataSize))} B)</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('dlg_mix_prop_disk_size'))}</span>
                    <span class="dialog-stat-value">${escapeHtml(formatBytes(m.fileSize, 'auto'))} (${escapeHtml(_dlgFormatNumber(m.fileSize))} B)</span>
                </div>
            </div>
            ${warningsHtml}
            <div class="form-row">
                <label class="form-label" for="dlgPropGame">${escapeHtml(t('dlg_mix_prop_game'))}</label>
                <div class="form-control">
                    <select id="dlgPropGame" class="select-dark">${gameOptions}</select>
                </div>
            </div>
            <div class="form-field-stack">
                <label class="checkbox-row" id="dlgPropEncRow" data-tooltip="${escapeHtml(t('tt_create_mix_enc'))}">
                    <input type="checkbox" id="dlgPropEnc" ${m.isEncrypted ? 'checked' : ''}>
                    <span>${escapeHtml(t('dlg_mix_prop_enc'))}</span>
                </label>
                <label class="checkbox-row" id="dlgPropShaRow" data-tooltip="${escapeHtml(t('tt_create_mix_sha'))}">
                    <input type="checkbox" id="dlgPropSha" ${m.hasChecksum ? 'checked' : ''}>
                    <span>${escapeHtml(t('dlg_mix_prop_sha'))}</span>
                </label>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_create_mix_lmd'))}">
                    <input type="checkbox" id="dlgPropLmd" ${m.hasLmd ? 'checked' : ''}>
                    <span>${escapeHtml(t('dlg_mix_prop_lmd'))}</span>
                </label>
            </div>
            <div id="dlgShaVerifyBox" class="dialog-info-box" style="display:none;"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-sm dialog-footer-spacer" id="dlgBtnVerifySha" data-tooltip="${escapeHtml(t('tt_verify_checksum'))}" ${m.hasChecksum ? '' : 'disabled'}>${escapeHtml(t('dlg_mix_prop_verify_btn'))}</button>
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_mix_prop_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const gameSel = dialog.querySelector('#dlgPropGame');
        const encChk = dialog.querySelector('#dlgPropEnc');
        const shaChk = dialog.querySelector('#dlgPropSha');
        const lmdChk = dialog.querySelector('#dlgPropLmd');
        const encRow = dialog.querySelector('#dlgPropEncRow');
        const shaRow = dialog.querySelector('#dlgPropShaRow');
        const verifyBtn = dialog.querySelector('#dlgBtnVerifySha');
        const verifyBox = dialog.querySelector('#dlgShaVerifyBox');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const syncTd = () => {
            const isTd = gameSel.value === 'td';
            encChk.disabled = isTd;
            shaChk.disabled = isTd;
            encRow.classList.toggle('disabled', isTd);
            shaRow.classList.toggle('disabled', isTd);
            if (isTd) {
                encChk.checked = false;
                shaChk.checked = false;
            }
        };

        if (m.hasChecksum && m.checksumValid !== null && m.checksumValid !== undefined) {
            verifyBox.style.display = 'block';
            verifyBox.className = m.checksumValid ? 'dialog-info-box' : 'dialog-danger-box';
            verifyBox.textContent = m.checksumValid
                ? t('dlg_mix_prop_sha_cached_ok')
                : t('dlg_mix_prop_sha_cached_bad');
        }

        verifyBtn.addEventListener('click', async () => {
            verifyBtn.disabled = true;
            verifyBox.style.display = 'block';
            verifyBox.className = 'dialog-info-box';
            verifyBox.textContent = t('dlg_mix_prop_sha_computing');
            try {
                const rep = await api.verify_mix_checksum({ location });
                if (!rep || !rep.hasChecksum) {
                    verifyBox.className = 'dialog-warning-box';
                    verifyBox.textContent = t('dlg_mix_prop_sha_absent');
                } else if (rep.valid) {
                    verifyBox.className = 'dialog-info-box';
                    verifyBox.innerHTML = t('dlg_mix_prop_sha_valid_html', { actual: escapeHtml(rep.actualHex || '') });
                } else {
                    verifyBox.className = 'dialog-danger-box';
                    verifyBox.innerHTML = t('dlg_mix_prop_sha_invalid_html', {
                        expected: escapeHtml(rep.expectedHex || ''),
                        actual: escapeHtml(rep.actualHex || '')
                    });
                }
            } catch (err) {
                verifyBox.className = 'dialog-danger-box';
                verifyBox.textContent = err && err.message ? err.message : t('dlg_mix_prop_sha_err');
            } finally {
                verifyBtn.disabled = false;
            }
        });

        gameSel.addEventListener('change', syncTd);
        syncTd();

        btnOk.addEventListener('click', () => {
            const game = gameSel.value;
            const isTd = game === 'td';
            finish({
                game,
                encrypted: !isTd && encChk.checked,
                checksum: !isTd && shaChk.checked,
                includeLmd: lmdChk.checked
            });
        });

        btnCancel.addEventListener('click', () => finish(null));
    });
}

/* ==========================================================================
   MIX DIAGNOSTICS & REPAIR DIALOG
   ========================================================================== */

export function showMixRepairDialog(arg1, arg2, arg3) {
    const isObj = !!(arg1 && arg1.diagnostics);
    const diagnostics = isObj ? arg1.diagnostics : (arg1 || {});
    const location = isObj ? arg1.location : arg2;
    const mixMeta = isObj ? (arg1.mixMeta || null) : (arg3 || null);
    const defaultEnc = !!(mixMeta && mixMeta.isEncrypted);
    const defaultSha = !!(mixMeta && mixMeta.hasChecksum);

    const headerIssues = Array.isArray(diagnostics.headerIssues) ? diagnostics.headerIssues : [];
    const orphanLmds = Array.isArray(diagnostics.orphanLmds) ? diagnostics.orphanLmds : [];
    const dupGroups = Array.isArray(diagnostics.duplicateGroups) ? diagnostics.duplicateGroups : [];
    const containerConflicts = Array.isArray(diagnostics.containerConflicts) ? diagnostics.containerConflicts : [];
    const overlapConflicts = Array.isArray(diagnostics.overlapConflicts) ? diagnostics.overlapConflicts : [];

    const lmdLabel = diagnostics.lmdStatus === 'healthy'
        ? `<span class="repair-badge-ok">${escapeHtml(t('dlg_repair_status_healthy'))}</span>`
        : (diagnostics.lmdStatus === 'recoverable'
            ? `<span class="repair-badge-warn">${escapeHtml(t(orphanLmds.length === 1 ? 'dlg_repair_lmd_recoverable_one' : 'dlg_repair_lmd_recoverable_many', { count: orphanLmds.length }))}</span>`
            : `<span class="repair-badge-err">${escapeHtml(t('dlg_repair_lmd_absent'))}</span>`);

    const headerHtml = diagnostics.headerHealthy
        ? `<span class="repair-badge-ok">${escapeHtml(t('dlg_repair_status_healthy'))}</span>`
        : `<span class="repair-badge-warn">${escapeHtml(t(headerIssues.length === 1 ? 'dlg_repair_header_issue_one' : 'dlg_repair_header_issue_many', { count: headerIssues.length }))}</span>`;

    const invalidSub = [];
    if (diagnostics.invalidEntriesCount > 0) {
        invalidSub.push(t('dlg_repair_out_of_bounds', { count: diagnostics.invalidEntriesCount }));
    }
    if (diagnostics.zeroSizeEntriesCount > 0) {
        invalidSub.push(t('dlg_repair_zero_size', { count: diagnostics.zeroSizeEntriesCount }));
    }

    const hasStructuralIssues = headerIssues.length > 0
        || diagnostics.headerHealthy === false
        || dupGroups.length > 0
        || containerConflicts.length > 0
        || overlapConflicts.length > 0
        || Number(diagnostics.invalidEntriesCount || 0) > 0;
    const isArchiveHealthy = !hasStructuralIssues && diagnostics.lmdStatus !== 'recoverable';
    const shouldOpenLmd = diagnostics.lmdStatus !== 'healthy' && orphanLmds.length > 1;

    const healthyVerdictBanner = isArchiveHealthy
        ? `<div class="dialog-success-box">${escapeHtml(t('dlg_repair_verdict_healthy'))}</div>`
        : '';

    const headerIssuesBox = headerIssues.length > 0
        ? `<div class="dialog-warning-box"><strong>${escapeHtml(t('dlg_repair_header_issues_title'))}</strong><br>${headerIssues.map((h) => escapeHtml(h)).join('<br>')}</div>`
        : '';

    const orphanLmdSection = orphanLmds.length > 0 ? `
        <details class="dlg-advanced-details" id="dlgRepairLmdDetails" ${shouldOpenLmd ? 'open' : ''}>
            <summary>${escapeHtml(t('dlg_repair_lmd_advanced_summary', { count: orphanLmds.length }))}</summary>
            <div class="dlg-advanced-body">
                <div class="dlg-checkbox-hint">${escapeHtml(t('dlg_repair_lmd_advanced_note'))}</div>
                <div class="repair-conflict-list">
                    <label class="repair-entry-row">
                        <input type="radio" name="dlgRepairLmd" value="auto" checked>
                        <span class="repair-entry-name">${escapeHtml(t('dlg_repair_lmd_auto'))}</span>
                    </label>
                    ${orphanLmds.map((cand) => {
                        const offHex = `0x${Number(cand.offsetFromBody || 0).toString(16).toUpperCase().padStart(8, '0')}`;
                        const metaText = t('dlg_repair_lmd_meta', {
                            names: cand.namesCount,
                            matched: cand.matchedIdsCount,
                            size: formatBytes(cand.size)
                        }) + (cand.isIndexedDefault ? t('dlg_repair_lmd_indexed') : '');
                        return `
                            <label class="repair-entry-row">
                                <input type="radio" name="dlgRepairLmd" value="${cand.offsetFromBody}">
                                <span class="repair-entry-name">${escapeHtml(t('dlg_repair_lmd_offset', { offset: offHex }))}</span>
                                <span class="repair-entry-meta">${escapeHtml(metaText)}</span>
                            </label>
                        `;
                    }).join('')}
                </div>
            </div>
        </details>
    ` : '';

    const fmtRef = (ref) => {
        if (!ref) return '?';
        const nm = ref.name ? `${ref.name} (${ref.idHex})` : (ref.idHex || `0x${(ref.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`);
        return nm;
    };

    const dupSection = dupGroups.length > 0 ? `
        <div class="repair-section-title">${escapeHtml(t('dlg_repair_dup_title', { count: dupGroups.length }))}</div>
        <div class="repair-conflict-list">
            ${dupGroups.map((grp, gIdx) => {
                const rangeHex = `0x${Number(grp.offset || 0).toString(16).toUpperCase()}`;
                return `
                    <div class="repair-conflict-card" data-dup-group="${gIdx}">
                        <div class="repair-conflict-header">
                            <span>${escapeHtml(t('dlg_repair_dup_range', { offset: rangeHex, size: formatBytes(grp.size) }))}</span>
                            <span>${escapeHtml(t('dlg_repair_dup_count', { count: (grp.entries || []).length }))}</span>
                        </div>
                        ${(grp.entries || []).map((e) => {
                            const meta = (e.inLmd ? t('dlg_repair_in_lmd') : t('dlg_repair_no_lmd'))
                                + (e.index === grp.recommendedIndex ? t('dlg_repair_recommended_tag') : '');
                            return `
                                <label class="repair-entry-row">
                                    <input type="radio" name="dlgRepairDup_${gIdx}" value="${e.index}" ${e.index === grp.recommendedIndex ? 'checked' : ''}>
                                    <span class="repair-entry-name">${escapeHtml(fmtRef(e))}</span>
                                    <span class="repair-entry-meta">${escapeHtml(meta)}</span>
                                </label>
                            `;
                        }).join('')}
                    </div>
                `;
            }).join('')}
        </div>
    ` : '';

    const containerSection = containerConflicts.length > 0 ? `
        <div class="repair-section-title">${escapeHtml(t('dlg_repair_container_title', { count: containerConflicts.length }))}</div>
        <div class="repair-conflict-list">
            ${containerConflicts.map((cc) => {
                const contained = cc.contained || [];
                const previewList = contained.slice(0, 6).map((c) => fmtRef(c)).join(', ');
                const moreSuffix = contained.length > 6 ? t('dlg_repair_contains_more', { count: contained.length - 6 }) : '';
                return `
                    <div class="repair-conflict-card">
                        <div class="repair-conflict-header">
                            <span>${escapeHtml(t('dlg_repair_container_wraps', { count: contained.length }))}</span>
                            <span>${escapeHtml(formatBytes(cc.container ? cc.container.size : 0))}</span>
                        </div>
                        <label class="repair-entry-row">
                            <input type="checkbox" data-repair-drop-idx="${cc.container ? cc.container.index : -1}" ${cc.recommendDropContainer ? 'checked' : ''}>
                            <span class="repair-entry-name">${escapeHtml(t('dlg_repair_drop_container', { ref: fmtRef(cc.container) }))}</span>
                            <span class="repair-entry-meta">${escapeHtml(cc.recommendDropContainer ? t('dlg_repair_recommended') : t('dlg_repair_optional'))}</span>
                        </label>
                        <div style="font-size:11px; color:var(--text-muted); padding-left:22px;">
                            ${escapeHtml(t('dlg_repair_contains_prefix', { list: previewList }) + moreSuffix)}
                        </div>
                    </div>
                `;
            }).join('')}
        </div>
    ` : '';

    const overlapSection = overlapConflicts.length > 0 ? `
        <div class="repair-section-title">${escapeHtml(t('dlg_repair_overlap_title', { count: overlapConflicts.length }))}</div>
        <div class="repair-conflict-list">
            ${overlapConflicts.map((ov) => {
                const meta = t('dlg_repair_overlaps_meta', {
                    count: (ov.overlapsWith || []).length,
                    size: formatBytes(ov.entry ? ov.entry.size : 0)
                }) + (ov.recommendDrop ? t('dlg_repair_recommended_tag') : '');
                return `
                    <label class="repair-entry-row">
                        <input type="checkbox" data-repair-drop-idx="${ov.entry ? ov.entry.index : -1}" ${ov.recommendDrop ? 'checked' : ''}>
                        <span class="repair-entry-name">${escapeHtml(t('dlg_repair_drop_entry', { ref: fmtRef(ov.entry) }))}</span>
                        <span class="repair-entry-meta">${escapeHtml(meta)}</span>
                    </label>
                `;
            }).join('')}
        </div>
    ` : '';

    const safeCopyNote = isArchiveHealthy
        ? ''
        : `<div class="dialog-info-box">${t('dlg_repair_note_safe_html')}</div>`;

    const dialog = _dlgMountDialog({
        title: t('dlg_repair_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${location ? `<div class="dialog-path-pill" data-tooltip="${escapeHtml(_dlgDestFullTooltip(location))}">${escapeHtml(_dlgDestFullTooltip(location))}</div>` : ''}
            ${healthyVerdictBanner}
            <div class="repair-summary-grid">
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('dlg_repair_card_header'))}</span>
                    <span class="repair-summary-val">${headerHtml}</span>
                </div>
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('dlg_repair_card_lmd'))}</span>
                    <span class="repair-summary-val">${lmdLabel}</span>
                </div>
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('dlg_repair_card_entries'))}</span>
                    <span class="repair-summary-val">${escapeHtml(t('dlg_repair_card_entries_val', { healthy: Number(diagnostics.healthyEntries || 0), total: Number(diagnostics.totalEntries || 0) }))}</span>
                    ${invalidSub.length > 0 ? `<span class="repair-summary-sub">${escapeHtml(invalidSub.join(' · '))}</span>` : ''}
                </div>
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('dlg_repair_card_size'))}</span>
                    <span class="repair-summary-val">${escapeHtml(formatBytes(diagnostics.originalSize))} → ${escapeHtml(formatBytes(diagnostics.estimatedRepairedSize))}</span>
                </div>
            </div>
            ${headerIssuesBox}
            ${orphanLmdSection}
            ${dupSection}
            ${containerSection}
            ${overlapSection}
            <div class="repair-section-title">${escapeHtml(t('dlg_repair_options_title'))}</div>
            <div class="form-field-stack">
                <label class="checkbox-row checkbox-row-stacked" data-tooltip="${escapeHtml(t('tt_create_mix_lmd'))}">
                    <input type="checkbox" id="dlgRepairLmdOpt" checked>
                    <span class="dlg-checkbox-text">
                        <span>${escapeHtml(t('dlg_repair_opt_lmd'))}</span>
                        <span class="dlg-checkbox-hint">${escapeHtml(t('dlg_create_mix_lmd_hint'))}</span>
                    </span>
                </label>
            </div>
            <details class="dlg-advanced-details" id="dlgRepairCopyAdvanced">
                <summary data-tooltip="${escapeHtml(t('tt_create_mix_advanced'))}">${escapeHtml(t('dlg_repair_copy_advanced'))}</summary>
                <div class="dlg-advanced-body">
                    <label class="checkbox-row checkbox-row-stacked" data-tooltip="${escapeHtml(t('tt_create_mix_enc'))}">
                        <input type="checkbox" id="dlgRepairEnc" ${defaultEnc ? 'checked' : ''}>
                        <span class="dlg-checkbox-text">
                            <span>${escapeHtml(t('dlg_repair_opt_enc'))}</span>
                            <span class="dlg-checkbox-hint">${escapeHtml(t('dlg_create_mix_enc_hint'))}</span>
                        </span>
                    </label>
                    <label class="checkbox-row checkbox-row-stacked" data-tooltip="${escapeHtml(t('tt_create_mix_sha'))}">
                        <input type="checkbox" id="dlgRepairSha" ${defaultSha ? 'checked' : ''}>
                        <span class="dlg-checkbox-text">
                            <span>${escapeHtml(t('dlg_repair_opt_sha'))}</span>
                            <span class="dlg-checkbox-hint">${escapeHtml(t('dlg_create_mix_sha_hint'))}</span>
                        </span>
                    </label>
                </div>
            </details>
            ${safeCopyNote}
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_repair_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        btnOk.addEventListener('click', () => {
            let selectedLmdOffset = null;
            const checkedLmd = dialog.querySelector('input[name="dlgRepairLmd"]:checked');
            if (checkedLmd && checkedLmd.value !== 'auto') {
                const parsed = Number(checkedLmd.value);
                if (Number.isFinite(parsed)) selectedLmdOffset = parsed;
            }

            const dropSet = new Set();

            // Duplicate groups: drop every entry except the chosen radio index
            dupGroups.forEach((grp, gIdx) => {
                const chosen = dialog.querySelector(`input[name="dlgRepairDup_${gIdx}"]:checked`);
                const keepIdx = chosen ? Number(chosen.value) : grp.recommendedIndex;
                (grp.entries || []).forEach((e) => {
                    if (e.index !== keepIdx) dropSet.add(e.index);
                });
            });

            // Container & overlap checkboxes
            dialog.querySelectorAll('input[data-repair-drop-idx]:checked').forEach((chk) => {
                const idx = Number(chk.getAttribute('data-repair-drop-idx'));
                if (Number.isInteger(idx) && idx >= 0) dropSet.add(idx);
            });

            finish({
                selectedLmdOffset,
                dropIndices: Array.from(dropSet).sort((a, b) => a - b),
                preserveEncryption: !!dialog.querySelector('#dlgRepairEnc').checked,
                includeChecksum: !!dialog.querySelector('#dlgRepairSha').checked,
                includeLmd: !!dialog.querySelector('#dlgRepairLmdOpt').checked
            });
        });

        btnCancel.addEventListener('click', () => finish(null));
    });
}
