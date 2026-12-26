/**
 * Advanced MIX Editor — Configurable Keyboard Shortcuts Registry, Matcher & Sync
 * Persisted cleanly via Advanced-MIX-Editor.ini [Shortcuts] through state.shortcuts.
 */

import { state, savePersistedState } from './state.js';
import { t } from '../i18n/index.js';

export const HOTKEY_SECTIONS = Object.freeze([
    Object.freeze({ id: 'tabs', labelKey: 'hk_sec_tabs' }),
    Object.freeze({ id: 'files', labelKey: 'hk_sec_files' }),
    Object.freeze({ id: 'edit', labelKey: 'hk_sec_edit' }),
    Object.freeze({ id: 'navigation', labelKey: 'hk_sec_nav' }),
    Object.freeze({ id: 'viewers', labelKey: 'hk_sec_viewers' })
]);

export const HOTKEY_DEFINITIONS = Object.freeze([
    // Tabs & Windows
    Object.freeze({ id: 'new-tab', section: 'tabs', labelKey: 'dlg_sc_new_tab', defaultCombo: 'Ctrl+T' }),
    Object.freeze({ id: 'reopen-tab', section: 'tabs', labelKey: 'dlg_sc_reopen_tab', defaultCombo: 'Ctrl+Shift+T' }),
    Object.freeze({ id: 'close-tab', section: 'tabs', labelKey: 'dlg_sc_close_tab', defaultCombo: 'Ctrl+W', fallbackCombos: Object.freeze(['Ctrl+F4']) }),
    Object.freeze({ id: 'next-tab', section: 'tabs', labelKey: 'hk_act_next_tab', defaultCombo: 'Ctrl+Tab' }),
    Object.freeze({ id: 'prev-tab', section: 'tabs', labelKey: 'hk_act_prev_tab', defaultCombo: 'Ctrl+Shift+Tab' }),
    Object.freeze({ id: 'new-window', section: 'tabs', labelKey: 'hk_act_new_window', defaultCombo: 'Ctrl+Alt+N' }),
    Object.freeze({ id: 'toggle-split', section: 'tabs', labelKey: 'dlg_sc_toggle_split', defaultCombo: 'Ctrl+Backslash' }),
    Object.freeze({ id: 'toggle-inspector', section: 'tabs', labelKey: 'dlg_sc_inspector', defaultCombo: 'Ctrl+I' }),
    Object.freeze({ id: 'toggle-tasks', section: 'tabs', labelKey: 'dlg_sc_tasks', defaultCombo: 'Ctrl+Shift+J' }),
    Object.freeze({ id: 'preferences', section: 'tabs', labelKey: 'dlg_sc_preferences', defaultCombo: 'Ctrl+Comma' }),
    Object.freeze({ id: 'shortcuts', section: 'tabs', labelKey: 'hk_act_shortcuts', defaultCombo: 'F1' }),

    // File & Archives
    Object.freeze({ id: 'open-mix', section: 'files', labelKey: 'dlg_sc_open_mix', defaultCombo: 'Ctrl+O' }),
    Object.freeze({ id: 'open-folder', section: 'files', labelKey: 'dlg_sc_open_folder', defaultCombo: 'Ctrl+Shift+O' }),
    Object.freeze({ id: 'new-mix', section: 'files', labelKey: 'dlg_sc_new_mix', defaultCombo: 'Ctrl+N' }),
    Object.freeze({ id: 'new-folder', section: 'files', labelKey: 'dlg_sc_new_folder', defaultCombo: 'Ctrl+Shift+N' }),
    Object.freeze({ id: 'save-viewer', section: 'files', labelKey: 'hk_act_save_viewer', defaultCombo: 'Ctrl+S' }),
    Object.freeze({ id: 'mix-properties', section: 'files', labelKey: 'dlg_sc_mix_props', defaultCombo: 'Alt+Enter' }),

    // Edit & Selection
    Object.freeze({ id: 'copy', section: 'edit', labelKey: 'dlg_sc_copy', defaultCombo: 'Ctrl+C' }),
    Object.freeze({ id: 'cut', section: 'edit', labelKey: 'dlg_sc_cut', defaultCombo: 'Ctrl+X' }),
    Object.freeze({ id: 'paste', section: 'edit', labelKey: 'dlg_sc_paste', defaultCombo: 'Ctrl+V' }),
    Object.freeze({ id: 'duplicate', section: 'edit', labelKey: 'dlg_sc_duplicate', defaultCombo: 'Ctrl+D' }),
    Object.freeze({ id: 'rename', section: 'edit', labelKey: 'dlg_sc_rename', defaultCombo: 'F2' }),
    Object.freeze({ id: 'delete', section: 'edit', labelKey: 'dlg_sc_delete', defaultCombo: 'Delete' }),
    Object.freeze({ id: 'delete-silent', section: 'edit', labelKey: 'dlg_sc_delete_silent', defaultCombo: 'Shift+Delete' }),
    Object.freeze({ id: 'select-all', section: 'edit', labelKey: 'hk_act_select_all', defaultCombo: 'Ctrl+A' }),
    Object.freeze({ id: 'deselect-all', section: 'edit', labelKey: 'hk_act_deselect_all', defaultCombo: 'Escape' }),

    // Navigation & View
    Object.freeze({ id: 'open-search', section: 'navigation', labelKey: 'dlg_sc_search_tab', defaultCombo: 'Ctrl+Shift+F' }),
    Object.freeze({ id: 'focus-filter', section: 'navigation', labelKey: 'dlg_sc_filter_pane', defaultCombo: 'Ctrl+F' }),
    Object.freeze({ id: 'edit-path', section: 'navigation', labelKey: 'hk_act_edit_path', defaultCombo: 'Ctrl+L' }),
    Object.freeze({ id: 'reload-pane', section: 'navigation', labelKey: 'dlg_sc_reload_pane', defaultCombo: 'F5' }),
    Object.freeze({ id: 'reload-all', section: 'navigation', labelKey: 'hk_act_reload_all', defaultCombo: 'Ctrl+F5' }),
    Object.freeze({ id: 'nav-back', section: 'navigation', labelKey: 'hk_act_nav_back', defaultCombo: 'Alt+ArrowLeft', fallbackCombos: Object.freeze(['MouseBack', 'BrowserBack']) }),
    Object.freeze({ id: 'nav-forward', section: 'navigation', labelKey: 'hk_act_nav_forward', defaultCombo: 'Alt+ArrowRight', fallbackCombos: Object.freeze(['MouseForward', 'BrowserForward']) }),
    Object.freeze({ id: 'nav-up', section: 'navigation', labelKey: 'dlg_sc_go_up', defaultCombo: 'Backspace' }),

    // Viewers & Playback
    Object.freeze({ id: 'open-palette', section: 'viewers', labelKey: 'hk_act_open_palette', defaultCombo: 'Ctrl+R' }),
    Object.freeze({ id: 'palette-prev', section: 'viewers', labelKey: 'hk_act_palette_prev', defaultCombo: 'Ctrl+[' }),
    Object.freeze({ id: 'palette-next', section: 'viewers', labelKey: 'hk_act_palette_next', defaultCombo: 'Ctrl+]' }),
    Object.freeze({ id: 'viewer-play-pause', section: 'viewers', labelKey: 'hk_act_viewer_play_pause', defaultCombo: 'Space' }),
    Object.freeze({ id: 'viewer-prev-frame', section: 'viewers', labelKey: 'hk_act_viewer_prev_frame', defaultCombo: 'ArrowLeft' }),
    Object.freeze({ id: 'viewer-next-frame', section: 'viewers', labelKey: 'hk_act_viewer_next_frame', defaultCombo: 'ArrowRight' })
]);

const _HK_DEF_MAP = new Map(HOTKEY_DEFINITIONS.map((def) => [def.id, def]));

const _HK_MODIFIER_KEYS = new Set([
    'Control', 'Shift', 'Alt', 'Meta', 'AltGraph',
    'CapsLock', 'NumLock', 'ScrollLock'
]);

const _HK_NON_CHAR_KEYS = new Set([
    'Dead', 'Process', 'Unidentified'
]);

const _HK_KEY_ALIASES = Object.freeze({
    tab: 'Tab',
    enter: 'Enter',
    return: 'Enter',
    ret: 'Enter',
    escape: 'Escape',
    esc: 'Escape',
    space: 'Space',
    spacebar: 'Space',
    backspace: 'Backspace',
    bs: 'Backspace',
    delete: 'Delete',
    del: 'Delete',
    insert: 'Insert',
    ins: 'Insert',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pgup: 'PageUp',
    pagedown: 'PageDown',
    pgdn: 'PageDown',
    pgdown: 'PageDown',
    arrowleft: 'ArrowLeft',
    left: 'ArrowLeft',
    '←': 'ArrowLeft',
    arrowright: 'ArrowRight',
    right: 'ArrowRight',
    '→': 'ArrowRight',
    arrowup: 'ArrowUp',
    up: 'ArrowUp',
    '↑': 'ArrowUp',
    arrowdown: 'ArrowDown',
    down: 'ArrowDown',
    '↓': 'ArrowDown',
    comma: 'Comma',
    ',': 'Comma',
    backslash: 'Backslash',
    '\\': 'Backslash',
    bracketleft: '[',
    '[': '[',
    bracketright: ']',
    ']': ']',
    plus: 'Plus',
    '+': 'Plus',
    equal: '=',
    '=': '=',
    minus: '-',
    '-': '-',
    period: '.',
    '.': '.',
    slash: '/',
    '/': '/',
    semicolon: ';',
    ';': ';',
    quote: "'",
    "'": "'",
    backquote: '`',
    '`': '`',
    numpad0: 'Numpad0',
    numpad1: 'Numpad1',
    numpad2: 'Numpad2',
    numpad3: 'Numpad3',
    numpad4: 'Numpad4',
    numpad5: 'Numpad5',
    numpad6: 'Numpad6',
    numpad7: 'Numpad7',
    numpad8: 'Numpad8',
    numpad9: 'Numpad9',
    numpadadd: 'NumpadAdd',
    numpadsubtract: 'NumpadSubtract',
    numpadmultiply: 'NumpadMultiply',
    numpaddivide: 'NumpadDivide',
    numpaddecimal: 'NumpadDecimal',
    mouseback: 'MouseBack',
    mouse4: 'MouseBack',
    xbutton1: 'MouseBack',
    mouseforward: 'MouseForward',
    mouse5: 'MouseForward',
    xbutton2: 'MouseForward',
    browserback: 'BrowserBack',
    browserforward: 'BrowserForward'
});

const _HK_CODE_MAP = Object.freeze({
    Space: 'Space',
    Tab: 'Tab',
    Enter: 'Enter',
    NumpadEnter: 'Enter',
    Escape: 'Escape',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    ArrowLeft: 'ArrowLeft',
    ArrowRight: 'ArrowRight',
    ArrowUp: 'ArrowUp',
    ArrowDown: 'ArrowDown',
    Comma: 'Comma',
    Backslash: 'Backslash',
    IntlBackslash: 'Backslash',
    BracketLeft: '[',
    BracketRight: ']',
    Equal: '=',
    Minus: '-',
    Period: '.',
    Slash: '/',
    Semicolon: ';',
    Quote: "'",
    Backquote: '`',
    Numpad0: 'Numpad0',
    Numpad1: 'Numpad1',
    Numpad2: 'Numpad2',
    Numpad3: 'Numpad3',
    Numpad4: 'Numpad4',
    Numpad5: 'Numpad5',
    Numpad6: 'Numpad6',
    Numpad7: 'Numpad7',
    Numpad8: 'Numpad8',
    Numpad9: 'Numpad9',
    NumpadAdd: 'NumpadAdd',
    NumpadSubtract: 'NumpadSubtract',
    NumpadMultiply: 'NumpadMultiply',
    NumpadDivide: 'NumpadDivide',
    NumpadDecimal: 'NumpadDecimal',
    BrowserBack: 'BrowserBack',
    BrowserForward: 'BrowserForward'
});

const _HK_LAYOUT_PUNCT_KEYS = new Set([
    'Comma', 'Backslash', '[', ']', '=', '-', '.', '/', ';', "'", '`'
]);

const _HK_ELEMENT_ACTION_MAP = Object.freeze([
    Object.freeze({ selector: '#tabPrevBtn', actionId: 'prev-tab' }),
    Object.freeze({ selector: '#tabNextBtn', actionId: 'next-tab' }),
    Object.freeze({ selector: '#newTabBtn', actionId: 'new-tab' })
]);

let _hkRecordingActive = false;

export function isHotkeyRecording() {
    return _hkRecordingActive;
}

export function setHotkeyRecording(active) {
    _hkRecordingActive = !!active;
}

export function getHotkeyDefinition(actionId) {
    return _HK_DEF_MAP.get(String(actionId || '')) || null;
}

function _hkNormalizeKeyToken(rawToken) {
    if (rawToken === null || rawToken === undefined) return '';
    const raw = String(rawToken);
    if (raw === ' ') return 'Space';
    const trimmed = raw.trim();
    if (!trimmed) return '';

    const keyMatch = /^Key([A-Za-z])$/i.exec(trimmed);
    if (keyMatch) return keyMatch[1].toUpperCase();

    const digitMatch = /^Digit([0-9])$/i.exec(trimmed);
    if (digitMatch) return digitMatch[1];

    const fnMatch = /^F([1-9]|1[0-9]|2[0-4])$/i.exec(trimmed);
    if (fnMatch) return `F${fnMatch[1]}`;

    if (/^[A-Za-z]$/.test(trimmed)) return trimmed.toUpperCase();
    if (/^[0-9]$/.test(trimmed)) return trimmed;

    const lower = trimmed.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(_HK_KEY_ALIASES, lower)) {
        return _HK_KEY_ALIASES[lower];
    }
    return '';
}

function _hkSplitComboTokens(raw) {
    let s = String(raw || '').trim();
    if (!s) return [];
    if (s === '+') return ['Plus'];
    let trailingPlus = false;
    if (s.endsWith('++')) {
        s = s.slice(0, -1);
        trailingPlus = true;
    }
    const parts = s.split('+').map((p) => p.trim()).filter((p) => p.length > 0);
    if (trailingPlus) {
        parts.push('Plus');
    }
    return parts;
}

function _hkParseCombo(raw) {
    const str = String(raw ?? '').trim();
    if (!str) return null;
    const lowerWhole = str.toLowerCase();
    if (lowerWhole === 'none' || lowerWhole === 'unbound') return null;

    const tokens = _hkSplitComboTokens(str);
    if (tokens.length === 0) return null;

    let ctrl = false;
    let alt = false;
    let shift = false;
    let mainKey = '';

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const low = tok.toLowerCase();
        if (low === 'ctrl' || low === 'control' || low === 'cmd' || low === 'meta' || low === 'command' || low === 'primary') {
            ctrl = true;
            continue;
        }
        if (low === 'alt' || low === 'option') {
            alt = true;
            continue;
        }
        if (low === 'shift') {
            shift = true;
            continue;
        }
        const norm = _hkNormalizeKeyToken(tok);
        if (!norm) return null;
        mainKey = norm;
    }

    if (!mainKey) return null;
    return { ctrl, alt, shift, key: mainKey };
}

function _hkSerializeParsed(parsed) {
    if (!parsed || !parsed.key) return '';
    const parts = [];
    if (parsed.ctrl) parts.push('Ctrl');
    if (parsed.alt) parts.push('Alt');
    if (parsed.shift) parts.push('Shift');
    parts.push(parsed.key);
    return parts.join('+');
}

export function normalizeHotkeyCombo(raw) {
    const parsed = _hkParseCombo(raw);
    return parsed ? _hkSerializeParsed(parsed) : '';
}

function _hkNormalizeEventCode(code) {
    if (!code || typeof code !== 'string') return '';
    if (Object.prototype.hasOwnProperty.call(_HK_CODE_MAP, code)) {
        return _HK_CODE_MAP[code];
    }
    const km = /^Key([A-Z])$/.exec(code);
    if (km) return km[1];
    const dm = /^Digit([0-9])$/.exec(code);
    if (dm) return dm[1];
    const fm = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
    if (fm) return `F${fm[1]}`;
    return '';
}

function _hkNormalizeEventKey(key, code) {
    if (!key || typeof key !== 'string') return '';
    if (_HK_MODIFIER_KEYS.has(key) || _HK_NON_CHAR_KEYS.has(key)) return '';
    if (code && typeof code === 'string' && code.startsWith('Numpad') && code !== 'NumpadEnter') {
        if (Object.prototype.hasOwnProperty.call(_HK_CODE_MAP, code)) {
            return _HK_CODE_MAP[code];
        }
    }
    return _hkNormalizeKeyToken(key);
}

function _hkMouseButtonToken(e) {
    if (!e || typeof e.button !== 'number') return '';
    if (e.button === 3) return 'MouseBack';
    if (e.button === 4) return 'MouseForward';
    return '';
}

export function eventToHotkeyCombo(e) {
    if (!e) return '';
    if (e.key === undefined && typeof e.button === 'number') {
        const btnToken = _hkMouseButtonToken(e);
        if (!btnToken) return '';
        return _hkSerializeParsed({
            ctrl: !!(e.ctrlKey || e.metaKey),
            alt: !!e.altKey,
            shift: !!e.shiftKey,
            key: btnToken
        });
    }
    if (!e.key) return '';
    if (_HK_MODIFIER_KEYS.has(e.key)) return '';

    const keyToken = _hkNormalizeEventKey(e.key, e.code) || _hkNormalizeEventCode(e.code);
    if (!keyToken) return '';

    return _hkSerializeParsed({
        ctrl: !!(e.ctrlKey || e.metaKey),
        alt: !!e.altKey,
        shift: !!e.shiftKey,
        key: keyToken
    });
}

function _hkFormatKeyDisplay(keyToken, asciiOnly = false) {
    switch (keyToken) {
        case 'Comma': return ',';
        case 'Backslash': return '\\';
        case 'Plus': return '+';
        case 'Escape': return 'Esc';
        case 'Delete': return asciiOnly ? 'Del' : t('dlg_sc_kbd_del');
        case 'Enter': return asciiOnly ? 'Enter' : t('pane_shortcut_enter');
        case 'Backspace': return asciiOnly ? 'Backspace' : t('dlg_sc_kbd_backspace');
        case 'Space': return asciiOnly ? 'Space' : t('hk_key_space');
        case 'ArrowLeft': return '←';
        case 'ArrowRight': return '→';
        case 'ArrowUp': return '↑';
        case 'ArrowDown': return '↓';
        case 'PageUp': return 'PgUp';
        case 'PageDown': return 'PgDn';
        case 'Insert': return 'Ins';
        case 'NumpadAdd': return 'Num+';
        case 'NumpadSubtract': return 'Num-';
        case 'NumpadMultiply': return 'Num*';
        case 'NumpadDivide': return 'Num/';
        case 'NumpadDecimal': return 'Num.';
        case 'MouseBack': return asciiOnly ? 'Mouse4' : t('hk_key_mouse_back');
        case 'MouseForward': return asciiOnly ? 'Mouse5' : t('hk_key_mouse_forward');
        case 'BrowserBack': return asciiOnly ? 'BrowserBack' : t('hk_key_mouse_back');
        case 'BrowserForward': return asciiOnly ? 'BrowserForward' : t('hk_key_mouse_forward');
        default:
            if (keyToken.startsWith('Numpad')) {
                return `Num${keyToken.slice(6)}`;
            }
            return keyToken;
    }
}

function _hkAsciiDefaultDisplay(canonicalCombo) {
    const parsed = _hkParseCombo(canonicalCombo);
    if (!parsed) return '';
    const parts = [];
    if (parsed.ctrl) parts.push('Ctrl');
    if (parsed.alt) parts.push('Alt');
    if (parsed.shift) parts.push('Shift');
    parts.push(_hkFormatKeyDisplay(parsed.key, true));
    return parts.join('+');
}

export function formatHotkeyDisplay(rawCombo) {
    const parsed = _hkParseCombo(rawCombo);
    if (!parsed) return '';
    const parts = [];
    if (parsed.ctrl) parts.push('Ctrl');
    if (parsed.alt) parts.push('Alt');
    if (parsed.shift) parts.push('Shift');
    parts.push(_hkFormatKeyDisplay(parsed.key, false));
    return parts.join('+');
}

function _hkEnsureShortcutsStore() {
    if (!state.shortcuts || typeof state.shortcuts !== 'object' || Array.isArray(state.shortcuts)) {
        state.shortcuts = {};
    }
    return state.shortcuts;
}

export function getHotkeyCombo(actionId) {
    const def = _HK_DEF_MAP.get(actionId);
    if (!def) return '';
    const store = _hkEnsureShortcutsStore();
    if (Object.prototype.hasOwnProperty.call(store, actionId)) {
        const raw = String(store[actionId] ?? '').trim();
        if (!raw) return '';
        const low = raw.toLowerCase();
        if (low === 'none' || low === 'unbound') return '';
        const normalized = normalizeHotkeyCombo(raw);
        return normalized || def.defaultCombo;
    }
    return def.defaultCombo;
}

export function getShortcutDisplay(actionId) {
    const combo = getHotkeyCombo(actionId);
    return combo ? formatHotkeyDisplay(combo) : '';
}

export function isHotkeyModified(actionId) {
    const def = _HK_DEF_MAP.get(actionId);
    if (!def) return false;
    return getHotkeyCombo(actionId) !== def.defaultCombo;
}

export function hasAnyModifiedHotkeys() {
    for (let i = 0; i < HOTKEY_DEFINITIONS.length; i++) {
        if (isHotkeyModified(HOTKEY_DEFINITIONS[i].id)) return true;
    }
    return false;
}

export function getModifiedHotkeyCount() {
    let count = 0;
    for (let i = 0; i < HOTKEY_DEFINITIONS.length; i++) {
        if (isHotkeyModified(HOTKEY_DEFINITIONS[i].id)) count++;
    }
    return count;
}

export function setHotkeyCombo(actionId, rawCombo, { persist = true, sync = true } = {}) {
    const def = _HK_DEF_MAP.get(actionId);
    if (!def) return false;
    const store = _hkEnsureShortcutsStore();
    const normalized = rawCombo === '' ? '' : normalizeHotkeyCombo(rawCombo);
    if (rawCombo !== '' && !normalized) return false;

    if (normalized === def.defaultCombo) {
        delete store[actionId];
    } else {
        store[actionId] = normalized;
    }

    if (persist) {
        savePersistedState(true);
    }
    if (sync) {
        syncMenuShortcuts();
    }
    return true;
}

export function resetHotkey(actionId, { persist = true, sync = true } = {}) {
    const def = _HK_DEF_MAP.get(actionId);
    if (!def) return false;
    const store = _hkEnsureShortcutsStore();
    if (!Object.prototype.hasOwnProperty.call(store, actionId)) return false;
    delete store[actionId];
    if (persist) {
        savePersistedState(true);
    }
    if (sync) {
        syncMenuShortcuts();
    }
    return true;
}

export function resetAllHotkeys({ persist = true, sync = true } = {}) {
    const store = _hkEnsureShortcutsStore();
    const hadKeys = Object.keys(store).length > 0;
    state.shortcuts = {};
    if (persist && hadKeys) {
        savePersistedState(true);
    }
    if (sync) {
        syncMenuShortcuts();
    }
    return hadKeys;
}

export function findHotkeyConflicts(rawCombo, excludeActionId = null) {
    const normalized = normalizeHotkeyCombo(rawCombo);
    if (!normalized) return [];
    const conflicts = [];
    for (let i = 0; i < HOTKEY_DEFINITIONS.length; i++) {
        const def = HOTKEY_DEFINITIONS[i];
        if (excludeActionId && def.id === excludeActionId) continue;
        if (getHotkeyCombo(def.id) === normalized) {
            conflicts.push(def);
        }
    }
    return conflicts;
}

function _hkIsComboClaimedByOther(canonicalCombo, excludeActionId) {
    for (let i = 0; i < HOTKEY_DEFINITIONS.length; i++) {
        const def = HOTKEY_DEFINITIONS[i];
        if (def.id === excludeActionId) continue;
        if (getHotkeyCombo(def.id) === canonicalCombo) return true;
    }
    return false;
}

function _hkEventMatchesCombo(e, canonicalCombo, excludeActionId = null) {
    if (!e || !canonicalCombo) return false;
    const parsed = _hkParseCombo(canonicalCombo);
    if (!parsed) return false;

    const ctrl = !!(e.ctrlKey || e.metaKey);
    const alt = !!e.altKey;
    const shift = !!e.shiftKey;

    if (e.key === undefined && typeof e.button === 'number') {
        const btnToken = _hkMouseButtonToken(e);
        if (!btnToken) return false;
        return ctrl === parsed.ctrl && alt === parsed.alt && shift === parsed.shift && btnToken === parsed.key;
    }

    if (!e.key || _HK_MODIFIER_KEYS.has(e.key)) return false;

    const keyFromKey = _hkNormalizeEventKey(e.key, e.code);

    // Allow AltGr-produced punctuation (reported as Ctrl+Alt on Windows) to match Ctrl+<punct>
    // on European keyboard layouts where [, ], \, etc. live behind AltGr.
    if (
        parsed.ctrl && !parsed.alt &&
        ctrl && alt && shift === parsed.shift &&
        _HK_LAYOUT_PUNCT_KEYS.has(parsed.key) &&
        keyFromKey && keyFromKey === parsed.key
    ) {
        const altGrCombo = _hkSerializeParsed({ ctrl: true, alt: true, shift: parsed.shift, key: parsed.key });
        if (!_hkIsComboClaimedByOther(altGrCombo, excludeActionId)) {
            return true;
        }
    }

    if (ctrl !== parsed.ctrl || alt !== parsed.alt || shift !== parsed.shift) {
        return false;
    }

    if (keyFromKey && keyFromKey === parsed.key) {
        return true;
    }

    const keyFromCode = _hkNormalizeEventCode(e.code);
    if (!keyFromCode || keyFromCode !== parsed.key) {
        return false;
    }

    // Fallback to physical key code for non-ASCII layouts, dead keys, or shifted punctuation
    if (!keyFromKey) {
        return true;
    }

    // Match physical punctuation keys on Ctrl/Alt combinations across international layouts
    if ((ctrl || alt) && _HK_LAYOUT_PUNCT_KEYS.has(parsed.key) && !/^[A-Z0-9]$/.test(keyFromKey)) {
        return true;
    }

    return false;
}

export function matchesHotkey(actionId, e) {
    if (!e || (!e.key && typeof e.button !== 'number')) return false;
    const def = _HK_DEF_MAP.get(actionId);
    if (!def) return false;

    const activeCombo = getHotkeyCombo(actionId);
    if (activeCombo && _hkEventMatchesCombo(e, activeCombo, actionId)) {
        return true;
    }

    if (!isHotkeyModified(actionId) && Array.isArray(def.fallbackCombos)) {
        for (let i = 0; i < def.fallbackCombos.length; i++) {
            const fb = def.fallbackCombos[i];
            if (!_hkIsComboClaimedByOther(fb, actionId) && _hkEventMatchesCombo(e, fb, actionId)) {
                return true;
            }
        }
    }
    return false;
}

export function matchHotkeyAction(e, candidateActionIds = null) {
    if (!e || (!e.key && typeof e.button !== 'number')) return null;
    if (Array.isArray(candidateActionIds)) {
        for (let i = 0; i < candidateActionIds.length; i++) {
            if (matchesHotkey(candidateActionIds[i], e)) return candidateActionIds[i];
        }
        return null;
    }
    for (let i = 0; i < HOTKEY_DEFINITIONS.length; i++) {
        if (matchesHotkey(HOTKEY_DEFINITIONS[i].id, e)) {
            return HOTKEY_DEFINITIONS[i].id;
        }
    }
    return null;
}

function _hkPatchTooltipShortcut(rawTip, actionId) {
    const tip = String(rawTip || '');
    if (!tip) return tip;
    const def = _HK_DEF_MAP.get(actionId);
    if (!def) return tip;

    const nlIdx = tip.indexOf('\n');
    const firstLine = nlIdx === -1 ? tip : tip.slice(0, nlIdx);
    const rest = nlIdx === -1 ? '' : tip.slice(nlIdx);
    const match = /\s*\(([^()]+)\)\s*$/.exec(firstLine);
    if (!match) return tip;

    const inside = match[1].trim().toLowerCase();
    const knownDefaults = new Set([
        formatHotkeyDisplay(def.defaultCombo).toLowerCase(),
        def.defaultCombo.toLowerCase(),
        _hkAsciiDefaultDisplay(def.defaultCombo).toLowerCase()
    ]);
    if (!knownDefaults.has(inside)) {
        return tip;
    }

    const liveDisplay = getShortcutDisplay(actionId);
    const baseTitle = firstLine.slice(0, match.index);
    const patchedFirst = liveDisplay ? `${baseTitle} (${liveDisplay})` : baseTitle;
    return patchedFirst + rest;
}

export function getActionTooltip(tipKey, actionId) {
    return _hkPatchTooltipShortcut(t(tipKey), actionId);
}

export function getPalettePillTooltip({ path = '', defaultTipKey = 'mv_pill_choose_tip', showCycle = true } = {}) {
    const openDisp = getShortcutDisplay('open-palette');
    const prevDisp = getShortcutDisplay('palette-prev');
    const nextDisp = getShortcutDisplay('palette-next');
    const cyclePart = showCycle
        ? (prevDisp && nextDisp
            ? t('mv_pill_tip_cycle_keys', { prev: prevDisp, next: nextDisp })
            : ((prevDisp || nextDisp) ? t('mv_pill_tip_cycle_one', { key: prevDisp || nextDisp }) : ''))
        : '';

    const cleanPath = String(path || '').trim();
    if (cleanPath) {
        const openPart = openDisp
            ? t('mv_pill_tip_choose_key', { key: openDisp })
            : t('mv_pill_tip_choose_click');
        const detail = cyclePart ? `${openPart} · ${cyclePart}` : openPart;
        return `${cleanPath}\n${detail}`;
    }

    const base = _hkPatchTooltipShortcut(t(defaultTipKey || 'mv_pill_choose_tip'), 'open-palette');
    if (!cyclePart) return base;
    return `${base}\n${cyclePart}`;
}

export function syncMenuShortcuts(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;

    root.querySelectorAll('.shortcut[data-shortcut-action], [data-action] > .shortcut').forEach((span) => {
        const directId = span.getAttribute('data-shortcut-action');
        const parentActionEl = span.closest ? span.closest('[data-action]') : null;
        const actionId = directId || (parentActionEl ? parentActionEl.getAttribute('data-action') : '');
        if (!actionId || !_HK_DEF_MAP.has(actionId)) return;

        const display = getShortcutDisplay(actionId);
        span.textContent = display;
        span.style.display = display ? '' : 'none';
    });

    root.querySelectorAll('[data-action][data-i18n-tooltip]').forEach((el) => {
        const actionId = el.getAttribute('data-action');
        if (!actionId || !_HK_DEF_MAP.has(actionId)) return;
        const tipKey = el.getAttribute('data-i18n-tooltip');
        if (!tipKey) return;
        const patched = _hkPatchTooltipShortcut(t(tipKey), actionId);
        el.setAttribute('data-tooltip', patched);
    });

    root.querySelectorAll('[data-hk-tip-action][data-hk-tip-key]').forEach((el) => {
        const actionId = el.getAttribute('data-hk-tip-action');
        const tipKey = el.getAttribute('data-hk-tip-key');
        if (!actionId || !tipKey || !_HK_DEF_MAP.has(actionId)) return;
        el.setAttribute('data-tooltip', getActionTooltip(tipKey, actionId));
    });

    root.querySelectorAll('[data-hk-pal-pill]').forEach((el) => {
        const palPath = el.getAttribute('data-hk-pal-path') || '';
        const fallbackKey = el.getAttribute('data-hk-pal-fallback') || 'mv_pill_choose_tip';
        const showCycle = el.getAttribute('data-hk-pal-cycle') !== '0';
        el.setAttribute('data-tooltip', getPalettePillTooltip({
            path: palPath,
            defaultTipKey: fallbackKey,
            showCycle
        }));
    });

    for (let i = 0; i < _HK_ELEMENT_ACTION_MAP.length; i++) {
        const entry = _HK_ELEMENT_ACTION_MAP[i];
        const el = root.querySelector(entry.selector);
        if (!el) continue;
        const tipKey = el.getAttribute('data-i18n-tooltip');
        if (!tipKey) continue;
        const patched = _hkPatchTooltipShortcut(t(tipKey), entry.actionId);
        el.setAttribute('data-tooltip', patched);
    }
}
