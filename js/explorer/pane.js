/**
 * Advanced MIX Editor — Explorer Pane Renderer, Navigation, Filtering,
 * Multi-Select, Context Menus, Internal Drag & Drop, Stale Watch Handling,
 * and Modular Interactive Inspector Slot.
 */

import { ICONS, MIX_GAMES, DEFAULT_COLUMN_ORDER } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import { getShortcutDisplay, matchesHotkey, matchHotkeyAction, isHotkeyRecording } from '../core/hotkeys.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    getPaneViewKind,
    isTypeColumnVisible,
    setTypeColumnVisible,
    locationKey,
    locationRootKey,
    locationsEqual,
    normalizePathKey,
    normalizeColumnOrder,
    resolveProfileForLocation,
    getActiveTab,
    getActivePane,
    getEffectiveClipboardSummary,
    formatBytes,
    formatDate,
    recordRecentLocation,
    savePersistedState
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    updateStatusBar,
    updateToolbarState,
    initSplitResizer,
    showContextMenu,
    toggleInspectorDrawer,
    getDrawerMode
} from '../core/ui.js';
import {
    getPaneEntryKey,
    getSelectedEntries,
    joinDiskPath,
    basenameOfPath,
    dirnameOfPath,
    buildTransferItemsFromEntries,
    copySelected,
    cutSelected,
    pasteInto,
    duplicateSelected,
    createFolderInPane,
    createMixInPane,
    createBlankFileInPane,
    createNewVplInPane,
    openMixProperties,
    verifyActiveMixChecksum,
    renameSelected,
    deleteSelected,
    transferInternalDrag,
    duplicateInternalDrag,
    extractSelectedToFolder,
    extractArchiveToFolder
} from './operations.js';
import {
    isBagFileEntry,
    createNewBagInPane,
    compactBagInPane
} from '../viewers/audio_viewer.js';
import { createNewCsfInPane } from '../viewers/csf_viewer.js';
import { renderBatchMapInspector } from '../viewers/map_viewer.js';
import { renderFntCompareInspector } from '../viewers/fnt_viewer.js';
import {
    findViewerForEntry,
    findViewerById,
    getInspectAsViewers,
    renderRegisteredInspector,
    cleanupRegisteredViewers,
    collectViewerContextMenuItems,
    handleViewerDoubleClick,
    getViewerRowIconKey,
    buildInspectorFileMetaRows
} from '../viewers/registry.js';
import {
    openPipWindow,
    findPipByTarget,
    renderPipDockCard
} from '../viewers/pip_manager.js';
import { openMixRepairFlow } from './mix_repair.js';
import {
    openNewExplorerTab,
    openSearchTab,
    renderTabs,
    scheduleTabSpringLoad,
    cancelTabSpringLoad
} from './tabs.js';
import { buildScopeFromLocation, handleInternalDropOnSearch } from './search.js';
import {
    getOtherAppWindows,
    refreshAppWindowsList,
    probeFileDropDuringDrag,
    clearFileDropHover,
    dispatchCrossWindowFileDrop
} from '../core/window_manager.js';

const _paneElements = new Map(); // paneId -> HTMLElement
const _paneLoadTokens = new Map(); // paneId -> incremental request counter
const _paneSilentRefreshTokens = new Map(); // paneId -> coalesced silent refresh counter
const _paneHostBindings = new WeakMap(); // paneEl -> { pane, tab }
const _paneTypeAhead = new WeakMap(); // paneEl -> { query, timer }
const _PANE_TYPEAHEAD_TIMEOUT_MS = 900;
const _PANE_REMOTE_PROBE_INTERVAL_MS = 40;
let _paneRemoteGhostEl = null;
let _paneRemoteGhostSig = '';

function _paneClearTypeAhead(paneEl) {
    if (!paneEl) return;
    const st = _paneTypeAhead.get(paneEl);
    if (st) {
        if (st.timer) {
            clearTimeout(st.timer);
            st.timer = null;
        }
        st.query = '';
    }
    const pill = paneEl.querySelector('.pane-typeahead-pill');
    if (pill) pill.remove();
}

function _paneShowTypeAheadPill(paneEl, query, matched) {
    if (!paneEl) return;
    let pill = paneEl.querySelector('.pane-typeahead-pill');
    if (!query) {
        if (pill) pill.remove();
        return;
    }
    if (!pill) {
        pill = document.createElement('div');
        pill.className = 'pane-typeahead-pill';
        pill.setAttribute('aria-live', 'polite');
        paneEl.appendChild(pill);
    }
    pill.textContent = query;
    pill.classList.toggle('is-miss', !matched);
}

function _paneHandleTypeAhead(curPane, paneEl, entries, keyChar) {
    if (!curPane || !paneEl || !Array.isArray(entries) || entries.length === 0) return;
    let st = _paneTypeAhead.get(paneEl);
    if (!st) {
        st = { query: '', timer: null };
        _paneTypeAhead.set(paneEl, st);
    }
    if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
    }

    const ch = String(keyChar || '').toLowerCase();
    const len = entries.length;
    const keys = entries.map(getPaneEntryKey);
    let curIdx = curPane.focusedKey ? keys.indexOf(curPane.focusedKey) : -1;
    if (curIdx < 0 && curPane.selectedKeys.size > 0) {
        curIdx = keys.indexOf(Array.from(curPane.selectedKeys)[0]);
    }

    const findMatch = (prefix, startIdx) => {
        if (!prefix) return -1;
        for (let offset = 0; offset < len; offset++) {
            const idx = (startIdx + offset) % len;
            const name = String(entries[idx] && entries[idx].name || '').toLowerCase();
            if (name.startsWith(prefix)) return idx;
        }
        return -1;
    };

    let targetIdx = -1;
    let nextQuery = st.query + ch;
    const allSameChar = nextQuery.length > 1 && nextQuery.split('').every((c) => c === ch);

    if (st.query.length === 0) {
        const start = curIdx >= 0 ? (curIdx + 1) % len : 0;
        targetIdx = findMatch(ch, start);
        st.query = ch;
    } else {
        const start = curIdx >= 0 ? curIdx : 0;
        targetIdx = findMatch(nextQuery, start);
        if (targetIdx < 0 && allSameChar) {
            const cycleStart = curIdx >= 0 ? (curIdx + 1) % len : 0;
            targetIdx = findMatch(ch, cycleStart);
            st.query = ch;
        } else {
            st.query = nextQuery;
        }
    }

    const matched = targetIdx >= 0;
    _paneShowTypeAheadPill(paneEl, st.query, matched);

    if (matched) {
        const nextKey = keys[targetIdx];
        curPane.selectedKeys.clear();
        curPane.selectedKeys.add(nextKey);
        curPane.focusedKey = nextKey;
        curPane.lastClickedKey = nextKey;
        _paneSyncRowSelectionClasses(curPane, paneEl);
        _paneScrollKeyIntoView(paneEl, nextKey);
        updateStatusBar();
        updateToolbarState();
        renderInspectorSlot(curPane);
    }

    st.timer = setTimeout(() => {
        _paneClearTypeAhead(paneEl);
    }, _PANE_TYPEAHEAD_TIMEOUT_MS);
}

function _paneGetGameShort(gameId) {
    const g = String(gameId || '').toLowerCase();
    if (g === 'td') return 'TD';
    if (g === 'ra1') return 'RA1';
    if (g === 'ts') return 'TS';
    if (g === 'ra2') return 'RA2';
    if (g === 'yr') return 'YR';
    return 'MIX';
}

function _paneGetGameLong(gameId) {
    const found = MIX_GAMES.find((g) => g.id === String(gameId || '').toLowerCase());
    if (found) return found.labelKey ? t(found.labelKey) : found.label;
    return t('pane_game_unknown');
}

export function findPaneById(paneId) {
    if (!paneId) return null;
    for (let i = 0; i < state.tabs.length; i++) {
        const tab = state.tabs[i];
        if (!tab || tab.kind !== 'explorer') continue;
        if (tab.leftPane && tab.leftPane.id === paneId) return tab.leftPane;
        if (tab.rightPane && tab.rightPane.id === paneId) return tab.rightPane;
        if (tab.savedSplitPane && tab.savedSplitPane.id === paneId) return tab.savedSplitPane;
    }
    return null;
}

export function getPaneDomElement(paneId) {
    const el = _paneElements.get(paneId);
    if (el && document.contains(el)) return el;
    return document.querySelector(`.explorer-pane[data-pane-id="${paneId}"]`);
}

function _paneMatchesFilter(entry, filterText) {
    const q = String(filterText || '').trim().toLowerCase();
    if (!q) return true;
    const name = String(entry.name || '').toLowerCase();
    const idHex = String(entry.idHex || '').toLowerCase();
    if (q.includes('*') || q.includes('?')) {
        const escaped = q
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        try {
            const re = new RegExp(`^${escaped}$`, 'i');
            if (re.test(name)) return true;
            if (idHex && re.test(idHex)) return true;
        } catch (_) {}
    }
    return name.includes(q) || (idHex && idHex.includes(q));
}

function _paneGetSortedFilteredEntries(pane) {
    const all = Array.isArray(pane.entries) ? pane.entries : [];
    const filtered = pane.filter && pane.filter.trim()
        ? all.filter((e) => _paneMatchesFilter(e, pane.filter))
        : all.slice();

    const sortBy = pane.sortBy || 'name';
    const dir = pane.sortDir === 'desc' ? -1 : 1;
    const locale = getCurrentLanguage();

    filtered.sort((a, b) => {
        // Keep directories grouped before files for natural explorer feel
        if (!!a.isDir !== !!b.isDir) {
            return a.isDir ? -1 : 1;
        }
        let cmp = 0;
        switch (sortBy) {
            case 'type':
                cmp = String(a.fileType || '').localeCompare(String(b.fileType || ''), locale, { sensitivity: 'base' });
                break;
            case 'size':
                cmp = (Number(a.size) || 0) - (Number(b.size) || 0);
                break;
            case 'id':
                cmp = ((Number(a.id) || 0) >>> 0) - ((Number(b.id) || 0) >>> 0);
                break;
            case 'offset':
                cmp = (Number(a.offset) || 0) - (Number(b.offset) || 0);
                break;
            case 'modified':
                cmp = (Number(a.modifiedMs) || 0) - (Number(b.modifiedMs) || 0);
                break;
            case 'name':
            default:
                cmp = String(a.name || '').localeCompare(String(b.name || ''), locale, { numeric: true, sensitivity: 'base' });
                break;
        }
        if (cmp !== 0) return cmp * dir;
        return String(a.name || '').localeCompare(String(b.name || ''), locale, { numeric: true, sensitivity: 'base' });
    });

    return filtered;
}

function _paneSplitBreadcrumbs(dirPath) {
    const raw = String(dirPath || '').trim();
    if (!raw) return [];

    // Windows drive root: C:\foo\bar
    const winDriveMatch = raw.match(/^([a-zA-Z]:)[\\/]?(.*)$/);
    if (winDriveMatch) {
        const driveRoot = `${winDriveMatch[1].toUpperCase()}\\`;
        const rest = winDriveMatch[2].replace(/[\\/]+$/, '');
        const segs = [{ label: driveRoot, path: driveRoot }];
        if (rest) {
            const parts = rest.split(/[\\/]+/).filter(Boolean);
            let acc = driveRoot;
            for (let i = 0; i < parts.length; i++) {
                acc = acc.endsWith('\\') ? `${acc}${parts[i]}` : `${acc}\\${parts[i]}`;
                segs.push({ label: parts[i], path: acc });
            }
        }
        return segs;
    }

    // UNC path: \\server\share\dir
    if (raw.startsWith('\\\\')) {
        const clean = raw.slice(2).replace(/[\\/]+$/, '');
        const parts = clean.split(/[\\/]+/).filter(Boolean);
        if (parts.length >= 2) {
            const root = `\\\\${parts[0]}\\${parts[1]}`;
            const segs = [{ label: root, path: root }];
            let acc = root;
            for (let i = 2; i < parts.length; i++) {
                acc = `${acc}\\${parts[i]}`;
                segs.push({ label: parts[i], path: acc });
            }
            return segs;
        }
        return [{ label: raw, path: raw }];
    }

    // POSIX path: /a/b/c
    const parts = raw.split('/').filter(Boolean);
    const segs = [{ label: '/', path: '/' }];
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
        acc = `${acc}/${parts[i]}`;
        segs.push({ label: parts[i], path: acc });
    }
    return segs;
}

function _paneBuildContextPillHtml(location) {
    const profile = resolveProfileForLocation(location);
    if (!profile) return '';
    const hasGame = profile.game && profile.game !== 'other';
    const gCode = hasGame ? _paneGetGameShort(profile.game) : '';
    const label = hasGame ? `${profile.name} · ${gCode}` : profile.name;
    const modCls = profile.isMod ? ' is-mod' : '';
    const kindLabel = profile.isMod ? t('pane_kind_mod') : (hasGame ? t('pane_kind_game') : t('pane_kind_alias'));
    const tip = t('pane_profile_tooltip', { kind: kindLabel, name: profile.name, path: profile.path });
    return `<span class="profile-context-pill${modCls}" data-tooltip="${escapeHtml(tip)}"><span class="profile-context-pill-text">${escapeHtml(label)}</span></span>`;
}

async function _paneCopyTextToClipboard(text) {
    const val = String(text ?? '');
    if (!val) return false;
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(val);
            return true;
        }
    } catch (_) {}
    try {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.pointerEvents = 'none';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return !!ok;
    } catch (_) {
        return false;
    }
}

function _paneFormatMixTooltip(location) {
    if (!location || location.kind !== 'mix') return '';
    const chain = Array.isArray(location.nestedChain) && location.nestedChain.length > 0
        ? t('pane_mix_nested_tooltip', {
            chain: location.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
        })
        : '';
    return `${location.rootPath}${chain}`;
}

function _paneFormatBagTooltip(location) {
    if (!location || location.kind !== 'bag') return '';
    const parentTxt = location.parent
        ? (location.parent.kind === 'mix'
            ? _paneFormatMixTooltip(location.parent)
            : String(location.parent.path || ''))
        : '';
    const pair = `${location.bagName || ''} + ${location.idxName || ''}`;
    return parentTxt ? `${parentTxt} › ${pair}` : pair;
}

function _paneResolveBagPairNames(pane, clickedName) {
    const raw = String(clickedName || '');
    const stem = raw.replace(/\.(bag|idx)$/i, '') || raw;
    const wantedBag = `${stem}.bag`.toLowerCase();
    const wantedIdx = `${stem}.idx`.toLowerCase();
    let bagName = `${stem}.bag`;
    let idxName = `${stem}.idx`;
    const entries = (pane && Array.isArray(pane.entries)) ? pane.entries : [];
    for (let i = 0; i < entries.length; i++) {
        const nm = String(entries[i].name || '');
        const lower = nm.toLowerCase();
        if (lower === wantedBag) bagName = nm;
        else if (lower === wantedIdx) idxName = nm;
    }
    return { bagName, idxName };
}

function _paneResolveEntryChildLocation(pane, entry) {
    if (!pane || !pane.location || !entry) return null;
    if (isBagLocation(pane.location)) {
        return null;
    }
    if (isMixLocation(pane.location)) {
        if (entry.isMix && entry.id !== null && entry.id !== undefined) {
            const nextChain = Array.isArray(pane.location.nestedChain)
                ? pane.location.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
                : [];
            nextChain.push({ id: Number(entry.id) >>> 0, name: String(entry.name || '') });
            return {
                kind: 'mix',
                rootPath: pane.location.rootPath,
                nestedChain: nextChain
            };
        }
        if (isBagFileEntry(entry)) {
            const { bagName, idxName } = _paneResolveBagPairNames(pane, entry.name);
            return {
                kind: 'bag',
                parent: cloneLocation(pane.location),
                bagName,
                idxName
            };
        }
        return null;
    }

    const childPath = joinDiskPath(pane.location.path, entry.name);
    if (entry.isDir) {
        return { kind: 'dir', path: childPath };
    }
    if (entry.isMix) {
        return { kind: 'mix', rootPath: childPath, nestedChain: [] };
    }
    if (isBagFileEntry(entry)) {
        const { bagName, idxName } = _paneResolveBagPairNames(pane, entry.name);
        return {
            kind: 'bag',
            parent: cloneLocation(pane.location),
            bagName,
            idxName
        };
    }
    return null;
}

export function resolveRowDropTargetLocation(pane, rowEl) {
    if (!pane || !rowEl) return null;
    const key = rowEl.getAttribute('data-entry-key');
    if (!key) return null;
    const entry = (pane.entries || []).find((e) => getPaneEntryKey(e) === key);
    if (!entry) return null;
    const canDrop = entry.isDir || entry.isMix || (!isBagLocation(pane.location) && isBagFileEntry(entry));
    if (!canDrop) return null;
    return _paneResolveEntryChildLocation(pane, entry);
}

function _paneIsRowCutPending(pane, entry) {
    const clip = state.clipboard;
    if (!clip || clip.mode !== 'cut' || !pane || !pane.location) return false;
    if (!locationsEqual(clip.sourceLocation, pane.location)) return false;
    const key = getPaneEntryKey(entry);
    return Array.isArray(clip.selectedKeys) && clip.selectedKeys.includes(key);
}

/* ==========================================================================
   HEADER RENDERING
   ========================================================================== */

function _paneDisconnectHeaderObserver(headerEl) {
    if (headerEl && headerEl._mixChainResizeObserver) {
        try {
            headerEl._mixChainResizeObserver.disconnect();
        } catch (_) {}
        headerEl._mixChainResizeObserver = null;
    }
}

function _paneBindMixContextCollapse(headerEl) {
    _paneDisconnectHeaderObserver(headerEl);
    if (!headerEl) return;
    const chainEl = headerEl.querySelector('.mix-header-chain');
    const wrapEl = chainEl ? chainEl.querySelector('.mix-context-wrap') : null;
    if (!chainEl || !wrapEl) return;

    const updateCollapse = () => {
        const totalW = chainEl.clientWidth;
        if (totalW <= 0) return;
        let neededW = 0;
        const children = chainEl.children;
        for (let i = 0; i < children.length; i++) {
            const ch = children[i];
            if (ch === wrapEl) continue;
            if (ch.classList.contains('mix-ancestor-wrap')) {
                const nm = ch.querySelector('.mix-header-name');
                const sep = ch.querySelector('.mix-chain-sep');
                neededW += (nm ? nm.scrollWidth : 0) + (sep ? (sep.offsetWidth + 4) : 0);
            } else {
                neededW += ch.scrollWidth;
            }
        }
        wrapEl.classList.toggle('is-collapsed', (totalW - neededW) < 46);
    };

    updateCollapse();
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => updateCollapse());
        ro.observe(chainEl);
        headerEl._mixChainResizeObserver = ro;
    }
}

function _panePopulateHeader(pane, headerEl, tab) {
    if (!headerEl) return;
    _paneDisconnectHeaderObserver(headerEl);
    const loc = pane.location;
    const inMix = isMixLocation(loc);
    const inBag = isBagLocation(loc);
    const canBack = pane.historyIndex > 0;
    const canForward = Array.isArray(pane.history) && pane.historyIndex < pane.history.length - 1;
    const canUp = !!pane.parentLocation;

    const contextPillHtml = (inMix || (inBag && loc.parent && loc.parent.kind === 'mix'))
        ? _paneBuildContextPillHtml(loc)
        : '';

    let centerHtml = '';
    let rightActionsHtml = '';

    if (inBag) {
        const fullTip = _paneFormatBagTooltip(loc);
        const chainParts = [];
        const parent = loc.parent;
        let bagCopyPath = '';
        if (parent && parent.kind === 'mix') {
            if (contextPillHtml) {
                chainParts.push(
                    `<span class="mix-context-wrap">${contextPillHtml}<span class="mix-chain-sep">›</span></span>`
                );
            }
            bagCopyPath = String(parent.rootPath || '');
            const rootName = basenameOfPath(parent.rootPath) || parent.rootPath;
            chainParts.push(
                `<span class="mix-ancestor-wrap"><span class="mix-header-name" data-bag-mix-depth="0" data-tooltip="${escapeHtml(parent.rootPath || fullTip)}">${escapeHtml(rootName)}</span><span class="mix-chain-sep">›</span></span>`
            );
            const pChain = Array.isArray(parent.nestedChain) ? parent.nestedChain : [];
            for (let i = 0; i < pChain.length; i++) {
                const step = pChain[i];
                const stepLabel = step.name || `0x${(step.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
                chainParts.push(
                    `<span class="mix-ancestor-wrap"><span class="mix-header-name" data-bag-mix-depth="${i + 1}" data-tooltip="${escapeHtml(fullTip)}">${escapeHtml(stepLabel)}</span><span class="mix-chain-sep">›</span></span>`
                );
            }
        } else if (parent && parent.kind === 'dir') {
            bagCopyPath = joinDiskPath(parent.path, loc.bagName || '');
            const segs = _paneSplitBreadcrumbs(parent.path);
            for (let i = 0; i < segs.length; i++) {
                chainParts.push(
                    `<span class="mix-ancestor-wrap"><span class="mix-header-name" data-bag-dir-path="${escapeHtml(segs[i].path)}" data-tooltip="${escapeHtml(segs[i].path)}">${escapeHtml(segs[i].label)}</span><span class="mix-chain-sep">›</span></span>`
                );
            }
        }
        const bagCopyTip = bagCopyPath
            ? `${fullTip}\n${t('pane_mix_click_copy_tip')}`
            : fullTip;
        chainParts.push(
            `<span class="mix-header-name is-current" data-copy-path="${escapeHtml(bagCopyPath)}" data-tooltip="${escapeHtml(bagCopyTip)}">${escapeHtml(loc.bagName || '')}</span>`
        );

        const bm = pane.bagMeta;
        const chips = [];
        if (bm) {
            const sndCount = Number(bm.soundCount ?? (pane.entries ? pane.entries.length : 0));
            const pcmCount = Number(bm.pcmCount || 0);
            const imaCount = Number(bm.imaCount || 0);
            const soundsLabel = sndCount === 1
                ? t('bag_sounds_one', { count: sndCount })
                : t('bag_sounds_many', { count: sndCount });
            chips.push(
                `<span class="meta-chip meta-chip-bag" data-tooltip="${escapeHtml(t('tt_bag_sounds_chip', { count: sndCount, pcm: pcmCount, ima: imaCount }))}">${escapeHtml(soundsLabel)}</span>`
            );
            chips.push(
                `<span class="meta-chip meta-chip-lmd" data-tooltip="${escapeHtml(t('tt_bag_codecs_chip', { pcm: pcmCount, ima: imaCount }))}">PCM:${pcmCount} · IMA:${imaCount}</span>`
            );
            if (Number(bm.deadBytes || 0) > 0) {
                const deadStr = formatBytes(bm.deadBytes);
                chips.push(
                    `<span class="meta-chip meta-chip-warn" data-header-act="compact-bag" style="cursor:pointer;" data-tooltip="${escapeHtml(t('tt_bag_dead_bytes', { size: deadStr }))}">⚠ ${escapeHtml(deadStr)}</span>`
                );
            }
        }

        const badgeTip = t('tt_bag_badge', { bag: loc.bagName || '', idx: loc.idxName || '' });
        centerHtml = `
            <div class="pane-location-bar is-mix" data-tooltip="${escapeHtml(fullTip)}">
                <span class="meta-chip meta-chip-bag" data-tooltip="${escapeHtml(badgeTip)}">BAG</span>
                <div class="mix-header-chain">${chainParts.join('')}</div>
                ${chips.length > 0 ? `<div class="mix-meta-chips">${chips.join('')}</div>` : ''}
            </div>
        `;
        rightActionsHtml = (bm && Number(bm.deadBytes || 0) > 0)
            ? `<button type="button" class="pane-icon-btn" data-header-act="compact-bag" aria-label="${escapeHtml(t('bag_btn_compact'))}" data-tooltip="${escapeHtml(t('tt_bag_compact'))}">${ICONS.wrench}</button>`
            : '';
    } else if (inMix) {
        const rootName = basenameOfPath(loc.rootPath) || loc.rootPath;
        const fullTip = _paneFormatMixTooltip(loc);
        const copyPath = String(loc.rootPath || '');
        const copyTip = copyPath
            ? `${fullTip}\n${t('pane_mix_click_copy_tip')}`
            : fullTip;
        const chain = Array.isArray(loc.nestedChain) ? loc.nestedChain : [];
        const chainParts = [];
        if (contextPillHtml) {
            chainParts.push(
                `<span class="mix-context-wrap">${contextPillHtml}<span class="mix-chain-sep">›</span></span>`
            );
        }
        if (chain.length === 0) {
            chainParts.push(
                `<span class="mix-header-name is-current" data-mix-depth="0" data-copy-path="${escapeHtml(copyPath)}" data-tooltip="${escapeHtml(copyTip)}">${escapeHtml(rootName)}</span>`
            );
        } else {
            chainParts.push(
                `<span class="mix-ancestor-wrap"><span class="mix-header-name" data-mix-depth="0" data-tooltip="${escapeHtml(copyPath || rootName)}">${escapeHtml(rootName)}</span><span class="mix-chain-sep">›</span></span>`
            );
            for (let i = 0; i < chain.length; i++) {
                const step = chain[i];
                const stepLabel = step.name || `0x${(step.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
                const isLast = i === chain.length - 1;
                if (isLast) {
                    chainParts.push(
                        `<span class="mix-header-name is-current" data-mix-depth="${i + 1}" data-copy-path="${escapeHtml(copyPath)}" data-tooltip="${escapeHtml(copyTip)}">${escapeHtml(stepLabel)}</span>`
                    );
                } else {
                    chainParts.push(
                        `<span class="mix-ancestor-wrap"><span class="mix-header-name" data-mix-depth="${i + 1}" data-tooltip="${escapeHtml(fullTip)}">${escapeHtml(stepLabel)}</span><span class="mix-chain-sep">›</span></span>`
                    );
                }
            }
        }

        const m = pane.mixMeta;
        const chips = [];
        if (m) {
            if (m.isEncrypted) {
                chips.push(`<span class="meta-chip meta-chip-enc" data-tooltip="${escapeHtml(t('pane_chip_enc_tip'))}">ENC</span>`);
            }
            if (m.hasChecksum) {
                if (m.checksumValid === true) {
                    chips.push(`<span class="meta-chip meta-chip-sha-ok" data-header-act="verify-sha" style="cursor:pointer;" data-tooltip="${escapeHtml(t('pane_chip_sha_ok_tip'))}">SHA-1 ✓</span>`);
                } else if (m.checksumValid === false) {
                    chips.push(`<span class="meta-chip meta-chip-sha-bad" data-header-act="verify-sha" style="cursor:pointer;" data-tooltip="${escapeHtml(t('pane_chip_sha_bad_tip'))}">SHA-1 ✗</span>`);
                } else {
                    chips.push(`<span class="meta-chip meta-chip-sha" data-header-act="verify-sha" style="cursor:pointer;" data-tooltip="${escapeHtml(t('pane_chip_sha_tip'))}">SHA-1</span>`);
                }
            }
            if (Array.isArray(m.warnings) && m.warnings.length > 0) {
                chips.push(`<span class="meta-chip meta-chip-warn" data-tooltip="${escapeHtml(m.warnings.join('\n'))}">⚠ ${m.warnings.length}</span>`);
            }
        }

        centerHtml = `
            <div class="pane-location-bar is-mix" data-tooltip="${escapeHtml(fullTip)}">
                <span class="mix-badge">MIX</span>
                <div class="mix-header-chain">${chainParts.join('')}</div>
                ${chips.length > 0 ? `<div class="mix-meta-chips">${chips.join('')}</div>` : ''}
            </div>
        `;
        rightActionsHtml = '';
    } else {
        const dirPath = loc ? loc.path : '';
        const drives = Array.isArray(state.drives) ? state.drives.filter(Boolean) : [];
        const showDriveSelect = drives.length > 1 || (drives.length === 1 && /^[a-zA-Z]:/.test(drives[0]));
        const normDir = String(dirPath || '').replace(/\\/g, '/').replace(/\/+$/, '') || (String(dirPath || '').startsWith('/') ? '/' : '');
        let currentDrive = '';
        let bestMatchLen = -1;
        for (const d of drives) {
            if (/^[a-zA-Z]:/.test(d)) {
                const winMatch = String(dirPath || '').match(/^([a-zA-Z]:)/);
                if (winMatch && d.slice(0, 2).toUpperCase() === winMatch[1].toUpperCase()) {
                    currentDrive = d;
                    bestMatchLen = d.length;
                    break;
                }
            } else {
                const normRoot = d === '/' ? '/' : d.replace(/\/+$/, '');
                const matches = normRoot === '/'
                    ? normDir.startsWith('/')
                    : (normDir === normRoot || normDir.startsWith(`${normRoot}/`));
                if (matches && normRoot.length > bestMatchLen) {
                    currentDrive = d;
                    bestMatchLen = normRoot.length;
                }
            }
        }
        const defaultNorm = String(state.defaultDir || '').replace(/\/+$/, '');
        const posixBaseCounts = new Map();
        for (const d of drives) {
            if (d === '/' || /^[a-zA-Z]:/.test(d)) continue;
            const trimmed = d.replace(/\/+$/, '');
            const base = trimmed.split('/').pop() || '/';
            posixBaseCounts.set(base, (posixBaseCounts.get(base) || 0) + 1);
        }
        const formatDriveLabel = (d) => {
            if (/^[a-zA-Z]:/.test(d)) return d.replace(/[\\/]+$/, '');
            if (d === '/') return '/';
            const trimmed = d.replace(/\/+$/, '');
            if (defaultNorm && trimmed === defaultNorm) return '~';
            const parts = trimmed.split('/').filter(Boolean);
            const base = parts[parts.length - 1] || '/';
            if ((posixBaseCounts.get(base) || 0) > 1 && parts.length >= 2) {
                return `${parts[parts.length - 2]}/${base}`;
            }
            return base;
        };
        const drivesHtml = showDriveSelect
            ? `<select class="pane-drive-select" data-header-act="drive-select" data-tooltip="${escapeHtml(t('pane_drive_select_tip'))}">
                ${drives.map((d) => {
                    const sel = d === currentDrive ? 'selected' : '';
                    return `<option value="${escapeHtml(d)}" title="${escapeHtml(d)}" ${sel}>${escapeHtml(formatDriveLabel(d))}</option>`;
                }).join('')}
               </select>`
            : '';

        const segs = _paneSplitBreadcrumbs(dirPath);
        const crumbParts = [];
        for (let i = 0; i < segs.length; i++) {
            if (i > 0) crumbParts.push('<span class="breadcrumb-sep">›</span>');
            const isLast = i === segs.length - 1;
            crumbParts.push(
                `<button type="button" class="breadcrumb-seg ${isLast ? 'current' : ''}" data-crumb-path="${escapeHtml(segs[i].path)}">${escapeHtml(segs[i].label)}</button>`
            );
        }

        centerHtml = `
            ${drivesHtml}
            <div class="pane-location-bar" data-role="locationBar" data-tooltip="${escapeHtml(dirPath)}">
                <div class="pane-breadcrumbs" data-role="breadcrumbs">${crumbParts.join('')}</div>
            </div>
        `;
        rightActionsHtml = '';
    }

    headerEl.innerHTML = `
        <div class="pane-nav-group">
            <button type="button" class="pane-icon-btn" data-header-act="back" ${canBack ? '' : 'disabled'} data-tooltip="${escapeHtml(t('pane_btn_back_tip'))}">${ICONS.arrowLeft}</button>
            <button type="button" class="pane-icon-btn" data-header-act="forward" ${canForward ? '' : 'disabled'} data-tooltip="${escapeHtml(t('pane_btn_forward_tip'))}">${ICONS.arrowRight}</button>
            <button type="button" class="pane-icon-btn" data-header-act="up" ${canUp ? '' : 'disabled'} data-tooltip="${escapeHtml(t('pane_btn_up_tip'))}">${ICONS.arrowUp}</button>
        </div>
        ${centerHtml}
        ${rightActionsHtml ? `<div class="pane-nav-group">${rightActionsHtml}</div>` : ''}
    `;

    // Bind navigation & actions
    headerEl.querySelectorAll('[data-header-act]').forEach((el) => {
        const act = el.getAttribute('data-header-act');
        if (act === 'drive-select') {
            el.addEventListener('change', () => {
                const chosen = el.value;
                if (chosen) {
                    loadPaneLocation(pane, { kind: 'dir', path: chosen }, { pushHistory: true });
                }
            });
            return;
        }
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            if (act === 'back') navigatePaneBack(pane);
            else if (act === 'forward') navigatePaneForward(pane);
            else if (act === 'up') navigatePaneUp(pane);
            else if (act === 'verify-sha') verifyActiveMixChecksum(pane);
            else if (act === 'compact-bag') compactBagInPane(pane);
        });
    });

    // Disk breadcrumb clicks & inline path editing
    if (!inMix && !inBag) {
        headerEl.querySelectorAll('.breadcrumb-seg').forEach((segBtn) => {
            segBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                _paneActivateForTab(pane, tab);
                const targetPath = segBtn.getAttribute('data-crumb-path');
                if (targetPath && (!pane.location || normalizePathKey(targetPath) !== normalizePathKey(pane.location.path))) {
                    loadPaneLocation(pane, { kind: 'dir', path: targetPath }, { pushHistory: true });
                }
            });
        });

        const locBar = headerEl.querySelector('[data-role="locationBar"]');
        if (locBar) {
            locBar.addEventListener('click', (e) => {
                if (e.target.closest('.breadcrumb-seg') || e.target.closest('.profile-context-pill') || e.target.closest('input')) {
                    return;
                }
                _paneActivateForTab(pane, tab);
                _paneStartInlinePathEdit(pane, headerEl, tab);
            });
            locBar.addEventListener('dblclick', (e) => {
                if (e.target.closest('.profile-context-pill') || e.target.closest('input')) {
                    return;
                }
                e.stopPropagation();
                _paneActivateForTab(pane, tab);
                _paneStartInlinePathEdit(pane, headerEl, tab);
            });
        }

        // Scroll breadcrumbs to show deepest segment
        const bcEl = headerEl.querySelector('[data-role="breadcrumbs"]');
        if (bcEl) {
            requestAnimationFrame(() => {
                bcEl.scrollLeft = bcEl.scrollWidth;
            });
        }
    } else if (inBag) {
        headerEl.querySelectorAll('[data-bag-dir-path]').forEach((segEl) => {
            segEl.addEventListener('click', (e) => {
                e.stopPropagation();
                _paneActivateForTab(pane, tab);
                const targetPath = segEl.getAttribute('data-bag-dir-path');
                if (targetPath) {
                    loadPaneLocation(pane, { kind: 'dir', path: targetPath }, { pushHistory: true });
                }
            });
        });
        headerEl.querySelectorAll('[data-bag-mix-depth]').forEach((stepEl) => {
            stepEl.addEventListener('click', (e) => {
                e.stopPropagation();
                _paneActivateForTab(pane, tab);
                if (!loc || !loc.parent || loc.parent.kind !== 'mix') return;
                const depth = Number(stepEl.getAttribute('data-bag-mix-depth'));
                const pChain = Array.isArray(loc.parent.nestedChain) ? loc.parent.nestedChain : [];
                loadPaneLocation(
                    pane,
                    {
                        kind: 'mix',
                        rootPath: loc.parent.rootPath,
                        nestedChain: pChain.slice(0, depth)
                    },
                    { pushHistory: true }
                );
            });
        });
        headerEl.querySelectorAll('[data-copy-path]').forEach((copyEl) => {
            copyEl.addEventListener('click', async (e) => {
                e.stopPropagation();
                _paneActivateForTab(pane, tab);
                const copyPath = copyEl.getAttribute('data-copy-path') || '';
                if (!copyPath) return;
                const ok = await _paneCopyTextToClipboard(copyPath);
                if (ok) {
                    showNotification(t('pane_path_copied', { path: copyPath }), 'success', 2600);
                }
            });
        });
    } else {
        // Click ancestor steps in nested MIX chain to navigate back up; click current MIX name to copy full path
        headerEl.querySelectorAll('.mix-header-name').forEach((stepEl) => {
            stepEl.addEventListener('click', async (e) => {
                e.stopPropagation();
                _paneActivateForTab(pane, tab);
                const depth = Number(stepEl.getAttribute('data-mix-depth'));
                const currentDepth = Array.isArray(loc.nestedChain) ? loc.nestedChain.length : 0;
                if (depth < currentDepth) {
                    loadPaneLocation(
                        pane,
                        {
                            kind: 'mix',
                            rootPath: loc.rootPath,
                            nestedChain: loc.nestedChain.slice(0, depth)
                        },
                        { pushHistory: true }
                    );
                } else {
                    const copyPath = stepEl.getAttribute('data-copy-path') || String(loc.rootPath || '');
                    if (!copyPath) return;
                    const ok = await _paneCopyTextToClipboard(copyPath);
                    if (ok) {
                        showNotification(t('pane_path_copied', { path: copyPath }), 'success', 2600);
                    }
                }
            });
        });
    }

    if (inMix || inBag) {
        _paneBindMixContextCollapse(headerEl);
    }

    refreshTooltips(headerEl);
}

function _paneStartInlinePathEdit(pane, headerEl, tab) {
    const locBar = headerEl.querySelector('[data-role="locationBar"]');
    if (!locBar || locBar.querySelector('.pane-path-input')) return;
    const currentPath = (pane.location && pane.location.path) ? pane.location.path : '';

    locBar.innerHTML = `<input type="text" class="pane-path-input" value="${escapeHtml(currentPath)}" autocomplete="off" spellcheck="false">`;
    const input = locBar.querySelector('.pane-path-input');
    if (!input) return;

    let committed = false;
    const restore = () => {
        if (!committed) {
            _panePopulateHeader(pane, headerEl, tab);
        }
    };

    const commit = async () => {
        if (committed) return;
        const raw = input.value.trim();
        if (!raw || normalizePathKey(raw) === normalizePathKey(currentPath)) {
            restore();
            return;
        }
        committed = true;
        try {
            const info = await api.inspect_path({ path: raw });
            if (!info || !info.exists) {
                showNotification(t('pane_path_not_exist', { path: raw }), 'warning', 3500);
                committed = false;
                _panePopulateHeader(pane, headerEl, tab);
                return;
            }
            if (info.isMix) {
                await loadPaneLocation(pane, { kind: 'mix', rootPath: info.canonicalPath, nestedChain: [] }, { pushHistory: true });
            } else if (info.isDir) {
                await loadPaneLocation(pane, { kind: 'dir', path: info.canonicalPath }, { pushHistory: true });
            } else if (/\.(bag|idx)$/i.test(info.canonicalPath || raw)) {
                const parentDir = dirnameOfPath(info.canonicalPath);
                const fileName = basenameOfPath(info.canonicalPath);
                const summary = await api.inspectBagSummary({
                    parent: { kind: 'dir', path: parentDir },
                    fileName
                });
                await loadPaneLocation(
                    pane,
                    {
                        kind: 'bag',
                        parent: { kind: 'dir', path: parentDir },
                        bagName: (summary && summary.bagName) ? summary.bagName : fileName.replace(/\.idx$/i, '.bag'),
                        idxName: (summary && summary.idxName) ? summary.idxName : fileName.replace(/\.bag$/i, '.idx')
                    },
                    { pushHistory: true }
                );
            } else {
                showNotification(t('pane_path_not_dir_or_mix'), 'warning', 3500);
                committed = false;
                _panePopulateHeader(pane, headerEl, tab);
            }
        } catch (err) {
            showNotification(err && err.message ? err.message : t('pane_path_open_error'), 'error', 4000);
            committed = false;
            _panePopulateHeader(pane, headerEl, tab);
        }
    };

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            commit();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            restore();
        }
    });
    input.addEventListener('blur', restore);

    input.focus();
    input.select();
}

export function renderPaneHeaderOnly(pane) {
    const paneEl = getPaneDomElement(pane.id);
    if (!paneEl) return;
    const headerEl = paneEl.querySelector('.pane-header');
    const tab = getActiveTab();
    if (headerEl) {
        _panePopulateHeader(pane, headerEl, tab);
    }
}

export function startPanePathEdit(pane) {
    if (!pane || !pane.location || isMixLocation(pane.location) || isBagLocation(pane.location)) {
        return false;
    }
    const paneEl = getPaneDomElement(pane.id);
    if (!paneEl) return false;
    const headerEl = paneEl.querySelector('.pane-header');
    if (!headerEl) return false;
    _paneStartInlinePathEdit(pane, headerEl, getActiveTab());
    return true;
}

/* ==========================================================================
   STALE BANNER
   ========================================================================== */

function _paneSyncStaleBanner(pane, paneEl) {
    if (!paneEl) return;
    const existing = paneEl.querySelector('.pane-stale-banner');
    if (!pane.isStale) {
        if (existing) existing.remove();
        return;
    }
    if (existing) return;

    const banner = document.createElement('div');
    banner.className = 'pane-stale-banner';
    banner.innerHTML = `
        <div class="pane-stale-text">
            <span class="pane-stale-icon">↻</span>
            <span>${escapeHtml(t('pane_stale_msg'))}</span>
        </div>
        <button type="button" class="btn-stale-reload" data-tooltip="${escapeHtml(t('pane_stale_reload_tip'))}">${escapeHtml(t('pane_stale_reload_btn'))}</button>
    `;
    banner.querySelector('.btn-stale-reload').addEventListener('click', (e) => {
        e.stopPropagation();
        reloadPane(pane);
    });

    const headerEl = paneEl.querySelector('.pane-header');
    if (headerEl && headerEl.nextSibling) {
        paneEl.insertBefore(banner, headerEl.nextSibling);
    } else if (headerEl) {
        headerEl.after(banner);
    } else {
        paneEl.prepend(banner);
    }
    refreshTooltips(banner);
}

/* ==========================================================================
   MIX STRUCTURAL ANOMALY BANNER
   ========================================================================== */

function _paneSyncAnomalyBanner(pane, paneEl) {
    if (!paneEl) return;
    const existing = paneEl.querySelector('.pane-anomaly-banner');
    const hasAnomalies = !!(
        isMixLocation(pane.location) &&
        pane.mixMeta &&
        pane.mixMeta.hasStructuralAnomalies
    );

    if (!hasAnomalies) {
        if (existing) existing.remove();
        return;
    }

    const summary = pane.mixMeta.anomalySummary || t('pane_anomaly_default');
    const recovered = Number(pane.mixMeta.recoveredLmdNamesCount || 0);
    const fullMsg = recovered > 0
        ? (recovered === 1
            ? t('pane_anomaly_rescued_one', { summary })
            : t('pane_anomaly_rescued_many', { summary, count: recovered }))
        : summary;

    if (existing) existing.remove();

    const banner = document.createElement('div');
    banner.className = 'pane-anomaly-banner';
    banner.innerHTML = `
        <div class="pane-anomaly-text" data-tooltip="${escapeHtml(fullMsg)}">
            <span class="pane-anomaly-icon">${ICONS.warning}</span>
            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(fullMsg)}</span>
        </div>
        <button type="button" class="btn-anomaly-repair" data-tooltip="${escapeHtml(t('pane_anomaly_repair_tip'))}">${escapeHtml(t('pane_anomaly_repair_btn'))}</button>
    `;
    const btn = banner.querySelector('.btn-anomaly-repair');
    if (btn) {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openMixRepairFlow(pane);
        });
    }

    const anchor = paneEl.querySelector('.pane-stale-banner') || paneEl.querySelector('.pane-header');
    if (anchor && anchor.nextSibling) {
        paneEl.insertBefore(banner, anchor.nextSibling);
    } else if (anchor) {
        anchor.after(banner);
    } else {
        paneEl.prepend(banner);
    }
    refreshTooltips(banner);
}

/* ==========================================================================
   TABLE & ROWS RENDERING
   ========================================================================== */

function _paneGetColumns(pane) {
    const inBag = isBagLocation(pane.location);
    const inMix = isMixLocation(pane.location);
    const available = {
        name: { id: 'name', label: t('pane_col_name'), cls: 'col-name' },
        size: { id: 'size', label: t('pane_col_size'), cls: 'col-size' }
    };
    if (isTypeColumnVisible(pane.location)) {
        available.type = { id: 'type', label: t('pane_col_type'), cls: 'col-type' };
    }
    if (inMix && state.prefs.showIdHex !== false) {
        available.id = { id: 'id', label: t('pane_col_id'), cls: 'col-id' };
    }
    if ((inMix || inBag) && state.prefs.showOffset) {
        available.offset = { id: 'offset', label: t('pane_col_offset'), cls: 'col-offset' };
    }
    if (!inMix && !inBag) {
        available.modified = { id: 'modified', label: t('pane_col_modified'), cls: 'col-modified' };
    }

    const order = normalizeColumnOrder(state.prefs.columnOrder);
    const cols = [];
    for (let i = 0; i < order.length; i++) {
        const def = available[order[i]];
        if (def) cols.push(def);
    }
    return cols;
}

function _paneOpenColumnHeaderMenu(x, y, pane = null) {
    const loc = pane ? pane.location : null;
    const viewKind = getPaneViewKind(loc);
    const typeVisible = isTypeColumnVisible(loc);
    const typeLabelKey = viewKind === 'bag'
        ? 'col_ctx_show_type_bag'
        : (viewKind === 'mapPack'
            ? 'col_ctx_show_type_mappack'
            : (viewKind === 'mix' ? 'col_ctx_show_type_mix' : 'col_ctx_show_type_disk'));
    const items = [
        {
            label: t(typeLabelKey),
            icon: typeVisible ? 'check' : null,
            onClick: () => {
                setTypeColumnVisible(viewKind, !typeVisible);
                savePersistedState();
                refreshActivePanesDom();
                updateToolbarState();
            }
        },
        {
            label: t('col_ctx_show_id'),
            icon: state.prefs.showIdHex !== false ? 'check' : null,
            onClick: () => {
                state.prefs.showIdHex = state.prefs.showIdHex === false;
                savePersistedState();
                refreshActivePanesDom();
                updateToolbarState();
            }
        },
        {
            label: t('col_ctx_show_offset'),
            icon: state.prefs.showOffset ? 'check' : null,
            onClick: () => {
                state.prefs.showOffset = !state.prefs.showOffset;
                savePersistedState();
                refreshActivePanesDom();
                updateToolbarState();
            }
        },
        {
            label: t('col_ctx_show_checkboxes'),
            icon: state.prefs.showCheckboxes ? 'check' : null,
            onClick: () => {
                state.prefs.showCheckboxes = !state.prefs.showCheckboxes;
                savePersistedState();
                refreshActivePanesDom();
                updateToolbarState();
            }
        },
        { type: 'separator' },
        {
            label: t('col_ctx_reset_order'),
            icon: 'refresh',
            onClick: () => {
                state.prefs.columnOrder = DEFAULT_COLUMN_ORDER.slice();
                savePersistedState();
                refreshActivePanesDom();
                showNotification(t('col_order_reset_toast'), 'info', 2400);
            }
        }
    ];
    showContextMenu(x, y, items);
}

function _paneStartColumnHeaderDrag(downEv, th, colId, theadRow) {
    const startX = downEv.clientX;
    const startY = downEv.clientY;
    let started = false;
    let targetColId = null;
    let placeAfter = false;

    const clearIndicators = () => {
        if (!theadRow) return;
        theadRow.querySelectorAll('th').forEach((el) => {
            el.classList.remove('col-drop-before', 'col-drop-after');
        });
        targetColId = null;
    };

    const cleanup = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('blur', onCancel);
        th.classList.remove('col-dragging');
        clearIndicators();
        document.body.style.userSelect = '';
    };

    const onCancel = () => {
        started = false;
        cleanup();
    };

    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
        }
    };

    const onMove = (ev) => {
        if (!started) {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
            started = true;
            th.classList.add('col-dragging');
            document.body.style.userSelect = 'none';
        }
        clearIndicators();
        const ths = Array.from(theadRow.querySelectorAll('th[data-sort-col]'));
        for (let i = 0; i < ths.length; i++) {
            const cand = ths[i];
            const rect = cand.getBoundingClientRect();
            if (ev.clientX >= rect.left && ev.clientX <= rect.right) {
                const candId = cand.getAttribute('data-sort-col');
                if (candId && candId !== colId) {
                    targetColId = candId;
                    placeAfter = ev.clientX > (rect.left + rect.width / 2);
                    cand.classList.add(placeAfter ? 'col-drop-after' : 'col-drop-before');
                }
                break;
            }
        }
    };

    const onUp = () => {
        const wasDragged = started;
        const dropId = targetColId;
        const after = placeAfter;
        cleanup();
        if (!wasDragged) return;

        // Prevent the click event from toggling sort order after drag release
        const blockClick = (ce) => {
            ce.preventDefault();
            ce.stopPropagation();
        };
        window.addEventListener('click', blockClick, true);
        setTimeout(() => window.removeEventListener('click', blockClick, true), 0);

        if (dropId && dropId !== colId) {
            const order = normalizeColumnOrder(state.prefs.columnOrder);
            const fromIdx = order.indexOf(colId);
            if (fromIdx >= 0) {
                order.splice(fromIdx, 1);
                const targetIdx = order.indexOf(dropId);
                if (targetIdx >= 0) {
                    order.splice(after ? targetIdx + 1 : targetIdx, 0, colId);
                    state.prefs.columnOrder = order;
                    savePersistedState();
                    refreshActivePanesDom();
                }
            }
        }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onCancel);
}

function _paneRenderTableArea(pane, paneEl, tab) {
    const wrap = paneEl.querySelector('.file-table-wrap');
    if (!wrap) return;

    const prevScroll = pane.scrollTop || 0;

    if (pane.loading && (!pane.entries || pane.entries.length === 0)) {
        wrap.innerHTML = `
            <div class="pane-loading-state">
                <div class="pane-empty-icon">${ICONS.refresh}</div>
                <div class="pane-empty-title">${escapeHtml(t('pane_loading'))}</div>
            </div>
        `;
        _paneUpdateFilterCount(pane, paneEl, 0, 0);
        return;
    }

    if (pane.error) {
        wrap.innerHTML = `
            <div class="pane-error-state">
                <div class="pane-empty-icon">${ICONS.warning}</div>
                <div class="pane-empty-title">${escapeHtml(t('pane_error_title'))}</div>
                <div class="pane-empty-sub">${escapeHtml(pane.error)}</div>
                <div style="display:flex; gap:8px; margin-top:6px;">
                    ${pane.parentLocation ? `<button type="button" class="btn btn-sm" data-err-act="up">${escapeHtml(t('pane_btn_up_level'))}</button>` : ''}
                    <button type="button" class="btn btn-sm btn-accent" data-err-act="retry">${escapeHtml(t('pane_btn_retry'))}</button>
                </div>
            </div>
        `;
        const btnRetry = wrap.querySelector('[data-err-act="retry"]');
        if (btnRetry) btnRetry.addEventListener('click', () => reloadPane(pane));
        const btnUp = wrap.querySelector('[data-err-act="up"]');
        if (btnUp) btnUp.addEventListener('click', () => navigatePaneUp(pane));
        _paneUpdateFilterCount(pane, paneEl, 0, 0);
        return;
    }

    const cols = _paneGetColumns(pane);
    const showChecks = Boolean(state.prefs && state.prefs.showCheckboxes);
    const checkColHtml = showChecks ? '<col class="col-check">' : '';
    const checkThHtml = showChecks
        ? `<th class="col-check" data-tooltip="${escapeHtml(t('tt_pane_check_all'))}"><input type="checkbox" class="pane-check-all" tabindex="-1" aria-label="${escapeHtml(t('aria_pane_check_all'))}"></th>`
        : '';
    const colgroupHtml = checkColHtml + cols.map((c) => `<col class="${c.cls}">`).join('');
    const colDragTip = escapeHtml(t('tt_col_header_drag'));
    const theadHtml = checkThHtml + cols
        .map((c) => {
            const isSorted = pane.sortBy === c.id;
            const arrow = isSorted ? `<span class="sort-indicator">${pane.sortDir === 'desc' ? '▼' : '▲'}</span>` : '';
            return `<th class="${c.cls} col-draggable ${isSorted ? 'sorted' : ''}" data-sort-col="${c.id}" data-tooltip="${colDragTip}">${escapeHtml(c.label)}${arrow}</th>`;
        })
        .join('');

    wrap.innerHTML = `
        <table class="file-table">
            <colgroup>${colgroupHtml}</colgroup>
            <thead><tr>${theadHtml}</tr></thead>
            <tbody></tbody>
        </table>
    `;

    const theadRow = wrap.querySelector('thead tr');
    const checkAllTh = wrap.querySelector('thead th.col-check');
    if (checkAllTh) {
        const checkAllInput = checkAllTh.querySelector('.pane-check-all');
        checkAllTh.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            _paneOpenColumnHeaderMenu(e.clientX, e.clientY, pane);
        });
        checkAllTh.addEventListener('click', (e) => {
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            const vis = _paneGetSortedFilteredEntries(pane);
            const allSelected = vis.length > 0 && vis.every((ent) => pane.selectedKeys.has(getPaneEntryKey(ent)));
            if (allSelected) {
                deselectAllInPane(pane);
            } else {
                selectAllInPane(pane);
            }
            if (checkAllInput) checkAllInput.blur();
        });
    }
    wrap.querySelectorAll('thead th[data-sort-col]').forEach((th) => {
        const colId = th.getAttribute('data-sort-col');
        th.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || !colId || !theadRow) return;
            _paneStartColumnHeaderDrag(e, th, colId, theadRow);
        });
        th.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            _paneOpenColumnHeaderMenu(e.clientX, e.clientY, pane);
        });
        th.addEventListener('click', (e) => {
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            if (pane.sortBy === colId) {
                pane.sortDir = pane.sortDir === 'asc' ? 'desc' : 'asc';
            } else {
                pane.sortBy = colId;
                pane.sortDir = 'asc';
            }
            _paneRenderTableArea(pane, paneEl, tab);
        });
    });

    if (theadRow) {
        refreshTooltips(theadRow);
    }

    _paneRenderTableRows(pane, paneEl, tab);
    wrap.scrollTop = prevScroll;
}

function _paneRenderTableRows(pane, paneEl, tab) {
    const tbody = paneEl.querySelector('.file-table tbody');
    const wrap = paneEl.querySelector('.file-table-wrap');
    if (!tbody || !wrap) return;

    const totalCount = Array.isArray(pane.entries) ? pane.entries.length : 0;
    const entries = _paneGetSortedFilteredEntries(pane);
    const cols = _paneGetColumns(pane);
    const showChecks = Boolean(state.prefs && state.prefs.showCheckboxes);
    const inMix = isMixLocation(pane.location);
    const inBag = isBagLocation(pane.location);

    _paneUpdateFilterCount(pane, paneEl, entries.length, totalCount);

    const rowsHtml = [];

    // Pinned parent ".." row whenever parentLocation exists (follows column order cleanly)
    if (pane.parentLocation) {
        const parentCheckCell = showChecks ? '<td class="col-check"></td>' : '';
        const parentCells = parentCheckCell + cols.map((c) => {
            if (c.id === 'name') {
                return `
                    <td class="col-name">
                        <div class="file-name-cell">
                            <span class="file-row-icon">${ICONS.arrowUp}</span>
                            <span class="file-name-text">..</span>
                        </div>
                    </td>
                `;
            }
            return `<td class="${c.cls}"></td>`;
        }).join('');
        rowsHtml.push(`
            <tr class="file-row row-parent" data-is-parent="1">
                ${parentCells}
            </tr>
        `);
    }

    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const key = getPaneEntryKey(e);
        const isSel = pane.selectedKeys.has(key);
        const isFocused = pane.focusedKey === key;
        const isCut = _paneIsRowCutPending(pane, e);
        const isUnknown = inMix && e.nameKnown === false;

        const isBagItem = !inBag && isBagFileEntry(e);
        const entryIdU32 = (e.id !== null && e.id !== undefined) ? (Number(e.id) >>> 0) : null;
        const isLmd = inMix && (
            String(e.name || '').toLowerCase() === 'local mix database.dat' ||
            entryIdU32 === 0x366E051F ||
            entryIdU32 === 0x54C2D545
        );
        const rowClasses = ['file-row'];
        if (e.isDir) rowClasses.push('row-dir');
        else if (e.isMix || isBagItem) rowClasses.push('row-mix');
        if (isLmd) rowClasses.push('is-lmd-row');
        if (isUnknown) rowClasses.push('row-unknown-id');
        if (isSel) rowClasses.push('selected');
        if (isFocused) rowClasses.push('focused');
        if (isCut) rowClasses.push('cut-pending');

        const viewerIconKey = (!e.isDir && !e.isMix) ? getViewerRowIconKey(e, pane) : null;
        const iconSvg = e.isDir
            ? ICONS.folder
            : (e.isMix ? ICONS.mix : ((viewerIconKey && ICONS[viewerIconKey]) || ICONS.file));
        const typeLabel = e.isDir ? 'DIR' : (e.isMix ? 'MIX' : (isLmd ? 'LMD' : (e.fileType || 'BIN')));
        const typeCls = e.isDir ? 'type-dir' : ((e.isMix || isBagItem) ? 'type-mix' : (isLmd ? 'type-lmd' : ''));
        const sizeTxt = e.isDir ? '—' : formatBytes(e.size);
        const lmdTipAttr = isLmd ? ` data-tooltip="${escapeHtml(t('pane_chip_lmd_tip'))}"` : '';

        const cells = [];
        if (showChecks) {
            cells.push(
                `<td class="col-check"><input type="checkbox" class="pane-row-check" tabindex="-1"${isSel ? ' checked' : ''} aria-label="${escapeHtml(e.name)}"></td>`
            );
        }
        for (let c = 0; c < cols.length; c++) {
            const colId = cols[c].id;
            if (colId === 'name') {
                cells.push(`
                    <td class="col-name">
                        <div class="file-name-cell"${lmdTipAttr}>
                            <span class="file-row-icon">${iconSvg}</span>
                            <span class="file-name-text">${escapeHtml(e.name)}</span>
                        </div>
                    </td>
                `);
            } else if (colId === 'type') {
                if (inBag && e.bagEntryInfo) {
                    const bi = e.bagEntryInfo;
                    const codecTag = bi.isImaAdpcm ? 'IMA' : 'PCM';
                    const khz = bi.sampleRate ? `${(bi.sampleRate / 1000).toFixed(bi.sampleRate % 1000 === 0 ? 0 : 1)}k` : '';
                    const ch = bi.channels === 2 ? '2ch' : '1ch';
                    const dur = bi.durationMs ? `${(bi.durationMs / 1000).toFixed(1)}s` : '';
                    const subTip = [codecTag, bi.sampleRate ? `${bi.sampleRate} Hz` : '', ch, dur].filter(Boolean).join(' · ');
                    cells.push(
                        `<td class="col-type"><span class="file-type-pill" data-tooltip="${escapeHtml(subTip)}">${escapeHtml(`${codecTag}${khz ? ` ${khz}` : ''}`)}</span></td>`
                    );
                } else {
                    cells.push(`<td class="col-type"><span class="file-type-pill ${typeCls}"${lmdTipAttr}>${escapeHtml(typeLabel)}</span></td>`);
                }
            } else if (colId === 'size') {
                cells.push(`<td class="col-size">${escapeHtml(sizeTxt)}</td>`);
            } else if (colId === 'id') {
                cells.push(`<td class="col-id">${escapeHtml(e.idHex || '')}</td>`);
            } else if (colId === 'offset') {
                const offTxt = (e.offset !== null && e.offset !== undefined)
                    ? `0x${Number(e.offset).toString(16).toUpperCase().padStart(8, '0')}`
                    : '';
                cells.push(`<td class="col-offset">${escapeHtml(offTxt)}</td>`);
            } else if (colId === 'modified') {
                cells.push(`<td class="col-modified">${escapeHtml(formatDate(e.modifiedMs))}</td>`);
            }
        }

        const isDropContainer = e.isDir || e.isMix || isBagItem;
        rowsHtml.push(`
            <tr class="${rowClasses.join(' ')}"
                data-entry-key="${escapeHtml(key)}"
                data-entry-idx="${i}"
                ${isDropContainer ? 'data-drop-container="1"' : ''}${lmdTipAttr}>
                ${cells.join('')}
            </tr>
        `);
    }

    tbody.innerHTML = rowsHtml.join('');

    // Empty notice below pinned ".." row if no entries match
    const oldEmpty = wrap.querySelector('.pane-empty-state');
    if (oldEmpty) oldEmpty.remove();
    if (entries.length === 0) {
        const emptyEl = document.createElement('div');
        emptyEl.className = 'pane-empty-state';
        const hasFilter = !!(pane.filter && pane.filter.trim());
        emptyEl.innerHTML = `
            <div class="pane-empty-icon">${hasFilter ? ICONS.filter : (inBag ? ICONS.bag : (inMix ? ICONS.mix : ICONS.folder))}</div>
            <div class="pane-empty-title">${escapeHtml(hasFilter ? t('pane_empty_filter_title') : (inBag ? t('bag_empty_title') : (inMix ? t('pane_empty_mix_title') : t('pane_empty_dir_title'))))}</div>
            <div class="pane-empty-sub">${escapeHtml(hasFilter ? t('pane_empty_filter_sub') : (inBag ? t('bag_empty_sub') : t('pane_empty_sub')))}</div>
        `;
        wrap.appendChild(emptyEl);
    }

    // Bind row interactions
    const entryByKey = new Map();
    for (let i = 0; i < entries.length; i++) {
        entryByKey.set(getPaneEntryKey(entries[i]), entries[i]);
    }

    const parentRow = tbody.querySelector('tr[data-is-parent="1"]');
    if (parentRow) {
        parentRow.addEventListener('click', () => {
            _paneActivateForTab(pane, tab);
            pane.selectedKeys.clear();
            pane.focusedKey = null;
            _paneSyncRowSelectionClasses(pane, paneEl);
            updateStatusBar();
            updateToolbarState();
            renderInspectorSlot(pane);
        });
        parentRow.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            navigatePaneUp(pane);
        });
    }

    tbody.querySelectorAll('tr[data-entry-key]').forEach((row) => {
        const key = row.getAttribute('data-entry-key');
        const entry = entryByKey.get(key);
        if (!entry) return;

        const checkCell = row.querySelector('td.col-check');
        if (checkCell) {
            checkCell.addEventListener('pointerdown', (e) => {
                e.stopPropagation();
            });
            checkCell.addEventListener('dblclick', (e) => {
                e.stopPropagation();
            });
            checkCell.addEventListener('click', (e) => {
                e.stopPropagation();
                _paneActivateForTab(pane, tab);
                const visibleNow = _paneGetSortedFilteredEntries(pane);
                if (e.shiftKey && pane.lastClickedKey) {
                    _paneHandleRowClick(pane, paneEl, visibleNow, entry, { ctrlKey: true, shiftKey: true });
                } else {
                    if (pane.selectedKeys.has(key)) {
                        pane.selectedKeys.delete(key);
                    } else {
                        pane.selectedKeys.add(key);
                    }
                    pane.lastClickedKey = key;
                    pane.focusedKey = key;
                    _paneSyncRowSelectionClasses(pane, paneEl);
                    updateStatusBar();
                    updateToolbarState();
                    renderInspectorSlot(pane);
                }
            });
        }

        row.addEventListener('click', (e) => {
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            _paneHandleRowClick(pane, paneEl, _paneGetSortedFilteredEntries(pane), entry, e);
        });

        row.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            openPaneEntry(pane, entry, false);
        });

        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            _paneActivateForTab(pane, tab);

            // Preserve multi-selection if right-clicking an already selected row;
            // auto-select only the clicked row if it was unselected.
            if (!pane.selectedKeys.has(key)) {
                pane.selectedKeys.clear();
                pane.selectedKeys.add(key);
                pane.lastClickedKey = key;
                pane.focusedKey = key;
                _paneSyncRowSelectionClasses(pane, paneEl);
                updateStatusBar();
                updateToolbarState();
                renderInspectorSlot(pane);
            }
            _paneOpenRowContextMenu(pane, e.clientX, e.clientY);
        });

        // Pointer-based internal drag source (left drag transfers, right drag opens Copy/Move/Duplicate menu)
        row.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 && e.button !== 2) return;
            _paneStartRowPointerDrag(e, pane, paneEl, tab, key, entry);
        });
    });

    _paneSyncHeaderCheckbox(pane, paneEl);
    refreshTooltips(tbody);
}

function _paneCreateDragGhost(iconSvg, labelText, count = 1) {
    const ghost = document.createElement('div');
    ghost.className = 'ame-drag-ghost';
    const badgeHtml = count > 1 ? `<span class="drag-ghost-badge">${count}</span>` : '';
    ghost.innerHTML = `<span class="drag-ghost-icon">${iconSvg}</span><span>${escapeHtml(labelText)}</span>${badgeHtml}<span class="drag-ghost-action" data-drag-action hidden></span>`;
    document.body.appendChild(ghost);
    return ghost;
}

function _panePositionDragGhost(ghost, clientX, clientY) {
    if (!ghost) return;
    const pad = 16;
    const x = Math.min(window.innerWidth - ghost.offsetWidth - pad, clientX);
    const y = Math.min(window.innerHeight - ghost.offsetHeight - pad, clientY);
    ghost.style.left = `${Math.max(0, Math.round(x))}px`;
    ghost.style.top = `${Math.max(0, Math.round(y))}px`;
}

function _paneSetGhostActionState(ghostEl, { hoverMode = 'default', isDiskSource = false, isCtrlHeld = false, isRightDrag = false } = {}) {
    if (!ghostEl) return;
    const actionEl = ghostEl.querySelector('[data-drag-action]');
    if (!actionEl) return;
    if (hoverMode === 'search') {
        actionEl.hidden = true;
        actionEl.classList.remove('is-move', 'is-copy', 'is-menu');
        document.body.classList.remove('ame-dragging-copy');
        return;
    }
    if (isRightDrag) {
        actionEl.hidden = false;
        actionEl.textContent = t('pane_drag_action_menu');
        actionEl.classList.remove('is-move', 'is-copy');
        actionEl.classList.add('is-menu');
        document.body.classList.remove('ame-dragging-copy');
        return;
    }
    const willMove = isDiskSource && hoverMode !== 'archive' && !isCtrlHeld;
    actionEl.hidden = false;
    actionEl.textContent = willMove ? t('pane_drag_action_move') : t('pane_drag_action_copy');
    actionEl.classList.remove('is-menu');
    actionEl.classList.toggle('is-move', willMove);
    actionEl.classList.toggle('is-copy', !willMove);
    document.body.classList.toggle('ame-dragging-copy', !willMove);
}

function _paneSuppressNextContextMenu(timeoutMs = 250) {
    let done = false;
    const block = (ce) => {
        if (done) return;
        done = true;
        ce.preventDefault();
        ce.stopImmediatePropagation();
        window.removeEventListener('contextmenu', block, true);
    };
    window.addEventListener('contextmenu', block, true);
    setTimeout(() => {
        if (!done) {
            done = true;
            window.removeEventListener('contextmenu', block, true);
        }
    }, timeoutMs);
}

function _paneOpenDragDropContextMenu(clientX, clientY, dragData, targetPane, targetLocationOverride = null, { isCrossWindow = false } = {}) {
    const destination = targetLocationOverride || (targetPane ? targetPane.location : null);
    if (!destination || !dragData || !Array.isArray(dragData.items) || dragData.items.length === 0) return false;

    if (targetLocationOverride && dragData.sourceLocation && locationsEqual(dragData.sourceLocation, targetLocationOverride)) {
        return false;
    }

    const isSameLocation = Boolean(dragData.sourceLocation && locationsEqual(dragData.sourceLocation, destination));
    const isArchiveDest = isMixLocation(destination) || isBagLocation(destination);
    const isDiskSource = Boolean(
        dragData.sourceLocation &&
        !isMixLocation(dragData.sourceLocation) &&
        !isBagLocation(dragData.sourceLocation) &&
        dragData.items.every((it) => it && it.kind === 'disk')
    );
    const defaultMove = isDiskSource && !isArchiveDest && !isSameLocation;
    const allDraggedAreDirs = Array.isArray(dragData.entries) &&
        dragData.entries.length > 0 &&
        dragData.entries.every((e) => e && e.isDir);
    const disableDuplicate = isArchiveDest && allDraggedAreDirs;

    const items = [
        {
            label: t('drag_ctx_copy_here'),
            icon: 'copy',
            bold: !defaultMove,
            onClick: () => transferInternalDrag(dragData, targetPane, targetLocationOverride, {
                mode: 'copy',
                isCrossWindow
            })
        },
        {
            label: t('drag_ctx_move_here'),
            icon: 'cut',
            disabled: isSameLocation,
            bold: defaultMove,
            onClick: () => transferInternalDrag(dragData, targetPane, targetLocationOverride, {
                mode: 'move',
                isCrossWindow
            })
        },
        {
            label: t('drag_ctx_duplicate_here'),
            icon: 'duplicate',
            disabled: disableDuplicate,
            onClick: () => duplicateInternalDrag(dragData, targetPane, targetLocationOverride)
        },
        { type: 'separator' },
        {
            label: t('drag_ctx_cancel'),
            icon: 'close',
            onClick: () => {}
        }
    ];

    showContextMenu(Math.round(clientX), Math.round(clientY), items);
    return true;
}

function _paneOpenSearchDropContextMenu(clientX, clientY, dragData, targetTab) {
    if (!dragData || !targetTab) return false;
    const items = [
        {
            label: t('drag_ctx_add_to_search'),
            icon: 'search',
            bold: true,
            onClick: () => handleInternalDropOnSearch(dragData, targetTab)
        },
        { type: 'separator' },
        {
            label: t('drag_ctx_cancel'),
            icon: 'close',
            onClick: () => {}
        }
    ];
    showContextMenu(Math.round(clientX), Math.round(clientY), items);
    return true;
}

function _paneUpdateDragHoverAt(clientX, clientY, {
    ghostEl = null,
    isDiskSource = false,
    isCtrlHeld = false,
    isRightDrag = false,
    sourcePaneId = null,
    dragEntries = null,
    isCrossWindow = false
} = {}) {
    let hoverMode = 'default';
    _panePositionDragGhost(ghostEl, clientX, clientY);
    clearAllDragHighlights();

    const hitEl = document.elementFromPoint(clientX, clientY);
    if (!hitEl || !hitEl.closest) {
        cancelTabSpringLoad();
        _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
        return hoverMode;
    }

    const tabEl = hitEl.closest('.chrome-tab[data-tab-id]');
    if (tabEl) {
        tabEl.classList.add('drag-file-over');
        const tabId = tabEl.getAttribute('data-tab-id');
        const targetTab = state.tabs.find((item) => item.id === tabId);
        if (targetTab && targetTab.kind === 'search') {
            hoverMode = 'search';
        } else if (targetTab) {
            const tp = getActivePane(targetTab);
            hoverMode = (tp && tp.location && !isMixLocation(tp.location) && !isBagLocation(tp.location))
                ? 'disk'
                : 'archive';
        }
        scheduleTabSpringLoad(tabId);
        _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
        return hoverMode;
    }

    cancelTabSpringLoad();

    const searchTabEl = hitEl.closest('.search-tab');
    if (searchTabEl) {
        hoverMode = 'search';
        const sb = searchTabEl.querySelector('.scope-chips-bar');
        if (sb) sb.classList.add('drag-drop-target');
        _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
        return hoverMode;
    }

    const targetPaneEl = hitEl.closest('.explorer-pane[data-pane-id]');
    if (!targetPaneEl) {
        _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
        return hoverMode;
    }

    const targetPaneId = targetPaneEl.getAttribute('data-pane-id');
    const hoveredPane = findPaneById(targetPaneId);
    const targetRow = hitEl.closest('tr[data-drop-container="1"]');
    if (targetRow) {
        const targetRowKey = targetRow.getAttribute('data-entry-key');
        const isSelfRow = !isCrossWindow &&
            sourcePaneId &&
            targetPaneId === sourcePaneId &&
            Array.isArray(dragEntries) &&
            dragEntries.some((ent) => getPaneEntryKey(ent) === targetRowKey);
        if (!isSelfRow) {
            targetRow.classList.add('row-drag-over');
            const rowLoc = hoveredPane ? resolveRowDropTargetLocation(hoveredPane, targetRow) : null;
            if (rowLoc) {
                hoverMode = (!isMixLocation(rowLoc) && !isBagLocation(rowLoc)) ? 'disk' : 'archive';
            }
        }
        _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
        return hoverMode;
    }

    if (isCrossWindow || isRightDrag || !sourcePaneId || targetPaneId !== sourcePaneId) {
        targetPaneEl.classList.add('drag-drop-target');
        if (hoveredPane && hoveredPane.location) {
            hoverMode = (!isMixLocation(hoveredPane.location) && !isBagLocation(hoveredPane.location))
                ? 'disk'
                : 'archive';
        }
    }
    _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
    return hoverMode;
}

function _paneCommitDragDropAt(clientX, clientY, dragData, { forceCopy = false, isCrossWindow = false, showDropMenu = false } = {}) {
    if (!dragData) return false;
    const hitEl = document.elementFromPoint(clientX, clientY);
    if (!hitEl || !hitEl.closest) return false;

    // Dropped onto a tab pill
    const tabEl = hitEl.closest('.chrome-tab[data-tab-id]');
    if (tabEl) {
        const tabId = tabEl.getAttribute('data-tab-id');
        const targetTab = state.tabs.find((item) => item.id === tabId);
        if (!targetTab) return false;
        if (targetTab.kind === 'search') {
            if (showDropMenu) {
                return _paneOpenSearchDropContextMenu(clientX, clientY, dragData, targetTab);
            }
            handleInternalDropOnSearch(dragData, targetTab);
        } else {
            const targetPane = getActivePane(targetTab);
            if (targetPane) {
                if (showDropMenu) {
                    return _paneOpenDragDropContextMenu(clientX, clientY, dragData, targetPane, null, { isCrossWindow });
                }
                transferInternalDrag(dragData, targetPane, null, { forceCopy, isCrossWindow });
            }
        }
        return true;
    }

    // Dropped onto Search Tab (Scope Chips Bar or results area)
    const searchTabEl = hitEl.closest('.search-tab');
    if (searchTabEl) {
        const activeTab = getActiveTab();
        if (activeTab && activeTab.kind === 'search') {
            if (showDropMenu) {
                return _paneOpenSearchDropContextMenu(clientX, clientY, dragData, activeTab);
            }
            handleInternalDropOnSearch(dragData, activeTab);
            return true;
        }
        return false;
    }

    // Dropped onto a subfolder/MIX row or onto an explorer pane
    const targetPaneEl = hitEl.closest('.explorer-pane[data-pane-id]');
    if (!targetPaneEl) return false;

    const targetPaneId = targetPaneEl.getAttribute('data-pane-id');
    const targetPane = findPaneById(targetPaneId);
    if (!targetPane) return false;

    const targetRow = hitEl.closest('tr[data-drop-container="1"]');
    if (targetRow) {
        const targetRowKey = targetRow.getAttribute('data-entry-key');
        const isSelfRow = !isCrossWindow &&
            targetPane.id === dragData.sourcePaneId &&
            Array.isArray(dragData.entries) &&
            dragData.entries.some((ent) => getPaneEntryKey(ent) === targetRowKey);
        if (isSelfRow) return false;
        const targetLoc = resolveRowDropTargetLocation(targetPane, targetRow);
        if (targetLoc) {
            if (showDropMenu) {
                return _paneOpenDragDropContextMenu(clientX, clientY, dragData, targetPane, targetLoc, { isCrossWindow });
            }
            transferInternalDrag(dragData, targetPane, targetLoc, { forceCopy, isCrossWindow });
            return true;
        }
        return false;
    }

    if (isCrossWindow || showDropMenu || targetPane.id !== dragData.sourcePaneId) {
        if (showDropMenu) {
            return _paneOpenDragDropContextMenu(clientX, clientY, dragData, targetPane, null, { isCrossWindow });
        }
        transferInternalDrag(dragData, targetPane, null, { forceCopy, isCrossWindow });
        return true;
    }
    return false;
}

export function handleRemoteFileDropHover(payload) {
    if (!payload || !payload.active) {
        if (_paneRemoteGhostEl && _paneRemoteGhostEl.parentNode) {
            _paneRemoteGhostEl.parentNode.removeChild(_paneRemoteGhostEl);
        }
        _paneRemoteGhostEl = null;
        _paneRemoteGhostSig = '';
        document.body.classList.remove('ame-dragging-internal', 'ame-dragging-copy');
        clearAllDragHighlights();
        cancelTabSpringLoad();
        return;
    }

    const preview = (payload.dragPreview && typeof payload.dragPreview === 'object') ? payload.dragPreview : {};
    const label = String(preview.label || '');
    const count = Math.max(1, Number(preview.count) || 1);
    const iconKey = String(preview.iconKey || 'file');
    const iconSvg = (iconKey && ICONS[iconKey]) || ICONS.file;
    const sig = `${iconKey}\u0000${label}\u0000${count}`;

    if (!_paneRemoteGhostEl || !_paneRemoteGhostEl.isConnected || _paneRemoteGhostSig !== sig) {
        if (_paneRemoteGhostEl && _paneRemoteGhostEl.parentNode) {
            _paneRemoteGhostEl.parentNode.removeChild(_paneRemoteGhostEl);
        }
        _paneRemoteGhostEl = _paneCreateDragGhost(iconSvg, label, count);
        _paneRemoteGhostSig = sig;
    }

    document.body.classList.add('ame-dragging-internal');
    const cx = Number.isFinite(Number(payload.clientX)) ? Number(payload.clientX) : 0;
    const cy = Number.isFinite(Number(payload.clientY)) ? Number(payload.clientY) : 0;
    _paneUpdateDragHoverAt(cx, cy, {
        ghostEl: _paneRemoteGhostEl,
        isDiskSource: Boolean(preview.isDiskSource),
        isCtrlHeld: Boolean(preview.ctrlHeld),
        isRightDrag: Boolean(preview.isRightDrag),
        sourcePaneId: null,
        dragEntries: null,
        isCrossWindow: true
    });
}

export function handleRemoteFileDropCommit(payload) {
    handleRemoteFileDropHover({ active: false });
    if (!payload || !payload.dragData) return;
    const cx = Number.isFinite(Number(payload.clientX)) ? Number(payload.clientX) : 0;
    const cy = Number.isFinite(Number(payload.clientY)) ? Number(payload.clientY) : 0;
    const showDropMenu = Boolean(payload.showDropMenu);
    if (showDropMenu) {
        _paneSuppressNextContextMenu(80);
    }
    _paneCommitDragDropAt(cx, cy, payload.dragData, {
        forceCopy: Boolean(payload.forceCopy),
        isCrossWindow: true,
        showDropMenu
    });
}

function _paneStartRowPointerDrag(downEv, pane, paneEl, tab, key, entry) {
    const startX = downEv.clientX;
    const startY = downEv.clientY;
    const pointerId = downEv.pointerId;
    const isRightDrag = downEv.button === 2;
    let started = false;
    let finished = false;
    let captured = false;
    let ghostEl = null;
    let ghostIconKey = 'file';
    let ghostLabel = '';
    let ghostCount = 1;
    let isCtrlHeld = Boolean(downEv.ctrlKey);
    let hoverMode = 'default';
    let outsideWindow = false;
    let wasProbingRemote = false;
    let probeInFlight = false;
    let lastProbeAt = 0;
    const isDiskSource = Boolean(pane && pane.location && !isMixLocation(pane.location) && !isBagLocation(pane.location));

    const buildRemotePreview = () => ({
        label: ghostLabel,
        count: ghostCount,
        iconKey: ghostIconKey,
        isDiskSource,
        ctrlHeld: isCtrlHeld,
        isRightDrag
    });

    const scheduleRemoteProbe = (forceNow = false) => {
        if (finished || probeInFlight) return;
        const now = performance.now();
        if (!forceNow && (now - lastProbeAt) < _PANE_REMOTE_PROBE_INTERVAL_MS) return;
        lastProbeAt = now;
        probeInFlight = true;
        wasProbingRemote = true;
        probeFileDropDuringDrag(true, buildRemotePreview())
            .then((res) => {
                probeInFlight = false;
                if (finished) return;
                if (!outsideWindow) return;
                if (ghostEl) {
                    ghostEl.style.display = (res && res.targetLabel) ? 'none' : '';
                }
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
        window.removeEventListener('keyup', onKeyUp, true);
        if (captured && paneEl && typeof paneEl.releasePointerCapture === 'function') {
            try { paneEl.releasePointerCapture(pointerId); } catch (_) {}
            captured = false;
        }
        if (ghostEl && ghostEl.parentNode) {
            ghostEl.parentNode.removeChild(ghostEl);
        }
        ghostEl = null;
        document.body.classList.remove('ame-dragging-internal', 'ame-dragging-copy');
        document.body.style.userSelect = '';
        clearAllDragHighlights();
        cancelTabSpringLoad();
    };

    const onCancel = (ev) => {
        if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
        if (finished) return;
        const wasDragging = started;
        const shouldClearRemote = wasProbingRemote;
        state.internalDrag = null;
        cleanup();
        if (isRightDrag && wasDragging) {
            if (ev && ev.type === 'pointercancel') {
                _paneSuppressNextContextMenu(250);
            } else {
                // Cancelled via Escape while right button is still held: swallow the contextmenu fired on release.
                const onCancelledRelease = () => {
                    window.removeEventListener('pointerup', onCancelledRelease, true);
                    _paneSuppressNextContextMenu(250);
                };
                window.addEventListener('pointerup', onCancelledRelease, true);
                setTimeout(() => window.removeEventListener('pointerup', onCancelledRelease, true), 8000);
            }
        }
        if (shouldClearRemote) {
            clearFileDropHover().catch(() => {});
        }
    };

    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
            return;
        }
        if (e.key === 'Control' && !isCtrlHeld) {
            isCtrlHeld = true;
            if (outsideWindow && wasProbingRemote) {
                scheduleRemoteProbe(true);
            } else {
                _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
            }
        }
    };

    const onKeyUp = (e) => {
        if (e.key === 'Control' && isCtrlHeld) {
            isCtrlHeld = false;
            if (outsideWindow && wasProbingRemote) {
                scheduleRemoteProbe(true);
            } else {
                _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
            }
        }
    };

    const onMove = (ev) => {
        if (finished || (ev.pointerId !== undefined && ev.pointerId !== pointerId)) return;
        isCtrlHeld = Boolean(ev.ctrlKey);
        if (!started) {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
            started = true;
            try {
                const sel = window.getSelection();
                if (sel) sel.removeAllRanges();
            } catch (_) {}

            _paneActivateForTab(pane, tab);
            if (!pane.selectedKeys.has(key)) {
                pane.selectedKeys.clear();
                pane.selectedKeys.add(key);
                pane.lastClickedKey = key;
                pane.focusedKey = key;
                _paneSyncRowSelectionClasses(pane, paneEl);
                updateStatusBar();
                updateToolbarState();
            }

            const selected = getSelectedEntries(pane);
            const items = buildTransferItemsFromEntries(pane.location, selected);
            if (items.length === 0) {
                onCancel();
                return;
            }

            if (paneEl && typeof paneEl.setPointerCapture === 'function' && pointerId !== undefined) {
                try {
                    paneEl.setPointerCapture(pointerId);
                    captured = true;
                } catch (_) {
                    captured = false;
                }
            }

            state.internalDrag = {
                sourcePaneId: pane.id,
                sourceLocation: cloneLocation(pane.location),
                entries: selected,
                items
            };

            const dragIconKey = (!entry.isDir && !entry.isMix) ? getViewerRowIconKey(entry, pane) : null;
            ghostIconKey = selected.length === 1
                ? (entry.isDir ? 'folder' : (entry.isMix ? 'mix' : ((dragIconKey && ICONS[dragIconKey]) ? dragIconKey : 'file')))
                : 'copy';
            const ghostIcon = ICONS[ghostIconKey] || ICONS.file;
            ghostLabel = selected.length === 1
                ? selected[0].name
                : t('pane_drag_more', { name: selected[0].name, count: selected.length - 1 });
            ghostCount = selected.length;
            ghostEl = _paneCreateDragGhost(ghostIcon, ghostLabel, ghostCount);
            document.body.classList.add('ame-dragging-internal');
            document.body.style.userSelect = 'none';
            refreshAppWindowsList().catch(() => {});
        }

        const nowOutside = ev.clientX < 0 || ev.clientX > window.innerWidth ||
            ev.clientY < 0 || ev.clientY > window.innerHeight;

        if (nowOutside && getOtherAppWindows().length > 0) {
            outsideWindow = true;
            hoverMode = 'default';
            clearAllDragHighlights();
            cancelTabSpringLoad();
            _panePositionDragGhost(ghostEl, ev.clientX, ev.clientY);
            _paneSetGhostActionState(ghostEl, { hoverMode, isDiskSource, isCtrlHeld, isRightDrag });
            scheduleRemoteProbe(false);
            return;
        }

        if (outsideWindow) {
            outsideWindow = false;
            if (ghostEl) ghostEl.style.display = '';
            if (wasProbingRemote) {
                wasProbingRemote = false;
                clearFileDropHover().catch(() => {});
            }
        }

        hoverMode = _paneUpdateDragHoverAt(ev.clientX, ev.clientY, {
            ghostEl,
            isDiskSource,
            isCtrlHeld,
            isRightDrag,
            sourcePaneId: pane.id,
            dragEntries: state.internalDrag ? state.internalDrag.entries : null,
            isCrossWindow: false
        });
    };

    const onUp = async (ev) => {
        if (finished || (ev.pointerId !== undefined && ev.pointerId !== pointerId)) return;
        const wasDragging = started;
        const dragData = state.internalDrag;
        const forceCopy = Boolean(ev.ctrlKey || isCtrlHeld);
        const shouldClearRemote = wasProbingRemote;
        const upOutside = ev.clientX < 0 || ev.clientX > window.innerWidth ||
            ev.clientY < 0 || ev.clientY > window.innerHeight;
        state.internalDrag = null;
        cleanup();

        if (!wasDragging || !dragData) return;

        if (isRightDrag) {
            // Suppress trailing OS/WebView2 contextmenu event caused by right-button release
            _paneSuppressNextContextMenu(250);
        } else {
            // Suppress trailing click event caused by left-button release
            const blockClick = (ce) => {
                ce.preventDefault();
                ce.stopPropagation();
            };
            window.addEventListener('click', blockClick, true);
            setTimeout(() => window.removeEventListener('click', blockClick, true), 0);
        }

        if (upOutside && (shouldClearRemote || getOtherAppWindows().length > 0)) {
            await dispatchCrossWindowFileDrop(dragData, forceCopy, isRightDrag);
            return;
        }

        if (shouldClearRemote) {
            clearFileDropHover().catch(() => {});
        }

        _paneCommitDragDropAt(ev.clientX, ev.clientY, dragData, {
            forceCopy,
            isCrossWindow: false,
            showDropMenu: isRightDrag
        });
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
}

function _paneUpdateFilterCount(pane, paneEl, visibleCount, totalCount) {
    const countEl = paneEl.querySelector('.pane-filter-count');
    const clearBtn = paneEl.querySelector('.pane-filter-clear');
    const hasFilter = !!(pane.filter && pane.filter.trim());
    if (countEl) {
        countEl.textContent = hasFilter ? `${visibleCount} / ${totalCount}` : `${totalCount}`;
    }
    if (clearBtn) {
        clearBtn.classList.toggle('hidden', !hasFilter);
    }
}

function _paneHandleRowClick(pane, paneEl, visibleEntries, entry, e) {
    const key = getPaneEntryKey(entry);
    const ctrl = e.ctrlKey || e.metaKey;
    const shift = e.shiftKey;

    if (shift && pane.lastClickedKey) {
        const keys = visibleEntries.map(getPaneEntryKey);
        const startIdx = keys.indexOf(pane.lastClickedKey);
        const endIdx = keys.indexOf(key);
        if (startIdx >= 0 && endIdx >= 0) {
            if (!ctrl) pane.selectedKeys.clear();
            const lo = Math.min(startIdx, endIdx);
            const hi = Math.max(startIdx, endIdx);
            for (let i = lo; i <= hi; i++) {
                pane.selectedKeys.add(keys[i]);
            }
        } else {
            pane.selectedKeys.clear();
            pane.selectedKeys.add(key);
            pane.lastClickedKey = key;
        }
    } else if (ctrl) {
        if (pane.selectedKeys.has(key)) {
            pane.selectedKeys.delete(key);
        } else {
            pane.selectedKeys.add(key);
        }
        pane.lastClickedKey = key;
    } else {
        pane.selectedKeys.clear();
        pane.selectedKeys.add(key);
        pane.lastClickedKey = key;
    }

    pane.focusedKey = key;
    if (paneEl && document.activeElement !== paneEl) {
        try { paneEl.focus({ preventScroll: true }); } catch (_) {}
    }
    _paneSyncRowSelectionClasses(pane, paneEl);
    updateStatusBar();
    updateToolbarState();
    renderInspectorSlot(pane);
}

function _paneSyncHeaderCheckbox(pane, paneEl) {
    if (!paneEl) return;
    const master = paneEl.querySelector('thead .pane-check-all');
    if (!master) return;
    const rows = paneEl.querySelectorAll('tbody tr[data-entry-key]');
    const total = rows.length;
    if (total === 0) {
        master.checked = false;
        master.indeterminate = false;
        master.disabled = true;
        return;
    }
    master.disabled = false;
    let checkedCount = 0;
    for (let i = 0; i < total; i++) {
        if (pane.selectedKeys.has(rows[i].getAttribute('data-entry-key'))) {
            checkedCount += 1;
        }
    }
    master.checked = checkedCount === total;
    master.indeterminate = checkedCount > 0 && checkedCount < total;
}

function _paneSyncRowSelectionClasses(pane, paneEl) {
    if (!paneEl) return;
    paneEl.querySelectorAll('tr[data-entry-key]').forEach((row) => {
        const key = row.getAttribute('data-entry-key');
        const isSel = pane.selectedKeys.has(key);
        row.classList.toggle('selected', isSel);
        row.classList.toggle('focused', pane.focusedKey === key);
        const cb = row.querySelector('.pane-row-check');
        if (cb && cb.checked !== isSel) cb.checked = isSel;
    });
    _paneSyncHeaderCheckbox(pane, paneEl);
}

/* ==========================================================================
   CONTEXT MENUS (ROW & EMPTY SPACE)
   ========================================================================== */

function _paneCanPasteInto(pane) {
    const eff = getEffectiveClipboardSummary();
    if (!eff || eff.count <= 0 || !pane || !pane.location) {
        return false;
    }
    if (isBagLocation(pane.location) && eff.bagCompatible === false) {
        return false;
    }
    return true;
}

function _paneGetInspectorEntryKey(pane, entry) {
    if (!pane || !pane.location || !entry) return '';
    return `${locationKey(pane.location)}|${getPaneEntryKey(entry)}`;
}

export function getInspectorEntryKey(pane, entry) {
    return _paneGetInspectorEntryKey(pane, entry);
}

function _paneGetViewerLabel(viewer) {
    if (!viewer) return '';
    return viewer.labelKey ? t(viewer.labelKey) : String(viewer.id || '');
}

function _paneApplyInspectAs(pane, entry, viewerId) {
    if (!pane || !entry) return;
    const entryKey = _paneGetInspectorEntryKey(pane, entry);
    state.inspectorViewerOverride = viewerId ? { key: entryKey, viewerId } : null;
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        toggleInspectorDrawer(true);
    }
    renderInspectorSlot(pane, true);
}

function _paneBuildInspectAsSubmenu(pane, entry) {
    if (!pane || !entry || entry.isDir) return null;
    const selectable = getInspectAsViewers();
    if (!Array.isArray(selectable) || selectable.length === 0) return null;

    const entryKey = _paneGetInspectorEntryKey(pane, entry);
    const activeForced =
        state.inspectorViewerOverride && state.inspectorViewerOverride.key === entryKey
            ? state.inspectorViewerOverride.viewerId
            : null;
    const autoViewer = findViewerForEntry(entry, pane);
    const autoLabel = (autoViewer && autoViewer.labelKey)
        ? t('insp_view_as_auto_detected', { type: t(autoViewer.labelKey) })
        : t('insp_view_as_auto');

    const children = [
        {
            label: autoLabel,
            icon: !activeForced ? 'check' : 'eye',
            onClick: () => _paneApplyInspectAs(pane, entry, null)
        },
        { type: 'separator' }
    ];
    for (let i = 0; i < selectable.length; i++) {
        const v = selectable[i];
        const vIcon = (typeof v.getRowIconKey === 'function' ? v.getRowIconKey(entry, pane) : null) || 'eye';
        children.push({
            label: _paneGetViewerLabel(v),
            icon: activeForced === v.id ? 'check' : vIcon,
            onClick: () => _paneApplyInspectAs(pane, entry, v.id)
        });
    }

    return {
        label: t('insp_ctx_inspect_as'),
        icon: 'eye',
        children
    };
}

export function buildCreateNewMenuItems(pane, opts = {}) {
    const includeFolder = opts.includeFolder !== false;
    const loc = pane && pane.location ? pane.location : null;
    const inMix = !!(loc && isMixLocation(loc));
    const inBag = !!(loc && isBagLocation(loc));
    const inDisk = !!(loc && !inMix && !inBag);
    const canCreateGeneral = inDisk || inMix;
    const canCreateAudio = inDisk || inMix || inBag;

    const items = [];
    if (includeFolder) {
        items.push(
            {
                label: t('menu_new_folder'),
                icon: 'folderPlus',
                shortcut: getShortcutDisplay('new-folder'),
                tooltip: t('tt_new_folder'),
                disabled: !inDisk,
                onClick: () => createFolderInPane(pane)
            },
            { type: 'separator' }
        );
    }

    items.push(
        {
            label: t('menu_new_mix'),
            icon: 'archivePlus',
            shortcut: getShortcutDisplay('new-mix'),
            tooltip: t('tt_new_mix'),
            disabled: !canCreateGeneral,
            onClick: () => createMixInPane(pane)
        },
        {
            label: t('menu_new_bag'),
            icon: 'bag',
            tooltip: t('tt_new_bag'),
            disabled: !canCreateGeneral,
            onClick: () => createNewBagInPane(pane)
        },
        { type: 'separator' },
        {
            label: t('menu_new_text'),
            icon: 'text',
            tooltip: t('tt_new_text'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'text')
        },
        {
            label: t('menu_new_csf'),
            icon: 'csf',
            tooltip: t('tt_new_csf'),
            disabled: !canCreateGeneral,
            onClick: () => createNewCsfInPane(pane)
        },
        { type: 'separator' },
        {
            label: t('menu_new_pal'),
            icon: 'palette',
            tooltip: t('tt_new_pal'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'palette')
        },
        {
            label: t('menu_new_shp'),
            icon: 'layers',
            tooltip: t('tt_new_shp'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'shp')
        },
        {
            label: t('menu_new_tmp'),
            icon: 'grid',
            tooltip: t('tt_new_tmp'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'tmp')
        },
        {
            label: t('menu_new_image'),
            icon: 'image',
            tooltip: t('tt_new_image'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'image')
        },
        { type: 'separator' },
        {
            label: t('menu_new_audio'),
            icon: 'audio',
            tooltip: t('tt_new_audio'),
            disabled: !canCreateAudio,
            onClick: () => createBlankFileInPane(pane, 'audio')
        },
        { type: 'separator' },
        {
            label: t('menu_new_vpl'),
            icon: 'sun',
            tooltip: t('tt_new_vpl'),
            disabled: !canCreateGeneral,
            onClick: () => createNewVplInPane(pane)
        },
        {
            label: t('menu_new_vxl'),
            icon: 'cube',
            tooltip: t('tt_new_vxl'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'vxl')
        },
        {
            label: t('menu_new_hva'),
            icon: 'skeleton',
            tooltip: t('tt_new_hva'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'hva')
        },
        {
            label: t('menu_new_fnt'),
            icon: 'font',
            tooltip: t('tt_new_fnt'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'fnt')
        },
        { type: 'separator' },
        {
            label: t('menu_new_binary'),
            icon: 'hex',
            tooltip: t('tt_new_binary'),
            disabled: !canCreateGeneral,
            onClick: () => createBlankFileInPane(pane, 'binary')
        }
    );
    return items;
}

function _paneBuildNewSubmenu(pane) {
    const loc = pane && pane.location ? pane.location : null;
    return {
        label: t('menu_new'),
        icon: 'plus',
        tooltip: t('tt_menu_new'),
        disabled: !loc,
        children: buildCreateNewMenuItems(pane, { includeFolder: true })
    };
}

function _paneOpenRowContextMenu(pane, x, y) {
    const selected = getSelectedEntries(pane);
    if (selected.length === 0) {
        _paneOpenEmptyContextMenu(pane, x, y);
        return;
    }

    const inMix = isMixLocation(pane.location);
    const inBag = isBagLocation(pane.location);
    const single = selected.length === 1 ? selected[0] : null;
    const singleIsBagFile = !!(single && !inBag && isBagFileEntry(single));
    const singleOpenable = !!(single && (single.isDir || single.isMix || singleIsBagFile));
    const singleViewer = (!singleOpenable && single) ? findViewerForEntry(single, pane) : null;
    const viewerMenuItems = collectViewerContextMenuItems(pane, selected);
    const inspectAsItem = (single && !single.isDir) ? _paneBuildInspectAsSubmenu(pane, single) : null;
    const singleEntryKey = (single && !single.isDir) ? _paneGetInspectorEntryKey(pane, single) : '';
    const singleForcedId = (singleEntryKey && state.inspectorViewerOverride && state.inspectorViewerOverride.key === singleEntryKey)
        ? (state.inspectorViewerOverride.viewerId || null)
        : null;
    const pipViewer = (single && !single.isDir)
        ? (singleForcedId ? findViewerById(singleForcedId) : findViewerForEntry(single, pane))
        : null;
    const openPipItem = pipViewer
        ? {
            label: t('pip_ctx_open'),
            icon: 'pip',
            onClick: async () => {
                await openPipWindow({ pane, entry: single, forcedViewerId: singleForcedId });
                renderInspectorSlot(pane, false);
            }
        }
        : null;
    const items = [];

    if (inBag) {
        // Inside .bag/.idx audio bank: per-sound actions only (no Show in Explorer, no MIX Properties)
        let addedTop = false;
        if (viewerMenuItems.length > 0) {
            for (let i = 0; i < viewerMenuItems.length; i++) {
                items.push(viewerMenuItems[i]);
            }
            addedTop = true;
        }
        if (openPipItem) {
            items.push(openPipItem);
            addedTop = true;
        }
        if (inspectAsItem) {
            items.push(inspectAsItem);
            addedTop = true;
        }
        if (addedTop) {
            items.push({ type: 'separator' });
        }

        items.push({
            label: t('pane_ctx_copy'),
            icon: 'copy',
            shortcut: getShortcutDisplay('copy'),
            onClick: () => copySelected(pane)
        });
        items.push({
            label: t('pane_ctx_cut'),
            icon: 'cut',
            shortcut: getShortcutDisplay('cut'),
            tooltip: t('pane_ctx_cut_disk_tip'),
            onClick: () => cutSelected(pane)
        });
        items.push({
            label: selected.length > 1
                ? t('pane_ctx_extract_count', { count: selected.length })
                : t('pane_ctx_extract_to'),
            icon: 'download',
            onClick: () => extractSelectedToFolder(pane)
        });
        items.push({
            label: t('pane_ctx_duplicate'),
            icon: 'duplicate',
            shortcut: getShortcutDisplay('duplicate'),
            onClick: () => duplicateSelected(pane)
        });

        items.push({ type: 'separator' });

        items.push({
            label: t('pane_ctx_rename'),
            icon: 'rename',
            shortcut: getShortcutDisplay('rename'),
            disabled: selected.length !== 1,
            onClick: () => renameSelected(pane)
        });
        items.push({
            label: selected.length > 1 ? t('pane_ctx_delete_count', { count: selected.length }) : t('pane_ctx_delete'),
            icon: 'trash',
            shortcut: getShortcutDisplay('delete'),
            danger: true,
            onClick: () => deleteSelected(pane)
        });

        items.push({ type: 'separator' });
        items.push(_paneBuildNewSubmenu(pane));

        showContextMenu(x, y, items);
        return;
    }

    if (inMix) {
        // Internal MIX rows: per-entry actions only (no Show in Explorer, no archive-level MIX Properties/Repair)
        let addedTop = false;
        if (single && (single.isMix || singleIsBagFile)) {
            const nestedChildLoc = _paneResolveEntryChildLocation(pane, single);
            items.push({
                label: singleIsBagFile ? t('bag_ctx_open') : t('pane_ctx_open_mix'),
                icon: singleIsBagFile ? 'bag' : 'mix',
                shortcut: t('pane_shortcut_enter'),
                onClick: () => openPaneEntry(pane, single, false)
            });
            items.push({
                label: t('pane_ctx_open_new_tab'),
                icon: 'plus',
                onClick: () => openPaneEntry(pane, single, true)
            });
            if (nestedChildLoc) {
                items.push({
                    label: t('pane_ctx_extract_contents_to'),
                    icon: 'folder',
                    onClick: () => extractArchiveToFolder(nestedChildLoc)
                });
            }
            addedTop = true;
        } else if (single && singleViewer) {
            items.push({
                label: t('pane_insp_btn_open'),
                icon: getViewerRowIconKey(single, pane) || 'eye',
                shortcut: t('pane_shortcut_enter'),
                onClick: () => openPaneEntry(pane, single, false)
            });
            for (let i = 0; i < viewerMenuItems.length; i++) {
                items.push(viewerMenuItems[i]);
            }
            addedTop = true;
        } else if (viewerMenuItems.length > 0) {
            for (let i = 0; i < viewerMenuItems.length; i++) {
                items.push(viewerMenuItems[i]);
            }
            addedTop = true;
        }
        if (openPipItem) {
            items.push(openPipItem);
            addedTop = true;
        }
        if (inspectAsItem) {
            items.push(inspectAsItem);
            addedTop = true;
        }
        if (addedTop) {
            items.push({ type: 'separator' });
        }

        items.push({
            label: t('pane_ctx_copy'),
            icon: 'copy',
            shortcut: getShortcutDisplay('copy'),
            onClick: () => copySelected(pane)
        });
        items.push({
            label: t('pane_ctx_cut'),
            icon: 'cut',
            shortcut: getShortcutDisplay('cut'),
            tooltip: t('pane_ctx_cut_disk_tip'),
            onClick: () => cutSelected(pane)
        });
        items.push({
            label: selected.length > 1
                ? t('pane_ctx_extract_count', { count: selected.length })
                : t('pane_ctx_extract_to'),
            icon: 'download',
            onClick: () => extractSelectedToFolder(pane)
        });
        items.push({
            label: t('pane_ctx_duplicate'),
            icon: 'duplicate',
            shortcut: getShortcutDisplay('duplicate'),
            onClick: () => duplicateSelected(pane)
        });

        items.push({ type: 'separator' });

        items.push({
            label: t('pane_ctx_rename'),
            icon: 'rename',
            shortcut: getShortcutDisplay('rename'),
            disabled: selected.length !== 1,
            onClick: () => renameSelected(pane)
        });
        items.push({
            label: selected.length > 1 ? t('pane_ctx_delete_count', { count: selected.length }) : t('pane_ctx_delete'),
            icon: 'trash',
            shortcut: getShortcutDisplay('delete'),
            danger: true,
            onClick: () => deleteSelected(pane)
        });

        items.push({ type: 'separator' });
        items.push(_paneBuildNewSubmenu(pane));

        showContextMenu(x, y, items);
        return;
    }

    // Disk folder rows
    const canPaste = _paneCanPasteInto(pane);
    let addedDiskTop = false;

    if (singleOpenable) {
        items.push({
            label: singleIsBagFile ? t('bag_ctx_open') : (single.isMix ? t('pane_ctx_open_mix') : t('pane_ctx_open_folder')),
            icon: singleIsBagFile ? 'bag' : (single.isMix ? 'mix' : 'folder'),
            shortcut: t('pane_shortcut_enter'),
            onClick: () => openPaneEntry(pane, single, false)
        });
        items.push({
            label: t('pane_ctx_open_new_tab'),
            icon: 'plus',
            onClick: () => openPaneEntry(pane, single, true)
        });
        if (single.isMix || singleIsBagFile) {
            const archiveChildLoc = _paneResolveEntryChildLocation(pane, single);
            if (archiveChildLoc) {
                const rawName = String(single.name || '');
                const dotIdx = rawName.lastIndexOf('.');
                const folderStem = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
                if (folderStem) {
                    items.push({
                        label: t('pane_ctx_extract_to_subfolder', { name: folderStem }),
                        icon: 'folder',
                        onClick: () => extractArchiveToFolder(archiveChildLoc, {
                            subfolderParentDir: pane.location.path,
                            subfolderName: folderStem,
                            reloadDiskPane: pane
                        })
                    });
                }
                items.push({
                    label: t('pane_ctx_extract_to'),
                    icon: 'download',
                    onClick: () => extractArchiveToFolder(archiveChildLoc)
                });
            }
        }
        addedDiskTop = true;
    } else if (single && singleViewer) {
        items.push({
            label: t('pane_insp_btn_open'),
            icon: getViewerRowIconKey(single, pane) || 'eye',
            shortcut: t('pane_shortcut_enter'),
            onClick: () => openPaneEntry(pane, single, false)
        });
        for (let i = 0; i < viewerMenuItems.length; i++) {
            items.push(viewerMenuItems[i]);
        }
        addedDiskTop = true;
    } else if (viewerMenuItems.length > 0) {
        for (let i = 0; i < viewerMenuItems.length; i++) {
            items.push(viewerMenuItems[i]);
        }
        addedDiskTop = true;
    }
    if (openPipItem) {
        items.push(openPipItem);
        addedDiskTop = true;
    }
    if (inspectAsItem) {
        items.push(inspectAsItem);
        addedDiskTop = true;
    }
    if (addedDiskTop) {
        items.push({ type: 'separator' });
    }

    items.push({
        label: t('pane_ctx_copy'),
        icon: 'copy',
        shortcut: getShortcutDisplay('copy'),
        onClick: () => copySelected(pane)
    });
    items.push({
        label: t('pane_ctx_cut'),
        icon: 'cut',
        shortcut: getShortcutDisplay('cut'),
        tooltip: t('pane_ctx_cut_disk_tip'),
        onClick: () => cutSelected(pane)
    });
    items.push({
        label: t('pane_ctx_paste'),
        icon: 'paste',
        shortcut: getShortcutDisplay('paste'),
        disabled: !canPaste,
        onClick: () => pasteInto(pane)
    });
    items.push({
        label: t('pane_ctx_duplicate'),
        icon: 'duplicate',
        shortcut: getShortcutDisplay('duplicate'),
        onClick: () => duplicateSelected(pane)
    });

    items.push({ type: 'separator' });

    items.push({
        label: t('pane_ctx_rename'),
        icon: 'rename',
        shortcut: getShortcutDisplay('rename'),
        disabled: selected.length !== 1,
        onClick: () => renameSelected(pane)
    });
    items.push({
        label: selected.length > 1 ? t('pane_ctx_delete_count', { count: selected.length }) : t('pane_ctx_delete'),
        icon: 'trash',
        shortcut: getShortcutDisplay('delete'),
        danger: true,
        onClick: () => deleteSelected(pane)
    });

    items.push({ type: 'separator' });

    if (single && single.isMix) {
        const mixChildLoc = _paneResolveEntryChildLocation(pane, single);
        if (mixChildLoc) {
            items.push({
                label: t('pane_ctx_mix_props'),
                icon: 'settings',
                onClick: () => openMixProperties(pane, mixChildLoc)
            });
            items.push({
                label: t('pane_ctx_repair_mix'),
                icon: 'wrench',
                onClick: () => openMixRepairFlow(pane, mixChildLoc)
            });
            items.push({ type: 'separator' });
        }
    }

    items.push(_paneBuildNewSubmenu(pane));

    if (single && (single.isDir || single.isMix)) {
        const childLoc = _paneResolveEntryChildLocation(pane, single);
        if (childLoc) {
            items.push({
                label: t('pane_ctx_search_in_item'),
                icon: 'search',
                onClick: () => openSearchTab([buildScopeFromLocation(childLoc)], '')
            });
        }
    }

    const osTargetPath = single ? joinDiskPath(pane.location.path, single.name) : pane.location.path;

    items.push({
        label: t('pane_ctx_show_explorer'),
        icon: 'external',
        onClick: () => _paneOpenOsExplorer(osTargetPath)
    });

    showContextMenu(x, y, items);
}

function _paneOpenEmptyContextMenu(pane, x, y) {
    if (!pane || !pane.location) return;
    const inMix = isMixLocation(pane.location);
    const inBag = isBagLocation(pane.location);
    const canPaste = _paneCanPasteInto(pane);

    const effClip = getEffectiveClipboardSummary();
    const bagPasteIncompatible = !!(inBag && effClip && effClip.count > 0 && effClip.bagCompatible === false);
    const items = [
        {
            label: t('pane_ctx_paste'),
            icon: 'paste',
            shortcut: getShortcutDisplay('paste'),
            disabled: !canPaste,
            tooltip: bagPasteIncompatible ? t('tt_paste_bag_audio_only') : undefined,
            onClick: () => pasteInto(pane)
        }
    ];

    if (inMix || inBag) {
        const hasEntries = Array.isArray(pane.entries) && pane.entries.length > 0;
        items.push({
            label: t('pane_ctx_extract_all_to'),
            icon: 'download',
            disabled: !hasEntries,
            onClick: () => extractArchiveToFolder(pane.location, { entries: pane.entries })
        });
    }

    items.push({ type: 'separator' });

    if (inBag) {
        items.push(_paneBuildNewSubmenu(pane));
        items.push({ type: 'separator' });
        if (pane.bagMeta && Number(pane.bagMeta.deadBytes || 0) > 0) {
            items.push({
                label: t('bag_ctx_compact'),
                icon: 'wrench',
                onClick: () => compactBagInPane(pane)
            });
            items.push({ type: 'separator' });
        }
        items.push({
            label: t('pane_ctx_reload_pane'),
            icon: 'refresh',
            shortcut: getShortcutDisplay('reload-pane'),
            onClick: () => reloadPane(pane)
        });
        showContextMenu(x, y, items);
        return;
    }

    items.push(_paneBuildNewSubmenu(pane));

    if (inMix) {
        items.push({ type: 'separator' });
        items.push({
            label: t('pane_ctx_mix_props'),
            icon: 'settings',
            shortcut: getShortcutDisplay('mix-properties'),
            onClick: () => openMixProperties(pane)
        });
        items.push({
            label: t('pane_ctx_verify_sha1'),
            icon: 'shield',
            onClick: () => verifyActiveMixChecksum(pane)
        });
        items.push({
            label: t('pane_ctx_repair_mix'),
            icon: 'wrench',
            onClick: () => openMixRepairFlow(pane)
        });
    }

    items.push({ type: 'separator' });

    items.push({
        label: t('pane_ctx_search_here'),
        icon: 'search',
        shortcut: getShortcutDisplay('open-search'),
        onClick: () => openSearchTab([buildScopeFromLocation(pane.location)], '')
    });
    items.push({
        label: t('pane_ctx_reload_pane'),
        icon: 'refresh',
        shortcut: getShortcutDisplay('reload-pane'),
        onClick: () => reloadPane(pane)
    });
    items.push({
        label: t('pane_ctx_show_explorer'),
        icon: 'external',
        onClick: () => _paneOpenOsExplorer(inMix ? pane.location.rootPath : pane.location.path)
    });

    showContextMenu(x, y, items);
}

async function _paneOpenOsExplorer(path) {
    if (!path) return;
    try {
        await api.open_in_os_explorer({ path });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('pane_os_explorer_error'), 'error', 4000);
    }
}

/* ==========================================================================
   FULL PANE & SPLIT WORKSPACE MOUNTING
   ========================================================================== */

function _paneActivateForTab(pane, tab) {
    if (!tab || tab.kind !== 'explorer') return;
    const side = (tab.rightPane && tab.rightPane.id === pane.id) ? 'right' : 'left';
    const changed = tab.activePaneSide !== side;
    tab.activePaneSide = side;

    const host = document.getElementById('panesHost');
    if (host) {
        host.querySelectorAll('.explorer-pane').forEach((el) => {
            el.classList.toggle('active-pane', el.getAttribute('data-pane-id') === pane.id);
        });
    }

    if (changed) {
        updateStatusBar();
        updateToolbarState();
        renderInspectorSlot(pane);
        savePersistedState();
    }
}

export function renderPane(pane, paneEl, tab) {
    if (!pane || !paneEl) return;
    _paneElements.set(pane.id, paneEl);

    const isActive = getActivePane(tab) === pane;
    paneEl.className = `explorer-pane ${isActive ? 'active-pane' : ''}`;
    paneEl.setAttribute('data-pane-id', pane.id);
    paneEl.setAttribute('tabindex', '0');

    paneEl.innerHTML = `
        <div class="pane-header"></div>
        <div class="pane-filter-bar">
            <span class="pane-filter-icon">${ICONS.filter}</span>
            <input type="text" class="pane-filter-input" value="${escapeHtml(pane.filter || '')}" placeholder="${escapeHtml(t('pane_filter_placeholder'))}" autocomplete="off" spellcheck="false">
            <button type="button" class="pane-filter-clear ${pane.filter ? '' : 'hidden'}" data-tooltip="${escapeHtml(t('pane_filter_clear_tip'))}">&times;</button>
            <span class="pane-filter-count">0</span>
        </div>
        <div class="file-table-wrap"></div>
    `;

    const alreadyBound = _paneHostBindings.has(paneEl);
    _paneHostBindings.set(paneEl, { pane, tab });

    const headerEl = paneEl.querySelector('.pane-header');
    _panePopulateHeader(pane, headerEl, tab);
    _paneSyncStaleBanner(pane, paneEl);
    _paneSyncAnomalyBanner(pane, paneEl);
    _paneRenderTableArea(pane, paneEl, tab);

    // Track scroll position so switching tabs / toggling split restores exact scroll
    const wrap = paneEl.querySelector('.file-table-wrap');
    if (wrap) {
        wrap.addEventListener('scroll', () => {
            pane.scrollTop = wrap.scrollTop;
        }, { passive: true });

        // Click on empty space deselects
        wrap.addEventListener('click', (e) => {
            if (e.target.closest('tr.file-row') || e.target.closest('thead') || e.target.closest('button')) return;
            _paneActivateForTab(pane, tab);
            if (pane.selectedKeys.size > 0) {
                pane.selectedKeys.clear();
                pane.focusedKey = null;
                _paneSyncRowSelectionClasses(pane, paneEl);
                updateStatusBar();
                updateToolbarState();
                renderInspectorSlot(pane);
            }
        });

        // Right-click on empty space in file list
        wrap.addEventListener('contextmenu', (e) => {
            if (e.target.closest('tr[data-entry-key]')) return;
            e.preventDefault();
            e.stopPropagation();
            _paneActivateForTab(pane, tab);
            _paneOpenEmptyContextMenu(pane, e.clientX, e.clientY);
        });
    }

    // Filter input events (live without losing focus)
    const filterInput = paneEl.querySelector('.pane-filter-input');
    const filterClear = paneEl.querySelector('.pane-filter-clear');
    if (filterInput) {
        filterInput.addEventListener('focus', () => _paneActivateForTab(pane, tab));
        filterInput.addEventListener('input', () => {
            pane.filter = filterInput.value;
            _paneRenderTableRows(pane, paneEl, tab);
            updateStatusBar();
            renderInspectorSlot(getActivePane());
        });
        filterInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (filterInput.value) {
                    filterInput.value = '';
                    pane.filter = '';
                    _paneRenderTableRows(pane, paneEl, tab);
                    updateStatusBar();
                    renderInspectorSlot(getActivePane());
                } else {
                    paneEl.focus();
                }
            } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
                const entries = _paneGetSortedFilteredEntries(pane);
                if (entries.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    const firstKey = getPaneEntryKey(entries[0]);
                    pane.selectedKeys.clear();
                    pane.selectedKeys.add(firstKey);
                    pane.focusedKey = firstKey;
                    pane.lastClickedKey = firstKey;
                    _paneSyncRowSelectionClasses(pane, paneEl);
                    updateStatusBar();
                    updateToolbarState();
                    renderInspectorSlot(pane);
                    paneEl.focus();
                }
            }
        });
    }
    if (filterClear) {
        filterClear.addEventListener('click', (e) => {
            e.stopPropagation();
            pane.filter = '';
            if (filterInput) {
                filterInput.value = '';
                filterInput.focus();
            }
            _paneRenderTableRows(pane, paneEl, tab);
            updateStatusBar();
            renderInspectorSlot(getActivePane());
        });
    }

    // Bind host-level pane listeners once per DOM element so re-renders never stack handlers
    if (!alreadyBound) {
        paneEl.addEventListener('mousedown', () => {
            _paneClearTypeAhead(paneEl);
            const binding = _paneHostBindings.get(paneEl);
            if (!binding) return;
            _paneActivateForTab(binding.pane, binding.tab);
        });

        paneEl.addEventListener('blur', () => {
            _paneClearTypeAhead(paneEl);
        });

        paneEl.addEventListener('keydown', (e) => {
            if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA')) {
                return;
            }
            const binding = _paneHostBindings.get(paneEl);
            if (!binding) return;
            const curPane = binding.pane;
            const entries = _paneGetSortedFilteredEntries(curPane);

            if (e.key === 'Escape') {
                _paneClearTypeAhead(paneEl);
                return;
            }

            if (e.key === 'Enter' && !e.altKey) {
                _paneClearTypeAhead(paneEl);
                const selected = getSelectedEntries(curPane);
                if (
                    selected.length === 1 &&
                    (selected[0].isDir || selected[0].isMix || (!isBagLocation(curPane.location) && isBagFileEntry(selected[0])) || findViewerForEntry(selected[0], curPane))
                ) {
                    e.preventDefault();
                    openPaneEntry(curPane, selected[0], e.ctrlKey);
                }
            } else if (!isHotkeyRecording() && matchesHotkey('nav-up', e)) {
                _paneClearTypeAhead(paneEl);
                if (curPane.parentLocation) {
                    e.preventDefault();
                    e.stopPropagation();
                    navigatePaneUp(curPane);
                }
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
                _paneClearTypeAhead(paneEl);
                if (entries.length === 0) return;
                e.preventDefault();
                const keys = entries.map(getPaneEntryKey);
                let curIdx = curPane.focusedKey ? keys.indexOf(curPane.focusedKey) : -1;
                if (curIdx < 0 && curPane.selectedKeys.size > 0) {
                    const firstSel = Array.from(curPane.selectedKeys)[0];
                    curIdx = keys.indexOf(firstSel);
                }

                let nextIdx = curIdx;
                if (e.key === 'ArrowDown') nextIdx = curIdx < 0 ? 0 : Math.min(entries.length - 1, curIdx + 1);
                else if (e.key === 'ArrowUp') nextIdx = curIdx < 0 ? entries.length - 1 : Math.max(0, curIdx - 1);
                else if (e.key === 'Home') nextIdx = 0;
                else if (e.key === 'End') nextIdx = entries.length - 1;

                const nextKey = keys[nextIdx];
                if (e.shiftKey && curPane.lastClickedKey) {
                    const anchorIdx = keys.indexOf(curPane.lastClickedKey);
                    if (anchorIdx >= 0) {
                        curPane.selectedKeys.clear();
                        const lo = Math.min(anchorIdx, nextIdx);
                        const hi = Math.max(anchorIdx, nextIdx);
                        for (let i = lo; i <= hi; i++) curPane.selectedKeys.add(keys[i]);
                    }
                } else {
                    curPane.selectedKeys.clear();
                    curPane.selectedKeys.add(nextKey);
                    curPane.lastClickedKey = nextKey;
                }
                curPane.focusedKey = nextKey;
                _paneSyncRowSelectionClasses(curPane, paneEl);
                _paneScrollKeyIntoView(paneEl, nextKey);
                updateStatusBar();
                updateToolbarState();
                renderInspectorSlot(curPane);
            } else if (
                !e.ctrlKey && !e.metaKey && !e.altKey &&
                !isHotkeyRecording() &&
                typeof e.key === 'string' && e.key.length === 1 &&
                entries.length > 0 &&
                !document.querySelector('dialog[open], .context-menu.active, .menu-item.active')
            ) {
                const taState = _paneTypeAhead.get(paneEl);
                const hasPrefix = !!(taState && taState.query.length > 0);
                if (e.key === ' ' && !hasPrefix) return;
                if (!hasPrefix && matchHotkeyAction(e)) return;
                e.preventDefault();
                e.stopPropagation();
                _paneHandleTypeAhead(curPane, paneEl, entries, e.key);
            }
        });
    }

    refreshTooltips(paneEl);
}

export function renderExplorerWorkspace(tab, hostEl) {
    if (!tab || !hostEl) return;
    hostEl.innerHTML = '';

    if (tab.splitEnabled && tab.rightPane) {
        const split = document.createElement('div');
        split.className = 'split-container';

        const leftEl = document.createElement('section');
        const resizerEl = document.createElement('div');
        resizerEl.className = 'panel-resizer';
        const rightEl = document.createElement('section');

        split.appendChild(leftEl);
        split.appendChild(resizerEl);
        split.appendChild(rightEl);
        hostEl.appendChild(split);

        renderPane(tab.leftPane, leftEl, tab);
        renderPane(tab.rightPane, rightEl, tab);
        initSplitResizer(resizerEl, leftEl, rightEl, tab);
        resizerEl.addEventListener('mousedown', () => {
            window.addEventListener('mouseup', () => savePersistedState(), { once: true });
        });
    } else {
        const singleEl = document.createElement('section');
        hostEl.appendChild(singleEl);
        renderPane(tab.leftPane, singleEl, tab);
    }

    renderInspectorSlot(getActivePane(tab));
}

export function refreshActivePanesDom() {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer') return;
    const leftEl = getPaneDomElement(tab.leftPane.id);
    if (leftEl) renderPane(tab.leftPane, leftEl, tab);
    if (tab.splitEnabled && tab.rightPane) {
        const rightEl = getPaneDomElement(tab.rightPane.id);
        if (rightEl) renderPane(tab.rightPane, rightEl, tab);
    }
    renderInspectorSlot(getActivePane(tab));
}

/* ==========================================================================
   LOADING, NAVIGATION & SELECTION HELPERS
   ========================================================================== */

function _paneScrollKeyIntoView(paneEl, key) {
    if (!paneEl || !key) return;
    const rows = paneEl.querySelectorAll('tr[data-entry-key]');
    for (let i = 0; i < rows.length; i++) {
        if (rows[i].getAttribute('data-entry-key') === key) {
            rows[i].scrollIntoView({ block: 'nearest' });
            return;
        }
    }
}

function _paneFindEntryForSelection(entries, byId, byNameLower, isBag, { name = null, id = null } = {}) {
    if (id !== null && id !== undefined) {
        const targetId = Number(id) >>> 0;
        const hit = byId.get(targetId);
        if (hit) return hit;
    }
    if (name) {
        const raw = String(name).trim();
        if (!raw) return null;
        const lower = raw.toLowerCase();
        const direct = byNameLower.get(lower);
        if (direct) return direct;
        if (isBag) {
            if (lower.endsWith('.wav')) {
                const stemHit = byNameLower.get(lower.slice(0, -4));
                if (stemHit) return stemHit;
            } else {
                const wavHit = byNameLower.get(`${lower}.wav`);
                if (wavHit) return wavHit;
            }
        }
        const hexMatch = /^0x([0-9a-f]{8})$/i.exec(raw);
        if (hexMatch) {
            const hexHit = byId.get(parseInt(hexMatch[1], 16) >>> 0);
            if (hexHit) return hexHit;
        }
    }
    return null;
}

export function selectEntriesInPane(pane, { names = null, ids = null } = {}) {
    if (!pane || !Array.isArray(pane.entries)) return false;
    const nameList = Array.isArray(names) ? names.filter((n) => n !== null && n !== undefined && String(n).trim() !== '') : [];
    const idList = Array.isArray(ids) ? ids.filter((id) => id !== null && id !== undefined) : [];
    if (nameList.length === 0 && idList.length === 0) return false;

    const isBag = isBagLocation(pane.location);
    const byId = new Map();
    const byNameLower = new Map();
    for (let i = 0; i < pane.entries.length; i++) {
        const ent = pane.entries[i];
        if (!ent) continue;
        if (ent.id !== null && ent.id !== undefined) {
            const idKey = Number(ent.id) >>> 0;
            if (!byId.has(idKey)) byId.set(idKey, ent);
        }
        if (ent.name) {
            const low = String(ent.name).toLowerCase();
            if (!byNameLower.has(low)) byNameLower.set(low, ent);
        }
    }

    const matchedEntries = [];
    const seenKeys = new Set();
    for (let i = 0; i < idList.length; i++) {
        const found = _paneFindEntryForSelection(pane.entries, byId, byNameLower, isBag, { id: idList[i] });
        if (found) {
            const key = getPaneEntryKey(found);
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                matchedEntries.push(found);
            }
        }
    }
    for (let i = 0; i < nameList.length; i++) {
        const found = _paneFindEntryForSelection(pane.entries, byId, byNameLower, isBag, { name: nameList[i] });
        if (found) {
            const key = getPaneEntryKey(found);
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                matchedEntries.push(found);
            }
        }
    }
    if (matchedEntries.length === 0) return false;

    pane.selectedKeys.clear();
    seenKeys.forEach((key) => pane.selectedKeys.add(key));

    const paneEl = getPaneDomElement(pane.id);
    if (pane.filter && pane.filter.trim() && matchedEntries.some((ent) => !_paneMatchesFilter(ent, pane.filter))) {
        pane.filter = '';
        if (paneEl) {
            const filterInput = paneEl.querySelector('.pane-filter-input');
            const filterClear = paneEl.querySelector('.pane-filter-clear');
            if (filterInput) filterInput.value = '';
            if (filterClear) filterClear.classList.add('hidden');
            _paneRenderTableArea(pane, paneEl, getActiveTab());
        }
    }

    const visibleEntries = _paneGetSortedFilteredEntries(pane);
    let primaryKey = null;
    for (let i = 0; i < visibleEntries.length; i++) {
        const k = getPaneEntryKey(visibleEntries[i]);
        if (seenKeys.has(k)) {
            primaryKey = k;
            break;
        }
    }
    if (!primaryKey) {
        primaryKey = getPaneEntryKey(matchedEntries[0]);
    }
    pane.focusedKey = primaryKey;
    pane.lastClickedKey = primaryKey;

    if (paneEl) {
        _paneSyncRowSelectionClasses(pane, paneEl);
        requestAnimationFrame(() => _paneScrollKeyIntoView(paneEl, primaryKey));
    }
    updateStatusBar();
    updateToolbarState();
    const curTab = getActiveTab();
    if (curTab && curTab.kind === 'explorer' && getActivePane(curTab) === pane) {
        renderInspectorSlot(pane);
    }
    return true;
}

export function selectEntryInPane(pane, { name = null, id = null } = {}) {
    return selectEntriesInPane(pane, {
        names: name ? [name] : null,
        ids: (id !== null && id !== undefined) ? [id] : null
    });
}

export async function loadPaneLocation(pane, location, options = {}) {
    if (!pane || !location) return false;
    const {
        pushHistory = true,
        selectName = null,
        selectId = null,
        selectNames = null,
        selectIds = null,
        verifyChecksum = false,
        preserveFilter = false,
        preserveSelection = false,
        preserveScroll = false,
        skipPersist = false
    } = options;

    const token = (_paneLoadTokens.get(pane.id) || 0) + 1;
    _paneLoadTokens.set(pane.id, token);

    const prevKeys = preserveSelection ? new Set(pane.selectedKeys) : null;
    const prevScroll = preserveScroll ? pane.scrollTop : 0;

    pane.loading = true;
    pane.error = null;
    if (!preserveFilter) {
        pane.filter = '';
    }

    const activeTab = getActiveTab();
    const paneElBefore = getPaneDomElement(pane.id);
    if (paneElBefore && (!pane.entries || pane.entries.length === 0)) {
        _paneRenderTableArea(pane, paneElBefore, activeTab);
    }

    try {
        const res = await api.list_location({
            location: cloneLocation(location),
            verifyChecksum: !!verifyChecksum
        });

        // Ignore stale async response if a newer navigation superseded this load
        if (_paneLoadTokens.get(pane.id) !== token) {
            return false;
        }

        pane.location = cloneLocation(res.location);
        pane.parentLocation = cloneLocation(res.parentLocation);
        pane.generation = Number(res.generation || 0);
        pane.diskFreeBytes = res.diskFreeBytes ?? null;
        pane.mixMeta = res.mixMeta || null;
        pane.bagMeta = res.bagMeta || null;
        pane.entries = Array.isArray(res.entries) ? res.entries : [];
        pane.isStale = false;
        pane.staleReason = null;
        pane.loading = false;
        pane.error = null;
        pane.scrollTop = preserveScroll ? prevScroll : 0;

        if (pushHistory) {
            const cur = pane.history[pane.historyIndex];
            if (!cur || !locationsEqual(cur, pane.location)) {
                pane.history = pane.history.slice(0, pane.historyIndex + 1);
                pane.history.push(cloneLocation(pane.location));
                if (pane.history.length > 80) {
                    pane.history.shift();
                }
                pane.historyIndex = pane.history.length - 1;
            }
        } else if (pane.history.length === 0) {
            pane.history = [cloneLocation(pane.location)];
            pane.historyIndex = 0;
        } else if (pane.historyIndex >= 0 && pane.historyIndex < pane.history.length) {
            pane.history[pane.historyIndex] = cloneLocation(pane.location);
        }

        // Persist last visited disk directory, recent locations & open tab session into Advanced-MIX-Editor.ini
        if (pane.location && pane.location.kind === 'dir' && pane.location.path) {
            state.lastDir = pane.location.path;
        }
        if (!skipPersist) {
            if (pane.location) {
                recordRecentLocation(pane.location);
            }
            savePersistedState();
        }

        // Restore or reset selection
        pane.selectedKeys.clear();
        pane.focusedKey = null;
        pane.lastClickedKey = null;
        if (prevKeys && prevKeys.size > 0) {
            const validKeys = new Set(pane.entries.map(getPaneEntryKey));
            prevKeys.forEach((k) => {
                if (validKeys.has(k)) pane.selectedKeys.add(k);
            });
        }

        // Register OS watcher for this pane
        api.watch_location({ paneId: pane.id, location: pane.location }).catch((err) => {
            console.warn('[pane] watch_location failed:', err);
        });

        const curTab = getActiveTab();
        const paneEl = getPaneDomElement(pane.id);
        if (paneEl && curTab && curTab.kind === 'explorer') {
            renderPane(pane, paneEl, curTab);
        }

        if (
            (Array.isArray(selectNames) && selectNames.length > 0) ||
            (Array.isArray(selectIds) && selectIds.length > 0)
        ) {
            selectEntriesInPane(pane, { names: selectNames, ids: selectIds });
        } else if (selectName || (selectId !== null && selectId !== undefined)) {
            selectEntryInPane(pane, { name: selectName, id: selectId });
        }

        renderTabs();
        updateStatusBar();
        updateToolbarState();
        if (curTab && getActivePane(curTab) === pane) {
            renderInspectorSlot(pane);
        }
        return true;
    } catch (err) {
        if (_paneLoadTokens.get(pane.id) !== token) {
            return false;
        }
        pane.loading = false;
        pane.error = (err && err.message) ? err.message : t('pane_load_error');
        const curTab = getActiveTab();
        const paneEl = getPaneDomElement(pane.id);
        if (paneEl && curTab && curTab.kind === 'explorer') {
            renderPane(pane, paneEl, curTab);
        }
        renderTabs();
        updateStatusBar();
        updateToolbarState();
        return false;
    }
}

export async function reloadPane(pane, options = {}) {
    if (!pane || !pane.location) return false;
    const hasExplicitSelect = Boolean(
        options.selectName ||
        options.selectId !== undefined ||
        (Array.isArray(options.selectNames) && options.selectNames.length > 0) ||
        (Array.isArray(options.selectIds) && options.selectIds.length > 0)
    );
    return loadPaneLocation(pane, pane.location, {
        pushHistory: false,
        preserveFilter: true,
        preserveSelection: !hasExplicitSelect,
        preserveScroll: !hasExplicitSelect,
        selectName: options.selectName || null,
        selectId: options.selectId,
        selectNames: Array.isArray(options.selectNames) ? options.selectNames : null,
        selectIds: Array.isArray(options.selectIds) ? options.selectIds : null,
        verifyChecksum: !!options.verifyChecksum,
        skipPersist: true
    });
}

export async function navigatePaneBack(pane) {
    if (!pane || pane.historyIndex <= 0) return false;
    pane.historyIndex -= 1;
    const target = pane.history[pane.historyIndex];
    return loadPaneLocation(pane, target, { pushHistory: false });
}

export async function navigatePaneForward(pane) {
    if (!pane || !Array.isArray(pane.history) || pane.historyIndex >= pane.history.length - 1) return false;
    pane.historyIndex += 1;
    const target = pane.history[pane.historyIndex];
    return loadPaneLocation(pane, target, { pushHistory: false });
}

export async function navigatePaneUp(pane) {
    if (!pane || !pane.parentLocation) return false;
    let highlightName = null;
    if (pane.location) {
        if (isBagLocation(pane.location)) {
            highlightName = pane.location.bagName || null;
        } else if (isMixLocation(pane.location)) {
            const chain = pane.location.nestedChain || [];
            highlightName = chain.length > 0
                ? chain[chain.length - 1].name
                : basenameOfPath(pane.location.rootPath);
        } else {
            highlightName = basenameOfPath(pane.location.path);
        }
    }
    return loadPaneLocation(pane, pane.parentLocation, {
        pushHistory: true,
        selectName: highlightName
    });
}

export async function openPaneEntry(pane, entry, inNewTab = false) {
    if (!pane || !entry) return false;
    const childLoc = _paneResolveEntryChildLocation(pane, entry);
    if (!childLoc) {
        if (handleViewerDoubleClick(pane, entry)) {
            return true;
        }
        renderInspectorSlot(pane);
        return false;
    }

    if (inNewTab) {
        await openNewExplorerTab(childLoc, { activate: true, insertAfterActive: true });
        return true;
    }
    return loadPaneLocation(pane, childLoc, { pushHistory: true });
}

export function selectAllInPane(pane) {
    if (!pane) return;
    const entries = _paneGetSortedFilteredEntries(pane);
    pane.selectedKeys.clear();
    for (let i = 0; i < entries.length; i++) {
        pane.selectedKeys.add(getPaneEntryKey(entries[i]));
    }
    const paneEl = getPaneDomElement(pane.id);
    _paneSyncRowSelectionClasses(pane, paneEl);
    updateStatusBar();
    updateToolbarState();
    renderInspectorSlot(pane);
}

export function invertSelectionInPane(pane) {
    if (!pane) return;
    const entries = _paneGetSortedFilteredEntries(pane);
    const next = new Set();
    for (let i = 0; i < entries.length; i++) {
        const k = getPaneEntryKey(entries[i]);
        if (!pane.selectedKeys.has(k)) next.add(k);
    }
    pane.selectedKeys = next;
    const paneEl = getPaneDomElement(pane.id);
    _paneSyncRowSelectionClasses(pane, paneEl);
    updateStatusBar();
    updateToolbarState();
    renderInspectorSlot(pane);
}

export function deselectAllInPane(pane) {
    if (!pane) return;
    pane.selectedKeys.clear();
    pane.focusedKey = null;
    const paneEl = getPaneDomElement(pane.id);
    _paneSyncRowSelectionClasses(pane, paneEl);
    updateStatusBar();
    updateToolbarState();
    renderInspectorSlot(pane);
}

export function focusActivePaneFilter() {
    const pane = getActivePane();
    if (!pane) return false;
    const paneEl = getPaneDomElement(pane.id);
    if (!paneEl) return false;
    const input = paneEl.querySelector('.pane-filter-input');
    if (!input) return false;
    input.focus();
    input.select();
    return true;
}

/* ==========================================================================
   STALE EVENT PROPAGATION ACROSS ALL OPEN TABS / PANES
   ========================================================================== */

export function markMatchingPanesStale(rootKey, sourcePaneId = null, reason = 'externalChange') {
    const normRoot = normalizePathKey(rootKey);
    if (!normRoot) return false;

    let anyMarked = false;
    for (let i = 0; i < state.tabs.length; i++) {
        const tab = state.tabs[i];
        if (!tab || tab.kind !== 'explorer') continue;
        const candidates = [tab.leftPane, tab.rightPane, tab.savedSplitPane].filter(Boolean);
        const seen = new Set();
        for (let j = 0; j < candidates.length; j++) {
            const p = candidates[j];
            if (seen.has(p.id)) continue;
            seen.add(p.id);
            if (!p.location) continue;
            if (sourcePaneId && p.id === sourcePaneId) continue;

            if (locationRootKey(p.location) === normRoot) {
                p.isStale = true;
                p.staleReason = reason;
                anyMarked = true;
                const paneEl = getPaneDomElement(p.id);
                if (paneEl) {
                    _paneSyncStaleBanner(p, paneEl);
                }
            }
        }
    }

    if (anyMarked) {
        renderTabs();
        updateStatusBar();
    }
    return anyMarked;
}

function _paneAllUniqueExplorerPanes() {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < state.tabs.length; i++) {
        const tab = state.tabs[i];
        if (!tab || tab.kind !== 'explorer') continue;
        const candidates = [tab.leftPane, tab.rightPane, tab.savedSplitPane].filter(Boolean);
        for (let j = 0; j < candidates.length; j++) {
            const p = candidates[j];
            if (seen.has(p.id)) continue;
            seen.add(p.id);
            out.push({ pane: p, tab });
        }
    }
    return out;
}

function _paneChainMatchesIds(nestedChain, ids) {
    const chain = Array.isArray(nestedChain) ? nestedChain : [];
    const want = Array.isArray(ids) ? ids : [];
    if (chain.length !== want.length) return false;
    for (let i = 0; i < chain.length; i++) {
        if ((Number(chain[i].id) >>> 0) !== (Number(want[i]) >>> 0)) return false;
    }
    return true;
}

function _paneMatchesRemovedPayload(pane, payload, normRoot) {
    const loc = pane && pane.location;
    if (!loc) return false;
    const kind = String(payload.containerKind || '');
    if (kind === 'dir') {
        return !isMixLocation(loc) && !isBagLocation(loc) && locationRootKey(loc) === normRoot;
    }
    if (kind === 'mix') {
        return isMixLocation(loc)
            && locationRootKey(loc) === normRoot
            && _paneChainMatchesIds(loc.nestedChain, payload.nestedChainIds);
    }
    if (kind === 'bag') {
        if (!isBagLocation(loc)) return false;
        const bagMatch = String(loc.bagName || '').toLowerCase() === String(payload.bagName || '').toLowerCase();
        const idxMatch = String(loc.idxName || '').toLowerCase() === String(payload.idxName || '').toLowerCase();
        if (!bagMatch || !idxMatch) return false;
        const parent = loc.parent;
        if (!parent || locationRootKey(parent) !== normRoot) return false;
        if (isMixLocation(parent)) {
            return _paneChainMatchesIds(parent.nestedChain, payload.nestedChainIds);
        }
        return !Array.isArray(payload.nestedChainIds) || payload.nestedChainIds.length === 0;
    }
    return false;
}

/**
 * Surgically removes moved items from every matching source pane across all tabs
 * in-place without triggering a full pane reload or table flicker.
 */
export function applyRemovedItemsToMatchingPanes(payload) {
    if (!payload || !payload.rootKey) return false;
    const normRoot = normalizePathKey(payload.rootKey);
    if (!normRoot) return false;

    const kind = String(payload.containerKind || '');
    const removedIds = Array.isArray(payload.removedIds)
        ? new Set(payload.removedIds.map((id) => Number(id) >>> 0))
        : new Set();
    const rawNames = Array.isArray(payload.removedNames) ? payload.removedNames : [];
    const caseInsensitive = kind === 'bag' || normRoot.includes(':/') || normRoot.startsWith('//');
    const removedNamesExact = new Set(rawNames.map((n) => String(n || '')));
    const removedNamesLower = new Set(rawNames.map((n) => String(n || '').toLowerCase()));
    if (removedIds.size === 0 && rawNames.length === 0) return false;

    const newGen = Number.isFinite(Number(payload.generation)) ? Number(payload.generation) : 0;
    const allPanes = _paneAllUniqueExplorerPanes();
    const activeTab = getActiveTab();
    const activePane = activeTab && activeTab.kind === 'explorer' ? getActivePane(activeTab) : null;
    let anyChanged = false;
    let activeSelectionAffected = false;

    for (let i = 0; i < allPanes.length; i++) {
        const { pane: p } = allPanes[i];
        if (!_paneMatchesRemovedPayload(p, payload, normRoot)) continue;

        const prevEntries = Array.isArray(p.entries) ? p.entries : [];
        const removedKeys = new Set();
        const nextEntries = [];

        for (let k = 0; k < prevEntries.length; k++) {
            const ent = prevEntries[k];
            let matched = false;
            if (kind === 'mix') {
                matched = ent && ent.id !== null && ent.id !== undefined && removedIds.has(Number(ent.id) >>> 0);
            } else if (ent && ent.name) {
                matched = caseInsensitive
                    ? removedNamesLower.has(String(ent.name).toLowerCase())
                    : removedNamesExact.has(String(ent.name));
            }
            if (matched) {
                removedKeys.add(getPaneEntryKey(ent));
            } else {
                nextEntries.push(ent);
            }
        }

        const wasStale = Boolean(p.isStale);
        p.isStale = false;
        p.staleReason = null;
        if (newGen > 0) {
            p.generation = Math.max(Number(p.generation || 0), newGen);
        }

        if (removedKeys.size === 0 && !wasStale) continue;
        anyChanged = true;

        if (removedKeys.size > 0) {
            // Supersede any in-flight silent refresh started before these items were removed.
            _paneSilentRefreshTokens.set(p.id, (_paneSilentRefreshTokens.get(p.id) || 0) + 1);
            p.entries = nextEntries;
            if (p.mixMeta && Number.isFinite(Number(p.mixMeta.fileCount))) {
                p.mixMeta.fileCount = Math.max(0, Number(p.mixMeta.fileCount) - removedKeys.size);
            }
            if (p.bagMeta && Number.isFinite(Number(p.bagMeta.soundCount))) {
                p.bagMeta.soundCount = Math.max(0, Number(p.bagMeta.soundCount) - removedKeys.size);
            }
            removedKeys.forEach((rk) => {
                if (p.selectedKeys.delete(rk) && activePane && p.id === activePane.id) {
                    activeSelectionAffected = true;
                }
            });
            if (p.focusedKey && removedKeys.has(p.focusedKey)) p.focusedKey = null;
            if (p.lastClickedKey && removedKeys.has(p.lastClickedKey)) p.lastClickedKey = null;
        }

        const paneEl = getPaneDomElement(p.id);
        if (paneEl) {
            _paneSyncStaleBanner(p, paneEl);
            if (removedKeys.size > 0) {
                const expectedVisible = _paneGetSortedFilteredEntries(p);
                const tbody = paneEl.querySelector('.file-table tbody');
                const wrap = paneEl.querySelector('.file-table-wrap');
                if (tbody) {
                    const rows = tbody.querySelectorAll('tr[data-entry-key]');
                    let remainingVisible = 0;
                    for (let r = 0; r < rows.length; r++) {
                        const rowEl = rows[r];
                        const rKey = rowEl.getAttribute('data-entry-key');
                        if (removedKeys.has(rKey)) {
                            rowEl.remove();
                        } else {
                            rowEl.setAttribute('data-entry-idx', String(remainingVisible));
                            remainingVisible += 1;
                        }
                    }
                    if (remainingVisible !== expectedVisible.length) {
                        const prevScroll = wrap ? wrap.scrollTop : p.scrollTop;
                        _paneRenderTableRows(p, paneEl, activeTab);
                        if (wrap) wrap.scrollTop = prevScroll;
                    } else {
                        _paneUpdateFilterCount(p, paneEl, expectedVisible.length, p.entries.length);
                        _paneSyncHeaderCheckbox(p, paneEl);
                        if (wrap && expectedVisible.length === 0 && !wrap.querySelector('.pane-empty-state')) {
                            const hasFilter = !!(p.filter && p.filter.trim());
                            const inMix = isMixLocation(p.location);
                            const inBag = isBagLocation(p.location);
                            const emptyEl = document.createElement('div');
                            emptyEl.className = 'pane-empty-state';
                            emptyEl.innerHTML = `
                                <div class="pane-empty-icon">${hasFilter ? ICONS.filter : (inBag ? ICONS.bag : (inMix ? ICONS.mix : ICONS.folder))}</div>
                                <div class="pane-empty-title">${escapeHtml(hasFilter ? t('pane_empty_filter_title') : (inBag ? t('bag_empty_title') : (inMix ? t('pane_empty_mix_title') : t('pane_empty_dir_title'))))}</div>
                                <div class="pane-empty-sub">${escapeHtml(hasFilter ? t('pane_empty_filter_sub') : (inBag ? t('bag_empty_sub') : t('pane_empty_sub')))}</div>
                            `;
                            wrap.appendChild(emptyEl);
                        }
                    }
                } else {
                    _paneUpdateFilterCount(p, paneEl, expectedVisible.length, p.entries.length);
                }
            }
        }
    }

    if (anyChanged) {
        renderTabs();
        updateStatusBar();
        updateToolbarState();
        if (activeSelectionAffected && activePane) {
            renderInspectorSlot(activePane);
        }
    }
    return anyChanged;
}

async function _paneSilentRefresh(pane) {
    if (!pane || !pane.location) return false;
    const token = (_paneSilentRefreshTokens.get(pane.id) || 0) + 1;
    _paneSilentRefreshTokens.set(pane.id, token);
    const loadTokenAtStart = _paneLoadTokens.get(pane.id) || 0;
    const reqLoc = cloneLocation(pane.location);

    let res;
    try {
        res = await api.list_location({
            location: reqLoc,
            verifyChecksum: false
        });
    } catch (_) {
        return false;
    }

    if (_paneSilentRefreshTokens.get(pane.id) !== token) return false;
    if ((_paneLoadTokens.get(pane.id) || 0) !== loadTokenAtStart) return false;
    if (!pane.location || !locationsEqual(pane.location, reqLoc)) return false;

    const prevByKey = new Map();
    if (Array.isArray(pane.entries)) {
        for (let i = 0; i < pane.entries.length; i++) {
            prevByKey.set(getPaneEntryKey(pane.entries[i]), pane.entries[i]);
        }
    }

    const nextRawEntries = Array.isArray(res.entries) ? res.entries : [];
    pane.generation = Number(res.generation || pane.generation || 0);
    pane.diskFreeBytes = res.diskFreeBytes ?? pane.diskFreeBytes;
    pane.mixMeta = res.mixMeta || null;
    pane.bagMeta = res.bagMeta || null;
    pane.isStale = false;
    pane.staleReason = null;

    // Preserve object identities where keys match so bound row handlers stay fresh on metadata-only patches.
    const mergedEntries = nextRawEntries.map((fresh) => {
        const k = getPaneEntryKey(fresh);
        const existing = prevByKey.get(k);
        if (existing) {
            Object.assign(existing, fresh);
            return existing;
        }
        return fresh;
    });
    pane.entries = mergedEntries;

    const validKeys = new Set(pane.entries.map(getPaneEntryKey));
    let selectionChanged = false;
    Array.from(pane.selectedKeys).forEach((k) => {
        if (!validKeys.has(k)) {
            pane.selectedKeys.delete(k);
            selectionChanged = true;
        }
    });
    if (pane.focusedKey && !validKeys.has(pane.focusedKey)) pane.focusedKey = null;
    if (pane.lastClickedKey && !validKeys.has(pane.lastClickedKey)) pane.lastClickedKey = null;

    const paneEl = getPaneDomElement(pane.id);
    if (paneEl) {
        _paneSyncStaleBanner(pane, paneEl);
        const nextVisible = _paneGetSortedFilteredEntries(pane);
        const tbody = paneEl.querySelector('.file-table tbody');
        const wrap = paneEl.querySelector('.file-table-wrap');
        const domRows = tbody ? tbody.querySelectorAll('tr[data-entry-key]') : null;
        const hasEmptyEl = Boolean(wrap && wrap.querySelector('.pane-empty-state'));
        const emptyStateMatches = (nextVisible.length === 0) === hasEmptyEl;
        let sameDomOrder = Boolean(domRows && domRows.length === nextVisible.length && emptyStateMatches);
        if (sameDomOrder) {
            for (let i = 0; i < nextVisible.length; i++) {
                if (domRows[i].getAttribute('data-entry-key') !== getPaneEntryKey(nextVisible[i])) {
                    sameDomOrder = false;
                    break;
                }
            }
        }

        if (sameDomOrder) {
            // Fast path: patch only changed size/modified/offset cells in-place with zero flicker.
            for (let i = 0; i < nextVisible.length; i++) {
                const ent = nextVisible[i];
                const rowEl = domRows[i];
                const sizeCell = rowEl.querySelector('.col-size');
                if (sizeCell) {
                    const nextSize = ent.isDir ? '—' : formatBytes(ent.size);
                    if (sizeCell.textContent !== nextSize) sizeCell.textContent = nextSize;
                }
                const modCell = rowEl.querySelector('.col-modified');
                if (modCell) {
                    const nextMod = formatDate(ent.modifiedMs);
                    if (modCell.textContent !== nextMod) modCell.textContent = nextMod;
                }
                const offCell = rowEl.querySelector('.col-offset');
                if (offCell) {
                    const nextOff = (ent.offset !== null && ent.offset !== undefined)
                        ? `0x${Number(ent.offset).toString(16).toUpperCase().padStart(8, '0')}`
                        : '';
                    if (offCell.textContent !== nextOff) offCell.textContent = nextOff;
                }
            }
            _paneUpdateFilterCount(pane, paneEl, nextVisible.length, pane.entries.length);
            _paneSyncHeaderCheckbox(pane, paneEl);
        } else {
            const activeTab = getActiveTab();
            const prevScroll = wrap ? wrap.scrollTop : pane.scrollTop;
            _paneRenderTableRows(pane, paneEl, activeTab);
            if (wrap) wrap.scrollTop = prevScroll;
        }
    }

    renderTabs();
    updateStatusBar();
    updateToolbarState();
    const curTab = getActiveTab();
    if (selectionChanged && curTab && curTab.kind === 'explorer' && getActivePane(curTab) === pane) {
        renderInspectorSlot(pane);
    }
    return true;
}

export function handleLocationStaleEvent(payload) {
    if (!payload || !payload.rootKey) return false;
    const reason = String(payload.reason || 'externalChange');
    const sourcePaneId = payload.sourcePaneId || null;

    // External disk/watcher modifications keep the safety stale banner.
    if (reason === 'externalChange' || reason === 'staleGeneration') {
        const marked = markMatchingPanesStale(payload.rootKey, sourcePaneId, reason);
        if (marked) renderTabs();
        return marked;
    }

    // Internal AME mutations silently sync matching sibling panes/tabs without flashing a stale banner.
    const normRoot = normalizePathKey(payload.rootKey);
    if (!normRoot) return false;
    const allPanes = _paneAllUniqueExplorerPanes();
    let anySynced = false;
    for (let i = 0; i < allPanes.length; i++) {
        const { pane: p } = allPanes[i];
        if (!p.location) continue;
        if (sourcePaneId && p.id === sourcePaneId) continue;
        if (locationRootKey(p.location) === normRoot) {
            anySynced = true;
            _paneSilentRefresh(p);
        }
    }
    return anySynced;
}

export function clearAllDragHighlights() {
    document
        .querySelectorAll('.drag-drop-target, .row-drag-over, .drag-file-over')
        .forEach((el) => {
            el.classList.remove('drag-drop-target', 'row-drag-over', 'drag-file-over');
        });
}

/* ==========================================================================
   MODULAR INTERACTIVE INSPECTOR SLOT (READY FOR FUTURE TOOLS & EDITORS)
   ========================================================================== */

let _paneLastInspectorSig = null;

function _paneComputeInspectorSignature(pane, selected, profileLabel) {
    const loc = pane.location;
    let locKey;
    if (isBagLocation(loc)) {
        const p = loc.parent;
        const pKey = isMixLocation(p)
            ? `mix:${normalizePathKey(p.rootPath)}:${(p.nestedChain || []).map((s) => Number(s.id) >>> 0).join('/')}`
            : `dir:${normalizePathKey(p ? p.path : '')}`;
        locKey = `bag:${pKey}::${String(loc.bagName || '').toLowerCase()}/${String(loc.idxName || '').toLowerCase()}`;
    } else if (isMixLocation(loc)) {
        locKey = `mix:${normalizePathKey(loc.rootPath)}:${(loc.nestedChain || []).map((s) => Number(s.id) >>> 0).join('/')}`;
    } else {
        locKey = `dir:${normalizePathKey(loc.path)}`;
    }
    const m = pane.mixMeta;
    const bm = pane.bagMeta;
    const metaKey = bm
        ? `bag:${bm.soundCount ?? ''}:${bm.usedBytes ?? ''}:${bm.deadBytes ?? ''}`
        : (m
            ? `${m.entryCount ?? ''}:${m.checksumValid ?? ''}:${m.hasStructuralAnomalies ? 1 : 0}:${m.recoveredLmdNamesCount || 0}`
            : `${(pane.entries || []).length}`);
    const selKey = selected.length === 1
        ? `1:${getPaneEntryKey(selected[0])}:${selected[0].size ?? ''}:${selected[0].modifiedMs ?? ''}`
        : `${selected.length}:${selected.map(getPaneEntryKey).slice(0, 64).join('|')}`;
    let overrideSig = '';
    if (selected.length === 1 && state.inspectorViewerOverride) {
        const curEntryKey = _paneGetInspectorEntryKey(pane, selected[0]);
        if (state.inspectorViewerOverride.key === curEntryKey && state.inspectorViewerOverride.viewerId) {
            overrideSig = state.inspectorViewerOverride.viewerId;
        }
    }
    let pipSig = '';
    if (selected.length === 1 && selected[0] && !selected[0].isDir) {
        const effViewer = overrideSig
            ? findViewerById(overrideSig)
            : findViewerForEntry(selected[0], pane);
        if (effViewer) {
            const openPip = findPipByTarget(pane.location, selected[0], effViewer.id);
            if (openPip) {
                pipSig = `${openPip.id}:${openPip.minimized ? 'min' : 'vis'}`;
            }
        }
    }
    return `${getCurrentLanguage()}|${pane.id}|${locKey}|g${pane.generation || 0}|${metaKey}|${state.prefs.sizeFormat || 'auto'}|${profileLabel || ''}|${selKey}|ov:${overrideSig}|pip:${pipSig}`;
}

function _paneSetInspectorPipBtnState(visible, active = false) {
    const pipBtn = document.getElementById('inspectorPipBtn');
    if (!pipBtn) return;
    pipBtn.hidden = !visible;
    pipBtn.classList.toggle('active', !!(visible && active));
}

export async function openActiveInspectorInPip(pane) {
    if (!pane || !pane.location) return null;
    const selected = getSelectedEntries(pane);
    if (selected.length !== 1) return null;
    const entry = selected[0];
    if (!entry || entry.isDir) return null;

    const entryKey = _paneGetInspectorEntryKey(pane, entry);
    const forcedId = (state.inspectorViewerOverride && state.inspectorViewerOverride.key === entryKey)
        ? (state.inspectorViewerOverride.viewerId || null)
        : null;
    const activeViewer = forcedId ? findViewerById(forcedId) : findViewerForEntry(entry, pane);
    if (!activeViewer) return null;

    const opened = await openPipWindow({ pane, entry, forcedViewerId: forcedId });
    renderInspectorSlot(pane, false);
    return opened;
}

export async function revealTargetInPane(pane, location, entry = null) {
    if (!location) return null;

    let targetTab = null;
    let targetPane = null;
    let targetSide = 'left';

    if (pane && pane.location && locationsEqual(pane.location, location)) {
        for (let i = 0; i < state.tabs.length; i++) {
            const tObj = state.tabs[i];
            if (!tObj || tObj.kind !== 'explorer') continue;
            if (tObj.leftPane && tObj.leftPane.id === pane.id) {
                targetTab = tObj;
                targetPane = tObj.leftPane;
                targetSide = 'left';
                break;
            }
            if (tObj.splitEnabled && tObj.rightPane && tObj.rightPane.id === pane.id) {
                targetTab = tObj;
                targetPane = tObj.rightPane;
                targetSide = 'right';
                break;
            }
        }
    }

    if (!targetPane) {
        for (let i = 0; i < state.tabs.length; i++) {
            const tObj = state.tabs[i];
            if (!tObj || tObj.kind !== 'explorer') continue;
            if (tObj.leftPane && tObj.leftPane.location && locationsEqual(tObj.leftPane.location, location)) {
                targetTab = tObj;
                targetPane = tObj.leftPane;
                targetSide = 'left';
                break;
            }
            if (tObj.splitEnabled && tObj.rightPane && tObj.rightPane.location && locationsEqual(tObj.rightPane.location, location)) {
                targetTab = tObj;
                targetPane = tObj.rightPane;
                targetSide = 'right';
                break;
            }
        }
    }

    if (!targetPane) {
        const curTab = getActiveTab();
        if (curTab && curTab.kind === 'explorer') {
            targetTab = curTab;
            const paneInCur = !!(pane && (
                (curTab.leftPane && curTab.leftPane.id === pane.id)
                || (curTab.splitEnabled && curTab.rightPane && curTab.rightPane.id === pane.id)
            ));
            targetPane = paneInCur ? pane : (getActivePane() || curTab.leftPane);
            targetSide = (curTab.splitEnabled && curTab.rightPane && targetPane && curTab.rightPane.id === targetPane.id)
                ? 'right'
                : 'left';
        } else {
            const firstExplorer = state.tabs.find((tObj) => tObj && tObj.kind === 'explorer' && tObj.leftPane);
            if (firstExplorer) {
                targetTab = firstExplorer;
                targetPane = firstExplorer.leftPane;
                targetSide = 'left';
            }
        }
    }

    if (!targetTab || !targetPane) return null;

    let workspaceDirty = false;
    if (state.activeTabId !== targetTab.id) {
        state.activeTabId = targetTab.id;
        workspaceDirty = true;
    }
    if (targetTab.activePaneSide !== targetSide) {
        targetTab.activePaneSide = targetSide;
        workspaceDirty = true;
    }
    if (workspaceDirty) {
        renderTabs();
        renderActiveTabWorkspace();
    }

    const selName = entry && entry.name ? entry.name : null;
    const selId = (entry && entry.id !== null && entry.id !== undefined) ? entry.id : null;

    if (!targetPane.location || !locationsEqual(targetPane.location, location)) {
        await loadPaneLocation(targetPane, cloneLocation(location), {
            selectName: selName,
            selectId: selId
        });
    } else if (selName || selId !== null) {
        selectEntryInPane(targetPane, { name: selName, id: selId });
    }

    return targetPane;
}

export function renderInspectorSlot(pane, force = false) {
    const drawer = document.getElementById('inspectorDrawer');
    const body = document.getElementById('inspectorBody');
    if (!drawer || !body) return;
    if (drawer.classList.contains('collapsed')) {
        _paneLastInspectorSig = null;
        delete body.dataset.inspRendered;
        _paneSetInspectorPipBtnState(false, false);
        cleanupRegisteredViewers();
        return;
    }

    if (getDrawerMode() === 'tasks') {
        return;
    }

    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer' || !pane || !pane.location) {
        _paneLastInspectorSig = null;
        delete body.dataset.inspRendered;
        _paneSetInspectorPipBtnState(false, false);
        cleanupRegisteredViewers();
        return;
    }

    const inMix = isMixLocation(pane.location);
    const inBag = isBagLocation(pane.location);
    const selected = getSelectedEntries(pane);
    const profile = resolveProfileForLocation(pane.location);
    const profileLabel = profile
        ? (profile.game && profile.game !== 'other'
            ? `${profile.name} (${_paneGetGameShort(profile.game)})`
            : profile.name)
        : null;

    const sig = _paneComputeInspectorSignature(pane, selected, profileLabel);
    if (!force && sig === _paneLastInspectorSig && body.dataset.inspRendered === '1') {
        if (selected.length === 1 && !selected[0].isDir) {
            const curEntry = selected[0];
            const curKey = _paneGetInspectorEntryKey(pane, curEntry);
            const curForcedId = (state.inspectorViewerOverride && state.inspectorViewerOverride.key === curKey)
                ? (state.inspectorViewerOverride.viewerId || null)
                : null;
            const curViewer = curForcedId ? findViewerById(curForcedId) : findViewerForEntry(curEntry, pane);
            if (curViewer) {
                const curPip = findPipByTarget(pane.location, curEntry, curViewer.id);
                _paneSetInspectorPipBtnState(true, !!curPip);
            } else {
                _paneSetInspectorPipBtnState(false, false);
            }
        } else {
            _paneSetInspectorPipBtnState(false, false);
        }
        return;
    }
    _paneLastInspectorSig = sig;
    body.dataset.inspRendered = '1';
    cleanupRegisteredViewers();

    if (selected.length === 0) {
        _paneSetInspectorPipBtnState(false, false);
        const locTitle = inBag
            ? (pane.bagMeta ? pane.bagMeta.displayName : (pane.location.bagName || 'BAG'))
            : (inMix
                ? (pane.mixMeta ? pane.mixMeta.displayName : basenameOfPath(pane.location.rootPath))
                : (basenameOfPath(pane.location.path) || pane.location.path));
        const rows = [];
        if (profileLabel) rows.push([t('pane_insp_context'), profileLabel]);
        if (inBag) {
            rows.push([t('pane_insp_path'), _paneFormatBagTooltip(pane.location)]);
            const bm = pane.bagMeta;
            if (bm) {
                rows.push([t('bag_summary_pair'), `${bm.bagName || pane.location.bagName} + ${bm.idxName || pane.location.idxName}`]);
                rows.push([t('bag_summary_sounds'), String(bm.soundCount ?? pane.entries.length)]);
                rows.push([t('bag_summary_codecs'), t('bag_summary_codecs_val', { pcm: Number(bm.pcmCount || 0), ima: Number(bm.imaCount || 0) })]);
                rows.push([t('bag_summary_payload'), `${formatBytes(bm.usedBytes || 0)} (${formatBytes(bm.bagSize || 0)} .bag / ${formatBytes(bm.idxSize || 0)} .idx)`]);
                if (Number(bm.deadBytes || 0) > 0) {
                    rows.push([t('bag_summary_dead'), formatBytes(bm.deadBytes)]);
                }
            } else {
                rows.push([t('bag_summary_sounds'), String(pane.entries.length)]);
            }
        } else {
            rows.push([t('pane_insp_path'), inMix ? pane.location.rootPath : pane.location.path]);
            if (inMix && pane.mixMeta) {
                const m = pane.mixMeta;
                const locale = getCurrentLanguage() || 'en';
                rows.push([t('pane_insp_game'), _paneGetGameLong(m.game)]);
                rows.push([t('pane_insp_entries'), String(m.entryCount ?? pane.entries.length)]);
                rows.push([t('pane_insp_mix_size'), `${formatBytes(m.fileSize)} (${formatBytes(m.fileSize, 'bytes')})`]);
                if (Number(m.dataSize || 0) > Number(m.fileSize || 0)) {
                    rows.push([t('pane_insp_structure'), t('pane_insp_mix_payload_mismatch', { data: formatBytes(m.dataSize) })]);
                }
                rows.push([t('pane_insp_encrypted'), m.isEncrypted ? t('pane_insp_enc_yes') : t('pane_insp_no')]);
                rows.push(['SHA-1', m.hasChecksum ? (m.checksumValid === true ? t('pane_insp_sha_valid') : (m.checksumValid === false ? t('pane_insp_sha_invalid') : t('pane_insp_present'))) : t('pane_insp_no')]);
                rows.push(['LMD', m.hasLmd ? t('pane_insp_present') : t('pane_insp_absent')]);
                if (m.hasStructuralAnomalies) {
                    rows.push([t('pane_insp_structure'), t('pane_insp_anomalies_detected')]);
                }
                if (Number(m.recoveredLmdNamesCount || 0) > 0) {
                    rows.push([t('pane_insp_lmd_rescued'), t('pane_insp_names_count', { count: m.recoveredLmdNamesCount })]);
                }
            } else {
                rows.push([t('pane_insp_items'), String(pane.entries.length)]);
            }
        }

        body.innerHTML = `
            <div class="inspector-card">
                <div class="inspector-card-title">${escapeHtml(locTitle)}</div>
                <div class="inspector-meta-grid">
                    ${rows.map(([k, v]) => `
                        <span class="inspector-meta-key">${escapeHtml(k)}</span>
                        <span class="inspector-meta-val">${escapeHtml(v)}</span>
                    `).join('')}
                </div>
            </div>
        `;
    } else if (selected.length > 1) {
        _paneSetInspectorPipBtnState(false, false);
        const allMaps = selected.every((e) => e && !e.isDir && /\.(map|mpr|yrm|mmx)$/i.test(String(e.name || '')));
        const twoFnts = selected.length === 2
            && selected.every((e) => e && !e.isDir && /\.fnt$/i.test(String(e.name || '')));
        if (allMaps && typeof renderBatchMapInspector === 'function') {
            body.innerHTML = '<div id="inspectorToolSlot" class="inspector-tool-slot"></div>';
            const mountEl = document.getElementById('inspectorToolSlot');
            if (mountEl) {
                renderBatchMapInspector(pane, selected, mountEl);
            }
        } else if (twoFnts && typeof renderFntCompareInspector === 'function') {
            body.innerHTML = '<div id="inspectorToolSlot" class="inspector-tool-slot"></div>';
            const mountEl = document.getElementById('inspectorToolSlot');
            if (mountEl) {
                renderFntCompareInspector(pane, selected[0], selected[1], mountEl);
            }
        } else {
            const totalSize = selected.reduce((sum, e) => sum + (e.isDir ? 0 : (Number(e.size) || 0)), 0);
            const containerLbl = inBag
                ? t('inspector_container_bag')
                : (inMix ? t('pane_insp_container_mix') : t('pane_insp_container_dir'));
            body.innerHTML = `
                <div class="inspector-card">
                    <div class="inspector-card-title">${escapeHtml(t('pane_insp_multi_title', { count: selected.length }))}</div>
                    <div class="inspector-meta-grid">
                        <span class="inspector-meta-key">${escapeHtml(t('pane_insp_total_size'))}</span>
                        <span class="inspector-meta-val">${escapeHtml(formatBytes(totalSize))}</span>
                        <span class="inspector-meta-key">${escapeHtml(t('pane_insp_container'))}</span>
                        <span class="inspector-meta-val">${escapeHtml(containerLbl)}</span>
                        ${profileLabel ? `<span class="inspector-meta-key">${escapeHtml(t('pane_insp_context'))}</span><span class="inspector-meta-val">${escapeHtml(profileLabel)}</span>` : ''}
                    </div>
                </div>
            `;
        }
    } else {
        const entry = selected[0];
        const locale = getCurrentLanguage() || 'en';
        const entryKey = _paneGetInspectorEntryKey(pane, entry);
        if (state.inspectorViewerOverride && state.inspectorViewerOverride.key !== entryKey) {
            state.inspectorViewerOverride = null;
        }
        const forcedId = (!entry.isDir && state.inspectorViewerOverride && state.inspectorViewerOverride.key === entryKey)
            ? (state.inspectorViewerOverride.viewerId || null)
            : null;
        const autoViewer = !entry.isDir ? findViewerForEntry(entry, pane) : null;
        const activeViewer = !entry.isDir ? (forcedId ? findViewerById(forcedId) : autoViewer) : null;
        const hasViewer = !!activeViewer;

        let modeBarHtml = '';
        if (!entry.isDir) {
            const selectable = getInspectAsViewers();
            if (Array.isArray(selectable) && selectable.length > 0) {
                const autoLabel = (autoViewer && autoViewer.labelKey)
                    ? t('insp_view_as_auto_detected', { type: t(autoViewer.labelKey) })
                    : t('insp_view_as_auto');
                const optsHtml = [
                    `<option value="" ${!forcedId ? 'selected' : ''}>${escapeHtml(autoLabel)}</option>`,
                    ...selectable.map((v) =>
                        `<option value="${escapeHtml(v.id)}" ${forcedId === v.id ? 'selected' : ''}>${escapeHtml(_paneGetViewerLabel(v))}</option>`
                    )
                ].join('');
                modeBarHtml = `
                    <div class="inspector-mode-bar">
                        <span class="inspector-mode-label">${escapeHtml(t('insp_view_as_label'))}</span>
                        <select class="inspector-mode-select" data-insp-mode-select data-tooltip="${escapeHtml(t('tt_insp_view_as'))}">
                            ${optsHtml}
                        </select>
                    </div>
                `;
            }
        }

        const rows = buildInspectorFileMetaRows(pane, entry, { includeType: true });

        const metaCardHtml = `
            <div class="inspector-card">
                <div class="inspector-card-title">${escapeHtml(entry.name)}</div>
                <div class="inspector-meta-grid">
                    ${rows.map(([k, v]) => `
                        <span class="inspector-meta-key">${escapeHtml(k)}</span>
                        <span class="inspector-meta-val">${escapeHtml(v)}</span>
                    `).join('')}
                </div>
            </div>
        `;

        if (hasViewer) {
            const existingPip = findPipByTarget(pane.location, entry, activeViewer.id);
            _paneSetInspectorPipBtnState(true, !!existingPip);
            const hideBottomMeta = Boolean(activeViewer && activeViewer.includesFileMeta && !existingPip);
            body.innerHTML = `
                ${modeBarHtml}
                <div id="inspectorToolSlot"></div>
                ${hideBottomMeta ? '' : metaCardHtml}
            `;
            const toolSlot = body.querySelector('#inspectorToolSlot');
            if (toolSlot) {
                if (existingPip) {
                    renderPipDockCard(toolSlot, existingPip);
                } else {
                    renderRegisteredInspector(pane, entry, toolSlot, forcedId);
                }
            }
        } else {
            _paneSetInspectorPipBtnState(false, false);
            body.innerHTML = `
                ${modeBarHtml}
                ${metaCardHtml}
            `;
        }

        const modeSel = body.querySelector('[data-insp-mode-select]');
        if (modeSel) {
            modeSel.addEventListener('change', () => {
                const chosen = modeSel.value || null;
                state.inspectorViewerOverride = chosen ? { key: entryKey, viewerId: chosen } : null;
                renderInspectorSlot(pane, true);
            });
        }
    }

    refreshTooltips(body);
}
