/**
 * Advanced MIX Editor — Multi-Language i18n Engine
 * English ("en") is always the default fallback. Persisted in Advanced-MIX-Editor.ini.
 */

import { LOCALE_EN } from './en.js';
import { LOCALE_ES } from './es.js';
import { LOCALE_RU } from './ru.js';
import { LOCALE_DE } from './de.js';
import { LOCALE_FR } from './fr.js';
import { LOCALE_ZH_HANS } from './zh-hans.js';
import { LOCALE_ZH_HANT } from './zh-hant.js';
import { state, savePersistedState } from '../core/state.js';

export const AVAILABLE_LANGUAGES = [
    { code: 'en', name: 'English', englishName: 'English' },
    { code: 'ru', name: 'Русский', englishName: 'Russian' },
    { code: 'zh-hant', name: '繁體中文', englishName: 'Traditional Chinese' },
    { code: 'zh-hans', name: '简体中文', englishName: 'Simplified Chinese' },
    { code: 'de', name: 'Deutsch', englishName: 'German' },
    { code: 'fr', name: 'Français', englishName: 'French' },
    { code: 'es', name: 'Español', englishName: 'Spanish' }
];

export const TRANSLATIONS = {
    en: LOCALE_EN,
    ru: LOCALE_RU,
    'zh-hant': LOCALE_ZH_HANT,
    'zh-hans': LOCALE_ZH_HANS,
    de: LOCALE_DE,
    fr: LOCALE_FR,
    es: LOCALE_ES
};

let _i18nCurrentLang = 'en';

function _i18nNormalizeCode(code) {
    const c = String(code || '').trim().toLowerCase();
    if (c && Object.prototype.hasOwnProperty.call(TRANSLATIONS, c)) {
        return c;
    }
    return 'en';
}

export function getCurrentLanguage() {
    return _i18nCurrentLang;
}

export function loadLanguage() {
    const saved = (state && state.prefs && typeof state.prefs.language === 'string')
        ? state.prefs.language
        : 'en';
    _i18nCurrentLang = _i18nNormalizeCode(saved);
    if (state && state.prefs) {
        state.prefs.language = _i18nCurrentLang;
    }
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.lang = _i18nCurrentLang;
    }
    return _i18nCurrentLang;
}

export function t(key, params = {}) {
    if (!key) return '';
    const dict = TRANSLATIONS[_i18nCurrentLang] || TRANSLATIONS.en || {};
    const fallback = TRANSLATIONS.en || {};
    let str = Object.prototype.hasOwnProperty.call(dict, key)
        ? dict[key]
        : (Object.prototype.hasOwnProperty.call(fallback, key) ? fallback[key] : String(key));

    if (params && typeof params === 'object') {
        if (Array.isArray(params)) {
            str = str.replace(/\{(\d+)\}/g, (match, idx) => {
                const i = Number(idx);
                return (i >= 0 && i < params.length && params[i] !== undefined && params[i] !== null)
                    ? String(params[i])
                    : match;
            });
        } else {
            str = str.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (match, dblName, singleName) => {
                const name = dblName !== undefined ? dblName : singleName;
                return (Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null)
                    ? String(params[name])
                    : match;
            });
        }
    }
    return str;
}

export function applyTranslations(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;

    root.querySelectorAll('[data-i18n]').forEach((el) => {
        const key = el.getAttribute('data-i18n');
        if (key) el.textContent = t(key);
    });

    root.querySelectorAll('[data-i18n-html]').forEach((el) => {
        const key = el.getAttribute('data-i18n-html');
        if (key) el.innerHTML = t(key);
    });

    root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
        const key = el.getAttribute('data-i18n-placeholder');
        if (key) el.setAttribute('placeholder', t(key));
    });

    root.querySelectorAll('[data-i18n-title]').forEach((el) => {
        const key = el.getAttribute('data-i18n-title');
        if (key) {
            el.setAttribute('data-tooltip', t(key));
            el.removeAttribute('title');
        }
    });

    root.querySelectorAll('[data-i18n-tooltip]').forEach((el) => {
        const key = el.getAttribute('data-i18n-tooltip');
        if (key) el.setAttribute('data-tooltip', t(key));
    });

    root.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
        const key = el.getAttribute('data-i18n-aria-label');
        if (key) el.setAttribute('aria-label', t(key));
    });
}

export function populateLanguageSelect(selectEl) {
    if (!selectEl) return;
    const current = getCurrentLanguage();
    selectEl.innerHTML = '';
    for (let i = 0; i < AVAILABLE_LANGUAGES.length; i++) {
        const lang = AVAILABLE_LANGUAGES[i];
        const opt = document.createElement('option');
        opt.value = lang.code;
        opt.textContent = lang.name === lang.englishName
            ? lang.name
            : `${lang.name} (${lang.englishName})`;
        if (lang.code === current) opt.selected = true;
        selectEl.appendChild(opt);
    }
    selectEl.value = current;
}

export function setLanguage(lang) {
    const next = _i18nNormalizeCode(lang);
    const changed = next !== _i18nCurrentLang;
    _i18nCurrentLang = next;
    if (state && state.prefs) {
        state.prefs.language = next;
    }
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.lang = next;
    }
    savePersistedState();
    applyTranslations(document);

    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('languagechange', { detail: { language: next, changed } }));
    }
    return next;
}

export function syncLanguageFromState() {
    const saved = (state && state.prefs && typeof state.prefs.language === 'string')
        ? state.prefs.language
        : 'en';
    const next = _i18nNormalizeCode(saved);
    const changed = next !== _i18nCurrentLang;
    _i18nCurrentLang = next;
    if (state && state.prefs) {
        state.prefs.language = next;
    }
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.lang = next;
    }
    if (!changed) return next;
    applyTranslations(document);
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('languagechange', { detail: { language: next, changed: true } }));
    }
    return next;
}

export function initLanguageSelector() {
    loadLanguage();
    applyTranslations(document);
    const sel = typeof document !== 'undefined' ? document.getElementById('selPrefLanguage') : null;
    if (sel) {
        populateLanguageSelect(sel);
    }
    return _i18nCurrentLang;
}
