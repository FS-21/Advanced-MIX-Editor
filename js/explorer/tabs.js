/**
 * Advanced MIX Editor — Chrome-Style Multi-Tab Manager & Per-Tab Split View
 * Manages explorer & search tabs, Split View state preservation, stale indicators,
 * tab reordering, file-drop-on-tab (with 500ms spring-loading), live tab search
 * dropdown, overflow scroll controls, and tab context menu.
 */

import { ICONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t } from '../i18n/index.js';
import { getShortcutDisplay } from '../core/hotkeys.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    normalizeNewTabMode,
    locationsEqual,
    createPaneState,
    createExplorerTab,
    createSearchTab,
    getActiveTab,
    getActivePane,
    savePersistedState
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    updateStatusBar,
    updateToolbarState,
    showContextMenu,
    hideAllPopups
} from '../core/ui.js';
import {
    getOtherAppWindows,
    refreshAppWindowsList,
    syncWindowSummary,
    detachTabToNewWindow,
    moveTabToWindow,
    mergeAllWindowsIntoCurrent,
    probeTabDropDuringDrag,
    clearTabDropHover
} from '../core/window_manager.js';
import {
    basenameOfPath,
    transferDroppedPaths
} from './operations.js';
import { cleanupRegisteredViewers } from '../viewers/registry.js';
import {
    renderExplorerWorkspace,
    loadPaneLocation,
    reloadPane,
    clearAllDragHighlights,
    renderInspectorSlot
} from './pane.js';
import {
    renderSearchWorkspace,
    cancelSearchInTab,
    handleExternalDropOnSearch
} from './search.js';

let _tabsContextMenuSeq = 0;
let _tabsSpringLoadTimer = null;
let _tabsSpringLoadTargetId = null;
let _tabsLastExplorerTabId = null;
let _tabsInitialized = false;

const _TABS_TEAROFF_MARGIN_PX = 44;
const _TABS_PROBE_INTERVAL_MS = 65;

export async function resolveDefaultStartDir({ activePane = null } = {}) {
    const mode = normalizeNewTabMode(state.prefs && state.prefs.newTabMode);
    const activeDir = (activePane && activePane.location && activePane.location.kind === 'dir')
        ? String(activePane.location.path || '').trim()
        : '';
    const customDir = (state.prefs && typeof state.prefs.newTabCustomDir === 'string')
        ? state.prefs.newTabCustomDir.trim()
        : '';
    const exeDir = String(state.exeDir || '').trim();
    const lastDir = String(state.lastDir || '').trim();
    const fallbackDir = String(state.defaultDir || '').trim();

    let ordered;
    switch (mode) {
        case 'custom':
            ordered = [customDir, exeDir, lastDir, fallbackDir];
            break;
        case 'activeDir':
            ordered = [activeDir, lastDir, exeDir, fallbackDir];
            break;
        case 'lastDir':
            ordered = [lastDir, fallbackDir];
            break;
        case 'exeDir':
        default:
            ordered = [exeDir, lastDir, fallbackDir];
            break;
    }

    const tried = new Set();
    for (let i = 0; i < ordered.length; i++) {
        const raw = ordered[i];
        if (!raw) continue;
        const key = raw.toLowerCase();
        if (tried.has(key)) continue;
        tried.add(key);
        try {
            const check = await api.inspect_path({ path: raw });
            if (check && check.exists && check.isDir) {
                return check.canonicalPath || raw;
            }
        } catch (_) {}
    }

    return fallbackDir || (state.drives && state.drives[0]) || '';
}

function _tabsDefaultLocation() {
    const mode = normalizeNewTabMode(state.prefs && state.prefs.newTabMode);
    const customDir = (state.prefs && typeof state.prefs.newTabCustomDir === 'string')
        ? state.prefs.newTabCustomDir.trim()
        : '';
    const dir = (mode === 'custom' && customDir)
        || (mode === 'exeDir' && state.exeDir)
        || state.lastDir
        || state.exeDir
        || state.defaultDir
        || (state.drives && state.drives[0])
        || '';
    return { kind: 'dir', path: dir };
}

function _tabsPaneShortTitle(pane) {
    if (!pane || !pane.location) return t('tab_new');
    const loc = pane.location;
    if (isBagLocation(loc)) {
        return loc.bagName || 'BAG';
    }
    if (isMixLocation(loc)) {
        const root = basenameOfPath(loc.rootPath) || loc.rootPath;
        if (Array.isArray(loc.nestedChain) && loc.nestedChain.length > 0) {
            const last = loc.nestedChain[loc.nestedChain.length - 1];
            const inner = last.name || `0x${(last.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
            return `${root} › ${inner}`;
        }
        return root;
    }
    const base = basenameOfPath(loc.path);
    return base || loc.path || t('tab_folder_fallback');
}

function _tabsTabTitle(tab) {
    if (!tab) return '';
    if (tab.kind === 'search') {
        const q = String(tab.query || '').trim();
        return q ? t('tab_search_prefix', { query: q }) : t('tab_search_default');
    }
    const leftTitle = _tabsPaneShortTitle(tab.leftPane);
    if (tab.splitEnabled && tab.rightPane) {
        const rightTitle = _tabsPaneShortTitle(tab.rightPane);
        return `${leftTitle} | ${rightTitle}`;
    }
    return leftTitle;
}

export function getTabDisplayTitle(tab) {
    return _tabsTabTitle(tab);
}

function _tabsTabTooltip(tab) {
    if (!tab) return '';
    if (tab.kind === 'search') {
        const q = String(tab.query || '').trim();
        const cnt = Array.isArray(tab.hits) ? tab.hits.length : 0;
        return q ? t('tab_search_tooltip_query', { query: q, count: cnt }) : t('tab_search_tooltip_empty');
    }
    const fmtLoc = (loc) => {
        if (!loc) return '';
        if (isBagLocation(loc)) {
            const parentTxt = fmtLoc(loc.parent);
            return parentTxt ? `BAG: ${parentTxt} › ${loc.bagName || ''}` : `BAG: ${loc.bagName || ''}`;
        }
        if (isMixLocation(loc)) {
            const chain = Array.isArray(loc.nestedChain) && loc.nestedChain.length > 0
                ? ' › ' + loc.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
                : '';
            return `MIX: ${loc.rootPath}${chain}`;
        }
        return loc.path || '';
    };
    const fmtPane = (p) => (p && p.location ? fmtLoc(p.location) : '');
    const leftTxt = fmtPane(tab.leftPane);
    const baseTip = (tab.splitEnabled && tab.rightPane)
        ? t('tab_split_tooltip', { left: leftTxt, right: fmtPane(tab.rightPane) })
        : leftTxt;
    return tab.pinned ? `${baseTip}\n${t('tab_pinned_tip')}` : baseTip;
}

function _tabsIsStale(tab) {
    if (!tab || tab.kind !== 'explorer') return false;
    if (tab.leftPane && tab.leftPane.isStale) return true;
    if (tab.splitEnabled && tab.rightPane && tab.rightPane.isStale) return true;
    return false;
}

function _tabsCancelSpringLoad() {
    if (_tabsSpringLoadTimer) {
        clearTimeout(_tabsSpringLoadTimer);
        _tabsSpringLoadTimer = null;
    }
    _tabsSpringLoadTargetId = null;
}

export function scheduleTabSpringLoad(tabId) {
    if (!tabId || tabId === state.activeTabId) {
        _tabsCancelSpringLoad();
        return;
    }
    if (_tabsSpringLoadTargetId === tabId && _tabsSpringLoadTimer) {
        return;
    }
    _tabsCancelSpringLoad();
    _tabsSpringLoadTargetId = tabId;
    _tabsSpringLoadTimer = setTimeout(() => {
        _tabsSpringLoadTimer = null;
        const target = _tabsSpringLoadTargetId;
        _tabsSpringLoadTargetId = null;
        if (target && state.tabs.some((t) => t.id === target)) {
            switchTab(target);
        }
    }, 500);
}

export function cancelTabSpringLoad() {
    _tabsCancelSpringLoad();
}

export function getLastExplorerTab() {
    const active = getActiveTab();
    if (active && active.kind === 'explorer') return active;
    if (_tabsLastExplorerTabId) {
        const found = state.tabs.find((t) => t.id === _tabsLastExplorerTabId && t.kind === 'explorer');
        if (found) return found;
    }
    return state.tabs.find((t) => t.kind === 'explorer') || null;
}

export function findTabForLocation(location) {
    if (!location) return null;
    for (let i = 0; i < state.tabs.length; i++) {
        const tab = state.tabs[i];
        if (!tab || tab.kind !== 'explorer') continue;
        if (tab.leftPane && locationsEqual(tab.leftPane.location, location)) {
            return { tab, pane: tab.leftPane };
        }
        if (tab.splitEnabled && tab.rightPane && locationsEqual(tab.rightPane.location, location)) {
            return { tab, pane: tab.rightPane };
        }
    }
    return null;
}

function _tabsCloneJsonSafe(val) {
    if (val === null || val === undefined) return null;
    try {
        return JSON.parse(JSON.stringify(val));
    } catch (_) {
        return null;
    }
}

function _tabsSerializePaneSnapshot(pane) {
    if (!pane || typeof pane !== 'object') return null;
    const loc = cloneLocation(pane.location);
    const history = Array.isArray(pane.history)
        ? pane.history.map((h) => cloneLocation(h)).filter(Boolean)
        : (loc ? [cloneLocation(loc)] : []);
    const rawIdx = Number(pane.historyIndex);
    const historyIndex = history.length > 0
        ? Math.max(0, Math.min(history.length - 1, Number.isInteger(rawIdx) ? rawIdx : history.length - 1))
        : -1;
    const selectedKeys = pane.selectedKeys instanceof Set
        ? Array.from(pane.selectedKeys).map(String)
        : (Array.isArray(pane.selectedKeys) ? pane.selectedKeys.map(String) : []);
    const scrollTop = Number.isFinite(Number(pane.scrollTop)) && Number(pane.scrollTop) > 0
        ? Math.round(Number(pane.scrollTop))
        : 0;
    return {
        location: loc,
        history,
        historyIndex,
        sortBy: typeof pane.sortBy === 'string' && pane.sortBy ? pane.sortBy : 'name',
        sortDir: pane.sortDir === 'desc' ? 'desc' : 'asc',
        filter: typeof pane.filter === 'string' ? pane.filter : '',
        selectedKeys,
        lastClickedKey: pane.lastClickedKey != null ? String(pane.lastClickedKey) : null,
        focusedKey: pane.focusedKey != null ? String(pane.focusedKey) : null,
        scrollTop
    };
}

function _tabsHydratePaneSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return null;
    const loc = snap.location ? cloneLocation(snap.location) : _tabsDefaultLocation();
    const pane = createPaneState(loc);
    const hist = Array.isArray(snap.history)
        ? snap.history.map((h) => cloneLocation(h)).filter(Boolean)
        : [];
    if (hist.length > 0) {
        pane.history = hist;
        const hi = Number(snap.historyIndex);
        pane.historyIndex = Number.isInteger(hi)
            ? Math.max(0, Math.min(hist.length - 1, hi))
            : hist.length - 1;
    }
    const sortBy = typeof snap.sortBy === 'string' && snap.sortBy
        ? snap.sortBy
        : (typeof snap.sortCol === 'string' && snap.sortCol ? snap.sortCol : 'name');
    pane.sortBy = sortBy;
    pane.sortDir = snap.sortDir === 'desc' ? 'desc' : 'asc';
    pane.filter = typeof snap.filter === 'string'
        ? snap.filter
        : (typeof snap.filterText === 'string' ? snap.filterText : '');
    const keys = Array.isArray(snap.selectedKeys) ? snap.selectedKeys.map(String) : [];
    pane.selectedKeys = new Set(keys);
    pane.lastClickedKey = snap.lastClickedKey != null ? String(snap.lastClickedKey) : null;
    pane.focusedKey = snap.focusedKey != null ? String(snap.focusedKey) : null;
    const st = Number(snap.scrollTop);
    pane.scrollTop = Number.isFinite(st) && st > 0 ? Math.round(st) : 0;
    return pane;
}

export function serializeTabSnapshot(tabOrId) {
    const tab = (typeof tabOrId === 'string')
        ? state.tabs.find((item) => item && item.id === tabOrId)
        : tabOrId;
    if (!tab || typeof tab !== 'object') return null;

    if (tab.kind === 'search') {
        return {
            kind: 'search',
            query: String(tab.query || ''),
            scopes: Array.isArray(tab.scopes) ? (_tabsCloneJsonSafe(tab.scopes) || []) : [],
            options: {
                useRegex: Boolean(tab.useRegex),
                includeNestedMix: tab.includeNestedMix !== false,
                useActivePaneScope: Boolean(tab.useActivePaneScope),
                useAllTabsScope: Boolean(tab.useAllTabsScope),
                viewMode: tab.viewMode === 'list' ? 'list' : 'grouped'
            }
        };
    }

    const ratioRaw = Number(tab.splitRatio);
    const splitRatio = Number.isFinite(ratioRaw) ? Math.max(0.15, Math.min(0.85, ratioRaw)) : 0.5;
    return {
        kind: 'explorer',
        pinned: Boolean(tab.pinned),
        splitEnabled: Boolean(tab.splitEnabled),
        splitRatio,
        activeSide: tab.activePaneSide === 'right' ? 'right' : 'left',
        leftPane: _tabsSerializePaneSnapshot(tab.leftPane),
        rightPane: tab.rightPane ? _tabsSerializePaneSnapshot(tab.rightPane) : null,
        savedSplitPane: tab.savedSplitPane ? _tabsSerializePaneSnapshot(tab.savedSplitPane) : null,
        pinnedPalette: tab.pinnedPalette ? _tabsCloneJsonSafe(tab.pinnedPalette) : null
    };
}

export function serializeAllTabsSnapshot() {
    if (!Array.isArray(state.tabs)) return [];
    return state.tabs.map((tab) => serializeTabSnapshot(tab)).filter(Boolean);
}

export async function restoreTabSnapshots(snapshots, opts = {}) {
    const list = Array.isArray(snapshots) ? snapshots.filter((s) => s && typeof s === 'object') : [];
    if (list.length === 0) return [];

    const {
        activateIndex = null,
        activateLast = false,
        skipPersist = false
    } = opts || {};

    const created = [];
    const panesToLoad = [];

    for (let i = 0; i < list.length; i++) {
        const snap = list[i];
        if (snap.kind === 'search') {
            const sOpts = (snap.options && typeof snap.options === 'object') ? snap.options : snap;
            const scopes = Array.isArray(snap.scopes) ? (_tabsCloneJsonSafe(snap.scopes) || []) : [];
            const tab = createSearchTab(scopes, String(snap.query || ''));
            tab.useRegex = Boolean(sOpts.useRegex);
            tab.includeNestedMix = sOpts.includeNestedMix !== false;
            tab.useActivePaneScope = false;
            tab.useAllTabsScope = Boolean(sOpts.useAllTabsScope);
            tab.viewMode = sOpts.viewMode === 'list' ? 'list' : 'grouped';
            state.tabs.push(tab);
            created.push(tab);
            continue;
        }

        const leftSnap = snap.leftPane || (snap.leftLocation ? { location: snap.leftLocation } : null);
        const leftPane = _tabsHydratePaneSnapshot(leftSnap) || createPaneState(_tabsDefaultLocation());
        const tab = createExplorerTab(leftPane.location);
        tab.pinned = Boolean(snap.pinned);
        tab.leftPane = leftPane;
        const ratioRaw = Number(snap.splitRatio);
        tab.splitRatio = Number.isFinite(ratioRaw) ? Math.max(0.15, Math.min(0.85, ratioRaw)) : 0.5;
        tab.splitEnabled = Boolean(snap.splitEnabled);
        const side = snap.activeSide || snap.activePaneSide;
        tab.activePaneSide = (tab.splitEnabled && side === 'right') ? 'right' : 'left';
        tab.pinnedPalette = snap.pinnedPalette ? _tabsCloneJsonSafe(snap.pinnedPalette) : null;

        const rightSnap = snap.rightPane || (snap.rightLocation ? { location: snap.rightLocation } : null);
        if (tab.splitEnabled) {
            tab.rightPane = _tabsHydratePaneSnapshot(rightSnap) || createPaneState(cloneLocation(leftPane.location));
        } else if (snap.savedSplitPane) {
            tab.savedSplitPane = _tabsHydratePaneSnapshot(snap.savedSplitPane);
        } else if (rightSnap) {
            tab.savedSplitPane = _tabsHydratePaneSnapshot(rightSnap);
        }

        if (tab.pinned) {
            const pinnedCount = state.tabs.filter((item) => item && item.pinned).length;
            state.tabs.splice(pinnedCount, 0, tab);
        } else {
            state.tabs.push(tab);
        }
        created.push(tab);

        if (tab.leftPane && tab.leftPane.location) {
            panesToLoad.push(tab.leftPane);
        }
        if (tab.splitEnabled && tab.rightPane && tab.rightPane.location) {
            panesToLoad.push(tab.rightPane);
        }
    }

    if (created.length > 0) {
        let targetTab = null;
        if (Number.isInteger(activateIndex) && activateIndex >= 0 && activateIndex < created.length) {
            targetTab = created[activateIndex];
        } else if (activateLast) {
            targetTab = created[created.length - 1];
        } else if (!state.activeTabId) {
            targetTab = created[0];
        }

        if (targetTab) {
            state.activeTabId = targetTab.id;
            if (targetTab.kind === 'explorer') {
                _tabsLastExplorerTabId = targetTab.id;
            }
            renderTabs();
            renderActiveTabWorkspace();
        } else {
            renderTabs();
            updateToolbarState();
        }
    }

    for (let i = 0; i < panesToLoad.length; i++) {
        const p = panesToLoad[i];
        const loc = p && p.location;
        if (loc && (loc.path || loc.rootPath || isBagLocation(loc))) {
            await loadPaneLocation(p, loc, {
                pushHistory: false,
                preserveFilter: true,
                preserveSelection: true,
                preserveScroll: true,
                skipPersist: true
            });
        }
    }

    renderTabs();
    const active = getActiveTab();
    if (active && active.kind === 'explorer') {
        renderInspectorSlot(getActivePane(active));
    }
    _tabsScrollActiveIntoView();

    if (!skipPersist) {
        savePersistedState();
    }
    return created;
}

function _tabsSnapshotForReopen(tab) {
    if (!tab) return null;
    if (tab.kind === 'search') {
        return {
            kind: 'search',
            query: tab.query || '',
            useRegex: !!tab.useRegex,
            includeNestedMix: tab.includeNestedMix !== false,
            scopes: Array.isArray(tab.scopes) ? JSON.parse(JSON.stringify(tab.scopes)) : [],
            useActivePaneScope: !!tab.useActivePaneScope,
            useAllTabsScope: !!tab.useAllTabsScope
        };
    }
    return {
        kind: 'explorer',
        splitEnabled: !!tab.splitEnabled,
        splitRatio: tab.splitRatio || 0.5,
        activePaneSide: tab.activePaneSide || 'left',
        leftLocation: cloneLocation(tab.leftPane ? tab.leftPane.location : null),
        rightLocation: cloneLocation(
            tab.rightPane ? tab.rightPane.location : (tab.savedSplitPane ? tab.savedSplitPane.location : null)
        ),
        pinnedPalette: tab.pinnedPalette ? JSON.parse(JSON.stringify(tab.pinnedPalette)) : null
    };
}

function _tabsCleanupTabResources(tab) {
    if (!tab) return;
    if (tab.kind === 'search') {
        if (tab.searching && tab.searchId) {
            cancelSearchInTab(tab);
        }
        return;
    }
    const panes = [tab.leftPane, tab.rightPane, tab.savedSplitPane].filter(Boolean);
    const seen = new Set();
    for (let i = 0; i < panes.length; i++) {
        if (seen.has(panes[i].id)) continue;
        seen.add(panes[i].id);
        api.unwatch_location({ paneId: panes[i].id }).catch(() => {});
    }
}

/* ==========================================================================
   TAB CRUD OPERATIONS
   ========================================================================== */

export async function openNewExplorerTab(location = null, opts = {}) {
    const {
        activate = true,
        selectName = null,
        selectId = null,
        insertAfterActive = false,
        skipPersist = false
    } = opts;

    let targetLoc = location ? cloneLocation(location) : null;
    if (!targetLoc) {
        const curPane = getActivePane();
        const dir = await resolveDefaultStartDir({ activePane: curPane });
        targetLoc = { kind: 'dir', path: dir };
    }

    const tab = createExplorerTab(targetLoc);
    const pinnedCount = state.tabs.filter((item) => item && item.pinned).length;
    if (insertAfterActive && state.activeTabId) {
        const activeIdx = state.tabs.findIndex((t) => t.id === state.activeTabId);
        if (activeIdx >= 0) {
            state.tabs.splice(Math.max(pinnedCount, activeIdx + 1), 0, tab);
        } else {
            state.tabs.push(tab);
        }
    } else {
        state.tabs.push(tab);
    }

    if (activate || !state.activeTabId) {
        state.activeTabId = tab.id;
        _tabsLastExplorerTabId = tab.id;
        renderTabs();
        renderActiveTabWorkspace();
    } else {
        renderTabs();
    }

    if (targetLoc && (targetLoc.path || targetLoc.rootPath || isBagLocation(targetLoc))) {
        await loadPaneLocation(tab.leftPane, targetLoc, {
            pushHistory: false,
            selectName,
            selectId,
            skipPersist
        });
    }

    if (!skipPersist) {
        savePersistedState();
    }
    _tabsScrollActiveIntoView();
    return tab;
}

export function openSearchTab(initialScopes = [], initialQuery = '', opts = {}) {
    const {
        useActivePane = false,
        useAllTabs = false,
        activate = true
    } = opts;

    const current = getActiveTab();
    if (current && current.kind === 'explorer') {
        _tabsLastExplorerTabId = current.id;
    }

    const tab = createSearchTab(initialScopes, initialQuery);
    tab.useActivePaneScope = false;
    tab.useAllTabsScope = !!useAllTabs;
    void useActivePane;

    const pinnedCount = state.tabs.filter((item) => item && item.pinned).length;
    const activeIdx = state.tabs.findIndex((t) => t.id === state.activeTabId);
    if (activeIdx >= 0) {
        state.tabs.splice(Math.max(pinnedCount, activeIdx + 1), 0, tab);
    } else {
        state.tabs.push(tab);
    }

    if (activate) {
        state.activeTabId = tab.id;
        renderTabs();
        renderActiveTabWorkspace();
    } else {
        renderTabs();
    }

    _tabsScrollActiveIntoView();
    return tab;
}

export function switchTab(tabId) {
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) return;

    if (target.kind === 'explorer') {
        _tabsLastExplorerTabId = target.id;
    }
    state.activeTabId = target.id;
    renderTabs();
    renderActiveTabWorkspace();
    _tabsScrollActiveIntoView();
    savePersistedState();
}

export function switchRelativeTab(delta) {
    if (state.tabs.length <= 1) return;
    const idx = state.tabs.findIndex((t) => t.id === state.activeTabId);
    const cur = idx >= 0 ? idx : 0;
    const nextIdx = (cur + delta + state.tabs.length) % state.tabs.length;
    switchTab(state.tabs[nextIdx].id);
}

export function togglePinTab(tabId) {
    const idx = state.tabs.findIndex((item) => item && item.id === tabId);
    if (idx === -1) return false;
    const tab = state.tabs[idx];
    if (!tab || tab.kind !== 'explorer') return false;

    const nextPinned = !tab.pinned;
    tab.pinned = nextPinned;
    state.tabs.splice(idx, 1);

    let pinnedCount = 0;
    for (let i = 0; i < state.tabs.length; i++) {
        if (state.tabs[i] && state.tabs[i].pinned) pinnedCount++;
    }
    state.tabs.splice(pinnedCount, 0, tab);

    renderTabs();
    _tabsScrollActiveIntoView();
    savePersistedState();
    return nextPinned;
}

export async function closeTab(tabId, opts = {}) {
    const idx = state.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;

    const tab = state.tabs[idx];
    if (tab && tab.pinned && !(opts && opts.force)) {
        showNotification(t('tab_pinned_close_guard'), 'info', 2500);
        return;
    }
    const snap = _tabsSnapshotForReopen(tab);
    if (snap) {
        state.closedTabs.push(snap);
        if (state.closedTabs.length > 25) state.closedTabs.shift();
    }

    _tabsCleanupTabResources(tab);

    if (state.tabs.length <= 1) {
        // Keep at least one explorer tab open at default start directory
        state.tabs = [];
        state.activeTabId = null;
        await openNewExplorerTab(null, { activate: true });
        return;
    }

    const wasActive = state.activeTabId === tabId;
    state.tabs.splice(idx, 1);

    if (wasActive) {
        const nextIdx = Math.min(idx, state.tabs.length - 1);
        const nextTab = state.tabs[nextIdx];
        state.activeTabId = nextTab.id;
        if (nextTab.kind === 'explorer') {
            _tabsLastExplorerTabId = nextTab.id;
        }
        renderTabs();
        renderActiveTabWorkspace();
    } else {
        renderTabs();
        updateToolbarState();
    }
    savePersistedState();
}

export async function reopenClosedTab() {
    if (!Array.isArray(state.closedTabs) || state.closedTabs.length === 0) {
        showNotification(t('tab_no_closed_reopen'), 'info', 2500);
        return null;
    }
    const snap = state.closedTabs.pop();
    if (!snap) return null;

    if (snap.kind === 'search') {
        return openSearchTab(snap.scopes || [], snap.query || '', {
            useActivePane: !!snap.useActivePaneScope,
            useAllTabs: !!snap.useAllTabsScope,
            activate: true
        });
    }

    const tab = await openNewExplorerTab(snap.leftLocation || _tabsDefaultLocation(), {
        activate: true,
        insertAfterActive: true
    });
    if (snap.pinnedPalette) {
        tab.pinnedPalette = JSON.parse(JSON.stringify(snap.pinnedPalette));
    }
    if (snap.splitEnabled && snap.rightLocation) {
        tab.splitEnabled = true;
        tab.splitRatio = snap.splitRatio || 0.5;
        tab.rightPane = createPaneState(snap.rightLocation);
        tab.activePaneSide = snap.activePaneSide === 'right' ? 'right' : 'left';
        renderTabs();
        renderActiveTabWorkspace();
        await loadPaneLocation(tab.rightPane, snap.rightLocation, { pushHistory: false });
    }
    savePersistedState();
    return tab;
}

export async function duplicateTab(tabId) {
    const idx = state.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return null;
    const src = state.tabs[idx];

    if (src.kind === 'search') {
        const copy = createSearchTab(src.scopes || [], src.query || '');
        copy.useRegex = !!src.useRegex;
        copy.includeNestedMix = src.includeNestedMix !== false;
        copy.useActivePaneScope = !!src.useActivePaneScope;
        copy.useAllTabsScope = !!src.useAllTabsScope;
        state.tabs.splice(idx + 1, 0, copy);
        switchTab(copy.id);
        return copy;
    }

    const leftLoc = cloneLocation(src.leftPane ? src.leftPane.location : _tabsDefaultLocation());
    const copy = createExplorerTab(leftLoc);
    copy.splitEnabled = !!src.splitEnabled;
    copy.splitRatio = src.splitRatio || 0.5;
    copy.activePaneSide = src.activePaneSide || 'left';
    copy.pinnedPalette = src.pinnedPalette ? JSON.parse(JSON.stringify(src.pinnedPalette)) : null;
    if (src.splitEnabled && src.rightPane) {
        copy.rightPane = createPaneState(cloneLocation(src.rightPane.location));
    }

    const pinnedCount = state.tabs.filter((item) => item && item.pinned).length;
    state.tabs.splice(Math.max(pinnedCount, idx + 1), 0, copy);
    switchTab(copy.id);

    await loadPaneLocation(copy.leftPane, leftLoc, { pushHistory: false });
    if (copy.splitEnabled && copy.rightPane && copy.rightPane.location) {
        await loadPaneLocation(copy.rightPane, copy.rightPane.location, { pushHistory: false });
    }
    savePersistedState();
    return copy;
}

export async function closeOtherTabs(keptTabId) {
    const kept = state.tabs.find((t) => t.id === keptTabId);
    if (!kept) return;

    const remaining = [];
    for (let i = 0; i < state.tabs.length; i++) {
        const cur = state.tabs[i];
        if (cur.id === keptTabId || cur.pinned) {
            remaining.push(cur);
            continue;
        }
        const snap = _tabsSnapshotForReopen(cur);
        if (snap) {
            state.closedTabs.push(snap);
            if (state.closedTabs.length > 25) state.closedTabs.shift();
        }
        _tabsCleanupTabResources(cur);
    }

    state.tabs = remaining.length > 0 ? remaining : [kept];
    state.activeTabId = kept.id;
    if (kept.kind === 'explorer') _tabsLastExplorerTabId = kept.id;
    renderTabs();
    renderActiveTabWorkspace();
    savePersistedState();
}

export async function closeAllTabs() {
    const remaining = [];
    for (let i = 0; i < state.tabs.length; i++) {
        const cur = state.tabs[i];
        if (cur && cur.pinned) {
            remaining.push(cur);
            continue;
        }
        const snap = _tabsSnapshotForReopen(cur);
        if (snap) {
            state.closedTabs.push(snap);
            if (state.closedTabs.length > 25) state.closedTabs.shift();
        }
        _tabsCleanupTabResources(cur);
    }
    if (remaining.length > 0) {
        state.tabs = remaining;
        if (!remaining.some((item) => item.id === state.activeTabId)) {
            state.activeTabId = remaining[0].id;
            if (remaining[0].kind === 'explorer') _tabsLastExplorerTabId = remaining[0].id;
        }
        renderTabs();
        renderActiveTabWorkspace();
        savePersistedState();
        return;
    }
    state.tabs = [];
    state.activeTabId = null;
    await openNewExplorerTab(null, { activate: true });
}

export async function toggleSplitView(targetTab = null) {
    const tab = targetTab || getActiveTab();
    if (!tab || tab.kind !== 'explorer') {
        showNotification(t('tab_split_explorer_only'), 'info', 2500);
        return false;
    }

    if (tab.splitEnabled) {
        // Preserve secondary pane state cleanly in memory; unwatch while hidden
        if (tab.rightPane) {
            tab.savedSplitPane = tab.rightPane;
            api.unwatch_location({ paneId: tab.rightPane.id }).catch(() => {});
        }
        tab.splitEnabled = false;
        tab.activePaneSide = 'left';
        renderTabs();
        if (tab.id === state.activeTabId) {
            renderActiveTabWorkspace();
        }
        savePersistedState();
        return false;
    }

    // Re-enabling split view: restore saved secondary pane verbatim if available
    tab.splitEnabled = true;
    let needsInitialLoad = false;
    let restoredSaved = false;

    if (tab.savedSplitPane) {
        tab.rightPane = tab.savedSplitPane;
        restoredSaved = true;
    } else if (!tab.rightPane) {
        const initLoc = cloneLocation(tab.leftPane ? tab.leftPane.location : _tabsDefaultLocation());
        tab.rightPane = createPaneState(initLoc);
        needsInitialLoad = true;
    }

    renderTabs();
    if (tab.id === state.activeTabId) {
        renderActiveTabWorkspace();
    }

    if (needsInitialLoad && tab.rightPane && tab.rightPane.location) {
        await loadPaneLocation(tab.rightPane, tab.rightPane.location, { pushHistory: false });
    } else if (restoredSaved && tab.rightPane && tab.rightPane.location) {
        // Re-register watcher and refresh content while preserving history, filter, sort, selection & scroll
        await reloadPane(tab.rightPane);
    }

    savePersistedState();
    return true;
}

export async function reloadTab(tab) {
    if (!tab || tab.kind !== 'explorer') return;
    if (tab.leftPane && tab.leftPane.location) {
        await reloadPane(tab.leftPane);
    }
    if (tab.splitEnabled && tab.rightPane && tab.rightPane.location) {
        await reloadPane(tab.rightPane);
    }
}

export async function reloadAllTabs() {
    for (let i = 0; i < state.tabs.length; i++) {
        const t = state.tabs[i];
        if (t && t.kind === 'explorer') {
            await reloadTab(t);
        }
    }
}

export async function handleExternalDropOnTab(tabId, osPaths) {
    _tabsCancelSpringLoad();
    clearAllDragHighlights();
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab || !Array.isArray(osPaths) || osPaths.length === 0) return;

    if (tab.kind === 'search') {
        await handleExternalDropOnSearch(osPaths, tab);
        return;
    }

    const pane = getActivePane(tab);
    if (pane && pane.location) {
        await transferDroppedPaths(osPaths, pane);
    }
}

/* ==========================================================================
   WORKSPACE & TAB BAR RENDERING
   ========================================================================== */

export function renderActiveTabWorkspace() {
    const hostEl = document.getElementById('panesHost');
    if (!hostEl) return;

    const tab = getActiveTab();
    if (!tab) {
        renderInspectorSlot(null);
        hostEl.innerHTML = '';
        updateStatusBar();
        updateToolbarState();
        return;
    }

    if (tab.kind === 'search') {
        renderInspectorSlot(null);
        renderSearchWorkspace(tab, hostEl);
    } else {
        renderExplorerWorkspace(tab, hostEl);
    }

    updateStatusBar();
    updateToolbarState();
    if (tab.kind === 'explorer') {
        renderInspectorSlot(getActivePane(tab));
    }
}

function _tabsMoveTab(fromId, toId) {
    if (!fromId || !toId || fromId === toId) return;
    const fromIdx = state.tabs.findIndex((t) => t.id === fromId);
    const toIdx = state.tabs.findIndex((t) => t.id === toId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    if (Boolean(state.tabs[fromIdx].pinned) !== Boolean(state.tabs[toIdx].pinned)) return;

    const [moved] = state.tabs.splice(fromIdx, 1);
    state.tabs.splice(toIdx, 0, moved);
    renderTabs();
    savePersistedState();
}

function _tabsScrollActiveIntoView() {
    requestAnimationFrame(() => {
        const activeEl = document.querySelector('#tabsContainer .chrome-tab.active');
        if (activeEl) {
            activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
        }
        _tabsUpdateScrollButtons();
    });
}

function _tabsUpdateScrollButtons() {
    const container = document.getElementById('tabsContainer');
    const scrollLeft = document.getElementById('tabScrollLeft');
    const scrollRight = document.getElementById('tabScrollRight');
    if (!container || !scrollLeft || !scrollRight) return;
    const hasOverflow = container.scrollWidth > container.clientWidth + 2;
    scrollLeft.classList.toggle('active', hasOverflow);
    scrollRight.classList.toggle('active', hasOverflow);
}

function _tabsRenderDropdownList() {
    const listEl = document.getElementById('tabsDropdownList');
    const searchInput = document.getElementById('tabsSearchInput');
    if (!listEl) return;

    const q = searchInput ? searchInput.value.trim().toLowerCase() : '';
    const canClose = state.tabs.length > 1;
    listEl.innerHTML = '';

    let count = 0;
    for (let i = 0; i < state.tabs.length; i++) {
        const tab = state.tabs[i];
        const title = _tabsTabTitle(tab);
        const tip = _tabsTabTooltip(tab);
        if (q && !title.toLowerCase().includes(q) && !tip.toLowerCase().includes(q)) {
            continue;
        }
        count++;

        const isActive = tab.id === state.activeTabId;
        const isStale = _tabsIsStale(tab);
        const primaryPane = tab.kind === 'explorer' ? (getActivePane(tab) || tab.leftPane) : null;
        const primaryLoc = primaryPane ? primaryPane.location : null;
        const isBag = tab.kind === 'explorer' && isBagLocation(primaryLoc);
        const isMix = tab.kind === 'explorer' && isMixLocation(primaryLoc);
        const iconCls = tab.kind === 'search'
            ? 'tab-icon-search'
            : ((isMix || isBag) ? 'tab-icon-mix' : 'tab-icon-dir');
        const iconSvg = tab.kind === 'search'
            ? ICONS.search
            : (isBag ? ICONS.bag : (isMix ? ICONS.mix : ICONS.folder));

        const item = document.createElement('div');
        const isPinned = !!tab.pinned;
        item.className = `tabs-list-item ${isActive ? 'selected' : ''} ${isPinned ? 'pinned' : ''} ${!canClose ? 'single-tab' : ''}`;
        item.setAttribute('data-tooltip', tip);
        item.innerHTML = `
            <span class="tab-icon ${iconCls}">${iconSvg}</span>
            <div class="tabs-list-title">${escapeHtml(title)}</div>
            ${isPinned ? `<span class="tabs-list-pin-icon" aria-hidden="true">${ICONS.pin}</span>` : ''}
            ${isStale ? `<span class="tab-stale-icon" data-tooltip="${escapeHtml(t('tab_stale_short'))}">↻</span>` : ''}
            <div class="tabs-list-status-container">
                ${isStale ? '<div class="status-stale"></div>' : ''}
                ${tab.splitEnabled ? '<div class="status-split"></div>' : ''}
            </div>
            <div class="tabs-list-close" ${(!canClose || isPinned) ? 'style="display:none"' : ''}>&times;</div>
        `;

        item.addEventListener('click', (e) => {
            if (e.target.closest('.tabs-list-close')) return;
            switchTab(tab.id);
            hideAllPopups();
        });

        const closeEl = item.querySelector('.tabs-list-close');
        if (closeEl) {
            closeEl.addEventListener('click', async (e) => {
                e.stopPropagation();
                await closeTab(tab.id);
                _tabsRenderDropdownList();
            });
        }

        listEl.appendChild(item);
    }

    if (count === 0) {
        listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('tab_dropdown_empty'))}</div>`;
    }
    refreshTooltips(listEl);
}

function _tabsFormatWindowChoiceLabel(win) {
    if (!win) return '';
    const suffix = win.isMain || win.label === 'main'
        ? t('win_label_main')
        : win.label.replace(/^win-/i, '#');
    const tabTitle = String(win.activeTabTitle || '').trim();
    const countPart = win.tabCount > 0 ? ` (${win.tabCount})` : '';
    if (tabTitle) {
        const clipped = tabTitle.length > 34 ? `${tabTitle.slice(0, 33)}…` : tabTitle;
        return `${suffix}: ${clipped}${countPart}`;
    }
    return `${suffix}${countPart}`;
}

function _tabsFormatWindowTargetShort(label) {
    const clean = String(label || '').trim();
    if (!clean) return '';
    const match = getOtherAppWindows().find((w) => w.label === clean);
    if (match && match.activeTabTitle) {
        const clipped = match.activeTabTitle.length > 26
            ? `${match.activeTabTitle.slice(0, 25)}…`
            : match.activeTabTitle;
        return clipped;
    }
    if (clean === 'main') return t('win_label_main');
    return clean.replace(/^win-/i, `${t('win_label_secondary_prefix')} `);
}

async function _tabsOpenContextMenu(tab, x, y) {
    if (!tab) return;
    const seq = ++_tabsContextMenuSeq;

    await refreshAppWindowsList().catch(() => {});
    if (seq !== _tabsContextMenuSeq) return;
    if (!state.tabs.some((item) => item && item.id === tab.id)) return;

    const otherWindows = getOtherAppWindows();
    const canDetach = state.tabs.length > 1;
    const canClose = state.tabs.length > 1 && !tab.pinned;
    const hasOtherUnpinned = state.tabs.some((item) => item && item.id !== tab.id && !item.pinned);
    const hasAnyUnpinned = state.tabs.some((item) => item && !item.pinned);

    const items = [
        {
            label: t('ctx_tab_new'),
            icon: 'plus',
            shortcut: getShortcutDisplay('new-tab'),
            onClick: () => openNewExplorerTab(null, { activate: true, insertAfterActive: true })
        },
        {
            label: t('ctx_tab_duplicate'),
            icon: 'duplicate',
            onClick: () => duplicateTab(tab.id)
        },
        {
            label: tab.pinned ? t('ctx_tab_unpin') : t('ctx_tab_pin'),
            icon: 'pin',
            disabled: tab.kind !== 'explorer',
            onClick: () => togglePinTab(tab.id)
        },
        {
            label: tab.splitEnabled ? t('tab_ctx_disable_split') : t('tab_ctx_enable_split'),
            icon: 'split',
            shortcut: getShortcutDisplay('toggle-split'),
            disabled: tab.kind !== 'explorer',
            onClick: () => toggleSplitView(tab)
        },
        {
            label: t('ctx_tab_reload'),
            icon: 'refresh',
            shortcut: getShortcutDisplay('reload-pane'),
            disabled: tab.kind !== 'explorer',
            onClick: () => reloadTab(tab)
        },
        {
            label: t('ctx_tab_reopen'),
            icon: 'arrowLeft',
            shortcut: getShortcutDisplay('reopen-tab'),
            disabled: state.closedTabs.length === 0,
            onClick: () => reopenClosedTab()
        },
        { type: 'separator' },
        {
            label: t('tab_ctx_move_new_window'),
            icon: 'externalWindow',
            disabled: !canDetach,
            onClick: () => detachTabToNewWindow(tab.id)
        }
    ];

    if (otherWindows.length > 0) {
        items.push({
            label: t('tab_ctx_move_to_window'),
            icon: 'dock',
            children: otherWindows.map((win) => ({
                label: _tabsFormatWindowChoiceLabel(win),
                icon: 'dock',
                onClick: () => moveTabToWindow(tab.id, win.label)
            }))
        });
        items.push({
            label: t('tab_ctx_merge_all_here'),
            icon: 'mergeWindows',
            onClick: () => mergeAllWindowsIntoCurrent()
        });
    }

    items.push(
        { type: 'separator' },
        {
            label: t('ctx_tab_close_others'),
            disabled: !hasOtherUnpinned,
            onClick: () => closeOtherTabs(tab.id)
        },
        {
            label: t('ctx_tab_close_all'),
            disabled: !hasAnyUnpinned,
            onClick: () => closeAllTabs()
        },
        {
            label: t('ctx_tab_close'),
            icon: 'close',
            shortcut: getShortcutDisplay('close-tab'),
            danger: true,
            disabled: !canClose,
            onClick: () => closeTab(tab.id)
        }
    );

    showContextMenu(x, y, items);
}

export function renderTabs() {
    const container = document.getElementById('tabsContainer');
    const tabBar = document.getElementById('tabBar');
    if (!container || !tabBar) return;

    const canClose = state.tabs.length > 1;
    tabBar.classList.toggle('single-tab', !canClose);

    container.innerHTML = '';

    let lastPinnedIdx = -1;
    for (let i = 0; i < state.tabs.length; i++) {
        if (state.tabs[i] && state.tabs[i].pinned) lastPinnedIdx = i;
    }

    for (let i = 0; i < state.tabs.length; i++) {
        const tab = state.tabs[i];
        const isActive = tab.id === state.activeTabId;
        const isPinned = !!tab.pinned;
        const isPinnedLast = isPinned && i === lastPinnedIdx && lastPinnedIdx < state.tabs.length - 1;
        const isStale = _tabsIsStale(tab);
        const title = _tabsTabTitle(tab);
        const tip = _tabsTabTooltip(tab);

        const primaryPane = tab.kind === 'explorer' ? (getActivePane(tab) || tab.leftPane) : null;
        const primaryLoc = primaryPane ? primaryPane.location : null;
        const isBag = tab.kind === 'explorer' && isBagLocation(primaryLoc);
        const isMix = tab.kind === 'explorer' && isMixLocation(primaryLoc);
        const iconCls = tab.kind === 'search' ? 'tab-icon-search' : ((isMix || isBag) ? 'tab-icon-mix' : 'tab-icon-dir');
        const iconSvg = tab.kind === 'search' ? ICONS.search : (isBag ? ICONS.bag : (isMix ? ICONS.mix : ICONS.folder));

        const statusStrips = [];
        if (isStale) statusStrips.push('<div class="status-stale"></div>');
        if (tab.splitEnabled) statusStrips.push('<div class="status-split"></div>');
        if (tab.kind === 'search' && tab.searching) statusStrips.push('<div class="status-search"></div>');

        const tabEl = document.createElement('div');
        tabEl.className = `chrome-tab ${isActive ? 'active' : ''}${isPinned ? ' pinned' : ''}${isPinnedLast ? ' pinned-last' : ''}`;
        tabEl.setAttribute('role', 'tab');
        tabEl.setAttribute('aria-selected', isActive ? 'true' : 'false');
        tabEl.setAttribute('data-tab-id', tab.id);
        tabEl.setAttribute('data-tooltip', tip);

        tabEl.innerHTML = `
            <div class="tab-status-container">${statusStrips.join('')}</div>
            <span class="tab-icon ${iconCls}">${iconSvg}</span>
            <div class="tab-title">${escapeHtml(title)}</div>
            ${isStale ? `<span class="tab-stale-icon" data-tooltip="${escapeHtml(t('tab_stale_reload_tip'))}">↻</span>` : ''}
            ${isPinned ? `<span class="tab-pin-icon" aria-hidden="true">${ICONS.pin}</span>` : ''}
            <button type="button" class="tab-close" aria-label="${escapeHtml(t('tab_close_aria'))}">&times;</button>
        `;

        tabEl.addEventListener('click', (e) => {
            if (e.target.closest('.tab-close')) return;
            switchTab(tab.id);
        });

        tabEl.addEventListener('auxclick', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                if (!tab.pinned) {
                    closeTab(tab.id);
                }
            }
        });

        tabEl.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            _tabsOpenContextMenu(tab, e.clientX, e.clientY);
        });

        const closeBtn = tabEl.querySelector('.tab-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeTab(tab.id);
            });
        }

        // Pointer-captured tab reordering and cross-window tear-off / re-dock drag
        tabEl.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || e.isPrimary === false || e.target.closest('.tab-close')) return;
            _tabsStartTabPointerDrag(e, tab, tabEl, container, tabBar, iconSvg, title);
        });

        container.appendChild(tabEl);
    }

    refreshTooltips(container);
    requestAnimationFrame(_tabsUpdateScrollButtons);

    // Keep tabs dropdown list fresh if currently open
    const dropdown = document.getElementById('tabsDropdown');
    if (dropdown && dropdown.classList.contains('active')) {
        _tabsRenderDropdownList();
    }

    const activeTab = getActiveTab();
    syncWindowSummary({
        tabCount: state.tabs.length,
        activeTabTitle: activeTab ? _tabsTabTitle(activeTab) : ''
    });
}

function _tabsStartTabPointerDrag(downEv, tab, tabEl, container, tabBar, iconSvg, title) {
    const pointerId = downEv.pointerId;
    const startX = downEv.clientX;
    const startY = downEv.clientY;
    let started = false;
    let finished = false;
    let captured = false;
    let ghostEl = null;
    let badgeEl = null;
    let hoveredTabId = null;
    let outsideTabBar = false;
    let wasProbingRemote = false;
    let probeInFlight = false;
    let lastProbeAt = 0;
    let lastProbeResult = null;
    let lastScreenX = downEv.screenX;
    let lastScreenY = downEv.screenY;

    const clearHover = () => {
        container.querySelectorAll('.chrome-tab.drag-over').forEach((el) => el.classList.remove('drag-over'));
        hoveredTabId = null;
    };

    const updateGhostMode = () => {
        if (!ghostEl) return;
        const targetLabel = outsideTabBar && lastProbeResult ? lastProbeResult.targetLabel : null;
        const canDetach = state.tabs.length > 1;
        const isDock = Boolean(targetLabel);
        const isTear = Boolean(outsideTabBar && !isDock && canDetach);

        ghostEl.classList.toggle('is-dock-target', isDock);
        ghostEl.classList.toggle('is-tearoff', isTear);

        if (!badgeEl) return;
        if (isDock) {
            badgeEl.textContent = t('win_drag_hint_dock', { target: _tabsFormatWindowTargetShort(targetLabel) });
            badgeEl.hidden = false;
        } else if (isTear) {
            badgeEl.textContent = t('win_drag_hint_new');
            badgeEl.hidden = false;
        } else if (outsideTabBar && getOtherAppWindows().length > 0) {
            badgeEl.textContent = t('win_drag_hint_redock_only');
            badgeEl.hidden = false;
        } else {
            badgeEl.textContent = '';
            badgeEl.hidden = true;
        }
    };

    const scheduleRemoteProbe = () => {
        if (finished || probeInFlight) return;
        const now = performance.now();
        if ((now - lastProbeAt) < _TABS_PROBE_INTERVAL_MS) return;
        lastProbeAt = now;
        probeInFlight = true;
        wasProbingRemote = true;
        probeTabDropDuringDrag(true, title)
            .then((res) => {
                probeInFlight = false;
                if (finished) return;
                if (!outsideTabBar) {
                    lastProbeResult = null;
                    updateGhostMode();
                    return;
                }
                if (res) {
                    lastProbeResult = res;
                }
                updateGhostMode();
            })
            .catch(() => {
                probeInFlight = false;
            });
    };

    const cleanup = () => {
        finished = true;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        if (captured) {
            try { tabEl.releasePointerCapture(pointerId); } catch (_) {}
            captured = false;
        }
        tabEl.classList.remove('dragging');
        clearHover();
        if (ghostEl && ghostEl.parentNode) {
            ghostEl.parentNode.removeChild(ghostEl);
        }
        ghostEl = null;
        badgeEl = null;
        document.body.classList.remove('ame-dragging-internal');
        document.body.style.userSelect = '';
    };

    const onCancel = (ev) => {
        if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
        if (finished) return;
        const shouldClear = wasProbingRemote;
        started = false;
        cleanup();
        if (shouldClear) {
            clearTabDropHover().catch(() => {});
        }
    };

    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
        }
    };

    const onMove = (ev) => {
        if (finished || (ev.pointerId !== undefined && ev.pointerId !== pointerId)) return;
        lastScreenX = ev.screenX;
        lastScreenY = ev.screenY;

        if (!started) {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
            started = true;
            if (typeof tabEl.setPointerCapture === 'function') {
                try {
                    tabEl.setPointerCapture(pointerId);
                    captured = true;
                } catch (_) {
                    captured = false;
                }
            }
            tabEl.classList.add('dragging');
            ghostEl = document.createElement('div');
            ghostEl.className = 'ame-drag-ghost';
            ghostEl.innerHTML = `<span class="drag-ghost-icon">${iconSvg}</span><span class="drag-ghost-label">${escapeHtml(title)}</span><span class="drag-ghost-badge" hidden></span>`;
            badgeEl = ghostEl.querySelector('.drag-ghost-badge');
            document.body.appendChild(ghostEl);
            document.body.classList.add('ame-dragging-internal');
            document.body.style.userSelect = 'none';
            refreshAppWindowsList().catch(() => {});
        }

        const pad = 16;
        const gx = Math.min(window.innerWidth - ghostEl.offsetWidth - pad, ev.clientX);
        const gy = Math.min(window.innerHeight - ghostEl.offsetHeight - pad, ev.clientY);
        ghostEl.style.left = `${Math.max(0, Math.round(gx))}px`;
        ghostEl.style.top = `${Math.max(0, Math.round(gy))}px`;

        const barRect = tabBar ? tabBar.getBoundingClientRect() : { top: 0, bottom: 38 };
        const outsideVertical = ev.clientY < (barRect.top - _TABS_TEAROFF_MARGIN_PX) ||
            ev.clientY > (barRect.bottom + _TABS_TEAROFF_MARGIN_PX);
        const outsideWindow = ev.clientX < 0 || ev.clientX > window.innerWidth ||
            ev.clientY < 0 || ev.clientY > window.innerHeight;
        const nowOutside = outsideVertical || outsideWindow;

        if (nowOutside) {
            outsideTabBar = true;
            clearHover();
            updateGhostMode();
            scheduleRemoteProbe();
            return;
        }

        if (outsideTabBar) {
            outsideTabBar = false;
            lastProbeResult = null;
            updateGhostMode();
            if (wasProbingRemote) {
                wasProbingRemote = false;
                clearTabDropHover().catch(() => {});
            }
        }

        clearHover();
        const hitEl = document.elementFromPoint(ev.clientX, ev.clientY);
        const overTab = hitEl && hitEl.closest ? hitEl.closest('.chrome-tab[data-tab-id]') : null;
        if (overTab) {
            const targetId = overTab.getAttribute('data-tab-id');
            if (targetId && targetId !== tab.id) {
                overTab.classList.add('drag-over');
                hoveredTabId = targetId;
            }
        }
    };

    const onUp = async (ev) => {
        if (finished || (ev.pointerId !== undefined && ev.pointerId !== pointerId)) return;
        const wasDragging = started;
        const targetId = hoveredTabId;
        const droppedOutside = outsideTabBar;
        const shouldClearRemote = wasProbingRemote || droppedOutside;
        let finalProbe = lastProbeResult;
        const dpr = Number(window.devicePixelRatio) || 1;
        const fallbackX = Math.round((Number.isFinite(ev.screenX) ? ev.screenX : lastScreenX) * dpr);
        const fallbackY = Math.round((Number.isFinite(ev.screenY) ? ev.screenY : lastScreenY) * dpr);
        const barRect = tabBar ? tabBar.getBoundingClientRect() : { top: 0, bottom: 38 };
        const upOutside = (ev.clientY < (barRect.top - _TABS_TEAROFF_MARGIN_PX)) ||
            (ev.clientY > (barRect.bottom + _TABS_TEAROFF_MARGIN_PX)) ||
            ev.clientX < 0 || ev.clientX > window.innerWidth ||
            ev.clientY < 0 || ev.clientY > window.innerHeight;
        const effectiveOutside = upOutside;

        cleanup();
        if (!wasDragging) return;

        const blockClick = (ce) => {
            ce.preventDefault();
            ce.stopPropagation();
        };
        window.addEventListener('click', blockClick, true);
        setTimeout(() => window.removeEventListener('click', blockClick, true), 0);

        if (effectiveOutside) {
            try {
                const latest = await probeTabDropDuringDrag(true, title);
                if (latest) finalProbe = latest;
            } finally {
                await clearTabDropHover();
            }

            const targetWinLabel = finalProbe && finalProbe.outsideSelf !== false && finalProbe.targetLabel
                ? finalProbe.targetLabel
                : null;
            if (targetWinLabel) {
                await moveTabToWindow(tab.id, targetWinLabel);
                return;
            }
            if (state.tabs.length > 1) {
                const spawnX = finalProbe && Number.isFinite(finalProbe.cursorX)
                    ? finalProbe.cursorX
                    : fallbackX;
                const spawnY = finalProbe && Number.isFinite(finalProbe.cursorY)
                    ? finalProbe.cursorY
                    : fallbackY;
                await detachTabToNewWindow(tab.id, { screenX: spawnX, screenY: spawnY });
            }
            return;
        }

        if (shouldClearRemote) {
            clearTabDropHover().catch(() => {});
        }

        if (targetId && targetId !== tab.id) {
            _tabsMoveTab(tab.id, targetId);
        }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
}

export function initTabs() {
    if (_tabsInitialized) return;
    _tabsInitialized = true;

    const container = document.getElementById('tabsContainer');
    const newTabBtn = document.getElementById('newTabBtn');
    const prevBtn = document.getElementById('tabPrevBtn');
    const nextBtn = document.getElementById('tabNextBtn');
    const scrollLeft = document.getElementById('tabScrollLeft');
    const scrollRight = document.getElementById('tabScrollRight');
    const dropdownBtn = document.getElementById('tabsDropdownBtn');
    const dropdown = document.getElementById('tabsDropdown');
    const searchInput = document.getElementById('tabsSearchInput');
    const searchClear = document.getElementById('tabsSearchClear');

    if (newTabBtn) {
        newTabBtn.addEventListener('click', () => openNewExplorerTab(null, { activate: true }));
    }
    if (prevBtn) {
        prevBtn.addEventListener('click', () => switchRelativeTab(-1));
    }
    if (nextBtn) {
        nextBtn.addEventListener('click', () => switchRelativeTab(1));
    }
    if (scrollLeft && container) {
        scrollLeft.addEventListener('click', () => {
            container.scrollLeft -= 220;
        });
    }
    if (scrollRight && container) {
        scrollRight.addEventListener('click', () => {
            container.scrollLeft += 220;
        });
    }

    if (container) {
        if (typeof ResizeObserver !== 'undefined') {
            new ResizeObserver(() => _tabsUpdateScrollButtons()).observe(container);
        }
        container.addEventListener('wheel', (e) => {
            if (Math.abs(e.deltaY) > 0) {
                e.preventDefault();
                container.scrollLeft += e.deltaY;
            }
        }, { passive: false });
    }

    if (dropdownBtn && dropdown) {
        dropdownBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = !dropdown.classList.contains('active');
            hideAllPopups();
            if (willOpen) {
                dropdown.classList.add('active');
                dropdownBtn.classList.add('active');
                _tabsRenderDropdownList();
                if (searchInput) {
                    searchInput.focus();
                    searchInput.select();
                }
            }
        });
    }

    if (searchInput) {
        searchInput.addEventListener('input', _tabsRenderDropdownList);
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                hideAllPopups();
            }
        });
    }
    if (searchClear && searchInput) {
        searchClear.addEventListener('click', (e) => {
            e.stopPropagation();
            searchInput.value = '';
            _tabsRenderDropdownList();
            searchInput.focus();
        });
    }

    // Close tabs dropdown on outside click
    document.addEventListener('mousedown', (e) => {
        if (dropdown && dropdown.classList.contains('active')) {
            if (!dropdown.contains(e.target) && e.target !== dropdownBtn && !(dropdownBtn && dropdownBtn.contains(e.target))) {
                dropdown.classList.remove('active');
                if (dropdownBtn) dropdownBtn.classList.remove('active');
            }
        }
    });
}
