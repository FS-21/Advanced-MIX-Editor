/**
 * Advanced MIX Editor — Video Conversion Dialog (Single & Batch)
 */

import {
    VIDEO_OUTPUT_FORMATS,
    VIDEO_QUALITY_PRESETS
} from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import { isBagLocation, formatBytes, getDialogPref, saveDialogPref } from '../core/state.js';
import { escapeHtml } from '../core/ui.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import {
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from './dialog_base.js';

const _VDLG_VQA_MAX_FRAMES = 65535;
const _VDLG_VQA_FINF_LIMIT = 512 * 1024 * 1024;
const _VDLG_CONTAINER_4GB_WARN = Math.round(3.8 * 1024 * 1024 * 1024);

function _vdlgSafeDestLocation(loc) {
    if (!loc) return null;
    if (isBagLocation(loc)) {
        return loc.parent || null;
    }
    return loc;
}

function _vdlgAlignDims(w, h, outputFormat) {
    let outW = Math.max(2, Math.round(Number(w) || 0));
    let outH = Math.max(2, Math.round(Number(h) || 0));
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

function _vdlgEstimateConversion({
    isBatch,
    batchCount,
    videoInfo,
    outputFormat,
    rateMode,
    quality,
    targetMaxBytes,
    targetFps,
    targetWidth,
    targetHeight,
    stripAudio,
    vqaAudioCompressed,
    audioTrackIndex
}) {
    if (isBatch) {
        if (outputFormat !== 'pngSequence' && rateMode === 'targetSize' && targetMaxBytes > 0) {
            const totalTarget = targetMaxBytes * Math.max(1, batchCount);
            return {
                known: true,
                isBatchTargetCap: true,
                isTargetMode: true,
                outputBytes: totalTarget,
                minFloorBytes: 65536 * Math.max(1, batchCount),
                audioBytes: 0,
                frames: 0,
                outW: 0,
                outH: 0,
                outFps: targetFps || 0
            };
        }
        return {
            known: false,
            isBatchTargetCap: false,
            isTargetMode: false,
            outputBytes: 0,
            minFloorBytes: 0,
            audioBytes: 0,
            frames: 0,
            outW: 0,
            outH: 0,
            outFps: targetFps || 0
        };
    }

    const srcW = Number(videoInfo && videoInfo.width) || 0;
    const srcH = Number(videoInfo && videoInfo.height) || 0;
    const srcFpsRaw = Number(videoInfo && videoInfo.fps) || 0;
    const srcFps = srcFpsRaw > 0.1 ? srcFpsRaw : 15;
    const durMs = Number(videoInfo && videoInfo.durationMs) || 0;
    const srcFrames = Number(videoInfo && videoInfo.frameCount) || 0;
    let durSec = durMs > 0
        ? (durMs / 1000)
        : Number(videoInfo && (videoInfo.durationSecs ?? videoInfo.durationSec));
    if (!(Number.isFinite(durSec) && durSec > 0) && srcFrames > 0 && srcFps > 0) {
        durSec = srcFrames / srcFps;
    }

    const outFps = (Number.isFinite(targetFps) && targetFps >= 1) ? targetFps : srcFps;

    let rawW = srcW;
    let rawH = srcH;
    if (targetWidth > 0 && targetHeight > 0) {
        rawW = targetWidth;
        rawH = targetHeight;
    } else if (targetWidth > 0 && srcW > 0 && srcH > 0) {
        rawW = targetWidth;
        rawH = Math.max(2, Math.round((targetWidth * srcH) / srcW));
    } else if (targetHeight > 0 && srcW > 0 && srcH > 0) {
        rawH = targetHeight;
        rawW = Math.max(2, Math.round((targetHeight * srcW) / srcH));
    }

    if (!(rawW > 0 && rawH > 0 && Number.isFinite(durSec) && durSec > 0)) {
        if (outputFormat !== 'pngSequence' && rateMode === 'targetSize' && targetMaxBytes > 0) {
            return {
                known: true,
                isBatchTargetCap: false,
                isTargetMode: true,
                outputBytes: targetMaxBytes,
                minFloorBytes: 65536,
                audioBytes: 0,
                frames: 0,
                outW: 0,
                outH: 0,
                outFps
            };
        }
        return {
            known: false,
            isBatchTargetCap: false,
            isTargetMode: false,
            outputBytes: 0,
            minFloorBytes: 0,
            audioBytes: 0,
            frames: 0,
            outW: 0,
            outH: 0,
            outFps
        };
    }

    const { outW, outH } = _vdlgAlignDims(rawW, rawH, outputFormat);
    const frames = (Math.abs(outFps - srcFps) < 0.01 && srcFrames > 0)
        ? srcFrames
        : Math.max(1, Math.round(durSec * outFps));
    const pxPerFrame = outW * outH;
    const q = Math.max(1, Math.min(100, quality || 82)) / 100;

    // Estimate audio bytes based on track metadata (or realistic stereo defaults for HTML5)
    let audioBytes = 0;
    if (!stripAudio) {
        const tracks = Array.isArray(videoInfo && videoInfo.audioTracks) ? videoInfo.audioTracks : [];
        const hasKnownNoAudio = !videoInfo.isNativeHtml5 && tracks.length === 0;
        if (!hasKnownNoAudio) {
            const tr = tracks[audioTrackIndex] || tracks[0] || null;
            const sr = Number(tr && tr.sampleRate) > 0 ? Number(tr.sampleRate) : (outputFormat === 'vqaHiColor' || outputFormat === 'vqa8Bit' ? 22050 : 44100);
            const ch = Number(tr && tr.channels) > 0 ? Math.min(2, Number(tr.channels)) : 2;
            const effVqaSr = Math.min(sr, 44100);
            if (outputFormat === 'vqaHiColor' || outputFormat === 'vqa8Bit') {
                const bps = vqaAudioCompressed ? (effVqaSr * ch * 0.52) : (effVqaSr * ch * 2);
                audioBytes = Math.round(durSec * bps);
            } else if (outputFormat === 'bink1') {
                const binkBps = (12000 + q * 16000) * (ch === 1 ? 0.65 : 1.0);
                audioBytes = Math.round(durSec * binkBps);
            } else {
                // AVI MJPEG & PNG Sequence emit 16-bit PCM WAV
                audioBytes = Math.round(durSec * sr * ch * 2);
            }
        }
    }

    let videoBytesPerFrame = 0;
    let minFrameFloor = 128;
    let containerOverhead = 1024 + frames * 8;

    if (outputFormat === 'vqaHiColor') {
        const cells = (outW / 4) * (outH / 4);
        const numBlocks = 256 + q * (3200 - 256);
        const kfDist = Math.max(15, 40 - q * 25);
        const idxRatio = 0.25 + q * 0.50;
        videoBytesPerFrame = cells * 2 * idxRatio + (numBlocks * 32 * 0.85) / kfDist;
        minFrameFloor = Math.max(160, Math.round(cells * 0.14 + 32));
        containerOverhead = 94 + frames * 12;
    } else if (outputFormat === 'vqa8Bit') {
        const cells = (outW / 4) * (outH / 2);
        const numBlocks = 256 + q * (3200 - 256);
        const kfDist = Math.max(15, 40 - q * 25);
        const idxRatio = 0.22 + q * 0.42;
        videoBytesPerFrame = cells * 2 * idxRatio + (numBlocks * 8 * 0.85 + 768) / kfDist;
        minFrameFloor = Math.max(140, Math.round(cells * 0.10 + 32));
        containerOverhead = 70 + frames * 12;
    } else if (outputFormat === 'bink1') {
        const bpp = 0.18 + Math.pow(q, 1.5) * 1.15;
        videoBytesPerFrame = (pxPerFrame * bpp) / 8;
        minFrameFloor = Math.max(120, Math.round((pxPerFrame * 0.045) / 8));
        containerOverhead = 64 + (frames + 1) * 4;
    } else if (outputFormat === 'aviMjpeg') {
        const jpegQ = 25 + ((quality - 1) * 70) / 99;
        const bpp = 0.25 + Math.pow(Math.max(0.05, (jpegQ - 15) / 85), 1.7) * 2.1;
        videoBytesPerFrame = (pxPerFrame * bpp) / 8;
        minFrameFloor = Math.max(512, Math.round((pxPerFrame * 0.08) / 8));
        containerOverhead = 512 + frames * 48;
    } else {
        // Lossless 32-bit RGBA PNG sequence
        videoBytesPerFrame = pxPerFrame * 0.85;
        minFrameFloor = Math.max(256, Math.round(pxPerFrame * 0.18));
        containerOverhead = frames * 96;
    }

    const isTargetMode = outputFormat !== 'pngSequence' && rateMode === 'targetSize' && targetMaxBytes > 0;
    const qualityEstTotal = Math.round(containerOverhead + audioBytes + frames * videoBytesPerFrame);
    const effAudioFloor = (isTargetMode && outputFormat === 'bink1')
        ? Math.min(audioBytes, Math.round(targetMaxBytes * 0.40))
        : audioBytes;
    const minFloorBytes = Math.round(containerOverhead + effAudioFloor + frames * minFrameFloor);
    const outputBytes = isTargetMode ? Math.max(targetMaxBytes, Math.min(targetMaxBytes, qualityEstTotal) || targetMaxBytes) : qualityEstTotal;

    return {
        known: true,
        isBatchTargetCap: false,
        isTargetMode,
        outputBytes: isTargetMode ? targetMaxBytes : qualityEstTotal,
        qualityEstBytes: qualityEstTotal,
        minFloorBytes,
        audioBytes: effAudioFloor,
        frames,
        outW,
        outH,
        outFps
    };
}

function _vdlgGcd(a, b) {
    let x = Math.abs(Math.round(a)) || 1;
    let y = Math.abs(Math.round(b)) || 1;
    while (y !== 0) {
        const tmp = x % y;
        x = y;
        y = tmp;
    }
    return x || 1;
}

function _vdlgFormatAspectRatio(w, h) {
    if (!(w > 0 && h > 0)) return '—';
    const ratio = w / h;
    const known = [
        [16, 9],
        [16, 10],
        [4, 3],
        [3, 2],
        [5, 4],
        [21, 9],
        [1, 1],
        [9, 16],
        [3, 4],
        [2, 1]
    ];
    for (let i = 0; i < known.length; i++) {
        const [kw, kh] = known[i];
        const kr = kw / kh;
        const rel = Math.abs(ratio - kr) / kr;
        if (rel < 0.004) return `${kw}:${kh}`;
        if (rel < 0.025) return `~${kw}:${kh}`;
    }
    const g = _vdlgGcd(w, h);
    const rw = Math.round(w / g);
    const rh = Math.round(h / g);
    if (rw <= 24 && rh <= 24) {
        return `${rw}:${rh}`;
    }
    return `${ratio.toFixed(2)}:1`;
}

function _vdlgBuildResPresets(srcW, srcH, outputFormat) {
    const presets = [];
    const seen = new Set();
    const pushUnique = (w, h, tag) => {
        const { outW, outH } = _vdlgAlignDims(w, h, outputFormat);
        if (srcW > 0 && srcH > 0 && outW === srcW && outH === srcH) return;
        const key = `${outW}x${outH}`;
        if (seen.has(key)) return;
        seen.add(key);
        const ratio = _vdlgFormatAspectRatio(outW, outH);
        presets.push({
            value: key,
            w: outW,
            h: outH,
            label: tag ? `${outW}×${outH} (${ratio} · ${tag})` : `${outW}×${outH} (${ratio})`
        });
    };

    // Standard HD and classic Command & Conquer game resolutions
    if (srcW > 1920) {
        pushUnique(1920, 1080, 'Full HD');
    }
    pushUnique(1280, 720, 'HD');
    pushUnique(800, 600, "Yuri's Revenge");
    pushUnique(640, 480, 'Red Alert 2');
    pushUnique(640, 400, 'Tiberian Sun');
    pushUnique(320, 200, 'Tiberian Dawn / Red Alert 1');
    pushUnique(140, 110, 'TS / RA2 / YR Sidebar');

    return presets;
}

function _vdlgSuggestResizeOptions(srcW, srcH, outputFormat) {
    if (!(srcW > 0 && srcH > 0)) return [];
    const candidates = [
        { w: 800, h: 600, tag: 'YR' },
        { w: 640, h: 480, tag: 'RA2' },
        { w: 640, h: 400, tag: 'TS' },
        { w: 320, h: 200, tag: 'TD/RA1' },
        { w: 140, h: 110, tag: 'Sidebar' }
    ];
    const results = [];
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (c.w >= srcW - 32) continue;
        const { outW, outH } = _vdlgAlignDims(c.w, c.h, outputFormat);
        results.push({ w: outW, h: outH, tag: c.tag });
    }
    return results;
}

function _vdlgFormatHz(hz) {
    const n = Number(hz);
    if (!Number.isFinite(n) || n <= 0) return '';
    const loc = getCurrentLanguage() || 'en';
    try {
        return `${Math.round(n).toLocaleString(loc)} Hz`;
    } catch (_) {
        return `${Math.round(n).toLocaleString('en')} Hz`;
    }
}

function _vdlgFormatTrackDesc(track) {
    if (!track || typeof track !== 'object') return '';
    const parts = [];
    if (track.codec) parts.push(String(track.codec));
    if (track.sampleRate) parts.push(_vdlgFormatHz(track.sampleRate));
    if (track.channels) {
        parts.push(track.channels === 1 ? t('av_mono') : (track.channels === 2 ? t('av_stereo') : `${track.channels} ch`));
    }
    return parts.join(' · ');
}

/* ==========================================================================
   CONVERT VIDEO DIALOG (SINGLE & BATCH)
   ========================================================================== */

export function showConvertVideoDialog({
    sourceNames = [],
    sourceTargets = [],
    videoInfo = null,
    defaultDestLocation = null,
    partnerLocation = null
} = {}) {
    const names = Array.isArray(sourceNames)
        ? sourceNames.map((n) => String(n || '').trim()).filter(Boolean)
        : [];
    if (names.length === 0) return Promise.resolve(null);

    const targetsList = Array.isArray(sourceTargets) ? sourceTargets : [];
    const isBatch = names.length > 1;
    const singleName = names[0];
    const safeDefaultDest = _vdlgSafeDestLocation(defaultDestLocation);
    const safePartnerDest = _vdlgSafeDestLocation(partnerLocation);

    const savedVidPref = getDialogPref('videoConvert', { outputFormat: 'vqaHiColor' });
    const validFmtIds = new Set(VIDEO_OUTPUT_FORMATS.map((f) => f.id));
    const defaultFmt = (savedVidPref && validFmtIds.has(savedVidPref.outputFormat))
        ? savedVidPref.outputFormat
        : 'vqaHiColor';
    const defaultQuality = 82;

    const fmtOptions = VIDEO_OUTPUT_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === defaultFmt ? 'selected' : ''}>${escapeHtml(f.labelKey ? t(f.labelKey) : f.label)}</option>`
    ).join('');

    const presetButtonsHtml = VIDEO_QUALITY_PRESETS.map(
        (p) => `<button type="button" class="btn btn-sm vid-preset-btn${p.quality === defaultQuality ? ' active' : ''}" data-vid-preset="${p.quality}">${escapeHtml(p.labelKey ? t(p.labelKey) : p.label)}</button>`
    ).join('');

    let sourceHeaderHtml = '';
    if (isBatch) {
        const shown = names.slice(0, 12);
        const listRows = shown.map((n) => `<div class="dialog-preview-row"><span class="new-name">${escapeHtml(n)}</span></div>`).join('');
        const extra = names.length > shown.length
            ? `<div class="dialog-preview-row"><em>${escapeHtml(t('dlg_preview_more', { count: names.length - shown.length }))}</em></div>`
            : '';
        sourceHeaderHtml = `
            <div class="dialog-info-box">${t('dlg_vid_batch_summary_html', { count: names.length })}</div>
            <div class="dialog-preview-list" style="max-height:110px;">${listRows}${extra}</div>
        `;
    } else {
        const specs = [];
        if (videoInfo && videoInfo.format) specs.push(String(videoInfo.format));
        if (videoInfo && videoInfo.width && videoInfo.height) {
            specs.push(`${videoInfo.width}×${videoInfo.height}`);
        }
        if (videoInfo && Number(videoInfo.fps) > 0) {
            specs.push(t('vv_fps_val', { fps: Number(videoInfo.fps).toFixed(2).replace(/\.00$/, '') }));
        }
        const durMs = Number(videoInfo && videoInfo.durationMs);
        const dur = Number.isFinite(durMs) && durMs > 0
            ? (durMs / 1000)
            : Number(videoInfo && (videoInfo.durationSecs ?? videoInfo.durationSec));
        if (Number.isFinite(dur) && dur > 0) {
            specs.push(`${dur.toFixed(1)} s`);
        }
        const metaSuffix = specs.length > 0 ? ` <span style="color:var(--text-muted);">(${escapeHtml(specs.join(' · '))})</span>` : '';
        sourceHeaderHtml = `
            <div class="dialog-info-box">
                ${t('dlg_vid_source_html', { name: escapeHtml(singleName) })}${metaSuffix}
            </div>
        `;
    }

    const audioTracks = (!isBatch && videoInfo && Array.isArray(videoInfo.audioTracks))
        ? videoInfo.audioTracks
        : [];
    const trackRowHtml = audioTracks.length > 1 ? `
        <div class="form-row" id="dlgVidTrackRow">
            <label class="form-label" for="dlgVidAudioTrack">${escapeHtml(t('dlg_vid_audio_track_label'))}</label>
            <div class="form-control">
                <select id="dlgVidAudioTrack" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_vid_audio_track'))}">
                    ${audioTracks.map((tr, i) => {
                        const idx = Number.isInteger(tr.index) ? tr.index : i;
                        const details = _vdlgFormatTrackDesc(tr);
                        const label = details
                            ? t('vv_audio_track_item', { index: i + 1, details })
                            : `#${i + 1}`;
                        return `<option value="${idx}" ${i === 0 ? 'selected' : ''}>${escapeHtml(label)}</option>`;
                    }).join('')}
                </select>
            </div>
        </div>
    ` : '';

    const origFpsPh = (!isBatch && videoInfo && Number(videoInfo.fps) > 0)
        ? Number(videoInfo.fps).toFixed(2).replace(/\.00$/, '')
        : ((!isBatch && videoInfo && videoInfo.isNativeHtml5) ? '15' : t('dlg_vid_fps_ph'));
    const origWPh = (!isBatch && videoInfo && Number(videoInfo.width) > 0)
        ? String(videoInfo.width)
        : t('dlg_vid_keep_orig_ph');
    const origHPh = (!isBatch && videoInfo && Number(videoInfo.height) > 0)
        ? String(videoInfo.height)
        : t('dlg_vid_keep_orig_ph');

    const dialog = _dlgMountDialog({
        title: isBatch
            ? t('dlg_vid_title_batch', { count: names.length })
            : t('dlg_vid_title_single'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${sourceHeaderHtml}
            <div class="form-row">
                <label class="form-label" for="dlgVidFmt">${escapeHtml(t('dlg_vid_fmt_label'))}</label>
                <div class="form-control">
                    <select id="dlgVidFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_vid_fmt'))}">${fmtOptions}</select>
                </div>
            </div>

            <div class="vid-dlg-card" id="dlgVidRateWrap">
                <div class="vid-rate-radios">
                    <label class="vid-radio-pill" data-tooltip="${escapeHtml(t('tt_dlg_vid_rate_quality'))}">
                        <input type="radio" name="dlgVidRateMode" value="quality" checked>
                        <span>${escapeHtml(t('dlg_vid_rate_quality'))}</span>
                    </label>
                    <label class="vid-radio-pill" data-tooltip="${escapeHtml(t('tt_dlg_vid_rate_target'))}">
                        <input type="radio" name="dlgVidRateMode" value="targetSize">
                        <span>${escapeHtml(t('dlg_vid_rate_target_size'))}</span>
                    </label>
                </div>

                <div id="dlgVidQualityBox" class="vid-rate-subpanel">
                    <div class="vid-preset-row">${presetButtonsHtml}</div>
                    <div class="vid-slider-row">
                        <input type="range" id="dlgVidQualitySlider" class="vid-range-slider" min="1" max="100" step="1" value="${defaultQuality}" data-tooltip="${escapeHtml(t('tt_dlg_vid_quality_slider'))}">
                        <span id="dlgVidQualityVal" class="vid-slider-badge">${escapeHtml(t('dlg_vid_quality_val', { quality: defaultQuality }))}</span>
                    </div>
                </div>

                <div id="dlgVidTargetSizeBox" class="vid-rate-subpanel" style="display:none;">
                    <div class="vid-size-row">
                        <label class="form-label" for="dlgVidTargetSizeVal" style="width:auto;">${escapeHtml(t('dlg_vid_target_size_label'))}</label>
                        <input type="number" id="dlgVidTargetSizeVal" class="input-dark mono vid-size-input" min="0.1" step="0.5" value="5" data-tooltip="${escapeHtml(t('tt_dlg_vid_target_size'))}">
                        <select id="dlgVidTargetSizeUnit" class="select-dark vid-unit-select" data-tooltip="${escapeHtml(t('tt_dlg_vid_target_size'))}">
                            <option value="MB" selected>MB</option>
                            <option value="KB">KB</option>
                        </select>
                    </div>
                    <div class="dlg-checkbox-hint">${escapeHtml(t('dlg_vid_target_size_hint'))}</div>
                </div>
            </div>

            <div class="vid-dlg-card">
                <div class="vid-dlg-section-title">${escapeHtml(t('dlg_vid_audio_section'))}</div>
                ${trackRowHtml}
                <div class="form-row" id="dlgVidVolRow">
                    <label class="form-label" for="dlgVidAudioVol">${escapeHtml(t('dlg_vid_audio_vol_label'))}</label>
                    <div class="form-control vid-slider-row">
                        <input type="range" id="dlgVidAudioVol" class="vid-range-slider" min="0" max="200" step="5" value="100" data-tooltip="${escapeHtml(t('tt_dlg_vid_audio_vol'))}">
                        <span id="dlgVidAudioVolVal" class="vid-slider-badge">100%</span>
                    </div>
                </div>
                <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_dlg_vid_strip_audio'))}">
                    <input type="checkbox" id="dlgVidStripAudio">
                    <span>${escapeHtml(t('dlg_vid_strip_audio'))}</span>
                </label>
                <label class="checkbox-row checkbox-row-stacked" id="dlgVidVqaAudioRow" data-tooltip="${escapeHtml(t('tt_dlg_vid_vqa_audio'))}">
                    <input type="checkbox" id="dlgVidVqaAudioComp" checked>
                    <span class="dlg-checkbox-text">
                        <span>${escapeHtml(t('dlg_vid_vqa_audio_comp'))}</span>
                        <span class="dlg-checkbox-hint">${escapeHtml(t('dlg_vid_vqa_audio_hint'))}</span>
                    </span>
                </label>
            </div>

            <div class="vid-dlg-card" id="dlgVidResCard">
                <div class="vid-res-header">
                    <div class="vid-dlg-section-title">${escapeHtml(t('dlg_vid_res_section'))}</div>
                    <div class="vid-ratio-strip" id="dlgVidRatioStrip">
                        <span class="vid-ratio-pill" id="dlgVidRatioOrig"></span>
                        <span class="vid-ratio-arrow" id="dlgVidRatioArrow" aria-hidden="true">→</span>
                        <span class="vid-ratio-pill is-dest" id="dlgVidRatioDest"></span>
                    </div>
                </div>
                <div class="form-row">
                    <label class="form-label" for="dlgVidResPreset">${escapeHtml(t('dlg_vid_res_preset_label'))}</label>
                    <div class="form-control">
                        <select id="dlgVidResPreset" class="select-dark" data-tooltip="${escapeHtml(t('tt_dlg_vid_res_preset'))}"></select>
                    </div>
                </div>
                <div class="vid-res-dims-grid">
                    <div class="form-field-stack">
                        <label for="dlgVidWidth">${escapeHtml(t('dlg_vid_width_label'))}</label>
                        <input type="number" id="dlgVidWidth" class="input-dark mono" min="16" max="3840" step="2" placeholder="${escapeHtml(origWPh)}" data-tooltip="${escapeHtml(t('tt_dlg_vid_width'))}">
                    </div>
                    <button type="button" id="dlgVidLockAspect" class="vid-aspect-lock-btn${(!isBatch && videoInfo && videoInfo.width > 0 && videoInfo.height > 0) ? ' active' : ''}"${(!isBatch && videoInfo && videoInfo.width > 0 && videoInfo.height > 0) ? '' : ' disabled'} data-tooltip="${escapeHtml(t('tt_dlg_vid_lock_aspect'))}" aria-pressed="${(!isBatch && videoInfo && videoInfo.width > 0 && videoInfo.height > 0) ? 'true' : 'false'}">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                    </button>
                    <div class="form-field-stack">
                        <label for="dlgVidHeight">${escapeHtml(t('dlg_vid_height_label'))}</label>
                        <input type="number" id="dlgVidHeight" class="input-dark mono" min="16" max="2160" step="2" placeholder="${escapeHtml(origHPh)}" data-tooltip="${escapeHtml(t('tt_dlg_vid_height'))}">
                    </div>
                    <div class="form-field-stack">
                        <label for="dlgVidFps">${escapeHtml(t('dlg_vid_fps_label'))}</label>
                        <input type="number" id="dlgVidFps" class="input-dark mono" min="1" max="120" step="0.01" placeholder="${escapeHtml(origFpsPh)}" data-tooltip="${escapeHtml(t('tt_dlg_vid_fps'))}">
                    </div>
                </div>
                <div id="dlgVidResSuggest" hidden></div>
            </div>

            ${_dlgRenderDestPickerHtml('dlgVid', safeDefaultDest, safePartnerDest)}

            <div class="vid-preflight-card" id="dlgVidPreflightCard">
                <div class="vid-preflight-header">
                    <div class="vid-dlg-section-title">${escapeHtml(t('dlg_vid_est_title'))}</div>
                    <span class="vid-preflight-stream-pill">${escapeHtml(t('dlg_vid_est_stream_note'))}</span>
                </div>
                <div class="vid-preflight-grid">
                    <div class="vid-preflight-stat">
                        <span class="vid-preflight-label">${escapeHtml(t('dlg_vid_est_output_label'))}</span>
                        <span class="vid-preflight-val" id="dlgVidEstOutVal">—</span>
                        <span class="vid-preflight-sub" id="dlgVidEstOutSub"></span>
                    </div>
                    <div class="vid-preflight-stat">
                        <span class="vid-preflight-label">${escapeHtml(t('dlg_vid_est_free_label'))}</span>
                        <span class="vid-preflight-val" id="dlgVidEstFreeVal">${escapeHtml(t('dlg_vid_est_checking'))}</span>
                        <span class="vid-preflight-sub" id="dlgVidEstFreeSub"></span>
                    </div>
                </div>
                <div class="vid-preflight-meter" id="dlgVidEstMeter" style="display:none;">
                    <div class="vid-preflight-meter-fill" id="dlgVidEstMeterFill"></div>
                </div>
                <div class="vid-preflight-alerts" id="dlgVidPreflightAlerts"></div>
                <label class="checkbox-row vid-preflight-override" id="dlgVidIgnoreSpaceRow" hidden>
                    <input type="checkbox" id="dlgVidIgnoreSpaceChk">
                    <span>${escapeHtml(t('dlg_vid_warn_ignore_space'))}</span>
                </label>
            </div>

            <label class="checkbox-row" data-tooltip="${escapeHtml(t('tt_dlg_vid_overwrite'))}">
                <input type="checkbox" id="dlgVidOverwrite">
                <span>${escapeHtml(t('dlg_vid_overwrite'))}</span>
            </label>
            <div class="dialog-error-msg" id="dlgVidErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(isBatch ? t('dlg_vid_ok_batch', { count: names.length }) : t('dlg_vid_ok_single'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#dlgVidFmt');
        const rateWrap = dialog.querySelector('#dlgVidRateWrap');
        const rateRadios = Array.from(dialog.querySelectorAll('input[name="dlgVidRateMode"]'));
        const qualityBox = dialog.querySelector('#dlgVidQualityBox');
        const targetSizeBox = dialog.querySelector('#dlgVidTargetSizeBox');
        const presetBtns = Array.from(dialog.querySelectorAll('[data-vid-preset]'));
        const qualitySlider = dialog.querySelector('#dlgVidQualitySlider');
        const qualityValEl = dialog.querySelector('#dlgVidQualityVal');
        const targetSizeInput = dialog.querySelector('#dlgVidTargetSizeVal');
        const targetSizeUnit = dialog.querySelector('#dlgVidTargetSizeUnit');
        const trackSel = dialog.querySelector('#dlgVidAudioTrack');
        const trackRow = dialog.querySelector('#dlgVidTrackRow');
        const volRow = dialog.querySelector('#dlgVidVolRow');
        const volSlider = dialog.querySelector('#dlgVidAudioVol');
        const volValEl = dialog.querySelector('#dlgVidAudioVolVal');
        const stripChk = dialog.querySelector('#dlgVidStripAudio');
        const vqaAudioRow = dialog.querySelector('#dlgVidVqaAudioRow');
        const vqaAudioChk = dialog.querySelector('#dlgVidVqaAudioComp');
        const resPresetSel = dialog.querySelector('#dlgVidResPreset');
        const resSuggestEl = dialog.querySelector('#dlgVidResSuggest');
        const lockAspectBtn = dialog.querySelector('#dlgVidLockAspect');
        const ratioStripEl = dialog.querySelector('#dlgVidRatioStrip');
        const ratioOrigEl = dialog.querySelector('#dlgVidRatioOrig');
        const ratioArrowEl = dialog.querySelector('#dlgVidRatioArrow');
        const ratioDestEl = dialog.querySelector('#dlgVidRatioDest');
        const fpsInput = dialog.querySelector('#dlgVidFps');
        const widthInput = dialog.querySelector('#dlgVidWidth');
        const heightInput = dialog.querySelector('#dlgVidHeight');
        const overwriteChk = dialog.querySelector('#dlgVidOverwrite');
        const preflightCard = dialog.querySelector('#dlgVidPreflightCard');
        const estOutValEl = dialog.querySelector('#dlgVidEstOutVal');
        const estOutSubEl = dialog.querySelector('#dlgVidEstOutSub');
        const estFreeValEl = dialog.querySelector('#dlgVidEstFreeVal');
        const estFreeSubEl = dialog.querySelector('#dlgVidEstFreeSub');
        const estMeterEl = dialog.querySelector('#dlgVidEstMeter');
        const estMeterFillEl = dialog.querySelector('#dlgVidEstMeterFill');
        const alertsEl = dialog.querySelector('#dlgVidPreflightAlerts');
        const ignoreSpaceRow = dialog.querySelector('#dlgVidIgnoreSpaceRow');
        const ignoreSpaceChk = dialog.querySelector('#dlgVidIgnoreSpaceChk');
        const errEl = dialog.querySelector('#dlgVidErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let getDest = () => safeDefaultDest;
        let preflightInfo = null;
        let preflightLoading = false;
        let lastQueriedDestKey = '';
        let preflightSeq = 0;

        const destLocKey = (loc) => {
            if (!loc) return '';
            if (loc.kind === 'mix') return `mix:${String(loc.rootPath || '').toLowerCase()}`;
            if (loc.kind === 'dir') return `dir:${String(loc.path || '').toLowerCase()}`;
            return '';
        };

        const getRateMode = () => {
            const checked = rateRadios.find((r) => r.checked);
            return checked ? checked.value : 'quality';
        };

        const parseOptionalNumber = (inputEl) => {
            const raw = String(inputEl.value || '').trim();
            if (!raw) return { empty: true, value: null };
            const num = Number(raw);
            return { empty: false, value: Number.isFinite(num) ? num : NaN };
        };

        const formatInt = (n) => {
            const loc = getCurrentLanguage() || 'en';
            try {
                return Math.round(n).toLocaleString(loc);
            } catch (_) {
                return String(Math.round(n));
            }
        };

        const syncQualityUi = () => {
            const q = Math.max(1, Math.min(100, Math.round(Number(qualitySlider.value) || defaultQuality)));
            qualityValEl.textContent = t('dlg_vid_quality_val', { quality: q });
            presetBtns.forEach((btn) => {
                btn.classList.toggle('active', Number(btn.getAttribute('data-vid-preset')) === q);
            });
        };

        const syncVolumeUi = () => {
            const v = Math.max(0, Math.min(200, Math.round(Number(volSlider.value) || 0)));
            volValEl.textContent = `${v}%`;
        };

        const srcW = (!isBatch && videoInfo && Number(videoInfo.width) > 0) ? Math.round(Number(videoInfo.width)) : 0;
        const srcH = (!isBatch && videoInfo && Number(videoInfo.height) > 0) ? Math.round(Number(videoInfo.height)) : 0;
        let aspectLocked = srcW > 0 && srcH > 0;
        let currentResPresets = [];

        const renderLockIcon = (locked) => locked
            ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>';

        const rebuildResPresets = () => {
            const fmt = fmtSel.value;
            currentResPresets = _vdlgBuildResPresets(srcW, srcH, fmt);
            const origLabel = (srcW > 0 && srcH > 0)
                ? t('dlg_vid_res_orig_opt', { w: srcW, h: srcH, ratio: _vdlgFormatAspectRatio(srcW, srcH) })
                : t('dlg_vid_res_orig_batch');
            const opts = [`<option value="orig">${escapeHtml(origLabel)}</option>`];
            for (let i = 0; i < currentResPresets.length; i++) {
                const p = currentResPresets[i];
                opts.push(`<option value="${escapeHtml(p.value)}">${escapeHtml(p.label)}</option>`);
            }
            opts.push(`<option value="custom">${escapeHtml(t('dlg_vid_res_custom_opt'))}</option>`);
            resPresetSel.innerHTML = opts.join('');
            syncPresetSelectionFromInputs();
        };

        const syncPresetSelectionFromInputs = () => {
            const rawW = String(widthInput.value || '').trim();
            const rawH = String(heightInput.value || '').trim();
            if (!rawW && !rawH) {
                resPresetSel.value = 'orig';
                return;
            }
            const nw = Number(rawW);
            const nh = Number(rawH);
            if (Number.isFinite(nw) && Number.isFinite(nh) && nw > 0 && nh > 0) {
                const key = `${Math.round(nw)}x${Math.round(nh)}`;
                if (currentResPresets.some((p) => p.value === key)) {
                    resPresetSel.value = key;
                    return;
                }
            }
            resPresetSel.value = 'custom';
        };

        const updateRatioBadges = (widthVal, heightVal) => {
            const fmt = fmtSel.value;
            if (srcW <= 0 || srcH <= 0) {
                if (widthVal > 0 && heightVal > 0) {
                    const { outW, outH } = _vdlgAlignDims(widthVal, heightVal, fmt);
                    ratioStripEl.style.display = 'inline-flex';
                    ratioOrigEl.style.display = 'none';
                    ratioArrowEl.style.display = 'none';
                    ratioDestEl.style.display = 'inline-flex';
                    ratioDestEl.classList.remove('is-mismatch');
                    ratioDestEl.removeAttribute('data-tooltip');
                    ratioDestEl.textContent = t('dlg_vid_ratio_dest', {
                        w: outW,
                        h: outH,
                        ratio: _vdlgFormatAspectRatio(outW, outH)
                    });
                } else {
                    ratioStripEl.style.display = 'none';
                }
                return;
            }

            let rawW = srcW;
            let rawH = srcH;
            if (widthVal > 0 && heightVal > 0) {
                rawW = widthVal;
                rawH = heightVal;
            } else if (widthVal > 0) {
                rawW = widthVal;
                rawH = Math.max(2, Math.round((widthVal * srcH) / srcW));
            } else if (heightVal > 0) {
                rawH = heightVal;
                rawW = Math.max(2, Math.round((heightVal * srcW) / srcH));
            }
            const { outW, outH } = _vdlgAlignDims(rawW, rawH, fmt);
            const srcRatioStr = _vdlgFormatAspectRatio(srcW, srcH);
            const dstRatioStr = _vdlgFormatAspectRatio(outW, outH);
            const srcRatioNum = srcW / srcH;
            const dstRatioNum = outW / outH;
            const mismatch = Math.abs(dstRatioNum - srcRatioNum) / srcRatioNum > 0.04;

            ratioStripEl.style.display = 'inline-flex';
            ratioOrigEl.style.display = 'inline-flex';
            ratioArrowEl.style.display = 'inline';
            ratioDestEl.style.display = 'inline-flex';
            ratioOrigEl.textContent = t('dlg_vid_ratio_orig', { w: srcW, h: srcH, ratio: srcRatioStr });
            ratioDestEl.textContent = (mismatch ? '⚠ ' : '') + t('dlg_vid_ratio_dest', { w: outW, h: outH, ratio: dstRatioStr });
            ratioDestEl.classList.toggle('is-mismatch', mismatch);
            if (mismatch) {
                ratioDestEl.setAttribute('data-tooltip', t('dlg_vid_ratio_mismatch'));
            } else {
                ratioDestEl.removeAttribute('data-tooltip');
            }
        };

        const syncVisibility = () => {
            const fmt = fmtSel.value;
            const isPng = fmt === 'pngSequence';
            const isVqa = fmt === 'vqaHiColor' || fmt === 'vqa8Bit';
            const stripped = !!stripChk.checked;
            const mode = getRateMode();

            rateWrap.style.display = isPng ? 'none' : 'flex';
            qualityBox.style.display = mode === 'quality' ? 'flex' : 'none';
            targetSizeBox.style.display = mode === 'targetSize' ? 'flex' : 'none';

            vqaAudioRow.style.display = isVqa ? 'flex' : 'none';
            vqaAudioChk.disabled = stripped;
            vqaAudioRow.classList.toggle('disabled', stripped);

            volSlider.disabled = stripped;
            volRow.classList.toggle('disabled', stripped);
            if (trackSel) trackSel.disabled = stripped;
            if (trackRow) trackRow.classList.toggle('disabled', stripped);
        };

        const refreshPreflightDiskSpace = (destLoc) => {
            const key = destLocKey(destLoc);
            if (!key || key === lastQueriedDestKey) return;
            lastQueriedDestKey = key;
            preflightSeq += 1;
            const mySeq = preflightSeq;
            preflightLoading = true;
            if (estFreeValEl) {
                estFreeValEl.textContent = t('dlg_vid_est_checking');
                estFreeValEl.classList.remove('is-warn', 'is-danger');
            }
            if (typeof api.getVideoConvertPreflightInfo !== 'function') {
                preflightLoading = false;
                preflightInfo = null;
                return;
            }
            api.getVideoConvertPreflightInfo({
                destLocation: destLoc,
                sourceTargets: targetsList
            }).then((info) => {
                if (mySeq !== preflightSeq || !dialog.isConnected) return;
                preflightLoading = false;
                preflightInfo = info || null;
                validate();
            }).catch(() => {
                if (mySeq !== preflightSeq || !dialog.isConnected) return;
                preflightLoading = false;
                preflightInfo = null;
                validate();
            });
        };

        const updatePreflightEstimate = (destLoc, { fpsVal, widthVal, heightVal, targetMaxBytes }) => {
            const fmt = fmtSel.value;
            const isVqa = fmt === 'vqaHiColor' || fmt === 'vqa8Bit';
            const mode = getRateMode();
            const q = Math.max(1, Math.min(100, Math.round(Number(qualitySlider.value) || defaultQuality)));

            const est = _vdlgEstimateConversion({
                isBatch,
                batchCount: names.length,
                videoInfo,
                outputFormat: fmt,
                rateMode: mode,
                quality: q,
                targetMaxBytes,
                targetFps: fpsVal,
                targetWidth: widthVal,
                targetHeight: heightVal,
                stripAudio: !!stripChk.checked,
                vqaAudioCompressed: !!vqaAudioChk.checked,
                audioTrackIndex: trackSel ? Math.max(0, Number(trackSel.value) || 0) : 0
            });

            if (est.known) {
                estOutValEl.textContent = est.isTargetMode
                    ? `≤ ${formatBytes(est.outputBytes)}`
                    : `~${formatBytes(est.outputBytes)}`;
                if (est.isBatchTargetCap) {
                    estOutSubEl.textContent = t('dlg_vid_est_batch_line', { count: names.length });
                } else if (est.outW > 0 && est.outH > 0 && est.frames > 0) {
                    const fpsStr = Number(est.outFps).toFixed(2).replace(/\.00$/, '');
                    estOutSubEl.textContent = t('dlg_vid_est_spec_line', {
                        w: est.outW,
                        h: est.outH,
                        fps: fpsStr,
                        frames: formatInt(est.frames)
                    });
                } else {
                    estOutSubEl.textContent = '';
                }
            } else {
                estOutValEl.textContent = t('dlg_vid_est_unknown');
                estOutSubEl.textContent = isBatch
                    ? t('dlg_vid_est_batch_line', { count: names.length })
                    : '';
            }

            const freeBytes = preflightInfo && Number.isFinite(Number(preflightInfo.destFreeBytes))
                ? Number(preflightInfo.destFreeBytes)
                : null;
            const destIsMix = Boolean(
                (preflightInfo && preflightInfo.destIsMix) || (destLoc && destLoc.kind === 'mix')
            );
            const mixSizeBytes = preflightInfo && Number.isFinite(Number(preflightInfo.destMixSizeBytes))
                ? Number(preflightInfo.destMixSizeBytes)
                : 0;

            if (preflightLoading && freeBytes === null) {
                estFreeValEl.textContent = t('dlg_vid_est_checking');
                estFreeSubEl.textContent = '';
            } else if (freeBytes !== null) {
                estFreeValEl.textContent = formatBytes(freeBytes);
                estFreeSubEl.textContent = (destIsMix && mixSizeBytes > 0)
                    ? t('dlg_vid_est_mix_note', { mixSize: formatBytes(mixSizeBytes) })
                    : (preflightInfo && preflightInfo.destPathDisplay ? preflightInfo.destPathDisplay : '');
            } else {
                estFreeValEl.textContent = '—';
                estFreeSubEl.textContent = '';
            }

            const requiredBytes = est.known
                ? (destIsMix ? (mixSizeBytes + est.outputBytes) : est.outputBytes)
                : 0;
            const minRequiredBytes = est.known
                ? (destIsMix ? (mixSizeBytes + (est.isTargetMode ? est.outputBytes : est.minFloorBytes)) : (est.isTargetMode ? est.outputBytes : est.minFloorBytes))
                : 0;

            let hardBlock = false;
            let needsSpaceOverride = false;
            let severity = 'ok';
            const alerts = [];

            if (isVqa && est.frames > _VDLG_VQA_MAX_FRAMES) {
                hardBlock = true;
                severity = 'danger';
                alerts.push({
                    level: 'danger',
                    text: t('dlg_vid_warn_vqa_max_frames', { frames: formatInt(est.frames) })
                });
            }

            if (freeBytes !== null && est.known && requiredBytes > 0) {
                const ratio = freeBytes > 0 ? (requiredBytes / freeBytes) : 2;
                estMeterEl.style.display = 'block';
                estMeterFillEl.style.width = `${Math.max(2, Math.min(100, Math.round(ratio * 100)))}%`;
                estMeterFillEl.classList.toggle('is-danger', ratio > 0.95);
                estMeterFillEl.classList.toggle('is-warn', ratio > 0.65 && ratio <= 0.95);
                estFreeValEl.classList.toggle('is-danger', ratio > 0.95);
                estFreeValEl.classList.toggle('is-warn', ratio > 0.65 && ratio <= 0.95);

                if (requiredBytes > freeBytes) {
                    severity = 'danger';
                    alerts.push({
                        level: 'danger',
                        text: (destIsMix && mixSizeBytes > 0)
                            ? t('dlg_vid_warn_low_space_mix', {
                                need: formatBytes(requiredBytes),
                                mixSize: formatBytes(mixSizeBytes),
                                free: formatBytes(freeBytes)
                            })
                            : t('dlg_vid_warn_low_space', {
                                need: formatBytes(requiredBytes),
                                free: formatBytes(freeBytes)
                            })
                    });
                    if (minRequiredBytes > freeBytes) {
                        hardBlock = true;
                    } else {
                        needsSpaceOverride = true;
                    }
                } else if (ratio > 0.80 && severity === 'ok') {
                    severity = 'warn';
                }
            } else {
                estMeterEl.style.display = 'none';
                estFreeValEl.classList.remove('is-warn', 'is-danger');
            }

            if (est.known && isVqa && est.outputBytes > _VDLG_VQA_FINF_LIMIT) {
                if (severity === 'ok') severity = 'warn';
                alerts.push({
                    level: 'warn',
                    text: t('dlg_vid_warn_vqa_512mb', { size: formatBytes(est.outputBytes) })
                });
            } else if (est.known && (fmt === 'bink1' || fmt === 'aviMjpeg') && est.outputBytes > _VDLG_CONTAINER_4GB_WARN) {
                severity = 'danger';
                alerts.push({
                    level: 'danger',
                    text: t('dlg_vid_warn_4gb_limit', { size: formatBytes(est.outputBytes) })
                });
            }

            if (est.known && est.isTargetMode && est.frames > 0 && targetMaxBytes > 0) {
                if (!stripChk.checked && est.audioBytes > targetMaxBytes * 0.85) {
                    if (severity === 'ok') severity = 'warn';
                    alerts.push({
                        level: 'warn',
                        text: t('dlg_vid_warn_target_audio', {
                            target: formatBytes(targetMaxBytes),
                            audio: formatBytes(est.audioBytes)
                        })
                    });
                } else if (targetMaxBytes < est.minFloorBytes) {
                    if (severity === 'ok') severity = 'warn';
                    alerts.push({
                        level: 'warn',
                        text: t('dlg_vid_warn_target_tight', {
                            target: formatBytes(targetMaxBytes),
                            w: est.outW,
                            h: est.outH,
                            frames: formatInt(est.frames),
                            minSize: formatBytes(est.minFloorBytes)
                        })
                    });
                }
            }

            // Suggest 1-click classic resolution downscaling right inside the Resolution card
            const showDownscaleTip = !isBatch
                && est.known
                && est.outW > 800
                && (est.outputBytes > 256 * 1024 * 1024 || (est.isTargetMode && targetMaxBytes < est.minFloorBytes));
            const resizePresets = showDownscaleTip
                ? _vdlgSuggestResizeOptions(est.outW, est.outH, fmt)
                : [];

            estOutValEl.classList.toggle('is-danger', severity === 'danger');
            estOutValEl.classList.toggle('is-warn', severity === 'warn');
            preflightCard.classList.toggle('is-danger', severity === 'danger');
            preflightCard.classList.toggle('is-warn', severity === 'warn');

            alertsEl.innerHTML = alerts.map(
                (a) => `<div class="vid-preflight-alert is-${a.level}"><span>${escapeHtml(a.text)}</span></div>`
            ).join('');

            if (resSuggestEl) {
                if (resizePresets.length > 0) {
                    const btns = resizePresets.map(
                        (p) => `<button type="button" class="vid-preflight-resize-btn" data-vid-resize-w="${p.w}" data-vid-resize-h="${p.h}">${p.w}×${p.h}${p.tag ? ` (${escapeHtml(p.tag)})` : ''}</button>`
                    ).join('');
                    resSuggestEl.innerHTML = `
                        <div class="vid-preflight-alert is-tip">
                            <span>${escapeHtml(t('dlg_vid_tip_downscale', { w: est.outW, h: est.outH }))}</span>
                            <div class="vid-preflight-resize-row">${btns}</div>
                        </div>
                    `;
                    resSuggestEl.hidden = false;
                    resSuggestEl.querySelectorAll('[data-vid-resize-w]').forEach((btn) => {
                        btn.addEventListener('click', () => {
                            const rw = btn.getAttribute('data-vid-resize-w');
                            const rh = btn.getAttribute('data-vid-resize-h');
                            if (rw && rh) {
                                widthInput.value = rw;
                                heightInput.value = rh;
                                syncPresetSelectionFromInputs();
                                validate();
                            }
                        });
                    });
                } else {
                    resSuggestEl.innerHTML = '';
                    resSuggestEl.hidden = true;
                }
            }

            if (needsSpaceOverride && !hardBlock) {
                ignoreSpaceRow.hidden = false;
            } else {
                ignoreSpaceRow.hidden = true;
                ignoreSpaceChk.checked = false;
            }

            return {
                hardBlock,
                needsSpaceOverride
            };
        };

        const validate = () => {
            const destLoc = getDest();
            if (destLoc) {
                refreshPreflightDiskSpace(destLoc);
            }
            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }

            const isPng = fmtSel.value === 'pngSequence';
            let targetMaxBytes = 0;
            if (!isPng && getRateMode() === 'targetSize') {
                const val = Number(targetSizeInput.value);
                const mult = targetSizeUnit.value === 'KB' ? 1024 : (1024 * 1024);
                targetMaxBytes = Number.isFinite(val) ? Math.round(val * mult) : 0;
                if (!Number.isFinite(val) || val <= 0 || targetMaxBytes < 65536) {
                    errEl.textContent = t('dlg_vid_err_target_size');
                    btnOk.disabled = true;
                    return false;
                }
            }

            const fps = parseOptionalNumber(fpsInput);
            if (!fps.empty && (!Number.isFinite(fps.value) || fps.value < 1 || fps.value > 120)) {
                errEl.textContent = t('dlg_vid_err_fps');
                btnOk.disabled = true;
                return false;
            }

            const w = parseOptionalNumber(widthInput);
            const h = parseOptionalNumber(heightInput);
            if (
                (!w.empty && (!Number.isFinite(w.value) || w.value < 16 || w.value > 3840)) ||
                (!h.empty && (!Number.isFinite(h.value) || h.value < 16 || h.value > 2160))
            ) {
                errEl.textContent = t('dlg_vid_err_dims');
                btnOk.disabled = true;
                return false;
            }

            const preRes = updatePreflightEstimate(destLoc, {
                fpsVal: fps.empty ? null : Number(fps.value),
                widthVal: w.empty ? null : Math.round(Number(w.value)),
                heightVal: h.empty ? null : Math.round(Number(h.value)),
                targetMaxBytes
            });
            updateRatioBadges(
                w.empty ? null : Math.round(Number(w.value)),
                h.empty ? null : Math.round(Number(h.value))
            );

            if (preRes.hardBlock) {
                errEl.textContent = '';
                btnOk.disabled = true;
                return false;
            }
            if (preRes.needsSpaceOverride && !ignoreSpaceChk.checked) {
                errEl.textContent = '';
                btnOk.disabled = true;
                return false;
            }

            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        getDest = _dlgBindDestPicker(dialog, 'dlgVid', safeDefaultDest, safePartnerDest, validate);

        fmtSel.addEventListener('change', () => {
            saveDialogPref('videoConvert', { outputFormat: fmtSel.value });
            syncVisibility();
            rebuildResPresets();
            validate();
        });

        resPresetSel.addEventListener('change', () => {
            const val = resPresetSel.value;
            if (val === 'orig') {
                widthInput.value = '';
                heightInput.value = '';
            } else if (val !== 'custom') {
                const found = currentResPresets.find((p) => p.value === val);
                if (found) {
                    widthInput.value = String(found.w);
                    heightInput.value = String(found.h);
                }
            }
            validate();
        });

        if (lockAspectBtn) {
            lockAspectBtn.addEventListener('click', () => {
                if (srcW <= 0 || srcH <= 0) return;
                aspectLocked = !aspectLocked;
                lockAspectBtn.classList.toggle('active', aspectLocked);
                lockAspectBtn.setAttribute('aria-pressed', aspectLocked ? 'true' : 'false');
                lockAspectBtn.innerHTML = renderLockIcon(aspectLocked);
                if (aspectLocked) {
                    const wNum = Number(widthInput.value);
                    const hNum = Number(heightInput.value);
                    if (Number.isFinite(wNum) && wNum >= 16) {
                        const { outH } = _vdlgAlignDims(wNum, Math.max(16, Math.round((wNum * srcH) / srcW)), fmtSel.value);
                        heightInput.value = String(outH);
                        syncPresetSelectionFromInputs();
                        validate();
                    } else if (Number.isFinite(hNum) && hNum >= 16) {
                        const { outW } = _vdlgAlignDims(Math.max(16, Math.round((hNum * srcW) / srcH)), hNum, fmtSel.value);
                        widthInput.value = String(outW);
                        syncPresetSelectionFromInputs();
                        validate();
                    }
                }
            });
        }

        widthInput.addEventListener('input', () => {
            if (aspectLocked && srcW > 0 && srcH > 0) {
                const raw = String(widthInput.value || '').trim();
                if (!raw) {
                    heightInput.value = '';
                } else {
                    const wNum = Number(raw);
                    if (Number.isFinite(wNum) && wNum >= 16 && wNum <= 3840) {
                        const { outH } = _vdlgAlignDims(wNum, Math.max(16, Math.round((wNum * srcH) / srcW)), fmtSel.value);
                        heightInput.value = String(outH);
                    }
                }
            }
            syncPresetSelectionFromInputs();
            validate();
        });

        heightInput.addEventListener('input', () => {
            if (aspectLocked && srcW > 0 && srcH > 0) {
                const raw = String(heightInput.value || '').trim();
                if (!raw) {
                    widthInput.value = '';
                } else {
                    const hNum = Number(raw);
                    if (Number.isFinite(hNum) && hNum >= 16 && hNum <= 2160) {
                        const { outW } = _vdlgAlignDims(Math.max(16, Math.round((hNum * srcW) / srcH)), hNum, fmtSel.value);
                        widthInput.value = String(outW);
                    }
                }
            }
            syncPresetSelectionFromInputs();
            validate();
        });

        rateRadios.forEach((radio) => {
            radio.addEventListener('change', () => {
                syncVisibility();
                validate();
            });
        });

        presetBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                const q = Number(btn.getAttribute('data-vid-preset'));
                if (Number.isFinite(q)) {
                    qualitySlider.value = String(q);
                    syncQualityUi();
                    validate();
                }
            });
        });

        qualitySlider.addEventListener('input', () => {
            syncQualityUi();
            validate();
        });
        volSlider.addEventListener('input', syncVolumeUi);

        stripChk.addEventListener('change', () => {
            syncVisibility();
            validate();
        });

        vqaAudioChk.addEventListener('change', validate);
        if (trackSel) trackSel.addEventListener('change', validate);
        ignoreSpaceChk.addEventListener('change', validate);

        [targetSizeInput, targetSizeUnit, fpsInput].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });
        [widthInput, heightInput].forEach((el) => {
            el.addEventListener('change', () => {
                syncPresetSelectionFromInputs();
                validate();
            });
        });

        const submit = () => {
            if (!validate()) return;
            const outputFormat = fmtSel.value;
            saveDialogPref('videoConvert', { outputFormat });
            const mode = getRateMode();
            let rateControl;
            if (outputFormat !== 'pngSequence' && mode === 'targetSize') {
                const val = Number(targetSizeInput.value);
                const mult = targetSizeUnit.value === 'KB' ? 1024 : (1024 * 1024);
                rateControl = {
                    mode: 'targetSize',
                    maxBytes: Math.max(65536, Math.round(val * mult))
                };
            } else {
                rateControl = {
                    mode: 'quality',
                    quality: Math.max(1, Math.min(100, Math.round(Number(qualitySlider.value) || defaultQuality)))
                };
            }

            const fps = parseOptionalNumber(fpsInput);
            const w = parseOptionalNumber(widthInput);
            const h = parseOptionalNumber(heightInput);

            finish({
                outputFormat,
                rateControl,
                targetFps: fps.empty ? null : Number(fps.value),
                targetWidth: w.empty ? null : Math.round(Number(w.value)),
                targetHeight: h.empty ? null : Math.round(Number(h.value)),
                audioTrackIndex: trackSel ? Math.max(0, Number(trackSel.value) || 0) : 0,
                audioVolumePercent: Math.max(0, Math.min(200, Math.round(Number(volSlider.value) || 0))),
                stripAudio: !!stripChk.checked,
                vqaAudioCompressed: !!vqaAudioChk.checked,
                destLocation: getDest(),
                overwrite: !!overwriteChk.checked
            });
        };

        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        syncQualityUi();
        syncVolumeUi();
        syncVisibility();
        rebuildResPresets();
        requestAnimationFrame(() => {
            fmtSel.focus();
            validate();
        });
    });
}
