/**
 * Advanced MIX Editor — Shared Modal Dialog Primitives & Destination Picker
 */

import { ICONS } from '../core/constants.js';
import { api } from '../core/native_bridge.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    locationsEqual,
    normalizePathKey,
    resolveProfileForLocation,
    savePersistedState,
    getRememberedDestLocation,
    rememberDestLocation
} from '../core/state.js';
import { escapeHtml, refreshTooltips, showNotification } from '../core/ui.js';
import { t } from '../i18n/index.js';
import { getActionTooltip, getPalettePillTooltip } from '../core/hotkeys.js';

export const _DLG_ILLEGAL_CHARS_RE = /[<>:"/\\|?*\x00-\x1F]/;
export const _DLG_RESERVED_NAMES_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function _dlgValidateFileName(name, { allowEmpty = false, isMixEntry = false } = {}) {
    const trimmed = String(name || '').trim();
    if (!trimmed) {
        return allowEmpty ? null : t('dlg_err_name_empty');
    }
    if (trimmed === '.' || trimmed === '..') {
        return t('dlg_err_name_dots');
    }
    if (_DLG_ILLEGAL_CHARS_RE.test(trimmed)) {
        return t('dlg_err_name_illegal_chars');
    }
    if (!isMixEntry && (trimmed.endsWith('.') || trimmed.endsWith(' '))) {
        return t('dlg_err_name_trailing');
    }
    if (!isMixEntry && _DLG_RESERVED_NAMES_RE.test(trimmed)) {
        return t('dlg_err_name_reserved');
    }
    return null;
}

export function _dlgSplitStemExt(filename) {
    const s = String(filename || '');
    const dot = s.lastIndexOf('.');
    if (dot <= 0) return { stem: s, ext: '' };
    return { stem: s.slice(0, dot), ext: s.slice(dot) };
}

export function _dlgApplySuffix(filename, suffix) {
    const { stem, ext } = _dlgSplitStemExt(filename);
    return `${stem}${suffix}${ext}`;
}

export function _dlgMountDialog({ title, titleI18nKey = '', headerClass = '', dialogClass = '', bodyHtml = '', footerHtml = '' }) {
    const host = document.getElementById('dialogsHost') || document.body;
    const dialog = document.createElement('dialog');
    dialog.className = `dialog-dark ${dialogClass}`.trim();
    const titleAttr = titleI18nKey ? ` data-i18n="${escapeHtml(titleI18nKey)}"` : '';

    dialog.innerHTML = `
        <div class="dialog-header ${headerClass}">
            <h3${titleAttr}>${escapeHtml(title)}</h3>
            <button type="button" class="dialog-close" data-dlg-close aria-label="${escapeHtml(t('dlg_btn_close'))}" data-i18n-aria-label="dlg_btn_close">&times;</button>
        </div>
        <div class="dialog-body">${bodyHtml}</div>
        <div class="dialog-footer">${footerHtml}</div>
    `;

    host.appendChild(dialog);
    refreshTooltips(dialog);
    return dialog;
}

export function _dlgRunModal(dialog, cancelValue, setupFn, opts = {}) {
    return new Promise((resolve) => {
        let settled = false;
        const beforeCancel = opts && typeof opts.beforeCancel === 'function' ? opts.beforeCancel : null;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            try {
                if (dialog.open) dialog.close();
            } catch (_) {}
            if (dialog.parentNode) {
                dialog.parentNode.removeChild(dialog);
            }
            resolve(value);
        };

        const handleCancel = () => {
            if (beforeCancel) {
                beforeCancel(finish);
            } else {
                finish(cancelValue);
            }
        };

        const closeBtn = dialog.querySelector('[data-dlg-close]');
        if (closeBtn) {
            closeBtn.addEventListener('click', handleCancel);
        }

        dialog.addEventListener('cancel', (e) => {
            e.preventDefault();
            if (dialog.dataset.hkRecording === '1') return;
            if (_dlgClosePalettePopovers(dialog, true)) return;
            handleCancel();
        });

        setupFn(finish);
        dialog.showModal();
    });
}

/* ==========================================================================
   SHARED DESTINATION PICKER HELPER (DISK FOLDER OR MIX ARCHIVE)
   ========================================================================== */

export function _dlgDescribeLocation(loc) {
    if (!loc) return t('dlg_dest_none');
    if (loc.kind === 'bag') {
        return `BAG: ${loc.bagName || loc.idxName || 'audio.bag'}`;
    }
    if (loc.kind === 'mix') {
        const rootName = String(loc.rootPath || '').split(/[\\/]/).pop() || loc.rootPath;
        const chain = Array.isArray(loc.nestedChain) && loc.nestedChain.length > 0
            ? ' › ' + loc.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
            : '';
        return `MIX: ${rootName}${chain}`;
    }
    return loc.path || '';
}

export function _dlgDestFullTooltip(loc) {
    if (!loc) return '';
    if (loc.kind === 'bag') {
        const parentTip = _dlgDestFullTooltip(loc.parent);
        return parentTip ? `${parentTip} › ${loc.bagName || ''}` : (loc.bagName || '');
    }
    if (loc.kind === 'mix') {
        const chain = Array.isArray(loc.nestedChain) && loc.nestedChain.length > 0
            ? ' › ' + loc.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
            : '';
        return `${loc.rootPath || ''}${chain}`;
    }
    return loc.path || '';
}

export function _dlgDefaultBrowseDir(loc) {
    if (!loc) return state.lastDir || null;
    if (loc.kind === 'bag') return _dlgDefaultBrowseDir(loc.parent);
    if (loc.kind === 'dir' && loc.path) return loc.path;
    if (loc.kind === 'mix' && loc.rootPath) {
        const idx = Math.max(loc.rootPath.lastIndexOf('\\'), loc.rootPath.lastIndexOf('/'));
        return idx > 0 ? loc.rootPath.slice(0, idx) : state.lastDir || null;
    }
    return state.lastDir || null;
}

function _dlgResolveInitialDest(defaultDestLocation, partnerLocation) {
    if (isBagLocation(defaultDestLocation)) {
        return { mode: 'current', loc: cloneLocation(defaultDestLocation), remembered: null };
    }
    const remembered = getRememberedDestLocation(null);
    if (remembered) {
        if (defaultDestLocation && locationsEqual(remembered, defaultDestLocation)) {
            return { mode: 'current', loc: cloneLocation(defaultDestLocation), remembered: null };
        }
        if (partnerLocation && locationsEqual(remembered, partnerLocation)) {
            return { mode: 'partner', loc: cloneLocation(partnerLocation), remembered: null };
        }
        return { mode: 'remembered', loc: cloneLocation(remembered), remembered };
    }
    return { mode: 'current', loc: cloneLocation(defaultDestLocation), remembered: null };
}

export function _dlgRenderDestPickerHtml(idPrefix, defaultDestLocation, partnerLocation) {
    const init = _dlgResolveInitialDest(defaultDestLocation, partnerLocation);
    const curLabel = defaultDestLocation
        ? (isBagLocation(defaultDestLocation)
            ? t('dlg_dest_current_bag', { desc: _dlgDescribeLocation(defaultDestLocation) })
            : (isMixLocation(defaultDestLocation)
                ? t('dlg_dest_current_mix', { desc: _dlgDescribeLocation(defaultDestLocation) })
                : t('dlg_dest_current_folder_desc', { desc: _dlgDescribeLocation(defaultDestLocation) })))
        : t('dlg_dest_current_folder');

    const rememberedOpt = init.remembered
        ? `<option value="remembered" selected>${escapeHtml(t('dlg_dest_last_used', { desc: _dlgDescribeLocation(init.remembered) }))}</option>`
        : '';

    const partnerOpt = partnerLocation
        ? `<option value="partner"${init.mode === 'partner' ? ' selected' : ''}>${escapeHtml(t('dlg_dest_partner_pane', { desc: _dlgDescribeLocation(partnerLocation) }))}</option>`
        : '';

    const previewLoc = init.loc || defaultDestLocation;

    return `
        <div class="form-row">
            <label class="form-label" for="${idPrefix}DestMode">${escapeHtml(t('dlg_dest_label'))}</label>
            <div class="form-control">
                <select id="${idPrefix}DestMode" class="select-dark">
                    ${rememberedOpt}
                    <option value="current"${init.mode === 'current' ? ' selected' : ''}>${escapeHtml(curLabel)}</option>
                    ${partnerOpt}
                    <option value="pickDir">${escapeHtml(t('dlg_dest_pick_dir'))}</option>
                    <option value="pickMix">${escapeHtml(t('dlg_dest_pick_mix'))}</option>
                </select>
            </div>
        </div>
        <div class="form-field-stack">
            <div class="dialog-path-pill" id="${idPrefix}DestPreview" data-tooltip="${escapeHtml(_dlgDestFullTooltip(previewLoc))}">
                ${escapeHtml(_dlgDestFullTooltip(previewLoc) || t('dlg_dest_placeholder'))}
            </div>
        </div>
    `;
}

export function _dlgBindDestPicker(dialog, idPrefix, defaultDestLocation, partnerLocation, onDestChanged) {
    const modeSel = dialog.querySelector(`#${idPrefix}DestMode`);
    const previewEl = dialog.querySelector(`#${idPrefix}DestPreview`);
    const init = _dlgResolveInitialDest(defaultDestLocation, partnerLocation);
    let chosenLoc = cloneLocation(init.loc || defaultDestLocation);
    let lastValidMode = init.mode;

    const updatePreview = () => {
        const full = _dlgDestFullTooltip(chosenLoc);
        previewEl.textContent = full || t('dlg_dest_unselected');
        previewEl.setAttribute('data-tooltip', full);
        if (typeof onDestChanged === 'function') onDestChanged(chosenLoc);
    };

    modeSel.addEventListener('change', async () => {
        const val = modeSel.value;
        if (val === 'remembered' && init.remembered) {
            chosenLoc = cloneLocation(init.remembered);
            lastValidMode = 'remembered';
            rememberDestLocation(chosenLoc);
            updatePreview();
            return;
        }
        if (val === 'current') {
            chosenLoc = cloneLocation(defaultDestLocation);
            lastValidMode = 'current';
            rememberDestLocation(chosenLoc);
            updatePreview();
            return;
        }
        if (val === 'partner' && partnerLocation) {
            chosenLoc = cloneLocation(partnerLocation);
            lastValidMode = 'partner';
            rememberDestLocation(chosenLoc);
            updatePreview();
            return;
        }
        if (val === 'pickDir') {
            try {
                const picked = await api.pick_folder({ defaultDir: _dlgDefaultBrowseDir(chosenLoc || defaultDestLocation) });
                if (picked) {
                    chosenLoc = { kind: 'dir', path: picked };
                    lastValidMode = 'pickDir';
                    rememberDestLocation(chosenLoc);
                    updatePreview();
                    return;
                }
            } catch (_) {}
            modeSel.value = lastValidMode;
            return;
        }
        if (val === 'pickMix') {
            try {
                const picked = await api.pick_mix_files({
                    defaultDir: _dlgDefaultBrowseDir(chosenLoc || defaultDestLocation),
                    multiple: false
                });
                const mixPath = Array.isArray(picked) ? picked[0] : picked;
                if (mixPath) {
                    chosenLoc = { kind: 'mix', rootPath: mixPath, nestedChain: [] };
                    lastValidMode = 'pickMix';
                    rememberDestLocation(chosenLoc);
                    updatePreview();
                    return;
                }
            } catch (_) {}
            modeSel.value = lastValidMode;
        }
    });

    updatePreview();
    return () => {
        if (chosenLoc && !isBagLocation(chosenLoc)) {
            rememberDestLocation(chosenLoc);
        }
        return chosenLoc;
    };
}

export function _dlgBuildMiniStripHtml(colors) {
    if (!Array.isArray(colors) || colors.length === 0) return '';
    return `<span class="palette-strip-mini">${colors.slice(0, 32).map((rgb) => {
        const r = Number(rgb[0]) || 0;
        const g = Number(rgb[1]) || 0;
        const b = Number(rgb[2]) || 0;
        return `<span style="background:rgb(${r},${g},${b});"></span>`;
    }).join('')}</span>`;
}

/* ==========================================================================
   SHARED MODAL FLOATING PALETTE PICKER & POPOVER (TOP-LAYER SAFE FOR <dialog>)
   ========================================================================== */

const _DLG_CONTEXT_ORIGIN_KINDS = new Set([
    'currentMix', 'parentMix', 'currentDir', 'siblingMix', 'partner', 'external'
]);

const _DLG_BUILTIN_GAME_GROUPS = [
    { tag: 'TD', labelKey: 'mv_pal_group_td' },
    { tag: 'RA1', labelKey: 'mv_pal_group_ra1' },
    { tag: 'TS', labelKey: 'mv_pal_group_ts' },
    { tag: 'RA2', labelKey: 'mv_pal_group_ra2' },
    { tag: 'YR', labelKey: 'mv_pal_group_yr' }
];

const _DLG_BUILTIN_GAME_RANK_TABLES = {
    TD: ['TD', 'RA1', 'TS', 'RA2', 'YR'],
    RA1: ['RA1', 'TD', 'TS', 'RA2', 'YR'],
    TS: ['TS', 'RA2', 'YR', 'RA1', 'TD'],
    RA2: ['RA2', 'YR', 'TS', 'RA1', 'TD'],
    YR: ['YR', 'RA2', 'TS', 'RA1', 'TD']
};

export function _dlgIsBuiltinPaletteTarget(target) {
    return !!(target && typeof target === 'object' && target.kind === 'builtinPalette');
}

export function _dlgIsBuiltinPalette(pal) {
    if (!pal || typeof pal !== 'object') return false;
    return pal.originKind === 'builtin' || _dlgIsBuiltinPaletteTarget(pal.target);
}

export function _dlgNormalizeGameTag(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return null;
    if (s === 'td' || s === 'tiberian_dawn' || s === 'cnc' || s === 'cnc95') return 'TD';
    if (s === 'ra1' || s === 'ra' || s === 'red_alert' || s === 'redalert') return 'RA1';
    if (s === 'ts' || s === 'fs' || s === 'tiberian_sun' || s === 'firestorm') return 'TS';
    if (s === 'ra2' || s === 'red_alert_2' || s === 'redalert2') return 'RA2';
    if (s === 'yr' || s === 'yuri' || s === 'yuris_revenge' || s === 'ra2yr') return 'YR';
    return null;
}

export function _dlgBuiltinGameTag(palOrTarget) {
    if (!palOrTarget || typeof palOrTarget !== 'object') return null;
    const direct = _dlgNormalizeGameTag(palOrTarget.gameTag);
    if (direct) return direct;
    const target = palOrTarget.kind ? palOrTarget : palOrTarget.target;
    if (_dlgIsBuiltinPaletteTarget(target)) {
        const idStr = String(target.id || '').trim().replace(/\\/g, '/');
        const slash = idStr.indexOf('/');
        if (slash > 0) {
            return _dlgNormalizeGameTag(idStr.slice(0, slash));
        }
    }
    return null;
}

export function _dlgBuiltinGroupLabel(pal) {
    const tag = _dlgBuiltinGameTag(pal);
    if (!tag) return '';
    const grp = _DLG_BUILTIN_GAME_GROUPS.find((g) => g.tag === tag);
    return grp ? t(grp.labelKey) : '';
}

export function _dlgBuiltinGameMatchRank(pal, preferredGameTag = null) {
    const palTag = _dlgBuiltinGameTag(pal);
    const pref = _dlgNormalizeGameTag(preferredGameTag);
    const order = (pref && _DLG_BUILTIN_GAME_RANK_TABLES[pref]) || _DLG_BUILTIN_GAME_RANK_TABLES.RA2;
    const idx = palTag ? order.indexOf(palTag) : -1;
    return idx >= 0 ? idx : order.length;
}

export function _dlgFormatBuiltinBadgeText(pal) {
    const tag = _dlgBuiltinGameTag(pal);
    return tag ? t('mv_pal_badge_orig_tag', { tag }) : t('mv_pal_badge_orig');
}

export function _dlgRenderPaletteOriginBadgeHtml(pal, originLabelText = '') {
    if (!pal) return '';
    const isOrigTarget = _dlgIsBuiltinPalette(pal);
    if (pal.originKind === 'builtin') {
        const badgeText = _dlgFormatBuiltinBadgeText(pal);
        return `<div class="palette-origin-badge is-builtin"><span class="palette-orig-badge">${escapeHtml(badgeText)}</span></div>`;
    }
    const labelStr = String(originLabelText || '').trim();
    if (isOrigTarget) {
        const badgeText = _dlgFormatBuiltinBadgeText(pal);
        const prefix = labelStr ? `${escapeHtml(labelStr)} ` : '';
        return `<div class="palette-origin-badge is-builtin">${prefix}<span class="palette-orig-badge">${escapeHtml(badgeText)}</span></div>`;
    }
    return labelStr ? `<div class="palette-origin-badge">${escapeHtml(labelStr)}</div>` : '';
}

function _dlgBuildBuiltinGroupHtml(items, orderedRows, renderRowHtml) {
    const buckets = new Map();
    for (let i = 0; i < _DLG_BUILTIN_GAME_GROUPS.length; i++) {
        buckets.set(_DLG_BUILTIN_GAME_GROUPS[i].tag, []);
    }
    const overflow = [];
    for (let i = 0; i < items.length; i++) {
        const p = items[i];
        const tag = _dlgBuiltinGameTag(p);
        if (tag && buckets.has(tag)) {
            buckets.get(tag).push(p);
        } else {
            overflow.push(p);
        }
    }
    const parts = [];
    for (let i = 0; i < _DLG_BUILTIN_GAME_GROUPS.length; i++) {
        const grp = _DLG_BUILTIN_GAME_GROUPS[i];
        const grpItems = buckets.get(grp.tag);
        if (!grpItems || grpItems.length === 0) continue;
        parts.push(
            `<div class="palette-group-header" data-pal-group="${grp.tag}">`
            + `<span class="palette-group-title"><span class="palette-group-tag">${grp.tag}</span>`
            + `<span>${escapeHtml(t(grp.labelKey))}</span></span>`
            + `<span class="palette-group-count">${grpItems.length}</span>`
            + '</div>'
        );
        for (let j = 0; j < grpItems.length; j++) {
            const visualIdx = orderedRows.length;
            orderedRows.push(grpItems[j]);
            parts.push(renderRowHtml(grpItems[j], visualIdx));
        }
    }
    for (let i = 0; i < overflow.length; i++) {
        const visualIdx = orderedRows.length;
        orderedRows.push(overflow[i]);
        parts.push(renderRowHtml(overflow[i], visualIdx));
    }
    return parts.join('');
}

export function _dlgRenderGroupedPaletteRows(rows, scopeTab, renderRowHtml) {
    const list = Array.isArray(rows) ? rows : [];
    const orderedRows = [];
    if (list.length === 0) {
        return { html: '', orderedRows };
    }
    if (scopeTab === 'builtin') {
        const html = _dlgBuildBuiltinGroupHtml(list, orderedRows, renderRowHtml);
        return { html, orderedRows };
    }
    if (scopeTab === 'all') {
        const regular = [];
        const builtins = [];
        for (let i = 0; i < list.length; i++) {
            const p = list[i];
            if (p && p.originKind === 'builtin') builtins.push(p);
            else regular.push(p);
        }
        const parts = [];
        for (let i = 0; i < regular.length; i++) {
            const visualIdx = orderedRows.length;
            orderedRows.push(regular[i]);
            parts.push(renderRowHtml(regular[i], visualIdx));
        }
        if (builtins.length > 0) {
            if (regular.length > 0) {
                parts.push(
                    '<div class="palette-section-divider">'
                    + `<span>${escapeHtml(t('mv_pal_sec_original'))}</span>`
                    + `<span class="palette-group-count">${builtins.length}</span>`
                    + '</div>'
                );
            }
            parts.push(_dlgBuildBuiltinGroupHtml(builtins, orderedRows, renderRowHtml));
        }
        return { html: parts.join(''), orderedRows };
    }
    const parts = [];
    for (let i = 0; i < list.length; i++) {
        const visualIdx = orderedRows.length;
        orderedRows.push(list[i]);
        parts.push(renderRowHtml(list[i], visualIdx));
    }
    return { html: parts.join(''), orderedRows };
}

export function _dlgPaletteTargetKey(target) {
    if (!target || typeof target !== 'object') return '';
    if (target.kind === 'builtinPalette') {
        return `builtin:${String(target.id || '').trim().replace(/\\/g, '/').toLowerCase()}`;
    }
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

export function _dlgPaletteEntryKey(pal) {
    if (!pal) return '';
    if (pal.target) return _dlgPaletteTargetKey(pal.target);
    if (pal.id !== undefined && pal.id !== null) return String(pal.id);
    return String(pal.name || '');
}

function _dlgBuildGrayscaleStripSpans(count = 16) {
    const out = [];
    for (let i = 0; i < count; i++) {
        const v = Math.round((i / Math.max(1, count - 1)) * 255);
        out.push(`<span style="background:rgb(${v},${v},${v});"></span>`);
    }
    return out.join('');
}

function _dlgBuildStripSpansHtml(colors, count = 16) {
    if (!Array.isArray(colors) || colors.length === 0) {
        return _dlgBuildGrayscaleStripSpans(count);
    }
    const n = colors.length;
    const out = [];
    const total = n <= 32 ? n : count;
    for (let i = 0; i < total; i++) {
        const srcIdx = n <= 32 ? i : Math.min(n - 1, Math.round((i / Math.max(1, total - 1)) * (n - 1)));
        const c = colors[srcIdx];
        const r = Array.isArray(c) ? (Number(c[0]) || 0) : 0;
        const g = Array.isArray(c) ? (Number(c[1]) || 0) : 0;
        const b = Array.isArray(c) ? (Number(c[2]) || 0) : 0;
        out.push(`<span style="background:rgb(${r},${g},${b});"></span>`);
    }
    return out.join('');
}

function _dlgFormatPaletteOrigin(pal) {
    if (!pal) return '';
    const kind = pal.originKind || '';
    const rawLabel = String(pal.originLabel || '').trim();
    if (kind === 'favorite') return t('mv_origin_favorite');
    if (kind === 'currentMix') return rawLabel && rawLabel !== 'current MIX' ? rawLabel : t('mv_origin_current_mix');
    if (kind === 'parentMix') return rawLabel && rawLabel !== 'parent MIX' ? rawLabel : t('mv_origin_parent_mix');
    if (kind === 'currentDir') return t('mv_origin_current_dir');
    if (kind === 'siblingMix') return rawLabel || t('mv_origin_sibling_mix');
    if (kind === 'partner') return rawLabel || t('mv_origin_partner');
    if (kind === 'external') return t('mv_origin_external');
    if (kind === 'profile') return rawLabel || t('mv_origin_profile');
    if (kind === 'builtin') return _dlgFormatBuiltinBadgeText(pal) || rawLabel || t('mv_origin_builtin');
    return rawLabel;
}

function _dlgMatchesPaletteFilter(pal, queryText) {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return true;
    const name = String(pal.name || pal.label || pal.alias || '').toLowerCase();
    const origin = String(_dlgFormatPaletteOrigin(pal) || pal.originLabel || '').toLowerCase();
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
            if (new RegExp(`^${escaped}$`, 'i').test(name)) return true;
        } catch (_) {}
    }
    return name.includes(q)
        || origin.includes(q)
        || tip.includes(q)
        || (!!gameTag && gameTag.includes(q))
        || (!!groupLabel && groupLabel.includes(q))
        || (!!origBadge && origBadge.includes(q));
}

function _dlgToggleFavoritePalette(pal) {
    if (!pal || !pal.target) return false;
    if (!Array.isArray(state.favoritePalettes)) state.favoritePalettes = [];
    const key = _dlgPaletteTargetKey(pal.target);
    const idx = state.favoritePalettes.findIndex((f) => _dlgPaletteTargetKey(f.target) === key);
    if (idx >= 0) {
        state.favoritePalettes.splice(idx, 1);
        savePersistedState(true);
        return false;
    }
    const isBuiltin = _dlgIsBuiltinPaletteTarget(pal.target);
    state.favoritePalettes.push({
        id: `fav_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        alias: pal.name || 'palette.pal',
        target: pal.target,
        profileId: isBuiltin ? null : (pal.profileId || null),
        gameTag: pal.gameTag || (isBuiltin ? _dlgBuiltinGameTag(pal) : null) || null
    });
    savePersistedState(true);
    return true;
}

export function _dlgClosePalettePopovers(dialog, revertHover = true) {
    if (!dialog) return false;
    const pop = dialog.querySelector('[data-dlg-pal-popover]');
    if (!pop || !pop.classList.contains('active')) return false;
    const closer = pop._dlgCloseFn;
    if (typeof closer === 'function') {
        closer(revertHover);
    } else {
        pop.classList.remove('active');
    }
    return true;
}

export function _dlgRenderPalettePickerHtml({
    id = '',
    dataAttr = '',
    showCycle = false,
    showBrowse = false,
    browseWithLabel = false,
    pillStyle = '',
    barStyle = '',
    btnClass = 'media-btn media-btn-icon',
    tooltip = '',
    initialName = ''
} = {}) {
    const idAttr = id ? ` id="${escapeHtml(id)}"` : '';
    const extraAttr = dataAttr ? ` ${dataAttr}` : '';
    const tipAttr = tooltip ? ` data-tooltip="${escapeHtml(tooltip)}"` : '';
    const pStyleAttr = pillStyle ? ` style="${escapeHtml(pillStyle)}"` : '';
    const bStyleAttr = barStyle ? ` style="${escapeHtml(barStyle)}"` : '';
    const prevHtml = showCycle
        ? `<button type="button" class="${btnClass}" data-dlg-pal-prev data-hk-tip-action="palette-prev" data-hk-tip-key="mv_btn_pal_prev_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_prev_tip', 'palette-prev'))}">◀</button>`
        : '';
    const nextHtml = showCycle
        ? `<button type="button" class="${btnClass}" data-dlg-pal-next data-hk-tip-action="palette-next" data-hk-tip-key="mv_btn_pal_next_tip" data-tooltip="${escapeHtml(getActionTooltip('mv_btn_pal_next_tip', 'palette-next'))}">▶</button>`
        : '';
    const browseHtml = showBrowse
        ? (browseWithLabel
            ? `<button type="button" class="shp-editor-btn" data-dlg-pal-browse data-tooltip="${escapeHtml(t('mv_popover_browse_tip'))}">${ICONS.folder}<span>${escapeHtml(t('shp_ed_btn_open_pal'))}</span></button>`
            : `<button type="button" class="${btnClass}" data-dlg-pal-browse data-tooltip="${escapeHtml(t('mv_popover_browse_tip'))}">${ICONS.folder}</button>`)
        : '';
    return `
        <div class="palette-pill-bar"${bStyleAttr} data-dlg-pal-bar${extraAttr}>
            ${prevHtml}
            <button type="button" class="palette-pill"${idAttr}${pStyleAttr} data-dlg-pal-btn${tipAttr}>
                <span class="palette-strip-mini" data-dlg-pal-strip></span>
                <span class="palette-pill-name" data-dlg-pal-label>${escapeHtml(initialName)}</span>
                <span aria-hidden="true">▾</span>
            </button>
            ${nextHtml}
            ${browseHtml}
        </div>
    `.trim();
}

function _dlgEnsureDialogPopover(dialog) {
    let pop = dialog.querySelector('[data-dlg-pal-popover]');
    if (pop) return pop;
    pop = document.createElement('div');
    pop.className = 'palette-popover';
    pop.setAttribute('data-dlg-pal-popover', '');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', t('mv_popover_aria'));
    dialog.appendChild(pop);

    dialog.addEventListener('mousedown', (e) => {
        if (!pop.classList.contains('active')) return;
        if (pop.contains(e.target)) return;
        const activeAnchor = pop._dlgAnchorEl;
        if (activeAnchor && (e.target === activeAnchor || activeAnchor.contains(e.target))) return;
        _dlgClosePalettePopovers(dialog, true);
    });
    return pop;
}

export function _dlgBindPalettePicker({
    dialog,
    barEl,
    getPalettes,
    setPalettes = null,
    initialPalette = null,
    allowGrayscale = false,
    emptyLabel = '',
    defaultTooltip = '',
    discoverLocation = null,
    partnerLocation = null,
    getStripColors = null,
    onHover = null,
    onHoverEnd = null,
    onChange = null,
    onListChanged = null
}) {
    if (!dialog || !barEl) {
        return {
            getPalette: () => initialPalette,
            setPalette() {},
            sync() {},
            openPopover() {},
            closePopover() {},
            cycle() {},
            browseExternal: async () => null
        };
    }

    const btnEl = barEl.querySelector('[data-dlg-pal-btn]');
    const stripEl = barEl.querySelector('[data-dlg-pal-strip]');
    const labelEl = barEl.querySelector('[data-dlg-pal-label]');
    const prevBtn = barEl.querySelector('[data-dlg-pal-prev]');
    const nextBtn = barEl.querySelector('[data-dlg-pal-next]');
    const browseBtn = barEl.querySelector('[data-dlg-pal-browse]');

    let selectedPal = initialPalette || null;
    const fallbackLabel = emptyLabel || (allowGrayscale ? t('shp_pal_grayscale') : t('dlg_conv_img_pal_active'));
    const useCustomFallbackTip = !!(defaultTooltip && defaultTooltip !== t('tt_shp_palette'));

    const readList = () => {
        const raw = typeof getPalettes === 'function' ? getPalettes() : [];
        return Array.isArray(raw) ? raw : [];
    };

    const upsertPalette = (picked) => {
        if (!picked || !picked.target) return;
        const list = readList();
        const pk = _dlgPaletteEntryKey(picked);
        const idx = list.findIndex((p) => _dlgPaletteEntryKey(p) === pk);
        if (idx < 0) list.unshift(picked);
        else list[idx] = picked;
        if (typeof setPalettes === 'function') setPalettes(list);
        if (typeof onListChanged === 'function') onListChanged(list);
    };

    const sync = (overridePal = undefined, overrideColors = null) => {
        const shown = overridePal === undefined ? selectedPal : overridePal;
        const name = shown ? String(shown.name || shown.label || shown.alias || fallbackLabel) : fallbackLabel;
        if (labelEl) labelEl.textContent = name;
        if (stripEl) {
            const cols = overrideColors
                || (typeof getStripColors === 'function' ? getStripColors(shown) : null)
                || (shown && Array.isArray(shown.previewStrip) ? shown.previewStrip : null);
            stripEl.innerHTML = _dlgBuildStripSpansHtml(cols, 16);
        }
        if (btnEl) {
            const palPath = shown ? (shown.fullPathTooltip || name) : '';
            const showCycleTips = Boolean(prevBtn || nextBtn);
            btnEl.setAttribute('data-hk-pal-pill', '');
            btnEl.setAttribute('data-hk-pal-fallback', 'tt_shp_palette');
            btnEl.setAttribute('data-hk-pal-cycle', showCycleTips ? '1' : '0');
            btnEl.setAttribute('data-hk-pal-path', palPath);
            btnEl.setAttribute(
                'data-tooltip',
                shown
                    ? getPalettePillTooltip({ path: palPath, defaultTipKey: 'tt_shp_palette', showCycle: showCycleTips })
                    : (useCustomFallbackTip
                        ? defaultTooltip
                        : getPalettePillTooltip({ defaultTipKey: 'tt_shp_palette', showCycle: showCycleTips }))
            );
        }
    };

    const setPalette = (pal, emit = false) => {
        selectedPal = pal || null;
        sync();
        if (emit && typeof onChange === 'function') {
            onChange(selectedPal);
        }
    };

    const browseExternal = async () => {
        try {
            const picked = await api.pickPaletteFile();
            if (!picked || !picked.target) return null;
            upsertPalette(picked);
            setPalette(picked, true);
            showNotification(t('mv_active_palette_set', { name: picked.name }), 'success', 2600);
            return picked;
        } catch (err) {
            showNotification(err && err.message ? err.message : t('mv_palette_load_error'), 'error', 4000);
            return null;
        }
    };

    const refreshDiscovery = async () => {
        if (!discoverLocation) return readList();
        const prev = readList();
        const externals = prev.filter((p) => p && p.originKind === 'external' && p.target);
        const profile = resolveProfileForLocation(discoverLocation);
        const discovered = await api.discoverContextPalettes({
            location: cloneLocation(discoverLocation),
            profileDir: profile ? profile.path : null,
            partnerLocation: partnerLocation ? cloneLocation(partnerLocation) : null,
            forceRefresh: true
        }).catch(() => prev);
        const nextList = Array.isArray(discovered) ? discovered.filter((p) => p && p.target) : [];
        const seen = new Set(nextList.map((p) => _dlgPaletteEntryKey(p)));
        for (let i = externals.length - 1; i >= 0; i--) {
            const ek = _dlgPaletteEntryKey(externals[i]);
            if (ek && !seen.has(ek)) {
                nextList.unshift(externals[i]);
                seen.add(ek);
            }
        }
        if (typeof setPalettes === 'function') {
            setPalettes(nextList);
        } else {
            prev.length = 0;
            for (let i = 0; i < nextList.length; i++) prev.push(nextList[i]);
        }
        if (typeof onListChanged === 'function') onListChanged(nextList);
        return nextList;
    };

    const cycle = (delta) => {
        const list = readList();
        if (list.length === 0) {
            showNotification(t('mv_cycle_no_palettes'), 'info', 2200);
            return;
        }
        const curKey = selectedPal ? _dlgPaletteEntryKey(selectedPal) : '';
        const idx = curKey ? list.findIndex((p) => _dlgPaletteEntryKey(p) === curKey) : -1;
        const step = delta >= 0 ? 1 : -1;
        const nextIdx = idx < 0
            ? (step > 0 ? 0 : list.length - 1)
            : (idx + step + list.length) % list.length;
        setPalette(list[nextIdx], true);
    };

    const openPopover = () => {
        const pop = _dlgEnsureDialogPopover(dialog);
        const sameOpen = pop.classList.contains('active') && pop._dlgAnchorEl === btnEl;
        _dlgClosePalettePopovers(dialog, true);
        if (sameOpen) return;

        let scopeTab = 'all';
        let filterText = '';
        let hoverTimer = null;
        let lastOrderedRows = [];

        const closeSelf = (revertHover = true) => {
            if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
            pop.classList.remove('active');
            pop._dlgAnchorEl = null;
            pop._dlgCloseFn = null;
            if (btnEl) btnEl.classList.remove('active');
            if (revertHover) {
                if (typeof onHoverEnd === 'function') onHoverEnd();
                sync();
            }
        };

        pop._dlgAnchorEl = btnEl;
        pop._dlgCloseFn = closeSelf;
        if (btnEl) btnEl.classList.add('active');

        const canRefresh = !!discoverLocation;
        pop.innerHTML = `
            <div class="palette-popover-header">
                <input type="text" class="palette-popover-filter" placeholder="${escapeHtml(t('mv_popover_filter_placeholder'))}" autocomplete="off" spellcheck="false">
                <button type="button" class="palette-popover-browse-btn" data-pop-act="browse" data-tooltip="${escapeHtml(t('mv_popover_browse_tip'))}">${ICONS.folder}</button>
                ${canRefresh ? `<button type="button" class="media-btn media-btn-icon" data-pop-act="refresh" data-tooltip="${escapeHtml(t('mv_popover_refresh_tip'))}">${ICONS.refresh}</button>` : ''}
                <button type="button" class="media-btn media-btn-icon" data-pop-act="close" data-tooltip="${escapeHtml(t('mv_popover_close_tip'))}">${ICONS.close}</button>
            </div>
            <div class="palette-popover-tabs">
                <button type="button" class="palette-scope-tab" data-pop-scope="favorites">${escapeHtml(t('mv_popover_tab_favs'))}</button>
                <button type="button" class="palette-scope-tab" data-pop-scope="context">${escapeHtml(t('mv_popover_tab_context'))}</button>
                <button type="button" class="palette-scope-tab" data-pop-scope="profile">${escapeHtml(t('mv_popover_tab_game'))}</button>
                <button type="button" class="palette-scope-tab" data-pop-scope="builtin">${escapeHtml(t('mv_popover_tab_original'))}</button>
                <button type="button" class="palette-scope-tab active" data-pop-scope="all">${escapeHtml(t('mv_popover_tab_all'))}</button>
            </div>
            <div class="palette-popover-list"></div>
            <div class="palette-popover-footer">
                <span data-pop-count></span>
                <span>${escapeHtml(t('mv_popover_footer_hint'))}</span>
            </div>
        `;

        pop.classList.add('active');
        const positionPopover = () => {
            const pad = 10;
            const aRect = btnEl ? btnEl.getBoundingClientRect() : dialog.getBoundingClientRect();
            const pRect = pop.getBoundingClientRect();
            const pW = pRect.width || 390;
            const pH = Math.min(pRect.height || 420, window.innerHeight - pad * 2);
            let left = Math.min(window.innerWidth - pW - pad, Math.max(pad, aRect.left));
            let top = aRect.bottom + 6;
            if (top + pH > window.innerHeight - pad && aRect.top - pH - 6 >= pad) {
                top = aRect.top - pH - 6;
            } else {
                top = Math.min(window.innerHeight - pH - pad, Math.max(pad, top));
            }
            pop.style.left = `${Math.round(left)}px`;
            pop.style.top = `${Math.round(top)}px`;
        };

        const filterInput = pop.querySelector('.palette-popover-filter');
        const listEl = pop.querySelector('.palette-popover-list');
        const countEl = pop.querySelector('[data-pop-count]');

        const scheduleHover = (pal) => {
            if (typeof onHover !== 'function') return;
            if (hoverTimer) clearTimeout(hoverTimer);
            hoverTimer = setTimeout(() => {
                hoverTimer = null;
                if (pop.classList.contains('active')) {
                    onHover(pal);
                }
            }, 45);
        };

        const commit = (pal, shouldClose = true) => {
            if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
            if (shouldClose) closeSelf(false);
            setPalette(pal, true);
        };

        const getFiltered = () => {
            const list = readList();
            const favKeys = new Set((state.favoritePalettes || []).map((f) => _dlgPaletteTargetKey(f.target)));
            return list.filter((p) => {
                if (!p) return false;
                if (scopeTab === 'favorites') {
                    if (!p.target || !favKeys.has(_dlgPaletteTargetKey(p.target))) return false;
                } else if (scopeTab === 'context') {
                    if (!_DLG_CONTEXT_ORIGIN_KINDS.has(p.originKind)) return false;
                } else if (scopeTab === 'profile') {
                    if (p.originKind !== 'profile') return false;
                } else if (scopeTab === 'builtin') {
                    if (!_dlgIsBuiltinPalette(p)) return false;
                }
                return _dlgMatchesPaletteFilter(p, filterText);
            });
        };

        const renderList = () => {
            const rows = getFiltered();
            const curKey = selectedPal ? _dlgPaletteEntryKey(selectedPal) : '';
            const favKeys = new Set((state.favoritePalettes || []).map((f) => _dlgPaletteTargetKey(f.target)));
            const q = String(filterText || '').trim().toLowerCase();
            const showGrayRow = allowGrayscale && scopeTab === 'all'
                && (!q || t('shp_pal_grayscale').toLowerCase().includes(q) || 'grayscale'.includes(q));

            if (countEl) {
                countEl.textContent = rows.length === 1
                    ? t('mv_popover_count_one')
                    : t('mv_popover_count_many', { count: rows.length });
            }

            if (rows.length === 0 && !showGrayRow) {
                lastOrderedRows = [];
                listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_empty'))}</div>`;
                return;
            }

            const htmlParts = [];
            if (showGrayRow) {
                htmlParts.push(`
                    <div class="palette-list-row${!selectedPal ? ' active' : ''}" data-pal-gray="1">
                        <div class="palette-strip-bar">${_dlgBuildGrayscaleStripSpans(16)}</div>
                        <div class="palette-row-info">
                            <div class="palette-row-name">${escapeHtml(t('shp_pal_grayscale'))}</div>
                        </div>
                    </div>
                `);
            }
            const grouped = _dlgRenderGroupedPaletteRows(rows, scopeTab, (p, visualIdx) => {
                const pKey = _dlgPaletteEntryKey(p);
                const isAct = !!curKey && pKey === curKey;
                const isFav = !!(p.target && favKeys.has(_dlgPaletteTargetKey(p.target)));
                const isBuiltinRow = p.originKind === 'builtin' || (scopeTab === 'builtin' && _dlgIsBuiltinPalette(p));
                const stripHtml = _dlgBuildStripSpansHtml(p.previewStrip, 16);
                const badgeHtml = _dlgRenderPaletteOriginBadgeHtml(p, _dlgFormatPaletteOrigin(p));
                return `
                    <div class="palette-list-row${isAct ? ' active' : ''}${isBuiltinRow ? ' is-builtin' : ''}" data-pal-idx="${visualIdx}" data-tooltip="${escapeHtml(p.fullPathTooltip || p.name || '')}">
                        <div class="palette-strip-bar">${stripHtml}</div>
                        <div class="palette-row-info">
                            <div class="palette-row-name">${escapeHtml(p.name || p.label || p.alias || '')}</div>
                            ${badgeHtml}
                        </div>
                        ${p.target ? `<div class="palette-row-actions">
                            <button type="button" class="history-star-btn${isFav ? ' favorite' : ''}" data-row-act="fav" data-tooltip="${escapeHtml(isFav ? t('mv_popover_unfav_tip') : t('mv_popover_fav_tip'))}">${isFav ? '★' : '☆'}</button>
                        </div>` : ''}
                    </div>
                `;
            });
            lastOrderedRows = grouped.orderedRows;
            htmlParts.push(grouped.html);
            listEl.innerHTML = htmlParts.join('');

            const grayRow = listEl.querySelector('[data-pal-gray="1"]');
            if (grayRow) {
                grayRow.addEventListener('mouseenter', () => scheduleHover(null));
                grayRow.addEventListener('click', () => commit(null, true));
            }
            listEl.querySelectorAll('[data-pal-idx]').forEach((rowEl) => {
                const pal = lastOrderedRows[Number(rowEl.getAttribute('data-pal-idx'))];
                if (!pal) return;
                rowEl.addEventListener('mouseenter', () => scheduleHover(pal));
                rowEl.addEventListener('click', (e) => {
                    if (e.target && e.target.closest && e.target.closest('[data-row-act]')) return;
                    commit(pal, true);
                });
                const favBtn = rowEl.querySelector('[data-row-act="fav"]');
                if (favBtn) {
                    favBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        _dlgToggleFavoritePalette(pal);
                        renderList();
                    });
                }
            });
            refreshTooltips(listEl);
        };

        listEl.addEventListener('mouseleave', () => {
            if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
            if (typeof onHoverEnd === 'function') onHoverEnd();
        });

        pop.querySelectorAll('[data-pop-scope]').forEach((tabBtn) => {
            tabBtn.addEventListener('click', () => {
                scopeTab = tabBtn.getAttribute('data-pop-scope') || 'all';
                pop.querySelectorAll('[data-pop-scope]').forEach((b) => b.classList.toggle('active', b === tabBtn));
                renderList();
            });
        });

        const popBrowseBtn = pop.querySelector('[data-pop-act="browse"]');
        if (popBrowseBtn) {
            popBrowseBtn.addEventListener('click', async () => {
                const picked = await browseExternal();
                if (!picked || !pop.classList.contains('active')) return;
                if (scopeTab === 'favorites' || scopeTab === 'profile' || scopeTab === 'builtin') {
                    scopeTab = 'all';
                    pop.querySelectorAll('[data-pop-scope]').forEach((b) => {
                        b.classList.toggle('active', b.getAttribute('data-pop-scope') === 'all');
                    });
                }
                if (filterText && !_dlgMatchesPaletteFilter(picked, filterText)) {
                    filterText = '';
                    if (filterInput) filterInput.value = '';
                }
                renderList();
                listEl.scrollTop = 0;
            });
        }

        const popRefreshBtn = pop.querySelector('[data-pop-act="refresh"]');
        if (popRefreshBtn) {
            popRefreshBtn.addEventListener('click', async () => {
                listEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('mv_popover_updating'))}</div>`;
                await refreshDiscovery();
                if (!pop.classList.contains('active')) return;
                renderList();
            });
        }

        const popCloseBtn = pop.querySelector('[data-pop-act="close"]');
        if (popCloseBtn) popCloseBtn.addEventListener('click', () => closeSelf(true));

        if (filterInput) {
            filterInput.addEventListener('input', () => {
                filterText = filterInput.value;
                renderList();
            });
            filterInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (lastOrderedRows.length > 0) commit(lastOrderedRows[0], true);
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeSelf(true);
                }
            });
        }

        renderList();
        positionPopover();
        refreshTooltips(pop.querySelector('.palette-popover-header'));
        if (filterInput) filterInput.focus();
    };

    if (btnEl) {
        btnEl.addEventListener('click', (e) => {
            e.stopPropagation();
            openPopover();
        });
    }
    if (prevBtn) prevBtn.addEventListener('click', () => cycle(-1));
    if (nextBtn) nextBtn.addEventListener('click', () => cycle(1));
    if (browseBtn) browseBtn.addEventListener('click', () => browseExternal());

    sync();

    return {
        getPalette: () => selectedPal,
        setPalette,
        sync,
        openPopover,
        closePopover: (revert = true) => _dlgClosePalettePopovers(dialog, revert),
        cycle,
        browseExternal
    };
}
