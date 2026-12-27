/**
 * Advanced MIX Editor — Interactive Audio Player, Waveform Range Editor,
 * Native Audio Clipboard, Audio Conversion Flows & .bag/.idx Bank Summary Viewer
 * Plugs into ViewerRegistry ('audio' & 'bag-bank').
 */

import {
    ICONS,
    AUDIO_EXTENSIONS,
    BAG_EXTENSIONS,
    AUDIO_OUTPUT_FORMATS,
    AUDIO_CHANNEL_MODES,
    AUDIO_SAMPLE_RATES
} from '../core/constants.js';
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
    watchDevicePixelRatio
} from '../core/ui.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from '../dialogs/dialog_base.js';
import {
    showConvertAudioDialog,
    showCreateBagDialog,
    getSessionAudioFormatPrefs,
    saveSessionAudioFormatPrefs
} from '../dialogs/index.js';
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
import { pauseOtherMediaInstances } from './pip_manager.js';

const _AV_KNOWN_TYPES = new Set(['AUD', 'WAV', 'VOC', 'MP3', 'OGG', 'FLAC']);
const _AV_DECODE_ONLY_FORMATS = new Set(['MP3', 'OGG', 'FLAC', 'VOC']);
const _AV_WAVEFORM_BARS = 160;
const _AV_DRAG_THRESHOLD_PX = 4;
const _AV_MAX_UNDO_STEPS = 20;
const _AV_MAX_UNDO_BYTES = 128 * 1024 * 1024;
const _AV_MAX_IPC_WAV_BYTES = 64 * 1024 * 1024;
const _AV_BASE64_CHUNK_BYTES = 0x6000; // Multiple of 3 bytes to avoid intermediate padding

const _AV_SVG = {
    saveAs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v4"/><polyline points="7 3 7 8 15 8"/><path d="M7 21v-7h5"/><path d="M18 15v6"/><path d="M15 18h6"/></svg>'
};

const _avInstances = new WeakMap();
const _avVolumeSyncs = new Set();
let _avAudioCtx = null;
let _avGainNode = null;
let _avDockedMountEl = null;
let _avNextSeq = 0;
let _avActivePlayerCtx = null;
let _avPendingAutoplayTargetKey = null;
let _avPendingRebind = null;

function _avBeginMount(mountEl, isPip) {
    cleanupAudioInspector(mountEl);
    if (!isPip) {
        if (_avDockedMountEl && _avDockedMountEl !== mountEl) {
            cleanupAudioInspector(_avDockedMountEl);
        }
        _avDockedMountEl = mountEl;
    }
    const inst = {
        seq: ++_avNextSeq,
        isPip: !!isPip,
        cleanup: null,
        playerCtx: null
    };
    _avInstances.set(mountEl, inst);
    return inst;
}

function _avIsStale(mountEl, inst, seq) {
    return _avInstances.get(mountEl) !== inst || inst.seq !== seq || !document.contains(mountEl);
}

function _avNotifyVolumeChanged(originSync = null) {
    _avApplyGain();
    _avVolumeSyncs.forEach((fn) => {
        if (fn !== originSync) {
            try { fn(); } catch (_) {}
        }
    });
}

function _avShouldAutoPauseOtherMedia() {
    return !(state && state.prefs && state.prefs.pip && state.prefs.pip.autoPauseAudio === false);
}

function _avIsModalOpen() {
    if (document.querySelector('dialog[open]')) return true;
    const overlay = document.querySelector('.modal-overlay');
    return Boolean(overlay && !overlay.hasAttribute('hidden'));
}

function _avIsEditableInput(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
        const inputType = (el.type || 'text').toLowerCase();
        return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(inputType);
    }
    if (el.closest && el.closest('.ced-root, .ced-input-sink')) return true;
    return !!el.isContentEditable;
}

function _avHasTextSelectionInSpecs(cardEl) {
    if (!cardEl || typeof window.getSelection !== 'function') return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString()) return false;
    const specsGrid = cardEl.querySelector('[data-av-specs]');
    if (!specsGrid) return false;
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    return Boolean((anchor && specsGrid.contains(anchor)) || (focus && specsGrid.contains(focus)));
}

/* ==========================================================================
   ENTRY CLASSIFICATION & TARGET BUILDERS
   ========================================================================== */

function _avExtractExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _avSetHasExt(extCollection, extNoDot) {
    if (!extNoDot || !extCollection) return false;
    if (extCollection instanceof Set) {
        return extCollection.has(extNoDot) || extCollection.has(`.${extNoDot}`);
    }
    if (Array.isArray(extCollection)) {
        return extCollection.includes(extNoDot) || extCollection.includes(`.${extNoDot}`);
    }
    return false;
}

export function isAudioEntry(entry, pane = null) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return true;
    const ft = String(entry.fileType || '').toUpperCase();
    if (_AV_KNOWN_TYPES.has(ft)) return true;
    const ext = _avExtractExtNoDot(entry.name);
    return _avSetHasExt(AUDIO_EXTENSIONS, ext);
}

export function isBagFileEntry(entry) {
    if (!entry || entry.isDir) return false;
    if (entry.isBag) return true;
    const ft = String(entry.fileType || '').toUpperCase();
    if (ft === 'BAG' || ft === 'IDX') return true;
    const ext = _avExtractExtNoDot(entry.name);
    return _avSetHasExt(BAG_EXTENSIONS, ext);
}

export function buildAudioTarget(pane, entry) {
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

function _avTargetKey(target) {
    if (!target || typeof target !== 'object') return '';
    if (target.kind === 'bagEntry') {
        const p = target.parent || {};
        const pKey = p.kind === 'mix'
            ? `mix:${String(p.rootPath || '').toLowerCase()}:${(p.nestedChain || []).map((s) => Number(s.id) >>> 0).join('/')}`
            : `dir:${String(p.path || '').toLowerCase()}`;
        return `bag:${pKey}::${String(target.bagName || '').toLowerCase()}#${String(target.entryName || '').toLowerCase()}`;
    }
    if (target.kind === 'mixEntry') {
        const chain = Array.isArray(target.nestedChain)
            ? target.nestedChain.map((s) => Number(s.id) >>> 0).join('/')
            : '';
        return `mix:${String(target.rootPath || '').toLowerCase()}::${chain}#${Number(target.entryId) >>> 0}`;
    }
    return `disk:${String(target.path || '').toLowerCase()}`;
}

function _avResolveInPlaceFormat(target, audioInfo, entry) {
    const entryName = String((entry && entry.name) || '');
    const isUnknownMixName = Boolean(
        target &&
        target.kind === 'mixEntry' &&
        (entry && (entry.isUnknownName || entry.isUnknown))
    );
    const fmt = String((audioInfo && audioInfo.format) || '').toUpperCase();
    const codec = String((audioInfo && audioInfo.codec) || '').toUpperCase();
    const extNoDot = _avExtractExtNoDot(entryName);

    if (target && target.kind === 'bagEntry') {
        const flagIma = audioInfo && audioInfo.bagFlags !== null && audioInfo.bagFlags !== undefined
            ? Boolean((Number(audioInfo.bagFlags) >>> 0) & 8)
            : codec.includes('IMA');
        const outFmt = flagIma ? 'wavImaAdpcm' : 'wavPcm16';
        return {
            canSaveInPlace: true,
            outputFormat: outFmt,
            defaultSaveAsFormat: outFmt,
            ext: '.wav',
            isDecodeOnly: false,
            displayFormat: fmt || 'WAV'
        };
    }

    if (_AV_DECODE_ONLY_FORMATS.has(fmt) || (!fmt && _AV_DECODE_ONLY_FORMATS.has(extNoDot.toUpperCase()))) {
        return {
            canSaveInPlace: false,
            outputFormat: 'wavPcm16',
            defaultSaveAsFormat: 'wavPcm16',
            ext: '.wav',
            isDecodeOnly: true,
            displayFormat: fmt || extNoDot.toUpperCase()
        };
    }

    if (fmt === 'AUD' || (!fmt && extNoDot === 'aud')) {
        return {
            canSaveInPlace: !isUnknownMixName,
            outputFormat: 'audImaAdpcm',
            defaultSaveAsFormat: 'audImaAdpcm',
            ext: '.aud',
            isDecodeOnly: false,
            displayFormat: 'AUD'
        };
    }

    if (fmt === 'WAV' || (!fmt && extNoDot === 'wav')) {
        const isIma = codec.includes('IMA') || codec.includes('ADPCM');
        const outFmt = isIma ? 'wavImaAdpcm' : 'wavPcm16';
        return {
            canSaveInPlace: !isUnknownMixName,
            outputFormat: outFmt,
            defaultSaveAsFormat: outFmt,
            ext: '.wav',
            isDecodeOnly: false,
            displayFormat: 'WAV'
        };
    }

    return {
        canSaveInPlace: false,
        outputFormat: 'wavPcm16',
        defaultSaveAsFormat: 'wavPcm16',
        ext: '.wav',
        isDecodeOnly: true,
        displayFormat: fmt || (extNoDot ? extNoDot.toUpperCase() : 'AUDIO')
    };
}

function _avExpectedDestGeneration(destLocation, sourcePane, isPipSnapshot) {
    if (isPipSnapshot || !destLocation) return null;
    if (!isMixLocation(destLocation) && !isBagLocation(destLocation)) return null;
    if (sourcePane && sourcePane.location && locationsEqual(sourcePane.location, destLocation)) {
        if (Number.isFinite(sourcePane.generation)) {
            return sourcePane.generation;
        }
    }
    const tabs = Array.isArray(state && state.tabs) ? state.tabs : [];
    for (let i = 0; i < tabs.length; i++) {
        const tab = tabs[i];
        if (!tab || tab.kind !== 'explorer') continue;
        const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null];
        for (let j = 0; j < panes.length; j++) {
            const p = panes[j];
            if (p && p.location && locationsEqual(p.location, destLocation) && Number.isFinite(p.generation)) {
                return p.generation;
            }
        }
    }
    return null;
}

/* ==========================================================================
   SINGLETON WEBAUDIO CONTEXT & GAIN CONTROL
   ========================================================================== */

function _avClampVolume(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 80;
    return Math.max(0, Math.min(100, Math.round(n)));
}

function _avApplyGain() {
    if (!_avGainNode) return;
    const muted = !!state.prefs.audioMuted;
    const vol = _avClampVolume(state.prefs.audioVolume);
    _avGainNode.gain.value = muted ? 0 : (vol / 100);
}

function _avEnsureAudioContext() {
    if (!_avAudioCtx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) {
            throw new Error(t('av_playback_error'));
        }
        _avAudioCtx = new Ctor();
        _avGainNode = _avAudioCtx.createGain();
        _avGainNode.connect(_avAudioCtx.destination);
    }
    _avApplyGain();
    return _avAudioCtx;
}

function _avToArrayBuffer(raw) {
    if (raw instanceof ArrayBuffer) {
        return raw.slice(0);
    }
    if (ArrayBuffer.isView(raw)) {
        return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    }
    if (Array.isArray(raw)) {
        return new Uint8Array(raw).buffer;
    }
    throw new Error(t('av_playback_error'));
}

/* ==========================================================================
   PURE IN-MEMORY PCM16 WAV CODEC, RESAMPLER & AUDIOBUFFER EDITING HELPERS
   ========================================================================== */

function _avBufferByteSize(audioBuffer) {
    if (!audioBuffer) return 0;
    const frames = Number(audioBuffer.length) || 0;
    const ch = Number(audioBuffer.numberOfChannels) || 0;
    return frames * ch * 4;
}

function _avComputePeaksFromBuffer(audioBuffer, barCount = _AV_WAVEFORM_BARS) {
    if (barCount <= 0) return [];
    const out = new Array(barCount).fill(0);
    if (!audioBuffer || audioBuffer.length <= 0 || audioBuffer.numberOfChannels <= 0) {
        return out;
    }
    const totalFrames = audioBuffer.length;
    const chCount = audioBuffer.numberOfChannels;
    const channels = [];
    for (let c = 0; c < chCount; c++) {
        channels.push(audioBuffer.getChannelData(c));
    }
    for (let b = 0; b < barCount; b++) {
        const startFrame = Math.floor((b * totalFrames) / barCount);
        const endFrame = Math.min(totalFrames, Math.max(startFrame + 1, Math.floor(((b + 1) * totalFrames) / barCount)));
        let maxAbs = 0;
        for (let c = 0; c < chCount; c++) {
            const data = channels[c];
            for (let f = startFrame; f < endFrame; f++) {
                const a = Math.abs(data[f]);
                if (a > maxAbs) maxAbs = a;
            }
        }
        out[b] = maxAbs > 1 ? 1 : maxAbs;
    }
    return out;
}

function _avSliceAudioBuffer(audioCtx, buf, startFrame, endFrame) {
    const total = buf.length;
    const s = Math.max(0, Math.min(total, Math.floor(startFrame)));
    const e = Math.max(s, Math.min(total, Math.floor(endFrame)));
    const len = e - s;
    if (len <= 0) return null;
    const chCount = buf.numberOfChannels;
    const out = audioCtx.createBuffer(chCount, len, buf.sampleRate);
    for (let c = 0; c < chCount; c++) {
        out.getChannelData(c).set(buf.getChannelData(c).subarray(s, e), 0);
    }
    return out;
}

function _avSpliceAudioBuffer(audioCtx, buf, startFrame, endFrame, insertBuf = null) {
    const total = buf.length;
    const s = Math.max(0, Math.min(total, Math.floor(startFrame)));
    const e = Math.max(s, Math.min(total, Math.floor(endFrame)));
    const insertLen = insertBuf ? insertBuf.length : 0;
    const tailLen = total - e;
    const newLen = s + insertLen + tailLen;
    if (newLen <= 0) return null;

    const chCount = buf.numberOfChannels;
    const out = audioCtx.createBuffer(chCount, newLen, buf.sampleRate);
    for (let c = 0; c < chCount; c++) {
        const src = buf.getChannelData(c);
        const dst = out.getChannelData(c);
        if (s > 0) {
            dst.set(src.subarray(0, s), 0);
        }
        if (insertLen > 0) {
            const insCh = Math.min(c, insertBuf.numberOfChannels - 1);
            dst.set(insertBuf.getChannelData(insCh).subarray(0, insertLen), s);
        }
        if (tailLen > 0) {
            dst.set(src.subarray(e, total), s + insertLen);
        }
    }
    return out;
}

function _avRemixChannelsFloat(clipBuf, targetChannels) {
    const srcCh = clipBuf.numberOfChannels;
    const srcLen = clipBuf.length;
    if (srcCh === targetChannels) {
        const direct = [];
        for (let c = 0; c < srcCh; c++) {
            direct.push(clipBuf.getChannelData(c));
        }
        return direct;
    }
    if (srcCh === 1 && targetChannels === 2) {
        const mono = clipBuf.getChannelData(0);
        return [mono, mono];
    }
    if (targetChannels === 1) {
        const mono = new Float32Array(srcLen);
        const inv = 1 / Math.max(1, srcCh);
        for (let c = 0; c < srcCh; c++) {
            const data = clipBuf.getChannelData(c);
            for (let i = 0; i < srcLen; i++) {
                mono[i] += data[i] * inv;
            }
        }
        return [mono];
    }
    const remixed = [];
    for (let c = 0; c < targetChannels; c++) {
        remixed.push(clipBuf.getChannelData(c % srcCh));
    }
    return remixed;
}

function _avResampleChannelLinear(src, srcRate, dstRate) {
    const srcLen = src.length;
    if (srcLen === 0) return new Float32Array(0);
    if (srcRate === dstRate) {
        const copy = new Float32Array(srcLen);
        copy.set(src);
        return copy;
    }
    const dstLen = Math.max(1, Math.round((srcLen * dstRate) / srcRate));
    const dst = new Float32Array(dstLen);
    if (srcLen === 1) {
        dst.fill(src[0]);
        return dst;
    }
    const ratio = srcRate / dstRate;
    const lastIdx = srcLen - 1;
    for (let i = 0; i < dstLen; i++) {
        const pos = i * ratio;
        const i0 = pos >= lastIdx ? lastIdx : Math.floor(pos);
        const i1 = i0 < lastIdx ? i0 + 1 : lastIdx;
        const frac = pos - i0;
        dst[i] = src[i0] + (src[i1] - src[i0]) * frac;
    }
    return dst;
}

function _avConvertClipToFormat(audioCtx, clipBuf, targetRate, targetChannels) {
    if (!clipBuf) return null;
    const sameRate = Math.round(clipBuf.sampleRate) === Math.round(targetRate);
    const sameCh = clipBuf.numberOfChannels === targetChannels;
    if (sameRate && sameCh) {
        return { buffer: clipBuf, converted: false };
    }
    const remixed = _avRemixChannelsFloat(clipBuf, targetChannels);
    const dstLen = sameRate
        ? clipBuf.length
        : Math.max(1, Math.round((clipBuf.length * targetRate) / clipBuf.sampleRate));
    const out = audioCtx.createBuffer(targetChannels, dstLen, targetRate);
    for (let c = 0; c < targetChannels; c++) {
        if (sameRate) {
            out.getChannelData(c).set(remixed[c]);
        } else {
            const resampled = _avResampleChannelLinear(remixed[c], clipBuf.sampleRate, targetRate);
            out.getChannelData(c).set(resampled.subarray(0, dstLen));
        }
    }
    return { buffer: out, converted: true };
}

function _avBytesToBase64Chunked(bytes) {
    const len = bytes.length;
    if (len === 0) return '';
    const parts = [];
    for (let offset = 0; offset < len; offset += _AV_BASE64_CHUNK_BYTES) {
        const end = Math.min(len, offset + _AV_BASE64_CHUNK_BYTES);
        let bin = '';
        for (let i = offset; i < end; i++) {
            bin += String.fromCharCode(bytes[i]);
        }
        parts.push(btoa(bin));
    }
    return parts.join('');
}

function _avWriteAscii(view, offset, text) {
    for (let i = 0; i < text.length; i++) {
        view.setUint8(offset + i, text.charCodeAt(i) & 0x7F);
    }
}

function _avEncodeBufferToWavBase64(audioBuffer, startFrame = 0, endFrame = null) {
    if (!audioBuffer || audioBuffer.length <= 0 || audioBuffer.numberOfChannels <= 0) {
        throw new Error(t('av_err_empty_result'));
    }
    const total = audioBuffer.length;
    const s = Math.max(0, Math.min(total, Math.floor(startFrame)));
    const e = endFrame === null
        ? total
        : Math.max(s, Math.min(total, Math.floor(endFrame)));
    const frameCount = e - s;
    if (frameCount <= 0) {
        throw new Error(t('av_err_empty_result'));
    }

    const numChannels = Math.max(1, audioBuffer.numberOfChannels);
    const sampleRate = Math.max(1, Math.round(audioBuffer.sampleRate));
    const dataBytes = frameCount * numChannels * 2;
    const totalBytes = 44 + dataBytes;
    if (totalBytes > _AV_MAX_IPC_WAV_BYTES) {
        const err = new Error(t('av_err_clip_too_large', { max: formatBytes(_AV_MAX_IPC_WAV_BYTES) }));
        err.code = 'clipTooLarge';
        throw err;
    }

    const outBuf = new ArrayBuffer(totalBytes);
    const view = new DataView(outBuf);
    const blockAlign = numChannels * 2;
    const byteRate = sampleRate * blockAlign;

    _avWriteAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    _avWriteAscii(view, 8, 'WAVE');
    _avWriteAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true);
    _avWriteAscii(view, 36, 'data');
    view.setUint32(40, dataBytes, true);

    const chData = [];
    for (let c = 0; c < numChannels; c++) {
        chData.push(audioBuffer.getChannelData(c));
    }

    let writeOff = 44;
    for (let f = s; f < e; f++) {
        for (let c = 0; c < numChannels; c++) {
            const raw = chData[c][f];
            const clamped = raw >= 1 ? 1 : (raw <= -1 ? -1 : (Number.isFinite(raw) ? raw : 0));
            const s16 = Math.max(-32768, Math.min(32767, Math.round(clamped * 32768)));
            view.setInt16(writeOff, s16, true);
            writeOff += 2;
        }
    }

    return _avBytesToBase64Chunked(new Uint8Array(outBuf));
}

function _avReadAscii(view, offset, length) {
    let s = '';
    for (let i = 0; i < length; i++) {
        s += String.fromCharCode(view.getUint8(offset + i));
    }
    return s;
}

function _avParsePcm16WavToBuffer(audioCtx, arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 44) return null;
    const view = new DataView(arrayBuffer);
    if (_avReadAscii(view, 0, 4) !== 'RIFF' || _avReadAscii(view, 8, 4) !== 'WAVE') {
        return null;
    }

    let audioFormat = 0;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataSize = 0;

    let pos = 12;
    const byteLen = arrayBuffer.byteLength;
    while (pos + 8 <= byteLen) {
        const chunkId = _avReadAscii(view, pos, 4);
        const chunkSize = view.getUint32(pos + 4, true);
        const bodyStart = pos + 8;
        if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= byteLen) {
            audioFormat = view.getUint16(bodyStart, true);
            channels = view.getUint16(bodyStart + 2, true);
            sampleRate = view.getUint32(bodyStart + 4, true);
            bitsPerSample = view.getUint16(bodyStart + 14, true);
        } else if (chunkId === 'data') {
            dataOffset = bodyStart;
            dataSize = Math.min(chunkSize, Math.max(0, byteLen - bodyStart));
            break;
        }
        const padded = chunkSize + (chunkSize & 1);
        if (padded <= 0 && chunkSize > 0) break;
        pos = bodyStart + padded;
    }

    if (
        audioFormat !== 1 ||
        bitsPerSample !== 16 ||
        channels < 1 ||
        channels > 2 ||
        sampleRate < 3000 ||
        sampleRate > 192000 ||
        dataOffset < 0
    ) {
        return null;
    }

    const bytesPerFrame = channels * 2;
    const frameCount = Math.floor(dataSize / bytesPerFrame);
    if (frameCount <= 0) return null;

    let buf = null;
    try {
        buf = audioCtx.createBuffer(channels, frameCount, sampleRate);
    } catch (_) {
        return null;
    }

    const outChannels = [];
    for (let c = 0; c < channels; c++) {
        outChannels.push(buf.getChannelData(c));
    }

    let readOff = dataOffset;
    for (let f = 0; f < frameCount; f++) {
        for (let c = 0; c < channels; c++) {
            outChannels[c][f] = view.getInt16(readOff, true) / 32768;
            readOff += 2;
        }
    }

    return { buffer: buf, usedFallback: false };
}

async function _avDecodeWavToAudioBuffer(audioCtx, rawBytes) {
    const ab = _avToArrayBuffer(rawBytes);
    const parsed = _avParsePcm16WavToBuffer(audioCtx, ab);
    if (parsed) return parsed;
    const decoded = await audioCtx.decodeAudioData(ab.slice(0));
    return { buffer: decoded, usedFallback: true };
}

/* ==========================================================================
   FORMATTING & METADATA SPECS
   ========================================================================== */

function _avFormatTime(sec) {
    const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
    const totalMins = Math.floor(safe / 60);
    const rem = safe - totalMins * 60;
    const whole = Math.floor(rem);
    const hundredths = Math.floor((rem - whole) * 100);
    const ss = String(whole).padStart(2, '0');
    const cc = String(hundredths).padStart(2, '0');
    if (totalMins >= 60) {
        const hrs = Math.floor(totalMins / 60);
        const mins = totalMins % 60;
        return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${ss}.${cc}`;
    }
    const mm = String(totalMins).padStart(2, '0');
    return `${mm}:${ss}.${cc}`;
}

function _avFormatHz(hz) {
    const n = Number(hz);
    if (!Number.isFinite(n) || n <= 0) return '';
    const loc = getCurrentLanguage() || 'en';
    try {
        return `${Math.round(n).toLocaleString(loc)} Hz`;
    } catch (_) {
        return `${Math.round(n).toLocaleString('en')} Hz`;
    }
}

function _avFormatChannelsLabel(channels) {
    const ch = Number(channels) || 0;
    if (ch === 1) return t('av_mono');
    if (ch === 2) return t('av_stereo');
    return ch > 0 ? `${ch} ch` : '—';
}

function _avFormatBagFlags(flags) {
    const f = Number(flags) >>> 0;
    const hex = `0x${f.toString(16).toUpperCase().padStart(2, '0')}`;
    const parts = [];
    if (f & 8) parts.push('IMA-ADPCM');
    else if (f & 2) parts.push('PCM 16-bit');
    else parts.push('PCM 8-bit');
    parts.push((f & 1) ? t('av_stereo') : t('av_mono'));
    return `${hex} · ${parts.join(', ')}`;
}

function _avBuildSpecsRowsHtml(info, liveBuffer = null, isDirty = false, pane = null, entry = null) {
    if (!info && !liveBuffer) return '';
    const locale = getCurrentLanguage() || 'en';
    const base = info || {};
    const rows = [];
    rows.push([t('av_spec_format'), base.format || '—']);
    rows.push([t('av_spec_codec'), base.codec || '—']);

    const sr = (isDirty && liveBuffer) ? Math.round(liveBuffer.sampleRate) : (base.sampleRate || (liveBuffer ? Math.round(liveBuffer.sampleRate) : 0));
    if (sr) {
        rows.push([t('av_spec_sample_rate'), `${Number(sr).toLocaleString(locale)} Hz`]);
    }
    const ch = (isDirty && liveBuffer) ? liveBuffer.numberOfChannels : (base.channels || (liveBuffer ? liveBuffer.numberOfChannels : 0));
    if (ch) {
        rows.push([t('av_spec_channels'), _avFormatChannelsLabel(ch)]);
    }
    if (base.bitsPerSample) {
        rows.push([t('av_spec_bit_depth'), t('av_bit_depth_val', { bits: base.bitsPerSample })]);
    }
    if (isDirty && liveBuffer) {
        const secStr = Number(liveBuffer.duration || 0).toFixed(2);
        const framesStr = Number(liveBuffer.length || 0).toLocaleString(locale);
        rows.push([t('av_spec_duration'), t('av_duration_frames', { sec: secStr, frames: framesStr })]);
    } else if (base.durationMs !== null && base.durationMs !== undefined) {
        const secStr = (Number(base.durationMs) / 1000).toFixed(2);
        const framesStr = Number(base.sampleFrames || 0).toLocaleString(locale);
        rows.push([t('av_spec_duration'), t('av_duration_frames', { sec: secStr, frames: framesStr })]);
    }
    if (base.bitrateKbps && !isDirty) {
        rows.push([t('av_spec_bitrate'), t('av_bitrate_val', { kbps: Number(base.bitrateKbps).toLocaleString(locale) })]);
    }
    if (base.isCompressed && base.compressionRatio && Number(base.compressionRatio) > 0 && !isDirty) {
        rows.push([t('av_spec_compression'), `${Number(base.compressionRatio).toFixed(2)}:1`]);
    }
    if (base.chunkCount !== null && base.chunkCount !== undefined && !isDirty) {
        rows.push([t('av_spec_chunks'), Number(base.chunkCount).toLocaleString(locale)]);
    }
    if (base.blockAlign !== null && base.blockAlign !== undefined) {
        rows.push([t('av_spec_block_align'), `${Number(base.blockAlign).toLocaleString(locale)} B`]);
    }
    const hasBagOffset = base.bagOffset !== null && base.bagOffset !== undefined;
    if (hasBagOffset) {
        rows.push([t('av_spec_bag_offset'), `0x${Number(base.bagOffset).toString(16).toUpperCase().padStart(8, '0')}`]);
    }
    if (base.bagFlags !== null && base.bagFlags !== undefined) {
        rows.push([t('av_spec_bag_flags'), _avFormatBagFlags(base.bagFlags)]);
    }
    if (base.bagChunkSize !== null && base.bagChunkSize !== undefined) {
        const csVal = Number(base.bagChunkSize);
        rows.push([t('av_spec_bag_chunk'), csVal > 0 ? `${csVal.toLocaleString(locale)} B` : '0 B (PCM)']);
    }
    if (entry) {
        const fileRows = buildInspectorFileMetaRows(pane, entry, {
            includeType: false,
            includeSize: true,
            sizeOverride: base.fileSize,
            includeOffset: !hasBagOffset
        });
        for (let i = 0; i < fileRows.length; i++) {
            rows.push(fileRows[i]);
        }
    }

    return rows.map(([k, v]) => `
        <span class="audio-specs-key">${escapeHtml(k)}</span>
        <span class="audio-specs-val">${escapeHtml(v)}</span>
    `).join('');
}

/* ==========================================================================
   EXPORT CLIP & SAVE AUDIO AS MODAL DIALOG
   ========================================================================== */

function _avShowSaveWavDialog({
    mode = 'saveAs',
    sourceName = 'audio.wav',
    durationSec = 0,
    selStartSec = 0,
    selEndSec = 0,
    sampleRate = 0,
    channels = 1,
    defaultFormat = 'wavPcm16',
    decodeOnlyFormat = null,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const isClip = mode === 'exportClip';
    const { stem: rawStem } = _dlgSplitStemExt(sourceName || 'audio');
    const baseStem = isClip ? `${rawStem || 'audio'}_clip` : (rawStem || 'audio');
    const initFmt = AUDIO_OUTPUT_FORMATS.some((f) => f.id === defaultFormat) ? defaultFormat : 'wavPcm16';
    const initFmtObj = AUDIO_OUTPUT_FORMATS.find((f) => f.id === initFmt) || AUDIO_OUTPUT_FORMATS[0];
    const initExt = initFmtObj ? initFmtObj.ext : '.wav';
    const initPrefs = getSessionAudioFormatPrefs(initFmt);

    const fmtOptions = AUDIO_OUTPUT_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === initFmt ? 'selected' : ''}>${escapeHtml(f.labelKey ? t(f.labelKey) : f.label)}</option>`
    ).join('');

    const chOptions = AUDIO_CHANNEL_MODES.map(
        (c) => `<option value="${c.id}" ${c.id === initPrefs.channelMode ? 'selected' : ''}>${escapeHtml(c.labelKey ? t(c.labelKey) : c.label)}</option>`
    ).join('');

    const srOptions = AUDIO_SAMPLE_RATES.map(
        (r) => `<option value="${r.value}" ${r.value === initPrefs.sampleRate ? 'selected' : ''}>${escapeHtml(r.labelKey ? t(r.labelKey) : _avFormatHz(r.value))}</option>`
    ).join('');

    const rateLabel = _avFormatHz(sampleRate) || '—';
    const chLabel = _avFormatChannelsLabel(channels);
    const summaryText = isClip
        ? t('av_dlg_clip_summary', {
            start: _avFormatTime(selStartSec),
            end: _avFormatTime(selEndSec),
            dur: Number(durationSec || 0).toFixed(2),
            rate: rateLabel,
            channels: chLabel
        })
        : t('av_dlg_audio_summary', {
            name: sourceName,
            dur: Number(durationSec || 0).toFixed(2),
            rate: rateLabel,
            channels: chLabel
        });

    const decodeOnlyHtml = (!isClip && decodeOnlyFormat)
        ? `<div class="dialog-warning-box">${escapeHtml(t('av_dlg_decode_only_note', { format: decodeOnlyFormat }))}</div>`
        : '';

    const dialog = _dlgMountDialog({
        title: isClip ? t('av_dlg_export_clip_title') : t('av_dlg_save_as_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="dialog-info-box">${escapeHtml(summaryText)}</div>
            ${decodeOnlyHtml}
            <div class="form-row">
                <label class="form-label" for="dlgAvSaveFmt">${escapeHtml(t('dlg_audio_fmt_label'))}</label>
                <div class="form-control">
                    <select id="dlgAvSaveFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_audio_fmt'))}">${fmtOptions}</select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgAvSaveCh">${escapeHtml(t('dlg_audio_ch_label'))}</label>
                <div class="form-control">
                    <select id="dlgAvSaveCh" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_audio_ch'))}">${chOptions}</select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="dlgAvSaveSr">${escapeHtml(t('dlg_audio_sr_label'))}</label>
                <div class="form-control">
                    <select id="dlgAvSaveSr" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_audio_sr'))}">${srOptions}</select>
                </div>
            </div>
            <div id="dlgAvSaveAudNote" class="dialog-info-box" style="display:none;">${escapeHtml(t('dlg_audio_aud_mono_note'))}</div>
            <div class="form-row">
                <label class="form-label" for="dlgAvSaveName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="dlgAvSaveName" class="input-dark mono" value="${escapeHtml(`${baseStem}${initExt}`)}" data-tooltip="${escapeHtml(t('tt_dlg_audio_filename'))}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${_dlgRenderDestPickerHtml('dlgAvSave', defaultDestLocation, partnerLocation)}
            <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_dlg_audio_overwrite'))}">
                <input type="checkbox" id="dlgAvSaveOverwrite">
                <span>${escapeHtml(t('dlg_audio_overwrite'))}</span>
            </label>
            <div class="dialog-error-msg" id="dlgAvSaveErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(isClip ? t('av_dlg_export_clip_ok') : t('av_dlg_save_as_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#dlgAvSaveFmt');
        const chSel = dialog.querySelector('#dlgAvSaveCh');
        const srSel = dialog.querySelector('#dlgAvSaveSr');
        const audNote = dialog.querySelector('#dlgAvSaveAudNote');
        const nameInput = dialog.querySelector('#dlgAvSaveName');
        const overwriteChk = dialog.querySelector('#dlgAvSaveOverwrite');
        const errEl = dialog.querySelector('#dlgAvSaveErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let userEditedStem = false;
        let getDest = () => defaultDestLocation;
        const draftByFormat = {
            wavPcm16: getSessionAudioFormatPrefs('wavPcm16'),
            wavImaAdpcm: getSessionAudioFormatPrefs('wavImaAdpcm'),
            audImaAdpcm: getSessionAudioFormatPrefs('audImaAdpcm')
        };

        const getFmtExt = () => {
            const found = AUDIO_OUTPUT_FORMATS.find((f) => f.id === fmtSel.value);
            return found ? found.ext : '.wav';
        };

        const sourceIsStereo = Number(channels) > 1;

        const syncFormatUi = () => {
            const curFmt = fmtSel.value;
            const isAud = curFmt === 'audImaAdpcm';
            if (audNote) audNote.style.display = (isAud && sourceIsStereo) ? 'block' : 'none';
            const fmtPrefs = draftByFormat[curFmt] || getSessionAudioFormatPrefs(curFmt);
            if (chSel) {
                chSel.value = isAud ? 'mono' : fmtPrefs.channelMode;
                chSel.disabled = isAud;
            }
            if (srSel) {
                srSel.value = String(fmtPrefs.sampleRate);
            }
            if (nameInput) {
                const ext = getFmtExt();
                if (!userEditedStem) {
                    nameInput.value = `${baseStem}${ext}`;
                } else {
                    const cur = _dlgSplitStemExt(nameInput.value.trim());
                    if (cur.stem) {
                        nameInput.value = `${cur.stem}${ext}`;
                    }
                }
            }
        };

        const validate = () => {
            const destLoc = getDest();
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const isArchiveDest = isMixLocation(destLoc) || isBagLocation(destLoc);
            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isArchiveDest });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            if (isBagLocation(destLoc)) {
                const stemCheck = _dlgSplitStemExt(nameInput.value.trim()).stem;
                if (stemCheck.length > 15 || !/^[\x20-\x7E]+$/.test(stemCheck)) {
                    errEl.textContent = t('dlg_audio_err_bag_stem');
                    btnOk.disabled = true;
                    return false;
                }
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        getDest = _dlgBindDestPicker(dialog, 'dlgAvSave', defaultDestLocation, partnerLocation, validate);

        if (chSel) {
            chSel.addEventListener('change', () => {
                const curFmt = fmtSel.value;
                if (curFmt !== 'audImaAdpcm' && draftByFormat[curFmt]) {
                    draftByFormat[curFmt].channelMode = chSel.value;
                }
            });
        }

        if (srSel) {
            srSel.addEventListener('change', () => {
                const curFmt = fmtSel.value;
                if (draftByFormat[curFmt]) {
                    draftByFormat[curFmt].sampleRate = Number(srSel.value) || 0;
                }
            });
        }

        const submit = () => {
            if (!validate()) return;
            let fileName = nameInput.value.trim();
            const ext = getFmtExt();
            if (!fileName.toLowerCase().endsWith(ext)) {
                fileName += ext;
            }
            const rawSr = Number(srSel.value);
            const targetSampleRate = (Number.isFinite(rawSr) && rawSr > 0) ? rawSr : null;
            const resolvedCh = fmtSel.value === 'audImaAdpcm' ? 'mono' : (chSel.value || 'mono');
            if (draftByFormat[fmtSel.value]) {
                draftByFormat[fmtSel.value].channelMode = resolvedCh;
                draftByFormat[fmtSel.value].sampleRate = Number.isFinite(rawSr) ? rawSr : 0;
            }
            Object.keys(draftByFormat).forEach((fid) => {
                saveSessionAudioFormatPrefs(fid, draftByFormat[fid]);
            });
            finish({
                outputFormat: fmtSel.value,
                channelMode: resolvedCh,
                sampleRate: targetSampleRate,
                fileName,
                destLocation: getDest(),
                overwrite: !!overwriteChk.checked
            });
        };

        fmtSel.addEventListener('change', () => {
            syncFormatUi();
            validate();
        });

        nameInput.addEventListener('input', () => {
            userEditedStem = true;
            validate();
        });

        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });

        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        syncFormatUi();
        validate();
        requestAnimationFrame(() => {
            if (nameInput) {
                nameInput.focus();
                const parts = _dlgSplitStemExt(nameInput.value);
                nameInput.setSelectionRange(0, parts.stem.length);
            }
        });
    });
}

/* ==========================================================================
   INTERACTIVE AUDIO PLAYER & WAVEFORM EDITOR
   ========================================================================== */

async function _avRenderAudioViewer(pane, entry, mountEl, opts = {}) {
    const isPip = !!(opts && opts.mode === 'pip');
    const isPipSnapshot = Boolean(isPip || (opts && opts.isPipSnapshot));
    if (!pane || !entry || !mountEl) {
        if (!isPip) cleanupAudioInspector();
        return;
    }

    const inst = _avBeginMount(mountEl, isPip);
    const target = buildAudioTarget(pane, entry);
    if (!target) return;

    const targetKey = _avTargetKey(target);
    let rebound = null;
    if (!isPip && _avPendingRebind) {
        if (_avPendingRebind.targetKey === targetKey) {
            rebound = _avPendingRebind;
        }
        _avPendingRebind = null;
    }

    const shouldForceAutoplay = !isPip && !rebound && _avPendingAutoplayTargetKey === targetKey;
    if (shouldForceAutoplay) {
        _avPendingAutoplayTargetKey = null;
    }

    const seq = inst.seq;
    const isStale = () => _avIsStale(mountEl, inst, seq);

    const initVol = _avClampVolume(state.prefs.audioVolume);
    const initMuted = !!state.prefs.audioMuted;
    const initLoop = !!state.prefs.audioLoop;
    const initAutoplay = !!state.prefs.audioAutoplay;

    mountEl.innerHTML = `
        <div class="audio-player audio-player-card" tabindex="-1" data-av-card>
            <div class="audio-waveform-wrap" data-av-wave-wrap>
                <canvas class="audio-waveform-canvas" data-av-canvas></canvas>
                <div class="audio-wave-hover" data-av-hover>00:00.00</div>
            </div>
            <div class="av-edit-bar" data-av-edit-bar>
                <div class="av-edit-status">
                    <span class="av-sel-pill is-hint" data-av-sel-pill>${escapeHtml(t('av_sel_hint'))}</span>
                    <span class="av-dirty-badge" data-av-dirty-badge hidden>${escapeHtml(t('av_dirty_badge'))}</span>
                </div>
                <div class="av-edit-actions">
                    <button type="button" class="av-edit-btn" data-av-cut disabled aria-label="${escapeHtml(t('av_btn_cut'))}" data-tooltip="${escapeHtml(t('tt_av_cut'))}">${ICONS.cut}</button>
                    <button type="button" class="av-edit-btn" data-av-copy disabled aria-label="${escapeHtml(t('av_btn_copy'))}" data-tooltip="${escapeHtml(t('tt_av_copy'))}">${ICONS.copy}</button>
                    <button type="button" class="av-edit-btn" data-av-paste aria-label="${escapeHtml(t('av_btn_paste'))}" data-tooltip="${escapeHtml(t('tt_av_paste'))}">${ICONS.paste}</button>
                    <button type="button" class="av-edit-btn" data-av-delete disabled aria-label="${escapeHtml(t('av_btn_delete'))}" data-tooltip="${escapeHtml(t('tt_av_delete'))}">${ICONS.trash}</button>
                    <button type="button" class="av-edit-btn" data-av-trim disabled data-tooltip="${escapeHtml(t('tt_av_trim'))}">${ICONS.crop}<span>${escapeHtml(t('av_btn_trim'))}</span></button>
                    <button type="button" class="av-edit-btn" data-av-export-clip disabled data-tooltip="${escapeHtml(t('tt_av_export_clip'))}">${ICONS.download}<span>${escapeHtml(t('av_btn_export_clip'))}</span></button>
                    <span class="av-edit-sep" aria-hidden="true"></span>
                    <button type="button" class="av-edit-btn" data-av-undo disabled aria-label="${escapeHtml(t('av_btn_undo'))}" data-tooltip="${escapeHtml(t('tt_av_undo'))}">${ICONS.undo}</button>
                    <button type="button" class="av-edit-btn" data-av-redo disabled aria-label="${escapeHtml(t('av_btn_redo'))}" data-tooltip="${escapeHtml(t('tt_av_redo'))}">${ICONS.redo}</button>
                    <span class="av-edit-sep" aria-hidden="true"></span>
                    <button type="button" class="av-edit-btn" data-av-save disabled data-tooltip="${escapeHtml(t('tt_av_save'))}">${ICONS.save}<span>${escapeHtml(t('av_btn_save'))}</span></button>
                    <button type="button" class="av-edit-btn" data-av-save-as data-tooltip="${escapeHtml(t('tt_av_save_as'))}">${_AV_SVG.saveAs}<span>${escapeHtml(t('av_btn_save_as'))}</span></button>
                </div>
            </div>
            <div class="audio-transport-row">
                <button type="button" class="audio-play-btn" data-av-play aria-label="${escapeHtml(t('av_btn_play'))}" data-tooltip="${escapeHtml(t('tt_av_play'))}">${ICONS.play}</button>
                <button type="button" class="audio-toggle-btn" data-av-stop aria-label="${escapeHtml(t('av_btn_stop'))}" data-tooltip="${escapeHtml(t('tt_av_stop'))}">${ICONS.stop}</button>
                <button type="button" class="audio-toggle-btn${initLoop ? ' active' : ''}" data-av-loop data-tooltip="${escapeHtml(t('tt_av_loop'))}">${ICONS.repeat}<span>${escapeHtml(t('av_btn_loop'))}</span></button>
                <button type="button" class="audio-toggle-btn${initAutoplay ? ' active' : ''}" data-av-autoplay data-tooltip="${escapeHtml(t('tt_av_autoplay'))}">${ICONS.zap}<span>${escapeHtml(t('av_btn_autoplay'))}</span></button>
                <span class="audio-time-readout" data-av-time>00:00.00 / 00:00.00</span>
            </div>
            <div class="audio-vol-row">
                <button type="button" class="audio-toggle-btn${initMuted ? ' active' : ''}" data-av-mute data-tooltip="${escapeHtml(t('tt_av_mute'))}">${initMuted || initVol === 0 ? ICONS.volumeMuted : ICONS.volume}</button>
                <input type="range" class="audio-vol-slider" data-av-vol min="0" max="100" step="1" value="${initVol}" data-tooltip="${escapeHtml(t('tt_av_volume'))}">
                <span class="audio-vol-label" data-av-vol-label>${initMuted ? '0%' : `${initVol}%`}</span>
            </div>
            <div class="audio-actions-row">
                <button type="button" class="media-btn" data-av-convert data-tooltip="${escapeHtml(t('tt_av_convert'))}">
                    ${ICONS.download}
                    <span>${escapeHtml(t('av_btn_convert'))}</span>
                </button>
            </div>
            <div class="inspector-specs-section">
                ${entry && entry.name ? `<div class="inspector-specs-title">${escapeHtml(entry.name)}</div>` : ''}
                <div class="audio-specs-grid" data-av-specs>
                    <span class="audio-specs-key">${escapeHtml(t('av_spec_format'))}</span>
                    <span class="audio-specs-val">${escapeHtml(t('av_loading'))}</span>
                    ${buildInspectorFileMetaRows(pane, entry, { includeType: false, includeSize: true }).map(([k, v]) => `
                        <span class="audio-specs-key">${escapeHtml(k)}</span>
                        <span class="audio-specs-val">${escapeHtml(v)}</span>
                    `).join('')}
                </div>
            </div>
        </div>
    `;

    const cardEl = mountEl.querySelector('[data-av-card]');
    const waveWrap = mountEl.querySelector('[data-av-wave-wrap]');
    const canvas = mountEl.querySelector('[data-av-canvas]');
    const hoverBadge = mountEl.querySelector('[data-av-hover]');
    const selPill = mountEl.querySelector('[data-av-sel-pill]');
    const dirtyBadge = mountEl.querySelector('[data-av-dirty-badge]');
    const cutBtn = mountEl.querySelector('[data-av-cut]');
    const copyBtn = mountEl.querySelector('[data-av-copy]');
    const pasteBtn = mountEl.querySelector('[data-av-paste]');
    const deleteBtn = mountEl.querySelector('[data-av-delete]');
    const trimBtn = mountEl.querySelector('[data-av-trim]');
    const exportClipBtn = mountEl.querySelector('[data-av-export-clip]');
    const undoBtn = mountEl.querySelector('[data-av-undo]');
    const redoBtn = mountEl.querySelector('[data-av-redo]');
    const saveBtn = mountEl.querySelector('[data-av-save]');
    const saveAsBtn = mountEl.querySelector('[data-av-save-as]');
    const playBtn = mountEl.querySelector('[data-av-play]');
    const stopBtn = mountEl.querySelector('[data-av-stop]');
    const timeEl = mountEl.querySelector('[data-av-time]');
    const loopBtn = mountEl.querySelector('[data-av-loop]');
    const autoplayBtn = mountEl.querySelector('[data-av-autoplay]');
    const muteBtn = mountEl.querySelector('[data-av-mute]');
    const volSlider = mountEl.querySelector('[data-av-vol]');
    const volLabel = mountEl.querySelector('[data-av-vol-label]');
    const convertBtn = mountEl.querySelector('[data-av-convert]');
    const specsEl = mountEl.querySelector('[data-av-specs]');

    let audioInfo = rebound ? rebound.audioInfo : null;
    let peaks = rebound && Array.isArray(rebound.peaks) ? rebound.peaks : [];
    let decodedBuffer = rebound ? rebound.decodedBuffer : null;
    let usedFallbackDecode = rebound ? !!rebound.usedFallbackDecode : false;
    let decodePromise = null;
    let sourceNode = null;
    let streamAudio = null;
    let isPlaying = false;
    let isLoadingDecode = false;
    let isBusyOp = false;
    let loadFailed = false;
    let pauseOffsetSec = rebound && Number.isFinite(rebound.pauseOffsetSec) ? rebound.pauseOffsetSec : 0;
    let playStartCtxTime = 0;
    let playStartOffsetSec = 0;
    let playRangeStart = 0;
    let playRangeEnd = 0;
    let playIsSelection = false;
    let rafId = null;
    let hoverRatio = null;
    let isScrubbing = false;
    let isRightDragging = false;
    let rightDragMoved = false;
    let rightDragStartX = 0;
    let rightDragAnchorRatio = 0;
    let rightDragPointerId = null;
    let selStartSec = rebound && Number.isFinite(rebound.selStartSec) ? rebound.selStartSec : null;
    let selEndSec = rebound && Number.isFinite(rebound.selEndSec) ? rebound.selEndSec : null;
    const undoStack = rebound && Array.isArray(rebound.undoStack) ? rebound.undoStack : [];
    const redoStack = rebound && Array.isArray(rebound.redoStack) ? rebound.redoStack : [];
    let revSeq = rebound && Number.isFinite(rebound.revSeq) ? rebound.revSeq : 0;
    let mutationRev = rebound && Number.isFinite(rebound.mutationRev) ? rebound.mutationRev : 0;
    let savedRev = rebound && Number.isFinite(rebound.savedRev) ? rebound.savedRev : 0;
    let lastNotifiedDirty = null;
    let transferredToRebind = false;
    let resizeObs = null;
    let unsubDpr = null;

    const focusCard = () => {
        if (cardEl && typeof cardEl.focus === 'function') {
            try { cardEl.focus({ preventScroll: true }); } catch (_) {}
        }
    };

    const isDirty = () => mutationRev !== savedRev;

    const isStreamMode = () => Boolean(audioInfo && audioInfo.streamUrl && !decodedBuffer);

    const applyStreamAudioVolume = () => {
        if (!streamAudio) return;
        const vol = _avClampVolume(state.prefs.audioVolume);
        const muted = !!state.prefs.audioMuted;
        streamAudio.muted = muted;
        streamAudio.volume = muted ? 0 : Math.max(0, Math.min(1, vol / 100));
    };

    const destroyStreamAudio = () => {
        if (!streamAudio) return;
        const el = streamAudio;
        streamAudio = null;
        try { el.pause(); } catch (_) {}
        try { el.removeAttribute('src'); el.load(); } catch (_) {}
    };

    const getDurationSec = () => {
        if (decodedBuffer && Number.isFinite(decodedBuffer.duration) && decodedBuffer.duration > 0) {
            return decodedBuffer.duration;
        }
        if (streamAudio && Number.isFinite(streamAudio.duration) && streamAudio.duration > 0) {
            return streamAudio.duration;
        }
        if (audioInfo && Number.isFinite(Number(audioInfo.durationMs)) && Number(audioInfo.durationMs) > 0) {
            return Number(audioInfo.durationMs) / 1000;
        }
        return 0;
    };

    const hasActiveSelection = () => {
        const dur = getDurationSec();
        return (
            dur > 0 &&
            selStartSec !== null &&
            selEndSec !== null &&
            Number.isFinite(selStartSec) &&
            Number.isFinite(selEndSec) &&
            selEndSec > selStartSec + 0.00001
        );
    };

    const clampSelectionToBuffer = () => {
        const dur = getDurationSec();
        if (dur <= 0 || selStartSec === null || selEndSec === null) {
            selStartSec = null;
            selEndSec = null;
            return;
        }
        if (decodedBuffer && decodedBuffer.length > 0 && decodedBuffer.sampleRate > 0) {
            const sr = decodedBuffer.sampleRate;
            const total = decodedBuffer.length;
            const s = Math.max(0, Math.min(total, Math.round(selStartSec * sr)));
            const e = Math.max(s, Math.min(total, Math.round(selEndSec * sr)));
            if (e <= s) {
                selStartSec = null;
                selEndSec = null;
            } else {
                selStartSec = s / sr;
                selEndSec = e / sr;
            }
            return;
        }
        const s = Math.max(0, Math.min(dur, selStartSec));
        const e = Math.max(s, Math.min(dur, selEndSec));
        if (e <= s + 0.00001) {
            selStartSec = null;
            selEndSec = null;
        } else {
            selStartSec = s;
            selEndSec = e;
        }
    };

    const getSelectionFrames = (buf) => {
        if (!buf || buf.length <= 0 || !hasActiveSelection()) return null;
        const total = buf.length;
        const sr = buf.sampleRate;
        const s = Math.max(0, Math.min(total, Math.round(selStartSec * sr)));
        const e = Math.max(s, Math.min(total, Math.round(selEndSec * sr)));
        if (e <= s) return null;
        return { startFrame: s, endFrame: e };
    };

    const totalHistoryBytes = () => {
        let sum = 0;
        for (let i = 0; i < undoStack.length; i++) {
            sum += _avBufferByteSize(undoStack[i].buffer);
        }
        for (let i = 0; i < redoStack.length; i++) {
            sum += _avBufferByteSize(redoStack[i].buffer);
        }
        return sum;
    };

    const enforceHistoryBudget = (preferDropRedo = false) => {
        while (undoStack.length > _AV_MAX_UNDO_STEPS) {
            undoStack.shift();
        }
        while (redoStack.length > _AV_MAX_UNDO_STEPS) {
            redoStack.shift();
        }
        while (totalHistoryBytes() > _AV_MAX_UNDO_BYTES) {
            if (preferDropRedo && redoStack.length > 0) {
                redoStack.shift();
            } else if (undoStack.length > 0) {
                undoStack.shift();
            } else if (redoStack.length > 0) {
                redoStack.shift();
            } else {
                break;
            }
        }
    };

    const getCurrentTimeSec = () => {
        const dur = getDurationSec();
        if (!isPlaying) {
            return dur > 0 ? Math.max(0, Math.min(dur, pauseOffsetSec)) : 0;
        }
        if (isStreamMode() && streamAudio) {
            const tCur = Number(streamAudio.currentTime);
            const safeCur = Number.isFinite(tCur) && tCur >= 0 ? tCur : pauseOffsetSec;
            return dur > 0 ? Math.max(0, Math.min(dur, safeCur)) : safeCur;
        }
        if (!_avAudioCtx) {
            return dur > 0 ? Math.max(0, Math.min(dur, pauseOffsetSec)) : 0;
        }
        const elapsed = Math.max(0, _avAudioCtx.currentTime - playStartCtxTime);
        if (dur <= 0) return elapsed;
        const rLen = playRangeEnd - playRangeStart;
        if (rLen <= 0) return Math.max(0, Math.min(dur, playRangeStart));
        if (state.prefs.audioLoop) {
            const rel = Math.max(0, playStartOffsetSec - playRangeStart) + elapsed;
            return playRangeStart + (rel % rLen);
        }
        return Math.min(playRangeEnd, playStartOffsetSec + elapsed);
    };

    const syncSpecsUi = () => {
        if (!specsEl || isStale() || loadFailed) return;
        if (audioInfo || decodedBuffer) {
            specsEl.innerHTML = _avBuildSpecsRowsHtml(audioInfo, decodedBuffer, isDirty(), pane, entry);
        }
    };

    const syncDirtyNotification = () => {
        const dirty = isDirty();
        if (dirty !== lastNotifiedDirty) {
            lastNotifiedDirty = dirty;
            if (opts && typeof opts.onDirtyChange === 'function') {
                try { opts.onDirtyChange(dirty); } catch (_) {}
            }
        }
    };

    const syncEditUi = () => {
        if (isStale()) return;
        const hasSel = hasActiveSelection();
        const dirty = isDirty();
        const hasAudio = !loadFailed && (Boolean(decodedBuffer) || Boolean(audioInfo));
        const busy = isBusyOp || isLoadingDecode;

        if (waveWrap) {
            waveWrap.classList.toggle('has-selection', hasSel);
        }

        if (selPill) {
            if (hasSel) {
                const dur = Math.max(0, selEndSec - selStartSec);
                selPill.textContent = t('av_sel_range', {
                    start: _avFormatTime(selStartSec),
                    end: _avFormatTime(selEndSec),
                    dur: dur.toFixed(2)
                });
                selPill.classList.remove('is-hint');
                selPill.classList.add('has-selection');
            } else {
                selPill.textContent = t('av_sel_hint');
                selPill.classList.add('is-hint');
                selPill.classList.remove('has-selection');
            }
        }

        if (dirtyBadge) {
            dirtyBadge.hidden = !dirty;
        }

        const streamOnly = isStreamMode();
        if (cutBtn) cutBtn.disabled = busy || streamOnly || !hasAudio || !hasSel;
        if (copyBtn) copyBtn.disabled = busy || streamOnly || !hasAudio || !hasSel;
        if (pasteBtn) pasteBtn.disabled = busy || streamOnly || !hasAudio;
        if (deleteBtn) deleteBtn.disabled = busy || streamOnly || !hasAudio || !hasSel;
        if (trimBtn) trimBtn.disabled = busy || streamOnly || !hasAudio || !hasSel;
        if (exportClipBtn) exportClipBtn.disabled = busy || streamOnly || !hasAudio || !hasSel;
        if (undoBtn) undoBtn.disabled = busy || streamOnly || undoStack.length === 0;
        if (redoBtn) redoBtn.disabled = busy || streamOnly || redoStack.length === 0;
        if (saveBtn) {
            saveBtn.disabled = busy || streamOnly || !hasAudio || !dirty;
            saveBtn.classList.toggle('is-dirty', dirty && !busy && !streamOnly);
        }
        if (saveAsBtn) saveAsBtn.disabled = busy || streamOnly || !hasAudio;

        syncDirtyNotification();
    };

    const syncTransportUi = () => {
        if (isStale()) return;
        const dur = getDurationSec();
        const cur = getCurrentTimeSec();
        if (timeEl) {
            timeEl.textContent = isLoadingDecode
                ? t('av_decoding')
                : `${_avFormatTime(cur)} / ${_avFormatTime(dur)}`;
        }
        if (playBtn) {
            playBtn.innerHTML = isPlaying ? ICONS.pause : ICONS.play;
            playBtn.classList.toggle('playing', isPlaying);
            playBtn.disabled = isLoadingDecode || loadFailed;
            playBtn.setAttribute('aria-label', isPlaying ? t('av_btn_pause') : t('av_btn_play'));
        }
    };

    const drawWaveform = () => {
        if (!canvas || !waveWrap || isStale()) return;
        const rect = waveWrap.getBoundingClientRect();
        const cssW = Math.max(40, Math.floor(rect.width));
        const cssH = Math.max(40, Math.floor(rect.height));
        const dpr = window.devicePixelRatio || 1;
        const targetW = Math.max(1, Math.round(cssW * dpr));
        const targetH = Math.max(1, Math.round(cssH * dpr));
        if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);

        const midY = cssH / 2;
        const dur = getDurationSec();
        const cur = getCurrentTimeSec();
        const progress = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
        const hasSel = hasActiveSelection() && dur > 0;
        const selR0 = hasSel ? Math.max(0, Math.min(1, selStartSec / dur)) : 0;
        const selR1 = hasSel ? Math.max(selR0, Math.min(1, selEndSec / dur)) : 0;

        // Translucent blue selection fill behind bars
        if (hasSel) {
            const sx0 = selR0 * cssW;
            const sx1 = selR1 * cssW;
            ctx.fillStyle = 'rgba(59, 130, 246, 0.26)';
            ctx.fillRect(sx0, 0, Math.max(1, sx1 - sx0), cssH);
        }

        // Subtle center baseline
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(midY) + 0.5);
        ctx.lineTo(cssW, Math.round(midY) + 0.5);
        ctx.stroke();

        // Mirrored amplitude bars (blue accent inside active range, green outside)
        const count = peaks.length > 0 ? peaks.length : _AV_WAVEFORM_BARS;
        const step = cssW / count;
        const barW = Math.max(1, step - 1);
        const maxHalfH = Math.max(4, (cssH / 2) - 6);

        for (let i = 0; i < count; i++) {
            const amp = peaks.length > 0 ? Math.max(0, Math.min(1, Number(peaks[i]) || 0)) : 0.04;
            const halfH = Math.max(1.5, amp * maxHalfH);
            const x = i * step;
            const barRatio = (i + 0.5) / count;
            if (hasSel && barRatio >= selR0 && barRatio <= selR1) {
                ctx.fillStyle = barRatio <= progress ? '#60a5fa' : '#3b82f6';
            } else if (barRatio <= progress) {
                ctx.fillStyle = '#00ffaa';
            } else if (hoverRatio !== null && barRatio <= hoverRatio && barRatio > progress) {
                ctx.fillStyle = 'rgba(0, 204, 255, 0.42)';
            } else {
                ctx.fillStyle = '#3b4a62';
            }
            ctx.fillRect(x, midY - halfH, barW, halfH * 2);
        }

        // Crisp vertical range boundary lines
        if (hasSel) {
            const bx0 = Math.max(0.75, Math.min(cssW - 0.75, selR0 * cssW));
            const bx1 = Math.max(0.75, Math.min(cssW - 0.75, selR1 * cssW));
            ctx.strokeStyle = '#93c5fd';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(bx0, 0);
            ctx.lineTo(bx0, cssH);
            ctx.moveTo(bx1, 0);
            ctx.lineTo(bx1, cssH);
            ctx.stroke();
        }

        // Hover guide hairline
        if (hoverRatio !== null && !rightDragMoved) {
            const hx = Math.round(hoverRatio * cssW) + 0.5;
            ctx.strokeStyle = 'rgba(0, 204, 255, 0.55)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(hx, 0);
            ctx.lineTo(hx, cssH);
            ctx.stroke();
        }

        // Playhead glow line
        const px = Math.max(0.5, Math.min(cssW - 0.5, progress * cssW));
        ctx.save();
        ctx.strokeStyle = '#00ffaa';
        ctx.lineWidth = 1.5;
        ctx.shadowColor = 'rgba(0, 255, 170, 0.65)';
        ctx.shadowBlur = 6;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, cssH);
        ctx.stroke();
        ctx.restore();
    };

    const stopRaf = () => {
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
    };

    const tickProgress = () => {
        if (isStale() || !isPlaying) {
            stopRaf();
            return;
        }
        if (isStreamMode() && streamAudio && playIsSelection && playRangeEnd > playRangeStart) {
            const tCur = Number(streamAudio.currentTime) || 0;
            if (tCur >= playRangeEnd - 0.01) {
                if (state.prefs.audioLoop) {
                    try { streamAudio.currentTime = playRangeStart; } catch (_) {}
                } else {
                    try { streamAudio.pause(); } catch (_) {}
                    isPlaying = false;
                    pauseOffsetSec = hasActiveSelection() ? selStartSec : playRangeStart;
                    stopRaf();
                    syncTransportUi();
                    drawWaveform();
                    return;
                }
            }
        }
        syncTransportUi();
        drawWaveform();
        rafId = requestAnimationFrame(tickProgress);
    };

    const ensureStreamAudio = () => {
        const url = audioInfo && audioInfo.streamUrl ? String(audioInfo.streamUrl) : '';
        if (!url) return null;
        if (streamAudio && streamAudio._ameSrc === url) {
            applyStreamAudioVolume();
            return streamAudio;
        }
        destroyStreamAudio();
        const el = new Audio();
        el.preload = 'auto';
        el.src = url;
        el._ameSrc = url;
        el.addEventListener('ended', () => {
            if (streamAudio !== el || isStale()) return;
            if (state.prefs.audioLoop) {
                const targetStart = (playIsSelection && hasActiveSelection()) ? selStartSec : 0;
                try { el.currentTime = Math.max(0, targetStart); } catch (_) {}
                el.play().catch(() => {});
                return;
            }
            isPlaying = false;
            pauseOffsetSec = (playIsSelection && hasActiveSelection()) ? selStartSec : 0;
            stopRaf();
            syncTransportUi();
            drawWaveform();
        });
        streamAudio = el;
        applyStreamAudioVolume();
        return el;
    };

    const stopSourceNode = () => {
        if (sourceNode) {
            try { sourceNode.onended = null; } catch (_) {}
            try { sourceNode.stop(); } catch (_) {}
            try { sourceNode.disconnect(); } catch (_) {}
            sourceNode = null;
        }
    };

    const ensureDecoded = async () => {
        if (decodedBuffer) return decodedBuffer;
        if (decodePromise) return decodePromise;
        isLoadingDecode = true;
        syncTransportUi();
        syncEditUi();
        decodePromise = (async () => {
            try {
                const ctx = _avEnsureAudioContext();
                const rawWav = await api.decodeAudioWav({ target });
                if (isStale()) return null;
                const res = await _avDecodeWavToAudioBuffer(ctx, rawWav);
                if (isStale()) return null;
                decodedBuffer = res.buffer;
                usedFallbackDecode = !!res.usedFallback;
                if (peaks.length === 0) {
                    peaks = _avComputePeaksFromBuffer(decodedBuffer);
                }
                clampSelectionToBuffer();
                return decodedBuffer;
            } finally {
                isLoadingDecode = false;
                decodePromise = null;
                syncTransportUi();
                syncEditUi();
                drawWaveform();
            }
        })();
        return decodePromise;
    };

    const startPlayback = async (explicitOffsetSec = null) => {
        if (isStale() || loadFailed) return;
        if (isStreamMode()) {
            try {
                const el = ensureStreamAudio();
                if (!el || isStale()) return;
                const dur = getDurationSec();
                if (dur <= 0) return;

                const useSel = explicitOffsetSec === null && hasActiveSelection();
                const rangeStart = useSel ? Math.max(0, Math.min(dur, selStartSec)) : 0;
                const rangeEnd = useSel ? Math.max(rangeStart, Math.min(dur, selEndSec)) : dur;
                const rangeDur = Math.max(0, rangeEnd - rangeStart);
                if (rangeDur <= 0.00001) return;

                let startAt;
                if (explicitOffsetSec !== null) {
                    startAt = Number.isFinite(explicitOffsetSec) ? explicitOffsetSec : 0;
                    if (startAt < 0) startAt = 0;
                    if (!state.prefs.audioLoop && startAt >= dur - 0.015) {
                        startAt = 0;
                    } else if (startAt >= dur) {
                        startAt = startAt % dur;
                    }
                } else if (useSel) {
                    if (pauseOffsetSec >= rangeStart && pauseOffsetSec < rangeEnd - 0.015) {
                        startAt = pauseOffsetSec;
                    } else {
                        startAt = rangeStart;
                    }
                } else {
                    startAt = Number.isFinite(pauseOffsetSec) && pauseOffsetSec >= 0 ? pauseOffsetSec : 0;
                    if (!state.prefs.audioLoop && startAt >= dur - 0.015) {
                        startAt = 0;
                    } else if (startAt >= dur) {
                        startAt = startAt % dur;
                    }
                }

                stopSourceNode();
                if (isPip) {
                    if (opts && typeof opts.onAudioPlay === 'function') {
                        opts.onAudioPlay();
                    }
                    if (_avShouldAutoPauseOtherMedia() && _avActivePlayerCtx && typeof _avActivePlayerCtx.pausePlayback === 'function') {
                        _avActivePlayerCtx.pausePlayback();
                    }
                } else {
                    if (opts && typeof opts.onAudioPlay === 'function') {
                        opts.onAudioPlay();
                    }
                    if (_avShouldAutoPauseOtherMedia() && typeof pauseOtherMediaInstances === 'function') {
                        pauseOtherMediaInstances('docked');
                    }
                }
                if (isStale()) return;

                el.loop = !!state.prefs.audioLoop && !useSel;
                applyStreamAudioVolume();
                pauseOffsetSec = startAt;
                playStartOffsetSec = startAt;
                playRangeStart = rangeStart;
                playRangeEnd = rangeEnd;
                playIsSelection = useSel;
                isPlaying = true;

                const applySeek = () => {
                    if (Math.abs((Number(el.currentTime) || 0) - startAt) > 0.02) {
                        try { el.currentTime = startAt; } catch (_) {}
                    }
                };
                if (el.readyState >= 1) {
                    applySeek();
                } else if (startAt > 0) {
                    el.addEventListener('loadedmetadata', () => {
                        if (streamAudio === el && isPlaying) applySeek();
                    }, { once: true });
                }

                if (el.paused) {
                    await el.play();
                    if (isStale() || streamAudio !== el || !isPlaying) {
                        try { el.pause(); } catch (_) {}
                        return;
                    }
                }

                syncTransportUi();
                drawWaveform();
                stopRaf();
                rafId = requestAnimationFrame(tickProgress);
            } catch (err) {
                isPlaying = false;
                if (streamAudio) {
                    try { streamAudio.pause(); } catch (_) {}
                }
                stopRaf();
                syncTransportUi();
                if (!isStale()) {
                    showNotification(err && err.message ? err.message : t('av_playback_error'), 'error', 4500);
                }
            }
            return;
        }
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return;
            const ctx = _avEnsureAudioContext();
            if (ctx.state === 'suspended') {
                await ctx.resume();
            }
            if (isStale()) return;

            const dur = buf.duration || getDurationSec();
            if (dur <= 0) return;

            const useSel = explicitOffsetSec === null && hasActiveSelection();
            const rangeStart = useSel ? Math.max(0, Math.min(dur, selStartSec)) : 0;
            const rangeEnd = useSel ? Math.max(rangeStart, Math.min(dur, selEndSec)) : dur;
            const rangeDur = Math.max(0, rangeEnd - rangeStart);
            if (rangeDur <= 0.00001) return;

            let startAt;
            if (explicitOffsetSec !== null) {
                startAt = Number.isFinite(explicitOffsetSec) ? explicitOffsetSec : 0;
                if (startAt < 0) startAt = 0;
                if (!state.prefs.audioLoop && startAt >= dur - 0.015) {
                    startAt = 0;
                } else if (startAt >= dur) {
                    startAt = startAt % dur;
                }
            } else if (useSel) {
                if (pauseOffsetSec >= rangeStart && pauseOffsetSec < rangeEnd - 0.015) {
                    startAt = pauseOffsetSec;
                } else {
                    startAt = rangeStart;
                }
            } else {
                startAt = Number.isFinite(pauseOffsetSec) && pauseOffsetSec >= 0 ? pauseOffsetSec : 0;
                if (!state.prefs.audioLoop && startAt >= dur - 0.015) {
                    startAt = 0;
                } else if (startAt >= dur) {
                    startAt = startAt % dur;
                }
            }

            stopSourceNode();
            if (isPip) {
                if (opts && typeof opts.onAudioPlay === 'function') {
                    opts.onAudioPlay();
                }
                if (_avShouldAutoPauseOtherMedia() && _avActivePlayerCtx && typeof _avActivePlayerCtx.pausePlayback === 'function') {
                    _avActivePlayerCtx.pausePlayback();
                }
            } else {
                if (opts && typeof opts.onAudioPlay === 'function') {
                    opts.onAudioPlay();
                }
                if (_avShouldAutoPauseOtherMedia() && typeof pauseOtherMediaInstances === 'function') {
                    pauseOtherMediaInstances('docked');
                }
            }
            if (isStale()) return;

            const src = ctx.createBufferSource();
            src.buffer = buf;
            const looping = !!state.prefs.audioLoop;
            src.loop = looping;
            if (looping && useSel) {
                src.loopStart = rangeStart;
                src.loopEnd = rangeEnd;
            }
            src.connect(_avGainNode);

            sourceNode = src;
            pauseOffsetSec = startAt;
            playStartOffsetSec = startAt;
            playStartCtxTime = ctx.currentTime;
            playRangeStart = rangeStart;
            playRangeEnd = rangeEnd;
            playIsSelection = useSel;
            isPlaying = true;

            src.onended = () => {
                if (sourceNode !== src || isStale()) return;
                sourceNode = null;
                if (!src.loop) {
                    isPlaying = false;
                    pauseOffsetSec = (playIsSelection && hasActiveSelection()) ? selStartSec : 0;
                    stopRaf();
                    syncTransportUi();
                    drawWaveform();
                }
            };

            if (!looping && useSel) {
                const playDur = Math.max(0.0005, rangeEnd - startAt);
                src.start(0, startAt, playDur);
            } else {
                src.start(0, startAt);
            }

            syncTransportUi();
            drawWaveform();
            stopRaf();
            rafId = requestAnimationFrame(tickProgress);
        } catch (err) {
            isPlaying = false;
            stopSourceNode();
            stopRaf();
            syncTransportUi();
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_playback_error'), 'error', 4500);
            }
        }
    };

    const pausePlayback = () => {
        if (!isPlaying) return;
        pauseOffsetSec = getCurrentTimeSec();
        isPlaying = false;
        stopSourceNode();
        if (streamAudio) {
            try { streamAudio.pause(); } catch (_) {}
        }
        stopRaf();
        syncTransportUi();
        drawWaveform();
    };

    const stopPlayback = () => {
        isPlaying = false;
        pauseOffsetSec = hasActiveSelection() ? selStartSec : 0;
        playIsSelection = false;
        stopSourceNode();
        if (streamAudio) {
            try { streamAudio.pause(); } catch (_) {}
            try { streamAudio.currentTime = pauseOffsetSec; } catch (_) {}
        }
        stopRaf();
        syncTransportUi();
        drawWaveform();
    };

    const togglePlayback = () => {
        if (isPlaying) {
            pausePlayback();
        } else {
            startPlayback();
        }
    };

    const clearSelection = ({ resumeFullIfPlayingSel = false } = {}) => {
        const hadSel = selStartSec !== null || selEndSec !== null;
        selStartSec = null;
        selEndSec = null;
        if (!hadSel) return false;
        if (resumeFullIfPlayingSel && isPlaying && playIsSelection) {
            const cur = getCurrentTimeSec();
            startPlayback(cur);
        }
        syncEditUi();
        drawWaveform();
        return true;
    };

    const setSelectionFromRatios = (rA, rB) => {
        const dur = getDurationSec();
        if (dur <= 0) return;
        const r0 = Math.max(0, Math.min(1, Math.min(rA, rB)));
        const r1 = Math.max(0, Math.min(1, Math.max(rA, rB)));
        if (decodedBuffer && decodedBuffer.length > 0 && decodedBuffer.sampleRate > 0) {
            const total = decodedBuffer.length;
            const sr = decodedBuffer.sampleRate;
            const s = Math.max(0, Math.min(total, Math.floor(r0 * total)));
            const e = Math.max(s, Math.min(total, Math.ceil(r1 * total)));
            if (e > s) {
                selStartSec = s / sr;
                selEndSec = e / sr;
            } else {
                selStartSec = null;
                selEndSec = null;
            }
        } else {
            const s = r0 * dur;
            const e = r1 * dur;
            if (e > s + 0.00001) {
                selStartSec = s;
                selEndSec = e;
            } else {
                selStartSec = null;
                selEndSec = null;
            }
        }
    };

    const applyBufferEdit = (newBuffer, nextSelStart, nextSelEnd, nextPauseSec) => {
        const prevSnap = {
            buffer: decodedBuffer,
            selStartSec,
            selEndSec,
            pauseOffsetSec: getCurrentTimeSec(),
            rev: mutationRev
        };
        if (isPlaying) {
            isPlaying = false;
            playIsSelection = false;
            stopSourceNode();
            stopRaf();
        }
        undoStack.push(prevSnap);
        redoStack.length = 0;
        enforceHistoryBudget(true);

        decodedBuffer = newBuffer;
        mutationRev = ++revSeq;
        peaks = _avComputePeaksFromBuffer(decodedBuffer);
        selStartSec = nextSelStart;
        selEndSec = nextSelEnd;
        clampSelectionToBuffer();
        const dur = getDurationSec();
        pauseOffsetSec = dur > 0 ? Math.max(0, Math.min(dur, nextPauseSec)) : 0;

        syncSpecsUi();
        syncTransportUi();
        syncEditUi();
        drawWaveform();
    };

    const undoEdit = () => {
        if (isBusyOp || isLoadingDecode || undoStack.length === 0 || !decodedBuffer) return;
        const curSnap = {
            buffer: decodedBuffer,
            selStartSec,
            selEndSec,
            pauseOffsetSec: getCurrentTimeSec(),
            rev: mutationRev
        };
        const prev = undoStack.pop();
        if (!prev || !prev.buffer) return;
        if (isPlaying) {
            isPlaying = false;
            playIsSelection = false;
            stopSourceNode();
            stopRaf();
        }
        redoStack.push(curSnap);
        enforceHistoryBudget(false);

        decodedBuffer = prev.buffer;
        mutationRev = prev.rev;
        peaks = _avComputePeaksFromBuffer(decodedBuffer);
        selStartSec = prev.selStartSec;
        selEndSec = prev.selEndSec;
        clampSelectionToBuffer();
        const dur = getDurationSec();
        pauseOffsetSec = dur > 0 ? Math.max(0, Math.min(dur, prev.pauseOffsetSec)) : 0;

        syncSpecsUi();
        syncTransportUi();
        syncEditUi();
        drawWaveform();
    };

    const redoEdit = () => {
        if (isBusyOp || isLoadingDecode || redoStack.length === 0 || !decodedBuffer) return;
        const curSnap = {
            buffer: decodedBuffer,
            selStartSec,
            selEndSec,
            pauseOffsetSec: getCurrentTimeSec(),
            rev: mutationRev
        };
        const next = redoStack.pop();
        if (!next || !next.buffer) return;
        if (isPlaying) {
            isPlaying = false;
            playIsSelection = false;
            stopSourceNode();
            stopRaf();
        }
        undoStack.push(curSnap);
        enforceHistoryBudget(true);

        decodedBuffer = next.buffer;
        mutationRev = next.rev;
        peaks = _avComputePeaksFromBuffer(decodedBuffer);
        selStartSec = next.selStartSec;
        selEndSec = next.selEndSec;
        clampSelectionToBuffer();
        const dur = getDurationSec();
        pauseOffsetSec = dur > 0 ? Math.max(0, Math.min(dur, next.pauseOffsetSec)) : 0;

        syncSpecsUi();
        syncTransportUi();
        syncEditUi();
        drawWaveform();
    };

    const stashRebindState = () => {
        if (isPip) return;
        transferredToRebind = true;
        _avPendingRebind = {
            targetKey,
            audioInfo,
            peaks,
            decodedBuffer,
            usedFallbackDecode,
            undoStack,
            redoStack,
            revSeq,
            mutationRev,
            savedRev,
            selStartSec,
            selEndSec,
            pauseOffsetSec: getCurrentTimeSec()
        };
    };

    const clearUnconsumedRebind = () => {
        transferredToRebind = false;
        if (_avPendingRebind && _avPendingRebind.targetKey === targetKey) {
            _avPendingRebind = null;
        }
    };

    const refreshInspectedInfo = async () => {
        try {
            const refreshed = await api.inspectAudio({ target });
            if (!isStale()) {
                audioInfo = refreshed;
                syncSpecsUi();
            }
        } catch (_) {}
    };

    const copySelection = async () => {
        if (isBusyOp || loadFailed || isStreamMode() || !hasActiveSelection()) return false;
        isBusyOp = true;
        syncEditUi();
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;
            const range = getSelectionFrames(buf);
            if (!range) return false;
            const wavBase64 = _avEncodeBufferToWavBase64(buf, range.startFrame, range.endFrame);
            const { stem } = _dlgSplitStemExt(entry.name || 'audio');
            const suggestedName = `${stem || 'audio'}_clip.wav`;
            const clipInfo = await api.copyAudioClipToClipboard({ wavBase64, suggestedName });
            if (isStale()) return false;
            const durStr = ((range.endFrame - range.startFrame) / buf.sampleRate).toFixed(2);
            if (clipInfo && clipInfo.copiedToOs === false) {
                showNotification(t('av_copied_internal_toast', { dur: durStr }), 'info', 3000);
            } else {
                showNotification(t('av_copied_toast', { dur: durStr }), 'success', 2600);
            }
            return true;
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_clipboard_error'), 'error', 4500);
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const cutSelection = async () => {
        if (isBusyOp || loadFailed || isStreamMode() || !hasActiveSelection()) return false;
        isBusyOp = true;
        syncEditUi();
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;
            const range = getSelectionFrames(buf);
            if (!range) return false;
            const cutFrames = range.endFrame - range.startFrame;
            if (buf.length - cutFrames <= 0) {
                showNotification(t('av_err_empty_result'), 'warning', 3500);
                return false;
            }
            const wavBase64 = _avEncodeBufferToWavBase64(buf, range.startFrame, range.endFrame);
            const { stem } = _dlgSplitStemExt(entry.name || 'audio');
            const suggestedName = `${stem || 'audio'}_clip.wav`;
            await api.copyAudioClipToClipboard({ wavBase64, suggestedName });
            if (isStale()) return false;

            const ctx = _avEnsureAudioContext();
            const nextBuf = _avSpliceAudioBuffer(ctx, buf, range.startFrame, range.endFrame, null);
            if (!nextBuf) {
                showNotification(t('av_err_empty_result'), 'warning', 3500);
                return false;
            }
            const nextCursor = Math.min(nextBuf.duration, range.startFrame / buf.sampleRate);
            applyBufferEdit(nextBuf, null, null, nextCursor);
            const durStr = (cutFrames / buf.sampleRate).toFixed(2);
            showNotification(t('av_cut_toast', { dur: durStr }), 'success', 2600);
            return true;
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_clipboard_error'), 'error', 4500);
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const deleteSelection = async () => {
        if (isBusyOp || loadFailed || isStreamMode() || !hasActiveSelection()) return false;
        isBusyOp = true;
        syncEditUi();
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;
            const range = getSelectionFrames(buf);
            if (!range) return false;
            if (buf.length - (range.endFrame - range.startFrame) <= 0) {
                showNotification(t('av_err_empty_result'), 'warning', 3500);
                return false;
            }
            const ctx = _avEnsureAudioContext();
            const nextBuf = _avSpliceAudioBuffer(ctx, buf, range.startFrame, range.endFrame, null);
            if (!nextBuf) {
                showNotification(t('av_err_empty_result'), 'warning', 3500);
                return false;
            }
            const nextCursor = Math.min(nextBuf.duration, range.startFrame / buf.sampleRate);
            applyBufferEdit(nextBuf, null, null, nextCursor);
            return true;
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_playback_error'), 'error', 4500);
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const trimToSelection = async () => {
        if (isBusyOp || loadFailed || isStreamMode() || !hasActiveSelection()) return false;
        isBusyOp = true;
        syncEditUi();
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;
            const range = getSelectionFrames(buf);
            if (!range) return false;
            if (range.startFrame === 0 && range.endFrame === buf.length) {
                return false;
            }
            const ctx = _avEnsureAudioContext();
            const nextBuf = _avSliceAudioBuffer(ctx, buf, range.startFrame, range.endFrame);
            if (!nextBuf) {
                showNotification(t('av_err_empty_result'), 'warning', 3500);
                return false;
            }
            applyBufferEdit(nextBuf, null, null, 0);
            showNotification(t('av_trimmed_toast', { dur: nextBuf.duration.toFixed(2) }), 'success', 2600);
            return true;
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_playback_error'), 'error', 4500);
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const pasteClipboard = async () => {
        if (isBusyOp || loadFailed || isStreamMode()) return false;
        if (!decodedBuffer && !audioInfo) {
            showNotification(t('av_err_load_first'), 'info', 2600);
            return false;
        }
        isBusyOp = true;
        syncEditUi();
        try {
            const rawClip = await api.readAudioClipFromClipboard();
            if (isStale()) return false;
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;
            const ctx = _avEnsureAudioContext();
            const decodedClip = await _avDecodeWavToAudioBuffer(ctx, rawClip);
            if (isStale()) return false;

            const conv = _avConvertClipToFormat(ctx, decodedClip.buffer, buf.sampleRate, buf.numberOfChannels);
            const clipBuf = conv.buffer;
            if (!clipBuf || clipBuf.length <= 0) {
                showNotification(t('av_clipboard_empty'), 'info', 2800);
                return false;
            }

            const selRange = getSelectionFrames(buf);
            const insertStart = selRange
                ? selRange.startFrame
                : Math.max(0, Math.min(buf.length, Math.round(getCurrentTimeSec() * buf.sampleRate)));
            const insertEnd = selRange ? selRange.endFrame : insertStart;

            const resultingFrames = insertStart + clipBuf.length + (buf.length - insertEnd);
            const resultingWavBytes = 44 + resultingFrames * buf.numberOfChannels * 2;
            if (resultingWavBytes > _AV_MAX_IPC_WAV_BYTES) {
                showNotification(t('av_err_clip_too_large', { max: formatBytes(_AV_MAX_IPC_WAV_BYTES) }), 'warning', 4500);
                return false;
            }

            const nextBuf = _avSpliceAudioBuffer(ctx, buf, insertStart, insertEnd, clipBuf);
            if (!nextBuf) return false;

            const pastedStartSec = insertStart / buf.sampleRate;
            const pastedEndSec = (insertStart + clipBuf.length) / buf.sampleRate;
            applyBufferEdit(nextBuf, pastedStartSec, pastedEndSec, pastedStartSec);

            const durStr = (clipBuf.length / buf.sampleRate).toFixed(2);
            if (conv.converted) {
                showNotification(t('av_pasted_converted_toast', {
                    dur: durStr,
                    rate: _avFormatHz(buf.sampleRate),
                    channels: _avFormatChannelsLabel(buf.numberOfChannels)
                }), 'success', 3200);
            } else {
                showNotification(t('av_pasted_toast', { dur: durStr }), 'success', 2600);
            }
            return true;
        } catch (err) {
            if (!isStale()) {
                if (err && err.code === 'notFound') {
                    showNotification(t('av_clipboard_empty'), 'info', 2800);
                } else {
                    showNotification(err && err.message ? err.message : t('av_clipboard_error'), 'error', 4500);
                }
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const resolveSwapLocked = async (savedRes) => {
        if (!savedRes || !savedRes.transferResult || savedRes.transferResult.status !== 'swapLocked') {
            return 'ok';
        }
        const recovered = await handleSwapLockedResult(savedRes.transferResult, isPip ? null : pane);
        if (!recovered || recovered.status === 'cancelled') {
            return 'cancelled';
        }
        if (recovered.status === 'savedCopy') {
            return 'savedCopy';
        }
        return 'ok';
    };

    const exportSelectedClip = async () => {
        if (isBusyOp || loadFailed || isStreamMode() || !hasActiveSelection()) return false;
        isBusyOp = true;
        syncEditUi();
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;
            const range = getSelectionFrames(buf);
            if (!range) return false;

            const clipStartSec = range.startFrame / buf.sampleRate;
            const clipEndSec = range.endFrame / buf.sampleRate;
            const clipDurSec = clipEndSec - clipStartSec;
            const fmtInfo = _avResolveInPlaceFormat(target, audioInfo, entry);
            const partner = isPip ? null : getPartnerPane(getActiveTab());

            isBusyOp = false;
            syncEditUi();

            const dlgRes = await _avShowSaveWavDialog({
                mode: 'exportClip',
                sourceName: String(entry.name || 'audio.wav'),
                durationSec: clipDurSec,
                selStartSec: clipStartSec,
                selEndSec: clipEndSec,
                sampleRate: buf.sampleRate,
                channels: buf.numberOfChannels,
                defaultFormat: fmtInfo.defaultSaveAsFormat,
                defaultDestLocation: cloneLocation(pane.location),
                partnerLocation: partner ? cloneLocation(partner.location) : null
            });
            if (!dlgRes || !dlgRes.destLocation || isStale()) return false;

            isBusyOp = true;
            syncEditUi();

            const wavBase64 = _avEncodeBufferToWavBase64(buf, range.startFrame, range.endFrame);
            const expectedGen = _avExpectedDestGeneration(dlgRes.destLocation, pane, isPipSnapshot);
            const saved = await api.saveEditedAudioWav({
                wavBase64,
                outputFormat: dlgRes.outputFormat,
                channelMode: dlgRes.channelMode,
                sampleRate: dlgRes.sampleRate,
                dest: {
                    location: dlgRes.destLocation,
                    fileName: dlgRes.fileName,
                    overwrite: !!dlgRes.overwrite
                },
                expectedDestGeneration: expectedGen,
                sourcePaneId: isPip ? null : pane.id
            });
            if (isStale()) return false;

            const swapStatus = await resolveSwapLocked(saved);
            if (swapStatus === 'cancelled') return false;
            if (swapStatus === 'savedCopy') return true;

            const savedName = (saved && saved.savedName) ? saved.savedName : dlgRes.fileName;
            if (!isPip) {
                const sameLoc = locationsEqual(dlgRes.destLocation, pane.location);
                if (sameLoc) {
                    stashRebindState();
                    try {
                        await _avReloadMatchingPanes(dlgRes.destLocation, String(entry.name || savedName));
                    } finally {
                        if (!isStale()) clearUnconsumedRebind();
                    }
                } else {
                    await _avReloadMatchingPanes(dlgRes.destLocation, savedName);
                }
            }
            showNotification(t('av_clip_exported_toast', { name: savedName }), 'success', 3600);
            return true;
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_save_error'), 'error', 5500);
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const saveAs = async ({ fromDecodeOnlySave = false } = {}) => {
        if (isBusyOp || loadFailed || isStreamMode()) return false;
        if (!decodedBuffer && !audioInfo) {
            showNotification(t('av_err_load_first'), 'info', 2600);
            return false;
        }
        isBusyOp = true;
        syncEditUi();
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;
            const fmtInfo = _avResolveInPlaceFormat(target, audioInfo, entry);
            const partner = isPip ? null : getPartnerPane(getActiveTab());

            isBusyOp = false;
            syncEditUi();

            const dlgRes = await _avShowSaveWavDialog({
                mode: 'saveAs',
                sourceName: String(entry.name || 'audio.wav'),
                durationSec: buf.duration,
                sampleRate: buf.sampleRate,
                channels: buf.numberOfChannels,
                defaultFormat: fmtInfo.defaultSaveAsFormat,
                decodeOnlyFormat: fromDecodeOnlySave ? fmtInfo.displayFormat : null,
                defaultDestLocation: cloneLocation(pane.location),
                partnerLocation: partner ? cloneLocation(partner.location) : null
            });
            if (!dlgRes || !dlgRes.destLocation || isStale()) return false;

            isBusyOp = true;
            syncEditUi();

            const saveStartRev = mutationRev;
            const curBuf = decodedBuffer || buf;
            const wavBase64 = _avEncodeBufferToWavBase64(curBuf);
            const expectedGen = _avExpectedDestGeneration(dlgRes.destLocation, pane, isPipSnapshot);
            const outRate = dlgRes.sampleRate !== null
                ? dlgRes.sampleRate
                : (usedFallbackDecode && audioInfo && audioInfo.sampleRate >= 1000 && audioInfo.sampleRate <= 192000
                    ? Number(audioInfo.sampleRate)
                    : null);

            const saved = await api.saveEditedAudioWav({
                wavBase64,
                outputFormat: dlgRes.outputFormat,
                channelMode: dlgRes.channelMode,
                sampleRate: outRate,
                dest: {
                    location: dlgRes.destLocation,
                    fileName: dlgRes.fileName,
                    overwrite: !!dlgRes.overwrite
                },
                expectedDestGeneration: expectedGen,
                sourcePaneId: isPip ? null : pane.id
            });
            if (isStale()) return false;

            const swapStatus = await resolveSwapLocked(saved);
            if (swapStatus === 'cancelled') return false;
            if (swapStatus === 'savedCopy') return true;

            const savedName = (saved && saved.savedName) ? saved.savedName : dlgRes.fileName;
            const sameLoc = locationsEqual(dlgRes.destLocation, pane.location);
            const sameFile = sameLoc && savedName.toLowerCase() === String(entry.name || '').toLowerCase();
            if (sameFile && mutationRev === saveStartRev) {
                savedRev = saveStartRev;
                syncSpecsUi();
                syncEditUi();
            }

            if (!isPip) {
                if (sameLoc) {
                    if (sameFile || isDirty()) {
                        stashRebindState();
                        try {
                            await _avReloadMatchingPanes(dlgRes.destLocation, String(entry.name || savedName));
                        } finally {
                            if (!isStale()) clearUnconsumedRebind();
                        }
                        if (!isStale() && sameFile) {
                            await refreshInspectedInfo();
                        }
                    } else {
                        await _avReloadMatchingPanes(dlgRes.destLocation, savedName);
                    }
                } else {
                    await _avReloadMatchingPanes(dlgRes.destLocation, savedName);
                }
            } else if (sameFile) {
                await refreshInspectedInfo();
            }

            showNotification(t('av_saved_toast', { name: savedName }), 'success', 3600);
            return true;
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_save_error'), 'error', 5500);
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const saveInPlace = async () => {
        if (isBusyOp || loadFailed || isStreamMode() || !isDirty()) return false;
        const fmtInfo = _avResolveInPlaceFormat(target, audioInfo, entry);
        if (!fmtInfo.canSaveInPlace) {
            return saveAs({ fromDecodeOnlySave: fmtInfo.isDecodeOnly });
        }

        isBusyOp = true;
        syncEditUi();
        try {
            const buf = await ensureDecoded();
            if (!buf || isStale()) return false;

            const saveStartRev = mutationRev;
            const wavBase64 = _avEncodeBufferToWavBase64(buf);
            const destLocation = cloneLocation(pane.location);
            const expectedGen = _avExpectedDestGeneration(destLocation, pane, isPipSnapshot);
            const preserveRate = (usedFallbackDecode && audioInfo && audioInfo.sampleRate >= 1000 && audioInfo.sampleRate <= 192000)
                ? Number(audioInfo.sampleRate)
                : null;

            const saved = await api.saveEditedAudioWav({
                wavBase64,
                outputFormat: fmtInfo.outputFormat,
                channelMode: 'keep',
                sampleRate: preserveRate,
                dest: {
                    location: destLocation,
                    fileName: String(entry.name || ''),
                    overwrite: true
                },
                expectedDestGeneration: expectedGen,
                sourcePaneId: isPip ? null : pane.id
            });
            if (isStale()) return false;

            const swapStatus = await resolveSwapLocked(saved);
            if (swapStatus === 'cancelled') return false;
            if (swapStatus === 'savedCopy') return true;

            if (mutationRev === saveStartRev) {
                savedRev = saveStartRev;
                syncSpecsUi();
                syncEditUi();
            }

            const savedName = (saved && saved.savedName) ? saved.savedName : String(entry.name || '');
            if (!isPip) {
                stashRebindState();
                try {
                    await _avReloadMatchingPanes(destLocation, savedName);
                } finally {
                    if (!isStale()) clearUnconsumedRebind();
                }
                if (!isStale()) {
                    await refreshInspectedInfo();
                }
            } else {
                await refreshInspectedInfo();
            }

            showNotification(t('av_saved_toast', { name: savedName }), 'success', 3400);
            return true;
        } catch (err) {
            if (!isStale()) {
                showNotification(err && err.message ? err.message : t('av_save_error'), 'error', 5500);
            }
            return false;
        } finally {
            isBusyOp = false;
            syncEditUi();
        }
    };

    const ratioFromClientX = (clientX) => {
        if (!waveWrap) return 0;
        const rect = waveWrap.getBoundingClientRect();
        if (rect.width <= 0) return 0;
        return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };

    const seekByClientX = (clientX) => {
        if (!waveWrap) return;
        const ratio = ratioFromClientX(clientX);
        const dur = getDurationSec();
        const nextSec = ratio * dur;
        if (isPlaying) {
            startPlayback(nextSec);
        } else {
            pauseOffsetSec = nextSec;
            syncTransportUi();
            drawWaveform();
        }
    };

    const updateHoverFromEvent = (clientX, labelOverride = null) => {
        if (!waveWrap || !hoverBadge) return;
        const rect = waveWrap.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        hoverRatio = ratio;
        const sec = ratio * getDurationSec();
        hoverBadge.textContent = labelOverride !== null ? labelOverride : _avFormatTime(sec);
        hoverBadge.classList.add('active');
        const halfW = (hoverBadge.offsetWidth || 56) / 2;
        const centerPx = Math.max(halfW + 4, Math.min(rect.width - halfW - 4, ratio * rect.width));
        hoverBadge.style.left = `${Math.round(centerPx)}px`;
        drawWaveform();
    };

    const clearHover = () => {
        hoverRatio = null;
        if (hoverBadge) hoverBadge.classList.remove('active');
        drawWaveform();
    };

    const onWindowPointerMove = (e) => {
        if (isScrubbing) {
            updateHoverFromEvent(e.clientX);
            seekByClientX(e.clientX);
            return;
        }
        if (isRightDragging) {
            if (!rightDragMoved && Math.abs(e.clientX - rightDragStartX) >= _AV_DRAG_THRESHOLD_PX) {
                rightDragMoved = true;
                if (waveWrap) waveWrap.classList.add('is-selecting');
            }
            if (rightDragMoved) {
                const curRatio = ratioFromClientX(e.clientX);
                setSelectionFromRatios(rightDragAnchorRatio, curRatio);
                syncEditUi();
                const badgeText = hasActiveSelection()
                    ? `${_avFormatTime(selStartSec)}–${_avFormatTime(selEndSec)}`
                    : null;
                updateHoverFromEvent(e.clientX, badgeText);
            }
        }
    };

    const finishPointerOps = (e) => {
        if (isScrubbing) {
            isScrubbing = false;
            if (waveWrap) waveWrap.classList.remove('scrubbing');
            window.removeEventListener('pointermove', onWindowPointerMove);
            window.removeEventListener('pointerup', finishPointerOps);
            window.removeEventListener('pointercancel', finishPointerOps);
        }
        if (isRightDragging) {
            const wasMoved = rightDragMoved;
            const pid = rightDragPointerId;
            isRightDragging = false;
            rightDragMoved = false;
            rightDragPointerId = null;
            if (waveWrap) {
                waveWrap.classList.remove('is-selecting');
                if (pid !== null && typeof waveWrap.releasePointerCapture === 'function') {
                    try { waveWrap.releasePointerCapture(pid); } catch (_) {}
                }
            }
            window.removeEventListener('pointermove', onWindowPointerMove);
            window.removeEventListener('pointerup', finishPointerOps);
            window.removeEventListener('pointercancel', finishPointerOps);

            if (!wasMoved) {
                clearSelection({ resumeFullIfPlayingSel: true });
            } else if (hasActiveSelection()) {
                pauseOffsetSec = selStartSec;
                if (!isPlaying) {
                    syncTransportUi();
                } else {
                    startPlayback();
                }
                syncEditUi();
                drawWaveform();
            }
            if (e && waveWrap) {
                const rect = waveWrap.getBoundingClientRect();
                const inside = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
                if (!inside) {
                    clearHover();
                } else {
                    updateHoverFromEvent(e.clientX);
                }
            }
        }
    };

    if (cardEl) {
        cardEl.addEventListener('pointerdown', (e) => {
            const targetEl = e.target;
            if (targetEl && targetEl.closest && targetEl.closest('button, input, select, textarea, a, .audio-specs-val')) {
                return;
            }
            focusCard();
        });
    }

    if (waveWrap) {
        waveWrap.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });

        waveWrap.addEventListener('pointerdown', (e) => {
            if (loadFailed) return;
            if (e.button === 0 && !isRightDragging) {
                e.preventDefault();
                focusCard();
                clearSelection();
                isScrubbing = true;
                waveWrap.classList.add('scrubbing');
                updateHoverFromEvent(e.clientX);
                seekByClientX(e.clientX);
                window.addEventListener('pointermove', onWindowPointerMove);
                window.addEventListener('pointerup', finishPointerOps);
                window.addEventListener('pointercancel', finishPointerOps);
            } else if (e.button === 2 && !isScrubbing) {
                e.preventDefault();
                e.stopPropagation();
                focusCard();
                isRightDragging = true;
                rightDragMoved = false;
                rightDragStartX = e.clientX;
                rightDragAnchorRatio = ratioFromClientX(e.clientX);
                rightDragPointerId = e.pointerId;
                if (typeof waveWrap.setPointerCapture === 'function') {
                    try { waveWrap.setPointerCapture(e.pointerId); } catch (_) {}
                }
                window.addEventListener('pointermove', onWindowPointerMove);
                window.addEventListener('pointerup', finishPointerOps);
                window.addEventListener('pointercancel', finishPointerOps);
            }
        });

        waveWrap.addEventListener('pointermove', (e) => {
            if (!isScrubbing && !isRightDragging) {
                updateHoverFromEvent(e.clientX);
            }
        });

        waveWrap.addEventListener('pointerleave', () => {
            if (!isScrubbing && !isRightDragging) {
                clearHover();
            }
        });
    }

    const handleEditorKeyDown = (e) => {
        if (isStale() || !document.contains(mountEl) || mountEl.closest('[hidden]')) return;
        if (_avIsModalOpen()) return;
        if (_avIsEditableInput(e.target)) return;

        const ctrl = e.ctrlKey || e.metaKey;
        const shift = e.shiftKey;
        const alt = e.altKey;
        const k = String(e.key || '').toLowerCase();

        if (isPip && !ctrl && !alt && !shift && (e.code === 'Space' || e.key === ' ')) {
            const tag = e.target ? (e.target.tagName || '').toLowerCase() : '';
            if (!['button', 'a', 'select', 'summary'].includes(tag)) {
                e.preventDefault();
                togglePlayback();
                return;
            }
        }

        if (e.key === 'Escape' && !ctrl && !alt && !shift) {
            if (hasActiveSelection()) {
                e.preventDefault();
                e.stopPropagation();
                clearSelection({ resumeFullIfPlayingSel: true });
            }
            return;
        }

        if (ctrl && !alt && !shift && k === 'c') {
            if (_avHasTextSelectionInSpecs(cardEl)) return;
            e.preventDefault();
            e.stopPropagation();
            if (hasActiveSelection()) copySelection();
            return;
        }

        if (ctrl && !alt && !shift && k === 'x') {
            e.preventDefault();
            e.stopPropagation();
            if (hasActiveSelection()) cutSelection();
            return;
        }

        if (ctrl && !alt && !shift && k === 'v') {
            e.preventDefault();
            e.stopPropagation();
            pasteClipboard();
            return;
        }

        if (ctrl && !alt && !shift && k === 'z') {
            e.preventDefault();
            e.stopPropagation();
            undoEdit();
            return;
        }

        if (ctrl && !alt && (k === 'y' || (shift && k === 'z'))) {
            e.preventDefault();
            e.stopPropagation();
            redoEdit();
            return;
        }

        if (!ctrl && !alt && !shift && (e.key === 'Delete' || e.code === 'Delete')) {
            e.preventDefault();
            e.stopPropagation();
            if (hasActiveSelection()) deleteSelection();
            return;
        }

        if (ctrl && !alt && !shift && k === 's') {
            e.preventDefault();
            e.stopPropagation();
            saveInPlace();
        }
    };

    const isNativePipHost = Boolean(document.body && document.body.classList.contains('ame-pip-host'));
    const keyHostEl = isPip
        ? (isNativePipHost ? window : (mountEl.closest('.pip-window') || window))
        : cardEl;
    if (keyHostEl) {
        keyHostEl.addEventListener('keydown', handleEditorKeyDown);
    }

    if (cutBtn) {
        cutBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            cutSelection();
        });
    }
    if (copyBtn) {
        copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            copySelection();
        });
    }
    if (pasteBtn) {
        pasteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            pasteClipboard();
        });
    }
    if (deleteBtn) {
        deleteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteSelection();
        });
    }
    if (trimBtn) {
        trimBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            trimToSelection();
        });
    }
    if (exportClipBtn) {
        exportClipBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            exportSelectedClip();
        });
    }
    if (undoBtn) {
        undoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            undoEdit();
        });
    }
    if (redoBtn) {
        redoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            redoEdit();
        });
    }
    if (saveBtn) {
        saveBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            saveInPlace();
        });
    }
    if (saveAsBtn) {
        saveAsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            saveAs();
        });
    }

    if (playBtn) {
        playBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlayback();
        });
    }

    if (stopBtn) {
        stopBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            stopPlayback();
        });
    }

    if (loopBtn) {
        loopBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.prefs.audioLoop = !state.prefs.audioLoop;
            loopBtn.classList.toggle('active', !!state.prefs.audioLoop);
            if (isPlaying && isStreamMode() && streamAudio) {
                streamAudio.loop = !!state.prefs.audioLoop && !playIsSelection;
            } else if (isPlaying && sourceNode) {
                if (playIsSelection) {
                    pauseOffsetSec = getCurrentTimeSec();
                    startPlayback();
                } else {
                    const cur = getCurrentTimeSec();
                    playStartOffsetSec = cur;
                    if (_avAudioCtx) playStartCtxTime = _avAudioCtx.currentTime;
                    sourceNode.loop = !!state.prefs.audioLoop;
                }
            }
            savePersistedState();
        });
    }

    if (autoplayBtn) {
        autoplayBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.prefs.audioAutoplay = !state.prefs.audioAutoplay;
            autoplayBtn.classList.toggle('active', !!state.prefs.audioAutoplay);
            savePersistedState();
        });
    }

    const syncVolumeUi = () => {
        if (isStale()) return;
        const vol = _avClampVolume(state.prefs.audioVolume);
        const muted = !!state.prefs.audioMuted;
        if (volSlider) volSlider.value = String(vol);
        if (volLabel) volLabel.textContent = muted ? '0%' : `${vol}%`;
        if (muteBtn) {
            muteBtn.classList.toggle('active', muted);
            muteBtn.innerHTML = (muted || vol === 0) ? ICONS.volumeMuted : ICONS.volume;
        }
        applyStreamAudioVolume();
    };
    _avVolumeSyncs.add(syncVolumeUi);

    if (muteBtn) {
        muteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.prefs.audioMuted = !state.prefs.audioMuted;
            syncVolumeUi();
            _avNotifyVolumeChanged(syncVolumeUi);
            savePersistedState();
        });
    }

    if (volSlider) {
        volSlider.addEventListener('input', () => {
            const v = _avClampVolume(volSlider.value);
            state.prefs.audioVolume = v;
            if (v > 0 && state.prefs.audioMuted) {
                state.prefs.audioMuted = false;
            }
            syncVolumeUi();
            _avNotifyVolumeChanged(syncVolumeUi);
        });
        volSlider.addEventListener('change', () => {
            savePersistedState();
        });
    }

    if (convertBtn) {
        convertBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (isDirty()) {
                saveAs();
            } else {
                openConvertAudioAction(pane, [entry], audioInfo);
            }
        });
    }

    if (typeof ResizeObserver === 'function' && waveWrap) {
        resizeObs = new ResizeObserver(() => {
            drawWaveform();
        });
        resizeObs.observe(waveWrap);
    }
    unsubDpr = watchDevicePixelRatio(({ dprChanged }) => {
        if (dprChanged && !isStale()) drawWaveform();
    });

    const playerCtx = {
        targetKey,
        mountEl,
        cardEl,
        togglePlayback,
        pausePlayback,
        playFromStart: () => startPlayback(0),
        stopPlayback,
        isDirty,
        saveInPlace,
        getAudioInfo: () => audioInfo
    };
    inst.playerCtx = playerCtx;

    if (!isPip) {
        _avActivePlayerCtx = playerCtx;
    }

    if (opts && typeof opts.onRegisterPause === 'function') {
        opts.onRegisterPause(pausePlayback);
    }
    if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
        opts.onRegisterDirtyCheck(isDirty);
    }

    inst.cleanup = () => {
        isScrubbing = false;
        isRightDragging = false;
        rightDragMoved = false;
        rightDragPointerId = null;
        _avVolumeSyncs.delete(syncVolumeUi);
        window.removeEventListener('pointermove', onWindowPointerMove);
        window.removeEventListener('pointerup', finishPointerOps);
        window.removeEventListener('pointercancel', finishPointerOps);
        if (keyHostEl) {
            keyHostEl.removeEventListener('keydown', handleEditorKeyDown);
        }
        stopSourceNode();
        destroyStreamAudio();
        stopRaf();
        if (resizeObs) {
            try { resizeObs.disconnect(); } catch (_) {}
            resizeObs = null;
        }
        if (typeof unsubDpr === 'function') {
            try { unsubDpr(); } catch (_) {}
            unsubDpr = null;
        }
        if (!transferredToRebind) {
            undoStack.length = 0;
            redoStack.length = 0;
            decodedBuffer = null;
        }
        if (_avActivePlayerCtx === playerCtx) {
            _avActivePlayerCtx = null;
        }
    };

    syncSpecsUi();
    syncTransportUi();
    syncEditUi();
    drawWaveform();
    refreshTooltips(mountEl);

    try {
        const info = await api.inspectAudio({ target });
        if (isStale()) return;
        audioInfo = info;
        if (!rebound || peaks.length === 0) {
            peaks = Array.isArray(info && info.waveformPeaks) ? info.waveformPeaks : [];
        }
        syncSpecsUi();
        syncTransportUi();
        syncEditUi();
        drawWaveform();
        refreshTooltips(mountEl);

        if (shouldForceAutoplay || (!rebound && state.prefs.audioAutoplay)) {
            startPlayback(0);
        }
    } catch (err) {
        if (isStale()) return;
        if (rebound && decodedBuffer) {
            syncSpecsUi();
            syncEditUi();
            return;
        }
        loadFailed = true;
        const msg = err && err.message ? err.message : t('av_load_error');
        if (opts && opts.forced) {
            cleanupAudioInspector(mountEl);
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(msg)}</div>${renderInspectorFileMetaCardHtml(pane, entry, { includeType: true })}`;
        } else {
            if (specsEl) {
                const errFileRows = buildInspectorFileMetaRows(pane, entry, { includeType: false, includeSize: true });
                specsEl.innerHTML = `
                    <span class="audio-specs-key">${escapeHtml(t('av_spec_format'))}</span>
                    <span class="audio-specs-val" style="color:var(--danger);">${escapeHtml(msg)}</span>
                    ${errFileRows.map(([k, v]) => `
                        <span class="audio-specs-key">${escapeHtml(k)}</span>
                        <span class="audio-specs-val">${escapeHtml(v)}</span>
                    `).join('')}
                `;
            }
            syncTransportUi();
            syncEditUi();
        }
    }
}

/* ==========================================================================
   READ-ONLY AUDIO BANK (.BAG / .IDX) INSPECTOR SUMMARY & CONTENTS VIEWER
   ========================================================================== */

const _AV_BAG_PAGE_SIZE = 400;
const _AV_BAG_FILTER_DEBOUNCE_MS = 60;

async function _avCopyTextToClipboard(text) {
    const val = String(text ?? '');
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

async function _avRenderBagSummaryViewer(pane, entry, mountEl, opts = {}) {
    const isPip = !!(opts && opts.mode === 'pip');
    if (!pane || !entry || !mountEl) {
        if (!isPip) cleanupAudioInspector();
        return;
    }

    if (!isPip) {
        _avPendingRebind = null;
    }

    const inst = _avBeginMount(mountEl, isPip);
    const seq = inst.seq;
    const isStale = () => _avIsStale(mountEl, inst, seq);
    let bagFilterTimer = null;
    inst.cleanup = () => {
        if (bagFilterTimer !== null) {
            clearTimeout(bagFilterTimer);
            bagFilterTimer = null;
        }
    };

    const bagLoadingMetaRows = buildInspectorFileMetaRows(pane, entry, { includeType: false, includeSize: true });
    mountEl.innerHTML = `
        <div class="bag-inspector-stack">
            <div class="bag-summary-card">
                <div class="bag-summary-title">${ICONS.bag}<span>${escapeHtml(entry.name || t('bag_summary_title'))}</span></div>
                <div class="audio-specs-grid" data-bag-summary-grid>
                    <span class="audio-specs-key">${escapeHtml(t('bag_summary_pair'))}</span>
                    <span class="audio-specs-val">${escapeHtml(t('av_loading'))}</span>
                    ${bagLoadingMetaRows.map(([k, v]) => `
                        <span class="audio-specs-key">${escapeHtml(k)}</span>
                        <span class="audio-specs-val">${escapeHtml(v)}</span>
                    `).join('')}
                </div>
            </div>
        </div>
    `;

    try {
        const parentLoc = cloneLocation(pane.location);
        const meta = await api.inspectBagSummary({
            parent: parentLoc,
            fileName: String(entry.name || '')
        });
        if (isStale()) return;

        let rawEntries = [];
        let listError = null;
        if (meta.paired !== false && meta.bagName && meta.idxName) {
            try {
                const listRes = await api.list_location({
                    location: {
                        kind: 'bag',
                        parent: parentLoc,
                        bagName: String(meta.bagName),
                        idxName: String(meta.idxName)
                    },
                    verifyChecksum: false
                });
                if (isStale()) return;
                rawEntries = Array.isArray(listRes && listRes.entries) ? listRes.entries : [];
            } catch (listErr) {
                if (isStale()) return;
                listError = (listErr && listErr.message) ? listErr.message : t('mxv_error');
            }
        }

        const locale = getCurrentLanguage() || 'en';
        const rows = [
            [t('bag_summary_pair'), `${meta.bagName || '—'} + ${meta.idxName || '—'}`],
            [t('bag_summary_sounds'), Number(meta.soundCount || 0).toLocaleString(locale)],
            [t('bag_summary_codecs'), t('bag_summary_codecs_val', { pcm: Number(meta.pcmCount || 0), ima: Number(meta.imaCount || 0) })],
            [t('bag_summary_payload'), `${formatBytes(meta.usedBytes || 0)} (${formatBytes(meta.bagSize || 0)} .bag / ${formatBytes(meta.idxSize || 0)} .idx)`]
        ];
        if (Number(meta.deadBytes || 0) > 0) {
            rows.push([t('bag_summary_dead'), formatBytes(meta.deadBytes)]);
        }
        const extraBagMetaRows = buildInspectorFileMetaRows(pane, entry, {
            includeType: false,
            includeSize: false
        });
        for (let i = 0; i < extraBagMetaRows.length; i++) {
            rows.push(extraBagMetaRows[i]);
        }

        const unpairedHtml = meta.paired === false
            ? `<div class="bag-summary-hint" style="color:var(--warning);">${escapeHtml(t('bag_summary_unpaired'))}</div>`
            : '';

        const items = rawEntries.map((e) => {
            const name = String(e.name || '');
            const size = Number(e.size || 0);
            const info = e.bagEntryInfo || null;
            const isIma = info ? !!info.isImaAdpcm : false;
            const codecShort = info ? (isIma ? 'IMA' : 'PCM') : 'WAV';
            const codecLong = info ? (isIma ? 'IMA-ADPCM' : 'PCM') : 'WAV';
            const sr = info && Number(info.sampleRate) > 0 ? Number(info.sampleRate) : 0;
            const ch = info && Number(info.channels) > 0 ? Number(info.channels) : 0;
            const durMs = info && Number.isFinite(Number(info.durationMs)) ? Number(info.durationMs) : 0;
            const chText = ch === 1 ? t('av_mono') : (ch === 2 ? t('av_stereo') : (ch > 0 ? `${ch} ch` : ''));
            const tipParts = [name, codecLong];
            if (sr > 0) tipParts.push(_avFormatHz(sr));
            if (chText) tipParts.push(chText);
            if (durMs > 0) tipParts.push(`${(durMs / 1000).toFixed(2)} s`);
            return {
                name,
                size,
                isIma,
                codecShort,
                codecLong,
                sr,
                chText,
                durMs,
                tooltip: tipParts.join(' · '),
                _haystack: `${name} ${codecShort} ${codecLong} ${sr || ''} ${chText}`.toLowerCase()
            };
        });

        let contentsCardHtml = '';
        if (meta.paired !== false) {
            if (listError) {
                contentsCardHtml = `
                    <div class="mix-viewer-card bag-contents-card">
                        <div class="mix-viewer-header">
                            <span class="mix-viewer-title-wrap">
                                <span class="mix-viewer-icon">${ICONS.bag}</span>
                                <span class="mix-viewer-title">${escapeHtml(t('mxv_contents_title'))}</span>
                            </span>
                        </div>
                        <div class="mix-viewer-state mix-viewer-error">${escapeHtml(listError)}</div>
                    </div>
                `;
            } else {
                contentsCardHtml = `
                    <div class="mix-viewer-card bag-contents-card">
                        <div class="mix-viewer-header">
                            <span class="mix-viewer-title-wrap">
                                <span class="mix-viewer-icon">${ICONS.bag}</span>
                                <span class="mix-viewer-title">${escapeHtml(t('mxv_contents_title'))}</span>
                            </span>
                            <span class="mix-viewer-header-right">
                                <span class="mix-viewer-count" data-bag-count hidden></span>
                                <button type="button"
                                        class="mix-viewer-copy-btn"
                                        data-bag-copy
                                        aria-label="${escapeHtml(t('mxv_btn_copy'))}"
                                        data-tooltip="${escapeHtml(t('tt_mxv_copy'))}">${ICONS.copy}</button>
                            </span>
                        </div>
                        <div class="mix-viewer-filter-bar">
                            <span class="mix-viewer-filter-icon">${ICONS.search}</span>
                            <input type="text"
                                   class="mix-viewer-filter-input"
                                   data-bag-filter
                                   placeholder="${escapeHtml(t('mxv_filter_placeholder'))}"
                                   autocomplete="off"
                                   spellcheck="false" />
                            <button type="button"
                                    class="mix-viewer-filter-clear"
                                    data-bag-clear
                                    title="${escapeHtml(t('mxv_clear_filter'))}"
                                    hidden>${ICONS.close}</button>
                        </div>
                        <div class="mix-viewer-table-wrap" data-bag-wrap>
                            <table class="mix-viewer-table">
                                <thead>
                                    <tr>
                                        <th class="mxv-col-name is-sortable sorted" data-bag-sort="name">${escapeHtml(t('mxv_col_name'))}<span class="mxv-sort-ind">▲</span></th>
                                        <th class="mxv-col-type is-sortable" data-bag-sort="type">${escapeHtml(t('mxv_col_type'))}<span class="mxv-sort-ind"></span></th>
                                        <th class="mxv-col-size is-sortable" data-bag-sort="size">${escapeHtml(t('mxv_col_size'))}<span class="mxv-sort-ind"></span></th>
                                    </tr>
                                </thead>
                                <tbody data-bag-tbody></tbody>
                            </table>
                            <div class="mix-viewer-more-wrap" data-bag-more-wrap hidden>
                                <button type="button" class="mix-viewer-more-btn" data-bag-more-btn></button>
                            </div>
                        </div>
                    </div>
                `;
            }
        }

        mountEl.innerHTML = `
            <div class="bag-inspector-stack">
                <div class="bag-summary-card">
                    <div class="bag-summary-title">
                        ${ICONS.bag}
                        <span>${escapeHtml(meta.displayName || entry.name)}</span>
                        <span class="meta-chip meta-chip-bag">BAG</span>
                    </div>
                    <div class="audio-specs-grid">
                        ${rows.map(([k, v]) => `
                            <span class="audio-specs-key">${escapeHtml(k)}</span>
                            <span class="audio-specs-val">${escapeHtml(v)}</span>
                        `).join('')}
                    </div>
                    ${unpairedHtml}
                    <div class="bag-summary-hint">${escapeHtml(t('bag_summary_hint'))}</div>
                </div>
                ${contentsCardHtml}
            </div>
        `;

        const countEl = mountEl.querySelector('[data-bag-count]');
        const copyBtn = mountEl.querySelector('[data-bag-copy]');
        const filterInput = mountEl.querySelector('[data-bag-filter]');
        const clearBtn = mountEl.querySelector('[data-bag-clear]');
        const wrapEl = mountEl.querySelector('[data-bag-wrap]');
        const tbodyEl = mountEl.querySelector('[data-bag-tbody]');
        const moreWrap = mountEl.querySelector('[data-bag-more-wrap]');
        const moreBtn = mountEl.querySelector('[data-bag-more-btn]');
        const sortHeaders = Array.from(mountEl.querySelectorAll('[data-bag-sort]'));

        if (tbodyEl) {
            if (wrapEl) {
                wrapEl.addEventListener('dblclick', (ev) => {
                    ev.stopPropagation();
                });
            }

            let sortBy = 'name';
            let sortDir = 'asc';
            let currentFiltered = items.slice();
            let currentLimit = _AV_BAG_PAGE_SIZE;

            const syncSortHeaders = () => {
                for (let i = 0; i < sortHeaders.length; i++) {
                    const th = sortHeaders[i];
                    const isAct = th.getAttribute('data-bag-sort') === sortBy;
                    th.classList.toggle('sorted', isAct);
                    const ind = th.querySelector('.mxv-sort-ind');
                    if (ind) ind.textContent = isAct ? (sortDir === 'desc' ? '▼' : '▲') : '';
                }
            };

            const sortFiltered = () => {
                const dir = sortDir === 'desc' ? -1 : 1;
                currentFiltered.sort((a, b) => {
                    let cmp = 0;
                    if (sortBy === 'type') {
                        cmp = String(a.codecShort || '').localeCompare(String(b.codecShort || ''), locale, { sensitivity: 'base' });
                    } else if (sortBy === 'size') {
                        cmp = (Number(a.size) || 0) - (Number(b.size) || 0);
                    } else {
                        cmp = String(a.name || '').localeCompare(String(b.name || ''), locale, { numeric: true, sensitivity: 'base' });
                    }
                    if (cmp !== 0) return cmp * dir;
                    return String(a.name || '').localeCompare(String(b.name || ''), locale, { numeric: true, sensitivity: 'base' });
                });
            };

            const renderRows = (resetScroll = false) => {
                const total = items.length;
                const matchCount = currentFiltered.length;
                const hasQuery = !!(filterInput && filterInput.value.trim().length > 0);

                if (countEl) {
                    countEl.hidden = !hasQuery;
                    if (hasQuery) {
                        countEl.textContent = t('mxv_count_filtered', {
                            shown: matchCount.toLocaleString(locale),
                            total: total.toLocaleString(locale)
                        });
                        countEl.classList.toggle('no-match', matchCount === 0);
                    }
                }

                if (clearBtn) {
                    clearBtn.hidden = !filterInput || filterInput.value.length === 0;
                }
                if (copyBtn) {
                    copyBtn.disabled = matchCount === 0;
                }

                if (total === 0) {
                    tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="3">${escapeHtml(t('mxv_empty'))}</td></tr>`;
                    if (moreWrap) moreWrap.hidden = true;
                    return;
                }

                if (matchCount === 0) {
                    tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="3">${escapeHtml(t('mxv_no_matches'))}</td></tr>`;
                    if (moreWrap) moreWrap.hidden = true;
                    return;
                }

                const visibleCount = Math.min(matchCount, currentLimit);
                const parts = new Array(visibleCount);
                for (let i = 0; i < visibleCount; i++) {
                    const item = currentFiltered[i];
                    const pillCls = item.isIma ? ' is-bag-ima' : ' is-bag-pcm';
                    parts[i] = '<tr class="mix-viewer-row">'
                        + `<td class="mxv-col-name" title="${escapeHtml(item.tooltip)}">${escapeHtml(item.name)}</td>`
                        + `<td class="mxv-col-type"><span class="mix-viewer-type-pill${pillCls}">${escapeHtml(item.codecShort)}</span></td>`
                        + `<td class="mxv-col-size">${escapeHtml(formatBytes(item.size))}</td>`
                        + '</tr>';
                }
                tbodyEl.innerHTML = parts.join('');

                const remaining = matchCount - visibleCount;
                if (moreWrap && moreBtn) {
                    if (remaining > 0) {
                        moreBtn.textContent = t('mxv_show_more', { remaining: remaining.toLocaleString(locale) });
                        moreWrap.hidden = false;
                    } else {
                        moreWrap.hidden = true;
                    }
                }

                if (resetScroll && wrapEl) {
                    wrapEl.scrollTop = 0;
                }
            };

            const applyFilter = () => {
                const raw = filterInput ? filterInput.value.trim().toLowerCase() : '';
                if (!raw) {
                    currentFiltered = items.slice();
                } else {
                    const tokens = raw.split(/\s+/).filter(Boolean);
                    currentFiltered = items.filter((item) => {
                        for (let i = 0; i < tokens.length; i++) {
                            if (!item._haystack.includes(tokens[i])) return false;
                        }
                        return true;
                    });
                }
                sortFiltered();
                currentLimit = _AV_BAG_PAGE_SIZE;
                renderRows(true);
            };

            sortHeaders.forEach((th) => {
                th.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    const col = th.getAttribute('data-bag-sort');
                    if (!col) return;
                    if (sortBy === col) {
                        sortDir = sortDir === 'asc' ? 'desc' : 'asc';
                    } else {
                        sortBy = col;
                        sortDir = 'asc';
                    }
                    syncSortHeaders();
                    sortFiltered();
                    currentLimit = _AV_BAG_PAGE_SIZE;
                    renderRows(true);
                });
            });

            syncSortHeaders();
            sortFiltered();

            if (filterInput) {
                filterInput.addEventListener('input', () => {
                    if (clearBtn) clearBtn.hidden = filterInput.value.length === 0;
                    if (bagFilterTimer !== null) {
                        clearTimeout(bagFilterTimer);
                    }
                    bagFilterTimer = setTimeout(() => {
                        bagFilterTimer = null;
                        if (isStale()) return;
                        applyFilter();
                    }, _AV_BAG_FILTER_DEBOUNCE_MS);
                });
                filterInput.addEventListener('keydown', (ev) => {
                    if (ev.key === 'Escape' && filterInput.value.length > 0) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        filterInput.value = '';
                        applyFilter();
                    }
                });
            }

            if (clearBtn && filterInput) {
                clearBtn.addEventListener('click', () => {
                    filterInput.value = '';
                    applyFilter();
                    filterInput.focus();
                });
            }

            if (copyBtn) {
                copyBtn.addEventListener('click', async () => {
                    if (!currentFiltered.length) return;
                    const lines = currentFiltered.map((item) => `${item.name}\t${item.codecLong}\t${item.size}`);
                    if (await _avCopyTextToClipboard(lines.join('\n'))) {
                        showNotification(t('mxv_copied_toast', { count: currentFiltered.length.toLocaleString(locale) }), 'success', 2200);
                    }
                });
            }

            if (moreBtn) {
                moreBtn.addEventListener('click', () => {
                    currentLimit += _AV_BAG_PAGE_SIZE;
                    renderRows(false);
                });
            }

            renderRows(true);
        }

        refreshTooltips(mountEl);
    } catch (err) {
        if (isStale()) return;
        const msg = err && err.message ? err.message : t('av_load_error');
        const grid = mountEl.querySelector('[data-bag-summary-grid]');
        if (grid) {
            grid.innerHTML = `
                <span class="audio-specs-key">${escapeHtml(t('bag_summary_pair'))}</span>
                <span class="audio-specs-val" style="color:var(--danger);">${escapeHtml(msg)}</span>
                ${bagLoadingMetaRows.map(([k, v]) => `
                    <span class="audio-specs-key">${escapeHtml(k)}</span>
                    <span class="audio-specs-val">${escapeHtml(v)}</span>
                `).join('')}
            `;
        }
    }
}

/* ==========================================================================
   EXPORTED LIFECYCLE, DIRTY-STATE, FOCUS & PLAYBACK SHORTCUT HOOKS
   ========================================================================== */

export function cleanupAudioInspector(mountEl = null) {
    const targetEl = mountEl || _avDockedMountEl;
    if (!targetEl) return;
    const inst = _avInstances.get(targetEl);
    if (inst) {
        inst.seq = -1;
        _avInstances.delete(targetEl);
        if (typeof inst.cleanup === 'function') {
            try { inst.cleanup(); } catch (_) {}
            inst.cleanup = null;
        }
        if (inst.playerCtx && _avActivePlayerCtx === inst.playerCtx) {
            _avActivePlayerCtx = null;
        }
    }
    if (targetEl === _avDockedMountEl) {
        _avDockedMountEl = null;
        _avActivePlayerCtx = null;
    }
}

export function isActiveAudioViewer(mountEl = null) {
    const targetEl = mountEl || _avDockedMountEl;
    if (!targetEl || !document.contains(targetEl)) return false;
    if (targetEl.closest && targetEl.closest('[hidden]')) return false;
    if (!mountEl) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) {
            return false;
        }
    }
    const inst = _avInstances.get(targetEl);
    return Boolean(inst && inst.playerCtx);
}

export function hasUnsavedAudioChanges(mountEl = null) {
    if (mountEl) {
        const inst = _avInstances.get(mountEl);
        return Boolean(inst && inst.playerCtx && typeof inst.playerCtx.isDirty === 'function' && inst.playerCtx.isDirty());
    }
    if (_avDockedMountEl && document.contains(_avDockedMountEl)) {
        const inst = _avInstances.get(_avDockedMountEl);
        if (inst && inst.playerCtx && typeof inst.playerCtx.isDirty === 'function') {
            return Boolean(inst.playerCtx.isDirty());
        }
    }
    return Boolean(_avActivePlayerCtx && typeof _avActivePlayerCtx.isDirty === 'function' && _avActivePlayerCtx.isDirty());
}

export async function saveActiveAudioViewer(mountEl = null) {
    if (!isActiveAudioViewer(mountEl)) return false;
    const targetEl = mountEl || _avDockedMountEl;
    const inst = targetEl ? _avInstances.get(targetEl) : null;
    if (!inst || !inst.playerCtx || typeof inst.playerCtx.saveInPlace !== 'function') {
        return false;
    }
    return Boolean(await inst.playerCtx.saveInPlace());
}

export function isAudioEditorFocused() {
    if (_avIsModalOpen()) return false;
    const ae = document.activeElement;
    if (!ae || typeof ae.closest !== 'function') return false;
    if (_avIsEditableInput(ae)) return false;
    const card = ae.closest('.audio-player-card');
    if (!card || !document.contains(card)) return false;
    if (card.closest('[hidden]')) return false;
    if (!card.closest('.pip-window')) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) {
            return false;
        }
    }
    return true;
}

export function toggleActiveAudioPlayback() {
    if (!_avActivePlayerCtx || typeof _avActivePlayerCtx.togglePlayback !== 'function') {
        return false;
    }
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        return false;
    }
    _avActivePlayerCtx.togglePlayback();
    return true;
}

function _avOpenInspectorAndPlay(pane, entry) {
    const target = buildAudioTarget(pane, entry);
    if (!target) return false;
    const key = _avTargetKey(target);

    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        _avPendingAutoplayTargetKey = key;
        toggleInspectorDrawer(true);
        return true;
    }

    if (_avActivePlayerCtx && _avActivePlayerCtx.targetKey === key) {
        _avActivePlayerCtx.playFromStart();
        return true;
    }

    _avPendingAutoplayTargetKey = key;
    renderInspectorSlot(pane, true);
    return true;
}

/* ==========================================================================
   AUDIO CONVERSION, CREATE BAG & COMPACT BAG FLOWS
   ========================================================================== */

async function _avReloadMatchingPanes(destLocation, selectName = null) {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer') return;
    const panes = [tab.leftPane, tab.splitEnabled ? tab.rightPane : null].filter(Boolean);
    for (let i = 0; i < panes.length; i++) {
        if (locationsEqual(panes[i].location, destLocation)) {
            await reloadPane(panes[i], { selectName });
        }
    }
}

export async function openConvertAudioAction(pane, entries, preloadedAudioInfo = null) {
    if (!pane || !pane.location || !Array.isArray(entries) || entries.length === 0) return null;
    const audioEntries = entries.filter((e) => isAudioEntry(e, pane));
    if (audioEntries.length === 0) {
        showNotification(t('av_convert_error'), 'info', 3000);
        return null;
    }

    let audioInfo = preloadedAudioInfo || null;
    if (audioEntries.length === 1 && !audioInfo) {
        const singleTarget = buildAudioTarget(pane, audioEntries[0]);
        if (_avActivePlayerCtx && _avActivePlayerCtx.targetKey === _avTargetKey(singleTarget)) {
            audioInfo = _avActivePlayerCtx.getAudioInfo();
        }
        if (!audioInfo && singleTarget) {
            try {
                audioInfo = await api.inspectAudio({ target: singleTarget });
            } catch (_) {}
        }
    }

    const partner = getPartnerPane(getActiveTab());
    const dlgRes = await showConvertAudioDialog({
        sourceNames: audioEntries.map((e) => String(e.name || '')),
        audioInfo,
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner ? cloneLocation(partner.location) : null
    });
    if (!dlgRes || !dlgRes.destLocation) return null;

    const destLocation = dlgRes.destLocation;
    const expectedGen = locationsEqual(destLocation, pane.location) && (isMixLocation(pane.location) || isBagLocation(pane.location))
        ? pane.generation
        : null;
    const targetSampleRate = Number(dlgRes.targetSampleRate) > 0 ? Number(dlgRes.targetSampleRate) : null;

    if (audioEntries.length === 1) {
        const target = buildAudioTarget(pane, audioEntries[0]);
        if (!target) return null;
        try {
            const saved = await api.convertAudio({
                target,
                outputFormat: dlgRes.outputFormat,
                channelMode: dlgRes.channelMode,
                targetSampleRate,
                dest: {
                    location: destLocation,
                    fileName: dlgRes.fileName,
                    overwrite: !!dlgRes.overwrite
                },
                expectedDestGeneration: expectedGen,
                sourcePaneId: pane.id
            });
            if (saved && saved.transferResult && saved.transferResult.status === 'swapLocked') {
                const recovered = await handleSwapLockedResult(saved.transferResult, pane);
                if (!recovered || recovered.status === 'cancelled' || recovered.status === 'savedCopy') {
                    return recovered;
                }
            }
            const savedName = (saved && saved.savedName) ? saved.savedName : dlgRes.fileName;
            await _avReloadMatchingPanes(destLocation, savedName);
            showNotification(t('av_converted_toast', { name: savedName }), 'success', 3800);
            return saved;
        } catch (err) {
            showNotification(err && err.message ? err.message : t('av_convert_error'), 'error', 5500);
            return null;
        }
    }

    // Batch multi-file audio conversion
    const targets = audioEntries.map((e) => buildAudioTarget(pane, e)).filter(Boolean);
    if (targets.length === 0) return null;
    try {
        const batchRes = await api.batchConvertAudio({
            targets,
            outputFormat: dlgRes.outputFormat,
            channelMode: dlgRes.channelMode,
            targetSampleRate,
            destLocation,
            overwrite: !!dlgRes.overwrite,
            expectedDestGeneration: expectedGen,
            sourcePaneId: pane.id
        });
        const created = Array.isArray(batchRes && batchRes.createdNames) ? batchRes.createdNames : [];
        const converted = Number(batchRes && batchRes.converted || 0);
        const failed = Array.isArray(batchRes && batchRes.failed) ? batchRes.failed : [];
        await _avReloadMatchingPanes(destLocation, created[0] || null);
        if (failed.length > 0) {
            showNotification(
                t('av_batch_partial_toast', { ok: converted, failed: failed.length }),
                converted > 0 ? 'warning' : 'error',
                6000
            );
        } else {
            showNotification(t('av_batch_converted_toast', { count: converted }), 'success', 4000);
        }
        return batchRes;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('av_convert_error'), 'error', 5500);
        return null;
    }
}

export async function createNewBagInPane(pane) {
    if (!pane || !pane.location) return null;
    if (isBagLocation(pane.location)) {
        showNotification(t('bag_create_error'), 'warning', 4000);
        return null;
    }

    const dlgRes = await showCreateBagDialog({ parentLocation: cloneLocation(pane.location) });
    if (!dlgRes || !dlgRes.baseName) return null;

    try {
        const res = await api.createBag({
            parent: cloneLocation(pane.location),
            baseName: dlgRes.baseName,
            sourcePaneId: pane.id
        });
        const bagName = (res && res.bagName) ? res.bagName : `${dlgRes.baseName}.bag`;
        const idxName = (res && res.idxName) ? res.idxName : `${dlgRes.baseName}.idx`;
        await reloadPane(pane, { selectName: bagName });
        showNotification(t('bag_created_toast', { bag: bagName, idx: idxName }), 'success', 3800);
        return res;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('bag_create_error'), 'error', 5500);
        return null;
    }
}

export async function compactBagInPane(pane) {
    if (!pane || !pane.location || !isBagLocation(pane.location)) {
        showNotification(t('bag_compact_error'), 'info', 3000);
        return null;
    }
    const prevDead = Number(pane.bagMeta && pane.bagMeta.deadBytes || 0);
    try {
        const meta = await api.compactBag({
            location: cloneLocation(pane.location),
            expectedGeneration: pane.generation,
            sourcePaneId: pane.id
        });
        await reloadPane(pane);
        if (prevDead > 0) {
            showNotification(t('bag_compacted_toast', { reclaimed: formatBytes(prevDead) }), 'success', 3800);
        } else {
            showNotification(t('bag_compact_clean_toast'), 'success', 3000);
        }
        return meta;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('bag_compact_error'), 'error', 5500);
        return null;
    }
}

/* ==========================================================================
   PLUGGABLE VIEWER REGISTRY REGISTRATION ('audio' & 'bag-bank')
   ========================================================================== */

let _avPauseDockedListenerBound = false;

export function registerAudioViewers() {
    if (!_avPauseDockedListenerBound) {
        _avPauseDockedListenerBound = true;
        window.addEventListener('ame:pip-pause-docked', () => {
            if (_avActivePlayerCtx && typeof _avActivePlayerCtx.pausePlayback === 'function') {
                try { _avActivePlayerCtx.pausePlayback(); } catch (_) {}
            }
        });
    }
    registerViewer({
        id: 'bag-bank',
        priority: 18,
        inspectAsSelectable: false,
        includesFileMeta: true,
        canHandle(entry, pane) {
            return !entry.isDir && !(pane && isBagLocation(pane.location)) && isBagFileEntry(entry);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            _avRenderBagSummaryViewer(pane, entry, mountEl, opts);
            return () => cleanupAudioInspector(mountEl);
        },
        cleanup: cleanupAudioInspector,
        getRowIconKey() {
            return 'bag';
        }
    });

    registerViewer({
        id: 'audio',
        priority: 15,
        labelKey: 'viewer_label_audio',
        inspectAsSelectable: true,
        includesFileMeta: true,
        canHandle(entry, pane) {
            return !entry.isDir && isAudioEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            _avRenderAudioViewer(pane, entry, mountEl, opts);
            return () => cleanupAudioInspector(mountEl);
        },
        cleanup: cleanupAudioInspector,
        getRowIconKey() {
            return 'audio';
        },
        onDoubleClick(pane, entry) {
            return _avOpenInspectorAndPlay(pane, entry);
        },
        getContextMenuItems(pane, selectedEntries) {
            if (!Array.isArray(selectedEntries) || selectedEntries.length === 0) return [];
            const audioSelected = selectedEntries.filter((e) => isAudioEntry(e, pane));
            if (audioSelected.length === 0) return [];

            const children = [];
            if (selectedEntries.length === 1 && audioSelected.length === 1) {
                children.push({
                    label: t('av_ctx_play_inspector'),
                    icon: 'play',
                    shortcut: t('pane_shortcut_enter'),
                    onClick: () => _avOpenInspectorAndPlay(pane, audioSelected[0])
                });
                children.push({ type: 'separator' });
                children.push({
                    label: t('av_ctx_convert'),
                    icon: 'download',
                    onClick: () => openConvertAudioAction(pane, audioSelected)
                });
            } else {
                children.push({
                    label: t('av_ctx_convert_many', { count: audioSelected.length }),
                    icon: 'download',
                    onClick: () => openConvertAudioAction(pane, audioSelected)
                });
            }

            return [
                {
                    label: t('av_ctx_audio_menu'),
                    icon: 'audio',
                    children
                }
            ];
        }
    });
}
