/**
 * Advanced MIX Editor — File & MIX Operations
 * Handles Copy, Cut (disk folders, MIX archives, and BAG audio banks), Paste with
 * conflict resolution & 4-barrier swapLocked recovery, Duplicate, Create Folder,
 * Create MIX, MIX Properties, Checksum Verification, Rename, Delete, and Drag-Drop transfers.
 */

import { api } from '../core/native_bridge.js';
import { t } from '../i18n/index.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    normalizePathKey,
    resolveProfileForLocation,
    getActiveTab,
    getPartnerPane,
    savePersistedState
} from '../core/state.js';
import {
    showNotification,
    updateStatusBar,
    updateToolbarState
} from '../core/ui.js';
import {
    showCreateFolderDialog,
    showCreateMixDialog,
    showCreateBlankFileDialog,
    showCreateVplDialog,
    showMixPropertiesDialog,
    showRenameDialog,
    showDuplicateDialog,
    showConfirmDeleteDialog,
    showConfirmMoveDialog,
    showConflictDialog,
    showSwapLockedDialog
} from '../dialogs/index.js';
import {
    reloadPane,
    refreshActivePanesDom,
    renderPaneHeaderOnly,
    renderInspectorSlot
} from './pane.js';
import { renderTabs } from './tabs.js';
import { releaseVideoPipIfAffected } from '../viewers/video_viewer.js';

const _OPS_BAG_AUDIO_EXTS = new Set(['wav', 'aud', 'voc', 'mp3', 'ogg', 'flac']);

export function isBagAudioFilename(name) {
    const s = String(name || '').trim();
    const dot = s.lastIndexOf('.');
    if (dot <= 0 || dot >= s.length - 1) return false;
    return _OPS_BAG_AUDIO_EXTS.has(s.slice(dot + 1).toLowerCase());
}

function _opsAreSelectedEntriesBagCompatible(location, selected) {
    if (!Array.isArray(selected) || selected.length === 0) return false;
    if (isBagLocation(location)) return true;
    const inMix = isMixLocation(location);
    for (let i = 0; i < selected.length; i++) {
        const e = selected[i];
        if (!e) continue;
        if (e.isDir) continue;
        if (inMix && e.nameKnown === false) continue;
        if (!isBagAudioFilename(e.name)) return false;
    }
    return true;
}

function _opsFindFirstBagIncompatibleItem(items, knownDirPathKeys = null) {
    if (!Array.isArray(items)) return null;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it) continue;
        if (it.kind === 'bagEntry') continue;
        if (it.kind === 'mixEntry') {
            if (it.nameKnown === false) continue;
            if (!isBagAudioFilename(it.entryName)) {
                return String(it.entryName || '');
            }
            continue;
        }
        if (it.kind === 'disk' && it.path) {
            if (knownDirPathKeys && knownDirPathKeys.has(normalizePathKey(it.path))) {
                continue;
            }
            const base = basenameOfPath(it.path) || it.path;
            const dot = base.lastIndexOf('.');
            if (dot > 0 && dot < base.length - 1) {
                const ext = base.slice(dot + 1).toLowerCase();
                if (!_OPS_BAG_AUDIO_EXTS.has(ext) && !/^\d+$/.test(ext)) {
                    return base;
                }
            }
        }
    }
    return null;
}

function _opsIsArchiveLocation(loc) {
    return isMixLocation(loc) || isBagLocation(loc);
}

function _opsGetRootMixPath(loc) {
    if (!loc || typeof loc !== 'object') return null;
    if (isMixLocation(loc)) return loc.rootPath || null;
    if (isBagLocation(loc)) return _opsGetRootMixPath(loc.parent);
    return null;
}

export function getPaneEntryKey(entry) {
    if (!entry) return '';
    if (entry.id !== null && entry.id !== undefined) {
        return `${entry.id}:${entry.name}`;
    }
    return String(entry.name || '');
}

export function getSelectedEntries(pane) {
    if (!pane || !Array.isArray(pane.entries) || !pane.selectedKeys || pane.selectedKeys.size === 0) {
        return [];
    }
    const keys = pane.selectedKeys;
    const out = [];
    for (let i = 0; i < pane.entries.length; i++) {
        const e = pane.entries[i];
        if (keys.has(getPaneEntryKey(e))) {
            out.push(e);
        }
    }
    return out;
}

export function joinDiskPath(dirPath, name) {
    const base = String(dirPath || '');
    const child = String(name || '');
    if (!base) return child;
    if (!child) return base;
    if (base.endsWith('\\') || base.endsWith('/')) {
        return `${base}${child}`;
    }
    const sep = base.includes('\\') || /^[a-zA-Z]:/.test(base) ? '\\' : '/';
    return `${base}${sep}${child}`;
}

export function basenameOfPath(fullPath) {
    const clean = String(fullPath || '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
    return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function dirnameOfPath(fullPath) {
    const clean = String(fullPath || '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
    if (idx < 0) return '';
    if (idx === 2 && /^[a-zA-Z]:/.test(clean)) {
        return `${clean.slice(0, 2)}\\`;
    }
    return clean.slice(0, idx);
}

function _opsSplitStemExt(filename) {
    const s = String(filename || '');
    const dot = s.lastIndexOf('.');
    if (dot <= 0) return { stem: s, ext: '' };
    return { stem: s.slice(0, dot), ext: s.slice(dot) };
}

function _opsApplySuffix(filename, suffix) {
    const { stem, ext } = _opsSplitStemExt(filename);
    return `${stem}${suffix}${ext}`;
}

export function buildTransferItemsFromEntries(location, entries) {
    if (!location || !Array.isArray(entries) || entries.length === 0) return [];
    if (isBagLocation(location)) {
        return entries.map((e) => ({
            kind: 'bagEntry',
            parent: cloneLocation(location.parent),
            bagName: String(location.bagName || ''),
            idxName: String(location.idxName || ''),
            entryName: String(e.name || ''),
            targetName: null
        }));
    }
    if (isMixLocation(location)) {
        const chain = Array.isArray(location.nestedChain)
            ? location.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
            : [];
        return entries
            .filter((e) => e && e.id !== null && e.id !== undefined)
            .map((e) => ({
                kind: 'mixEntry',
                rootPath: location.rootPath,
                nestedChain: chain,
                entryId: Number(e.id) >>> 0,
                entryName: String(e.name || ''),
                nameKnown: e.nameKnown !== false,
                targetName: null
            }));
    }
    return entries.map((e) => ({
        kind: 'disk',
        path: joinDiskPath(location.path, e.name),
        targetName: null
    }));
}

function _opsHandleMutationError(err, pane) {
    if (err && err.code === 'staleGeneration' && pane) {
        pane.isStale = true;
        pane.staleReason = 'staleGeneration';
        refreshActivePanesDom();
        renderTabs();
        updateStatusBar();
    }
    const msg = (err && err.message) ? err.message : t('op_mutation_failed');
    showNotification(msg, 'error', 5500);
}

/**
 * Recovery loop for 4-barrier atomic MIX writes when Windows refuses ReplaceFileW
 * because the target .mix is locked by a game/tool or marked read-only.
 */
export async function handleSwapLockedResult(result, targetPane = null) {
    let current = result;
    while (current && current.status === 'swapLocked') {
        const pendingTempPath = current.pendingTempPath || current.pending_temp_path;
        const targetPath = current.targetPath || current.target_path || '';
        const message = current.lockMessage || current.lock_message || '';

        const choice = await showSwapLockedDialog({ message, targetPath });

        if (choice === 'retry') {
            try {
                const retryRes = await api.retry_swap_pending({
                    pendingTempPath,
                    targetPath,
                    sourcePaneId: targetPane ? targetPane.id : null
                });
                current = retryRes;
                if (current && current.status === 'ok') {
                    showNotification(t('op_retry_success'), 'success');
                    return current;
                }
            } catch (err) {
                showNotification(err && err.message ? err.message : t('op_retry_failed'), 'error', 5000);
                // Re-prompt so user can retry again, save as copy, or cancel safely
                current = {
                    status: 'swapLocked',
                    pendingTempPath,
                    targetPath,
                    lockMessage: err && err.message ? err.message : message
                };
            }
        } else if (choice === 'saveCopy') {
            try {
                const defaultDir = dirnameOfPath(targetPath) || state.lastDir || state.defaultDir || null;
                const defaultName = basenameOfPath(targetPath) || t('op_default_copy_mix_name');
                const destPath = await api.pick_save_mix({ defaultDir, defaultName });
                if (!destPath) {
                    // User cancelled file dialog — loop back to swapLocked options so temp file isn't leaked
                    continue;
                }
                const saved = await api.save_pending_as_copy({
                    pendingTempPath,
                    destPath
                });
                const savedPath = (saved && saved.savedPath) ? saved.savedPath : destPath;
                showNotification(t('op_saved_copy_at', { path: savedPath }), 'success', 5500);
                return { status: 'savedCopy', savedPath };
            } catch (err) {
                showNotification(err && err.message ? err.message : t('op_save_copy_failed'), 'error', 5500);
            }
        } else {
            try {
                if (pendingTempPath) {
                    await api.cancel_pending_swap({ pendingTempPath });
                }
            } catch (err) {
                console.warn('[operations] cancel_pending_swap:', err);
            }
            showNotification(t('op_cancelled_intact'), 'info', 4000);
            return { status: 'cancelled' };
        }
    }
    return current;
}

function _opsSyncClipboardToOs(clipSnapshot) {
    if (!clipSnapshot || !Array.isArray(clipSnapshot.items) || clipSnapshot.items.length === 0) {
        return;
    }
    const isCut = clipSnapshot.mode === 'cut';
    api.write_os_file_clipboard({
        items: clipSnapshot.items,
        isCut
    }).then((res) => {
        if (!res || typeof res !== 'object') return;
        if (state.clipboard !== clipSnapshot) return;
        if (res.synced) {
            clipSnapshot.osSeq = Number(res.seq || 0);
            clipSnapshot.supersededOsSeq = Number(res.seq || 0);
            state.osClipboard = {
                hasFiles: Number(res.count || 0) > 0,
                count: Number(res.count || 0),
                isCut: !!res.isCut,
                seq: Number(res.seq || 0),
                allBagCompatible: clipSnapshot.bagCompatible !== false
            };
            updateToolbarState();
            updateStatusBar();
        } else {
            if (Number(res.seq || 0) > 0) {
                clipSnapshot.supersededOsSeq = Number(res.seq || 0);
            }
            if (res.skippedReason === 'tooLarge') {
                showNotification(t('op_os_clipboard_too_large'), 'info', 4200);
            }
            updateToolbarState();
            updateStatusBar();
        }
    }).catch((err) => {
        console.warn('[operations] write_os_file_clipboard:', err);
    });
}

export async function refreshOsClipboardProbe() {
    try {
        const res = await api.probe_os_file_clipboard();
        if (!res || typeof res !== 'object') return;
        const nextSeq = Number(res.seq || 0);
        state.osClipboard = {
            hasFiles: !!res.hasFiles,
            count: Number(res.count || 0),
            isCut: !!res.isCut,
            seq: nextSeq,
            allBagCompatible: res.allBagCompatible !== false
        };
        // Clear stale disk cut state when Windows Explorer already consumed our cut via Ctrl+V
        if (
            state.clipboard &&
            state.clipboard.mode === 'cut' &&
            state.clipboard.osSeq &&
            nextSeq !== state.clipboard.osSeq
        ) {
            state.clipboard = null;
            refreshActivePanesDom();
        }
        updateToolbarState();
        updateStatusBar();
    } catch (_) {}
}

export function copySelected(pane) {
    if (!pane || !pane.location) return false;
    const selected = getSelectedEntries(pane);
    if (selected.length === 0) {
        showNotification(t('op_select_to_copy'), 'info', 2500);
        return false;
    }

    const items = buildTransferItemsFromEntries(pane.location, selected);
    const dirPaths = !_opsIsArchiveLocation(pane.location)
        ? selected.filter((e) => e && e.isDir).map((e) => joinDiskPath(pane.location.path, e.name))
        : [];
    state.clipboard = {
        mode: 'copy',
        sourceLocation: cloneLocation(pane.location),
        items,
        sourcePaneId: pane.id,
        selectedKeys: Array.from(pane.selectedKeys),
        osSeq: 0,
        supersededOsSeq: Number((state.osClipboard && state.osClipboard.seq) || 0),
        bagCompatible: _opsAreSelectedEntriesBagCompatible(pane.location, selected),
        dirPaths
    };

    refreshActivePanesDom();
    updateStatusBar();
    updateToolbarState();
    _opsSyncClipboardToOs(state.clipboard);
    showNotification(
        items.length === 1 ? t('op_copied_one') : t('op_copied_many', { count: items.length }),
        'info',
        2500
    );
    return true;
}

export function cutSelected(pane) {
    if (!pane || !pane.location) return false;

    const selected = getSelectedEntries(pane);
    if (selected.length === 0) {
        showNotification(t('op_select_to_cut'), 'info', 2500);
        return false;
    }

    const items = buildTransferItemsFromEntries(pane.location, selected);
    const dirPaths = !_opsIsArchiveLocation(pane.location)
        ? selected.filter((e) => e && e.isDir).map((e) => joinDiskPath(pane.location.path, e.name))
        : [];
    state.clipboard = {
        mode: 'cut',
        sourceLocation: cloneLocation(pane.location),
        items,
        sourcePaneId: pane.id,
        selectedKeys: Array.from(pane.selectedKeys),
        osSeq: 0,
        supersededOsSeq: Number((state.osClipboard && state.osClipboard.seq) || 0),
        bagCompatible: _opsAreSelectedEntriesBagCompatible(pane.location, selected),
        dirPaths
    };

    refreshActivePanesDom();
    updateStatusBar();
    updateToolbarState();
    _opsSyncClipboardToOs(state.clipboard);
    showNotification(
        items.length === 1 ? t('op_cut_one') : t('op_cut_many', { count: items.length }),
        'info',
        2500
    );
    return true;
}

function _opsIsSameOrDescendantDiskPath(destPath, srcPath) {
    const d = normalizePathKey(destPath);
    const s = normalizePathKey(srcPath);
    if (!d || !s) return false;
    if (d === s) return true;
    const prefix = s.endsWith('/') ? s : `${s}/`;
    return d.startsWith(prefix);
}

function _opsGetDestArchiveDiskPaths(destination) {
    if (!destination) return [];
    if (isMixLocation(destination) && destination.rootPath) {
        return [destination.rootPath];
    }
    if (isBagLocation(destination) && destination.parent) {
        if (isMixLocation(destination.parent) && destination.parent.rootPath) {
            return [destination.parent.rootPath];
        }
        if (destination.parent.path) {
            return [
                joinDiskPath(destination.parent.path, destination.bagName),
                joinDiskPath(destination.parent.path, destination.idxName)
            ];
        }
    }
    return [];
}

function _opsIsNestedArchiveSelfCut(item, destination) {
    if (!item || item.kind !== 'mixEntry' || !destination) return false;
    const srcRoot = normalizePathKey(item.rootPath);
    const srcChain = Array.isArray(item.nestedChain) ? item.nestedChain : [];
    const entryId = Number(item.entryId) >>> 0;

    let destMix = null;
    let bagNames = null;
    if (isMixLocation(destination)) {
        destMix = destination;
    } else if (isBagLocation(destination) && isMixLocation(destination.parent)) {
        destMix = destination.parent;
        bagNames = [
            String(destination.bagName || '').toLowerCase(),
            String(destination.idxName || '').toLowerCase()
        ];
    }
    if (!destMix || normalizePathKey(destMix.rootPath) !== srcRoot) return false;
    const destChain = Array.isArray(destMix.nestedChain) ? destMix.nestedChain : [];
    if (destChain.length < srcChain.length) return false;
    for (let i = 0; i < srcChain.length; i++) {
        if ((Number(destChain[i].id) >>> 0) !== (Number(srcChain[i].id) >>> 0)) return false;
    }
    if (destChain.length > srcChain.length && (Number(destChain[srcChain.length].id) >>> 0) === entryId) {
        return true;
    }
    if (bagNames && destChain.length === srcChain.length) {
        const lowerName = String(item.entryName || '').toLowerCase();
        if (bagNames.includes(lowerName)) return true;
    }
    return false;
}

export async function executeTransfer(items, destination, options = {}) {
    const {
        isCut = false,
        targetPane = null,
        sourceLocation = null,
        sourcePaneId = null,
        expectedDestGeneration = null,
        skipMoveConfirm = false,
        knownDirPaths = null
    } = options;

    if (!destination || !Array.isArray(items) || items.length === 0) {
        return null;
    }

    // Audio banks (.bag) only store audio entries — validate before confirmation or transfer.
    if (isBagLocation(destination)) {
        const dirKeySet = Array.isArray(knownDirPaths) && knownDirPaths.length > 0
            ? new Set(knownDirPaths.map((p) => normalizePathKey(p)))
            : null;
        const badName = _opsFindFirstBagIncompatibleItem(items, dirKeySet);
        if (badName) {
            showNotification(t('op_bag_audio_only_error', { name: badName }), 'warning', 5000);
            return null;
        }
    }

    const hasArchiveSource =
        _opsIsArchiveLocation(sourceLocation) ||
        items.some((it) => it && (it.kind === 'mixEntry' || it.kind === 'bagEntry'));
    const isArchiveDest = _opsIsArchiveLocation(destination);

    if (isCut) {
        if (sourceLocation && locationsEqual(sourceLocation, destination)) {
            showNotification(
                t(isArchiveDest ? 'op_same_container_noop' : 'op_same_folder_noop'),
                'info',
                2500
            );
            return null;
        }

        const destArchivePaths = _opsGetDestArchiveDiskPaths(destination);
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (!it) continue;
            if (it.kind === 'disk' && it.path) {
                if (!isArchiveDest && destination.path && _opsIsSameOrDescendantDiskPath(destination.path, it.path)) {
                    showNotification(t('op_move_into_self_error', { name: basenameOfPath(it.path) || it.path }), 'warning', 4500);
                    return null;
                }
                for (let j = 0; j < destArchivePaths.length; j++) {
                    if (_opsIsSameOrDescendantDiskPath(destArchivePaths[j], it.path)) {
                        showNotification(t('op_move_into_self_error', { name: basenameOfPath(it.path) || it.path }), 'warning', 4500);
                        return null;
                    }
                }
            } else if (_opsIsNestedArchiveSelfCut(it, destination)) {
                showNotification(t('op_move_into_self_error', { name: it.entryName || '' }), 'warning', 4500);
                return null;
            }
        }

        const shouldConfirmMove = !skipMoveConfirm && (!state.prefs || state.prefs.confirmDiskMove !== false);
        if (shouldConfirmMove) {
            const names = items
                .map((it) => {
                    if (!it) return '';
                    if (it.kind === 'mixEntry' || it.kind === 'bagEntry') return String(it.entryName || '');
                    return it.path ? (basenameOfPath(it.path) || it.path) : '';
                })
                .filter(Boolean);
            const resolvedSrcLoc = sourceLocation || (items[0] && items[0].path ? { kind: 'dir', path: dirnameOfPath(items[0].path) } : null);
            const moveRes = await showConfirmMoveDialog({
                count: items.length,
                names,
                sourceLocation: resolvedSrcLoc,
                destLocation: destination,
                isArchiveInvolved: hasArchiveSource || isArchiveDest
            });
            if (!moveRes || !moveRes.confirmed) {
                return { status: 'cancelled' };
            }
            if (moveRes.disableFutureConfirm) {
                if (!state.prefs || typeof state.prefs !== 'object') {
                    state.prefs = {};
                }
                state.prefs.confirmDiskMove = false;
                savePersistedState(true);
            }
        }
    }

    const destGen =
        expectedDestGeneration !== null && expectedDestGeneration !== undefined
            ? expectedDestGeneration
            : (targetPane && locationsEqual(targetPane.location, destination) && isArchiveDest
                ? targetPane.generation
                : null);

    const effectiveSourcePaneId = targetPane ? targetPane.id : null;

    if (isCut) {
        const cutPaths = items
            .filter((it) => it && it.kind === 'disk' && it.path)
            .map((it) => it.path);
        if (cutPaths.length > 0) {
            releaseVideoPipIfAffected({ paths: cutPaths });
        }
        const cutMixRoots = new Set();
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (!it) continue;
            if (it.kind === 'mixEntry' && it.rootPath) {
                cutMixRoots.add(it.rootPath);
            } else if (it.kind === 'bagEntry' && it.parent) {
                const r = _opsGetRootMixPath(it.parent);
                if (r) cutMixRoots.add(r);
            }
        }
        cutMixRoots.forEach((mixRoot) => releaseVideoPipIfAffected({ mixRoot }));
    }
    const destMixRoot = _opsGetRootMixPath(destination);
    if (destMixRoot) {
        releaseVideoPipIfAffected({ mixRoot: destMixRoot });
    }

    let res;
    try {
        res = await api.transfer_items({
            items,
            destination,
            isCut: !!isCut,
            expectedDestGeneration: destGen,
            conflictPolicy: 'ask',
            perItemResolutions: null,
            sourcePaneId: effectiveSourcePaneId
        });
    } catch (err) {
        _opsHandleMutationError(err, targetPane);
        return null;
    }

    if (res && res.status === 'conflicts') {
        const isSameContainer = !!(sourceLocation && locationsEqual(sourceLocation, destination));
        const resolved = await showConflictDialog({
            conflicts: res.conflicts || [],
            isMixDest: _opsIsArchiveLocation(destination),
            isSameContainer
        });
        if (!resolved) {
            return null;
        }

        if (!_opsIsArchiveLocation(destination) && destination.path) {
            const conflictsList = Array.isArray(res.conflicts) ? res.conflicts : [];
            const resArr = Array.isArray(resolved.resolutions) ? resolved.resolutions : null;
            const overwritePaths = [];
            for (let i = 0; i < conflictsList.length; i++) {
                const c = conflictsList[i];
                const name = c && (c.sourceName || c.source_name || c.name || c.targetName);
                if (!name) continue;
                let perAction = null;
                if (resArr) {
                    const entryRes = (resArr[i] && (!resArr[i].sourceName || resArr[i].sourceName === name))
                        ? resArr[i]
                        : resArr.find((r) => r && (r.sourceName === name || r.source_name === name));
                    perAction = entryRes ? entryRes.action : null;
                }
                if (resolved.policy === 'overwrite' || perAction === 'overwrite') {
                    overwritePaths.push(joinDiskPath(destination.path, name));
                }
            }
            if (overwritePaths.length > 0) {
                releaseVideoPipIfAffected({ paths: overwritePaths });
            }
        }

        try {
            res = await api.transfer_items({
                items,
                destination,
                isCut: !!isCut,
                expectedDestGeneration: destGen,
                conflictPolicy: resolved.policy || 'ask',
                perItemResolutions: resolved.resolutions || null,
                sourcePaneId: effectiveSourcePaneId
            });
        } catch (err) {
            _opsHandleMutationError(err, targetPane);
            return null;
        }
    }

    if (res && res.status === 'swapLocked') {
        res = await handleSwapLockedResult(res, targetPane);
    }

    if (!res || res.status === 'cancelled') {
        return res;
    }

    if (res.status === 'savedCopy') {
        if (targetPane && !_opsIsArchiveLocation(targetPane.location)) {
            await reloadPane(targetPane, { selectName: basenameOfPath(res.savedPath) });
        }
        return res;
    }

    if (res.status === 'ok') {
        const transferred = Number(res.transferred || 0);
        const skipped = Number(res.skipped || 0);
        const createdNames = Array.isArray(res.createdNames) ? res.createdNames : [];

        if (isCut && state.clipboard && state.clipboard.mode === 'cut') {
            state.clipboard = null;
            refreshActivePanesDom();
        }

        const reloadedPanes = new Set();
        const selectNames = createdNames.length > 0 ? createdNames : null;
        if (targetPane && locationsEqual(targetPane.location, destination)) {
            reloadedPanes.add(targetPane);
            await reloadPane(targetPane, { selectNames });
        } else if (targetPane) {
            reloadedPanes.add(targetPane);
            await reloadPane(targetPane);
        }

        // Refresh any other visible pane in the active tab viewing the destination.
        // Source panes of a Move (isCut) are updated surgically without reload flicker via ame://items-removed.
        const activeTab = getActiveTab();
        if (activeTab && activeTab.kind === 'explorer') {
            const visiblePanes = [
                activeTab.leftPane,
                activeTab.splitEnabled ? activeTab.rightPane : null
            ].filter(Boolean);
            for (let i = 0; i < visiblePanes.length; i++) {
                const p = visiblePanes[i];
                if (reloadedPanes.has(p) || !p.location) continue;
                const matchesDest = locationsEqual(p.location, destination);
                if (matchesDest) {
                    reloadedPanes.add(p);
                    await reloadPane(p, { selectNames });
                }
            }
        }

        updateStatusBar();
        updateToolbarState();

        if (transferred > 0) {
            let msg;
            if (isCut) {
                if (skipped > 0) {
                    msg = transferred === 1
                        ? t('op_moved_one_skipped', { skipped })
                        : t('op_moved_many_skipped', { count: transferred, skipped });
                } else {
                    msg = transferred === 1
                        ? t('op_moved_one')
                        : t('op_moved_many', { count: transferred });
                }
            } else if (isBagLocation(destination)) {
                if (skipped > 0) {
                    msg = transferred === 1
                        ? t('bag_inserted_one_skipped', { skipped })
                        : t('bag_inserted_many_skipped', { count: transferred, skipped });
                } else {
                    msg = transferred === 1
                        ? t('bag_inserted_one')
                        : t('bag_inserted_many', { count: transferred });
                }
            } else if (isMixLocation(destination)) {
                if (skipped > 0) {
                    msg = transferred === 1
                        ? t('op_inserted_mix_one_skipped', { skipped })
                        : t('op_inserted_mix_many_skipped', { count: transferred, skipped });
                } else {
                    msg = transferred === 1
                        ? t('op_inserted_mix_one')
                        : t('op_inserted_mix_many', { count: transferred });
                }
            } else if (skipped > 0) {
                msg = transferred === 1
                    ? t('op_transferred_copy_one_skipped', { skipped })
                    : t('op_transferred_copy_many_skipped', { count: transferred, skipped });
            } else {
                msg = transferred === 1
                    ? t('op_transferred_copy_one')
                    : t('op_transferred_copy_many', { count: transferred });
            }
            showNotification(msg, 'success', 3500);
        } else if (skipped > 0) {
            showNotification(
                skipped === 1 ? t('op_skipped_one') : t('op_skipped_many', { count: skipped }),
                'info',
                3000
            );
        } else {
            showNotification(t('op_nothing_to_transfer'), 'info', 2500);
        }
    }

    return res;
}

export async function pasteInto(targetPane) {
    if (!targetPane || !targetPane.location) return null;

    const internalClip = (state.clipboard && Array.isArray(state.clipboard.items) && state.clipboard.items.length > 0)
        ? state.clipboard
        : null;
    const osClip = await api.read_os_file_clipboard().catch(() => null);
    if (osClip && typeof osClip === 'object') {
        state.osClipboard = {
            hasFiles: !!osClip.hasFiles,
            count: Array.isArray(osClip.paths) ? osClip.paths.length : 0,
            isCut: !!osClip.isCut,
            seq: Number(osClip.seq || 0),
            allBagCompatible: osClip.allBagCompatible !== false
        };
    }

    const osSeqNum = Number((osClip && osClip.seq) || 0);
    const osMatchesOrPredatesInternal = !!(
        internalClip &&
        osClip &&
        (
            (internalClip.osSeq && osSeqNum === internalClip.osSeq) ||
            (internalClip.supersededOsSeq && osSeqNum === internalClip.supersededOsSeq)
        )
    );
    const useExternalOs = !!(
        osClip &&
        osClip.hasFiles &&
        Array.isArray(osClip.paths) &&
        osClip.paths.length > 0 &&
        !osMatchesOrPredatesInternal
    );

    if (useExternalOs) {
        const isCut = !!osClip.isCut;
        if (isBagLocation(targetPane.location) && osClip.allBagCompatible === false) {
            const badPath = osClip.paths.find((p) => !isBagAudioFilename(basenameOfPath(p) || p)) || osClip.paths[0];
            showNotification(t('op_bag_audio_only_error', { name: basenameOfPath(badPath) || badPath }), 'warning', 5000);
            return null;
        }
        const items = osClip.paths.map((p) => ({
            kind: 'disk',
            path: p,
            targetName: null
        }));
        const firstDir = osClip.paths[0] ? dirnameOfPath(osClip.paths[0]) : '';
        const sourceLocation = firstDir ? { kind: 'dir', path: firstDir } : null;
        if (
            isCut &&
            sourceLocation &&
            !_opsIsArchiveLocation(targetPane.location) &&
            osClip.paths.every((p) => locationsEqual({ kind: 'dir', path: dirnameOfPath(p) }, targetPane.location))
        ) {
            await api.clear_os_file_clipboard_if_seq({ expectedSeq: osSeqNum }).catch(() => {});
            await refreshOsClipboardProbe();
            showNotification(t('op_same_folder_noop'), 'info', 2500);
            return null;
        }

        const res = await executeTransfer(items, targetPane.location, {
            isCut,
            targetPane,
            sourceLocation
        });
        if (isCut && res && res.status === 'ok') {
            await api.clear_os_file_clipboard_if_seq({ expectedSeq: osSeqNum }).catch(() => {});
            await refreshOsClipboardProbe();
        }
        return res;
    }

    const clip = internalClip;
    if (!clip) {
        showNotification(t('op_clipboard_empty'), 'info', 2500);
        return null;
    }

    const isCut = clip.mode === 'cut';

    if (isBagLocation(targetPane.location) && clip.bagCompatible === false) {
        const dirKeySet = Array.isArray(clip.dirPaths) && clip.dirPaths.length > 0
            ? new Set(clip.dirPaths.map((p) => normalizePathKey(p)))
            : null;
        const badName = _opsFindFirstBagIncompatibleItem(clip.items, dirKeySet) || '';
        showNotification(t('op_bag_audio_only_error', { name: badName }), 'warning', 5000);
        return null;
    }

    // Cutting into the exact same folder, MIX, or BAG is a safe no-op
    if (isCut && locationsEqual(clip.sourceLocation, targetPane.location)) {
        const prevSeq = clip.osSeq || null;
        state.clipboard = null;
        if (prevSeq) {
            api.clear_os_file_clipboard_if_seq({ expectedSeq: prevSeq }).catch(() => {});
        }
        refreshActivePanesDom();
        updateStatusBar();
        updateToolbarState();
        showNotification(
            t(_opsIsArchiveLocation(targetPane.location) ? 'op_same_container_noop' : 'op_same_folder_noop'),
            'info',
            2500
        );
        return null;
    }

    const prevOsSeq = clip.osSeq || null;
    const res = await executeTransfer(clip.items, targetPane.location, {
        isCut,
        targetPane,
        sourceLocation: clip.sourceLocation,
        sourcePaneId: clip.sourcePaneId,
        knownDirPaths: clip.dirPaths || null
    });
    if (isCut && res && res.status === 'ok' && prevOsSeq) {
        api.clear_os_file_clipboard_if_seq({ expectedSeq: prevOsSeq }).catch(() => {});
        refreshOsClipboardProbe();
    }
    return res;
}

export async function transferDroppedPaths(osPaths, targetPane, targetLocationOverride = null) {
    if (!Array.isArray(osPaths) || osPaths.length === 0) return null;
    const destination = targetLocationOverride || (targetPane ? targetPane.location : null);
    if (!destination) return null;

    const items = osPaths
        .filter((p) => typeof p === 'string' && p.trim().length > 0)
        .map((p) => ({
            kind: 'disk',
            path: p,
            targetName: null
        }));

    if (items.length === 0) return null;

    return executeTransfer(items, destination, {
        isCut: false,
        targetPane,
        sourceLocation: null,
        sourcePaneId: null
    });
}

export async function transferInternalDrag(dragData, targetPane, targetLocationOverride = null, options = {}) {
    if (!dragData || !Array.isArray(dragData.items) || dragData.items.length === 0) return null;
    const destination = targetLocationOverride || (targetPane ? targetPane.location : null);
    if (!destination) return null;

    const isCrossWindow = Boolean(options && options.isCrossWindow);
    const mode = (options && (options.mode === 'copy' || options.mode === 'move')) ? options.mode : null;
    // Ignore accidental left-drag drop onto the exact same pane without a subfolder/MIX row target
    if (!mode && !isCrossWindow && !targetLocationOverride && targetPane && dragData.sourcePaneId === targetPane.id) {
        return null;
    }

    // Prevent dropping a folder/MIX onto itself
    if (targetLocationOverride && dragData.sourceLocation && locationsEqual(dragData.sourceLocation, targetLocationOverride)) {
        return null;
    }

    const forceCopy = Boolean(options && options.forceCopy);
    const isDiskSource = Boolean(
        dragData.sourceLocation &&
        !_opsIsArchiveLocation(dragData.sourceLocation) &&
        dragData.items.every((it) => it && it.kind === 'disk')
    );
    const isDiskDest = !_opsIsArchiveLocation(destination);
    // Explicit right-drag action overrides default; left-drag moves disk->disk (copies with Ctrl) and always copies for MIX/BAG.
    let isCut;
    if (mode === 'move') {
        isCut = true;
    } else if (mode === 'copy') {
        isCut = false;
    } else {
        isCut = isDiskSource && isDiskDest && !forceCopy;
    }

    if (isCut && dragData.sourceLocation && locationsEqual(dragData.sourceLocation, destination)) {
        return null;
    }

    const knownDirPaths = (Array.isArray(dragData.entries) && dragData.sourceLocation && !_opsIsArchiveLocation(dragData.sourceLocation))
        ? dragData.entries.filter((e) => e && e.isDir).map((e) => joinDiskPath(dragData.sourceLocation.path, e.name))
        : null;

    return executeTransfer(dragData.items, destination, {
        isCut,
        targetPane,
        sourceLocation: dragData.sourceLocation || null,
        sourcePaneId: dragData.sourcePaneId || null,
        knownDirPaths
    });
}

export async function duplicateInternalDrag(dragData, targetPane, targetLocationOverride = null) {
    if (!dragData || !Array.isArray(dragData.items) || dragData.items.length === 0) return null;
    const destination = targetLocationOverride || (targetPane ? targetPane.location : null);
    if (!destination) return null;

    // Prevent dropping a folder/MIX onto itself
    if (targetLocationOverride && dragData.sourceLocation && locationsEqual(dragData.sourceLocation, targetLocationOverride)) {
        return null;
    }

    const isArchiveDest = _opsIsArchiveLocation(destination);
    const isBagDest = isBagLocation(destination);
    const isSameContainer = Boolean(dragData.sourceLocation && locationsEqual(dragData.sourceLocation, destination));

    const knownDirPaths = (Array.isArray(dragData.entries) && dragData.sourceLocation && !_opsIsArchiveLocation(dragData.sourceLocation))
        ? dragData.entries.filter((e) => e && e.isDir).map((e) => joinDiskPath(dragData.sourceLocation.path, e.name))
        : null;

    // Validate BAG audio-only compatibility before prompting for duplicate names
    if (isBagDest) {
        const dirKeySet = Array.isArray(knownDirPaths) && knownDirPaths.length > 0
            ? new Set(knownDirPaths.map((p) => normalizePathKey(p)))
            : null;
        const badName = _opsFindFirstBagIncompatibleItem(dragData.items, dirKeySet);
        if (badName) {
            showNotification(t('op_bag_audio_only_error', { name: badName }), 'warning', 5000);
            return null;
        }
    }

    const hasEntries = Array.isArray(dragData.entries) && dragData.entries.length === dragData.items.length;
    const dialogItems = dragData.items.map((it, idx) => {
        const rawName = (hasEntries && dragData.entries[idx] && dragData.entries[idx].name)
            ? String(dragData.entries[idx].name)
            : (it.kind === 'disk' ? (basenameOfPath(it.path) || it.path) : String(it.entryName || ''));
        const displayName = (it.kind === 'bagEntry' && !isBagDest && rawName && !/\.wav$/i.test(rawName))
            ? `${rawName}.wav`
            : rawName;
        return { name: displayName };
    });

    const dlgRes = await showDuplicateDialog({
        items: dialogItems,
        isMix: isArchiveDest,
        allowSameName: !isSameContainer
    });
    if (!dlgRes) return null;

    const renamedItems = dragData.items.map((it, idx) => {
        const baseName = dialogItems[idx] ? dialogItems[idx].name : '';
        const targetName = (dlgRes.mode === 'single' && idx === 0)
            ? String(dlgRes.newName || '').trim()
            : _opsApplySuffix(baseName, String(dlgRes.suffix || '_copy'));
        return Object.assign({}, it, { targetName });
    });

    return executeTransfer(renamedItems, destination, {
        isCut: false,
        targetPane,
        sourceLocation: dragData.sourceLocation || null,
        sourcePaneId: dragData.sourcePaneId || null,
        knownDirPaths
    });
}

export async function duplicateSelected(pane) {
    if (!pane || !pane.location) return null;
    const selected = getSelectedEntries(pane);
    if (selected.length === 0) {
        showNotification(t('op_select_to_duplicate'), 'info', 2500);
        return null;
    }

    const inMix = isMixLocation(pane.location);
    const inBag = isBagLocation(pane.location);
    const dlgRes = await showDuplicateDialog({ items: selected, isMix: inMix || inBag });
    if (!dlgRes) return null;

    if (inBag) {
        const bagItems = selected.map((e, idx) => {
            const targetName =
                dlgRes.mode === 'single' && idx === 0
                    ? String(dlgRes.newName || '').trim()
                    : _opsApplySuffix(e.name, String(dlgRes.suffix || '_copy'));
            return {
                kind: 'bagEntry',
                parent: cloneLocation(pane.location.parent),
                bagName: String(pane.location.bagName || ''),
                idxName: String(pane.location.idxName || ''),
                entryName: String(e.name || ''),
                targetName
            };
        });
        return executeTransfer(bagItems, pane.location, {
            isCut: false,
            targetPane: pane,
            sourceLocation: pane.location,
            sourcePaneId: pane.id
        });
    }

    if (inMix) {
        const dupItems = [];
        if (dlgRes.mode === 'single') {
            const e = selected[0];
            dupItems.push({
                oldId: Number(e.id) >>> 0,
                oldName: e.nameKnown !== false ? String(e.name) : null,
                newName: String(dlgRes.newName || '').trim()
            });
        } else {
            const suffix = String(dlgRes.suffix || '_copy');
            for (let i = 0; i < selected.length; i++) {
                const e = selected[i];
                dupItems.push({
                    oldId: Number(e.id) >>> 0,
                    oldName: e.nameKnown !== false ? String(e.name) : null,
                    newName: _opsApplySuffix(e.name, suffix)
                });
            }
        }

        releaseVideoPipIfAffected({ mixRoot: pane.location.rootPath });

        let res;
        try {
            res = await api.duplicate_mix_entries({
                location: pane.location,
                expectedGeneration: pane.generation,
                items: dupItems,
                sourcePaneId: pane.id
            });
        } catch (err) {
            _opsHandleMutationError(err, pane);
            return null;
        }

        if (res && res.status === 'swapLocked') {
            res = await handleSwapLockedResult(res, pane);
        }

        if (res && res.status === 'ok') {
            const created = Array.isArray(res.createdNames) ? res.createdNames : [];
            const fallbackNames = dupItems.map((d) => d && d.newName).filter(Boolean);
            await reloadPane(pane, {
                selectNames: created.length > 0 ? created : (fallbackNames.length > 0 ? fallbackNames : null)
            });
            showNotification(
                dupItems.length === 1 ? t('op_dup_mix_one') : t('op_dup_mix_many', { count: dupItems.length }),
                'success',
                3500
            );
        }
        return res;
    }

    // Disk duplicate via transfer_items with explicit targetName(s)
    const diskItems = selected.map((e, idx) => {
        const targetName =
            dlgRes.mode === 'single' && idx === 0
                ? String(dlgRes.newName || '').trim()
                : _opsApplySuffix(e.name, String(dlgRes.suffix || '_copy'));
        return {
            kind: 'disk',
            path: joinDiskPath(pane.location.path, e.name),
            targetName
        };
    });

    return executeTransfer(diskItems, pane.location, {
        isCut: false,
        targetPane: pane,
        sourceLocation: pane.location,
        sourcePaneId: pane.id
    });
}

export async function createFolderInPane(pane) {
    if (!pane || !pane.location) return null;
    if (_opsIsArchiveLocation(pane.location)) {
        showNotification(t('op_mix_no_subfolders'), 'warning', 4000);
        return null;
    }

    const name = await showCreateFolderDialog(pane.location.path);
    if (!name) return null;

    try {
        const res = await api.create_folder({
            dirPath: pane.location.path,
            name,
            sourcePaneId: pane.id
        });
        const createdName = (res && res.name) ? res.name : name;
        await reloadPane(pane, { selectName: createdName });
        showNotification(t('op_folder_created', { name: createdName }), 'success', 3000);
        return res;
    } catch (err) {
        _opsHandleMutationError(err, pane);
        return null;
    }
}

function _opsDescribeLocation(loc) {
    if (!loc || typeof loc !== 'object') return '';
    if (isBagLocation(loc)) {
        const parentStr = _opsDescribeLocation(loc.parent);
        const bagName = String(loc.bagName || '');
        return parentStr ? `${parentStr} / ${bagName}` : bagName;
    }
    if (isMixLocation(loc)) {
        const root = String(loc.rootPath || '');
        const chain = Array.isArray(loc.nestedChain)
            ? loc.nestedChain.map((s) => String(s && s.name ? s.name : '')).filter(Boolean)
            : [];
        return chain.length > 0 ? `${root} / ${chain.join(' / ')}` : root;
    }
    return String(loc.path || '');
}

function _opsFindExpectedGenerationForLocation(destLocation, fallbackPane = null) {
    if (!destLocation) return null;
    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer') {
        const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
        for (let i = 0; i < panes.length; i++) {
            if (locationsEqual(panes[i].location, destLocation) && Number.isFinite(Number(panes[i].generation))) {
                return Number(panes[i].generation);
            }
        }
    }
    if (fallbackPane && locationsEqual(fallbackPane.location, destLocation) && Number.isFinite(Number(fallbackPane.generation))) {
        return Number(fallbackPane.generation);
    }
    return null;
}

async function _opsReloadMatchingPanes(destLocation, primaryPane, selectName = null) {
    if (!destLocation) return;
    const reloaded = new Set();
    if (primaryPane && primaryPane.location && locationsEqual(primaryPane.location, destLocation)) {
        reloaded.add(primaryPane);
        await reloadPane(primaryPane, { selectName });
    }
    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer') {
        const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
        for (let i = 0; i < panes.length; i++) {
            const p = panes[i];
            if (reloaded.has(p)) continue;
            if (p.location && locationsEqual(p.location, destLocation)) {
                reloaded.add(p);
                await reloadPane(p, { selectName: reloaded.size === 1 ? selectName : null });
            }
        }
    }
}

async function _opsResolveCreateResult(res, pane) {
    if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, pane);
        if (!recovered || recovered.status === 'cancelled') {
            return { outcome: 'cancelled', alreadyNotified: true };
        }
        if (recovered.status === 'savedCopy' || recovered.savedAsCopy) {
            return { outcome: 'savedCopy', alreadyNotified: true };
        }
        return { outcome: 'ok', alreadyNotified: true };
    }
    const tr = res && res.transferResult ? res.transferResult : null;
    if (
        (res && res.skipped)
        || (tr && (tr.status === 'skipped' || (Number(tr.skipped) > 0 && Number(tr.transferred || 0) === 0)))
    ) {
        return { outcome: 'skipped', alreadyNotified: false };
    }
    return { outcome: 'ok', alreadyNotified: false };
}

function _opsMarkStaleIfNeeded(err, pane) {
    if (err && err.code === 'staleGeneration' && pane) {
        pane.isStale = true;
        pane.staleReason = 'staleGeneration';
        refreshActivePanesDom();
        renderTabs();
        updateStatusBar();
    }
}

export async function createMixInPane(pane) {
    if (!pane || !pane.location) return null;
    if (isBagLocation(pane.location)) {
        showNotification(t('op_create_mix_disk_only'), 'warning', 4000);
        return null;
    }

    const matchedProfile = resolveProfileForLocation(pane.location);
    const defaultGame =
        matchedProfile && matchedProfile.game && matchedProfile.game !== 'other'
            ? matchedProfile.game
            : null;

    const inMix = isMixLocation(pane.location);
    const destDisplay = inMix ? _opsDescribeLocation(pane.location) : pane.location.path;
    const opts = await showCreateMixDialog(destDisplay, defaultGame);
    if (!opts) return null;

    if (!inMix) {
        try {
            const res = await api.create_mix({
                dirPath: pane.location.path,
                fileName: opts.fileName,
                game: opts.game,
                encrypted: opts.encrypted,
                checksum: opts.checksum,
                includeLmd: opts.includeLmd,
                sourcePaneId: pane.id
            });
            const createdName = (res && res.createdPath) ? basenameOfPath(res.createdPath) : opts.fileName;
            await _opsReloadMatchingPanes(pane.location, pane, createdName);
            showNotification(t('op_mix_created', { name: createdName }), 'success', 3500);
            return res;
        } catch (err) {
            _opsHandleMutationError(err, pane);
            return null;
        }
    }

    const nestedMixRoot = _opsGetRootMixPath(pane.location);
    if (nestedMixRoot) {
        releaseVideoPipIfAffected({ mixRoot: nestedMixRoot });
    }
    try {
        const res = await api.createBlankFile({
            destLocation: cloneLocation(pane.location),
            fileName: opts.fileName,
            spec: {
                kind: 'mix',
                game: opts.game,
                encrypted: Boolean(opts.encrypted),
                checksum: Boolean(opts.checksum),
                includeLmd: Boolean(opts.includeLmd)
            },
            conflictPolicy: 'rename',
            expectedDestGeneration: _opsFindExpectedGenerationForLocation(pane.location, pane),
            sourcePaneId: pane.id || null
        });
        const resolved = await _opsResolveCreateResult(res, pane);
        if (resolved.outcome === 'cancelled' || resolved.outcome === 'savedCopy') {
            return null;
        }
        if (resolved.outcome === 'skipped') {
            showNotification(t('nfd_toast_skipped', { name: opts.fileName }), 'info', 3000);
            return res;
        }
        const createdName = (res && res.savedName) ? String(res.savedName) : opts.fileName;
        await _opsReloadMatchingPanes(pane.location, pane, createdName);
        if (!resolved.alreadyNotified) {
            showNotification(t('op_mix_created', { name: createdName }), 'success', 3500);
        }
        return res;
    } catch (err) {
        _opsHandleMutationError(err, pane);
        return null;
    }
}

export async function createBlankFileInPane(pane, kind) {
    if (!pane || !pane.location) return null;
    const normKind = String(kind || '').trim().toLowerCase();
    const inBag = isBagLocation(pane.location);
    const inMix = isMixLocation(pane.location);
    if (inBag && normKind !== 'audio') {
        return null;
    }

    const matchedProfile = resolveProfileForLocation(pane.location);
    const defaultGame =
        matchedProfile && matchedProfile.game && matchedProfile.game !== 'other'
            ? matchedProfile.game
            : null;

    const tab = getActiveTab();
    const activePal = (tab && tab.kind === 'explorer' && tab.pinnedPalette)
        ? tab.pinnedPalette
        : (state && state.activePalette ? state.activePalette : null);

    const dlg = await showCreateBlankFileDialog(normKind, {
        destLabel: _opsDescribeLocation(pane.location),
        inMix,
        inBag,
        defaultGame,
        activePaletteTarget: activePal && activePal.target ? activePal.target : null,
        activePaletteName: activePal && activePal.name ? activePal.name : null
    });
    if (!dlg) return null;

    const targetMixRoot = _opsGetRootMixPath(pane.location);
    if (targetMixRoot) {
        releaseVideoPipIfAffected({ mixRoot: targetMixRoot });
    }
    try {
        const res = await api.createBlankFile({
            destLocation: cloneLocation(pane.location),
            fileName: dlg.fileName,
            spec: dlg.spec,
            conflictPolicy: dlg.conflictPolicy,
            expectedDestGeneration: _opsFindExpectedGenerationForLocation(pane.location, pane),
            sourcePaneId: pane.id || null
        });
        const resolved = await _opsResolveCreateResult(res, pane);
        if (resolved.outcome === 'cancelled' || resolved.outcome === 'savedCopy') {
            return null;
        }
        if (resolved.outcome === 'skipped') {
            showNotification(t('nfd_toast_skipped', { name: dlg.fileName }), 'info', 3000);
            return res;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : dlg.fileName;
        await _opsReloadMatchingPanes(pane.location, pane, savedName);
        if (!resolved.alreadyNotified) {
            showNotification(t('nfd_toast_created', { name: savedName }), 'success', 3000);
        }
        return res;
    } catch (err) {
        _opsMarkStaleIfNeeded(err, pane);
        const errMsg = (err && err.message) ? err.message : t('op_mutation_failed');
        showNotification(t('nfd_toast_failed', { error: errMsg }), 'error', 5500);
        return null;
    }
}

export async function createNewVplInPane(pane) {
    if (!pane || !pane.location || isBagLocation(pane.location)) return null;

    const tab = getActiveTab();
    const partner = (tab && tab.kind === 'explorer' && tab.splitEnabled)
        ? (tab.leftPane === pane ? tab.rightPane : tab.leftPane)
        : null;
    const partnerLocation = partner && partner.location ? cloneLocation(partner.location) : null;
    const matchedProfile = resolveProfileForLocation(pane.location);
    const profileDir = matchedProfile && matchedProfile.rootDir ? matchedProfile.rootDir : null;

    let palettes = [];
    try {
        const discovered = await api.discoverContextPalettes({
            location: pane.location,
            profileDir,
            partnerLocation,
            forceRefresh: false
        });
        if (Array.isArray(discovered)) palettes = discovered;
    } catch (_) {
        palettes = [];
    }

    const activePalette = (tab && tab.kind === 'explorer' && tab.pinnedPalette)
        ? tab.pinnedPalette
        : (state && state.activePalette ? state.activePalette : null);

    const cfg = await showCreateVplDialog({
        defaultFileName: 'voxels.vpl',
        palettes,
        activePalette,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation
    });
    if (!cfg) return null;

    const vplMixRoot = _opsGetRootMixPath(cfg.dest.location);
    if (vplMixRoot) {
        releaseVideoPipIfAffected({ mixRoot: vplMixRoot });
    }
    try {
        const res = await api.createNewVplFile({
            paletteTarget: cfg.paletteTarget,
            preset: cfg.preset,
            sectionCount: cfg.sectionCount,
            remapStart: cfg.remapStart,
            remapEnd: cfg.remapEnd,
            isSixBit: cfg.isSixBit,
            dest: cfg.dest,
            expectedDestGeneration: _opsFindExpectedGenerationForLocation(cfg.dest.location, pane),
            sourcePaneId: pane.id || null
        });
        const resolved = await _opsResolveCreateResult(res, pane);
        if (resolved.outcome === 'cancelled' || resolved.outcome === 'savedCopy') {
            return null;
        }
        if (resolved.outcome === 'skipped') {
            showNotification(t('nfd_toast_skipped', { name: cfg.dest.fileName }), 'info', 3000);
            return res;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : cfg.dest.fileName;
        await _opsReloadMatchingPanes(cfg.dest.location, pane, savedName);
        if (!resolved.alreadyNotified) {
            showNotification(t('nfd_toast_created', { name: savedName }), 'success', 3000);
        }
        return res;
    } catch (err) {
        _opsMarkStaleIfNeeded(err, pane);
        const errMsg = (err && err.message) ? err.message : t('op_mutation_failed');
        showNotification(t('nfd_toast_failed', { error: errMsg }), 'error', 5500);
        return null;
    }
}

export async function openMixProperties(pane, locationOverride = null) {
    const targetLoc = locationOverride || (pane && pane.location ? pane.location : null);
    if (!targetLoc || !isMixLocation(targetLoc)) {
        showNotification(t('op_open_mix_for_props'), 'info', 3000);
        return null;
    }

    let meta = (!locationOverride && pane) ? pane.mixMeta : null;
    let expectedGen = (!locationOverride && pane) ? pane.generation : null;

    if (!meta) {
        try {
            const listed = await api.list_location({ location: targetLoc, verifyChecksum: false });
            meta = listed ? (listed.mixMeta || null) : null;
            expectedGen = listed ? Number(listed.generation || 0) : null;
        } catch (err) {
            _opsHandleMutationError(err, pane);
            return null;
        }
    }

    const opts = await showMixPropertiesDialog(meta, targetLoc);
    if (!opts) return null;

    if (meta) {
        const sameGame = String(meta.game || '').toLowerCase() === String(opts.game || '').toLowerCase();
        const sameEnc = !!meta.isEncrypted === !!opts.encrypted;
        const sameSha = !!meta.hasChecksum === !!opts.checksum;
        const sameLmd = !!meta.hasLmd === !!opts.includeLmd;
        if (sameGame && sameEnc && sameSha && sameLmd) {
            showNotification(t('op_no_changes_to_apply'), 'info', 2500);
            return null;
        }
    }

    releaseVideoPipIfAffected({ mixRoot: targetLoc.rootPath });

    let res;
    try {
        res = await api.update_mix_options({
            location: targetLoc,
            expectedGeneration: expectedGen,
            game: opts.game,
            encrypted: opts.encrypted,
            checksum: opts.checksum,
            includeLmd: opts.includeLmd,
            sourcePaneId: pane ? pane.id : null
        });
    } catch (err) {
        _opsHandleMutationError(err, pane);
        return null;
    }

    if (res && res.status === 'swapLocked') {
        res = await handleSwapLockedResult(res, pane);
    }

    if (res && res.status === 'ok') {
        if (pane) await reloadPane(pane);
        showNotification(t('op_mix_props_applied'), 'success', 3500);
    }
    return res;
}

export async function verifyActiveMixChecksum(pane) {
    if (!pane || !pane.location || !isMixLocation(pane.location)) {
        showNotification(t('op_sha1_mix_only'), 'info', 3000);
        return null;
    }

    try {
        const report = await api.verify_mix_checksum({ location: pane.location });
        if (!report || !report.hasChecksum) {
            showNotification(t('op_sha1_missing'), 'warning', 4000);
            return report;
        }
        if (pane.mixMeta) {
            pane.mixMeta.checksumValid = !!report.valid;
        }
        renderPaneHeaderOnly(pane);
        updateStatusBar();
        renderInspectorSlot(pane);

        if (report.valid) {
            showNotification(t('op_sha1_valid', { hash: report.actualHex || '' }), 'success', 4500);
        } else {
            showNotification(
                t('op_sha1_invalid', {
                    expected: report.expectedHex || '?',
                    actual: report.actualHex || '?'
                }),
                'error',
                6500
            );
        }
        return report;
    } catch (err) {
        _opsHandleMutationError(err, pane);
        return null;
    }
}

export async function renameSelected(pane) {
    if (!pane || !pane.location) return null;
    const selected = getSelectedEntries(pane);
    if (selected.length !== 1) {
        showNotification(t('op_select_one_to_rename'), 'info', 2500);
        return null;
    }

    const entry = selected[0];
    const inMix = isMixLocation(pane.location);
    const inBag = isBagLocation(pane.location);
    const isUnknownId = inMix && entry.nameKnown === false;

    const newName = await showRenameDialog({
        currentName: entry.name,
        isMixEntry: inMix || inBag,
        isUnknownId,
        isDir: !!entry.isDir
    });
    if (!newName) return null;

    if (inBag) {
        const stem = String(newName).trim().replace(/\.wav$/i, '');
        if (!stem || stem.length > 15 || /[^\x20-\x7E]/.test(stem)) {
            showNotification(t('bag_rename_hint'), 'warning', 5000);
            return null;
        }
        const bagMixRoot = _opsGetRootMixPath(pane.location);
        if (bagMixRoot) {
            releaseVideoPipIfAffected({ mixRoot: bagMixRoot });
        }
        try {
            const finalName = await api.renameBagEntry({
                location: cloneLocation(pane.location),
                entryName: String(entry.name || ''),
                newName,
                expectedGeneration: pane.generation,
                sourcePaneId: pane.id
            });
            const selectTarget = (typeof finalName === 'string' && finalName) ? finalName : newName;
            await reloadPane(pane, { selectName: selectTarget });
            showNotification(t('bag_renamed_toast', { name: selectTarget }), 'success', 3000);
            return finalName;
        } catch (err) {
            _opsHandleMutationError(err, pane);
            return null;
        }
    }

    if (inMix) {
        const targetEntryId = Number(entry.id) >>> 0;
        releaseVideoPipIfAffected({ mixRoot: pane.location.rootPath });

        let res;
        try {
            res = await api.rename_mix_entry({
                location: pane.location,
                expectedGeneration: pane.generation,
                oldId: targetEntryId,
                oldName: entry.nameKnown !== false ? String(entry.name) : null,
                newName,
                sourcePaneId: pane.id
            });
        } catch (err) {
            _opsHandleMutationError(err, pane);
            return null;
        }

        if (res && res.status === 'swapLocked') {
            res = await handleSwapLockedResult(res, pane);
        }

        if (res && res.status === 'ok') {
            await reloadPane(pane, { selectName: newName });
            showNotification(t('op_entry_renamed', { name: newName }), 'success', 3000);
        }
        return res;
    }

    try {
        const targetDiskPath = joinDiskPath(pane.location.path, entry.name);
        releaseVideoPipIfAffected({ paths: [targetDiskPath] });
        const res = await api.rename_disk_item({
            path: targetDiskPath,
            newName,
            sourcePaneId: pane.id
        });
        const finalName = (res && res.name) ? res.name : newName;
        await reloadPane(pane, { selectName: finalName });
        showNotification(t('op_item_renamed', { name: finalName }), 'success', 3000);
        return res;
    } catch (err) {
        _opsHandleMutationError(err, pane);
        return null;
    }
}

export async function deleteSelected(pane, { skipConfirm = false } = {}) {
    if (!pane || !pane.location) return null;
    const selected = getSelectedEntries(pane);
    if (selected.length === 0) {
        showNotification(t('op_select_to_delete'), 'info', 2500);
        return null;
    }

    const inMix = isMixLocation(pane.location);
    const inBag = isBagLocation(pane.location);
    if (!skipConfirm) {
        const confirmed = await showConfirmDeleteDialog({
            count: selected.length,
            names: selected.map((e) => e.name),
            isMix: inMix || inBag,
            location: pane.location
        });
        if (!confirmed) return null;
    }

    if (inBag) {
        const entryNames = selected.map((e) => String(e.name || '')).filter(Boolean);
        const bagMixRoot = _opsGetRootMixPath(pane.location);
        if (bagMixRoot) {
            releaseVideoPipIfAffected({ mixRoot: bagMixRoot });
        }
        try {
            const deletedCount = await api.deleteBagEntries({
                location: cloneLocation(pane.location),
                entryNames,
                expectedGeneration: pane.generation,
                sourcePaneId: pane.id
            });
            await reloadPane(pane);
            const count = typeof deletedCount === 'number' ? deletedCount : entryNames.length;
            showNotification(
                count === 1 ? t('bag_deleted_one') : t('bag_deleted_many', { count }),
                'success',
                3500
            );
            return deletedCount;
        } catch (err) {
            _opsHandleMutationError(err, pane);
            return null;
        }
    }

    if (inMix) {
        const ids = selected
            .filter((e) => e.id !== null && e.id !== undefined)
            .map((e) => Number(e.id) >>> 0);
        releaseVideoPipIfAffected({ mixRoot: pane.location.rootPath });
        let res;
        try {
            res = await api.delete_mix_entries({
                location: pane.location,
                expectedGeneration: pane.generation,
                ids,
                sourcePaneId: pane.id
            });
        } catch (err) {
            _opsHandleMutationError(err, pane);
            return null;
        }

        if (res && res.status === 'swapLocked') {
            res = await handleSwapLockedResult(res, pane);
        }

        if (res && res.status === 'ok') {
            await reloadPane(pane);
            showNotification(
                ids.length === 1 ? t('op_deleted_mix_one') : t('op_deleted_mix_many', { count: ids.length }),
                'success',
                3500
            );
        }
        return res;
    }

    try {
        const paths = selected.map((e) => joinDiskPath(pane.location.path, e.name));
        releaseVideoPipIfAffected({ paths });
        const res = await api.delete_disk_items({
            paths,
            sourcePaneId: pane.id
        });
        await reloadPane(pane);
        const count = (res && typeof res.deleted === 'number') ? res.deleted : paths.length;
        showNotification(
            count === 1 ? t('op_deleted_disk_one') : t('op_deleted_disk_many', { count }),
            'success',
            3500
        );
        return res;
    } catch (err) {
        _opsHandleMutationError(err, pane);
        return null;
    }
}

export function buildTransferItemFromSearchHit(hit) {
    if (!hit || !hit.containerLocation) return null;
    if (isMixLocation(hit.containerLocation)) {
        const chain = Array.isArray(hit.containerLocation.nestedChain)
            ? hit.containerLocation.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
            : [];
        return {
            kind: 'mixEntry',
            rootPath: hit.containerLocation.rootPath,
            nestedChain: chain,
            entryId: Number(hit.id) >>> 0,
            entryName: String(hit.name || ''),
            nameKnown: hit.nameKnown !== false,
            targetName: null
        };
    }
    const diskPath = hit.diskPath || joinDiskPath(hit.containerLocation.path, hit.name);
    return {
        kind: 'disk',
        path: diskPath,
        targetName: null
    };
}

export function copySearchHit(hit) {
    const item = buildTransferItemFromSearchHit(hit);
    if (!item) return false;
    state.clipboard = {
        mode: 'copy',
        sourceLocation: cloneLocation(hit.containerLocation),
        items: [item],
        sourcePaneId: null,
        selectedKeys: [],
        osSeq: 0
    };
    updateStatusBar();
    updateToolbarState();
    _opsSyncClipboardToOs(state.clipboard);
    showNotification(t('op_hit_copied', { name: hit.name }), 'info', 2500);
    return true;
}

export async function extractSearchHitToFolder(hit) {
    const item = buildTransferItemFromSearchHit(hit);
    if (!item) return null;
    try {
        const destDir = await api.pick_folder({ defaultDir: state.lastDir || state.defaultDir || null });
        if (!destDir) return null;
        return executeTransfer([item], { kind: 'dir', path: destDir }, {
            isCut: false,
            targetPane: null,
            sourceLocation: hit.containerLocation
        });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('op_extract_failed'), 'error', 4500);
        return null;
    }
}

function _opsResolveExtractDefaultDir(location) {
    if (!location || typeof location !== 'object') {
        return state.lastDir || state.defaultDir || null;
    }
    if (location.kind === 'dir' && location.path) {
        return location.path;
    }
    if (location.kind === 'mix' && location.rootPath) {
        return dirnameOfPath(location.rootPath) || state.lastDir || state.defaultDir || null;
    }
    if (location.kind === 'bag' && location.parent) {
        return _opsResolveExtractDefaultDir(location.parent);
    }
    return state.lastDir || state.defaultDir || null;
}

export async function extractSelectedToFolder(pane) {
    if (!pane || !pane.location || !_opsIsArchiveLocation(pane.location)) return null;
    const selected = getSelectedEntries(pane);
    if (selected.length === 0) {
        showNotification(t('op_select_to_extract'), 'info', 2500);
        return null;
    }
    const items = buildTransferItemsFromEntries(pane.location, selected);
    if (items.length === 0) return null;
    try {
        const destDir = await api.pick_folder({ defaultDir: _opsResolveExtractDefaultDir(pane.location) });
        if (!destDir) return null;
        return await executeTransfer(items, { kind: 'dir', path: destDir }, {
            isCut: false,
            targetPane: null,
            sourceLocation: pane.location
        });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('op_extract_failed'), 'error', 4500);
        return null;
    }
}

export async function extractArchiveToFolder(archiveLocation, options = {}) {
    if (!archiveLocation || !_opsIsArchiveLocation(archiveLocation)) return null;
    const {
        entries = null,
        subfolderParentDir = null,
        subfolderName = null,
        reloadDiskPane = null
    } = options || {};

    try {
        let entryList = Array.isArray(entries) ? entries : null;
        if (!entryList) {
            const listed = await api.list_location({ location: archiveLocation, verifyChecksum: false });
            entryList = Array.isArray(listed && listed.entries) ? listed.entries : [];
        }
        if (entryList.length === 0) {
            showNotification(t('op_archive_empty_extract'), 'info', 2800);
            return null;
        }

        const items = buildTransferItemsFromEntries(archiveLocation, entryList);
        if (items.length === 0) {
            showNotification(t('op_archive_empty_extract'), 'info', 2800);
            return null;
        }

        let targetDir = null;
        let createdFolderName = null;

        if (subfolderParentDir && subfolderName) {
            const cleanName = String(subfolderName).trim();
            if (!cleanName) return null;
            const candidatePath = joinDiskPath(subfolderParentDir, cleanName);
            const existing = await api.inspect_path({ path: candidatePath }).catch(() => null);
            if (existing && existing.exists && !existing.isDir) {
                showNotification(t('op_extract_subfolder_file_conflict', { name: cleanName }), 'warning', 4500);
                return null;
            }
            if (!existing || !existing.exists) {
                const created = await api.create_folder({
                    dirPath: subfolderParentDir,
                    name: cleanName,
                    sourcePaneId: reloadDiskPane ? reloadDiskPane.id : null
                });
                targetDir = (created && created.createdPath) ? created.createdPath : candidatePath;
                createdFolderName = (created && created.name) ? created.name : cleanName;
            } else {
                targetDir = existing.canonicalPath || candidatePath;
                createdFolderName = cleanName;
            }
        } else {
            const defaultDir = _opsResolveExtractDefaultDir(archiveLocation);
            targetDir = await api.pick_folder({ defaultDir });
            if (!targetDir) return null;
        }

        const res = await executeTransfer(items, { kind: 'dir', path: targetDir }, {
            isCut: false,
            targetPane: null,
            sourceLocation: archiveLocation
        });

        if (reloadDiskPane && createdFolderName && res && res.status === 'ok') {
            await reloadPane(reloadDiskPane, { selectName: createdFolderName });
        }
        return res;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('op_extract_failed'), 'error', 4500);
        return null;
    }
}
