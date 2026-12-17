/**
 * Advanced MIX Editor — Read-Only MIX Archive Inspector Preview
 * Displays the direct file listing of a selected .mix/.mmx/.yro archive (on disk or nested)
 * with an instant filter textbox, without permitting navigation into nested MIX archives.
 */

import { api } from '../core/native_bridge.js';
import { t, getCurrentLanguage } from '../i18n/index.js';
import { MIX_EXTENSIONS, MIX_GAMES, ICONS } from '../core/constants.js';
import { isMixLocation, isBagLocation, formatBytes } from '../core/state.js';
import { escapeHtml, showNotification, refreshTooltips, toggleInspectorDrawer } from '../core/ui.js';
import { joinDiskPath } from '../explorer/operations.js';
import { registerViewer, buildInspectorFileMetaRows } from './registry.js';

const _MXV_PAGE_SIZE = 400;
const _MXV_FILTER_DEBOUNCE_MS = 60;
const _LMD_CANONICAL_NAME = 'local mix database.dat';
const _GMD_CANONICAL_NAME = 'global mix database.dat';
const _GMC_CANONICAL_NAME = 'global mix cache.dat';
const _LMD_ID_TS = 0x366E051F;
const _LMD_ID_TD = 0x54C2D545;

const _mxvInstances = new WeakMap();
let _mxvDockedMountEl = null;
let _mxvNextGen = 0;

function _mxvHasMixExt(name) {
    const lower = String(name || '').toLowerCase();
    for (let i = 0; i < MIX_EXTENSIONS.length; i++) {
        if (lower.endsWith(MIX_EXTENSIONS[i])) return true;
    }
    return false;
}

function _mxvBuildTargetLocation(pane, entry) {
    if (!pane || !pane.location || !entry || entry.isDir) return null;
    if (isBagLocation(pane.location)) return null;
    if (isMixLocation(pane.location)) {
        if (entry.id === null || entry.id === undefined) return null;
        const nextChain = Array.isArray(pane.location.nestedChain)
            ? pane.location.nestedChain.map((s) => ({
                id: Number(s.id) >>> 0,
                name: String(s.name || '')
            }))
            : [];
        nextChain.push({
            id: Number(entry.id) >>> 0,
            name: String(entry.name || '')
        });
        return {
            kind: 'mix',
            rootPath: pane.location.rootPath,
            nestedChain: nextChain
        };
    }
    return {
        kind: 'mix',
        rootPath: joinDiskPath(pane.location.path, entry.name),
        nestedChain: []
    };
}

function _mxvFormatGameTag(game) {
    const g = String(game || '').toLowerCase();
    if (g === 'td') return 'TD';
    if (g === 'ra1') return 'RA1';
    if (g === 'ts') return 'TS';
    if (g === 'ra2') return 'RA2';
    if (g === 'yr') return 'YR';
    return g ? g.toUpperCase() : '';
}

function _mxvFormatGameName(game) {
    const g = String(game || '').toLowerCase();
    const found = MIX_GAMES.find((m) => m.id === g);
    return found ? found.label : '';
}

function _mxvCompareItems(a, b, sortBy, sortDir, locale) {
    const dir = sortDir === 'desc' ? -1 : 1;
    let cmp = 0;
    if (sortBy === 'type') {
        cmp = String(a.fileType || '').localeCompare(String(b.fileType || ''), locale, { sensitivity: 'base' });
    } else if (sortBy === 'size') {
        cmp = (Number(a.size) || 0) - (Number(b.size) || 0);
    } else {
        const ak = a.nameKnown === false ? 1 : 0;
        const bk = b.nameKnown === false ? 1 : 0;
        if (ak !== bk) return ak - bk;
        cmp = String(a.name || '').localeCompare(String(b.name || ''), locale, { numeric: true, sensitivity: 'base' });
    }
    if (cmp !== 0) return cmp * dir;
    return String(a.name || '').localeCompare(String(b.name || ''), locale, { numeric: true, sensitivity: 'base' });
}

function _mxvSortEntries(entries) {
    return entries.slice().sort((a, b) => {
        const ak = a && a.nameKnown === false ? 1 : 0;
        const bk = b && b.nameKnown === false ? 1 : 0;
        if (ak !== bk) return ak - bk;
        const an = String((a && a.name) || '');
        const bn = String((b && b.name) || '');
        return an.localeCompare(bn, undefined, { numeric: true, sensitivity: 'base' });
    });
}

function _mxvBuildSearchText(e) {
    const name = String((e && e.name) || '').toLowerCase();
    const type = String((e && e.fileType) || '').toLowerCase();
    const idHex = String((e && e.idHex) || '').toLowerCase();
    return `${name} ${type} ${idHex}`;
}

async function _mxvCopyToClipboard(text) {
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

function _mxvBeginMount(mountEl, isPip) {
    cleanupMixInspector(mountEl);
    if (!isPip) {
        if (_mxvDockedMountEl && _mxvDockedMountEl !== mountEl) {
            cleanupMixInspector(_mxvDockedMountEl);
        }
        _mxvDockedMountEl = mountEl;
    }
    const inst = {
        gen: ++_mxvNextGen,
        isPip: !!isPip,
        filterTimer: null
    };
    _mxvInstances.set(mountEl, inst);
    return inst;
}

function _mxvIsStale(mountEl, inst, gen) {
    return _mxvInstances.get(mountEl) !== inst || inst.gen !== gen || !mountEl.isConnected;
}

export function cleanupMixInspector(mountEl = null) {
    const targetEl = mountEl || _mxvDockedMountEl;
    if (!targetEl) return;
    const inst = _mxvInstances.get(targetEl);
    if (inst) {
        inst.gen = -1;
        if (inst.filterTimer !== null) {
            clearTimeout(inst.filterTimer);
            inst.filterTimer = null;
        }
        _mxvInstances.delete(targetEl);
    }
    if (targetEl === _mxvDockedMountEl) {
        _mxvDockedMountEl = null;
    }
}

function _mxvRenderMixInspector(pane, entry, mountEl, opts = {}) {
    const isPip = !!(opts && opts.mode === 'pip');
    if (!mountEl) {
        if (!isPip) cleanupMixInspector();
        return () => {};
    }
    const inst = _mxvBeginMount(mountEl, isPip);
    const reqGen = inst.gen;
    const targetLoc = _mxvBuildTargetLocation(pane, entry);
    const loadingMetaRows = buildInspectorFileMetaRows(pane, entry, { includeType: false, includeSize: true });
    const renderErrorCardHtml = (errMsg) => {
        const errRows = [
            [t('dlg_mix_prop_header'), null, errMsg],
            ...loadingMetaRows.map(([k, v]) => [k, v, null])
        ];
        return `
            <div class="mix-inspector-stack">
                <div class="mix-summary-card">
                    <div class="mix-summary-title">${ICONS.mix}<span>${escapeHtml(entry.name || t('viewer_label_mix'))}</span></div>
                    <div class="audio-specs-grid">
                        ${errRows.map(([k, v, err]) => (err !== null
                            ? `<span class="audio-specs-key">${escapeHtml(k)}</span><span class="audio-specs-val" style="color:var(--danger);">${escapeHtml(err)}</span>`
                            : `<span class="audio-specs-key">${escapeHtml(k)}</span><span class="audio-specs-val">${escapeHtml(v)}</span>`
                        )).join('')}
                    </div>
                </div>
            </div>
        `;
    };
    if (!targetLoc) {
        mountEl.innerHTML = renderErrorCardHtml(t('mxv_error'));
        return () => cleanupMixInspector(mountEl);
    }

    mountEl.innerHTML = `
        <div class="mix-inspector-stack">
            <div class="mix-summary-card">
                <div class="mix-summary-title">${ICONS.mix}<span>${escapeHtml(entry.name || t('viewer_label_mix'))}</span></div>
                <div class="audio-specs-grid">
                    <span class="audio-specs-key">${escapeHtml(t('dlg_mix_prop_header'))}</span>
                    <span class="audio-specs-val">${escapeHtml(t('mxv_loading'))}</span>
                    ${loadingMetaRows.map(([k, v]) => `
                        <span class="audio-specs-key">${escapeHtml(k)}</span>
                        <span class="audio-specs-val">${escapeHtml(v)}</span>
                    `).join('')}
                </div>
            </div>
        </div>
    `;

    api.list_location({ location: targetLoc, verifyChecksum: false }).then((res) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;

        const locale = getCurrentLanguage() || 'en';
        const rawEntries = Array.isArray(res && res.entries) ? res.entries : [];
        const allItems = _mxvSortEntries(rawEntries).map((e) => ({
            name: String(e.name || e.idHex || ''),
            fileType: String(e.fileType || (e.isMix ? 'MIX' : 'BIN')).toUpperCase(),
            size: Number(e.size || 0),
            idHex: e.idHex ? String(e.idHex) : '',
            isMix: !!e.isMix,
            nameKnown: e.nameKnown !== false,
            _haystack: _mxvBuildSearchText(e)
        }));
        const meta = (res && res.mixMeta) ? res.mixMeta : null;

        const summaryRows = [];
        let extBadge = 'MIX';
        const lowerName = String((meta && meta.displayName) || entry.name || '').toLowerCase();
        if (lowerName.endsWith('.mmx')) extBadge = 'MMX';
        else if (lowerName.endsWith('.yro')) extBadge = 'YRO';

        let anomalyHtml = '';

        if (meta) {
            summaryRows.push([
                t('dlg_mix_prop_header'),
                meta.isExtended ? t('dlg_mix_prop_header_ext') : t('dlg_mix_prop_header_classic')
            ]);
            const gameLabel = _mxvFormatGameName(meta.game);
            if (gameLabel) {
                summaryRows.push([t('dlg_mix_prop_game'), gameLabel]);
            }

            const unknownCount = allItems.reduce((acc, it) => acc + (it.nameKnown ? 0 : 1), 0);
            const nestedCount = allItems.reduce((acc, it) => acc + (it.isMix ? 1 : 0), 0);
            const entryParts = [Number(meta.entryCount ?? allItems.length).toLocaleString(locale)];
            if (nestedCount > 0) {
                entryParts.push(t('mxv_summary_nested_count', { count: nestedCount.toLocaleString(locale) }));
            }
            if (unknownCount > 0) {
                entryParts.push(t('mxv_summary_unknown_count', { count: unknownCount.toLocaleString(locale) }));
            }
            summaryRows.push([t('dlg_mix_prop_entries'), entryParts.join(' · ')]);

            const flagParts = [];
            if (meta.isEncrypted) flagParts.push(t('mxv_badge_enc'));
            if (meta.hasChecksum) flagParts.push('SHA-1');
            if (meta.hasLmd) flagParts.push('LMD');
            summaryRows.push([
                t('mxv_summary_flags'),
                flagParts.length > 0 ? flagParts.join(' · ') : t('mxv_summary_flag_plain')
            ]);

            const dataBytes = Number(meta.dataSize || 0);
            const diskBytes = Number(meta.fileSize || entry.size || 0);
            const diskFmt = formatBytes(diskBytes);
            const dataFmt = formatBytes(dataBytes);
            const sizeVal = (dataBytes > 0 && dataFmt !== diskFmt)
                ? `${diskFmt} (${formatBytes(diskBytes, 'bytes')}) · ${t('dlg_mix_prop_data_size')}: ${dataFmt}`
                : `${diskFmt} (${formatBytes(diskBytes, 'bytes')})`;
            summaryRows.push([t('pane_insp_size'), sizeVal]);
            const extraMetaRows = buildInspectorFileMetaRows(pane, entry, {
                includeType: false,
                includeSize: false
            });
            for (let i = 0; i < extraMetaRows.length; i++) {
                summaryRows.push(extraMetaRows[i]);
            }

            if (meta.hasStructuralAnomalies || (Array.isArray(meta.warnings) && meta.warnings.length > 0)) {
                const warnMsg = meta.anomalySummary
                    || (Array.isArray(meta.warnings) && meta.warnings[0])
                    || t('mxv_badge_anomalies');
                anomalyHtml = `<div class="mix-summary-hint" style="color:var(--warning);">${escapeHtml(warnMsg)}</div>`;
            }
        }

        const summaryCardHtml = meta ? `
            <div class="mix-summary-card">
                <div class="mix-summary-title">
                    ${ICONS.mix}
                    <span title="${escapeHtml(meta.displayName || entry.name)}">${escapeHtml(meta.displayName || entry.name)}</span>
                    <span class="mix-summary-chips"><span class="meta-chip">${escapeHtml(extBadge)}</span></span>
                </div>
                <div class="audio-specs-grid">
                    ${summaryRows.map(([k, v]) => `
                        <span class="audio-specs-key">${escapeHtml(k)}</span>
                        <span class="audio-specs-val">${escapeHtml(v)}</span>
                    `).join('')}
                </div>
                ${anomalyHtml}
                <div class="mix-summary-hint">${escapeHtml(t('mxv_summary_hint'))}</div>
            </div>
        ` : '';

        mountEl.innerHTML = `
            <div class="mix-inspector-stack">
                ${summaryCardHtml}
                <div class="mix-viewer-card">
                    <div class="mix-viewer-header">
                        <span class="mix-viewer-title-wrap">
                            <span class="mix-viewer-icon">${ICONS.mix}</span>
                            <span class="mix-viewer-title">${escapeHtml(t('mxv_contents_title'))}</span>
                        </span>
                        <span class="mix-viewer-header-right">
                            <span class="mix-viewer-count" data-mxv-count hidden></span>
                            <button type="button"
                                    class="mix-viewer-copy-btn"
                                    data-mxv-copy
                                    aria-label="${escapeHtml(t('mxv_btn_copy'))}"
                                    data-tooltip="${escapeHtml(t('tt_mxv_copy'))}">${ICONS.copy}</button>
                        </span>
                    </div>
                    <div class="mix-viewer-filter-bar">
                        <span class="mix-viewer-filter-icon">${ICONS.search}</span>
                        <input type="text"
                               class="mix-viewer-filter-input"
                               data-mxv-filter
                               placeholder="${escapeHtml(t('mxv_filter_placeholder'))}"
                               autocomplete="off"
                               spellcheck="false" />
                        <button type="button"
                                class="mix-viewer-filter-clear"
                                data-mxv-clear
                                title="${escapeHtml(t('mxv_clear_filter'))}"
                                hidden>${ICONS.close}</button>
                    </div>
                    <div class="mix-viewer-table-wrap" data-mxv-wrap>
                        <table class="mix-viewer-table">
                            <thead>
                                <tr>
                                    <th class="mxv-col-name is-sortable sorted" data-mxv-sort="name">${escapeHtml(t('mxv_col_name'))}<span class="mxv-sort-ind">▲</span></th>
                                    <th class="mxv-col-type is-sortable" data-mxv-sort="type">${escapeHtml(t('mxv_col_type'))}<span class="mxv-sort-ind"></span></th>
                                    <th class="mxv-col-size is-sortable" data-mxv-sort="size">${escapeHtml(t('mxv_col_size'))}<span class="mxv-sort-ind"></span></th>
                                </tr>
                            </thead>
                            <tbody data-mxv-tbody></tbody>
                        </table>
                        <div class="mix-viewer-more-wrap" data-mxv-more-wrap hidden>
                            <button type="button" class="mix-viewer-more-btn" data-mxv-more-btn></button>
                        </div>
                    </div>
                </div>
            </div>
        `;

        const countEl = mountEl.querySelector('[data-mxv-count]');
        const copyBtn = mountEl.querySelector('[data-mxv-copy]');
        const filterInput = mountEl.querySelector('[data-mxv-filter]');
        const clearBtn = mountEl.querySelector('[data-mxv-clear]');
        const wrapEl = mountEl.querySelector('[data-mxv-wrap]');
        const tbodyEl = mountEl.querySelector('[data-mxv-tbody]');
        const moreWrap = mountEl.querySelector('[data-mxv-more-wrap]');
        const moreBtn = mountEl.querySelector('[data-mxv-more-btn]');
        const sortHeaders = Array.from(mountEl.querySelectorAll('[data-mxv-sort]'));

        // Explicitly read-only: never navigate into nested MIX entries on double-click
        if (wrapEl) {
            wrapEl.addEventListener('dblclick', (ev) => {
                ev.stopPropagation();
            });
        }

        let sortBy = 'name';
        let sortDir = 'asc';
        let currentFiltered = allItems.slice();
        let currentLimit = _MXV_PAGE_SIZE;

        const syncSortHeaders = () => {
            for (let i = 0; i < sortHeaders.length; i++) {
                const th = sortHeaders[i];
                const isAct = th.getAttribute('data-mxv-sort') === sortBy;
                th.classList.toggle('sorted', isAct);
                const ind = th.querySelector('.mxv-sort-ind');
                if (ind) ind.textContent = isAct ? (sortDir === 'desc' ? '▼' : '▲') : '';
            }
        };

        const sortFiltered = () => {
            currentFiltered.sort((a, b) => _mxvCompareItems(a, b, sortBy, sortDir, locale));
        };

        const renderRows = (resetScroll = false) => {
            const total = allItems.length;
            const matchCount = currentFiltered.length;
            const hasQuery = !!(filterInput && filterInput.value.trim().length > 0);

            if (countEl) {
                const showCount = hasQuery || !meta;
                countEl.hidden = !showCount;
                if (showCount) {
                    countEl.textContent = hasQuery
                        ? t('mxv_count_filtered', {
                            shown: matchCount.toLocaleString(locale),
                            total: total.toLocaleString(locale)
                        })
                        : t('mxv_count_total', { count: total.toLocaleString(locale) });
                    countEl.classList.toggle('no-match', hasQuery && matchCount === 0);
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
                const rowCls = item.isMix
                    ? 'mix-viewer-row mix-viewer-row-nested'
                    : (item.nameKnown ? 'mix-viewer-row' : 'mix-viewer-row mix-viewer-row-unknown');
                const titleAttr = item.idHex && item.name !== item.idHex
                    ? `${item.name} (${item.idHex})`
                    : item.name;
                parts[i] = `<tr class="${rowCls}">`
                    + `<td class="mxv-col-name" title="${escapeHtml(titleAttr)}">${escapeHtml(item.name)}</td>`
                    + `<td class="mxv-col-type"><span class="mix-viewer-type-pill${item.isMix ? ' is-mix' : ''}">${escapeHtml(item.fileType)}</span></td>`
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
                currentFiltered = allItems.slice();
            } else {
                const tokens = raw.split(/\s+/).filter(Boolean);
                currentFiltered = allItems.filter((item) => {
                    for (let i = 0; i < tokens.length; i++) {
                        if (!item._haystack.includes(tokens[i])) return false;
                    }
                    return true;
                });
            }
            sortFiltered();
            currentLimit = _MXV_PAGE_SIZE;
            renderRows(true);
        };

        sortHeaders.forEach((th) => {
            th.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const col = th.getAttribute('data-mxv-sort');
                if (!col) return;
                if (sortBy === col) {
                    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
                } else {
                    sortBy = col;
                    sortDir = 'asc';
                }
                syncSortHeaders();
                sortFiltered();
                currentLimit = _MXV_PAGE_SIZE;
                renderRows(true);
            });
        });

        syncSortHeaders();
        sortFiltered();

        if (filterInput) {
            filterInput.addEventListener('input', () => {
                if (clearBtn) clearBtn.hidden = filterInput.value.length === 0;
                if (inst.filterTimer !== null) {
                    clearTimeout(inst.filterTimer);
                }
                inst.filterTimer = setTimeout(() => {
                    inst.filterTimer = null;
                    if (_mxvIsStale(mountEl, inst, reqGen)) return;
                    applyFilter();
                }, _MXV_FILTER_DEBOUNCE_MS);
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
                const lines = currentFiltered.map((item) => `${item.name}\t${item.fileType}\t${item.size}`);
                if (await _mxvCopyToClipboard(lines.join('\n'))) {
                    showNotification(t('mxv_copied_toast', { count: currentFiltered.length.toLocaleString(locale) }), 'success', 2200);
                }
            });
        }

        if (moreBtn) {
            moreBtn.addEventListener('click', () => {
                currentLimit += _MXV_PAGE_SIZE;
                renderRows(false);
            });
        }

        refreshTooltips(mountEl);
        renderRows(true);
    }).catch((err) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;
        const msg = (err && err.message) ? err.message : t('mxv_error');
        mountEl.innerHTML = renderErrorCardHtml(msg);
    });

    return () => cleanupMixInspector(mountEl);
}

function _mxvIsLmdEntry(entry, pane) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const nameLower = String(entry.name || '').trim().toLowerCase();
    if (nameLower === _LMD_CANONICAL_NAME) return true;
    const ft = String(entry.fileType || '').toUpperCase();
    if (ft === 'LMD') return true;
    if (pane && isMixLocation(pane.location) && pane.mixMeta && pane.mixMeta.hasLmd && entry.id !== null && entry.id !== undefined) {
        const uid = Number(entry.id) >>> 0;
        if (uid === _LMD_ID_TS || uid === _LMD_ID_TD) return true;
    }
    return false;
}

function _mxvBuildMediaTarget(pane, entry) {
    if (!pane || !pane.location || !entry || entry.isDir) return null;
    if (isBagLocation(pane.location)) return null;
    if (isMixLocation(pane.location)) {
        if (entry.id === null || entry.id === undefined) return null;
        const chain = Array.isArray(pane.location.nestedChain)
            ? pane.location.nestedChain.map((s) => ({
                id: Number(s.id) >>> 0,
                name: String(s.name || '')
            }))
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

function _mxvRenderLmdInspector(pane, entry, mountEl, opts = {}) {
    const isPip = !!(opts && opts.mode === 'pip');
    if (!mountEl) {
        if (!isPip) cleanupMixInspector();
        return () => {};
    }
    const inst = _mxvBeginMount(mountEl, isPip);
    const reqGen = inst.gen;
    const target = _mxvBuildMediaTarget(pane, entry);
    if (!target) {
        mountEl.innerHTML = `
            <div class="mix-viewer-card">
                <div class="mix-viewer-state mix-viewer-error">${escapeHtml(t('lmdv_error'))}</div>
            </div>
        `;
        return () => cleanupMixInspector(mountEl);
    }

    const gameOverride = (pane && isMixLocation(pane.location) && pane.mixMeta && pane.mixMeta.game)
        ? String(pane.mixMeta.game).toLowerCase()
        : null;

    mountEl.innerHTML = `
        <div class="mix-viewer-card">
            <div class="mix-viewer-header">
                <span class="mix-viewer-title-wrap">
                    <span class="mix-viewer-icon">${ICONS.text}</span>
                    <span class="mix-viewer-title">${escapeHtml(t('lmdv_title'))}</span>
                </span>
                <span class="mix-viewer-count" data-lmd-count>—</span>
            </div>
            <div class="mix-viewer-state">${escapeHtml(t('lmdv_loading'))}</div>
        </div>
    `;

    api.parseLmd({ target, gameOverride }).then((info) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;

        const locale = getCurrentLanguage() || 'en';
        const rawEntries = Array.isArray(info && info.entries) ? info.entries : [];
        const items = rawEntries
            .map((e) => {
                const idHex = String((e && e.idHex) || '');
                const name = String((e && e.name) || '');
                return {
                    idHex,
                    name,
                    _haystack: `${idHex.toLowerCase()} ${name.toLowerCase()}`
                };
            })
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

        const badges = [];
        const gameTag = _mxvFormatGameTag(info && (info.hashGame || info.game));
        if (gameTag && gameTag !== 'UNKNOWN') {
            badges.push(`<span class="mix-viewer-badge mix-viewer-badge-game">${escapeHtml(gameTag)}</span>`);
        }
        if (info && info.hashFamily) {
            badges.push(`<span class="mix-viewer-badge">${escapeHtml(String(info.hashFamily))}</span>`);
        }

        mountEl.innerHTML = `
            <div class="mix-viewer-card">
                <div class="mix-viewer-header">
                    <span class="mix-viewer-title-wrap">
                        <span class="mix-viewer-icon">${ICONS.text}</span>
                        <span class="mix-viewer-title">${escapeHtml(t('lmdv_title'))}</span>
                    </span>
                    <span class="mix-viewer-header-right">
                        ${badges.join('')}
                        <span class="mix-viewer-count" data-lmd-count></span>
                        <button type="button"
                                class="mix-viewer-copy-btn"
                                data-lmd-copy
                                aria-label="${escapeHtml(t('mxv_btn_copy'))}"
                                data-tooltip="${escapeHtml(t('tt_lmdv_copy'))}">${ICONS.copy}</button>
                    </span>
                </div>
                <div class="mix-viewer-filter-bar">
                    <span class="mix-viewer-filter-icon">${ICONS.search}</span>
                    <input type="text"
                           class="mix-viewer-filter-input"
                           data-lmd-filter
                           placeholder="${escapeHtml(t('lmdv_filter_placeholder'))}"
                           autocomplete="off"
                           spellcheck="false" />
                    <button type="button"
                            class="mix-viewer-filter-clear"
                            data-lmd-clear
                            title="${escapeHtml(t('mxv_clear_filter'))}"
                            hidden>${ICONS.close}</button>
                </div>
                <div class="mix-viewer-table-wrap" data-lmd-wrap>
                    <table class="mix-viewer-table lmd-viewer-table">
                        <thead>
                            <tr>
                                <th class="lmd-col-id">${escapeHtml(t('lmdv_col_id'))}</th>
                                <th class="lmd-col-name">${escapeHtml(t('mxv_col_name'))}</th>
                            </tr>
                        </thead>
                        <tbody data-lmd-tbody></tbody>
                    </table>
                    <div class="mix-viewer-more-wrap" data-lmd-more-wrap hidden>
                        <button type="button" class="mix-viewer-more-btn" data-lmd-more-btn></button>
                    </div>
                </div>
            </div>
        `;

        const countEl = mountEl.querySelector('[data-lmd-count]');
        const copyBtn = mountEl.querySelector('[data-lmd-copy]');
        const filterInput = mountEl.querySelector('[data-lmd-filter]');
        const clearBtn = mountEl.querySelector('[data-lmd-clear]');
        const wrapEl = mountEl.querySelector('[data-lmd-wrap]');
        const tbodyEl = mountEl.querySelector('[data-lmd-tbody]');
        const moreWrap = mountEl.querySelector('[data-lmd-more-wrap]');
        const moreBtn = mountEl.querySelector('[data-lmd-more-btn]');

        let currentFiltered = items;
        let currentLimit = _MXV_PAGE_SIZE;

        const renderRows = (resetScroll = false) => {
            const total = items.length;
            const matchCount = currentFiltered.length;
            const hasQuery = !!(filterInput && filterInput.value.trim().length > 0);

            if (countEl) {
                countEl.textContent = hasQuery
                    ? t('mxv_count_filtered', {
                        shown: matchCount.toLocaleString(locale),
                        total: total.toLocaleString(locale)
                    })
                    : t('lmdv_count_total', { count: total.toLocaleString(locale) });
                countEl.classList.toggle('no-match', hasQuery && matchCount === 0);
            }

            if (clearBtn) {
                clearBtn.hidden = !filterInput || filterInput.value.length === 0;
            }
            if (copyBtn) {
                copyBtn.disabled = matchCount === 0;
            }

            if (total === 0) {
                tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="2">${escapeHtml(t('lmdv_empty'))}</td></tr>`;
                if (moreWrap) moreWrap.hidden = true;
                return;
            }

            if (matchCount === 0) {
                tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="2">${escapeHtml(t('lmdv_no_matches'))}</td></tr>`;
                if (moreWrap) moreWrap.hidden = true;
                return;
            }

            const visibleCount = Math.min(matchCount, currentLimit);
            const parts = new Array(visibleCount);
            for (let i = 0; i < visibleCount; i++) {
                const row = currentFiltered[i];
                parts[i] = '<tr class="mix-viewer-row">'
                    + `<td class="lmd-col-id" title="${escapeHtml(row.idHex)}">${escapeHtml(row.idHex)}</td>`
                    + `<td class="lmd-col-name" title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</td>`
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
                currentFiltered = items;
            } else {
                const tokens = raw.split(/\s+/).filter(Boolean);
                currentFiltered = items.filter((row) => {
                    for (let i = 0; i < tokens.length; i++) {
                        if (!row._haystack.includes(tokens[i])) return false;
                    }
                    return true;
                });
            }
            currentLimit = _MXV_PAGE_SIZE;
            renderRows(true);
        };

        if (filterInput) {
            filterInput.addEventListener('input', () => {
                if (clearBtn) clearBtn.hidden = filterInput.value.length === 0;
                if (inst.filterTimer !== null) {
                    clearTimeout(inst.filterTimer);
                }
                inst.filterTimer = setTimeout(() => {
                    inst.filterTimer = null;
                    if (_mxvIsStale(mountEl, inst, reqGen)) return;
                    applyFilter();
                }, _MXV_FILTER_DEBOUNCE_MS);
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
                const lines = currentFiltered.map((row) => `${row.idHex}\t${row.name}`);
                if (await _mxvCopyToClipboard(lines.join('\n'))) {
                    showNotification(t('mxv_copied_toast', { count: currentFiltered.length.toLocaleString(locale) }), 'success', 2200);
                }
            });
        }

        if (moreBtn) {
            moreBtn.addEventListener('click', () => {
                currentLimit += _MXV_PAGE_SIZE;
                renderRows(false);
            });
        }

        refreshTooltips(mountEl);
        renderRows(true);
    }).catch((err) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;
        const msg = (err && err.message) ? err.message : t('lmdv_error');
        mountEl.innerHTML = `
            <div class="mix-viewer-card">
                <div class="mix-viewer-header">
                    <span class="mix-viewer-title-wrap">
                        <span class="mix-viewer-icon">${ICONS.text}</span>
                        <span class="mix-viewer-title">${escapeHtml(t('lmdv_title'))}</span>
                    </span>
                </div>
                <div class="mix-viewer-state mix-viewer-error">${escapeHtml(msg)}</div>
            </div>
        `;
    });

    return () => cleanupMixInspector(mountEl);
}

function _mxvIsGmdEntry(entry, pane) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const nameLower = String(entry.name || '').trim().toLowerCase();
    if (nameLower === _GMD_CANONICAL_NAME) return true;
    const ft = String(entry.fileType || '').toUpperCase();
    return ft === 'GMD';
}

function _mxvFormatU32Hex(v) {
    return '0x' + ((Number(v) >>> 0).toString(16).toUpperCase().padStart(8, '0'));
}

function _mxvRenderGmdInspector(pane, entry, mountEl, opts = {}) {
    const isPip = !!(opts && opts.mode === 'pip');
    if (!mountEl) {
        if (!isPip) cleanupMixInspector();
        return () => {};
    }
    const inst = _mxvBeginMount(mountEl, isPip);
    const reqGen = inst.gen;
    const target = _mxvBuildMediaTarget(pane, entry);
    if (!target) {
        mountEl.innerHTML = `
            <div class="mix-viewer-card">
                <div class="mix-viewer-state mix-viewer-error">${escapeHtml(t('gmdv_error'))}</div>
            </div>
        `;
        return () => cleanupMixInspector(mountEl);
    }

    const parentGame = (pane && isMixLocation(pane.location) && pane.mixMeta && pane.mixMeta.game)
        ? String(pane.mixMeta.game).toLowerCase()
        : '';
    let hashMode = (parentGame === 'td' || parentGame === 'ra1') ? 'td' : 'ts';

    mountEl.innerHTML = `
        <div class="mix-viewer-card">
            <div class="mix-viewer-header">
                <span class="mix-viewer-title-wrap">
                    <span class="mix-viewer-icon">${ICONS.text}</span>
                    <span class="mix-viewer-title">${escapeHtml(t('gmdv_title'))}</span>
                </span>
                <span class="mix-viewer-count" data-gmd-count>—</span>
            </div>
            <div class="mix-viewer-state">${escapeHtml(t('gmdv_loading'))}</div>
        </div>
    `;

    api.parseGmd({ target }).then((info) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;

        const locale = getCurrentLanguage() || 'en';
        const sections = Array.isArray(info && info.sections) ? info.sections : [];
        const rawEntries = Array.isArray(info && info.entries) ? info.entries : [];
        const hasDescriptions = Number((info && info.describedCount) || 0) > 0;
        const describedCount = Number((info && info.describedCount) || 0);

        const items = rawEntries.map((e) => {
            const name = String((e && e.name) || '');
            const description = String((e && e.description) || '');
            const idTsHex = _mxvFormatU32Hex(e && e.idTs);
            const idTdHex = _mxvFormatU32Hex(e && e.idTd);
            return {
                section: Number((e && e.section) || 0),
                idTsHex,
                idTdHex,
                name,
                description,
                _tsLow: idTsHex.toLowerCase(),
                _tdLow: idTdHex.toLowerCase(),
                _textLow: `${name.toLowerCase()} ${description.toLowerCase()}`
            };
        });

        const sectionSelectHtml = sections.length > 1
            ? `<select class="gmd-viewer-sec-select" data-gmd-section>
                    <option value="-1">${escapeHtml(t('gmdv_all_sections', { count: items.length.toLocaleString(locale) }))}</option>
                    ${sections.map((s) => `<option value="${Number(s.index)}">${escapeHtml(`${s.label} (${Number(s.count || 0).toLocaleString(locale)})`)}</option>`).join('')}
               </select>`
            : '';

        const descChipHtml = hasDescriptions
            ? `<button type="button"
                       class="gmd-viewer-chip"
                       data-gmd-only-desc
                       data-tooltip="${escapeHtml(t('tt_gmdv_only_desc', { count: describedCount.toLocaleString(locale) }))}">${escapeHtml(t('gmdv_only_desc'))}</button>`
            : '';

        const colHeadDesc = hasDescriptions
            ? `<th class="gmd-col-desc">${escapeHtml(t('gmdv_col_desc'))}</th>`
            : '';
        const colSpan = hasDescriptions ? 3 : 2;

        mountEl.innerHTML = `
            <div class="mix-viewer-card">
                <div class="mix-viewer-header">
                    <span class="mix-viewer-title-wrap">
                        <span class="mix-viewer-icon">${ICONS.text}</span>
                        <span class="mix-viewer-title">${escapeHtml(t('gmdv_title'))}</span>
                    </span>
                    <span class="mix-viewer-header-right">
                        <button type="button"
                                class="gmd-viewer-hash-btn"
                                data-gmd-hash
                                data-tooltip="${escapeHtml(t('tt_gmdv_hash_toggle'))}">${hashMode === 'ts' ? 'CRC-32' : 'TD/RA1'}</button>
                        <span class="mix-viewer-count" data-gmd-count></span>
                        <button type="button"
                                class="mix-viewer-copy-btn"
                                data-gmd-copy
                                aria-label="${escapeHtml(t('mxv_btn_copy'))}"
                                data-tooltip="${escapeHtml(t('tt_gmdv_copy'))}">${ICONS.copy}</button>
                    </span>
                </div>
                <div class="mix-viewer-filter-bar gmd-viewer-filter-bar">
                    <div class="gmd-viewer-filter-input-wrap">
                        <span class="mix-viewer-filter-icon">${ICONS.search}</span>
                        <input type="text"
                               class="mix-viewer-filter-input"
                               data-gmd-filter
                               placeholder="${escapeHtml(t('gmdv_filter_placeholder'))}"
                               autocomplete="off"
                               spellcheck="false" />
                        <button type="button"
                                class="mix-viewer-filter-clear"
                                data-gmd-clear
                                title="${escapeHtml(t('mxv_clear_filter'))}"
                                hidden>${ICONS.close}</button>
                    </div>
                    ${sectionSelectHtml}
                    ${descChipHtml}
                </div>
                <div class="mix-viewer-table-wrap" data-gmd-wrap>
                    <table class="mix-viewer-table lmd-viewer-table gmd-viewer-table${hasDescriptions ? ' has-desc' : ''}">
                        <thead>
                            <tr>
                                <th class="lmd-col-id">${escapeHtml(t('lmdv_col_id'))}</th>
                                <th class="lmd-col-name">${escapeHtml(t('mxv_col_name'))}</th>
                                ${colHeadDesc}
                            </tr>
                        </thead>
                        <tbody data-gmd-tbody></tbody>
                    </table>
                    <div class="mix-viewer-more-wrap" data-gmd-more-wrap hidden>
                        <button type="button" class="mix-viewer-more-btn" data-gmd-more-btn></button>
                    </div>
                </div>
            </div>
        `;

        const countEl = mountEl.querySelector('[data-gmd-count]');
        const hashBtn = mountEl.querySelector('[data-gmd-hash]');
        const copyBtn = mountEl.querySelector('[data-gmd-copy]');
        const filterInput = mountEl.querySelector('[data-gmd-filter]');
        const clearBtn = mountEl.querySelector('[data-gmd-clear]');
        const secSel = mountEl.querySelector('[data-gmd-section]');
        const onlyDescBtn = mountEl.querySelector('[data-gmd-only-desc]');
        const wrapEl = mountEl.querySelector('[data-gmd-wrap]');
        const tbodyEl = mountEl.querySelector('[data-gmd-tbody]');
        const moreWrap = mountEl.querySelector('[data-gmd-more-wrap]');
        const moreBtn = mountEl.querySelector('[data-gmd-more-btn]');

        let selectedSection = -1;
        let onlyDescribed = false;
        let currentFiltered = items;
        let currentLimit = _MXV_PAGE_SIZE;

        const renderRows = (resetScroll = false) => {
            const total = items.length;
            const matchCount = currentFiltered.length;
            const isFiltered = !!(
                (filterInput && filterInput.value.trim().length > 0)
                || selectedSection >= 0
                || onlyDescribed
            );

            if (countEl) {
                countEl.textContent = isFiltered
                    ? t('mxv_count_filtered', {
                        shown: matchCount.toLocaleString(locale),
                        total: total.toLocaleString(locale)
                    })
                    : t('lmdv_count_total', { count: total.toLocaleString(locale) });
                countEl.classList.toggle('no-match', isFiltered && matchCount === 0);
            }
            if (clearBtn) {
                clearBtn.hidden = !filterInput || filterInput.value.length === 0;
            }
            if (copyBtn) {
                copyBtn.disabled = matchCount === 0;
            }
            if (total === 0) {
                tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="${colSpan}">${escapeHtml(t('gmdv_empty'))}</td></tr>`;
                if (moreWrap) moreWrap.hidden = true;
                return;
            }
            if (matchCount === 0) {
                tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="${colSpan}">${escapeHtml(t('gmdv_no_matches'))}</td></tr>`;
                if (moreWrap) moreWrap.hidden = true;
                return;
            }

            const visibleCount = Math.min(matchCount, currentLimit);
            const useTs = hashMode === 'ts';
            const parts = new Array(visibleCount);
            for (let i = 0; i < visibleCount; i++) {
                const row = currentFiltered[i];
                const hex = useTs ? row.idTsHex : row.idTdHex;
                if (hasDescriptions) {
                    parts[i] = '<tr class="mix-viewer-row">'
                        + `<td class="lmd-col-id" title="${escapeHtml(hex)}">${escapeHtml(hex)}</td>`
                        + `<td class="lmd-col-name" title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</td>`
                        + `<td class="gmd-col-desc" title="${escapeHtml(row.description)}">${escapeHtml(row.description)}</td>`
                        + '</tr>';
                } else {
                    parts[i] = '<tr class="mix-viewer-row">'
                        + `<td class="lmd-col-id" title="${escapeHtml(hex)}">${escapeHtml(hex)}</td>`
                        + `<td class="lmd-col-name" title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</td>`
                        + '</tr>';
                }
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
            const tokens = raw ? raw.split(/\s+/).filter(Boolean) : [];
            const useTs = hashMode === 'ts';
            if (tokens.length === 0 && selectedSection < 0 && !onlyDescribed) {
                currentFiltered = items;
            } else {
                const out = [];
                for (let i = 0; i < items.length; i++) {
                    const row = items[i];
                    if (selectedSection >= 0 && row.section !== selectedSection) continue;
                    if (onlyDescribed && row.description.length === 0) continue;
                    let matched = true;
                    if (tokens.length > 0) {
                        const hexLow = useTs ? row._tsLow : row._tdLow;
                        for (let j = 0; j < tokens.length; j++) {
                            const tok = tokens[j];
                            if (!row._textLow.includes(tok) && !hexLow.includes(tok)) {
                                matched = false;
                                break;
                            }
                        }
                    }
                    if (matched) out.push(row);
                }
                currentFiltered = out;
            }
            currentLimit = _MXV_PAGE_SIZE;
            renderRows(true);
        };

        if (hashBtn) {
            hashBtn.addEventListener('click', () => {
                hashMode = hashMode === 'ts' ? 'td' : 'ts';
                hashBtn.textContent = hashMode === 'ts' ? 'CRC-32' : 'TD/RA1';
                applyFilter();
            });
        }
        if (secSel) {
            secSel.addEventListener('change', () => {
                selectedSection = Number(secSel.value);
                if (selectedSection >= 0 && sections[selectedSection] && sections[selectedSection].defaultHash) {
                    hashMode = sections[selectedSection].defaultHash === 'td' ? 'td' : 'ts';
                    if (hashBtn) hashBtn.textContent = hashMode === 'ts' ? 'CRC-32' : 'TD/RA1';
                }
                applyFilter();
            });
        }
        if (onlyDescBtn) {
            onlyDescBtn.addEventListener('click', () => {
                onlyDescribed = !onlyDescribed;
                onlyDescBtn.classList.toggle('active', onlyDescribed);
                applyFilter();
            });
        }
        if (filterInput) {
            filterInput.addEventListener('input', () => {
                if (clearBtn) clearBtn.hidden = filterInput.value.length === 0;
                if (inst.filterTimer !== null) clearTimeout(inst.filterTimer);
                inst.filterTimer = setTimeout(() => {
                    inst.filterTimer = null;
                    if (_mxvIsStale(mountEl, inst, reqGen)) return;
                    applyFilter();
                }, 90);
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
                const useTs = hashMode === 'ts';
                const lines = currentFiltered.map((row) => {
                    const hex = useTs ? row.idTsHex : row.idTdHex;
                    return hasDescriptions ? `${hex}\t${row.name}\t${row.description}` : `${hex}\t${row.name}`;
                });
                if (await _mxvCopyToClipboard(lines.join('\n'))) {
                    showNotification(t('mxv_copied_toast', { count: currentFiltered.length.toLocaleString(locale) }), 'success', 2200);
                }
            });
        }
        if (moreBtn) {
            moreBtn.addEventListener('click', () => {
                currentLimit += _MXV_PAGE_SIZE;
                renderRows(false);
            });
        }

        refreshTooltips(mountEl);
        renderRows(true);
    }).catch((err) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;
        const msg = (err && err.message) ? err.message : t('gmdv_error');
        mountEl.innerHTML = `
            <div class="mix-viewer-card">
                <div class="mix-viewer-header">
                    <span class="mix-viewer-title-wrap">
                        <span class="mix-viewer-icon">${ICONS.text}</span>
                        <span class="mix-viewer-title">${escapeHtml(t('gmdv_title'))}</span>
                    </span>
                </div>
                <div class="mix-viewer-state mix-viewer-error">${escapeHtml(msg)}</div>
            </div>
        `;
    });

    return () => cleanupMixInspector(mountEl);
}

function _mxvIsGmcEntry(entry, pane) {
    if (!entry || entry.isDir) return false;
    if (pane && isBagLocation(pane.location)) return false;
    const nameLower = String(entry.name || '').trim().toLowerCase();
    if (nameLower === _GMC_CANONICAL_NAME) return true;
    const ft = String(entry.fileType || '').toUpperCase();
    return ft === 'GMC';
}

function _mxvGmcTypeKey(tc) {
    if (!tc || typeof tc !== 'object') return '';
    if (tc.typeId !== null && tc.typeId !== undefined && Number.isFinite(Number(tc.typeId))) {
        return `id:${Number(tc.typeId)}`;
    }
    return `name:${String(tc.typeName || '').trim().toLowerCase()}`;
}

function _mxvNormalizeGmcTypeCounts(rawList) {
    if (!Array.isArray(rawList) || rawList.length === 0) return [];
    const out = [];
    for (let i = 0; i < rawList.length; i++) {
        const tc = rawList[i];
        if (!tc || typeof tc !== 'object') continue;
        const typeId = (tc.typeId !== null && tc.typeId !== undefined && Number.isFinite(Number(tc.typeId)))
            ? Number(tc.typeId)
            : null;
        const typeName = String(tc.typeName || (typeId !== null ? `#${typeId}` : 'unknown')).trim();
        const count = Number(tc.count || 0);
        if (!typeName && count <= 0) continue;
        out.push({
            typeId,
            typeName,
            typeNameLow: typeName.toLowerCase(),
            count: Number.isFinite(count) ? count : 0,
            key: _mxvGmcTypeKey({ typeId, typeName })
        });
    }
    out.sort((a, b) => (b.count - a.count) || a.typeName.localeCompare(b.typeName, undefined, { numeric: true, sensitivity: 'base' }));
    return out;
}

function _mxvBuildGmcDetailRowHtml(row, colSpan, hasGameInfo, locale, selectedTypeKey) {
    const metaParts = [
        `<span class="gmc-detail-kv"><span class="gmc-detail-k">${escapeHtml(t('gmcv_col_crc'))}</span><code class="gmc-detail-v gmc-detail-crc">${escapeHtml(row.crcHex)}</code></span>`
    ];
    if (hasGameInfo) {
        const gameLabel = row.gameName && row.gameTag && row.gameName !== row.gameTag
            ? `${row.gameName} (${row.gameTag})`
            : (row.gameName || row.gameTag || '—');
        metaParts.push(
            `<span class="gmc-detail-kv"><span class="gmc-detail-k">${escapeHtml(t('gmcv_col_game'))}</span><span class="gmc-detail-v">${escapeHtml(gameLabel)}</span></span>`
        );
    }
    metaParts.push(
        `<span class="gmc-detail-kv"><span class="gmc-detail-k">${escapeHtml(t('gmcv_col_files'))}</span><span class="gmc-detail-v gmc-detail-num">${escapeHtml(row.fileCount.toLocaleString(locale))}</span></span>`
    );
    if (hasGameInfo) {
        const lmdVal = row.lmdIndices.length > 0
            ? row.lmdIndices.map((n) => `#${n}`).join(', ')
            : '—';
        metaParts.push(
            `<span class="gmc-detail-kv"><span class="gmc-detail-k">${escapeHtml(t('gmcv_col_lmd'))}</span><span class="gmc-detail-v gmc-detail-num">${escapeHtml(lmdVal)}</span></span>`
        );
    }

    const pillsHtml = row.typeCounts.length > 0
        ? row.typeCounts.map((tc) => {
            const active = selectedTypeKey !== null && selectedTypeKey === tc.key;
            return `<button type="button" class="gmc-detail-type-pill${active ? ' active' : ''}" data-gmc-type-key="${escapeHtml(tc.key)}" data-gmc-type-name="${escapeHtml(tc.typeName)}" aria-pressed="${active ? 'true' : 'false'}">`
                + `<span class="gmc-type-chip-name">${escapeHtml(tc.typeName)}</span>`
                + `<span class="gmc-type-chip-count">\u00D7${escapeHtml(tc.count.toLocaleString(locale))}</span>`
                + '</button>';
        }).join('')
        : '<span class="gmc-muted">—</span>';

    return `<tr class="gmc-detail-row" data-gmc-detail-for="${row.index}">`
        + `<td class="gmc-detail-cell" colspan="${colSpan}">`
        + '<div class="gmc-detail-box">'
        + `<div class="gmc-detail-meta">${metaParts.join('')}</div>`
        + `<div class="gmc-detail-types">${pillsHtml}</div>`
        + '</div>'
        + '</td>'
        + '</tr>';
}

function _mxvRenderGmcInspector(pane, entry, mountEl, opts = {}) {
    const isPip = !!(opts && opts.mode === 'pip');
    if (!mountEl) {
        if (!isPip) cleanupMixInspector();
        return () => {};
    }
    const inst = _mxvBeginMount(mountEl, isPip);
    const reqGen = inst.gen;
    const target = _mxvBuildMediaTarget(pane, entry);
    if (!target) {
        mountEl.innerHTML = `
            <div class="mix-viewer-card gmc-viewer-card">
                <div class="mix-viewer-state mix-viewer-error">${escapeHtml(t('gmcv_error'))}</div>
            </div>
        `;
        return () => cleanupMixInspector(mountEl);
    }

    mountEl.innerHTML = `
        <div class="mix-viewer-card gmc-viewer-card">
            <div class="mix-viewer-header">
                <span class="mix-viewer-title-wrap">
                    <span class="mix-viewer-icon">${ICONS.text}</span>
                    <span class="mix-viewer-title">${escapeHtml(t('gmcv_title'))}</span>
                </span>
                <span class="mix-viewer-count" data-gmc-count>—</span>
            </div>
            <div class="mix-viewer-state">${escapeHtml(t('gmcv_loading'))}</div>
        </div>
    `;

    api.parseGmc({ target }).then((info) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;

        const locale = getCurrentLanguage() || 'en';
        const formatVariant = String((info && info.formatVariant) || '').toLowerCase() === 'classic' ? 'classic' : 'v5';
        const signatureHex = String((info && info.signatureHex) || '').trim();
        const hasGameInfo = !!(info && info.hasGameInfo);
        const rawEntries = Array.isArray(info && info.entries) ? info.entries : [];
        const games = Array.isArray(info && info.games) ? info.games : [];
        const typeTotals = _mxvNormalizeGmcTypeCounts(info && info.typeTotals);
        const topTypes = typeTotals.slice(0, 5);
        const topTypeKeys = new Set(topTypes.map((tc) => tc.key));

        const items = new Array(rawEntries.length);
        const itemsByIndex = new Map();
        let computedFileEntries = 0;
        let computedLmdCount = 0;

        for (let idx = 0; idx < rawEntries.length; idx++) {
            const e = rawEntries[idx];
            const index = (e && e.index !== null && e.index !== undefined && Number.isFinite(Number(e.index)))
                ? Number(e.index)
                : idx;
            const crcHex = (e && e.crcHex) ? String(e.crcHex) : _mxvFormatU32Hex(e && e.crc);
            const gameId = (e && e.gameId !== null && e.gameId !== undefined && Number.isFinite(Number(e.gameId)))
                ? Number(e.gameId)
                : null;
            const gameTag = String((e && e.gameTag) || '').trim();
            const gameName = String((e && e.gameName) || '').trim();
            const gameKey = gameId !== null
                ? `id:${gameId}`
                : `tag:${(gameTag || gameName).toLowerCase()}`;
            const fileCount = (e && Number.isFinite(Number(e.fileCount))) ? Number(e.fileCount) : 0;
            const lmdIndices = Array.isArray(e && e.lmdIndices)
                ? e.lmdIndices.map((n) => Number(n)).filter((n) => Number.isFinite(n))
                : [];
            const typeCounts = _mxvNormalizeGmcTypeCounts(e && e.typeCounts);
            const typeKeys = new Set(typeCounts.map((tc) => tc.key));
            const lmdHay = lmdIndices.length > 0
                ? lmdIndices.map((n) => `${n} #${n}`).join(' ')
                : '';
            const typesHay = typeCounts.map((tc) => tc.typeNameLow).join(' ');

            computedFileEntries += fileCount;
            if (lmdIndices.length > 0) computedLmdCount++;

            const row = {
                index,
                crcHex,
                gameId,
                gameTag,
                gameName,
                gameKey,
                fileCount,
                lmdIndices,
                typeCounts,
                _typeKeys: typeKeys,
                _haystack: `${crcHex.toLowerCase()} ${gameTag.toLowerCase()} ${gameName.toLowerCase()} ${lmdHay} ${typesHay}`
            };
            items[idx] = row;
            itemsByIndex.set(index, row);
        }

        const mixCount = Number.isFinite(Number(info && info.mixCount)) ? Number(info.mixCount) : items.length;
        const totalFileEntries = Number.isFinite(Number(info && info.totalFileEntries))
            ? Number(info.totalFileEntries)
            : computedFileEntries;
        const lmdMixCount = Number.isFinite(Number(info && info.lmdMixCount))
            ? Number(info.lmdMixCount)
            : computedLmdCount;

        const variantLabel = formatVariant === 'classic' ? t('gmcv_badge_classic') : t('gmcv_badge_v5');
        const variantBadgeCls = formatVariant === 'v5'
            ? 'mix-viewer-badge mix-viewer-badge-game'
            : 'mix-viewer-badge';
        const variantBadgeHtml = `<span class="${variantBadgeCls}"${signatureHex ? ` title="${escapeHtml(signatureHex)}"` : ''}>${escapeHtml(variantLabel)}</span>`;

        const summaryStatsParts = [
            `<span class="gmc-stat-pill">${escapeHtml(t('gmcv_stat_mixes', { count: mixCount.toLocaleString(locale) }))}</span>`,
            `<span class="gmc-stat-pill">${escapeHtml(t('gmcv_stat_files', { count: totalFileEntries.toLocaleString(locale) }))}</span>`
        ];
        if (hasGameInfo) {
            summaryStatsParts.push(
                `<span class="gmc-stat-pill gmc-stat-pill-lmd">${escapeHtml(t('gmcv_stat_lmd', { count: lmdMixCount.toLocaleString(locale) }))}</span>`
            );
        }

        const summaryTypesHtml = topTypes.length > 0
            ? `<div class="gmc-summary-types" data-gmc-summary-types>`
                + topTypes.map((tc) =>
                    `<button type="button" class="gmc-type-chip" data-gmc-type-key="${escapeHtml(tc.key)}" data-gmc-type-name="${escapeHtml(tc.typeName)}" aria-pressed="false" title="${escapeHtml(`${tc.typeName} \u00D7${tc.count.toLocaleString(locale)}`)}">`
                    + `<span class="gmc-type-chip-name">${escapeHtml(tc.typeName)}</span>`
                    + `<span class="gmc-type-chip-count">\u00D7${escapeHtml(tc.count.toLocaleString(locale))}</span>`
                    + '</button>'
                ).join('')
                + '<span class="gmc-extra-type-slot" data-gmc-extra-type hidden></span>'
                + '</div>'
            : '<div class="gmc-summary-types" data-gmc-summary-types hidden><span class="gmc-extra-type-slot" data-gmc-extra-type hidden></span></div>';

        const gameSelectHtml = games.length > 1
            ? `<select class="gmd-viewer-sec-select gmc-game-select" data-gmc-game>
                    <option value="">${escapeHtml(t('gmcv_all_games', { count: items.length.toLocaleString(locale) }))}</option>
                    ${games.map((g) => {
                        const gId = (g && g.gameId !== null && g.gameId !== undefined && Number.isFinite(Number(g.gameId)))
                            ? Number(g.gameId)
                            : null;
                        const gTag = String((g && g.gameTag) || '').trim();
                        const gName = String((g && g.gameName) || '').trim();
                        const gKey = gId !== null ? `id:${gId}` : `tag:${(gTag || gName).toLowerCase()}`;
                        const gLabel = gName || gTag || (gId !== null ? `#${gId}` : '—');
                        const gCount = Number((g && g.count) || 0).toLocaleString(locale);
                        return `<option value="${escapeHtml(gKey)}">${escapeHtml(`${gLabel} (${gCount})`)}</option>`;
                    }).join('')}
               </select>`
            : '';

        const lmdChipHtml = lmdMixCount > 0
            ? `<button type="button"
                       class="gmd-viewer-chip gmc-lmd-chip"
                       data-gmc-only-lmd
                       aria-pressed="false"
                       data-tooltip="${escapeHtml(t('tt_gmcv_only_lmd', { count: lmdMixCount.toLocaleString(locale) }))}">${escapeHtml(t('gmcv_only_lmd'))}</button>`
            : '';

        const colSpan = hasGameInfo ? 5 : 3;
        const headColsHtml = hasGameInfo
            ? `<th class="gmc-col-crc">${escapeHtml(t('gmcv_col_crc'))}</th>`
                + `<th class="gmc-col-game">${escapeHtml(t('gmcv_col_game'))}</th>`
                + `<th class="gmc-col-files">${escapeHtml(t('gmcv_col_files'))}</th>`
                + `<th class="gmc-col-lmd">${escapeHtml(t('gmcv_col_lmd'))}</th>`
                + `<th class="gmc-col-types">${escapeHtml(t('gmcv_col_types'))}</th>`
            : `<th class="gmc-col-crc">${escapeHtml(t('gmcv_col_crc'))}</th>`
                + `<th class="gmc-col-files">${escapeHtml(t('gmcv_col_files'))}</th>`
                + `<th class="gmc-col-types">${escapeHtml(t('gmcv_col_types'))}</th>`;

        mountEl.innerHTML = `
            <div class="mix-viewer-card gmc-viewer-card">
                <div class="mix-viewer-header">
                    <span class="mix-viewer-title-wrap">
                        <span class="mix-viewer-icon">${ICONS.text}</span>
                        <span class="mix-viewer-title">${escapeHtml(t('gmcv_title'))}</span>
                    </span>
                    <span class="mix-viewer-header-right">
                        ${variantBadgeHtml}
                        <span class="mix-viewer-count" data-gmc-count></span>
                        <button type="button"
                                class="mix-viewer-copy-btn"
                                data-gmc-copy
                                aria-label="${escapeHtml(t('mxv_btn_copy'))}"
                                data-tooltip="${escapeHtml(t('tt_gmcv_copy'))}">${ICONS.copy}</button>
                    </span>
                </div>
                <div class="gmc-summary-bar">
                    <div class="gmc-summary-stats">${summaryStatsParts.join('')}</div>
                    ${summaryTypesHtml}
                </div>
                <div class="mix-viewer-filter-bar gmd-viewer-filter-bar">
                    <div class="gmd-viewer-filter-input-wrap">
                        <span class="mix-viewer-filter-icon">${ICONS.search}</span>
                        <input type="text"
                               class="mix-viewer-filter-input"
                               data-gmc-filter
                               placeholder="${escapeHtml(t('gmcv_filter_placeholder'))}"
                               autocomplete="off"
                               spellcheck="false" />
                        <button type="button"
                                class="mix-viewer-filter-clear"
                                data-gmc-clear
                                title="${escapeHtml(t('mxv_clear_filter'))}"
                                hidden>${ICONS.close}</button>
                    </div>
                    ${gameSelectHtml}
                    ${lmdChipHtml}
                </div>
                <div class="mix-viewer-table-wrap gmc-viewer-table-wrap" data-gmc-wrap>
                    <table class="mix-viewer-table gmc-viewer-table${hasGameInfo ? ' has-game-info' : ' is-classic'}">
                        <thead>
                            <tr>${headColsHtml}</tr>
                        </thead>
                        <tbody data-gmc-tbody></tbody>
                    </table>
                    <div class="mix-viewer-more-wrap" data-gmc-more-wrap hidden>
                        <button type="button" class="mix-viewer-more-btn" data-gmc-more-btn></button>
                    </div>
                </div>
            </div>
        `;

        const countEl = mountEl.querySelector('[data-gmc-count]');
        const copyBtn = mountEl.querySelector('[data-gmc-copy]');
        const summaryTypesEl = mountEl.querySelector('[data-gmc-summary-types]');
        const extraTypeSlot = mountEl.querySelector('[data-gmc-extra-type]');
        const filterInput = mountEl.querySelector('[data-gmc-filter]');
        const clearBtn = mountEl.querySelector('[data-gmc-clear]');
        const gameSel = mountEl.querySelector('[data-gmc-game]');
        const onlyLmdBtn = mountEl.querySelector('[data-gmc-only-lmd]');
        const wrapEl = mountEl.querySelector('[data-gmc-wrap]');
        const tbodyEl = mountEl.querySelector('[data-gmc-tbody]');
        const moreWrap = mountEl.querySelector('[data-gmc-more-wrap]');
        const moreBtn = mountEl.querySelector('[data-gmc-more-btn]');

        if (wrapEl) {
            wrapEl.addEventListener('dblclick', (ev) => {
                ev.stopPropagation();
            });
        }

        let selectedGame = '';
        let onlyLmd = false;
        let selectedTypeKey = null;
        let selectedTypeName = '';
        let currentFiltered = items;
        let currentLimit = _MXV_PAGE_SIZE;
        const expandedIndices = new Set();
        const detailHint = t('gmcv_detail_hint');

        const syncTypeChipsUi = () => {
            if (summaryTypesEl) {
                const btns = summaryTypesEl.querySelectorAll('button[data-gmc-type-key]');
                for (let i = 0; i < btns.length; i++) {
                    const btn = btns[i];
                    const active = selectedTypeKey !== null && btn.getAttribute('data-gmc-type-key') === selectedTypeKey;
                    btn.classList.toggle('active', active);
                    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
                }
            }
            if (extraTypeSlot) {
                const needsExtra = selectedTypeKey !== null && !topTypeKeys.has(selectedTypeKey);
                if (needsExtra) {
                    extraTypeSlot.innerHTML = `<button type="button" class="gmc-type-chip active gmc-type-chip-extra" data-gmc-type-key="${escapeHtml(selectedTypeKey)}" data-gmc-type-name="${escapeHtml(selectedTypeName)}" aria-pressed="true">`
                        + `<span class="gmc-type-chip-name">${escapeHtml(selectedTypeName)}</span>`
                        + `<span class="gmc-type-chip-close" aria-hidden="true">${ICONS.close}</span>`
                        + '</button>';
                    extraTypeSlot.hidden = false;
                    if (summaryTypesEl) summaryTypesEl.hidden = false;
                } else {
                    extraTypeSlot.innerHTML = '';
                    extraTypeSlot.hidden = true;
                    if (summaryTypesEl && topTypes.length === 0) summaryTypesEl.hidden = true;
                }
            }
        };

        const renderRows = (resetScroll = false) => {
            const total = items.length;
            const matchCount = currentFiltered.length;
            const isFiltered = !!(
                (filterInput && filterInput.value.trim().length > 0)
                || selectedGame !== ''
                || onlyLmd
                || selectedTypeKey !== null
            );

            if (countEl) {
                countEl.textContent = isFiltered
                    ? t('mxv_count_filtered', {
                        shown: matchCount.toLocaleString(locale),
                        total: total.toLocaleString(locale)
                    })
                    : t('gmcv_count_total', { count: total.toLocaleString(locale) });
                countEl.classList.toggle('no-match', isFiltered && matchCount === 0);
            }
            if (clearBtn) {
                clearBtn.hidden = !filterInput || filterInput.value.length === 0;
            }
            if (copyBtn) {
                copyBtn.disabled = matchCount === 0;
            }
            if (total === 0) {
                tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="${colSpan}">${escapeHtml(t('gmcv_empty'))}</td></tr>`;
                if (moreWrap) moreWrap.hidden = true;
                return;
            }
            if (matchCount === 0) {
                tbodyEl.innerHTML = `<tr class="mix-viewer-empty-row"><td colspan="${colSpan}">${escapeHtml(t('gmcv_no_matches'))}</td></tr>`;
                if (moreWrap) moreWrap.hidden = true;
                return;
            }

            const visibleCount = Math.min(matchCount, currentLimit);
            const parts = [];
            for (let i = 0; i < visibleCount; i++) {
                const row = currentFiltered[i];
                const isExpanded = expandedIndices.has(row.index);
                const inlineLimit = row.typeCounts.length <= 4 ? row.typeCounts.length : 3;
                let typesHtml = '';
                if (row.typeCounts.length > 0) {
                    const pillParts = [];
                    for (let j = 0; j < inlineLimit; j++) {
                        const tc = row.typeCounts[j];
                        const isMatch = selectedTypeKey !== null && tc.key === selectedTypeKey;
                        pillParts.push(
                            `<span class="gmc-inline-type-pill${isMatch ? ' is-match' : ''}">`
                            + `${escapeHtml(tc.typeName)} <span class="gmc-inline-type-cnt">\u00D7${escapeHtml(tc.count.toLocaleString(locale))}</span>`
                            + '</span>'
                        );
                    }
                    if (row.typeCounts.length > inlineLimit) {
                        const restCount = row.typeCounts.length - inlineLimit;
                        const restTitle = row.typeCounts
                            .slice(inlineLimit)
                            .map((tc) => `${tc.typeName} \u00D7${tc.count.toLocaleString(locale)}`)
                            .join(', ');
                        pillParts.push(`<span class="gmc-type-more" title="${escapeHtml(restTitle)}">+${restCount}</span>`);
                    }
                    typesHtml = `<div class="gmc-inline-types">${pillParts.join('')}</div>`;
                } else {
                    typesHtml = '<span class="gmc-muted">—</span>';
                }

                let cellsHtml = `<td class="gmc-col-crc" title="${escapeHtml(row.crcHex)}">`
                    + `<span class="gmc-crc-wrap"><span class="gmc-chevron" aria-hidden="true">${ICONS.chevronRight}</span><span class="gmc-crc-hex">${escapeHtml(row.crcHex)}</span></span>`
                    + '</td>';

                if (hasGameInfo) {
                    const gameBadge = row.gameTag || row.gameName;
                    const gameTitle = row.gameName || row.gameTag || '';
                    cellsHtml += `<td class="gmc-col-game" title="${escapeHtml(gameTitle)}">`
                        + (gameBadge
                            ? `<span class="mix-viewer-badge mix-viewer-badge-game gmc-game-badge">${escapeHtml(gameBadge)}</span>`
                            : '<span class="gmc-muted">—</span>')
                        + '</td>';
                }

                cellsHtml += `<td class="gmc-col-files">${escapeHtml(row.fileCount.toLocaleString(locale))}</td>`;

                if (hasGameInfo) {
                    const lmdLabel = row.lmdIndices.length > 0
                        ? row.lmdIndices.map((n) => `#${n}`).join(', ')
                        : '';
                    cellsHtml += `<td class="gmc-col-lmd" title="${escapeHtml(lmdLabel)}">`
                        + (lmdLabel
                            ? `<span class="gmc-lmd-pill">${escapeHtml(lmdLabel)}</span>`
                            : '<span class="gmc-muted">—</span>')
                        + '</td>';
                }

                cellsHtml += `<td class="gmc-col-types">${typesHtml}</td>`;

                parts.push(
                    `<tr class="mix-viewer-row gmc-entry-row${isExpanded ? ' is-expanded' : ''}" data-gmc-row-idx="${row.index}" tabindex="0" aria-expanded="${isExpanded ? 'true' : 'false'}" title="${escapeHtml(detailHint)}">`
                    + cellsHtml
                    + '</tr>'
                );

                if (isExpanded) {
                    parts.push(_mxvBuildGmcDetailRowHtml(row, colSpan, hasGameInfo, locale, selectedTypeKey));
                }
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
            const tokens = raw ? raw.split(/\s+/).filter(Boolean) : [];
            if (tokens.length === 0 && selectedGame === '' && !onlyLmd && selectedTypeKey === null) {
                currentFiltered = items;
            } else {
                const out = [];
                for (let i = 0; i < items.length; i++) {
                    const row = items[i];
                    if (selectedGame !== '' && row.gameKey !== selectedGame) continue;
                    if (onlyLmd && row.lmdIndices.length === 0) continue;
                    if (selectedTypeKey !== null && !row._typeKeys.has(selectedTypeKey)) continue;
                    let matched = true;
                    if (tokens.length > 0) {
                        for (let j = 0; j < tokens.length; j++) {
                            if (!row._haystack.includes(tokens[j])) {
                                matched = false;
                                break;
                            }
                        }
                    }
                    if (matched) out.push(row);
                }
                currentFiltered = out;
            }
            currentLimit = _MXV_PAGE_SIZE;
            syncTypeChipsUi();
            renderRows(true);
        };

        const toggleTypeFilter = (typeKey, typeName) => {
            if (!typeKey) return;
            if (selectedTypeKey === typeKey) {
                selectedTypeKey = null;
                selectedTypeName = '';
            } else {
                selectedTypeKey = typeKey;
                selectedTypeName = String(typeName || '');
            }
            applyFilter();
        };

        const toggleRowExpand = (trEl) => {
            if (!trEl) return;
            const rawIdx = trEl.getAttribute('data-gmc-row-idx');
            const idx = Number(rawIdx);
            if (!Number.isFinite(idx)) return;
            const row = itemsByIndex.get(idx);
            if (!row) return;

            if (expandedIndices.has(idx)) {
                expandedIndices.delete(idx);
                trEl.classList.remove('is-expanded');
                trEl.setAttribute('aria-expanded', 'false');
                const next = trEl.nextElementSibling;
                if (next && next.classList.contains('gmc-detail-row') && Number(next.getAttribute('data-gmc-detail-for')) === idx) {
                    next.remove();
                }
            } else {
                expandedIndices.add(idx);
                trEl.classList.add('is-expanded');
                trEl.setAttribute('aria-expanded', 'true');
                const next = trEl.nextElementSibling;
                if (!next || !next.classList.contains('gmc-detail-row') || Number(next.getAttribute('data-gmc-detail-for')) !== idx) {
                    trEl.insertAdjacentHTML('afterend', _mxvBuildGmcDetailRowHtml(row, colSpan, hasGameInfo, locale, selectedTypeKey));
                }
            }
        };

        if (summaryTypesEl) {
            summaryTypesEl.addEventListener('click', (ev) => {
                const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-gmc-type-key]') : null;
                if (!btn) return;
                toggleTypeFilter(btn.getAttribute('data-gmc-type-key'), btn.getAttribute('data-gmc-type-name'));
            });
        }

        if (tbodyEl) {
            tbodyEl.addEventListener('click', (ev) => {
                const typeBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-gmc-type-key]') : null;
                if (typeBtn) {
                    ev.stopPropagation();
                    toggleTypeFilter(typeBtn.getAttribute('data-gmc-type-key'), typeBtn.getAttribute('data-gmc-type-name'));
                    return;
                }
                const trEl = ev.target && ev.target.closest ? ev.target.closest('tr.gmc-entry-row') : null;
                if (!trEl) return;
                const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
                if (sel && sel.toString().length > 0) return;
                toggleRowExpand(trEl);
            });
            tbodyEl.addEventListener('keydown', (ev) => {
                if (ev.key !== 'Enter' && ev.key !== ' ') return;
                const trEl = ev.target && ev.target.closest ? ev.target.closest('tr.gmc-entry-row') : null;
                if (!trEl || ev.target !== trEl) return;
                ev.preventDefault();
                toggleRowExpand(trEl);
            });
        }

        if (gameSel) {
            gameSel.addEventListener('change', () => {
                selectedGame = String(gameSel.value || '');
                applyFilter();
            });
        }

        if (onlyLmdBtn) {
            onlyLmdBtn.addEventListener('click', () => {
                onlyLmd = !onlyLmd;
                onlyLmdBtn.classList.toggle('active', onlyLmd);
                onlyLmdBtn.setAttribute('aria-pressed', onlyLmd ? 'true' : 'false');
                applyFilter();
            });
        }

        if (filterInput) {
            filterInput.addEventListener('input', () => {
                if (clearBtn) clearBtn.hidden = filterInput.value.length === 0;
                if (inst.filterTimer !== null) clearTimeout(inst.filterTimer);
                inst.filterTimer = setTimeout(() => {
                    inst.filterTimer = null;
                    if (_mxvIsStale(mountEl, inst, reqGen)) return;
                    applyFilter();
                }, _MXV_FILTER_DEBOUNCE_MS);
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
                const lines = currentFiltered.map((row) => {
                    const gameCol = row.gameTag || row.gameName || '';
                    const lmdCol = row.lmdIndices.length > 0 ? row.lmdIndices.join(', ') : '';
                    const typesCol = row.typeCounts.map((tc) => `${tc.typeName} \u00D7${tc.count}`).join(', ');
                    return `${row.crcHex}\t${gameCol}\t${row.fileCount}\t${lmdCol}\t${typesCol}`;
                });
                if (await _mxvCopyToClipboard(lines.join('\n'))) {
                    showNotification(t('mxv_copied_toast', { count: currentFiltered.length.toLocaleString(locale) }), 'success', 2200);
                }
            });
        }

        if (moreBtn) {
            moreBtn.addEventListener('click', () => {
                currentLimit += _MXV_PAGE_SIZE;
                renderRows(false);
            });
        }

        refreshTooltips(mountEl);
        syncTypeChipsUi();
        renderRows(true);
    }).catch((err) => {
        if (_mxvIsStale(mountEl, inst, reqGen)) return;
        const msg = (err && err.message) ? err.message : t('gmcv_error');
        mountEl.innerHTML = `
            <div class="mix-viewer-card gmc-viewer-card">
                <div class="mix-viewer-header">
                    <span class="mix-viewer-title-wrap">
                        <span class="mix-viewer-icon">${ICONS.text}</span>
                        <span class="mix-viewer-title">${escapeHtml(t('gmcv_title'))}</span>
                    </span>
                </div>
                <div class="mix-viewer-state mix-viewer-error">${escapeHtml(msg)}</div>
            </div>
        `;
    });

    return () => cleanupMixInspector(mountEl);
}

export function registerMixViewer() {
    registerViewer({
        id: 'gmc',
        priority: 24,
        labelKey: 'viewer_label_gmc',
        inspectAsSelectable: true,
        canHandle(entry, pane) {
            return _mxvIsGmcEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _mxvRenderGmcInspector(pane, entry, mountEl, opts);
        },
        cleanup: cleanupMixInspector,
        getRowIconKey() {
            return 'text';
        },
        onDoubleClick() {
            const drawer = document.getElementById('inspectorDrawer');
            if (drawer && drawer.classList.contains('collapsed')) {
                toggleInspectorDrawer(true);
                return true;
            }
            return false;
        }
    });

    registerViewer({
        id: 'gmd',
        priority: 24,
        labelKey: 'viewer_label_gmd',
        inspectAsSelectable: true,
        canHandle(entry, pane) {
            return _mxvIsGmdEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _mxvRenderGmdInspector(pane, entry, mountEl, opts);
        },
        cleanup: cleanupMixInspector,
        getRowIconKey() {
            return 'text';
        },
        onDoubleClick() {
            const drawer = document.getElementById('inspectorDrawer');
            if (drawer && drawer.classList.contains('collapsed')) {
                toggleInspectorDrawer(true);
                return true;
            }
            return false;
        }
    });

    registerViewer({
        id: 'lmd',
        priority: 24,
        labelKey: 'viewer_label_lmd',
        inspectAsSelectable: true,
        canHandle(entry, pane) {
            return _mxvIsLmdEntry(entry, pane);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _mxvRenderLmdInspector(pane, entry, mountEl, opts);
        },
        cleanup: cleanupMixInspector,
        getRowIconKey() {
            return 'text';
        },
        onDoubleClick() {
            const drawer = document.getElementById('inspectorDrawer');
            if (drawer && drawer.classList.contains('collapsed')) {
                toggleInspectorDrawer(true);
                return true;
            }
            return false;
        }
    });

    registerViewer({
        id: 'mix',
        priority: 22,
        labelKey: 'viewer_label_mix',
        inspectAsSelectable: true,
        includesFileMeta: true,
        canHandle(entry, pane) {
            if (!entry || entry.isDir) return false;
            if (pane && isBagLocation(pane.location)) return false;
            return entry.isMix === true || _mxvHasMixExt(entry.name);
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _mxvRenderMixInspector(pane, entry, mountEl, opts);
        },
        cleanup: cleanupMixInspector,
        getRowIconKey() {
            return 'mix';
        }
    });
}
