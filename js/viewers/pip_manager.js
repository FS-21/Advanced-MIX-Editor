/**
 * Advanced MIX Editor — Native Multi-Monitor Picture-in-Picture Inspector Manager
 * Coordinates independent Tauri OS WebviewWindow (pip-*) floating inspector windows
 * across monitors with per-category limits, session pinning, cross-window media
 * auto-pause, smart deduplication, always-on-top pinning, and status-bar tray sync.
 */

import { APP_NAME, ICONS } from '../core/constants.js';
import {
    api,
    isNativeApp,
    getCurrentWindowLabel,
    listenWindowEvent
} from '../core/native_bridge.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationKey,
    locationLabel,
    formatBytes
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    updateToolbarState
} from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    findViewerById,
    findViewerForEntry,
    renderRegisteredInspector
} from './registry.js';

const _PIPM_MIN_W = 320;
const _PIPM_MIN_H = 240;
const _PIPM_MAX_LIMIT = 9999;
const _PIPM_MAX_SNAP_ENTRIES = 2000;
const _PIPM_VALID_PIN_KINDS = new Set(['video', 'shp', 'vxl', 'tmp', 'map']);
const _PIPM_SIBLING_EXT_RE = /\.(pal|hva|vpl|vxl|ini|idx|bag)$/i;

export const PIP_VIEWER_CATEGORIES = Object.freeze([
    Object.freeze({
        key: 'video',
        iniKey: 'Video',
        viewerIds: Object.freeze(['video']),
        defaultLimit: 1,
        labelKey: 'pref_pip_cat_video',
        formats: 'VQA, BIK, AVI, MP4, WebM, MKV',
        defaultWidth: 600,
        defaultHeight: 440
    }),
    Object.freeze({
        key: 'audio',
        iniKey: 'Audio',
        viewerIds: Object.freeze(['audio', 'bag-bank']),
        defaultLimit: 1,
        labelKey: 'pref_pip_cat_audio',
        formats: 'AUD, WAV, VOC, MP3, OGG, FLAC, BAG',
        defaultWidth: 460,
        defaultHeight: 350
    }),
    Object.freeze({
        key: 'vxl',
        iniKey: 'Vxl',
        viewerIds: Object.freeze(['vxl']),
        defaultLimit: 2,
        labelKey: 'pref_pip_cat_vxl',
        formats: 'VXL',
        defaultWidth: 560,
        defaultHeight: 520
    }),
    Object.freeze({
        key: 'hvaVpl',
        iniKey: 'HvaVpl',
        viewerIds: Object.freeze(['hva', 'vpl']),
        defaultLimit: 2,
        labelKey: 'pref_pip_cat_hva_vpl',
        formats: 'HVA, VPL',
        defaultWidth: 500,
        defaultHeight: 450
    }),
    Object.freeze({
        key: 'shp',
        iniKey: 'Shp',
        viewerIds: Object.freeze(['shp']),
        defaultLimit: 4,
        labelKey: 'pref_pip_cat_shp',
        formats: 'SHP',
        defaultWidth: 520,
        defaultHeight: 500
    }),
    Object.freeze({
        key: 'tmp',
        iniKey: 'Tmp',
        viewerIds: Object.freeze(['tmp']),
        defaultLimit: 4,
        labelKey: 'pref_pip_cat_tmp',
        formats: 'TMP / TEM / SNO / URB / DES / LUN',
        defaultWidth: 640,
        defaultHeight: 560
    }),
    Object.freeze({
        key: 'map',
        iniKey: 'Map',
        viewerIds: Object.freeze(['map']),
        defaultLimit: 2,
        labelKey: 'pref_pip_cat_map',
        formats: 'MAP / MPR / YRM',
        defaultWidth: 740,
        defaultHeight: 580
    }),
    Object.freeze({
        key: 'image',
        iniKey: 'Image',
        viewerIds: Object.freeze(['image']),
        defaultLimit: 4,
        labelKey: 'pref_pip_cat_image',
        formats: 'PNG, PCX, BMP, TGA, DDS, CPS, GIF',
        defaultWidth: 480,
        defaultHeight: 440
    }),
    Object.freeze({
        key: 'palette',
        iniKey: 'Palette',
        viewerIds: Object.freeze(['palette']),
        defaultLimit: 4,
        labelKey: 'pref_pip_cat_palette',
        formats: 'PAL',
        defaultWidth: 780,
        defaultHeight: 620
    }),
    Object.freeze({
        key: 'font',
        iniKey: 'Font',
        viewerIds: Object.freeze(['fnt']),
        defaultLimit: 2,
        labelKey: 'pref_pip_cat_font',
        formats: 'FNT (TD / RA1 / TS / RA2 / YR)',
        defaultWidth: 880,
        defaultHeight: 660
    }),
    Object.freeze({
        key: 'csf',
        iniKey: 'Csf',
        viewerIds: Object.freeze(['csf']),
        defaultLimit: 2,
        labelKey: 'pref_pip_cat_csf',
        formats: 'CSF',
        defaultWidth: 680,
        defaultHeight: 520
    }),
    Object.freeze({
        key: 'text',
        iniKey: 'Text',
        viewerIds: Object.freeze(['text']),
        defaultLimit: 4,
        labelKey: 'pref_pip_cat_text',
        formats: 'INI, TXT, LOG, CFG, CSV, JSON',
        defaultWidth: 580,
        defaultHeight: 500
    }),
    Object.freeze({
        key: 'hex',
        iniKey: 'Hex',
        viewerIds: Object.freeze(['hex']),
        defaultLimit: 2,
        labelKey: 'pref_pip_cat_hex',
        formats: 'BIN / Hex',
        defaultWidth: 680,
        defaultHeight: 500
    }),
    Object.freeze({
        key: 'archive',
        iniKey: 'Archive',
        viewerIds: Object.freeze(['mix', 'lmd', 'gmd', 'gmc']),
        defaultLimit: 2,
        labelKey: 'pref_pip_cat_archive',
        formats: 'MIX, MMX, YRO, LMD, GMD, GMC',
        defaultWidth: 540,
        defaultHeight: 460
    }),
    Object.freeze({
        key: 'tasks',
        iniKey: 'Tasks',
        viewerIds: Object.freeze(['tasks']),
        defaultLimit: 1,
        labelKey: 'pref_pip_cat_tasks',
        formats: 'Video, HD Map, PreviewPack',
        defaultWidth: 440,
        defaultHeight: 540
    })
]);

const _PIPM_VIEWER_TO_CATEGORY = new Map();
const _PIPM_CATEGORY_MAP = new Map();
for (let i = 0; i < PIP_VIEWER_CATEGORIES.length; i++) {
    const cat = PIP_VIEWER_CATEGORIES[i];
    _PIPM_CATEGORY_MAP.set(cat.key, cat);
    for (let j = 0; j < cat.viewerIds.length; j++) {
        _PIPM_VIEWER_TO_CATEGORY.set(cat.viewerIds[j], cat.key);
    }
}

const _PIPM_VIEWER_ICON_MAP = Object.freeze({
    video: 'video',
    audio: 'audio',
    'bag-bank': 'bag',
    vxl: 'cube',
    hva: 'skeleton',
    vpl: 'sliders',
    shp: 'layers',
    tmp: 'grid',
    map: 'locate',
    image: 'image',
    palette: 'palette',
    fnt: 'font',
    csf: 'csf',
    text: 'text',
    hex: 'hex',
    mix: 'mix',
    lmd: 'mix',
    gmd: 'mix',
    gmc: 'mix',
    tasks: 'layers'
});

const _pipmWindows = new Map();
const _pipmLocalPayloads = new Map();
const _pipmClosingPromises = new Map();
const _pipmPendingCloseUntil = new Map();
const _pipmUnlisteners = [];

let _pipmTrayMenuEl = null;
let _pipmTrayMenuOpen = false;
let _pipmGlobalsBound = false;
let _pipmEventsBound = false;
let _pipmMeasureCtx = null;
let _pipmLastSig = '';
let _pipmHost = null;
let _pipmTasksHostMount = null;
let _pipmRecentDockKey = '';
let _pipmRecentDockAt = 0;

export function registerTasksPipHostMount(fn) {
    _pipmTasksHostMount = typeof fn === 'function' ? fn : null;
}

const _pipmHooks = {
    onRevealTarget: null,
    onDockReturn: null,
    onCountChange: null,
    confirmDiscardDirty: null,
    onPauseDockedMedia: null
};

/* ==========================================================================
   ICON, PREFERENCE & CATEGORY HELPERS
   ========================================================================== */

function _pipmIcon(key, fallbackKey = 'file') {
    if (ICONS && typeof ICONS[key] === 'string' && ICONS[key]) {
        return ICONS[key];
    }
    if (ICONS && typeof ICONS[fallbackKey] === 'string' && ICONS[fallbackKey]) {
        return ICONS[fallbackKey];
    }
    return '';
}

function _pipmSelfLabel() {
    if (_pipmHost && _pipmHost.label) return _pipmHost.label;
    try {
        const lbl = getCurrentWindowLabel();
        if (typeof lbl === 'string' && lbl) return lbl;
    } catch (_) {}
    return 'main';
}

function _pipmSanitizeLimit(raw, fallback) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
        return fallback;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    const iv = Math.trunc(n);
    if (iv < 0) return -1;
    if (iv > _PIPM_MAX_LIMIT) return _PIPM_MAX_LIMIT;
    return iv;
}

function _pipmGetPrefs() {
    const raw = (state && state.prefs && state.prefs.pip && typeof state.prefs.pip === 'object')
        ? state.prefs.pip
        : {};
    const limitPolicy = String(raw.limitPolicy || '').trim().toLowerCase() === 'warn'
        ? 'warn'
        : 'replaceOldest';
    const autoPauseAudio = raw.autoPauseAudio !== false;
    const limits = {};
    for (let i = 0; i < PIP_VIEWER_CATEGORIES.length; i++) {
        const cat = PIP_VIEWER_CATEGORIES[i];
        limits[cat.key] = _pipmSanitizeLimit(raw[cat.key], cat.defaultLimit);
    }
    return { limitPolicy, autoPauseAudio, limits };
}

export function getPipCategoryForViewer(viewerId) {
    if (typeof viewerId !== 'string') return null;
    const key = viewerId.trim().toLowerCase();
    if (!key) return null;
    return _PIPM_VIEWER_TO_CATEGORY.get(key) || null;
}

function _pipmGetCategoryDef(catKey) {
    return _PIPM_CATEGORY_MAP.get(catKey) || _PIPM_CATEGORY_MAP.get('hex');
}

function _pipmGetCategoryLabel(catKey) {
    const def = _pipmGetCategoryDef(catKey);
    return def ? t(def.labelKey) : String(catKey || '');
}

function _pipmGetViewerLabel(viewer, viewerId) {
    if (viewer && viewer.labelKey) {
        return t(viewer.labelKey);
    }
    const id = String(viewerId || (viewer && viewer.id) || '').toLowerCase();
    if (id === 'bag-bank') {
        return t('pip_viewer_bag_bank');
    }
    if (id === 'tasks') {
        return t('tasks_pip_title');
    }
    return id ? id.toUpperCase() : '';
}

function _pipmGetViewerIconHtml(viewer, entry, pane, fallbackViewerId = '') {
    let iconKey = null;
    if (viewer && typeof viewer.getRowIconKey === 'function' && entry) {
        try {
            iconKey = viewer.getRowIconKey(entry, pane) || null;
        } catch (_) {
            iconKey = null;
        }
    }
    const vid = String((viewer && viewer.id) || fallbackViewerId || '').toLowerCase();
    if (!iconKey && vid) {
        iconKey = _PIPM_VIEWER_ICON_MAP[vid] || null;
    }
    return _pipmIcon(iconKey || 'file', 'file');
}

/* ==========================================================================
   TARGET KEYS & DETACHED PANE / ENTRY SNAPSHOTS
   ========================================================================== */

function _pipmExtractLocation(paneOrLocation) {
    if (!paneOrLocation || typeof paneOrLocation !== 'object') return null;
    if (paneOrLocation.location && typeof paneOrLocation.location === 'object') {
        return paneOrLocation.location;
    }
    return paneOrLocation;
}

function _pipmEntryIdentity(location, entry) {
    if (!entry || typeof entry !== 'object') return '';
    if (isMixLocation(location) && entry.id !== null && entry.id !== undefined && entry.id !== '') {
        const num = Number(entry.id);
        if (Number.isFinite(num)) {
            return `id:${num >>> 0}`;
        }
    }
    return `name:${String(entry.name || '').toLowerCase()}`;
}

export function buildPipTargetKey(paneOrLocation, entry, viewerId = null) {
    const loc = _pipmExtractLocation(paneOrLocation);
    if (!loc || !entry) return '';
    const locPart = locationKey(loc);
    const entryPart = _pipmEntryIdentity(loc, entry);
    if (!locPart || !entryPart) return '';
    const vid = (typeof viewerId === 'string' && viewerId.trim())
        ? viewerId.trim().toLowerCase()
        : '*';
    return `${locPart}::${entryPart}::${vid}`;
}

function _pipmBaseTargetKey(location, entry) {
    if (!location || !entry) return '';
    const locPart = locationKey(location);
    const entryPart = _pipmEntryIdentity(location, entry);
    if (!locPart || !entryPart) return '';
    return `${locPart}::${entryPart}`;
}

function _pipmStripViewerFromKey(dedupeKey) {
    const raw = String(dedupeKey || '');
    const idx = raw.lastIndexOf('::');
    return idx > 0 ? raw.slice(0, idx) : raw;
}

function _pipmClonePlain(obj) {
    if (obj === null || obj === undefined || typeof obj !== 'object') return null;
    try {
        return JSON.parse(JSON.stringify(obj));
    } catch (_) {
        return Array.isArray(obj) ? obj.slice() : Object.assign({}, obj);
    }
}

function _pipmCloneEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    return _pipmClonePlain(entry);
}

function _pipmTrimEntryForSnap(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const out = {
        name: String(entry.name || ''),
        size: Number(entry.size) || 0,
        isDir: !!entry.isDir
    };
    if (entry.id !== null && entry.id !== undefined && entry.id !== '') out.id = entry.id;
    if (entry.fileType) out.fileType = String(entry.fileType);
    if (entry.ext) out.ext = String(entry.ext);
    if (entry.key !== null && entry.key !== undefined) out.key = String(entry.key);
    if (entry.isMix) out.isMix = true;
    if (entry.isBag) out.isBag = true;
    if (entry.offset !== null && entry.offset !== undefined) out.offset = Number(entry.offset) || 0;
    if (entry.modified !== null && entry.modified !== undefined) out.modified = entry.modified;
    if (entry.hashUnknown) out.hashUnknown = true;
    if (entry.sampleRate !== undefined) out.sampleRate = entry.sampleRate;
    if (entry.channels !== undefined) out.channels = entry.channels;
    if (entry.flags !== undefined) out.flags = entry.flags;
    return out;
}

function _pipmSelectSnapEntries(rawEntries, clonedEntry) {
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];
    if (rawEntries.length <= _PIPM_MAX_SNAP_ENTRIES) {
        return rawEntries.map(_pipmTrimEntryForSnap).filter(Boolean);
    }
    const targetName = String((clonedEntry && clonedEntry.name) || '').toLowerCase();
    const dotIdx = targetName.lastIndexOf('.');
    const targetStem = dotIdx > 0 ? targetName.slice(0, dotIdx) : targetName;
    const targetId = (clonedEntry && clonedEntry.id !== null && clonedEntry.id !== undefined)
        ? String(clonedEntry.id)
        : null;

    const chosen = [];
    for (let i = 0; i < rawEntries.length && chosen.length < _PIPM_MAX_SNAP_ENTRIES; i++) {
        const it = rawEntries[i];
        if (!it || it.isDir) continue;
        const nm = String(it.name || '').toLowerCase();
        const isSelf = (targetId !== null && it.id !== undefined && String(it.id) === targetId)
            || (targetName && nm === targetName);
        const isSameStem = targetStem && nm.startsWith(`${targetStem}.`);
        const isSibling = _PIPM_SIBLING_EXT_RE.test(nm);
        if (isSelf || isSameStem || isSibling) {
            const trimmed = _pipmTrimEntryForSnap(it);
            if (trimmed) chosen.push(trimmed);
        }
    }
    return chosen;
}

function _pipmSerializePaneSnap(pane, clonedLocation, clonedEntry) {
    const src = (pane && typeof pane === 'object') ? pane : {};
    return {
        id: String(src.id || ''),
        location: cloneLocation(clonedLocation),
        parentLocation: src.parentLocation ? cloneLocation(src.parentLocation) : null,
        entries: _pipmSelectSnapEntries(src.entries, clonedEntry),
        mixMeta: src.mixMeta ? _pipmClonePlain(src.mixMeta) : null,
        bagMeta: src.bagMeta ? _pipmClonePlain(src.bagMeta) : null,
        generation: Number(src.generation) || 0,
        mixGeneration: Number(src.mixGeneration !== undefined ? src.mixGeneration : src.generation) || 0,
        diskFreeBytes: src.diskFreeBytes ?? null,
        sortBy: String(src.sortBy || 'name'),
        sortDir: String(src.sortDir || 'asc'),
        isPipSnapshot: true
    };
}

function _pipmHydratePaneSnap(rawSnap, clonedLocation, clonedEntry) {
    const src = (rawSnap && typeof rawSnap === 'object') ? rawSnap : {};
    const loc = clonedLocation ? cloneLocation(clonedLocation) : (src.location ? cloneLocation(src.location) : null);
    const entries = Array.isArray(src.entries) ? src.entries.slice() : [];
    const selectedKeys = new Set();
    if (clonedEntry) {
        if (clonedEntry.key !== undefined && clonedEntry.key !== null) {
            selectedKeys.add(String(clonedEntry.key));
        } else if (clonedEntry.name) {
            selectedKeys.add(String(clonedEntry.name));
        }
    }
    return {
        id: String(src.id || ''),
        location: loc,
        parentLocation: src.parentLocation ? cloneLocation(src.parentLocation) : null,
        entries,
        mixMeta: src.mixMeta ? _pipmClonePlain(src.mixMeta) : null,
        bagMeta: src.bagMeta ? _pipmClonePlain(src.bagMeta) : null,
        generation: Number(src.generation) || 0,
        mixGeneration: Number(src.mixGeneration !== undefined ? src.mixGeneration : src.generation) || 0,
        diskFreeBytes: src.diskFreeBytes ?? null,
        isStale: false,
        staleReason: null,
        loading: false,
        error: null,
        filter: '',
        sortBy: String(src.sortBy || 'name'),
        sortDir: String(src.sortDir || 'asc'),
        selectedKeys,
        lastClickedKey: null,
        focusedKey: null,
        history: loc ? [cloneLocation(loc)] : [],
        historyIndex: loc ? 0 : -1,
        scrollTop: 0,
        isPipSnapshot: true
    };
}

/* ==========================================================================
   CANONICAL PATH & LEFT-TRUNCATED LTR DISPLAY FORMATTING
   ========================================================================== */

function _pipmFormatNestedName(step) {
    if (!step || typeof step !== 'object') return '';
    if (step.name && String(step.name).trim()) {
        return String(step.name).trim();
    }
    const idNum = Number(step.id) >>> 0;
    return `0x${idNum.toString(16).toUpperCase().padStart(8, '0')}`;
}

function _pipmSplitDiskParts(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw) return { sep: '\\', parts: [] };
    const winMatch = raw.match(/^([a-zA-Z]:)[\\/]?(.*)$/);
    if (winMatch) {
        const drive = winMatch[1].toUpperCase();
        const rest = winMatch[2].replace(/[\\/]+$/, '');
        const parts = rest ? [drive, ...rest.split(/[\\/]+/).filter(Boolean)] : [`${drive}\\`];
        return { sep: '\\', parts };
    }
    if (raw.startsWith('\\\\')) {
        const clean = raw.slice(2).replace(/[\\/]+$/, '');
        const segs = clean.split(/[\\/]+/).filter(Boolean);
        if (segs.length >= 2) {
            return { sep: '\\', parts: [`\\\\${segs[0]}\\${segs[1]}`, ...segs.slice(2)] };
        }
        return { sep: '\\', parts: [raw] };
    }
    const posixParts = raw.split('/').filter(Boolean);
    if (raw.startsWith('/')) {
        return { sep: '/', parts: posixParts.length > 0 ? [`/${posixParts[0]}`, ...posixParts.slice(1)] : ['/'] };
    }
    return { sep: raw.includes('\\') ? '\\' : '/', parts: raw.split(/[\\/]+/).filter(Boolean) };
}

function _pipmExtractLocationChain(location) {
    if (!location || typeof location !== 'object') {
        return { diskPath: '', sep: '\\', diskParts: [], archiveParts: [] };
    }
    if (isBagLocation(location)) {
        const parentInfo = _pipmExtractLocationChain(location.parent);
        const bagLabel = String(location.bagName || location.idxName || '').trim();
        if (bagLabel) {
            parentInfo.archiveParts.push(bagLabel);
        }
        return parentInfo;
    }
    if (isMixLocation(location)) {
        const rootPath = String(location.rootPath || '').trim();
        const split = _pipmSplitDiskParts(rootPath);
        const archiveParts = Array.isArray(location.nestedChain)
            ? location.nestedChain.map(_pipmFormatNestedName).filter(Boolean)
            : [];
        return {
            diskPath: rootPath,
            sep: split.sep,
            diskParts: split.parts,
            archiveParts
        };
    }
    const dirPath = String(location.path || '').trim();
    const split = _pipmSplitDiskParts(dirPath);
    return {
        diskPath: dirPath,
        sep: split.sep,
        diskParts: split.parts,
        archiveParts: []
    };
}

function _pipmFormatCanonicalPath(location, entryName) {
    const chain = _pipmExtractLocationChain(location);
    const name = String(entryName || '').trim();
    const rootClean = chain.diskPath.replace(/[\\/]+$/, '');
    const isDriveOnly = /^[a-zA-Z]:$/.test(rootClean);
    const base = isDriveOnly ? `${rootClean}\\` : (rootClean || chain.diskPath);

    if (chain.archiveParts.length > 0 || isMixLocation(location) || isBagLocation(location)) {
        const nodes = [];
        if (base) nodes.push(base);
        for (let i = 0; i < chain.archiveParts.length; i++) {
            nodes.push(chain.archiveParts[i]);
        }
        if (name) nodes.push(name);
        return nodes.join(' > ');
    }
    if (!base) return name;
    if (!name) return base;
    if (base.endsWith('\\') || base.endsWith('/')) {
        return `${base}${name}`;
    }
    return `${base}${chain.sep}${name}`;
}

function _pipmFormatContainerFull(location) {
    const chain = _pipmExtractLocationChain(location);
    const base = chain.diskPath;
    if (chain.archiveParts.length === 0) {
        return base;
    }
    const suffix = chain.archiveParts.join(' \u25B8 ');
    return base ? `${base} \u25B8 ${suffix}` : suffix;
}

function _pipmMeasureTextPx(text, fontSpec) {
    if (!text) return 0;
    try {
        if (!_pipmMeasureCtx && typeof document !== 'undefined') {
            const canvas = document.createElement('canvas');
            _pipmMeasureCtx = canvas.getContext('2d');
        }
        if (_pipmMeasureCtx) {
            _pipmMeasureCtx.font = fontSpec;
            return _pipmMeasureCtx.measureText(text).width;
        }
    } catch (_) {}
    return text.length * 6.2;
}

function _pipmTruncateSingleLeft(text, maxPx, fontSpec) {
    const ellipsis = '\u2026';
    if (!text) return '';
    if (_pipmMeasureTextPx(text, fontSpec) <= maxPx) return text;
    if (maxPx <= _pipmMeasureTextPx(ellipsis, fontSpec)) return ellipsis;

    let lo = 1;
    let hi = text.length;
    let best = ellipsis + text.slice(-1);
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = ellipsis + text.slice(text.length - mid);
        if (_pipmMeasureTextPx(candidate, fontSpec) <= maxPx) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

function _pipmComputeFallbackCompactPath(location) {
    const chain = _pipmExtractLocationChain(location);
    const sep = chain.sep;
    const arrow = ' \u25B8 ';
    const diskTail = chain.diskParts.length > 2
        ? `\u2026${sep}${chain.diskParts.slice(-2).join(sep)}`
        : chain.diskParts.join(sep);
    if (chain.archiveParts.length === 0) {
        return diskTail || chain.diskPath;
    }
    const archTail = chain.archiveParts.length > 2
        ? `\u2026${arrow}${chain.archiveParts.slice(-2).join(arrow)}`
        : chain.archiveParts.join(arrow);
    return diskTail ? `${diskTail}${arrow}${archTail}` : archTail;
}

function _pipmComputeLeftTruncatedPath(location, maxPx, fontSpec) {
    const full = _pipmFormatContainerFull(location);
    if (!full) return '';
    if (!Number.isFinite(maxPx) || maxPx <= 0) {
        return _pipmComputeFallbackCompactPath(location);
    }
    if (_pipmMeasureTextPx(full, fontSpec) <= maxPx) {
        return full;
    }

    const chain = _pipmExtractLocationChain(location);
    const sep = chain.sep;
    const arrow = ' \u25B8 ';
    const ellipsis = '\u2026';

    const tokens = [];
    for (let i = 0; i < chain.diskParts.length; i++) {
        tokens.push({ text: chain.diskParts[i], joiner: i === 0 ? '' : sep });
    }
    for (let i = 0; i < chain.archiveParts.length; i++) {
        tokens.push({ text: chain.archiveParts[i], joiner: tokens.length === 0 ? '' : arrow });
    }

    if (tokens.length === 0) {
        return _pipmTruncateSingleLeft(full, maxPx, fontSpec);
    }

    for (let start = 1; start < tokens.length; start++) {
        const leadJoiner = tokens[start].joiner === arrow ? arrow : sep;
        let tail = tokens[start].text;
        for (let k = start + 1; k < tokens.length; k++) {
            tail += tokens[k].joiner + tokens[k].text;
        }
        const candidate = `${ellipsis}${leadJoiner}${tail}`;
        if (_pipmMeasureTextPx(candidate, fontSpec) <= maxPx) {
            return candidate;
        }
    }

    return _pipmTruncateSingleLeft(tokens[tokens.length - 1].text, maxPx, fontSpec);
}

function _pipmFormatOsTitle(fileName, dirty) {
    const clean = String(fileName || t('pip_untitled')).trim() || t('pip_untitled');
    return dirty ? `\u25CF ${clean} \u2014 ${APP_NAME}` : `${clean} \u2014 ${APP_NAME}`;
}

function _pipmBuildInfoTooltip(meta, includeClickHint = false) {
    const viewer = meta.viewer || findViewerById(meta.viewerId);
    const viewerLabel = _pipmGetViewerLabel(viewer, meta.viewerId);
    const sizeRaw = (meta.entry && meta.entry.size !== undefined) ? meta.entry.size : meta.size;
    const sizeText = (sizeRaw !== null && sizeRaw !== undefined && Number.isFinite(Number(sizeRaw)))
        ? formatBytes(sizeRaw)
        : '';
    const parts = [];
    if (viewerLabel) parts.push(viewerLabel);
    if (sizeText) parts.push(sizeText);
    if (meta.alwaysOnTop) parts.push(t('pip_btn_pin'));
    if (meta.dirty) parts.push(t('pip_dirty_label'));
    if (includeClickHint) parts.push(t('pip_tray_click_restore'));
    const line1 = String(meta.fullPath || meta.displayPath || meta.fileName || '');
    const line2 = parts.join(' \u00B7 ') || String(meta.fileName || '');
    return `${line1}\n${line2}`;
}

/* ==========================================================================
   REGISTRY RECORD NORMALIZATION
   ========================================================================== */

function _pipmNormalizeRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const label = String(raw.label || raw.id || '').trim();
    if (!label) return null;

    const cached = _pipmLocalPayloads.get(label) || null;
    const payload = (raw.payload && typeof raw.payload === 'object') ? raw.payload : cached;
    const location = (payload && payload.location) ? cloneLocation(payload.location) : null;
    const entry = (payload && payload.entry) ? _pipmCloneEntry(payload.entry) : null;
    const viewerId = String(raw.viewerId || (payload && payload.viewerId) || '').trim();
    const category = String(
        raw.category
        || (payload && payload.category)
        || getPipCategoryForViewer(viewerId)
        || 'hex'
    ).trim();
    const dedupeKey = String(
        raw.dedupeKey
        || raw.targetKey
        || (payload && (payload.dedupeKey || payload.targetKey))
        || (location && entry ? buildPipTargetKey(location, entry, viewerId) : '')
    );
    const baseTargetKey = String(
        (payload && payload.baseTargetKey)
        || (location && entry ? _pipmBaseTargetKey(location, entry) : _pipmStripViewerFromKey(dedupeKey))
    );
    const fileName = String(
        raw.fileName
        || (payload && payload.fileName)
        || (entry && entry.name)
        || t('pip_untitled')
    );
    const shortContainer = String(
        (payload && payload.shortContainer)
        || (location ? locationLabel(location) : '')
    );
    const fullPath = String(
        raw.displayPath
        || (payload && (payload.fullPath || payload.displayPath))
        || (location ? _pipmFormatCanonicalPath(location, fileName) : fileName)
    );
    const viewer = findViewerById(viewerId);
    const size = (entry && entry.size !== undefined)
        ? entry.size
        : ((payload && payload.size !== undefined) ? payload.size : null);

    return {
        id: label,
        label,
        ownerLabel: String(raw.ownerLabel || (payload && payload.ownerLabel) || ''),
        sourcePaneId: String((payload && payload.sourcePaneId) || ''),
        dedupeKey,
        targetKey: dedupeKey,
        baseTargetKey,
        category,
        viewerId,
        forcedViewerId: (payload && payload.forcedViewerId) ? String(payload.forcedViewerId) : (viewerId || null),
        viewer,
        fileName,
        title: String(raw.title || fileName),
        shortContainer,
        displayPath: fullPath,
        fullPath,
        location,
        entry,
        size,
        alwaysOnTop: Boolean(raw.alwaysOnTop),
        dirty: Boolean(raw.dirty),
        minimized: Boolean(raw.minimized),
        createdSeq: Number(raw.createdSeq) || 0,
        iconHtml: _pipmGetViewerIconHtml(viewer, entry, null, viewerId)
    };
}

function _pipmPublicInfo(rec) {
    if (!rec) return null;
    return {
        id: rec.label || rec.id,
        label: rec.label || rec.id,
        ownerLabel: rec.ownerLabel || '',
        paneId: rec.sourcePaneId || '',
        location: rec.location ? cloneLocation(rec.location) : null,
        entry: rec.entry ? _pipmCloneEntry(rec.entry) : null,
        viewerId: rec.viewerId || '',
        forcedViewerId: rec.forcedViewerId || rec.viewerId || null,
        category: rec.category || 'hex',
        targetKey: rec.targetKey || rec.dedupeKey || '',
        dedupeKey: rec.dedupeKey || rec.targetKey || '',
        fileName: rec.fileName || '',
        title: rec.fileName || rec.title || '',
        shortContainer: rec.shortContainer || '',
        displayPath: rec.displayPath || rec.fullPath || '',
        fullPath: rec.fullPath || rec.displayPath || '',
        alwaysOnTop: Boolean(rec.alwaysOnTop),
        dirty: Boolean(rec.dirty),
        minimized: Boolean(rec.minimized),
        maximized: false,
        createdSeq: Number(rec.createdSeq) || 0
    };
}

function _pipmPayloadToPublicInfo(eventPayload) {
    if (!eventPayload || typeof eventPayload !== 'object') return null;
    const inner = (eventPayload.payload && typeof eventPayload.payload === 'object')
        ? eventPayload.payload
        : eventPayload;
    const location = inner.location ? cloneLocation(inner.location) : null;
    const entry = inner.entry ? _pipmCloneEntry(inner.entry) : null;
    const viewerId = String(inner.viewerId || inner.forcedViewerId || '');
    const fileName = String(inner.fileName || (entry && entry.name) || '');
    const fullPath = String(
        inner.fullPath
        || inner.displayPath
        || (location ? _pipmFormatCanonicalPath(location, fileName) : fileName)
    );
    return {
        id: String(eventPayload.label || inner.label || ''),
        label: String(eventPayload.label || inner.label || ''),
        ownerLabel: String(eventPayload.ownerLabel || inner.ownerLabel || ''),
        paneId: String(inner.sourcePaneId || inner.paneId || ''),
        location,
        entry,
        viewerId,
        forcedViewerId: inner.forcedViewerId || viewerId || null,
        category: String(inner.category || getPipCategoryForViewer(viewerId) || 'hex'),
        targetKey: String(inner.dedupeKey || inner.targetKey || ''),
        fileName,
        title: fileName,
        shortContainer: String(inner.shortContainer || (location ? locationLabel(location) : '')),
        displayPath: fullPath,
        fullPath
    };
}

function _pipmComputeRegistrySig() {
    const items = Array.from(_pipmWindows.values()).sort((a, b) => a.createdSeq - b.createdSeq);
    return items
        .map((w) => `${w.label}|${w.dedupeKey}|${w.dirty ? 1 : 0}|${w.minimized ? 1 : 0}|${w.alwaysOnTop ? 1 : 0}|${w.fileName}`)
        .join(';');
}

function _pipmMarkPendingClose(label) {
    if (!label) return;
    _pipmPendingCloseUntil.set(label, Date.now() + 900);
}

function _pipmApplyRegistryList(list, { silent = false } = {}) {
    const arr = Array.isArray(list) ? list : [];
    const now = Date.now();
    const rawLabels = new Set();
    const alive = new Set();
    const nextMap = new Map();

    for (let i = 0; i < arr.length; i++) {
        const rec = _pipmNormalizeRecord(arr[i]);
        if (!rec) continue;
        rawLabels.add(rec.label);
        const exp = _pipmPendingCloseUntil.get(rec.label);
        if (exp && now < exp) {
            continue;
        }
        alive.add(rec.label);
        nextMap.set(rec.label, rec);
    }

    for (const [lbl, exp] of Array.from(_pipmPendingCloseUntil.entries())) {
        if (!rawLabels.has(lbl) || now >= exp) {
            _pipmPendingCloseUntil.delete(lbl);
        }
    }

    for (const key of Array.from(_pipmLocalPayloads.keys())) {
        if (!alive.has(key)) {
            _pipmLocalPayloads.delete(key);
        }
    }

    const prevCount = _pipmWindows.size;
    _pipmWindows.clear();
    for (const [k, v] of nextMap.entries()) {
        _pipmWindows.set(k, v);
    }

    const sig = _pipmComputeRegistrySig();
    const changed = sig !== _pipmLastSig || prevCount !== _pipmWindows.size;
    _pipmLastSig = sig;

    if (!_pipmHost) {
        _pipmRenderTray();
        if (changed && !silent) {
            _pipmNotifyCountChange();
        }
    }
    return changed;
}

async function _pipmSyncRegistry({ silent = false } = {}) {
    if (!isNativeApp() || !api || typeof api.listPipWindows !== 'function') {
        return Array.from(_pipmWindows.values());
    }
    try {
        const list = await api.listPipWindows();
        if (Array.isArray(list)) {
            _pipmApplyRegistryList(list, { silent });
        }
    } catch (err) {
        console.warn('[pip_manager] listPipWindows failed:', err);
    }
    return Array.from(_pipmWindows.values());
}

/* ==========================================================================
   RUST SESSION PINNING & NATIVE DISCARD CONFIRMATION DIALOG
   ========================================================================== */

function _pipmCallPinSession(kind, sessionId, pinned) {
    if (!api || typeof api.setViewerSessionPinned !== 'function') return;
    if (!_PIPM_VALID_PIN_KINDS.has(kind)) return;
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    try {
        const res = api.setViewerSessionPinned({ kind, sessionId: sid, pinned: !!pinned });
        if (res && typeof res.catch === 'function') {
            res.catch(() => {});
        }
    } catch (_) {}
}

function _pipmFallbackConfirmDiscard(info) {
    const name = (info && info.fileName) || '';
    const host = document.getElementById('dialogsHost') || document.body;
    if (!host) return Promise.resolve(false);
    return new Promise((resolve) => {
        const dlg = document.createElement('dialog');
        dlg.className = 'dialog-dark';
        dlg.style.width = 'min(92vw, 430px)';
        dlg.innerHTML = `
            <div class="dialog-header">
                <h3>${escapeHtml(t('pip_discard_title'))}</h3>
                <button type="button" class="dialog-close" data-act="cancel" aria-label="${escapeHtml(t('dlg_btn_cancel'))}">&times;</button>
            </div>
            <div class="dialog-body">
                <div class="dialog-warning-box">${escapeHtml(t('pip_discard_msg', { name }))}</div>
            </div>
            <div class="dialog-footer">
                <button type="button" class="btn btn-sm" data-act="cancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
                <button type="button" class="btn btn-sm btn-danger" data-act="discard">${escapeHtml(t('pip_discard_confirm'))}</button>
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
        dlg.addEventListener('cancel', (e) => {
            e.preventDefault();
            finish(false);
        });
        dlg.querySelectorAll('[data-act="cancel"]').forEach((btn) => {
            btn.addEventListener('click', () => finish(false));
        });
        const discardBtn = dlg.querySelector('[data-act="discard"]');
        if (discardBtn) {
            discardBtn.addEventListener('click', () => finish(true));
        }
        host.appendChild(dlg);
        if (typeof dlg.showModal === 'function') {
            dlg.showModal();
        } else {
            dlg.setAttribute('open', '');
        }
    });
}

async function _pipmConfirmDiscard(recOrInfo) {
    const info = (recOrInfo && recOrInfo.label && recOrInfo.iconHtml !== undefined)
        ? _pipmPublicInfo(recOrInfo)
        : recOrInfo;
    if (!_pipmHost && typeof _pipmHooks.confirmDiscardDirty === 'function') {
        try {
            return !!(await _pipmHooks.confirmDiscardDirty(info));
        } catch (_) {
            return false;
        }
    }
    return _pipmFallbackConfirmDiscard(info);
}

/* ==========================================================================
   LOCAL MEDIA PAUSE & CROSS-WINDOW BROADCAST
   ========================================================================== */

function _pipmPauseDockedMediaElements(sourceInstanceId = null) {
    if (typeof _pipmHooks.onPauseDockedMedia === 'function') {
        try {
            _pipmHooks.onPauseDockedMedia();
        } catch (_) {}
    }
    if (typeof document !== 'undefined') {
        const dockedSlot = document.getElementById('inspectorToolSlot');
        if (dockedSlot) {
            dockedSlot.querySelectorAll('audio, video').forEach((mediaEl) => {
                try {
                    if (!mediaEl.paused && typeof mediaEl.pause === 'function') {
                        mediaEl.pause();
                    }
                } catch (_) {}
            });
        }
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        try {
            window.dispatchEvent(new CustomEvent('ame:pip-pause-docked', {
                detail: { sourceInstanceId }
            }));
        } catch (_) {}
    }
}

function _pipmPauseHostMedia() {
    if (!_pipmHost || _pipmHost.closed) return;
    if (typeof _pipmHost.pauseFn === 'function') {
        try {
            _pipmHost.pauseFn();
        } catch (_) {}
    }
    if (_pipmHost.bodyEl) {
        _pipmHost.bodyEl.querySelectorAll('audio, video').forEach((mediaEl) => {
            try {
                if (!mediaEl.paused && typeof mediaEl.pause === 'function') {
                    mediaEl.pause();
                }
            } catch (_) {}
        });
    }
}

function _pipmSendControl(label, action, value = null) {
    if (!isNativeApp() || !api || typeof api.controlPipWindow !== 'function') {
        return Promise.resolve();
    }
    const cleanLabel = String(label || '').trim();
    if (!cleanLabel) return Promise.resolve();
    return api.controlPipWindow({ label: cleanLabel, action, value });
}

/* ==========================================================================
   STATUS BAR TRAY & QUICK-ACTIONS POPOVER (EXPLORER WINDOWS)
   ========================================================================== */

function _pipmCloseTrayMenu() {
    if (!_pipmTrayMenuOpen && !_pipmTrayMenuEl) return;
    _pipmTrayMenuOpen = false;
    if (_pipmTrayMenuEl) {
        _pipmTrayMenuEl.hidden = true;
        _pipmTrayMenuEl.innerHTML = '';
    }
    const tray = document.getElementById('pipTray');
    if (tray) {
        const countBtn = tray.querySelector('.pip-tray-count');
        if (countBtn) {
            countBtn.classList.remove('active');
            countBtn.setAttribute('aria-expanded', 'false');
        }
    }
}

function _pipmPositionTrayMenu(anchorEl) {
    if (!_pipmTrayMenuEl || !anchorEl) return;
    const anchorRect = anchorEl.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const pad = 8;

    _pipmTrayMenuEl.style.left = '-9999px';
    _pipmTrayMenuEl.style.top = '-9999px';
    _pipmTrayMenuEl.hidden = false;

    const menuRect = _pipmTrayMenuEl.getBoundingClientRect();
    let left = anchorRect.left;
    let top = anchorRect.top - menuRect.height - 6;

    if (left + menuRect.width > vw - pad) {
        left = Math.max(pad, vw - menuRect.width - pad);
    }
    if (left < pad) left = pad;
    if (top < pad) {
        top = Math.min(vh - menuRect.height - pad, anchorRect.bottom + 6);
    }
    if (top < pad) top = pad;

    _pipmTrayMenuEl.style.left = `${Math.round(left)}px`;
    _pipmTrayMenuEl.style.top = `${Math.round(top)}px`;
}

function _pipmOpenTrayMenu(anchorEl) {
    if (_pipmWindows.size === 0) {
        _pipmCloseTrayMenu();
        return;
    }
    if (!_pipmTrayMenuEl || !document.contains(_pipmTrayMenuEl)) {
        _pipmTrayMenuEl = document.createElement('div');
        _pipmTrayMenuEl.id = 'pipTrayMenu';
        _pipmTrayMenuEl.className = 'pip-tray-menu';
        _pipmTrayMenuEl.setAttribute('role', 'menu');
        document.body.appendChild(_pipmTrayMenuEl);
    }

    const wins = Array.from(_pipmWindows.values()).sort((a, b) => a.createdSeq - b.createdSeq);
    const minimizedCount = wins.filter((w) => w.minimized).length;
    const visibleCount = wins.length - minimizedCount;

    const windowItemsHtml = wins.map((w) => {
        const dirtyDot = w.dirty ? '<span class="pip-tray-pill-dot" aria-hidden="true">&#9679;</span>' : '';
        const pinIcon = w.alwaysOnTop ? `<span class="pip-tray-pin-mark" aria-hidden="true">${_pipmIcon('pin', 'pin')}</span>` : '';
        const suffix = w.minimized
            ? ` (${t('pip_state_minimized')})`
            : (w.shortContainer ? ` \u00B7 ${w.shortContainer}` : '');
        const tip = _pipmBuildInfoTooltip(w, false);
        return `
            <button type="button" class="pip-tray-menu-item" role="menuitem" data-pip-menu-win="${escapeHtml(w.label)}" data-tooltip="${escapeHtml(tip)}">
                ${w.iconHtml}
                ${dirtyDot}
                <span class="pip-tray-pill-name">${escapeHtml(w.fileName)}</span>
                ${pinIcon}
                ${suffix ? `<span class="pip-tray-pill-sub">${escapeHtml(suffix)}</span>` : ''}
            </button>
        `;
    }).join('');

    _pipmTrayMenuEl.innerHTML = `
        <div class="pip-tray-menu-heading">${escapeHtml(t('pip_tray_menu_windows', { count: wins.length }))}</div>
        ${windowItemsHtml}
        <div class="pip-tray-menu-sep"></div>
        <button type="button" class="pip-tray-menu-item" role="menuitem" data-pip-menu-act="cascade" data-tooltip="${escapeHtml(t('tt_pip_cascade'))}">
            ${_pipmIcon('restore', 'layers')}
            <span>${escapeHtml(t('pip_action_cascade'))}</span>
        </button>
        <button type="button" class="pip-tray-menu-item" role="menuitem" data-pip-menu-act="tile" data-tooltip="${escapeHtml(t('tt_pip_tile'))}">
            ${_pipmIcon('grid', 'split')}
            <span>${escapeHtml(t('pip_action_tile'))}</span>
        </button>
        <button type="button" class="pip-tray-menu-item" role="menuitem" data-pip-menu-act="minimize-all" data-tooltip="${escapeHtml(t('tt_pip_minimize_all'))}" ${visibleCount === 0 ? 'disabled' : ''}>
            ${_pipmIcon('minimize', 'arrowUp')}
            <span>${escapeHtml(t('pip_action_minimize_all'))}</span>
        </button>
        <button type="button" class="pip-tray-menu-item" role="menuitem" data-pip-menu-act="restore-all" data-tooltip="${escapeHtml(t('tt_pip_restore_all'))}" ${minimizedCount === 0 ? 'disabled' : ''}>
            ${_pipmIcon('maximize', 'pip')}
            <span>${escapeHtml(t('pip_action_restore_all'))}</span>
        </button>
        <div class="pip-tray-menu-sep"></div>
        <button type="button" class="pip-tray-menu-item is-danger" role="menuitem" data-pip-menu-act="close-all" data-tooltip="${escapeHtml(t('tt_pip_close_all'))}">
            ${_pipmIcon('close', 'close')}
            <span>${escapeHtml(t('pip_action_close_all'))}</span>
        </button>
    `;

    _pipmTrayMenuEl.querySelectorAll('[data-pip-menu-win]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const label = btn.getAttribute('data-pip-menu-win');
            _pipmCloseTrayMenu();
            const target = _pipmWindows.get(label);
            if (!target) return;
            if (target.minimized) {
                restorePipWindow(target.label);
            } else {
                focusPipWindow(target.label);
            }
        });
    });

    _pipmTrayMenuEl.querySelectorAll('[data-pip-menu-act]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const act = btn.getAttribute('data-pip-menu-act');
            _pipmCloseTrayMenu();
            if (act === 'cascade') await cascadePipWindows();
            else if (act === 'tile') await tilePipWindows();
            else if (act === 'minimize-all') await minimizeAllPipWindows();
            else if (act === 'restore-all') await restoreAllPipWindows();
            else if (act === 'close-all') await closeAllPipWindows();
        });
    });

    _pipmTrayMenuOpen = true;
    anchorEl.classList.add('active');
    anchorEl.setAttribute('aria-expanded', 'true');
    _pipmPositionTrayMenu(anchorEl);
}

function _pipmRenderTray() {
    const tray = document.getElementById('pipTray');
    if (!tray) return;
    const count = _pipmWindows.size;
    if (count === 0) {
        _pipmCloseTrayMenu();
        tray.hidden = true;
        tray.innerHTML = '';
        return;
    }

    const ordered = Array.from(_pipmWindows.values()).sort((a, b) => a.createdSeq - b.createdSeq);
    const minimizedCount = ordered.filter((w) => w.minimized).length;
    const anyDirty = ordered.some((w) => w.dirty);
    const countTip = t('tt_pip_tray_count', { count, minimized: minimizedCount });

    const pillsHtml = ordered.map((w) => {
        const cls = ['pip-tray-pill'];
        if (w.minimized) cls.push('is-minimized');
        if (w.alwaysOnTop) cls.push('is-pinned');
        const dirtyHtml = w.dirty
            ? '<span class="pip-tray-pill-dot" aria-hidden="true">&#9679;</span>'
            : '';
        const pinHtml = w.alwaysOnTop
            ? `<span class="pip-tray-pin-mark" aria-hidden="true">${_pipmIcon('pin', 'pin')}</span>`
            : '';
        const subHtml = w.shortContainer
            ? `<span class="pip-tray-pill-sub">\u00B7 ${escapeHtml(w.shortContainer)}</span>`
            : '';
        const tip = _pipmBuildInfoTooltip(w, true);
        return `
            <div class="${cls.join(' ')}" role="button" tabindex="0" data-pip-pill-id="${escapeHtml(w.label)}" data-tooltip="${escapeHtml(tip)}">
                ${dirtyHtml}
                ${pinHtml}
                <span class="pip-tray-pill-name">${escapeHtml(w.fileName)}</span>
                ${subHtml}
                <button type="button" class="pip-tray-pill-close" data-pip-pill-close="${escapeHtml(w.label)}" data-tooltip="${escapeHtml(t('tt_pip_close'))}" aria-label="${escapeHtml(t('pip_btn_close'))}">&times;</button>
            </div>
        `;
    }).join('');

    tray.hidden = false;
    tray.innerHTML = `
        <button type="button" class="pip-tray-count${_pipmTrayMenuOpen ? ' active' : ''}" data-pip-tray-toggle aria-haspopup="menu" aria-expanded="${_pipmTrayMenuOpen ? 'true' : 'false'}" data-tooltip="${escapeHtml(countTip)}">
            ${_pipmIcon('pip', 'layers')}
            ${anyDirty ? '<span class="pip-tray-pill-dot" aria-hidden="true">&#9679;</span>' : ''}
            <span>${escapeHtml(t('pip_tray_count', { count }))}</span>
        </button>
        <div class="pip-tray-pills">${pillsHtml}</div>
    `;

    const toggleBtn = tray.querySelector('[data-pip-tray-toggle]');
    if (toggleBtn) {
        toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (_pipmTrayMenuOpen) {
                _pipmCloseTrayMenu();
            } else {
                _pipmOpenTrayMenu(toggleBtn);
            }
        });
    }

    tray.querySelectorAll('[data-pip-pill-id]').forEach((pill) => {
        const label = pill.getAttribute('data-pip-pill-id');
        const activate = () => {
            const target = _pipmWindows.get(label);
            if (target && target.minimized) {
                restorePipWindow(label);
            } else {
                focusPipWindow(label);
            }
        };
        pill.addEventListener('click', activate);
        pill.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                activate();
            }
        });
    });

    tray.querySelectorAll('[data-pip-pill-close]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const label = btn.getAttribute('data-pip-pill-close');
            await closePipWindow(label);
        });
    });

    if (_pipmTrayMenuOpen && toggleBtn) {
        _pipmOpenTrayMenu(toggleBtn);
    }
}

function _pipmBindGlobalListeners() {
    if (_pipmGlobalsBound || typeof window === 'undefined' || typeof document === 'undefined') return;
    _pipmGlobalsBound = true;

    window.addEventListener('resize', () => {
        if (_pipmTrayMenuOpen) _pipmCloseTrayMenu();
    }, { passive: true });
    window.addEventListener('blur', _pipmCloseTrayMenu);
    window.addEventListener('focus', () => {
        if (!_pipmHost) {
            _pipmSyncRegistry({ silent: false }).catch(() => {});
        }
    });
    window.addEventListener('languagechange', () => {
        if (!_pipmHost) _pipmRenderTray();
    });

    document.addEventListener('mousedown', (e) => {
        if (!_pipmTrayMenuOpen) return;
        const target = e.target;
        if (_pipmTrayMenuEl && _pipmTrayMenuEl.contains(target)) return;
        const tray = document.getElementById('pipTray');
        if (tray) {
            const toggle = tray.querySelector('[data-pip-tray-toggle]');
            if (toggle && toggle.contains(target)) return;
        }
        _pipmCloseTrayMenu();
    }, true);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && _pipmTrayMenuOpen) {
            e.stopPropagation();
            _pipmCloseTrayMenu();
        }
    }, true);
}

function _pipmBindExplorerEvents() {
    if (_pipmEventsBound || !isNativeApp()) return;
    _pipmEventsBound = true;

    const reg = async (fn) => {
        try {
            const un = await fn();
            if (typeof un === 'function') _pipmUnlisteners.push(un);
        } catch (err) {
            console.warn('[pip_manager] event registration failed:', err);
        }
    };

    reg(() => listenWindowEvent('ame:pip-registry-changed', (payload) => {
        if (Array.isArray(payload)) {
            _pipmApplyRegistryList(payload, { silent: false });
        } else if (payload && Array.isArray(payload.windows)) {
            _pipmApplyRegistryList(payload.windows, { silent: false });
        } else {
            _pipmSyncRegistry({ silent: false }).catch(() => {});
        }
    }));

    reg(() => listenWindowEvent('ame:pip-reveal', async (payload) => {
        const info = _pipmPayloadToPublicInfo(payload);
        if (!info || !info.location) return;
        if (typeof _pipmHooks.onRevealTarget === 'function') {
            try {
                await _pipmHooks.onRevealTarget(info);
            } catch (err) {
                console.warn('[pip_manager] onRevealTarget failed:', err);
            }
        }
    }));

    reg(() => listenWindowEvent('ame:pip-dock', async (payload) => {
        const info = _pipmPayloadToPublicInfo(payload);
        if (!info) return;
        const dockKey = `${info.label}|${info.targetKey}`;
        const now = Date.now();
        if (dockKey && dockKey === _pipmRecentDockKey && (now - _pipmRecentDockAt) < 800) {
            return;
        }
        _pipmRecentDockKey = dockKey;
        _pipmRecentDockAt = now;
        if (info.label) {
            _pipmMarkPendingClose(info.label);
        }
        if (info.label && _pipmWindows.has(info.label)) {
            _pipmWindows.delete(info.label);
            _pipmLocalPayloads.delete(info.label);
            _pipmLastSig = _pipmComputeRegistrySig();
            _pipmRenderTray();
        }
        if (typeof _pipmHooks.onDockReturn === 'function') {
            try {
                await _pipmHooks.onDockReturn(info);
            } catch (err) {
                console.warn('[pip_manager] onDockReturn failed:', err);
            }
            try {
                updateToolbarState();
            } catch (_) {}
        } else {
            _pipmNotifyCountChange();
        }
    }));

    reg(() => listenWindowEvent('ame:pip-pause-audio', (payload) => {
        const sourceLabel = payload && typeof payload.sourceLabel === 'string' ? payload.sourceLabel : '';
        if (sourceLabel && sourceLabel === _pipmSelfLabel()) return;
        if (!_pipmGetPrefs().autoPauseAudio) return;
        _pipmPauseDockedMediaElements(sourceLabel || 'pip');
    }));

    reg(() => listenWindowEvent('ame:pip-prefs-sync', (payload) => {
        if (payload && typeof payload.autoPauseAudio === 'boolean' && state && state.prefs) {
            if (!state.prefs.pip || typeof state.prefs.pip !== 'object') state.prefs.pip = {};
            state.prefs.pip.autoPauseAudio = payload.autoPauseAudio;
        }
    }));
}

function _pipmNotifyCountChange() {
    const count = _pipmWindows.size;
    if (typeof _pipmHooks.onCountChange === 'function') {
        try {
            _pipmHooks.onCountChange(count);
        } catch (err) {
            console.warn('[pip_manager] onCountChange hook failed:', err);
        }
    } else {
        try {
            updateToolbarState();
        } catch (_) {}
    }
}

/* ==========================================================================
   NATIVE OS PIP HOST WINDOW RUNTIME (pip-*)
   ========================================================================== */

function _pipmIsHostDirty() {
    if (!_pipmHost || _pipmHost.closed) return false;
    if (typeof _pipmHost.dirtyCheckFn === 'function') {
        try {
            return !!_pipmHost.dirtyCheckFn();
        } catch (_) {}
    }
    return !!_pipmHost.dirty;
}

function _pipmHostHandleSessionId(host, kind, sessionId) {
    const cleanKind = String(kind || '').trim().toLowerCase();
    const sid = String(sessionId || '').trim();
    if (!_PIPM_VALID_PIN_KINDS.has(cleanKind) || !sid) return;
    if (!host || host.closed) {
        _pipmCallPinSession(cleanKind, sid, false);
        return;
    }
    const key = `${cleanKind}:${sid}`;
    if (host.sessionPinKeys.has(key)) return;
    host.sessionPinKeys.add(key);
    host.sessionPins.push({ kind: cleanKind, sessionId: sid });
    _pipmCallPinSession(cleanKind, sid, true);
}

function _pipmHostUnpinAll(host) {
    if (!host || !Array.isArray(host.sessionPins) || host.sessionPins.length === 0) return;
    const pins = host.sessionPins.splice(0, host.sessionPins.length);
    host.sessionPinKeys.clear();
    for (let i = 0; i < pins.length; i++) {
        _pipmCallPinSession(pins[i].kind, pins[i].sessionId, false);
    }
}

function _pipmHostUpdatePathDisplay(host) {
    if (!host || host.closed || !host.pathEl || !host.titleWrapEl) return;
    if (host.viewerId === 'tasks') {
        const sub = t('tasks_pip_subtitle');
        host.pathEl.textContent = sub;
        if (host.sepEl) host.sepEl.hidden = !sub;
        return;
    }
    if (!host.location) {
        host.pathEl.textContent = '';
        if (host.sepEl) host.sepEl.hidden = true;
        return;
    }
    const totalW = host.titleWrapEl.clientWidth;
    const nameW = host.nameEl ? host.nameEl.getBoundingClientRect().width : 0;
    const dirtyW = (host.dirtyEl && !host.dirtyEl.hidden) ? (host.dirtyEl.getBoundingClientRect().width + 5) : 0;
    const sepW = 14;
    const availW = Math.floor(totalW - nameW - dirtyW - sepW - 8);

    if (totalW > 0 && availW < 36) {
        host.pathEl.textContent = '';
        if (host.sepEl) host.sepEl.hidden = true;
        return;
    }
    if (host.sepEl) host.sepEl.hidden = false;

    if (totalW <= 0) {
        host.pathEl.textContent = _pipmComputeFallbackCompactPath(host.location);
        return;
    }
    let fontSpec = '10.5px monospace';
    try {
        const cs = window.getComputedStyle(host.pathEl);
        if (cs && cs.fontSize && cs.fontFamily) {
            fontSpec = `${cs.fontWeight || '400'} ${cs.fontSize} ${cs.fontFamily}`;
        }
    } catch (_) {}
    host.pathEl.textContent = _pipmComputeLeftTruncatedPath(host.location, Math.max(24, availW), fontSpec);
}

function _pipmHostSyncChrome(host) {
    if (!host || host.closed) return;
    if (host.viewerId === 'tasks') {
        host.fileName = t('tasks_pip_title');
        host.fullPath = t('tasks_pip_subtitle');
        if (host.nameEl) host.nameEl.textContent = host.fileName;
        if (host.locateBtn) {
            host.locateBtn.hidden = true;
            host.locateBtn.style.display = 'none';
        }
    }
    const dirty = _pipmIsHostDirty();
    if (host.dirtyEl) {
        host.dirtyEl.hidden = !dirty;
        host.dirtyEl.setAttribute('data-tooltip', t('tt_pip_dirty'));
        host.dirtyEl.setAttribute('aria-label', t('pip_dirty_label'));
    }
    const title = _pipmFormatOsTitle(host.fileName, dirty);
    document.title = title;
    if (host.titleWrapEl) {
        host.titleWrapEl.setAttribute('data-tooltip', _pipmBuildInfoTooltip({
            viewer: host.viewer,
            viewerId: host.viewerId,
            entry: host.entry,
            size: host.size,
            fileName: host.fileName,
            fullPath: host.fullPath,
            alwaysOnTop: host.alwaysOnTop,
            dirty
        }, false));
    }
    if (host.pinBtn) {
        host.pinBtn.classList.toggle('is-active', !!host.alwaysOnTop);
        host.pinBtn.setAttribute('aria-pressed', host.alwaysOnTop ? 'true' : 'false');
        host.pinBtn.setAttribute('data-tooltip', host.alwaysOnTop ? t('tt_pip_unpin') : t('tt_pip_pin'));
        host.pinBtn.setAttribute('aria-label', t('pip_btn_pin'));
    }
    if (host.locateBtn) {
        host.locateBtn.setAttribute('data-tooltip', t('tt_pip_locate'));
        host.locateBtn.setAttribute('aria-label', t('pip_btn_locate'));
    }
    if (host.dockBtn) {
        host.dockBtn.setAttribute('data-tooltip', t('tt_pip_dock'));
        host.dockBtn.setAttribute('aria-label', t('pip_btn_dock'));
    }
    _pipmHostUpdatePathDisplay(host);
}

function _pipmHostSetDirty(host, isDirty) {
    if (!host || host.closed) return;
    const next = !!isDirty;
    if (host.dirty === next) return;
    host.dirty = next;
    _pipmHostSyncChrome(host);
    const title = _pipmFormatOsTitle(host.fileName, next);
    _pipmSendControl(host.label, 'setDirty', next).catch(() => {});
    _pipmSendControl(host.label, 'setTitle', title).catch(() => {});
}

function _pipmDisposeHost() {
    const host = _pipmHost;
    if (!host || host.closed) return;
    host.closed = true;

    if (host.resizeObserver) {
        try { host.resizeObserver.disconnect(); } catch (_) {}
        host.resizeObserver = null;
    }

    _pipmHostUnpinAll(host);

    if (typeof host.cleanupFn === 'function') {
        const fn = host.cleanupFn;
        host.cleanupFn = null;
        try {
            fn();
        } catch (err) {
            console.warn(`[pip_manager] Host viewer cleanup failed for "${host.viewerId}":`, err);
        }
    }

    host.pauseFn = null;
    host.dirtyCheckFn = null;

    while (host.unlisteners.length > 0) {
        const un = host.unlisteners.pop();
        try {
            if (typeof un === 'function') un();
        } catch (_) {}
    }
}

async function _pipmCloseHostSelf({ force = false } = {}) {
    const host = _pipmHost;
    if (!host || host.closed) return true;
    if (host.closingPromise) return host.closingPromise;

    const run = async () => {
        if (!force && _pipmIsHostDirty()) {
            const ok = await _pipmFallbackConfirmDiscard({ fileName: host.fileName });
            if (!ok) return false;
            if (host.closed) return true;
        }
        const label = host.label;
        _pipmDisposeHost();
        try {
            await _pipmSendControl(label, 'forceClose');
        } catch (_) {}
        return true;
    };

    host.closingPromise = run();
    try {
        return await host.closingPromise;
    } finally {
        if (_pipmHost === host) {
            host.closingPromise = null;
        }
    }
}

async function _pipmDockHostSelf({ force = false } = {}) {
    const host = _pipmHost;
    if (!host || host.closed) return false;
    if (host.closingPromise) return host.closingPromise;

    const run = async () => {
        if (!force && _pipmIsHostDirty()) {
            const ok = await _pipmFallbackConfirmDiscard({ fileName: host.fileName });
            if (!ok) return false;
            if (host.closed) return false;
        }
        const label = host.label;
        try {
            await _pipmSendControl(label, 'dockBack');
        } catch (err) {
            console.warn('[pip_manager] dockBack failed:', err);
            const msg = (err && err.message) ? err.message : t('pip_btn_dock');
            showNotification(msg, 'warning', 4200);
            return false;
        }
        _pipmDisposeHost();
        try {
            await _pipmSendControl(label, 'forceClose');
        } catch (_) {}
        return true;
    };

    host.closingPromise = run();
    try {
        return await host.closingPromise;
    } finally {
        if (_pipmHost === host) {
            host.closingPromise = null;
        }
    }
}

export async function initPipHostWindow(bootstrap) {
    let myLabel = _pipmSelfLabel();
    if (isNativeApp() && api && typeof api.getWindowLabel === 'function') {
        try {
            const remote = await api.getWindowLabel();
            if (typeof remote === 'string' && remote) myLabel = remote;
        } catch (_) {}
    }

    const payload = (bootstrap && typeof bootstrap === 'object')
        ? (bootstrap.pipPayload || bootstrap.payload || bootstrap)
        : {};
    const location = payload.location ? cloneLocation(payload.location) : null;
    const entry = payload.entry ? _pipmCloneEntry(payload.entry) : null;
    const paneSnap = _pipmHydratePaneSnap(payload.paneSnap, location, entry);
    const forcedViewerId = (typeof payload.forcedViewerId === 'string' && payload.forcedViewerId.trim())
        ? payload.forcedViewerId.trim()
        : null;
    const rawViewerId = (typeof payload.viewerId === 'string' && payload.viewerId.trim())
        ? payload.viewerId.trim()
        : forcedViewerId;
    const viewer = (forcedViewerId ? findViewerById(forcedViewerId) : null)
        || (rawViewerId ? findViewerById(rawViewerId) : null)
        || (entry ? findViewerForEntry(entry, paneSnap) : null);
    const viewerId = (viewer && viewer.id) || rawViewerId || '';
    const isTasksHost = viewerId === 'tasks';
    const category = String(payload.category || getPipCategoryForViewer(viewerId) || (isTasksHost ? 'tasks' : 'hex'));
    const fileName = isTasksHost
        ? t('tasks_pip_title')
        : String(payload.fileName || (entry && entry.name) || t('pip_untitled'));
    const fullPath = isTasksHost
        ? t('tasks_pip_subtitle')
        : String(
            payload.fullPath
            || payload.displayPath
            || (location ? _pipmFormatCanonicalPath(location, fileName) : fileName)
        );
    const iconHtml = _pipmGetViewerIconHtml(viewer, entry, paneSnap, viewerId);
    const alwaysOnTop = Boolean(payload.alwaysOnTop);

    document.body.classList.add('ame-pip-host');
    const splash = document.getElementById('splashScreen');
    if (splash) splash.remove();
    const existingHost = document.getElementById('pipHost');
    if (existingHost) existingHost.remove();

    const hostEl = document.createElement('section');
    hostEl.id = 'pipHost';
    hostEl.className = 'pip-host pip-window is-focused';
    hostEl.setAttribute('tabindex', '-1');
    hostEl.setAttribute('data-pip-id', myLabel);
    hostEl.setAttribute('data-pip-viewer', viewerId);
    hostEl.setAttribute('data-pip-category', category);
    hostEl.setAttribute('role', 'region');
    hostEl.setAttribute('aria-label', fileName);
    hostEl.innerHTML = `
        <header class="pip-host-bar">
            <span class="pip-host-icon" aria-hidden="true">${iconHtml}</span>
            <div class="pip-host-title-wrap">
                <span class="pip-host-name">${escapeHtml(fileName)}</span>
                <span class="pip-host-dirty" hidden>&#9679;</span>
                <span class="pip-host-sep" aria-hidden="true">&middot;</span>
                <span class="pip-host-path" dir="ltr">${escapeHtml(location ? _pipmComputeFallbackCompactPath(location) : '')}</span>
            </div>
            <div class="pip-host-actions">
                <button type="button" class="pip-host-btn is-pin${alwaysOnTop ? ' is-active' : ''}" data-pip-host-action="pin" aria-pressed="${alwaysOnTop ? 'true' : 'false'}">${_pipmIcon('pin', 'pin')}</button>
                <button type="button" class="pip-host-btn is-locate" data-pip-host-action="locate">${_pipmIcon('locate', 'search')}</button>
                <button type="button" class="pip-host-btn is-dock" data-pip-host-action="dock">${_pipmIcon('dock', 'panelRight')}</button>
            </div>
        </header>
        <main class="pip-host-body pip-win-body"></main>
    `;

    const dialogsHost = document.getElementById('dialogsHost');
    if (dialogsHost && dialogsHost.parentNode === document.body) {
        document.body.insertBefore(hostEl, dialogsHost);
    } else {
        document.body.appendChild(hostEl);
    }

    const host = {
        label: myLabel,
        ownerLabel: String(payload.ownerLabel || 'main'),
        location,
        entry,
        paneSnap,
        viewer,
        viewerId,
        category,
        fileName,
        fullPath,
        size: (entry && entry.size !== undefined) ? entry.size : (payload.size ?? null),
        alwaysOnTop,
        dirty: false,
        closed: false,
        closingPromise: null,
        cleanupFn: null,
        pauseFn: null,
        dirtyCheckFn: null,
        sessionPins: [],
        sessionPinKeys: new Set(),
        resizeObserver: null,
        unlisteners: [],
        el: hostEl,
        barEl: hostEl.querySelector('.pip-host-bar'),
        titleWrapEl: hostEl.querySelector('.pip-host-title-wrap'),
        nameEl: hostEl.querySelector('.pip-host-name'),
        dirtyEl: hostEl.querySelector('.pip-host-dirty'),
        sepEl: hostEl.querySelector('.pip-host-sep'),
        pathEl: hostEl.querySelector('.pip-host-path'),
        pinBtn: hostEl.querySelector('[data-pip-host-action="pin"]'),
        locateBtn: hostEl.querySelector('[data-pip-host-action="locate"]'),
        dockBtn: hostEl.querySelector('[data-pip-host-action="dock"]'),
        bodyEl: hostEl.querySelector('.pip-host-body')
    };
    _pipmHost = host;

    if (host.pinBtn) {
        host.pinBtn.addEventListener('click', async () => {
            if (host.closed) return;
            const next = !host.alwaysOnTop;
            host.alwaysOnTop = next;
            _pipmHostSyncChrome(host);
            try {
                await _pipmSendControl(host.label, 'setAlwaysOnTop', next);
            } catch (err) {
                host.alwaysOnTop = !next;
                _pipmHostSyncChrome(host);
                console.warn('[pip_manager] setAlwaysOnTop failed:', err);
            }
        });
    }

    if (host.locateBtn) {
        host.locateBtn.addEventListener('click', () => {
            if (host.closed) return;
            _pipmSendControl(host.label, 'revealSource').catch((err) => {
                console.warn('[pip_manager] revealSource failed:', err);
            });
        });
    }

    if (host.dockBtn) {
        host.dockBtn.addEventListener('click', async () => {
            if (host.closed) return;
            await _pipmDockHostSelf({ force: false });
        });
    }

    _pipmHostSyncChrome(host);

    const mounted = isTasksHost
        ? (typeof _pipmTasksHostMount === 'function' ? _pipmTasksHostMount(host.bodyEl, { instanceId: myLabel }) : null)
        : ((entry && location)
            ? renderRegisteredInspector(paneSnap, entry, host.bodyEl, forcedViewerId || viewerId || null, {
                mode: 'pip',
                isPipSnapshot: true,
                instanceId: myLabel,
                onSessionId: (kind, sessionId) => _pipmHostHandleSessionId(host, kind, sessionId),
                onDirtyChange: (isDirty) => _pipmHostSetDirty(host, isDirty),
                onRegisterPause: (pauseFn) => {
                    host.pauseFn = typeof pauseFn === 'function' ? pauseFn : null;
                },
                onAudioPlay: () => {
                    if (_pipmGetPrefs().autoPauseAudio) {
                        _pipmSendControl(host.label, 'notifyAudioStarted').catch(() => {});
                    }
                },
                onRegisterDirtyCheck: (fn) => {
                    host.dirtyCheckFn = typeof fn === 'function' ? fn : null;
                }
            })
            : null);

    if (mounted) {
        host.cleanupFn = typeof mounted === 'function'
            ? mounted
            : (mounted && typeof mounted.cleanup === 'function' ? mounted.cleanup : null);
    } else {
        host.bodyEl.innerHTML = `
            <div class="pip-host-error">
                <div class="pip-dock-card">
                    <div class="pip-dock-card-icon" aria-hidden="true">${_pipmIcon('warning', 'info')}</div>
                    <div class="pip-dock-card-title">${escapeHtml(fileName)}</div>
                    <div class="pip-dock-card-desc">${escapeHtml(t('pip_host_load_err'))}</div>
                </div>
            </div>
        `;
    }

    if (typeof ResizeObserver === 'function' && host.titleWrapEl) {
        host.resizeObserver = new ResizeObserver(() => {
            _pipmHostUpdatePathDisplay(host);
        });
        host.resizeObserver.observe(host.titleWrapEl);
    }

    window.addEventListener('languagechange', () => {
        _pipmHostSyncChrome(host);
    });

    window.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 's') {
            e.preventDefault();
        }
    });

    window.addEventListener('beforeunload', () => {
        _pipmDisposeHost();
    });

    if (isNativeApp()) {
        try {
            const unClose = await listenWindowEvent('ame:pip-close-requested', () => {
                _pipmCloseHostSelf({ force: false }).catch((err) => {
                    console.warn('[pip_manager] pip close handler failed:', err);
                });
            });
            if (typeof unClose === 'function') host.unlisteners.push(unClose);
        } catch (err) {
            console.warn('[pip_manager] failed to bind ame:pip-close-requested:', err);
        }

        try {
            const unPause = await listenWindowEvent('ame:pip-pause-audio', (evPayload) => {
                const src = evPayload && typeof evPayload.sourceLabel === 'string' ? evPayload.sourceLabel : '';
                if (src && src === host.label) return;
                if (!_pipmGetPrefs().autoPauseAudio) return;
                _pipmPauseHostMedia();
            });
            if (typeof unPause === 'function') host.unlisteners.push(unPause);
        } catch (err) {
            console.warn('[pip_manager] failed to bind ame:pip-pause-audio:', err);
        }

        try {
            const unSyncPrefs = await listenWindowEvent('ame:pip-prefs-sync', (evPayload) => {
                if (evPayload && typeof evPayload.autoPauseAudio === 'boolean' && state && state.prefs) {
                    if (!state.prefs.pip || typeof state.prefs.pip !== 'object') state.prefs.pip = {};
                    state.prefs.pip.autoPauseAudio = evPayload.autoPauseAudio;
                }
            });
            if (typeof unSyncPrefs === 'function') host.unlisteners.push(unSyncPrefs);
        } catch (err) {
            console.warn('[pip_manager] failed to bind ame:pip-prefs-sync:', err);
        }
    }

    refreshTooltips(host.barEl);

    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    _pipmHostUpdatePathDisplay(host);

    if (isNativeApp() && api && typeof api.show_main_window === 'function') {
        try {
            await api.show_main_window();
        } catch (_) {}
    }

    try {
        hostEl.focus({ preventScroll: true });
    } catch (_) {}

    return myLabel;
}

/* ==========================================================================
   PUBLIC EXPLORER WINDOW MANAGER API
   ========================================================================== */

export function initPipManager({
    onRevealTarget = null,
    onDockReturn = null,
    onCountChange = null,
    confirmDiscardDirty = null,
    onPauseDockedMedia = null
} = {}) {
    _pipmHooks.onRevealTarget = typeof onRevealTarget === 'function' ? onRevealTarget : null;
    _pipmHooks.onDockReturn = typeof onDockReturn === 'function' ? onDockReturn : null;
    _pipmHooks.onCountChange = typeof onCountChange === 'function' ? onCountChange : null;
    _pipmHooks.confirmDiscardDirty = typeof confirmDiscardDirty === 'function' ? confirmDiscardDirty : null;
    _pipmHooks.onPauseDockedMedia = typeof onPauseDockedMedia === 'function' ? onPauseDockedMedia : null;
    _pipmBindGlobalListeners();
    _pipmBindExplorerEvents();
    _pipmRenderTray();
    _pipmSyncRegistry({ silent: false }).catch(() => {});
}

export function findPipByTarget(location, entry, viewerId = null) {
    const loc = _pipmExtractLocation(location);
    if (!loc || !entry) return null;
    const hasViewerId = typeof viewerId === 'string' && viewerId.trim().length > 0;
    if (hasViewerId) {
        const needle = buildPipTargetKey(loc, entry, viewerId);
        if (!needle) return null;
        for (const rec of _pipmWindows.values()) {
            if (rec.dedupeKey === needle) {
                return _pipmPublicInfo(rec);
            }
        }
        return null;
    }
    const baseNeedle = _pipmBaseTargetKey(loc, entry);
    if (!baseNeedle) return null;
    for (const rec of _pipmWindows.values()) {
        if (rec.baseTargetKey === baseNeedle) {
            return _pipmPublicInfo(rec);
        }
    }
    return null;
}

export function isTargetOpenInPip(location, entry, viewerId = null) {
    return findPipByTarget(location, entry, viewerId) !== null;
}

export function findTasksPipWindow() {
    for (const rec of _pipmWindows.values()) {
        if (rec.viewerId === 'tasks' || rec.dedupeKey === 'tasks::queue') {
            return _pipmPublicInfo(rec);
        }
    }
    return null;
}

export async function openTasksPipWindow({ initialRect = null } = {}) {
    if (!isNativeApp() || !api || typeof api.createPipWindow !== 'function') {
        return null;
    }
    _pipmBindGlobalListeners();
    _pipmBindExplorerEvents();

    await _pipmSyncRegistry({ silent: true });

    const existing = findTasksPipWindow();
    if (existing) {
        const act = existing.minimized ? 'restore' : 'focus';
        _pipmSendControl(existing.label, act).catch(() => {});
        return existing;
    }

    const ownerLabel = _pipmSelfLabel();
    const titleText = t('tasks_pip_title');
    const subText = t('tasks_pip_subtitle');
    const osTitle = _pipmFormatOsTitle(titleText, false);
    const catDef = _pipmGetCategoryDef('tasks');
    const rawW = initialRect && Number.isFinite(Number(initialRect.width)) ? Number(initialRect.width) : catDef.defaultWidth;
    const rawH = initialRect && Number.isFinite(Number(initialRect.height)) ? Number(initialRect.height) : catDef.defaultHeight;
    const width = Math.max(_PIPM_MIN_W, Math.round(rawW));
    const height = Math.max(_PIPM_MIN_H, Math.round(rawH));
    const x = (initialRect && Number.isFinite(Number(initialRect.x ?? initialRect.left)))
        ? Math.round(Number(initialRect.x ?? initialRect.left))
        : null;
    const y = (initialRect && Number.isFinite(Number(initialRect.y ?? initialRect.top)))
        ? Math.round(Number(initialRect.y ?? initialRect.top))
        : null;

    const payload = {
        dedupeKey: 'tasks::queue',
        targetKey: 'tasks::queue',
        baseTargetKey: 'tasks::queue',
        category: 'tasks',
        viewerId: 'tasks',
        forcedViewerId: 'tasks',
        sourcePaneId: '',
        ownerLabel,
        location: null,
        entry: null,
        paneSnap: null,
        fileName: titleText,
        shortContainer: subText,
        displayPath: subText,
        fullPath: subText,
        title: osTitle,
        size: null,
        alwaysOnTop: false
    };

    try {
        const info = await api.createPipWindow({
            ownerLabel,
            payload,
            width,
            height,
            x,
            y,
            title: osTitle,
            alwaysOnTop: false
        });
        if (!info || !info.label) {
            return null;
        }
        const label = String(info.label);
        _pipmLocalPayloads.set(label, payload);
        const rec = _pipmNormalizeRecord(Object.assign({}, info, { payload }));
        if (rec) {
            _pipmWindows.set(label, rec);
            _pipmLastSig = _pipmComputeRegistrySig();
            _pipmRenderTray();
            _pipmNotifyCountChange();
            return _pipmPublicInfo(rec);
        }
        await _pipmSyncRegistry({ silent: false });
        const synced = _pipmWindows.get(label);
        return synced ? _pipmPublicInfo(synced) : null;
    } catch (err) {
        const msg = (err && err.message) ? err.message : t('pip_err_open');
        showNotification(msg, 'error', 4500);
        return null;
    }
}

export async function openPipWindow({
    pane,
    entry,
    viewerId: reqViewerId = null,
    forcedViewerId = null,
    initialRect = null
} = {}) {
    if (reqViewerId === 'tasks' || forcedViewerId === 'tasks') {
        return openTasksPipWindow({ initialRect });
    }
    if (!pane || !pane.location || !entry || entry.isDir) return null;
    if (!isNativeApp() || !api || typeof api.createPipWindow !== 'function') {
        return null;
    }
    _pipmBindGlobalListeners();
    _pipmBindExplorerEvents();

    const cleanForced = (typeof forcedViewerId === 'string' && forcedViewerId.trim())
        ? forcedViewerId.trim()
        : null;
    const viewer = cleanForced ? findViewerById(cleanForced) : findViewerForEntry(entry, pane);
    if (!viewer || typeof viewer.renderInspector !== 'function') {
        return null;
    }

    const viewerId = viewer.id;
    const category = getPipCategoryForViewer(viewerId) || 'hex';
    const clonedLoc = cloneLocation(pane.location);
    if (!clonedLoc) return null;

    const targetKey = buildPipTargetKey(clonedLoc, entry, viewerId);
    const baseTargetKey = _pipmBaseTargetKey(clonedLoc, entry);

    await _pipmSyncRegistry({ silent: true });

    for (const existing of _pipmWindows.values()) {
        if (existing.dedupeKey === targetKey) {
            const act = existing.minimized ? 'restore' : 'focus';
            _pipmSendControl(existing.label, act).catch(() => {});
            return _pipmPublicInfo(existing);
        }
    }

    const prefs = _pipmGetPrefs();
    const limit = prefs.limits[category];
    if (limit === 0) {
        showNotification(
            t('pip_msg_disabled', { category: _pipmGetCategoryLabel(category) }),
            'warning',
            4200
        );
        return null;
    }

    let closedAnyVictim = false;
    if (limit > 0) {
        const sameCategory = Array.from(_pipmWindows.values())
            .filter((w) => w.category === category)
            .sort((a, b) => a.createdSeq - b.createdSeq);
        if (sameCategory.length >= limit) {
            if (prefs.limitPolicy === 'warn') {
                showNotification(
                    t('pip_msg_limit_reached', {
                        category: _pipmGetCategoryLabel(category),
                        limit
                    }),
                    'warning',
                    4500
                );
                return null;
            }
            const toEvict = sameCategory.length - limit + 1;
            for (let i = 0; i < toEvict; i++) {
                const victim = sameCategory[i];
                const ok = await closePipWindow(victim.label, { force: false, skipCountCallback: true });
                if (!ok) {
                    if (closedAnyVictim) _pipmNotifyCountChange();
                    return null;
                }
                closedAnyVictim = true;
            }

            await _pipmSyncRegistry({ silent: true });
            for (const existing of _pipmWindows.values()) {
                if (existing.dedupeKey === targetKey) {
                    if (closedAnyVictim) _pipmNotifyCountChange();
                    const act = existing.minimized ? 'restore' : 'focus';
                    _pipmSendControl(existing.label, act).catch(() => {});
                    return _pipmPublicInfo(existing);
                }
            }
        }
    }

    const ownerLabel = _pipmSelfLabel();
    const clonedEntry = _pipmCloneEntry(entry);
    const paneSnap = _pipmSerializePaneSnap(pane, clonedLoc, clonedEntry);
    const fileName = String(clonedEntry.name || t('pip_untitled'));
    const shortContainer = locationLabel(clonedLoc);
    const fullPath = _pipmFormatCanonicalPath(clonedLoc, fileName);
    const osTitle = _pipmFormatOsTitle(fileName, false);
    const catDef = _pipmGetCategoryDef(category);

    const rawW = initialRect && Number.isFinite(Number(initialRect.width)) ? Number(initialRect.width) : catDef.defaultWidth;
    const rawH = initialRect && Number.isFinite(Number(initialRect.height)) ? Number(initialRect.height) : catDef.defaultHeight;
    const width = Math.max(_PIPM_MIN_W, Math.round(rawW));
    const height = Math.max(_PIPM_MIN_H, Math.round(rawH));
    const x = (initialRect && Number.isFinite(Number(initialRect.x ?? initialRect.left)))
        ? Math.round(Number(initialRect.x ?? initialRect.left))
        : null;
    const y = (initialRect && Number.isFinite(Number(initialRect.y ?? initialRect.top)))
        ? Math.round(Number(initialRect.y ?? initialRect.top))
        : null;

    const payload = {
        dedupeKey: targetKey,
        targetKey,
        baseTargetKey,
        category,
        viewerId,
        forcedViewerId: cleanForced,
        sourcePaneId: String(pane.id || ''),
        ownerLabel,
        location: clonedLoc,
        entry: clonedEntry,
        paneSnap,
        fileName,
        shortContainer,
        displayPath: fullPath,
        fullPath,
        title: osTitle,
        size: clonedEntry.size ?? null,
        alwaysOnTop: false
    };

    try {
        const info = await api.createPipWindow({
            ownerLabel,
            payload,
            width,
            height,
            x,
            y,
            title: osTitle,
            alwaysOnTop: false
        });
        if (!info || !info.label) {
            if (closedAnyVictim) _pipmNotifyCountChange();
            return null;
        }
        const label = String(info.label);
        _pipmLocalPayloads.set(label, payload);
        const rec = _pipmNormalizeRecord(Object.assign({}, info, { payload }));
        if (rec) {
            _pipmWindows.set(label, rec);
            _pipmLastSig = _pipmComputeRegistrySig();
            _pipmRenderTray();
            _pipmNotifyCountChange();
            return _pipmPublicInfo(rec);
        }
        await _pipmSyncRegistry({ silent: false });
        const synced = _pipmWindows.get(label);
        return synced ? _pipmPublicInfo(synced) : null;
    } catch (err) {
        if (closedAnyVictim) _pipmNotifyCountChange();
        const msg = (err && err.message) ? err.message : t('pip_err_open');
        showNotification(msg, 'error', 4500);
        return null;
    }
}

export async function closePipWindow(id, { force = false, skipCountCallback = false } = {}) {
    const label = String(id || '').trim();
    if (!label) return true;

    if (_pipmHost && _pipmHost.label === label) {
        return _pipmCloseHostSelf({ force });
    }

    if (_pipmClosingPromises.has(label)) {
        return _pipmClosingPromises.get(label);
    }

    const run = async () => {
        const rec = _pipmWindows.get(label);
        if (!force && rec && rec.dirty) {
            await _pipmSendControl(label, rec.minimized ? 'restore' : 'focus').catch(() => {});
            const confirmed = await _pipmConfirmDiscard(rec);
            if (!confirmed) return false;
        }
        _pipmMarkPendingClose(label);
        try {
            await _pipmSendControl(label, 'forceClose');
        } catch (_) {}
        _pipmWindows.delete(label);
        _pipmLocalPayloads.delete(label);
        _pipmLastSig = _pipmComputeRegistrySig();
        _pipmRenderTray();
        if (!skipCountCallback) {
            _pipmNotifyCountChange();
        }
        return true;
    };

    const p = run();
    _pipmClosingPromises.set(label, p);
    try {
        return await p;
    } finally {
        _pipmClosingPromises.delete(label);
    }
}

export async function dockPipWindow(id, { force = false } = {}) {
    const label = String(id || '').trim();
    if (!label) return false;

    if (_pipmHost && _pipmHost.label === label) {
        return _pipmDockHostSelf({ force });
    }

    if (_pipmClosingPromises.has(label)) {
        return _pipmClosingPromises.get(label);
    }

    const run = async () => {
        const rec = _pipmWindows.get(label);
        if (!rec) return false;
        if (!force && rec.dirty) {
            await _pipmSendControl(label, rec.minimized ? 'restore' : 'focus').catch(() => {});
            const confirmed = await _pipmConfirmDiscard(rec);
            if (!confirmed) return false;
        }

        const hasLocalTarget = !!(rec.location && rec.entry) || rec.viewerId === 'tasks';
        const info = _pipmPublicInfo(rec);

        if (hasLocalTarget) {
            _pipmMarkPendingClose(label);
            try {
                await _pipmSendControl(label, 'forceClose');
            } catch (_) {}
            _pipmWindows.delete(label);
            _pipmLocalPayloads.delete(label);
            _pipmLastSig = _pipmComputeRegistrySig();
            _pipmRenderTray();
            if (typeof _pipmHooks.onDockReturn === 'function') {
                try {
                    await _pipmHooks.onDockReturn(info);
                } catch (err) {
                    console.warn('[pip_manager] onDockReturn failed:', err);
                }
                try {
                    updateToolbarState();
                } catch (_) {}
            } else {
                _pipmNotifyCountChange();
            }
            return true;
        }

        try {
            await _pipmSendControl(label, 'dockBack');
        } catch (err) {
            console.warn('[pip_manager] dockBack failed:', err);
            const msg = (err && err.message) ? err.message : t('pip_btn_dock');
            showNotification(msg, 'warning', 4200);
            return false;
        }
        _pipmMarkPendingClose(label);
        try {
            await _pipmSendControl(label, 'forceClose');
        } catch (_) {}
        _pipmWindows.delete(label);
        _pipmLocalPayloads.delete(label);
        _pipmLastSig = _pipmComputeRegistrySig();
        _pipmRenderTray();
        _pipmNotifyCountChange();
        return true;
    };

    const p = run();
    _pipmClosingPromises.set(label, p);
    try {
        return await p;
    } finally {
        _pipmClosingPromises.delete(label);
    }
}

export function focusPipWindow(id) {
    const label = String(id || '').trim();
    if (!label) return false;
    _pipmSendControl(label, 'focus').catch(() => {});
    return true;
}

export function minimizePipWindow(id) {
    const label = String(id || '').trim();
    if (!label) return false;
    _pipmSendControl(label, 'minimize').catch(() => {});
    return true;
}

export function restorePipWindow(id) {
    const label = String(id || '').trim();
    if (!label) return false;
    _pipmSendControl(label, 'restore').catch(() => {});
    return true;
}

export function toggleMaximizePipWindow(id) {
    const label = String(id || '').trim();
    if (!label) return false;
    const rec = _pipmWindows.get(label);
    _pipmSendControl(label, (rec && rec.minimized) ? 'restore' : 'focus').catch(() => {});
    return true;
}

export function renderPipDockCard(mountEl, pipInfo) {
    if (!mountEl) return;
    const pipId = typeof pipInfo === 'string' ? pipInfo : (pipInfo && (pipInfo.label || pipInfo.id));
    const liveRec = pipId ? _pipmWindows.get(pipId) : null;
    const info = liveRec ? _pipmPublicInfo(liveRec) : (pipInfo && typeof pipInfo === 'object' ? pipInfo : null);
    if (!info || !info.id) {
        mountEl.innerHTML = '';
        return;
    }

    const viewer = liveRec ? liveRec.viewer : findViewerById(info.viewerId);
    const viewerLabel = _pipmGetViewerLabel(viewer, info.viewerId);
    const subParts = [info.fileName || ''];
    if (viewerLabel) subParts.push(viewerLabel);
    if (info.minimized) subParts.push(t('pip_state_minimized'));
    if (info.dirty) subParts.push(t('pip_dirty_label'));
    const focusLabel = info.minimized ? t('pip_dock_btn_restore') : t('pip_dock_btn_focus');

    mountEl.innerHTML = `
        <div class="pip-dock-card">
            <div class="pip-dock-card-icon" aria-hidden="true">${_pipmIcon('pip', 'layers')}</div>
            <div class="pip-dock-card-title">${escapeHtml(t('pip_dock_card_title'))}</div>
            <div class="pip-dock-card-sub">${escapeHtml(subParts.filter(Boolean).join(' \u00B7 '))}</div>
            <div class="pip-dock-card-desc">${escapeHtml(t('pip_dock_card_desc'))}</div>
            <div class="pip-dock-card-actions">
                <button type="button" class="btn btn-sm btn-accent" data-pip-card-focus data-tooltip="${escapeHtml(t('tt_pip_dock_focus'))}">${escapeHtml(focusLabel)}</button>
                <button type="button" class="btn btn-sm" data-pip-card-dock data-tooltip="${escapeHtml(t('tt_pip_dock'))}">${escapeHtml(t('pip_dock_btn_return'))}</button>
            </div>
        </div>
    `;

    const focusBtn = mountEl.querySelector('[data-pip-card-focus]');
    if (focusBtn) {
        focusBtn.addEventListener('click', () => {
            const target = _pipmWindows.get(info.id);
            if (target && target.minimized) {
                restorePipWindow(target.label);
            } else {
                focusPipWindow(info.id);
            }
        });
    }

    const dockBtn = mountEl.querySelector('[data-pip-card-dock]');
    if (dockBtn) {
        dockBtn.addEventListener('click', async () => {
            await dockPipWindow(info.id);
        });
    }
}

async function _pipmArrange(action) {
    _pipmCloseTrayMenu();
    if (!isNativeApp() || !api || typeof api.arrangePipWindows !== 'function') {
        return 0;
    }
    try {
        const count = await api.arrangePipWindows({ action });
        await _pipmSyncRegistry({ silent: false });
        return Number(count) || 0;
    } catch (err) {
        console.warn(`[pip_manager] arrangePipWindows("${action}") failed:`, err);
        return 0;
    }
}

export function cascadePipWindows() {
    return _pipmArrange('cascade');
}

export function tilePipWindows() {
    return _pipmArrange('tile');
}

export function minimizeAllPipWindows() {
    return _pipmArrange('minimizeAll');
}

export function restoreAllPipWindows() {
    return _pipmArrange('restoreAll');
}

export async function closeAllPipWindows({ force = false } = {}) {
    _pipmCloseTrayMenu();
    if (_pipmWindows.size === 0) {
        await _pipmSyncRegistry({ silent: true });
        if (_pipmWindows.size === 0) return true;
    }

    if (!hasAnyDirtyPipWindow()) {
        for (const lbl of _pipmWindows.keys()) {
            _pipmMarkPendingClose(lbl);
        }
        await _pipmArrange('closeAll');
        return _pipmWindows.size === 0;
    }

    const snapshot = Array.from(_pipmWindows.values()).sort((a, b) => a.createdSeq - b.createdSeq);
    let closedAny = false;
    let allClosed = true;
    for (let i = 0; i < snapshot.length; i++) {
        const ok = await closePipWindow(snapshot[i].label, { force, skipCountCallback: true });
        if (ok) {
            closedAny = true;
        } else {
            allClosed = false;
        }
    }
    if (closedAny) {
        _pipmNotifyCountChange();
    }
    await _pipmSyncRegistry({ silent: true });
    return allClosed && _pipmWindows.size === 0;
}

export function getOpenPipCount() {
    return _pipmWindows.size;
}

export function hasAnyDirtyPipWindow() {
    if (_pipmHost) {
        return _pipmIsHostDirty();
    }
    for (const rec of _pipmWindows.values()) {
        if (rec.dirty) return true;
    }
    return false;
}

export function pauseOtherMediaInstances(sourceInstanceId = null) {
    if (_pipmHost) {
        _pipmSendControl(_pipmHost.label, 'notifyAudioStarted').catch(() => {});
        return;
    }
    if (sourceInstanceId !== 'docked') {
        _pipmPauseDockedMediaElements(sourceInstanceId);
    }
    if (isNativeApp()) {
        _pipmSendControl(_pipmSelfLabel(), 'notifyAudioStarted').catch(() => {});
    }
}
