/**
 * Advanced MIX Editor — MIX Diagnostics & Safe Repair-to-Copy Workflow
 * Runs O(N log N) structural diagnostics, displays interactive conflict resolution,
 * streams a clean rebuilt MIX copy (never overwriting the original), and offers
 * opening the repaired archive in a new explorer tab.
 */

import { api } from '../core/native_bridge.js';
import { t } from '../i18n/index.js';
import {
    cloneLocation,
    isMixLocation,
    normalizePathKey,
    formatBytes
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips
} from '../core/ui.js';
import { showMixRepairDialog } from '../dialogs/index.js';
import { basenameOfPath, dirnameOfPath } from './operations.js';
import { openNewExplorerTab } from './tabs.js';

let _mrBusy = false;

function _mrBuildSuggestedRepairedName(location) {
    let base = '';
    if (location && Array.isArray(location.nestedChain) && location.nestedChain.length > 0) {
        const last = location.nestedChain[location.nestedChain.length - 1];
        base = (last && last.name) ? String(last.name) : '';
    }
    if (!base && location && location.rootPath) {
        base = basenameOfPath(location.rootPath);
    }
    if (!base) base = t('repair_default_filename');

    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const rawExt = dot > 0 ? base.slice(dot) : '.mix';
    const lowerExt = rawExt.toLowerCase();
    const ext = (lowerExt === '.mix' || lowerExt === '.mmx' || lowerExt === '.yro') ? rawExt : '.mix';
    return `${stem}_repaired${ext}`;
}

function _mrShowRepairSuccessDialog(result) {
    const host = document.getElementById('dialogsHost') || document.body;
    const dialog = document.createElement('dialog');
    dialog.className = 'dialog-dark dialog-wide';

    const outPath = String(result.outputPath || '');
    const kept = Number(result.keptEntries || 0);
    const removed = Number(result.removedEntries || 0);
    const recovered = Number(result.recoveredNames || 0);
    const origSize = Number(result.originalSize || 0);
    const repSize = Number(result.repairedSize || 0);

    dialog.innerHTML = `
        <div class="dialog-header">
            <h3>${escapeHtml(t('repair_success_title'))}</h3>
            <button type="button" class="dialog-close" aria-label="${escapeHtml(t('repair_btn_close'))}">&times;</button>
        </div>
        <div class="dialog-body">
            <div class="dialog-info-box">
                ${escapeHtml(t('repair_success_info'))}
            </div>
            <div class="form-field-stack">
                <label>${escapeHtml(t('repair_output_label'))}</label>
                <div class="dialog-path-pill" data-tooltip="${escapeHtml(outPath)}">${escapeHtml(outPath)}</div>
            </div>
            <div class="repair-summary-grid">
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('repair_kept_entries'))}</span>
                    <span class="repair-summary-val"><span class="repair-badge-ok">${kept}</span></span>
                </div>
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('repair_removed_entries'))}</span>
                    <span class="repair-summary-val">${removed > 0 ? `<span class="repair-badge-warn">${removed}</span>` : '0'}</span>
                </div>
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('repair_recovered_names'))}</span>
                    <span class="repair-summary-val">${recovered > 0 ? `<span class="repair-badge-ok">${recovered}</span>` : '0'}</span>
                </div>
                <div class="repair-summary-card">
                    <span class="repair-summary-label">${escapeHtml(t('repair_final_size'))}</span>
                    <span class="repair-summary-val">${escapeHtml(formatBytes(origSize))} → ${escapeHtml(formatBytes(repSize))}</span>
                </div>
            </div>
        </div>
        <div class="dialog-footer">
            <button type="button" class="btn btn-cancel" id="mrBtnClose">${escapeHtml(t('repair_btn_close'))}</button>
            <button type="button" class="btn btn-accent" id="mrBtnOpenTab">${escapeHtml(t('repair_btn_open_tab'))}</button>
        </div>
    `;

    host.appendChild(dialog);
    refreshTooltips(dialog);

    return new Promise((resolve) => {
        let settled = false;
        const finish = (openInTab) => {
            if (settled) return;
            settled = true;
            try {
                if (dialog.open) dialog.close();
            } catch (_) {}
            dialog.remove();
            resolve(!!openInTab);
        };

        const closeX = dialog.querySelector('.dialog-close');
        const btnClose = dialog.querySelector('#mrBtnClose');
        const btnOpen = dialog.querySelector('#mrBtnOpenTab');

        if (closeX) closeX.addEventListener('click', () => finish(false));
        if (btnClose) btnClose.addEventListener('click', () => finish(false));
        if (btnOpen) btnOpen.addEventListener('click', () => finish(true));

        dialog.addEventListener('cancel', (e) => {
            e.preventDefault();
            finish(false);
        });

        try {
            dialog.showModal();
        } catch (_) {
            dialog.setAttribute('open', '');
        }
        if (btnOpen) {
            requestAnimationFrame(() => btnOpen.focus());
        }
    });
}

export async function openMixRepairFlow(pane, locationOverride = null) {
    const rawLoc = locationOverride || (pane && pane.location ? pane.location : null);
    if (!rawLoc || !isMixLocation(rawLoc)) {
        showNotification(t('repair_open_mix_first'), 'info', 3000);
        return null;
    }

    if (_mrBusy) {
        showNotification(t('repair_busy'), 'info', 2200);
        return null;
    }

    _mrBusy = true;
    const loc = cloneLocation(rawLoc);

    try {
        showNotification(t('repair_analyzing'), 'info', 2200);
        let mixMeta = (!locationOverride && pane) ? (pane.mixMeta || null) : null;
        const diagnostics = await api.analyzeMixHealth(loc);
        if (!diagnostics) return null;

        if (!mixMeta) {
            try {
                const listed = await api.list_location({ location: loc, verifyChecksum: false });
                mixMeta = listed ? (listed.mixMeta || null) : null;
            } catch (_) {
                mixMeta = null;
            }
        }

        const options = await showMixRepairDialog({
            diagnostics,
            location: loc,
            mixMeta
        });
        if (!options) return null;

        const defaultDir = dirnameOfPath(loc.rootPath);
        const defaultName = _mrBuildSuggestedRepairedName(loc);
        const srcRootKey = normalizePathKey(loc.rootPath);

        let destPath = null;
        while (true) {
            const picked = await api.pick_save_mix({ defaultDir, defaultName });
            if (!picked) return null;
            if (normalizePathKey(picked) === srcRootKey) {
                showNotification(t('repair_no_overwrite_source'), 'warning', 4500);
                continue;
            }
            destPath = picked;
            break;
        }

        showNotification(t('repair_generating'), 'info', 2600);
        const result = await api.repairMixToCopy({
            location: loc,
            destPath,
            options
        });

        if (!result || !result.outputPath) return null;

        const summaryParts = [
            t('repair_summary_entries', { count: result.keptEntries }),
            result.removedEntries > 0 ? t('repair_summary_discarded', { count: result.removedEntries }) : null,
            result.recoveredNames > 0 ? t('repair_summary_recovered', { count: result.recoveredNames }) : null
        ].filter(Boolean);

        showNotification(
            t('repair_saved_toast', { summary: summaryParts.join(' · ') }),
            'success',
            4500
        );

        const openCopy = await _mrShowRepairSuccessDialog(result);
        if (openCopy) {
            await openNewExplorerTab(
                { kind: 'mix', rootPath: result.outputPath, nestedChain: [] },
                { activate: true, insertAfterActive: true }
            );
        }

        return result;
    } catch (err) {
        showNotification(
            err && err.message ? err.message : t('repair_failed'),
            'error',
            5500
        );
        return null;
    } finally {
        _mrBusy = false;
    }
}
