/**
 * Advanced MIX Editor — Search Tab Controller
 * Always case-insensitive wildcard (*, ?, ;) + Hex ID + optional RegEx search,
 * persistent History & ★ Favorites (Advanced-MIX-Editor.ini), Scope Chips Bar
 * with 1-click pills / Saved Paths & Aliases / Presets / Drag-Drop, and real-time
 * streaming Grouped & Flat results.
 */

import { ICONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    locationKey,
    normalizePathKey,
    getActiveTab,
    getActivePane,
    formatBytes,
    savePersistedState
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    updateStatusBar,
    showContextMenu
} from '../core/ui.js';
import { showSavePresetDialog, showGameProfilesDialog } from '../dialogs/index.js';
import {
    basenameOfPath,
    joinDiskPath,
    copySearchHit,
    extractSearchHitToFolder
} from './operations.js';
import {
    loadPaneLocation,
    selectEntryInPane
} from './pane.js';
import {
    openNewExplorerTab,
    switchTab,
    findTabForLocation,
    renderTabs,
    getLastExplorerTab
} from './tabs.js';

let _searchIdSeq = 0;
let _searchRenderRaf = null;
const _searchPendingRenderTabs = new Set();
const _SEARCH_MAX_RENDER_ROWS = 4000;

function _searchNextId() {
    _searchIdSeq += 1;
    return `srch_${Date.now().toString(36)}_${_searchIdSeq}`;
}

function _searchScopeKey(scope) {
    if (!scope || typeof scope !== 'object') return '';
    if (scope.kind === 'mix') {
        const root = normalizePathKey(scope.rootPath);
        const chain = Array.isArray(scope.nestedChain)
            ? scope.nestedChain.map((s) => `${Number(s.id) >>> 0}`).join('/')
            : '';
        return `mix:${root}::${chain}`;
    }
    return `dir:${normalizePathKey(scope.path)}`;
}

export function buildScopeFromLocation(loc) {
    if (!loc || typeof loc !== 'object') return null;
    if (loc.kind === 'bag') {
        return loc.parent ? buildScopeFromLocation(loc.parent) : null;
    }
    if (loc.kind === 'mix') {
        return {
            kind: 'mix',
            rootPath: String(loc.rootPath || ''),
            nestedChain: Array.isArray(loc.nestedChain)
                ? loc.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
                : [],
            includeNested: true
        };
    }
    return {
        kind: 'dir',
        path: String(loc.path || ''),
        recursive: true,
        includeMixes: true
    };
}

function _searchScopeLabel(scope) {
    if (!scope) return '';
    if (scope.kind === 'mix') {
        const rootName = basenameOfPath(scope.rootPath) || scope.rootPath;
        if (Array.isArray(scope.nestedChain) && scope.nestedChain.length > 0) {
            return `${rootName} › ${scope.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')}`;
        }
        return rootName;
    }
    return basenameOfPath(scope.path) || scope.path;
}

function _searchScopeTooltip(scope) {
    if (!scope) return '';
    if (scope.kind === 'mix') {
        const nested = Array.isArray(scope.nestedChain) && scope.nestedChain.length > 0
            ? t('search_scope_nested_suffix', {
                chain: scope.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
            })
            : '';
        return t('search_scope_mix_tip', { path: scope.rootPath, nested });
    }
    return t('search_scope_dir_tip', { path: scope.path });
}

function _searchHasScope(tab, scope) {
    if (!tab || !scope || !Array.isArray(tab.scopes)) return false;
    const k = _searchScopeKey(scope);
    if (!k) return false;
    return tab.scopes.some((s) => _searchScopeKey(s) === k);
}

function _searchAddScopeUnique(tab, scope) {
    if (!tab || !scope) return false;
    if (!Array.isArray(tab.scopes)) tab.scopes = [];
    const k = _searchScopeKey(scope);
    if (!k) return false;
    if (tab.scopes.some((s) => _searchScopeKey(s) === k)) {
        return false;
    }
    tab.scopes.push(scope);
    return true;
}

function _searchCollectActivePaneScope() {
    const expTab = getLastExplorerTab();
    const pane = expTab ? getActivePane(expTab) : null;
    if (pane && pane.location) {
        return buildScopeFromLocation(pane.location);
    }
    return null;
}

function _searchCollectAllOpenTabsScopes() {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < state.tabs.length; i++) {
        const tabItem = state.tabs[i];
        if (!tabItem || tabItem.kind !== 'explorer') continue;
        const panes = [tabItem.leftPane, tabItem.splitEnabled ? tabItem.rightPane : null].filter(Boolean);
        for (let j = 0; j < panes.length; j++) {
            const loc = panes[j].location;
            if (!loc) continue;
            const sc = buildScopeFromLocation(loc);
            const k = _searchScopeKey(sc);
            if (k && !seen.has(k)) {
                seen.add(k);
                out.push(sc);
            }
        }
    }
    return out;
}

function _searchResolveEffectiveScopes(tab) {
    const out = [];
    const seen = new Set();
    const pushUnique = (sc) => {
        if (!sc) return;
        const k = _searchScopeKey(sc);
        if (k && !seen.has(k)) {
            seen.add(k);
            out.push(sc);
        }
    };

    if (tab.useAllTabsScope) {
        const allTabs = _searchCollectAllOpenTabsScopes();
        for (let i = 0; i < allTabs.length; i++) pushUnique(allTabs[i]);
    }
    if (Array.isArray(tab.scopes)) {
        for (let i = 0; i < tab.scopes.length; i++) {
            const s = tab.scopes[i];
            if (s.kind === 'mix') {
                pushUnique({
                    kind: 'mix',
                    rootPath: s.rootPath,
                    nestedChain: Array.isArray(s.nestedChain) ? s.nestedChain : [],
                    includeNested: s.includeNested !== false
                });
            } else {
                pushUnique({
                    kind: 'dir',
                    path: s.path,
                    recursive: s.recursive !== false,
                    includeMixes: s.includeMixes !== false
                });
            }
        }
    }
    return out;
}

function _searchRecordHistory(tab, effectiveScopes) {
    const q = String(tab.query || '').trim();
    if (!q) return;

    if (!Array.isArray(state.searchHistory)) state.searchHistory = [];
    const qLower = q.toLowerCase();
    const existingIdx = state.searchHistory.findIndex(
        (h) =>
            String(h.query || '').toLowerCase() === qLower &&
            !!h.useRegex === !!tab.useRegex &&
            (h.includeNestedMix !== false) === (tab.includeNestedMix !== false)
    );

    let wasFavorite = false;
    let existingId = null;
    if (existingIdx >= 0) {
        wasFavorite = !!state.searchHistory[existingIdx].favorite;
        existingId = state.searchHistory[existingIdx].id;
        state.searchHistory.splice(existingIdx, 1);
    }

    state.searchHistory.unshift({
        id: existingId || `hist_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        query: q,
        useRegex: !!tab.useRegex,
        includeNestedMix: tab.includeNestedMix !== false,
        favorite: wasFavorite,
        timestamp: Date.now(),
        scopes: effectiveScopes.slice(0, 12).map((s) =>
            s.kind === 'mix'
                ? { kind: 'mix', rootPath: s.rootPath, nestedChain: s.nestedChain || [], includeNested: s.includeNested !== false }
                : { kind: 'dir', path: s.path, recursive: s.recursive !== false, includeMixes: s.includeMixes !== false }
        )
    });

    // Keep all favorites + up to 50 recent non-favorites
    const favs = state.searchHistory.filter((h) => h.favorite);
    const nonFavs = state.searchHistory.filter((h) => !h.favorite).slice(0, 50);
    state.searchHistory = [...favs, ...nonFavs].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    savePersistedState();
}

/* ==========================================================================
   START / CANCEL / STREAMING EVENTS
   ========================================================================== */

export async function startSearchInTab(tab) {
    if (!tab || tab.kind !== 'search') return;

    const q = String(tab.query || '').trim();
    if (!q) {
        showNotification(t('search_enter_pattern'), 'warning', 3200);
        return;
    }

    let scopes = _searchResolveEffectiveScopes(tab);
    if (scopes.length === 0) {
        // Fallback: materialize the last active explorer pane as an explicit scope chip if none selected yet
        const fallback = _searchCollectActivePaneScope();
        if (fallback) {
            _searchAddScopeUnique(tab, fallback);
            savePersistedState();
            scopes = _searchResolveEffectiveScopes(tab);
        } else {
            showNotification(t('search_add_scope_first'), 'warning', 3500);
            return;
        }
    }

    if (tab.searching && tab.searchId) {
        try {
            await api.cancel_search({ searchId: tab.searchId });
        } catch (_) {}
    }

    const searchId = _searchNextId();
    tab.searchId = searchId;
    tab.searching = true;
    tab.hits = [];
    tab.scannedContainers = 0;
    tab.elapsedMs = 0;
    tab.cancelled = false;
    tab.collapsedGroups = new Set();
    tab.selectedHitIndex = -1;

    _searchRecordHistory(tab, scopes);
    renderTabs();
    _searchSyncTabDom(tab);
    updateStatusBar();

    try {
        await api.start_search({
            searchId,
            query: q,
            useRegex: !!tab.useRegex,
            includeNestedMix: tab.includeNestedMix !== false,
            scopes
        });
    } catch (err) {
        tab.searching = false;
        tab.searchId = null;
        _searchSyncTabDom(tab);
        updateStatusBar();
        showNotification(err && err.message ? err.message : t('search_start_failed'), 'error', 4500);
    }
}

export async function cancelSearchInTab(tab) {
    if (!tab || tab.kind !== 'search' || !tab.searching || !tab.searchId) return;
    const sid = tab.searchId;
    try {
        await api.cancel_search({ searchId: sid });
    } catch (err) {
        console.warn('[search] cancel_search failed:', err);
    }
}

function _searchFindTabBySearchId(searchId) {
    if (!searchId) return null;
    for (let i = 0; i < state.tabs.length; i++) {
        const tabItem = state.tabs[i];
        if (tabItem && tabItem.kind === 'search' && tabItem.searchId === searchId) {
            return tabItem;
        }
    }
    return null;
}

function _searchScheduleRender(tab) {
    _searchPendingRenderTabs.add(tab.id);
    if (_searchRenderRaf) return;
    _searchRenderRaf = requestAnimationFrame(() => {
        _searchRenderRaf = null;
        const active = getActiveTab();
        if (active && active.kind === 'search' && _searchPendingRenderTabs.has(active.id)) {
            _searchRenderProgressAndResults(active);
            updateStatusBar();
        }
        _searchPendingRenderTabs.clear();
    });
}

export function onSearchBatch(payload) {
    if (!payload || !payload.searchId) return;
    const tab = _searchFindTabBySearchId(payload.searchId);
    if (!tab) return;

    if (Array.isArray(payload.hits) && payload.hits.length > 0) {
        for (let i = 0; i < payload.hits.length; i++) {
            tab.hits.push(payload.hits[i]);
        }
    }
    if (typeof payload.scannedContainers === 'number') {
        tab.scannedContainers = payload.scannedContainers;
    }
    _searchScheduleRender(tab);
}

export function onSearchDone(payload) {
    if (!payload || !payload.searchId) return;
    const tab = _searchFindTabBySearchId(payload.searchId);
    if (!tab) return;

    tab.searching = false;
    tab.cancelled = !!payload.cancelled;
    if (typeof payload.scannedContainers === 'number') {
        tab.scannedContainers = payload.scannedContainers;
    }
    if (typeof payload.elapsedMs === 'number') {
        tab.elapsedMs = payload.elapsedMs;
    }

    const active = getActiveTab();
    if (active && active.id === tab.id) {
        _searchSyncTabDom(tab);
        updateStatusBar();
    }
    renderTabs();
}

/* ==========================================================================
   EXTERNAL & INTERNAL DRAG-DROP ONTO SEARCH TAB SCOPE BAR
   ========================================================================== */

export async function handleExternalDropOnSearch(paths, tab) {
    if (!tab || tab.kind !== 'search' || !Array.isArray(paths) || paths.length === 0) return;
    let added = 0;
    for (let i = 0; i < paths.length; i++) {
        const raw = paths[i];
        if (!raw || typeof raw !== 'string') continue;
        try {
            const info = await api.inspect_path({ path: raw });
            if (!info || !info.exists) continue;
            if (info.isDir) {
                if (_searchAddScopeUnique(tab, { kind: 'dir', path: info.canonicalPath, recursive: true, includeMixes: true })) {
                    added++;
                }
            } else if (info.isMix) {
                if (_searchAddScopeUnique(tab, { kind: 'mix', rootPath: info.canonicalPath, nestedChain: [], includeNested: true })) {
                    added++;
                }
            }
        } catch (err) {
            console.warn('[search] inspect_path on dropped item:', err);
        }
    }

    if (added > 0) {
        _searchRenderScopeChipsBar(tab);
        updateStatusBar();
        showNotification(
            added === 1 ? t('search_scopes_added_one') : t('search_scopes_added_many', { count: added }),
            'success',
            2800
        );
    } else {
        showNotification(t('search_drop_hint_external'), 'info', 3000);
    }
}

export function handleInternalDropOnSearch(dragData, tab) {
    if (!tab || tab.kind !== 'search' || !dragData || !Array.isArray(dragData.entries) || !dragData.sourceLocation) return;
    let added = 0;
    const srcLoc = dragData.sourceLocation;

    for (let i = 0; i < dragData.entries.length; i++) {
        const e = dragData.entries[i];
        if (!e) continue;
        if (!isMixLocation(srcLoc)) {
            const fullPath = joinDiskPath(srcLoc.path, e.name);
            if (e.isDir) {
                if (_searchAddScopeUnique(tab, { kind: 'dir', path: fullPath, recursive: true, includeMixes: true })) added++;
            } else if (e.isMix) {
                if (_searchAddScopeUnique(tab, { kind: 'mix', rootPath: fullPath, nestedChain: [], includeNested: true })) added++;
            }
        } else if (e.isMix && e.id !== null && e.id !== undefined) {
            const chain = Array.isArray(srcLoc.nestedChain)
                ? srcLoc.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
                : [];
            chain.push({ id: Number(e.id) >>> 0, name: String(e.name || '') });
            if (_searchAddScopeUnique(tab, { kind: 'mix', rootPath: srcLoc.rootPath, nestedChain: chain, includeNested: true })) added++;
        }
    }

    if (added > 0) {
        _searchRenderScopeChipsBar(tab);
        updateStatusBar();
        showNotification(
            added === 1 ? t('search_scopes_added_one') : t('search_scopes_added_many', { count: added }),
            'success',
            2500
        );
    } else {
        showNotification(t('search_drop_hint_internal'), 'info', 2800);
    }
}

/* ==========================================================================
   HIT NAVIGATION & HIGHLIGHTING
   ========================================================================== */

export async function navigateToSearchHit(hit, forceNewTab = false) {
    if (!hit || !hit.containerLocation) return;
    const loc = cloneLocation(hit.containerLocation);

    if (!forceNewTab) {
        const existing = findTabForLocation(loc);
        if (existing) {
            if (existing.tab.splitEnabled && existing.pane === existing.tab.rightPane) {
                existing.tab.activePaneSide = 'right';
            } else {
                existing.tab.activePaneSide = 'left';
            }
            switchTab(existing.tab.id);
            if (!selectEntryInPane(existing.pane, { name: hit.name, id: hit.id })) {
                await loadPaneLocation(existing.pane, loc, {
                    pushHistory: false,
                    selectName: hit.name,
                    selectId: hit.id
                });
            }
            return;
        }
    }

    await openNewExplorerTab(loc, {
        activate: true,
        insertAfterActive: true,
        selectName: hit.name,
        selectId: hit.id
    });
}

function _searchHighlightName(name, query, useRegex) {
    const text = String(name || '');
    const q = String(query || '').trim();
    if (!q) return escapeHtml(text);

    if (useRegex) {
        try {
            const re = new RegExp(q, 'gi');
            let out = '';
            let lastIdx = 0;
            let m;
            let guard = 0;
            while ((m = re.exec(text)) !== null && guard < 20) {
                guard++;
                if (m[0].length === 0) {
                    re.lastIndex++;
                    continue;
                }
                out += escapeHtml(text.slice(lastIdx, m.index));
                out += `<span class="search-match-hl">${escapeHtml(m[0])}</span>`;
                lastIdx = m.index + m[0].length;
            }
            out += escapeHtml(text.slice(lastIdx));
            return out;
        } catch (_) {
            return escapeHtml(text);
        }
    }

    // Highlight literal tokens from `;`-separated clauses (stripping `*`/`?`)
    const tokens = q
        .split(';')
        .flatMap((part) => part.split(/[*?]+/))
        .map((tok) => tok.trim())
        .filter((tok) => tok.length >= 2);
    if (tokens.length === 0) return escapeHtml(text);

    const escapedTokens = tokens.map((tok) => tok.replace(/[.+^${}()|[\]\\]/g, '\\$&'));
    try {
        const re = new RegExp(escapedTokens.join('|'), 'gi');
        let out = '';
        let lastIdx = 0;
        let m;
        let guard = 0;
        while ((m = re.exec(text)) !== null && guard < 32) {
            guard++;
            if (m[0].length === 0) {
                re.lastIndex++;
                continue;
            }
            out += escapeHtml(text.slice(lastIdx, m.index));
            out += `<span class="search-match-hl">${escapeHtml(m[0])}</span>`;
            lastIdx = m.index + m[0].length;
        }
        out += escapeHtml(text.slice(lastIdx));
        return out;
    } catch (_) {
        return escapeHtml(text);
    }
}

/* ==========================================================================
   DOM RENDERING — FULL SEARCH WORKSPACE
   ========================================================================== */

function _searchGetRootEl(tab) {
    return document.querySelector(`.search-tab[data-search-tab-id="${tab.id}"]`);
}

function _searchSyncTabDom(tab) {
    const root = _searchGetRootEl(tab);
    if (!root) return;

    const runBtn = root.querySelector('[data-search-act="run-stop"]');
    if (runBtn) {
        if (tab.searching) {
            runBtn.className = 'search-stop-btn';
            runBtn.textContent = t('search_btn_stop');
        } else {
            runBtn.className = 'search-run-btn';
            runBtn.textContent = t('search_btn_run');
        }
    }

    _searchRenderScopeChipsBar(tab);
    _searchRenderProgressAndResults(tab);
}

function _searchRenderHistoryDropdown(tab, dropdownEl) {
    if (!dropdownEl) return;
    const all = Array.isArray(state.searchHistory) ? state.searchHistory : [];
    const favorites = all.filter((h) => h.favorite);
    const recents = all.filter((h) => !h.favorite);

    const renderEntry = (item) => {
        const scopeSummary = Array.isArray(item.scopes) && item.scopes.length > 0
            ? item.scopes.map(_searchScopeLabel).slice(0, 3).join(', ') + (item.scopes.length > 3 ? ` +${item.scopes.length - 3}` : '')
            : t('search_hist_current_scope');
        const flags = [];
        if (item.useRegex) flags.push('RegEx');
        if (item.includeNestedMix === false) flags.push(t('search_hist_no_nested'));
        const meta = flags.length > 0 ? `${flags.join(' · ')} · ${scopeSummary}` : scopeSummary;

        return `
            <div class="search-history-item" data-hist-id="${escapeHtml(item.id)}">
                <button type="button" class="history-star-btn ${item.favorite ? 'favorite' : ''}" data-hist-act="star" data-tooltip="${escapeHtml(item.favorite ? t('search_hist_unstar_tip') : t('search_hist_star_tip'))}">${item.favorite ? '★' : '☆'}</button>
                <div class="history-item-main">
                    <div class="history-item-query" data-tooltip="${escapeHtml(item.query)}">${escapeHtml(item.query)}</div>
                    <div class="history-item-meta" data-tooltip="${escapeHtml(meta)}">${escapeHtml(meta)}</div>
                </div>
                <button type="button" class="history-delete-btn" data-hist-act="del" data-tooltip="${escapeHtml(t('search_hist_delete_tip'))}">&times;</button>
            </div>
        `;
    };

    let listHtml = '';
    if (all.length === 0) {
        listHtml = `<div class="search-history-empty">${escapeHtml(t('search_hist_empty'))}</div>`;
    } else {
        if (favorites.length > 0) {
            listHtml += `<div class="search-history-section-title">${escapeHtml(t('search_hist_favorites_section'))}</div>`;
            listHtml += favorites.map(renderEntry).join('');
        }
        if (recents.length > 0) {
            listHtml += `<div class="search-history-section-title">${escapeHtml(t('search_hist_recents_section'))}</div>`;
            listHtml += recents.map(renderEntry).join('');
        }
    }

    dropdownEl.innerHTML = `
        <div class="search-history-list">${listHtml}</div>
        <div class="search-history-footer">
            <button type="button" class="btn btn-sm btn-cancel" data-hist-act="clear-nonfav" ${recents.length === 0 ? 'disabled' : ''}>${escapeHtml(t('search_hist_clear_nonfav'))}</button>
        </div>
    `;

    dropdownEl.querySelectorAll('.search-history-item').forEach((row) => {
        const id = row.getAttribute('data-hist-id');
        row.addEventListener('click', (e) => {
            if (e.target.closest('[data-hist-act]')) return;
            const entry = state.searchHistory.find((h) => h.id === id);
            if (!entry) return;

            tab.query = entry.query;
            tab.useRegex = !!entry.useRegex;
            tab.includeNestedMix = entry.includeNestedMix !== false;
            if (Array.isArray(entry.scopes) && entry.scopes.length > 0) {
                tab.scopes = entry.scopes.map((s) =>
                    s.kind === 'mix'
                        ? { kind: 'mix', rootPath: s.rootPath, nestedChain: s.nestedChain || [], includeNested: s.includeNested !== false }
                        : { kind: 'dir', path: s.path, recursive: s.recursive !== false, includeMixes: s.includeMixes !== false }
                );
                tab.useActivePaneScope = false;
                tab.useAllTabsScope = false;
            }

            dropdownEl.classList.remove('active');
            const root = _searchGetRootEl(tab);
            if (root) {
                const qIn = root.querySelector('.search-query-input');
                if (qIn) qIn.value = tab.query;
                const rxChk = root.querySelector('[data-search-opt="regex"]');
                if (rxChk) rxChk.checked = tab.useRegex;
                const nestChk = root.querySelector('[data-search-opt="nested"]');
                if (nestChk) nestChk.checked = tab.includeNestedMix;
                const btn = root.querySelector('.search-history-btn');
                if (btn) btn.classList.remove('active');
            }
            _searchRenderScopeChipsBar(tab);
            startSearchInTab(tab);
        });
    });

    dropdownEl.querySelectorAll('[data-hist-act="star"]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const row = btn.closest('.search-history-item');
            const id = row ? row.getAttribute('data-hist-id') : null;
            const entry = state.searchHistory.find((h) => h.id === id);
            if (!entry) return;
            entry.favorite = !entry.favorite;
            savePersistedState(true);
            _searchRenderHistoryDropdown(tab, dropdownEl);
        });
    });

    dropdownEl.querySelectorAll('[data-hist-act="del"]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const row = btn.closest('.search-history-item');
            const id = row ? row.getAttribute('data-hist-id') : null;
            const idx = state.searchHistory.findIndex((h) => h.id === id);
            if (idx === -1) return;
            state.searchHistory.splice(idx, 1);
            savePersistedState(true);
            _searchRenderHistoryDropdown(tab, dropdownEl);
        });
    });

    const clearBtn = dropdownEl.querySelector('[data-hist-act="clear-nonfav"]');
    if (clearBtn) {
        clearBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.searchHistory = state.searchHistory.filter((h) => h.favorite);
            savePersistedState(true);
            _searchRenderHistoryDropdown(tab, dropdownEl);
            showNotification(t('search_hist_cleared_toast'), 'info', 2500);
        });
    }

    refreshTooltips(dropdownEl);
}

function _searchRenderScopeAddDropdown(tab, dropdownEl) {
    if (!dropdownEl) return;
    const openScopes = _searchCollectAllOpenTabsScopes();
    const profiles = Array.isArray(state.gameProfiles) ? state.gameProfiles.slice() : [];
    const locale = getCurrentLanguage();
    profiles.sort((a, b) => {
        if (!!a.favorite !== !!b.favorite) return a.favorite ? -1 : 1;
        return String(a.name || '').localeCompare(String(b.name || ''), locale, { sensitivity: 'base' });
    });
    const presets = Array.isArray(state.scopePresets) ? state.scopePresets : [];

    const openTabsHtml = openScopes.length > 0
        ? openScopes.map((sc, idx) => `
            <div class="scope-preset-row" data-scope-add="open-tab" data-idx="${idx}" data-tooltip="${escapeHtml(_searchScopeTooltip(sc))}">
                <span style="display:inline-flex; align-items:center; gap:6px; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                    <span class="scope-chip-icon" style="color:${sc.kind === 'mix' ? 'var(--mix-color)' : 'var(--folder-color)'};">${sc.kind === 'mix' ? ICONS.mix : ICONS.folder}</span>
                    <span style="overflow:hidden; text-overflow:ellipsis;">${escapeHtml(_searchScopeLabel(sc))}</span>
                </span>
            </div>
        `).join('')
        : `<div class="search-history-empty" style="padding:8px 12px;">${escapeHtml(t('search_no_open_tabs'))}</div>`;

    const profilesHtml = profiles.length > 0
        ? profiles.map((p) => {
            const gCode = p.game && p.game !== 'other' ? p.game.toUpperCase() : '';
            const badge = gCode ? `<span class="meta-chip meta-chip-game">${escapeHtml(gCode)}</span>` : '';
            const modBadge = p.isMod ? '<span class="meta-chip meta-chip-mod">MOD</span>' : '';
            const star = p.favorite ? '<span style="color:var(--warning);">★</span>' : '';
            return `
                <div class="scope-preset-row" data-scope-add="profile" data-prof-id="${escapeHtml(p.id)}" data-tooltip="${escapeHtml(p.path)}">
                    <span style="display:inline-flex; align-items:center; gap:5px; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                        ${star}
                        <span style="overflow:hidden; text-overflow:ellipsis;">${escapeHtml(p.name)}</span>
                        ${badge}${modBadge}
                    </span>
                </div>
            `;
        }).join('')
        : `<div class="scope-preset-row" data-scope-add="manage-profiles" style="color:var(--text-muted);">${escapeHtml(t('search_configure_profiles'))}</div>`;

    const presetsHtml = presets.length > 0
        ? presets.map((pr) => `
            <div class="scope-preset-row" data-scope-add="preset" data-preset-id="${escapeHtml(pr.id)}">
                <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(pr.name)} (${(pr.scopes || []).length})</span>
                <button type="button" class="scope-preset-del" data-preset-del="${escapeHtml(pr.id)}" data-tooltip="${escapeHtml(t('search_delete_preset_tip'))}">&times;</button>
            </div>
        `).join('')
        : '';

    dropdownEl.innerHTML = `
        <div class="menu-action" data-scope-add="pick-folder">
            <span class="menu-svg-icon" style="color:var(--folder-color);">${ICONS.folder}</span>
            <span>${escapeHtml(t('search_add_folder'))}</span>
        </div>
        <div class="menu-action" data-scope-add="pick-mix">
            <span class="menu-svg-icon" style="color:var(--mix-color);">${ICONS.mix}</span>
            <span>${escapeHtml(t('search_add_mix'))}</span>
        </div>
        <div class="search-history-section-title">${escapeHtml(t('search_from_open_tabs'))}</div>
        ${openTabsHtml}
        <div class="search-history-section-title">${escapeHtml(t('search_from_profiles'))}</div>
        ${profilesHtml}
        <div class="menu-divider"></div>
        <div class="menu-action" data-scope-add="save-preset">
            <span class="menu-svg-icon" style="color:var(--accent);">${ICONS.star}</span>
            <span>${escapeHtml(t('search_save_preset'))}</span>
        </div>
        ${presetsHtml ? `<div class="search-history-section-title">${escapeHtml(t('search_saved_presets'))}</div>${presetsHtml}` : ''}
    `;

    const closeDropdown = () => dropdownEl.classList.remove('active');

    dropdownEl.querySelectorAll('[data-scope-add]').forEach((el) => {
        el.addEventListener('click', async (e) => {
            if (e.target.closest('[data-preset-del]')) return;
            e.stopPropagation();
            const act = el.getAttribute('data-scope-add');

            if (act === 'pick-folder') {
                closeDropdown();
                try {
                    const folder = await api.pick_folder({ defaultDir: state.lastDir || state.defaultDir || null });
                    if (folder) {
                        _searchAddScopeUnique(tab, { kind: 'dir', path: folder, recursive: true, includeMixes: true });
                        _searchRenderScopeChipsBar(tab);
                        updateStatusBar();
                    }
                } catch (err) {
                    showNotification(err && err.message ? err.message : t('search_pick_folder_error'), 'error', 4000);
                }
            } else if (act === 'pick-mix') {
                closeDropdown();
                try {
                    const files = await api.pick_mix_files({ defaultDir: state.lastDir || state.defaultDir || null, multiple: true });
                    if (Array.isArray(files) && files.length > 0) {
                        for (let i = 0; i < files.length; i++) {
                            _searchAddScopeUnique(tab, { kind: 'mix', rootPath: files[i], nestedChain: [], includeNested: true });
                        }
                        _searchRenderScopeChipsBar(tab);
                        updateStatusBar();
                    }
                } catch (err) {
                    showNotification(err && err.message ? err.message : t('search_pick_mix_error'), 'error', 4000);
                }
            } else if (act === 'open-tab') {
                const idx = Number(el.getAttribute('data-idx'));
                const sc = openScopes[idx];
                if (sc) {
                    _searchAddScopeUnique(tab, sc);
                    _searchRenderScopeChipsBar(tab);
                    updateStatusBar();
                }
                closeDropdown();
            } else if (act === 'profile') {
                const pid = el.getAttribute('data-prof-id');
                const prof = state.gameProfiles.find((p) => p.id === pid);
                if (prof && prof.path) {
                    _searchAddScopeUnique(tab, { kind: 'dir', path: prof.path, recursive: true, includeMixes: true });
                    _searchRenderScopeChipsBar(tab);
                    updateStatusBar();
                }
                closeDropdown();
            } else if (act === 'manage-profiles') {
                closeDropdown();
                await showGameProfilesDialog();
            } else if (act === 'save-preset') {
                closeDropdown();
                const currentScopes = _searchResolveEffectiveScopes(tab);
                if (currentScopes.length === 0) {
                    showNotification(t('search_preset_need_scope'), 'warning', 3000);
                    return;
                }
                const defaultName = _searchScopeLabel(currentScopes[0]);
                const name = await showSavePresetDialog(defaultName);
                if (!name) return;
                if (!Array.isArray(state.scopePresets)) state.scopePresets = [];
                state.scopePresets.push({
                    id: `preset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                    name,
                    scopes: currentScopes
                });
                savePersistedState(true);
                showNotification(t('search_preset_saved', { name }), 'success', 3000);
            } else if (act === 'preset') {
                const pid = el.getAttribute('data-preset-id');
                const preset = state.scopePresets.find((p) => p.id === pid);
                if (preset && Array.isArray(preset.scopes)) {
                    tab.scopes = preset.scopes.map((s) =>
                        s.kind === 'mix'
                            ? { kind: 'mix', rootPath: s.rootPath, nestedChain: s.nestedChain || [], includeNested: s.includeNested !== false }
                            : { kind: 'dir', path: s.path, recursive: s.recursive !== false, includeMixes: s.includeMixes !== false }
                    );
                    tab.useActivePaneScope = false;
                    tab.useAllTabsScope = false;
                    _searchRenderScopeChipsBar(tab);
                    updateStatusBar();
                }
                closeDropdown();
            }
        });
    });

    dropdownEl.querySelectorAll('[data-preset-del]').forEach((delBtn) => {
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const pid = delBtn.getAttribute('data-preset-del');
            const idx = state.scopePresets.findIndex((p) => p.id === pid);
            if (idx >= 0) {
                state.scopePresets.splice(idx, 1);
                savePersistedState(true);
                _searchRenderScopeAddDropdown(tab, dropdownEl);
            }
        });
    });

    refreshTooltips(dropdownEl);
}

function _searchRenderScopeChipsBar(tab) {
    const root = _searchGetRootEl(tab);
    if (!root) return;
    const bar = root.querySelector('.scope-chips-bar');
    if (!bar) return;

    const scopes = Array.isArray(tab.scopes) ? tab.scopes : [];
    const chipsHtml = scopes.map((sc, idx) => {
        const label = _searchScopeLabel(sc);
        const tip = _searchScopeTooltip(sc);
        if (sc.kind === 'mix') {
            return `
                <span class="scope-chip scope-chip-mix" data-scope-idx="${idx}" data-tooltip="${escapeHtml(tip)}">
                    <span class="scope-chip-icon">${ICONS.mix}</span>
                    <span class="scope-chip-label">${escapeHtml(label)}</span>
                    <button type="button" class="scope-chip-toggle ${sc.includeNested !== false ? 'active' : ''}" data-chip-toggle="nested" data-tooltip="${escapeHtml(t('search_chip_nested_tip'))}">${escapeHtml(t('search_chip_nested'))}</button>
                    <button type="button" class="scope-chip-remove" data-chip-remove data-tooltip="${escapeHtml(t('search_chip_remove_tip'))}">&times;</button>
                </span>
            `;
        }
        return `
            <span class="scope-chip scope-chip-dir" data-scope-idx="${idx}" data-tooltip="${escapeHtml(tip)}">
                <span class="scope-chip-icon">${ICONS.folder}</span>
                <span class="scope-chip-label">${escapeHtml(label)}</span>
                <button type="button" class="scope-chip-toggle ${sc.recursive !== false ? 'active' : ''}" data-chip-toggle="recursive" data-tooltip="${escapeHtml(t('search_chip_recursive_tip'))}">${escapeHtml(t('search_chip_recursive'))}</button>
                <button type="button" class="scope-chip-toggle ${sc.includeMixes !== false ? 'active' : ''}" data-chip-toggle="mixes" data-tooltip="${escapeHtml(t('search_chip_include_mix_tip'))}">${escapeHtml(t('search_chip_include_mix'))}</button>
                <button type="button" class="scope-chip-remove" data-chip-remove data-tooltip="${escapeHtml(t('search_chip_remove_tip'))}">&times;</button>
            </span>
        `;
    }).join('');

    const candidateActiveScope = _searchCollectActivePaneScope();
    const canAddActivePane = !!(candidateActiveScope && !_searchHasScope(tab, candidateActiveScope));
    const addActiveBtnHtml = canAddActivePane
        ? `<button type="button" class="scope-add-btn" data-quick-scope="add-active-pane" data-tooltip="${escapeHtml(t('search_pill_active_pane_tip', { target: _searchScopeLabel(candidateActiveScope) }))}">${escapeHtml(t('search_pill_active_pane'))}</button>`
        : '';

    bar.innerHTML = `
        <span class="scope-bar-label">${escapeHtml(t('search_scopes_label'))}</span>
        ${addActiveBtnHtml}
        <button type="button" class="scope-quick-pill ${tab.useAllTabsScope ? 'active' : ''}" data-quick-scope="all-tabs" data-tooltip="${escapeHtml(t('search_pill_all_tabs_tip'))}">${escapeHtml(t('search_pill_all_tabs'))}</button>
        ${chipsHtml}
        <div class="scope-add-wrap">
            <button type="button" class="scope-add-btn" data-scope-act="toggle-add" data-tooltip="${escapeHtml(t('search_btn_add_scope_tip'))}">${escapeHtml(t('search_btn_add_scope'))}</button>
            <div class="scope-add-dropdown" role="menu"></div>
        </div>
    `;

    // Quick scope actions
    const addActiveBtn = bar.querySelector('[data-quick-scope="add-active-pane"]');
    if (addActiveBtn) {
        addActiveBtn.addEventListener('click', () => {
            const sc = _searchCollectActivePaneScope();
            if (sc && _searchAddScopeUnique(tab, sc)) {
                tab.useActivePaneScope = false;
                savePersistedState();
            }
            _searchRenderScopeChipsBar(tab);
            updateStatusBar();
        });
    }
    const allPill = bar.querySelector('[data-quick-scope="all-tabs"]');
    if (allPill) {
        allPill.addEventListener('click', () => {
            tab.useAllTabsScope = !tab.useAllTabsScope;
            _searchRenderScopeChipsBar(tab);
            updateStatusBar();
        });
    }

    // Individual chip toggles & remove
    bar.querySelectorAll('.scope-chip').forEach((chipEl) => {
        const idx = Number(chipEl.getAttribute('data-scope-idx'));
        const sc = tab.scopes[idx];
        if (!sc) return;

        chipEl.querySelectorAll('[data-chip-toggle]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const kind = btn.getAttribute('data-chip-toggle');
                if (kind === 'recursive') sc.recursive = !(sc.recursive !== false);
                else if (kind === 'mixes') sc.includeMixes = !(sc.includeMixes !== false);
                else if (kind === 'nested') sc.includeNested = !(sc.includeNested !== false);
                _searchRenderScopeChipsBar(tab);
            });
        });

        const remBtn = chipEl.querySelector('[data-chip-remove]');
        if (remBtn) {
            remBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                tab.scopes.splice(idx, 1);
                savePersistedState();
                _searchRenderScopeChipsBar(tab);
                updateStatusBar();
            });
        }
    });

    // + Add Scope dropdown
    const addBtn = bar.querySelector('[data-scope-act="toggle-add"]');
    const addDropdown = bar.querySelector('.scope-add-dropdown');
    if (addBtn && addDropdown) {
        addBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = !addDropdown.classList.contains('active');
            document.querySelectorAll('.search-history-dropdown.active, .scope-add-dropdown.active').forEach((d) => d.classList.remove('active'));
            if (willOpen) {
                _searchRenderScopeAddDropdown(tab, addDropdown);
                addDropdown.classList.add('active');
            }
        });
    }

    refreshTooltips(bar);
}

function _searchRenderProgressAndResults(tab) {
    const root = _searchGetRootEl(tab);
    if (!root) return;

    const progressBar = root.querySelector('.search-progress-bar');
    if (progressBar) {
        if (tab.searching) {
            progressBar.classList.add('indeterminate');
            progressBar.style.width = '';
        } else {
            progressBar.classList.remove('indeterminate');
            progressBar.style.width = tab.scannedContainers > 0 || tab.hits.length > 0 ? '100%' : '0%';
        }
    }

    const locale = getCurrentLanguage();
    const statsEl = root.querySelector('.search-results-stats');
    if (statsEl) {
        const hitCount = tab.hits.length;
        const contCount = tab.scannedContainers || 0;
        if (tab.searching) {
            statsEl.textContent = t('search_stats_searching', {
                hits: hitCount.toLocaleString(locale),
                containers: contCount.toLocaleString(locale)
            });
        } else if (contCount > 0 || hitCount > 0 || tab.elapsedMs > 0) {
            const cancelTxt = tab.cancelled ? t('search_stats_cancelled_suffix') : '';
            statsEl.textContent = t('search_stats_done', {
                hits: hitCount.toLocaleString(locale),
                containers: contCount.toLocaleString(locale),
                ms: tab.elapsedMs,
                cancelled: cancelTxt
            });
        } else {
            statsEl.textContent = t('search_stats_ready');
        }
    }

    const resultsEl = root.querySelector('.search-results');
    if (!resultsEl) return;

    if (tab.hits.length === 0) {
        if (tab.searching) {
            resultsEl.innerHTML = `
                <div class="pane-loading-state">
                    <div class="pane-empty-icon">${ICONS.search}</div>
                    <div class="pane-empty-title">${escapeHtml(t('search_loading_title', { count: tab.scannedContainers || 0 }))}</div>
                    <div class="pane-empty-sub">${escapeHtml(t('search_loading_sub'))}</div>
                </div>
            `;
        } else if (tab.scannedContainers > 0) {
            resultsEl.innerHTML = `
                <div class="pane-empty-state">
                    <div class="pane-empty-icon">${ICONS.search}</div>
                    <div class="pane-empty-title">${escapeHtml(t('search_no_matches_title'))}</div>
                    <div class="pane-empty-sub">${escapeHtml(t('search_no_matches_sub', { query: tab.query }))}</div>
                </div>
            `;
        } else {
            resultsEl.innerHTML = `
                <div class="pane-empty-state">
                    <div class="pane-empty-icon">${ICONS.search}</div>
                    <div class="pane-empty-title">${escapeHtml(t('search_intro_title'))}</div>
                    <div class="pane-empty-sub">${t('search_intro_sub_html')}</div>
                </div>
            `;
        }
        return;
    }

    const hitsToRender = tab.hits.length > _SEARCH_MAX_RENDER_ROWS
        ? tab.hits.slice(0, _SEARCH_MAX_RENDER_ROWS)
        : tab.hits;

    const truncationBanner = tab.hits.length > _SEARCH_MAX_RENDER_ROWS
        ? `<div class="pane-stale-banner" style="justify-content:center;">${escapeHtml(t('search_truncated_banner', {
            shown: _SEARCH_MAX_RENDER_ROWS.toLocaleString(locale),
            total: tab.hits.length.toLocaleString(locale)
        }))}</div>`
        : '';

    if (tab.viewMode === 'flat') {
        const rowsHtml = hitsToRender.map((hit, idx) => {
            const iconSvg = hit.isDir ? ICONS.folder : (hit.isMix ? ICONS.mix : ICONS.file);
            const rowCls = ['file-row'];
            if (hit.isDir) rowCls.push('row-dir');
            else if (hit.isMix) rowCls.push('row-mix');
            if (hit.nameKnown === false) rowCls.push('row-unknown-id');
            if (tab.selectedHitIndex === idx) rowCls.push('selected');
            const typeCls = hit.isDir ? 'type-dir' : (hit.isMix ? 'type-mix' : '');
            const nameHtml = _searchHighlightName(hit.name, tab.query, tab.useRegex);

            return `
                <tr class="${rowCls.join(' ')}" data-hit-idx="${idx}">
                    <td class="col-name">
                        <div class="file-name-cell">
                            <span class="file-row-icon">${iconSvg}</span>
                            <span class="file-name-text">${nameHtml}</span>
                        </div>
                    </td>
                    <td class="col-name" data-tooltip="${escapeHtml(hit.fullPathLabel || hit.containerLabel || '')}" style="color:var(--text-muted);">${escapeHtml(hit.containerLabel || '')}</td>
                    <td class="col-type"><span class="file-type-pill ${typeCls}">${escapeHtml(hit.fileType || 'BIN')}</span></td>
                    <td class="col-size">${hit.isDir ? '—' : escapeHtml(formatBytes(hit.size))}</td>
                    <td class="col-id">${escapeHtml(hit.idHex || '')}</td>
                </tr>
            `;
        }).join('');

        resultsEl.innerHTML = `
            ${truncationBanner}
            <table class="file-table">
                <colgroup>
                    <col style="width:32%;">
                    <col style="width:auto;">
                    <col class="col-type">
                    <col class="col-size">
                    <col class="col-id">
                </colgroup>
                <thead>
                    <tr>
                        <th>${escapeHtml(t('search_col_name'))}</th>
                        <th>${escapeHtml(t('search_col_container'))}</th>
                        <th class="col-type">${escapeHtml(t('search_col_type'))}</th>
                        <th class="col-size">${escapeHtml(t('search_col_size'))}</th>
                        <th class="col-id">${escapeHtml(t('search_col_id'))}</th>
                    </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        `;
    } else {
        // Grouped view by containerLocation
        const groups = [];
        const groupMap = new Map();
        for (let i = 0; i < hitsToRender.length; i++) {
            const hit = hitsToRender[i];
            const gKey = locationKey(hit.containerLocation) || hit.containerLabel || String(i);
            let grp = groupMap.get(gKey);
            if (!grp) {
                grp = {
                    key: gKey,
                    label: hit.containerLabel || gKey,
                    isMix: isMixLocation(hit.containerLocation),
                    location: hit.containerLocation,
                    items: []
                };
                groupMap.set(gKey, grp);
                groups.push(grp);
            }
            grp.items.push({ hit, idx: i });
        }

        const groupsHtml = groups.map((grp) => {
            const isCollapsed = tab.collapsedGroups && tab.collapsedGroups.has(grp.key);
            const iconColor = grp.isMix ? 'var(--mix-color)' : 'var(--folder-color)';
            const iconSvg = grp.isMix ? ICONS.mix : ICONS.folder;
            const rowsHtml = grp.items.map(({ hit, idx }) => {
                const hIcon = hit.isDir ? ICONS.folder : (hit.isMix ? ICONS.mix : ICONS.file);
                const rowCls = ['file-row'];
                if (hit.isDir) rowCls.push('row-dir');
                else if (hit.isMix) rowCls.push('row-mix');
                if (hit.nameKnown === false) rowCls.push('row-unknown-id');
                if (tab.selectedHitIndex === idx) rowCls.push('selected');
                const typeCls = hit.isDir ? 'type-dir' : (hit.isMix ? 'type-mix' : '');
                const nameHtml = _searchHighlightName(hit.name, tab.query, tab.useRegex);

                return `
                    <tr class="${rowCls.join(' ')}" data-hit-idx="${idx}">
                        <td class="col-name">
                            <div class="file-name-cell">
                                <span class="file-row-icon">${hIcon}</span>
                                <span class="file-name-text">${nameHtml}</span>
                            </div>
                        </td>
                        <td class="col-type"><span class="file-type-pill ${typeCls}">${escapeHtml(hit.fileType || 'BIN')}</span></td>
                        <td class="col-size">${hit.isDir ? '—' : escapeHtml(formatBytes(hit.size))}</td>
                        <td class="col-id">${escapeHtml(hit.idHex || '')}</td>
                    </tr>
                `;
            }).join('');

            return `
                <div class="search-group ${isCollapsed ? 'collapsed' : ''}" data-group-key="${escapeHtml(grp.key)}">
                    <div class="search-group-header" data-tooltip="${escapeHtml(grp.label)}">
                        <span class="search-group-chevron">▼</span>
                        <span class="scope-chip-icon" style="color:${iconColor};">${iconSvg}</span>
                        <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(grp.label)}</span>
                        <span class="search-group-count">${grp.items.length}</span>
                    </div>
                    <div class="search-group-body">
                        <table class="file-table">
                            <colgroup>
                                <col class="col-name">
                                <col class="col-type">
                                <col class="col-size">
                                <col class="col-id">
                            </colgroup>
                            <tbody>${rowsHtml}</tbody>
                        </table>
                    </div>
                </div>
            `;
        }).join('');

        resultsEl.innerHTML = truncationBanner + groupsHtml;

        resultsEl.querySelectorAll('.search-group-header').forEach((hdr) => {
            hdr.addEventListener('click', () => {
                const grpEl = hdr.closest('.search-group');
                if (!grpEl) return;
                const gKey = grpEl.getAttribute('data-group-key');
                if (!tab.collapsedGroups) tab.collapsedGroups = new Set();
                if (tab.collapsedGroups.has(gKey)) {
                    tab.collapsedGroups.delete(gKey);
                    grpEl.classList.remove('collapsed');
                } else {
                    tab.collapsedGroups.add(gKey);
                    grpEl.classList.add('collapsed');
                }
            });
        });
    }

    // Bind hit row click, dblclick, right-click
    resultsEl.querySelectorAll('tr[data-hit-idx]').forEach((row) => {
        const idx = Number(row.getAttribute('data-hit-idx'));
        const hit = tab.hits[idx];
        if (!hit) return;

        row.addEventListener('click', () => {
            tab.selectedHitIndex = idx;
            resultsEl.querySelectorAll('tr.selected').forEach((r) => r.classList.remove('selected'));
            row.classList.add('selected');
        });

        row.addEventListener('dblclick', () => {
            navigateToSearchHit(hit, false);
        });

        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            tab.selectedHitIndex = idx;
            resultsEl.querySelectorAll('tr.selected').forEach((r) => r.classList.remove('selected'));
            row.classList.add('selected');

            const osPath = hit.diskPath || (isMixLocation(hit.containerLocation) ? hit.containerLocation.rootPath : hit.containerLocation.path);
            showContextMenu(e.clientX, e.clientY, [
                {
                    label: t('search_ctx_go_to_file'),
                    icon: 'external',
                    shortcut: t('pane_shortcut_enter'),
                    onClick: () => navigateToSearchHit(hit, false)
                },
                {
                    label: t('search_ctx_open_container_tab'),
                    icon: 'plus',
                    onClick: () => navigateToSearchHit(hit, true)
                },
                { type: 'separator' },
                {
                    label: t('search_ctx_copy'),
                    icon: 'copy',
                    onClick: () => copySearchHit(hit)
                },
                {
                    label: t('search_ctx_extract'),
                    icon: 'folder',
                    onClick: () => extractSearchHitToFolder(hit)
                },
                { type: 'separator' },
                {
                    label: t('search_ctx_show_explorer'),
                    icon: 'external',
                    onClick: () => api.open_in_os_explorer({ path: osPath }).catch((err) => {
                        showNotification(err && err.message ? err.message : t('search_ctx_explorer_error'), 'error', 3500);
                    })
                }
            ]);
        });
    });

    refreshTooltips(resultsEl);
}

export function renderSearchWorkspace(tab, hostEl) {
    if (!tab || !hostEl) return;
    hostEl.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'search-tab';
    root.setAttribute('data-search-tab-id', tab.id);
    root.setAttribute('tabindex', '0');

    root.innerHTML = `
        <div class="search-query-bar">
            <div class="search-input-wrap">
                <span class="search-input-icon">${ICONS.search}</span>
                <input type="text" class="search-query-input" value="${escapeHtml(tab.query || '')}" placeholder="${escapeHtml(t('search_query_placeholder'))}" autocomplete="off" spellcheck="false">
                <button type="button" class="search-query-clear" data-search-act="clear-query" data-tooltip="${escapeHtml(t('search_query_clear_tip'))}">&times;</button>
            </div>
            <label class="search-option-toggle" data-tooltip="${escapeHtml(t('search_opt_regex_tip'))}">
                <input type="checkbox" data-search-opt="regex" ${tab.useRegex ? 'checked' : ''}>
                <span>RegEx</span>
            </label>
            <label class="search-option-toggle" data-tooltip="${escapeHtml(t('search_opt_nested_tip'))}">
                <input type="checkbox" data-search-opt="nested" ${tab.includeNestedMix !== false ? 'checked' : ''}>
                <span>${escapeHtml(t('search_opt_nested_label'))}</span>
            </label>
            <div class="search-history-wrap">
                <button type="button" class="search-history-btn" data-search-act="toggle-history" data-tooltip="${escapeHtml(t('search_btn_history_tip'))}">
                    <span class="star-accent">★</span>
                    <span>${escapeHtml(t('search_btn_history'))}</span>
                </button>
                <div class="search-history-dropdown" role="menu"></div>
            </div>
            <button type="button" class="${tab.searching ? 'search-stop-btn' : 'search-run-btn'}" data-search-act="run-stop">
                ${escapeHtml(tab.searching ? t('search_btn_stop') : t('search_btn_run'))}
            </button>
        </div>
        <div class="scope-chips-bar" data-role="scopeChipsBar"></div>
        <div class="search-progress-wrap">
            <div class="search-progress-bar"></div>
        </div>
        <div class="search-results-toolbar">
            <div class="search-results-stats"></div>
            <div class="search-view-toggle">
                <button type="button" class="search-view-btn ${tab.viewMode !== 'flat' ? 'active' : ''}" data-view-mode="grouped" data-tooltip="${escapeHtml(t('search_view_grouped_tip'))}">${escapeHtml(t('search_view_grouped'))}</button>
                <button type="button" class="search-view-btn ${tab.viewMode === 'flat' ? 'active' : ''}" data-view-mode="flat" data-tooltip="${escapeHtml(t('search_view_flat_tip'))}">${escapeHtml(t('search_view_flat'))}</button>
            </div>
        </div>
        <div class="search-results"></div>
    `;

    hostEl.appendChild(root);

    const queryInput = root.querySelector('.search-query-input');
    const clearBtn = root.querySelector('[data-search-act="clear-query"]');
    const regexChk = root.querySelector('[data-search-opt="regex"]');
    const nestedChk = root.querySelector('[data-search-opt="nested"]');
    const histBtn = root.querySelector('[data-search-act="toggle-history"]');
    const histDropdown = root.querySelector('.search-history-dropdown');
    const runBtn = root.querySelector('[data-search-act="run-stop"]');

    if (queryInput) {
        queryInput.addEventListener('input', () => {
            tab.query = queryInput.value;
        });
        queryInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                startSearchInTab(tab);
            } else if (e.key === 'Escape') {
                if (tab.searching) {
                    e.preventDefault();
                    cancelSearchInTab(tab);
                }
            }
        });
    }

    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            tab.query = '';
            if (queryInput) {
                queryInput.value = '';
                queryInput.focus();
            }
        });
    }

    if (regexChk) {
        regexChk.addEventListener('change', () => {
            tab.useRegex = regexChk.checked;
            updateStatusBar();
        });
    }

    if (nestedChk) {
        nestedChk.addEventListener('change', () => {
            tab.includeNestedMix = nestedChk.checked;
            updateStatusBar();
        });
    }

    if (histBtn && histDropdown) {
        histBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = !histDropdown.classList.contains('active');
            document.querySelectorAll('.search-history-dropdown.active, .scope-add-dropdown.active').forEach((d) => d.classList.remove('active'));
            if (willOpen) {
                _searchRenderHistoryDropdown(tab, histDropdown);
                histDropdown.classList.add('active');
                histBtn.classList.add('active');
            } else {
                histBtn.classList.remove('active');
            }
        });
    }

    if (runBtn) {
        runBtn.addEventListener('click', () => {
            if (tab.searching) cancelSearchInTab(tab);
            else startSearchInTab(tab);
        });
    }

    // View mode toggle (Grouped / List)
    root.querySelectorAll('[data-view-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const mode = btn.getAttribute('data-view-mode');
            tab.viewMode = mode === 'flat' ? 'flat' : 'grouped';
            root.querySelectorAll('[data-view-mode]').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-view-mode') === tab.viewMode);
            });
            _searchRenderProgressAndResults(tab);
        });
    });

    // Keyboard Enter on selected search result
    root.addEventListener('keydown', (e) => {
        if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
        if (e.key === 'Enter' && tab.selectedHitIndex >= 0 && tab.hits[tab.selectedHitIndex]) {
            e.preventDefault();
            navigateToSearchHit(tab.hits[tab.selectedHitIndex], e.ctrlKey);
        }
    });

    // Note: Internal drag-drop onto .scope-chips-bar is handled by the pointer-based
    // drag controller in pane.js (calling handleInternalDropOnSearch) so it works
    // cleanly alongside Tauri v2 dragDropEnabled: true on Windows WebView2.

    _searchRenderScopeChipsBar(tab);
    _searchRenderProgressAndResults(tab);
    refreshTooltips(root);

    requestAnimationFrame(() => {
        if (queryInput && !tab.searching) {
            queryInput.focus();
            queryInput.select();
        }
    });
}

export function focusSearchQueryInput() {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'search') return false;
    const root = _searchGetRootEl(tab);
    const input = root ? root.querySelector('.search-query-input') : null;
    if (!input) return false;
    input.focus();
    input.select();
    return true;
}
