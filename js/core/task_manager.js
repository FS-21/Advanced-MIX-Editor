/**
 * Advanced MIX Editor — Unified Background Task Queue Manager
 * Sequential FIFO execution for Video Conversions (Rust-native & HTML5-staged),
 * HD Map Image Exports, and [PreviewPack] Injections, with shared renderer for
 * the right Tasks drawer and dedicated floating Tasks PiP window, plus
 * close-confirmation abort guard.
 */

import { ICONS, VIDEO_OUTPUT_FORMATS } from './constants.js';
import {
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    formatBytes
} from './state.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import { api, formatBridgeError, listenEvent, listenWindowEvent } from './native_bridge.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    registerTasksRenderer,
    registerTasksPipStateProvider,
    getDrawerMode,
    isRightDrawerOpen,
    setDrawerMode,
    syncDrawerChrome
} from './ui.js';
import {
    _dlgMountDialog,
    _dlgRunModal,
    _dlgDescribeLocation
} from '../dialogs/dialog_base.js';
import {
    registerTasksPipHostMount,
    openTasksPipWindow,
    findTasksPipWindow,
    focusPipWindow,
    dockPipWindow
} from '../viewers/pip_manager.js';

const _TM_MAX_FINISHED = 40;
const _TM_BROADCAST_THROTTLE_MS = 120;

let _tmSeq = 0;
let _tmInitialized = false;
let _tmProgressListenersBound = false;
let _tmRunningTaskId = null;
let _tmAudioCtx = null;
let _tmActiveCountSent = -1;
let _tmBroadcastTimer = null;
let _tmLastBroadcastMs = 0;
let _tmElapsedTimer = null;
let _tmAbortDialogOpen = false;
let _tmPipHostMounted = false;

const _tmTasks = [];
const _tmRuntime = new Map();
const _tmContainerExpanded = new WeakMap();
const _tmContainerStructSig = new WeakMap();

const _tmHooks = {
    onReloadMatchingPanes: null,
    onNavigateToDest: null,
    onHandleSwapLocked: null,
    onResolveDestGeneration: null
};

/* ==========================================================================
   FORMATTING & LABEL HELPERS
   ========================================================================== */

function _tmFormatDuration(ms) {
    const safe = Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : 0;
    if (safe < 60) return `${safe}s`;
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${String(remMins).padStart(2, '0')}m`;
}

function _tmFormatEta(secs) {
    if (!Number.isFinite(secs) || secs < 0) return t('vjob_eta_calc');
    const rounded = Math.ceil(secs);
    if (rounded < 60) return t('vjob_eta', { eta: `${rounded}s` });
    const mins = Math.floor(rounded / 60);
    const rem = rounded % 60;
    if (mins < 60) {
        return t('vjob_eta', { eta: `${mins}m ${String(rem).padStart(2, '0')}s` });
    }
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return t('vjob_eta', { eta: `${hrs}h ${String(remMins).padStart(2, '0')}m` });
}

function _tmPhaseLabel(kind, phase) {
    const p = String(phase || '').toLowerCase();
    if (p === 'vfs') return t('tasks_phase_vfs');
    if (p === 'terrain') return t('tasks_phase_terrain');
    if (p === 'objects') return t('tasks_phase_objects');
    if (p === 'encoding') {
        return kind === 'video' ? t('vjob_phase_encoding') : t('tasks_phase_encoding');
    }
    if (p === 'writing') {
        return kind === 'video' ? t('vjob_phase_writing') : t('tasks_phase_writing');
    }
    if (p === 'decoding') return t('vjob_phase_decoding');
    if (p === 'staging') return t('vjob_phase_staging');
    return t('vjob_phase_preparing');
}

function _tmKindIcon(kind) {
    if (kind === 'video') return ICONS.video;
    if (kind === 'map-inject') return ICONS.sparkles;
    return ICONS.image;
}

function _tmKindLabel(kind) {
    if (kind === 'video') return t('tasks_kind_video');
    if (kind === 'map-inject') return t('tasks_kind_map_inject');
    return t('tasks_kind_map_export');
}

function _tmStatusLabel(status) {
    if (status === 'running') return t('tasks_status_running');
    if (status === 'cancelling') return t('tasks_status_cancelling');
    if (status === 'done') return t('tasks_status_done');
    if (status === 'cancelled') return t('tasks_status_cancelled');
    if (status === 'error') return t('tasks_status_error');
    return t('tasks_status_queued');
}

function _tmDescribeVideoFormat(outputFormat) {
    const found = VIDEO_OUTPUT_FORMATS.find((f) => f.id === outputFormat);
    if (found) {
        return found.labelKey ? t(found.labelKey) : found.label;
    }
    return String(outputFormat || 'Video');
}

function _tmBuildVideoSettingsSummary(options, overwrite, sourceInfo = null, isHtml5 = false) {
    if (!options || typeof options !== 'object') return '';
    const parts = [];
    const fmt = String(options.outputFormat || '');
    if (fmt !== 'pngSequence' && options.rateControl && typeof options.rateControl === 'object') {
        if (options.rateControl.mode === 'quality' && Number.isFinite(Number(options.rateControl.quality))) {
            const q = Math.round(Number(options.rateControl.quality));
            const presetKey = q === 30
                ? 'dlg_vid_preset_low'
                : (q === 60
                    ? 'dlg_vid_preset_medium'
                    : (q === 82
                        ? 'dlg_vid_preset_high'
                        : (q === 96 ? 'dlg_vid_preset_max' : null)));
            parts.push(
                presetKey
                    ? t('tasks_param_quality_preset', { quality: q, preset: t(presetKey) })
                    : t('tasks_param_quality', { quality: q })
            );
        } else if (options.rateControl.mode === 'targetSize') {
            const maxB = Number(options.rateControl.maxBytes) || (Number(options.rateControl.targetKb) * 1024) || 0;
            if (maxB > 0) {
                parts.push(t('tasks_param_max_size', { size: formatBytes(maxB, 'auto') }));
            }
        }
    }

    const reqW = Number(options.targetWidth) || 0;
    const reqH = Number(options.targetHeight) || 0;
    const srcW = sourceInfo && Number(sourceInfo.width) > 0 ? Math.round(Number(sourceInfo.width)) : 0;
    const srcH = sourceInfo && Number(sourceInfo.height) > 0 ? Math.round(Number(sourceInfo.height)) : 0;
    if (reqW > 0 && reqH > 0) {
        parts.push(`${reqW}×${reqH}`);
    } else if (reqW > 0) {
        parts.push(`${reqW}px W`);
    } else if (reqH > 0) {
        parts.push(`${reqH}px H`);
    } else if (srcW > 0 && srcH > 0) {
        parts.push(`${srcW}×${srcH} (${t('tasks_param_res_orig')})`);
    } else {
        parts.push(t('tasks_param_res_orig'));
    }

    const reqFps = Number(options.targetFps) || 0;
    const srcFps = sourceInfo && Number(sourceInfo.fps) > 0 ? Number(sourceInfo.fps) : 0;
    const effFps = reqFps > 0 ? reqFps : (isHtml5 ? 15 : srcFps);
    if (effFps > 0) {
        parts.push(`${Number(effFps.toFixed(2))} FPS`);
    }

    if (options.stripAudio) {
        parts.push(t('tasks_param_audio_muted'));
    } else {
        if (fmt === 'vqaHiColor' || fmt === 'vqa8Bit') {
            parts.push(options.vqaAudioCompressed !== false ? t('tasks_param_audio_vqa_adpcm') : t('tasks_param_audio_pcm'));
        }
        const vol = Number(options.audioVolumePercent);
        if (Number.isFinite(vol) && vol !== 100) {
            parts.push(`${Math.round(vol)}%`);
        }
        if (Number(options.audioTrackIndex) > 0) {
            parts.push(`Track ${Number(options.audioTrackIndex) + 1}`);
        }
    }
    if (overwrite) {
        parts.push(t('dlg_vid_overwrite'));
    }
    return parts.join(' · ');
}

function _tmBuildMapResolutionLabel(request) {
    if (!request || typeof request !== 'object') return '';
    const mw = Number(request.maxWidth) || 0;
    const mh = Number(request.maxHeight) || 0;
    const md = Number(request.maxDimension) || 0;
    if (mw > 0 && mh > 0) return `${mw}×${mh}`;
    if (mw > 0) return `${mw} px`;
    if (mh > 0) return `${mh} px`;
    if (md > 0) return `${md} px`;
    return t('mapd_res_native');
}

function _tmBuildMapSettingsSummary(request, { format = null, jpgQuality = null, overwrite = false } = {}) {
    if (!request || typeof request !== 'object') return '';
    const parts = [];
    if (request.mode) {
        parts.push(request.mode === 'embedded' ? t('mapd_mode_embedded') : t('mapd_mode_terrain'));
    }
    if (request.cropMode) {
        parts.push(request.cropMode === 'full' ? t('mapd_crop_full') : t('mapd_crop_local'));
    }
    const resLabel = _tmBuildMapResolutionLabel(request);
    if (resLabel) parts.push(resLabel);
    if (format === 'jpg' && Number(jpgQuality) > 0) {
        parts.push(`JPG ${Math.round(Number(jpgQuality))}%`);
    }
    if (request.showObjects) parts.push(t('mapd_opt_objects'));
    if (request.showShadows) parts.push(t('mapd_opt_shadows'));
    if (request.showAlphaLights) parts.push(t('mapd_opt_alpha_lights'));
    if (overwrite) parts.push(t('dlg_vid_overwrite'));
    return parts.join(' · ');
}

function _tmIsTerminalStatus(status) {
    return status === 'done' || status === 'cancelled' || status === 'error';
}

function _tmIsActiveStatus(status) {
    return status === 'queued' || status === 'running' || status === 'cancelling';
}

/* ==========================================================================
   WEBAUDIO WAV ENCODING & CHUNKED STREAM FETCH FOR HTML5 STAGING
   ========================================================================== */

function _tmEnsureAudioContext() {
    if (!_tmAudioCtx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) {
            throw new Error(t('vv_playback_error'));
        }
        _tmAudioCtx = new Ctor();
    }
    return _tmAudioCtx;
}

function _tmEncodeAudioBufferToWav(audioBuffer) {
    if (!audioBuffer) return null;
    const numChannels = Math.min(2, Math.max(1, audioBuffer.numberOfChannels || 1));
    const sampleRate = Math.round(audioBuffer.sampleRate || 22050);
    const numFrames = audioBuffer.length || 0;
    if (numFrames === 0) return null;

    const bytesPerSample = 2;
    const blockAlign = numChannels * bytesPerSample;
    const dataSize = numFrames * blockAlign;
    const out = new ArrayBuffer(44 + dataSize);
    const dv = new DataView(out);

    const writeStr = (off, s) => {
        for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, numChannels, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * blockAlign, true);
    dv.setUint16(32, blockAlign, true);
    dv.setUint16(34, 16, true);
    writeStr(36, 'data');
    dv.setUint32(40, dataSize, true);

    const chData = [];
    for (let c = 0; c < numChannels; c++) {
        chData.push(audioBuffer.getChannelData(c));
    }

    let pos = 44;
    for (let i = 0; i < numFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
            const s = Math.max(-1, Math.min(1, chData[c][i] || 0));
            const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
            dv.setInt16(pos, Math.max(-32768, Math.min(32767, v)), true);
            pos += 2;
        }
    }
    return new Uint8Array(out);
}

async function _tmFetchFullStreamBytes(streamUrl, isCancelledFn, maxBytes = 256 * 1024 * 1024) {
    const CHUNK_SIZE = 4 * 1024 * 1024;
    if (isCancelledFn()) return null;

    const firstResp = await fetch(streamUrl, {
        headers: { Range: `bytes=0-${CHUNK_SIZE - 1}` }
    });
    if (firstResp.status === 200) {
        const ab = await firstResp.arrayBuffer();
        return ab.byteLength <= maxBytes ? ab : null;
    }
    if (firstResp.status !== 206) {
        return null;
    }

    const cr = firstResp.headers.get('Content-Range') || '';
    const match = cr.match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
    const firstChunk = new Uint8Array(await firstResp.arrayBuffer());
    if (!match) {
        return firstChunk.byteLength > 0 && firstChunk.byteLength <= maxBytes ? firstChunk.buffer : null;
    }

    const total = Number(match[3]);
    if (!Number.isFinite(total) || total <= 0 || total > maxBytes) {
        return null;
    }
    if (firstChunk.byteLength >= total) {
        return firstChunk.slice(0, total).buffer;
    }

    const full = new Uint8Array(total);
    full.set(firstChunk, 0);
    let offset = firstChunk.byteLength;

    while (offset < total) {
        if (isCancelledFn()) return null;
        const end = Math.min(total - 1, offset + CHUNK_SIZE - 1);
        const resp = await fetch(streamUrl, {
            headers: { Range: `bytes=${offset}-${end}` }
        });
        if (!resp.ok && resp.status !== 206) {
            return null;
        }
        const chunk = new Uint8Array(await resp.arrayBuffer());
        if (chunk.byteLength === 0) {
            return null;
        }
        const copyLen = Math.min(chunk.byteLength, total - offset);
        full.set(chunk.subarray(0, copyLen), offset);
        offset += copyLen;
        await new Promise((r) => setTimeout(r, 0));
    }
    return full.buffer;
}

/* ==========================================================================
   SNAPSHOT, COUNTS, TOOLBAR BADGE & CROSS-WINDOW BROADCAST
   ========================================================================== */

export function getActiveTaskCount() {
    let count = 0;
    for (let i = 0; i < _tmTasks.length; i++) {
        if (_tmIsActiveStatus(_tmTasks[i].status)) count++;
    }
    return count;
}

export function hasActiveBackgroundTasks() {
    return getActiveTaskCount() > 0;
}

function _tmGetRunningTask() {
    if (!_tmRunningTaskId) return null;
    return _tmTasks.find((tk) => tk.id === _tmRunningTaskId) || null;
}

function _tmPruneFinishedTasks() {
    const finished = _tmTasks.filter((tk) => _tmIsTerminalStatus(tk.status));
    if (finished.length <= _TM_MAX_FINISHED) return;
    finished.sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));
    const excess = finished.length - _TM_MAX_FINISHED;
    for (let i = 0; i < excess; i++) {
        const dropId = finished[i].id;
        const idx = _tmTasks.findIndex((tk) => tk.id === dropId);
        if (idx >= 0) _tmTasks.splice(idx, 1);
        _tmRuntime.delete(dropId);
    }
}

function _tmFormatLiveSize(outputBytes, targetMaxBytes = 0) {
    const cur = Number.isFinite(Number(outputBytes)) && Number(outputBytes) > 0 ? Number(outputBytes) : 0;
    const cap = Number.isFinite(Number(targetMaxBytes)) && Number(targetMaxBytes) > 0 ? Number(targetMaxBytes) : 0;
    const curStr = cur > 0 ? formatBytes(cur, 'auto') : '—';
    if (cap > 0) {
        return `${curStr} / ${formatBytes(cap, 'auto')}`;
    }
    return curStr;
}

function _tmBuildSnapshot() {
    const now = Date.now();
    let runningCount = 0;
    let queuedCount = 0;
    let doneCount = 0;

    const ordered = _tmTasks.slice().sort((a, b) => {
        const rank = (tk) => {
            if (tk.status === 'running' || tk.status === 'cancelling') return 0;
            if (tk.status === 'queued') return 1;
            return 2;
        };
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        if (ra === 1) return a.seq - b.seq;
        if (ra === 2) return (b.finishedAt || b.createdAt) - (a.finishedAt || a.createdAt);
        return a.seq - b.seq;
    });

    const items = ordered.map((tk) => {
        if (tk.status === 'running' || tk.status === 'cancelling') runningCount++;
        else if (tk.status === 'queued') queuedCount++;
        else doneCount++;

        const elapsedMs = tk.startedAt
            ? Math.max(0, (tk.finishedAt || now) - tk.startedAt)
            : 0;

        return {
            id: tk.id,
            kind: tk.kind,
            status: tk.status,
            sourceLabel: tk.sourceLabel,
            targetLabel: tk.targetLabel,
            fileName: tk.fileName,
            fileIndex: tk.fileIndex,
            fileCount: tk.fileCount,
            frame: tk.frame,
            totalFrames: tk.totalFrames,
            phase: tk.phase,
            percent: tk.percent,
            etaSecs: tk.etaSecs,
            encodeFps: Number.isFinite(Number(tk.encodeFps)) && Number(tk.encodeFps) > 0 ? Number(tk.encodeFps) : null,
            outputBytes: Number.isFinite(Number(tk.outputBytes)) && Number(tk.outputBytes) > 0 ? Number(tk.outputBytes) : 0,
            targetMaxBytes: Number.isFinite(Number(tk.targetMaxBytes)) && Number(tk.targetMaxBytes) > 0 ? Number(tk.targetMaxBytes) : 0,
            previewDataUrl: (tk.status === 'running' || tk.status === 'cancelling') && tk.previewDataUrl ? tk.previewDataUrl : null,
            elapsedMs,
            canOpenDest: Boolean(tk.canOpenDest),
            details: { ...tk.details },
            createdNames: Array.isArray(tk.createdNames) ? tk.createdNames.slice(0, 24) : [],
            createdTotal: Array.isArray(tk.createdNames) ? tk.createdNames.length : 0,
            error: tk.error || null
        };
    });

    return {
        locale: getCurrentLanguage() || 'en',
        runningCount,
        queuedCount,
        doneCount,
        activeCount: runningCount + queuedCount,
        tasks: items
    };
}

function _tmSyncActiveCountToRust() {
    if (!_tmInitialized) return;
    const activeCount = getActiveTaskCount();
    if (activeCount === _tmActiveCountSent) return;
    _tmActiveCountSent = activeCount;
    api.setActiveTasksFlag({ activeCount }).catch(() => {});
}

function _tmSyncElapsedTimer() {
    const hasRunning = Boolean(_tmGetRunningTask());
    if (hasRunning && !_tmElapsedTimer) {
        _tmElapsedTimer = setInterval(() => {
            if (!_tmGetRunningTask()) {
                clearInterval(_tmElapsedTimer);
                _tmElapsedTimer = null;
                return;
            }
            _tmNotifyUiChange({ immediateBroadcast: false });
        }, 1000);
    } else if (!hasRunning && _tmElapsedTimer) {
        clearInterval(_tmElapsedTimer);
        _tmElapsedTimer = null;
    }
}

function _tmUpdateToolbarIndicator(snapshot) {
    const btn = document.getElementById('btnToolbarTasks');
    const badge = document.getElementById('tasksToolbarBadge');
    const progWrap = document.getElementById('tasksToolbarProgress');
    const progFill = document.getElementById('tasksToolbarProgressFill');
    if (!btn) return;

    const activeCount = snapshot ? snapshot.activeCount : getActiveTaskCount();
    const runningTask = snapshot && Array.isArray(snapshot.tasks)
        ? snapshot.tasks.find((tk) => tk.status === 'running' || tk.status === 'cancelling')
        : _tmGetRunningTask();

    if (activeCount > 0) {
        btn.classList.add('has-active');
        if (badge) {
            badge.hidden = false;
            badge.textContent = String(activeCount);
        }
        if (runningTask) {
            const pct = Math.max(0, Math.min(100, Math.round(Number(runningTask.percent) || 0)));
            if (progWrap) progWrap.hidden = false;
            if (progFill) progFill.style.width = `${pct}%`;
            const tip = `${t('tt_toggle_tasks')}\n${t('tasks_toolbar_active', { count: activeCount })} · ${t('tasks_toolbar_running_pct', { percent: pct })}`;
            btn.setAttribute('data-tooltip', tip);
        } else {
            if (progWrap) progWrap.hidden = true;
            if (progFill) progFill.style.width = '0%';
            const tip = `${t('tt_toggle_tasks')}\n${t('tasks_toolbar_active', { count: activeCount })}`;
            btn.setAttribute('data-tooltip', tip);
        }
    } else {
        btn.classList.remove('has-active');
        if (badge) {
            badge.hidden = true;
            badge.textContent = '';
        }
        if (progWrap) progWrap.hidden = true;
        if (progFill) progFill.style.width = '0%';
        btn.setAttribute('data-tooltip', t('tt_toggle_tasks'));
    }
}

function _tmBroadcastSnapshot(snapshot, immediate = false) {
    const hasPip = Boolean(findTasksPipWindow());
    if (!hasPip && !immediate) return;

    const sendNow = (snap) => {
        _tmLastBroadcastMs = Date.now();
        api.broadcastTasksSnapshot(snap).catch(() => {});
    };

    if (immediate) {
        if (_tmBroadcastTimer) {
            clearTimeout(_tmBroadcastTimer);
            _tmBroadcastTimer = null;
        }
        sendNow(snapshot);
        return;
    }

    const elapsed = Date.now() - _tmLastBroadcastMs;
    if (elapsed >= _TM_BROADCAST_THROTTLE_MS) {
        if (_tmBroadcastTimer) {
            clearTimeout(_tmBroadcastTimer);
            _tmBroadcastTimer = null;
        }
        sendNow(snapshot);
    } else if (!_tmBroadcastTimer) {
        _tmBroadcastTimer = setTimeout(() => {
            _tmBroadcastTimer = null;
            if (!findTasksPipWindow()) return;
            sendNow(_tmBuildSnapshot());
        }, _TM_BROADCAST_THROTTLE_MS - elapsed);
    }
}

function _tmRenderMainTasksBody(containerEl, snapshot) {
    if (!containerEl) return;
    const tasksPip = findTasksPipWindow();
    if (tasksPip) {
        _tmRenderDockedInPipCard(containerEl, tasksPip, snapshot);
        return;
    }
    renderTasksPanelUi(containerEl, snapshot, {
        isPip: false,
        onAction: _tmHandleTaskAction
    });
}

function _tmNotifyUiChange({ immediateBroadcast = false } = {}) {
    const snapshot = _tmBuildSnapshot();
    _tmSyncActiveCountToRust();
    _tmSyncElapsedTimer();
    _tmUpdateToolbarIndicator(snapshot);

    if (isRightDrawerOpen() && getDrawerMode() === 'tasks') {
        const tasksBody = document.getElementById('tasksBody');
        if (tasksBody) {
            _tmRenderMainTasksBody(tasksBody, snapshot);
        }
        syncDrawerChrome();
    }

    _tmBroadcastSnapshot(snapshot, immediateBroadcast);
}

export function refreshTasksUi({ broadcast = true } = {}) {
    _tmNotifyUiChange({ immediateBroadcast: Boolean(broadcast) });
}

/* ==========================================================================
   SHARED PURE TASK QUEUE RENDERER (MAIN DRAWER & FLOATING PiP WINDOW)
   ========================================================================== */

function _tmBuildCardMetaStrings(task) {
    const phaseText = _tmPhaseLabel(task.kind, task.phase);
    const metaParts = [];
    if (task.status === 'running' || task.status === 'cancelling') {
        metaParts.push(phaseText);
        if (task.fileCount > 1) {
            const cur = Math.min(task.fileCount, Math.max(1, Number(task.fileIndex || 0) + 1));
            metaParts.push(`${cur}/${task.fileCount}`);
        }
        if (Number(task.totalFrames) > 0) {
            const curFrame = Math.min(task.totalFrames, Math.max(0, Number(task.frame) || 0));
            metaParts.push(t('vjob_frame_progress', { frame: curFrame, total: task.totalFrames }));
        }
    } else if (task.status === 'queued') {
        metaParts.push(t('tasks_status_queued'));
    } else if (task.status === 'done') {
        metaParts.push(t('tasks_status_done'));
    } else if (task.status === 'cancelled') {
        metaParts.push(t('tasks_status_cancelled'));
    } else if (task.status === 'error') {
        metaParts.push(t('tasks_status_error'));
    }

    let timingText = '';
    if (task.status === 'running' || task.status === 'cancelling') {
        let etaVal = (task.etaSecs !== null && task.etaSecs !== undefined) ? Number(task.etaSecs) : NaN;
        if (
            (!Number.isFinite(etaVal) || etaVal < 0)
            && Number(task.encodeFps) >= 0.05
            && Number(task.totalFrames) > Number(task.frame)
        ) {
            etaVal = (Number(task.totalFrames) - Number(task.frame)) / Number(task.encodeFps);
        }
        const etaStr = _tmFormatEta(etaVal);
        const elapStr = task.elapsedMs > 0 ? _tmFormatDuration(task.elapsedMs) : '';
        timingText = elapStr ? `${etaStr} · ${elapStr}` : etaStr;
    } else if (task.elapsedMs > 0) {
        timingText = _tmFormatDuration(task.elapsedMs);
    }

    return {
        phaseMeta: metaParts.join(' · '),
        timingText
    };
}

function _tmRenderTaskCardHtml(task, isDetailsOpen) {
    const pct = task.status === 'done'
        ? 100
        : Math.max(0, Math.min(100, Math.round(Number(task.percent) || 0)));
    const { phaseMeta, timingText } = _tmBuildCardMetaStrings(task);
    const kindCls = task.kind === 'video'
        ? 'kind-video'
        : (task.kind === 'map-inject' ? 'kind-map-inject' : 'kind-map-export');
    const statusDot = task.status === 'running' ? '<span class="task-status-dot"></span>' : '';

    const subfileHtml = (task.fileCount > 1 && task.fileName && (task.status === 'running' || task.status === 'cancelling'))
        ? `<div class="task-subfile" data-task-subfile data-tooltip="${escapeHtml(task.fileName)}">${escapeHtml(task.fileName)}</div>`
        : '';

    const isRunningVideo = task.kind === 'video' && (task.status === 'running' || task.status === 'cancelling');
    const fpsText = (Number.isFinite(Number(task.encodeFps)) && Number(task.encodeFps) > 0)
        ? t('tasks_live_fps_val', { fps: Number(task.encodeFps).toFixed(1) })
        : '—';
    const liveSizeText = _tmFormatLiveSize(task.outputBytes, task.targetMaxBytes);
    const sizeOverCap = Number(task.targetMaxBytes) > 0 && Number(task.outputBytes) > Number(task.targetMaxBytes) * 1.02;
    const hasThumb = Boolean(task.previewDataUrl);
    const livePreviewHtml = isRunningVideo ? `
        <div class="task-live-strip" data-task-live-strip>
            <div class="task-live-thumb-box">
                <img class="task-live-thumb" data-task-thumb src="${hasThumb ? escapeHtml(task.previewDataUrl) : ''}" alt=""${hasThumb ? '' : ' hidden'}>
                <span class="task-live-thumb-ph" data-task-thumb-ph${hasThumb ? ' hidden' : ''}>${ICONS.video}</span>
            </div>
            <div class="task-live-metrics">
                <div class="task-live-metric">
                    <span class="task-live-metric-label">${escapeHtml(t('tasks_live_speed'))}</span>
                    <span class="task-live-metric-val is-accent" data-task-fps>${escapeHtml(fpsText)}</span>
                </div>
                <div class="task-live-metric">
                    <span class="task-live-metric-label">${escapeHtml(t('tasks_live_size'))}</span>
                    <span class="task-live-metric-val${sizeOverCap ? ' is-warn' : ''}" data-task-size>${escapeHtml(liveSizeText)}</span>
                </div>
            </div>
        </div>
    ` : '';

    const errorBannerHtml = (task.status === 'error' && task.error)
        ? `<div class="task-error-banner">${escapeHtml(task.error)}</div>`
        : '';

    const actionButtons = [];
    if (task.status === 'running' || task.status === 'cancelling') {
        actionButtons.push(
            `<button type="button" class="task-btn is-danger" data-task-act="cancel" data-task-id="${escapeHtml(task.id)}" ${task.status === 'cancelling' ? 'disabled' : ''}>${escapeHtml(task.status === 'cancelling' ? t('tasks_status_cancelling') : t('tasks_btn_cancel'))}</button>`
        );
    } else if (task.status === 'queued') {
        actionButtons.push(
            `<button type="button" class="task-btn is-danger" data-task-act="remove" data-task-id="${escapeHtml(task.id)}">${escapeHtml(t('tasks_btn_remove'))}</button>`
        );
    } else {
        if (task.status === 'done' && task.canOpenDest) {
            actionButtons.push(
                `<button type="button" class="task-btn is-accent" data-task-act="open-dest" data-task-id="${escapeHtml(task.id)}">${ICONS.locate}<span>${escapeHtml(t('tasks_btn_open_dest'))}</span></button>`
            );
        }
        actionButtons.push(
            `<button type="button" class="task-btn" data-task-act="dismiss" data-task-id="${escapeHtml(task.id)}">${escapeHtml(t('tasks_btn_dismiss'))}</button>`
        );
    }

    const det = task.details || {};
    const detailRows = [];
    if (det.source) detailRows.push([t('tasks_det_source'), det.source, false]);
    if (det.sourceSize) detailRows.push([t('tasks_det_source_size'), det.sourceSize, false]);
    if (det.dest) detailRows.push([t('tasks_det_dest'), det.dest, false]);
    if (det.output) detailRows.push([t('tasks_det_output'), det.output, false]);
    if (det.format) detailRows.push([t('tasks_det_format'), det.format, false]);
    if (det.decoder) detailRows.push([t('tasks_det_decoder'), det.decoder, false]);
    if (det.settings) detailRows.push([t('tasks_det_settings'), det.settings, false]);
    if (!isRunningVideo && Number(task.outputBytes) > 0) {
        detailRows.push([t('tasks_det_size'), _tmFormatLiveSize(task.outputBytes, task.targetMaxBytes), false]);
    }
    if (task.elapsedMs > 0) detailRows.push([t('tasks_det_elapsed'), _tmFormatDuration(task.elapsedMs), false]);
    if (Array.isArray(task.createdNames) && task.createdNames.length > 0) {
        const extra = task.createdTotal > task.createdNames.length
            ? ` (+${task.createdTotal - task.createdNames.length})`
            : '';
        detailRows.push([t('tasks_det_files'), `${task.createdNames.join(', ')}${extra}`, false]);
    }
    if (task.error) detailRows.push([t('tasks_det_error'), task.error, true]);

    const detailsGridHtml = detailRows.map(([k, v, isErr]) => `
        <span class="task-det-key">${escapeHtml(k)}</span>
        <span class="task-det-val${isErr ? ' is-error' : ''}"${k === t('tasks_det_elapsed') ? ' data-task-det-elapsed' : (k === t('tasks_det_size') ? ' data-task-det-size' : '')}>${escapeHtml(v)}</span>
    `).join('');

    return `
        <article class="task-card is-${escapeHtml(task.status)}" data-task-card="${escapeHtml(task.id)}">
            <div class="task-card-top">
                <span class="task-kind-badge ${kindCls}">${_tmKindIcon(task.kind)}<span>${escapeHtml(_tmKindLabel(task.kind))}</span></span>
                <span class="task-status-badge st-${escapeHtml(task.status)}">${statusDot}<span>${escapeHtml(_tmStatusLabel(task.status))}</span></span>
            </div>
            <div class="task-headline">
                <span class="task-headline-src">${escapeHtml(task.sourceLabel)}</span>
                <span class="task-headline-arrow" aria-hidden="true">→</span>
                <span class="task-headline-target">${escapeHtml(task.targetLabel)}</span>
            </div>
            ${subfileHtml}
            ${livePreviewHtml}
            <div class="task-progress-row">
                <div class="task-progress-bar">
                    <div class="task-progress-fill" data-task-fill style="width:${pct}%;"></div>
                </div>
                <span class="task-progress-pct" data-task-pct>${pct}%</span>
            </div>
            <div class="task-meta-row">
                <span class="task-meta-phase" data-task-phase>${escapeHtml(phaseMeta)}</span>
                <span class="task-meta-timing" data-task-timing>${escapeHtml(timingText)}</span>
            </div>
            ${errorBannerHtml}
            <div class="task-actions">
                ${actionButtons.join('')}
            </div>
            <details class="task-details" data-task-details="${escapeHtml(task.id)}"${isDetailsOpen ? ' open' : ''}>
                <summary class="task-details-summary">${escapeHtml(t('tasks_details_toggle'))}</summary>
                <div class="task-details-grid">${detailsGridHtml}</div>
            </details>
        </article>
    `;
}

function _tmComputeStructSignature(snapshot, isPip) {
    if (!snapshot || !Array.isArray(snapshot.tasks)) return 'empty';
    const parts = [
        isPip ? 'pip' : 'dock',
        snapshot.locale || '',
        snapshot.runningCount,
        snapshot.queuedCount,
        snapshot.doneCount
    ];
    for (let i = 0; i < snapshot.tasks.length; i++) {
        const tk = snapshot.tasks[i];
        const decSig = tk.details && tk.details.decoder ? tk.details.decoder : '';
        parts.push(
            `${tk.id}:${tk.status}:${tk.createdTotal}:${tk.error ? 1 : 0}:${tk.fileCount > 1 ? 1 : 0}:${decSig}`
        );
    }
    return parts.join('|');
}

function _tmPatchRunningCardsInPlace(containerEl, snapshot) {
    if (!containerEl || !snapshot || !Array.isArray(snapshot.tasks)) return false;
    for (let i = 0; i < snapshot.tasks.length; i++) {
        const tk = snapshot.tasks[i];
        if (tk.status !== 'running' && tk.status !== 'cancelling') continue;
        const card = containerEl.querySelector(`[data-task-card="${CSS.escape(tk.id)}"]`);
        if (!card) return false;
        const pct = Math.max(0, Math.min(100, Math.round(Number(tk.percent) || 0)));
        const fill = card.querySelector('[data-task-fill]');
        const pctEl = card.querySelector('[data-task-pct]');
        const phaseEl = card.querySelector('[data-task-phase]');
        const timingEl = card.querySelector('[data-task-timing]');
        const subEl = card.querySelector('[data-task-subfile]');
        const detElapsed = card.querySelector('[data-task-det-elapsed]');
        const detSize = card.querySelector('[data-task-det-size]');
        const fpsEl = card.querySelector('[data-task-fps]');
        const sizeEl = card.querySelector('[data-task-size]');
        const thumbImg = card.querySelector('[data-task-thumb]');
        const thumbPh = card.querySelector('[data-task-thumb-ph]');
        const { phaseMeta, timingText } = _tmBuildCardMetaStrings(tk);

        if (fill) fill.style.width = `${pct}%`;
        if (pctEl) pctEl.textContent = `${pct}%`;
        if (phaseEl) phaseEl.textContent = phaseMeta;
        if (timingEl) timingEl.textContent = timingText;
        if (subEl && tk.fileName) {
            subEl.textContent = tk.fileName;
            subEl.setAttribute('data-tooltip', tk.fileName);
        }
        if (fpsEl) {
            fpsEl.textContent = (Number.isFinite(Number(tk.encodeFps)) && Number(tk.encodeFps) > 0)
                ? t('tasks_live_fps_val', { fps: Number(tk.encodeFps).toFixed(1) })
                : '—';
        }
        if (sizeEl) {
            sizeEl.textContent = _tmFormatLiveSize(tk.outputBytes, tk.targetMaxBytes);
            sizeEl.classList.toggle(
                'is-warn',
                Number(tk.targetMaxBytes) > 0 && Number(tk.outputBytes) > Number(tk.targetMaxBytes) * 1.02
            );
        }
        if (thumbImg) {
            if (tk.previewDataUrl) {
                if (thumbImg.getAttribute('src') !== tk.previewDataUrl) {
                    thumbImg.setAttribute('src', tk.previewDataUrl);
                }
                thumbImg.hidden = false;
                if (thumbPh) thumbPh.hidden = true;
            } else {
                thumbImg.hidden = true;
                if (thumbPh) thumbPh.hidden = false;
            }
        }
        if (detSize) {
            detSize.textContent = _tmFormatLiveSize(tk.outputBytes, tk.targetMaxBytes);
        }
        if (detElapsed && tk.elapsedMs > 0) {
            detElapsed.textContent = _tmFormatDuration(tk.elapsedMs);
        }
    }
    return true;
}

export function renderTasksPanelUi(containerEl, snapshot, { onAction = null, isPip = false } = {}) {
    if (!containerEl) return;
    const snap = snapshot || {
        locale: getCurrentLanguage() || 'en',
        runningCount: 0,
        queuedCount: 0,
        doneCount: 0,
        activeCount: 0,
        tasks: []
    };

    let expandedSet = _tmContainerExpanded.get(containerEl);
    if (!expandedSet) {
        expandedSet = new Set();
        _tmContainerExpanded.set(containerEl, expandedSet);
    }

    const nextSig = _tmComputeStructSignature(snap, isPip);
    const prevSig = _tmContainerStructSig.get(containerEl);
    if (prevSig === nextSig && containerEl.querySelector('.tasks-panel-shell')) {
        if (_tmPatchRunningCardsInPlace(containerEl, snap)) {
            return;
        }
    }

    const prevShell = containerEl.querySelector('.tasks-panel-shell');
    const prevScrollTop = isPip && prevShell ? prevShell.scrollTop : containerEl.scrollTop;

    const liveIds = new Set(snap.tasks.map((tk) => tk.id));
    for (const id of Array.from(expandedSet)) {
        if (!liveIds.has(id)) expandedSet.delete(id);
    }

    const runZeroCls = snap.runningCount === 0 ? ' is-zero' : '';
    const qZeroCls = snap.queuedCount === 0 ? ' is-zero' : '';
    const doneZeroCls = snap.doneCount === 0 ? ' is-zero' : '';
    const canCancelAll = snap.activeCount > 0;
    const canClearDone = snap.doneCount > 0;

    const listHtml = snap.tasks.length === 0
        ? `
            <div class="tasks-empty">
                <div class="tasks-empty-icon">${ICONS.layers}</div>
                <div class="tasks-empty-title">${escapeHtml(t('tasks_empty_title'))}</div>
                <div class="tasks-empty-hint">${escapeHtml(t('tasks_empty_hint'))}</div>
            </div>
        `
        : `
            <div class="tasks-list">
                ${snap.tasks.map((tk) => _tmRenderTaskCardHtml(tk, expandedSet.has(tk.id))).join('')}
            </div>
        `;

    containerEl.innerHTML = `
        <div class="tasks-panel-shell${isPip ? ' is-pip' : ''}">
            <div class="tasks-summary-strip">
                <div class="tasks-summary-pills">
                    <span class="tasks-pill is-running${runZeroCls}"><span class="tasks-pill-dot"></span><span>${escapeHtml(t('tasks_summary_running', { count: snap.runningCount }))}</span></span>
                    <span class="tasks-pill is-queued${qZeroCls}"><span>${escapeHtml(t('tasks_summary_queued', { count: snap.queuedCount }))}</span></span>
                    <span class="tasks-pill is-done${doneZeroCls}"><span>${escapeHtml(t('tasks_summary_done', { count: snap.doneCount }))}</span></span>
                </div>
                <div class="tasks-summary-actions">
                    <button type="button" class="task-btn is-danger" data-task-act="cancel-all" data-tooltip="${escapeHtml(t('tt_tasks_cancel_all'))}" ${canCancelAll ? '' : 'disabled'}>${escapeHtml(t('tasks_btn_cancel_all'))}</button>
                    <button type="button" class="task-btn" data-task-act="clear-done" data-tooltip="${escapeHtml(t('tt_tasks_clear_done'))}" ${canClearDone ? '' : 'disabled'}>${escapeHtml(t('tasks_btn_clear_done'))}</button>
                </div>
            </div>
            ${listHtml}
        </div>
    `;

    _tmContainerStructSig.set(containerEl, nextSig);

    containerEl.querySelectorAll('details[data-task-details]').forEach((det) => {
        const id = det.getAttribute('data-task-details');
        if (!id) return;
        det.addEventListener('toggle', () => {
            if (det.open) expandedSet.add(id);
            else expandedSet.delete(id);
        });
    });

    containerEl.querySelectorAll('[data-task-act]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;
            const actType = btn.getAttribute('data-task-act');
            const taskId = btn.getAttribute('data-task-id') || null;
            if (typeof onAction === 'function') {
                onAction({ type: actType, taskId });
            }
        });
    });

    const newShell = containerEl.querySelector('.tasks-panel-shell');
    if (isPip && newShell) {
        newShell.scrollTop = prevScrollTop;
    } else {
        containerEl.scrollTop = prevScrollTop;
    }

    refreshTooltips(containerEl);
}

function _tmRenderDockedInPipCard(containerEl, pipRec, snapshot) {
    if (!containerEl) return;
    _tmContainerStructSig.delete(containerEl);
    const snap = snapshot || _tmBuildSnapshot();
    const runningTask = snap.tasks.find((tk) => tk.status === 'running' || tk.status === 'cancelling') || null;
    const isMin = Boolean(pipRec && pipRec.minimized);

    let liveMiniHtml = '';
    if (runningTask) {
        const pct = Math.max(0, Math.min(100, Math.round(Number(runningTask.percent) || 0)));
        liveMiniHtml = `
            <div class="tasks-pip-dock-status">
                <div class="task-headline">
                    <span class="task-headline-src">${escapeHtml(runningTask.sourceLabel)}</span>
                    <span class="task-headline-arrow">→</span>
                    <span class="task-headline-target">${escapeHtml(runningTask.targetLabel)}</span>
                </div>
                <div class="task-progress-row">
                    <div class="task-progress-bar">
                        <div class="task-progress-fill" style="width:${pct}%;"></div>
                    </div>
                    <span class="task-progress-pct">${pct}%</span>
                </div>
            </div>
        `;
    }

    containerEl.innerHTML = `
        <div class="tasks-pip-dock-card">
            <div class="tasks-pip-dock-icon">${ICONS.layers}</div>
            <div class="tasks-pip-dock-title">${escapeHtml(t('pip_dock_card_title'))}</div>
            <div class="tasks-pip-dock-notice">${escapeHtml(t('tasks_pip_docked_notice'))}</div>
            ${liveMiniHtml}
            <div class="tasks-pip-dock-actions">
                <button type="button" class="task-btn is-accent" data-tasks-pip-focus data-tooltip="${escapeHtml(t('tt_pip_dock_focus'))}">${escapeHtml(isMin ? t('pip_dock_btn_restore') : t('pip_dock_btn_focus'))}</button>
                <button type="button" class="task-btn" data-tasks-pip-dock data-tooltip="${escapeHtml(t('tt_pip_dock'))}">${escapeHtml(t('pip_dock_btn_return'))}</button>
            </div>
        </div>
    `;

    const focusBtn = containerEl.querySelector('[data-tasks-pip-focus]');
    if (focusBtn) {
        focusBtn.addEventListener('click', () => {
            _tmHandleTaskAction({ type: 'focus-pip' });
        });
    }
    const dockBtn = containerEl.querySelector('[data-tasks-pip-dock]');
    if (dockBtn) {
        dockBtn.addEventListener('click', () => {
            _tmHandleTaskAction({ type: 'dock-pip' });
        });
    }
    refreshTooltips(containerEl);
}

/* ==========================================================================
   TASK ACTIONS (LOCAL & FROM PiP WINDOW)
   ========================================================================== */

function _tmCancelTaskById(taskId) {
    const task = _tmTasks.find((tk) => tk.id === taskId);
    if (!task) return;
    if (task.status === 'queued') {
        _tmRemoveTaskById(taskId);
        return;
    }
    if (task.status !== 'running') return;
    task.status = 'cancelling';
    const rt = _tmRuntime.get(taskId);
    if (rt) {
        rt.localCancelFlag = true;
        if (rt.backendJobId) {
            if (task.kind === 'video') {
                api.cancelVideoJob({ jobId: rt.backendJobId }).catch(() => {});
            } else {
                api.cancelMapJob({ jobId: rt.backendJobId }).catch(() => {});
            }
        }
    }
    _tmNotifyUiChange({ immediateBroadcast: true });
}

function _tmRemoveTaskById(taskId) {
    const idx = _tmTasks.findIndex((tk) => tk.id === taskId);
    if (idx < 0) return;
    const task = _tmTasks[idx];
    if (task.status === 'running' || task.status === 'cancelling') return;
    _tmTasks.splice(idx, 1);
    _tmRuntime.delete(taskId);
    _tmNotifyUiChange({ immediateBroadcast: true });
}

function _tmCancelAllTasks() {
    let removedQueued = false;
    for (let i = _tmTasks.length - 1; i >= 0; i--) {
        if (_tmTasks[i].status === 'queued') {
            _tmRuntime.delete(_tmTasks[i].id);
            _tmTasks.splice(i, 1);
            removedQueued = true;
        }
    }
    const running = _tmGetRunningTask();
    if (running) {
        _tmCancelTaskById(running.id);
        api.cancelAllBackgroundJobs().catch(() => {});
    } else if (removedQueued) {
        _tmNotifyUiChange({ immediateBroadcast: true });
    }
}

function _tmClearFinishedTasks() {
    let changed = false;
    for (let i = _tmTasks.length - 1; i >= 0; i--) {
        if (_tmIsTerminalStatus(_tmTasks[i].status)) {
            _tmRuntime.delete(_tmTasks[i].id);
            _tmTasks.splice(i, 1);
            changed = true;
        }
    }
    if (changed) {
        _tmNotifyUiChange({ immediateBroadcast: true });
    }
}

async function _tmOpenTaskDestination(taskId) {
    const task = _tmTasks.find((tk) => tk.id === taskId);
    const rt = _tmRuntime.get(taskId);
    if (!task || !rt || !rt.destLocation) return;
    if (typeof _tmHooks.onNavigateToDest === 'function') {
        const selectName = (Array.isArray(task.createdNames) && task.createdNames.length > 0)
            ? task.createdNames[0]
            : null;
        await _tmHooks.onNavigateToDest(cloneLocation(rt.destLocation), selectName);
    }
}

function _tmHandleTaskAction(action) {
    if (!action || typeof action !== 'object') return;
    const type = String(action.type || '');
    const taskId = action.taskId ? String(action.taskId) : null;

    if (type === 'cancel' && taskId) {
        _tmCancelTaskById(taskId);
    } else if (type === 'remove' && taskId) {
        _tmRemoveTaskById(taskId);
    } else if (type === 'dismiss' && taskId) {
        _tmRemoveTaskById(taskId);
    } else if (type === 'open-dest' && taskId) {
        _tmOpenTaskDestination(taskId).catch(() => {});
    } else if (type === 'cancel-all') {
        _tmCancelAllTasks();
    } else if (type === 'clear-done') {
        _tmClearFinishedTasks();
    } else if (type === 'focus-pip') {
        const pip = findTasksPipWindow();
        if (pip) focusPipWindow(pip.instanceId);
    } else if (type === 'dock-pip') {
        const pip = findTasksPipWindow();
        if (pip) dockPipWindow(pip.instanceId);
    }
}

/* ==========================================================================
   SEQUENTIAL FIFO QUEUE RUNNER
   ========================================================================== */

function _tmCreateTaskRecord({
    kind,
    sourceLabel,
    targetLabel,
    fileName,
    fileCount = 1,
    destLocation = null,
    targetMaxBytes = 0,
    details = {}
}) {
    _tmSeq += 1;
    const id = `task-${_tmSeq}`;
    return {
        id,
        seq: _tmSeq,
        kind,
        status: 'queued',
        sourceLabel: String(sourceLabel || ''),
        targetLabel: String(targetLabel || ''),
        fileName: String(fileName || ''),
        fileIndex: 0,
        fileCount: Math.max(1, Number(fileCount) || 1),
        frame: 0,
        totalFrames: 0,
        phase: 'preparing',
        percent: 0,
        etaSecs: null,
        encodeFps: null,
        outputBytes: 0,
        targetMaxBytes: Number.isFinite(Number(targetMaxBytes)) && Number(targetMaxBytes) > 0 ? Number(targetMaxBytes) : 0,
        previewDataUrl: null,
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        canOpenDest: Boolean(destLocation),
        details: { ...details },
        createdNames: [],
        failed: [],
        error: null
    };
}

function _tmEnqueueTask(task, runtime, { openDrawerIfIdle = true, quiet = false } = {}) {
    _tmEnsureProgressListeners();
    const hadActive = hasActiveBackgroundTasks();
    runtime.wasQueued = hadActive;
    _tmTasks.push(task);
    _tmRuntime.set(task.id, runtime);

    if (_tmInitialized && openDrawerIfIdle && !findTasksPipWindow()) {
        if (!hadActive && !isRightDrawerOpen()) {
            setDrawerMode('tasks', { open: true });
        }
    }

    if (!quiet && hadActive) {
        showNotification(
            t('tasks_queued_toast', { name: task.sourceLabel, count: getActiveTaskCount() }),
            'info',
            3200
        );
    }

    _tmNotifyUiChange({ immediateBroadcast: true });
    _tmPumpQueue();
    return task.id;
}

function _tmPumpQueue() {
    if (_tmRunningTaskId) return;
    const next = _tmTasks.find((tk) => tk.status === 'queued');
    if (!next) return;
    const rt = _tmRuntime.get(next.id);
    if (!rt) {
        next.status = 'error';
        next.finishedAt = Date.now();
        _tmNotifyUiChange({ immediateBroadcast: true });
        _tmPumpQueue();
        return;
    }

    _tmRunningTaskId = next.id;
    next.status = 'running';
    next.startedAt = Date.now();
    next.percent = 0;
    next.phase = next.kind === 'video' ? 'preparing' : 'vfs';
    _tmNotifyUiChange({ immediateBroadcast: true });

    const runPromise = next.kind === 'video'
        ? _tmRunVideoTask(next, rt)
        : (next.kind === 'map-inject'
            ? _tmRunMapInjectTask(next, rt)
            : _tmRunMapExportTask(next, rt));

    runPromise
        .catch((err) => {
            next.status = 'error';
            next.error = err && err.message ? String(err.message) : t('vv_load_error');
        })
        .finally(() => {
            if (!_tmIsTerminalStatus(next.status)) {
                next.status = rt.localCancelFlag ? 'cancelled' : 'done';
            }
            if (next.status === 'done') {
                next.percent = 100;
            }
            next.finishedAt = Date.now();
            next.etaSecs = null;
            next.encodeFps = null;
            next.previewDataUrl = null;
            rt.backendJobId = null;
            rt.onBackendEvent = null;
            if (_tmRunningTaskId === next.id) {
                _tmRunningTaskId = null;
            }
            _tmPruneFinishedTasks();
            _tmNotifyUiChange({ immediateBroadcast: true });
            _tmPumpQueue();
        });
}

/* ==========================================================================
   VIDEO CONVERSION TASK EXECUTION (RUST-NATIVE & HTML5 STAGED)
   ========================================================================== */

async function _tmRunVideoBackendStep(task, rt, startFn, fileIndex, totalFiles, fileName, pctBase, pctSpan) {
    if (rt.localCancelFlag) {
        return { status: 'cancelled', createdNames: [], failed: [] };
    }
    let settled = false;
    let resolveStep = null;
    const waitPromise = new Promise((resolve) => {
        resolveStep = resolve;
    });

    const finishStep = (res) => {
        if (settled) return;
        settled = true;
        rt.onBackendEvent = null;
        rt.backendJobId = null;
        resolveStep(res);
    };

    rt.backendJobId = null;
    rt.onBackendEvent = (payload) => {
        if (rt.backendJobId && payload.jobId && payload.jobId !== rt.backendJobId) return;

        const localPct = Math.max(0, Math.min(100, Number(payload.percent) || 0));
        const relIdx = Number.isFinite(Number(payload.fileIndex)) ? Number(payload.fileIndex) : 0;
        task.fileIndex = Math.min(Math.max(0, totalFiles - 1), fileIndex + Math.max(0, relIdx));
        task.fileCount = totalFiles;
        task.fileName = (payload.fileName && String(payload.fileName)) ? String(payload.fileName) : fileName;
        task.frame = Number(payload.frame || 0);
        task.totalFrames = Number(payload.totalFrames || 0);
        task.phase = String(payload.phase || 'encoding');
        task.percent = pctBase + (localPct / 100) * pctSpan;
        task.etaSecs = (payload.etaSecs !== null && payload.etaSecs !== undefined) ? Number(payload.etaSecs) : null;
        if (payload.encodeFps !== null && payload.encodeFps !== undefined && Number(payload.encodeFps) > 0) {
            task.encodeFps = Number(payload.encodeFps);
        }
        if (payload.outputBytes !== null && payload.outputBytes !== undefined && Number(payload.outputBytes) >= 0) {
            task.outputBytes = Number(payload.outputBytes);
        }
        if (typeof payload.previewDataUrl === 'string' && payload.previewDataUrl.startsWith('data:image/')) {
            task.previewDataUrl = payload.previewDataUrl;
        }

        const st = String(payload.status || 'running');
        if (st === 'done' || st === 'cancelled' || st === 'error') {
            finishStep({
                status: st,
                createdNames: Array.isArray(payload.createdNames) ? payload.createdNames : [],
                failed: Array.isArray(payload.failed) ? payload.failed : [],
                error: payload.error || null
            });
            return;
        }
        _tmNotifyUiChange({ immediateBroadcast: false });
    };

    let startRes;
    try {
        startRes = await startFn();
    } catch (err) {
        finishStep({
            status: 'error',
            createdNames: [],
            failed: [],
            error: err && err.message ? err.message : t('vv_load_error')
        });
        return waitPromise;
    }

    const jobId = startRes && startRes.jobId ? String(startRes.jobId) : null;
    if (!jobId) {
        if (!settled) {
            finishStep({
                status: 'error',
                createdNames: [],
                failed: [],
                error: t('vv_load_error')
            });
        }
        return waitPromise;
    }

    if (!settled) {
        rt.backendJobId = jobId;
        if (rt.localCancelFlag) {
            api.cancelVideoJob({ jobId }).catch(() => {});
        }
    }
    return waitPromise;
}

function _tmCreateOffscreenVideo(streamUrl, fileName, preloadMode = 'metadata') {
    const videoEl = document.createElement('video');
    videoEl.crossOrigin = 'anonymous';
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.preload = preloadMode === 'auto' ? 'auto' : 'metadata';

    const readyPromise = new Promise((resolve, reject) => {
        const cleanup = () => {
            videoEl.onloadedmetadata = null;
            videoEl.onerror = null;
        };
        videoEl.onloadedmetadata = () => {
            cleanup();
            resolve(videoEl);
        };
        videoEl.onerror = () => {
            cleanup();
            reject(new Error(t('vv_codec_unsupported', { details: fileName })));
        };
        videoEl.src = streamUrl;
    });

    return { videoEl, readyPromise };
}

function _tmSeekVideoExact(videoEl, seekSec, shouldAbortFn) {
    return new Promise((resolve, reject) => {
        if (shouldAbortFn()) {
            resolve(false);
            return;
        }
        if (Math.abs((videoEl.currentTime || 0) - seekSec) < 0.0005 && videoEl.readyState >= 2) {
            resolve(true);
            return;
        }
        let settled = false;
        const finish = (ok, err = null) => {
            if (settled) return;
            settled = true;
            videoEl.onseeked = null;
            videoEl.onloadeddata = null;
            videoEl.onerror = null;
            if (err) reject(err);
            else resolve(ok);
        };
        videoEl.onseeked = () => finish(true);
        videoEl.onloadeddata = () => {
            if (Math.abs((videoEl.currentTime || 0) - seekSec) < 0.0005) {
                finish(true);
            }
        };
        videoEl.onerror = () => finish(false, new Error(t('vv_load_error')));
        videoEl.currentTime = seekSec;
    });
}

function _tmAlignVideoDims(w, h, outputFormat) {
    let outW = Math.max(2, Math.round(Number(w) || 320));
    let outH = Math.max(2, Math.round(Number(h) || 240));
    if (outputFormat === 'vqaHiColor' || outputFormat === 'vqa8Bit') {
        outW = Math.max(4, Math.min(2048, (outW + 3) & ~3));
        outH = Math.max(2, Math.min(2048, (outH + 1) & ~1));
    } else if (outputFormat === 'bink1') {
        outW = Math.max(8, Math.min(2048, (outW + 1) & ~1));
        outH = Math.max(8, Math.min(2048, (outH + 1) & ~1));
    } else {
        outW = Math.max(2, Math.min(4096, outW));
        outH = Math.max(2, Math.min(4096, outH));
    }
    return { outW, outH };
}

function _tmParseDemuxBatch(rawBytes) {
    const u8 = rawBytes instanceof Uint8Array
        ? rawBytes
        : (rawBytes instanceof ArrayBuffer ? new Uint8Array(rawBytes) : new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength));
    if (u8.byteLength < 12) {
        return { packets: [], eof: true };
    }
    if (u8[0] !== 0x41 || u8[1] !== 0x4D || u8[2] !== 0x44 || u8[3] !== 0x50) {
        throw new Error('Invalid AMDP demux batch header.');
    }
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const count = dv.getUint32(4, true);
    const flags = dv.getUint32(8, true);
    const eof = (flags & 1) !== 0;
    const packets = [];
    let pos = 12;
    for (let i = 0; i < count; i++) {
        if (pos + 17 > u8.byteLength) break;
        const pFlags = u8[pos];
        const ptsLo = dv.getUint32(pos + 1, true);
        const ptsHi = dv.getInt32(pos + 5, true);
        const ptsUs = ptsHi * 4294967296 + ptsLo;
        const durUs = dv.getUint32(pos + 9, true);
        const len = dv.getUint32(pos + 13, true);
        pos += 17;
        if (pos + len > u8.byteLength) break;
        packets.push({
            isKeyframe: (pFlags & 1) !== 0,
            ptsUs,
            durUs,
            data: u8.subarray(pos, pos + len)
        });
        pos += len;
    }
    return { packets, eof };
}

async function _tmProbeWebCodecsConfig(demuxInfo) {
    if (typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
        return null;
    }
    if (!demuxInfo || typeof demuxInfo.codec !== 'string' || !demuxInfo.codec) {
        return null;
    }
    const rawList = [demuxInfo.codec];
    if (Array.isArray(demuxInfo.codecFallbacks)) {
        for (let i = 0; i < demuxInfo.codecFallbacks.length; i++) {
            rawList.push(demuxInfo.codecFallbacks[i]);
        }
    }
    const candidates = rawList.filter((c, i, arr) => typeof c === 'string' && c.length > 0 && arr.indexOf(c) === i);
    const desc = Array.isArray(demuxInfo.description) && demuxInfo.description.length > 0
        ? new Uint8Array(demuxInfo.description)
        : null;
    const hwModes = ['prefer-hardware', 'no-preference', 'prefer-software'];
    for (let m = 0; m < hwModes.length; m++) {
        for (let i = 0; i < candidates.length; i++) {
            const cfg = {
                codec: candidates[i],
                hardwareAcceleration: hwModes[m],
                optimizeForLatency: false
            };
            if (Number(demuxInfo.codedWidth) > 0 && Number(demuxInfo.codedHeight) > 0) {
                cfg.codedWidth = Number(demuxInfo.codedWidth);
                cfg.codedHeight = Number(demuxInfo.codedHeight);
            }
            if (desc) {
                cfg.description = desc;
            }
            try {
                const res = await VideoDecoder.isConfigSupported(cfg);
                if (res && res.supported && res.config) {
                    return res.config;
                }
            } catch (_) {}
        }
    }
    return null;
}

let _tmYieldChannel = null;
const _tmYieldWaiters = [];
let _tmTextEncoder = null;

function _tmEncodeUtf8(str) {
    if (!_tmTextEncoder) {
        _tmTextEncoder = new TextEncoder();
    }
    return _tmTextEncoder.encode(String(str || ''));
}

function _tmYieldFast() {
    if (typeof MessageChannel === 'function') {
        if (!_tmYieldChannel) {
            _tmYieldChannel = new MessageChannel();
            _tmYieldChannel.port1.onmessage = () => {
                const fn = _tmYieldWaiters.shift();
                if (fn) fn();
            };
        }
        return new Promise((resolve) => {
            _tmYieldWaiters.push(resolve);
            _tmYieldChannel.port2.postMessage(null);
        });
    }
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function _tmStampStreamPacketHeader(buf, idBytes, startFrameIndex, frameCount, width, height) {
    const dv = new DataView(buf.buffer, buf.byteOffset, 24);
    buf[0] = 0x41;
    buf[1] = 0x4D;
    buf[2] = 0x56;
    buf[3] = 0x53;
    dv.setUint32(4, idBytes.length >>> 0, true);
    dv.setUint32(8, Number(startFrameIndex) >>> 0, true);
    dv.setUint32(12, Number(frameCount) >>> 0, true);
    dv.setUint32(16, Number(width) >>> 0, true);
    dv.setUint32(20, Number(height) >>> 0, true);
    buf.set(idBytes, 24);
}

function _tmWebCodecsWorkerMain() {
    let aborted = false;

    const parseDemuxBatch = (rawBuf) => {
        const u8 = new Uint8Array(rawBuf);
        if (u8.byteLength < 12) return { packets: [], eof: true };
        if (u8[0] !== 0x41 || u8[1] !== 0x4D || u8[2] !== 0x44 || u8[3] !== 0x50) {
            throw new Error('Invalid AMDP demux batch header.');
        }
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        const count = dv.getUint32(4, true);
        const flags = dv.getUint32(8, true);
        const eof = (flags & 1) !== 0;
        const packets = [];
        let pos = 12;
        for (let i = 0; i < count; i++) {
            if (pos + 17 > u8.byteLength) break;
            const pFlags = u8[pos];
            const ptsLo = dv.getUint32(pos + 1, true);
            const ptsHi = dv.getInt32(pos + 5, true);
            const ptsUs = ptsHi * 4294967296 + ptsLo;
            const durUs = dv.getUint32(pos + 9, true);
            const len = dv.getUint32(pos + 13, true);
            pos += 17;
            if (pos + len > u8.byteLength) break;
            packets.push({
                isKeyframe: (pFlags & 1) !== 0,
                ptsUs,
                durUs,
                data: u8.subarray(pos, pos + len)
            });
            pos += len;
        }
        return { packets, eof };
    };

    const mapPixFmt = (fmt) => {
        if (fmt === 'NV12') return 1;
        if (fmt === 'I420' || fmt === 'I420A') return 2;
        if (fmt === 'I420P10') return 3;
        if (fmt === 'P010') return 4;
        if (fmt === 'RGBA' || fmt === 'RGBX') return 5;
        if (fmt === 'BGRA' || fmt === 'BGRX') return 6;
        return 0;
    };

    const stampHeader = (buf, magicByte3, idBytes, startFrame, count, width, height) => {
        const dv = new DataView(buf.buffer, buf.byteOffset, 24);
        buf[0] = 0x41;
        buf[1] = 0x4D;
        buf[2] = 0x56;
        buf[3] = magicByte3;
        dv.setUint32(4, idBytes.length >>> 0, true);
        dv.setUint32(8, startFrame >>> 0, true);
        dv.setUint32(12, count >>> 0, true);
        dv.setUint32(16, width >>> 0, true);
        dv.setUint32(20, height >>> 0, true);
        buf.set(idBytes, 24);
    };

    const runStream = async (cfg) => {
        if (typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
            self.postMessage({ type: 'done', completed: false, fellBack: true });
            return;
        }
        const {
            demuxUrl,
            uploadUrl,
            jobId,
            decoderConfig,
            outW,
            outH,
            outFps,
            frameCount,
            windowBudget,
            preferBt601
        } = cfg;
        const useBt601 = Boolean(preferBt601);

        const idBytes = new TextEncoder().encode(String(jobId || ''));
        const hdrLen = 24 + idBytes.length;
        const rgbaFrameBytes = outW * outH * 4;
        const nv12FrameBytes = ((outW * outH * 3) / 2) | 0;
        const effBudget = Math.min(windowBudget || (64 * 1024 * 1024), 64 * 1024 * 1024);
        const maxRgbaBatchFrames = Math.max(
            2,
            Math.min(rgbaFrameBytes >= 2 * 1024 * 1024 ? 4 : 8, Math.floor(effBudget / Math.max(1, rgbaFrameBytes)))
        );
        const maxYuvBatchFrames = Math.max(
            2,
            Math.min(nv12FrameBytes >= 1500000 ? 6 : 8, Math.floor(effBudget / Math.max(1, nv12FrameBytes + 64)))
        );

        let bufCap = hdrLen + Math.max(
            maxRgbaBatchFrames * (rgbaFrameBytes + 64),
            maxYuvBatchFrames * (nv12FrameBytes + 64)
        );
        const BUF_POOL_LEN = 4;
        const bufPool = Array.from({ length: BUF_POOL_LEN }, () => new Uint8Array(bufCap));
        const slotInFlight = [null, null, null, null];
        let activeSlot = 0;
        let activeBuf = bufPool[0];
        let activeMode = 0; // 0 = unset, 1 = AMVY (YUV/NV12), 2 = AMVS (RGBA)
        let activeWinStart = 0;
        let activeLen = 0;
        let activeCursor = hdrLen;
        const hasAnyInFlightPush = () => Boolean(
            slotInFlight[0] || slotInFlight[1] || slotInFlight[2] || slotInFlight[3]
        );
        let pushError = null;
        let pushedAny = false;
        let modeReported = false;
        let copyToDisabled = false;
        let webglDisabled = false;
        const PBO_RING_LEN = 6;
        const preferSoftwareDecode = Boolean(
            decoderConfig && decoderConfig.hardwareAcceleration === 'prefer-software'
        );
        let glCanvas = null;
        let gl = null;
        let glPackNv12 = false;
        let glPackW = 0;
        let glPackH = 0;
        let glPackBytes = 0;
        let glProg = null;
        let glVs = null;
        let glFs = null;
        let glVao = null;
        let glTex = null;
        let glFbo = null;
        let glSrcTex = null;
        let glSrcFbo = null;
        let glSrcW = 0;
        let glSrcH = 0;
        let glPbos = null;
        let glFreeSlots = [];
        let glQueue = [];
        let glQueuedFrames = 0;
        let glSubmittedSinceYield = 0;
        let offCanvas = null;
        let offCtx = null;
        let drainingDecoded = false;
        let flushingWindow = false;
        const safeCloseVf = (vf) => {
            if (!vf || vf._ameClosed) return;
            vf._ameClosed = true;
            try { vf.close(); } catch (_) {}
        };

        const yieldEventLoop = () => {
            glSubmittedSinceYield = 0;
            return new Promise((resolve) => setTimeout(resolve, 0));
        };

        const batchCapForMode = (mode) => (mode === 1 ? maxYuvBatchFrames : maxRgbaBatchFrames);

        const tryInitNv12Packer = (ctx) => {
            if (((outW & 3) !== 0) || ((outH & 1) !== 0) || outW < 4 || outH < 2) {
                return false;
            }
            const packW = outW >> 2;
            const packH = outH + (outH >> 1);
            const packBytes = packW * packH * 4;
            let vs = null;
            let fs = null;
            let prog = null;
            let vao = null;
            let outTex = null;
            let fbo = null;
            try {
                vs = ctx.createShader(ctx.VERTEX_SHADER);
                ctx.shaderSource(vs, `#version 300 es
                    void main() {
                        vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
                        gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
                    }`);
                ctx.compileShader(vs);
                if (!ctx.getShaderParameter(vs, ctx.COMPILE_STATUS)) {
                    throw new Error('NV12 VS compile failed');
                }
                fs = ctx.createShader(ctx.FRAGMENT_SHADER);
                const yExpr = useBt601
                    ? 'clamp((0.2578125 * c.r + 0.50390625 * c.g + 0.09765625 * c.b) + (16.0 / 255.0), 16.0 / 255.0, 235.0 / 255.0)'
                    : 'clamp((0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + (16.0 / 255.0), 0.0, 1.0)';
                const uvExpr = useBt601
                    ? `clamp(vec2(
                            -0.1484375 * c.r - 0.2890625 * c.g + 0.4375 * c.b + (128.0 / 255.0),
                             0.4375 * c.r - 0.3671875 * c.g - 0.0703125 * c.b + (128.0 / 255.0)
                        ), 16.0 / 255.0, 240.0 / 255.0)`
                    : `clamp(vec2(
                            -0.100644 * c.r - 0.338572 * c.g + 0.439216 * c.b + (128.0 / 255.0),
                             0.439216 * c.r - 0.398942 * c.g - 0.040274 * c.b + (128.0 / 255.0)
                        ), 0.0, 1.0)`;
                ctx.shaderSource(fs, `#version 300 es
                    precision highp float;
                    precision highp int;
                    uniform sampler2D uTex;
                    uniform int uOutH;
                    uniform vec2 uInvOut;
                    out vec4 fragColor;
                    float rgbToY(vec3 c) {
                        return ${yExpr};
                    }
                    vec2 rgbToUv(vec3 c) {
                        return ${uvExpr};
                    }
                    void main() {
                        ivec2 fc = ivec2(gl_FragCoord.xy);
                        int bx = fc.x * 4;
                        if (fc.y < uOutH) {
                            float v = (float(fc.y) + 0.5) * uInvOut.y;
                            vec3 c0 = texture(uTex, vec2((float(bx) + 0.5) * uInvOut.x, v)).rgb;
                            vec3 c1 = texture(uTex, vec2((float(bx + 1) + 0.5) * uInvOut.x, v)).rgb;
                            vec3 c2 = texture(uTex, vec2((float(bx + 2) + 0.5) * uInvOut.x, v)).rgb;
                            vec3 c3 = texture(uTex, vec2((float(bx + 3) + 0.5) * uInvOut.x, v)).rgb;
                            fragColor = vec4(rgbToY(c0), rgbToY(c1), rgbToY(c2), rgbToY(c3));
                        } else {
                            int cy = (fc.y - uOutH) * 2;
                            float cv = (float(cy) + 1.0) * uInvOut.y;
                            vec3 a = texture(uTex, vec2((float(bx) + 1.0) * uInvOut.x, cv)).rgb;
                            vec3 b = texture(uTex, vec2((float(bx + 2) + 1.0) * uInvOut.x, cv)).rgb;
                            fragColor = vec4(rgbToUv(a), rgbToUv(b));
                        }
                    }`);
                ctx.compileShader(fs);
                if (!ctx.getShaderParameter(fs, ctx.COMPILE_STATUS)) {
                    throw new Error('NV12 FS compile failed');
                }
                prog = ctx.createProgram();
                ctx.attachShader(prog, vs);
                ctx.attachShader(prog, fs);
                ctx.linkProgram(prog);
                if (!ctx.getProgramParameter(prog, ctx.LINK_STATUS)) {
                    throw new Error('NV12 program link failed');
                }
                vao = ctx.createVertexArray();
                ctx.bindVertexArray(vao);
                ctx.useProgram(prog);
                ctx.uniform1i(ctx.getUniformLocation(prog, 'uTex'), 0);
                ctx.uniform1i(ctx.getUniformLocation(prog, 'uOutH'), outH);
                ctx.uniform2f(ctx.getUniformLocation(prog, 'uInvOut'), 1.0 / outW, 1.0 / outH);

                outTex = ctx.createTexture();
                fbo = ctx.createFramebuffer();
                if (!outTex || !fbo) {
                    throw new Error('NV12 FBO alloc failed');
                }
                ctx.activeTexture(ctx.TEXTURE0);
                ctx.bindTexture(ctx.TEXTURE_2D, outTex);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.NEAREST);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAG_FILTER, ctx.NEAREST);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE);
                ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA, packW, packH, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, null);

                ctx.bindFramebuffer(ctx.FRAMEBUFFER, fbo);
                ctx.framebufferTexture2D(ctx.FRAMEBUFFER, ctx.COLOR_ATTACHMENT0, ctx.TEXTURE_2D, outTex, 0);
                if (ctx.checkFramebufferStatus(ctx.FRAMEBUFFER) !== ctx.FRAMEBUFFER_COMPLETE) {
                    throw new Error('NV12 FBO incomplete');
                }

                const pbos = [];
                for (let i = 0; i < PBO_RING_LEN; i++) {
                    const pbo = ctx.createBuffer();
                    if (!pbo) throw new Error('NV12 PBO alloc failed');
                    ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, pbo);
                    ctx.bufferData(ctx.PIXEL_PACK_BUFFER, packBytes, ctx.STREAM_READ);
                    pbos.push(pbo);
                }
                ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, null);
                ctx.viewport(0, 0, packW, packH);

                glPackNv12 = true;
                glPackW = packW;
                glPackH = packH;
                glPackBytes = packBytes;
                glProg = prog;
                glVs = vs;
                glFs = fs;
                glVao = vao;
                glTex = outTex;
                glFbo = fbo;
                glPbos = pbos;
                glFreeSlots = [];
                for (let i = 0; i < pbos.length; i++) {
                    glFreeSlots.push(i);
                }
                return true;
            } catch (_) {
                if (fbo) { try { ctx.deleteFramebuffer(fbo); } catch (__) {} }
                if (outTex) { try { ctx.deleteTexture(outTex); } catch (__) {} }
                if (vao) { try { ctx.deleteVertexArray(vao); } catch (__) {} }
                if (prog) { try { ctx.deleteProgram(prog); } catch (__) {} }
                if (vs) { try { ctx.deleteShader(vs); } catch (__) {} }
                if (fs) { try { ctx.deleteShader(fs); } catch (__) {} }
                return false;
            }
        };

        const ensureWebGlPbo = () => {
            if (webglDisabled || typeof OffscreenCanvas !== 'function') return null;
            if (gl) return gl;
            try {
                glCanvas = new OffscreenCanvas(1, 1);
                const ctx = glCanvas.getContext('webgl2', {
                    alpha: false,
                    antialias: false,
                    depth: false,
                    stencil: false,
                    preserveDrawingBuffer: false,
                    powerPreference: 'high-performance'
                });
                if (!ctx || typeof ctx.getBufferSubData !== 'function') {
                    webglDisabled = true;
                    return null;
                }
                if (tryInitNv12Packer(ctx)) {
                    gl = ctx;
                    return gl;
                }
                const tex = ctx.createTexture();
                const fbo = ctx.createFramebuffer();
                const pbos = [];
                for (let i = 0; i < PBO_RING_LEN; i++) {
                    const pbo = ctx.createBuffer();
                    if (!pbo) {
                        webglDisabled = true;
                        return null;
                    }
                    pbos.push(pbo);
                }
                if (!tex || !fbo) {
                    webglDisabled = true;
                    return null;
                }
                ctx.bindTexture(ctx.TEXTURE_2D, tex);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.NEAREST);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAG_FILTER, ctx.NEAREST);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE);
                ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA, outW, outH, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, null);

                ctx.bindFramebuffer(ctx.FRAMEBUFFER, fbo);
                ctx.framebufferTexture2D(ctx.FRAMEBUFFER, ctx.COLOR_ATTACHMENT0, ctx.TEXTURE_2D, tex, 0);
                if (ctx.checkFramebufferStatus(ctx.FRAMEBUFFER) !== ctx.FRAMEBUFFER_COMPLETE) {
                    webglDisabled = true;
                    return null;
                }
                for (let i = 0; i < pbos.length; i++) {
                    ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, pbos[i]);
                    ctx.bufferData(ctx.PIXEL_PACK_BUFFER, rgbaFrameBytes, ctx.STREAM_READ);
                }
                ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, null);

                glPackNv12 = false;
                glPackW = outW;
                glPackH = outH;
                glPackBytes = rgbaFrameBytes;
                gl = ctx;
                glTex = tex;
                glFbo = fbo;
                glPbos = pbos;
                glFreeSlots = [];
                for (let i = 0; i < pbos.length; i++) {
                    glFreeSlots.push(i);
                }
                return gl;
            } catch (_) {
                webglDisabled = true;
                return null;
            }
        };

        const ensureWebGlSrcTex = (ctx, srcW, srcH, needFbo) => {
            const texReady = Boolean(glSrcTex && glSrcW === srcW && glSrcH === srcH);
            if (!texReady) {
                if (!glSrcTex) {
                    glSrcTex = ctx.createTexture();
                    if (!glSrcTex) return false;
                }
                ctx.activeTexture(ctx.TEXTURE0);
                ctx.bindTexture(ctx.TEXTURE_2D, glSrcTex);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.LINEAR);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAG_FILTER, ctx.LINEAR);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE);
                ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE);
                ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA, srcW, srcH, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, null);
                glSrcW = srcW;
                glSrcH = srcH;
            }
            if (needFbo) {
                if (!glSrcFbo) {
                    glSrcFbo = ctx.createFramebuffer();
                    if (!glSrcFbo) return false;
                }
                if (!texReady) {
                    ctx.bindFramebuffer(ctx.READ_FRAMEBUFFER, glSrcFbo);
                    ctx.framebufferTexture2D(ctx.READ_FRAMEBUFFER, ctx.COLOR_ATTACHMENT0, ctx.TEXTURE_2D, glSrcTex, 0);
                    if (ctx.checkFramebufferStatus(ctx.READ_FRAMEBUFFER) !== ctx.FRAMEBUFFER_COMPLETE) {
                        return false;
                    }
                }
            }
            return true;
        };

        const maybeFlushActiveWindow = async (_nextBytes) => {
            if (flushingWindow) return;
            if (activeLen < batchCapForMode(activeMode || 1)) return;
            await flushActiveWindow();
        };

        const harvestWebGlPendingObj = async (pending) => {
            if (!pending || !gl) return;
            if (aborted || pushError) {
                glFreeSlots.push(pending.slot);
                return;
            }

            if (pending.nv12) {
                if (activeMode === 2 && activeLen > 0 && !flushingWindow) {
                    await flushActiveWindow();
                }
                if (aborted || pushError) {
                    glFreeSlots.push(pending.slot);
                    return;
                }

                const subLen = 32 + glPackBytes;
                ensureActiveCapacity(activeCursor + subLen);
                const subOff = activeCursor;
                const dataOff = subOff + 32;
                const dv = new DataView(activeBuf.buffer, activeBuf.byteOffset + subOff, 32);
                activeBuf[subOff] = 1; // PIX_FMT_NV12
                activeBuf[subOff + 1] = useBt601 ? 0 : 1; // 0 = BT.601 limited, 1 = BT.709 limited
                dv.setUint16(2, 0, true);
                dv.setUint32(4, glPackBytes >>> 0, true);
                dv.setUint32(8, 0, true);
                dv.setUint32(12, outW >>> 0, true);
                dv.setUint32(16, (outW * outH) >>> 0, true);
                dv.setUint32(20, outW >>> 0, true);
                dv.setUint32(24, 0, true);
                dv.setUint32(28, 0, true);

                gl.bindBuffer(gl.PIXEL_PACK_BUFFER, glPbos[pending.slot]);
                gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, activeBuf.subarray(dataOff, dataOff + glPackBytes));
                gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
                glFreeSlots.push(pending.slot);

                const copyIfRepeat = pending.repeats > 1
                    ? activeBuf.slice(subOff, subOff + subLen)
                    : null;
                activeCursor += subLen;
                activeMode = 1;
                activeLen += 1;
                await maybeFlushActiveWindow(subLen);
                for (let rep = 1; rep < pending.repeats && !aborted && !pushError; rep++) {
                    ensureActiveCapacity(activeCursor + subLen);
                    activeBuf.set(copyIfRepeat, activeCursor);
                    activeCursor += subLen;
                    activeMode = 1;
                    activeLen += 1;
                    await maybeFlushActiveWindow(subLen);
                }
                return;
            }

            if (activeMode === 1 && activeLen > 0 && !flushingWindow) {
                await flushActiveWindow();
            }
            if (aborted || pushError) {
                glFreeSlots.push(pending.slot);
                return;
            }

            ensureActiveCapacity(activeCursor + rgbaFrameBytes);
            const firstOff = activeCursor;
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, glPbos[pending.slot]);
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, activeBuf.subarray(firstOff, firstOff + rgbaFrameBytes));
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            glFreeSlots.push(pending.slot);

            const copyIfRepeat = pending.repeats > 1
                ? activeBuf.slice(firstOff, firstOff + rgbaFrameBytes)
                : null;
            activeCursor += rgbaFrameBytes;
            activeMode = 2;
            activeLen += 1;
            await maybeFlushActiveWindow(rgbaFrameBytes);
            for (let rep = 1; rep < pending.repeats && !aborted && !pushError; rep++) {
                ensureActiveCapacity(activeCursor + rgbaFrameBytes);
                activeBuf.set(copyIfRepeat, activeCursor);
                activeCursor += rgbaFrameBytes;
                activeMode = 2;
                activeLen += 1;
                await maybeFlushActiveWindow(rgbaFrameBytes);
            }
        };

        const harvestWebGlPending = async () => {
            if (glQueue.length > 0 && gl) {
                await yieldEventLoop();
            }
            while (glQueue.length > 0 && gl) {
                const pending = glQueue.shift();
                glQueuedFrames = Math.max(0, glQueuedFrames - (pending.repeats || 1));
                await harvestWebGlPendingObj(pending);
            }
        };

        const ensureCanvas = () => {
            if (!offCtx && typeof OffscreenCanvas === 'function') {
                offCanvas = new OffscreenCanvas(outW, outH);
                offCtx = offCanvas.getContext('2d', { willReadFrequently: true, alpha: false }) || offCanvas.getContext('2d');
            }
            return offCtx;
        };

        const ensureActiveCapacity = (neededBytes) => {
            if (neededBytes <= activeBuf.byteLength) return;
            const nextCap = Math.max(neededBytes, activeBuf.byteLength * 2);
            const grown = new Uint8Array(nextCap);
            grown.set(activeBuf.subarray(0, activeCursor), 0);
            bufPool[activeSlot] = grown;
            activeBuf = grown;
        };

        const postBatch = async (packetView) => {
            const resp = await fetch(uploadUrl, {
                method: 'POST',
                body: packetView,
                mode: 'cors',
                credentials: 'omit'
            });
            await resp.arrayBuffer();
            if (resp.status === 410) {
                aborted = true;
                return;
            }
            if (!resp.ok) {
                throw new Error(`Loopback stream ingest HTTP ${resp.status}`);
            }
        };

        const flushActiveWindow = async () => {
            if (activeLen === 0 || flushingWindow) return;
            flushingWindow = true;
            try {
                const sendSlot = activeSlot;
                while (slotInFlight[sendSlot] && !aborted && !pushError) {
                    await slotInFlight[sendSlot];
                    lastDecoderOutputMs = performance.now();
                }
                if (pushError || aborted || activeLen === 0) return;
                const sendBuf = activeBuf;
                const sendMode = activeMode;
                const sendStart = activeWinStart;
                const sendLen = activeLen;
                const sendBytes = activeCursor;

                const magic3 = sendMode === 1 ? 0x59 : 0x53; // 'Y' for AMVY, 'S' for AMVS
                stampHeader(sendBuf, magic3, idBytes, sendStart, sendLen, outW, outH);
                const packetView = sendBuf.subarray(0, sendBytes);
                const p = postBatch(packetView).catch((err) => {
                    if (!pushError) pushError = err;
                }).finally(() => {
                    if (slotInFlight[sendSlot] === p) {
                        slotInFlight[sendSlot] = null;
                    }
                    wake();
                });
                slotInFlight[sendSlot] = p;
                pushedAny = true;

                const nextSlot = (sendSlot + 1) % BUF_POOL_LEN;
                activeSlot = nextSlot;
                activeMode = 0;
                activeWinStart += sendLen;
                activeLen = 0;
                activeCursor = hdrLen;
                while (slotInFlight[nextSlot] && !aborted && !pushError) {
                    await slotInFlight[nextSlot];
                    lastDecoderOutputMs = performance.now();
                }
                activeBuf = bufPool[nextSlot];
                lastProgMs = performance.now();
                self.postMessage({ type: 'progress', decoded: emittedCount });
            } finally {
                flushingWindow = false;
            }
        };

        const frameQueue = [];
        let decoderError = null;
        let wakeResolve = null;
        const wake = () => {
            if (wakeResolve) {
                const fn = wakeResolve;
                wakeResolve = null;
                fn();
            }
        };
        const waitForSignal = (timeoutMs = 60) => new Promise((resolve) => {
            let done = false;
            let timer = null;
            const finish = () => {
                if (done) return;
                done = true;
                if (timer !== null) clearTimeout(timer);
                if (wakeResolve === finish) wakeResolve = null;
                resolve();
            };
            wakeResolve = finish;
            timer = setTimeout(finish, timeoutMs);
        });

        let baseTsUs = null;
        let pendingSampleFrame = null;
        let pendingSampleTsUs = 0;
        let lastEvaluatedTsUs = -1;
        let resumeFromTsUs = -1;
        let scheduledCount = 0;
        let emittedCount = 0;
        let lastProgMs = 0;

        const closePendingSampleFrame = () => {
            if (pendingSampleFrame) {
                const vf = pendingSampleFrame;
                pendingSampleFrame = null;
                try { vf.close(); } catch (_) {}
            }
        };

        const canUseDirectCopyTo = (vf) => {
            if (copyToDisabled || !vf || typeof vf.copyTo !== 'function' || typeof vf.allocationSize !== 'function') {
                return false;
            }
            if (mapPixFmt(vf.format) === 0) return false;
            if (vf.displayWidth !== outW || vf.displayHeight !== outH) return false;
            const vr = vf.visibleRect;
            if (vr && (vr.x !== 0 || vr.y !== 0 || vr.width !== outW || vr.height !== outH)) {
                return false;
            }
            return true;
        };

        const appendNativeFrame = async (vf, repeats) => {
            await harvestWebGlPending();
            if (activeMode === 2 && activeLen > 0 && !flushingWindow) {
                await flushActiveWindow();
            }
            if (aborted || pushError) return false;

            const pixFmt = mapPixFmt(vf.format);
            const allocSize = vf.allocationSize();
            if (!Number.isFinite(allocSize) || allocSize <= 0 || allocSize > 32 * 1024 * 1024) {
                return false;
            }
            const subLen = 32 + allocSize;
            const subOff = activeCursor;
            const dataOff = subOff + 32;
            ensureActiveCapacity(subOff + subLen);
            const destView = activeBuf.subarray(dataOff, dataOff + allocSize);
            const layout = await (async () => {
                try {
                    const res = await vf.copyTo(destView);
                    safeCloseVf(vf);
                    return res;
                } catch (_) {
                    return null;
                }
            })();
            if (!Array.isArray(layout) || layout.length === 0) {
                copyToDisabled = true;
                return false;
            }

            const cs = vf.colorSpace;
            const isBt709 = cs && cs.matrix ? (cs.matrix === 'bt709') : (outH >= 720);
            const isFull = Boolean(cs && cs.fullRange);
            const colorFlags = (isBt709 ? 1 : 0) | (isFull ? 2 : 0);

            const p0 = layout[0] || { offset: 0, stride: 0 };
            const p1 = layout[1] || { offset: 0, stride: 0 };
            const p2 = layout[2] || { offset: 0, stride: 0 };
            const dv = new DataView(activeBuf.buffer, activeBuf.byteOffset + subOff, 32);
            activeBuf[subOff] = pixFmt;
            activeBuf[subOff + 1] = colorFlags;
            dv.setUint16(2, 0, true);
            dv.setUint32(4, allocSize >>> 0, true);
            dv.setUint32(8, (p0.offset || 0) >>> 0, true);
            dv.setUint32(12, (p0.stride || 0) >>> 0, true);
            dv.setUint32(16, (p1.offset || 0) >>> 0, true);
            dv.setUint32(20, (p1.stride || 0) >>> 0, true);
            dv.setUint32(24, (p2.offset || 0) >>> 0, true);
            dv.setUint32(28, (p2.stride || 0) >>> 0, true);

            const copyIfRepeat = repeats > 1
                ? activeBuf.slice(subOff, subOff + subLen)
                : null;
            activeCursor = subOff + subLen;
            activeMode = 1;
            activeLen += 1;
            if (!modeReported) {
                modeReported = true;
                self.postMessage({ type: 'mode', pixFmtName: String(vf.format || 'YUV') });
            }
            await maybeFlushActiveWindow(subLen);
            for (let rep = 1; rep < repeats && !aborted && !pushError; rep++) {
                ensureActiveCapacity(activeCursor + subLen);
                activeBuf.set(copyIfRepeat, activeCursor);
                activeCursor += subLen;
                activeMode = 1;
                activeLen += 1;
                await maybeFlushActiveWindow(subLen);
            }
            return true;
        };

        const enqueueWebGlFrame = async (vf, repeats) => {
            if (webglDisabled || !vf) {
                return false;
            }
            const srcW = vf.displayWidth || vf.codedWidth || 0;
            const srcH = vf.displayHeight || vf.codedHeight || 0;
            if (srcW <= 0 || srcH <= 0) {
                return false;
            }
            const ctx = ensureWebGlPbo();
            if (!ctx) return false;

            if (glFreeSlots.length === 0 && glQueue.length > 0) {
                await yieldEventLoop();
                const oldest = glQueue.shift();
                glQueuedFrames = Math.max(0, glQueuedFrames - (oldest.repeats || 1));
                await harvestWebGlPendingObj(oldest);
                if (aborted || pushError) return false;
            }
            if (glFreeSlots.length === 0) {
                return false;
            }

            const rawFmt = vf.format === null || vf.format === undefined ? 'null' : String(vf.format);
            const slot = glFreeSlots.shift();
            try {
                ctx.pixelStorei(ctx.UNPACK_FLIP_Y_WEBGL, false);
                if (glPackNv12) {
                    if (!ensureWebGlSrcTex(ctx, srcW, srcH, false)) {
                        glFreeSlots.push(slot);
                        await harvestWebGlPending();
                        webglDisabled = true;
                        return false;
                    }
                    ctx.activeTexture(ctx.TEXTURE0);
                    ctx.bindTexture(ctx.TEXTURE_2D, glSrcTex);
                    ctx.texSubImage2D(ctx.TEXTURE_2D, 0, 0, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, vf);
                    safeCloseVf(vf);
                    ctx.bindFramebuffer(ctx.FRAMEBUFFER, glFbo);
                    ctx.viewport(0, 0, glPackW, glPackH);
                    ctx.useProgram(glProg);
                    ctx.bindVertexArray(glVao);
                    ctx.drawArrays(ctx.TRIANGLES, 0, 3);
                    ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, glPbos[slot]);
                    ctx.readPixels(0, 0, glPackW, glPackH, ctx.RGBA, ctx.UNSIGNED_BYTE, 0);
                    ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, null);
                    ctx.flush();
                } else {
                    if (srcW === outW && srcH === outH) {
                        ctx.bindTexture(ctx.TEXTURE_2D, glTex);
                        ctx.texSubImage2D(ctx.TEXTURE_2D, 0, 0, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, vf);
                        safeCloseVf(vf);
                    } else {
                        if (!ensureWebGlSrcTex(ctx, srcW, srcH, true)) {
                            glFreeSlots.push(slot);
                            await harvestWebGlPending();
                            webglDisabled = true;
                            return false;
                        }
                        ctx.bindTexture(ctx.TEXTURE_2D, glSrcTex);
                        ctx.texSubImage2D(ctx.TEXTURE_2D, 0, 0, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, vf);
                        safeCloseVf(vf);
                        ctx.bindFramebuffer(ctx.READ_FRAMEBUFFER, glSrcFbo);
                        ctx.bindFramebuffer(ctx.DRAW_FRAMEBUFFER, glFbo);
                        ctx.blitFramebuffer(0, 0, srcW, srcH, 0, 0, outW, outH, ctx.COLOR_BUFFER_BIT, ctx.LINEAR);
                    }
                    ctx.bindFramebuffer(ctx.READ_FRAMEBUFFER, glFbo);
                    ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, glPbos[slot]);
                    ctx.readPixels(0, 0, outW, outH, ctx.RGBA, ctx.UNSIGNED_BYTE, 0);
                    ctx.bindBuffer(ctx.PIXEL_PACK_BUFFER, null);
                    ctx.flush();
                }
                if (!modeReported) {
                    const errCode = ctx.getError();
                    if (errCode !== ctx.NO_ERROR) {
                        glFreeSlots.push(slot);
                        await harvestWebGlPending();
                        webglDisabled = true;
                        return false;
                    }
                    modeReported = true;
                    const tag = glPackNv12 ? `WebGL2-NV12(${rawFmt})` : `WebGL2-PBO(${rawFmt})`;
                    self.postMessage({ type: 'mode', pixFmtName: tag });
                }
                glQueue.push({ slot, repeats, nv12: glPackNv12 });
                glQueuedFrames += repeats;
                glSubmittedSinceYield += 1;
                return true;
            } catch (_) {
                glFreeSlots.push(slot);
                try { await harvestWebGlPending(); } catch (__) {}
                webglDisabled = true;
                return false;
            }
        };

        const appendCanvasFrame = async (vf, repeats) => {
            await harvestWebGlPending();
            if (activeMode === 1 && activeLen > 0 && !flushingWindow) {
                await flushActiveWindow();
            }
            if (aborted || pushError || !vf) return false;
            const ctx = ensureCanvas();
            if (!ctx) return false;

            ctx.drawImage(vf, 0, 0, outW, outH);
            const rawFmt = vf.format === null || vf.format === undefined ? 'null' : String(vf.format);
            safeCloseVf(vf);
            const rgba = ctx.getImageData(0, 0, outW, outH).data;
            if (!modeReported) {
                modeReported = true;
                self.postMessage({ type: 'mode', pixFmtName: `OffscreenCanvas(${rawFmt})` });
            }
            for (let rep = 0; rep < repeats && !aborted && !pushError; rep++) {
                ensureActiveCapacity(activeCursor + rgbaFrameBytes);
                activeBuf.set(rgba, activeCursor);
                activeCursor += rgbaFrameBytes;
                activeMode = 2;
                activeLen += 1;
                await maybeFlushActiveWindow(rgbaFrameBytes);
            }
            return true;
        };

        const emitSampledFrame = async (vf, repeats) => {
            try {
                if (!vf || repeats <= 0 || aborted || pushError) return;
                let ok = false;
                if ((preferSoftwareDecode || usingSoftwareFallback) && canUseDirectCopyTo(vf)) {
                    ok = await appendNativeFrame(vf, repeats);
                }
                if (!ok && !aborted && !pushError) {
                    ok = await enqueueWebGlFrame(vf, repeats);
                }
                if (!ok && !(preferSoftwareDecode || usingSoftwareFallback) && !aborted && !pushError && canUseDirectCopyTo(vf)) {
                    ok = await appendNativeFrame(vf, repeats);
                }
                if (!ok && !aborted && !pushError) {
                    ok = await appendCanvasFrame(vf, repeats);
                }
                if (!ok) {
                    if (!pushedAny && emittedCount === 0) {
                        decoderError = new Error('Worker lacks OffscreenCanvas and direct copyTo.');
                    }
                    return;
                }
                emittedCount += repeats;
                const nowMs = performance.now();
                if ((nowMs - lastProgMs) >= 150) {
                    lastProgMs = nowMs;
                    self.postMessage({ type: 'progress', decoded: emittedCount });
                }
            } finally {
                safeCloseVf(vf);
            }
        };

        let demuxEof = false;
        let seenKeyframe = false;
        let preKeySkipped = 0;
        let pendingPackets = [];
        let pktIdx = 0;
        let nextDemuxPromise = null;
        let nextDemuxReady = null;
        let usingSoftwareFallback = preferSoftwareDecode;
        let baseDecodeCap = usingSoftwareFallback ? 20 : 12;
        let dynamicDecodeCap = baseDecodeCap;
        let lastDecoderOutputMs = performance.now();
        let lastDecodeCapBumpMs = 0;
        let gopPackets = [];
        let decoder = null;

        const onDecodedFrame = (vf) => {
            if (aborted || pushError || decoderError || scheduledCount >= frameCount) {
                try { vf.close(); } catch (_) {}
                wake();
                return;
            }
            const rawTs = Number.isFinite(vf.timestamp) ? vf.timestamp : 0;
            if (baseTsUs === null) {
                baseTsUs = rawTs;
            }
            const curTsUs = Math.max(0, rawTs - baseTsUs);
            if (resumeFromTsUs >= 0) {
                if (curTsUs < resumeFromTsUs) {
                    try { vf.close(); } catch (_) {}
                    return;
                }
                resumeFromTsUs = -1;
            }
            if (!pendingSampleFrame) {
                pendingSampleFrame = vf;
                pendingSampleTsUs = curTsUs;
                wake();
                return;
            }
            const midpointUs = (pendingSampleTsUs + curTsUs) * 0.5;
            let repeats = 0;
            while (scheduledCount < frameCount) {
                const targetUs = (scheduledCount / outFps) * 1_000_000;
                if (targetUs <= midpointUs) {
                    repeats += 1;
                    scheduledCount += 1;
                } else {
                    break;
                }
            }
            lastEvaluatedTsUs = pendingSampleTsUs;
            if (repeats > 0) {
                frameQueue.push({ vf: pendingSampleFrame, repeats });
            } else {
                try { pendingSampleFrame.close(); } catch (_) {}
            }
            if (scheduledCount >= frameCount) {
                pendingSampleFrame = null;
                try { vf.close(); } catch (_) {}
            } else {
                pendingSampleFrame = vf;
                pendingSampleTsUs = curTsUs;
            }
            wake();
        };

        const createConfiguredDecoder = (cfgToUse) => {
            const dec = new VideoDecoder({
                output(vf) {
                    if (dec !== decoder) {
                        try { vf.close(); } catch (_) {}
                        return;
                    }
                    dynamicDecodeCap = baseDecodeCap;
                    lastDecoderOutputMs = performance.now();
                    onDecodedFrame(vf);
                },
                error(err) {
                    if (dec !== decoder) return;
                    if (!decoderError) {
                        decoderError = err || new Error('WebCodecs VideoDecoder error');
                    }
                    wake();
                }
            });
            if (typeof dec.addEventListener === 'function') {
                dec.addEventListener('dequeue', wake);
            }
            dec.configure(cfgToUse);
            return dec;
        };

        const fetchDemuxBatch = async () => {
            const resp = await fetch(`${demuxUrl}?maxPackets=128&maxBytes=8388608`, {
                method: 'GET',
                mode: 'cors',
                credentials: 'omit'
            });
            if (!resp.ok) {
                throw new Error(`Loopback demux HTTP ${resp.status}`);
            }
            const rawBatch = await resp.arrayBuffer();
            return parseDemuxBatch(rawBatch);
        };

        const maybePrefetchDemux = () => {
            if (demuxEof || nextDemuxPromise || nextDemuxReady || aborted || pushError || decoderError) {
                return;
            }
            if ((pendingPackets.length - pktIdx) <= 48) {
                nextDemuxPromise = fetchDemuxBatch().then((parsed) => {
                    nextDemuxReady = parsed;
                    nextDemuxPromise = null;
                    wake();
                }).catch((err) => {
                    nextDemuxPromise = null;
                    if (!pushError) pushError = err;
                    wake();
                });
            }
        };

        const swapPrefetchedDemux = () => {
            if (pktIdx < pendingPackets.length || !nextDemuxReady) {
                return false;
            }
            const parsed = nextDemuxReady;
            nextDemuxReady = null;
            pendingPackets = parsed.packets;
            pktIdx = 0;
            if (parsed.eof || pendingPackets.length === 0) {
                demuxEof = parsed.eof;
            }
            return true;
        };

        const decodePacketInto = (dec, pkt, isKey) => {
            const chunkInit = {
                type: isKey ? 'key' : 'delta',
                timestamp: Math.round(pkt.ptsUs),
                data: pkt.data
            };
            if (pkt.durUs > 0) {
                chunkInit.duration = Math.round(pkt.durUs);
            }
            dec.decode(new EncodedVideoChunk(chunkInit));
        };

        const feedDecoder = () => {
            let fedAny = false;
            const targetCap = batchCapForMode(activeMode || 1);
            while (!aborted && !decoderError && !pushError && decoder && decoder.state === 'configured') {
                if (scheduledCount >= frameCount) {
                    break;
                }
                if (frameQueue.length >= 3) {
                    break;
                }
                if (slotInFlight[activeSlot] && activeLen >= targetCap) {
                    break;
                }
                if ((decoder.decodeQueueSize + frameQueue.length) >= dynamicDecodeCap) {
                    break;
                }
                if (pktIdx >= pendingPackets.length) {
                    if (!swapPrefetchedDemux()) {
                        break;
                    }
                    if (pendingPackets.length === 0) {
                        break;
                    }
                }
                const pkt = pendingPackets[pktIdx++];
                let isKey = Boolean(pkt.isKeyframe);
                if (!seenKeyframe) {
                    if (isKey) {
                        seenKeyframe = true;
                    } else if (preKeySkipped < 16) {
                        preKeySkipped += 1;
                        continue;
                    } else {
                        isKey = true;
                        seenKeyframe = true;
                    }
                }
                if (isKey) {
                    gopPackets = [{ isKeyframe: true, ptsUs: pkt.ptsUs, durUs: pkt.durUs, data: pkt.data }];
                } else if (gopPackets.length > 0 && gopPackets.length < 360) {
                    gopPackets.push(pkt);
                }
                decodePacketInto(decoder, pkt, isKey);
                fedAny = true;
            }
            maybePrefetchDemux();
            return fedAny;
        };

        const drainDecodedQueue = async (skipEndFlush = false) => {
            if (drainingDecoded) return;
            drainingDecoded = true;
            try {
                while (frameQueue.length > 0 && !aborted && !pushError && !decoderError) {
                    const item = frameQueue.shift();
                    if (!item || !item.vf) continue;
                    if (emittedCount >= frameCount) {
                        try { item.vf.close(); } catch (_) {}
                        continue;
                    }
                    await emitSampledFrame(item.vf, item.repeats);
                    if (!skipEndFlush) {
                        feedDecoder();
                    }
                }
            } finally {
                drainingDecoded = false;
            }
        };

        const tryRecoverWithSoftwareDecoder = async () => {
            if (usingSoftwareFallback || aborted || pushError) {
                return false;
            }
            if (gopPackets.length === 0 || !gopPackets[0].isKeyframe) {
                return false;
            }
            let swSup = null;
            try {
                swSup = await VideoDecoder.isConfigSupported({
                    ...decoderConfig,
                    hardwareAcceleration: 'prefer-software'
                });
            } catch (_) {
                swSup = null;
            }
            if (!swSup || !swSup.supported || !swSup.config) {
                return false;
            }

            await drainDecodedQueue(true);

            const prevDec = decoder;
            decoder = null;
            if (prevDec) {
                try {
                    if (prevDec.state !== 'closed') prevDec.close();
                } catch (_) {}
            }
            while (frameQueue.length > 0) {
                const leftover = frameQueue.shift();
                if (leftover) {
                    scheduledCount = Math.max(emittedCount, scheduledCount - (leftover.repeats || 0));
                    if (leftover.vf) {
                        try { leftover.vf.close(); } catch (_) {}
                    }
                }
            }

            const resumePoint = pendingSampleFrame
                ? pendingSampleTsUs
                : (lastEvaluatedTsUs >= 0 ? lastEvaluatedTsUs + 1 : -1);
            closePendingSampleFrame();

            usingSoftwareFallback = true;
            baseDecodeCap = 20;
            dynamicDecodeCap = 20;
            decoderError = null;
            resumeFromTsUs = resumePoint;
            lastDecoderOutputMs = performance.now();

            try {
                decoder = createConfiguredDecoder(swSup.config);
                self.postMessage({ type: 'mode', pixFmtName: 'CPU-Fallback' });
                for (let i = 0; i < gopPackets.length && !aborted && !decoderError && !pushError; i++) {
                    while ((decoder.decodeQueueSize >= 8 || frameQueue.length >= 2) && !aborted && !decoderError) {
                        await drainDecodedQueue();
                        if (decoder.decodeQueueSize >= 8 || frameQueue.length >= 2) {
                            await waitForSignal(10);
                        }
                    }
                    if (aborted || decoderError || pushError) break;
                    decodePacketInto(decoder, gopPackets[i], i === 0);
                }
                lastDecoderOutputMs = performance.now();
                await drainDecodedQueue();
                return !decoderError;
            } catch (_) {
                return false;
            }
        };

        try {
            decoder = createConfiguredDecoder(decoderConfig);
            lastDecoderOutputMs = performance.now();

            let eofIdleTicks = 0;
            while (!aborted && !pushError && emittedCount < frameCount) {
                if (decoderError) {
                    const recovered = await tryRecoverWithSoftwareDecoder();
                    if (!recovered) break;
                }
                if (!decoder || decoder.state !== 'configured') {
                    decoderError = decoderError || new Error('WebCodecs VideoDecoder closed unexpectedly');
                    const recovered = await tryRecoverWithSoftwareDecoder();
                    if (!recovered) break;
                }

                const fedBefore = feedDecoder();
                await drainDecodedQueue();
                if (aborted || pushError || emittedCount >= frameCount) break;
                if (decoderError) continue;

                if (pktIdx >= pendingPackets.length && !demuxEof && !nextDemuxReady) {
                    maybePrefetchDemux();
                    if (nextDemuxPromise && frameQueue.length === 0) {
                        await nextDemuxPromise;
                        lastDecoderOutputMs = performance.now();
                    }
                }

                const fedAfter = feedDecoder();
                await drainDecodedQueue();
                if (aborted || pushError || emittedCount >= frameCount) break;
                if (decoderError) continue;

                const targetCap = batchCapForMode(activeMode || 1);
                const anyInFlight = hasAnyInFlightPush();
                const backpressured = Boolean(slotInFlight[activeSlot]) && activeLen >= targetCap;
                const nowCheckMs = performance.now();
                if (
                    !fedBefore &&
                    !fedAfter &&
                    frameQueue.length === 0 &&
                    scheduledCount < frameCount &&
                    !backpressured &&
                    (pktIdx < pendingPackets.length || nextDemuxReady) &&
                    decoder &&
                    decoder.state === 'configured' &&
                    decoder.decodeQueueSize < 24 &&
                    (nowCheckMs - lastDecoderOutputMs) >= 10 &&
                    (nowCheckMs - lastDecodeCapBumpMs) >= 10
                ) {
                    lastDecodeCapBumpMs = nowCheckMs;
                    dynamicDecodeCap = Math.min(24, Math.max(dynamicDecodeCap, decoder.decodeQueueSize) + 4);
                    if (feedDecoder()) {
                        await drainDecodedQueue();
                        continue;
                    }
                }

                if (
                    anyInFlight ||
                    backpressured ||
                    (nextDemuxPromise && pktIdx >= pendingPackets.length)
                ) {
                    lastDecoderOutputMs = performance.now();
                }

                const allFed = (demuxEof && pktIdx >= pendingPackets.length && !nextDemuxReady) || scheduledCount >= frameCount;
                if (allFed && frameQueue.length === 0) {
                    if (scheduledCount >= frameCount || !decoder || decoder.decodeQueueSize === 0 || eofIdleTicks >= 40) {
                        break;
                    }
                    eofIdleTicks += 1;
                    await waitForSignal(20);
                    continue;
                }
                eofIdleTicks = 0;

                if (
                    !allFed &&
                    frameQueue.length === 0 &&
                    !anyInFlight &&
                    !backpressured &&
                    (performance.now() - lastDecoderOutputMs) > 2500
                ) {
                    const recovered = await tryRecoverWithSoftwareDecoder();
                    if (recovered) {
                        continue;
                    }
                    decoderError = new Error('WebCodecs VideoDecoder stalled waiting for hardware output');
                    break;
                }

                if (!fedBefore && !fedAfter && frameQueue.length === 0) {
                    await waitForSignal(15);
                }
            }

            if (!aborted && !decoderError && !pushError && emittedCount < frameCount) {
                if (decoder && decoder.state === 'configured' && scheduledCount < frameCount) {
                    await Promise.race([
                        decoder.flush().catch(() => {}),
                        new Promise((resolve) => setTimeout(resolve, 1500))
                    ]);
                }
                if (pendingSampleFrame && scheduledCount < frameCount) {
                    const rem = frameCount - scheduledCount;
                    scheduledCount = frameCount;
                    const tailVf = pendingSampleFrame;
                    pendingSampleFrame = null;
                    frameQueue.push({ vf: tailVf, repeats: rem });
                }
                await drainDecodedQueue();
            }

            if (!aborted && !decoderError && !pushError) {
                await harvestWebGlPending();
                await flushActiveWindow();
            }
            for (let i = 0; i < BUF_POOL_LEN; i++) {
                while (slotInFlight[i]) {
                    await slotInFlight[i];
                    slotInFlight[i] = null;
                }
            }

            if (decoderError) {
                if (!pushedAny && emittedCount === 0) {
                    self.postMessage({ type: 'done', completed: false, fellBack: true });
                    return;
                }
                throw decoderError;
            }
            if (pushError) {
                throw pushError;
            }
            if (!pushedAny && emittedCount === 0 && !aborted) {
                self.postMessage({ type: 'done', completed: false, fellBack: true });
                return;
            }
            self.postMessage({ type: 'done', completed: true, fellBack: false });
        } finally {
            glQueue = [];
            glQueuedFrames = 0;
            if (gl) {
                if (glPbos) {
                    for (let i = 0; i < glPbos.length; i++) {
                        try { gl.deleteBuffer(glPbos[i]); } catch (_) {}
                    }
                    glPbos = null;
                }
                if (glVao) {
                    try { gl.deleteVertexArray(glVao); } catch (_) {}
                    glVao = null;
                }
                if (glProg) {
                    try { gl.deleteProgram(glProg); } catch (_) {}
                    glProg = null;
                }
                if (glVs) {
                    try { gl.deleteShader(glVs); } catch (_) {}
                    glVs = null;
                }
                if (glFs) {
                    try { gl.deleteShader(glFs); } catch (_) {}
                    glFs = null;
                }
                if (glSrcTex) {
                    try { gl.deleteTexture(glSrcTex); } catch (_) {}
                    glSrcTex = null;
                }
                if (glSrcFbo) {
                    try { gl.deleteFramebuffer(glSrcFbo); } catch (_) {}
                    glSrcFbo = null;
                }
                if (glTex) {
                    try { gl.deleteTexture(glTex); } catch (_) {}
                    glTex = null;
                }
                if (glFbo) {
                    try { gl.deleteFramebuffer(glFbo); } catch (_) {}
                    glFbo = null;
                }
                gl = null;
            }
            closePendingSampleFrame();
            while (frameQueue.length > 0) {
                const item = frameQueue.shift();
                if (item && item.vf) {
                    try { item.vf.close(); } catch (_) {}
                }
            }
            try {
                if (decoder && decoder.state !== 'closed') {
                    decoder.close();
                }
            } catch (_) {}
        }
    };

    self.onmessage = (ev) => {
        const msg = ev && ev.data ? ev.data : {};
        if (msg.type === 'abort') {
            aborted = true;
            return;
        }
        if (msg.type === 'start') {
            runStream(msg.config).catch((err) => {
                self.postMessage({
                    type: 'error',
                    message: err && err.message ? String(err.message) : String(err || 'WebCodecs worker error')
                });
            });
        }
    };
}

function _tmRunWebCodecsWorker({
    demuxUrl,
    uploadUrl,
    jobId,
    decoderConfig,
    outW,
    outH,
    outFps,
    frameCount,
    windowBudget,
    preferBt601 = false,
    shouldAbort,
    onDecodedProgress,
    onModeDetected
}) {
    if (typeof Worker !== 'function' || !demuxUrl || !uploadUrl) {
        return Promise.resolve({ completed: false, fellBack: true });
    }
    return new Promise((resolve, reject) => {
        let workerUrl = null;
        let worker = null;
        let settled = false;
        let abortTimer = null;
        let abortSent = false;

        const cleanup = () => {
            if (abortTimer !== null) {
                clearInterval(abortTimer);
                abortTimer = null;
            }
            if (worker) {
                try { worker.terminate(); } catch (_) {}
                worker = null;
            }
            if (workerUrl) {
                try { URL.revokeObjectURL(workerUrl); } catch (_) {}
                workerUrl = null;
            }
        };

        const finish = (err, res) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve(res);
        };

        try {
            const src = `(${_tmWebCodecsWorkerMain.toString()})();`;
            const blob = new Blob([src], { type: 'application/javascript' });
            workerUrl = URL.createObjectURL(blob);
            worker = new Worker(workerUrl);
        } catch (_) {
            finish(null, { completed: false, fellBack: true });
            return;
        }

        worker.onmessage = (ev) => {
            const msg = ev && ev.data ? ev.data : {};
            if (msg.type === 'progress') {
                onDecodedProgress(Number(msg.decoded) || 0);
            } else if (msg.type === 'mode') {
                if (typeof onModeDetected === 'function' && msg.pixFmtName) {
                    onModeDetected(String(msg.pixFmtName));
                }
            } else if (msg.type === 'done') {
                finish(null, {
                    completed: Boolean(msg.completed),
                    fellBack: Boolean(msg.fellBack)
                });
            } else if (msg.type === 'error') {
                finish(new Error(msg.message || 'WebCodecs worker error'));
            }
        };

        worker.onerror = () => {
            finish(null, { completed: false, fellBack: true });
        };

        abortTimer = setInterval(() => {
            if (!abortSent && shouldAbort()) {
                abortSent = true;
                try { worker.postMessage({ type: 'abort' }); } catch (_) {}
            }
        }, 120);

        worker.postMessage({
            type: 'start',
            config: {
                demuxUrl,
                uploadUrl,
                jobId,
                decoderConfig,
                outW,
                outH,
                outFps,
                frameCount,
                windowBudget,
                preferBt601: Boolean(preferBt601)
            }
        });
    });
}

async function _tmRunWebCodecsStream({
    demuxId,
    decoderConfig,
    outW,
    outH,
    outFps,
    frameCount,
    frameByteLen,
    windowBudget,
    packetHeaderLen,
    pushWindowToRust,
    shouldAbort,
    onDecodedProgress
}) {
    const effBudget = Math.min(windowBudget, 64 * 1024 * 1024);
    const maxCap = frameByteLen >= 2 * 1024 * 1024 ? 6 : 32;
    const maxWindowFrames = Math.max(
        2,
        Math.min(maxCap, Math.floor(effBudget / Math.max(1, frameByteLen)))
    );
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false }) || canvas.getContext('2d');

    const hdrLen = Math.max(0, Number(packetHeaderLen) || 0);
    const bufA = new Uint8Array(hdrLen + maxWindowFrames * frameByteLen);
    const bufB = new Uint8Array(hdrLen + maxWindowFrames * frameByteLen);
    let activeBuf = bufA;
    let activeWinStart = 0;
    let activeLen = 0;
    let inFlightPush = null;
    let pushError = null;
    let pushedAny = false;

    const frameQueue = [];
    let decoderError = null;
    let wakeResolve = null;
    const wake = () => {
        if (wakeResolve) {
            const fn = wakeResolve;
            wakeResolve = null;
            fn();
        }
    };
    const waitForSignal = (timeoutMs = 80) => new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = () => {
            if (done) return;
            done = true;
            if (timer !== null) clearTimeout(timer);
            if (wakeResolve === finish) wakeResolve = null;
            resolve();
        };
        wakeResolve = finish;
        timer = setTimeout(finish, timeoutMs);
    });

    const flushActiveWindow = async () => {
        if (activeLen === 0) return;
        if (inFlightPush) {
            await inFlightPush;
            inFlightPush = null;
        }
        if (pushError || shouldAbort()) return;
        const sendBuf = activeBuf;
        const sendStart = activeWinStart;
        const sendLen = activeLen;
        activeBuf = activeBuf === bufA ? bufB : bufA;
        activeWinStart += sendLen;
        activeLen = 0;
        pushedAny = true;
        inFlightPush = pushWindowToRust(sendStart, sendLen, sendBuf).catch((err) => {
            if (!pushError) pushError = err;
        });
    };

    let baseTsUs = null;
    let heldFrame = null;
    let heldTsUs = 0;
    let heldRgba = null;
    let emittedCount = 0;
    let lastYieldMs = performance.now();

    const ensureHeldRgba = () => {
        if (!heldRgba && heldFrame) {
            ctx.drawImage(heldFrame, 0, 0, outW, outH);
            heldRgba = ctx.getImageData(0, 0, outW, outH).data;
        }
        return heldRgba;
    };

    const emitHeldOnce = async () => {
        const rgba = ensureHeldRgba();
        if (!rgba) return;
        activeBuf.set(rgba, hdrLen + activeLen * frameByteLen);
        activeLen += 1;
        emittedCount += 1;
        onDecodedProgress(emittedCount);
        if (activeLen >= maxWindowFrames) {
            await flushActiveWindow();
        }
        if ((performance.now() - lastYieldMs) >= 45) {
            lastYieldMs = performance.now();
            await _tmYieldFast();
        }
    };

    const drainDecodedQueue = async () => {
        while (frameQueue.length > 0 && !shouldAbort() && !pushError && !decoderError) {
            const vf = frameQueue.shift();
            if (emittedCount >= frameCount) {
                try { vf.close(); } catch (_) {}
                continue;
            }
            const rawTs = Number.isFinite(vf.timestamp) ? vf.timestamp : 0;
            if (baseTsUs === null) {
                baseTsUs = rawTs;
            }
            const curTsUs = Math.max(0, rawTs - baseTsUs);

            if (!heldFrame) {
                heldFrame = vf;
                heldTsUs = curTsUs;
                heldRgba = null;
                continue;
            }

            const midpointUs = (heldTsUs + curTsUs) * 0.5;
            while (emittedCount < frameCount && !shouldAbort() && !pushError) {
                const targetUs = (emittedCount / outFps) * 1_000_000;
                if (targetUs <= midpointUs) {
                    await emitHeldOnce();
                } else {
                    break;
                }
            }

            try { heldFrame.close(); } catch (_) {}
            heldFrame = vf;
            heldTsUs = curTsUs;
            heldRgba = null;
        }
    };

    const decoder = new VideoDecoder({
        output(vf) {
            frameQueue.push(vf);
            wake();
        },
        error(err) {
            if (!decoderError) {
                decoderError = err || new Error('WebCodecs VideoDecoder error');
            }
            wake();
        }
    });
    if (typeof decoder.addEventListener === 'function') {
        decoder.addEventListener('dequeue', wake);
    }

    try {
        decoder.configure(decoderConfig);

        let demuxEof = false;
        let seenKeyframe = false;
        let preKeySkipped = 0;
        let pendingPackets = [];
        let pktIdx = 0;

        while (!shouldAbort() && !decoderError && !pushError && emittedCount < frameCount) {
            await drainDecodedQueue();
            if (shouldAbort() || decoderError || pushError || emittedCount >= frameCount) break;

            if (pktIdx >= pendingPackets.length && !demuxEof) {
                const rawBatch = await api.readVideoDemuxPackets({
                    demuxId,
                    maxPackets: 128,
                    maxBytes: 8 * 1024 * 1024
                });
                const parsed = _tmParseDemuxBatch(rawBatch);
                pendingPackets = parsed.packets;
                pktIdx = 0;
                if (parsed.eof || pendingPackets.length === 0) {
                    demuxEof = parsed.eof;
                }
            }

            let fedAny = false;
            while (
                pktIdx < pendingPackets.length &&
                decoder.state === 'configured' &&
                decoder.decodeQueueSize < (frameQueue.length === 0 ? 20 : 8) &&
                frameQueue.length < 3 &&
                !shouldAbort() &&
                !decoderError
            ) {
                const pkt = pendingPackets[pktIdx++];
                let isKey = Boolean(pkt.isKeyframe);
                if (!seenKeyframe) {
                    if (isKey) {
                        seenKeyframe = true;
                    } else if (preKeySkipped < 16) {
                        preKeySkipped += 1;
                        continue;
                    } else {
                        isKey = true;
                        seenKeyframe = true;
                    }
                }
                const chunkInit = {
                    type: isKey ? 'key' : 'delta',
                    timestamp: Math.round(pkt.ptsUs),
                    data: pkt.data
                };
                if (pkt.durUs > 0) {
                    chunkInit.duration = Math.round(pkt.durUs);
                }
                decoder.decode(new EncodedVideoChunk(chunkInit));
                fedAny = true;
            }

            await drainDecodedQueue();

            if (demuxEof && pktIdx >= pendingPackets.length) {
                break;
            }
            if (!fedAny && frameQueue.length === 0) {
                await waitForSignal(60);
            }
        }

        if (!shouldAbort() && !decoderError && !pushError && emittedCount < frameCount) {
            if (decoder.state === 'configured') {
                await decoder.flush();
            }
            await drainDecodedQueue();
            while (heldFrame && emittedCount < frameCount && !shouldAbort() && !pushError) {
                await emitHeldOnce();
            }
        }

        if (!shouldAbort() && !decoderError && !pushError) {
            await flushActiveWindow();
        }
        if (inFlightPush) {
            await inFlightPush;
            inFlightPush = null;
        }

        if (decoderError) {
            if (!pushedAny && emittedCount === 0) {
                return { completed: false, fellBack: true };
            }
            throw decoderError;
        }
        if (pushError) {
            throw pushError;
        }
        if (!pushedAny && emittedCount === 0 && !shouldAbort()) {
            return { completed: false, fellBack: true };
        }
        return { completed: true, fellBack: false };
    } finally {
        if (heldFrame) {
            try { heldFrame.close(); } catch (_) {}
            heldFrame = null;
        }
        while (frameQueue.length > 0) {
            const vf = frameQueue.shift();
            try { vf.close(); } catch (_) {}
        }
        try {
            if (decoder.state !== 'closed') {
                decoder.close();
            }
        } catch (_) {}
    }
}

function _tmBuildLoopbackAudioUrl(loopbackUrl, stageId) {
    if (typeof loopbackUrl !== 'string' || !loopbackUrl.startsWith('http://127.0.0.1:') || !stageId) {
        return null;
    }
    const ingestIdx = loopbackUrl.indexOf('/ingest/');
    if (ingestIdx > 0) {
        const origin = loopbackUrl.slice(0, ingestIdx);
        const token = loopbackUrl.slice(ingestIdx + 8).split('/')[0];
        return token ? `${origin}/audio/${token}/${encodeURIComponent(stageId)}` : null;
    }
    const demuxIdx = loopbackUrl.indexOf('/demux/');
    if (demuxIdx > 0) {
        const origin = loopbackUrl.slice(0, demuxIdx);
        const token = loopbackUrl.slice(demuxIdx + 7).split('/')[0];
        return token ? `${origin}/audio/${token}/${encodeURIComponent(stageId)}` : null;
    }
    return null;
}

async function _tmStartStreamingVideoJob(args) {
    if (
        args &&
        args.audioStageId &&
        typeof window !== 'undefined' &&
        window.__TAURI__ &&
        window.__TAURI__.core &&
        typeof window.__TAURI__.core.invoke === 'function'
    ) {
        try {
            return await window.__TAURI__.core.invoke('start_streaming_video_convert_job', {
                jobName: args.jobName,
                width: args.width,
                height: args.height,
                fps: args.fps,
                frameCount: args.frameCount,
                audioWavBytes: null,
                audioStageId: args.audioStageId,
                options: args.options,
                destLocation: args.destLocation,
                overwrite: !!args.overwrite,
                expectedDestGeneration: args.expectedDestGeneration ?? null,
                sourcePaneId: args.sourcePaneId ?? null
            });
        } catch (rawErr) {
            let obj = rawErr;
            if (typeof rawErr === 'string' && rawErr.trim().startsWith('{')) {
                try {
                    obj = JSON.parse(rawErr);
                } catch (_) {
                    obj = rawErr;
                }
            }
            const err = new Error(formatBridgeError(obj));
            err.code = (obj && typeof obj === 'object' && obj.code) ? obj.code : 'invokeError';
            err.details = (obj && typeof obj === 'object') ? obj.details : rawErr;
            err.raw = rawErr;
            throw err;
        }
    }
    return api.startStreamingVideoConvertJob(args);
}

async function _tmRunHtml5VideoItem(task, rt, {
    target,
    fileName,
    fileIndex,
    totalFiles,
    options,
    destLocation,
    overwrite,
    expectedDestGeneration,
    sourcePaneId
}) {
    let sessionId = null;
    let demuxId = null;
    let streamJobId = null;
    let inputFinalized = false;
    const videoPool = [];

    try {
        task.fileIndex = fileIndex;
        task.fileCount = totalFiles;
        task.fileName = fileName;
        task.phase = 'preparing';
        task.outputBytes = 0;
        task.encodeFps = null;
        _tmNotifyUiChange({ immediateBroadcast: false });

        // Probe pure-Rust sequential container demuxer + WebCodecs GPU decoder capability up front
        let demuxInfo = null;
        let webCodecsConfig = null;
        if (typeof api.openVideoDemuxSession === 'function') {
            try {
                const opened = await api.openVideoDemuxSession({ target });
                if (opened && opened.demuxId) {
                    demuxId = String(opened.demuxId);
                    demuxInfo = opened;
                    webCodecsConfig = await _tmProbeWebCodecsConfig(opened);
                    if (!webCodecsConfig) {
                        api.closeVideoDemuxSession({ demuxId }).catch(() => {});
                        demuxId = null;
                    }
                }
            } catch (_) {
                demuxId = null;
                demuxInfo = null;
                webCodecsConfig = null;
            }
        }

        let streamUrl = null;
        let sessionInfo = null;
        let sessionUploadUrl = null;
        const ensureStreamUrl = async () => {
            if (streamUrl) return streamUrl;
            const session = await api.openVideoSession({ target });
            sessionId = session && session.sessionId ? session.sessionId : null;
            sessionInfo = session && session.info ? session.info : null;
            streamUrl = session && session.streamUrl ? session.streamUrl : null;
            if (session && typeof session.uploadUrl === 'string' && session.uploadUrl.startsWith('http://127.0.0.1:')) {
                sessionUploadUrl = session.uploadUrl;
            }
            if (!streamUrl) {
                throw new Error(t('vv_load_error'));
            }
            return streamUrl;
        };

        let primaryVideo = null;
        const demuxHasFullMeta = Boolean(
            demuxId &&
            webCodecsConfig &&
            demuxInfo &&
            Number(demuxInfo.codedWidth) > 0 &&
            Number(demuxInfo.codedHeight) > 0 &&
            Number(demuxInfo.durationMs) > 0
        );

        let srcW = 320;
        let srcH = 240;
        let durSec = 1;
        if (demuxHasFullMeta) {
            srcW = Number(demuxInfo.codedWidth);
            srcH = Number(demuxInfo.codedHeight);
            durSec = Number(demuxInfo.durationMs) / 1000;
        } else {
            const url = await ensureStreamUrl();
            const primary = _tmCreateOffscreenVideo(url, fileName, demuxId && webCodecsConfig ? 'metadata' : 'auto');
            await primary.readyPromise;
            const pv = primary.videoEl;
            srcW = pv.videoWidth || (demuxInfo && Number(demuxInfo.codedWidth)) || 320;
            srcH = pv.videoHeight || (demuxInfo && Number(demuxInfo.codedHeight)) || 240;
            durSec = Number.isFinite(pv.duration) && pv.duration > 0
                ? pv.duration
                : ((demuxInfo && Number(demuxInfo.durationMs) > 0) ? (Number(demuxInfo.durationMs) / 1000) : 1);
            if (demuxId && webCodecsConfig) {
                try {
                    pv.pause();
                    pv.removeAttribute('src');
                    pv.load();
                } catch (_) {}
            } else {
                primaryVideo = pv;
                videoPool.push(pv);
            }
        }

        const outFps = Number(options.targetFps) > 0 ? Number(options.targetFps) : 15;
        const reqW = Number(options.targetWidth) > 0 ? Math.round(Number(options.targetWidth)) : 0;
        const reqH = Number(options.targetHeight) > 0 ? Math.round(Number(options.targetHeight)) : 0;
        let rawW = srcW;
        let rawH = srcH;
        if (reqW > 0 && reqH > 0) {
            rawW = reqW;
            rawH = reqH;
        } else if (reqW > 0) {
            rawW = reqW;
            rawH = Math.max(2, Math.round((reqW * srcH) / Math.max(1, srcW)));
        } else if (reqH > 0) {
            rawH = reqH;
            rawW = Math.max(2, Math.round((reqH * srcW) / Math.max(1, srcH)));
        }
        const { outW, outH } = _tmAlignVideoDims(rawW, rawH, options.outputFormat);
        const frameCount = Math.max(1, Math.round(durSec * outFps));

        let audioWavBytes = null;
        if (!options.stripAudio) {
            try {
                const availRam = demuxInfo && Number(demuxInfo.availableRamBytes) > 0
                    ? Number(demuxInfo.availableRamBytes)
                    : 0;
                const audioFetchCap = availRam > 0
                    ? Math.max(256 * 1024 * 1024, Math.min(768 * 1024 * 1024, Math.floor(availRam * 0.08)))
                    : 256 * 1024 * 1024;
                const knownSize = (demuxInfo && Number(demuxInfo.sourceSizeBytes) > 0)
                    ? Number(demuxInfo.sourceSizeBytes)
                    : (sessionInfo && Number(sessionInfo.fileSize) > 0 ? Number(sessionInfo.fileSize) : 0);
                if (knownSize === 0 || knownSize <= audioFetchCap) {
                    const url = await ensureStreamUrl();
                    const ab = await _tmFetchFullStreamBytes(
                        url,
                        () => Boolean(rt.localCancelFlag),
                        audioFetchCap
                    );
                    if (ab && ab.byteLength > 0 && !rt.localCancelFlag) {
                        const actx = _tmEnsureAudioContext();
                        const decoded = await actx.decodeAudioData(ab);
                        audioWavBytes = _tmEncodeAudioBufferToWav(decoded);
                    }
                }
            } catch (audioErr) {
                console.warn('[task_manager] HTML5 audio extraction skipped:', audioErr);
            }
        }

        if (rt.localCancelFlag) {
            return { status: 'cancelled', createdNames: [], failed: [] };
        }

        const frameByteLen = outW * outH * 4;
        const baseFilePct = (fileIndex / totalFiles) * 100;
        const filePctSpan = 100 / totalFiles;

        // Bind backend event listener BEFORE launching streaming encoder so no events are missed
        let backendSettled = false;
        let backendResult = null;
        let backendEncodedFrames = 0;
        let resolveBackend = null;
        const backendWaitPromise = new Promise((resolve) => {
            resolveBackend = resolve;
        });

        const finishBackend = (res) => {
            if (backendSettled) return;
            backendSettled = true;
            backendResult = res;
            rt.onBackendEvent = null;
            rt.backendJobId = null;
            resolveBackend(res);
        };

        rt.backendJobId = null;
        rt.onBackendEvent = (payload) => {
            if (streamJobId && payload.jobId && payload.jobId !== streamJobId) return;
            const localPct = Math.max(0, Math.min(100, Number(payload.percent) || 0));
            const encFrame = Number(payload.frame || 0);
            if (encFrame > backendEncodedFrames) {
                backendEncodedFrames = encFrame;
            }
            task.fileIndex = fileIndex;
            task.fileCount = totalFiles;
            task.fileName = (payload.fileName && String(payload.fileName)) ? String(payload.fileName) : fileName;
            task.frame = encFrame;
            task.totalFrames = Number(payload.totalFrames || frameCount);
            task.phase = String(payload.phase || 'encoding');
            task.percent = baseFilePct + (localPct / 100) * filePctSpan;
            task.etaSecs = (payload.etaSecs !== null && payload.etaSecs !== undefined) ? Number(payload.etaSecs) : null;
            if (payload.encodeFps !== null && payload.encodeFps !== undefined && Number(payload.encodeFps) > 0) {
                task.encodeFps = Number(payload.encodeFps);
            }
            if (payload.outputBytes !== null && payload.outputBytes !== undefined && Number(payload.outputBytes) >= 0) {
                task.outputBytes = Number(payload.outputBytes);
            }
            if (typeof payload.previewDataUrl === 'string' && payload.previewDataUrl.startsWith('data:image/')) {
                task.previewDataUrl = payload.previewDataUrl;
            }

            const st = String(payload.status || 'running');
            if (st === 'done' || st === 'cancelled' || st === 'error') {
                finishBackend({
                    status: st,
                    createdNames: Array.isArray(payload.createdNames) ? payload.createdNames : [],
                    failed: Array.isArray(payload.failed) ? payload.failed : [],
                    error: payload.error || null
                });
                return;
            }
            _tmNotifyUiChange({ immediateBroadcast: false });
        };

        const streamOptions = {
            ...options,
            targetWidth: outW,
            targetHeight: outH
        };

        let audioStageId = null;
        let ipcAudioWavBytes = audioWavBytes;
        if (ipcAudioWavBytes && ipcAudioWavBytes.byteLength > 0 && !rt.localCancelFlag) {
            const loopbackHint = sessionUploadUrl || (demuxInfo && demuxInfo.demuxUrl) || null;
            const candidateStageId = `aud-${Date.now()}-${++_tmSeq}`;
            const audioStageUrl = _tmBuildLoopbackAudioUrl(loopbackHint, candidateStageId);
            if (audioStageUrl) {
                try {
                    const wavView = ipcAudioWavBytes instanceof Uint8Array
                        ? ipcAudioWavBytes
                        : (ArrayBuffer.isView(ipcAudioWavBytes)
                            ? new Uint8Array(ipcAudioWavBytes.buffer, ipcAudioWavBytes.byteOffset, ipcAudioWavBytes.byteLength)
                            : new Uint8Array(ipcAudioWavBytes));
                    const audResp = await fetch(audioStageUrl, {
                        method: 'POST',
                        body: wavView,
                        mode: 'cors',
                        credentials: 'omit'
                    });
                    await audResp.arrayBuffer();
                    if (audResp.ok) {
                        audioStageId = candidateStageId;
                        ipcAudioWavBytes = null;
                    }
                } catch (_) {
                    audioStageId = null;
                }
            }
        }

        if (rt.localCancelFlag) {
            return { status: 'cancelled', createdNames: [], failed: [] };
        }

        const startRes = await _tmStartStreamingVideoJob({
            jobName: fileName,
            width: outW,
            height: outH,
            fps: outFps,
            frameCount,
            audioWavBytes: ipcAudioWavBytes,
            audioStageId,
            options: streamOptions,
            destLocation,
            overwrite,
            expectedDestGeneration,
            sourcePaneId
        });
        streamJobId = startRes && startRes.jobId ? String(startRes.jobId) : null;
        if (!streamJobId) {
            finishBackend({
                status: 'error',
                createdNames: [],
                failed: [],
                error: t('vv_load_error')
            });
            return await backendWaitPromise;
        }
        if (!backendSettled) {
            rt.backendJobId = streamJobId;
            if (rt.localCancelFlag) {
                api.cancelVideoJob({ jobId: streamJobId }).catch(() => {});
            }
        }

        const windowBudget = Math.max(
            32 * 1024 * 1024,
            Math.min(128 * 1024 * 1024, Number(startRes && startRes.recommendedWindowBytes) || (32 * 1024 * 1024))
        );
        const ipcBatchCap = Math.max(
            1,
            Math.min(32, Math.floor((24 * 1024 * 1024) / Math.max(1, frameByteLen)))
        );
        const streamJobIdBytes = _tmEncodeUtf8(streamJobId);
        const packetHeaderLen = 24 + streamJobIdBytes.length;
        const uploadUrl = (startRes && typeof startRes.uploadUrl === 'string' && startRes.uploadUrl.startsWith('http://127.0.0.1:'))
            ? startRes.uploadUrl
            : null;
        let useTcpUpload = Boolean(uploadUrl);
        let tcpPushedCount = 0;

        let firstDecodeError = null;
        let lastUiMs = 0;
        const shouldAbort = () => Boolean(rt.localCancelFlag || backendSettled || firstDecodeError);

        const reportDecodedProgress = (decodedNow) => {
            if (backendEncodedFrames > 0) return;
            const nowMs = performance.now();
            if ((nowMs - lastUiMs) >= 80) {
                lastUiMs = nowMs;
                task.phase = 'decoding';
                task.frame = decodedNow;
                task.totalFrames = frameCount;
                _tmNotifyUiChange({ immediateBroadcast: false });
            }
        };

        const pushWindowToRust = async (winStart, winLen, winBuf) => {
            if (shouldAbort() || winLen <= 0) return;
            if (useTcpUpload && uploadUrl) {
                const bodyLen = packetHeaderLen + winLen * frameByteLen;
                _tmStampStreamPacketHeader(winBuf, streamJobIdBytes, winStart, winLen, outW, outH);
                const packetView = winBuf.subarray(0, bodyLen);
                try {
                    const resp = await fetch(uploadUrl, {
                        method: 'POST',
                        body: packetView,
                        mode: 'cors',
                        credentials: 'omit'
                    });
                    await resp.arrayBuffer();
                    if (resp.status === 410) {
                        return;
                    }
                    if (!resp.ok) {
                        throw new Error(`Loopback stream ingest HTTP ${resp.status}`);
                    }
                    tcpPushedCount += 1;
                    return;
                } catch (tcpErr) {
                    if (shouldAbort()) return;
                    if (tcpPushedCount > 0) {
                        throw tcpErr;
                    }
                    // Automatic seamless fallback to standard Tauri IPC if loopback POST is blocked
                    useTcpUpload = false;
                    if (task.details && typeof task.details.decoder === 'string') {
                        task.details.decoder = task.details.decoder.replace(' · TCP)', ' · IPC)');
                        _tmNotifyUiChange({ immediateBroadcast: false });
                    }
                }
            }
            for (let off = 0; off < winLen; off += ipcBatchCap) {
                if (shouldAbort()) return;
                const chunkLen = Math.min(ipcBatchCap, winLen - off);
                const slice = winBuf.subarray(
                    packetHeaderLen + off * frameByteLen,
                    packetHeaderLen + (off + chunkLen) * frameByteLen
                );
                await api.pushStreamingVideoFrames({
                    jobId: streamJobId,
                    startFrameIndex: winStart + off,
                    frameCount: chunkLen,
                    width: outW,
                    height: outH,
                    rgbaBytes: slice
                });
            }
        };

        // Fast path: zero-seek sequential GPU WebCodecs decoding driven by Rust container demuxer
        // Prefers a dedicated Web Worker with direct VideoFrame.copyTo() YUV over loopback TCP
        // so the main UI thread stays 100% idle and responsive at 60 FPS.
        let usedWebCodecs = false;
        if (demuxId && webCodecsConfig && !shouldAbort()) {
            const hwTag = webCodecsConfig.hardwareAcceleration === 'prefer-hardware'
                ? 'GPU'
                : (webCodecsConfig.hardwareAcceleration === 'prefer-software' ? 'CPU' : 'Auto');
            const demuxUrl = (demuxInfo && typeof demuxInfo.demuxUrl === 'string' && demuxInfo.demuxUrl.startsWith('http://127.0.0.1:'))
                ? demuxInfo.demuxUrl
                : null;
            const canUseWorker = Boolean(typeof Worker === 'function' && useTcpUpload && uploadUrl && demuxUrl);
            const xferTag = canUseWorker ? 'Worker+TCP' : (useTcpUpload ? 'TCP' : 'IPC');
            task.details.decoder = `WebCodecs (${hwTag} · ${webCodecsConfig.codec} · ${xferTag})`;
            _tmNotifyUiChange({ immediateBroadcast: false });
            try {
                let wcRes = null;
                if (canUseWorker) {
                    wcRes = await _tmRunWebCodecsWorker({
                        demuxUrl,
                        uploadUrl,
                        jobId: streamJobId,
                        decoderConfig: webCodecsConfig,
                        outW,
                        outH,
                        outFps,
                        frameCount,
                        windowBudget,
                        preferBt601: options.outputFormat === 'bink1',
                        shouldAbort,
                        onDecodedProgress: reportDecodedProgress,
                        onModeDetected: (pixFmtName) => {
                            task.details.decoder = `WebCodecs (${hwTag} · ${webCodecsConfig.codec} · ${pixFmtName} · Worker+TCP)`;
                            _tmNotifyUiChange({ immediateBroadcast: false });
                        }
                    });
                }
                if ((!wcRes || (!wcRes.completed && wcRes.fellBack)) && !shouldAbort()) {
                    const fallbackXfer = useTcpUpload ? 'TCP' : 'IPC';
                    task.details.decoder = `WebCodecs (${hwTag} · ${webCodecsConfig.codec} · ${fallbackXfer})`;
                    _tmNotifyUiChange({ immediateBroadcast: false });
                    wcRes = await _tmRunWebCodecsStream({
                        demuxId,
                        decoderConfig: webCodecsConfig,
                        outW,
                        outH,
                        outFps,
                        frameCount,
                        frameByteLen,
                        windowBudget,
                        packetHeaderLen,
                        pushWindowToRust,
                        shouldAbort,
                        onDecodedProgress: reportDecodedProgress
                    });
                }
                usedWebCodecs = Boolean(wcRes && wcRes.completed && !wcRes.fellBack);
            } catch (wcErr) {
                if (!shouldAbort()) {
                    firstDecodeError = wcErr;
                }
                usedWebCodecs = true;
            } finally {
                if (demuxId) {
                    api.closeVideoDemuxSession({ demuxId }).catch(() => {});
                    demuxId = null;
                }
            }
        }

        // Automatic fallback path: bounded RAM windowed multi-worker HTML5 <video> seeker
        if (!usedWebCodecs && !shouldAbort()) {
            const url = await ensureStreamUrl();
            if (!primaryVideo) {
                const first = _tmCreateOffscreenVideo(url, fileName, 'auto');
                videoPool.push(first.videoEl);
                primaryVideo = await first.readyPromise;
            }
            const desiredWorkers = frameCount >= 8
                ? Math.min(4, Math.max(2, Math.floor(((navigator && navigator.hardwareConcurrency) || 4) / 2)), frameCount)
                : 1;

            const workerVideos = [primaryVideo];
            if (desiredWorkers > 1) {
                const extraHandles = [];
                for (let w = 1; w < desiredWorkers; w++) {
                    const handle = _tmCreateOffscreenVideo(url, fileName, 'auto');
                    videoPool.push(handle.videoEl);
                    extraHandles.push(handle);
                }
                const extraResults = await Promise.allSettled(extraHandles.map((h) => h.readyPromise));
                for (let i = 0; i < extraResults.length; i++) {
                    if (extraResults[i].status === 'fulfilled' && extraResults[i].value) {
                        workerVideos.push(extraResults[i].value);
                    }
                }
            }

            const workerCount = workerVideos.length;
            const xferTag = useTcpUpload ? 'TCP' : 'IPC';
            task.details.decoder = `HTML5 <video> (${workerCount}× · ${xferTag})`;
            _tmNotifyUiChange({ immediateBroadcast: false });
            const effBudget = Math.min(windowBudget, 64 * 1024 * 1024);
            const maxWindowFrames = Math.max(
                Math.min(workerCount, 4),
                Math.min(32, Math.floor(effBudget / Math.max(1, frameByteLen)))
            );

            const workerCanvases = workerVideos.map(() => {
                const c = document.createElement('canvas');
                c.width = outW;
                c.height = outH;
                return c.getContext('2d', { willReadFrequently: true, alpha: false }) || c.getContext('2d');
            });

            const bufA = new Uint8Array(packetHeaderLen + maxWindowFrames * frameByteLen);
            const bufB = new Uint8Array(packetHeaderLen + maxWindowFrames * frameByteLen);
            let activeBuf = bufA;
            let inFlightPush = null;
            let decodedCount = 0;

            for (let winStart = 0; winStart < frameCount; winStart += maxWindowFrames) {
                if (shouldAbort()) break;
                const winLen = Math.min(maxWindowFrames, frameCount - winStart);
                const activeWorkers = Math.min(workerCount, winLen);
                const baseSlice = Math.floor(winLen / activeWorkers);
                const remSlice = winLen % activeWorkers;

                const slicePromises = [];
                let localOff = 0;
                for (let w = 0; w < activeWorkers; w++) {
                    const count = baseSlice + (w < remSlice ? 1 : 0);
                    const myLocalStart = localOff;
                    const myVideo = workerVideos[w];
                    const myCtx = workerCanvases[w];
                    const targetBuf = activeBuf;
                    localOff += count;

                    slicePromises.push((async () => {
                        let lastYieldMs = performance.now();
                        for (let k = 0; k < count; k++) {
                            if (shouldAbort()) return;
                            const frameIdx = winStart + myLocalStart + k;
                            const seekSec = Math.min(Math.max(0, durSec - 0.005), frameIdx / outFps);
                            const seekOk = await _tmSeekVideoExact(myVideo, seekSec, shouldAbort);
                            if (!seekOk || shouldAbort()) return;

                            myCtx.drawImage(myVideo, 0, 0, outW, outH);
                            const rgbaData = myCtx.getImageData(0, 0, outW, outH).data;
                            targetBuf.set(rgbaData, packetHeaderLen + (myLocalStart + k) * frameByteLen);
                            decodedCount += 1;
                            reportDecodedProgress(decodedCount);

                            if ((performance.now() - lastYieldMs) >= 45) {
                                lastYieldMs = performance.now();
                                await _tmYieldFast();
                            }
                        }
                    })().catch((err) => {
                        if (!firstDecodeError && !shouldAbort()) {
                            firstDecodeError = err;
                        }
                    }));
                }

                await Promise.all(slicePromises);

                if (inFlightPush) {
                    await inFlightPush;
                    inFlightPush = null;
                }
                if (shouldAbort()) break;

                const sendBuf = activeBuf;
                activeBuf = activeBuf === bufA ? bufB : bufA;
                inFlightPush = pushWindowToRust(winStart, winLen, sendBuf).catch((pushErr) => {
                    if (!firstDecodeError && !rt.localCancelFlag && !backendSettled) {
                        firstDecodeError = pushErr;
                    }
                });
            }

            if (inFlightPush) {
                await inFlightPush;
                inFlightPush = null;
            }
        }

        if (streamJobId && !inputFinalized) {
            inputFinalized = true;
            const aborted = Boolean(rt.localCancelFlag || firstDecodeError);
            await api.finishStreamingVideoInput({ jobId: streamJobId, aborted }).catch(() => {});
        }

        const finalBackend = await backendWaitPromise;
        if (firstDecodeError && (!finalBackend || finalBackend.status !== 'error')) {
            throw firstDecodeError;
        }
        return finalBackend || (rt.localCancelFlag
            ? { status: 'cancelled', createdNames: [], failed: [] }
            : { status: 'done', createdNames: [], failed: [] });
    } finally {
        if (demuxId) {
            api.closeVideoDemuxSession({ demuxId }).catch(() => {});
        }
        if (streamJobId && !inputFinalized) {
            inputFinalized = true;
            api.finishStreamingVideoInput({ jobId: streamJobId, aborted: true }).catch(() => {});
        }
        for (let i = 0; i < videoPool.length; i++) {
            const v = videoPool[i];
            try {
                v.pause();
                v.removeAttribute('src');
                v.load();
            } catch (_) {}
        }
        if (sessionId) {
            api.closeVideoSession({ sessionId }).catch(() => {});
        }
    }
}

async function _tmRunVideoTask(task, rt) {
    const rustItems = Array.isArray(rt.rustItems) ? rt.rustItems : [];
    const html5Items = Array.isArray(rt.html5Items) ? rt.html5Items : [];
    const totalFiles = rustItems.length + html5Items.length;
    const destLocation = rt.destLocation;
    const expectedDestGeneration = rt.wasQueued
        ? (typeof _tmHooks.onResolveDestGeneration === 'function'
            ? _tmHooks.onResolveDestGeneration(destLocation, rt.sourcePaneId)
            : null)
        : rt.expectedDestGeneration;

    const allCreated = [];
    const allFailed = [];
    let finalStatus = 'done';
    let finalError = null;
    let cursor = 0;

    if (rustItems.length > 0 && !rt.localCancelFlag) {
        const span = (rustItems.length / Math.max(1, totalFiles)) * 100;
        const firstName = rustItems[0].entry ? rustItems[0].entry.name : task.fileName;
        const r = await _tmRunVideoBackendStep(
            task,
            rt,
            () => api.startVideoConvertJob({
                targets: rustItems.map((it) => it.target),
                options: rt.options,
                destLocation,
                overwrite: !!rt.overwrite,
                expectedDestGeneration,
                sourcePaneId: rt.sourcePaneId
            }),
            0,
            totalFiles,
            firstName,
            0,
            span
        );
        if (Array.isArray(r.createdNames)) allCreated.push(...r.createdNames);
        if (Array.isArray(r.failed)) allFailed.push(...r.failed);
        cursor += rustItems.length;
        if (r.status === 'cancelled' || rt.localCancelFlag) {
            finalStatus = 'cancelled';
        } else if (r.status === 'error') {
            finalStatus = 'error';
            finalError = r.error || t('vv_load_error');
        }
    }

    if (finalStatus === 'done' && !rt.localCancelFlag) {
        for (let i = 0; i < html5Items.length; i++) {
            if (rt.localCancelFlag) {
                finalStatus = 'cancelled';
                break;
            }
            const it = html5Items[i];
            const itemGen = (typeof _tmHooks.onResolveDestGeneration === 'function')
                ? _tmHooks.onResolveDestGeneration(destLocation, rt.sourcePaneId)
                : expectedDestGeneration;
            try {
                const r = await _tmRunHtml5VideoItem(task, rt, {
                    target: it.target,
                    fileName: it.entry ? it.entry.name : task.fileName,
                    fileIndex: cursor,
                    totalFiles,
                    options: rt.options,
                    destLocation,
                    overwrite: !!rt.overwrite,
                    expectedDestGeneration: itemGen,
                    sourcePaneId: rt.sourcePaneId
                });
                if (Array.isArray(r.createdNames)) allCreated.push(...r.createdNames);
                if (Array.isArray(r.failed)) allFailed.push(...r.failed);
                if (r.status === 'cancelled' || rt.localCancelFlag) {
                    finalStatus = 'cancelled';
                    break;
                }
                if (r.status === 'error') {
                    allFailed.push(`${it.entry ? it.entry.name : 'video'}: ${r.error || t('vv_load_error')}`);
                }
            } catch (itemErr) {
                if (rt.localCancelFlag) {
                    finalStatus = 'cancelled';
                    break;
                }
                allFailed.push(`${it.entry ? it.entry.name : 'video'}: ${itemErr && itemErr.message ? itemErr.message : t('vv_load_error')}`);
            }
            cursor += 1;
        }
    }

    task.createdNames = allCreated;
    task.failed = allFailed;

    if (finalStatus === 'done' && allCreated.length === 0 && allFailed.length > 0) {
        finalStatus = 'error';
        finalError = allFailed.join('; ');
    }

    task.status = finalStatus;
    task.error = finalError;

    if (allCreated.length > 0 && destLocation && typeof _tmHooks.onReloadMatchingPanes === 'function') {
        await _tmHooks.onReloadMatchingPanes(destLocation, allCreated[0] || null).catch(() => {});
    }

    if (finalStatus === 'cancelled') {
        showNotification(t('vjob_cancelled_toast'), 'info', 3500);
        return;
    }
    if (finalStatus === 'error') {
        showNotification(t('vjob_error_toast', { details: finalError || t('vv_load_error') }), 'error', 6000);
        return;
    }

    const okCount = allCreated.length;
    const failCount = allFailed.length;
    if (failCount > 0) {
        showNotification(
            t('vjob_done_partial', { ok: okCount, failed: failCount }),
            okCount > 0 ? 'warning' : 'error',
            6000
        );
    } else if (okCount === 1) {
        showNotification(t('vjob_done_one', { name: allCreated[0] }), 'success', 4200);
    } else if (okCount > 1) {
        showNotification(t('vjob_done_many', { count: okCount }), 'success', 4200);
    }
}

export function enqueueVideoConversionTask({
    rustItems = [],
    html5Items = [],
    sourceNames = [],
    sourceBytes = 0,
    sourceInfo = null,
    options = {},
    destLocation = null,
    overwrite = false,
    expectedDestGeneration = null,
    sourcePaneId = null,
    sourceDesc = ''
} = {}) {
    const names = Array.isArray(sourceNames) ? sourceNames.filter(Boolean) : [];
    const totalFiles = rustItems.length + html5Items.length;
    if (totalFiles === 0 || !destLocation) return null;

    const firstName = names[0] || (rustItems[0] && rustItems[0].entry && rustItems[0].entry.name)
        || (html5Items[0] && html5Items[0].entry && html5Items[0].entry.name)
        || 'video';
    const sourceLabel = totalFiles === 1 ? firstName : `${firstName} (+${totalFiles - 1})`;
    const fmtLabel = _tmDescribeVideoFormat(options.outputFormat);
    const destDesc = _dlgDescribeLocation(destLocation);
    let computedSourceBytes = Number.isFinite(Number(sourceBytes)) && Number(sourceBytes) > 0 ? Number(sourceBytes) : 0;
    if (computedSourceBytes === 0) {
        const allItems = [...rustItems, ...html5Items];
        for (let i = 0; i < allItems.length; i++) {
            const sz = Number(allItems[i] && allItems[i].entry && allItems[i].entry.size);
            if (Number.isFinite(sz) && sz > 0) computedSourceBytes += sz;
        }
    }
    const targetMaxBytes = (
        options &&
        options.outputFormat !== 'pngSequence' &&
        options.rateControl &&
        options.rateControl.mode === 'targetSize'
    )
        ? (Number(options.rateControl.maxBytes) || (Number(options.rateControl.targetKb) * 1024) || 0)
        : 0;

    const task = _tmCreateTaskRecord({
        kind: 'video',
        sourceLabel,
        targetLabel: fmtLabel,
        fileName: firstName,
        fileCount: totalFiles,
        destLocation,
        targetMaxBytes,
        details: {
            source: sourceDesc || names.join(', '),
            sourceSize: computedSourceBytes > 0 ? formatBytes(computedSourceBytes, 'auto') : '',
            dest: destDesc,
            format: fmtLabel,
            settings: _tmBuildVideoSettingsSummary(
                options,
                overwrite,
                sourceInfo,
                html5Items.length > 0 && rustItems.length === 0
            )
        }
    });

    const runtime = {
        rustItems,
        html5Items,
        options: { ...options },
        destLocation: cloneLocation(destLocation),
        overwrite: Boolean(overwrite),
        expectedDestGeneration,
        sourcePaneId,
        backendJobId: null,
        localCancelFlag: false,
        onBackendEvent: null
    };

    return _tmEnqueueTask(task, runtime, { openDrawerIfIdle: true, quiet: false });
}

/* ==========================================================================
   MAP EXPORT & [PreviewPack] INJECTION TASK EXECUTION
   ========================================================================== */

async function _tmRunMapBackendJob(task, rt, startWithSessionFn) {
    if (rt.localCancelFlag) {
        return { status: 'cancelled' };
    }

    let tempSessionId = null;

    const invokeStart = async (sid) => {
        let settled = false;
        let resolveJob = null;
        const waitPromise = new Promise((resolve) => {
            resolveJob = resolve;
        });

        const finishJob = (payload) => {
            if (settled) return;
            settled = true;
            rt.onBackendEvent = null;
            rt.backendJobId = null;
            resolveJob(payload);
        };

        rt.backendJobId = null;
        rt.onBackendEvent = (payload) => {
            if (rt.backendJobId && payload.jobId && payload.jobId !== rt.backendJobId) return;
            if (payload.phase) task.phase = String(payload.phase);
            if (Number.isFinite(Number(payload.percent))) {
                task.percent = Math.max(0, Math.min(100, Number(payload.percent)));
            }
            if (payload.etaSecs !== null && payload.etaSecs !== undefined) {
                task.etaSecs = Number(payload.etaSecs);
            }
            const st = String(payload.status || 'running');
            if (st === 'done' || st === 'cancelled' || st === 'error') {
                finishJob(payload);
                return;
            }
            _tmNotifyUiChange({ immediateBroadcast: false });
        };

        let startRes;
        try {
            startRes = await startWithSessionFn(sid);
        } catch (err) {
            rt.onBackendEvent = null;
            rt.backendJobId = null;
            throw err;
        }

        const jobId = startRes && startRes.jobId ? String(startRes.jobId) : null;
        if (!jobId) {
            finishJob({ status: 'error', error: t('mapv_export_error') });
            return waitPromise;
        }
        if (!settled) {
            rt.backendJobId = jobId;
            if (rt.localCancelFlag) {
                api.cancelMapJob({ jobId }).catch(() => {});
            }
        }
        return waitPromise;
    };

    try {
        if (rt.sessionId) {
            try {
                return await invokeStart(rt.sessionId);
            } catch (sessionErr) {
                if (!rt.target) throw sessionErr;
                const msg = String(sessionErr && sessionErr.message || '').toLowerCase();
                const looksClosed = msg.includes('session') || msg.includes('not found') || msg.includes('expired') || msg.includes('closed');
                if (!looksClosed) throw sessionErr;
            }
        }

        if (!rt.target) {
            throw new Error(t('mapv_load_error'));
        }
        const openInfo = await api.openMapSession({
            target: rt.target,
            location: rt.sourceLocation ? cloneLocation(rt.sourceLocation) : null
        });
        tempSessionId = openInfo && openInfo.sessionId ? String(openInfo.sessionId) : null;
        if (!tempSessionId) {
            throw new Error(t('mapv_load_error'));
        }
        if (rt.localCancelFlag) {
            return { status: 'cancelled' };
        }
        return await invokeStart(tempSessionId);
    } finally {
        if (tempSessionId) {
            api.closeMapSession({ sessionId: tempSessionId }).catch(() => {});
        }
    }
}

async function _tmHandleMapSwapLockedPayload(payload, rt) {
    if (!payload || !payload.swapLocked) return 'ok';
    if (typeof _tmHooks.onHandleSwapLocked !== 'function') return 'ok';
    const syntheticRes = {
        transferResult: {
            status: 'swapLocked',
            pendingTempPath: payload.pendingTempPath || null,
            targetPath: payload.savedPath || null,
            lockMessage: payload.lockMessage || ''
        }
    };
    return await _tmHooks.onHandleSwapLocked(syntheticRes, rt.sourcePaneId);
}

async function _tmRunMapExportTask(task, rt) {
    const dest = rt.dest;
    const expectedDestGeneration = rt.wasQueued
        ? (typeof _tmHooks.onResolveDestGeneration === 'function'
            ? _tmHooks.onResolveDestGeneration(dest.location, rt.sourcePaneId)
            : null)
        : rt.expectedDestGeneration;

    const payload = await _tmRunMapBackendJob(task, rt, (sid) => api.startMapExportJob({
        sessionId: sid,
        request: rt.request,
        format: rt.format === 'jpg' ? 'jpg' : 'png',
        jpgQuality: rt.format === 'jpg' ? Number(rt.jpgQuality || 92) : null,
        dest,
        expectedDestGeneration,
        sourcePaneId: rt.sourcePaneId
    }));

    const st = String(payload && payload.status || 'error');
    if (st === 'cancelled' || rt.localCancelFlag) {
        task.status = 'cancelled';
        if (!rt.suppressToast) {
            showNotification(t('tasks_map_cancelled_toast'), 'info', 3200);
        }
        if (typeof rt.onSettled === 'function') {
            rt.onSettled({ status: 'cancelled' });
        }
        return;
    }
    if (st === 'error') {
        task.status = 'error';
        task.error = (payload && payload.error) ? String(payload.error) : t('mapv_export_error');
        if (!rt.suppressToast) {
            showNotification(task.error, 'error', 5000);
        }
        if (typeof rt.onSettled === 'function') {
            rt.onSettled({ status: 'error', error: task.error });
        }
        return;
    }

    const swapOutcome = await _tmHandleMapSwapLockedPayload(payload, rt);
    if (swapOutcome === 'cancelled') {
        task.status = 'cancelled';
        if (typeof rt.onSettled === 'function') {
            rt.onSettled({ status: 'cancelled' });
        }
        return;
    }

    const savedName = (payload && payload.savedName) ? String(payload.savedName) : dest.fileName;
    task.status = 'done';
    task.createdNames = savedName ? [savedName] : [];

    if (typeof rt.onCompleted === 'function') {
        await rt.onCompleted({
            savedName,
            savedPath: payload && payload.savedPath ? String(payload.savedPath) : null,
            swapOutcome
        });
    } else if (swapOutcome !== 'savedCopy' && dest && dest.location && typeof _tmHooks.onReloadMatchingPanes === 'function') {
        await _tmHooks.onReloadMatchingPanes(dest.location, null).catch(() => {});
    }

    if (!rt.suppressToast && swapOutcome !== 'savedCopy') {
        showNotification(t('mapv_exported_toast', { name: savedName }), 'success', 3200);
    }
    if (typeof rt.onSettled === 'function') {
        rt.onSettled({ status: 'done', savedName });
    }
}

async function _tmRunMapInjectTask(task, rt) {
    const dest = rt.dest;
    const expectedDestGeneration = rt.wasQueued
        ? (typeof _tmHooks.onResolveDestGeneration === 'function'
            ? _tmHooks.onResolveDestGeneration(dest.location, rt.sourcePaneId)
            : null)
        : rt.expectedDestGeneration;

    const payload = await _tmRunMapBackendJob(task, rt, (sid) => api.startMapInjectJob({
        sessionId: sid,
        request: rt.request,
        thumbWidth: Number(rt.thumbWidth) || 320,
        thumbHeight: Number(rt.thumbHeight) || 160,
        dest,
        expectedDestGeneration,
        sourcePaneId: rt.sourcePaneId
    }));

    const st = String(payload && payload.status || 'error');
    if (st === 'cancelled' || rt.localCancelFlag) {
        task.status = 'cancelled';
        showNotification(t('tasks_map_cancelled_toast'), 'info', 3200);
        return;
    }
    if (st === 'error') {
        task.status = 'error';
        task.error = (payload && payload.error) ? String(payload.error) : t('mapv_inject_error');
        showNotification(task.error, 'error', 5000);
        return;
    }

    const wasSwapLocked = Boolean(payload && payload.swapLocked);
    const swapOutcome = await _tmHandleMapSwapLockedPayload(payload, rt);
    if (swapOutcome === 'cancelled') {
        task.status = 'cancelled';
        return;
    }

    const savedName = (payload && payload.savedName) ? String(payload.savedName) : dest.fileName;
    const pw = Number(payload && payload.previewWidth || rt.thumbWidth || 0);
    const ph = Number(payload && payload.previewHeight || rt.thumbHeight || 0);
    const updatedInPlace = Boolean(payload && payload.updatedInPlace);

    task.status = 'done';
    task.createdNames = savedName ? [savedName] : [];

    if (typeof rt.onCompleted === 'function') {
        await rt.onCompleted({
            savedName,
            savedPath: payload && payload.savedPath ? String(payload.savedPath) : null,
            previewWidth: pw,
            previewHeight: ph,
            updatedInPlace,
            wasSwapLocked,
            swapOutcome
        });
    } else if (swapOutcome !== 'savedCopy' && dest && dest.location && typeof _tmHooks.onReloadMatchingPanes === 'function') {
        await _tmHooks.onReloadMatchingPanes(dest.location, null).catch(() => {});
    }

    if (swapOutcome !== 'savedCopy') {
        showNotification(
            t('mapv_injected_toast', { name: savedName, w: pw, h: ph }),
            'success',
            3600
        );
    }
}

export function enqueueMapExportTask({
    fileName,
    target = null,
    sourceLocation = null,
    sessionId = null,
    request = {},
    format = 'png',
    jpgQuality = null,
    dest = null,
    expectedDestGeneration = null,
    sourcePaneId = null,
    onCompleted = null,
    onSettled = null,
    suppressToast = false,
    quiet = false,
    openDrawerIfIdle = true
} = {}) {
    if (!dest || !dest.location) return null;
    const fmtUpper = format === 'jpg' ? 'JPG' : 'PNG';
    const resLabel = _tmBuildMapResolutionLabel(request);
    const targetLabel = resLabel ? `${fmtUpper} · ${resLabel}` : fmtUpper;
    const destDesc = _dlgDescribeLocation(dest.location);
    const sourceDesc = sourceLocation ? `${_dlgDescribeLocation(sourceLocation)} / ${fileName}` : String(fileName || '');

    const task = _tmCreateTaskRecord({
        kind: 'map-export',
        sourceLabel: String(fileName || 'map'),
        targetLabel,
        fileName: String(fileName || 'map'),
        fileCount: 1,
        destLocation: dest.location,
        details: {
            source: sourceDesc,
            dest: destDesc,
            output: String(dest.fileName || ''),
            format: fmtUpper,
            settings: _tmBuildMapSettingsSummary(request, {
                format,
                jpgQuality,
                overwrite: Boolean(dest.overwrite)
            })
        }
    });

    const runtime = {
        target,
        sourceLocation: sourceLocation ? cloneLocation(sourceLocation) : null,
        sessionId: sessionId ? String(sessionId) : null,
        request: { ...request },
        format: format === 'jpg' ? 'jpg' : 'png',
        jpgQuality: format === 'jpg' ? Number(jpgQuality || 92) : null,
        dest: {
            location: cloneLocation(dest.location),
            fileName: String(dest.fileName || ''),
            overwrite: Boolean(dest.overwrite)
        },
        destLocation: cloneLocation(dest.location),
        expectedDestGeneration,
        sourcePaneId,
        onCompleted: typeof onCompleted === 'function' ? onCompleted : null,
        onSettled: typeof onSettled === 'function' ? onSettled : null,
        suppressToast: Boolean(suppressToast),
        backendJobId: null,
        localCancelFlag: false,
        onBackendEvent: null
    };

    return _tmEnqueueTask(task, runtime, { openDrawerIfIdle, quiet });
}

export function enqueueMapInjectTask({
    fileName,
    target = null,
    sourceLocation = null,
    sessionId = null,
    request = {},
    thumbWidth = 320,
    thumbHeight = 160,
    dest = null,
    expectedDestGeneration = null,
    sourcePaneId = null,
    onCompleted = null,
    quiet = false
} = {}) {
    if (!dest || !dest.location) return null;
    const tw = Math.max(16, Math.round(Number(thumbWidth) || 320));
    const th = Math.max(16, Math.round(Number(thumbHeight) || 160));
    const targetLabel = `[PreviewPack] ${tw}×${th}`;
    const destDesc = _dlgDescribeLocation(dest.location);
    const sourceDesc = sourceLocation ? `${_dlgDescribeLocation(sourceLocation)} / ${fileName}` : String(fileName || '');

    const task = _tmCreateTaskRecord({
        kind: 'map-inject',
        sourceLabel: String(fileName || 'map'),
        targetLabel,
        fileName: String(fileName || 'map'),
        fileCount: 1,
        destLocation: dest.location,
        details: {
            source: sourceDesc,
            dest: destDesc,
            output: String(dest.fileName || ''),
            format: targetLabel,
            settings: _tmBuildMapSettingsSummary(request, { overwrite: Boolean(dest.overwrite) })
        }
    });

    const runtime = {
        target,
        sourceLocation: sourceLocation ? cloneLocation(sourceLocation) : null,
        sessionId: sessionId ? String(sessionId) : null,
        request: { ...request },
        thumbWidth: tw,
        thumbHeight: th,
        dest: {
            location: cloneLocation(dest.location),
            fileName: String(dest.fileName || ''),
            overwrite: Boolean(dest.overwrite)
        },
        destLocation: cloneLocation(dest.location),
        expectedDestGeneration,
        sourcePaneId,
        onCompleted: typeof onCompleted === 'function' ? onCompleted : null,
        backendJobId: null,
        localCancelFlag: false,
        onBackendEvent: null
    };

    return _tmEnqueueTask(task, runtime, { openDrawerIfIdle: true, quiet });
}

/* ==========================================================================
   TASKS PiP WINDOW INTEGRATION
   ========================================================================== */

export async function openTasksInPip() {
    const opened = await openTasksPipWindow();
    _tmNotifyUiChange({ immediateBroadcast: true });
    return opened;
}

export function registerTasksPipHost() {
    if (_tmPipHostMounted) return;
    _tmPipHostMounted = true;

    registerTasksPipHostMount((mountEl) => {
        if (!mountEl) return () => {};
        let latestSnapshot = null;
        let disposed = false;
        let unlistenSnapshot = null;

        const dispatchToMain = (action) => {
            api.dispatchTasksAction(action).catch(() => {});
        };

        const renderCurrent = () => {
            if (disposed || !mountEl.isConnected) return;
            renderTasksPanelUi(mountEl, latestSnapshot, {
                isPip: true,
                onAction: dispatchToMain
            });
        };

        renderCurrent();

        listenEvent('ame:tasks-snapshot', (payload) => {
            if (disposed) return;
            if (payload && typeof payload === 'object') {
                latestSnapshot = payload;
                renderCurrent();
            }
        }).then((unlisten) => {
            if (disposed) {
                try { unlisten(); } catch (_) {}
            } else {
                unlistenSnapshot = unlisten;
            }
        }).catch(() => {});

        const onLang = () => renderCurrent();
        window.addEventListener('languagechange', onLang);

        api.requestTasksSnapshot().catch(() => {});

        return () => {
            disposed = true;
            window.removeEventListener('languagechange', onLang);
            if (typeof unlistenSnapshot === 'function') {
                try { unlistenSnapshot(); } catch (_) {}
                unlistenSnapshot = null;
            }
            mountEl.innerHTML = '';
        };
    });
}

/* ==========================================================================
   CLOSE-APP CONFIRMATION GUARD
   ========================================================================== */

export async function confirmAbortTasksAndExit(payload = null) {
    if (_tmAbortDialogOpen) return false;
    const localCount = getActiveTaskCount();
    const reportedCount = Number(payload && payload.activeCount) || 0;
    const activeCount = Math.max(localCount, reportedCount);

    if (activeCount <= 0) {
        try {
            await api.confirmAbortAndExitApp();
        } catch (_) {}
        return true;
    }

    const running = _tmGetRunningTask();
    const firstQueued = _tmTasks.find((tk) => tk.status === 'queued') || null;
    const currentName = (running && running.sourceLabel)
        || (firstQueued && firstQueued.sourceLabel)
        || t('tasks_title');

    _tmAbortDialogOpen = true;
    let confirmed = false;
    try {
        const dialog = _dlgMountDialog({
            title: t('dlg_abort_tasks_title'),
            titleI18nKey: 'dlg_abort_tasks_title',
            headerClass: 'danger',
            bodyHtml: `
                <div class="dialog-message" style="display:flex;align-items:flex-start;gap:12px;">
                    <span style="color:var(--warning);flex-shrink:0;width:22px;height:22px;display:inline-flex;">${ICONS.warning}</span>
                    <span>${escapeHtml(t('dlg_abort_tasks_msg', { count: activeCount, current: currentName }))}</span>
                </div>
            `,
            footerHtml: `
                <button type="button" class="btn btn-primary" data-abort-keep>${escapeHtml(t('dlg_abort_tasks_keep'))}</button>
                <button type="button" class="btn btn-danger" data-abort-confirm>${escapeHtml(t('dlg_abort_tasks_confirm'))}</button>
            `
        });

        confirmed = await _dlgRunModal(dialog, false, (finish) => {
            const keepBtn = dialog.querySelector('[data-abort-keep]');
            const confirmBtn = dialog.querySelector('[data-abort-confirm]');
            if (keepBtn) keepBtn.addEventListener('click', () => finish(false));
            if (confirmBtn) confirmBtn.addEventListener('click', () => finish(true));
            if (keepBtn) {
                setTimeout(() => keepBtn.focus(), 0);
            }
        });
    } finally {
        _tmAbortDialogOpen = false;
    }

    if (!confirmed) return false;

    for (const rt of _tmRuntime.values()) {
        rt.localCancelFlag = true;
    }
    try {
        await api.confirmAbortAndExitApp();
    } catch (_) {}
    return true;
}

/* ==========================================================================
   INITIALIZATION & BACKEND EVENT SUBSCRIPTIONS
   ========================================================================== */

function _tmDispatchBackendProgress(expectedKind, payload) {
    if (!payload || typeof payload !== 'object') return;
    if (!_tmRunningTaskId) return;
    const running = _tmGetRunningTask();
    if (!running) return;
    if (expectedKind === 'video' && running.kind !== 'video') return;
    if (expectedKind === 'map' && running.kind === 'video') return;
    const rt = _tmRuntime.get(running.id);
    if (!rt || typeof rt.onBackendEvent !== 'function') return;
    rt.onBackendEvent(payload);
}

function _tmEnsureProgressListeners() {
    if (_tmProgressListenersBound) return;
    _tmProgressListenersBound = true;

    listenEvent('ame://video-job-progress', (payload) => {
        _tmDispatchBackendProgress('video', payload);
    }).catch((err) => {
        console.warn('[task_manager] listenEvent ame://video-job-progress failed:', err);
    });

    listenEvent('ame://map-job-progress', (payload) => {
        _tmDispatchBackendProgress('map', payload);
    }).catch((err) => {
        console.warn('[task_manager] listenEvent ame://map-job-progress failed:', err);
    });
}

export function initTaskManager({
    onReloadMatchingPanes = null,
    onNavigateToDest = null,
    onHandleSwapLocked = null,
    onResolveDestGeneration = null
} = {}) {
    if (typeof onReloadMatchingPanes === 'function') _tmHooks.onReloadMatchingPanes = onReloadMatchingPanes;
    if (typeof onNavigateToDest === 'function') _tmHooks.onNavigateToDest = onNavigateToDest;
    if (typeof onHandleSwapLocked === 'function') _tmHooks.onHandleSwapLocked = onHandleSwapLocked;
    if (typeof onResolveDestGeneration === 'function') _tmHooks.onResolveDestGeneration = onResolveDestGeneration;

    registerTasksRenderer((tasksBody) => {
        _tmRenderMainTasksBody(tasksBody, _tmBuildSnapshot());
    });
    registerTasksPipStateProvider(() => Boolean(findTasksPipWindow()));

    _tmEnsureProgressListeners();

    if (_tmInitialized) {
        _tmNotifyUiChange({ immediateBroadcast: false });
        return;
    }
    _tmInitialized = true;

    listenWindowEvent('ame:app-close-confirm-tasks', (payload) => {
        confirmAbortTasksAndExit(payload).catch(() => {});
    }).catch((err) => {
        console.warn('[task_manager] listenWindowEvent ame:app-close-confirm-tasks failed:', err);
    });

    listenWindowEvent('ame:tasks-action', (payload) => {
        _tmHandleTaskAction(payload);
    }).catch((err) => {
        console.warn('[task_manager] listenWindowEvent ame:tasks-action failed:', err);
    });

    listenWindowEvent('ame:tasks-request-snapshot', () => {
        _tmBroadcastSnapshot(_tmBuildSnapshot(), true);
    }).catch((err) => {
        console.warn('[task_manager] listenWindowEvent ame:tasks-request-snapshot failed:', err);
    });

    _tmSyncActiveCountToRust();
    _tmUpdateToolbarIndicator(_tmBuildSnapshot());
}
