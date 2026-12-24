/**
 * Advanced MIX Editor — Interactive Image & Palette Inspector Module
 * Provides HiDPI physical-pixel aligned image preview (PNG/PCX/BMP/JPG/TGA/DDS/CPS/GIF/WebP/ICO/SVG),
 * interactive 16x16 palette swatch grid, Palette Pill + non-modal live-hover Palette Popover,
 * palette conversion, palette extraction, and indexed image conversion (disk & MIX).
 */

import { ICONS, PALETTE_APPLY_MODES } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t } from '../i18n/index.js';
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
    isImageEntry,
    isPaletteEntry,
    formatBytes,
    savePersistedState,
    paletteTargetKey,
    rememberViewerPalette,
    clearRememberedViewerPalette,
    getRememberedViewerPalette,
    setExplicitActivePalette,
    consumeExplicitActivePalette
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    showContextMenu,
    refreshTooltips,
    hideAllPopups,
    toggleInspectorDrawer,
    createZoomStepper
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
    _dlgPaletteTargetKey
} from '../dialogs/dialog_base.js';
import {
    showConvertPaletteDialog,
    showExtractPaletteDialog,
    showConvertImageWithPaletteDialog
} from '../dialogs/index.js';
import {
    joinDiskPath,
    handleSwapLockedResult
} from '../explorer/operations.js';
import { reloadPane, renderInspectorSlot } from '../explorer/pane.js';
import { registerViewer } from './registry.js';

const _MV_CONTEXT_ORIGIN_KINDS = new Set([
    'currentMix', 'parentMix', 'currentDir', 'siblingMix', 'partner', 'external'
]);
const _MV_PAL_UNDO_MAX = 64;

const _mvInstances = new WeakMap();
const _mvPaletteFormatCache = new Map();
let _mvPalClipboard = null;
const _mvLiveImageCtxs = new Set();
let _mvDockedMountEl = null;
let _mvNextSeq = 0;
let _mvActiveImageCtx = null; // docked image viewer controller (Ctrl+R and Ctrl+[ / ])
let _mvPopoverCtx = null; // image viewer instance that currently owns the palette popover
let _mvPopoverAnchorEl = null;
let _mvDiscoveredPalettes = [];
let _mvPopoverEl = null;
let _mvPopoverGlobalBound = false;
let _mvDprListenerBound = false;
let _mvDprMediaQuery = null;
let _mvSessionPcxMagentaKey = true;

function _mvIsPcxMagentaKey(r, g, b) {
    return (r & 0xF8) === 0xF8 && (g & 0xFC) === 0 && (b & 0xF8) === 0xF8;
}

const _MV_GIF_MAX_BYTES = 16 * 1024 * 1024;
const _MV_GIF_CACHE_MAX_BYTES = 48 * 1024 * 1024;

async function _mvReadTargetRawBytes(target, isStale, maxBytes = _MV_GIF_MAX_BYTES) {
    if (!target || !api || typeof api.readHexChunk !== 'function') return null;
    const chunkLen = 65536;
    const first = await api.readHexChunk({ target, offset: 0, length: chunkLen });
    if (isStale() || !first || !Array.isArray(first.bytes)) return null;
    const totalSize = Number(first.totalSize) || first.bytes.length;
    if (totalSize <= 0 || totalSize > maxBytes) return null;
    const out = new Uint8Array(totalSize);
    const copyLen0 = Math.min(first.bytes.length, totalSize);
    for (let i = 0; i < copyLen0; i++) out[i] = first.bytes[i] & 0xFF;
    let offset = copyLen0;
    while (offset < totalSize) {
        if (isStale()) return null;
        const next = await api.readHexChunk({ target, offset, length: Math.min(chunkLen, totalSize - offset) });
        if (isStale() || !next || !Array.isArray(next.bytes) || next.bytes.length === 0) break;
        const n = Math.min(next.bytes.length, totalSize - offset);
        for (let i = 0; i < n; i++) out[offset + i] = next.bytes[i] & 0xFF;
        offset += n;
    }
    return offset === totalSize ? out : null;
}

async function _mvCreateGifPlayer(rawBytes, { onFrame, onStateChange, isStale }) {
    if (!rawBytes || rawBytes.byteLength < 6) return null;
    if (typeof window.ImageDecoder !== 'function') return null;

    let decoder = null;
    try {
        decoder = new window.ImageDecoder({
            data: rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength),
            type: 'image/gif'
        });
        await decoder.tracks.ready;
    } catch (_) {
        if (decoder) {
            try { decoder.close(); } catch (__) {}
        }
        return null;
    }
    if (isStale()) {
        try { decoder.close(); } catch (_) {}
        return null;
    }

    const track = decoder.tracks.selectedTrack;
    const frameCount = track ? Math.max(1, Number(track.frameCount) || 1) : 1;
    if (frameCount <= 1) {
        try { decoder.close(); } catch (_) {}
        return null;
    }

    const cache = new Map();
    let cacheBytes = 0;
    let offscreen = null;
    let offCtx = null;
    let disposed = false;
    let playing = false;
    let pausedByOverride = false;
    let currentIndex = 0;
    let timerId = null;

    const decodeFrameAt = async (idx) => {
        if (disposed || isStale()) return null;
        if (cache.has(idx)) {
            const hit = cache.get(idx);
            cache.delete(idx);
            cache.set(idx, hit);
            return hit;
        }
        let vf = null;
        try {
            const res = await decoder.decode({ frameIndex: idx });
            vf = res && res.image ? res.image : null;
            if (!vf || disposed || isStale()) return null;
            const w = Math.max(1, Number(vf.displayWidth || vf.codedWidth) || 1);
            const h = Math.max(1, Number(vf.displayHeight || vf.codedHeight) || 1);
            const delayUs = Number(vf.duration) || 0;
            const delayMs = delayUs > 0 ? Math.max(20, Math.round(delayUs / 1000)) : 100;

            if (!offscreen || offscreen.width !== w || offscreen.height !== h) {
                offscreen = document.createElement('canvas');
                offscreen.width = w;
                offscreen.height = h;
                offCtx = offscreen.getContext('2d', { willReadFrequently: true });
            }
            if (!offCtx) return null;
            offCtx.clearRect(0, 0, w, h);
            offCtx.drawImage(vf, 0, 0, w, h);
            const rgba = new Uint8ClampedArray(offCtx.getImageData(0, 0, w, h).data);
            const entry = { width: w, height: h, rgba, delayMs, index: idx };

            const byteSize = rgba.byteLength;
            if (byteSize <= _MV_GIF_CACHE_MAX_BYTES) {
                while (cacheBytes + byteSize > _MV_GIF_CACHE_MAX_BYTES && cache.size > 0) {
                    const oldestKey = cache.keys().next().value;
                    const oldestVal = cache.get(oldestKey);
                    cache.delete(oldestKey);
                    if (oldestVal && oldestVal.rgba) cacheBytes -= oldestVal.rgba.byteLength;
                }
                cache.set(idx, entry);
                cacheBytes += byteSize;
            }
            return entry;
        } catch (_) {
            return null;
        } finally {
            if (vf) {
                try { vf.close(); } catch (_) {}
            }
        }
    };

    const clearTimer = () => {
        if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
        }
    };

    const scheduleStep = (delayMs) => {
        clearTimer();
        if (disposed || !playing || pausedByOverride || isStale()) return;
        timerId = setTimeout(async () => {
            timerId = null;
            if (disposed || !playing || pausedByOverride || isStale()) return;
            const nextIdx = (currentIndex + 1) % frameCount;
            const frame = await decodeFrameAt(nextIdx);
            if (disposed || !playing || pausedByOverride || isStale()) return;
            if (frame) {
                currentIndex = nextIdx;
                onFrame(frame, currentIndex, frameCount);
                scheduleStep(frame.delayMs);
            } else {
                scheduleStep(100);
            }
        }, Math.max(20, delayMs || 100));
    };

    const notifyState = () => {
        if (typeof onStateChange === 'function') {
            onStateChange({ playing, pausedByOverride, currentIndex, frameCount });
        }
    };

    const play = async () => {
        if (disposed || isStale()) return;
        playing = true;
        notifyState();
        if (pausedByOverride) return;
        const cur = await decodeFrameAt(currentIndex);
        if (disposed || !playing || pausedByOverride || isStale()) return;
        if (cur) {
            onFrame(cur, currentIndex, frameCount);
            scheduleStep(cur.delayMs);
        }
    };

    const pause = () => {
        playing = false;
        clearTimer();
        notifyState();
    };

    const toggle = () => {
        if (playing) pause();
        else play();
    };

    const setOverridePaused = (flag) => {
        const next = Boolean(flag);
        if (pausedByOverride === next) return;
        pausedByOverride = next;
        if (pausedByOverride) {
            clearTimer();
        } else if (playing && !disposed && !isStale()) {
            decodeFrameAt(currentIndex).then((cur) => {
                if (cur && !disposed && playing && !pausedByOverride && !isStale()) {
                    onFrame(cur, currentIndex, frameCount);
                    scheduleStep(cur.delayMs);
                }
            });
        }
        notifyState();
    };

    const dispose = () => {
        disposed = true;
        playing = false;
        clearTimer();
        cache.clear();
        cacheBytes = 0;
        offscreen = null;
        offCtx = null;
        if (decoder) {
            try { decoder.close(); } catch (_) {}
            decoder = null;
        }
    };

    const firstFrame = await decodeFrameAt(0);
    if (disposed || isStale() || !firstFrame) {
        dispose();
        return null;
    }

    return {
        frameCount,
        firstFrame,
        isPlaying: () => playing,
        getFrameIndex: () => currentIndex,
        play,
        pause,
        toggle,
        setOverridePaused,
        dispose
    };
}

function _mvBeginMount(mountEl, isPip) {
    cleanupMediaInspector(mountEl);
    if (!isPip) {
        if (_mvDockedMountEl && _mvDockedMountEl !== mountEl) {
            cleanupMediaInspector(_mvDockedMountEl);
        }
        _mvDockedMountEl = mountEl;
    }
    const inst = {
        seq: ++_mvNextSeq,
        isPip: !!isPip,
        cleanup: null,
        imageCtx: null,
        addedMediaClass: false
    };
    _mvInstances.set(mountEl, inst);
    return inst;
}

function _mvIsStale(mountEl, inst, seq) {
    return _mvInstances.get(mountEl) !== inst || inst.seq !== seq || !document.contains(mountEl);
}

function _mvEnsureMediaClass(mountEl, inst) {
    if (!mountEl || !mountEl.classList) return;
    if (!mountEl.classList.contains('media-viewer')) {
        mountEl.classList.add('media-viewer');
        inst.addedMediaClass = true;
    }
}

/* ==========================================================================
   MEDIA TARGET & FAVORITE PALETTE HELPERS
   ========================================================================== */

export function buildMediaTarget(pane, entry) {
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

function _mvMediaTargetKey(target) {
    return paletteTargetKey(target);
}

function _mvSamplePreviewStrip(colorsRgb8) {
    if (!Array.isArray(colorsRgb8) || colorsRgb8.length === 0) return [];
    const total = colorsRgb8.length;
    const step = Math.max(1, Math.floor(total / 32));
    const strip = [];
    for (let i = 0; i < total && strip.length < 32; i += step) {
        const c = colorsRgb8[i];
        strip.push([Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0]);
    }
    return strip;
}

function _mvBuildStripSpansHtml(colors) {
    if (!Array.isArray(colors) || colors.length === 0) return '';
    return colors.slice(0, 32).map((rgb) => {
        const r = Number(rgb[0]) || 0;
        const g = Number(rgb[1]) || 0;
        const b = Number(rgb[2]) || 0;
        return `<span style="background:rgb(${r},${g},${b});"></span>`;
    }).join('');
}

function _mvRgbToHex(rgb) {
    const toHex = (v) => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).toUpperCase().padStart(2, '0');
    return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

export function isEntryFavoritePalette(pane, entry) {
    const target = buildMediaTarget(pane, entry);
    if (!target) return false;
    const key = _mvMediaTargetKey(target);
    return Array.isArray(state.favoritePalettes) &&
        state.favoritePalettes.some((f) => _mvMediaTargetKey(f.target) === key);
}

function _mvToggleFavoriteTarget({ target, alias, gameTag = null, profileId = null }) {
    if (!target) return false;
    if (!Array.isArray(state.favoritePalettes)) state.favoritePalettes = [];
    const key = _mvMediaTargetKey(target);
    const idx = state.favoritePalettes.findIndex((f) => _mvMediaTargetKey(f.target) === key);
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

export function toggleFavoritePaletteEntry(pane, entry) {
    const target = buildMediaTarget(pane, entry);
    if (!target) return false;
    const profile = resolveProfileForLocation(pane.location);
    const gameTag = (pane.mixMeta && pane.mixMeta.game)
        ? String(pane.mixMeta.game)
        : (profile && profile.game && profile.game !== 'other' ? profile.game : null);
    const added = _mvToggleFavoriteTarget({
        target,
        alias: entry.name,
        gameTag,
        profileId: profile ? profile.id : null
    });
    const targetKey = _mvMediaTargetKey(target);
    document.querySelectorAll('[data-pal-act="fav"]').forEach((btn) => {
        if (btn.getAttribute('data-pal-key') === targetKey) {
            btn.textContent = added ? t('mv_fav_btn_on') : t('mv_fav_btn_off');
        }
    });
    showNotification(
        added ? t('mv_fav_added', { name: entry.name }) : t('mv_fav_removed', { name: entry.name }),
        added ? 'success' : 'info',
        2600
    );
    return added;
}

function _mvFormatOriginLabel(p) {
    if (!p) return '';
    if (p.originKind === 'currentMix') {
        return (p.originLabel && p.originLabel !== 'this MIX') ? p.originLabel : t('mv_origin_current_mix');
    }
    if (p.originKind === 'parentMix') {
        return (p.originLabel && p.originLabel !== 'parent MIX') ? p.originLabel : t('mv_origin_parent_mix');
    }
    if (p.originKind === 'currentDir') return t('mv_origin_current_dir');
    if (p.originKind === 'siblingMix') return p.originLabel || t('mv_origin_sibling_mix');
    if (p.originKind === 'partner') return p.originLabel || t('mv_origin_partner');
    if (p.originKind === 'external') return t('mv_origin_external');
    if (p.originKind === 'favorite') return t('mv_origin_favorite');
    if (p.originKind === 'profile') return p.originLabel || t('mv_origin_profile');
    if (p.originKind === 'builtin') return _dlgFormatBuiltinBadgeText(p) || p.originLabel || t('mv_origin_builtin');
    return p.originLabel || p.originKind || '';
}

function _mvGetPartnerLocationForPane(pane) {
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

function _mvPrependUniquePalette(palSource) {
    if (!palSource || !palSource.target) return;
    const key = _mvMediaTargetKey(palSource.target);
    if (!key) return;
    _mvDiscoveredPalettes = _mvDiscoveredPalettes.filter(
        (item) => item && _mvMediaTargetKey(item.target) !== key
    );
    _mvDiscoveredPalettes.unshift(palSource);
}

export async function usePaletteEntryAsActive(pane, entry) {
    const target = buildMediaTarget(pane, entry);
    if (!target) return null;
    try {
        const palInfo = await api.readPalette({ target });
        const strip = _mvSamplePreviewStrip(palInfo.colorsRgb8);
        const fullTip = target.kind === 'mixEntry'
            ? [
                target.rootPath,
                ...(Array.isArray(target.nestedChain) ? target.nestedChain.map((s) => s && s.name).filter(Boolean) : []),
                target.entryName
            ].filter(Boolean).join(' › ')
            : target.path;
        const source = {
            id: _mvMediaTargetKey(target),
            name: entry.name,
            originKind: isMixLocation(pane.location) ? 'currentMix' : 'currentDir',
            originLabel: isMixLocation(pane.location) ? t('mv_origin_current_mix') : t('mv_origin_current_dir'),
            fullPathTooltip: fullTip,
            target,
            previewStrip: strip,
            gameTag: pane.mixMeta ? pane.mixMeta.game : null
        };
        setExplicitActivePalette(source);
        _mvPrependUniquePalette(source);
        const tab = getActiveTab();
        if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
            tab.pinnedPalette = source;
        }
        showNotification(t('mv_active_palette_set', { name: entry.name }), 'success', 2600);
        return source;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_palette_load_error'), 'error', 4000);
        return null;
    }
}

function _mvOriginRank(originKind) {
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

function _mvGameTagForPane(pane) {
    if (!pane || !pane.location) return null;
    if (pane.mixMeta && pane.mixMeta.game) {
        const tag = _dlgNormalizeGameTag(pane.mixMeta.game);
        if (tag) return tag;
    }
    const profile = resolveProfileForLocation(pane.location);
    if (profile && profile.game && profile.game !== 'other') {
        return _dlgNormalizeGameTag(profile.game);
    }
    return null;
}

function _mvPickAutoPalette(palettes, pane) {
    const list = Array.isArray(palettes) ? palettes.filter((p) => p && p.target) : [];
    if (list.length === 0) return null;
    const nonBuiltin = list.filter((p) => p.originKind !== 'builtin');
    if (nonBuiltin.length > 0) {
        const sorted = nonBuiltin.slice().sort((a, b) => _mvOriginRank(a.originKind) - _mvOriginRank(b.originKind));
        return sorted[0];
    }
    const prefTag = _mvGameTagForPane(pane);
    const builtins = list.filter((p) => p.originKind === 'builtin');
    if (builtins.length > 0) {
        const sorted = builtins.slice().sort((a, b) => (
            _dlgBuiltinGameMatchRank(a, prefTag) - _dlgBuiltinGameMatchRank(b, prefTag)
        ));
        return sorted[0];
    }
    return list[0];
}

async function _mvValidatePaletteReadable(palSource) {
    if (!palSource || !palSource.target) return false;
    try {
        const palInfo = await api.readPalette({ target: palSource.target });
        if (!palInfo || !Array.isArray(palInfo.colorsRgb8) || palInfo.colorsRgb8.length === 0) {
            return false;
        }
        if (!Array.isArray(palSource.previewStrip) || palSource.previewStrip.length === 0) {
            palSource.previewStrip = _mvSamplePreviewStrip(palInfo.colorsRgb8);
        }
        return true;
    } catch (_) {
        return false;
    }
}

async function _mvResolveInitialImagePalette(pane, imageInfo, isPip) {
    const needsAutoPal = Boolean(imageInfo && imageInfo.isIndexed && !imageInfo.hasEmbeddedPalette);
    const needsDiscovery = Boolean(
        needsAutoPal
        || getRememberedViewerPalette('image')
        || (Number(state.explicitPaletteSeq) || 0) > 0
    );
    const palettes = (needsDiscovery && pane && pane.location)
        ? await _mvDiscoverPalettesForPane(pane, false)
        : _mvDiscoveredPalettes;

    const tryCandidate = async (candidate, clearRememberedOnFail) => {
        if (!candidate || !candidate.target) return null;
        const ok = await _mvValidatePaletteReadable(candidate);
        if (ok) {
            const key = _mvMediaTargetKey(candidate.target);
            if (key && !_mvDiscoveredPalettes.some((p) => p && _mvMediaTargetKey(p.target) === key)) {
                _mvPrependUniquePalette(candidate);
            }
            return candidate;
        }
        if (clearRememberedOnFail) {
            clearRememberedViewerPalette('image');
        }
        return null;
    };

    const tab = getActiveTab();
    if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
        const pinnedHit = await tryCandidate(tab.pinnedPalette, false);
        if (pinnedHit) return pinnedHit;
    }

    if (!isPip) {
        const explicitPal = consumeExplicitActivePalette('image', palettes);
        if (explicitPal) {
            const explicitHit = await tryCandidate(explicitPal, true);
            if (explicitHit) return explicitHit;
        }
    }

    const remembered = getRememberedViewerPalette('image', palettes);
    if (remembered) {
        const rememberedHit = await tryCandidate(remembered, true);
        if (rememberedHit) return rememberedHit;
    }

    if (needsAutoPal) {
        return _mvPickAutoPalette(palettes, pane);
    }
    return null;
}

function _mvGetEffectivePaletteForTab(tab) {
    if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
        return tab.pinnedPalette;
    }
    const remembered = getRememberedViewerPalette('image', _mvDiscoveredPalettes);
    if (remembered && remembered.target) {
        return remembered;
    }
    return state.activePalette || null;
}

function _mvGetEffectivePaletteForCtx(ctx) {
    if (ctx && !ctx.isPip) {
        const tab = getActiveTab();
        if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
            return tab.pinnedPalette;
        }
    }
    if (ctx && typeof ctx.getCommittedPalette === 'function') {
        return ctx.getCommittedPalette() || null;
    }
    return _mvGetEffectivePaletteForTab(getActiveTab());
}

/* ==========================================================================
   BINARY WIRE DECODER (16B HEADER + RGBA8)
   ========================================================================== */

function _mvDecodeBinaryRgba(buffer) {
    let bytes;
    if (buffer instanceof ArrayBuffer) {
        bytes = new Uint8Array(buffer);
    } else if (ArrayBuffer.isView(buffer)) {
        bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else if (Array.isArray(buffer)) {
        bytes = new Uint8Array(buffer);
    } else {
        throw new Error(t('mv_bin_invalid'));
    }

    if (bytes.byteLength < 16) {
        throw new Error(t('mv_bin_short_header'));
    }

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const flags = dv.getUint32(8, true);
    const uniqueRaw = dv.getUint32(12, true);
    const expectedPixels = width * height * 4;
    if (bytes.byteLength < 16 + expectedPixels) {
        throw new Error(t('mv_bin_short_pixels'));
    }

    const rgba = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 16, expectedPixels);
    return {
        width,
        height,
        isIndexed: !!(flags & 1),
        hasAlpha: !!(flags & 2),
        hasEmbeddedPalette: !!(flags & 4),
        uniqueColors: uniqueRaw === 0xFFFFFFFF ? null : uniqueRaw,
        rgba
    };
}

/* ==========================================================================
   HIGH-DPI PHYSICAL-PIXEL CANVAS ALIGNMENT & MONITOR-SWITCH RE-SNAP
   ========================================================================== */

function _mvSnapCanvasWrapper(wrapEl) {
    if (!wrapEl || !document.contains(wrapEl)) return;
    const dpr = window.devicePixelRatio || 1;
    wrapEl.style.transform = '';
    const rect = wrapEl.getBoundingClientRect();
    const fracX = rect.left - Math.round(rect.left * dpr) / dpr;
    const fracY = rect.top - Math.round(rect.top * dpr) / dpr;
    if (Math.abs(fracX) > 0.001 || Math.abs(fracY) > 0.001) {
        wrapEl.style.transform = `translate(${-fracX}px, ${-fracY}px)`;
    }
}

function _mvBindGlobalDprListener() {
    if (_mvDprListenerBound) return;
    _mvDprListenerBound = true;

    const onDprOrResize = () => {
        _mvLiveImageCtxs.forEach((ctx) => {
            if (ctx && typeof ctx.applyCanvasSizing === 'function') {
                ctx.applyCanvasSizing();
            }
        });
    };

    const watchDprChange = () => {
        if (_mvDprMediaQuery) {
            try {
                _mvDprMediaQuery.removeEventListener('change', handleDprChange);
            } catch (_) {}
        }
        if (typeof window.matchMedia === 'function') {
            _mvDprMediaQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
            try {
                _mvDprMediaQuery.addEventListener('change', handleDprChange);
            } catch (_) {}
        }
    };

    const handleDprChange = () => {
        onDprOrResize();
        watchDprChange();
    };

    window.addEventListener('resize', onDprOrResize);
    watchDprChange();
}

/* ==========================================================================
   NON-MODAL FLOATING PALETTE POPOVER (LIVE HOVER PREVIEW)
   ========================================================================== */

function _mvMatchesPaletteFilter(pal, queryText) {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return true;
    const name = String(pal.name || '').toLowerCase();
    const origin = String(_mvFormatOriginLabel(pal) || pal.originLabel || '').toLowerCase();
    const tip = String(pal.fullPathTooltip || '').toLowerCase();
    const gameTag = String(pal.gameTag || _dlgBuiltinGameTag(pal) || '').toLowerCase();
    const groupLabel = _dlgIsBuiltinPalette(pal) ? String(_dlgBuiltinGroupLabel(pal) || '').toLowerCase() : '';
    const origBadge = _dlgIsBuiltinPalette(pal) ? String(_dlgFormatBuiltinBadgeText(pal) || '').toLowerCase() : '';
    if (q.includes('*') || q.includes('?')) {
        const escaped = q
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        try {
            const re = new RegExp(`^${escaped}$`, 'i');
            if (re.test(name)) return true;
        } catch (_) {}
    }
    return name.includes(q)
        || origin.includes(q)
        || tip.includes(q)
        || (!!gameTag && gameTag.includes(q))
        || (!!groupLabel && groupLabel.includes(q))
        || (!!origBadge && origBadge.includes(q));
}

function _mvEnsurePopoverEl() {
    if (_mvPopoverEl && document.contains(_mvPopoverEl)) {
        return _mvPopoverEl;
    }
    _mvPopoverEl = document.createElement('div');
    _mvPopoverEl.id = 'amePalettePopover';
    _mvPopoverEl.className = 'palette-popover';
    _mvPopoverEl.setAttribute('role', 'dialog');
    _mvPopoverEl.setAttribute('aria-label', t('mv_popover_aria'));
    document.body.appendChild(_mvPopoverEl);

    if (!_mvPopoverGlobalBound) {
        _mvPopoverGlobalBound = true;
        document.addEventListener('mousedown', (e) => {
            if (!_mvPopoverEl || !_mvPopoverEl.classList.contains('active')) return;
            if (_mvPopoverEl.contains(e.target)) return;
            if (e.target && e.target.closest && e.target.closest('.palette-pill')) return;
            if (_mvPopoverAnchorEl && (_mvPopoverAnchorEl === e.target || _mvPopoverAnchorEl.contains(e.target))) return;
            _mvClosePalettePopover(true);
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && _mvPopoverEl && _mvPopoverEl.classList.contains('active')) {
                e.preventDefault();
                e.stopPropagation();
                _mvClosePalettePopover(true);
            }
        });
        window.addEventListener('ame:popups-hidden', () => {
            _mvClosePalettePopover(true);
        });
    }

    return _mvPopoverEl;
}

function _mvClosePalettePopover(revertHover = true) {
    const ownerCtx = _mvPopoverCtx;
    _mvPopoverCtx = null;
    _mvPopoverAnchorEl = null;
    if (_mvPopoverEl) {
        _mvPopoverEl.classList.remove('active');
    }
    document.querySelectorAll('.palette-pill.active').forEach((el) => el.classList.remove('active'));
    if (revertHover && ownerCtx && typeof ownerCtx.revertHoverPreview === 'function') {
        ownerCtx.revertHoverPreview();
    }
}

async function _mvDiscoverPalettesForPane(pane, forceRefresh = false) {
    if (!pane || !pane.location) return [];
    const profile = resolveProfileForLocation(pane.location);
    const profileDir = profile && profile.path ? profile.path : null;
    const partnerLocation = _mvGetPartnerLocationForPane(pane);
    const prevExternals = _mvDiscoveredPalettes.filter((p) => p && p.originKind === 'external' && p.target);
    try {
        const list = await api.discoverContextPalettes({
            location: pane.location,
            profileDir,
            partnerLocation,
            forceRefresh: !!forceRefresh
        });
        const fresh = Array.isArray(list) ? list : [];
        const seen = new Set(fresh.map((p) => _mvMediaTargetKey(p && p.target)));
        const keptExt = [];
        for (let i = 0; i < prevExternals.length; i++) {
            const ext = prevExternals[i];
            const k = _mvMediaTargetKey(ext.target);
            if (k && !seen.has(k)) {
                seen.add(k);
                keptExt.push(ext);
            }
        }
        _mvDiscoveredPalettes = keptExt.concat(fresh);
        return _mvDiscoveredPalettes;
    } catch (err) {
        console.warn('[media_viewer] discoverContextPalettes failed:', err);
        _mvDiscoveredPalettes = prevExternals;
        return _mvDiscoveredPalettes;
    }
}

async function _mvOpenPalettePopover(anchorEl, ctx) {
    const pop = _mvEnsurePopoverEl();
    if (pop.classList.contains('active')) {
        const sameAnchor = anchorEl && _mvPopoverAnchorEl === anchorEl;
        _mvClosePalettePopover(true);
        if (sameAnchor) return;
    }

    hideAllPopups();
    _mvPopoverCtx = ctx || null;
    _mvPopoverAnchorEl = anchorEl || null;
    if (anchorEl && anchorEl.classList && anchorEl.classList.contains('palette-pill')) {
        anchorEl.classList.add('active');
    }

    let scopeTab = 'all';
    let filterText = '';
    let hoverTimer = null;
    let keyboardIdx = -1;
    let lastOrderedRows = [];
    const isPickerOnlyPopover = !!(ctx && ctx.pickerOnly);
    const isAutoActive = () => !getRememberedViewerPalette('image');

    pop.innerHTML = `
        <div class="palette-popover-header">
            <input type="text" class="palette-popover-filter" placeholder="${escapeHtml(t('mv_popover_filter_placeholder'))}" autocomplete="off" spellcheck="false">
            ${isPickerOnlyPopover ? '' : `<button type="button" class="palette-popover-auto-btn${isAutoActive() ? ' active' : ''}" data-pop-act="auto" data-tooltip="${escapeHtml(t('shp_popover_auto_tip'))}">${escapeHtml(t('shp_ed_btn_auto'))}</button>`}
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

    // Position non-modally beside the owning container so the preview canvas stays visible
    pop.classList.add('active');
    const pad = 10;
    const popRect = pop.getBoundingClientRect();
    const pipWinEl = anchorEl && anchorEl.closest ? anchorEl.closest('.pip-window') : null;
    const drawerEl = document.getElementById('inspectorDrawer');
    const anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : (drawerEl ? drawerEl.getBoundingClientRect() : null);

    let left = pad;
    let top = 80;
    if (pipWinEl) {
        const wRect = pipWinEl.getBoundingClientRect();
        const tryRight = wRect.right + 10;
        const tryLeft = wRect.left - popRect.width - 10;
        if (tryLeft >= pad) {
            left = tryLeft;
        } else if (tryRight + popRect.width <= window.innerWidth - pad) {
            left = tryRight;
        } else if (anchorRect) {
            left = Math.min(window.innerWidth - popRect.width - pad, Math.max(pad, anchorRect.left));
        }
        top = anchorRect
            ? Math.min(window.innerHeight - popRect.height - pad, Math.max(pad, anchorRect.top - 10))
            : Math.min(window.innerHeight - popRect.height - pad, Math.max(pad, wRect.top));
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

    const getFilteredList = () => {
        const favKeys = new Set((state.favoritePalettes || []).map((f) => _mvMediaTargetKey(f.target)));
        return _mvDiscoveredPalettes.filter((p) => {
            if (scopeTab === 'favorites') {
                if (!favKeys.has(_mvMediaTargetKey(p.target))) return false;
            } else if (scopeTab === 'context') {
                if (!_MV_CONTEXT_ORIGIN_KINDS.has(p.originKind)) return false;
            } else if (scopeTab === 'profile') {
                if (p.originKind !== 'profile') return false;
            } else if (scopeTab === 'builtin') {
                if (!_dlgIsBuiltinPalette(p)) return false;
            }
            return _mvMatchesPaletteFilter(p, filterText);
        });
    };

    const commitPalette = (palSource, togglePin = false, closePopover = true) => {
        if (hoverTimer) {
            clearTimeout(hoverTimer);
            hoverTimer = null;
        }
        if (ctx && ctx.pickerOnly) {
            if (closePopover) {
                _mvClosePalettePopover(false);
            }
            if (typeof ctx.onPickPalette === 'function') {
                ctx.onPickPalette(palSource);
            }
            return;
        }
        const tab = getActiveTab();
        const isPipOwner = !!(ctx && ctx.isPip);
        if (!isPipOwner) {
            rememberViewerPalette('image', palSource);
        }
        if (!isPipOwner || togglePin) {
            if (tab && tab.kind === 'explorer') {
                if (togglePin) {
                    const samePinned = tab.pinnedPalette && _mvMediaTargetKey(tab.pinnedPalette.target) === _mvMediaTargetKey(palSource.target);
                    tab.pinnedPalette = samePinned ? null : palSource;
                } else if (tab.pinnedPalette) {
                    tab.pinnedPalette = palSource;
                }
            }
        }
        if (autoBtn) {
            autoBtn.classList.toggle('active', isAutoActive());
        }
        if (closePopover) {
            _mvClosePalettePopover(false);
        }
        if (ctx && typeof ctx.applyCommittedPalette === 'function') {
            ctx.applyCommittedPalette(palSource);
        }
    };

    const renderList = () => {
        const rows = getFilteredList();
        const isPickerOnly = !!(ctx && ctx.pickerOnly);
        const activePal = isPickerOnly ? null : _mvGetEffectivePaletteForCtx(ctx);
        const activeKey = isPickerOnly
            ? (typeof ctx.getSelectedTargetKey === 'function' ? String(ctx.getSelectedTargetKey() || '') : '')
            : (activePal ? _mvMediaTargetKey(activePal.target) : '');
        const pinnedPal = (getActiveTab() && getActiveTab().pinnedPalette) ? getActiveTab().pinnedPalette : null;
        const pinnedKey = pinnedPal ? _mvMediaTargetKey(pinnedPal.target) : '';
        const favKeys = new Set((state.favoritePalettes || []).map((f) => _mvMediaTargetKey(f.target)));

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
            const pKey = _mvMediaTargetKey(p.target);
            const isActive = (!!activeKey && pKey === activeKey) || idx === keyboardIdx;
            const isFav = favKeys.has(pKey);
            const isPinned = pKey === pinnedKey;
            const isBuiltinRow = p.originKind === 'builtin' || (scopeTab === 'builtin' && _dlgIsBuiltinPalette(p));
            const stripHtml = _mvBuildStripSpansHtml(p.previewStrip);
            const badgeHtml = _dlgRenderPaletteOriginBadgeHtml(p, _mvFormatOriginLabel(p));
            const pinActionHtml = isPickerOnly
                ? ''
                : `<button type="button" class="palette-pin-btn ${isPinned ? 'pinned' : ''}" data-row-act="pin" data-tooltip="${escapeHtml(isPinned ? t('mv_popover_unpin_tip') : t('mv_popover_pin_tip'))}">${ICONS.pin}</button>`;

            return `
                <div class="palette-list-row${isActive ? ' active' : ''}${isBuiltinRow ? ' is-builtin' : ''}" data-pal-idx="${idx}" data-tooltip="${escapeHtml(p.fullPathTooltip || p.name)}">
                    <div class="palette-strip-bar">${stripHtml}</div>
                    <div class="palette-row-info">
                        <div class="palette-row-name">${escapeHtml(p.name)}</div>
                        ${badgeHtml}
                    </div>
                    <div class="palette-row-actions">
                        <button type="button" class="history-star-btn ${isFav ? 'favorite' : ''}" data-row-act="fav" data-tooltip="${escapeHtml(isFav ? t('mv_popover_unfav_tip') : t('mv_popover_fav_tip'))}">${isFav ? '★' : '☆'}</button>
                        ${pinActionHtml}
                    </div>
                </div>
            `;
        });
        lastOrderedRows = grouped.orderedRows;
        listEl.innerHTML = grouped.html;

        listEl.querySelectorAll('.palette-list-row').forEach((rowEl) => {
            const idx = Number(rowEl.getAttribute('data-pal-idx'));
            const pal = lastOrderedRows[idx];
            if (!pal) return;

            rowEl.addEventListener('mouseenter', () => {
                if (hoverTimer) clearTimeout(hoverTimer);
                hoverTimer = setTimeout(() => {
                    hoverTimer = null;
                    if (pop.classList.contains('active') && ctx && typeof ctx.previewHoveredPalette === 'function') {
                        ctx.previewHoveredPalette(pal);
                    }
                }, 45);
            });

            rowEl.addEventListener('click', (e) => {
                if (e.target.closest('[data-row-act]')) return;
                commitPalette(pal, false);
            });

            const favBtn = rowEl.querySelector('[data-row-act="fav"]');
            if (favBtn) {
                favBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const isBuiltinTarget = _dlgIsBuiltinPaletteTarget(pal.target);
                    const profile = isBuiltinTarget ? null : resolveProfileForLocation(ctx.pane.location);
                    _mvToggleFavoriteTarget({
                        target: pal.target,
                        alias: pal.name,
                        gameTag: pal.gameTag || (isBuiltinTarget ? _dlgBuiltinGameTag(pal) : null) || null,
                        profileId: profile ? profile.id : null
                    });
                    renderList();
                });
            }

            const pinBtn = rowEl.querySelector('[data-row-act="pin"]');
            if (pinBtn) {
                pinBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    commitPalette(pal, true);
                });
            }
        });

        refreshTooltips(listEl);
    };

    listEl.addEventListener('mouseleave', () => {
        if (hoverTimer) {
            clearTimeout(hoverTimer);
            hoverTimer = null;
        }
        if (ctx && typeof ctx.revertHoverPreview === 'function') {
            ctx.revertHoverPreview();
        }
    });

    pop.querySelectorAll('[data-pop-scope]').forEach((btn) => {
        btn.addEventListener('click', () => {
            scopeTab = btn.getAttribute('data-pop-scope') || 'all';
            keyboardIdx = -1;
            pop.querySelectorAll('[data-pop-scope]').forEach((b) => {
                b.classList.toggle('active', b === btn);
            });
            renderList();
        });
    });

    if (autoBtn && !isPickerOnlyPopover) {
        autoBtn.addEventListener('click', async () => {
            const isPipOwner = !!(ctx && ctx.isPip);
            if (!isPipOwner) {
                clearRememberedViewerPalette('image');
            }
            autoBtn.classList.toggle('active', isAutoActive());
            const tab = !isPipOwner ? getActiveTab() : null;
            if (!(tab && tab.kind === 'explorer' && tab.pinnedPalette) && ctx && typeof ctx.applyAutoPalette === 'function') {
                await ctx.applyAutoPalette();
            }
            if (_mvPopoverCtx === ctx && pop.classList.contains('active')) {
                renderList();
            }
        });
    }
    pop.querySelector('[data-pop-act="close"]').addEventListener('click', () => _mvClosePalettePopover(true));
    const browseBtn = pop.querySelector('[data-pop-act="browse"]');
    if (browseBtn) {
        browseBtn.addEventListener('click', async () => {
            try {
                const picked = await api.pickPaletteFile();
                if (!picked || !picked.target) return;
                _mvPrependUniquePalette(picked);
                if (ctx && ctx.pickerOnly) {
                    commitPalette(picked, false, true);
                    return;
                }
                commitPalette(picked, false, false);
                showNotification(t('mv_active_palette_set', { name: picked.name }), 'success', 2600);
                if (_mvPopoverCtx === ctx && pop.classList.contains('active')) {
                    if (scopeTab === 'favorites' || scopeTab === 'profile' || scopeTab === 'builtin') {
                        scopeTab = 'all';
                        pop.querySelectorAll('[data-pop-scope]').forEach((b) => {
                            b.classList.toggle('active', b.getAttribute('data-pop-scope') === 'all');
                        });
                    }
                    if (filterText && !_mvMatchesPaletteFilter(picked, filterText)) {
                        filterText = '';
                        if (filterInput) filterInput.value = '';
                    }
                    keyboardIdx = -1;
                    renderList();
                    listEl.scrollTop = 0;
                }
            } catch (err) {
                showNotification(err && err.message ? err.message : t('mv_palette_load_error'), 'error', 4000);
            }
        });
    }
    pop.querySelector('[data-pop-act="refresh"]').addEventListener('click', async () => {
        listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_updating'))}</div>`;
        await _mvDiscoverPalettesForPane(ctx.pane, true);
        if (_mvPopoverCtx !== ctx || !pop.classList.contains('active')) return;
        renderList();
    });

    filterInput.addEventListener('input', () => {
        filterText = filterInput.value;
        keyboardIdx = -1;
        renderList();
    });

    filterInput.addEventListener('keydown', (e) => {
        const rows = lastOrderedRows;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (rows.length > 0) {
                keyboardIdx = (keyboardIdx + 1) % rows.length;
                renderList();
                const selEl = listEl.querySelector(`[data-pal-idx="${keyboardIdx}"]`);
                if (selEl && typeof selEl.scrollIntoView === 'function') selEl.scrollIntoView({ block: 'nearest' });
                if (ctx && typeof ctx.previewHoveredPalette === 'function') {
                    ctx.previewHoveredPalette(lastOrderedRows[keyboardIdx]);
                }
            }
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (rows.length > 0) {
                keyboardIdx = (keyboardIdx - 1 + rows.length) % rows.length;
                renderList();
                const selEl = listEl.querySelector(`[data-pal-idx="${keyboardIdx}"]`);
                if (selEl && typeof selEl.scrollIntoView === 'function') selEl.scrollIntoView({ block: 'nearest' });
                if (ctx && typeof ctx.previewHoveredPalette === 'function') {
                    ctx.previewHoveredPalette(lastOrderedRows[keyboardIdx]);
                }
            }
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const picked = keyboardIdx >= 0 ? rows[keyboardIdx] : rows[0];
            if (picked) commitPalette(picked, false);
        }
    });

    refreshTooltips(pop);
    filterInput.focus();
    await _mvDiscoverPalettesForPane(ctx.pane, false);
    if (_mvPopoverCtx !== ctx || !pop.classList.contains('active')) return;
    renderList();
}

async function _mvCyclePaletteForCtx(ctx, delta = 1) {
    if (!ctx || !ctx.pane) return false;
    if (_mvDiscoveredPalettes.length === 0) {
        await _mvDiscoverPalettesForPane(ctx.pane);
    }
    if (_mvDiscoveredPalettes.length === 0) {
        showNotification(t('mv_cycle_no_palettes'), 'info', 2500);
        return false;
    }
    const tab = getActiveTab();
    const cur = _mvGetEffectivePaletteForCtx(ctx);
    const curKey = cur ? _mvMediaTargetKey(cur.target) : '';
    const idx = curKey ? _mvDiscoveredPalettes.findIndex((p) => _mvMediaTargetKey(p.target) === curKey) : -1;
    const nextIdx = idx < 0
        ? (delta > 0 ? 0 : _mvDiscoveredPalettes.length - 1)
        : (idx + delta + _mvDiscoveredPalettes.length) % _mvDiscoveredPalettes.length;
    const nextPal = _mvDiscoveredPalettes[nextIdx];
    if (!nextPal) return false;

    if (!ctx.isPip) {
        rememberViewerPalette('image', nextPal);
        if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
            tab.pinnedPalette = nextPal;
        }
    }
    if (typeof ctx.applyCommittedPalette === 'function') {
        ctx.applyCommittedPalette(nextPal);
    }
    return true;
}

export function openPalettePopoverForActiveViewer() {
    if (!_mvActiveImageCtx || !_mvActiveImageCtx.pillBtn || !document.contains(_mvActiveImageCtx.pillBtn)) {
        return false;
    }
    _mvOpenPalettePopover(_mvActiveImageCtx.pillBtn, _mvActiveImageCtx);
    return true;
}

export async function cycleActivePalette(delta = 1) {
    return _mvCyclePaletteForCtx(_mvActiveImageCtx, delta);
}

/* ==========================================================================
   SAVE RESULT RELOAD & SWAP-LOCKED HANDLER
   ========================================================================== */

async function _mvHandleMediaSaveResult(res, destLocation, fallbackPane, formatSuccessMsg) {
    if (!res) return null;
    if (res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, fallbackPane);
        if (!recovered || recovered.status === 'cancelled') return recovered;
    }

    // Reload matching active or partner pane so newly saved file appears selected immediately
    const tab = getActiveTab();
    const panes = tab && tab.kind === 'explorer'
        ? [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean)
        : [];
    for (let i = 0; i < panes.length; i++) {
        if (locationsEqual(panes[i].location, destLocation)) {
            await reloadPane(panes[i], { selectName: res.savedName || null });
        }
    }

    const msg = typeof formatSuccessMsg === 'function' ? formatSuccessMsg(res.savedName || '') : String(formatSuccessMsg || '');
    if (msg) showNotification(msg, 'success', 3800);
    return res;
}

/* ==========================================================================
   EXPORTED CONVERSION & EXTRACTION ACTIONS (TOOLBAR + CONTEXT MENUS)
   ========================================================================== */

export async function openConvertPaletteAction(pane, entry, presetTargetFormat = null) {
    if (!pane || !entry) return null;
    const target = buildMediaTarget(pane, entry);
    if (!target) return null;

    let currentFormat = '';
    let isSixBit = null;
    try {
        const info = await api.readPalette({ target });
        currentFormat = info ? (info.format || '') : '';
        isSixBit = info ? Boolean(info.isSixBit) : null;
        if (info) {
            _mvPaletteFormatCache.set(_mvMediaTargetKey(target), _mvDetectPaletteFormatId(currentFormat, isSixBit));
        }
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_palette_read_error'), 'error', 4500);
        return null;
    }

    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showConvertPaletteDialog({
        sourceName: entry.name,
        currentFormat,
        isSixBit,
        initialTargetFormat: presetTargetFormat,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner ? cloneLocation(partner.location) : null
    });
    if (!dlgRes) return null;

    const expectedGen = locationsEqual(dlgRes.dest.location, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;

    try {
        const saved = await api.convertPalette({
            source: target,
            targetFormat: dlgRes.targetFormat,
            dest: dlgRes.dest,
            expectedDestGeneration: expectedGen,
            sourcePaneId: pane.id
        });
        return _mvHandleMediaSaveResult(saved, dlgRes.dest.location, pane, (name) => t('mv_palette_saved', { name }));
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_palette_convert_error'), 'error', 5000);
        return null;
    }
}

export async function openExtractPaletteAction(pane, entry) {
    if (!pane || !entry) return null;
    const target = buildMediaTarget(pane, entry);
    if (!target) return null;

    let imageInfo;
    try {
        imageInfo = await api.inspectImage({ target });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_image_inspect_error'), 'error', 4500);
        return null;
    }

    if (imageInfo && imageInfo.isSvg) {
        showNotification(t('mv_svg_no_extract'), 'warning', 4000);
        return null;
    }

    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showExtractPaletteDialog({
        sourceName: entry.name,
        imageInfo,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner ? cloneLocation(partner.location) : null
    });
    if (!dlgRes) return null;

    const expectedGen = locationsEqual(dlgRes.dest.location, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;

    try {
        const saved = await api.extractPaletteFromImage({
            source: target,
            targetFormat: dlgRes.targetFormat,
            treatIndex0Transparent: dlgRes.treatIndex0Transparent,
            dest: dlgRes.dest,
            expectedDestGeneration: expectedGen,
            sourcePaneId: pane.id
        });
        return _mvHandleMediaSaveResult(saved, dlgRes.dest.location, pane, (name) => t('mv_palette_extracted', { name }));
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_palette_extract_error'), 'error', 5500);
        return null;
    }
}

export async function openConvertImageWithPaletteAction(pane, entry, options = {}) {
    if (!pane || !entry) return null;
    const imageTarget = buildMediaTarget(pane, entry);
    if (!imageTarget) return null;

    const tab = getActiveTab();
    const paletteSource = options.paletteSource || _mvGetEffectivePaletteForTab(tab);
    if (!paletteSource || !paletteSource.target) {
        showNotification(t('mv_pick_palette_first'), 'warning', 4500);
        const popOwner = options.anchorCtx || _mvActiveImageCtx;
        if (popOwner && popOwner.pillBtn) {
            _mvOpenPalettePopover(popOwner.pillBtn, popOwner);
        }
        return null;
    }

    let imageInfo;
    try {
        imageInfo = await api.inspectImage({ target: imageTarget });
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_image_inspect_error'), 'error', 4500);
        return null;
    }

    if (imageInfo && imageInfo.isSvg) {
        showNotification(t('mv_svg_no_convert'), 'warning', 4000);
        return null;
    }

    const partner = getPartnerPane(tab);
    const dlgRes = await showConvertImageWithPaletteDialog({
        sourceName: entry.name,
        imageInfo,
        paletteSource,
        initialMode: options.mode || 'perceptualRedmean',
        initialIndex0Transparent: typeof options.treatIndex0Transparent === 'boolean'
            ? options.treatIndex0Transparent
            : !!imageInfo.hasAlpha,
        initialProtectRemap: !!options.protectRemapBand,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner ? cloneLocation(partner.location) : null
    });
    if (!dlgRes) return null;

    const expectedGen = locationsEqual(dlgRes.dest.location, pane.location) && isMixLocation(pane.location)
        ? pane.generation
        : null;

    try {
        const saved = await api.saveImageWithPalette({
            imageTarget,
            paletteTarget: paletteSource.target,
            mode: dlgRes.mode,
            outputFormat: dlgRes.outputFormat,
            treatIndex0Transparent: dlgRes.treatIndex0Transparent,
            protectRemapBand: dlgRes.protectRemapBand,
            dest: dlgRes.dest,
            expectedDestGeneration: expectedGen,
            sourcePaneId: pane.id
        });
        return _mvHandleMediaSaveResult(saved, dlgRes.dest.location, pane, (name) => t('mv_image_saved', { name }));
    } catch (err) {
        showNotification(err && err.message ? err.message : t('mv_image_convert_error'), 'error', 5500);
        return null;
    }
}

/* ==========================================================================
   PALETTE VIEWER (.PAL — INTERACTIVE 8x32 SWATCH GRID & EDITOR)
   ========================================================================== */

function _mvDetectPaletteFormatId(formatStr, isSixBit) {
    const s = String(formatStr || '').trim().toLowerCase();
    if (s.includes('jasc')) return 'jascPal';
    if (s.includes('8-bit') || s.includes('8bit') || s === 'westwood8bit') return 'westwood8Bit';
    if (s.includes('6-bit') || s.includes('6bit') || s === 'westwood6bit' || isSixBit === true) return 'westwood6Bit';
    return isSixBit === false ? 'westwood8Bit' : 'westwood6Bit';
}

function _mvClampByte(v) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(255, n));
}

function _mvParseHexColor(str) {
    const clean = String(str || '').trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
        return [
            parseInt(clean.slice(0, 2), 16),
            parseInt(clean.slice(2, 4), 16),
            parseInt(clean.slice(4, 6), 16)
        ];
    }
    return null;
}

function _mvCloneColors256(src) {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = (Array.isArray(src) && Array.isArray(src[i])) ? src[i] : [0, 0, 0];
        out[i] = [_mvClampByte(c[0]), _mvClampByte(c[1]), _mvClampByte(c[2])];
    }
    return out;
}

function _mvColorsEqual256(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 256 || b.length !== 256) return false;
    for (let i = 0; i < 256; i++) {
        if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]) return false;
    }
    return true;
}

function _mvQuantize6BitRgb(rgb) {
    const r6 = _mvClampByte(rgb[0]) >> 2;
    const g6 = _mvClampByte(rgb[1]) >> 2;
    const b6 = _mvClampByte(rgb[2]) >> 2;
    return {
        rgb6: [r6, g6, b6],
        rgb8: [(r6 << 2) | (r6 >> 4), (g6 << 2) | (g6 >> 4), (b6 << 2) | (b6 >> 4)]
    };
}

async function _mvRenderPaletteViewer(pane, entry, target, mountEl, inst, seq) {
    const isStale = () => _mvIsStale(mountEl, inst, seq);
    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_reading_palette'))}</div>`;

    let palInfo;
    try {
        palInfo = await api.readPalette({ target });
    } catch (err) {
        if (isStale()) return;
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('mv_palette_load_error'))}</div>`;
        return;
    }
    if (isStale()) return;

    const targetKey = _mvMediaTargetKey(target);
    const sourceFormatId = _mvDetectPaletteFormatId(palInfo.format, palInfo.isSixBit);
    _mvPaletteFormatCache.set(targetKey, sourceFormatId);
    const isSixBit = sourceFormatId === 'westwood6Bit';
    const isReadOnly = isBagLocation(pane.location);

    let originalColors = _mvCloneColors256(palInfo.colorsRgb8);
    let workingColors = _mvCloneColors256(palInfo.colorsRgb8);
    let selectedSet = new Set([0]);
    let anchorIdx = 0;
    let focusedIdx = 0;
    let dragMode = 'swap';
    let undoStack = [];
    let redoStack = [];
    let saving = false;
    let liveInputUndoCaptured = false;
    let suppressNextGridClick = false;
    let dragState = null;

    let refPalette = null;
    let refSelectedSet = new Set([0]);
    let refAnchorIdx = 0;
    let refFocusedIdx = 0;
    let lastFocusedGrid = 'main';
    let refLoadSeq = 0;

    const isFavNow = isEntryFavoritePalette(pane, entry);
    const mainBadgeHtml = isReadOnly
        ? `<span class="pal-badge-readonly">${escapeHtml(t('pal_ref_badge'))}</span>`
        : `<span class="pal-badge-editable">${escapeHtml(t('pal_main_badge'))}</span>`;

    _mvEnsureMediaClass(mountEl, inst);
    mountEl.innerHTML = `
        <div class="pal-studio" data-pal-root tabindex="-1">
            <div class="media-meta-bar">
                <span class="media-meta-pill accent">${escapeHtml(palInfo.format || 'PAL')}</span>
                <span class="media-meta-pill">${escapeHtml(t('mv_pal_colors_count', { count: palInfo.entryCount || 256 }))}</span>
                <span class="media-meta-pill">${escapeHtml(isSixBit ? t('mv_pal_6bit') : t('mv_pal_8bit'))}</span>
                <span class="pal-unsaved-badge" data-pal-dirty hidden><span class="pal-dirty-dot"></span><span>${escapeHtml(t('pal_unsaved'))}</span></span>
            </div>
            <div class="pal-top-actions">
                <button type="button" class="media-btn media-btn-icon" data-pal-act="undo" data-tooltip="${escapeHtml(t('tmpv_btn_undo'))}" aria-label="${escapeHtml(t('tmpv_btn_undo'))}" disabled>${ICONS.undo}</button>
                <button type="button" class="media-btn media-btn-icon" data-pal-act="redo" data-tooltip="${escapeHtml(t('tmpv_btn_redo'))}" aria-label="${escapeHtml(t('tmpv_btn_redo'))}" disabled>${ICONS.redo}</button>
                <button type="button" class="media-btn" data-pal-act="revert" disabled>${escapeHtml(t('pal_act_revert'))}</button>
                <button type="button" class="media-btn btn-accent" data-pal-act="save" disabled>${ICONS.save}<span>${escapeHtml(t('tmpv_btn_save'))}</span></button>
                <span class="pal-top-sep" aria-hidden="true"></span>
                <button type="button" class="media-btn" data-pal-act="compare" data-tooltip="${escapeHtml(t('tt_pal_btn_compare'))}">${ICONS.split}<span>${escapeHtml(t('pal_btn_compare'))}</span></button>
                <button type="button" class="media-btn" data-pal-act="use" data-tooltip="${escapeHtml(t('mv_pal_btn_use_active_tip'))}">${ICONS.palette}<span>${escapeHtml(t('mv_pal_btn_use_active'))}</span></button>
                <button type="button" class="media-btn" data-pal-act="fav" data-pal-key="${escapeHtml(targetKey)}" data-tooltip="${escapeHtml(t('mv_pal_btn_fav_tip'))}">${escapeHtml(isFavNow ? t('mv_fav_btn_on') : t('mv_fav_btn_off'))}</button>
                <button type="button" class="media-btn" data-pal-act="convert" data-tooltip="${escapeHtml(t('mv_pal_btn_convert_tip'))}">${ICONS.download}<span>${escapeHtml(t('mv_pal_btn_convert'))}</span></button>
            </div>
            <div class="pal-workspace">
                <div class="pal-grids-stage" data-pal-grids-stage>
                    <div class="pal-pane-card">
                        <div class="pal-pane-header">
                            <div class="pal-pane-title-wrap">
                                <span class="pal-pane-title" data-tooltip="${escapeHtml(entry.name || '')}">${escapeHtml(entry.name || 'palette.pal')}</span>
                                ${mainBadgeHtml}
                            </div>
                        </div>
                        <div class="pal-grid" data-pal-grid></div>
                    </div>
                    <div class="pal-pane-card pal-ref-pane" data-pal-ref-pane hidden>
                        <div class="pal-pane-header">
                            <div class="pal-pane-title-wrap">
                                <span class="pal-pane-title" data-pal-ref-title></span>
                                <span class="pal-badge-readonly">${escapeHtml(t('pal_ref_badge'))}</span>
                            </div>
                            <div class="pal-pane-header-actions">
                                <button type="button" class="media-btn" data-pal-ref="switch">${escapeHtml(t('pal_ref_btn_switch'))}</button>
                                <button type="button" class="media-btn media-btn-icon" data-pal-ref="close" data-tooltip="${escapeHtml(t('pal_ref_btn_close'))}" aria-label="${escapeHtml(t('pal_ref_btn_close'))}">${ICONS.close}</button>
                            </div>
                        </div>
                        <div class="pal-grid is-ref" data-pal-ref-grid></div>
                        <div class="pal-ref-footer" data-pal-ref-footer>
                            <div class="pal-ref-swatch-info" data-pal-ref-readout></div>
                            <div class="pal-ref-actions">
                                <button type="button" class="media-btn" data-pal-ref="copy">${ICONS.copy}<span>${escapeHtml(t('pal_ref_copy_selected'))}</span></button>
                                <button type="button" class="media-btn btn-accent" data-pal-ref="apply"${isReadOnly ? ' disabled' : ''}>${ICONS.paste}<span>${escapeHtml(t('pal_ref_apply_to_sel'))}</span></button>
                            </div>
                            ${isReadOnly ? '' : `<div class="pal-ref-drag-hint">${escapeHtml(t('pal_ref_drag_hint'))}</div>`}
                        </div>
                    </div>
                </div>
                <div class="pal-tools-rail">
                    <div class="pal-swatch-inspector" data-pal-inspector></div>
                    <div class="pal-edit-bar" data-pal-edit-bar>
                        <div class="pal-section">
                            <div class="pal-section-title">${escapeHtml(t('pal_section_color'))}</div>
                            <div class="pal-edit-row">
                                <input type="color" data-pal-color aria-label="${escapeHtml(t('pal_edit_color'))}" data-tooltip="${escapeHtml(t('pal_edit_color'))}"${isReadOnly ? ' disabled' : ''}>
                                <div class="pal-edit-rgb">
                                    <label>R<input type="number" class="input-dark mono" data-pal-r min="0" max="255" step="1"${isReadOnly ? ' disabled' : ''}></label>
                                    <label>G<input type="number" class="input-dark mono" data-pal-g min="0" max="255" step="1"${isReadOnly ? ' disabled' : ''}></label>
                                    <label>B<input type="number" class="input-dark mono" data-pal-b min="0" max="255" step="1"${isReadOnly ? ' disabled' : ''}></label>
                                </div>
                                <input type="text" class="pal-edit-hex" data-pal-hex maxlength="7" autocomplete="off" spellcheck="false" aria-label="HEX"${isReadOnly ? ' disabled' : ''}>
                                ${isSixBit ? '<span class="pal-6bit-preview" data-pal-6bit></span>' : ''}
                            </div>
                        </div>
                        <div class="pal-section">
                            <div class="pal-section-title">${escapeHtml(t('pal_section_tools'))}</div>
                            <div class="pal-edit-row">
                                <div class="pal-drag-mode" data-tooltip="${escapeHtml(t('tt_pal_drag_mode'))}">
                                    <button type="button" class="pal-drag-mode-btn active" data-pal-drag-mode="swap"${isReadOnly ? ' disabled' : ''}>${escapeHtml(t('pal_drag_swap'))}</button>
                                    <button type="button" class="pal-drag-mode-btn" data-pal-drag-mode="move"${isReadOnly ? ' disabled' : ''}>${escapeHtml(t('pal_drag_move'))}</button>
                                </div>
                                <div class="pal-edit-actions">
                                    <button type="button" class="media-btn" data-pal-ed="copy">${escapeHtml(t('pal_act_copy'))}</button>
                                    <button type="button" class="media-btn" data-pal-ed="paste"${isReadOnly ? ' disabled' : ''}>${escapeHtml(t('pal_act_paste'))}</button>
                                    <button type="button" class="media-btn" data-pal-ed="swap-paste"${isReadOnly ? ' disabled' : ''}>${escapeHtml(t('pal_act_swap_paste'))}</button>
                                    <button type="button" class="media-btn" data-pal-ed="gradient"${isReadOnly ? ' disabled' : ''}>${escapeHtml(t('pal_act_gradient'))}</button>
                                    <button type="button" class="media-btn" data-pal-ed="reverse"${isReadOnly ? ' disabled' : ''}>${escapeHtml(t('pal_act_reverse'))}</button>
                                    <button type="button" class="media-btn" data-pal-ed="invert"${isReadOnly ? ' disabled' : ''}>${escapeHtml(t('pal_act_invert'))}</button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;

    const gridsStageEl = mountEl.querySelector('[data-pal-grids-stage]');
    const gridEl = mountEl.querySelector('[data-pal-grid]');
    const refPaneEl = mountEl.querySelector('[data-pal-ref-pane]');
    const refTitleEl = mountEl.querySelector('[data-pal-ref-title]');
    const refGridEl = mountEl.querySelector('[data-pal-ref-grid]');
    const refReadoutEl = mountEl.querySelector('[data-pal-ref-readout]');
    const refSwitchBtn = mountEl.querySelector('[data-pal-ref="switch"]');
    const refCloseBtn = mountEl.querySelector('[data-pal-ref="close"]');
    const refCopyBtn = mountEl.querySelector('[data-pal-ref="copy"]');
    const refApplyBtn = mountEl.querySelector('[data-pal-ref="apply"]');
    const compareBtn = mountEl.querySelector('[data-pal-act="compare"]');
    const inspEl = mountEl.querySelector('[data-pal-inspector]');
    const dirtyBadge = mountEl.querySelector('[data-pal-dirty]');
    const colorInput = mountEl.querySelector('[data-pal-color]');
    const rInput = mountEl.querySelector('[data-pal-r]');
    const gInput = mountEl.querySelector('[data-pal-g]');
    const bInput = mountEl.querySelector('[data-pal-b]');
    const hexInput = mountEl.querySelector('[data-pal-hex]');
    const sixBitEl = mountEl.querySelector('[data-pal-6bit]');
    const undoBtn = mountEl.querySelector('[data-pal-act="undo"]');
    const redoBtn = mountEl.querySelector('[data-pal-act="redo"]');
    const revertBtn = mountEl.querySelector('[data-pal-act="revert"]');
    const saveBtn = mountEl.querySelector('[data-pal-act="save"]');
    const dragModeBtns = Array.from(mountEl.querySelectorAll('[data-pal-drag-mode]'));
    const gradBtn = mountEl.querySelector('[data-pal-ed="gradient"]');
    const revBtn = mountEl.querySelector('[data-pal-ed="reverse"]');
    const swapPasteBtn = mountEl.querySelector('[data-pal-ed="swap-paste"]');
    const pasteBtn = mountEl.querySelector('[data-pal-ed="paste"]');
    const invertBtn = mountEl.querySelector('[data-pal-ed="invert"]');

    const swatchEls = new Array(256);
    const swFrag = document.createDocumentFragment();
    for (let i = 0; i < 256; i++) {
        const sw = document.createElement('div');
        sw.className = 'pal-swatch';
        sw.setAttribute('data-swatch-idx', String(i));
        const c8 = workingColors[i];
        sw.style.background = `rgb(${c8[0]},${c8[1]},${c8[2]})`;
        swFrag.appendChild(sw);
        swatchEls[i] = sw;
    }
    gridEl.appendChild(swFrag);

    const refSwatchEls = new Array(256);
    const refSwFrag = document.createDocumentFragment();
    for (let i = 0; i < 256; i++) {
        const sw = document.createElement('div');
        sw.className = 'pal-swatch';
        sw.setAttribute('data-ref-swatch-idx', String(i));
        refSwFrag.appendChild(sw);
        refSwatchEls[i] = sw;
    }
    refGridEl.appendChild(refSwFrag);

    const getSortedSelected = () => Array.from(selectedSet)
        .filter((i) => Number.isInteger(i) && i >= 0 && i < 256)
        .sort((a, b) => a - b);

    const getSortedRefSelected = () => Array.from(refSelectedSet)
        .filter((i) => Number.isInteger(i) && i >= 0 && i < 256)
        .sort((a, b) => a - b);

    const isDirty = () => !_mvColorsEqual256(workingColors, originalColors);

    const pushUndoSnapshot = () => {
        undoStack.push(_mvCloneColors256(workingColors));
        if (undoStack.length > _MV_PAL_UNDO_MAX) undoStack.shift();
        redoStack = [];
    };

    const syncGridSwatches = () => {
        for (let i = 0; i < 256; i++) {
            const el = swatchEls[i];
            if (!el) continue;
            const c = workingColors[i];
            el.style.background = `rgb(${c[0]},${c[1]},${c[2]})`;
            const isSel = selectedSet.has(i);
            const isAnc = i === focusedIdx;
            el.classList.toggle('is-selected', isSel);
            el.classList.toggle('selected', isSel);
            el.classList.toggle('is-anchor', isAnc);
        }
    };

    const syncRefSwatches = () => {
        if (!refPalette) return;
        for (let i = 0; i < 256; i++) {
            const el = refSwatchEls[i];
            if (!el) continue;
            const c = refPalette.colors[i] || [0, 0, 0];
            el.style.background = `rgb(${c[0]},${c[1]},${c[2]})`;
            const isSel = refSelectedSet.has(i);
            const isAnc = i === refFocusedIdx;
            el.classList.toggle('is-selected', isSel);
            el.classList.toggle('selected', isSel);
            el.classList.toggle('is-anchor', isAnc);
        }
    };

    const renderRefReadout = (idx) => {
        if (!refReadoutEl) return;
        if (!refPalette) {
            refReadoutEl.innerHTML = `<span class="pal-ref-drag-hint">${escapeHtml(t('pal_ref_empty_hint'))}</span>`;
            return;
        }
        const safeIdx = Math.max(0, Math.min(255, Number(idx) || 0));
        const c8 = refPalette.colors[safeIdx] || [0, 0, 0];
        const hex = _mvRgbToHex(c8);
        const idxHex = `0x${safeIdx.toString(16).toUpperCase().padStart(2, '0')}`;
        const selInfo = refSelectedSet.size > 1 ? ` · (${refSelectedSet.size})` : '';
        refReadoutEl.innerHTML = `
            <span class="pal-swatch-sample" style="width:20px;height:20px;background:${hex};"></span>
            <strong>#${safeIdx} (${idxHex})${escapeHtml(selInfo)}</strong>
            <span class="mono" style="color:var(--accent);">${hex}</span>
            <span style="color:var(--text-muted);">${c8[0]}, ${c8[1]}, ${c8[2]}</span>
        `;
    };

    const renderSwatchDetails = (idx) => {
        const safeIdx = Math.max(0, Math.min(255, Number(idx) || 0));
        const c8 = workingColors[safeIdx] || [0, 0, 0];
        const q = _mvQuantize6BitRgb(c8);
        const hex = _mvRgbToHex(c8);
        const idxHex = `0x${safeIdx.toString(16).toUpperCase().padStart(2, '0')}`;
        const tag = safeIdx === 0
            ? `<span class="media-meta-pill warn">${escapeHtml(t('mv_pal_tag_idx0'))}</span>`
            : (safeIdx >= 16 && safeIdx <= 31 ? `<span class="media-meta-pill accent">${escapeHtml(t('mv_pal_tag_remap'))}</span>` : '');
        const selInfo = selectedSet.size > 1 ? ` · (${selectedSet.size})` : '';

        inspEl.innerHTML = `
            <div class="pal-swatch-sample" style="background:${hex};"></div>
            <div class="pal-swatch-details">
                <div class="pal-swatch-row">
                    <strong>#${safeIdx} (${idxHex})${escapeHtml(selInfo)}</strong>
                    <button type="button" class="pal-hex-copy-btn" data-copy-hex="${hex}" data-tooltip="${escapeHtml(t('mv_pal_copy_hex_tip'))}">${hex}</button>
                    ${tag}
                </div>
                <div class="pal-swatch-row" style="color:var(--text-muted);">
                    <span>RGB8: ${c8[0]}, ${c8[1]}, ${c8[2]}</span>
                    <span>·</span>
                    <span>RGB6: ${q.rgb6[0]}, ${q.rgb6[1]}, ${q.rgb6[2]}</span>
                </div>
            </div>
        `;
        const copyBtn = inspEl.querySelector('[data-copy-hex]');
        if (copyBtn) {
            copyBtn.addEventListener('click', () => {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(hex).then(() => {
                        showNotification(t('mv_pal_hex_copied', { hex }), 'info', 2000);
                    }).catch(() => {});
                }
            });
        }
        refreshTooltips(inspEl);
    };

    const syncEditorControls = () => {
        const c = workingColors[focusedIdx] || [0, 0, 0];
        const hex = _mvRgbToHex(c);
        if (colorInput && document.activeElement !== colorInput) colorInput.value = hex.toLowerCase();
        if (rInput && document.activeElement !== rInput) rInput.value = String(c[0]);
        if (gInput && document.activeElement !== gInput) gInput.value = String(c[1]);
        if (bInput && document.activeElement !== bInput) bInput.value = String(c[2]);
        if (hexInput && document.activeElement !== hexInput) hexInput.value = hex;
        if (sixBitEl) {
            const q = _mvQuantize6BitRgb(c);
            sixBitEl.textContent = `${t('pal_6bit_preview')}: ${q.rgb6[0]},${q.rgb6[1]},${q.rgb6[2]} (${q.rgb8[0]},${q.rgb8[1]},${q.rgb8[2]})`;
        }
        const dirty = isDirty();
        if (dirtyBadge) dirtyBadge.hidden = !dirty;
        if (undoBtn) undoBtn.disabled = isReadOnly || saving || undoStack.length === 0;
        if (redoBtn) redoBtn.disabled = isReadOnly || saving || redoStack.length === 0;
        if (revertBtn) revertBtn.disabled = isReadOnly || saving || !dirty;
        if (saveBtn) saveBtn.disabled = isReadOnly || saving || !dirty;
        if (compareBtn) compareBtn.classList.toggle('active', Boolean(refPalette));
        if (gridsStageEl) gridsStageEl.classList.toggle('has-ref', Boolean(refPalette));
        if (refPaneEl) refPaneEl.hidden = !refPalette;
        if (refApplyBtn) refApplyBtn.disabled = isReadOnly || saving || !refPalette;
        if (refCopyBtn) refCopyBtn.disabled = !refPalette;
        const multi = selectedSet.size >= 2;
        if (gradBtn) gradBtn.disabled = isReadOnly || saving || !multi;
        if (revBtn) revBtn.disabled = isReadOnly || saving || !multi;
        if (invertBtn) invertBtn.disabled = isReadOnly || saving;
        if (pasteBtn) pasteBtn.disabled = isReadOnly || saving;
        if (swapPasteBtn) swapPasteBtn.disabled = isReadOnly || saving || !_mvPalClipboard;
        dragModeBtns.forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-pal-drag-mode') === dragMode);
            btn.disabled = isReadOnly || saving;
        });
    };

    const refreshAll = () => {
        syncGridSwatches();
        syncRefSwatches();
        syncEditorControls();
        renderSwatchDetails(focusedIdx);
        if (refPalette) renderRefReadout(refFocusedIdx);
    };

    const applyColorToSelection = (rgb, recordUndo = true) => {
        if (isReadOnly || saving) return;
        const clean = [_mvClampByte(rgb[0]), _mvClampByte(rgb[1]), _mvClampByte(rgb[2])];
        if (recordUndo) pushUndoSnapshot();
        selectedSet.forEach((idx) => {
            workingColors[idx] = [clean[0], clean[1], clean[2]];
        });
        refreshAll();
    };

    const runCopySwatches = () => {
        const indices = getSortedSelected();
        if (indices.length === 0) return;
        const colors = indices.map((i) => [workingColors[i][0], workingColors[i][1], workingColors[i][2]]);
        _mvPalClipboard = {
            colors,
            sourceKey: targetKey,
            sourceIndices: indices.slice()
        };
        const hexLines = colors.map((c) => _mvRgbToHex(c)).join('\n');
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(hexLines).catch(() => {});
        }
        syncEditorControls();
        showNotification(t('mv_pal_hex_copied', { hex: colors.length === 1 ? hexLines : `${colors.length}` }), 'info', 1800);
    };

    const runCopyRefSwatches = () => {
        if (!refPalette) return;
        const indices = getSortedRefSelected();
        if (indices.length === 0) return;
        const colors = indices.map((i) => {
            const c = refPalette.colors[i] || [0, 0, 0];
            return [c[0], c[1], c[2]];
        });
        _mvPalClipboard = {
            colors,
            sourceKey: `ref:${refPalette.targetKey}`,
            sourceIndices: []
        };
        const hexLines = colors.map((c) => _mvRgbToHex(c)).join('\n');
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(hexLines).catch(() => {});
        }
        syncEditorControls();
        showNotification(t('pal_ref_copied_toast', { count: colors.length }), 'info', 2200);
    };

    const runApplyRefToMain = () => {
        if (!refPalette || isReadOnly || saving) return;
        const refIdx = getSortedRefSelected();
        if (refIdx.length === 0) return;
        const refColors = refIdx.map((i) => {
            const c = refPalette.colors[i] || [0, 0, 0];
            return [c[0], c[1], c[2]];
        });
        pushUndoSnapshot();
        const mainSel = getSortedSelected();
        const nextSel = new Set();
        if (refColors.length === 1 && mainSel.length > 1) {
            for (let k = 0; k < mainSel.length; k++) {
                const dst = mainSel[k];
                workingColors[dst] = [refColors[0][0], refColors[0][1], refColors[0][2]];
                nextSel.add(dst);
            }
        } else if (mainSel.length === refColors.length && mainSel.length > 1) {
            for (let k = 0; k < mainSel.length; k++) {
                const dst = mainSel[k];
                workingColors[dst] = [refColors[k][0], refColors[k][1], refColors[k][2]];
                nextSel.add(dst);
            }
        } else {
            for (let k = 0; k < refColors.length; k++) {
                const dst = focusedIdx + k;
                if (dst >= 256) break;
                workingColors[dst] = [refColors[k][0], refColors[k][1], refColors[k][2]];
                nextSel.add(dst);
            }
        }
        if (nextSel.size > 0) selectedSet = nextSel;
        refreshAll();
    };

    const loadReferencePalette = async (palSource) => {
        if (!palSource || !palSource.target || isStale()) return;
        const mySeq = ++refLoadSeq;
        try {
            const info = await api.readPalette({ target: palSource.target });
            if (isStale() || mySeq !== refLoadSeq) return;
            const refKey = _mvMediaTargetKey(palSource.target);
            const fmtId = _mvDetectPaletteFormatId(info.format, info.isSixBit);
            refPalette = {
                name: palSource.name || 'palette.pal',
                fullPathTooltip: palSource.fullPathTooltip || palSource.name || '',
                format: info.format || 'PAL',
                isSixBit: fmtId === 'westwood6Bit',
                target: palSource.target,
                targetKey: refKey,
                colors: _mvCloneColors256(info.colorsRgb8)
            };
            refSelectedSet = new Set([0]);
            refAnchorIdx = 0;
            refFocusedIdx = 0;
            if (refTitleEl) {
                refTitleEl.textContent = refPalette.name;
                refTitleEl.setAttribute('data-tooltip', refPalette.fullPathTooltip || refPalette.name);
            }
            refreshAll();
            refreshTooltips(refPaneEl);
            showNotification(t('pal_ref_loaded_toast', { name: refPalette.name }), 'success', 2400);
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('mv_palette_load_error'), 'error', 4000);
            }
        }
    };

    const closeReferencePalette = () => {
        refLoadSeq += 1;
        refPalette = null;
        if (lastFocusedGrid === 'ref') lastFocusedGrid = 'main';
        refreshAll();
    };

    const refPickerCtx = {
        pane,
        mountEl,
        isPip: inst.isPip,
        pickerOnly: true,
        getSelectedTargetKey: () => (refPalette ? refPalette.targetKey : ''),
        onPickPalette: (palSource) => loadReferencePalette(palSource)
    };

    const readClipboardColors = async () => {
        if (_mvPalClipboard && Array.isArray(_mvPalClipboard.colors) && _mvPalClipboard.colors.length > 0) {
            return _mvPalClipboard.colors.map((c) => [c[0], c[1], c[2]]);
        }
        if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
            try {
                const txt = await navigator.clipboard.readText();
                const parsed = String(txt || '')
                    .split(/[\r\n,;\s]+/)
                    .map((tok) => _mvParseHexColor(tok))
                    .filter(Boolean);
                if (parsed.length > 0) return parsed;
            } catch (_) {}
        }
        return null;
    };

    const runPasteSwatches = async () => {
        if (isReadOnly || saving) return;
        const clipColors = await readClipboardColors();
        if (!clipColors || clipColors.length === 0) return;
        pushUndoSnapshot();
        const sel = getSortedSelected();
        const nextSel = new Set();
        if (sel.length === clipColors.length && sel.length > 1) {
            for (let k = 0; k < sel.length; k++) {
                const dst = sel[k];
                workingColors[dst] = [clipColors[k][0], clipColors[k][1], clipColors[k][2]];
                nextSel.add(dst);
            }
        } else {
            for (let k = 0; k < clipColors.length; k++) {
                const dst = focusedIdx + k;
                if (dst >= 256) break;
                workingColors[dst] = [clipColors[k][0], clipColors[k][1], clipColors[k][2]];
                nextSel.add(dst);
            }
        }
        if (nextSel.size > 0) selectedSet = nextSel;
        refreshAll();
    };

    const runSwapPasteSwatches = () => {
        if (isReadOnly || saving || !_mvPalClipboard || !_mvPalClipboard.colors.length) return;
        const clip = _mvPalClipboard;
        pushUndoSnapshot();
        const snapshot = _mvCloneColors256(workingColors);
        const samePal = clip.sourceKey === targetKey && Array.isArray(clip.sourceIndices) && clip.sourceIndices.length === clip.colors.length;
        const nextSel = new Set();
        for (let k = 0; k < clip.colors.length; k++) {
            const dst = focusedIdx + k;
            if (dst >= 256) break;
            const prevDst = snapshot[dst];
            workingColors[dst] = [clip.colors[k][0], clip.colors[k][1], clip.colors[k][2]];
            if (samePal) {
                const srcIdx = clip.sourceIndices[k];
                if (srcIdx >= 0 && srcIdx < 256 && srcIdx !== dst) {
                    workingColors[srcIdx] = [prevDst[0], prevDst[1], prevDst[2]];
                }
            }
            nextSel.add(dst);
        }
        if (nextSel.size > 0) selectedSet = nextSel;
        refreshAll();
    };

    const runGradientSelection = () => {
        if (isReadOnly || saving) return;
        const sel = getSortedSelected();
        if (sel.length < 2) return;
        pushUndoSnapshot();
        const cStart = workingColors[sel[0]];
        const cEnd = workingColors[sel[sel.length - 1]];
        const steps = sel.length - 1;
        for (let k = 1; k < steps; k++) {
            const f = k / steps;
            workingColors[sel[k]] = [
                _mvClampByte(cStart[0] + (cEnd[0] - cStart[0]) * f),
                _mvClampByte(cStart[1] + (cEnd[1] - cStart[1]) * f),
                _mvClampByte(cStart[2] + (cEnd[2] - cStart[2]) * f)
            ];
        }
        refreshAll();
    };

    const runReverseSelection = () => {
        if (isReadOnly || saving) return;
        const sel = getSortedSelected();
        if (sel.length < 2) return;
        pushUndoSnapshot();
        const orig = sel.map((i) => [workingColors[i][0], workingColors[i][1], workingColors[i][2]]);
        for (let k = 0; k < sel.length; k++) {
            workingColors[sel[k]] = orig[sel.length - 1 - k];
        }
        refreshAll();
    };

    const runInvertSelection = () => {
        if (isReadOnly || saving) return;
        const sel = getSortedSelected();
        if (sel.length === 0) return;
        pushUndoSnapshot();
        for (let k = 0; k < sel.length; k++) {
            const c = workingColors[sel[k]];
            workingColors[sel[k]] = [255 - c[0], 255 - c[1], 255 - c[2]];
        }
        refreshAll();
    };

    const runUndo = () => {
        if (isReadOnly || saving || undoStack.length === 0) return;
        redoStack.push(_mvCloneColors256(workingColors));
        workingColors = undoStack.pop();
        refreshAll();
    };

    const runRedo = () => {
        if (isReadOnly || saving || redoStack.length === 0) return;
        undoStack.push(_mvCloneColors256(workingColors));
        workingColors = redoStack.pop();
        refreshAll();
    };

    const runRevert = () => {
        if (isReadOnly || saving || !isDirty()) return;
        pushUndoSnapshot();
        workingColors = _mvCloneColors256(originalColors);
        refreshAll();
    };

    const runSavePalette = async () => {
        if (isReadOnly || saving || !isDirty()) return;
        saving = true;
        syncEditorControls();
        try {
            const expectedGen = isMixLocation(pane.location) ? pane.generation : null;
            const saved = await api.saveEditedPalette({
                colorsRgb8: workingColors.map((c) => [c[0], c[1], c[2]]),
                targetFormat: sourceFormatId,
                dest: {
                    location: cloneLocation(pane.location),
                    fileName: entry.name,
                    overwrite: true
                },
                expectedDestGeneration: expectedGen,
                sourcePaneId: pane.id
            });
            const outcome = await _mvHandleMediaSaveResult(saved, pane.location, pane, () => t('pal_saved_ok'));
            if (outcome && !isStale()) {
                if (isSixBit) {
                    workingColors = workingColors.map((c) => _mvQuantize6BitRgb(c).rgb8);
                }
                originalColors = _mvCloneColors256(workingColors);
                refreshAll();
            }
        } catch (err) {
            showNotification(err && err.message ? err.message : t('mv_palette_convert_error'), 'error', 5000);
        } finally {
            saving = false;
            if (!isStale()) syncEditorControls();
        }
    };

    const clearDropTargetVisuals = () => {
        for (let i = 0; i < 256; i++) {
            const el = swatchEls[i];
            if (el) el.classList.remove('is-drop-target');
        }
    };

    const clearDragVisuals = () => {
        gridEl.classList.remove('is-ref-drop-ready');
        for (let i = 0; i < 256; i++) {
            const el = swatchEls[i];
            if (el) el.classList.remove('is-dragging', 'is-drop-target');
            const rel = refSwatchEls[i];
            if (rel) rel.classList.remove('is-dragging');
        }
    };

    const detachDragListeners = () => {
        window.removeEventListener('pointermove', onSwatchPointerMove);
        window.removeEventListener('pointerup', onSwatchPointerUp);
        window.removeEventListener('pointercancel', onSwatchPointerCancel);
        window.removeEventListener('blur', onSwatchPointerCancel);
    };

    const onSwatchPointerMove = (e) => {
        if (!dragState || e.pointerId !== dragState.pointerId) return;
        const dx = e.clientX - dragState.startX;
        const dy = e.clientY - dragState.startY;
        if (!dragState.moved) {
            if ((dx * dx + dy * dy) < 16) return;
            dragState.moved = true;
            if (dragState.source === 'main') {
                if (!selectedSet.has(dragState.originIdx)) {
                    selectedSet = new Set([dragState.originIdx]);
                    anchorIdx = dragState.originIdx;
                    focusedIdx = dragState.originIdx;
                    refreshAll();
                }
                selectedSet.forEach((idx) => {
                    if (swatchEls[idx]) swatchEls[idx].classList.add('is-dragging');
                });
            } else if (dragState.source === 'ref') {
                if (!refSelectedSet.has(dragState.originIdx)) {
                    refSelectedSet = new Set([dragState.originIdx]);
                    refAnchorIdx = dragState.originIdx;
                    refFocusedIdx = dragState.originIdx;
                    refreshAll();
                }
                refSelectedSet.forEach((idx) => {
                    if (refSwatchEls[idx]) refSwatchEls[idx].classList.add('is-dragging');
                });
                gridEl.classList.add('is-ref-drop-ready');
            }
        }
        e.preventDefault();
        clearDropTargetVisuals();
        const under = document.elementFromPoint(e.clientX, e.clientY);
        const sw = under && under.closest ? under.closest('.pal-swatch') : null;
        if (sw && gridEl.contains(sw)) {
            const tIdx = Number(sw.getAttribute('data-swatch-idx'));
            if (Number.isInteger(tIdx) && tIdx >= 0 && tIdx < 256) {
                dragState.targetIdx = tIdx;
                if (dragState.source === 'ref') {
                    const count = Math.min(refSelectedSet.size || 1, 256 - tIdx);
                    for (let k = 0; k < count; k++) {
                        if (swatchEls[tIdx + k]) swatchEls[tIdx + k].classList.add('is-drop-target');
                    }
                } else {
                    sw.classList.add('is-drop-target');
                }
                return;
            }
        }
        dragState.targetIdx = null;
    };

    const onSwatchPointerCancel = () => {
        if (!dragState) return;
        const wasMoved = dragState.moved;
        dragState = null;
        detachDragListeners();
        clearDragVisuals();
        if (wasMoved) {
            suppressNextGridClick = true;
            setTimeout(() => { suppressNextGridClick = false; }, 0);
        }
    };

    const onSwatchPointerUp = (e) => {
        if (!dragState || (e && e.pointerId !== undefined && e.pointerId !== dragState.pointerId)) return;
        const st = dragState;
        dragState = null;
        detachDragListeners();
        clearDragVisuals();
        if (!st.moved) return;
        suppressNextGridClick = true;
        setTimeout(() => { suppressNextGridClick = false; }, 0);
        if (st.targetIdx === null || st.targetIdx === undefined) return;

        if (st.source === 'ref') {
            if (!refPalette || isReadOnly || saving) return;
            const refIdx = getSortedRefSelected();
            if (refIdx.length === 0) return;
            pushUndoSnapshot();
            const len = Math.min(refIdx.length, 256 - st.targetIdx);
            const nextSel = new Set();
            for (let k = 0; k < len; k++) {
                const c = refPalette.colors[refIdx[k]] || [0, 0, 0];
                const dst = st.targetIdx + k;
                workingColors[dst] = [c[0], c[1], c[2]];
                nextSel.add(dst);
            }
            selectedSet = nextSel;
            focusedIdx = st.targetIdx;
            anchorIdx = focusedIdx;
            lastFocusedGrid = 'main';
            refreshAll();
            return;
        }

        const srcIndices = getSortedSelected();
        if (srcIndices.length === 0) return;
        const effectiveMode = e.altKey ? (dragMode === 'swap' ? 'move' : 'swap') : dragMode;

        if (effectiveMode === 'swap') {
            if (srcIndices.length === 1 && srcIndices[0] === st.targetIdx) return;
            pushUndoSnapshot();
            const snap = _mvCloneColors256(workingColors);
            const nextSel = new Set();
            const len = Math.min(srcIndices.length, 256 - st.targetIdx);
            const dstIndices = [];
            for (let k = 0; k < len; k++) dstIndices.push(st.targetIdx + k);
            const dstSet = new Set(dstIndices);
            const usedSrc = srcIndices.slice(0, len);
            const srcSet = new Set(usedSrc);
            const srcOnly = usedSrc.filter((s) => !dstSet.has(s));
            const dstOnly = dstIndices.filter((d) => !srcSet.has(d));
            for (let k = 0; k < len; k++) {
                const sIdx = usedSrc[k];
                const dIdx = dstIndices[k];
                workingColors[dIdx] = [snap[sIdx][0], snap[sIdx][1], snap[sIdx][2]];
                nextSel.add(dIdx);
            }
            for (let j = 0; j < srcOnly.length && j < dstOnly.length; j++) {
                const sIdx = srcOnly[j];
                const dIdx = dstOnly[j];
                workingColors[sIdx] = [snap[dIdx][0], snap[dIdx][1], snap[dIdx][2]];
            }
            selectedSet = nextSel;
            focusedIdx = dstIndices[0];
            anchorIdx = focusedIdx;
            refreshAll();
        } else {
            const srcSet = new Set(srcIndices);
            const movingColors = srcIndices.map((i) => [workingColors[i][0], workingColors[i][1], workingColors[i][2]]);
            const remaining = [];
            let insertPos = 0;
            for (let i = 0; i < 256; i++) {
                if (srcSet.has(i)) continue;
                if (i < st.targetIdx) insertPos += 1;
                remaining.push(workingColors[i]);
            }
            const clampedInsert = Math.max(0, Math.min(remaining.length, insertPos));
            const nextColors = [
                ...remaining.slice(0, clampedInsert),
                ...movingColors,
                ...remaining.slice(clampedInsert)
            ];
            if (_mvColorsEqual256(nextColors, workingColors)) return;
            pushUndoSnapshot();
            workingColors = nextColors;
            const nextSel = new Set();
            for (let k = 0; k < movingColors.length; k++) {
                nextSel.add(clampedInsert + k);
            }
            selectedSet = nextSel;
            focusedIdx = clampedInsert;
            anchorIdx = focusedIdx;
            refreshAll();
        }
    };

    const startGridDrag = (source, e, originIdx) => {
        dragState = {
            source,
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originIdx,
            moved: false,
            targetIdx: null
        };
        window.addEventListener('pointermove', onSwatchPointerMove, { passive: false });
        window.addEventListener('pointerup', onSwatchPointerUp);
        window.addEventListener('pointercancel', onSwatchPointerCancel);
        window.addEventListener('blur', onSwatchPointerCancel);
    };

    gridEl.addEventListener('mouseover', (e) => {
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw) return;
        const idx = Number(sw.getAttribute('data-swatch-idx'));
        if (Number.isFinite(idx)) renderSwatchDetails(idx);
    });
    gridEl.addEventListener('mouseleave', () => {
        renderSwatchDetails(focusedIdx);
    });
    gridEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || isReadOnly || saving) return;
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw || !gridEl.contains(sw)) return;
        const idx = Number(sw.getAttribute('data-swatch-idx'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= 256) return;
        startGridDrag('main', e, idx);
    });
    gridEl.addEventListener('click', (e) => {
        if (suppressNextGridClick) {
            suppressNextGridClick = false;
            return;
        }
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw) return;
        const idx = Number(sw.getAttribute('data-swatch-idx'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= 256) return;
        lastFocusedGrid = 'main';
        if (e.shiftKey) {
            const a = Math.min(anchorIdx, idx);
            const b = Math.max(anchorIdx, idx);
            if (!e.ctrlKey && !e.metaKey) selectedSet.clear();
            for (let k = a; k <= b; k++) selectedSet.add(k);
        } else if (e.ctrlKey || e.metaKey) {
            if (selectedSet.has(idx) && selectedSet.size > 1) {
                selectedSet.delete(idx);
            } else {
                selectedSet.add(idx);
            }
            anchorIdx = idx;
        } else {
            selectedSet = new Set([idx]);
            anchorIdx = idx;
        }
        focusedIdx = idx;
        refreshAll();
    });
    gridEl.addEventListener('contextmenu', (e) => {
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw || !gridEl.contains(sw)) return;
        e.preventDefault();
        e.stopPropagation();
        lastFocusedGrid = 'main';
        const idx = Number(sw.getAttribute('data-swatch-idx'));
        if (Number.isInteger(idx) && idx >= 0 && idx < 256 && !selectedSet.has(idx)) {
            selectedSet = new Set([idx]);
            anchorIdx = idx;
            focusedIdx = idx;
            refreshAll();
        }
        showContextMenu(e.clientX, e.clientY, [
            { label: t('pal_act_copy'), icon: ICONS.copy, onClick: () => runCopySwatches() },
            { label: t('pal_act_paste'), icon: ICONS.paste, disabled: isReadOnly || saving, onClick: () => runPasteSwatches() },
            { label: t('pal_act_swap_paste'), icon: ICONS.repeat, disabled: isReadOnly || saving || !_mvPalClipboard, onClick: () => runSwapPasteSwatches() },
            { separator: true },
            { label: t('pal_act_gradient'), icon: ICONS.sparkles, disabled: isReadOnly || saving || selectedSet.size < 2, onClick: () => runGradientSelection() },
            { label: t('pal_act_reverse'), icon: ICONS.flipH, disabled: isReadOnly || saving || selectedSet.size < 2, onClick: () => runReverseSelection() },
            { label: t('pal_act_invert'), icon: ICONS.eye, disabled: isReadOnly || saving, onClick: () => runInvertSelection() }
        ]);
    });

    refGridEl.addEventListener('mouseover', (e) => {
        if (!refPalette) return;
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw) return;
        const idx = Number(sw.getAttribute('data-ref-swatch-idx'));
        if (Number.isFinite(idx)) renderRefReadout(idx);
    });
    refGridEl.addEventListener('mouseleave', () => {
        if (refPalette) renderRefReadout(refFocusedIdx);
    });
    refGridEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !refPalette || isReadOnly || saving) return;
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw || !refGridEl.contains(sw)) return;
        const idx = Number(sw.getAttribute('data-ref-swatch-idx'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= 256) return;
        startGridDrag('ref', e, idx);
    });
    refGridEl.addEventListener('click', (e) => {
        if (suppressNextGridClick) {
            suppressNextGridClick = false;
            return;
        }
        if (!refPalette) return;
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw) return;
        const idx = Number(sw.getAttribute('data-ref-swatch-idx'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= 256) return;
        lastFocusedGrid = 'ref';
        if (e.shiftKey) {
            const a = Math.min(refAnchorIdx, idx);
            const b = Math.max(refAnchorIdx, idx);
            if (!e.ctrlKey && !e.metaKey) refSelectedSet.clear();
            for (let k = a; k <= b; k++) refSelectedSet.add(k);
        } else if (e.ctrlKey || e.metaKey) {
            if (refSelectedSet.has(idx) && refSelectedSet.size > 1) {
                refSelectedSet.delete(idx);
            } else {
                refSelectedSet.add(idx);
            }
            refAnchorIdx = idx;
        } else {
            refSelectedSet = new Set([idx]);
            refAnchorIdx = idx;
        }
        refFocusedIdx = idx;
        refreshAll();
    });
    refGridEl.addEventListener('contextmenu', (e) => {
        if (!refPalette) return;
        const sw = e.target && e.target.closest ? e.target.closest('.pal-swatch') : null;
        if (!sw || !refGridEl.contains(sw)) return;
        e.preventDefault();
        e.stopPropagation();
        lastFocusedGrid = 'ref';
        const idx = Number(sw.getAttribute('data-ref-swatch-idx'));
        if (Number.isInteger(idx) && idx >= 0 && idx < 256 && !refSelectedSet.has(idx)) {
            refSelectedSet = new Set([idx]);
            refAnchorIdx = idx;
            refFocusedIdx = idx;
            refreshAll();
        }
        const focusedHex = _mvRgbToHex(refPalette.colors[refFocusedIdx] || [0, 0, 0]);
        showContextMenu(e.clientX, e.clientY, [
            { label: t('pal_ref_copy_selected'), icon: ICONS.copy, onClick: () => runCopyRefSwatches() },
            {
                label: t('pal_ctx_ref_copy_hex'),
                icon: ICONS.copy,
                onClick: () => {
                    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                        navigator.clipboard.writeText(focusedHex).then(() => {
                            showNotification(t('mv_pal_hex_copied', { hex: focusedHex }), 'info', 2000);
                        }).catch(() => {});
                    }
                }
            },
            { separator: true },
            { label: t('pal_ctx_ref_apply'), icon: ICONS.paste, disabled: isReadOnly || saving, onClick: () => runApplyRefToMain() }
        ]);
    });

    if (compareBtn) {
        compareBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (refPalette) {
                closeReferencePalette();
            } else {
                _mvOpenPalettePopover(compareBtn, refPickerCtx);
            }
        });
    }
    if (refSwitchBtn) {
        refSwitchBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _mvOpenPalettePopover(refSwitchBtn, refPickerCtx);
        });
    }
    if (refCloseBtn) refCloseBtn.addEventListener('click', closeReferencePalette);
    if (refCopyBtn) refCopyBtn.addEventListener('click', runCopyRefSwatches);
    if (refApplyBtn) refApplyBtn.addEventListener('click', runApplyRefToMain);

    if (colorInput) {
        colorInput.addEventListener('pointerdown', () => { liveInputUndoCaptured = false; });
        colorInput.addEventListener('focus', () => { liveInputUndoCaptured = false; });
        colorInput.addEventListener('input', () => {
            const parsed = _mvParseHexColor(colorInput.value);
            if (!parsed) return;
            const needUndo = !liveInputUndoCaptured;
            liveInputUndoCaptured = true;
            applyColorToSelection(parsed, needUndo);
        });
        colorInput.addEventListener('change', () => { liveInputUndoCaptured = false; });
    }

    const bindRgbChannel = (el, chIdx) => {
        if (!el) return;
        el.addEventListener('input', () => {
            const cur = workingColors[focusedIdx] || [0, 0, 0];
            const next = [cur[0], cur[1], cur[2]];
            next[chIdx] = _mvClampByte(el.value);
            applyColorToSelection(next, true);
        });
    };
    bindRgbChannel(rInput, 0);
    bindRgbChannel(gInput, 1);
    bindRgbChannel(bInput, 2);

    if (hexInput) {
        const applyHex = () => {
            const parsed = _mvParseHexColor(hexInput.value);
            if (!parsed) {
                hexInput.value = _mvRgbToHex(workingColors[focusedIdx] || [0, 0, 0]);
                return;
            }
            applyColorToSelection(parsed, true);
        };
        hexInput.addEventListener('change', applyHex);
        hexInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                applyHex();
            }
        });
    }

    dragModeBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const next = btn.getAttribute('data-pal-drag-mode');
            if (next === 'swap' || next === 'move') {
                dragMode = next;
                syncEditorControls();
            }
        });
    });

    mountEl.querySelectorAll('[data-pal-ed]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const act = btn.getAttribute('data-pal-ed');
            if (act === 'copy') runCopySwatches();
            else if (act === 'paste') runPasteSwatches();
            else if (act === 'swap-paste') runSwapPasteSwatches();
            else if (act === 'gradient') runGradientSelection();
            else if (act === 'reverse') runReverseSelection();
            else if (act === 'invert') runInvertSelection();
        });
    });

    if (undoBtn) undoBtn.addEventListener('click', runUndo);
    if (redoBtn) redoBtn.addEventListener('click', runRedo);
    if (revertBtn) revertBtn.addEventListener('click', runRevert);
    if (saveBtn) saveBtn.addEventListener('click', runSavePalette);

    mountEl.querySelector('[data-pal-act="use"]').addEventListener('click', () => {
        usePaletteEntryAsActive(pane, entry);
    });

    const favBtn = mountEl.querySelector('[data-pal-act="fav"]');
    favBtn.addEventListener('click', () => {
        const added = toggleFavoritePaletteEntry(pane, entry);
        favBtn.textContent = added ? t('mv_fav_btn_on') : t('mv_fav_btn_off');
    });

    mountEl.querySelector('[data-pal-act="convert"]').addEventListener('click', () => {
        openConvertPaletteAction(pane, entry);
    });

    const onPalKeyDown = (e) => {
        if (isStale() || (!e.ctrlKey && !e.metaKey) || e.altKey) return;
        const k = String(e.key || '').toLowerCase();
        if (k === 's' && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            runSavePalette();
            return;
        }
        const tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        if (k === 'z' && !e.shiftKey) {
            e.preventDefault();
            runUndo();
        } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
            e.preventDefault();
            runRedo();
        } else if (k === 'c' && !e.shiftKey) {
            e.preventDefault();
            if (lastFocusedGrid === 'ref' && refPalette) {
                runCopyRefSwatches();
            } else {
                runCopySwatches();
            }
        } else if (k === 'v' && !e.shiftKey) {
            e.preventDefault();
            runPasteSwatches();
        }
    };
    mountEl.addEventListener('keydown', onPalKeyDown);

    inst.cleanup = () => {
        refLoadSeq += 1;
        detachDragListeners();
        dragState = null;
        mountEl.removeEventListener('keydown', onPalKeyDown);
        if (_mvPopoverCtx === refPickerCtx) {
            _mvClosePalettePopover(false);
        }
    };

    refreshAll();
    refreshTooltips(mountEl);
}

/* ==========================================================================
   IMAGE VIEWER (RASTER HiDPI CANVAS + SVG + LIVE PALETTE PREVIEW)
   ========================================================================== */

async function _mvRenderImageViewer(pane, entry, target, mountEl, inst, seq) {
    const isPip = inst.isPip;
    const isStale = () => _mvIsStale(mountEl, inst, seq);
    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_decoding_image'))}</div>`;

    let imageInfo;
    try {
        imageInfo = await api.inspectImage({ target });
    } catch (err) {
        if (isStale()) return;
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(err && err.message ? err.message : t('mv_image_inspect_error'))}</div>`;
        return;
    }
    if (isStale()) return;

    // SVG sandboxed preview path
    if (imageInfo.isSvg && imageInfo.svgText) {
        const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(imageInfo.svgText)}`;
        _mvEnsureMediaClass(mountEl, inst);
        mountEl.innerHTML = `
            <div class="media-meta-bar">
                <span class="media-meta-pill accent">SVG</span>
                <span class="media-meta-pill">${imageInfo.width || 0}×${imageInfo.height || 0}</span>
                <span class="media-meta-pill">${escapeHtml(t('mv_svg_vector'))}</span>
            </div>
            <div class="media-stage checkerboard-bg">
                <img class="media-svg-preview" src="${svgUrl}" alt="${escapeHtml(entry.name)}">
            </div>
        `;
        return;
    }

    // Raster state (hydrated from persisted state.prefs where explicitly set)
    const imgPrefs = (state && state.prefs) || {};
    const allowedModes = PALETTE_APPLY_MODES.filter((m) => imageInfo.isIndexed || m.id !== 'indexSwap');
    const savedApplyMode = (typeof imgPrefs.imgApplyMode === 'string' && allowedModes.some((m) => m.id === imgPrefs.imgApplyMode))
        ? imgPrefs.imgApplyMode
        : null;
    const isPcxColorKeyEligible = String(imageInfo.format || '').toUpperCase() === 'PCX'
        && Number(imageInfo.bpp || 0) !== 32
        && !imageInfo.hasAlpha;
    const isGifImage = String(imageInfo.format || '').toUpperCase() === 'GIF';
    const initialEffectivePal = await _mvResolveInitialImagePalette(pane, imageInfo, isPip);
    if (isStale()) return;
    const viewState = {
        zoomMode: 'manual', // default 1:1 (100%) pixel ratio on open; user can click Fit anytime
        zoom: 1,
        alphaOnly: !!imgPrefs.imgAlphaOnly,
        treatIndex0Transparent: typeof imgPrefs.imgTransparentZero === 'boolean'
            ? imgPrefs.imgTransparentZero
            : !!imageInfo.hasAlpha, // default auto: OFF for opaque images, ON when alpha present
        pcxMagentaTransparent: isPcxColorKeyEligible ? Boolean(_mvSessionPcxMagentaKey) : false,
        compareWithPalette: !!(imageInfo.isIndexed && !imageInfo.hasEmbeddedPalette && initialEffectivePal),
        applyMode: savedApplyMode || 'perceptualRedmean',
        protectRemapBand: !!imgPrefs.imgProtectRemap,
        committedPalette: initialEffectivePal,
        previewPalOverride: null, // live hover preview palette
        currentFrame: null, // decoded RGBA frame { width, height, rgba, ... }
        renderToken: 0
    };

    const getEffectivePalette = () => {
        if (!isPip) {
            const tab = getActiveTab();
            if (tab && tab.kind === 'explorer' && tab.pinnedPalette) {
                return tab.pinnedPalette;
            }
        }
        return viewState.committedPalette || null;
    };

    const modeOptionsHtml = allowedModes
        .map((m) => `<option value="${m.id}" ${m.id === viewState.applyMode ? 'selected' : ''}>${escapeHtml(m.labelKey ? t(m.labelKey) : m.label)}</option>`)
        .join('');

    _mvEnsureMediaClass(mountEl, inst);
    mountEl.innerHTML = `
        <div class="media-toolbar" tabindex="-1" data-mv-root>
            <div class="media-toolbar-row">
                <span class="media-zoom-slot" data-mv-zoom-slot></span>
                <button type="button" class="media-btn${viewState.alphaOnly ? ' active' : ''}" data-mv-act="alpha" data-tooltip="${escapeHtml(t('mv_btn_alpha_tip'))}">${ICONS.eye}<span>${escapeHtml(t('mv_btn_alpha'))}</span></button>
                <button type="button" class="media-btn" data-mv-act="compare" data-tooltip="${escapeHtml(t('mv_btn_compare_tip'))}">${escapeHtml(t('mv_btn_original'))}</button>
                <span class="media-gif-ctrl" data-mv-gif-ctrl hidden>
                    <button type="button" class="media-btn media-btn-icon" data-mv-act="gif-play" aria-label="${escapeHtml(t('av_btn_pause'))}" data-tooltip="${escapeHtml(t('tt_av_play'))}">${ICONS.pause}</button>
                    <span class="media-meta-pill" data-mv-gif-frame>1 / 1</span>
                </span>
                <button type="button" class="media-btn" data-mv-act="extract-pal">${ICONS.sparkles}<span>${escapeHtml(t('mv_btn_extract_pal'))}</span></button>
                <button type="button" class="media-btn btn-accent" data-mv-act="convert-pal" data-tooltip="${escapeHtml(t('mv_btn_convert_pal_tip'))}">${ICONS.palette}<span>${escapeHtml(t('mv_btn_convert_pal'))}</span></button>
            </div>
            <div class="media-toolbar-row media-palette-row">
                <div class="palette-pill-bar">
                    <button type="button" class="media-btn media-btn-icon" data-mv-act="pal-prev" data-hk-tip-action="palette-prev" data-hk-tip-key="mv_btn_pal_prev_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_prev_tip', 'palette-prev'))}">◀</button>
                    <button type="button" class="palette-pill" data-mv-act="pal-popover" data-hk-pal-pill data-hk-pal-fallback="mv_pill_choose_tip" data-hk-pal-path="" data-tooltip="${escapeHtml(getPalettePillTooltip({ defaultTipKey: 'mv_pill_choose_tip' }))}">
                        <span class="palette-strip-mini" data-mv-pill-strip></span>
                        <span class="palette-pill-name" data-mv-pill-name>${escapeHtml(t('mv_pill_choose'))}</span>
                        <span>▾</span>
                    </button>
                    <button type="button" class="media-btn media-btn-icon" data-mv-act="pal-next" data-hk-tip-action="palette-next" data-hk-tip-key="mv_btn_pal_next_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_next_tip', 'palette-next'))}">▶</button>
                    <button type="button" class="palette-pin-btn" data-mv-act="pal-pin" data-tooltip="${escapeHtml(t('mv_btn_pin_tip'))}">${ICONS.pin}</button>
                </div>
                <select class="media-select" data-mv-mode data-tooltip="${escapeHtml(t('mv_mode_select_tip'))}">${modeOptionsHtml}</select>
                <label class="media-check-pill" data-tooltip="${escapeHtml(t('mv_chk_idx0_tip'))}">
                    <input type="checkbox" data-mv-idx0 ${viewState.treatIndex0Transparent ? 'checked' : ''}>
                    <span>${escapeHtml(t('mv_chk_idx0'))}</span>
                </label>
                ${isPcxColorKeyEligible ? `
                <label class="media-check-pill" data-tooltip="${escapeHtml(t('tt_mv_opt_magenta_key'))}">
                    <input type="checkbox" data-mv-magenta-key ${viewState.pcxMagentaTransparent ? 'checked' : ''}>
                    <span>${escapeHtml(t('mv_opt_magenta_key'))}</span>
                </label>
                ` : ''}
                <label class="media-check-pill" data-tooltip="${escapeHtml(t('mv_chk_remap_tip'))}">
                    <input type="checkbox" data-mv-remap ${viewState.protectRemapBand ? 'checked' : ''}>
                    <span>${escapeHtml(t('mv_chk_remap'))}</span>
                </label>
            </div>
        </div>
        <div class="media-stage" data-mv-stage>
            <div class="media-canvas-wrap checkerboard-bg" data-mv-wrap>
                <canvas data-mv-canvas></canvas>
            </div>
        </div>
        <div class="media-meta-bar" data-mv-meta></div>
    `;

    const stageEl = mountEl.querySelector('[data-mv-stage]');
    const wrapEl = mountEl.querySelector('[data-mv-wrap]');
    const canvasEl = mountEl.querySelector('[data-mv-canvas]');
    const zoomSlotEl = mountEl.querySelector('[data-mv-zoom-slot]');
    const alphaBtn = mountEl.querySelector('[data-mv-act="alpha"]');
    const compareBtn = mountEl.querySelector('[data-mv-act="compare"]');
    const gifCtrlEl = mountEl.querySelector('[data-mv-gif-ctrl]');
    const gifPlayBtn = mountEl.querySelector('[data-mv-act="gif-play"]');
    const gifFrameEl = mountEl.querySelector('[data-mv-gif-frame]');
    const pillBtn = mountEl.querySelector('[data-mv-act="pal-popover"]');
    const pillStrip = mountEl.querySelector('[data-mv-pill-strip]');
    const pillName = mountEl.querySelector('[data-mv-pill-name]');
    const pinBtn = mountEl.querySelector('[data-mv-act="pal-pin"]');
    const modeSel = mountEl.querySelector('[data-mv-mode]');
    const idx0Chk = mountEl.querySelector('[data-mv-idx0]');
    const magentaKeyChk = mountEl.querySelector('[data-mv-magenta-key]');
    const remapChk = mountEl.querySelector('[data-mv-remap]');
    const metaEl = mountEl.querySelector('[data-mv-meta]');
    const extractBtn = mountEl.querySelector('[data-mv-act="extract-pal"]');
    const convertBtn = mountEl.querySelector('[data-mv-act="convert-pal"]');

    let gifPlayer = null;
    let gifFallbackUrl = null;
    let gifFallbackImg = null;
    let zoomCtrl = null;

    const syncPalettePill = () => {
        const tab = getActiveTab();
        const pal = viewState.previewPalOverride || getEffectivePalette();
        const isPinned = !!(tab && tab.kind === 'explorer' && tab.pinnedPalette);
        if (pal) {
            const palPath = pal.fullPathTooltip || pal.name || '';
            pillStrip.innerHTML = _mvBuildStripSpansHtml(pal.previewStrip);
            pillName.textContent = pal.name || t('mv_palette_default_alias');
            pillBtn.setAttribute('data-hk-pal-path', palPath);
            pillBtn.setAttribute('data-tooltip', getPalettePillTooltip({ path: palPath, defaultTipKey: 'mv_pill_choose_tip' }));
        } else {
            pillStrip.innerHTML = '';
            pillName.textContent = t('mv_pill_choose');
            pillBtn.setAttribute('data-hk-pal-path', '');
            pillBtn.setAttribute('data-tooltip', getPalettePillTooltip({ defaultTipKey: 'mv_pill_choose_tip' }));
        }
        pinBtn.classList.toggle('pinned', isPinned);
        compareBtn.classList.toggle('active', viewState.compareWithPalette || !!viewState.previewPalOverride);
        compareBtn.textContent = (viewState.compareWithPalette || viewState.previewPalOverride)
            ? t('mv_btn_with_palette')
            : t('mv_btn_original');
    };

    const syncMetaBar = (frame) => {
        const w = frame ? frame.width : (imageInfo.width || 0);
        const h = frame ? frame.height : (imageInfo.height || 0);
        const unique = frame && frame.uniqueColors !== null ? frame.uniqueColors : imageInfo.uniqueColors;
        const maxColors = imageInfo.hasAlpha ? 256 : (viewState.treatIndex0Transparent ? 255 : 256);
        const tooMany = !imageInfo.isIndexed && typeof unique === 'number' && unique > maxColors;

        const pills = [
            `<span class="media-meta-pill accent">${escapeHtml(imageInfo.format || 'IMG')}</span>`,
            `<span class="media-meta-pill">${w}×${h}</span>`,
            `<span class="media-meta-pill">${escapeHtml(imageInfo.isIndexed ? t('mv_meta_indexed_8bit') : `${imageInfo.bpp || 32}-bit`)}</span>`
        ];
        if (typeof unique === 'number') {
            pills.push(`<span class="media-meta-pill ${tooMany ? 'warn' : ''}">${escapeHtml(t('mv_meta_colors', { count: unique > 512 ? '>512' : unique }))}</span>`);
        }
        if (imageInfo.hasAlpha) {
            pills.push(`<span class="media-meta-pill">${escapeHtml(t('mv_meta_alpha'))}</span>`);
        }
        if (isPip) {
            const fileSize = Number(imageInfo.fileSize || (entry ? entry.size : 0)) || 0;
            if (fileSize > 0) {
                pills.push(`<span class="media-meta-pill">${escapeHtml(formatBytes(fileSize))}</span>`);
            }
        }
        metaEl.innerHTML = pills.join('');

        if (extractBtn) {
            extractBtn.setAttribute(
                'data-tooltip',
                tooMany
                    ? t('mv_extract_too_many_tip', { unique, max: maxColors })
                    : t('mv_extract_ok_tip')
            );
        }
    };

    const drawCurrentFrame = () => {
        const frame = viewState.currentFrame;
        if (!frame || !canvasEl) return;
        const { width, height, rgba } = frame;
        canvasEl.width = width;
        canvasEl.height = height;

        const ctx2d = canvasEl.getContext('2d');
        if (!ctx2d) return;
        ctx2d.imageSmoothingEnabled = false;

        const applyMagentaKey = isPcxColorKeyEligible && Boolean(viewState.pcxMagentaTransparent);
        let frameHasTransparency = applyMagentaKey;
        if (!frameHasTransparency && !viewState.alphaOnly && rgba) {
            for (let i = 3; i < rgba.length; i += 4) {
                if (rgba[i] < 255) {
                    frameHasTransparency = true;
                    break;
                }
            }
        }
        if (wrapEl) {
            wrapEl.classList.toggle('checkerboard-bg', !viewState.alphaOnly && frameHasTransparency);
        }

        if (viewState.alphaOnly) {
            const alphaPixels = new Uint8ClampedArray(width * height * 4);
            for (let i = 0; i < rgba.length; i += 4) {
                const keyed = applyMagentaKey && _mvIsPcxMagentaKey(rgba[i], rgba[i + 1], rgba[i + 2]);
                const a = keyed ? 0 : rgba[i + 3];
                alphaPixels[i] = a;
                alphaPixels[i + 1] = a;
                alphaPixels[i + 2] = a;
                alphaPixels[i + 3] = 255;
            }
            ctx2d.putImageData(new ImageData(alphaPixels, width, height), 0, 0);
        } else if (applyMagentaKey) {
            const outPixels = new Uint8ClampedArray(rgba);
            for (let i = 0; i < outPixels.length; i += 4) {
                if (_mvIsPcxMagentaKey(outPixels[i], outPixels[i + 1], outPixels[i + 2])) {
                    outPixels[i + 3] = 0;
                }
            }
            ctx2d.putImageData(new ImageData(outPixels, width, height), 0, 0);
        } else {
            ctx2d.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
        }

        applyCanvasSizing();
    };

    let hasCenteredInitialScroll = false;
    let stagePanCtrl = null;

    const applyCanvasSizing = (recenterMode = 'none') => {
        const frame = viewState.currentFrame;
        if (!frame || !canvasEl || !stageEl || !wrapEl) return;
        const imgW = Math.max(1, frame.width);
        const imgH = Math.max(1, frame.height);
        const dpr = window.devicePixelRatio || 1;
        const prevW = stageEl.scrollWidth;
        const prevH = stageEl.scrollHeight;
        const ratioX = (recenterMode === 'preserve' && prevW > stageEl.clientWidth + 1)
            ? (stageEl.scrollLeft + stageEl.clientWidth / 2) / prevW
            : 0.5;
        const ratioY = (recenterMode === 'preserve' && prevH > stageEl.clientHeight + 1)
            ? (stageEl.scrollTop + stageEl.clientHeight / 2) / prevH
            : 0.5;

        let effectiveScale = viewState.zoom;
        if (viewState.zoomMode === 'fit') {
            const availPhysW = Math.max(32, Math.floor((stageEl.clientWidth - 28) * dpr));
            const availPhysH = Math.max(32, Math.floor((stageEl.clientHeight - 28) * dpr));
            effectiveScale = Math.min(16, availPhysW / imgW, availPhysH / imgH);
        }
        viewState.lastEffectiveScale = effectiveScale;

        const cssW = Math.max(1, Math.round(imgW * effectiveScale)) / dpr;
        const cssH = Math.max(1, Math.round(imgH * effectiveScale)) / dpr;
        canvasEl.style.width = `${cssW}px`;
        canvasEl.style.height = `${cssH}px`;
        wrapEl.style.width = `${cssW}px`;
        wrapEl.style.height = `${cssH}px`;

        if (stageEl.clientWidth > 0 && stageEl.clientHeight > 0) {
            if (!hasCenteredInitialScroll || recenterMode === 'preserve' || recenterMode === 'center') {
                hasCenteredInitialScroll = true;
                const maxL = Math.max(0, stageEl.scrollWidth - stageEl.clientWidth);
                const maxT = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
                stageEl.scrollLeft = maxL > 0
                    ? Math.max(0, Math.min(maxL, Math.round(ratioX * stageEl.scrollWidth - stageEl.clientWidth / 2)))
                    : 0;
                stageEl.scrollTop = maxT > 0
                    ? Math.max(0, Math.min(maxT, Math.round(ratioY * stageEl.scrollHeight - stageEl.clientHeight / 2)))
                    : 0;
            }
        }
        if (gifFallbackImg) {
            gifFallbackImg.style.width = `${cssW}px`;
            gifFallbackImg.style.height = `${cssH}px`;
        }
        if (stagePanCtrl) stagePanCtrl.syncPannable();

        if (zoomCtrl) {
            zoomCtrl.setZoom(Math.round(effectiveScale * 100), viewState.zoomMode === 'fit');
        }

        requestAnimationFrame(() => _mvSnapCanvasWrapper(wrapEl));
    };

    const syncGifControls = () => {
        if (!gifCtrlEl || !gifPlayBtn || !gifFrameEl) return;
        if (!gifPlayer) {
            gifCtrlEl.hidden = true;
            return;
        }
        gifCtrlEl.hidden = false;
        const activePlay = gifPlayer.isPlaying();
        gifPlayBtn.innerHTML = activePlay ? ICONS.pause : ICONS.play;
        gifPlayBtn.classList.toggle('active', activePlay);
        gifPlayBtn.setAttribute('aria-label', activePlay ? t('av_btn_pause') : t('av_btn_play'));
        gifFrameEl.textContent = t('shp_frame_readout', {
            current: gifPlayer.getFrameIndex() + 1,
            total: gifPlayer.frameCount
        });
    };

    const fetchAndDraw = async () => {
        const token = ++viewState.renderToken;
        const activePal = viewState.previewPalOverride || (viewState.compareWithPalette ? getEffectivePalette() : null);

        if (gifPlayer) {
            gifPlayer.setOverridePaused(Boolean(activePal && activePal.target));
        }
        if (gifFallbackImg) {
            const showFallbackGif = !(activePal && activePal.target) && !viewState.alphaOnly;
            gifFallbackImg.hidden = !showFallbackGif;
            canvasEl.hidden = showFallbackGif;
        }

        syncPalettePill();
        try {
            let buf;
            if (activePal && activePal.target) {
                buf = await api.previewImageWithPalette({
                    imageTarget: target,
                    paletteTarget: activePal.target,
                    mode: viewState.applyMode,
                    treatIndex0Transparent: viewState.treatIndex0Transparent,
                    protectRemapBand: viewState.protectRemapBand
                });
            } else {
                buf = await api.previewImageRgba({
                    target,
                    treatIndex0Transparent: viewState.treatIndex0Transparent
                });
            }
            if (isStale() || token !== viewState.renderToken || !document.contains(canvasEl)) return;
            viewState.currentFrame = _mvDecodeBinaryRgba(buf);
            syncMetaBar(viewState.currentFrame);
            drawCurrentFrame();
        } catch (err) {
            if (isStale() || token !== viewState.renderToken) return;
            showNotification(err && err.message ? err.message : t('mv_preview_render_error'), 'error', 4500);
        }
    };

    // Per-mount controller exposed to the palette popover, DPR monitor listener, and (when docked) shortcuts
    const ctxObj = {
        pane,
        entry,
        mountEl,
        isPip,
        pillBtn,
        applyCanvasSizing,
        getCommittedPalette() {
            return viewState.committedPalette;
        },
        previewHoveredPalette(pal) {
            viewState.previewPalOverride = pal;
            fetchAndDraw();
        },
        revertHoverPreview() {
            if (!viewState.previewPalOverride) return;
            viewState.previewPalOverride = null;
            fetchAndDraw();
        },
        applyCommittedPalette(palSource) {
            viewState.previewPalOverride = null;
            viewState.committedPalette = palSource || null;
            viewState.compareWithPalette = Boolean(palSource);
            fetchAndDraw();
        },
        async applyAutoPalette() {
            viewState.previewPalOverride = null;
            if (imageInfo.isIndexed && !imageInfo.hasEmbeddedPalette) {
                const pals = _mvDiscoveredPalettes.length > 0
                    ? _mvDiscoveredPalettes
                    : await _mvDiscoverPalettesForPane(pane, false);
                if (isStale()) return;
                const autoPal = _mvPickAutoPalette(pals, pane);
                viewState.committedPalette = autoPal;
                viewState.compareWithPalette = Boolean(autoPal);
            } else {
                viewState.committedPalette = null;
                viewState.compareWithPalette = false;
            }
            fetchAndDraw();
        }
    };
    inst.imageCtx = ctxObj;
    _mvLiveImageCtxs.add(ctxObj);
    if (!isPip) {
        _mvActiveImageCtx = ctxObj;
    }

    // Bind toolbar controls and official flexible zoom stepper
    const applyManualZoomPct = (pct) => {
        const clampedPct = Math.max(25, Math.min(1600, Math.round(Number(pct) || 100)));
        viewState.zoomMode = 'manual';
        viewState.zoom = clampedPct / 100;
        if (state && state.prefs) {
            state.prefs.imgZoomMode = 'manual';
            state.prefs.imgZoom = viewState.zoom;
            savePersistedState();
        }
        applyCanvasSizing('preserve');
    };

    const applyFitZoom = () => {
        viewState.zoomMode = 'fit';
        if (state && state.prefs) {
            state.prefs.imgZoomMode = 'fit';
            savePersistedState();
        }
        applyCanvasSizing('center');
    };

    const zoomSteps = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];
    const stepZoom = (dir) => {
        const cur = viewState.zoomMode === 'fit'
            ? (Number(viewState.lastEffectiveScale) || 1)
            : viewState.zoom;
        let next = cur;
        if (dir > 0) {
            next = zoomSteps.find((z) => z > cur + 0.01) || zoomSteps[zoomSteps.length - 1];
        } else {
            for (let i = zoomSteps.length - 1; i >= 0; i--) {
                if (zoomSteps[i] < cur - 0.01) {
                    next = zoomSteps[i];
                    break;
                }
            }
        }
        applyManualZoomPct(Math.round(next * 100));
    };

    if (zoomSlotEl) {
        zoomCtrl = createZoomStepper({
            min: 25,
            max: 1600,
            step: 25,
            value: Math.round(viewState.zoom * 100),
            showFit: true,
            onChange: (pct) => applyManualZoomPct(pct),
            onFit: () => applyFitZoom()
        });
        zoomSlotEl.replaceWith(zoomCtrl.el);
    }

    if (gifPlayBtn) {
        gifPlayBtn.addEventListener('click', () => {
            if (gifPlayer) {
                gifPlayer.toggle();
                syncGifControls();
            }
        });
    }

    const onViewerKeyDown = (e) => {
        if (isStale() || !document.contains(mountEl)) return;
        const ctrl = e.ctrlKey || e.metaKey;
        if (!ctrl || e.altKey || e.shiftKey) return;
        const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (e.key === '1') {
            e.preventDefault();
            e.stopPropagation();
            applyManualZoomPct(100);
        } else if (e.key === '0') {
            e.preventDefault();
            e.stopPropagation();
            applyFitZoom();
        }
    };
    mountEl.addEventListener('keydown', onViewerKeyDown);

    stagePanCtrl = (() => {
        const DRAG_THRESHOLD_SQ = 16; // 4 px
        let drag = null;

        const isInsideClientBox = (clientX, clientY) => {
            const rect = stageEl.getBoundingClientRect();
            const lx = clientX - rect.left - stageEl.clientLeft;
            const ly = clientY - rect.top - stageEl.clientTop;
            return lx >= 0 && ly >= 0 && lx < stageEl.clientWidth && ly < stageEl.clientHeight;
        };

        const canPan = () =>
            (stageEl.scrollWidth - stageEl.clientWidth > 1) ||
            (stageEl.scrollHeight - stageEl.clientHeight > 1);

        const syncPannable = () => {
            stageEl.classList.toggle('is-pannable', canPan());
        };

        const detachWin = () => {
            window.removeEventListener('pointermove', onPointerMove);
            window.removeEventListener('pointerup', onPointerEnd);
            window.removeEventListener('pointercancel', onPointerEnd);
            window.removeEventListener('blur', onPointerEnd);
        };

        const endDrag = () => {
            if (!drag) return;
            const capId = drag.captured ? drag.pointerId : null;
            drag = null;
            detachWin();
            stageEl.classList.remove('is-dragging');
            if (capId !== null && typeof stageEl.releasePointerCapture === 'function') {
                try {
                    if (!stageEl.hasPointerCapture || stageEl.hasPointerCapture(capId)) {
                        stageEl.releasePointerCapture(capId);
                    }
                } catch (_) {}
            }
        };

        const onPointerMove = (e) => {
            if (!drag || e.pointerId !== drag.pointerId) return;
            const dx = e.clientX - drag.startX;
            const dy = e.clientY - drag.startY;
            if (!drag.moved) {
                if ((dx * dx + dy * dy) < DRAG_THRESHOLD_SQ) return;
                drag.moved = true;
                stageEl.classList.add('is-dragging');
                if (typeof stageEl.setPointerCapture === 'function') {
                    try {
                        stageEl.setPointerCapture(drag.pointerId);
                        drag.captured = true;
                    } catch (_) {}
                }
            }
            e.preventDefault();
            stageEl.scrollLeft = drag.startLeft - dx;
            stageEl.scrollTop = drag.startTop - dy;
        };

        const onPointerEnd = (e) => {
            if (!drag) return;
            if (e && e.type !== 'blur' && e.pointerId !== undefined && e.pointerId !== drag.pointerId) return;
            endDrag();
        };

        const onPointerDown = (e) => {
            if (e.button !== 0) return;
            if (!isInsideClientBox(e.clientX, e.clientY)) return;
            if (!canPan()) return;
            if (drag) endDrag();
            drag = {
                pointerId: e.pointerId,
                startX: e.clientX,
                startY: e.clientY,
                startLeft: stageEl.scrollLeft,
                startTop: stageEl.scrollTop,
                moved: false,
                captured: false
            };
            window.addEventListener('pointermove', onPointerMove, { passive: false });
            window.addEventListener('pointerup', onPointerEnd);
            window.addEventListener('pointercancel', onPointerEnd);
            window.addEventListener('blur', onPointerEnd);
        };

        const onDragStart = (e) => e.preventDefault();

        const onWheel = (e) => {
            if (e.ctrlKey) {
                e.preventDefault();
                stepZoom(e.deltaY < 0 ? 1 : -1);
                return;
            }
            if (stageEl.scrollHeight <= stageEl.clientHeight && stageEl.scrollWidth <= stageEl.clientWidth) {
                return;
            }
            e.preventDefault();
            const scroller = stageEl.closest ? stageEl.closest('.inspector-body, .pip-win-body') : null;
            if (scroller) {
                let dy = e.deltaY;
                if (e.deltaMode === 1) dy *= 16;
                else if (e.deltaMode === 2) dy *= Math.max(1, scroller.clientHeight || 400);
                if (dy !== 0) scroller.scrollTop += dy;
            }
        };

        stageEl.addEventListener('pointerdown', onPointerDown);
        stageEl.addEventListener('dragstart', onDragStart);
        stageEl.addEventListener('wheel', onWheel, { passive: false });
        syncPannable();

        return {
            syncPannable,
            cleanup() {
                endDrag();
                stageEl.removeEventListener('pointerdown', onPointerDown);
                stageEl.removeEventListener('dragstart', onDragStart);
                stageEl.removeEventListener('wheel', onWheel);
            }
        };
    })();

    alphaBtn.addEventListener('click', () => {
        viewState.alphaOnly = !viewState.alphaOnly;
        alphaBtn.classList.toggle('active', viewState.alphaOnly);
        if (state && state.prefs) {
            state.prefs.imgAlphaOnly = viewState.alphaOnly;
            savePersistedState();
        }
        if (gifFallbackImg) {
            const activePal = viewState.previewPalOverride || (viewState.compareWithPalette ? getEffectivePalette() : null);
            const showFallbackGif = !(activePal && activePal.target) && !viewState.alphaOnly;
            gifFallbackImg.hidden = !showFallbackGif;
            canvasEl.hidden = showFallbackGif;
        }
        drawCurrentFrame();
    });

    compareBtn.addEventListener('click', () => {
        if (!viewState.compareWithPalette && !getEffectivePalette()) {
            _mvOpenPalettePopover(pillBtn, ctxObj);
            return;
        }
        viewState.compareWithPalette = !viewState.compareWithPalette;
        fetchAndDraw();
    });

    pillBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _mvOpenPalettePopover(pillBtn, ctxObj);
    });

    mountEl.querySelector('[data-mv-act="pal-prev"]').addEventListener('click', () => _mvCyclePaletteForCtx(ctxObj, -1));
    mountEl.querySelector('[data-mv-act="pal-next"]').addEventListener('click', () => _mvCyclePaletteForCtx(ctxObj, 1));

    pinBtn.addEventListener('click', () => {
        const tab = getActiveTab();
        if (!tab || tab.kind !== 'explorer') return;
        const candidatePal = getEffectivePalette();
        if (tab.pinnedPalette) {
            tab.pinnedPalette = null;
            showNotification(t('mv_pal_unpinned'), 'info', 2200);
        } else if (candidatePal) {
            tab.pinnedPalette = candidatePal;
            if (!isPip) rememberViewerPalette('image', candidatePal);
            showNotification(t('mv_pal_pinned', { name: candidatePal.name }), 'success', 2400);
        } else {
            _mvOpenPalettePopover(pillBtn, ctxObj);
            return;
        }
        syncPalettePill();
    });

    modeSel.addEventListener('change', () => {
        viewState.applyMode = modeSel.value;
        if (state && state.prefs) {
            state.prefs.imgApplyMode = viewState.applyMode;
            savePersistedState();
        }
        if (viewState.compareWithPalette || viewState.previewPalOverride) {
            fetchAndDraw();
        }
    });

    idx0Chk.addEventListener('change', () => {
        viewState.treatIndex0Transparent = idx0Chk.checked;
        if (state && state.prefs) {
            state.prefs.imgTransparentZero = idx0Chk.checked;
            savePersistedState();
        }
        fetchAndDraw();
    });

    if (magentaKeyChk) {
        magentaKeyChk.addEventListener('change', () => {
            viewState.pcxMagentaTransparent = Boolean(magentaKeyChk.checked);
            _mvSessionPcxMagentaKey = viewState.pcxMagentaTransparent;
            drawCurrentFrame();
        });
    }

    remapChk.addEventListener('change', () => {
        viewState.protectRemapBand = remapChk.checked;
        if (state && state.prefs) {
            state.prefs.imgProtectRemap = remapChk.checked;
            savePersistedState();
        }
        if (viewState.compareWithPalette || viewState.previewPalOverride) {
            fetchAndDraw();
        }
    });

    extractBtn.addEventListener('click', () => openExtractPaletteAction(pane, entry));
    convertBtn.addEventListener('click', () => openConvertImageWithPaletteAction(pane, entry, {
        paletteSource: getEffectivePalette(),
        anchorCtx: ctxObj,
        mode: viewState.applyMode,
        treatIndex0Transparent: viewState.treatIndex0Transparent,
        protectRemapBand: viewState.protectRemapBand
    }));

    // ResizeObserver on stage for smooth fit + HiDPI sub-pixel re-snapping
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => applyCanvasSizing());
        ro.observe(stageEl);
    }

    inst.cleanup = () => {
        _mvLiveImageCtxs.delete(ctxObj);
        mountEl.removeEventListener('keydown', onViewerKeyDown);
        if (gifPlayer) {
            try { gifPlayer.dispose(); } catch (_) {}
            gifPlayer = null;
        }
        if (gifFallbackUrl) {
            try { URL.revokeObjectURL(gifFallbackUrl); } catch (_) {}
            gifFallbackUrl = null;
        }
        gifFallbackImg = null;
        if (stagePanCtrl) {
            try { stagePanCtrl.cleanup(); } catch (_) {}
            stagePanCtrl = null;
        }
        if (ro) {
            try { ro.disconnect(); } catch (_) {}
            ro = null;
        }
        if (_mvActiveImageCtx === ctxObj) {
            _mvActiveImageCtx = null;
        }
        if (_mvPopoverCtx === ctxObj) {
            _mvClosePalettePopover(false);
        }
    };

    _mvBindGlobalDprListener();
    syncMetaBar(null);
    syncPalettePill();
    refreshTooltips(mountEl);

    await fetchAndDraw();

    // Auto-play animated GIFs on load while preserving Play/Pause toggle and 1:1 scaling
    if (isGifImage && !isStale()) {
        try {
            const rawBytes = await _mvReadTargetRawBytes(target, isStale);
            if (rawBytes && !isStale()) {
                const player = await _mvCreateGifPlayer(rawBytes, {
                    isStale,
                    onFrame: (frame) => {
                        if (isStale()) return;
                        viewState.currentFrame = {
                            width: frame.width,
                            height: frame.height,
                            rgba: frame.rgba,
                            uniqueColors: viewState.currentFrame ? viewState.currentFrame.uniqueColors : null
                        };
                        drawCurrentFrame();
                        syncGifControls();
                    },
                    onStateChange: () => syncGifControls()
                });
                if (player && !isStale()) {
                    gifPlayer = player;
                    const activePal = viewState.previewPalOverride || (viewState.compareWithPalette ? getEffectivePalette() : null);
                    gifPlayer.setOverridePaused(Boolean(activePal && activePal.target));
                    syncGifControls();
                    refreshTooltips(mountEl);
                    await gifPlayer.play();
                } else if (!player && typeof window.ImageDecoder !== 'function' && !isStale() && wrapEl) {
                    const blob = new Blob([rawBytes], { type: 'image/gif' });
                    gifFallbackUrl = URL.createObjectURL(blob);
                    gifFallbackImg = document.createElement('img');
                    gifFallbackImg.className = 'media-gif-preview';
                    gifFallbackImg.src = gifFallbackUrl;
                    gifFallbackImg.alt = entry.name || '';
                    gifFallbackImg.style.imageRendering = 'pixelated';
                    const activePal = viewState.previewPalOverride || (viewState.compareWithPalette ? getEffectivePalette() : null);
                    const showFallbackGif = !(activePal && activePal.target) && !viewState.alphaOnly;
                    gifFallbackImg.hidden = !showFallbackGif;
                    canvasEl.hidden = showFallbackGif;
                    wrapEl.appendChild(gifFallbackImg);
                    applyCanvasSizing();
                }
            }
        } catch (_) {}
    }
}

/* ==========================================================================
   MAIN ENTRY POINT CALLED BY pane.js::renderInspectorSlot
   ========================================================================== */

export function cleanupMediaInspector(mountEl = null) {
    const targetEl = mountEl || _mvDockedMountEl;
    if (!targetEl) return;
    const inst = _mvInstances.get(targetEl);
    if (inst) {
        inst.seq = -1;
        _mvInstances.delete(targetEl);
        if (typeof inst.cleanup === 'function') {
            try { inst.cleanup(); } catch (_) {}
            inst.cleanup = null;
        }
        if (inst.imageCtx) {
            _mvLiveImageCtxs.delete(inst.imageCtx);
            if (_mvActiveImageCtx === inst.imageCtx) {
                _mvActiveImageCtx = null;
            }
            if (_mvPopoverCtx === inst.imageCtx) {
                _mvClosePalettePopover(false);
            }
        }
        if (inst.addedMediaClass && targetEl.classList) {
            targetEl.classList.remove('media-viewer');
        }
    }
    if (_mvPopoverCtx && _mvPopoverCtx.mountEl === targetEl) {
        _mvClosePalettePopover(false);
    }
    if (targetEl === _mvDockedMountEl) {
        _mvDockedMountEl = null;
        _mvActiveImageCtx = null;
    }
}

export function renderMediaInspector(pane, entry, mountEl, forcedKind = null, opts = {}) {
    const isPip = !!(opts && opts.mode === 'pip');
    if (!pane || !entry || !mountEl) {
        if (!isPip) cleanupMediaInspector();
        return () => {};
    }

    const inst = _mvBeginMount(mountEl, isPip);
    const target = buildMediaTarget(pane, entry);
    if (!target) {
        return () => cleanupMediaInspector(mountEl);
    }

    const seq = inst.seq;
    if (forcedKind === 'palette' || (!forcedKind && isPaletteEntry(entry))) {
        _mvRenderPaletteViewer(pane, entry, target, mountEl, inst, seq);
    } else if (forcedKind === 'image' || (!forcedKind && isImageEntry(entry))) {
        _mvRenderImageViewer(pane, entry, target, mountEl, inst, seq);
    }
    return () => cleanupMediaInspector(mountEl);
}

/* ==========================================================================
   PLUGGABLE VIEWER REGISTRY REGISTRATION ('palette' & 'image')
   ========================================================================== */

function _mvOpenInspectorForEntry(pane) {
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        toggleInspectorDrawer(true);
        return true;
    }
    renderInspectorSlot(pane);
    return true;
}

export function registerMediaViewers() {
    registerViewer({
        id: 'palette',
        priority: 20,
        labelKey: 'viewer_label_palette',
        inspectAsSelectable: true,
        canHandle(entry) {
            return isPaletteEntry(entry);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return renderMediaInspector(pane, entry, mountEl, 'palette', opts);
        },
        cleanup: cleanupMediaInspector,
        getRowIconKey() {
            return 'palette';
        },
        onDoubleClick(pane) {
            return _mvOpenInspectorForEntry(pane);
        },
        getContextMenuItems(pane, selectedEntries) {
            if (!Array.isArray(selectedEntries) || selectedEntries.length !== 1) return [];
            const single = selectedEntries[0];
            if (!isPaletteEntry(single)) return [];
            const isFav = isEntryFavoritePalette(pane, single);
            const tgt = buildMediaTarget(pane, single);
            const cachedFmt = tgt ? (_mvPaletteFormatCache.get(_mvMediaTargetKey(tgt)) || null) : null;
            const convertItems = [];
            if (cachedFmt !== 'westwood6Bit') {
                convertItems.push({
                    label: t('mv_ctx_to_westwood'),
                    icon: 'download',
                    onClick: () => openConvertPaletteAction(pane, single, 'westwood6Bit')
                });
            }
            if (cachedFmt !== 'westwood8Bit') {
                convertItems.push({
                    label: t('pal_format_8bit'),
                    icon: 'download',
                    onClick: () => openConvertPaletteAction(pane, single, 'westwood8Bit')
                });
            }
            if (cachedFmt !== 'jascPal') {
                convertItems.push({
                    label: t('mv_ctx_to_jasc'),
                    icon: 'download',
                    onClick: () => openConvertPaletteAction(pane, single, 'jascPal')
                });
            }
            return [
                {
                    label: t('mv_ctx_convert_palettes'),
                    icon: 'palette',
                    children: [
                        {
                            label: t('mv_ctx_use_active'),
                            icon: 'palette',
                            onClick: () => usePaletteEntryAsActive(pane, single)
                        },
                        {
                            label: isFav ? t('mv_ctx_remove_fav') : t('mv_ctx_add_fav'),
                            icon: 'sparkles',
                            onClick: () => toggleFavoritePaletteEntry(pane, single)
                        },
                        { type: 'separator' },
                        ...convertItems,
                        { type: 'separator' },
                        {
                            label: t('mv_ctx_preview_inspector'),
                            icon: 'eye',
                            onClick: () => _mvOpenInspectorForEntry(pane)
                        }
                    ]
                }
            ];
        }
    });

    registerViewer({
        id: 'image',
        priority: 10,
        labelKey: 'viewer_label_image',
        inspectAsSelectable: true,
        canHandle(entry) {
            return isImageEntry(entry);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return renderMediaInspector(pane, entry, mountEl, 'image', opts);
        },
        cleanup: cleanupMediaInspector,
        getRowIconKey() {
            return 'image';
        },
        onDoubleClick(pane) {
            return _mvOpenInspectorForEntry(pane);
        },
        getContextMenuItems(pane, selectedEntries) {
            if (!Array.isArray(selectedEntries) || selectedEntries.length !== 1) return [];
            const single = selectedEntries[0];
            if (!isImageEntry(single)) return [];
            return [
                {
                    label: t('mv_ctx_convert_palettes'),
                    icon: 'image',
                    children: [
                        {
                            label: t('mv_ctx_extract_pal'),
                            icon: 'sparkles',
                            onClick: () => openExtractPaletteAction(pane, single)
                        },
                        {
                            label: t('mv_ctx_convert_image'),
                            icon: 'palette',
                            onClick: () => openConvertImageWithPaletteAction(pane, single)
                        },
                        { type: 'separator' },
                        {
                            label: t('mv_ctx_preview_inspector'),
                            icon: 'eye',
                            onClick: () => _mvOpenInspectorForEntry(pane)
                        }
                    ]
                }
            ];
        }
    });
}

registerMediaViewers();
