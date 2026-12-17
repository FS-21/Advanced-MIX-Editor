/**
 * Advanced MIX Editor — Blank File Creator Modal Dialogs
 * Provides unified creation dialogs for Text/INI, Palette, SHP, TMP, Image,
 * Silent Audio, VXL, HVA, and Binary files across disk folders, MIX archives,
 * and audio BAG banks.
 */

import { escapeHtml, refreshTooltips } from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal
} from './dialog_base.js';

const _NFD_VALID_KINDS = new Set([
    'text', 'palette', 'shp', 'tmp', 'image', 'audio', 'vxl', 'hva', 'fnt', 'binary'
]);

const _NFD_TEXT_EXTS = ['.ini', '.txt', '.cfg', '.json', '.log', '.md'];
const _NFD_TMP_EXTS = ['.tem', '.sno', '.urb', '.ubn', '.des', '.lun', '.tmp'];
const _NFD_BIN_EXTS = ['.bin', '.dat', '.raw'];
const _NFD_AUDIO_RATES = [8000, 11025, 22050, 44100, 48000];
const _NFD_ASCII_PRINTABLE_RE = /^[\x20-\x7E]+$/;
const _NFD_HEX_BYTE_RE = /^[0-9a-fA-F]{1,2}$/;

const _NFD_KIND_META = {
    text: { titleKey: 'nfd_text_title', defaultName: 'new_file.ini', defaultExt: '.ini', extList: _NFD_TEXT_EXTS },
    palette: { titleKey: 'nfd_pal_title', defaultName: 'new_palette.pal', defaultExt: '.pal', extList: null },
    shp: { titleKey: 'nfd_shp_title', defaultName: 'new_sprite.shp', defaultExt: '.shp', extList: null },
    tmp: { titleKey: 'nfd_tmp_title', defaultName: 'new_tile.tem', defaultExt: '.tem', extList: _NFD_TMP_EXTS },
    image: { titleKey: 'nfd_img_title', defaultName: 'new_image.pcx', defaultExt: '.pcx', extList: null },
    audio: { titleKey: 'nfd_aud_title', defaultName: 'new_sound.wav', defaultExt: '.wav', extList: null },
    vxl: { titleKey: 'nfd_vxl_title', defaultName: 'new_model.vxl', defaultExt: '.vxl', extList: null },
    hva: { titleKey: 'nfd_hva_title', defaultName: 'new_anim.hva', defaultExt: '.hva', extList: null },
    fnt: { titleKey: 'nfd_fnt_title', defaultName: 'new_font.fnt', defaultExt: '.fnt', extList: null },
    binary: { titleKey: 'nfd_bin_title', defaultName: 'new_file.bin', defaultExt: '.bin', extList: _NFD_BIN_EXTS }
};

function _nfdSwapExt(fileName, nextExt, fallbackStem = 'new_file') {
    const ext = nextExt.startsWith('.') ? nextExt : `.${nextExt}`;
    const raw = String(fileName || '').trim();
    if (!raw) return `${fallbackStem}${ext}`;
    const { stem } = _dlgSplitStemExt(raw);
    const base = stem || raw.replace(/\.+$/, '') || fallbackStem;
    return `${base}${ext}`;
}

function _nfdEnsureDefaultExt(fileName, fallbackExt) {
    const raw = String(fileName || '').trim();
    if (!raw || !fallbackExt) return raw;
    const { ext } = _dlgSplitStemExt(raw);
    if (ext) return raw;
    const normExt = fallbackExt.startsWith('.') ? fallbackExt : `.${fallbackExt}`;
    return `${raw}${normExt}`;
}

function _nfdParseIntInRange(raw, min, max) {
    const str = String(raw ?? '').trim();
    if (!str || !/^-?\d+$/.test(str)) return null;
    const n = Number.parseInt(str, 10);
    if (!Number.isSafeInteger(n) || n < min || n > max) return null;
    return n;
}

function _nfdIsValidSectionName(raw) {
    const s = String(raw || '').trim();
    return s.length >= 1 && s.length <= 15 && _NFD_ASCII_PRINTABLE_RE.test(s);
}

function _nfdIsValidBagAudioName(fileName) {
    const raw = String(fileName || '').trim();
    if (!raw) return false;
    const { stem, ext } = _dlgSplitStemExt(raw);
    if (ext && ext.toLowerCase() !== '.wav') return false;
    const checkStem = ext ? stem : raw;
    if (!checkStem || checkStem.length > 15) return false;
    return _NFD_ASCII_PRINTABLE_RE.test(checkStem);
}

function _nfdRenderPaletteSeedOptions(activePaletteTarget, activePaletteName) {
    const hasActive = Boolean(activePaletteTarget);
    const activeLabel = activePaletteName
        ? `${t('nfd_pal_preset_active')} (${activePaletteName})`
        : t('nfd_pal_preset_active');
    return `
        ${hasActive ? `<option value="active" selected>${escapeHtml(activeLabel)}</option>` : ''}
        <option value="grayscale"${hasActive ? '' : ' selected'}>${escapeHtml(t('nfd_pal_preset_grayscale'))}</option>
        <option value="black">${escapeHtml(t('nfd_pal_preset_black'))}</option>
        <option value="rgb">${escapeHtml(t('nfd_pal_preset_rgb'))}</option>
    `;
}

function _nfdRenderExtSelectRow(extList, initialExt) {
    const norm = String(initialExt || '').toLowerCase();
    const matched = extList.includes(norm);
    const opts = extList.map((e) => (
        `<option value="${escapeHtml(e)}"${e === norm ? ' selected' : ''}>${escapeHtml(e)}</option>`
    )).join('');
    return `
        <div class="form-row">
            <label class="form-label" for="nfdExtSel">${escapeHtml(t('nfd_lbl_extension'))}</label>
            <div class="form-control">
                <select id="nfdExtSel" class="select-dark mono">
                    ${opts}
                    <option value="custom"${matched ? '' : ' selected'}>${escapeHtml(t('nfd_ext_custom'))}</option>
                </select>
            </div>
        </div>
    `;
}

function _nfdBuildKindFieldsHtml(kind, ctx) {
    const { inBag, defaultGame, activePaletteTarget, activePaletteName } = ctx;
    const g = String(defaultGame || '').toLowerCase();

    if (kind === 'text') {
        return `
            <div class="form-row">
                <label class="form-label" for="nfdTextEnc">${escapeHtml(t('nfd_text_encoding'))}</label>
                <div class="form-control">
                    <select id="nfdTextEnc" class="select-dark">
                        <option value="cp1252" selected>${escapeHtml(t('nfd_text_enc_cp1252'))}</option>
                        <option value="utf8">${escapeHtml(t('nfd_text_enc_utf8'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdTextEol">${escapeHtml(t('nfd_text_eol'))}</label>
                <div class="form-control">
                    <select id="nfdTextEol" class="select-dark">
                        <option value="crlf" selected>${escapeHtml(t('nfd_text_eol_crlf'))}</option>
                        <option value="lf">${escapeHtml(t('nfd_text_eol_lf'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdTextTpl">${escapeHtml(t('nfd_text_template'))}</label>
                <div class="form-control">
                    <select id="nfdTextTpl" class="select-dark">
                        <option value="empty" selected>${escapeHtml(t('nfd_text_tpl_empty'))}</option>
                        <option value="ini">${escapeHtml(t('nfd_text_tpl_ini'))}</option>
                    </select>
                </div>
            </div>
        `;
    }

    if (kind === 'palette') {
        return `
            <div class="form-row">
                <label class="form-label" for="nfdPalFmt">${escapeHtml(t('nfd_lbl_format'))}</label>
                <div class="form-control">
                    <select id="nfdPalFmt" class="select-dark">
                        <option value="westwood6" selected>${escapeHtml(t('nfd_pal_fmt_westwood'))}</option>
                        <option value="jasc">${escapeHtml(t('nfd_pal_fmt_jasc'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdPalSeed">${escapeHtml(t('nfd_lbl_palette_seed'))}</label>
                <div class="form-control">
                    <select id="nfdPalSeed" class="select-dark">${_nfdRenderPaletteSeedOptions(activePaletteTarget, activePaletteName)}</select>
                </div>
            </div>
        `;
    }

    if (kind === 'shp') {
        const isClassic = g === 'td' || g === 'ra1';
        return `
            <div class="form-row">
                <label class="form-label" for="nfdShpFmt">${escapeHtml(t('nfd_lbl_format'))}</label>
                <div class="form-control">
                    <select id="nfdShpFmt" class="select-dark">
                        <option value="ts"${isClassic ? '' : ' selected'}>${escapeHtml(t('nfd_shp_fmt_ts'))}</option>
                        <option value="td"${isClassic ? ' selected' : ''}>${escapeHtml(t('nfd_shp_fmt_td'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdShpW">${escapeHtml(t('nfd_lbl_width'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdShpW" class="input-dark mono" min="1" max="1024" step="1" value="60">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdShpH">${escapeHtml(t('nfd_lbl_height'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdShpH" class="input-dark mono" min="1" max="1024" step="1" value="48">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdShpFrames">${escapeHtml(t('nfd_shp_frames'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdShpFrames" class="input-dark mono" min="1" max="256" step="1" value="1">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdFillIdx">${escapeHtml(t('nfd_lbl_fill_index'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdFillIdx" class="input-dark mono" min="0" max="255" step="1" value="0">
                </div>
            </div>
        `;
    }

    if (kind === 'tmp') {
        const initVar = g === 'ts' ? 'iso_ts' : 'iso_ra2';
        const isCustomIso = initVar === 'iso_custom';
        return `
            <div class="form-row">
                <label class="form-label" for="nfdTmpVar">${escapeHtml(t('nfd_tmp_variant'))}</label>
                <div class="form-control">
                    <select id="nfdTmpVar" class="select-dark">
                        <option value="iso_ra2"${initVar === 'iso_ra2' ? ' selected' : ''}>${escapeHtml(t('nfd_tmp_var_ra2'))}</option>
                        <option value="iso_ts"${initVar === 'iso_ts' ? ' selected' : ''}>${escapeHtml(t('nfd_tmp_var_ts'))}</option>
                        <option value="iso_custom"${isCustomIso ? ' selected' : ''}>${escapeHtml(t('nfd_tmp_var_custom'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row" id="nfdTmpCellWRow"${isCustomIso ? '' : ' hidden'}>
                <label class="form-label" for="nfdTmpCellW">${escapeHtml(t('nfd_tmp_cell_w'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdTmpCellW" class="input-dark mono" min="4" max="4096" step="4" value="96">
                </div>
            </div>
            <div class="form-row" id="nfdTmpCellHRow"${isCustomIso ? '' : ' hidden'}>
                <label class="form-label" for="nfdTmpCellH">${escapeHtml(t('nfd_tmp_cell_h'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdTmpCellH" class="input-dark mono" min="2" max="2048" step="2" value="48">
                </div>
            </div>
            <div class="dialog-info-box" id="nfdTmpCellHintRow"${isCustomIso ? '' : ' hidden'}>${escapeHtml(t('nfd_tmp_cell_hint'))}</div>
            <div class="form-row" id="nfdTmpGridWRow">
                <label class="form-label" for="nfdTmpGridW">${escapeHtml(t('nfd_tmp_grid_w'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdTmpGridW" class="input-dark mono" min="1" max="16" step="1" value="1">
                </div>
            </div>
            <div class="form-row" id="nfdTmpGridHRow">
                <label class="form-label" for="nfdTmpGridH">${escapeHtml(t('nfd_tmp_grid_h'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdTmpGridH" class="input-dark mono" min="1" max="16" step="1" value="1">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdFillIdx">${escapeHtml(t('nfd_lbl_fill_index'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdFillIdx" class="input-dark mono" min="0" max="255" step="1" value="0">
                </div>
            </div>
        `;
    }

    if (kind === 'image') {
        return `
            <div class="form-row">
                <label class="form-label" for="nfdImgFmt">${escapeHtml(t('nfd_lbl_format'))}</label>
                <div class="form-control">
                    <select id="nfdImgFmt" class="select-dark">
                        <option value="pcx" selected>${escapeHtml(t('nfd_img_fmt_pcx'))}</option>
                        <option value="png">${escapeHtml(t('nfd_img_fmt_png'))}</option>
                        <option value="bmp">${escapeHtml(t('nfd_img_fmt_bmp'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdImgW">${escapeHtml(t('nfd_lbl_width'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdImgW" class="input-dark mono" min="1" max="4096" step="1" value="60">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdImgH">${escapeHtml(t('nfd_lbl_height'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdImgH" class="input-dark mono" min="1" max="4096" step="1" value="48">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdFillIdx">${escapeHtml(t('nfd_lbl_fill_index'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdFillIdx" class="input-dark mono" min="0" max="255" step="1" value="0">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdPalSeed">${escapeHtml(t('nfd_lbl_palette_seed'))}</label>
                <div class="form-control">
                    <select id="nfdPalSeed" class="select-dark">${_nfdRenderPaletteSeedOptions(activePaletteTarget, activePaletteName)}</select>
                </div>
            </div>
        `;
    }

    if (kind === 'audio') {
        const rateList = _NFD_AUDIO_RATES.map((r) => `<option value="${r}"></option>`).join('');
        return `
            <div class="form-row">
                <label class="form-label" for="nfdAudFmt">${escapeHtml(t('nfd_lbl_format'))}</label>
                <div class="form-control">
                    <select id="nfdAudFmt" class="select-dark"${inBag ? ' disabled' : ''}>
                        ${inBag ? `
                            <option value="wav_pcm16" selected>${escapeHtml(t('nfd_aud_fmt_bag_wav'))}</option>
                        ` : `
                            <option value="wav_pcm16" selected>${escapeHtml(t('nfd_aud_fmt_wav_pcm'))}</option>
                            <option value="wav_ima">${escapeHtml(t('nfd_aud_fmt_wav_ima'))}</option>
                            <option value="aud_ima">${escapeHtml(t('nfd_aud_fmt_aud_ima'))}</option>
                        `}
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdAudRate">${escapeHtml(t('nfd_aud_rate'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdAudRate" class="input-dark mono" list="nfdAudRateList" min="8000" max="48000" step="1" value="22050">
                    <datalist id="nfdAudRateList">${rateList}</datalist>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdAudCh">${escapeHtml(t('nfd_aud_channels'))}</label>
                <div class="form-control">
                    <select id="nfdAudCh" class="select-dark">
                        <option value="1" selected>${escapeHtml(t('nfd_aud_ch_mono'))}</option>
                        <option value="2">${escapeHtml(t('nfd_aud_ch_stereo'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdAudDur">${escapeHtml(t('nfd_aud_duration'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdAudDur" class="input-dark mono" min="0.05" max="60" step="0.05" value="1.0">
                </div>
            </div>
        `;
    }

    if (kind === 'vxl') {
        const isTs = g === 'ts';
        return `
            <div class="form-row">
                <label class="form-label" for="nfdSecName">${escapeHtml(t('nfd_vxl_section'))}</label>
                <div class="form-control">
                    <input type="text" id="nfdSecName" class="input-dark mono" maxlength="15" value="BODY" autocomplete="off" spellcheck="false">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdVxlX">${escapeHtml(t('nfd_vxl_size_x'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdVxlX" class="input-dark mono" min="1" max="128" step="1" value="16">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdVxlY">${escapeHtml(t('nfd_vxl_size_y'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdVxlY" class="input-dark mono" min="1" max="128" step="1" value="16">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdVxlZ">${escapeHtml(t('nfd_vxl_size_z'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdVxlZ" class="input-dark mono" min="1" max="128" step="1" value="16">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdVxlNorm">${escapeHtml(t('nfd_vxl_normals'))}</label>
                <div class="form-control">
                    <select id="nfdVxlNorm" class="select-dark">
                        <option value="4"${isTs ? '' : ' selected'}>${escapeHtml(t('nfd_vxl_norm_ra2'))}</option>
                        <option value="2"${isTs ? ' selected' : ''}>${escapeHtml(t('nfd_vxl_norm_ts'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdPalSeed">${escapeHtml(t('nfd_lbl_palette_seed'))}</label>
                <div class="form-control">
                    <select id="nfdPalSeed" class="select-dark">${_nfdRenderPaletteSeedOptions(activePaletteTarget, activePaletteName)}</select>
                </div>
            </div>
        `;
    }

    if (kind === 'hva') {
        return `
            <div class="form-row">
                <label class="form-label" for="nfdSecName">${escapeHtml(t('nfd_hva_section'))}</label>
                <div class="form-control">
                    <input type="text" id="nfdSecName" class="input-dark mono" maxlength="15" value="BODY" autocomplete="off" spellcheck="false">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdHvaFrames">${escapeHtml(t('nfd_hva_frames'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdHvaFrames" class="input-dark mono" min="1" max="256" step="1" value="1">
                </div>
            </div>
        `;
    }

    if (kind === 'fnt') {
        const isTdRa = g === 'td' || g === 'ra1';
        const isTs = g === 'ts';
        const isRa2 = !isTdRa && !isTs;
        return `
            <div class="form-row">
                <label class="form-label" for="nfdFntFmt">${escapeHtml(t('nfd_fnt_format'))}</label>
                <div class="form-control">
                    <select id="nfdFntFmt" class="select-dark">
                        <option value="bitfontUnicode"${isRa2 ? ' selected' : ''}>${escapeHtml(t('fnt_fmt_bitfont_unicode'))}</option>
                        <option value="wwfontV4"${isTs ? ' selected' : ''}>${escapeHtml(t('fnt_fmt_wwfont_v4'))}</option>
                        <option value="wwfontV3"${isTdRa ? ' selected' : ''}>${escapeHtml(t('fnt_fmt_wwfont_v3'))}</option>
                    </select>
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdFntW">${escapeHtml(t('nfd_fnt_width'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdFntW" class="input-dark mono" min="4" max="64" step="1" value="${isRa2 ? '16' : '12'}">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label" for="nfdFntH">${escapeHtml(t('nfd_fnt_height'))}</label>
                <div class="form-control">
                    <input type="number" id="nfdFntH" class="input-dark mono" min="4" max="64" step="1" value="${isRa2 ? '17' : '12'}">
                </div>
            </div>
            <div class="form-row">
                <label class="form-label"></label>
                <div class="form-control">
                    <label class="checkbox-row">
                        <input type="checkbox" id="nfdFntAscii" checked>
                        <span>${escapeHtml(t('nfd_fnt_include_ascii'))}</span>
                    </label>
                </div>
            </div>
        `;
    }

    return `
        <div class="form-row">
            <label class="form-label" for="nfdBinSize">${escapeHtml(t('nfd_bin_size'))}</label>
            <div class="form-control">
                <input type="number" id="nfdBinSize" class="input-dark mono" min="0" max="16777216" step="1" value="0">
            </div>
        </div>
        <div class="form-row">
            <label class="form-label" for="nfdBinFill">${escapeHtml(t('nfd_bin_fill'))}</label>
            <div class="form-control">
                <input type="text" id="nfdBinFill" class="input-dark mono" maxlength="2" value="00" autocomplete="off" spellcheck="false">
            </div>
        </div>
    `;
}

export function showCreateBlankFileDialog(kind, opts = {}) {
    const normKind = String(kind || '').trim().toLowerCase();
    if (!_NFD_VALID_KINDS.has(normKind)) {
        return Promise.resolve(null);
    }
    const meta = _NFD_KIND_META[normKind];
    const inBag = Boolean(opts && opts.inBag);
    const inMix = Boolean(opts && opts.inMix);
    const destLabel = String((opts && opts.destLabel) || '').trim();
    const defaultGame = (opts && opts.defaultGame) ? String(opts.defaultGame) : null;
    const activePaletteTarget = (opts && opts.activePaletteTarget) ? opts.activePaletteTarget : null;
    const activePaletteName = (opts && opts.activePaletteName) ? String(opts.activePaletteName) : null;

    const destKindKey = inBag ? 'nfd_dest_bag' : (inMix ? 'nfd_dest_mix' : 'nfd_dest_disk');
    const initialName = String((opts && opts.defaultFileName) || meta.defaultName);
    const { ext: initExt } = _dlgSplitStemExt(initialName);

    const extRowHtml = meta.extList ? _nfdRenderExtSelectRow(meta.extList, initExt || meta.defaultExt) : '';
    const fieldsHtml = _nfdBuildKindFieldsHtml(normKind, {
        inBag,
        inMix,
        defaultGame,
        activePaletteTarget,
        activePaletteName
    });

    const conflictRowHtml = inBag ? '' : `
        <div class="form-row">
            <label class="form-label" for="nfdConflict">${escapeHtml(t('nfd_lbl_conflict'))}</label>
            <div class="form-control">
                <select id="nfdConflict" class="select-dark">
                    <option value="rename" selected>${escapeHtml(t('nfd_conflict_rename'))}</option>
                    <option value="overwrite">${escapeHtml(t('nfd_conflict_overwrite'))}</option>
                    <option value="skip">${escapeHtml(t('nfd_conflict_skip'))}</option>
                </select>
            </div>
        </div>
    `;

    const dialog = _dlgMountDialog({
        title: t(meta.titleKey),
        bodyHtml: `
            ${destLabel ? `
                <div class="form-field-stack">
                    <label>${escapeHtml(t('nfd_lbl_dest'))} (${escapeHtml(t(destKindKey))})</label>
                    <div class="dialog-path-pill">${escapeHtml(destLabel)}</div>
                </div>
            ` : ''}
            <div class="form-row">
                <label class="form-label" for="nfdFileName">${escapeHtml(t('nfd_lbl_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="nfdFileName" class="input-dark mono" value="${escapeHtml(initialName)}" autocomplete="off" spellcheck="false">
                </div>
            </div>
            ${extRowHtml}
            ${fieldsHtml}
            ${conflictRowHtml}
            <div class="dialog-error-msg" id="nfdErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('nfd_btn_create'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const nameInput = dialog.querySelector('#nfdFileName');
        const extSel = dialog.querySelector('#nfdExtSel');
        const conflictSel = dialog.querySelector('#nfdConflict');
        const errEl = dialog.querySelector('#nfdErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const resolveCurrentDefaultExt = () => {
            if (normKind === 'image') {
                const fmtSel = dialog.querySelector('#nfdImgFmt');
                const fmt = fmtSel ? fmtSel.value : 'pcx';
                return `.${fmt}`;
            }
            if (normKind === 'audio') {
                if (inBag) return '.wav';
                const fmtSel = dialog.querySelector('#nfdAudFmt');
                return (fmtSel && fmtSel.value === 'aud_ima') ? '.aud' : '.wav';
            }
            if (extSel && extSel.value && extSel.value !== 'custom') {
                return extSel.value;
            }
            return meta.defaultExt;
        };

        const resolvePaletteSeed = () => {
            const seedSel = dialog.querySelector('#nfdPalSeed');
            const val = seedSel ? seedSel.value : 'grayscale';
            if (val === 'active' && activePaletteTarget) {
                return { preset: 'grayscale', paletteTarget: activePaletteTarget };
            }
            const safePreset = (val === 'black' || val === 'rgb') ? val : 'grayscale';
            return { preset: safePreset, paletteTarget: null };
        };

        const syncTmpRows = () => {
            if (normKind !== 'tmp') return;
            const varSel = dialog.querySelector('#nfdTmpVar');
            const isCustomIso = Boolean(varSel && varSel.value === 'iso_custom');
            const cellWRow = dialog.querySelector('#nfdTmpCellWRow');
            const cellHRow = dialog.querySelector('#nfdTmpCellHRow');
            const cellHintRow = dialog.querySelector('#nfdTmpCellHintRow');
            if (cellWRow) cellWRow.hidden = !isCustomIso;
            if (cellHRow) cellHRow.hidden = !isCustomIso;
            if (cellHintRow) cellHintRow.hidden = !isCustomIso;
        };

        const syncExtDropdownFromName = () => {
            if (!extSel || !meta.extList) return;
            const { ext } = _dlgSplitStemExt(String(nameInput.value || '').trim());
            const low = ext.toLowerCase();
            extSel.value = meta.extList.includes(low) ? low : 'custom';
        };

        const buildPayloadOrError = () => {
            const rawName = String(nameInput.value || '').trim();
            if (!rawName) {
                return { error: t('nfd_err_filename') };
            }
            const defaultExt = resolveCurrentDefaultExt();
            const finalName = (extSel && extSel.value === 'custom')
                ? rawName
                : _nfdEnsureDefaultExt(rawName, defaultExt);

            if (_dlgValidateFileName(finalName, { isMixEntry: inMix || inBag })) {
                return { error: t('nfd_err_filename') };
            }
            if (inBag && normKind === 'audio' && !_nfdIsValidBagAudioName(finalName)) {
                return { error: t('bag_rename_hint') };
            }

            let spec = null;

            if (normKind === 'text') {
                const encSel = dialog.querySelector('#nfdTextEnc');
                const eolSel = dialog.querySelector('#nfdTextEol');
                const tplSel = dialog.querySelector('#nfdTextTpl');
                const encoding = encSel && encSel.value === 'utf8' ? 'utf8' : 'cp1252';
                const lineEnding = eolSel && eolSel.value === 'lf' ? 'lf' : 'crlf';
                const initialText = tplSel && tplSel.value === 'ini' ? '[Section]\nKey=Value\n' : null;
                spec = { kind: 'text', encoding, lineEnding, initialText };
            } else if (normKind === 'palette') {
                const fmtSel = dialog.querySelector('#nfdPalFmt');
                const format = fmtSel && fmtSel.value === 'jasc' ? 'jasc' : 'westwood6';
                const { preset, paletteTarget } = resolvePaletteSeed();
                spec = { kind: 'palette', format, preset, paletteTarget };
            } else if (normKind === 'shp') {
                const fmtSel = dialog.querySelector('#nfdShpFmt');
                const format = fmtSel && fmtSel.value === 'td' ? 'td' : 'ts';
                const width = _nfdParseIntInRange(dialog.querySelector('#nfdShpW')?.value, 1, 1024);
                const height = _nfdParseIntInRange(dialog.querySelector('#nfdShpH')?.value, 1, 1024);
                const frameCount = _nfdParseIntInRange(dialog.querySelector('#nfdShpFrames')?.value, 1, 256);
                const fillIndex = _nfdParseIntInRange(dialog.querySelector('#nfdFillIdx')?.value, 0, 255);
                if (width === null || height === null || frameCount === null || fillIndex === null) {
                    return { error: t('nfd_err_range') };
                }
                spec = { kind: 'shp', format, width, height, frameCount, fillIndex };
            } else if (normKind === 'tmp') {
                const varSel = dialog.querySelector('#nfdTmpVar');
                const variant = varSel ? varSel.value : 'iso_ra2';
                const isCustomIso = variant === 'iso_custom';
                const fillIndex = _nfdParseIntInRange(dialog.querySelector('#nfdFillIdx')?.value, 0, 255);
                const gridWidth = _nfdParseIntInRange(dialog.querySelector('#nfdTmpGridW')?.value, 1, 16);
                const gridHeight = _nfdParseIntInRange(dialog.querySelector('#nfdTmpGridH')?.value, 1, 16);
                let blockWidth = null;
                let blockHeight = null;
                if (isCustomIso) {
                    blockWidth = _nfdParseIntInRange(dialog.querySelector('#nfdTmpCellW')?.value, 4, 4096);
                    blockHeight = _nfdParseIntInRange(dialog.querySelector('#nfdTmpCellH')?.value, 2, 2048);
                    if (
                        blockWidth === null
                        || blockHeight === null
                        || (blockWidth % 4) !== 0
                        || blockHeight !== Math.floor(blockWidth / 2)
                    ) {
                        return { error: t('nfd_err_tmp_cell_size') };
                    }
                }
                if (gridWidth === null || gridHeight === null || fillIndex === null) {
                    return { error: t('nfd_err_range') };
                }
                const effBw = isCustomIso ? blockWidth : (variant === 'iso_ts' ? 48 : 60);
                const effBh = isCustomIso ? blockHeight : (variant === 'iso_ts' ? 24 : 30);
                const span = gridWidth + gridHeight;
                const estW = Math.floor(effBw / 2) * span;
                const estH = Math.floor(effBh / 2) * span;
                if (estW > 8192 || estH > 8192 || (estW * estH) > 16777216) {
                    return { error: t('nfd_err_tmp_canvas_limit') };
                }
                spec = {
                    kind: 'tmp',
                    variant,
                    gridWidth,
                    gridHeight,
                    fillIndex,
                    ...(isCustomIso ? { blockWidth, blockHeight } : {})
                };
            } else if (normKind === 'image') {
                const fmtSel = dialog.querySelector('#nfdImgFmt');
                const format = fmtSel ? fmtSel.value : 'pcx';
                const width = _nfdParseIntInRange(dialog.querySelector('#nfdImgW')?.value, 1, 4096);
                const height = _nfdParseIntInRange(dialog.querySelector('#nfdImgH')?.value, 1, 4096);
                const fillIndex = _nfdParseIntInRange(dialog.querySelector('#nfdFillIdx')?.value, 0, 255);
                if (width === null || height === null || fillIndex === null || (width * height) > 16777216) {
                    return { error: t('nfd_err_range') };
                }
                const { preset, paletteTarget } = resolvePaletteSeed();
                spec = { kind: 'image', format, width, height, fillIndex, palettePreset: preset, paletteTarget };
            } else if (normKind === 'audio') {
                const fmtSel = dialog.querySelector('#nfdAudFmt');
                const format = inBag ? 'wav_pcm16' : (fmtSel ? fmtSel.value : 'wav_pcm16');
                const sampleRate = _nfdParseIntInRange(dialog.querySelector('#nfdAudRate')?.value, 8000, 48000);
                const chSel = dialog.querySelector('#nfdAudCh');
                const channels = chSel && chSel.value === '2' ? 2 : 1;
                const durRaw = Number(dialog.querySelector('#nfdAudDur')?.value);
                const durationMs = Number.isFinite(durRaw) ? Math.round(durRaw * 1000) : NaN;
                if (sampleRate === null || !Number.isFinite(durationMs) || durationMs < 50 || durationMs > 60000) {
                    return { error: t('nfd_err_range') };
                }
                spec = { kind: 'audio', format, sampleRate, channels, durationMs };
            } else if (normKind === 'vxl') {
                const secInput = dialog.querySelector('#nfdSecName');
                const sectionName = String(secInput ? secInput.value : '').trim();
                if (!_nfdIsValidSectionName(sectionName)) {
                    return { error: t('nfd_err_section_name') };
                }
                const sizeX = _nfdParseIntInRange(dialog.querySelector('#nfdVxlX')?.value, 1, 128);
                const sizeY = _nfdParseIntInRange(dialog.querySelector('#nfdVxlY')?.value, 1, 128);
                const sizeZ = _nfdParseIntInRange(dialog.querySelector('#nfdVxlZ')?.value, 1, 128);
                const normSel = dialog.querySelector('#nfdVxlNorm');
                const normalMode = normSel && normSel.value === '2' ? 2 : 4;
                if (sizeX === null || sizeY === null || sizeZ === null) {
                    return { error: t('nfd_err_range') };
                }
                const { preset, paletteTarget } = resolvePaletteSeed();
                spec = { kind: 'vxl', sectionName, sizeX, sizeY, sizeZ, normalMode, palettePreset: preset, paletteTarget };
            } else if (normKind === 'hva') {
                const secInput = dialog.querySelector('#nfdSecName');
                const sectionName = String(secInput ? secInput.value : '').trim();
                if (!_nfdIsValidSectionName(sectionName)) {
                    return { error: t('nfd_err_section_name') };
                }
                const frameCount = _nfdParseIntInRange(dialog.querySelector('#nfdHvaFrames')?.value, 1, 256);
                if (frameCount === null) {
                    return { error: t('nfd_err_range') };
                }
                spec = { kind: 'hva', sectionName, frameCount };
            } else if (normKind === 'fnt') {
                const fmtSel = dialog.querySelector('#nfdFntFmt');
                const format = fmtSel ? fmtSel.value : 'bitfontUnicode';
                const maxDim = format === 'bitfontUnicode' ? 64 : 128;
                const fontWidth = _nfdParseIntInRange(dialog.querySelector('#nfdFntW')?.value, 1, maxDim);
                const fontHeight = _nfdParseIntInRange(dialog.querySelector('#nfdFntH')?.value, 1, maxDim);
                const includeAsciiSlots = Boolean(dialog.querySelector('#nfdFntAscii')?.checked);
                if (fontWidth === null || fontHeight === null) {
                    return { error: t('nfd_err_range') };
                }
                spec = { kind: 'fnt', format, fontWidth, fontHeight, includeAsciiSlots };
            } else if (normKind === 'binary') {
                const sizeBytes = _nfdParseIntInRange(dialog.querySelector('#nfdBinSize')?.value, 0, 16777216);
                const fillRaw = String(dialog.querySelector('#nfdBinFill')?.value || '').trim();
                if (sizeBytes === null || !_NFD_HEX_BYTE_RE.test(fillRaw)) {
                    return { error: t('nfd_err_range') };
                }
                const fillByte = Number.parseInt(fillRaw, 16);
                spec = { kind: 'binary', sizeBytes, fillByte };
            }

            const conflictPolicy = conflictSel ? conflictSel.value : 'rename';
            return {
                error: null,
                payload: {
                    fileName: finalName,
                    conflictPolicy,
                    spec
                }
            };
        };

        const validate = () => {
            syncTmpRows();
            const res = buildPayloadOrError();
            if (res.error) {
                errEl.textContent = res.error;
                btnOk.disabled = true;
                return null;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return res.payload;
        };

        const submit = () => {
            const payload = validate();
            if (!payload) return;
            finish(payload);
        };

        if (extSel) {
            extSel.addEventListener('change', () => {
                if (extSel.value && extSel.value !== 'custom') {
                    const fallbackStem = _dlgSplitStemExt(meta.defaultName).stem || 'new_file';
                    nameInput.value = _nfdSwapExt(nameInput.value, extSel.value, fallbackStem);
                }
                validate();
            });
        }

        if (normKind === 'image') {
            const imgFmt = dialog.querySelector('#nfdImgFmt');
            if (imgFmt) {
                imgFmt.addEventListener('change', () => {
                    nameInput.value = _nfdSwapExt(nameInput.value, `.${imgFmt.value}`, 'new_image');
                    validate();
                });
            }
        }

        if (normKind === 'audio' && !inBag) {
            const audFmt = dialog.querySelector('#nfdAudFmt');
            if (audFmt) {
                audFmt.addEventListener('change', () => {
                    const nextExt = audFmt.value === 'aud_ima' ? '.aud' : '.wav';
                    nameInput.value = _nfdSwapExt(nameInput.value, nextExt, 'new_sound');
                    validate();
                });
            }
        }

        if (normKind === 'tmp') {
            const tmpVar = dialog.querySelector('#nfdTmpVar');
            const cellWIn = dialog.querySelector('#nfdTmpCellW');
            const cellHIn = dialog.querySelector('#nfdTmpCellH');
            if (tmpVar) {
                tmpVar.addEventListener('change', validate);
            }
            if (cellWIn && cellHIn) {
                const syncHeightFromWidth = () => {
                    const w = _nfdParseIntInRange(cellWIn.value, 4, 4096);
                    if (w !== null && (w % 4) === 0) {
                        cellHIn.value = String(w / 2);
                    }
                };
                const syncWidthFromHeight = () => {
                    const h = _nfdParseIntInRange(cellHIn.value, 2, 2048);
                    if (h !== null && (h % 2) === 0) {
                        cellWIn.value = String(h * 2);
                    }
                };
                cellWIn.addEventListener('input', syncHeightFromWidth);
                cellWIn.addEventListener('change', syncHeightFromWidth);
                cellHIn.addEventListener('input', syncWidthFromHeight);
                cellHIn.addEventListener('change', syncWidthFromHeight);
            }
        }

        nameInput.addEventListener('input', () => {
            syncExtDropdownFromName();
            validate();
        });

        dialog.querySelectorAll('input, select').forEach((el) => {
            if (el !== nameInput) {
                el.addEventListener('input', validate);
                el.addEventListener('change', validate);
            }
            if (el.tagName === 'INPUT') {
                el.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        submit();
                    }
                });
            }
        });

        btnCancel.addEventListener('click', () => finish(null));
        btnOk.addEventListener('click', submit);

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
