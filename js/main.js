/**
 * Advanced MIX Editor — Application Bootstrap, Tauri Event Wiring & Native OS Drag-Drop
 */

import { api, isNativeApp, getCurrentWindowLabel, listenEvent, listenWindowEvent, listenDragDrop } from './core/native_bridge.js';
import { t, initLanguageSelector, syncLanguageFromState } from './i18n/index.js';
import { syncMenuShortcuts } from './core/hotkeys.js';
import {
    state,
    createExplorerTab,
    createPaneState,
    getActiveTab,
    getActivePane,
    isMixLocation,
    locationsEqual,
    loadPersistedState,
    applyExternalConfigUpdate,
    savePersistedState
} from './core/state.js';
import {
    escapeHtml,
    showNotification,
    initTooltips,
    updateStatusBar,
    updateToolbarState,
    toggleInspectorDrawer,
    setDrawerMode,
    syncDrawerChrome,
    registerInspectorRenderer,
    registerPipCountProvider,
    registerWindowStateProvider
} from './core/ui.js';
import {
    initTaskManager,
    registerTasksPipHost,
    refreshTasksUi
} from './core/task_manager.js';
import {
    initWindowManager,
    getWindowLabel,
    getAppWindowCount,
    isClosingForTabTransfer,
    syncWindowSummary
} from './core/window_manager.js';
import { transferDroppedPaths, dirnameOfPath, basenameOfPath, handleSwapLockedResult, refreshOsClipboardProbe } from './explorer/operations.js';
import { registerMediaViewers } from './viewers/media_viewer.js';
import { registerAudioViewers, hasUnsavedAudioChanges } from './viewers/audio_viewer.js';
import { registerTextHexViewers, hasUnsavedTextChanges } from './viewers/text_hex_viewer.js';
import { registerVideoViewers } from './viewers/video_viewer.js';
import { registerMixViewer } from './viewers/mix_viewer.js';
import { registerShpViewer } from './viewers/shp_viewer.js';
import { registerVxlViewers, hasUnsavedVplChanges } from './viewers/vxl_viewer.js';
import { registerCsfViewer, hasUnsavedCsfChanges } from './viewers/csf_viewer.js';
import { registerTmpViewer, hasUnsavedTmpChanges } from './viewers/tmp_viewer.js';
import { registerMapViewer, hasUnsavedMapChanges } from './viewers/map_viewer.js';
import { registerFntViewer } from './viewers/fnt_viewer.js';
import { initPipManager, initPipHostWindow, getOpenPipCount, hasAnyDirtyPipWindow } from './viewers/pip_manager.js';
import { findViewerForEntry } from './viewers/registry.js';
import {
    findPaneById,
    resolveRowDropTargetLocation,
    markMatchingPanesStale,
    handleLocationStaleEvent,
    applyRemovedItemsToMatchingPanes,
    handleRemoteFileDropHover,
    handleRemoteFileDropCommit,
    clearAllDragHighlights,
    loadPaneLocation,
    reloadPane,
    refreshActivePanesDom,
    renderInspectorSlot,
    revealTargetInPane,
    getInspectorEntryKey
} from './explorer/pane.js';
import {
    onSearchBatch,
    onSearchDone,
    handleExternalDropOnSearch
} from './explorer/search.js';
import {
    initTabs,
    resolveDefaultStartDir,
    openNewExplorerTab,
    findTabForLocation,
    switchTab,
    closeTab,
    serializeTabSnapshot,
    serializeAllTabsSnapshot,
    restoreTabSnapshots,
    renderTabs,
    renderActiveTabWorkspace,
    scheduleTabSpringLoad,
    cancelTabSpringLoad,
    handleExternalDropOnTab
} from './explorer/tabs.js';
import {
    initMenuHandlers,
    renderProfilesQuickDropdown,
    syncFileAssociationsMenuState
} from './core/menu_handlers.js';
import { initUpdateChecker } from './core/update_checker.js';

let _mainSplashHidden = false;
let _mainWindowRevealed = false;

function _mainConfirmDiscardDialog(titleText, bodyText, confirmText) {
    const host = document.getElementById('dialogsHost') || document.body;
    return new Promise((resolve) => {
        const dlg = document.createElement('dialog');
        dlg.className = 'dialog-dark';
        dlg.style.width = 'min(92vw, 430px)';
        dlg.innerHTML = `
            <div class="dialog-header">
                <h3>${escapeHtml(titleText)}</h3>
                <button type="button" class="dialog-close" data-act="cancel" aria-label="${escapeHtml(t('dlg_btn_cancel'))}">&times;</button>
            </div>
            <div class="dialog-body">
                <div class="dialog-warning-box">${escapeHtml(bodyText)}</div>
            </div>
            <div class="dialog-footer">
                <button type="button" class="btn btn-sm" data-act="cancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
                <button type="button" class="btn btn-sm btn-danger" data-act="discard">${escapeHtml(confirmText)}</button>
            </div>
        `;
        let settled = false;
        const finish = (confirmed) => {
            if (settled) return;
            settled = true;
            try {
                if (dlg.open) dlg.close();
            } catch (_) {}
            dlg.remove();
            resolve(confirmed);
        };
        dlg.addEventListener('cancel', (ev) => {
            ev.preventDefault();
            finish(false);
        });
        dlg.addEventListener('click', (ev) => {
            const actBtn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
            if (!actBtn) return;
            finish(actBtn.getAttribute('data-act') === 'discard');
        });
        host.appendChild(dlg);
        dlg.showModal();
    });
}

function _mainConfirmDiscardDirtyPip(pipInfo) {
    const name = (pipInfo && pipInfo.entry && pipInfo.entry.name)
        || (pipInfo && pipInfo.fileName)
        || (pipInfo && pipInfo.title)
        || '';
    return _mainConfirmDiscardDialog(
        t('pip_discard_title'),
        t('pip_discard_msg', { name }),
        t('pip_discard_confirm')
    );
}

async function _mainCanTransferTab(tabId) {
    const closingWindow = state.tabs.length <= 1;
    if (closingWindow) {
        return _mainCanCloseWindowForMerge();
    }
    if (tabId === state.activeTabId && (hasUnsavedCsfChanges() || hasUnsavedTextChanges() || hasUnsavedTmpChanges() || hasUnsavedMapChanges() || hasUnsavedVplChanges() || hasUnsavedAudioChanges())) {
        return _mainConfirmDiscardDialog(
            t('win_discard_tab_title'),
            t('win_discard_tab_msg'),
            t('win_discard_confirm')
        );
    }
    return true;
}

async function _mainCanCloseWindowForMerge() {
    const isLastExplorer = getAppWindowCount() <= 1;
    if (hasUnsavedCsfChanges() || hasUnsavedTextChanges() || hasUnsavedTmpChanges() || hasUnsavedMapChanges() || hasUnsavedVplChanges() || hasUnsavedAudioChanges() || (isLastExplorer && hasAnyDirtyPipWindow())) {
        return _mainConfirmDiscardDialog(
            t('win_discard_merge_title'),
            t('win_discard_merge_msg'),
            t('win_discard_confirm')
        );
    }
    return true;
}

async function _mainResolveStartDir() {
    return await resolveDefaultStartDir();
}

function _mainNormalizePipHookTarget(firstArg, secondArg, thirdArg) {
    if (firstArg && typeof firstArg === 'object' && 'location' in firstArg) {
        return {
            location: firstArg.location || null,
            entry: firstArg.entry || null,
            viewerId: firstArg.viewerId || firstArg.forcedViewerId || null,
            paneId: firstArg.paneId || (firstArg.pane && firstArg.pane.id) || null
        };
    }
    return {
        location: firstArg || null,
        entry: secondArg || null,
        viewerId: typeof thirdArg === 'string' ? thirdArg : null,
        paneId: null
    };
}

function _mainHideSplash(immediate = false) {
    if (_mainSplashHidden) return;
    _mainSplashHidden = true;
    const splash = document.getElementById('splashScreen');
    if (!splash) return;
    if (immediate) {
        splash.remove();
        return;
    }
    splash.classList.add('hidden');
    setTimeout(() => {
        if (splash.parentNode) splash.parentNode.removeChild(splash);
    }, 850);
}

async function _mainRevealWindow() {
    if (_mainWindowRevealed) return;
    _mainWindowRevealed = true;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (isNativeApp()) {
        try {
            await api.show_main_window();
        } catch (_) {}
    }
}

function _mainIsTextInput(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'input') {
        const t = (el.type || 'text').toLowerCase();
        return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(t);
    }
    return !!el.isContentEditable;
}

function _mainIsSelectableContext(el) {
    if (!el) return false;
    const node = el.nodeType === 3 ? el.parentElement : el;
    if (!node || !node.closest) return false;
    return !!node.closest('.inspector-meta-val, .inspector-card-title, .audio-specs-val, .video-specs-val, .shp-viewer-specs-val, .vxl-viewer-specs-val, .hva-table, .hva-matrix-pre, .hva-matrix-grid, .vxl-diag-list, .vxl-audit-table, .dialog-path-pill, .upd-notes-box, .text-viewer-pre, .text-viewer-code, .ced-root, .ced-viewport, .ced-lines, .ced-line, .hex-viewer-pre, .hexed-insp-val, .csf-table, .csf-label-cell, .csf-val-cell, .csf-diff-table, .mix-viewer-table');
}

function _mainFilterCliPaths(args) {
    if (!Array.isArray(args)) return [];
    return args
        .map((a) => (typeof a === 'string' ? a.trim().replace(/^"(.*)"$/, '$1') : ''))
        .filter((a) => a.length > 0 && !a.startsWith('-'));
}

async function _mainValidateLocation(loc) {
    if (!loc || typeof loc !== 'object') return null;
    try {
        if (loc.kind === 'dir') {
            const p = typeof loc.path === 'string' ? loc.path.trim() : '';
            if (!p) return null;
            const info = await api.inspect_path({ path: p });
            if (info && info.exists && info.isDir) {
                return { kind: 'dir', path: info.canonicalPath || p };
            }
            return null;
        }
        if (loc.kind === 'mix') {
            const rp = typeof loc.rootPath === 'string' ? loc.rootPath.trim() : '';
            if (!rp) return null;
            const info = await api.inspect_path({ path: rp });
            if (info && info.exists && !info.isDir) {
                const chain = Array.isArray(loc.nestedChain)
                    ? loc.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
                    : [];
                return { kind: 'mix', rootPath: info.canonicalPath || rp, nestedChain: chain };
            }
            return null;
        }
        if (loc.kind === 'bag') {
            const validParent = await _mainValidateLocation(loc.parent);
            if (!validParent) return null;
            const bagName = typeof loc.bagName === 'string' ? loc.bagName.trim() : '';
            const idxName = typeof loc.idxName === 'string' ? loc.idxName.trim() : '';
            if (!bagName && !idxName) return null;
            const summary = await api.inspectBagSummary({
                parent: validParent,
                fileName: bagName || idxName
            });
            if (summary && summary.paired !== false) {
                return {
                    kind: 'bag',
                    parent: validParent,
                    bagName: summary.bagName || bagName,
                    idxName: summary.idxName || idxName
                };
            }
            return null;
        }
    } catch (err) {
        console.warn('[main] inspect_path failed while restoring session location:', err);
    }
    return null;
}

async function _mainRestoreExtraWindows(rawExtraWindows, restoreMode) {
    if (!isNativeApp() || typeof api.createAppWindow !== 'function') return 0;
    if (!Array.isArray(rawExtraWindows) || rawExtraWindows.length === 0) return 0;

    let spawned = 0;
    const capped = rawExtraWindows.slice(0, 12);
    for (let w = 0; w < capped.length; w++) {
        const savedWin = capped[w];
        const rawTabs = (savedWin && Array.isArray(savedWin.tabs)) ? savedWin.tabs.slice(0, 30) : [];
        if (rawTabs.length === 0) continue;

        const candidates = [];
        for (let i = 0; i < rawTabs.length; i++) {
            const st = rawTabs[i];
            if (!st || !st.leftLocation) continue;
            if (restoreMode === 'pinned' && !st.pinned) continue;
            candidates.push({ origIdx: i, st });
        }
        if (candidates.length === 0) continue;

        candidates.sort((a, b) => Number(Boolean(b.st.pinned)) - Number(Boolean(a.st.pinned)));

        const snapshots = [];
        const origIndices = [];
        for (let i = 0; i < candidates.length; i++) {
            const { origIdx, st } = candidates[i];
            const leftLoc = await _mainValidateLocation(st.leftLocation);
            if (!leftLoc) continue;
            const rightLoc = st.rightLocation ? await _mainValidateLocation(st.rightLocation) : null;
            const ratioRaw = Number(st.splitRatio);
            const splitRatio = (Number.isFinite(ratioRaw) && ratioRaw >= 0.15 && ratioRaw <= 0.85) ? ratioRaw : 0.5;
            const splitEnabled = Boolean(rightLoc && st.splitEnabled);
            snapshots.push({
                kind: 'explorer',
                pinned: !!st.pinned,
                splitEnabled,
                splitRatio,
                activeSide: (splitEnabled && Number(st.activePaneIndex) === 1) ? 'right' : 'left',
                leftPane: { location: leftLoc },
                rightPane: splitEnabled ? { location: rightLoc } : null,
                savedSplitPane: (rightLoc && !splitEnabled) ? { location: rightLoc } : null
            });
            origIndices.push(origIdx);
        }
        if (snapshots.length === 0) continue;

        const wantedOrig = Number.isInteger(savedWin.activeTabIndex) ? savedWin.activeTabIndex : 0;
        let activateIndex = origIndices.indexOf(wantedOrig);
        if (activateIndex < 0) {
            activateIndex = Math.max(0, Math.min(snapshots.length - 1, wantedOrig));
        }

        const geom = savedWin.window && typeof savedWin.window === 'object' ? savedWin.window : null;
        try {
            await api.createAppWindow({
                tabs: snapshots,
                activateIndex,
                screenX: geom && Number.isFinite(Number(geom.x)) ? Math.round(Number(geom.x)) : null,
                screenY: geom && Number.isFinite(Number(geom.y)) ? Math.round(Number(geom.y)) : null,
                width: geom && Number.isFinite(Number(geom.width)) && Number(geom.width) > 0 ? Math.round(Number(geom.width)) : null,
                height: geom && Number.isFinite(Number(geom.height)) && Number(geom.height) > 0 ? Math.round(Number(geom.height)) : null,
                exactPosition: Boolean(geom),
                maximized: Boolean(geom && geom.maximized)
            });
            spawned += 1;
        } catch (err) {
            console.warn('[main] Failed to restore detached window:', err);
        }
    }
    return spawned;
}

async function _mainRestoreSavedSession() {
    const restoreMode = (state.prefs && state.prefs.sessionRestoreMode) || 'pinned';
    if (restoreMode === 'clean') return 0;

    const sess = state.session;
    const rawSavedTabs = (sess && Array.isArray(sess.tabs)) ? sess.tabs.slice(0, 30) : [];
    const rawExtraWindows = (sess && Array.isArray(sess.extraWindows)) ? sess.extraWindows.slice(0, 12) : [];

    const candidates = [];
    for (let i = 0; i < rawSavedTabs.length; i++) {
        const st = rawSavedTabs[i];
        if (!st || !st.leftLocation) continue;
        if (restoreMode === 'pinned' && !st.pinned) continue;
        candidates.push({ origIdx: i, st });
    }

    // Keep pinned tabs grouped before unpinned tabs while preserving order within each group
    candidates.sort((a, b) => Number(Boolean(b.st.pinned)) - Number(Boolean(a.st.pinned)));

    const restored = [];
    let skipped = 0;

    for (let i = 0; i < candidates.length; i++) {
        const { origIdx, st } = candidates[i];
        const leftLoc = await _mainValidateLocation(st.leftLocation);
        if (!leftLoc) {
            skipped++;
            continue;
        }

        const rightLoc = st.rightLocation ? await _mainValidateLocation(st.rightLocation) : null;
        const tab = createExplorerTab(leftLoc);
        tab.pinned = !!st.pinned;
        const ratio = Number(st.splitRatio);
        tab.splitRatio = (Number.isFinite(ratio) && ratio >= 0.15 && ratio <= 0.85) ? ratio : 0.5;

        if (rightLoc) {
            if (st.splitEnabled) {
                tab.splitEnabled = true;
                tab.rightPane = createPaneState(rightLoc);
                tab.activePaneSide = Number(st.activePaneIndex) === 1 ? 'right' : 'left';
            } else {
                tab.splitEnabled = false;
                tab.savedSplitPane = createPaneState(rightLoc);
                tab.activePaneSide = 'left';
            }
        } else {
            tab.splitEnabled = false;
            tab.activePaneSide = 'left';
        }

        state.tabs.push(tab);
        restored.push({ origIdx, tab });
    }

    if (restored.length > 0) {
        const wantedOrig = Number.isInteger(sess.activeTabIndex) ? sess.activeTabIndex : 0;
        let activeEntry = restored.find((r) => r.origIdx === wantedOrig);
        if (!activeEntry) {
            const clamped = Math.max(0, Math.min(restored.length - 1, wantedOrig));
            activeEntry = restored[clamped];
        }

        state.activeTabId = activeEntry.tab.id;
        renderTabs();
        renderActiveTabWorkspace();

        // Load active tab panes first for immediate responsiveness, then background tabs
        const ordered = [activeEntry, ...restored.filter((r) => r !== activeEntry)];
        for (let i = 0; i < ordered.length; i++) {
            const tObj = ordered[i].tab;
            if (tObj.leftPane && tObj.leftPane.location) {
                await loadPaneLocation(tObj.leftPane, tObj.leftPane.location, { pushHistory: false, skipPersist: true });
            }
            if (tObj.splitEnabled && tObj.rightPane && tObj.rightPane.location) {
                await loadPaneLocation(tObj.rightPane, tObj.rightPane.location, { pushHistory: false, skipPersist: true });
            }
        }
    }

    // Spawn any detached windows saved in the previous session before syncing state to disk
    const restoredExtra = await _mainRestoreExtraWindows(rawExtraWindows, restoreMode);

    if (restored.length > 0 || restoredExtra > 0 || skipped > 0) {
        savePersistedState();
    }
    return restored.length;
}

async function _mainOpenOrFocusLocation(loc, { skipPersist = false } = {}) {
    if (!loc) return false;
    const existing = findTabForLocation(loc);
    if (existing && existing.tab) {
        if (existing.tab.splitEnabled && existing.tab.rightPane === existing.pane) {
            existing.tab.activePaneSide = 'right';
        } else {
            existing.tab.activePaneSide = 'left';
        }
        switchTab(existing.tab.id);
        if (existing.pane && existing.pane.isStale) {
            await reloadPane(existing.pane);
        }
        return true;
    }
    await openNewExplorerTab(loc, { activate: true, skipPersist });
    return true;
}

async function _mainOpenCliPaths(rawArgs, opts = {}) {
    const skipPersist = Boolean(opts && opts.skipPersist);
    const paths = _mainFilterCliPaths(rawArgs);
    if (paths.length === 0) return 0;

    let opened = 0;
    for (let i = 0; i < paths.length; i++) {
        const raw = paths[i];
        try {
            const info = await api.inspect_path({ path: raw });
            if (!info || !info.exists) continue;
            if (info.isMix) {
                await _mainOpenOrFocusLocation(
                    { kind: 'mix', rootPath: info.canonicalPath, nestedChain: [] },
                    { skipPersist }
                );
                opened++;
            } else if (info.isDir) {
                await _mainOpenOrFocusLocation(
                    { kind: 'dir', path: info.canonicalPath },
                    { skipPersist }
                );
                opened++;
            } else if (/\.(bag|idx)$/i.test(info.canonicalPath || raw)) {
                const parentDir = dirnameOfPath(info.canonicalPath);
                const fileName = basenameOfPath(info.canonicalPath);
                const summary = await api.inspectBagSummary({
                    parent: { kind: 'dir', path: parentDir },
                    fileName
                });
                if (summary) {
                    await _mainOpenOrFocusLocation(
                        {
                            kind: 'bag',
                            parent: { kind: 'dir', path: parentDir },
                            bagName: summary.bagName || fileName.replace(/\.idx$/i, '.bag'),
                            idxName: summary.idxName || fileName.replace(/\.bag$/i, '.idx')
                        },
                        { skipPersist }
                    );
                    opened++;
                }
            }
        } catch (err) {
            console.warn('[main] inspect_path failed for CLI arg:', raw, err);
        }
    }
    return opened;
}

function _mainApplyExternalConfigUiSync(syncResult) {
    if (!syncResult) return;
    if (syncResult.languageChanged) {
        syncLanguageFromState();
        return;
    }
    renderProfilesQuickDropdown();
    syncMenuShortcuts();
    refreshActivePanesDom();
    updateStatusBar();
    updateToolbarState();
}

/* ==========================================================================
   NATIVE TAURI v2 OS DRAG-DROP ROUTER (DPI-AWARE HIT-TESTING)
   ========================================================================== */

function _mainElementAtDropPosition(position) {
    if (!position || typeof position.x !== 'number' || typeof position.y !== 'number') {
        return null;
    }
    const dpr = window.devicePixelRatio || 1;
    const cssX = position.x / dpr;
    const cssY = position.y / dpr;

    let el = document.elementFromPoint(cssX, cssY);
    if (!el && dpr !== 1) {
        el = document.elementFromPoint(position.x, position.y);
    }
    return el;
}

async function _mainHandleNativeDragDrop(payload) {
    if (!payload || typeof payload !== 'object') return;
    const evType = payload.type;

    if (evType === 'leave' || evType === 'cancel') {
        clearAllDragHighlights();
        cancelTabSpringLoad();
        return;
    }

    const hitEl = _mainElementAtDropPosition(payload.position);

    if (evType === 'enter' || evType === 'over') {
        clearAllDragHighlights();

        if (!hitEl) {
            cancelTabSpringLoad();
            return;
        }

        const tabEl = hitEl.closest ? hitEl.closest('.chrome-tab[data-tab-id]') : null;
        if (tabEl) {
            tabEl.classList.add('drag-file-over');
            const tabId = tabEl.getAttribute('data-tab-id');
            scheduleTabSpringLoad(tabId);
            return;
        }

        cancelTabSpringLoad();

        const searchTabEl = hitEl.closest ? hitEl.closest('.search-tab') : null;
        if (searchTabEl) {
            const scopeBar = searchTabEl.querySelector('.scope-chips-bar');
            if (scopeBar) scopeBar.classList.add('drag-drop-target');
            return;
        }

        const rowEl = hitEl.closest ? hitEl.closest('tr[data-drop-container="1"]') : null;
        if (rowEl) {
            rowEl.classList.add('row-drag-over');
            return;
        }

        const paneEl = hitEl.closest ? hitEl.closest('.explorer-pane[data-pane-id]') : null;
        if (paneEl) {
            paneEl.classList.add('drag-drop-target');
        }
        return;
    }

    if (evType === 'drop') {
        clearAllDragHighlights();
        cancelTabSpringLoad();

        const paths = Array.isArray(payload.paths) ? payload.paths : [];
        if (paths.length === 0) return;

        // Dropped onto a tab pill in #tabBar
        const tabEl = hitEl && hitEl.closest ? hitEl.closest('.chrome-tab[data-tab-id]') : null;
        if (tabEl) {
            const tabId = tabEl.getAttribute('data-tab-id');
            await handleExternalDropOnTab(tabId, paths);
            return;
        }

        // Dropped onto Search Tab (Scope Chips Bar or results area)
        const searchTabEl = hitEl && hitEl.closest ? hitEl.closest('.search-tab') : null;
        if (searchTabEl) {
            const activeTab = getActiveTab();
            if (activeTab && activeTab.kind === 'search') {
                await handleExternalDropOnSearch(paths, activeTab);
                return;
            }
        }

        // Dropped onto a subfolder or MIX row inside an ExplorerPane
        const paneEl = hitEl && hitEl.closest ? hitEl.closest('.explorer-pane[data-pane-id]') : null;
        if (paneEl) {
            const paneId = paneEl.getAttribute('data-pane-id');
            const pane = findPaneById(paneId);
            if (pane) {
                const rowEl = hitEl.closest ? hitEl.closest('tr[data-drop-container="1"]') : null;
                const rowTargetLoc = rowEl ? resolveRowDropTargetLocation(pane, rowEl) : null;
                await transferDroppedPaths(paths, pane, rowTargetLoc);
                return;
            }
        }

        // Dropped on top bar / empty chrome: open dropped MIXes or folders in new tabs
        const opened = await _mainOpenCliPaths(paths);
        if (opened === 0) {
            const activePane = getActivePane();
            if (activePane && activePane.location) {
                await transferDroppedPaths(paths, activePane);
            }
        }
    }
}

/* ==========================================================================
   MAIN BOOTSTRAP SEQUENCE
   ========================================================================== */

async function _mainBootstrap() {
    // Allow early dismiss of splash screen on click
    const splashEl = document.getElementById('splashScreen');
    if (splashEl) {
        splashEl.addEventListener('click', () => _mainHideSplash(false));
    }

    // Suppress native browser right-click menu outside editable text fields & selected inspector/dialog text
    window.addEventListener('contextmenu', (e) => {
        if (_mainIsTextInput(e.target)) return;
        const selText = window.getSelection ? window.getSelection().toString() : '';
        if (selText.length > 0 && _mainIsSelectableContext(e.target)) return;
        e.preventDefault();
    });

    // Prevent WebView2 from navigating to dropped files when dragging outside drop zones
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());

    // Load persistent Advanced-MIX-Editor.ini configuration and initialize i18n before revealing window
    await loadPersistedState();
    initLanguageSelector();

    // Register pluggable format viewers (shared by explorer inspector and native OS PiP host windows)
    registerMediaViewers();
    registerAudioViewers();
    registerTextHexViewers();
    registerVideoViewers();
    registerMixViewer();
    registerShpViewer();
    registerVxlViewers();
    registerCsfViewer();
    registerTmpViewer();
    registerMapViewer();
    registerFntViewer();
    registerTasksPipHost();

    // Query initial OS paths, drives, CLI arguments, and any queued window bootstrap early
    let initInfo = null;
    let initPathsErr = null;
    let windowBootstrap = null;
    if (isNativeApp()) {
        try {
            const [pathsRes, bootRes] = await Promise.all([
                api.get_initial_paths(),
                api.takeWindowBootstrap().catch(() => null)
            ]);
            initInfo = pathsRes;
            windowBootstrap = (bootRes && typeof bootRes === 'object') ? bootRes : null;
        } catch (err) {
            initPathsErr = err;
            console.error('[main] Startup error:', err);
        }
    }

    // Boot dedicated native OS floating PiP host window without initializing explorer shell or session persistence
    const currentWinLabel = getCurrentWindowLabel();
    const isPipHost = (windowBootstrap && windowBootstrap.kind === 'pip') || currentWinLabel.startsWith('pip-');
    if (isPipHost) {
        _mainHideSplash(true);
        if (initInfo) {
            state.drives = Array.isArray(initInfo.drives) ? initInfo.drives : [];
            state.defaultDir = initInfo.defaultDir ? initInfo.defaultDir : (state.drives[0] || '');
            if (typeof initInfo.fileAssociationsSupported === 'boolean') {
                state.fileAssociationsSupported = initInfo.fileAssociationsSupported;
            }
        }
        initTooltips();
        await initPipHostWindow(windowBootstrap);
        return;
    }

    // Re-render all dynamic UI live whenever the user switches language
    window.addEventListener('languagechange', () => {
        syncMenuShortcuts();
        renderTabs();
        renderActiveTabWorkspace();
        renderProfilesQuickDropdown();
        updateStatusBar();
        updateToolbarState();
        syncDrawerChrome();
        renderInspectorSlot(getActivePane(), true);
        refreshTasksUi({ broadcast: true });
        syncWindowSummary();
    });

    // Initialize explorer UI subsystems and interactive inspector slot renderer
    registerInspectorRenderer(renderInspectorSlot);
    registerPipCountProvider(getOpenPipCount);
    registerWindowStateProvider(() => ({
        tabCount: state.tabs.length,
        windowCount: getAppWindowCount()
    }));
    initPipManager({
        onRevealTarget: async (firstArg, secondArg, thirdArg) => {
            const target = _mainNormalizePipHookTarget(firstArg, secondArg, thirdArg);
            if (!target.location) return;
            const preferredPane = target.paneId ? findPaneById(target.paneId) : getActivePane();
            await revealTargetInPane(preferredPane, target.location, target.entry);
        },
        onDockReturn: async (firstArg, secondArg, thirdArg) => {
            const target = _mainNormalizePipHookTarget(firstArg, secondArg, thirdArg);
            if (target.viewerId === 'tasks') {
                setDrawerMode('tasks', { open: true });
                refreshTasksUi({ broadcast: false });
                return;
            }
            toggleInspectorDrawer(true);
            let targetPane = target.paneId ? findPaneById(target.paneId) : getActivePane();
            if (target.location) {
                const revealed = await revealTargetInPane(targetPane, target.location, target.entry);
                if (revealed) targetPane = revealed;
            }
            if (targetPane && target.entry && target.viewerId) {
                const entryKey = getInspectorEntryKey(targetPane, target.entry);
                const autoViewer = findViewerForEntry(target.entry, targetPane);
                if (!autoViewer || autoViewer.id !== target.viewerId) {
                    if (entryKey) {
                        state.inspectorViewerOverride = { key: entryKey, viewerId: target.viewerId };
                    }
                } else if (state.inspectorViewerOverride && state.inspectorViewerOverride.key === entryKey) {
                    state.inspectorViewerOverride = null;
                }
            }
            renderInspectorSlot(targetPane || getActivePane(), true);
        },
        onCountChange: () => {
            updateToolbarState();
            const activePane = getActivePane();
            if (activePane) {
                renderInspectorSlot(activePane, false);
            }
            refreshTasksUi({ broadcast: false });
        },
        confirmDiscardDirty: _mainConfirmDiscardDirtyPip
    });
    initTooltips();
    initTabs();
    initMenuHandlers();
    initTaskManager({
        onReloadMatchingPanes: async (destLocation, selectName = null) => {
            if (!destLocation) return;
            const tab = getActiveTab();
            if (!tab || tab.kind !== 'explorer') return;
            const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
            for (let i = 0; i < panes.length; i++) {
                if (panes[i].location && locationsEqual(panes[i].location, destLocation)) {
                    await reloadPane(panes[i], { selectName });
                }
            }
        },
        onNavigateToDest: async (destLocation, selectName = null) => {
            if (!destLocation) return;
            const entry = selectName ? { name: selectName } : null;
            await revealTargetInPane(getActivePane(), destLocation, entry);
        },
        onHandleSwapLocked: async (res, sourcePaneId = null) => {
            const pane = (sourcePaneId ? findPaneById(sourcePaneId) : null) || getActivePane();
            return await handleSwapLockedResult(res, pane);
        },
        onResolveDestGeneration: (destLocation, sourcePaneId = null) => {
            if (!destLocation || !isMixLocation(destLocation)) return null;
            const preferred = sourcePaneId ? findPaneById(sourcePaneId) : null;
            if (preferred && preferred.location && locationsEqual(preferred.location, destLocation)) {
                return typeof preferred.generation === 'number'
                    ? preferred.generation
                    : (typeof preferred.mixGeneration === 'number' ? preferred.mixGeneration : null);
            }
            for (let i = 0; i < state.tabs.length; i++) {
                const tObj = state.tabs[i];
                if (!tObj || tObj.kind !== 'explorer') continue;
                const panes = [tObj.leftPane, tObj.splitEnabled ? tObj.rightPane : null].filter(Boolean);
                for (let p = 0; p < panes.length; p++) {
                    if (panes[p].location && locationsEqual(panes[p].location, destLocation)) {
                        return typeof panes[p].generation === 'number'
                            ? panes[p].generation
                            : (typeof panes[p].mixGeneration === 'number' ? panes[p].mixGeneration : null);
                    }
                }
            }
            return null;
        }
    });
    renderProfilesQuickDropdown();

    if (state.prefs.showInspector !== false) {
        toggleInspectorDrawer(true, { skipSave: true });
    }

    if (!isNativeApp()) {
        _mainHideSplash(true);
        showNotification(t('main_desktop_required'), 'warning', 0);
        updateStatusBar();
        updateToolbarState();
        return;
    }

    const isSecondaryBootstrap = !!windowBootstrap;
    const hasCliPaths = _mainFilterCliPaths(initInfo && initInfo.cliArgs).length > 0;
    if (state.prefs.showSplash === false || hasCliPaths || isSecondaryBootstrap) {
        _mainHideSplash(true);
    }

    // Wait two frames so WebView2 paints either the localized splash or clean workspace, then reveal window
    await _mainRevealWindow();
    const splashVisibleAt = performance.now();

    // Bind Tauri backend event listeners and multi-window coordination hooks
    await Promise.all([
        listenEvent('ame://location-stale', (payload) => {
            if (!payload || !payload.rootKey) return;
            handleLocationStaleEvent(payload);
        }),
        listenEvent('ame://items-removed', (payload) => {
            if (!payload || !payload.rootKey) return;
            applyRemovedItemsToMatchingPanes(payload);
        }),
        listenEvent('ame://search-batch', (payload) => {
            onSearchBatch(payload);
        }),
        listenEvent('ame://search-done', (payload) => {
            onSearchDone(payload);
        }),
        listenWindowEvent('single-instance', (args) => {
            _mainOpenCliPaths(args).catch((err) => {
                console.warn('[main] single-instance event error:', err);
            });
        }),
        listenWindowEvent('ame:config-changed', (payload) => {
            if (!payload || typeof payload !== 'object' || !payload.config) return;
            if (payload.sourceLabel && payload.sourceLabel === getWindowLabel()) return;
            const res = applyExternalConfigUpdate(payload.config);
            if (res && res.applied) {
                if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('ame:external-config-applied', { detail: res }));
                } else {
                    _mainApplyExternalConfigUiSync(res);
                }
            }
        }),
        listenDragDrop((payload) => {
            _mainHandleNativeDragDrop(payload).catch((err) => {
                console.warn('[main] native drag-drop error:', err);
            });
        }),
        initWindowManager({
            serializeTab: (tabOrId) => {
                const tObj = typeof tabOrId === 'string'
                    ? state.tabs.find((x) => x.id === tabOrId)
                    : tabOrId;
                return tObj ? serializeTabSnapshot(tObj) : null;
            },
            serializeAllTabs: () => serializeAllTabsSnapshot(),
            onReceiveTabs: async (tabs, activate = true) => {
                if (!Array.isArray(tabs) || tabs.length === 0) return 0;
                const result = await restoreTabSnapshots(tabs, { activateLast: !!activate });
                updateStatusBar();
                updateToolbarState();
                renderInspectorSlot(getActivePane());
                syncWindowSummary();
                return result;
            },
            onRemoveTabAfterTransfer: async (tabId) => {
                const exists = state.tabs.some((x) => x.id === tabId);
                if (!exists) return;
                if (state.tabs.length > 1) {
                    const prevClosed = state.closedTabs.slice();
                    await closeTab(tabId, { force: true });
                    state.closedTabs = prevClosed;
                }
                updateStatusBar();
                updateToolbarState();
                syncWindowSummary();
            },
            canTransferTab: (tabId) => _mainCanTransferTab(tabId),
            canCloseForMerge: () => _mainCanCloseWindowForMerge(),
            onRemoteFileDropHover: (payload) => handleRemoteFileDropHover(payload),
            onRemoteFileDropCommit: (payload) => handleRemoteFileDropCommit(payload),
            onWindowCountChange: () => {
                updateToolbarState();
            }
        })
    ]);

    window.addEventListener('ame:external-config-applied', (ev) => {
        _mainApplyExternalConfigUiSync(ev && ev.detail ? ev.detail : {});
    });

    // Flush pending session/config edits before closing every non-transferring explorer window
    window.addEventListener('beforeunload', () => {
        if (isClosingForTabTransfer()) return;
        savePersistedState(true);
    });

    // Hydrate secondary window bootstrap payload, or run standard primary startup sequence
    try {
        if (initPathsErr) {
            throw initPathsErr;
        }
        state.drives = Array.isArray(initInfo && initInfo.drives) ? initInfo.drives : [];
        state.defaultDir = (initInfo && initInfo.defaultDir) ? initInfo.defaultDir : (state.drives[0] || '');
        state.exeDir = (initInfo && typeof initInfo.exeDir === 'string') ? initInfo.exeDir : '';
        if (initInfo && typeof initInfo.fileAssociationsSupported === 'boolean') {
            state.fileAssociationsSupported = initInfo.fileAssociationsSupported;
        }

        if (windowBootstrap && windowBootstrap.kind === 'tabs' && Array.isArray(windowBootstrap.tabs) && windowBootstrap.tabs.length > 0) {
            const activateIndex = Number.isInteger(windowBootstrap.activateIndex) ? windowBootstrap.activateIndex : 0;
            await restoreTabSnapshots(windowBootstrap.tabs, { activateIndex, skipPersist: true });
            if (state.tabs.length === 0) {
                await openNewExplorerTab({ kind: 'dir', path: await _mainResolveStartDir() }, { activate: true, skipPersist: true });
            }
            savePersistedState();
        } else if (windowBootstrap && windowBootstrap.kind === 'blank') {
            await openNewExplorerTab({ kind: 'dir', path: await _mainResolveStartDir() }, { activate: true, skipPersist: true });
            savePersistedState();
        } else if (windowBootstrap && windowBootstrap.kind === 'cli') {
            const bootOpened = await _mainOpenCliPaths(windowBootstrap.cliArgs, { skipPersist: true });
            if (bootOpened === 0) {
                await openNewExplorerTab({ kind: 'dir', path: await _mainResolveStartDir() }, { activate: true, skipPersist: true });
            }
            savePersistedState();
        } else {
            const restoredCount = await _mainRestoreSavedSession();
            const cliOpened = await _mainOpenCliPaths(initInfo && initInfo.cliArgs);
            if (cliOpened > 0) {
                _mainHideSplash(true);
            } else if (restoredCount === 0) {
                await openNewExplorerTab({ kind: 'dir', path: await _mainResolveStartDir() }, { activate: true });
            }
        }
    } catch (err) {
        console.error('[main] Startup error:', err);
        showNotification(err && err.message ? err.message : t('main_startup_error'), 'error', 6000);
    }

    // Sync file association status, OS clipboard probe, window/view focus state, window title summary, and inspector slot
    syncFileAssociationsMenuState();
    refreshOsClipboardProbe();
    const _syncWindowFocusUi = () => {
        const unfocused = typeof document.hasFocus === 'function' ? !document.hasFocus() : false;
        document.body.classList.toggle('window-unfocused', unfocused);
    };
    const _isOutsidePaneFocusTarget = (el) => {
        if (!el || !el.closest) return false;
        if (el.closest('#inspectorCloseBtn, .pip-close-btn')) return false;
        const drawer = el.closest('#inspectorDrawer');
        if (drawer && !drawer.classList.contains('collapsed')) return true;
        return Boolean(el.closest('.pip-window'));
    };
    const _syncPaneFocusOutsideUi = (targetEl) => {
        if (!targetEl || !targetEl.closest) return;
        if (_isOutsidePaneFocusTarget(targetEl)) {
            document.body.classList.add('pane-focus-outside');
        } else if (targetEl.closest('.explorer-pane, .search-tab, .chrome-tab-strip, #toolbar, #menuBar, #inspectorCloseBtn, .pip-close-btn')) {
            document.body.classList.remove('pane-focus-outside');
        }
    };
    _syncWindowFocusUi();
    window.addEventListener('focus', () => {
        document.body.classList.remove('window-unfocused');
        refreshOsClipboardProbe();
    });
    window.addEventListener('blur', () => {
        document.body.classList.add('window-unfocused');
    });
    document.addEventListener('focusin', (e) => {
        _syncPaneFocusOutsideUi(e.target);
    });
    document.addEventListener('mousedown', (e) => {
        _syncPaneFocusOutsideUi(e.target);
    }, true);
    syncWindowSummary();
    updateStatusBar();
    updateToolbarState();
    renderInspectorSlot(getActivePane());

    // Keep splash visible for a full 1.5s from window reveal before fading out smoothly
    if (!_mainSplashHidden && state.prefs.showSplash !== false) {
        const remaining = Math.max(0, 1500 - (performance.now() - splashVisibleAt));
        setTimeout(() => _mainHideSplash(false), remaining);
    } else {
        _mainHideSplash(true);
    }

    if (!isSecondaryBootstrap) {
        initUpdateChecker();
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        _mainBootstrap().catch((err) => {
            console.error('[main] Unhandled bootstrap error:', err);
            _mainHideSplash(true);
            if (isNativeApp()) api.show_main_window().catch(() => {});
        });
    });
} else {
    _mainBootstrap().catch((err) => {
        console.error('[main] Unhandled bootstrap error:', err);
        _mainHideSplash(true);
        if (isNativeApp()) api.show_main_window().catch(() => {});
    });
}
