/**
 * Advanced MIX Editor — File & Transfer Modal Dialogs
 */

import { formatBytes } from '../core/state.js';
import { escapeHtml } from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    _DLG_ILLEGAL_CHARS_RE,
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgApplySuffix,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgDestFullTooltip
} from './dialog_base.js';

/* ==========================================================================
   CREATE FOLDER DIALOG
   ========================================================================== */

export function showCreateFolderDialog(dirPath = '') {
    const dialog = _dlgMountDialog({
        title: t('dlg_create_folder_title'),
        bodyHtml: `
            <div class="form-field-stack">
                <label>${escapeHtml(t('dlg_create_folder_dest'))}</label>
                <div class="dialog-path-pill">${escapeHtml(dirPath)}</div>
            </div>
            <div class="form-field-stack">
                <label for="dlgFolderName">${escapeHtml(t('dlg_create_folder_name'))}</label>
                <input type="text" id="dlgFolderName" class="input-dark" value="${escapeHtml(t('dlg_create_folder_default'))}" autocomplete="off" spellcheck="false">
                <div class="dialog-error-msg" id="dlgFolderErr"></div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_create_folder_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const input = dialog.querySelector('#dlgFolderName');
        const errEl = dialog.querySelector('#dlgFolderErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const validate = () => {
            const err = _dlgValidateFileName(input.value, { isMixEntry: false });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            return !err;
        };

        const submit = () => {
            if (!validate()) return;
            finish(input.value.trim());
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

/* ==========================================================================
   RENAME DIALOG
   ========================================================================== */

export function showRenameDialog({ currentName = '', isMixEntry = false, isUnknownId = false, isDir = false } = {}) {
    const title = isUnknownId
        ? t('dlg_rename_unknown_title')
        : (isDir ? t('dlg_rename_folder_title') : (isMixEntry ? t('dlg_rename_mix_title') : t('dlg_rename_file_title')));

    const hintHtml = isUnknownId
        ? `<div class="dialog-info-box">${escapeHtml(t('dlg_rename_unknown_hint'))}</div>`
        : (isMixEntry
            ? `<div class="dialog-info-box">${escapeHtml(t('dlg_rename_mix_hint'))}</div>`
            : '');

    const dialog = _dlgMountDialog({
        title,
        bodyHtml: `
            ${hintHtml}
            <div class="form-field-stack">
                <label for="dlgRenameInput">${escapeHtml(t('dlg_rename_label'))}</label>
                <input type="text" id="dlgRenameInput" class="input-dark mono" value="${escapeHtml(currentName)}" autocomplete="off" spellcheck="false">
                <div class="dialog-error-msg" id="dlgRenameErr"></div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_rename_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const input = dialog.querySelector('#dlgRenameInput');
        const errEl = dialog.querySelector('#dlgRenameErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const validate = () => {
            const err = _dlgValidateFileName(input.value, { isMixEntry });
            errEl.textContent = err || '';
            btnOk.disabled = !!err;
            return !err;
        };

        const submit = () => {
            if (!validate()) return;
            const next = input.value.trim();
            if (next === currentName) {
                finish(null);
                return;
            }
            finish(next);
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
            if (isDir || isUnknownId) {
                input.select();
            } else {
                const { stem } = _dlgSplitStemExt(input.value);
                input.setSelectionRange(0, stem.length);
            }
            validate();
        });
    });
}

/* ==========================================================================
   DUPLICATE DIALOG (SINGLE EDITABLE NAME & BATCH SUFFIX PREVIEW)
   ========================================================================== */

export function showDuplicateDialog({ items = [], isMix = false, allowSameName = false } = {}) {
    const names = Array.isArray(items)
        ? items.map((it) => (typeof it === 'string' ? it : String(it.name || '')))
        : [];
    if (names.length === 0) return Promise.resolve(null);

    if (names.length === 1) {
        const orig = names[0];
        const suggested = _dlgApplySuffix(orig, '_copy');
        const dialog = _dlgMountDialog({
            title: isMix ? t('dlg_dup_mix_title') : t('dlg_dup_item_title'),
            bodyHtml: `
                <div class="form-field-stack">
                    <label>${escapeHtml(t('dlg_dup_source'))}</label>
                    <div class="dialog-path-pill">${escapeHtml(orig)}</div>
                </div>
                <div class="form-field-stack">
                    <label for="dlgDupSingle">${escapeHtml(t('dlg_dup_new_name'))}</label>
                    <input type="text" id="dlgDupSingle" class="input-dark mono" value="${escapeHtml(suggested)}" autocomplete="off" spellcheck="false">
                    <div class="dialog-error-msg" id="dlgDupErr"></div>
                </div>
            `,
            footerHtml: `
                <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
                <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_dup_ok'))}</button>
            `
        });

        return _dlgRunModal(dialog, null, (finish) => {
            const input = dialog.querySelector('#dlgDupSingle');
            const errEl = dialog.querySelector('#dlgDupErr');
            const btnOk = dialog.querySelector('#dlgBtnOk');
            const btnCancel = dialog.querySelector('#dlgBtnCancel');

            const validate = () => {
                const err = _dlgValidateFileName(input.value, { isMixEntry: isMix });
                if (!err && !allowSameName && input.value.trim().toLowerCase() === orig.toLowerCase()) {
                    errEl.textContent = t('dlg_dup_err_same_name');
                    btnOk.disabled = true;
                    return false;
                }
                errEl.textContent = err || '';
                btnOk.disabled = !!err;
                return !err;
            };

            const submit = () => {
                if (!validate()) return;
                finish({ mode: 'single', newName: input.value.trim() });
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
                const { stem } = _dlgSplitStemExt(input.value);
                input.setSelectionRange(0, stem.length);
                validate();
            });
        });
    }

    // Batch duplicate mode (N > 1 items)
    const dialog = _dlgMountDialog({
        title: t('dlg_dup_batch_title', { count: names.length }),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="dlgDupSuffix">${escapeHtml(t('dlg_dup_suffix_label'))}</label>
                <div class="form-control">
                    <input type="text" id="dlgDupSuffix" class="input-dark mono" value="_copy" autocomplete="off" spellcheck="false">
                </div>
            </div>
            <div class="suffix-chips">
                <button type="button" class="suffix-chip-btn" data-suffix="_copy">_copy</button>
                <button type="button" class="suffix-chip-btn" data-suffix="_2">_2</button>
                <button type="button" class="suffix-chip-btn" data-suffix="_bak">_bak</button>
                <button type="button" class="suffix-chip-btn" data-suffix="_alt">_alt</button>
            </div>
            <div class="form-field-stack">
                <label>${escapeHtml(t('dlg_dup_preview_label', { count: names.length }))}</label>
                <div class="dialog-preview-list" id="dlgDupPreview"></div>
            </div>
            <div class="dialog-error-msg" id="dlgDupErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_dup_batch_ok', { count: names.length }))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const suffixInput = dialog.querySelector('#dlgDupSuffix');
        const previewEl = dialog.querySelector('#dlgDupPreview');
        const errEl = dialog.querySelector('#dlgDupErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const renderPreview = () => {
            const suffix = suffixInput.value;
            let err = null;
            if (!suffix || !suffix.trim()) {
                err = t('dlg_dup_err_suffix_empty');
            } else if (_DLG_ILLEGAL_CHARS_RE.test(suffix)) {
                err = t('dlg_dup_err_suffix_illegal');
            }

            errEl.textContent = err || '';
            btnOk.disabled = !!err;

            const shown = names.slice(0, 50);
            const rowsHtml = shown.map((orig) => {
                const next = _dlgApplySuffix(orig, suffix || '');
                return `
                    <div class="dialog-preview-row">
                        <span>${escapeHtml(orig)}</span>
                        <span class="arrow">→</span>
                        <span class="new-name">${escapeHtml(next)}</span>
                    </div>
                `;
            }).join('');
            const extra = names.length > 50
                ? `<div class="dialog-preview-row"><em>${escapeHtml(t('dlg_preview_more', { count: names.length - 50 }))}</em></div>`
                : '';
            previewEl.innerHTML = rowsHtml + extra;
        };

        const submit = () => {
            renderPreview();
            if (btnOk.disabled) return;
            finish({ mode: 'batch', suffix: suffixInput.value });
        };

        dialog.querySelectorAll('.suffix-chip-btn').forEach((chip) => {
            chip.addEventListener('click', () => {
                suffixInput.value = chip.getAttribute('data-suffix') || '_copy';
                renderPreview();
                suffixInput.focus();
            });
        });

        suffixInput.addEventListener('input', renderPreview);
        suffixInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        requestAnimationFrame(() => {
            renderPreview();
            suffixInput.focus();
            suffixInput.select();
        });
    });
}

/* ==========================================================================
   CONFIRM DELETE DIALOG
   ========================================================================== */

export function showConfirmDeleteDialog({ count = 0, names = [], isMix = false, location = null, locationPath = '' } = {}) {
    const total = count || names.length;
    const shown = names.slice(0, 12);
    const fullPath = String(locationPath || (location ? _dlgDestFullTooltip(location) : '') || '').trim();
    const locHtml = fullPath
        ? `
            <div class="dialog-delete-location">
                <span class="dialog-delete-location-label">${escapeHtml(t('dlg_delete_location'))}</span>
                <div class="dialog-path-pill dialog-delete-location-path" data-tooltip="${escapeHtml(fullPath)}">${escapeHtml(fullPath)}</div>
            </div>
        `
        : '';
    const listHtml = shown.length > 0
        ? `<div class="dialog-preview-list">${shown.map((n) => `<div class="dialog-preview-row"><span class="new-name">${escapeHtml(n)}</span></div>`).join('')}${total > shown.length ? `<div class="dialog-preview-row"><em>${escapeHtml(t('dlg_preview_more', { count: total - shown.length }))}</em></div>` : ''}</div>`
        : '';

    const warnKey = isMix
        ? (total === 1 ? 'dlg_del_mix_warn_one_html' : 'dlg_del_mix_warn_many_html')
        : (total === 1 ? 'dlg_del_disk_warn_one_html' : 'dlg_del_disk_warn_many_html');
    const warnText = t(warnKey, { count: total });

    const dialog = _dlgMountDialog({
        title: isMix ? t('dlg_del_mix_title') : t('dlg_del_disk_title'),
        headerClass: 'dialog-header-danger',
        bodyHtml: `
            <div class="dialog-danger-box">${warnText}</div>
            ${locHtml}
            ${listHtml}
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-danger" id="dlgBtnOk">${escapeHtml(t('dlg_del_ok', { count: total }))}</button>
        `
    });

    return _dlgRunModal(dialog, false, (finish) => {
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        btnOk.addEventListener('click', () => finish(true));
        btnCancel.addEventListener('click', () => finish(false));
        requestAnimationFrame(() => btnCancel.focus());
    });
}

/* ==========================================================================
   CONFIRM MOVE DIALOG (DISK FOLDERS / FILES)
   ========================================================================== */

export function showConfirmMoveDialog({ count = 0, names = [], sourceLocation = null, destLocation = null, sourcePath = '', destPath = '', isArchiveInvolved = false } = {}) {
    const total = count || names.length;
    const shown = names.slice(0, 12);
    const fullSrc = String(sourcePath || (sourceLocation ? _dlgDestFullTooltip(sourceLocation) : '') || '').trim();
    const fullDst = String(destPath || (destLocation ? _dlgDestFullTooltip(destLocation) : '') || '').trim();

    const srcHtml = fullSrc
        ? `
            <div class="dialog-delete-location">
                <span class="dialog-delete-location-label">${escapeHtml(t('dlg_move_from'))}</span>
                <div class="dialog-path-pill dialog-delete-location-path" data-tooltip="${escapeHtml(fullSrc)}">${escapeHtml(fullSrc)}</div>
            </div>
        `
        : '';
    const dstHtml = fullDst
        ? `
            <div class="dialog-delete-location">
                <span class="dialog-delete-location-label">${escapeHtml(t('dlg_move_to'))}</span>
                <div class="dialog-path-pill dialog-delete-location-path" data-tooltip="${escapeHtml(fullDst)}">${escapeHtml(fullDst)}</div>
            </div>
        `
        : '';
    const listHtml = shown.length > 0
        ? `<div class="dialog-preview-list">${shown.map((n) => `<div class="dialog-preview-row"><span class="new-name">${escapeHtml(n)}</span></div>`).join('')}${total > shown.length ? `<div class="dialog-preview-row"><em>${escapeHtml(t('dlg_preview_more', { count: total - shown.length }))}</em></div>` : ''}</div>`
        : '';

    const warnKey = isArchiveInvolved
        ? (total === 1 ? 'dlg_move_archive_warn_one_html' : 'dlg_move_archive_warn_many_html')
        : (total === 1 ? 'dlg_move_disk_warn_one_html' : 'dlg_move_disk_warn_many_html');
    const warnText = t(warnKey, { count: total });

    const dialog = _dlgMountDialog({
        title: t('dlg_move_disk_title'),
        headerClass: 'dialog-header-warning',
        bodyHtml: `
            <div class="dialog-warning-box">${warnText}</div>
            ${srcHtml}
            ${dstHtml}
            ${listHtml}
            <label class="checkbox-row">
                <input type="checkbox" id="dlgMoveSkipConfirm">
                <span>${escapeHtml(t('dlg_move_dont_ask'))}</span>
            </label>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_move_ok', { count: total }))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        const skipChk = dialog.querySelector('#dlgMoveSkipConfirm');
        btnOk.addEventListener('click', () => finish({
            confirmed: true,
            disableFutureConfirm: Boolean(skipChk && skipChk.checked)
        }));
        btnCancel.addEventListener('click', () => finish(null));
        requestAnimationFrame(() => btnOk.focus());
    });
}

/* ==========================================================================
   CONFLICT RESOLUTION DIALOG
   ========================================================================== */

export function showConflictDialog({ conflicts = [], isMixDest = false, isSameContainer = false } = {}) {
    if (!Array.isArray(conflicts) || conflicts.length === 0) {
        return Promise.resolve(null);
    }

    const defaultAction = isSameContainer ? 'keepBoth' : 'overwrite';

    const itemsHtml = conflicts.map((c, idx) => {
        const srcName = c.sourceName || c.source_name || '';
        const suffixName = c.suggestedSuffixName || c.suggested_suffix_name || _dlgApplySuffix(srcName, '_copy');
        const existingSize = c.existingSize ?? c.existing_size ?? 0;
        const sourceSize = c.sourceSize ?? c.source_size ?? 0;
        const isUnknownId = !!(c.isUnknownId ?? c.is_unknown_id);
        const showCustom = defaultAction === 'keepBoth' || isUnknownId;

        return `
            <div class="conflict-item" data-conflict-idx="${idx}">
                <div class="conflict-item-top">
                    <span class="conflict-item-name" data-tooltip="${escapeHtml(srcName)}">${escapeHtml(srcName)}</span>
                    <span class="conflict-item-sizes">${escapeHtml(t('dlg_conflict_sizes', { source: formatBytes(sourceSize), existing: formatBytes(existingSize) }))}</span>
                </div>
                ${isUnknownId ? `<div class="dialog-warning-box">${escapeHtml(t('dlg_conflict_unknown_warn'))}</div>` : ''}
                <div class="conflict-item-controls">
                    <select class="select-dark conflict-action-select" data-role="action">
                        <option value="overwrite" ${defaultAction === 'overwrite' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_overwrite'))}</option>
                        <option value="keepBoth" ${defaultAction === 'keepBoth' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_keep_both'))}</option>
                        <option value="skip" ${defaultAction === 'skip' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_act_skip'))}</option>
                    </select>
                    <input type="text" class="input-dark mono conflict-custom-name" data-role="customName"
                        value="${escapeHtml(isUnknownId ? '' : suffixName)}"
                        placeholder="${escapeHtml(isUnknownId ? t('dlg_conflict_ph_unknown') : t('dlg_conflict_ph_suffix'))}"
                        style="display:${showCustom ? 'block' : 'none'};"
                        autocomplete="off" spellcheck="false">
                </div>
            </div>
        `;
    }).join('');

    const applyAllBar = conflicts.length > 1 ? `
        <div class="conflict-apply-all">
            <label class="checkbox-row">
                <input type="checkbox" id="dlgConflictApplyAll">
                <span>${escapeHtml(t('dlg_conflict_apply_all', { count: conflicts.length }))}</span>
            </label>
            <select id="dlgConflictMasterAction" class="select-dark" style="width:210px;" disabled>
                <option value="overwrite" ${defaultAction === 'overwrite' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_all_overwrite'))}</option>
                <option value="keepBoth" ${defaultAction === 'keepBoth' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_all_keep_both'))}</option>
                <option value="skip" ${defaultAction === 'skip' ? 'selected' : ''}>${escapeHtml(t('dlg_conflict_all_skip'))}</option>
            </select>
        </div>
    ` : '';

    const introText = isSameContainer
        ? t('dlg_conflict_intro_same')
        : (isMixDest ? t('dlg_conflict_intro_mix') : t('dlg_conflict_intro_disk'));

    const dialog = _dlgMountDialog({
        title: conflicts.length === 1
            ? t('dlg_conflict_title_one')
            : t('dlg_conflict_title_many', { count: conflicts.length }),
        headerClass: 'dialog-header-warning',
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-warning-box">${escapeHtml(introText)}</div>
            ${applyAllBar}
            <div class="conflict-list" id="dlgConflictList">${itemsHtml}</div>
            <div class="dialog-error-msg" id="dlgConflictErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_conflict_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const applyAllChk = dialog.querySelector('#dlgConflictApplyAll');
        const masterSel = dialog.querySelector('#dlgConflictMasterAction');
        const errEl = dialog.querySelector('#dlgConflictErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        const itemEls = Array.from(dialog.querySelectorAll('.conflict-item'));

        const syncRowVisibility = (rowEl, idx) => {
            const c = conflicts[idx];
            const isUnknownId = !!(c.isUnknownId ?? c.is_unknown_id);
            const actionSel = rowEl.querySelector('[data-role="action"]');
            const customInput = rowEl.querySelector('[data-role="customName"]');
            const needsName = actionSel.value === 'keepBoth';
            customInput.style.display = needsName ? 'block' : 'none';
            if (needsName && isUnknownId && !customInput.value.trim()) {
                customInput.placeholder = t('dlg_conflict_ph_unknown_req');
            }
        };

        const validate = () => {
            errEl.textContent = '';
            for (let i = 0; i < itemEls.length; i++) {
                const action = itemEls[i].querySelector('[data-role="action"]').value;
                const customInput = itemEls[i].querySelector('[data-role="customName"]');
                const c = conflicts[i];
                const isUnknownId = !!(c.isUnknownId ?? c.is_unknown_id);
                if (action === 'keepBoth') {
                    const val = customInput.value.trim();
                    if (isUnknownId && !val) {
                        errEl.textContent = t('dlg_conflict_err_unknown_req', { name: c.sourceName || c.source_name || '' });
                        btnOk.disabled = true;
                        return false;
                    }
                    if (val) {
                        const nameErr = _dlgValidateFileName(val, { isMixEntry: isMixDest });
                        if (nameErr) {
                            errEl.textContent = `${c.sourceName || c.source_name}: ${nameErr}`;
                            btnOk.disabled = true;
                            return false;
                        }
                    }
                }
            }
            btnOk.disabled = false;
            return true;
        };

        itemEls.forEach((rowEl, idx) => {
            const actionSel = rowEl.querySelector('[data-role="action"]');
            const customInput = rowEl.querySelector('[data-role="customName"]');
            actionSel.addEventListener('change', () => {
                syncRowVisibility(rowEl, idx);
                validate();
            });
            customInput.addEventListener('input', validate);
            syncRowVisibility(rowEl, idx);
        });

        if (applyAllChk && masterSel) {
            const syncMaster = () => {
                const enabled = applyAllChk.checked;
                masterSel.disabled = !enabled;
                if (enabled) {
                    const val = masterSel.value;
                    itemEls.forEach((rowEl, idx) => {
                        const actionSel = rowEl.querySelector('[data-role="action"]');
                        actionSel.value = val;
                        actionSel.disabled = true;
                        syncRowVisibility(rowEl, idx);
                    });
                } else {
                    itemEls.forEach((rowEl) => {
                        rowEl.querySelector('[data-role="action"]').disabled = false;
                    });
                }
                validate();
            };
            applyAllChk.addEventListener('change', syncMaster);
            masterSel.addEventListener('change', syncMaster);
        }

        btnOk.addEventListener('click', () => {
            if (!validate()) return;
            const resolutions = itemEls.map((rowEl, idx) => {
                const c = conflicts[idx];
                const action = rowEl.querySelector('[data-role="action"]').value;
                const customRaw = rowEl.querySelector('[data-role="customName"]').value.trim();
                return {
                    sourceName: c.sourceName || c.source_name,
                    action,
                    customName: action === 'keepBoth' && customRaw ? customRaw : null
                };
            });

            const allSame = resolutions.every((r) => r.action === resolutions[0].action && !r.customName);
            const policy = (applyAllChk && applyAllChk.checked && allSame)
                ? masterSel.value
                : 'ask';

            finish({ policy, resolutions });
        });

        btnCancel.addEventListener('click', () => finish(null));
        validate();
    });
}

/* ==========================================================================
   SWAP LOCKED DIALOG (4-BARRIER ATOMIC WRITE RECOVERY)
   ========================================================================== */

export function showSwapLockedDialog({ message = '', targetPath = '' } = {}) {
    const dialog = _dlgMountDialog({
        title: t('dlg_swap_title'),
        headerClass: 'dialog-header-warning',
        bodyHtml: `
            <div class="dialog-warning-box">${escapeHtml(t('dlg_swap_warn'))}</div>
            <div class="form-field-stack">
                <label>${escapeHtml(t('dlg_swap_dest_label'))}</label>
                <div class="dialog-path-pill">${escapeHtml(targetPath)}</div>
            </div>
            ${message ? `<div class="dialog-danger-box">${escapeHtml(message)}</div>` : ''}
            <div class="dialog-info-box">${t('dlg_swap_info_html')}</div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_swap_cancel'))}</button>
            <button type="button" class="btn btn-primary" id="dlgBtnSaveCopy">${escapeHtml(t('dlg_swap_save_copy'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnRetry">${escapeHtml(t('dlg_swap_retry'))}</button>
        `
    });

    return _dlgRunModal(dialog, 'cancel', (finish) => {
        dialog.querySelector('#dlgBtnRetry').addEventListener('click', () => finish('retry'));
        dialog.querySelector('#dlgBtnSaveCopy').addEventListener('click', () => finish('saveCopy'));
        dialog.querySelector('#dlgBtnCancel').addEventListener('click', () => finish('cancel'));
    });
}
