/**
 * Advanced MIX Editor — CSF String Table Creator, Import, Export,
 * Conflict Audit, Find/Replace & Batch Rename, Diff & Modal Editor Dialogs
 */

import { ICONS, CSF_EXTENSIONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import {
    cloneLocation,
    isMixLocation,
    isBagLocation,
    normalizePathKey
} from '../core/state.js';
import { escapeHtml, refreshTooltips, showNotification } from '../core/ui.js';
import { t } from '../i18n/index.js';
import {
    _dlgValidateFileName,
    _dlgSplitStemExt,
    _dlgMountDialog,
    _dlgRunModal,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from './dialog_base.js';

const _CSFD_LANG_NEUTRAL = 0xFFFFFFFF;
const _CSFD_LANGUAGES = [
    { id: _CSFD_LANG_NEUTRAL, key: 'csf_dlg_lang_neutral' },
    { id: 0, key: 'csf_dlg_lang_en_us' },
    { id: 1, key: 'csf_dlg_lang_en_uk' },
    { id: 2, key: 'csf_dlg_lang_de' },
    { id: 3, key: 'csf_dlg_lang_fr' },
    { id: 4, key: 'csf_dlg_lang_es' },
    { id: 5, key: 'csf_dlg_lang_it' },
    { id: 6, key: 'csf_dlg_lang_ja' },
    { id: 7, key: 'csf_dlg_lang_jabber' },
    { id: 8, key: 'csf_dlg_lang_ko' },
    { id: 9, key: 'csf_dlg_lang_zh' }
];
const _CSFD_KNOWN_LANG_IDS = new Set(_CSFD_LANGUAGES.map((l) => l.id >>> 0));

const _CSFD_FORMATS = [
    { id: 'csf', ext: '.csf', key: 'csf_dlg_fmt_csf', hintKey: 'csf_dlg_fmt_hint_csf' },
    { id: 'txt', ext: '.txt', key: 'csf_dlg_fmt_txt', hintKey: 'csf_dlg_fmt_hint_txt' },
    { id: 'keysTxt', ext: '.txt', key: 'csf_dlg_fmt_keys_txt', hintKey: 'csf_dlg_fmt_hint_keys_txt' },
    { id: 'csv', ext: '.csv', key: 'csf_dlg_fmt_csv', hintKey: 'csf_dlg_fmt_hint_csv' },
    { id: 'tsv', ext: '.tsv', key: 'csf_dlg_fmt_tsv', hintKey: 'csf_dlg_fmt_hint_tsv' },
    { id: 'json', ext: '.json', key: 'csf_dlg_fmt_json', hintKey: 'csf_dlg_fmt_hint_json' },
    { id: 'str', ext: '.str', key: 'csf_dlg_fmt_str', hintKey: 'csf_dlg_fmt_hint_str' }
];

const _CSFD_CP1252_EXTRA = new Set([
    0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030,
    0x0160, 0x2039, 0x0152, 0x017D, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022,
    0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x017E, 0x0178
]);

const _CSFD_TABLE_CHUNK = 300;
const _CSFD_PREVIEW_CAP = 150;
const _CSFD_PAGE_SIZES = [50, 100, 250, 500];

/* ==========================================================================
   PRIVATE HELPERS (_csfd*)
   ========================================================================== */

function _csfdSafeDest(loc) {
    if (!loc) return null;
    if (isBagLocation(loc)) return loc.parent || null;
    return loc;
}

function _csfdIcon(name, fallback = '') {
    if (ICONS && ICONS[name]) return ICONS[name];
    if (fallback && ICONS && ICONS[fallback]) return ICONS[fallback];
    return '';
}

function _csfdJoinDiskPath(dir, name) {
    const d = String(dir || '').replace(/[\\/]+$/, '');
    const n = String(name || '').replace(/^[\\/]+/, '');
    if (!d) return n;
    const sep = d.includes('\\') || !d.includes('/') ? '\\' : '/';
    return `${d}${sep}${n}`;
}

function _csfdEnsureExt(fileName, ext) {
    const trimmed = String(fileName || '').trim();
    if (!ext) return trimmed;
    return trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? trimmed : `${trimmed}${ext}`;
}

function _csfdSwapExt(fileName, ext, fallbackStem = 'stringtable') {
    const { stem } = _dlgSplitStemExt(String(fileName || '').trim());
    return `${stem || fallbackStem}${ext}`;
}

function _csfdFormatLabel(fmtId) {
    const found = _CSFD_FORMATS.find((f) => f.id === fmtId);
    return found ? t(found.key) : String(fmtId || '');
}

function _csfdRenderLangOptions(selectedId = 0) {
    const u32 = Number(selectedId) >>> 0;
    const isKnown = _CSFD_KNOWN_LANG_IDS.has(u32);
    const opts = _CSFD_LANGUAGES.map(
        (l) => `<option value="${l.id >>> 0}" ${(isKnown && (l.id >>> 0) === u32) ? 'selected' : ''}>${escapeHtml(t(l.key))}</option>`
    );
    opts.push(`<option value="custom" ${isKnown ? '' : 'selected'}>${escapeHtml(t('csf_dlg_lang_custom'))}</option>`);
    return opts.join('');
}

function _csfdParseLangId(selVal, customRaw) {
    if (selVal !== 'custom') {
        return (Number(selVal) >>> 0);
    }
    const raw = String(customRaw ?? '').trim();
    if (!raw || !/^-?\d+$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < -2147483648 || n > 4294967295) return null;
    return (n >>> 0);
}

function _csfdFormatLangCustomDisplay(u32) {
    const v = Number(u32) >>> 0;
    return v === _CSFD_LANG_NEUTRAL ? '-1' : String(v);
}

function _csfdNormalizeExtra(extra) {
    if (extra === null || extra === undefined) return null;
    const s = String(extra);
    return s.length > 0 ? s : null;
}

function _csfdCloneLabels(labels) {
    if (!Array.isArray(labels)) return [];
    return labels.map((lbl) => ({
        name: String((lbl && lbl.name) ?? ''),
        strings: Array.isArray(lbl && lbl.strings)
            ? lbl.strings.map((st) => ({
                value: String((st && st.value) ?? ''),
                extra: _csfdNormalizeExtra(st && st.extra)
            }))
            : []
    }));
}

function _csfdIsCp1252CodePoint(cp) {
    if (cp <= 0x007F) return true;
    if (cp >= 0x00A0 && cp <= 0x00FF) return true;
    return _CSFD_CP1252_EXTRA.has(cp);
}

function _csfdFindBadCp1252Chars(str) {
    const s = String(str ?? '');
    const seen = new Set();
    const out = [];
    for (const ch of s) {
        const cp = ch.codePointAt(0);
        if (!_csfdIsCp1252CodePoint(cp) && !seen.has(ch)) {
            seen.add(ch);
            out.push(ch);
        }
    }
    return out;
}

function _csfdSanitizeCp1252(str) {
    const s = String(str ?? '');
    let out = '';
    for (const ch of s) {
        out += _csfdIsCp1252CodePoint(ch.codePointAt(0)) ? ch : '?';
    }
    return out;
}

function _csfdFormatSingleLine(str, maxLen = 140) {
    const one = String(str ?? '').replace(/\r\n|\r|\n/g, ' ↵ ');
    if (one.length <= maxLen) return one;
    return `${one.slice(0, maxLen - 1)}…`;
}

function _csfdSanitizeTsvCell(v) {
    return String(v ?? '').replace(/\r\n|\r|\n/g, '\\n').replace(/\t/g, ' ');
}

function _csfdEscapeRegex(lit) {
    return String(lit || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _csfdBuildRegex(pattern, { isRegex = false, caseSensitive = false, wholeMatch = false, global = true } = {}) {
    const raw = String(pattern ?? '');
    if (!raw) return { regex: null, error: null };
    const body = isRegex ? raw : _csfdEscapeRegex(raw);
    const wrapped = wholeMatch ? `^(?:${body})$` : body;
    const flags = `${global ? 'g' : ''}${caseSensitive ? '' : 'i'}`;
    try {
        return { regex: new RegExp(wrapped, flags), error: null };
    } catch (err) {
        return { regex: null, error: (err && err.message) ? err.message : t('csf_dlg_err_regex') };
    }
}

function _csfdReplaceWithRegex(text, regex, replacement, literalReplace = false) {
    const src = String(text ?? '');
    const rx = new RegExp(regex.source, regex.flags);
    let matches = 0;
    const out = src.replace(rx, (...args) => {
        matches++;
        if (literalReplace) return replacement;
        const matchStr = args[0];
        const offset = args[args.length - 2];
        const full = args[args.length - 1];
        const groups = args.slice(1, args.length - 2);
        return String(replacement ?? '').replace(/\$([$&`']|\d{1,2})/g, (tok, code) => {
            if (code === '$') return '$';
            if (code === '&') return matchStr;
            if (code === '`') return full.slice(0, offset);
            if (code === "'") return full.slice(offset + matchStr.length);
            const idx = Number(code) - 1;
            return (idx >= 0 && idx < groups.length && groups[idx] !== undefined) ? groups[idx] : '';
        });
    });
    return { text: out, matches, changed: matches > 0 && out !== src };
}

function _csfdBuildTarget(pane, entry) {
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
        path: _csfdJoinDiskPath(pane.location.path, entry.name)
    };
}

function _csfdTargetKey(target) {
    if (!target || typeof target !== 'object') return '';
    if (target.kind === 'mixEntry') {
        const root = normalizePathKey(target.rootPath);
        const chain = Array.isArray(target.nestedChain)
            ? target.nestedChain.map((s) => `${Number(s.id) >>> 0}`).join('/')
            : '';
        return `mix:${root}::${chain}#${Number(target.entryId) >>> 0}`;
    }
    if (target.kind === 'bagEntry') {
        return `bag:${normalizePathKey(target.bagName)}#${String(target.entryName || '').toLowerCase()}`;
    }
    return `disk:${normalizePathKey(target.path)}`;
}

function _csfdIsCsfEntry(entry) {
    if (!entry || entry.isDir) return false;
    const ft = String(entry.fileType || '').toUpperCase();
    if (ft === 'CSF') return true;
    const name = String(entry.name || '');
    const dot = name.lastIndexOf('.');
    if (dot < 0) return false;
    const ext = name.slice(dot + 1).toLowerCase();
    return CSF_EXTENSIONS ? CSF_EXTENSIONS.has(ext) : ext === 'csf';
}

function _csfdCollectPaneCsfSources(pane, partnerPane, currentTargetKey = '') {
    const normCur = String(currentTargetKey || '').trim().toLowerCase();
    const seen = new Set();
    const out = [];

    const scanPane = (p, scopeLabel) => {
        if (!p || !p.location || !Array.isArray(p.entries)) return;
        const containerName = isMixLocation(p.location)
            ? (String(p.location.rootPath || '').split(/[\\/]/).pop() || 'MIX')
            : (String(p.location.path || '').split(/[\\/]/).pop() || '');
        for (let i = 0; i < p.entries.length; i++) {
            const e = p.entries[i];
            if (!_csfdIsCsfEntry(e)) continue;
            const target = _csfdBuildTarget(p, e);
            if (!target) continue;
            const key = _csfdTargetKey(target);
            const lowKey = key.toLowerCase();
            if (seen.has(lowKey)) continue;
            if (normCur && lowKey === normCur) continue;
            seen.add(lowKey);
            out.push({
                id: `pane_${out.length}`,
                name: String(e.name || ''),
                scopeLabel,
                containerName,
                displayLabel: containerName
                    ? `${e.name} — ${scopeLabel} (${containerName})`
                    : `${e.name} — ${scopeLabel}`,
                target
            });
        }
    };

    scanPane(pane, t('csf_dlg_src_active_pane'));
    scanPane(partnerPane, t('csf_dlg_src_partner_pane'));
    return out;
}

function _csfdExtractCategory(labelName) {
    const s = String(labelName || '').trim();
    if (!s) return '';
    const colon = s.indexOf(':');
    const under = s.indexOf('_');
    let cut = -1;
    if (colon > 0 && under > 0) cut = Math.min(colon, under);
    else if (colon > 0) cut = colon;
    else if (under > 0) cut = under;
    if (cut <= 0 || cut > 24) return '';
    return s.slice(0, cut).toUpperCase();
}

function _csfdAuditLabels(labels) {
    const list = Array.isArray(labels) ? labels : [];
    const exactMap = new Map();
    const lowerMap = new Map();
    const emptyOrPadded = [];
    const badCp1252 = [];
    const multiString = [];
    const zeroString = [];
    const emptyValue = [];
    const rowFlags = list.map(() => ({
        exactDup: false,
        caseDup: false,
        badName: false,
        badCp1252: false,
        multi: false,
        zero: false,
        emptyVal: false,
        hasConflict: false
    }));

    for (let i = 0; i < list.length; i++) {
        const lbl = list[i] || { name: '', strings: [] };
        const name = String(lbl.name ?? '');
        const trimmed = name.trim();
        const strs = Array.isArray(lbl.strings) ? lbl.strings : [];

        if (trimmed.length === 0) {
            emptyOrPadded.push({ index: i, name, kind: 'empty' });
            rowFlags[i].badName = true;
            rowFlags[i].hasConflict = true;
        } else {
            if (name !== trimmed) {
                emptyOrPadded.push({ index: i, name, kind: 'padded' });
                rowFlags[i].badName = true;
                rowFlags[i].hasConflict = true;
            }
            if (!exactMap.has(name)) exactMap.set(name, []);
            exactMap.get(name).push(i);

            const low = name.toLowerCase();
            if (!lowerMap.has(low)) lowerMap.set(low, []);
            lowerMap.get(low).push(i);
        }

        const badLbl = _csfdFindBadCp1252Chars(name);
        if (badLbl.length > 0) {
            badCp1252.push({ index: i, name, field: 'label', stringIndex: -1, chars: badLbl });
            rowFlags[i].badCp1252 = true;
            rowFlags[i].hasConflict = true;
        }

        if (strs.length === 0) {
            zeroString.push({ index: i, name });
            rowFlags[i].zero = true;
        } else if (strs.length > 1) {
            multiString.push({ index: i, name, count: strs.length });
            rowFlags[i].multi = true;
        }

        for (let s = 0; s < strs.length; s++) {
            const st = strs[s] || { value: '', extra: null };
            if (String(st.value ?? '').length === 0) {
                emptyValue.push({ index: i, name, stringIndex: s });
                rowFlags[i].emptyVal = true;
            }
            const extra = _csfdNormalizeExtra(st.extra);
            if (extra) {
                const badSnd = _csfdFindBadCp1252Chars(extra);
                if (badSnd.length > 0) {
                    badCp1252.push({ index: i, name, field: 'sound', stringIndex: s, chars: badSnd });
                    rowFlags[i].badCp1252 = true;
                    rowFlags[i].hasConflict = true;
                }
            }
        }
    }

    const exactDupGroups = [];
    for (const [key, indices] of exactMap.entries()) {
        if (indices.length > 1) {
            exactDupGroups.push({ key, indices });
            for (const idx of indices) {
                rowFlags[idx].exactDup = true;
                rowFlags[idx].hasConflict = true;
            }
        }
    }

    const caseDupGroups = [];
    for (const [keyLower, indices] of lowerMap.entries()) {
        if (indices.length > 1) {
            const distinctNames = Array.from(new Set(indices.map((idx) => String(list[idx].name ?? ''))));
            if (distinctNames.length > 1) {
                caseDupGroups.push({ keyLower, names: distinctNames, indices });
                for (const idx of indices) {
                    rowFlags[idx].caseDup = true;
                    rowFlags[idx].hasConflict = true;
                }
            }
        }
    }

    const issueCount = exactDupGroups.length + caseDupGroups.length + emptyOrPadded.length + badCp1252.length;
    return {
        exactDupGroups,
        caseDupGroups,
        emptyOrPadded,
        badCp1252,
        multiString,
        zeroString,
        emptyValue,
        rowFlags,
        issueCount
    };
}

function _csfdNextUniqueName(baseName, usedLowerSet) {
    const clean = String(baseName || 'LABEL');
    let n = 2;
    while (n < 1000000) {
        const candidate = `${clean}_${n}`;
        if (!usedLowerSet.has(candidate.toLowerCase())) {
            usedLowerSet.add(candidate.toLowerCase());
            return candidate;
        }
        n++;
    }
    return `${clean}_${Date.now()}`;
}

async function _csfdCopyToClipboard(text, hostEl = null) {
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
        const mount = (hostEl && hostEl.isConnected) ? hostEl : document.body;
        mount.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        mount.removeChild(ta);
        return !!ok;
    } catch (_) {
        return false;
    }
}

function _csfdDescribeCsfStrings(value, extra) {
    const vText = value === null || value === undefined ? '' : _csfdFormatSingleLine(value, 130);
    const eText = _csfdNormalizeExtra(extra);
    const main = value === null || value === undefined
        ? '<span style="color:var(--text-muted); opacity:0.55;">—</span>'
        : (vText.length > 0 ? escapeHtml(vText) : `<em style="color:var(--text-muted);">${escapeHtml(t('csf_dlg_empty_str'))}</em>`);
    const snd = eText
        ? ` <span class="shp-viewer-badge" style="font-size:9px; color:#7dd3fc; border-color:rgba(56,189,248,0.45); background:rgba(56,189,248,0.1);">${escapeHtml(eText)}</span>`
        : '';
    return `${main}${snd}`;
}

/* ==========================================================================
   CREATE NEW CSF STRING TABLE DIALOG
   ========================================================================== */

export function showCreateCsfDialog({
    defaultDestLocation = null,
    partnerLocation = null,
    defaultName = 'stringtable01.csf'
} = {}) {
    const safeDest = _csfdSafeDest(defaultDestLocation);
    const safePartner = _csfdSafeDest(partnerLocation);
    const initName = _csfdEnsureExt(String(defaultName || 'stringtable01.csf').trim() || 'stringtable01.csf', '.csf');

    const dialog = _dlgMountDialog({
        title: t('csf_dlg_create_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            ${_dlgRenderDestPickerHtml('csfdCr', safeDest, safePartner)}
            <div class="form-row">
                <label class="form-label" for="csfdCrName">${escapeHtml(t('dlg_media_filename'))}</label>
                <div class="form-control">
                    <input type="text" id="csfdCrName" class="input-dark mono" value="${escapeHtml(initName)}" placeholder="stringtable01.csf" autocomplete="off" spellcheck="false" data-tooltip="${escapeHtml(t('tt_csf_dlg_create_name'))}">
                </div>
            </div>
            <div class="vxl-dlg-card csf-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('csf_dlg_create_sec_header'))}</div>
                <div class="vxl-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="csfdCrVer">${escapeHtml(t('csf_dlg_version_label'))}</label>
                        <select id="csfdCrVer" class="select-dark" data-tooltip="${escapeHtml(t('tt_csf_dlg_version'))}">
                            <option value="3" selected>${escapeHtml(t('csf_dlg_ver_3'))}</option>
                            <option value="2">${escapeHtml(t('csf_dlg_ver_2'))}</option>
                        </select>
                    </div>
                    <div class="form-field-stack">
                        <label for="csfdCrLang">${escapeHtml(t('csf_dlg_lang_label'))}</label>
                        <select id="csfdCrLang" class="select-dark" data-tooltip="${escapeHtml(t('tt_csf_dlg_language'))}">${_csfdRenderLangOptions(0)}</select>
                    </div>
                </div>
                <div class="form-row" id="csfdCrLangCustomRow" style="display:none;">
                    <label class="form-label" for="csfdCrLangCustom">${escapeHtml(t('csf_dlg_lang_custom_id'))}</label>
                    <div class="form-control">
                        <input type="number" id="csfdCrLangCustom" class="input-dark mono" style="width:150px;" step="1" min="-2147483648" max="4294967295" value="0">
                    </div>
                </div>
            </div>
            <div class="vxl-dlg-card csf-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('csf_dlg_create_sec_seed'))}</div>
                <div class="shp-dlg-inline" style="justify-content:space-between;">
                    <span class="dlg-checkbox-hint">${escapeHtml(t('csf_dlg_create_seed_hint'))}</span>
                    <div class="shp-dlg-inline">
                        <button type="button" class="btn btn-sm" id="csfdCrPickSeed" data-tooltip="${escapeHtml(t('tt_csf_dlg_seed_browse'))}">${_csfdIcon('folder')}<span>${escapeHtml(t('dlg_prof_browse'))}</span></button>
                        <button type="button" class="btn btn-sm btn-cancel" id="csfdCrClearSeed" style="display:none;">${escapeHtml(t('csf_dlg_btn_clear'))}</button>
                    </div>
                </div>
                <div class="dialog-path-pill" id="csfdCrSeedPreview">${escapeHtml(t('csf_dlg_create_seed_none'))}</div>
            </div>
            <div class="dialog-error-msg" id="csfdCrErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('csf_dlg_create_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const nameInput = dialog.querySelector('#csfdCrName');
        const verSel = dialog.querySelector('#csfdCrVer');
        const langSel = dialog.querySelector('#csfdCrLang');
        const langCustomRow = dialog.querySelector('#csfdCrLangCustomRow');
        const langCustomInput = dialog.querySelector('#csfdCrLangCustom');
        const pickSeedBtn = dialog.querySelector('#csfdCrPickSeed');
        const clearSeedBtn = dialog.querySelector('#csfdCrClearSeed');
        const seedPreview = dialog.querySelector('#csfdCrSeedPreview');
        const errEl = dialog.querySelector('#csfdCrErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let seedImportPath = null;
        let getDest = () => safeDest;

        const syncSeed = () => {
            seedPreview.textContent = seedImportPath || t('csf_dlg_create_seed_none');
            seedPreview.setAttribute('data-tooltip', seedImportPath || '');
            clearSeedBtn.style.display = seedImportPath ? 'inline-flex' : 'none';
        };

        const validate = () => {
            const destLoc = getDest();
            langCustomRow.style.display = langSel.value === 'custom' ? 'flex' : 'none';

            if (!destLoc) {
                errEl.textContent = t('dlg_media_err_no_dest');
                btnOk.disabled = true;
                return false;
            }
            const nameErr = _dlgValidateFileName(nameInput.value, { isMixEntry: isMixLocation(destLoc) });
            if (nameErr) {
                errEl.textContent = nameErr;
                btnOk.disabled = true;
                return false;
            }
            if (_csfdParseLangId(langSel.value, langCustomInput.value) === null) {
                errEl.textContent = t('csf_dlg_err_lang_id');
                btnOk.disabled = true;
                return false;
            }
            errEl.textContent = '';
            btnOk.disabled = false;
            return true;
        };

        getDest = _dlgBindDestPicker(dialog, 'csfdCr', safeDest, safePartner, validate);

        pickSeedBtn.addEventListener('click', async () => {
            try {
                const picked = await api.csfPickImportFile();
                if (picked) {
                    seedImportPath = String(picked);
                    syncSeed();
                }
            } catch (err) {
                errEl.textContent = (err && err.message) ? err.message : t('vxl_dlg_hva_err_picker');
            }
        });

        clearSeedBtn.addEventListener('click', () => {
            seedImportPath = null;
            syncSeed();
        });

        [nameInput, langSel, langCustomInput].forEach((el) => {
            el.addEventListener('input', validate);
            el.addEventListener('change', validate);
        });

        const submit = () => {
            if (!validate()) return;
            const languageId = _csfdParseLangId(langSel.value, langCustomInput.value);
            const rawName = String(nameInput.value || '').trim();
            const fileName = rawName.includes('.') ? rawName : _csfdEnsureExt(rawName, '.csf');
            finish({
                destLocation: getDest(),
                fileName,
                version: Number(verSel.value) === 2 ? 2 : 3,
                languageId: languageId === null ? 0 : languageId,
                seedImportPath: seedImportPath || null
            });
        };

        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            }
        });
        btnOk.addEventListener('click', submit);
        btnCancel.addEventListener('click', () => finish(null));

        syncSeed();
        requestAnimationFrame(() => {
            nameInput.focus();
            const { stem } = _dlgSplitStemExt(nameInput.value);
            nameInput.setSelectionRange(0, stem.length);
            validate();
        });
    });
}

/* ==========================================================================
   IMPORT / MERGE INTO CSF DIALOG (DISK OR PANE/PARTNER .CSF + DIFF PREVIEW)
   ========================================================================== */

export function showCsfImportDialog({
    currentLabels = [],
    pane = null,
    partnerPane = null,
    currentTargetKey = ''
} = {}) {
    const paneSources = _csfdCollectPaneCsfSources(pane, partnerPane, currentTargetKey);
    const paneOptsHtml = [
        `<option value="">${escapeHtml(paneSources.length > 0 ? t('csf_dlg_pick_pane_ph') : t('csf_dlg_pick_pane_empty'))}</option>`,
        ...paneSources.map((s) => `<option value="${s.id}">${escapeHtml(s.displayLabel)}</option>`)
    ].join('');

    const fmtOverrideOpts = [
        `<option value="auto" selected>${escapeHtml(t('csf_dlg_imp_fmt_auto'))}</option>`,
        ..._CSFD_FORMATS.map((f) => `<option value="${f.id}">${escapeHtml(t(f.key))}</option>`)
    ].join('');

    const dialog = _dlgMountDialog({
        title: t('csf_dlg_imp_title'),
        dialogClass: 'dialog-wide csf-wide-dialog',
        bodyHtml: `
            <div class="vxl-dlg-card csf-dlg-card">
                <div class="shp-dlg-inline" style="gap:8px;">
                    <button type="button" class="btn btn-sm btn-primary" id="csfdImpBrowse" data-tooltip="${escapeHtml(t('tt_csf_dlg_imp_browse'))}">${_csfdIcon('folder')}<span>${escapeHtml(t('csf_dlg_imp_btn_disk'))}</span></button>
                    <select id="csfdImpPaneSel" class="select-dark" style="flex:1; min-width:200px;" ${paneSources.length === 0 ? 'disabled' : ''} data-tooltip="${escapeHtml(t('tt_csf_dlg_pick_pane'))}">${paneOptsHtml}</select>
                    <span class="shp-viewer-badge shp-viewer-badge-fmt" id="csfdImpFmtBadge" hidden></span>
                </div>
                <div class="dialog-path-pill" id="csfdImpSrcPill">${escapeHtml(t('csf_dlg_imp_no_source'))}</div>
                <div class="vxl-dlg-grid-3">
                    <div class="form-field-stack">
                        <label for="csfdImpFmtSel">${escapeHtml(t('csf_dlg_imp_fmt_override'))}</label>
                        <select id="csfdImpFmtSel" class="select-dark">${fmtOverrideOpts}</select>
                    </div>
                    <div class="form-field-stack">
                        <label for="csfdImpContent">${escapeHtml(t('csf_dlg_imp_content_mode'))}</label>
                        <select id="csfdImpContent" class="select-dark" data-tooltip="${escapeHtml(t('tt_csf_dlg_imp_content'))}">
                            <option value="all" selected>${escapeHtml(t('csf_dlg_imp_mode_all'))}</option>
                            <option value="keys">${escapeHtml(t('csf_dlg_imp_mode_keys'))}</option>
                            <option value="text">${escapeHtml(t('csf_dlg_imp_mode_text'))}</option>
                            <option value="sound">${escapeHtml(t('csf_dlg_imp_mode_sound'))}</option>
                        </select>
                    </div>
                    <div class="form-field-stack">
                        <label for="csfdImpConflict">${escapeHtml(t('csf_dlg_imp_conflict_mode'))}</label>
                        <select id="csfdImpConflict" class="select-dark" data-tooltip="${escapeHtml(t('tt_csf_dlg_imp_conflict'))}">
                            <option value="overwrite" selected>${escapeHtml(t('csf_dlg_imp_pol_overwrite'))}</option>
                            <option value="skip">${escapeHtml(t('csf_dlg_imp_pol_skip'))}</option>
                            <option value="rename">${escapeHtml(t('csf_dlg_imp_pol_rename'))}</option>
                            <option value="keepDuplicate">${escapeHtml(t('csf_dlg_imp_pol_keep_dup'))}</option>
                        </select>
                    </div>
                </div>
            </div>

            <div class="dialog-warning-box" id="csfdImpDupWarn" style="display:none;"></div>
            <div class="dialog-warning-box" id="csfdImpWarnBox" style="display:none;"></div>

            <div class="vxl-audit-toolbar" id="csfdImpStatsRow" style="display:none;">
                <div class="vxl-audit-filters" role="group">
                    <button type="button" class="vxl-audit-filter-btn active" data-csfd-imp-flt="all"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-imp-flt="new"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-imp-flt="changed"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-imp-flt="identical"></button>
                </div>
                <input type="text" id="csfdImpSearch" class="input-dark" style="flex:1; min-width:150px; height:25px; padding:2px 8px; font-size:11.5px;" placeholder="${escapeHtml(t('csf_search_ph'))}" autocomplete="off" spellcheck="false">
            </div>

            <div class="shp-dlg-inline" id="csfdImpQuickBar" style="display:none; gap:5px;">
                <span style="font-size:11px; color:var(--text-muted);">${escapeHtml(t('csf_dlg_quick_select'))}</span>
                <button type="button" class="suffix-chip-btn" data-csfd-imp-sel="new">${escapeHtml(t('csf_dlg_sel_new_only'))}</button>
                <button type="button" class="suffix-chip-btn" data-csfd-imp-sel="conflicts">${escapeHtml(t('csf_dlg_sel_conflicts_only'))}</button>
                <button type="button" class="suffix-chip-btn" data-csfd-imp-sel="changed">${escapeHtml(t('csf_dlg_sel_changed_only'))}</button>
                <button type="button" class="suffix-chip-btn" data-csfd-imp-sel="all">${escapeHtml(t('vxl_dlg_geo_select_all'))}</button>
                <button type="button" class="suffix-chip-btn" data-csfd-imp-sel="none">${escapeHtml(t('csf_dlg_sel_none'))}</button>
                <span class="vxl-audit-summary" id="csfdImpSelCount" style="margin-left:auto;"></span>
            </div>

            <div class="vxl-audit-table-wrap csf-diff-wrap" style="max-height:310px;">
                <table class="vxl-audit-table csf-diff-table">
                    <thead>
                        <tr>
                            <th style="width:28px; text-align:center;"><input type="checkbox" id="csfdImpHeadChk" style="accent-color:var(--accent); margin:0;" aria-label="${escapeHtml(t('vxl_dlg_geo_select_all'))}"></th>
                            <th style="width:88px;">${escapeHtml(t('csf_dlg_col_status'))}</th>
                            <th style="width:24%;">${escapeHtml(t('csf_col_label'))}</th>
                            <th>${escapeHtml(t('csf_dlg_imp_col_current'))}</th>
                            <th>${escapeHtml(t('csf_dlg_imp_col_imported'))}</th>
                        </tr>
                    </thead>
                    <tbody id="csfdImpBody">
                        <tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(t('csf_dlg_imp_pick_prompt'))}</td></tr>
                    </tbody>
                </table>
            </div>
            <div class="mix-viewer-more-wrap" id="csfdImpMoreWrap" hidden>
                <button type="button" class="mix-viewer-more-btn" id="csfdImpMoreBtn"></button>
            </div>
            <div class="dialog-error-msg" id="csfdImpErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk" disabled>${escapeHtml(t('csf_dlg_imp_ok', { count: 0 }))}</button>
        `
    });
    dialog.style.width = 'min(980px, 94vw)';
    dialog.style.maxWidth = '96vw';

    return _dlgRunModal(dialog, null, (finish) => {
        const browseBtn = dialog.querySelector('#csfdImpBrowse');
        const paneSel = dialog.querySelector('#csfdImpPaneSel');
        const fmtBadge = dialog.querySelector('#csfdImpFmtBadge');
        const srcPill = dialog.querySelector('#csfdImpSrcPill');
        const fmtSel = dialog.querySelector('#csfdImpFmtSel');
        const contentSel = dialog.querySelector('#csfdImpContent');
        const conflictSel = dialog.querySelector('#csfdImpConflict');
        const dupWarn = dialog.querySelector('#csfdImpDupWarn');
        const warnBox = dialog.querySelector('#csfdImpWarnBox');
        const statsRow = dialog.querySelector('#csfdImpStatsRow');
        const filterBtns = Array.from(dialog.querySelectorAll('[data-csfd-imp-flt]'));
        const searchInput = dialog.querySelector('#csfdImpSearch');
        const quickBar = dialog.querySelector('#csfdImpQuickBar');
        const selCountEl = dialog.querySelector('#csfdImpSelCount');
        const headChk = dialog.querySelector('#csfdImpHeadChk');
        const bodyEl = dialog.querySelector('#csfdImpBody');
        const moreWrap = dialog.querySelector('#csfdImpMoreWrap');
        const moreBtn = dialog.querySelector('#csfdImpMoreBtn');
        const errEl = dialog.querySelector('#csfdImpErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let sourcePath = null;
        let sourceTarget = null;
        let sourceDesc = '';
        let preview = null;
        let selectedIdx = new Set();
        let statusFilter = 'all';
        let renderLimit = _CSFD_TABLE_CHUNK;
        let reqSeq = 0;
        let isLoading = false;

        const updateOkAndCount = () => {
            const count = selectedIdx.size;
            const total = preview && Array.isArray(preview.items) ? preview.items.length : 0;
            selCountEl.textContent = t('csf_dlg_selected_of', { selected: count, total });
            btnOk.textContent = t('csf_dlg_imp_ok', { count });
            btnOk.disabled = isLoading || !preview || count === 0;
        };

        const getFilteredIndices = () => {
            const items = preview && Array.isArray(preview.items) ? preview.items : [];
            const q = String(searchInput.value || '').trim().toLowerCase();
            const out = [];
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (statusFilter !== 'all' && it.status !== statusFilter) continue;
                if (q) {
                    const hit = String(it.key || '').toLowerCase().includes(q)
                        || String(it.currentValue || '').toLowerCase().includes(q)
                        || String(it.importedValue || '').toLowerCase().includes(q)
                        || String(it.currentExtra || '').toLowerCase().includes(q)
                        || String(it.importedExtra || '').toLowerCase().includes(q);
                    if (!hit) continue;
                }
                out.push(i);
            }
            return out;
        };

        const renderStatusPill = (it) => {
            let cls = 'vxl-audit-badge';
            let label = t('csf_dlg_st_identical');
            if (it.status === 'new') {
                cls += ' is-ok';
                label = t('csf_dlg_st_new');
            } else if (it.status === 'changed') {
                cls += ' is-warn';
                label = t('csf_dlg_st_changed');
            }
            const dupTag = Number(it.sourceDuplicateCount) > 1
                ? ` <span class="vxl-audit-badge is-error">×${Number(it.sourceDuplicateCount)}</span>`
                : '';
            return `<span class="${cls}">${escapeHtml(label)}</span>${dupTag}`;
        };

        const renderTable = () => {
            if (!preview || !Array.isArray(preview.items)) {
                bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(isLoading ? t('csf_dlg_imp_loading') : t('csf_dlg_imp_pick_prompt'))}</td></tr>`;
                moreWrap.hidden = true;
                headChk.checked = false;
                headChk.indeterminate = false;
                updateOkAndCount();
                return;
            }
            const items = preview.items;
            const visible = getFilteredIndices();
            if (visible.length === 0) {
                bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(t('csf_empty'))}</td></tr>`;
                moreWrap.hidden = true;
                headChk.checked = false;
                headChk.indeterminate = false;
                updateOkAndCount();
                return;
            }

            let checkedVis = 0;
            for (let i = 0; i < visible.length; i++) {
                if (selectedIdx.has(visible[i])) checkedVis++;
            }
            headChk.checked = checkedVis === visible.length;
            headChk.indeterminate = checkedVis > 0 && checkedVis < visible.length;

            const slice = visible.slice(0, renderLimit);
            bodyEl.innerHTML = slice.map((idx) => {
                const it = items[idx];
                const chk = selectedIdx.has(idx) ? 'checked' : '';
                return `
                    <tr data-imp-row="${idx}">
                        <td style="text-align:center;"><input type="checkbox" data-imp-chk="${idx}" ${chk} style="accent-color:var(--accent); margin:0;"></td>
                        <td style="white-space:nowrap;">${renderStatusPill(it)}</td>
                        <td class="csf-label-cell" style="font-weight:600; word-break:break-all;">${escapeHtml(it.key || '')}</td>
                        <td class="csf-val-cell" style="word-break:break-word;">${_csfdDescribeCsfStrings(it.currentValue, it.currentExtra)}</td>
                        <td class="csf-val-cell" style="word-break:break-word;">${_csfdDescribeCsfStrings(it.importedValue, it.importedExtra)}</td>
                    </tr>
                `;
            }).join('');

            const remaining = visible.length - slice.length;
            if (remaining > 0) {
                moreWrap.hidden = false;
                moreBtn.textContent = t('mxv_show_more', { remaining });
            } else {
                moreWrap.hidden = true;
            }
            updateOkAndCount();
        };

        const runPreview = async () => {
            if (!sourcePath && !sourceTarget) return;
            const mySeq = ++reqSeq;
            isLoading = true;
            errEl.textContent = '';
            srcPill.textContent = sourceDesc;
            srcPill.setAttribute('data-tooltip', sourceDesc);
            bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(t('csf_dlg_imp_loading'))}</td></tr>`;
            moreWrap.hidden = true;
            updateOkAndCount();

            try {
                const formatOverride = fmtSel.value === 'auto' ? null : fmtSel.value;
                const res = await api.csfPreviewImport({
                    currentLabels,
                    sourcePath: sourcePath || null,
                    sourceTarget: sourceTarget || null,
                    formatOverride,
                    contentMode: contentSel.value || 'all'
                });
                if (mySeq !== reqSeq) return;
                isLoading = false;
                preview = res || { items: [], warnings: [], sourceDuplicateKeys: [] };
                const items = Array.isArray(preview.items) ? preview.items : [];

                if (preview.detectedFormat) {
                    fmtBadge.textContent = _csfdFormatLabel(preview.detectedFormat);
                    fmtBadge.hidden = false;
                } else {
                    fmtBadge.hidden = true;
                }

                const dupKeys = Array.isArray(preview.sourceDuplicateKeys) ? preview.sourceDuplicateKeys : [];
                if (dupKeys.length > 0) {
                    const sample = dupKeys.slice(0, 6).join(', ') + (dupKeys.length > 6 ? ` (+${dupKeys.length - 6})` : '');
                    dupWarn.textContent = t('csf_dlg_imp_dup_warn', { count: dupKeys.length, sample });
                    dupWarn.style.display = 'block';
                } else {
                    dupWarn.style.display = 'none';
                }

                const warns = Array.isArray(preview.warnings) ? preview.warnings : [];
                if (warns.length > 0) {
                    warnBox.textContent = warns.slice(0, 4).join(' · ');
                    warnBox.style.display = 'block';
                } else {
                    warnBox.style.display = 'none';
                }

                const nNew = Number(preview.newCount) || items.filter((x) => x.status === 'new').length;
                const nChg = Number(preview.changedCount) || items.filter((x) => x.status === 'changed').length;
                const nSame = Number(preview.identicalCount) || items.filter((x) => x.status === 'identical').length;
                filterBtns.forEach((b) => {
                    const f = b.getAttribute('data-csfd-imp-flt');
                    if (f === 'all') b.textContent = `${t('vxl_dlg_geo_select_all')} (${items.length})`;
                    else if (f === 'new') b.textContent = `${t('csf_dlg_st_new')} (${nNew})`;
                    else if (f === 'changed') b.textContent = `${t('csf_dlg_st_changed')} (${nChg})`;
                    else if (f === 'identical') b.textContent = `${t('csf_dlg_st_identical')} (${nSame})`;
                });

                statsRow.style.display = 'flex';
                quickBar.style.display = 'flex';

                // Default selection: new + changed
                selectedIdx = new Set();
                for (let i = 0; i < items.length; i++) {
                    if (items[i].status === 'new' || items[i].status === 'changed') {
                        selectedIdx.add(i);
                    }
                }
                renderLimit = _CSFD_TABLE_CHUNK;
                renderTable();
            } catch (err) {
                if (mySeq !== reqSeq) return;
                isLoading = false;
                preview = null;
                selectedIdx.clear();
                fmtBadge.hidden = true;
                dupWarn.style.display = 'none';
                warnBox.style.display = 'none';
                statsRow.style.display = 'none';
                quickBar.style.display = 'none';
                errEl.textContent = (err && err.message) ? err.message : t('csf_dlg_imp_err_preview');
                renderTable();
            }
        };

        browseBtn.addEventListener('click', async () => {
            try {
                const picked = await api.csfPickImportFile();
                if (!picked) return;
                sourcePath = String(picked);
                sourceTarget = null;
                sourceDesc = sourcePath;
                paneSel.value = '';
                runPreview();
            } catch (err) {
                errEl.textContent = (err && err.message) ? err.message : t('vxl_dlg_hva_err_picker');
            }
        });

        paneSel.addEventListener('change', () => {
            const val = paneSel.value;
            if (!val) return;
            const found = paneSources.find((s) => s.id === val);
            if (!found) return;
            sourcePath = null;
            sourceTarget = found.target;
            sourceDesc = found.displayLabel;
            runPreview();
        });

        fmtSel.addEventListener('change', runPreview);
        contentSel.addEventListener('change', runPreview);

        filterBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                statusFilter = btn.getAttribute('data-csfd-imp-flt') || 'all';
                filterBtns.forEach((b) => b.classList.toggle('active', b === btn));
                renderLimit = _CSFD_TABLE_CHUNK;
                renderTable();
            });
        });

        let searchTimer = null;
        searchInput.addEventListener('input', () => {
            if (searchTimer) clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                searchTimer = null;
                renderLimit = _CSFD_TABLE_CHUNK;
                renderTable();
            }, 80);
        });

        dialog.querySelectorAll('[data-csfd-imp-sel]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (!preview || !Array.isArray(preview.items)) return;
                const mode = btn.getAttribute('data-csfd-imp-sel');
                selectedIdx.clear();
                const items = preview.items;
                for (let i = 0; i < items.length; i++) {
                    const st = items[i].status;
                    if (mode === 'all') selectedIdx.add(i);
                    else if (mode === 'new' && st === 'new') selectedIdx.add(i);
                    else if (mode === 'changed' && st === 'changed') selectedIdx.add(i);
                    else if (mode === 'conflicts' && (st === 'changed' || st === 'identical')) selectedIdx.add(i);
                }
                renderTable();
            });
        });

        headChk.addEventListener('change', () => {
            if (!preview || !Array.isArray(preview.items)) return;
            const visible = getFilteredIndices();
            if (headChk.checked) {
                for (let i = 0; i < visible.length; i++) selectedIdx.add(visible[i]);
            } else {
                for (let i = 0; i < visible.length; i++) selectedIdx.delete(visible[i]);
            }
            renderTable();
        });

        bodyEl.addEventListener('change', (e) => {
            const chk = e.target && e.target.closest ? e.target.closest('[data-imp-chk]') : null;
            if (!chk) return;
            const idx = Number(chk.getAttribute('data-imp-chk'));
            if (chk.checked) selectedIdx.add(idx);
            else selectedIdx.delete(idx);
            updateOkAndCount();
        });

        moreBtn.addEventListener('click', () => {
            renderLimit += _CSFD_TABLE_CHUNK;
            renderTable();
        });

        btnOk.addEventListener('click', () => {
            if (!preview || !Array.isArray(preview.items) || selectedIdx.size === 0) return;
            const chosen = [];
            for (let i = 0; i < preview.items.length; i++) {
                if (selectedIdx.has(i)) chosen.push(preview.items[i]);
            }
            finish({
                items: chosen,
                contentMode: contentSel.value || 'all',
                conflictPolicy: conflictSel.value || 'overwrite'
            });
        });
        btnCancel.addEventListener('click', () => finish(null));
    });
}

/* ==========================================================================
   EXPORT CSF STRING TABLE DIALOG (7 FORMATS + SCOPE + CLIPBOARD)
   ========================================================================== */

export function showCsfExportDialog({
    defaultName = 'stringtable.csf',
    totalCount = 0,
    filteredCount = 0,
    selectedCount = 0,
    onCopyClipboard = null
} = {}) {
    const nTotal = Math.max(0, Math.floor(Number(totalCount) || 0));
    const nFiltered = Math.max(0, Math.floor(Number(filteredCount) || 0));
    const nSelected = Math.max(0, Math.floor(Number(selectedCount) || 0));
    const defaultScope = nSelected > 0 ? 'selected' : 'all';
    const hasCopy = typeof onCopyClipboard === 'function';

    const fmtOpts = _CSFD_FORMATS.map(
        (f) => `<option value="${f.id}" ${f.id === 'txt' ? 'selected' : ''}>${escapeHtml(t(f.key))}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: t('csf_dlg_exp_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="vxl-dlg-card csf-dlg-card">
                <div class="form-row">
                    <label class="form-label" for="csfdExpFmt">${escapeHtml(t('dlg_conv_img_out_fmt'))}</label>
                    <div class="form-control">
                        <select id="csfdExpFmt" class="select-dark" data-tooltip="${escapeHtml(t('tt_csf_dlg_exp_fmt'))}">${fmtOpts}</select>
                    </div>
                </div>
                <div class="vxl-dlg-note" id="csfdExpHint"></div>
                <div class="form-row" id="csfdExpDelimRow" style="display:none;">
                    <label class="form-label" for="csfdExpDelim">${escapeHtml(t('csf_dlg_exp_csv_delim'))}</label>
                    <div class="form-control">
                        <select id="csfdExpDelim" class="select-dark">
                            <option value="," selected>${escapeHtml(t('csf_dlg_delim_comma'))}</option>
                            <option value=";">${escapeHtml(t('csf_dlg_delim_semicolon'))}</option>
                            <option value="&#9;">${escapeHtml(t('csf_dlg_delim_tab'))}</option>
                        </select>
                    </div>
                </div>
            </div>
            <div class="vxl-dlg-card csf-dlg-card">
                <div class="vxl-dlg-section-title">${escapeHtml(t('csf_dlg_scope_title'))}</div>
                <div class="vid-rate-radios">
                    <label class="vid-radio-pill">
                        <input type="radio" name="csfdExpScope" value="all" ${defaultScope === 'all' ? 'checked' : ''}>
                        <span>${escapeHtml(t('csf_dlg_scope_all', { count: nTotal }))}</span>
                    </label>
                    <label class="vid-radio-pill${nFiltered === 0 ? ' disabled' : ''}">
                        <input type="radio" name="csfdExpScope" value="filtered" ${defaultScope === 'filtered' ? 'checked' : ''} ${nFiltered === 0 ? 'disabled' : ''}>
                        <span>${escapeHtml(t('csf_dlg_scope_filtered', { count: nFiltered }))}</span>
                    </label>
                    <label class="vid-radio-pill${nSelected === 0 ? ' disabled' : ''}">
                        <input type="radio" name="csfdExpScope" value="selected" ${defaultScope === 'selected' ? 'checked' : ''} ${nSelected === 0 ? 'disabled' : ''}>
                        <span>${escapeHtml(t('csf_dlg_scope_selected', { count: nSelected }))}</span>
                    </label>
                </div>
            </div>
            <div class="dialog-error-msg" id="csfdExpErr"></div>
        `,
        footerHtml: `
            ${hasCopy ? `<button type="button" class="btn dialog-footer-spacer" id="csfdExpCopy" data-tooltip="${escapeHtml(t('tt_csf_dlg_exp_copy'))}">${_csfdIcon('copy')}<span>${escapeHtml(t('csf_dlg_exp_copy_btn'))}</span></button>` : ''}
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk">${escapeHtml(t('csf_dlg_exp_ok'))}</button>
        `
    });

    return _dlgRunModal(dialog, null, (finish) => {
        const fmtSel = dialog.querySelector('#csfdExpFmt');
        const hintEl = dialog.querySelector('#csfdExpHint');
        const delimRow = dialog.querySelector('#csfdExpDelimRow');
        const delimSel = dialog.querySelector('#csfdExpDelim');
        const scopeRadios = Array.from(dialog.querySelectorAll('input[name="csfdExpScope"]'));
        const copyBtn = dialog.querySelector('#csfdExpCopy');
        const errEl = dialog.querySelector('#csfdExpErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        const getScope = () => {
            const c = scopeRadios.find((r) => r.checked && !r.disabled);
            return c ? c.value : 'all';
        };

        const getSelectedSpec = () => _CSFD_FORMATS.find((f) => f.id === fmtSel.value) || _CSFD_FORMATS[0];

        const syncUi = () => {
            const spec = getSelectedSpec();
            hintEl.textContent = t(spec.hintKey);
            delimRow.style.display = spec.id === 'csv' ? 'flex' : 'none';
            if (copyBtn) {
                copyBtn.disabled = spec.id === 'csf' || nTotal === 0;
            }
        };

        fmtSel.addEventListener('change', syncUi);

        if (copyBtn) {
            copyBtn.addEventListener('click', async () => {
                errEl.textContent = '';
                copyBtn.disabled = true;
                try {
                    const fmt = fmtSel.value;
                    await onCopyClipboard({
                        format: fmt,
                        scope: getScope(),
                        csvDelimiter: fmt === 'csv' ? delimSel.value : (fmt === 'tsv' ? '\t' : ',')
                    });
                } catch (err) {
                    errEl.textContent = (err && err.message) ? err.message : t('csf_dlg_exp_err_copy');
                } finally {
                    syncUi();
                }
            });
        }

        btnOk.addEventListener('click', async () => {
            errEl.textContent = '';
            const spec = getSelectedSpec();
            const fmt = spec.id;
            const suggested = fmt === 'keysTxt'
                ? `${_dlgSplitStemExt(defaultName).stem || 'stringtable'}_keys.txt`
                : _csfdSwapExt(defaultName, spec.ext, 'stringtable');
            btnOk.disabled = true;
            try {
                const destPath = await api.csfPickExportFile({ defaultName: suggested, format: fmt });
                if (!destPath) {
                    btnOk.disabled = false;
                    return;
                }
                finish({
                    format: fmt,
                    scope: getScope(),
                    csvDelimiter: fmt === 'csv' ? delimSel.value : (fmt === 'tsv' ? '\t' : ','),
                    destPath: String(destPath)
                });
            } catch (err) {
                errEl.textContent = (err && err.message) ? err.message : t('vxl_dlg_hva_err_picker');
                btnOk.disabled = false;
            }
        });

        btnCancel.addEventListener('click', () => finish(null));
        syncUi();
        requestAnimationFrame(() => fmtSel.focus());
    });
}

/* ==========================================================================
   CSF CONFLICTS & VALIDATION AUDIT DIALOG (ATOMIC UNDO SNAPSHOT ON APPLY)
   ========================================================================== */

export function showCsfConflictsDialog({
    labels = [],
    onJumpToIndex = null
} = {}) {
    const initialCount = Array.isArray(labels) ? labels.length : 0;
    const initialAudit = _csfdAuditLabels(labels);
    const cloneWithOrig = () => _csfdCloneLabels(labels).map((item, i) => ({ ...item, _origIdx: i }));
    let working = cloneWithOrig();
    let actionsApplied = 0;

    const dialog = _dlgMountDialog({
        title: t('csf_dlg_conf_title'),
        dialogClass: 'dialog-wide csf-wide-dialog',
        bodyHtml: `
            <div class="dialog-stats-grid" style="grid-template-columns:repeat(4, minmax(0, 1fr));">
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_conf_stat_labels'))}</span>
                    <span class="dialog-stat-value" id="csfdCfStatLabels"></span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_conf_stat_exact'))}</span>
                    <span class="dialog-stat-value" id="csfdCfStatExact"></span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_conf_stat_case'))}</span>
                    <span class="dialog-stat-value" id="csfdCfStatCase"></span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_conf_stat_other'))}</span>
                    <span class="dialog-stat-value" id="csfdCfStatOther"></span>
                </div>
            </div>

            <div class="vxl-dlg-card csf-dlg-card">
                <div class="shp-dlg-inline" style="justify-content:space-between; gap:8px;">
                    <div class="shp-dlg-inline" style="gap:6px; flex:1;">
                        <label for="csfdCfBulkStrat" style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(t('csf_dlg_conf_bulk_label'))}</label>
                        <select id="csfdCfBulkStrat" class="select-dark" style="width:auto; min-width:170px;">
                            <option value="keepFirst" selected>${escapeHtml(t('csf_dlg_conf_act_keep_first'))}</option>
                            <option value="keepLast">${escapeHtml(t('csf_dlg_conf_act_keep_last'))}</option>
                            <option value="mergeStrings">${escapeHtml(t('csf_dlg_conf_act_merge'))}</option>
                            <option value="autoRename">${escapeHtml(t('csf_dlg_conf_act_rename'))}</option>
                        </select>
                        <label class="checkbox-row" style="font-size:11.5px;">
                            <input type="checkbox" id="csfdCfIncludeCase">
                            <span>${escapeHtml(t('csf_dlg_conf_incl_case'))}</span>
                        </label>
                    </div>
                    <div class="shp-dlg-inline" style="gap:6px;">
                        <button type="button" class="btn btn-sm btn-primary" id="csfdCfFixAll">${escapeHtml(t('csf_dlg_conf_fix_all'))}</button>
                        <button type="button" class="btn btn-sm btn-cancel" id="csfdCfReset" disabled>${escapeHtml(t('vxl_dlg_cam_reset'))}</button>
                    </div>
                </div>
            </div>

            <div class="vxl-audit-filters" role="group" style="flex-wrap:wrap;">
                <button type="button" class="vxl-audit-filter-btn active" data-csfd-cf-tab="all"></button>
                <button type="button" class="vxl-audit-filter-btn" data-csfd-cf-tab="exact"></button>
                <button type="button" class="vxl-audit-filter-btn" data-csfd-cf-tab="case"></button>
                <button type="button" class="vxl-audit-filter-btn" data-csfd-cf-tab="name"></button>
                <button type="button" class="vxl-audit-filter-btn" data-csfd-cf-tab="cp1252"></button>
                <button type="button" class="vxl-audit-filter-btn" data-csfd-cf-tab="multi"></button>
                <button type="button" class="vxl-audit-filter-btn" data-csfd-cf-tab="emptyVal"></button>
            </div>

            <div id="csfdCfList" class="csf-conflict-list" style="display:flex; flex-direction:column; gap:7px; max-height:340px; overflow-y:auto; padding-right:2px;"></div>
            <div class="dlg-checkbox-hint" id="csfdCfFooterHint"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk" disabled>${escapeHtml(t('shp_ed_btn_apply'))}</button>
        `
    });
    dialog.style.width = 'min(900px, 94vw)';
    dialog.style.maxWidth = '96vw';

    return _dlgRunModal(dialog, null, (finish) => {
        const statLabels = dialog.querySelector('#csfdCfStatLabels');
        const statExact = dialog.querySelector('#csfdCfStatExact');
        const statCase = dialog.querySelector('#csfdCfStatCase');
        const statOther = dialog.querySelector('#csfdCfStatOther');
        const bulkStrat = dialog.querySelector('#csfdCfBulkStrat');
        const inclCaseChk = dialog.querySelector('#csfdCfIncludeCase');
        const fixAllBtn = dialog.querySelector('#csfdCfFixAll');
        const resetBtn = dialog.querySelector('#csfdCfReset');
        const tabBtns = Array.from(dialog.querySelectorAll('[data-csfd-cf-tab]'));
        const listEl = dialog.querySelector('#csfdCfList');
        const footerHint = dialog.querySelector('#csfdCfFooterHint');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let activeTab = 'all';
        let curAudit = initialAudit;
        const canJump = typeof onJumpToIndex === 'function';

        const resolveDuplicateGroup = (indices, strategy, keepSpecificIdx = -1) => {
            if (!Array.isArray(indices) || indices.length < 2) return false;
            const sorted = indices.slice().sort((a, b) => a - b);

            if (strategy === 'autoRename') {
                const used = new Set(working.map((l) => String(l.name || '').toLowerCase()));
                for (let k = 1; k < sorted.length; k++) {
                    const idx = sorted[k];
                    working[idx].name = _csfdNextUniqueName(working[idx].name, used);
                }
                return true;
            }
            if (strategy === 'mergeStrings') {
                const first = sorted[0];
                const merged = working[first].strings.slice();
                const drop = new Set();
                for (let k = 1; k < sorted.length; k++) {
                    const idx = sorted[k];
                    merged.push(...working[idx].strings);
                    drop.add(idx);
                }
                working[first].strings = merged;
                working = working.filter((_, i) => !drop.has(i));
                return true;
            }
            const keeper = keepSpecificIdx >= 0
                ? keepSpecificIdx
                : (strategy === 'keepLast' ? sorted[sorted.length - 1] : sorted[0]);
            const drop = new Set(sorted.filter((i) => i !== keeper));
            if (drop.size === 0) return false;
            working = working.filter((_, i) => !drop.has(i));
            return true;
        };

        const renderDupGroupCard = (grp, isCase) => {
            const badgeCls = isCase ? 'vxl-audit-badge is-warn' : 'vxl-audit-badge is-error';
            const badgeTxt = isCase ? t('csf_dlg_conf_tag_case') : t('csf_dlg_conf_tag_exact');
            const titleTxt = isCase ? grp.names.join(' / ') : grp.key;
            const grpKeyAttr = escapeHtml(grp.indices.join(','));
            const rowsHtml = grp.indices.map((idx) => {
                const lbl = working[idx];
                const firstStr = (lbl && lbl.strings && lbl.strings[0]) ? lbl.strings[0] : null;
                const extraCnt = lbl && lbl.strings && lbl.strings.length > 1 ? ` <span class="shp-viewer-badge">×${lbl.strings.length}</span>` : '';
                return `
                    <div class="repair-entry-row" style="cursor:default;">
                        <span style="color:var(--text-muted); width:46px; flex-shrink:0;">#${idx + 1}</span>
                        <span class="repair-entry-name" style="max-width:200px;">${escapeHtml(lbl.name)}</span>
                        ${extraCnt}
                        <span style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-muted);">${firstStr ? _csfdDescribeCsfStrings(firstStr.value, firstStr.extra) : '<em>(0)</em>'}</span>
                        ${canJump ? `<button type="button" class="suffix-chip-btn" data-cf-jump="${idx}">${escapeHtml(t('csf_dlg_conf_jump'))}</button>` : ''}
                        <button type="button" class="suffix-chip-btn" data-cf-act="deleteOthers" data-cf-indices="${grpKeyAttr}" data-cf-keep="${idx}">${escapeHtml(t('csf_dlg_conf_del_others'))}</button>
                    </div>
                `;
            }).join('');
            return `
                <div class="repair-conflict-card csf-conflict-group">
                    <div class="repair-conflict-header" style="flex-wrap:wrap;">
                        <span class="shp-dlg-inline" style="gap:6px;">
                            <span class="${badgeCls}">${escapeHtml(badgeTxt)}</span>
                            <span class="mono" style="color:#fff;">${escapeHtml(titleTxt)}</span>
                            <span style="color:var(--text-muted);">(${grp.indices.length})</span>
                        </span>
                        <span class="shp-dlg-inline" style="gap:4px;">
                            <button type="button" class="suffix-chip-btn" data-cf-act="keepFirst" data-cf-indices="${grpKeyAttr}">${escapeHtml(t('csf_dlg_conf_act_keep_first'))}</button>
                            <button type="button" class="suffix-chip-btn" data-cf-act="keepLast" data-cf-indices="${grpKeyAttr}">${escapeHtml(t('csf_dlg_conf_act_keep_last'))}</button>
                            <button type="button" class="suffix-chip-btn" data-cf-act="mergeStrings" data-cf-indices="${grpKeyAttr}">${escapeHtml(t('csf_dlg_conf_act_merge'))}</button>
                            <button type="button" class="suffix-chip-btn" data-cf-act="autoRename" data-cf-indices="${grpKeyAttr}">${escapeHtml(t('csf_dlg_conf_act_rename'))}</button>
                        </span>
                    </div>
                    ${rowsHtml}
                </div>
            `;
        };

        const render = () => {
            curAudit = _csfdAuditLabels(working);
            const otherCount = curAudit.emptyOrPadded.length + curAudit.badCp1252.length;

            statLabels.textContent = actionsApplied > 0 ? `${initialCount} → ${working.length}` : String(working.length);
            statExact.textContent = String(curAudit.exactDupGroups.length);
            statExact.className = `dialog-stat-value ${curAudit.exactDupGroups.length > 0 ? 'repair-badge-err' : 'repair-badge-ok'}`;
            statCase.textContent = String(curAudit.caseDupGroups.length);
            statCase.className = `dialog-stat-value ${curAudit.caseDupGroups.length > 0 ? 'repair-badge-warn' : 'repair-badge-ok'}`;
            statOther.textContent = String(otherCount);
            statOther.className = `dialog-stat-value ${otherCount > 0 ? 'repair-badge-warn' : 'repair-badge-ok'}`;

            const totalAll = curAudit.exactDupGroups.length + curAudit.caseDupGroups.length + otherCount;
            tabBtns.forEach((b) => {
                const tb = b.getAttribute('data-csfd-cf-tab');
                b.classList.toggle('active', tb === activeTab);
                if (tb === 'all') b.textContent = `${t('vxl_dlg_geo_select_all')} (${totalAll})`;
                else if (tb === 'exact') b.textContent = `${t('csf_dlg_conf_tab_exact')} (${curAudit.exactDupGroups.length})`;
                else if (tb === 'case') b.textContent = `${t('csf_dlg_conf_tab_case')} (${curAudit.caseDupGroups.length})`;
                else if (tb === 'name') b.textContent = `${t('csf_dlg_conf_tab_name')} (${curAudit.emptyOrPadded.length})`;
                else if (tb === 'cp1252') b.textContent = `${t('csf_dlg_conf_tab_cp1252')} (${curAudit.badCp1252.length})`;
                else if (tb === 'multi') b.textContent = `${t('csf_dlg_conf_tab_multi')} (${curAudit.multiString.length})`;
                else if (tb === 'emptyVal') b.textContent = `${t('csf_dlg_conf_tab_empty_val')} (${curAudit.emptyValue.length})`;
            });

            const canBulk = curAudit.exactDupGroups.length > 0 || (inclCaseChk.checked && curAudit.caseDupGroups.length > 0);
            fixAllBtn.disabled = !canBulk;
            resetBtn.disabled = actionsApplied === 0;
            btnOk.disabled = actionsApplied === 0;
            footerHint.textContent = actionsApplied > 0
                ? t('csf_dlg_conf_pending_hint', { changes: actionsApplied, before: initialCount, after: working.length, issuesBefore: initialAudit.issueCount, issuesAfter: curAudit.issueCount })
                : t('csf_dlg_conf_atomic_hint');

            const cards = [];
            const cap = 120;
            const addCard = (html) => { if (cards.length < cap) cards.push(html); };

            if (activeTab === 'all' || activeTab === 'exact') {
                for (const g of curAudit.exactDupGroups) addCard(renderDupGroupCard(g, false));
            }
            if (activeTab === 'all' || activeTab === 'case') {
                for (const g of curAudit.caseDupGroups) addCard(renderDupGroupCard(g, true));
            }
            if (activeTab === 'all' || activeTab === 'name') {
                for (const item of curAudit.emptyOrPadded) {
                    const isEmpty = item.kind === 'empty';
                    addCard(`
                        <div class="repair-entry-row" style="cursor:default;">
                            <span class="vxl-audit-badge ${isEmpty ? 'is-error' : 'is-warn'}">${escapeHtml(isEmpty ? t('csf_dlg_conf_tag_empty_lbl') : t('csf_dlg_conf_tag_padded'))}</span>
                            <span style="color:var(--text-muted);">#${item.index + 1}</span>
                            <span class="repair-entry-name">"${escapeHtml(item.name)}"</span>
                            <span class="shp-dlg-inline" style="margin-left:auto; gap:4px;">
                                ${canJump ? `<button type="button" class="suffix-chip-btn" data-cf-jump="${item.index}">${escapeHtml(t('csf_dlg_conf_jump'))}</button>` : ''}
                                ${isEmpty
                                    ? `<button type="button" class="suffix-chip-btn" data-cf-act="deleteOne" data-cf-idx="${item.index}">${escapeHtml(t('csf_dlg_btn_delete'))}</button>`
                                    : `<button type="button" class="suffix-chip-btn" data-cf-act="trimLabel" data-cf-idx="${item.index}">${escapeHtml(t('csf_dlg_conf_trim'))}</button>`}
                            </span>
                        </div>
                    `);
                }
            }
            if (activeTab === 'all' || activeTab === 'cp1252') {
                for (const item of curAudit.badCp1252) {
                    const fieldTag = item.field === 'sound' ? t('csf_dlg_field_sound') : t('csf_col_label');
                    addCard(`
                        <div class="repair-entry-row" style="cursor:default;">
                            <span class="vxl-audit-badge is-warn">CP1252</span>
                            <span style="color:var(--text-muted);">#${item.index + 1} · ${escapeHtml(fieldTag)}</span>
                            <span class="repair-entry-name">${escapeHtml(item.name)}</span>
                            <span class="mono" style="color:#feb2b2;">[${escapeHtml(item.chars.slice(0, 8).join(' '))}]</span>
                            <span class="shp-dlg-inline" style="margin-left:auto; gap:4px;">
                                ${canJump ? `<button type="button" class="suffix-chip-btn" data-cf-jump="${item.index}">${escapeHtml(t('csf_dlg_conf_jump'))}</button>` : ''}
                                <button type="button" class="suffix-chip-btn" data-cf-act="fixCp1252" data-cf-idx="${item.index}" data-cf-field="${item.field}" data-cf-sidx="${item.stringIndex}">${escapeHtml(t('csf_dlg_conf_fix_cp1252'))}</button>
                            </span>
                        </div>
                    `);
                }
            }
            if (activeTab === 'multi') {
                for (const item of curAudit.multiString) {
                    addCard(`
                        <div class="repair-entry-row" style="cursor:default;">
                            <span class="vxl-audit-badge">×${item.count}</span>
                            <span style="color:var(--text-muted);">#${item.index + 1}</span>
                            <span class="repair-entry-name">${escapeHtml(item.name)}</span>
                            <span class="shp-dlg-inline" style="margin-left:auto; gap:4px;">
                                ${canJump ? `<button type="button" class="suffix-chip-btn" data-cf-jump="${item.index}">${escapeHtml(t('csf_dlg_conf_jump'))}</button>` : ''}
                                <button type="button" class="suffix-chip-btn" data-cf-act="keepFirstVariant" data-cf-idx="${item.index}">${escapeHtml(t('csf_dlg_conf_keep_first_var'))}</button>
                            </span>
                        </div>
                    `);
                }
            }
            if (activeTab === 'emptyVal') {
                for (const item of curAudit.emptyValue) {
                    addCard(`
                        <div class="repair-entry-row" style="cursor:default;">
                            <span class="vxl-audit-badge">${escapeHtml(t('csf_dlg_empty_str'))}</span>
                            <span style="color:var(--text-muted);">#${item.index + 1} [${item.stringIndex + 1}]</span>
                            <span class="repair-entry-name">${escapeHtml(item.name)}</span>
                            <span class="shp-dlg-inline" style="margin-left:auto; gap:4px;">
                                ${canJump ? `<button type="button" class="suffix-chip-btn" data-cf-jump="${item.index}">${escapeHtml(t('csf_dlg_conf_jump'))}</button>` : ''}
                            </span>
                        </div>
                    `);
                }
            }

            if (cards.length === 0) {
                listEl.innerHTML = `<div class="dialog-success-box">${escapeHtml(t('csf_dlg_conf_clean'))}</div>`;
            } else {
                listEl.innerHTML = cards.join('');
            }
        };

        tabBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                activeTab = btn.getAttribute('data-csfd-cf-tab') || 'all';
                render();
            });
        });

        inclCaseChk.addEventListener('change', render);

        fixAllBtn.addEventListener('click', () => {
            const strat = bulkStrat.value || 'keepFirst';
            const withCase = !!inclCaseChk.checked;
            let fixedGroups = 0;

            const byKey = new Map();
            for (let i = 0; i < working.length; i++) {
                const nm = String(working[i].name ?? '');
                if (!nm.trim()) continue;
                const k = withCase ? nm.toLowerCase() : nm;
                if (!byKey.has(k)) byKey.set(k, []);
                byKey.get(k).push(i);
            }

            const dropSet = new Set();
            const usedLower = new Set(working.map((l) => String(l.name || '').toLowerCase()));

            for (const indices of byKey.values()) {
                if (indices.length < 2) continue;
                fixedGroups++;
                if (strat === 'autoRename') {
                    for (let k = 1; k < indices.length; k++) {
                        working[indices[k]].name = _csfdNextUniqueName(working[indices[k]].name, usedLower);
                    }
                } else if (strat === 'mergeStrings') {
                    const first = indices[0];
                    for (let k = 1; k < indices.length; k++) {
                        working[first].strings.push(...working[indices[k]].strings);
                        dropSet.add(indices[k]);
                    }
                } else if (strat === 'keepLast') {
                    for (let k = 0; k < indices.length - 1; k++) dropSet.add(indices[k]);
                } else {
                    for (let k = 1; k < indices.length; k++) dropSet.add(indices[k]);
                }
            }

            if (fixedGroups > 0) {
                if (dropSet.size > 0) {
                    working = working.filter((_, i) => !dropSet.has(i));
                }
                actionsApplied += fixedGroups;
                render();
            }
        });

        resetBtn.addEventListener('click', () => {
            working = cloneWithOrig();
            actionsApplied = 0;
            render();
        });

        listEl.addEventListener('click', (e) => {
            const jumpBtn = e.target && e.target.closest ? e.target.closest('[data-cf-jump]') : null;
            if (jumpBtn && canJump) {
                const idx = Number(jumpBtn.getAttribute('data-cf-jump'));
                if (Number.isInteger(idx) && idx >= 0 && idx < working.length) {
                    const origIdx = Number.isInteger(working[idx]._origIdx) ? working[idx]._origIdx : idx;
                    try { onJumpToIndex(origIdx); } catch (_) {}
                }
                return;
            }
            const actBtn = e.target && e.target.closest ? e.target.closest('[data-cf-act]') : null;
            if (!actBtn) return;
            const act = actBtn.getAttribute('data-cf-act');
            let changed = false;

            if (act === 'keepFirst' || act === 'keepLast' || act === 'mergeStrings' || act === 'autoRename' || act === 'deleteOthers') {
                const indices = String(actBtn.getAttribute('data-cf-indices') || '')
                    .split(',')
                    .map((s) => Number(s))
                    .filter((n) => Number.isInteger(n) && n >= 0 && n < working.length);
                const keepIdx = act === 'deleteOthers' ? Number(actBtn.getAttribute('data-cf-keep')) : -1;
                changed = resolveDuplicateGroup(indices, act === 'deleteOthers' ? 'keepFirst' : act, keepIdx);
            } else if (act === 'trimLabel') {
                const idx = Number(actBtn.getAttribute('data-cf-idx'));
                if (working[idx]) {
                    working[idx].name = String(working[idx].name || '').trim();
                    changed = true;
                }
            } else if (act === 'deleteOne') {
                const idx = Number(actBtn.getAttribute('data-cf-idx'));
                if (Number.isInteger(idx) && idx >= 0 && idx < working.length) {
                    working.splice(idx, 1);
                    changed = true;
                }
            } else if (act === 'fixCp1252') {
                const idx = Number(actBtn.getAttribute('data-cf-idx'));
                const field = actBtn.getAttribute('data-cf-field');
                const sidx = Number(actBtn.getAttribute('data-cf-sidx'));
                if (working[idx]) {
                    if (field === 'label') {
                        working[idx].name = _csfdSanitizeCp1252(working[idx].name);
                        changed = true;
                    } else if (field === 'sound' && working[idx].strings[sidx]) {
                        working[idx].strings[sidx].extra = _csfdNormalizeExtra(_csfdSanitizeCp1252(working[idx].strings[sidx].extra));
                        changed = true;
                    }
                }
            } else if (act === 'keepFirstVariant') {
                const idx = Number(actBtn.getAttribute('data-cf-idx'));
                if (working[idx] && working[idx].strings.length > 1) {
                    working[idx].strings = [working[idx].strings[0]];
                    changed = true;
                }
            }

            if (changed) {
                actionsApplied++;
                render();
            }
        });

        btnOk.addEventListener('click', () => {
            if (actionsApplied === 0) return;
            finish({
                updatedLabels: working.map(({ name, strings }) => ({ name, strings })),
                summary: t('csf_dlg_conf_summary', { changes: actionsApplied, before: initialCount, after: working.length })
            });
        });
        btnCancel.addEventListener('click', () => finish(null));

        render();
    });
}

/* ==========================================================================
   FIND & REPLACE + BATCH RENAME DIALOG (2 TABS, LIVE PREVIEW)
   ========================================================================== */

export function showCsfFindReplaceDialog({
    labels = [],
    filteredIndices = null,
    selectedIndices = null,
    initialTab = 'replace'
} = {}) {
    const srcLabels = Array.isArray(labels) ? labels : [];
    const total = srcLabels.length;
    const allIdx = srcLabels.map((_, i) => i);
    const fltIdx = Array.isArray(filteredIndices)
        ? filteredIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < total)
        : allIdx;
    const selIdx = Array.isArray(selectedIndices)
        ? selectedIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < total)
        : [];
    const defaultScope = selIdx.length > 0 ? 'selected' : 'all';
    let activeTab = initialTab === 'rename' ? 'rename' : 'replace';

    const dialog = _dlgMountDialog({
        title: t('csf_dlg_fr_title'),
        dialogClass: 'dialog-wide',
        bodyHtml: `
            <div class="vxl-dlg-tabs csf-dlg-tabs" role="tablist">
                <button type="button" class="vxl-dlg-tab csf-dlg-tab${activeTab === 'replace' ? ' active' : ''}" data-csfd-fr-tab="replace" role="tab">${escapeHtml(t('csf_dlg_fr_tab_replace'))}</button>
                <button type="button" class="vxl-dlg-tab csf-dlg-tab${activeTab === 'rename' ? ' active' : ''}" data-csfd-fr-tab="rename" role="tab">${escapeHtml(t('csf_dlg_fr_tab_rename'))}</button>
            </div>

            <div class="vxl-dlg-card csf-dlg-card" data-csfd-fr-panel="replace">
                <div class="vxl-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="csfdFrFind">${escapeHtml(t('csf_dlg_fr_find'))}</label>
                        <input type="text" id="csfdFrFind" class="input-dark mono" autocomplete="off" spellcheck="false">
                    </div>
                    <div class="form-field-stack">
                        <label for="csfdFrRepl">${escapeHtml(t('csf_dlg_fr_replace'))}</label>
                        <input type="text" id="csfdFrRepl" class="input-dark mono" autocomplete="off" spellcheck="false">
                    </div>
                </div>
                <div class="shp-dlg-inline" style="gap:12px;">
                    <div class="shp-dlg-inline" style="gap:6px;">
                        <label for="csfdFrField" style="font-size:12px; color:var(--text-muted);">${escapeHtml(t('csf_dlg_fr_field'))}</label>
                        <select id="csfdFrField" class="select-dark" style="width:auto;">
                            <option value="all" selected>${escapeHtml(t('csf_dlg_field_all'))}</option>
                            <option value="label">${escapeHtml(t('csf_col_label'))}</option>
                            <option value="value">${escapeHtml(t('csf_col_value'))}</option>
                            <option value="sound">${escapeHtml(t('csf_dlg_field_sound'))}</option>
                        </select>
                    </div>
                    <label class="checkbox-row"><input type="checkbox" id="csfdFrCase"><span>Aa (${escapeHtml(t('csf_dlg_opt_case'))})</span></label>
                    <label class="checkbox-row"><input type="checkbox" id="csfdFrRegex"><span>.* (RegEx)</span></label>
                    <label class="checkbox-row"><input type="checkbox" id="csfdFrWhole"><span>${escapeHtml(t('csf_dlg_opt_whole'))}</span></label>
                </div>
            </div>

            <div class="vxl-dlg-card csf-dlg-card" data-csfd-fr-panel="rename" style="display:none;">
                <div class="vxl-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="csfdRnPrefix">${escapeHtml(t('csf_dlg_rn_prefix'))}</label>
                        <input type="text" id="csfdRnPrefix" class="input-dark mono" placeholder="e.g. MOD_" autocomplete="off" spellcheck="false">
                    </div>
                    <div class="form-field-stack">
                        <label for="csfdRnSuffix">${escapeHtml(t('csf_dlg_rn_suffix'))}</label>
                        <input type="text" id="csfdRnSuffix" class="input-dark mono" placeholder="e.g. _NEW" autocomplete="off" spellcheck="false">
                    </div>
                </div>
                <div class="vxl-dlg-grid-2">
                    <div class="form-field-stack">
                        <label for="csfdRnFind">${escapeHtml(t('csf_dlg_fr_find'))}</label>
                        <input type="text" id="csfdRnFind" class="input-dark mono" autocomplete="off" spellcheck="false">
                    </div>
                    <div class="form-field-stack">
                        <label for="csfdRnRepl">${escapeHtml(t('csf_dlg_fr_replace'))}</label>
                        <input type="text" id="csfdRnRepl" class="input-dark mono" autocomplete="off" spellcheck="false">
                    </div>
                </div>
                <div class="shp-dlg-inline" style="gap:12px;">
                    <div class="shp-dlg-inline" style="gap:6px;">
                        <label for="csfdRnCaseMode" style="font-size:12px; color:var(--text-muted);">${escapeHtml(t('csf_dlg_rn_case'))}</label>
                        <select id="csfdRnCaseMode" class="select-dark" style="width:auto;">
                            <option value="none" selected>${escapeHtml(t('csf_dlg_rn_case_none'))}</option>
                            <option value="upper">${escapeHtml(t('csf_dlg_rn_case_upper'))}</option>
                            <option value="lower">${escapeHtml(t('csf_dlg_rn_case_lower'))}</option>
                        </select>
                    </div>
                    <label class="checkbox-row"><input type="checkbox" id="csfdRnCaseSens"><span>Aa</span></label>
                    <label class="checkbox-row"><input type="checkbox" id="csfdRnRegex"><span>.* (RegEx)</span></label>
                    <label class="checkbox-row"><input type="checkbox" id="csfdRnTrim"><span>${escapeHtml(t('csf_dlg_rn_trim'))}</span></label>
                </div>
            </div>

            <div class="vid-rate-radios">
                <label class="vid-radio-pill">
                    <input type="radio" name="csfdFrScope" value="all" ${defaultScope === 'all' ? 'checked' : ''}>
                    <span>${escapeHtml(t('csf_dlg_scope_all', { count: total }))}</span>
                </label>
                <label class="vid-radio-pill${fltIdx.length === 0 ? ' disabled' : ''}">
                    <input type="radio" name="csfdFrScope" value="filtered" ${fltIdx.length === 0 ? 'disabled' : ''}>
                    <span>${escapeHtml(t('csf_dlg_scope_filtered', { count: fltIdx.length }))}</span>
                </label>
                <label class="vid-radio-pill${selIdx.length === 0 ? ' disabled' : ''}">
                    <input type="radio" name="csfdFrScope" value="selected" ${defaultScope === 'selected' ? 'checked' : ''} ${selIdx.length === 0 ? 'disabled' : ''}>
                    <span>${escapeHtml(t('csf_dlg_scope_selected', { count: selIdx.length }))}</span>
                </label>
            </div>

            <div class="dialog-warning-box" id="csfdFrCollWarn" style="display:none;"></div>
            <div class="shp-dlg-inline" style="justify-content:space-between;">
                <span style="font-size:11.5px; color:var(--text-muted); font-weight:600;">${escapeHtml(t('csf_dlg_fr_preview_title'))}</span>
                <span class="shp-dlg-seq-badge" id="csfdFrCountBadge"></span>
            </div>
            <div class="dialog-preview-list" id="csfdFrPreview" style="max-height:210px;"></div>
            <div class="dialog-error-msg" id="csfdFrErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk" disabled>${escapeHtml(t('csf_dlg_fr_ok_replace', { count: 0 }))}</button>
        `
    });
    dialog.style.width = 'min(820px, 94vw)';

    return _dlgRunModal(dialog, null, (finish) => {
        const tabBtns = Array.from(dialog.querySelectorAll('[data-csfd-fr-tab]'));
        const panels = Array.from(dialog.querySelectorAll('[data-csfd-fr-panel]'));
        const frFind = dialog.querySelector('#csfdFrFind');
        const frRepl = dialog.querySelector('#csfdFrRepl');
        const frField = dialog.querySelector('#csfdFrField');
        const frCase = dialog.querySelector('#csfdFrCase');
        const frRegex = dialog.querySelector('#csfdFrRegex');
        const frWhole = dialog.querySelector('#csfdFrWhole');
        const rnPrefix = dialog.querySelector('#csfdRnPrefix');
        const rnSuffix = dialog.querySelector('#csfdRnSuffix');
        const rnFind = dialog.querySelector('#csfdRnFind');
        const rnRepl = dialog.querySelector('#csfdRnRepl');
        const rnCaseMode = dialog.querySelector('#csfdRnCaseMode');
        const rnCaseSens = dialog.querySelector('#csfdRnCaseSens');
        const rnRegex = dialog.querySelector('#csfdRnRegex');
        const rnTrim = dialog.querySelector('#csfdRnTrim');
        const scopeRadios = Array.from(dialog.querySelectorAll('input[name="csfdFrScope"]'));
        const collWarn = dialog.querySelector('#csfdFrCollWarn');
        const countBadge = dialog.querySelector('#csfdFrCountBadge');
        const previewEl = dialog.querySelector('#csfdFrPreview');
        const errEl = dialog.querySelector('#csfdFrErr');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let lastPlan = { changedCount: 0, totalOps: 0, previews: [], buildUpdated: null, collisions: 0 };

        const getScopeIndices = () => {
            const c = scopeRadios.find((r) => r.checked && !r.disabled);
            const v = c ? c.value : 'all';
            if (v === 'selected') return selIdx;
            if (v === 'filtered') return fltIdx;
            return allIdx;
        };

        const computePlan = () => {
            errEl.textContent = '';
            frFind.classList.remove('is-error');
            rnFind.classList.remove('is-error');
            collWarn.style.display = 'none';

            const indices = getScopeIndices();
            if (activeTab === 'replace') {
                const pat = frFind.value;
                if (!pat) {
                    return { changedCount: 0, totalOps: 0, previews: [], buildUpdated: null, collisions: 0 };
                }
                const isRx = !!frRegex.checked;
                const { regex, error } = _csfdBuildRegex(pat, {
                    isRegex: isRx,
                    caseSensitive: !!frCase.checked,
                    wholeMatch: !!frWhole.checked,
                    global: true
                });
                if (error || !regex) {
                    frFind.classList.add('is-error');
                    errEl.textContent = error || t('csf_dlg_err_regex');
                    return { changedCount: 0, totalOps: 0, previews: [], buildUpdated: null, collisions: 0, hasError: true };
                }
                const field = frField.value || 'all';
                const repl = frRepl.value;
                const previews = [];
                let changedCount = 0;
                let totalOps = 0;

                for (let k = 0; k < indices.length; k++) {
                    const idx = indices[k];
                    const lbl = srcLabels[idx];
                    if (!lbl) continue;
                    let rowTouched = false;
                    if (field === 'all' || field === 'label') {
                        const r = _csfdReplaceWithRegex(lbl.name, regex, repl, !isRx);
                        if (r.changed) {
                            rowTouched = true;
                            totalOps += r.matches;
                            if (previews.length < _CSFD_PREVIEW_CAP) {
                                previews.push({ idx, label: lbl.name, tag: t('csf_col_label'), before: lbl.name, after: r.text });
                            }
                        }
                    }
                    const strs = Array.isArray(lbl.strings) ? lbl.strings : [];
                    for (let s = 0; s < strs.length; s++) {
                        if (field === 'all' || field === 'value') {
                            const r = _csfdReplaceWithRegex(strs[s].value, regex, repl, !isRx);
                            if (r.changed) {
                                rowTouched = true;
                                totalOps += r.matches;
                                if (previews.length < _CSFD_PREVIEW_CAP) {
                                    previews.push({ idx, label: lbl.name, tag: t('csf_col_value'), before: strs[s].value, after: r.text });
                                }
                            }
                        }
                        if ((field === 'all' || field === 'sound') && strs[s].extra) {
                            const r = _csfdReplaceWithRegex(strs[s].extra, regex, repl, !isRx);
                            if (r.changed) {
                                rowTouched = true;
                                totalOps += r.matches;
                                if (previews.length < _CSFD_PREVIEW_CAP) {
                                    previews.push({ idx, label: lbl.name, tag: t('csf_dlg_field_sound'), before: strs[s].extra, after: r.text });
                                }
                            }
                        }
                    }
                    if (rowTouched) changedCount++;
                }

                return {
                    changedCount,
                    totalOps,
                    previews,
                    collisions: 0,
                    buildUpdated: () => {
                        const next = _csfdCloneLabels(srcLabels);
                        for (let k = 0; k < indices.length; k++) {
                            const lbl = next[indices[k]];
                            if (!lbl) continue;
                            if (field === 'all' || field === 'label') {
                                lbl.name = _csfdReplaceWithRegex(lbl.name, regex, repl, !isRx).text;
                            }
                            for (let s = 0; s < lbl.strings.length; s++) {
                                if (field === 'all' || field === 'value') {
                                    lbl.strings[s].value = _csfdReplaceWithRegex(lbl.strings[s].value, regex, repl, !isRx).text;
                                }
                                if ((field === 'all' || field === 'sound') && lbl.strings[s].extra) {
                                    lbl.strings[s].extra = _csfdNormalizeExtra(
                                        _csfdReplaceWithRegex(lbl.strings[s].extra, regex, repl, !isRx).text
                                    );
                                }
                            }
                        }
                        return next;
                    }
                };
            }

            // Batch Rename tab
            const prefix = rnPrefix.value;
            const suffix = rnSuffix.value;
            const pat = rnFind.value;
            const repl = rnRepl.value;
            const caseMode = rnCaseMode.value || 'none';
            const doTrim = !!rnTrim.checked;
            const isRx = !!rnRegex.checked;

            let rx = null;
            if (pat) {
                const built = _csfdBuildRegex(pat, {
                    isRegex: isRx,
                    caseSensitive: !!rnCaseSens.checked,
                    wholeMatch: false,
                    global: true
                });
                if (built.error || !built.regex) {
                    rnFind.classList.add('is-error');
                    errEl.textContent = built.error || t('csf_dlg_err_regex');
                    return { changedCount: 0, totalOps: 0, previews: [], buildUpdated: null, collisions: 0, hasError: true };
                }
                rx = built.regex;
            }

            const transformName = (oldName) => {
                let s = String(oldName ?? '');
                if (doTrim) s = s.trim();
                if (rx) s = _csfdReplaceWithRegex(s, rx, repl, !isRx).text;
                if (prefix) s = `${prefix}${s}`;
                if (suffix) s = `${s}${suffix}`;
                if (caseMode === 'upper') s = s.toUpperCase();
                else if (caseMode === 'lower') s = s.toLowerCase();
                return s;
            };

            const previews = [];
            const idxSet = new Set(indices);
            const newNamesMap = new Map();
            let changedCount = 0;

            for (let k = 0; k < indices.length; k++) {
                const idx = indices[k];
                const oldName = String((srcLabels[idx] && srcLabels[idx].name) ?? '');
                const newName = transformName(oldName);
                newNamesMap.set(idx, newName);
                if (newName !== oldName) {
                    changedCount++;
                    if (previews.length < _CSFD_PREVIEW_CAP) {
                        previews.push({ idx, label: oldName, tag: '', before: oldName, after: newName });
                    }
                }
            }

            let collisions = 0;
            if (changedCount > 0) {
                const counts = new Map();
                for (let i = 0; i < total; i++) {
                    const nm = (idxSet.has(i) ? newNamesMap.get(i) : String(srcLabels[i].name ?? '')).toLowerCase();
                    if (!nm) continue;
                    counts.set(nm, (counts.get(nm) || 0) + 1);
                }
                for (const cnt of counts.values()) {
                    if (cnt > 1) collisions++;
                }
            }

            return {
                changedCount,
                totalOps: changedCount,
                previews,
                collisions,
                buildUpdated: () => {
                    const next = _csfdCloneLabels(srcLabels);
                    for (const [idx, nm] of newNamesMap.entries()) {
                        if (next[idx]) next[idx].name = nm;
                    }
                    return next;
                }
            };
        };

        const refresh = () => {
            tabBtns.forEach((b) => b.classList.toggle('active', b.getAttribute('data-csfd-fr-tab') === activeTab));
            panels.forEach((p) => { p.style.display = p.getAttribute('data-csfd-fr-panel') === activeTab ? 'flex' : 'none'; });

            lastPlan = computePlan();
            if (activeTab === 'replace') {
                countBadge.textContent = t('csf_dlg_fr_matches_badge', { ops: lastPlan.totalOps, labels: lastPlan.changedCount });
                btnOk.textContent = t('csf_dlg_fr_ok_replace', { count: lastPlan.changedCount });
            } else {
                countBadge.textContent = t('csf_dlg_rn_count_badge', { count: lastPlan.changedCount });
                btnOk.textContent = t('csf_dlg_rn_ok', { count: lastPlan.changedCount });
            }
            if (lastPlan.collisions > 0) {
                collWarn.textContent = t('csf_dlg_rn_collision_warn', { count: lastPlan.collisions });
                collWarn.style.display = 'block';
            }
            btnOk.disabled = !!lastPlan.hasError || lastPlan.changedCount === 0;

            if (lastPlan.previews.length === 0) {
                previewEl.innerHTML = `<div class="dialog-preview-row"><em>${escapeHtml(t('csf_dlg_fr_no_matches'))}</em></div>`;
                return;
            }
            const rows = lastPlan.previews.map((p) => `
                <div class="dialog-preview-row" style="align-items:flex-start; flex-wrap:wrap;">
                    <span style="opacity:0.7;">#${p.idx + 1}${p.tag ? ` · ${escapeHtml(p.tag)}` : ''}</span>
                    <span style="text-decoration:line-through; opacity:0.75; word-break:break-word;">${escapeHtml(_csfdFormatSingleLine(p.before, 90))}</span>
                    <span class="arrow">→</span>
                    <span class="new-name" style="word-break:break-word;">${escapeHtml(_csfdFormatSingleLine(p.after, 90))}</span>
                </div>
            `).join('');
            const moreCount = Math.max(0, lastPlan.changedCount - lastPlan.previews.length);
            const moreRow = moreCount > 0
                ? `<div class="dialog-preview-row"><em>${escapeHtml(t('dlg_preview_more', { count: moreCount }))}</em></div>`
                : '';
            previewEl.innerHTML = rows + moreRow;
        };

        let debounceTimer = null;
        const scheduleRefresh = () => {
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                debounceTimer = null;
                refresh();
            }, 60);
        };

        tabBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                activeTab = btn.getAttribute('data-csfd-fr-tab') || 'replace';
                refresh();
            });
        });

        [frFind, frRepl, rnPrefix, rnSuffix, rnFind, rnRepl].forEach((el) => el.addEventListener('input', scheduleRefresh));
        [frField, frCase, frRegex, frWhole, rnCaseMode, rnCaseSens, rnRegex, rnTrim, ...scopeRadios]
            .forEach((el) => el.addEventListener('change', refresh));

        btnOk.addEventListener('click', () => {
            if (!lastPlan || lastPlan.hasError || lastPlan.changedCount === 0 || !lastPlan.buildUpdated) return;
            const updatedLabels = lastPlan.buildUpdated();
            const summary = activeTab === 'replace'
                ? t('csf_dlg_fr_summary_replace', { ops: lastPlan.totalOps, labels: lastPlan.changedCount })
                : t('csf_dlg_fr_summary_rename', { count: lastPlan.changedCount });
            finish({ updatedLabels, changedCount: lastPlan.changedCount, summary });
        });
        btnCancel.addEventListener('click', () => finish(null));

        refresh();
        requestAnimationFrame(() => (activeTab === 'replace' ? frFind : rnPrefix).focus());
    });
}

/* ==========================================================================
   DIFF AGAINST ANOTHER CSF DIALOG (FILTER + SELECTIVE MERGE + COPY TSV)
   ========================================================================== */

export function showCsfDiffDialog({
    currentLabels = [],
    pane = null,
    partnerPane = null,
    currentTargetKey = ''
} = {}) {
    const paneSources = _csfdCollectPaneCsfSources(pane, partnerPane, currentTargetKey);
    const paneOptsHtml = [
        `<option value="">${escapeHtml(paneSources.length > 0 ? t('csf_dlg_pick_pane_ph') : t('csf_dlg_pick_pane_empty'))}</option>`,
        ...paneSources.map((s) => `<option value="${s.id}">${escapeHtml(s.displayLabel)}</option>`)
    ].join('');

    const dialog = _dlgMountDialog({
        title: t('csf_dlg_diff_title'),
        dialogClass: 'dialog-wide csf-wide-dialog',
        bodyHtml: `
            <div class="vxl-dlg-card csf-dlg-card">
                <div class="shp-dlg-inline" style="gap:8px;">
                    <button type="button" class="btn btn-sm btn-primary" id="csfdDfBrowse">${_csfdIcon('folder')}<span>${escapeHtml(t('csf_dlg_diff_btn_disk'))}</span></button>
                    <select id="csfdDfPaneSel" class="select-dark" style="flex:1; min-width:200px;" ${paneSources.length === 0 ? 'disabled' : ''}>${paneOptsHtml}</select>
                    <span class="shp-viewer-badge shp-viewer-badge-fmt" id="csfdDfMetaBadge" hidden></span>
                </div>
                <div class="dialog-path-pill" id="csfdDfSrcPill">${escapeHtml(t('csf_dlg_diff_no_source'))}</div>
            </div>

            <div class="dialog-stats-grid" id="csfdDfStats" style="display:none; grid-template-columns:repeat(4, minmax(0, 1fr));">
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_diff_added'))}</span>
                    <span class="dialog-stat-value repair-badge-ok" id="csfdDfStatAdd">0</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_diff_modified'))}</span>
                    <span class="dialog-stat-value repair-badge-warn" id="csfdDfStatMod">0</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_diff_removed'))}</span>
                    <span class="dialog-stat-value repair-badge-err" id="csfdDfStatRem">0</span>
                </div>
                <div class="dialog-stat-item">
                    <span class="dialog-stat-label">${escapeHtml(t('csf_dlg_diff_unchanged'))}</span>
                    <span class="dialog-stat-value" id="csfdDfStatSame">0</span>
                </div>
            </div>

            <div class="vxl-audit-toolbar" id="csfdDfToolbar" style="display:none;">
                <div class="vxl-audit-filters" role="group" style="flex-wrap:wrap;">
                    <button type="button" class="vxl-audit-filter-btn active" data-csfd-df-flt="changes"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-df-flt="added"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-df-flt="modified"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-df-flt="removed"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-df-flt="unchanged"></button>
                    <button type="button" class="vxl-audit-filter-btn" data-csfd-df-flt="all"></button>
                </div>
                <input type="text" id="csfdDfSearch" class="input-dark" style="flex:1; min-width:140px; height:25px; padding:2px 8px; font-size:11.5px;" placeholder="${escapeHtml(t('csf_search_ph'))}" autocomplete="off" spellcheck="false">
            </div>

            <div class="shp-dlg-inline" id="csfdDfQuickBar" style="display:none; gap:5px;">
                <span style="font-size:11px; color:var(--text-muted);">${escapeHtml(t('csf_dlg_quick_select'))}</span>
                <button type="button" class="suffix-chip-btn" data-csfd-df-sel="added">${escapeHtml(t('csf_dlg_diff_added'))}</button>
                <button type="button" class="suffix-chip-btn" data-csfd-df-sel="modified">${escapeHtml(t('csf_dlg_diff_modified'))}</button>
                <button type="button" class="suffix-chip-btn" data-csfd-df-sel="mergeable">${escapeHtml(t('csf_dlg_diff_sel_both'))}</button>
                <button type="button" class="suffix-chip-btn" data-csfd-df-sel="none">${escapeHtml(t('csf_dlg_sel_none'))}</button>
                <span class="vxl-audit-summary" id="csfdDfSelCount" style="margin-left:auto;"></span>
            </div>

            <div class="vxl-audit-table-wrap csf-diff-wrap" style="max-height:320px;">
                <table class="vxl-audit-table csf-diff-table">
                    <thead>
                        <tr>
                            <th style="width:28px; text-align:center;"><input type="checkbox" id="csfdDfHeadChk" style="accent-color:var(--accent); margin:0;" aria-label="${escapeHtml(t('vxl_dlg_geo_select_all'))}"></th>
                            <th style="width:86px;">${escapeHtml(t('csf_dlg_col_status'))}</th>
                            <th style="width:24%;">${escapeHtml(t('csf_col_label'))}</th>
                            <th>${escapeHtml(t('csf_dlg_diff_col_a'))}</th>
                            <th>${escapeHtml(t('csf_dlg_diff_col_b'))}</th>
                        </tr>
                    </thead>
                    <tbody id="csfdDfBody">
                        <tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(t('csf_dlg_diff_pick_prompt'))}</td></tr>
                    </tbody>
                </table>
            </div>
            <div class="mix-viewer-more-wrap" id="csfdDfMoreWrap" hidden>
                <button type="button" class="mix-viewer-more-btn" id="csfdDfMoreBtn"></button>
            </div>
            <div class="dialog-error-msg" id="csfdDfErr"></div>
        `,
        footerHtml: `
            <button type="button" class="btn dialog-footer-spacer" id="csfdDfCopyTsv" disabled>${_csfdIcon('copy')}<span>${escapeHtml(t('vxl_dlg_audit_copy_tsv'))}</span></button>
            <button type="button" class="btn btn-cancel" id="dlgBtnCancel">${escapeHtml(t('dlg_btn_close'))}</button>
            <button type="button" class="btn btn-accent" id="dlgBtnOk" disabled>${escapeHtml(t('csf_dlg_diff_merge_ok', { count: 0 }))}</button>
        `
    });
    dialog.style.width = 'min(980px, 94vw)';
    dialog.style.maxWidth = '96vw';

    return _dlgRunModal(dialog, null, (finish) => {
        const browseBtn = dialog.querySelector('#csfdDfBrowse');
        const paneSel = dialog.querySelector('#csfdDfPaneSel');
        const metaBadge = dialog.querySelector('#csfdDfMetaBadge');
        const srcPill = dialog.querySelector('#csfdDfSrcPill');
        const statsEl = dialog.querySelector('#csfdDfStats');
        const statAdd = dialog.querySelector('#csfdDfStatAdd');
        const statMod = dialog.querySelector('#csfdDfStatMod');
        const statRem = dialog.querySelector('#csfdDfStatRem');
        const statSame = dialog.querySelector('#csfdDfStatSame');
        const toolbarEl = dialog.querySelector('#csfdDfToolbar');
        const filterBtns = Array.from(dialog.querySelectorAll('[data-csfd-df-flt]'));
        const searchInput = dialog.querySelector('#csfdDfSearch');
        const quickBar = dialog.querySelector('#csfdDfQuickBar');
        const selCountEl = dialog.querySelector('#csfdDfSelCount');
        const headChk = dialog.querySelector('#csfdDfHeadChk');
        const bodyEl = dialog.querySelector('#csfdDfBody');
        const moreWrap = dialog.querySelector('#csfdDfMoreWrap');
        const moreBtn = dialog.querySelector('#csfdDfMoreBtn');
        const errEl = dialog.querySelector('#csfdDfErr');
        const copyTsvBtn = dialog.querySelector('#csfdDfCopyTsv');
        const btnOk = dialog.querySelector('#dlgBtnOk');
        const btnCancel = dialog.querySelector('#dlgBtnCancel');

        let diffRes = null;
        let selectedIdx = new Set();
        let statusFilter = 'changes';
        let renderLimit = _CSFD_TABLE_CHUNK;
        let reqSeq = 0;
        let isLoading = false;

        const isMergeable = (it) => it && (it.status === 'added' || it.status === 'modified');

        const updateButtons = () => {
            const cnt = selectedIdx.size;
            const totalMerge = diffRes && Array.isArray(diffRes.items)
                ? diffRes.items.filter(isMergeable).length
                : 0;
            selCountEl.textContent = t('csf_dlg_selected_of', { selected: cnt, total: totalMerge });
            btnOk.textContent = t('csf_dlg_diff_merge_ok', { count: cnt });
            btnOk.disabled = isLoading || !diffRes || cnt === 0;
            copyTsvBtn.disabled = isLoading || !diffRes || !Array.isArray(diffRes.items) || diffRes.items.length === 0;
        };

        const getFilteredIndices = () => {
            const items = diffRes && Array.isArray(diffRes.items) ? diffRes.items : [];
            const q = String(searchInput.value || '').trim().toLowerCase();
            const out = [];
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (statusFilter === 'changes' && it.status === 'unchanged') continue;
                if (statusFilter !== 'all' && statusFilter !== 'changes' && it.status !== statusFilter) continue;
                if (q) {
                    const hit = String(it.key || '').toLowerCase().includes(q)
                        || String(it.valueA || '').toLowerCase().includes(q)
                        || String(it.valueB || '').toLowerCase().includes(q)
                        || String(it.extraA || '').toLowerCase().includes(q)
                        || String(it.extraB || '').toLowerCase().includes(q);
                    if (!hit) continue;
                }
                out.push(i);
            }
            return out;
        };

        const renderBadge = (status) => {
            if (status === 'added') return `<span class="vxl-audit-badge is-ok">${escapeHtml(t('csf_dlg_diff_added'))}</span>`;
            if (status === 'modified') return `<span class="vxl-audit-badge is-warn">${escapeHtml(t('csf_dlg_diff_modified'))}</span>`;
            if (status === 'removed') return `<span class="vxl-audit-badge is-error">${escapeHtml(t('csf_dlg_diff_removed'))}</span>`;
            return `<span class="vxl-audit-badge">${escapeHtml(t('csf_dlg_diff_unchanged'))}</span>`;
        };

        const renderTable = () => {
            if (!diffRes || !Array.isArray(diffRes.items)) {
                bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(isLoading ? t('csf_dlg_diff_loading') : t('csf_dlg_diff_pick_prompt'))}</td></tr>`;
                moreWrap.hidden = true;
                headChk.checked = false;
                headChk.indeterminate = false;
                updateButtons();
                return;
            }
            const items = diffRes.items;
            const visible = getFilteredIndices();
            if (visible.length === 0) {
                bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(t('csf_empty'))}</td></tr>`;
                moreWrap.hidden = true;
                headChk.checked = false;
                headChk.indeterminate = false;
                updateButtons();
                return;
            }

            let mergeVis = 0;
            let checkedVis = 0;
            for (let i = 0; i < visible.length; i++) {
                if (isMergeable(items[visible[i]])) {
                    mergeVis++;
                    if (selectedIdx.has(visible[i])) checkedVis++;
                }
            }
            headChk.disabled = mergeVis === 0;
            headChk.checked = mergeVis > 0 && checkedVis === mergeVis;
            headChk.indeterminate = checkedVis > 0 && checkedVis < mergeVis;

            const slice = visible.slice(0, renderLimit);
            bodyEl.innerHTML = slice.map((idx) => {
                const it = items[idx];
                const canMerge = isMergeable(it);
                const chkHtml = canMerge
                    ? `<input type="checkbox" data-df-chk="${idx}" ${selectedIdx.has(idx) ? 'checked' : ''} style="accent-color:var(--accent); margin:0;">`
                    : '';
                return `
                    <tr>
                        <td style="text-align:center;">${chkHtml}</td>
                        <td style="white-space:nowrap;">${renderBadge(it.status)}</td>
                        <td class="csf-label-cell" style="font-weight:600; word-break:break-all;">${escapeHtml(it.key || '')}</td>
                        <td class="csf-val-cell" style="word-break:break-word;">${_csfdDescribeCsfStrings(it.valueA, it.extraA)}</td>
                        <td class="csf-val-cell" style="word-break:break-word;">${_csfdDescribeCsfStrings(it.valueB, it.extraB)}</td>
                    </tr>
                `;
            }).join('');

            const remaining = visible.length - slice.length;
            if (remaining > 0) {
                moreWrap.hidden = false;
                moreBtn.textContent = t('mxv_show_more', { remaining });
            } else {
                moreWrap.hidden = true;
            }
            updateButtons();
        };

        const runDiff = async ({ otherPath = null, otherTarget = null, desc = '' }) => {
            const mySeq = ++reqSeq;
            isLoading = true;
            errEl.textContent = '';
            srcPill.textContent = desc;
            srcPill.setAttribute('data-tooltip', desc);
            bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(t('csf_dlg_diff_loading'))}</td></tr>`;
            moreWrap.hidden = true;
            updateButtons();

            try {
                const res = await api.csfDiffAgainst({ currentLabels, otherPath, otherTarget });
                if (mySeq !== reqSeq) return;
                isLoading = false;
                diffRes = res || { items: [] };
                const items = Array.isArray(diffRes.items) ? diffRes.items : [];
                const nAdd = Number(diffRes.addedCount) || 0;
                const nMod = Number(diffRes.modifiedCount) || 0;
                const nRem = Number(diffRes.removedCount) || 0;
                const nSame = Number(diffRes.unchangedCount) || 0;

                metaBadge.textContent = `v${diffRes.otherVersion ?? 3} · ${diffRes.otherLanguageName || ''}`;
                metaBadge.hidden = false;
                statAdd.textContent = String(nAdd);
                statMod.textContent = String(nMod);
                statRem.textContent = String(nRem);
                statSame.textContent = String(nSame);
                statsEl.style.display = 'grid';
                toolbarEl.style.display = 'flex';
                quickBar.style.display = 'flex';

                const nChg = nAdd + nMod + nRem;
                statusFilter = nChg > 0 ? 'changes' : 'all';
                filterBtns.forEach((b) => {
                    const f = b.getAttribute('data-csfd-df-flt');
                    b.classList.toggle('active', f === statusFilter);
                    if (f === 'changes') b.textContent = `${t('csf_dlg_diff_changes')} (${nChg})`;
                    else if (f === 'added') b.textContent = `${t('csf_dlg_diff_added')} (${nAdd})`;
                    else if (f === 'modified') b.textContent = `${t('csf_dlg_diff_modified')} (${nMod})`;
                    else if (f === 'removed') b.textContent = `${t('csf_dlg_diff_removed')} (${nRem})`;
                    else if (f === 'unchanged') b.textContent = `${t('csf_dlg_diff_unchanged')} (${nSame})`;
                    else if (f === 'all') b.textContent = `${t('vxl_dlg_geo_select_all')} (${items.length})`;
                });

                selectedIdx = new Set();
                renderLimit = _CSFD_TABLE_CHUNK;
                renderTable();
            } catch (err) {
                if (mySeq !== reqSeq) return;
                isLoading = false;
                diffRes = null;
                selectedIdx.clear();
                metaBadge.hidden = true;
                statsEl.style.display = 'none';
                toolbarEl.style.display = 'none';
                quickBar.style.display = 'none';
                errEl.textContent = (err && err.message) ? err.message : t('csf_dlg_diff_err');
                renderTable();
            }
        };

        browseBtn.addEventListener('click', async () => {
            try {
                const picked = await api.csfPickImportFile();
                if (!picked) return;
                paneSel.value = '';
                runDiff({ otherPath: String(picked), desc: String(picked) });
            } catch (err) {
                errEl.textContent = (err && err.message) ? err.message : t('vxl_dlg_hva_err_picker');
            }
        });

        paneSel.addEventListener('change', () => {
            const found = paneSources.find((s) => s.id === paneSel.value);
            if (!found) return;
            runDiff({ otherTarget: found.target, desc: found.displayLabel });
        });

        filterBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                statusFilter = btn.getAttribute('data-csfd-df-flt') || 'all';
                filterBtns.forEach((b) => b.classList.toggle('active', b === btn));
                renderLimit = _CSFD_TABLE_CHUNK;
                renderTable();
            });
        });

        let searchTimer = null;
        searchInput.addEventListener('input', () => {
            if (searchTimer) clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                searchTimer = null;
                renderLimit = _CSFD_TABLE_CHUNK;
                renderTable();
            }, 80);
        });

        dialog.querySelectorAll('[data-csfd-df-sel]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (!diffRes || !Array.isArray(diffRes.items)) return;
                const mode = btn.getAttribute('data-csfd-df-sel');
                selectedIdx.clear();
                for (let i = 0; i < diffRes.items.length; i++) {
                    const st = diffRes.items[i].status;
                    if (mode === 'added' && st === 'added') selectedIdx.add(i);
                    else if (mode === 'modified' && st === 'modified') selectedIdx.add(i);
                    else if (mode === 'mergeable' && (st === 'added' || st === 'modified')) selectedIdx.add(i);
                }
                renderTable();
            });
        });

        headChk.addEventListener('change', () => {
            if (!diffRes || !Array.isArray(diffRes.items)) return;
            const visible = getFilteredIndices();
            for (let i = 0; i < visible.length; i++) {
                if (!isMergeable(diffRes.items[visible[i]])) continue;
                if (headChk.checked) selectedIdx.add(visible[i]);
                else selectedIdx.delete(visible[i]);
            }
            renderTable();
        });

        bodyEl.addEventListener('change', (e) => {
            const chk = e.target && e.target.closest ? e.target.closest('[data-df-chk]') : null;
            if (!chk) return;
            const idx = Number(chk.getAttribute('data-df-chk'));
            if (chk.checked) selectedIdx.add(idx);
            else selectedIdx.delete(idx);
            updateButtons();
        });

        moreBtn.addEventListener('click', () => {
            renderLimit += _CSFD_TABLE_CHUNK;
            renderTable();
        });

        copyTsvBtn.addEventListener('click', async () => {
            if (!diffRes || !Array.isArray(diffRes.items)) return;
            const visible = getFilteredIndices();
            const header = ['Status', 'Label', 'CurrentValue', 'CurrentSound', 'OtherValue', 'OtherSound'].join('\t');
            const lines = visible.map((idx) => {
                const it = diffRes.items[idx];
                return [
                    it.status,
                    it.key,
                    it.valueA ?? '',
                    it.extraA ?? '',
                    it.valueB ?? '',
                    it.extraB ?? ''
                ].map(_csfdSanitizeTsvCell).join('\t');
            });
            const ok = await _csfdCopyToClipboard([header, ...lines].join('\n'), dialog);
            if (ok) showNotification(t('csf_copied_toast'), 'success', 2200);
        });

        btnOk.addEventListener('click', () => {
            if (!diffRes || !Array.isArray(diffRes.items) || selectedIdx.size === 0) return;
            const mergeItems = [];
            for (let i = 0; i < diffRes.items.length; i++) {
                if (selectedIdx.has(i) && isMergeable(diffRes.items[i])) {
                    mergeItems.push(diffRes.items[i]);
                }
            }
            finish({ mergeItems });
        });
        btnCancel.addEventListener('click', () => finish(null));
    });
}

/* ==========================================================================
   ENLARGED 2-PANE LIVE MODAL CSF EDITOR (SHARED DRAFT VIA CALLBACKS)
   ========================================================================== */

export function openCsfModalEditor({
    title = '',
    subtitle = '',
    snapshot = null,
    onApplyPatch = null,
    onSave = null,
    onSaveAs = null,
    onOpenImport = null,
    onOpenExport = null,
    onOpenConflicts = null,
    onOpenFindReplace = null,
    onOpenDiff = null
} = {}) {
    const readSnap = () => {
        const s = typeof snapshot === 'function' ? snapshot() : (snapshot || {});
        return {
            version: Number(s && s.version) === 2 ? 2 : (Number(s && s.version) || 3),
            languageId: ((s && s.languageId !== undefined && s.languageId !== null) ? Number(s.languageId) : 0) >>> 0,
            labels: Array.isArray(s && s.labels) ? s.labels : [],
            dirty: !!(s && s.dirty),
            canUndo: !!(s && s.canUndo),
            canRedo: !!(s && s.canRedo),
            fileName: String((s && s.fileName) || title || 'stringtable.csf'),
            audit: (s && s.audit) || null,
            selectedIndex: Number.isInteger(s && s.selectedIndex) ? s.selectedIndex : null
        };
    };

    let curSnap = readSnap();
    const displayTitle = String(title || curSnap.fileName || t('viewer_label_csf'));
    const subText = String(subtitle || '');

    const pageSizeOpts = _CSFD_PAGE_SIZES.map(
        (n) => `<option value="${n}" ${n === 100 ? 'selected' : ''}>${n}</option>`
    ).join('');

    const dialog = _dlgMountDialog({
        title: displayTitle,
        dialogClass: 'csf-modal-dialog',
        bodyHtml: `
            <div class="csf-toolbar-row shp-dlg-inline" style="gap:6px; padding:6px 8px; background:var(--bg-header); border:1px solid var(--border-subtle); border-radius:4px; flex-shrink:0;">
                <select id="csfdMeVer" class="select-dark" style="width:auto; height:25px; padding:0 6px; font-size:11px;" data-tooltip="${escapeHtml(t('tt_csf_dlg_version'))}">
                    <option value="3">v3</option>
                    <option value="2">v2</option>
                </select>
                <select id="csfdMeLang" class="select-dark" style="width:auto; max-width:200px; height:25px; padding:0 6px; font-size:11px;" data-tooltip="${escapeHtml(t('tt_csf_dlg_language'))}">${_csfdRenderLangOptions(curSnap.languageId)}</select>
                <input type="number" id="csfdMeLangCustom" class="input-dark mono" style="width:92px; height:25px; padding:0 6px; font-size:11px; display:none;" step="1" min="-2147483648" max="4294967295">
                <span class="shp-viewer-badge" id="csfdMeBadgeLbl"></span>
                <span class="shp-viewer-badge" id="csfdMeBadgeStr"></span>
                <span class="shp-viewer-badge" id="csfdMeBadgeSnd"></span>
                <button type="button" class="vxl-audit-badge is-warn" id="csfdMeBadgeConf" style="cursor:pointer;" hidden></button>
                <span class="shp-viewer-badge shp-viewer-badge-ro" id="csfdMeDirtyBadge" hidden>● ${escapeHtml(t('csf_dlg_unsaved'))}</span>
                <div class="shp-dlg-inline" style="margin-left:auto; gap:4px;">
                    <button type="button" class="btn btn-sm btn-primary" data-me-act="add">${_csfdIcon('plus')}<span>${escapeHtml(t('csf_dlg_me_add'))}</span></button>
                    ${typeof onSave === 'function' ? `<button type="button" class="btn btn-sm btn-accent" data-me-act="save">${escapeHtml(t('shp_ed_btn_save'))}</button>` : ''}
                    ${typeof onSaveAs === 'function' ? `<button type="button" class="btn btn-sm" data-me-act="saveAs">${escapeHtml(t('shp_ed_btn_save_as'))}</button>` : ''}
                    <button type="button" class="btn btn-sm" data-me-act="undo" data-tooltip="${escapeHtml(t('tt_csf_dlg_me_undo'))}">↶</button>
                    <button type="button" class="btn btn-sm" data-me-act="redo" data-tooltip="${escapeHtml(t('tt_csf_dlg_me_redo'))}">↷</button>
                    ${typeof onOpenImport === 'function' ? `<button type="button" class="btn btn-sm" data-me-act="import">${escapeHtml(t('csf_dlg_me_import'))}</button>` : ''}
                    ${typeof onOpenExport === 'function' ? `<button type="button" class="btn btn-sm" data-me-act="export">${escapeHtml(t('vxl_dlg_geo_ok'))}…</button>` : ''}
                    ${typeof onOpenConflicts === 'function' ? `<button type="button" class="btn btn-sm" data-me-act="conflicts">${escapeHtml(t('csf_dlg_me_conflicts'))}</button>` : ''}
                    ${typeof onOpenFindReplace === 'function' ? `<button type="button" class="btn btn-sm" data-me-act="findReplace">${escapeHtml(t('csf_dlg_me_find_replace'))}</button>` : ''}
                    ${typeof onOpenDiff === 'function' ? `<button type="button" class="btn btn-sm" data-me-act="diff">${escapeHtml(t('csf_dlg_me_diff'))}</button>` : ''}
                </div>
            </div>

            <div class="csf-filter-strip shp-dlg-inline" style="gap:6px; flex-shrink:0;">
                <input type="text" id="csfdMeSearch" class="input-dark" style="flex:1; min-width:170px; height:26px; padding:2px 8px; font-size:11.5px;" placeholder="${escapeHtml(t('csf_search_ph'))}" autocomplete="off" spellcheck="false">
                <select id="csfdMeScope" class="select-dark" style="width:auto; height:26px; padding:0 6px; font-size:11px;">
                    <option value="all" selected>${escapeHtml(t('csf_dlg_field_all'))}</option>
                    <option value="label">${escapeHtml(t('csf_col_label'))}</option>
                    <option value="value">${escapeHtml(t('csf_col_value'))}</option>
                    <option value="sound">${escapeHtml(t('csf_dlg_field_sound'))}</option>
                </select>
                <button type="button" class="vxl-audit-filter-btn" id="csfdMeCase" data-tooltip="${escapeHtml(t('csf_dlg_opt_case'))}">Aa</button>
                <button type="button" class="vxl-audit-filter-btn" id="csfdMeRegex" data-tooltip="RegEx">.*</button>
                <select id="csfdMeCat" class="select-dark mono" style="width:auto; max-width:130px; height:26px; padding:0 6px; font-size:11px;"></select>
                <div class="vxl-audit-filters" role="group">
                    <button type="button" class="vxl-audit-filter-btn active" data-me-chip="all">${escapeHtml(t('vxl_dlg_geo_select_all'))}</button>
                    <button type="button" class="vxl-audit-filter-btn" data-me-chip="conflicts">${escapeHtml(t('csf_dlg_me_conflicts'))}</button>
                    <button type="button" class="vxl-audit-filter-btn" data-me-chip="empty">${escapeHtml(t('csf_dlg_empty_str'))}</button>
                    <button type="button" class="vxl-audit-filter-btn" data-me-chip="sound">${escapeHtml(t('csf_dlg_field_sound'))}</button>
                    <button type="button" class="vxl-audit-filter-btn" data-me-chip="multi">${escapeHtml(t('csf_dlg_conf_tab_multi'))}</button>
                </div>
                <select id="csfdMeSort" class="select-dark" style="width:auto; height:26px; padding:0 6px; font-size:11px;">
                    <option value="binary" selected>${escapeHtml(t('csf_dlg_sort_binary'))}</option>
                    <option value="label_asc">${escapeHtml(t('csf_dlg_sort_lbl_asc'))}</option>
                    <option value="label_desc">${escapeHtml(t('csf_dlg_sort_lbl_desc'))}</option>
                    <option value="value_asc">${escapeHtml(t('csf_dlg_sort_val_asc'))}</option>
                    <option value="conflicts">${escapeHtml(t('csf_dlg_sort_conflicts'))}</option>
                </select>
                <select id="csfdMePageSize" class="select-dark mono" style="width:auto; height:26px; padding:0 6px; font-size:11px;">${pageSizeOpts}</select>
            </div>

            <div class="csf-modal-split" style="display:flex; gap:10px; flex:1; min-height:0; overflow:hidden;">
                <div class="csf-modal-left" style="flex:1 1 60%; min-width:0; display:flex; flex-direction:column; gap:6px; min-height:0;">
                    <div class="shp-dlg-inline" id="csfdMeBulkBar" style="display:none; padding:4px 8px; background:#141925; border:1px solid var(--border-subtle); border-radius:4px; gap:6px;">
                        <span class="mono" id="csfdMeBulkCount" style="font-size:11px; color:var(--accent);"></span>
                        <button type="button" class="suffix-chip-btn" id="csfdMeBulkCopy">${escapeHtml(t('csf_btn_copy_all'))}</button>
                        <button type="button" class="suffix-chip-btn" id="csfdMeBulkDel" style="color:#feb2b2; border-color:rgba(255,68,68,0.5);">${escapeHtml(t('csf_dlg_btn_delete'))}</button>
                        <button type="button" class="suffix-chip-btn" id="csfdMeBulkClear" style="margin-left:auto;">${escapeHtml(t('csf_dlg_sel_none'))}</button>
                    </div>
                    <div class="vxl-audit-table-wrap" style="flex:1; max-height:none; min-height:0;">
                        <table class="vxl-audit-table">
                            <thead>
                                <tr>
                                    <th style="width:28px; text-align:center;"><input type="checkbox" id="csfdMeHeadChk" style="accent-color:var(--accent); margin:0;" aria-label="${escapeHtml(t('vxl_dlg_geo_select_all'))}"></th>
                                    <th style="width:46px;">#</th>
                                    <th style="width:32%;">${escapeHtml(t('csf_col_label'))}</th>
                                    <th>${escapeHtml(t('csf_col_value'))}</th>
                                    <th style="width:110px;">${escapeHtml(t('csf_dlg_field_sound'))}</th>
                                </tr>
                            </thead>
                            <tbody id="csfdMeBody"></tbody>
                        </table>
                    </div>
                    <div class="shp-dlg-inline" style="justify-content:space-between; flex-shrink:0;">
                        <span class="mono" id="csfdMePageInfo" style="font-size:11px; color:var(--text-muted);"></span>
                        <div class="shp-dlg-inline" style="gap:4px;">
                            <button type="button" class="btn btn-sm" id="csfdMePrev">${escapeHtml(t('csf_btn_prev'))}</button>
                            <button type="button" class="btn btn-sm" id="csfdMeNext">${escapeHtml(t('csf_btn_next'))}</button>
                        </div>
                    </div>
                </div>

                <div class="csf-modal-right vxl-dlg-card" style="flex:0 0 38%; min-width:290px; max-width:480px; overflow-y:auto; min-height:0;">
                    <div id="csfdMeEmptyPane" class="dlg-checkbox-hint" style="margin:auto; text-align:center; padding:24px;">${escapeHtml(t('csf_dlg_me_select_hint'))}</div>
                    <div id="csfdMeEditorPane" style="display:none; flex-direction:column; gap:9px; height:100%;">
                        <div class="shp-dlg-inline" style="justify-content:space-between;">
                            <span class="vxl-dlg-section-title" id="csfdMeEntryTitle"></span>
                            <div class="shp-dlg-inline" style="gap:4px;">
                                <button type="button" class="btn btn-sm" id="csfdMeDup">${escapeHtml(t('dlg_dup_ok'))}</button>
                                <button type="button" class="btn btn-sm btn-danger" id="csfdMeDel">${escapeHtml(t('csf_dlg_btn_delete'))}</button>
                            </div>
                        </div>
                        <div class="form-field-stack">
                            <label for="csfdMeLblInput">${escapeHtml(t('csf_col_label'))}</label>
                            <input type="text" id="csfdMeLblInput" class="input-dark mono" autocomplete="off" spellcheck="false">
                            <div class="dialog-warning-box" id="csfdMeLblWarn" style="display:none; padding:5px 8px; font-size:11px;"></div>
                        </div>
                        <div class="shp-dlg-inline" style="justify-content:space-between; gap:6px;">
                            <label for="csfdMeVarSel" style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(t('csf_dlg_me_variant'))}</label>
                            <select id="csfdMeVarSel" class="select-dark mono" style="flex:1; height:25px; padding:0 6px; font-size:11px;"></select>
                            <button type="button" class="suffix-chip-btn" id="csfdMeAddVar">+ ${escapeHtml(t('csf_dlg_me_variant'))}</button>
                            <button type="button" class="suffix-chip-btn" id="csfdMeRemVar">−</button>
                        </div>
                        <div class="form-field-stack" style="flex:1; min-height:140px;">
                            <div class="shp-dlg-inline" style="justify-content:space-between;">
                                <label for="csfdMeValInput">${escapeHtml(t('csf_col_value'))}</label>
                                <span class="mono" id="csfdMeValStats" style="font-size:10.5px; color:var(--text-muted);"></span>
                            </div>
                            <textarea id="csfdMeValInput" class="input-dark mono" style="flex:1; min-height:140px; resize:vertical; line-height:1.45; white-space:pre-wrap;"></textarea>
                        </div>
                        <div class="form-field-stack">
                            <label for="csfdMeSndInput">${escapeHtml(t('csf_dlg_me_sound_label'))}</label>
                            <input type="text" id="csfdMeSndInput" class="input-dark mono" placeholder="WRTS (optional)" autocomplete="off" spellcheck="false">
                            <div class="dialog-warning-box" id="csfdMeSndWarn" style="display:none; padding:5px 8px; font-size:11px;"></div>
                        </div>
                    </div>
                </div>
            </div>
        `,
        footerHtml: `
            <span class="dlg-checkbox-hint dialog-footer-spacer">${escapeHtml(t('csf_dlg_me_shortcuts_hint'))}</span>
            <button type="button" class="btn btn-cancel" id="dlgBtnClose">${escapeHtml(t('dlg_btn_close'))}</button>
        `
    });
    dialog.style.width = 'min(95vw, 1320px)';
    dialog.style.maxWidth = '96vw';
    dialog.style.height = 'min(92vh, 860px)';
    dialog.style.maxHeight = '94vh';
    const bodyWrap = dialog.querySelector('.dialog-body');
    if (bodyWrap) {
        bodyWrap.style.overflow = 'hidden';
        bodyWrap.style.padding = '10px 12px';
        bodyWrap.style.gap = '8px';
    }
    if (subText) {
        const h3 = dialog.querySelector('.dialog-header h3');
        if (h3) {
            h3.innerHTML = `${escapeHtml(displayTitle)} <span style="font-size:11px; font-weight:500; color:var(--text-muted); text-transform:none; letter-spacing:0; margin-left:6px;">${escapeHtml(subText)}</span>`;
        }
    }

    return _dlgRunModal(dialog, undefined, (finish) => {
        const verSel = dialog.querySelector('#csfdMeVer');
        const langSel = dialog.querySelector('#csfdMeLang');
        const langCustom = dialog.querySelector('#csfdMeLangCustom');
        const badgeLbl = dialog.querySelector('#csfdMeBadgeLbl');
        const badgeStr = dialog.querySelector('#csfdMeBadgeStr');
        const badgeSnd = dialog.querySelector('#csfdMeBadgeSnd');
        const badgeConf = dialog.querySelector('#csfdMeBadgeConf');
        const dirtyBadge = dialog.querySelector('#csfdMeDirtyBadge');
        const undoBtn = dialog.querySelector('[data-me-act="undo"]');
        const redoBtn = dialog.querySelector('[data-me-act="redo"]');
        const searchInput = dialog.querySelector('#csfdMeSearch');
        const scopeSel = dialog.querySelector('#csfdMeScope');
        const caseBtn = dialog.querySelector('#csfdMeCase');
        const regexBtn = dialog.querySelector('#csfdMeRegex');
        const catSel = dialog.querySelector('#csfdMeCat');
        const chipBtns = Array.from(dialog.querySelectorAll('[data-me-chip]'));
        const sortSel = dialog.querySelector('#csfdMeSort');
        const pageSizeSel = dialog.querySelector('#csfdMePageSize');
        const bulkBar = dialog.querySelector('#csfdMeBulkBar');
        const bulkCount = dialog.querySelector('#csfdMeBulkCount');
        const bulkCopyBtn = dialog.querySelector('#csfdMeBulkCopy');
        const bulkDelBtn = dialog.querySelector('#csfdMeBulkDel');
        const bulkClearBtn = dialog.querySelector('#csfdMeBulkClear');
        const headChk = dialog.querySelector('#csfdMeHeadChk');
        const bodyEl = dialog.querySelector('#csfdMeBody');
        const pageInfo = dialog.querySelector('#csfdMePageInfo');
        const prevBtn = dialog.querySelector('#csfdMePrev');
        const nextBtn = dialog.querySelector('#csfdMeNext');
        const emptyPane = dialog.querySelector('#csfdMeEmptyPane');
        const editorPane = dialog.querySelector('#csfdMeEditorPane');
        const entryTitle = dialog.querySelector('#csfdMeEntryTitle');
        const dupBtn = dialog.querySelector('#csfdMeDup');
        const delBtn = dialog.querySelector('#csfdMeDel');
        const lblInput = dialog.querySelector('#csfdMeLblInput');
        const lblWarn = dialog.querySelector('#csfdMeLblWarn');
        const varSel = dialog.querySelector('#csfdMeVarSel');
        const addVarBtn = dialog.querySelector('#csfdMeAddVar');
        const remVarBtn = dialog.querySelector('#csfdMeRemVar');
        const valInput = dialog.querySelector('#csfdMeValInput');
        const valStats = dialog.querySelector('#csfdMeValStats');
        const sndInput = dialog.querySelector('#csfdMeSndInput');
        const sndWarn = dialog.querySelector('#csfdMeSndWarn');
        const btnClose = dialog.querySelector('#dlgBtnClose');

        let activeIndex = curSnap.labels.length > 0
            ? (curSnap.selectedIndex !== null ? Math.min(curSnap.labels.length - 1, Math.max(0, curSnap.selectedIndex)) : 0)
            : -1;
        let activeVariant = 0;
        let caseSens = false;
        let useRegex = false;
        let chipFilter = 'all';
        let page = 0;
        let pageSize = 100;
        let checkedSet = new Set();
        let filteredIdx = [];
        let audit = _csfdAuditLabels(curSnap.labels);
        let pendingLblDirty = false;
        let pendingStrDirty = false;
        let isPopulating = false;

        const dispatchPatch = async (action) => {
            if (typeof onApplyPatch !== 'function') return curSnap;
            const res = await onApplyPatch(action);
            if (res && typeof res === 'object' && Array.isArray(res.labels)) {
                curSnap = {
                    ...curSnap,
                    ...res,
                    languageId: (Number(res.languageId ?? curSnap.languageId) >>> 0)
                };
            } else {
                curSnap = readSnap();
            }
            return curSnap;
        };

        const flushPendingEdits = async () => {
            if (activeIndex < 0 || activeIndex >= curSnap.labels.length) {
                pendingLblDirty = false;
                pendingStrDirty = false;
                return;
            }
            const lbl = curSnap.labels[activeIndex];
            if (pendingLblDirty) {
                pendingLblDirty = false;
                const newName = String(lblInput.value ?? '');
                if (lbl && newName !== String(lbl.name ?? '')) {
                    await dispatchPatch({ type: 'updateLabel', index: activeIndex, name: newName });
                }
            }
            if (pendingStrDirty) {
                pendingStrDirty = false;
                const curLbl = curSnap.labels[activeIndex];
                const curSt = curLbl && Array.isArray(curLbl.strings) ? curLbl.strings[activeVariant] : null;
                if (curSt) {
                    const newVal = String(valInput.value ?? '');
                    const newExtra = _csfdNormalizeExtra(sndInput.value);
                    if (newVal !== String(curSt.value ?? '') || newExtra !== _csfdNormalizeExtra(curSt.extra)) {
                        await dispatchPatch({
                            type: 'updateString',
                            index: activeIndex,
                            stringIndex: activeVariant,
                            value: newVal,
                            extra: newExtra
                        });
                    }
                }
            }
        };

        const syncEditorWarnings = () => {
            if (activeIndex < 0 || activeIndex >= curSnap.labels.length) return;
            const nm = String(lblInput.value ?? '');
            const warns = [];
            if (!nm.trim()) warns.push(t('csf_dlg_conf_tag_empty_lbl'));
            else if (nm !== nm.trim()) warns.push(t('csf_dlg_conf_tag_padded'));
            const badLbl = _csfdFindBadCp1252Chars(nm);
            if (badLbl.length > 0) warns.push(`CP1252: [${badLbl.slice(0, 6).join(' ')}]`);
            if (nm.trim()) {
                const low = nm.toLowerCase();
                let exact = 0;
                let caseOnly = 0;
                for (let i = 0; i < curSnap.labels.length; i++) {
                    if (i === activeIndex) continue;
                    const o = String(curSnap.labels[i].name ?? '');
                    if (o === nm) exact++;
                    else if (o.toLowerCase() === low) caseOnly++;
                }
                if (exact > 0) warns.push(t('csf_dlg_me_dup_exact', { count: exact }));
                if (caseOnly > 0) warns.push(t('csf_dlg_me_dup_case', { count: caseOnly }));
            }
            lblWarn.textContent = warns.join(' · ');
            lblWarn.style.display = warns.length > 0 ? 'block' : 'none';

            const snd = String(sndInput.value ?? '');
            const badSnd = _csfdFindBadCp1252Chars(snd);
            if (badSnd.length > 0) {
                sndWarn.textContent = `CP1252: [${badSnd.slice(0, 6).join(' ')}]`;
                sndWarn.style.display = 'block';
            } else {
                sndWarn.style.display = 'none';
            }

            const v = String(valInput.value ?? '');
            const lineCnt = v.length === 0 ? 0 : v.split(/\r\n|\r|\n/).length;
            valStats.textContent = t('csf_dlg_me_val_stats', { chars: v.length, lines: lineCnt });
        };

        const renderEditorPane = () => {
            isPopulating = true;
            if (activeIndex < 0 || activeIndex >= curSnap.labels.length) {
                emptyPane.style.display = 'block';
                editorPane.style.display = 'none';
                isPopulating = false;
                return;
            }
            const lbl = curSnap.labels[activeIndex];
            const strs = Array.isArray(lbl.strings) ? lbl.strings : [];
            if (activeVariant >= strs.length) activeVariant = Math.max(0, strs.length - 1);

            emptyPane.style.display = 'none';
            editorPane.style.display = 'flex';
            entryTitle.textContent = `#${activeIndex + 1} / ${curSnap.labels.length}`;
            lblInput.value = String(lbl.name ?? '');

            if (strs.length === 0) {
                varSel.innerHTML = `<option value="-1">${escapeHtml(t('csf_dlg_me_no_variants'))}</option>`;
                varSel.disabled = true;
                remVarBtn.disabled = true;
                valInput.value = '';
                valInput.disabled = true;
                sndInput.value = '';
                sndInput.disabled = true;
            } else {
                varSel.innerHTML = strs.map((_, i) => `<option value="${i}" ${i === activeVariant ? 'selected' : ''}>#${i + 1} / ${strs.length}</option>`).join('');
                varSel.disabled = strs.length <= 1;
                remVarBtn.disabled = strs.length === 0;
                const st = strs[activeVariant] || { value: '', extra: null };
                valInput.disabled = false;
                valInput.value = String(st.value ?? '');
                sndInput.disabled = false;
                sndInput.value = st.extra ? String(st.extra) : '';
            }
            pendingLblDirty = false;
            pendingStrDirty = false;
            syncEditorWarnings();
            isPopulating = false;
        };

        const renderHeaderAndCategories = () => {
            const labels = curSnap.labels;
            let totalStr = 0;
            let totalSnd = 0;
            const catCounts = new Map();
            for (let i = 0; i < labels.length; i++) {
                const strs = Array.isArray(labels[i].strings) ? labels[i].strings : [];
                totalStr += strs.length;
                for (let s = 0; s < strs.length; s++) {
                    if (_csfdNormalizeExtra(strs[s].extra)) totalSnd++;
                }
                const cat = _csfdExtractCategory(labels[i].name);
                if (cat) catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
            }

            const curVerStr = String(curSnap.version >>> 0);
            let customVerOpt = verSel.querySelector('option[data-custom-ver]');
            if (curVerStr !== '2' && curVerStr !== '3') {
                if (!customVerOpt) {
                    customVerOpt = document.createElement('option');
                    customVerOpt.setAttribute('data-custom-ver', '1');
                    verSel.appendChild(customVerOpt);
                }
                customVerOpt.value = curVerStr;
                customVerOpt.textContent = `CSF v${curVerStr}`;
            } else if (customVerOpt) {
                customVerOpt.remove();
            }
            verSel.value = curVerStr;
            const langU32 = curSnap.languageId >>> 0;
            if (_CSFD_KNOWN_LANG_IDS.has(langU32)) {
                langSel.value = String(langU32);
                langCustom.style.display = 'none';
            } else {
                langSel.value = 'custom';
                langCustom.style.display = 'inline-block';
                langCustom.value = _csfdFormatLangCustomDisplay(langU32);
            }

            badgeLbl.textContent = t('csf_labels_count', { count: labels.length });
            badgeStr.textContent = t('csf_strings_count', { count: totalStr });
            badgeSnd.textContent = `${t('csf_dlg_field_sound')}: ${totalSnd}`;
            dirtyBadge.hidden = !curSnap.dirty;
            if (undoBtn) undoBtn.disabled = !curSnap.canUndo;
            if (redoBtn) redoBtn.disabled = !curSnap.canRedo;

            if (audit.issueCount > 0) {
                badgeConf.hidden = false;
                badgeConf.className = `vxl-audit-badge ${audit.exactDupGroups.length > 0 ? 'is-error' : 'is-warn'}`;
                badgeConf.textContent = `⚠ ${audit.issueCount}`;
            } else {
                badgeConf.hidden = true;
            }

            const prevCat = catSel.value || '';
            const sortedCats = Array.from(catCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
            catSel.innerHTML = [
                `<option value="">${escapeHtml(t('csf_dlg_cat_all'))}</option>`,
                ...sortedCats.map(([c, n]) => `<option value="${escapeHtml(c)}" ${c === prevCat ? 'selected' : ''}>${escapeHtml(c)} (${n})</option>`)
            ].join('');
        };

        const computeFiltered = () => {
            const labels = curSnap.labels;
            const rawQ = String(searchInput.value || '').trim();
            const scope = scopeSel.value || 'all';
            const cat = catSel.value || '';
            let rx = null;
            searchInput.classList.remove('is-error');
            if (rawQ) {
                const built = _csfdBuildRegex(rawQ, { isRegex: useRegex, caseSensitive: caseSens, global: false });
                if (built.error) {
                    searchInput.classList.add('is-error');
                    filteredIdx = [];
                    return;
                }
                rx = built.regex;
            }

            const out = [];
            for (let i = 0; i < labels.length; i++) {
                const lbl = labels[i];
                const fl = audit.rowFlags[i] || {};
                const strs = Array.isArray(lbl.strings) ? lbl.strings : [];

                if (cat && _csfdExtractCategory(lbl.name) !== cat) continue;
                if (chipFilter === 'conflicts' && !fl.hasConflict) continue;
                if (chipFilter === 'empty' && !fl.emptyVal && !fl.zero) continue;
                if (chipFilter === 'sound' && !strs.some((s) => _csfdNormalizeExtra(s.extra))) continue;
                if (chipFilter === 'multi' && strs.length <= 1) continue;

                if (rx) {
                    const hitLbl = (scope === 'all' || scope === 'label') && rx.test(String(lbl.name ?? ''));
                    const hitVal = (scope === 'all' || scope === 'value') && strs.some((s) => rx.test(String(s.value ?? '')));
                    const hitSnd = (scope === 'all' || scope === 'sound') && strs.some((s) => s.extra && rx.test(String(s.extra)));
                    if (!hitLbl && !hitVal && !hitSnd) continue;
                }
                out.push(i);
            }

            const sortMode = sortSel.value || 'binary';
            if (sortMode === 'label_asc') {
                out.sort((a, b) => String(labels[a].name || '').localeCompare(String(labels[b].name || ''), undefined, { sensitivity: 'base' }));
            } else if (sortMode === 'label_desc') {
                out.sort((a, b) => String(labels[b].name || '').localeCompare(String(labels[a].name || ''), undefined, { sensitivity: 'base' }));
            } else if (sortMode === 'value_asc') {
                const vOf = (i) => String((labels[i].strings && labels[i].strings[0] && labels[i].strings[0].value) || '');
                out.sort((a, b) => vOf(a).localeCompare(vOf(b), undefined, { sensitivity: 'base' }));
            } else if (sortMode === 'conflicts') {
                const rank = (i) => {
                    const fl = audit.rowFlags[i] || {};
                    if (fl.exactDup) return 0;
                    if (fl.caseDup) return 1;
                    if (fl.badName || fl.badCp1252) return 2;
                    return 3;
                };
                out.sort((a, b) => (rank(a) - rank(b)) || (a - b));
            }
            filteredIdx = out;
        };

        const renderTable = () => {
            computeFiltered();
            const labels = curSnap.labels;
            const totalPages = Math.max(1, Math.ceil(filteredIdx.length / pageSize));
            if (page >= totalPages) page = totalPages - 1;
            if (page < 0) page = 0;

            const start = page * pageSize;
            const slice = filteredIdx.slice(start, start + pageSize);

            bulkBar.style.display = checkedSet.size > 0 ? 'flex' : 'none';
            bulkCount.textContent = t('csf_dlg_selected_of', { selected: checkedSet.size, total: labels.length });

            if (slice.length === 0) {
                bodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="5">${escapeHtml(t('csf_empty'))}</td></tr>`;
                headChk.checked = false;
                headChk.indeterminate = false;
            } else {
                let cInPage = 0;
                for (const idx of slice) {
                    if (checkedSet.has(idx)) cInPage++;
                }
                headChk.checked = cInPage === slice.length;
                headChk.indeterminate = cInPage > 0 && cInPage < slice.length;

                bodyEl.innerHTML = slice.map((idx) => {
                    const lbl = labels[idx];
                    const fl = audit.rowFlags[idx] || {};
                    const strs = Array.isArray(lbl.strings) ? lbl.strings : [];
                    const first = strs[0] || null;
                    const rowCls = [
                        idx === activeIndex ? 'is-selected' : '',
                        fl.exactDup ? 'is-dup-exact' : (fl.caseDup ? 'is-dup-case' : ''),
                        fl.badCp1252 ? 'is-bad-cp1252' : ''
                    ].filter(Boolean).join(' ');
                    const tint = idx === activeIndex
                        ? 'background:rgba(0,255,170,0.14);'
                        : (fl.exactDup ? 'background:rgba(255,68,68,0.10);' : (fl.caseDup ? 'background:rgba(236,201,75,0.09);' : ''));
                    const multiTag = strs.length > 1 ? ` <span class="shp-viewer-badge">×${strs.length}</span>` : '';
                    const sndTxt = first && _csfdNormalizeExtra(first.extra) ? first.extra : '';
                    return `
                        <tr class="${rowCls}" data-me-row="${idx}" style="cursor:pointer; ${tint}">
                            <td style="text-align:center;"><input type="checkbox" data-me-chk="${idx}" ${checkedSet.has(idx) ? 'checked' : ''} style="accent-color:var(--accent); margin:0;"></td>
                            <td style="color:var(--text-muted);">${idx + 1}</td>
                            <td class="csf-label-cell" style="font-weight:600; word-break:break-all;">${escapeHtml(lbl.name || '')}${multiTag}</td>
                            <td class="csf-val-cell" style="word-break:break-word;">${first ? escapeHtml(_csfdFormatSingleLine(first.value, 110)) : '<em style="opacity:0.5;">—</em>'}</td>
                            <td style="color:#7dd3fc; word-break:break-all;">${escapeHtml(sndTxt)}</td>
                        </tr>
                    `;
                }).join('');
            }

            pageInfo.textContent = t('csf_page_info', {
                page: page + 1,
                totalPages,
                shown: filteredIdx.length,
                total: labels.length
            });
            prevBtn.disabled = page <= 0;
            nextBtn.disabled = page >= totalPages - 1;
        };

        const fullRefresh = (keepEditorFocus = false) => {
            audit = _csfdAuditLabels(curSnap.labels);
            checkedSet = new Set(Array.from(checkedSet).filter((i) => i >= 0 && i < curSnap.labels.length));
            if (activeIndex >= curSnap.labels.length) activeIndex = curSnap.labels.length - 1;
            renderHeaderAndCategories();
            renderTable();
            if (!keepEditorFocus) renderEditorPane();
            else syncEditorWarnings();
        };

        const commitHeader = async () => {
            const lid = _csfdParseLangId(langSel.value, langCustom.value);
            if (lid === null) return;
            const parsedVer = Number(verSel.value);
            const nextVer = Number.isInteger(parsedVer) && parsedVer >= 0 ? (parsedVer >>> 0) : (curSnap.version >>> 0);
            await dispatchPatch({
                type: 'setHeader',
                version: nextVer,
                languageId: lid
            });
            fullRefresh(true);
        };

        verSel.addEventListener('change', commitHeader);
        langSel.addEventListener('change', () => {
            langCustom.style.display = langSel.value === 'custom' ? 'inline-block' : 'none';
            if (langSel.value !== 'custom') commitHeader();
        });
        langCustom.addEventListener('change', commitHeader);

        badgeConf.addEventListener('click', () => {
            chipFilter = 'conflicts';
            chipBtns.forEach((b) => b.classList.toggle('active', b.getAttribute('data-me-chip') === 'conflicts'));
            page = 0;
            renderTable();
        });

        let searchTimer = null;
        searchInput.addEventListener('input', () => {
            if (searchTimer) clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                searchTimer = null;
                page = 0;
                renderTable();
            }, 80);
        });
        [scopeSel, catSel, sortSel].forEach((el) => el.addEventListener('change', () => { page = 0; renderTable(); }));
        pageSizeSel.addEventListener('change', () => {
            pageSize = Math.max(50, Math.min(500, Number(pageSizeSel.value) || 100));
            page = 0;
            renderTable();
        });
        caseBtn.addEventListener('click', () => {
            caseSens = !caseSens;
            caseBtn.classList.toggle('active', caseSens);
            page = 0;
            renderTable();
        });
        regexBtn.addEventListener('click', () => {
            useRegex = !useRegex;
            regexBtn.classList.toggle('active', useRegex);
            page = 0;
            renderTable();
        });
        chipBtns.forEach((b) => {
            b.addEventListener('click', () => {
                chipFilter = b.getAttribute('data-me-chip') || 'all';
                chipBtns.forEach((x) => x.classList.toggle('active', x === b));
                page = 0;
                renderTable();
            });
        });

        prevBtn.addEventListener('click', () => { if (page > 0) { page--; renderTable(); } });
        nextBtn.addEventListener('click', () => { page++; renderTable(); });

        headChk.addEventListener('change', () => {
            const slice = filteredIdx.slice(page * pageSize, (page + 1) * pageSize);
            for (const idx of slice) {
                if (headChk.checked) checkedSet.add(idx);
                else checkedSet.delete(idx);
            }
            renderTable();
        });

        bodyEl.addEventListener('click', async (e) => {
            const chk = e.target && e.target.closest ? e.target.closest('[data-me-chk]') : null;
            if (chk) {
                const idx = Number(chk.getAttribute('data-me-chk'));
                if (chk.checked) checkedSet.add(idx);
                else checkedSet.delete(idx);
                renderTable();
                return;
            }
            const tr = e.target && e.target.closest ? e.target.closest('[data-me-row]') : null;
            if (!tr) return;
            const idx = Number(tr.getAttribute('data-me-row'));
            if (!Number.isInteger(idx) || idx === activeIndex) return;
            await flushPendingEdits();
            activeIndex = idx;
            activeVariant = 0;
            fullRefresh(false);
        });

        bulkClearBtn.addEventListener('click', () => { checkedSet.clear(); renderTable(); });
        bulkCopyBtn.addEventListener('click', async () => {
            const rows = Array.from(checkedSet).sort((a, b) => a - b).map((i) => {
                const l = curSnap.labels[i];
                const s = (l && l.strings && l.strings[0]) || { value: '', extra: '' };
                return [l ? l.name : '', s.value, s.extra || ''].map(_csfdSanitizeTsvCell).join('\t');
            });
            const ok = await _csfdCopyToClipboard(rows.join('\n'), dialog);
            if (ok) showNotification(t('csf_copied_toast'), 'success', 2000);
        });
        bulkDelBtn.addEventListener('click', async () => {
            const indices = Array.from(checkedSet).sort((a, b) => a - b);
            if (indices.length === 0) return;
            await flushPendingEdits();
            await dispatchPatch({ type: 'deleteLabels', indices });
            checkedSet.clear();
            fullRefresh(false);
        });

        // Right-pane entry editing
        lblInput.addEventListener('input', () => {
            if (isPopulating) return;
            pendingLblDirty = true;
            syncEditorWarnings();
        });
        lblInput.addEventListener('blur', async () => {
            if (!pendingLblDirty) return;
            await flushPendingEdits();
            fullRefresh(true);
        });
        valInput.addEventListener('input', () => {
            if (isPopulating) return;
            pendingStrDirty = true;
            syncEditorWarnings();
        });
        valInput.addEventListener('blur', async () => {
            if (!pendingStrDirty) return;
            await flushPendingEdits();
            fullRefresh(true);
        });
        sndInput.addEventListener('input', () => {
            if (isPopulating) return;
            pendingStrDirty = true;
            syncEditorWarnings();
        });
        sndInput.addEventListener('blur', async () => {
            if (!pendingStrDirty) return;
            await flushPendingEdits();
            fullRefresh(true);
        });

        varSel.addEventListener('change', async () => {
            await flushPendingEdits();
            activeVariant = Math.max(0, Number(varSel.value) || 0);
            renderEditorPane();
        });
        addVarBtn.addEventListener('click', async () => {
            if (activeIndex < 0) return;
            await flushPendingEdits();
            await dispatchPatch({ type: 'addVariant', index: activeIndex });
            const lbl = curSnap.labels[activeIndex];
            activeVariant = Math.max(0, ((lbl && lbl.strings && lbl.strings.length) || 1) - 1);
            fullRefresh(false);
            valInput.focus();
        });
        remVarBtn.addEventListener('click', async () => {
            if (activeIndex < 0) return;
            await flushPendingEdits();
            await dispatchPatch({ type: 'removeVariant', index: activeIndex, stringIndex: activeVariant });
            activeVariant = Math.max(0, activeVariant - 1);
            fullRefresh(false);
        });
        dupBtn.addEventListener('click', async () => {
            if (activeIndex < 0) return;
            await flushPendingEdits();
            await dispatchPatch({ type: 'duplicateLabel', index: activeIndex });
            activeIndex = Math.min(curSnap.labels.length - 1, activeIndex + 1);
            activeVariant = 0;
            fullRefresh(false);
        });
        delBtn.addEventListener('click', async () => {
            if (activeIndex < 0) return;
            await flushPendingEdits();
            await dispatchPatch({ type: 'deleteLabels', indices: [activeIndex] });
            activeVariant = 0;
            fullRefresh(false);
        });

        // Top toolbar actions
        dialog.querySelectorAll('[data-me-act]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const act = btn.getAttribute('data-me-act');
                await flushPendingEdits();
                if (act === 'add') {
                    const prevLen = curSnap.labels.length;
                    const res = await dispatchPatch({ type: 'addLabel', afterIndex: activeIndex >= 0 ? activeIndex : null });
                    if (res && Number.isInteger(res.selectedIndex)) {
                        activeIndex = res.selectedIndex;
                    } else if (curSnap.labels.length > prevLen) {
                        activeIndex = curSnap.labels.length - 1;
                    }
                    activeVariant = 0;
                    fullRefresh(false);
                    lblInput.focus();
                    lblInput.select();
                } else if (act === 'undo') {
                    await dispatchPatch({ type: 'undo' });
                    fullRefresh(false);
                } else if (act === 'redo') {
                    await dispatchPatch({ type: 'redo' });
                    fullRefresh(false);
                } else if (act === 'save' && typeof onSave === 'function') {
                    await onSave();
                    curSnap = readSnap();
                    fullRefresh(false);
                } else if (act === 'saveAs' && typeof onSaveAs === 'function') {
                    await onSaveAs();
                    curSnap = readSnap();
                    fullRefresh(false);
                } else if (act === 'import' && typeof onOpenImport === 'function') {
                    await onOpenImport();
                    curSnap = readSnap();
                    fullRefresh(false);
                } else if (act === 'export' && typeof onOpenExport === 'function') {
                    await onOpenExport({ filteredIndices: filteredIdx.slice(), selectedIndices: Array.from(checkedSet).sort((a, b) => a - b) });
                } else if (act === 'conflicts' && typeof onOpenConflicts === 'function') {
                    await onOpenConflicts((jumpIdx) => {
                        if (Number.isInteger(jumpIdx) && jumpIdx >= 0 && jumpIdx < curSnap.labels.length) {
                            activeIndex = jumpIdx;
                            activeVariant = 0;
                            const pos = filteredIdx.indexOf(jumpIdx);
                            if (pos >= 0) page = Math.floor(pos / pageSize);
                            fullRefresh(false);
                        }
                    });
                    curSnap = readSnap();
                    fullRefresh(false);
                } else if (act === 'findReplace' && typeof onOpenFindReplace === 'function') {
                    await onOpenFindReplace({ filteredIndices: filteredIdx.slice(), selectedIndices: Array.from(checkedSet).sort((a, b) => a - b) });
                    curSnap = readSnap();
                    fullRefresh(false);
                } else if (act === 'diff' && typeof onOpenDiff === 'function') {
                    await onOpenDiff();
                    curSnap = readSnap();
                    fullRefresh(false);
                }
            });
        });

        const safeClose = async () => {
            await flushPendingEdits();
            finish(undefined);
        };

        const hdrClose = dialog.querySelector('[data-dlg-close]');
        if (hdrClose) {
            hdrClose.addEventListener('click', (e) => {
                e.stopImmediatePropagation();
                safeClose();
            }, true);
        }
        dialog.addEventListener('cancel', (e) => {
            e.preventDefault();
            e.stopImmediatePropagation();
            safeClose();
        }, true);
        btnClose.addEventListener('click', safeClose);

        dialog.addEventListener('keydown', async (e) => {
            const ctrl = e.ctrlKey || e.metaKey;
            const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
            const inText = tag === 'INPUT' || tag === 'TEXTAREA';
            if (ctrl && (e.key === 's' || e.key === 'S')) {
                e.preventDefault();
                if (typeof onSave === 'function') {
                    await flushPendingEdits();
                    await onSave();
                    curSnap = readSnap();
                    fullRefresh(true);
                }
            } else if (ctrl && (e.key === 'f' || e.key === 'F')) {
                e.preventDefault();
                searchInput.focus();
                searchInput.select();
            } else if (ctrl && !inText && (e.key === 'z' || e.key === 'Z')) {
                e.preventDefault();
                await dispatchPatch({ type: e.shiftKey ? 'redo' : 'undo' });
                fullRefresh(false);
            } else if (ctrl && !inText && (e.key === 'y' || e.key === 'Y')) {
                e.preventDefault();
                await dispatchPatch({ type: 'redo' });
                fullRefresh(false);
            }
        });

        refreshTooltips(dialog);
        fullRefresh(false);
    });
}
