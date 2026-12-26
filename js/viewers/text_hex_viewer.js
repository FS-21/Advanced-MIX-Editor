/**
 * Advanced MIX Editor — Text/INI Virtualized Editor & Hex Dump Inspector Viewers
 * Registers 'text' (priority 8) and 'hex' (priority 1, on-demand)
 * on ViewerRegistry.
 *
 * Multi-instance safe: all per-viewer state is stored in WeakMap<HTMLElement, inst>
 * keyed by mount element so docked Inspector and floating PiP windows stay isolated.
 */

import { ICONS, TEXT_EXTENSIONS } from '../core/constants.js';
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
    formatBytes,
    savePersistedState
} from '../core/state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    toggleInspectorDrawer,
    showContextMenu,
    hideAllPopups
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
import { isIniLikeDocument } from './ini_highlighter.js';
import { createCodeEditor } from './code_editor.js';
import { computeUnifiedLineDiff, computeHexPatchDiff } from './diff_util.js';
import { registerViewer } from './registry.js';

const _THV_TEXT_TYPES = new Set(['INI', 'TXT', 'MAP', 'STR']);
const _THV_HEX_CHUNK_SIZE = 4096;
const _THV_HEX_MAX_EDIT_BYTES = 64 * 1024 * 1024;
const _THV_HEX_MAX_COPY_BYTES = 65536;
const _THV_HEX_MAX_UNDO = 200;
const _THV_HEX_BYTES_PER_ROW = 16;
const _THV_INITIAL_PREVIEW_BYTES = 4 * 1024 * 1024;
const _THV_MAX_FULL_BYTES = 16 * 1024 * 1024;
const _THV_SEARCH_DEBOUNCE_MS = 60;
const _THV_FILTER_DEBOUNCE_MS = 55;
const _THV_MONITOR_POLL_MS = 600;
const _THV_FILTER_BASE_ROW_H = 20;
const _THV_FILTER_OVERSCAN = 24;
const _THV_ENCODINGS = [
    { value: 'Windows-1252', label: 'Windows-1252 (ANSI)' },
    { value: 'UTF-8', label: 'UTF-8' }
];
const _THV_LINE_ENDINGS = ['CRLF', 'LF'];
const _THV_SYNTAX_MODES = ['auto', 'ini', 'plain'];

// Crisp inline 24x24 SVG fallback for icons absent from shared ICONS
const _THV_SVG = {
    saveAs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7"/><path d="M7 3v5h8V3"/><path d="M18 14v7"/><path d="M14.5 17.5h7"/></svg>',
    filter: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>',
    monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>'
};

const _thvInstances = new WeakMap();
const _thvPendingHexRebind = new Map();
let _thvDockedMountEl = null;
const _thvPendingRebind = new Map();
let _thvNextSeq = 0;
let _thvActivePopover = null;
let _thvPopoverGlobalsBound = false;
let _thvHexInternalClipboard = null; // { bytes: Uint8Array, textHex: string, textAscii: string, pane: 'hex' | 'ascii' }

/* ==========================================================================
   HELPERS: EXTENSIONS, TARGETS, PREFS & CLIPBOARD
   ========================================================================== */

function _thvExtNoDot(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
}

function _thvHasExt(extCollection, extNoDot) {
    if (!extNoDot || !extCollection) return false;
    if (extCollection instanceof Set) {
        return extCollection.has(extNoDot) || extCollection.has(`.${extNoDot}`);
    }
    if (Array.isArray(extCollection)) {
        return extCollection.includes(extNoDot) || extCollection.includes(`.${extNoDot}`);
    }
    return false;
}

function _thvBuildTarget(pane, entry) {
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

function _thvBuildTargetForLocation(loc, fileName, entryId = 0) {
    if (!loc || !fileName) return null;
    if (isBagLocation(loc)) {
        return {
            kind: 'bagEntry',
            parent: cloneLocation(loc.parent),
            bagName: String(loc.bagName || ''),
            idxName: String(loc.idxName || ''),
            entryName: String(fileName)
        };
    }
    if (isMixLocation(loc)) {
        const chain = Array.isArray(loc.nestedChain)
            ? loc.nestedChain.map((s) => ({ id: Number(s.id) >>> 0, name: String(s.name || '') }))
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

function _thvTargetKeyLoose(loc, fileName) {
    if (!loc) return '';
    return `${locationKey(loc)}::${normalizePathKey(String(fileName || ''))}`;
}

function _thvNormalizeEncoding(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (s === 'ANSI' || s === 'WINDOWS-1252' || s === 'WINDOWS1252' || s === 'CP1252' || s === 'CP-1252' || s === 'WIN-1252') {
        return 'Windows-1252';
    }
    return 'UTF-8';
}

function _thvNormalizeDetectedEncoding(raw) {
    const s = String(raw || '').trim();
    return s || 'UTF-8';
}

function _thvNormalizeLineEnding(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (s === 'CRLF' || s === 'LF' || s === 'CR' || s === 'MIXED') return s;
    return 'CRLF';
}

function _thvReadSyntaxPref() {
    const raw = String(state && state.prefs && state.prefs.textSyntaxMode || 'auto').toLowerCase();
    return _THV_SYNTAX_MODES.includes(raw) ? raw : 'auto';
}

function _thvReadWrapPref() {
    return !(state && state.prefs && state.prefs.textWordWrap === false);
}

function _thvReadReadOnlyPref() {
    return Boolean(state && state.prefs && state.prefs.textReadOnly);
}

function _thvWritePref(key, value) {
    if (state && state.prefs) {
        state.prefs[key] = value;
        savePersistedState();
    }
}

function _thvOpenInspectorForEntry(pane) {
    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && drawer.classList.contains('collapsed')) {
        toggleInspectorDrawer(true);
        return true;
    }
    renderInspectorSlot(pane);
    return true;
}

async function _thvCopyToClipboard(text) {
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
        return Boolean(ok);
    } catch (_) {
        return false;
    }
}

async function _thvReadClipboardText() {
    try {
        if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
            return await navigator.clipboard.readText();
        }
    } catch (_) {}
    return null;
}

function _thvFormatCount(n) {
    const locale = getCurrentLanguage() || 'en';
    return (Number(n) || 0).toLocaleString(locale);
}

function _thvParseGoToLine(raw, maxLine) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const match = s.match(/^(\d+)(?:\s*[:,]\s*(\d+))?$/);
    if (!match) return null;
    const lineNum = Number.parseInt(match[1], 10);
    const colNum = match[2] ? Number.parseInt(match[2], 10) : 1;
    if (!Number.isFinite(lineNum) || lineNum < 1) return null;
    if (!Number.isFinite(colNum) || colNum < 1) return null;
    const upper = Math.max(1, Number(maxLine) || 1);
    return {
        line: Math.min(lineNum, upper),
        col: colNum
    };
}

function _thvFindActiveSectionIndex(sections, line0Based) {
    if (!Array.isArray(sections) || sections.length === 0) return -1;
    let lo = 0;
    let hi = sections.length - 1;
    let found = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sections[mid].lineIndex <= line0Based) {
            found = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return found;
}

function _thvSectionsSignature(sections) {
    if (!Array.isArray(sections) || sections.length === 0) return '';
    let out = String(sections.length);
    for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        out += `|${s.lineIndex}:${s.name || ''}:${s.parent || ''}`;
    }
    return out;
}

function _thvIsForcedReadOnly(inst) {
    return Boolean(inst && (inst.truncated || inst.overMaxBytes || inst.isBag));
}

function _thvIsEffectiveReadOnly(inst) {
    if (!inst) return true;
    return Boolean(inst.truncated || inst.overMaxBytes || inst.isBag || inst.binaryLocked || inst.userReadOnly);
}

function _thvResolveUseIni(inst) {
    if (!inst) return false;
    if (inst.syntaxMode === 'ini') return true;
    if (inst.syntaxMode === 'plain') return false;
    return Boolean(inst.autoIsIni);
}

function _thvActiveSurface(inst) {
    if (!inst) return null;
    if (inst.modalSurface && inst.modalSurface.editor) return inst.modalSurface;
    if (inst.inlineSurface && inst.inlineSurface.editor) return inst.inlineSurface;
    return null;
}

function _thvAllSurfaces(inst) {
    const out = [];
    if (inst && inst.inlineSurface) out.push(inst.inlineSurface);
    if (inst && inst.modalSurface) out.push(inst.modalSurface);
    return out;
}

/* ==========================================================================
   FLOATING POPOVER MENU (TOP-LAYER SAFE FOR DOCKED, PIP & MODAL DIALOGS)
   ========================================================================== */

function _thvClosePopover(ownerInst = null) {
    if (!_thvActivePopover) return false;
    if (ownerInst && _thvActivePopover.ownerInst !== ownerInst) return false;
    const pop = _thvActivePopover;
    _thvActivePopover = null;
    if (pop.triggerEl) {
        pop.triggerEl.classList.remove('is-active');
        pop.triggerEl.setAttribute('aria-expanded', 'false');
    }
    if (pop.el && pop.el.parentNode) {
        pop.el.parentNode.removeChild(pop.el);
    }
    return true;
}

function _thvEnsurePopoverGlobals() {
    if (_thvPopoverGlobalsBound) return;
    _thvPopoverGlobalsBound = true;

    document.addEventListener('mousedown', (e) => {
        if (!_thvActivePopover) return;
        const target = e.target;
        if (target && target.closest && (
            _thvActivePopover.el.contains(target) ||
            (_thvActivePopover.triggerEl && _thvActivePopover.triggerEl.contains(target))
        )) {
            return;
        }
        _thvClosePopover();
    }, true);

    document.addEventListener('keydown', (e) => {
        if (!_thvActivePopover) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            const refocus = _thvActivePopover.refocusEl;
            _thvClosePopover();
            if (refocus && typeof refocus.focus === 'function' && document.contains(refocus)) {
                refocus.focus();
            }
        }
    }, true);

    window.addEventListener('blur', () => _thvClosePopover());
    window.addEventListener('resize', () => _thvClosePopover());
    window.addEventListener('ame:popups-hidden', () => _thvClosePopover());
}

function _thvPositionPopover(el, anchorX, anchorY, anchorRect = null) {
    const pad = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    el.style.left = '-9999px';
    el.style.top = '-9999px';

    const rect = el.getBoundingClientRect();
    let left = anchorRect ? anchorRect.left : anchorX;
    let top = anchorRect ? anchorRect.bottom + 3 : anchorY;

    if (left + rect.width > vw - pad) {
        left = anchorRect
            ? Math.max(pad, anchorRect.right - rect.width)
            : Math.max(pad, vw - rect.width - pad);
    }
    if (top + rect.height > vh - pad) {
        top = anchorRect && anchorRect.top - rect.height - 3 >= pad
            ? anchorRect.top - rect.height - 3
            : Math.max(pad, vh - rect.height - pad);
    }
    if (left < pad) left = pad;
    if (top < pad) top = pad;

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
}

function _thvOpenPopoverMenu({ ownerInst, hostEl, triggerEl = null, x = 0, y = 0, entries = [], refocusEl = null }) {
    _thvEnsurePopoverGlobals();
    if (triggerEl && _thvActivePopover && _thvActivePopover.triggerEl === triggerEl) {
        _thvClosePopover();
        return;
    }
    _thvClosePopover();

    const mountHost = (hostEl && hostEl.closest && hostEl.closest('dialog[open]'))
        || (triggerEl && triggerEl.closest && triggerEl.closest('dialog[open]'))
        || document.body;

    const menuEl = document.createElement('div');
    menuEl.className = 'ced-menu-popover';
    menuEl.setAttribute('role', 'menu');

    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;
        if (entry.type === 'separator') {
            const sep = document.createElement('div');
            sep.className = 'ced-menu-sep';
            menuEl.appendChild(sep);
            continue;
        }
        if (entry.type === 'heading') {
            const hd = document.createElement('div');
            hd.className = 'ced-menu-heading';
            hd.textContent = String(entry.label || '');
            menuEl.appendChild(hd);
            continue;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ced-menu-item';
        btn.setAttribute('role', 'menuitem');
        btn.disabled = Boolean(entry.disabled);

        const labelSpan = document.createElement('span');
        labelSpan.textContent = String(entry.label || '');
        btn.appendChild(labelSpan);

        if (entry.shortcut) {
            const scSpan = document.createElement('span');
            scSpan.className = 'ced-menu-shortcut';
            scSpan.textContent = String(entry.shortcut);
            btn.appendChild(scSpan);
        }

        btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (btn.disabled) return;
            _thvClosePopover();
            if (typeof entry.onClick === 'function') {
                entry.onClick();
            }
        });
        menuEl.appendChild(btn);
    }

    mountHost.appendChild(menuEl);
    const rect = triggerEl ? triggerEl.getBoundingClientRect() : null;
    _thvPositionPopover(menuEl, x, y, rect);

    if (triggerEl) {
        triggerEl.classList.add('is-active');
        triggerEl.setAttribute('aria-expanded', 'true');
    }

    _thvActivePopover = {
        el: menuEl,
        ownerInst,
        triggerEl,
        refocusEl
    };
}

/* ==========================================================================
   INSTANCE LIFECYCLE & PUBLIC EXPORTS
   ========================================================================== */

function _thvStopMonitorTimer(inst) {
    if (!inst) return;
    if (inst.monitorTimer !== null && inst.monitorTimer !== undefined) {
        clearInterval(inst.monitorTimer);
        inst.monitorTimer = null;
    }
}

function _thvDisposeSurface(surface) {
    if (!surface) return;
    if (surface.findTimer !== null) {
        clearTimeout(surface.findTimer);
        surface.findTimer = null;
    }
    if (surface.filterTimer !== null && surface.filterTimer !== undefined) {
        clearTimeout(surface.filterTimer);
        surface.filterTimer = null;
    }
    if (surface.filterScrollRaf !== null && surface.filterScrollRaf !== undefined) {
        cancelAnimationFrame(surface.filterScrollRaf);
        surface.filterScrollRaf = null;
    }
    if (surface.editor && typeof surface.editor.dispose === 'function') {
        try {
            surface.editor.dispose();
        } catch (_) {}
    }
    surface.editor = null;
}

function _thvBeginMount(mountEl, isPip, kind = 'hex') {
    cleanupTextHexInspector(mountEl);
    if (!isPip) {
        if (_thvDockedMountEl && _thvDockedMountEl !== mountEl) {
            cleanupTextHexInspector(_thvDockedMountEl);
        }
        _thvDockedMountEl = mountEl;
    }
    const inst = {
        kind,
        seq: ++_thvNextSeq,
        isPip: Boolean(isPip),
        isDocked: !isPip,
        disposed: false,
        rebindInProgress: false,
        loaded: false,
        dirty: false,
        editorDirty: false,
        saving: false,
        diffOpen: false,
        diffFullFile: false,
        diffActiveHunk: 0,
        diffHunkCount: 0,
        findTimer: null,
        monitorActive: false,
        monitorTimer: null,
        monitorPollBusy: false,
        monitorAutoLocked: false,
        monitorPrevReadOnly: false,
        monitorLastStat: null,
        monitorPausedDirty: false,
        inlineSurface: null,
        modalSurface: null,
        onDirtyChange: null
    };
    _thvInstances.set(mountEl, inst);
    return inst;
}

function _thvIsStale(mountEl, inst, seq) {
    return inst.disposed || _thvInstances.get(mountEl) !== inst || inst.seq !== seq || !document.contains(mountEl);
}

function _thvSetDirty(inst, nextDirty) {
    const val = Boolean(nextDirty);
    if (inst.dirty === val) return;
    inst.dirty = val;
    if (typeof inst.onDirtyChange === 'function') {
        try {
            inst.onDirtyChange(val);
        } catch (_) {}
    }
}

function _thvSyncDirty(inst) {
    if (!inst || inst.kind !== 'text') return false;
    const metaDirty = (inst.encoding !== inst.originalEncoding) || (inst.lineEnding !== inst.originalLineEnding);
    const next = !inst.truncated && !inst.overMaxBytes && !inst.isBag && (Boolean(inst.editorDirty) || metaDirty);
    _thvSetDirty(inst, next);
    _thvRefreshAllSurfaceChrome(inst);
    return next;
}

export function cleanupTextHexInspector(mountEl = null) {
    const targetEl = mountEl || _thvDockedMountEl;
    if (!targetEl) return;
    const inst = _thvInstances.get(targetEl);
    if (inst) {
        _thvClosePopover(inst);
        if (inst.findTimer !== null) {
            clearTimeout(inst.findTimer);
            inst.findTimer = null;
        }
        if (inst.pipKeyHost && inst.pipKeyHandler) {
            inst.pipKeyHost.removeEventListener('keydown', inst.pipKeyHandler);
            inst.pipKeyHost = null;
            inst.pipKeyHandler = null;
        }
        if (typeof inst.onDispose === 'function') {
            try {
                inst.onDispose();
            } catch (_) {}
            inst.onDispose = null;
        }
        if (inst.rebindInProgress) {
            // Save snapshot of live inline editor before container HTML is rebuilt
            if (inst.inlineSurface && inst.inlineSurface.editor) {
                try {
                    inst._rebindDraft = inst.inlineSurface.editor.exportDraftState();
                } catch (_) {}
            }
            _thvDisposeSurface(inst.inlineSurface);
            inst.inlineSurface = null;
        } else {
            _thvStopMonitorTimer(inst);
            inst.monitorActive = false;
            inst.seq = -1;
            inst.disposed = true;
            _thvDisposeSurface(inst.inlineSurface);
            inst.inlineSurface = null;
            if (inst.modalCloseFn) {
                try {
                    inst.modalCloseFn();
                } catch (_) {}
                inst.modalCloseFn = null;
            }
            _thvDisposeSurface(inst.modalSurface);
            inst.modalSurface = null;
        }
        _thvInstances.delete(targetEl);
    }
    if (targetEl === _thvDockedMountEl) {
        _thvDockedMountEl = null;
    }
}

export function isTextEditorFocused() {
    const ae = document.activeElement;
    if (!ae || ae === document.body || ae === document.documentElement) return false;
    const el = ae.nodeType === 3 ? ae.parentElement : ae;
    if (!el || typeof el.closest !== 'function') return false;
    if (el.closest('#inspectorDrawer.collapsed, [hidden]')) return false;
    return Boolean(el.closest(
        '.ced-root, .ced-input-sink, .ced-find-bar, .ced-filter-bar, .ced-filter-view, .ced-goto-bar, .ced-diff-view, .hexed-root, .hexed-grid, .hexed-find-bar, .hexed-goto-bar, .hexed-diff-view'
    ));
}

function _thvIsMountHidden(el) {
    if (!el || !document.contains(el)) return true;
    return Boolean(el.closest && el.closest('[hidden], #inspectorDrawer.collapsed'));
}

export function isActiveTextViewer(mountEl = null) {
    if (!mountEl) {
        const drawer = document.getElementById('inspectorDrawer');
        if (drawer && drawer.classList.contains('collapsed')) return false;
    }
    const el = mountEl || _thvDockedMountEl;
    if (!el || _thvIsMountHidden(el)) return false;
    const inst = _thvInstances.get(el);
    return Boolean(inst && (inst.kind === 'text' || inst.kind === 'hex') && !inst.disposed && inst.loaded);
}

export async function saveActiveTextViewer(mountEl = null, { allowHidden = false } = {}) {
    const el = mountEl || _thvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    if (!allowHidden && _thvIsMountHidden(el)) return false;
    const inst = _thvInstances.get(el);
    if (!inst || inst.disposed || !inst.loaded) return false;
    if (inst.kind === 'hex' && typeof inst.requestSave === 'function') {
        return await inst.requestSave();
    }
    if (inst.kind === 'text') {
        return await _thvRequestSave(inst);
    }
    return false;
}

export function hasUnsavedTextChanges(mountEl = null) {
    const el = mountEl || _thvDockedMountEl;
    if (!el) return false;
    const inst = _thvInstances.get(el);
    return Boolean(inst && (inst.kind === 'text' || inst.kind === 'hex') && !inst.disposed && inst.loaded && inst.dirty);
}

export function openActiveTextDiff(mountEl = null, forceOpen = true) {
    const el = mountEl || _thvDockedMountEl;
    if (!el || !document.contains(el)) return false;
    const inst = _thvInstances.get(el);
    if (!inst || inst.disposed || !inst.loaded) return false;
    if (inst.kind === 'hex' && typeof inst.setDiffOpen === 'function') {
        return Boolean(inst.setDiffOpen(Boolean(forceOpen)));
    }
    if (inst.kind === 'text') {
        const want = Boolean(forceOpen);
        if (want && !inst.dirty) return false;
        const surf = inst.inlineSurface;
        if (!surf) return false;
        _thvSetTextDiffOpen(surf, inst, want, { focusTarget: true });
        return true;
    }
    return false;
}

/* ==========================================================================
   SAVE, SAVE AS & PANE RELOAD HELPERS
   ========================================================================== */

function _thvFindExpectedGeneration(destLocation, fallbackPane) {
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

async function _thvHandleSaveResultSwapLocked(res, pane) {
    if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, pane);
        return Boolean(recovered && recovered.status !== 'cancelled');
    }
    return true;
}

async function _thvHandleSwapLockedOutcome(res, pane) {
    if (res && res.transferResult && res.transferResult.status === 'swapLocked') {
        const recovered = await handleSwapLockedResult(res.transferResult, pane);
        if (!recovered || recovered.status === 'cancelled') return 'cancelled';
        return recovered.status === 'savedCopy' ? 'savedCopy' : 'ok';
    }
    return 'ok';
}

async function _thvReloadMatchingPanes(destLocation, selectName = null) {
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

function _thvGetPartnerPaneFor(pane) {
    const tab = getActiveTab();
    if (!tab || tab.kind !== 'explorer' || !tab.splitEnabled) return null;
    if (tab.leftPane === pane) return tab.rightPane || null;
    if (tab.rightPane === pane) return tab.leftPane || null;
    return getPartnerPane(tab);
}

function _thvShowSaveAsDialog({ defaultDestLocation, partnerLocation, defaultName }) {
    const idPrefix = 'thvSaveAs';
    const initialDest = defaultDestLocation && !isBagLocation(defaultDestLocation)
        ? defaultDestLocation
        : (defaultDestLocation && isBagLocation(defaultDestLocation) ? defaultDestLocation.parent : null);
    const bodyHtml = `
        <div class="form-row">
            <label class="form-label" for="${idPrefix}Name">${escapeHtml(t('txted_save_as_name_label'))}</label>
            <div class="form-control">
                <input type="text" id="${idPrefix}Name" class="input-dark" value="${escapeHtml(defaultName || 'document.ini')}" autocomplete="off" spellcheck="false">
            </div>
        </div>
        ${_dlgRenderDestPickerHtml(idPrefix, initialDest, partnerLocation)}
        <div class="form-row">
            <label class="form-label" for="${idPrefix}Conflict">${escapeHtml(t('txted_save_as_conflict_label'))}</label>
            <div class="form-control">
                <select id="${idPrefix}Conflict" class="select-dark">
                    <option value="rename" selected>${escapeHtml(t('txted_save_as_conflict_rename'))}</option>
                    <option value="overwrite">${escapeHtml(t('txted_save_as_conflict_overwrite'))}</option>
                </select>
            </div>
        </div>
        <div class="dialog-error-msg" id="${idPrefix}Err" hidden></div>
    `;
    const footerHtml = `
        <button type="button" class="btn" data-thv-sa-cancel>${escapeHtml(t('dlg_btn_cancel'))}</button>
        <button type="button" class="btn btn-accent" data-thv-sa-ok>${escapeHtml(t('txted_btn_save_as'))}</button>
    `;
    const dlg = _dlgMountDialog({
        title: t('txted_save_as_title'),
        bodyHtml,
        footerHtml
    });
    return _dlgRunModal(dlg, null, (finish) => {
        const nameInput = dlg.querySelector(`#${idPrefix}Name`);
        const conflictSel = dlg.querySelector(`#${idPrefix}Conflict`);
        const errEl = dlg.querySelector(`#${idPrefix}Err`);
        const cancelBtn = dlg.querySelector('[data-thv-sa-cancel]');
        const okBtn = dlg.querySelector('[data-thv-sa-ok]');
        const getDest = _dlgBindDestPicker(dlg, idPrefix, initialDest, partnerLocation, () => {
            if (errEl) {
                errEl.hidden = true;
                errEl.textContent = '';
            }
        });

        const submit = () => {
            const destLocation = getDest();
            if (!destLocation || isBagLocation(destLocation)) {
                if (errEl) {
                    errEl.textContent = t('txted_err_bag_ro');
                    errEl.hidden = false;
                }
                return;
            }
            const rawName = String(nameInput ? nameInput.value : '').trim();
            const validationErr = _dlgValidateFileName(rawName, { isMixEntry: isMixLocation(destLocation) });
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
                fileName: rawName,
                conflictPolicy: conflictSel ? conflictSel.value : 'rename'
            });
        };

        if (cancelBtn) cancelBtn.addEventListener('click', () => finish(null));
        if (okBtn) okBtn.addEventListener('click', submit);
        if (nameInput) {
            nameInput.addEventListener('input', () => {
                if (errEl) {
                    errEl.hidden = true;
                    errEl.textContent = '';
                }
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

function _thvMirrorCleanDraftAcrossSurfaces(inst, sourceSurface) {
    if (!inst || !sourceSurface || !sourceSurface.editor) return;
    sourceSurface.editor.markClean();
    let draft = null;
    try {
        draft = sourceSurface.editor.exportDraftState();
    } catch (_) {}
    const other = sourceSurface === inst.modalSurface ? inst.inlineSurface : inst.modalSurface;
    if (other && other.editor && draft) {
        try {
            other.editor.importDraftState(draft);
            other.editor.markClean();
        } catch (_) {}
    }
    inst._rebindDraft = draft;
}

async function _thvRequestSave(inst) {
    if (!inst || inst.disposed || !inst.loaded) return false;
    if (inst.truncated || inst.overMaxBytes) {
        showNotification(t('txted_err_truncated_ro'), 'warning', 3800);
        return false;
    }
    if (inst.isBag || !inst.destLocation || isBagLocation(inst.destLocation)) {
        showNotification(t('txted_err_bag_ro'), 'warning', 3800);
        return false;
    }
    if (_thvIsEffectiveReadOnly(inst)) {
        if (inst.dirty) {
            showNotification(t('txted_err_readonly'), 'warning', 3600);
        }
        return false;
    }
    if (!inst.dirty) return true;
    return await _thvSaveDocument(inst);
}

async function _thvSaveDocument(inst) {
    if (!inst || inst.disposed || !inst.loaded || inst.saving) return false;
    if (_thvIsEffectiveReadOnly(inst)) return false;
    if (!inst.destLocation || isBagLocation(inst.destLocation)) {
        showNotification(t('txted_err_bag_ro'), 'warning', 3800);
        return false;
    }

    const activeSurf = _thvActiveSurface(inst);
    if (!activeSurf || !activeSurf.editor) return false;

    const isNonStandardEol = inst.lineEnding !== 'CRLF' && inst.lineEnding !== 'LF';
    const preserveRawEol = isNonStandardEol && !inst.editorDirty && typeof inst.initialText === 'string';
    const textToSave = preserveRawEol ? inst.initialText : activeSurf.editor.getText();
    const saveEol = isNonStandardEol ? 'KEEP' : inst.lineEnding;
    const looseKey = _thvTargetKeyLoose(inst.destLocation, inst.fileName);

    inst.saving = true;
    _thvRefreshAllSurfaceChrome(inst);

    try {
        const res = await api.saveTextFile({
            text: textToSave,
            encoding: inst.encoding,
            lineEnding: saveEol,
            destLocation: cloneLocation(inst.destLocation),
            fileName: inst.fileName,
            conflictPolicy: 'overwrite',
            expectedDestGeneration: _thvFindExpectedGeneration(inst.destLocation, inst.pane),
            sourcePaneId: inst.pane ? inst.pane.id : null
        });
        if (!(await _thvHandleSaveResultSwapLocked(res, inst.pane))) {
            return false;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : inst.fileName;
        const savedBytes = Number(res && res.byteSize != null ? res.byteSize : inst.totalSize);
        const lossy = Number(res && res.lossyReplacements || 0);

        if (isNonStandardEol && !preserveRawEol) {
            inst.lineEnding = 'LF';
        }
        inst.fileName = savedName;
        inst.totalSize = savedBytes;
        inst.previewBytes = savedBytes;
        inst.initialText = textToSave;
        inst.detectedEncoding = inst.encoding;
        inst.originalEncoding = inst.encoding;
        inst.originalLineEnding = inst.lineEnding;
        inst.editorDirty = false;
        _thvMirrorCleanDraftAcrossSurfaces(inst, activeSurf);
        _thvSetDirty(inst, false);
        if (inst.diffOpen) _thvCloseTextDiffAllSurfaces(inst);
        _thvRefreshAllSurfaceChrome(inst);

        const newLooseKey = _thvTargetKeyLoose(inst.destLocation, savedName);
        if (inst.isDocked) {
            inst.rebindInProgress = true;
            _thvPendingRebind.set(looseKey, inst);
            _thvPendingRebind.set(newLooseKey, inst);
        }
        try {
            await _thvReloadMatchingPanes(inst.destLocation, null);
        } finally {
            _thvPendingRebind.delete(looseKey);
            _thvPendingRebind.delete(newLooseKey);
            inst.rebindInProgress = false;
            inst._rebindDraft = null;
        }

        if (lossy > 0) {
            showNotification(
                t('txted_saved_lossy_warn', {
                    name: savedName,
                    count: _thvFormatCount(lossy),
                    encoding: inst.encoding
                }),
                'warning',
                5400
            );
        } else {
            showNotification(
                t('txted_saved_toast', {
                    name: savedName,
                    size: formatBytes(savedBytes)
                }),
                'success',
                3000
            );
        }
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('txted_save_error'), 'error', 5200);
        return false;
    } finally {
        inst.saving = false;
        if (!inst.disposed) {
            _thvRefreshAllSurfaceChrome(inst);
            if (inst.modalTitleEl) {
                _thvUpdateModalTitle(inst);
            }
        }
    }
}

async function _thvSaveDocumentAs(inst) {
    if (!inst || inst.disposed || !inst.loaded || inst.saving) return false;
    if (inst.truncated || inst.overMaxBytes) {
        showNotification(t('txted_err_truncated_ro'), 'warning', 3800);
        return false;
    }

    const activeSurf = _thvActiveSurface(inst);
    if (!activeSurf || !activeSurf.editor) return false;

    const partner = _thvGetPartnerPaneFor(inst.pane);
    const dlgRes = await _thvShowSaveAsDialog({
        defaultDestLocation: cloneLocation(inst.destLocation || (inst.pane && inst.pane.location)),
        partnerLocation: partner && partner.location && !isBagLocation(partner.location)
            ? cloneLocation(partner.location)
            : null,
        defaultName: inst.fileName || 'document.ini'
    });
    if (!dlgRes) return false;

    const isNonStandardEol = inst.lineEnding !== 'CRLF' && inst.lineEnding !== 'LF';
    const preserveRawEol = isNonStandardEol && !inst.editorDirty && typeof inst.initialText === 'string';
    const textToSave = preserveRawEol ? inst.initialText : activeSurf.editor.getText();
    const saveEol = isNonStandardEol ? 'KEEP' : inst.lineEnding;

    inst.saving = true;
    _thvRefreshAllSurfaceChrome(inst);

    try {
        const res = await api.saveTextFile({
            text: textToSave,
            encoding: inst.encoding,
            lineEnding: saveEol,
            destLocation: cloneLocation(dlgRes.destLocation),
            fileName: dlgRes.fileName,
            conflictPolicy: dlgRes.conflictPolicy || 'rename',
            expectedDestGeneration: _thvFindExpectedGeneration(dlgRes.destLocation, inst.pane),
            sourcePaneId: inst.pane ? inst.pane.id : null
        });
        if (!(await _thvHandleSaveResultSwapLocked(res, inst.pane))) {
            return false;
        }
        const savedName = (res && res.savedName) ? String(res.savedName) : dlgRes.fileName;
        const savedBytes = Number(res && res.byteSize != null ? res.byteSize : inst.totalSize);
        const lossy = Number(res && res.lossyReplacements || 0);
        const oldLooseKey = _thvTargetKeyLoose(inst.destLocation, inst.fileName);
        const newLooseKey = _thvTargetKeyLoose(dlgRes.destLocation, savedName);
        const sameLoc = locationsEqual(dlgRes.destLocation, inst.destLocation);

        if (isNonStandardEol && !preserveRawEol) {
            inst.lineEnding = 'LF';
        }
        inst.destLocation = cloneLocation(dlgRes.destLocation);
        inst.isBag = false;
        inst.fileName = savedName;
        inst.target = _thvBuildTargetForLocation(inst.destLocation, savedName, inst.entry ? inst.entry.id : 0);
        inst.totalSize = savedBytes;
        inst.previewBytes = savedBytes;
        inst.initialText = textToSave;
        inst.detectedEncoding = inst.encoding;
        inst.originalEncoding = inst.encoding;
        inst.originalLineEnding = inst.lineEnding;
        inst.editorDirty = false;
        _thvMirrorCleanDraftAcrossSurfaces(inst, activeSurf);
        _thvSetDirty(inst, false);
        if (inst.diffOpen) _thvCloseTextDiffAllSurfaces(inst);
        _thvRefreshAllSurfaceChrome(inst);

        if (inst.isDocked) {
            inst.rebindInProgress = true;
            _thvPendingRebind.set(oldLooseKey, inst);
            _thvPendingRebind.set(newLooseKey, inst);
        }
        try {
            await _thvReloadMatchingPanes(dlgRes.destLocation, sameLoc ? savedName : null);
        } finally {
            _thvPendingRebind.delete(oldLooseKey);
            _thvPendingRebind.delete(newLooseKey);
            inst.rebindInProgress = false;
            inst._rebindDraft = null;
        }

        if (lossy > 0) {
            showNotification(
                t('txted_saved_lossy_warn', {
                    name: savedName,
                    count: _thvFormatCount(lossy),
                    encoding: inst.encoding
                }),
                'warning',
                5400
            );
        } else {
            showNotification(
                t('txted_saved_as_toast', {
                    name: savedName,
                    size: formatBytes(savedBytes)
                }),
                'success',
                3400
            );
        }
        return true;
    } catch (err) {
        showNotification(err && err.message ? err.message : t('txted_save_error'), 'error', 5200);
        return false;
    } finally {
        inst.saving = false;
        if (!inst.disposed) {
            _thvRefreshAllSurfaceChrome(inst);
            if (inst.modalTitleEl) {
                _thvUpdateModalTitle(inst);
            }
        }
    }
}

async function _thvLoadFullFile(inst) {
    if (!inst || inst.disposed || inst.loadingFull || inst.overMaxBytes) return;
    const seq = inst.seq;
    inst.loadingFull = true;
    _thvRefreshAllSurfaceChrome(inst);

    try {
        const res = await api.readTextPreview({
            target: inst.target,
            maxBytes: _THV_MAX_FULL_BYTES
        });
        if (inst.disposed || inst.seq !== seq) return;

        const fullText = String(res && res.text != null ? res.text : '');
        inst.detectedEncoding = _thvNormalizeDetectedEncoding(res && res.encoding);
        inst.encoding = _thvNormalizeEncoding(res && res.encoding);
        inst.originalEncoding = inst.encoding;
        inst.lineEnding = _thvNormalizeLineEnding(res && res.lineEnding);
        inst.originalLineEnding = inst.lineEnding;
        inst.totalSize = Number(res && res.totalSize || fullText.length);
        inst.previewBytes = Number(res && res.previewBytes || inst.totalSize);
        inst.truncated = Boolean(res && res.truncated);
        inst.overMaxBytes = inst.totalSize > _THV_MAX_FULL_BYTES;
        inst.isLikelyBinary = Boolean(res && res.isLikelyBinary);
        inst.binaryLocked = inst.isLikelyBinary;
        inst.autoIsIni = Boolean(isIniLikeDocument(inst.entry, fullText));
        inst.editorDirty = false;
        inst.initialText = fullText;
        inst.searchState.inSelection = false;
        _thvSetDirty(inst, false);
        if (inst.diffOpen) _thvCloseTextDiffAllSurfaces(inst);

        const useIni = _thvResolveUseIni(inst);
        const ro = _thvIsEffectiveReadOnly(inst);
        const surfaces = _thvAllSurfaces(inst);
        for (let i = 0; i < surfaces.length; i++) {
            const surf = surfaces[i];
            if (surf.editor) {
                surf.editor.setUseIniSyntax(useIni);
                surf.editor.setText(fullText, { resetHistory: true, markClean: true });
                surf.editor.setReadOnly(ro);
                surf.lineCount = surf.editor.getLineCount();
                surf.sections = surf.editor.getSections();
                _thvSyncSectionSelect(surf, inst);
                if (inst.searchState.open && inst.searchState.query) {
                    _thvApplySearchOnSurface(surf, inst, false);
                }
                if (inst.filterState && inst.filterState.query) {
                    _thvRecomputeFilterSurface(surf, inst);
                }
            }
        }
        showNotification(
            t('txted_loaded_full_toast', { size: formatBytes(inst.previewBytes) }),
            'success',
            2600
        );
    } catch (err) {
        if (!inst.disposed) {
            showNotification(err && err.message ? err.message : t('txt_load_error'), 'error', 4800);
        }
    } finally {
        inst.loadingFull = false;
        if (!inst.disposed) {
            _thvRefreshAllSurfaceChrome(inst);
        }
    }
}

/* ==========================================================================
   SURFACE CHROME, SEARCH, CONTEXT MENU & TRANSFORMS
   ========================================================================== */

function _thvBuildSurfaceHtml(inst, isModal) {
    const saveIcon = ICONS.save || '';
    const undoIcon = ICONS.undo || '';
    const redoIcon = ICONS.redo || '';
    const wrapIcon = ICONS.wrapText || '';
    const upIcon = ICONS.chevronUp || '▲';
    const downIcon = ICONS.chevronDown || '▼';

    const encOptions = _THV_ENCODINGS.map((enc) =>
        `<option value="${escapeHtml(enc.value)}"${enc.value === inst.encoding ? ' selected' : ''}>${escapeHtml(enc.label)}</option>`
    ).join('');

    return `
        <div class="ced-shell" data-thv-shell>
            <div class="ced-meta-bar" data-thv-meta>
                <span class="ced-meta-pill" data-thv-meta-enc></span>
                <span class="ced-meta-pill" data-thv-meta-lines></span>
                <span class="ced-meta-pill" data-thv-meta-size></span>
                <span class="ced-dirty-badge" data-thv-dirty hidden>${escapeHtml(t('txted_unsaved_badge'))}</span>
                <span class="ced-ro-badge" data-thv-ro-badge hidden>${escapeHtml(t('txted_readonly_badge'))}</span>
                <span class="ced-live-badge" data-thv-live-badge hidden><span class="ced-live-dot" aria-hidden="true"></span>${escapeHtml(t('txted_monitor_live_badge'))}</span>
            </div>
            <div class="ced-trunc-banner" data-thv-trunc-banner hidden>
                <span data-thv-trunc-msg></span>
                <button type="button" class="ced-btn primary" data-thv-load-full data-tooltip="${escapeHtml(t('tt_txted_load_full', { limit: formatBytes(_THV_MAX_FULL_BYTES) }))}">${escapeHtml(t('txted_btn_load_full'))}</button>
            </div>
            <div class="ced-trunc-banner" data-thv-warn-banner hidden>
                <span data-thv-warn-msg></span>
            </div>
            <div class="ced-toolbar" data-thv-toolbar>
                <div class="ced-toolbar-group">
                    <button type="button" class="ced-btn" data-thv-save data-tooltip="${escapeHtml(t('tt_txted_save'))}">
                        ${saveIcon}<span>${escapeHtml(t('txted_btn_save'))}</span>
                    </button>
                    <button type="button" class="ced-btn" data-thv-save-as data-tooltip="${escapeHtml(t('tt_txted_save_as'))}" aria-label="${escapeHtml(t('txted_btn_save_as'))}">
                        ${_THV_SVG.saveAs}
                    </button>
                    <button type="button" class="ced-btn" data-thv-diff data-tooltip="${escapeHtml(t('tt_diff_toggle_text'))}" disabled>
                        ${ICONS.split || '±'}<span>${escapeHtml(t('diff_btn_label'))}</span>
                    </button>
                </div>
                <span class="ced-toolbar-sep" aria-hidden="true"></span>
                <div class="ced-toolbar-group">
                    <button type="button" class="ced-btn" data-thv-undo data-tooltip="${escapeHtml(t('tt_txted_undo'))}" aria-label="${escapeHtml(t('tt_txted_undo'))}" disabled>${undoIcon}</button>
                    <button type="button" class="ced-btn" data-thv-redo data-tooltip="${escapeHtml(t('tt_txted_redo'))}" aria-label="${escapeHtml(t('tt_txted_redo'))}" disabled>${redoIcon}</button>
                </div>
                <span class="ced-toolbar-sep" aria-hidden="true"></span>
                <div class="ced-toolbar-group">
                    <button type="button" class="ced-btn" data-thv-find-toggle data-tooltip="${escapeHtml(t('tt_txt_find'))}" aria-label="${escapeHtml(t('txt_btn_find'))}">${ICONS.search || ''}</button>
                    <button type="button" class="ced-btn" data-thv-filter-toggle data-tooltip="${escapeHtml(t('tt_txted_filter_toggle'))}" aria-label="${escapeHtml(t('txted_btn_filter'))}">${_THV_SVG.filter}</button>
                    <button type="button" class="ced-btn" data-thv-goto-toggle data-tooltip="${escapeHtml(t('tt_txted_goto_toggle'))}" aria-label="${escapeHtml(t('txted_menu_goto'))}">${ICONS.locate || ''}<span>${escapeHtml(t('txted_btn_goto'))}</span></button>
                    <select class="ced-section-select" data-thv-sections data-tooltip="${escapeHtml(t('tt_txted_sections'))}" aria-label="${escapeHtml(t('tt_txted_sections'))}" hidden></select>
                    <button type="button" class="ced-btn" data-thv-transform aria-haspopup="menu" aria-expanded="false" data-tooltip="${escapeHtml(t('tt_txted_transform'))}">
                        <span>${escapeHtml(t('txted_btn_transform'))}</span>${downIcon}
                    </button>
                </div>
                <span class="ced-toolbar-sep" aria-hidden="true"></span>
                <div class="ced-toolbar-group">
                    <select class="ced-select" data-thv-syntax data-tooltip="${escapeHtml(t('tt_txted_syntax'))}" aria-label="${escapeHtml(t('tt_txted_syntax'))}">
                        <option value="auto">${escapeHtml(t('txted_syntax_auto'))}</option>
                        <option value="ini">${escapeHtml(t('txted_syntax_ini'))}</option>
                        <option value="plain">${escapeHtml(t('txted_syntax_plain'))}</option>
                    </select>
                    <button type="button" class="ced-btn" data-thv-wrap data-tooltip="${escapeHtml(t('tt_txt_wrap'))}" aria-label="${escapeHtml(t('txt_btn_wrap'))}">${wrapIcon}</button>
                    <button type="button" class="ced-btn" data-thv-ro-toggle data-tooltip="${escapeHtml(t('tt_txted_readonly_lock'))}" aria-label="${escapeHtml(t('txted_readonly_badge'))}">${ICONS.unlock || ICONS.lock || ''}</button>
                    <button type="button" class="ced-btn" data-thv-monitor data-tooltip="${escapeHtml(t('tt_txted_monitor'))}" aria-label="${escapeHtml(t('txted_btn_monitor'))}">${_THV_SVG.monitor}</button>
                    <button type="button" class="ced-btn" data-thv-copy data-tooltip="${escapeHtml(t('tt_txt_copy'))}" aria-label="${escapeHtml(t('txt_btn_copy'))}">${ICONS.copy || ''}</button>
                </div>
            </div>
            <div class="ced-find-bar" data-thv-find-bar hidden>
                <div class="ced-find-row">
                    <button type="button" class="ced-find-flag" data-thv-replace-toggle data-tooltip="${escapeHtml(t('tt_txted_toggle_replace'))}" aria-expanded="false">▸</button>
                    <input type="text" class="ced-find-input" data-thv-find-input placeholder="${escapeHtml(t('txt_find_ph'))}" autocomplete="off" spellcheck="false">
                    <button type="button" class="ced-find-flag" data-thv-flag-case data-tooltip="${escapeHtml(t('tt_txted_flag_case'))}">Aa</button>
                    <button type="button" class="ced-find-flag" data-thv-flag-word data-tooltip="${escapeHtml(t('tt_txted_flag_word'))}">\\b</button>
                    <button type="button" class="ced-find-flag" data-thv-flag-regex data-tooltip="${escapeHtml(t('tt_txted_flag_regex'))}">.*</button>
                    <button type="button" class="ced-find-flag" data-thv-flag-sel data-tooltip="${escapeHtml(t('tt_txted_flag_in_sel'))}">${escapeHtml(t('txted_find_in_sel'))}</button>
                    <span class="ced-find-count" data-thv-find-count></span>
                    <button type="button" class="ced-btn" data-thv-find-prev data-tooltip="${escapeHtml(t('tt_txt_find_prev'))}" aria-label="${escapeHtml(t('tt_txt_find_prev'))}" disabled>${upIcon}</button>
                    <button type="button" class="ced-btn" data-thv-find-next data-tooltip="${escapeHtml(t('tt_txt_find_next'))}" aria-label="${escapeHtml(t('tt_txt_find_next'))}" disabled>${downIcon}</button>
                    <button type="button" class="ced-btn" data-thv-find-close data-tooltip="${escapeHtml(t('tt_txt_find_close'))}" aria-label="${escapeHtml(t('tt_txt_find_close'))}">${ICONS.close || '×'}</button>
                </div>
                <div class="ced-replace-row" data-thv-replace-row hidden>
                    <input type="text" class="ced-find-input" data-thv-replace-input placeholder="${escapeHtml(t('txted_replace_ph'))}" data-tooltip="${escapeHtml(t('tt_txted_replace_input'))}" autocomplete="off" spellcheck="false">
                    <span class="ced-find-hint">${escapeHtml(t('txted_find_replace_hint'))}</span>
                    <button type="button" class="ced-btn" data-thv-replace-one data-tooltip="${escapeHtml(t('tt_txted_replace_one'))}" disabled>${escapeHtml(t('txted_btn_replace'))}</button>
                    <button type="button" class="ced-btn" data-thv-replace-all data-tooltip="${escapeHtml(t('tt_txted_replace_all'))}" disabled>${escapeHtml(t('txted_btn_replace_all'))}</button>
                </div>
                <div class="ced-find-error" data-thv-find-error hidden></div>
            </div>
            <div class="ced-filter-bar" data-thv-filter-bar hidden>
                <div class="ced-find-row">
                    <span class="ced-filter-icon" aria-hidden="true">${_THV_SVG.filter}</span>
                    <input type="text" class="ced-find-input" data-thv-filter-input placeholder="${escapeHtml(t('txted_filter_ph'))}" autocomplete="off" spellcheck="false">
                    <button type="button" class="ced-find-flag" data-thv-filter-case data-tooltip="${escapeHtml(t('tt_txted_flag_case'))}">Aa</button>
                    <button type="button" class="ced-find-flag" data-thv-filter-regex data-tooltip="${escapeHtml(t('tt_txted_flag_regex'))}">.*</button>
                    <button type="button" class="ced-find-flag" data-thv-filter-invert data-tooltip="${escapeHtml(t('tt_txted_filter_invert'))}">!</button>
                    <span class="ced-find-count" data-thv-filter-count></span>
                    <button type="button" class="ced-btn" data-thv-filter-copy data-tooltip="${escapeHtml(t('tt_txted_filter_copy'))}" aria-label="${escapeHtml(t('txted_filter_btn_copy'))}" disabled>${ICONS.copy || ''}</button>
                    <button type="button" class="ced-btn" data-thv-filter-clear data-tooltip="${escapeHtml(t('tt_txted_filter_clear'))}" hidden>${escapeHtml(t('txted_filter_btn_clear'))}</button>
                    <button type="button" class="ced-btn" data-thv-filter-close data-tooltip="${escapeHtml(t('tt_txted_filter_close'))}" aria-label="${escapeHtml(t('tt_txted_filter_close'))}">${ICONS.close || '×'}</button>
                </div>
                <div class="ced-find-error" data-thv-filter-error hidden></div>
            </div>
            <div class="ced-goto-bar" data-thv-goto-bar hidden>
                <span>${escapeHtml(t('txted_goto_label'))}</span>
                <input type="text" class="ced-goto-input" data-thv-goto-input placeholder="${escapeHtml(t('txted_goto_ph'))}" data-tooltip="${escapeHtml(t('tt_txted_goto_input'))}" autocomplete="off" spellcheck="false">
                <button type="button" class="ced-btn primary" data-thv-goto-go>${escapeHtml(t('txted_goto_btn'))}</button>
                <button type="button" class="ced-btn" data-thv-goto-close data-tooltip="${escapeHtml(t('tt_txted_goto_close'))}" aria-label="${escapeHtml(t('tt_txted_goto_close'))}">${ICONS.close || '×'}</button>
            </div>
            <div data-thv-editor-host style="flex:1 1 auto;min-height:0;display:flex;flex-direction:column;"></div>
            <div class="ced-filter-view" data-thv-filter-view tabindex="-1" hidden>
                <div class="ced-filter-banner">
                    <span class="ced-filter-banner-text">${escapeHtml(t('txted_filter_ro_hint'))}</span>
                    <button type="button" class="ced-btn" data-thv-filter-show-full data-tooltip="${escapeHtml(t('tt_txted_filter_show_full'))}">${escapeHtml(t('txted_filter_btn_full'))}</button>
                </div>
                <div class="ced-filter-list" data-thv-filter-body>
                    <div class="ced-filter-spacer" data-thv-filter-spacer>
                        <div class="ced-filter-rows" data-thv-filter-rows></div>
                    </div>
                </div>
            </div>
            <div class="ced-diff-view" data-thv-diff-view tabindex="-1" hidden>
                <div class="ced-diff-bar">
                    <div class="ced-diff-stats">
                        <span class="ced-diff-add-badge" data-thv-diff-add>+0</span>
                        <span class="ced-diff-del-badge" data-thv-diff-del>-0</span>
                        <span class="ced-diff-hunk-pos" data-thv-diff-hunk-pos hidden></span>
                        <span class="ced-diff-meta-note" data-thv-diff-meta-note hidden></span>
                    </div>
                    <div class="ced-diff-controls">
                        <div class="ced-diff-seg">
                            <button type="button" class="ced-btn is-active" data-thv-diff-scope="changes" data-tooltip="${escapeHtml(t('tt_diff_changes_only'))}">${escapeHtml(t('diff_scope_changes'))}</button>
                            <button type="button" class="ced-btn" data-thv-diff-scope="full" data-tooltip="${escapeHtml(t('tt_diff_full_file'))}">${escapeHtml(t('diff_scope_full'))}</button>
                        </div>
                        <button type="button" class="ced-btn" data-thv-diff-prev data-tooltip="${escapeHtml(t('tt_diff_prev_hunk'))}" aria-label="${escapeHtml(t('tt_diff_prev_hunk'))}" disabled>${upIcon}</button>
                        <button type="button" class="ced-btn" data-thv-diff-next data-tooltip="${escapeHtml(t('tt_diff_next_hunk'))}" aria-label="${escapeHtml(t('tt_diff_next_hunk'))}" disabled>${downIcon}</button>
                        <button type="button" class="ced-btn primary" data-thv-diff-back data-tooltip="${escapeHtml(t('tt_diff_back_editor'))}">${escapeHtml(t('diff_btn_back'))}</button>
                    </div>
                </div>
                <div class="ced-diff-trunc" data-thv-diff-trunc hidden>${escapeHtml(t('diff_truncated_badge'))}</div>
                <div class="ced-diff-list" data-thv-diff-body></div>
            </div>
            <div class="ced-status-bar" data-thv-status>
                <div class="ced-status-left">
                    <button type="button" class="ced-status-btn" data-thv-pos data-tooltip="${escapeHtml(t('tt_txted_goto_input'))}"></button>
                    <span class="ced-status-badge" data-thv-sel hidden></span>
                </div>
                <div class="ced-status-right">
                    <span class="ced-status-hint" data-thv-hint>${escapeHtml(t('txted_hint_col_drag'))}</span>
                    <span class="ced-status-sep" data-thv-hint-sep aria-hidden="true">·</span>
                    <button type="button" class="ced-status-btn" data-thv-zoom data-tooltip="${escapeHtml(t('tt_txted_zoom_reset'))}">100%</button>
                    <button type="button" class="ced-status-btn" data-thv-eol data-tooltip="${escapeHtml(t('tt_txted_eol'))}"></button>
                    <select class="ced-status-select" data-thv-enc data-tooltip="${escapeHtml(t('tt_txted_encoding'))}" aria-label="${escapeHtml(t('tt_txted_encoding'))}">
                        ${encOptions}
                    </select>
                </div>
            </div>
        </div>
    `;
}

function _thvQuerySurfaceDom(container) {
    return {
        shell: container.querySelector('[data-thv-shell]'),
        metaEnc: container.querySelector('[data-thv-meta-enc]'),
        metaLines: container.querySelector('[data-thv-meta-lines]'),
        metaSize: container.querySelector('[data-thv-meta-size]'),
        dirtyBadge: container.querySelector('[data-thv-dirty]'),
        roBadge: container.querySelector('[data-thv-ro-badge]'),
        liveBadge: container.querySelector('[data-thv-live-badge]'),
        truncBanner: container.querySelector('[data-thv-trunc-banner]'),
        truncMsg: container.querySelector('[data-thv-trunc-msg]'),
        loadFullBtn: container.querySelector('[data-thv-load-full]'),
        warnBanner: container.querySelector('[data-thv-warn-banner]'),
        warnMsg: container.querySelector('[data-thv-warn-msg]'),
        saveBtn: container.querySelector('[data-thv-save]'),
        saveAsBtn: container.querySelector('[data-thv-save-as]'),
        diffBtn: container.querySelector('[data-thv-diff]'),
        undoBtn: container.querySelector('[data-thv-undo]'),
        redoBtn: container.querySelector('[data-thv-redo]'),
        findToggleBtn: container.querySelector('[data-thv-find-toggle]'),
        filterToggleBtn: container.querySelector('[data-thv-filter-toggle]'),
        gotoToggleBtn: container.querySelector('[data-thv-goto-toggle]'),
        sectionsSel: container.querySelector('[data-thv-sections]'),
        transformBtn: container.querySelector('[data-thv-transform]'),
        syntaxSel: container.querySelector('[data-thv-syntax]'),
        wrapBtn: container.querySelector('[data-thv-wrap]'),
        roToggleBtn: container.querySelector('[data-thv-ro-toggle]'),
        monitorBtn: container.querySelector('[data-thv-monitor]'),
        copyBtn: container.querySelector('[data-thv-copy]'),
        findBar: container.querySelector('[data-thv-find-bar]'),
        replaceToggleBtn: container.querySelector('[data-thv-replace-toggle]'),
        findInput: container.querySelector('[data-thv-find-input]'),
        flagCaseBtn: container.querySelector('[data-thv-flag-case]'),
        flagWordBtn: container.querySelector('[data-thv-flag-word]'),
        flagRegexBtn: container.querySelector('[data-thv-flag-regex]'),
        flagSelBtn: container.querySelector('[data-thv-flag-sel]'),
        findCountEl: container.querySelector('[data-thv-find-count]'),
        findPrevBtn: container.querySelector('[data-thv-find-prev]'),
        findNextBtn: container.querySelector('[data-thv-find-next]'),
        findCloseBtn: container.querySelector('[data-thv-find-close]'),
        replaceRow: container.querySelector('[data-thv-replace-row]'),
        replaceInput: container.querySelector('[data-thv-replace-input]'),
        replaceOneBtn: container.querySelector('[data-thv-replace-one]'),
        replaceAllBtn: container.querySelector('[data-thv-replace-all]'),
        findErrorEl: container.querySelector('[data-thv-find-error]'),
        filterBar: container.querySelector('[data-thv-filter-bar]'),
        filterInput: container.querySelector('[data-thv-filter-input]'),
        filterCaseBtn: container.querySelector('[data-thv-filter-case]'),
        filterRegexBtn: container.querySelector('[data-thv-filter-regex]'),
        filterInvertBtn: container.querySelector('[data-thv-filter-invert]'),
        filterCountEl: container.querySelector('[data-thv-filter-count]'),
        filterCopyBtn: container.querySelector('[data-thv-filter-copy]'),
        filterClearBtn: container.querySelector('[data-thv-filter-clear]'),
        filterCloseBtn: container.querySelector('[data-thv-filter-close]'),
        filterErrorEl: container.querySelector('[data-thv-filter-error]'),
        filterView: container.querySelector('[data-thv-filter-view]'),
        filterShowFullBtn: container.querySelector('[data-thv-filter-show-full]'),
        filterBody: container.querySelector('[data-thv-filter-body]'),
        filterSpacer: container.querySelector('[data-thv-filter-spacer]'),
        filterRows: container.querySelector('[data-thv-filter-rows]'),
        gotoBar: container.querySelector('[data-thv-goto-bar]'),
        gotoInput: container.querySelector('[data-thv-goto-input]'),
        gotoGoBtn: container.querySelector('[data-thv-goto-go]'),
        gotoCloseBtn: container.querySelector('[data-thv-goto-close]'),
        editorHost: container.querySelector('[data-thv-editor-host]'),
        diffView: container.querySelector('[data-thv-diff-view]'),
        diffAddEl: container.querySelector('[data-thv-diff-add]'),
        diffDelEl: container.querySelector('[data-thv-diff-del]'),
        diffHunkPosEl: container.querySelector('[data-thv-diff-hunk-pos]'),
        diffMetaNoteEl: container.querySelector('[data-thv-diff-meta-note]'),
        diffTruncEl: container.querySelector('[data-thv-diff-trunc]'),
        diffScopeBtns: container.querySelectorAll('[data-thv-diff-scope]'),
        diffPrevBtn: container.querySelector('[data-thv-diff-prev]'),
        diffNextBtn: container.querySelector('[data-thv-diff-next]'),
        diffBackBtn: container.querySelector('[data-thv-diff-back]'),
        diffBody: container.querySelector('[data-thv-diff-body]'),
        posEl: container.querySelector('[data-thv-pos]'),
        selEl: container.querySelector('[data-thv-sel]'),
        hintEl: container.querySelector('[data-thv-hint]'),
        hintSepEl: container.querySelector('[data-thv-hint-sep]'),
        zoomBtn: container.querySelector('[data-thv-zoom]'),
        eolBtn: container.querySelector('[data-thv-eol]'),
        encSel: container.querySelector('[data-thv-enc]')
    };
}

function _thvSyncSectionSelect(surface, inst) {
    if (!surface || !surface.dom || !surface.dom.sectionsSel) return;
    const sel = surface.dom.sectionsSel;
    const useIni = _thvResolveUseIni(inst);
    const sections = Array.isArray(surface.sections) ? surface.sections : [];
    if (!useIni || sections.length === 0) {
        sel.hidden = true;
        return;
    }
    sel.hidden = false;
    const sig = _thvSectionsSignature(sections);
    if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        const frag = document.createDocumentFragment();
        const headerOpt = document.createElement('option');
        headerOpt.value = '';
        headerOpt.textContent = t('txted_sections_header', { count: _thvFormatCount(sections.length) });
        frag.appendChild(headerOpt);
        for (let i = 0; i < sections.length; i++) {
            const sec = sections[i];
            const opt = document.createElement('option');
            opt.value = String(sec.lineIndex);
            opt.textContent = sec.parent ? `[${sec.name}]:[${sec.parent}]` : `[${sec.name}]`;
            frag.appendChild(opt);
        }
        sel.innerHTML = '';
        sel.appendChild(frag);
    }
    if (document.activeElement !== sel && surface.cursorInfo) {
        const idx = _thvFindActiveSectionIndex(sections, Math.max(0, (Number(surface.cursorInfo.line) || 1) - 1));
        sel.value = idx >= 0 ? String(sections[idx].lineIndex) : '';
    }
}

function _thvRefreshSurfaceCursor(surface, inst) {
    if (!surface || !surface.dom) return;
    const d = surface.dom;
    const info = surface.cursorInfo || {
        line: 1,
        col: 1,
        cursorCount: 1,
        isColumnSelection: false,
        columnRows: 0,
        columnCols: 0,
        selectedChars: 0,
        selectedLines: 0,
        hasSelection: false
    };
    if (d.posEl) {
        d.posEl.textContent = t('txted_status_pos', {
            line: _thvFormatCount(info.line || 1),
            col: _thvFormatCount(info.col || 1)
        });
    }
    if (d.selEl) {
        let badgeText = '';
        if (info.isColumnSelection && (info.columnRows > 0 || info.columnCols > 0)) {
            badgeText = t('txted_status_col_sel', {
                rows: _thvFormatCount(info.columnRows || 1),
                cols: _thvFormatCount(info.columnCols || 0)
            });
        } else if ((Number(info.cursorCount) || 1) > 1) {
            badgeText = t('txted_status_cursors', {
                count: _thvFormatCount(info.cursorCount)
            });
        } else if ((Number(info.selectedChars) || 0) > 0) {
            if ((Number(info.selectedLines) || 0) > 1) {
                badgeText = t('txted_status_sel_lines', {
                    chars: _thvFormatCount(info.selectedChars),
                    lines: _thvFormatCount(info.selectedLines)
                });
            } else {
                badgeText = t('txted_status_sel_chars', {
                    chars: _thvFormatCount(info.selectedChars)
                });
            }
        }
        d.selEl.textContent = badgeText;
        d.selEl.hidden = !badgeText;
    }
    if (d.sectionsSel && !d.sectionsSel.hidden && document.activeElement !== d.sectionsSel) {
        const sections = Array.isArray(surface.sections) ? surface.sections : [];
        const idx = _thvFindActiveSectionIndex(sections, Math.max(0, (Number(info.line) || 1) - 1));
        d.sectionsSel.value = idx >= 0 ? String(sections[idx].lineIndex) : '';
    }
}

function _thvRefreshSearchUi(surface, inst) {
    if (!surface || !surface.dom) return;
    const d = surface.dom;
    const ss = inst.searchState;
    const res = surface.searchResult || { total: 0, activeIndex: -1, error: null };
    const ro = _thvIsEffectiveReadOnly(inst);
    const hasQuery = Boolean(ss.query);
    const hasErr = Boolean(res.error);

    if (d.findToggleBtn) d.findToggleBtn.classList.toggle('is-active', Boolean(ss.open));
    if (d.findBar) d.findBar.hidden = !ss.open;
    if (d.replaceRow) d.replaceRow.hidden = !(ss.open && ss.replaceOpen);
    if (d.replaceToggleBtn) {
        d.replaceToggleBtn.textContent = ss.replaceOpen ? '▾' : '▸';
        d.replaceToggleBtn.setAttribute('aria-expanded', ss.replaceOpen ? 'true' : 'false');
        d.replaceToggleBtn.classList.toggle('is-active', Boolean(ss.replaceOpen));
    }
    if (d.flagCaseBtn) d.flagCaseBtn.classList.toggle('is-active', Boolean(ss.caseSensitive));
    if (d.flagWordBtn) d.flagWordBtn.classList.toggle('is-active', Boolean(ss.wholeWord));
    if (d.flagRegexBtn) {
        d.flagRegexBtn.classList.toggle('is-active', Boolean(ss.regex));
        d.flagRegexBtn.classList.toggle('is-error', Boolean(ss.regex && hasErr));
    }
    if (d.flagSelBtn) d.flagSelBtn.classList.toggle('is-active', Boolean(ss.inSelection));

    if (d.findInput) {
        d.findInput.classList.toggle('is-error', hasErr);
        if (hasErr) {
            d.findInput.setAttribute('data-tooltip', String(res.error));
        } else {
            d.findInput.removeAttribute('data-tooltip');
        }
    }
    if (d.findErrorEl) {
        d.findErrorEl.textContent = hasErr ? String(res.error) : '';
        d.findErrorEl.hidden = !hasErr;
    }
    if (d.findCountEl) {
        d.findCountEl.classList.remove('is-empty', 'is-error');
        if (hasErr) {
            d.findCountEl.textContent = t('txted_find_err_badge');
            d.findCountEl.classList.add('is-error');
        } else if (!hasQuery) {
            d.findCountEl.textContent = '';
        } else if ((res.total || 0) === 0) {
            d.findCountEl.textContent = t('txt_find_no_matches');
            d.findCountEl.classList.add('is-empty');
        } else {
            const cur = res.activeIndex >= 0 ? res.activeIndex + 1 : 1;
            d.findCountEl.textContent = t('txt_find_matches', {
                current: _thvFormatCount(cur),
                total: _thvFormatCount(res.total)
            });
        }
    }
    const navDisabled = hasErr || !hasQuery || (res.total || 0) === 0;
    if (d.findPrevBtn) d.findPrevBtn.disabled = navDisabled;
    if (d.findNextBtn) d.findNextBtn.disabled = navDisabled;
    if (d.replaceOneBtn) d.replaceOneBtn.disabled = ro || navDisabled;
    if (d.replaceAllBtn) d.replaceAllBtn.disabled = ro || hasErr || !hasQuery || (res.total || 0) === 0;
}

const _THV_DIFF_MAX_DOM_ROWS = 8000;

function _thvNormalizeTextForLineDiff(raw) {
    return String(raw == null ? '' : raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function _thvJumpTextDiffHunk(surface, inst, targetIdx) {
    if (!surface || !surface.dom || !surface.dom.diffBody || !inst) return;
    const total = inst.diffHunkCount || 0;
    if (total <= 0) return;
    const wrapped = ((targetIdx % total) + total) % total;
    inst.diffActiveHunk = wrapped;
    const d = surface.dom;
    if (d.diffHunkPosEl) {
        d.diffHunkPosEl.hidden = false;
        d.diffHunkPosEl.textContent = t('diff_hunk_counter', {
            current: _thvFormatCount(wrapped + 1),
            total: _thvFormatCount(total)
        });
    }
    const prevActive = d.diffBody.querySelector('.ced-diff-row.is-active-hunk');
    if (prevActive) prevActive.classList.remove('is-active-hunk');
    const rowEl = d.diffBody.querySelector(`.ced-diff-row[data-diff-hunk="${wrapped}"]:not(.is-sep)`)
        || d.diffBody.querySelector(`.ced-diff-row[data-diff-hunk="${wrapped}"]`);
    if (rowEl) {
        rowEl.classList.add('is-active-hunk');
        if (typeof rowEl.scrollIntoView === 'function') {
            rowEl.scrollIntoView({ block: 'center' });
        }
    }
}

function _thvRenderTextDiffSurface(surface, inst) {
    if (!surface || !surface.dom || !surface.dom.diffBody || !inst) return;
    const d = surface.dom;
    const origNorm = _thvNormalizeTextForLineDiff(inst.initialText || '');
    const currNorm = _thvNormalizeTextForLineDiff(surface.editor ? surface.editor.getText() : origNorm);
    const result = computeUnifiedLineDiff(origNorm, currNorm, {
        contextLines: 3,
        fullFile: Boolean(inst.diffFullFile),
        maxSpanLines: 12000
    });
    const rows = Array.isArray(result && result.rows) ? result.rows : [];
    const hunks = Array.isArray(result && result.hunks) ? result.hunks : [];
    const added = Number(result && result.addedCount || 0);
    const removed = Number(result && result.removedCount || 0);
    const domTruncated = rows.length > _THV_DIFF_MAX_DOM_ROWS;
    const truncated = Boolean((result && result.truncated) || domTruncated);

    inst.diffHunkCount = hunks.length;
    if (inst.diffActiveHunk >= hunks.length) inst.diffActiveHunk = 0;

    if (d.diffAddEl) d.diffAddEl.textContent = `+${_thvFormatCount(added)}`;
    if (d.diffDelEl) d.diffDelEl.textContent = `-${_thvFormatCount(removed)}`;
    if (d.diffTruncEl) d.diffTruncEl.hidden = !truncated;

    const metaChanges = [];
    if (inst.encoding !== inst.originalEncoding) {
        metaChanges.push(`${inst.originalEncoding} → ${inst.encoding}`);
    }
    if (inst.lineEnding !== inst.originalLineEnding) {
        metaChanges.push(`${inst.originalLineEnding} → ${inst.lineEnding}`);
    }
    if (d.diffMetaNoteEl) {
        d.diffMetaNoteEl.hidden = metaChanges.length === 0;
        d.diffMetaNoteEl.textContent = metaChanges.join(' · ');
    }

    if (d.diffScopeBtns) {
        d.diffScopeBtns.forEach((btn) => {
            const isFull = btn.getAttribute('data-thv-diff-scope') === 'full';
            btn.classList.toggle('is-active', isFull === Boolean(inst.diffFullFile));
        });
    }
    const navDisabled = hunks.length === 0;
    if (d.diffPrevBtn) d.diffPrevBtn.disabled = navDisabled;
    if (d.diffNextBtn) d.diffNextBtn.disabled = navDisabled;
    if (d.diffHunkPosEl) {
        d.diffHunkPosEl.hidden = hunks.length === 0;
        if (hunks.length > 0) {
            d.diffHunkPosEl.textContent = t('diff_hunk_counter', {
                current: _thvFormatCount(inst.diffActiveHunk + 1),
                total: _thvFormatCount(hunks.length)
            });
        }
    }

    if (rows.length === 0 || (added === 0 && removed === 0 && !inst.diffFullFile)) {
        const emptyMsg = metaChanges.length > 0
            ? t('diff_meta_only_notice', { changes: metaChanges.join(' · ') })
            : t('diff_no_changes');
        d.diffBody.innerHTML = `<div class="ced-diff-empty">${escapeHtml(emptyMsg)}</div>`;
        return;
    }

    const limit = Math.min(rows.length, _THV_DIFF_MAX_DOM_ROWS);
    const parts = [];
    for (let i = 0; i < limit; i++) {
        const r = rows[i];
        if (!r) continue;
        const hAttr = (r.hunkIndex !== undefined && r.hunkIndex !== null && r.hunkIndex >= 0)
            ? ` data-diff-hunk="${r.hunkIndex}"`
            : '';
        if (r.kind === 'sep') {
            parts.push(
                `<div class="ced-diff-row is-sep"${hAttr}>`
                + '<span class="ced-diff-ln-old"></span>'
                + '<span class="ced-diff-ln-new"></span>'
                + '<span class="ced-diff-sign">⋯</span>'
                + `<span class="ced-diff-text">${escapeHtml(r.text || '···')}</span>`
                + '</div>'
            );
            continue;
        }
        const kind = r.kind === 'add' ? 'add' : (r.kind === 'del' ? 'del' : 'ctx');
        const sig = kind === 'add' ? '+' : (kind === 'del' ? '-' : ' ');
        const oldLn = r.oldLine != null && r.oldLine > 0 ? String(r.oldLine) : '';
        const newLn = r.newLine != null && r.newLine > 0 ? String(r.newLine) : '';
        const jumpLn = r.newLine != null && r.newLine > 0 ? r.newLine : (r.oldLine || 1);
        parts.push(
            `<div class="ced-diff-row is-${kind}"${hAttr} data-diff-line="${jumpLn}">`
            + `<span class="ced-diff-ln-old">${oldLn}</span>`
            + `<span class="ced-diff-ln-new">${newLn}</span>`
            + `<span class="ced-diff-sign">${sig}</span>`
            + `<span class="ced-diff-text">${escapeHtml(r.text == null ? '' : r.text)}</span>`
            + '</div>'
        );
    }
    if (domTruncated) {
        parts.push(
            `<div class="ced-diff-empty">${escapeHtml(t('diff_dom_capped', { shown: _thvFormatCount(limit), total: _thvFormatCount(rows.length) }))}</div>`
        );
    }
    d.diffBody.innerHTML = parts.join('');
    if (hunks.length > 0) {
        _thvJumpTextDiffHunk(surface, inst, inst.diffActiveHunk);
    } else {
        d.diffBody.scrollTop = 0;
    }
}

function _thvIsFilterViewActive(inst) {
    return Boolean(inst && inst.filterState && inst.filterState.open && String(inst.filterState.query || '').length > 0);
}

function _thvIsFilterNearBottom(surface, thresholdPx = 56) {
    const body = surface && surface.dom && surface.dom.filterBody;
    if (!body) return true;
    const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
    return (maxScroll - body.scrollTop) <= thresholdPx;
}

function _thvBuildLineFilterMatcher(fs) {
    const raw = String(fs && fs.query || '');
    if (!raw) {
        return { testRe: null, highlightRe: null, error: null };
    }
    const baseFlags = fs.caseSensitive ? '' : 'i';
    const hlFlags = fs.caseSensitive ? 'g' : 'gi';
    let pattern = '';
    if (fs.regex) {
        pattern = raw;
    } else if (raw.includes('*') || raw.includes('?')) {
        pattern = raw
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
    } else {
        pattern = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    try {
        const testRe = new RegExp(pattern, baseFlags);
        const highlightRe = fs.invert ? null : new RegExp(pattern, hlFlags);
        return { testRe, highlightRe, error: null };
    } catch (err) {
        return {
            testRe: null,
            highlightRe: null,
            error: err && err.message ? err.message : t('txted_filter_regex_err')
        };
    }
}

function _thvHighlightFilterLineHtml(text, highlightRe) {
    const src = String(text == null ? '' : text);
    if (!highlightRe || !src) return escapeHtml(src);
    highlightRe.lastIndex = 0;
    let out = '';
    let last = 0;
    let spans = 0;
    let m;
    while ((m = highlightRe.exec(src)) !== null) {
        const len = m[0].length;
        if (len === 0) {
            if (highlightRe.lastIndex >= src.length) break;
            highlightRe.lastIndex += 1;
            continue;
        }
        const idx = m.index;
        if (idx > last) out += escapeHtml(src.slice(last, idx));
        out += `<mark class="text-match">${escapeHtml(src.slice(idx, idx + len))}</mark>`;
        last = idx + len;
        spans += 1;
        if (spans >= 80) break;
    }
    if (last < src.length) out += escapeHtml(src.slice(last));
    return out;
}

function _thvRenderFilterViewport(surface, inst) {
    if (!surface || !surface.dom || !inst || inst.disposed) return;
    const d = surface.dom;
    if (!d.filterBody || !d.filterSpacer || !d.filterRows) return;
    const fd = surface.filterData || { matches: [], totalLines: 0, error: null, highlightRe: null, rowHeight: _THV_FILTER_BASE_ROW_H, gutterPx: 46 };
    const zoomScale = Math.max(0.5, (Number(inst.zoomPct) || 100) / 100);
    const rowH = Math.max(15, Math.round(_THV_FILTER_BASE_ROW_H * zoomScale));
    const fontPx = Math.max(9, Math.round(12 * zoomScale * 10) / 10);
    fd.rowHeight = rowH;

    d.filterBody.style.setProperty('--ced-filter-row-h', `${rowH}px`);
    d.filterBody.style.setProperty('--ced-filter-font-size', `${fontPx}px`);
    d.filterBody.style.setProperty('--ced-filter-gutter-w', `${fd.gutterPx || 46}px`);

    const matches = Array.isArray(fd.matches) ? fd.matches : [];
    if (fd.error) {
        d.filterSpacer.style.height = 'auto';
        d.filterRows.style.transform = 'translateY(0px)';
        d.filterRows.innerHTML = `<div class="ced-diff-empty">${escapeHtml(fd.error)}</div>`;
        return;
    }
    if (matches.length === 0) {
        d.filterSpacer.style.height = 'auto';
        d.filterRows.style.transform = 'translateY(0px)';
        d.filterRows.innerHTML = `<div class="ced-diff-empty">${escapeHtml(t('txted_filter_no_matches'))}</div>`;
        return;
    }

    const totalH = matches.length * rowH;
    d.filterSpacer.style.height = `${totalH}px`;
    const scrollTop = Math.max(0, d.filterBody.scrollTop || 0);
    const vpH = Math.max(200, d.filterBody.clientHeight || 400);
    const first = Math.max(0, Math.floor(scrollTop / rowH) - _THV_FILTER_OVERSCAN);
    const last = Math.min(matches.length - 1, Math.ceil((scrollTop + vpH) / rowH) + _THV_FILTER_OVERSCAN);

    const parts = [];
    for (let i = first; i <= last; i++) {
        const item = matches[i];
        const htmlText = _thvHighlightFilterLineHtml(item.text, fd.highlightRe);
        parts.push(
            `<div class="ced-filter-row" data-filter-line="${item.lineNum}" data-filter-idx="${i}">`
            + `<span class="ced-filter-ln">${item.lineNum}</span>`
            + `<span class="ced-filter-text">${htmlText || ' '}</span>`
            + '</div>'
        );
    }
    d.filterRows.style.transform = `translateY(${first * rowH}px)`;
    d.filterRows.innerHTML = parts.join('');
}

function _thvRefreshFilterBarUi(surface, inst) {
    if (!surface || !surface.dom || !inst || !inst.filterState) return;
    const d = surface.dom;
    const fs = inst.filterState;
    const fd = surface.filterData || { matches: [], totalLines: 0, error: null };

    if (d.filterBar) {
        d.filterBar.hidden = !fs.open || Boolean(inst.diffOpen);
    }
    if (d.filterToggleBtn) {
        d.filterToggleBtn.classList.toggle('is-active', Boolean(fs.open));
        d.filterToggleBtn.classList.toggle('has-filter', Boolean(fs.query && fs.query.length > 0));
    }
    if (d.filterInput && d.filterInput.value !== fs.query) {
        d.filterInput.value = fs.query;
    }
    if (d.filterCaseBtn) d.filterCaseBtn.classList.toggle('is-active', Boolean(fs.caseSensitive));
    if (d.filterRegexBtn) d.filterRegexBtn.classList.toggle('is-active', Boolean(fs.regex));
    if (d.filterInvertBtn) d.filterInvertBtn.classList.toggle('is-active', Boolean(fs.invert));
    if (d.filterClearBtn) d.filterClearBtn.hidden = !fs.query;

    if (d.filterErrorEl) {
        if (fd.error) {
            d.filterErrorEl.hidden = false;
            d.filterErrorEl.textContent = fd.error;
        } else {
            d.filterErrorEl.hidden = true;
            d.filterErrorEl.textContent = '';
        }
    }

    const matchCount = Array.isArray(fd.matches) ? fd.matches.length : 0;
    const totalLines = Number(fd.totalLines) || (surface.editor ? surface.editor.getLineCount() : 0);
    if (d.filterCountEl) {
        if (!fs.query) {
            d.filterCountEl.textContent = '';
            d.filterCountEl.classList.remove('is-empty');
        } else if (fd.error) {
            d.filterCountEl.textContent = t('txted_filter_invalid_regex');
            d.filterCountEl.classList.add('is-empty');
        } else {
            d.filterCountEl.textContent = t('txted_filter_count', {
                matched: _thvFormatCount(matchCount),
                total: _thvFormatCount(totalLines)
            });
            d.filterCountEl.classList.toggle('is-empty', matchCount === 0);
        }
    }
    if (d.filterCopyBtn) {
        d.filterCopyBtn.disabled = !fs.query || Boolean(fd.error) || matchCount === 0;
    }
}

function _thvRecomputeFilterSurface(surface, inst, { scrollToBottom = false, preserveScrollTop = null } = {}) {
    if (!surface || !surface.dom || !inst || !inst.filterState) return;
    const fs = inst.filterState;
    const lines = (surface.editor && typeof surface.editor.getLines === 'function')
        ? surface.editor.getLines()
        : String(inst.initialText || '').split('\n');
    const totalLines = lines.length;
    const digits = Math.max(3, String(Math.max(1, totalLines)).length);
    const zoomScale = Math.max(0.5, (Number(inst.zoomPct) || 100) / 100);
    const gutterPx = Math.max(40, Math.round((digits * 8 + 18) * zoomScale));

    if (!fs.query) {
        surface.filterData = { matches: [], totalLines, error: null, highlightRe: null, rowHeight: _THV_FILTER_BASE_ROW_H, gutterPx };
        _thvRefreshFilterBarUi(surface, inst);
        return;
    }

    const { testRe, highlightRe, error } = _thvBuildLineFilterMatcher(fs);
    const matches = [];
    if (!error && testRe) {
        const invert = Boolean(fs.invert);
        for (let i = 0; i < totalLines; i++) {
            const line = lines[i];
            const hit = testRe.test(line);
            if (invert ? !hit : hit) {
                matches.push({ lineNum: i + 1, text: line });
            }
        }
    }

    surface.filterData = {
        matches,
        totalLines,
        error,
        highlightRe,
        rowHeight: Math.max(15, Math.round(_THV_FILTER_BASE_ROW_H * zoomScale)),
        gutterPx
    };

    _thvRefreshFilterBarUi(surface, inst);
    if (_thvIsFilterViewActive(inst) && !inst.diffOpen && surface.dom.filterBody) {
        const body = surface.dom.filterBody;
        _thvRenderFilterViewport(surface, inst);
        if (scrollToBottom) {
            body.scrollTop = Math.max(0, body.scrollHeight - body.clientHeight);
            _thvRenderFilterViewport(surface, inst);
        } else if (preserveScrollTop !== null && Number.isFinite(preserveScrollTop)) {
            body.scrollTop = Math.max(0, Math.min(preserveScrollTop, Math.max(0, body.scrollHeight - body.clientHeight)));
            _thvRenderFilterViewport(surface, inst);
        } else {
            body.scrollTop = 0;
            _thvRenderFilterViewport(surface, inst);
        }
    }
}

function _thvRecomputeFilterAllSurfaces(inst, opts = {}) {
    const surfaces = _thvAllSurfaces(inst);
    for (let i = 0; i < surfaces.length; i++) {
        _thvRecomputeFilterSurface(surfaces[i], inst, opts);
    }
    _thvRefreshAllSurfaceChrome(inst);
}

function _thvScheduleFilter(surface, inst) {
    if (!surface || !inst) return;
    if (surface.filterTimer !== null && surface.filterTimer !== undefined) {
        clearTimeout(surface.filterTimer);
        surface.filterTimer = null;
    }
    surface.filterTimer = setTimeout(() => {
        surface.filterTimer = null;
        if (!inst.disposed) {
            _thvRecomputeFilterAllSurfaces(inst);
        }
    }, _THV_FILTER_DEBOUNCE_MS);
}

function _thvOpenFilterBar(surface, inst) {
    if (!surface || !surface.dom || !inst || !inst.filterState) return;
    if (inst.diffOpen) {
        _thvSetTextDiffOpen(surface, inst, false);
    }
    inst.filterState.open = true;
    _thvRecomputeFilterAllSurfaces(inst);
    if (surface.dom.filterInput) {
        surface.dom.filterInput.focus();
        surface.dom.filterInput.select();
    }
}

function _thvCloseFilterBar(surface, inst, { focusEditor = true } = {}) {
    if (!inst || !inst.filterState) return;
    inst.filterState.open = false;
    _thvRefreshAllSurfaceChrome(inst);
    if (focusEditor && surface && surface.editor) {
        requestAnimationFrame(() => {
            if (!inst.disposed && surface.editor) {
                surface.editor.refreshLayout();
                surface.editor.focus();
            }
        });
    }
}

function _thvJumpFromFilterToLine(surface, inst, line1Based) {
    if (!surface || !inst) return;
    const ln = Math.max(1, Math.trunc(Number(line1Based) || 1));
    inst.filterState.open = false;
    _thvRefreshAllSurfaceChrome(inst);
    requestAnimationFrame(() => {
        if (!inst.disposed && surface.editor && typeof surface.editor.goToLine === 'function') {
            surface.editor.refreshLayout();
            surface.editor.goToLine(ln, 1);
            surface.editor.focus();
        }
    });
}

function _thvShowFilterContextMenu(surface, inst, clientX, clientY, rowEl) {
    if (!surface || !surface.dom || !inst) return;
    const fd = surface.filterData || { matches: [] };
    const matches = Array.isArray(fd.matches) ? fd.matches : [];
    const lineNum = rowEl ? Math.max(1, Number.parseInt(rowEl.getAttribute('data-filter-line'), 10) || 0) : 0;
    const matchIdx = rowEl ? Number.parseInt(rowEl.getAttribute('data-filter-idx'), 10) : -1;
    const lineText = (matchIdx >= 0 && matchIdx < matches.length) ? String(matches[matchIdx].text || '') : '';

    let selectedText = '';
    try {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && surface.dom.filterBody && surface.dom.filterBody.contains(sel.anchorNode)) {
            selectedText = sel.toString();
        }
    } catch (_) {}

    const copyAllFiltered = async () => {
        if (matches.length === 0) return;
        const text = matches.map((m) => m.text).join('\n');
        if (await _thvCopyToClipboard(text)) {
            showNotification(t('txted_filter_copied_toast', { count: _thvFormatCount(matches.length) }), 'success', 2400);
        }
    };

    const entries = [];
    if (lineNum > 0) {
        entries.push({
            label: t('txted_filter_ctx_jump', { line: _thvFormatCount(lineNum) }),
            icon: 'locate',
            onClick: () => _thvJumpFromFilterToLine(surface, inst, lineNum)
        });
        entries.push({
            label: t('txted_filter_ctx_copy_line'),
            icon: 'copy',
            onClick: async () => {
                if (await _thvCopyToClipboard(lineText)) {
                    showNotification(t('txt_copied_toast'), 'success', 2000);
                }
            }
        });
    }
    if (selectedText) {
        entries.push({
            label: t('txted_ctx_copy'),
            icon: 'copy',
            onClick: async () => {
                if (await _thvCopyToClipboard(selectedText)) {
                    showNotification(t('txt_copied_toast'), 'success', 2000);
                }
            }
        });
    }
    if (entries.length > 0) {
        entries.push({ type: 'separator' });
    }
    entries.push({
        label: t('txted_filter_ctx_copy_all', { count: _thvFormatCount(matches.length) }),
        icon: 'copy',
        disabled: matches.length === 0,
        onClick: copyAllFiltered
    });
    entries.push({
        label: t('txted_filter_btn_full'),
        onClick: () => _thvCloseFilterBar(surface, inst, { focusEditor: true })
    });

    if (surface.mode === 'modal') {
        _thvOpenPopoverMenu({
            ownerInst: inst,
            hostEl: surface.dom.shell,
            x: clientX,
            y: clientY,
            entries
        });
    } else {
        showContextMenu(clientX, clientY, entries);
    }
}

async function _thvPollMonitor(inst, { forceReload = false, forceScrollBottom = false } = {}) {
    if (!inst || inst.disposed || !inst.monitorActive || inst.monitorPollBusy || inst.saving || inst.loadingFull) {
        return;
    }
    const seq = inst.seq;
    inst.monitorPollBusy = true;
    try {
        let stat = null;
        try {
            stat = await api.statMediaTarget({ target: inst.target });
        } catch (_) {
            return;
        }
        if (inst.disposed || inst.seq !== seq || !inst.monitorActive) return;
        if (!stat || !stat.exists) return;

        const prev = inst.monitorLastStat;
        const unchanged = !forceReload
            && prev
            && prev.size === stat.size
            && prev.modifiedMs === stat.modifiedMs;
        if (unchanged) return;

        if (inst.dirty && !forceReload) {
            if (!inst.monitorPausedDirty) {
                inst.monitorPausedDirty = true;
                _thvRefreshAllSurfaceChrome(inst);
            }
            return;
        }

        const surfacesBefore = _thvAllSurfaces(inst).map((surf) => ({
            surf,
            edAtBottom: forceScrollBottom || Boolean(surf.editor && surf.editor.isNearBottom(56)),
            edScroll: surf.editor && surf.editor.getScrollPosition ? surf.editor.getScrollPosition() : { scrollTop: 0, scrollLeft: 0 },
            filterAtBottom: forceScrollBottom || _thvIsFilterNearBottom(surf, 56),
            filterScrollTop: surf.dom && surf.dom.filterBody ? surf.dom.filterBody.scrollTop : 0
        }));

        const res = await api.readTextPreview({
            target: inst.target,
            maxBytes: _THV_MAX_FULL_BYTES
        });
        if (inst.disposed || inst.seq !== seq || !inst.monitorActive) return;
        if (inst.dirty) {
            inst.monitorPausedDirty = true;
            _thvRefreshAllSurfaceChrome(inst);
            return;
        }

        const nextText = String(res && res.text != null ? res.text : '');
        inst.monitorLastStat = { size: stat.size, modifiedMs: stat.modifiedMs };
        inst.monitorPausedDirty = false;
        inst.detectedEncoding = _thvNormalizeDetectedEncoding(res && res.encoding);
        inst.encoding = _thvNormalizeEncoding(res && res.encoding);
        inst.originalEncoding = inst.encoding;
        inst.lineEnding = _thvNormalizeLineEnding(res && res.lineEnding);
        inst.originalLineEnding = inst.lineEnding;
        inst.totalSize = Number(res && res.totalSize != null ? res.totalSize : nextText.length);
        inst.previewBytes = Number(res && res.previewBytes != null ? res.previewBytes : inst.totalSize);
        inst.truncated = Boolean(res && res.truncated);
        inst.overMaxBytes = inst.totalSize > _THV_MAX_FULL_BYTES;
        inst.autoIsIni = Boolean(isIniLikeDocument(inst.entry, nextText));
        inst.initialText = nextText;
        inst.editorDirty = false;
        _thvSetDirty(inst, false);

        const useIni = _thvResolveUseIni(inst);
        const effRo = _thvIsEffectiveReadOnly(inst);
        for (let i = 0; i < surfacesBefore.length; i++) {
            const snap = surfacesBefore[i];
            const surf = snap.surf;
            if (!surf || !surf.editor) continue;
            surf.editor.setUseIniSyntax(useIni);
            surf.editor.setText(nextText, { resetHistory: true, markClean: true });
            surf.editor.setReadOnly(effRo);
            surf.lineCount = surf.editor.getLineCount();
            surf.sections = surf.editor.getSections();
            _thvSyncSectionSelect(surf, inst);
            if (snap.edAtBottom) {
                surf.editor.scrollToBottom();
            } else {
                surf.editor.setScrollPosition(snap.edScroll.scrollTop, snap.edScroll.scrollLeft);
            }
            if (inst.searchState.open && inst.searchState.query) {
                _thvApplySearchOnSurface(surf, inst, false);
            }
            if (inst.filterState && inst.filterState.query) {
                _thvRecomputeFilterSurface(surf, inst, {
                    scrollToBottom: snap.filterAtBottom,
                    preserveScrollTop: snap.filterAtBottom ? null : snap.filterScrollTop
                });
            }
        }
        _thvRefreshAllSurfaceChrome(inst);
    } catch (_) {
        // Ignore transient read errors while another process is actively writing to the file.
    } finally {
        inst.monitorPollBusy = false;
    }
}

async function _thvSetMonitorMode(inst, enabled) {
    if (!inst || inst.disposed) return;
    const next = Boolean(enabled);
    if (next === Boolean(inst.monitorActive)) return;

    if (next) {
        inst.monitorActive = true;
        inst.monitorPausedDirty = false;
        inst.monitorPrevReadOnly = Boolean(inst.userReadOnly);
        if (!_thvIsForcedReadOnly(inst) && !inst.userReadOnly) {
            inst.userReadOnly = true;
            inst.monitorAutoLocked = true;
        } else {
            inst.monitorAutoLocked = false;
        }

        const effRo = _thvIsEffectiveReadOnly(inst);
        const surfaces = _thvAllSurfaces(inst);
        for (let i = 0; i < surfaces.length; i++) {
            const surf = surfaces[i];
            if (surf.editor) {
                surf.editor.setReadOnly(effRo);
                surf.editor.scrollToBottom();
            }
            if (_thvIsFilterViewActive(inst) && surf.dom && surf.dom.filterBody) {
                surf.dom.filterBody.scrollTop = Math.max(0, surf.dom.filterBody.scrollHeight - surf.dom.filterBody.clientHeight);
                _thvRenderFilterViewport(surf, inst);
            }
        }
        _thvRefreshAllSurfaceChrome(inst);

        try {
            const st = await api.statMediaTarget({ target: inst.target });
            if (!inst.disposed && inst.monitorActive && st && st.exists) {
                inst.monitorLastStat = { size: st.size, modifiedMs: st.modifiedMs };
            }
        } catch (_) {}

        if (inst.disposed || !inst.monitorActive) return;

        if (inst.truncated && !inst.overMaxBytes && !inst.dirty) {
            _thvPollMonitor(inst, { forceReload: true, forceScrollBottom: true });
        }

        _thvStopMonitorTimer(inst);
        inst.monitorTimer = setInterval(() => {
            _thvPollMonitor(inst);
        }, _THV_MONITOR_POLL_MS);
    } else {
        _thvStopMonitorTimer(inst);
        inst.monitorActive = false;
        inst.monitorPausedDirty = false;
        if (inst.monitorAutoLocked && !inst.monitorPrevReadOnly) {
            inst.userReadOnly = false;
        }
        inst.monitorAutoLocked = false;
        const effRo = _thvIsEffectiveReadOnly(inst);
        const surfaces = _thvAllSurfaces(inst);
        for (let i = 0; i < surfaces.length; i++) {
            if (surfaces[i].editor) {
                surfaces[i].editor.setReadOnly(effRo);
            }
        }
        _thvRefreshAllSurfaceChrome(inst);
    }
}

function _thvSetTextDiffOpen(surface, inst, nextOpen, { focusTarget = false } = {}) {
    if (!surface || !surface.dom || !inst) return;
    const open = Boolean(nextOpen && (inst.dirty || inst.diffOpen));
    inst.diffOpen = open;
    const d = surface.dom;
    const showFilter = !open && _thvIsFilterViewActive(inst);
    if (d.editorHost) d.editorHost.hidden = open || showFilter;
    if (d.filterView) d.filterView.hidden = !showFilter;
    if (d.filterBar && inst.filterState) d.filterBar.hidden = open || !inst.filterState.open;
    if (d.diffView) d.diffView.hidden = !open;
    if (d.diffBtn) {
        d.diffBtn.disabled = Boolean(inst.saving || (!inst.dirty && !open));
        d.diffBtn.classList.toggle('is-active', open);
    }
    if (open) {
        if (d.findBar) d.findBar.hidden = true;
        if (d.gotoBar) d.gotoBar.hidden = true;
        if (d.gotoToggleBtn) d.gotoToggleBtn.classList.remove('is-active');
        inst.diffActiveHunk = 0;
        _thvRenderTextDiffSurface(surface, inst);
        if (focusTarget && d.diffView) d.diffView.focus({ preventScroll: true });
    } else {
        if (d.findBar && inst.searchState && inst.searchState.open) d.findBar.hidden = false;
        if (showFilter) {
            _thvRecomputeFilterSurface(surface, inst);
        } else if (surface.editor) {
            requestAnimationFrame(() => {
                if (!inst.disposed && surface.editor) {
                    surface.editor.refreshLayout();
                    if (focusTarget) surface.editor.focus();
                }
            });
        }
    }
}

function _thvRefreshSurfaceChrome(surface, inst) {
    if (!surface || !surface.dom || !inst) return;
    const d = surface.dom;
    const forcedRo = _thvIsForcedReadOnly(inst);
    const effRo = _thvIsEffectiveReadOnly(inst);
    const canUndo = Boolean(surface.editor && !effRo && surface.editor.canUndo());
    const canRedo = Boolean(surface.editor && !effRo && surface.editor.canRedo());
    const lineCount = surface.editor ? surface.editor.getLineCount() : (surface.lineCount || 0);

    if (d.metaEnc) {
        const showDetected = inst.detectedEncoding && inst.encoding === inst.originalEncoding;
        d.metaEnc.textContent = showDetected ? inst.detectedEncoding : inst.encoding;
    }
    if (d.metaLines) d.metaLines.textContent = t('txt_lines_count', { count: _thvFormatCount(lineCount) });
    if (d.metaSize) {
        d.metaSize.textContent = inst.truncated
            ? t('txt_truncated_badge', { shown: formatBytes(inst.previewBytes), total: formatBytes(inst.totalSize) })
            : formatBytes(inst.totalSize);
    }
    if (d.dirtyBadge) d.dirtyBadge.hidden = !inst.dirty;
    if (d.roBadge) d.roBadge.hidden = !effRo;
    if (d.liveBadge) d.liveBadge.hidden = !inst.monitorActive;

    if (d.truncBanner) {
        const showLoadableTrunc = inst.truncated && !inst.overMaxBytes;
        d.truncBanner.hidden = !showLoadableTrunc;
        if (showLoadableTrunc && d.truncMsg) {
            d.truncMsg.textContent = t('txted_trunc_banner', {
                shown: formatBytes(inst.previewBytes),
                total: formatBytes(inst.totalSize)
            });
        }
        if (d.loadFullBtn) {
            d.loadFullBtn.disabled = Boolean(inst.loadingFull);
            d.loadFullBtn.textContent = inst.loadingFull ? t('txted_loading_full') : t('txted_btn_load_full');
        }
    }

    if (d.warnBanner && d.warnMsg) {
        const msgs = [];
        if (inst.overMaxBytes) {
            msgs.push(t('txted_over_limit_banner', {
                total: formatBytes(inst.totalSize),
                limit: formatBytes(_THV_MAX_FULL_BYTES)
            }));
        }
        if (inst.isBag) {
            msgs.push(t('txted_bag_readonly_banner'));
        }
        if (inst.isLikelyBinary) {
            msgs.push(t('txt_binary_warn'));
        }
        if (inst.monitorActive && inst.monitorPausedDirty) {
            msgs.push(t('txted_monitor_dirty_paused'));
        }
        d.warnBanner.hidden = msgs.length === 0;
        d.warnMsg.textContent = msgs.join(' ');
    }

    if (d.saveBtn) {
        d.saveBtn.disabled = Boolean(inst.saving || !inst.dirty || effRo);
        d.saveBtn.classList.toggle('is-dirty', Boolean(inst.dirty && !effRo));
    }
    if (d.saveAsBtn) {
        d.saveAsBtn.disabled = Boolean(inst.saving || inst.truncated || inst.overMaxBytes);
    }
    const showFilterView = !inst.diffOpen && _thvIsFilterViewActive(inst);
    const wasFilterHidden = Boolean(d.filterView && d.filterView.hidden);
    if (inst.diffOpen) {
        if (d.editorHost) d.editorHost.hidden = true;
        if (d.filterView) d.filterView.hidden = true;
        if (d.diffView) d.diffView.hidden = false;
        _thvRenderTextDiffSurface(surface, inst);
    } else if (showFilterView) {
        if (d.editorHost) d.editorHost.hidden = true;
        if (d.diffView) d.diffView.hidden = true;
        if (d.filterView) d.filterView.hidden = false;
        if (wasFilterHidden) {
            requestAnimationFrame(() => {
                if (!inst.disposed && _thvIsFilterViewActive(inst)) {
                    _thvRenderFilterViewport(surface, inst);
                }
            });
        }
    } else {
        if (d.editorHost) d.editorHost.hidden = false;
        if (d.diffView) d.diffView.hidden = true;
        if (d.filterView) d.filterView.hidden = true;
    }
    if (d.diffBtn) {
        d.diffBtn.disabled = Boolean(inst.saving || (!inst.dirty && !inst.diffOpen));
        d.diffBtn.classList.toggle('is-active', Boolean(inst.diffOpen));
    }
    if (d.undoBtn) d.undoBtn.disabled = !canUndo;
    if (d.redoBtn) d.redoBtn.disabled = !canRedo;

    if (d.syntaxSel && d.syntaxSel.value !== inst.syntaxMode) {
        d.syntaxSel.value = inst.syntaxMode;
    }
    if (d.gotoToggleBtn && d.gotoBar) {
        d.gotoToggleBtn.classList.toggle('is-active', !d.gotoBar.hidden);
    }
    if (d.wrapBtn) {
        d.wrapBtn.classList.toggle('is-active', Boolean(inst.wordWrap));
    }
    if (d.roToggleBtn) {
        d.roToggleBtn.disabled = forcedRo;
        d.roToggleBtn.classList.toggle('is-active', effRo);
        d.roToggleBtn.innerHTML = effRo ? (ICONS.lock || '') : (ICONS.unlock || ICONS.lock || '');
        d.roToggleBtn.setAttribute('data-tooltip', forcedRo ? t('tt_txted_readonly_forced') : t('tt_txted_readonly_lock'));
    }
    if (d.monitorBtn) {
        d.monitorBtn.classList.toggle('is-active', Boolean(inst.monitorActive));
        d.monitorBtn.classList.toggle('is-monitoring', Boolean(inst.monitorActive));
        d.monitorBtn.setAttribute('data-tooltip', inst.monitorActive ? t('tt_txted_monitor_on') : t('tt_txted_monitor'));
    }

    if (d.eolBtn) {
        d.eolBtn.textContent = inst.lineEnding;
        d.eolBtn.disabled = effRo;
    }
    if (d.encSel) {
        if (d.encSel.value !== inst.encoding) {
            d.encSel.value = inst.encoding;
        }
        d.encSel.disabled = effRo;
    }
    if (d.hintEl) d.hintEl.hidden = Boolean(inst.wordWrap);
    if (d.hintSepEl) d.hintSepEl.hidden = Boolean(inst.wordWrap);

    _thvSyncSectionSelect(surface, inst);
    _thvRefreshSurfaceCursor(surface, inst);
    _thvRefreshSearchUi(surface, inst);
    _thvRefreshFilterBarUi(surface, inst);
}

function _thvCloseTextDiffAllSurfaces(inst) {
    if (!inst) return;
    const surfaces = _thvAllSurfaces(inst);
    for (let i = 0; i < surfaces.length; i++) {
        const surf = surfaces[i];
        const hadFocus = Boolean(surf && surf.dom && surf.dom.diffView && surf.dom.diffView.contains(document.activeElement));
        _thvSetTextDiffOpen(surf, inst, false, { focusTarget: hadFocus });
    }
    inst.diffOpen = false;
}

function _thvRefreshAllSurfaceChrome(inst) {
    const surfaces = _thvAllSurfaces(inst);
    for (let i = 0; i < surfaces.length; i++) {
        _thvRefreshSurfaceChrome(surfaces[i], inst);
    }
    if (inst.modalTitleEl) {
        _thvUpdateModalTitle(inst);
    }
}

function _thvUpdateModalTitle(inst) {
    if (!inst || !inst.modalTitleEl) return;
    const base = t('txted_modal_title', { name: inst.fileName || '' });
    inst.modalTitleEl.textContent = inst.dirty ? `● ${base}` : base;
}

function _thvApplySearchOnSurface(surface, inst, shouldJump = false) {
    if (!surface || !surface.editor) return;
    const ss = inst.searchState;
    if (!ss.open || !ss.query) {
        surface.editor.clearSearch();
        surface.searchResult = { total: 0, activeIndex: -1, error: null };
        _thvRefreshSearchUi(surface, inst);
        return;
    }
    const res = surface.editor.setSearch({
        query: ss.query,
        regex: Boolean(ss.regex),
        caseSensitive: Boolean(ss.caseSensitive),
        wholeWord: Boolean(ss.wholeWord),
        inSelection: Boolean(ss.inSelection)
    }) || { total: 0, activeIndex: -1, error: null };
    surface.searchResult = res;
    if (shouldJump && !res.error && res.total > 0 && res.activeIndex < 0) {
        const next = surface.editor.findNext();
        if (next) surface.searchResult = { ...res, ...next };
    }
    _thvRefreshSearchUi(surface, inst);
}

function _thvScheduleSearch(surface, inst) {
    if (surface.findTimer !== null) {
        clearTimeout(surface.findTimer);
        surface.findTimer = null;
    }
    surface.findTimer = setTimeout(() => {
        surface.findTimer = null;
        if (inst.disposed || !surface.editor) return;
        _thvApplySearchOnSurface(surface, inst, false);
    }, _THV_SEARCH_DEBOUNCE_MS);
}

function _thvOpenFindBar(surface, inst, openReplace = false) {
    if (!surface || !surface.dom || !surface.editor) return;
    if (inst && inst.diffOpen) {
        _thvSetTextDiffOpen(surface, inst, false, { focusTarget: false });
    }
    const ss = inst.searchState;
    ss.open = true;
    if (openReplace) ss.replaceOpen = true;

    const selected = String(surface.editor.getSelectedText() || '');
    if (selected && selected.length <= 200 && !selected.includes('\n') && !selected.includes('\r')) {
        ss.query = selected;
    }

    if (surface.dom.findInput && surface.dom.findInput.value !== ss.query) {
        surface.dom.findInput.value = ss.query;
    }
    if (surface.dom.replaceInput && surface.dom.replaceInput.value !== ss.replaceText) {
        surface.dom.replaceInput.value = ss.replaceText;
    }
    _thvRefreshSearchUi(surface, inst);
    if (ss.query) {
        _thvApplySearchOnSurface(surface, inst, false);
    }

    const focusTarget = (openReplace && ss.query && surface.dom.replaceInput)
        ? surface.dom.replaceInput
        : surface.dom.findInput;
    if (focusTarget) {
        focusTarget.focus();
        focusTarget.select();
    }
}

function _thvCloseFindBar(surface, inst, refocusEditor = true) {
    if (!surface) return;
    if (surface.findTimer !== null) {
        clearTimeout(surface.findTimer);
        surface.findTimer = null;
    }
    inst.searchState.open = false;
    if (surface.editor) {
        surface.editor.clearSearch();
    }
    surface.searchResult = { total: 0, activeIndex: -1, error: null };
    _thvRefreshSearchUi(surface, inst);
    if (refocusEditor && surface.editor) {
        surface.editor.focus();
    }
}

function _thvOpenGoToBar(surface) {
    if (!surface || !surface.dom || !surface.dom.gotoBar) return;
    surface.dom.gotoBar.hidden = false;
    if (surface.dom.gotoToggleBtn) surface.dom.gotoToggleBtn.classList.add('is-active');
    if (surface.dom.gotoInput) {
        const curLine = surface.cursorInfo ? (surface.cursorInfo.line || 1) : 1;
        surface.dom.gotoInput.value = String(curLine);
        surface.dom.gotoInput.style.borderColor = '';
        surface.dom.gotoInput.focus();
        surface.dom.gotoInput.select();
    }
}

function _thvCloseGoToBar(surface, refocusEditor = true) {
    if (!surface || !surface.dom || !surface.dom.gotoBar) return;
    surface.dom.gotoBar.hidden = true;
    if (surface.dom.gotoToggleBtn) surface.dom.gotoToggleBtn.classList.remove('is-active');
    if (surface.dom.gotoInput) {
        surface.dom.gotoInput.style.borderColor = '';
    }
    if (refocusEditor && surface.editor) {
        surface.editor.focus();
    }
}

function _thvSubmitGoToBar(surface) {
    if (!surface || !surface.dom || !surface.dom.gotoInput || !surface.editor) return;
    const maxLine = surface.editor.getLineCount();
    const parsed = _thvParseGoToLine(surface.dom.gotoInput.value, maxLine);
    if (!parsed) {
        surface.dom.gotoInput.style.borderColor = 'var(--error)';
        surface.dom.gotoInput.focus();
        return;
    }
    surface.dom.gotoInput.style.borderColor = '';
    surface.editor.goToLine(parsed.line, parsed.col);
    _thvCloseGoToBar(surface, true);
}

function _thvRunEditorTransform(surface, fn) {
    if (!surface || !surface.editor) return;
    fn(surface.editor);
    surface.editor.focus();
}

function _thvBuildTransformMenuEntries(surface, inst) {
    const ro = _thvIsEffectiveReadOnly(inst);
    return [
        { type: 'heading', label: t('txted_menu_case_heading') },
        { label: t('txted_menu_case_lower'), shortcut: 'Ctrl+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('lower')) },
        { label: t('txted_menu_case_upper'), shortcut: 'Ctrl+Shift+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('upper')) },
        { label: t('txted_menu_case_title'), shortcut: 'Alt+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('title')) },
        { label: t('txted_menu_case_sentence'), shortcut: 'Alt+Shift+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('sentence')) },
        { label: t('txted_menu_case_invert'), disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('invert')) },
        { type: 'separator' },
        { type: 'heading', label: t('txted_menu_lines_heading') },
        { label: t('txted_menu_toggle_comment'), shortcut: 'Ctrl+Q', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.toggleLineComment(';')) },
        { label: t('txted_menu_dup_line'), shortcut: 'Ctrl+Shift+D', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.duplicateSelectionOrLines()) },
        { label: t('txted_menu_move_up'), shortcut: 'Ctrl+Shift+↑', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.moveSelectedLines(-1)) },
        { label: t('txted_menu_move_down'), shortcut: 'Ctrl+Shift+↓', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.moveSelectedLines(1)) },
        { label: t('txted_menu_delete_lines'), shortcut: 'Ctrl+Shift+K', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.deleteSelectedLines()) },
        { type: 'separator' },
        { label: t('txted_menu_sort_asc'), disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.sortLines('asc')) },
        { label: t('txted_menu_sort_desc'), disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.sortLines('desc')) },
        { label: t('txted_menu_dedupe'), disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.dedupeLines()) },
        { label: t('txted_menu_trim_ws'), disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.trimTrailingWhitespace()) }
    ];
}

function _thvDispatchSyntheticClipboard(surface, type, textData = '') {
    if (!surface || !surface.dom || !surface.dom.editorHost) return false;
    const sink = surface.dom.editorHost.querySelector('.ced-input-sink');
    if (!sink) return false;
    sink.focus();
    try {
        const dt = typeof DataTransfer === 'function' ? new DataTransfer() : null;
        if (dt && type === 'paste') {
            dt.setData('text/plain', textData);
        }
        const ev = new ClipboardEvent(type, {
            bubbles: true,
            cancelable: true,
            clipboardData: dt
        });
        sink.dispatchEvent(ev);
        return true;
    } catch (_) {
        try {
            if (type === 'cut') {
                return Boolean(document.execCommand('cut'));
            }
            if (type === 'copy') {
                return Boolean(document.execCommand('copy'));
            }
        } catch (_err) {}
        return false;
    }
}

async function _thvContextCopy(surface) {
    if (!surface || !surface.editor) return;
    const sel = surface.editor.getSelectedText();
    if (sel) {
        await _thvCopyToClipboard(sel);
    }
    surface.editor.focus();
}

async function _thvContextCut(surface, inst) {
    if (!surface || !surface.editor || _thvIsEffectiveReadOnly(inst)) return;
    const sel = surface.editor.getSelectedText();
    if (!sel) {
        surface.editor.focus();
        return;
    }
    await _thvCopyToClipboard(sel);
    const dispatched = _thvDispatchSyntheticClipboard(surface, 'cut');
    if (!dispatched) {
        const sink = surface.dom.editorHost && surface.dom.editorHost.querySelector('.ced-input-sink');
        if (sink) {
            sink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
        }
    }
    surface.editor.focus();
}

async function _thvContextPaste(surface, inst) {
    if (!surface || !surface.editor || _thvIsEffectiveReadOnly(inst)) return;
    const clip = await _thvReadClipboardText();
    if (clip !== null) {
        _thvDispatchSyntheticClipboard(surface, 'paste', clip);
    } else {
        const sink = surface.dom.editorHost && surface.dom.editorHost.querySelector('.ced-input-sink');
        if (sink) {
            sink.focus();
            try {
                document.execCommand('paste');
            } catch (_) {}
        }
    }
    surface.editor.focus();
}

function _thvShowEditorContextMenu(surface, inst, clientX, clientY) {
    if (!surface || !surface.editor) return;
    const ro = _thvIsEffectiveReadOnly(inst);
    const info = surface.editor.getCursorInfo ? surface.editor.getCursorInfo() : surface.cursorInfo;
    const hasSel = Boolean(info && info.hasSelection);

    if (surface.mode === 'modal') {
        const entries = [
            { label: t('txted_ctx_cut'), shortcut: 'Ctrl+X', disabled: ro || !hasSel, onClick: () => _thvContextCut(surface, inst) },
            { label: t('txted_ctx_copy'), shortcut: 'Ctrl+C', disabled: !hasSel, onClick: () => _thvContextCopy(surface) },
            { label: t('txted_ctx_paste'), shortcut: 'Ctrl+V', disabled: ro, onClick: () => _thvContextPaste(surface, inst) },
            { label: t('txted_ctx_select_all'), shortcut: 'Ctrl+A', onClick: () => _thvRunEditorTransform(surface, (ed) => ed.selectAll()) },
            { type: 'separator' },
            { type: 'heading', label: t('txted_menu_case_sub') },
            { label: t('txted_menu_case_lower'), shortcut: 'Ctrl+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('lower')) },
            { label: t('txted_menu_case_upper'), shortcut: 'Ctrl+Shift+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('upper')) },
            { label: t('txted_menu_case_title'), shortcut: 'Alt+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('title')) },
            { label: t('txted_menu_case_sentence'), shortcut: 'Alt+Shift+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('sentence')) },
            { label: t('txted_menu_case_invert'), disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('invert')) },
            { type: 'separator' },
            { label: t('txted_menu_toggle_comment'), shortcut: 'Ctrl+Q', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.toggleLineComment(';')) },
            { label: t('txted_menu_dup_line'), shortcut: 'Ctrl+Shift+D', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.duplicateSelectionOrLines()) },
            { type: 'separator' },
            { label: t('txted_menu_goto'), shortcut: 'Ctrl+G', onClick: () => _thvOpenGoToBar(surface) }
        ];
        _thvOpenPopoverMenu({
            ownerInst: inst,
            hostEl: surface.dom.shell,
            x: clientX,
            y: clientY,
            entries,
            refocusEl: surface.dom.editorHost.querySelector('.ced-input-sink')
        });
        return;
    }

    const items = [
        { label: t('txted_ctx_cut'), icon: 'cut', shortcut: 'Ctrl+X', disabled: ro || !hasSel, onClick: () => _thvContextCut(surface, inst) },
        { label: t('txted_ctx_copy'), icon: 'copy', shortcut: 'Ctrl+C', disabled: !hasSel, onClick: () => _thvContextCopy(surface) },
        { label: t('txted_ctx_paste'), icon: 'paste', shortcut: 'Ctrl+V', disabled: ro, onClick: () => _thvContextPaste(surface, inst) },
        { label: t('txted_ctx_select_all'), shortcut: 'Ctrl+A', onClick: () => _thvRunEditorTransform(surface, (ed) => ed.selectAll()) },
        { type: 'separator' },
        {
            label: t('txted_menu_case_sub'),
            icon: 'edit',
            disabled: ro,
            children: [
                { label: t('txted_menu_case_lower'), shortcut: 'Ctrl+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('lower')) },
                { label: t('txted_menu_case_upper'), shortcut: 'Ctrl+Shift+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('upper')) },
                { label: t('txted_menu_case_title'), shortcut: 'Alt+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('title')) },
                { label: t('txted_menu_case_sentence'), shortcut: 'Alt+Shift+U', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('sentence')) },
                { label: t('txted_menu_case_invert'), disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.transformCase('invert')) }
            ]
        },
        { label: t('txted_menu_toggle_comment'), shortcut: 'Ctrl+Q', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.toggleLineComment(';')) },
        { label: t('txted_menu_dup_line'), icon: 'duplicate', shortcut: 'Ctrl+Shift+D', disabled: ro, onClick: () => _thvRunEditorTransform(surface, (ed) => ed.duplicateSelectionOrLines()) },
        { type: 'separator' },
        { label: t('txted_menu_goto'), icon: 'locate', shortcut: 'Ctrl+G', onClick: () => _thvOpenGoToBar(surface) }
    ];
    showContextMenu(clientX, clientY, items);
}

/* ==========================================================================
   EDITOR SURFACE MOUNT & EXPANDED MODAL SYNC
   ========================================================================== */

function _thvMountEditorSurface(inst, container, mode, initialDraft = null) {
    const isModal = mode === 'modal';
    container.innerHTML = _thvBuildSurfaceHtml(inst, isModal);
    const dom = _thvQuerySurfaceDom(container);

    const surface = {
        mode,
        container,
        dom,
        editor: null,
        findTimer: null,
        filterTimer: null,
        filterScrollRaf: null,
        filterData: { matches: [], totalLines: 0, error: null, highlightRe: null, rowHeight: _THV_FILTER_BASE_ROW_H, gutterPx: 46 },
        sections: [],
        lineCount: 1,
        cursorInfo: {
            line: 1,
            col: 1,
            cursorCount: 1,
            isColumnSelection: false,
            columnRows: 0,
            columnCols: 0,
            selectedChars: 0,
            selectedLines: 0,
            hasSelection: false
        },
        searchResult: { total: 0, activeIndex: -1, error: null }
    };

    const editor = createCodeEditor(dom.editorHost, {
        text: initialDraft ? '' : String(inst.initialText != null ? inst.initialText : ''),
        readOnly: _thvIsEffectiveReadOnly(inst),
        wordWrap: Boolean(inst.wordWrap),
        useIniSyntax: _thvResolveUseIni(inst),
        zoomPct: Number(initialDraft && initialDraft.zoomPct) || Number(inst.zoomPct) || 100,
        mode,
        onZoomChange(nextPct) {
            if (inst.disposed) return;
            inst.zoomPct = nextPct;
            const all = _thvAllSurfaces(inst);
            for (let i = 0; i < all.length; i++) {
                const s = all[i];
                if (s.editor && s.editor.getZoom() !== nextPct) {
                    s.editor.setZoom(nextPct);
                }
                if (s.dom && s.dom.zoomBtn) {
                    s.dom.zoomBtn.textContent = `${nextPct}%`;
                    s.dom.zoomBtn.classList.toggle('is-zoomed', nextPct !== 100);
                }
                if (_thvIsFilterViewActive(inst)) {
                    _thvRenderFilterViewport(s, inst);
                }
            }
        },
        onChange(info) {
            if (inst.disposed || !surface.editor) return;
            surface.lineCount = surface.editor.getLineCount();
            inst.editorDirty = Boolean(surface.editor.isDirty());
            _thvSyncDirty(inst);
            const reason = info && info.reason ? String(info.reason) : '';
            if (reason !== 'replace' && reason !== 'replaceAll' && inst.searchState.inSelection) {
                inst.searchState.inSelection = false;
                _thvRefreshSearchUi(surface, inst);
            }
            if (inst.searchState.open && inst.searchState.query && reason !== 'replace' && reason !== 'replaceAll') {
                _thvScheduleSearch(surface, inst);
            }
        },
        onCursorChange(info) {
            if (inst.disposed) return;
            surface.cursorInfo = info || surface.cursorInfo;
            _thvRefreshSurfaceCursor(surface, inst);
        },
        onDirtyChange(dirty) {
            if (inst.disposed) return;
            inst.editorDirty = Boolean(dirty);
            _thvSyncDirty(inst);
        },
        onRequestSave() {
            if (inst.disposed) return;
            _thvRequestSave(inst);
        },
        onRequestFind(openReplace) {
            if (inst.disposed) return;
            _thvOpenFindBar(surface, inst, Boolean(openReplace));
        },
        onRequestGoToLine() {
            if (inst.disposed) return;
            _thvOpenGoToBar(surface);
        },
        onSectionsChange(sections) {
            if (inst.disposed) return;
            surface.sections = Array.isArray(sections) ? sections : [];
            _thvSyncSectionSelect(surface, inst);
        }
    });

    surface.editor = editor;

    if (initialDraft) {
        try {
            editor.importDraftState(initialDraft);
            editor.setReadOnly(_thvIsEffectiveReadOnly(inst));
            editor.setWordWrap(Boolean(inst.wordWrap));
            editor.setUseIniSyntax(_thvResolveUseIni(inst));
        } catch (_) {
            editor.setText(String(inst.initialText != null ? inst.initialText : ''), { resetHistory: true, markClean: !inst.editorDirty });
        }
    }

    surface.sections = editor.getSections ? editor.getSections() : [];
    surface.lineCount = editor.getLineCount ? editor.getLineCount() : 1;
    surface.cursorInfo = editor.getCursorInfo ? editor.getCursorInfo() : surface.cursorInfo;
    inst.editorDirty = Boolean(editor.isDirty ? editor.isDirty() : inst.editorDirty);

    // Sync initial search & filter UI values if rebinding or opening expanded modal
    if (dom.findInput) dom.findInput.value = inst.searchState.query || '';
    if (dom.replaceInput) dom.replaceInput.value = inst.searchState.replaceText || '';
    if (dom.filterInput && inst.filterState) dom.filterInput.value = inst.filterState.query || '';

    // Toolbar event bindings
    if (dom.loadFullBtn) {
        dom.loadFullBtn.addEventListener('click', () => _thvLoadFullFile(inst));
    }
    if (dom.saveBtn) {
        dom.saveBtn.addEventListener('click', () => _thvRequestSave(inst));
    }
    if (dom.saveAsBtn) {
        dom.saveAsBtn.addEventListener('click', () => _thvSaveDocumentAs(inst));
    }
    if (dom.undoBtn) {
        dom.undoBtn.addEventListener('click', () => {
            if (_thvIsEffectiveReadOnly(inst) || !surface.editor) return;
            surface.editor.undo();
            if (inst.diffOpen && dom.diffView) {
                dom.diffView.focus({ preventScroll: true });
            } else {
                surface.editor.focus();
            }
            _thvRefreshSurfaceChrome(surface, inst);
        });
    }
    if (dom.redoBtn) {
        dom.redoBtn.addEventListener('click', () => {
            if (_thvIsEffectiveReadOnly(inst) || !surface.editor) return;
            surface.editor.redo();
            if (inst.diffOpen && dom.diffView) {
                dom.diffView.focus({ preventScroll: true });
            } else {
                surface.editor.focus();
            }
            _thvRefreshSurfaceChrome(surface, inst);
        });
    }
    if (dom.findToggleBtn) {
        dom.findToggleBtn.addEventListener('click', () => {
            if (inst.searchState.open) {
                _thvCloseFindBar(surface, inst, true);
            } else {
                _thvOpenFindBar(surface, inst, false);
            }
        });
    }
    if (dom.sectionsSel) {
        dom.sectionsSel.addEventListener('change', () => {
            const raw = dom.sectionsSel.value;
            if (!raw || !surface.editor) return;
            const lineIdx = Number.parseInt(raw, 10);
            if (Number.isFinite(lineIdx) && lineIdx >= 0) {
                surface.editor.goToLine(lineIdx + 1, 1);
                surface.editor.focus();
            }
        });
    }
    if (dom.gotoToggleBtn) {
        dom.gotoToggleBtn.addEventListener('click', () => {
            if (inst.diffOpen) {
                _thvSetTextDiffOpen(surface, inst, false, { focusTarget: false });
            }
            if (dom.gotoBar && !dom.gotoBar.hidden) {
                _thvCloseGoToBar(surface, true);
            } else {
                _thvOpenGoToBar(surface);
            }
        });
    }
    if (dom.transformBtn) {
        dom.transformBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideAllPopups();
            _thvOpenPopoverMenu({
                ownerInst: inst,
                hostEl: dom.shell,
                triggerEl: dom.transformBtn,
                entries: _thvBuildTransformMenuEntries(surface, inst),
                refocusEl: dom.transformBtn
            });
        });
    }
    if (dom.syntaxSel) {
        dom.syntaxSel.addEventListener('change', () => {
            const next = _THV_SYNTAX_MODES.includes(dom.syntaxSel.value) ? dom.syntaxSel.value : 'auto';
            inst.syntaxMode = next;
            _thvWritePref('textSyntaxMode', next);
            const useIni = _thvResolveUseIni(inst);
            const all = _thvAllSurfaces(inst);
            for (let i = 0; i < all.length; i++) {
                if (all[i].editor) {
                    all[i].editor.setUseIniSyntax(useIni);
                    all[i].sections = all[i].editor.getSections();
                }
            }
            _thvRefreshAllSurfaceChrome(inst);
            if (surface.editor) surface.editor.focus();
        });
    }
    if (dom.zoomBtn) {
        const initZoom = editor.getZoom();
        inst.zoomPct = initZoom;
        dom.zoomBtn.textContent = `${initZoom}%`;
        dom.zoomBtn.classList.toggle('is-zoomed', initZoom !== 100);
        dom.zoomBtn.addEventListener('click', () => {
            if (surface.editor) {
                surface.editor.resetZoom();
                surface.editor.focus();
            }
        });
    }
    if (dom.wrapBtn) {
        dom.wrapBtn.addEventListener('click', () => {
            inst.wordWrap = !inst.wordWrap;
            _thvWritePref('textWordWrap', inst.wordWrap);
            const all = _thvAllSurfaces(inst);
            for (let i = 0; i < all.length; i++) {
                if (all[i].editor) all[i].editor.setWordWrap(inst.wordWrap);
            }
            _thvRefreshAllSurfaceChrome(inst);
            if (surface.editor) surface.editor.focus();
        });
    }
    if (dom.roToggleBtn) {
        dom.roToggleBtn.addEventListener('click', () => {
            if (_thvIsForcedReadOnly(inst)) return;
            inst.monitorAutoLocked = false;
            if (inst.isLikelyBinary && inst.binaryLocked) {
                inst.binaryLocked = false;
                inst.userReadOnly = false;
                showNotification(t('txted_binary_unlocked_warn'), 'warning', 4200);
            } else {
                inst.userReadOnly = !inst.userReadOnly;
                if (!inst.monitorActive) {
                    _thvWritePref('textReadOnly', inst.userReadOnly);
                }
            }
            const effRo = _thvIsEffectiveReadOnly(inst);
            const all = _thvAllSurfaces(inst);
            for (let i = 0; i < all.length; i++) {
                if (all[i].editor) all[i].editor.setReadOnly(effRo);
            }
            _thvRefreshAllSurfaceChrome(inst);
            if (surface.editor) surface.editor.focus();
        });
    }
    if (dom.monitorBtn) {
        dom.monitorBtn.addEventListener('click', () => {
            _thvSetMonitorMode(inst, !inst.monitorActive);
        });
    }
    if (dom.filterToggleBtn) {
        dom.filterToggleBtn.addEventListener('click', () => {
            if (inst.filterState && inst.filterState.open) {
                _thvCloseFilterBar(surface, inst, { focusEditor: true });
            } else {
                _thvOpenFilterBar(surface, inst);
            }
        });
    }
    if (dom.filterInput) {
        dom.filterInput.addEventListener('input', () => {
            inst.filterState.query = dom.filterInput.value;
            _thvScheduleFilter(surface, inst);
        });
        dom.filterInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                _thvCloseFilterBar(surface, inst, { focusEditor: true });
            }
        });
    }
    if (dom.filterCaseBtn) {
        dom.filterCaseBtn.addEventListener('click', () => {
            inst.filterState.caseSensitive = !inst.filterState.caseSensitive;
            _thvRecomputeFilterAllSurfaces(inst);
        });
    }
    if (dom.filterRegexBtn) {
        dom.filterRegexBtn.addEventListener('click', () => {
            inst.filterState.regex = !inst.filterState.regex;
            _thvRecomputeFilterAllSurfaces(inst);
        });
    }
    if (dom.filterInvertBtn) {
        dom.filterInvertBtn.addEventListener('click', () => {
            inst.filterState.invert = !inst.filterState.invert;
            _thvRecomputeFilterAllSurfaces(inst);
        });
    }
    if (dom.filterCopyBtn) {
        dom.filterCopyBtn.addEventListener('click', async () => {
            const matches = surface.filterData && Array.isArray(surface.filterData.matches) ? surface.filterData.matches : [];
            if (matches.length === 0) return;
            const text = matches.map((m) => m.text).join('\n');
            if (await _thvCopyToClipboard(text)) {
                showNotification(t('txted_filter_copied_toast', { count: _thvFormatCount(matches.length) }), 'success', 2400);
            }
        });
    }
    if (dom.filterClearBtn) {
        dom.filterClearBtn.addEventListener('click', () => {
            inst.filterState.query = '';
            if (dom.filterInput) {
                dom.filterInput.value = '';
                dom.filterInput.focus();
            }
            _thvRecomputeFilterAllSurfaces(inst);
        });
    }
    if (dom.filterCloseBtn) {
        dom.filterCloseBtn.addEventListener('click', () => {
            _thvCloseFilterBar(surface, inst, { focusEditor: true });
        });
    }
    if (dom.filterShowFullBtn) {
        dom.filterShowFullBtn.addEventListener('click', () => {
            _thvCloseFilterBar(surface, inst, { focusEditor: true });
        });
    }
    if (dom.filterBody) {
        dom.filterBody.addEventListener('scroll', () => {
            if (surface.filterScrollRaf !== null) return;
            surface.filterScrollRaf = requestAnimationFrame(() => {
                surface.filterScrollRaf = null;
                if (!inst.disposed && _thvIsFilterViewActive(inst)) {
                    _thvRenderFilterViewport(surface, inst);
                }
            });
        });
        dom.filterBody.addEventListener('dblclick', (e) => {
            const rowEl = e.target && e.target.closest ? e.target.closest('[data-filter-line]') : null;
            if (!rowEl) return;
            const ln = Math.max(1, Number.parseInt(rowEl.getAttribute('data-filter-line'), 10) || 1);
            _thvJumpFromFilterToLine(surface, inst, ln);
        });
        dom.filterBody.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const rowEl = e.target && e.target.closest ? e.target.closest('[data-filter-line]') : null;
            _thvShowFilterContextMenu(surface, inst, e.clientX, e.clientY, rowEl);
        });
    }
    if (dom.filterView) {
        dom.filterView.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                _thvCloseFilterBar(surface, inst, { focusEditor: true });
            }
        });
    }
    if (dom.copyBtn) {
        dom.copyBtn.addEventListener('click', async () => {
            if (!surface.editor) return;
            if (await _thvCopyToClipboard(surface.editor.getText())) {
                showNotification(t('txt_copied_toast'), 'success', 2200);
            }
        });
    }

    // Inline unsaved diff view bindings
    if (dom.diffBtn) {
        dom.diffBtn.addEventListener('click', () => {
            if (inst.diffOpen) {
                _thvSetTextDiffOpen(surface, inst, false, { focusTarget: true });
                return;
            }
            if (!inst.dirty) return;
            _thvSetTextDiffOpen(surface, inst, true, { focusTarget: true });
        });
    }
    if (dom.diffBackBtn) {
        dom.diffBackBtn.addEventListener('click', () => {
            _thvSetTextDiffOpen(surface, inst, false, { focusTarget: true });
        });
    }
    if (dom.diffScopeBtns) {
        dom.diffScopeBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                const wantFull = btn.getAttribute('data-thv-diff-scope') === 'full';
                if (inst.diffFullFile === wantFull) return;
                inst.diffFullFile = wantFull;
                inst.diffActiveHunk = 0;
                _thvRenderTextDiffSurface(surface, inst);
            });
        });
    }
    if (dom.diffPrevBtn) {
        dom.diffPrevBtn.addEventListener('click', () => {
            _thvJumpTextDiffHunk(surface, inst, inst.diffActiveHunk - 1);
        });
    }
    if (dom.diffNextBtn) {
        dom.diffNextBtn.addEventListener('click', () => {
            _thvJumpTextDiffHunk(surface, inst, inst.diffActiveHunk + 1);
        });
    }
    if (dom.diffBody) {
        dom.diffBody.addEventListener('dblclick', (e) => {
            const rowEl = e.target && e.target.closest ? e.target.closest('[data-diff-line]') : null;
            if (!rowEl) return;
            const ln = Math.max(1, Number.parseInt(rowEl.getAttribute('data-diff-line'), 10) || 1);
            _thvSetTextDiffOpen(surface, inst, false, { focusTarget: true });
            requestAnimationFrame(() => {
                if (!inst.disposed && surface.editor && typeof surface.editor.goToLine === 'function') {
                    surface.editor.goToLine(ln, 1);
                    surface.editor.focus();
                }
            });
        });
    }
    if (dom.diffView) {
        dom.diffView.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                _thvSetTextDiffOpen(surface, inst, false, { focusTarget: true });
            } else if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                const low = String(e.key || '').toLowerCase();
                if (low === 's' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    _thvRequestSave(inst);
                } else if (low === 'z' && !e.shiftKey) {
                    if (_thvIsEffectiveReadOnly(inst) || !surface.editor) return;
                    e.preventDefault();
                    e.stopPropagation();
                    surface.editor.undo();
                    _thvRefreshSurfaceChrome(surface, inst);
                } else if (low === 'y' || (low === 'z' && e.shiftKey)) {
                    if (_thvIsEffectiveReadOnly(inst) || !surface.editor) return;
                    e.preventDefault();
                    e.stopPropagation();
                    surface.editor.redo();
                    _thvRefreshSurfaceChrome(surface, inst);
                }
            } else if (e.key === 'F3') {
                e.preventDefault();
                _thvJumpTextDiffHunk(surface, inst, inst.diffActiveHunk + (e.shiftKey ? -1 : 1));
            }
        });
    }

    // Find & Replace bindings
    if (dom.replaceToggleBtn) {
        dom.replaceToggleBtn.addEventListener('click', () => {
            inst.searchState.replaceOpen = !inst.searchState.replaceOpen;
            _thvRefreshSearchUi(surface, inst);
            if (inst.searchState.replaceOpen && dom.replaceInput) {
                dom.replaceInput.focus();
            }
        });
    }
    if (dom.findInput) {
        dom.findInput.addEventListener('input', () => {
            inst.searchState.query = dom.findInput.value;
            _thvScheduleSearch(surface, inst);
        });
        dom.findInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                if (surface.findTimer !== null) {
                    clearTimeout(surface.findTimer);
                    surface.findTimer = null;
                    _thvApplySearchOnSurface(surface, inst, true);
                    return;
                }
                if (surface.editor && surface.searchResult && !surface.searchResult.error && surface.searchResult.total > 0) {
                    const step = e.shiftKey ? surface.editor.findPrev() : surface.editor.findNext();
                    if (step) surface.searchResult = { ...surface.searchResult, ...step };
                    _thvRefreshSearchUi(surface, inst);
                }
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                _thvCloseFindBar(surface, inst, true);
            }
        });
    }

    const bindFlag = (btn, prop) => {
        if (!btn) return;
        btn.addEventListener('click', () => {
            inst.searchState[prop] = !inst.searchState[prop];
            _thvApplySearchOnSurface(surface, inst, false);
            if (dom.findInput) dom.findInput.focus();
        });
    };
    bindFlag(dom.flagCaseBtn, 'caseSensitive');
    bindFlag(dom.flagWordBtn, 'wholeWord');
    bindFlag(dom.flagRegexBtn, 'regex');
    bindFlag(dom.flagSelBtn, 'inSelection');

    if (dom.findPrevBtn) {
        dom.findPrevBtn.addEventListener('click', () => {
            if (!surface.editor) return;
            const step = surface.editor.findPrev();
            if (step) surface.searchResult = { ...surface.searchResult, ...step };
            _thvRefreshSearchUi(surface, inst);
        });
    }
    if (dom.findNextBtn) {
        dom.findNextBtn.addEventListener('click', () => {
            if (!surface.editor) return;
            const step = surface.editor.findNext();
            if (step) surface.searchResult = { ...surface.searchResult, ...step };
            _thvRefreshSearchUi(surface, inst);
        });
    }
    if (dom.findCloseBtn) {
        dom.findCloseBtn.addEventListener('click', () => _thvCloseFindBar(surface, inst, true));
    }

    if (dom.replaceInput) {
        dom.replaceInput.addEventListener('input', () => {
            inst.searchState.replaceText = dom.replaceInput.value;
        });
        dom.replaceInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                if (!_thvIsEffectiveReadOnly(inst) && dom.replaceOneBtn && !dom.replaceOneBtn.disabled) {
                    dom.replaceOneBtn.click();
                }
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                _thvCloseFindBar(surface, inst, true);
            }
        });
    }
    if (dom.replaceOneBtn) {
        dom.replaceOneBtn.addEventListener('click', () => {
            if (!surface.editor || _thvIsEffectiveReadOnly(inst)) return;
            const r = surface.editor.replaceCurrent(inst.searchState.replaceText || '');
            if (r) {
                surface.searchResult = {
                    total: Number(r.total || 0),
                    activeIndex: r.activeIndex != null ? r.activeIndex : -1,
                    error: null
                };
            }
            _thvRefreshSearchUi(surface, inst);
            _thvRefreshSurfaceChrome(surface, inst);
        });
    }
    if (dom.replaceAllBtn) {
        dom.replaceAllBtn.addEventListener('click', () => {
            if (!surface.editor || _thvIsEffectiveReadOnly(inst)) return;
            const r = surface.editor.replaceAll(inst.searchState.replaceText || '');
            const replaced = Number(r && r.replaced || 0);
            if (inst.searchState.inSelection) {
                inst.searchState.inSelection = false;
            }
            if (r) {
                surface.searchResult = {
                    total: Number(r.total || 0),
                    activeIndex: r.activeIndex != null ? r.activeIndex : -1,
                    error: null
                };
            }
            if (replaced > 0) {
                showNotification(
                    t('txted_replaced_all_toast', { count: _thvFormatCount(replaced) }),
                    'info',
                    2400
                );
            }
            _thvRefreshSearchUi(surface, inst);
            _thvRefreshSurfaceChrome(surface, inst);
        });
    }

    // Inline Go to Line bindings (also triggered by clicking the Ln/Col status button)
    if (dom.posEl) {
        dom.posEl.addEventListener('click', () => _thvOpenGoToBar(surface));
    }
    if (dom.gotoInput) {
        dom.gotoInput.addEventListener('input', () => {
            dom.gotoInput.style.borderColor = '';
        });
        dom.gotoInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                _thvSubmitGoToBar(surface);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                _thvCloseGoToBar(surface, true);
            }
        });
    }
    if (dom.gotoGoBtn) {
        dom.gotoGoBtn.addEventListener('click', () => _thvSubmitGoToBar(surface));
    }
    if (dom.gotoCloseBtn) {
        dom.gotoCloseBtn.addEventListener('click', () => _thvCloseGoToBar(surface, true));
    }

    // Status bar EOL toggle (CRLF <-> LF) & Encoding select (Windows-1252 ANSI / UTF-8)
    if (dom.eolBtn) {
        dom.eolBtn.addEventListener('click', () => {
            if (_thvIsEffectiveReadOnly(inst)) return;
            inst.lineEnding = inst.lineEnding === _THV_LINE_ENDINGS[0]
                ? _THV_LINE_ENDINGS[1]
                : _THV_LINE_ENDINGS[0];
            _thvSyncDirty(inst);
        });
    }
    if (dom.encSel) {
        dom.encSel.addEventListener('change', () => {
            if (_thvIsEffectiveReadOnly(inst)) {
                dom.encSel.value = inst.encoding;
                return;
            }
            inst.encoding = _thvNormalizeEncoding(dom.encSel.value);
            _thvSyncDirty(inst);
        });
    }

    // Right-click context menu on code editor surface
    if (dom.editorHost) {
        dom.editorHost.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            _thvShowEditorContextMenu(surface, inst, e.clientX, e.clientY);
        });
    }

    // Shell-scoped keyboard shortcuts (handles Ctrl+S/F/H/G and live F3 match stepping across PiP & Modal)
    if (dom.shell) {
        dom.shell.addEventListener('keydown', (e) => {
            const ctrl = e.ctrlKey || e.metaKey;
            if (e.key === 'F3' && !ctrl && !e.altKey && inst.searchState.open && inst.searchState.query) {
                if (surface.editor && surface.searchResult && !surface.searchResult.error && surface.searchResult.total > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    const step = e.shiftKey ? surface.editor.findPrev() : surface.editor.findNext();
                    if (step) surface.searchResult = { ...surface.searchResult, ...step };
                    _thvRefreshSearchUi(surface, inst);
                }
                return;
            }
            if (!ctrl || e.altKey || e.shiftKey) return;
            const k = String(e.key || '').toLowerCase();
            if (k === 's') {
                e.preventDefault();
                e.stopPropagation();
                _thvRequestSave(inst);
            } else if (k === 'f') {
                e.preventDefault();
                e.stopPropagation();
                _thvOpenFindBar(surface, inst, false);
            } else if (k === 'h') {
                e.preventDefault();
                e.stopPropagation();
                _thvOpenFindBar(surface, inst, true);
            } else if (k === 'g') {
                e.preventDefault();
                e.stopPropagation();
                _thvOpenGoToBar(surface);
            }
        }, true);
    }

    _thvRefreshSurfaceChrome(surface, inst);
    if (inst.searchState.open && inst.searchState.query) {
        _thvApplySearchOnSurface(surface, inst, false);
    }
    if (inst.filterState && inst.filterState.query) {
        _thvRecomputeFilterSurface(surface, inst);
    }
    refreshTooltips(container);
    return surface;
}

/* ==========================================================================
   TEXT / INI VIEWER ENTRY POINT
   ========================================================================== */

function _thvRenderTextViewer(pane, entry, mountEl, opts = {}) {
    const isPip = Boolean(opts && opts.mode === 'pip');
    if (!pane || !entry || !mountEl) {
        if (!isPip) cleanupTextHexInspector();
        return () => {};
    }
    const target = _thvBuildTarget(pane, entry);
    if (!target) return () => {};

    const looseKey = _thvTargetKeyLoose(pane.location, entry.name);

    // Rebind live instance during docked in-place self-save to preserve Undo stack, cursor & modal
    if (!isPip && _thvPendingRebind.has(looseKey)) {
        const existing = _thvPendingRebind.get(looseKey);
        _thvPendingRebind.delete(looseKey);
        if (existing && existing.kind === 'text' && existing.loaded) {
            if (_thvDockedMountEl && _thvDockedMountEl !== mountEl) {
                _thvInstances.delete(_thvDockedMountEl);
            }
            existing.pane = pane;
            existing.entry = entry;
            existing.destLocation = cloneLocation(pane.location);
            existing.isBag = isBagLocation(pane.location);
            existing.fileName = String(entry.name || existing.fileName);
            existing.target = target;
            existing.mountEl = mountEl;
            existing.disposed = false;
            existing.rebindInProgress = false;
            if (opts && typeof opts.onDirtyChange === 'function') {
                existing.onDirtyChange = opts.onDirtyChange;
            }
            if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
                try {
                    opts.onRegisterDirtyCheck(() => Boolean(existing && !existing.disposed && existing.loaded && existing.dirty));
                } catch (_) {}
            }
            _thvInstances.set(mountEl, existing);
            _thvDockedMountEl = mountEl;
            const draft = existing._rebindDraft
                || (existing.modalSurface && existing.modalSurface.editor ? existing.modalSurface.editor.exportDraftState() : null);
            existing._rebindDraft = null;
            existing.inlineSurface = _thvMountEditorSurface(existing, mountEl, 'docked', draft);
            return () => cleanupTextHexInspector(mountEl);
        }
    }

    const inst = _thvBeginMount(mountEl, isPip, 'text');
    inst.pane = pane;
    inst.entry = entry;
    inst.mountEl = mountEl;
    inst.destLocation = cloneLocation(pane.location);
    inst.isBag = isBagLocation(pane.location);
    inst.fileName = String(entry.name || '');
    inst.target = target;
    inst.detectedEncoding = 'UTF-8';
    inst.encoding = 'UTF-8';
    inst.originalEncoding = 'UTF-8';
    inst.lineEnding = 'CRLF';
    inst.originalLineEnding = 'CRLF';
    inst.totalSize = Number(entry.size || 0);
    inst.previewBytes = 0;
    inst.truncated = false;
    inst.overMaxBytes = false;
    inst.isLikelyBinary = false;
    inst.binaryLocked = false;
    inst.loadingFull = false;
    inst.autoIsIni = false;
    inst.initialText = '';
    inst.syntaxMode = _thvReadSyntaxPref();
    inst.wordWrap = _thvReadWrapPref();
    inst.userReadOnly = _thvReadReadOnlyPref();
    inst.modalTitleEl = null;
    inst.modalCloseFn = null;
    inst.pipKeyHost = null;
    inst.pipKeyHandler = null;
    inst._rebindDraft = null;
    inst.searchState = {
        open: false,
        replaceOpen: false,
        query: '',
        replaceText: '',
        caseSensitive: false,
        wholeWord: false,
        regex: false,
        inSelection: false
    };
    inst.filterState = {
        open: false,
        query: '',
        caseSensitive: false,
        regex: false,
        invert: false
    };
    inst.onDirtyChange = (opts && typeof opts.onDirtyChange === 'function') ? opts.onDirtyChange : null;

    if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
        try {
            opts.onRegisterDirtyCheck(() => Boolean(inst && !inst.disposed && inst.loaded && inst.dirty));
        } catch (_) {}
    }

    if (isPip) {
        const pipHost = (mountEl.closest && mountEl.closest('.pip-window, .pip-host-body'))
            || (document.body && document.body.classList.contains('ame-pip-host') ? document : null);
        if (pipHost) {
            const onPipKeyDown = (e) => {
                if (e.defaultPrevented || inst.disposed || !inst.loaded || _thvIsMountHidden(mountEl)) return;
                const ctrl = e.ctrlKey || e.metaKey;
                if (ctrl && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 's') {
                    e.preventDefault();
                    e.stopPropagation();
                    _thvRequestSave(inst);
                }
            };
            pipHost.addEventListener('keydown', onPipKeyDown);
            inst.pipKeyHost = pipHost;
            inst.pipKeyHandler = onPipKeyDown;
        }
    }

    const seq = inst.seq;
    const isStale = () => _thvIsStale(mountEl, inst, seq);

    mountEl.innerHTML = `<div class="search-history-empty">${escapeHtml(t('txt_loading'))}</div>`;

    (async () => {
        let res;
        try {
            res = await api.readTextPreview({
                target,
                maxBytes: _THV_INITIAL_PREVIEW_BYTES
            });
        } catch (err) {
            if (isStale()) return;
            const detail = err && err.message ? err.message : t('txt_load_error');
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(detail)}</div>`;
            return;
        }
        if (isStale()) return;

        const rawText = String(res && res.text != null ? res.text : '');
        inst.detectedEncoding = _thvNormalizeDetectedEncoding(res && res.encoding);
        inst.encoding = _thvNormalizeEncoding(res && res.encoding);
        inst.originalEncoding = inst.encoding;
        inst.lineEnding = _thvNormalizeLineEnding(res && res.lineEnding);
        inst.originalLineEnding = inst.lineEnding;
        inst.totalSize = Number(res && res.totalSize != null ? res.totalSize : rawText.length);
        inst.previewBytes = Number(res && res.previewBytes != null ? res.previewBytes : inst.totalSize);
        inst.truncated = Boolean(res && res.truncated);
        inst.overMaxBytes = inst.totalSize > _THV_MAX_FULL_BYTES;
        inst.isLikelyBinary = Boolean(res && res.isLikelyBinary);
        inst.binaryLocked = inst.isLikelyBinary;
        inst.autoIsIni = Boolean(isIniLikeDocument(entry, rawText));
        inst.initialText = rawText;
        inst.editorDirty = false;
        inst.loaded = true;
        _thvSetDirty(inst, false);

        inst.inlineSurface = _thvMountEditorSurface(inst, mountEl, isPip ? 'pip' : 'docked', null);
    })();

    return () => cleanupTextHexInspector(mountEl);
}

/* ==========================================================================
   INTERACTIVE HEX EDITOR & STREAMING BYTE/STRING SEARCH (ON-DEMAND)
   ========================================================================== */

const _THV_HEX_DIGITS = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));
const _THV_HEX_ASCII = Array.from({ length: 256 }, (_, i) => (i >= 0x20 && i <= 0x7E ? String.fromCharCode(i) : '.'));

const _THV_CP1252_REVERSE = new Map([
    [0x20AC, 0x80], [0x201A, 0x82], [0x0192, 0x83], [0x201E, 0x84],
    [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02C6, 0x88],
    [0x2030, 0x89], [0x0160, 0x8A], [0x2039, 0x8B], [0x0152, 0x8C],
    [0x017D, 0x8E], [0x2018, 0x91], [0x2019, 0x92], [0x201C, 0x93],
    [0x201D, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
    [0x02DC, 0x98], [0x2122, 0x99], [0x0161, 0x9A], [0x203A, 0x9B],
    [0x0153, 0x9C], [0x017E, 0x9E], [0x0178, 0x9F]
]);

function _thvHexParseClipboardBytes(rawText, pane) {
    if (rawText === null || rawText === undefined) {
        if (_thvHexInternalClipboard && _thvHexInternalClipboard.bytes && _thvHexInternalClipboard.bytes.length > 0) {
            return { ok: true, bytes: _thvHexInternalClipboard.bytes };
        }
        return { ok: false, errorKey: 'hexed_paste_empty' };
    }
    const text = String(rawText);
    if (text.length === 0) {
        return { ok: false, errorKey: 'hexed_paste_empty' };
    }
    if (_thvHexInternalClipboard && _thvHexInternalClipboard.bytes && _thvHexInternalClipboard.bytes.length > 0) {
        if (pane === 'ascii' && text === _thvHexInternalClipboard.textAscii) {
            return { ok: true, bytes: _thvHexInternalClipboard.bytes };
        }
        if (pane === 'hex' && text.trim().toUpperCase() === _thvHexInternalClipboard.textHex) {
            return { ok: true, bytes: _thvHexInternalClipboard.bytes };
        }
    }
    if (pane === 'ascii') {
        if (text.length > _THV_HEX_MAX_COPY_BYTES) {
            return { ok: false, errorKey: 'hexed_paste_too_large' };
        }
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code <= 0xFF) {
                bytes[i] = code;
            } else if (_THV_CP1252_REVERSE.has(code)) {
                bytes[i] = _THV_CP1252_REVERSE.get(code);
            } else {
                return { ok: false, errorKey: 'hexed_paste_invalid_ascii' };
            }
        }
        return { ok: true, bytes };
    }
    const tokens = text.trim().split(/[\s,:\-]+/).filter(Boolean);
    if (tokens.length === 0) {
        return { ok: false, errorKey: 'hexed_paste_empty' };
    }
    let hexDigits = '';
    for (let i = 0; i < tokens.length; i++) {
        let tok = tokens[i];
        if (tok.startsWith('0x') || tok.startsWith('0X')) {
            tok = tok.slice(2);
        }
        if (!tok || !/^[0-9a-fA-F]+$/.test(tok)) {
            return { ok: false, errorKey: 'hexed_paste_invalid_hex' };
        }
        hexDigits += tok;
    }
    if (hexDigits.length === 0 || (hexDigits.length % 2) !== 0) {
        return { ok: false, errorKey: 'hexed_paste_invalid_hex' };
    }
    const byteLen = hexDigits.length / 2;
    if (byteLen > _THV_HEX_MAX_COPY_BYTES) {
        return { ok: false, errorKey: 'hexed_paste_too_large' };
    }
    const bytes = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i++) {
        bytes[i] = parseInt(hexDigits.slice(i * 2, i * 2 + 2), 16) & 0xFF;
    }
    return { ok: true, bytes };
}

function _thvParseOffsetInput(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^0x[0-9a-f]+$/i.test(s)) {
        const val = parseInt(s.slice(2), 16);
        return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
    if (/^[0-9]+$/.test(s)) {
        const val = parseInt(s, 10);
        return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
    if (/^[0-9a-f]+$/i.test(s)) {
        const val = parseInt(s, 16);
        return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
    return null;
}

function _thvHexFormatOffset(off, width = 8) {
    return Math.max(0, Math.floor(Number(off) || 0)).toString(16).toUpperCase().padStart(width, '0');
}

function _thvHexFormatFloat32(b0, b1, b2, b3) {
    const buf = new ArrayBuffer(4);
    const u8 = new Uint8Array(buf);
    u8[0] = b0 & 0xFF;
    u8[1] = b1 & 0xFF;
    u8[2] = b2 & 0xFF;
    u8[3] = b3 & 0xFF;
    const f = new DataView(buf).getFloat32(0, true);
    if (Number.isNaN(f)) return 'NaN';
    if (!Number.isFinite(f)) return f > 0 ? '+Inf' : '-Inf';
    if (f === 0) return Object.is(f, -0) ? '-0' : '0';
    const abs = Math.abs(f);
    if (abs >= 1e6 || abs < 1e-4) return f.toExponential(3);
    return String(Number(f.toPrecision(6)));
}

function _thvHexNibbleValue(key) {
    if (!key || key.length !== 1) return -1;
    const code = key.charCodeAt(0);
    if (code >= 0x30 && code <= 0x39) return code - 0x30;
    if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
    if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
    return -1;
}

function _thvHexPushHistory(stack, entry) {
    stack.push(entry);
    if (stack.length > _THV_HEX_MAX_UNDO) {
        stack.splice(0, stack.length - _THV_HEX_MAX_UNDO);
    }
}

function _thvHexBuildColumnHeaderHtml() {
    const cols = [];
    for (let c = 0; c < _THV_HEX_BYTES_PER_ROW; c++) {
        const gapCls = c === 8 ? ' hexed-gap' : '';
        cols.push(`<span class="hexed-cell${gapCls}">${_THV_HEX_DIGITS[c]}</span>`);
    }
    return `
        <div class="hexed-header-row" aria-hidden="true">
            <span class="hexed-off">${escapeHtml(t('hex_col_offset'))}</span>
            <span class="hexed-bytes">${cols.join('')}</span>
            <span class="hexed-ascii">${escapeHtml(t('hex_col_ascii'))}</span>
        </div>
    `;
}

async function _thvRenderHexViewer(pane, entry, mountEl, opts = {}) {
    const isPip = Boolean(opts && opts.mode === 'pip');
    if (!pane || !entry || !mountEl) {
        if (!isPip) cleanupTextHexInspector();
        return;
    }
    const inst = _thvBeginMount(mountEl, isPip, 'hex');
    const target = _thvBuildTarget(pane, entry);
    if (!target) return;

    const seq = inst.seq;
    const isStale = () => _thvIsStale(mountEl, inst, seq);
    const destLocation = cloneLocation(pane.location);
    const looseKey = _thvTargetKeyLoose(destLocation, entry.name);
    const savedView = (!isPip && _thvPendingHexRebind.has(looseKey))
        ? _thvPendingHexRebind.get(looseKey)
        : null;
    if (savedView) _thvPendingHexRebind.delete(looseKey);

    const isBag = isBagLocation(pane.location) || target.kind === 'bagEntry';
    const isBuiltin = target.kind === 'builtinPalette';

    inst.pane = pane;
    inst.entry = entry;
    inst.target = target;
    inst.destLocation = destLocation;
    inst.fileName = String(entry.name || 'file.bin');
    inst.isBag = isBag;
    inst.isBuiltin = isBuiltin;
    inst.mutationRev = 0;
    inst.onDirtyChange = (opts && typeof opts.onDirtyChange === 'function') ? opts.onDirtyChange : null;

    if (opts && typeof opts.onRegisterDirtyCheck === 'function') {
        try {
            opts.onRegisterDirtyCheck(() => Boolean(inst && !inst.disposed && inst.loaded && inst.dirty));
        } catch (_) {}
    }

    let currentOffset = savedView ? savedView.currentOffset : 0;
    let totalSize = 0;
    let chunkBytes = new Uint8Array(0);
    let lookaheadBytes = new Uint8Array(0);
    let chunkSeq = 0;
    let searchSeq = 0;
    let overMaxEditBytes = false;
    const defaultHexRo = !(state && state.prefs && state.prefs.hexReadOnly === false);
    let userReadOnly = (savedView && typeof savedView.userReadOnly === 'boolean')
        ? Boolean(savedView.userReadOnly)
        : defaultHexRo;

    let cursorOffset = savedView ? savedView.cursorOffset : 0;
    let selectionAnchor = -1;
    let activePane = (savedView && savedView.activePane === 'ascii') ? 'ascii' : 'hex';
    let nibblePos = 0;
    let prevCursorLocal = -1;
    let prevSelLocalStart = -1;
    let prevSelLocalEnd = -1;
    let prevActivePane = activePane;
    let hexCells = [];
    let asciiCells = [];
    let dragState = null;
    let dragAutoScrollRaf = null;
    let suppressNextContextMenu = false;
    let suppressCtxTimer = null;
    let pasteInProgress = false;
    let lastCtrlVPasteTs = 0;
    const copiedFlashTimers = new Map();

    const patches = new Map();
    const origBytes = new Map();
    const rowContextCache = new Map();
    const undoStack = [];
    const redoStack = [];
    let hexDiffOpen = false;
    let hexDiffSeq = 0;

    const searchState = {
        open: savedView ? Boolean(savedView.searchOpen) : false,
        mode: (savedView && savedView.searchMode) ? savedView.searchMode : 'hex',
        query: (savedView && savedView.searchQuery) ? savedView.searchQuery : '',
        caseSensitive: savedView ? Boolean(savedView.searchCase) : false,
        searching: false,
        matchOffset: -1,
        matchLength: 0,
        wrapped: false,
        statusText: '',
        isError: false
    };
    let gotoOpen = false;
    let gotoErrText = '';

    const isHardReadOnly = () => isBag || isBuiltin || overMaxEditBytes || totalSize <= 0;
    const isEffectiveReadOnly = () => isHardReadOnly() || userReadOnly;
    const canSaveAs = () => !isBag && !isBuiltin && !overMaxEditBytes && patches.size > 0;
    const pageStartFor = (off) => Math.max(0, Math.floor(Math.max(0, off) / _THV_HEX_CHUNK_SIZE) * _THV_HEX_CHUNK_SIZE);

    const getRawByte = (absOff) => {
        if (absOff < 0 || absOff >= totalSize) return null;
        const rel = absOff - currentOffset;
        if (rel >= 0 && rel < chunkBytes.length) return chunkBytes[rel];
        const la = rel - chunkBytes.length;
        if (la >= 0 && la < lookaheadBytes.length) return lookaheadBytes[la];
        if (origBytes.has(absOff)) return origBytes.get(absOff);
        return null;
    };

    const getEffectiveByte = (absOff) => {
        if (absOff < 0 || absOff >= totalSize) return null;
        if (patches.has(absOff)) return patches.get(absOff);
        return getRawByte(absOff);
    };

    const isInMatchRange = (absOff) => (
        searchState.matchOffset >= 0
        && searchState.matchLength > 0
        && absOff >= searchState.matchOffset
        && absOff < searchState.matchOffset + searchState.matchLength
    );

    const hasMultiSelection = () => (
        totalSize > 0
        && cursorOffset >= 0
        && selectionAnchor >= 0
        && selectionAnchor < totalSize
        && selectionAnchor !== cursorOffset
    );

    const getSelectionRange = () => {
        if (totalSize <= 0 || cursorOffset < 0) return null;
        if (hasMultiSelection()) {
            return {
                start: Math.min(selectionAnchor, cursorOffset),
                end: Math.max(selectionAnchor, cursorOffset),
                isRange: true
            };
        }
        return {
            start: cursorOffset,
            end: cursorOffset,
            isRange: false
        };
    };

    const isInSelectionRange = (absOff) => {
        if (!hasMultiSelection()) return false;
        const start = Math.min(selectionAnchor, cursorOffset);
        const end = Math.max(selectionAnchor, cursorOffset);
        return absOff >= start && absOff <= end;
    };

    const undoIcon = ICONS.undo || '↶';
    const redoIcon = ICONS.redo || '↷';
    const saveIcon = ICONS.save || '';
    const lockIcon = ICONS.lock || '';
    const unlockIcon = ICONS.unlock || lockIcon;
    const upIcon = ICONS.chevronUp || '▲';
    const downIcon = ICONS.chevronDown || '▼';
    const copyIcon = ICONS.copy || '';

    mountEl.innerHTML = `
        <div class="hex-viewer hexed-root" data-hexed-root>
            <div class="ced-meta-bar hexed-meta-bar" data-hexed-meta>
                <span class="ced-meta-pill accent">HEX</span>
                <span class="ced-meta-pill" data-hexed-range>${escapeHtml(t('hex_loading'))}</span>
                <span class="ced-meta-pill" data-hexed-mod-pill hidden></span>
                <span class="ced-dirty-badge" data-hexed-dirty hidden>${escapeHtml(t('txted_unsaved_badge'))}</span>
                <span class="ced-ro-badge" data-hexed-ro-badge hidden>${escapeHtml(t('txted_readonly_badge'))}</span>
            </div>

            <div class="ced-trunc-banner hexed-notice" data-hexed-notice hidden></div>

            <div class="ced-toolbar hexed-toolbar">
                <div class="ced-toolbar-group">
                    <button type="button" class="ced-btn primary" data-hexed-save data-tooltip="${escapeHtml(t('tt_hexed_save'))}" disabled>
                        ${saveIcon}<span>${escapeHtml(t('txted_btn_save'))}</span>
                    </button>
                    <button type="button" class="ced-btn" data-hexed-save-as data-tooltip="${escapeHtml(t('tt_hexed_save_as'))}" aria-label="${escapeHtml(t('txted_btn_save_as'))}" disabled>
                        ${_THV_SVG.saveAs}
                    </button>
                    <button type="button" class="ced-btn" data-hexed-diff data-tooltip="${escapeHtml(t('tt_diff_toggle_hex'))}" disabled>
                        ${ICONS.split || '±'}<span>${escapeHtml(t('diff_btn_label'))}</span>
                    </button>
                </div>
                <span class="ced-toolbar-sep" aria-hidden="true"></span>
                <div class="ced-toolbar-group">
                    <button type="button" class="ced-btn" data-hexed-undo data-tooltip="${escapeHtml(t('tt_txted_undo'))}" aria-label="${escapeHtml(t('tt_txted_undo'))}" disabled>${undoIcon}</button>
                    <button type="button" class="ced-btn" data-hexed-redo data-tooltip="${escapeHtml(t('tt_txted_redo'))}" aria-label="${escapeHtml(t('tt_txted_redo'))}" disabled>${redoIcon}</button>
                    <button type="button" class="ced-btn" data-hexed-rev-byte data-tooltip="${escapeHtml(t('tt_hexed_revert_byte'))}" disabled>${escapeHtml(t('hexed_btn_revert_byte'))}</button>
                    <button type="button" class="ced-btn" data-hexed-rev-all data-tooltip="${escapeHtml(t('tt_hexed_revert_all'))}" disabled>${escapeHtml(t('hexed_btn_revert_all'))}</button>
                </div>
                <span class="ced-toolbar-sep" aria-hidden="true"></span>
                <div class="ced-toolbar-group">
                    <button type="button" class="ced-btn" data-hexed-find-toggle data-tooltip="${escapeHtml(t('tt_hexed_find_toggle'))}" aria-label="${escapeHtml(t('txt_btn_find'))}">${ICONS.search || ''}</button>
                    <button type="button" class="ced-btn" data-hexed-goto-toggle data-tooltip="${escapeHtml(t('tt_hexed_goto_toggle'))}">${escapeHtml(t('hexed_btn_goto'))}</button>
                </div>
                <span class="ced-toolbar-sep" aria-hidden="true"></span>
                <div class="ced-toolbar-group">
                    <button type="button" class="ced-btn" data-hexed-lock data-tooltip="${escapeHtml(t('tt_hexed_lock'))}" aria-label="${escapeHtml(t('txted_readonly_badge'))}">${lockIcon}</button>
                </div>
                <div class="hexed-pane-indicator" data-hexed-pane-indicator role="group" aria-label="${escapeHtml(t('tt_hexed_pane_toggle').split('\n')[0])}">
                    <button type="button" class="hexed-pane-seg is-active" data-hexed-pane-seg="hex" aria-pressed="true" data-tooltip="${escapeHtml(t('tt_hexed_pane_hex'))}">${escapeHtml(t('hexed_pane_hex'))}</button>
                    <button type="button" class="hexed-pane-seg" data-hexed-pane-seg="ascii" aria-pressed="false" data-tooltip="${escapeHtml(t('tt_hexed_pane_ascii'))}">${escapeHtml(t('hexed_pane_ascii'))}</button>
                </div>
            </div>

            <div class="hexed-subbar hexed-goto-bar" data-hexed-goto-bar hidden>
                <span class="hexed-subbar-label">${escapeHtml(t('hexed_goto_label'))}</span>
                <input type="text" class="hex-goto-input hexed-input" data-hexed-goto-input placeholder="${escapeHtml(t('hex_goto_ph'))}" data-tooltip="${escapeHtml(t('tt_hex_goto'))}" autocomplete="off" spellcheck="false">
                <button type="button" class="ced-btn primary" data-hexed-goto-go>${escapeHtml(t('hex_btn_goto'))}</button>
                <span class="hexed-find-status" data-hexed-goto-status></span>
                <button type="button" class="ced-btn" data-hexed-goto-close aria-label="${escapeHtml(t('dlg_btn_close'))}">&times;</button>
            </div>

            <div class="hexed-subbar hexed-find-bar" data-hexed-find-bar hidden>
                <select class="ced-select hexed-select" data-hexed-find-mode data-tooltip="${escapeHtml(t('tt_hexed_find_mode'))}">
                    <option value="hex">${escapeHtml(t('hexed_find_mode_hex'))}</option>
                    <option value="ascii">${escapeHtml(t('hexed_find_mode_ascii'))}</option>
                    <option value="utf16le">${escapeHtml(t('hexed_find_mode_utf16'))}</option>
                </select>
                <input type="text" class="hexed-input hexed-find-input" data-hexed-find-input placeholder="${escapeHtml(t('hexed_find_ph_hex'))}" autocomplete="off" spellcheck="false">
                <button type="button" class="ced-btn" data-hexed-find-case data-tooltip="${escapeHtml(t('tt_hexed_find_case'))}" hidden>${escapeHtml(t('hexed_find_case'))}</button>
                <button type="button" class="ced-btn" data-hexed-find-prev data-tooltip="${escapeHtml(t('tt_hexed_find_prev'))}" aria-label="${escapeHtml(t('tt_hexed_find_prev'))}">${upIcon}</button>
                <button type="button" class="ced-btn" data-hexed-find-next data-tooltip="${escapeHtml(t('tt_hexed_find_next'))}" aria-label="${escapeHtml(t('tt_hexed_find_next'))}">${downIcon}</button>
                <span class="hexed-find-status" data-hexed-find-status></span>
                <button type="button" class="ced-btn" data-hexed-find-close aria-label="${escapeHtml(t('dlg_btn_close'))}">&times;</button>
            </div>

            <div class="hexed-grid-wrap pane-hex" data-hexed-grid-wrap>
                ${_thvHexBuildColumnHeaderHtml()}
                <div class="hexed-grid pane-hex" data-hexed-grid tabindex="0" role="grid" aria-label="HEX">
                    <div class="hexed-empty">${escapeHtml(t('hex_loading'))}</div>
                </div>
            </div>

            <div class="hexed-diff-view" data-hexed-diff-view tabindex="-1" hidden>
                <div class="hexed-diff-bar">
                    <span class="hexed-diff-summary" data-hexed-diff-summary></span>
                    <div class="hexed-diff-actions">
                        <button type="button" class="ced-btn" data-hexed-diff-rev-all data-tooltip="${escapeHtml(t('tt_hexed_revert_all'))}">${escapeHtml(t('hexed_btn_revert_all'))}</button>
                        <button type="button" class="ced-btn primary" data-hexed-diff-back data-tooltip="${escapeHtml(t('tt_diff_back_editor'))}">${escapeHtml(t('diff_btn_back'))}</button>
                    </div>
                </div>
                <div class="hexed-diff-list" data-hexed-diff-body></div>
            </div>

            <div class="hex-pager hexed-pager" data-hexed-pager>
                <div class="hex-pager-btns">
                    <button type="button" class="btn btn-sm" data-hexed-prev data-tooltip="${escapeHtml(t('tt_hex_prev'))}" disabled>${escapeHtml(t('hex_btn_prev'))}</button>
                    <button type="button" class="btn btn-sm" data-hexed-next data-tooltip="${escapeHtml(t('tt_hex_next'))}" disabled>${escapeHtml(t('hex_btn_next'))}</button>
                </div>
                <div class="hexed-sel-pill" data-hexed-sel-pill hidden>
                    <span class="hexed-sel-info" data-hexed-sel-info></span>
                    <button type="button" class="hexed-sel-act" data-hexed-sel-copy="hex" data-tooltip="${escapeHtml(t('tt_hexed_copy_hex'))}">${escapeHtml(t('hexed_pane_hex'))}</button>
                    <button type="button" class="hexed-sel-act" data-hexed-sel-copy="ascii" data-tooltip="${escapeHtml(t('tt_hexed_copy_ascii'))}">${escapeHtml(t('hexed_pane_ascii'))}</button>
                </div>
                <span data-hexed-page-info></span>
            </div>

            <div class="hexed-inspector" data-hexed-inspector>
                <button type="button" class="hexed-insp-item" data-insp-copy="offset" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_offset'))}</span><span class="hexed-insp-val" data-insp="offset">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="u8" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_u8'))}</span><span class="hexed-insp-val" data-insp="u8">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="i8" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_i8'))}</span><span class="hexed-insp-val" data-insp="i8">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="u16le" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_u16le'))}</span><span class="hexed-insp-val" data-insp="u16le">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="u16be" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_u16be'))}</span><span class="hexed-insp-val" data-insp="u16be">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="u32le" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_u32le'))}</span><span class="hexed-insp-val" data-insp="u32le">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="u32be" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_u32be'))}</span><span class="hexed-insp-val" data-insp="u32be">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="f32le" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_f32le'))}</span><span class="hexed-insp-val" data-insp="f32le">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
                <button type="button" class="hexed-insp-item" data-insp-copy="bin" data-tooltip="${escapeHtml(t('tt_hexed_insp_copy'))}"><span class="hexed-insp-key">${escapeHtml(t('hexed_insp_bin'))}</span><span class="hexed-insp-val" data-insp="bin">—</span><span class="hexed-insp-copy-icon" aria-hidden="true">${copyIcon}</span></button>
            </div>
        </div>
    `;

    const q = (sel) => mountEl.querySelector(sel);
    const rootEl = q('[data-hexed-root]');
    const rangeEl = q('[data-hexed-range]');
    const modPillEl = q('[data-hexed-mod-pill]');
    const dirtyEl = q('[data-hexed-dirty]');
    const roBadgeEl = q('[data-hexed-ro-badge]');
    const noticeEl = q('[data-hexed-notice]');
    const saveBtn = q('[data-hexed-save]');
    const saveAsBtn = q('[data-hexed-save-as]');
    const hexDiffBtn = q('[data-hexed-diff]');
    const undoBtn = q('[data-hexed-undo]');
    const redoBtn = q('[data-hexed-redo]');
    const revByteBtn = q('[data-hexed-rev-byte]');
    const revAllBtn = q('[data-hexed-rev-all]');
    const findToggleBtn = q('[data-hexed-find-toggle]');
    const gotoToggleBtn = q('[data-hexed-goto-toggle]');
    const paneIndicatorEl = q('[data-hexed-pane-indicator]');
    const paneSegBtns = paneIndicatorEl ? Array.from(paneIndicatorEl.querySelectorAll('[data-hexed-pane-seg]')) : [];
    const lockBtn = q('[data-hexed-lock]');
    const gotoBarEl = q('[data-hexed-goto-bar]');
    const gotoInput = q('[data-hexed-goto-input]');
    const gotoGoBtn = q('[data-hexed-goto-go]');
    const gotoStatusEl = q('[data-hexed-goto-status]');
    const gotoCloseBtn = q('[data-hexed-goto-close]');
    const findBarEl = q('[data-hexed-find-bar]');
    const findModeSel = q('[data-hexed-find-mode]');
    const findInput = q('[data-hexed-find-input]');
    const findCaseBtn = q('[data-hexed-find-case]');
    const findPrevBtn = q('[data-hexed-find-prev]');
    const findNextBtn = q('[data-hexed-find-next]');
    const findStatusEl = q('[data-hexed-find-status]');
    const findCloseBtn = q('[data-hexed-find-close]');
    const gridWrapEl = q('[data-hexed-grid-wrap]');
    const gridEl = q('[data-hexed-grid]');
    const hexDiffViewEl = q('[data-hexed-diff-view]');
    const hexDiffSummaryEl = q('[data-hexed-diff-summary]');
    const hexDiffRevAllBtn = q('[data-hexed-diff-rev-all]');
    const hexDiffBackBtn = q('[data-hexed-diff-back]');
    const hexDiffBodyEl = q('[data-hexed-diff-body]');
    const pagerEl = q('[data-hexed-pager]');
    const prevBtn = q('[data-hexed-prev]');
    const nextBtn = q('[data-hexed-next]');
    const selPillEl = q('[data-hexed-sel-pill]');
    const selInfoEl = q('[data-hexed-sel-info]');
    const selCopyBtns = selPillEl ? Array.from(selPillEl.querySelectorAll('[data-hexed-sel-copy]')) : [];
    const pageInfoEl = q('[data-hexed-page-info]');
    const inspectorEl = q('[data-hexed-inspector]');

    const inspEls = {
        offset: q('[data-insp="offset"]'),
        u8: q('[data-insp="u8"]'),
        i8: q('[data-insp="i8"]'),
        u16le: q('[data-insp="u16le"]'),
        u16be: q('[data-insp="u16be"]'),
        u32le: q('[data-insp="u32le"]'),
        u32be: q('[data-insp="u32be"]'),
        f32le: q('[data-insp="f32le"]'),
        bin: q('[data-insp="bin"]')
    };

    const setInspValue = (key, text) => {
        const el = inspEls[key];
        if (!el) return;
        const clean = text == null || text === '' ? '—' : String(text);
        el.textContent = clean;
        const btn = el.closest ? el.closest('.hexed-insp-item') : el.parentElement;
        if (btn) btn.classList.toggle('is-empty', clean === '—');
    };

    const syncInspector = () => {
        if (totalSize <= 0 || cursorOffset < 0 || cursorOffset >= totalSize) {
            Object.keys(inspEls).forEach((k) => setInspValue(k, '—'));
            return;
        }
        const b0 = getEffectiveByte(cursorOffset);
        if (b0 === null) {
            Object.keys(inspEls).forEach((k) => setInspValue(k, '—'));
            return;
        }
        const b1 = getEffectiveByte(cursorOffset + 1);
        const b2 = getEffectiveByte(cursorOffset + 2);
        const b3 = getEffectiveByte(cursorOffset + 3);
        const i8 = b0 >= 128 ? b0 - 256 : b0;
        const nibHint = (activePane === 'hex' && nibblePos === 1) ? ' [lo]' : '';
        setInspValue('offset', `0x${_thvHexFormatOffset(cursorOffset)} (${cursorOffset})${nibHint}`);
        setInspValue('u8', `${b0} (0x${_THV_HEX_DIGITS[b0]})`);
        setInspValue('i8', String(i8));
        if (b1 !== null) {
            setInspValue('u16le', String(b0 | (b1 << 8)));
            setInspValue('u16be', String((b0 << 8) | b1));
        } else {
            setInspValue('u16le', '—');
            setInspValue('u16be', '—');
        }
        if (b1 !== null && b2 !== null && b3 !== null) {
            const u32le = ((b0) | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
            const u32be = ((b3) | (b2 << 8) | (b1 << 16) | (b0 << 24)) >>> 0;
            setInspValue('u32le', String(u32le));
            setInspValue('u32be', String(u32be));
            setInspValue('f32le', _thvHexFormatFloat32(b0, b1, b2, b3));
        } else {
            setInspValue('u32le', '—');
            setInspValue('u32be', '—');
            setInspValue('f32le', '—');
        }
        setInspValue('bin', b0.toString(2).padStart(8, '0'));
    };

    const syncSelectionUi = () => {
        if (!selPillEl) return;
        const range = getSelectionRange();
        const show = Boolean(range && range.isRange);
        selPillEl.hidden = !show;
        if (show && selInfoEl) {
            const count = range.end - range.start + 1;
            selInfoEl.textContent = t('hexed_sel_range', {
                start: `0x${_thvHexFormatOffset(range.start)}`,
                end: `0x${_thvHexFormatOffset(range.end)}`,
                count: _thvFormatCount(count)
            });
        }
    };

    const syncGridFocusUi = () => {
        const focused = Boolean(gridEl && !hexDiffOpen && document.activeElement === gridEl);
        if (gridEl) gridEl.classList.toggle('is-focused', focused);
        if (paneIndicatorEl) paneIndicatorEl.classList.toggle('is-grid-focused', focused);
    };

    const syncNarrowLayout = () => {
        if (!gridWrapEl) return;
        const w = gridWrapEl.clientWidth;
        gridWrapEl.classList.toggle('is-narrow', w > 0 && w < 620);
    };

    const syncChrome = () => {
        const modCount = patches.size;
        const dirty = modCount > 0 && !isHardReadOnly();
        _thvSetDirty(inst, dirty);

        const hardRo = isHardReadOnly();
        const effRo = isEffectiveReadOnly();
        if (rootEl) rootEl.classList.toggle('is-readonly', effRo);
        if (gridWrapEl) {
            gridWrapEl.classList.toggle('pane-hex', activePane === 'hex');
            gridWrapEl.classList.toggle('pane-ascii', activePane === 'ascii');
            syncNarrowLayout();
        }
        if (gridEl) {
            gridEl.classList.toggle('pane-hex', activePane === 'hex');
            gridEl.classList.toggle('pane-ascii', activePane === 'ascii');
        }

        if (rangeEl && inst.loaded) {
            const endOff = chunkBytes.length > 0 ? currentOffset + chunkBytes.length - 1 : currentOffset;
            const startHex = `0x${_thvHexFormatOffset(currentOffset)}`;
            const endHex = `0x${_thvHexFormatOffset(endOff)}`;
            rangeEl.textContent = t('hex_offset_range', { start: startHex, end: endHex, total: formatBytes(totalSize) });
        }
        if (modPillEl) {
            modPillEl.hidden = modCount === 0;
            if (modCount > 0) {
                modPillEl.textContent = modCount === 1
                    ? t('hexed_mod_count_one')
                    : t('hexed_mod_count_many', { count: _thvFormatCount(modCount) });
            }
        }
        if (dirtyEl) dirtyEl.hidden = !dirty;
        if (roBadgeEl) roBadgeEl.hidden = !effRo;

        if (noticeEl) {
            let msg = '';
            if (inst.loaded) {
                if (isBag) msg = t('hexed_notice_bag');
                else if (isBuiltin) msg = t('hexed_notice_builtin');
                else if (overMaxEditBytes) msg = t('hexed_notice_too_large', { limit: formatBytes(_THV_HEX_MAX_EDIT_BYTES) });
                else if (totalSize === 0) msg = t('hexed_notice_empty');
            }
            noticeEl.hidden = !msg;
            noticeEl.textContent = msg;
        }

        const hasEffectiveUndo = undoStack.length > 1 || (
            undoStack.length === 1 && !(
                undoStack[0]
                && undoStack[0].pendingNibble
                && undoStack[0].changes.length === 1
                && undoStack[0].changes[0].prev === undoStack[0].changes[0].next
            )
        );
        const busy = Boolean(inst.saving);
        if (saveBtn) saveBtn.disabled = busy || hardRo || modCount === 0;
        if (saveAsBtn) saveAsBtn.disabled = busy || !canSaveAs();
        if (hexDiffBtn) {
            hexDiffBtn.disabled = busy || (modCount === 0 && !hexDiffOpen);
            hexDiffBtn.classList.toggle('active', Boolean(hexDiffOpen));
            hexDiffBtn.classList.toggle('is-active', Boolean(hexDiffOpen));
        }
        if (gridWrapEl) gridWrapEl.hidden = hexDiffOpen;
        if (pagerEl) pagerEl.hidden = hexDiffOpen;
        if (hexDiffViewEl) hexDiffViewEl.hidden = !hexDiffOpen;
        if (hexDiffRevAllBtn) hexDiffRevAllBtn.disabled = busy || effRo || modCount === 0;
        if (undoBtn) undoBtn.disabled = busy || effRo || !hasEffectiveUndo;
        if (redoBtn) redoBtn.disabled = busy || effRo || redoStack.length === 0;
        if (revByteBtn) revByteBtn.disabled = busy || effRo || !patches.has(cursorOffset);
        if (revAllBtn) revAllBtn.disabled = busy || effRo || modCount === 0;
        if (findToggleBtn) findToggleBtn.classList.toggle('active', searchState.open);
        if (gotoToggleBtn) gotoToggleBtn.classList.toggle('active', gotoOpen);
        if (paneSegBtns.length > 0) {
            for (let i = 0; i < paneSegBtns.length; i++) {
                const seg = paneSegBtns[i];
                const isAct = seg.getAttribute('data-hexed-pane-seg') === activePane;
                seg.classList.toggle('is-active', isAct);
                seg.classList.toggle('active', isAct);
                seg.setAttribute('aria-pressed', isAct ? 'true' : 'false');
            }
        }
        syncGridFocusUi();
        if (lockBtn) {
            lockBtn.disabled = hardRo;
            lockBtn.classList.toggle('active', effRo);
            lockBtn.innerHTML = effRo ? lockIcon : unlockIcon;
        }

        if (gotoBarEl) gotoBarEl.hidden = !gotoOpen;
        if (gotoStatusEl) {
            gotoStatusEl.textContent = gotoErrText;
            gotoStatusEl.classList.toggle('is-error', Boolean(gotoErrText));
        }

        if (findBarEl) findBarEl.hidden = !searchState.open;
        if (findModeSel && findModeSel.value !== searchState.mode) findModeSel.value = searchState.mode;
        if (findInput) {
            const phKey = searchState.mode === 'ascii'
                ? 'hexed_find_ph_ascii'
                : (searchState.mode === 'utf16le' ? 'hexed_find_ph_utf16' : 'hexed_find_ph_hex');
            findInput.placeholder = t(phKey);
        }
        if (findCaseBtn) {
            findCaseBtn.hidden = searchState.mode === 'hex';
            findCaseBtn.classList.toggle('active', searchState.caseSensitive);
        }
        if (findPrevBtn) findPrevBtn.disabled = searchState.searching || totalSize <= 0;
        if (findNextBtn) findNextBtn.disabled = searchState.searching || totalSize <= 0;
        if (findStatusEl) {
            const note = (!searchState.statusText && modCount > 0) ? t('hexed_find_unsaved_note') : '';
            findStatusEl.textContent = searchState.searching
                ? t('hexed_find_searching')
                : (searchState.statusText || note);
            findStatusEl.classList.toggle('is-error', Boolean(!searchState.searching && searchState.isError));
            findStatusEl.classList.toggle('is-found', Boolean(!searchState.searching && !searchState.isError && searchState.matchOffset >= 0));
        }

        const totalPages = totalSize > 0 ? Math.max(1, Math.ceil(totalSize / _THV_HEX_CHUNK_SIZE)) : 1;
        const curPage = totalSize > 0 ? (Math.floor(currentOffset / _THV_HEX_CHUNK_SIZE) + 1) : 1;
        if (prevBtn) prevBtn.disabled = currentOffset <= 0;
        if (nextBtn) nextBtn.disabled = currentOffset + _THV_HEX_CHUNK_SIZE >= totalSize;
        if (pageInfoEl) {
            pageInfoEl.textContent = t('hexed_page_info', {
                page: _thvFormatCount(curPage),
                total: _thvFormatCount(totalPages)
            });
        }
        syncSelectionUi();
    };

    const paintCell = (localIdx) => {
        if (localIdx < 0 || localIdx >= chunkBytes.length) return;
        const hEl = hexCells[localIdx];
        const aEl = asciiCells[localIdx];
        if (!hEl || !aEl) return;
        const absOff = currentOffset + localIdx;
        const isMod = patches.has(absOff);
        const val = isMod ? patches.get(absOff) : chunkBytes[localIdx];
        const isMatch = isInMatchRange(absOff);
        const isSelected = isInSelectionRange(absOff);
        const isCur = absOff === cursorOffset;
        const isHexCur = isCur && activePane === 'hex';
        const isAscCur = isCur && activePane === 'ascii';

        hEl.textContent = _THV_HEX_DIGITS[val];
        hEl.classList.toggle('is-zero', val === 0);
        hEl.classList.toggle('is-modified', isMod);
        hEl.classList.toggle('is-match', isMatch);
        hEl.classList.toggle('is-selected', isSelected);
        hEl.classList.toggle('is-cursor', isHexCur);
        hEl.classList.toggle('is-companion', isAscCur);
        hEl.classList.toggle('is-nibble-low', isHexCur && nibblePos === 1);

        aEl.textContent = _THV_HEX_ASCII[val];
        aEl.classList.toggle('is-nonprint', val < 0x20 || val > 0x7E);
        aEl.classList.toggle('is-modified', isMod);
        aEl.classList.toggle('is-match', isMatch);
        aEl.classList.toggle('is-selected', isSelected);
        aEl.classList.toggle('is-cursor', isAscCur);
        aEl.classList.toggle('is-companion', isHexCur);
    };

    const getVisibleSelectionLocalBounds = () => {
        if (!hasMultiSelection() || chunkBytes.length === 0) return [-1, -1];
        const selStart = Math.min(selectionAnchor, cursorOffset);
        const selEnd = Math.max(selectionAnchor, cursorOffset);
        const pageEnd = currentOffset + chunkBytes.length - 1;
        if (selEnd < currentOffset || selStart > pageEnd) return [-1, -1];
        return [
            Math.max(0, selStart - currentOffset),
            Math.min(chunkBytes.length - 1, selEnd - currentOffset)
        ];
    };

    const repaintRange = (fromIdx, toIdx) => {
        if (fromIdx < 0 || toIdx < fromIdx || chunkBytes.length === 0) return;
        const start = Math.max(0, fromIdx);
        const end = Math.min(chunkBytes.length - 1, toIdx);
        for (let i = start; i <= end; i++) {
            paintCell(i);
        }
    };

    const syncCursorHighlight = (scrollIntoView = false) => {
        const nextLocal = (cursorOffset >= currentOffset && cursorOffset < currentOffset + chunkBytes.length)
            ? (cursorOffset - currentOffset)
            : -1;
        const [nextSelStart, nextSelEnd] = getVisibleSelectionLocalBounds();
        const paneChanged = prevActivePane !== activePane;

        if (paneChanged) {
            repaintRange(prevSelLocalStart, prevSelLocalEnd);
            repaintRange(nextSelStart, nextSelEnd);
        } else if (prevSelLocalStart !== nextSelStart || prevSelLocalEnd !== nextSelEnd) {
            if (prevSelLocalStart === -1) {
                repaintRange(nextSelStart, nextSelEnd);
            } else if (nextSelStart === -1) {
                repaintRange(prevSelLocalStart, prevSelLocalEnd);
            } else if (prevSelLocalEnd < nextSelStart || nextSelEnd < prevSelLocalStart) {
                repaintRange(prevSelLocalStart, prevSelLocalEnd);
                repaintRange(nextSelStart, nextSelEnd);
            } else {
                if (prevSelLocalStart !== nextSelStart) {
                    repaintRange(
                        Math.min(prevSelLocalStart, nextSelStart),
                        Math.max(prevSelLocalStart, nextSelStart)
                    );
                }
                if (prevSelLocalEnd !== nextSelEnd) {
                    repaintRange(
                        Math.min(prevSelLocalEnd, nextSelEnd),
                        Math.max(prevSelLocalEnd, nextSelEnd)
                    );
                }
            }
        }

        if (prevCursorLocal !== -1 && prevCursorLocal !== nextLocal && prevCursorLocal < chunkBytes.length) {
            paintCell(prevCursorLocal);
        }
        if (nextLocal !== -1) {
            paintCell(nextLocal);
            if (scrollIntoView) {
                const targetCell = activePane === 'ascii' ? asciiCells[nextLocal] : hexCells[nextLocal];
                const rowEl = targetCell && targetCell.parentElement ? targetCell.parentElement.parentElement : null;
                if (rowEl && typeof rowEl.scrollIntoView === 'function') {
                    rowEl.scrollIntoView({ block: 'nearest' });
                }
            }
        }
        prevCursorLocal = nextLocal;
        prevSelLocalStart = nextSelStart;
        prevSelLocalEnd = nextSelEnd;
        prevActivePane = activePane;
        syncInspector();
        syncSelectionUi();
        if (revByteBtn) revByteBtn.disabled = Boolean(inst.saving) || isEffectiveReadOnly() || !patches.has(cursorOffset);
    };

    const renderPageGrid = () => {
        if (!gridEl) return;
        hexCells = [];
        asciiCells = [];
        prevCursorLocal = -1;
        prevSelLocalStart = -1;
        prevSelLocalEnd = -1;
        prevActivePane = activePane;
        if (chunkBytes.length === 0) {
            gridEl.innerHTML = `<div class="hexed-empty">${escapeHtml(t('hexed_empty_file'))}</div>`;
            syncInspector();
            syncSelectionUi();
            return;
        }
        const rowParts = [];
        const len = chunkBytes.length;
        for (let row = 0; row < len; row += _THV_HEX_BYTES_PER_ROW) {
            const offHex = _thvHexFormatOffset(currentOffset + row);
            const hParts = [];
            const aParts = [];
            for (let col = 0; col < _THV_HEX_BYTES_PER_ROW; col++) {
                const idx = row + col;
                const gapCls = col === 8 ? ' hexed-gap' : '';
                if (idx < len) {
                    const absOff = currentOffset + idx;
                    const isMod = patches.has(absOff);
                    const val = isMod ? patches.get(absOff) : chunkBytes[idx];
                    const isMatch = isInMatchRange(absOff);
                    const isSelected = isInSelectionRange(absOff);
                    const isCur = absOff === cursorOffset;
                    const isHexCur = isCur && activePane === 'hex';
                    const isAscCur = isCur && activePane === 'ascii';
                    const hCls = `hexed-cell${gapCls}${val === 0 ? ' is-zero' : ''}${isMod ? ' is-modified' : ''}${isMatch ? ' is-match' : ''}${isSelected ? ' is-selected' : ''}${isHexCur ? ' is-cursor' : ''}${isAscCur ? ' is-companion' : ''}${(isHexCur && nibblePos === 1) ? ' is-nibble-low' : ''}`;
                    const aCls = `hexed-ascii-cell${(val < 0x20 || val > 0x7E) ? ' is-nonprint' : ''}${isMod ? ' is-modified' : ''}${isMatch ? ' is-match' : ''}${isSelected ? ' is-selected' : ''}${isAscCur ? ' is-cursor' : ''}${isHexCur ? ' is-companion' : ''}`;
                    hParts.push(`<span class="${hCls}" data-hex-idx="${idx}">${_THV_HEX_DIGITS[val]}</span>`);
                    aParts.push(`<span class="${aCls}" data-asc-idx="${idx}">${escapeHtml(_THV_HEX_ASCII[val])}</span>`);
                } else {
                    hParts.push(`<span class="hexed-cell is-empty${gapCls}">  </span>`);
                    aParts.push('<span class="hexed-ascii-cell is-empty"> </span>');
                }
            }
            rowParts.push(
                `<div class="hexed-row" role="row">`
                + `<span class="hexed-off">${offHex}</span>`
                + `<span class="hexed-bytes">${hParts.join('')}</span>`
                + `<span class="hexed-ascii">${aParts.join('')}</span>`
                + '</div>'
            );
        }
        gridEl.innerHTML = rowParts.join('');
        hexCells = new Array(len);
        asciiCells = new Array(len);
        gridEl.querySelectorAll('[data-hex-idx]').forEach((el) => {
            hexCells[Number(el.getAttribute('data-hex-idx'))] = el;
        });
        gridEl.querySelectorAll('[data-asc-idx]').forEach((el) => {
            asciiCells[Number(el.getAttribute('data-asc-idx'))] = el;
        });
        if (cursorOffset >= currentOffset && cursorOffset < currentOffset + len) {
            prevCursorLocal = cursorOffset - currentOffset;
        }
        const [visStart, visEnd] = getVisibleSelectionLocalBounds();
        prevSelLocalStart = visStart;
        prevSelLocalEnd = visEnd;
        syncInspector();
        syncSelectionUi();
    };

    const refreshMatchHighlightsOnPage = () => {
        for (let i = 0; i < chunkBytes.length; i++) {
            const absOff = currentOffset + i;
            const isMatch = isInMatchRange(absOff);
            if (hexCells[i]) hexCells[i].classList.toggle('is-match', isMatch);
            if (asciiCells[i]) asciiCells[i].classList.toggle('is-match', isMatch);
        }
    };

    const sealPendingNibble = () => {
        let popped = false;
        if (undoStack.length > 0) {
            const top = undoStack[undoStack.length - 1];
            if (top && top.pendingNibble) {
                top.pendingNibble = false;
                if (top.changes.length === 1 && top.changes[0].prev === top.changes[0].next) {
                    undoStack.pop();
                    popped = true;
                }
            }
        }
        nibblePos = 0;
        if (popped && undoBtn) {
            undoBtn.disabled = Boolean(inst.saving) || isEffectiveReadOnly() || undoStack.length === 0;
        }
    };

    const loadChunk = async (requestedOffset, { targetCursor = null, scrollCursor = false, focusGrid = false } = {}) => {
        const aligned = Math.max(0, Math.floor(Math.max(0, requestedOffset) / _THV_HEX_BYTES_PER_ROW) * _THV_HEX_BYTES_PER_ROW);
        const myChunkSeq = ++chunkSeq;
        try {
            const res = await api.readHexChunk({
                target,
                offset: aligned,
                length: _THV_HEX_CHUNK_SIZE + 4
            });
            if (isStale() || myChunkSeq !== chunkSeq) return false;
            totalSize = Math.max(0, Number(res && res.totalSize != null ? res.totalSize : 0));
            currentOffset = Math.max(0, Number(res && res.offset != null ? res.offset : aligned));
            const rawArr = Array.isArray(res && res.bytes) ? res.bytes : [];
            const pageLen = Math.min(_THV_HEX_CHUNK_SIZE, rawArr.length);
            chunkBytes = new Uint8Array(pageLen);
            for (let i = 0; i < pageLen; i++) chunkBytes[i] = Number(rawArr[i]) & 0xFF;
            const laLen = Math.max(0, rawArr.length - pageLen);
            lookaheadBytes = new Uint8Array(laLen);
            for (let i = 0; i < laLen; i++) lookaheadBytes[i] = Number(rawArr[pageLen + i]) & 0xFF;

            overMaxEditBytes = totalSize > _THV_HEX_MAX_EDIT_BYTES;
            inst.loaded = true;

            if (totalSize === 0) {
                cursorOffset = -1;
                selectionAnchor = -1;
            } else if (targetCursor !== null) {
                cursorOffset = Math.max(0, Math.min(totalSize - 1, Math.floor(targetCursor)));
                if (selectionAnchor >= totalSize) selectionAnchor = totalSize - 1;
            } else if (cursorOffset < 0 || cursorOffset >= totalSize) {
                cursorOffset = Math.min(currentOffset, totalSize - 1);
                selectionAnchor = -1;
            } else if (cursorOffset < currentOffset || cursorOffset >= currentOffset + chunkBytes.length) {
                cursorOffset = currentOffset;
                selectionAnchor = -1;
            }

            renderPageGrid();
            if (scrollCursor && prevCursorLocal >= 0) {
                const cell = activePane === 'ascii' ? asciiCells[prevCursorLocal] : hexCells[prevCursorLocal];
                const rowEl = cell && cell.parentElement ? cell.parentElement.parentElement : null;
                if (rowEl && typeof rowEl.scrollIntoView === 'function') {
                    rowEl.scrollIntoView({ block: 'center' });
                }
            } else if (gridEl) {
                gridEl.scrollTop = 0;
            }
            syncChrome();
            if (focusGrid && gridEl) gridEl.focus({ preventScroll: true });
            return true;
        } catch (err) {
            if (isStale() || myChunkSeq !== chunkSeq) return false;
            const detail = err && err.message ? err.message : t('hex_load_error');
            mountEl.innerHTML = `<div class="dialog-danger-box">${escapeHtml(detail)}</div>`;
            return false;
        }
    };

    const moveCursorTo = async (nextOff, { scroll = true, resetNibble = true, extendSelection = false } = {}) => {
        if (totalSize <= 0) return;
        const clamped = Math.max(0, Math.min(totalSize - 1, Math.floor(nextOff)));
        if (resetNibble) sealPendingNibble();
        if (extendSelection) {
            if (selectionAnchor < 0 || selectionAnchor >= totalSize) {
                selectionAnchor = cursorOffset >= 0 ? cursorOffset : clamped;
            }
        } else {
            selectionAnchor = -1;
        }
        if (clamped >= currentOffset && clamped < currentOffset + chunkBytes.length) {
            cursorOffset = clamped;
            syncCursorHighlight(scroll);
            return;
        }
        await loadChunk(pageStartFor(clamped), { targetCursor: clamped, scrollCursor: scroll });
    };

    const setBytePatch = (absOff, nextByte, origByte) => {
        const cleanNext = nextByte & 0xFF;
        const cleanOrig = origByte & 0xFF;
        if (!origBytes.has(absOff)) origBytes.set(absOff, cleanOrig);
        if (cleanNext === origBytes.get(absOff)) {
            patches.delete(absOff);
        } else {
            patches.set(absOff, cleanNext);
        }
        const localIdx = absOff - currentOffset;
        if (localIdx >= 0 && localIdx < chunkBytes.length) {
            paintCell(localIdx);
        }
    };

    const applySingleByteEdit = (absOff, nextByte, { coalesceHighNibble = false, markPendingNibble = false, nextCursor = absOff } = {}) => {
        if (inst.saving || isEffectiveReadOnly()) return false;
        const orig = origBytes.has(absOff) ? origBytes.get(absOff) : getRawByte(absOff);
        if (orig === null) return false;
        const prev = patches.has(absOff) ? patches.get(absOff) : orig;
        const cleanNext = nextByte & 0xFF;

        if (coalesceHighNibble && undoStack.length > 0) {
            const top = undoStack[undoStack.length - 1];
            if (top && top.pendingNibble && top.changes.length === 1 && top.changes[0].offset === absOff) {
                top.changes[0].next = cleanNext;
                top.cursorAfter = nextCursor;
                top.paneAfter = activePane;
                top.pendingNibble = false;
                const restoredOrig = top.changes[0].prev === cleanNext;
                if (restoredOrig) {
                    undoStack.pop();
                }
                setBytePatch(absOff, cleanNext, orig);
                if (!restoredOrig || prev !== cleanNext) {
                    redoStack.length = 0;
                    inst.mutationRev += 1;
                }
                syncChrome();
                return true;
            }
        }

        if (prev !== cleanNext || markPendingNibble) {
            if (prev !== cleanNext) {
                _thvHexPushHistory(undoStack, {
                    changes: [{ offset: absOff, prev, next: cleanNext, orig }],
                    cursorBefore: absOff,
                    cursorAfter: nextCursor,
                    paneBefore: activePane,
                    paneAfter: activePane,
                    pendingNibble: Boolean(markPendingNibble)
                });
                redoStack.length = 0;
                inst.mutationRev += 1;
            } else if (markPendingNibble) {
                _thvHexPushHistory(undoStack, {
                    changes: [{ offset: absOff, prev, next: cleanNext, orig }],
                    cursorBefore: absOff,
                    cursorAfter: nextCursor,
                    paneBefore: activePane,
                    paneAfter: activePane,
                    pendingNibble: true
                });
            }
            setBytePatch(absOff, cleanNext, orig);
            syncChrome();
        }
        return true;
    };

    const applyHistoryBatch = async (isRedo) => {
        if (inst.saving || isEffectiveReadOnly()) return;
        sealPendingNibble();
        const srcStack = isRedo ? redoStack : undoStack;
        const dstStack = isRedo ? undoStack : redoStack;
        if (srcStack.length === 0) return;
        const batch = srcStack.pop();
        for (let i = 0; i < batch.changes.length; i++) {
            const ch = batch.changes[i];
            setBytePatch(ch.offset, isRedo ? ch.next : ch.prev, ch.orig);
        }
        _thvHexPushHistory(dstStack, { ...batch, pendingNibble: false });
        inst.mutationRev += 1;
        activePane = isRedo ? (batch.paneAfter || activePane) : (batch.paneBefore || activePane);
        const destCursor = isRedo ? batch.cursorAfter : batch.cursorBefore;
        await moveCursorTo(destCursor, { scroll: true, resetNibble: false });
        syncChrome();
    };

    const revertByteAtCursor = () => {
        if (inst.saving || isEffectiveReadOnly() || cursorOffset < 0 || !patches.has(cursorOffset)) return;
        sealPendingNibble();
        const orig = origBytes.has(cursorOffset) ? origBytes.get(cursorOffset) : getRawByte(cursorOffset);
        if (orig === null) return;
        const prev = patches.get(cursorOffset);
        if (prev === orig) {
            patches.delete(cursorOffset);
            syncCursorHighlight(false);
            syncChrome();
            return;
        }
        _thvHexPushHistory(undoStack, {
            changes: [{ offset: cursorOffset, prev, next: orig, orig }],
            cursorBefore: cursorOffset,
            cursorAfter: cursorOffset,
            paneBefore: activePane,
            paneAfter: activePane,
            pendingNibble: false
        });
        redoStack.length = 0;
        setBytePatch(cursorOffset, orig, orig);
        inst.mutationRev += 1;
        syncCursorHighlight(false);
        syncChrome();
    };

    const revertAllBytes = () => {
        if (inst.saving || isEffectiveReadOnly() || patches.size === 0) return;
        sealPendingNibble();
        const changes = [];
        patches.forEach((prev, absOff) => {
            const orig = origBytes.has(absOff) ? origBytes.get(absOff) : getRawByte(absOff);
            if (orig !== null && prev !== orig) {
                changes.push({ offset: absOff, prev, next: orig, orig });
            }
        });
        if (changes.length === 0) {
            patches.clear();
            syncChrome();
            return;
        }
        changes.sort((a, b) => a.offset - b.offset);
        _thvHexPushHistory(undoStack, {
            changes,
            cursorBefore: cursorOffset,
            cursorAfter: cursorOffset,
            paneBefore: activePane,
            paneAfter: activePane,
            pendingNibble: false
        });
        redoStack.length = 0;
        for (let i = 0; i < changes.length; i++) {
            setBytePatch(changes[i].offset, changes[i].orig, changes[i].orig);
        }
        inst.mutationRev += 1;
        syncCursorHighlight(false);
        syncChrome();
        showNotification(t('hexed_reverted_all_toast', { count: _thvFormatCount(changes.length) }), 'info', 2800);
    };

    const buildSortedPatches = () => (
        [...patches.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([offset, value]) => ({ offset, value: value & 0xFF }))
    );

    const revertRowBytes = (baseOffset) => {
        if (inst.saving || isEffectiveReadOnly()) return;
        sealPendingNibble();
        const rowEnd = baseOffset + _THV_HEX_BYTES_PER_ROW;
        const changes = [];
        patches.forEach((prev, absOff) => {
            if (absOff >= baseOffset && absOff < rowEnd) {
                const orig = origBytes.has(absOff) ? origBytes.get(absOff) : getRawByte(absOff);
                if (orig !== null && prev !== orig) {
                    changes.push({ offset: absOff, prev, next: orig, orig });
                }
            }
        });
        if (changes.length === 0) return;
        changes.sort((a, b) => a.offset - b.offset);
        _thvHexPushHistory(undoStack, {
            changes,
            cursorBefore: cursorOffset,
            cursorAfter: changes[0].offset,
            paneBefore: activePane,
            paneAfter: activePane,
            pendingNibble: false
        });
        redoStack.length = 0;
        for (let i = 0; i < changes.length; i++) {
            setBytePatch(changes[i].offset, changes[i].orig, changes[i].orig);
        }
        inst.mutationRev += 1;
        syncCursorHighlight(false);
        syncChrome();
        if (hexDiffOpen) renderHexDiff();
    };

    const renderHexDiff = async () => {
        if (!hexDiffBodyEl) return;
        const myDiffSeq = ++hexDiffSeq;
        const dirtyRowBases = new Set();
        patches.forEach((_, absOff) => {
            dirtyRowBases.add(Math.floor(absOff / _THV_HEX_BYTES_PER_ROW) * _THV_HEX_BYTES_PER_ROW);
        });
        const sortedBases = [...dirtyRowBases].sort((a, b) => a - b);

        // Fetch 16-byte row context for off-page modified rows (capped to stay snappy)
        const missingBases = [];
        for (let i = 0; i < sortedBases.length && missingBases.length < 64; i++) {
            const rb = sortedBases[i];
            const inChunk = rb >= currentOffset && (rb + _THV_HEX_BYTES_PER_ROW) <= (currentOffset + chunkBytes.length);
            if (!inChunk && !rowContextCache.has(rb)) {
                missingBases.push(rb);
            }
        }
        if (missingBases.length > 0) {
            await Promise.all(missingBases.map(async (rb) => {
                try {
                    const r = await api.readHexChunk({ target, offset: rb, length: _THV_HEX_BYTES_PER_ROW });
                    const arr = Array.isArray(r && r.bytes) ? r.bytes : [];
                    const u8 = new Uint8Array(arr.length);
                    for (let k = 0; k < arr.length; k++) u8[k] = Number(arr[k]) & 0xFF;
                    rowContextCache.set(rb, u8);
                } catch (_) {}
            }));
            if (isStale() || myDiffSeq !== hexDiffSeq || !hexDiffOpen) return;
        }

        const mergedOrig = new Map(origBytes);
        for (let i = 0; i < sortedBases.length; i++) {
            const rb = sortedBases[i];
            const cached = rowContextCache.get(rb);
            for (let c = 0; c < _THV_HEX_BYTES_PER_ROW; c++) {
                const absOff = rb + c;
                if (absOff >= totalSize || mergedOrig.has(absOff)) continue;
                const rel = absOff - currentOffset;
                if (rel >= 0 && rel < chunkBytes.length) {
                    mergedOrig.set(absOff, chunkBytes[rel]);
                } else if (cached && c < cached.length) {
                    mergedOrig.set(absOff, cached[c]);
                }
            }
        }

        const diff = computeHexPatchDiff(mergedOrig, patches, { rowWidth: _THV_HEX_BYTES_PER_ROW });
        const rows = Array.isArray(diff && diff.rows) ? diff.rows : [];
        const totalMod = Number(diff && diff.totalModified != null ? diff.totalModified : patches.size);
        if (hexDiffSummaryEl) {
            hexDiffSummaryEl.textContent = t('diff_hex_summary', {
                bytes: _thvFormatCount(totalMod),
                rows: _thvFormatCount(rows.length)
            });
        }
        if (rows.length === 0) {
            hexDiffBodyEl.innerHTML = `<div class="hexed-diff-empty">${escapeHtml(t('diff_no_changes'))}</div>`;
            return;
        }

        const canRevert = !inst.saving && !isEffectiveReadOnly();
        const blocks = [];
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const base = Number(row.baseOffset) || 0;
            const changedSet = new Set(Array.isArray(row.changedOffsets) ? row.changedOffsets : []);
            const firstChanged = Array.isArray(row.changedOffsets) && row.changedOffsets.length > 0
                ? row.changedOffsets[0]
                : base;
            const offHex = _thvHexFormatOffset(base);
            const buildHalf = (byteArr, kind) => {
                const hParts = [];
                const aParts = [];
                for (let c = 0; c < _THV_HEX_BYTES_PER_ROW; c++) {
                    const absOff = base + c;
                    const gapCls = c === 8 ? ' hexed-gap' : '';
                    const isChg = changedSet.has(absOff);
                    const chgCls = isChg ? ' is-changed' : '';
                    if (absOff >= totalSize) {
                        hParts.push(`<span class="hexed-diff-byte is-empty${gapCls}">  </span>`);
                        aParts.push('<span class="hexed-diff-asc is-empty"> </span>');
                    } else {
                        const bv = Array.isArray(byteArr) ? byteArr[c] : null;
                        if (bv === null || bv === undefined) {
                            hParts.push(`<span class="hexed-diff-byte is-unknown${gapCls}">··</span>`);
                            aParts.push('<span class="hexed-diff-asc is-unknown">·</span>');
                        } else {
                            const b = Number(bv) & 0xFF;
                            hParts.push(`<span class="hexed-diff-byte${gapCls}${chgCls}">${_THV_HEX_DIGITS[b]}</span>`);
                            aParts.push(`<span class="hexed-diff-asc${chgCls}">${escapeHtml(_THV_HEX_ASCII[b])}</span>`);
                        }
                    }
                }
                const sig = kind === 'del' ? '-' : '+';
                return (
                    `<div class="hexed-diff-row is-${kind}" data-hdiff-jump="${firstChanged}">`
                    + `<span class="hexed-diff-sign">${sig}</span>`
                    + `<span class="hexed-diff-off">${offHex}</span>`
                    + `<span class="hexed-diff-bytes">${hParts.join('')}</span>`
                    + `<span class="hexed-diff-ascii">${aParts.join('')}</span>`
                    + '</div>'
                );
            };
            blocks.push(
                '<div class="hexed-diff-group">'
                + '<div class="hexed-diff-group-hdr">'
                + `<button type="button" class="hexed-diff-jump-btn" data-hdiff-jump="${firstChanged}" data-tooltip="${escapeHtml(t('tt_diff_hex_jump'))}">0x${offHex} · ${escapeHtml(t('diff_hex_row_bytes', { count: changedSet.size }))}</button>`
                + `<button type="button" class="hexed-diff-revert" data-hdiff-rev="${base}" data-tooltip="${escapeHtml(t('tt_diff_hex_revert_row'))}"${canRevert ? '' : ' disabled'}>${escapeHtml(t('hexed_btn_revert_byte'))}</button>`
                + '</div>'
                + buildHalf(row.origBytes, 'del')
                + buildHalf(row.newBytes, 'add')
                + '</div>'
            );
        }
        hexDiffBodyEl.innerHTML = blocks.join('');
        refreshTooltips(hexDiffBodyEl);
    };

    const setHexDiffOpen = (nextOpen, { focusTarget = true } = {}) => {
        const want = Boolean(nextOpen && (patches.size > 0 || hexDiffOpen));
        if (want) sealPendingNibble();
        hexDiffOpen = want;
        syncChrome();
        if (hexDiffOpen) {
            renderHexDiff();
            if (focusTarget && hexDiffViewEl) hexDiffViewEl.focus({ preventScroll: true });
        } else if (focusTarget && gridEl) {
            gridEl.focus({ preventScroll: true });
        }
        return hexDiffOpen;
    };

    inst.setDiffOpen = (want) => setHexDiffOpen(want, { focusTarget: true });

    const commitSavedPatchesToBaseline = (savedPatches) => {
        for (let i = 0; i < savedPatches.length; i++) {
            const { offset, value } = savedPatches[i];
            const rel = offset - currentOffset;
            if (rel >= 0 && rel < chunkBytes.length) {
                chunkBytes[rel] = value & 0xFF;
            } else {
                const la = rel - chunkBytes.length;
                if (la >= 0 && la < lookaheadBytes.length) {
                    lookaheadBytes[la] = value & 0xFF;
                }
            }
        }
        patches.clear();
        origBytes.clear();
        rowContextCache.clear();
        undoStack.length = 0;
        redoStack.length = 0;
        hexDiffOpen = false;
        nibblePos = 0;
        renderPageGrid();
        syncChrome();
    };

    const snapshotViewForRebind = () => ({
        currentOffset,
        cursorOffset,
        activePane,
        userReadOnly,
        searchOpen: searchState.open,
        searchMode: searchState.mode,
        searchQuery: searchState.query,
        searchCase: searchState.caseSensitive
    });

    const executeSave = async ({ targetLoc, fileName, overwrite, isInPlaceRequest }) => {
        if (inst.disposed || !inst.loaded || inst.saving) return false;
        if (isBag || isBagLocation(targetLoc)) {
            showNotification(t('txted_err_bag_ro'), 'warning', 3800);
            return false;
        }
        if (isBuiltin) {
            showNotification(t('hexed_notice_builtin'), 'warning', 3600);
            return false;
        }
        if (overMaxEditBytes) {
            showNotification(t('hexed_err_too_large', { limit: formatBytes(_THV_HEX_MAX_EDIT_BYTES) }), 'warning', 4200);
            return false;
        }
        if (patches.size === 0) {
            if (!isInPlaceRequest) {
                showNotification(t('hexed_save_no_patches'), 'info', 2600);
            }
            return isInPlaceRequest;
        }

        sealPendingNibble();
        const patchList = buildSortedPatches();
        const saveStartRev = inst.mutationRev;
        inst.saving = true;
        syncChrome();

        try {
            const res = await api.saveHexPatches({
                target,
                patches: patchList,
                dest: {
                    location: cloneLocation(targetLoc),
                    fileName,
                    overwrite: Boolean(overwrite)
                },
                expectedDestGeneration: _thvFindExpectedGeneration(targetLoc, pane),
                sourcePaneId: pane ? pane.id : null
            });
            if (isStale()) return false;

            const saveRes = (res && res.saveResult) ? res.saveResult : res;
            const wasSwapLocked = Boolean(saveRes && saveRes.transferResult && saveRes.transferResult.status === 'swapLocked');
            const swapOutcome = await _thvHandleSwapLockedOutcome(saveRes, pane);
            if (swapOutcome === 'cancelled') return false;
            if (swapOutcome === 'savedCopy') return true;

            const savedName = (saveRes && saveRes.savedName) ? String(saveRes.savedName) : fileName;
            const patchedCount = Number(res && res.patchedCount != null ? res.patchedCount : patchList.length);
            const updatedInPlace = Boolean(
                (res && res.updatedInPlace)
                || (isInPlaceRequest && wasSwapLocked && swapOutcome === 'ok')
            );

            if (updatedInPlace && inst.mutationRev === saveStartRev) {
                commitSavedPatchesToBaseline(patchList);
            }

            if (!isPip) {
                const newLoose = _thvTargetKeyLoose(targetLoc, savedName);
                if (updatedInPlace) {
                    _thvPendingHexRebind.set(looseKey, snapshotViewForRebind());
                    _thvPendingHexRebind.set(newLoose, snapshotViewForRebind());
                }
                try {
                    await _thvReloadMatchingPanes(targetLoc, null);
                } finally {
                    _thvPendingHexRebind.delete(looseKey);
                    _thvPendingHexRebind.delete(newLoose);
                }
            }

            const toastKey = updatedInPlace ? 'hexed_saved_toast' : 'hexed_saved_copy_toast';
            showNotification(
                t(toastKey, { count: _thvFormatCount(patchedCount), name: savedName }),
                'success',
                3400
            );
            return true;
        } catch (err) {
            if (!isStale()) {
                const msg = err && err.message ? err.message : t('hexed_save_error');
                showNotification(msg, 'error', 5200);
            }
            return false;
        } finally {
            inst.saving = false;
            if (!isStale()) syncChrome();
        }
    };

    const requestSaveInPlace = async () => {
        if (isBag) {
            showNotification(t('txted_err_bag_ro'), 'warning', 3800);
            return false;
        }
        if (isBuiltin) {
            showNotification(t('hexed_notice_builtin'), 'warning', 3600);
            return false;
        }
        if (overMaxEditBytes) {
            showNotification(t('hexed_err_too_large', { limit: formatBytes(_THV_HEX_MAX_EDIT_BYTES) }), 'warning', 4200);
            return false;
        }
        if (patches.size === 0) return true;
        return await executeSave({
            targetLoc: destLocation,
            fileName: inst.fileName,
            overwrite: true,
            isInPlaceRequest: true
        });
    };

    const requestSaveAs = async () => {
        if (!canSaveAs()) {
            if (patches.size === 0) showNotification(t('hexed_save_no_patches'), 'info', 2600);
            return false;
        }
        const partner = _thvGetPartnerPaneFor(pane);
        const picked = await _thvShowSaveAsDialog({
            defaultDestLocation: destLocation,
            partnerLocation: partner && partner.location && !isBagLocation(partner.location)
                ? cloneLocation(partner.location)
                : null,
            defaultName: inst.fileName
        });
        if (!picked || isStale()) return false;
        return await executeSave({
            targetLoc: picked.destLocation,
            fileName: picked.fileName,
            overwrite: picked.conflictPolicy === 'overwrite',
            isInPlaceRequest: false
        });
    };

    inst.requestSave = requestSaveInPlace;

    const openGotoBar = () => {
        gotoOpen = true;
        gotoErrText = '';
        syncChrome();
        if (gotoInput) {
            gotoInput.value = cursorOffset >= 0 ? `0x${_thvHexFormatOffset(cursorOffset, 1)}` : '0x0';
            gotoInput.focus();
            gotoInput.select();
        }
    };

    const closeGotoBar = (focusBack = false) => {
        gotoOpen = false;
        gotoErrText = '';
        syncChrome();
        if (focusBack && gridEl) gridEl.focus({ preventScroll: true });
    };

    const doGoto = async () => {
        if (!gotoInput) return;
        const parsed = _thvParseOffsetInput(gotoInput.value);
        if (parsed === null || !Number.isFinite(parsed) || parsed < 0) {
            gotoErrText = t('hexed_goto_err');
            syncChrome();
            return;
        }
        gotoErrText = '';
        if (totalSize <= 0) {
            closeGotoBar(true);
            return;
        }
        const clamped = Math.min(parsed, totalSize - 1);
        await moveCursorTo(clamped, { scroll: true, resetNibble: true });
        syncChrome();
        if (gridEl) gridEl.focus({ preventScroll: true });
    };

    const openFindBar = () => {
        searchState.open = true;
        syncChrome();
        if (findInput) {
            findInput.value = searchState.query;
            findInput.focus();
            findInput.select();
        }
    };

    const closeFindBar = (focusBack = false) => {
        searchState.open = false;
        searchState.matchOffset = -1;
        searchState.matchLength = 0;
        searchState.statusText = '';
        searchState.isError = false;
        refreshMatchHighlightsOnPage();
        syncChrome();
        if (focusBack && gridEl) gridEl.focus({ preventScroll: true });
    };

    const runSearch = async (backwards = false) => {
        if (inst.disposed || !inst.loaded || totalSize <= 0) return;
        const rawQuery = String(findInput ? findInput.value : searchState.query);
        const query = searchState.mode === 'hex' ? rawQuery.trim() : rawQuery;
        searchState.query = rawQuery;
        if (!query) {
            searchState.matchOffset = -1;
            searchState.matchLength = 0;
            searchState.statusText = t('hexed_find_empty');
            searchState.isError = true;
            refreshMatchHighlightsOnPage();
            syncChrome();
            return;
        }

        let startOffset = Math.max(0, cursorOffset);
        let manualWrap = false;
        if (searchState.matchOffset >= 0 && cursorOffset === searchState.matchOffset) {
            if (backwards) {
                if (searchState.matchOffset > 0) {
                    startOffset = searchState.matchOffset - 1;
                } else {
                    startOffset = Math.max(0, totalSize - 1);
                    manualWrap = true;
                }
            } else if (searchState.matchOffset + 1 < totalSize) {
                startOffset = searchState.matchOffset + 1;
            } else {
                startOffset = 0;
                manualWrap = true;
            }
        }

        const mySearchSeq = ++searchSeq;
        searchState.searching = true;
        searchState.isError = false;
        syncChrome();

        try {
            const res = await api.searchHexBytes({
                target,
                query,
                mode: searchState.mode,
                startOffset,
                backwards: Boolean(backwards),
                caseSensitive: Boolean(searchState.caseSensitive)
            });
            if (isStale() || mySearchSeq !== searchSeq) return;
            searchState.searching = false;
            if (res && res.found) {
                const hitOff = Math.max(0, Number(res.offset) || 0);
                const hitLen = Math.max(1, Number(res.length) || 1);
                const didWrap = Boolean(res.wrapped || manualWrap);
                searchState.matchOffset = hitOff;
                searchState.matchLength = hitLen;
                searchState.wrapped = didWrap;
                searchState.isError = false;
                searchState.statusText = t(
                    didWrap ? 'hexed_find_found_wrapped' : 'hexed_find_found',
                    { offset: `0x${_thvHexFormatOffset(hitOff)}`, len: hitLen }
                );
                sealPendingNibble();
                selectionAnchor = -1;
                if (hitOff >= currentOffset && hitOff < currentOffset + chunkBytes.length) {
                    cursorOffset = hitOff;
                    refreshMatchHighlightsOnPage();
                    syncCursorHighlight(true);
                } else {
                    await loadChunk(pageStartFor(hitOff), { targetCursor: hitOff, scrollCursor: true });
                }
            } else {
                searchState.matchOffset = -1;
                searchState.matchLength = 0;
                searchState.statusText = t('hexed_find_not_found');
                searchState.isError = false;
                refreshMatchHighlightsOnPage();
            }
            syncChrome();
        } catch (err) {
            if (isStale() || mySearchSeq !== searchSeq) return;
            searchState.searching = false;
            searchState.matchOffset = -1;
            searchState.matchLength = 0;
            searchState.isError = true;
            searchState.statusText = (err && err.message) ? String(err.message) : t('hexed_find_error');
            refreshMatchHighlightsOnPage();
            syncChrome();
        }
    };

    const readOriginalByteRange = async (startOff, count) => {
        if (count <= 0 || startOff < 0 || startOff + count > totalSize) return null;
        if (startOff >= currentOffset && startOff + count <= currentOffset + chunkBytes.length) {
            return chunkBytes.slice(startOff - currentOffset, startOff - currentOffset + count);
        }
        const out = new Uint8Array(count);
        let pos = startOff;
        let remaining = count;
        while (remaining > 0) {
            const reqLen = Math.max(16, Math.min(_THV_HEX_MAX_COPY_BYTES, remaining));
            const res = await api.readHexChunk({
                target,
                offset: pos,
                length: reqLen
            });
            if (isStale()) return null;
            const rawArr = Array.isArray(res && res.bytes) ? res.bytes : [];
            if (rawArr.length === 0) break;
            const take = Math.min(remaining, rawArr.length);
            for (let i = 0; i < take; i++) {
                out[(pos - startOff) + i] = Number(rawArr[i]) & 0xFF;
            }
            pos += take;
            remaining -= take;
        }
        if (remaining > 0) return null;
        return out;
    };

    const readEffectiveByteRange = async (startOff, count) => {
        const raw = await readOriginalByteRange(startOff, count);
        if (!raw) return null;
        for (let i = 0; i < raw.length; i++) {
            const absOff = startOff + i;
            if (patches.has(absOff)) {
                raw[i] = patches.get(absOff) & 0xFF;
            }
        }
        return raw;
    };

    const copyCurrentSelection = async (formatOverride = null) => {
        if (totalSize <= 0 || cursorOffset < 0) return;
        const mode = (formatOverride === 'ascii' || formatOverride === 'hex') ? formatOverride : activePane;
        let start = cursorOffset;
        let end = cursorOffset;
        if (hasMultiSelection()) {
            start = Math.min(selectionAnchor, cursorOffset);
            end = Math.max(selectionAnchor, cursorOffset);
        } else if (isInMatchRange(cursorOffset) && searchState.matchLength > 1) {
            start = searchState.matchOffset;
            end = Math.min(totalSize - 1, searchState.matchOffset + searchState.matchLength - 1);
        }

        const fullLen = end - start + 1;
        const truncated = fullLen > _THV_HEX_MAX_COPY_BYTES;
        const copyLen = Math.min(fullLen, _THV_HEX_MAX_COPY_BYTES);
        let bytes = null;
        try {
            bytes = await readEffectiveByteRange(start, copyLen);
        } catch (_) {
            bytes = null;
        }
        if (!bytes || bytes.length === 0 || isStale()) return;

        const hexParts = new Array(bytes.length);
        const ascParts = new Array(bytes.length);
        for (let i = 0; i < bytes.length; i++) {
            const b = bytes[i];
            hexParts[i] = _THV_HEX_DIGITS[b];
            ascParts[i] = _THV_HEX_ASCII[b];
        }
        const textHex = hexParts.join(' ');
        const textAscii = ascParts.join('');
        _thvHexInternalClipboard = {
            bytes: new Uint8Array(bytes),
            textHex,
            textAscii,
            pane: mode
        };

        const out = mode === 'ascii' ? textAscii : textHex;
        if (await _thvCopyToClipboard(out)) {
            if (truncated) {
                showNotification(
                    t('hexed_copied_range_trunc_toast', {
                        count: _thvFormatCount(bytes.length),
                        limit: formatBytes(_THV_HEX_MAX_COPY_BYTES)
                    }),
                    'info',
                    2600
                );
            } else if (bytes.length > 1) {
                showNotification(
                    t('hexed_copied_range_toast', {
                        count: _thvFormatCount(bytes.length),
                        mode: mode === 'ascii' ? t('hexed_pane_ascii') : t('hexed_pane_hex')
                    }),
                    'success',
                    1800
                );
            } else {
                showNotification(t('hexed_copied_toast', { value: out }), 'success', 1800);
            }
        }
    };

    const pasteFromClipboard = async (rawTextOverride = undefined) => {
        if (inst.disposed || !inst.loaded || totalSize <= 0 || cursorOffset < 0 || pasteInProgress) return;
        if (isEffectiveReadOnly() || inst.saving) {
            if (!inst.saving) showNotification(t('hexed_err_readonly'), 'info', 1800);
            return;
        }
        pasteInProgress = true;
        try {
            const rawText = rawTextOverride !== undefined ? rawTextOverride : await _thvReadClipboardText();
            if (isStale() || inst.saving || isEffectiveReadOnly()) return;

            const parsed = _thvHexParseClipboardBytes(rawText, activePane);
            if (!parsed.ok) {
                const params = parsed.errorKey === 'hexed_paste_too_large'
                    ? { limit: formatBytes(_THV_HEX_MAX_COPY_BYTES) }
                    : {};
                showNotification(t(parsed.errorKey, params), 'warning', 2800);
                return;
            }
            const pastedBytes = parsed.bytes;
            const sel = getSelectionRange();
            if (!sel) return;
            const selLen = sel.end - sel.start + 1;
            let targetStart = cursorOffset;

            if (selLen > 1) {
                if (pastedBytes.length !== selLen) {
                    showNotification(
                        t('hexed_paste_size_mismatch', {
                            clip: _thvFormatCount(pastedBytes.length),
                            sel: _thvFormatCount(selLen)
                        }),
                        'warning',
                        3200
                    );
                    return;
                }
                targetStart = sel.start;
            } else if (targetStart + pastedBytes.length > totalSize) {
                showNotification(
                    t('hexed_paste_oob', {
                        clip: _thvFormatCount(pastedBytes.length),
                        avail: _thvFormatCount(totalSize - targetStart)
                    }),
                    'warning',
                    3200
                );
                return;
            }

            sealPendingNibble();
            let origSlice = null;
            try {
                origSlice = await readOriginalByteRange(targetStart, pastedBytes.length);
            } catch (_) {
                origSlice = null;
            }
            if (!origSlice || isStale() || inst.saving || isEffectiveReadOnly()) return;

            const changes = [];
            for (let i = 0; i < pastedBytes.length; i++) {
                const absOff = targetStart + i;
                const orig = origBytes.has(absOff) ? origBytes.get(absOff) : origSlice[i];
                const prev = patches.has(absOff) ? patches.get(absOff) : orig;
                const next = pastedBytes[i] & 0xFF;
                if (prev !== next) {
                    changes.push({ offset: absOff, prev, next, orig });
                }
            }

            const prevCursor = cursorOffset;
            if (selLen === 1 && pastedBytes.length > 1) {
                selectionAnchor = targetStart;
                cursorOffset = targetStart + pastedBytes.length - 1;
            }

            if (changes.length > 0) {
                _thvHexPushHistory(undoStack, {
                    changes,
                    cursorBefore: prevCursor,
                    cursorAfter: cursorOffset,
                    paneBefore: activePane,
                    paneAfter: activePane,
                    pendingNibble: false
                });
                redoStack.length = 0;
                for (let i = 0; i < changes.length; i++) {
                    setBytePatch(changes[i].offset, changes[i].next, changes[i].orig);
                }
                inst.mutationRev += 1;
            }

            syncCursorHighlight(false);
            syncChrome();
            if (hexDiffOpen) renderHexDiff();
            showNotification(
                t('hexed_pasted_bytes', {
                    count: _thvFormatCount(pastedBytes.length),
                    offset: `0x${_thvHexFormatOffset(targetStart)}`
                }),
                'success',
                2200
            );
        } finally {
            pasteInProgress = false;
        }
    };

    const showHexContextMenu = (clientX, clientY) => {
        if (inst.disposed || !inst.loaded || totalSize <= 0 || cursorOffset < 0) return;
        const ro = isEffectiveReadOnly() || Boolean(inst.saving);
        const items = [
            {
                label: t('hexed_ctx_copy_hex'),
                icon: 'copy',
                shortcut: activePane === 'hex' ? 'Ctrl+C' : 'Ctrl+Shift+C',
                onClick: () => copyCurrentSelection('hex')
            },
            {
                label: t('hexed_ctx_copy_ascii'),
                icon: 'copy',
                shortcut: activePane === 'ascii' ? 'Ctrl+C' : 'Ctrl+Shift+C',
                onClick: () => copyCurrentSelection('ascii')
            },
            { type: 'separator' },
            {
                label: t('hexed_ctx_paste_overwrite'),
                icon: 'paste',
                shortcut: 'Ctrl+V',
                disabled: ro,
                onClick: () => pasteFromClipboard()
            }
        ];
        if (hasMultiSelection()) {
            items.push({ type: 'separator' });
            items.push({
                label: t('hexed_ctx_clear_sel'),
                shortcut: 'Esc',
                onClick: () => {
                    selectionAnchor = -1;
                    syncCursorHighlight(false);
                    syncChrome();
                    if (gridEl) gridEl.focus({ preventScroll: true });
                }
            });
        }
        if (document.getElementById('contextMenu')) {
            showContextMenu(clientX, clientY, items);
        } else {
            _thvOpenPopoverMenu({
                ownerInst: inst,
                hostEl: rootEl,
                x: clientX,
                y: clientY,
                entries: items,
                refocusEl: gridEl
            });
        }
    };

    // Toolbar event listeners
    if (saveBtn) saveBtn.addEventListener('click', () => requestSaveInPlace());
    if (saveAsBtn) saveAsBtn.addEventListener('click', () => requestSaveAs());
    if (hexDiffBtn) hexDiffBtn.addEventListener('click', () => setHexDiffOpen(!hexDiffOpen, { focusTarget: true }));
    if (hexDiffBackBtn) hexDiffBackBtn.addEventListener('click', () => setHexDiffOpen(false, { focusTarget: true }));
    if (hexDiffRevAllBtn) {
        hexDiffRevAllBtn.addEventListener('click', () => {
            revertAllBytes();
            if (hexDiffOpen) renderHexDiff();
        });
    }
    if (hexDiffBodyEl) {
        hexDiffBodyEl.addEventListener('click', async (e) => {
            const revBtn = e.target && e.target.closest ? e.target.closest('[data-hdiff-rev]') : null;
            if (revBtn) {
                e.stopPropagation();
                const base = Number.parseInt(revBtn.getAttribute('data-hdiff-rev'), 10);
                if (Number.isInteger(base) && base >= 0) revertRowBytes(base);
                return;
            }
            const jumpEl = e.target && e.target.closest ? e.target.closest('[data-hdiff-jump]') : null;
            if (jumpEl) {
                const off = Number.parseInt(jumpEl.getAttribute('data-hdiff-jump'), 10);
                if (Number.isInteger(off) && off >= 0) {
                    setHexDiffOpen(false, { focusTarget: false });
                    await moveCursorTo(off, { scroll: true, resetNibble: true });
                    syncChrome();
                    if (gridEl) gridEl.focus({ preventScroll: true });
                }
            }
        });
    }
    if (hexDiffViewEl) {
        hexDiffViewEl.addEventListener('keydown', async (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setHexDiffOpen(false, { focusTarget: true });
            } else if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                const low = String(e.key || '').toLowerCase();
                if (low === 's' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    await requestSaveInPlace();
                } else if (low === 'z' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    await applyHistoryBatch(false);
                    if (hexDiffOpen) renderHexDiff();
                } else if (low === 'y' || (low === 'z' && e.shiftKey)) {
                    e.preventDefault();
                    e.stopPropagation();
                    await applyHistoryBatch(true);
                    if (hexDiffOpen) renderHexDiff();
                }
            }
        });
    }
    if (undoBtn) {
        undoBtn.addEventListener('click', async () => {
            await applyHistoryBatch(false);
            if (hexDiffOpen) renderHexDiff();
        });
    }
    if (redoBtn) {
        redoBtn.addEventListener('click', async () => {
            await applyHistoryBatch(true);
            if (hexDiffOpen) renderHexDiff();
        });
    }
    if (revByteBtn) {
        revByteBtn.addEventListener('click', () => {
            revertByteAtCursor();
            if (hexDiffOpen) renderHexDiff();
        });
    }
    if (revAllBtn) {
        revAllBtn.addEventListener('click', () => {
            revertAllBytes();
            if (hexDiffOpen) renderHexDiff();
        });
    }
    if (findToggleBtn) {
        findToggleBtn.addEventListener('click', () => {
            if (searchState.open) closeFindBar(true);
            else openFindBar();
        });
    }
    if (gotoToggleBtn) {
        gotoToggleBtn.addEventListener('click', () => {
            if (gotoOpen) closeGotoBar(true);
            else openGotoBar();
        });
    }
    const preventToolbarFocusLoss = (el) => {
        if (!el) return;
        el.addEventListener('mousedown', (e) => {
            if (e.button === 0) e.preventDefault();
        });
    };
    [paneIndicatorEl, undoBtn, redoBtn, revByteBtn, revAllBtn, lockBtn, saveBtn].forEach(preventToolbarFocusLoss);
    paneSegBtns.forEach((seg) => {
        preventToolbarFocusLoss(seg);
        seg.addEventListener('click', () => {
            const targetPane = seg.getAttribute('data-hexed-pane-seg') === 'ascii' ? 'ascii' : 'hex';
            if (hexDiffOpen) {
                setHexDiffOpen(false, { focusTarget: false });
            }
            if (activePane !== targetPane) {
                sealPendingNibble();
                activePane = targetPane;
                if (gridWrapEl && gridWrapEl.classList.contains('is-narrow')) {
                    gridWrapEl.scrollLeft = 0;
                }
            }
            if (gridEl) gridEl.focus({ preventScroll: true });
            syncCursorHighlight(false);
            syncChrome();
        });
    });
    if (lockBtn) {
        lockBtn.addEventListener('click', () => {
            if (isHardReadOnly()) return;
            sealPendingNibble();
            userReadOnly = !userReadOnly;
            if (gridEl && !hexDiffOpen) gridEl.focus({ preventScroll: true });
            syncCursorHighlight(false);
            syncChrome();
        });
    }

    // Go to Offset bar listeners
    if (gotoGoBtn) gotoGoBtn.addEventListener('click', () => doGoto());
    if (gotoCloseBtn) gotoCloseBtn.addEventListener('click', () => closeGotoBar(true));
    if (gotoInput) {
        gotoInput.addEventListener('input', () => {
            if (gotoErrText) {
                gotoErrText = '';
                syncChrome();
            }
        });
        gotoInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                doGoto();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeGotoBar(true);
            }
        });
    }

    // Find bar listeners
    if (findModeSel) {
        findModeSel.addEventListener('change', () => {
            const val = findModeSel.value;
            searchState.mode = (val === 'ascii' || val === 'utf16le') ? val : 'hex';
            searchState.matchOffset = -1;
            searchState.matchLength = 0;
            searchState.statusText = '';
            searchState.isError = false;
            refreshMatchHighlightsOnPage();
            syncChrome();
            if (findInput) findInput.focus();
        });
    }
    if (findCaseBtn) {
        findCaseBtn.addEventListener('click', () => {
            searchState.caseSensitive = !searchState.caseSensitive;
            syncChrome();
            if (findInput) findInput.focus();
        });
    }
    if (findPrevBtn) findPrevBtn.addEventListener('click', () => runSearch(true));
    if (findNextBtn) findNextBtn.addEventListener('click', () => runSearch(false));
    if (findCloseBtn) findCloseBtn.addEventListener('click', () => closeFindBar(true));
    if (findInput) {
        findInput.addEventListener('input', () => {
            searchState.query = findInput.value;
            if (searchState.isError) {
                searchState.isError = false;
                searchState.statusText = '';
                syncChrome();
            }
        });
        findInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                runSearch(e.shiftKey);
            } else if (e.key === 'F3') {
                e.preventDefault();
                runSearch(e.shiftKey);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeFindBar(true);
            }
        });
    }

    // Pager & selection pill listeners
    if (prevBtn) {
        prevBtn.addEventListener('click', () => {
            if (currentOffset > 0) {
                sealPendingNibble();
                selectionAnchor = -1;
                const targetOff = Math.max(0, currentOffset - _THV_HEX_CHUNK_SIZE);
                loadChunk(targetOff, { targetCursor: targetOff, focusGrid: true });
            }
        });
    }
    if (nextBtn) {
        nextBtn.addEventListener('click', () => {
            if (currentOffset + _THV_HEX_CHUNK_SIZE < totalSize) {
                sealPendingNibble();
                selectionAnchor = -1;
                const targetOff = currentOffset + _THV_HEX_CHUNK_SIZE;
                loadChunk(targetOff, { targetCursor: targetOff, focusGrid: true });
            }
        });
    }
    selCopyBtns.forEach((btn) => {
        preventToolbarFocusLoss(btn);
        btn.addEventListener('click', () => {
            const fmt = btn.getAttribute('data-hexed-sel-copy') === 'ascii' ? 'ascii' : 'hex';
            copyCurrentSelection(fmt);
        });
    });

    // Data Inspector click-to-copy
    if (inspectorEl) {
        inspectorEl.addEventListener('mousedown', (e) => {
            if (e.button === 0 && e.target && e.target.closest && e.target.closest('.hexed-insp-item')) {
                e.preventDefault();
            }
        });
        inspectorEl.addEventListener('click', async (e) => {
            const btn = e.target && e.target.closest ? e.target.closest('.hexed-insp-item') : null;
            if (!btn || inst.disposed) return;
            const valEl = btn.querySelector('[data-insp]');
            const keyEl = btn.querySelector('.hexed-insp-key');
            const val = String(valEl ? valEl.textContent : '').trim();
            if (!val || val === '—') return;
            const label = String(keyEl ? keyEl.textContent : '').trim();
            if (await _thvCopyToClipboard(val)) {
                if (copiedFlashTimers.has(btn)) {
                    clearTimeout(copiedFlashTimers.get(btn));
                }
                btn.classList.remove('is-copied');
                void btn.offsetWidth;
                btn.classList.add('is-copied');
                const timerId = setTimeout(() => {
                    copiedFlashTimers.delete(btn);
                    btn.classList.remove('is-copied');
                }, 850);
                copiedFlashTimers.set(btn, timerId);
                showNotification(t('hexed_insp_copied', { label, value: val }), 'success', 1800);
            }
        });
    }

    // Delegated cell pointer & multi-byte drag selection (Left, Shift+Left, Right-drag)
    const resolveDragOffsetFromPoint = (clientX, clientY, preferredPane) => {
        if (!gridEl || chunkBytes.length === 0) return -1;
        const hit = document.elementFromPoint(clientX, clientY);
        if (hit && gridEl.contains(hit) && typeof hit.closest === 'function') {
            const hHit = hit.closest('[data-hex-idx]');
            if (hHit) return currentOffset + Number(hHit.getAttribute('data-hex-idx'));
            const aHit = hit.closest('[data-asc-idx]');
            if (aHit) return currentOffset + Number(aHit.getAttribute('data-asc-idx'));
        }
        const rows = gridEl.children;
        const rowCount = rows.length;
        if (rowCount === 0) return -1;
        const firstRect = rows[0].getBoundingClientRect();
        const rowH = firstRect.height > 0 ? firstRect.height : 20;
        const rowIdx = Math.max(0, Math.min(rowCount - 1, Math.floor((clientY - firstRect.top) / rowH)));
        const rowEl = rows[rowIdx];
        if (!rowEl) return -1;
        const selector = preferredPane === 'ascii' ? '[data-asc-idx]' : '[data-hex-idx]';
        const attr = preferredPane === 'ascii' ? 'data-asc-idx' : 'data-hex-idx';
        const cells = rowEl.querySelectorAll(selector);
        if (!cells || cells.length === 0) return -1;
        const firstCellRect = cells[0].getBoundingClientRect();
        if (clientX <= firstCellRect.left) {
            return currentOffset + Number(cells[0].getAttribute(attr));
        }
        const lastCell = cells[cells.length - 1];
        const lastCellRect = lastCell.getBoundingClientRect();
        if (clientX >= lastCellRect.right) {
            return currentOffset + Number(lastCell.getAttribute(attr));
        }
        let bestIdx = Number(cells[0].getAttribute(attr));
        let bestDist = Infinity;
        for (let i = 0; i < cells.length; i++) {
            const r = cells[i].getBoundingClientRect();
            const cx = (r.left + r.right) * 0.5;
            const d = Math.abs(clientX - cx);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = Number(cells[i].getAttribute(attr));
            }
        }
        return currentOffset + bestIdx;
    };

    const applyDragPointer = (clientX, clientY) => {
        if (!dragState || inst.disposed) return;
        dragState.lastClientX = clientX;
        dragState.lastClientY = clientY;
        const off = resolveDragOffsetFromPoint(clientX, clientY, dragState.pane);
        const distMoved = Math.hypot(clientX - dragState.startX, clientY - dragState.startY) > 4;
        if (!dragState.moved && (distMoved || (off >= 0 && off !== dragState.anchor))) {
            dragState.moved = true;
            if (dragState.button === 2) {
                activePane = dragState.pane;
                selectionAnchor = dragState.anchor;
                cursorOffset = off >= 0 ? off : dragState.anchor;
                syncCursorHighlight(false);
                return;
            }
        }
        if (off >= 0 && off !== cursorOffset && (dragState.button === 0 || dragState.moved)) {
            if (selectionAnchor < 0) selectionAnchor = dragState.anchor;
            cursorOffset = off;
            syncCursorHighlight(false);
        }
    };

    const stopDragAutoScroll = () => {
        if (dragAutoScrollRaf !== null) {
            cancelAnimationFrame(dragAutoScrollRaf);
            dragAutoScrollRaf = null;
        }
    };

    const stepDragAutoScroll = () => {
        dragAutoScrollRaf = null;
        if (!dragState || inst.disposed || !gridWrapEl) return;
        const rect = gridWrapEl.getBoundingClientRect();
        const edge = 24;
        let delta = 0;
        if (dragState.lastClientY < rect.top + edge) {
            const factor = Math.min(1, (rect.top + edge - dragState.lastClientY) / 36);
            delta = -Math.max(4, Math.round(18 * factor));
        } else if (dragState.lastClientY > rect.bottom - edge) {
            const factor = Math.min(1, (dragState.lastClientY - (rect.bottom - edge)) / 36);
            delta = Math.max(4, Math.round(18 * factor));
        }
        if (delta !== 0) {
            const prevTop = gridWrapEl.scrollTop;
            gridWrapEl.scrollTop = prevTop + delta;
            if (gridWrapEl.scrollTop !== prevTop) {
                applyDragPointer(dragState.lastClientX, dragState.lastClientY);
            }
            dragAutoScrollRaf = requestAnimationFrame(stepDragAutoScroll);
        }
    };

    const armSuppressContextMenu = () => {
        suppressNextContextMenu = true;
        if (suppressCtxTimer !== null) clearTimeout(suppressCtxTimer);
        suppressCtxTimer = setTimeout(() => {
            suppressNextContextMenu = false;
            suppressCtxTimer = null;
        }, 450);
    };

    const finishDrag = (releasedButton = null) => {
        if (!dragState) return;
        if (releasedButton !== null && dragState.button !== releasedButton) return;
        const ended = dragState;
        dragState = null;
        stopDragAutoScroll();
        if (ended.button === 2 && ended.moved) {
            armSuppressContextMenu();
        }
        syncChrome();
    };

    const onWindowMouseMove = (e) => {
        if (!dragState || inst.disposed) return;
        applyDragPointer(e.clientX, e.clientY);
        if (gridWrapEl && dragAutoScrollRaf === null) {
            const rect = gridWrapEl.getBoundingClientRect();
            if (e.clientY < rect.top + 24 || e.clientY > rect.bottom - 24) {
                dragAutoScrollRaf = requestAnimationFrame(stepDragAutoScroll);
            }
        }
    };

    const onWindowMouseUp = (e) => {
        if (!dragState) return;
        finishDrag(e.button);
    };

    const onWindowBlur = () => {
        if (dragState) finishDrag(null);
    };

    const onWindowContextMenuCapture = (e) => {
        if (suppressNextContextMenu || (dragState && dragState.button === 2 && dragState.moved)) {
            suppressNextContextMenu = false;
            if (suppressCtxTimer !== null) {
                clearTimeout(suppressCtxTimer);
                suppressCtxTimer = null;
            }
            e.preventDefault();
            e.stopPropagation();
        }
    };

    let gridResizeObs = null;
    if (gridWrapEl && typeof ResizeObserver === 'function') {
        gridResizeObs = new ResizeObserver(() => {
            syncNarrowLayout();
        });
        gridResizeObs.observe(gridWrapEl);
    }
    requestAnimationFrame(() => {
        if (!inst.disposed) syncNarrowLayout();
    });

    window.addEventListener('mousemove', onWindowMouseMove);
    window.addEventListener('mouseup', onWindowMouseUp);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('contextmenu', onWindowContextMenuCapture, true);

    inst.onDispose = () => {
        dragState = null;
        stopDragAutoScroll();
        if (gridResizeObs) {
            try { gridResizeObs.disconnect(); } catch (_) {}
            gridResizeObs = null;
        }
        if (suppressCtxTimer !== null) {
            clearTimeout(suppressCtxTimer);
            suppressCtxTimer = null;
        }
        copiedFlashTimers.forEach((timerId) => clearTimeout(timerId));
        copiedFlashTimers.clear();
        window.removeEventListener('mousemove', onWindowMouseMove);
        window.removeEventListener('mouseup', onWindowMouseUp);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('contextmenu', onWindowContextMenuCapture, true);
    };

    if (gridEl) {
        gridEl.addEventListener('focus', syncGridFocusUi);
        gridEl.addEventListener('blur', syncGridFocusUi);
        gridEl.addEventListener('mousedown', (e) => {
            if (e.button !== 0 && e.button !== 2) return;
            if (inst.disposed || !inst.loaded || totalSize <= 0) return;
            const tEl = e.target;
            if (!tEl || typeof tEl.closest !== 'function') return;
            const hCell = tEl.closest('[data-hex-idx]');
            const aCell = !hCell ? tEl.closest('[data-asc-idx]') : null;
            if (!hCell && !aCell) return;

            const clickedPane = hCell ? 'hex' : 'ascii';
            const clickedOff = currentOffset + Number((hCell || aCell).getAttribute(hCell ? 'data-hex-idx' : 'data-asc-idx'));
            e.preventDefault();
            hideAllPopups();
            _thvClosePopover(inst);
            sealPendingNibble();

            if (e.button === 0) {
                activePane = clickedPane;
                if (e.shiftKey) {
                    if (selectionAnchor < 0 || selectionAnchor >= totalSize) {
                        selectionAnchor = cursorOffset >= 0 ? cursorOffset : clickedOff;
                    }
                    cursorOffset = clickedOff;
                    dragState = {
                        button: 0,
                        pane: clickedPane,
                        anchor: selectionAnchor,
                        startX: e.clientX,
                        startY: e.clientY,
                        moved: false,
                        lastClientX: e.clientX,
                        lastClientY: e.clientY
                    };
                } else {
                    selectionAnchor = clickedOff;
                    cursorOffset = clickedOff;
                    dragState = {
                        button: 0,
                        pane: clickedPane,
                        anchor: clickedOff,
                        startX: e.clientX,
                        startY: e.clientY,
                        moved: false,
                        lastClientX: e.clientX,
                        lastClientY: e.clientY
                    };
                }
                syncCursorHighlight(false);
                syncChrome();
                gridEl.focus({ preventScroll: true });
                return;
            }

            // Right button (e.button === 2): start drag-selection while preserving existing multi-byte selection on plain click
            const insideExisting = hasMultiSelection() && isInSelectionRange(clickedOff);
            dragState = {
                button: 2,
                pane: clickedPane,
                anchor: clickedOff,
                startX: e.clientX,
                startY: e.clientY,
                moved: false,
                lastClientX: e.clientX,
                lastClientY: e.clientY
            };
            if (!insideExisting) {
                activePane = clickedPane;
                selectionAnchor = clickedOff;
                cursorOffset = clickedOff;
                syncCursorHighlight(false);
                syncChrome();
            }
            gridEl.focus({ preventScroll: true });
        });

        gridEl.addEventListener('contextmenu', (e) => {
            if (suppressNextContextMenu || (dragState && dragState.button === 2 && dragState.moved)) {
                suppressNextContextMenu = false;
                if (suppressCtxTimer !== null) {
                    clearTimeout(suppressCtxTimer);
                    suppressCtxTimer = null;
                }
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            if (inst.disposed || !inst.loaded || totalSize <= 0 || cursorOffset < 0) return;
            showHexContextMenu(e.clientX, e.clientY);
        });

        gridEl.addEventListener('paste', async (e) => {
            if (inst.disposed || !inst.loaded) return;
            e.preventDefault();
            e.stopPropagation();
            if (performance.now() - lastCtrlVPasteTs < 120) return;
            const txt = e.clipboardData ? e.clipboardData.getData('text/plain') : undefined;
            await pasteFromClipboard(txt);
        });

        gridEl.addEventListener('keydown', async (e) => {
            if (inst.disposed || !inst.loaded) return;
            const ctrl = e.ctrlKey || e.metaKey;
            const key = String(e.key || '');
            const lower = key.toLowerCase();

            if (ctrl && !e.altKey) {
                if (lower === 's' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    await requestSaveInPlace();
                    return;
                }
                if (lower === 'z' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    await applyHistoryBatch(false);
                    return;
                }
                if (lower === 'y' || (lower === 'z' && e.shiftKey)) {
                    e.preventDefault();
                    e.stopPropagation();
                    await applyHistoryBatch(true);
                    return;
                }
                if (lower === 'f' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    openFindBar();
                    return;
                }
                if (lower === 'g' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    openGotoBar();
                    return;
                }
                if (lower === 'c') {
                    e.preventDefault();
                    e.stopPropagation();
                    const fmt = e.shiftKey ? (activePane === 'ascii' ? 'hex' : 'ascii') : null;
                    await copyCurrentSelection(fmt);
                    return;
                }
                if (lower === 'v' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    lastCtrlVPasteTs = performance.now();
                    await pasteFromClipboard();
                    return;
                }
                if (key === 'Home') {
                    e.preventDefault();
                    await moveCursorTo(0, { extendSelection: e.shiftKey });
                    syncChrome();
                    return;
                }
                if (key === 'End' && totalSize > 0) {
                    e.preventDefault();
                    await moveCursorTo(totalSize - 1, { extendSelection: e.shiftKey });
                    syncChrome();
                    return;
                }
                return;
            }

            if (e.altKey) return;

            if (key === 'F3') {
                e.preventDefault();
                if (searchState.query) await runSearch(e.shiftKey);
                else openFindBar();
                return;
            }
            if (key === 'Tab') {
                e.preventDefault();
                sealPendingNibble();
                activePane = activePane === 'hex' ? 'ascii' : 'hex';
                if (gridWrapEl && gridWrapEl.classList.contains('is-narrow')) {
                    gridWrapEl.scrollLeft = 0;
                }
                syncCursorHighlight(false);
                syncChrome();
                return;
            }
            if (key === 'Escape') {
                if (nibblePos === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    sealPendingNibble();
                    syncCursorHighlight(false);
                } else if (hasMultiSelection()) {
                    e.preventDefault();
                    e.stopPropagation();
                    selectionAnchor = -1;
                    syncCursorHighlight(false);
                    syncChrome();
                } else if (searchState.open) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeFindBar(true);
                } else if (gotoOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeGotoBar(true);
                }
                return;
            }

            if (totalSize <= 0 || cursorOffset < 0) return;

            if (key === 'ArrowLeft') {
                e.preventDefault();
                await moveCursorTo(cursorOffset - 1, { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'ArrowRight') {
                e.preventDefault();
                await moveCursorTo(cursorOffset + 1, { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'ArrowUp') {
                e.preventDefault();
                await moveCursorTo(cursorOffset - _THV_HEX_BYTES_PER_ROW, { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'ArrowDown') {
                e.preventDefault();
                await moveCursorTo(cursorOffset + _THV_HEX_BYTES_PER_ROW, { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'Home') {
                e.preventDefault();
                await moveCursorTo(Math.floor(cursorOffset / _THV_HEX_BYTES_PER_ROW) * _THV_HEX_BYTES_PER_ROW, { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'End') {
                e.preventDefault();
                const rowEnd = Math.floor(cursorOffset / _THV_HEX_BYTES_PER_ROW) * _THV_HEX_BYTES_PER_ROW + (_THV_HEX_BYTES_PER_ROW - 1);
                await moveCursorTo(Math.min(totalSize - 1, rowEnd), { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'PageUp') {
                e.preventDefault();
                await moveCursorTo(cursorOffset - _THV_HEX_CHUNK_SIZE, { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'PageDown') {
                e.preventDefault();
                await moveCursorTo(cursorOffset + _THV_HEX_CHUNK_SIZE, { extendSelection: e.shiftKey });
                return;
            }
            if (key === 'Backspace') {
                e.preventDefault();
                selectionAnchor = -1;
                if (activePane === 'hex' && nibblePos === 1) {
                    nibblePos = 0;
                    const top = undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
                    if (top && top.pendingNibble) {
                        if (top.changes.length === 1 && top.changes[0].prev === top.changes[0].next) {
                            undoStack.pop();
                            syncCursorHighlight(false);
                            syncChrome();
                        } else {
                            await applyHistoryBatch(false);
                        }
                    } else {
                        syncCursorHighlight(false);
                    }
                } else {
                    await moveCursorTo(cursorOffset - 1);
                }
                return;
            }

            if (activePane === 'hex') {
                const nib = _thvHexNibbleValue(key);
                if (nib >= 0) {
                    e.preventDefault();
                    if (isEffectiveReadOnly() || inst.saving) {
                        if (!inst.saving) showNotification(t('hexed_err_readonly'), 'info', 1800);
                        return;
                    }
                    selectionAnchor = -1;
                    const curByte = getEffectiveByte(cursorOffset);
                    if (curByte === null) return;
                    if (nibblePos === 0) {
                        const updated = (nib << 4) | (curByte & 0x0F);
                        nibblePos = 1;
                        applySingleByteEdit(cursorOffset, updated, { markPendingNibble: true, nextCursor: cursorOffset });
                        syncCursorHighlight(false);
                    } else {
                        const updated = (curByte & 0xF0) | nib;
                        const advanceTo = cursorOffset + 1 < totalSize ? cursorOffset + 1 : cursorOffset;
                        nibblePos = 0;
                        applySingleByteEdit(cursorOffset, updated, { coalesceHighNibble: true, nextCursor: advanceTo });
                        if (advanceTo !== cursorOffset) {
                            await moveCursorTo(advanceTo, { scroll: true, resetNibble: false });
                        } else {
                            syncCursorHighlight(false);
                        }
                    }
                }
            } else if (key.length === 1) {
                const code = key.charCodeAt(0);
                if (code >= 0x20 && code <= 0x7E) {
                    e.preventDefault();
                    if (isEffectiveReadOnly() || inst.saving) {
                        if (!inst.saving) showNotification(t('hexed_err_readonly'), 'info', 1800);
                        return;
                    }
                    selectionAnchor = -1;
                    const advanceTo = cursorOffset + 1 < totalSize ? cursorOffset + 1 : cursorOffset;
                    applySingleByteEdit(cursorOffset, code, { nextCursor: advanceTo });
                    if (advanceTo !== cursorOffset) {
                        await moveCursorTo(advanceTo, { scroll: true, resetNibble: false });
                    } else {
                        syncCursorHighlight(false);
                    }
                }
            }
        });
    }

    if (isPip) {
        const pipHost = (mountEl.closest && mountEl.closest('.pip-window, .pip-host-body'))
            || (document.body && document.body.classList.contains('ame-pip-host') ? document : null);
        if (pipHost) {
            const onPipKeyDown = (e) => {
                if (e.defaultPrevented || inst.disposed || !inst.loaded || _thvIsMountHidden(mountEl)) return;
                const ctrl = e.ctrlKey || e.metaKey;
                if (ctrl && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 's') {
                    e.preventDefault();
                    e.stopPropagation();
                    requestSaveInPlace();
                }
            };
            pipHost.addEventListener('keydown', onPipKeyDown);
            inst.pipKeyHost = pipHost;
            inst.pipKeyHandler = onPipKeyDown;
        }
    }

    refreshTooltips(mountEl);
    await loadChunk(currentOffset, { targetCursor: cursorOffset });
}

/* ==========================================================================
   PLUGGABLE VIEWER REGISTRY REGISTRATION ('text', 'hex')
   ========================================================================== */

export function registerTextHexViewers() {
    registerViewer({
        id: 'text',
        priority: 8,
        labelKey: 'viewer_label_text',
        inspectAsSelectable: true,
        canHandle(entry, pane) {
            if (!entry || entry.isDir) return false;
            if (pane && isBagLocation(pane.location)) return false;
            const ft = String(entry.fileType || '').toUpperCase();
            return _THV_TEXT_TYPES.has(ft) || _thvHasExt(TEXT_EXTENSIONS, _thvExtNoDot(entry.name));
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            return _thvRenderTextViewer(pane, entry, mountEl, opts);
        },
        cleanup: cleanupTextHexInspector,
        getRowIconKey() {
            return 'text';
        },
        onDoubleClick(pane) {
            return _thvOpenInspectorForEntry(pane);
        }
    });

    registerViewer({
        id: 'hex',
        priority: 1,
        labelKey: 'viewer_label_hex',
        inspectAsSelectable: true,
        canHandle() {
            return false;
        },
        renderInspector(pane, entry, mountEl, opts = {}) {
            _thvRenderHexViewer(pane, entry, mountEl, opts);
            return () => cleanupTextHexInspector(mountEl);
        },
        cleanup: cleanupTextHexInspector,
        getRowIconKey() {
            return 'hex';
        }
    });
}
