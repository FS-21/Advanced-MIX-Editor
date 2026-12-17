/**
 * Advanced MIX Editor — Westwood CSF String Table Creator, Inspector Editor & Interchange
 * Registers 'csf' (priority 16) on ViewerRegistry.
 *
 * Multi-instance safe: all per-viewer draft state is stored in
 * WeakMap<HTMLElement, ctx> with zero singleton draft globals.
 */

import { ICONS, CSF_EXTENSIONS } from '../core/constants.js';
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
    savePersistedState
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    toggleInspectorDrawer
} from '../core/ui.js';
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
    _dlgValidateFileName,
    _dlgRenderDestPickerHtml,
    _dlgBindDestPicker
} from '../dialogs/dialog_base.js';
import {
    showCreateCsfDialog,
    showCsfImportDialog,
    showCsfExportDialog,
    showCsfConflictsDialog,
    showCsfFindReplaceDialog,
    showCsfDiffDialog
} from '../dialogs/csf_dialogs.js';
import { registerViewer } from './registry.js';

/* ==========================================================================
   CONSTANTS & STATIC TABLES
   ========================================================================== */

const _CSFV_UNDO_LIMIT = 50;
const _CSFV_SEARCH_DEBOUNCE_MS = 80;
const _CSFV_COALESCE_MS = 650;
const _CSFV_LANG_NEUTRAL = 0xFFFFFFFF;
const _CSFV_VALID_PAGE_SIZES = [50, 100, 250, 500];
const _CSFV_VALID_SORT_MODES = ['binary', 'label_asc', 'label_desc', 'value_asc', 'conflicts'];
const _CSFV_VALID_SEARCH_SCOPES = ['all', 'label', 'value', 'sound'];
const _CSFV_VALID_FILTER_CHIPS = ['all', 'conflicts', 'empty', 'sound', 'multi', 'modified'];
const _CSFV_CAT_OTHER = '__other__';

const _CSFV_LANGUAGES = [
    { id: _CSFV_LANG_NEUTRAL, label: 'Language Neutral (Ares)', labelKey: 'csfv_lang_neutral', jsonName: 'LanguageNeutral', code: '-1' },
    { id: 0, label: 'English (US)', labelKey: 'csfv_lang_en_us', jsonName: 'EnglishUS', code: '0' },
    { id: 1, label: 'English (UK)', labelKey: 'csfv_lang_en_uk', jsonName: 'EnglishUK', code: '1' },
    { id: 2, label: 'German', labelKey: 'csfv_lang_de', jsonName: 'German', code: '2' },
    { id: 3, label: 'French', labelKey: 'csfv_lang_fr', jsonName: 'French', code: '3' },
    { id: 4, label: 'Spanish', labelKey: 'csfv_lang_es', jsonName: 'Spanish', code: '4' },
    { id: 5, label: 'Italian', labelKey: 'csfv_lang_it', jsonName: 'Italian', code: '5' },
    { id: 6, label: 'Japanese', labelKey: 'csfv_lang_ja', jsonName: 'Japanese', code: '6' },
    { id: 7, label: 'Jabberwockie', labelKey: 'csfv_lang_jabber', jsonName: 'Jabberwock', code: '7' },
    { id: 8, label: 'Korean', labelKey: 'csfv_lang_ko', jsonName: 'Korean', code: '8' },
    { id: 9, label: 'Chinese', labelKey: 'csfv_lang_zh', jsonName: 'Chinese', code: '9' }
];

const _CSFV_LANG_MAP = new Map(_CSFV_LANGUAGES.map((l) => [l.id >>> 0, l]));

// Windows-1252 mapped Unicode code points for byte range 0x80..=0x9F (excluding 5 undefined holes)
const _CSFV_CP1252_EXTRA_POINTS = new Set([
    0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6,
    0x2030, 0x0160, 0x2039, 0x0152, 0x017D, 0x2018, 0x2019, 0x201C,
    0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A,
    0x0153, 0x017E, 0x0178
]);

// Crisp inline 24x24 SVG icons absent from shared ICONS
const _CSFV_SVG = {
    save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>',
    saveAs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7"/><path d="M7 3v5h8V3"/><path d="M18 14v7"/><path d="M14.5 17.5h7"/></svg>',
    undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
    redo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/></svg>',
    importFile: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>'
};

// Multi-instance state keyed strictly by mountEl (zero singleton draft globals)
const _csfvInstances = new WeakMap();
// Tracks ONLY the active docked inspector container for Ctrl+S & no-arg cleanup
let _csfvDockedMountEl = null;
// Transient in-place self-save rebind map (populated only across reloadPane, cleared in finally)
const _csfvPendingRebind = new Map();
// Monotonic token for async load cancellation
let _csfvSeqCounter = 0;

/* ==========================================================================
   PURE HELPERS: EXTENSIONS, TARGETS, PREFS, CP1252, CLONING
   ========================================================================== */

function _csfvExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _csfvIsCsfEntry(entry, pane) {
    if (!entry || entry.isDir || entry.isMix) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const ft = String(entry.fileType || '').toUpperCase();
    if (ft === 'CSF') return true;
    const ext = _csfvExtNoDot(entry.name);
    if (!ext) return false;
    return CSF_EXTENSIONS instanceof Set
        ? (CSF_EXTENSIONS.has(ext) || CSF_EXTENSIONS.has(`.${ext}`))
        : Array.isArray(CSF_EXTENSIONS) && (CSF_EXTENSIONS.includes(ext) || CSF_EXTENSIONS.includes(`.${ext}`));
}

function _csfvBuildTarget(pane, entry) {
    if (!pane || !pane.location || !entry) return null;
    if (isBagLocation(pane.location)) return null;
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

function _csfvBuildTargetForLocation(loc, fileName, entryId = 0) {
    if (!loc || !fileName) return null;
    if (isMixLocation(loc)) {
        const chain = Array.isArray(loc.nestedChain)
            ? loc.nestedChain.map((s) => ({
                id: Number(s.id) >>> 0,
                name: String(s.name || '')
            }))
            : [];
        return {
            kind: 'mixEntry',
            rootPath: String(loc.rootPath || ''),
            nestedChain: chain,
            entryId: Number(entryId) >>> 0,
            entryName: String(fileName)
        };
    }
    return {
        kind: 'disk',
        path: joinDiskPath(loc.path, fileName)
    };
}

function _csfvTargetKey(target) {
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
    if (target.kind === 'disk') {
        return `disk:${normalizePathKey(target.path)}`;
    }
    return '';
}

function _csfvTargetKeyLoose(loc, fileName) {
    if (!loc || !fileName) return '';
    return `${locationKey(loc)}::${String(fileName).toLowerCase()}`;
}

function _csfvEnsureCsfExt(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return 'stringtable01.csf';
    const dot = trimmed.lastIndexOf('.');
    if (dot <= 0 || dot === trimmed.length - 1) return `${trimmed}.csf`;
    return trimmed;
}

function _csfvReadPrefs() {
    const p = (state && state.prefs) ? state.prefs : {};
    const pageSize = _CSFV_VALID_PAGE_SIZES.includes(Number(p.csfPageSize))
        ? Number(p.csfPageSize)
        : 100;
    const sortMode = _CSFV_VALID_SORT_MODES.includes(String(p.csfSortMode || ''))
        ? String(p.csfSortMode)
        : 'binary';
    const searchScope = _CSFV_VALID_SEARCH_SCOPES.includes(String(p.csfSearchScope || ''))
        ? String(p.csfSearchScope)
        : 'all';
    const caseSensitive = Boolean(p.csfCaseSensitive);
    const useRegex = Boolean(p.csfRegex);
    return { pageSize, sortMode, searchScope, caseSensitive, useRegex };
}

function _csfvWritePref(key, value) {
    if (!state || !state.prefs) return;
    if (state.prefs[key] === value) return;
    state.prefs[key] = value;
    savePersistedState();
}

function _csfvIsCp1252CodePoint(cp) {
    if (cp >= 0x00 && cp <= 0x7F) return true;
    if (cp >= 0xA0 && cp <= 0xFF) return true;
    return _CSFV_CP1252_EXTRA_POINTS.has(cp);
}

function _csfvFindInvalidCp1252Chars(str) {
    const s = String(str || '');
    if (!s) return [];
    const invalid = [];
    const seen = new Set();
    for (const ch of s) {
        const cp = ch.codePointAt(0);
        if (cp !== undefined && !_csfvIsCp1252CodePoint(cp) && !seen.has(ch)) {
            seen.add(ch);
            invalid.push(ch);
            if (invalid.length >= 8) break;
        }
    }
    return invalid;
}

function _csfvFormatInvalidChars(chars) {
    return chars.map((ch) => {
        const cp = ch.codePointAt(0) || 0;
        if (cp < 0x20 || (cp >= 0x7F && cp <= 0x9F)) {
            return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
        }
        return `"${ch}"`;
    }).join(', ');
}

function _csfvNormalizeStringEntry(raw) {
    if (!raw || typeof raw !== 'object') {
        return { value: '', extra: null };
    }
    const value = raw.value != null ? String(raw.value) : '';
    const extraRaw = raw.extra !== undefined ? raw.extra : raw.sound;
    const extraStr = extraRaw != null ? String(extraRaw) : '';
    return { value, extra: extraStr.length > 0 ? extraStr : null };
}

function _csfvNormalizeLabel(raw) {
    if (!raw || typeof raw !== 'object') {
        return { name: '', strings: [{ value: '', extra: null }] };
    }
    const name = raw.name != null ? String(raw.name) : (raw.label != null ? String(raw.label) : '');
    const strings = Array.isArray(raw.strings)
        ? raw.strings.map(_csfvNormalizeStringEntry)
        : (raw.value !== undefined || raw.extra !== undefined
            ? [_csfvNormalizeStringEntry(raw)]
            : []);
    return { name, strings };
}

function _csfvCloneLabels(labels) {
    if (!Array.isArray(labels)) return [];
    const out = new Array(labels.length);
    for (let i = 0; i < labels.length; i++) {
        const lbl = labels[i];
        const srcStrings = Array.isArray(lbl && lbl.strings) ? lbl.strings : [];
        const clonedStrings = new Array(srcStrings.length);
        for (let j = 0; j < srcStrings.length; j++) {
            const st = srcStrings[j];
            const extraStr = st && st.extra != null ? String(st.extra) : '';
            clonedStrings[j] = {
                value: st && st.value != null ? String(st.value) : '',
                extra: extraStr.length > 0 ? extraStr : null
            };
        }
        out[i] = {
            name: lbl && lbl.name != null ? String(lbl.name) : '',
            strings: clonedStrings
        };
    }
    return out;
}

function _csfvSerializeLabelsForIpc(labels) {
    return _csfvCloneLabels(labels);
}

function _csfvLabelSignature(lbl) {
    const name = lbl && lbl.name != null ? String(lbl.name) : '';
    const strs = Array.isArray(lbl && lbl.strings) ? lbl.strings : [];
    let sig = `${name}\u0000${strs.length}`;
    for (let i = 0; i < strs.length; i++) {
        const s = strs[i];
        const v = s && s.value != null ? String(s.value) : '';
        const e = s && s.extra ? String(s.extra) : '';
        sig += `\u0001${v}\u0002${e}`;
    }
    return sig;
}

function _csfvLabelsEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (_csfvLabelSignature(a[i]) !== _csfvLabelSignature(b[i])) return false;
    }
    return true;
}

function _csfvGetLanguageDisplay(langId) {
    const u = (Number(langId) >>> 0);
    const meta = _CSFV_LANG_MAP.get(u);
    if (meta) return t(meta.labelKey);
    return t('csfv_lang_custom_val', { id: String(u | 0) });
}

function _csfvGetLanguageJsonName(langId) {
    const u = (Number(langId) >>> 0);
    const meta = _CSFV_LANG_MAP.get(u);
    return meta ? meta.jsonName : 'Unknown';
}

function _csfvParseLanguageIdInput(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (s === '-1') return _CSFV_LANG_NEUTRAL;
    if (/^0x[0-9a-f]+$/i.test(s)) {
        const n = Number.parseInt(s.slice(2), 16);
        if (Number.isFinite(n) && n >= 0 && n <= 0xFFFFFFFF) return n >>> 0;
        return null;
    }
    if (/^-?[0-9]+$/.test(s)) {
        const n = Number.parseInt(s, 10);
        if (!Number.isFinite(n)) return null;
        if (n >= -2147483648 && n <= 0xFFFFFFFF) return n >>> 0;
    }
    return null;
}

function _csfvExtractCategory(labelName) {
    const s = String(labelName || '').trim();
    if (!s) return _CSFV_CAT_OTHER;
    const colon = s.indexOf(':');
    const under = s.indexOf('_');
    let sep = -1;
    if (colon > 0 && under > 0) sep = Math.min(colon, under);
    else if (colon > 0) sep = colon;
    else if (under > 0) sep = under;
    if (sep <= 0 || sep > 16) return _CSFV_CAT_OTHER;
    const prefix = s.slice(0, sep).toUpperCase();
    if (!/^[A-Z0-9-]+$/.test(prefix)) return _CSFV_CAT_OTHER;
    return prefix;
}

function _csfvMakeUniqueName(baseName, existingLowerSet, suffixBase = '_COPY') {
    const cleanBase = String(baseName || 'NEW_LABEL').trim() || 'NEW_LABEL';
    const first = `${cleanBase}${suffixBase}`;
    if (!existingLowerSet.has(first.toLowerCase())) return first;
    let n = 2;
    while (existingLowerSet.has(`${cleanBase}${suffixBase}_${n}`.toLowerCase())) {
        n += 1;
    }
    return `${cleanBase}${suffixBase}_${n}`;
}

function _csfvMakeUniqueNumericSuffix(baseName, existingLowerSet) {
    const cleanBase = String(baseName || 'NEW_LABEL');
    let n = 2;
    while (existingLowerSet.has(`${cleanBase}_${n}`.toLowerCase())) {
        n += 1;
    }
    return `${cleanBase}_${n}`;
}

async function _csfvCopyToClipboard(text) {
    const val = String(text ?? '');
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(val);
            return true;
        }
    } catch (_) {}
    try {
        const openDialogs = document.querySelectorAll('dialog[open]');
        const host = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : document.body;
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.opacity = '0';
        host.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        host.removeChild(ta);
        return !!ok;
    } catch (_) {
        return false;
    }
}

function _csfvCountLines(text) {
    const s = String(text || '');
    if (!s) return 1;
    let lines = 1;
    for (let i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) === 10) lines += 1;
    }
    return lines;
}

function _csfvToTextareaValue(raw) {
    return String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function _csfvApplyLineEnding(textareaVal, preferCrLf) {
    const norm = String(textareaVal || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    return preferCrLf ? norm.replace(/\n/g, '\r\n') : norm;
}

/* ==========================================================================
   CLIPBOARD INTERCHANGE FORMATTER (MIRRORS RUST CODECS)
   ========================================================================== */

function _csfvEscapeCsvField(raw, delim) {
    const s = String(raw ?? '');
    if (s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
        return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
}

function _csfvEscapeTxtValue(raw) {
    return String(raw ?? '')
        .replace(/\r\n/g, '\\n')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\n');
}

function _csfvEscapeStrValue(raw) {
    return String(raw ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r\n/g, '\\n')
        .replace(/\r/g, '\\n')
        .replace(/\n/g, '\\n');
}

function _csfvFormatLabelsAsText(ctx, format, indices, csvDelimiter = ',') {
    const src = Array.isArray(indices)
        ? indices.map((i) => ctx.labels[i]).filter(Boolean)
        : ctx.labels;
    const fmt = String(format || 'txt');

    if (fmt === 'keysTxt') {
        return src.map((l) => String(l.name || '')).join('\n');
    }

    if (fmt === 'csv' || fmt === 'tsv') {
        const delim = fmt === 'tsv' ? '\t' : (csvDelimiter && csvDelimiter.length === 1 ? csvDelimiter : ',');
        const lines = [`Label${delim}Value${delim}Sound`];
        for (let i = 0; i < src.length; i++) {
            const lbl = src[i];
            const strs = Array.isArray(lbl.strings) ? lbl.strings : [];
            if (strs.length === 0) {
                lines.push(`${_csfvEscapeCsvField(lbl.name, delim)}${delim}${delim}`);
            } else {
                for (let j = 0; j < strs.length; j++) {
                    const st = strs[j];
                    lines.push(
                        `${_csfvEscapeCsvField(lbl.name, delim)}${delim}${_csfvEscapeCsvField(st.value || '', delim)}${delim}${_csfvEscapeCsvField(st.extra || '', delim)}`
                    );
                }
            }
        }
        return lines.join('\n');
    }

    if (fmt === 'json') {
        const langName = _csfvGetLanguageJsonName(ctx.languageId);
        const payload = {
            version: Number(ctx.version) >>> 0,
            language: langName,
            ...(langName === 'Unknown' ? { languageId: Number(ctx.languageId) >>> 0 } : {}),
            labels: src.map((lbl) => ({
                name: String(lbl.name || ''),
                strings: (Array.isArray(lbl.strings) ? lbl.strings : []).map((st) => ({
                    value: String(st.value || ''),
                    sound: st.extra ? String(st.extra) : null
                }))
            }))
        };
        return JSON.stringify(payload, null, 2);
    }

    if (fmt === 'str') {
        const blocks = [];
        for (let i = 0; i < src.length; i++) {
            const lbl = src[i];
            const strs = Array.isArray(lbl.strings) && lbl.strings.length > 0
                ? lbl.strings
                : [{ value: '', extra: null }];
            const quoted = strs.map((st) => `"${_csfvEscapeStrValue(st.value || '')}"`).join('\n');
            blocks.push(`${lbl.name || ''}\n${quoted}\nEND`);
        }
        return blocks.join('\n\n');
    }

    // Default 'txt' (Structured Text) — also used as text fallback if Copy clicked while 'csf' selected
    const blocks = [];
    for (let i = 0; i < src.length; i++) {
        const lbl = src[i];
        const lines = [`[${lbl.name || ''}]`];
        const strs = Array.isArray(lbl.strings) ? lbl.strings : [];
        for (let j = 0; j < strs.length; j++) {
            const st = strs[j];
            lines.push(`Value=${_csfvEscapeTxtValue(st.value || '')}`);
            if (st.extra) {
                lines.push(`Sound=${String(st.extra)}`);
            }
        }
        blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
}

/* ==========================================================================
   LIVE AUDIT ENGINE (O(N))
   ========================================================================== */

function _csfvBuildOrigMultiset(origLabels) {
    const bySig = new Map();
    const list = Array.isArray(origLabels) ? origLabels : [];
    for (let i = 0; i < list.length; i++) {
        const sig = _csfvLabelSignature(list[i]);
        bySig.set(sig, (bySig.get(sig) || 0) + 1);
    }
    return bySig;
}

function _csfvAuditLabels(labels, originalLabels) {
    const list = Array.isArray(labels) ? labels : [];
    const orig = Array.isArray(originalLabels) ? originalLabels : [];
    const n = list.length;

    const exactCounts = new Map();
    const ciCounts = new Map();
    const categories = new Map();

    for (let i = 0; i < n; i++) {
        const name = String(list[i] && list[i].name != null ? list[i].name : '');
        exactCounts.set(name, (exactCounts.get(name) || 0) + 1);
        const lower = name.toLowerCase();
        ciCounts.set(lower, (ciCounts.get(lower) || 0) + 1);
        const cat = _csfvExtractCategory(name);
        categories.set(cat, (categories.get(cat) || 0) + 1);
    }

    // Track unmodified entries using exact-index match first, then multiset fallback for shifted rows
    const remainingOrig = _csfvBuildOrigMultiset(orig);
    const matchedExactPos = new Uint8Array(n);
    const sigs = new Array(n);
    for (let i = 0; i < n; i++) {
        const sig = _csfvLabelSignature(list[i]);
        sigs[i] = sig;
        if (i < orig.length && sig === _csfvLabelSignature(orig[i])) {
            const rem = remainingOrig.get(sig) || 0;
            if (rem > 0) {
                remainingOrig.set(sig, rem - 1);
                matchedExactPos[i] = 1;
            }
        }
    }

    const rowFlags = new Array(n);
    const exactDupIndices = new Set();
    const caseDupIndices = new Set();
    const badCp1252Indices = new Set();
    const modifiedIndices = new Set();
    const conflictIndices = new Set();
    const emptyLabelIndices = new Set();
    const paddedLabelIndices = new Set();
    const multiStringIndices = new Set();
    const zeroStringIndices = new Set();
    const emptyValueIndices = new Set();
    const soundIndices = new Set();

    let stringCount = 0;
    let extraCount = 0;
    let exactDupRows = 0;
    let caseDupRows = 0;
    let emptyLabelRows = 0;
    let paddedLabelRows = 0;
    let badCp1252Rows = 0;
    let zeroStringRows = 0;
    let multiStringRows = 0;
    let emptyValueRows = 0;
    let soundRows = 0;
    let modifiedRows = 0;
    let conflictRows = 0;

    for (let i = 0; i < n; i++) {
        const lbl = list[i];
        const name = String(lbl && lbl.name != null ? lbl.name : '');
        const lower = name.toLowerCase();
        const strs = Array.isArray(lbl && lbl.strings) ? lbl.strings : [];
        stringCount += strs.length;

        const exactCnt = exactCounts.get(name) || 0;
        const ciCnt = ciCounts.get(lower) || 0;
        const exactDup = name.length > 0 && exactCnt > 1;
        const caseDup = name.length > 0 && ciCnt > exactCnt;
        const emptyLabel = name.trim().length === 0;
        const paddedLabel = !emptyLabel && name !== name.trim();
        const badLabelChars = _csfvFindInvalidCp1252Chars(name);
        const badLabelCp1252 = badLabelChars.length > 0;

        let hasSound = false;
        let badSoundCp1252 = false;
        let allValuesEmpty = true;
        for (let j = 0; j < strs.length; j++) {
            const st = strs[j];
            if (st && st.value) allValuesEmpty = false;
            if (st && st.extra) {
                hasSound = true;
                extraCount += 1;
                if (!badSoundCp1252 && _csfvFindInvalidCp1252Chars(st.extra).length > 0) {
                    badSoundCp1252 = true;
                }
            }
        }

        const zeroStrings = strs.length === 0;
        const multiString = strs.length > 1;
        const emptyValue = zeroStrings || allValuesEmpty;
        const badCp1252 = badLabelCp1252 || badSoundCp1252;

        let modified = false;
        if (!matchedExactPos[i]) {
            const rem = remainingOrig.get(sigs[i]) || 0;
            if (rem > 0) {
                remainingOrig.set(sigs[i], rem - 1);
            } else {
                modified = true;
            }
        }

        const hasConflict = exactDup || caseDup || emptyLabel || paddedLabel || badCp1252 || zeroStrings;
        const isSevere = exactDup || emptyLabel;

        if (exactDup) { exactDupRows += 1; exactDupIndices.add(i); }
        if (caseDup) { caseDupRows += 1; caseDupIndices.add(i); }
        if (emptyLabel) { emptyLabelRows += 1; emptyLabelIndices.add(i); }
        if (paddedLabel) { paddedLabelRows += 1; paddedLabelIndices.add(i); }
        if (badCp1252) { badCp1252Rows += 1; badCp1252Indices.add(i); }
        if (zeroStrings) { zeroStringRows += 1; zeroStringIndices.add(i); }
        if (multiString) { multiStringRows += 1; multiStringIndices.add(i); }
        if (emptyValue) { emptyValueRows += 1; emptyValueIndices.add(i); }
        if (hasSound) { soundRows += 1; soundIndices.add(i); }
        if (modified) { modifiedRows += 1; modifiedIndices.add(i); }
        if (hasConflict) { conflictRows += 1; conflictIndices.add(i); }

        rowFlags[i] = {
            exactDup,
            exactCount: exactCnt,
            caseDup,
            caseCount: ciCnt,
            emptyLabel,
            paddedLabel,
            badLabelCp1252,
            badSoundCp1252,
            badCp1252,
            zeroStrings,
            multiString,
            hasSound,
            emptyValue,
            modified,
            hasConflict,
            isSevere,
            severity: isSevere ? 3 : (caseDup ? 2 : (hasConflict ? 1 : 0))
        };
    }

    let exactDupGroups = 0;
    for (const [k, cnt] of exactCounts.entries()) {
        if (k.length > 0 && cnt > 1) exactDupGroups += 1;
    }
    const ciDistinct = new Map();
    for (const k of exactCounts.keys()) {
        if (!k) continue;
        const lo = k.toLowerCase();
        ciDistinct.set(lo, (ciDistinct.get(lo) || 0) + 1);
    }
    let caseDupGroups = 0;
    for (const cnt of ciDistinct.values()) {
        if (cnt > 1) caseDupGroups += 1;
    }

    const sortedCategories = Array.from(categories.entries())
        .filter(([cat]) => cat !== _CSFV_CAT_OTHER)
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
    const otherCatCount = categories.get(_CSFV_CAT_OTHER) || 0;

    return {
        labelCount: n,
        stringCount,
        extraCount,
        soundCount: extraCount,
        soundRows,
        exactDupRows,
        caseDupRows,
        exactDupGroups,
        caseDupGroups,
        emptyLabelRows,
        paddedLabelRows,
        badCp1252Rows,
        zeroStringRows,
        multiStringRows,
        emptyValueRows,
        modifiedRows,
        conflictRows,
        totalConflicts: conflictRows,
        hasSevereConflicts: exactDupRows > 0 || emptyLabelRows > 0,
        rowFlags,
        exactDupIndices,
        caseDupIndices,
        badCp1252Indices,
        modifiedIndices,
        conflictIndices,
        emptyLabelIndices,
        paddedLabelIndices,
        multiStringIndices,
        zeroStringIndices,
        emptyValueIndices,
        soundIndices,
        sortedCategories,
        otherCatCount
    };
}

/* ==========================================================================
   FILTERING & SORTING
   ========================================================================== */

function _csfvCompileSearchMatcher(query, caseSensitive, useRegex) {
    const raw = String(query || '');
    if (!raw) return { active: false, error: null, test: () => true };

    if (useRegex) {
        try {
            const re = new RegExp(raw, caseSensitive ? '' : 'i');
            return {
                active: true,
                error: null,
                test: (s) => re.test(String(s || ''))
            };
        } catch (err) {
            return {
                active: true,
                error: err && err.message ? String(err.message) : t('csfv_err_invalid_regex'),
                test: () => false
            };
        }
    }

    const needle = caseSensitive ? raw : raw.toLowerCase();
    return {
        active: true,
        error: null,
        test: (s) => {
            const hay = String(s || '');
            return caseSensitive ? hay.includes(needle) : hay.toLowerCase().includes(needle);
        }
    };
}

function _csfvMatchesScope(lbl, scope, matcher) {
    if (!matcher.active) return true;
    const name = lbl && lbl.name != null ? String(lbl.name) : '';
    const strs = Array.isArray(lbl && lbl.strings) ? lbl.strings : [];
    if (scope === 'label') return matcher.test(name);
    if (scope === 'value') {
        for (let j = 0; j < strs.length; j++) {
            if (matcher.test(strs[j].value || '')) return true;
        }
        return false;
    }
    if (scope === 'sound') {
        for (let j = 0; j < strs.length; j++) {
            if (strs[j].extra && matcher.test(strs[j].extra)) return true;
        }
        return false;
    }
    // 'all'
    if (matcher.test(name)) return true;
    for (let j = 0; j < strs.length; j++) {
        if (matcher.test(strs[j].value || '')) return true;
        if (strs[j].extra && matcher.test(strs[j].extra)) return true;
    }
    return false;
}

function _csfvComputeFilteredIndices(ctx) {
    const audit = ctx.audit;
    const labels = ctx.labels;
    const matcher = _csfvCompileSearchMatcher(ctx.searchQuery, ctx.caseSensitive, ctx.useRegex);
    ctx.regexError = matcher.error;
    if (matcher.error) {
        ctx.filteredIndices = [];
        return;
    }

    const chip = ctx.filterChip;
    const cat = ctx.categoryFilter;
    const scope = ctx.searchScope;
    const out = [];

    for (let i = 0; i < labels.length; i++) {
        const flags = audit.rowFlags[i];
        if (chip === 'conflicts' && !flags.hasConflict) continue;
        if (chip === 'empty' && !flags.emptyValue) continue;
        if (chip === 'sound' && !flags.hasSound) continue;
        if (chip === 'multi' && !flags.multiString) continue;
        if (chip === 'modified' && !flags.modified) continue;

        const lbl = labels[i];
        if (cat && _csfvExtractCategory(lbl.name) !== cat) continue;
        if (!_csfvMatchesScope(lbl, scope, matcher)) continue;
        out.push(i);
    }

    const sortMode = ctx.sortMode;
    if (sortMode === 'label_asc') {
        out.sort((a, b) => {
            const cmp = String(labels[a].name || '').localeCompare(String(labels[b].name || ''), undefined, { sensitivity: 'base' });
            return cmp !== 0 ? cmp : (a - b);
        });
    } else if (sortMode === 'label_desc') {
        out.sort((a, b) => {
            const cmp = String(labels[b].name || '').localeCompare(String(labels[a].name || ''), undefined, { sensitivity: 'base' });
            return cmp !== 0 ? cmp : (a - b);
        });
    } else if (sortMode === 'value_asc') {
        out.sort((a, b) => {
            const va = labels[a].strings[0] ? String(labels[a].strings[0].value || '') : '';
            const vb = labels[b].strings[0] ? String(labels[b].strings[0].value || '') : '';
            const cmp = va.localeCompare(vb, undefined, { sensitivity: 'base' });
            return cmp !== 0 ? cmp : (a - b);
        });
    } else if (sortMode === 'conflicts') {
        out.sort((a, b) => {
            const diff = audit.rowFlags[b].severity - audit.rowFlags[a].severity;
            if (diff !== 0) return diff;
            const cmp = String(labels[a].name || '').localeCompare(String(labels[b].name || ''), undefined, { sensitivity: 'base' });
            return cmp !== 0 ? cmp : (a - b);
        });
    }

    ctx.filteredIndices = out;
}

/* ==========================================================================
   UNDO / REDO & STATE RECOMPUTATION
   ========================================================================== */

function _csfvCaptureUndoState(ctx) {
    return {
        version: Number(ctx.version) >>> 0,
        languageId: Number(ctx.languageId) >>> 0,
        labels: _csfvCloneLabels(ctx.labels),
        selectedIndex: ctx.selectedIndex,
        variantIndex: ctx.variantIndex
    };
}

function _csfvFlushCoalesce(ctx) {
    ctx.lastCoalesceKey = null;
    ctx.lastCoalesceAt = 0;
}

function _csfvPushUndo(ctx, coalesceKey = null) {
    const now = Date.now();
    if (coalesceKey && ctx.lastCoalesceKey === coalesceKey && (now - ctx.lastCoalesceAt) <= _CSFV_COALESCE_MS) {
        ctx.lastCoalesceAt = now;
        ctx.redoStack.length = 0;
        return;
    }
    ctx.undoStack.push(_csfvCaptureUndoState(ctx));
    if (ctx.undoStack.length > _CSFV_UNDO_LIMIT) {
        ctx.undoStack.shift();
    }
    ctx.redoStack.length = 0;
    ctx.lastCoalesceKey = coalesceKey;
    ctx.lastCoalesceAt = coalesceKey ? now : 0;
}

function _csfvSetDirty(ctx, nextDirty) {
    const val = Boolean(nextDirty);
    if (ctx.dirty === val) return;
    ctx.dirty = val;
    if (typeof ctx.onDirtyChange === 'function') {
        try { ctx.onDirtyChange(val); } catch (_) {}
    }
}

function _csfvRecomputeDirty(ctx) {
    let next = false;
    if ((Number(ctx.version) >>> 0) !== (Number(ctx.originalVersion) >>> 0)) {
        next = true;
    } else if ((Number(ctx.languageId) >>> 0) !== (Number(ctx.originalLanguageId) >>> 0)) {
        next = true;
    } else {
        next = !_csfvLabelsEqual(ctx.labels, ctx.originalLabels);
    }
    _csfvSetDirty(ctx, next);
}

function _csfvRefreshModel(ctx) {
    // Clamp selectedIndex & variantIndex cleanly
    if (ctx.selectedIndex >= ctx.labels.length) {
        ctx.selectedIndex = ctx.labels.length - 1;
    }
    if (ctx.selectedIndex < -1) {
        ctx.selectedIndex = -1;
    }
    if (ctx.selectedIndex >= 0) {
        const strs = ctx.labels[ctx.selectedIndex].strings;
        if (!Array.isArray(strs) || strs.length === 0) {
            ctx.variantIndex = 0;
        } else if (ctx.variantIndex >= strs.length) {
            ctx.variantIndex = strs.length - 1;
        } else if (ctx.variantIndex < 0) {
            ctx.variantIndex = 0;
        }
    } else {
        ctx.variantIndex = 0;
    }

    // Prune out-of-range checked indices
    if (ctx.checkedIndices.size > 0) {
        for (const idx of Array.from(ctx.checkedIndices)) {
            if (idx < 0 || idx >= ctx.labels.length) {
                ctx.checkedIndices.delete(idx);
            }
        }
    }

    ctx.audit = _csfvAuditLabels(ctx.labels, ctx.originalLabels);
    // Reset category filter if selected category no longer exists
    if (ctx.categoryFilter) {
        const exists = ctx.categoryFilter === _CSFV_CAT_OTHER
            ? ctx.audit.otherCatCount > 0
            : ctx.audit.sortedCategories.some(([c]) => c === ctx.categoryFilter);
        if (!exists) ctx.categoryFilter = '';
    }
    _csfvRecomputeDirty(ctx);
    _csfvComputeFilteredIndices(ctx);
}

function _csfvJumpToIndex(ctx, index, { clearFiltersIfHidden = true, focusDrawer = false } = {}) {
    if (!Number.isInteger(index) || index < 0 || index >= ctx.labels.length) return;
    ctx.selectedIndex = index;
    ctx.variantIndex = 0;
    let pos = ctx.filteredIndices.indexOf(index);
    if (pos < 0 && clearFiltersIfHidden) {
        ctx.filterChip = 'all';
        ctx.categoryFilter = '';
        ctx.searchQuery = '';
        if (ctx.dom && ctx.dom.searchInput) ctx.dom.searchInput.value = '';
        _csfvComputeFilteredIndices(ctx);
        pos = ctx.filteredIndices.indexOf(index);
    }
    if (pos >= 0) {
        ctx.page = Math.floor(pos / ctx.pageSize);
    }
    _csfvRenderAll(ctx, { skipDrawerInputOverwrite: false });
    if (ctx.dom && ctx.dom.tbody) {
        const rowEl = ctx.dom.tbody.querySelector(`tr[data-csfv-idx="${index}"]`);
        if (rowEl) {
            rowEl.scrollIntoView({ block: 'nearest' });
        }
    }
    if (focusDrawer && ctx.dom && ctx.dom.editLabel) {
        ctx.dom.editLabel.focus();
        ctx.dom.editLabel.select();
    }
}

/* ==========================================================================
   PATCH ENGINE & SNAPSHOT (SHARED BY DOCKED VIEWER & ENLARGED MODAL)
   ========================================================================== */

function _csfvBuildSnapshot(ctx) {
    return {
        version: Number(ctx.version) >>> 0,
        languageId: Number(ctx.languageId) >>> 0,
        languageName: _csfvGetLanguageDisplay(ctx.languageId),
        labels: _csfvCloneLabels(ctx.labels),
        originalLabels: _csfvCloneLabels(ctx.originalLabels),
        dirty: !!ctx.dirty,
        canUndo: ctx.undoStack.length > 0,
        canRedo: ctx.redoStack.length > 0,
        undoCount: ctx.undoStack.length,
        redoCount: ctx.redoStack.length,
        fileName: ctx.fileName,
        warnings: Array.isArray(ctx.warnings) ? ctx.warnings.slice() : [],
        selectedIndex: ctx.selectedIndex,
        variantIndex: ctx.variantIndex,
        audit: ctx.audit
    };
}

function _csfvRemapCheckedAfterDelete(checkedSet, deletedSortedDesc) {
    if (checkedSet.size === 0 || deletedSortedDesc.length === 0) return new Set();
    const deletedSet = new Set(deletedSortedDesc);
    const next = new Set();
    for (const idx of checkedSet) {
        if (deletedSet.has(idx)) continue;
        let shift = 0;
        for (let k = 0; k < deletedSortedDesc.length; k++) {
            if (deletedSortedDesc[k] < idx) shift += 1;
        }
        next.add(idx - shift);
    }
    return next;
}

function _csfvRemapSelectedAfterDelete(selIdx, deletedSortedDesc, newLen) {
    if (newLen <= 0) return -1;
    if (selIdx < 0) return -1;
    let shift = 0;
    for (let k = 0; k < deletedSortedDesc.length; k++) {
        if (deletedSortedDesc[k] < selIdx) shift += 1;
    }
    return Math.min(newLen - 1, Math.max(0, selIdx - shift));
}

function _csfvApplyPatch(ctx, action, { skipDrawerInputOverwrite = false } = {}) {
    if (!ctx || !action || typeof action !== 'object') {
        return _csfvBuildSnapshot(ctx);
    }
    const kind = String(action.type || '').trim();

    switch (kind) {
        case 'undo': {
            _csfvFlushCoalesce(ctx);
            if (ctx.undoStack.length === 0) return _csfvBuildSnapshot(ctx);
            ctx.redoStack.push(_csfvCaptureUndoState(ctx));
            const prev = ctx.undoStack.pop();
            ctx.version = prev.version;
            ctx.languageId = prev.languageId;
            ctx.labels = _csfvCloneLabels(prev.labels);
            ctx.selectedIndex = prev.selectedIndex;
            ctx.variantIndex = prev.variantIndex;
            ctx.checkedIndices.clear();
            break;
        }

        case 'redo': {
            _csfvFlushCoalesce(ctx);
            if (ctx.redoStack.length === 0) return _csfvBuildSnapshot(ctx);
            ctx.undoStack.push(_csfvCaptureUndoState(ctx));
            const next = ctx.redoStack.pop();
            ctx.version = next.version;
            ctx.languageId = next.languageId;
            ctx.labels = _csfvCloneLabels(next.labels);
            ctx.selectedIndex = next.selectedIndex;
            ctx.variantIndex = next.variantIndex;
            ctx.checkedIndices.clear();
            break;
        }

        case 'setVersion': {
            const v = Number(action.version) >>> 0;
            if (v === (Number(ctx.version) >>> 0)) return _csfvBuildSnapshot(ctx);
            _csfvPushUndo(ctx);
            ctx.version = v;
            break;
        }

        case 'setLanguage':
        case 'setLanguageId': {
            const lid = Number(action.languageId) >>> 0;
            if (lid === (Number(ctx.languageId) >>> 0)) return _csfvBuildSnapshot(ctx);
            _csfvPushUndo(ctx);
            ctx.languageId = lid;
            break;
        }

        case 'setHeader': {
            const v = action.version !== undefined ? (Number(action.version) >>> 0) : (Number(ctx.version) >>> 0);
            const lid = action.languageId !== undefined ? (Number(action.languageId) >>> 0) : (Number(ctx.languageId) >>> 0);
            if (v === (Number(ctx.version) >>> 0) && lid === (Number(ctx.languageId) >>> 0)) {
                return _csfvBuildSnapshot(ctx);
            }
            _csfvPushUndo(ctx);
            ctx.version = v;
            ctx.languageId = lid;
            break;
        }

        case 'add':
        case 'addLabel': {
            _csfvPushUndo(ctx);
            const existingLower = new Set(ctx.labels.map((l) => String(l.name || '').toLowerCase()));
            const rawName = action.name !== undefined
                ? String(action.name)
                : _csfvMakeUniqueName('NEW_LABEL', existingLower, '');
            const norm = action.label
                ? _csfvNormalizeLabel(action.label)
                : {
                    name: rawName,
                    strings: Array.isArray(action.strings)
                        ? action.strings.map(_csfvNormalizeStringEntry)
                        : [{
                            value: action.value != null ? String(action.value) : '',
                            extra: action.extra ? String(action.extra) : null
                        }]
                };
            let insertAt = ctx.labels.length;
            if (Number.isInteger(action.index)) {
                insertAt = Math.max(0, Math.min(ctx.labels.length, action.index));
            } else if (Number.isInteger(action.afterIndex) && action.afterIndex >= 0) {
                insertAt = Math.max(0, Math.min(ctx.labels.length, action.afterIndex + 1));
            }
            ctx.labels.splice(insertAt, 0, norm);
            // Shift checked indices >= insertAt
            if (ctx.checkedIndices.size > 0 && insertAt < ctx.labels.length - 1) {
                const nextChecked = new Set();
                for (const idx of ctx.checkedIndices) {
                    nextChecked.add(idx >= insertAt ? idx + 1 : idx);
                }
                ctx.checkedIndices = nextChecked;
            }
            ctx.selectedIndex = insertAt;
            ctx.variantIndex = 0;
            break;
        }

        case 'duplicate':
        case 'duplicateLabel': {
            const idx = Number.isInteger(action.index) ? action.index : ctx.selectedIndex;
            if (idx < 0 || idx >= ctx.labels.length) return _csfvBuildSnapshot(ctx);
            _csfvPushUndo(ctx);
            const src = ctx.labels[idx];
            const existingLower = new Set(ctx.labels.map((l) => String(l.name || '').toLowerCase()));
            const newName = action.newName !== undefined
                ? String(action.newName)
                : _csfvMakeUniqueName(src.name || 'LABEL', existingLower, '_COPY');
            const copy = {
                name: newName,
                strings: src.strings.map((s) => ({
                    value: String(s.value || ''),
                    extra: s.extra ? String(s.extra) : null
                }))
            };
            const insertAt = idx + 1;
            ctx.labels.splice(insertAt, 0, copy);
            if (ctx.checkedIndices.size > 0) {
                const nextChecked = new Set();
                for (const cIdx of ctx.checkedIndices) {
                    nextChecked.add(cIdx >= insertAt ? cIdx + 1 : cIdx);
                }
                ctx.checkedIndices = nextChecked;
            }
            ctx.selectedIndex = insertAt;
            ctx.variantIndex = 0;
            break;
        }

        case 'update':
        case 'updateLabel':
        case 'updateString':
        case 'editLabel':
        case 'setEntry': {
            const idx = Number.isInteger(action.index) ? action.index : ctx.selectedIndex;
            if (idx < 0 || idx >= ctx.labels.length) return _csfvBuildSnapshot(ctx);
            const cur = ctx.labels[idx];
            const vIdx = Number.isInteger(action.stringIndex)
                ? action.stringIndex
                : (Number.isInteger(action.variantIndex) ? action.variantIndex : ctx.variantIndex);
            const cKey = typeof action.coalesceKey === 'string' ? action.coalesceKey : null;

            if (action.label && typeof action.label === 'object') {
                const norm = _csfvNormalizeLabel(action.label);
                if (_csfvLabelSignature(cur) === _csfvLabelSignature(norm)) return _csfvBuildSnapshot(ctx);
                _csfvPushUndo(ctx, cKey);
                ctx.labels[idx] = norm;
                break;
            }

            let resolvedValue = action.value !== undefined ? String(action.value) : undefined;
            if (resolvedValue !== undefined && kind === 'updateString') {
                const existingVal = cur.strings[vIdx] ? String(cur.strings[vIdx].value || '') : '';
                if (existingVal.includes('\r\n') && !resolvedValue.includes('\r\n')) {
                    resolvedValue = _csfvApplyLineEnding(resolvedValue, true);
                }
            }

            let changed = false;
            if (action.name !== undefined && String(action.name) !== cur.name) changed = true;
            if (Array.isArray(action.strings)) changed = true;
            if (resolvedValue !== undefined) {
                const curVal = cur.strings[vIdx] ? cur.strings[vIdx].value : '';
                if (resolvedValue !== curVal || !cur.strings[vIdx]) changed = true;
            }
            if (action.extra !== undefined || action.sound !== undefined) {
                const rawEx = action.extra !== undefined ? action.extra : action.sound;
                const nextEx = rawEx != null && String(rawEx).length > 0 ? String(rawEx) : null;
                const curEx = cur.strings[vIdx] ? cur.strings[vIdx].extra : null;
                if (nextEx !== curEx || !cur.strings[vIdx]) changed = true;
            }
            if (!changed) return _csfvBuildSnapshot(ctx);

            _csfvPushUndo(ctx, cKey);
            if (action.name !== undefined) {
                cur.name = String(action.name);
            }
            if (Array.isArray(action.strings)) {
                cur.strings = action.strings.map(_csfvNormalizeStringEntry);
            } else {
                if ((resolvedValue !== undefined || action.extra !== undefined || action.sound !== undefined) && cur.strings.length === 0) {
                    cur.strings.push({ value: '', extra: null });
                }
                const slot = Math.max(0, Math.min(cur.strings.length - 1, vIdx));
                if (cur.strings[slot]) {
                    if (resolvedValue !== undefined) {
                        cur.strings[slot].value = resolvedValue;
                    }
                    if (action.extra !== undefined || action.sound !== undefined) {
                        const rawEx = action.extra !== undefined ? action.extra : action.sound;
                        const s = rawEx != null ? String(rawEx) : '';
                        cur.strings[slot].extra = s.length > 0 ? s : null;
                    }
                }
            }
            break;
        }

        case 'addVariant': {
            const idx = Number.isInteger(action.index) ? action.index : ctx.selectedIndex;
            if (idx < 0 || idx >= ctx.labels.length) return _csfvBuildSnapshot(ctx);
            _csfvPushUndo(ctx);
            const cur = ctx.labels[idx];
            cur.strings.push({
                value: action.value != null ? String(action.value) : '',
                extra: action.extra ? String(action.extra) : null
            });
            ctx.selectedIndex = idx;
            ctx.variantIndex = cur.strings.length - 1;
            break;
        }

        case 'removeVariant':
        case 'deleteVariant': {
            const idx = Number.isInteger(action.index) ? action.index : ctx.selectedIndex;
            if (idx < 0 || idx >= ctx.labels.length) return _csfvBuildSnapshot(ctx);
            const cur = ctx.labels[idx];
            const vIdx = Number.isInteger(action.stringIndex)
                ? action.stringIndex
                : (Number.isInteger(action.variantIndex) ? action.variantIndex : ctx.variantIndex);
            if (vIdx < 0 || vIdx >= cur.strings.length) return _csfvBuildSnapshot(ctx);
            _csfvPushUndo(ctx);
            cur.strings.splice(vIdx, 1);
            ctx.selectedIndex = idx;
            ctx.variantIndex = Math.max(0, Math.min(cur.strings.length - 1, vIdx));
            break;
        }

        case 'delete':
        case 'deleteLabel':
        case 'deleteLabels':
        case 'deleteIndices':
        case 'deleteSelected': {
            let rawIndices = [];
            if (Array.isArray(action.indices)) {
                rawIndices = action.indices;
            } else if (Number.isInteger(action.index)) {
                rawIndices = [action.index];
            } else if (kind === 'deleteSelected') {
                rawIndices = Array.from(ctx.checkedIndices);
            } else if (ctx.selectedIndex >= 0) {
                rawIndices = [ctx.selectedIndex];
            }
            const uniqueDesc = Array.from(new Set(
                rawIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < ctx.labels.length)
            )).sort((a, b) => b - a);
            if (uniqueDesc.length === 0) return _csfvBuildSnapshot(ctx);
            _csfvPushUndo(ctx);
            for (let k = 0; k < uniqueDesc.length; k++) {
                ctx.labels.splice(uniqueDesc[k], 1);
            }
            ctx.checkedIndices = _csfvRemapCheckedAfterDelete(ctx.checkedIndices, uniqueDesc);
            ctx.selectedIndex = _csfvRemapSelectedAfterDelete(ctx.selectedIndex, uniqueDesc, ctx.labels.length);
            ctx.variantIndex = 0;
            break;
        }

        case 'replaceLabels':
        case 'setLabels': {
            if (!Array.isArray(action.labels)) return _csfvBuildSnapshot(ctx);
            const normalized = action.labels.map(_csfvNormalizeLabel);
            if (_csfvLabelsEqual(ctx.labels, normalized)) return _csfvBuildSnapshot(ctx);
            _csfvPushUndo(ctx);
            ctx.labels = normalized;
            ctx.checkedIndices.clear();
            if (Number.isInteger(action.selectedIndex)) {
                ctx.selectedIndex = action.selectedIndex;
            }
            ctx.variantIndex = 0;
            break;
        }

        case 'moveLabel':
        case 'reorder': {
            const from = Number(action.fromIndex);
            const to = Number(action.toIndex);
            if (
                !Number.isInteger(from) || !Number.isInteger(to) ||
                from < 0 || from >= ctx.labels.length ||
                to < 0 || to >= ctx.labels.length || from === to
            ) {
                return _csfvBuildSnapshot(ctx);
            }
            _csfvPushUndo(ctx);
            const [moved] = ctx.labels.splice(from, 1);
            ctx.labels.splice(to, 0, moved);
            ctx.selectedIndex = to;
            ctx.checkedIndices.clear();
            break;
        }

        case 'select': {
            if (Number.isInteger(action.index) && action.index >= -1 && action.index < ctx.labels.length) {
                ctx.selectedIndex = action.index;
                ctx.variantIndex = Number.isInteger(action.variantIndex) ? action.variantIndex : 0;
            }
            _csfvRenderAll(ctx, { skipDrawerInputOverwrite: false });
            return _csfvBuildSnapshot(ctx);
        }

        default:
            return _csfvBuildSnapshot(ctx);
    }

    _csfvRefreshModel(ctx);
    _csfvRenderAll(ctx, { skipDrawerInputOverwrite });
    return _csfvBuildSnapshot(ctx);
}

/* ==========================================================================
   MERGE ENGINES (IMPORT & DIFF)
   ========================================================================== */

function _csfvBuildImportedStrings(item, contentMode) {
    const mode = String(contentMode || 'all');
    const rawList = Array.isArray(item.importedStrings)
        ? item.importedStrings.map(_csfvNormalizeStringEntry)
        : [{
            value: item.importedValue != null ? String(item.importedValue) : '',
            extra: item.importedExtra ? String(item.importedExtra) : null
        }];

    if (mode === 'keys') {
        return [{ value: '', extra: null }];
    }
    if (mode === 'text') {
        return rawList.map((s) => ({ value: s.value, extra: null }));
    }
    if (mode === 'sound') {
        return rawList.map((s) => ({ value: '', extra: s.extra }));
    }
    return rawList;
}

function _csfvMergeIntoExistingStrings(existingStrings, item, contentMode) {
    const mode = String(contentMode || 'all');
    const impList = Array.isArray(item.importedStrings)
        ? item.importedStrings.map(_csfvNormalizeStringEntry)
        : [{
            value: item.importedValue != null ? String(item.importedValue) : '',
            extra: item.importedExtra ? String(item.importedExtra) : null
        }];

    if (mode === 'keys') {
        return existingStrings.map((s) => ({ value: s.value, extra: s.extra }));
    }
    if (mode === 'all') {
        return impList;
    }

    const count = Math.max(existingStrings.length, impList.length);
    const merged = [];
    for (let i = 0; i < count; i++) {
        const cur = existingStrings[i] || { value: '', extra: null };
        const imp = impList[i];
        if (mode === 'text') {
            merged.push({
                value: imp ? imp.value : cur.value,
                extra: cur.extra
            });
        } else if (mode === 'sound') {
            merged.push({
                value: cur.value,
                extra: imp ? imp.extra : cur.extra
            });
        }
    }
    return merged;
}

function _csfvApplyImportResult(ctx, dlgRes) {
    if (!dlgRes || !Array.isArray(dlgRes.items) || dlgRes.items.length === 0) {
        return { added: 0, updated: 0, renamed: 0, duplicated: 0, skipped: 0 };
    }
    const contentMode = String(dlgRes.contentMode || 'all');
    const conflictPolicy = String(dlgRes.conflictPolicy || 'skip');
    const nextLabels = _csfvCloneLabels(ctx.labels);

    const exactMap = new Map();
    const lowerMap = new Map();
    const allLower = new Set();
    for (let i = 0; i < nextLabels.length; i++) {
        const name = nextLabels[i].name;
        const lo = name.toLowerCase();
        if (!exactMap.has(name)) exactMap.set(name, i);
        if (!lowerMap.has(lo)) lowerMap.set(lo, i);
        allLower.add(lo);
    }

    let added = 0;
    let updated = 0;
    let renamed = 0;
    let duplicated = 0;
    let skipped = 0;
    let firstTouchedIdx = -1;

    for (let i = 0; i < dlgRes.items.length; i++) {
        const item = dlgRes.items[i];
        if (!item) continue;
        const key = String(item.key != null ? item.key : (item.name != null ? item.name : ''));
        const lo = key.toLowerCase();
        const existingIdx = exactMap.has(key)
            ? exactMap.get(key)
            : (lowerMap.has(lo) ? lowerMap.get(lo) : -1);

        if (existingIdx < 0) {
            const newIdx = nextLabels.length;
            nextLabels.push({
                name: key,
                strings: _csfvBuildImportedStrings(item, contentMode)
            });
            exactMap.set(key, newIdx);
            lowerMap.set(lo, newIdx);
            allLower.add(lo);
            added += 1;
            if (firstTouchedIdx < 0) firstTouchedIdx = newIdx;
            continue;
        }

        if (conflictPolicy === 'skip') {
            skipped += 1;
        } else if (conflictPolicy === 'overwrite') {
            if (contentMode === 'keys') {
                skipped += 1;
                continue;
            }
            const merged = _csfvMergeIntoExistingStrings(nextLabels[existingIdx].strings, item, contentMode);
            const prevSig = _csfvLabelSignature(nextLabels[existingIdx]);
            nextLabels[existingIdx].strings = merged;
            if (_csfvLabelSignature(nextLabels[existingIdx]) !== prevSig) {
                updated += 1;
                if (firstTouchedIdx < 0) firstTouchedIdx = existingIdx;
            } else {
                skipped += 1;
            }
        } else if (conflictPolicy === 'rename') {
            const uniqueKey = _csfvMakeUniqueNumericSuffix(key, allLower);
            const newIdx = nextLabels.length;
            nextLabels.push({
                name: uniqueKey,
                strings: _csfvBuildImportedStrings(item, contentMode)
            });
            const uLo = uniqueKey.toLowerCase();
            exactMap.set(uniqueKey, newIdx);
            lowerMap.set(uLo, newIdx);
            allLower.add(uLo);
            renamed += 1;
            if (firstTouchedIdx < 0) firstTouchedIdx = newIdx;
        } else if (conflictPolicy === 'keepDuplicate') {
            const newIdx = nextLabels.length;
            nextLabels.push({
                name: key,
                strings: _csfvBuildImportedStrings(item, contentMode)
            });
            duplicated += 1;
            if (firstTouchedIdx < 0) firstTouchedIdx = newIdx;
        } else {
            skipped += 1;
        }
    }

    const totalChanged = added + updated + renamed + duplicated;
    if (totalChanged > 0) {
        _csfvApplyPatch(ctx, {
            type: 'replaceLabels',
            labels: nextLabels,
            selectedIndex: firstTouchedIdx >= 0 ? firstTouchedIdx : ctx.selectedIndex
        });
    }
    return { added, updated, renamed, duplicated, skipped };
}

function _csfvApplyDiffMerge(ctx, dlgRes) {
    const items = dlgRes && Array.isArray(dlgRes.mergeItems) ? dlgRes.mergeItems : [];
    if (items.length === 0) return { added: 0, updated: 0 };

    const nextLabels = _csfvCloneLabels(ctx.labels);
    const exactMap = new Map();
    const lowerMap = new Map();
    for (let i = 0; i < nextLabels.length; i++) {
        const name = nextLabels[i].name;
        const lo = name.toLowerCase();
        if (!exactMap.has(name)) exactMap.set(name, i);
        if (!lowerMap.has(lo)) lowerMap.set(lo, i);
    }

    let added = 0;
    let updated = 0;
    let firstTouchedIdx = -1;

    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || (it.status !== 'added' && it.status !== 'modified')) continue;
        const key = String(it.key || '');
        const lo = key.toLowerCase();
        const strsB = Array.isArray(it.stringsB)
            ? it.stringsB.map(_csfvNormalizeStringEntry)
            : [{
                value: it.valueB != null ? String(it.valueB) : '',
                extra: it.extraB ? String(it.extraB) : null
            }];
        const existingIdx = exactMap.has(key)
            ? exactMap.get(key)
            : (lowerMap.has(lo) ? lowerMap.get(lo) : -1);

        if (existingIdx >= 0) {
            const prevSig = _csfvLabelSignature(nextLabels[existingIdx]);
            nextLabels[existingIdx].strings = strsB;
            if (_csfvLabelSignature(nextLabels[existingIdx]) !== prevSig) {
                updated += 1;
                if (firstTouchedIdx < 0) firstTouchedIdx = existingIdx;
            }
        } else {
            const newIdx = nextLabels.length;
            nextLabels.push({ name: key, strings: strsB });
            exactMap.set(key, newIdx);
            lowerMap.set(lo, newIdx);
            added += 1;
            if (firstTouchedIdx < 0) firstTouchedIdx = newIdx;
        }
    }

    if (added + updated > 0) {
        _csfvApplyPatch(ctx, {
            type: 'replaceLabels',
            labels: nextLabels,
            selectedIndex: firstTouchedIdx >= 0 ? firstTouchedIdx : ctx.selectedIndex
        });
    }
    return { added, updated };
}

/* ==========================================================================
   SAVE, SAVE AS, CREATE & CONFIRMATION DIALOGS
   ========================================================================== */

function _csfvFindExpectedGeneration(destLocation, fallbackPane) {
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

async function _csfvHandleSaveResultSwapLocked(res, pane) {
    if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, pane);
        return !!(recovered && recovered.status !== 'cancelled');
    }
    return true;
}

async function _csfvReloadMatchingPanes(destLocation, selectName = null) {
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

function _csfvGetPartnerPaneFor(pane) {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer' || !tab.splitEnabled) return null;
    if (tab.leftPane === pane) return tab.rightPane || null;
    if (tab.rightPane === pane) return tab.leftPane || null;
    return getPartnerPane(tab);
}

function _csfvShowConfirmBulkDeleteDialog(count) {
    const dlg = _dlgMountDialog({
        title: t('csfv_confirm_del_title'),
        headerClass: 'danger',
        dialogClass: 'dialog-sm',
        bodyHtml: `<div class="dialog-danger-box">${escapeHtml(t('csfv_confirm_del_body', { count: String(count) }))}</div>`,
        footerHtml: `
            <button type="button" class="btn" data-csfv-cd-cancel>${escapeHtml(t('dlg_btn_cancel'))}</button>
            <button type="button" class="btn btn-danger" data-csfv-cd-ok>${escapeHtml(t('csfv_btn_delete'))}</button>
        `
    });
    return _dlgRunModal(dlg, false, (finish) => {
        const cancelBtn = dlg.querySelector('[data-csfv-cd-cancel]');
        const okBtn = dlg.querySelector('[data-csfv-cd-ok]');
        if (cancelBtn) cancelBtn.addEventListener('click', () => finish(false));
        if (okBtn) {
            okBtn.addEventListener('click', () => finish(true));
            setTimeout(() => okBtn.focus(), 0);
        }
    });
}

function _csfvShowSaveAsDialog({ defaultDestLocation, partnerLocation, defaultName }) {
    const idPrefix = 'csfvSaveAs';
    const bodyHtml = `
        <div class="form-row">
            <label class="form-label" for="${idPrefix}Name">${escapeHtml(t('csfv_save_as_name_label'))}</label>
            <div class="form-control">
                <input type="text" id="${idPrefix}Name" class="input-dark" value="${escapeHtml(defaultName || 'stringtable01.csf')}" autocomplete="off" spellcheck="false">
            </div>
        </div>
        ${_dlgRenderDestPickerHtml(idPrefix, defaultDestLocation, partnerLocation)}
        <div class="form-row">
            <label class="form-label" for="${idPrefix}Conflict">${escapeHtml(t('csfv_save_as_conflict_label'))}</label>
            <div class="form-control">
                <select id="${idPrefix}Conflict" class="select-dark">
                    <option value="rename" selected>${escapeHtml(t('csfv_save_as_conflict_rename'))}</option>
                    <option value="overwrite">${escapeHtml(t('csfv_save_as_conflict_overwrite'))}</option>
                </select>
            </div>
        </div>
        <div class="dialog-error-msg" id="${idPrefix}Err" hidden></div>
    `;
    const footerHtml = `
        <button type="button" class="btn" data-csfv-sa-cancel>${escapeHtml(t('dlg_btn_cancel'))}</button>
        <button type="button" class="btn btn-accent" data-csfv-sa-ok>${escapeHtml(t('csfv_btn_save_as'))}</button>
    `;
    const dlg = _dlgMountDialog({
        title: t('csfv_save_as_title'),
        bodyHtml,
        footerHtml
    });
    return _dlgRunModal(dlg, null, (finish) => {
        const nameInput = dlg.querySelector(`#${idPrefix}Name`);
        const conflictSel = dlg.querySelector(`#${idPrefix}Conflict`);
        const errEl = dlg.querySelector(`#${idPrefix}Err`);
        const cancelBtn = dlg.querySelector('[data-csfv-sa-cancel]');
        const okBtn = dlg.querySelector('[data-csfv-sa-ok]');
        const getDest = _dlgBindDestPicker(dlg, idPrefix, defaultDestLocation, partnerLocation, () => {
            if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
        });

        const submit = () => {
            const destLocation = getDest();
            if (!destLocation || isBagLocation(destLocation)) {
                if (errEl) {
                    errEl.textContent = t('csfv_err_bag_unsupported');
                    errEl.hidden = false;
                }
                return;
            }
            const normalized = _csfvEnsureCsfExt(nameInput ? nameInput.value : '');
            const validationErr = _dlgValidateFileName(normalized, { isMixEntry: isMixLocation(destLocation) });
            if (validationErr) {
                if (errEl) {
                    errEl.textContent = validationErr;
                    errEl.hidden = false;
                }
                if (nameInput) nameInput.focus();
                return;
            }
            finish({
                destLocation: cloneLocation(destLocation),
                fileName: normalized,
                conflictPolicy: conflictSel ? conflictSel.value : 'rename'
            });
        };

        if (cancelBtn) cancelBtn.addEventListener('click', () => finish(null));
        if (okBtn) okBtn.addEventListener('click', submit);
        if (nameInput) {
            nameInput.addEventListener('input', () => {
                if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
            });
            nameInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                }
            });
            setTimeout(() => {
                nameInput.focus();
                const dot = nameInput.value.lastIndexOf('.');
                nameInput.setSelectionRange(0, dot > 0 ? dot : nameInput.value.length);
            }, 0);
        }
    });
}

async function _csfvSaveDocument(ctx) {
    if (!ctx || ctx.disposed || !ctx.loaded || ctx.saving) return false;
    if (!ctx.destLocation || isBagLocation(ctx.destLocation)) {
        showNotification(t('csfv_err_bag_unsupported'), 'warning', 4000);
        return false;
    }

    _csfvFlushCoalesce(ctx);
    ctx.saving = true;
    _csfvRenderHeaderAndToolbar(ctx);

    const looseKey = _csfvTargetKeyLoose(ctx.destLocation, ctx.fileName);
    let savedOk = false;
    try {
        const doc = {
            version: Number(ctx.version) >>> 0,
            languageId: Number(ctx.languageId) >>> 0,
            labels: _csfvSerializeLabelsForIpc(ctx.labels)
        };
        const res = await api.saveCsfDocument({
            doc,
            destLocation: cloneLocation(ctx.destLocation),
            fileName: ctx.fileName,
            conflictPolicy: 'overwrite',
            expectedDestGeneration: _csfvFindExpectedGeneration(ctx.destLocation, ctx.pane),
            sourcePaneId: ctx.pane ? ctx.pane.id : null
        });
        if (!(await _csfvHandleSaveResultSwapLocked(res, ctx.pane))) {
            return false;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : ctx.fileName;
        ctx.fileName = savedName;
        ctx.originalVersion = Number(ctx.version) >>> 0;
        ctx.originalLanguageId = Number(ctx.languageId) >>> 0;
        ctx.originalLabels = _csfvCloneLabels(ctx.labels);
        _csfvSetDirty(ctx, false);
        _csfvRefreshModel(ctx);
        savedOk = true;

        // Preserve live Undo stack, selection, filter & any open modal across pane reload
        const newLooseKey = _csfvTargetKeyLoose(ctx.destLocation, savedName);
        if (ctx.isDocked) {
            ctx.rebindInProgress = true;
            _csfvPendingRebind.set(looseKey, ctx);
            _csfvPendingRebind.set(newLooseKey, ctx);
        }
        try {
            await _csfvReloadMatchingPanes(ctx.destLocation, null);
        } finally {
            _csfvPendingRebind.delete(looseKey);
            _csfvPendingRebind.delete(newLooseKey);
            ctx.rebindInProgress = false;
        }

        const locale = getCurrentLanguage() || 'en';
        showNotification(
            t('csfv_saved_toast', {
                name: savedName,
                count: ctx.labels.length.toLocaleString(locale)
            }),
            'success',
            3200
        );
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('csfv_save_error'), 'error', 5200);
        return false;
    } finally {
        ctx.saving = false;
        if (!ctx.disposed) {
            _csfvRenderAll(ctx, { skipDrawerInputOverwrite: false });
        }
        if (savedOk && typeof ctx.onExternalSync === 'function') {
            ctx.onExternalSync(_csfvBuildSnapshot(ctx));
        }
    }
}

async function _csfvSaveDocumentAs(ctx) {
    if (!ctx || ctx.disposed || !ctx.loaded || ctx.saving) return false;
    _csfvFlushCoalesce(ctx);

    const partner = _csfvGetPartnerPaneFor(ctx.pane);
    const dlgRes = await _csfvShowSaveAsDialog({
        defaultDestLocation: cloneLocation(ctx.destLocation || (ctx.pane && ctx.pane.location)),
        partnerLocation: partner && partner.location && !isBagLocation(partner.location)
            ? cloneLocation(partner.location)
            : null,
        defaultName: ctx.fileName || 'stringtable01.csf'
    });
    if (!dlgRes) return false;

    ctx.saving = true;
    _csfvRenderHeaderAndToolbar(ctx);
    let savedOk = false;
    try {
        const doc = {
            version: Number(ctx.version) >>> 0,
            languageId: Number(ctx.languageId) >>> 0,
            labels: _csfvSerializeLabelsForIpc(ctx.labels)
        };
        const res = await api.saveCsfDocument({
            doc,
            destLocation: cloneLocation(dlgRes.destLocation),
            fileName: dlgRes.fileName,
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration: _csfvFindExpectedGeneration(dlgRes.destLocation, ctx.pane),
            sourcePaneId: ctx.pane ? ctx.pane.id : null
        });
        if (!(await _csfvHandleSaveResultSwapLocked(res, ctx.pane))) {
            return false;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : dlgRes.fileName;
        const oldLooseKey = _csfvTargetKeyLoose(ctx.destLocation, ctx.fileName);
        const newLooseKey = _csfvTargetKeyLoose(dlgRes.destLocation, savedName);
        const sameLoc = locationsEqual(dlgRes.destLocation, ctx.destLocation);

        ctx.destLocation = cloneLocation(dlgRes.destLocation);
        ctx.fileName = savedName;
        ctx.target = _csfvBuildTargetForLocation(ctx.destLocation, savedName, ctx.entry ? ctx.entry.id : 0);
        ctx.targetKey = _csfvTargetKey(ctx.target);
        ctx.originalVersion = Number(ctx.version) >>> 0;
        ctx.originalLanguageId = Number(ctx.languageId) >>> 0;
        ctx.originalLabels = _csfvCloneLabels(ctx.labels);
        _csfvSetDirty(ctx, false);
        _csfvRefreshModel(ctx);
        savedOk = true;

        if (ctx.isDocked) {
            ctx.rebindInProgress = true;
            _csfvPendingRebind.set(oldLooseKey, ctx);
            _csfvPendingRebind.set(newLooseKey, ctx);
        }
        try {
            await _csfvReloadMatchingPanes(dlgRes.destLocation, sameLoc ? savedName : null);
        } finally {
            _csfvPendingRebind.delete(oldLooseKey);
            _csfvPendingRebind.delete(newLooseKey);
            ctx.rebindInProgress = false;
        }

        const locale = getCurrentLanguage() || 'en';
        showNotification(
            t('csfv_saved_as_toast', {
                name: savedName,
                count: ctx.labels.length.toLocaleString(locale)
            }),
            'success',
            3600
        );
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('csfv_save_error'), 'error', 5200);
        return false;
    } finally {
        ctx.saving = false;
        if (!ctx.disposed) {
            _csfvRenderAll(ctx, { skipDrawerInputOverwrite: false });
        }
        if (savedOk && typeof ctx.onExternalSync === 'function') {
            ctx.onExternalSync(_csfvBuildSnapshot(ctx));
        }
    }
}

export async function createNewCsfInPane(pane) {
    if (!pane || !pane.location) return null;
    if (isBagLocation(pane.location)) {
        showNotification(t('csfv_err_bag_unsupported'), 'warning', 4000);
        return null;
    }

    const partner = _csfvGetPartnerPaneFor(pane);
    const dlgRes = await showCreateCsfDialog({
        defaultDestLocation: cloneLocation(pane.location),
        partnerLocation: partner && partner.location && !isBagLocation(partner.location)
            ? cloneLocation(partner.location)
            : null,
        defaultName: 'stringtable01.csf'
    });
    if (!dlgRes || !dlgRes.fileName) return null;

    const destLocation = cloneLocation(dlgRes.destLocation || pane.location);
    if (isBagLocation(destLocation)) {
        showNotification(t('csfv_err_bag_unsupported'), 'warning', 4000);
        return null;
    }
    const fileName = _csfvEnsureCsfExt(dlgRes.fileName);

    try {
        const res = await api.createCsfFile({
            destLocation,
            fileName,
            version: dlgRes.version != null ? (Number(dlgRes.version) >>> 0) : 3,
            languageId: dlgRes.languageId != null ? (Number(dlgRes.languageId) >>> 0) : 0,
            seedImportPath: dlgRes.seedImportPath || null,
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration: _csfvFindExpectedGeneration(destLocation, pane),
            sourcePaneId: pane.id
        });
        if (!(await _csfvHandleSaveResultSwapLocked(res, pane))) return null;
        const savedName = (res && res.savedName) ? String(res.savedName) : fileName;
        await _csfvReloadMatchingPanes(destLocation, savedName);
        showNotification(t('csfv_created_toast', { name: savedName }), 'success', 3600);
        return res;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('csfv_create_error'), 'error', 5200);
        return null;
    }
}

/* ==========================================================================
   DIALOG ACTION RUNNERS (IMPORT, EXPORT, CONFLICTS, FIND/REPLACE, DIFF, MODAL)
   ========================================================================== */

function _csfvResolveExportIndices(ctx, scope, overrideFiltered = null, overrideSelected = null) {
    const sc = String(scope || 'all');
    if (sc === 'filtered') {
        return Array.isArray(overrideFiltered) ? overrideFiltered.slice() : ctx.filteredIndices.slice();
    }
    if (sc === 'selected') {
        const base = Array.isArray(overrideSelected)
            ? overrideSelected
            : Array.from(ctx.checkedIndices).sort((a, b) => a - b);
        if (base.length > 0) return base;
        return ctx.selectedIndex >= 0 ? [ctx.selectedIndex] : [];
    }
    return null;
}

async function _csfvOpenImport(ctx) {
    if (!ctx || !ctx.loaded) return _csfvBuildSnapshot(ctx);
    _csfvFlushCoalesce(ctx);
    const partner = _csfvGetPartnerPaneFor(ctx.pane);
    const dlgRes = await showCsfImportDialog({
        currentLabels: _csfvCloneLabels(ctx.labels),
        pane: ctx.pane,
        partnerPane: partner,
        currentTargetKey: ctx.targetKey
    });
    if (!dlgRes) return _csfvBuildSnapshot(ctx);
    const summary = _csfvApplyImportResult(ctx, dlgRes);
    const changed = summary.added + summary.updated + summary.renamed + summary.duplicated;
    if (changed > 0) {
        showNotification(
            t('csfv_import_done_toast', {
                added: String(summary.added + summary.renamed + summary.duplicated),
                updated: String(summary.updated),
                skipped: String(summary.skipped)
            }),
            'success',
            4000
        );
    } else {
        showNotification(t('csfv_import_noop_toast'), 'info', 2800);
    }
    return _csfvBuildSnapshot(ctx);
}

async function _csfvOpenExport(ctx, opts = {}) {
    if (!ctx || !ctx.loaded) return;
    _csfvFlushCoalesce(ctx);
    const filteredList = Array.isArray(opts && opts.filteredIndices)
        ? opts.filteredIndices.slice()
        : ctx.filteredIndices.slice();
    const selOverride = Array.isArray(opts && opts.selectedIndicesOverride)
        ? opts.selectedIndicesOverride
        : (Array.isArray(opts && opts.selectedIndices) ? opts.selectedIndices : null);
    const selIndices = selOverride !== null
        ? selOverride.slice()
        : (ctx.checkedIndices.size > 0
            ? Array.from(ctx.checkedIndices).sort((a, b) => a - b)
            : (ctx.selectedIndex >= 0 ? [ctx.selectedIndex] : []));

    const dlgRes = await showCsfExportDialog({
        defaultName: ctx.fileName || 'stringtable01.csf',
        totalCount: ctx.labels.length,
        filteredCount: filteredList.length,
        selectedCount: selIndices.length,
        onCopyClipboard: async (arg1, arg2, arg3) => {
            const payload = (arg1 && typeof arg1 === 'object')
                ? arg1
                : { format: arg1, scope: arg2, csvDelimiter: arg3 };
            const idxList = _csfvResolveExportIndices(ctx, payload.scope, filteredList, selIndices);
            const text = _csfvFormatLabelsAsText(ctx, payload.format, idxList, payload.csvDelimiter || ',');
            const ok = await _csfvCopyToClipboard(text);
            if (ok) {
                const count = idxList ? idxList.length : ctx.labels.length;
                showNotification(
                    t('csfv_copied_count_toast', { count: count.toLocaleString(getCurrentLanguage() || 'en') }),
                    'success',
                    2600
                );
            }
            return ok;
        }
    });
    if (!dlgRes || !dlgRes.destPath) return;

    const selectedIndices = _csfvResolveExportIndices(ctx, dlgRes.scope, filteredList, selIndices);
    try {
        const doc = {
            version: Number(ctx.version) >>> 0,
            languageId: Number(ctx.languageId) >>> 0,
            labels: _csfvSerializeLabelsForIpc(ctx.labels)
        };
        const res = await api.csfExportFile({
            doc,
            format: dlgRes.format || 'txt',
            destPath: dlgRes.destPath,
            csvDelimiter: dlgRes.csvDelimiter || null,
            selectedIndices
        });
        const locale = getCurrentLanguage() || 'en';
        const exported = Number(res && res.exportedLabels != null
            ? res.exportedLabels
            : (selectedIndices ? selectedIndices.length : ctx.labels.length));
        showNotification(
            t('csfv_export_done_toast', { count: exported.toLocaleString(locale) }),
            'success',
            3600
        );
    } catch (err) {
        showNotification(err && err.message ? err.message : t('csfv_export_error'), 'error', 5200);
    }
}

async function _csfvOpenConflicts(ctx, opts = null) {
    if (!ctx || !ctx.loaded) return _csfvBuildSnapshot(ctx);
    _csfvFlushCoalesce(ctx);
    const onJumpCallback = typeof opts === 'function'
        ? opts
        : (opts && typeof opts.onJumpCallback === 'function' ? opts.onJumpCallback : null);
    const dlgRes = await showCsfConflictsDialog({
        labels: _csfvCloneLabels(ctx.labels),
        onJumpToIndex: (idx) => {
            _csfvJumpToIndex(ctx, idx, { clearFiltersIfHidden: true, focusDrawer: false });
            if (onJumpCallback) onJumpCallback(idx);
        }
    });
    if (!dlgRes || !Array.isArray(dlgRes.updatedLabels)) return _csfvBuildSnapshot(ctx);
    _csfvApplyPatch(ctx, { type: 'replaceLabels', labels: dlgRes.updatedLabels });
    const msg = dlgRes.summary ? String(dlgRes.summary) : t('csfv_conflicts_applied_toast');
    showNotification(msg, 'success', 3600);
    return _csfvBuildSnapshot(ctx);
}

async function _csfvOpenFindReplace(ctx, opts = {}) {
    if (!ctx || !ctx.loaded) return _csfvBuildSnapshot(ctx);
    _csfvFlushCoalesce(ctx);
    const filteredList = Array.isArray(opts && opts.filteredIndices)
        ? opts.filteredIndices.slice()
        : ctx.filteredIndices.slice();
    const selOverride = Array.isArray(opts && opts.selectedIndicesOverride)
        ? opts.selectedIndicesOverride
        : (Array.isArray(opts && opts.selectedIndices) ? opts.selectedIndices : null);
    const selIndices = selOverride !== null
        ? selOverride.slice()
        : Array.from(ctx.checkedIndices).sort((a, b) => a - b);

    const dlgRes = await showCsfFindReplaceDialog({
        labels: _csfvCloneLabels(ctx.labels),
        filteredIndices: filteredList,
        selectedIndices: selIndices,
        initialTab: (opts && opts.initialTab) || 'replace'
    });
    if (!dlgRes || !Array.isArray(dlgRes.updatedLabels)) return _csfvBuildSnapshot(ctx);
    _csfvApplyPatch(ctx, { type: 'replaceLabels', labels: dlgRes.updatedLabels });
    const count = Number(dlgRes.changedCount || 0);
    const msg = dlgRes.summary
        ? String(dlgRes.summary)
        : t('csfv_replace_done_toast', { count: count.toLocaleString(getCurrentLanguage() || 'en') });
    showNotification(msg, count > 0 ? 'success' : 'info', 3400);
    return _csfvBuildSnapshot(ctx);
}

async function _csfvOpenDiff(ctx) {
    if (!ctx || !ctx.loaded) return _csfvBuildSnapshot(ctx);
    _csfvFlushCoalesce(ctx);
    const partner = _csfvGetPartnerPaneFor(ctx.pane);
    const dlgRes = await showCsfDiffDialog({
        currentLabels: _csfvCloneLabels(ctx.labels),
        pane: ctx.pane,
        partnerPane: partner,
        currentTargetKey: ctx.targetKey
    });
    if (!dlgRes || !Array.isArray(dlgRes.mergeItems) || dlgRes.mergeItems.length === 0) {
        return _csfvBuildSnapshot(ctx);
    }
    const { added, updated } = _csfvApplyDiffMerge(ctx, dlgRes);
    if (added + updated > 0) {
        showNotification(
            t('csfv_diff_merged_toast', { added: String(added), updated: String(updated) }),
            'success',
            3800
        );
    } else {
        showNotification(t('csfv_import_noop_toast'), 'info', 2600);
    }
    return _csfvBuildSnapshot(ctx);
}

function _csfvDescribeTargetSubtitle(ctx) {
    const loc = ctx.destLocation;
    if (!loc) return ctx.fileName || '';
    if (isMixLocation(loc)) {
        const rootName = String(loc.rootPath || '').split(/[\\/]/).pop() || loc.rootPath || '';
        const chain = Array.isArray(loc.nestedChain) && loc.nestedChain.length > 0
            ? ' › ' + loc.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
            : '';
        return `${rootName}${chain} › ${ctx.fileName}`;
    }
    return joinDiskPath(loc.path, ctx.fileName);
}

/* ==========================================================================
   DOM RENDERING (HEADER, TOOLBAR, FILTERS, BULK BAR, TABLE, PAGER, DRAWER)
   ========================================================================== */

function _csfvBuildShellHtml(ctx) {
    const langOptions = _CSFV_LANGUAGES.map((l) => (
        `<option value="${l.id >>> 0}">${escapeHtml(t(l.labelKey))} (${escapeHtml(l.code)})</option>`
    )).join('');

    return `
        <div class="csf-viewer csf-root" data-csfv-root tabindex="-1">
            <div class="csf-meta-bar">
                <div class="csf-meta-row">
                    <select class="csf-meta-select" data-csfv-version data-tooltip="${escapeHtml(t('tt_csfv_version'))}" aria-label="${escapeHtml(t('csfv_aria_version'))}">
                        <option value="3">${escapeHtml(t('csfv_ver_3'))}</option>
                        <option value="2">${escapeHtml(t('csfv_ver_2'))}</option>
                    </select>
                    <select class="csf-meta-select" data-csfv-lang data-tooltip="${escapeHtml(t('tt_csfv_language'))}" aria-label="${escapeHtml(t('csfv_aria_language'))}">
                        ${langOptions}
                        <option value="custom">${escapeHtml(t('csfv_lang_custom_opt'))}</option>
                    </select>
                    <input type="text" class="csf-lang-custom-input" data-csfv-lang-custom placeholder="${escapeHtml(t('csfv_lang_custom_ph'))}" data-tooltip="${escapeHtml(t('tt_csfv_lang_custom'))}" autocomplete="off" spellcheck="false" hidden>
                    <span class="csf-badge is-dirty" data-csfv-dirty data-tooltip="${escapeHtml(t('tt_csfv_dirty'))}" hidden>● ${escapeHtml(t('csfv_badge_unsaved'))}</span>
                </div>
                <div class="csf-meta-row">
                    <span class="csf-badge is-labels" data-csfv-stat-labels></span>
                    <span class="csf-badge is-strings" data-csfv-stat-strings></span>
                    <span class="csf-badge is-sound" data-csfv-stat-sound></span>
                    <button type="button" class="csf-conflicts-pill" data-csfv-conflicts-pill data-tooltip="${escapeHtml(t('tt_csfv_conflicts_pill'))}"></button>
                    <button type="button" class="csf-conflicts-pill is-warn" data-csfv-warn-pill data-tooltip="${escapeHtml(t('tt_csfv_warnings_pill'))}" hidden></button>
                </div>
            </div>

            <div class="csf-warnings-banner" data-csfv-warnings-banner hidden></div>

            <div class="csf-action-bar">
                <button type="button" class="csf-btn csf-btn-accent" data-csfv-add data-tooltip="${escapeHtml(t('tt_csfv_add'))}">${ICONS.plus}<span>${escapeHtml(t('csfv_btn_add'))}</span></button>
                <button type="button" class="csf-btn" data-csfv-save data-tooltip="${escapeHtml(t('tt_csfv_save'))}">${_CSFV_SVG.save}<span>${escapeHtml(t('csfv_btn_save'))}</span></button>
                <button type="button" class="csf-btn" data-csfv-save-as data-tooltip="${escapeHtml(t('tt_csfv_save_as'))}">${_CSFV_SVG.saveAs}<span>${escapeHtml(t('csfv_btn_save_as'))}</span></button>
                <span class="csf-btn-sep"></span>
                <button type="button" class="csf-btn csf-btn-icon" data-csfv-undo data-tooltip="${escapeHtml(t('tt_csfv_undo'))}" aria-label="${escapeHtml(t('csfv_btn_undo'))}">${_CSFV_SVG.undo}</button>
                <button type="button" class="csf-btn csf-btn-icon" data-csfv-redo data-tooltip="${escapeHtml(t('tt_csfv_redo'))}" aria-label="${escapeHtml(t('csfv_btn_redo'))}">${_CSFV_SVG.redo}</button>
                <span class="csf-btn-sep"></span>
                <button type="button" class="csf-btn" data-csfv-import data-tooltip="${escapeHtml(t('tt_csfv_import'))}">${_CSFV_SVG.importFile}<span>${escapeHtml(t('csfv_btn_import'))}</span></button>
                <button type="button" class="csf-btn" data-csfv-export data-tooltip="${escapeHtml(t('tt_csfv_export'))}">${ICONS.download}<span>${escapeHtml(t('csfv_btn_export'))}</span></button>
                <button type="button" class="csf-btn" data-csfv-conflicts data-tooltip="${escapeHtml(t('tt_csfv_conflicts'))}">${ICONS.warning}<span>${escapeHtml(t('csfv_btn_conflicts'))}</span></button>
                <button type="button" class="csf-btn" data-csfv-find-replace data-tooltip="${escapeHtml(t('tt_csfv_find_replace'))}">${ICONS.search}<span>${escapeHtml(t('csfv_btn_find_replace'))}</span></button>
                <button type="button" class="csf-btn" data-csfv-diff data-tooltip="${escapeHtml(t('tt_csfv_diff'))}">${ICONS.split}<span>${escapeHtml(t('csfv_btn_diff'))}</span></button>
            </div>

            <div class="csf-filter-strip">
                <div class="csf-search-row">
                    <input type="text" class="csf-search-input" data-csfv-search placeholder="${escapeHtml(t('csf_search_ph'))}" data-tooltip="${escapeHtml(t('tt_csf_search'))}" value="${escapeHtml(ctx.searchQuery)}" autocomplete="off" spellcheck="false">
                    <button type="button" class="csf-toggle-btn" data-csfv-search-clear data-tooltip="${escapeHtml(t('tt_csfv_clear_search'))}" aria-label="${escapeHtml(t('csfv_btn_clear_search'))}" hidden>&times;</button>
                    <select class="csf-select" data-csfv-scope data-tooltip="${escapeHtml(t('tt_csfv_scope'))}" aria-label="${escapeHtml(t('csfv_aria_scope'))}">
                        <option value="all">${escapeHtml(t('csfv_scope_all'))}</option>
                        <option value="label">${escapeHtml(t('csfv_scope_label'))}</option>
                        <option value="value">${escapeHtml(t('csfv_scope_value'))}</option>
                        <option value="sound">${escapeHtml(t('csfv_scope_sound'))}</option>
                    </select>
                    <button type="button" class="csf-toggle-btn" data-csfv-case data-tooltip="${escapeHtml(t('tt_csfv_case'))}">Aa</button>
                    <button type="button" class="csf-toggle-btn" data-csfv-regex data-tooltip="${escapeHtml(t('tt_csfv_regex'))}">.*</button>
                </div>
                <div class="csf-search-row">
                    <select class="csf-category-select" data-csfv-category data-tooltip="${escapeHtml(t('tt_csfv_category'))}" aria-label="${escapeHtml(t('csfv_aria_category'))}"></select>
                    <select class="csf-select" data-csfv-sort data-tooltip="${escapeHtml(t('tt_csfv_sort'))}" aria-label="${escapeHtml(t('csfv_aria_sort'))}">
                        <option value="binary">${escapeHtml(t('csfv_sort_binary'))}</option>
                        <option value="label_asc">${escapeHtml(t('csfv_sort_label_asc'))}</option>
                        <option value="label_desc">${escapeHtml(t('csfv_sort_label_desc'))}</option>
                        <option value="value_asc">${escapeHtml(t('csfv_sort_value_asc'))}</option>
                        <option value="conflicts">${escapeHtml(t('csfv_sort_conflicts'))}</option>
                    </select>
                    <select class="csf-select" data-csfv-pagesize data-tooltip="${escapeHtml(t('tt_csfv_page_size'))}" aria-label="${escapeHtml(t('csfv_aria_page_size'))}">
                        <option value="50">50 / p</option>
                        <option value="100">100 / p</option>
                        <option value="250">250 / p</option>
                        <option value="500">500 / p</option>
                    </select>
                </div>
                <div class="csf-chips-row" data-csfv-chips>
                    <button type="button" class="csf-chip" data-csfv-chip="all">${escapeHtml(t('csfv_chip_all'))} <span class="csf-chip-count" data-csfv-cnt="all">0</span></button>
                    <button type="button" class="csf-chip" data-csfv-chip="conflicts">${escapeHtml(t('csfv_chip_conflicts'))} <span class="csf-chip-count" data-csfv-cnt="conflicts">0</span></button>
                    <button type="button" class="csf-chip" data-csfv-chip="empty">${escapeHtml(t('csfv_chip_empty'))} <span class="csf-chip-count" data-csfv-cnt="empty">0</span></button>
                    <button type="button" class="csf-chip" data-csfv-chip="sound">${escapeHtml(t('csfv_chip_sound'))} <span class="csf-chip-count" data-csfv-cnt="sound">0</span></button>
                    <button type="button" class="csf-chip" data-csfv-chip="multi">${escapeHtml(t('csfv_chip_multi'))} <span class="csf-chip-count" data-csfv-cnt="multi">0</span></button>
                    <button type="button" class="csf-chip" data-csfv-chip="modified">${escapeHtml(t('csfv_chip_modified'))} <span class="csf-chip-count" data-csfv-cnt="modified">0</span></button>
                </div>
            </div>

            <div class="csf-bulk-bar" data-csfv-bulk-bar hidden>
                <span data-csfv-bulk-label></span>
                <div class="csf-bulk-actions">
                    <button type="button" class="csf-btn" data-csfv-bulk-all data-tooltip="${escapeHtml(t('tt_csfv_bulk_all'))}">${escapeHtml(t('csfv_bulk_select_filtered'))}</button>
                    <button type="button" class="csf-btn" data-csfv-bulk-clear>${escapeHtml(t('csfv_bulk_clear'))}</button>
                    <button type="button" class="csf-btn" data-csfv-bulk-copy data-tooltip="${escapeHtml(t('tt_csfv_bulk_copy'))}">${ICONS.copy}<span>${escapeHtml(t('csfv_btn_copy'))}</span></button>
                    <button type="button" class="csf-btn" data-csfv-bulk-export data-tooltip="${escapeHtml(t('tt_csfv_bulk_export'))}">${ICONS.download}<span>${escapeHtml(t('csfv_btn_export'))}</span></button>
                    <button type="button" class="csf-btn" data-csfv-bulk-rename data-tooltip="${escapeHtml(t('tt_csfv_bulk_rename'))}">${ICONS.rename}<span>${escapeHtml(t('csfv_bulk_rename'))}</span></button>
                    <button type="button" class="csf-btn csf-btn-danger" data-csfv-bulk-delete data-tooltip="${escapeHtml(t('tt_csfv_bulk_delete'))}">${ICONS.trash}<span>${escapeHtml(t('csfv_btn_delete'))}</span></button>
                </div>
            </div>

            <div class="csf-workspace" data-csfv-workspace>
                <div class="csf-list-pane" data-csfv-list-pane>
                    <div class="csf-table-wrap" data-csfv-table-wrap>
                        <table class="csf-table">
                            <thead>
                                <tr>
                                    <th class="csf-col-check"><input type="checkbox" data-csfv-check-page aria-label="${escapeHtml(t('csfv_aria_check_page'))}"></th>
                                    <th class="csf-col-idx">#</th>
                                    <th>${escapeHtml(t('csf_col_label'))}</th>
                                    <th>${escapeHtml(t('csf_col_value'))}</th>
                                </tr>
                            </thead>
                            <tbody data-csfv-tbody></tbody>
                        </table>
                    </div>

                    <div class="csf-pager">
                        <div class="csf-pager-btns">
                            <button type="button" class="csf-btn" data-csfv-prev>${escapeHtml(t('csf_btn_prev'))}</button>
                        </div>
                        <span data-csfv-page-info></span>
                        <div class="csf-pager-btns">
                            <button type="button" class="csf-btn" data-csfv-next>${escapeHtml(t('csf_btn_next'))}</button>
                        </div>
                    </div>
                </div>

                <div class="csf-editor-drawer csf-editor-pane" data-csfv-drawer>
                    <div class="csf-drawer-header">
                        <span class="csf-drawer-title" data-csfv-drawer-title></span>
                        <div class="csf-drawer-actions">
                            <button type="button" class="csf-btn" data-csfv-entry-dup data-tooltip="${escapeHtml(t('tt_csfv_entry_dup'))}">${ICONS.duplicate}<span>${escapeHtml(t('csfv_btn_duplicate'))}</span></button>
                            <button type="button" class="csf-btn csf-btn-danger" data-csfv-entry-del data-tooltip="${escapeHtml(t('tt_csfv_entry_del'))}">${ICONS.trash}<span>${escapeHtml(t('csfv_btn_delete'))}</span></button>
                            <button type="button" class="csf-btn csf-btn-icon csf-editor-close" data-csfv-drawer-close data-tooltip="${escapeHtml(t('tt_csfv_drawer_close'))}" aria-label="${escapeHtml(t('dlg_btn_close'))}" hidden>&times;</button>
                        </div>
                    </div>
                    <div class="csf-drawer-empty" data-csfv-drawer-empty></div>
                    <div class="csf-drawer-body" data-csfv-drawer-body hidden>
                        <div class="csf-field">
                            <div class="csf-field-row">
                                <label class="csf-field-label" data-csfv-lbl-label>${escapeHtml(t('csf_col_label'))}</label>
                                <span class="csf-field-meta" data-csfv-label-meta></span>
                            </div>
                            <input type="text" class="csf-input" data-csfv-edit-label autocomplete="off" spellcheck="false" placeholder="${escapeHtml(t('csfv_edit_label_ph'))}">
                            <div class="csf-field-warn" data-csfv-label-warn hidden></div>
                        </div>

                        <div class="csf-field csf-slot-field" data-csfv-variants-field hidden>
                            <div class="csf-field-row">
                                <span class="csf-field-label">${escapeHtml(t('csfv_slot_label'))}</span>
                                <span class="csf-field-meta" data-csfv-variants-meta></span>
                            </div>
                            <div class="csf-variants-bar csf-slot-bar" data-csfv-variants-bar></div>
                        </div>

                        <div class="csf-field" data-csfv-value-field>
                            <div class="csf-field-row">
                                <label class="csf-field-label">${escapeHtml(t('csf_col_value'))}</label>
                                <span class="csf-field-meta" data-csfv-value-meta></span>
                            </div>
                            <textarea class="csf-textarea" data-csfv-edit-value spellcheck="false" placeholder="${escapeHtml(t('csfv_edit_value_ph'))}"></textarea>
                        </div>

                        <div class="csf-field" data-csfv-sound-field>
                            <div class="csf-field-row">
                                <label class="csf-field-label">${escapeHtml(t('csfv_sound_label'))}</label>
                                <span class="csf-field-meta" data-csfv-sound-meta></span>
                            </div>
                            <input type="text" class="csf-input" data-csfv-edit-sound autocomplete="off" spellcheck="false" placeholder="${escapeHtml(t('csfv_edit_sound_ph'))}">
                            <div class="csf-field-warn" data-csfv-sound-warn hidden></div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;
}

function _csfvQueryDom(mountEl) {
    const q = (sel) => mountEl.querySelector(sel);
    return {
        root: q('[data-csfv-root]'),
        versionSel: q('[data-csfv-version]'),
        langSel: q('[data-csfv-lang]'),
        langCustomInput: q('[data-csfv-lang-custom]'),
        dirtyBadge: q('[data-csfv-dirty]'),
        statLabels: q('[data-csfv-stat-labels]'),
        statStrings: q('[data-csfv-stat-strings]'),
        statSound: q('[data-csfv-stat-sound]'),
        conflictsPill: q('[data-csfv-conflicts-pill]'),
        warnPill: q('[data-csfv-warn-pill]'),
        warningsBanner: q('[data-csfv-warnings-banner]'),
        addBtn: q('[data-csfv-add]'),
        saveBtn: q('[data-csfv-save]'),
        saveAsBtn: q('[data-csfv-save-as]'),
        undoBtn: q('[data-csfv-undo]'),
        redoBtn: q('[data-csfv-redo]'),
        importBtn: q('[data-csfv-import]'),
        exportBtn: q('[data-csfv-export]'),
        conflictsBtn: q('[data-csfv-conflicts]'),
        findReplaceBtn: q('[data-csfv-find-replace]'),
        diffBtn: q('[data-csfv-diff]'),
        searchInput: q('[data-csfv-search]'),
        searchClearBtn: q('[data-csfv-search-clear]'),
        scopeSel: q('[data-csfv-scope]'),
        caseBtn: q('[data-csfv-case]'),
        regexBtn: q('[data-csfv-regex]'),
        categorySel: q('[data-csfv-category]'),
        sortSel: q('[data-csfv-sort]'),
        pageSizeSel: q('[data-csfv-pagesize]'),
        chipsRow: q('[data-csfv-chips]'),
        bulkBar: q('[data-csfv-bulk-bar]'),
        bulkLabel: q('[data-csfv-bulk-label]'),
        bulkAllBtn: q('[data-csfv-bulk-all]'),
        bulkClearBtn: q('[data-csfv-bulk-clear]'),
        bulkCopyBtn: q('[data-csfv-bulk-copy]'),
        bulkExportBtn: q('[data-csfv-bulk-export]'),
        bulkRenameBtn: q('[data-csfv-bulk-rename]'),
        bulkDeleteBtn: q('[data-csfv-bulk-delete]'),
        workspace: q('[data-csfv-workspace]'),
        listPane: q('[data-csfv-list-pane]'),
        tableWrap: q('[data-csfv-table-wrap]'),
        checkPage: q('[data-csfv-check-page]'),
        tbody: q('[data-csfv-tbody]'),
        prevBtn: q('[data-csfv-prev]'),
        nextBtn: q('[data-csfv-next]'),
        pageInfoEl: q('[data-csfv-page-info]'),
        drawer: q('[data-csfv-drawer]'),
        drawerTitle: q('[data-csfv-drawer-title]'),
        entryDupBtn: q('[data-csfv-entry-dup]'),
        entryDelBtn: q('[data-csfv-entry-del]'),
        drawerCloseBtn: q('[data-csfv-drawer-close]'),
        drawerEmpty: q('[data-csfv-drawer-empty]'),
        drawerBody: q('[data-csfv-drawer-body]'),
        labelMeta: q('[data-csfv-label-meta]'),
        editLabel: q('[data-csfv-edit-label]'),
        labelWarn: q('[data-csfv-label-warn]'),
        variantsField: q('[data-csfv-variants-field]'),
        variantsMeta: q('[data-csfv-variants-meta]'),
        variantsBar: q('[data-csfv-variants-bar]'),
        valueField: q('[data-csfv-value-field]'),
        valueMeta: q('[data-csfv-value-meta]'),
        editValue: q('[data-csfv-edit-value]'),
        soundField: q('[data-csfv-sound-field]'),
        soundMeta: q('[data-csfv-sound-meta]'),
        editSound: q('[data-csfv-edit-sound]'),
        soundWarn: q('[data-csfv-sound-warn]')
    };
}

function _csfvRenderHeaderAndToolbar(ctx) {
    const dom = ctx.dom;
    if (!dom || !ctx.audit) return;
    const a = ctx.audit;
    const locale = getCurrentLanguage() || 'en';

    // Version dropdown (preserve any non-standard version from binary)
    if (dom.versionSel) {
        const verStr = String(Number(ctx.version) >>> 0);
        let customOpt = dom.versionSel.querySelector('option[data-csfv-custom-ver]');
        if (verStr !== '2' && verStr !== '3') {
            if (!customOpt) {
                customOpt = document.createElement('option');
                customOpt.setAttribute('data-csfv-custom-ver', '1');
                dom.versionSel.appendChild(customOpt);
            }
            customOpt.value = verStr;
            customOpt.textContent = `CSF v${verStr}`;
        } else if (customOpt) {
            customOpt.remove();
        }
        dom.versionSel.value = verStr;
    }

    // Language dropdown + custom numeric field
    const langU32 = Number(ctx.languageId) >>> 0;
    const isKnownLang = _CSFV_LANG_MAP.has(langU32);
    if (dom.langSel) {
        dom.langSel.value = isKnownLang ? String(langU32) : 'custom';
    }
    if (dom.langCustomInput) {
        const showCustom = !isKnownLang || ctx.forceCustomLangInput;
        dom.langCustomInput.hidden = !showCustom;
        if (showCustom && document.activeElement !== dom.langCustomInput) {
            dom.langCustomInput.value = langU32 === _CSFV_LANG_NEUTRAL ? '-1' : String(langU32);
            dom.langCustomInput.classList.remove('is-error');
        }
    }

    if (dom.dirtyBadge) dom.dirtyBadge.hidden = !ctx.dirty;
    if (dom.statLabels) dom.statLabels.textContent = t('csf_labels_count', { count: a.labelCount.toLocaleString(locale) });
    if (dom.statStrings) dom.statStrings.textContent = t('csf_strings_count', { count: a.stringCount.toLocaleString(locale) });
    if (dom.statSound) dom.statSound.textContent = t('csfv_sound_count', { count: a.extraCount.toLocaleString(locale) });

    if (dom.conflictsPill) {
        dom.conflictsPill.classList.remove('is-warn', 'is-error', 'is-ok');
        if (a.conflictRows === 0) {
            dom.conflictsPill.classList.add('is-ok');
            dom.conflictsPill.textContent = t('csfv_conflicts_none');
        } else {
            dom.conflictsPill.classList.add(a.hasSevereConflicts ? 'is-error' : 'is-warn');
            dom.conflictsPill.textContent = t('csfv_conflicts_count', { count: a.conflictRows.toLocaleString(locale) });
        }
    }

    const warnCount = Array.isArray(ctx.warnings) ? ctx.warnings.length : 0;
    if (dom.warnPill) {
        dom.warnPill.hidden = warnCount === 0;
        if (warnCount > 0) {
            dom.warnPill.textContent = t('csfv_warnings_count', { count: String(warnCount) });
        }
    }
    if (dom.warningsBanner) {
        const showBanner = warnCount > 0 && ctx.warningsExpanded;
        dom.warningsBanner.hidden = !showBanner;
        if (showBanner) {
            const listHtml = ctx.warnings.map((w) => `<div>• ${escapeHtml(String(w))}</div>`).join('');
            dom.warningsBanner.innerHTML = `<div style="flex:1;min-width:0;">${listHtml}</div>`;
        }
    }

    if (dom.saveBtn) {
        dom.saveBtn.disabled = !ctx.dirty || ctx.saving;
        dom.saveBtn.classList.toggle('csf-btn-accent', ctx.dirty && !ctx.saving);
    }
    if (dom.saveAsBtn) dom.saveAsBtn.disabled = ctx.saving;
    if (dom.undoBtn) {
        dom.undoBtn.disabled = ctx.undoStack.length === 0 || ctx.saving;
        dom.undoBtn.setAttribute('data-tooltip', t('tt_csfv_undo_n', { count: String(ctx.undoStack.length) }));
    }
    if (dom.redoBtn) {
        dom.redoBtn.disabled = ctx.redoStack.length === 0 || ctx.saving;
        dom.redoBtn.setAttribute('data-tooltip', t('tt_csfv_redo_n', { count: String(ctx.redoStack.length) }));
    }
    if (dom.exportBtn) dom.exportBtn.disabled = ctx.saving;
    if (dom.conflictsBtn) {
        dom.conflictsBtn.classList.toggle('csf-btn-danger', a.hasSevereConflicts);
    }
}

function _csfvRenderFilterStrip(ctx) {
    const dom = ctx.dom;
    if (!dom || !ctx.audit) return;
    const a = ctx.audit;
    const locale = getCurrentLanguage() || 'en';

    if (dom.searchInput) {
        dom.searchInput.classList.toggle('is-error', Boolean(ctx.regexError));
        if (ctx.regexError) {
            dom.searchInput.setAttribute('data-tooltip', `${t('csfv_err_invalid_regex')}\n${ctx.regexError}`);
        } else {
            dom.searchInput.setAttribute('data-tooltip', t('tt_csf_search'));
        }
    }
    if (dom.searchClearBtn) dom.searchClearBtn.hidden = !ctx.searchQuery;
    if (dom.scopeSel) dom.scopeSel.value = ctx.searchScope;
    if (dom.caseBtn) dom.caseBtn.classList.toggle('active', ctx.caseSensitive);
    if (dom.regexBtn) dom.regexBtn.classList.toggle('active', ctx.useRegex);
    if (dom.sortSel) dom.sortSel.value = ctx.sortMode;
    if (dom.pageSizeSel) dom.pageSizeSel.value = String(ctx.pageSize);

    if (dom.categorySel) {
        const catSig = `${locale}|${a.labelCount}|${a.otherCatCount}|${a.sortedCategories.map(([c, n]) => `${c}:${n}`).join(',')}`;
        if (dom.categorySel.dataset.sig !== catSig) {
            dom.categorySel.dataset.sig = catSig;
            const parts = [`<option value="">${escapeHtml(t('csfv_cat_all', { count: a.labelCount.toLocaleString(locale) }))}</option>`];
            for (let i = 0; i < a.sortedCategories.length; i++) {
                const [cat, cnt] = a.sortedCategories[i];
                parts.push(`<option value="${escapeHtml(cat)}">${escapeHtml(cat)} (${cnt.toLocaleString(locale)})</option>`);
            }
            if (a.otherCatCount > 0) {
                parts.push(`<option value="${_CSFV_CAT_OTHER}">${escapeHtml(t('csfv_cat_other', { count: a.otherCatCount.toLocaleString(locale) }))}</option>`);
            }
            dom.categorySel.innerHTML = parts.join('');
        }
        dom.categorySel.value = ctx.categoryFilter || '';
    }

    if (dom.chipsRow) {
        const counts = {
            all: a.labelCount,
            conflicts: a.conflictRows,
            empty: a.emptyValueRows,
            sound: a.soundRows,
            multi: a.multiStringRows,
            modified: a.modifiedRows
        };
        const chipBtns = dom.chipsRow.querySelectorAll('[data-csfv-chip]');
        for (let i = 0; i < chipBtns.length; i++) {
            const btn = chipBtns[i];
            const id = btn.getAttribute('data-csfv-chip');
            btn.classList.toggle('active', ctx.filterChip === id);
            btn.classList.remove('has-warn', 'has-error');
            if (id === 'conflicts' && a.conflictRows > 0) {
                btn.classList.add(a.hasSevereConflicts ? 'has-error' : 'has-warn');
            }
            const cntEl = btn.querySelector(`[data-csfv-cnt="${id}"]`);
            if (cntEl) cntEl.textContent = (counts[id] || 0).toLocaleString(locale);
        }
    }
}

function _csfvRenderBulkBar(ctx) {
    const dom = ctx.dom;
    if (!dom || !dom.bulkBar) return;
    const n = ctx.checkedIndices.size;
    dom.bulkBar.hidden = n === 0;
    if (n === 0) return;
    const locale = getCurrentLanguage() || 'en';
    if (dom.bulkLabel) {
        dom.bulkLabel.textContent = t('csfv_bulk_selected', { count: n.toLocaleString(locale) });
    }
    if (dom.bulkAllBtn) {
        dom.bulkAllBtn.hidden = ctx.filteredIndices.length === 0 || n === ctx.filteredIndices.length;
    }
}

function _csfvRenderTableAndPager(ctx) {
    const dom = ctx.dom;
    if (!dom || !dom.tbody || !ctx.audit) return;
    const locale = getCurrentLanguage() || 'en';
    const filtered = ctx.filteredIndices;
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / ctx.pageSize));
    if (ctx.page >= totalPages) ctx.page = totalPages - 1;
    if (ctx.page < 0) ctx.page = 0;

    let shownCount = 0;
    let pageChecked = 0;
    if (ctx.regexError) {
        dom.tbody.innerHTML = `<tr><td colspan="4" class="csf-empty">${escapeHtml(t('csfv_err_invalid_regex'))}: ${escapeHtml(ctx.regexError)}</td></tr>`;
    } else if (total === 0) {
        const emptyText = ctx.labels.length === 0 ? t('csfv_doc_empty') : t('csf_empty');
        dom.tbody.innerHTML = `<tr><td colspan="4" class="csf-empty">${escapeHtml(emptyText)}</td></tr>`;
    } else {
        const start = ctx.page * ctx.pageSize;
        const end = Math.min(total, start + ctx.pageSize);
        shownCount = end - start;
        const rowsHtml = new Array(shownCount);
        for (let pos = start; pos < end; pos++) {
            const idx = filtered[pos];
            const lbl = ctx.labels[idx];
            const flags = ctx.audit.rowFlags[idx];
            const isChecked = ctx.checkedIndices.has(idx);
            if (isChecked) pageChecked += 1;
            const isSel = ctx.selectedIndex === idx;

            const trClasses = [];
            if (flags.exactDup || flags.emptyLabel) trClasses.push('is-dup-exact');
            else if (flags.caseDup || flags.paddedLabel || flags.zeroStrings) trClasses.push('is-dup-case');
            else if (flags.badCp1252) trClasses.push('is-bad-cp1252');
            if (flags.modified) trClasses.push('is-modified');
            if (isChecked) trClasses.push('is-checked');
            if (isSel) trClasses.push('is-selected');

            const badges = [];
            if (flags.multiString) {
                badges.push(`<span class="csf-multi-pill">×${lbl.strings.length}</span>`);
            } else if (flags.zeroStrings) {
                badges.push('<span class="csf-row-badge is-dup-case">×0</span>');
            }
            if (flags.exactDup) {
                badges.push(`<span class="csf-row-badge is-dup-exact">${escapeHtml(t('csfv_tag_dup'))}</span>`);
            } else if (flags.caseDup) {
                badges.push(`<span class="csf-row-badge is-dup-case">${escapeHtml(t('csfv_tag_case'))}</span>`);
            }
            if (flags.badCp1252) {
                badges.push('<span class="csf-row-badge is-bad-cp1252">1252</span>');
            }
            if (flags.modified) {
                badges.push(`<span class="csf-row-badge is-modified">${escapeHtml(t('csfv_tag_mod'))}</span>`);
            }
            const badgesHtml = badges.length > 0
                ? `<span class="csf-row-badges">${badges.join('')}</span>`
                : '';

            const firstStr = lbl.strings[0] || null;
            const firstExtra = lbl.strings.find((s) => s && s.extra);
            const extraHtml = firstExtra
                ? `<div><span class="csf-extra-badge">${escapeHtml(firstExtra.extra)}</span></div>`
                : '';

            const nameHtml = lbl.name
                ? escapeHtml(lbl.name)
                : `<span class="csf-val-empty-hint">${escapeHtml(t('csfv_empty_label_hint'))}</span>`;

            let valHtml;
            if (!firstStr) {
                valHtml = `<span class="csf-val-empty-hint">${escapeHtml(t('csfv_zero_strings_hint'))}</span>`;
            } else if (!firstStr.value) {
                valHtml = `<span class="csf-val-empty-hint">${escapeHtml(t('csfv_empty_value_hint'))}</span>`;
            } else {
                const preview = firstStr.value.length > 260
                    ? `${firstStr.value.slice(0, 260)}…`
                    : firstStr.value;
                valHtml = escapeHtml(preview);
            }

            rowsHtml[pos - start] = `
                <tr class="${trClasses.join(' ')}" data-csfv-idx="${idx}" data-csfv-fpos="${pos}">
                    <td class="csf-col-check"><input type="checkbox" data-csfv-row-check="${idx}" data-csfv-fpos="${pos}"${isChecked ? ' checked' : ''}></td>
                    <td class="csf-col-idx">${idx + 1}</td>
                    <td class="csf-label-cell">${nameHtml}${badgesHtml}${extraHtml}</td>
                    <td class="csf-val-cell">${valHtml}</td>
                </tr>
            `;
        }
        dom.tbody.innerHTML = rowsHtml.join('');
    }

    if (dom.checkPage) {
        dom.checkPage.disabled = shownCount === 0;
        dom.checkPage.checked = shownCount > 0 && pageChecked === shownCount;
        dom.checkPage.indeterminate = pageChecked > 0 && pageChecked < shownCount;
    }

    if (dom.pageInfoEl) {
        dom.pageInfoEl.textContent = t('csf_page_info', {
            page: ctx.page + 1,
            totalPages,
            shown: shownCount.toLocaleString(locale),
            total: total.toLocaleString(locale)
        });
    }
    if (dom.prevBtn) dom.prevBtn.disabled = ctx.page <= 0;
    if (dom.nextBtn) dom.nextBtn.disabled = ctx.page >= totalPages - 1;
}

function _csfvRenderDrawerValidation(ctx) {
    const dom = ctx.dom;
    if (!dom || ctx.selectedIndex < 0 || ctx.selectedIndex >= ctx.labels.length || !ctx.audit) return;
    const lbl = ctx.labels[ctx.selectedIndex];
    const flags = ctx.audit.rowFlags[ctx.selectedIndex];
    const name = String(lbl.name || '');

    if (dom.labelMeta) {
        dom.labelMeta.textContent = t('csfv_chars_count', { count: String(name.length) });
    }

    const labelWarns = [];
    let labelError = false;
    if (flags.emptyLabel) {
        labelError = true;
        labelWarns.push(t('csfv_warn_empty_label'));
    } else {
        if (flags.exactDup) {
            labelError = true;
            labelWarns.push(t('csfv_warn_exact_dup', { count: String(flags.exactCount) }));
        }
        if (flags.caseDup) {
            labelWarns.push(t('csfv_warn_case_dup', { count: String(flags.caseCount) }));
        }
        if (flags.paddedLabel) {
            labelWarns.push(t('csfv_warn_padded_label'));
        }
    }
    const badLabelChars = _csfvFindInvalidCp1252Chars(name);
    if (badLabelChars.length > 0) {
        labelWarns.push(t('csfv_warn_cp1252', { chars: _csfvFormatInvalidChars(badLabelChars) }));
    }

    if (dom.editLabel) {
        dom.editLabel.classList.toggle('is-error', labelError);
        dom.editLabel.classList.toggle('is-warn', !labelError && labelWarns.length > 0);
    }
    if (dom.labelWarn) {
        dom.labelWarn.hidden = labelWarns.length === 0;
        dom.labelWarn.classList.toggle('is-error', labelError);
        dom.labelWarn.textContent = labelWarns.join(' · ');
    }

    const st = lbl.strings[ctx.variantIndex] || null;
    if (st) {
        const val = String(st.value || '');
        if (dom.valueMeta) {
            dom.valueMeta.textContent = t('csfv_val_meta', {
                chars: String(val.length),
                lines: String(_csfvCountLines(val))
            });
        }
        const extra = st.extra ? String(st.extra) : '';
        if (dom.soundMeta) {
            dom.soundMeta.textContent = extra ? 'WRTS' : 'RTS';
        }
        const badSoundChars = _csfvFindInvalidCp1252Chars(extra);
        if (dom.editSound) {
            dom.editSound.classList.toggle('is-warn', badSoundChars.length > 0);
        }
        if (dom.soundWarn) {
            dom.soundWarn.hidden = badSoundChars.length === 0;
            dom.soundWarn.textContent = badSoundChars.length > 0
                ? t('csfv_warn_cp1252', { chars: _csfvFormatInvalidChars(badSoundChars) })
                : '';
        }
    }
}

function _csfvRenderDrawer(ctx, { skipDrawerInputOverwrite = false } = {}) {
    const dom = ctx.dom;
    if (!dom || !dom.drawer) return;

    const hasSel = ctx.selectedIndex >= 0 && ctx.selectedIndex < ctx.labels.length;
    if (dom.workspace) dom.workspace.classList.toggle('has-selection', hasSel);
    if (dom.root) dom.root.classList.toggle('has-selection', hasSel);
    if (dom.entryDupBtn) dom.entryDupBtn.disabled = !hasSel;
    if (dom.entryDelBtn) dom.entryDelBtn.disabled = !hasSel;
    if (dom.drawerCloseBtn) dom.drawerCloseBtn.hidden = !hasSel;

    if (!hasSel) {
        if (dom.drawerTitle) dom.drawerTitle.textContent = t('csfv_drawer_none_title');
        if (dom.drawerBody) dom.drawerBody.hidden = true;
        if (dom.drawerEmpty) {
            dom.drawerEmpty.hidden = false;
            dom.drawerEmpty.textContent = ctx.labels.length === 0
                ? t('csfv_drawer_empty_doc')
                : t('csfv_drawer_select_hint');
        }
        return;
    }

    const lbl = ctx.labels[ctx.selectedIndex];
    const flags = ctx.audit ? ctx.audit.rowFlags[ctx.selectedIndex] : null;
    if (dom.drawerTitle) {
        const suffix = flags && flags.modified ? ` · ${t('csfv_tag_mod')}` : '';
        dom.drawerTitle.textContent = `${t('csfv_drawer_entry_title', { index: String(ctx.selectedIndex + 1) })}${suffix}`;
    }
    if (dom.drawerEmpty) dom.drawerEmpty.hidden = true;
    if (dom.drawerBody) dom.drawerBody.hidden = false;

    if (dom.editLabel && (!skipDrawerInputOverwrite || document.activeElement !== dom.editLabel)) {
        dom.editLabel.value = String(lbl.name || '');
    }

    // Discreet slot selector rendered only for existing multi-string labels
    const strs = Array.isArray(lbl.strings) ? lbl.strings : [];
    const showSlotSelector = strs.length > 1;
    if (ctx.variantIndex >= strs.length) {
        ctx.variantIndex = Math.max(0, strs.length - 1);
    }
    if (dom.variantsField) dom.variantsField.hidden = !showSlotSelector;
    if (showSlotSelector) {
        if (dom.variantsMeta) {
            dom.variantsMeta.textContent = `${ctx.variantIndex + 1} / ${strs.length}`;
        }
        if (dom.variantsBar) {
            const varSig = `${strs.length}:${ctx.variantIndex}`;
            if (dom.variantsBar.dataset.sig !== varSig) {
                dom.variantsBar.dataset.sig = varSig;
                if (strs.length > 6) {
                    const opts = [];
                    for (let i = 0; i < strs.length; i++) {
                        opts.push(`<option value="${i}"${i === ctx.variantIndex ? ' selected' : ''}>#${i + 1}</option>`);
                    }
                    dom.variantsBar.innerHTML = `<select class="csf-select csf-slot-select" data-csfv-var-select aria-label="${escapeHtml(t('csfv_slot_label'))}">${opts.join('')}</select>`;
                } else {
                    const tabs = [];
                    for (let i = 0; i < strs.length; i++) {
                        const active = i === ctx.variantIndex ? ' active' : '';
                        tabs.push(`<button type="button" class="csf-variant-tab${active}" data-csfv-var-tab="${i}">#${i + 1}</button>`);
                    }
                    dom.variantsBar.innerHTML = tabs.join('');
                }
            }
        }
    } else if (dom.variantsBar && dom.variantsBar.dataset.sig) {
        dom.variantsBar.dataset.sig = '';
        dom.variantsBar.innerHTML = '';
    }

    const st = strs[ctx.variantIndex] || null;
    if (dom.valueField) dom.valueField.hidden = !st;
    if (dom.soundField) dom.soundField.hidden = !st;

    if (st) {
        if (dom.editValue && (!skipDrawerInputOverwrite || document.activeElement !== dom.editValue)) {
            dom.editValue.value = _csfvToTextareaValue(st.value || '');
        }
        if (dom.editSound && (!skipDrawerInputOverwrite || document.activeElement !== dom.editSound)) {
            dom.editSound.value = st.extra ? String(st.extra) : '';
        }
    }

    _csfvRenderDrawerValidation(ctx);
}

function _csfvRenderAll(ctx, { skipDrawerInputOverwrite = false } = {}) {
    if (!ctx || ctx.disposed || !ctx.dom || !ctx.mountEl || !document.contains(ctx.mountEl)) return;
    _csfvRenderHeaderAndToolbar(ctx);
    _csfvRenderFilterStrip(ctx);
    _csfvRenderBulkBar(ctx);
    _csfvRenderTableAndPager(ctx);
    _csfvRenderDrawer(ctx, { skipDrawerInputOverwrite });
}

/* ==========================================================================
   EVENT BINDING
   ========================================================================== */

function _csfvIsTextEditingTarget(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function _csfvBindDomEvents(ctx) {
    const dom = ctx.dom;
    if (!dom) return;

    // Header: version & language
    if (dom.versionSel) {
        dom.versionSel.addEventListener('change', () => {
            const v = Number.parseInt(dom.versionSel.value, 10);
            if (Number.isFinite(v) && v >= 0) {
                _csfvApplyPatch(ctx, { type: 'setVersion', version: v >>> 0 });
            }
        });
    }

    if (dom.langSel) {
        dom.langSel.addEventListener('change', () => {
            const val = dom.langSel.value;
            if (val === 'custom') {
                ctx.forceCustomLangInput = true;
                _csfvRenderHeaderAndToolbar(ctx);
                if (dom.langCustomInput) {
                    dom.langCustomInput.focus();
                    dom.langCustomInput.select();
                }
                return;
            }
            ctx.forceCustomLangInput = false;
            const parsed = _csfvParseLanguageIdInput(val);
            if (parsed !== null) {
                _csfvApplyPatch(ctx, { type: 'setLanguage', languageId: parsed });
            }
        });
    }

    if (dom.langCustomInput) {
        const commitCustomLang = () => {
            const parsed = _csfvParseLanguageIdInput(dom.langCustomInput.value);
            if (parsed === null) {
                dom.langCustomInput.classList.add('is-error');
                return;
            }
            dom.langCustomInput.classList.remove('is-error');
            ctx.forceCustomLangInput = !_CSFV_LANG_MAP.has(parsed);
            _csfvApplyPatch(ctx, { type: 'setLanguage', languageId: parsed });
        };
        dom.langCustomInput.addEventListener('change', commitCustomLang);
        dom.langCustomInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                commitCustomLang();
            }
        });
    }

    if (dom.conflictsPill) {
        dom.conflictsPill.addEventListener('click', (e) => {
            if (e.shiftKey) {
                _csfvOpenConflicts(ctx);
                return;
            }
            if (ctx.audit && ctx.audit.conflictRows === 0) {
                showNotification(t('csfv_conflicts_clean_toast'), 'success', 2200);
                return;
            }
            ctx.filterChip = ctx.filterChip === 'conflicts' ? 'all' : 'conflicts';
            ctx.page = 0;
            _csfvComputeFilteredIndices(ctx);
            _csfvRenderFilterStrip(ctx);
            _csfvRenderTableAndPager(ctx);
            _csfvRenderBulkBar(ctx);
        });
    }

    if (dom.warnPill) {
        dom.warnPill.addEventListener('click', () => {
            ctx.warningsExpanded = !ctx.warningsExpanded;
            _csfvRenderHeaderAndToolbar(ctx);
        });
    }

    // Toolbar actions
    if (dom.addBtn) {
        dom.addBtn.addEventListener('click', () => {
            _csfvFlushCoalesce(ctx);
            const newIdx = ctx.labels.length;
            _csfvApplyPatch(ctx, { type: 'addLabel' });
            _csfvJumpToIndex(ctx, newIdx, { clearFiltersIfHidden: true, focusDrawer: true });
        });
    }
    if (dom.saveBtn) dom.saveBtn.addEventListener('click', () => _csfvSaveDocument(ctx));
    if (dom.saveAsBtn) dom.saveAsBtn.addEventListener('click', () => _csfvSaveDocumentAs(ctx));
    if (dom.undoBtn) dom.undoBtn.addEventListener('click', () => _csfvApplyPatch(ctx, { type: 'undo' }));
    if (dom.redoBtn) dom.redoBtn.addEventListener('click', () => _csfvApplyPatch(ctx, { type: 'redo' }));
    if (dom.importBtn) dom.importBtn.addEventListener('click', () => _csfvOpenImport(ctx));
    if (dom.exportBtn) dom.exportBtn.addEventListener('click', () => _csfvOpenExport(ctx));
    if (dom.conflictsBtn) dom.conflictsBtn.addEventListener('click', () => _csfvOpenConflicts(ctx));
    if (dom.findReplaceBtn) dom.findReplaceBtn.addEventListener('click', () => _csfvOpenFindReplace(ctx));
    if (dom.diffBtn) dom.diffBtn.addEventListener('click', () => _csfvOpenDiff(ctx));

    // Search & filter strip
    const runFilter = () => {
        ctx.page = 0;
        _csfvComputeFilteredIndices(ctx);
        _csfvRenderFilterStrip(ctx);
        _csfvRenderTableAndPager(ctx);
        _csfvRenderBulkBar(ctx);
    };

    if (dom.searchInput) {
        dom.searchInput.addEventListener('input', () => {
            if (ctx.debounceTimer !== null) {
                clearTimeout(ctx.debounceTimer);
                ctx.debounceTimer = null;
            }
            const nextVal = dom.searchInput.value;
            if (dom.searchClearBtn) dom.searchClearBtn.hidden = !nextVal;
            ctx.debounceTimer = setTimeout(() => {
                ctx.debounceTimer = null;
                if (ctx.disposed) return;
                ctx.searchQuery = nextVal;
                runFilter();
            }, _CSFV_SEARCH_DEBOUNCE_MS);
        });
        dom.searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && dom.searchInput.value) {
                e.preventDefault();
                e.stopPropagation();
                if (ctx.debounceTimer !== null) {
                    clearTimeout(ctx.debounceTimer);
                    ctx.debounceTimer = null;
                }
                dom.searchInput.value = '';
                ctx.searchQuery = '';
                runFilter();
            }
        });
    }

    if (dom.searchClearBtn) {
        dom.searchClearBtn.addEventListener('click', () => {
            if (ctx.debounceTimer !== null) {
                clearTimeout(ctx.debounceTimer);
                ctx.debounceTimer = null;
            }
            if (dom.searchInput) {
                dom.searchInput.value = '';
                dom.searchInput.focus();
            }
            ctx.searchQuery = '';
            runFilter();
        });
    }

    if (dom.scopeSel) {
        dom.scopeSel.addEventListener('change', () => {
            const val = _CSFV_VALID_SEARCH_SCOPES.includes(dom.scopeSel.value) ? dom.scopeSel.value : 'all';
            ctx.searchScope = val;
            _csfvWritePref('csfSearchScope', val);
            runFilter();
        });
    }

    if (dom.caseBtn) {
        dom.caseBtn.addEventListener('click', () => {
            ctx.caseSensitive = !ctx.caseSensitive;
            _csfvWritePref('csfCaseSensitive', ctx.caseSensitive);
            runFilter();
        });
    }

    if (dom.regexBtn) {
        dom.regexBtn.addEventListener('click', () => {
            ctx.useRegex = !ctx.useRegex;
            _csfvWritePref('csfRegex', ctx.useRegex);
            runFilter();
        });
    }

    if (dom.categorySel) {
        dom.categorySel.addEventListener('change', () => {
            ctx.categoryFilter = dom.categorySel.value || '';
            runFilter();
        });
    }

    if (dom.sortSel) {
        dom.sortSel.addEventListener('change', () => {
            const val = _CSFV_VALID_SORT_MODES.includes(dom.sortSel.value) ? dom.sortSel.value : 'binary';
            ctx.sortMode = val;
            _csfvWritePref('csfSortMode', val);
            runFilter();
        });
    }

    if (dom.pageSizeSel) {
        dom.pageSizeSel.addEventListener('change', () => {
            const n = Number.parseInt(dom.pageSizeSel.value, 10);
            const val = _CSFV_VALID_PAGE_SIZES.includes(n) ? n : 100;
            ctx.pageSize = val;
            _csfvWritePref('csfPageSize', val);
            ctx.page = 0;
            _csfvRenderTableAndPager(ctx);
        });
    }

    if (dom.chipsRow) {
        dom.chipsRow.addEventListener('click', (e) => {
            const btn = e.target && e.target.closest ? e.target.closest('[data-csfv-chip]') : null;
            if (!btn) return;
            const id = btn.getAttribute('data-csfv-chip');
            if (!_CSFV_VALID_FILTER_CHIPS.includes(id)) return;
            ctx.filterChip = id;
            runFilter();
        });
    }

    // Bulk bar actions
    if (dom.bulkAllBtn) {
        dom.bulkAllBtn.addEventListener('click', () => {
            for (let i = 0; i < ctx.filteredIndices.length; i++) {
                ctx.checkedIndices.add(ctx.filteredIndices[i]);
            }
            _csfvRenderBulkBar(ctx);
            _csfvRenderTableAndPager(ctx);
        });
    }

    if (dom.bulkClearBtn) {
        dom.bulkClearBtn.addEventListener('click', () => {
            ctx.checkedIndices.clear();
            ctx.lastCheckedFpos = -1;
            _csfvRenderBulkBar(ctx);
            _csfvRenderTableAndPager(ctx);
        });
    }

    if (dom.bulkCopyBtn) {
        dom.bulkCopyBtn.addEventListener('click', async () => {
            const indices = Array.from(ctx.checkedIndices).sort((a, b) => a - b);
            if (indices.length === 0) return;
            const text = _csfvFormatLabelsAsText(ctx, 'txt', indices);
            if (await _csfvCopyToClipboard(text)) {
                showNotification(
                    t('csfv_copied_count_toast', { count: indices.length.toLocaleString(getCurrentLanguage() || 'en') }),
                    'success',
                    2500
                );
            }
        });
    }

    if (dom.bulkExportBtn) {
        dom.bulkExportBtn.addEventListener('click', () => {
            const indices = Array.from(ctx.checkedIndices).sort((a, b) => a - b);
            if (indices.length === 0) return;
            _csfvOpenExport(ctx, { selectedIndicesOverride: indices });
        });
    }

    if (dom.bulkRenameBtn) {
        dom.bulkRenameBtn.addEventListener('click', () => {
            const indices = Array.from(ctx.checkedIndices).sort((a, b) => a - b);
            if (indices.length === 0) return;
            _csfvOpenFindReplace(ctx, { selectedIndicesOverride: indices, initialTab: 'rename' });
        });
    }

    if (dom.bulkDeleteBtn) {
        dom.bulkDeleteBtn.addEventListener('click', async () => {
            const indices = Array.from(ctx.checkedIndices).sort((a, b) => a - b);
            if (indices.length === 0) return;
            const confirmed = await _csfvShowConfirmBulkDeleteDialog(indices.length);
            if (!confirmed || ctx.disposed) return;
            _csfvApplyPatch(ctx, { type: 'deleteIndices', indices });
            showNotification(
                t('csfv_deleted_count_toast', { count: indices.length.toLocaleString(getCurrentLanguage() || 'en') }),
                'info',
                2600
            );
        });
    }

    // Table select-all checkbox for current page
    if (dom.checkPage) {
        dom.checkPage.addEventListener('change', () => {
            const start = ctx.page * ctx.pageSize;
            const end = Math.min(ctx.filteredIndices.length, start + ctx.pageSize);
            for (let pos = start; pos < end; pos++) {
                const idx = ctx.filteredIndices[pos];
                if (dom.checkPage.checked) ctx.checkedIndices.add(idx);
                else ctx.checkedIndices.delete(idx);
            }
            _csfvRenderBulkBar(ctx);
            _csfvRenderTableAndPager(ctx);
        });
    }

    // Table row selection & checkboxes (NO wheel preventDefault -> natural .inspector-body scroll!)
    if (dom.tbody) {
        dom.tbody.addEventListener('click', (e) => {
            const chk = e.target && e.target.closest ? e.target.closest('input[data-csfv-row-check]') : null;
            if (chk) {
                const idx = Number.parseInt(chk.getAttribute('data-csfv-row-check'), 10);
                const fpos = Number.parseInt(chk.getAttribute('data-csfv-fpos'), 10);
                if (!Number.isInteger(idx)) return;
                const wantChecked = chk.checked;
                if (e.shiftKey && ctx.lastCheckedFpos >= 0 && Number.isInteger(fpos)) {
                    const lo = Math.min(ctx.lastCheckedFpos, fpos);
                    const hi = Math.max(ctx.lastCheckedFpos, fpos);
                    for (let p = lo; p <= hi; p++) {
                        const rIdx = ctx.filteredIndices[p];
                        if (rIdx !== undefined) {
                            if (wantChecked) ctx.checkedIndices.add(rIdx);
                            else ctx.checkedIndices.delete(rIdx);
                        }
                    }
                } else {
                    if (wantChecked) ctx.checkedIndices.add(idx);
                    else ctx.checkedIndices.delete(idx);
                }
                ctx.lastCheckedFpos = Number.isInteger(fpos) ? fpos : -1;
                _csfvRenderBulkBar(ctx);
                _csfvRenderTableAndPager(ctx);
                return;
            }

            const tr = e.target && e.target.closest ? e.target.closest('tr[data-csfv-idx]') : null;
            if (!tr) return;
            // Allow dragging to highlight cell text without losing selection unexpectedly
            const selObj = window.getSelection ? window.getSelection() : null;
            if (selObj && selObj.toString().length > 0 && e.target.closest('.csf-label-cell, .csf-val-cell')) {
                return;
            }
            const idx = Number.parseInt(tr.getAttribute('data-csfv-idx'), 10);
            if (!Number.isInteger(idx) || idx < 0 || idx >= ctx.labels.length) return;
            if (e.target.closest('td.csf-col-check')) {
                if (ctx.checkedIndices.has(idx)) ctx.checkedIndices.delete(idx);
                else ctx.checkedIndices.add(idx);
                _csfvRenderBulkBar(ctx);
                _csfvRenderTableAndPager(ctx);
                return;
            }
            _csfvFlushCoalesce(ctx);
            ctx.selectedIndex = idx;
            ctx.variantIndex = 0;
            _csfvRenderTableAndPager(ctx);
            _csfvRenderDrawer(ctx, { skipDrawerInputOverwrite: false });
        });

        dom.tbody.addEventListener('dblclick', (e) => {
            const tr = e.target && e.target.closest ? e.target.closest('tr[data-csfv-idx]') : null;
            if (!tr || e.target.closest('td.csf-col-check')) return;
            const idx = Number.parseInt(tr.getAttribute('data-csfv-idx'), 10);
            if (!Number.isInteger(idx) || idx < 0 || idx >= ctx.labels.length) return;
            ctx.selectedIndex = idx;
            ctx.variantIndex = 0;
            _csfvRenderTableAndPager(ctx);
            _csfvRenderDrawer(ctx, { skipDrawerInputOverwrite: false });
            if (dom.editValue && !dom.valueField.hidden) {
                dom.editValue.focus();
            } else if (dom.editLabel) {
                dom.editLabel.focus();
            }
        });
    }

    // Pagination
    if (dom.prevBtn) {
        dom.prevBtn.addEventListener('click', () => {
            if (ctx.page > 0) {
                ctx.page -= 1;
                _csfvRenderTableAndPager(ctx);
                if (dom.tableWrap) dom.tableWrap.scrollTop = 0;
            }
        });
    }
    if (dom.nextBtn) {
        dom.nextBtn.addEventListener('click', () => {
            const totalPages = Math.max(1, Math.ceil(ctx.filteredIndices.length / ctx.pageSize));
            if (ctx.page < totalPages - 1) {
                ctx.page += 1;
                _csfvRenderTableAndPager(ctx);
                if (dom.tableWrap) dom.tableWrap.scrollTop = 0;
            }
        });
    }

    // Inline Entry Editor Drawer events
    if (dom.entryDupBtn) {
        dom.entryDupBtn.addEventListener('click', () => {
            if (ctx.selectedIndex < 0) return;
            const targetIdx = ctx.selectedIndex + 1;
            _csfvApplyPatch(ctx, { type: 'duplicateLabel', index: ctx.selectedIndex });
            _csfvJumpToIndex(ctx, targetIdx, { clearFiltersIfHidden: true, focusDrawer: true });
        });
    }
    if (dom.entryDelBtn) {
        dom.entryDelBtn.addEventListener('click', () => {
            if (ctx.selectedIndex < 0) return;
            _csfvApplyPatch(ctx, { type: 'deleteLabel', index: ctx.selectedIndex });
        });
    }
    if (dom.drawerCloseBtn) {
        dom.drawerCloseBtn.addEventListener('click', () => {
            _csfvFlushCoalesce(ctx);
            ctx.selectedIndex = -1;
            ctx.variantIndex = 0;
            _csfvRenderTableAndPager(ctx);
            _csfvRenderDrawer(ctx, { skipDrawerInputOverwrite: false });
        });
    }

    if (dom.editLabel) {
        dom.editLabel.addEventListener('input', () => {
            if (ctx.selectedIndex < 0) return;
            _csfvApplyPatch(
                ctx,
                {
                    type: 'updateLabel',
                    index: ctx.selectedIndex,
                    name: dom.editLabel.value,
                    coalesceKey: `lbl:${ctx.selectedIndex}`
                },
                { skipDrawerInputOverwrite: true }
            );
        });
        dom.editLabel.addEventListener('blur', () => _csfvFlushCoalesce(ctx));
    }

    if (dom.editValue) {
        dom.editValue.addEventListener('input', () => {
            if (ctx.selectedIndex < 0) return;
            const lbl = ctx.labels[ctx.selectedIndex];
            const curSt = lbl && lbl.strings[ctx.variantIndex];
            const origLbl = ctx.originalLabels[ctx.selectedIndex];
            const origSt = origLbl && origLbl.strings && origLbl.strings[ctx.variantIndex];
            const preferCrLf = Boolean(
                (curSt && curSt.value && curSt.value.includes('\r\n')) ||
                (origSt && origSt.value && origSt.value.includes('\r\n')) ||
                ctx.docUsesCrLf
            );
            const nextVal = _csfvApplyLineEnding(dom.editValue.value, preferCrLf);
            _csfvApplyPatch(
                ctx,
                {
                    type: 'updateLabel',
                    index: ctx.selectedIndex,
                    variantIndex: ctx.variantIndex,
                    value: nextVal,
                    coalesceKey: `val:${ctx.selectedIndex}:${ctx.variantIndex}`
                },
                { skipDrawerInputOverwrite: true }
            );
        });
        dom.editValue.addEventListener('blur', () => _csfvFlushCoalesce(ctx));
    }

    if (dom.editSound) {
        dom.editSound.addEventListener('input', () => {
            if (ctx.selectedIndex < 0) return;
            _csfvApplyPatch(
                ctx,
                {
                    type: 'updateLabel',
                    index: ctx.selectedIndex,
                    variantIndex: ctx.variantIndex,
                    extra: dom.editSound.value,
                    coalesceKey: `snd:${ctx.selectedIndex}:${ctx.variantIndex}`
                },
                { skipDrawerInputOverwrite: true }
            );
        });
        dom.editSound.addEventListener('blur', () => _csfvFlushCoalesce(ctx));
    }

    if (dom.variantsBar) {
        dom.variantsBar.addEventListener('click', (e) => {
            const tabBtn = e.target && e.target.closest ? e.target.closest('[data-csfv-var-tab]') : null;
            if (tabBtn) {
                const vIdx = Number.parseInt(tabBtn.getAttribute('data-csfv-var-tab'), 10);
                if (Number.isInteger(vIdx)) {
                    _csfvFlushCoalesce(ctx);
                    ctx.variantIndex = vIdx;
                    _csfvRenderDrawer(ctx, { skipDrawerInputOverwrite: false });
                }
            }
        });
        dom.variantsBar.addEventListener('change', (e) => {
            const sel = e.target && e.target.closest ? e.target.closest('[data-csfv-var-select]') : null;
            if (!sel) return;
            const vIdx = Number.parseInt(sel.value, 10);
            if (Number.isInteger(vIdx)) {
                _csfvFlushCoalesce(ctx);
                ctx.variantIndex = vIdx;
                _csfvRenderDrawer(ctx, { skipDrawerInputOverwrite: false });
            }
        });
    }

    // Viewer-scoped keyboard shortcuts (when focus is inside viewer, outside text inputs)
    if (dom.root) {
        dom.root.addEventListener('keydown', (e) => {
            const ctrl = e.ctrlKey || e.metaKey;
            const key = String(e.key || '').toLowerCase();
            if (!ctx.isDocked && ctrl && !e.altKey && !e.shiftKey && key === 's') {
                e.preventDefault();
                e.stopPropagation();
                _csfvSaveDocument(ctx);
                return;
            }
            if (_csfvIsTextEditingTarget(e.target)) {
                return;
            }
            if (ctrl && !e.altKey && key === 'z') {
                e.preventDefault();
                e.stopPropagation();
                _csfvApplyPatch(ctx, { type: e.shiftKey ? 'redo' : 'undo' });
            } else if (ctrl && !e.altKey && !e.shiftKey && key === 'y') {
                e.preventDefault();
                e.stopPropagation();
                _csfvApplyPatch(ctx, { type: 'redo' });
            } else if (ctrl && !e.altKey && !e.shiftKey && key === 'd' && ctx.selectedIndex >= 0) {
                e.preventDefault();
                e.stopPropagation();
                const targetIdx = ctx.selectedIndex + 1;
                _csfvApplyPatch(ctx, { type: 'duplicateLabel', index: ctx.selectedIndex });
                _csfvJumpToIndex(ctx, targetIdx, { clearFiltersIfHidden: true, focusDrawer: true });
            } else if (!ctrl && !e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                if (ctx.filteredIndices.length === 0) return;
                e.preventDefault();
                const curPos = ctx.filteredIndices.indexOf(ctx.selectedIndex);
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                const nextPos = curPos < 0
                    ? (delta > 0 ? 0 : ctx.filteredIndices.length - 1)
                    : Math.max(0, Math.min(ctx.filteredIndices.length - 1, curPos + delta));
                _csfvJumpToIndex(ctx, ctx.filteredIndices[nextPos], { clearFiltersIfHidden: false, focusDrawer: false });
            }
        });
    }
}

/* ==========================================================================
   INSPECTOR MOUNTING & MULTI-INSTANCE LIFECYCLE
   ========================================================================== */

function _csfvCreateEmptyCtx(pane, entry, mountEl, target, isDocked, seq) {
    const prefs = _csfvReadPrefs();
    return {
        seq,
        isDocked,
        disposed: false,
        rebindInProgress: false,
        loaded: false,
        saving: false,
        modalOpen: false,
        pane,
        entry,
        mountEl,
        destLocation: cloneLocation(pane.location),
        fileName: String(entry.name || 'stringtable.csf'),
        target,
        targetKey: _csfvTargetKey(target),
        version: 3,
        languageId: 0,
        originalVersion: 3,
        originalLanguageId: 0,
        labels: [],
        originalLabels: [],
        warnings: [],
        warningsExpanded: false,
        docUsesCrLf: false,
        dirty: false,
        forceCustomLangInput: false,
        undoStack: [],
        redoStack: [],
        lastCoalesceKey: null,
        lastCoalesceAt: 0,
        searchQuery: '',
        searchScope: prefs.searchScope,
        caseSensitive: prefs.caseSensitive,
        useRegex: prefs.useRegex,
        regexError: null,
        categoryFilter: '',
        filterChip: 'all',
        sortMode: prefs.sortMode,
        pageSize: prefs.pageSize,
        page: 0,
        selectedIndex: -1,
        variantIndex: 0,
        checkedIndices: new Set(),
        lastCheckedFpos: -1,
        filteredIndices: [],
        audit: null,
        debounceTimer: null,
        dom: null,
        readyPromise: null,
        onExternalSync: null,
        onDirtyChange: null
    };
}

function _csfvMountDomForCtx(ctx, mountEl) {
    ctx.mountEl = mountEl;
    mountEl.innerHTML = _csfvBuildShellHtml(ctx);
    ctx.dom = _csfvQueryDom(mountEl);
    _csfvBindDomEvents(ctx);
    _csfvRenderAll(ctx, { skipDrawerInputOverwrite: false });
    refreshTooltips(mountEl);
}

function _csfvDetectCrLf(labels) {
    let crlf = 0;
    let lfOnly = 0;
    const limit = Math.min(labels.length, 400);
    for (let i = 0; i < limit; i++) {
        const strs = labels[i].strings;
        for (let j = 0; j < strs.length; j++) {
            const v = strs[j].value || '';
            if (v.includes('\r\n')) crlf += 1;
            else if (v.includes('\n')) lfOnly += 1;
        }
    }
    return crlf > 0 && crlf >= lfOnly;
}

function _csfvRenderInspector(pane, entry, mountEl, opts = {}) {
    if (!pane || !entry || !mountEl) return () => {};
    const target = _csfvBuildTarget(pane, entry);
    if (!target) return () => {};

    const isDocked = !(opts && opts.mode === 'pip') && !(opts && opts.docked === false) && !(opts && opts.standalone === true);
    const looseKey = _csfvTargetKeyLoose(pane.location, entry.name);

    // Check for in-place self-save rebind so Undo history & any open modal survive reloadPane
    if (isDocked && _csfvPendingRebind.has(looseKey)) {
        const existingCtx = _csfvPendingRebind.get(looseKey);
        _csfvPendingRebind.delete(looseKey);
        if (existingCtx && existingCtx.loaded) {
            if (_csfvDockedMountEl && _csfvDockedMountEl !== mountEl) {
                _csfvInstances.delete(_csfvDockedMountEl);
            }
            existingCtx.pane = pane;
            existingCtx.entry = entry;
            existingCtx.destLocation = cloneLocation(pane.location);
            existingCtx.fileName = String(entry.name || existingCtx.fileName);
            existingCtx.target = target;
            existingCtx.targetKey = _csfvTargetKey(target);
            existingCtx.disposed = false;
            existingCtx.rebindInProgress = false;
            _csfvInstances.set(mountEl, existingCtx);
            _csfvDockedMountEl = mountEl;
            _csfvMountDomForCtx(existingCtx, mountEl);
            return () => cleanupCsfInspector(mountEl);
        }
    }

    // Dispose any prior instance attached to this mountEl (and prior docked if docked)
    if (_csfvInstances.has(mountEl)) {
        cleanupCsfInspector(mountEl);
    }
    if (isDocked && _csfvDockedMountEl && _csfvDockedMountEl !== mountEl) {
        cleanupCsfInspector(_csfvDockedMountEl);
    }

    const seq = ++_csfvSeqCounter;
    const ctx = _csfvCreateEmptyCtx(pane, entry, mountEl, target, isDocked, seq);
    ctx.onDirtyChange = (opts && typeof opts.onDirtyChange === 'function') ? opts.onDirtyChange : null;
    if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
        try {
            opts.onRegisterDirtyCheck(() => Boolean(ctx && !ctx.disposed && ctx.loaded && ctx.dirty));
        } catch (_) {}
    }
    _csfvInstances.set(mountEl, ctx);
    if (isDocked) {
        _csfvDockedMountEl = mountEl;
    }

    const isStale = () => ctx.disposed || _csfvInstances.get(mountEl) !== ctx || !document.contains(mountEl);
    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('csf_loading'))}</div>`;

    ctx.readyPromise = (async () => {
        let info;
        try {
            info = await api.parseCsf({ target });
        } catch (err) {
            if (isStale()) return null;
            const detail = err && err.message ? err.message : t('csf_parse_error');
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(detail)}</div>`;
            return null;
        }
        if (isStale()) return null;

        const rawLabels = Array.isArray(info && info.labels) ? info.labels : [];
        const labels = rawLabels.map(_csfvNormalizeLabel);
        const version = info && info.version != null ? (Number(info.version) >>> 0) : 3;
        const languageId = info && info.languageId != null ? (Number(info.languageId) >>> 0) : 0;

        ctx.version = version;
        ctx.languageId = languageId;
        ctx.originalVersion = version;
        ctx.originalLanguageId = languageId;
        ctx.labels = labels;
        ctx.originalLabels = _csfvCloneLabels(labels);
        ctx.warnings = Array.isArray(info && info.warnings) ? info.warnings.map(String) : [];
        ctx.warningsExpanded = false;
        ctx.docUsesCrLf = _csfvDetectCrLf(labels);
        _csfvSetDirty(ctx, false);
        ctx.loaded = true;
        ctx.selectedIndex = labels.length > 0 ? 0 : -1;
        ctx.variantIndex = 0;

        _csfvRefreshModel(ctx);
        _csfvMountDomForCtx(ctx, mountEl);
        return ctx;
    })();

    return () => cleanupCsfInspector(mountEl);
}

export function cleanupCsfInspector(mountEl = null) {
    const targetEl = mountEl || _csfvDockedMountEl;
    if (!targetEl) return;
    const ctx = _csfvInstances.get(targetEl);
    if (ctx) {
        if (ctx.debounceTimer !== null) {
            clearTimeout(ctx.debounceTimer);
            ctx.debounceTimer = null;
        }
        if (!ctx.rebindInProgress) {
            ctx.disposed = true;
        }
        _csfvInstances.delete(targetEl);
    }
    if (_csfvDockedMountEl === targetEl) {
        _csfvDockedMountEl = null;
    }
}

export function isActiveCsfViewer(mountEl = null) {
    if (!mountEl) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) return false;
    }
    const el = mountEl || _csfvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _csfvInstances.get(el);
    return Boolean(ctx && !ctx.disposed && ctx.loaded);
}

export async function saveActiveCsfViewer(mountEl = null) {
    const el = mountEl || _csfvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const ctx = _csfvInstances.get(el);
    if (!ctx || ctx.disposed || !ctx.loaded) return false;
    if (!ctx.dirty) return true;
    return await _csfvSaveDocument(ctx);
}

export function hasUnsavedCsfChanges(mountEl = null) {
    const el = mountEl || _csfvDockedMountEl;
    if (!el) return false;
    const ctx = _csfvInstances.get(el);
    return Boolean(ctx && !ctx.disposed && ctx.loaded && ctx.dirty);
}

/* ==========================================================================
   CONTEXT MENU HELPERS
   ========================================================================== */

function _csfvOpenInspectorForEntry(pane) {
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        toggleInspectorDrawer(true);
        return true;
    }
    renderInspectorSlot(pane);
    return true;
}

async function _csfvEnsureDockedCtxForEntry(pane, entry) {
    const target = _csfvBuildTarget(pane, entry);
    if (!target) return null;
    const key = _csfvTargetKey(target);

    if (_csfvDockedMountEl && document.contains(_csfvDockedMountEl)) {
        const existing = _csfvInstances.get(_csfvDockedMountEl);
        if (existing && !existing.disposed && existing.targetKey === key) {
            if (!existing.loaded && existing.readyPromise) {
                await existing.readyPromise;
            }
            if (existing.loaded && !existing.disposed) return existing;
        }
    }

    _csfvOpenInspectorForEntry(pane);
    if (_csfvDockedMountEl) {
        const mounted = _csfvInstances.get(_csfvDockedMountEl);
        if (mounted && !mounted.disposed && mounted.targetKey === key) {
            if (!mounted.loaded && mounted.readyPromise) {
                await mounted.readyPromise;
            }
            if (mounted.loaded && !mounted.disposed) return mounted;
        }
    }
    return null;
}

/* ==========================================================================
   PLUGGABLE VIEWER REGISTRY REGISTRATION ('csf', priority 16)
   ========================================================================== */

export function registerCsfViewer() {
    registerViewer({
        id: 'csf',
        priority: 16,
        labelKey: 'viewer_label_csf',
        inspectAsSelectable: true,
        canHandle(entry, pane) {
            return _csfvIsCsfEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _csfvRenderInspector(pane, entry, mountEl, opts);
        },
        cleanup() {
            cleanupCsfInspector();
        },
        getRowIconKey() {
            return 'csf';
        },
        onDoubleClick(pane) {
            return _csfvOpenInspectorForEntry(pane);
        },
        getContextMenuItems(pane, selectedEntries) {
            if (!pane || !pane.location || isBagLocation(pane.location)) return [];
            if (!Array.isArray(selectedEntries) || selectedEntries.length !== 1) return [];
            const ent = selectedEntries[0];
            if (!_csfvIsCsfEntry(ent, pane)) return [];
            return [{
                label: t('csfv_ctx_menu'),
                icon: 'csf',
                children: [
                    {
                        label: t('mv_ctx_preview_inspector'),
                        icon: 'eye',
                        onClick: () => _csfvOpenInspectorForEntry(pane)
                    },
                    { type: 'separator' },
                    {
                        label: t('csfv_ctx_import'),
                        icon: 'plus',
                        onClick: async () => {
                            const ctx = await _csfvEnsureDockedCtxForEntry(pane, ent);
                            if (ctx) await _csfvOpenImport(ctx);
                        }
                    },
                    {
                        label: t('csfv_ctx_export'),
                        icon: 'download',
                        onClick: async () => {
                            const ctx = await _csfvEnsureDockedCtxForEntry(pane, ent);
                            if (ctx) await _csfvOpenExport(ctx);
                        }
                    },
                    { type: 'separator' },
                    {
                        label: t('csfv_ctx_conflicts'),
                        icon: 'warning',
                        onClick: async () => {
                            const ctx = await _csfvEnsureDockedCtxForEntry(pane, ent);
                            if (ctx) await _csfvOpenConflicts(ctx);
                        }
                    },
                    {
                        label: t('csfv_ctx_diff'),
                        icon: 'split',
                        onClick: async () => {
                            const ctx = await _csfvEnsureDockedCtxForEntry(pane, ent);
                            if (ctx) await _csfvOpenDiff(ctx);
                        }
                    }
                ]
            }];
        }
    });
}
