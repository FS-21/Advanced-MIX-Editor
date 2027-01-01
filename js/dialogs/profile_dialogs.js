/**
 * Advanced MIX Editor — Saved Paths/Aliases, Presets, Shortcuts, About & Preferences Dialogs
 */

import { APP_NAME, APP_VERSION, MIX_GAMES } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { state, normalizePathKey, normalizeNewTabMode, savePersistedState } from '../core/state.js';
import {
    HOTKEY_SECTIONS,
    HOTKEY_DEFINITIONS,
    formatHotkeyDisplay,
    getHotkeyCombo,
    getShortcutDisplay,
    setHotkeyCombo,
    resetHotkey,
    resetAllHotkeys,
    isHotkeyModified,
    hasAnyModifiedHotkeys,
    getModifiedHotkeyCount,
    findHotkeyConflicts,
    eventToHotkeyCombo,
    setHotkeyRecording,
    syncMenuShortcuts
} from '../core/hotkeys.js';
import { escapeHtml, refreshTooltips, updateToolbarState, updateStatusBar } from '../core/ui.js';
import { checkForUpdates } from '../core/update_checker.js';
import { t, applyTranslations, populateLanguageSelect, setLanguage } from '../i18n/index.js';
import { _dlgMountDialog, _dlgRunModal } from './dialog_base.js';

/* ==========================================================================
   SAVE SEARCH SCOPE PRESET DIALOG
   ========================================================================== */

export function showSavePresetDialog(defaultName = '') {
    const dialog = _dlgMountDialog({
        title: t('dlg_preset_title'),
        bodyHtml: `
            <div class="form-field-stack">
                <label for="dlgPresetName">${escapeHtml(t('dlg_preset_name'))}</label>
                <input type="text" id="dlgPresetName" class="input-dark" value="${escapeHtml(defaultName)}" placeholder="${escapeHtml(t('dlg_preset_ph'))}" autocomplete="off">
                <div class="dialog-error-msg" id="dlgPresetErr"></div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_preset_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const input = dialog.querySelector('#dlgPresetName');
        const errEl = dialog.querySelector('#dlgPresetErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const validate = () => {
            const ok = input.value.trim().length > 0;
            errEl.textContent = ok ? '' : t('dlg_preset_err_empty');
            btnOk.disabled = !ok;
            return ok;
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
   KEYBOARD SHORTCUTS DIALOG
   ========================================================================== */

export function showShortcutsDialog() {
    const sectionsHtml = HOTKEY_SECTIONS.map((sec) => {
        const defs = HOTKEY_DEFINITIONS.filter((d) => d.section === sec.id);
        const rowsHtml = defs.map((def) => {
            const display = getShortcutDisplay(def.id);
            const modified = isHotkeyModified(def.id);
            const kbdCls = !display ? 'is-unbound' : (modified ? 'is-custom' : '');
            const kbdText = display || t('pref_hk_unbound');
            return `<div class="shortcut-row"><span>${escapeHtml(t(def.labelKey))}</span><kbd class="${kbdCls}">${escapeHtml(kbdText)}</kbd></div>`;
        }).join('');
        return `<div class="shortcuts-section"><h4>${escapeHtml(t(sec.labelKey))}</h4>${rowsHtml}</div>`;
    }).join('');

    const dialog = _dlgMountDialog({
        title: t('dlg_shortcuts_title'),
        dialogClass: 'dialog-wide dialog-shortcuts-ref',
        bodyHtml: `
            <div class="shortcuts-grid">
                ${sectionsHtml}
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-sm dialog-footer-spacer" id="dlgBtnCustomizeShortcuts">${escapeHtml(t('dlg_sc_btn_customize'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_btn_close'))}</button>
        `
    });

    return _dlgRunModal(dialog, undefined, (finish) => {
        const btnCustomize = dialog.querySelector('#dlgBtnCustomizeShortcuts');
        if (btnCustomize) {
            btnCustomize.addEventListener('click', () => finish('open-shortcuts-prefs'));
        }
        dialog.querySelector('#dlgBtnOk').addEventListener('click', () => finish(undefined));
    });
}

/* ==========================================================================
   ABOUT DIALOG
   ========================================================================== */

export function showAboutDialog() {
    const dialog = _dlgMountDialog({
        title: t('dlg_about_title', { appName: APP_NAME }),
        bodyHtml: `
            <div class="about-hero">
                <svg width="64" height="64" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" style="flex-shrink:0;">
                    <rect width="64" height="64" rx="14" fill="#0d0e12"/>
                    <rect x="1.5" y="1.5" width="61" height="61" rx="12.5" stroke="#00ffaa" stroke-opacity="0.45" stroke-width="1.5"/>
                    <g stroke="#00ff9d" stroke-width="1.5" stroke-linejoin="round">
                        <polygon points="32,28 50,36 32,44 14,36" fill="#00ff9d" fill-opacity="0.16"/>
                        <polyline points="14,43 32,51 50,43" stroke-opacity="0.75"/>
                        <polyline points="14,50 32,58 50,50" stroke-opacity="0.45"/>
                    </g>
                    <text x="32" y="22" text-anchor="middle" fill="#ffffff" font-family="Verdana, sans-serif" font-weight="900" font-size="17">AME</text>
                </svg>
                <div>
                    <div class="about-title">${escapeHtml(APP_NAME)} v${escapeHtml(APP_VERSION)}</div>
                    <div class="about-subtitle">${escapeHtml(t('dlg_about_subtitle'))}</div>
                </div>
            </div>
            <div class="dialog-info-box">${t('dlg_about_desc_html')}</div>
            <div class="dialog-path-pill">${escapeHtml(t('dlg_about_license'))}</div>
            <div id="dlgAboutUpdateStatus" style="display:none;"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-sm dialog-footer-spacer" id="dlgBtnAboutCheckUpdates">${escapeHtml(t('upd_btn_check'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('dlg_btn_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, undefined, (finish) => {
        const checkBtn = dialog.querySelector('#dlgBtnAboutCheckUpdates');
        const statusEl = dialog.querySelector('#dlgAboutUpdateStatus');

        if (checkBtn) {
            checkBtn.addEventListener('click', async () => {
                checkBtn.disabled = true;
                checkBtn.textContent = t('upd_checking');
                if (statusEl) {
                    statusEl.style.display = 'none';
                }
                try {
                    const res = await checkForUpdates({
                        manual: true,
                        notify: false,
                        beforeOpenModal: () => finish(undefined)
                    });
                    if (res && res.status !== 'update_available' && res.message && statusEl && dialog.isConnected) {
                        statusEl.style.display = 'block';
                        statusEl.className = res.kind === 'success'
                            ? 'dialog-success-box'
                            : (res.kind === 'warning' ? 'dialog-warning-box' : 'dialog-info-box');
                        statusEl.textContent = res.message;
                    }
                } finally {
                    if (dialog.isConnected) {
                        checkBtn.disabled = false;
                        checkBtn.textContent = t('upd_btn_check');
                    }
                }
            });
        }

        dialog.querySelector('#dlgBtnOk').addEventListener('click', () => finish(undefined));
    });
}

/* ==========================================================================
   GAME & MOD PROFILES MANAGER DIALOG
   ========================================================================== */

function _dlgGameBadge(gameId) {
    const g = String(gameId || 'other').toLowerCase();
    if (g === 'td') return 'TD';
    if (g === 'ra1') return 'RA1';
    if (g === 'ts') return 'TS';
    if (g === 'ra2') return 'RA2';
    if (g === 'yr') return 'YR';
    return '';
}

function _dlgConfirmUnsavedProfiles(hasForm, detectedCount) {
    let msg = '';
    if (hasForm && detectedCount > 0) {
        msg = t('dlg_prof_unsaved_both_msg', { count: detectedCount });
    } else if (detectedCount > 0) {
        msg = t('dlg_prof_unsaved_detect_msg', { count: detectedCount });
    } else {
        msg = t('dlg_prof_unsaved_form_msg');
    }

    const confirmDlg = _dlgMountDialog({
        title: t('dlg_prof_unsaved_title'),
        bodyHtml: `<div class="dialog-warning-box">${escapeHtml(msg)}</div>`,
        footerHtml: `
            <button type="button" class="btn btn-sm btn-cancel dialog-footer-spacer" id="dlgProfUnsavedCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-sm btn-danger" id="dlgProfUnsavedDiscard">${escapeHtml(t('dlg_prof_unsaved_discard'))}</button>
            <button type="button" class="btn btn-sm btn-accent" id="dlgProfUnsavedSave">${escapeHtml(t('dlg_prof_unsaved_save'))}</button>
        `
    });

    return _dlgRunModal(confirmDlg, 'cancel', (finishConfirm) => {
        confirmDlg.querySelector('#dlgProfUnsavedCancel').addEventListener('click', () => finishConfirm('cancel'));
        confirmDlg.querySelector('#dlgProfUnsavedDiscard').addEventListener('click', () => finishConfirm('discard'));
        confirmDlg.querySelector('#dlgProfUnsavedSave').addEventListener('click', () => finishConfirm('save'));
    });
}

export function showGameProfilesDialog() {
    let changed = false;
    let editingId = null;
    let detectedCandidates = [];
    let closingPromptOpen = false;

    const profileGames = [
        { id: 'other', label: t('dlg_prof_game_generic') },
        ...MIX_GAMES
    ];
    const gameOptionsHtml = profileGames.map(
        (g) => `<option value="${g.id}" ${g.id === 'other' ? 'selected' : ''}>${escapeHtml(g.label)}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('dlg_prof_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">${t('dlg_prof_info_html')}</div>
            <div class="form-field-stack">
                <label>${escapeHtml(t('dlg_prof_saved_label'))} (<span id="dlgProfCount">0</span>)</label>
                <div class="profiles-list-wrap" id="dlgProfList"></div>
            </div>
            <div class="profile-form-card">
                <div class="profile-form-title" id="dlgProfFormTitle">${escapeHtml(t('dlg_prof_add_title'))}</div>
                <div class="form-row">
                    <label class="form-label" for="dlgProfName">${escapeHtml(t('dlg_prof_alias_label'))}</label>
                    <div class="form-control">
                        <input type="text" id="dlgProfName" class="input-dark" placeholder="${escapeHtml(t('dlg_prof_alias_ph'))}" autocomplete="off">
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="dlgProfPath">${escapeHtml(t('dlg_prof_path_label'))}</label>
                    <div class="form-control profile-path-input-row">
                        <input type="text" id="dlgProfPath" class="input-dark mono" placeholder="C:\\Games\\..." autocomplete="off" spellcheck="false">
                        <button type="button" class="btn btn-sm" id="dlgProfBrowse">${escapeHtml(t('dlg_prof_browse'))}</button>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="dlgProfGame">${escapeHtml(t('dlg_prof_game_label'))}</label>
                    <div class="form-control">
                        <select id="dlgProfGame" class="select-dark">${gameOptionsHtml}</select>
                    </div>
                </div>
                <div style="display:flex; gap:18px; align-items:center; flex-wrap:wrap;">
                    <label class="checkbox-row">
                        <input type="checkbox" id="dlgProfIsMod">
                        <span>${escapeHtml(t('dlg_prof_is_mod'))}</span>
                    </label>
                    <label class="checkbox-row">
                        <input type="checkbox" id="dlgProfFav">
                        <span>${escapeHtml(t('dlg_prof_favorite'))}</span>
                    </label>
                    <div style="margin-left:auto; display:flex; gap:8px;">
                        <button type="button" class="btn btn-sm btn-cancel" id="dlgProfCancelEdit" style="display:none;">${escapeHtml(t('dlg_prof_cancel_edit'))}</button>
                        <button type="button" class="btn btn-sm btn-accent" id="dlgProfSave">${escapeHtml(t('dlg_prof_add_btn'))}</button>
                    </div>
                </div>
                <div class="dialog-error-msg" id="dlgProfErr"></div>
            </div>
            <div id="dlgDetectedWrap" class="detected-candidates-box" style="display:none;"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-sm dialog-footer-spacer" id="dlgBtnDetect">${escapeHtml(t('dlg_prof_detect_btn'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnDone">${escapeHtml(t('dlg_btn_close'))}</button>
        `
    });

    let requestCloseFn = null;

    return _dlgRunModal(dialog, false, (finish) => {
        const listEl = dialog.querySelector('#dlgProfList');
        const countEl = dialog.querySelector('#dlgProfCount');
        const formTitleEl = dialog.querySelector('#dlgProfFormTitle');
        const nameInput = dialog.querySelector('#dlgProfName');
        const pathInput = dialog.querySelector('#dlgProfPath');
        const browseBtn = dialog.querySelector('#dlgProfBrowse');
        const gameSel = dialog.querySelector('#dlgProfGame');
        const isModChk = dialog.querySelector('#dlgProfIsMod');
        const favChk = dialog.querySelector('#dlgProfFav');
        const saveBtn = dialog.querySelector('#dlgProfSave');
        const cancelEditBtn = dialog.querySelector('#dlgProfCancelEdit');
        const errEl = dialog.querySelector('#dlgProfErr');
        const detectBtn = dialog.querySelector('#dlgBtnDetect');
        const detectedWrap = dialog.querySelector('#dlgDetectedWrap');
        const doneBtn = dialog.querySelector('#dlgBtnDone');

        const resetForm = () => {
            editingId = null;
            formTitleEl.textContent = t('dlg_prof_add_title');
            saveBtn.textContent = t('dlg_prof_add_btn');
            cancelEditBtn.style.display = 'none';
            nameInput.value = '';
            pathInput.value = '';
            gameSel.value = 'other';
            isModChk.checked = false;
            favChk.checked = false;
            errEl.textContent = '';
            renderList();
        };

        const renderList = () => {
            const profiles = Array.isArray(state.gameProfiles) ? state.gameProfiles : [];
            countEl.textContent = String(profiles.length);

            if (profiles.length === 0) {
                listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('dlg_prof_empty'))}</div>`;
                return;
            }

            listEl.innerHTML = profiles.map((p) => {
                const isEditing = editingId === p.id;
                const modChip = p.isMod ? '<span class="meta-chip meta-chip-mod">MOD</span>' : '';
                const gBadge = _dlgGameBadge(p.game);
                const gameChip = gBadge ? `<span class="meta-chip meta-chip-game">${escapeHtml(gBadge)}</span>` : '';
                return `
                    <div class="profile-row ${isEditing ? 'editing' : ''}" data-prof-id="${escapeHtml(p.id)}">
                        <button type="button" class="history-star-btn ${p.favorite ? 'favorite' : ''}" data-prof-act="fav" data-tooltip="${escapeHtml(p.favorite ? t('dlg_prof_tt_unfav') : t('dlg_prof_tt_fav'))}">${p.favorite ? '★' : '☆'}</button>
                        <div class="profile-row-info">
                            <div class="profile-row-title">
                                <span>${escapeHtml(p.name)}</span>
                                ${gameChip}
                                ${modChip}
                            </div>
                            <div class="profile-row-path" data-tooltip="${escapeHtml(p.path)}">${escapeHtml(p.path)}</div>
                        </div>
                        <div class="profile-row-actions">
                            <button type="button" class="btn btn-sm" data-prof-act="edit">${escapeHtml(t('dlg_prof_edit_btn'))}</button>
                            <button type="button" class="history-delete-btn" data-prof-act="del" data-tooltip="${escapeHtml(t('dlg_prof_tt_del'))}">&times;</button>
                        </div>
                    </div>
                `;
            }).join('');

            refreshTooltips(listEl);

            listEl.querySelectorAll('[data-prof-act]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const row = btn.closest('.profile-row');
                    const id = row ? row.getAttribute('data-prof-id') : null;
                    const act = btn.getAttribute('data-prof-act');
                    const idx = state.gameProfiles.findIndex((p) => p.id === id);
                    if (idx === -1) return;

                    if (act === 'fav') {
                        state.gameProfiles[idx].favorite = !state.gameProfiles[idx].favorite;
                        changed = true;
                        savePersistedState(true);
                        renderList();
                    } else if (act === 'edit') {
                        const p = state.gameProfiles[idx];
                        editingId = p.id;
                        formTitleEl.textContent = t('dlg_prof_edit_title', { name: p.name });
                        saveBtn.textContent = t('dlg_prof_save_btn');
                        cancelEditBtn.style.display = 'inline-flex';
                        nameInput.value = p.name;
                        pathInput.value = p.path;
                        gameSel.value = p.game || 'other';
                        isModChk.checked = !!p.isMod;
                        favChk.checked = !!p.favorite;
                        errEl.textContent = '';
                        renderList();
                        nameInput.focus();
                    } else if (act === 'del') {
                        state.gameProfiles.splice(idx, 1);
                        if (editingId === id) {
                            editingId = null;
                            resetForm();
                        }
                        changed = true;
                        savePersistedState(true);
                        renderList();
                    }
                });
            });
        };

        const commitFormEntry = () => {
            const name = nameInput.value.trim();
            const path = pathInput.value.trim();
            if (!name) {
                errEl.textContent = t('dlg_prof_err_name');
                nameInput.focus();
                return false;
            }
            if (!path) {
                errEl.textContent = t('dlg_prof_err_path');
                pathInput.focus();
                return false;
            }

            const normNew = normalizePathKey(path);
            const dup = state.gameProfiles.find((p) => p.id !== editingId && normalizePathKey(p.path) === normNew);
            if (dup) {
                errEl.textContent = t('dlg_prof_err_dup', { name: dup.name });
                return false;
            }

            if (editingId) {
                const target = state.gameProfiles.find((p) => p.id === editingId);
                if (target) {
                    target.name = name;
                    target.path = path;
                    target.game = gameSel.value;
                    target.isMod = isModChk.checked;
                    target.favorite = favChk.checked;
                }
            } else {
                state.gameProfiles.push({
                    id: `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                    name,
                    path,
                    game: gameSel.value,
                    isMod: isModChk.checked,
                    source: 'custom',
                    favorite: favChk.checked
                });
            }

            changed = true;
            savePersistedState(true);
            resetForm();
            return true;
        };

        const importCheckedCandidates = () => {
            if (detectedWrap.style.display === 'none' || detectedCandidates.length === 0) return 0;
            let imported = 0;
            const seen = new Set(state.gameProfiles.map((p) => normalizePathKey(p.path)));
            detectedWrap.querySelectorAll('input[data-cand-idx]:checked').forEach((chk) => {
                const c = detectedCandidates[Number(chk.getAttribute('data-cand-idx'))];
                if (!c || !c.path) return;
                const k = normalizePathKey(c.path);
                if (seen.has(k)) return;
                seen.add(k);
                state.gameProfiles.push({
                    id: `prof_${Date.now().toString(36)}_${imported}_${Math.random().toString(36).slice(2, 5)}`,
                    name: String(c.name || t('dlg_prof_default_game_name')),
                    path: String(c.path),
                    game: String(c.game || 'other').toLowerCase(),
                    isMod: false,
                    source: 'detected',
                    favorite: false
                });
                imported++;
            });
            if (imported > 0) {
                changed = true;
                savePersistedState(true);
                renderList();
            }
            detectedCandidates = [];
            detectedWrap.style.display = 'none';
            return imported;
        };

        const hasPendingFormChanges = () => {
            const nameVal = nameInput.value.trim();
            const pathVal = pathInput.value.trim();
            if (!editingId) {
                return nameVal.length > 0 || pathVal.length > 0;
            }
            const orig = state.gameProfiles.find((p) => p.id === editingId);
            if (!orig) {
                return nameVal.length > 0 || pathVal.length > 0;
            }
            return nameVal !== String(orig.name || '')
                || pathVal !== String(orig.path || '')
                || gameSel.value !== String(orig.game || 'other')
                || isModChk.checked !== !!orig.isMod
                || favChk.checked !== !!orig.favorite;
        };

        const getCheckedDetectedCount = () => {
            if (detectedWrap.style.display === 'none' || detectedCandidates.length === 0) return 0;
            return detectedWrap.querySelectorAll('input[data-cand-idx]:checked').length;
        };

        requestCloseFn = async () => {
            if (closingPromptOpen) return;
            const hasForm = hasPendingFormChanges();
            const detectedCount = getCheckedDetectedCount();
            if (!hasForm && detectedCount === 0) {
                finish(changed);
                return;
            }
            closingPromptOpen = true;
            let choice = 'cancel';
            try {
                choice = await _dlgConfirmUnsavedProfiles(hasForm, detectedCount);
            } finally {
                closingPromptOpen = false;
            }
            if (choice === 'discard') {
                finish(changed);
                return;
            }
            if (choice === 'save') {
                if (detectedCount > 0) {
                    importCheckedCandidates();
                }
                if (hasForm && !commitFormEntry()) {
                    return;
                }
                finish(changed);
            }
        };

        const onExternalConfigSync = () => {
            renderList();
        };
        window.addEventListener('ame:external-config-applied', onExternalConfigSync);
        dialog.addEventListener('close', () => {
            window.removeEventListener('ame:external-config-applied', onExternalConfigSync);
        });

        browseBtn.addEventListener('click', async () => {
            try {
                const picked = await api.pick_folder({ defaultDir: pathInput.value.trim() || state.lastDir || null });
                if (picked) {
                    pathInput.value = picked;
                    if (!nameInput.value.trim()) {
                        const parts = picked.replace(/[\\/]+$/, '').split(/[\\/]/);
                        nameInput.value = parts[parts.length - 1] || '';
                    }
                    errEl.textContent = '';
                }
            } catch (err) {
                errEl.textContent = err && err.message ? err.message : t('dlg_prof_err_picker');
            }
        });

        const onFieldKeyDown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                commitFormEntry();
            }
        };
        nameInput.addEventListener('keydown', onFieldKeyDown);
        pathInput.addEventListener('keydown', onFieldKeyDown);

        saveBtn.addEventListener('click', commitFormEntry);

        cancelEditBtn.addEventListener('click', resetForm);

        detectBtn.addEventListener('click', async () => {
            detectBtn.disabled = true;
            detectedCandidates = [];
            detectedWrap.style.display = 'flex';
            detectedWrap.innerHTML = `<div class="profile-form-title">${escapeHtml(t('dlg_prof_detect_searching'))}</div>`;
            try {
                const found = await api.detectInstalledGames();
                const existingKeys = new Set(state.gameProfiles.map((p) => normalizePathKey(p.path)));
                const candidates = Array.isArray(found)
                    ? found.filter((c) => c && c.path && !existingKeys.has(normalizePathKey(c.path)))
                    : [];
                detectedCandidates = candidates;

                if (candidates.length === 0) {
                    detectedWrap.innerHTML = `
                        <div class="profile-form-title">${escapeHtml(t('dlg_prof_detect_done'))}</div>
                        <div style="font-size:12px; color:var(--text-muted);">
                            ${escapeHtml(Array.isArray(found) && found.length > 0
                                ? t('dlg_prof_detect_all_saved')
                                : t('dlg_prof_detect_none'))}
                        </div>
                    `;
                    return;
                }

                detectedWrap.innerHTML = `
                    <div class="profile-form-title">${escapeHtml(t('dlg_prof_detect_found', { count: candidates.length }))}</div>
                    <div style="display:flex; flex-direction:column; gap:5px; max-height:150px; overflow-y:auto;">
                        ${candidates.map((c, idx) => `
                            <label class="detected-candidate-row">
                                <input type="checkbox" data-cand-idx="${idx}" checked>
                                <span class="meta-chip meta-chip-game">${escapeHtml(_dlgGameBadge(c.game))}</span>
                                <strong>${escapeHtml(c.name || t('dlg_prof_default_game_name'))}</strong>
                                <span class="profile-row-path" style="flex:1;" data-tooltip="${escapeHtml(c.path)}">${escapeHtml(c.path)}</span>
                            </label>
                        `).join('')}
                    </div>
                    <div style="display:flex; justify-content:flex-end; gap:8px;">
                        <button type="button" class="btn btn-sm btn-cancel" id="dlgCandClose">${escapeHtml(t('dlg_prof_discard'))}</button>
                        <button type="button" class="btn btn-sm btn-accent" id="dlgCandImport">${escapeHtml(t('dlg_prof_import_selected'))}</button>
                    </div>
                `;
                refreshTooltips(detectedWrap);

                detectedWrap.querySelector('#dlgCandClose').addEventListener('click', () => {
                    detectedCandidates = [];
                    detectedWrap.style.display = 'none';
                });

                detectedWrap.querySelector('#dlgCandImport').addEventListener('click', () => {
                    importCheckedCandidates();
                });
            } catch (err) {
                detectedCandidates = [];
                detectedWrap.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('dlg_prof_detect_err'))}</div>`;
            } finally {
                detectBtn.disabled = false;
            }
        });

        doneBtn.addEventListener('click', () => {
            if (requestCloseFn) requestCloseFn();
        });
        renderList();
    }, {
        beforeCancel: () => {
            if (requestCloseFn) requestCloseFn();
        }
    });
}

/* ==========================================================================
   PREFERENCES DIALOG (DARK CARD LAYOUT WITH LIVE LANGUAGE SWITCHING)
   ========================================================================== */

const _PDLG_PIP_MAX_LIMIT = 9999;

const _PDLG_PIP_CATEGORIES = Object.freeze([
    Object.freeze({ key: 'video', defaultLimit: 1, labelKey: 'pref_pip_cat_video', formats: 'VQA, BIK, AVI, MP4, WebM, MKV' }),
    Object.freeze({ key: 'audio', defaultLimit: 1, labelKey: 'pref_pip_cat_audio', formats: 'AUD, WAV, VOC, MP3, OGG, FLAC, BAG' }),
    Object.freeze({ key: 'vxl', defaultLimit: 2, labelKey: 'pref_pip_cat_vxl', formats: 'VXL' }),
    Object.freeze({ key: 'hvaVpl', defaultLimit: 2, labelKey: 'pref_pip_cat_hva_vpl', formats: 'HVA, VPL' }),
    Object.freeze({ key: 'shp', defaultLimit: 4, labelKey: 'pref_pip_cat_shp', formats: 'SHP' }),
    Object.freeze({ key: 'tmp', defaultLimit: 4, labelKey: 'pref_pip_cat_tmp', formats: 'TMP / TEM / SNO / URB / DES / LUN' }),
    Object.freeze({ key: 'map', defaultLimit: 2, labelKey: 'pref_pip_cat_map', formats: 'MAP / MPR / YRM' }),
    Object.freeze({ key: 'image', defaultLimit: 4, labelKey: 'pref_pip_cat_image', formats: 'PNG, PCX, BMP, TGA, DDS, CPS, GIF' }),
    Object.freeze({ key: 'palette', defaultLimit: 4, labelKey: 'pref_pip_cat_palette', formats: 'PAL' }),
    Object.freeze({ key: 'csf', defaultLimit: 2, labelKey: 'pref_pip_cat_csf', formats: 'CSF' }),
    Object.freeze({ key: 'text', defaultLimit: 4, labelKey: 'pref_pip_cat_text', formats: 'INI, TXT, LOG, CFG, CSV, JSON' }),
    Object.freeze({ key: 'hex', defaultLimit: 2, labelKey: 'pref_pip_cat_hex', formats: 'BIN / Hex' }),
    Object.freeze({ key: 'archive', defaultLimit: 2, labelKey: 'pref_pip_cat_archive', formats: 'MIX, MMX, YRO, LMD, GMD, GMC' })
]);

function _pdlgSanitizePipLimit(raw, fallback) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
        return fallback;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    const iv = Math.trunc(n);
    if (iv < 0) return -1;
    if (iv > _PDLG_PIP_MAX_LIMIT) return _PDLG_PIP_MAX_LIMIT;
    return iv;
}

function _pdlgEnsurePipPrefs() {
    if (!state.prefs || typeof state.prefs !== 'object') {
        state.prefs = {};
    }
    const raw = (state.prefs.pip && typeof state.prefs.pip === 'object') ? state.prefs.pip : {};
    const next = {
        limitPolicy: String(raw.limitPolicy || '').trim().toLowerCase() === 'warn' ? 'warn' : 'replaceOldest',
        autoPauseAudio: raw.autoPauseAudio !== false
    };
    for (let i = 0; i < _PDLG_PIP_CATEGORIES.length; i++) {
        const cat = _PDLG_PIP_CATEGORIES[i];
        next[cat.key] = _pdlgSanitizePipLimit(raw[cat.key], cat.defaultLimit);
    }
    state.prefs.pip = next;
    return next;
}

export function showPreferencesDialog(options = {}) {
    let changed = false;
    let assocState = 'checking'; // 'checking' | 'registered' | 'not-registered'
    const rawInitialTab = typeof options === 'string'
        ? options
        : (options && typeof options === 'object' ? options.initialTab : 'general');
    let activeTab = (rawInitialTab === 'pip' || rawInitialTab === 'shortcuts') ? rawInitialTab : 'general';
    const sizeFmt = state.prefs && state.prefs.sizeFormat === 'bytes' ? 'bytes' : 'auto';
    const singleInstanceMode = (state.prefs && String(state.prefs.singleInstanceMode || '').trim().toLowerCase() === 'window')
        ? 'window'
        : 'tab';
    const rawSessionMode = state.prefs ? String(state.prefs.sessionRestoreMode || '').trim().toLowerCase() : 'pinned';
    const sessionRestoreMode = (rawSessionMode === 'all' || rawSessionMode === 'clean') ? rawSessionMode : 'pinned';
    const newTabMode = normalizeNewTabMode(state.prefs && state.prefs.newTabMode);
    const newTabCustomDir = (state.prefs && typeof state.prefs.newTabCustomDir === 'string')
        ? state.prefs.newTabCustomDir.trim()
        : '';
    const showSplash = !state.prefs || state.prefs.showSplash !== false;
    const confirmDiskMove = !state.prefs || state.prefs.confirmDiskMove !== false;
    const checkUpdatesOnStartup = !state.prefs || state.prefs.checkUpdatesOnStartup !== false;
    const showTypeDisk = !state.prefs || state.prefs.showTypeDisk !== false;
    const showTypeMix = !state.prefs || state.prefs.showTypeMix !== false;
    const showTypeMapPack = !state.prefs || state.prefs.showTypeMapPack !== false;
    const showTypeBag = !state.prefs || state.prefs.showTypeBag !== false;
    const showIdHex = !state.prefs || state.prefs.showIdHex !== false;
    const showOffset = !!(state.prefs && state.prefs.showOffset);
    const showCheckboxes = !!(state.prefs && state.prefs.showCheckboxes);
    const pipPrefs = _pdlgEnsurePipPrefs();
    const lastPositivePip = {};
    for (let i = 0; i < _PDLG_PIP_CATEGORIES.length; i++) {
        const cat = _PDLG_PIP_CATEGORIES[i];
        lastPositivePip[cat.key] = pipPrefs[cat.key] > 0 ? pipPrefs[cat.key] : cat.defaultLimit;
    }

    const pipRowsHtml = _PDLG_PIP_CATEGORIES.map((cat) => {
        const val = pipPrefs[cat.key];
        const isUnlimited = val === -1;
        const isDisabled = val === 0;
        const displayNum = isUnlimited ? lastPositivePip[cat.key] : val;
        const rowCls = isDisabled ? 'pref-pip-row is-disabled' : 'pref-pip-row';
        const unlimCls = isUnlimited ? 'pref-pip-unlimited is-active' : 'pref-pip-unlimited';
        return `
            <tr class="${rowCls}" data-pip-cat-row="${cat.key}">
                <td>
                    <span class="pref-pip-cat-name" data-i18n="${cat.labelKey}">${escapeHtml(t(cat.labelKey))}</span>
                    <span class="pref-pip-cat-desc">${escapeHtml(cat.formats)}</span>
                </td>
                <td>
                    <div class="pref-pip-limit-cell">
                        <input
                            type="number"
                            class="pref-pip-input"
                            min="0"
                            max="${_PDLG_PIP_MAX_LIMIT}"
                            step="1"
                            value="${displayNum}"
                            ${isUnlimited ? 'disabled' : ''}
                            data-pip-limit-input="${cat.key}"
                            data-i18n-tooltip="tt_pref_pip_limit_input"
                            data-tooltip="${escapeHtml(t('tt_pref_pip_limit_input'))}"
                            aria-label="${escapeHtml(t(cat.labelKey))}"
                        >
                        <label class="${unlimCls}" data-pip-unlim-wrap="${cat.key}" data-i18n-tooltip="tt_pref_pip_unlimited" data-tooltip="${escapeHtml(t('tt_pref_pip_unlimited'))}">
                            <input type="checkbox" data-pip-unlim-chk="${cat.key}" ${isUnlimited ? 'checked' : ''}>
                            <span aria-hidden="true">&#8734;</span>
                            <span data-i18n="pref_pip_unlimited">${escapeHtml(t('pref_pip_unlimited'))}</span>
                        </label>
                    </div>
                </td>
                <td>
                    <span class="pref-status-badge" data-pip-status="${cat.key}"></span>
                </td>
            </tr>
        `;
    }).join('');

    const showAssocCard = state.fileAssociationsSupported !== false;
    const assocCardHtml = showAssocCard
        ? `
                    <div class="pref-card">
                        <div class="pref-card-title" data-i18n="pref_card_assoc">${escapeHtml(t('pref_card_assoc'))}</div>
                        <div style="font-size:12px; color:var(--text-muted);" data-i18n="pref_assoc_desc">${escapeHtml(t('pref_assoc_desc'))}</div>
                        <div class="pref-assoc-row">
                            <span class="pref-status-badge" id="prefAssocStatus">${escapeHtml(t('pref_assoc_checking'))}</span>
                            <div class="pref-assoc-actions">
                                <button type="button" class="btn btn-sm btn-accent" id="prefBtnRegister" data-i18n="pref_assoc_btn_register" data-i18n-tooltip="tt_pref_assoc_register" data-tooltip="${escapeHtml(t('tt_pref_assoc_register'))}">${escapeHtml(t('pref_assoc_btn_register'))}</button>
                                <button type="button" class="btn btn-sm btn-cancel" id="prefBtnUnregister" data-i18n="pref_assoc_btn_unregister" data-i18n-tooltip="tt_pref_assoc_unregister" data-tooltip="${escapeHtml(t('tt_pref_assoc_unregister'))}">${escapeHtml(t('pref_assoc_btn_unregister'))}</button>
                            </div>
                        </div>
                        <div id="prefAssocMsg" style="display:none;"></div>
                    </div>
        `
        : '';

    const dialog = _dlgMountDialog({
        title: t('pref_title'),
        titleI18nKey: 'pref_title',
        dialogClass: 'dialog-preferences',
        bodyHtml: `
            <div class="pref-tabs" role="tablist">
                <button type="button" class="pref-tab-btn${activeTab === 'general' ? ' is-active' : ''}" role="tab" aria-selected="${activeTab === 'general' ? 'true' : 'false'}" data-pref-tab="general">
                    <span data-i18n="pref_tab_general">${escapeHtml(t('pref_tab_general'))}</span>
                </button>
                <button type="button" class="pref-tab-btn${activeTab === 'pip' ? ' is-active' : ''}" role="tab" aria-selected="${activeTab === 'pip' ? 'true' : 'false'}" data-pref-tab="pip">
                    <span data-i18n="pref_tab_pip">${escapeHtml(t('pref_tab_pip'))}</span>
                </button>
                <button type="button" class="pref-tab-btn${activeTab === 'shortcuts' ? ' is-active' : ''}" role="tab" aria-selected="${activeTab === 'shortcuts' ? 'true' : 'false'}" data-pref-tab="shortcuts">
                    <span data-i18n="pref_tab_shortcuts">${escapeHtml(t('pref_tab_shortcuts'))}</span>
                    <span class="pref-tab-badge" id="prefHkTabBadge" hidden></span>
                </button>
            </div>

            <div class="pref-tab-panels">
                <div class="pref-tab-panel" data-pref-panel="general"${activeTab === 'general' ? '' : ' hidden'}>
                    ${assocCardHtml}

                    <div class="pref-card">
                        <div class="pref-card-title" data-i18n="pref_card_general">${escapeHtml(t('pref_card_general'))}</div>
                        <div class="pref-grid-2">
                            <div class="form-field-stack">
                                <label for="selPrefLanguage" data-i18n="pref_language_label">${escapeHtml(t('pref_language_label'))}</label>
                                <select id="selPrefLanguage" class="select-dark" data-i18n-tooltip="tt_pref_language" data-tooltip="${escapeHtml(t('tt_pref_language'))}"></select>
                            </div>
                            <div class="form-field-stack">
                                <label for="selPrefSizeFormat" data-i18n="pref_size_format_label">${escapeHtml(t('pref_size_format_label'))}</label>
                                <select id="selPrefSizeFormat" class="select-dark" data-i18n-tooltip="tt_pref_size_format" data-tooltip="${escapeHtml(t('tt_pref_size_format'))}">
                                    <option value="auto" ${sizeFmt === 'auto' ? 'selected' : ''} data-i18n="pref_size_auto">${escapeHtml(t('pref_size_auto'))}</option>
                                    <option value="bytes" ${sizeFmt === 'bytes' ? 'selected' : ''} data-i18n="pref_size_bytes">${escapeHtml(t('pref_size_bytes'))}</option>
                                </select>
                            </div>
                        </div>
                        <div class="form-field-stack">
                            <label for="selPrefSingleInstance" data-i18n="pref_single_instance_label">${escapeHtml(t('pref_single_instance_label'))}</label>
                            <select id="selPrefSingleInstance" class="select-dark" data-i18n-tooltip="tt_pref_single_instance" data-tooltip="${escapeHtml(t('tt_pref_single_instance'))}">
                                <option value="tab" ${singleInstanceMode === 'tab' ? 'selected' : ''} data-i18n="pref_single_instance_tab">${escapeHtml(t('pref_single_instance_tab'))}</option>
                                <option value="window" ${singleInstanceMode === 'window' ? 'selected' : ''} data-i18n="pref_single_instance_window">${escapeHtml(t('pref_single_instance_window'))}</option>
                            </select>
                            <span class="dlg-checkbox-hint" data-i18n="pref_single_instance_hint">${escapeHtml(t('pref_single_instance_hint'))}</span>
                        </div>
                        <div class="form-field-stack">
                            <label for="selPrefSessionRestore" data-i18n="pref_session_restore_label">${escapeHtml(t('pref_session_restore_label'))}</label>
                            <select id="selPrefSessionRestore" class="select-dark" data-i18n-tooltip="tt_pref_session_restore" data-tooltip="${escapeHtml(t('tt_pref_session_restore'))}">
                                <option value="pinned" ${sessionRestoreMode === 'pinned' ? 'selected' : ''} data-i18n="pref_session_restore_pinned">${escapeHtml(t('pref_session_restore_pinned'))}</option>
                                <option value="all" ${sessionRestoreMode === 'all' ? 'selected' : ''} data-i18n="pref_session_restore_all">${escapeHtml(t('pref_session_restore_all'))}</option>
                                <option value="clean" ${sessionRestoreMode === 'clean' ? 'selected' : ''} data-i18n="pref_session_restore_clean">${escapeHtml(t('pref_session_restore_clean'))}</option>
                            </select>
                            <span class="dlg-checkbox-hint" data-i18n="pref_session_restore_hint">${escapeHtml(t('pref_session_restore_hint'))}</span>
                        </div>
                        <div class="form-field-stack">
                            <label for="selPrefNewTabMode" data-i18n="pref_new_tab_dir_label">${escapeHtml(t('pref_new_tab_dir_label'))}</label>
                            <select id="selPrefNewTabMode" class="select-dark" data-i18n-tooltip="tt_pref_new_tab_dir" data-tooltip="${escapeHtml(t('tt_pref_new_tab_dir'))}">
                                <option value="exeDir" ${newTabMode === 'exeDir' ? 'selected' : ''} data-i18n="pref_new_tab_dir_exe">${escapeHtml(t('pref_new_tab_dir_exe'))}</option>
                                <option value="lastDir" ${newTabMode === 'lastDir' ? 'selected' : ''} data-i18n="pref_new_tab_dir_last">${escapeHtml(t('pref_new_tab_dir_last'))}</option>
                                <option value="activeDir" ${newTabMode === 'activeDir' ? 'selected' : ''} data-i18n="pref_new_tab_dir_active">${escapeHtml(t('pref_new_tab_dir_active'))}</option>
                                <option value="custom" ${newTabMode === 'custom' ? 'selected' : ''} data-i18n="pref_new_tab_dir_custom">${escapeHtml(t('pref_new_tab_dir_custom'))}</option>
                            </select>
                            <div class="pref-path-row" id="prefNewTabCustomRow"${newTabMode === 'custom' ? '' : ' hidden'}>
                                <input type="text" id="inpPrefNewTabCustomDir" class="input-dark" value="${escapeHtml(newTabCustomDir)}" autocomplete="off" spellcheck="false" data-i18n-placeholder="pref_new_tab_custom_ph" placeholder="${escapeHtml(t('pref_new_tab_custom_ph'))}">
                                <button type="button" class="btn btn-sm" id="btnPrefNewTabBrowse" data-i18n="dlg_prof_browse">${escapeHtml(t('dlg_prof_browse'))}</button>
                            </div>
                            <span class="dlg-checkbox-hint" data-i18n="pref_new_tab_dir_hint">${escapeHtml(t('pref_new_tab_dir_hint'))}</span>
                        </div>
                        <div class="form-field-stack">
                            <label class="checkbox-row checkbox-row-stacked" data-i18n-tooltip="tt_pref_show_splash" data-tooltip="${escapeHtml(t('tt_pref_show_splash'))}">
                                <input type="checkbox" id="chkPrefSplash" ${showSplash ? 'checked' : ''}>
                                <span class="dlg-checkbox-text">
                                    <span data-i18n="pref_show_splash">${escapeHtml(t('pref_show_splash'))}</span>
                                    <span class="dlg-checkbox-hint" data-i18n="pref_show_splash_hint">${escapeHtml(t('pref_show_splash_hint'))}</span>
                                </span>
                            </label>
                            <div class="pref-type-group">
                                <span class="pref-type-group-label" data-i18n="pref_show_type">${escapeHtml(t('pref_show_type'))}</span>
                                <div class="pref-inline-checks">
                                    <label class="pref-inline-check-chip" data-i18n-tooltip="tt_pref_show_type_disk" data-tooltip="${escapeHtml(t('tt_pref_show_type_disk'))}">
                                        <input type="checkbox" id="chkPrefTypeDisk" ${showTypeDisk ? 'checked' : ''}>
                                        <span data-i18n="pref_show_type_disk">${escapeHtml(t('pref_show_type_disk'))}</span>
                                    </label>
                                    <label class="pref-inline-check-chip" data-i18n-tooltip="tt_pref_show_type_mix" data-tooltip="${escapeHtml(t('tt_pref_show_type_mix'))}">
                                        <input type="checkbox" id="chkPrefTypeMix" ${showTypeMix ? 'checked' : ''}>
                                        <span data-i18n="pref_show_type_mix">${escapeHtml(t('pref_show_type_mix'))}</span>
                                    </label>
                                    <label class="pref-inline-check-chip" data-i18n-tooltip="tt_pref_show_type_mappack" data-tooltip="${escapeHtml(t('tt_pref_show_type_mappack'))}">
                                        <input type="checkbox" id="chkPrefTypeMapPack" ${showTypeMapPack ? 'checked' : ''}>
                                        <span data-i18n="pref_show_type_mappack">${escapeHtml(t('pref_show_type_mappack'))}</span>
                                    </label>
                                    <label class="pref-inline-check-chip" data-i18n-tooltip="tt_pref_show_type_bag" data-tooltip="${escapeHtml(t('tt_pref_show_type_bag'))}">
                                        <input type="checkbox" id="chkPrefTypeBag" ${showTypeBag ? 'checked' : ''}>
                                        <span data-i18n="pref_show_type_bag">${escapeHtml(t('pref_show_type_bag'))}</span>
                                    </label>
                                </div>
                                <span class="dlg-checkbox-hint" data-i18n="pref_show_type_hint">${escapeHtml(t('pref_show_type_hint'))}</span>
                            </div>
                            <label class="checkbox-row checkbox-row-stacked" data-i18n-tooltip="tt_pref_show_id_hex" data-tooltip="${escapeHtml(t('tt_pref_show_id_hex'))}">
                                <input type="checkbox" id="chkPrefIdHex" ${showIdHex ? 'checked' : ''}>
                                <span class="dlg-checkbox-text">
                                    <span data-i18n="pref_show_id_hex">${escapeHtml(t('pref_show_id_hex'))}</span>
                                    <span class="dlg-checkbox-hint" data-i18n="pref_show_id_hex_hint">${escapeHtml(t('pref_show_id_hex_hint'))}</span>
                                </span>
                            </label>
                            <label class="checkbox-row checkbox-row-stacked" data-i18n-tooltip="tt_pref_show_offset" data-tooltip="${escapeHtml(t('tt_pref_show_offset'))}">
                                <input type="checkbox" id="chkPrefOffset" ${showOffset ? 'checked' : ''}>
                                <span class="dlg-checkbox-text">
                                    <span data-i18n="pref_show_offset">${escapeHtml(t('pref_show_offset'))}</span>
                                    <span class="dlg-checkbox-hint" data-i18n="pref_show_offset_hint">${escapeHtml(t('pref_show_offset_hint'))}</span>
                                </span>
                            </label>
                            <label class="checkbox-row checkbox-row-stacked" data-i18n-tooltip="tt_pref_show_checkboxes" data-tooltip="${escapeHtml(t('tt_pref_show_checkboxes'))}">
                                <input type="checkbox" id="chkPrefCheckboxes" ${showCheckboxes ? 'checked' : ''}>
                                <span class="dlg-checkbox-text">
                                    <span data-i18n="pref_show_checkboxes">${escapeHtml(t('pref_show_checkboxes'))}</span>
                                    <span class="dlg-checkbox-hint" data-i18n="pref_show_checkboxes_hint">${escapeHtml(t('pref_show_checkboxes_hint'))}</span>
                                </span>
                            </label>
                            <label class="checkbox-row checkbox-row-stacked" data-i18n-tooltip="tt_pref_confirm_disk_move" data-tooltip="${escapeHtml(t('tt_pref_confirm_disk_move'))}">
                                <input type="checkbox" id="chkPrefConfirmDiskMove" ${confirmDiskMove ? 'checked' : ''}>
                                <span class="dlg-checkbox-text">
                                    <span data-i18n="pref_confirm_disk_move">${escapeHtml(t('pref_confirm_disk_move'))}</span>
                                    <span class="dlg-checkbox-hint" data-i18n="pref_confirm_disk_move_hint">${escapeHtml(t('pref_confirm_disk_move_hint'))}</span>
                                </span>
                            </label>
                        </div>
                    </div>

                    <div class="pref-card">
                        <div class="pref-card-title" data-i18n="pref_card_updates">${escapeHtml(t('pref_card_updates'))}</div>
                        <label class="checkbox-row checkbox-row-stacked" data-i18n-tooltip="tt_pref_check_updates_startup" data-tooltip="${escapeHtml(t('tt_pref_check_updates_startup'))}">
                            <input type="checkbox" id="chkPrefCheckUpdates" ${checkUpdatesOnStartup ? 'checked' : ''}>
                            <span class="dlg-checkbox-text">
                                <span data-i18n="pref_check_updates_startup">${escapeHtml(t('pref_check_updates_startup'))}</span>
                                <span class="dlg-checkbox-hint" data-i18n="pref_check_updates_startup_hint">${escapeHtml(t('pref_check_updates_startup_hint'))}</span>
                            </span>
                        </label>
                        <div class="pref-updates-row">
                            <span class="pref-status-badge" id="prefUpdatesVersion">${escapeHtml(t('pref_updates_current_ver', { version: APP_VERSION }))}</span>
                            <button type="button" class="btn btn-sm" id="prefBtnCheckUpdates" data-i18n="pref_updates_btn_check" data-i18n-tooltip="tt_pref_updates_btn_check" data-tooltip="${escapeHtml(t('tt_pref_updates_btn_check'))}">${escapeHtml(t('pref_updates_btn_check'))}</button>
                        </div>
                        <div id="prefUpdateMsg" style="display:none;"></div>
                    </div>
                </div>

                <div class="pref-tab-panel" data-pref-panel="pip"${activeTab === 'pip' ? '' : ' hidden'}>
                    <div class="pref-card pref-pip-section">
                        <div class="pref-pip-header">
                            <div class="pref-pip-title" data-i18n="pref_pip_title">${escapeHtml(t('pref_pip_title'))}</div>
                            <button type="button" class="pref-pip-reset-btn" id="btnPrefPipReset" data-i18n="pref_pip_btn_reset" data-i18n-tooltip="tt_pref_pip_reset" data-tooltip="${escapeHtml(t('tt_pref_pip_reset'))}">${escapeHtml(t('pref_pip_btn_reset'))}</button>
                        </div>
                        <div style="font-size:12px; color:var(--text-muted);" data-i18n="pref_pip_desc">${escapeHtml(t('pref_pip_desc'))}</div>
                        <div class="pref-pip-controls">
                            <div class="form-field-stack">
                                <label for="selPrefPipPolicy" data-i18n="pref_pip_policy_label">${escapeHtml(t('pref_pip_policy_label'))}</label>
                                <select id="selPrefPipPolicy" class="select-dark" data-i18n-tooltip="tt_pref_pip_policy" data-tooltip="${escapeHtml(t('tt_pref_pip_policy'))}">
                                    <option value="replaceOldest" ${pipPrefs.limitPolicy === 'replaceOldest' ? 'selected' : ''} data-i18n="pref_pip_policy_replace">${escapeHtml(t('pref_pip_policy_replace'))}</option>
                                    <option value="warn" ${pipPrefs.limitPolicy === 'warn' ? 'selected' : ''} data-i18n="pref_pip_policy_warn">${escapeHtml(t('pref_pip_policy_warn'))}</option>
                                </select>
                            </div>
                            <label class="checkbox-row checkbox-row-stacked" data-i18n-tooltip="tt_pref_pip_auto_pause" data-tooltip="${escapeHtml(t('tt_pref_pip_auto_pause'))}">
                                <input type="checkbox" id="chkPrefPipAutoPause" ${pipPrefs.autoPauseAudio ? 'checked' : ''}>
                                <span class="dlg-checkbox-text">
                                    <span data-i18n="pref_pip_auto_pause">${escapeHtml(t('pref_pip_auto_pause'))}</span>
                                    <span class="dlg-checkbox-hint" data-i18n="pref_pip_auto_pause_hint">${escapeHtml(t('pref_pip_auto_pause_hint'))}</span>
                                </span>
                            </label>
                        </div>
                        <div class="pref-pip-table-wrap">
                            <table class="pref-pip-table">
                                <thead>
                                    <tr>
                                        <th data-i18n="pref_pip_col_type">${escapeHtml(t('pref_pip_col_type'))}</th>
                                        <th data-i18n="pref_pip_col_limit">${escapeHtml(t('pref_pip_col_limit'))}</th>
                                        <th data-i18n="pref_pip_col_status">${escapeHtml(t('pref_pip_col_status'))}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    ${pipRowsHtml}
                                </tbody>
                            </table>
                        </div>
                        <div class="pref-pip-footer">
                            <div class="pref-pip-note" data-i18n="pref_pip_webgl_note">${escapeHtml(t('pref_pip_webgl_note'))}</div>
                        </div>
                    </div>
                </div>

                <div class="pref-tab-panel pref-hk-panel" data-pref-panel="shortcuts"${activeTab === 'shortcuts' ? '' : ' hidden'}>
                    <div class="pref-card pref-hk-card">
                        <div class="pref-hk-header">
                            <div class="pref-hk-title-wrap">
                                <div class="pref-pip-title" data-i18n="pref_hk_title">${escapeHtml(t('pref_hk_title'))}</div>
                                <span class="pref-status-badge" id="prefHkModBadge" hidden></span>
                            </div>
                            <button type="button" class="pref-pip-reset-btn" id="btnPrefHkResetAll" data-i18n="pref_hk_btn_reset_all" data-i18n-tooltip="pref_hk_tt_reset_all" data-tooltip="${escapeHtml(t('pref_hk_tt_reset_all'))}">${escapeHtml(t('pref_hk_btn_reset_all'))}</button>
                        </div>
                        <div class="pref-hk-desc" data-i18n="pref_hk_desc">${escapeHtml(t('pref_hk_desc'))}</div>
                        <div class="pref-hk-toolbar">
                            <div class="pref-hk-search-wrap">
                                <input type="text" id="prefHkSearch" class="input-dark" autocomplete="off" spellcheck="false" data-i18n-placeholder="pref_hk_search_ph" placeholder="${escapeHtml(t('pref_hk_search_ph'))}">
                                <button type="button" class="pref-hk-search-clear" id="prefHkSearchClear" hidden aria-label="${escapeHtml(t('tt_clear_filter'))}">&times;</button>
                            </div>
                        </div>
                        <div class="pref-hk-conflict-bar dialog-warning-box" id="prefHkConflictBar" hidden></div>
                        <div class="pref-hk-list" id="prefHkList"></div>
                    </div>
                </div>
            </div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-accent" id="dlgBtnOk" data-i18n="dlg_btn_close">${escapeHtml(t('dlg_btn_close'))}</button>
        `
    });

    return _dlgRunModal(dialog, false, (finish) => {
        const tabBtns = Array.from(dialog.querySelectorAll('[data-pref-tab]'));
        const tabPanels = Array.from(dialog.querySelectorAll('[data-pref-panel]'));
        const assocStatusEl = dialog.querySelector('#prefAssocStatus');
        const assocMsgEl = dialog.querySelector('#prefAssocMsg');
        const btnReg = dialog.querySelector('#prefBtnRegister');
        const btnUnreg = dialog.querySelector('#prefBtnUnregister');
        const langSel = dialog.querySelector('#selPrefLanguage');
        const sizeSel = dialog.querySelector('#selPrefSizeFormat');
        const singleInstSel = dialog.querySelector('#selPrefSingleInstance');
        const sessionRestoreSel = dialog.querySelector('#selPrefSessionRestore');
        const newTabModeSel = dialog.querySelector('#selPrefNewTabMode');
        const newTabCustomRow = dialog.querySelector('#prefNewTabCustomRow');
        const newTabCustomInput = dialog.querySelector('#inpPrefNewTabCustomDir');
        const newTabBrowseBtn = dialog.querySelector('#btnPrefNewTabBrowse');
        const splashChk = dialog.querySelector('#chkPrefSplash');
        const confirmDiskMoveChk = dialog.querySelector('#chkPrefConfirmDiskMove');
        const checkUpdatesChk = dialog.querySelector('#chkPrefCheckUpdates');
        const updatesVerBadge = dialog.querySelector('#prefUpdatesVersion');
        const btnCheckUpdates = dialog.querySelector('#prefBtnCheckUpdates');
        const updateMsgEl = dialog.querySelector('#prefUpdateMsg');
        const typeDiskChk = dialog.querySelector('#chkPrefTypeDisk');
        const typeMixChk = dialog.querySelector('#chkPrefTypeMix');
        const typeMapPackChk = dialog.querySelector('#chkPrefTypeMapPack');
        const typeBagChk = dialog.querySelector('#chkPrefTypeBag');
        const idHexChk = dialog.querySelector('#chkPrefIdHex');
        const offsetChk = dialog.querySelector('#chkPrefOffset');
        const checkboxesChk = dialog.querySelector('#chkPrefCheckboxes');
        const pipPolicySel = dialog.querySelector('#selPrefPipPolicy');
        const pipAutoPauseChk = dialog.querySelector('#chkPrefPipAutoPause');
        const pipResetBtn = dialog.querySelector('#btnPrefPipReset');
        const hkTabBadge = dialog.querySelector('#prefHkTabBadge');
        const hkModBadge = dialog.querySelector('#prefHkModBadge');
        const hkResetAllBtn = dialog.querySelector('#btnPrefHkResetAll');
        const hkSearchInput = dialog.querySelector('#prefHkSearch');
        const hkSearchClearBtn = dialog.querySelector('#prefHkSearchClear');
        const hkConflictBar = dialog.querySelector('#prefHkConflictBar');
        const hkListEl = dialog.querySelector('#prefHkList');
        const btnOk = dialog.querySelector('#dlgBtnOk');

        let hkSearchQuery = '';
        let recordingActionId = null;
        let pendingConflict = null;
        let cancelGuardTimer = null;

        populateLanguageSelect(langSel);

        const stopRecording = (keepCancelGuard = false) => {
            if (cancelGuardTimer) {
                clearTimeout(cancelGuardTimer);
                cancelGuardTimer = null;
            }
            const wasRecording = recordingActionId !== null;
            recordingActionId = null;
            setHotkeyRecording(false);
            window.removeEventListener('keydown', onRecordKeyDown, true);
            window.removeEventListener('mousedown', onRecordMouseDown, true);
            if (keepCancelGuard && wasRecording) {
                dialog.dataset.hkRecording = '1';
                cancelGuardTimer = setTimeout(() => {
                    cancelGuardTimer = null;
                    if (!recordingActionId) {
                        delete dialog.dataset.hkRecording;
                    }
                }, 80);
            } else {
                delete dialog.dataset.hkRecording;
            }
        };

        const renderShortcutsConflictBar = () => {
            if (!hkConflictBar) return;
            if (!pendingConflict) {
                hkConflictBar.hidden = true;
                hkConflictBar.innerHTML = '';
                return;
            }
            const comboDisp = formatHotkeyDisplay(pendingConflict.combo);
            const otherNames = pendingConflict.conflicts.map((c) => t(c.labelKey)).join(', ');
            const canSwap = pendingConflict.conflicts.length === 1 && !!pendingConflict.prevCombo;
            hkConflictBar.hidden = false;
            hkConflictBar.innerHTML = `
                <div class="pref-hk-conflict-text">${escapeHtml(t('pref_hk_conflict_msg', { combo: comboDisp, action: otherNames }))}</div>
                <div class="pref-hk-conflict-actions">
                    <button type="button" class="btn btn-sm btn-accent" data-hk-conflict-act="replace">${escapeHtml(t('pref_hk_conflict_replace'))}</button>
                    ${canSwap ? `<button type="button" class="btn btn-sm" data-hk-conflict-act="swap">${escapeHtml(t('pref_hk_conflict_swap'))}</button>` : ''}
                    <button type="button" class="btn btn-sm btn-cancel" data-hk-conflict-act="cancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
                </div>
            `;
        };

        const renderShortcutsTab = () => {
            const modCount = getModifiedHotkeyCount();
            if (hkTabBadge) {
                hkTabBadge.hidden = modCount === 0;
                hkTabBadge.textContent = String(modCount);
            }
            if (hkModBadge) {
                hkModBadge.hidden = modCount === 0;
                hkModBadge.textContent = t('pref_hk_modified_count', { count: modCount });
            }
            if (hkResetAllBtn) {
                hkResetAllBtn.disabled = !hasAnyModifiedHotkeys();
            }
            if (hkSearchClearBtn) {
                hkSearchClearBtn.hidden = hkSearchQuery.length === 0;
            }
            renderShortcutsConflictBar();

            if (!hkListEl) return;

            // Detect any live duplicate bindings across all actions
            const comboOwners = new Map();
            for (let i = 0; i < HOTKEY_DEFINITIONS.length; i++) {
                const def = HOTKEY_DEFINITIONS[i];
                const combo = getHotkeyCombo(def.id);
                if (!combo) continue;
                if (!comboOwners.has(combo)) comboOwners.set(combo, []);
                comboOwners.get(combo).push(def);
            }

            const q = hkSearchQuery.trim().toLowerCase();
            const sectionParts = [];

            for (let s = 0; s < HOTKEY_SECTIONS.length; s++) {
                const sec = HOTKEY_SECTIONS[s];
                const secTitle = t(sec.labelKey);
                const secDefs = HOTKEY_DEFINITIONS.filter((d) => d.section === sec.id);
                const matchingDefs = q
                    ? secDefs.filter((def) => {
                        const actionLabel = t(def.labelKey).toLowerCase();
                        const combo = getHotkeyCombo(def.id).toLowerCase();
                        const disp = getShortcutDisplay(def.id).toLowerCase();
                        const defDisp = formatHotkeyDisplay(def.defaultCombo).toLowerCase();
                        return actionLabel.includes(q)
                            || secTitle.toLowerCase().includes(q)
                            || def.id.toLowerCase().includes(q)
                            || combo.includes(q)
                            || disp.includes(q)
                            || defDisp.includes(q);
                    })
                    : secDefs;

                if (matchingDefs.length === 0) continue;

                const rowsHtml = matchingDefs.map((def) => {
                    const activeCombo = getHotkeyCombo(def.id);
                    const display = activeCombo ? formatHotkeyDisplay(activeCombo) : '';
                    const defaultDisp = formatHotkeyDisplay(def.defaultCombo);
                    const modified = isHotkeyModified(def.id);
                    const isRec = recordingActionId === def.id;
                    const dupList = activeCombo ? (comboOwners.get(activeCombo) || []) : [];
                    const otherDups = dupList.filter((o) => o.id !== def.id);
                    const hasConflict = otherDups.length > 0;
                    const isPendingTarget = !!(pendingConflict && (
                        pendingConflict.targetActionId === def.id
                        || pendingConflict.conflicts.some((c) => c.id === def.id)
                    ));

                    const rowClasses = ['pref-hk-row'];
                    if (modified) rowClasses.push('is-modified');
                    if (isRec) rowClasses.push('is-recording');
                    if (hasConflict || isPendingTarget) rowClasses.push('is-conflict');

                    const keyBtnClasses = ['pref-hk-key-btn'];
                    if (isRec) keyBtnClasses.push('is-recording');
                    else if (!display) keyBtnClasses.push('is-unbound');
                    else if (modified) keyBtnClasses.push('is-custom');

                    const keyBtnText = isRec
                        ? t('pref_hk_recording_hint')
                        : (display || t('pref_hk_unbound'));
                    const keyBtnTip = isRec
                        ? t('pref_hk_recording_hint')
                        : (hasConflict
                            ? t('pref_hk_conflict_badge', { action: otherDups.map((o) => t(o.labelKey)).join(', ') })
                            : t('pref_hk_click_to_bind'));
                    const defaultHintHtml = modified
                        ? `<span class="pref-hk-default-hint">${escapeHtml(t('pref_hk_default_hint', { combo: defaultDisp }))}</span>`
                        : '';

                    return `
                        <div class="${rowClasses.join(' ')}" data-hk-row="${escapeHtml(def.id)}">
                            <div class="pref-hk-label-col">
                                <span class="pref-hk-action-name">${escapeHtml(t(def.labelKey))}</span>
                                ${defaultHintHtml}
                            </div>
                            <div class="pref-hk-controls">
                                <button
                                    type="button"
                                    class="${keyBtnClasses.join(' ')}"
                                    data-hk-record="${escapeHtml(def.id)}"
                                    data-tooltip="${escapeHtml(keyBtnTip)}"
                                >${escapeHtml(keyBtnText)}</button>
                                <button
                                    type="button"
                                    class="pref-hk-icon-btn"
                                    data-hk-reset="${escapeHtml(def.id)}"
                                    ${modified ? '' : 'disabled'}
                                    data-tooltip="${escapeHtml(t('pref_hk_tt_reset_one', { combo: defaultDisp }))}"
                                    aria-label="${escapeHtml(t('pref_hk_btn_reset'))}"
                                >↺</button>
                                <button
                                    type="button"
                                    class="pref-hk-icon-btn pref-hk-clear-btn"
                                    data-hk-clear="${escapeHtml(def.id)}"
                                    ${activeCombo ? '' : 'disabled'}
                                    data-tooltip="${escapeHtml(t('pref_hk_tt_clear_one'))}"
                                    aria-label="${escapeHtml(t('pref_hk_btn_clear'))}"
                                >&times;</button>
                            </div>
                        </div>
                    `;
                }).join('');

                sectionParts.push(`
                    <div class="pref-hk-section">
                        <div class="pref-hk-section-hdr">
                            <span>${escapeHtml(secTitle)}</span>
                            <span class="pref-hk-section-count">${matchingDefs.length}</span>
                        </div>
                        ${rowsHtml}
                    </div>
                `);
            }

            if (sectionParts.length === 0) {
                hkListEl.innerHTML = `<div class="pref-hk-empty">${escapeHtml(t('pref_hk_empty_filter', { query: hkSearchQuery.trim() }))}</div>`;
            } else {
                hkListEl.innerHTML = sectionParts.join('');
            }
            refreshTooltips(hkListEl);
        };

        const onRecordKeyDown = (e) => {
            if (!recordingActionId) return;
            e.preventDefault();
            e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') {
                e.stopImmediatePropagation();
            }

            const ctrl = !!(e.ctrlKey || e.metaKey);
            const alt = !!e.altKey;
            const shift = !!e.shiftKey;

            if (!ctrl && !alt && !shift && e.key === 'Escape') {
                stopRecording(true);
                renderShortcutsTab();
                return;
            }

            if (!ctrl && !alt && !shift && e.key === 'Backspace') {
                const targetId = recordingActionId;
                stopRecording(false);
                setHotkeyCombo(targetId, '', { persist: true, sync: true });
                changed = true;
                renderShortcutsTab();
                return;
            }

            // Live modifier preview while holding Ctrl / Alt / Shift
            if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta' || e.key === 'AltGraph') {
                const activeBtn = hkListEl ? hkListEl.querySelector(`[data-hk-record="${recordingActionId}"]`) : null;
                if (activeBtn) {
                    const mods = [];
                    if (ctrl) mods.push('Ctrl');
                    if (alt) mods.push('Alt');
                    if (shift) mods.push('Shift');
                    activeBtn.textContent = mods.length > 0 ? `${mods.join('+')}+...` : t('pref_hk_recording_hint');
                }
                return;
            }

            const combo = eventToHotkeyCombo(e);
            if (!combo) return;

            commitRecordedCombo(combo);
        };

        const commitRecordedCombo = (combo) => {
            const targetId = recordingActionId;
            if (!targetId || !combo) return;
            const prevCombo = getHotkeyCombo(targetId);
            stopRecording(false);

            if (combo === prevCombo) {
                renderShortcutsTab();
                return;
            }

            const conflicts = findHotkeyConflicts(combo, targetId);
            if (conflicts.length > 0) {
                pendingConflict = {
                    targetActionId: targetId,
                    combo,
                    conflicts,
                    prevCombo
                };
                renderShortcutsTab();
                return;
            }

            setHotkeyCombo(targetId, combo, { persist: true, sync: true });
            changed = true;
            renderShortcutsTab();
        };

        const onRecordMouseDown = (e) => {
            if (!recordingActionId) return;
            if (e.button !== 3 && e.button !== 4) return;
            e.preventDefault();
            e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') {
                e.stopImmediatePropagation();
            }
            const combo = eventToHotkeyCombo(e);
            if (!combo) return;
            commitRecordedCombo(combo);
        };

        const startRecording = (actionId) => {
            pendingConflict = null;
            if (recordingActionId === actionId) {
                stopRecording(false);
                renderShortcutsTab();
                return;
            }
            stopRecording(false);
            recordingActionId = actionId;
            dialog.dataset.hkRecording = '1';
            setHotkeyRecording(true);
            window.addEventListener('keydown', onRecordKeyDown, true);
            window.addEventListener('mousedown', onRecordMouseDown, true);
            renderShortcutsTab();
            const recBtn = hkListEl ? hkListEl.querySelector(`[data-hk-record="${actionId}"]`) : null;
            if (recBtn) recBtn.focus();
        };

        const setActiveTab = (tabId) => {
            const next = (tabId === 'pip' || tabId === 'shortcuts') ? tabId : 'general';
            if (next !== 'shortcuts' && recordingActionId) {
                stopRecording(false);
            }
            activeTab = next;
            for (let i = 0; i < tabBtns.length; i++) {
                const isMatch = tabBtns[i].getAttribute('data-pref-tab') === activeTab;
                tabBtns[i].classList.toggle('is-active', isMatch);
                tabBtns[i].setAttribute('aria-selected', isMatch ? 'true' : 'false');
            }
            for (let i = 0; i < tabPanels.length; i++) {
                tabPanels[i].hidden = tabPanels[i].getAttribute('data-pref-panel') !== activeTab;
            }
            if (activeTab === 'shortcuts') {
                renderShortcutsTab();
            }
        };

        tabBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                setActiveTab(btn.getAttribute('data-pref-tab'));
            });
        });

        if (hkSearchInput) {
            hkSearchInput.addEventListener('input', () => {
                if (recordingActionId) stopRecording(false);
                hkSearchQuery = hkSearchInput.value;
                renderShortcutsTab();
            });
        }

        if (hkSearchClearBtn) {
            hkSearchClearBtn.addEventListener('click', () => {
                hkSearchQuery = '';
                if (hkSearchInput) {
                    hkSearchInput.value = '';
                    hkSearchInput.focus();
                }
                renderShortcutsTab();
            });
        }

        if (hkResetAllBtn) {
            hkResetAllBtn.addEventListener('click', () => {
                stopRecording(false);
                pendingConflict = null;
                if (resetAllHotkeys({ persist: true, sync: true })) {
                    changed = true;
                }
                renderShortcutsTab();
            });
        }

        if (hkConflictBar) {
            hkConflictBar.addEventListener('click', (e) => {
                const btn = e.target && e.target.closest ? e.target.closest('[data-hk-conflict-act]') : null;
                if (!btn || !pendingConflict) return;
                const act = btn.getAttribute('data-hk-conflict-act');
                if (act === 'replace') {
                    for (let i = 0; i < pendingConflict.conflicts.length; i++) {
                        setHotkeyCombo(pendingConflict.conflicts[i].id, '', { persist: false, sync: false });
                    }
                    setHotkeyCombo(pendingConflict.targetActionId, pendingConflict.combo, { persist: true, sync: true });
                    changed = true;
                } else if (act === 'swap' && pendingConflict.conflicts.length === 1 && pendingConflict.prevCombo) {
                    setHotkeyCombo(pendingConflict.conflicts[0].id, pendingConflict.prevCombo, { persist: false, sync: false });
                    setHotkeyCombo(pendingConflict.targetActionId, pendingConflict.combo, { persist: true, sync: true });
                    changed = true;
                }
                pendingConflict = null;
                renderShortcutsTab();
            });
        }

        if (hkListEl) {
            hkListEl.addEventListener('click', (e) => {
                const recBtn = e.target && e.target.closest ? e.target.closest('[data-hk-record]') : null;
                if (recBtn) {
                    const actionId = recBtn.getAttribute('data-hk-record');
                    if (actionId) startRecording(actionId);
                    return;
                }
                const resetBtn = e.target && e.target.closest ? e.target.closest('[data-hk-reset]') : null;
                if (resetBtn && !resetBtn.disabled) {
                    stopRecording(false);
                    pendingConflict = null;
                    const actionId = resetBtn.getAttribute('data-hk-reset');
                    if (actionId && resetHotkey(actionId, { persist: true, sync: true })) {
                        changed = true;
                    }
                    renderShortcutsTab();
                    return;
                }
                const clearBtn = e.target && e.target.closest ? e.target.closest('[data-hk-clear]') : null;
                if (clearBtn && !clearBtn.disabled) {
                    stopRecording(false);
                    pendingConflict = null;
                    const actionId = clearBtn.getAttribute('data-hk-clear');
                    if (actionId && setHotkeyCombo(actionId, '', { persist: true, sync: true })) {
                        changed = true;
                    }
                    renderShortcutsTab();
                }
            });
        }

        dialog.addEventListener('click', (e) => {
            if (!recordingActionId) return;
            const recBtn = e.target && e.target.closest ? e.target.closest('[data-hk-record]') : null;
            if (!recBtn) {
                stopRecording(false);
                renderShortcutsTab();
            }
        });

        const syncPipRow = (cat, updateInputValue = true) => {
            const cur = _pdlgEnsurePipPrefs();
            const val = cur[cat.key];
            const isUnlimited = val === -1;
            const isDisabled = val === 0;
            const rowEl = dialog.querySelector(`[data-pip-cat-row="${cat.key}"]`);
            const inputEl = dialog.querySelector(`[data-pip-limit-input="${cat.key}"]`);
            const chkEl = dialog.querySelector(`[data-pip-unlim-chk="${cat.key}"]`);
            const wrapEl = dialog.querySelector(`[data-pip-unlim-wrap="${cat.key}"]`);
            const statusEl = dialog.querySelector(`[data-pip-status="${cat.key}"]`);

            if (rowEl) rowEl.classList.toggle('is-disabled', isDisabled);
            if (chkEl) chkEl.checked = isUnlimited;
            if (wrapEl) wrapEl.classList.toggle('is-active', isUnlimited);
            if (inputEl) {
                inputEl.disabled = isUnlimited;
                inputEl.setAttribute('aria-label', t(cat.labelKey));
                if (updateInputValue) {
                    inputEl.value = String(isUnlimited ? lastPositivePip[cat.key] : val);
                }
            }
            if (statusEl) {
                statusEl.classList.remove('registered', 'not-registered');
                if (isUnlimited) {
                    statusEl.classList.add('registered');
                    statusEl.textContent = t('pref_pip_status_unlimited');
                } else if (isDisabled) {
                    statusEl.classList.add('not-registered');
                    statusEl.textContent = t('pref_pip_status_disabled');
                } else {
                    statusEl.textContent = t('pref_pip_status_max', { count: val });
                }
            }
        };

        const syncAllPipControls = (updateInputValues = true) => {
            const cur = _pdlgEnsurePipPrefs();
            if (pipPolicySel) pipPolicySel.value = cur.limitPolicy;
            if (pipAutoPauseChk) pipAutoPauseChk.checked = cur.autoPauseAudio;
            for (let i = 0; i < _PDLG_PIP_CATEGORIES.length; i++) {
                syncPipRow(_PDLG_PIP_CATEGORIES[i], updateInputValues);
            }
        };

        const renderAssocStatus = () => {
            if (!assocStatusEl) return;
            assocStatusEl.classList.remove('registered', 'not-registered');
            if (assocState === 'registered') {
                assocStatusEl.classList.add('registered');
                assocStatusEl.textContent = t('pref_assoc_registered');
            } else if (assocState === 'not-registered') {
                assocStatusEl.classList.add('not-registered');
                assocStatusEl.textContent = t('pref_assoc_not_registered');
            } else {
                assocStatusEl.textContent = t('pref_assoc_checking');
            }
        };

        const showAssocFeedback = (msg, kind = 'info') => {
            if (!assocMsgEl) return;
            assocMsgEl.style.display = 'block';
            assocMsgEl.className = kind === 'error' ? 'dialog-danger-box' : 'dialog-info-box';
            assocMsgEl.textContent = msg;
        };

        const refreshAssoc = async () => {
            if (!showAssocCard || !assocStatusEl) return;
            assocState = 'checking';
            renderAssocStatus();
            try {
                const ok = await api.checkFileAssociations();
                assocState = ok ? 'registered' : 'not-registered';
            } catch (_) {
                assocState = 'not-registered';
            }
            renderAssocStatus();
        };

        if (btnReg && btnUnreg) {
            btnReg.addEventListener('click', async () => {
                btnReg.disabled = true;
                btnUnreg.disabled = true;
                try {
                    await api.registerFileAssociations();
                    await refreshAssoc();
                    showAssocFeedback(t('pref_assoc_msg_registered'), 'info');
                    changed = true;
                } catch (err) {
                    showAssocFeedback(err && err.message ? err.message : t('pref_assoc_msg_error'), 'error');
                } finally {
                    btnReg.disabled = false;
                    btnUnreg.disabled = false;
                }
            });

            btnUnreg.addEventListener('click', async () => {
                btnReg.disabled = true;
                btnUnreg.disabled = true;
                try {
                    await api.unregisterFileAssociations();
                    await refreshAssoc();
                    showAssocFeedback(t('pref_assoc_msg_unregistered'), 'info');
                    changed = true;
                } catch (err) {
                    showAssocFeedback(err && err.message ? err.message : t('pref_assoc_msg_error'), 'error');
                } finally {
                    btnReg.disabled = false;
                    btnUnreg.disabled = false;
                }
            });
        }

        langSel.addEventListener('change', () => {
            setLanguage(langSel.value);
            applyTranslations(dialog);
            syncMenuShortcuts();
            renderAssocStatus();
            if (updatesVerBadge) {
                updatesVerBadge.textContent = t('pref_updates_current_ver', { version: APP_VERSION });
            }
            if (updateMsgEl) {
                updateMsgEl.style.display = 'none';
            }
            syncAllPipControls(false);
            renderShortcutsTab();
            refreshTooltips(dialog);
            updateToolbarState();
            updateStatusBar();
            changed = true;
        });

        sizeSel.addEventListener('change', () => {
            state.prefs.sizeFormat = sizeSel.value === 'bytes' ? 'bytes' : 'auto';
            savePersistedState(true);
            updateToolbarState();
            updateStatusBar();
            changed = true;
        });

        if (singleInstSel) {
            singleInstSel.addEventListener('change', () => {
                if (!state.prefs || typeof state.prefs !== 'object') {
                    state.prefs = {};
                }
                state.prefs.singleInstanceMode = singleInstSel.value === 'window' ? 'window' : 'tab';
                savePersistedState(true);
                changed = true;
            });
        }

        if (sessionRestoreSel) {
            sessionRestoreSel.addEventListener('change', () => {
                if (!state.prefs || typeof state.prefs !== 'object') {
                    state.prefs = {};
                }
                const next = String(sessionRestoreSel.value || '').trim().toLowerCase();
                state.prefs.sessionRestoreMode = (next === 'all' || next === 'clean') ? next : 'pinned';
                savePersistedState(true);
                changed = true;
            });
        }

        if (newTabModeSel) {
            newTabModeSel.addEventListener('change', () => {
                if (!state.prefs || typeof state.prefs !== 'object') {
                    state.prefs = {};
                }
                const next = normalizeNewTabMode(newTabModeSel.value);
                state.prefs.newTabMode = next;
                if (newTabCustomRow) {
                    newTabCustomRow.hidden = next !== 'custom';
                }
                savePersistedState(true);
                changed = true;
            });
        }

        if (newTabCustomInput) {
            const commitCustomDir = () => {
                if (!state.prefs || typeof state.prefs !== 'object') {
                    state.prefs = {};
                }
                state.prefs.newTabCustomDir = String(newTabCustomInput.value || '').trim();
                savePersistedState(true);
                changed = true;
            };
            newTabCustomInput.addEventListener('change', commitCustomDir);
            newTabCustomInput.addEventListener('blur', commitCustomDir);
        }

        if (newTabBrowseBtn) {
            newTabBrowseBtn.addEventListener('click', async () => {
                try {
                    const seed = (newTabCustomInput && newTabCustomInput.value.trim())
                        || state.exeDir
                        || state.lastDir
                        || null;
                    const picked = await api.pick_folder({ defaultDir: seed });
                    if (picked && dialog.isConnected) {
                        if (newTabCustomInput) newTabCustomInput.value = picked;
                        if (!state.prefs || typeof state.prefs !== 'object') state.prefs = {};
                        state.prefs.newTabCustomDir = String(picked).trim();
                        savePersistedState(true);
                        changed = true;
                    }
                } catch (_) {}
            });
        }

        splashChk.addEventListener('change', () => {
            state.prefs.showSplash = !!splashChk.checked;
            if (document.documentElement) {
                document.documentElement.classList.toggle('no-splash', !state.prefs.showSplash);
            }
            savePersistedState(true);
            updateToolbarState();
            changed = true;
        });

        const bindTypeChk = (chk, prefKey) => {
            if (!chk) return;
            chk.addEventListener('change', () => {
                state.prefs[prefKey] = !!chk.checked;
                savePersistedState(true);
                updateToolbarState();
                changed = true;
            });
        };
        bindTypeChk(typeDiskChk, 'showTypeDisk');
        bindTypeChk(typeMixChk, 'showTypeMix');
        bindTypeChk(typeMapPackChk, 'showTypeMapPack');
        bindTypeChk(typeBagChk, 'showTypeBag');

        idHexChk.addEventListener('change', () => {
            state.prefs.showIdHex = !!idHexChk.checked;
            savePersistedState(true);
            updateToolbarState();
            changed = true;
        });

        offsetChk.addEventListener('change', () => {
            state.prefs.showOffset = !!offsetChk.checked;
            savePersistedState(true);
            updateToolbarState();
            changed = true;
        });

        if (checkboxesChk) {
            checkboxesChk.addEventListener('change', () => {
                state.prefs.showCheckboxes = !!checkboxesChk.checked;
                savePersistedState(true);
                updateToolbarState();
                changed = true;
            });
        }

        if (confirmDiskMoveChk) {
            confirmDiskMoveChk.addEventListener('change', () => {
                state.prefs.confirmDiskMove = !!confirmDiskMoveChk.checked;
                savePersistedState(true);
                changed = true;
            });
        }

        if (checkUpdatesChk) {
            checkUpdatesChk.addEventListener('change', () => {
                state.prefs.checkUpdatesOnStartup = !!checkUpdatesChk.checked;
                savePersistedState(true);
                changed = true;
            });
        }

        if (btnCheckUpdates) {
            btnCheckUpdates.addEventListener('click', async () => {
                btnCheckUpdates.disabled = true;
                btnCheckUpdates.textContent = t('upd_checking');
                if (updateMsgEl) {
                    updateMsgEl.style.display = 'none';
                }
                try {
                    const res = await checkForUpdates({ manual: true, notify: false });
                    if (res && res.status !== 'update_available' && res.message && updateMsgEl && dialog.isConnected) {
                        updateMsgEl.style.display = 'block';
                        updateMsgEl.className = res.kind === 'success'
                            ? 'dialog-success-box'
                            : (res.kind === 'warning' ? 'dialog-warning-box' : 'dialog-info-box');
                        updateMsgEl.textContent = res.message;
                    }
                } finally {
                    if (dialog.isConnected) {
                        btnCheckUpdates.disabled = false;
                        btnCheckUpdates.textContent = t('pref_updates_btn_check');
                    }
                }
            });
        }

        if (pipPolicySel) {
            pipPolicySel.addEventListener('change', () => {
                const cur = _pdlgEnsurePipPrefs();
                cur.limitPolicy = pipPolicySel.value === 'warn' ? 'warn' : 'replaceOldest';
                savePersistedState(true);
                changed = true;
            });
        }

        if (pipAutoPauseChk) {
            pipAutoPauseChk.addEventListener('change', () => {
                const cur = _pdlgEnsurePipPrefs();
                cur.autoPauseAudio = !!pipAutoPauseChk.checked;
                savePersistedState(true);
                if (api && typeof api.controlPipWindow === 'function') {
                    api.controlPipWindow({ label: 'main', action: 'syncAutoPause', value: cur.autoPauseAudio }).catch(() => {});
                }
                changed = true;
            });
        }

        for (let i = 0; i < _PDLG_PIP_CATEGORIES.length; i++) {
            const cat = _PDLG_PIP_CATEGORIES[i];
            const inputEl = dialog.querySelector(`[data-pip-limit-input="${cat.key}"]`);
            const chkEl = dialog.querySelector(`[data-pip-unlim-chk="${cat.key}"]`);

            if (inputEl) {
                const commitInput = (immediate) => {
                    const cur = _pdlgEnsurePipPrefs();
                    const trimmed = String(inputEl.value || '').trim();
                    if (!trimmed || trimmed === '-') {
                        if (!immediate) return;
                        cur[cat.key] = cat.defaultLimit;
                        lastPositivePip[cat.key] = cat.defaultLimit;
                        syncPipRow(cat, true);
                        savePersistedState(true);
                        changed = true;
                        return;
                    }
                    const nextVal = _pdlgSanitizePipLimit(trimmed, cat.defaultLimit);
                    if (nextVal === -1 && !immediate) return;
                    cur[cat.key] = nextVal;
                    if (nextVal > 0) {
                        lastPositivePip[cat.key] = nextVal;
                    }
                    syncPipRow(cat, immediate);
                    savePersistedState(immediate);
                    changed = true;
                };

                inputEl.addEventListener('input', () => commitInput(false));
                inputEl.addEventListener('change', () => commitInput(true));
                inputEl.addEventListener('blur', () => commitInput(true));
            }

            if (chkEl) {
                chkEl.addEventListener('change', () => {
                    const cur = _pdlgEnsurePipPrefs();
                    if (chkEl.checked) {
                        if (cur[cat.key] > 0) {
                            lastPositivePip[cat.key] = cur[cat.key];
                        }
                        cur[cat.key] = -1;
                        syncPipRow(cat, true);
                    } else {
                        const restored = lastPositivePip[cat.key] > 0 ? lastPositivePip[cat.key] : cat.defaultLimit;
                        cur[cat.key] = _pdlgSanitizePipLimit(restored, cat.defaultLimit);
                        syncPipRow(cat, true);
                        if (inputEl) {
                            inputEl.focus();
                            inputEl.select();
                        }
                    }
                    savePersistedState(true);
                    changed = true;
                });
            }
        }

        if (pipResetBtn) {
            pipResetBtn.addEventListener('click', () => {
                const cur = _pdlgEnsurePipPrefs();
                cur.limitPolicy = 'replaceOldest';
                cur.autoPauseAudio = true;
                for (let i = 0; i < _PDLG_PIP_CATEGORIES.length; i++) {
                    const cat = _PDLG_PIP_CATEGORIES[i];
                    cur[cat.key] = cat.defaultLimit;
                    lastPositivePip[cat.key] = cat.defaultLimit;
                }
                syncAllPipControls(true);
                savePersistedState(true);
                if (api && typeof api.controlPipWindow === 'function') {
                    api.controlPipWindow({ label: 'main', action: 'syncAutoPause', value: true }).catch(() => {});
                }
                changed = true;
            });
        }

        dialog.addEventListener('close', () => {
            stopRecording(false);
            if (changed) savePersistedState(true);
        });
        btnOk.addEventListener('click', () => {
            stopRecording(false);
            if (changed) savePersistedState(true);
            finish(changed);
        });
        syncAllPipControls(true);
        renderShortcutsTab();
        setActiveTab(activeTab);
        refreshAssoc();
    });
}
