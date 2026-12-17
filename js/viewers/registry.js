/**
 * Advanced MIX Editor — Pluggable Format Viewer & Converter Registry
 * Allows format-specific inspectors, context-menu actions, double-click handlers,
 * and file-table icons (Images, Palettes, SHP, TMP, VXL, AUD, VQA, CSF, INI/Hex)
 * to plug in cleanly via registerViewer(...) without editing pane.js.
 */

import {
    isMixLocation,
    isBagLocation,
    resolveProfileForLocation,
    formatBytes,
    formatDate
} from '../core/state.js';
import { t } from '../i18n/index.js';
import { escapeHtml } from '../core/ui.js';

const _vrViewers = [];
let _vrActiveViewer = null;
let _vrActiveCleanup = null;

function _vrSortViewers() {
    _vrViewers.sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return a._order - b._order;
    });
}

let _vrOrderSeq = 0;

export function registerViewer(viewerDef) {
    if (!viewerDef || typeof viewerDef.id !== 'string' || !viewerDef.id.trim()) {
        throw new Error('registerViewer requires a non-empty string id.');
    }
    if (typeof viewerDef.canHandle !== 'function') {
        throw new Error(`Viewer "${viewerDef.id}" must implement canHandle(entry, pane).`);
    }

    const id = viewerDef.id.trim();
    const existingIdx = _vrViewers.findIndex((v) => v.id === id);
    const entry = {
        id,
        priority: Number.isFinite(Number(viewerDef.priority)) ? Number(viewerDef.priority) : 0,
        labelKey: typeof viewerDef.labelKey === 'string' ? viewerDef.labelKey : null,
        inspectAsSelectable: viewerDef.inspectAsSelectable !== false,
        includesFileMeta: Boolean(viewerDef.includesFileMeta),
        canHandle: viewerDef.canHandle,
        renderInspector: typeof viewerDef.renderInspector === 'function' ? viewerDef.renderInspector : null,
        cleanup: typeof viewerDef.cleanup === 'function' ? viewerDef.cleanup : null,
        getContextMenuItems: typeof viewerDef.getContextMenuItems === 'function' ? viewerDef.getContextMenuItems : null,
        onDoubleClick: typeof viewerDef.onDoubleClick === 'function' ? viewerDef.onDoubleClick : null,
        getRowIconKey: typeof viewerDef.getRowIconKey === 'function' ? viewerDef.getRowIconKey : null,
        _order: existingIdx >= 0 ? _vrViewers[existingIdx]._order : ++_vrOrderSeq
    };

    if (existingIdx >= 0) {
        _vrViewers[existingIdx] = entry;
    } else {
        _vrViewers.push(entry);
    }
    _vrSortViewers();
    return id;
}

export function findViewerById(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const needle = id.trim();
    for (let i = 0; i < _vrViewers.length; i++) {
        if (_vrViewers[i].id === needle) {
            return _vrViewers[i];
        }
    }
    return null;
}

export function getInspectAsViewers() {
    return _vrViewers.filter((v) => v.inspectAsSelectable && typeof v.renderInspector === 'function');
}

export function findViewerForEntry(entry, pane = null) {
    if (!entry) return null;
    for (let i = 0; i < _vrViewers.length; i++) {
        const viewer = _vrViewers[i];
        try {
            if (viewer.canHandle(entry, pane)) {
                return viewer;
            }
        } catch (err) {
            console.warn(`[viewer_registry] canHandle failed for "${viewer.id}":`, err);
        }
    }
    return null;
}

export function cleanupRegisteredViewers() {
    const called = new Set();
    if (typeof _vrActiveCleanup === 'function') {
        const activeCleanup = _vrActiveCleanup;
        _vrActiveCleanup = null;
        called.add(activeCleanup);
        try {
            activeCleanup();
        } catch (err) {
            console.warn('[viewer_registry] docked cleanup handle failed:', err);
        }
    }
    if (_vrActiveViewer && typeof _vrActiveViewer.cleanup === 'function') {
        called.add(_vrActiveViewer.cleanup);
        try {
            _vrActiveViewer.cleanup();
        } catch (err) {
            console.warn(`[viewer_registry] cleanup failed for "${_vrActiveViewer.id}":`, err);
        }
    }
    _vrActiveViewer = null;

    for (let i = 0; i < _vrViewers.length; i++) {
        const fn = _vrViewers[i].cleanup;
        if (typeof fn === 'function' && !called.has(fn)) {
            called.add(fn);
            try {
                fn();
            } catch (err) {
                console.warn(`[viewer_registry] cleanup failed for "${_vrViewers[i].id}":`, err);
            }
        }
    }
}

export function renderRegisteredInspector(pane, entry, mountEl, forcedViewerId = null, options = null) {
    const opts = (options && typeof options === 'object') ? options : null;
    const isPip = Boolean(opts && opts.mode === 'pip');
    const isForced = typeof forcedViewerId === 'string' && forcedViewerId.trim().length > 0;

    if (isPip) {
        if (!pane || !entry || !mountEl) return null;
        const viewer = isForced ? findViewerById(forcedViewerId) : findViewerForEntry(entry, pane);
        if (!viewer || typeof viewer.renderInspector !== 'function') {
            return null;
        }
        try {
            const renderOpts = Object.assign({}, opts, { forced: isForced, mode: 'pip' });
            const ret = viewer.renderInspector(pane, entry, mountEl, renderOpts);
            return {
                viewer,
                cleanup: typeof ret === 'function' ? ret : null
            };
        } catch (err) {
            console.error(`[viewer_registry] PiP renderInspector failed for "${viewer.id}":`, err);
            return null;
        }
    }

    cleanupRegisteredViewers();
    if (!pane || !entry || !mountEl) return false;

    const viewer = isForced ? findViewerById(forcedViewerId) : findViewerForEntry(entry, pane);
    if (!viewer || typeof viewer.renderInspector !== 'function') {
        return false;
    }

    _vrActiveViewer = viewer;
    try {
        const renderOpts = Object.assign({ instanceId: null }, opts || {}, { forced: isForced, mode: 'docked' });
        const ret = viewer.renderInspector(pane, entry, mountEl, renderOpts);
        _vrActiveCleanup = typeof ret === 'function' ? ret : null;
        return viewer.id;
    } catch (err) {
        console.error(`[viewer_registry] renderInspector failed for "${viewer.id}":`, err);
        _vrActiveViewer = null;
        _vrActiveCleanup = null;
        return false;
    }
}

export function collectViewerContextMenuItems(pane, selectedEntries) {
    if (!pane || !Array.isArray(selectedEntries) || selectedEntries.length === 0) {
        return [];
    }

    const merged = [];
    const submenuByLabel = new Map();

    for (let i = 0; i < _vrViewers.length; i++) {
        const viewer = _vrViewers[i];
        if (typeof viewer.getContextMenuItems !== 'function') continue;

        let produced = null;
        try {
            produced = viewer.getContextMenuItems(pane, selectedEntries);
        } catch (err) {
            console.warn(`[viewer_registry] getContextMenuItems failed for "${viewer.id}":`, err);
            continue;
        }
        if (!Array.isArray(produced) || produced.length === 0) continue;

        for (let j = 0; j < produced.length; j++) {
            const item = produced[j];
            if (!item) continue;

            if (Array.isArray(item.children) && item.children.length > 0 && typeof item.label === 'string') {
                const existing = submenuByLabel.get(item.label);
                if (existing) {
                    existing.children.push({ type: 'separator' });
                    for (let k = 0; k < item.children.length; k++) {
                        existing.children.push(item.children[k]);
                    }
                } else {
                    const cloned = Object.assign({}, item, { children: item.children.slice() });
                    submenuByLabel.set(item.label, cloned);
                    merged.push(cloned);
                }
            } else {
                merged.push(item);
            }
        }
    }

    return merged;
}

export function handleViewerDoubleClick(pane, entry) {
    if (!pane || !entry) return false;
    const viewer = findViewerForEntry(entry, pane);
    if (!viewer || typeof viewer.onDoubleClick !== 'function') {
        return false;
    }
    try {
        return viewer.onDoubleClick(pane, entry) !== false;
    } catch (err) {
        console.warn(`[viewer_registry] onDoubleClick failed for "${viewer.id}":`, err);
        return false;
    }
}

export function getViewerRowIconKey(entry, pane = null) {
    if (!entry) return null;
    const viewer = findViewerForEntry(entry, pane);
    if (!viewer || typeof viewer.getRowIconKey !== 'function') {
        return null;
    }
    try {
        return viewer.getRowIconKey(entry, pane) || null;
    } catch (err) {
        console.warn(`[viewer_registry] getRowIconKey failed for "${viewer.id}":`, err);
        return null;
    }
}

function _vrJoinDiskPath(dir, name) {
    const d = String(dir || '');
    const n = String(name || '');
    if (!d) return n;
    if (!n) return d;
    if (d.endsWith('\\') || d.endsWith('/')) return `${d}${n}`;
    return `${d}\\${n}`;
}

function _vrGameShort(gameId) {
    const g = String(gameId || '').toLowerCase();
    if (g === 'td') return 'TD';
    if (g === 'ra1') return 'RA1';
    if (g === 'ts') return 'TS';
    if (g === 'ra2') return 'RA2';
    if (g === 'yr') return 'YR';
    return 'MIX';
}

function _vrFormatMixTooltip(location) {
    if (!location || location.kind !== 'mix') return '';
    const chain = (Array.isArray(location.nestedChain) && location.nestedChain.length > 0)
        ? t('pane_mix_nested_tooltip', {
            chain: location.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
        })
        : '';
    return `${location.rootPath || ''}${chain}`;
}

function _vrFormatBagTooltip(location) {
    if (!location || location.kind !== 'bag') return '';
    const parentTxt = location.parent
        ? (location.parent.kind === 'mix'
            ? _vrFormatMixTooltip(location.parent)
            : String(location.parent.path || ''))
        : '';
    const pair = `${location.bagName || ''} + ${location.idxName || ''}`;
    return parentTxt ? `${parentTxt} › ${pair}` : pair;
}

export function buildInspectorFileMetaRows(pane, entry, opts = {}) {
    if (!entry) return [];
    const loc = pane && pane.location ? pane.location : null;
    const inMix = !!(loc && isMixLocation(loc));
    const inBag = !!(loc && isBagLocation(loc));

    const includeType = opts.includeType === true;
    const includeSize = opts.includeSize !== false;
    const includeId = opts.includeId !== false;
    const includeOffset = opts.includeOffset !== false;
    const includeModified = opts.includeModified !== false;
    const includeNameStatus = opts.includeNameStatus !== false;
    const includeContext = opts.includeContext !== false;
    const includeLocation = opts.includeLocation !== false;

    const rows = [];
    if (includeType) {
        rows.push([
            t('pane_insp_type'),
            entry.isDir ? t('pane_insp_type_folder') : (entry.fileType || 'BIN')
        ]);
    }
    if (includeSize) {
        const overrideBytes = Number(opts.sizeOverride);
        const rawBytes = (Number.isFinite(overrideBytes) && overrideBytes > 0)
            ? overrideBytes
            : (Number(entry.size) || 0);
        rows.push([
            t('pane_insp_size'),
            entry.isDir ? '—' : `${formatBytes(rawBytes)} (${formatBytes(rawBytes, 'bytes')})`
        ]);
    }
    if (includeId && entry.idHex) {
        rows.push([t('pane_insp_id_hex'), entry.idHex]);
    }
    if (includeOffset && entry.offset !== null && entry.offset !== undefined) {
        rows.push([t('pane_insp_offset'), `0x${Number(entry.offset).toString(16).toUpperCase().padStart(8, '0')}`]);
    }
    if (includeModified && entry.modifiedMs) {
        rows.push([t('pane_insp_modified'), formatDate(entry.modifiedMs)]);
    }
    if (includeNameStatus && inMix && entry.nameKnown === false) {
        rows.push([t('pane_insp_name_status'), t('pane_insp_name_unknown')]);
    }
    if (includeContext && loc) {
        const profile = resolveProfileForLocation(loc);
        const profileLabel = profile
            ? (profile.game && profile.game !== 'other'
                ? `${profile.name} (${_vrGameShort(profile.game)})`
                : profile.name)
            : null;
        if (profileLabel) {
            rows.push([t('pane_insp_context'), profileLabel]);
        }
    }
    if (includeLocation && loc) {
        const locVal = inBag
            ? _vrFormatBagTooltip(loc)
            : (inMix ? loc.rootPath : _vrJoinDiskPath(loc.path, entry.name));
        if (locVal) {
            rows.push([t('pane_insp_location'), locVal]);
        }
    }
    return rows;
}

export function renderInspectorFileMetaCardHtml(pane, entry, opts = {}) {
    if (!entry) return '';
    const rows = buildInspectorFileMetaRows(pane, entry, Object.assign({ includeType: true }, opts));
    return `
        <div class="inspector-card">
            <div class="inspector-card-title">${escapeHtml(entry.name || '')}</div>
            <div class="inspector-meta-grid">
                ${rows.map(([k, v]) => `
                    <span class="inspector-meta-key">${escapeHtml(k)}</span>
                    <span class="inspector-meta-val">${escapeHtml(v)}</span>
                `).join('')}
            </div>
        </div>
    `;
}
