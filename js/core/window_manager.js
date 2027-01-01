/**
 * Advanced MIX Editor — Multi-Window Coordinator
 * Manages single-process Tauri WebviewWindow registration, live OS window titles,
 * cross-window tab transfer, merge-all orchestration, and drop-target overlays.
 *
 * Acyclic by design: receives tab snapshot and dirty-guard callbacks via
 * initWindowManager(hooks) without importing tabs.js or pane.js.
 */

import { APP_NAME, APP_VERSION, ICONS } from './constants.js';
import {
    api,
    isNativeApp,
    getCurrentWindowLabel,
    listenEvent,
    listenWindowEvent
} from './native_bridge.js';
import { state } from './state.js';
import {
    escapeHtml,
    showNotification,
    updateToolbarState
} from './ui.js';
import { t } from '../i18n/index.js';

const _WM_SUMMARY_DEBOUNCE_MS = 120;
const _WM_OVERLAY_ID = 'windowTabDropOverlay';
const _WM_DEFAULT_WIDTH = 1280;
const _WM_DEFAULT_HEIGHT = 820;
const _WM_MIN_WIDTH = 700;
const _WM_MIN_HEIGHT = 560;

let _wmInitialized = false;
let _wmLabel = 'main';
let _wmWindows = [];
let _wmWindowCount = 1;
let _wmHooks = {};
let _wmSummaryTimer = null;
let _wmLastSummarySig = '';
let _wmLastActiveTitle = '';
let _wmLastTabCount = 1;
let _wmTransferInFlight = false;
let _wmMergeInFlight = false;
let _wmIsProbing = false;
let _wmIsFileProbing = false;
let _wmOverlayState = { active: false, tabTitle: '', sourceLabel: '' };
let _wmUnlisteners = [];

/* ==========================================================================
   DROP-TARGET OVERLAY MANAGEMENT
   ========================================================================== */

function _wmEnsureDropOverlayEl() {
    let el = document.getElementById(_WM_OVERLAY_ID);
    if (el) return el;

    el = document.createElement('div');
    el.id = _WM_OVERLAY_ID;
    el.className = 'win-drop-overlay';
    el.setAttribute('aria-hidden', 'true');
    el.hidden = true;
    document.body.appendChild(el);
    return el;
}

function _wmRenderLocalDropOverlay() {
    const el = document.getElementById(_WM_OVERLAY_ID);
    if (!_wmOverlayState.active) {
        if (el) {
            el.classList.remove('is-visible', 'active');
            el.hidden = true;
        }
        return;
    }

    const host = el || _wmEnsureDropOverlayEl();
    const iconSvg = ICONS.dock || ICONS.mergeWindows || ICONS.plus || '';
    const titleHtml = escapeHtml(t('win_drop_overlay_title'));
    const subHtml = escapeHtml(t('win_drop_overlay_sub'));
    const badgeHtml = _wmOverlayState.tabTitle
        ? `<div class="win-drop-tab-badge">${escapeHtml(_wmOverlayState.tabTitle)}</div>`
        : '';

    host.innerHTML = `
        <div class="win-drop-card">
            <span class="win-drop-icon">${iconSvg}</span>
            <div class="win-drop-body">
                <div class="win-drop-title">${titleHtml}</div>
                <div class="win-drop-subtitle">${subHtml}</div>
                ${badgeHtml}
            </div>
        </div>
    `;
    host.hidden = false;
    host.classList.add('is-visible');
}

export function hideLocalTabDropOverlay() {
    _wmOverlayState.active = false;
    _wmOverlayState.tabTitle = '';
    _wmOverlayState.sourceLabel = '';
    const el = document.getElementById(_WM_OVERLAY_ID);
    if (el) {
        el.classList.remove('is-visible', 'active');
        el.hidden = true;
    }
}

/* ==========================================================================
   WINDOW LABEL, REGISTRY CACHE & OS TITLE SUMMARY
   ========================================================================== */

export function getWindowLabel() {
    return _wmLabel;
}

function _wmIsExplorerLabel(label) {
    return typeof label === 'string' && label.length > 0 && !label.startsWith('pip-');
}

export function getOtherAppWindows() {
    return _wmWindows
        .filter((w) => w && !w.isSelf && _wmIsExplorerLabel(w.label) && w.label !== _wmLabel)
        .map((w) => ({
            label: String(w.label),
            isSelf: false,
            isMain: Boolean(w.isMain || w.label === 'main'),
            title: String(w.title || ''),
            tabCount: Math.max(0, Number(w.tabCount) || 0),
            activeTabTitle: String(w.activeTabTitle || '')
        }));
}

export function getAppWindowCount() {
    return Math.max(1, Number(_wmWindowCount) || 1);
}

function _wmNotifyCountChanged(nextCount) {
    const clamped = Math.max(1, Math.floor(Number(nextCount) || 1));
    const changed = clamped !== _wmWindowCount;
    _wmWindowCount = clamped;
    if (changed && typeof _wmHooks.onWindowCountChange === 'function') {
        try {
            _wmHooks.onWindowCountChange(clamped);
        } catch (err) {
            console.warn('[window_manager] onWindowCountChange hook failed:', err);
        }
    }
    updateToolbarState();
}

export async function refreshAppWindowsList() {
    if (!isNativeApp() || typeof api.listAppWindows !== 'function') {
        _wmWindows = [];
        _wmNotifyCountChanged(1);
        return [];
    }
    try {
        const list = await api.listAppWindows();
        const normalized = Array.isArray(list) ? list.filter((w) => w && _wmIsExplorerLabel(w.label)) : [];
        _wmWindows = normalized;
        _wmNotifyCountChanged(Math.max(1, normalized.length));
        return normalized.slice();
    } catch (err) {
        console.warn('[window_manager] listAppWindows failed:', err);
        return _wmWindows.slice();
    }
}

function _wmResolveActiveTabTitleFallback() {
    if (typeof _wmHooks.getActiveTabTitle === 'function') {
        try {
            const val = _wmHooks.getActiveTabTitle();
            if (typeof val === 'string' && val.trim()) return val.trim();
        } catch (_) {}
    }
    const activeTitleEl = document.querySelector('#tabsContainer .chrome-tab.active .tab-title');
    if (activeTitleEl && activeTitleEl.textContent) {
        return activeTitleEl.textContent.trim();
    }
    return _wmLastActiveTitle;
}

function _wmFormatOsTitle(activeTabTitle, tabCount) {
    const appBrand = `${APP_NAME} v${APP_VERSION}`;
    const cleanTitle = String(activeTabTitle || '').trim();
    if (!cleanTitle) {
        return tabCount > 1
            ? `[${t('win_title_tabs_badge', { count: tabCount })}] — ${appBrand}`
            : appBrand;
    }
    if (tabCount > 1) {
        return `${cleanTitle} [${t('win_title_tabs_badge', { count: tabCount })}] — ${appBrand}`;
    }
    return `${cleanTitle} — ${appBrand}`;
}

function _wmFlushWindowSummary() {
    if (_wmSummaryTimer !== null) {
        clearTimeout(_wmSummaryTimer);
        _wmSummaryTimer = null;
    }

    const tabCount = Math.max(0, Number.isFinite(_wmLastTabCount) ? _wmLastTabCount : state.tabs.length);
    const activeTabTitle = _wmLastActiveTitle || _wmResolveActiveTabTitleFallback() || '';
    const title = _wmFormatOsTitle(activeTabTitle, tabCount);
    document.title = title;

    const sig = `${title}\u0000${tabCount}\u0000${activeTabTitle}`;
    if (sig === _wmLastSummarySig) return;
    _wmLastSummarySig = sig;

    if (isNativeApp() && typeof api.reportWindowSummary === 'function') {
        api.reportWindowSummary({
            title,
            tabCount,
            activeTabTitle
        }).catch(() => {});
    }
}

export function syncWindowSummary(summaryOverride = null, opts = {}) {
    if (summaryOverride && typeof summaryOverride === 'object') {
        if (Number.isFinite(Number(summaryOverride.tabCount))) {
            _wmLastTabCount = Math.max(0, Math.floor(Number(summaryOverride.tabCount)));
        } else {
            _wmLastTabCount = Array.isArray(state.tabs) ? state.tabs.length : 0;
        }
        if (typeof summaryOverride.activeTabTitle === 'string') {
            _wmLastActiveTitle = summaryOverride.activeTabTitle.trim();
        } else {
            _wmLastActiveTitle = _wmResolveActiveTabTitleFallback();
        }
    } else {
        _wmLastTabCount = Array.isArray(state.tabs) ? state.tabs.length : 0;
        _wmLastActiveTitle = _wmResolveActiveTabTitleFallback();
    }

    if (opts && opts.immediate) {
        _wmFlushWindowSummary();
        return;
    }

    if (_wmSummaryTimer !== null) {
        clearTimeout(_wmSummaryTimer);
    }
    _wmSummaryTimer = setTimeout(_wmFlushWindowSummary, _WM_SUMMARY_DEBOUNCE_MS);
}

/* ==========================================================================
   WINDOW CREATION, TAB DETACH, CROSS-WINDOW TRANSFER & MERGE ALL
   ========================================================================== */

let _wmClosingForTransfer = false;

export function isClosingForTabTransfer() {
    return _wmClosingForTransfer;
}

function _wmParseOptionalCoord(val) {
    if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
        return null;
    }
    const n = Number(val);
    return Number.isFinite(n) ? Math.round(n) : null;
}

function _wmComputeSpawnDimensions(opts = {}) {
    const rawW = (opts.width !== null && opts.width !== undefined && opts.width !== '') ? Number(opts.width) : NaN;
    const rawH = (opts.height !== null && opts.height !== undefined && opts.height !== '') ? Number(opts.height) : NaN;
    const width = Number.isFinite(rawW) && rawW > 0 ? Math.max(_WM_MIN_WIDTH, Math.round(rawW)) : null;
    const height = Number.isFinite(rawH) && rawH > 0 ? Math.max(_WM_MIN_HEIGHT, Math.round(rawH)) : null;
    const screenX = _wmParseOptionalCoord(opts.screenX);
    const screenY = _wmParseOptionalCoord(opts.screenY);
    return { width, height, screenX, screenY };
}

export async function openNewBlankWindow(opts = {}) {
    if (!isNativeApp() || typeof api.createAppWindow !== 'function') {
        return null;
    }
    try {
        const { width, height, screenX, screenY } = _wmComputeSpawnDimensions(opts);
        const label = await api.createAppWindow({
            tabs: null,
            activateIndex: 0,
            screenX,
            screenY,
            width,
            height
        });
        refreshAppWindowsList().catch(() => {});
        return label ? String(label) : null;
    } catch (err) {
        const msg = err && err.message ? err.message : t('win_err_create');
        showNotification(msg, 'error', 4500);
        return null;
    }
}

export async function detachTabToNewWindow(tabId = null, opts = {}) {
    if (!isNativeApp() || typeof api.createAppWindow !== 'function') {
        return null;
    }
    if (_wmTransferInFlight) return null;

    const resolvedId = tabId || state.activeTabId;
    if (!resolvedId) return null;

    if (!Array.isArray(state.tabs) || state.tabs.length <= 1) {
        showNotification(t('win_cannot_detach_last'), 'info', 2800);
        return null;
    }

    if (typeof _wmHooks.serializeTab !== 'function') return null;

    _wmTransferInFlight = true;
    try {
        if (typeof _wmHooks.canTransferTab === 'function') {
            const allowed = await _wmHooks.canTransferTab(resolvedId, { willCloseSource: false });
            if (!allowed) return null;
        }

        const snapshot = _wmHooks.serializeTab(resolvedId);
        if (!snapshot) return null;

        const { width, height, screenX, screenY } = _wmComputeSpawnDimensions(opts);
        const label = await api.createAppWindow({
            tabs: [snapshot],
            activateIndex: 0,
            screenX,
            screenY,
            width,
            height
        });
        if (!label) return null;

        if (typeof _wmHooks.onRemoveTabAfterTransfer === 'function') {
            await _wmHooks.onRemoveTabAfterTransfer(resolvedId);
        }
        refreshAppWindowsList().catch(() => {});
        return String(label);
    } catch (err) {
        const msg = err && err.message ? err.message : t('win_err_detach');
        showNotification(msg, 'error', 4500);
        return null;
    } finally {
        _wmTransferInFlight = false;
    }
}

export async function moveTabToWindow(tabId, targetLabel, opts = {}) {
    if (!isNativeApp() || typeof api.transferTabsToWindow !== 'function') {
        return false;
    }
    if (_wmTransferInFlight) return false;

    const cleanTarget = String(targetLabel || '').trim();
    if (!cleanTarget || cleanTarget === _wmLabel) return false;

    const resolvedId = tabId || state.activeTabId;
    if (!resolvedId || typeof _wmHooks.serializeTab !== 'function') return false;

    const willCloseSource = Array.isArray(state.tabs) && state.tabs.length <= 1;

    _wmTransferInFlight = true;
    try {
        if (willCloseSource && typeof _wmHooks.canCloseForMerge === 'function') {
            const okClose = await _wmHooks.canCloseForMerge();
            if (!okClose) return false;
        } else if (typeof _wmHooks.canTransferTab === 'function') {
            const okMove = await _wmHooks.canTransferTab(resolvedId, { willCloseSource });
            if (!okMove) return false;
        }

        const snapshot = _wmHooks.serializeTab(resolvedId);
        if (!snapshot) return false;

        if (willCloseSource) {
            _wmClosingForTransfer = true;
        }
        const transferred = await api.transferTabsToWindow({
            targetLabel: cleanTarget,
            tabs: [snapshot],
            activate: opts.activate !== false,
            closeSource: willCloseSource
        });
        if (!transferred) {
            if (willCloseSource) _wmClosingForTransfer = false;
            return false;
        }

        if (!willCloseSource && typeof _wmHooks.onRemoveTabAfterTransfer === 'function') {
            await _wmHooks.onRemoveTabAfterTransfer(resolvedId);
        }
        refreshAppWindowsList().catch(() => {});
        return true;
    } catch (err) {
        if (willCloseSource) _wmClosingForTransfer = false;
        const msg = err && err.message ? err.message : t('win_err_transfer');
        showNotification(msg, 'error', 4500);
        return false;
    } finally {
        _wmTransferInFlight = false;
    }
}

export async function mergeAllWindowsIntoCurrent() {
    if (!isNativeApp() || typeof api.requestMergeAllWindows !== 'function') {
        return 0;
    }
    try {
        const notified = await api.requestMergeAllWindows();
        const count = Math.max(0, Number(notified) || 0);
        if (count === 0) {
            showNotification(t('win_merge_none_toast'), 'info', 2600);
        }
        setTimeout(() => {
            refreshAppWindowsList().catch(() => {});
        }, 250);
        return count;
    } catch (err) {
        const msg = err && err.message ? err.message : t('win_err_merge');
        showNotification(msg, 'error', 4500);
        return 0;
    }
}

/* ==========================================================================
   CROSS-WINDOW TAB DRAG PROBING
   ========================================================================== */

export async function probeTabDropDuringDrag(active, tabTitle = '') {
    _wmIsProbing = Boolean(active);
    if (!isNativeApp() || typeof api.probeTabDropTarget !== 'function') {
        return null;
    }
    try {
        const res = await api.probeTabDropTarget({
            active: Boolean(active),
            tabTitle: tabTitle ? String(tabTitle) : null,
            clearAll: false
        });
        if (!res || typeof res !== 'object') return null;
        return {
            cursorX: Number.isFinite(Number(res.cursorX)) ? Math.round(Number(res.cursorX)) : 0,
            cursorY: Number.isFinite(Number(res.cursorY)) ? Math.round(Number(res.cursorY)) : 0,
            targetLabel: typeof res.targetLabel === 'string' && res.targetLabel ? res.targetLabel : null,
            outsideSelf: Boolean(res.outsideSelf)
        };
    } catch (_) {
        return null;
    }
}

export async function clearTabDropHover() {
    _wmIsProbing = false;
    hideLocalTabDropOverlay();
    if (!isNativeApp() || typeof api.probeTabDropTarget !== 'function') {
        return;
    }
    try {
        await api.probeTabDropTarget({
            active: false,
            tabTitle: null,
            clearAll: true
        });
    } catch (_) {}
}

export async function probeFileDropDuringDrag(active, dragPreview = null) {
    _wmIsFileProbing = Boolean(active);
    if (!isNativeApp() || typeof api.probeFileDropTarget !== 'function') {
        return null;
    }
    try {
        const res = await api.probeFileDropTarget({
            active: Boolean(active),
            dragPreview: dragPreview && typeof dragPreview === 'object' ? dragPreview : null,
            clearAll: false
        });
        if (!res || typeof res !== 'object') return null;
        return {
            cursorX: Number.isFinite(Number(res.cursorX)) ? Math.round(Number(res.cursorX)) : 0,
            cursorY: Number.isFinite(Number(res.cursorY)) ? Math.round(Number(res.cursorY)) : 0,
            targetLabel: typeof res.targetLabel === 'string' && res.targetLabel ? res.targetLabel : null,
            outsideSelf: Boolean(res.outsideSelf),
            clientX: Number.isFinite(Number(res.clientX)) ? Number(res.clientX) : null,
            clientY: Number.isFinite(Number(res.clientY)) ? Number(res.clientY) : null
        };
    } catch (_) {
        return null;
    }
}

export async function clearFileDropHover() {
    _wmIsFileProbing = false;
    if (!isNativeApp() || typeof api.probeFileDropTarget !== 'function') {
        return;
    }
    try {
        await api.probeFileDropTarget({
            active: false,
            dragPreview: null,
            clearAll: true
        });
    } catch (_) {}
}

export async function dispatchCrossWindowFileDrop(dragData, forceCopy = false, showDropMenu = false) {
    _wmIsFileProbing = false;
    if (!isNativeApp() || typeof api.dispatchFileDrop !== 'function' || !dragData) {
        return { delivered: false, targetLabel: null };
    }
    try {
        const res = await api.dispatchFileDrop({
            dragData,
            forceCopy: Boolean(forceCopy),
            showDropMenu: Boolean(showDropMenu)
        });
        if (!res || typeof res !== 'object') return { delivered: false, targetLabel: null };
        return {
            delivered: Boolean(res.delivered),
            targetLabel: typeof res.targetLabel === 'string' && res.targetLabel ? res.targetLabel : null
        };
    } catch (_) {
        return { delivered: false, targetLabel: null };
    }
}

/* ==========================================================================
   EVENT HANDLERS & INITIALIZATION
   ========================================================================== */

async function _wmHandleReceiveTabs(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.targetLabel && payload.targetLabel !== _wmLabel) return;
    const tabs = Array.isArray(payload.tabs) ? payload.tabs : [];
    if (tabs.length === 0) return;

    hideLocalTabDropOverlay();
    if (typeof _wmHooks.onReceiveTabs === 'function') {
        try {
            await _wmHooks.onReceiveTabs(tabs, payload.activate !== false);
            if (tabs.length > 1) {
                showNotification(t('win_tabs_merged_toast', { count: tabs.length }), 'success', 3000);
            }
        } catch (err) {
            console.error('[window_manager] onReceiveTabs failed:', err);
        }
    }
    refreshAppWindowsList().catch(() => {});
}

async function _wmHandleMergeInto(payload) {
    if (!payload || typeof payload !== 'object') return;
    const targetLabel = typeof payload.targetLabel === 'string' ? payload.targetLabel.trim() : '';
    if (!targetLabel || targetLabel === _wmLabel) return;
    if (_wmMergeInFlight || _wmTransferInFlight) return;
    if (typeof _wmHooks.serializeAllTabs !== 'function') return;

    _wmMergeInFlight = true;
    try {
        if (typeof _wmHooks.canCloseForMerge === 'function') {
            const allowed = await _wmHooks.canCloseForMerge();
            if (!allowed) return;
        }

        const snapshots = _wmHooks.serializeAllTabs();
        if (!Array.isArray(snapshots) || snapshots.length === 0) return;

        _wmClosingForTransfer = true;
        const merged = await api.transferTabsToWindow({
            targetLabel,
            tabs: snapshots,
            activate: false,
            closeSource: true
        });
        if (!merged) {
            _wmClosingForTransfer = false;
        }
    } catch (err) {
        _wmClosingForTransfer = false;
        console.warn('[window_manager] merge transfer failed:', err);
    } finally {
        _wmMergeInFlight = false;
    }
}

function _wmHandleTabDropHover(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.targetLabel && payload.targetLabel !== _wmLabel) return;

    const isActive = Boolean(payload.active) && payload.sourceLabel !== _wmLabel;
    _wmOverlayState.active = isActive;
    _wmOverlayState.tabTitle = isActive && typeof payload.tabTitle === 'string' ? payload.tabTitle : '';
    _wmOverlayState.sourceLabel = isActive && typeof payload.sourceLabel === 'string' ? payload.sourceLabel : '';
    _wmRenderLocalDropOverlay();
}

function _wmHandleFileDropHover(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.targetLabel && payload.targetLabel !== _wmLabel) return;
    if (payload.sourceLabel && payload.sourceLabel === _wmLabel) return;
    if (typeof _wmHooks.onRemoteFileDropHover === 'function') {
        try {
            _wmHooks.onRemoteFileDropHover(payload);
        } catch (err) {
            console.warn('[window_manager] onRemoteFileDropHover failed:', err);
        }
    }
}

function _wmHandleFileDropCommit(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.targetLabel && payload.targetLabel !== _wmLabel) return;
    if (payload.sourceLabel && payload.sourceLabel === _wmLabel) return;
    if (typeof _wmHooks.onRemoteFileDropCommit === 'function') {
        try {
            _wmHooks.onRemoteFileDropCommit(payload);
        } catch (err) {
            console.warn('[window_manager] onRemoteFileDropCommit failed:', err);
        }
    }
}

export async function initWindowManager(hooks = {}) {
    _wmHooks = Object.assign({}, _wmHooks, hooks || {});

    if (typeof getCurrentWindowLabel === 'function') {
        const localLbl = getCurrentWindowLabel();
        if (localLbl) _wmLabel = String(localLbl);
    }
    if (isNativeApp() && typeof api.getWindowLabel === 'function') {
        try {
            const remoteLbl = await api.getWindowLabel();
            if (remoteLbl) _wmLabel = String(remoteLbl);
        } catch (_) {}
    }

    if (!_wmInitialized) {
        _wmInitialized = true;

        window.addEventListener('focus', () => {
            refreshAppWindowsList().catch(() => {});
        });

        window.addEventListener('languagechange', () => {
            _wmLastSummarySig = '';
            syncWindowSummary(null, { immediate: true });
            if (_wmOverlayState.active) {
                _wmRenderLocalDropOverlay();
            }
        });

        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && _wmOverlayState.active) {
                hideLocalTabDropOverlay();
            }
        });

        window.addEventListener('beforeunload', () => {
            if (_wmIsProbing) {
                _wmIsProbing = false;
                if (isNativeApp() && typeof api.probeTabDropTarget === 'function') {
                    api.probeTabDropTarget({ active: false, tabTitle: null, clearAll: true }).catch(() => {});
                }
            }
            if (_wmIsFileProbing) {
                _wmIsFileProbing = false;
                if (isNativeApp() && typeof api.probeFileDropTarget === 'function') {
                    api.probeFileDropTarget({ active: false, dragPreview: null, clearAll: true }).catch(() => {});
                }
            }
        });

        if (isNativeApp()) {
            const addListener = async (fn) => {
                try {
                    const un = await fn();
                    if (typeof un === 'function') _wmUnlisteners.push(un);
                } catch (err) {
                    console.warn('[window_manager] listener registration failed:', err);
                }
            };

            await Promise.all([
                addListener(() => listenWindowEvent('ame:receive-tabs', _wmHandleReceiveTabs)),
                addListener(() => listenWindowEvent('ame:merge-into', _wmHandleMergeInto)),
                addListener(() => listenWindowEvent('ame:tab-drop-hover', _wmHandleTabDropHover)),
                addListener(() => listenWindowEvent('ame:file-drop-hover', _wmHandleFileDropHover)),
                addListener(() => listenWindowEvent('ame:file-drop-commit', _wmHandleFileDropCommit)),
                addListener(() => listenEvent('ame:windows-changed', (payload) => {
                    if (payload && Number.isFinite(Number(payload.count))) {
                        _wmNotifyCountChanged(Number(payload.count));
                    }
                    refreshAppWindowsList().catch(() => {});
                }))
            ]);
        }
    }

    await refreshAppWindowsList();
    syncWindowSummary(null, { immediate: true });
    return _wmLabel;
}
