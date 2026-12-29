/**
 * Advanced MIX Editor — Dual Isometric Map Inspector (Preview | INI)
 * Registers 'map' (priority 22) on ViewerRegistry for TS / FS / RA2 / YR
 * .map, .mpr, .yrm, and .mmx maps with embedded [PreviewPack] decoding/injection,
 * HD isometric terrain rendering, batch preview export, and embedded INI editor.
 *
 * Multi-instance safe: all per-viewer state is stored in WeakMap<HTMLElement, ctx>
 * so docked Inspector and floating PiP windows remain strictly isolated.
 */

import { ICONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import {
    state,
    normalizePathKey,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    locationKey,
    getActiveTab,
    getPartnerPane,
    savePersistedState,
    getDialogPref,
    saveDialogPref
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    toggleInspectorDrawer,
    setDrawerMode,
    createZoomStepper,
    getDevicePixelRatio,
    snapElementToPixel,
    watchDevicePixelRatio
} from '../core/ui.js';
import {
    enqueueMapExportTask,
    enqueueMapInjectTask,
    getActiveTaskCount
} from '../core/task_manager.js';
import { findTasksPipWindow } from './pip_manager.js';
import {
    joinDiskPath,
    handleSwapLockedResult
} from '../explorer/operations.js';
import {
    reloadPane,
    renderInspectorSlot
} from '../explorer/pane.js';
import {
    _dlgMountDialog,
    _dlgRunModal,
    _dlgSplitStemExt,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from '../dialogs/dialog_base.js';
import {
    showExportMapImageDialog,
    showInjectMapPreviewDialog,
    showMapVfsDetailsDialog
} from '../dialogs/map_dialogs.js';
import { saveActiveTextViewer, openActiveTextDiff } from './text_hex_viewer.js';
import { registerViewer, findViewerById } from './registry.js';

/* ==========================================================================
   CONSTANTS & MULTI-INSTANCE STATE
   ========================================================================== */

const _MAPV_EXTENSIONS = new Set(['map', 'mpr', 'yrm', 'mmx']);
const _MAPV_RENDER_MODES = Object.freeze([
    { id: 'embedded', labelKey: 'mapv_mode_embedded', tipKey: 'tt_mapv_mode_embedded' },
    { id: 'terrain', labelKey: 'mapv_mode_terrain', tipKey: 'tt_mapv_mode_terrain' }
]);
const _MAPV_VALID_MODES = new Set(['embedded', 'terrain']);
const _MAPV_ENGINES = Object.freeze(['auto', 'ts', 'fs', 'ra2', 'yr']);
const _MAPV_RESOLUTIONS = Object.freeze([1024, 2048, 4096, 8192, 0]);
const _MAPV_ZOOM_MIN_PCT = 25;
const _MAPV_ZOOM_MAX_PCT = 800;
const _MAPV_ZOOM_STEP_PCT = 25;
const _MAPV_BG_MODES = Object.freeze(['black', 'dark', 'checker', 'blue', 'magenta']);
const _MAPV_BROWSE_VALUE = '__browse__';
const _MAPV_RECENT_INI_TTL_MS = 5000;

const _mapvInstances = new WeakMap();
let _mapvDockedMountEl = null;
const _mapvPendingRebind = new Map();
const _mapvRecentIniTab = new Map();
let _mapvSeqCounter = 0;
let _mapvTextDecoder = null;

/* ==========================================================================
   PURE HELPERS: DETECTION, TARGETS, PREFS & WIRE DECODER
   ========================================================================== */

function _mapvExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _mapvIsMapEntry(entry, pane) {
    if (!entry || entry.isDir || entry.isMix) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const ft = String(entry.fileType || '').toUpperCase();
    if (ft === 'MAP') return true;
    return _MAPV_EXTENSIONS.has(_mapvExtNoDot(entry.name));
}

function _mapvBuildTarget(pane, entry) {
    if (!pane || !pane.location || !entry) return null;
    if (isBagLocation(pane.location)) {
        return {
            kind: 'bagEntry',
            parent: cloneLocation(pane.location.parent),
            bagName: String(pane.location.bagName || ''),
            idxName: String(pane.location.idxName || ''),
            entryName: String(entry.name || '')
        };
    }
    if (isMixLocation(pane.location)) {
        const chain = Array.isArray(pane.location.nestedChain)
            ? pane.location.nestedChain.map((s) => ({
                id: Number(s.id) >>> 0,
                name: String(s.name || '')
            }))
            : [];
        return {
            kind: 'mixEntry',
            rootPath: String(pane.location.rootPath || ''),
            nestedChain: chain,
            entryId: Number(entry.id) >>> 0,
            entryName: String(entry.name || '')
        };
    }
    return {
        kind: 'disk',
        path: joinDiskPath(pane.location.path, entry.name)
    };
}

function _mapvLooseKey(loc, fileName) {
    if (!loc) return '';
    return `${locationKey(loc)}::${normalizePathKey(String(fileName || ''))}`;
}

function _mapvRememberRecentIniTab(ctx) {
    if (!ctx || !ctx.destLocation) return;
    const key = _mapvLooseKey(ctx.destLocation, ctx.fileName);
    if (!key) return;
    _mapvRecentIniTab.set(key, Date.now() + _MAPV_RECENT_INI_TTL_MS);
}

function _mapvConsumeRecentIniTab(looseKey) {
    if (!looseKey || !_mapvRecentIniTab.has(looseKey)) return false;
    const expiresAt = _mapvRecentIniTab.get(looseKey);
    _mapvRecentIniTab.delete(looseKey);
    return Date.now() <= expiresAt;
}

function _mapvFormatCount(n) {
    const locale = getCurrentLanguage() || 'en';
    return (Number(n) || 0).toLocaleString(locale);
}

function _mapvReadPrefs() {
    const p = (state && state.prefs) || {};
    const defaultTab = p.mapDefaultTab === 'ini' ? 'ini' : 'preview';
    const rawMode = String(p.mapPreviewMode || 'auto').toLowerCase();
    const mappedMode = (rawMode === 'minimap' || rawMode === 'hd_terrain') ? 'terrain' : rawMode;
    const previewMode = (mappedMode === 'auto' || _MAPV_VALID_MODES.has(mappedMode)) ? mappedMode : 'auto';
    const cropMode = p.mapCropMode === 'full' ? 'full' : 'local';
    const bgMode = _MAPV_BG_MODES.includes(p.mapBgMode) ? p.mapBgMode : 'black';
    const dimPref = getDialogPref('mapPreview', { maxWidth: 0, maxHeight: 0 });
    const maxWidth = Math.max(0, Math.min(16384, Math.round(Number(dimPref.maxWidth) || 0)));
    const maxHeight = Math.max(0, Math.min(16384, Math.round(Number(dimPref.maxHeight) || 0)));
    return {
        defaultTab,
        previewMode,
        cropMode,
        maxWidth,
        maxHeight,
        showMarkers: p.mapShowMarkers !== false,
        showLighting: p.mapShowLighting !== false,
        showOverlays: p.mapShowOverlays !== false,
        showSmudges: p.mapShowSmudges !== false,
        showObjects: p.mapShowObjects !== false,
        showShadows: p.mapShowShadows !== false,
        showAlphaLights: p.mapShowAlphaLights !== false,
        bgMode
    };
}

function _mapvPersistPrefs(ctx, { saveTab = false, saveMode = false } = {}) {
    if (!state || !state.prefs || !ctx) return;
    if (saveTab) {
        state.prefs.mapDefaultTab = ctx.activeTab === 'ini' ? 'ini' : 'preview';
    }
    if (saveMode && _MAPV_VALID_MODES.has(ctx.renderMode)) {
        state.prefs.mapPreviewMode = ctx.renderMode;
    }
    state.prefs.mapCropMode = ctx.cropMode === 'full' ? 'full' : 'local';
    state.prefs.mapShowMarkers = Boolean(ctx.showMarkers);
    state.prefs.mapShowLighting = Boolean(ctx.showLighting);
    state.prefs.mapShowOverlays = Boolean(ctx.showOverlays);
    state.prefs.mapShowSmudges = Boolean(ctx.showSmudges);
    state.prefs.mapShowObjects = Boolean(ctx.showObjects);
    state.prefs.mapShowShadows = Boolean(ctx.showShadows);
    state.prefs.mapShowAlphaLights = Boolean(ctx.showAlphaLights);
    state.prefs.mapBgMode = _MAPV_BG_MODES.includes(ctx.bgMode) ? ctx.bgMode : 'black';
    savePersistedState();
}

function _mapvUnpackPreviewBinary(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 12) {
        return { width: 0, height: 0, stats: null, rgba: new Uint8ClampedArray(0) };
    }
    const dv = new DataView(buffer);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const metaLen = dv.getUint32(8, true);
    const headerEnd = 12 + metaLen;
    if (headerEnd > buffer.byteLength) {
        return { width: 0, height: 0, stats: null, rgba: new Uint8ClampedArray(0) };
    }
    let stats = null;
    if (metaLen > 0) {
        try {
            if (!_mapvTextDecoder) {
                _mapvTextDecoder = new TextDecoder('utf-8');
            }
            const jsonStr = _mapvTextDecoder.decode(new Uint8Array(buffer, 12, metaLen));
            stats = JSON.parse(jsonStr);
        } catch (_) {
            stats = null;
        }
    }
    const rgbaLen = width * height * 4;
    if (width === 0 || height === 0 || headerEnd + rgbaLen > buffer.byteLength) {
        return { width: 0, height: 0, stats, rgba: new Uint8ClampedArray(0) };
    }
    return {
        width,
        height,
        stats,
        rgba: new Uint8ClampedArray(buffer, headerEnd, rgbaLen)
    };
}

function _mapvFormatEngine(code) {
    const c = String(code || '').trim().toLowerCase();
    if (c === 'ts') return 'TS';
    if (c === 'fs') return 'TS:FS';
    if (c === 'ra2') return 'RA2';
    if (c === 'yr') return 'YR';
    if (c === 'auto') return t('mapv_opt_auto');
    return '?';
}

function _mapvComputeAspect(info, cropMode) {
    if (!info) return 2.0;
    const rect = (cropMode === 'full' ? info.fullSize : info.localSize) || info.fullSize || info.localSize;
    const w = Number(rect && rect.width || 0);
    const h = Number(rect && rect.height || 0);
    if (w > 0 && h > 0) {
        return Math.max(0.25, Math.min(4.0, (w * 2) / Math.max(1, h)));
    }
    if (info.hasEmbeddedPreview && info.embeddedPreviewWidth > 0 && info.embeddedPreviewHeight > 0) {
        return info.embeddedPreviewWidth / info.embeddedPreviewHeight;
    }
    return 2.0;
}

function _mapvResolveInitialMode(prefMode, info) {
    if (!info || !info.isValidIsoMap) {
        return info && info.hasEmbeddedPreview ? 'embedded' : 'terrain';
    }
    if (prefMode === 'embedded') {
        return info.hasEmbeddedPreview ? 'embedded' : 'terrain';
    }
    if (prefMode === 'terrain') {
        return 'terrain';
    }
    return info.hasEmbeddedPreview ? 'embedded' : 'terrain';
}

function _mapvOpenInspectorForEntry(pane) {
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        toggleInspectorDrawer(true);
        return true;
    }
    renderInspectorSlot(pane);
    return true;
}

function _mapvFindExpectedGeneration(destLocation, fallbackPane) {
    if (!destLocation || !isMixLocation(destLocation)) return null;
    const activeTab = getActiveTab();
    const tabsToScan = [];
    if (activeTab) tabsToScan.push(activeTab);
    if (Array.isArray(state.tabs)) {
        for (let i = 0; i < state.tabs.length; i++) {
            if (state.tabs[i] && state.tabs[i] !== activeTab) {
                tabsToScan.push(state.tabs[i]);
            }
        }
    }
    for (let tIdx = 0; tIdx < tabsToScan.length; tIdx++) {
        const tab = tabsToScan[tIdx];
        if (!tab || tab.kind !== 'explorer') continue;
        const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
        for (let i = 0; i < panes.length; i++) {
            if (locationsEqual(panes[i].location, destLocation)) {
                return panes[i].generation ?? null;
            }
        }
    }
    if (fallbackPane && !fallbackPane.isPipSnapshot && locationsEqual(fallbackPane.location, destLocation)) {
        return fallbackPane.generation ?? null;
    }
    return null;
}

async function _mapvHandleSwapLocked(res, pane) {
    const tr = res && (res.transferResult || (res.saveResult && res.saveResult.transferResult));
    if (tr && tr.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(tr, pane);
        if (!recovered || recovered.status === 'cancelled') return 'cancelled';
        if (recovered.status === 'savedCopy') return 'savedCopy';
        return recovered.status === 'ok' ? 'ok' : 'cancelled';
    }
    return 'ok';
}

function _mapvGetPartnerPaneFor(pane) {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer' || !tab.splitEnabled) return null;
    if (pane && (tab.leftPane === pane || pane.id === (tab.leftPane && tab.leftPane.id))) {
        return tab.rightPane || null;
    }
    if (pane && (tab.rightPane === pane || pane.id === (tab.rightPane && tab.rightPane.id))) {
        return tab.leftPane || null;
    }
    return getPartnerPane(tab);
}

async function _mapvReloadMatchingPanes(destLocation, selectName = null) {
    if (!destLocation) return;
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer') return;
    const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
    for (let i = 0; i < panes.length; i++) {
        if (locationsEqual(panes[i].location, destLocation)) {
            await reloadPane(panes[i], { selectName });
        }
    }
}

function _mapvReleaseUnboundSession(ctx) {
    if (!ctx || !ctx.isDocked || ctx.disposed) return;
    const stillMounted = Boolean(
        ctx.mountEl && _mapvInstances.get(ctx.mountEl) === ctx && ctx.inlineSurface
    );
    if (!stillMounted && ctx.sessionId) {
        const sid = ctx.sessionId;
        ctx.sessionId = null;
        ctx.disposed = true;
        if (api && typeof api.closeMapSession === 'function') {
            api.closeMapSession({ sessionId: sid }).catch(() => {});
        }
    }
}

function _mapvCollectProfiles(info) {
    const out = [];
    const seen = new Set();
    const sources = [];
    if (info && Array.isArray(info.availableProfiles)) sources.push(info.availableProfiles);
    if (state && Array.isArray(state.gameProfiles)) sources.push(state.gameProfiles);
    for (let s = 0; s < sources.length; s++) {
        const list = sources[s];
        for (let i = 0; i < list.length; i++) {
            const p = list[i];
            if (!p || !p.id || seen.has(p.id)) continue;
            seen.add(p.id);
            out.push({
                id: String(p.id),
                name: String(p.name || p.id),
                game: String(p.game || '').toUpperCase(),
                path: String(p.path || ''),
                isMod: Boolean(p.isMod)
            });
        }
    }
    return out;
}

function _mapvBuildRenderRequest(ctx, overrides = {}) {
    const rawMaxW = overrides.maxWidth !== undefined ? overrides.maxWidth : ctx.maxWidth;
    const rawMaxH = overrides.maxHeight !== undefined ? overrides.maxHeight : ctx.maxHeight;
    const numMaxW = Number(rawMaxW);
    const numMaxH = Number(rawMaxH);
    const maxWidth = (rawMaxW !== null && rawMaxW !== undefined && Number.isFinite(numMaxW) && numMaxW > 0)
        ? Math.round(numMaxW)
        : null;
    const maxHeight = (rawMaxH !== null && rawMaxH !== undefined && Number.isFinite(numMaxH) && numMaxH > 0)
        ? Math.round(numMaxH)
        : null;
    return {
        mode: overrides.mode || ctx.renderMode,
        engine: ctx.engineOverride || 'auto',
        profileId: ctx.customGameDir ? null : (ctx.profileId || null),
        customGameDir: ctx.customGameDir || null,
        cropMode: overrides.cropMode || ctx.cropMode,
        maxDimension: overrides.maxDimension !== undefined ? Number(overrides.maxDimension) : Number(ctx.maxDimension),
        maxWidth,
        maxHeight,
        showMarkers: overrides.showMarkers !== undefined ? Boolean(overrides.showMarkers) : Boolean(ctx.showMarkers),
        showLighting: overrides.showLighting !== undefined ? Boolean(overrides.showLighting) : Boolean(ctx.showLighting),
        ionLighting: overrides.ionLighting !== undefined ? Boolean(overrides.ionLighting) : Boolean(ctx.ionLighting),
        showOverlays: overrides.showOverlays !== undefined ? Boolean(overrides.showOverlays) : Boolean(ctx.showOverlays),
        showOre: overrides.showOre !== undefined ? Boolean(overrides.showOre) : Boolean(ctx.showOre),
        showSmudges: overrides.showSmudges !== undefined ? Boolean(overrides.showSmudges) : Boolean(ctx.showSmudges),
        showGrid: overrides.showGrid !== undefined ? Boolean(overrides.showGrid) : Boolean(ctx.showGrid),
        showLocalBorder: overrides.showLocalBorder !== undefined ? Boolean(overrides.showLocalBorder) : Boolean(ctx.showLocalBorder),
        drawBridges: overrides.drawBridges !== undefined ? Boolean(overrides.drawBridges) : Boolean(ctx.drawBridges),
        showObjects: overrides.showObjects !== undefined ? Boolean(overrides.showObjects) : Boolean(ctx.showObjects),
        showBuildings: overrides.showBuildings !== undefined ? Boolean(overrides.showBuildings) : Boolean(ctx.showBuildings),
        showTerrainObjects: overrides.showTerrainObjects !== undefined ? Boolean(overrides.showTerrainObjects) : Boolean(ctx.showTerrainObjects),
        showInfantry: overrides.showInfantry !== undefined ? Boolean(overrides.showInfantry) : Boolean(ctx.showInfantry),
        showUnits: overrides.showUnits !== undefined ? Boolean(overrides.showUnits) : Boolean(ctx.showUnits),
        showAircraft: overrides.showAircraft !== undefined ? Boolean(overrides.showAircraft) : Boolean(ctx.showAircraft),
        showShadows: overrides.showShadows !== undefined ? Boolean(overrides.showShadows) : Boolean(ctx.showShadows),
        showAlphaLights: overrides.showAlphaLights !== undefined ? Boolean(overrides.showAlphaLights) : Boolean(ctx.showAlphaLights),
        preferBuiltinPalette: Boolean(overrides.preferBuiltinPalette)
    };
}

function _mapvAllSurfaces(ctx) {
    return (ctx && ctx.inlineSurface) ? [ctx.inlineSurface] : [];
}

/* ==========================================================================
   INSTANCE LIFECYCLE & PUBLIC EXPORTS
   ========================================================================== */

function _mapvDisposeIniEditor(ctx) {
    if (!ctx) return;
    if (typeof ctx.iniIntentCleanup === 'function') {
        try {
            ctx.iniIntentCleanup();
        } catch (_) {}
        ctx.iniIntentCleanup = null;
    }
    if (typeof ctx.iniCleanup === 'function') {
        const fn = ctx.iniCleanup;
        ctx.iniCleanup = null;
        try {
            fn();
        } catch (_) {}
    }
    ctx.iniMounted = false;
    ctx.iniHostEl = null;
    ctx.iniDirtyCheck = null;
    ctx.iniSaveIntent = false;
    _mapvSetIniDirty(ctx, false);
}

function _mapvSetIniDirty(ctx, nextDirty) {
    if (!ctx) return;
    const val = Boolean(nextDirty);
    const prev = Boolean(ctx.iniDirty);
    if (prev && !val && ctx.iniMounted && ctx.iniSaveIntent) {
        ctx.iniSavedSincePreview = true;
        if (ctx.isDocked && ctx.activeTab === 'ini') {
            _mapvRememberRecentIniTab(ctx);
        }
    }
    if (prev !== val) {
        ctx.iniSaveIntent = false;
    }
    if (prev === val) return;
    ctx.iniDirty = val;
    if (typeof ctx.onDirtyChange === 'function') {
        try {
            ctx.onDirtyChange(val);
        } catch (_) {}
    }
    if (ctx.inlineSurface && ctx.inlineSurface.dom) {
        const d = ctx.inlineSurface.dom;
        if (d.iniDirtyDot) d.iniDirtyDot.hidden = !val;
        if (d.diffPill) {
            d.diffPill.hidden = !val;
            d.diffPill.disabled = !val;
        }
    }
}

function _mapvDisposeSurface(surface) {
    if (!surface) return;
    if (typeof surface.unsubDpr === 'function') {
        try {
            surface.unsubDpr();
        } catch (_) {}
        surface.unsubDpr = null;
    }
    if (surface.resizeObserver) {
        try {
            surface.resizeObserver.disconnect();
        } catch (_) {}
        surface.resizeObserver = null;
    }
    if (typeof surface.cancelPan === 'function') {
        try {
            surface.cancelPan();
        } catch (_) {}
        surface.cancelPan = null;
    }
}

export function cleanupMapInspector(mountEl = null) {
    const targetEl = mountEl || _mapvDockedMountEl;
    if (!targetEl) return;
    const ctx = _mapvInstances.get(targetEl);
    if (ctx) {
        if (ctx.maxDimTimer) {
            clearTimeout(ctx.maxDimTimer);
            ctx.maxDimTimer = null;
        }
        if (ctx.pipKeyHost && ctx.pipKeyHandler) {
            ctx.pipKeyHost.removeEventListener('keydown', ctx.pipKeyHandler);
            ctx.pipKeyHost = null;
            ctx.pipKeyHandler = null;
        }
        _mapvDisposeIniEditor(ctx);
        _mapvDisposeSurface(ctx.inlineSurface);
        ctx.inlineSurface = null;

        if (!ctx.rebindInProgress) {
            ctx.seq = -1;
            ctx.disposed = true;
            if (ctx.sessionId) {
                const sid = ctx.sessionId;
                ctx.sessionId = null;
                if (typeof ctx.onSessionId === 'function') {
                    try {
                        ctx.onSessionId('map', null);
                    } catch (_) {}
                }
                if (api && typeof api.closeMapSession === 'function') {
                    api.closeMapSession({ sessionId: sid }).catch(() => {});
                }
            }
        }
        _mapvInstances.delete(targetEl);
    }
    if (targetEl === _mapvDockedMountEl) {
        _mapvDockedMountEl = null;
    }
}

export function isActiveMapViewer(mountEl = null) {
    if (!mountEl) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) return false;
    }
    const el = mountEl || _mapvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _mapvInstances.get(el);
    return Boolean(ctx && !ctx.disposed && ctx.loaded);
}

export async function saveActiveMapViewer(mountEl = null) {
    const el = mountEl || _mapvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _mapvInstances.get(el);
    if (!ctx || ctx.disposed || !ctx.loaded) return false;
    if (ctx.activeTab !== 'ini' || !ctx.iniMounted || !ctx.iniHostEl) return false;
    ctx.iniSaveIntent = true;
    let ok = false;
    try {
        ok = await saveActiveTextViewer(ctx.iniHostEl);
    } finally {
        if (!ok) ctx.iniSaveIntent = false;
    }
    if (ok && !ctx.disposed && !ctx.iniDirty) {
        ctx.iniSavedSincePreview = true;
        ctx.iniSaveIntent = false;
    }
    return ok;
}

export function hasUnsavedMapChanges(mountEl = null) {
    const el = mountEl || _mapvDockedMountEl;
    if (!el) return false;
    const ctx = _mapvInstances.get(el);
    if (!ctx || ctx.disposed) return false;
    if (ctx.iniDirty) return true;
    if (typeof ctx.iniDirtyCheck === 'function') {
        try {
            return Boolean(ctx.iniDirtyCheck());
        } catch (_) {}
    }
    return false;
}

/* ==========================================================================
   VFS PROBING, RENDERING, EXPORT & PREVIEW INJECTION
   ========================================================================== */

async function _mapvProbeVfs(ctx, { silent = true } = {}) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return null;
    const reqId = ++ctx.probeSeq;
    ctx.probingVfs = true;
    _mapvRefreshAllChrome(ctx);
    try {
        const probe = await api.probeMapVfs({
            sessionId: ctx.sessionId,
            engine: ctx.engineOverride && ctx.engineOverride !== 'auto' ? ctx.engineOverride : null,
            profileId: ctx.customGameDir ? null : (ctx.profileId || null),
            customGameDir: ctx.customGameDir || null
        });
        if (ctx.disposed || reqId !== ctx.probeSeq) return null;
        ctx.vfsProbe = probe || null;
        return ctx.vfsProbe;
    } catch (err) {
        if (ctx.disposed || reqId !== ctx.probeSeq) return null;
        ctx.vfsProbe = null;
        if (!silent) {
            showNotification(err && err.message ? err.message : t('mapv_vfs_error'), 'error', 4000);
        }
        return null;
    } finally {
        if (!ctx.disposed && reqId === ctx.probeSeq) {
            ctx.probingVfs = false;
            _mapvRefreshAllChrome(ctx);
        }
    }
}

function _mapvComputeDisplaySize(surface, srcW, srcH, zoom) {
    if (srcW <= 0 || srcH <= 0) return { dw: 0, dh: 0, physW: 0, physH: 0, scale: 1 };
    const dpr = getDevicePixelRatio();
    if (zoom === 'fit') {
        const stage = surface && surface.dom && surface.dom.stage;
        const availPhysW = stage ? Math.max(64, Math.floor((stage.clientWidth - 20) * dpr)) : Math.round(320 * dpr);
        const availPhysH = stage ? Math.max(64, Math.floor((stage.clientHeight - 20) * dpr)) : Math.round(260 * dpr);
        const ratio = Math.min(availPhysW / srcW, availPhysH / srcH);
        const scale = Math.max(0.05, Math.min(_MAPV_ZOOM_MAX_PCT / 100, ratio));
        const physW = Math.max(1, Math.round(srcW * scale));
        const physH = Math.max(1, Math.round(srcH * scale));
        return {
            dw: physW / dpr,
            dh: physH / dpr,
            physW,
            physH,
            scale
        };
    }
    const factor = Number(zoom) || 1;
    const physW = Math.max(1, Math.round(srcW * factor));
    const physH = Math.max(1, Math.round(srcH * factor));
    return {
        dw: physW / dpr,
        dh: physH / dpr,
        physW,
        physH,
        scale: factor
    };
}

function _mapvBlitToSurface(surface, ctx) {
    if (!surface || !surface.dom || !surface.dom.canvas) return;
    const canvas = surface.dom.canvas;
    const stage = surface.dom.stage;
    const emptyEl = surface.dom.emptyEl;
    const srcW = ctx.previewWidth || 0;
    const srcH = ctx.previewHeight || 0;

    if (srcW <= 0 || srcH <= 0 || !ctx.previewCanvas) {
        canvas.hidden = true;
        surface.lastScale = 1;
        if (emptyEl) {
            emptyEl.hidden = Boolean(ctx.rendering);
            emptyEl.textContent = ctx.renderError || t('mapv_empty_preview');
        }
        if (stage) stage.classList.remove('is-pannable', 'is-zoomed');
        return;
    }

    canvas.hidden = false;
    if (emptyEl) emptyEl.hidden = true;

    if (canvas.width !== srcW || canvas.height !== srcH) {
        canvas.width = srcW;
        canvas.height = srcH;
    }
    const g = canvas.getContext('2d');
    if (g) {
        g.clearRect(0, 0, srcW, srcH);
        g.drawImage(ctx.previewCanvas, 0, 0);
    }

    const { dw, dh, physW, scale } = _mapvComputeDisplaySize(surface, srcW, srcH, ctx.zoom);
    surface.lastScale = scale;
    if (surface.zoomCtrl) {
        surface.zoomCtrl.setZoom(Math.round(scale * 100), ctx.zoom === 'fit');
    }
    canvas.style.width = `${dw}px`;
    canvas.style.height = `${dh}px`;
    canvas.classList.toggle('is-pixelated', Number(ctx.zoom) >= 1 || (ctx.renderMode === 'embedded' && physW >= srcW));

    if (stage) {
        const canPan = ctx.zoom !== 'fit' && (dw > stage.clientWidth - 8 || dh > stage.clientHeight - 8);
        stage.classList.toggle('is-zoomed', canPan);
        stage.classList.toggle('is-pannable', canPan);
    }
    snapElementToPixel(canvas);
    requestAnimationFrame(() => {
        if (!ctx.disposed && !canvas.hidden) snapElementToPixel(canvas);
    });
}

async function _mapvRenderPreview(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    if (ctx.renderMode === 'embedded' && ctx.info && !ctx.info.hasEmbeddedPreview) {
        ++ctx.renderSeq;
        ctx.rendering = false;
        ctx.previewWidth = 0;
        ctx.previewHeight = 0;
        ctx.renderStats = null;
        ctx.renderError = t('mapv_no_embedded_preview');
        _mapvRefreshAllLoading(ctx);
        _mapvRefreshAllChrome(ctx);
        _mapvAllSurfaces(ctx).forEach((s) => _mapvBlitToSurface(s, ctx));
        return;
    }
    if (!ctx.info || (!ctx.info.isValidIsoMap && ctx.renderMode !== 'embedded')) {
        ++ctx.renderSeq;
        ctx.rendering = false;
        ctx.previewWidth = 0;
        ctx.previewHeight = 0;
        ctx.renderStats = null;
        ctx.renderError = (ctx.info && ctx.info.parseWarning) || t('mapv_invalid_notice');
        _mapvRefreshAllLoading(ctx);
        _mapvRefreshAllChrome(ctx);
        _mapvAllSurfaces(ctx).forEach((s) => _mapvBlitToSurface(s, ctx));
        return;
    }

    const reqId = ++ctx.renderSeq;
    ctx.rendering = true;
    ctx.renderError = '';
    _mapvRefreshAllLoading(ctx);

    try {
        const request = _mapvBuildRenderRequest(ctx);
        const buf = await api.renderMapPreview({
            sessionId: ctx.sessionId,
            request
        });
        if (ctx.disposed || reqId !== ctx.renderSeq) return;
        const { width, height, stats, rgba } = _mapvUnpackPreviewBinary(buf);
        ctx.previewWidth = width;
        ctx.previewHeight = height;
        ctx.renderStats = stats;
        ctx.renderError = (width > 0 && height > 0) ? '' : t('mapv_empty_preview');

        if (width > 0 && height > 0) {
            if (!ctx.previewCanvas) {
                ctx.previewCanvas = document.createElement('canvas');
            }
            ctx.previewCanvas.width = width;
            ctx.previewCanvas.height = height;
            const og = ctx.previewCanvas.getContext('2d');
            if (og) {
                const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
                og.putImageData(imgData, 0, 0);
            }
        }
    } catch (err) {
        if (ctx.disposed || reqId !== ctx.renderSeq) return;
        ctx.previewWidth = 0;
        ctx.previewHeight = 0;
        ctx.renderStats = null;
        ctx.renderError = (err && err.message) ? err.message : t('mapv_render_error');
    } finally {
        if (!ctx.disposed && reqId === ctx.renderSeq) {
            ctx.rendering = false;
            _mapvRefreshAllLoading(ctx);
            _mapvRefreshAllChrome(ctx);
            _mapvAllSurfaces(ctx).forEach((s) => _mapvBlitToSurface(s, ctx));
        }
    }
}

async function _mapvReloadSessionOnly(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return null;
    const prevSid = ctx.sessionId;
    const fresh = await api.reloadMapSession({
        sessionId: prevSid,
        target: ctx.target
    });
    if (ctx.disposed) {
        if (fresh && fresh.sessionId && fresh.sessionId !== prevSid) {
            api.closeMapSession({ sessionId: fresh.sessionId }).catch(() => {});
        }
        return null;
    }
    if (fresh && fresh.sessionId && fresh.sessionId !== ctx.sessionId) {
        ctx.sessionId = fresh.sessionId;
        if (typeof ctx.onSessionId === 'function') {
            try {
                ctx.onSessionId('map', ctx.sessionId);
            } catch (_) {}
        }
    }
    ctx.info = fresh;
    ctx.profiles = _mapvCollectProfiles(fresh);
    if (ctx.renderMode === 'embedded' && fresh && !fresh.hasEmbeddedPreview) {
        ctx.renderMode = 'terrain';
    }
    ctx.iniSavedSincePreview = false;
    return fresh;
}

async function _mapvReloadSessionAndPreview(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    try {
        const fresh = await _mapvReloadSessionOnly(ctx);
        if (!fresh || ctx.disposed) return;
        _mapvRefreshAllChrome(ctx);
        await _mapvProbeVfs(ctx, { silent: true });
        if (!ctx.disposed) {
            await _mapvRenderPreview(ctx);
        }
    } catch (err) {
        if (!ctx.disposed) {
            showNotification(err && err.message ? err.message : t('mapv_reload_error'), 'error', 4200);
        }
    }
}

async function _mapvConfirmDirtyInjectDialog() {
    const dlg = _dlgMountDialog({
        title: t('mapv_inject_dirty_title'),
        bodyHtml: `<p class="dialog-hint" style="margin:0;line-height:1.5;">${escapeHtml(t('mapv_inject_dirty_msg'))}</p>`,
        footerHtml: `
            <button type="button" class="btn btn-sm" data-mapv-dirty-act="cancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-sm btn-danger" data-mapv-dirty-act="discard">${escapeHtml(t('mapv_inject_dirty_discard'))}</button>
            <button type="button" class="btn btn-sm btn-accent" data-mapv-dirty-act="save">${escapeHtml(t('mapv_inject_dirty_save'))}</button>
        `
    });
    const choice = await _dlgRunModal(dlg, 'cancel', (finish) => {
        dlg.querySelectorAll('[data-mapv-dirty-act]').forEach((btn) => {
            btn.addEventListener('click', () => finish(btn.getAttribute('data-mapv-dirty-act') || 'cancel'));
        });
    });
    return choice || 'cancel';
}

async function _mapvOpenVfsDetails(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId) return;
    let probe = ctx.vfsProbe;
    if (!probe) {
        probe = await _mapvProbeVfs(ctx, { silent: false });
    }
    if (!probe || ctx.disposed) return;
    await showMapVfsDetailsDialog({ probeResult: probe });
}

function _mapvHasLoadedVfs(ctx) {
    return Boolean(ctx && ctx.vfsProbe && Array.isArray(ctx.vfsProbe.loadedArchives) && ctx.vfsProbe.loadedArchives.length > 0);
}

function _mapvNormalizeDialogDest(dlgRes, fallbackLoc, fallbackName) {
    if (dlgRes && dlgRes.dest && dlgRes.dest.location) {
        const policy = String(dlgRes.conflictPolicy || '').toLowerCase();
        const overwrite = typeof dlgRes.dest.overwrite === 'boolean'
            ? dlgRes.dest.overwrite
            : policy === 'overwrite';
        return {
            location: cloneLocation(dlgRes.dest.location),
            fileName: String(dlgRes.dest.fileName || fallbackName || ''),
            overwrite
        };
    }
    const loc = (dlgRes && (dlgRes.destLocation || dlgRes.location)) || fallbackLoc;
    const name = (dlgRes && dlgRes.fileName) || fallbackName || '';
    const policy = String(dlgRes && dlgRes.conflictPolicy || '').toLowerCase();
    return {
        location: cloneLocation(loc),
        fileName: String(name),
        overwrite: typeof (dlgRes && dlgRes.overwrite) === 'boolean' ? dlgRes.overwrite : policy === 'overwrite'
    };
}

async function _mapvRunExportDialog(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId || ctx.busyAction) return;
    const partner = _mapvGetPartnerPaneFor(ctx.pane);
    const dlgRes = await showExportMapImageDialog({
        fileName: ctx.fileName,
        defaultDest: cloneLocation(ctx.destLocation),
        partnerLocation: partner && partner.location && !isBagLocation(partner.location)
            ? cloneLocation(partner.location)
            : null,
        defaultMode: ctx.renderMode,
        defaultCropMode: ctx.cropMode,
        defaultMaxDim: ctx.maxDimension,
        defaultMaxWidth: ctx.maxWidth,
        defaultMaxHeight: ctx.maxHeight,
        hasVfs: _mapvHasLoadedVfs(ctx),
        hasEmbeddedPreview: Boolean(ctx.info && ctx.info.hasEmbeddedPreview),
        defaultShowObjects: Boolean(ctx.showObjects),
        defaultShowShadows: Boolean(ctx.showShadows),
        defaultShowAlphaLights: Boolean(ctx.showAlphaLights)
    });
    if (!dlgRes || ctx.disposed) return;

    const dest = _mapvNormalizeDialogDest(dlgRes, ctx.destLocation, `${ctx.fileName}.png`);
    if (!dest.location || isBagLocation(dest.location)) {
        showNotification(t('mapv_err_bag_ro'), 'warning', 3800);
        return;
    }

    const request = _mapvBuildRenderRequest(ctx, {
        mode: dlgRes.mode || ctx.renderMode,
        cropMode: dlgRes.cropMode || ctx.cropMode,
        maxDimension: dlgRes.maxDimension !== undefined ? dlgRes.maxDimension : ctx.maxDimension,
        maxWidth: dlgRes.maxWidth !== undefined ? dlgRes.maxWidth : (ctx.maxWidth > 0 ? ctx.maxWidth : null),
        maxHeight: dlgRes.maxHeight !== undefined ? dlgRes.maxHeight : (ctx.maxHeight > 0 ? ctx.maxHeight : null),
        showObjects: dlgRes.showObjects !== undefined ? Boolean(dlgRes.showObjects) : Boolean(ctx.showObjects),
        showShadows: dlgRes.showShadows !== undefined ? Boolean(dlgRes.showShadows) : Boolean(ctx.showShadows),
        showAlphaLights: dlgRes.showAlphaLights !== undefined ? Boolean(dlgRes.showAlphaLights) : Boolean(ctx.showAlphaLights)
    });

    enqueueMapExportTask({
        fileName: ctx.fileName,
        target: ctx.target,
        sourceLocation: ctx.destLocation,
        sessionId: ctx.sessionId,
        request,
        format: dlgRes.format === 'jpg' ? 'jpg' : 'png',
        jpgQuality: dlgRes.format === 'jpg' ? Number(dlgRes.jpgQuality || 92) : null,
        dest,
        expectedDestGeneration: _mapvFindExpectedGeneration(dest.location, ctx.pane),
        sourcePaneId: ctx.pane ? ctx.pane.id : null,
        onCompleted: async ({ swapOutcome }) => {
            if (swapOutcome === 'savedCopy') return;
            if (!ctx.disposed && ctx.isDocked && locationsEqual(dest.location, ctx.destLocation)) {
                const curLoose = _mapvLooseKey(ctx.destLocation, ctx.fileName);
                ctx.rebindInProgress = true;
                _mapvPendingRebind.set(curLoose, ctx);
                try {
                    await _mapvReloadMatchingPanes(dest.location, null);
                } finally {
                    _mapvPendingRebind.delete(curLoose);
                    ctx.rebindInProgress = false;
                    _mapvReleaseUnboundSession(ctx);
                }
            } else {
                await _mapvReloadMatchingPanes(dest.location, null);
            }
        }
    });
}

async function _mapvRunInjectDialog(ctx) {
    if (!ctx || ctx.disposed || !ctx.sessionId || ctx.busyAction) return;
    if (!ctx.info || !ctx.info.isValidIsoMap) return;
    const partner = _mapvGetPartnerPaneFor(ctx.pane);
    const currentPreviewSize = ctx.info.hasEmbeddedPreview
        ? { width: ctx.info.embeddedPreviewWidth, height: ctx.info.embeddedPreviewHeight }
        : null;

    const dlgRes = await showInjectMapPreviewDialog({
        fileName: ctx.fileName,
        defaultDest: cloneLocation(ctx.destLocation),
        partnerLocation: partner && partner.location && !isBagLocation(partner.location)
            ? cloneLocation(partner.location)
            : null,
        mapAspect: _mapvComputeAspect(ctx.info, ctx.cropMode),
        currentPreviewSize,
        hasVfs: _mapvHasLoadedVfs(ctx),
        isReadOnlyBag: Boolean(ctx.isBag),
        defaultMode: 'terrain',
        defaultShowMarkers: Boolean(ctx.showMarkers),
        defaultShowLighting: Boolean(ctx.showLighting),
        defaultIonLighting: Boolean(ctx.ionLighting),
        defaultShowOverlays: Boolean(ctx.showOverlays),
        defaultShowOre: Boolean(ctx.showOre),
        defaultShowSmudges: Boolean(ctx.showSmudges),
        defaultShowObjects: Boolean(ctx.showObjects),
        defaultShowShadows: Boolean(ctx.showShadows),
        defaultShowAlphaLights: Boolean(ctx.showAlphaLights)
    });
    if (!dlgRes || ctx.disposed) return;

    const saveInPlace = Boolean(dlgRes.saveInPlace);
    const dest = saveInPlace
        ? { location: cloneLocation(ctx.destLocation), fileName: ctx.fileName, overwrite: true }
        : _mapvNormalizeDialogDest(dlgRes, ctx.destLocation, ctx.fileName);

    if (!dest.location || isBagLocation(dest.location)) {
        showNotification(t('mapv_err_bag_ro'), 'warning', 3800);
        return;
    }

    let discardDirtyIni = false;
    if (saveInPlace && hasUnsavedMapChanges(ctx.mountEl)) {
        const decision = await _mapvConfirmDirtyInjectDialog();
        if (ctx.disposed || decision === 'cancel') return;
        if (decision === 'save') {
            if (!ctx.iniMounted || !ctx.iniHostEl) return;
            const curLoose = _mapvLooseKey(ctx.destLocation, ctx.fileName);
            ctx.iniSaveIntent = true;
            if (ctx.isDocked) {
                ctx.rebindInProgress = true;
                _mapvPendingRebind.set(curLoose, ctx);
            }
            let savedOk = false;
            try {
                savedOk = await saveActiveTextViewer(ctx.iniHostEl, { allowHidden: true });
            } finally {
                _mapvPendingRebind.delete(curLoose);
                ctx.rebindInProgress = false;
                if (!savedOk) ctx.iniSaveIntent = false;
                _mapvReleaseUnboundSession(ctx);
            }
            if (!savedOk || ctx.disposed || hasUnsavedMapChanges(ctx.mountEl)) return;
            try {
                const fresh = await _mapvReloadSessionOnly(ctx);
                if (!fresh || ctx.disposed) return;
                if (!fresh.isValidIsoMap) {
                    _mapvRefreshAllChrome(ctx);
                    await _mapvRenderPreview(ctx);
                    showNotification(fresh.parseWarning || t('mapv_invalid_notice'), 'warning', 4500);
                    return;
                }
            } catch (err) {
                showNotification(err && err.message ? err.message : t('mapv_reload_error'), 'error', 4500);
                return;
            }
        } else if (decision === 'discard') {
            discardDirtyIni = true;
        }
    }

    const request = _mapvBuildRenderRequest(ctx, {
        mode: 'terrain',
        cropMode: 'local',
        maxDimension: Math.max(Number(dlgRes.thumbWidth) || 320, Number(dlgRes.thumbHeight) || 160, 1024),
        maxWidth: null,
        maxHeight: null,
        showMarkers: dlgRes.showMarkers !== undefined ? Boolean(dlgRes.showMarkers) : Boolean(ctx.showMarkers),
        showLighting: dlgRes.showLighting !== undefined ? Boolean(dlgRes.showLighting) : Boolean(ctx.showLighting),
        ionLighting: dlgRes.ionLighting !== undefined ? Boolean(dlgRes.ionLighting) : Boolean(ctx.ionLighting),
        showOverlays: dlgRes.showOverlays !== undefined ? Boolean(dlgRes.showOverlays) : Boolean(ctx.showOverlays),
        showOre: dlgRes.showOre !== undefined ? Boolean(dlgRes.showOre) : Boolean(ctx.showOre),
        showSmudges: dlgRes.showSmudges !== undefined ? Boolean(dlgRes.showSmudges) : Boolean(ctx.showSmudges),
        showObjects: dlgRes.showObjects !== undefined ? Boolean(dlgRes.showObjects) : Boolean(ctx.showObjects),
        showShadows: dlgRes.showShadows !== undefined ? Boolean(dlgRes.showShadows) : Boolean(ctx.showShadows),
        showAlphaLights: dlgRes.showAlphaLights !== undefined ? Boolean(dlgRes.showAlphaLights) : Boolean(ctx.showAlphaLights),
        showGrid: false,
        showLocalBorder: false
    });

    enqueueMapInjectTask({
        fileName: ctx.fileName,
        target: ctx.target,
        sourceLocation: ctx.destLocation,
        sessionId: ctx.sessionId,
        request,
        thumbWidth: Number(dlgRes.thumbWidth) || 320,
        thumbHeight: Number(dlgRes.thumbHeight) || 160,
        dest,
        expectedDestGeneration: _mapvFindExpectedGeneration(dest.location, ctx.pane),
        sourcePaneId: ctx.pane ? ctx.pane.id : null,
        onCompleted: async ({ savedName, updatedInPlace, wasSwapLocked, swapOutcome }) => {
            if (swapOutcome === 'savedCopy') return;
            const inPlace = Boolean(
                updatedInPlace
                || (wasSwapLocked && swapOutcome === 'ok' && saveInPlace && locationsEqual(dest.location, ctx.destLocation))
            );
            if (!ctx.disposed && inPlace) {
                if (ctx.iniMounted && (!ctx.iniDirty || discardDirtyIni)) {
                    _mapvDisposeIniEditor(ctx);
                }
                const curLoose = _mapvLooseKey(ctx.destLocation, ctx.fileName);
                const newLoose = _mapvLooseKey(dest.location, savedName);
                ctx.fileName = savedName;
                if (ctx.isDocked) {
                    ctx.rebindInProgress = true;
                    _mapvPendingRebind.set(curLoose, ctx);
                    _mapvPendingRebind.set(newLoose, ctx);
                }
                try {
                    await _mapvReloadMatchingPanes(dest.location, null);
                } finally {
                    _mapvPendingRebind.delete(curLoose);
                    _mapvPendingRebind.delete(newLoose);
                    ctx.rebindInProgress = false;
                    _mapvReleaseUnboundSession(ctx);
                }
                if (!ctx.disposed) {
                    await _mapvReloadSessionAndPreview(ctx);
                }
            } else if (!ctx.disposed && ctx.isDocked && locationsEqual(dest.location, ctx.destLocation)) {
                const curLoose = _mapvLooseKey(ctx.destLocation, ctx.fileName);
                ctx.rebindInProgress = true;
                _mapvPendingRebind.set(curLoose, ctx);
                try {
                    await _mapvReloadMatchingPanes(dest.location, null);
                } finally {
                    _mapvPendingRebind.delete(curLoose);
                    ctx.rebindInProgress = false;
                    _mapvReleaseUnboundSession(ctx);
                }
            } else {
                await _mapvReloadMatchingPanes(dest.location, null);
            }
        }
    });
}

/* ==========================================================================
   SURFACE HTML & LIVE CHROME SYNC
   ========================================================================== */

function _mapvBuildResOptionsHtml(currentRes) {
    return _MAPV_RESOLUTIONS.map((r) => {
        const label = r === 0 ? t('mapv_res_native') : `${r}px`;
        const sel = Number(currentRes) === r ? ' selected' : '';
        return `<option value="${r}"${sel}>${escapeHtml(label)}</option>`;
    }).join('');
}

function _mapvBuildEngineOptionsHtml(currentEngine) {
    return _MAPV_ENGINES.map((e) => {
        const sel = currentEngine === e ? ' selected' : '';
        return `<option value="${e}"${sel}>${escapeHtml(_mapvFormatEngine(e))}</option>`;
    }).join('');
}

function _mapvBuildPreviewPaneHtml(ctx) {
    const modeBtns = _MAPV_RENDER_MODES.map((m) =>
        `<button type="button" class="mapv-mode-btn${ctx.renderMode === m.id ? ' is-active' : ''}" data-mapv-mode="${m.id}" data-tooltip="${escapeHtml(t(m.tipKey))}">${escapeHtml(t(m.labelKey))}</button>`
    ).join('');

    const invalidBtn = `<button type="button" class="mapv-btn mapv-btn-accent" data-mapv-goto-ini>${ICONS.text || ''}<span>${escapeHtml(t('mapv_btn_open_ini'))}</span></button>`;

    return `
        <div class="mapv-panel-preview" data-mapv-preview-pane>
            <div class="mapv-header">
                <div class="mapv-title-row">
                    <span class="mapv-title" data-mapv-title></span>
                </div>
                <div class="mapv-badges">
                    <span class="mapv-badge mapv-badge-engine" data-mapv-b-engine></span>
                    <span class="mapv-badge mapv-badge-theater" data-mapv-b-theater></span>
                    <span class="mapv-badge mapv-badge-size" data-mapv-b-size></span>
                    <span class="mapv-badge mapv-badge-spawns" data-mapv-b-spawns></span>
                    <span class="mapv-badge mapv-badge-objects" data-mapv-b-objects></span>
                    <span class="mapv-badge mapv-badge-preview" data-mapv-b-emb></span>
                </div>
                <div class="mapv-notice-banner" data-mapv-invalid hidden>
                    <span data-mapv-invalid-msg></span>
                    ${invalidBtn}
                </div>
            </div>
            <div class="mapv-toolbar">
                <div class="mapv-toolbar-row">
                    <div class="mapv-mode-group">${modeBtns}</div>
                    <span class="mapv-toolbar-sep" aria-hidden="true"></span>
                    <div class="mapv-toolbar-group">
                        <select class="mapv-res-select" data-mapv-res data-tooltip="${escapeHtml(t('tt_mapv_res'))}" aria-label="${escapeHtml(t('tt_mapv_res'))}">
                            ${_mapvBuildResOptionsHtml(ctx.maxDimension)}
                        </select>
                        <button type="button" class="mapv-toggle-btn" data-mapv-crop data-tooltip="${escapeHtml(t('tt_mapv_crop'))}"></button>
                    </div>
                </div>
                <div class="mapv-toolbar-row">
                    <div class="mapv-maxdim-group" data-tooltip="${escapeHtml(t('map_max_dim_hint'))}">
                        <span>${escapeHtml(t('map_max_width'))}</span>
                        <input type="number" class="input-dark mono" data-mapv-max-w min="0" max="16384" step="64" value="${ctx.maxWidth}" aria-label="${escapeHtml(t('map_max_width'))}">
                        <span>${escapeHtml(t('map_max_height'))}</span>
                        <input type="number" class="input-dark mono" data-mapv-max-h min="0" max="16384" step="64" value="${ctx.maxHeight}" aria-label="${escapeHtml(t('map_max_height'))}">
                    </div>
                </div>
                <div class="mapv-toolbar-row">
                    <div class="mapv-toolbar-group" style="flex:1 1 auto;min-width:0;">
                        <select class="mapv-profile-select" data-mapv-profile data-tooltip="${escapeHtml(t('tt_mapv_profile'))}" aria-label="${escapeHtml(t('tt_mapv_profile'))}"></select>
                        <select class="mapv-engine-select" data-mapv-engine data-tooltip="${escapeHtml(t('tt_mapv_engine'))}" aria-label="${escapeHtml(t('tt_mapv_engine'))}">
                            ${_mapvBuildEngineOptionsHtml(ctx.engineOverride)}
                        </select>
                        <button type="button" class="mapv-vfs-btn" data-mapv-vfs-btn data-tooltip="${escapeHtml(t('tt_mapv_vfs'))}"></button>
                    </div>
                </div>
                <div class="mapv-toolbar-row">
                    <div class="mapv-toggle-group">
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="markers" data-tooltip="${escapeHtml(t('tt_mapv_layer_markers'))}">${escapeHtml(t('mapv_layer_markers'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="lighting" data-tooltip="${escapeHtml(t('tt_mapv_layer_lighting'))}">${escapeHtml(t('mapv_layer_lighting'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="ion" data-tooltip="${escapeHtml(t('tt_mapv_layer_ion'))}">${escapeHtml(t('mapv_layer_ion'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="overlays" data-tooltip="${escapeHtml(t('tt_mapv_layer_overlays'))}">${escapeHtml(t('mapv_layer_overlays'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="ore" data-tooltip="${escapeHtml(t('tt_mapv_layer_ore'))}">${escapeHtml(t('mapv_layer_ore'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="smudges" data-tooltip="${escapeHtml(t('tt_mapv_layer_smudges'))}">${escapeHtml(t('mapv_layer_smudges'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="bridges" data-tooltip="${escapeHtml(t('tt_mapv_layer_bridges'))}">${escapeHtml(t('mapv_layer_bridges'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="grid" data-tooltip="${escapeHtml(t('tt_mapv_layer_grid'))}">${escapeHtml(t('mapv_layer_grid'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="border" data-tooltip="${escapeHtml(t('tt_mapv_layer_border'))}">${escapeHtml(t('mapv_layer_border'))}</button>
                    </div>
                </div>
                <div class="mapv-toolbar-row mapv-obj-bar">
                    <div class="mapv-toggle-group mapv-obj-group">
                        <button type="button" class="mapv-toggle-btn is-master" data-mapv-layer="objects" data-tooltip="${escapeHtml(t('tt_mapv_layer_objects'))}">${escapeHtml(t('mapv_layer_objects'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="buildings" data-tooltip="${escapeHtml(t('tt_mapv_layer_buildings'))}">${escapeHtml(t('mapv_layer_buildings'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="trees" data-tooltip="${escapeHtml(t('tt_mapv_layer_trees'))}">${escapeHtml(t('mapv_layer_trees'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="units" data-tooltip="${escapeHtml(t('tt_mapv_layer_units'))}">${escapeHtml(t('mapv_layer_units'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="infantry" data-tooltip="${escapeHtml(t('tt_mapv_layer_infantry'))}">${escapeHtml(t('mapv_layer_infantry'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="aircraft" data-tooltip="${escapeHtml(t('tt_mapv_layer_aircraft'))}">${escapeHtml(t('mapv_layer_aircraft'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="shadows" data-tooltip="${escapeHtml(t('tt_mapv_layer_shadows'))}">${escapeHtml(t('mapv_layer_shadows'))}</button>
                        <button type="button" class="mapv-toggle-btn" data-mapv-layer="lights" data-tooltip="${escapeHtml(t('tt_mapv_layer_lights'))}">${escapeHtml(t('mapv_layer_lights'))}</button>
                    </div>
                </div>
                <div class="mapv-toolbar-row">
                    <div class="mapv-zoom-group">
                        <button type="button" class="mapv-bg-btn" data-mapv-bg data-tooltip="${escapeHtml(t('tt_mapv_bg'))}">
                            <span class="mapv-bg-swatch is-${escapeHtml(ctx.bgMode)}" data-mapv-bg-swatch></span>
                        </button>
                        <span class="mapv-zoom-slot" data-mapv-zoom-slot></span>
                    </div>
                    <span class="mapv-toolbar-sep" aria-hidden="true"></span>
                    <div class="mapv-toolbar-group">
                        <button type="button" class="mapv-btn mapv-btn-icon" data-mapv-refresh data-tooltip="${escapeHtml(t('tt_mapv_refresh'))}" aria-label="${escapeHtml(t('mapv_btn_refresh'))}">${ICONS.refresh || ''}</button>
                        <button type="button" class="mapv-btn" data-mapv-export data-tooltip="${escapeHtml(t('tt_mapv_export'))}">${ICONS.download || ''}<span>${escapeHtml(t('mapv_btn_export'))}</span></button>
                        <button type="button" class="mapv-btn" data-mapv-inject data-tooltip="${escapeHtml(t('tt_mapv_inject'))}">${ICONS.image || ''}<span>${escapeHtml(t('mapv_btn_inject'))}</span></button>
                    </div>
                </div>
            </div>
            <div class="mapv-stage-wrap">
                <div class="mapv-stage bg-${escapeHtml(ctx.bgMode)}" data-mapv-stage>
                    <canvas class="mapv-canvas" data-mapv-canvas></canvas>
                    <div class="mapv-stage-empty" data-mapv-empty hidden>${escapeHtml(t('mapv_empty_preview'))}</div>
                </div>
                <div class="mapv-loading-overlay" data-mapv-loading hidden>
                    <div class="mapv-spinner" aria-hidden="true"></div>
                    <span class="mapv-loading-label">${escapeHtml(t('mapv_rendering'))}</span>
                </div>
                <div class="mapv-stats-bar" data-mapv-stats>
                    <span class="mapv-stats-left">
                        <span class="mapv-stat-item" data-mapv-stats-text>${escapeHtml(t('mapv_stats_idle'))}</span>
                        <span class="mapv-stat-item mapv-stat-objs" data-mapv-stats-objs hidden></span>
                    </span>
                    <span class="mapv-stats-right">
                        <span class="mapv-stat-pal" data-mapv-pal-pill hidden></span>
                        <button type="button" class="mapv-stat-warn" data-mapv-missing-pill hidden style="cursor:pointer;" data-tooltip="${escapeHtml(t('tt_mapv_missing_tiles'))}"></button>
                        <button type="button" class="mapv-stat-warn mapv-stat-warn-obj" data-mapv-missing-obj-pill hidden style="cursor:pointer;" data-tooltip="${escapeHtml(t('tt_mapv_missing_objects'))}"></button>
                    </span>
                </div>
            </div>
        </div>
    `;
}

function _mapvBuildSurfaceHtml(ctx) {
    return `
        <div class="mapv-root" tabindex="-1" data-mapv-root>
            <div class="mapv-tab-bar" role="tablist">
                <div class="mapv-tab-group">
                    <button type="button" class="mapv-tab-btn${ctx.activeTab === 'preview' ? ' is-active' : ''}" role="tab" aria-selected="${ctx.activeTab === 'preview' ? 'true' : 'false'}" data-mapv-tab="preview">
                        ${ICONS.image || ''}<span>${escapeHtml(t('mapv_tab_preview'))}</span>
                    </button>
                    <button type="button" class="mapv-tab-btn${ctx.activeTab === 'ini' ? ' is-active' : ''}" role="tab" aria-selected="${ctx.activeTab === 'ini' ? 'true' : 'false'}" data-mapv-tab="ini">
                        ${ICONS.text || ''}<span>${escapeHtml(t('mapv_tab_ini'))}</span>
                        <span class="mapv-tab-dirty" data-mapv-ini-dirty${ctx.iniDirty ? '' : ' hidden'}>●</span>
                    </button>
                </div>
                <div class="mapv-tab-actions">
                    <button type="button" class="mapv-diff-pill" data-mapv-diff-pill data-tooltip="${escapeHtml(t('tt_mapv_diff_pill'))}"${ctx.iniDirty ? '' : ' hidden disabled'}>
                        ${ICONS.split || ''}<span>${escapeHtml(t('mapv_btn_diff'))}</span>
                    </button>
                </div>
            </div>
            ${_mapvBuildPreviewPaneHtml(ctx)}
            <div class="mapv-ini-host" data-mapv-ini-host${ctx.activeTab === 'ini' ? '' : ' hidden'}></div>
        </div>
    `;
}

function _mapvQuerySurfaceDom(container) {
    return {
        root: container.querySelector('[data-mapv-root]'),
        tabBtns: Array.from(container.querySelectorAll('[data-mapv-tab]')),
        iniDirtyDot: container.querySelector('[data-mapv-ini-dirty]'),
        diffPill: container.querySelector('[data-mapv-diff-pill]'),
        previewPane: container.querySelector('[data-mapv-preview-pane]'),
        iniHost: container.querySelector('[data-mapv-ini-host]'),
        titleEl: container.querySelector('[data-mapv-title]'),
        bEngine: container.querySelector('[data-mapv-b-engine]'),
        bTheater: container.querySelector('[data-mapv-b-theater]'),
        bSize: container.querySelector('[data-mapv-b-size]'),
        bSpawns: container.querySelector('[data-mapv-b-spawns]'),
        bObjects: container.querySelector('[data-mapv-b-objects]'),
        bEmb: container.querySelector('[data-mapv-b-emb]'),
        invalidBanner: container.querySelector('[data-mapv-invalid]'),
        invalidMsg: container.querySelector('[data-mapv-invalid-msg]'),
        gotoIniBtn: container.querySelector('[data-mapv-goto-ini]'),
        modeBtns: Array.from(container.querySelectorAll('[data-mapv-mode]')),
        resSel: container.querySelector('[data-mapv-res]'),
        cropBtn: container.querySelector('[data-mapv-crop]'),
        maxWInput: container.querySelector('[data-mapv-max-w]'),
        maxHInput: container.querySelector('[data-mapv-max-h]'),
        profileSel: container.querySelector('[data-mapv-profile]'),
        engineSel: container.querySelector('[data-mapv-engine]'),
        vfsBtn: container.querySelector('[data-mapv-vfs-btn]'),
        layerBtns: Array.from(container.querySelectorAll('[data-mapv-layer]')),
        bgBtn: container.querySelector('[data-mapv-bg]'),
        bgSwatch: container.querySelector('[data-mapv-bg-swatch]'),
        zoomSlot: container.querySelector('[data-mapv-zoom-slot]'),
        refreshBtn: container.querySelector('[data-mapv-refresh]'),
        exportBtn: container.querySelector('[data-mapv-export]'),
        injectBtn: container.querySelector('[data-mapv-inject]'),
        stage: container.querySelector('[data-mapv-stage]'),
        canvas: container.querySelector('[data-mapv-canvas]'),
        emptyEl: container.querySelector('[data-mapv-empty]'),
        loadingEl: container.querySelector('[data-mapv-loading]'),
        statsText: container.querySelector('[data-mapv-stats-text]'),
        statsObjs: container.querySelector('[data-mapv-stats-objs]'),
        palPill: container.querySelector('[data-mapv-pal-pill]'),
        missingPill: container.querySelector('[data-mapv-missing-pill]'),
        missingObjPill: container.querySelector('[data-mapv-missing-obj-pill]')
    };
}

function _mapvSyncProfileSelect(sel, ctx) {
    if (!sel) return;
    const profiles = Array.isArray(ctx.profiles) ? ctx.profiles : [];
    const sig = `${ctx.customGameDir || ''}|${profiles.map((p) => `${p.id}:${p.name}:${p.game}`).join(';')}`;
    if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        const opts = [`<option value="">${escapeHtml(t('mapv_profile_auto'))}</option>`];
        for (let i = 0; i < profiles.length; i++) {
            const p = profiles[i];
            const tag = p.game ? `[${p.game}] ` : '';
            opts.push(`<option value="${escapeHtml(p.id)}">${escapeHtml(`${tag}${p.name}`)}</option>`);
        }
        if (ctx.customGameDir) {
            const leaf = ctx.customGameDir.split(/[\\/]/).filter(Boolean).pop() || ctx.customGameDir;
            opts.push(`<option value="__custom__">${escapeHtml(t('mapv_profile_custom', { dir: leaf }))}</option>`);
        }
        opts.push(`<option value="${_MAPV_BROWSE_VALUE}">${escapeHtml(t('mapv_profile_browse'))}</option>`);
        sel.innerHTML = opts.join('');
    }
    const wanted = ctx.customGameDir ? '__custom__' : (ctx.profileId || '');
    if (sel.value !== wanted) sel.value = wanted;
}

function _mapvRefreshAllLoading(ctx) {
    const surfaces = _mapvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        const d = surfaces[i].dom;
        if (d && d.loadingEl) {
            d.loadingEl.hidden = !ctx.rendering;
        }
        if (d && d.emptyEl && ctx.rendering) {
            d.emptyEl.hidden = true;
        }
    }
}

function _mapvRefreshSurfaceChrome(surface, ctx) {
    if (!surface || !surface.dom || !ctx || !ctx.info) return;
    const d = surface.dom;
    const info = ctx.info;
    const isValid = Boolean(info.isValidIsoMap);
    const isEmb = ctx.renderMode === 'embedded';

    d.tabBtns.forEach((btn) => {
        const id = btn.getAttribute('data-mapv-tab');
        const active = ctx.activeTab === id;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (d.iniDirtyDot) d.iniDirtyDot.hidden = !ctx.iniDirty;
    if (d.diffPill) {
        d.diffPill.hidden = !ctx.iniDirty;
        d.diffPill.disabled = !ctx.iniDirty;
    }
    if (d.previewPane) d.previewPane.hidden = ctx.activeTab !== 'preview';
    if (d.iniHost) d.iniHost.hidden = ctx.activeTab !== 'ini';

    if (d.titleEl) {
        d.titleEl.textContent = (info.title && String(info.title).trim()) || ctx.fileName || '';
    }
    if (d.bEngine) {
        d.bEngine.textContent = _mapvFormatEngine(info.detectedEngine);
    }
    if (d.bTheater) {
        d.bTheater.textContent = String(info.theater || t('mapv_theater_unknown')).toUpperCase();
    }
    if (d.bSize) {
        const loc = info.localSize || info.fullSize || { width: 0, height: 0 };
        const full = info.fullSize || loc;
        d.bSize.textContent = `${loc.width}×${loc.height}`;
        const modes = Array.isArray(info.gameModes) && info.gameModes.length > 0 ? info.gameModes.join(', ') : '';
        const flags = [info.multiplayerOnly ? 'MP' : '', info.official ? 'Official' : ''].filter(Boolean).join(' · ');
        d.bSize.setAttribute('data-tooltip', t('tt_mapv_size', {
            lw: loc.width,
            lh: loc.height,
            fw: full.width,
            fh: full.height,
            extra: [modes, flags].filter(Boolean).join(' · ') || '—'
        }));
    }
    if (d.bSpawns) {
        const spawns = Array.isArray(info.spawnPoints) ? info.spawnPoints : [];
        d.bSpawns.textContent = t('mapv_badge_spawns', { count: spawns.length });
        if (spawns.length > 0) {
            const list = spawns.slice(0, 12).map((sp) => `${sp.label || (sp.index + 1)}:(${sp.rx},${sp.ry})`).join(' ');
            d.bSpawns.setAttribute('data-tooltip', t('tt_mapv_spawns', { list }));
        } else {
            d.bSpawns.removeAttribute('data-tooltip');
        }
    }
    if (d.bObjects) {
        const totalObj = (Number(info.terrainObjectCount) || 0)
            + (Number(info.structureCount) || 0)
            + (Number(info.infantryCount) || 0)
            + (Number(info.unitCount) || 0)
            + (Number(info.aircraftCount) || 0);
        d.bObjects.textContent = t('mapv_badge_objects', { count: _mapvFormatCount(totalObj) });
        d.bObjects.setAttribute('data-tooltip', t('tt_mapv_objects', {
            terrain: _mapvFormatCount(info.terrainObjectCount || 0),
            structures: _mapvFormatCount(info.structureCount || 0),
            infantry: _mapvFormatCount(info.infantryCount || 0),
            units: _mapvFormatCount(info.unitCount || 0),
            aircraft: _mapvFormatCount(info.aircraftCount || 0)
        }));
    }
    if (d.bEmb) {
        d.bEmb.textContent = info.hasEmbeddedPreview
            ? t('mapv_badge_emb_size', { w: info.embeddedPreviewWidth, h: info.embeddedPreviewHeight })
            : t('mapv_badge_emb_none');
    }

    if (d.invalidBanner) {
        d.invalidBanner.hidden = isValid;
        if (!isValid && d.invalidMsg) {
            d.invalidMsg.textContent = info.parseWarning || t('mapv_invalid_notice');
        }
    }

    d.modeBtns.forEach((btn) => {
        const id = btn.getAttribute('data-mapv-mode');
        btn.classList.toggle('is-active', ctx.renderMode === id);
        if (id === 'embedded') {
            btn.disabled = !info.hasEmbeddedPreview;
        } else {
            btn.disabled = !isValid;
        }
    });

    if (d.resSel) {
        d.resSel.value = String(ctx.maxDimension);
        d.resSel.disabled = isEmb || !isValid;
    }
    if (d.maxWInput) {
        const wStr = String(ctx.maxWidth || 0);
        if (document.activeElement !== d.maxWInput && d.maxWInput.value !== wStr) {
            d.maxWInput.value = wStr;
        }
        d.maxWInput.disabled = isEmb || !isValid;
    }
    if (d.maxHInput) {
        const hStr = String(ctx.maxHeight || 0);
        if (document.activeElement !== d.maxHInput && d.maxHInput.value !== hStr) {
            d.maxHInput.value = hStr;
        }
        d.maxHInput.disabled = isEmb || !isValid;
    }
    if (d.cropBtn) {
        d.cropBtn.textContent = ctx.cropMode === 'full' ? t('mapv_crop_full') : t('mapv_crop_local');
        d.cropBtn.classList.toggle('is-active', ctx.cropMode === 'full');
        d.cropBtn.disabled = isEmb || !isValid;
    }

    _mapvSyncProfileSelect(d.profileSel, ctx);
    if (d.engineSel && d.engineSel.value !== ctx.engineOverride) {
        d.engineSel.value = ctx.engineOverride;
    }
    if (d.vfsBtn) {
        d.vfsBtn.classList.remove('is-ok', 'is-warn', 'is-builtin');
        if (ctx.probingVfs) {
            d.vfsBtn.textContent = t('mapv_vfs_probing');
        } else if (ctx.vfsProbe) {
            const count = Array.isArray(ctx.vfsProbe.loadedArchives) ? ctx.vfsProbe.loadedArchives.length : 0;
            const hasTheater = Boolean(ctx.vfsProbe.foundTheaterIni);
            d.vfsBtn.textContent = t('mapv_vfs_count', { count });
            if (count > 0 && hasTheater) {
                d.vfsBtn.classList.add(ctx.vfsProbe.usingBuiltinPalette ? 'is-builtin' : 'is-ok');
            } else {
                d.vfsBtn.classList.add('is-warn');
            }
        } else {
            d.vfsBtn.textContent = t('mapv_vfs_none');
            d.vfsBtn.classList.add('is-warn');
        }
    }

    const canLayer = isValid && !isEmb;
    const isTerrain = ctx.renderMode === 'terrain';
    const canObjSub = canLayer && Boolean(ctx.showObjects);
    const canObjFx = isValid && isTerrain && Boolean(ctx.showObjects);
    const layerState = {
        markers: { active: ctx.showMarkers, enabled: canLayer },
        lighting: { active: ctx.showLighting, enabled: canLayer },
        ion: { active: ctx.ionLighting, enabled: canLayer && ctx.showLighting },
        overlays: { active: ctx.showOverlays, enabled: canLayer },
        ore: { active: ctx.showOre, enabled: canLayer },
        smudges: { active: ctx.showSmudges, enabled: canLayer },
        bridges: { active: ctx.drawBridges, enabled: canLayer && ctx.showOverlays },
        grid: { active: ctx.showGrid, enabled: canLayer },
        border: { active: ctx.showLocalBorder, enabled: canLayer && ctx.cropMode === 'full' },
        objects: { active: ctx.showObjects, enabled: canLayer },
        buildings: { active: ctx.showBuildings, enabled: canObjSub },
        trees: { active: ctx.showTerrainObjects, enabled: canObjSub },
        units: { active: ctx.showUnits, enabled: canObjSub },
        infantry: { active: ctx.showInfantry, enabled: canObjSub },
        aircraft: { active: ctx.showAircraft, enabled: canObjSub },
        shadows: { active: ctx.showShadows, enabled: canObjFx },
        lights: { active: ctx.showAlphaLights, enabled: canObjFx }
    };
    d.layerBtns.forEach((btn) => {
        const key = btn.getAttribute('data-mapv-layer');
        const st = layerState[key];
        if (!st) return;
        btn.classList.toggle('is-active', Boolean(st.active));
        btn.disabled = !st.enabled;
    });

    if (d.stage) {
        for (let i = 0; i < _MAPV_BG_MODES.length; i++) {
            d.stage.classList.toggle(`bg-${_MAPV_BG_MODES[i]}`, ctx.bgMode === _MAPV_BG_MODES[i]);
        }
    }
    if (d.bgSwatch) {
        for (let i = 0; i < _MAPV_BG_MODES.length; i++) {
            d.bgSwatch.classList.toggle(`is-${_MAPV_BG_MODES[i]}`, ctx.bgMode === _MAPV_BG_MODES[i]);
        }
    }
    if (surface.zoomCtrl) {
        const pct = ctx.zoom === 'fit'
            ? Math.round((surface.lastScale || 1) * 100)
            : Math.round((Number(ctx.zoom) || 1) * 100);
        surface.zoomCtrl.setZoom(pct, ctx.zoom === 'fit');
    }

    if (d.exportBtn) {
        d.exportBtn.disabled = Boolean(ctx.busyAction || (!isValid && !info.hasEmbeddedPreview));
    }
    if (d.injectBtn) {
        d.injectBtn.disabled = Boolean(ctx.busyAction || !isValid);
    }
    if (d.refreshBtn) {
        d.refreshBtn.disabled = Boolean(ctx.rendering);
    }

    // Stats bar
    const st = ctx.renderStats;
    if (d.statsText) {
        if (st && ctx.previewWidth > 0 && ctx.previewHeight > 0) {
            const ms = Number(st.renderMs || 0);
            if (st.mode === 'embedded') {
                d.statsText.textContent = t('mapv_stats_embedded', {
                    w: st.width || ctx.previewWidth,
                    h: st.height || ctx.previewHeight,
                    ms: _mapvFormatCount(ms)
                });
            } else {
                d.statsText.textContent = t('mapv_stats_rendered', {
                    w: st.width || ctx.previewWidth,
                    h: st.height || ctx.previewHeight,
                    tiles: _mapvFormatCount(st.renderedTiles || 0),
                    ms: _mapvFormatCount(ms)
                });
            }
        } else if (ctx.renderError) {
            d.statsText.textContent = ctx.renderError;
        } else {
            d.statsText.textContent = t('mapv_stats_idle');
        }
    }
    if (d.palPill) {
        if (st && st.usedBuiltinPalette) {
            d.palPill.hidden = false;
            d.palPill.textContent = t('mapv_pal_builtin');
            if (st.paletteSource) {
                d.palPill.setAttribute('data-tooltip', String(st.paletteSource));
            }
        } else if (st && st.paletteSource && st.mode === 'terrain') {
            d.palPill.hidden = false;
            d.palPill.textContent = String(st.paletteSource).split(/[\\/›>]/).pop() || String(st.paletteSource);
            d.palPill.setAttribute('data-tooltip', String(st.paletteSource));
        } else {
            d.palPill.hidden = true;
        }
    }
    if (d.statsObjs) {
        const rb = Number(st && st.renderedBuildings || 0);
        const rt = Number(st && st.renderedTerrainObjects || 0);
        const ru = Number(st && st.renderedUnits || 0);
        const ri = Number(st && st.renderedInfantry || 0);
        const ra = Number(st && st.renderedAircraft || 0);
        const totalObj = rb + rt + ru + ri + ra;
        if (st && st.mode !== 'embedded' && ctx.previewWidth > 0 && ctx.previewHeight > 0 && totalObj > 0) {
            d.statsObjs.hidden = false;
            d.statsObjs.textContent = t('mapv_stats_objects', { count: _mapvFormatCount(totalObj) });
            d.statsObjs.setAttribute('data-tooltip', t('tt_mapv_stats_objects', {
                buildings: _mapvFormatCount(rb),
                terrain: _mapvFormatCount(rt),
                units: _mapvFormatCount(ru),
                infantry: _mapvFormatCount(ri),
                aircraft: _mapvFormatCount(ra)
            }));
        } else {
            d.statsObjs.hidden = true;
            d.statsObjs.removeAttribute('data-tooltip');
        }
    }
    if (d.missingPill) {
        const miss = Number(st && st.missingTiles || 0);
        d.missingPill.hidden = miss <= 0;
        if (miss > 0) {
            d.missingPill.textContent = t('mapv_badge_missing', { count: _mapvFormatCount(miss) });
        }
    }
    if (d.missingObjPill) {
        const missObj = Number(st && st.missingObjects || 0);
        d.missingObjPill.hidden = missObj <= 0;
        if (missObj > 0) {
            d.missingObjPill.textContent = t('mapv_badge_missing_obj', { count: _mapvFormatCount(missObj) });
        }
    }
}

function _mapvRefreshAllChrome(ctx) {
    const surfaces = _mapvAllSurfaces(ctx);
    for (let i = 0; i < surfaces.length; i++) {
        _mapvRefreshSurfaceChrome(surfaces[i], ctx);
    }
}

function _mapvApplyZoom(ctx, nextZoom) {
    ctx.zoom = nextZoom;
    _mapvRefreshAllChrome(ctx);
    _mapvAllSurfaces(ctx).forEach((s) => _mapvBlitToSurface(s, ctx));
}

function _mapvStepZoom(ctx, delta) {
    const surfaces = _mapvAllSurfaces(ctx);
    const baseScale = ctx.zoom === 'fit'
        ? (surfaces[0] && surfaces[0].lastScale > 0 ? surfaces[0].lastScale : 1)
        : (Number(ctx.zoom) || 1);
    const basePct = Math.round(baseScale * 100);
    const stepped = delta > 0
        ? (Math.floor(basePct / _MAPV_ZOOM_STEP_PCT) + 1) * _MAPV_ZOOM_STEP_PCT
        : (Math.ceil(basePct / _MAPV_ZOOM_STEP_PCT) - 1) * _MAPV_ZOOM_STEP_PCT;
    const clamped = Math.max(_MAPV_ZOOM_MIN_PCT, Math.min(_MAPV_ZOOM_MAX_PCT, stepped));
    _mapvApplyZoom(ctx, Math.round(clamped) / 100);
}

function _mapvEnsureIniMounted(ctx) {
    if (!ctx || ctx.disposed || ctx.iniMounted) return;
    const hostEl = ctx.inlineSurface && ctx.inlineSurface.dom ? ctx.inlineSurface.dom.iniHost : null;
    if (!hostEl) return;
    const textViewer = findViewerById('text');
    if (!textViewer || typeof textViewer.renderInspector !== 'function') return;

    ctx.iniHostEl = hostEl;
    ctx.iniMounted = true;
    ctx.iniSaveIntent = false;

    const onIniClickCapture = (ev) => {
        const el = ev && ev.target && ev.target.closest ? ev.target : null;
        if (!el) return;
        if (el.closest('[data-thv-save], [data-thv-save-as]')) {
            ctx.iniSaveIntent = true;
        } else if (el.closest('[data-thv-undo], [data-thv-redo]')) {
            ctx.iniSaveIntent = false;
        }
    };
    const onIniKeyCapture = (ev) => {
        const ctrl = ev && (ev.ctrlKey || ev.metaKey);
        if (!ctrl || ev.altKey) return;
        const k = String(ev.key || '').toLowerCase();
        if (k === 's' && !ev.shiftKey) {
            ctx.iniSaveIntent = true;
        } else if (k === 'z' || k === 'y') {
            ctx.iniSaveIntent = false;
        }
    };
    hostEl.addEventListener('click', onIniClickCapture, true);
    hostEl.addEventListener('keydown', onIniKeyCapture, true);
    ctx.iniIntentCleanup = () => {
        hostEl.removeEventListener('click', onIniClickCapture, true);
        hostEl.removeEventListener('keydown', onIniKeyCapture, true);
    };

    const cleanupFn = textViewer.renderInspector(ctx.pane, ctx.entry, hostEl, {
        mode: 'pip',
        onDirtyChange: (dirty) => _mapvSetIniDirty(ctx, dirty),
        onRegisterDirtyCheck: (fn) => {
            ctx.iniDirtyCheck = typeof fn === 'function' ? fn : null;
        }
    });
    ctx.iniCleanup = typeof cleanupFn === 'function' ? cleanupFn : null;
}

async function _mapvSwitchTab(ctx, nextTab, { persist = true } = {}) {
    if (!ctx || ctx.disposed) return;
    const targetTab = nextTab === 'ini' ? 'ini' : 'preview';
    if (ctx.activeTab === targetTab) {
        if (targetTab === 'ini') _mapvEnsureIniMounted(ctx);
        return;
    }
    ctx.activeTab = targetTab;
    if (persist && ctx.info && ctx.info.isValidIsoMap) {
        _mapvPersistPrefs(ctx, { saveTab: true });
    }
    _mapvRefreshAllChrome(ctx);

    if (targetTab === 'ini') {
        _mapvEnsureIniMounted(ctx);
    } else {
        if (ctx.iniSavedSincePreview) {
            await _mapvReloadSessionAndPreview(ctx);
        } else if (ctx.previewWidth === 0 && !ctx.rendering) {
            await _mapvRenderPreview(ctx);
        } else if (ctx.inlineSurface) {
            requestAnimationFrame(() => {
                if (!ctx.disposed && ctx.inlineSurface) {
                    _mapvBlitToSurface(ctx.inlineSurface, ctx);
                }
            });
        }
    }
}

function _mapvBindStagePan(surface) {
    const stage = surface && surface.dom ? surface.dom.stage : null;
    if (!stage) return;

    let dragging = false;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let startScrollLeft = 0;
    let startScrollTop = 0;

    const endPan = () => {
        if (!dragging) return;
        dragging = false;
        stage.classList.remove('is-panning');
        if (pointerId !== null) {
            try {
                if (stage.hasPointerCapture(pointerId)) {
                    stage.releasePointerCapture(pointerId);
                }
            } catch (_) {}
            pointerId = null;
        }
    };

    stage.addEventListener('pointerdown', (e) => {
        if (surface.dom.root && typeof surface.dom.root.focus === 'function') {
            surface.dom.root.focus({ preventScroll: true });
        }
        if (e.button !== 0) return;
        const canPan = stage.scrollWidth > stage.clientWidth + 1 || stage.scrollHeight > stage.clientHeight + 1;
        if (!canPan) return;
        dragging = true;
        pointerId = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        startScrollLeft = stage.scrollLeft;
        startScrollTop = stage.scrollTop;
        stage.classList.add('is-panning');
        try {
            stage.setPointerCapture(pointerId);
        } catch (_) {}
        e.preventDefault();
    });

    stage.addEventListener('pointermove', (e) => {
        if (!dragging || e.pointerId !== pointerId) return;
        stage.scrollLeft = startScrollLeft - (e.clientX - startX);
        stage.scrollTop = startScrollTop - (e.clientY - startY);
    });

    stage.addEventListener('pointerup', endPan);
    stage.addEventListener('pointercancel', endPan);
    stage.addEventListener('lostpointercapture', endPan);
    surface.cancelPan = endPan;
}

function _mapvHandleKeyDown(e, ctx) {
    if (!ctx || ctx.disposed || !ctx.loaded) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (!ctrl || e.altKey) return;
    const k = String(e.key || '').toLowerCase();
    if (k === 's' && !e.shiftKey && ctx.activeTab === 'ini' && ctx.iniMounted) {
        e.preventDefault();
        e.stopPropagation();
        saveActiveMapViewer(ctx.mountEl);
        return;
    }
    if (ctx.activeTab !== 'preview') return;
    const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (k === '0' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        _mapvApplyZoom(ctx, 'fit');
    } else if (k === '1' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        _mapvApplyZoom(ctx, 1);
    } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        e.stopPropagation();
        _mapvStepZoom(ctx, 1);
    } else if (e.key === '-') {
        e.preventDefault();
        e.stopPropagation();
        _mapvStepZoom(ctx, -1);
    }
}

function _mapvMountSurface(ctx, container, mode) {
    container.innerHTML = _mapvBuildSurfaceHtml(ctx);
    const d = _mapvQuerySurfaceDom(container);

    const surface = {
        mode,
        container,
        dom: d,
        resizeObserver: null,
        cancelPan: null
    };

    d.tabBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const next = btn.getAttribute('data-mapv-tab');
            _mapvSwitchTab(ctx, next, { persist: true });
        });
    });
    if (d.gotoIniBtn) {
        d.gotoIniBtn.addEventListener('click', () => {
            _mapvSwitchTab(ctx, 'ini', { persist: false });
        });
    }
    if (d.diffPill) {
        d.diffPill.addEventListener('click', async () => {
            if (!ctx.iniDirty || ctx.disposed) return;
            await _mapvSwitchTab(ctx, 'ini', { persist: false });
            if (!ctx.disposed && ctx.iniMounted && ctx.iniHostEl && typeof openActiveTextDiff === 'function') {
                openActiveTextDiff(ctx.iniHostEl, true);
            }
        });
    }

    // Mode switcher
    d.modeBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const next = btn.getAttribute('data-mapv-mode');
            if (!next || !_MAPV_VALID_MODES.has(next) || next === ctx.renderMode || btn.disabled) return;
            ctx.renderMode = next;
            _mapvPersistPrefs(ctx, { saveMode: true });
            _mapvRefreshAllChrome(ctx);
            _mapvRenderPreview(ctx);
        });
    });

    if (d.resSel) {
        d.resSel.addEventListener('change', () => {
            const val = Number.parseInt(d.resSel.value, 10);
            ctx.maxDimension = _MAPV_RESOLUTIONS.includes(val) ? val : 2048;
            ctx.maxWidth = 0;
            ctx.maxHeight = 0;
            saveDialogPref('mapPreview', { maxWidth: 0, maxHeight: 0 });
            _mapvRefreshAllChrome(ctx);
            _mapvRenderPreview(ctx);
        });
    }
    const scheduleMaxDimRender = () => {
        const mw = Math.max(0, Math.min(16384, Math.round(Number(d.maxWInput ? d.maxWInput.value : 0) || 0)));
        const mh = Math.max(0, Math.min(16384, Math.round(Number(d.maxHInput ? d.maxHInput.value : 0) || 0)));
        ctx.maxWidth = mw;
        ctx.maxHeight = mh;
        saveDialogPref('mapPreview', { maxWidth: mw, maxHeight: mh });
        if (ctx.maxDimTimer) clearTimeout(ctx.maxDimTimer);
        ctx.maxDimTimer = setTimeout(() => {
            ctx.maxDimTimer = null;
            if (!ctx.disposed && ctx.renderMode !== 'embedded') {
                _mapvRenderPreview(ctx);
            }
        }, 220);
    };
    if (d.maxWInput) {
        d.maxWInput.addEventListener('change', scheduleMaxDimRender);
    }
    if (d.maxHInput) {
        d.maxHInput.addEventListener('change', scheduleMaxDimRender);
    }
    if (d.cropBtn) {
        d.cropBtn.addEventListener('click', () => {
            ctx.cropMode = ctx.cropMode === 'full' ? 'local' : 'full';
            _mapvPersistPrefs(ctx);
            _mapvRefreshAllChrome(ctx);
            _mapvRenderPreview(ctx);
        });
    }

    if (d.profileSel) {
        d.profileSel.addEventListener('change', async () => {
            const val = d.profileSel.value;
            if (val === _MAPV_BROWSE_VALUE) {
                try {
                    const picked = await api.pickFolder({
                        defaultDir: ctx.customGameDir || (state && state.lastDir) || null
                    });
                    if (picked && !ctx.disposed) {
                        ctx.customGameDir = String(picked);
                        ctx.profileId = null;
                        _mapvRefreshAllChrome(ctx);
                        await _mapvProbeVfs(ctx, { silent: true });
                        if (!ctx.disposed && ctx.renderMode === 'terrain') {
                            await _mapvRenderPreview(ctx);
                        }
                        return;
                    }
                } catch (_) {}
                _mapvRefreshAllChrome(ctx);
                return;
            }
            if (val === '__custom__') return;
            ctx.customGameDir = null;
            ctx.profileId = val || null;
            _mapvRefreshAllChrome(ctx);
            await _mapvProbeVfs(ctx, { silent: true });
            if (!ctx.disposed && ctx.renderMode === 'terrain') {
                await _mapvRenderPreview(ctx);
            }
        });
    }

    if (d.engineSel) {
        d.engineSel.addEventListener('change', async () => {
            const val = d.engineSel.value;
            ctx.engineOverride = _MAPV_ENGINES.includes(val) ? val : 'auto';
            _mapvRefreshAllChrome(ctx);
            await _mapvProbeVfs(ctx, { silent: true });
            if (!ctx.disposed && ctx.renderMode !== 'embedded') {
                await _mapvRenderPreview(ctx);
            }
        });
    }

    if (d.vfsBtn) {
        d.vfsBtn.addEventListener('click', () => _mapvOpenVfsDetails(ctx));
    }
    if (d.missingPill) {
        d.missingPill.addEventListener('click', () => _mapvOpenVfsDetails(ctx));
    }
    if (d.missingObjPill) {
        d.missingObjPill.addEventListener('click', () => _mapvOpenVfsDetails(ctx));
    }

    d.layerBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            if (btn.disabled) return;
            const key = btn.getAttribute('data-mapv-layer');
            if (key === 'markers') ctx.showMarkers = !ctx.showMarkers;
            else if (key === 'lighting') ctx.showLighting = !ctx.showLighting;
            else if (key === 'ion') ctx.ionLighting = !ctx.ionLighting;
            else if (key === 'overlays') ctx.showOverlays = !ctx.showOverlays;
            else if (key === 'ore') ctx.showOre = !ctx.showOre;
            else if (key === 'smudges') ctx.showSmudges = !ctx.showSmudges;
            else if (key === 'bridges') ctx.drawBridges = !ctx.drawBridges;
            else if (key === 'grid') ctx.showGrid = !ctx.showGrid;
            else if (key === 'border') ctx.showLocalBorder = !ctx.showLocalBorder;
            else if (key === 'objects') ctx.showObjects = !ctx.showObjects;
            else if (key === 'buildings') ctx.showBuildings = !ctx.showBuildings;
            else if (key === 'trees') ctx.showTerrainObjects = !ctx.showTerrainObjects;
            else if (key === 'units') ctx.showUnits = !ctx.showUnits;
            else if (key === 'infantry') ctx.showInfantry = !ctx.showInfantry;
            else if (key === 'aircraft') ctx.showAircraft = !ctx.showAircraft;
            else if (key === 'shadows') ctx.showShadows = !ctx.showShadows;
            else if (key === 'lights') ctx.showAlphaLights = !ctx.showAlphaLights;
            else return;
            _mapvPersistPrefs(ctx);
            _mapvRefreshAllChrome(ctx);
            _mapvRenderPreview(ctx);
        });
    });

    if (d.bgBtn) {
        d.bgBtn.addEventListener('click', () => {
            const idx = _MAPV_BG_MODES.indexOf(ctx.bgMode);
            ctx.bgMode = _MAPV_BG_MODES[(idx + 1) % _MAPV_BG_MODES.length];
            _mapvPersistPrefs(ctx);
            _mapvRefreshAllChrome(ctx);
        });
    }
    if (d.zoomSlot) {
        const initPct = ctx.zoom === 'fit' ? 100 : Math.round((Number(ctx.zoom) || 1) * 100);
        surface.zoomCtrl = createZoomStepper({
            min: _MAPV_ZOOM_MIN_PCT,
            max: _MAPV_ZOOM_MAX_PCT,
            step: _MAPV_ZOOM_STEP_PCT,
            value: initPct,
            showFit: true,
            onChange: (pct) => _mapvApplyZoom(ctx, Math.round(pct) / 100),
            onFit: () => _mapvApplyZoom(ctx, 'fit')
        });
        d.zoomSlot.appendChild(surface.zoomCtrl.el);
    }

    if (d.refreshBtn) {
        d.refreshBtn.addEventListener('click', () => _mapvReloadSessionAndPreview(ctx));
    }
    if (d.exportBtn) {
        d.exportBtn.addEventListener('click', () => _mapvRunExportDialog(ctx));
    }
    if (d.injectBtn) {
        d.injectBtn.addEventListener('click', () => _mapvRunInjectDialog(ctx));
    }

    // Ctrl+Wheel zoom (normal docked wheel scrolls .inspector-body naturally)
    if (d.stage) {
        d.stage.addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                _mapvStepZoom(ctx, e.deltaY < 0 ? 1 : -1);
            }
        }, { passive: false });
        _mapvBindStagePan(surface);
        if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(() => {
                if (ctx.disposed) return;
                if (ctx.zoom === 'fit') {
                    _mapvBlitToSurface(surface, ctx);
                } else if (d.canvas && !d.canvas.hidden) {
                    snapElementToPixel(d.canvas);
                }
            });
            ro.observe(d.stage);
            surface.resizeObserver = ro;
        }
        surface.unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
            if (ctx.disposed) return;
            if (dprChanged) {
                _mapvBlitToSurface(surface, ctx);
            } else if (d.canvas && !d.canvas.hidden) {
                snapElementToPixel(d.canvas);
            }
        });
    }

    if (d.root) {
        d.root.addEventListener('keydown', (e) => _mapvHandleKeyDown(e, ctx));
    }

    _mapvRefreshSurfaceChrome(surface, ctx);
    _mapvBlitToSurface(surface, ctx);
    refreshTooltips(container);
    return surface;
}

/* ==========================================================================
   INSPECTOR ENTRY POINT & VIEWER REGISTRY REGISTRATION
   ========================================================================== */

function _mapvRenderInspector(pane, entry, mountEl, opts = {}) {
    const isPip = Boolean(opts && opts.mode === 'pip');
    if (!pane || !entry || !mountEl) {
        if (!isPip) cleanupMapInspector();
        return () => {};
    }
    const target = _mapvBuildTarget(pane, entry);
    if (!target) return () => {};

    const looseKey = _mapvLooseKey(pane.location, entry.name);

    // Rebind live session across docked self-save / export reloadPane
    if (!isPip && _mapvPendingRebind.has(looseKey)) {
        const existing = _mapvPendingRebind.get(looseKey);
        _mapvPendingRebind.delete(looseKey);
        if (existing && existing.loaded && existing.sessionId) {
            if (_mapvDockedMountEl && _mapvDockedMountEl !== mountEl) {
                _mapvInstances.delete(_mapvDockedMountEl);
            }
            existing.pane = pane;
            existing.entry = entry;
            existing.destLocation = cloneLocation(pane.location);
            existing.isBag = isBagLocation(pane.location);
            existing.fileName = String(entry.name || existing.fileName);
            existing.target = target;
            existing.mountEl = mountEl;
            existing.disposed = false;
            existing.rebindInProgress = false;
            if (opts && typeof opts.onDirtyChange === 'function') {
                existing.onDirtyChange = opts.onDirtyChange;
            }
            if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
                try {
                    opts.onRegisterDirtyCheck(() => hasUnsavedMapChanges(mountEl));
                } catch (_) {}
            }
            _mapvInstances.set(mountEl, existing);
            _mapvDockedMountEl = mountEl;
            existing.inlineSurface = _mapvMountSurface(existing, mountEl, 'docked');
            if (existing.activeTab === 'ini') {
                _mapvEnsureIniMounted(existing);
            }
            return () => cleanupMapInspector(mountEl);
        }
    }

    cleanupMapInspector(mountEl);
    if (!isPip && _mapvDockedMountEl && _mapvDockedMountEl !== mountEl) {
        cleanupMapInspector(_mapvDockedMountEl);
    }

    const prefs = _mapvReadPrefs();
    const keepIniAfterSave = !isPip && _mapvConsumeRecentIniTab(looseKey);
    const seq = ++_mapvSeqCounter;
    const ctx = {
        seq,
        isPip,
        isDocked: !isPip,
        disposed: false,
        rebindInProgress: false,
        loaded: false,
        pane,
        entry,
        mountEl,
        destLocation: cloneLocation(pane.location),
        isBag: isBagLocation(pane.location),
        fileName: String(entry.name || ''),
        target,
        sessionId: null,
        info: null,
        profiles: [],
        activeTab: keepIniAfterSave ? 'ini' : prefs.defaultTab,
        prefPreviewMode: prefs.previewMode,
        renderMode: 'terrain',
        engineOverride: 'auto',
        profileId: null,
        customGameDir: null,
        cropMode: prefs.cropMode,
        maxDimension: 2048,
        maxWidth: prefs.maxWidth,
        maxHeight: prefs.maxHeight,
        maxDimTimer: null,
        showMarkers: prefs.showMarkers,
        showLighting: prefs.showLighting,
        ionLighting: false,
        showOverlays: prefs.showOverlays,
        showOre: true,
        showSmudges: prefs.showSmudges,
        drawBridges: true,
        showGrid: false,
        showLocalBorder: false,
        showObjects: prefs.showObjects,
        showBuildings: true,
        showTerrainObjects: true,
        showInfantry: true,
        showUnits: true,
        showAircraft: true,
        showShadows: prefs.showShadows,
        showAlphaLights: prefs.showAlphaLights,
        bgMode: prefs.bgMode,
        zoom: 'fit',
        vfsProbe: null,
        probingVfs: false,
        probeSeq: 0,
        rendering: false,
        renderSeq: 0,
        renderStats: null,
        renderError: '',
        busyAction: false,
        previewCanvas: null,
        previewWidth: 0,
        previewHeight: 0,
        inlineSurface: null,
        iniMounted: false,
        iniHostEl: null,
        iniCleanup: null,
        iniIntentCleanup: null,
        iniDirty: false,
        iniDirtyCheck: null,
        iniSaveIntent: false,
        iniSavedSincePreview: false,
        pipKeyHost: null,
        pipKeyHandler: null,
        onDirtyChange: (opts && typeof opts.onDirtyChange === 'function') ? opts.onDirtyChange : null,
        onSessionId: (opts && typeof opts.onSessionId === 'function') ? opts.onSessionId : null
    };

    if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
        try {
            opts.onRegisterDirtyCheck(() => hasUnsavedMapChanges(mountEl));
        } catch (_) {}
    }

    if (isPip) {
        const pipWin = (mountEl.closest ? mountEl.closest('.pip-window') : null) || window;
        const onPipKey = (e) => {
            if (ctx.disposed || !ctx.loaded) return;
            if (!document.contains(mountEl) || (mountEl.closest && mountEl.closest('[hidden]'))) return;
            if (e.target && e.target.closest && e.target.closest('.modal-overlay')) return;
            const ctrl = e.ctrlKey || e.metaKey;
            if (ctrl && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 's') {
                if (ctx.activeTab === 'ini' && ctx.iniMounted) {
                    e.preventDefault();
                    e.stopPropagation();
                    saveActiveMapViewer(mountEl);
                }
            }
        };
        pipWin.addEventListener('keydown', onPipKey);
        ctx.pipKeyHost = pipWin;
        ctx.pipKeyHandler = onPipKey;
    }

    _mapvInstances.set(mountEl, ctx);
    if (!isPip) {
        _mapvDockedMountEl = mountEl;
    }

    const isStale = () => ctx.disposed || _mapvInstances.get(mountEl) !== ctx || ctx.seq !== seq || !document.contains(mountEl);
    mountEl.innerHTML = `<div class="mapv-stage-empty"><div class="mapv-spinner" aria-hidden="true"></div><span>${escapeHtml(t('mapv_loading'))}</span></div>`;

    (async () => {
        let info;
        try {
            info = await api.openMapSession({
                target,
                location: cloneLocation(pane.location)
            });
        } catch (err) {
            if (isStale()) return;
            const detail = err && err.message ? err.message : t('mapv_load_error');
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(detail)}</div>`;
            return;
        }
        if (isStale()) {
            if (info && info.sessionId) {
                api.closeMapSession({ sessionId: info.sessionId }).catch(() => {});
            }
            return;
        }

        ctx.sessionId = info.sessionId;
        ctx.info = info;
        ctx.profiles = _mapvCollectProfiles(info);
        ctx.profileId = info.suggestedProfileId || null;
        ctx.renderMode = _mapvResolveInitialMode(ctx.prefPreviewMode, info);
        ctx.ionLighting = false;
        ctx.loaded = true;

        if (typeof ctx.onSessionId === 'function' && ctx.sessionId) {
            try {
                ctx.onSessionId('map', ctx.sessionId);
            } catch (_) {}
        }

        ctx.inlineSurface = _mapvMountSurface(ctx, mountEl, isPip ? 'pip' : 'docked');
        if (ctx.activeTab === 'ini') {
            _mapvEnsureIniMounted(ctx);
            _mapvProbeVfs(ctx, { silent: true });
        } else {
            _mapvProbeVfs(ctx, { silent: true });
            await _mapvRenderPreview(ctx);
        }
    })();

    return () => cleanupMapInspector(mountEl);
}

/* ==========================================================================
   MULTI-MAP BATCH PREVIEW GENERATOR (INLINE INSPECTOR PANEL)
   ========================================================================== */

export function renderBatchMapInspector(pane, entries, mountEl, opts = {}) {
    if (!pane || !Array.isArray(entries) || entries.length === 0 || !mountEl) return () => {};
    cleanupMapInspector(mountEl);

    const mapEntries = entries.filter((e) => _mapvIsMapEntry(e, pane));
    if (mapEntries.length === 0) return () => {};

    const isBag = isBagLocation(pane.location);
    const defaultDest = isBag
        ? (pane.location && pane.location.parent ? cloneLocation(pane.location.parent) : null)
        : cloneLocation(pane.location);
    const partner = _mapvGetPartnerPaneFor(pane);
    const safePartner = (partner && partner.location && !isBagLocation(partner.location))
        ? cloneLocation(partner.location)
        : null;

    const saved = getDialogPref('mapBatch', {
        mode: 'terrain',
        cropMode: 'local',
        maxWidth: 0,
        maxHeight: 0,
        format: 'png',
        jpgQuality: 92,
        conflictPolicy: 'rename'
    });
    let mode = saved.mode === 'embedded' ? 'embedded' : 'terrain';
    let cropMode = saved.cropMode === 'full' ? 'full' : 'local';
    let format = saved.format === 'jpg' ? 'jpg' : 'png';
    const initMaxW = Math.max(0, Math.min(16384, Math.round(Number(saved.maxWidth) || 0)));
    const initMaxH = Math.max(0, Math.min(16384, Math.round(Number(saved.maxHeight) || 0)));
    const initQuality = Math.max(60, Math.min(100, Math.round(Number(saved.jpgQuality) || 92)));
    const initPolicy = saved.conflictPolicy === 'overwrite' ? 'overwrite' : 'rename';

    const listRowsHtml = mapEntries.map((entry, idx) => `
        <div class="mapv-batch-row" data-batch-row="${idx}">
            <span class="mapd-vfs-name">${escapeHtml(entry.name || '')}</span>
            <span class="mapv-batch-status" data-batch-status="${idx}">—</span>
        </div>
    `).join('');

    mountEl.innerHTML = `
        <div class="mapv-batch" data-mapv-batch>
            <div class="mapv-batch-head">
                <span>${escapeHtml(t('map_batch_title'))}</span>
                <span class="mapv-badge">${escapeHtml(t('map_batch_selected', { count: mapEntries.length }))}</span>
            </div>
            <div class="mapv-batch-form">
                <div class="form-row">
                    <label class="form-label">${escapeHtml(t('mapd_mode_label'))}</label>
                    <div class="form-control">
                        <div class="mapd-seg-group" role="radiogroup">
                            <button type="button" class="mapd-seg-btn${mode === 'terrain' ? ' active' : ''}" data-batch-mode="terrain">${escapeHtml(t('mapd_mode_terrain'))}</button>
                            <button type="button" class="mapd-seg-btn${mode === 'embedded' ? ' active' : ''}" data-batch-mode="embedded">${escapeHtml(t('mapd_mode_embedded'))}</button>
                        </div>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label">${escapeHtml(t('mapd_crop_label'))}</label>
                    <div class="form-control">
                        <div class="mapd-seg-group" role="radiogroup">
                            <button type="button" class="mapd-seg-btn${cropMode === 'local' ? ' active' : ''}" data-batch-crop="local">${escapeHtml(t('mapd_crop_local'))}</button>
                            <button type="button" class="mapd-seg-btn${cropMode === 'full' ? ' active' : ''}" data-batch-crop="full">${escapeHtml(t('mapd_crop_full'))}</button>
                        </div>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label">${escapeHtml(t('mapd_res_label'))}</label>
                    <div class="form-control">
                        <div class="mapv-maxdim-group" data-tooltip="${escapeHtml(t('map_max_dim_hint'))}">
                            <span>${escapeHtml(t('map_max_width'))}</span>
                            <input type="number" class="input-dark mono" data-batch-max-w min="0" max="16384" step="64" value="${initMaxW}">
                            <span>${escapeHtml(t('map_max_height'))}</span>
                            <input type="number" class="input-dark mono" data-batch-max-h min="0" max="16384" step="64" value="${initMaxH}">
                        </div>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label">${escapeHtml(t('mapd_fmt_label'))}</label>
                    <div class="form-control">
                        <div class="mapd-seg-group" role="radiogroup">
                            <button type="button" class="mapd-seg-btn${format === 'png' ? ' active' : ''}" data-batch-fmt="png">${escapeHtml(t('mapd_fmt_png'))}</button>
                            <button type="button" class="mapd-seg-btn${format === 'jpg' ? ' active' : ''}" data-batch-fmt="jpg">${escapeHtml(t('mapd_fmt_jpg'))}</button>
                        </div>
                    </div>
                </div>
                <div class="form-row" data-batch-q-row${format === 'jpg' ? '' : ' hidden'}>
                    <label class="form-label" for="mapvBatchQuality">${escapeHtml(t('mapd_jpg_quality'))}</label>
                    <div class="form-control">
                        <div class="mapd-slider-row">
                            <input type="range" id="mapvBatchQuality" min="60" max="100" step="1" value="${initQuality}">
                            <span class="mapd-slider-val" data-batch-q-val>${initQuality}%</span>
                        </div>
                    </div>
                </div>
                ${_dlgRenderDestPickerHtml('mapvBatch', defaultDest, safePartner)}
                <div class="form-row">
                    <label class="form-label" for="mapvBatchConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                    <div class="form-control">
                        <select id="mapvBatchConflict" class="select-dark">
                            <option value="rename"${initPolicy === 'rename' ? ' selected' : ''}>${escapeHtml(t('tmpv_dlg_conflict_rename'))}</option>
                            <option value="overwrite"${initPolicy === 'overwrite' ? ' selected' : ''}>${escapeHtml(t('tmpv_dlg_conflict_overwrite'))}</option>
                        </select>
                    </div>
                </div>
                <div class="dialog-error-msg" data-batch-err></div>
            </div>
            <div class="mapv-batch-progress" data-batch-progress hidden>
                <div class="mapv-batch-bar" data-batch-bar></div>
            </div>
            <div class="mapv-batch-actions">
                <button type="button" class="btn btn-cancel btn-sm" data-batch-cancel hidden>${escapeHtml(t('dlg_btn_cancel'))}</button>
                <button type="button" class="btn btn-accent btn-sm" data-batch-run>${ICONS.download || ''}<span>${escapeHtml(t('map_batch_run'))}</span></button>
            </div>
            <div class="mapv-batch-list" data-batch-list>${listRowsHtml}</div>
        </div>
    `;

    const rootEl = mountEl.querySelector('[data-mapv-batch]');
    const maxWInput = mountEl.querySelector('[data-batch-max-w]');
    const maxHInput = mountEl.querySelector('[data-batch-max-h]');
    const qRow = mountEl.querySelector('[data-batch-q-row]');
    const qInput = mountEl.querySelector('#mapvBatchQuality');
    const qVal = mountEl.querySelector('[data-batch-q-val]');
    const conflictSel = mountEl.querySelector('#mapvBatchConflict');
    const errEl = mountEl.querySelector('[data-batch-err]');
    const progressWrap = mountEl.querySelector('[data-batch-progress]');
    const progressBar = mountEl.querySelector('[data-batch-bar]');
    const cancelBtn = mountEl.querySelector('[data-batch-cancel]');
    const runBtn = mountEl.querySelector('[data-batch-run]');

    let running = false;
    let cancelled = false;
    let getDest = () => defaultDest;

    const persistBatchPrefs = () => {
        saveDialogPref('mapBatch', {
            mode,
            cropMode,
            maxWidth: Math.max(0, Math.min(16384, Math.round(Number(maxWInput ? maxWInput.value : 0) || 0))),
            maxHeight: Math.max(0, Math.min(16384, Math.round(Number(maxHInput ? maxHInput.value : 0) || 0))),
            format,
            jpgQuality: Math.max(60, Math.min(100, Math.round(Number(qInput ? qInput.value : 92) || 92))),
            conflictPolicy: conflictSel && conflictSel.value === 'overwrite' ? 'overwrite' : 'rename'
        });
    };

    const syncUi = () => {
        const isEmb = mode === 'embedded';
        mountEl.querySelectorAll('[data-batch-mode]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-batch-mode') === mode);
            b.disabled = running;
        });
        mountEl.querySelectorAll('[data-batch-crop]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-batch-crop') === cropMode);
            b.disabled = running || isEmb;
        });
        mountEl.querySelectorAll('[data-batch-fmt]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-batch-fmt') === format);
            b.disabled = running;
        });
        if (maxWInput) maxWInput.disabled = running || isEmb;
        if (maxHInput) maxHInput.disabled = running || isEmb;
        if (qRow) qRow.hidden = format !== 'jpg';
        if (qInput) qInput.disabled = running || format !== 'jpg';
        if (conflictSel) conflictSel.disabled = running;
        if (cancelBtn) cancelBtn.hidden = !running;
        if (runBtn) runBtn.disabled = running || !getDest() || isBagLocation(getDest());
    };

    getDest = _dlgBindDestPicker(rootEl, 'mapvBatch', defaultDest, safePartner, syncUi);

    mountEl.querySelectorAll('[data-batch-mode]').forEach((b) => {
        b.addEventListener('click', () => {
            if (running) return;
            mode = b.getAttribute('data-batch-mode') === 'embedded' ? 'embedded' : 'terrain';
            persistBatchPrefs();
            syncUi();
        });
    });
    mountEl.querySelectorAll('[data-batch-crop]').forEach((b) => {
        b.addEventListener('click', () => {
            if (running || b.disabled) return;
            cropMode = b.getAttribute('data-batch-crop') === 'full' ? 'full' : 'local';
            persistBatchPrefs();
            syncUi();
        });
    });
    mountEl.querySelectorAll('[data-batch-fmt]').forEach((b) => {
        b.addEventListener('click', () => {
            if (running) return;
            format = b.getAttribute('data-batch-fmt') === 'jpg' ? 'jpg' : 'png';
            persistBatchPrefs();
            syncUi();
        });
    });
    if (qInput) {
        qInput.addEventListener('input', () => {
            if (qVal) qVal.textContent = `${Math.max(60, Math.min(100, Math.round(Number(qInput.value) || 92)))}%`;
        });
        qInput.addEventListener('change', persistBatchPrefs);
    }
    if (maxWInput) maxWInput.addEventListener('change', persistBatchPrefs);
    if (maxHInput) maxHInput.addEventListener('change', persistBatchPrefs);
    if (conflictSel) conflictSel.addEventListener('change', persistBatchPrefs);

    if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
            cancelled = true;
            cancelBtn.disabled = true;
        });
    }

    if (runBtn) {
        runBtn.addEventListener('click', () => {
            const destLoc = getDest();
            if (!destLoc || isBagLocation(destLoc)) {
                if (errEl) errEl.textContent = destLoc ? t('tmpv_err_bag_ro') : t('dlg_media_err_no_dest');
                return;
            }
            if (errEl) errEl.textContent = '';
            persistBatchPrefs();

            const mwVal = Math.max(0, Math.min(16384, Math.round(Number(maxWInput ? maxWInput.value : 0) || 0)));
            const mhVal = Math.max(0, Math.min(16384, Math.round(Number(maxHInput ? maxHInput.value : 0) || 0)));
            const jpgQuality = Math.max(60, Math.min(100, Math.round(Number(qInput ? qInput.value : 92) || 92)));
            const overwrite = Boolean(conflictSel && conflictSel.value === 'overwrite');
            const ext = format === 'jpg' ? '.jpg' : '.png';
            const prefs = _mapvReadPrefs();
            const isMulti = mapEntries.length > 1;

            let settledCount = 0;
            let okCount = 0;
            let failCount = 0;
            let queuedCount = 0;

            for (let i = 0; i < mapEntries.length; i++) {
                const entry = mapEntries[i];
                const target = _mapvBuildTarget(pane, entry);
                if (!target) continue;

                const statusEl = mountEl.querySelector(`[data-batch-status="${i}"]`);
                if (statusEl) {
                    statusEl.className = 'mapv-batch-status is-run';
                    statusEl.textContent = t('tasks_status_queued');
                }

                const { stem } = _dlgSplitStemExt(entry.name || 'map');
                const outName = `${stem || 'map'}${ext}`;
                const request = {
                    mode,
                    engine: 'auto',
                    profileId: null,
                    customGameDir: null,
                    cropMode,
                    maxDimension: (mwVal > 0 || mhVal > 0) ? 0 : 2048,
                    maxWidth: mwVal > 0 ? mwVal : null,
                    maxHeight: mhVal > 0 ? mhVal : null,
                    showMarkers: prefs.showMarkers,
                    showLighting: prefs.showLighting,
                    ionLighting: false,
                    showOverlays: prefs.showOverlays,
                    showOre: true,
                    showSmudges: prefs.showSmudges,
                    showGrid: false,
                    showLocalBorder: false,
                    drawBridges: true,
                    showObjects: prefs.showObjects,
                    showBuildings: true,
                    showTerrainObjects: true,
                    showInfantry: true,
                    showUnits: true,
                    showAircraft: true,
                    showShadows: prefs.showShadows,
                    showAlphaLights: prefs.showAlphaLights,
                    preferBuiltinPalette: false
                };

                const taskId = enqueueMapExportTask({
                    fileName: entry.name || 'map',
                    target,
                    sourceLocation: cloneLocation(pane.location),
                    sessionId: null,
                    request,
                    format,
                    jpgQuality: format === 'jpg' ? jpgQuality : null,
                    dest: {
                        location: cloneLocation(destLoc),
                        fileName: outName,
                        overwrite
                    },
                    expectedDestGeneration: _mapvFindExpectedGeneration(destLoc, pane),
                    sourcePaneId: pane ? pane.id : null,
                    suppressToast: isMulti,
                    quiet: true,
                    openDrawerIfIdle: false,
                    onSettled: (outcome) => {
                        settledCount += 1;
                        if (outcome && outcome.status === 'done') {
                            okCount += 1;
                            if (statusEl && document.contains(statusEl)) {
                                statusEl.className = 'mapv-batch-status is-ok';
                                statusEl.textContent = outcome.savedName || outName;
                            }
                        } else if (outcome && outcome.status === 'error') {
                            failCount += 1;
                            if (statusEl && document.contains(statusEl)) {
                                statusEl.className = 'mapv-batch-status is-err';
                                statusEl.textContent = outcome.error ? String(outcome.error).slice(0, 64) : t('mapv_export_error');
                            }
                        } else if (statusEl && document.contains(statusEl)) {
                            statusEl.className = 'mapv-batch-status';
                            statusEl.textContent = t('tasks_status_cancelled');
                        }
                        if (progressBar && document.contains(progressBar)) {
                            progressBar.style.width = `${Math.round((settledCount / Math.max(1, queuedCount)) * 100)}%`;
                        }
                        if (isMulti && settledCount >= queuedCount && (okCount > 0 || failCount > 0)) {
                            showNotification(
                                t('map_batch_done', { ok: okCount, failed: failCount }),
                                failCount > 0 ? 'warning' : 'success',
                                4200
                            );
                        }
                    }
                });
                if (taskId) queuedCount += 1;
            }

            if (queuedCount > 0) {
                if (!findTasksPipWindow()) {
                    setDrawerMode('tasks', { open: true });
                } else {
                    showNotification(
                        t('tasks_queued_toast', { name: mapEntries[0].name || 'map', count: getActiveTaskCount() }),
                        'info',
                        3200
                    );
                }
            }
        });
    }

    syncUi();
    refreshTooltips(mountEl);
    return () => {
        cancelled = true;
    };
}

export function registerMapViewer() {
    registerViewer({
        id: 'map',
        priority: 22,
        labelKey: 'viewer_label_map',
        inspectAsSelectable: true,
        canHandle(entry, pane) {
            return _mapvIsMapEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _mapvRenderInspector(pane, entry, mountEl, opts);
        },
        cleanup: cleanupMapInspector,
        getRowIconKey() {
            return 'locate';
        },
        onDoubleClick(pane) {
            return _mapvOpenInspectorForEntry(pane);
        }
    });
}
