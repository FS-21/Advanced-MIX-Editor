/**
 * Advanced MIX Editor — Pure Tauri v2 Desktop IPC Bridge
 * Wraps all Rust commands, events, native drag-drop, and AmeError normalization.
 */

import { t } from '../i18n/index.js';

export function isNativeApp() {
    return (
        typeof window !== 'undefined' &&
        typeof window.__TAURI__ !== 'undefined' &&
        typeof window.__TAURI__.core !== 'undefined' &&
        typeof window.__TAURI__.core.invoke === 'function'
    );
}

function _bridgeFormatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '0 Bytes';
    if (n < 1024) return `${Math.round(n)} Bytes`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let idx = 0;
    while (v >= 1024 && idx < units.length - 1) {
        v /= 1024;
        idx++;
    }
    return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function formatBridgeError(rawErr) {
    let parsed = rawErr;
    if (typeof rawErr === 'string') {
        const trimmed = rawErr.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
                parsed = JSON.parse(trimmed);
            } catch (_) {
                parsed = rawErr;
            }
        }
    }

    if (parsed && typeof parsed === 'object' && typeof parsed.code === 'string') {
        const code = parsed.code;
        const d = parsed.details;
        switch (code) {
            case 'io':
                return t('err_io', { details: d || t('err_unknown_detail') });
            case 'invalidPath':
                return t('err_invalid_path', { details: d || '' });
            case 'invalidName':
                return t('err_invalid_name', { details: d || '' });
            case 'notFound':
                return t('err_not_found', { details: d || '' });
            case 'alreadyExists':
                return t('err_already_exists', { details: d || '' });
            case 'hashCollision': {
                const name = (d && d.name) || '?';
                const idHex = (d && (d.idHex || d.id_hex)) || '?';
                const existing = (d && d.existing) || '?';
                return t('err_hash_collision', { name, idHex, existing });
            }
            case 'mixFormat':
                return t('err_mix_format', { details: d || '' });
            case 'mixLimitExceeded':
                return t('err_mix_limit_exceeded', { details: d || '' });
            case 'insufficientSpace': {
                const needed = d ? (d.neededBytes ?? d.needed_bytes ?? 0) : 0;
                const avail = d ? (d.availableBytes ?? d.available_bytes ?? 0) : 0;
                return t('err_insufficient_space', {
                    needed: _bridgeFormatBytes(needed),
                    available: _bridgeFormatBytes(avail)
                });
            }
            case 'staleGeneration':
                return t('err_stale_generation');
            case 'cutNotAllowedForMix':
                return t('err_cut_not_allowed_mix');
            case 'swapLocked': {
                const msg = (d && d.message) || t('err_swap_locked_default');
                return t('err_swap_locked', { message: msg });
            }
            case 'cancelled':
                return t('err_cancelled');
            case 'tooManyColors': {
                const unique = d ? (d.uniqueColors ?? d.unique_colors ?? '?') : '?';
                const max = d ? (d.maxColors ?? d.max_colors ?? 256) : 256;
                return t('err_too_many_colors', { unique, max });
            }
            case 'unsupportedFormat':
                return t('err_unsupported_format', { details: d || '' });
            case 'decodeError':
                return t('err_decode_error', { details: d || '' });
            default:
                return typeof d === 'string' && d ? `${code}: ${d}` : t('err_generic_code', { code });
        }
    }

    if (parsed instanceof Error) {
        return parsed.message || t('err_unexpected');
    }
    if (typeof parsed === 'string' && parsed.trim()) {
        return parsed.trim();
    }
    try {
        return JSON.stringify(parsed);
    } catch (_) {
        return t('err_unknown_backend');
    }
}

let _bridgeTextEncoder = null;

function _bridgeEncodeUtf8(str) {
    if (!_bridgeTextEncoder) {
        _bridgeTextEncoder = new TextEncoder();
    }
    return _bridgeTextEncoder.encode(String(str || ''));
}

async function _bridgeInvoke(cmd, args) {
    if (!isNativeApp()) {
        const err = new Error(t('err_native_unavailable', { cmd }));
        err.code = 'nativeUnavailable';
        throw err;
    }
    try {
        if (typeof args === 'undefined') {
            return await window.__TAURI__.core.invoke(cmd);
        }
        return await window.__TAURI__.core.invoke(cmd, args);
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

export async function invokeBinary(cmd, args) {
    const res = await _bridgeInvoke(cmd, args);
    if (res instanceof ArrayBuffer) return res;
    if (ArrayBuffer.isView(res)) {
        return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength);
    }
    if (Array.isArray(res)) {
        return new Uint8Array(res).buffer;
    }
    return new ArrayBuffer(0);
}

export const api = {
    get_initial_paths() {
        return _bridgeInvoke('get_initial_paths');
    },

    list_location({ location, verifyChecksum = false }) {
        return _bridgeInvoke('list_location', { location, verifyChecksum: !!verifyChecksum });
    },

    watch_location({ paneId, location }) {
        return _bridgeInvoke('watch_location', { paneId, location });
    },

    unwatch_location({ paneId }) {
        return _bridgeInvoke('unwatch_location', { paneId });
    },

    inspect_path({ path }) {
        return _bridgeInvoke('inspect_path', { path });
    },

    create_folder({ dirPath, name, sourcePaneId = null }) {
        return _bridgeInvoke('create_folder', { dirPath, name, sourcePaneId });
    },

    rename_disk_item({ path, newName, sourcePaneId = null }) {
        return _bridgeInvoke('rename_disk_item', { path, newName, sourcePaneId });
    },

    delete_disk_items({ paths, sourcePaneId = null }) {
        return _bridgeInvoke('delete_disk_items', { paths, sourcePaneId });
    },

    create_mix({ dirPath, fileName, game, encrypted, checksum, includeLmd, sourcePaneId = null }) {
        return _bridgeInvoke('create_mix', {
            dirPath,
            fileName,
            game,
            encrypted: !!encrypted,
            checksum: !!checksum,
            includeLmd: !!includeLmd,
            sourcePaneId
        });
    },

    update_mix_options({ location, expectedGeneration = null, game, encrypted, checksum, includeLmd, sourcePaneId = null }) {
        return _bridgeInvoke('update_mix_options', {
            location,
            expectedGeneration,
            game,
            encrypted: !!encrypted,
            checksum: !!checksum,
            includeLmd: !!includeLmd,
            sourcePaneId
        });
    },

    verify_mix_checksum({ location }) {
        return _bridgeInvoke('verify_mix_checksum', { location });
    },

    rename_mix_entry({ location, expectedGeneration = null, oldId, oldName = null, newName, sourcePaneId = null }) {
        return _bridgeInvoke('rename_mix_entry', {
            location,
            expectedGeneration,
            oldId,
            oldName,
            newName,
            sourcePaneId
        });
    },

    delete_mix_entries({ location, expectedGeneration = null, ids, sourcePaneId = null }) {
        return _bridgeInvoke('delete_mix_entries', {
            location,
            expectedGeneration,
            ids,
            sourcePaneId
        });
    },

    duplicate_mix_entries({ location, expectedGeneration = null, items, sourcePaneId = null }) {
        return _bridgeInvoke('duplicate_mix_entries', {
            location,
            expectedGeneration,
            items,
            sourcePaneId
        });
    },

    transfer_items({
        items,
        destination,
        isCut = false,
        expectedDestGeneration = null,
        conflictPolicy = 'ask',
        perItemResolutions = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('transfer_items', {
            items,
            destination,
            isCut: !!isCut,
            expectedDestGeneration,
            conflictPolicy,
            perItemResolutions,
            sourcePaneId
        });
    },

    retry_swap_pending({ pendingTempPath, targetPath, sourcePaneId = null }) {
        return _bridgeInvoke('retry_swap_pending', { pendingTempPath, targetPath, sourcePaneId });
    },

    save_pending_as_copy({ pendingTempPath, destPath }) {
        return _bridgeInvoke('save_pending_as_copy', { pendingTempPath, destPath });
    },

    cancel_pending_swap({ pendingTempPath }) {
        return _bridgeInvoke('cancel_pending_swap', { pendingTempPath });
    },

    start_search({ searchId, query, useRegex = false, includeNestedMix = true, scopes }) {
        return _bridgeInvoke('start_search', {
            searchId,
            query,
            useRegex: !!useRegex,
            includeNestedMix: !!includeNestedMix,
            scopes
        });
    },

    cancel_search({ searchId }) {
        return _bridgeInvoke('cancel_search', { searchId });
    },

    pick_folder({ defaultDir = null } = {}) {
        return _bridgeInvoke('pick_folder', { defaultDir });
    },

    pickFolder(opts = {}) {
        return this.pick_folder(opts);
    },

    pick_mix_files({ defaultDir = null, multiple = false } = {}) {
        return _bridgeInvoke('pick_mix_files', { defaultDir, multiple: !!multiple });
    },

    pickMixFiles(opts = {}) {
        return this.pick_mix_files(opts);
    },

    pick_save_mix({ defaultDir = null, defaultName = null } = {}) {
        return _bridgeInvoke('pick_save_mix', { defaultDir, defaultName });
    },

    pickSaveMix(opts = {}) {
        return this.pick_save_mix(opts);
    },

    open_in_os_explorer({ path }) {
        return _bridgeInvoke('open_in_os_explorer', { path });
    },

    openInOsExplorer(args) {
        return this.open_in_os_explorer(args);
    },

    write_os_file_clipboard({ items, isCut = false }) {
        return _bridgeInvoke('write_os_file_clipboard', { items, isCut: !!isCut });
    },

    read_os_file_clipboard() {
        return _bridgeInvoke('read_os_file_clipboard');
    },

    probe_os_file_clipboard() {
        return _bridgeInvoke('probe_os_file_clipboard');
    },

    clear_os_file_clipboard_if_seq({ expectedSeq = null } = {}) {
        return _bridgeInvoke('clear_os_file_clipboard_if_seq', { expectedSeq });
    },

    get_self_update_capability() {
        return _bridgeInvoke('get_self_update_capability');
    },

    start_self_update({ assetUrl, assetName, checksumsUrl, expectedSize = null }) {
        return _bridgeInvoke('start_self_update', {
            assetUrl,
            assetName,
            checksumsUrl,
            expectedSize
        });
    },

    cancel_self_update() {
        return _bridgeInvoke('cancel_self_update');
    },

    open_url({ url }) {
        return _bridgeInvoke('open_url', { url });
    },

    openUrl(urlOrObj) {
        const url = typeof urlOrObj === 'string'
            ? urlOrObj
            : (urlOrObj && typeof urlOrObj.url === 'string' ? urlOrObj.url : '');
        return this.open_url({ url });
    },

    force_exit_app() {
        return _bridgeInvoke('force_exit_app');
    },

    show_main_window() {
        return _bridgeInvoke('show_main_window');
    },

    showMainWindow() {
        return _bridgeInvoke('show_main_window');
    },

    register_file_associations() {
        return _bridgeInvoke('register_file_associations');
    },

    registerFileAssociations() {
        return this.register_file_associations();
    },

    unregister_file_associations() {
        return _bridgeInvoke('unregister_file_associations');
    },

    unregisterFileAssociations() {
        return this.unregister_file_associations();
    },

    check_file_associations() {
        return _bridgeInvoke('check_file_associations');
    },

    checkFileAssociations() {
        return this.check_file_associations();
    },

    loadAppConfig() {
        return _bridgeInvoke('load_app_config');
    },

    load_app_config() {
        return _bridgeInvoke('load_app_config');
    },

    saveAppConfig(config) {
        const payload = (config && typeof config === 'object' && config.config && !config.prefs)
            ? config
            : { config };
        return _bridgeInvoke('save_app_config', payload);
    },

    save_app_config(config) {
        const payload = (config && typeof config === 'object' && config.config && !config.prefs)
            ? config
            : { config };
        return _bridgeInvoke('save_app_config', payload);
    },

    detectInstalledGames() {
        return _bridgeInvoke('detect_installed_games');
    },

    detect_installed_games() {
        return _bridgeInvoke('detect_installed_games');
    },

    // Images, palettes, and MIX archive diagnostics / repair

    inspectImage({ target }) {
        return _bridgeInvoke('inspect_image', { target });
    },
    inspect_image(args) {
        return this.inspectImage(args);
    },

    previewImageRgba({ target, treatIndex0Transparent = false }) {
        return invokeBinary('preview_image_rgba', {
            target,
            treatIndex0Transparent: !!treatIndex0Transparent
        });
    },
    preview_image_rgba(args) {
        return this.previewImageRgba(args);
    },

    readPalette({ target }) {
        return _bridgeInvoke('read_palette', { target });
    },
    read_palette(args) {
        return this.readPalette(args);
    },

    discoverContextPalettes({
        location,
        profileDir = null,
        partnerLocation = null,
        forceRefresh = false
    }) {
        return _bridgeInvoke('discover_context_palettes', {
            location,
            profileDir,
            partnerLocation,
            forceRefresh: !!forceRefresh
        });
    },
    discover_context_palettes(args) {
        return this.discoverContextPalettes(args);
    },

    pickPaletteFile() {
        return _bridgeInvoke('pick_palette_file');
    },
    pick_palette_file() {
        return this.pickPaletteFile();
    },

    convertPalette({ source, targetFormat, dest, expectedDestGeneration = null, sourcePaneId = null }) {
        return _bridgeInvoke('convert_palette', {
            source,
            targetFormat,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    convert_palette(args) {
        return this.convertPalette(args);
    },

    saveEditedPalette({ colorsRgb8, targetFormat, dest, expectedDestGeneration = null, sourcePaneId = null }) {
        return _bridgeInvoke('save_edited_palette', {
            colorsRgb8,
            targetFormat,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_edited_palette(args) {
        return this.saveEditedPalette(args);
    },

    extractPaletteFromImage({
        source,
        targetFormat,
        treatIndex0Transparent = false,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('extract_palette_from_image', {
            source,
            targetFormat,
            treatIndex0Transparent: !!treatIndex0Transparent,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    extract_palette_from_image(args) {
        return this.extractPaletteFromImage(args);
    },

    previewImageWithPalette({
        imageTarget,
        paletteTarget,
        mode = 'exact3dNeighborhood',
        treatIndex0Transparent = false,
        protectRemapBand = false
    }) {
        return invokeBinary('preview_image_with_palette', {
            imageTarget,
            paletteTarget,
            mode,
            treatIndex0Transparent: !!treatIndex0Transparent,
            protectRemapBand: !!protectRemapBand
        });
    },
    preview_image_with_palette(args) {
        return this.previewImageWithPalette(args);
    },

    saveImageWithPalette({
        imageTarget,
        paletteTarget,
        mode = 'exact3dNeighborhood',
        outputFormat = 'png',
        treatIndex0Transparent = false,
        protectRemapBand = false,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('save_image_with_palette', {
            imageTarget,
            paletteTarget,
            mode,
            outputFormat,
            treatIndex0Transparent: !!treatIndex0Transparent,
            protectRemapBand: !!protectRemapBand,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_image_with_palette(args) {
        return this.saveImageWithPalette(args);
    },

    analyzeMixHealth(arg) {
        const location = (arg && arg.location) ? arg.location : arg;
        return _bridgeInvoke('analyze_mix_health', { location });
    },
    analyze_mix_health(arg) {
        return this.analyzeMixHealth(arg);
    },

    repairMixToCopy({ location, destPath, options }) {
        return _bridgeInvoke('repair_mix_to_copy', { location, destPath, options });
    },
    repair_mix_to_copy(args) {
        return this.repairMixToCopy(args);
    },

    // Audio codecs, playback, and .bag/.idx audio banks

    inspectAudio({ target }) {
        return _bridgeInvoke('inspect_audio', { target });
    },
    inspect_audio(args) {
        return this.inspectAudio(args);
    },

    decodeAudioWav({ target }) {
        return invokeBinary('decode_audio_wav', { target });
    },
    decode_audio_wav(args) {
        return this.decodeAudioWav(args);
    },

    convertAudio({
        target,
        outputFormat,
        channelMode = 'keep',
        targetSampleRate = null,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('convert_audio', {
            target,
            outputFormat,
            channelMode,
            targetSampleRate,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    convert_audio(args) {
        return this.convertAudio(args);
    },

    batchConvertAudio({
        targets,
        outputFormat,
        channelMode = 'keep',
        targetSampleRate = null,
        destLocation,
        overwrite = false,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('batch_convert_audio', {
            targets,
            outputFormat,
            channelMode,
            targetSampleRate,
            destLocation,
            overwrite: !!overwrite,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    batch_convert_audio(args) {
        return this.batchConvertAudio(args);
    },

    copyAudioClipToClipboard({ wavBase64, suggestedName = null }) {
        return _bridgeInvoke('copy_audio_clip_to_clipboard', {
            wavBase64,
            suggestedName
        });
    },
    copy_audio_clip_to_clipboard(args) {
        return this.copyAudioClipToClipboard(args);
    },

    readAudioClipFromClipboard() {
        return invokeBinary('read_audio_clip_from_clipboard');
    },
    read_audio_clip_from_clipboard() {
        return this.readAudioClipFromClipboard();
    },

    saveEditedAudioWav({
        wavBase64,
        outputFormat,
        channelMode = 'keep',
        sampleRate = null,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('save_edited_audio_wav', {
            wavBase64,
            outputFormat,
            channelMode,
            sampleRate,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_edited_audio_wav(args) {
        return this.saveEditedAudioWav(args);
    },

    inspectBagSummary({ parent, fileName }) {
        return _bridgeInvoke('inspect_bag_summary', { parent, fileName });
    },
    inspect_bag_summary(args) {
        return this.inspectBagSummary(args);
    },

    createBag({ parent, baseName, sourcePaneId = null }) {
        return _bridgeInvoke('create_bag', { parent, baseName, sourcePaneId });
    },
    create_bag(args) {
        return this.createBag(args);
    },

    renameBagEntry({ location, entryName, newName, expectedGeneration = null, sourcePaneId = null }) {
        return _bridgeInvoke('rename_bag_entry', {
            location,
            entryName,
            newName,
            expectedGeneration,
            sourcePaneId
        });
    },
    rename_bag_entry(args) {
        return this.renameBagEntry(args);
    },

    deleteBagEntries({ location, entryNames, expectedGeneration = null, sourcePaneId = null }) {
        return _bridgeInvoke('delete_bag_entries', {
            location,
            entryNames,
            expectedGeneration,
            sourcePaneId
        });
    },
    delete_bag_entries(args) {
        return this.deleteBagEntries(args);
    },

    compactBag({ location, expectedGeneration = null, sourcePaneId = null }) {
        return _bridgeInvoke('compact_bag', { location, expectedGeneration, sourcePaneId });
    },
    compact_bag(args) {
        return this.compactBag(args);
    },

    // Text / INI, hex dump, and CSF string table inspection

    statMediaTarget({ target }) {
        return _bridgeInvoke('stat_media_target', { target });
    },
    stat_media_target(args) {
        return this.statMediaTarget(args);
    },

    readTextPreview({ target, maxBytes = null }) {
        return _bridgeInvoke('read_text_preview', { target, maxBytes });
    },
    read_text_preview(args) {
        return this.readTextPreview(args);
    },

    saveTextFile({
        text,
        encoding = 'UTF-8',
        lineEnding = 'KEEP',
        destLocation,
        fileName,
        conflictPolicy = null,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('save_text_file', {
            text,
            encoding,
            lineEnding,
            destLocation,
            fileName,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_text_file(args) {
        return this.saveTextFile(args);
    },

    readHexChunk({ target, offset = 0, length = 4096 }) {
        return _bridgeInvoke('read_hex_chunk', { target, offset, length });
    },
    read_hex_chunk(args) {
        return this.readHexChunk(args);
    },

    parseCsf({ target }) {
        return _bridgeInvoke('parse_csf', { target });
    },
    parse_csf(args) {
        return this.parseCsf(args);
    },

    parseLmd({ target, gameOverride = null }) {
        return _bridgeInvoke('parse_lmd', { target, gameOverride });
    },
    parse_lmd(args) {
        return this.parseLmd(args);
    },

    parseGmd({ target }) {
        return _bridgeInvoke('parse_gmd', { target });
    },
    parse_gmd(args) {
        return this.parseGmd(args);
    },

    parseGmc({ target }) {
        return _bridgeInvoke('parse_gmc', { target });
    },
    parse_gmc(args) {
        return this.parseGmc(args);
    },

    // Video playback sessions and asynchronous batch conversion

    inspectVideo({ target }) {
        return _bridgeInvoke('inspect_video', { target });
    },
    inspect_video(args) {
        return this.inspectVideo(args);
    },

    openVideoSession({ target, includeSubtitles = true }) {
        return _bridgeInvoke('open_video_session', { target, includeSubtitles: includeSubtitles !== false });
    },
    open_video_session(args) {
        return this.openVideoSession(args);
    },

    closeVideoSession({ sessionId }) {
        return _bridgeInvoke('close_video_session', { sessionId });
    },
    close_video_session(args) {
        return this.closeVideoSession(args);
    },

    loadVideoSubtitlesFromTarget({ subtitleTarget, movieName, overrideMovieKey = null }) {
        return _bridgeInvoke('load_video_subtitles_from_target', {
            subtitleTarget,
            movieName,
            overrideMovieKey: overrideMovieKey || null
        });
    },
    load_video_subtitles_from_target(args) {
        return this.loadVideoSubtitlesFromTarget(args);
    },

    pickVideoSubtitleFile({ defaultDir = null } = {}) {
        return _bridgeInvoke('pick_video_subtitle_file', { defaultDir });
    },
    pick_video_subtitle_file(args) {
        return this.pickVideoSubtitleFile(args);
    },

    decodeVideoFrame({ sessionId, frameIndex }) {
        return invokeBinary('decode_video_frame', { sessionId, frameIndex });
    },
    decode_video_frame(args) {
        return this.decodeVideoFrame(args);
    },

    decodeVideoAudioWav({ sessionId, trackIndex = 0 }) {
        return invokeBinary('decode_video_audio_wav', { sessionId, trackIndex });
    },
    decode_video_audio_wav(args) {
        return this.decodeVideoAudioWav(args);
    },

    saveVideoFramePng({ sessionId, frameIndex, dest, expectedDestGeneration = null, sourcePaneId = null }) {
        return _bridgeInvoke('save_video_frame_png', {
            sessionId,
            frameIndex,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_video_frame_png(args) {
        return this.saveVideoFramePng(args);
    },

    startVideoConvertJob({
        targets,
        options,
        destLocation,
        overwrite = false,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('start_video_convert_job', {
            targets,
            options,
            destLocation,
            overwrite: !!overwrite,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    start_video_convert_job(args) {
        return this.startVideoConvertJob(args);
    },

    createVideoStagingDir() {
        return _bridgeInvoke('create_video_staging_dir');
    },
    create_video_staging_dir() {
        return this.createVideoStagingDir();
    },

    stageVideoFrame({ stagingDir, frameIndex, width, height, rgbaBytes }) {
        const bytes = ArrayBuffer.isView(rgbaBytes)
            ? Array.from(new Uint8Array(rgbaBytes.buffer, rgbaBytes.byteOffset, rgbaBytes.byteLength))
            : (rgbaBytes instanceof ArrayBuffer ? Array.from(new Uint8Array(rgbaBytes)) : rgbaBytes);
        return _bridgeInvoke('stage_video_frame', {
            stagingDir,
            frameIndex,
            width,
            height,
            rgbaBytes: bytes
        });
    },
    stage_video_frame(args) {
        return this.stageVideoFrame(args);
    },

    stageVideoFramesRaw({ stagingDir, startFrameIndex, frameCount, width, height, rgbaBytes }) {
        let rawView;
        if (rgbaBytes instanceof Uint8Array) {
            rawView = rgbaBytes;
        } else if (ArrayBuffer.isView(rgbaBytes)) {
            rawView = new Uint8Array(rgbaBytes.buffer, rgbaBytes.byteOffset, rgbaBytes.byteLength);
        } else if (rgbaBytes instanceof ArrayBuffer) {
            rawView = new Uint8Array(rgbaBytes);
        } else if (Array.isArray(rgbaBytes)) {
            rawView = new Uint8Array(rgbaBytes);
        } else {
            rawView = new Uint8Array(0);
        }

        const dirBytes = _bridgeEncodeUtf8(stagingDir);
        const packet = new Uint8Array(24 + dirBytes.length + rawView.byteLength);
        const dv = new DataView(packet.buffer);
        packet[0] = 0x41;
        packet[1] = 0x4D;
        packet[2] = 0x56;
        packet[3] = 0x46;
        dv.setUint32(4, dirBytes.length >>> 0, true);
        dv.setUint32(8, Number(startFrameIndex) >>> 0, true);
        dv.setUint32(12, Number(frameCount) >>> 0, true);
        dv.setUint32(16, Number(width) >>> 0, true);
        dv.setUint32(20, Number(height) >>> 0, true);
        packet.set(dirBytes, 24);
        packet.set(rawView, 24 + dirBytes.length);

        return _bridgeInvoke('stage_video_frames_raw', packet);
    },
    stage_video_frames_raw(args) {
        return this.stageVideoFramesRaw(args);
    },

    startStagedVideoConvertJob({
        stagingDir,
        jobName,
        width,
        height,
        fps,
        frameCount,
        audioWavBytes = null,
        options,
        destLocation,
        overwrite = false,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        const audioBytes = audioWavBytes === null || audioWavBytes === undefined
            ? null
            : (ArrayBuffer.isView(audioWavBytes)
                ? Array.from(new Uint8Array(audioWavBytes.buffer, audioWavBytes.byteOffset, audioWavBytes.byteLength))
                : (audioWavBytes instanceof ArrayBuffer ? Array.from(new Uint8Array(audioWavBytes)) : audioWavBytes));
        return _bridgeInvoke('start_staged_video_convert_job', {
            stagingDir,
            jobName,
            width,
            height,
            fps,
            frameCount,
            audioWavBytes: audioBytes,
            options,
            destLocation,
            overwrite: !!overwrite,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    start_staged_video_convert_job(args) {
        return this.startStagedVideoConvertJob(args);
    },

    startStreamingVideoConvertJob({
        jobName,
        width,
        height,
        fps,
        frameCount,
        audioWavBytes = null,
        options,
        destLocation,
        overwrite = false,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        const audioBytes = audioWavBytes === null || audioWavBytes === undefined
            ? null
            : (ArrayBuffer.isView(audioWavBytes)
                ? Array.from(new Uint8Array(audioWavBytes.buffer, audioWavBytes.byteOffset, audioWavBytes.byteLength))
                : (audioWavBytes instanceof ArrayBuffer ? Array.from(new Uint8Array(audioWavBytes)) : audioWavBytes));
        return _bridgeInvoke('start_streaming_video_convert_job', {
            jobName,
            width,
            height,
            fps,
            frameCount,
            audioWavBytes: audioBytes,
            options,
            destLocation,
            overwrite: !!overwrite,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    start_streaming_video_convert_job(args) {
        return this.startStreamingVideoConvertJob(args);
    },

    pushStreamingVideoFrames({ jobId, startFrameIndex, frameCount, width, height, rgbaBytes }) {
        let rawView;
        if (rgbaBytes instanceof Uint8Array) {
            rawView = rgbaBytes;
        } else if (ArrayBuffer.isView(rgbaBytes)) {
            rawView = new Uint8Array(rgbaBytes.buffer, rgbaBytes.byteOffset, rgbaBytes.byteLength);
        } else if (rgbaBytes instanceof ArrayBuffer) {
            rawView = new Uint8Array(rgbaBytes);
        } else if (Array.isArray(rgbaBytes)) {
            rawView = new Uint8Array(rgbaBytes);
        } else {
            rawView = new Uint8Array(0);
        }

        const idBytes = _bridgeEncodeUtf8(jobId);
        const packet = new Uint8Array(24 + idBytes.length + rawView.byteLength);
        const dv = new DataView(packet.buffer);
        packet[0] = 0x41;
        packet[1] = 0x4D;
        packet[2] = 0x56;
        packet[3] = 0x53;
        dv.setUint32(4, idBytes.length >>> 0, true);
        dv.setUint32(8, Number(startFrameIndex) >>> 0, true);
        dv.setUint32(12, Number(frameCount) >>> 0, true);
        dv.setUint32(16, Number(width) >>> 0, true);
        dv.setUint32(20, Number(height) >>> 0, true);
        packet.set(idBytes, 24);
        packet.set(rawView, 24 + idBytes.length);

        return _bridgeInvoke('push_streaming_video_frames', packet);
    },
    push_streaming_video_frames(args) {
        return this.pushStreamingVideoFrames(args);
    },

    finishStreamingVideoInput({ jobId, aborted = false }) {
        return _bridgeInvoke('finish_streaming_video_input', { jobId, aborted: !!aborted });
    },
    finish_streaming_video_input(args) {
        return this.finishStreamingVideoInput(args);
    },

    openVideoDemuxSession({ target }) {
        return _bridgeInvoke('open_video_demux_session', { target });
    },
    open_video_demux_session(args) {
        return this.openVideoDemuxSession(args);
    },

    readVideoDemuxPackets({ demuxId, maxPackets = 64, maxBytes = 4 * 1024 * 1024 }) {
        return invokeBinary('read_video_demux_packets', {
            demuxId,
            maxPackets,
            maxBytes
        });
    },
    read_video_demux_packets(args) {
        return this.readVideoDemuxPackets(args);
    },

    closeVideoDemuxSession({ demuxId }) {
        return _bridgeInvoke('close_video_demux_session', { demuxId });
    },
    close_video_demux_session(args) {
        return this.closeVideoDemuxSession(args);
    },

    getVideoConvertPreflightInfo({ destLocation, sourceTargets = [] }) {
        return _bridgeInvoke('get_video_convert_preflight_info', {
            destLocation,
            sourceTargets: Array.isArray(sourceTargets) ? sourceTargets : []
        });
    },
    get_video_convert_preflight_info(args) {
        return this.getVideoConvertPreflightInfo(args);
    },

    cancelVideoJob({ jobId }) {
        return _bridgeInvoke('cancel_video_job', { jobId });
    },
    cancel_video_job(args) {
        return this.cancelVideoJob(args);
    },

    // SHP sprites, clipboard, export, conversion, and frame editor

    openShpSession({ target, gameHint = null }) {
        return _bridgeInvoke('open_shp_session', { target, gameHint });
    },
    open_shp_session(args) {
        return this.openShpSession(args);
    },

    closeShpSession({ sessionId }) {
        return _bridgeInvoke('close_shp_session', { sessionId });
    },
    close_shp_session(args) {
        return this.closeShpSession(args);
    },

    renderShpFrame({
        sessionId,
        frameIndex,
        paletteColorsRgb8,
        transparentZero = true,
        remapRgb = null,
        shadowMode = 'normal',
        bgRgba = [0, 0, 0, 0]
    }) {
        return invokeBinary('render_shp_frame', {
            sessionId,
            frameIndex,
            paletteColorsRgb8,
            transparentZero: !!transparentZero,
            remapRgb,
            shadowMode,
            bgRgba
        });
    },
    render_shp_frame(args) {
        return this.renderShpFrame(args);
    },

    getShpFrameIndices({ sessionId, frameIndex }) {
        return invokeBinary('get_shp_frame_indices', { sessionId, frameIndex });
    },
    get_shp_frame_indices(args) {
        return this.getShpFrameIndices(args);
    },

    renderShpThumbnails({
        sessionId,
        startIndex = 0,
        count = 64,
        thumbSize = 48,
        paletteColorsRgb8,
        transparentZero = true,
        remapRgb = null,
        shadowMode = 'normal'
    }) {
        return invokeBinary('render_shp_thumbnails', {
            sessionId,
            startIndex,
            count,
            thumbSize,
            paletteColorsRgb8,
            transparentZero: !!transparentZero,
            remapRgb,
            shadowMode
        });
    },
    render_shp_thumbnails(args) {
        return this.renderShpThumbnails(args);
    },

    shpClipboardCopy({
        sessionId,
        frameIndices,
        includePairedShadows = false,
        sourcePaletteRgb8,
        sourceName
    }) {
        return _bridgeInvoke('shp_clipboard_copy', {
            sessionId,
            frameIndices,
            includePairedShadows: !!includePairedShadows,
            sourcePaletteRgb8,
            sourceName
        });
    },
    shp_clipboard_copy(args) {
        return this.shpClipboardCopy(args);
    },

    shpClipboardInfo() {
        return _bridgeInvoke('shp_clipboard_info');
    },
    shp_clipboard_info() {
        return this.shpClipboardInfo();
    },

    shpClipboardClear() {
        return _bridgeInvoke('shp_clipboard_clear');
    },
    shp_clipboard_clear() {
        return this.shpClipboardClear();
    },

    shpClipboardPaste({
        sessionId,
        insertAt,
        mode = 'insertAfter',
        fitMode = 'center',
        resizeAlg = 'nearest',
        paletteMode = 'directIndex',
        targetPaletteRgb8,
        protectRemapBand = true,
        pastePairedShadows = false
    }) {
        return _bridgeInvoke('shp_clipboard_paste', {
            sessionId,
            insertAt,
            mode,
            fitMode,
            resizeAlg,
            paletteMode,
            targetPaletteRgb8,
            protectRemapBand: !!protectRemapBand,
            pastePairedShadows: !!pastePairedShadows
        });
    },
    shp_clipboard_paste(args) {
        return this.shpClipboardPaste(args);
    },

    exportShpFrames({
        sessionId,
        frameIndices,
        format = 'png',
        destLocation,
        baseName,
        separator = ' ',
        indexed = true,
        paletteColorsRgb8,
        transparentZero = true,
        remapRgb = null,
        shadowMode = 'normal',
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_shp_frames', {
            sessionId,
            frameIndices,
            format,
            destLocation,
            baseName,
            separator,
            indexed: !!indexed,
            paletteColorsRgb8,
            transparentZero: !!transparentZero,
            remapRgb,
            shadowMode,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_shp_frames(args) {
        return this.exportShpFrames(args);
    },

    exportShpSpriteSheet({
        sessionId,
        frameIndices,
        format = 'png',
        destLocation,
        fileName,
        layout = 'grid',
        columns = 8,
        padding = 0,
        indexed = false,
        paletteColorsRgb8,
        transparentZero = true,
        bgRgba = [0, 0, 0, 0],
        remapRgb = null,
        shadowMode = 'normal',
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_shp_sprite_sheet', {
            sessionId,
            frameIndices,
            format,
            destLocation,
            fileName,
            layout,
            columns,
            padding,
            indexed: !!indexed,
            paletteColorsRgb8,
            transparentZero: !!transparentZero,
            bgRgba,
            remapRgb,
            shadowMode,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_shp_sprite_sheet(args) {
        return this.exportShpSpriteSheet(args);
    },

    exportShpGif({
        sessionId,
        frameIndices,
        destLocation,
        fileName,
        fps = 15,
        loopCount = 0,
        paletteColorsRgb8,
        remapRgb = null,
        shadowMode = 'normal',
        transparentBg = true,
        bgRgb = [0, 0, 0],
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_shp_gif', {
            sessionId,
            frameIndices,
            destLocation,
            fileName,
            fps,
            loopCount,
            paletteColorsRgb8,
            remapRgb,
            shadowMode,
            transparentBg: !!transparentBg,
            bgRgb,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_shp_gif(args) {
        return this.exportShpGif(args);
    },

    detectImageSequence({ location, anchorName }) {
        return _bridgeInvoke('detect_image_sequence', { location, anchorName });
    },
    detect_image_sequence(args) {
        return this.detectImageSequence(args);
    },

    createShpFromImages({
        sources,
        spriteSheet = null,
        outputFormat = 'ts',
        useCompression = true,
        autoTrim = true,
        autoRadar = true,
        paletteColorsRgb8,
        applyMode = 'perceptualRedmean',
        fitMode = 'center',
        resizeAlg = 'nearest',
        targetWidth = null,
        targetHeight = null,
        alphaThreshold = 128,
        colorKey = { kind: 'none' },
        colorKeyTolerance = 8,
        protectRemapBand = true,
        appendEmptyShadows = false,
        destLocation,
        fileName,
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('create_shp_from_images', {
            sources,
            spriteSheet,
            outputFormat,
            useCompression: !!useCompression,
            autoTrim: !!autoTrim,
            autoRadar: !!autoRadar,
            paletteColorsRgb8,
            applyMode,
            fitMode,
            resizeAlg,
            targetWidth,
            targetHeight,
            alphaThreshold,
            colorKey,
            colorKeyTolerance,
            protectRemapBand: !!protectRemapBand,
            appendEmptyShadows: !!appendEmptyShadows,
            destLocation,
            fileName,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    create_shp_from_images(args) {
        return this.createShpFromImages(args);
    },

    batchConvertShp({
        targets,
        outputFormat = 'ts',
        useCompression = true,
        autoTrim = true,
        autoRadar = true,
        sourcePaletteRgb8 = null,
        targetPaletteRgb8 = null,
        applyMode = 'directIndex',
        protectRemapBand = true,
        destLocation,
        suffix = '',
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('batch_convert_shp', {
            targets,
            outputFormat,
            useCompression: !!useCompression,
            autoTrim: !!autoTrim,
            autoRadar: !!autoRadar,
            sourcePaletteRgb8,
            targetPaletteRgb8,
            applyMode,
            protectRemapBand: !!protectRemapBand,
            destLocation,
            suffix,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    batch_convert_shp(args) {
        return this.batchConvertShp(args);
    },

    shpEditFrames({ sessionId, op, paletteColorsRgb8 = null }) {
        return _bridgeInvoke('shp_edit_frames', { sessionId, op, paletteColorsRgb8 });
    },
    shp_edit_frames(args) {
        return this.shpEditFrames(args);
    },

    shpInsertExternalImages({
        sessionId,
        sources,
        insertAt,
        replace = false,
        expandGif = true,
        paletteColorsRgb8,
        applyMode = 'perceptualRedmean',
        fitMode = 'center',
        resizeAlg = 'nearest',
        alphaThreshold = 128,
        colorKey = { kind: 'none' },
        colorKeyTolerance = 8,
        protectRemapBand = true
    }) {
        return _bridgeInvoke('shp_insert_external_images', {
            sessionId,
            sources,
            insertAt,
            replace: !!replace,
            expandGif: !!expandGif,
            paletteColorsRgb8,
            applyMode,
            fitMode,
            resizeAlg,
            alphaThreshold,
            colorKey,
            colorKeyTolerance,
            protectRemapBand: !!protectRemapBand
        });
    },
    shp_insert_external_images(args) {
        return this.shpInsertExternalImages(args);
    },

    shpSaveSession({
        sessionId,
        destLocation,
        fileName,
        outputFormat = null,
        useCompression = true,
        autoTrim = true,
        autoRadar = true,
        paletteColorsRgb8 = null,
        conflictPolicy = 'overwrite',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('shp_save_session', {
            sessionId,
            destLocation,
            fileName,
            outputFormat,
            useCompression: !!useCompression,
            autoTrim: !!autoTrim,
            autoRadar: !!autoRadar,
            paletteColorsRgb8,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    shp_save_session(args) {
        return this.shpSaveSession(args);
    },

    shpPickExternalImages() {
        return _bridgeInvoke('shp_pick_external_images');
    },
    shp_pick_external_images() {
        return this.shpPickExternalImages();
    },

    shpSessionUndo({ sessionId }) {
        return _bridgeInvoke('shp_session_undo', { sessionId });
    },
    shp_session_undo(args) {
        return this.shpSessionUndo(args);
    },

    shpSessionRedo({ sessionId }) {
        return _bridgeInvoke('shp_session_redo', { sessionId });
    },
    shp_session_redo(args) {
        return this.shpSessionRedo(args);
    },

    // VXL, HVA, and VPL 3D viewer, inspector, exporter, and editor

    inspectVxlAssembly({
        target,
        location,
        partnerLocation = null,
        profileDir = null,
        includeParentBody = false,
        aoMode = 'contact',
        aoQuality = 'low'
    }) {
        return _bridgeInvoke('inspect_vxl_assembly', {
            target,
            location,
            partnerLocation,
            profileDir,
            includeParentBody: !!includeParentBody,
            aoMode,
            aoQuality
        });
    },
    inspect_vxl_assembly(args) {
        return this.inspectVxlAssembly(args);
    },

    closeVxlSession({ sessionId }) {
        return _bridgeInvoke('close_vxl_session', { sessionId });
    },
    close_vxl_session(args) {
        return this.closeVxlSession(args);
    },

    getVxlPartMesh({ sessionId, partIndex, aoMode = 'contact', aoQuality = 'low' }) {
        return invokeBinary('get_vxl_part_mesh', {
            sessionId,
            partIndex,
            aoMode,
            aoQuality
        });
    },
    get_vxl_part_mesh(args) {
        return this.getVxlPartMesh(args);
    },

    getVxlNormalTables() {
        return _bridgeInvoke('get_vxl_normal_tables');
    },
    get_vxl_normal_tables() {
        return this.getVxlNormalTables();
    },

    readVplBinary({ target }) {
        return invokeBinary('read_vpl_binary', { target });
    },
    read_vpl_binary(args) {
        return this.readVplBinary(args);
    },

    inspectHva({
        target,
        location,
        partnerLocation = null,
        profileDir = null,
        overrideVxlTarget = null
    }) {
        return _bridgeInvoke('inspect_hva', {
            target,
            location,
            partnerLocation,
            profileDir,
            overrideVxlTarget
        });
    },
    inspect_hva(args) {
        return this.inspectHva(args);
    },

    bindVxlHva({ sessionId, partIndex, hvaTarget = null }) {
        return _bridgeInvoke('bind_vxl_hva', {
            sessionId,
            partIndex,
            hvaTarget
        });
    },
    bind_vxl_hva(args) {
        return this.bindVxlHva(args);
    },

    pickVxlCompanionFile({ kind }) {
        return _bridgeInvoke('pick_vxl_companion_file', { kind });
    },
    pick_vxl_companion_file(args) {
        return this.pickVxlCompanionFile(args);
    },

    beginVxlCapture({ width, height, expectedFrames }) {
        return _bridgeInvoke('begin_vxl_capture', {
            width,
            height,
            expectedFrames
        });
    },
    begin_vxl_capture(args) {
        return this.beginVxlCapture(args);
    },

    pushVxlCaptureFrame({ captureId, frameIndex, rgbaBase64, shadowAlphaBase64 = null }) {
        return _bridgeInvoke('push_vxl_capture_frame', {
            captureId,
            frameIndex,
            rgbaBase64,
            shadowAlphaBase64
        });
    },
    push_vxl_capture_frame(args) {
        return this.pushVxlCaptureFrame(args);
    },

    finishVxlCapture({
        captureId,
        format,
        destLocation,
        fileName,
        separator = ' ',
        layout = 'grid',
        columns = 8,
        padding = 0,
        fps = 15,
        loopCount = 0,
        paletteColorsRgb8 = null,
        applyMode = 'perceptualRedmean',
        preserveZero = true,
        protectRemapBand = true,
        includeShadows = false,
        useCompression = true,
        autoTrim = true,
        autoRadar = true,
        transparentBg = true,
        bgRgb = [0, 0, 0],
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('finish_vxl_capture', {
            captureId,
            format,
            destLocation,
            fileName,
            separator,
            layout,
            columns,
            padding,
            fps,
            loopCount,
            paletteColorsRgb8,
            applyMode,
            preserveZero: !!preserveZero,
            protectRemapBand: !!protectRemapBand,
            includeShadows: !!includeShadows,
            useCompression: !!useCompression,
            autoTrim: !!autoTrim,
            autoRadar: !!autoRadar,
            transparentBg: !!transparentBg,
            bgRgb,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    finish_vxl_capture(args) {
        return this.finishVxlCapture(args);
    },

    cancelVxlCapture({ captureId }) {
        return _bridgeInvoke('cancel_vxl_capture', { captureId });
    },
    cancel_vxl_capture(args) {
        return this.cancelVxlCapture(args);
    },

    exportVxlGeometry({
        sessionId,
        format,
        frameIndex = 0,
        partIndices = null,
        paletteColorsRgb8 = null,
        palFormat = 'westwood6Bit',
        destLocation,
        fileName,
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_vxl_geometry', {
            sessionId,
            format,
            frameIndex,
            partIndices,
            paletteColorsRgb8,
            palFormat,
            destLocation,
            fileName,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_vxl_geometry(args) {
        return this.exportVxlGeometry(args);
    },

    exportHvaData({
        target,
        format,
        destLocation,
        fileName,
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_hva_data', {
            target,
            format,
            destLocation,
            fileName,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_hva_data(args) {
        return this.exportHvaData(args);
    },

    vxlClipboardCopy({ sessionId, partIndex = 0, sectionIndices, sourceName = null }) {
        return _bridgeInvoke('vxl_clipboard_copy', {
            sessionId,
            partIndex,
            sectionIndices,
            sourceName
        });
    },
    vxl_clipboard_copy(args) {
        return this.vxlClipboardCopy(args);
    },

    vxlClipboardInfo() {
        return _bridgeInvoke('vxl_clipboard_info');
    },
    vxl_clipboard_info() {
        return this.vxlClipboardInfo();
    },

    vxlClipboardClear() {
        return _bridgeInvoke('vxl_clipboard_clear');
    },
    vxl_clipboard_clear() {
        return this.vxlClipboardClear();
    },

    lookupVxlTurretOffset({ target, location, partnerLocation = null, profileDir = null, isTsHint = false }) {
        return _bridgeInvoke('lookup_vxl_turret_offset', {
            target,
            location,
            partnerLocation,
            profileDir,
            isTsHint
        });
    },
    lookup_vxl_turret_offset(args) {
        return this.lookupVxlTurretOffset(args);
    },

    editVxlFile({
        target,
        destLocation,
        fileName,
        op,
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null,
        hvaSyncTarget = null
    }) {
        return _bridgeInvoke('edit_vxl_file', {
            target,
            destLocation,
            fileName,
            op,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId,
            hvaSyncTarget
        });
    },
    edit_vxl_file(args) {
        return this.editVxlFile(args);
    },

    editHvaFile({
        target,
        destLocation,
        fileName,
        op,
        conflictPolicy = 'rename',
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('edit_hva_file', {
            target,
            destLocation,
            fileName,
            op,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    edit_hva_file(args) {
        return this.editHvaFile(args);
    },

    auditVxlBatch({ targets, location, partnerLocation = null, profileDir = null }) {
        return _bridgeInvoke('audit_vxl_batch', {
            targets,
            location,
            partnerLocation,
            profileDir
        });
    },
    audit_vxl_batch(args) {
        return this.auditVxlBatch(args);
    },

    // CSF string table creation, saving, diffing, and interchange

    saveCsfDocument({
        doc,
        destLocation,
        fileName,
        conflictPolicy = null,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('save_csf_document', {
            doc,
            destLocation,
            fileName,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_csf_document(args) {
        return this.saveCsfDocument(args);
    },

    createCsfFile({
        destLocation,
        fileName,
        version = null,
        languageId = null,
        seedImportPath = null,
        conflictPolicy = null,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('create_csf_file', {
            destLocation,
            fileName,
            version,
            languageId,
            seedImportPath,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    create_csf_file(args) {
        return this.createCsfFile(args);
    },

    csfPreviewImport({
        currentLabels,
        sourcePath = null,
        sourceTarget = null,
        formatOverride = null,
        contentMode = null
    }) {
        return _bridgeInvoke('csf_preview_import', {
            currentLabels,
            sourcePath,
            sourceTarget,
            formatOverride,
            contentMode
        });
    },
    csf_preview_import(args) {
        return this.csfPreviewImport(args);
    },

    csfExportFile({
        doc,
        format,
        destPath,
        csvDelimiter = null,
        selectedIndices = null
    }) {
        return _bridgeInvoke('csf_export_file', {
            doc,
            format,
            destPath,
            csvDelimiter,
            selectedIndices
        });
    },
    csf_export_file(args) {
        return this.csfExportFile(args);
    },

    csfDiffAgainst({ currentLabels, otherPath = null, otherTarget = null }) {
        return _bridgeInvoke('csf_diff_against', {
            currentLabels,
            otherPath,
            otherTarget
        });
    },
    csf_diff_against(args) {
        return this.csfDiffAgainst(args);
    },

    csfPickImportFile() {
        return _bridgeInvoke('csf_pick_import_file');
    },
    csf_pick_import_file() {
        return this.csfPickImportFile();
    },

    csfPickExportFile({ defaultName, format }) {
        return _bridgeInvoke('csf_pick_export_file', { defaultName, format });
    },
    csf_pick_export_file(args) {
        return this.csfPickExportFile(args);
    },

    // TMP terrain tile inspector sessions, composite rendering, pick buffer, editing, and export

    openTmpSession({ target, location = null, expectedGeneration = null }) {
        return _bridgeInvoke('open_tmp_session', {
            target,
            location,
            expectedGeneration
        });
    },
    open_tmp_session(args) {
        return this.openTmpSession(args);
    },

    closeTmpSession({ sessionId }) {
        return _bridgeInvoke('close_tmp_session', { sessionId });
    },
    close_tmp_session(args) {
        return this.closeTmpSession(args);
    },

    renderTmpComposite({
        sessionId,
        paletteTarget = null,
        mode = 'normal',
        options = {}
    }) {
        return invokeBinary('render_tmp_composite', {
            sessionId,
            paletteTarget,
            mode,
            options
        });
    },
    render_tmp_composite(args) {
        return this.renderTmpComposite(args);
    },

    getTmpPickBuffer({
        sessionId,
        showExtra = true,
        isolateTile = null,
        flatCells = false
    }) {
        return invokeBinary('get_tmp_pick_buffer', {
            sessionId,
            showExtra: !!showExtra,
            isolateTile,
            flatCells: !!flatCells
        });
    },
    get_tmp_pick_buffer(args) {
        return this.getTmpPickBuffer(args);
    },

    getTmpDepthAuditBuffer({
        sessionId,
        showExtra = true,
        isolateTile = null,
        flatCells = false
    }) {
        return invokeBinary('get_tmp_depth_audit_buffer', {
            sessionId,
            showExtra: !!showExtra,
            isolateTile,
            flatCells: !!flatCells
        });
    },
    get_tmp_depth_audit_buffer(args) {
        return this.getTmpDepthAuditBuffer(args);
    },

    renderTmpTileThumbs({
        sessionId,
        paletteTarget = null,
        slots = null
    }) {
        return invokeBinary('render_tmp_tile_thumbs', {
            sessionId,
            paletteTarget,
            slots
        });
    },
    render_tmp_tile_thumbs(args) {
        return this.renderTmpTileThumbs(args);
    },

    editTmpStructure({ sessionId, op }) {
        return _bridgeInvoke('edit_tmp_structure', {
            sessionId,
            op
        });
    },
    edit_tmp_structure(args) {
        return this.editTmpStructure(args);
    },

    updateTmpTileMeta({ sessionId, patch }) {
        return _bridgeInvoke('update_tmp_tile_meta', {
            sessionId,
            patch
        });
    },
    update_tmp_tile_meta(args) {
        return this.updateTmpTileMeta(args);
    },

    undoRedoTmpSession({ sessionId, action }) {
        return _bridgeInvoke('undo_redo_tmp_session', {
            sessionId,
            action
        });
    },
    undo_redo_tmp_session(args) {
        return this.undoRedoTmpSession(args);
    },

    saveTmpSession({
        sessionId,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('save_tmp_session', {
            sessionId,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_tmp_session(args) {
        return this.saveTmpSession(args);
    },

    exportTmpPng({
        sessionId,
        paletteTarget = null,
        mode = 'normal',
        options = {},
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_tmp_png', {
            sessionId,
            paletteTarget,
            mode,
            options,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_tmp_png(args) {
        return this.exportTmpPng(args);
    },

    exportTmpLayerPng({
        sessionId,
        paletteTarget = null,
        layer = 'image',
        scope = 'merged',
        slot = null,
        transparentBg = true,
        destPath = null
    }) {
        return _bridgeInvoke('export_tmp_layer_png', {
            sessionId,
            paletteTarget,
            layer,
            scope,
            slot,
            transparentBg,
            destPath
        });
    },
    export_tmp_layer_png(args) {
        return this.exportTmpLayerPng(args);
    },

    importTmpLayerImage({
        sessionId,
        paletteTarget = null,
        layer = 'image',
        scope = 'cell',
        slots = [],
        sourcePath = null,
        imageBase64 = null
    }) {
        return _bridgeInvoke('import_tmp_layer_image', {
            sessionId,
            paletteTarget,
            layer,
            scope,
            slots,
            sourcePath,
            imageBase64
        });
    },
    import_tmp_layer_image(args) {
        return this.importTmpLayerImage(args);
    },

    tmpTileClipboard({
        op,
        sessionId = null,
        slots = null,
        mode = null,
        paletteTarget = null
    }) {
        return _bridgeInvoke('tmp_tile_clipboard', {
            op,
            sessionId,
            slots,
            mode,
            paletteTarget
        });
    },
    tmp_tile_clipboard(args) {
        return this.tmpTileClipboard(args);
    },

    // Isometric map inspector sessions, VFS probing, preview rendering, injection, and export

    openMapSession({ target, location = null }) {
        return _bridgeInvoke('open_map_session', {
            target,
            location
        });
    },
    open_map_session(args) {
        return this.openMapSession(args);
    },

    closeMapSession({ sessionId }) {
        return _bridgeInvoke('close_map_session', { sessionId });
    },
    close_map_session(args) {
        return this.closeMapSession(args);
    },

    reloadMapSession({ sessionId, target }) {
        return _bridgeInvoke('reload_map_session', {
            sessionId,
            target
        });
    },
    reload_map_session(args) {
        return this.reloadMapSession(args);
    },

    probeMapVfs({
        sessionId,
        engine = null,
        profileId = null,
        customGameDir = null
    }) {
        return _bridgeInvoke('probe_map_vfs', {
            sessionId,
            engine,
            profileId,
            customGameDir
        });
    },
    probe_map_vfs(args) {
        return this.probeMapVfs(args);
    },

    renderMapPreview({ sessionId, request }) {
        return invokeBinary('render_map_preview', {
            sessionId,
            request
        });
    },
    render_map_preview(args) {
        return this.renderMapPreview(args);
    },

    injectMapPreview({
        sessionId,
        request,
        thumbWidth,
        thumbHeight,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('inject_map_preview', {
            sessionId,
            request,
            thumbWidth,
            thumbHeight,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    inject_map_preview(args) {
        return this.injectMapPreview(args);
    },

    exportMapImage({
        sessionId,
        request,
        format = 'png',
        jpgQuality = null,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_map_image', {
            sessionId,
            request,
            format,
            jpgQuality,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_map_image(args) {
        return this.exportMapImage(args);
    },

    startMapExportJob({
        sessionId,
        request,
        format = 'png',
        jpgQuality = null,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('start_map_export_job', {
            sessionId,
            request,
            format,
            jpgQuality,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    start_map_export_job(args) {
        return this.startMapExportJob(args);
    },

    startMapInjectJob({
        sessionId,
        request,
        thumbWidth,
        thumbHeight,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('start_map_inject_job', {
            sessionId,
            request,
            thumbWidth,
            thumbHeight,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    start_map_inject_job(args) {
        return this.startMapInjectJob(args);
    },

    cancelMapJob({ jobId }) {
        return _bridgeInvoke('cancel_map_job', { jobId });
    },
    cancel_map_job(args) {
        return this.cancelMapJob(args);
    },

    // FNT bitmap and Unicode font inspection, diff comparison, and PNG export

    openFntSession({ target }) {
        return _bridgeInvoke('open_fnt_session', { target });
    },
    open_fnt_session(args) {
        return this.openFntSession(args);
    },

    closeFntSession({ sessionId }) {
        return _bridgeInvoke('close_fnt_session', { sessionId });
    },
    close_fnt_session(args) {
        return this.closeFntSession(args);
    },

    getFntGlyphs({ sessionId, start = null, end = null, codes = null, offset = null, limit = null }) {
        return _bridgeInvoke('get_fnt_glyphs', {
            sessionId,
            start,
            end,
            codes,
            offset,
            limit
        });
    },
    get_fnt_glyphs(args) {
        return this.getFntGlyphs(args);
    },

    compareFntSessions({ leftSessionId, rightSessionId }) {
        return _bridgeInvoke('compare_fnt_sessions', {
            leftSessionId,
            rightSessionId
        });
    },
    compare_fnt_sessions(args) {
        return this.compareFntSessions(args);
    },

    pickFntFile({ kind = null } = {}) {
        return _bridgeInvoke('pick_fnt_file', { kind });
    },
    pick_fnt_file(args) {
        return this.pickFntFile(args);
    },

    fntEditOp({ sessionId, op }) {
        return _bridgeInvoke('fnt_edit_op', { sessionId, op });
    },
    fnt_edit_op(args) {
        return this.fntEditOp(args);
    },

    fntUndoRedo({ sessionId, direction }) {
        return _bridgeInvoke('fnt_undo_redo', { sessionId, direction });
    },
    fnt_undo_redo(args) {
        return this.fntUndoRedo(args);
    },

    fntCheckCoverage({ sessionId, source, compareSessionId = null }) {
        return _bridgeInvoke('fnt_check_coverage', { sessionId, source, compareSessionId });
    },
    fnt_check_coverage(args) {
        return this.fntCheckCoverage(args);
    },

    fntSaveSession({
        sessionId,
        dest,
        conflictPolicy = null,
        expectedDestGeneration = null,
        sourcePaneId = null,
        markClean = true
    }) {
        return _bridgeInvoke('fnt_save_session', {
            sessionId,
            dest,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId,
            markClean
        });
    },
    fnt_save_session(args) {
        return this.fntSaveSession(args);
    },

    fntConvertSession({
        sessionId,
        targetFormat,
        encoding = 'win1252',
        fgIndex = 15,
        remapDepth = false,
        dest,
        conflictPolicy = null,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('fnt_convert_session', {
            sessionId,
            targetFormat,
            encoding,
            fgIndex,
            remapDepth,
            dest,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    fnt_convert_session(args) {
        return this.fntConvertSession(args);
    },

    listSystemFonts() {
        return _bridgeInvoke('list_system_fonts');
    },
    list_system_fonts() {
        return this.listSystemFonts();
    },

    pickFontFaceFile() {
        return _bridgeInvoke('pick_font_face_file');
    },
    pick_font_face_file() {
        return this.pickFontFaceFile();
    },

    readFontFaceBytes({ path }) {
        return _bridgeInvoke('read_font_face_bytes', { path });
    },
    read_font_face_bytes(args) {
        return this.readFontFaceBytes(args);
    },

    exportFntPng({
        width,
        height,
        rgbaB64,
        dest,
        conflictPolicy = null,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('export_fnt_png', {
            width,
            height,
            rgbaB64,
            dest,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    export_fnt_png(args) {
        return this.exportFntPng(args);
    },

    // Viewer session eviction pinning for floating PiP inspectors

    setViewerSessionPinned({ kind, sessionId, pinned }) {
        return _bridgeInvoke('set_viewer_session_pinned', {
            kind,
            sessionId,
            pinned: !!pinned
        });
    },
    set_viewer_session_pinned(args) {
        return this.setViewerSessionPinned(args);
    },

    // Multi-window lifecycle, tab transfer, merge, and cross-window drop probing

    getWindowLabel() {
        return _bridgeInvoke('get_window_label');
    },
    get_window_label() {
        return this.getWindowLabel();
    },

    takeWindowBootstrap() {
        return _bridgeInvoke('take_window_bootstrap');
    },
    take_window_bootstrap() {
        return this.takeWindowBootstrap();
    },

    listAppWindows() {
        return _bridgeInvoke('list_app_windows');
    },
    list_app_windows() {
        return this.listAppWindows();
    },

    reportWindowSummary({ title, tabCount, activeTabTitle }) {
        return _bridgeInvoke('report_window_summary', {
            title,
            tabCount,
            activeTabTitle
        });
    },
    report_window_summary(args) {
        return this.reportWindowSummary(args);
    },

    createAppWindow({
        tabs = null,
        activateIndex = null,
        screenX = null,
        screenY = null,
        width = null,
        height = null,
        exactPosition = false,
        maximized = false
    } = {}) {
        return _bridgeInvoke('create_app_window', {
            tabs,
            activateIndex,
            screenX,
            screenY,
            width,
            height,
            exactPosition: !!exactPosition,
            maximized: !!maximized
        });
    },
    create_app_window(args) {
        return this.createAppWindow(args);
    },

    transferTabsToWindow({ targetLabel, tabs, activate = true, closeSource = false }) {
        return _bridgeInvoke('transfer_tabs_to_window', {
            targetLabel,
            tabs,
            activate: activate !== false,
            closeSource: !!closeSource
        });
    },
    transfer_tabs_to_window(args) {
        return this.transferTabsToWindow(args);
    },

    requestMergeAllWindows() {
        return _bridgeInvoke('request_merge_all_windows');
    },
    request_merge_all_windows() {
        return this.requestMergeAllWindows();
    },

    probeTabDropTarget({ active = false, tabTitle = null, clearAll = false } = {}) {
        return _bridgeInvoke('probe_tab_drop_target', {
            active: !!active,
            tabTitle,
            clearAll: !!clearAll
        });
    },
    probe_tab_drop_target(args) {
        return this.probeTabDropTarget(args);
    },

    probeFileDropTarget({ active = false, dragPreview = null, clearAll = false } = {}) {
        return _bridgeInvoke('probe_file_drop_target', {
            active: !!active,
            dragPreview,
            clearAll: !!clearAll
        });
    },
    probe_file_drop_target(args) {
        return this.probeFileDropTarget(args);
    },

    dispatchFileDrop({ dragData, forceCopy = false, showDropMenu = false } = {}) {
        return _bridgeInvoke('dispatch_file_drop', {
            dragData,
            forceCopy: !!forceCopy,
            showDropMenu: !!showDropMenu
        });
    },
    dispatch_file_drop(args) {
        return this.dispatchFileDrop(args);
    },

    // Native multi-monitor floating PiP windows

    createPipWindow({
        ownerLabel,
        payload,
        width = null,
        height = null,
        x = null,
        y = null,
        title = null,
        alwaysOnTop = null
    }) {
        return _bridgeInvoke('create_pip_window', {
            ownerLabel,
            payload,
            width,
            height,
            x,
            y,
            title,
            alwaysOnTop
        });
    },
    create_pip_window(args) {
        return this.createPipWindow(args);
    },

    listPipWindows() {
        return _bridgeInvoke('list_pip_windows');
    },
    list_pip_windows() {
        return this.listPipWindows();
    },

    controlPipWindow({ label, action, value = null }) {
        return _bridgeInvoke('control_pip_window', {
            label,
            action,
            value
        });
    },
    control_pip_window(args) {
        return this.controlPipWindow(args);
    },

    arrangePipWindows({ action }) {
        return _bridgeInvoke('arrange_pip_windows', { action });
    },
    arrange_pip_windows(args) {
        return this.arrangePipWindows(args);
    },

    // Unified background task queue, close confirmation, and cross-window snapshot sync

    cancelAllBackgroundJobs() {
        return _bridgeInvoke('cancel_all_background_jobs');
    },
    cancel_all_background_jobs() {
        return this.cancelAllBackgroundJobs();
    },

    setActiveTasksFlag(args) {
        const raw = typeof args === 'number' ? args : (args && args.activeCount);
        const activeCount = Math.max(0, Math.floor(Number(raw) || 0));
        return _bridgeInvoke('set_active_tasks_flag', { activeCount });
    },
    set_active_tasks_flag(args) {
        return this.setActiveTasksFlag(args);
    },

    confirmAbortAndExitApp() {
        return _bridgeInvoke('confirm_abort_and_exit_app');
    },
    confirm_abort_and_exit_app() {
        return this.confirmAbortAndExitApp();
    },

    broadcastTasksSnapshot(args) {
        const snapshot = (
            args &&
            typeof args === 'object' &&
            Object.prototype.hasOwnProperty.call(args, 'snapshot') &&
            !Object.prototype.hasOwnProperty.call(args, 'tasks')
        ) ? args.snapshot : args;
        return _bridgeInvoke('broadcast_tasks_snapshot', { snapshot });
    },
    broadcast_tasks_snapshot(args) {
        return this.broadcastTasksSnapshot(args);
    },

    dispatchTasksAction(args) {
        const action = (
            args &&
            typeof args === 'object' &&
            Object.prototype.hasOwnProperty.call(args, 'action') &&
            !Object.prototype.hasOwnProperty.call(args, 'type')
        ) ? args.action : args;
        return _bridgeInvoke('dispatch_tasks_action', { action });
    },
    dispatch_tasks_action(args) {
        return this.dispatchTasksAction(args);
    },

    requestTasksSnapshot() {
        return _bridgeInvoke('request_tasks_snapshot');
    },
    request_tasks_snapshot() {
        return this.requestTasksSnapshot();
    },

    // Streaming hex byte/string search and atomic hex patch saving

    searchHexBytes({
        target,
        query,
        mode = 'hex',
        startOffset = 0,
        backwards = false,
        caseSensitive = false
    }) {
        return _bridgeInvoke('search_hex_bytes', {
            target,
            query,
            mode,
            startOffset,
            backwards: !!backwards,
            caseSensitive: !!caseSensitive
        });
    },
    search_hex_bytes(args) {
        return this.searchHexBytes(args);
    },

    saveHexPatches({
        target,
        patches,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('save_hex_patches', {
            target,
            patches,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_hex_patches(args) {
        return this.saveHexPatches(args);
    },

    // Interactive VPL voxel lighting curve generation, creation, and atomic save

    generateVplTables({
        baseVplTarget = null,
        paletteTarget = null,
        sectionCount = 32,
        remapStart = 16,
        remapEnd = 31,
        isSixBit = true,
        colorSets = [],
        existingTables = null
    }) {
        return invokeBinary('generate_vpl_tables', {
            baseVplTarget,
            paletteTarget,
            sectionCount,
            remapStart,
            remapEnd,
            isSixBit: !!isSixBit,
            colorSets,
            existingTables
        });
    },
    generate_vpl_tables(args) {
        return this.generateVplTables(args);
    },

    saveVplFile({
        remapStart,
        remapEnd,
        sectionCount,
        isSixBit = true,
        paletteRgb8,
        tables,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('save_vpl_file', {
            remapStart,
            remapEnd,
            sectionCount,
            isSixBit: !!isSixBit,
            paletteRgb8,
            tables,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    save_vpl_file(args) {
        return this.saveVplFile(args);
    },

    createNewVplFile({
        paletteTarget = null,
        preset = 'vanilla_ra2',
        sectionCount = 32,
        remapStart = 16,
        remapEnd = 31,
        isSixBit = true,
        dest,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('create_new_vpl_file', {
            paletteTarget,
            preset,
            sectionCount,
            remapStart,
            remapEnd,
            isSixBit,
            dest,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    create_new_vpl_file(args) {
        return this.createNewVplFile(args);
    },

    createBlankFile({
        destLocation,
        fileName,
        spec,
        conflictPolicy = null,
        expectedDestGeneration = null,
        sourcePaneId = null
    }) {
        return _bridgeInvoke('create_blank_file', {
            destLocation,
            fileName,
            spec,
            conflictPolicy,
            expectedDestGeneration,
            sourcePaneId
        });
    },
    create_blank_file(args) {
        return this.createBlankFile(args);
    }
};

export function getCurrentWindowLabel() {
    if (!isNativeApp()) return 'main';
    const tauri = window.__TAURI__;
    try {
        if (tauri.webviewWindow && typeof tauri.webviewWindow.getCurrentWebviewWindow === 'function') {
            const w = tauri.webviewWindow.getCurrentWebviewWindow();
            if (w && typeof w.label === 'string' && w.label) return w.label;
        }
        if (tauri.window && typeof tauri.window.getCurrentWindow === 'function') {
            const w = tauri.window.getCurrentWindow();
            if (w && typeof w.label === 'string' && w.label) return w.label;
        }
        if (tauri.webview && typeof tauri.webview.getCurrentWebview === 'function') {
            const w = tauri.webview.getCurrentWebview();
            if (w && typeof w.label === 'string' && w.label) return w.label;
        }
    } catch (_) {
        // Ignore lookup error and fall back to default label.
    }
    return 'main';
}

export async function listenEvent(name, handler) {
    if (!isNativeApp() || !window.__TAURI__.event || typeof window.__TAURI__.event.listen !== 'function') {
        return () => {};
    }
    return await window.__TAURI__.event.listen(name, (event) => {
        handler(event ? event.payload : undefined, event);
    });
}

export async function listenWindowEvent(name, handler) {
    if (!isNativeApp()) {
        return () => {};
    }
    const tauri = window.__TAURI__;
    try {
        if (tauri.webviewWindow && typeof tauri.webviewWindow.getCurrentWebviewWindow === 'function') {
            const w = tauri.webviewWindow.getCurrentWebviewWindow();
            if (w && typeof w.listen === 'function') {
                return await w.listen(name, (event) => {
                    handler(event ? event.payload : undefined, event);
                });
            }
        }
        if (tauri.window && typeof tauri.window.getCurrentWindow === 'function') {
            const w = tauri.window.getCurrentWindow();
            if (w && typeof w.listen === 'function') {
                return await w.listen(name, (event) => {
                    handler(event ? event.payload : undefined, event);
                });
            }
        }
    } catch (_) {
        // Fall through to filtered global event subscription.
    }
    if (!tauri.event || typeof tauri.event.listen !== 'function') {
        return () => {};
    }
    const myLabel = getCurrentWindowLabel();
    return await tauri.event.listen(name, (event) => {
        const payload = event ? event.payload : undefined;
        if (
            name !== 'ame:merge-into' &&
            payload &&
            typeof payload === 'object' &&
            !Array.isArray(payload) &&
            payload.targetLabel &&
            payload.targetLabel !== myLabel
        ) {
            return;
        }
        handler(payload, event);
    });
}

export async function listenDragDrop(handler) {
    if (
        !isNativeApp() ||
        !window.__TAURI__.webview ||
        typeof window.__TAURI__.webview.getCurrentWebview !== 'function'
    ) {
        return () => {};
    }
    const webview = window.__TAURI__.webview.getCurrentWebview();
    if (!webview || typeof webview.onDragDropEvent !== 'function') {
        return () => {};
    }
    return await webview.onDragDropEvent((event) => {
        handler(event ? event.payload : undefined, event);
    });
}
