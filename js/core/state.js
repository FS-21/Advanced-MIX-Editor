/**
 * Advanced MIX Editor — Application State, Factories, Location Helpers & INI Persistence
 */

import { IMAGE_EXTENSIONS, PALETTE_EXTENSIONS, DEFAULT_COLUMN_ORDER } from './constants.js';
import { api, isNativeApp } from './native_bridge.js';

export function normalizeColumnOrder(raw) {
    const allowed = new Set(DEFAULT_COLUMN_ORDER);
    const result = [];
    const seen = new Set();
    const items = Array.isArray(raw)
        ? raw
        : (typeof raw === 'string' ? raw.split(',') : []);
    for (let i = 0; i < items.length; i++) {
        const id = String(items[i] || '').trim().toLowerCase();
        if (allowed.has(id) && !seen.has(id)) {
            seen.add(id);
            result.push(id);
        }
    }
    for (let i = 0; i < DEFAULT_COLUMN_ORDER.length; i++) {
        const id = DEFAULT_COLUMN_ORDER[i];
        if (!seen.has(id)) {
            seen.add(id);
            result.push(id);
        }
    }
    return result;
}

let _stateUidCounter = 0;
let _stateSaveTimer = null;
let _stateConfigRevision = 0;
let _stateSaveInFlight = null;
let _stateSaveQueued = false;
let _stateSaveQueuedResolvers = [];

function _stateNextId(prefix) {
    _stateUidCounter += 1;
    return `${prefix}_${Date.now().toString(36)}_${_stateUidCounter}`;
}

export const state = {
    tabs: [],
    activeTabId: null,
    closedTabs: [],
    clipboard: null, // { mode: 'copy' | 'cut', sourceLocation, items: TransferItem[], sourcePaneId, osSeq?, supersededOsSeq?, bagCompatible?, dirPaths? }
    osClipboard: {
        hasFiles: false,
        count: 0,
        isCut: false,
        seq: 0,
        allBagCompatible: true
    },
    drives: [],
    defaultDir: '',
    exeDir: '',
    lastDir: '',
    configPath: '',
    isPortable: true,
    fileAssociationsSupported: true,
    session: {
        activeTabIndex: 0,
        tabs: []
    },
    searchHistory: [],
    recentLocations: [],
    scopePresets: [],
    gameProfiles: [],
    favoritePalettes: [],
    activePalette: null,
    explicitPaletteSeq: 0,
    lastViewerPalettes: {},
    shortcuts: {},
    prefs: {
        showTypeDisk: true,
        showTypeMix: true,
        showTypeMapPack: true,
        showTypeBag: true,
        showIdHex: true,
        showOffset: false,
        showCheckboxes: false,
        showInspector: true,
        inspectorWidth: null,
        sizeFormat: 'auto',
        showSplash: true,
        confirmDiskMove: true,
        checkUpdatesOnStartup: true,
        skippedUpdateVersion: '',
        lastUpdateCheckTs: 0,
        singleInstanceMode: 'tab',
        sessionRestoreMode: 'pinned',
        newTabMode: 'exeDir',
        newTabCustomDir: '',
        language: 'en',
        audioVolume: 80,
        audioMuted: false,
        audioLoop: false,
        audioAutoplay: false,
        videoSubtitles: true,
        shpAutoPalette: true,
        shpZoom: 'fit',
        shpBgMode: 'checker',
        shpTransparentZero: false,
        shpShowBbox: false,
        shpThumbsExpanded: true,
        shpPalGridExpanded: false,
        shpFps: 15,
        shpLoop: true,
        shpRemapId: 'original',
        shpShadowMode: 'normal',
        shpLastTheatre: 'tem',
        shpEdZoom: 'fit',
        shpEdBgMode: 'checker',
        shpEdTransparentZero: false,
        shpEdShowGrid: false,
        shpEdShowCrosshair: false,
        shpEdShowBbox: true,
        shpEdRemapId: 'original',
        shpEdShadowMode: 'normal',
        shpEdFps: 15,
        shpEdLoop: true,
        imgZoomMode: 'fit',
        imgZoom: 1,
        imgAlphaOnly: false,
        imgTransparentZero: null,
        imgProtectRemap: false,
        imgApplyMode: null,
        textWordWrap: true,
        textSyntaxMode: 'auto',
        textReadOnly: false,
        hexReadOnly: true,
        vxlBgMode: 'blue',
        vxlRemapId: 'original',
        vxlViewMode: 'color',
        vxlNormalSource: 'file',
        vxlUseVpl: true,
        vxlAutoParts: true,
        vxlShowShadow: true,
        vxlShowAxes: false,
        vxlShowBbox: false,
        vxlIsoGrid: 'off',
        vxlLightFrame: 'camera',
        vxlLightAz: 311,
        vxlLightEl: 21,
        vxlAmbient: 35,
        vxlDiffuse: 75,
        vxlSpecular: 25,
        vxlAoMode: 'contact',
        vxlAoStrength: 40,
        vxlFps: 15,
        vxlLoop: true,
        vxlInterpolateHva: true,
        csfPageSize: 100,
        csfSortMode: 'binary',
        csfSearchScope: 'all',
        csfCaseSensitive: false,
        csfRegex: false,
        tmpViewMode: 'normal',
        tmpZoom: 'fit',
        tmpBgMode: 'checker',
        tmpShowExtra: true,
        tmpShowGrid: false,
        tmpShowEmpty: false,
        tmpGridStyle: 'none',
        tmpFlatCells: false,
        tmpBondSelection: true,
        mapDefaultTab: 'preview',
        mapPreviewMode: 'auto',
        mapCropMode: 'local',
        mapShowMarkers: true,
        mapShowLighting: true,
        mapShowOverlays: true,
        mapShowSmudges: true,
        mapShowObjects: true,
        mapShowShadows: true,
        mapShowAlphaLights: true,
        mapBgMode: 'black',
        lastDestLocation: null,
        dialogPrefs: {},
        pip: {
            limitPolicy: 'replaceOldest',
            autoPauseAudio: true,
            video: 1,
            audio: 1,
            vxl: 2,
            hvaVpl: 2,
            shp: 4,
            tmp: 4,
            map: 2,
            image: 4,
            palette: 4,
            font: 2,
            csf: 2,
            text: 4,
            hex: 2,
            archive: 2
        },
        columnOrder: DEFAULT_COLUMN_ORDER.slice()
    },
    inspectorViewerOverride: null,
    internalDrag: null
};

export function normalizePathKey(path) {
    if (!path || typeof path !== 'string') return '';
    let p = path.trim();
    if (!p) return '';

    if (p.startsWith('\\\\?\\UNC\\') || p.startsWith('\\\\?\\unc\\')) {
        p = '//' + p.slice(8);
    } else if (p.startsWith('\\\\?\\')) {
        p = p.slice(4);
    }

    p = p.replace(/\\/g, '/');

    // Collapse redundant consecutive slashes (preserving leading // for UNC paths)
    const isUnc = p.startsWith('//');
    const body = (isUnc ? p.slice(2) : p).replace(/\/+/g, '/');
    p = isUnc ? `//${body}` : body;

    // Trim trailing slashes except root "/" or Windows drive root "C:/"
    while (p.length > 1 && p.endsWith('/')) {
        if (/^[a-zA-Z]:\/$/.test(p)) break;
        p = p.slice(0, -1);
    }

    // Ensure bare Windows drive "C:" becomes "c:/"
    if (/^[a-zA-Z]:$/.test(p)) {
        p += '/';
    }

    return p.toLowerCase();
}

export function cloneLocation(loc) {
    if (!loc || typeof loc !== 'object') return null;
    if (loc.kind === 'bag') {
        const parent = cloneLocation(loc.parent);
        if (!parent) return null;
        return {
            kind: 'bag',
            parent,
            bagName: String(loc.bagName || ''),
            idxName: String(loc.idxName || '')
        };
    }
    if (loc.kind === 'mix') {
        return {
            kind: 'mix',
            rootPath: String(loc.rootPath || ''),
            nestedChain: Array.isArray(loc.nestedChain)
                ? loc.nestedChain.map((step) => ({
                    id: Number(step.id) >>> 0,
                    name: String(step.name || '')
                }))
                : []
        };
    }
    return {
        kind: 'dir',
        path: String(loc.path || '')
    };
}

export function isMixLocation(loc) {
    return !!(loc && loc.kind === 'mix');
}

export function isBagLocation(loc) {
    return !!(loc && loc.kind === 'bag');
}

export function isMapPackLocation(loc) {
    if (!isMixLocation(loc)) return false;
    const chain = Array.isArray(loc.nestedChain) ? loc.nestedChain : [];
    const targetName = chain.length > 0
        ? String(chain[chain.length - 1] && chain[chain.length - 1].name || '')
        : String(loc.rootPath || '');
    const lower = targetName.trim().toLowerCase();
    return lower.endsWith('.mmx') || lower.endsWith('.yro');
}

export function getPaneViewKind(loc) {
    if (isBagLocation(loc)) return 'bag';
    if (isMapPackLocation(loc)) return 'mapPack';
    if (isMixLocation(loc)) return 'mix';
    return 'disk';
}

export function isTypeColumnVisible(loc) {
    const p = state.prefs || {};
    switch (getPaneViewKind(loc)) {
        case 'bag':
            return p.showTypeBag !== false;
        case 'mapPack':
            return p.showTypeMapPack !== false;
        case 'mix':
            return p.showTypeMix !== false;
        case 'disk':
        default:
            return p.showTypeDisk !== false;
    }
}

export function setTypeColumnVisible(kind, visible) {
    if (!state.prefs || typeof state.prefs !== 'object') state.prefs = {};
    const v = Boolean(visible);
    switch (kind) {
        case 'bag':
            state.prefs.showTypeBag = v;
            break;
        case 'mapPack':
            state.prefs.showTypeMapPack = v;
            break;
        case 'mix':
            state.prefs.showTypeMix = v;
            break;
        case 'disk':
        default:
            state.prefs.showTypeDisk = v;
            break;
    }
}

export function normalizeNewTabMode(raw) {
    const m = String(raw || '').trim().toLowerCase();
    if (m === 'lastdir' || m === 'last_dir') return 'lastDir';
    if (m === 'activedir' || m === 'active_dir') return 'activeDir';
    if (m === 'custom') return 'custom';
    return 'exeDir';
}

const _STATE_MAX_RECENTS = 15;

export function recordRecentLocation(loc) {
    const clean = _stateSanitizeRememberedDest(loc);
    if (!clean) return;
    const key = locationKey(clean);
    if (!key) return;
    const list = Array.isArray(state.recentLocations) ? state.recentLocations : [];
    const next = [clean];
    for (let i = 0; i < list.length && next.length < _STATE_MAX_RECENTS; i++) {
        const cur = _stateSanitizeRememberedDest(list[i]);
        if (!cur) continue;
        if (locationKey(cur) === key) continue;
        next.push(cur);
    }
    state.recentLocations = next;
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('ame:recents-changed'));
    }
}

export function clearRecentLocations() {
    state.recentLocations = [];
    savePersistedState(true);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('ame:recents-changed'));
    }
}

const _STATE_IMAGE_TYPES = new Set([
    'PNG', 'PCX', 'BMP', 'JPG', 'JPEG', 'TGA', 'DDS', 'CPS', 'GIF', 'WEBP', 'ICO', 'SVG'
]);

export function isImageEntry(entry) {
    if (!entry || entry.isDir || entry.isMix) return false;
    const name = String(entry.name || '').toLowerCase();
    if (IMAGE_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
    const ft = String(entry.fileType || '').toUpperCase();
    return _STATE_IMAGE_TYPES.has(ft);
}

export function isPaletteEntry(entry) {
    if (!entry || entry.isDir || entry.isMix) return false;
    const name = String(entry.name || '').toLowerCase();
    if (PALETTE_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
    return String(entry.fileType || '').toUpperCase() === 'PAL';
}

export function resolveProfileForLocation(loc) {
    if (!loc || !Array.isArray(state.gameProfiles) || state.gameProfiles.length === 0) {
        return null;
    }
    const targetKey = locationRootKey(loc);
    if (!targetKey) return null;

    let bestMatch = null;
    let bestLen = -1;

    for (let i = 0; i < state.gameProfiles.length; i++) {
        const profile = state.gameProfiles[i];
        if (!profile || !profile.path) continue;
        const profKey = normalizePathKey(profile.path);
        if (!profKey) continue;

        const prefix = profKey.endsWith('/') ? profKey : `${profKey}/`;
        if (targetKey === profKey || targetKey.startsWith(prefix)) {
            if (profKey.length > bestLen) {
                bestLen = profKey.length;
                bestMatch = profile;
            }
        }
    }
    return bestMatch;
}

export function locationRootKey(loc) {
    if (!loc || typeof loc !== 'object') return '';
    if (loc.kind === 'bag') {
        return locationRootKey(loc.parent);
    }
    if (loc.kind === 'mix') {
        return normalizePathKey(loc.rootPath);
    }
    return normalizePathKey(loc.path);
}

export function locationKey(loc) {
    if (!loc || typeof loc !== 'object') return '';
    if (loc.kind === 'bag') {
        return `bag:${locationKey(loc.parent)}::${String(loc.bagName || '').toLowerCase()}|${String(loc.idxName || '').toLowerCase()}`;
    }
    if (loc.kind === 'mix') {
        const root = normalizePathKey(loc.rootPath);
        const chain = Array.isArray(loc.nestedChain)
            ? loc.nestedChain.map((s) => `${Number(s.id) >>> 0}:${String(s.name || '').toLowerCase()}`).join('/')
            : '';
        return `mix:${root}::${chain}`;
    }
    return `dir:${normalizePathKey(loc.path)}`;
}

export function locationLabel(loc) {
    if (!loc || typeof loc !== 'object') return '';
    if (loc.kind === 'bag') {
        return String(loc.bagName || loc.idxName || 'audio.bag');
    }
    if (loc.kind === 'mix') {
        if (Array.isArray(loc.nestedChain) && loc.nestedChain.length > 0) {
            const last = loc.nestedChain[loc.nestedChain.length - 1];
            return String(last.name || `0x${(last.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`);
        }
        const parts = String(loc.rootPath || '').replace(/[\\/]+$/, '').split(/[\\/]/);
        return parts[parts.length - 1] || String(loc.rootPath || '');
    }
    const trimmed = String(loc.path || '').replace(/[\\/]+$/, '');
    if (!trimmed) return String(loc.path || '');
    const parts = trimmed.split(/[\\/]/);
    return parts[parts.length - 1] || trimmed;
}

export function locationsEqual(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return locationKey(a) === locationKey(b);
}

export function createPaneState(location = null) {
    const loc = cloneLocation(location);
    return {
        id: _stateNextId('pane'),
        location: loc,
        parentLocation: null,
        entries: [],
        mixMeta: null,
        bagMeta: null,
        generation: 0,
        diskFreeBytes: null,
        isStale: false,
        staleReason: null,
        loading: false,
        error: null,
        filter: '',
        sortBy: 'name',
        sortDir: 'asc',
        selectedKeys: new Set(),
        lastClickedKey: null,
        focusedKey: null,
        history: loc ? [cloneLocation(loc)] : [],
        historyIndex: loc ? 0 : -1,
        scrollTop: 0
    };
}

export function createExplorerTab(location = null) {
    return {
        id: _stateNextId('tab'),
        kind: 'explorer',
        pinned: false,
        splitEnabled: false,
        splitRatio: 0.5,
        activePaneSide: 'left',
        leftPane: createPaneState(location),
        rightPane: null,
        pinnedPalette: null
    };
}

function _stateCloneScope(scope) {
    if (!scope || typeof scope !== 'object') return null;
    if (scope.kind === 'mix') {
        return {
            kind: 'mix',
            rootPath: String(scope.rootPath || ''),
            nestedChain: Array.isArray(scope.nestedChain)
                ? scope.nestedChain.map((s) => ({
                    id: Number(s.id) >>> 0,
                    name: String(s.name || '')
                }))
                : [],
            includeNested: scope.includeNested !== false
        };
    }
    return {
        kind: 'dir',
        path: String(scope.path || ''),
        recursive: scope.recursive !== false,
        includeMixes: scope.includeMixes !== false
    };
}

export function createSearchTab(initialScopes = [], initialQuery = '') {
    const scopes = Array.isArray(initialScopes)
        ? initialScopes.map(_stateCloneScope).filter(Boolean)
        : [];
    return {
        id: _stateNextId('search'),
        kind: 'search',
        pinned: false,
        query: String(initialQuery || ''),
        useRegex: false,
        includeNestedMix: true,
        scopes,
        useActivePaneScope: false,
        useAllTabsScope: false,
        viewMode: 'grouped',
        searching: false,
        searchId: null,
        hits: [],
        scannedContainers: 0,
        elapsedMs: 0,
        cancelled: false,
        collapsedGroups: new Set(),
        selectedHitIndex: -1
    };
}

export function getEffectiveClipboardSummary() {
    const internal = (state.clipboard && Array.isArray(state.clipboard.items) && state.clipboard.items.length > 0)
        ? state.clipboard
        : null;
    const os = state.osClipboard;
    const osMatchesOrPredatesInternal = !!(
        internal &&
        os &&
        (
            (internal.osSeq && os.seq === internal.osSeq) ||
            (internal.supersededOsSeq && os.seq === internal.supersededOsSeq)
        )
    );
    if (os && os.hasFiles && Number(os.count) > 0 && !osMatchesOrPredatesInternal) {
        return {
            source: 'os',
            count: Number(os.count),
            mode: os.isCut ? 'cut' : 'copy',
            sourceLocation: null,
            bagCompatible: os.allBagCompatible !== false
        };
    }
    if (internal) {
        return {
            source: 'internal',
            count: internal.items.length,
            mode: internal.mode === 'cut' ? 'cut' : 'copy',
            sourceLocation: internal.sourceLocation || null,
            bagCompatible: internal.bagCompatible !== false
        };
    }
    return null;
}

export function getActiveTab() {
    if (!state.activeTabId) return state.tabs[0] || null;
    return state.tabs.find((t) => t.id === state.activeTabId) || state.tabs[0] || null;
}

export function getActivePane(tab = null) {
    const target = tab || getActiveTab();
    if (!target || target.kind !== 'explorer') return null;
    if (target.splitEnabled && target.activePaneSide === 'right' && target.rightPane) {
        return target.rightPane;
    }
    return target.leftPane || null;
}

export function getPartnerPane(tab = null) {
    const target = tab || getActiveTab();
    if (!target || target.kind !== 'explorer' || !target.splitEnabled || !target.rightPane) {
        return null;
    }
    return target.activePaneSide === 'right' ? target.leftPane : target.rightPane;
}

export function formatBytes(bytes, mode = state.prefs.sizeFormat) {
    if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return '';
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '0 Bytes';
    const loc = (state && state.prefs && state.prefs.language) ? state.prefs.language : 'en';
    if (mode === 'bytes') {
        try {
            return `${Math.round(n).toLocaleString(loc)} Bytes`;
        } catch (_) {
            return `${Math.round(n).toLocaleString('en')} Bytes`;
        }
    }
    if (n < 1024) return `${Math.round(n)} Bytes`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let val = n / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx++;
    }
    const decimals = val >= 100 ? 0 : (val >= 10 ? 1 : 2);
    try {
        const formatted = val.toLocaleString(loc, {
            minimumFractionDigits: decimals,
            maximumFractionDigits: decimals
        });
        return `${formatted} ${units[idx]}`;
    } catch (_) {
        return `${val.toFixed(decimals)} ${units[idx]}`;
    }
}

export function formatDate(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) <= 0) {
        return '';
    }
    try {
        const d = new Date(Number(ms));
        const pad = (v) => String(v).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch (_) {
        return '';
    }
}

function _stateCloneMediaTarget(target) {
    if (!target || typeof target !== 'object') return null;
    if (target.kind === 'bagEntry') {
        const parent = cloneLocation(target.parent);
        if (!parent || !target.bagName || !target.idxName || !target.entryName) return null;
        return {
            kind: 'bagEntry',
            parent,
            bagName: String(target.bagName),
            idxName: String(target.idxName),
            entryName: String(target.entryName)
        };
    }
    if (target.kind === 'mixEntry') {
        if (!target.rootPath) return null;
        return {
            kind: 'mixEntry',
            rootPath: String(target.rootPath || ''),
            nestedChain: Array.isArray(target.nestedChain)
                ? target.nestedChain.map((s) => ({
                    id: Number(s.id) >>> 0,
                    name: String(s.name || '')
                }))
                : [],
            entryId: Number(target.entryId) >>> 0,
            entryName: String(target.entryName || '')
        };
    }
    if (target.kind === 'builtinPalette' && typeof target.id === 'string' && target.id.trim()) {
        const cleanId = target.id.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        if (!cleanId) return null;
        return {
            kind: 'builtinPalette',
            id: cleanId
        };
    }
    if (target.kind === 'disk' && target.path) {
        return {
            kind: 'disk',
            path: String(target.path)
        };
    }
    return null;
}

function _stateCleanFavoritePalette(fav) {
    if (!fav || typeof fav !== 'object') return null;
    const target = _stateCloneMediaTarget(fav.target);
    if (!target) return null;
    const fallbackAlias = target.kind === 'builtinPalette'
        ? String(target.id || '').split('/').pop()
        : ((target.kind === 'mixEntry' || target.kind === 'bagEntry')
            ? target.entryName
            : String(target.path || '').split(/[\\/]/).pop());
    return {
        id: String(fav.id || _stateNextId('favpal')),
        alias: String(fav.alias || fallbackAlias || 'Palette'),
        target,
        profileId: fav.profileId ? String(fav.profileId) : null,
        gameTag: fav.gameTag ? String(fav.gameTag) : null
    };
}

function _stateCleanSavedLocation(raw) {
    const loc = cloneLocation(raw);
    if (!loc) return null;
    if (loc.kind === 'dir') {
        return loc.path ? loc : null;
    }
    if (loc.kind === 'mix') {
        return loc.rootPath ? loc : null;
    }
    if (loc.kind === 'bag') {
        const cleanParent = _stateCleanSavedLocation(loc.parent);
        if (!cleanParent || !loc.bagName || !loc.idxName) return null;
        return {
            kind: 'bag',
            parent: cleanParent,
            bagName: loc.bagName,
            idxName: loc.idxName
        };
    }
    return null;
}

function _stateCleanSavedTabSession(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const leftLocation = _stateCleanSavedLocation(raw.leftLocation);
    if (!leftLocation) return null;

    const rightLocation = raw.rightLocation ? _stateCleanSavedLocation(raw.rightLocation) : null;

    const ratioRaw = Number(raw.splitRatio);
    const splitRatio = Number.isFinite(ratioRaw) ? Math.min(0.8, Math.max(0.2, ratioRaw)) : 0.5;

    return {
        pinned: !!raw.pinned,
        splitEnabled: !!raw.splitEnabled && !!rightLocation,
        splitRatio,
        activePaneIndex: raw.activePaneIndex === 1 ? 1 : 0,
        leftLocation,
        rightLocation
    };
}

function _stateCleanSavedWindowGeometry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const x = Number(raw.x);
    const y = Number(raw.y);
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
        return null;
    }
    if (width <= 0 || height <= 0) return null;
    return {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
        maximized: !!raw.maximized
    };
}

function _stateCleanSavedWindowSession(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const tabs = Array.isArray(raw.tabs)
        ? raw.tabs.map(_stateCleanSavedTabSession).filter(Boolean)
        : [];
    if (tabs.length === 0) return null;
    const rawIdx = Number(raw.activeTabIndex);
    const activeTabIndex = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < tabs.length
        ? rawIdx
        : 0;
    return {
        window: _stateCleanSavedWindowGeometry(raw.window),
        activeTabIndex,
        tabs
    };
}

function _stateSerializeSessionFromTabs() {
    if (!Array.isArray(state.tabs) || state.tabs.length === 0) {
        const existingTabs = (state.session && Array.isArray(state.session.tabs))
            ? state.session.tabs.map(_stateCleanSavedTabSession).filter(Boolean)
            : [];
        const activeIdx = (state.session && Number.isInteger(state.session.activeTabIndex) && state.session.activeTabIndex >= 0 && state.session.activeTabIndex < existingTabs.length)
            ? state.session.activeTabIndex
            : 0;
        return { activeTabIndex: activeIdx, tabs: existingTabs };
    }

    const savedTabs = [];
    let activeTabIndex = 0;

    for (let i = 0; i < state.tabs.length && savedTabs.length < 50; i++) {
        const tab = state.tabs[i];
        if (!tab || tab.kind !== 'explorer' || !tab.leftPane || !tab.leftPane.location) continue;

        const leftLocation = _stateCleanSavedLocation(tab.leftPane.location);
        if (!leftLocation) continue;

        const rightSource = (tab.rightPane && tab.rightPane.location)
            ? tab.rightPane.location
            : ((tab.savedSplitPane && tab.savedSplitPane.location) ? tab.savedSplitPane.location : null);
        const rightLocation = rightSource ? _stateCleanSavedLocation(rightSource) : null;

        const ratioRaw = Number(tab.splitRatio);
        const splitRatio = Number.isFinite(ratioRaw) ? Math.min(0.8, Math.max(0.2, ratioRaw)) : 0.5;
        const isRightActive = !!(tab.splitEnabled && tab.rightPane && tab.activePaneSide === 'right');

        if (tab.id === state.activeTabId) {
            activeTabIndex = savedTabs.length;
        }

        savedTabs.push({
            pinned: !!tab.pinned,
            splitEnabled: !!tab.splitEnabled && !!rightLocation,
            splitRatio,
            activePaneIndex: isRightActive ? 1 : 0,
            leftLocation,
            rightLocation
        });
    }

    const session = {
        activeTabIndex: savedTabs.length > 0 ? Math.min(activeTabIndex, savedTabs.length - 1) : 0,
        tabs: savedTabs
    };
    state.session = session;
    return session;
}

function _stateBuildConfigPayload() {
    const cleanHistory = Array.isArray(state.searchHistory)
        ? state.searchHistory.slice(0, 100).map((item) => ({
            id: String(item.id || _stateNextId('hist')),
            query: String(item.query || ''),
            useRegex: !!item.useRegex,
            includeNestedMix: item.includeNestedMix !== false,
            favorite: !!item.favorite,
            timestamp: Number(item.timestamp) || Date.now(),
            scopes: Array.isArray(item.scopes) ? item.scopes.map(_stateCloneScope).filter(Boolean) : []
        }))
        : [];

    const cleanPresets = Array.isArray(state.scopePresets)
        ? state.scopePresets.slice(0, 100).map((preset) => ({
            id: String(preset.id || _stateNextId('preset')),
            name: String(preset.name || 'Preset'),
            scopes: Array.isArray(preset.scopes) ? preset.scopes.map(_stateCloneScope).filter(Boolean) : []
        }))
        : [];

    const validGames = new Set(['td', 'ra1', 'ts', 'ra2', 'yr', 'other']);
    const cleanProfiles = Array.isArray(state.gameProfiles)
        ? state.gameProfiles.slice(0, 200).map((prof) => ({
            id: String(prof.id || _stateNextId('prof')),
            name: String(prof.name || 'Profile'),
            path: String(prof.path || ''),
            game: validGames.has(String(prof.game || '').toLowerCase()) ? String(prof.game).toLowerCase() : 'other',
            isMod: !!prof.isMod,
            source: prof.source === 'detected' ? 'detected' : 'custom',
            favorite: !!prof.favorite
        })).filter((p) => p.path.trim().length > 0)
        : [];

    const cleanFavoritePalettes = Array.isArray(state.favoritePalettes)
        ? state.favoritePalettes.slice(0, 200).map(_stateCleanFavoritePalette).filter(Boolean)
        : [];

    const validShpZooms = new Set(['fit', '1', '2', '3', '4', '6', '8']);
    const validBgModes = new Set(['checker', 'dark', 'black', 'blue', 'magenta']);
    const validFps = new Set([1, 5, 10, 15, 30, 60]);
    const validRemaps = new Set(['original', 'red', 'blue', 'green', 'yellow', 'orange', 'cyan', 'purple', 'pink']);
    const validShadows = new Set(['normal', 'shadowOnly', 'composite']);
    const validTheatres = new Set(['tem', 'sno', 'urb', 'ubn', 'lun', 'des']);
    const validImgModes = new Set(['exact3dNeighborhood', 'perceptualRedmean', 'redmeanDither', 'indexSwap']);
    const normZoom = (v) => {
        const s = String(v ?? 'fit').trim().toLowerCase();
        return validShpZooms.has(s) ? s : 'fit';
    };
    const normBg = (v) => {
        const s = String(v || 'checker').trim().toLowerCase();
        return validBgModes.has(s) ? s : 'checker';
    };
    const normFps = (v) => {
        const n = Number(v);
        return validFps.has(n) ? n : 15;
    };
    const normRemap = (v) => {
        const s = String(v || 'original').trim().toLowerCase();
        return validRemaps.has(s) ? s : 'original';
    };
    const normShadow = (v) => (validShadows.has(v) ? v : 'normal');
    const normTheatre = (v) => {
        const s = String(v || 'tem').trim().toLowerCase();
        return validTheatres.has(s) ? s : 'tem';
    };
    const imgZoomRaw = Number(state.prefs.imgZoom);
    const cleanImgZoom = Number.isFinite(imgZoomRaw) ? Math.min(16, Math.max(0.125, imgZoomRaw)) : 1;
    const validTextSyntaxModes = new Set(['auto', 'ini', 'plain']);
    const validVxlViews = new Set(['color', 'normals', 'depth', 'sections', 'shadow']);
    const validVxlNormals = new Set(['file', 'computed', 'flat']);
    const validVxlGrids = new Set(['off', 'ts', 'ra2']);
    const validVxlFrames = new Set(['world', 'camera']);
    const validVxlAo = new Set(['off', 'contact', 'raycast']);
    const validCsfPageSizes = new Set([50, 100, 250, 500]);
    const validCsfSortModes = new Set(['binary', 'label_asc', 'label_desc', 'value_asc', 'conflicts']);
    const validCsfScopes = new Set(['all', 'label', 'value', 'sound']);
    const validTmpViews = new Set(['normal', 'placeholders', 'zdata', 'real_zdata', 'depth_audit', 'height', 'land_type', 'radar']);
    const validTmpGridStyles = new Set(['none', 'light', 'dark']);
    const normTmpView = (v) => {
        const s = String(v ?? 'normal').trim().toLowerCase();
        if (s === 'extra_only') return 'normal';
        return validTmpViews.has(s) ? s : 'normal';
    };
    const validMapTabs = new Set(['preview', 'ini']);
    const validMapModes = new Set(['auto', 'embedded', 'terrain']);
    const normMapMode = (v) => {
        const s = String(v ?? 'auto').trim().toLowerCase();
        if (s === 'minimap' || s === 'hd_terrain') return 'terrain';
        return validMapModes.has(s) ? s : 'auto';
    };
    const validMapCrops = new Set(['local', 'full']);
    const normPipLimit = (v, fb) => {
        if (v === null || v === undefined || v === '' || typeof v === 'boolean') return fb;
        const n = Number(v);
        if (!Number.isFinite(n)) return fb;
        const t = Math.trunc(n);
        if (t < 0) return -1;
        if (t > 9999) return 9999;
        return t === 0 ? 0 : t;
    };
    const rawPipSave = (state.prefs.pip && typeof state.prefs.pip === 'object') ? state.prefs.pip : {};
    const cleanPip = {
        limitPolicy: String(rawPipSave.limitPolicy || '').trim().toLowerCase() === 'warn' ? 'warn' : 'replaceOldest',
        autoPauseAudio: rawPipSave.autoPauseAudio !== false,
        video: normPipLimit(rawPipSave.video, 1),
        audio: normPipLimit(rawPipSave.audio, 1),
        vxl: normPipLimit(rawPipSave.vxl, 2),
        hvaVpl: normPipLimit(rawPipSave.hvaVpl, 2),
        shp: normPipLimit(rawPipSave.shp, 4),
        tmp: normPipLimit(rawPipSave.tmp, 4),
        map: normPipLimit(rawPipSave.map, 2),
        image: normPipLimit(rawPipSave.image, 4),
        palette: normPipLimit(rawPipSave.palette, 4),
        font: normPipLimit(rawPipSave.font, 2),
        csf: normPipLimit(rawPipSave.csf, 2),
        text: normPipLimit(rawPipSave.text, 4),
        hex: normPipLimit(rawPipSave.hex, 2),
        archive: normPipLimit(rawPipSave.archive, 2)
    };
    const normEnum = (v, set, fb) => {
        const s = String(v ?? fb).trim().toLowerCase();
        return set.has(s) ? s : fb;
    };
    const normInt = (v, min, max, fb) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fb;
    };

    return {
        configPath: state.configPath || '',
        isPortable: state.isPortable !== false,
        lastDir: state.lastDir || '',
        prefs: {
            showTypeDisk: state.prefs.showTypeDisk !== false,
            showTypeMix: state.prefs.showTypeMix !== false,
            showTypeMapPack: state.prefs.showTypeMapPack !== false,
            showTypeBag: state.prefs.showTypeBag !== false,
            showIdHex: state.prefs.showIdHex !== false,
            showOffset: !!state.prefs.showOffset,
            showCheckboxes: !!state.prefs.showCheckboxes,
            showInspector: state.prefs.showInspector !== false,
            inspectorWidth: (typeof state.prefs.inspectorWidth === 'number' && Number.isFinite(state.prefs.inspectorWidth))
                ? Math.min(1400, Math.max(260, Math.round(state.prefs.inspectorWidth)))
                : null,
            sizeFormat: state.prefs.sizeFormat === 'bytes' ? 'bytes' : 'auto',
            showSplash: state.prefs.showSplash !== false,
            confirmDiskMove: state.prefs.confirmDiskMove !== false,
            checkUpdatesOnStartup: state.prefs.checkUpdatesOnStartup !== false,
            skippedUpdateVersion: typeof state.prefs.skippedUpdateVersion === 'string'
                ? state.prefs.skippedUpdateVersion.trim().slice(0, 64)
                : '',
            lastUpdateCheckTs: (Number.isFinite(Number(state.prefs.lastUpdateCheckTs)) && Number(state.prefs.lastUpdateCheckTs) > 0)
                ? Math.floor(Number(state.prefs.lastUpdateCheckTs))
                : 0,
            singleInstanceMode: String(state.prefs.singleInstanceMode || '').trim().toLowerCase() === 'window'
                ? 'window'
                : 'tab',
            sessionRestoreMode: (() => {
                const m = String(state.prefs.sessionRestoreMode || '').trim().toLowerCase();
                return (m === 'all' || m === 'clean') ? m : 'pinned';
            })(),
            newTabMode: normalizeNewTabMode(state.prefs.newTabMode),
            newTabCustomDir: typeof state.prefs.newTabCustomDir === 'string'
                ? state.prefs.newTabCustomDir.trim()
                : '',
            language: (typeof state.prefs.language === 'string' && state.prefs.language.trim())
                ? state.prefs.language.trim().toLowerCase()
                : 'en',
            audioVolume: Number.isFinite(Number(state.prefs.audioVolume))
                ? Math.min(100, Math.max(0, Math.round(Number(state.prefs.audioVolume))))
                : 80,
            audioMuted: !!state.prefs.audioMuted,
            audioLoop: !!state.prefs.audioLoop,
            audioAutoplay: !!state.prefs.audioAutoplay,
            videoSubtitles: state.prefs.videoSubtitles !== false,
            shpAutoPalette: state.prefs.shpAutoPalette !== false,
            shpZoom: normZoom(state.prefs.shpZoom),
            shpBgMode: normBg(state.prefs.shpBgMode),
            shpTransparentZero: !!state.prefs.shpTransparentZero,
            shpShowBbox: !!state.prefs.shpShowBbox,
            shpThumbsExpanded: state.prefs.shpThumbsExpanded !== false,
            shpPalGridExpanded: !!state.prefs.shpPalGridExpanded,
            shpFps: normFps(state.prefs.shpFps),
            shpLoop: state.prefs.shpLoop !== false,
            shpRemapId: normRemap(state.prefs.shpRemapId),
            shpShadowMode: normShadow(state.prefs.shpShadowMode),
            shpLastTheatre: normTheatre(state.prefs.shpLastTheatre),
            shpEdZoom: normZoom(state.prefs.shpEdZoom),
            shpEdBgMode: normBg(state.prefs.shpEdBgMode),
            shpEdTransparentZero: !!state.prefs.shpEdTransparentZero,
            shpEdShowGrid: !!state.prefs.shpEdShowGrid,
            shpEdShowCrosshair: !!state.prefs.shpEdShowCrosshair,
            shpEdShowBbox: state.prefs.shpEdShowBbox !== false,
            shpEdRemapId: normRemap(state.prefs.shpEdRemapId),
            shpEdShadowMode: normShadow(state.prefs.shpEdShadowMode),
            shpEdFps: normFps(state.prefs.shpEdFps),
            shpEdLoop: state.prefs.shpEdLoop !== false,
            imgZoomMode: state.prefs.imgZoomMode === 'manual' ? 'manual' : 'fit',
            imgZoom: cleanImgZoom,
            imgAlphaOnly: !!state.prefs.imgAlphaOnly,
            imgTransparentZero: typeof state.prefs.imgTransparentZero === 'boolean' ? state.prefs.imgTransparentZero : null,
            imgProtectRemap: !!state.prefs.imgProtectRemap,
            imgApplyMode: (typeof state.prefs.imgApplyMode === 'string' && validImgModes.has(state.prefs.imgApplyMode))
                ? state.prefs.imgApplyMode
                : null,
            textWordWrap: state.prefs.textWordWrap !== false,
            textSyntaxMode: normEnum(state.prefs.textSyntaxMode, validTextSyntaxModes, 'auto'),
            textReadOnly: !!state.prefs.textReadOnly,
            hexReadOnly: state.prefs.hexReadOnly !== false,
            vxlBgMode: normEnum(state.prefs.vxlBgMode, validBgModes, 'blue'),
            vxlRemapId: normRemap(state.prefs.vxlRemapId),
            vxlViewMode: normEnum(state.prefs.vxlViewMode, validVxlViews, 'color'),
            vxlNormalSource: normEnum(state.prefs.vxlNormalSource, validVxlNormals, 'file'),
            vxlUseVpl: state.prefs.vxlUseVpl !== false,
            vxlAutoParts: state.prefs.vxlAutoParts !== false,
            vxlShowShadow: state.prefs.vxlShowShadow !== false,
            vxlShowAxes: !!state.prefs.vxlShowAxes,
            vxlShowBbox: !!state.prefs.vxlShowBbox,
            vxlIsoGrid: normEnum(state.prefs.vxlIsoGrid, validVxlGrids, 'off'),
            vxlLightFrame: normEnum(state.prefs.vxlLightFrame, validVxlFrames, 'camera'),
            vxlLightAz: normInt(state.prefs.vxlLightAz, -180, 360, 311),
            vxlLightEl: normInt(state.prefs.vxlLightEl, -90, 90, 21),
            vxlAmbient: normInt(state.prefs.vxlAmbient, 0, 100, 35),
            vxlDiffuse: normInt(state.prefs.vxlDiffuse, 0, 100, 75),
            vxlSpecular: normInt(state.prefs.vxlSpecular, 0, 100, 25),
            vxlAoMode: normEnum(state.prefs.vxlAoMode, validVxlAo, 'contact'),
            vxlAoStrength: normInt(state.prefs.vxlAoStrength, 0, 100, 40),
            vxlFps: normInt(state.prefs.vxlFps, 1, 60, 15),
            vxlLoop: state.prefs.vxlLoop !== false,
            vxlInterpolateHva: state.prefs.vxlInterpolateHva !== false,
            csfPageSize: validCsfPageSizes.has(Number(state.prefs.csfPageSize)) ? Number(state.prefs.csfPageSize) : 100,
            csfSortMode: normEnum(state.prefs.csfSortMode, validCsfSortModes, 'binary'),
            csfSearchScope: normEnum(state.prefs.csfSearchScope, validCsfScopes, 'all'),
            csfCaseSensitive: !!state.prefs.csfCaseSensitive,
            csfRegex: !!state.prefs.csfRegex,
            tmpViewMode: normTmpView(state.prefs.tmpViewMode),
            tmpZoom: normZoom(state.prefs.tmpZoom),
            tmpBgMode: normBg(state.prefs.tmpBgMode),
            tmpShowExtra: state.prefs.tmpShowExtra !== false,
            tmpShowGrid: !!state.prefs.tmpShowGrid,
            tmpShowEmpty: !!state.prefs.tmpShowEmpty,
            tmpGridStyle: normEnum(state.prefs.tmpGridStyle, validTmpGridStyles, 'none'),
            tmpFlatCells: !!state.prefs.tmpFlatCells,
            tmpBondSelection: state.prefs.tmpBondSelection !== false,
            mapDefaultTab: normEnum(state.prefs.mapDefaultTab, validMapTabs, 'preview'),
            mapPreviewMode: normMapMode(state.prefs.mapPreviewMode),
            mapCropMode: normEnum(state.prefs.mapCropMode, validMapCrops, 'local'),
            mapShowMarkers: state.prefs.mapShowMarkers !== false,
            mapShowLighting: state.prefs.mapShowLighting !== false,
            mapShowOverlays: state.prefs.mapShowOverlays !== false,
            mapShowSmudges: state.prefs.mapShowSmudges !== false,
            mapShowObjects: state.prefs.mapShowObjects !== false,
            mapShowShadows: state.prefs.mapShowShadows !== false,
            mapShowAlphaLights: state.prefs.mapShowAlphaLights !== false,
            mapBgMode: normEnum(state.prefs.mapBgMode, validBgModes, 'black'),
            lastDestLocation: _stateSanitizeRememberedDest(state.prefs.lastDestLocation),
            dialogPrefs: _stateSanitizeDialogPrefs(state.prefs.dialogPrefs),
            columnOrder: normalizeColumnOrder(state.prefs.columnOrder)
        },
        shortcuts: _stateSanitizeShortcuts(state.shortcuts),
        pip: cleanPip,
        recentLocations: (Array.isArray(state.recentLocations) ? state.recentLocations : [])
            .map(_stateSanitizeRememberedDest)
            .filter(Boolean)
            .slice(0, _STATE_MAX_RECENTS),
        searchHistory: cleanHistory,
        scopePresets: cleanPresets,
        gameProfiles: cleanProfiles,
        favoritePalettes: cleanFavoritePalettes,
        session: _stateSerializeSessionFromTabs(),
        revision: _stateConfigRevision
    };
}

function _stateApplyConfigObject(cfg, { applySession = true } = {}) {
    const prevLanguage = (state.prefs && typeof state.prefs.language === 'string')
        ? state.prefs.language
        : 'en';
    if (!cfg || typeof cfg !== 'object') {
        return { languageChanged: false };
    }

    if (typeof cfg.revision === 'number' && Number.isFinite(cfg.revision) && cfg.revision > _stateConfigRevision) {
        _stateConfigRevision = Math.floor(cfg.revision);
    }
    if (typeof cfg.configPath === 'string') state.configPath = cfg.configPath;
    if (typeof cfg.isPortable === 'boolean') state.isPortable = cfg.isPortable;
    if (typeof cfg.lastDir === 'string' && (applySession || cfg.lastDir.trim().length > 0)) {
        state.lastDir = cfg.lastDir;
    }

    if (cfg.prefs && typeof cfg.prefs === 'object') {
        const legacyType = typeof cfg.prefs.showType === 'boolean' ? cfg.prefs.showType : null;
        if (typeof cfg.prefs.showTypeDisk === 'boolean') state.prefs.showTypeDisk = cfg.prefs.showTypeDisk;
        else if (legacyType !== null) state.prefs.showTypeDisk = legacyType;
        if (typeof cfg.prefs.showTypeMix === 'boolean') state.prefs.showTypeMix = cfg.prefs.showTypeMix;
        else if (legacyType !== null) state.prefs.showTypeMix = legacyType;
        if (typeof cfg.prefs.showTypeMapPack === 'boolean') state.prefs.showTypeMapPack = cfg.prefs.showTypeMapPack;
        else if (legacyType !== null) state.prefs.showTypeMapPack = legacyType;
        if (typeof cfg.prefs.showTypeBag === 'boolean') state.prefs.showTypeBag = cfg.prefs.showTypeBag;
        else if (legacyType !== null) state.prefs.showTypeBag = legacyType;
        if (typeof cfg.prefs.showIdHex === 'boolean') state.prefs.showIdHex = cfg.prefs.showIdHex;
        if (typeof cfg.prefs.showOffset === 'boolean') state.prefs.showOffset = cfg.prefs.showOffset;
        if (typeof cfg.prefs.showCheckboxes === 'boolean') state.prefs.showCheckboxes = cfg.prefs.showCheckboxes;
        if (typeof cfg.prefs.showInspector === 'boolean') state.prefs.showInspector = cfg.prefs.showInspector;
        if (typeof cfg.prefs.inspectorWidth === 'number' && Number.isFinite(cfg.prefs.inspectorWidth) && cfg.prefs.inspectorWidth >= 260 && cfg.prefs.inspectorWidth <= 1400) {
            state.prefs.inspectorWidth = Math.round(cfg.prefs.inspectorWidth);
        } else {
            state.prefs.inspectorWidth = null;
        }
        if (cfg.prefs.sizeFormat === 'bytes' || cfg.prefs.sizeFormat === 'auto') {
            state.prefs.sizeFormat = cfg.prefs.sizeFormat;
        }
        if (typeof cfg.prefs.showSplash === 'boolean') state.prefs.showSplash = cfg.prefs.showSplash;
        if (typeof cfg.prefs.confirmDiskMove === 'boolean') state.prefs.confirmDiskMove = cfg.prefs.confirmDiskMove;
        if (typeof cfg.prefs.checkUpdatesOnStartup === 'boolean') {
            state.prefs.checkUpdatesOnStartup = cfg.prefs.checkUpdatesOnStartup;
        }
        if (typeof cfg.prefs.skippedUpdateVersion === 'string') {
            state.prefs.skippedUpdateVersion = cfg.prefs.skippedUpdateVersion.trim().slice(0, 64);
        }
        if (typeof cfg.prefs.lastUpdateCheckTs === 'number' && Number.isFinite(cfg.prefs.lastUpdateCheckTs) && cfg.prefs.lastUpdateCheckTs >= 0) {
            state.prefs.lastUpdateCheckTs = Math.floor(cfg.prefs.lastUpdateCheckTs);
        }
        if (typeof cfg.prefs.singleInstanceMode === 'string') {
            state.prefs.singleInstanceMode = cfg.prefs.singleInstanceMode.trim().toLowerCase() === 'window'
                ? 'window'
                : 'tab';
        }
        if (typeof cfg.prefs.sessionRestoreMode === 'string') {
            const m = cfg.prefs.sessionRestoreMode.trim().toLowerCase();
            state.prefs.sessionRestoreMode = (m === 'all' || m === 'clean') ? m : 'pinned';
        }
        if (typeof cfg.prefs.newTabMode === 'string') {
            state.prefs.newTabMode = normalizeNewTabMode(cfg.prefs.newTabMode);
        }
        if (typeof cfg.prefs.newTabCustomDir === 'string') {
            state.prefs.newTabCustomDir = cfg.prefs.newTabCustomDir.trim();
        }
        if (typeof cfg.prefs.language === 'string' && cfg.prefs.language.trim()) {
            state.prefs.language = cfg.prefs.language.trim().toLowerCase();
        } else {
            state.prefs.language = 'en';
        }
        if (typeof cfg.prefs.audioVolume === 'number' && Number.isFinite(cfg.prefs.audioVolume)) {
            state.prefs.audioVolume = Math.min(100, Math.max(0, Math.round(cfg.prefs.audioVolume)));
        }
        if (typeof cfg.prefs.audioMuted === 'boolean') state.prefs.audioMuted = cfg.prefs.audioMuted;
        if (typeof cfg.prefs.audioLoop === 'boolean') state.prefs.audioLoop = cfg.prefs.audioLoop;
        if (typeof cfg.prefs.audioAutoplay === 'boolean') state.prefs.audioAutoplay = cfg.prefs.audioAutoplay;
        if (typeof cfg.prefs.videoSubtitles === 'boolean') state.prefs.videoSubtitles = cfg.prefs.videoSubtitles;
        if (typeof cfg.prefs.shpAutoPalette === 'boolean') state.prefs.shpAutoPalette = cfg.prefs.shpAutoPalette;
        const okZoom = new Set(['fit', '1', '2', '3', '4', '6', '8']);
        const okBg = new Set(['checker', 'dark', 'black', 'blue', 'magenta']);
        const okFps = new Set([1, 5, 10, 15, 30, 60]);
        const okRemap = new Set(['original', 'red', 'blue', 'green', 'yellow', 'orange', 'cyan', 'purple', 'pink']);
        const okShadow = new Set(['normal', 'shadowOnly', 'composite']);
        const okTheatre = new Set(['tem', 'sno', 'urb', 'ubn', 'lun', 'des']);
        const okImgMode = new Set(['exact3dNeighborhood', 'perceptualRedmean', 'redmeanDither', 'indexSwap']);
        if (typeof cfg.prefs.shpZoom === 'string' && okZoom.has(cfg.prefs.shpZoom.toLowerCase())) {
            state.prefs.shpZoom = cfg.prefs.shpZoom.toLowerCase();
        }
        if (typeof cfg.prefs.shpBgMode === 'string' && okBg.has(cfg.prefs.shpBgMode.toLowerCase())) {
            state.prefs.shpBgMode = cfg.prefs.shpBgMode.toLowerCase();
        }
        if (typeof cfg.prefs.shpTransparentZero === 'boolean') state.prefs.shpTransparentZero = cfg.prefs.shpTransparentZero;
        if (typeof cfg.prefs.shpShowBbox === 'boolean') state.prefs.shpShowBbox = cfg.prefs.shpShowBbox;
        if (typeof cfg.prefs.shpThumbsExpanded === 'boolean') state.prefs.shpThumbsExpanded = cfg.prefs.shpThumbsExpanded;
        if (typeof cfg.prefs.shpPalGridExpanded === 'boolean') state.prefs.shpPalGridExpanded = cfg.prefs.shpPalGridExpanded;
        if (okFps.has(Number(cfg.prefs.shpFps))) state.prefs.shpFps = Number(cfg.prefs.shpFps);
        if (typeof cfg.prefs.shpLoop === 'boolean') state.prefs.shpLoop = cfg.prefs.shpLoop;
        if (typeof cfg.prefs.shpRemapId === 'string' && okRemap.has(cfg.prefs.shpRemapId.toLowerCase())) {
            state.prefs.shpRemapId = cfg.prefs.shpRemapId.toLowerCase();
        }
        if (typeof cfg.prefs.shpShadowMode === 'string' && okShadow.has(cfg.prefs.shpShadowMode)) {
            state.prefs.shpShadowMode = cfg.prefs.shpShadowMode;
        }
        if (typeof cfg.prefs.shpLastTheatre === 'string' && okTheatre.has(cfg.prefs.shpLastTheatre.toLowerCase())) {
            state.prefs.shpLastTheatre = cfg.prefs.shpLastTheatre.toLowerCase();
        }
        if (typeof cfg.prefs.shpEdZoom === 'string' && okZoom.has(cfg.prefs.shpEdZoom.toLowerCase())) {
            state.prefs.shpEdZoom = cfg.prefs.shpEdZoom.toLowerCase();
        }
        if (typeof cfg.prefs.shpEdBgMode === 'string' && okBg.has(cfg.prefs.shpEdBgMode.toLowerCase())) {
            state.prefs.shpEdBgMode = cfg.prefs.shpEdBgMode.toLowerCase();
        }
        if (typeof cfg.prefs.shpEdTransparentZero === 'boolean') state.prefs.shpEdTransparentZero = cfg.prefs.shpEdTransparentZero;
        if (typeof cfg.prefs.shpEdShowGrid === 'boolean') state.prefs.shpEdShowGrid = cfg.prefs.shpEdShowGrid;
        if (typeof cfg.prefs.shpEdShowCrosshair === 'boolean') state.prefs.shpEdShowCrosshair = cfg.prefs.shpEdShowCrosshair;
        if (typeof cfg.prefs.shpEdShowBbox === 'boolean') state.prefs.shpEdShowBbox = cfg.prefs.shpEdShowBbox;
        if (typeof cfg.prefs.shpEdRemapId === 'string' && okRemap.has(cfg.prefs.shpEdRemapId.toLowerCase())) {
            state.prefs.shpEdRemapId = cfg.prefs.shpEdRemapId.toLowerCase();
        }
        if (typeof cfg.prefs.shpEdShadowMode === 'string' && okShadow.has(cfg.prefs.shpEdShadowMode)) {
            state.prefs.shpEdShadowMode = cfg.prefs.shpEdShadowMode;
        }
        if (okFps.has(Number(cfg.prefs.shpEdFps))) state.prefs.shpEdFps = Number(cfg.prefs.shpEdFps);
        if (typeof cfg.prefs.shpEdLoop === 'boolean') state.prefs.shpEdLoop = cfg.prefs.shpEdLoop;
        if (cfg.prefs.imgZoomMode === 'fit' || cfg.prefs.imgZoomMode === 'manual') {
            state.prefs.imgZoomMode = cfg.prefs.imgZoomMode;
        }
        if (typeof cfg.prefs.imgZoom === 'number' && Number.isFinite(cfg.prefs.imgZoom)) {
            state.prefs.imgZoom = Math.min(16, Math.max(0.125, cfg.prefs.imgZoom));
        }
        if (typeof cfg.prefs.imgAlphaOnly === 'boolean') state.prefs.imgAlphaOnly = cfg.prefs.imgAlphaOnly;
        state.prefs.imgTransparentZero = typeof cfg.prefs.imgTransparentZero === 'boolean'
            ? cfg.prefs.imgTransparentZero
            : null;
        if (typeof cfg.prefs.imgProtectRemap === 'boolean') state.prefs.imgProtectRemap = cfg.prefs.imgProtectRemap;
        state.prefs.imgApplyMode = (typeof cfg.prefs.imgApplyMode === 'string' && okImgMode.has(cfg.prefs.imgApplyMode))
            ? cfg.prefs.imgApplyMode
            : null;
        if (typeof cfg.prefs.textWordWrap === 'boolean') state.prefs.textWordWrap = cfg.prefs.textWordWrap;
        const okTextSyntax = new Set(['auto', 'ini', 'plain']);
        if (typeof cfg.prefs.textSyntaxMode === 'string' && okTextSyntax.has(cfg.prefs.textSyntaxMode.toLowerCase())) {
            state.prefs.textSyntaxMode = cfg.prefs.textSyntaxMode.toLowerCase();
        }
        if (typeof cfg.prefs.textReadOnly === 'boolean') state.prefs.textReadOnly = cfg.prefs.textReadOnly;
        if (typeof cfg.prefs.hexReadOnly === 'boolean') state.prefs.hexReadOnly = cfg.prefs.hexReadOnly;
        const okVxlView = new Set(['color', 'normals', 'depth', 'sections', 'shadow']);
        const okVxlNormal = new Set(['file', 'computed', 'flat']);
        const okVxlGrid = new Set(['off', 'ts', 'ra2']);
        const okVxlFrame = new Set(['world', 'camera']);
        const okVxlAo = new Set(['off', 'contact', 'raycast']);
        if (typeof cfg.prefs.vxlBgMode === 'string' && okBg.has(cfg.prefs.vxlBgMode.toLowerCase())) {
            state.prefs.vxlBgMode = cfg.prefs.vxlBgMode.toLowerCase();
        }
        if (typeof cfg.prefs.vxlRemapId === 'string' && okRemap.has(cfg.prefs.vxlRemapId.toLowerCase())) {
            state.prefs.vxlRemapId = cfg.prefs.vxlRemapId.toLowerCase();
        }
        if (typeof cfg.prefs.vxlViewMode === 'string' && okVxlView.has(cfg.prefs.vxlViewMode.toLowerCase())) {
            state.prefs.vxlViewMode = cfg.prefs.vxlViewMode.toLowerCase();
        }
        if (typeof cfg.prefs.vxlNormalSource === 'string' && okVxlNormal.has(cfg.prefs.vxlNormalSource.toLowerCase())) {
            state.prefs.vxlNormalSource = cfg.prefs.vxlNormalSource.toLowerCase();
        }
        if (typeof cfg.prefs.vxlUseVpl === 'boolean') state.prefs.vxlUseVpl = cfg.prefs.vxlUseVpl;
        if (typeof cfg.prefs.vxlAutoParts === 'boolean') state.prefs.vxlAutoParts = cfg.prefs.vxlAutoParts;
        if (typeof cfg.prefs.vxlShowShadow === 'boolean') state.prefs.vxlShowShadow = cfg.prefs.vxlShowShadow;
        if (typeof cfg.prefs.vxlShowAxes === 'boolean') state.prefs.vxlShowAxes = cfg.prefs.vxlShowAxes;
        if (typeof cfg.prefs.vxlShowBbox === 'boolean') state.prefs.vxlShowBbox = cfg.prefs.vxlShowBbox;
        if (typeof cfg.prefs.vxlIsoGrid === 'string' && okVxlGrid.has(cfg.prefs.vxlIsoGrid.toLowerCase())) {
            state.prefs.vxlIsoGrid = cfg.prefs.vxlIsoGrid.toLowerCase();
        }
        if (typeof cfg.prefs.vxlLightFrame === 'string' && okVxlFrame.has(cfg.prefs.vxlLightFrame.toLowerCase())) {
            state.prefs.vxlLightFrame = cfg.prefs.vxlLightFrame.toLowerCase();
        }
        if (typeof cfg.prefs.vxlLightAz === 'number' && Number.isFinite(cfg.prefs.vxlLightAz)) {
            state.prefs.vxlLightAz = Math.min(360, Math.max(-180, Math.round(cfg.prefs.vxlLightAz)));
        }
        if (typeof cfg.prefs.vxlLightEl === 'number' && Number.isFinite(cfg.prefs.vxlLightEl)) {
            state.prefs.vxlLightEl = Math.min(90, Math.max(-90, Math.round(cfg.prefs.vxlLightEl)));
        }
        if (typeof cfg.prefs.vxlAmbient === 'number' && Number.isFinite(cfg.prefs.vxlAmbient)) {
            state.prefs.vxlAmbient = Math.min(100, Math.max(0, Math.round(cfg.prefs.vxlAmbient)));
        }
        if (typeof cfg.prefs.vxlDiffuse === 'number' && Number.isFinite(cfg.prefs.vxlDiffuse)) {
            state.prefs.vxlDiffuse = Math.min(100, Math.max(0, Math.round(cfg.prefs.vxlDiffuse)));
        }
        if (typeof cfg.prefs.vxlSpecular === 'number' && Number.isFinite(cfg.prefs.vxlSpecular)) {
            state.prefs.vxlSpecular = Math.min(100, Math.max(0, Math.round(cfg.prefs.vxlSpecular)));
        }
        if (typeof cfg.prefs.vxlAoMode === 'string' && okVxlAo.has(cfg.prefs.vxlAoMode.toLowerCase())) {
            state.prefs.vxlAoMode = cfg.prefs.vxlAoMode.toLowerCase();
        }
        if (typeof cfg.prefs.vxlAoStrength === 'number' && Number.isFinite(cfg.prefs.vxlAoStrength)) {
            state.prefs.vxlAoStrength = Math.min(100, Math.max(0, Math.round(cfg.prefs.vxlAoStrength)));
        }
        if (typeof cfg.prefs.vxlFps === 'number' && Number.isFinite(cfg.prefs.vxlFps)) {
            state.prefs.vxlFps = Math.min(60, Math.max(1, Math.round(cfg.prefs.vxlFps)));
        }
        if (typeof cfg.prefs.vxlLoop === 'boolean') state.prefs.vxlLoop = cfg.prefs.vxlLoop;
        if (typeof cfg.prefs.vxlInterpolateHva === 'boolean') state.prefs.vxlInterpolateHva = cfg.prefs.vxlInterpolateHva;
        const okCsfPageSize = new Set([50, 100, 250, 500]);
        const okCsfSort = new Set(['binary', 'label_asc', 'label_desc', 'value_asc', 'conflicts']);
        const okCsfScope = new Set(['all', 'label', 'value', 'sound']);
        if (okCsfPageSize.has(Number(cfg.prefs.csfPageSize))) {
            state.prefs.csfPageSize = Number(cfg.prefs.csfPageSize);
        }
        if (typeof cfg.prefs.csfSortMode === 'string' && okCsfSort.has(cfg.prefs.csfSortMode.toLowerCase())) {
            state.prefs.csfSortMode = cfg.prefs.csfSortMode.toLowerCase();
        }
        if (typeof cfg.prefs.csfSearchScope === 'string' && okCsfScope.has(cfg.prefs.csfSearchScope.toLowerCase())) {
            state.prefs.csfSearchScope = cfg.prefs.csfSearchScope.toLowerCase();
        }
        if (typeof cfg.prefs.csfCaseSensitive === 'boolean') state.prefs.csfCaseSensitive = cfg.prefs.csfCaseSensitive;
        if (typeof cfg.prefs.csfRegex === 'boolean') state.prefs.csfRegex = cfg.prefs.csfRegex;
        const okTmpView = new Set(['normal', 'placeholders', 'zdata', 'real_zdata', 'depth_audit', 'height', 'land_type', 'radar']);
        const okTmpGridStyle = new Set(['none', 'light', 'dark']);
        if (typeof cfg.prefs.tmpViewMode === 'string') {
            const tv = cfg.prefs.tmpViewMode.trim().toLowerCase();
            if (tv === 'extra_only') {
                state.prefs.tmpViewMode = 'normal';
            } else if (okTmpView.has(tv)) {
                state.prefs.tmpViewMode = tv;
            }
        }
        if (typeof cfg.prefs.tmpZoom === 'string' && okZoom.has(cfg.prefs.tmpZoom.toLowerCase())) {
            state.prefs.tmpZoom = cfg.prefs.tmpZoom.toLowerCase();
        }
        if (typeof cfg.prefs.tmpBgMode === 'string' && okBg.has(cfg.prefs.tmpBgMode.toLowerCase())) {
            state.prefs.tmpBgMode = cfg.prefs.tmpBgMode.toLowerCase();
        }
        if (typeof cfg.prefs.tmpShowExtra === 'boolean') state.prefs.tmpShowExtra = cfg.prefs.tmpShowExtra;
        if (typeof cfg.prefs.tmpShowGrid === 'boolean') state.prefs.tmpShowGrid = cfg.prefs.tmpShowGrid;
        if (typeof cfg.prefs.tmpShowEmpty === 'boolean') state.prefs.tmpShowEmpty = cfg.prefs.tmpShowEmpty;
        if (typeof cfg.prefs.tmpGridStyle === 'string' && okTmpGridStyle.has(cfg.prefs.tmpGridStyle.trim().toLowerCase())) {
            state.prefs.tmpGridStyle = cfg.prefs.tmpGridStyle.trim().toLowerCase();
        }
        if (typeof cfg.prefs.tmpFlatCells === 'boolean') state.prefs.tmpFlatCells = cfg.prefs.tmpFlatCells;
        if (typeof cfg.prefs.tmpBondSelection === 'boolean') state.prefs.tmpBondSelection = cfg.prefs.tmpBondSelection;
        const okMapTab = new Set(['preview', 'ini']);
        const okMapMode = new Set(['auto', 'embedded', 'terrain']);
        const okMapCrop = new Set(['local', 'full']);
        if (typeof cfg.prefs.mapDefaultTab === 'string' && okMapTab.has(cfg.prefs.mapDefaultTab.toLowerCase())) {
            state.prefs.mapDefaultTab = cfg.prefs.mapDefaultTab.toLowerCase();
        }
        if (typeof cfg.prefs.mapPreviewMode === 'string') {
            const mm = cfg.prefs.mapPreviewMode.trim().toLowerCase();
            if (mm === 'minimap' || mm === 'hd_terrain') {
                state.prefs.mapPreviewMode = 'terrain';
            } else if (okMapMode.has(mm)) {
                state.prefs.mapPreviewMode = mm;
            }
        }
        if (typeof cfg.prefs.mapCropMode === 'string' && okMapCrop.has(cfg.prefs.mapCropMode.toLowerCase())) {
            state.prefs.mapCropMode = cfg.prefs.mapCropMode.toLowerCase();
        }
        if (typeof cfg.prefs.mapShowMarkers === 'boolean') state.prefs.mapShowMarkers = cfg.prefs.mapShowMarkers;
        if (typeof cfg.prefs.mapShowLighting === 'boolean') state.prefs.mapShowLighting = cfg.prefs.mapShowLighting;
        if (typeof cfg.prefs.mapShowOverlays === 'boolean') state.prefs.mapShowOverlays = cfg.prefs.mapShowOverlays;
        if (typeof cfg.prefs.mapShowSmudges === 'boolean') state.prefs.mapShowSmudges = cfg.prefs.mapShowSmudges;
        if (typeof cfg.prefs.mapShowObjects === 'boolean') state.prefs.mapShowObjects = cfg.prefs.mapShowObjects;
        if (typeof cfg.prefs.mapShowShadows === 'boolean') state.prefs.mapShowShadows = cfg.prefs.mapShowShadows;
        if (typeof cfg.prefs.mapShowAlphaLights === 'boolean') state.prefs.mapShowAlphaLights = cfg.prefs.mapShowAlphaLights;
        if (typeof cfg.prefs.mapBgMode === 'string' && okBg.has(cfg.prefs.mapBgMode.toLowerCase())) {
            state.prefs.mapBgMode = cfg.prefs.mapBgMode.toLowerCase();
        }
        state.prefs.lastDestLocation = _stateSanitizeRememberedDest(cfg.prefs.lastDestLocation);
        state.prefs.dialogPrefs = _stateSanitizeDialogPrefs(cfg.prefs.dialogPrefs);
        _stateViewerPalHydrated.clear();
        if (Array.isArray(cfg.prefs.columnOrder) && cfg.prefs.columnOrder.length > 0) {
            state.prefs.columnOrder = normalizeColumnOrder(cfg.prefs.columnOrder);
        } else {
            state.prefs.columnOrder = DEFAULT_COLUMN_ORDER.slice();
        }
    }

    if (cfg.shortcuts && typeof cfg.shortcuts === 'object' && !Array.isArray(cfg.shortcuts)) {
        state.shortcuts = _stateSanitizeShortcuts(cfg.shortcuts);
    } else {
        state.shortcuts = {};
    }

    const rawPipLoad = (cfg.pip && typeof cfg.pip === 'object')
        ? cfg.pip
        : (cfg.prefs && cfg.prefs.pip && typeof cfg.prefs.pip === 'object' ? cfg.prefs.pip : null);
    if (rawPipLoad) {
        const clampPip = (v, fb) => {
            if (typeof v !== 'number' || !Number.isFinite(v)) return fb;
            const t = Math.trunc(v);
            if (t < 0) return -1;
            if (t > 9999) return 9999;
            return t === 0 ? 0 : t;
        };
        if (typeof rawPipLoad.limitPolicy === 'string') {
            state.prefs.pip.limitPolicy = rawPipLoad.limitPolicy.trim().toLowerCase() === 'warn'
                ? 'warn'
                : 'replaceOldest';
        }
        if (typeof rawPipLoad.autoPauseAudio === 'boolean') {
            state.prefs.pip.autoPauseAudio = rawPipLoad.autoPauseAudio;
        }
        state.prefs.pip.video = clampPip(rawPipLoad.video, 1);
        state.prefs.pip.audio = clampPip(rawPipLoad.audio, 1);
        state.prefs.pip.vxl = clampPip(rawPipLoad.vxl, 2);
        state.prefs.pip.hvaVpl = clampPip(rawPipLoad.hvaVpl, 2);
        state.prefs.pip.shp = clampPip(rawPipLoad.shp, 4);
        state.prefs.pip.tmp = clampPip(rawPipLoad.tmp, 4);
        state.prefs.pip.map = clampPip(rawPipLoad.map, 2);
        state.prefs.pip.image = clampPip(rawPipLoad.image, 4);
        state.prefs.pip.palette = clampPip(rawPipLoad.palette, 4);
        state.prefs.pip.font = clampPip(rawPipLoad.font, 2);
        state.prefs.pip.csf = clampPip(rawPipLoad.csf, 2);
        state.prefs.pip.text = clampPip(rawPipLoad.text, 4);
        state.prefs.pip.hex = clampPip(rawPipLoad.hex, 2);
        state.prefs.pip.archive = clampPip(rawPipLoad.archive, 2);
    }

    if (Array.isArray(cfg.recentLocations)) {
        const seenRec = new Set();
        const cleanedRec = [];
        for (let i = 0; i < cfg.recentLocations.length && cleanedRec.length < _STATE_MAX_RECENTS; i++) {
            const loc = _stateSanitizeRememberedDest(cfg.recentLocations[i]);
            if (!loc) continue;
            const k = locationKey(loc);
            if (!k || seenRec.has(k)) continue;
            seenRec.add(k);
            cleanedRec.push(loc);
        }
        state.recentLocations = cleanedRec;
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('ame:recents-changed'));
        }
    }

    if (Array.isArray(cfg.searchHistory)) {
        state.searchHistory = cfg.searchHistory.map((item) => ({
            id: String(item.id || _stateNextId('hist')),
            query: String(item.query || ''),
            useRegex: !!item.useRegex,
            includeNestedMix: item.includeNestedMix !== false,
            favorite: !!item.favorite,
            timestamp: Number(item.timestamp) || Date.now(),
            scopes: Array.isArray(item.scopes) ? item.scopes.map(_stateCloneScope).filter(Boolean) : []
        }));
    }

    if (Array.isArray(cfg.scopePresets)) {
        state.scopePresets = cfg.scopePresets.map((preset) => ({
            id: String(preset.id || _stateNextId('preset')),
            name: String(preset.name || 'Preset'),
            scopes: Array.isArray(preset.scopes) ? preset.scopes.map(_stateCloneScope).filter(Boolean) : []
        }));
    }

    if (Array.isArray(cfg.gameProfiles)) {
        const validGames = new Set(['td', 'ra1', 'ts', 'ra2', 'yr', 'other']);
        state.gameProfiles = cfg.gameProfiles
            .filter((p) => p && typeof p.path === 'string' && p.path.trim().length > 0)
            .map((prof) => ({
                id: String(prof.id || _stateNextId('prof')),
                name: String(prof.name || 'Profile'),
                path: String(prof.path || ''),
                game: validGames.has(String(prof.game || '').toLowerCase()) ? String(prof.game).toLowerCase() : 'other',
                isMod: !!prof.isMod,
                source: prof.source === 'detected' ? 'detected' : 'custom',
                favorite: !!prof.favorite
            }));
    }

    if (Array.isArray(cfg.favoritePalettes)) {
        state.favoritePalettes = cfg.favoritePalettes
            .map(_stateCleanFavoritePalette)
            .filter(Boolean);
    }

    if (applySession && cfg.session && typeof cfg.session === 'object') {
        const loadedTabs = Array.isArray(cfg.session.tabs)
            ? cfg.session.tabs.map(_stateCleanSavedTabSession).filter(Boolean)
            : [];
        const loadedExtraWindows = Array.isArray(cfg.session.extraWindows)
            ? cfg.session.extraWindows.map(_stateCleanSavedWindowSession).filter(Boolean).slice(0, 12)
            : [];
        const rawIdx = Number(cfg.session.activeTabIndex);
        const activeTabIndex = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < loadedTabs.length
            ? rawIdx
            : 0;
        state.session = {
            activeTabIndex,
            tabs: loadedTabs,
            extraWindows: loadedExtraWindows
        };
    }

    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.classList.toggle('no-splash', state.prefs.showSplash === false);
    }

    return { languageChanged: state.prefs.language !== prevLanguage };
}

export async function loadPersistedState() {
    if (!isNativeApp()) return state;
    try {
        const cfg = await api.loadAppConfig();
        if (cfg && typeof cfg === 'object') {
            _stateApplyConfigObject(cfg, { applySession: true });
        }
    } catch (err) {
        console.warn('[state] Failed to load Advanced-MIX-Editor.ini:', err);
    }

    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.classList.toggle('no-splash', state.prefs.showSplash === false);
    }

    return state;
}

export function applyExternalConfigUpdate(cfg) {
    if (!cfg || typeof cfg !== 'object') {
        return { applied: false, languageChanged: false };
    }
    const rev = Number(cfg.revision);
    if (Number.isFinite(rev) && rev > 0 && rev <= _stateConfigRevision) {
        return { applied: false, languageChanged: false };
    }
    const res = _stateApplyConfigObject(cfg, { applySession: false });
    return { applied: true, languageChanged: !!res.languageChanged };
}

let _stateLastSavedSig = null;

function _stateComputePayloadSig(payload) {
    if (!payload || typeof payload !== 'object') return '';
    try {
        const clone = Object.assign({}, payload);
        delete clone.revision;
        return JSON.stringify(clone);
    } catch (_) {
        return '';
    }
}

function _stateRunSerializedSave(forceSend = false) {
    if (_stateSaveInFlight) {
        _stateSaveQueued = true;
        return new Promise((resolve) => {
            _stateSaveQueuedResolvers.push(resolve);
        });
    }

    const run = async () => {
        try {
            let keepGoing = true;
            let forceThisPass = Boolean(forceSend);
            while (keepGoing) {
                _stateSaveQueued = false;
                const batchResolvers = _stateSaveQueuedResolvers;
                _stateSaveQueuedResolvers = [];

                const payload = _stateBuildConfigPayload();
                const sig = _stateComputePayloadSig(payload);
                const shouldSkip = !forceThisPass && sig && _stateLastSavedSig === sig;
                forceThisPass = false;

                if (!shouldSkip) {
                    try {
                        const savedCfg = await api.saveAppConfig(payload);
                        if (sig) _stateLastSavedSig = sig;
                        if (savedCfg && typeof savedCfg === 'object') {
                            const nextRev = Number(savedCfg.revision);
                            if (Number.isFinite(nextRev) && nextRev > _stateConfigRevision) {
                                _stateConfigRevision = Math.floor(nextRev);
                            }
                            if (savedCfg.staleMerged && !_stateSaveQueued) {
                                const res = _stateApplyConfigObject(savedCfg, { applySession: false });
                                if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                                    window.dispatchEvent(new CustomEvent('ame:external-config-applied', { detail: res }));
                                }
                            }
                        }
                    } catch (err) {
                        console.warn('[state] Failed to save Advanced-MIX-Editor.ini:', err);
                    }
                }

                for (let i = 0; i < batchResolvers.length; i++) {
                    batchResolvers[i]();
                }
                keepGoing = _stateSaveQueued;
            }
        } finally {
            _stateSaveInFlight = null;
        }
    };

    _stateSaveInFlight = run();
    return _stateSaveInFlight;
}

export function savePersistedState(immediate = false) {
    if (!isNativeApp()) return Promise.resolve();
    if (typeof document !== 'undefined' && document.body && document.body.classList.contains('ame-pip-host')) {
        return Promise.resolve();
    }

    const flush = (forceSend = false) => {
        _stateSaveTimer = null;
        return _stateRunSerializedSave(forceSend);
    };

    if (_stateSaveTimer) {
        clearTimeout(_stateSaveTimer);
        _stateSaveTimer = null;
    }

    if (immediate) {
        return flush(true);
    }
    _stateSaveTimer = setTimeout(() => flush(false), 1500);
    return Promise.resolve();
}

const _STATE_DIALOG_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const _STATE_SHORTCUT_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;

function _stateSanitizeShortcuts(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const keys = Object.keys(raw).sort();
    let count = 0;
    for (let i = 0; i < keys.length && count < 256; i++) {
        const k = String(keys[i] || '').trim();
        if (!_STATE_SHORTCUT_KEY_RE.test(k)) continue;
        const v = String(raw[keys[i]] ?? '').replace(/[\x00-\x1F\x7F]+/g, '').trim().slice(0, 64);
        out[k] = v;
        count++;
    }
    return out;
}

function _stateSanitizeRememberedDest(raw) {
    const loc = _stateCleanSavedLocation(raw);
    if (!loc || loc.kind === 'bag') return null;
    return loc;
}

function _stateSanitizeDialogPrefs(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const keys = Object.keys(raw).sort();
    let count = 0;
    for (let i = 0; i < keys.length && count < 256; i++) {
        const k = String(keys[i] || '').trim();
        if (!_STATE_DIALOG_KEY_RE.test(k)) continue;
        const v = String(raw[keys[i]] ?? '').replace(/[\r\n]+/g, ' ').slice(0, 512);
        out[k] = v;
        count++;
    }
    return out;
}

export function getDialogPref(group, defaults = {}) {
    const base = (defaults && typeof defaults === 'object' && !Array.isArray(defaults)) ? { ...defaults } : {};
    const prefix = `${String(group || '').trim()}.`;
    if (prefix === '.') return base;
    const store = (state.prefs && state.prefs.dialogPrefs && typeof state.prefs.dialogPrefs === 'object')
        ? state.prefs.dialogPrefs
        : {};
    const keys = Object.keys(base);
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const fullKey = `${prefix}${k}`;
        if (!Object.prototype.hasOwnProperty.call(store, fullKey)) continue;
        const raw = store[fullKey];
        const defVal = base[k];
        if (typeof defVal === 'boolean') {
            base[k] = raw === 'true' || raw === '1';
        } else if (typeof defVal === 'number') {
            const n = Number(raw);
            if (Number.isFinite(n)) base[k] = n;
        } else if (defVal === null) {
            base[k] = raw === '' || raw === 'null' ? null : raw;
        } else {
            base[k] = String(raw);
        }
    }
    return base;
}

export function saveDialogPref(group, patch) {
    const grp = String(group || '').trim();
    if (!grp || !patch || typeof patch !== 'object') return;
    if (!state.prefs.dialogPrefs || typeof state.prefs.dialogPrefs !== 'object') {
        state.prefs.dialogPrefs = {};
    }
    const store = state.prefs.dialogPrefs;
    let changed = false;
    const keys = Object.keys(patch);
    for (let i = 0; i < keys.length; i++) {
        const k = String(keys[i] || '').trim();
        const fullKey = `${grp}.${k}`;
        if (!_STATE_DIALOG_KEY_RE.test(fullKey)) continue;
        const rawVal = patch[keys[i]];
        const strVal = (rawVal === null || rawVal === undefined)
            ? ''
            : String(rawVal).replace(/[\r\n]+/g, ' ').slice(0, 512);
        if (store[fullKey] !== strVal) {
            if (!Object.prototype.hasOwnProperty.call(store, fullKey) && Object.keys(store).length >= 256) {
                continue;
            }
            store[fullKey] = strVal;
            changed = true;
        }
    }
    if (changed) {
        savePersistedState();
    }
}

export function getRememberedDestLocation(fallbackLoc = null) {
    const saved = _stateSanitizeRememberedDest(state.prefs ? state.prefs.lastDestLocation : null);
    if (saved) return cloneLocation(saved);
    return cloneLocation(fallbackLoc);
}

export function rememberDestLocation(loc) {
    const clean = _stateSanitizeRememberedDest(loc);
    if (!clean) return;
    if (locationsEqual(state.prefs.lastDestLocation, clean)) return;
    state.prefs.lastDestLocation = clean;
    savePersistedState();
}

const _STATE_VIEWER_PAL_TYPES = new Set(['shp', 'tmp', 'vxl', 'image']);
const _stateViewerExplicitSeq = { shp: 0, tmp: 0, vxl: 0, image: 0 };
const _stateViewerPalHydrated = new Set();

function _stateNormalizeViewerPalType(viewerType) {
    const key = String(viewerType || '').trim().toLowerCase();
    return _STATE_VIEWER_PAL_TYPES.has(key) ? key : '';
}

export function paletteTargetKey(target) {
    if (!target || typeof target !== 'object') return '';
    if (target.kind === 'builtinPalette') {
        const id = String(target.id || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        return id ? `builtin:${id}` : '';
    }
    if (target.kind === 'mixEntry') {
        const root = normalizePathKey(target.rootPath);
        if (!root) return '';
        const chain = Array.isArray(target.nestedChain)
            ? target.nestedChain.map((s) => `${Number(s && s.id) >>> 0}`).join('/')
            : '';
        return `mix:${root}::${chain}#${Number(target.entryId) >>> 0}`;
    }
    if (target.kind === 'bagEntry') {
        const pKey = target.parent ? locationKey(target.parent) : '';
        const bag = String(target.bagName || '').trim().toLowerCase();
        const ent = String(target.entryName || '').trim().toLowerCase();
        return (bag && ent) ? `bag:${pKey}::${bag}#${ent}` : '';
    }
    if (target.kind === 'disk' && target.path) {
        const p = normalizePathKey(target.path);
        return p ? `disk:${p}` : '';
    }
    return '';
}

function _stateCompactPaletteDescriptor(palSource) {
    if (!palSource || typeof palSource !== 'object') return null;
    const target = _stateCloneMediaTarget(palSource.target);
    if (!target || !paletteTargetKey(target)) return null;
    const fallbackName = target.kind === 'builtinPalette'
        ? String(target.id || '').split('/').pop()
        : ((target.kind === 'mixEntry' || target.kind === 'bagEntry')
            ? target.entryName
            : String(target.path || '').split(/[\\/]/).pop());
    const name = String(palSource.name || palSource.alias || fallbackName || 'palette.pal').trim() || 'palette.pal';
    const kind = String(
        palSource.originKind || palSource.kind || (target.kind === 'builtinPalette' ? 'builtin' : (target.kind === 'disk' ? 'external' : 'currentMix'))
    ).trim();
    return { name, kind, target };
}

function _stateReconstructPaletteSource(desc) {
    const compact = _stateCompactPaletteDescriptor(desc);
    if (!compact) return null;
    const key = paletteTargetKey(compact.target);
    let fullPathTooltip = compact.name;
    if (compact.target.kind === 'disk') {
        fullPathTooltip = compact.target.path;
    } else if (compact.target.kind === 'mixEntry') {
        fullPathTooltip = [
            compact.target.rootPath,
            ...(Array.isArray(compact.target.nestedChain) ? compact.target.nestedChain.map((s) => s && s.name).filter(Boolean) : []),
            compact.target.entryName
        ].filter(Boolean).join(' › ');
    } else if (compact.target.kind === 'builtinPalette') {
        fullPathTooltip = compact.target.id;
    }
    let gameTag = null;
    if (compact.target.kind === 'builtinPalette') {
        const slash = compact.target.id.indexOf('/');
        if (slash > 0) gameTag = compact.target.id.slice(0, slash).toUpperCase();
    }
    return {
        id: key,
        name: compact.name,
        kind: compact.kind,
        originKind: compact.kind,
        originLabel: '',
        fullPathTooltip,
        target: compact.target,
        previewStrip: [],
        gameTag
    };
}

export function rememberViewerPalette(viewerType, palSource) {
    const vt = _stateNormalizeViewerPalType(viewerType);
    if (!vt || !palSource || typeof palSource !== 'object') return null;
    const compact = _stateCompactPaletteDescriptor(palSource);
    if (!compact) return null;
    if (!state.lastViewerPalettes || typeof state.lastViewerPalettes !== 'object') {
        state.lastViewerPalettes = {};
    }
    state.lastViewerPalettes[vt] = palSource;
    _stateViewerPalHydrated.add(vt);
    _stateViewerExplicitSeq[vt] = Number(state.explicitPaletteSeq) || 0;
    state.activePalette = palSource;
    try {
        const serialized = JSON.stringify(compact);
        if (serialized.length <= 500) {
            saveDialogPref('lastPal', { [vt]: serialized });
        }
    } catch (_) {}
    return palSource;
}

export function clearRememberedViewerPalette(viewerType) {
    const vt = _stateNormalizeViewerPalType(viewerType);
    if (!vt) return;
    if (state.lastViewerPalettes && typeof state.lastViewerPalettes === 'object') {
        delete state.lastViewerPalettes[vt];
    }
    _stateViewerPalHydrated.add(vt);
    _stateViewerExplicitSeq[vt] = Number(state.explicitPaletteSeq) || 0;
    saveDialogPref('lastPal', { [vt]: '' });
}

export function getRememberedViewerPalette(viewerType, discoveredPalettes = []) {
    const vt = _stateNormalizeViewerPalType(viewerType);
    if (!vt) return null;
    if (!state.lastViewerPalettes || typeof state.lastViewerPalettes !== 'object') {
        state.lastViewerPalettes = {};
    }
    if (!_stateViewerPalHydrated.has(vt)) {
        _stateViewerPalHydrated.add(vt);
        if (!state.lastViewerPalettes[vt]) {
            const pref = getDialogPref('lastPal', { [vt]: '' });
            const raw = typeof pref[vt] === 'string' ? pref[vt].trim() : '';
            if (raw) {
                try {
                    const parsed = JSON.parse(raw);
                    const reconstructed = _stateReconstructPaletteSource(parsed);
                    if (reconstructed) {
                        state.lastViewerPalettes[vt] = reconstructed;
                    }
                } catch (_) {}
            }
        }
    }
    const stored = state.lastViewerPalettes[vt] || null;
    if (!stored || !stored.target) return null;
    const wantKey = paletteTargetKey(stored.target);
    if (!wantKey) return null;
    if (Array.isArray(discoveredPalettes) && discoveredPalettes.length > 0) {
        const matched = discoveredPalettes.find((p) => p && p.target && paletteTargetKey(p.target) === wantKey);
        if (matched) return matched;
    }
    return stored;
}

export function setExplicitActivePalette(palSource) {
    if (!palSource || typeof palSource !== 'object' || !palSource.target) return null;
    if (!paletteTargetKey(palSource.target)) return null;
    state.activePalette = palSource;
    state.explicitPaletteSeq = (Number(state.explicitPaletteSeq) || 0) + 1;
    return palSource;
}

export function consumeExplicitActivePalette(viewerType, discoveredPalettes = []) {
    const vt = _stateNormalizeViewerPalType(viewerType);
    if (!vt) return null;
    const curSeq = Number(state.explicitPaletteSeq) || 0;
    if (curSeq <= (_stateViewerExplicitSeq[vt] || 0)) return null;
    const active = state.activePalette && state.activePalette.target ? state.activePalette : null;
    if (!active) return null;
    const wantKey = paletteTargetKey(active.target);
    if (!wantKey) return null;
    _stateViewerExplicitSeq[vt] = curSeq;
    let resolved = active;
    if (Array.isArray(discoveredPalettes) && discoveredPalettes.length > 0) {
        const matched = discoveredPalettes.find((p) => p && p.target && paletteTargetKey(p.target) === wantKey);
        if (matched) resolved = matched;
    }
    rememberViewerPalette(vt, resolved);
    return resolved;
}
