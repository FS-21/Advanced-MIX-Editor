/**
 * Advanced MIX Editor — Dual-Mode Inspector Video Player (VQA / BIK / AVI / MP4 / WebM / MKV),
 * Fullscreen Cinema Mode & Non-Blocking Background Batch Video Job Manager.
 * Plugs into ViewerRegistry ('video', priority 17).
 */

import { ICONS, VIDEO_EXTENSIONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    getActiveTab,
    getPartnerPane,
    formatBytes,
    savePersistedState
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    toggleInspectorDrawer,
    getDrawerMode,
    createZoomStepper,
    getDevicePixelRatio,
    snapElementToPixel,
    watchDevicePixelRatio
} from '../core/ui.js';
import { enqueueVideoConversionTask } from '../core/task_manager.js';
import { showConvertVideoDialog, showPickVideoSubtitleDialog } from '../dialogs/index.js';
import {
    joinDiskPath,
    handleSwapLockedResult
} from '../explorer/operations.js';
import { renderInspectorSlot } from '../explorer/pane.js';
import {
    registerViewer,
    buildInspectorFileMetaRows,
    renderInspectorFileMetaCardHtml
} from './registry.js';
import {
    openPipWindow,
    closePipWindow,
    findPipByTarget,
    pauseOtherMediaInstances
} from './pip_manager.js';

const _VV_KNOWN_TYPES = new Set(['BIK', 'BK2', 'VQA', 'AVI', 'MP4', 'MKV', 'WEBM']);
const _VV_HTML5_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv']);

const _vvInstances = new WeakMap();
const _vvMountSeqs = new WeakMap();
const _vvLiveInstances = new Set();

let _vvAudioCtx = null;
let _vvDockedMountEl = null;
let _vvDomIdSeq = 0;
let _vvPendingAutoplayTargetKey = null;
let _vvBeforeUnloadBound = false;

/* ==========================================================================
   ENTRY CLASSIFICATION & TARGET BUILDERS
   ========================================================================== */

function _vvExtractExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _vvSetHasExt(extCollection, extNoDot) {
    if (!extNoDot || !extCollection) return false;
    if (extCollection instanceof Set) {
        return extCollection.has(extNoDot) || extCollection.has(`.${extNoDot}`);
    }
    if (Array.isArray(extCollection)) {
        return extCollection.includes(extNoDot) || extCollection.includes(`.${extNoDot}`);
    }
    return false;
}

export function isVideoEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const ft = String(entry.fileType || '').toUpperCase();
    if (_VV_KNOWN_TYPES.has(ft)) return true;
    const ext = _vvExtractExtNoDot(entry.name);
    return _vvSetHasExt(VIDEO_EXTENSIONS, ext);
}

export function buildVideoTarget(pane, entry) {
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

function _vvTargetKey(target) {
    if (!target || typeof target !== 'object') return '';
    if (target.kind === 'mixEntry') {
        const chain = Array.isArray(target.nestedChain)
            ? target.nestedChain.map((s) => Number(s.id) >>> 0).join('/')
            : '';
        return `mix:${String(target.rootPath || '').toLowerCase()}::${chain}#${Number(target.entryId) >>> 0}`;
    }
    return `disk:${String(target.path || '').toLowerCase()}`;
}

function _vvSplitStem(filename) {
    const s = String(filename || 'video');
    const dot = s.lastIndexOf('.');
    return dot > 0 ? s.slice(0, dot) : s;
}

/* ==========================================================================
   WEBAUDIO CONTEXT, GAIN & BINARY WIRE HELPERS
   ========================================================================== */

function _vvClampVolume(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 80;
    return Math.max(0, Math.min(100, Math.round(n)));
}

function _vvEnsureAudioContext() {
    if (!_vvAudioCtx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) {
            throw new Error(t('vv_playback_error'));
        }
        _vvAudioCtx = new Ctor();
    }
    return _vvAudioCtx;
}

function _vvToArrayBuffer(raw) {
    if (raw instanceof ArrayBuffer) {
        return raw.slice(0);
    }
    if (ArrayBuffer.isView(raw)) {
        return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    }
    if (Array.isArray(raw)) {
        return new Uint8Array(raw).buffer;
    }
    throw new Error(t('vv_load_error'));
}

function _vvDecodeBinaryFrame(raw) {
    let bytes;
    if (raw instanceof ArrayBuffer) {
        bytes = new Uint8Array(raw);
    } else if (ArrayBuffer.isView(raw)) {
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    } else if (Array.isArray(raw)) {
        bytes = new Uint8Array(raw);
    } else {
        throw new Error(t('vv_load_error'));
    }
    if (bytes.byteLength < 16) {
        throw new Error(t('vv_load_error'));
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const frameIndex = dv.getUint32(8, true);
    const flags = dv.getUint32(12, true);
    const needed = width * height * 4;
    if (width === 0 || height === 0 || bytes.byteLength < 16 + needed) {
        throw new Error(t('vv_load_error'));
    }
    const rgba = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 16, needed);
    return { width, height, frameIndex, flags, rgba };
}

function _vvFormatTime(sec) {
    const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
    const mins = Math.floor(safe / 60);
    const rem = safe - mins * 60;
    const whole = Math.floor(rem);
    const hundredths = Math.floor((rem - whole) * 100);
    return `${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

function _vvFormatAudioSummary(tracks, locale) {
    if (!Array.isArray(tracks) || tracks.length === 0) {
        return t('vv_audio_none');
    }
    const tr = tracks[0];
    const parts = [];
    if (tr.sampleRate) parts.push(`${Number(tr.sampleRate).toLocaleString(locale)} Hz`);
    if (tr.channels) parts.push(tr.channels === 1 ? t('av_mono') : (tr.channels === 2 ? t('av_stereo') : `${tr.channels} ch`));
    if (tr.codec) parts.push(tr.codec);
    const base = parts.join(' · ') || 'PCM';
    return tracks.length > 1 ? `${base} (+${tracks.length - 1})` : base;
}

function _vvFormatSubtitleOrigin(subtitles) {
    if (!subtitles) return '';
    const src = String(subtitles.sourceName || '').trim();
    const rawOrigin = String(subtitles.originLabel || '').trim();
    const origin = rawOrigin === 'current folder' ? t('vv_sub_origin_folder') : rawOrigin;
    if (src && origin) return `${src} (${origin})`;
    return src || origin;
}

function _vvFindActiveSubtitleCueIndex(subtitles, curSec) {
    if (!subtitles || !Array.isArray(subtitles.cues) || subtitles.cues.length === 0) return -1;
    const cues = subtitles.cues;
    const curMs = Math.max(0, Math.round((Number(curSec) || 0) * 1000));
    // Binary search for the last cue whose startMs <= curMs (matches gamemd.exe 0x6C9C60)
    let lo = 0;
    let hi = cues.length - 1;
    let matchIdx = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cues[mid].startMs <= curMs) {
            matchIdx = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (matchIdx < 0) return -1;
    const cue = cues[matchIdx];
    const durMs = Number(cue.durationMs) > 0 ? Number(cue.durationMs) : 20000;
    if (curMs >= cue.startMs + durMs) return -1;
    return matchIdx;
}

function _vvBuildSpecsRowsHtml(info, entry, liveOverrides = null, pane = null, subtitles = null) {
    if (!info) return '';
    const locale = getCurrentLanguage() || 'en';
    const w = (liveOverrides && liveOverrides.width) || info.width || 0;
    const h = (liveOverrides && liveOverrides.height) || info.height || 0;
    const durMs = (liveOverrides && Number.isFinite(liveOverrides.durationMs)) ? liveOverrides.durationMs : Number(info.durationMs || 0);
    const fps = Number(info.fps || 0);
    const frames = Number(info.frameCount || 0) || (fps > 0 && durMs > 0 ? Math.round((durMs / 1000) * fps) : 0);
    const fmtLabel = info.revision ? `${info.format || 'VIDEO'} (${info.revision})` : (info.format || 'VIDEO');

    const rows = [
        [t('vv_spec_format'), fmtLabel],
        [t('vv_spec_resolution'), (w > 0 && h > 0) ? `${w} × ${h}` : '—']
    ];
    if (fps > 0) {
        rows.push([t('vv_spec_fps'), t('vv_fps_val', { fps: fps.toFixed(2) })]);
    }
    if (durMs > 0 || frames > 0) {
        const secStr = (durMs / 1000).toFixed(2);
        const framesStr = frames > 0 ? frames.toLocaleString(locale) : '—';
        rows.push([t('vv_spec_duration'), t('vv_duration_frames', { sec: secStr, frames: framesStr })]);
    }
    if (info.codec) {
        rows.push([t('vv_spec_codec'), info.codec]);
    }
    rows.push([t('vv_spec_audio'), _vvFormatAudioSummary(info.audioTracks, locale)]);
    if (subtitles && Array.isArray(subtitles.cues) && subtitles.cues.length > 0) {
        rows.push([
            t('vv_spec_subtitles'),
            t('vv_subtitles_spec_val', {
                source: _vvFormatSubtitleOrigin(subtitles),
                count: subtitles.cues.length.toLocaleString(locale)
            })
        ]);
    }
    if (entry) {
        const fileRows = buildInspectorFileMetaRows(pane, entry, {
            includeType: false,
            includeSize: true,
            sizeOverride: info.fileSize
        });
        for (let i = 0; i < fileRows.length; i++) {
            rows.push(fileRows[i]);
        }
    } else {
        rows.push([t('vv_spec_size'), formatBytes(info.fileSize || 0)]);
    }

    return rows.map(([k, v]) => `
        <span class="video-specs-key">${escapeHtml(k)}</span>
        <span class="video-specs-val">${escapeHtml(v)}</span>
    `).join('');
}

/* ==========================================================================
   SHARED DUAL-MODE VIDEO PLAYER ENGINE (DOCKED INSPECTOR + FLOATING PiP)
   ========================================================================== */

function _vvMountMediaElementInto(containerEl, engine) {
    if (!containerEl || !engine || !engine.mediaEl) return;
    const el = engine.mediaEl;
    const wasHtml5Playing = !!(engine.isHtml5 && el.tagName === 'VIDEO' && !el.paused && !el.ended);
    containerEl.insertBefore(el, containerEl.firstChild);
    if (wasHtml5Playing && el.paused) {
        el.play().catch(() => {});
    }
}

function _vvShouldAutoPauseOthers() {
    return !(state.prefs && state.prefs.pip && state.prefs.pip.autoPauseAudio === false);
}

function _vvGetDockedInstance() {
    if (!_vvDockedMountEl) return null;
    const ctx = _vvInstances.get(_vvDockedMountEl) || null;
    if (!ctx || ctx.disposed) return null;
    return ctx;
}

function _vvFindLiveInstanceByTargetKey(targetKey, modeFilter = null) {
    if (!targetKey) return null;
    for (const ctx of _vvLiveInstances) {
        if (ctx.disposed) continue;
        if (modeFilter && ctx.mode !== modeFilter) continue;
        if (ctx.targetKey === targetKey) return ctx;
    }
    return null;
}

function _vvNotifyPlaybackStarted(sourceCtx) {
    if (!sourceCtx || sourceCtx.disposed) return;
    if (sourceCtx.mode === 'pip') {
        if (sourceCtx.opts && typeof sourceCtx.opts.onAudioPlay === 'function') {
            try { sourceCtx.opts.onAudioPlay(); } catch (_) {}
        }
    } else if (_vvShouldAutoPauseOthers()) {
        try { pauseOtherMediaInstances('docked'); } catch (_) {}
    }

    if (_vvShouldAutoPauseOthers()) {
        for (const other of _vvLiveInstances) {
            if (other === sourceCtx || other.disposed) continue;
            other.cancelAutoplay = true;
            if (other.engine && !other.engine.disposed && typeof other.engine.pausePlayback === 'function') {
                try { other.engine.pausePlayback(); } catch (_) {}
            }
        }
    }
}

function _vvSyncPrefsToAllPlayers() {
    const vol = _vvClampVolume(state.prefs.audioVolume);
    const muted = !!state.prefs.audioMuted;
    const loop = !!state.prefs.audioLoop;
    for (const ctx of _vvLiveInstances) {
        if (ctx.disposed) continue;
        if (ctx.engine && !ctx.engine.disposed) {
            ctx.engine.applyVolume(vol, muted);
            ctx.engine.applyLoop(loop);
        }
        if (typeof ctx.syncPrefsUi === 'function') {
            ctx.syncPrefsUi();
        }
    }
}

function _vvBindBeforeUnloadCleanup() {
    if (_vvBeforeUnloadBound) return;
    _vvBeforeUnloadBound = true;
    window.addEventListener('beforeunload', () => {
        const snapshot = Array.from(_vvLiveInstances);
        for (let i = 0; i < snapshot.length; i++) {
            try { cleanupVideoInspector(snapshot[i].mountEl); } catch (_) {}
        }
    });
}

function _vvCreatePlayerEngine({ sessionId, target, targetKey, info, streamUrl, isHtml5, subtitles, fileName, entry, opts, onPlayStart }) {
    _vvBindBeforeUnloadCleanup();
    let disposed = false;
    let uiSink = null;

    const mediaEl = isHtml5 ? document.createElement('video') : document.createElement('canvas');
    if (isHtml5) {
        mediaEl.className = 'video-html5';
        mediaEl.preload = 'metadata';
        mediaEl.playsInline = true;
    } else {
        mediaEl.className = 'video-canvas';
    }

    const engine = {
        sessionId,
        target,
        targetKey,
        info,
        streamUrl,
        isHtml5,
        autoSubtitles: (subtitles && Array.isArray(subtitles.cues) && subtitles.cues.length > 0) ? subtitles : null,
        subtitles: (subtitles && Array.isArray(subtitles.cues) && subtitles.cues.length > 0) ? subtitles : null,
        isManualSubtitles: false,
        fileName: String(fileName || (entry && entry.name) || 'video'),
        entry,
        opts,
        mediaEl,
        get disposed() { return disposed; },
        getVideoInfo: () => info,
        getAspectPair: () => {
            const w = Number(info.width) || (isHtml5 ? mediaEl.videoWidth : mediaEl.width) || 16;
            const h = Number(info.height) || (isHtml5 ? mediaEl.videoHeight : mediaEl.height) || 9;
            return { w: Math.max(1, w), h: Math.max(1, h) };
        },
        getSeekMax: () => 1000,
        getActiveTrackIndex: () => 0,
        setTrackIndex: () => {},
        setUiSink: (sink) => {
            uiSink = sink || null;
            if (uiSink && typeof uiSink.onState === 'function') {
                uiSink.onState(engine.getSnapshot());
            }
        },
        getSnapshot: () => ({
            isPlaying: false,
            isLoadingAudio: false,
            curSec: 0,
            totalDurSec: 0,
            currentFrame: 0,
            frameCount: 1,
            seekMax: 1000,
            seekValue: 0,
            isHtml5
        }),
        togglePlayback: () => {},
        pausePlayback: () => {},
        playFromStart: () => {},
        stopPlayback: () => {},
        stepFrame: () => {},
        seekBySeconds: () => {},
        seekToNorm: () => {},
        applyVolume: () => {},
        applyLoop: () => {},
        captureFramePng: async () => {},
        initFirstFrame: async () => {},
        dispose: () => {}
    };

    const emitUi = () => {
        if (disposed || !uiSink || typeof uiSink.onState !== 'function') return;
        uiSink.onState(engine.getSnapshot());
    };

    if (isHtml5) {
        /* ---------- MODE B: NATIVE HTML5 STREAMING (MP4 / WEBM / MKV) ---------- */
        const videoEl = mediaEl;
        const html5Fps = Number(info.fps) > 0 ? Number(info.fps) : 30;
        let rafId = null;
        let pendingAutoplay = false;

        videoEl.crossOrigin = 'anonymous';
        videoEl.preload = 'metadata';
        videoEl.loop = !!state.prefs.audioLoop;
        videoEl.volume = _vvClampVolume(state.prefs.audioVolume) / 100;
        videoEl.muted = !!state.prefs.audioMuted;
        videoEl.src = streamUrl;

        const getHtml5Snapshot = () => {
            const dur = Number.isFinite(videoEl.duration) && videoEl.duration > 0
                ? videoEl.duration
                : (Number(info.durationMs || 0) / 1000);
            const cur = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
            const playing = !videoEl.paused && !videoEl.ended;
            const seekValue = dur > 0 ? Math.round((cur / dur) * 1000) : 0;
            return {
                isPlaying: playing,
                isLoadingAudio: false,
                curSec: cur,
                totalDurSec: dur,
                currentFrame: Math.max(0, Math.round(cur * html5Fps)),
                frameCount: Math.max(1, Math.round(dur * html5Fps)),
                seekMax: 1000,
                seekValue,
                isHtml5: true
            };
        };

        const tickHtml5 = () => {
            if (disposed || videoEl.paused || videoEl.ended) {
                rafId = null;
                return;
            }
            emitUi();
            rafId = requestAnimationFrame(tickHtml5);
        };

        videoEl.addEventListener('loadedmetadata', () => {
            if (disposed) return;
            const liveW = videoEl.videoWidth || info.width || 0;
            const liveH = videoEl.videoHeight || info.height || 0;
            const liveDurMs = Number.isFinite(videoEl.duration) && videoEl.duration > 0
                ? Math.round(videoEl.duration * 1000)
                : Number(info.durationMs || 0);
            if (liveW > 0) info.width = liveW;
            if (liveH > 0) info.height = liveH;
            if (liveDurMs > 0) info.durationMs = liveDurMs;
            if (uiSink && typeof uiSink.onMetadata === 'function') {
                uiSink.onMetadata(info, { width: liveW, height: liveH, durationMs: liveDurMs });
            }
            emitUi();
            if (pendingAutoplay) {
                pendingAutoplay = false;
                videoEl.play().catch(() => {});
            }
        });

        videoEl.addEventListener('play', () => {
            if (typeof onPlayStart === 'function') {
                onPlayStart();
            }
            emitUi();
            if (rafId === null) rafId = requestAnimationFrame(tickHtml5);
        });
        videoEl.addEventListener('pause', () => {
            if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
            emitUi();
        });
        videoEl.addEventListener('ended', () => {
            if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
            emitUi();
        });
        videoEl.addEventListener('timeupdate', emitUi);
        videoEl.addEventListener('error', () => {
            if (disposed) return;
            const mediaErr = videoEl.error;
            const detail = (mediaErr && mediaErr.message) ? mediaErr.message : (info.codec || info.format || 'HTML5');
            if (uiSink && typeof uiSink.onError === 'function') {
                uiSink.onError(detail);
            } else {
                showNotification(t('vv_codec_unsupported', { details: detail }), 'warning', 5500);
            }
        });

        engine.getSnapshot = getHtml5Snapshot;
        engine.getSeekMax = () => 1000;
        engine.togglePlayback = () => {
            if (videoEl.paused || videoEl.ended) {
                if (videoEl.ended) videoEl.currentTime = 0;
                videoEl.play().catch((err) => {
                    showNotification(err && err.message ? err.message : t('vv_playback_error'), 'error', 4000);
                });
            } else {
                videoEl.pause();
            }
        };
        engine.pausePlayback = () => {
            pendingAutoplay = false;
            if (!videoEl.paused) {
                videoEl.pause();
            }
        };
        engine.playFromStart = () => {
            videoEl.currentTime = 0;
            videoEl.play().catch((err) => {
                showNotification(err && err.message ? err.message : t('vv_playback_error'), 'error', 4000);
            });
        };
        engine.stopPlayback = () => {
            videoEl.pause();
            videoEl.currentTime = 0;
            emitUi();
        };
        engine.stepFrame = (delta) => {
            videoEl.pause();
            const stepSec = 1 / Math.max(1, html5Fps);
            const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
            videoEl.currentTime = Math.max(0, Math.min(dur || 0, videoEl.currentTime + delta * stepSec));
            emitUi();
        };
        engine.seekBySeconds = (deltaSec) => {
            const dur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0;
            if (dur <= 0) return;
            videoEl.currentTime = Math.max(0, Math.min(dur, (videoEl.currentTime || 0) + deltaSec));
            emitUi();
        };
        engine.seekToNorm = (norm) => {
            const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
            if (dur > 0) {
                videoEl.currentTime = Math.max(0, Math.min(dur, norm * dur));
                emitUi();
            }
        };
        engine.applyVolume = (vol, muted) => {
            videoEl.volume = _vvClampVolume(vol) / 100;
            videoEl.muted = !!muted;
        };
        engine.applyLoop = (loop) => {
            videoEl.loop = !!loop;
        };
        engine.captureFramePng = async (paneRef, entryRef) => {
            try {
                const w = videoEl.videoWidth || 0;
                const h = videoEl.videoHeight || 0;
                if (w <= 0 || h <= 0) {
                    showNotification(t('vv_frame_save_error'), 'warning', 3500);
                    return;
                }
                const off = document.createElement('canvas');
                off.width = w;
                off.height = h;
                const ctx2d = off.getContext('2d');
                ctx2d.drawImage(videoEl, 0, 0, w, h);
                const blob = await new Promise((resolve) => off.toBlob(resolve, 'image/png'));
                if (!blob) throw new Error(t('vv_frame_save_error'));
                const frameNum = Math.max(1, Math.round((videoEl.currentTime || 0) * html5Fps) + 1);
                const srcName = (entryRef && entryRef.name) || engine.fileName;
                const fileNameOut = `${_vvSplitStem(srcName)}_frame_${String(frameNum).padStart(4, '0')}.png`;
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = fileNameOut;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(url), 1500);
                showNotification(t('vv_frame_saved_toast', { name: fileNameOut }), 'success', 3500);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vv_frame_save_error'), 'error', 4500);
            }
        };
        engine.initFirstFrame = async (autoplay) => {
            if (autoplay) {
                if (videoEl.readyState >= 1) {
                    videoEl.play().catch(() => {});
                } else {
                    pendingAutoplay = true;
                }
            }
            emitUi();
        };
        engine.dispose = () => {
            if (disposed) return;
            disposed = true;
            uiSink = null;
            if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
            try {
                videoEl.pause();
                videoEl.removeAttribute('src');
                videoEl.load();
            } catch (_) {}
            if (sessionId) {
                api.closeVideoSession({ sessionId }).catch(() => {});
            }
        };
    } else {
        /* ---------- MODE A: RUST-DECODED PLAYBACK (VQA / BIK / AVI) ---------- */
        const canvasEl = mediaEl;
        const fps = Number(info.fps) > 0 ? Number(info.fps) : 15;
        const frameCount = Math.max(1, Number(info.frameCount) || 1);
        const totalDurSec = Number(info.durationMs) > 0 ? Number(info.durationMs) / 1000 : (frameCount / fps);
        const tracks = Array.isArray(info.audioTracks) ? info.audioTracks : [];

        let currentFrame = 0;
        let renderedFrame = -1;
        let desiredFrame = 0;
        let isDecodingFrame = false;
        let isPlaying = false;
        let wasPlayingBeforeScrub = false;
        let activeTrackIndex = 0;
        let audioBufferCache = new Map();
        let isLoadingAudio = false;
        let gainNode = null;
        let sourceNode = null;
        let pauseOffsetSec = 0;
        let playStartCtxTime = 0;
        let playStartPerfMs = 0;
        let usingAudioClock = false;
        let rafId = null;
        let cachedImageData = null;

        const ensureEngineGainNode = () => {
            const ctx = _vvEnsureAudioContext();
            if (!gainNode) {
                gainNode = ctx.createGain();
                gainNode.connect(ctx.destination);
            }
            const muted = !!state.prefs.audioMuted;
            const vol = _vvClampVolume(state.prefs.audioVolume);
            gainNode.gain.value = muted ? 0 : (vol / 100);
            return { ctx, gainNode };
        };

        const paintFrameToCanvas = (frame) => {
            if (disposed || !canvasEl) return;
            if (canvasEl.width !== frame.width || canvasEl.height !== frame.height) {
                canvasEl.width = frame.width;
                canvasEl.height = frame.height;
                cachedImageData = null;
            }
            const ctx2d = canvasEl.getContext('2d');
            if (!ctx2d) return;
            if (!cachedImageData || cachedImageData.width !== frame.width || cachedImageData.height !== frame.height) {
                cachedImageData = ctx2d.createImageData(frame.width, frame.height);
            }
            cachedImageData.data.set(frame.rgba);
            ctx2d.putImageData(cachedImageData, 0, 0);
        };

        const requestDecodeFrame = async (targetIdx) => {
            const clamped = Math.max(0, Math.min(frameCount - 1, Math.floor(targetIdx)));
            desiredFrame = clamped;
            if (isDecodingFrame) return;
            isDecodingFrame = true;
            try {
                while (!disposed && desiredFrame !== renderedFrame) {
                    const nextIdx = desiredFrame;
                    const raw = await api.decodeVideoFrame({ sessionId, frameIndex: nextIdx });
                    if (disposed) return;
                    const frame = _vvDecodeBinaryFrame(raw);
                    paintFrameToCanvas(frame);
                    renderedFrame = nextIdx;
                    if (isPlaying || nextIdx === desiredFrame) {
                        currentFrame = nextIdx;
                    }
                }
            } catch (err) {
                if (!disposed) {
                    console.warn('[video_viewer] decodeVideoFrame failed:', err);
                }
            } finally {
                isDecodingFrame = false;
            }
        };

        const getCurrentPlaybackSec = () => {
            if (!isPlaying) {
                return Math.max(0, Math.min(totalDurSec, pauseOffsetSec));
            }
            let elapsed;
            if (usingAudioClock && _vvAudioCtx) {
                elapsed = Math.max(0, _vvAudioCtx.currentTime - playStartCtxTime);
            } else {
                elapsed = Math.max(0, (performance.now() - playStartPerfMs) / 1000);
            }
            if (totalDurSec <= 0) return elapsed;
            if (state.prefs.audioLoop) {
                return elapsed % totalDurSec;
            }
            return Math.min(totalDurSec, elapsed);
        };

        const getRustSnapshot = () => {
            const curSec = getCurrentPlaybackSec();
            return {
                isPlaying,
                isLoadingAudio,
                curSec,
                totalDurSec,
                currentFrame,
                frameCount,
                seekMax: Math.max(0, frameCount - 1),
                seekValue: Math.max(0, Math.min(frameCount - 1, currentFrame)),
                isHtml5: false
            };
        };

        const stopAudioNode = () => {
            if (sourceNode) {
                try { sourceNode.onended = null; } catch (_) {}
                try { sourceNode.stop(); } catch (_) {}
                try { sourceNode.disconnect(); } catch (_) {}
                sourceNode = null;
            }
        };

        const stopRaf = () => {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
        };

        const ensureTrackAudioDecoded = async (trackIdx) => {
            if (tracks.length === 0) return null;
            if (audioBufferCache.has(trackIdx)) {
                return audioBufferCache.get(trackIdx);
            }
            isLoadingAudio = true;
            emitUi();
            try {
                const rawWav = await api.decodeVideoAudioWav({ sessionId, trackIndex: trackIdx });
                if (disposed) return null;
                const ab = _vvToArrayBuffer(rawWav);
                if (ab.byteLength <= 44) {
                    audioBufferCache.set(trackIdx, null);
                    return null;
                }
                const { ctx } = ensureEngineGainNode();
                const buf = await ctx.decodeAudioData(ab);
                if (disposed) return null;
                audioBufferCache.set(trackIdx, buf);
                return buf;
            } catch (err) {
                console.warn('[video_viewer] decodeVideoAudioWav warning:', err);
                audioBufferCache.set(trackIdx, null);
                return null;
            } finally {
                isLoadingAudio = false;
                emitUi();
            }
        };

        const tickRustPlayback = () => {
            if (disposed || !isPlaying) {
                stopRaf();
                return;
            }
            const curSec = getCurrentPlaybackSec();
            if (!state.prefs.audioLoop && totalDurSec > 0 && curSec >= totalDurSec - (0.25 / fps)) {
                isPlaying = false;
                pauseOffsetSec = 0;
                stopAudioNode();
                stopRaf();
                currentFrame = 0;
                requestDecodeFrame(0).then(emitUi);
                emitUi();
                return;
            }
            const targetFrame = Math.min(frameCount - 1, Math.max(0, Math.floor(curSec * fps)));
            if (targetFrame !== desiredFrame && targetFrame !== renderedFrame) {
                requestDecodeFrame(targetFrame);
            } else {
                currentFrame = targetFrame;
            }
            emitUi();
            rafId = requestAnimationFrame(tickRustPlayback);
        };

        const startRustPlayback = async (explicitOffsetSec = null) => {
            if (disposed) return;
            try {
                const audioBuf = await ensureTrackAudioDecoded(activeTrackIndex);
                if (disposed) return;

                let startSec = explicitOffsetSec !== null ? explicitOffsetSec : pauseOffsetSec;
                if (!Number.isFinite(startSec) || startSec < 0) startSec = 0;
                if (!state.prefs.audioLoop && totalDurSec > 0 && startSec >= totalDurSec - (0.5 / fps)) {
                    startSec = 0;
                } else if (totalDurSec > 0 && startSec >= totalDurSec) {
                    startSec = startSec % totalDurSec;
                }

                stopAudioNode();
                usingAudioClock = false;

                if (audioBuf) {
                    const { ctx, gainNode: gNode } = ensureEngineGainNode();
                    if (ctx.state === 'suspended') {
                        await ctx.resume();
                    }
                    if (disposed) return;
                    const src = ctx.createBufferSource();
                    src.buffer = audioBuf;
                    src.loop = !!state.prefs.audioLoop;
                    src.connect(gNode);
                    sourceNode = src;
                    playStartCtxTime = ctx.currentTime - startSec;
                    usingAudioClock = true;
                    const audioStart = audioBuf.duration > 0 ? Math.min(startSec, Math.max(0, audioBuf.duration - 0.01)) : 0;
                    src.start(0, audioStart);
                } else {
                    playStartPerfMs = performance.now() - (startSec * 1000);
                }

                pauseOffsetSec = startSec;
                isPlaying = true;
                if (typeof onPlayStart === 'function') {
                    onPlayStart();
                }
                const startFrame = Math.min(frameCount - 1, Math.max(0, Math.floor(startSec * fps)));
                requestDecodeFrame(startFrame);
                emitUi();
                stopRaf();
                rafId = requestAnimationFrame(tickRustPlayback);
            } catch (err) {
                isPlaying = false;
                stopAudioNode();
                stopRaf();
                emitUi();
                if (!disposed) {
                    showNotification(err && err.message ? err.message : t('vv_playback_error'), 'error', 4500);
                }
            }
        };

        const pauseRustPlayback = () => {
            if (!isPlaying) return;
            pauseOffsetSec = getCurrentPlaybackSec();
            isPlaying = false;
            stopAudioNode();
            stopRaf();
            emitUi();
        };

        const stopRustPlayback = () => {
            isPlaying = false;
            wasPlayingBeforeScrub = false;
            pauseOffsetSec = 0;
            currentFrame = 0;
            stopAudioNode();
            stopRaf();
            requestDecodeFrame(0).then(emitUi);
            emitUi();
        };

        engine.getSnapshot = getRustSnapshot;
        engine.getSeekMax = () => Math.max(0, frameCount - 1);
        engine.getActiveTrackIndex = () => activeTrackIndex;
        engine.setTrackIndex = (idx) => {
            activeTrackIndex = Number(idx) || 0;
            if (isPlaying) {
                startRustPlayback(getCurrentPlaybackSec());
            }
        };
        engine.togglePlayback = () => {
            if (isPlaying) pauseRustPlayback();
            else startRustPlayback();
        };
        engine.pausePlayback = pauseRustPlayback;
        engine.playFromStart = () => {
            startRustPlayback(0);
        };
        engine.stopPlayback = stopRustPlayback;
        engine.stepFrame = (delta) => {
            if (isPlaying) {
                pauseRustPlayback();
            }
            const baseFrame = isDecodingFrame ? desiredFrame : currentFrame;
            const next = Math.max(0, Math.min(frameCount - 1, baseFrame + delta));
            desiredFrame = next;
            currentFrame = next;
            pauseOffsetSec = next / fps;
            requestDecodeFrame(next).then(emitUi);
            emitUi();
        };
        engine.seekBySeconds = (deltaSec) => {
            const curSec = getCurrentPlaybackSec();
            const maxSec = Math.max(0, (frameCount - 1) / fps);
            const nextSec = Math.max(0, Math.min(maxSec, curSec + deltaSec));
            const targetIdx = Math.max(0, Math.min(frameCount - 1, Math.round(nextSec * fps)));
            desiredFrame = targetIdx;
            currentFrame = targetIdx;
            pauseOffsetSec = nextSec;
            if (isPlaying) {
                startRustPlayback(nextSec);
            } else {
                requestDecodeFrame(targetIdx).then(emitUi);
                emitUi();
            }
        };
        engine.seekToNorm = (norm, liveScrub) => {
            const targetIdx = Math.max(0, Math.min(frameCount - 1, Math.round(norm * (frameCount - 1))));
            const targetSec = targetIdx / fps;
            currentFrame = targetIdx;
            pauseOffsetSec = targetSec;
            if (liveScrub) {
                if (isPlaying) {
                    wasPlayingBeforeScrub = true;
                    pauseRustPlayback();
                    pauseOffsetSec = targetSec;
                }
                requestDecodeFrame(targetIdx).then(emitUi);
                emitUi();
            } else if (isPlaying || wasPlayingBeforeScrub) {
                wasPlayingBeforeScrub = false;
                startRustPlayback(targetSec);
            } else {
                requestDecodeFrame(targetIdx).then(emitUi);
                emitUi();
            }
        };
        engine.applyVolume = (vol, muted) => {
            if (gainNode) {
                gainNode.gain.value = muted ? 0 : (_vvClampVolume(vol) / 100);
            }
        };
        engine.applyLoop = (loop) => {
            if (sourceNode) {
                sourceNode.loop = !!loop;
            }
        };
        engine.captureFramePng = async (paneRef, entryRef) => {
            if (!paneRef || !paneRef.location) return;
            const destLocation = cloneLocation(paneRef.location);
            const srcName = (entryRef && entryRef.name) || engine.fileName;
            const fileNameOut = `${_vvSplitStem(srcName)}_frame_${String(currentFrame + 1).padStart(4, '0')}.png`;
            const expectedDestGeneration = isMixLocation(destLocation)
                ? (typeof paneRef.generation === 'number'
                    ? paneRef.generation
                    : (typeof paneRef.mixGeneration === 'number' ? paneRef.mixGeneration : null))
                : null;
            try {
                const saved = await api.saveVideoFramePng({
                    sessionId,
                    frameIndex: currentFrame,
                    dest: {
                        location: destLocation,
                        fileName: fileNameOut,
                        overwrite: false
                    },
                    expectedDestGeneration,
                    sourcePaneId: paneRef.id
                });
                if (saved && saved.transferResult && saved.transferResult.status === 'swapLocked') {
                    const recovered = await handleSwapLockedResult(saved.transferResult, paneRef);
                    if (!recovered || recovered.status === 'cancelled') return;
                }
                const savedName = (saved && saved.savedName) ? saved.savedName : fileNameOut;
                await _vvReloadMatchingPanes(destLocation, savedName);
                showNotification(t('vv_frame_saved_toast', { name: savedName }), 'success', 3600);
            } catch (err) {
                showNotification(err && err.message ? err.message : t('vv_frame_save_error'), 'error', 4500);
            }
        };
        engine.initFirstFrame = async (autoplay) => {
            emitUi();
            await requestDecodeFrame(0);
            if (disposed) return;
            emitUi();
            if (autoplay) {
                startRustPlayback(0);
            }
        };
        engine.dispose = () => {
            if (disposed) return;
            disposed = true;
            uiSink = null;
            isPlaying = false;
            wasPlayingBeforeScrub = false;
            stopAudioNode();
            stopRaf();
            if (gainNode) {
                try { gainNode.disconnect(); } catch (_) {}
                gainNode = null;
            }
            audioBufferCache.clear();
            if (sessionId) {
                api.closeVideoSession({ sessionId }).catch(() => {});
            }
        };
    }

    return engine;
}

/* ==========================================================================
   VIDEO PLAYER HOST (DOCKED INSPECTOR & FLOATING PiP)
   ========================================================================== */

function _vvMountPlayerHost(ctx) {
    const { engine, pane, entry, mountEl, mode } = ctx;
    const isPip = mode === 'pip';
    const info = engine.info || {};
    const isHtml5 = engine.isHtml5;
    const subtitles = engine.subtitles || null;
    const hasSubtitles = !!(subtitles && Array.isArray(subtitles.cues) && subtitles.cues.length > 0);
    const initVol = _vvClampVolume(state.prefs.audioVolume);
    const initMuted = !!state.prefs.audioMuted;
    const initLoop = !!state.prefs.audioLoop;
    const initSubs = state.prefs.videoSubtitles !== false;
    const locale = getCurrentLanguage() || 'en';
    const subTooltip = hasSubtitles
        ? t('tt_vv_subtitles_found', {
            source: _vvFormatSubtitleOrigin(subtitles),
            count: subtitles.cues.length.toLocaleString(locale)
        })
        : t('tt_vv_subtitles_none');
    const tracks = Array.isArray(info.audioTracks) ? info.audioTracks : [];
    const activeTrack = engine.getActiveTrackIndex();
    const seekMax = engine.getSeekMax();
    const trackSelId = `vvTrackSel_${ctx.domSeq}`;

    const trackRowHtml = (!isHtml5 && tracks.length > 1)
        ? `
            <div class="video-track-row">
                <label for="${trackSelId}">${escapeHtml(t('vv_audio_track_label'))}</label>
                <select id="${trackSelId}" data-vv-track data-tooltip="${escapeHtml(t('tt_vv_audio_track'))}">
                    ${tracks.map((tr, idx) => {
                        const details = [
                            tr.sampleRate ? `${Number(tr.sampleRate).toLocaleString(locale)} Hz` : '',
                            tr.channels === 1 ? t('av_mono') : (tr.channels === 2 ? t('av_stereo') : (tr.channels ? `${tr.channels} ch` : '')),
                            tr.codec || ''
                        ].filter(Boolean).join(' · ');
                        const label = t('vv_audio_track_item', { index: idx + 1, details: details || 'Audio' });
                        return `<option value="${idx}"${idx === activeTrack ? ' selected' : ''}>${escapeHtml(label)}</option>`;
                    }).join('')}
                </select>
            </div>
        `
        : '';

    mountEl.innerHTML = `
        <div class="video-player${isPip ? ' is-pip-mode' : ''}" data-vv-root tabindex="-1">
            <div class="video-stage-wrap" data-vv-stage>
                <div class="video-viewport" data-vv-viewport>
                    <div class="video-media-box" data-vv-media-box>
                        <div class="video-subtitle-layer" data-vv-sub-layer hidden></div>
                    </div>
                </div>
                <div class="video-hud" data-vv-hud>
                    <div class="video-seek-row">
                        <input type="range" class="video-seek-slider" data-vv-seek min="0" max="${seekMax}" step="1" value="0" data-tooltip="${escapeHtml(t('tt_vv_seek'))}">
                    </div>
                    <div class="video-transport-row">
                        <button type="button" class="audio-play-btn" data-vv-play aria-label="${escapeHtml(t('vv_btn_play'))}" data-tooltip="${escapeHtml(t('tt_vv_play'))}">${ICONS.play}</button>
                        <button type="button" class="audio-toggle-btn" data-vv-stop aria-label="${escapeHtml(t('vv_btn_stop'))}" data-tooltip="${escapeHtml(t('tt_vv_stop'))}">${ICONS.stop}</button>
                        <button type="button" class="audio-toggle-btn" data-vv-step-back aria-label="${escapeHtml(t('vv_btn_step_back'))}" data-tooltip="${escapeHtml(t('tt_vv_step_back'))}">${ICONS.stepBack}</button>
                        <button type="button" class="audio-toggle-btn" data-vv-step-fwd aria-label="${escapeHtml(t('vv_btn_step_fwd'))}" data-tooltip="${escapeHtml(t('tt_vv_step_fwd'))}">${ICONS.stepForward}</button>
                        <button type="button" class="audio-toggle-btn${initLoop ? ' active' : ''}" data-vv-loop data-tooltip="${escapeHtml(t('tt_vv_loop'))}">${ICONS.repeat}<span>${escapeHtml(t('vv_btn_loop'))}</span></button>
                        <button type="button" class="audio-toggle-btn" data-vv-fs aria-label="${escapeHtml(t('vv_btn_fullscreen'))}" data-tooltip="${escapeHtml(t('tt_vv_fullscreen'))}">${ICONS.fullscreen}</button>
                        <div class="video-zoom-host" data-vv-zoom-host></div>
                        <span class="video-time-readout" data-vv-time>00:00.00 / 00:00.00</span>
                    </div>
                    <div class="video-vol-row">
                        <button type="button" class="audio-toggle-btn${initMuted ? ' active' : ''}" data-vv-mute data-tooltip="${escapeHtml(t('tt_av_mute'))}">${initMuted || initVol === 0 ? ICONS.volumeMuted : ICONS.volume}</button>
                        <input type="range" class="audio-vol-slider" data-vv-vol min="0" max="100" step="1" value="${initVol}" data-tooltip="${escapeHtml(t('tt_av_volume'))}">
                        <span class="audio-vol-label" data-vv-vol-label>${initMuted ? '0%' : `${initVol}%`}</span>
                        <label class="video-sub-check${hasSubtitles ? ' has-subs' : ' no-subs'}" data-vv-sub-wrap data-tooltip="${escapeHtml(subTooltip)}">
                            <input type="checkbox" data-vv-sub-toggle${initSubs ? ' checked' : ''}>
                            <span>${escapeHtml(t('vv_btn_subtitles'))}</span>
                        </label>
                        <button type="button" class="video-sub-browse-btn" data-vv-sub-browse aria-label="${escapeHtml(t('vv_btn_sub_browse'))}" data-tooltip="${escapeHtml(t('tt_vv_sub_browse'))}">${ICONS.folder}</button>
                    </div>
                </div>
            </div>
            ${trackRowHtml}
            <div class="video-actions-row">
                <button type="button" class="media-btn" data-vv-capture data-tooltip="${escapeHtml(t('tt_vv_capture_frame'))}">
                    ${ICONS.camera}
                    <span>${escapeHtml(t('vv_btn_capture_frame'))}</span>
                </button>
                <button type="button" class="media-btn" data-vv-convert data-tooltip="${escapeHtml(t('tt_vv_convert'))}">
                    ${ICONS.download}
                    <span>${escapeHtml(t('vv_btn_convert'))}</span>
                </button>
            </div>
            <div class="inspector-specs-section">
                ${entry && entry.name ? `<div class="inspector-specs-title">${escapeHtml(entry.name)}</div>` : ''}
                <div class="video-specs-grid" data-vv-specs>
                    ${_vvBuildSpecsRowsHtml(info, entry, null, pane, subtitles)}
                </div>
            </div>
        </div>
    `;

    const playerEl = mountEl.querySelector('[data-vv-root]');
    const stageWrap = mountEl.querySelector('[data-vv-stage]');
    const viewportEl = mountEl.querySelector('[data-vv-viewport]');
    const mediaBoxEl = mountEl.querySelector('[data-vv-media-box]');
    const subLayerEl = mountEl.querySelector('[data-vv-sub-layer]');
    const hudEl = mountEl.querySelector('[data-vv-hud]');
    const zoomHostEl = mountEl.querySelector('[data-vv-zoom-host]');
    const fsHudBtn = mountEl.querySelector('[data-vv-fs]');
    const seekSlider = mountEl.querySelector('[data-vv-seek]');
    const playBtn = mountEl.querySelector('[data-vv-play]');
    const stopBtn = mountEl.querySelector('[data-vv-stop]');
    const stepBackBtn = mountEl.querySelector('[data-vv-step-back]');
    const stepFwdBtn = mountEl.querySelector('[data-vv-step-fwd]');
    const loopBtn = mountEl.querySelector('[data-vv-loop]');
    const timeEl = mountEl.querySelector('[data-vv-time]');
    const muteBtn = mountEl.querySelector('[data-vv-mute]');
    const volSlider = mountEl.querySelector('[data-vv-vol]');
    const volLabel = mountEl.querySelector('[data-vv-vol-label]');
    const subToggleInput = mountEl.querySelector('[data-vv-sub-toggle]');
    const subWrapEl = mountEl.querySelector('[data-vv-sub-wrap]');
    const subBrowseBtn = mountEl.querySelector('[data-vv-sub-browse]');
    const trackSel = mountEl.querySelector('[data-vv-track]');
    const captureBtn = mountEl.querySelector('[data-vv-capture]');
    const convertBtn = mountEl.querySelector('[data-vv-convert]');
    const specsEl = mountEl.querySelector('[data-vv-specs]');

    _vvMountMediaElementInto(mediaBoxEl || viewportEl || stageWrap, engine);

    let lastSubRenderKey = '';
    let lastCurSec = 0;
    let lastLiveOverrides = null;

    const getActiveSubtitles = () => {
        const s = engine.subtitles;
        return (s && Array.isArray(s.cues) && s.cues.length > 0) ? s : null;
    };

    const renderSubtitleAtSec = (curSec, force = false) => {
        lastCurSec = Number(curSec) || 0;
        if (!subLayerEl) return;
        const activeSubs = getActiveSubtitles();
        const enabled = state.prefs.videoSubtitles !== false;
        const cueIdx = (enabled && activeSubs) ? _vvFindActiveSubtitleCueIndex(activeSubs, lastCurSec) : -1;
        const nextKey = cueIdx >= 0 ? `on:${activeSubs.sourceName}:${activeSubs.movieName}:${cueIdx}` : 'off';
        if (!force && nextKey === lastSubRenderKey) return;
        lastSubRenderKey = nextKey;

        if (cueIdx < 0) {
            subLayerEl.hidden = true;
            subLayerEl.innerHTML = '';
            return;
        }

        const cue = activeSubs.cues[cueIdx];
        const clampedRow = Math.max(1, Math.min(16, Number(cue.row) || 15));
        // Maps gamemd.exe 16-row bottom-anchored subtitle zone (row 15 near bottom, 12 slightly higher)
        const bottomPct = Math.max(3, Math.min(82, 4.5 + (15 - clampedRow) * 4.0));
        const align = cue.align === 'left' || cue.align === 'right' ? cue.align : 'center';
        const r = Math.max(0, Math.min(255, Number(cue.r) || 0));
        const g = Math.max(0, Math.min(255, Number(cue.g) || 0));
        const b = Math.max(0, Math.min(255, Number(cue.b) || 0));

        subLayerEl.innerHTML = `<div class="video-subtitle-line align-${align}" style="bottom:${bottomPct.toFixed(2)}%"><span class="video-subtitle-box" style="color:rgb(${r},${g},${b})">${escapeHtml(cue.text)}</span></div>`;
        subLayerEl.hidden = false;
    };

    const syncSubtitleControlsUi = () => {
        const activeSubs = getActiveSubtitles();
        const hasActiveSubs = !!activeSubs;
        const subsEnabled = state.prefs.videoSubtitles !== false;
        const curLocale = getCurrentLanguage() || 'en';
        const nextTooltip = hasActiveSubs
            ? t('tt_vv_subtitles_found', {
                source: _vvFormatSubtitleOrigin(activeSubs),
                count: activeSubs.cues.length.toLocaleString(curLocale)
            })
            : t('tt_vv_subtitles_none');
        if (subToggleInput) {
            subToggleInput.checked = subsEnabled;
        }
        if (subWrapEl) {
            subWrapEl.classList.toggle('has-subs', hasActiveSubs);
            subWrapEl.classList.toggle('no-subs', !hasActiveSubs);
            subWrapEl.classList.toggle('active', subsEnabled && hasActiveSubs);
            subWrapEl.setAttribute('data-tooltip', nextTooltip);
        }
        if (subBrowseBtn) {
            subBrowseBtn.classList.toggle('active', !!engine.isManualSubtitles);
        }
        if (specsEl) {
            specsEl.innerHTML = _vvBuildSpecsRowsHtml(engine.getVideoInfo(), entry, lastLiveOverrides, pane, activeSubs);
        }
        renderSubtitleAtSec(lastCurSec, true);
    };

    const syncSubtitleOverlayRect = (cssW = 0, cssH = 0) => {
        if (!subLayerEl) return;
        if (document.fullscreenElement === stageWrap && viewportEl) {
            const vw = viewportEl.clientWidth || window.innerWidth || 1;
            const vh = viewportEl.clientHeight || window.innerHeight || 1;
            const pair = engine.getAspectPair();
            const scale = Math.min(vw / pair.w, vh / pair.h);
            const drawW = Math.max(1, Math.round(pair.w * scale));
            const drawH = Math.max(1, Math.round(pair.h * scale));
            const drawL = Math.round((vw - drawW) / 2);
            const drawT = Math.round((vh - drawH) / 2);
            subLayerEl.style.left = `${drawL}px`;
            subLayerEl.style.top = `${drawT}px`;
            subLayerEl.style.width = `${drawW}px`;
            subLayerEl.style.height = `${drawH}px`;
            subLayerEl.style.fontSize = `${Math.max(12, Math.min(48, Math.round(drawH * 0.044)))}px`;
            return;
        }
        if (cssW > 0 && cssH > 0) {
            subLayerEl.style.left = '0';
            subLayerEl.style.top = '0';
            subLayerEl.style.width = `${cssW}px`;
            subLayerEl.style.height = `${cssH}px`;
            subLayerEl.style.fontSize = `${Math.max(9.5, Math.min(44, Math.round(cssH * 0.044 * 2) / 2))}px`;
        }
    };

    // Zoom control (Fit / 100% reset / - / + / Ctrl+Wheel / Ctrl+0 / Ctrl+1)
    let zoomPct = 100;
    let isFitMode = false;
    let userAdjustedZoom = false;
    let defaultZoomApplied = false;
    let zoomResizeObs = null;
    let zoomResizeRaf = 0;
    let unsubDpr = null;
    let volSaveTimer = null;

    const applyVideoZoom = () => {
        const el = engine.mediaEl;
        if (!el || !viewportEl) return;
        if (document.fullscreenElement === stageWrap) {
            el.style.width = '';
            el.style.height = '';
            el.style.transform = '';
            el.style.left = '';
            el.style.top = '';
            if (mediaBoxEl) {
                mediaBoxEl.style.width = '';
                mediaBoxEl.style.height = '';
                mediaBoxEl.style.left = '';
                mediaBoxEl.style.top = '';
            }
            syncSubtitleOverlayRect();
            requestAnimationFrame(() => {
                if (!ctx.disposed && document.fullscreenElement === stageWrap) syncSubtitleOverlayRect();
            });
            return;
        }
        const pair = engine.getAspectPair();
        const natW = Math.max(1, pair.w);
        const natH = Math.max(1, pair.h);
        const dpr = getDevicePixelRatio();
        const availPhysW = Math.max(64, Math.floor((viewportEl.clientWidth - 12) * dpr));
        const availPhysH = Math.max(64, Math.floor((viewportEl.clientHeight - 12) * dpr));

        let scale = zoomPct / 100;
        if (isFitMode) {
            scale = Math.min(availPhysW / natW, availPhysH / natH);
            if (!Number.isFinite(scale) || scale <= 0) scale = 1;
            const fitPct = Math.max(25, Math.min(800, Math.round(scale * 100)));
            zoomPct = fitPct;
            if (zoomCtrl) {
                zoomCtrl.setZoom(fitPct, true);
            }
        } else if (zoomCtrl) {
            zoomCtrl.setZoom(zoomPct, false);
        }

        const physW = Math.max(1, Math.round(natW * scale));
        const physH = Math.max(1, Math.round(natH * scale));
        const cssW = physW / dpr;
        const cssH = physH / dpr;
        el.style.width = `${cssW}px`;
        el.style.height = `${cssH}px`;
        if (mediaBoxEl) {
            mediaBoxEl.style.width = `${cssW}px`;
            mediaBoxEl.style.height = `${cssH}px`;
        }
        syncSubtitleOverlayRect(cssW, cssH);
        const snapTarget = mediaBoxEl || el;
        snapElementToPixel(snapTarget);
        requestAnimationFrame(() => {
            if (!ctx.disposed && document.fullscreenElement !== stageWrap) snapElementToPixel(snapTarget);
        });
    };

    const zoomCtrl = createZoomStepper({
        min: 25,
        max: 800,
        step: 25,
        value: 100,
        showFit: true,
        onChange: (pct) => {
            userAdjustedZoom = true;
            defaultZoomApplied = true;
            isFitMode = false;
            zoomPct = Math.max(25, Math.min(800, Math.round(Number(pct) || 100)));
            applyVideoZoom();
        },
        onFit: () => {
            userAdjustedZoom = true;
            defaultZoomApplied = true;
            isFitMode = true;
            applyVideoZoom();
        }
    });
    if (zoomHostEl) zoomHostEl.appendChild(zoomCtrl.el);

    // Default to 1:1 unless the viewport is smaller than the video dimensions
    const initDefaultZoom = () => {
        if (!viewportEl) return;
        if (viewportEl.clientWidth < 32 || viewportEl.clientHeight < 32) return;
        defaultZoomApplied = true;
        const pair = engine.getAspectPair();
        const dpr = getDevicePixelRatio();
        const availPhysW = Math.max(64, Math.floor((viewportEl.clientWidth - 12) * dpr));
        const availPhysH = Math.max(64, Math.floor((viewportEl.clientHeight - 12) * dpr));
        if (pair.w > availPhysW || pair.h > availPhysH) {
            isFitMode = true;
        } else {
            isFitMode = false;
            zoomPct = 100;
            zoomCtrl.setZoom(100, false);
        }
        applyVideoZoom();
    };
    requestAnimationFrame(() => {
        if (!ctx.disposed && !userAdjustedZoom) initDefaultZoom();
    });

    if (viewportEl && typeof ResizeObserver === 'function') {
        zoomResizeObs = new ResizeObserver(() => {
            if (ctx.disposed) return;
            if (zoomResizeRaf) cancelAnimationFrame(zoomResizeRaf);
            zoomResizeRaf = requestAnimationFrame(() => {
                zoomResizeRaf = 0;
                if (ctx.disposed) return;
                if (!defaultZoomApplied && !userAdjustedZoom) {
                    initDefaultZoom();
                } else if (document.fullscreenElement === stageWrap) {
                    syncSubtitleOverlayRect();
                } else if (isFitMode) {
                    applyVideoZoom();
                } else if (engine.mediaEl) {
                    snapElementToPixel(mediaBoxEl || engine.mediaEl);
                }
            });
        });
        zoomResizeObs.observe(viewportEl);
    }

    unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (ctx.disposed) return;
        if (dprChanged) {
            applyVideoZoom();
        } else if (engine.mediaEl && document.fullscreenElement !== stageWrap) {
            snapElementToPixel(mediaBoxEl || engine.mediaEl);
        }
    });

    if (viewportEl) {
        viewportEl.addEventListener('wheel', (e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            e.stopPropagation();
            const dir = e.deltaY < 0 ? 1 : -1;
            const next = Math.max(25, Math.min(800, Math.round((zoomPct + dir * 25) / 25) * 25));
            if (next !== zoomPct || isFitMode) {
                userAdjustedZoom = true;
                isFitMode = false;
                zoomPct = next;
                zoomCtrl.setZoom(next, false);
                applyVideoZoom();
            }
        }, { passive: false });
    }

    if (hudEl) {
        hudEl.addEventListener('click', (e) => e.stopPropagation());
        hudEl.addEventListener('dblclick', (e) => e.stopPropagation());
    }

    let fsClickTimer = null;
    let isScrubbing = false;

    const clearFsClickTimer = () => {
        if (fsClickTimer) {
            clearTimeout(fsClickTimer);
            fsClickTimer = null;
        }
    };

    const focusPlayerRoot = () => {
        if (playerEl && document.activeElement !== playerEl) {
            try { playerEl.focus({ preventScroll: true }); } catch (_) {}
        }
    };

    const syncFullscreenUi = () => {
        const inFs = document.fullscreenElement === stageWrap;
        const icon = inFs ? ICONS.exitFullscreen : ICONS.fullscreen;
        const label = inFs ? t('vv_btn_exit_fullscreen') : t('vv_btn_fullscreen');
        clearFsClickTimer();
        if (stageWrap) {
            stageWrap.classList.toggle('is-fullscreen', inFs);
            stageWrap.classList.remove('hud-visible');
        }
        if (fsHudBtn) {
            fsHudBtn.innerHTML = icon;
            fsHudBtn.classList.toggle('active', inFs);
            fsHudBtn.setAttribute('aria-label', label);
        }
        applyVideoZoom();
    };

    const toggleFullscreen = async () => {
        if (!stageWrap) return;
        try {
            if (document.fullscreenElement === stageWrap) {
                await document.exitFullscreen();
            } else if (stageWrap.requestFullscreen) {
                await stageWrap.requestFullscreen();
            }
        } catch (err) {
            console.warn('[video_viewer] fullscreen toggle failed:', err);
        }
    };

    const toggleFullscreenHud = () => {
        if (ctx.disposed || document.fullscreenElement !== stageWrap || !stageWrap) return;
        stageWrap.classList.toggle('hud-visible');
        syncSubtitleOverlayRect();
        requestAnimationFrame(() => {
            if (!ctx.disposed && document.fullscreenElement === stageWrap) syncSubtitleOverlayRect();
        });
    };

    document.addEventListener('fullscreenchange', syncFullscreenUi);
    if (viewportEl) {
        viewportEl.addEventListener('click', (e) => {
            if (document.fullscreenElement !== stageWrap) return;
            if (e.button !== 0) return;
            if (e.detail > 1) {
                clearFsClickTimer();
                return;
            }
            clearFsClickTimer();
            fsClickTimer = setTimeout(() => {
                fsClickTimer = null;
                toggleFullscreenHud();
            }, 200);
        });
    }
    if (stageWrap) {
        stageWrap.addEventListener('pointerdown', (e) => {
            const tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
            if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') {
                focusPlayerRoot();
            }
        });
        stageWrap.addEventListener('dblclick', (e) => {
            if (e.target && e.target.closest && e.target.closest('[data-vv-hud]')) return;
            if (viewportEl && e.target === viewportEl) {
                const rect = viewportEl.getBoundingClientRect();
                if (e.clientX >= rect.right - 18 && e.clientY >= rect.bottom - 18) return;
            }
            clearFsClickTimer();
            e.preventDefault();
            e.stopPropagation();
            toggleFullscreen();
        });
    }
    if (fsHudBtn) {
        fsHudBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleFullscreen();
        });
    }

    const syncPrefsUi = () => {
        const vol = _vvClampVolume(state.prefs.audioVolume);
        const muted = !!state.prefs.audioMuted;
        const loop = !!state.prefs.audioLoop;
        if (volSlider) volSlider.value = String(vol);
        if (volLabel) volLabel.textContent = muted ? '0%' : `${vol}%`;
        if (muteBtn) {
            muteBtn.classList.toggle('active', muted);
            muteBtn.innerHTML = (muted || vol === 0) ? ICONS.volumeMuted : ICONS.volume;
        }
        if (loopBtn) {
            loopBtn.classList.toggle('active', loop);
        }
        syncSubtitleControlsUi();
    };

    if (subToggleInput) {
        subToggleInput.addEventListener('change', (e) => {
            e.stopPropagation();
            state.prefs.videoSubtitles = !!subToggleInput.checked;
            _vvSyncPrefsToAllPlayers();
            savePersistedState();
        });
    }
    if (subBrowseBtn) {
        subBrowseBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (document.fullscreenElement === stageWrap && document.exitFullscreen) {
                await document.exitFullscreen().catch(() => {});
            }
            const pickRes = await showPickVideoSubtitleDialog({
                initialLocation: pane && pane.location ? cloneLocation(pane.location) : null,
                movieName: (entry && entry.name) || engine.fileName,
                isManualOverride: !!engine.isManualSubtitles
            });
            if (!pickRes || ctx.disposed) return;
            if (pickRes.mode === 'auto') {
                engine.subtitles = engine.autoSubtitles || null;
                engine.isManualSubtitles = false;
                syncSubtitleControlsUi();
                showNotification(t('vv_sub_reset_auto_toast'), 'info', 2600);
            } else if (pickRes.mode === 'manual' && pickRes.track) {
                engine.subtitles = pickRes.track;
                engine.isManualSubtitles = true;
                if (state.prefs.videoSubtitles === false) {
                    state.prefs.videoSubtitles = true;
                    _vvSyncPrefsToAllPlayers();
                    savePersistedState();
                } else {
                    syncSubtitleControlsUi();
                }
                const curLocale = getCurrentLanguage() || 'en';
                showNotification(
                    t('vv_sub_loaded_toast', {
                        source: _vvFormatSubtitleOrigin(pickRes.track),
                        movie: pickRes.track.movieName,
                        count: pickRes.track.cues.length.toLocaleString(curLocale)
                    }),
                    'success',
                    3500
                );
            }
        });
    }
    syncSubtitleControlsUi();

    if (muteBtn) {
        muteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.prefs.audioMuted = !state.prefs.audioMuted;
            _vvSyncPrefsToAllPlayers();
            savePersistedState();
        });
    }

    if (volSlider) {
        volSlider.addEventListener('input', () => {
            const v = _vvClampVolume(volSlider.value);
            state.prefs.audioVolume = v;
            if (v > 0 && state.prefs.audioMuted) {
                state.prefs.audioMuted = false;
            }
            _vvSyncPrefsToAllPlayers();
        });
        volSlider.addEventListener('change', () => {
            savePersistedState();
        });
    }

    if (loopBtn) {
        loopBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.prefs.audioLoop = !state.prefs.audioLoop;
            _vvSyncPrefsToAllPlayers();
            savePersistedState();
        });
    }

    if (playBtn) {
        playBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            engine.togglePlayback();
        });
    }

    if (stopBtn) {
        stopBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            engine.stopPlayback();
        });
    }

    if (stepBackBtn) {
        stepBackBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            engine.stepFrame(-1);
        });
    }

    if (stepFwdBtn) {
        stepFwdBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            engine.stepFrame(1);
        });
    }

    if (seekSlider) {
        seekSlider.addEventListener('pointerdown', () => { isScrubbing = true; });
        seekSlider.addEventListener('input', () => {
            const rawVal = Number(seekSlider.value);
            const maxVal = Number(seekSlider.max) || 1000;
            const norm = maxVal > 0 ? Math.max(0, Math.min(1, rawVal / maxVal)) : 0;
            engine.seekToNorm(norm, true);
        });
        seekSlider.addEventListener('change', () => {
            isScrubbing = false;
            const rawVal = Number(seekSlider.value);
            const maxVal = Number(seekSlider.max) || 1000;
            const norm = maxVal > 0 ? Math.max(0, Math.min(1, rawVal / maxVal)) : 0;
            engine.seekToNorm(norm, false);
        });
        seekSlider.addEventListener('pointerup', () => { isScrubbing = false; });
    }

    const adjustVolumeBy = (delta) => {
        const cur = state.prefs.audioMuted ? 0 : _vvClampVolume(state.prefs.audioVolume);
        const next = _vvClampVolume(cur + delta);
        state.prefs.audioVolume = next;
        if (next > 0 && state.prefs.audioMuted) {
            state.prefs.audioMuted = false;
        }
        _vvSyncPrefsToAllPlayers();
        if (volSaveTimer) clearTimeout(volSaveTimer);
        volSaveTimer = setTimeout(() => {
            volSaveTimer = null;
            savePersistedState();
        }, 300);
    };

    const handleVideoKeyDown = (e) => {
        if (ctx.disposed || !e || !e.key) return;
        const target = e.target;
        const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
        const inpType = tag === 'input' ? String(target.type || 'text').toLowerCase() : '';
        if (tag === 'textarea' || tag === 'select') return;
        if (tag === 'input' && inpType !== 'range' && inpType !== 'checkbox' && inpType !== 'button') return;
        if (document.querySelector('.modal-backdrop, .dialog-backdrop')) return;

        const ctrl = !!(e.ctrlKey || e.metaKey);
        const shift = !!e.shiftKey;
        const alt = !!e.altKey;
        if (alt) return;

        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            e.stopPropagation();
            const dir = e.key === 'ArrowRight' ? 1 : -1;
            if (ctrl) {
                engine.stepFrame(dir);
            } else if (shift) {
                engine.seekBySeconds(dir * 10);
            } else {
                engine.seekBySeconds(dir * 3);
            }
            return;
        }
        if (!ctrl && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            e.preventDefault();
            e.stopPropagation();
            adjustVolumeBy(e.key === 'ArrowUp' ? 5 : -5);
            return;
        }
        if (!ctrl && !shift && (e.key === ' ' || e.code === 'Space') && tag !== 'button') {
            e.preventDefault();
            e.stopPropagation();
            engine.togglePlayback();
            return;
        }
        if (!ctrl && !shift && (e.key === 'c' || e.key === 'C') && tag !== 'button') {
            e.preventDefault();
            e.stopPropagation();
            state.prefs.videoSubtitles = state.prefs.videoSubtitles === false;
            _vvSyncPrefsToAllPlayers();
            savePersistedState();
            return;
        }
        if (ctrl && !shift && (e.key === '0' || e.code === 'Digit0' || e.code === 'Numpad0')) {
            e.preventDefault();
            e.stopPropagation();
            userAdjustedZoom = true;
            isFitMode = true;
            applyVideoZoom();
            return;
        }
        if (ctrl && !shift && (e.key === '1' || e.code === 'Digit1' || e.code === 'Numpad1')) {
            e.preventDefault();
            e.stopPropagation();
            userAdjustedZoom = true;
            isFitMode = false;
            zoomPct = 100;
            zoomCtrl.setZoom(100, false);
            applyVideoZoom();
            return;
        }
        if (ctrl && (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd')) {
            e.preventDefault();
            e.stopPropagation();
            userAdjustedZoom = true;
            isFitMode = false;
            zoomPct = Math.min(800, Math.round((zoomPct + 25) / 25) * 25);
            zoomCtrl.setZoom(zoomPct, false);
            applyVideoZoom();
            return;
        }
        if (ctrl && (e.key === '-' || e.code === 'NumpadSubtract')) {
            e.preventDefault();
            e.stopPropagation();
            userAdjustedZoom = true;
            isFitMode = false;
            zoomPct = Math.max(25, Math.round((zoomPct - 25) / 25) * 25);
            zoomCtrl.setZoom(zoomPct, false);
            applyVideoZoom();
        }
    };

    const keyHostEl = isPip ? window : playerEl;
    if (keyHostEl) {
        keyHostEl.addEventListener('keydown', handleVideoKeyDown);
    }

    if (trackSel) {
        trackSel.addEventListener('change', () => {
            engine.setTrackIndex(Number(trackSel.value) || 0);
        });
    }

    if (captureBtn) {
        captureBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            engine.captureFramePng(pane, entry);
        });
    }

    if (convertBtn) {
        convertBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openConvertVideoAction(pane, [entry], engine.getVideoInfo());
        });
    }

    engine.setUiSink({
        onState(snap) {
            if (playBtn) {
                playBtn.innerHTML = snap.isPlaying ? ICONS.pause : ICONS.play;
                playBtn.classList.toggle('playing', snap.isPlaying);
                playBtn.disabled = !!snap.isLoadingAudio;
                playBtn.setAttribute('aria-label', snap.isPlaying ? t('vv_btn_pause') : t('vv_btn_play'));
            }
            if (timeEl) {
                if (snap.isLoadingAudio) {
                    timeEl.textContent = t('vv_decoding_audio');
                } else if (snap.isHtml5) {
                    timeEl.textContent = `${_vvFormatTime(snap.curSec)} / ${_vvFormatTime(snap.totalDurSec)}`;
                } else {
                    const shownFrame = Math.min(snap.frameCount, Math.max(1, snap.currentFrame + 1));
                    timeEl.textContent = `${_vvFormatTime(snap.curSec)} / ${_vvFormatTime(snap.totalDurSec)} · ${t('vv_frame_readout', { current: shownFrame, total: snap.frameCount })}`;
                }
            }
            if (seekSlider && !isScrubbing) {
                seekSlider.max = String(snap.seekMax);
                seekSlider.value = String(snap.seekValue);
            }
            renderSubtitleAtSec(snap.curSec);
        },
        onMetadata(liveInfo, overrides) {
            lastLiveOverrides = overrides || null;
            if (specsEl) {
                specsEl.innerHTML = _vvBuildSpecsRowsHtml(liveInfo, entry, overrides, pane, getActiveSubtitles());
            }
            if (!userAdjustedZoom) {
                initDefaultZoom();
            } else {
                applyVideoZoom();
            }
        },
        onError(detail) {
            if (ctx.opts && ctx.opts.forced) {
                cleanupVideoInspector(mountEl);
                if (document.contains(mountEl)) {
                    mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(t('vv_codec_unsupported', { details: detail }))}</div>${renderInspectorFileMetaCardHtml(pane, entry, { includeType: true })}`;
                }
            } else {
                showNotification(t('vv_codec_unsupported', { details: detail }), 'warning', 5500);
            }
        }
    });

    ctx.stageWrap = stageWrap;
    ctx.syncPrefsUi = syncPrefsUi;
    ctx.cleanupHost = () => {
        document.removeEventListener('fullscreenchange', syncFullscreenUi);
        if (keyHostEl) {
            keyHostEl.removeEventListener('keydown', handleVideoKeyDown);
        }
        if (zoomResizeObs) {
            try { zoomResizeObs.disconnect(); } catch (_) {}
            zoomResizeObs = null;
        }
        if (typeof unsubDpr === 'function') {
            try { unsubDpr(); } catch (_) {}
            unsubDpr = null;
        }
        if (zoomResizeRaf) {
            cancelAnimationFrame(zoomResizeRaf);
            zoomResizeRaf = 0;
        }
        if (volSaveTimer) {
            clearTimeout(volSaveTimer);
            volSaveTimer = null;
        }
        clearFsClickTimer();
        if (document.fullscreenElement === stageWrap && document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
        }
        engine.setUiSink(null);
    };

    refreshTooltips(mountEl);
}

async function _vvRenderVideoViewer(pane, entry, mountEl, opts = null) {
    if (!pane || !entry || !mountEl) return;

    const isPip = !!(opts && opts.mode === 'pip');
    const mode = isPip ? 'pip' : 'docked';
    const instanceId = (opts && opts.instanceId) ? String(opts.instanceId) : null;

    if (isPip) {
        cleanupVideoInspector(mountEl);
    } else {
        if (_vvDockedMountEl && _vvDockedMountEl !== mountEl) {
            cleanupVideoInspector(_vvDockedMountEl);
        }
        cleanupVideoInspector(mountEl);
        _vvDockedMountEl = mountEl;
    }

    const target = buildVideoTarget(pane, entry);
    if (!target) return;

    const targetKey = _vvTargetKey(target);
    const shouldForceAutoplay = _vvPendingAutoplayTargetKey === targetKey;
    if (shouldForceAutoplay) {
        _vvPendingAutoplayTargetKey = null;
    }

    const seq = (_vvMountSeqs.get(mountEl) || 0) + 1;
    _vvMountSeqs.set(mountEl, seq);
    _vvDomIdSeq += 1;

    const ctx = {
        mountEl,
        pane,
        entry,
        target,
        targetKey,
        mode,
        instanceId,
        opts: opts || {},
        domSeq: _vvDomIdSeq,
        engine: null,
        stageWrap: null,
        cleanupHost: null,
        syncPrefsUi: null,
        cancelAutoplay: false,
        disposed: false
    };
    _vvInstances.set(mountEl, ctx);
    _vvLiveInstances.add(ctx);

    if (opts && typeof opts.onRegisterPause === 'function') {
        opts.onRegisterPause(() => {
            ctx.cancelAutoplay = true;
            if (ctx.engine && !ctx.engine.disposed && typeof ctx.engine.pausePlayback === 'function') {
                ctx.engine.pausePlayback();
            }
        });
    }

    const isStale = () => _vvMountSeqs.get(mountEl) !== seq || ctx.disposed || !document.contains(mountEl);

    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('vv_loading'))}</div>`;

    let session;
    try {
        session = await api.openVideoSession({ target });
    } catch (err) {
        if (isStale()) return;
        const msg = err && err.message ? err.message : t('vv_load_error');
        mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(msg)}</div>${renderInspectorFileMetaCardHtml(pane, entry, { includeType: true })}`;
        return;
    }

    const sessionId = session && session.sessionId ? String(session.sessionId) : null;
    if (isStale()) {
        if (sessionId) api.closeVideoSession({ sessionId }).catch(() => {});
        return;
    }

    if (sessionId && opts && typeof opts.onSessionId === 'function') {
        try { opts.onSessionId('video', sessionId); } catch (_) {}
    }

    const info = (session && session.info) ? session.info : {};
    const streamUrl = (session && session.streamUrl) ? String(session.streamUrl) : null;
    const isHtml5 = !!(info.isNativeHtml5 && streamUrl);
    const subtitles = (session && session.subtitles) ? session.subtitles : null;

    const engine = _vvCreatePlayerEngine({
        sessionId,
        target,
        targetKey,
        info,
        streamUrl,
        isHtml5,
        subtitles,
        fileName: entry.name,
        entry,
        opts,
        onPlayStart: () => _vvNotifyPlaybackStarted(ctx)
    });
    ctx.engine = engine;

    _vvMountPlayerHost(ctx);
    await engine.initFirstFrame(shouldForceAutoplay && !ctx.cancelAutoplay);
}

/* ==========================================================================
   EXPORTED LIFECYCLE & PLAYBACK SHORTCUT HOOKS
   ========================================================================== */

function _vvNormalizeFsPath(p) {
    return String(p || '')
        .trim()
        .replace(/^\\\\\?\\/, '')
        .replace(/\//g, '\\')
        .replace(/\\+$/, '')
        .toLowerCase();
}

function _vvPathMatchesOrInside(candidatePath, targetPath) {
    const cand = _vvNormalizeFsPath(candidatePath);
    const targ = _vvNormalizeFsPath(targetPath);
    if (!cand || !targ) return false;
    return cand === targ || cand.startsWith(`${targ}\\`);
}

function _vvTargetAffectedByPaths(targ, pathList, mixRoot, entryIds) {
    if (!targ || typeof targ !== 'object') return false;
    if (targ.kind === 'disk') {
        return pathList.some((p) => _vvPathMatchesOrInside(targ.path, p));
    }
    if (targ.kind === 'mixEntry') {
        if (pathList.some((p) => _vvPathMatchesOrInside(targ.rootPath, p))) {
            return true;
        }
        if (mixRoot && _vvNormalizeFsPath(targ.rootPath) === _vvNormalizeFsPath(mixRoot)) {
            if (entryIds === null || entryIds === undefined) {
                return true;
            }
            if (Array.isArray(entryIds) && entryIds.length > 0) {
                const idSet = new Set(entryIds.map((id) => Number(id) >>> 0));
                if (idSet.has(Number(targ.entryId) >>> 0)) {
                    return true;
                }
                if (Array.isArray(targ.nestedChain) && targ.nestedChain.some((s) => idSet.has(Number(s.id) >>> 0))) {
                    return true;
                }
            }
        }
    }
    return false;
}

export function releaseVideoPipIfAffected({ paths = [], mixRoot = null, entryIds = null, onlyHtml5 = false } = {}) {
    const pathList = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.trim().length > 0) : [];
    const snapshot = Array.from(_vvLiveInstances);
    let releasedAny = false;

    for (let i = 0; i < snapshot.length; i++) {
        const ctx = snapshot[i];
        if (ctx.disposed || ctx.mode !== 'pip') continue;
        if (onlyHtml5) {
            const isHtml5Ctx = ctx.engine
                ? !!ctx.engine.isHtml5
                : _VV_HTML5_EXTS.has(_vvExtractExtNoDot(ctx.entry && ctx.entry.name));
            if (!isHtml5Ctx) continue;
        }
        if (!_vvTargetAffectedByPaths(ctx.target, pathList, mixRoot, entryIds)) continue;

        if (ctx.instanceId) {
            try { closePipWindow(ctx.instanceId, { force: true }); } catch (_) {}
        }
        if (!ctx.disposed) {
            cleanupVideoInspector(ctx.mountEl);
        }
        releasedAny = true;
    }

    return releasedAny;
}

export function cleanupVideoInspector(targetMountEl = null) {
    const mountEl = targetMountEl || _vvDockedMountEl;
    if (!mountEl) return;

    if (mountEl === _vvDockedMountEl) {
        _vvDockedMountEl = null;
    }

    _vvMountSeqs.set(mountEl, (_vvMountSeqs.get(mountEl) || 0) + 1);

    const ctx = _vvInstances.get(mountEl);
    if (!ctx) return;

    _vvInstances.delete(mountEl);
    _vvLiveInstances.delete(ctx);
    ctx.disposed = true;

    if (typeof ctx.cleanupHost === 'function') {
        try { ctx.cleanupHost(); } catch (_) {}
        ctx.cleanupHost = null;
    }
    if (ctx.engine) {
        try { ctx.engine.dispose(); } catch (_) {}
        ctx.engine = null;
    }
}

function _vvFindFullscreenInstance() {
    const fsEl = document.fullscreenElement;
    if (!fsEl) return null;
    for (const ctx of _vvLiveInstances) {
        if (!ctx.disposed && ctx.engine && !ctx.engine.disposed && ctx.stageWrap === fsEl) {
            return ctx;
        }
    }
    return null;
}

function _vvFindFocusedPipInstance() {
    const active = document.activeElement;
    if (!active) return null;
    for (const ctx of _vvLiveInstances) {
        if (ctx.disposed || ctx.mode !== 'pip' || !ctx.engine || ctx.engine.disposed) continue;
        const winEl = ctx.mountEl.closest ? ctx.mountEl.closest('.pip-window') : null;
        if ((winEl && winEl.contains(active)) || ctx.mountEl.contains(active)) {
            return ctx;
        }
    }
    return null;
}

function _vvResolveShortcutInstance() {
    const fsCtx = _vvFindFullscreenInstance();
    if (fsCtx) return fsCtx;

    const pipCtx = _vvFindFocusedPipInstance();
    if (pipCtx) return pipCtx;

    const docked = _vvGetDockedInstance();
    if (!docked || !docked.engine || docked.engine.disposed) return null;
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) return null;
    return docked;
}

export function isActiveVideoPlayer() {
    return Boolean(_vvResolveShortcutInstance());
}

export function isVideoInspectorActive() {
    return isActiveVideoPlayer();
}

export function isVideoFullscreenActive() {
    return Boolean(_vvFindFullscreenInstance());
}

export function toggleActiveVideoPlayback() {
    const ctx = _vvResolveShortcutInstance();
    if (!ctx || !ctx.engine) return false;
    ctx.engine.togglePlayback();
    return true;
}

export function stepActiveVideoFrame(delta) {
    const ctx = _vvResolveShortcutInstance();
    if (!ctx || !ctx.engine) return false;
    ctx.engine.stepFrame(delta < 0 ? -1 : 1);
    return true;
}

function _vvOpenInspectorAndPlay(pane, entry) {
    const target = buildVideoTarget(pane, entry);
    if (!target) return false;
    const key = _vvTargetKey(target);

    const existingPip = findPipByTarget(pane.location, entry, 'video');
    if (existingPip) {
        openPipWindow({ pane, entry, forcedViewerId: 'video' });
        const pipCtx = _vvFindLiveInstanceByTargetKey(key, 'pip');
        if (pipCtx && pipCtx.engine && !pipCtx.engine.disposed) {
            pipCtx.engine.playFromStart();
        } else {
            _vvPendingAutoplayTargetKey = key;
        }
        return true;
    }

    const drawer = document.getElementById('inspectorDrawer');
    if ((drawer && drawer.classList.contains('collapsed')) || getDrawerMode() === 'tasks') {
        _vvPendingAutoplayTargetKey = key;
        toggleInspectorDrawer(true);
        const restored = _vvGetDockedInstance();
        if (restored && restored.engine && !restored.engine.disposed && restored.targetKey === key) {
            _vvPendingAutoplayTargetKey = null;
            restored.engine.playFromStart();
        }
        return true;
    }

    const docked = _vvGetDockedInstance();
    if (docked && docked.engine && !docked.engine.disposed && docked.targetKey === key) {
        docked.engine.playFromStart();
        return true;
    }

    _vvPendingAutoplayTargetKey = key;
    renderInspectorSlot(pane, true);
    return true;
}

/* ==========================================================================
   BACKGROUND VIDEO CONVERSION ENQUEUE (UNIFIED TASK QUEUE)
   ========================================================================== */

async function _vvProbeHtml5VideoMetadata(target, timeoutMs = 2500) {
    if (!target) return null;
    let sessionId = null;
    let videoEl = null;
    try {
        const session = await api.openVideoSession({ target, includeSubtitles: false });
        sessionId = session && session.sessionId ? session.sessionId : null;
        const streamUrl = session && session.streamUrl ? session.streamUrl : null;
        if (!streamUrl) return null;

        videoEl = document.createElement('video');
        videoEl.crossOrigin = 'anonymous';
        videoEl.muted = true;
        videoEl.playsInline = true;
        videoEl.preload = 'metadata';

        const meta = await new Promise((resolve) => {
            let done = false;
            const finish = (val) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                videoEl.onloadedmetadata = null;
                videoEl.onerror = null;
                resolve(val);
            };
            const timer = setTimeout(() => finish(null), timeoutMs);
            videoEl.onloadedmetadata = () => {
                const w = Number(videoEl.videoWidth) || 0;
                const h = Number(videoEl.videoHeight) || 0;
                const dur = Number.isFinite(videoEl.duration) && videoEl.duration > 0
                    ? Math.round(videoEl.duration * 1000)
                    : 0;
                finish({ width: w, height: h, durationMs: dur });
            };
            videoEl.onerror = () => finish(null);
            videoEl.src = streamUrl;
        });
        return meta;
    } catch (_) {
        return null;
    } finally {
        if (videoEl) {
            try {
                videoEl.pause();
                videoEl.removeAttribute('src');
                videoEl.load();
            } catch (_) {}
        }
        if (sessionId) {
            api.closeVideoSession({ sessionId }).catch(() => {});
        }
    }
}

export async function openConvertVideoAction(pane, entries, preloadedVideoInfo = null) {
    if (!pane || !pane.location || !Array.isArray(entries) || entries.length === 0) return null;

    const videoEntries = entries.filter((e) => isVideoEntry(e, pane));
    if (videoEntries.length === 0) {
        return null;
    }

    const sourceTargets = videoEntries.map((e) => buildVideoTarget(pane, e)).filter(Boolean);

    let videoInfo = preloadedVideoInfo ? { ...preloadedVideoInfo } : null;
    if (videoEntries.length === 1) {
        const singleTarget = sourceTargets[0] || null;
        const singleKey = _vvTargetKey(singleTarget);
        if (!videoInfo) {
            const liveMatch = _vvFindLiveInstanceByTargetKey(singleKey);
            if (liveMatch && liveMatch.engine && !liveMatch.engine.disposed) {
                const liveInfo = liveMatch.engine.getVideoInfo();
                if (liveInfo) videoInfo = { ...liveInfo };
                if (liveMatch.engine.isHtml5 && liveMatch.engine.mediaEl) {
                    const vEl = liveMatch.engine.mediaEl;
                    if (!(videoInfo && videoInfo.width > 0) && vEl.videoWidth > 0) {
                        videoInfo = { ...(videoInfo || {}), width: vEl.videoWidth, height: vEl.videoHeight };
                    }
                    if (!(videoInfo && videoInfo.durationMs > 0) && Number.isFinite(vEl.duration) && vEl.duration > 0) {
                        videoInfo = { ...(videoInfo || {}), durationMs: Math.round(vEl.duration * 1000) };
                    }
                }
            }
            if (!videoInfo && singleTarget) {
                try {
                    videoInfo = await api.inspectVideo({ target: singleTarget });
                } catch (_) {}
            }
        }
        const ext = _vvExtractExtNoDot(videoEntries[0].name);
        const ft = String(videoEntries[0].fileType || '').toUpperCase();
        const isHtml5Single = (videoInfo && typeof videoInfo.isNativeHtml5 === 'boolean')
            ? videoInfo.isNativeHtml5
            : (_VV_HTML5_EXTS.has(ext) || ft === 'MP4' || ft === 'WEBM' || ft === 'MKV');
        if (isHtml5Single && singleTarget && (!(videoInfo && videoInfo.width > 0 && videoInfo.height > 0 && videoInfo.durationMs > 0))) {
            const probed = await _vvProbeHtml5VideoMetadata(singleTarget);
            if (probed) {
                videoInfo = {
                    ...(videoInfo || { format: ft || ext.toUpperCase(), isNativeHtml5: true }),
                    width: (videoInfo && videoInfo.width > 0) ? videoInfo.width : probed.width,
                    height: (videoInfo && videoInfo.height > 0) ? videoInfo.height : probed.height,
                    durationMs: (videoInfo && videoInfo.durationMs > 0) ? videoInfo.durationMs : probed.durationMs,
                    isNativeHtml5: true
                };
            }
        }
    }

    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showConvertVideoDialog({
        sourceNames: videoEntries.map((e) => String(e.name || '')),
        sourceTargets,
        videoInfo,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner ? cloneLocation(partner.location) : null
    });
    if (!dlgRes || !dlgRes.destLocation) return null;

    const destLocation = dlgRes.destLocation;
    const expectedDestGeneration = locationsEqual(destLocation, pane.location) && isMixLocation(pane.location)
        ? (typeof pane.generation === 'number'
            ? pane.generation
            : (typeof pane.mixGeneration === 'number' ? pane.mixGeneration : null))
        : null;

    const options = {
        outputFormat: dlgRes.outputFormat,
        rateControl: dlgRes.rateControl,
        targetFps: dlgRes.targetFps,
        targetWidth: dlgRes.targetWidth,
        targetHeight: dlgRes.targetHeight,
        audioTrackIndex: dlgRes.audioTrackIndex,
        audioVolumePercent: dlgRes.audioVolumePercent,
        stripAudio: !!dlgRes.stripAudio,
        vqaAudioCompressed: dlgRes.vqaAudioCompressed !== false
    };

    const rustItems = [];
    const html5Items = [];
    for (let i = 0; i < videoEntries.length; i++) {
        const ent = videoEntries[i];
        const target = buildVideoTarget(pane, ent);
        if (!target) continue;
        const ext = _vvExtractExtNoDot(ent.name);
        const ft = String(ent.fileType || '').toUpperCase();
        const isHtml5Item = (videoEntries.length === 1 && videoInfo && typeof videoInfo.isNativeHtml5 === 'boolean')
            ? videoInfo.isNativeHtml5
            : (_VV_HTML5_EXTS.has(ext) || ft === 'MP4' || ft === 'WEBM' || ft === 'MKV');
        if (isHtml5Item) {
            html5Items.push({ entry: ent, target });
        } else {
            rustItems.push({ entry: ent, target });
        }
    }

    const totalFiles = rustItems.length + html5Items.length;
    if (totalFiles === 0) return null;

    const totalSourceBytes = videoEntries.reduce(
        (acc, e) => acc + (Number.isFinite(Number(e && e.size)) && Number(e.size) > 0 ? Number(e.size) : 0),
        0
    ) || (videoEntries.length === 1 && videoInfo && Number(videoInfo.fileSize) > 0 ? Number(videoInfo.fileSize) : 0);

    const taskId = enqueueVideoConversionTask({
        rustItems,
        html5Items,
        sourceNames: videoEntries.map((e) => String(e.name || '')),
        sourceBytes: totalSourceBytes,
        sourceInfo: videoEntries.length === 1 ? videoInfo : null,
        options,
        destLocation,
        overwrite: !!dlgRes.overwrite,
        expectedDestGeneration,
        sourcePaneId: pane.id
    });

    return taskId ? { status: 'queued', taskId } : null;
}

/* ==========================================================================
   PLUGGABLE VIEWER REGISTRY REGISTRATION ('video', priority 17)
   ========================================================================== */

let _vvPauseDockedListenerBound = false;

export function registerVideoViewers() {
    if (!_vvPauseDockedListenerBound) {
        _vvPauseDockedListenerBound = true;
        window.addEventListener('ame:pip-pause-docked', () => {
            for (const ctx of _vvLiveInstances) {
                if (ctx.disposed || ctx.mode === 'pip') continue;
                ctx.cancelAutoplay = true;
                if (ctx.engine && !ctx.engine.disposed && typeof ctx.engine.pausePlayback === 'function') {
                    try { ctx.engine.pausePlayback(); } catch (_) {}
                }
            }
        });
    }
    registerViewer({
        id: 'video',
        priority: 17,
        labelKey: 'viewer_label_video',
        inspectAsSelectable: true,
        includesFileMeta: true,
        canHandle(entry, pane) {
            return !entry.isDir && !(pane && isBagLocation(pane.location)) && isVideoEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = null) {
            _vvRenderVideoViewer(pane, entry, mountEl, opts);
            return () => cleanupVideoInspector(mountEl);
        },
        cleanup: cleanupVideoInspector,
        getRowIconKey() {
            return 'video';
        },
        onDoubleClick(pane, entry) {
            return _vvOpenInspectorAndPlay(pane, entry);
        },
        getContextMenuItems(pane, selectedEntries) {
            if (!Array.isArray(selectedEntries) || selectedEntries.length === 0) return [];
            const videoSelected = selectedEntries.filter((e) => isVideoEntry(e, pane));
            if (videoSelected.length === 0) return [];

            const children = [];
            if (selectedEntries.length === 1 && videoSelected.length === 1) {
                children.push({
                    label: t('vv_ctx_play_inspector'),
                    icon: 'play',
                    shortcut: t('pane_shortcut_enter'),
                    onClick: () => _vvOpenInspectorAndPlay(pane, videoSelected[0])
                });
                children.push({ type: 'separator' });
                children.push({
                    label: t('vv_ctx_convert'),
                    icon: 'download',
                    onClick: () => openConvertVideoAction(pane, videoSelected)
                });
            } else {
                children.push({
                    label: t('vv_ctx_convert_many', { count: videoSelected.length }),
                    icon: 'download',
                    onClick: () => openConvertVideoAction(pane, videoSelected)
                });
            }

            return [
                {
                    label: t('vv_ctx_video_menu'),
                    icon: 'video',
                    children
                }
            ];
        }
    });
}
