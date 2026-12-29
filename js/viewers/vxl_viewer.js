/**
 * Advanced MIX Editor — VXL / HVA / VPL 3D Inspector, Exporter & Editor Module
 * Registers three ViewerRegistry handlers:
 *   - 'vxl' (priority 25): interactive WebGL2/Canvas2D 3D voxel assembly inspector
 *   - 'hva' (priority 24): animation inspector (reverse-paired 3D preview or bone axes)
 *   - 'vpl' (priority 23): 256xN voxel shading lookup table & luminance curve inspector
 */

import {
    ICONS,
    VXL_EXTENSIONS,
    HVA_EXTENSIONS,
    VPL_EXTENSIONS,
    SHP_FPS_PRESETS,
    SHP_REMAP_SWATCHES
} from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import { getActionTooltip, getPalettePillTooltip } from '../core/hotkeys.js';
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
    formatBytes,
    savePersistedState,
    getDialogPref,
    saveDialogPref,
    paletteTargetKey,
    rememberViewerPalette,
    clearRememberedViewerPalette,
    getRememberedViewerPalette,
    consumeExplicitActivePalette
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    hideAllPopups,
    showContextMenu,
    toggleInspectorDrawer,
    getDevicePixelRatio,
    watchDevicePixelRatio
} from '../core/ui.js';
import {
    _dlgIsBuiltinPaletteTarget,
    _dlgIsBuiltinPalette,
    _dlgNormalizeGameTag,
    _dlgBuiltinGameTag,
    _dlgBuiltinGroupLabel,
    _dlgBuiltinGameMatchRank,
    _dlgFormatBuiltinBadgeText,
    _dlgRenderPaletteOriginBadgeHtml,
    _dlgRenderGroupedPaletteRows,
    _dlgPaletteTargetKey,
    _dlgPaletteEntryKey,
    _dlgValidateFileName,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker,
    _dlgRenderPalettePickerHtml,
    _dlgBindPalettePicker
} from '../dialogs/dialog_base.js';
import {
    showVxlTurntableDialog,
    showVxlRenderToShpDialog,
    showVxlExportGeoDialog,
    showVxlQuickEditDialog,
    showHvaEditDialog,
    showVxlBatchAuditDialog,
    showVxlProgressModal,
    showCreateVplDialog,
    showVxlImportSectionsDialog
} from '../dialogs/vxl_dialogs.js';
import {
    joinDiskPath,
    handleSwapLockedResult
} from '../explorer/operations.js';
import { reloadPane, renderInspectorSlot } from '../explorer/pane.js';
import {
    registerViewer,
    buildInspectorFileMetaRows,
    renderInspectorFileMetaCardHtml
} from './registry.js';
import {
    VXL_BG_MODES,
    VXL_LIGHT_PRESETS,
    createVxlRenderer,
    vxlParsePartMeshBinary,
    vxlParseVplBinary,
    vxlInterpMatrix3x4,
    vxlApplyRemapToPalette,
    vxlBytesToBase64
} from './vxl_renderer.js';

const _VXLV_CONTEXT_ORIGIN_KINDS = new Set([
    'currentMix', 'parentMix', 'currentDir', 'siblingMix', 'partner', 'external'
]);
const _VXLV_DEFAULT_PAL_NAMES = [
    'unittem.pal', 'unitsno.pal', 'uniturb.pal', 'unitubn.pal', 'unitlun.pal', 'unitdes.pal',
    'temperat.pal', 'anim.pal', 'cameo.pal', 'isotem.pal', 'snow.pal', 'urban.pal'
];
const _VXLV_SECTION_DOT_COLORS = [
    '#00f2ad', '#3db8ff', '#ffc73d', '#fa6b85',
    '#b885ff', '#6bf25c', '#ff8f3d', '#47f0f0',
    '#ff7adb', '#c7f24d', '#8aa8ff', '#f2ad85'
];
const _VXLV_ISO_GRIDS = ['off', 'ts', 'ra2'];
const _VXLV_VIEW_MODES = ['color', 'normals', 'depth', 'sections', 'shadow'];
const _VXLV_MAX_PAL_CACHE = 48;
const _VXLV_MAX_VPL_CACHE = 16;

const _vxlvInstances = new WeakMap();
let _vxlvDockedMountEl = null;
let _vxlvSeqCounter = 0;
let _vxlvPopoverOwnerCtx = null;
let _vxlvPopoverAnchorEl = null;
let _vxlvNormalTables = null;
let _vxlvActiveVplOverride = null; // { name, originLabel, target }
let _vxlvDiscoveredPalettes = [];
let _vxlvLastDiscoveredKey = '';
let _vxlvPopoverEl = null;
let _vxlvPopoverGlobalBound = false;
let _vxlvAoQuality = 'low';
const _vxlvPalCache = new Map();
const _vxlvVplCache = new Map();

function _vxlvGetDockedCtx() {
    if (!_vxlvDockedMountEl || !document.contains(_vxlvDockedMountEl)) return null;
    const rec = _vxlvInstances.get(_vxlvDockedMountEl);
    return (rec && !rec.disposed) ? rec.ctx : null;
}

function _vxlvBeginMount(mountEl, opts = {}) {
    const isPip = Boolean(opts && opts.mode === 'pip');
    if (_vxlvInstances.has(mountEl)) {
        cleanupVxlInspector(mountEl);
    }
    if (!isPip && _vxlvDockedMountEl && _vxlvDockedMountEl !== mountEl) {
        cleanupVxlInspector(_vxlvDockedMountEl);
    }
    const rec = {
        seq: ++_vxlvSeqCounter,
        isPip,
        disposed: false,
        ctx: null,
        cleanup: null,
        sessionId: null
    };
    _vxlvInstances.set(mountEl, rec);
    if (!isPip) {
        _vxlvDockedMountEl = mountEl;
    }
    return rec;
}

function _vxlvCreateResilientRenderer(initialCanvas, initialOpts, hooks = {}) {
    let activeCanvas = initialCanvas;
    let current = createVxlRenderer(activeCanvas, initialOpts);
    let disposed = false;
    let fellBack = false;
    let onContextLost = null;

    const detachLossListener = () => {
        if (activeCanvas && onContextLost) {
            activeCanvas.removeEventListener('webglcontextlost', onContextLost, false);
        }
        onContextLost = null;
    };

    const switchToCanvas2d = () => {
        if (disposed || fellBack) return;
        if (typeof hooks.isStale === 'function' && hooks.isStale()) return;
        fellBack = true;
        detachLossListener();

        const snapState = (current && typeof current.getState === 'function')
            ? current.getState()
            : { ...initialOpts };
        try { current.dispose(); } catch (_) {}

        const freshCanvas = document.createElement('canvas');
        freshCanvas.className = activeCanvas.className;
        if (activeCanvas.hasAttribute('style')) {
            freshCanvas.setAttribute('style', activeCanvas.getAttribute('style') || '');
        }
        for (let i = 0; i < activeCanvas.attributes.length; i++) {
            const attr = activeCanvas.attributes[i];
            if (attr.name.startsWith('data-')) {
                freshCanvas.setAttribute(attr.name, attr.value);
            }
        }
        freshCanvas.width = activeCanvas.width || 1;
        freshCanvas.height = activeCanvas.height || 1;
        // Lock the replacement canvas to a 2D context so createVxlRenderer uses software rendering.
        try { freshCanvas.getContext('2d', { willReadFrequently: true }); } catch (_) {}

        if (activeCanvas.parentNode) {
            activeCanvas.parentNode.replaceChild(freshCanvas, activeCanvas);
        }
        activeCanvas = freshCanvas;
        current = createVxlRenderer(activeCanvas, snapState);

        if (typeof hooks.onFallback === 'function') {
            hooks.onFallback(current, activeCanvas);
        }
        try {
            current.resize();
            current.render();
        } catch (_) {}
    };

    if (current.getBackend() === 'webgl2') {
        onContextLost = (e) => {
            e.preventDefault();
            switchToCanvas2d();
        };
        activeCanvas.addEventListener('webglcontextlost', onContextLost, false);
    }

    return new Proxy({}, {
        get(_target, prop) {
            if (prop === 'dispose') {
                return () => {
                    disposed = true;
                    detachLossListener();
                    if (current && typeof current.dispose === 'function') {
                        current.dispose();
                    }
                };
            }
            if (prop === 'getCanvas') {
                return () => activeCanvas;
            }
            const val = current[prop];
            return typeof val === 'function' ? val.bind(current) : val;
        }
    });
}

/* ==========================================================================
   ENTRY CLASSIFICATION, TARGETS & PREFERENCE HELPERS
   ========================================================================== */

function _vxlvExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _vxlvSplitStem(name) {
    const s = String(name || 'model');
    const dot = s.lastIndexOf('.');
    return dot > 0 ? s.slice(0, dot) : s;
}

function _vxlvIsVxlEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    if (String(entry.fileType || '').toUpperCase() === 'VXL') return true;
    return VXL_EXTENSIONS.has(_vxlvExtNoDot(entry.name));
}

function _vxlvIsHvaEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    if (String(entry.fileType || '').toUpperCase() === 'HVA') return true;
    return HVA_EXTENSIONS.has(_vxlvExtNoDot(entry.name));
}

function _vxlvIsVplEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    if (String(entry.fileType || '').toUpperCase() === 'VPL') return true;
    return VPL_EXTENSIONS.has(_vxlvExtNoDot(entry.name));
}

function _vxlvReadSectionToolsPrefs() {
    const raw = getDialogPref('vxlSectionTools', {
        syncHva: true,
        autoReadTurretOffset: false
    });
    return {
        syncHva: raw && raw.syncHva !== false,
        autoReadTurretOffset: Boolean(raw && raw.autoReadTurretOffset === true)
    };
}

function _vxlvSaveSectionToolsPrefs(patch) {
    const cur = _vxlvReadSectionToolsPrefs();
    const next = Object.assign({}, cur, patch || {});
    saveDialogPref('vxlSectionTools', next);
    return next;
}

function _vxlvCollectCandidateVxlSources(pane, currentEntry, currentTarget, assembly) {
    const out = [];
    const seen = new Set();
    const selfKey = _vxlvTargetKey(currentTarget);
    if (selfKey) seen.add(selfKey);

    const pushCandidate = (name, originLabel, targetObj, loc) => {
        if (!name || !targetObj) return;
        const k = _vxlvTargetKey(targetObj);
        if (!k || seen.has(k)) return;
        seen.add(k);
        out.push({
            name,
            originLabel,
            label: originLabel ? `${name} (${originLabel})` : name,
            target: targetObj,
            location: loc ? cloneLocation(loc) : null
        });
    };

    if (assembly && Array.isArray(assembly.parts)) {
        assembly.parts.forEach((pt, idx) => {
            if (idx === 0 || !pt || !pt.target) return;
            const resolved = _vxlvResolveTargetDest(pt.target, pt.name);
            pushCandidate(
                pt.name,
                pt.originLabel || pt.role || 'assembly',
                pt.target,
                resolved ? resolved.destLocation : pane.location
            );
        });
    }

    const addFromPane = (p, originTag) => {
        if (!p || !p.location || isBagLocation(p.location) || !Array.isArray(p.entries)) return;
        const vxls = p.entries
            .filter((e) => _vxlvIsVxlEntry(e, p))
            .slice()
            .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
        vxls.forEach((e) => {
            const tgt = _vxlvBuildTarget(p, e);
            if (tgt) pushCandidate(e.name, originTag, tgt, p.location);
        });
    };

    addFromPane(pane, isMixLocation(pane && pane.location) ? t('vxl_imp_origin_same_mix') : t('vxl_imp_origin_same_dir'));
    const partner = getPartnerPane(pane);
    if (partner && partner !== pane) {
        addFromPane(partner, t('vxl_imp_origin_partner'));
    }
    return out;
}

function _vxlvBuildTarget(pane, entry) {
    if (!pane || !pane.location || !entry) return null;
    if (isMixLocation(pane.location)) {
        const chain = Array.isArray(pane.location.nestedChain)
            ? pane.location.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
            : [];
        return {
            kind: 'mixEntry',
            rootPath: pane.location.rootPath,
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

function _vxlvTargetKey(target) {
    return paletteTargetKey(target);
}

function _vxlvGameTagForPane(pane, assembly = null) {
    if (pane && pane.mixMeta && pane.mixMeta.game) {
        const tag = _dlgNormalizeGameTag(pane.mixMeta.game);
        if (tag) return tag;
    }
    if (pane && pane.location) {
        const prof = resolveProfileForLocation(pane.location);
        if (prof && prof.game && prof.game !== 'other') {
            const tag = _dlgNormalizeGameTag(prof.game);
            if (tag) return tag;
        }
    }
    const firstPart = assembly && Array.isArray(assembly.parts) ? assembly.parts[0] : null;
    if (firstPart) {
        const nt = Number(firstPart.normalType);
        if (nt === 2) return 'TS';
        if (nt === 4) return 'RA2';
    }
    return null;
}

function _vxlvGetPartnerLocation(pane) {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer' || !tab.splitEnabled || !tab.leftPane || !tab.rightPane) {
        return null;
    }
    let partner = null;
    if (pane && (pane === tab.leftPane || pane.id === tab.leftPane.id)) {
        partner = tab.rightPane;
    } else if (pane && (pane === tab.rightPane || pane.id === tab.rightPane.id)) {
        partner = tab.leftPane;
    } else {
        partner = getPartnerPane(tab);
    }
    if (!partner || !partner.location) return null;
    if (pane && pane.location && locationsEqual(partner.location, pane.location)) return null;
    return cloneLocation(partner.location);
}

function _vxlvGetProfileDir(pane) {
    if (!pane || !pane.location) return null;
    const prof = resolveProfileForLocation(pane.location);
    return prof && prof.path ? prof.path : null;
}

function _vxlvReadPrefs() {
    const p = (state && state.prefs) ? state.prefs : {};
    return {
        bgMode: VXL_BG_MODES.includes(p.vxlBgMode) ? p.vxlBgMode : 'blue',
        remapId: typeof p.vxlRemapId === 'string' && p.vxlRemapId ? p.vxlRemapId : 'original',
        viewMode: _VXLV_VIEW_MODES.includes(p.vxlViewMode) ? p.vxlViewMode : 'color',
        normalSource: ['file', 'computed', 'flat'].includes(p.vxlNormalSource) ? p.vxlNormalSource : 'file',
        useVpl: p.vxlUseVpl !== false,
        autoParts: p.vxlAutoParts !== false,
        showShadow: p.vxlShowShadow !== false,
        showAxes: !!p.vxlShowAxes,
        showBbox: !!p.vxlShowBbox,
        isoGrid: _VXLV_ISO_GRIDS.includes(p.vxlIsoGrid) ? p.vxlIsoGrid : 'off',
        lightFrame: p.vxlLightFrame === 'world' ? 'world' : 'camera',
        lightAz: Number.isFinite(Number(p.vxlLightAz)) ? Math.round(Number(p.vxlLightAz)) : 311,
        lightEl: Number.isFinite(Number(p.vxlLightEl)) ? Math.round(Number(p.vxlLightEl)) : 21,
        ambient: Number.isFinite(Number(p.vxlAmbient)) ? Math.round(Number(p.vxlAmbient)) : 35,
        diffuse: Number.isFinite(Number(p.vxlDiffuse)) ? Math.round(Number(p.vxlDiffuse)) : 75,
        specular: Number.isFinite(Number(p.vxlSpecular)) ? Math.round(Number(p.vxlSpecular)) : 25,
        aoMode: ['off', 'contact', 'raycast'].includes(p.vxlAoMode) ? p.vxlAoMode : 'contact',
        aoStrength: Number.isFinite(Number(p.vxlAoStrength)) ? Math.round(Number(p.vxlAoStrength)) : 40,
        fps: Number.isFinite(Number(p.vxlFps)) && Number(p.vxlFps) >= 1 ? Math.round(Number(p.vxlFps)) : 15,
        loop: p.vxlLoop !== false,
        interpolateHva: p.vxlInterpolateHva !== false
    };
}

function _vxlvSavePrefs(patch) {
    if (!state || !state.prefs || !patch) return;
    const map = {
        bgMode: 'vxlBgMode',
        remapId: 'vxlRemapId',
        viewMode: 'vxlViewMode',
        normalSource: 'vxlNormalSource',
        useVpl: 'vxlUseVpl',
        autoParts: 'vxlAutoParts',
        showShadow: 'vxlShowShadow',
        showAxes: 'vxlShowAxes',
        showBbox: 'vxlShowBbox',
        isoGrid: 'vxlIsoGrid',
        lightFrame: 'vxlLightFrame',
        lightAz: 'vxlLightAz',
        lightEl: 'vxlLightEl',
        ambient: 'vxlAmbient',
        diffuse: 'vxlDiffuse',
        specular: 'vxlSpecular',
        aoMode: 'vxlAoMode',
        aoStrength: 'vxlAoStrength',
        fps: 'vxlFps',
        loop: 'vxlLoop',
        interpolateHva: 'vxlInterpolateHva'
    };
    Object.keys(patch).forEach((k) => {
        if (map[k] && patch[k] !== undefined) {
            state.prefs[map[k]] = patch[k];
        }
    });
    savePersistedState();
}

function _vxlvGetRemapRgb(remapId) {
    const sw = SHP_REMAP_SWATCHES.find((s) => s.id === remapId);
    return sw && Array.isArray(sw.rgb) ? sw.rgb : null;
}

function _vxlvHexToRgb(hex, fallback = [0, 0, 0]) {
    const clean = String(hex || '').trim().replace(/^#/, '');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback.slice();
    return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16)
    ];
}

function _vxlvRgbToHex(rgb) {
    const h = (v) => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).toUpperCase().padStart(2, '0');
    return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
}

function _vxlvBuildGrayscalePalette() {
    const arr = new Array(256);
    for (let i = 0; i < 256; i++) arr[i] = [i, i, i];
    return arr;
}

function _vxlvNormalizeColors256(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return _vxlvBuildGrayscalePalette();
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = raw[i];
        out[i] = Array.isArray(c) && c.length >= 3
            ? [
                Math.max(0, Math.min(255, Number(c[0]) || 0)),
                Math.max(0, Math.min(255, Number(c[1]) || 0)),
                Math.max(0, Math.min(255, Number(c[2]) || 0))
            ]
            : [i, i, i];
    }
    return out;
}

function _vxlvSampleStripColors(colorsRgb8, count = 16) {
    if (!Array.isArray(colorsRgb8) || colorsRgb8.length === 0) return [];
    const total = colorsRgb8.length;
    const step = Math.max(1, Math.floor(total / Math.max(1, count)));
    const out = [];
    for (let i = 0; i < total && out.length < count; i += step) {
        const c = colorsRgb8[i];
        out.push(Array.isArray(c) && c.length >= 3 ? [Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0] : [0, 0, 0]);
    }
    return out;
}

function _vxlvBuildStripSpansHtml(colors) {
    if (!Array.isArray(colors) || colors.length === 0) return '';
    return colors.slice(0, 32).map((rgb) => (
        `<span style="background:rgb(${Number(rgb[0]) || 0},${Number(rgb[1]) || 0},${Number(rgb[2]) || 0});"></span>`
    )).join('');
}

function _vxlvRoleForPaletteIndex(idx) {
    if (idx === 0) return { cls: 'is-zero', label: t('shp_eye_tag_trans') };
    if (idx === 1) return { cls: 'is-shadow', label: t('shp_eye_tag_shadow') };
    if (idx >= 16 && idx <= 31) return { cls: 'is-remap', label: t('shp_eye_tag_remap') };
    return null;
}

function _vxlvFormatOriginLabel(p) {
    if (!p) return '';
    if (p.originKind === 'currentMix') return (p.originLabel && p.originLabel !== 'this MIX') ? p.originLabel : t('mv_origin_current_mix');
    if (p.originKind === 'parentMix') return (p.originLabel && p.originLabel !== 'parent MIX') ? p.originLabel : t('mv_origin_parent_mix');
    if (p.originKind === 'currentDir') return t('mv_origin_current_dir');
    if (p.originKind === 'siblingMix') return p.originLabel || t('mv_origin_sibling_mix');
    if (p.originKind === 'partner') return p.originLabel || t('mv_origin_partner');
    if (p.originKind === 'external') return t('mv_origin_external');
    if (p.originKind === 'favorite') return t('mv_origin_favorite');
    if (p.originKind === 'profile') return p.originLabel || t('mv_origin_profile');
    if (p.originKind === 'builtin') return _dlgFormatBuiltinBadgeText(p) || p.originLabel || t('mv_origin_builtin');
    return p.originLabel || p.originKind || '';
}

function _vxlvOriginRank(originKind) {
    if (originKind === 'currentMix' || originKind === 'currentDir') return 0;
    if (originKind === 'parentMix') return 1;
    if (originKind === 'siblingMix') return 2;
    if (originKind === 'partner') return 3;
    if (originKind === 'favorite') return 4;
    if (originKind === 'external') return 5;
    if (originKind === 'profile') return 6;
    if (originKind === 'builtin') return 99;
    return 7;
}

function _vxlvPickBestMatchingPalette(palettes, wantedLowerName, preferredGameTag = null) {
    if (!Array.isArray(palettes) || palettes.length === 0 || !wantedLowerName) return null;
    const hits = palettes.filter((p) => String(p && p.name || '').toLowerCase() === wantedLowerName);
    if (hits.length === 0) return null;
    hits.sort((a, b) => {
        const diff = _vxlvOriginRank(a.originKind) - _vxlvOriginRank(b.originKind);
        if (diff !== 0) return diff;
        if (a.originKind === 'builtin' && b.originKind === 'builtin') {
            return _dlgBuiltinGameMatchRank(a, preferredGameTag) - _dlgBuiltinGameMatchRank(b, preferredGameTag);
        }
        return 0;
    });
    return hits[0];
}

function _vxlvPrependUniquePalette(palSource) {
    if (!palSource || !palSource.target) return;
    const key = _vxlvTargetKey(palSource.target);
    if (!key) return;
    _vxlvDiscoveredPalettes = _vxlvDiscoveredPalettes.filter((p) => p && _vxlvTargetKey(p.target) !== key);
    _vxlvDiscoveredPalettes.unshift(palSource);
}

async function _vxlvDiscoverPalettesForPane(pane, forceRefresh = false) {
    if (!pane || !pane.location) return [];
    const profileDir = _vxlvGetProfileDir(pane);
    const partnerLocation = _vxlvGetPartnerLocation(pane);
    const key = `${JSON.stringify(pane.location)}|${JSON.stringify(partnerLocation)}|${profileDir || ''}`;
    const prevExt = _vxlvDiscoveredPalettes.filter((p) => p && p.originKind === 'external' && p.target);
    try {
        const list = await api.discoverContextPalettes({
            location: pane.location,
            profileDir,
            partnerLocation,
            forceRefresh: !!forceRefresh
        });
        const fresh = Array.isArray(list) ? list : [];
        const seen = new Set(fresh.map((p) => _vxlvTargetKey(p && p.target)));
        const kept = prevExt.filter((ext) => {
            const k = _vxlvTargetKey(ext.target);
            if (!k || seen.has(k)) return false;
            seen.add(k);
            return true;
        });
        _vxlvDiscoveredPalettes = kept.concat(fresh);
        _vxlvLastDiscoveredKey = key;
        return _vxlvDiscoveredPalettes;
    } catch (err) {
        console.warn('[vxl_viewer] discoverContextPalettes failed:', err);
        _vxlvDiscoveredPalettes = prevExt;
        return _vxlvDiscoveredPalettes;
    }
}

async function _vxlvTryLoadPaletteColors(palSource) {
    if (!palSource || !palSource.target) return null;
    const key = _vxlvTargetKey(palSource.target);
    if (!key) return null;
    if (_vxlvPalCache.has(key)) {
        const hit = _vxlvPalCache.get(key);
        _vxlvPalCache.delete(key);
        _vxlvPalCache.set(key, hit);
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _vxlvSampleStripColors(hit, 32);
        }
        return hit;
    }
    try {
        const info = await api.readPalette({ target: palSource.target });
        if (!info || !Array.isArray(info.colorsRgb8) || info.colorsRgb8.length === 0) {
            return null;
        }
        const cols = _vxlvNormalizeColors256(info.colorsRgb8);
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _vxlvSampleStripColors(cols, 32);
        }
        if (_vxlvPalCache.size >= _VXLV_MAX_PAL_CACHE) {
            const oldest = _vxlvPalCache.keys().next().value;
            if (oldest !== undefined) _vxlvPalCache.delete(oldest);
        }
        _vxlvPalCache.set(key, cols);
        return cols;
    } catch (err) {
        console.warn('[vxl_viewer] readPalette failed:', err);
        return null;
    }
}

async function _vxlvLoadPaletteColors(palSource) {
    const cols = await _vxlvTryLoadPaletteColors(palSource);
    return cols || _vxlvBuildGrayscalePalette();
}

async function _vxlvLoadNormalTables() {
    if (_vxlvNormalTables) return _vxlvNormalTables;
    try {
        const tbl = await api.getVxlNormalTables();
        if (tbl && Array.isArray(tbl.ts) && Array.isArray(tbl.ra2)) {
            _vxlvNormalTables = tbl;
            return _vxlvNormalTables;
        }
    } catch (err) {
        console.warn('[vxl_viewer] getVxlNormalTables failed:', err);
    }
    return { ts: [], ra2: [] };
}

async function _vxlvLoadVplParsed(target) {
    if (!target) return null;
    const key = _vxlvTargetKey(target);
    if (_vxlvVplCache.has(key)) {
        const hit = _vxlvVplCache.get(key);
        _vxlvVplCache.delete(key);
        _vxlvVplCache.set(key, hit);
        return hit;
    }
    try {
        const buf = await api.readVplBinary({ target });
        const parsed = vxlParseVplBinary(buf);
        if (_vxlvVplCache.size >= _VXLV_MAX_VPL_CACHE) {
            const oldest = _vxlvVplCache.keys().next().value;
            if (oldest !== undefined) _vxlvVplCache.delete(oldest);
        }
        _vxlvVplCache.set(key, parsed);
        return parsed;
    } catch (err) {
        console.warn('[vxl_viewer] readVplBinary failed:', err);
        return null;
    }
}

function _vxlvSelectAutoPalette(palettes, pane = null, assembly = null) {
    const list = Array.isArray(palettes) ? palettes : [];
    const nonBuiltin = list.filter((p) => p && p.originKind !== 'builtin');
    const builtin = list.filter((p) => p && p.originKind === 'builtin');
    const prefTag = _vxlvGameTagForPane(pane, assembly);

    for (let i = 0; i < _VXLV_DEFAULT_PAL_NAMES.length; i++) {
        const hit = _vxlvPickBestMatchingPalette(nonBuiltin, _VXLV_DEFAULT_PAL_NAMES[i], prefTag);
        if (hit) return hit;
    }
    if (nonBuiltin.length > 0) return nonBuiltin[0];

    for (let i = 0; i < _VXLV_DEFAULT_PAL_NAMES.length; i++) {
        const hit = _vxlvPickBestMatchingPalette(builtin, _VXLV_DEFAULT_PAL_NAMES[i], prefTag);
        if (hit) return hit;
    }
    return builtin.length > 0 ? builtin[0] : null;
}

function _vxlvSelectInitialPalette(palettes, pane = null, assembly = null, opts = {}) {
    const list = Array.isArray(palettes) ? palettes : [];
    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
        return tab.pinnedPalette;
    }
    if (opts && opts.consumeExplicit) {
        const explicitPal = consumeExplicitActivePalette('vxl', list);
        if (explicitPal) return explicitPal;
    }
    const remembered = getRememberedViewerPalette('vxl', list);
    if (remembered) return remembered;
    return _vxlvSelectAutoPalette(list, pane, assembly);
}

async function _vxlvResolveInitialPaletteAndColors(palettes, pane = null, assembly = null, opts = {}) {
    const list = Array.isArray(palettes) ? palettes : [];
    const consumeExplicit = Boolean(opts && opts.consumeExplicit);
    const tryCandidate = async (candidate, clearRememberedOnFail) => {
        if (!candidate || !candidate.target) return null;
        const colors = await _vxlvTryLoadPaletteColors(candidate);
        if (colors) {
            const key = _vxlvTargetKey(candidate.target);
            if (key && !_vxlvDiscoveredPalettes.some((p) => p && _vxlvTargetKey(p.target) === key)) {
                _vxlvPrependUniquePalette(candidate);
            }
            return { palette: candidate, colors };
        }
        if (clearRememberedOnFail) {
            clearRememberedViewerPalette('vxl');
        }
        return null;
    };

    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
        const pinnedHit = await tryCandidate(tab.pinnedPalette, false);
        if (pinnedHit) return pinnedHit;
    }
    if (consumeExplicit) {
        const explicitPal = consumeExplicitActivePalette('vxl', list);
        if (explicitPal) {
            const explicitHit = await tryCandidate(explicitPal, true);
            if (explicitHit) return explicitHit;
        }
    }
    const remembered = getRememberedViewerPalette('vxl', list);
    if (remembered) {
        const rememberedHit = await tryCandidate(remembered, true);
        if (rememberedHit) return rememberedHit;
    }
    const autoPal = _vxlvSelectAutoPalette(list, pane, assembly);
    if (autoPal) {
        const autoColors = await _vxlvTryLoadPaletteColors(autoPal);
        if (autoColors) {
            return { palette: autoPal, colors: autoColors };
        }
    }
    return { palette: null, colors: null };
}

async function _vxlvReloadMatchingPanes(destLocation, selectName = null) {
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

async function _vxlvHandleSwapLocked(res, pane) {
    if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, pane);
        return !!(recovered && recovered.status !== 'cancelled');
    }
    return true;
}

async function _vxlvCopyTextToClipboard(text, okMsg) {
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(String(text || ''));
            showNotification(okMsg || t('vxl_copied_toast'), 'success', 2400);
            return true;
        }
    } catch (_) {}
    showNotification(t('vxl_copy_error'), 'error', 3200);
    return false;
}

async function _vxlvCopyRgbaToClipboard(rgba, width, height) {
    try {
        const off = document.createElement('canvas');
        off.width = width;
        off.height = height;
        const c2d = off.getContext('2d');
        const img = c2d.createImageData(width, height);
        img.data.set(rgba);
        c2d.putImageData(img, 0, 0);
        const blob = await new Promise((resolve) => off.toBlob(resolve, 'image/png'));
        if (!blob || !navigator.clipboard || typeof navigator.clipboard.write !== 'function' || typeof ClipboardItem !== 'function') {
            throw new Error(t('shp_copy_image_error'));
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showNotification(t('shp_copy_image_done'), 'success', 2600);
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('shp_copy_image_error'), 'error', 4200);
        return false;
    }
}

/* ==========================================================================
   FLOATING PALETTE POPOVER (REUSING .palette-popover)
   ========================================================================== */

function _vxlvToggleFavoriteTarget({ target, alias, gameTag = null, profileId = null }) {
    if (!target) return false;
    if (!Array.isArray(state.favoritePalettes)) state.favoritePalettes = [];
    const key = _vxlvTargetKey(target);
    const idx = state.favoritePalettes.findIndex((f) => _vxlvTargetKey(f.target) === key);
    if (idx >= 0) {
        state.favoritePalettes.splice(idx, 1);
        savePersistedState(true);
        return false;
    }
    state.favoritePalettes.push({
        id: `favpal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        alias: String(alias || t('mv_palette_default_alias')),
        target,
        profileId: profileId || null,
        gameTag: gameTag || null
    });
    savePersistedState(true);
    return true;
}

function _vxlvMatchesPaletteFilter(pal, queryText) {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return true;
    const name = String(pal.name || '').toLowerCase();
    const origin = String(_vxlvFormatOriginLabel(pal) || pal.originLabel || '').toLowerCase();
    const tip = String(pal.fullPathTooltip || '').toLowerCase();
    const gameTag = String(pal.gameTag || _dlgBuiltinGameTag(pal) || '').toLowerCase();
    const groupLabel = _dlgIsBuiltinPalette(pal) ? String(_dlgBuiltinGroupLabel(pal) || '').toLowerCase() : '';
    const origBadge = _dlgIsBuiltinPalette(pal) ? String(_dlgFormatBuiltinBadgeText(pal) || '').toLowerCase() : '';
    if (q.includes('*') || q.includes('?')) {
        const esc = q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
        try { if (new RegExp(`^${esc}$`, 'i').test(name)) return true; } catch (_) {}
    }
    return name.includes(q)
        || origin.includes(q)
        || tip.includes(q)
        || (!!gameTag && gameTag.includes(q))
        || (!!groupLabel && groupLabel.includes(q))
        || (!!origBadge && origBadge.includes(q));
}

function _vxlvEnsurePopoverEl() {
    if (_vxlvPopoverEl && document.contains(_vxlvPopoverEl)) return _vxlvPopoverEl;
    _vxlvPopoverEl = document.createElement('div');
    _vxlvPopoverEl.id = 'ameVxlPalettePopover';
    _vxlvPopoverEl.className = 'palette-popover';
    _vxlvPopoverEl.setAttribute('role', 'dialog');
    _vxlvPopoverEl.setAttribute('aria-label', t('mv_popover_aria'));
    document.body.appendChild(_vxlvPopoverEl);

    if (!_vxlvPopoverGlobalBound) {
        _vxlvPopoverGlobalBound = true;
        document.addEventListener('mousedown', (e) => {
            if (!_vxlvPopoverEl || !_vxlvPopoverEl.classList.contains('active')) return;
            if (_vxlvPopoverEl.contains(e.target)) return;
            if (e.target && e.target.closest && e.target.closest('[data-vxl-pal-btn]')) return;
            _vxlvClosePalettePopover(true);
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && _vxlvPopoverEl && _vxlvPopoverEl.classList.contains('active')) {
                e.preventDefault();
                e.stopPropagation();
                _vxlvClosePalettePopover(true);
            }
        });
        window.addEventListener('ame:popups-hidden', () => _vxlvClosePalettePopover(true));
    }
    return _vxlvPopoverEl;
}

function _vxlvClosePalettePopover(revertHover = true) {
    const owner = _vxlvPopoverOwnerCtx;
    _vxlvPopoverOwnerCtx = null;
    _vxlvPopoverAnchorEl = null;
    if (_vxlvPopoverEl) _vxlvPopoverEl.classList.remove('active');
    document.querySelectorAll('[data-vxl-pal-btn].active').forEach((el) => el.classList.remove('active'));
    if (revertHover && owner && typeof owner.revertHoverPalette === 'function') {
        owner.revertHoverPalette();
    }
}

async function _vxlvOpenPalettePopover(anchorEl, ctx) {
    const pop = _vxlvEnsurePopoverEl();
    const isSameAnchor = _vxlvPopoverAnchorEl === anchorEl;
    if (pop.classList.contains('active')) {
        _vxlvClosePalettePopover(true);
        if (isSameAnchor) return;
    }
    hideAllPopups();
    _vxlvPopoverOwnerCtx = ctx || null;
    _vxlvPopoverAnchorEl = anchorEl || null;
    if (anchorEl) anchorEl.classList.add('active');

    let scopeTab = 'all';
    let filterText = '';
    let hoverTimer = null;
    let lastOrderedRows = [];
    const isAutoActive = () => !getRememberedViewerPalette('vxl');

    pop.innerHTML = `
        <div class="palette-popover-header">
            <input type="text" class="palette-popover-filter" placeholder="${escapeHtml(t('mv_popover_filter_placeholder'))}" autocomplete="off" spellcheck="false">
            <button type="button" class="palette-popover-auto-btn${isAutoActive() ? ' active' : ''}" data-pop-act="auto" data-tooltip="${escapeHtml(t('shp_popover_auto_tip'))}">${escapeHtml(t('shp_ed_btn_auto'))}</button>
            <button type="button" class="palette-popover-browse-btn" data-pop-act="browse" data-tooltip="${escapeHtml(t('mv_popover_browse_tip'))}">${ICONS.folder}</button>
            <button type="button" class="media-btn media-btn-icon" data-pop-act="refresh" data-tooltip="${escapeHtml(t('mv_popover_refresh_tip'))}">${ICONS.refresh}</button>
            <button type="button" class="media-btn media-btn-icon" data-pop-act="close" data-tooltip="${escapeHtml(t('mv_popover_close_tip'))}">${ICONS.close}</button>
        </div>
        <div class="palette-popover-tabs">
            <button type="button" class="palette-scope-tab" data-pop-scope="favorites">${escapeHtml(t('mv_popover_tab_favs'))}</button>
            <button type="button" class="palette-scope-tab" data-pop-scope="context">${escapeHtml(t('mv_popover_tab_context'))}</button>
            <button type="button" class="palette-scope-tab" data-pop-scope="profile">${escapeHtml(t('mv_popover_tab_game'))}</button>
            <button type="button" class="palette-scope-tab" data-pop-scope="builtin">${escapeHtml(t('mv_popover_tab_original'))}</button>
            <button type="button" class="palette-scope-tab active" data-pop-scope="all">${escapeHtml(t('mv_popover_tab_all'))}</button>
        </div>
        <div class="palette-popover-list">
            <div class="search-history-empty">${escapeHtml(t('mv_popover_scanning'))}</div>
        </div>
        <div class="palette-popover-footer">
            <span data-pop-count>${escapeHtml(t('mv_popover_count_many', { count: 0 }))}</span>
            <span>${escapeHtml(t('mv_popover_footer_hint'))}</span>
        </div>
    `;

    pop.classList.add('active');
    const pad = 10;
    const popRect = pop.getBoundingClientRect();
    const pipWinEl = anchorEl && anchorEl.closest ? anchorEl.closest('.pip-window') : null;
    const isPipHost = Boolean(document.body && document.body.classList.contains('ame-pip-host'));
    const isPipOwner = Boolean(isPipHost || pipWinEl || (ctx && ctx.isPip));
    const drawerEl = document.getElementById('inspectorDrawer');
    const anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : (drawerEl ? drawerEl.getBoundingClientRect() : null);
    let left = pad;
    let top = 80;
    if (isPipHost && anchorRect) {
        left = Math.min(window.innerWidth - popRect.width - pad, Math.max(pad, anchorRect.left));
        top = Math.min(window.innerHeight - popRect.height - pad, Math.max(pad, anchorRect.bottom + 6));
    } else if (pipWinEl) {
        const pRect = pipWinEl.getBoundingClientRect();
        left = pRect.left - popRect.width - 10;
        if (left < pad) left = pRect.right + 10;
        if (left + popRect.width > window.innerWidth - pad) {
            left = Math.max(pad, window.innerWidth - popRect.width - pad);
        }
        top = anchorRect ? Math.min(window.innerHeight - popRect.height - pad, Math.max(46, anchorRect.top - 10)) : Math.max(46, pRect.top);
    } else if (drawerEl && !drawerEl.classList.contains('collapsed')) {
        const dRect = drawerEl.getBoundingClientRect();
        left = dRect.left - popRect.width - 10;
        if (left < pad) left = Math.max(pad, window.innerWidth - popRect.width - pad);
        top = anchorRect ? Math.min(window.innerHeight - popRect.height - pad, Math.max(46, anchorRect.top - 10)) : 80;
    } else if (anchorRect) {
        left = Math.min(window.innerWidth - popRect.width - pad, Math.max(pad, anchorRect.left));
        top = Math.min(window.innerHeight - popRect.height - pad, anchorRect.bottom + 6);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    const filterInput = pop.querySelector('.palette-popover-filter');
    const listEl = pop.querySelector('.palette-popover-list');
    const countEl = pop.querySelector('[data-pop-count]');
    const autoBtn = pop.querySelector('[data-pop-act="auto"]');

    const getFiltered = () => {
        const favKeys = new Set((state.favoritePalettes || []).map((f) => _vxlvTargetKey(f.target)));
        return _vxlvDiscoveredPalettes.filter((p) => {
            if (scopeTab === 'favorites') {
                if (!favKeys.has(_vxlvTargetKey(p.target))) return false;
            } else if (scopeTab === 'context') {
                if (!_VXLV_CONTEXT_ORIGIN_KINDS.has(p.originKind)) return false;
            } else if (scopeTab === 'profile') {
                if (p.originKind !== 'profile') return false;
            } else if (scopeTab === 'builtin') {
                if (!_dlgIsBuiltinPalette(p)) return false;
            }
            return _vxlvMatchesPaletteFilter(p, filterText);
        });
    };

    const commitPalette = (palSource, togglePin = false, closePop = true) => {
        if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
        if (!isPipOwner) {
            rememberViewerPalette('vxl', palSource);
            const tab = getActiveTab();
            if (tab && tab.kind === 'explorer') {
                if (togglePin) {
                    const same = tab.pinnedPalette && _vxlvTargetKey(tab.pinnedPalette.target) === _vxlvTargetKey(palSource.target);
                    tab.pinnedPalette = same ? null : palSource;
                } else if (tab.pinnedPalette) {
                    tab.pinnedPalette = palSource;
                }
            }
        }
        if (autoBtn) {
            autoBtn.classList.toggle('active', isAutoActive());
        }
        if (closePop) _vxlvClosePalettePopover(false);
        if (ctx && typeof ctx.applyPalette === 'function') {
            ctx.applyPalette(palSource);
        }
    };

    const renderList = () => {
        const rows = getFiltered();
        const cur = ctx && ctx.getActivePalette ? ctx.getActivePalette() : null;
        const curKey = cur && cur.target ? _vxlvTargetKey(cur.target) : '';
        const tab = getActiveTab();
        const pinKey = tab && tab.pinnedPalette ? _vxlvTargetKey(tab.pinnedPalette.target) : '';
        const favKeys = new Set((state.favoritePalettes || []).map((f) => _vxlvTargetKey(f.target)));
        if (countEl) {
            countEl.textContent = rows.length === 1
                ? t('mv_popover_count_one')
                : t('mv_popover_count_many', { count: rows.length });
        }
        if (rows.length === 0) {
            lastOrderedRows = [];
            listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_empty'))}</div>`;
            return;
        }
        const grouped = _dlgRenderGroupedPaletteRows(rows, scopeTab, (p, idx) => {
            const pKey = _vxlvTargetKey(p.target);
            const isFav = favKeys.has(pKey);
            const isPin = pKey === pinKey;
            const isBuiltinRow = p.originKind === 'builtin' || (scopeTab === 'builtin' && _dlgIsBuiltinPalette(p));
            const badgeHtml = _dlgRenderPaletteOriginBadgeHtml(p, _vxlvFormatOriginLabel(p));
            return `
                <div class="palette-list-row${pKey === curKey ? ' active' : ''}${isBuiltinRow ? ' is-builtin' : ''}" data-pal-idx="${idx}" data-tooltip="${escapeHtml(p.fullPathTooltip || p.name)}">
                    <div class="palette-strip-bar">${_vxlvBuildStripSpansHtml(p.previewStrip)}</div>
                    <div class="palette-row-info">
                        <div class="palette-row-name">${escapeHtml(p.name)}</div>
                        ${badgeHtml}
                    </div>
                    <div class="palette-row-actions">
                        <button type="button" class="history-star-btn${isFav ? ' favorite' : ''}" data-row-act="fav" data-tooltip="${escapeHtml(isFav ? t('mv_popover_unfav_tip') : t('mv_popover_fav_tip'))}">${isFav ? '★' : '☆'}</button>
                        <button type="button" class="palette-pin-btn${isPin ? ' pinned' : ''}" data-row-act="pin" data-tooltip="${escapeHtml(isPin ? t('mv_popover_unpin_tip') : t('mv_popover_pin_tip'))}">${ICONS.pin}</button>
                    </div>
                </div>
            `;
        });
        lastOrderedRows = grouped.orderedRows;
        listEl.innerHTML = grouped.html;
        listEl.querySelectorAll('.palette-list-row').forEach((rowEl) => {
            const pal = lastOrderedRows[Number(rowEl.getAttribute('data-pal-idx'))];
            if (!pal) return;
            rowEl.addEventListener('mouseenter', () => {
                if (hoverTimer) clearTimeout(hoverTimer);
                hoverTimer = setTimeout(() => {
                    hoverTimer = null;
                    if (pop.classList.contains('active') && ctx && ctx.previewHoverPalette) {
                        ctx.previewHoverPalette(pal);
                    }
                }, 45);
            });
            rowEl.addEventListener('click', (e) => {
                if (e.target && e.target.closest && e.target.closest('[data-row-act]')) return;
                commitPalette(pal, false, true);
            });
            const fb = rowEl.querySelector('[data-row-act="fav"]');
            if (fb) {
                fb.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const isBuiltinTarget = _dlgIsBuiltinPaletteTarget(pal.target);
                    const prof = isBuiltinTarget ? null : resolveProfileForLocation(ctx.pane.location);
                    _vxlvToggleFavoriteTarget({
                        target: pal.target,
                        alias: pal.name,
                        gameTag: pal.gameTag || (isBuiltinTarget ? _dlgBuiltinGameTag(pal) : null) || null,
                        profileId: prof ? prof.id : null
                    });
                    renderList();
                });
            }
            const pb = rowEl.querySelector('[data-row-act="pin"]');
            if (pb) {
                pb.addEventListener('click', (e) => {
                    e.stopPropagation();
                    commitPalette(pal, true, true);
                });
            }
        });
        refreshTooltips(listEl);
    };

    const clearHover = () => {
        if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
        if (ctx && ctx.revertHoverPalette) ctx.revertHoverPalette();
    };
    listEl.addEventListener('mouseleave', clearHover);

    pop.querySelectorAll('[data-pop-scope]').forEach((btn) => {
        btn.addEventListener('click', () => {
            scopeTab = btn.getAttribute('data-pop-scope') || 'all';
            pop.querySelectorAll('[data-pop-scope]').forEach((b) => b.classList.toggle('active', b === btn));
            renderList();
        });
    });

    if (autoBtn) {
        autoBtn.addEventListener('click', async () => {
            if (!isPipOwner) {
                clearRememberedViewerPalette('vxl');
            }
            autoBtn.classList.toggle('active', isAutoActive());
            const tab = !isPipOwner ? getActiveTab() : null;
            if (!(tab && tab.kind === 'explorer' && tab.pinnedPalette) && ctx && typeof ctx.applyAutoPalette === 'function') {
                await ctx.applyAutoPalette();
                if (pop.classList.contains('active')) {
                    renderList();
                }
            }
        });
    }
    pop.querySelector('[data-pop-act="close"]').addEventListener('click', () => _vxlvClosePalettePopover(true));
    pop.querySelector('[data-pop-act="refresh"]').addEventListener('click', async () => {
        listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_updating'))}</div>`;
        await _vxlvDiscoverPalettesForPane(ctx.pane, true);
        renderList();
    });
    pop.querySelector('[data-pop-act="browse"]').addEventListener('click', async () => {
        try {
            const picked = await api.pickPaletteFile();
            if (!picked || !picked.target) return;
            _vxlvPrependUniquePalette(picked);
            commitPalette(picked, false, false);
            showNotification(t('mv_active_palette_set', { name: picked.name }), 'success', 2600);
            if (pop.classList.contains('active')) {
                if (scopeTab === 'favorites' || scopeTab === 'profile' || scopeTab === 'builtin') {
                    scopeTab = 'all';
                    pop.querySelectorAll('[data-pop-scope]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-pop-scope') === 'all'));
                }
                if (filterText && !_vxlvMatchesPaletteFilter(picked, filterText)) {
                    filterText = '';
                    filterInput.value = '';
                }
                renderList();
                listEl.scrollTop = 0;
            }
        } catch (err) {
            showNotification(err && err.message ? err.message : t('mv_palette_load_error'), 'error', 4000);
        }
    });

    filterInput.addEventListener('input', () => {
        filterText = filterInput.value;
        renderList();
    });
    filterInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (lastOrderedRows.length > 0) commitPalette(lastOrderedRows[0], false, true);
        }
    });

    refreshTooltips(pop);
    filterInput.focus();
    const expectedKey = `${JSON.stringify(ctx.pane.location)}|${JSON.stringify(_vxlvGetPartnerLocation(ctx.pane))}|${_vxlvGetProfileDir(ctx.pane) || ''}`;
    if (_vxlvDiscoveredPalettes.length === 0 || _vxlvLastDiscoveredKey !== expectedKey) {
        await _vxlvDiscoverPalettesForPane(ctx.pane, false);
    }
    renderList();
}

/* ==========================================================================
   3D STAGE POINTER / WHEEL INTERACTIONS (RESPECTS INSPECTOR SCROLL RULE!)
   ========================================================================== */

function _vxlvBindStageInteractions(stageEl, canvasEl, renderer, opts = {}) {
    if (!stageEl || !canvasEl || !renderer) return () => {};
    const plainWheelZoom = !!opts.plainWheelZoom;
    let dragMode = null; // 'orbit' | 'pan'
    let dragPointerId = null;
    let lastX = 0;
    let lastY = 0;
    let movedDist = 0;
    let suppressCtxMenu = false;
    let pickRaf = null;
    let pendingPick = null;

    const onPointerDown = (e) => {
        if (e.target && e.target.closest && e.target.closest('button, select, input')) return;
        if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
            dragMode = 'pan';
        } else if (e.button === 0) {
            dragMode = 'orbit';
        } else {
            return;
        }
        dragPointerId = e.pointerId;
        lastX = e.clientX;
        lastY = e.clientY;
        movedDist = 0;
        if (e.button === 2) suppressCtxMenu = false;
        try { canvasEl.setPointerCapture(e.pointerId); } catch (_) {}
        stageEl.classList.add('is-dragging');
        if (typeof opts.onInteractStart === 'function') opts.onInteractStart();
    };

    const onPointerMove = (e) => {
        if (dragMode && e.pointerId === dragPointerId) {
            const dx = e.clientX - lastX;
            const dy = e.clientY - lastY;
            lastX = e.clientX;
            lastY = e.clientY;
            movedDist += Math.hypot(dx, dy);
            if (dragMode === 'pan') {
                if (movedDist > 3) suppressCtxMenu = true;
                renderer.panByCssPixels(dx, dy);
            } else {
                renderer.orbitBy(-dx * 0.65, dy * 0.55);
            }
            if (typeof opts.onCameraChange === 'function') opts.onCameraChange(renderer.getState());
            return;
        }
        if (typeof opts.onPick === 'function' && !(typeof opts.isPlaying === 'function' && opts.isPlaying())) {
            const rect = canvasEl.getBoundingClientRect();
            const lx = e.clientX - rect.left;
            const ly = e.clientY - rect.top;
            pendingPick = { lx, ly };
            if (pickRaf === null) {
                pickRaf = requestAnimationFrame(() => {
                    pickRaf = null;
                    if (!pendingPick) return;
                    const p = pendingPick;
                    pendingPick = null;
                    const hit = renderer.pickAtCssCoord(p.lx, p.ly);
                    opts.onPick(hit);
                });
            }
        }
    };

    const endDrag = (e) => {
        if (!dragMode || (e && e.pointerId !== dragPointerId)) return;
        try { canvasEl.releasePointerCapture(dragPointerId); } catch (_) {}
        dragMode = null;
        dragPointerId = null;
        stageEl.classList.remove('is-dragging');
    };

    const onPointerLeave = () => {
        pendingPick = null;
        if (typeof opts.onPick === 'function') opts.onPick(null);
    };

    const onContextMenu = (e) => {
        if (suppressCtxMenu) {
            e.preventDefault();
            suppressCtxMenu = false;
        } else {
            e.preventDefault(); // allow clean right-drag pan inside 3D viewport
        }
    };

    const onDblClick = (e) => {
        if (e.target && e.target.closest && e.target.closest('button, select, input')) return;
        renderer.resetCamera('game');
        if (typeof opts.onCameraChange === 'function') opts.onCameraChange(renderer.getState());
    };

    // CRITICAL SCROLL RULE:
    // Docked inspector: plain wheel MUST bubble to scroll .inspector-body! Only Ctrl+wheel zooms!
    // Enlarged modal: plain wheel (or Ctrl+wheel) zooms directly.
    const onWheel = (e) => {
        if (!plainWheelZoom && !e.ctrlKey && !e.metaKey) {
            return; // do NOT preventDefault -> scrolls .inspector-body naturally
        }
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.14 : (1 / 1.14);
        renderer.zoomByFactor(factor);
        if (typeof opts.onCameraChange === 'function') opts.onCameraChange(renderer.getState());
    };

    canvasEl.addEventListener('pointerdown', onPointerDown);
    canvasEl.addEventListener('pointermove', onPointerMove);
    canvasEl.addEventListener('pointerup', endDrag);
    canvasEl.addEventListener('pointercancel', endDrag);
    canvasEl.addEventListener('pointerleave', onPointerLeave);
    canvasEl.addEventListener('contextmenu', onContextMenu);
    canvasEl.addEventListener('dblclick', onDblClick);
    stageEl.addEventListener('wheel', onWheel, { passive: false });

    return () => {
        if (pickRaf !== null) { cancelAnimationFrame(pickRaf); pickRaf = null; }
        canvasEl.removeEventListener('pointerdown', onPointerDown);
        canvasEl.removeEventListener('pointermove', onPointerMove);
        canvasEl.removeEventListener('pointerup', endDrag);
        canvasEl.removeEventListener('pointercancel', endDrag);
        canvasEl.removeEventListener('pointerleave', onPointerLeave);
        canvasEl.removeEventListener('contextmenu', onContextMenu);
        canvasEl.removeEventListener('dblclick', onDblClick);
        stageEl.removeEventListener('wheel', onWheel);
    };
}

/* ==========================================================================
   SHARED CAPTURE, EXPORT, EDIT & AUDIT PIPELINES
   ========================================================================== */

async function _vxlvRunCaptureSinglePng({ pane, entry, renderer, width = 512, height = 512, supersample = 2, transparentBg = true, includeShadow = true }) {
    const stem = _vxlvSplitStem(entry.name);
    const fileName = `${stem}.png`;
    const destLocation = cloneLocation(pane.location);
    const expectedDestGeneration = isMixLocation(destLocation) ? pane.generation : null;
    let captureId = null;
    try {
        const rgba = renderer.captureRgba({
            width,
            height,
            supersample,
            transparentBg,
            includeShadow,
            includeGrid: false,
            includeAxes: false
        });
        const begun = await api.beginVxlCapture({ width, height, expectedFrames: 1 });
        captureId = begun && begun.captureId ? String(begun.captureId) : null;
        if (!captureId) throw new Error(t('vxl_capture_error'));
        await api.pushVxlCaptureFrame({
            captureId,
            frameIndex: 0,
            rgbaBase64: vxlBytesToBase64(rgba),
            shadowAlphaBase64: null
        });
        const res = await api.finishVxlCapture({
            captureId,
            format: 'png',
            destLocation,
            fileName,
            transparentBg,
            conflictPolicy: 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        captureId = null;
        if (!(await _vxlvHandleSwapLocked(res, pane))) return;
        const saved = (res && res.savedName) || fileName;
        await _vxlvReloadMatchingPanes(destLocation, saved);
        showNotification(t('vxl_png_saved', { name: saved }), 'success', 3400);
    } catch (err) {
        if (captureId) api.cancelVxlCapture({ captureId }).catch(() => {});
        showNotification(err && err.message ? err.message : t('vxl_capture_error'), 'error', 4800);
    }
}

async function _vxlvRunTurntableCapture({ pane, entry, assembly, renderer, defaultFps = 15 }) {
    const maxHva = Math.max(0, Number(assembly && assembly.maxHvaFrames) || 0);
    const hasHva = maxHva > 1;
    const dlg = await showVxlTurntableDialog({
        fileName: entry.name,
        hasHva,
        hvaFrameCount: maxHva,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: _vxlvGetPartnerLocation(pane),
        defaultFps
    });
    if (!dlg) return;

    const baseSize = dlg.downscale === 'full' ? 512 : (dlg.downscale === 'half' ? 128 : 256);
    const width = Math.max(16, Math.min(2048, Number(dlg.width) || baseSize));
    const height = Math.max(16, Math.min(2048, Number(dlg.height) || baseSize));
    const ss = dlg.supersample === 4 ? 4 : (dlg.supersample === 2 ? 2 : 1);
    const animMode = dlg.animMode || 'rotate';
    const totalFrames = animMode === 'hva' && hasHva
        ? Math.max(1, Math.min(360, Number(dlg.frames) || maxHva))
        : Math.max(1, Math.min(360, Number(dlg.frames) || 32));
    const dirSign = dlg.clockwise ? -1 : 1;
    const transparentBg = dlg.transparentBg !== false;
    const bgRgb = _vxlvHexToRgb(dlg.bgHex || '#000000', [0, 0, 0]);
    const destLocation = dlg.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    const loopCount = dlg.loopInfinite !== false
        ? 0
        : (dlg.loopCount === null || dlg.loopCount === undefined ? null : Math.max(0, Number(dlg.loopCount) || 0));

    const savedState = renderer.getState();
    const prog = showVxlProgressModal({ title: t('vxl_prog_turntable'), total: totalFrames });
    let captureId = null;

    try {
        const begun = await api.beginVxlCapture({ width, height, expectedFrames: totalFrames });
        captureId = begun && begun.captureId ? String(begun.captureId) : null;
        if (!captureId) throw new Error(t('vxl_capture_error'));

        for (let i = 0; i < totalFrames; i++) {
            if (prog && prog.isCancelled()) {
                await api.cancelVxlCapture({ captureId }).catch(() => {});
                captureId = null;
                showNotification(t('vxl_capture_cancelled'), 'info', 2500);
                return;
            }
            const frac = totalFrames > 1 ? i / totalFrames : 0;
            const yaw = (animMode === 'rotate' || animMode === 'combined')
                ? (savedState.yawDeg + dirSign * frac * 360)
                : savedState.yawDeg;
            const hvaFrame = (animMode === 'hva' || animMode === 'combined') && hasHva
                ? (totalFrames === maxHva ? i : (i / Math.max(1, totalFrames)) * maxHva)
                : savedState.frameFloat;

            renderer.setState({ yawDeg: ((yaw % 360) + 360) % 360, frameFloat: hvaFrame }, { silent: true });
            const rgba = renderer.captureRgba({
                width,
                height,
                supersample: ss,
                transparentBg,
                bgRgb,
                includeShadow: dlg.includeShadow !== false,
                includeGrid: false,
                includeAxes: false
            });
            await api.pushVxlCaptureFrame({
                captureId,
                frameIndex: i,
                rgbaBase64: vxlBytesToBase64(rgba),
                shadowAlphaBase64: null
            });
            if (prog) {
                prog.update(i + 1, t('vxl_prog_frame', { current: i + 1, total: totalFrames }));
            }
            await new Promise((r) => setTimeout(r, 0));
        }

        if (prog) prog.update(totalFrames, t('vxl_prog_encoding'));
        const res = await api.finishVxlCapture({
            captureId,
            format: dlg.format || 'gif',
            destLocation,
            fileName: String(dlg.fileName || `${_vxlvSplitStem(entry.name)}_turntable.gif`),
            separator: dlg.separator !== undefined ? String(dlg.separator) : ' ',
            layout: dlg.layout || 'grid',
            columns: Math.max(1, Number(dlg.columns) || 8),
            padding: Math.max(0, Number(dlg.padding) || 0),
            fps: Math.max(1, Number(dlg.fps) || defaultFps),
            loopCount,
            transparentBg,
            bgRgb,
            conflictPolicy: dlg.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        captureId = null;
        if (!(await _vxlvHandleSwapLocked(res, pane))) return;
        const saved = (res && res.savedName) || (res && Array.isArray(res.savedNames) && res.savedNames[0]) || dlg.fileName;
        await _vxlvReloadMatchingPanes(destLocation, saved);
        showNotification(t('vxl_turntable_done', { name: saved, count: totalFrames }), 'success', 3800);
    } catch (err) {
        if (captureId) api.cancelVxlCapture({ captureId }).catch(() => {});
        showNotification(err && err.message ? err.message : t('vxl_capture_error'), 'error', 5000);
    } finally {
        if (prog) prog.close();
        renderer.setState(savedState);
    }
}

async function _vxlvRunRenderToShp({ pane, entry, assembly, renderer, palettes, activePalette, activePaletteColors }) {
    const maxHva = Math.max(0, Number(assembly && assembly.maxHvaFrames) || 0);
    const hasHva = maxHva > 1;
    const dlg = await showVxlRenderToShpDialog({
        fileName: entry.name,
        hasHva,
        hvaFrameCount: maxHva,
        palettes,
        activePalette,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: _vxlvGetPartnerLocation(pane)
    });
    if (!dlg) return;

    const facings = [8, 16, 32, 64].includes(Number(dlg.facings)) ? Number(dlg.facings) : 32;
    const animMode = dlg.animMode || 'facings';
    const hvaStep = Math.max(1, Number(dlg.hvaStep) || 1);
    const width = Math.max(8, Math.min(1024, Math.round(Number(dlg.width) || 128)));
    const height = Math.max(8, Math.min(1024, Math.round(Number(dlg.height) || 128)));
    const ss = dlg.supersample === 4 ? 4 : (dlg.supersample === 2 ? 2 : 1);
    const includeShadows = !!dlg.includeShadows;

    let palColors = activePaletteColors || _vxlvBuildGrayscalePalette();
    if (dlg.paletteSource && Array.isArray(dlg.paletteSource.colorsRgb8) && dlg.paletteSource.colorsRgb8.length > 0) {
        palColors = _vxlvNormalizeColors256(dlg.paletteSource.colorsRgb8);
    } else if (dlg.paletteSource && dlg.paletteSource.target) {
        palColors = await _vxlvLoadPaletteColors(dlg.paletteSource);
    } else if (typeof dlg.paletteSource === 'string' && dlg.paletteSource === '__embedded__' && assembly && assembly.embeddedPaletteRgb8) {
        palColors = _vxlvNormalizeColors256(assembly.embeddedPaletteRgb8);
    } else if (typeof dlg.paletteSource === 'string') {
        const hit = palettes.find((p) => p && (p.id === dlg.paletteSource || _vxlvTargetKey(p.target) === dlg.paletteSource));
        if (hit) palColors = await _vxlvLoadPaletteColors(hit);
    }

    const jobs = [];
    if (animMode === 'hva' && hasHva) {
        const curYaw = renderer.getState().yawDeg;
        for (let f = 0; f < maxHva; f += hvaStep) jobs.push({ yaw: curYaw, frame: f });
    } else if (animMode === 'combined' && hasHva) {
        for (let k = 0; k < facings; k++) {
            const yaw = (k / facings) * 360;
            for (let f = 0; f < maxHva; f += hvaStep) jobs.push({ yaw, frame: f });
        }
    } else {
        const curFrame = renderer.getState().frameFloat;
        for (let k = 0; k < facings; k++) {
            jobs.push({ yaw: (k / facings) * 360, frame: curFrame });
        }
    }
    if (jobs.length === 0) return;

    const destLocation = dlg.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    const savedState = renderer.getState();
    const prog = showVxlProgressModal({ title: t('vxl_prog_render_shp'), total: jobs.length });
    let captureId = null;

    try {
        const begun = await api.beginVxlCapture({ width, height, expectedFrames: jobs.length });
        captureId = begun && begun.captureId ? String(begun.captureId) : null;
        if (!captureId) throw new Error(t('vxl_capture_error'));

        for (let i = 0; i < jobs.length; i++) {
            if (prog && prog.isCancelled()) {
                await api.cancelVxlCapture({ captureId }).catch(() => {});
                captureId = null;
                showNotification(t('vxl_capture_cancelled'), 'info', 2500);
                return;
            }
            const job = jobs[i];
            renderer.setState({ yawDeg: job.yaw, frameFloat: job.frame, viewMode: 'color' }, { silent: true });
            const rgba = renderer.captureRgba({
                width,
                height,
                supersample: ss,
                transparentBg: true,
                includeShadow: false,
                includeGrid: false,
                includeAxes: false
            });
            const shadowAlpha = includeShadows
                ? renderer.captureShadowAlpha({ width, height, supersample: ss })
                : null;
            await api.pushVxlCaptureFrame({
                captureId,
                frameIndex: i,
                rgbaBase64: vxlBytesToBase64(rgba),
                shadowAlphaBase64: shadowAlpha ? vxlBytesToBase64(shadowAlpha) : null
            });
            if (prog) {
                prog.update(i + 1, t('vxl_prog_frame', { current: i + 1, total: jobs.length }));
            }
            await new Promise((r) => setTimeout(r, 0));
        }

        if (prog) prog.update(jobs.length, t('vxl_prog_encoding'));
        const res = await api.finishVxlCapture({
            captureId,
            format: dlg.outputFormat === 'shpTd' ? 'shpTd' : 'shpTs',
            destLocation,
            fileName: String(dlg.fileName || `${_vxlvSplitStem(entry.name)}.shp`),
            paletteColorsRgb8: palColors,
            applyMode: dlg.applyMode || 'perceptualRedmean',
            preserveZero: true,
            protectRemapBand: dlg.protectRemapBand !== false,
            includeShadows,
            useCompression: dlg.useCompression !== false,
            autoTrim: dlg.autoTrim !== false,
            autoRadar: dlg.autoRadar !== false,
            transparentBg: true,
            conflictPolicy: dlg.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        captureId = null;
        if (!(await _vxlvHandleSwapLocked(res, pane))) return;
        const saved = (res && res.savedName) || dlg.fileName;
        await _vxlvReloadMatchingPanes(destLocation, saved);
        const totalOut = includeShadows ? jobs.length * 2 : jobs.length;
        showNotification(t('vxl_render_shp_done', { name: saved, count: totalOut }), 'success', 4000);
    } catch (err) {
        if (captureId) api.cancelVxlCapture({ captureId }).catch(() => {});
        showNotification(err && err.message ? err.message : t('vxl_capture_error'), 'error', 5200);
    } finally {
        if (prog) prog.close();
        renderer.setState(savedState);
    }
}

async function _vxlvRunExportGeo({ pane, entry, assembly, sessionId, currentFrame, paletteColorsRgb8 }) {
    const hasEmbeddedPal = !!(assembly && assembly.embeddedPaletteRgb8 && !assembly.embeddedPaletteIsEmpty);
    const dlg = await showVxlExportGeoDialog({
        fileName: entry.name,
        hasEmbeddedPal,
        parts: Array.isArray(assembly && assembly.parts) ? assembly.parts : [],
        currentFrame: Math.max(0, Math.floor(Number(currentFrame) || 0)),
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: _vxlvGetPartnerLocation(pane)
    });
    if (!dlg) return;

    const destLocation = dlg.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    try {
        const res = await api.exportVxlGeometry({
            sessionId,
            format: dlg.format || 'obj',
            frameIndex: Math.max(0, Math.floor(Number(dlg.frameIndex) || 0)),
            partIndices: Array.isArray(dlg.partIndices) ? dlg.partIndices : null,
            paletteColorsRgb8,
            palFormat: dlg.palFormat || 'westwood6Bit',
            destLocation,
            fileName: String(dlg.fileName || `${_vxlvSplitStem(entry.name)}.obj`),
            conflictPolicy: dlg.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        if (!(await _vxlvHandleSwapLocked(res, pane))) return;
        const saved = (res && res.savedName) || dlg.fileName;
        await _vxlvReloadMatchingPanes(destLocation, saved);
        showNotification(t('vxl_export_done', { name: saved }), 'success', 3800);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vxl_export_error'), 'error', 5000);
    }
}

async function _vxlvRunQuickEditVxl({ pane, entry, vxlPart, palettes, activePalette, embeddedPaletteRgb8 = null }) {
    const target = _vxlvBuildTarget(pane, entry);
    if (!target) return false;
    const dlg = await showVxlQuickEditDialog({
        fileName: entry.name,
        vxlPart,
        palettes,
        activePalette,
        embeddedPaletteRgb8,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: _vxlvGetPartnerLocation(pane)
    });
    if (!dlg || !dlg.op) return false;

    const destLocation = dlg.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    try {
        const res = await api.editVxlFile({
            target,
            destLocation,
            fileName: String(dlg.fileName || entry.name),
            op: dlg.op,
            conflictPolicy: dlg.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        if (!(await _vxlvHandleSwapLocked(res, pane))) return false;
        const saved = (res && res.savedName) || dlg.fileName;
        const isSameEntry = locationsEqual(destLocation, pane.location) && String(saved).toLowerCase() === String(entry.name).toLowerCase();
        await _vxlvReloadMatchingPanes(destLocation, isSameEntry ? entry.name : saved);
        showNotification((res && res.summary) ? `${saved}: ${res.summary}` : t('vxl_edit_done', { name: saved }), 'success', 4200);
        if (isSameEntry || (dlg.op && dlg.op.kind === 'generateIdentityHva' && locationsEqual(destLocation, pane.location))) {
            renderInspectorSlot(pane, true);
        }
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 5200);
        return false;
    }
}

async function _vxlvRunEditHva({ pane, entry, hvaInfo }) {
    const target = _vxlvBuildTarget(pane, entry);
    if (!target) return false;
    const dlg = await showHvaEditDialog({
        fileName: entry.name,
        hvaInfo,
        hasPairedVxl: !!(hvaInfo && hvaInfo.pairedVxlTarget),
        pairedVxlTarget: (hvaInfo && hvaInfo.pairedVxlTarget) || null,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: _vxlvGetPartnerLocation(pane)
    });
    if (!dlg || !dlg.op) return false;

    const destLocation = dlg.destLocation || cloneLocation(pane.location);
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;
    try {
        const res = await api.editHvaFile({
            target,
            destLocation,
            fileName: String(dlg.fileName || entry.name),
            op: dlg.op,
            conflictPolicy: dlg.conflictPolicy || 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        if (!(await _vxlvHandleSwapLocked(res, pane))) return false;
        const saved = (res && res.savedName) || dlg.fileName;
        await _vxlvReloadMatchingPanes(destLocation, saved);
        showNotification((res && res.summary) ? `${saved}: ${res.summary}` : t('vxl_edit_done', { name: saved }), 'success', 4200);
        if (locationsEqual(destLocation, pane.location) && String(saved).toLowerCase() === String(entry.name).toLowerCase()) {
            renderInspectorSlot(pane, true);
        }
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 5200);
        return false;
    }
}

async function _vxlvRunExportHvaData(pane, entry, format) {
    const target = _vxlvBuildTarget(pane, entry);
    if (!target) return;
    const ext = format === 'json' ? 'json' : 'csv';
    const fileName = `${_vxlvSplitStem(entry.name)}.${ext}`;
    const destLocation = cloneLocation(pane.location);
    const expectedDestGeneration = isMixLocation(destLocation) ? pane.generation : null;
    try {
        const res = await api.exportHvaData({
            target,
            format: ext,
            destLocation,
            fileName,
            conflictPolicy: 'rename',
            expectedDestGeneration,
            sourcePaneId: pane.id
        });
        if (!(await _vxlvHandleSwapLocked(res, pane))) return;
        const saved = (res && res.savedName) || fileName;
        await _vxlvReloadMatchingPanes(destLocation, saved);
        showNotification(t('vxl_export_done', { name: saved }), 'success', 3600);
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vxl_export_error'), 'error', 4800);
    }
}

async function _vxlvRunBatchAudit(pane, entries) {
    if (!pane || !pane.location || !Array.isArray(entries) || entries.length === 0) return;
    const targets = entries.map((e) => _vxlvBuildTarget(pane, e)).filter(Boolean);
    if (targets.length === 0) return;
    try {
        const result = await api.auditVxlBatch({
            targets,
            location: pane.location,
            partnerLocation: _vxlvGetPartnerLocation(pane),
            profileDir: _vxlvGetProfileDir(pane)
        });
        await showVxlBatchAuditDialog({ result });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vxl_audit_error'), 'error', 4800);
    }
}

async function _vxlvWithTransientVxlContext(pane, entry, fn) {
    const target = _vxlvBuildTarget(pane, entry);
    if (!target) return;
    const key = _vxlvTargetKey(target);
    const dockedCtx = _vxlvGetDockedCtx();
    if (dockedCtx && dockedCtx.kind === 'vxl' && dockedCtx.targetKey === key) {
        await fn(dockedCtx.getActionContext());
        return;
    }

    let sessionId = null;
    let offCanvas = null;
    let offRenderer = null;
    try {
        const prefs = _vxlvReadPrefs();
        const [assembly, palettes, normalTables] = await Promise.all([
            api.inspectVxlAssembly({
                target,
                location: pane.location,
                partnerLocation: _vxlvGetPartnerLocation(pane),
                profileDir: _vxlvGetProfileDir(pane),
                includeParentBody: false,
                aoMode: prefs.aoMode,
                aoQuality: _vxlvAoQuality
            }),
            _vxlvDiscoverPalettesForPane(pane),
            _vxlvLoadNormalTables()
        ]);
        sessionId = assembly && assembly.sessionId ? String(assembly.sessionId) : null;
        if (!sessionId || !assembly) throw new Error(t('vxl_load_error'));
        const resolvedPal = await _vxlvResolveInitialPaletteAndColors(palettes, pane, assembly, { consumeExplicit: false });
        const activePalette = resolvedPal.palette;
        const palColors = resolvedPal.colors
            || (assembly.embeddedPaletteRgb8 && !assembly.embeddedPaletteIsEmpty
                ? _vxlvNormalizeColors256(assembly.embeddedPaletteRgb8)
                : _vxlvBuildGrayscalePalette());
        const vplEntry = _vxlvActiveVplOverride || assembly.defaultVpl || null;
        const parsedVpl = vplEntry && vplEntry.target ? await _vxlvLoadVplParsed(vplEntry.target) : null;

        offCanvas = document.createElement('canvas');
        offCanvas.width = 256;
        offCanvas.height = 256;
        offRenderer = createVxlRenderer(offCanvas, prefs);
        offRenderer.setNormalTables(normalTables);
        offRenderer.setPalette(vxlApplyRemapToPalette(palColors, _vxlvGetRemapRgb(prefs.remapId)), true);
        if (parsedVpl) offRenderer.setVpl(parsedVpl, true);
        offRenderer.setAssembly(assembly);
        for (let i = 0; i < (assembly.parts || []).length; i++) {
            const buf = await api.getVxlPartMesh({ sessionId, partIndex: i, aoMode: prefs.aoMode, aoQuality: _vxlvAoQuality });
            offRenderer.setPartMesh(i, vxlParsePartMeshBinary(buf), true);
        }
        await fn({
            pane,
            entry,
            assembly,
            sessionId,
            renderer: offRenderer,
            palettes,
            activePalette,
            activePaletteColors: palColors,
            currentFrame: 0,
            defaultFps: prefs.fps
        });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 4800);
    } finally {
        if (offRenderer) { try { offRenderer.dispose(); } catch (_) {} }
        if (sessionId) api.closeVxlSession({ sessionId }).catch(() => {});
    }
}

function _vxlvResolveTargetDest(targetObj, fallbackName = '') {
    if (!targetObj || typeof targetObj !== 'object') return null;
    if (targetObj.kind === 'mixEntry') {
        return {
            target: targetObj,
            destLocation: {
                kind: 'mix',
                rootPath: String(targetObj.rootPath || ''),
                nestedChain: Array.isArray(targetObj.nestedChain)
                    ? targetObj.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
                    : []
            },
            fileName: String(targetObj.entryName || fallbackName || '')
        };
    }
    if (targetObj.kind === 'disk' && targetObj.path) {
        const full = String(targetObj.path);
        const sep = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/'));
        if (sep <= 0) return null;
        const parentPath = (sep === 2 && full[1] === ':') ? `${full.slice(0, 2)}\\` : full.slice(0, sep);
        return {
            target: targetObj,
            destLocation: { kind: 'dir', path: parentPath },
            fileName: full.slice(sep + 1) || String(fallbackName || '')
        };
    }
    return null;
}

async function _vxlvShowConfirmOverwriteModal({ title, bodyText, fileNames = [], confirmLabel }) {
    const filesHtml = fileNames.length > 0
        ? `<div class="dialog-path-pill" style="margin-top:8px; font-family:var(--font-mono); font-size:11px; white-space:pre-wrap; word-break:break-all;">${escapeHtml(fileNames.join('\n'))}</div>`
        : '';
    const dialog = _dlgMountDialog({
        title,
        bodyHtml: `
            <div class="dialog-info-box">${escapeHtml(bodyText)}</div>
            ${filesHtml}
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(confirmLabel)}</button>
        `
    });
    return _dlgRunModal(dialog, false, (finish) => {
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        if (btnOk) btnOk.addEventListener('click', () => finish(true));
        if (btnCancel) btnCancel.addEventListener('click', () => finish(false));
    });
}

async function _vxlvShowSyncNamesModal({
    pane,
    vxlTarget,
    vxlName,
    vxlSectionNames = [],
    hvaTarget,
    hvaName,
    hvaSectionNames = [],
    defaultDirection = 'vxlToHva',
    onSynced = null
}) {
    const vxlDest = _vxlvResolveTargetDest(vxlTarget, vxlName);
    const hvaDest = _vxlvResolveTargetDest(hvaTarget, hvaName);
    const vNames = Array.isArray(vxlSectionNames) ? vxlSectionNames.map((n) => String(n || '').trim()) : [];
    const hNames = Array.isArray(hvaSectionNames) ? hvaSectionNames.map((n) => String(n || '').trim()) : [];
    const canVxlToHva = Boolean(hvaDest && vNames.length > 0 && hNames.length > 0);
    const canHvaToVxl = Boolean(vxlDest && vNames.length > 0 && hNames.length > 0);
    if (!canVxlToHva && !canHvaToVxl) return false;

    let direction = (defaultDirection === 'hvaToVxl' && canHvaToVxl)
        ? 'hvaToVxl'
        : (canVxlToHva ? 'vxlToHva' : 'hvaToVxl');

    const computeNextNames = (dir) => {
        const src = dir === 'vxlToHva' ? vNames : hNames;
        const dst = dir === 'vxlToHva' ? hNames : vNames;
        return dst.map((oldName, i) => {
            if (i < src.length) {
                const cand = String(src[i] || '').trim().slice(0, 15);
                if (/^[\x20-\x7E]{1,15}$/.test(cand)) return cand;
            }
            return oldName;
        });
    };

    const dialog = _dlgMountDialog({
        title: t('vxl_sync_names'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="vxl-seg-group" role="group" style="width:100%; margin-bottom:10px;">
                <button type="button" class="vxl-seg-btn${direction === 'vxlToHva' ? ' active' : ''}" data-sync-dir="vxlToHva"${canVxlToHva ? '' : ' disabled'} style="flex:1;">${escapeHtml(t('vxl_sync_vxl_to_hva'))}</button>
                <button type="button" class="vxl-seg-btn${direction === 'hvaToVxl' ? ' active' : ''}" data-sync-dir="hvaToVxl"${canHvaToVxl ? '' : ' disabled'} style="flex:1;">${escapeHtml(t('vxl_sync_hva_to_vxl'))}</button>
            </div>
            <div class="dialog-info-box" data-sync-confirm-msg></div>
            <div class="vxl-section-table-wrap" style="max-height:240px; margin-top:8px;" data-sync-preview></div>
            <div class="dialog-error-msg" data-sync-err></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('vxl_sync_names'))}</button>
        `
    });

    const chosen = await _dlgRunModal(dialog, null, (finish) => {
        const msgEl = dialog.querySelector('[data-sync-confirm-msg]');
        const previewEl = dialog.querySelector('[data-sync-preview]');
        const errEl = dialog.querySelector('[data-sync-err]');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        const dirBtns = Array.from(dialog.querySelectorAll('[data-sync-dir]'));

        const renderPreview = () => {
            const dstDest = direction === 'vxlToHva' ? hvaDest : vxlDest;
            const dstNames = direction === 'vxlToHva' ? hNames : vNames;
            const nextNames = computeNextNames(direction);
            const changedCount = nextNames.filter((n, i) => n !== dstNames[i]).length;
            if (msgEl) {
                msgEl.textContent = t('vxl_sync_names_confirm', {
                    target: dstDest ? dstDest.fileName : '',
                    count: changedCount
                });
            }
            if (previewEl) {
                const rows = dstNames.map((oldName, i) => {
                    const nextName = nextNames[i];
                    const changed = nextName !== oldName;
                    return `
                        <tr>
                            <td>#${i}</td>
                            <td>${escapeHtml(oldName)}</td>
                            <td>${changed ? `<strong class="vxl-ws-rz-dims-new">${escapeHtml(nextName)}</strong>` : escapeHtml(nextName)}</td>
                        </tr>
                    `;
                }).join('');
                previewEl.innerHTML = `
                    <table class="vxl-section-table">
                        <thead>
                            <tr>
                                <th>#</th>
                                <th>${escapeHtml(t('vxl_col_section'))}</th>
                                <th>→</th>
                            </tr>
                        </thead>
                        <tbody>${rows}</tbody>
                    </table>
                `;
            }
            if (errEl) errEl.textContent = '';
            if (btnOk) btnOk.disabled = !dstDest || nextNames.length === 0 || changedCount === 0;
        };

        dirBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                const d = btn.getAttribute('data-sync-dir');
                if (d !== 'vxlToHva' && d !== 'hvaToVxl') return;
                direction = d;
                dirBtns.forEach((b) => b.classList.toggle('active', b === btn));
                renderPreview();
            });
        });
        if (btnOk) {
            btnOk.addEventListener('click', () => {
                finish({ direction, names: computeNextNames(direction) });
            });
        }
        if (btnCancel) btnCancel.addEventListener('click', () => finish(null));
        renderPreview();
    });

    if (!chosen || !Array.isArray(chosen.names) || chosen.names.length === 0) return false;
    const isHvaTarget = chosen.direction === 'vxlToHva';
    const dest = isHvaTarget ? hvaDest : vxlDest;
    if (!dest) return false;
    const sameAsPane = isMixLocation(dest.destLocation) && locationsEqual(dest.destLocation, pane.location);
    const expectedDestGeneration = sameAsPane ? pane.generation : null;
    try {
        const res = isHvaTarget
            ? await api.editHvaFile({
                target: dest.target,
                destLocation: dest.destLocation,
                fileName: dest.fileName,
                op: { kind: 'renameSections', names: chosen.names },
                conflictPolicy: 'overwrite',
                expectedDestGeneration,
                sourcePaneId: pane.id
            })
            : await api.editVxlFile({
                target: dest.target,
                destLocation: dest.destLocation,
                fileName: dest.fileName,
                op: { kind: 'renameSections', names: chosen.names },
                conflictPolicy: 'overwrite',
                expectedDestGeneration,
                sourcePaneId: pane.id
            });
        if (!(await _vxlvHandleSwapLocked(res, pane))) return false;
        await _vxlvReloadMatchingPanes(dest.destLocation, locationsEqual(dest.destLocation, pane.location) ? null : null);
        showNotification(t('vxl_sync_names_done', { target: dest.fileName }), 'success', 3200);
        if (typeof onSynced === 'function') onSynced(chosen);
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 5200);
        return false;
    }
}

function _vxlvRenderDiagnosticsHtml(diagnostics, showCreateHvaBtn = false) {
    const list = Array.isArray(diagnostics) ? diagnostics : [];
    const errCount = list.filter((d) => d && d.severity === 'error').length;
    const warnCount = list.filter((d) => d && d.severity === 'warn').length;
    const topSev = errCount > 0 ? 'error' : (warnCount > 0 ? 'warn' : (list.length > 0 ? 'info' : 'ok'));
    const summaryText = errCount > 0 || warnCount > 0
        ? t('vxl_diag_counts', { errors: errCount, warnings: warnCount })
        : t('vxl_diag_ok');

    const itemsHtml = list.map((d) => {
        const sev = d.severity === 'error' ? 'error' : (d.severity === 'warn' ? 'warn' : 'info');
        const loc = [d.partName, d.sectionName].filter(Boolean).join(' › ');
        return `
            <div class="vxl-diag-item sev-${sev}">
                <div class="vxl-diag-head">
                    <span class="vxl-diag-dot sev-${sev}"></span>
                    <span class="vxl-diag-code">${escapeHtml(d.code || sev.toUpperCase())}</span>
                    ${loc ? `<span class="vxl-diag-loc">${escapeHtml(loc)}</span>` : ''}
                </div>
                <div class="vxl-diag-msg">${escapeHtml(d.message || '')}</div>
            </div>
        `;
    }).join('');

    const createHvaHtml = showCreateHvaBtn
        ? `<div class="vxl-diag-actions"><button type="button" class="media-btn btn-accent" data-vxl-create-hva>${ICONS.plus}<span>${escapeHtml(t('vxl_btn_create_identity_hva'))}</span></button></div>`
        : '';

    return `
        <div class="vxl-diag-panel">
            <div class="vxl-diag-summary">
                <span class="vxl-diag-dot sev-${topSev}"></span>
                <span>${escapeHtml(summaryText)}</span>
            </div>
            ${list.length > 0 ? `<div class="vxl-diag-list">${itemsHtml}</div>` : ''}
            ${createHvaHtml}
        </div>
    `;
}

/* ==========================================================================
   VXL 3D ASSEMBLY INSPECTOR
   ========================================================================== */

const _VXLV_WSX_TABS = ['sections', 'lighting', 'details'];
const _VXLV_WSX_BG_LABEL_KEYS = {
    checker: 'vxl_ws_bg_checker',
    dark: 'vxl_ws_bg_dark',
    black: 'vxl_ws_bg_black',
    blue: 'vxl_ws_bg_blue',
    magenta: 'vxl_ws_bg_magenta'
};
const _VXLV_WSX_BG_SWATCH_CSS = {
    checker: 'conic-gradient(#4c5464 25%, #363c48 0 50%, #4c5464 0 75%, #363c48 0) 0 0 / 8px 8px',
    dark: '#0b0e17',
    black: '#000000',
    blue: '#0000ff',
    magenta: '#ff00ff'
};
let _vxlvWsxActiveTab = 'sections';
let _vxlvWsxViewPopEl = null;
let _vxlvWsxViewPopOwner = null;
let _vxlvWsxPopGlobalsBound = false;

function _vxlvWsxCloseViewPopover(owner = null) {
    if (!_vxlvWsxViewPopEl) return;
    if (owner && _vxlvWsxViewPopOwner !== owner) return;
    _vxlvWsxViewPopEl.remove();
    _vxlvWsxViewPopEl = null;
    _vxlvWsxViewPopOwner = null;
}

function _vxlvWsxBindPopGlobals() {
    if (_vxlvWsxPopGlobalsBound) return;
    _vxlvWsxPopGlobalsBound = true;
    document.addEventListener('mousedown', (e) => {
        if (!_vxlvWsxViewPopEl) return;
        const target = e.target;
        if (_vxlvWsxViewPopEl.contains(target)) return;
        if (target && target.closest && target.closest('[data-vxl-view-btn]')) return;
        _vxlvWsxCloseViewPopover();
    }, true);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && _vxlvWsxViewPopEl) {
            e.preventDefault();
            e.stopPropagation();
            _vxlvWsxCloseViewPopover();
        }
    }, true);
    window.addEventListener('resize', () => _vxlvWsxCloseViewPopover());
}

// Floating View popover anchored under the toolbar button. The model object
// supplies live reads and write-back callbacks so the popover stays stateless.
function _vxlvWsxOpenViewPopover(anchorEl, owner, model) {
    if (!anchorEl || !model) return;
    if (_vxlvWsxViewPopEl && _vxlvWsxViewPopOwner === owner) {
        _vxlvWsxCloseViewPopover();
        return;
    }
    _vxlvWsxCloseViewPopover();
    _vxlvClosePalettePopover(true);
    hideAllPopups();
    _vxlvWsxBindPopGlobals();

    const read = model.read();
    const pop = document.createElement('div');
    pop.className = 'vxl-float-popover is-open';
    pop.setAttribute('role', 'dialog');

    const bgButtons = VXL_BG_MODES.map((bg) => {
        const label = t(_VXLV_WSX_BG_LABEL_KEYS[bg] || 'vxl_ws_background');
        return `<button type="button" class="vxl-pop-bg-btn${read.bgMode === bg ? ' is-active' : ''}" data-vxl-pop-bg="${bg}" aria-label="${escapeHtml(label)}" data-tooltip="${escapeHtml(label)}" style="background:${_VXLV_WSX_BG_SWATCH_CSS[bg] || '#000'};"></button>`;
    }).join('');
    pop.innerHTML = `
        <div class="vxl-pop-section">
            <label class="vxl-pop-row">
                <input type="checkbox" data-vxl-pop-chk="shadow"${read.showShadow ? ' checked' : ''}>
                <span>${escapeHtml(t('vxl_mode_shadow'))}</span>
            </label>
            <label class="vxl-pop-row">
                <input type="checkbox" data-vxl-pop-chk="axes"${read.showAxes ? ' checked' : ''}>
                <span>${escapeHtml(t('vxl_dlg_modal_axes'))}</span>
            </label>
            <label class="vxl-pop-row">
                <input type="checkbox" data-vxl-pop-chk="bbox"${read.showBbox ? ' checked' : ''}>
                <span>${escapeHtml(t('vxl_view_bbox'))}</span>
            </label>
            <label class="vxl-pop-row">
                <input type="checkbox" data-vxl-pop-chk="spin"${read.autoSpin ? ' checked' : ''}>
                <span>${escapeHtml(t('vxl_ws_spin'))}</span>
            </label>
        </div>
        <div class="vxl-pop-section">
            <div class="vxl-pop-row"><span>${escapeHtml(t('vxl_ws_background'))}</span></div>
            <div class="vxl-pop-bg-grid">${bgButtons}</div>
        </div>
    `;

    pop.addEventListener('change', (e) => {
        const chk = e.target && e.target.closest ? e.target.closest('[data-vxl-pop-chk]') : null;
        if (!chk) return;
        model.onToggle(chk.getAttribute('data-vxl-pop-chk'), Boolean(chk.checked));
    });
    pop.addEventListener('click', (e) => {
        const target = e.target && e.target.closest ? e.target : null;
        if (!target) return;
        const bgBtn = target.closest('[data-vxl-pop-bg]');
        if (bgBtn) {
            const id = bgBtn.getAttribute('data-vxl-pop-bg');
            pop.querySelectorAll('[data-vxl-pop-bg]').forEach((b) => b.classList.toggle('is-active', b === bgBtn));
            model.onBackground(id);
        }
    });

    pop.style.position = 'fixed';
    pop.style.left = '-9999px';
    pop.style.top = '-9999px';
    pop.style.zIndex = '100020';
    document.body.appendChild(pop);
    refreshTooltips(pop);

    const rect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    let left = rect.left;
    let top = rect.bottom + 4;
    if (left + popRect.width > vw - 6) left = Math.max(6, vw - popRect.width - 6);
    if (top + popRect.height > vh - 6) top = Math.max(6, rect.top - popRect.height - 4);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    _vxlvWsxViewPopEl = pop;
    _vxlvWsxViewPopOwner = owner;
}

function _vxlvRenderVxlInspector(pane, entry, mountEl, opts = {}) {
    if (!pane || !entry || !mountEl) return () => {};
    const target = _vxlvBuildTarget(pane, entry);
    if (!target) return () => {};
    const rec = _vxlvBeginMount(mountEl, opts);
    _vxlvMountVxlInspectorAsync(pane, entry, mountEl, target, opts, rec);
    return () => cleanupVxlInspector(mountEl);
}

async function _vxlvMountVxlInspectorAsync(pane, entry, mountEl, target, opts, rec) {
    const targetKey = _vxlvTargetKey(target);
    const isStale = () => rec.disposed || _vxlvInstances.get(mountEl) !== rec || !document.contains(mountEl);
    const includeParentBody = !!opts.includeParentBody;

    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('vxl_loading'))}</div>`;

    const prefs = _vxlvReadPrefs();
    let assembly = null;
    let palettes = [];
    let normalTables = { ts: [], ra2: [] };
    try {
        [assembly, palettes, normalTables] = await Promise.all([
            api.inspectVxlAssembly({
                target,
                location: pane.location,
                partnerLocation: _vxlvGetPartnerLocation(pane),
                profileDir: _vxlvGetProfileDir(pane),
                includeParentBody,
                aoMode: prefs.aoMode,
                aoQuality: _vxlvAoQuality
            }),
            _vxlvDiscoverPalettesForPane(pane),
            _vxlvLoadNormalTables()
        ]);
    } catch (err) {
        if (isStale()) return;
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('vxl_load_error'))}</div>${renderInspectorFileMetaCardHtml(pane, entry, { includeType: true })}`;
        return;
    }

    const sessionId = assembly && assembly.sessionId ? String(assembly.sessionId) : null;
    if (isStale()) {
        if (sessionId) api.closeVxlSession({ sessionId }).catch(() => {});
        return;
    }
    if (!sessionId || !assembly || !Array.isArray(assembly.parts) || assembly.parts.length === 0) {
        if (sessionId) api.closeVxlSession({ sessionId }).catch(() => {});
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(t('vxl_load_error'))}</div>${renderInspectorFileMetaCardHtml(pane, entry, { includeType: true })}`;
        return;
    }

    let sessionClosed = false;
    const closeSessionOnce = () => {
        if (sessionClosed) return;
        sessionClosed = true;
        api.closeVxlSession({ sessionId }).catch(() => {});
    };
    rec.sessionId = sessionId;
    rec.cleanup = closeSessionOnce;
    if (opts && typeof opts.onSessionId === 'function') {
        try { opts.onSessionId('vxl', sessionId); } catch (_) {}
    }

    const hasEmbeddedPal = !!(assembly.embeddedPaletteRgb8 && !assembly.embeddedPaletteIsEmpty);
    let usingEmbeddedPal = false;
    const resolvedPal = await _vxlvResolveInitialPaletteAndColors(palettes, pane, assembly, { consumeExplicit: !rec.isPip });
    let activePalette = resolvedPal.palette;
    let basePaletteColors = resolvedPal.colors
        || (hasEmbeddedPal ? _vxlvNormalizeColors256(assembly.embeddedPaletteRgb8) : _vxlvBuildGrayscalePalette());
    if (!activePalette && hasEmbeddedPal) usingEmbeddedPal = true;
    if (isStale()) { closeSessionOnce(); return; }

    let hoverPaletteColors = null;
    let hoverPaletteName = null;
    let hoverPaletteSource = null;

    // Resolve default VPL (user override > assembly default)
    const vplList = Array.isArray(assembly.availableVpls) ? assembly.availableVpls.slice() : [];
    let activeVplEntry = _vxlvActiveVplOverride || assembly.defaultVpl || null;
    if (activeVplEntry && activeVplEntry.target) {
        const vk = _vxlvTargetKey(activeVplEntry.target);
        if (!vplList.some((v) => v && _vxlvTargetKey(v.target) === vk)) {
            vplList.unshift(activeVplEntry);
        }
    }
    let parsedVpl = (activeVplEntry && activeVplEntry.target) ? await _vxlvLoadVplParsed(activeVplEntry.target) : null;
    if (isStale()) { closeSessionOnce(); return; }

    // Fetch binary meshes for all assembly parts once (zero IPC during orbit/animation)
    const parsedMeshes = new Array(assembly.parts.length).fill(null);
    try {
        const bufs = await Promise.all(
            assembly.parts.map((pt, idx) => api.getVxlPartMesh({
                sessionId,
                partIndex: idx,
                aoMode: prefs.aoMode,
                aoQuality: _vxlvAoQuality
            }))
        );
        if (isStale()) { closeSessionOnce(); return; }
        for (let i = 0; i < bufs.length; i++) {
            parsedMeshes[i] = vxlParsePartMeshBinary(bufs[i]);
        }
    } catch (err) {
        closeSessionOnce();
        if (!isStale()) {
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('vxl_load_error'))}</div>`;
        }
        return;
    }

    const locale = getCurrentLanguage() || 'en';
    const primaryPart = assembly.parts[0];
    const totalSections = assembly.parts.reduce((acc, p) => acc + ((p.sections && p.sections.length) || 0), 0);
    const totalVoxels = assembly.parts.reduce((acc, p) => acc + (Number(p.totalVoxels) || 0), 0);
    const totalFaces = assembly.parts.reduce((acc, p) => acc + (Number(p.totalExposedFaces) || 0), 0);
    const isTsNormals = Number(primaryPart.normalType) === 2;
    const hasTurret = assembly.parts.some((p) => String(p.role || '').toLowerCase() === 'turret');
    const hasBarrel = assembly.parts.some((p) => String(p.role || '').toLowerCase() === 'barrel');
    const maxFrames = Math.max(1, Number(assembly.maxHvaFrames) || 1);
    const secToolsPrefs = _vxlvReadSectionToolsPrefs();
    const isReadOnlyVxlInit = isBagLocation(pane.location);

    const fpsOptionsHtml = SHP_FPS_PRESETS.map((f) => (
        `<option value="${f}"${Number(prefs.fps) === f ? ' selected' : ''}>${f} FPS</option>`
    )).join('');

    const remapHtml = SHP_REMAP_SWATCHES.map((sw) => {
        const isOrig = sw.rgb === null;
        const isAct = prefs.remapId === sw.id;
        const stAttr = isOrig ? '' : ` style="background:rgb(${sw.rgb[0]},${sw.rgb[1]},${sw.rgb[2]});"`;
        const lbl = t(sw.labelKey);
        return `<button type="button" class="shp-remap-swatch${isOrig ? ' is-original' : ''}${isAct ? ' active' : ''}" data-vxl-remap="${escapeHtml(sw.id)}"${stAttr} aria-label="${escapeHtml(lbl)}" data-tooltip="${escapeHtml(lbl)}"></button>`;
    }).join('');

    const contextChips = [];
    if (assembly.parentBodyTarget && assembly.parentBodyName) {
        contextChips.push(
            `<button type="button" class="vxl-assemble-chip${includeParentBody ? ' active' : ''}" data-vxl-assemble-parent data-tooltip="${escapeHtml(t('tt_vxl_assemble_parent'))}">${ICONS.cube}<span>${escapeHtml(includeParentBody ? t('vxl_btn_isolate_part', { name: entry.name }) : t('vxl_btn_assemble_with', { name: assembly.parentBodyName }))}</span></button>`
        );
    }
    if (hasEmbeddedPal) {
        contextChips.push(
            `<button type="button" class="vxl-embed-pal-btn${usingEmbeddedPal ? ' active' : ''}" data-vxl-embed-pal data-tooltip="${escapeHtml(t('tt_vxl_embed_pal'))}">${ICONS.palette}<span>${escapeHtml(t('vxl_btn_embedded_pal'))}</span></button>`
        );
    }

    const palLabelInit = usingEmbeddedPal
        ? t('vxl_embedded_pal_name')
        : (activePalette ? activePalette.name : t('shp_pal_grayscale'));

    const buildVplOptionsHtml = () => {
        const curKey = activeVplEntry && activeVplEntry.target ? _vxlvTargetKey(activeVplEntry.target) : '';
        return [
            `<option value="__none__"${!curKey ? ' selected' : ''}>${escapeHtml(t('vxl_opt_none'))}</option>`,
            ...vplList.map((v, i) => (
                `<option value="${i}"${_vxlvTargetKey(v.target) === curKey ? ' selected' : ''}>${escapeHtml(v.name)}${v.originLabel ? ` (${escapeHtml(v.originLabel)})` : ''}</option>`
            ))
        ].join('');
    };

    const hvaList = Array.isArray(assembly.availableHvas) ? assembly.availableHvas.slice() : [];
    if (primaryPart.hva && primaryPart.hva.target) {
        const hk = _vxlvTargetKey(primaryPart.hva.target);
        if (!hvaList.some((h) => h && _vxlvTargetKey(h.target) === hk)) {
            hvaList.unshift({ name: primaryPart.hva.name, originLabel: primaryPart.hva.originLabel || '', target: primaryPart.hva.target });
        }
    }
    const buildHvaOptionsHtml = () => {
        const curKey = primaryPart.hva && primaryPart.hva.target ? _vxlvTargetKey(primaryPart.hva.target) : '';
        return [
            `<option value="__none__"${!curKey ? ' selected' : ''}>${escapeHtml(t('vxl_opt_none'))}</option>`,
            ...hvaList.map((h, i) => (
                `<option value="${i}"${_vxlvTargetKey(h.target) === curKey ? ' selected' : ''}>${escapeHtml(h.name)}${h.originLabel ? ` (${escapeHtml(h.originLabel)})` : ''}</option>`
            ))
        ].join('');
    };

    let wsActiveTab = _VXLV_WSX_TABS.includes(_vxlvWsxActiveTab) ? _vxlvWsxActiveTab : 'sections';
    const wsDiagCountText = () => {
        const n = Array.isArray(assembly.diagnostics) ? assembly.diagnostics.length : 0;
        return n > 0 ? ` (${n})` : '';
    };
    const wsTabHtml = (id, labelHtml) => (
        `<button type="button" class="vxl-ws-tab${wsActiveTab === id ? ' is-active' : ''}" data-vxl-tab="${id}" role="tab" aria-selected="${wsActiveTab === id ? 'true' : 'false'}">${labelHtml}</button>`
    );
    const wsPaneAttr = (id) => `data-vxl-pane="${id}"${wsActiveTab === id ? '' : ' hidden'}`;
    const modeOptionsHtml = _VXLV_VIEW_MODES.map((m) => (
        `<option value="${m}"${prefs.viewMode === m ? ' selected' : ''}>${escapeHtml(t(`vxl_mode_opt_${m}`))}</option>`
    )).join('');

    mountEl.innerHTML = `
        <div class="vxl-viewer vxl-ws" data-vxl-ws>
            <div class="vxl-ws-badges">
                <span class="vxl-viewer-badge vxl-viewer-badge-vxl">VXL</span>
                <span class="vxl-viewer-badge">${isTsNormals ? 'TS · 36n' : 'RA2 · 244n'}</span>
                <span class="vxl-viewer-badge">${escapeHtml(t('vxl_badge_sections', { count: totalSections }))}</span>
                <span class="vxl-viewer-badge">${escapeHtml(t('vxl_badge_voxels', { count: totalVoxels.toLocaleString(locale) }))}</span>
                ${contextChips.join('')}
            </div>

            <div class="vxl-ws-toolbar">
                <div class="vxl-ws-toolbar-row">
                    <div class="palette-pill-bar">
                        <button type="button" class="media-btn media-btn-icon" data-vxl-pal-prev data-hk-tip-action="palette-prev" data-hk-tip-key="mv_btn_pal_prev_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_prev_tip', 'palette-prev'))}">◀</button>
                        <button type="button" class="palette-pill" data-vxl-pal-btn data-hk-pal-pill data-hk-pal-fallback="tt_shp_palette" data-hk-pal-path="" data-tooltip="${escapeHtml(getPalettePillTooltip({ defaultTipKey: 'tt_shp_palette' }))}">
                            <span class="palette-strip-mini" data-vxl-pal-strip></span>
                            <span class="palette-pill-name" data-vxl-pal-label>${escapeHtml(palLabelInit)}</span>
                            <span aria-hidden="true">▾</span>
                        </button>
                        <button type="button" class="media-btn media-btn-icon" data-vxl-pal-next data-hk-tip-action="palette-next" data-hk-tip-key="mv_btn_pal_next_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_next_tip', 'palette-next'))}">▶</button>
                        <button type="button" class="palette-pin-btn" data-vxl-pal-pin data-tooltip="${escapeHtml(t('mv_btn_pin_tip'))}">${ICONS.pin}</button>
                    </div>
                </div>
                <div class="vxl-ws-toolbar-row">
                    <div class="vxl-seg-group" role="group" aria-label="${escapeHtml(t('vxl_ws_camera'))}">
                        <button type="button" class="vxl-seg-btn" data-vxl-cam="game" data-tooltip="${escapeHtml(t('tt_vxl_cam_game'))}">${escapeHtml(t('vxl_cam_game'))}</button>
                        <button type="button" class="vxl-seg-btn" data-vxl-cam="top" data-tooltip="${escapeHtml(t('tt_vxl_cam_top'))}">${escapeHtml(t('vxl_cam_top'))}</button>
                        <button type="button" class="vxl-seg-btn" data-vxl-cam="front" data-tooltip="${escapeHtml(t('tt_vxl_cam_front'))}">${escapeHtml(t('vxl_cam_front'))}</button>
                        <button type="button" class="vxl-seg-btn" data-vxl-cam="side" data-tooltip="${escapeHtml(t('tt_vxl_cam_side'))}">${escapeHtml(t('vxl_cam_side'))}</button>
                        <button type="button" class="vxl-seg-btn" data-vxl-cam-step="45" data-tooltip="${escapeHtml(t('tt_vxl_cam_facing'))}">45°</button>
                    </div>
                    <label class="vxl-ws-grid-sel">
                        <span>${escapeHtml(t('vxl_ws_grid_label'))}</span>
                        <select class="vxl-select" data-vxl-grid-sel aria-label="${escapeHtml(t('vxl_ws_grid_label'))}">
                            <option value="off"${prefs.isoGrid === 'off' ? ' selected' : ''}>${escapeHtml(t('vxl_ws_grid_off'))}</option>
                            <option value="ts"${prefs.isoGrid === 'ts' ? ' selected' : ''}>${escapeHtml(t('vxl_ws_grid_ts'))}</option>
                            <option value="ra2"${prefs.isoGrid === 'ra2' ? ' selected' : ''}>${escapeHtml(t('vxl_ws_grid_ra2'))}</option>
                        </select>
                    </label>
                    <select class="vxl-select vxl-ws-mode-select" data-vxl-mode-sel aria-label="${escapeHtml(t('vxl_ws_mode'))}" style="width:auto;">${modeOptionsHtml}</select>
                    <button type="button" class="media-btn" data-vxl-view-btn aria-haspopup="true"><span>${escapeHtml(t('vxl_ws_view'))}</span><span aria-hidden="true">▾</span></button>
                    <button type="button" class="media-btn" data-vxl-actions-btn aria-haspopup="menu"><span>${escapeHtml(t('vxl_ws_actions'))}</span><span aria-hidden="true">▾</span></button>
                </div>
            </div>

            <div class="vxl-ws-body" data-vxl-ws-body>
                <div class="vxl-ws-main">
                    <div class="vxl-stage vxl-ws-stage vxl-viewer-stage bg-${escapeHtml(prefs.bgMode)}" data-vxl-stage>
                        <canvas class="vxl-stage-canvas" data-vxl-canvas></canvas>
                        <div class="vxl-stage-hud">
                            <span class="vxl-stage-corner-badge" data-vxl-backend-badge>WebGL2</span>
                        </div>
                        <div class="vxl-stage-zoom-btns">
                            <button type="button" class="vxl-stage-zoom-btn" data-vxl-zoom-out aria-label="Zoom out">−</button>
                            <button type="button" class="vxl-stage-zoom-btn" data-vxl-zoom-in aria-label="Zoom in">+</button>
                        </div>
                        <span class="vxl-stage-hint">${escapeHtml(t('vxl_stage_hint'))}</span>
                    </div>

                    <div class="vxl-ws-mini-transport" data-vxl-mini-transport${maxFrames > 1 ? '' : ' hidden'}>
                        <button type="button" class="audio-play-btn" data-vxl-play aria-label="${escapeHtml(t('av_btn_play'))}" data-tooltip="${escapeHtml(t('tt_shp_play'))}">${ICONS.play}</button>
                        <input type="range" class="vxl-frame-slider" data-vxl-slider min="0" max="${Math.max(0, maxFrames - 1)}" step="1" value="0">
                        <span class="vxl-frame-readout" data-vxl-readout></span>
                    </div>

                    <div class="shp-eyedropper-bar vxl-eyedropper-bar is-idle" data-vxl-eye-bar>
                        <span class="shp-eye-swatch is-empty" data-vxl-eye-swatch></span>
                        <span data-vxl-eye-text>${escapeHtml(t('vxl_eye_idle'))}</span>
                        <span class="shp-eye-tag" data-vxl-eye-tag hidden></span>
                    </div>

                    <div class="vxl-remap-row">
                        <span class="vxl-row-label">${escapeHtml(t('shp_remap_label'))}</span>
                        <div class="shp-remap-strip">${remapHtml}</div>
                    </div>
                </div>

                <div class="vxl-ws-side" data-vxl-side>
                    <div class="vxl-ws-tabs" role="tablist">
                        ${wsTabHtml('sections', escapeHtml(t('vxl_ws_tab_sections')))}
                        ${wsTabHtml('lighting', escapeHtml(t('vxl_ws_tab_lighting')))}
                        ${wsTabHtml('details', `${escapeHtml(t('vxl_ws_tab_details'))}<span data-vxl-diag-count>${escapeHtml(wsDiagCountText())}</span>`)}
                    </div>

                    <div class="vxl-ws-pane" ${wsPaneAttr('sections')}>
                        <div class="vxl-parts-list" data-vxl-parts-list></div>
                        <div class="vxl-sec-tools" data-vxl-sec-tools>
                            <div class="vxl-sec-tools-hdr">
                                <span class="vxl-sec-sel-badge" data-vxl-sec-sel-badge></span>
                                ${((primaryPart.sections && primaryPart.sections.length) || 0) > 1 ? `
                                    <button type="button" class="vxl-sec-mini-btn" data-vxl-sec-sel-all data-tooltip="${escapeHtml(t('tt_vxl_sec_select_all'))}">${escapeHtml(t('vxl_imp_btn_all'))}</button>
                                ` : ''}
                            </div>
                            <div class="vxl-sec-tools-row">
                                <button type="button" class="vxl-chip-btn" data-vxl-sec-act="copy" data-tooltip="${escapeHtml(t('tt_vxl_sec_copy'))}">${ICONS.copy}<span>${escapeHtml(t('vxl_sec_btn_copy'))}</span></button>
                                ${isReadOnlyVxlInit ? '' : `
                                    <button type="button" class="vxl-chip-btn" data-vxl-sec-act="paste" disabled data-tooltip="${escapeHtml(t('tt_vxl_sec_paste_empty'))}">${ICONS.paste}<span>${escapeHtml(t('vxl_sec_btn_paste'))}</span></button>
                                    <button type="button" class="vxl-chip-btn" data-vxl-sec-act="import" data-tooltip="${escapeHtml(t('tt_vxl_sec_import'))}">${ICONS.folderPlus}<span>${escapeHtml(t('vxl_sec_btn_import'))}</span></button>
                                    <button type="button" class="vxl-chip-btn" data-vxl-sec-act="duplicate" data-tooltip="${escapeHtml(t('tt_vxl_sec_duplicate'))}">${ICONS.duplicate}<span>${escapeHtml(t('vxl_sec_btn_duplicate'))}</span></button>
                                    <button type="button" class="vxl-chip-btn vxl-chip-icon-only" data-vxl-sec-act="move-up" data-tooltip="${escapeHtml(t('tt_vxl_sec_move_up'))}">${ICONS.chevronUp}</button>
                                    <button type="button" class="vxl-chip-btn vxl-chip-icon-only" data-vxl-sec-act="move-down" data-tooltip="${escapeHtml(t('tt_vxl_sec_move_down'))}">${ICONS.chevronDown}</button>
                                    <button type="button" class="vxl-chip-btn vxl-chip-danger" data-vxl-sec-act="delete" data-tooltip="${escapeHtml(t('tt_vxl_sec_delete'))}">${ICONS.trash}<span>${escapeHtml(t('vxl_sec_btn_delete'))}</span></button>
                                `}
                            </div>
                            <div class="vxl-sec-clip-bar" data-vxl-sec-clip-bar hidden>
                                <span class="vxl-sec-clip-text" data-vxl-sec-clip-text></span>
                                <button type="button" class="vxl-sec-clip-clear" data-vxl-sec-clip-clear data-tooltip="${escapeHtml(t('tt_vxl_sec_clip_clear'))}">${ICONS.close}</button>
                            </div>
                            <div class="vxl-ws-resize-pills vxl-sec-hva-row" data-vxl-sync-names-wrap${primaryPart.hva && primaryPart.hva.target ? '' : ' hidden'}>
                                ${isReadOnlyVxlInit ? '' : `
                                    <label class="vxl-sec-sync-hva-chk" data-tooltip="${escapeHtml(t('tt_vxl_sec_sync_hva'))}">
                                        <input type="checkbox" data-vxl-sec-sync-hva${secToolsPrefs.syncHva ? ' checked' : ''}>
                                        <span data-vxl-sec-sync-hva-label>${escapeHtml(t('vxl_sec_sync_hva', { name: (primaryPart.hva && primaryPart.hva.name) || '.hva' }))}</span>
                                    </label>
                                `}
                                <button type="button" class="vxl-chip-btn" data-vxl-sync-names-btn>${ICONS.edit}<span>${escapeHtml(t('vxl_sync_names'))}</span></button>
                            </div>
                        </div>
                        <div class="vxl-ws-resize-card" data-vxl-resize-card hidden>
                            <div class="vxl-ws-group-title" data-vxl-rz-title></div>
                            <div class="vxl-ws-resize-row is-single">
                                <span>${escapeHtml(t('vxl_col_dim'))}</span>
                                <span data-vxl-rz-dims></span>
                            </div>
                            <div class="vxl-ws-resize-row is-single" data-vxl-rz-scope-row hidden>
                                <span>${escapeHtml(t('vxl_ws_resize_scope'))}</span>
                                <select class="vxl-select" data-vxl-rz-scope></select>
                            </div>
                            <div class="vxl-ws-resize-row is-single">
                                <span>${escapeHtml(t('vxl_ws_resize_percent'))}</span>
                                <div class="vxl-ws-rz-pct-wrap">
                                    <input type="range" min="10" max="500" step="1" value="100" data-vxl-rz-pct-range>
                                    <input type="number" min="5" max="2000" step="1" value="100" class="vxl-ws-rz-pct-num" data-vxl-rz-pct>
                                    <span>%</span>
                                </div>
                            </div>
                            <div class="vxl-ws-resize-pills">
                                ${[50, 80, 100, 125, 150, 200, 300, 400].map((p) => {
                                    if (p === 80) {
                                        return `<button type="button" data-vxl-rz-pct-pill="80" data-tooltip="${escapeHtml(t('tt_vxl_rz_ra2_to_ts'))}">80% (RA2→TS)</button>`;
                                    }
                                    if (p === 125) {
                                        return `<button type="button" data-vxl-rz-pct-pill="125" data-tooltip="${escapeHtml(t('tt_vxl_rz_ts_to_ra2'))}">125% (TS→RA2)</button>`;
                                    }
                                    return `<button type="button" data-vxl-rz-pct-pill="${p}">${p}%</button>`;
                                }).join('')}
                            </div>
                            <label class="vxl-ws-rz-check">
                                <input type="checkbox" data-vxl-rz-keep-ground checked>
                                <span>${escapeHtml(t('vxl_ws_resize_keep_ground'))}</span>
                            </label>
                            <label class="vxl-ws-rz-check" data-tooltip="${escapeHtml(t('tt_vxl_ws_resize_bake'))}">
                                <input type="checkbox" data-vxl-rz-bake checked>
                                <span>${escapeHtml(t('vxl_ws_resize_bake'))}</span>
                            </label>
                            <div class="vxl-ws-resize-row is-single">
                                <span>${escapeHtml(t('vxl_ws_resize_scale'))}</span>
                                <input type="number" step="0.001" data-vxl-rz-scale>
                            </div>
                            <div class="vxl-ws-resize-vec">
                                <span>${escapeHtml(t('vxl_ws_resize_min'))}</span>
                                <div class="vxl-ws-resize-vec-grid">
                                    <label><span>X</span><input type="number" step="0.5" data-vxl-rz-min="0"></label>
                                    <label><span>Y</span><input type="number" step="0.5" data-vxl-rz-min="1"></label>
                                    <label><span>Z</span><input type="number" step="0.5" data-vxl-rz-min="2"></label>
                                </div>
                            </div>
                            <div class="vxl-ws-resize-vec">
                                <span>${escapeHtml(t('vxl_ws_resize_max'))}</span>
                                <div class="vxl-ws-resize-vec-grid">
                                    <label><span>X</span><input type="number" step="0.5" data-vxl-rz-max="0"></label>
                                    <label><span>Y</span><input type="number" step="0.5" data-vxl-rz-max="1"></label>
                                    <label><span>Z</span><input type="number" step="0.5" data-vxl-rz-max="2"></label>
                                </div>
                            </div>
                            <div class="vxl-ws-resize-pills">
                                <button type="button" data-vxl-rz-center>${escapeHtml(t('vxl_ws_resize_center'))}</button>
                                <button type="button" data-vxl-rz-ground>${escapeHtml(t('vxl_ws_resize_ground'))}</button>
                                <button type="button" data-vxl-rz-reset>${escapeHtml(t('vxl_ws_resize_reset'))}</button>
                                <button type="button" class="btn-accent" data-vxl-rz-apply>${escapeHtml(t('vxl_ws_resize_apply'))}</button>
                            </div>
                        </div>
                        ${(hasTurret || hasBarrel) ? `
                            <div class="vxl-articulation-box">
                                ${hasTurret ? `
                                    <div class="vxl-slider-row">
                                        <span>${escapeHtml(t('vxl_turret_yaw'))}</span>
                                        <input type="range" class="vxl-range" data-vxl-tur-yaw min="-180" max="180" step="1" value="0">
                                        <span class="vxl-range-val" data-vxl-tur-yaw-val>0°</span>
                                    </div>
                                ` : ''}
                                <div class="vxl-tur-offset-row">
                                    <span class="vxl-tur-offset-lbl" data-tooltip="${escapeHtml(t('tt_vxl_turret_spin'))}">${escapeHtml(t('vxl_turret_spin'))}</span>
                                    <input type="number" class="vxl-tur-offset-inp" data-vxl-tur-spin min="-360" max="360" step="5" value="0" data-tooltip="${escapeHtml(t('tt_vxl_turret_spin'))}">
                                    <span class="vxl-tur-offset-unit">${escapeHtml(t('vxl_turret_spin_unit'))}</span>
                                    <button type="button" class="vxl-chip-btn" data-vxl-tur-spin-stop data-tooltip="${escapeHtml(t('tt_vxl_turret_spin_stop'))}">0</button>
                                </div>
                                ${hasBarrel ? `
                                    <div class="vxl-slider-row">
                                        <span>${escapeHtml(t('vxl_barrel_pitch'))}</span>
                                        <input type="range" class="vxl-range" data-vxl-barl-pitch min="-15" max="45" step="1" value="0">
                                        <span class="vxl-range-val" data-vxl-barl-pitch-val>0°</span>
                                    </div>
                                ` : ''}
                                <div class="vxl-tur-offset-row">
                                    <span class="vxl-tur-offset-lbl" data-tooltip="${escapeHtml(t('tt_vxl_turret_offset'))}">${escapeHtml(t('vxl_turret_offset'))}</span>
                                    <input type="number" class="vxl-tur-offset-inp" data-vxl-tur-offset min="-2048" max="2048" step="1" value="0">
                                    <span class="vxl-tur-offset-unit">${escapeHtml(t('vxl_turret_offset_unit'))}</span>
                                    <button type="button" class="vxl-chip-btn" data-vxl-tur-offset-read data-tooltip="${escapeHtml(t('tt_vxl_turret_offset_read'))}">${escapeHtml(t('vxl_turret_offset_read'))}</button>
                                    <label class="vxl-tur-offset-auto" data-tooltip="${escapeHtml(t('tt_vxl_turret_offset_auto'))}">
                                        <input type="checkbox" data-vxl-tur-offset-auto${secToolsPrefs.autoReadTurretOffset ? ' checked' : ''}>
                                        <span>${escapeHtml(t('vxl_turret_offset_auto'))}</span>
                                    </label>
                                </div>
                                <div class="vxl-tur-offset-src" data-vxl-tur-offset-src hidden></div>
                                <button type="button" class="vxl-chip-btn" data-vxl-art-reset>${escapeHtml(t('vxl_btn_reset_pose'))}</button>
                            </div>
                        ` : ''}
                        <div class="vxl-section-table-wrap" data-vxl-sec-table></div>
                    </div>

                    <div class="vxl-ws-pane" ${wsPaneAttr('lighting')}>
                        <div class="vxl-preset-row">
                            <button type="button" class="vxl-chip-btn" data-vxl-lpreset="ra2">RA2 / YR</button>
                            <button type="button" class="vxl-chip-btn" data-vxl-lpreset="ts">TS / FS</button>
                            <button type="button" class="vxl-toggle-pill${prefs.useVpl ? ' active' : ''}" data-vxl-use-vpl data-tooltip="${escapeHtml(t('tt_vxl_use_vpl'))}">VPL</button>
                            <button type="button" class="vxl-chip-btn vxl-ws-lreset-btn" data-vxl-lreset>${escapeHtml(t('vxl_ws_resize_reset'))}</button>
                        </div>
                        <label class="vxl-ws-lock-row" data-tooltip="${escapeHtml(t('tt_vxl_ws_lock_light_model'))}">
                            <input type="checkbox" data-vxl-lock-light${prefs.lightFrame === 'world' ? ' checked' : ''}>
                            <span>${escapeHtml(t('vxl_ws_lock_light_model'))}</span>
                        </label>
                        <div class="vxl-control-row">
                            <span class="vxl-row-label">${escapeHtml(t('vxl_normal_src'))}</span>
                            <div class="vxl-seg-group">
                                <button type="button" class="vxl-seg-btn${prefs.normalSource === 'file' ? ' active' : ''}" data-vxl-nsrc="file">${escapeHtml(t('vxl_norm_file'))}</button>
                                <button type="button" class="vxl-seg-btn${prefs.normalSource === 'computed' ? ' active' : ''}" data-vxl-nsrc="computed">${escapeHtml(t('vxl_norm_computed'))}</button>
                                <button type="button" class="vxl-seg-btn${prefs.normalSource === 'flat' ? ' active' : ''}" data-vxl-nsrc="flat">${escapeHtml(t('vxl_norm_flat'))}</button>
                            </div>
                        </div>
                        <div class="vxl-control-grid">
                            <div class="vxl-slider-row"><span>${escapeHtml(t('vxl_light_az'))}</span><input type="range" class="vxl-range" data-vxl-lslider="lightAz" min="0" max="360" value="${prefs.lightAz}"><span class="vxl-range-val" data-vxl-lval="lightAz">${prefs.lightAz}°</span></div>
                            <div class="vxl-slider-row"><span>${escapeHtml(t('vxl_light_el'))}</span><input type="range" class="vxl-range" data-vxl-lslider="lightEl" min="-45" max="89" value="${prefs.lightEl}"><span class="vxl-range-val" data-vxl-lval="lightEl">${prefs.lightEl}°</span></div>
                            <div class="vxl-slider-row"><span>${escapeHtml(t('vxl_light_amb'))}</span><input type="range" class="vxl-range" data-vxl-lslider="ambient" min="0" max="100" value="${prefs.ambient}"><span class="vxl-range-val" data-vxl-lval="ambient">${prefs.ambient}%</span></div>
                            <div class="vxl-slider-row"><span>${escapeHtml(t('vxl_light_diff'))}</span><input type="range" class="vxl-range" data-vxl-lslider="diffuse" min="0" max="100" value="${prefs.diffuse}"><span class="vxl-range-val" data-vxl-lval="diffuse">${prefs.diffuse}%</span></div>
                            <div class="vxl-slider-row"><span>${escapeHtml(t('vxl_light_spec'))}</span><input type="range" class="vxl-range" data-vxl-lslider="specular" min="0" max="100" value="${prefs.specular}"><span class="vxl-range-val" data-vxl-lval="specular">${prefs.specular}%</span></div>
                        </div>
                        <div class="vxl-control-row">
                            <span class="vxl-row-label">AO</span>
                            <div class="vxl-seg-group">
                                <button type="button" class="vxl-seg-btn${prefs.aoMode === 'off' ? ' active' : ''}" data-vxl-ao="off">${escapeHtml(t('vxl_ao_off'))}</button>
                                <button type="button" class="vxl-seg-btn${prefs.aoMode === 'contact' ? ' active' : ''}" data-vxl-ao="contact">${escapeHtml(t('vxl_ao_contact'))}</button>
                                <button type="button" class="vxl-seg-btn${prefs.aoMode === 'raycast' ? ' active' : ''}" data-vxl-ao="raycast">${escapeHtml(t('vxl_ao_raycast'))}</button>
                            </div>
                            <select class="vxl-select vxl-ao-qual-select" data-vxl-ao-qual${prefs.aoMode === 'raycast' ? '' : ' hidden'}>
                                <option value="low"${_vxlvAoQuality === 'low' ? ' selected' : ''}>${escapeHtml(t('vxl_ao_qual_low'))}</option>
                                <option value="high"${_vxlvAoQuality === 'high' ? ' selected' : ''}>${escapeHtml(t('vxl_ao_qual_high'))}</option>
                                <option value="ultra"${_vxlvAoQuality === 'ultra' ? ' selected' : ''}>${escapeHtml(t('vxl_ao_qual_ultra'))}</option>
                            </select>
                        </div>
                        <div class="vxl-slider-row">
                            <span>${escapeHtml(t('vxl_ao_strength'))}</span>
                            <input type="range" class="vxl-range" data-vxl-lslider="aoStrength" min="0" max="100" value="${prefs.aoStrength}">
                            <span class="vxl-range-val" data-vxl-lval="aoStrength">${prefs.aoStrength}%</span>
                        </div>
                    </div>

                    <div class="vxl-ws-pane" ${wsPaneAttr('details')}>
                        <div class="vxl-ws-group-title">${escapeHtml(t('vxl_ws_details_companions'))}</div>
                        <div class="vxl-companion-row">
                            <span class="vxl-row-label">HVA</span>
                            <select class="vxl-select" data-vxl-hva-sel>${buildHvaOptionsHtml()}</select>
                            <button type="button" class="media-btn media-btn-icon" data-vxl-hva-browse data-tooltip="${escapeHtml(t('tt_vxl_browse_hva'))}">${ICONS.folder}</button>
                        </div>
                        <div class="vxl-companion-row">
                            <span class="vxl-row-label">VPL</span>
                            <select class="vxl-select" data-vxl-vpl-sel>${buildVplOptionsHtml()}</select>
                            <button type="button" class="media-btn media-btn-icon" data-vxl-vpl-browse data-tooltip="${escapeHtml(t('tt_vxl_browse_vpl'))}">${ICONS.folder}</button>
                        </div>
                        <div class="vxl-ws-anim-row" data-vxl-anim-row${maxFrames > 1 ? '' : ' hidden'}>
                            <button type="button" class="audio-toggle-btn${prefs.loop ? ' active' : ''}" data-vxl-loop aria-label="${escapeHtml(t('av_btn_loop'))}" data-tooltip="${escapeHtml(t('tt_shp_loop'))}">${ICONS.repeat}</button>
                            <select class="vxl-fps-select" data-vxl-fps aria-label="FPS" data-tooltip="${escapeHtml(t('tt_shp_fps'))}">${fpsOptionsHtml}</select>
                            <button type="button" class="vxl-toggle-pill${prefs.interpolateHva ? ' active' : ''}" data-vxl-slerp data-tooltip="${escapeHtml(t('tt_vxl_slerp'))}">SLERP</button>
                        </div>
                        <div class="vxl-ws-group-title">${escapeHtml(t('vxl_ws_details_specs'))}</div>
                        <div class="inspector-specs-section is-compact">
                            ${entry && entry.name ? `<div class="inspector-specs-title">${escapeHtml(entry.name)}</div>` : ''}
                            <div class="vxl-viewer-specs" data-vxl-specs></div>
                        </div>
                        <div data-vxl-diag-host>${_vxlvRenderDiagnosticsHtml(assembly.diagnostics, !primaryPart.hva)}</div>
                    </div>
                </div>
            </div>
        </div>
    `;

    // Query DOM refs
    const stageEl = mountEl.querySelector('[data-vxl-stage]');
    const canvasEl = mountEl.querySelector('[data-vxl-canvas]');
    const backendBadgeEl = mountEl.querySelector('[data-vxl-backend-badge]');
    const palPrevBtn = mountEl.querySelector('[data-vxl-pal-prev]');
    const palBtn = mountEl.querySelector('[data-vxl-pal-btn]');
    const palStripEl = mountEl.querySelector('[data-vxl-pal-strip]');
    const palLabelEl = mountEl.querySelector('[data-vxl-pal-label]');
    const palNextBtn = mountEl.querySelector('[data-vxl-pal-next]');
    const palPinBtn = mountEl.querySelector('[data-vxl-pal-pin]');
    const embedPalBtn = mountEl.querySelector('[data-vxl-embed-pal]');
    const assembleParentBtn = mountEl.querySelector('[data-vxl-assemble-parent]');
    const modeSel = mountEl.querySelector('[data-vxl-mode-sel]');
    const viewBtn = mountEl.querySelector('[data-vxl-view-btn]');
    const actionsBtn = mountEl.querySelector('[data-vxl-actions-btn]');
    const syncNamesWrapEl = mountEl.querySelector('[data-vxl-sync-names-wrap]');
    const syncNamesBtn = mountEl.querySelector('[data-vxl-sync-names-btn]');
    const eyeBarEl = mountEl.querySelector('[data-vxl-eye-bar]');
    const eyeSwatchEl = mountEl.querySelector('[data-vxl-eye-swatch]');
    const eyeTextEl = mountEl.querySelector('[data-vxl-eye-text]');
    const eyeTagEl = mountEl.querySelector('[data-vxl-eye-tag]');
    const miniTransportEl = mountEl.querySelector('[data-vxl-mini-transport]');
    const animRowEl = mountEl.querySelector('[data-vxl-anim-row]');
    const playBtn = mountEl.querySelector('[data-vxl-play]');
    const loopBtn = mountEl.querySelector('[data-vxl-loop]');
    const fpsSel = mountEl.querySelector('[data-vxl-fps]');
    const slerpBtn = mountEl.querySelector('[data-vxl-slerp]');
    const readoutEl = mountEl.querySelector('[data-vxl-readout]');
    const sliderEl = mountEl.querySelector('[data-vxl-slider]');
    const partsListEl = mountEl.querySelector('[data-vxl-parts-list]');
    const hvaSel = mountEl.querySelector('[data-vxl-hva-sel]');
    const hvaBrowseBtn = mountEl.querySelector('[data-vxl-hva-browse]');
    const vplSel = mountEl.querySelector('[data-vxl-vpl-sel]');
    const vplBrowseBtn = mountEl.querySelector('[data-vxl-vpl-browse]');
    const diagCountEl = mountEl.querySelector('[data-vxl-diag-count]');
    const useVplBtn = mountEl.querySelector('[data-vxl-use-vpl]');
    const aoQualSel = mountEl.querySelector('[data-vxl-ao-qual]');
    const diagHostEl = mountEl.querySelector('[data-vxl-diag-host]');
    const specsEl = mountEl.querySelector('[data-vxl-specs]');
    const secTableEl = mountEl.querySelector('[data-vxl-sec-table]');

    let effectiveRemapped = vxlApplyRemapToPalette(basePaletteColors, _vxlvGetRemapRgb(prefs.remapId));
    let rebindVxlStageCanvas = null;

    const hydrateVxlRenderer = (targetRenderer) => {
        targetRenderer.setNormalTables(normalTables);
        targetRenderer.setAssembly(assembly);
        if (parsedVpl) targetRenderer.setVpl(parsedVpl, true);
        for (let i = 0; i < parsedMeshes.length; i++) {
            if (parsedMeshes[i]) targetRenderer.setPartMesh(i, parsedMeshes[i], true);
        }
        targetRenderer.setPalette(effectiveRemapped, true);
    };

    // Initialize WebGL2 renderer with automatic Canvas2D software fallback on context loss
    const renderer = _vxlvCreateResilientRenderer(canvasEl, {
        ...prefs,
        defaultCellWidthPx: isTsNormals ? 48 : 60
    }, {
        isStale,
        onFallback: (nextRenderer, nextCanvas) => {
            hydrateVxlRenderer(nextRenderer);
            if (backendBadgeEl) {
                backendBadgeEl.textContent = 'Canvas2D';
                backendBadgeEl.classList.add('is-fallback');
            }
            if (typeof rebindVxlStageCanvas === 'function') {
                rebindVxlStageCanvas(nextCanvas);
            }
            showNotification(t('vxl_webgl_fallback_toast', { name: entry.name || 'VXL' }), 'warning', 4500);
        }
    });
    if (backendBadgeEl) {
        const isGl = renderer.getBackend() === 'webgl2';
        backendBadgeEl.textContent = isGl ? 'WebGL2' : 'Canvas2D';
        backendBadgeEl.classList.toggle('is-fallback', !isGl);
    }
    hydrateVxlRenderer(renderer);

    let currentMaxFrames = maxFrames;
    let currentFrameFloat = 0;
    let isPlaying = false;
    let autoSpin = false;
    let turretSpinDegPerSec = 0;
    let isScrubbingSlider = false;
    let animRafId = null;
    let lastAnimMs = 0;
    let lastPickHit = null;

    const updateEyedropper = (hit) => {
        lastPickHit = hit || null;
        if (!eyeBarEl || !eyeSwatchEl || !eyeTextEl || !eyeTagEl) return;
        if (!hit) {
            eyeBarEl.classList.add('is-idle');
            eyeSwatchEl.className = 'shp-eye-swatch is-empty';
            eyeSwatchEl.style.backgroundColor = '';
            eyeTextEl.textContent = t('vxl_eye_idle');
            eyeTagEl.hidden = true;
            return;
        }
        const rgb = effectiveRemapped[hit.colorIdx] || hit.rgb || [0, 0, 0];
        const hex = _vxlvRgbToHex(rgb);
        eyeBarEl.classList.remove('is-idle');
        eyeSwatchEl.className = hit.colorIdx === 0 ? 'shp-eye-swatch is-zero' : 'shp-eye-swatch';
        eyeSwatchEl.style.backgroundColor = hit.colorIdx === 0 ? '' : hex;
        eyeTextEl.textContent = `${hit.secName} · (${hit.x},${hit.y},${hit.z}) · #${hit.colorIdx} · N#${hit.normalIdx} · ${hex}`;
        const role = _vxlvRoleForPaletteIndex(hit.colorIdx);
        if (role) {
            eyeTagEl.className = `shp-eye-tag ${role.cls}`;
            eyeTagEl.textContent = role.label;
            eyeTagEl.hidden = false;
        } else {
            eyeTagEl.hidden = true;
        }
    };

    const syncPaletteUiAndGpu = (silentRender = false) => {
        const srcCols = hoverPaletteColors || basePaletteColors;
        effectiveRemapped = vxlApplyRemapToPalette(srcCols, _vxlvGetRemapRgb(prefs.remapId));
        renderer.setPalette(effectiveRemapped, silentRender);
        const shownPal = hoverPaletteSource || (usingEmbeddedPal ? null : activePalette);
        const shownName = hoverPaletteName || (usingEmbeddedPal
            ? t('vxl_embedded_pal_name')
            : (activePalette ? activePalette.name : t('shp_pal_grayscale')));

        if (palStripEl) {
            palStripEl.innerHTML = _vxlvBuildStripSpansHtml(_vxlvSampleStripColors(effectiveRemapped, 16));
        }
        if (palLabelEl) palLabelEl.textContent = shownName;
        if (palBtn) {
            const palPath = shownPal ? (shownPal.fullPathTooltip || shownPal.name || '') : '';
            palBtn.setAttribute('data-hk-pal-path', palPath);
            palBtn.setAttribute('data-tooltip', getPalettePillTooltip({ path: palPath, defaultTipKey: 'tt_shp_palette' }));
        }
        if (palPinBtn) {
            const tab = getActiveTab();
            const isPinned = !!(tab && tab.kind === 'explorer' && tab.pinnedPalette);
            palPinBtn.classList.toggle('pinned', isPinned);
            palPinBtn.setAttribute('data-tooltip', isPinned ? t('mv_popover_unpin_tip') : t('mv_btn_pin_tip'));
        }
        if (embedPalBtn) {
            embedPalBtn.classList.toggle('active', usingEmbeddedPal);
        }
        if (lastPickHit) updateEyedropper(lastPickHit);
    };

    const updateSpecsAndTable = () => {
        if (diagCountEl) diagCountEl.textContent = wsDiagCountText();
        if (specsEl) {
            const bMin = assembly.worstBoundsMin || [0, 0, 0];
            const bMax = assembly.worstBoundsMax || [0, 0, 0];
            const extStr = `${(bMax[0] - bMin[0]).toFixed(1)} × ${(bMax[1] - bMin[1]).toFixed(1)} × ${(bMax[2] - bMin[2]).toFixed(1)}`;
            const rows = [
                [t('shp_spec_format'), isTsNormals ? 'VXL (TS · 36 normals)' : 'VXL (RA2/YR · 244 normals)'],
                [t('vxl_spec_parts'), `${assembly.parts.length} (${totalSections} sec)`],
                [t('vxl_spec_voxels'), `${totalVoxels.toLocaleString(locale)} (${totalFaces.toLocaleString(locale)} ${t('vxl_faces_unit')})`],
                [t('vxl_spec_bounds'), extStr],
                [t('vxl_spec_min_bs'), Number(primaryPart.minBoundScale || 0).toFixed(4)],
                ['VPL', activeVplEntry ? activeVplEntry.name : t('vxl_opt_none')],
                [t('shp_spec_palette'), usingEmbeddedPal ? t('vxl_embedded_pal_name') : (activePalette ? activePalette.name : t('shp_pal_grayscale'))],
                ...buildInspectorFileMetaRows(pane, entry, {
                    includeType: false,
                    includeSize: true,
                    sizeOverride: assembly.fileSize
                })
            ];
            specsEl.innerHTML = rows.map(([k, v]) => (
                `<span class="vxl-viewer-specs-key">${escapeHtml(k)}</span><span class="vxl-viewer-specs-val">${escapeHtml(v)}</span>`
            )).join('');
        }
        if (secTableEl) {
            const sRows = [];
            assembly.parts.forEach((pt) => {
                (pt.sections || []).forEach((s) => {
                    const sz = s.size || [0, 0, 0];
                    const bs = s.boundScale || [1, 1, 1];
                    const nm = assembly.parts.length > 1 ? `${pt.name}:${s.name}` : s.name;
                    sRows.push(`
                        <tr>
                            <td title="${escapeHtml(nm)}">${escapeHtml(nm)}</td>
                            <td>${sz[0]}×${sz[1]}×${sz[2]}</td>
                            <td>${Number(s.scale || 0).toFixed(3)}</td>
                            <td>${Number(bs[0]).toFixed(2)}</td>
                            <td>${Number(s.voxelCount || 0).toLocaleString(locale)}</td>
                            <td>${Number(s.transformDet || 1).toFixed(2)}</td>
                        </tr>
                    `);
                });
            });
            secTableEl.innerHTML = `
                <table class="vxl-section-table">
                    <thead>
                        <tr>
                            <th>${escapeHtml(t('vxl_col_section'))}</th>
                            <th>${escapeHtml(t('vxl_col_dim'))}</th>
                            <th>${escapeHtml(t('vxl_col_scale'))}</th>
                            <th>BS</th>
                            <th>Vox</th>
                            <th>det</th>
                        </tr>
                    </thead>
                    <tbody>${sRows.join('')}</tbody>
                </table>
            `;
        }
    };

    let resizeSecIdx = -1;
    let selectResizeSection = () => {};
    const isReadOnlyVxl = isBagLocation(pane.location);
    const primarySecCount = Array.isArray(primaryPart.sections) ? primaryPart.sections.length : 0;
    const selectedSecIndices = new Set(primarySecCount > 0 ? [0] : []);
    let lastAnchorSecIdx = primarySecCount > 0 ? 0 : -1;
    let vxlClipSummary = null;
    let sectionOpBusy = false;

    const secSelBadgeEl = mountEl.querySelector('[data-vxl-sec-sel-badge]');
    const secSelAllBtn = mountEl.querySelector('[data-vxl-sec-sel-all]');
    const secCopyBtn = mountEl.querySelector('[data-vxl-sec-act="copy"]');
    const secPasteBtn = mountEl.querySelector('[data-vxl-sec-act="paste"]');
    const secImportBtn = mountEl.querySelector('[data-vxl-sec-act="import"]');
    const secDupBtn = mountEl.querySelector('[data-vxl-sec-act="duplicate"]');
    const secUpBtn = mountEl.querySelector('[data-vxl-sec-act="move-up"]');
    const secDownBtn = mountEl.querySelector('[data-vxl-sec-act="move-down"]');
    const secDelBtn = mountEl.querySelector('[data-vxl-sec-act="delete"]');
    const secClipBarEl = mountEl.querySelector('[data-vxl-sec-clip-bar]');
    const secClipTextEl = mountEl.querySelector('[data-vxl-sec-clip-text]');
    const secClipClearBtn = mountEl.querySelector('[data-vxl-sec-clip-clear]');
    const secSyncHvaChk = mountEl.querySelector('[data-vxl-sec-sync-hva]');
    const secSyncHvaLabelEl = mountEl.querySelector('[data-vxl-sec-sync-hva-label]');

    const getSortedSelectedSecs = () => Array.from(selectedSecIndices)
        .filter((i) => Number.isInteger(i) && i >= 0 && i < primarySecCount)
        .sort((a, b) => a - b);

    const getCompanionHvaSyncTarget = (overrideBool = null) => {
        if (isReadOnlyVxl) return null;
        const want = overrideBool === null
            ? Boolean(secSyncHvaChk && secSyncHvaChk.checked)
            : Boolean(overrideBool);
        if (!want) return null;
        const hva = primaryPart && primaryPart.hva;
        if (!hva || !hva.target || hva.target.kind === 'builtinPalette' || hva.target.kind === 'bagEntry') {
            return null;
        }
        return hva.target;
    };

    const syncSectionToolsUi = () => {
        const sel = getSortedSelectedSecs();
        const selCount = sel.length;
        if (secSelBadgeEl) {
            if (primarySecCount <= 1) {
                secSelBadgeEl.textContent = t('vxl_sec_sel_hint_single', { count: primarySecCount });
            } else {
                secSelBadgeEl.textContent = t('vxl_sec_sel_count', { selected: selCount, total: primarySecCount });
            }
        }
        if (secSelAllBtn) {
            secSelAllBtn.textContent = selCount >= primarySecCount ? t('vxl_imp_btn_none') : t('vxl_imp_btn_all');
        }
        if (secCopyBtn) secCopyBtn.disabled = sectionOpBusy || selCount === 0;
        if (secDupBtn) secDupBtn.disabled = sectionOpBusy || isReadOnlyVxl || selCount === 0 || (primarySecCount + selCount > 256);
        if (secDelBtn) secDelBtn.disabled = sectionOpBusy || isReadOnlyVxl || selCount === 0 || selCount >= primarySecCount;
        if (secUpBtn) secUpBtn.disabled = sectionOpBusy || isReadOnlyVxl || selCount === 0 || primarySecCount <= 1 || sel[0] <= 0;
        if (secDownBtn) secDownBtn.disabled = sectionOpBusy || isReadOnlyVxl || selCount === 0 || primarySecCount <= 1 || sel[sel.length - 1] >= primarySecCount - 1;
        if (secImportBtn) secImportBtn.disabled = sectionOpBusy || isReadOnlyVxl || primarySecCount >= 256;
        if (secPasteBtn) {
            const hasClip = !!(vxlClipSummary && vxlClipSummary.sectionCount > 0);
            secPasteBtn.disabled = sectionOpBusy || isReadOnlyVxl || !hasClip || (primarySecCount + (hasClip ? vxlClipSummary.sectionCount : 0) > 256);
            if (hasClip) {
                const previewNames = (vxlClipSummary.sectionNames || []).slice(0, 4).join(', ')
                    + ((vxlClipSummary.sectionNames || []).length > 4 ? '…' : '');
                secPasteBtn.setAttribute('data-tooltip', t('tt_vxl_sec_paste_ready', {
                    count: vxlClipSummary.sectionCount,
                    source: vxlClipSummary.sourceName,
                    names: previewNames
                }));
            } else {
                secPasteBtn.setAttribute('data-tooltip', t('tt_vxl_sec_paste_empty'));
            }
        }
        if (secClipBarEl && secClipTextEl) {
            const hasClip = !!(vxlClipSummary && vxlClipSummary.sectionCount > 0);
            secClipBarEl.hidden = !hasClip;
            if (hasClip) {
                const trackTag = vxlClipSummary.hasHvaTracks ? ' · HVA' : '';
                secClipTextEl.textContent = `${t('vxl_sec_clip_status', {
                    count: vxlClipSummary.sectionCount,
                    source: vxlClipSummary.sourceName
                })}${trackTag}`;
            }
        }
        if (secSyncHvaLabelEl) {
            const hName = (primaryPart && primaryPart.hva && primaryPart.hva.name) || '.hva';
            secSyncHvaLabelEl.textContent = t('vxl_sec_sync_hva', { name: hName });
        }
        refreshTooltips(mountEl.querySelector('[data-vxl-sec-tools]') || mountEl);
    };

    const refreshVxlClipboardState = async () => {
        try {
            const info = await api.vxlClipboardInfo();
            if (isStale()) return;
            vxlClipSummary = info || null;
            syncSectionToolsUi();
        } catch (_) {}
    };

    const runSectionStructuralEdit = async (op, syncHvaOverride = null) => {
        if (isReadOnlyVxl || sectionOpBusy) return;
        sectionOpBusy = true;
        syncSectionToolsUi();
        const destLocation = cloneLocation(pane.location);
        const expectedDestGeneration = isMixLocation(destLocation) ? pane.generation : null;
        const hvaSyncTarget = getCompanionHvaSyncTarget(syncHvaOverride);
        try {
            const res = await api.editVxlFile({
                target,
                destLocation,
                fileName: entry.name,
                op,
                conflictPolicy: 'overwrite',
                expectedDestGeneration,
                sourcePaneId: pane.id,
                hvaSyncTarget
            });
            if (!(await _vxlvHandleSwapLocked(res, pane))) return;
            await _vxlvReloadMatchingPanes(destLocation, entry.name);
            if (res && res.hvaSynced && hvaSyncTarget) {
                const hDest = _vxlvResolveTargetDest(hvaSyncTarget, res.hvaSavedName || '');
                if (hDest && hDest.destLocation && !locationsEqual(hDest.destLocation, destLocation)) {
                    await _vxlvReloadMatchingPanes(hDest.destLocation, null);
                }
            }
            const baseMsg = (res && res.summary) ? `${entry.name}: ${res.summary}` : t('vxl_edit_done', { name: entry.name });
            const fullMsg = (res && res.hvaSynced && res.hvaSavedName)
                ? `${baseMsg} (${t('vxl_sec_hva_synced_tag', { name: res.hvaSavedName })})`
                : baseMsg;
            showNotification(fullMsg, 'success', 3600);
            if (!isStale()) renderInspectorSlot(pane, true);
        } catch (err) {
            showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 4800);
        } finally {
            sectionOpBusy = false;
            if (!isStale()) syncSectionToolsUi();
        }
    };

    if (secSyncHvaChk) {
        secSyncHvaChk.addEventListener('change', () => {
            _vxlvSaveSectionToolsPrefs({ syncHva: !!secSyncHvaChk.checked });
        });
    }
    if (secSelAllBtn) {
        secSelAllBtn.addEventListener('click', () => {
            const allSelected = selectedSecIndices.size >= primarySecCount;
            selectedSecIndices.clear();
            if (!allSelected) {
                for (let i = 0; i < primarySecCount; i++) selectedSecIndices.add(i);
            }
            renderPartsPanel();
            syncSectionToolsUi();
        });
    }
    if (secCopyBtn) {
        secCopyBtn.addEventListener('click', async () => {
            const sel = getSortedSelectedSecs();
            if (sel.length === 0) return;
            try {
                const summary = await api.vxlClipboardCopy({
                    sessionId,
                    partIndex: 0,
                    sectionIndices: sel,
                    sourceName: entry.name
                });
                if (isStale()) return;
                vxlClipSummary = summary || null;
                syncSectionToolsUi();
                showNotification(t('vxl_sec_copied_toast', { count: sel.length, name: entry.name }), 'success', 2600);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vxl_copy_error'), 'error', 4000);
            }
        });
    }
    if (secClipClearBtn) {
        secClipClearBtn.addEventListener('click', async () => {
            try {
                await api.vxlClipboardClear();
                if (isStale()) return;
                vxlClipSummary = null;
                syncSectionToolsUi();
            } catch (_) {}
        });
    }
    if (secPasteBtn) {
        secPasteBtn.addEventListener('click', async () => {
            if (!vxlClipSummary || !vxlClipSummary.sectionCount) return;
            const sel = getSortedSelectedSecs();
            const insertAt = sel.length > 0 ? (sel[sel.length - 1] + 1) : primarySecCount;
            const srcNorm = Number(vxlClipSummary.sourceNormalType) === 2 ? 2 : 4;
            const dstNorm = Number(primaryPart.normalType) === 2 ? 2 : 4;
            await runSectionStructuralEdit({
                kind: 'pasteSections',
                insertAt,
                convertNormals: srcNorm !== dstNorm
            });
        });
    }
    if (secDupBtn) {
        secDupBtn.addEventListener('click', async () => {
            const sel = getSortedSelectedSecs();
            if (sel.length === 0) return;
            await runSectionStructuralEdit({
                kind: 'duplicateSections',
                sectionIndices: sel
            });
        });
    }
    const moveSelectedSections = async (delta) => {
        const sel = getSortedSelectedSecs();
        if (sel.length === 0 || primarySecCount <= 1) return;
        const selSet = new Set(sel);
        const order = Array.from({ length: primarySecCount }, (_, i) => i);
        let moved = false;
        if (delta < 0) {
            for (let i = 1; i < order.length; i++) {
                if (selSet.has(order[i]) && !selSet.has(order[i - 1])) {
                    const tmp = order[i - 1];
                    order[i - 1] = order[i];
                    order[i] = tmp;
                    moved = true;
                }
            }
        } else {
            for (let i = order.length - 2; i >= 0; i--) {
                if (selSet.has(order[i]) && !selSet.has(order[i + 1])) {
                    const tmp = order[i + 1];
                    order[i + 1] = order[i];
                    order[i] = tmp;
                    moved = true;
                }
            }
        }
        if (!moved) return;
        await runSectionStructuralEdit({ kind: 'reorderSections', order });
    };
    if (secUpBtn) secUpBtn.addEventListener('click', () => moveSelectedSections(-1));
    if (secDownBtn) secDownBtn.addEventListener('click', () => moveSelectedSections(1));
    if (secDelBtn) {
        secDelBtn.addEventListener('click', async () => {
            const sel = getSortedSelectedSecs();
            if (sel.length === 0 || sel.length >= primarySecCount) return;
            const secs = Array.isArray(primaryPart.sections) ? primaryPart.sections : [];
            const names = sel.map((i) => (secs[i] && secs[i].name) || `#${i}`);
            const willSync = Boolean(getCompanionHvaSyncTarget());
            const bodyText = willSync
                ? t('vxl_sec_del_confirm_body_hva', {
                    count: sel.length,
                    name: entry.name,
                    hva: (primaryPart.hva && primaryPart.hva.name) || '.hva'
                })
                : t('vxl_sec_del_confirm_body', { count: sel.length, name: entry.name });
            const confirmed = await _vxlvShowConfirmOverwriteModal({
                title: t('vxl_sec_del_confirm_title'),
                bodyText,
                fileNames: names,
                confirmLabel: t('vxl_sec_btn_delete')
            });
            if (!confirmed || isStale()) return;
            await runSectionStructuralEdit({
                kind: 'deleteSections',
                sectionIndices: sel
            });
        });
    }
    if (secImportBtn) {
        secImportBtn.addEventListener('click', async () => {
            const sel = getSortedSelectedSecs();
            const candidates = _vxlvCollectCandidateVxlSources(pane, entry, target, assembly);
            const res = await showVxlImportSectionsDialog({
                destEntryName: entry.name,
                destPrimaryPart: primaryPart,
                destParsedMesh: parsedMeshes[0] || null,
                destHasPairedHva: Boolean(primaryPart && primaryPart.hva && primaryPart.hva.target),
                destHvaName: (primaryPart && primaryPart.hva && primaryPart.hva.name) || '',
                defaultSyncHva: Boolean(secSyncHvaChk ? secSyncHvaChk.checked : secToolsPrefs.syncHva),
                selectedDestSectionIdx: sel.length > 0 ? sel[sel.length - 1] : -1,
                candidateSources: candidates,
                fallbackLocation: pane.location,
                partnerLocation: _vxlvGetPartnerLocation(pane),
                profileDir: _vxlvGetProfileDir(pane),
                normalTables,
                paletteColorsRgb8: effectiveRemapped,
                parsedVpl,
                rendererPrefs: prefs,
                aoMode: prefs.aoMode,
                aoQuality: _vxlvAoQuality
            });
            if (!res || isStale()) return;
            await runSectionStructuralEdit({
                kind: 'importSections',
                sourceTarget: res.sourceTarget,
                sourceHvaTarget: res.sourceHvaTarget || null,
                sectionIndices: res.sectionIndices,
                insertAt: res.insertAt,
                convertNormals: !!res.convertNormals
            }, !!res.syncHva);
        });
    }
    syncSectionToolsUi();
    refreshVxlClipboardState();

    const beginVxlInlineRename = (sIdx) => {
        if (isReadOnlyVxl || !partsListEl) return;
        const secs = Array.isArray(primaryPart.sections) ? primaryPart.sections : [];
        const sec = secs[sIdx];
        if (!sec) return;
        const row = partsListEl.querySelector(`[data-vxl-sec-pick="${sIdx}"]`);
        const nameEl = row && row.querySelector(`[data-vxl-sec-name="${sIdx}"]`);
        if (!row || !nameEl) return;
        const prev = String(sec.name || '').trim();
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.maxLength = 15;
        inp.className = 'hva-sec-rename-input';
        inp.value = prev;
        inp.setAttribute('autocomplete', 'off');
        inp.setAttribute('spellcheck', 'false');
        let finished = false;
        const finish = async (commit) => {
            if (finished) return;
            finished = true;
            if (inp.parentNode === row) row.replaceChild(nameEl, inp);
            if (!commit) {
                nameEl.textContent = sec.name || `#${sIdx}`;
                return;
            }
            const next = inp.value.trim();
            if (next === prev) return;
            if (!/^[\x20-\x7E]{1,15}$/.test(next)) {
                showNotification(t('vxl_ws_sec_name_invalid'), 'warning', 3400);
                nameEl.textContent = sec.name || `#${sIdx}`;
                return;
            }
            const destLocation = cloneLocation(pane.location);
            const expectedDestGeneration = isMixLocation(destLocation) ? pane.generation : null;
            const nextNames = secs.map((item, idx) => (idx === sIdx ? next : String(item.name || '').trim()));
            const hvaSyncTarget = getCompanionHvaSyncTarget();
            try {
                const res = await api.editVxlFile({
                    target,
                    destLocation,
                    fileName: entry.name,
                    op: { kind: 'renameSections', names: nextNames },
                    conflictPolicy: 'overwrite',
                    expectedDestGeneration,
                    sourcePaneId: pane.id,
                    hvaSyncTarget
                });
                if (!(await _vxlvHandleSwapLocked(res, pane))) return;
                await _vxlvReloadMatchingPanes(destLocation, entry.name);
                const baseMsg = (res && res.summary) ? `${entry.name}: ${res.summary}` : t('vxl_edit_done', { name: entry.name });
                const fullMsg = (res && res.hvaSynced && res.hvaSavedName)
                    ? `${baseMsg} (${t('vxl_sec_hva_synced_tag', { name: res.hvaSavedName })})`
                    : baseMsg;
                showNotification(fullMsg, 'success', 3200);
                renderInspectorSlot(pane, true);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 4800);
                nameEl.textContent = sec.name || `#${sIdx}`;
            }
        };
        inp.addEventListener('click', (e) => e.stopPropagation());
        inp.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        });
        inp.addEventListener('blur', () => finish(true));
        row.replaceChild(inp, nameEl);
        inp.focus();
        inp.select();
    };

    const renderPartsPanel = () => {
        if (!partsListEl) return;
        const visSnap = renderer.getVisibilitySnapshot();
        let colorSeq = 0;
        partsListEl.innerHTML = assembly.parts.map((pt, pIdx) => {
            const pv = visSnap[pIdx] || { visible: true, sectionVisible: [] };
            const secRows = (pt.sections || []).map((sec, sIdx) => {
                const dotCol = _VXLV_SECTION_DOT_COLORS[colorSeq % _VXLV_SECTION_DOT_COLORS.length];
                colorSeq += 1;
                const checked = pv.sectionVisible[sIdx] !== false;
                const isSelected = pIdx === 0 && selectedSecIndices.has(sIdx);
                const isResizeFocus = pIdx === 0 && sIdx === resizeSecIdx;
                const canRename = pIdx === 0 && !isReadOnlyVxl;
                return `
                    <label class="vxl-section-row${isSelected ? ' is-selected' : ''}${isResizeFocus ? ' is-resize-focus' : ''}"${pIdx === 0 ? ` data-vxl-sec-pick="${sIdx}"` : ''}>
                        <input type="checkbox" data-vxl-sec-chk="${pIdx}:${sIdx}"${checked ? ' checked' : ''}>
                        <span class="vxl-section-dot" style="background:${dotCol};"></span>
                        <span class="vxl-section-name"${pIdx === 0 ? ` data-vxl-sec-name="${sIdx}"` : ''}>${escapeHtml(sec.name || `#${sIdx}`)}</span>
                        <span class="vxl-section-meta">${Number(sec.voxelCount || 0)}v</span>
                        ${canRename ? `<button type="button" class="hva-sec-rename-btn" data-vxl-sec-rename="${sIdx}" data-tooltip="${escapeHtml(t('tt_hva_ws_rename_sec'))}">${ICONS.edit}</button>` : ''}
                    </label>
                `;
            }).join('');
            return `
                <div class="vxl-part-card">
                    <div class="vxl-part-header">
                        <input type="checkbox" data-vxl-part-chk="${pIdx}"${pv.visible ? ' checked' : ''}>
                        <span class="vxl-part-name">${escapeHtml(pt.name)}</span>
                        <span class="vxl-part-role">${escapeHtml(pt.role || 'body')}</span>
                        <span class="vxl-part-meta">${Number(pt.totalVoxels || 0).toLocaleString(locale)}v</span>
                        ${assembly.parts.length > 1 ? `<button type="button" class="vxl-part-solo-btn" data-vxl-part-solo="${pIdx}">${escapeHtml(t('vxl_btn_solo'))}</button>` : ''}
                    </div>
                    <div class="vxl-section-list">${secRows}</div>
                </div>
            `;
        }).join('');

        partsListEl.querySelectorAll('[data-vxl-part-chk]').forEach((chk) => {
            chk.addEventListener('change', () => {
                renderer.setPartVisible(Number(chk.getAttribute('data-vxl-part-chk')), chk.checked);
            });
        });
        partsListEl.querySelectorAll('[data-vxl-sec-chk]').forEach((chk) => {
            chk.addEventListener('change', () => {
                const [pi, si] = String(chk.getAttribute('data-vxl-sec-chk')).split(':').map(Number);
                renderer.setSectionVisible(pi, si, chk.checked);
            });
        });
        partsListEl.querySelectorAll('[data-vxl-sec-rename]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                beginVxlInlineRename(Number(btn.getAttribute('data-vxl-sec-rename')));
            });
        });
        partsListEl.querySelectorAll('[data-vxl-sec-pick]').forEach((row) => {
            row.addEventListener('click', (e) => {
                if (e.target && e.target.closest && e.target.closest('input, button')) return;
                e.preventDefault();
                const sIdx = Number(row.getAttribute('data-vxl-sec-pick'));
                if (e.shiftKey && lastAnchorSecIdx >= 0) {
                    const lo = Math.min(lastAnchorSecIdx, sIdx);
                    const hi = Math.max(lastAnchorSecIdx, sIdx);
                    if (!e.ctrlKey && !e.metaKey) selectedSecIndices.clear();
                    for (let k = lo; k <= hi; k++) selectedSecIndices.add(k);
                    renderPartsPanel();
                    syncSectionToolsUi();
                } else if (e.ctrlKey || e.metaKey) {
                    if (selectedSecIndices.has(sIdx)) selectedSecIndices.delete(sIdx);
                    else selectedSecIndices.add(sIdx);
                    lastAnchorSecIdx = sIdx;
                    if (selectedSecIndices.has(sIdx)) selectResizeSection(sIdx, true);
                    renderPartsPanel();
                    syncSectionToolsUi();
                } else {
                    selectedSecIndices.clear();
                    selectedSecIndices.add(sIdx);
                    lastAnchorSecIdx = sIdx;
                    selectResizeSection(sIdx, true);
                    renderPartsPanel();
                    syncSectionToolsUi();
                }
            });
            row.addEventListener('dblclick', (e) => {
                if (e.target && e.target.closest && e.target.closest('input, button')) return;
                e.preventDefault();
                e.stopPropagation();
                beginVxlInlineRename(Number(row.getAttribute('data-vxl-sec-pick')));
            });
        });
        partsListEl.querySelectorAll('[data-vxl-part-solo]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const targetIdx = Number(btn.getAttribute('data-vxl-part-solo'));
                const cur = renderer.getVisibilitySnapshot();
                const alreadySolo = cur.every((x, i) => (i === targetIdx ? x.visible : !x.visible));
                cur.forEach((x, i) => {
                    x.visible = alreadySolo ? (assembly.parts[i].defaultVisible !== false) : (i === targetIdx);
                });
                renderer.applyVisibilitySnapshot(cur);
                renderPartsPanel();
            });
        });
        refreshTooltips(partsListEl);
    };

    const updateTransportUi = () => {
        if (miniTransportEl) miniTransportEl.hidden = currentMaxFrames <= 1;
        if (animRowEl) animRowEl.hidden = currentMaxFrames <= 1;
        const displayIdx = Math.max(0, Math.min(Math.max(0, currentMaxFrames - 1), Math.floor(currentFrameFloat + 1e-4)));
        if (playBtn) {
            playBtn.innerHTML = isPlaying ? ICONS.pause : ICONS.play;
            playBtn.classList.toggle('playing', isPlaying);
            playBtn.disabled = currentMaxFrames <= 1;
            playBtn.setAttribute('aria-label', isPlaying ? t('av_btn_pause') : t('av_btn_play'));
        }
        if (readoutEl) {
            readoutEl.textContent = t('shp_frame_readout', { current: displayIdx + 1, total: currentMaxFrames });
        }
        if (sliderEl && !isScrubbingSlider) {
            sliderEl.max = String(Math.max(0, currentMaxFrames - 1));
            sliderEl.value = String(displayIdx);
            sliderEl.disabled = currentMaxFrames <= 1;
        }
    };

    const ensureAnimLoop = () => {
        if (animRafId !== null) return;
        lastAnimMs = performance.now();
        const tick = (now) => {
            animRafId = null;
            const hasTurretSpin = Math.abs(turretSpinDegPerSec) > 1e-4;
            if (isStale() || (!isPlaying && !autoSpin && !hasTurretSpin)) return;
            const dt = Math.min(0.1, Math.max(0, (now - lastAnimMs) / 1000));
            lastAnimMs = now;
            const patch = {};
            if (isPlaying && currentMaxFrames > 1) {
                currentFrameFloat += dt * Math.max(1, prefs.fps);
                if (currentFrameFloat >= currentMaxFrames) {
                    if (prefs.loop) {
                        currentFrameFloat = currentFrameFloat % currentMaxFrames;
                    } else {
                        currentFrameFloat = currentMaxFrames - 1;
                        isPlaying = false;
                    }
                }
                patch.frameFloat = prefs.interpolateHva ? currentFrameFloat : Math.floor(currentFrameFloat);
            }
            if (autoSpin) {
                patch.yawDeg = ((renderer.getState().yawDeg + dt * 45) % 360 + 360) % 360;
            }
            if (hasTurretSpin) {
                const curTurYaw = Number(renderer.getState().turretYawDeg) || 0;
                const nextTurYaw = ((curTurYaw + dt * turretSpinDegPerSec + 180) % 360 + 360) % 360 - 180;
                patch.turretYawDeg = nextTurYaw;
                const roundedYaw = Math.round(nextTurYaw);
                if (turYawEl && document.activeElement !== turYawEl) {
                    turYawEl.value = String(roundedYaw);
                }
                if (turYawVal) {
                    turYawVal.textContent = `${roundedYaw}°`;
                }
            }
            renderer.setState(patch);
            updateTransportUi();
            if (isPlaying || autoSpin || Math.abs(turretSpinDegPerSec) > 1e-4) {
                animRafId = requestAnimationFrame(tick);
            }
        };
        animRafId = requestAnimationFrame(tick);
    };

    const stopPlayback = (rewind = false) => {
        isPlaying = false;
        if (rewind) {
            currentFrameFloat = 0;
            renderer.setState({ frameFloat: 0 });
        }
        if (!autoSpin && Math.abs(turretSpinDegPerSec) <= 1e-4 && animRafId !== null) {
            cancelAnimationFrame(animRafId);
            animRafId = null;
        }
        updateTransportUi();
    };

    const togglePlayback = () => {
        if (currentMaxFrames <= 1) return;
        if (isPlaying) {
            stopPlayback(false);
            return;
        }
        if (currentFrameFloat >= currentMaxFrames - 1 && !prefs.loop) {
            currentFrameFloat = 0;
        }
        isPlaying = true;
        updateTransportUi();
        ensureAnimLoop();
    };

    const stepFrame = (delta) => {
        if (currentMaxFrames <= 1) return;
        stopPlayback(false);
        const cur = Math.floor(currentFrameFloat + 1e-4);
        currentFrameFloat = ((cur + delta) % currentMaxFrames + currentMaxFrames) % currentMaxFrames;
        renderer.setState({ frameFloat: currentFrameFloat });
        updateTransportUi();
    };

    const applyCommittedPalette = async (palSource) => {
        usingEmbeddedPal = false;
        activePalette = palSource;
        hoverPaletteColors = null;
        hoverPaletteName = null;
        hoverPaletteSource = null;
        basePaletteColors = await _vxlvLoadPaletteColors(palSource);
        if (isStale()) return;
        syncPaletteUiAndGpu();
        updateSpecsAndTable();
    };

    const applyAutoPalette = async () => {
        const autoPal = _vxlvSelectAutoPalette(_vxlvDiscoveredPalettes, pane, assembly);
        if (autoPal) {
            await applyCommittedPalette(autoPal);
            return;
        }
        if (hasEmbeddedPal) {
            usingEmbeddedPal = true;
            activePalette = null;
            hoverPaletteColors = null;
            hoverPaletteName = null;
            hoverPaletteSource = null;
            basePaletteColors = _vxlvNormalizeColors256(assembly.embeddedPaletteRgb8);
            syncPaletteUiAndGpu();
            updateSpecsAndTable();
        }
    };

    const cyclePalette = async (delta) => {
        if (_vxlvDiscoveredPalettes.length === 0) await _vxlvDiscoverPalettesForPane(pane);
        if (isStale()) return;
        if (_vxlvDiscoveredPalettes.length === 0) {
            showNotification(t('mv_cycle_no_palettes'), 'info', 2500);
            return;
        }
        const curKey = activePalette && activePalette.target ? _vxlvTargetKey(activePalette.target) : '';
        let idx = _vxlvDiscoveredPalettes.findIndex((p) => _vxlvTargetKey(p.target) === curKey);
        idx = idx < 0 ? 0 : ((idx + delta) % _vxlvDiscoveredPalettes.length + _vxlvDiscoveredPalettes.length) % _vxlvDiscoveredPalettes.length;
        const nextPal = _vxlvDiscoveredPalettes[idx];
        if (!rec.isPip) {
            rememberViewerPalette('vxl', nextPal);
            const tab = getActiveTab();
            if (tab && tab.kind === 'explorer' && tab.pinnedPalette) tab.pinnedPalette = nextPal;
        }
        await applyCommittedPalette(nextPal);
    };

    const bindCreateIdentityHva = () => {
        const btn = diagHostEl && diagHostEl.querySelector('[data-vxl-create-hva]');
        if (!btn) return;
        btn.addEventListener('click', async () => {
            const hvaName = `${_vxlvSplitStem(entry.name)}.hva`;
            const destLocation = cloneLocation(pane.location);
            const expectedDestGeneration = isMixLocation(destLocation) ? pane.generation : null;
            try {
                const res = await api.editVxlFile({
                    target,
                    destLocation,
                    fileName: hvaName,
                    op: { kind: 'generateIdentityHva' },
                    conflictPolicy: 'rename',
                    expectedDestGeneration,
                    sourcePaneId: pane.id
                });
                if (!(await _vxlvHandleSwapLocked(res, pane))) return;
                const saved = (res && res.savedName) || hvaName;
                await _vxlvReloadMatchingPanes(destLocation, entry.name);
                showNotification(t('vxl_identity_hva_created', { name: saved }), 'success', 3400);
                renderInspectorSlot(pane, true);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 4800);
            }
        });
    };

    const reloadMeshesForAo = async () => {
        try {
            const bufs = await Promise.all(
                assembly.parts.map((pt, idx) => api.getVxlPartMesh({
                    sessionId,
                    partIndex: idx,
                    aoMode: prefs.aoMode,
                    aoQuality: _vxlvAoQuality
                }))
            );
            if (isStale()) return;
            for (let i = 0; i < bufs.length; i++) {
                parsedMeshes[i] = vxlParsePartMeshBinary(bufs[i]);
                renderer.setPartMesh(i, parsedMeshes[i], i < bufs.length - 1);
            }
            updateTransportUi();
        } catch (err) {
            showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 4000);
        }
    };

    const getActionContext = () => ({
        pane,
        entry,
        assembly,
        sessionId,
        renderer,
        palettes: _vxlvDiscoveredPalettes,
        activePalette,
        activePaletteColors: basePaletteColors,
        currentFrame: Math.floor(currentFrameFloat),
        defaultFps: prefs.fps
    });

    const ctxObj = {
        kind: 'vxl',
        pane,
        entry,
        isPip: rec.isPip,
        targetKey,
        sessionId,
        getActivePalette: () => (usingEmbeddedPal ? null : activePalette),
        applyPalette: applyCommittedPalette,
        applyAutoPalette,
        previewHoverPalette: async (pal) => {
            const cols = await _vxlvLoadPaletteColors(pal);
            if (isStale()) return;
            hoverPaletteColors = cols;
            hoverPaletteName = pal ? pal.name : null;
            hoverPaletteSource = pal || null;
            syncPaletteUiAndGpu();
        },
        revertHoverPalette: () => {
            if (!hoverPaletteColors) return;
            hoverPaletteColors = null;
            hoverPaletteName = null;
            hoverPaletteSource = null;
            syncPaletteUiAndGpu();
        },
        openPalettePopover: () => _vxlvOpenPalettePopover(palBtn, ctxObj),
        cyclePalette,
        togglePlayback,
        stepFrame,
        getActionContext
    };

    const stageInteractionOpts = {
        plainWheelZoom: false,
        isPlaying: () => isPlaying || autoSpin || Math.abs(turretSpinDegPerSec) > 1e-4,
        onInteractStart: () => {
            if (autoSpin) {
                autoSpin = false;
                updateTransportUi();
            }
        },
        onPick: updateEyedropper
    };
    let unbindStage = _vxlvBindStageInteractions(stageEl, renderer.getCanvas(), renderer, stageInteractionOpts);
    rebindVxlStageCanvas = (nextCanvas) => {
        unbindStage();
        unbindStage = _vxlvBindStageInteractions(stageEl, nextCanvas, renderer, stageInteractionOpts);
    };

    const ro = typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => { if (!isStale()) renderer.resize(); })
        : null;
    if (ro && stageEl) ro.observe(stageEl);
    const unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (dprChanged && !isStale()) renderer.resize();
    });

    rec.ctx = ctxObj;
    rec.cleanup = () => {
        isPlaying = false;
        autoSpin = false;
        turretSpinDegPerSec = 0;
        if (animRafId !== null) { cancelAnimationFrame(animRafId); animRafId = null; }
        unbindStage();
        if (ro) { try { ro.disconnect(); } catch (_) {} }
        if (typeof unsubDpr === 'function') { try { unsubDpr(); } catch (_) {} }
        if (_vxlvPopoverOwnerCtx === ctxObj) {
            _vxlvClosePalettePopover(false);
        }
        _vxlvWsxCloseViewPopover(ctxObj);
        renderer.dispose();
        closeSessionOnce();
        rec.ctx = null;
    };

    // Wire palette bar
    if (palPrevBtn) palPrevBtn.addEventListener('click', () => cyclePalette(-1));
    if (palNextBtn) palNextBtn.addEventListener('click', () => cyclePalette(1));
    if (palBtn) palBtn.addEventListener('click', (e) => { e.stopPropagation(); _vxlvOpenPalettePopover(palBtn, ctxObj); });
    if (palPinBtn) {
        palPinBtn.addEventListener('click', () => {
            const tab = getActiveTab();
            if (!tab || tab.kind !== 'explorer') return;
            if (tab.pinnedPalette) {
                tab.pinnedPalette = null;
                showNotification(t('mv_pal_unpinned'), 'info', 2200);
            } else if (activePalette && activePalette.target) {
                tab.pinnedPalette = activePalette;
                if (!rec.isPip) rememberViewerPalette('vxl', activePalette);
                showNotification(t('mv_pal_pinned', { name: activePalette.name }), 'success', 2400);
            } else {
                _vxlvOpenPalettePopover(palBtn, ctxObj);
                return;
            }
            syncPaletteUiAndGpu(true);
        });
    }
    if (embedPalBtn && hasEmbeddedPal) {
        embedPalBtn.addEventListener('click', async () => {
            if (usingEmbeddedPal && activePalette) {
                await applyCommittedPalette(activePalette);
            } else {
                usingEmbeddedPal = true;
                hoverPaletteColors = null;
                hoverPaletteName = null;
                hoverPaletteSource = null;
                basePaletteColors = _vxlvNormalizeColors256(assembly.embeddedPaletteRgb8);
                syncPaletteUiAndGpu();
                updateSpecsAndTable();
            }
        });
    }
    if (assembleParentBtn) {
        assembleParentBtn.addEventListener('click', () => {
            _vxlvRenderVxlInspector(pane, entry, mountEl, { ...opts, includeParentBody: !includeParentBody });
        });
    }

    // Camera presets & zoom HUD
    mountEl.querySelectorAll('[data-vxl-cam]').forEach((btn) => {
        btn.addEventListener('click', () => renderer.resetCamera(btn.getAttribute('data-vxl-cam')));
    });
    const camStepBtn = mountEl.querySelector('[data-vxl-cam-step]');
    if (camStepBtn) {
        camStepBtn.addEventListener('click', () => {
            const st = renderer.getState();
            const snapped = (Math.round(st.yawDeg / 45) * 45 + 45) % 360;
            renderer.setCamera({ yawDeg: snapped, pitchDeg: 30 });
        });
    }
    const zInBtn = mountEl.querySelector('[data-vxl-zoom-in]');
    const zOutBtn = mountEl.querySelector('[data-vxl-zoom-out]');
    if (zInBtn) zInBtn.addEventListener('click', () => renderer.zoomByFactor(1.25));
    if (zOutBtn) zOutBtn.addEventListener('click', () => renderer.zoomByFactor(1 / 1.25));

    // View popover (shadow, axes, auto rotate, isometric grid, background)
    const setStageBackground = (next) => {
        if (!stageEl || !VXL_BG_MODES.includes(next)) return;
        stageEl.classList.remove(`bg-${prefs.bgMode}`);
        prefs.bgMode = next;
        stageEl.classList.add(`bg-${next}`);
        _vxlvSavePrefs({ bgMode: next });
        renderer.setState({ bgMode: next });
    };
    const viewPopoverModel = {
        read: () => ({
            showShadow: !!prefs.showShadow,
            showAxes: !!prefs.showAxes,
            showBbox: !!prefs.showBbox,
            autoSpin,
            bgMode: prefs.bgMode
        }),
        onToggle: (key, val) => {
            if (key === 'shadow') {
                prefs.showShadow = val;
                _vxlvSavePrefs({ showShadow: val });
                renderer.setState({ showShadow: val });
            } else if (key === 'axes') {
                prefs.showAxes = val;
                _vxlvSavePrefs({ showAxes: val });
                renderer.setState({ showAxes: val });
            } else if (key === 'bbox') {
                prefs.showBbox = val;
                _vxlvSavePrefs({ showBbox: val });
                renderer.setState({ showBbox: val });
            } else if (key === 'spin') {
                autoSpin = val;
                updateTransportUi();
                if (autoSpin) ensureAnimLoop();
                else if (!isPlaying && Math.abs(turretSpinDegPerSec) <= 1e-4 && animRafId !== null) {
                    cancelAnimationFrame(animRafId);
                    animRafId = null;
                }
            }
        },
        onBackground: setStageBackground
    };
    if (viewBtn) {
        viewBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _vxlvWsxOpenViewPopover(viewBtn, ctxObj, viewPopoverModel);
        });
    }
    const gridSel = mountEl.querySelector('[data-vxl-grid-sel]');
    if (gridSel) {
        gridSel.addEventListener('change', () => {
            const mode = _VXLV_ISO_GRIDS.includes(gridSel.value) ? gridSel.value : 'off';
            prefs.isoGrid = mode;
            _vxlvSavePrefs({ isoGrid: mode });
            renderer.setState({ isoGrid: mode });
        });
    }
    if (modeSel) {
        modeSel.addEventListener('change', () => {
            const m = _VXLV_VIEW_MODES.includes(modeSel.value) ? modeSel.value : 'color';
            prefs.viewMode = m;
            _vxlvSavePrefs({ viewMode: m });
            renderer.setState({ viewMode: m });
        });
    }

    const openVxlSyncNames = () => {
        const hva = primaryPart && primaryPart.hva;
        if (!hva || !hva.target) return;
        return _vxlvShowSyncNamesModal({
            pane,
            vxlTarget: target,
            vxlName: entry.name,
            vxlSectionNames: (primaryPart.sections || []).map((s) => s.name || ''),
            hvaTarget: hva.target,
            hvaName: hva.name || '',
            hvaSectionNames: Array.isArray(hva.sectionNames) ? hva.sectionNames : [],
            defaultDirection: 'vxlToHva',
            onSynced: () => {
                if (!isStale()) renderInspectorSlot(pane, true);
            }
        });
    };
    if (syncNamesBtn) syncNamesBtn.addEventListener('click', () => { openVxlSyncNames(); });

    // Actions menu
    const runWsAction = (id) => {
        if (id === 'save-png') {
            return _vxlvRunCaptureSinglePng({
                pane, entry, renderer, width: 512, height: 512, supersample: 2,
                transparentBg: prefs.bgMode === 'checker', includeShadow: prefs.showShadow
            });
        }
        if (id === 'copy-png') {
            const rgba = renderer.captureRgba({
                width: 512, height: 512, supersample: 2,
                transparentBg: prefs.bgMode === 'checker', includeShadow: prefs.showShadow
            });
            return _vxlvCopyRgbaToClipboard(rgba, 512, 512);
        }
        if (id === 'turntable') {
            return _vxlvRunTurntableCapture({ pane, entry, assembly, renderer, defaultFps: prefs.fps });
        }
        if (id === 'render-shp') {
            return _vxlvRunRenderToShp({
                pane, entry, assembly, renderer,
                palettes: _vxlvDiscoveredPalettes, activePalette, activePaletteColors: basePaletteColors
            });
        }
        if (id === 'export-geo') {
            return _vxlvRunExportGeo({
                pane, entry, assembly, sessionId, currentFrame: Math.floor(currentFrameFloat), paletteColorsRgb8: effectiveRemapped
            });
        }
        if (id === 'quick-edit') {
            return _vxlvRunQuickEditVxl({
                pane, entry, vxlPart: primaryPart, palettes: _vxlvDiscoveredPalettes, activePalette,
                embeddedPaletteRgb8: hasEmbeddedPal ? assembly.embeddedPaletteRgb8 : null
            });
        }
        if (id === 'sync-names') {
            return openVxlSyncNames();
        }
        if (id === 'audit') {
            return _vxlvRunBatchAudit(pane, [entry]);
        }
        return null;
    };
    if (actionsBtn) {
        actionsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _vxlvWsxCloseViewPopover();
            const r = actionsBtn.getBoundingClientRect();
            const hasPairedHva = Boolean(primaryPart && primaryPart.hva && primaryPart.hva.target);
            const menuItems = [
                { label: t('vxl_btn_turntable'), icon: 'film', tooltip: t('tt_vxl_turntable'), onClick: () => runWsAction('turntable') },
                { label: t('vxl_btn_render_shp'), icon: 'layers', tooltip: t('tt_vxl_render_shp'), onClick: () => runWsAction('render-shp') },
                { type: 'separator' },
                { label: 'PNG', icon: 'camera', tooltip: t('tt_vxl_save_png'), onClick: () => runWsAction('save-png') },
                { label: t('shp_btn_copy_image'), icon: 'copy', tooltip: t('tt_shp_copy_image'), onClick: () => runWsAction('copy-png') },
                { type: 'separator' },
                { label: t('vxl_btn_export'), icon: 'download', tooltip: t('tt_vxl_export_geo'), onClick: () => runWsAction('export-geo') },
                { label: t('vxl_btn_quick_edit'), icon: 'wrench', tooltip: t('tt_vxl_quick_edit'), onClick: () => runWsAction('quick-edit') }
            ];
            if (hasPairedHva) {
                menuItems.push({ label: t('vxl_sync_names'), icon: 'edit', onClick: () => runWsAction('sync-names') });
            }
            menuItems.push({ label: t('vxl_btn_audit'), icon: 'shieldCheck', tooltip: t('tt_vxl_audit'), onClick: () => runWsAction('audit') });
            showContextMenu(r.left, r.bottom + 2, menuItems);
        });
    }

    // Inspector side panel tabs
    const activateTab = (id) => {
        if (!_VXLV_WSX_TABS.includes(id)) return;
        wsActiveTab = id;
        _vxlvWsxActiveTab = id;
        mountEl.querySelectorAll('[data-vxl-tab]').forEach((b) => {
            const on = b.getAttribute('data-vxl-tab') === id;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        mountEl.querySelectorAll('[data-vxl-pane]').forEach((pn) => {
            pn.hidden = pn.getAttribute('data-vxl-pane') !== id;
        });
    };
    mountEl.querySelectorAll('[data-vxl-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
            activateTab(btn.getAttribute('data-vxl-tab'));
        });
    });

    // Transport controls (CRITICAL SLIDER RULE: read sliderEl.value BEFORE stopPlayback(false)!)
    if (playBtn) playBtn.addEventListener('click', togglePlayback);
    if (loopBtn) {
        loopBtn.addEventListener('click', () => {
            prefs.loop = !prefs.loop;
            loopBtn.classList.toggle('active', prefs.loop);
            _vxlvSavePrefs({ loop: prefs.loop });
        });
    }
    if (fpsSel) {
        fpsSel.addEventListener('change', () => {
            prefs.fps = Math.max(1, Number(fpsSel.value) || 15);
            _vxlvSavePrefs({ fps: prefs.fps });
        });
    }
    if (slerpBtn) {
        slerpBtn.addEventListener('click', () => {
            prefs.interpolateHva = !prefs.interpolateHva;
            slerpBtn.classList.toggle('active', prefs.interpolateHva);
            _vxlvSavePrefs({ interpolateHva: prefs.interpolateHva });
            renderer.setState({ interpolateHva: prefs.interpolateHva });
        });
    }
    if (sliderEl) {
        const endScrub = () => { isScrubbingSlider = false; };
        sliderEl.addEventListener('pointerdown', () => { isScrubbingSlider = true; });
        sliderEl.addEventListener('pointerup', endScrub);
        sliderEl.addEventListener('pointercancel', endScrub);
        sliderEl.addEventListener('blur', endScrub);
        sliderEl.addEventListener('change', endScrub);
        sliderEl.addEventListener('input', () => {
            const picked = Math.max(0, Math.min(currentMaxFrames - 1, Number(sliderEl.value) || 0));
            isScrubbingSlider = true;
            stopPlayback(false);
            currentFrameFloat = picked;
            renderer.setState({ frameFloat: picked });
            if (readoutEl) readoutEl.textContent = t('shp_frame_readout', { current: picked + 1, total: currentMaxFrames });
        });
    }

    // Remap swatches
    mountEl.querySelectorAll('[data-vxl-remap]').forEach((btn) => {
        btn.addEventListener('click', () => {
            prefs.remapId = btn.getAttribute('data-vxl-remap') || 'original';
            mountEl.querySelectorAll('[data-vxl-remap]').forEach((b) => b.classList.toggle('active', b === btn));
            _vxlvSavePrefs({ remapId: prefs.remapId });
            syncPaletteUiAndGpu();
        });
    });

    // Turret yaw, turret spin speed, barrel pitch & TurretOffset (leptons) articulation
    const turYawEl = mountEl.querySelector('[data-vxl-tur-yaw]');
    const turYawVal = mountEl.querySelector('[data-vxl-tur-yaw-val]');
    const turSpinEl = mountEl.querySelector('[data-vxl-tur-spin]');
    const turSpinStopBtn = mountEl.querySelector('[data-vxl-tur-spin-stop]');
    const barlPitchEl = mountEl.querySelector('[data-vxl-barl-pitch]');
    const barlPitchVal = mountEl.querySelector('[data-vxl-barl-pitch-val]');
    const turOffsetEl = mountEl.querySelector('[data-vxl-tur-offset]');
    const turOffsetReadBtn = mountEl.querySelector('[data-vxl-tur-offset-read]');
    const turOffsetAutoChk = mountEl.querySelector('[data-vxl-tur-offset-auto]');
    const turOffsetSrcEl = mountEl.querySelector('[data-vxl-tur-offset-src]');
    const artResetBtn = mountEl.querySelector('[data-vxl-art-reset]');
    const setVxlTurretSpinSpeed = (rawVal) => {
        const clamped = Math.max(-360, Math.min(360, Number(rawVal) || 0));
        turretSpinDegPerSec = Math.abs(clamped) < 1e-4 ? 0 : clamped;
        if (turSpinEl && document.activeElement !== turSpinEl) {
            turSpinEl.value = String(turretSpinDegPerSec);
        }
        if (Math.abs(turretSpinDegPerSec) > 1e-4) {
            ensureAnimLoop();
        } else if (!isPlaying && !autoSpin && animRafId !== null) {
            cancelAnimationFrame(animRafId);
            animRafId = null;
        }
    };
    const setVxlTurretOffset = (rawVal, sourceBadgeText = null, sourceBadgeTip = null) => {
        const clamped = Math.max(-2048, Math.min(2048, Math.round(Number(rawVal) || 0)));
        if (turOffsetEl && document.activeElement !== turOffsetEl) {
            turOffsetEl.value = String(clamped);
        }
        renderer.setState({ turretOffsetLeptons: clamped });
        if (turOffsetSrcEl) {
            if (sourceBadgeText) {
                turOffsetSrcEl.textContent = sourceBadgeText;
                turOffsetSrcEl.setAttribute('data-tooltip', sourceBadgeTip || sourceBadgeText);
                turOffsetSrcEl.hidden = false;
                refreshTooltips(turOffsetSrcEl.parentElement || mountEl);
            } else {
                turOffsetSrcEl.hidden = true;
                turOffsetSrcEl.textContent = '';
            }
        }
    };
    const lookupVxlTurretOffsetFromIni = async (silentNotFound = false) => {
        if (!turOffsetEl) return;
        if (turOffsetReadBtn) turOffsetReadBtn.disabled = true;
        try {
            const hit = await api.lookupVxlTurretOffset({
                target,
                location: pane.location,
                partnerLocation: _vxlvGetPartnerLocation(pane),
                profileDir: _vxlvGetProfileDir(pane),
                isTsHint: isTsNormals
            });
            if (isStale()) return;
            if (hit && Number.isFinite(Number(hit.offsetLeptons))) {
                const val = Math.round(Number(hit.offsetLeptons));
                if (turOffsetEl) turOffsetEl.value = String(val);
                const label = `${hit.sourceName} · [${hit.sectionName}] = ${hit.rawValue || val}`;
                const tip = hit.originLabel ? `${hit.originLabel} · ${label}` : label;
                setVxlTurretOffset(val, label, tip);
            } else if (!silentNotFound) {
                showNotification(t('vxl_turret_offset_not_found', { name: entry.name }), 'info', 3000);
            }
        } catch (err) {
            if (!silentNotFound && !isStale()) {
                showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 3600);
            }
        } finally {
            if (turOffsetReadBtn && !isStale()) turOffsetReadBtn.disabled = false;
        }
    };
    if (turYawEl) {
        turYawEl.addEventListener('input', () => {
            const v = Number(turYawEl.value) || 0;
            if (turYawVal) turYawVal.textContent = `${v}°`;
            renderer.setState({ turretYawDeg: v });
        });
    }
    if (turSpinEl) {
        const applyManualSpin = () => {
            const n = Number(turSpinEl.value);
            if (!Number.isFinite(n)) return;
            setVxlTurretSpinSpeed(n);
        };
        turSpinEl.addEventListener('input', applyManualSpin);
        turSpinEl.addEventListener('change', applyManualSpin);
    }
    if (turSpinStopBtn) {
        turSpinStopBtn.addEventListener('click', () => {
            if (turSpinEl) turSpinEl.value = '0';
            setVxlTurretSpinSpeed(0);
        });
    }
    if (barlPitchEl) {
        barlPitchEl.addEventListener('input', () => {
            const v = Number(barlPitchEl.value) || 0;
            if (barlPitchVal) barlPitchVal.textContent = `${v}°`;
            renderer.setState({ barrelPitchDeg: v });
        });
    }
    if (turOffsetEl) {
        const applyManualOffset = () => {
            const n = Number(turOffsetEl.value);
            if (!Number.isFinite(n)) return;
            setVxlTurretOffset(n, null, null);
        };
        turOffsetEl.addEventListener('input', applyManualOffset);
        turOffsetEl.addEventListener('change', applyManualOffset);
    }
    if (turOffsetReadBtn) {
        turOffsetReadBtn.addEventListener('click', () => lookupVxlTurretOffsetFromIni(false));
    }
    if (turOffsetAutoChk) {
        turOffsetAutoChk.addEventListener('change', () => {
            const on = !!turOffsetAutoChk.checked;
            _vxlvSaveSectionToolsPrefs({ autoReadTurretOffset: on });
            if (on) lookupVxlTurretOffsetFromIni(true);
        });
    }
    if (turOffsetEl && secToolsPrefs.autoReadTurretOffset) {
        lookupVxlTurretOffsetFromIni(true);
    }
    if (artResetBtn) {
        artResetBtn.addEventListener('click', () => {
            if (turSpinEl) turSpinEl.value = '0';
            setVxlTurretSpinSpeed(0);
            if (turYawEl) turYawEl.value = '0';
            if (turYawVal) turYawVal.textContent = '0°';
            if (barlPitchEl) barlPitchEl.value = '0';
            if (barlPitchVal) barlPitchVal.textContent = '0°';
            if (turOffsetEl) turOffsetEl.value = '0';
            setVxlTurretOffset(0, null, null);
            renderer.setState({ turretYawDeg: 0, barrelPitchDeg: 0, turretOffsetLeptons: 0 });
        });
    }

    // Companion HVA & VPL selectors
    const applyBoundHva = async (hvaTarget) => {
        try {
            const upd = await api.bindVxlHva({ sessionId, partIndex: 0, hvaTarget });
            if (isStale() || !upd) return;
            primaryPart.hva = upd.hva || null;
            assembly.maxHvaFrames = upd.maxHvaFrames || 0;
            assembly.worstBoundsMin = upd.worstBoundsMin || assembly.worstBoundsMin;
            assembly.worstBoundsMax = upd.worstBoundsMax || assembly.worstBoundsMax;
            assembly.worstCenter = upd.worstCenter || assembly.worstCenter;
            assembly.worstRadius = upd.worstRadius || assembly.worstRadius;
            assembly.diagnostics = upd.diagnostics || assembly.diagnostics;
            currentMaxFrames = Math.max(1, Number(assembly.maxHvaFrames) || 1);
            currentFrameFloat = Math.min(currentFrameFloat, currentMaxFrames - 1);
            renderer.updatePartHva(0, primaryPart.hva, upd);
            if (diagHostEl) {
                diagHostEl.innerHTML = _vxlvRenderDiagnosticsHtml(assembly.diagnostics, !primaryPart.hva);
                bindCreateIdentityHva();
            }
            if (syncNamesWrapEl) syncNamesWrapEl.hidden = !(primaryPart.hva && primaryPart.hva.target);
            syncSectionToolsUi();
            updateTransportUi();
            updateSpecsAndTable();
        } catch (err) {
            showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 4200);
        }
    };
    if (hvaSel) {
        hvaSel.addEventListener('change', () => {
            if (hvaSel.value === '__none__') applyBoundHva(null);
            else {
                const it = hvaList[Number(hvaSel.value)];
                if (it && it.target) applyBoundHva(it.target);
            }
        });
    }
    if (hvaBrowseBtn) {
        hvaBrowseBtn.addEventListener('click', async () => {
            try {
                const picked = await api.pickVxlCompanionFile({ kind: 'hva' });
                if (!picked || isStale()) return;
                const name = picked.entryName || String(picked.path || '').split(/[\\/]/).pop() || 'custom.hva';
                const pk = _vxlvTargetKey(picked);
                if (!hvaList.some((h) => _vxlvTargetKey(h.target) === pk)) {
                    hvaList.unshift({ name, originLabel: t('mv_origin_external'), target: picked });
                }
                await applyBoundHva(picked);
                if (hvaSel) hvaSel.innerHTML = buildHvaOptionsHtml();
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 4000);
            }
        });
    }

    const applySelectedVpl = async (vplEntry) => {
        activeVplEntry = vplEntry || null;
        parsedVpl = (activeVplEntry && activeVplEntry.target) ? await _vxlvLoadVplParsed(activeVplEntry.target) : null;
        if (isStale()) return;
        renderer.setVpl(parsedVpl);
        updateTransportUi();
        updateSpecsAndTable();
    };
    if (vplSel) {
        vplSel.addEventListener('change', () => {
            if (vplSel.value === '__none__') applySelectedVpl(null);
            else applySelectedVpl(vplList[Number(vplSel.value)] || null);
        });
    }
    if (vplBrowseBtn) {
        vplBrowseBtn.addEventListener('click', async () => {
            try {
                const picked = await api.pickVxlCompanionFile({ kind: 'vpl' });
                if (!picked || isStale()) return;
                const name = picked.entryName || String(picked.path || '').split(/[\\/]/).pop() || 'custom.vpl';
                const entryObj = { name, originLabel: t('mv_origin_external'), target: picked };
                const pk = _vxlvTargetKey(picked);
                if (!vplList.some((v) => _vxlvTargetKey(v.target) === pk)) vplList.unshift(entryObj);
                await applySelectedVpl(entryObj);
                if (vplSel) vplSel.innerHTML = buildVplOptionsHtml();
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 4000);
            }
        });
    }

    // Lighting & AO panel
    const syncLightSliders = () => {
        ['lightAz', 'lightEl', 'ambient', 'diffuse', 'specular', 'aoStrength'].forEach((k) => {
            const sl = mountEl.querySelector(`[data-vxl-lslider="${k}"]`);
            const vl = mountEl.querySelector(`[data-vxl-lval="${k}"]`);
            if (sl) {
                sl.value = String(prefs[k]);
                if (k === 'aoStrength') sl.disabled = prefs.aoMode === 'off';
            }
            if (vl) vl.textContent = (k === 'lightAz' || k === 'lightEl') ? `${prefs[k]}°` : `${prefs[k]}%`;
        });
    };
    const lockLightChk = mountEl.querySelector('[data-vxl-lock-light]');
    const wrapDeg360 = (deg) => ((Math.round(deg) % 360) + 360) % 360;
    const readRendererYaw = () => {
        const curState = typeof renderer.getState === 'function' ? renderer.getState() : null;
        return curState && Number.isFinite(Number(curState.yawDeg)) ? Number(curState.yawDeg) : 45;
    };
    // Preserve the camera-relative sun azimuth across lock/orbit/unlock round trips unless adjusted while locked.
    let savedCameraAzBeforeLock = prefs.lightFrame === 'camera' ? prefs.lightAz : null;
    mountEl.querySelectorAll('[data-vxl-lpreset]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const p = VXL_LIGHT_PRESETS[btn.getAttribute('data-vxl-lpreset')];
            if (!p) return;
            prefs.lightFrame = 'camera';
            prefs.lightAz = p.az;
            prefs.lightEl = p.el;
            prefs.ambient = p.ambient;
            prefs.diffuse = p.diffuse;
            prefs.specular = p.specular;
            savedCameraAzBeforeLock = p.az;
            if (lockLightChk) lockLightChk.checked = false;
            _vxlvSavePrefs({ lightFrame: 'camera', lightAz: p.az, lightEl: p.el, ambient: p.ambient, diffuse: p.diffuse, specular: p.specular });
            syncLightSliders();
            renderer.setState({ lightFrame: 'camera', lightAz: p.az, lightEl: p.el, ambient: p.ambient, diffuse: p.diffuse, specular: p.specular }, { showLightGizmo: true });
        });
    });
    const lightResetBtn = mountEl.querySelector('[data-vxl-lreset]');
    if (lightResetBtn) {
        lightResetBtn.addEventListener('click', async () => {
            const defP = isTsNormals ? VXL_LIGHT_PRESETS.ts : VXL_LIGHT_PRESETS.ra2;
            const needAoReload = prefs.aoMode !== 'contact' || _vxlvAoQuality !== 'low';
            prefs.lightFrame = 'camera';
            prefs.lightAz = defP.az;
            prefs.lightEl = defP.el;
            prefs.ambient = defP.ambient;
            prefs.diffuse = defP.diffuse;
            prefs.specular = defP.specular;
            prefs.useVpl = true;
            prefs.normalSource = 'file';
            prefs.aoMode = 'contact';
            prefs.aoStrength = 40;
            _vxlvAoQuality = 'low';
            savedCameraAzBeforeLock = defP.az;
            if (lockLightChk) lockLightChk.checked = false;
            if (useVplBtn) useVplBtn.classList.add('active');
            mountEl.querySelectorAll('[data-vxl-nsrc]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-vxl-nsrc') === 'file'));
            mountEl.querySelectorAll('[data-vxl-ao]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-vxl-ao') === 'contact'));
            if (aoQualSel) {
                aoQualSel.value = 'low';
                aoQualSel.hidden = true;
            }
            _vxlvSavePrefs({
                lightFrame: prefs.lightFrame,
                lightAz: prefs.lightAz,
                lightEl: prefs.lightEl,
                ambient: prefs.ambient,
                diffuse: prefs.diffuse,
                specular: prefs.specular,
                useVpl: prefs.useVpl,
                normalSource: prefs.normalSource,
                aoMode: prefs.aoMode,
                aoStrength: prefs.aoStrength
            });
            syncLightSliders();
            renderer.setState({
                lightFrame: prefs.lightFrame,
                lightAz: prefs.lightAz,
                lightEl: prefs.lightEl,
                ambient: prefs.ambient,
                diffuse: prefs.diffuse,
                specular: prefs.specular,
                useVpl: prefs.useVpl,
                normalSource: prefs.normalSource,
                aoStrength: prefs.aoStrength
            }, { showLightGizmo: true });
            updateTransportUi();
            if (needAoReload) await reloadMeshesForAo();
        });
    }
    if (useVplBtn) {
        useVplBtn.addEventListener('click', () => {
            prefs.useVpl = !prefs.useVpl;
            useVplBtn.classList.toggle('active', prefs.useVpl);
            _vxlvSavePrefs({ useVpl: prefs.useVpl });
            renderer.setState({ useVpl: prefs.useVpl });
            updateTransportUi();
        });
    }
    if (lockLightChk) {
        lockLightChk.addEventListener('change', () => {
            const nextFrame = lockLightChk.checked ? 'world' : 'camera';
            if (nextFrame === prefs.lightFrame) return;
            const yaw = readRendererYaw();
            let nextAz;
            if (nextFrame === 'world') {
                savedCameraAzBeforeLock = prefs.lightAz;
                nextAz = wrapDeg360(prefs.lightAz + yaw);
            } else if (savedCameraAzBeforeLock !== null) {
                nextAz = savedCameraAzBeforeLock;
            } else {
                nextAz = wrapDeg360(prefs.lightAz - yaw);
                savedCameraAzBeforeLock = nextAz;
            }
            prefs.lightFrame = nextFrame;
            prefs.lightAz = nextAz;
            _vxlvSavePrefs({ lightFrame: nextFrame, lightAz: nextAz });
            syncLightSliders();
            renderer.setState({ lightFrame: nextFrame, lightAz: nextAz }, { showLightGizmo: true });
        });
    }
    mountEl.querySelectorAll('[data-vxl-nsrc]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const v = btn.getAttribute('data-vxl-nsrc') || 'file';
            prefs.normalSource = v;
            mountEl.querySelectorAll('[data-vxl-nsrc]').forEach((b) => b.classList.toggle('active', b === btn));
            _vxlvSavePrefs({ normalSource: v });
            renderer.setState({ normalSource: v });
        });
    });
    mountEl.querySelectorAll('[data-vxl-lslider]').forEach((sl) => {
        const key = sl.getAttribute('data-vxl-lslider');
        const vl = mountEl.querySelector(`[data-vxl-lval="${key}"]`);
        const isAngle = key === 'lightAz' || key === 'lightEl';
        sl.addEventListener('input', () => {
            const v = Math.round(Number(sl.value) || 0);
            prefs[key] = v;
            if (key === 'lightAz') {
                savedCameraAzBeforeLock = prefs.lightFrame === 'camera' ? v : null;
            }
            if (vl) vl.textContent = isAngle ? `${v}°` : `${v}%`;
            _vxlvSavePrefs({ [key]: v });
            renderer.setState({ [key]: v }, { showLightGizmo: isAngle });
        });
    });
    mountEl.querySelectorAll('[data-vxl-ao]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const m = btn.getAttribute('data-vxl-ao') || 'contact';
            prefs.aoMode = m;
            mountEl.querySelectorAll('[data-vxl-ao]').forEach((b) => b.classList.toggle('active', b === btn));
            if (aoQualSel) aoQualSel.hidden = m !== 'raycast';
            syncLightSliders();
            _vxlvSavePrefs({ aoMode: m });
            await reloadMeshesForAo();
        });
    });
    if (aoQualSel) {
        aoQualSel.addEventListener('change', async () => {
            _vxlvAoQuality = aoQualSel.value || 'low';
            if (prefs.aoMode === 'raycast') await reloadMeshesForAo();
        });
    }
    syncLightSliders();

    // Live percentage scale/resize editor (supports full multi-part assemblies)
    const rzCardEl = mountEl.querySelector('[data-vxl-resize-card]');
    const rzTitleEl = mountEl.querySelector('[data-vxl-rz-title]');
    const rzDimsEl = mountEl.querySelector('[data-vxl-rz-dims]');
    const rzScopeRowEl = mountEl.querySelector('[data-vxl-rz-scope-row]');
    const rzScopeSel = mountEl.querySelector('[data-vxl-rz-scope]');
    const rzPctRangeEl = mountEl.querySelector('[data-vxl-rz-pct-range]');
    const rzPctEl = mountEl.querySelector('[data-vxl-rz-pct]');
    const rzKeepGroundChk = mountEl.querySelector('[data-vxl-rz-keep-ground]');
    const rzBakeChk = mountEl.querySelector('[data-vxl-rz-bake]');
    const rzScaleEl = mountEl.querySelector('[data-vxl-rz-scale]');
    const rzMinEls = [0, 1, 2].map((i) => mountEl.querySelector(`[data-vxl-rz-min="${i}"]`));
    const rzMaxEls = [0, 1, 2].map((i) => mountEl.querySelector(`[data-vxl-rz-max="${i}"]`));
    const rzRound = (v) => String(Number(Number(v).toFixed(4)));
    const rzReadVec = (els) => els.map((el) => (el ? Number(el.value) : NaN));
    const rzWriteVec = (els, vec) => els.forEach((el, i) => { if (el) el.value = rzRound(vec[i]); });
    const rzResolvePartDest = (pt, pIdx) => {
        if (pIdx === 0) {
            if (isBagLocation(pane.location)) return null;
            return { target, destLocation: cloneLocation(pane.location), fileName: entry.name };
        }
        return _vxlvResolveTargetDest(pt && pt.target, pt && pt.name);
    };
    const rzOrigParts = (assembly.parts || []).map((pt, pIdx) => ({
        partIndex: pIdx,
        dest: rzResolvePartDest(pt, pIdx),
        sections: (Array.isArray(pt.sections) ? pt.sections : []).map((s) => ({
            index: s.index,
            name: String(s.name || ''),
            scale: Number.isFinite(Number(s.scale)) ? Number(s.scale) : 0.083333,
            minBounds: Array.isArray(s.minBounds) ? s.minBounds.slice(0, 3) : [0, 0, 0],
            maxBounds: Array.isArray(s.maxBounds) ? s.maxBounds.slice(0, 3) : [0, 0, 0],
            transform: Array.isArray(s.transform) && s.transform.length >= 12
                ? s.transform.slice(0, 12)
                : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]
        }))
    }));
    const rzOrigList = rzOrigParts[0] ? rzOrigParts[0].sections : [];
    const rzWritablePartIndices = rzOrigParts
        .filter((p) => p.dest && p.sections.length > 0)
        .map((p) => p.partIndex);
    if (rzScopeSel && rzScopeRowEl) {
        const optsHtml = [];
        if (rzWritablePartIndices.length > 1) {
            optsHtml.push(`<option value="allParts">${escapeHtml(t('vxl_ws_resize_scope_all_parts', { count: rzWritablePartIndices.length }))}</option>`);
        }
        if (rzOrigList.length > 1) {
            optsHtml.push(`<option value="file">${escapeHtml(t('vxl_ws_resize_all'))}</option>`);
        }
        optsHtml.push(`<option value="section">${escapeHtml(t('vxl_ws_resize_scope_section'))}</option>`);
        rzScopeSel.innerHTML = optsHtml.join('');
        rzScopeSel.value = rzWritablePartIndices.length > 1 ? 'allParts' : 'section';
        rzScopeRowEl.hidden = optsHtml.length <= 1;
    }
    const rzCurrentScope = () => (rzScopeSel ? rzScopeSel.value : 'section');
    const rzScopeTargets = () => {
        const scope = rzCurrentScope();
        if (scope === 'allParts' && rzWritablePartIndices.length > 1) {
            const out = [];
            rzWritablePartIndices.forEach((pi) => {
                rzOrigParts[pi].sections.forEach((_, si) => out.push({ partIndex: pi, secIndex: si }));
            });
            return out;
        }
        if (scope === 'file' && rzOrigList.length > 1) {
            return rzOrigList.map((_, si) => ({ partIndex: 0, secIndex: si }));
        }
        return resizeSecIdx >= 0 ? [{ partIndex: 0, secIndex: resizeSecIdx }] : [];
    };
    const rzKey = (pi, si) => `${pi}:${si}`;
    const rzWorking = new Map();
    const rzSection = () => {
        const list = primaryPart && Array.isArray(primaryPart.sections) ? primaryPart.sections : [];
        return list[resizeSecIdx] || null;
    };
    const rzClearAllPreviews = (silent = false) => {
        rzWorking.clear();
        if (typeof renderer.clearPartMetaPreview === 'function') {
            for (let i = 0; i < rzOrigParts.length; i++) renderer.clearPartMetaPreview(i, true);
        }
        if (!silent) renderer.render();
    };
    const rzApplyWorkingToRenderer = () => {
        if (typeof renderer.clearPartMetaPreview === 'function') {
            for (let i = 0; i < rzOrigParts.length; i++) renderer.clearPartMetaPreview(i, true);
        }
        if (typeof renderer.setSectionMetaPreview === 'function') {
            rzWorking.forEach((meta, key) => {
                const [pi, si] = key.split(':').map(Number);
                renderer.setSectionMetaPreview(pi, si, meta, true);
            });
        }
        const curMeta = rzWorking.get(rzKey(0, resizeSecIdx));
        if (curMeta) {
            if (rzScaleEl && document.activeElement !== rzScaleEl) rzScaleEl.value = rzRound(curMeta.scale);
            rzWriteVec(rzMinEls, curMeta.minBounds);
            rzWriteVec(rzMaxEls, curMeta.maxBounds);
        }
        rzRefreshDims();
        renderer.render();
    };
    const rzEnsureWorkingEntry = (pi, si) => {
        const k = rzKey(pi, si);
        if (rzWorking.has(k)) return rzWorking.get(k);
        const base = rzOrigParts[pi] && rzOrigParts[pi].sections[si];
        if (!base) return null;
        const copy = {
            scale: base.scale,
            minBounds: base.minBounds.slice(0, 3),
            maxBounds: base.maxBounds.slice(0, 3),
            transform: base.transform.slice(0, 12)
        };
        rzWorking.set(k, copy);
        return copy;
    };
    const rzWorldDeltaToLocal = (m, dw) => {
        const a00 = m[0], a01 = m[1], a02 = m[2];
        const a10 = m[4], a11 = m[5], a12 = m[6];
        const a20 = m[8], a21 = m[9], a22 = m[10];
        const c00 = a11 * a22 - a12 * a21;
        const c01 = a12 * a20 - a10 * a22;
        const c02 = a10 * a21 - a11 * a20;
        const det = a00 * c00 + a01 * c01 + a02 * c02;
        if (!Number.isFinite(det) || Math.abs(det) < 1e-8) return dw.slice();
        const inv = 1 / det;
        const c10 = a02 * a21 - a01 * a22;
        const c11 = a00 * a22 - a02 * a20;
        const c12 = a01 * a20 - a00 * a21;
        const c20 = a01 * a12 - a02 * a11;
        const c21 = a02 * a10 - a00 * a12;
        const c22 = a00 * a11 - a01 * a10;
        return [
            (c00 * dw[0] + c10 * dw[1] + c20 * dw[2]) * inv,
            (c01 * dw[0] + c11 * dw[1] + c21 * dw[2]) * inv,
            (c02 * dw[0] + c12 * dw[1] + c22 * dw[2]) * inv
        ];
    };
    const rzShiftTargetsWorld = (targets, dw) => {
        const wb = typeof renderer.getOccupiedWorldBounds === 'function'
            ? renderer.getOccupiedWorldBounds(targets, { useOriginal: false })
            : null;
        const matMap = new Map();
        if (wb && Array.isArray(wb.entries)) {
            wb.entries.forEach((e) => matMap.set(rzKey(e.partIndex, e.secIndex), e.m34));
        }
        targets.forEach(({ partIndex, secIndex }) => {
            const meta = rzEnsureWorkingEntry(partIndex, secIndex);
            if (!meta) return;
            const m = matMap.get(rzKey(partIndex, secIndex)) || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
            const dl = rzWorldDeltaToLocal(m, dw);
            for (let i = 0; i < 3; i++) {
                meta.minBounds[i] += dl[i];
                meta.maxBounds[i] += dl[i];
            }
        });
    };
    const rzFoldMatrixScale = (minB, maxB, xf) => {
        const mn = minB.slice(0, 3);
        const mx = maxB.slice(0, 3);
        const m = xf.slice(0, 12);
        const colLens = [0, 1, 2].map((c) => Math.hypot(m[c], m[4 + c], m[8 + c]));
        if (colLens.every((l) => Number.isFinite(l) && l > 1e-6) && colLens.some((l) => Math.abs(l - 1) > 1e-4)) {
            for (let c = 0; c < 3; c++) {
                const l = colLens[c];
                m[c] /= l;
                m[4 + c] /= l;
                m[8 + c] /= l;
                mn[c] *= l;
                mx[c] *= l;
            }
        }
        return { minBounds: mn, maxBounds: mx, transform: m };
    };
    const rzComputeScaled = (pi, si, factor, bake) => {
        const base = rzOrigParts[pi] && rzOrigParts[pi].sections[si];
        if (!base) return null;
        const prep = bake
            ? rzFoldMatrixScale(base.minBounds, base.maxBounds, base.transform)
            : { minBounds: base.minBounds.slice(0, 3), maxBounds: base.maxBounds.slice(0, 3), transform: base.transform.slice(0, 12) };
        const xf = prep.transform.slice(0, 12);
        // Scale bounds, header translation multiplier, and embedded translation uniformly about origin
        // so companion parts, pivot offsets, and every animation frame stay proportionally aligned.
        xf[3] *= factor;
        xf[7] *= factor;
        xf[11] *= factor;
        return {
            scale: base.scale * factor,
            minBounds: prep.minBounds.map((v) => v * factor),
            maxBounds: prep.maxBounds.map((v) => v * factor),
            transform: xf
        };
    };
    const rzRefreshDims = () => {
        const sec = rzSection();
        const base = rzOrigList[resizeSecIdx];
        if (!sec || !base || !rzDimsEl) return;
        const sz = sec.size || [0, 0, 0];
        const origWorld = [0, 1, 2].map((i) => base.maxBounds[i] - base.minBounds[i]);
        const mn = rzReadVec(rzMinEls);
        const mx = rzReadVec(rzMaxEls);
        const curWorld = mn.map((v, i) => mx[i] - v);
        const origText = origWorld.every(Number.isFinite) ? origWorld.map((v) => v.toFixed(2)).join(' × ') : '—';
        const curText = curWorld.every(Number.isFinite) ? curWorld.map((v) => v.toFixed(2)).join(' × ') : '—';
        const changed = Math.abs(rzActivePct - 100) > 1e-3
            || origWorld.some((v, i) => !Number.isFinite(curWorld[i]) || Math.abs(v - curWorld[i]) > 1e-3)
            || base.minBounds.some((v, i) => !Number.isFinite(mn[i]) || Math.abs(v - mn[i]) > 1e-3);
        const prefix = `${sz[0]} × ${sz[1]} × ${sz[2]} · ${origText}`;
        if (!changed) {
            rzDimsEl.textContent = prefix;
        } else {
            rzDimsEl.innerHTML = `${escapeHtml(prefix)} → <strong class="vxl-ws-rz-dims-new">${escapeHtml(curText)}</strong>`;
        }
    };
    const rzPushManualPreview = () => {
        rzRefreshDims();
        const base = rzOrigList[resizeSecIdx];
        if (!base || typeof renderer.setSectionMetaPreview !== 'function') return;
        const scale = rzScaleEl ? Number(rzScaleEl.value) : base.scale;
        const minBounds = rzReadVec(rzMinEls);
        const maxBounds = rzReadVec(rzMaxEls);
        if (!Number.isFinite(scale) || ![...minBounds, ...maxBounds].every(Number.isFinite)) return;
        if (!minBounds.every((v, i) => maxBounds[i] > v)) return;
        const cur = rzEnsureWorkingEntry(0, resizeSecIdx);
        cur.scale = scale;
        cur.minBounds = minBounds.slice(0, 3);
        cur.maxBounds = maxBounds.slice(0, 3);
        renderer.setSectionMetaPreview(0, resizeSecIdx, cur);
    };
    let rzActivePct = 100;
    const rzApplyPercentPreview = (rawPct) => {
        const pct = Math.max(5, Math.min(2000, Number(rawPct) || 100));
        rzActivePct = pct;
        const factor = pct / 100;
        const targets = rzScopeTargets();
        const keepGround = Boolean(!rzKeepGroundChk || rzKeepGroundChk.checked);
        const bake = Boolean(rzBakeChk && rzBakeChk.checked);
        if (rzPctEl && document.activeElement !== rzPctEl) rzPctEl.value = String(Number(pct.toFixed(1)));
        if (rzPctRangeEl) rzPctRangeEl.value = String(Math.max(10, Math.min(500, Math.round(pct))));
        const origWb = (keepGround && typeof renderer.getOccupiedWorldBounds === 'function')
            ? renderer.getOccupiedWorldBounds(targets, { useOriginal: true })
            : null;
        rzWorking.clear();
        if (typeof renderer.clearPartMetaPreview === 'function') {
            for (let i = 0; i < rzOrigParts.length; i++) renderer.clearPartMetaPreview(i, true);
        }
        targets.forEach(({ partIndex, secIndex }) => {
            const comp = rzComputeScaled(partIndex, secIndex, factor, bake);
            if (!comp) return;
            rzWorking.set(rzKey(partIndex, secIndex), comp);
            if (typeof renderer.setSectionMetaPreview === 'function') {
                renderer.setSectionMetaPreview(partIndex, secIndex, comp, true);
            }
        });
        if (origWb && typeof renderer.getOccupiedWorldBounds === 'function') {
            const newWb = renderer.getOccupiedWorldBounds(targets, { useOriginal: false });
            if (newWb) {
                const shift = [0, 0, origWb.min[2] - newWb.min[2]];
                if (rzCurrentScope() === 'section') {
                    shift[0] = (origWb.min[0] + origWb.max[0] - newWb.min[0] - newWb.max[0]) * 0.5;
                    shift[1] = (origWb.min[1] + origWb.max[1] - newWb.min[1] - newWb.max[1]) * 0.5;
                }
                if (Math.abs(shift[0]) > 1e-4 || Math.abs(shift[1]) > 1e-4 || Math.abs(shift[2]) > 1e-4) {
                    rzShiftTargetsWorld(targets, shift);
                }
            }
        }
        rzApplyWorkingToRenderer();
    };
    const rzResetPreview = () => {
        rzActivePct = 100;
        const base = rzOrigList[resizeSecIdx];
        rzClearAllPreviews(false);
        if (rzPctRangeEl) rzPctRangeEl.value = '100';
        if (rzPctEl) rzPctEl.value = '100';
        if (base) {
            if (rzScaleEl) rzScaleEl.value = rzRound(base.scale);
            rzWriteVec(rzMinEls, base.minBounds);
            rzWriteVec(rzMaxEls, base.maxBounds);
        }
        rzRefreshDims();
    };
    selectResizeSection = (idx, silentRender = false) => {
        const base = rzOrigList[idx];
        if (!base || !rzCardEl) return;
        if (resizeSecIdx !== idx) rzClearAllPreviews(silentRender);
        resizeSecIdx = idx;
        rzActivePct = 100;
        rzCardEl.hidden = false;
        if (rzTitleEl) rzTitleEl.textContent = `${t('vxl_ws_resize_title')}: ${base.name || `#${base.index}`}`;
        if (rzScaleEl) rzScaleEl.value = rzRound(base.scale);
        if (rzPctRangeEl) rzPctRangeEl.value = '100';
        if (rzPctEl) rzPctEl.value = '100';
        rzWriteVec(rzMinEls, base.minBounds);
        rzWriteVec(rzMaxEls, base.maxBounds);
        rzRefreshDims();
        if (!silentRender) renderPartsPanel();
    };
    [rzScaleEl, ...rzMinEls, ...rzMaxEls].forEach((el) => { if (el) el.addEventListener('input', rzPushManualPreview); });
    if (rzPctRangeEl) {
        rzPctRangeEl.addEventListener('input', () => {
            if (rzPctEl) rzPctEl.value = rzPctRangeEl.value;
            rzApplyPercentPreview(Number(rzPctRangeEl.value));
        });
    }
    if (rzPctEl) {
        rzPctEl.addEventListener('input', () => {
            const v = Number(rzPctEl.value);
            if (Number.isFinite(v) && v >= 5 && v <= 2000) rzApplyPercentPreview(v);
        });
    }
    mountEl.querySelectorAll('[data-vxl-rz-pct-pill]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const p = Number(btn.getAttribute('data-vxl-rz-pct-pill')) || 100;
            if (rzPctEl) rzPctEl.value = String(p);
            rzApplyPercentPreview(p);
        });
    });
    if (rzScopeSel) rzScopeSel.addEventListener('change', () => rzApplyPercentPreview(rzActivePct));
    [rzKeepGroundChk, rzBakeChk].forEach((chk) => {
        if (chk) chk.addEventListener('change', () => rzApplyPercentPreview(rzActivePct));
    });
    const rzCenterBtn = mountEl.querySelector('[data-vxl-rz-center]');
    if (rzCenterBtn) {
        rzCenterBtn.addEventListener('click', () => {
            const targets = rzScopeTargets();
            const wb = typeof renderer.getOccupiedWorldBounds === 'function'
                ? renderer.getOccupiedWorldBounds(targets, { useOriginal: false })
                : null;
            if (wb) {
                rzShiftTargetsWorld(targets, [
                    -(wb.min[0] + wb.max[0]) * 0.5,
                    -(wb.min[1] + wb.max[1]) * 0.5,
                    0
                ]);
                rzApplyWorkingToRenderer();
            }
        });
    }
    const rzGroundBtn = mountEl.querySelector('[data-vxl-rz-ground]');
    if (rzGroundBtn) {
        rzGroundBtn.addEventListener('click', () => {
            const targets = rzScopeTargets();
            const wb = typeof renderer.getOccupiedWorldBounds === 'function'
                ? renderer.getOccupiedWorldBounds(targets, { useOriginal: false })
                : null;
            if (wb) {
                rzShiftTargetsWorld(targets, [0, 0, -wb.min[2]]);
                rzApplyWorkingToRenderer();
            }
        });
    }
    const rzResetBtn = mountEl.querySelector('[data-vxl-rz-reset]');
    if (rzResetBtn) rzResetBtn.addEventListener('click', rzResetPreview);
    const rzApplyBtn = mountEl.querySelector('[data-vxl-rz-apply]');
    if (rzApplyBtn) {
        rzApplyBtn.addEventListener('click', async () => {
            const base = rzOrigList[resizeSecIdx];
            if (!base) return;
            const curScale = rzScaleEl ? Number(rzScaleEl.value) : NaN;
            const curMin = rzReadVec(rzMinEls);
            const curMax = rzReadVec(rzMaxEls);
            const curValid = Number.isFinite(curScale)
                && [...curMin, ...curMax].every(Number.isFinite)
                && curMin.every((v, i) => curMax[i] > v);
            if (!curValid) {
                showNotification(t('vxl_edit_error'), 'error', 3200);
                return;
            }
            const selWork = rzEnsureWorkingEntry(0, resizeSecIdx);
            selWork.scale = curScale;
            selWork.minBounds = curMin.slice(0, 3);
            selWork.maxBounds = curMax.slice(0, 3);
            const targets = rzScopeTargets();
            const byPart = new Map();
            targets.forEach(({ partIndex, secIndex }) => {
                const part = rzOrigParts[partIndex];
                const orig = part && part.sections[secIndex];
                if (!part || !part.dest || !orig) return;
                const work = rzWorking.get(rzKey(partIndex, secIndex)) || orig;
                let list = byPart.get(partIndex);
                if (!list) { list = []; byPart.set(partIndex, list); }
                list.push({
                    sectionIndex: orig.index,
                    name: orig.name,
                    scale: work.scale,
                    minBounds: work.minBounds.slice(0, 3),
                    maxBounds: work.maxBounds.slice(0, 3),
                    transform: work.transform.slice(0, 12)
                });
            });
            for (const updates of byPart.values()) {
                const ok = updates.every((u) => Number.isFinite(u.scale)
                    && [...u.minBounds, ...u.maxBounds].every(Number.isFinite)
                    && u.minBounds.every((v, i) => u.maxBounds[i] > v));
                if (!ok) {
                    showNotification(t('vxl_edit_error'), 'error', 3200);
                    return;
                }
            }
            const overwriteFiles = Array.from(byPart.keys()).map((pi) => rzOrigParts[pi].dest.fileName);
            if (overwriteFiles.length === 0) return;
            const confirmed = await _vxlvShowConfirmOverwriteModal({
                title: t('vxl_resize_confirm_title'),
                bodyText: t('vxl_resize_confirm_body', { files: overwriteFiles.join(', ') }),
                fileNames: overwriteFiles,
                confirmLabel: t('vxl_ws_resize_apply')
            });
            if (!confirmed || isStale()) return;
            rzApplyBtn.disabled = true;
            try {
                const reloadedLocs = [];
                let savedCount = 0;
                let lastSummary = '';
                let usedPaneGen = false;
                for (const [partIndex, updates] of byPart.entries()) {
                    const dest = rzOrigParts[partIndex].dest;
                    const sameAsPane = isMixLocation(dest.destLocation) && locationsEqual(dest.destLocation, pane.location);
                    const expectedDestGeneration = (sameAsPane && !usedPaneGen) ? pane.generation : null;
                    const op = updates.length === 1
                        ? { kind: 'updateSectionMeta', ...updates[0] }
                        : { kind: 'batchUpdateSectionMeta', updates };
                    const res = await api.editVxlFile({
                        target: dest.target,
                        destLocation: dest.destLocation,
                        fileName: dest.fileName,
                        op,
                        conflictPolicy: 'overwrite',
                        expectedDestGeneration,
                        sourcePaneId: pane.id
                    });
                    if (!(await _vxlvHandleSwapLocked(res, pane))) return;
                    if (sameAsPane) usedPaneGen = true;
                    savedCount += 1;
                    if (res && res.summary) lastSummary = res.summary;
                    if (!reloadedLocs.some((loc) => locationsEqual(loc, dest.destLocation))) {
                        reloadedLocs.push(dest.destLocation);
                    }
                }
                for (let i = 0; i < reloadedLocs.length; i++) {
                    await _vxlvReloadMatchingPanes(reloadedLocs[i], locationsEqual(reloadedLocs[i], pane.location) ? entry.name : null);
                }
                const notice = savedCount > 1
                    ? t('vxl_ws_resize_multi_done', { count: savedCount })
                    : (lastSummary ? `${entry.name}: ${lastSummary}` : t('vxl_edit_done', { name: entry.name }));
                showNotification(notice, 'success', 3600);
                renderInspectorSlot(pane, true);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 5200);
            } finally {
                if (!isStale()) rzApplyBtn.disabled = false;
            }
        });
    }

    if (rzOrigList.length > 0) selectResizeSection(0, true);
    bindCreateIdentityHva();
    renderPartsPanel();
    syncPaletteUiAndGpu(true);
    updateSpecsAndTable();
    updateTransportUi();
    refreshTooltips(mountEl);
    renderer.render();
}

/* ==========================================================================
   HVA ANIMATION INSPECTOR (REVERSE-PAIRED 3D PREVIEW OR BONE AXES)
   ========================================================================== */

/* ==========================================================================
   HVA ANIMATION STUDIO (section list, frame editing, transform inspector)
   ========================================================================== */

const _VXLV_HWS_MAX_FRAMES = 4096;
const _VXLV_HWS_MAX_UNDO = 64;
const _VXLV_HWS_POS_STEPS = [0.25, 0.5, 1, 2, 5];
const _VXLV_HWS_ROT_STEPS = [1, 5, 15, 45];
const _VXLV_HWS_IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const _VXLV_HWS_DEG = Math.PI / 180;
const _VXLV_HWS_AXIS_LABELS = ['X', 'Y', 'Z'];

function _vxlvHwsCloneMatrix(m) {
    if (!Array.isArray(m) || m.length < 12) return _VXLV_HWS_IDENTITY.slice();
    const out = new Array(12);
    for (let i = 0; i < 12; i++) {
        const v = Number(m[i]);
        out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
}

function _vxlvHwsCloneFrame(frame) {
    return frame.map(_vxlvHwsCloneMatrix);
}

function _vxlvHwsCloneFrames(frames) {
    return frames.map(_vxlvHwsCloneFrame);
}

function _vxlvHwsFramesFromFlat(flat, numFrames, numSections) {
    const frames = [];
    const nf = Math.max(1, Math.floor(Number(numFrames) || 1));
    const ns = Math.max(0, Math.floor(Number(numSections) || 0));
    for (let f = 0; f < nf; f++) {
        const row = [];
        for (let s = 0; s < ns; s++) {
            row.push(_vxlvHwsCloneMatrix(Array.isArray(flat) ? flat[f * ns + s] : null));
        }
        frames.push(row);
    }
    return frames;
}

function _vxlvHwsSameMatrix(a, b) {
    for (let i = 0; i < 12; i++) {
        if (Math.abs(a[i] - b[i]) > 1e-9) return false;
    }
    return true;
}

function _vxlvHwsSectionAnimated(frames, sectionIdx) {
    if (frames.length < 2) return false;
    const first = frames[0][sectionIdx];
    if (!first) return false;
    for (let f = 1; f < frames.length; f++) {
        const m = frames[f][sectionIdx];
        if (!m) continue;
        for (let i = 0; i < 12; i++) {
            if (Math.abs(m[i] - first[i]) > 1e-5) return true;
        }
    }
    return false;
}

function _vxlvHwsFmt(v, digits = 4) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '0';
    const r = Number(n.toFixed(digits));
    return String(r === 0 ? 0 : r);
}

function _vxlvHwsParseNumber(raw) {
    const n = Number(String(raw == null ? '' : raw).trim().replace(',', '.'));
    return Number.isFinite(n) ? n : NaN;
}

function _vxlvHwsMat3Of(m) {
    return [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
}

function _vxlvHwsMul3(a, b) {
    return [
        a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
        a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
        a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
        a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
        a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
        a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
        a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
        a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
        a[6] * b[2] + a[7] * b[5] + a[8] * b[8]
    ];
}

function _vxlvHwsTranspose3(a) {
    return [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
}

function _vxlvHwsAxisRotation3(axisIdx, deg) {
    const r = deg * _VXLV_HWS_DEG;
    const c = Math.cos(r);
    const s = Math.sin(r);
    if (axisIdx === 0) return [1, 0, 0, 0, c, -s, 0, s, c];
    if (axisIdx === 1) return [c, 0, s, 0, 1, 0, -s, 0, c];
    return [c, -s, 0, s, c, 0, 0, 0, 1];
}

/** Builds Rz(yaw) * Ry(pitch) * Rx(roll) from [roll, pitch, yaw] degrees. */
function _vxlvHwsEulerToMat3(eulerDeg) {
    const rx = _vxlvHwsAxisRotation3(0, eulerDeg[0]);
    const ry = _vxlvHwsAxisRotation3(1, eulerDeg[1]);
    const rz = _vxlvHwsAxisRotation3(2, eulerDeg[2]);
    return _vxlvHwsMul3(rz, _vxlvHwsMul3(ry, rx));
}

/** Splits a row-major 3x4 matrix into translation, rotation, Euler angles and per-column scale. */
function _vxlvHwsPose(m) {
    const m3 = _vxlvHwsMat3Of(m);
    const sx = Math.hypot(m3[0], m3[3], m3[6]);
    const sy = Math.hypot(m3[1], m3[4], m3[7]);
    let sz = Math.hypot(m3[2], m3[5], m3[8]);
    const det = m3[0] * (m3[4] * m3[8] - m3[5] * m3[7])
        - m3[1] * (m3[3] * m3[8] - m3[5] * m3[6])
        + m3[2] * (m3[3] * m3[7] - m3[4] * m3[6]);
    if (det < 0) sz = -sz;
    const degenerate = Math.abs(sx) < 1e-9 || Math.abs(sy) < 1e-9 || Math.abs(sz) < 1e-9;
    const ix = degenerate ? 1 : 1 / sx;
    const iy = degenerate ? 1 : 1 / sy;
    const iz = degenerate ? 1 : 1 / sz;
    const R = degenerate
        ? [1, 0, 0, 0, 1, 0, 0, 0, 1]
        : [m3[0] * ix, m3[1] * iy, m3[2] * iz, m3[3] * ix, m3[4] * iy, m3[5] * iz, m3[6] * ix, m3[7] * iy, m3[8] * iz];
    const sinP = Math.max(-1, Math.min(1, -R[6]));
    const pitch = Math.asin(sinP);
    let roll;
    let yaw;
    if (Math.abs(Math.cos(pitch)) > 1e-5) {
        roll = Math.atan2(R[7], R[8]);
        yaw = Math.atan2(R[3], R[0]);
    } else {
        roll = Math.atan2(-R[5], R[4]);
        yaw = 0;
    }
    return {
        translation: [m[3], m[7], m[11]],
        rotation: R,
        eulerDeg: [roll / _VXLV_HWS_DEG, pitch / _VXLV_HWS_DEG, yaw / _VXLV_HWS_DEG],
        scale: degenerate ? [1, 1, 1] : [sx, sy, sz]
    };
}

function _vxlvHwsTranslate(m, delta) {
    const n = m.slice(0, 12);
    n[3] += delta[0];
    n[7] += delta[1];
    n[11] += delta[2];
    return n;
}

/** Pre-multiplies the linear part by rDelta, rotating about (translation + pivot). */
function _vxlvHwsApplyRotation(m, rDelta, pivot) {
    const n3 = _vxlvHwsMul3(rDelta, _vxlvHwsMat3Of(m));
    const rp = [
        rDelta[0] * pivot[0] + rDelta[1] * pivot[1] + rDelta[2] * pivot[2],
        rDelta[3] * pivot[0] + rDelta[4] * pivot[1] + rDelta[5] * pivot[2],
        rDelta[6] * pivot[0] + rDelta[7] * pivot[1] + rDelta[8] * pivot[2]
    ];
    return [
        n3[0], n3[1], n3[2], m[3] + pivot[0] - rp[0],
        n3[3], n3[4], n3[5], m[7] + pivot[1] - rp[1],
        n3[6], n3[7], n3[8], m[11] + pivot[2] - rp[2]
    ];
}

/** Rotates a section matrix around a fixed anchor point expressed in HVA translation units. */
function _vxlvHwsApplyRotationAroundAnchor(m, rDelta, anchorHva) {
    return _vxlvHwsApplyRotation(m, rDelta, [
        anchorHva[0] - m[3],
        anchorHva[1] - m[7],
        anchorHva[2] - m[11]
    ]);
}

function _vxlvHwsInvert3(a) {
    const c00 = a[4] * a[8] - a[5] * a[7];
    const c01 = -(a[3] * a[8] - a[5] * a[6]);
    const c02 = a[3] * a[7] - a[4] * a[6];
    const det = a[0] * c00 + a[1] * c01 + a[2] * c02;
    if (Math.abs(det) < 1e-8) return null;
    const inv = 1 / det;
    return [
        c00 * inv,
        -(a[1] * a[8] - a[2] * a[7]) * inv,
        (a[1] * a[5] - a[2] * a[4]) * inv,
        c01 * inv,
        (a[0] * a[8] - a[2] * a[6]) * inv,
        -(a[0] * a[5] - a[2] * a[3]) * inv,
        c02 * inv,
        -(a[0] * a[7] - a[1] * a[6]) * inv,
        (a[0] * a[4] - a[1] * a[3]) * inv
    ];
}

/** Interpolates between two 3x4 HVA matrices while keeping the point pinned at anchorHva stationary. */
function _vxlvHwsInterpAroundAnchor(mA, mB, t, anchorHva) {
    const base = vxlInterpMatrix3x4(mA, mB, t);
    if (!anchorHva) return base;
    const u = Math.max(0, Math.min(1, Number(t) || 0));
    if (u <= 1e-6) return mA.slice(0, 12);
    if (u >= 1 - 1e-6) return mB.slice(0, 12);
    const invA = _vxlvHwsInvert3(_vxlvHwsMat3Of(mA));
    const invB = _vxlvHwsInvert3(_vxlvHwsMat3Of(mB));
    if (!invA || !invB) return base;
    const ra = [anchorHva[0] - mA[3], anchorHva[1] - mA[7], anchorHva[2] - mA[11]];
    const rb = [anchorHva[0] - mB[3], anchorHva[1] - mB[7], anchorHva[2] - mB[11]];
    const dA = [
        invA[0] * ra[0] + invA[1] * ra[1] + invA[2] * ra[2],
        invA[3] * ra[0] + invA[4] * ra[1] + invA[5] * ra[2],
        invA[6] * ra[0] + invA[7] * ra[1] + invA[8] * ra[2]
    ];
    const dB = [
        invB[0] * rb[0] + invB[1] * rb[1] + invB[2] * rb[2],
        invB[3] * rb[0] + invB[4] * rb[1] + invB[5] * rb[2],
        invB[6] * rb[0] + invB[7] * rb[1] + invB[8] * rb[2]
    ];
    const du = [
        dA[0] + (dB[0] - dA[0]) * u,
        dA[1] + (dB[1] - dA[1]) * u,
        dA[2] + (dB[2] - dA[2]) * u
    ];
    return [
        base[0], base[1], base[2], anchorHva[0] - (base[0] * du[0] + base[1] * du[1] + base[2] * du[2]),
        base[4], base[5], base[6], anchorHva[1] - (base[4] * du[0] + base[5] * du[1] + base[6] * du[2]),
        base[8], base[9], base[10], anchorHva[2] - (base[8] * du[0] + base[9] * du[1] + base[10] * du[2])
    ];
}

function _vxlvHwsScaleColumns(m, ratio) {
    const n = m.slice(0, 12);
    n[0] *= ratio[0]; n[4] *= ratio[0]; n[8] *= ratio[0];
    n[1] *= ratio[1]; n[5] *= ratio[1]; n[9] *= ratio[1];
    n[2] *= ratio[2]; n[6] *= ratio[2]; n[10] *= ratio[2];
    return n;
}

function _vxlvHwsRotationDelta(pose, nextEulerDeg) {
    return _vxlvHwsMul3(_vxlvHwsEulerToMat3(nextEulerDeg), _vxlvHwsTranspose3(pose.rotation));
}

function _vxlvHwsBlendFrames(frameA, frameB, t, anchorForSectionFn = null) {
    return frameA.map((m, s) => {
        const anchorHva = typeof anchorForSectionFn === 'function' ? anchorForSectionFn(s) : null;
        return anchorHva
            ? _vxlvHwsInterpAroundAnchor(m, frameB[s] || m, t, anchorHva)
            : vxlInterpMatrix3x4(m, frameB[s] || m, t);
    });
}

function _vxlvHwsMatrixToTsv(m) {
    return [
        m.slice(0, 4).map((v) => Number(v).toFixed(6)).join('\t'),
        m.slice(4, 8).map((v) => Number(v).toFixed(6)).join('\t'),
        m.slice(8, 12).map((v) => Number(v).toFixed(6)).join('\t')
    ].join('\n');
}

function _vxlvHwsBgLabel(mode) {
    const key = {
        checker: 'vxl_ws_bg_checker',
        dark: 'vxl_ws_bg_dark',
        black: 'vxl_ws_bg_black',
        blue: 'vxl_ws_bg_blue',
        magenta: 'vxl_ws_bg_magenta'
    }[mode];
    return key ? t(key) : String(mode);
}

function _vxlvHwsPairLabel(status) {
    if (status === 'name') return `✓ ${t('hva_match_name')}`;
    if (status === 'positional') return `⚠ ${t('hva_match_pos')}`;
    if (status === 'orphan') return `✗ ${t('hva_match_orphan')}`;
    return '—';
}

function _vxlvHwsPairClass(status) {
    if (status === 'name') return 'is-name';
    if (status === 'positional') return 'is-pos';
    if (status === 'orphan') return 'is-orphan';
    return 'is-unpaired';
}

function _vxlvRenderHvaInspector(pane, entry, mountEl, overrideVxlTarget = null, opts = {}) {
    if (!pane || !entry || !mountEl) return () => {};
    const target = _vxlvBuildTarget(pane, entry);
    if (!target) return () => {};
    const rec = _vxlvBeginMount(mountEl, opts);
    _vxlvMountHvaInspectorAsync(pane, entry, mountEl, target, overrideVxlTarget, opts, rec);
    return () => cleanupVxlInspector(mountEl);
}

async function _vxlvMountHvaInspectorAsync(pane, entry, mountEl, target, overrideVxlTarget, opts, rec) {
    const isStale = () => rec.disposed || _vxlvInstances.get(mountEl) !== rec || !document.contains(mountEl);

    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('vxl_hva_loading'))}</div>`;

    let hvaInfo;
    try {
        hvaInfo = await api.inspectHva({
            target,
            location: pane.location,
            partnerLocation: _vxlvGetPartnerLocation(pane),
            profileDir: _vxlvGetProfileDir(pane),
            overrideVxlTarget
        });
    } catch (err) {
        if (isStale()) return;
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('vxl_load_error'))}</div>`;
        return;
    }
    if (isStale() || !hvaInfo) return;

    const prefs = _vxlvReadPrefs();
    let pairedSessionId = null;
    let pairedSessionClosed = false;
    const closePairedSessionOnce = () => {
        if (!pairedSessionId || pairedSessionClosed) return;
        pairedSessionClosed = true;
        api.closeVxlSession({ sessionId: pairedSessionId }).catch(() => {});
    };
    let pairedAssembly = null;
    let pairedMeshes = [];
    let pairedPartIndex = 0;
    let palColors = _vxlvBuildGrayscalePalette();
    let parsedVpl = null;
    let normalTables = { ts: [], ra2: [] };

    if (hvaInfo.pairedVxlTarget) {
        try {
            const [asm, pals, nTbl] = await Promise.all([
                api.inspectVxlAssembly({
                    target: hvaInfo.pairedVxlTarget,
                    location: pane.location,
                    partnerLocation: _vxlvGetPartnerLocation(pane),
                    profileDir: _vxlvGetProfileDir(pane),
                    includeParentBody: true,
                    aoMode: prefs.aoMode,
                    aoQuality: 'low'
                }),
                _vxlvDiscoverPalettesForPane(pane),
                _vxlvLoadNormalTables()
            ]);
            if (isStale()) {
                if (asm && asm.sessionId) api.closeVxlSession({ sessionId: asm.sessionId }).catch(() => {});
                return;
            }
            pairedSessionId = asm && asm.sessionId ? String(asm.sessionId) : null;
            pairedAssembly = asm;
            normalTables = nTbl;
            if (pairedSessionId) {
                rec.sessionId = pairedSessionId;
                rec.cleanup = closePairedSessionOnce;
                if (opts && typeof opts.onSessionId === 'function') {
                    try { opts.onSessionId('vxl', pairedSessionId); } catch (_) {}
                }
                const targetVxlKey = _vxlvTargetKey(hvaInfo.pairedVxlTarget);
                const foundIdx = Array.isArray(pairedAssembly.parts)
                    ? pairedAssembly.parts.findIndex((pt) => pt && pt.target && _vxlvTargetKey(pt.target) === targetVxlKey)
                    : -1;
                pairedPartIndex = foundIdx >= 0 ? foundIdx : 0;
                const bound = await api.bindVxlHva({ sessionId: pairedSessionId, partIndex: pairedPartIndex, hvaTarget: target }).catch(() => null);
                if (bound && pairedAssembly.parts && pairedAssembly.parts[pairedPartIndex]) {
                    pairedAssembly.parts[pairedPartIndex].hva = bound.hva || pairedAssembly.parts[pairedPartIndex].hva;
                    if (bound.worstBoundsMin) pairedAssembly.worstBoundsMin = bound.worstBoundsMin;
                    if (bound.worstBoundsMax) pairedAssembly.worstBoundsMax = bound.worstBoundsMax;
                    if (bound.worstCenter) pairedAssembly.worstCenter = bound.worstCenter;
                    if (bound.worstRadius) pairedAssembly.worstRadius = bound.worstRadius;
                }
                const resolvedPal = await _vxlvResolveInitialPaletteAndColors(pals, pane, pairedAssembly, { consumeExplicit: !rec.isPip });
                if (resolvedPal.colors) palColors = resolvedPal.colors;
                const vplEntry = _vxlvActiveVplOverride || pairedAssembly.defaultVpl || null;
                if (vplEntry && vplEntry.target) parsedVpl = await _vxlvLoadVplParsed(vplEntry.target);
                const meshBufs = await Promise.all(
                    (pairedAssembly.parts || []).map((_, idx) => api.getVxlPartMesh({
                        sessionId: pairedSessionId,
                        partIndex: idx,
                        aoMode: prefs.aoMode,
                        aoQuality: 'low'
                    }).catch(() => null))
                );
                pairedMeshes = meshBufs.map((buf) => (buf ? vxlParsePartMeshBinary(buf) : null));
            }
        } catch (err) {
            console.warn('[vxl_viewer] HVA reverse-pair preview fallback to bone axes:', err);
            closePairedSessionOnce();
            pairedSessionId = null;
            pairedAssembly = null;
            pairedMeshes = [];
            pairedPartIndex = 0;
        }
    }
    if (isStale()) {
        closePairedSessionOnce();
        return;
    }

    const sections = Array.isArray(hvaInfo.sections) ? hvaInfo.sections : [];
    const sectionCount = Math.max(0, Number(hvaInfo.numSections) || sections.length || 0);
    const isPaired = Boolean(pairedAssembly && pairedMeshes[pairedPartIndex]);
    const hvaHasTurretOrBarrel = Boolean(
        isPaired
        && pairedAssembly
        && Array.isArray(pairedAssembly.parts)
        && pairedAssembly.parts.some((p) => {
            const r = String((p && p.role) || '').toLowerCase();
            return r === 'turret' || r === 'barrel';
        })
    );
    const hvaIsTsNormals = Boolean(
        isPaired
        && pairedAssembly
        && pairedAssembly.parts[pairedPartIndex]
        && Number(pairedAssembly.parts[pairedPartIndex].normalType) === 2
    );
    const hvaSecToolsPrefs = _vxlvReadSectionToolsPrefs();
    const hiddenCompanionParts = new Set();
    if (isPaired && pairedAssembly && Array.isArray(pairedAssembly.parts)) {
        pairedAssembly.parts.forEach((pt, pIdx) => {
            if (pIdx !== pairedPartIndex && pt && pt.defaultVisible === false) {
                hiddenCompanionParts.add(pIdx);
            }
        });
    }
    const companionOpacityModes = new Map();

    // In-memory animation model: frames x sections of row-major 3x4 matrices, plus editable section names.
    let renderer = null;
    let frames = _vxlvHwsFramesFromFlat(hvaInfo.matrices, hvaInfo.numFrames, sectionCount);
    let baselineFrames = _vxlvHwsCloneFrames(frames);
    let frameLinks = frames.map(() => null);
    let sectionNames = sections.map((s) => String(s.name || ''));
    let baselineSectionNames = sectionNames.slice();
    const getSectionTranslationScale = (secIdx) => {
        if (renderer && typeof renderer.getSectionPivotWorld === 'function') {
            const info = renderer.getSectionPivotWorld(secIdx, [0, 0, 0], pairedPartIndex);
            if (info && Number.isFinite(info.translationScale) && Math.abs(info.translationScale) > 1e-6) {
                return info.translationScale;
            }
        }
        return 1.0;
    };
    const worldToSectionHvaAnchor = (worldPt, secIdx) => {
        if (!Array.isArray(worldPt) || worldPt.length < 3) return null;
        const sc = getSectionTranslationScale(secIdx);
        return [worldPt[0] / sc, worldPt[1] / sc, worldPt[2] / sc];
    };
    const cloneFrameLinks = (arr) => arr.map((l) => (l ? {
        all: !!l.all,
        secs: Array.isArray(l.secs) ? l.secs.slice() : null,
        anchorWorld: Array.isArray(l.anchorWorld) ? l.anchorWorld.slice(0, 3) : null
    } : null));
    const isFrameDynamic = (idx) => Boolean(frameLinks[idx]);
    const recomputeDynamicFrames = () => {
        while (frameLinks.length < frames.length) frameLinks.push(null);
        if (frameLinks.length > frames.length) frameLinks.length = frames.length;
        let i = 0;
        while (i < frames.length) {
            if (!frameLinks[i]) { i++; continue; }
            const runStart = i;
            while (i < frames.length && frameLinks[i]) i++;
            const runEnd = i - 1;
            const a = runStart - 1;
            const b = runEnd + 1;
            if (a < 0 || b >= frames.length || !frames[a] || !frames[b]) {
                for (let f = runStart; f <= runEnd; f++) frameLinks[f] = null;
                continue;
            }
            const span = b - a;
            for (let f = runStart; f <= runEnd; f++) {
                const lnk = frameLinks[f];
                const u = (f - a) / span;
                const secSet = (!lnk.all && Array.isArray(lnk.secs)) ? new Set(lnk.secs) : null;
                frames[f] = frames[a].map((mA, s) => {
                    const mB = frames[b][s] || mA;
                    if (lnk.all || (secSet && secSet.has(s))) {
                        const ancHva = lnk.anchorWorld ? worldToSectionHvaAnchor(lnk.anchorWorld, s) : null;
                        return ancHva ? _vxlvHwsInterpAroundAnchor(mA, mB, u, ancHva) : vxlInterpMatrix3x4(mA, mB, u);
                    }
                    return _vxlvHwsCloneMatrix(mA);
                });
            }
        }
    };
    let numFrames = frames.length;
    let currentFrame = 0;
    let currentFrameFloat = 0;
    let selSec = 0;
    let applyAll = false;
    let posStep = 1;
    let rotStep = 5;
    let anchorPinned = false;
    let anchorWorld = null;
    let anchorPickMeta = null;
    let pickingPin = false;
    let pinHover = null;
    let pinPickPress = null;
    let pinPickRaf = null;
    let pendingPinPick = null;
    const getActiveAnchorHva = (secIdx = selSec) => (
        anchorPinned && anchorWorld ? worldToSectionHvaAnchor(anchorWorld, secIdx) : null
    );
    let poseClip = null;
    let frameClip = null;
    const hiddenSecs = new Set();

    let undoStack = [];
    let redoStack = [];
    let savedUndoDepth = 0;
    let dirty = false;
    let saving = false;
    let mutationRev = 0;
    let lastEditKey = '';
    let lastEditAt = 0;

    let isPlaying = false;
    let hvaTurretSpinDegPerSec = 0;
    let rafId = null;
    let lastMs = 0;
    let isScrubbingSlider = false;
    let shownFrame = -1;
    let pillCount = -1;

    const fpsOptionsHtml = SHP_FPS_PRESETS.map((f) => (
        `<option value="${f}"${Number(prefs.fps) === f ? ' selected' : ''}>${f} FPS</option>`
    )).join('');
    const posStepHtml = _VXLV_HWS_POS_STEPS.map((v) => `<option value="${v}"${v === posStep ? ' selected' : ''}>${v}</option>`).join('');
    const rotStepHtml = _VXLV_HWS_ROT_STEPS.map((v) => `<option value="${v}"${v === rotStep ? ' selected' : ''}>${v}°</option>`).join('');
    const bgOptionsHtml = VXL_BG_MODES.map((m) => (
        `<option value="${m}"${prefs.bgMode === m ? ' selected' : ''}>${escapeHtml(_vxlvHwsBgLabel(m))}</option>`
    )).join('');
    const gridOptionsHtml = [
        ['off', t('vxl_ws_grid_off')],
        ['ts', t('vxl_ws_grid_ts')],
        ['ra2', t('vxl_ws_grid_ra2')]
    ].map(([v, label]) => `<option value="${v}"${prefs.isoGrid === v ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');

    const axisRowsHtml = (kind) => _VXLV_HWS_AXIS_LABELS.map((lbl, i) => {
        if (kind === 'pos') {
            return `
                <div class="hva-ws-axis-row">
                    <span>${lbl}</span>
                    <input type="text" inputmode="decimal" class="hva-ws-num" data-hvaws-pos="${i}" autocomplete="off" spellcheck="false">
                    <span class="hva-ws-sec-actions">
                        <button type="button" class="hva-ws-nudge-btn" data-hvaws-pos-nudge="${i}:-1">−</button>
                        <button type="button" class="hva-ws-nudge-btn" data-hvaws-pos-nudge="${i}:1">+</button>
                        <button type="button" class="hva-ws-nudge-btn" data-hvaws-pos-zero="${i}">0</button>
                    </span>
                </div>`;
        }
        if (kind === 'rot') {
            return `
                <div class="hva-ws-rot-row">
                    <span>${lbl}</span>
                    <span class="hva-ws-sec-actions" style="flex-wrap:nowrap;min-width:0;">
                        <input type="range" class="vxl-frame-slider" data-hvaws-rot-range="${i}" min="-180" max="180" step="1" value="0" style="flex:1 1 auto;min-width:0;">
                        <input type="text" inputmode="decimal" class="hva-ws-num" data-hvaws-rot="${i}" autocomplete="off" spellcheck="false" style="width:58px;flex:0 0 58px;">
                    </span>
                    <span class="hva-ws-sec-actions" style="flex-wrap:nowrap;">
                        <button type="button" class="hva-ws-nudge-btn" data-hvaws-rot-nudge="${i}:-1">−</button>
                        <button type="button" class="hva-ws-nudge-btn" data-hvaws-rot-nudge="${i}:1">+</button>
                        <button type="button" class="hva-ws-nudge-btn" data-hvaws-rot-zero="${i}">0</button>
                    </span>
                </div>`;
        }
        if (kind === 'pivot') {
            return `
                <div class="hva-ws-axis-row">
                    <span>${lbl}</span>
                    <input type="text" inputmode="decimal" class="hva-ws-num" data-hvaws-pivot="${i}" value="0" autocomplete="off" spellcheck="false">
                    <span></span>
                </div>`;
        }
        return `
            <div class="hva-ws-axis-row">
                <span>${lbl}</span>
                <input type="text" inputmode="decimal" class="hva-ws-num" data-hvaws-scl="${i}" autocomplete="off" spellcheck="false">
                <span></span>
            </div>`;
    }).join('');

    const matrixCellsHtml = Array.from({ length: 12 }, (_, i) => (
        `<input type="text" inputmode="decimal" class="hva-ws-num" data-hvaws-cell="${i}" autocomplete="off" spellcheck="false">`
    )).join('');

    const initialShowAxes = !isPaired || !!prefs.showAxes;
    let hvaShowAxes = initialShowAxes;

    mountEl.innerHTML = `
        <div class="hva-ws" data-hvaws-root tabindex="-1">
            <div class="hva-ws-topbar">
                <span class="hva-viewer-badge hva-viewer-badge-primary">HVA</span>
                <span class="hva-viewer-badge" data-hvaws-badge-frames></span>
                <span class="hva-viewer-badge">${escapeHtml(t('vxl_badge_sections', { count: sectionCount }))}</span>
                <span class="hva-bind-name">${hvaInfo.pairedVxlName
                    ? `${ICONS.cube} ${escapeHtml(hvaInfo.pairedVxlName)}${hvaInfo.pairedVxlOrigin ? ` (${escapeHtml(hvaInfo.pairedVxlOrigin)})` : ''}`
                    : `${ICONS.bone} ${escapeHtml(t('hva_bone_axes_mode'))}`}</span>
                <button type="button" class="vxl-chip-btn" data-hvaws-bind>${escapeHtml(t('hva_btn_bind_vxl'))}</button>
                ${overrideVxlTarget ? `<button type="button" class="vxl-chip-btn" data-hvaws-unbind>${escapeHtml(t('hva_btn_reset_bind'))}</button>` : ''}
                <span class="hva-ws-spacer"></span>
                <span class="vxl-seg-group" role="group" aria-label="${escapeHtml(t('vxl_ws_camera'))}">
                    <button type="button" class="vxl-seg-btn" data-hvaws-cam="game" data-tooltip="${escapeHtml(t('tt_vxl_cam_game'))}">${escapeHtml(t('vxl_cam_game'))}</button>
                    <button type="button" class="vxl-seg-btn" data-hvaws-cam="top" data-tooltip="${escapeHtml(t('tt_vxl_cam_top'))}">${escapeHtml(t('vxl_cam_top'))}</button>
                    <button type="button" class="vxl-seg-btn" data-hvaws-cam="front" data-tooltip="${escapeHtml(t('tt_vxl_cam_front'))}">${escapeHtml(t('vxl_cam_front'))}</button>
                    <button type="button" class="vxl-seg-btn" data-hvaws-cam="side" data-tooltip="${escapeHtml(t('tt_vxl_cam_side'))}">${escapeHtml(t('vxl_cam_side'))}</button>
                </span>
                <button type="button" class="media-btn${initialShowAxes ? ' btn-accent' : ''}" data-hvaws-axes data-tooltip="${escapeHtml(t('tt_vxl_axes'))}">${ICONS.move}<span>${escapeHtml(t('hva_ws_gizmo_axes'))}</span></button>
                <label class="vxl-ws-grid-sel">
                    <span>${escapeHtml(t('vxl_ws_grid_label'))}</span>
                    <select class="vxl-select" data-hvaws-grid aria-label="${escapeHtml(t('vxl_ws_grid_label'))}">${gridOptionsHtml}</select>
                </label>
                <label class="vxl-ws-grid-sel">
                    <span>${escapeHtml(t('vxl_ws_background'))}</span>
                    <select class="vxl-select" data-hvaws-bg>${bgOptionsHtml}</select>
                </label>
                <button type="button" class="media-btn" data-hvaws-tools>${ICONS.edit}<span>${escapeHtml(t('hva_ws_tools'))} ▾</span></button>
            </div>

            <div class="hva-ws-body">
                <div class="hva-ws-sections">
                    <div class="hva-ws-group-hdr"><span>${escapeHtml(t('hva_ws_sections'))}</span></div>
                    <div class="hva-ws-sec-list" data-hvaws-sec-list></div>
                    <div class="hva-ws-sec-actions">
                        <button type="button" class="vxl-chip-btn" data-hvaws-act="copy-pose">${escapeHtml(t('hva_ws_copy_pose'))}</button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-act="paste-pose">${escapeHtml(t('hva_ws_paste_pose'))}</button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-act="reset-pose">${escapeHtml(t('hva_ws_reset_pose'))}</button>
                        ${(isPaired && hvaInfo.pairedVxlTarget && !isBagLocation(pane.location)) ? `<button type="button" class="vxl-chip-btn" data-hvaws-sync-names>${escapeHtml(t('vxl_sync_names'))}</button>` : ''}
                    </div>
                    ${(isPaired && pairedAssembly.parts.length > 1) ? `
                        <div class="hva-ws-group-hdr" style="margin-top:6px;"><span>${escapeHtml(t('hva_ws_companions'))}</span></div>
                        <div class="hva-ws-comp-list" data-hvaws-comp-list>
                            ${pairedAssembly.parts.map((pt, pIdx) => {
                                if (pIdx === pairedPartIndex || !pairedMeshes[pIdx]) return '';
                                const vis = pt.defaultVisible !== false;
                                const roleText = pt.role || 'part';
                                return `
                                    <div class="hva-ws-comp-item">
                                        <label class="hva-ws-comp-toggle" title="${escapeHtml(`${pt.name} (${roleText})`)}">
                                            <input type="checkbox" data-hvaws-comp-chk="${pIdx}"${vis ? ' checked' : ''}>
                                            <span class="hva-ws-comp-name">${escapeHtml(pt.name)}</span>
                                        </label>
                                        <select class="vxl-select hva-ws-comp-mode" data-hvaws-comp-mode="${pIdx}" aria-label="${escapeHtml(pt.name)}"${vis ? '' : ' disabled'}>
                                            <option value="opaque" selected>${escapeHtml(t('hva_ws_ref_opaque'))}</option>
                                            <option value="half">${escapeHtml(t('hva_ws_ref_half'))}</option>
                                            <option value="pulse">${escapeHtml(t('hva_ws_ref_pulse'))}</option>
                                        </select>
                                    </div>
                                `;
                            }).join('')}
                        </div>
                    ` : ''}
                    ${hvaHasTurretOrBarrel ? `
                        <div class="hva-ws-group-hdr" style="margin-top:6px;"><span>${escapeHtml(t('vxl_turret_offset'))}</span></div>
                        <div class="vxl-tur-offset-box hva-tur-offset-box">
                            <div class="vxl-tur-offset-row">
                                <input type="number" class="vxl-tur-offset-inp" data-hvaws-tur-offset min="-2048" max="2048" step="1" value="0" data-tooltip="${escapeHtml(t('tt_vxl_turret_offset'))}">
                                <span class="vxl-tur-offset-unit">${escapeHtml(t('vxl_turret_offset_unit'))}</span>
                                <button type="button" class="hva-ws-nudge-btn" data-hvaws-tur-offset-zero data-tooltip="${escapeHtml(t('vxl_ws_resize_reset'))}">0</button>
                            </div>
                            <div class="vxl-tur-offset-row">
                                <button type="button" class="vxl-chip-btn" data-hvaws-tur-offset-read data-tooltip="${escapeHtml(t('tt_vxl_turret_offset_read'))}">${escapeHtml(t('vxl_turret_offset_read'))}</button>
                                <label class="vxl-tur-offset-auto" data-tooltip="${escapeHtml(t('tt_vxl_turret_offset_auto'))}">
                                    <input type="checkbox" data-hvaws-tur-offset-auto${hvaSecToolsPrefs.autoReadTurretOffset ? ' checked' : ''}>
                                    <span>${escapeHtml(t('vxl_turret_offset_auto'))}</span>
                                </label>
                            </div>
                            <div class="vxl-tur-offset-src" data-hvaws-tur-offset-src hidden></div>
                            <div class="vxl-tur-offset-row">
                                <span class="vxl-tur-offset-lbl" data-tooltip="${escapeHtml(t('tt_vxl_turret_spin'))}">${escapeHtml(t('vxl_turret_spin'))}</span>
                                <input type="number" class="vxl-tur-offset-inp" data-hvaws-tur-spin min="-360" max="360" step="5" value="0" data-tooltip="${escapeHtml(t('tt_vxl_turret_spin'))}">
                                <span class="vxl-tur-offset-unit">${escapeHtml(t('vxl_turret_spin_unit'))}</span>
                                <button type="button" class="hva-ws-nudge-btn" data-hvaws-tur-spin-zero data-tooltip="${escapeHtml(t('tt_vxl_turret_spin_stop'))}">0</button>
                            </div>
                        </div>
                    ` : ''}
                    ${Array.isArray(hvaInfo.diagnostics) && hvaInfo.diagnostics.length > 0 ? _vxlvRenderDiagnosticsHtml(hvaInfo.diagnostics, false) : ''}
                </div>

                <div class="hva-ws-center">
                    <div class="vxl-stage hva-stage hva-ws-stage bg-${escapeHtml(prefs.bgMode)}" data-hvaws-stage>
                        <canvas class="vxl-stage-canvas" data-hvaws-canvas></canvas>
                        <canvas class="hva-gizmo-canvas" data-hvaws-gizmo aria-hidden="true"></canvas>
                        <div class="vxl-stage-hud">
                            <span class="vxl-stage-corner-badge">${isPaired ? 'VXL+HVA' : escapeHtml(t('hva_badge_bones'))}</span>
                        </div>
                        <div class="hva-ws-gizmo-bar vxl-seg-group" role="group">
                            <button type="button" class="vxl-seg-btn" data-hvaws-gizmo-mode="orbit" data-tooltip="${escapeHtml(t('tt_hva_ws_gizmo_orbit'))}">${escapeHtml(t('hva_ws_gizmo_orbit'))}</button>
                            <button type="button" class="vxl-seg-btn" data-hvaws-gizmo-mode="move" data-tooltip="${escapeHtml(t('tt_hva_ws_gizmo_move'))}">${escapeHtml(t('hva_ws_gizmo_move'))}</button>
                            <button type="button" class="vxl-seg-btn" data-hvaws-gizmo-mode="rotate" data-tooltip="${escapeHtml(t('tt_hva_ws_gizmo_rotate'))}">${escapeHtml(t('hva_ws_gizmo_rotate'))}</button>
                            <span class="hva-ws-gizmo-sep" aria-hidden="true"></span>
                            <button type="button" class="vxl-seg-btn hva-ws-pin-btn" data-hvaws-pin-pick data-tooltip="${escapeHtml(t('tt_hva_ws_pin_pick'))}"${isPaired ? '' : ' disabled'}>${ICONS.pin}<span>${escapeHtml(t('hva_ws_pin_btn'))}</span></button>
                            <button type="button" class="vxl-seg-btn hva-ws-pin-clear-btn" data-hvaws-pin-clear data-tooltip="${escapeHtml(t('tt_hva_ws_pin_clear'))}" hidden>${ICONS.close}</button>
                        </div>
                        <div class="hva-gizmo-badge" data-hvaws-gizmo-badge hidden></div>
                        <div class="vxl-stage-zoom-btns">
                            <button type="button" class="vxl-stage-zoom-btn" data-hvaws-zout aria-label="Zoom out">−</button>
                            <button type="button" class="vxl-stage-zoom-btn" data-hvaws-zin aria-label="Zoom in">+</button>
                        </div>
                        <span class="vxl-stage-hint" data-hvaws-stage-hint>${escapeHtml(t('vxl_stage_hint'))}</span>
                    </div>

                    <div class="hva-ws-transport">
                        <button type="button" class="audio-play-btn" data-hvaws-play aria-label="${escapeHtml(t('av_btn_play'))}">${ICONS.play}</button>
                        <button type="button" class="audio-toggle-btn" data-hvaws-stop aria-label="${escapeHtml(t('av_btn_stop'))}">${ICONS.stop}</button>
                        <button type="button" class="audio-toggle-btn" data-hvaws-prev aria-label="${escapeHtml(t('shp_btn_prev'))}">${ICONS.stepBack}</button>
                        <button type="button" class="audio-toggle-btn" data-hvaws-next aria-label="${escapeHtml(t('shp_btn_next'))}">${ICONS.stepForward}</button>
                        <button type="button" class="audio-toggle-btn${prefs.loop ? ' active' : ''}" data-hvaws-loop aria-label="${escapeHtml(t('av_btn_loop'))}">${ICONS.repeat}</button>
                        <select class="vxl-fps-select" data-hvaws-fps>${fpsOptionsHtml}</select>
                        <button type="button" class="vxl-toggle-pill${prefs.interpolateHva ? ' active' : ''}" data-hvaws-slerp>SLERP</button>
                        <input type="range" class="vxl-frame-slider" data-hvaws-slider min="0" max="0" step="1" value="0" style="flex:1 1 80px;min-width:60px;">
                        <span class="hva-ws-counter" data-hvaws-counter></span>
                    </div>

                    <div class="hva-ws-frame-bar">
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="insert">${ICONS.plus}<span>${escapeHtml(t('hva_ws_insert_frame'))}</span></button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="duplicate">${ICONS.duplicate}<span>${escapeHtml(t('hva_ws_duplicate_frame'))}</span></button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="delete">${ICONS.trash}<span>${escapeHtml(t('hva_ws_delete_frame'))}</span></button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="move-prev">${ICONS.stepBack}<span>${escapeHtml(t('hva_ws_move_frame_prev'))}</span></button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="move-next">${ICONS.stepForward}<span>${escapeHtml(t('hva_ws_move_frame_next'))}</span></button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="copy">${ICONS.copy}<span>${escapeHtml(t('hva_ws_copy_frame'))}</span></button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="paste">${escapeHtml(t('hva_ws_paste_frame'))}</button>
                        <button type="button" class="vxl-chip-btn" data-hvaws-frame-act="interpolate">${escapeHtml(t('hva_ws_interpolate'))}</button>
                    </div>

                    <div class="hva-ws-timeline" data-hvaws-timeline></div>
                </div>

                <div class="hva-ws-inspector">
                    <div class="vxl-ws-tabs">
                        <button type="button" class="vxl-ws-tab is-active" data-hvaws-tab="transform">${escapeHtml(t('hva_ws_tab_transform'))}</button>
                        <button type="button" class="vxl-ws-tab" data-hvaws-tab="matrix">${escapeHtml(t('hva_ws_tab_matrix'))}</button>
                    </div>

                    <div class="vxl-ws-pane" data-hvaws-pane="transform">
                        <div class="hva-ws-group">
                            <div class="hva-ws-group-hdr">
                                <span>${escapeHtml(t('hva_ws_position'))}</span>
                                <label class="vxl-ws-grid-sel"><span>${escapeHtml(t('hva_ws_step'))}</span><select class="vxl-select" data-hvaws-pos-step>${posStepHtml}</select></label>
                            </div>
                            ${axisRowsHtml('pos')}
                        </div>
                        <div class="hva-ws-group">
                            <div class="hva-ws-group-hdr">
                                <span>${escapeHtml(t('hva_ws_rotation'))}</span>
                                <label class="vxl-ws-grid-sel"><span>${escapeHtml(t('hva_ws_step'))}</span><select class="vxl-select" data-hvaws-rot-step>${rotStepHtml}</select></label>
                            </div>
                            ${axisRowsHtml('rot')}
                        </div>
                        <div class="hva-ws-group hva-ws-anchor-group" data-hvaws-anchor-group>
                            <div class="hva-ws-group-hdr is-collapsible" data-hvaws-collapse="pivot">
                                <span class="hva-ws-anchor-title">
                                    ${ICONS.pin}
                                    <span>${escapeHtml(t('hva_ws_pivot'))}</span>
                                    <span class="hva-ws-anchor-badge" data-hvaws-pin-badge hidden>${escapeHtml(t('hva_ws_pin_active'))}</span>
                                </span>
                                <span data-hvaws-collapse-mark>▸</span>
                            </div>
                            <div class="hva-ws-anchor-bar">
                                <button type="button" class="vxl-chip-btn hva-ws-pin-chip" data-hvaws-pin-pick-panel data-tooltip="${escapeHtml(t('tt_hva_ws_pin_pick'))}"${isPaired ? '' : ' disabled'}>${ICONS.pin}<span>${escapeHtml(t('hva_ws_pin_pick_model'))}</span></button>
                                <button type="button" class="vxl-chip-btn" data-hvaws-pin-origin data-tooltip="${escapeHtml(t('tt_hva_ws_pin_origin'))}">${ICONS.center}<span>${escapeHtml(t('hva_ws_pin_origin'))}</span></button>
                                <button type="button" class="vxl-chip-btn hva-ws-pin-unpin" data-hvaws-pin-clear-panel data-tooltip="${escapeHtml(t('tt_hva_ws_pin_clear'))}" hidden>${ICONS.close}<span>${escapeHtml(t('hva_ws_pin_unpin'))}</span></button>
                            </div>
                            <div class="hva-ws-anchor-meta" data-hvaws-pin-meta hidden></div>
                            <div data-hvaws-collapse-body="pivot" hidden>${axisRowsHtml('pivot')}</div>
                        </div>
                        <div class="hva-ws-group">
                            <div class="hva-ws-group-hdr is-collapsible" data-hvaws-collapse="scale"><span>${escapeHtml(t('hva_ws_scale'))}</span><span data-hvaws-collapse-mark>▸</span></div>
                            <div data-hvaws-collapse-body="scale" hidden>
                                ${axisRowsHtml('scale')}
                                <div class="hva-ws-sec-actions">
                                    <button type="button" class="vxl-chip-btn" data-hvaws-act="reset-scale">${escapeHtml(t('hva_ws_reset_scale'))}</button>
                                </div>
                            </div>
                        </div>
                        <label class="hva-ws-sec-actions" style="cursor:pointer;">
                            <input type="checkbox" data-hvaws-all>
                            <span>${escapeHtml(t('hva_ws_apply_all_frames'))}</span>
                        </label>
                    </div>

                    <div class="vxl-ws-pane" data-hvaws-pane="matrix" hidden>
                        <div class="hva-ws-group">
                            <div class="hva-ws-matrix-grid">${matrixCellsHtml}</div>
                            <div class="hva-ws-sec-actions">
                                <button type="button" class="vxl-chip-btn" data-hvaws-act="copy-matrix">${escapeHtml(t('hva_btn_copy_mat'))}</button>
                                <button type="button" class="vxl-chip-btn" data-hvaws-act="copy-tsv">TSV</button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="hva-ws-footer">
                <button type="button" class="media-btn" data-hvaws-undo>${ICONS.undo}<span>${escapeHtml(t('av_btn_undo'))}</span></button>
                <button type="button" class="media-btn" data-hvaws-redo>${ICONS.redo}<span>${escapeHtml(t('av_btn_redo'))}</span></button>
                <button type="button" class="media-btn" data-hvaws-revert>${escapeHtml(t('hva_ws_revert'))}</button>
                <span class="hva-ws-spacer"></span>
                <span class="hva-ws-dirty-dot" data-hvaws-dirty-dot hidden></span>
                <span class="hva-ws-counter" data-hvaws-dirty-text hidden>${escapeHtml(t('hva_ws_unsaved'))}</span>
                <button type="button" class="media-btn btn-accent" data-hvaws-save>${ICONS.save}<span>${escapeHtml(t('hva_ws_save'))}</span></button>
            </div>
        </div>
    `;

    const q = (sel) => mountEl.querySelector(sel);
    const rootEl = q('[data-hvaws-root]');
    const stageEl = q('[data-hvaws-stage]');
    const canvasEl = q('[data-hvaws-canvas]');
    const playBtn = q('[data-hvaws-play]');
    const loopBtn = q('[data-hvaws-loop]');
    const fpsSel = q('[data-hvaws-fps]');
    const slerpBtn = q('[data-hvaws-slerp]');
    const sliderEl = q('[data-hvaws-slider]');
    const counterEl = q('[data-hvaws-counter]');
    const framesBadgeEl = q('[data-hvaws-badge-frames]');
    const secListEl = q('[data-hvaws-sec-list]');
    const timelineEl = q('[data-hvaws-timeline]');
    const inspectorEl = q('.hva-ws-inspector');
    const undoBtn = q('[data-hvaws-undo]');
    const redoBtn = q('[data-hvaws-redo]');
    const revertBtn = q('[data-hvaws-revert]');
    const saveBtn = q('[data-hvaws-save]');
    const dirtyDotEl = q('[data-hvaws-dirty-dot]');
    const dirtyTextEl = q('[data-hvaws-dirty-text]');
    const toolsBtn = q('[data-hvaws-tools]');

    let rebindStageCanvas = null;

    const hydrateRenderer = (targetRenderer, applyEdits = false) => {
        if (isPaired) {
            targetRenderer.setNormalTables(normalTables);
            targetRenderer.setPalette(vxlApplyRemapToPalette(palColors, _vxlvGetRemapRgb(prefs.remapId)), true);
            if (parsedVpl) targetRenderer.setVpl(parsedVpl, true);
            targetRenderer.setAssembly(pairedAssembly);
            const loadedIdxs = pairedMeshes.map((m, i) => (m ? i : -1)).filter((i) => i >= 0);
            loadedIdxs.forEach((idx, pos) => {
                targetRenderer.setPartMesh(idx, pairedMeshes[idx], pos < loadedIdxs.length - 1);
            });
            hiddenCompanionParts.forEach((pIdx) => targetRenderer.setPartVisible(pIdx, false));
            if (typeof targetRenderer.setPartOpacityMode === 'function') {
                companionOpacityModes.forEach((mode, pIdx) => targetRenderer.setPartOpacityMode(pIdx, mode, true));
            }
        } else {
            targetRenderer.setOrphanHvaBones(hvaInfo, true);
        }
        hiddenSecs.forEach((idx) => applySectionVisibility(targetRenderer, idx, false));
        if (applyEdits) pushFramesToRenderer(targetRenderer);
        if (typeof targetRenderer.setAfterRenderCallback === 'function') {
            targetRenderer.setAfterRenderCallback(() => drawViewportGizmo());
        }
    };

    const gizmoCanvasEl = q('[data-hvaws-gizmo]');
    const gizmoBarEl = q('.hva-ws-gizmo-bar');
    const gizmoBadgeEl = q('[data-hvaws-gizmo-badge]');
    const stageHintEl = q('[data-hvaws-stage-hint]');
    const pinPickBarBtn = q('[data-hvaws-pin-pick]');
    const pinClearBarBtn = q('[data-hvaws-pin-clear]');
    const pinPickPanelBtn = q('[data-hvaws-pin-pick-panel]');
    const pinOriginBtn = q('[data-hvaws-pin-origin]');
    const pinClearPanelBtn = q('[data-hvaws-pin-clear-panel]');
    const pinBadgeEl = q('[data-hvaws-pin-badge]');
    const pinMetaEl = q('[data-hvaws-pin-meta]');
    const anchorGroupEl = q('[data-hvaws-anchor-group]');
    const isReadOnlyArchive = Boolean(pane && pane.location && pane.location.kind === 'bag');
    let gizmoMode = (!isReadOnlyArchive && sectionCount > 0) ? 'move' : 'orbit';
    let gizmoHover = null;
    let gizmoDrag = null;
    const _gizmoAxisDefs = [
        { axis: 0, label: 'X', dir: [1, 0, 0], t1: [0, 1, 0], t2: [0, 0, 1], color: '#ff4d5e' },
        { axis: 1, label: 'Y', dir: [0, 1, 0], t1: [0, 0, 1], t2: [1, 0, 0], color: '#34f57a' },
        { axis: 2, label: 'Z', dir: [0, 0, 1], t1: [1, 0, 0], t2: [0, 1, 0], color: '#38d9ff' }
    ];
    const _gizmoAxisRot3 = (axis, rad) => {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        if (axis === 0) return [1, 0, 0, 0, c, -s, 0, s, c];
        if (axis === 1) return [c, 0, s, 0, 1, 0, -s, 0, c];
        return [c, -s, 0, s, c, 0, 0, 0, 1];
    };
    const _gizmoDistSeg = (px, py, x1, y1, x2, y2) => {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const lenSq = dx * dx + dy * dy;
        if (lenSq < 1e-4) return Math.hypot(px - x1, py - y1);
        const u = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
        return Math.hypot(px - (x1 + u * dx), py - (y1 + u * dy));
    };
    const computeGizmoGeom = () => {
        if (!renderer || isStale() || gizmoMode === 'orbit' || isReadOnlyArchive || sectionCount <= 0 || isFrameDynamic(currentFrame)) return null;
        if (typeof renderer.getCameraBasis !== 'function') return null;
        const pivInfo = (typeof renderer.getSectionPivotWorld === 'function'
            ? renderer.getSectionPivotWorld(selSec, [0, 0, 0], pairedPartIndex)
            : null) || { origin: [0, 0, 0], translationScale: 1.0, visible: true };
        const basis = renderer.getCameraBasis();
        if (!basis || basis.width < 24 || basis.height < 24) return null;
        const minDim = Math.min(basis.width, basis.height);
        const widgetR = Math.max(24, Math.min(50, Math.floor(minDim * 0.22)));
        const pad = Math.max(6, Math.min(12, Math.floor(widgetR * 0.22)));
        const cx = Math.max(widgetR + pad, basis.width - widgetR - pad);
        let cy = widgetR + pad;
        if (gizmoBarEl && stageEl && gizmoBarEl.offsetWidth > 0) {
            const stageRect = stageEl.getBoundingClientRect();
            const barRect = gizmoBarEl.getBoundingClientRect();
            const barRight = barRect.right - stageRect.left;
            const barBottom = barRect.bottom - stageRect.top;
            if (barRight > 0 && cx - widgetR - 6 < barRight) {
                cy = Math.max(cy, barBottom + widgetR + 6);
            }
        }
        const bottomReserve = Math.min(36, Math.max(pad, Math.floor(basis.height * 0.16)));
        cy = Math.min(Math.max(widgetR + pad, basis.height - widgetR - bottomReserve), cy);
        const origin = { x: cx, y: cy, depth: 0 };
        const right = basis.right;
        const up = basis.up;
        const fwd = basis.viewDir;
        const projDir = (v, rPx) => ({
            x: cx + (v[0] * right[0] + v[1] * right[1] + v[2] * right[2]) * rPx,
            y: cy - (v[0] * up[0] + v[1] * up[1] + v[2] * up[2]) * rPx,
            depth: -(v[0] * fwd[0] + v[1] * fwd[1] + v[2] * fwd[2])
        });
        const worldPerPx = (basis.halfH * 2) / Math.max(1, basis.height);
        const arrowPx = Math.round(widgetR * 0.68);
        const ringPx = Math.round(widgetR * 0.72);
        const arrowWorld = arrowPx * worldPerPx;
        const ringWorld = ringPx * worldPerPx;
        const axes = _gizmoAxisDefs.map((def) => {
            const tip = projDir(def.dir, arrowPx);
            const ringPts = [];
            const segs = 48;
            for (let i = 0; i <= segs; i++) {
                const a = (i / segs) * Math.PI * 2;
                const ca = Math.cos(a);
                const sa = Math.sin(a);
                const rx = def.t1[0] * ca + def.t2[0] * sa;
                const ry = def.t1[1] * ca + def.t2[1] * sa;
                const rz = def.t1[2] * ca + def.t2[2] * sa;
                const p = projDir([rx, ry, rz], ringPx);
                const facing = rx * fwd[0] + ry * fwd[1] + rz * fwd[2];
                ringPts.push({ x: p.x, y: p.y, depth: p.depth, facing, angle: a });
            }
            return { ...def, tip, ringPts };
        });
        return { basis, pivInfo, origin, widgetR, arrowPx, ringPx, projDir, worldPerPx, arrowWorld, ringWorld, axes };
    };
    const hitTestGizmo = (lx, ly) => {
        const geom = computeGizmoGeom();
        if (!geom) return null;
        if (gizmoMode === 'move') {
            if (Math.hypot(lx - geom.origin.x, ly - geom.origin.y) <= 11) {
                return { kind: 'plane', axis: -1, geom };
            }
            let best = null;
            let bestDist = 11;
            for (let i = 0; i < geom.axes.length; i++) {
                const a = geom.axes[i];
                const adx = a.tip.x - geom.origin.x;
                const ady = a.tip.y - geom.origin.y;
                const alen = Math.hypot(adx, ady);
                const endX = alen > 4 ? a.tip.x + (adx / alen) * 14 : a.tip.x;
                const endY = alen > 4 ? a.tip.y + (ady / alen) * 14 : a.tip.y;
                const d = _gizmoDistSeg(lx, ly, geom.origin.x, geom.origin.y, endX, endY);
                if (d < bestDist) {
                    bestDist = d;
                    best = { kind: 'move', axis: a.axis, geom };
                }
            }
            return best;
        }
        if (gizmoMode === 'rotate') {
            let best = null;
            let bestScore = 10.5;
            for (let i = 0; i < geom.axes.length; i++) {
                const a = geom.axes[i];
                const pts = a.ringPts;
                for (let j = 0; j < pts.length - 1; j++) {
                    const p0 = pts[j];
                    const p1 = pts[j + 1];
                    const d = _gizmoDistSeg(lx, ly, p0.x, p0.y, p1.x, p1.y);
                    const backPenalty = (p0.facing + p1.facing) < -0.1 ? 3.5 : 0;
                    if (d + backPenalty < bestScore) {
                        bestScore = d + backPenalty;
                        best = { kind: 'rotate', axis: a.axis, geom, hitAngle: p0.angle };
                    }
                }
            }
            return best;
        }
        return null;
    };
    const drawViewportGizmo = () => {
        if (!gizmoCanvasEl || !renderer || isStale()) return;
        const geom = computeGizmoGeom();
        const canProject = typeof renderer.projectWorld === 'function';
        const showAnchor = Boolean(anchorPinned && anchorWorld && canProject);
        const showHover = Boolean(pickingPin && pinHover && pinHover.worldPos && canProject);
        if (!geom && !showAnchor && !showHover) {
            gizmoCanvasEl.hidden = true;
            return;
        }
        const basis = (geom && geom.basis) || (typeof renderer.getCameraBasis === 'function' ? renderer.getCameraBasis() : null);
        if (!basis || basis.width < 12 || basis.height < 12) {
            gizmoCanvasEl.hidden = true;
            return;
        }
        const dpr = basis.dpr || 1;
        const pw = Math.max(1, Math.round(basis.width * dpr));
        const ph = Math.max(1, Math.round(basis.height * dpr));
        gizmoCanvasEl.hidden = false;
        if (gizmoCanvasEl.width !== pw || gizmoCanvasEl.height !== ph) {
            gizmoCanvasEl.width = pw;
            gizmoCanvasEl.height = ph;
        }
        const g = gizmoCanvasEl.getContext('2d');
        if (!g) return;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, basis.width, basis.height);
        g.font = '700 10.5px ui-monospace, SFMono-Regular, Consolas, monospace';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.lineCap = 'round';
        g.lineJoin = 'round';

        const worldPerPx = (basis.halfH * 2) / Math.max(1, basis.height);

        // Layer 1: 3D Rotation Anchor Pin marker (always visible when pinned, even in Orbit or Playback)
        if (showAnchor) {
            const worldPt = typeof renderer.partBaseWorldToWorld === 'function'
                ? renderer.partBaseWorldToWorld(anchorWorld, pairedPartIndex)
                : anchorWorld;
            const sp = renderer.projectWorld(worldPt);
            if (sp && Number.isFinite(sp.x) && Number.isFinite(sp.y)) {
                const rotActive = Boolean(gizmoDrag && gizmoDrag.kind === 'rotate');
                const axisWorldLen = Math.max(0.25, 14 * worldPerPx);
                // Short 3D orientation cross ticks through the pinned voxel
                for (let i = 0; i < _gizmoAxisDefs.length; i++) {
                    const def = _gizmoAxisDefs[i];
                    const pNeg = renderer.projectWorld([
                        worldPt[0] - def.dir[0] * axisWorldLen,
                        worldPt[1] - def.dir[1] * axisWorldLen,
                        worldPt[2] - def.dir[2] * axisWorldLen
                    ]);
                    const pPos = renderer.projectWorld([
                        worldPt[0] + def.dir[0] * axisWorldLen,
                        worldPt[1] + def.dir[1] * axisWorldLen,
                        worldPt[2] + def.dir[2] * axisWorldLen
                    ]);
                    g.strokeStyle = 'rgba(9, 13, 22, 0.72)';
                    g.lineWidth = 3.2;
                    g.beginPath();
                    g.moveTo(pNeg.x, pNeg.y);
                    g.lineTo(pPos.x, pPos.y);
                    g.stroke();
                    g.strokeStyle = def.color;
                    g.globalAlpha = rotActive && gizmoDrag.axis === def.axis ? 0.95 : 0.62;
                    g.lineWidth = rotActive && gizmoDrag.axis === def.axis ? 2.1 : 1.3;
                    g.beginPath();
                    g.moveTo(pNeg.x, pNeg.y);
                    g.lineTo(pPos.x, pPos.y);
                    g.stroke();
                    g.globalAlpha = 1;
                }

                const ringR = rotActive ? 11 : 9.5;
                const col = rotActive ? '#fde047' : '#fbbf24';
                if (rotActive) {
                    g.save();
                    g.setLineDash([4, 3]);
                    g.strokeStyle = 'rgba(253, 224, 71, 0.58)';
                    g.lineWidth = 1.4;
                    g.beginPath();
                    g.arc(sp.x, sp.y, ringR + 8, 0, Math.PI * 2);
                    g.stroke();
                    g.restore();
                }

                // Crosshair ticks (N/S/E/W)
                const tickIn = ringR + 2;
                const tickOut = ringR + 7;
                for (let pass = 0; pass < 2; pass++) {
                    g.strokeStyle = pass === 0 ? 'rgba(9, 13, 22, 0.92)' : col;
                    g.lineWidth = pass === 0 ? 4.2 : 1.9;
                    g.beginPath();
                    g.arc(sp.x, sp.y, ringR, 0, Math.PI * 2);
                    g.moveTo(sp.x - tickOut, sp.y); g.lineTo(sp.x - tickIn, sp.y);
                    g.moveTo(sp.x + tickIn, sp.y); g.lineTo(sp.x + tickOut, sp.y);
                    g.moveTo(sp.x, sp.y - tickOut); g.lineTo(sp.x, sp.y - tickIn);
                    g.moveTo(sp.x, sp.y + tickIn); g.lineTo(sp.x, sp.y + tickOut);
                    g.stroke();
                }

                // Exact voxel center dot
                g.beginPath();
                g.arc(sp.x, sp.y, 4.1, 0, Math.PI * 2);
                g.fillStyle = 'rgba(9, 13, 22, 0.94)';
                g.fill();
                g.beginPath();
                g.arc(sp.x, sp.y, 2.5, 0, Math.PI * 2);
                g.fillStyle = col;
                g.fill();

                // Compact PIN tag offset slightly top-right
                if (sp.x >= -10 && sp.x <= basis.width + 10 && sp.y >= -10 && sp.y <= basis.height + 10) {
                    const tagW = 28;
                    const tagH = 14;
                    const tx = Math.max(4, Math.min(basis.width - tagW - 4, Math.round(sp.x + 12)));
                    const ty = Math.max(4, Math.min(basis.height - tagH - 4, Math.round(sp.y - 24)));
                    g.fillStyle = 'rgba(11, 15, 25, 0.88)';
                    g.strokeStyle = col;
                    g.lineWidth = 1.1;
                    g.beginPath();
                    if (typeof g.roundRect === 'function') g.roundRect(tx, ty, tagW, tagH, 3);
                    else g.rect(tx, ty, tagW, tagH);
                    g.fill();
                    g.stroke();
                    g.font = '700 8.5px ui-monospace, SFMono-Regular, Consolas, monospace';
                    g.fillStyle = col;
                    g.fillText('PIN', tx + tagW * 0.5, ty + tagH * 0.5 + 0.5);
                    g.font = '700 10.5px ui-monospace, SFMono-Regular, Consolas, monospace';
                }
            }
        }

        // Layer 2: Live hover reticle while picking a voxel anchor
        if (showHover) {
            const hp = renderer.projectWorld(pinHover.worldPos);
            if (hp && Number.isFinite(hp.x) && Number.isFinite(hp.y)) {
                g.save();
                g.strokeStyle = 'rgba(9, 13, 22, 0.9)';
                g.lineWidth = 3.8;
                g.beginPath();
                g.arc(hp.x, hp.y, 8, 0, Math.PI * 2);
                g.stroke();
                g.setLineDash([3, 2.5]);
                g.strokeStyle = '#00ffaa';
                g.lineWidth = 1.8;
                g.beginPath();
                g.arc(hp.x, hp.y, 8, 0, Math.PI * 2);
                g.stroke();
                g.setLineDash([]);
                g.beginPath();
                g.arc(hp.x, hp.y, 3.6, 0, Math.PI * 2);
                g.fillStyle = 'rgba(9, 13, 22, 0.92)';
                g.fill();
                g.beginPath();
                g.arc(hp.x, hp.y, 2.2, 0, Math.PI * 2);
                g.fillStyle = '#00ffaa';
                g.fill();
                g.restore();
            }
        }

        if (!geom) return;
        const { origin, axes } = geom;

        const activeKind = gizmoDrag ? gizmoDrag.kind : (gizmoHover ? gizmoHover.kind : null);
        const activeAxis = gizmoDrag ? gizmoDrag.axis : (gizmoHover ? gizmoHover.axis : -2);

        // Corner dial backdrop keeps manipulation handles crisp without covering the center model.
        g.beginPath();
        g.arc(origin.x, origin.y, geom.widgetR + 2, 0, Math.PI * 2);
        g.fillStyle = (activeKind !== null) ? 'rgba(11, 15, 25, 0.84)' : 'rgba(11, 15, 25, 0.68)';
        g.strokeStyle = (activeKind !== null) ? 'rgba(0, 255, 170, 0.52)' : 'rgba(148, 163, 184, 0.32)';
        g.lineWidth = 1.2;
        g.fill();
        g.stroke();

        if (gizmoMode === 'move') {
            const sorted = axes.slice().sort((a, b) => b.tip.depth - a.tip.depth);
            for (let i = 0; i < sorted.length; i++) {
                const a = sorted[i];
                const isHot = activeKind === 'move' && activeAxis === a.axis;
                const col = isHot ? '#fff3a1' : a.color;
                const dx = a.tip.x - origin.x;
                const dy = a.tip.y - origin.y;
                const len = Math.hypot(dx, dy);
                g.strokeStyle = 'rgba(9, 13, 22, 0.92)';
                g.lineWidth = isHot ? 6 : 4.8;
                g.beginPath();
                g.moveTo(origin.x, origin.y);
                g.lineTo(a.tip.x, a.tip.y);
                g.stroke();
                g.strokeStyle = col;
                g.lineWidth = isHot ? 3.8 : 2.8;
                g.beginPath();
                g.moveTo(origin.x, origin.y);
                g.lineTo(a.tip.x, a.tip.y);
                g.stroke();
                if (len > 4) {
                    const ux = dx / len;
                    const uy = dy / len;
                    const hl = 11;
                    const hw = 5.2;
                    const bx = a.tip.x - ux * hl;
                    const by = a.tip.y - uy * hl;
                    g.beginPath();
                    g.moveTo(a.tip.x, a.tip.y);
                    g.lineTo(bx - uy * hw, by + ux * hw);
                    g.lineTo(bx + uy * hw, by - ux * hw);
                    g.closePath();
                    g.strokeStyle = 'rgba(9, 13, 22, 0.95)';
                    g.lineWidth = 2.2;
                    g.stroke();
                    g.fillStyle = col;
                    g.fill();
                    const tipOff = Math.max(8, Math.round(geom.widgetR * 0.22));
                    const pipR = Math.max(6, Math.min(8, Math.round(geom.widgetR * 0.18)));
                    const lx = Math.max(pipR + 2, Math.min(basis.width - pipR - 2, a.tip.x + ux * tipOff));
                    const ly = Math.max(pipR + 2, Math.min(basis.height - pipR - 2, a.tip.y + uy * tipOff));
                    g.fillStyle = 'rgba(10, 14, 24, 0.9)';
                    g.strokeStyle = col;
                    g.lineWidth = 1.2;
                    g.beginPath();
                    g.arc(lx, ly, pipR, 0, Math.PI * 2);
                    g.fill();
                    g.stroke();
                    g.fillStyle = col;
                    g.fillText(a.label, lx, ly + 0.5);
                }
            }
            const planeHot = activeKind === 'plane';
            const r = planeHot ? 8.5 : 7;
            g.beginPath();
            g.moveTo(origin.x, origin.y - r);
            g.lineTo(origin.x + r, origin.y);
            g.lineTo(origin.x, origin.y + r);
            g.lineTo(origin.x - r, origin.y);
            g.closePath();
            g.fillStyle = planeHot ? 'rgba(255, 243, 161, 0.92)' : 'rgba(15, 23, 42, 0.9)';
            g.strokeStyle = planeHot ? '#090d16' : '#00ffaa';
            g.lineWidth = 2;
            g.fill();
            g.stroke();
        } else if (gizmoMode === 'rotate') {
            for (let i = 0; i < axes.length; i++) {
                const a = axes[i];
                const isHot = activeKind === 'rotate' && activeAxis === a.axis;
                const col = isHot ? '#fff3a1' : a.color;
                const pts = a.ringPts;
                // Back hemisphere pass
                g.strokeStyle = col;
                g.globalAlpha = isHot ? 0.5 : 0.24;
                g.lineWidth = isHot ? 2.4 : 1.6;
                for (let j = 0; j < pts.length - 1; j++) {
                    if ((pts[j].facing + pts[j + 1].facing) >= -0.05) continue;
                    g.beginPath();
                    g.moveTo(pts[j].x, pts[j].y);
                    g.lineTo(pts[j + 1].x, pts[j + 1].y);
                    g.stroke();
                }
                g.globalAlpha = 1;
                // Front hemisphere dark casing + inner stroke
                for (let pass = 0; pass < 2; pass++) {
                    g.strokeStyle = pass === 0 ? 'rgba(9, 13, 22, 0.92)' : col;
                    g.lineWidth = pass === 0 ? (isHot ? 5.6 : 4.2) : (isHot ? 3.5 : 2.5);
                    for (let j = 0; j < pts.length - 1; j++) {
                        if ((pts[j].facing + pts[j + 1].facing) < -0.05) continue;
                        g.beginPath();
                        g.moveTo(pts[j].x, pts[j].y);
                        g.lineTo(pts[j + 1].x, pts[j + 1].y);
                        g.stroke();
                    }
                }
                if (gizmoDrag && gizmoDrag.kind === 'rotate' && gizmoDrag.axis === a.axis && Math.abs(gizmoDrag.appliedRad) > 1e-4) {
                    const steps = Math.max(4, Math.min(48, Math.ceil(Math.abs(gizmoDrag.appliedRad) / 0.14)));
                    const a0 = gizmoDrag.startRingAngle || 0;
                    g.beginPath();
                    g.moveTo(origin.x, origin.y);
                    for (let k = 0; k <= steps; k++) {
                        const ang = a0 + (gizmoDrag.appliedRad * k) / steps;
                        const ca = Math.cos(ang);
                        const sa = Math.sin(ang);
                        const sp = geom.projDir([
                            a.t1[0] * ca + a.t2[0] * sa,
                            a.t1[1] * ca + a.t2[1] * sa,
                            a.t1[2] * ca + a.t2[2] * sa
                        ], geom.ringPx);
                        g.lineTo(sp.x, sp.y);
                    }
                    g.closePath();
                    g.fillStyle = a.color;
                    g.globalAlpha = 0.24;
                    g.fill();
                    g.globalAlpha = 1;
                }
                let bestPt = pts[0];
                for (let j = 1; j < pts.length - 1; j++) {
                    if (pts[j].facing > bestPt.facing) bestPt = pts[j];
                }
                g.fillStyle = 'rgba(10, 14, 24, 0.9)';
                g.strokeStyle = col;
                g.lineWidth = 1.2;
                g.beginPath();
                g.arc(bestPt.x, bestPt.y, 7.5, 0, Math.PI * 2);
                g.fill();
                g.stroke();
                g.fillStyle = col;
                g.fillText(a.label, bestPt.x, bestPt.y + 0.5);
            }
            g.beginPath();
            g.arc(origin.x, origin.y, 3.5, 0, Math.PI * 2);
            g.fillStyle = '#090d16';
            g.fill();
            g.beginPath();
            g.arc(origin.x, origin.y, 2.2, 0, Math.PI * 2);
            g.fillStyle = '#00ffaa';
            g.fill();
        }
    };
    const syncStageHint = () => {
        if (!stageHintEl) return;
        if (pickingPin) {
            stageHintEl.textContent = t('hva_ws_pin_pick_hint');
        } else if (isFrameDynamic(currentFrame)) {
            stageHintEl.textContent = t('tt_hva_ws_dynamic_frame');
        } else if (anchorPinned && gizmoMode === 'rotate') {
            stageHintEl.textContent = t('hva_ws_pin_rotate_hint');
        } else {
            stageHintEl.textContent = gizmoMode === 'orbit' ? t('vxl_stage_hint') : t('hva_ws_gizmo_hint');
        }
    };
    const syncAnchorUi = () => {
        const canPick = Boolean(isPaired && !isReadOnlyArchive && sectionCount > 0);
        const canPin = Boolean(!isReadOnlyArchive && sectionCount > 0);
        [pinPickBarBtn, pinPickPanelBtn].forEach((btn) => {
            if (!btn) return;
            btn.disabled = !canPick;
            btn.classList.toggle('is-picking', pickingPin);
            btn.classList.toggle('is-pinned', anchorPinned && !pickingPin);
            btn.classList.toggle('active', pickingPin || anchorPinned);
        });
        [pinClearBarBtn, pinClearPanelBtn].forEach((btn) => {
            if (!btn) return;
            btn.hidden = !anchorPinned;
            btn.disabled = !canPin;
        });
        if (pinOriginBtn) pinOriginBtn.disabled = !canPin;
        if (pinBadgeEl) pinBadgeEl.hidden = !anchorPinned;
        if (anchorGroupEl) anchorGroupEl.classList.toggle('is-pinned', anchorPinned);
        if (pinMetaEl) {
            if (anchorPinned && anchorPickMeta) {
                pinMetaEl.textContent = t('hva_ws_pin_voxel_meta', {
                    sec: anchorPickMeta.secName,
                    x: anchorPickMeta.x,
                    y: anchorPickMeta.y,
                    z: anchorPickMeta.z
                });
                pinMetaEl.hidden = false;
            } else if (anchorPinned) {
                pinMetaEl.textContent = t('hva_ws_pin_custom_meta');
                pinMetaEl.hidden = false;
            } else {
                pinMetaEl.hidden = true;
                pinMetaEl.textContent = '';
            }
        }
        const activeEl = document.activeElement;
        const ancHva = getActiveAnchorHva(selSec);
        for (let i = 0; i < 3; i++) {
            const inp = q(`[data-hvaws-pivot="${i}"]`);
            if (inp && inp !== activeEl) {
                inp.value = ancHva ? _vxlvHwsFmt(ancHva[i], 4) : '0';
            }
        }
        if (stageEl) stageEl.classList.toggle('is-picking-pin', pickingPin);
        syncStageHint();
        drawViewportGizmo();
    };
    const setPickingPin = (next) => {
        const want = Boolean(next) && isPaired && !isReadOnlyArchive && sectionCount > 0;
        if (pickingPin === want) return;
        pickingPin = want;
        pinHover = null;
        pendingPinPick = null;
        if (pinPickRaf !== null) {
            cancelAnimationFrame(pinPickRaf);
            pinPickRaf = null;
        }
        if (pinPickPress) {
            try { stageEl.releasePointerCapture(pinPickPress.pointerId); } catch (_) {}
            pinPickPress = null;
        }
        if (pickingPin) {
            stopPlayback(false);
            gizmoHover = null;
        } else if (!gizmoDrag && gizmoBadgeEl) {
            gizmoBadgeEl.hidden = true;
        }
        if (stageEl) stageEl.style.cursor = '';
        syncAnchorUi();
    };
    const setPinnedAnchor = (baseWorldPt, pickMeta = null) => {
        if (!Array.isArray(baseWorldPt) || baseWorldPt.length < 3) return;
        anchorWorld = [
            Number(baseWorldPt[0]) || 0,
            Number(baseWorldPt[1]) || 0,
            Number(baseWorldPt[2]) || 0
        ];
        anchorPinned = true;
        anchorPickMeta = pickMeta ? { ...pickMeta } : null;
        syncAnchorUi();
    };
    const clearPinnedAnchor = (notify = false) => {
        if (pickingPin) setPickingPin(false);
        if (!anchorPinned && !anchorWorld) return;
        anchorPinned = false;
        anchorWorld = null;
        anchorPickMeta = null;
        syncAnchorUi();
        if (notify) showNotification(t('hva_ws_pin_cleared_toast'), 'info', 2000);
    };
    const syncGizmoModeUi = () => {
        mountEl.querySelectorAll('[data-hvaws-gizmo-mode]').forEach((btn) => {
            const m = btn.getAttribute('data-hvaws-gizmo-mode');
            btn.classList.toggle('active', m === gizmoMode);
            btn.disabled = isReadOnlyArchive && m !== 'orbit';
        });
        if (gizmoMode === 'orbit') {
            gizmoHover = null;
            if (!pickingPin) stageEl.style.cursor = '';
        }
        syncStageHint();
        drawViewportGizmo();
    };
    const setGizmoMode = (next) => {
        if (next !== 'orbit' && next !== 'move' && next !== 'rotate') return;
        if (isReadOnlyArchive && next !== 'orbit') return;
        if (pickingPin) setPickingPin(false);
        gizmoMode = next;
        syncGizmoModeUi();
    };
    const positionGizmoBadge = (lx, ly, text) => {
        if (!gizmoBadgeEl) return;
        gizmoBadgeEl.textContent = text;
        gizmoBadgeEl.hidden = false;
        const sw = stageEl.clientWidth || 300;
        const sh = stageEl.clientHeight || 220;
        const bw = gizmoBadgeEl.offsetWidth || 84;
        const bh = gizmoBadgeEl.offsetHeight || 20;
        gizmoBadgeEl.style.left = `${Math.max(6, Math.min(sw - bw - 6, Math.round(lx + 14)))}px`;
        gizmoBadgeEl.style.top = `${Math.max(6, Math.min(sh - bh - 6, Math.round(ly - 24)))}px`;
    };
    const cancelGizmoDrag = () => {
        if (!gizmoDrag) return;
        const d = gizmoDrag;
        gizmoDrag = null;
        if (gizmoBadgeEl) gizmoBadgeEl.hidden = true;
        stageEl.style.cursor = '';
        try { stageEl.releasePointerCapture(d.pointerId); } catch (_) {}
        restoreSnapshot(d.startSnap);
        afterFramesChanged();
        drawViewportGizmo();
    };

    const applySectionVisibility = (targetRenderer, secIdx, visible) => {
        if (isPaired) {
            const info = sections[secIdx];
            const vxlIdx = info && info.pairedVxlIndex !== null && info.pairedVxlIndex !== undefined
                ? Number(info.pairedVxlIndex)
                : -1;
            if (vxlIdx >= 0) targetRenderer.setSectionVisible(pairedPartIndex, vxlIdx, visible);
        } else {
            targetRenderer.setOrphanBoneVisible(secIdx, visible);
        }
    };

    const pushFramesToRenderer = (targetRenderer) => {
        if (isPaired) targetRenderer.updatePartHvaMatrices(pairedPartIndex, numFrames, frames);
        else targetRenderer.updateOrphanHvaMatrices(numFrames, frames);
    };

    renderer = _vxlvCreateResilientRenderer(canvasEl, {
        ...prefs,
        showAxes: initialShowAxes,
        defaultCellWidthPx: hvaIsTsNormals ? 48 : 60
    }, {
        isStale,
        onFallback: (nextRenderer, nextCanvas) => {
            hydrateRenderer(nextRenderer, dirty || undoStack.length > 0);
            nextRenderer.setState({ frameFloat: currentFrameFloat });
            if (typeof rebindStageCanvas === 'function') {
                rebindStageCanvas(nextCanvas);
            }
            showNotification(t('vxl_webgl_fallback_toast', { name: entry.name || 'HVA' }), 'warning', 4500);
        }
    });
    hydrateRenderer(renderer);

    const clampFrame = (v) => Math.max(0, Math.min(numFrames - 1, v));
    const currentMatrix = () => (frames[currentFrame] && frames[currentFrame][selSec]) || null;

    // ----- Section list ------------------------------------------------------

    const renderSectionList = () => {
        if (!secListEl) return;
        secListEl.innerHTML = sections.map((s, i) => {
            const label = _vxlvHwsPairLabel(s.pairStatus);
            const pairedIdx = s.pairedVxlIndex !== null && s.pairedVxlIndex !== undefined ? Number(s.pairedVxlIndex) : -1;
            const canToggle = isPaired ? pairedIdx >= 0 : true;
            return `
                <div class="hva-ws-sec-item" data-hvaws-sec="${i}">
                    <span class="hva-sec-idx">${i}</span>
                    <span class="hva-sec-dot ${_vxlvHwsPairClass(s.pairStatus)}" data-tooltip="${escapeHtml(label)}"></span>
                    <span class="hva-sec-name" data-hvaws-sec-name="${i}">${escapeHtml(sectionNames[i] || `sec_${i}`)}</span>
                    <span class="hva-sec-anim" data-hvaws-anim="${i}" data-tooltip="${escapeHtml(t('hva_animated'))}" hidden></span>
                    ${isReadOnlyArchive ? '' : `<button type="button" class="hva-sec-rename-btn" data-hvaws-rename="${i}" data-tooltip="${escapeHtml(t('tt_hva_ws_rename_sec'))}">${ICONS.edit}</button>`}
                    <button type="button" class="hva-sec-eye" data-hvaws-eye="${i}"${canToggle ? '' : ' disabled'}>${ICONS.eye}</button>
                </div>
            `;
        }).join('');
        refreshTooltips(secListEl);
        syncSectionRows();
    };

    const syncSectionRows = () => {
        if (!secListEl) return;
        secListEl.querySelectorAll('[data-hvaws-sec]').forEach((row) => {
            const i = Number(row.getAttribute('data-hvaws-sec'));
            row.classList.toggle('is-active', i === selSec);
            row.classList.toggle('is-hidden', hiddenSecs.has(i));
            const nameEl = row.querySelector('[data-hvaws-sec-name]');
            if (nameEl) nameEl.textContent = sectionNames[i] || `sec_${i}`;
            const animEl = row.querySelector('[data-hvaws-anim]');
            if (animEl) animEl.hidden = !_vxlvHwsSectionAnimated(frames, i);
        });
    };

    const beginInlineRename = (idx) => {
        if (isReadOnlyArchive || saving || !secListEl || idx < 0 || idx >= sectionCount) return;
        const row = secListEl.querySelector(`[data-hvaws-sec="${idx}"]`);
        const nameEl = row && row.querySelector('[data-hvaws-sec-name]');
        if (!row || !nameEl) return;
        const prev = sectionNames[idx] || '';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.maxLength = 15;
        inp.className = 'hva-sec-rename-input';
        inp.value = prev;
        inp.setAttribute('autocomplete', 'off');
        inp.setAttribute('spellcheck', 'false');
        let finished = false;
        const finish = (commit) => {
            if (finished) return;
            finished = true;
            if (inp.parentNode === row) row.replaceChild(nameEl, inp);
            if (!commit) {
                nameEl.textContent = sectionNames[idx] || `sec_${idx}`;
                return;
            }
            const next = inp.value.trim();
            if (next === prev) return;
            if (!/^[\x20-\x7E]{1,15}$/.test(next)) {
                showNotification(t('vxl_ws_sec_name_invalid'), 'warning', 3400);
                nameEl.textContent = sectionNames[idx] || `sec_${idx}`;
                return;
            }
            edit('', () => {
                sectionNames[idx] = next;
                if (sections[idx]) sections[idx].name = next;
                return true;
            });
        };
        inp.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        });
        inp.addEventListener('blur', () => finish(true));
        row.replaceChild(inp, nameEl);
        inp.focus();
        inp.select();
    };

    // ----- Timeline & transport ---------------------------------------------

    const renderTimeline = () => {
        if (!timelineEl) return;
        pillCount = numFrames;
        const parts = [];
        for (let i = 0; i < numFrames; i++) {
            parts.push(`<button type="button" class="hva-ws-frame-pill" data-hvaws-frame="${i}">${i + 1}</button>`);
        }
        timelineEl.innerHTML = parts.join('');
        shownFrame = -1;
    };

    const syncTimeline = () => {
        if (!timelineEl) return;
        if (pillCount !== numFrames) renderTimeline();
        const pills = timelineEl.querySelectorAll('[data-hvaws-frame]');
        let activePill = null;
        let tipChanged = false;
        const dynTip = t('tt_hva_ws_dynamic_frame');
        pills.forEach((pill) => {
            const idx = Number(pill.getAttribute('data-hvaws-frame'));
            const on = idx === currentFrame;
            const dyn = isFrameDynamic(idx);
            pill.classList.toggle('is-active', on);
            pill.classList.toggle('is-dynamic', dyn);
            if (dyn && pill.getAttribute('data-tooltip') !== dynTip) {
                pill.setAttribute('data-tooltip', dynTip);
                tipChanged = true;
            } else if (!dyn && pill.hasAttribute('data-tooltip')) {
                pill.removeAttribute('data-tooltip');
                tipChanged = true;
            }
            if (on) activePill = pill;
        });
        if (tipChanged) refreshTooltips(timelineEl);
        if (activePill) {
            const left = activePill.offsetLeft - (timelineEl.clientWidth - activePill.offsetWidth) / 2;
            timelineEl.scrollLeft = Math.max(0, left);
        }
    };

    const syncChrome = () => {
        if (playBtn) {
            playBtn.innerHTML = isPlaying ? ICONS.pause : ICONS.play;
            playBtn.classList.toggle('playing', isPlaying);
            playBtn.disabled = numFrames <= 1;
        }
        if (counterEl) counterEl.textContent = t('hva_ws_frame_counter', { current: currentFrame + 1, total: numFrames });
        if (framesBadgeEl) framesBadgeEl.textContent = t('shp_frames_badge', { count: numFrames });
        if (sliderEl) {
            sliderEl.max = String(Math.max(0, numFrames - 1));
            sliderEl.disabled = numFrames <= 1;
            if (!isScrubbingSlider) sliderEl.value = String(currentFrame);
        }
        if (undoBtn) undoBtn.disabled = saving || undoStack.length === 0;
        if (redoBtn) redoBtn.disabled = saving || redoStack.length === 0;
        if (revertBtn) revertBtn.disabled = saving || !dirty;
        if (saveBtn) saveBtn.disabled = saving || !dirty;
        if (dirtyDotEl) dirtyDotEl.hidden = !dirty;
        if (dirtyTextEl) dirtyTextEl.hidden = !dirty;
        const atMax = numFrames >= _VXLV_HWS_MAX_FRAMES;
        const curDyn = isFrameDynamic(currentFrame);
        mountEl.querySelectorAll('[data-hvaws-frame-act]').forEach((btn) => {
            const act = btn.getAttribute('data-hvaws-frame-act');
            let off = false;
            if (act === 'insert' || act === 'duplicate') off = atMax;
            else if (act === 'delete') off = numFrames <= 1;
            else if (act === 'move-prev') off = currentFrame <= 0 || curDyn || isFrameDynamic(currentFrame - 1);
            else if (act === 'move-next') off = currentFrame >= numFrames - 1 || curDyn || isFrameDynamic(currentFrame + 1);
            else if (act === 'paste') off = curDyn || !frameClip || frameClip.length !== sectionCount;
            else if (act === 'interpolate') off = numFrames < 2 || sectionCount === 0;
            btn.disabled = off;
        });
        const pasteBtn = q('[data-hvaws-act="paste-pose"]');
        if (pasteBtn) pasteBtn.disabled = curDyn || !poseClip || sectionCount === 0;
        const resetPoseBtn = q('[data-hvaws-act="reset-pose"]');
        if (resetPoseBtn) resetPoseBtn.disabled = curDyn || sectionCount === 0;
        syncStageHint();
    };

    const syncInspector = () => {
        const m = currentMatrix();
        const active = document.activeElement;
        const setField = (el, text) => {
            if (el && el !== active) el.value = text;
        };
        const disabled = !m || isFrameDynamic(currentFrame);
        inspectorEl.querySelectorAll('input, select, button').forEach((el) => {
            if (el.hasAttribute('data-hvaws-tab') || el.hasAttribute('data-hvaws-collapse')) return;
            if (el.matches('[data-hvaws-pos-step], [data-hvaws-rot-step], [data-hvaws-all], [data-hvaws-pivot], [data-hvaws-pin-pick-panel], [data-hvaws-pin-origin], [data-hvaws-pin-clear-panel], [data-hvaws-act="copy-matrix"], [data-hvaws-act="copy-tsv"]')) return;
            el.disabled = disabled;
        });
        const ancHva = getActiveAnchorHva(selSec);
        for (let i = 0; i < 3; i++) {
            setField(q(`[data-hvaws-pivot="${i}"]`), ancHva ? _vxlvHwsFmt(ancHva[i], 4) : '0');
        }
        if (!m) return;
        const pose = _vxlvHwsPose(m);
        for (let i = 0; i < 3; i++) {
            setField(q(`[data-hvaws-pos="${i}"]`), _vxlvHwsFmt(pose.translation[i], 4));
            setField(q(`[data-hvaws-rot="${i}"]`), _vxlvHwsFmt(pose.eulerDeg[i], 2));
            setField(q(`[data-hvaws-rot-range="${i}"]`), String(Math.round(pose.eulerDeg[i])));
            setField(q(`[data-hvaws-scl="${i}"]`), _vxlvHwsFmt(pose.scale[i], 4));
        }
        for (let i = 0; i < 12; i++) {
            setField(q(`[data-hvaws-cell="${i}"]`), _vxlvHwsFmt(m[i], 5));
        }
    };

    const syncFrameDependentUi = () => {
        currentFrame = clampFrame(Math.floor(currentFrameFloat + 1e-4));
        if (shownFrame !== currentFrame || pillCount !== numFrames) {
            shownFrame = currentFrame;
            syncTimeline();
            syncInspector();
        }
        syncChrome();
    };

    const syncAllUi = () => {
        syncSectionRows();
        syncTimeline();
        syncInspector();
        syncChrome();
    };

    // ----- Playback ----------------------------------------------------------

    const stopPlayback = (rewind = false) => {
        const wasPlaying = isPlaying;
        isPlaying = false;
        if (Math.abs(hvaTurretSpinDegPerSec) <= 1e-4 && rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        if (rewind) {
            currentFrameFloat = 0;
            renderer.setState({ frameFloat: 0 });
        } else if (wasPlaying) {
            currentFrameFloat = clampFrame(Math.round(currentFrameFloat));
            renderer.setState({ frameFloat: currentFrameFloat });
        }
        syncFrameDependentUi();
    };

    const tick = (now) => {
        rafId = null;
        const hasSpin = Math.abs(hvaTurretSpinDegPerSec) > 1e-4;
        if (isStale() || (!isPlaying && !hasSpin)) return;
        const dt = Math.min(0.1, Math.max(0, (now - lastMs) / 1000));
        lastMs = now;
        const patch = {};
        if (isPlaying && numFrames > 1) {
            currentFrameFloat += dt * Math.max(1, prefs.fps);
            if (currentFrameFloat >= numFrames) {
                if (prefs.loop) currentFrameFloat = currentFrameFloat % numFrames;
                else { currentFrameFloat = numFrames - 1; isPlaying = false; }
            }
            patch.frameFloat = prefs.interpolateHva ? currentFrameFloat : Math.floor(currentFrameFloat);
        }
        if (hasSpin) {
            const curYaw = Number(renderer.getState().turretYawDeg) || 0;
            patch.turretYawDeg = ((curYaw + dt * hvaTurretSpinDegPerSec + 180) % 360 + 360) % 360 - 180;
        }
        renderer.setState(patch);
        if (isPlaying) {
            syncFrameDependentUi();
        } else if (hasSpin) {
            drawViewportGizmo();
        }
        if (isPlaying || Math.abs(hvaTurretSpinDegPerSec) > 1e-4) {
            rafId = requestAnimationFrame(tick);
        }
    };

    const ensureHvaAnimLoop = () => {
        if (rafId !== null) return;
        lastMs = performance.now();
        rafId = requestAnimationFrame(tick);
    };

    const togglePlayback = () => {
        if (numFrames <= 1) return;
        if (isPlaying) { stopPlayback(false); return; }
        if (currentFrameFloat >= numFrames - 1 && !prefs.loop) currentFrameFloat = 0;
        isPlaying = true;
        syncChrome();
        ensureHvaAnimLoop();
    };

    const gotoFrame = (idx) => {
        stopPlayback(false);
        currentFrameFloat = clampFrame(idx);
        currentFrame = currentFrameFloat;
        renderer.setState({ frameFloat: currentFrameFloat });
        syncFrameDependentUi();
    };

    const stepFrame = (delta) => {
        if (numFrames <= 1) return;
        const cur = Math.floor(currentFrameFloat + 1e-4);
        gotoFrame(((cur + delta) % numFrames + numFrames) % numFrames);
    };

    // ----- History & dirty tracking -----------------------------------------

    const setDirty = (next) => {
        const val = Boolean(next);
        if (dirty === val) return;
        dirty = val;
        if (rec.ctx) rec.ctx.dirty = val;
        if (opts && typeof opts.onDirtyChange === 'function') {
            try { opts.onDirtyChange(val); } catch (_) {}
        }
    };

    const makeSnapshot = () => ({
        frames: _vxlvHwsCloneFrames(frames),
        links: cloneFrameLinks(frameLinks),
        names: sectionNames.slice(),
        frame: currentFrame,
        sec: selSec
    });

    const restoreSnapshot = (snap) => {
        frames = _vxlvHwsCloneFrames(snap.frames);
        frameLinks = Array.isArray(snap.links) ? cloneFrameLinks(snap.links) : frames.map(() => null);
        if (Array.isArray(snap.names) && snap.names.length === sectionCount) {
            sectionNames = snap.names.slice();
            for (let i = 0; i < sectionCount; i++) {
                if (sections[i]) sections[i].name = sectionNames[i];
            }
        }
        numFrames = frames.length;
        selSec = Math.max(0, Math.min(Math.max(0, sectionCount - 1), snap.sec));
        currentFrame = clampFrame(snap.frame);
        currentFrameFloat = currentFrame;
    };

    const afterFramesChanged = () => {
        recomputeDynamicFrames();
        numFrames = frames.length;
        currentFrame = clampFrame(currentFrame);
        currentFrameFloat = currentFrame;
        pushFramesToRenderer(renderer);
        renderer.setState({ frameFloat: currentFrameFloat });
        shownFrame = -1;
        syncAllUi();
        drawViewportGizmo();
    };

    const edit = (coalesceKey, fn) => {
        if (isStale() || saving) return false;
        stopPlayback(false);
        const now = Date.now();
        const canCoalesce = Boolean(
            coalesceKey && coalesceKey === lastEditKey && (now - lastEditAt) < 700
            && undoStack.length > 0 && redoStack.length === 0
        );
        const snap = canCoalesce ? null : makeSnapshot();
        if (fn() === false) return false;
        if (canCoalesce) {
            if (undoStack.length <= savedUndoDepth) savedUndoDepth = -1;
        } else {
            if (undoStack.length < savedUndoDepth) savedUndoDepth = -1;
            undoStack.push(snap);
            if (undoStack.length > _VXLV_HWS_MAX_UNDO) {
                undoStack.shift();
                if (savedUndoDepth >= 0) savedUndoDepth--;
            }
        }
        redoStack.length = 0;
        lastEditKey = coalesceKey || '';
        lastEditAt = now;
        mutationRev++;
        setDirty(undoStack.length !== savedUndoDepth);
        afterFramesChanged();
        return true;
    };

    const performUndo = () => {
        if (saving || undoStack.length === 0) return false;
        stopPlayback(false);
        lastEditKey = '';
        redoStack.push(makeSnapshot());
        restoreSnapshot(undoStack.pop());
        mutationRev++;
        setDirty(undoStack.length !== savedUndoDepth);
        afterFramesChanged();
        return true;
    };

    const performRedo = () => {
        if (saving || redoStack.length === 0) return false;
        stopPlayback(false);
        lastEditKey = '';
        undoStack.push(makeSnapshot());
        restoreSnapshot(redoStack.pop());
        mutationRev++;
        setDirty(undoStack.length !== savedUndoDepth);
        afterFramesChanged();
        return true;
    };

    const performRevert = () => {
        if (!dirty) return;
        edit('', () => {
            frames = _vxlvHwsCloneFrames(baselineFrames);
            frameLinks = frames.map(() => null);
            sectionNames = baselineSectionNames.slice();
            for (let i = 0; i < sectionCount; i++) {
                if (sections[i]) sections[i].name = sectionNames[i];
            }
            return true;
        });
    };

    // ----- Section & frame editing -------------------------------------------

    const frameIndices = () => (applyAll
        ? frames.map((_, i) => i).filter((i) => !isFrameDynamic(i))
        : (isFrameDynamic(currentFrame) ? [] : [currentFrame]));

    const mutateSection = (key, builder) => {
        if (sectionCount <= 0 || !currentMatrix() || isFrameDynamic(currentFrame)) return;
        const targets = frameIndices();
        edit(key, () => {
            let changed = false;
            targets.forEach((f) => {
                const prev = frames[f] && frames[f][selSec];
                if (!prev) return;
                const next = builder(prev, f);
                if (next && !_vxlvHwsSameMatrix(prev, next)) {
                    frames[f][selSec] = next;
                    changed = true;
                }
            });
            return changed ? true : false;
        });
    };

    const setPosition = (axis, value) => {
        const base = currentMatrix();
        if (!base || !Number.isFinite(value)) { syncInspector(); return; }
        const delta = [0, 0, 0];
        delta[axis] = value - base[3 + axis * 4];
        mutateSection(`pos${axis}`, (m) => _vxlvHwsTranslate(m, delta));
    };

    const nudgePosition = (axis, dir) => {
        const delta = [0, 0, 0];
        delta[axis] = dir * posStep;
        mutateSection(`posn${axis}`, (m) => _vxlvHwsTranslate(m, delta));
    };

    const rotateBy = (key, rDelta) => {
        const anchorHva = getActiveAnchorHva(selSec);
        if (anchorHva) {
            mutateSection(key, (m) => _vxlvHwsApplyRotationAroundAnchor(m, rDelta, anchorHva));
        } else {
            mutateSection(key, (m) => _vxlvHwsApplyRotation(m, rDelta, [0, 0, 0]));
        }
    };

    const setEuler = (axis, deg) => {
        const base = currentMatrix();
        if (!base || !Number.isFinite(deg)) { syncInspector(); return; }
        const pose = _vxlvHwsPose(base);
        const next = pose.eulerDeg.slice();
        next[axis] = Math.max(-180, Math.min(180, deg));
        rotateBy(`rot${axis}`, _vxlvHwsRotationDelta(pose, next));
    };

    const nudgeRotation = (axis, dir) => {
        rotateBy(`rotn${axis}`, _vxlvHwsAxisRotation3(axis, dir * rotStep));
    };

    const setScale = (axis, value) => {
        const base = currentMatrix();
        if (!base || !Number.isFinite(value) || Math.abs(value) < 0.0001) { syncInspector(); return; }
        const old = _vxlvHwsPose(base).scale[axis];
        if (Math.abs(old) < 1e-9) { syncInspector(); return; }
        const ratio = [1, 1, 1];
        ratio[axis] = value / old;
        mutateSection(`scl${axis}`, (m) => _vxlvHwsScaleColumns(m, ratio));
    };

    const resetScale = () => {
        mutateSection('', (m) => {
            const ps = _vxlvHwsPose(m).scale;
            return _vxlvHwsScaleColumns(m, ps.map((s) => (Math.abs(s) > 1e-9 ? 1 / s : 1)));
        });
    };

    const setCell = (idx, value) => {
        const base = currentMatrix();
        if (!base || !Number.isFinite(value)) { syncInspector(); return; }
        const delta = value - base[idx];
        mutateSection(`cell${idx}`, (m) => {
            const n = m.slice(0, 12);
            n[idx] += delta;
            return n;
        });
    };

    const applyFrameAction = (act) => {
        const cur = currentFrame;
        if (act === 'insert' || act === 'duplicate') {
            if (numFrames >= _VXLV_HWS_MAX_FRAMES) return;
            edit('', () => {
                const next = act === 'insert' && frames[cur + 1]
                    ? _vxlvHwsBlendFrames(frames[cur], frames[cur + 1], 0.5, anchorPinned ? (s) => getActiveAnchorHva(s) : null)
                    : _vxlvHwsCloneFrame(frames[cur]);
                frames.splice(cur + 1, 0, next.map(_vxlvHwsCloneMatrix));
                frameLinks.splice(cur + 1, 0, null);
                currentFrame = cur + 1;
                return true;
            });
        } else if (act === 'delete') {
            if (numFrames <= 1) return;
            edit('', () => {
                frames.splice(cur, 1);
                frameLinks.splice(cur, 1);
                currentFrame = Math.min(cur, frames.length - 1);
                return true;
            });
        } else if (act === 'move-prev' || act === 'move-next') {
            const other = act === 'move-prev' ? cur - 1 : cur + 1;
            if (other < 0 || other >= numFrames || isFrameDynamic(cur) || isFrameDynamic(other)) return;
            edit('', () => {
                const tmp = frames[cur];
                frames[cur] = frames[other];
                frames[other] = tmp;
                const tmpL = frameLinks[cur];
                frameLinks[cur] = frameLinks[other];
                frameLinks[other] = tmpL;
                currentFrame = other;
                return true;
            });
        } else if (act === 'copy') {
            frameClip = _vxlvHwsCloneFrame(frames[cur]);
            syncChrome();
            showNotification(t('hva_copied_mat'), 'info', 1400);
        } else if (act === 'paste') {
            if (isFrameDynamic(cur) || !frameClip || frameClip.length !== sectionCount) return;
            edit('', () => {
                frames[cur] = _vxlvHwsCloneFrame(frameClip);
                return true;
            });
        }
    };

    const applyInsertInterpolation = (fromIdx, toIdx, insertCount, allSections, anchorWorldSnap = null) => {
        const count = Math.floor(Number(insertCount) || 0);
        if (fromIdx === toIdx || count < 1 || numFrames + count > _VXLV_HWS_MAX_FRAMES) return false;
        const a = Math.min(fromIdx, toIdx);
        const b = Math.max(fromIdx, toIdx);
        if (!frames[a] || !frames[b]) return false;
        return edit('', () => {
            frameLinks[a] = null;
            frameLinks[b] = null;
            const created = [];
            const links = [];
            for (let k = 1; k <= count; k++) {
                created.push(_vxlvHwsCloneFrame(frames[a]));
                links.push({
                    all: !!allSections,
                    secs: allSections ? null : [selSec],
                    anchorWorld: Array.isArray(anchorWorldSnap) ? anchorWorldSnap.slice(0, 3) : null
                });
            }
            frames.splice(a + 1, 0, ...created);
            frameLinks.splice(a + 1, 0, ...links);
            recomputeDynamicFrames();
            currentFrame = a + 1;
            return true;
        });
    };

    const applyInterpolation = (fromIdx, toIdx, allSections, anchorWorldSnap = null) => {
        const a = Math.min(fromIdx, toIdx);
        const b = Math.max(fromIdx, toIdx);
        if (b - a < 2) return false;
        return edit('', () => {
            frameLinks[a] = null;
            frameLinks[b] = null;
            for (let f = a + 1; f < b; f++) {
                frameLinks[f] = {
                    all: !!allSections,
                    secs: allSections ? null : [selSec],
                    anchorWorld: Array.isArray(anchorWorldSnap) ? anchorWorldSnap.slice(0, 3) : null
                };
            }
            recomputeDynamicFrames();
            return true;
        });
    };

    // ----- Interpolation popover --------------------------------------------

    let interpPopEl = null;
    let interpDocBound = false;

    const closeInterpPopover = () => {
        if (interpPopEl) interpPopEl.classList.remove('active', 'is-open');
        if (interpDocBound) {
            document.removeEventListener('pointerdown', onInterpOutside, true);
            document.removeEventListener('keydown', onInterpKey, true);
            window.removeEventListener('resize', closeInterpPopover);
            interpDocBound = false;
        }
    };

    function onInterpOutside(ev) {
        if (interpPopEl && interpPopEl.contains(ev.target)) return;
        if (ev.target && ev.target.closest && ev.target.closest('[data-hvaws-frame-act="interpolate"]')) return;
        closeInterpPopover();
    }

    function onInterpKey(ev) {
        if (ev.key === 'Escape') closeInterpPopover();
    }

    const openInterpPopover = (anchorEl) => {
        if (!interpPopEl) {
            interpPopEl = document.createElement('div');
            interpPopEl.className = 'hva-ws-interp-popover';
            document.body.appendChild(interpPopEl);
        }
        const frameOptions = (sel) => Array.from({ length: numFrames }, (_, i) => (
            `<option value="${i}"${i === sel ? ' selected' : ''}>${i + 1}</option>`
        )).join('');
        const fromIdx = currentFrame;
        const toIdx = currentFrame + 1 < numFrames ? currentFrame + 1 : Math.max(0, currentFrame - 1);
        const maxInsert = Math.max(1, _VXLV_HWS_MAX_FRAMES - numFrames);
        const defaultCount = Math.min(8, maxInsert);
        interpPopEl.innerHTML = `
            <div class="hva-ws-group-hdr"><span>${escapeHtml(t('hva_ws_interpolate'))}</span></div>
            <label class="vxl-ws-grid-sel">
                <span>${escapeHtml(t('hva_ws_interp_mode'))}</span>
                <select class="vxl-select" data-hvaws-interp-mode>
                    <option value="insert" selected>${escapeHtml(t('hva_ws_interp_mode_insert'))}</option>
                    <option value="overwrite">${escapeHtml(t('hva_ws_interp_mode_overwrite'))}</option>
                </select>
            </label>
            <label class="vxl-ws-grid-sel"><span>${escapeHtml(t('hva_ws_interp_from'))}</span><select class="vxl-select" data-hvaws-interp-from>${frameOptions(fromIdx)}</select></label>
            <label class="vxl-ws-grid-sel"><span>${escapeHtml(t('hva_ws_interp_to'))}</span><select class="vxl-select" data-hvaws-interp-to>${frameOptions(toIdx)}</select></label>
            <label class="vxl-ws-grid-sel" data-hvaws-interp-count-row>
                <span>${escapeHtml(t('hva_ws_interp_count'))}</span>
                <input type="number" class="hva-ws-num" min="1" max="${maxInsert}" step="1" value="${defaultCount}" data-hvaws-interp-count style="width:68px;">
                <span class="hva-ws-counter" data-hvaws-interp-preview></span>
            </label>
            <label class="hva-ws-sec-actions" style="cursor:pointer;"><input type="checkbox" data-hvaws-interp-all checked><span>${escapeHtml(t('hva_ws_interp_scope_all'))}</span></label>
            ${(anchorPinned && anchorWorld) ? `<label class="hva-ws-sec-actions hva-ws-interp-anchor-opt" style="cursor:pointer;"><input type="checkbox" data-hvaws-interp-anchor checked><span>${escapeHtml(t('hva_ws_interp_use_pin'))}</span></label>` : ''}
            <div class="hva-ws-sec-actions">
                <button type="button" class="media-btn btn-accent" data-hvaws-interp-apply>${escapeHtml(t('hva_ws_interp_apply'))}</button>
                <button type="button" class="media-btn" data-hvaws-interp-close>${escapeHtml(t('dlg_btn_close'))}</button>
            </div>
        `;
        const modeSel = interpPopEl.querySelector('[data-hvaws-interp-mode]');
        const fromSel = interpPopEl.querySelector('[data-hvaws-interp-from]');
        const toSel = interpPopEl.querySelector('[data-hvaws-interp-to]');
        const countRow = interpPopEl.querySelector('[data-hvaws-interp-count-row]');
        const countInp = interpPopEl.querySelector('[data-hvaws-interp-count]');
        const previewEl = interpPopEl.querySelector('[data-hvaws-interp-preview]');
        const allChk = interpPopEl.querySelector('[data-hvaws-interp-all]');
        const anchorChk = interpPopEl.querySelector('[data-hvaws-interp-anchor]');
        const applyBtn = interpPopEl.querySelector('[data-hvaws-interp-apply]');
        const syncApply = () => {
            const mode = modeSel.value;
            const fVal = Number(fromSel.value);
            const tVal = Number(toSel.value);
            const cVal = Math.floor(Number(countInp.value) || 0);
            if (countRow) countRow.hidden = mode !== 'insert';
            if (mode === 'insert') {
                const ok = fVal !== tVal && cVal >= 1 && numFrames + cVal <= _VXLV_HWS_MAX_FRAMES;
                applyBtn.disabled = !ok;
                if (previewEl) previewEl.textContent = ok ? `${numFrames} → ${numFrames + cVal}` : '';
            } else {
                applyBtn.disabled = Math.abs(fVal - tVal) < 2;
            }
        };
        modeSel.addEventListener('change', syncApply);
        fromSel.addEventListener('change', syncApply);
        toSel.addEventListener('change', syncApply);
        countInp.addEventListener('input', syncApply);
        syncApply();
        applyBtn.addEventListener('click', () => {
            const usePinWorld = (anchorChk && anchorChk.checked && anchorPinned && anchorWorld) ? anchorWorld.slice() : null;
            const ok = modeSel.value === 'insert'
                ? applyInsertInterpolation(Number(fromSel.value), Number(toSel.value), Number(countInp.value), allChk.checked, usePinWorld)
                : applyInterpolation(Number(fromSel.value), Number(toSel.value), allChk.checked, usePinWorld);
            if (ok) closeInterpPopover();
        });
        interpPopEl.querySelector('[data-hvaws-interp-close]').addEventListener('click', closeInterpPopover);

        interpPopEl.classList.add('active', 'is-open');
        const r = anchorEl.getBoundingClientRect();
        const w = interpPopEl.offsetWidth || 260;
        const h = interpPopEl.offsetHeight || 200;
        const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left));
        const below = r.bottom + 4;
        const top = below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 4) : below;
        interpPopEl.style.left = `${left}px`;
        interpPopEl.style.top = `${top}px`;
        if (!interpDocBound) {
            interpDocBound = true;
            document.addEventListener('pointerdown', onInterpOutside, true);
            document.addEventListener('keydown', onInterpKey, true);
            window.addEventListener('resize', closeInterpPopover);
        }
    };

    // ----- Save --------------------------------------------------------------

    const performSave = async () => {
        if (isStale() || saving || !dirty) return false;
        if (isBagLocation(pane.location)) {
            showNotification(t('txted_bag_readonly_banner'), 'warning', 3600);
            return false;
        }
        const saveTarget = _vxlvBuildTarget(pane, entry);
        if (!saveTarget) return false;
        saving = true;
        const startRev = mutationRev;
        const matrices = frames.map((fr) => fr.map((m) => m.slice(0, 12)));
        const namesToSave = sectionNames.slice();
        const savedFrames = _vxlvHwsCloneFrames(frames);
        syncChrome();
        try {
            const destLocation = cloneLocation(pane.location);
            const res = await api.editHvaFile({
                target: saveTarget,
                destLocation,
                fileName: entry.name,
                op: { kind: 'replaceFrames', matrices, sectionNames: namesToSave },
                conflictPolicy: 'overwrite',
                expectedDestGeneration: isMixLocation(destLocation) ? pane.generation : null,
                sourcePaneId: pane.id
            });
            if (!(await _vxlvHandleSwapLocked(res, pane))) return false;
            baselineFrames = savedFrames;
            baselineSectionNames = namesToSave;
            frameLinks = frames.map(() => null);
            if (!isStale()) {
                syncAllUi();
                drawViewportGizmo();
            }
            if (mutationRev === startRev) {
                savedUndoDepth = undoStack.length;
                lastEditKey = '';
                setDirty(false);
            } else {
                savedUndoDepth = -1;
            }
            showNotification(t('hva_ws_saved'), 'success', 2400);
            await _vxlvReloadMatchingPanes(destLocation, entry.name);
            return true;
        } catch (err) {
            showNotification(err && err.message ? err.message : t('vxl_edit_error'), 'error', 5200);
            return false;
        } finally {
            saving = false;
            if (!isStale()) syncChrome();
        }
    };

    // ----- Stage, lifecycle & dirty-check registration -----------------------

    let unbindStage = _vxlvBindStageInteractions(stageEl, renderer.getCanvas(), renderer, { plainWheelZoom: false });
    rebindStageCanvas = (nextCanvas) => {
        unbindStage();
        unbindStage = _vxlvBindStageInteractions(stageEl, nextCanvas, renderer, { plainWheelZoom: false });
    };
    const ro = typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (!isStale()) {
                renderer.resize();
                drawViewportGizmo();
            }
        })
        : null;
    if (ro && stageEl) ro.observe(stageEl);
    const unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (dprChanged && !isStale()) {
            renderer.resize();
            drawViewportGizmo();
        }
    });

    rec.ctx = { kind: 'hva', dirty: false, togglePlayback, stepFrame, save: performSave };
    rec.cleanup = () => {
        isPlaying = false;
        hvaTurretSpinDegPerSec = 0;
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
        if (pinPickRaf !== null) { cancelAnimationFrame(pinPickRaf); pinPickRaf = null; }
        closeInterpPopover();
        if (interpPopEl && interpPopEl.parentNode) interpPopEl.parentNode.removeChild(interpPopEl);
        interpPopEl = null;
        unbindStage();
        if (ro) { try { ro.disconnect(); } catch (_) {} }
        if (typeof unsubDpr === 'function') { try { unsubDpr(); } catch (_) {} }
        renderer.dispose();
        closePairedSessionOnce();
        rec.ctx = null;
    };
    if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
        try { opts.onRegisterDirtyCheck(() => Boolean(!rec.disposed && dirty)); } catch (_) {}
    }

    // ----- Event wiring ------------------------------------------------------

    const bindBtn = q('[data-hvaws-bind]');
    if (bindBtn) {
        bindBtn.addEventListener('click', async () => {
            const picked = await api.pickVxlCompanionFile({ kind: 'vxl' }).catch(() => null);
            if (picked && !isStale()) _vxlvRenderHvaInspector(pane, entry, mountEl, picked, opts);
        });
    }
    const unbindBtn = q('[data-hvaws-unbind]');
    if (unbindBtn) unbindBtn.addEventListener('click', () => _vxlvRenderHvaInspector(pane, entry, mountEl, null, opts));

    mountEl.querySelectorAll('[data-hvaws-cam]').forEach((btn) => {
        btn.addEventListener('click', () => renderer.resetCamera(btn.getAttribute('data-hvaws-cam')));
    });
    const hvaAxesBtn = q('[data-hvaws-axes]');
    if (hvaAxesBtn) {
        hvaAxesBtn.addEventListener('click', () => {
            hvaShowAxes = !hvaShowAxes;
            prefs.showAxes = hvaShowAxes;
            hvaAxesBtn.classList.toggle('btn-accent', hvaShowAxes);
            _vxlvSavePrefs({ showAxes: hvaShowAxes });
            renderer.setState({ showAxes: hvaShowAxes });
        });
    }
    mountEl.querySelectorAll('[data-hvaws-gizmo-mode]').forEach((btn) => {
        btn.addEventListener('click', () => setGizmoMode(btn.getAttribute('data-hvaws-gizmo-mode')));
    });
    const togglePinPickMode = () => {
        if (!isPaired || isReadOnlyArchive || sectionCount <= 0) return;
        setPickingPin(!pickingPin);
    };
    if (pinPickBarBtn) pinPickBarBtn.addEventListener('click', togglePinPickMode);
    if (pinPickPanelBtn) pinPickPanelBtn.addEventListener('click', togglePinPickMode);
    if (pinClearBarBtn) pinClearBarBtn.addEventListener('click', () => clearPinnedAnchor(true));
    if (pinClearPanelBtn) pinClearPanelBtn.addEventListener('click', () => clearPinnedAnchor(true));
    if (pinOriginBtn) {
        pinOriginBtn.addEventListener('click', () => {
            const m = currentMatrix();
            if (!m || isReadOnlyArchive) return;
            if (pickingPin) setPickingPin(false);
            const sc = getSectionTranslationScale(selSec);
            setPinnedAnchor([m[3] * sc, m[7] * sc, m[11] * sc], null);
            if (gizmoMode === 'orbit') setGizmoMode('rotate');
            showNotification(t('hva_ws_pin_origin_toast'), 'info', 2200);
        });
    }
    const localStagePt = (ev) => {
        const rect = stageEl.getBoundingClientRect();
        return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    };
    stageEl.addEventListener('dblclick', (ev) => {
        if (!pickingPin) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
    }, true);
    stageEl.addEventListener('pointerdown', (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest('button, select, input, .hva-ws-gizmo-bar, .vxl-stage-zoom-btns')) return;
        const pt = localStagePt(ev);
        if (pickingPin && ev.button === 0 && !ev.shiftKey && !saving && !isReadOnlyArchive) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            if (rootEl && typeof rootEl.focus === 'function') rootEl.focus({ preventScroll: true });
            pinPickPress = {
                pointerId: ev.pointerId,
                startX: pt.x,
                startY: pt.y,
                lastX: pt.x,
                lastY: pt.y,
                dragged: false
            };
            try { stageEl.setPointerCapture(ev.pointerId); } catch (_) {}
            return;
        }
        if (ev.button !== 0 || saving || isReadOnlyArchive || gizmoMode === 'orbit' || isFrameDynamic(currentFrame)) return;
        const hit = hitTestGizmo(pt.x, pt.y);
        if (!hit) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        stopPlayback(false);
        if (rootEl && typeof rootEl.focus === 'function') rootEl.focus({ preventScroll: true });
        let rotSign = 1;
        let startPtrAngle = 0;
        let startRingAngle = hit.hitAngle || 0;
        if (hit.kind === 'rotate') {
            const def = _gizmoAxisDefs[hit.axis];
            const o = hit.geom.origin;
            const p1 = hit.geom.projDir(def.t1, hit.geom.ringPx);
            const p2 = hit.geom.projDir(def.t2, hit.geom.ringPx);
            const cross = (p1.x - o.x) * (p2.y - o.y) - (p1.y - o.y) * (p2.x - o.x);
            rotSign = cross >= 0 ? 1 : -1;
            startPtrAngle = Math.atan2(pt.y - o.y, pt.x - o.x);
        }
        gizmoDrag = {
            pointerId: ev.pointerId,
            kind: hit.kind,
            axis: hit.axis,
            startX: pt.x,
            startY: pt.y,
            originX: hit.geom.origin.x,
            originY: hit.geom.origin.y,
            geom: hit.geom,
            startSnap: makeSnapshot(),
            startFrames: _vxlvHwsCloneFrames(frames),
            targets: frameIndices(),
            secIdx: selSec,
            dragAnchorHva: getActiveAnchorHva(selSec),
            rotSign,
            lastPtrAngle: startPtrAngle,
            accumPtrAngle: 0,
            startRingAngle,
            appliedRad: 0,
            moved: false
        };
        stageEl.style.cursor = 'grabbing';
        try { stageEl.setPointerCapture(ev.pointerId); } catch (_) {}
        drawViewportGizmo();
    }, true);
    stageEl.addEventListener('pointermove', (ev) => {
        const pt = localStagePt(ev);
        if (pinPickPress && ev.pointerId === pinPickPress.pointerId) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            const d = pinPickPress;
            const dx = pt.x - d.lastX;
            const dy = pt.y - d.lastY;
            if (!d.dragged && Math.hypot(pt.x - d.startX, pt.y - d.startY) >= 5) {
                d.dragged = true;
                pinHover = null;
                if (gizmoBadgeEl) gizmoBadgeEl.hidden = true;
                stageEl.style.cursor = 'grabbing';
            }
            d.lastX = pt.x;
            d.lastY = pt.y;
            if (d.dragged && renderer) {
                renderer.orbitBy(-dx * 0.65, dy * 0.55);
            }
            return;
        }
        if (pickingPin && !gizmoDrag && ev.buttons === 0) {
            if (ev.target && ev.target.closest && ev.target.closest('button, select, input, .hva-ws-gizmo-bar, .vxl-stage-zoom-btns')) {
                if (pinHover) {
                    pinHover = null;
                    if (gizmoBadgeEl) gizmoBadgeEl.hidden = true;
                    drawViewportGizmo();
                }
                return;
            }
            pendingPinPick = { x: pt.x, y: pt.y };
            if (pinPickRaf === null) {
                pinPickRaf = requestAnimationFrame(() => {
                    pinPickRaf = null;
                    if (!pickingPin || !pendingPinPick || !renderer || isStale()) return;
                    const p = pendingPinPick;
                    pendingPinPick = null;
                    const hit = renderer.pickAtCssCoord(p.x, p.y);
                    if (hit && hit.worldPos) {
                        pinHover = { ...hit, lx: p.x, ly: p.y };
                        positionGizmoBadge(p.x, p.y, `${hit.secName} · (${hit.x}, ${hit.y}, ${hit.z})`);
                    } else {
                        pinHover = null;
                        if (gizmoBadgeEl) gizmoBadgeEl.hidden = true;
                    }
                    drawViewportGizmo();
                });
            }
            return;
        }
        if (gizmoDrag && ev.pointerId === gizmoDrag.pointerId) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            const d = gizmoDrag;
            const dx = pt.x - d.startX;
            const dy = pt.y - d.startY;
            const tScale = d.geom.pivInfo.translationScale || 1.0;
            let badgeText = '';
            let applyFn = null;
            if (d.kind === 'move') {
                const aObj = d.geom.axes[d.axis];
                const sax = aObj.tip.x - d.geom.origin.x;
                const say = aObj.tip.y - d.geom.origin.y;
                const sLen = Math.hypot(sax, say);
                if (sLen > 1.5) {
                    const projPx = (dx * sax + dy * say) / sLen;
                    const worldDist = projPx * (d.geom.arrowWorld / sLen);
                    let rawDelta = worldDist / tScale;
                    if (ev.shiftKey && posStep > 0) {
                        rawDelta = Math.round(rawDelta / posStep) * posStep;
                    }
                    const vec = [0, 0, 0];
                    vec[d.axis] = rawDelta;
                    applyFn = (m) => _vxlvHwsTranslate(m, vec);
                    badgeText = `${aObj.label} ${rawDelta >= 0 ? '+' : ''}${rawDelta.toFixed(2)}`;
                }
            } else if (d.kind === 'plane') {
                const r = d.geom.basis.right;
                const u = d.geom.basis.up;
                const wx = (dx * d.geom.worldPerPx) / tScale;
                const wy = (-dy * d.geom.worldPerPx) / tScale;
                const vec = [
                    r[0] * wx + u[0] * wy,
                    r[1] * wx + u[1] * wy,
                    r[2] * wx + u[2] * wy
                ];
                if (ev.shiftKey && posStep > 0) {
                    vec[0] = Math.round(vec[0] / posStep) * posStep;
                    vec[1] = Math.round(vec[1] / posStep) * posStep;
                    vec[2] = Math.round(vec[2] / posStep) * posStep;
                }
                applyFn = (m) => _vxlvHwsTranslate(m, vec);
                badgeText = `${t('hva_ws_gizmo_plane')} ${vec.map((v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}`).join(', ')}`;
            } else if (d.kind === 'rotate') {
                const curAng = Math.atan2(pt.y - d.originY, pt.x - d.originX);
                let stepAng = curAng - d.lastPtrAngle;
                if (stepAng > Math.PI) stepAng -= Math.PI * 2;
                if (stepAng < -Math.PI) stepAng += Math.PI * 2;
                d.lastPtrAngle = curAng;
                d.accumPtrAngle += stepAng;
                let deg = (d.accumPtrAngle * d.rotSign) * (180 / Math.PI);
                if (ev.shiftKey && rotStep > 0) {
                    deg = Math.round(deg / rotStep) * rotStep;
                }
                const rad = deg * (Math.PI / 180);
                d.appliedRad = rad;
                const rDelta = _gizmoAxisRot3(d.axis, rad);
                applyFn = d.dragAnchorHva
                    ? (m) => _vxlvHwsApplyRotationAroundAnchor(m, rDelta, d.dragAnchorHva)
                    : (m) => _vxlvHwsApplyRotation(m, rDelta, [0, 0, 0]);
                badgeText = `${_gizmoAxisDefs[d.axis].label} ${deg >= 0 ? '+' : ''}${deg.toFixed(1)}°`;
            }
            if (applyFn) {
                let anyChanged = false;
                for (let i = 0; i < d.targets.length; i++) {
                    const fi = d.targets[i];
                    const origM = d.startFrames[fi] && d.startFrames[fi][d.secIdx];
                    if (!origM) continue;
                    const nextM = applyFn(origM);
                    frames[fi][d.secIdx] = nextM;
                    if (!_vxlvHwsSameMatrix(origM, nextM)) anyChanged = true;
                }
                d.moved = anyChanged;
                recomputeDynamicFrames();
                pushFramesToRenderer(renderer);
                syncInspector();
                positionGizmoBadge(pt.x, pt.y, badgeText);
            }
            return;
        }
        if (gizmoMode === 'orbit' || isReadOnlyArchive || ev.buttons !== 0) return;
        if (ev.target && ev.target.closest && ev.target.closest('button, select, input, .hva-ws-gizmo-bar, .vxl-stage-zoom-btns')) {
            if (gizmoHover) {
                gizmoHover = null;
                stageEl.style.cursor = '';
                drawViewportGizmo();
            }
            return;
        }
        const hit = hitTestGizmo(pt.x, pt.y);
        const prevKey = gizmoHover ? `${gizmoHover.kind}:${gizmoHover.axis}` : '';
        const nextKey = hit ? `${hit.kind}:${hit.axis}` : '';
        if (prevKey !== nextKey) {
            gizmoHover = hit ? { kind: hit.kind, axis: hit.axis } : null;
            stageEl.style.cursor = hit ? 'grab' : '';
            drawViewportGizmo();
        }
    }, true);
    const finishGizmoDrag = (ev) => {
        if (pinPickPress && ev.pointerId === pinPickPress.pointerId) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            const d = pinPickPress;
            pinPickPress = null;
            stageEl.style.cursor = '';
            try { stageEl.releasePointerCapture(d.pointerId); } catch (_) {}
            if (!d.dragged && pickingPin && renderer) {
                const pt = localStagePt(ev);
                const hit = renderer.pickAtCssCoord(pt.x, pt.y);
                if (hit && hit.worldPos) {
                    const baseWorld = typeof renderer.worldToPartBaseWorld === 'function'
                        ? renderer.worldToPartBaseWorld(hit.worldPos, pairedPartIndex)
                        : hit.worldPos.slice();
                    setPinnedAnchor(baseWorld, {
                        x: hit.x,
                        y: hit.y,
                        z: hit.z,
                        secName: hit.secName,
                        partName: hit.partName
                    });
                    setPickingPin(false);
                    if (gizmoMode === 'orbit') setGizmoMode('rotate');
                    showNotification(t('hva_ws_pin_set_toast', {
                        sec: hit.secName,
                        x: hit.x,
                        y: hit.y,
                        z: hit.z
                    }), 'success', 2600);
                }
            }
            return;
        }
        if (!gizmoDrag || ev.pointerId !== gizmoDrag.pointerId) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        const d = gizmoDrag;
        gizmoDrag = null;
        if (gizmoBadgeEl) gizmoBadgeEl.hidden = true;
        stageEl.style.cursor = gizmoHover ? 'grab' : '';
        try { stageEl.releasePointerCapture(d.pointerId); } catch (_) {}
        if (d.moved) {
            if (undoStack.length < savedUndoDepth) savedUndoDepth = -1;
            undoStack.push(d.startSnap);
            if (undoStack.length > _VXLV_HWS_MAX_UNDO) {
                undoStack.shift();
                if (savedUndoDepth >= 0) savedUndoDepth--;
            }
            redoStack.length = 0;
            lastEditKey = '';
            mutationRev++;
            setDirty(undoStack.length !== savedUndoDepth);
            afterFramesChanged();
        }
        drawViewportGizmo();
    };
    stageEl.addEventListener('pointerup', finishGizmoDrag, true);
    stageEl.addEventListener('pointercancel', (ev) => {
        if (pinPickPress && ev.pointerId === pinPickPress.pointerId) {
            try { stageEl.releasePointerCapture(pinPickPress.pointerId); } catch (_) {}
            pinPickPress = null;
            stageEl.style.cursor = '';
            return;
        }
        if (gizmoDrag && ev.pointerId === gizmoDrag.pointerId) cancelGizmoDrag();
    }, true);
    stageEl.addEventListener('pointerleave', () => {
        if (pickingPin && pinHover) {
            pinHover = null;
            if (!gizmoDrag && gizmoBadgeEl) gizmoBadgeEl.hidden = true;
            drawViewportGizmo();
        }
        if (!gizmoDrag && gizmoHover) {
            gizmoHover = null;
            stageEl.style.cursor = '';
            drawViewportGizmo();
        }
    });

    q('[data-hvaws-grid]').addEventListener('change', (ev) => {
        const next = _VXLV_ISO_GRIDS.includes(ev.target.value) ? ev.target.value : 'off';
        prefs.isoGrid = next;
        _vxlvSavePrefs({ isoGrid: next });
        renderer.setState({ isoGrid: next });
    });
    q('[data-hvaws-bg]').addEventListener('change', (ev) => {
        const next = VXL_BG_MODES.includes(ev.target.value) ? ev.target.value : prefs.bgMode;
        stageEl.classList.remove(`bg-${prefs.bgMode}`);
        prefs.bgMode = next;
        stageEl.classList.add(`bg-${next}`);
        _vxlvSavePrefs({ bgMode: next });
        renderer.setState({ bgMode: next });
    });
    q('[data-hvaws-zin]').addEventListener('click', () => renderer.zoomByFactor(1.25));
    q('[data-hvaws-zout]').addEventListener('click', () => renderer.zoomByFactor(1 / 1.25));

    const openHvaSyncNames = () => {
        if (!isPaired || !hvaInfo.pairedVxlTarget || !pairedAssembly || !pairedAssembly.parts[pairedPartIndex]) return;
        const vxlPart = pairedAssembly.parts[pairedPartIndex];
        return _vxlvShowSyncNamesModal({
            pane,
            vxlTarget: hvaInfo.pairedVxlTarget,
            vxlName: hvaInfo.pairedVxlName || vxlPart.name || '',
            vxlSectionNames: (vxlPart.sections || []).map((s) => s.name || ''),
            hvaTarget: target,
            hvaName: entry.name,
            hvaSectionNames: sectionNames.slice(),
            defaultDirection: 'hvaToVxl',
            onSynced: () => {
                if (!isStale()) _vxlvRenderHvaInspector(pane, entry, mountEl, overrideVxlTarget, opts);
            }
        });
    };
    const hvaSyncNamesBtn = q('[data-hvaws-sync-names]');
    if (hvaSyncNamesBtn) {
        hvaSyncNamesBtn.addEventListener('click', () => {
            if (dirty || saving) {
                showNotification(t('hva_ws_unsaved'), 'warning', 2600);
                return;
            }
            openHvaSyncNames();
        });
    }

    const toolsMenuItems = () => {
        const items = [
            {
                label: t('hva_btn_edit'),
                icon: 'edit',
                disabled: dirty || saving,
                onClick: () => _vxlvRunEditHva({ pane, entry, hvaInfo })
            }
        ];
        if (isPaired && hvaInfo.pairedVxlTarget && !isReadOnlyArchive) {
            items.push({
                label: t('vxl_sync_names'),
                icon: 'edit',
                disabled: dirty || saving,
                onClick: () => openHvaSyncNames()
            });
        }
        items.push(
            { label: t('hva_ctx_export_csv'), icon: 'download', onClick: () => _vxlvRunExportHvaData(pane, entry, 'csv') },
            { label: t('hva_ctx_export_json'), icon: 'download', onClick: () => _vxlvRunExportHvaData(pane, entry, 'json') },
            { separator: true },
            { label: t('vxl_btn_audit'), icon: 'shieldCheck', onClick: () => _vxlvRunBatchAudit(pane, [entry]) }
        );
        return items;
    };
    toolsBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const r = toolsBtn.getBoundingClientRect();
        showContextMenu(r.left, r.bottom + 2, toolsMenuItems());
    });

    playBtn.addEventListener('click', togglePlayback);
    q('[data-hvaws-stop]').addEventListener('click', () => stopPlayback(true));
    q('[data-hvaws-prev]').addEventListener('click', () => stepFrame(-1));
    q('[data-hvaws-next]').addEventListener('click', () => stepFrame(1));
    loopBtn.addEventListener('click', () => {
        prefs.loop = !prefs.loop;
        loopBtn.classList.toggle('active', prefs.loop);
        _vxlvSavePrefs({ loop: prefs.loop });
    });
    fpsSel.addEventListener('change', () => {
        prefs.fps = Math.max(1, Number(fpsSel.value) || 15);
        _vxlvSavePrefs({ fps: prefs.fps });
    });
    slerpBtn.addEventListener('click', () => {
        prefs.interpolateHva = !prefs.interpolateHva;
        slerpBtn.classList.toggle('active', prefs.interpolateHva);
        _vxlvSavePrefs({ interpolateHva: prefs.interpolateHva });
        renderer.setState({ interpolateHva: prefs.interpolateHva });
    });
    const endScrub = () => { isScrubbingSlider = false; };
    sliderEl.addEventListener('pointerdown', () => { isScrubbingSlider = true; });
    sliderEl.addEventListener('pointerup', endScrub);
    sliderEl.addEventListener('pointercancel', endScrub);
    sliderEl.addEventListener('blur', endScrub);
    sliderEl.addEventListener('change', endScrub);
    sliderEl.addEventListener('input', () => {
        isScrubbingSlider = true;
        gotoFrame(Number(sliderEl.value) || 0);
    });

    timelineEl.addEventListener('click', (ev) => {
        const pill = ev.target.closest('[data-hvaws-frame]');
        if (pill) gotoFrame(Number(pill.getAttribute('data-hvaws-frame')) || 0);
    });

    secListEl.addEventListener('click', (ev) => {
        const eye = ev.target.closest('[data-hvaws-eye]');
        if (eye) {
            ev.stopPropagation();
            if (eye.disabled) return;
            const idx = Number(eye.getAttribute('data-hvaws-eye'));
            const nowVisible = hiddenSecs.has(idx);
            if (nowVisible) hiddenSecs.delete(idx);
            else hiddenSecs.add(idx);
            applySectionVisibility(renderer, idx, nowVisible);
            syncSectionRows();
            return;
        }
        const renBtn = ev.target.closest('[data-hvaws-rename]');
        if (renBtn) {
            ev.stopPropagation();
            beginInlineRename(Number(renBtn.getAttribute('data-hvaws-rename')));
            return;
        }
        if (ev.target.closest('input.hva-sec-rename-input')) return;
        const row = ev.target.closest('[data-hvaws-sec]');
        if (!row) return;
        selSec = Number(row.getAttribute('data-hvaws-sec')) || 0;
        lastEditKey = '';
        syncSectionRows();
        syncInspector();
        drawViewportGizmo();
    });
    secListEl.addEventListener('dblclick', (ev) => {
        const nameEl = ev.target.closest('[data-hvaws-sec-name]');
        if (!nameEl) return;
        ev.stopPropagation();
        beginInlineRename(Number(nameEl.getAttribute('data-hvaws-sec-name')));
    });
    mountEl.querySelectorAll('[data-hvaws-comp-chk]').forEach((chk) => {
        chk.addEventListener('change', () => {
            const pIdx = Number(chk.getAttribute('data-hvaws-comp-chk'));
            if (chk.checked) hiddenCompanionParts.delete(pIdx);
            else hiddenCompanionParts.add(pIdx);
            const modeSel = mountEl.querySelector(`[data-hvaws-comp-mode="${pIdx}"]`);
            if (modeSel) modeSel.disabled = !chk.checked;
            renderer.setPartVisible(pIdx, chk.checked);
        });
    });
    mountEl.querySelectorAll('[data-hvaws-comp-mode]').forEach((sel) => {
        sel.addEventListener('change', () => {
            const pIdx = Number(sel.getAttribute('data-hvaws-comp-mode'));
            const mode = sel.value || 'opaque';
            companionOpacityModes.set(pIdx, mode);
            if (typeof renderer.setPartOpacityMode === 'function') {
                renderer.setPartOpacityMode(pIdx, mode);
            }
        });
    });

    const hvaTurOffsetEl = q('[data-hvaws-tur-offset]');
    const hvaTurOffsetZeroBtn = q('[data-hvaws-tur-offset-zero]');
    const hvaTurOffsetReadBtn = q('[data-hvaws-tur-offset-read]');
    const hvaTurOffsetAutoChk = q('[data-hvaws-tur-offset-auto]');
    const hvaTurOffsetSrcEl = q('[data-hvaws-tur-offset-src]');
    const hvaTurSpinEl = q('[data-hvaws-tur-spin]');
    const hvaTurSpinZeroBtn = q('[data-hvaws-tur-spin-zero]');
    const setHvaTurretSpinSpeed = (rawVal) => {
        const clamped = Math.max(-360, Math.min(360, Number(rawVal) || 0));
        hvaTurretSpinDegPerSec = Math.abs(clamped) < 1e-4 ? 0 : clamped;
        if (hvaTurSpinEl && document.activeElement !== hvaTurSpinEl) {
            hvaTurSpinEl.value = String(hvaTurretSpinDegPerSec);
        }
        if (Math.abs(hvaTurretSpinDegPerSec) > 1e-4) {
            ensureHvaAnimLoop();
        } else if (!isPlaying && rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
    };
    if (hvaTurSpinEl) {
        const applyHvaTurSpin = () => {
            const n = Number(hvaTurSpinEl.value);
            if (!Number.isFinite(n)) return;
            setHvaTurretSpinSpeed(n);
        };
        hvaTurSpinEl.addEventListener('input', applyHvaTurSpin);
        hvaTurSpinEl.addEventListener('change', applyHvaTurSpin);
    }
    if (hvaTurSpinZeroBtn) {
        hvaTurSpinZeroBtn.addEventListener('click', () => {
            if (hvaTurSpinEl) hvaTurSpinEl.value = '0';
            setHvaTurretSpinSpeed(0);
        });
    }
    const setHvaTurretOffset = (rawVal, sourceBadgeText = null, sourceBadgeTip = null) => {
        const clamped = Math.max(-2048, Math.min(2048, Math.round(Number(rawVal) || 0)));
        if (hvaTurOffsetEl && document.activeElement !== hvaTurOffsetEl) {
            hvaTurOffsetEl.value = String(clamped);
        }
        renderer.setState({ turretOffsetLeptons: clamped });
        drawViewportGizmo();
        if (hvaTurOffsetSrcEl) {
            if (sourceBadgeText) {
                hvaTurOffsetSrcEl.textContent = sourceBadgeText;
                hvaTurOffsetSrcEl.setAttribute('data-tooltip', sourceBadgeTip || sourceBadgeText);
                hvaTurOffsetSrcEl.hidden = false;
                refreshTooltips(hvaTurOffsetSrcEl.parentElement || mountEl);
            } else {
                hvaTurOffsetSrcEl.hidden = true;
                hvaTurOffsetSrcEl.textContent = '';
            }
        }
    };
    const lookupHvaTurretOffsetFromIni = async (silentNotFound = false) => {
        if (!hvaTurOffsetEl) return;
        if (hvaTurOffsetReadBtn) hvaTurOffsetReadBtn.disabled = true;
        try {
            const lookupTarget = hvaInfo.pairedVxlTarget || target;
            const hit = await api.lookupVxlTurretOffset({
                target: lookupTarget,
                location: pane.location,
                partnerLocation: _vxlvGetPartnerLocation(pane),
                profileDir: _vxlvGetProfileDir(pane),
                isTsHint: hvaIsTsNormals
            });
            if (isStale()) return;
            if (hit && Number.isFinite(Number(hit.offsetLeptons))) {
                const val = Math.round(Number(hit.offsetLeptons));
                if (hvaTurOffsetEl) hvaTurOffsetEl.value = String(val);
                const label = `${hit.sourceName} · [${hit.sectionName}] = ${hit.rawValue || val}`;
                const tip = hit.originLabel ? `${hit.originLabel} · ${label}` : label;
                setHvaTurretOffset(val, label, tip);
            } else if (!silentNotFound) {
                showNotification(t('vxl_turret_offset_not_found', { name: entry.name }), 'info', 3000);
            }
        } catch (err) {
            if (!silentNotFound && !isStale()) {
                showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 3600);
            }
        } finally {
            if (hvaTurOffsetReadBtn && !isStale()) hvaTurOffsetReadBtn.disabled = false;
        }
    };
    if (hvaTurOffsetEl) {
        const applyManualHvaOffset = () => {
            const n = Number(hvaTurOffsetEl.value);
            if (!Number.isFinite(n)) return;
            setHvaTurretOffset(n, null, null);
        };
        hvaTurOffsetEl.addEventListener('input', applyManualHvaOffset);
        hvaTurOffsetEl.addEventListener('change', applyManualHvaOffset);
    }
    if (hvaTurOffsetZeroBtn) {
        hvaTurOffsetZeroBtn.addEventListener('click', () => {
            if (hvaTurOffsetEl) hvaTurOffsetEl.value = '0';
            setHvaTurretOffset(0, null, null);
        });
    }
    if (hvaTurOffsetReadBtn) {
        hvaTurOffsetReadBtn.addEventListener('click', () => lookupHvaTurretOffsetFromIni(false));
    }
    if (hvaTurOffsetAutoChk) {
        hvaTurOffsetAutoChk.addEventListener('change', () => {
            const on = !!hvaTurOffsetAutoChk.checked;
            _vxlvSaveSectionToolsPrefs({ autoReadTurretOffset: on });
            if (on) lookupHvaTurretOffsetFromIni(true);
        });
    }
    if (hvaTurOffsetEl && hvaSecToolsPrefs.autoReadTurretOffset) {
        lookupHvaTurretOffsetFromIni(true);
    }

    mountEl.querySelectorAll('[data-hvaws-frame-act]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const act = btn.getAttribute('data-hvaws-frame-act');
            if (act === 'interpolate') {
                if (interpPopEl && interpPopEl.classList.contains('active')) closeInterpPopover();
                else openInterpPopover(btn);
                return;
            }
            closeInterpPopover();
            applyFrameAction(act);
        });
    });

    mountEl.querySelectorAll('[data-hvaws-tab]').forEach((tab) => {
        tab.addEventListener('click', () => {
            const which = tab.getAttribute('data-hvaws-tab');
            mountEl.querySelectorAll('[data-hvaws-tab]').forEach((b) => b.classList.toggle('is-active', b === tab));
            mountEl.querySelectorAll('[data-hvaws-pane]').forEach((p) => { p.hidden = p.getAttribute('data-hvaws-pane') !== which; });
        });
    });
    mountEl.querySelectorAll('[data-hvaws-collapse]').forEach((hdr) => {
        hdr.addEventListener('click', () => {
            const key = hdr.getAttribute('data-hvaws-collapse');
            const body = q(`[data-hvaws-collapse-body="${key}"]`);
            if (!body) return;
            body.hidden = !body.hidden;
            const mark = hdr.querySelector('[data-hvaws-collapse-mark]');
            if (mark) mark.textContent = body.hidden ? '▸' : '▾';
        });
    });

    q('[data-hvaws-pos-step]').addEventListener('change', (ev) => { posStep = Number(ev.target.value) || 1; });
    q('[data-hvaws-rot-step]').addEventListener('change', (ev) => { rotStep = Number(ev.target.value) || 5; });
    q('[data-hvaws-all]').addEventListener('change', (ev) => { applyAll = Boolean(ev.target.checked); });

    inspectorEl.addEventListener('change', (ev) => {
        const el = ev.target;
        if (!el || !el.getAttribute) return;
        const posAxis = el.getAttribute('data-hvaws-pos');
        const rotAxis = el.getAttribute('data-hvaws-rot');
        const sclAxis = el.getAttribute('data-hvaws-scl');
        const pivAxis = el.getAttribute('data-hvaws-pivot');
        const cellIdx = el.getAttribute('data-hvaws-cell');
        if (posAxis !== null) setPosition(Number(posAxis), _vxlvHwsParseNumber(el.value));
        else if (rotAxis !== null) setEuler(Number(rotAxis), _vxlvHwsParseNumber(el.value));
        else if (sclAxis !== null) setScale(Number(sclAxis), _vxlvHwsParseNumber(el.value));
        else if (cellIdx !== null) setCell(Number(cellIdx), _vxlvHwsParseNumber(el.value));
        else if (pivAxis !== null) {
            const v = _vxlvHwsParseNumber(el.value);
            const cur = getActiveAnchorHva(selSec) || [0, 0, 0];
            cur[Number(pivAxis)] = Number.isFinite(v) ? v : 0;
            const sc = getSectionTranslationScale(selSec);
            setPinnedAnchor([cur[0] * sc, cur[1] * sc, cur[2] * sc], null);
            el.value = _vxlvHwsFmt(cur[Number(pivAxis)], 4);
        }
    });
    inspectorEl.addEventListener('input', (ev) => {
        const el = ev.target;
        if (!el || !el.getAttribute) return;
        const rangeAxis = el.getAttribute('data-hvaws-rot-range');
        if (rangeAxis !== null) setEuler(Number(rangeAxis), Number(el.value));
    });
    inspectorEl.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button');
        if (!btn) return;
        const posNudge = btn.getAttribute('data-hvaws-pos-nudge');
        const posZero = btn.getAttribute('data-hvaws-pos-zero');
        const rotNudge = btn.getAttribute('data-hvaws-rot-nudge');
        const rotZero = btn.getAttribute('data-hvaws-rot-zero');
        if (posNudge !== null) {
            const [axis, dir] = posNudge.split(':').map(Number);
            nudgePosition(axis, dir);
        } else if (posZero !== null) {
            setPosition(Number(posZero), 0);
        } else if (rotNudge !== null) {
            const [axis, dir] = rotNudge.split(':').map(Number);
            nudgeRotation(axis, dir);
        } else if (rotZero !== null) {
            setEuler(Number(rotZero), 0);
        }
    });

    mountEl.querySelectorAll('[data-hvaws-act]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const act = btn.getAttribute('data-hvaws-act');
            if (act === 'copy-pose') {
                const m = currentMatrix();
                if (!m) return;
                poseClip = m.slice(0, 12);
                syncChrome();
                showNotification(t('hva_copied_mat'), 'info', 1400);
            } else if (act === 'paste-pose') {
                if (!poseClip) return;
                const clip = poseClip.slice(0, 12);
                mutateSection('', () => clip.slice());
            } else if (act === 'reset-pose') {
                mutateSection('', () => _VXLV_HWS_IDENTITY.slice());
            } else if (act === 'reset-scale') {
                resetScale();
            } else if (act === 'copy-matrix') {
                const m = currentMatrix();
                if (m) _vxlvCopyTextToClipboard(_vxlvHwsMatrixToTsv(m), t('hva_copied_mat'));
            } else if (act === 'copy-tsv') {
                const hdr = ['frame', 'section', 'name', 'm00', 'm01', 'm02', 'tx', 'm10', 'm11', 'm12', 'ty', 'm20', 'm21', 'm22', 'tz'].join('\t');
                const lines = [hdr];
                for (let f = 0; f < numFrames; f++) {
                    for (let s = 0; s < sectionCount; s++) {
                        const sn = (sections[s] && sections[s].name) || '';
                        lines.push([f, s, sn, ...frames[f][s].map((v) => Number(v).toFixed(6))].join('\t'));
                    }
                }
                _vxlvCopyTextToClipboard(lines.join('\n'), t('hva_copied_tsv'));
            }
        });
    });

    undoBtn.addEventListener('click', performUndo);
    redoBtn.addEventListener('click', performRedo);
    revertBtn.addEventListener('click', performRevert);
    saveBtn.addEventListener('click', () => { performSave(); });

    rootEl.addEventListener('keydown', (ev) => {
        const tag = ev.target && ev.target.tagName ? ev.target.tagName.toUpperCase() : '';
        const inText = tag === 'SELECT' || (tag === 'INPUT' && ev.target.type !== 'range' && ev.target.type !== 'checkbox');
        const key = String(ev.key || '').toLowerCase();
        if (key === 'escape') {
            if (gizmoDrag) {
                ev.preventDefault();
                cancelGizmoDrag();
                return;
            }
            if (pickingPin) {
                ev.preventDefault();
                setPickingPin(false);
                return;
            }
        }
        if (!(ev.ctrlKey || ev.metaKey)) {
            if (!inText && !ev.altKey) {
                if (key === 'q') { ev.preventDefault(); setGizmoMode('orbit'); }
                else if (key === 'w') { ev.preventDefault(); setGizmoMode('move'); }
                else if (key === 'e') { ev.preventDefault(); setGizmoMode('rotate'); }
                else if (key === 'p') {
                    ev.preventDefault();
                    if (ev.shiftKey) clearPinnedAnchor(true);
                    else togglePinPickMode();
                }
            }
            return;
        }
        if (key === 's') {
            ev.preventDefault();
            performSave();
        } else if (!inText && key === 'z') {
            ev.preventDefault();
            if (ev.shiftKey) performRedo();
            else performUndo();
        } else if (!inText && key === 'y') {
            ev.preventDefault();
            performRedo();
        }
    });

    renderSectionList();
    renderTimeline();
    syncAllUi();
    syncAnchorUi();
    refreshTooltips(mountEl);
    syncGizmoModeUi();
    renderer.render();
    requestAnimationFrame(() => {
        if (!isStale()) {
            renderer.resize();
            syncGizmoModeUi();
        }
    });
}

/* ==========================================================================
   INTERACTIVE VPL LIGHTING & PALETTE LOOKUP EDITOR
   ========================================================================== */

const _VXLV_VPL_MAX_UNDO = 50;
const _VXLV_VPL_AUTO_APPLY_MS = 120;
const _VXLV_VPL_CURVE_DEFAULT_MAX_Y = 3.6;
const _VXLV_VPL_SPHERE_SIZE = 128;
const _VXLV_VPL_SPHERE_RADIUS = 56;
const _VXLV_VPL_PRESETS = [
    { id: 'vanilla_ra2', key: 'vple_preset_vanilla_ra2', ambient: 0.6, diffuse: 0.8, specular: 1.2, isIdentity: false },
    { id: 'high_contrast', key: 'vple_preset_high_contrast', ambient: 0.35, diffuse: 0.95, specular: 1.5, isIdentity: false },
    { id: 'bright_matte', key: 'vple_preset_bright_matte', ambient: 0.75, diffuse: 0.75, specular: 0.35, isIdentity: false },
    { id: 'metallic_gloss', key: 'vple_preset_metallic_gloss', ambient: 0.45, diffuse: 0.85, specular: 1.8, isIdentity: false },
    { id: 'unlit_glow', key: 'vple_preset_unlit_glow', ambient: 1.0, diffuse: 0.0, specular: 0.0, isIdentity: false },
    { id: 'identity', key: 'vple_preset_identity', ambient: 1.0, diffuse: 0.0, specular: 0.0, isIdentity: true }
];

let _vxlvSpherePrecomp = null;

function _vxlvGetSpherePrecomp() {
    if (_vxlvSpherePrecomp) return _vxlvSpherePrecomp;
    const size = _VXLV_VPL_SPHERE_SIZE;
    const half = (size - 1) * 0.5;
    const rad = _VXLV_VPL_SPHERE_RADIUS;
    const invRad = 1 / rad;
    const count = size * size;
    const mask = new Uint8Array(count);
    const nx = new Float32Array(count);
    const ny = new Float32Array(count);
    const nz = new Float32Array(count);
    const zone = new Uint8Array(count);
    const shade = new Float32Array(count);

    for (let py = 0; py < size; py++) {
        const dy = (half - py) * invRad;
        for (let px = 0; px < size; px++) {
            const dx = (px - half) * invRad;
            const d2 = dx * dx + dy * dy;
            const idx = py * size + px;
            if (d2 > 1.0) {
                if (d2 <= 1.055) mask[idx] = 2;
                continue;
            }
            const dz = Math.sqrt(Math.max(0, 1.0 - d2));
            mask[idx] = 1;
            nx[idx] = dx;
            ny[idx] = dy;
            nz[idx] = dz;
            if (Math.abs(dy) < 0.24) {
                zone[idx] = 1;
            } else if (dy >= 0.24) {
                zone[idx] = 0;
            } else {
                zone[idx] = 2;
            }
            shade[idx] = Math.max(0, Math.min(1, 0.5 + dx * 0.18 + dy * 0.12));
        }
    }
    _vxlvSpherePrecomp = { size, mask, nx, ny, nz, zone, shade };
    return _vxlvSpherePrecomp;
}

function _vxlvComputeSectionEffector(sectionIdx, sectionCount, ambient, diffuse, specular) {
    if (sectionCount <= 0) return ambient;
    const f = sectionIdx / (sectionCount / 2);
    if (f < 1) {
        return ambient + f * diffuse;
    }
    return ambient + diffuse + (f - 1) * (diffuse + specular);
}

function _vxlvClonePaletteRgb8(src) {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = src && src[i];
        out[i] = Array.isArray(c) && c.length >= 3
            ? [
                Math.max(0, Math.min(255, Math.round(Number(c[0]) || 0))),
                Math.max(0, Math.min(255, Math.round(Number(c[1]) || 0))),
                Math.max(0, Math.min(255, Math.round(Number(c[2]) || 0)))
            ]
            : [0, 0, 0];
    }
    return out;
}

function _vxlvApplyVplRemap(basePal, remapRgb, remapStart, remapEnd) {
    const rStart = Math.max(0, Math.min(255, Math.floor(Number(remapStart) || 0)));
    const rEnd = Math.max(rStart, Math.min(255, Math.floor(Number(remapEnd) || 0)));
    if (!Array.isArray(remapRgb) || remapRgb.length < 3) {
        return _vxlvClonePaletteRgb8(basePal);
    }
    if (rStart === 16 && rEnd === 31) {
        return vxlApplyRemapToPalette(basePal, remapRgb);
    }
    const out = _vxlvClonePaletteRgb8(basePal);
    const len = rEnd - rStart + 1;
    let maxLum = 1;
    const lums = new Float32Array(len);
    for (let k = 0; k < len; k++) {
        const c = out[rStart + k];
        const l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
        lums[k] = l;
        if (l > maxLum) maxLum = l;
    }
    const tr = Number(remapRgb[0]) || 0;
    const tg = Number(remapRgb[1]) || 0;
    const tb = Number(remapRgb[2]) || 0;
    for (let k = 0; k < len; k++) {
        const ratio = Math.max(0.08, Math.min(1.0, lums[k] / maxLum));
        out[rStart + k] = [
            Math.max(0, Math.min(255, Math.round(tr * ratio))),
            Math.max(0, Math.min(255, Math.round(tg * ratio))),
            Math.max(0, Math.min(255, Math.round(tb * ratio)))
        ];
    }
    return out;
}

function _vxlvEnsureVplExt(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return 'voxels.vpl';
    return /\.vpl$/i.test(trimmed) ? trimmed : `${trimmed}.vpl`;
}

function _vxlvBuildTargetForLocation(loc, fileName, entryId = 0) {
    if (!loc) return null;
    if (isMixLocation(loc)) {
        const chain = Array.isArray(loc.nestedChain)
            ? loc.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
            : [];
        return {
            kind: 'mixEntry',
            rootPath: loc.rootPath,
            nestedChain: chain,
            entryId: Number(entryId) >>> 0,
            entryName: String(fileName || '')
        };
    }
    return {
        kind: 'disk',
        path: joinDiskPath(loc.path, String(fileName || ''))
    };
}

function _vxlvFindExpectedGeneration(destLocation, fallbackPane = null) {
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

async function _vxlvResolveVplSaveOutcome(res, pane) {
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
    return { outcome: 'ok', alreadyNotified: false };
}

function _vxlvPickNeutralSampleIdx(pal, remapStart, remapEnd, targetLum) {
    let bestIdx = 1;
    let bestScore = Infinity;
    for (let i = 1; i < 256; i++) {
        if (i >= remapStart && i <= remapEnd) continue;
        const c = pal[i] || [0, 0, 0];
        const l = (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
        if (l < 0.08 || l > 0.96) continue;
        const mean = (c[0] + c[1] + c[2]) / 3;
        const sat = (Math.abs(c[0] - mean) + Math.abs(c[1] - mean) + Math.abs(c[2] - mean)) / 255;
        const score = Math.abs(l - targetLum) * 2.2 + sat * 0.6;
        if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }
    return bestIdx;
}

function _vxlvPickChromaticSampleIdx(pal, remapStart, remapEnd) {
    let bestIdx = 1;
    let bestScore = -1;
    for (let i = 1; i < 256; i++) {
        if (i >= remapStart && i <= remapEnd) continue;
        const c = pal[i] || [0, 0, 0];
        const l = (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
        if (l < 0.25 || l > 0.82) continue;
        const maxC = Math.max(c[0], c[1], c[2]);
        const minC = Math.min(c[0], c[1], c[2]);
        const chroma = (maxC - minC) / 255;
        const score = chroma - Math.abs(l - 0.52) * 0.35;
        if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }
    return bestScore > 0.12 ? bestIdx : _vxlvPickNeutralSampleIdx(pal, remapStart, remapEnd, 0.55);
}

function _vxlvShowVplSaveAsDialog({ defaultFileName, defaultDestLocation, partnerLocation }) {
    const safeDest = defaultDestLocation && isBagLocation(defaultDestLocation)
        ? (defaultDestLocation.parent || null)
        : (defaultDestLocation || null);
    const safePartner = partnerLocation && isBagLocation(partnerLocation)
        ? (partnerLocation.parent || null)
        : (partnerLocation || null);
    const hasDestPicker = !!(safeDest || safePartner);
    const initialName = _vxlvEnsureVplExt(defaultFileName || 'voxels.vpl');

    const dialog = _dlgMountDialog({
        title: t('vple_save_as_title'),
        bodyHtml: `
            <div class="form-row">
                <label class="form-label" for="vxlvVplSaveName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="vxlvVplSaveName" class="input-dark mono" value="${escapeHtml(initialName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${hasDestPicker ? _dlgRenderDestPickerHtml('vxlvVplSa', safeDest, safePartner) : ''}
            <div class="form-row">
                <label class="form-label" for="vxlvVplSaveConflict">${escapeHtml(t('shp_dlg_conflict_label'))}</label>
                <div class="form-control">
                    <select id="vxlvVplSaveConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_shp_dlg_conflict'))}">
                        <option value="rename" selected>${escapeHtml(t('dlg_conflict_act_keep_both'))}</option>
                        <option value="overwrite">${escapeHtml(t('dlg_conflict_act_overwrite'))}</option>
                    </select>
                </div>
            </div>
            <div class="dialog-error-msg" id="vxlvVplSaveErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('txted_btn_save_as'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const nameInput = dialog.querySelector('#vxlvVplSaveName');
        const conflictSel = dialog.querySelector('#vxlvVplSaveConflict');
        const errEl = dialog.querySelector('#vxlvVplSaveErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');
        let getDest = () => safeDest;

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            if (isBagLocation(destLoc)) {
                errEl.textContent = t('txted_bag_readonly_banner');
                btnOk.disabled = true;
                return false;
            }
            const raw = String(nameInput.value || '').trim();
            const candidate = raw ? _vxlvEnsureVplExt(raw) : '';
            const nameErr = _dlgValidateFileName(candidate, { isMixEntry: isMixLocation(destLoc) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        if (hasDestPicker) {
            getDest = _dlgBindDestPicker(dialog, 'vxlvVplSa', safeDest, safePartner, validate);
        }

        const submit = () => {
            if (!validate()) return;
            finish({
                location: cloneLocation(getDest()),
                fileName: _vxlvEnsureVplExt(String(nameInput.value || '').trim()),
                overwrite: conflictSel.value === 'overwrite'
            });
        };

        nameInput.addEventListener('input', validate);
        btnCancel.addEventListener('click', () => finish(null));
        btnOk.addEventListener('click', submit);
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        validate();
        refreshTooltips(dialog);
        setTimeout(() => {
            if (nameInput && document.contains(nameInput)) {
                nameInput.focus();
                const dot = nameInput.value.lastIndexOf('.');
                if (dot > 0) nameInput.setSelectionRange(0, dot);
                else nameInput.select();
            }
        }, 0);
    });
}

async function _vxlvRunCreateNewVpl(pane, seedEntry = null, cachedPalettes = null) {
    if (!pane || !pane.location) return null;
    const palList = Array.isArray(cachedPalettes) && cachedPalettes.length > 0
        ? cachedPalettes.slice()
        : await _vxlvDiscoverPalettesForPane(pane, false);
    const partnerLoc = _vxlvGetPartnerLocation(pane);
    const activePal = _vxlvSelectInitialPalette(palList, pane, null);
    const defaultName = seedEntry && seedEntry.name
        ? `${String(seedEntry.name).replace(/\.vpl$/i, '')}_new.vpl`
        : 'voxels.vpl';

    const cfg = await showCreateVplDialog({
        defaultFileName: defaultName,
        palettes: palList,
        activePalette: activePal,
        defaultDestLocation: pane.location,
        partnerLocation: partnerLoc
    });
    if (!cfg) return null;

    try {
        const res = await api.createNewVplFile({
            paletteTarget: cfg.paletteTarget,
            preset: cfg.preset,
            sectionCount: cfg.sectionCount,
            remapStart: cfg.remapStart,
            remapEnd: cfg.remapEnd,
            isSixBit: cfg.isSixBit,
            dest: cfg.dest,
            expectedDestGeneration: _vxlvFindExpectedGeneration(cfg.dest.location, pane),
            sourcePaneId: pane.id || null
        });
        const resolved = await _vxlvResolveVplSaveOutcome(res, pane);
        if (resolved.outcome !== 'ok') return null;
        const savedName = (res && res.savedName) ? String(res.savedName) : cfg.dest.fileName;
        const newTarget = _vxlvBuildTargetForLocation(cfg.dest.location, savedName, res && res.entryId ? res.entryId : 0);
        if (newTarget) _vxlvVplCache.delete(_vxlvTargetKey(newTarget));
        if (!resolved.alreadyNotified) {
            showNotification(t('vple_created_toast', { name: savedName }), 'success', 2800);
        }
        await _vxlvReloadMatchingPanes(cfg.dest.location, savedName);
        return { savedName, destLocation: cfg.dest.location };
    } catch (err) {
        showNotification(err && err.message ? err.message : t('vple_save_error'), 'error', 4400);
        return null;
    }
}

function _vxlvRenderVplInspector(pane, entry, mountEl, opts = {}) {
    if (!pane || !entry || !mountEl) return () => {};
    const target = _vxlvBuildTarget(pane, entry);
    if (!target) return () => {};
    const rec = _vxlvBeginMount(mountEl, opts);
    _vxlvMountVplInspectorAsync(pane, entry, mountEl, target, rec, opts);
    return () => cleanupVxlInspector(mountEl);
}

async function _vxlvMountVplInspectorAsync(pane, entry, mountEl, initialTarget, rec, opts = {}) {
    const isStale = () => rec.disposed || _vxlvInstances.get(mountEl) !== rec || !document.contains(mountEl);

    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('vpl_loading'))}</div>`;

    const parsed = await _vxlvLoadVplParsed(initialTarget);
    if (isStale()) return;
    if (!parsed) {
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(t('vxl_load_error'))}</div>`;
        return;
    }

    const discoveredPals = await _vxlvDiscoverPalettesForPane(pane, false);
    if (isStale()) return;

    const hasGlobalPal = !!(state.activePalette && state.activePalette.target);
    const globalPalColors = hasGlobalPal ? await _vxlvLoadPaletteColors(state.activePalette) : null;
    if (isStale()) return;

    const secCount = Math.max(1, Number(parsed.sectionCount) || 32);
    const tableLen = secCount * 256;
    let tables = new Uint8Array(tableLen);
    if (parsed.tables && parsed.tables.length > 0) {
        tables.set(parsed.tables.subarray(0, Math.min(tableLen, parsed.tables.length)));
    }
    let paletteRgb8 = _vxlvClonePaletteRgb8(parsed.paletteRgb8);
    let remapStart = Math.max(0, Math.min(255, Math.floor(Number(parsed.remapStart) || 0)));
    let remapEnd = Math.max(remapStart, Math.min(255, Math.floor(Number(parsed.remapEnd) || 0)));
    let isSixBit = Boolean(parsed.isSixBit);
    let embeddedPalTarget = null;
    let palList = Array.isArray(discoveredPals) ? discoveredPals.slice() : [];

    let currentTarget = initialTarget;
    let currentLocation = cloneLocation(pane.location);
    let currentFileName = String(entry.name || 'voxels.vpl');
    let currentByteSize = Number(entry.size || (16 + 768 + tableLen));
    let currentIsBag = isBagLocation(currentLocation);

    let dirty = false;
    let saving = false;
    let generating = false;
    let mutationRev = 0;
    let savedUndoDepth = 0;
    let genSeq = 0;
    let autoApplyTimer = null;
    let lastAutoUndoKey = '';
    let lastAutoUndoAt = 0;

    const undoStack = [];
    const redoStack = [];
    let copiedSection = null;
    let selectedSection = Math.min(secCount - 1, Math.floor(secCount * 0.5));
    let hoverColorIdx = -1;
    let paintMode = false;
    let paintColorIdx = Math.max(1, remapStart);
    let useGlobalPal = false;
    let maskOpen = false;
    let autoApply = false;
    let sphereMode = 'bands';

    let csStart = 1;
    let csEnd = 255;
    let csAmbient = 0.6;
    let csDiffuse = 0.8;
    let csSpecular = 1.2;
    let csSelfRestricted = false;
    let csMetric = 'redmean';
    let customCurve = null;
    const allowedMask = new Uint8Array(256);
    allowedMask.fill(1);

    // Classic top-left directional light vector
    let lightAz = -0.62;
    let lightEl = 0.66;
    let houseRemapId = 'original';
    let houseRemapRgb = null;

    const isActiveVpl = () => !!(_vxlvActiveVplOverride && _vxlvTargetKey(_vxlvActiveVplOverride.target) === _vxlvTargetKey(currentTarget));

    const presetOptionsHtml = _VXLV_VPL_PRESETS.map((p) => (
        `<option value="${escapeHtml(p.id)}"${p.id === 'vanilla_ra2' ? ' selected' : ''}>${escapeHtml(t(p.key))}</option>`
    )).join('');

    const remapSwatchesHtml = SHP_REMAP_SWATCHES.slice(0, 12).map((sw) => {
        const bg = sw.rgb ? `rgb(${sw.rgb[0]},${sw.rgb[1]},${sw.rgb[2]})` : 'linear-gradient(135deg,#64748b 0%,#cbd5e1 100%)';
        const label = sw.labelKey ? t(sw.labelKey) : sw.label;
        return `<button type="button" class="vple-remap-swatch${sw.id === 'original' ? ' active' : ''}" data-vple-house="${escapeHtml(sw.id)}" style="background:${bg};" aria-label="${escapeHtml(label)}" data-tooltip="${escapeHtml(t('tt_vple_house_remap', { color: label }))}"></button>`;
    }).join('');

    const maskCellsHtml = [];
    for (let i = 0; i < 256; i++) {
        maskCellsHtml.push(`<div class="vple-mask-cell" data-vple-mcell="${i}"></div>`);
    }

    mountEl.innerHTML = `
        <div class="vpl-viewer vple-root" data-vple-root tabindex="-1">
            <div class="vpl-viewer-badges">
                <span class="vpl-viewer-badge vpl-viewer-badge-primary">VPL</span>
                <span class="vpl-viewer-badge">${escapeHtml(t('vxl_badge_sections', { count: secCount }))}</span>
                <span class="vpl-viewer-badge" data-vple-badge-remap>${escapeHtml(t('vpl_badge_remap', { start: remapStart, end: remapEnd }))}</span>
                <span class="vpl-viewer-badge" data-vple-badge-bits>${escapeHtml(isSixBit ? t('mv_pal_6bit') : t('mv_pal_8bit'))}</span>
                <span class="vpl-viewer-badge" data-vple-badge-size>${escapeHtml(formatBytes(currentByteSize))}</span>
                <span class="vple-dirty-badge" data-vple-dirty hidden>${escapeHtml(t('txted_unsaved_badge'))}</span>
            </div>

            <div class="vple-toolbar">
                <button type="button" class="media-btn btn-accent" data-vple-save data-tooltip="${escapeHtml(t('tt_txted_save'))}" disabled>${ICONS.save || ''}<span>${escapeHtml(t('txted_btn_save'))}</span></button>
                <button type="button" class="media-btn" data-vple-save-as data-tooltip="${escapeHtml(t('tt_vple_save_as'))}">${ICONS.download || ''}<span>${escapeHtml(t('txted_btn_save_as'))}</span></button>
                <button type="button" class="media-btn" data-vple-new data-tooltip="${escapeHtml(t('tt_vple_new'))}">${ICONS.plus || ''}<span>${escapeHtml(t('vple_btn_new'))}</span></button>
                <button type="button" class="media-btn" data-vple-undo data-tooltip="${escapeHtml(t('tt_txted_undo'))}" disabled>${ICONS.undo || ''}</button>
                <button type="button" class="media-btn" data-vple-redo data-tooltip="${escapeHtml(t('tt_txted_redo'))}" disabled>${ICONS.redo || ''}</button>
                <button type="button" class="media-btn" data-vple-use-active data-tooltip="${escapeHtml(t('tt_vple_use_active'))}">${ICONS.sliders || ''}<span>${escapeHtml(isActiveVpl() ? t('vpl_btn_active_now') : t('vpl_btn_use_active'))}</span></button>
            </div>

            <div class="vple-ro-banner" data-vple-ro-banner${currentIsBag ? '' : ' hidden'}>${escapeHtml(t('txted_bag_readonly_banner'))}</div>

            <div class="vple-section vple-preview-section">
                <div class="vple-preview-layout">
                    <div class="vple-sphere-wrap">
                        <div class="vpl-curve-title">
                            <span>${escapeHtml(t('vple_sphere_title'))}</span>
                            <button type="button" class="vxl-seg-btn" data-vple-sphere-mode data-tooltip="${escapeHtml(t('tt_vple_sphere_mode'))}">${escapeHtml(t('vple_sphere_bands'))}</button>
                        </div>
                        <canvas class="vple-sphere-canvas" data-vple-sphere width="${_VXLV_VPL_SPHERE_SIZE}" height="${_VXLV_VPL_SPHERE_SIZE}"></canvas>
                        <div class="vple-sphere-hint">${escapeHtml(t('vple_sphere_drag_hint'))}</div>
                    </div>
                    <div class="vple-meta-col">
                        <div class="vple-field-group">
                            <span class="vpl-curve-title">${escapeHtml(t('vple_embedded_pal_label'))}</span>
                            ${_dlgRenderPalettePickerHtml({
                                id: `vpleEmbPal_${rec.seq}`,
                                dataAttr: 'data-vple-emb-pal-bar',
                                showBrowse: true,
                                tooltip: t('tt_vple_embedded_pal'),
                                initialName: t('vxl_btn_embedded_pal')
                            })}
                        </div>
                        ${hasGlobalPal ? `
                            <div class="vple-field-inline">
                                <span class="vxl-row-label">${escapeHtml(t('vple_preview_pal_label'))}</span>
                                <div class="vxl-seg-group">
                                    <button type="button" class="vxl-seg-btn active" data-vpl-pal="embedded">${escapeHtml(t('vxl_btn_embedded_pal'))}</button>
                                    <button type="button" class="vxl-seg-btn" data-vpl-pal="active">${escapeHtml(state.activePalette.name)}</button>
                                </div>
                            </div>
                        ` : ''}
                        <div class="vple-field-inline">
                            <span class="vxl-row-label">${escapeHtml(t('shp_remap_label'))}</span>
                            <div class="vple-range-inputs">
                                <input type="number" class="input-dark mono vple-num-sm" data-vple-hdr-rstart min="0" max="255" step="1" value="${remapStart}" aria-label="${escapeHtml(t('vple_remap_start'))}" data-tooltip="${escapeHtml(t('tt_vple_remap_range'))}">
                                <span>–</span>
                                <input type="number" class="input-dark mono vple-num-sm" data-vple-hdr-rend min="0" max="255" step="1" value="${remapEnd}" aria-label="${escapeHtml(t('vple_remap_end'))}" data-tooltip="${escapeHtml(t('tt_vple_remap_range'))}">
                            </div>
                        </div>
                        <div class="vple-field-inline">
                            <span class="vxl-row-label">${escapeHtml(t('vple_bit_depth_label'))}</span>
                            <div class="vxl-seg-group">
                                <button type="button" class="vxl-seg-btn${isSixBit ? ' active' : ''}" data-vple-bits="6" data-tooltip="${escapeHtml(t('tt_vple_bit_depth'))}">${escapeHtml(t('mv_pal_6bit'))}</button>
                                <button type="button" class="vxl-seg-btn${!isSixBit ? ' active' : ''}" data-vple-bits="8" data-tooltip="${escapeHtml(t('tt_vple_bit_depth'))}">${escapeHtml(t('mv_pal_8bit'))}</button>
                            </div>
                        </div>
                        <div class="vple-field-group">
                            <span class="vxl-row-label">${escapeHtml(t('vple_house_color_label'))}</span>
                            <div class="vple-remap-strip">${remapSwatchesHtml}</div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="vple-section">
                <div class="vple-curve-wrap">
                    <div class="vpl-curve-title">
                        <span>${escapeHtml(t('vple_curve_title'))} <span class="vple-curve-tag" data-vple-curve-tag hidden>${escapeHtml(t('vple_curve_custom_tag'))}</span></span>
                        <button type="button" class="vxl-seg-btn" data-vple-curve-reset data-tooltip="${escapeHtml(t('tt_vple_curve_reset'))}" disabled>${escapeHtml(t('vple_btn_reset_curve'))}</button>
                    </div>
                    <canvas class="vple-curve-canvas" data-vpl-curve width="320" height="112"></canvas>
                </div>

                <div class="vple-presets-row">
                    <select class="select-dark vple-preset-select" data-vple-preset aria-label="${escapeHtml(t('vple_preset_label'))}" data-tooltip="${escapeHtml(t('tt_vple_preset'))}">${presetOptionsHtml}</select>
                    <button type="button" class="media-btn" data-vple-apply-preset data-tooltip="${escapeHtml(t('tt_vple_apply_preset'))}">${escapeHtml(t('vple_btn_apply_preset'))}</button>
                </div>

                <div class="vple-presets-row">
                    <span class="vxl-row-label">${escapeHtml(t('vple_color_set_label'))}</span>
                    <button type="button" class="vxl-seg-btn active" data-vple-range="full" data-tooltip="${escapeHtml(t('tt_vple_range_full'))}">${escapeHtml(t('vple_range_full'))}</button>
                    <button type="button" class="vxl-seg-btn" data-vple-range="remap" data-tooltip="${escapeHtml(t('tt_vple_range_remap'))}">${escapeHtml(t('vple_range_remap'))}</button>
                    <button type="button" class="vxl-seg-btn" data-vple-range="grays" data-tooltip="${escapeHtml(t('tt_vple_range_grays'))}">${escapeHtml(t('vple_range_grays'))}</button>
                    <button type="button" class="vxl-seg-btn" data-vple-range="glow" data-tooltip="${escapeHtml(t('tt_vple_range_glow'))}">${escapeHtml(t('vple_range_glow'))}</button>
                </div>

                <div class="vple-controls-grid">
                    <div class="vple-field-inline">
                        <span class="vxl-row-label">${escapeHtml(t('vple_indices_label'))}</span>
                        <div class="vple-range-inputs">
                            <input type="number" class="input-dark mono vple-num-sm" data-vple-cs-start min="0" max="255" step="1" value="${csStart}" aria-label="${escapeHtml(t('vple_remap_start'))}" data-tooltip="${escapeHtml(t('tt_vple_cs_range'))}">
                            <span>–</span>
                            <input type="number" class="input-dark mono vple-num-sm" data-vple-cs-end min="0" max="255" step="1" value="${csEnd}" aria-label="${escapeHtml(t('vple_remap_end'))}" data-tooltip="${escapeHtml(t('tt_vple_cs_range'))}">
                        </div>
                    </div>
                    <div class="vple-field-inline">
                        <span class="vxl-row-label">${escapeHtml(t('vple_metric_label'))}</span>
                        <div class="vxl-seg-group">
                            <button type="button" class="vxl-seg-btn active" data-vple-metric="redmean" data-tooltip="${escapeHtml(t('tt_vple_metric_redmean'))}">${escapeHtml(t('vple_metric_redmean'))}</button>
                            <button type="button" class="vxl-seg-btn" data-vple-metric="rgb" data-tooltip="${escapeHtml(t('tt_vple_metric_rgb'))}">${escapeHtml(t('vple_metric_rgb'))}</button>
                        </div>
                    </div>
                </div>

                <div class="vple-sliders-stack">
                    <label class="vple-slider-row">
                        <span class="vple-slider-lbl">${escapeHtml(t('vxl_light_amb'))}</span>
                        <input type="range" data-vple-sl="ambient" min="0" max="2" step="0.05" value="${csAmbient.toFixed(2)}">
                        <input type="number" class="input-dark mono vple-num-f" data-vple-num="ambient" min="0" max="2" step="0.05" value="${csAmbient.toFixed(2)}">
                    </label>
                    <label class="vple-slider-row">
                        <span class="vple-slider-lbl">${escapeHtml(t('vxl_light_diff'))}</span>
                        <input type="range" data-vple-sl="diffuse" min="0" max="2" step="0.05" value="${csDiffuse.toFixed(2)}">
                        <input type="number" class="input-dark mono vple-num-f" data-vple-num="diffuse" min="0" max="2" step="0.05" value="${csDiffuse.toFixed(2)}">
                    </label>
                    <label class="vple-slider-row">
                        <span class="vple-slider-lbl">${escapeHtml(t('vxl_light_spec'))}</span>
                        <input type="range" data-vple-sl="specular" min="0" max="3" step="0.05" value="${csSpecular.toFixed(2)}">
                        <input type="number" class="input-dark mono vple-num-f" data-vple-num="specular" min="0" max="3" step="0.05" value="${csSpecular.toFixed(2)}">
                    </label>
                </div>

                <div class="vple-presets-row vple-cs-flags">
                    <label class="vple-check-inline" data-tooltip="${escapeHtml(t('tt_vple_self_restricted'))}">
                        <input type="checkbox" data-vple-self-restricted>
                        <span>${escapeHtml(t('vple_self_restricted'))}</span>
                    </label>
                    <button type="button" class="vxl-seg-btn" data-vple-mask-toggle data-tooltip="${escapeHtml(t('tt_vple_mask_toggle'))}">${escapeHtml(t('vple_btn_target_mask'))} (<span data-vple-mask-count>256</span>)</button>
                </div>

                <div class="vple-mask-wrap" data-vple-mask-wrap hidden>
                    <div class="vple-presets-row">
                        <button type="button" class="vxl-seg-btn" data-vple-mask-op="all">${escapeHtml(t('mv_popover_tab_all'))}</button>
                        <button type="button" class="vxl-seg-btn" data-vple-mask-op="none">${escapeHtml(t('shp_ck_none'))}</button>
                        <button type="button" class="vxl-seg-btn" data-vple-mask-op="invert">${escapeHtml(t('tmpv_zgen_invert'))}</button>
                        <button type="button" class="vxl-seg-btn" data-vple-mask-op="range">${escapeHtml(t('vple_mask_range'))}</button>
                        <span class="vple-mask-hint">${escapeHtml(t('vple_mask_hint'))}</span>
                    </div>
                    <div class="vple-mask-grid" data-vple-mask-grid>${maskCellsHtml.join('')}</div>
                </div>

                <div class="vple-presets-row vple-apply-row">
                    <button type="button" class="media-btn btn-accent" data-vple-apply-curve data-tooltip="${escapeHtml(t('tt_vple_apply_curve'))}">${ICONS.sparkles || ''}<span>${escapeHtml(t('vple_btn_apply_curve'))}</span></button>
                    <label class="vple-check-inline" data-tooltip="${escapeHtml(t('tt_vple_auto_apply'))}">
                        <input type="checkbox" data-vple-auto-apply>
                        <span>${escapeHtml(t('vple_auto_apply'))}</span>
                    </label>
                    <span class="vple-gen-status" data-vple-gen-status hidden>${escapeHtml(t('vple_generating'))}</span>
                </div>
            </div>

            <div class="vple-section">
                <div class="vple-matrix-toolbar">
                    <span class="vxl-row-label">${escapeHtml(t('vple_section_label'))}</span>
                    <button type="button" class="vxl-seg-btn" data-vple-sec-prev aria-label="${escapeHtml(t('vple_sec_prev'))}">−</button>
                    <input type="number" class="input-dark mono vple-num-sm" data-vple-sec-idx min="0" max="${secCount - 1}" step="1" value="${selectedSection}" aria-label="${escapeHtml(t('vple_section_label'))}">
                    <button type="button" class="vxl-seg-btn" data-vple-sec-next aria-label="${escapeHtml(t('vple_sec_next'))}">+</button>
                    <button type="button" class="vxl-seg-btn" data-vple-sec-copy data-tooltip="${escapeHtml(t('tt_vple_sec_copy'))}">${escapeHtml(t('menu_copy'))}</button>
                    <button type="button" class="vxl-seg-btn" data-vple-sec-paste data-tooltip="${escapeHtml(t('tt_vple_sec_paste'))}" disabled>${escapeHtml(t('menu_paste'))}</button>
                    <button type="button" class="vxl-seg-btn" data-vple-sec-ident data-tooltip="${escapeHtml(t('tt_vple_sec_ident'))}">${escapeHtml(t('vple_btn_ident_sec'))}</button>
                </div>

                <div class="vple-paint-bar">
                    <button type="button" class="vxl-seg-btn" data-vple-paint-toggle data-tooltip="${escapeHtml(t('tt_vple_paint_mode'))}">${ICONS.edit || ''}<span>${escapeHtml(t('vple_btn_paint'))}</span></button>
                    <span class="vpl-readout-swatch vple-paint-swatch" data-vple-paint-swatch></span>
                    <input type="number" class="input-dark mono vple-num-sm" data-vple-paint-idx min="0" max="255" step="1" value="${paintColorIdx}" aria-label="${escapeHtml(t('vple_paint_index_label'))}" data-tooltip="${escapeHtml(t('tt_vple_paint_idx'))}">
                    <span class="vple-paint-hint">${escapeHtml(t('vple_eyedropper_hint'))}</span>
                </div>

                <div class="vpl-matrix-wrap vple-matrix-stage">
                    <div class="vpl-matrix-axis"><span>#0</span><span>256 × ${secCount}</span><span>#255</span></div>
                    <div class="vple-matrix-canvas-box">
                        <canvas class="vpl-matrix-canvas vple-matrix-canvas" data-vpl-matrix width="256" height="${secCount}"></canvas>
                        <div class="vple-matrix-row-hl" data-vple-row-hl></div>
                    </div>
                </div>

                <div class="vpl-readout-bar" data-vpl-readout>
                    <span class="vpl-readout-swatch" data-vpl-sw-in></span>
                    <span>→</span>
                    <span class="vpl-readout-swatch" data-vpl-sw-out></span>
                    <span data-vpl-readout-txt>${escapeHtml(t('vpl_hover_hint'))}</span>
                </div>
            </div>
        </div>
    `;

    const q = (sel) => mountEl.querySelector(sel);
    const rootEl = q('[data-vple-root]');
    const badgeRemap = q('[data-vple-badge-remap]');
    const badgeBits = q('[data-vple-badge-bits]');
    const badgeSize = q('[data-vple-badge-size]');
    const dirtyBadge = q('[data-vple-dirty]');
    const roBanner = q('[data-vple-ro-banner]');
    const saveBtn = q('[data-vple-save]');
    const saveAsBtn = q('[data-vple-save-as]');
    const newBtn = q('[data-vple-new]');
    const undoBtn = q('[data-vple-undo]');
    const redoBtn = q('[data-vple-redo]');
    const useBtn = q('[data-vple-use-active]');
    const sphereCanvas = q('[data-vple-sphere]');
    const sphereModeBtn = q('[data-vple-sphere-mode]');
    const hdrRStart = q('[data-vple-hdr-rstart]');
    const hdrREnd = q('[data-vple-hdr-rend]');
    const curveCanvas = q('[data-vpl-curve]');
    const curveTag = q('[data-vple-curve-tag]');
    const curveResetBtn = q('[data-vple-curve-reset]');
    const presetSel = q('[data-vple-preset]');
    const applyPresetBtn = q('[data-vple-apply-preset]');
    const csStartInput = q('[data-vple-cs-start]');
    const csEndInput = q('[data-vple-cs-end]');
    const selfRestChk = q('[data-vple-self-restricted]');
    const maskToggleBtn = q('[data-vple-mask-toggle]');
    const maskCountEl = q('[data-vple-mask-count]');
    const maskWrap = q('[data-vple-mask-wrap]');
    const maskGrid = q('[data-vple-mask-grid]');
    const maskCellEls = Array.from(maskGrid ? maskGrid.querySelectorAll('[data-vple-mcell]') : []);
    const applyCurveBtn = q('[data-vple-apply-curve]');
    const autoApplyChk = q('[data-vple-auto-apply]');
    const genStatusEl = q('[data-vple-gen-status]');
    const secPrevBtn = q('[data-vple-sec-prev]');
    const secNextBtn = q('[data-vple-sec-next]');
    const secIdxInput = q('[data-vple-sec-idx]');
    const secCopyBtn = q('[data-vple-sec-copy]');
    const secPasteBtn = q('[data-vple-sec-paste]');
    const secIdentBtn = q('[data-vple-sec-ident]');
    const paintToggleBtn = q('[data-vple-paint-toggle]');
    const paintSwatchEl = q('[data-vple-paint-swatch]');
    const paintIdxInput = q('[data-vple-paint-idx]');
    const matCanvas = q('[data-vpl-matrix]');
    const rowHlEl = q('[data-vple-row-hl]');
    const swIn = q('[data-vpl-sw-in]');
    const swOut = q('[data-vpl-sw-out]');
    const rTxt = q('[data-vpl-readout-txt]');

    const getBasePal = () => (useGlobalPal && globalPalColors) ? globalPalColors : paletteRgb8;
    const getDisplayPal = () => _vxlvApplyVplRemap(getBasePal(), houseRemapRgb, remapStart, remapEnd);
    const lum = (rgb) => (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;

    const makeSnapshot = () => ({
        tables: new Uint8Array(tables),
        paletteRgb8: _vxlvClonePaletteRgb8(paletteRgb8),
        remapStart,
        remapEnd,
        isSixBit,
        embeddedPalTarget
    });

    const restoreSnapshot = (snap) => {
        if (!snap) return;
        tables = new Uint8Array(snap.tables);
        paletteRgb8 = _vxlvClonePaletteRgb8(snap.paletteRgb8);
        remapStart = snap.remapStart;
        remapEnd = snap.remapEnd;
        isSixBit = snap.isSixBit;
        embeddedPalTarget = snap.embeddedPalTarget || null;
        if (hdrRStart) hdrRStart.value = String(remapStart);
        if (hdrREnd) hdrREnd.value = String(remapEnd);
        mountEl.querySelectorAll('[data-vple-bits]').forEach((b) => {
            b.classList.toggle('active', (b.getAttribute('data-vple-bits') === '6') === isSixBit);
        });
        embPalPicker.sync();
    };

    const setDirty = (nextDirty) => {
        const val = Boolean(nextDirty);
        if (dirty !== val) {
            dirty = val;
            vplCtx.dirty = val;
            if (typeof opts.onDirtyChange === 'function') {
                try { opts.onDirtyChange(val); } catch (_) {}
            }
        }
    };

    const pushUndo = (snap = null) => {
        if (undoStack.length < savedUndoDepth) {
            savedUndoDepth = -1;
        }
        undoStack.push(snap || makeSnapshot());
        if (undoStack.length > _VXLV_VPL_MAX_UNDO) {
            undoStack.shift();
            if (savedUndoDepth >= 0) savedUndoDepth--;
        }
        redoStack.length = 0;
        mutationRev++;
        setDirty(undoStack.length !== savedUndoDepth);
    };

    const syncCacheWithLive = (targetObj) => {
        if (!targetObj) return;
        _vxlvVplCache.set(_vxlvTargetKey(targetObj), {
            remapStart,
            remapEnd,
            sectionCount: secCount,
            isSixBit,
            paletteRgb8: _vxlvClonePaletteRgb8(paletteRgb8),
            tables: new Uint8Array(tables)
        });
    };

    const syncChrome = () => {
        if (badgeRemap) badgeRemap.textContent = t('vpl_badge_remap', { start: remapStart, end: remapEnd });
        if (badgeBits) badgeBits.textContent = isSixBit ? t('mv_pal_6bit') : t('mv_pal_8bit');
        if (badgeSize) badgeSize.textContent = formatBytes(currentByteSize);
        if (dirtyBadge) dirtyBadge.hidden = !dirty;
        if (roBanner) roBanner.hidden = !currentIsBag;
        if (saveBtn) saveBtn.disabled = saving || !dirty || currentIsBag;
        if (saveAsBtn) saveAsBtn.disabled = saving;
        if (newBtn) newBtn.disabled = saving;
        if (undoBtn) undoBtn.disabled = saving || undoStack.length === 0;
        if (redoBtn) redoBtn.disabled = saving || redoStack.length === 0;
        if (secPasteBtn) secPasteBtn.disabled = !copiedSection;
        if (secIdxInput) secIdxInput.value = String(selectedSection);
        if (rowHlEl) {
            const pctTop = (selectedSection / secCount) * 100;
            const pctH = (1 / secCount) * 100;
            rowHlEl.style.top = `${pctTop}%`;
            rowHlEl.style.height = `${pctH}%`;
        }
        if (curveTag) curveTag.hidden = !customCurve;
        if (curveResetBtn) curveResetBtn.disabled = !customCurve;
        if (genStatusEl) genStatusEl.hidden = !generating;
        if (applyCurveBtn) applyCurveBtn.disabled = saving;
        if (applyPresetBtn) applyPresetBtn.disabled = saving;
        if (paintToggleBtn) paintToggleBtn.classList.toggle('active', paintMode);
        if (matCanvas) matCanvas.classList.toggle('is-paint-mode', paintMode);
        const pal = getDisplayPal();
        if (paintSwatchEl) paintSwatchEl.style.backgroundColor = _vxlvRgbToHex(pal[paintColorIdx] || [0, 0, 0]);
        if (paintIdxInput) paintIdxInput.value = String(paintColorIdx);
        if (useBtn) {
            const sp = useBtn.querySelector('span');
            if (sp) sp.textContent = isActiveVpl() ? t('vpl_btn_active_now') : t('vpl_btn_use_active');
            useBtn.classList.toggle('active', isActiveVpl());
        }
        if (sphereModeBtn) {
            sphereModeBtn.textContent = sphereMode === 'selected'
                ? t('vple_sphere_selected', { index: hoverColorIdx >= 0 ? hoverColorIdx : paintColorIdx })
                : t('vple_sphere_bands');
        }
        if (maskCountEl) {
            let allowed = 0;
            for (let i = 0; i < 256; i++) {
                if (allowedMask[i]) allowed++;
            }
            maskCountEl.textContent = String(allowed);
        }
        mountEl.querySelectorAll('[data-vple-range]').forEach((btn) => {
            const kind = btn.getAttribute('data-vple-range');
            const match = (kind === 'full' && csStart === 1 && csEnd === 255 && !csSelfRestricted)
                || (kind === 'remap' && csStart === remapStart && csEnd === remapEnd && csSelfRestricted)
                || (kind === 'grays' && csStart === 1 && csEnd === 15 && !csSelfRestricted)
                || (kind === 'glow' && csStart === 240 && csEnd === 255 && !csSelfRestricted && csAmbient === 1 && csDiffuse === 0 && csSpecular === 0);
            btn.classList.toggle('active', match);
        });
    };

    const refreshMaskGridColors = () => {
        const pal = getDisplayPal();
        for (let i = 0; i < 256; i++) {
            const cell = maskCellEls[i];
            if (!cell) continue;
            const c = pal[i] || [0, 0, 0];
            cell.style.backgroundColor = `rgb(${c[0]},${c[1]},${c[2]})`;
            cell.classList.toggle('is-excluded', !allowedMask[i]);
            cell.classList.toggle('is-in-range', i >= csStart && i <= csEnd);
        }
    };

    const drawMatrix = () => {
        if (!matCanvas) return;
        const ctx = matCanvas.getContext('2d');
        if (!ctx) return;
        const pal = getDisplayPal();
        const img = ctx.createImageData(256, secCount);
        for (let s = 0; s < secCount; s++) {
            const rowOff = s * 256;
            for (let i = 0; i < 256; i++) {
                const mapped = tables[rowOff + i] || 0;
                const rgb = pal[mapped] || [0, 0, 0];
                const o = (rowOff + i) * 4;
                img.data[o] = rgb[0];
                img.data[o + 1] = rgb[1];
                img.data[o + 2] = rgb[2];
                img.data[o + 3] = 255;
            }
        }
        ctx.putImageData(img, 0, 0);
    };

    const getCurveMaxY = () => {
        let peak = _VXLV_VPL_CURVE_DEFAULT_MAX_Y;
        for (let s = 0; s < secCount; s++) {
            const fv = _vxlvComputeSectionEffector(s, secCount, csAmbient, csDiffuse, csSpecular);
            if (fv > peak) peak = fv;
            if (customCurve && customCurve[s] > peak) peak = customCurve[s];
        }
        return Math.min(8.0, Math.ceil(peak * 2) / 2);
    };

    const drawCurve = () => {
        if (!curveCanvas) return;
        const ctx = curveCanvas.getContext('2d');
        if (!ctx) return;
        const dpr = getDevicePixelRatio();
        const w = Math.max(80, Math.round(curveCanvas.clientWidth || 320));
        const h = Math.max(40, Math.round(curveCanvas.clientHeight || 112));
        const physW = Math.max(1, Math.round(w * dpr));
        const physH = Math.max(1, Math.round(h * dpr));
        if (curveCanvas.width !== physW || curveCanvas.height !== physH) {
            curveCanvas.width = physW;
            curveCanvas.height = physH;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const padX = 8;
        const padY = 8;
        const innerW = Math.max(1, w - padX * 2);
        const innerH = Math.max(1, h - padY * 2);
        const maxY = getCurveMaxY();
        const pal = getDisplayPal();

        const secToX = (s) => (secCount > 1 ? padX + (s / (secCount - 1)) * innerW : w * 0.5);
        const valToY = (v) => padY + (1 - Math.max(0, Math.min(maxY, v)) / maxY) * innerH;

        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = '#0b0e17';
        ctx.fillRect(0, 0, w, h);

        // Selected matrix section vertical band
        const selX = secToX(selectedSection);
        const bandW = Math.max(4, innerW / Math.max(1, secCount));
        ctx.fillStyle = 'rgba(0, 255, 170, 0.10)';
        ctx.fillRect(selX - bandW * 0.5, 0, bandW, h);

        // Horizontal effector reference lines
        ctx.lineWidth = 1;
        for (let v = 0.5; v <= maxY; v += 0.5) {
            const isUnit = Math.abs(v - 1.0) < 0.001;
            const isMajor = Math.abs(v - Math.round(v)) < 0.001;
            if (!isMajor && !isUnit) continue;
            const y = Math.round(valToY(v)) + 0.5;
            ctx.strokeStyle = isUnit ? 'rgba(148, 163, 184, 0.36)' : 'rgba(148, 163, 184, 0.14)';
            ctx.setLineDash(isUnit ? [4, 3] : []);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.stroke();
        }
        ctx.setLineDash([]);

        // Midpoint knee vertical line (diffuse to specular transition)
        if (secCount > 1) {
            const midX = Math.round(secToX(secCount * 0.5)) + 0.5;
            ctx.strokeStyle = 'rgba(99, 179, 237, 0.25)';
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(midX, 0);
            ctx.lineTo(midX, h);
            ctx.stroke();
            ctx.setLineDash([]);
        }

        // Mean output luminance across non-zero indices
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.65)';
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        for (let s = 0; s < secCount; s++) {
            let sum = 0;
            const rowOff = s * 256;
            for (let i = 1; i < 256; i++) sum += lum(pal[tables[rowOff + i] || 0] || [0, 0, 0]);
            const x = secToX(s);
            const y = padY + (1 - (sum / 255)) * innerH;
            if (s === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        }
        ctx.stroke();

        // Hovered palette entry output luminance
        if (hoverColorIdx >= 0 && hoverColorIdx <= 255) {
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            for (let s = 0; s < secCount; s++) {
                const v = lum(pal[tables[s * 256 + hoverColorIdx] || 0] || [0, 0, 0]);
                const x = secToX(s);
                const y = padY + (1 - v) * innerH;
                if (s === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.stroke();
        }

        // Dashed formula baseline when custom curve override is active
        if (customCurve) {
            ctx.strokeStyle = 'rgba(236, 201, 75, 0.45)';
            ctx.lineWidth = 1.25;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            for (let s = 0; s < secCount; s++) {
                const fv = _vxlvComputeSectionEffector(s, secCount, csAmbient, csDiffuse, csSpecular);
                const x = secToX(s);
                const y = valToY(fv);
                if (s === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.stroke();
            ctx.setLineDash([]);
        }

        // Active lighting effector curve
        ctx.strokeStyle = customCurve ? '#ecc94b' : '#00ffaa';
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let s = 0; s < secCount; s++) {
            const ev = customCurve ? customCurve[s] : _vxlvComputeSectionEffector(s, secCount, csAmbient, csDiffuse, csSpecular);
            const x = secToX(s);
            const y = valToY(ev);
            if (s === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        }
        ctx.stroke();

        // Control point dots
        const dotR = secCount <= 36 ? 2.1 : 1.5;
        ctx.fillStyle = customCurve ? '#faf089' : '#6ee7b7';
        for (let s = 0; s < secCount; s++) {
            const ev = customCurve ? customCurve[s] : _vxlvComputeSectionEffector(s, secCount, csAmbient, csDiffuse, csSpecular);
            const x = secToX(s);
            const y = valToY(ev);
            ctx.beginPath();
            ctx.arc(x, y, s === selectedSection ? dotR + 1.1 : dotR, 0, Math.PI * 2);
            ctx.fill();
        }

        // Compact axis scale labels
        ctx.fillStyle = 'rgba(148, 163, 184, 0.75)';
        ctx.font = '9px monospace';
        ctx.fillText(`${maxY.toFixed(1)}×`, 3, 10);
        ctx.fillText('1.0×', 3, Math.max(18, Math.min(h - 4, valToY(1.0) - 2)));
    };

    const drawSphere = () => {
        if (!sphereCanvas) return;
        const ctx = sphereCanvas.getContext('2d');
        if (!ctx) return;
        const pre = _vxlvGetSpherePrecomp();
        const size = pre.size;
        const pal = getDisplayPal();
        const img = ctx.createImageData(size, size);
        const data = img.data;

        const cosEl = Math.cos(lightEl);
        const lx = Math.sin(lightAz) * cosEl;
        const ly = Math.sin(lightEl);
        const lz = Math.cos(lightAz) * cosEl;

        // Half vector between light direction and front camera view (0, 0, 1)
        let hx = lx;
        let hy = ly;
        let hz = lz + 1.0;
        const hLen = Math.hypot(hx, hy, hz) || 1.0;
        hx /= hLen;
        hy /= hLen;
        hz /= hLen;

        const secScale = secCount === 32 ? 16 : (secCount * 0.5);
        const maxSec = secCount - 1;
        const topIdx = _vxlvPickChromaticSampleIdx(pal, remapStart, remapEnd);
        const botIdx = _vxlvPickNeutralSampleIdx(pal, remapStart, remapEnd, 0.52);
        const remapMidIdx = Math.max(0, Math.min(255, remapStart + Math.floor((remapEnd - remapStart) * 0.3)));
        const solidIdx = Math.max(0, Math.min(255, hoverColorIdx >= 0 ? hoverColorIdx : paintColorIdx));
        const useSolid = sphereMode === 'selected';

        const count = size * size;
        for (let p = 0; p < count; p++) {
            const o = p * 4;
            const m = pre.mask[p];
            if (m === 0) {
                data[o] = 9;
                data[o + 1] = 12;
                data[o + 2] = 20;
                data[o + 3] = 255;
                continue;
            }
            if (m === 2) {
                data[o] = 36;
                data[o + 1] = 46;
                data[o + 2] = 64;
                data[o + 3] = 255;
                continue;
            }
            const nx = pre.nx[p];
            const ny = pre.ny[p];
            const nz = pre.nz[p];
            const f1 = nx * lx + ny * ly + nz * lz;
            const ndoth = nx * hx + ny * hy + nz * hz;
            const f2 = ndoth / (3.0 - 2.0 * ndoth);
            const rawSec = secScale * (Math.max(0, f1) + Math.max(0, f2));
            const sIdx = Math.max(0, Math.min(maxSec, Math.floor(rawSec)));

            let baseIdx = solidIdx;
            if (!useSolid) {
                const z = pre.zone[p];
                if (z === 1) baseIdx = remapMidIdx;
                else if (z === 0) baseIdx = topIdx;
                else baseIdx = botIdx;
            }
            const mapped = tables[sIdx * 256 + baseIdx] || 0;
            const rgb = pal[mapped] || [0, 0, 0];
            data[o] = rgb[0];
            data[o + 1] = rgb[1];
            data[o + 2] = rgb[2];
            data[o + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);

        // Subtle light-direction pip on the sphere surface
        if (lz > -0.15) {
            const px = (size - 1) * 0.5 + lx * _VXLV_VPL_SPHERE_RADIUS * 0.9;
            const py = (size - 1) * 0.5 - ly * _VXLV_VPL_SPHERE_RADIUS * 0.9;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.7)';
            ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
            ctx.lineWidth = 1.25;
            ctx.beginPath();
            ctx.arc(px, py, 2.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
        }
    };

    const redrawAll = () => {
        drawMatrix();
        drawCurve();
        drawSphere();
        refreshMaskGridColors();
        syncChrome();
    };

    const buildColorSetSpec = (startVal, endVal, selfRest, includeCustom) => {
        const s = Math.max(0, Math.min(255, Math.floor(Number(startVal) || 0)));
        const e = Math.max(s, Math.min(255, Math.floor(Number(endVal) || 0)));
        let maskArr = null;
        if (!selfRest) {
            let anyExcluded = false;
            for (let i = 0; i < 256; i++) {
                if (!allowedMask[i]) {
                    anyExcluded = true;
                    break;
                }
            }
            if (anyExcluded) {
                maskArr = new Array(256);
                for (let i = 0; i < 256; i++) maskArr[i] = Boolean(allowedMask[i]);
            }
        }
        const spec = {
            start: s,
            end: e,
            ambient: csAmbient,
            diffuse: csDiffuse,
            specular: csSpecular,
            selfRestricted: Boolean(selfRest),
            distanceMetric: csMetric
        };
        if (maskArr) spec.allowedMask = maskArr;
        if (includeCustom && customCurve && customCurve.length === secCount) {
            spec.customCurve = Array.from(customCurve);
        }
        return spec;
    };

    const runGenerateTables = async (colorSets, { preserveExisting = true, coalesceKey = '' } = {}) => {
        const mySeq = ++genSeq;
        generating = true;
        syncChrome();
        const palTargetForGen = embeddedPalTarget
            || (useGlobalPal && state.activePalette && state.activePalette.target ? state.activePalette.target : null);
        const beforeSnap = makeSnapshot();

        try {
            const buf = await api.generateVplTables({
                baseVplTarget: palTargetForGen ? null : currentTarget,
                paletteTarget: palTargetForGen,
                sectionCount: secCount,
                remapStart,
                remapEnd,
                isSixBit,
                colorSets,
                existingTables: preserveExisting ? Array.from(tables) : null
            });
            if (isStale() || mySeq !== genSeq) return false;
            const nextParsed = vxlParseVplBinary(buf);
            if (!nextParsed || !nextParsed.tables || nextParsed.tables.length < tableLen) {
                throw new Error(t('vple_generate_error'));
            }
            const nextTables = nextParsed.tables.subarray(0, tableLen);
            let changed = false;
            for (let i = 0; i < tableLen; i++) {
                if (tables[i] !== nextTables[i]) {
                    changed = true;
                    break;
                }
            }
            if (changed) {
                const now = Date.now();
                const shouldCoalesce = Boolean(
                    coalesceKey
                    && coalesceKey === lastAutoUndoKey
                    && (now - lastAutoUndoAt) < 900
                    && undoStack.length > 0
                );
                if (!shouldCoalesce) {
                    pushUndo(beforeSnap);
                } else {
                    if (undoStack.length <= savedUndoDepth) {
                        savedUndoDepth = -1;
                    }
                    redoStack.length = 0;
                    mutationRev++;
                    setDirty(true);
                }
                lastAutoUndoKey = coalesceKey;
                lastAutoUndoAt = now;
                tables.set(nextTables);
                if (isActiveVpl()) syncCacheWithLive(currentTarget);
            }
            return true;
        } catch (err) {
            if (!isStale() && mySeq === genSeq) {
                showNotification(err && err.message ? err.message : t('vple_generate_error'), 'error', 4000);
            }
            return false;
        } finally {
            if (!isStale() && mySeq === genSeq) {
                generating = false;
                redrawAll();
            }
        }
    };

    const scheduleAutoApply = (coalesceKey = 'curve') => {
        if (!autoApply) return;
        if (autoApplyTimer) clearTimeout(autoApplyTimer);
        autoApplyTimer = setTimeout(() => {
            autoApplyTimer = null;
            if (isStale() || !autoApply) return;
            runGenerateTables([buildColorSetSpec(csStart, csEnd, csSelfRestricted, true)], {
                preserveExisting: true,
                coalesceKey
            });
        }, _VXLV_VPL_AUTO_APPLY_MS);
    };

    const performUndo = () => {
        if (saving || undoStack.length === 0) return false;
        lastAutoUndoKey = '';
        redoStack.push(makeSnapshot());
        const prev = undoStack.pop();
        restoreSnapshot(prev);
        mutationRev++;
        setDirty(undoStack.length !== savedUndoDepth);
        if (isActiveVpl()) syncCacheWithLive(currentTarget);
        redrawAll();
        return true;
    };

    const performRedo = () => {
        if (saving || redoStack.length === 0) return false;
        lastAutoUndoKey = '';
        undoStack.push(makeSnapshot());
        const next = redoStack.pop();
        restoreSnapshot(next);
        mutationRev++;
        setDirty(undoStack.length !== savedUndoDepth);
        if (isActiveVpl()) syncCacheWithLive(currentTarget);
        redrawAll();
        return true;
    };

    const performSaveInPlace = async () => {
        if (isStale() || saving || !dirty) return false;
        if (currentIsBag || !currentLocation) {
            showNotification(t('txted_bag_readonly_banner'), 'warning', 3600);
            return false;
        }
        saving = true;
        const saveStartRev = mutationRev;
        const palPayload = _vxlvClonePaletteRgb8(paletteRgb8);
        const tablesPayload = Array.from(tables);
        syncChrome();

        try {
            const res = await api.saveVplFile({
                remapStart,
                remapEnd,
                sectionCount: secCount,
                isSixBit,
                paletteRgb8: palPayload,
                tables: tablesPayload,
                dest: {
                    location: cloneLocation(currentLocation),
                    fileName: currentFileName,
                    overwrite: true
                },
                expectedDestGeneration: _vxlvFindExpectedGeneration(currentLocation, pane),
                sourcePaneId: pane && pane.id ? pane.id : null
            });
            const resolved = await _vxlvResolveVplSaveOutcome(res, pane);
            if (resolved.outcome !== 'ok') return false;

            const savedName = (res && res.savedName) ? String(res.savedName) : currentFileName;
            const savedBytes = Number(res && res.byteSize != null ? res.byteSize : (16 + 768 + tableLen));
            const oldKey = _vxlvTargetKey(currentTarget);
            currentFileName = savedName;
            currentByteSize = savedBytes;
            if (res && res.entryId != null && isMixLocation(currentLocation)) {
                currentTarget = _vxlvBuildTargetForLocation(currentLocation, savedName, res.entryId);
            }
            const newKey = _vxlvTargetKey(currentTarget);
            if (oldKey !== newKey) _vxlvVplCache.delete(oldKey);
            syncCacheWithLive(currentTarget);

            lastAutoUndoKey = '';
            lastAutoUndoAt = 0;
            if (mutationRev === saveStartRev) {
                savedUndoDepth = undoStack.length;
                embeddedPalTarget = null;
                setDirty(false);
            }
            if (!resolved.alreadyNotified) {
                showNotification(t('vple_saved_toast', { name: savedName }), 'success', 2600);
            }
            await _vxlvReloadMatchingPanes(currentLocation, null);
            return true;
        } catch (err) {
            showNotification(err && err.message ? err.message : t('vple_save_error'), 'error', 4400);
            return false;
        } finally {
            saving = false;
            if (!isStale()) syncChrome();
        }
    };

    const performSaveAs = async () => {
        if (isStale() || saving) return false;
        const dlg = await _vxlvShowVplSaveAsDialog({
            defaultFileName: currentFileName,
            defaultDestLocation: currentLocation,
            partnerLocation: _vxlvGetPartnerLocation(pane)
        });
        if (!dlg || isStale()) return false;

        saving = true;
        const saveStartRev = mutationRev;
        const palPayload = _vxlvClonePaletteRgb8(paletteRgb8);
        const tablesPayload = Array.from(tables);
        syncChrome();

        try {
            const res = await api.saveVplFile({
                remapStart,
                remapEnd,
                sectionCount: secCount,
                isSixBit,
                paletteRgb8: palPayload,
                tables: tablesPayload,
                dest: {
                    location: dlg.location,
                    fileName: dlg.fileName,
                    overwrite: dlg.overwrite
                },
                expectedDestGeneration: _vxlvFindExpectedGeneration(dlg.location, pane),
                sourcePaneId: pane && pane.id ? pane.id : null
            });
            const resolved = await _vxlvResolveVplSaveOutcome(res, pane);
            if (resolved.outcome !== 'ok') return false;

            const savedName = (res && res.savedName) ? String(res.savedName) : dlg.fileName;
            const savedBytes = Number(res && res.byteSize != null ? res.byteSize : (16 + 768 + tableLen));
            const sameLoc = locationsEqual(dlg.location, currentLocation);
            currentLocation = cloneLocation(dlg.location);
            currentIsBag = false;
            currentFileName = savedName;
            currentByteSize = savedBytes;
            currentTarget = _vxlvBuildTargetForLocation(currentLocation, savedName, res && res.entryId ? res.entryId : 0);
            syncCacheWithLive(currentTarget);

            lastAutoUndoKey = '';
            lastAutoUndoAt = 0;
            if (mutationRev === saveStartRev) {
                savedUndoDepth = undoStack.length;
                embeddedPalTarget = null;
                setDirty(false);
            }
            if (!resolved.alreadyNotified) {
                showNotification(t('vple_saved_toast', { name: savedName }), 'success', 2600);
            }
            await _vxlvReloadMatchingPanes(currentLocation, sameLoc ? savedName : null);
            return true;
        } catch (err) {
            showNotification(err && err.message ? err.message : t('vple_save_error'), 'error', 4400);
            return false;
        } finally {
            saving = false;
            if (!isStale()) syncChrome();
        }
    };

    const embPalPicker = _dlgBindPalettePicker({
        dialog: document.body,
        barEl: q('[data-vple-emb-pal-bar]'),
        getPalettes: () => palList,
        setPalettes: (next) => { palList = Array.isArray(next) ? next : palList; },
        initialPalette: null,
        emptyLabel: t('vxl_btn_embedded_pal'),
        defaultTooltip: t('tt_vple_embedded_pal'),
        discoverLocation: currentIsBag ? (currentLocation.parent || null) : currentLocation,
        partnerLocation: _vxlvGetPartnerLocation(pane),
        getStripColors: () => paletteRgb8,
        onChange: async (picked) => {
            if (!picked || !picked.target || isStale()) return;
            try {
                const cols = await _vxlvLoadPaletteColors(picked);
                if (isStale()) return;
                pushUndo();
                paletteRgb8 = _vxlvClonePaletteRgb8(cols);
                embeddedPalTarget = picked.target;
                embPalPicker.sync();
                if (isActiveVpl()) syncCacheWithLive(currentTarget);
                redrawAll();
                showNotification(t('vple_pal_replaced_toast', { name: picked.name || t('vxl_btn_embedded_pal') }), 'success', 2200);
                scheduleAutoApply('emb-pal');
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 3600);
            }
        }
    });

    const vplCtx = {
        kind: 'vpl',
        dirty: false,
        save: performSaveInPlace
    };
    rec.ctx = vplCtx;

    if (typeof opts.onRegisterDirtyCheck === 'function') {
        try { opts.onRegisterDirtyCheck(() => Boolean(!rec.disposed && vplCtx.dirty)); } catch (_) {}
    }

    // Toolbar handlers
    if (saveBtn) saveBtn.addEventListener('click', () => { performSaveInPlace(); });
    if (saveAsBtn) saveAsBtn.addEventListener('click', () => { performSaveAs(); });
    if (newBtn) newBtn.addEventListener('click', () => { _vxlvRunCreateNewVpl(pane, { name: currentFileName }, palList); });
    if (undoBtn) undoBtn.addEventListener('click', () => { performUndo(); });
    if (redoBtn) redoBtn.addEventListener('click', () => { performRedo(); });
    if (useBtn) {
        useBtn.addEventListener('click', () => {
            syncCacheWithLive(currentTarget);
            _vxlvActiveVplOverride = {
                name: currentFileName,
                originLabel: isMixLocation(currentLocation) ? t('mv_origin_current_mix') : t('mv_origin_current_dir'),
                target: currentTarget
            };
            syncChrome();
            showNotification(t('vpl_active_set_toast', { name: currentFileName }), 'success', 2600);
        });
    }

    // Sphere preview drag to rotate light direction
    if (sphereCanvas) {
        let draggingLight = false;
        let lastX = 0;
        let lastY = 0;
        sphereCanvas.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            draggingLight = true;
            lastX = e.clientX;
            lastY = e.clientY;
            try { sphereCanvas.setPointerCapture(e.pointerId); } catch (_) {}
        });
        sphereCanvas.addEventListener('pointermove', (e) => {
            if (!draggingLight) return;
            const dx = e.clientX - lastX;
            const dy = e.clientY - lastY;
            lastX = e.clientX;
            lastY = e.clientY;
            lightAz += dx * 0.022;
            lightEl = Math.max(-1.35, Math.min(1.35, lightEl - dy * 0.022));
            drawSphere();
        });
        const stopDrag = () => { draggingLight = false; };
        sphereCanvas.addEventListener('pointerup', stopDrag);
        sphereCanvas.addEventListener('pointercancel', stopDrag);
    }
    if (sphereModeBtn) {
        sphereModeBtn.addEventListener('click', () => {
            sphereMode = sphereMode === 'bands' ? 'selected' : 'bands';
            drawSphere();
            syncChrome();
        });
    }

    // Preview palette toggle & header controls
    mountEl.querySelectorAll('[data-vpl-pal]').forEach((btn) => {
        btn.addEventListener('click', () => {
            useGlobalPal = btn.getAttribute('data-vpl-pal') === 'active';
            mountEl.querySelectorAll('[data-vpl-pal]').forEach((b) => b.classList.toggle('active', b === btn));
            redrawAll();
        });
    });

    const commitHeaderRemap = () => {
        const rs = Math.max(0, Math.min(255, Math.floor(Number(hdrRStart && hdrRStart.value) || 0)));
        const re = Math.max(rs, Math.min(255, Math.floor(Number(hdrREnd && hdrREnd.value) || 0)));
        if (hdrRStart) hdrRStart.value = String(rs);
        if (hdrREnd) hdrREnd.value = String(re);
        if (rs === remapStart && re === remapEnd) return;
        pushUndo();
        remapStart = rs;
        remapEnd = re;
        if (isActiveVpl()) syncCacheWithLive(currentTarget);
        redrawAll();
    };
    if (hdrRStart) hdrRStart.addEventListener('change', commitHeaderRemap);
    if (hdrREnd) hdrREnd.addEventListener('change', commitHeaderRemap);

    mountEl.querySelectorAll('[data-vple-bits]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const wantSix = btn.getAttribute('data-vple-bits') === '6';
            if (wantSix === isSixBit) return;
            pushUndo();
            isSixBit = wantSix;
            mountEl.querySelectorAll('[data-vple-bits]').forEach((b) => {
                b.classList.toggle('active', (b.getAttribute('data-vple-bits') === '6') === isSixBit);
            });
            if (isActiveVpl()) syncCacheWithLive(currentTarget);
            syncChrome();
        });
    });

    mountEl.querySelectorAll('[data-vple-house]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-vple-house') || 'original';
            const found = SHP_REMAP_SWATCHES.find((s) => s.id === id);
            houseRemapId = found ? found.id : 'original';
            houseRemapRgb = found ? found.rgb : null;
            mountEl.querySelectorAll('[data-vple-house]').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-vple-house') === houseRemapId);
            });
            redrawAll();
        });
    });

    // Interactive lighting curve pointer editing
    if (curveCanvas) {
        let editingCurve = false;
        let dragMaxY = _VXLV_VPL_CURVE_DEFAULT_MAX_Y;
        let lastDragSec = -1;
        let lastDragVal = 1.0;

        const applyCurvePointer = (e) => {
            const rect = curveCanvas.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const padX = 8;
            const padY = 8;
            const innerW = Math.max(1, rect.width - padX * 2);
            const innerH = Math.max(1, rect.height - padY * 2);
            const tX = Math.max(0, Math.min(1, (e.clientX - rect.left - padX) / innerW));
            const tY = Math.max(0, Math.min(1, (e.clientY - rect.top - padY) / innerH));
            const sIdx = secCount > 1 ? Math.round(tX * (secCount - 1)) : 0;
            const val = Math.max(0, Math.min(dragMaxY, (1 - tY) * dragMaxY));

            if (!customCurve) {
                customCurve = new Float64Array(secCount);
                for (let s = 0; s < secCount; s++) {
                    customCurve[s] = _vxlvComputeSectionEffector(s, secCount, csAmbient, csDiffuse, csSpecular);
                }
            }
            if (lastDragSec >= 0 && lastDragSec !== sIdx) {
                const lo = Math.min(lastDragSec, sIdx);
                const hi = Math.max(lastDragSec, sIdx);
                for (let s = lo; s <= hi; s++) {
                    const f = (s - lastDragSec) / (sIdx - lastDragSec);
                    customCurve[s] = Math.max(0, Math.min(dragMaxY, lastDragVal + (val - lastDragVal) * f));
                }
            } else {
                customCurve[sIdx] = val;
            }
            lastDragSec = sIdx;
            lastDragVal = val;
            selectedSection = sIdx;
            drawCurve();
            syncChrome();
            scheduleAutoApply('curve-drag');
        };

        curveCanvas.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            editingCurve = true;
            dragMaxY = getCurveMaxY();
            lastDragSec = -1;
            try { curveCanvas.setPointerCapture(e.pointerId); } catch (_) {}
            applyCurvePointer(e);
        });
        curveCanvas.addEventListener('pointermove', (e) => {
            if (!editingCurve) return;
            applyCurvePointer(e);
        });
        const stopCurve = () => {
            editingCurve = false;
            lastDragSec = -1;
        };
        curveCanvas.addEventListener('pointerup', stopCurve);
        curveCanvas.addEventListener('pointercancel', stopCurve);
    }

    if (curveResetBtn) {
        curveResetBtn.addEventListener('click', () => {
            customCurve = null;
            drawCurve();
            syncChrome();
            scheduleAutoApply('curve-reset');
        });
    }

    // Sliders synced with numeric inputs
    const syncSliderInputs = () => {
        const vals = { ambient: csAmbient, diffuse: csDiffuse, specular: csSpecular };
        ['ambient', 'diffuse', 'specular'].forEach((k) => {
            const sl = q(`[data-vple-sl="${k}"]`);
            const nm = q(`[data-vple-num="${k}"]`);
            if (sl) sl.value = vals[k].toFixed(2);
            if (nm) nm.value = vals[k].toFixed(2);
        });
    };

    const setParam = (key, rawVal) => {
        const max = key === 'specular' ? 3 : 2;
        const clamped = Math.max(0, Math.min(max, Number(rawVal) || 0));
        if (key === 'ambient') csAmbient = clamped;
        else if (key === 'diffuse') csDiffuse = clamped;
        else if (key === 'specular') csSpecular = clamped;
        customCurve = null;
        syncSliderInputs();
        drawCurve();
        syncChrome();
        scheduleAutoApply(`slider-${key}`);
    };

    ['ambient', 'diffuse', 'specular'].forEach((k) => {
        const sl = q(`[data-vple-sl="${k}"]`);
        const nm = q(`[data-vple-num="${k}"]`);
        if (sl) sl.addEventListener('input', () => setParam(k, sl.value));
        if (nm) nm.addEventListener('change', () => setParam(k, nm.value));
    });

    // Global preset application
    if (applyPresetBtn && presetSel) {
        applyPresetBtn.addEventListener('click', async () => {
            const p = _VXLV_VPL_PRESETS.find((x) => x.id === presetSel.value) || _VXLV_VPL_PRESETS[0];
            csAmbient = p.ambient;
            csDiffuse = p.diffuse;
            csSpecular = p.specular;
            customCurve = null;
            syncSliderInputs();
            if (p.isIdentity) {
                let changed = false;
                const next = new Uint8Array(tableLen);
                for (let s = 0; s < secCount; s++) {
                    const off = s * 256;
                    for (let i = 0; i < 256; i++) {
                        next[off + i] = i;
                        if (tables[off + i] !== i) changed = true;
                    }
                }
                if (changed) {
                    pushUndo();
                    tables = next;
                    if (isActiveVpl()) syncCacheWithLive(currentTarget);
                }
                redrawAll();
                return;
            }
            const hasRemap = remapStart <= remapEnd;
            const hasNonRemap = !hasRemap || remapStart > 1 || remapEnd < 255;
            const nonRemapMask = (hasRemap && hasNonRemap)
                ? Array.from({ length: 256 }, (_, i) => i >= 1 && (i < remapStart || i > remapEnd))
                : null;
            const sets = [];
            if (hasNonRemap) {
                const baseSet = {
                    start: 1,
                    end: 255,
                    ambient: p.ambient,
                    diffuse: p.diffuse,
                    specular: p.specular,
                    selfRestricted: false,
                    distanceMetric: csMetric
                };
                if (nonRemapMask) baseSet.allowedMask = nonRemapMask;
                sets.push(baseSet);
            }
            if (hasRemap) {
                sets.push({
                    start: remapStart,
                    end: remapEnd,
                    ambient: p.ambient,
                    diffuse: p.diffuse,
                    specular: p.specular,
                    selfRestricted: true,
                    distanceMetric: csMetric
                });
            }
            await runGenerateTables(sets, { preserveExisting: false });
        });
    }

    // Color set quick range chips
    mountEl.querySelectorAll('[data-vple-range]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const kind = btn.getAttribute('data-vple-range');
            if (kind === 'full') {
                csStart = 1;
                csEnd = 255;
                csSelfRestricted = false;
            } else if (kind === 'remap') {
                csStart = remapStart;
                csEnd = remapEnd;
                csSelfRestricted = true;
            } else if (kind === 'grays') {
                csStart = 1;
                csEnd = 15;
                csSelfRestricted = false;
            } else if (kind === 'glow') {
                csStart = 240;
                csEnd = 255;
                csSelfRestricted = false;
                csAmbient = 1.0;
                csDiffuse = 0.0;
                csSpecular = 0.0;
                customCurve = null;
                syncSliderInputs();
            }
            if (csStartInput) csStartInput.value = String(csStart);
            if (csEndInput) csEndInput.value = String(csEnd);
            if (selfRestChk) selfRestChk.checked = csSelfRestricted;
            drawCurve();
            refreshMaskGridColors();
            syncChrome();
        });
    });

    const syncCsRangeFromInputs = () => {
        csStart = Math.max(0, Math.min(255, Math.floor(Number(csStartInput && csStartInput.value) || 0)));
        csEnd = Math.max(csStart, Math.min(255, Math.floor(Number(csEndInput && csEndInput.value) || 0)));
        if (csStartInput) csStartInput.value = String(csStart);
        if (csEndInput) csEndInput.value = String(csEnd);
        refreshMaskGridColors();
        syncChrome();
    };
    if (csStartInput) csStartInput.addEventListener('change', syncCsRangeFromInputs);
    if (csEndInput) csEndInput.addEventListener('change', syncCsRangeFromInputs);

    if (selfRestChk) {
        selfRestChk.addEventListener('change', () => {
            csSelfRestricted = Boolean(selfRestChk.checked);
            syncChrome();
            scheduleAutoApply('self-rest');
        });
    }

    mountEl.querySelectorAll('[data-vple-metric]').forEach((btn) => {
        btn.addEventListener('click', () => {
            csMetric = btn.getAttribute('data-vple-metric') === 'rgb' ? 'rgb' : 'redmean';
            mountEl.querySelectorAll('[data-vple-metric]').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-vple-metric') === csMetric);
            });
            scheduleAutoApply('metric');
        });
    });

    // 8x32 column-major target palette mask grid
    if (maskToggleBtn && maskWrap) {
        maskToggleBtn.addEventListener('click', () => {
            maskOpen = !maskOpen;
            maskWrap.hidden = !maskOpen;
            maskToggleBtn.classList.toggle('active', maskOpen);
            if (maskOpen) refreshMaskGridColors();
        });
    }

    mountEl.querySelectorAll('[data-vple-mask-op]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const op = btn.getAttribute('data-vple-mask-op');
            for (let i = 0; i < 256; i++) {
                if (op === 'all') allowedMask[i] = 1;
                else if (op === 'none') allowedMask[i] = 0;
                else if (op === 'invert') allowedMask[i] = allowedMask[i] ? 0 : 1;
                else if (op === 'range') allowedMask[i] = (i >= csStart && i <= csEnd) ? 1 : 0;
            }
            refreshMaskGridColors();
            syncChrome();
            scheduleAutoApply('mask');
        });
    });

    if (maskGrid) {
        let paintingMask = false;
        let maskTargetVal = 0;
        const applyMaskCell = (el) => {
            if (!el || !el.hasAttribute('data-vple-mcell')) return;
            const idx = Number.parseInt(el.getAttribute('data-vple-mcell'), 10);
            if (!Number.isInteger(idx) || idx < 0 || idx > 255) return;
            if (allowedMask[idx] === maskTargetVal) return;
            allowedMask[idx] = maskTargetVal;
            el.classList.toggle('is-excluded', !maskTargetVal);
            syncChrome();
        };
        maskGrid.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            const cell = e.target && e.target.closest ? e.target.closest('[data-vple-mcell]') : null;
            if (!cell) return;
            const idx = Number.parseInt(cell.getAttribute('data-vple-mcell'), 10);
            if (!Number.isInteger(idx) || idx < 0 || idx > 255) return;
            paintingMask = true;
            maskTargetVal = allowedMask[idx] ? 0 : 1;
            applyMaskCell(cell);
            try { maskGrid.setPointerCapture(e.pointerId); } catch (_) {}
        });
        maskGrid.addEventListener('pointermove', (e) => {
            if (!paintingMask) return;
            const hit = document.elementFromPoint(e.clientX, e.clientY);
            const cell = hit && hit.closest ? hit.closest('[data-vple-mcell]') : null;
            if (cell && maskGrid.contains(cell)) applyMaskCell(cell);
        });
        const stopMask = () => {
            if (!paintingMask) return;
            paintingMask = false;
            scheduleAutoApply('mask-drag');
        };
        maskGrid.addEventListener('pointerup', stopMask);
        maskGrid.addEventListener('pointercancel', stopMask);
    }

    if (applyCurveBtn) {
        applyCurveBtn.addEventListener('click', () => {
            runGenerateTables([buildColorSetSpec(csStart, csEnd, csSelfRestricted, true)], {
                preserveExisting: true
            });
        });
    }
    if (autoApplyChk) {
        autoApplyChk.addEventListener('change', () => {
            autoApply = Boolean(autoApplyChk.checked);
            if (!autoApply && autoApplyTimer) {
                clearTimeout(autoApplyTimer);
                autoApplyTimer = null;
            }
        });
    }

    // Section row operations (Copy / Paste / Reset to Identity)
    const setSelectedSection = (nextSec) => {
        selectedSection = Math.max(0, Math.min(secCount - 1, Math.floor(Number(nextSec) || 0)));
        drawCurve();
        syncChrome();
    };
    if (secPrevBtn) secPrevBtn.addEventListener('click', () => setSelectedSection(selectedSection - 1));
    if (secNextBtn) secNextBtn.addEventListener('click', () => setSelectedSection(selectedSection + 1));
    if (secIdxInput) secIdxInput.addEventListener('change', () => setSelectedSection(secIdxInput.value));

    if (secCopyBtn) {
        secCopyBtn.addEventListener('click', () => {
            const off = selectedSection * 256;
            copiedSection = new Uint8Array(tables.subarray(off, off + 256));
            syncChrome();
            showNotification(t('vple_sec_copied_toast', { section: selectedSection }), 'info', 1800);
        });
    }
    if (secPasteBtn) {
        secPasteBtn.addEventListener('click', () => {
            if (!copiedSection) return;
            const off = selectedSection * 256;
            let changed = false;
            for (let i = 0; i < 256; i++) {
                if (tables[off + i] !== copiedSection[i]) {
                    changed = true;
                    break;
                }
            }
            if (!changed) return;
            pushUndo();
            tables.set(copiedSection, off);
            if (isActiveVpl()) syncCacheWithLive(currentTarget);
            redrawAll();
        });
    }
    if (secIdentBtn) {
        secIdentBtn.addEventListener('click', () => {
            const off = selectedSection * 256;
            let changed = false;
            for (let i = 0; i < 256; i++) {
                if (tables[off + i] !== i) {
                    changed = true;
                    break;
                }
            }
            if (!changed) return;
            pushUndo();
            for (let i = 0; i < 256; i++) tables[off + i] = i;
            if (isActiveVpl()) syncCacheWithLive(currentTarget);
            redrawAll();
        });
    }

    // Matrix paint controls
    if (paintToggleBtn) {
        paintToggleBtn.addEventListener('click', () => {
            paintMode = !paintMode;
            syncChrome();
        });
    }
    if (paintIdxInput) {
        paintIdxInput.addEventListener('input', () => {
            const v = Number.parseInt(paintIdxInput.value, 10);
            if (Number.isInteger(v) && v >= 0 && v <= 255) {
                paintColorIdx = v;
                syncChrome();
                if (sphereMode === 'selected') drawSphere();
            }
        });
        paintIdxInput.addEventListener('change', () => {
            paintColorIdx = Math.max(0, Math.min(255, Math.floor(Number(paintIdxInput.value) || 0)));
            syncChrome();
            if (sphereMode === 'selected') drawSphere();
        });
    }

    // Editable 256 x N shading matrix canvas
    if (matCanvas) {
        let paintingMat = false;
        let strokeUndoSnap = null;
        let strokeMutated = false;

        const eventToCell = (e) => {
            const rect = matCanvas.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return null;
            const cIdx = Math.max(0, Math.min(255, Math.floor(((e.clientX - rect.left) / rect.width) * 256)));
            const sIdx = Math.max(0, Math.min(secCount - 1, Math.floor(((e.clientY - rect.top) / rect.height) * secCount)));
            return { cIdx, sIdx };
        };

        const updateProbe = (sIdx, cIdx) => {
            const mapped = tables[sIdx * 256 + cIdx] || 0;
            const pal = getDisplayPal();
            const inRgb = pal[cIdx] || [0, 0, 0];
            const outRgb = pal[mapped] || [0, 0, 0];
            if (swIn) swIn.style.backgroundColor = _vxlvRgbToHex(inRgb);
            if (swOut) swOut.style.backgroundColor = _vxlvRgbToHex(outRgb);
            if (rTxt) rTxt.textContent = `S${sIdx} · #${cIdx} → #${mapped} · ${_vxlvRgbToHex(outRgb)}`;
            if (hoverColorIdx !== cIdx) {
                hoverColorIdx = cIdx;
                drawCurve();
                if (sphereMode === 'selected') {
                    drawSphere();
                    syncChrome();
                }
            }
        };

        const paintCell = (sIdx, cIdx) => {
            const off = sIdx * 256 + cIdx;
            if (tables[off] === paintColorIdx) return;
            if (!strokeMutated) {
                pushUndo(strokeUndoSnap);
                strokeMutated = true;
            }
            tables[off] = paintColorIdx;
            drawMatrix();
            drawCurve();
            drawSphere();
            updateProbe(sIdx, cIdx);
            syncChrome();
        };

        matCanvas.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            const hit = eventToCell(e);
            if (!hit) return;
            selectedSection = hit.sIdx;
            if (e.altKey) {
                paintColorIdx = tables[hit.sIdx * 256 + hit.cIdx] || 0;
                syncChrome();
                if (sphereMode === 'selected') drawSphere();
                return;
            }
            if (!paintMode) {
                drawCurve();
                syncChrome();
                return;
            }
            paintingMat = true;
            strokeUndoSnap = makeSnapshot();
            strokeMutated = false;
            try { matCanvas.setPointerCapture(e.pointerId); } catch (_) {}
            paintCell(hit.sIdx, hit.cIdx);
        });

        matCanvas.addEventListener('pointermove', (e) => {
            const hit = eventToCell(e);
            if (!hit) return;
            if (paintingMat) {
                selectedSection = hit.sIdx;
                paintCell(hit.sIdx, hit.cIdx);
            } else {
                updateProbe(hit.sIdx, hit.cIdx);
            }
        });

        const stopPaint = () => {
            if (paintingMat && strokeMutated && isActiveVpl()) {
                syncCacheWithLive(currentTarget);
            }
            paintingMat = false;
            strokeUndoSnap = null;
            strokeMutated = false;
        };
        matCanvas.addEventListener('pointerup', stopPaint);
        matCanvas.addEventListener('pointercancel', stopPaint);
        matCanvas.addEventListener('mouseleave', () => {
            if (paintingMat) return;
            hoverColorIdx = -1;
            if (swIn) swIn.style.backgroundColor = '';
            if (swOut) swOut.style.backgroundColor = '';
            if (rTxt) rTxt.textContent = t('vpl_hover_hint');
            drawCurve();
            if (sphereMode === 'selected') {
                drawSphere();
                syncChrome();
            }
        });
    }

    // Keyboard shortcuts (Ctrl+S, Ctrl+Z, Ctrl+Y) including standalone PiP host
    const isEditableField = (el) => {
        if (!el || !el.tagName) return false;
        const tag = el.tagName.toUpperCase();
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };

    const handleKeydown = (e) => {
        if (isStale()) return;
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        if (mountEl.closest('[hidden]')) return;
        const isStandalonePip = Boolean(document.body && document.body.classList.contains('ame-pip-host'));
        const pipWin = mountEl.closest('.pip-window, .pip-host-body');
        if (!rec.isPip) {
            const drawer = document.getElementById('inspectorDrawer');
            if (drawer && drawer.classList.contains('collapsed')) return;
            if (!rootEl || (!rootEl.contains(e.target) && !rootEl.contains(document.activeElement))) return;
        } else if (!isStandalonePip) {
            if (!pipWin || (!pipWin.contains(e.target) && !pipWin.contains(document.activeElement))) return;
        }
        const low = String(e.key || '').toLowerCase();
        if (low === 's' && !e.shiftKey) {
            if (dirty && !currentIsBag && !saving) {
                e.preventDefault();
                e.stopPropagation();
                performSaveInPlace();
            }
            return;
        }
        if (isEditableField(e.target)) return;
        if (low === 'z' && !e.shiftKey) {
            if (undoStack.length > 0) {
                e.preventDefault();
                e.stopPropagation();
                performUndo();
            }
        } else if (low === 'y' || (low === 'z' && e.shiftKey)) {
            if (redoStack.length > 0) {
                e.preventDefault();
                e.stopPropagation();
                performRedo();
            }
        }
    };

    window.addEventListener('keydown', handleKeydown, true);

    const curveRo = (curveCanvas && typeof ResizeObserver === 'function')
        ? new ResizeObserver(() => { if (!isStale()) drawCurve(); })
        : null;
    if (curveRo && curveCanvas) curveRo.observe(curveCanvas);
    const unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (dprChanged && !isStale()) drawCurve();
    });

    rec.cleanup = () => {
        if (autoApplyTimer) {
            clearTimeout(autoApplyTimer);
            autoApplyTimer = null;
        }
        genSeq++;
        window.removeEventListener('keydown', handleKeydown, true);
        if (curveRo) { try { curveRo.disconnect(); } catch (_) {} }
        if (typeof unsubDpr === 'function') { try { unsubDpr(); } catch (_) {} }
        try { embPalPicker.closePopover(false); } catch (_) {}
    };

    redrawAll();
    refreshTooltips(mountEl);
}

/* ==========================================================================
   PUBLIC LIFECYCLE, SHORTCUT HOOKS & VIEWER REGISTRY REGISTRATION
   ========================================================================== */

export function cleanupVxlInspector(mountEl = null) {
    const targetEl = mountEl || _vxlvDockedMountEl;
    if (!targetEl) return;
    const rec = _vxlvInstances.get(targetEl);
    if (rec) {
        rec.disposed = true;
        _vxlvInstances.delete(targetEl);
        if (typeof rec.cleanup === 'function') {
            const fn = rec.cleanup;
            rec.cleanup = null;
            try { fn(); } catch (_) {}
        }
        rec.ctx = null;
    }
    if (_vxlvDockedMountEl === targetEl) {
        _vxlvDockedMountEl = null;
    }
}

export function isActiveVxlViewer() {
    const ctx = _vxlvGetDockedCtx();
    if (!ctx || ctx.kind === 'vpl') return false;
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) return false;
    return true;
}

export function hasUnsavedVplChanges(mountEl = null) {
    const targetEl = mountEl || _vxlvDockedMountEl;
    if (!targetEl || !document.contains(targetEl)) return false;
    const rec = _vxlvInstances.get(targetEl);
    return Boolean(rec && !rec.disposed && rec.ctx && (rec.ctx.kind === 'vpl' || rec.ctx.kind === 'hva') && rec.ctx.dirty);
}

export function isActiveVplViewer(mountEl = null) {
    const targetEl = mountEl || _vxlvDockedMountEl;
    if (!targetEl || !document.contains(targetEl)) return false;
    const rec = _vxlvInstances.get(targetEl);
    if (!rec || rec.disposed || !rec.ctx || (rec.ctx.kind !== 'vpl' && rec.ctx.kind !== 'hva')) return false;
    if (targetEl.closest('[hidden]')) return false;
    if (!rec.isPip) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) return false;
    }
    return true;
}

export function saveActiveVplViewer(mountEl = null) {
    const targetEl = mountEl || _vxlvDockedMountEl;
    if (!isActiveVplViewer(targetEl)) return Promise.resolve(false);
    const rec = _vxlvInstances.get(targetEl);
    if (!rec || !rec.ctx || typeof rec.ctx.save !== 'function') return Promise.resolve(false);
    return rec.ctx.save();
}

export function toggleActiveVxlPlayback() {
    const ctx = _vxlvGetDockedCtx();
    if (!isActiveVxlViewer() || !ctx || typeof ctx.togglePlayback !== 'function') return false;
    ctx.togglePlayback();
    return true;
}

export function stepActiveVxlFrame(delta) {
    const ctx = _vxlvGetDockedCtx();
    if (!isActiveVxlViewer() || !ctx || typeof ctx.stepFrame !== 'function') return false;
    ctx.stepFrame(Number(delta) || 0);
    return true;
}

export function openPalettePopoverForActiveVxlViewer() {
    const ctx = _vxlvGetDockedCtx();
    if (!isActiveVxlViewer() || !ctx || typeof ctx.openPalettePopover !== 'function') return false;
    ctx.openPalettePopover();
    return true;
}

export function cycleActiveVxlPalette(delta) {
    const ctx = _vxlvGetDockedCtx();
    if (!isActiveVxlViewer() || !ctx || typeof ctx.cyclePalette !== 'function') return false;
    ctx.cyclePalette(Number(delta) || 1);
    return true;
}

function _vxlvOpenInspector(pane) {
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        toggleInspectorDrawer(true);
        return true;
    }
    renderInspectorSlot(pane);
    return true;
}

export function registerVxlViewers() {
    registerViewer({
        id: 'vxl',
        priority: 25,
        labelKey: 'viewer_label_vxl',
        inspectAsSelectable: true,
        includesFileMeta: true,
        canHandle(entry, pane) { return _vxlvIsVxlEntry(entry, pane); },
        renderInspector(pane, entry, mountEl, opts = {}) { return _vxlvRenderVxlInspector(pane, entry, mountEl, opts); },
        cleanup() { cleanupVxlInspector(); },
        getRowIconKey() { return 'cube'; },
        onDoubleClick(pane) { return _vxlvOpenInspector(pane); },
        getContextMenuItems(pane, selectedEntries) {
            if (!pane || !pane.location || isBagLocation(pane.location)) return [];
            if (!Array.isArray(selectedEntries) || selectedEntries.length === 0) return [];

            if (selectedEntries.length === 1 && _vxlvIsVxlEntry(selectedEntries[0], pane)) {
                const ent = selectedEntries[0];
                return [{
                    label: t('vxl_ctx_menu'),
                    icon: 'cube',
                    children: [
                        { label: t('mv_ctx_preview_inspector'), icon: 'eye', onClick: () => _vxlvOpenInspector(pane) },
                        { type: 'separator' },
                        { label: t('vxl_ctx_turntable'), icon: 'film', onClick: () => _vxlvWithTransientVxlContext(pane, ent, (c) => _vxlvRunTurntableCapture(c)) },
                        { label: t('vxl_ctx_render_shp'), icon: 'layers', onClick: () => _vxlvWithTransientVxlContext(pane, ent, (c) => _vxlvRunRenderToShp(c)) },
                        { label: t('vxl_ctx_export_geo'), icon: 'download', onClick: () => _vxlvWithTransientVxlContext(pane, ent, (c) => _vxlvRunExportGeo({ ...c, paletteColorsRgb8: c.activePaletteColors })) },
                        { type: 'separator' },
                        { label: t('vxl_ctx_quick_edit'), icon: 'wrench', onClick: () => _vxlvWithTransientVxlContext(pane, ent, (c) => _vxlvRunQuickEditVxl({ pane, entry: ent, vxlPart: c.assembly.parts[0], palettes: c.palettes, activePalette: c.activePalette, embeddedPaletteRgb8: (c.assembly && !c.assembly.embeddedPaletteIsEmpty) ? c.assembly.embeddedPaletteRgb8 : null })) },
                        { label: t('vxl_ctx_audit_single'), icon: 'shieldCheck', onClick: () => _vxlvRunBatchAudit(pane, [ent]) }
                    ]
                }];
            }

            const auditable = selectedEntries.filter((e) => _vxlvIsVxlEntry(e, pane) || _vxlvIsHvaEntry(e, pane));
            if (auditable.length > 1 && auditable.length === selectedEntries.length) {
                return [{
                    label: t('vxl_ctx_menu'),
                    icon: 'cube',
                    children: [
                        { label: t('vxl_ctx_audit_batch', { count: auditable.length }), icon: 'shieldCheck', onClick: () => _vxlvRunBatchAudit(pane, auditable) }
                    ]
                }];
            }
            return [];
        }
    });

    registerViewer({
        id: 'hva',
        priority: 24,
        labelKey: 'viewer_label_hva',
        inspectAsSelectable: true,
        canHandle(entry, pane) { return _vxlvIsHvaEntry(entry, pane); },
        renderInspector(pane, entry, mountEl, opts = {}) { return _vxlvRenderHvaInspector(pane, entry, mountEl, null, opts); },
        cleanup() { cleanupVxlInspector(); },
        getRowIconKey() { return 'bone'; },
        onDoubleClick(pane) { return _vxlvOpenInspector(pane); },
        getContextMenuItems(pane, selectedEntries) {
            if (!pane || !pane.location || isBagLocation(pane.location)) return [];
            if (!Array.isArray(selectedEntries) || selectedEntries.length !== 1) return [];
            const ent = selectedEntries[0];
            if (!_vxlvIsHvaEntry(ent, pane)) return [];
            return [{
                label: t('hva_ctx_menu'),
                icon: 'bone',
                children: [
                    { label: t('mv_ctx_preview_inspector'), icon: 'eye', onClick: () => _vxlvOpenInspector(pane) },
                    {
                        label: t('hva_btn_edit'),
                        icon: 'edit',
                        onClick: async () => {
                            try {
                                const info = await api.inspectHva({
                                    target: _vxlvBuildTarget(pane, ent),
                                    location: pane.location,
                                    partnerLocation: _vxlvGetPartnerLocation(pane),
                                    profileDir: _vxlvGetProfileDir(pane)
                                });
                                await _vxlvRunEditHva({ pane, entry: ent, hvaInfo: info });
                            } catch (err) {
                                showNotification(err && err.message ? err.message : t('vxl_load_error'), 'error', 4400);
                            }
                        }
                    },
                    { type: 'separator' },
                    { label: t('hva_ctx_export_csv'), icon: 'download', onClick: () => _vxlvRunExportHvaData(pane, ent, 'csv') },
                    { label: t('hva_ctx_export_json'), icon: 'download', onClick: () => _vxlvRunExportHvaData(pane, ent, 'json') },
                    { type: 'separator' },
                    { label: t('vxl_ctx_audit_single'), icon: 'shieldCheck', onClick: () => _vxlvRunBatchAudit(pane, [ent]) }
                ]
            }];
        }
    });

    registerViewer({
        id: 'vpl',
        priority: 23,
        labelKey: 'viewer_label_vpl',
        inspectAsSelectable: true,
        canHandle(entry, pane) { return _vxlvIsVplEntry(entry, pane); },
        renderInspector(pane, entry, mountEl, opts = {}) { return _vxlvRenderVplInspector(pane, entry, mountEl, opts); },
        cleanup() { cleanupVxlInspector(); },
        getRowIconKey() { return 'sliders'; },
        onDoubleClick(pane) { return _vxlvOpenInspector(pane); },
        getContextMenuItems(pane, selectedEntries) {
            if (!pane || !pane.location || isBagLocation(pane.location)) return [];
            if (!Array.isArray(selectedEntries) || selectedEntries.length !== 1) return [];
            const ent = selectedEntries[0];
            if (!_vxlvIsVplEntry(ent, pane)) return [];
            return [{
                label: t('vpl_ctx_menu'),
                icon: 'sliders',
                children: [
                    {
                        label: t('vpl_btn_use_active'),
                        icon: 'sliders',
                        onClick: () => {
                            _vxlvActiveVplOverride = {
                                name: ent.name,
                                originLabel: isMixLocation(pane.location) ? t('mv_origin_current_mix') : t('mv_origin_current_dir'),
                                target: _vxlvBuildTarget(pane, ent)
                            };
                            showNotification(t('vpl_active_set_toast', { name: ent.name }), 'success', 2600);
                        }
                    },
                    { label: t('vple_btn_new'), icon: 'plus', onClick: () => _vxlvRunCreateNewVpl(pane, ent) },
                    { label: t('mv_ctx_preview_inspector'), icon: 'eye', onClick: () => _vxlvOpenInspector(pane) }
                ]
            }];
        }
    });
}
