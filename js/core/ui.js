/**
 * Advanced MIX Editor — Shared UI Helpers
 * Notifications, FS-21 Tooltips, Status Bar, Toolbar State, Split Resizer,
 * Collapsible Inspector Drawer, and Cascading Dark Context Menus.
 */

import { ICONS, MIX_GAMES } from './constants.js';
import {
    state,
    getActiveTab,
    getActivePane,
    getEffectiveClipboardSummary,
    isMixLocation,
    isBagLocation,
    formatBytes,
    formatDate,
    savePersistedState
} from './state.js';
import { t } from '../i18n/index.js';

let _uiNotificationTimer = null;
let _uiTooltipsInit = false;
let _uiTooltipEl = null;
let _uiTooltipHideFn = null;
let _uiContextBound = false;
let _uiMenuSubmenusBound = false;
let _uiNumberObserverBound = false;
let _uiOpenSubmenus = [];
let _uiInspectorResizerBound = false;
let _uiCustomInspectorRenderer = null;
let _uiTasksRenderer = null;
let _uiTasksPipStateProvider = null;
let _uiDrawerMode = 'inspector';
let _uiPipCountProvider = null;
let _uiWindowStateProvider = null;

export function registerInspectorRenderer(fn) {
    _uiCustomInspectorRenderer = typeof fn === 'function' ? fn : null;
}

export function registerTasksRenderer(fn) {
    _uiTasksRenderer = typeof fn === 'function' ? fn : null;
}

export function registerTasksPipStateProvider(fn) {
    _uiTasksPipStateProvider = typeof fn === 'function' ? fn : null;
}

export function registerPipCountProvider(fn) {
    _uiPipCountProvider = typeof fn === 'function' ? fn : null;
}

export function registerWindowStateProvider(fn) {
    _uiWindowStateProvider = typeof fn === 'function' ? fn : null;
}

export function getDrawerMode() {
    return _uiDrawerMode;
}

export function isRightDrawerOpen() {
    const drawer = document.getElementById('inspectorDrawer');
    return !!(drawer && !drawer.classList.contains('collapsed'));
}

export function escapeHtml(s) {
    if (s === null || s === undefined) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ==========================================================================
   NOTIFICATION BAR
   ========================================================================== */

export function showNotification(message, type = 'info', durationMs = 4000) {
    const bar = document.getElementById('notificationBar');
    const textEl = document.getElementById('notificationText');
    const closeBtn = document.getElementById('notificationClose');
    if (!bar || !textEl) return;

    const validType = (type === 'success' || type === 'warning' || type === 'error') ? type : 'info';

    if (_uiNotificationTimer) {
        clearTimeout(_uiNotificationTimer);
        _uiNotificationTimer = null;
    }

    textEl.textContent = String(message || '');
    bar.className = `notification-bar active ${validType}`;

    if (closeBtn && !closeBtn._ameCloseBound) {
        closeBtn._ameCloseBound = true;
        closeBtn.addEventListener('click', () => {
            if (_uiNotificationTimer) {
                clearTimeout(_uiNotificationTimer);
                _uiNotificationTimer = null;
            }
            bar.classList.remove('active');
        });
    }

    if (durationMs > 0) {
        _uiNotificationTimer = setTimeout(() => {
            bar.classList.remove('active');
            _uiNotificationTimer = null;
        }, durationMs);
    }
}

/* ==========================================================================
   FS-21 TOOLTIP SYSTEM
   ========================================================================== */

function _uiPositionTooltip(clientX, clientY) {
    if (!_uiTooltipEl) return;
    const offset = 14;
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    _uiTooltipEl.style.left = '-9999px';
    _uiTooltipEl.style.top = '-9999px';
    _uiTooltipEl.style.display = 'block';

    const rect = _uiTooltipEl.getBoundingClientRect();
    let left = clientX + offset;
    let top = clientY + offset;

    if (left + rect.width > vw - pad) {
        left = Math.max(pad, clientX - rect.width - offset);
    }
    if (top + rect.height > vh - pad) {
        top = Math.max(pad, clientY - rect.height - offset);
    }
    if (left < pad) left = pad;
    if (top < pad) top = pad;

    _uiTooltipEl.style.left = `${Math.round(left)}px`;
    _uiTooltipEl.style.top = `${Math.round(top)}px`;
}

export function refreshTooltips(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const nodes = root.querySelectorAll('[title]');
    for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const titleVal = el.getAttribute('title');
        if (titleVal && titleVal.trim()) {
            if (!el.getAttribute('data-tooltip')) {
                el.setAttribute('data-tooltip', titleVal);
            }
        }
        el.removeAttribute('title');
    }
}

export function initTooltips() {
    refreshTooltips(document);
    _uiEnsureContextGlobalHandlers();
    if (_uiTooltipsInit) return;
    _uiTooltipsInit = true;

    _uiTooltipEl = document.getElementById('uiTooltip');
    if (!_uiTooltipEl) {
        _uiTooltipEl = document.createElement('div');
        _uiTooltipEl.id = 'uiTooltip';
        _uiTooltipEl.className = 'ui-tooltip';
        document.body.appendChild(_uiTooltipEl);
    }

    let mouseX = 0;
    let mouseY = 0;
    let activeTarget = null;
    let activeText = '';
    let showTimer = null;
    let hideTimer = null;

    const hideNow = () => {
        if (showTimer) {
            clearTimeout(showTimer);
            showTimer = null;
        }
        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
        if (_uiTooltipEl) {
            _uiTooltipEl.classList.remove('active');
            _uiTooltipEl.style.display = 'none';
        }
        activeTarget = null;
        activeText = '';
    };
    _uiTooltipHideFn = hideNow;

    const renderText = (text) => {
        if (!_uiTooltipEl) return;
        const raw = String(text || '');
        const nlIdx = raw.indexOf('\n');
        if (nlIdx !== -1) {
            const title = raw.slice(0, nlIdx).trim();
            const rest = raw.slice(nlIdx + 1).trim();
            if (title && rest) {
                const descHtml = escapeHtml(rest).replace(/\n/g, '<br>');
                _uiTooltipEl.innerHTML =
                    `<div class="ui-tooltip-title">${escapeHtml(title)}</div>` +
                    `<div class="ui-tooltip-desc">${descHtml}</div>`;
                return;
            }
        }
        _uiTooltipEl.innerHTML = escapeHtml(raw).replace(/\n/g, '<br>');
    };

    const showFor = (target, text) => {
        if (!target || !text || !document.contains(target)) return;
        const openDialog = target.closest('dialog[open]');
        const host = openDialog || document.body;
        if (_uiTooltipEl.parentElement !== host) {
            host.appendChild(_uiTooltipEl);
        }
        renderText(text);
        _uiTooltipEl.classList.add('active');
        _uiTooltipEl.style.display = 'block';
        _uiPositionTooltip(mouseX, mouseY);
    };

    const startShow = (target, text) => {
        if (showTimer) clearTimeout(showTimer);
        activeTarget = target;
        activeText = text;
        showTimer = setTimeout(() => {
            showTimer = null;
            showFor(activeTarget, activeText);
        }, 220);
    };

    document.addEventListener('mousemove', (e) => {
        mouseX = e.clientX;
        mouseY = e.clientY;
        if (_uiTooltipEl && _uiTooltipEl.classList.contains('active')) {
            _uiPositionTooltip(mouseX, mouseY);
        }
    }, { passive: true });

    document.addEventListener('mouseover', (e) => {
        const target = e.target && e.target.closest ? e.target.closest('[data-tooltip], [data-title], [title]') : null;
        if (!target) {
            if (!hideTimer) {
                hideTimer = setTimeout(hideNow, 60);
            }
            return;
        }

        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }

        if (target.hasAttribute('title')) {
            const rawTitle = target.getAttribute('title');
            if (rawTitle && rawTitle.trim() && !target.getAttribute('data-tooltip')) {
                target.setAttribute('data-tooltip', rawTitle);
            }
            target.removeAttribute('title');
        }

        const text = (target.getAttribute('data-tooltip') || target.getAttribute('data-title') || '').trim();
        if (!text) {
            hideNow();
            return;
        }

        if (target === activeTarget && text === activeText && (_uiTooltipEl.classList.contains('active') || showTimer)) {
            return;
        }

        if (_uiTooltipEl.classList.contains('active')) {
            activeTarget = target;
            activeText = text;
            showFor(target, text);
        } else {
            hideNow();
            startShow(target, text);
        }
    });

    document.addEventListener('mouseout', (e) => {
        const related = e.relatedTarget;
        if (related && activeTarget && activeTarget.contains(related)) return;
        if (hideTimer) clearTimeout(hideTimer);
        hideTimer = setTimeout(hideNow, 50);
    });

    document.addEventListener('mousedown', hideNow, true);
    document.addEventListener('scroll', hideNow, true);
    window.addEventListener('blur', hideNow);
    _uiStartNumberStepperObserver();
}

/* ==========================================================================
   AUTO-REPEAT BUTTONS, NUMERIC STEPPERS & FLEXIBLE ZOOM STEPPER
   ========================================================================== */

export function setupAutoRepeat(btn, action, initialDelay = 450) {
    if (!btn || typeof action !== 'function') return () => {};
    let timer = null;
    let active = false;
    let lastEvent = null;

    const stop = () => {
        active = false;
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        window.removeEventListener('pointerup', stop, true);
        window.removeEventListener('pointercancel', stop, true);
        window.removeEventListener('mouseup', stop, true);
        window.removeEventListener('blur', stop);
    };

    const scheduleNext = (delay) => {
        if (!active || btn.disabled || !btn.isConnected) {
            stop();
            return;
        }
        timer = setTimeout(() => {
            timer = null;
            if (!active || btn.disabled || !btn.isConnected) {
                stop();
                return;
            }
            action(lastEvent);
            scheduleNext(Math.max(120, Math.round(delay * 0.5)));
        }, delay);
    };

    const onDown = (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        if (btn.disabled) return;
        e.preventDefault();
        stop();
        active = true;
        lastEvent = e;
        action(e);
        window.addEventListener('pointerup', stop, true);
        window.addEventListener('pointercancel', stop, true);
        window.addEventListener('mouseup', stop, true);
        window.addEventListener('blur', stop);
        scheduleNext(Math.max(120, Number(initialDelay) || 450));
    };

    const onKeyDown = (e) => {
        if (btn.disabled) return;
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            action(e);
        }
    };

    btn.addEventListener('pointerdown', onDown);
    btn.addEventListener('pointerleave', stop);
    btn.addEventListener('mouseleave', stop);
    btn.addEventListener('blur', stop);
    btn.addEventListener('keydown', onKeyDown);

    return () => {
        stop();
        btn.removeEventListener('pointerdown', onDown);
        btn.removeEventListener('pointerleave', stop);
        btn.removeEventListener('mouseleave', stop);
        btn.removeEventListener('blur', stop);
        btn.removeEventListener('keydown', onKeyDown);
    };
}

function _uiStepDecimals(stepNum, stepAttr) {
    if (typeof stepAttr === 'string' && stepAttr.includes('.')) {
        return Math.min(6, stepAttr.split('.')[1].length);
    }
    if (!Number.isFinite(stepNum) || Math.floor(stepNum) === stepNum) return 0;
    const s = String(stepNum);
    const idx = s.indexOf('.');
    return idx >= 0 ? Math.min(6, s.length - idx - 1) : 0;
}

function _uiWrapSingleNumberInput(input) {
    if (!input || input.tagName !== 'INPUT' || input.type !== 'number') return;
    if (input.hasAttribute('data-no-stepper') || input.dataset.ameStepper === '1') return;
    if (input.closest('.ame-num-stepper')) {
        input.dataset.ameStepper = '1';
        return;
    }
    const parent = input.parentNode;
    if (!parent) return;

    input.dataset.ameStepper = '1';

    const wrap = document.createElement('div');
    wrap.className = 'ame-num-stepper';
    if (input.hidden) wrap.hidden = true;
    if (input.style && input.style.width) {
        const rawW = input.style.width.trim();
        const pxMatch = /^(\d+(?:\.\d+)?)px$/i.exec(rawW);
        if (pxMatch) {
            const px = parseFloat(pxMatch[1]);
            wrap.style.width = `${Math.max(78, Math.round(px < 96 ? px + 34 : px))}px`;
        } else {
            wrap.style.width = rawW;
        }
        input.style.width = '';
    }
    if (input.style && input.style.flex) {
        wrap.style.flex = input.style.flex;
    }
    if (input.style && input.style.maxWidth) {
        wrap.style.maxWidth = input.style.maxWidth;
    }

    const minusBtn = document.createElement('button');
    minusBtn.type = 'button';
    minusBtn.className = 'ame-step-btn is-minus';
    minusBtn.tabIndex = -1;
    minusBtn.setAttribute('aria-label', 'Decrease');
    minusBtn.textContent = '−';

    const plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.className = 'ame-step-btn is-plus';
    plusBtn.tabIndex = -1;
    plusBtn.setAttribute('aria-label', 'Increase');
    plusBtn.textContent = '+';

    parent.insertBefore(wrap, input);
    wrap.appendChild(minusBtn);
    wrap.appendChild(input);
    wrap.appendChild(plusBtn);

    const syncDisabled = () => {
        const locked = !!(input.disabled || input.readOnly);
        minusBtn.disabled = locked;
        plusBtn.disabled = locked;
        wrap.classList.toggle('is-disabled', locked);
        wrap.hidden = !!input.hidden;
    };
    syncDisabled();

    const stepBy = (dir, ev) => {
        if (input.disabled || input.readOnly) return;
        const stepAttr = input.getAttribute('step');
        const parsedStep = stepAttr && stepAttr !== 'any' ? parseFloat(stepAttr) : 1;
        const baseStep = (Number.isFinite(parsedStep) && parsedStep > 0) ? parsedStep : 1;
        const mult = (ev && (ev.ctrlKey || ev.metaKey)) ? 5 : 1;
        const delta = baseStep * mult;
        const minAttr = input.getAttribute('min');
        const maxAttr = input.getAttribute('max');
        const minVal = (minAttr !== null && minAttr !== '') ? parseFloat(minAttr) : NaN;
        const maxVal = (maxAttr !== null && maxAttr !== '') ? parseFloat(maxAttr) : NaN;
        const curRaw = parseFloat(input.value);
        const cur = Number.isFinite(curRaw) ? curRaw : (Number.isFinite(minVal) ? minVal : 0);
        let next = cur + dir * delta;
        if (Number.isFinite(minVal) && next < minVal) next = minVal;
        if (Number.isFinite(maxVal) && next > maxVal) next = maxVal;
        const decimals = _uiStepDecimals(baseStep, stepAttr);
        const formatted = decimals > 0 ? String(Number(next.toFixed(decimals))) : String(Math.round(next));
        if (formatted === input.value) return;
        input.value = formatted;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    setupAutoRepeat(minusBtn, (ev) => stepBy(-1, ev));
    setupAutoRepeat(plusBtn, (ev) => stepBy(1, ev));

    if (typeof MutationObserver === 'function') {
        const attrObs = new MutationObserver(syncDisabled);
        attrObs.observe(input, { attributes: true, attributeFilter: ['disabled', 'readonly', 'hidden'] });
    }
}

export function enhanceNumberSteppers(root = document.body) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    if (root.nodeType === 1 && root.tagName === 'INPUT' && root.type === 'number') {
        _uiWrapSingleNumberInput(root);
        return;
    }
    const inputs = root.querySelectorAll('input[type="number"]:not([data-no-stepper])');
    for (let i = 0; i < inputs.length; i++) {
        _uiWrapSingleNumberInput(inputs[i]);
    }
}

function _uiStartNumberStepperObserver() {
    if (_uiNumberObserverBound || typeof document === 'undefined' || !document.body) return;
    _uiNumberObserverBound = true;
    enhanceNumberSteppers(document.body);
    if (typeof MutationObserver !== 'function') return;

    const pending = new Set();
    let scheduled = false;

    const flush = () => {
        scheduled = false;
        const nodes = Array.from(pending);
        pending.clear();
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (node && node.isConnected) {
                enhanceNumberSteppers(node);
            }
        }
    };

    const obs = new MutationObserver((mutations) => {
        for (let i = 0; i < mutations.length; i++) {
            const added = mutations[i].addedNodes;
            if (!added || added.length === 0) continue;
            for (let j = 0; j < added.length; j++) {
                const n = added[j];
                if (!n || n.nodeType !== 1) continue;
                if (n.classList && (n.classList.contains('ame-num-stepper') || n.classList.contains('ame-step-btn'))) {
                    continue;
                }
                pending.add(n);
            }
        }
        if (pending.size > 0 && !scheduled) {
            scheduled = true;
            queueMicrotask(flush);
        }
    });
    obs.observe(document.body, { childList: true, subtree: true });
}

if (typeof document !== 'undefined') {
    if (document.body) {
        _uiStartNumberStepperObserver();
    } else {
        document.addEventListener('DOMContentLoaded', _uiStartNumberStepperObserver, { once: true });
    }
}

export function createZoomStepper(opts = {}) {
    const min = Math.max(1, Math.round(Number(opts.min ?? 25) || 25));
    const max = Math.max(min + 1, Math.round(Number(opts.max ?? 1600) || 1600));
    const step = Math.max(1, Math.round(Number(opts.step ?? 25) || 25));
    const showFit = opts.showFit !== false;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
    const onFit = typeof opts.onFit === 'function' ? opts.onFit : null;

    const clampPct = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return Math.min(max, Math.max(min, 100));
        return Math.min(max, Math.max(min, Math.round(n)));
    };

    let currentPct = clampPct(opts.value ?? 100);
    let displayPct = currentPct;
    let currentFit = false;

    const el = document.createElement('div');
    el.className = 'ame-zoom-stepper';

    let fitBtn = null;
    if (showFit) {
        fitBtn = document.createElement('button');
        fitBtn.type = 'button';
        fitBtn.className = 'ame-zoom-fit-btn';
        fitBtn.setAttribute('data-zoom-fit', '');
        fitBtn.setAttribute('data-tooltip', t('zoom_fit'));
        fitBtn.textContent = t('zoom_fit');
        el.appendChild(fitBtn);
    }

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'ame-zoom-reset-btn';
    resetBtn.setAttribute('data-zoom-reset', '');
    resetBtn.setAttribute('data-tooltip', t('zoom_reset_100'));
    resetBtn.textContent = '↺';
    el.appendChild(resetBtn);

    const minusBtn = document.createElement('button');
    minusBtn.type = 'button';
    minusBtn.className = 'ame-zoom-btn is-minus';
    minusBtn.setAttribute('data-zoom-minus', '');
    minusBtn.setAttribute('data-tooltip', t('tt_zoom_minus'));
    minusBtn.textContent = '−';
    el.appendChild(minusBtn);

    const sliderWrap = document.createElement('div');
    sliderWrap.className = 'ame-zoom-slider-wrap';

    const barEl = document.createElement('div');
    barEl.className = 'ame-zoom-bar';

    const labelEl = document.createElement('span');
    labelEl.className = 'ame-zoom-label';

    const rangeEl = document.createElement('input');
    rangeEl.type = 'range';
    rangeEl.className = 'ame-zoom-range';
    rangeEl.min = String(min);
    rangeEl.max = String(max);
    rangeEl.step = '1';
    rangeEl.value = String(currentPct);
    rangeEl.setAttribute('aria-label', 'Zoom');

    sliderWrap.appendChild(barEl);
    sliderWrap.appendChild(labelEl);
    sliderWrap.appendChild(rangeEl);
    el.appendChild(sliderWrap);

    const plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.className = 'ame-zoom-btn is-plus';
    plusBtn.setAttribute('data-zoom-plus', '');
    plusBtn.setAttribute('data-tooltip', t('tt_zoom_plus'));
    plusBtn.textContent = '+';
    el.appendChild(plusBtn);

    const renderUi = () => {
        const ratio = Math.min(1, Math.max(0, (currentPct - min) / (max - min)));
        barEl.style.width = `${(ratio * 100).toFixed(1)}%`;
        rangeEl.value = String(currentPct);
        labelEl.textContent = currentFit ? `${t('zoom_fit')} (${displayPct}%)` : `${currentPct}%`;
        if (fitBtn) {
            fitBtn.classList.toggle('active', currentFit);
        }
        resetBtn.classList.toggle('active', !currentFit && currentPct === clampPct(100));
    };

    const emitPct = (nextPct) => {
        const clamped = clampPct(nextPct);
        currentPct = clamped;
        displayPct = clamped;
        currentFit = false;
        renderUi();
        if (onChange) onChange(clamped);
    };

    const stepZoom = (dir, ev) => {
        const fine = !!(ev && (ev.ctrlKey || ev.metaKey));
        const delta = fine ? 5 : step;
        let next;
        if (!fine && currentPct % step !== 0) {
            next = dir > 0
                ? Math.ceil(currentPct / step) * step
                : Math.floor(currentPct / step) * step;
        } else {
            next = currentPct + dir * delta;
        }
        emitPct(next);
    };

    setupAutoRepeat(minusBtn, (ev) => stepZoom(-1, ev));
    setupAutoRepeat(plusBtn, (ev) => stepZoom(1, ev));

    rangeEl.addEventListener('input', () => {
        emitPct(Number(rangeEl.value));
    });

    resetBtn.addEventListener('click', () => {
        emitPct(100);
    });

    if (fitBtn) {
        fitBtn.addEventListener('click', () => {
            if (onFit) {
                onFit();
            } else {
                currentFit = true;
                renderUi();
            }
        });
    }

    renderUi();

    return {
        el,
        setZoom(pct, isFit = false) {
            currentPct = clampPct(pct);
            const rawNum = Number(pct);
            displayPct = isFit && Number.isFinite(rawNum)
                ? Math.max(1, Math.round(rawNum))
                : currentPct;
            currentFit = !!isFit;
            renderUi();
        },
        getZoom() {
            return currentPct;
        }
    };
}

/* ==========================================================================
   STATUS BAR & INSPECTOR METADATA
   ========================================================================== */

function _uiGetGameShortLabel(gameId) {
    const g = String(gameId || '').toLowerCase();
    if (g === 'td') return 'TD';
    if (g === 'ra1') return 'RA1';
    if (g === 'ts') return 'TS';
    if (g === 'ra2') return 'RA2';
    if (g === 'yr') return 'YR';
    return 'MIX';
}

function _uiGetGameLongLabel(gameId) {
    const found = MIX_GAMES.find((g) => g.id === String(gameId || '').toLowerCase());
    return found ? found.label : t('game_unknown');
}

function _uiMatchesFilter(entry, filterText) {
    const q = String(filterText || '').trim().toLowerCase();
    if (!q) return true;
    const name = String(entry.name || '').toLowerCase();
    const idHex = String(entry.idHex || '').toLowerCase();
    if (q.includes('*') || q.includes('?')) {
        const escaped = q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
        try {
            const re = new RegExp(`^${escaped}$`, 'i');
            if (re.test(name)) return true;
            if (idHex && re.test(idHex)) return true;
        } catch (_) {}
    }
    return name.includes(q) || (idHex && idHex.includes(q));
}

function _uiGetSelectedEntries(pane) {
    if (!pane || !Array.isArray(pane.entries) || !pane.selectedKeys || pane.selectedKeys.size === 0) {
        return [];
    }
    const keys = pane.selectedKeys;
    const matched = [];
    for (let i = 0; i < pane.entries.length; i++) {
        const e = pane.entries[i];
        const compositeKey = (e.id !== null && e.id !== undefined) ? `${e.id}:${e.name}` : e.name;
        const lowerName = String(e.name || '').toLowerCase();
        if (
            keys.has(e.name) ||
            keys.has(lowerName) ||
            keys.has(compositeKey) ||
            (e.idHex && keys.has(e.idHex)) ||
            (e.id !== null && e.id !== undefined && keys.has(String(e.id))) ||
            (e.key && keys.has(e.key))
        ) {
            matched.push(e);
        }
    }
    return matched;
}

function _uiFormatLocationDisplay(loc, mixMeta) {
    if (!loc) return t('status_no_location');
    if (loc.kind === 'bag') {
        const bagLabel = loc.bagName || loc.idxName || 'audio.bag';
        if (loc.parent && loc.parent.kind === 'mix') {
            return `${_uiFormatLocationDisplay(loc.parent, null)} › ${bagLabel}`;
        }
        const parentPath = (loc.parent && loc.parent.path) ? loc.parent.path : '';
        return parentPath ? `BAG: ${parentPath} › ${bagLabel}` : `BAG: ${bagLabel}`;
    }
    if (loc.kind === 'mix') {
        const chain = Array.isArray(loc.nestedChain) && loc.nestedChain.length > 0
            ? ' › ' + loc.nestedChain.map((s) => s.name || `0x${(s.id >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ')
            : '';
        if (mixMeta && mixMeta.chainLabel) {
            return `MIX: ${loc.rootPath}${chain}`;
        }
        return `MIX: ${loc.rootPath}${chain}`;
    }
    return loc.path || '';
}

function _uiRenderInspectorDrawer() {
    const drawer = document.getElementById('inspectorDrawer');
    const body = document.getElementById('inspectorBody');
    if (!drawer || !body) return;

    const tab = getActiveTab();
    const pane = getActivePane(tab);

    if (drawer.classList.contains('collapsed')) {
        if (typeof _uiCustomInspectorRenderer === 'function') {
            _uiCustomInspectorRenderer(pane);
        }
        return;
    }

    if (_uiDrawerMode === 'tasks') {
        return;
    }

    if (tab && tab.kind === 'explorer' && typeof _uiCustomInspectorRenderer === 'function') {
        _uiCustomInspectorRenderer(pane);
        return;
    }

    if (!tab || tab.kind !== 'explorer' || !pane) {
        delete body.dataset.inspRendered;
        body.innerHTML = `
            <div class="inspector-placeholder">
                <div class="inspector-placeholder-icon">${ICONS.search}</div>
                <div class="inspector-placeholder-title">${escapeHtml(t('inspector_search_mode'))}</div>
                <div class="inspector-placeholder-hint">${escapeHtml(t('inspector_search_hint'))}</div>
            </div>
        `;
        return;
    }

    const selected = _uiGetSelectedEntries(pane);
    if (selected.length === 0) {
        const isMix = isMixLocation(pane.location);
        if (isMix && pane.mixMeta) {
            const m = pane.mixMeta;
            const shaStatus = m.hasChecksum
                ? (m.checksumValid === true ? t('inspector_val_valid') : (m.checksumValid === false ? t('inspector_val_invalid') : t('inspector_val_present')))
                : t('inspector_val_no');
            const fileSizeNum = Number(m.fileSize || 0);
            const dataSizeNum = Number(m.dataSize || 0);
            const sizeDisplay = fileSizeNum < 1024
                ? formatBytes(fileSizeNum, 'bytes')
                : `${formatBytes(fileSizeNum, 'auto')} (${formatBytes(fileSizeNum, 'bytes')})`;
            const payloadMismatchHtml = dataSizeNum > fileSizeNum
                ? `
                        <span class="inspector-meta-key">${escapeHtml(t('inspector_label_data'))}</span>
                        <span class="inspector-meta-val" style="color: var(--warning);">${escapeHtml(t('pane_insp_mix_payload_mismatch', { data: formatBytes(dataSizeNum, 'auto') }))}</span>`
                : '';
            body.innerHTML = `
                <div class="inspector-card">
                    <div class="inspector-card-title">${escapeHtml(m.displayName || t('inspector_mix_default'))}</div>
                    <div class="inspector-meta-grid">
                        <span class="inspector-meta-key">${escapeHtml(t('inspector_label_game'))}</span>
                        <span class="inspector-meta-val">${escapeHtml(_uiGetGameLongLabel(m.game))}</span>
                        <span class="inspector-meta-key">${escapeHtml(t('inspector_label_entries'))}</span>
                        <span class="inspector-meta-val">${m.entryCount ?? pane.entries.length}</span>
                        <span class="inspector-meta-key">${escapeHtml(t('pane_insp_mix_size'))}</span>
                        <span class="inspector-meta-val">${escapeHtml(sizeDisplay)}</span>${payloadMismatchHtml}
                        <span class="inspector-meta-key">${escapeHtml(t('inspector_label_encrypted'))}</span>
                        <span class="inspector-meta-val">${escapeHtml(m.isEncrypted ? t('inspector_val_yes_enc') : t('inspector_val_no'))}</span>
                        <span class="inspector-meta-key">SHA-1</span>
                        <span class="inspector-meta-val">${escapeHtml(shaStatus)}</span>
                        <span class="inspector-meta-key">LMD</span>
                        <span class="inspector-meta-val">${escapeHtml(m.hasLmd ? t('inspector_val_present') : t('inspector_val_absent'))}</span>
                    </div>
                </div>
            `;
            return;
        }
        body.innerHTML = `
            <div class="inspector-placeholder">
                <div class="inspector-placeholder-icon">${ICONS.panelRight}</div>
                <div class="inspector-placeholder-title">${escapeHtml(t('inspector_no_selection'))}</div>
                <div class="inspector-placeholder-hint">${escapeHtml(t('inspector_placeholder_hint'))}</div>
            </div>
        `;
        return;
    }

    if (selected.length > 1) {
        const totalSize = selected.reduce((acc, e) => acc + (e.isDir ? 0 : (Number(e.size) || 0)), 0);
        body.innerHTML = `
            <div class="inspector-card">
                <div class="inspector-card-title">${escapeHtml(t('inspector_multi_selected', { count: selected.length }))}</div>
                <div class="inspector-meta-grid">
                    <span class="inspector-meta-key">${escapeHtml(t('inspector_label_total_size'))}</span>
                    <span class="inspector-meta-val">${escapeHtml(formatBytes(totalSize))}</span>
                    <span class="inspector-meta-key">${escapeHtml(t('inspector_label_container'))}</span>
                    <span class="inspector-meta-val">${escapeHtml(isBagLocation(pane.location) ? t('inspector_container_bag') : (isMixLocation(pane.location) ? t('inspector_container_mix') : t('inspector_container_dir')))}</span>
                </div>
            </div>
        `;
        return;
    }

    const entry = selected[0];
    const rows = [
        [t('inspector_label_type'), entry.isDir ? t('inspector_type_folder') : (entry.fileType || 'BIN')],
        [t('inspector_label_size'), entry.isDir ? '—' : `${formatBytes(entry.size)} (${formatBytes(entry.size, 'bytes')})`]
    ];
    if (entry.idHex) rows.push([t('inspector_label_id_hex'), entry.idHex]);
    if (entry.offset !== null && entry.offset !== undefined) {
        rows.push([t('inspector_label_offset'), `0x${Number(entry.offset).toString(16).toUpperCase().padStart(8, '0')}`]);
    }
    if (entry.modifiedMs) rows.push([t('inspector_label_modified'), formatDate(entry.modifiedMs)]);
    if (isMixLocation(pane.location)) {
        rows.push([t('inspector_label_name'), entry.nameKnown === false ? t('inspector_name_unknown') : t('inspector_name_resolved')]);
    }

    body.innerHTML = `
        <div class="inspector-card">
            <div class="inspector-card-title">${escapeHtml(entry.name)}</div>
            <div class="inspector-meta-grid">
                ${rows.map(([k, v]) => `
                    <span class="inspector-meta-key">${escapeHtml(k)}</span>
                    <span class="inspector-meta-val">${escapeHtml(v)}</span>
                `).join('')}
            </div>
        </div>
    `;
}

export function updateStatusBar() {
    const locEl = document.getElementById('statusLocationInfo');
    const selEl = document.getElementById('statusSelectionInfo');
    const mixEl = document.getElementById('statusMixBadges');
    const mixSep = document.getElementById('statusMixSep');
    const diskEl = document.getElementById('statusDiskInfo');
    if (!locEl || !selEl || !mixEl || !diskEl) return;

    const tab = getActiveTab();
    if (!tab) {
        locEl.textContent = t('status_ready');
        selEl.textContent = t('status_zero_items');
        mixEl.innerHTML = '';
        if (mixSep) mixSep.classList.add('hidden');
        diskEl.textContent = '';
        _uiRenderInspectorDrawer();
        return;
    }

    if (tab.kind === 'search') {
        const scopesCount = Array.isArray(tab.scopes) ? tab.scopes.length : 0;
        const qLabel = tab.query ? `«${tab.query}»` : t('status_search_no_query');
        const scopeParts = [];
        if (tab.useActivePaneScope) scopeParts.push(t('status_scope_active_pane'));
        if (tab.useAllTabsScope) scopeParts.push(t('status_scope_all_tabs'));
        if (scopesCount > 0) {
            scopeParts.push(t(scopesCount === 1 ? 'status_scope_count_one' : 'status_scope_count_many', { count: scopesCount }));
        }
        const scopeSummary = scopeParts.length > 0
            ? scopeParts.join(' + ')
            : t('status_scope_count_many', { count: 0 });
        locEl.textContent = t('status_search_location', { query: qLabel, scopes: scopeSummary });
        locEl.setAttribute('data-tooltip', locEl.textContent);

        const hitsCount = Array.isArray(tab.hits) ? tab.hits.length : 0;
        const contCount = tab.scannedContainers || 0;
        selEl.textContent = t('status_search_results', {
            hits: hitsCount,
            containers: contCount,
            searching: tab.searching ? ` ${t('status_search_searching')}` : ''
        });

        const badges = [];
        if (tab.useRegex) badges.push(`<span class="meta-chip meta-chip-game">${escapeHtml(t('badge_regex'))}</span>`);
        if (tab.includeNestedMix) badges.push(`<span class="meta-chip meta-chip-lmd">${escapeHtml(t('badge_nested_mix'))}</span>`);
        mixEl.innerHTML = badges.join('');
        if (mixSep) mixSep.classList.toggle('hidden', badges.length === 0);

        diskEl.textContent = tab.elapsedMs > 0 ? `${tab.elapsedMs} ms` : '';
        _uiRenderInspectorDrawer();
        return;
    }

    const pane = getActivePane(tab);
    if (!pane) {
        locEl.textContent = t('status_ready');
        selEl.textContent = t('status_zero_items');
        mixEl.innerHTML = '';
        if (mixSep) mixSep.classList.add('hidden');
        diskEl.textContent = '';
        _uiRenderInspectorDrawer();
        return;
    }

    const locText = _uiFormatLocationDisplay(pane.location, pane.mixMeta);
    locEl.textContent = pane.isStale ? `${locText} ${t('status_modified_tag')}` : locText;
    locEl.setAttribute('data-tooltip', locText);

    const total = Array.isArray(pane.entries) ? pane.entries.length : 0;
    const hasFilter = !!(pane.filter && pane.filter.trim());
    const visibleCount = hasFilter
        ? pane.entries.filter((e) => _uiMatchesFilter(e, pane.filter)).length
        : total;

    const selectedEntries = _uiGetSelectedEntries(pane);
    const selectedCount = pane.selectedKeys ? pane.selectedKeys.size : 0;
    const selectedBytes = selectedEntries.reduce((sum, e) => sum + (e.isDir ? 0 : (Number(e.size) || 0)), 0);

    let selText = hasFilter
        ? t('status_items_filtered', { visible: visibleCount, total })
        : t(total === 1 ? 'status_items_one' : 'status_items_many', { count: total });

    if (selectedCount > 0) {
        selText += ` · ${t(selectedCount === 1 ? 'status_selected_one' : 'status_selected_many', { count: selectedCount })}`;
        if (selectedBytes > 0) {
            selText += ` (${formatBytes(selectedBytes)})`;
        }
    }
    selEl.textContent = selText;

    const badges = [];
    if (isMixLocation(pane.location) && pane.mixMeta) {
        const m = pane.mixMeta;
        badges.push(`<span class="meta-chip meta-chip-game" data-tooltip="${escapeHtml(t('tt_mix_game', { game: _uiGetGameLongLabel(m.game) }))}">${escapeHtml(_uiGetGameShortLabel(m.game))}</span>`);
        if (m.isEncrypted) {
            badges.push(`<span class="meta-chip meta-chip-enc" data-tooltip="${escapeHtml(t('tt_mix_enc'))}">ENC</span>`);
        }
        if (m.hasChecksum) {
            if (m.checksumValid === true) {
                badges.push(`<span class="meta-chip meta-chip-sha-ok" data-tooltip="${escapeHtml(t('tt_mix_sha_ok'))}">SHA-1 ✓</span>`);
            } else if (m.checksumValid === false) {
                badges.push(`<span class="meta-chip meta-chip-sha-bad" data-tooltip="${escapeHtml(t('tt_mix_sha_bad'))}">SHA-1 ✗</span>`);
            } else {
                badges.push(`<span class="meta-chip meta-chip-sha" data-tooltip="${escapeHtml(t('tt_mix_sha'))}">SHA-1</span>`);
            }
        }
        if (Array.isArray(m.warnings) && m.warnings.length > 0) {
            badges.push(`<span class="meta-chip meta-chip-warn" data-tooltip="${escapeHtml(m.warnings.join('\n'))}">⚠ ${m.warnings.length}</span>`);
        }
    } else if (isBagLocation(pane.location) && pane.bagMeta) {
        const bm = pane.bagMeta;
        const soundCount = Number(bm.soundCount || 0);
        const pcmCount = Number(bm.pcmCount || 0);
        const imaCount = Number(bm.imaCount || 0);
        const deadBytes = Number(bm.deadBytes || 0);
        badges.push(`<span class="meta-chip meta-chip-bag" data-tooltip="${escapeHtml(t('tt_bag_badge', { bag: bm.bagName || pane.location.bagName || '', idx: bm.idxName || pane.location.idxName || '' }))}">BAG</span>`);
        badges.push(`<span class="meta-chip meta-chip-lmd" data-tooltip="${escapeHtml(t('tt_bag_sounds_chip', { count: soundCount, pcm: pcmCount, ima: imaCount }))}">${escapeHtml(t(soundCount === 1 ? 'bag_sounds_one' : 'bag_sounds_many', { count: soundCount }))}</span>`);
        if (imaCount > 0 || pcmCount > 0) {
            const codecLabel = (imaCount > 0 && pcmCount > 0)
                ? `IMA ${imaCount} · PCM ${pcmCount}`
                : (imaCount > 0 ? 'IMA-ADPCM' : 'PCM 16-bit');
            badges.push(`<span class="meta-chip meta-chip-game" data-tooltip="${escapeHtml(t('tt_bag_codecs_chip', { pcm: pcmCount, ima: imaCount }))}">${escapeHtml(codecLabel)}</span>`);
        }
        if (deadBytes > 0) {
            badges.push(`<span class="meta-chip meta-chip-warn" data-tooltip="${escapeHtml(t('tt_bag_dead_bytes', { size: formatBytes(deadBytes, 'auto') }))}">⚠ ${escapeHtml(formatBytes(deadBytes, 'auto'))}</span>`);
        }
    }
    mixEl.innerHTML = badges.join('');
    if (mixSep) mixSep.classList.toggle('hidden', badges.length === 0);

    const diskParts = [];
    const effClip = getEffectiveClipboardSummary();
    if (effClip && effClip.count > 0) {
        const modeTxt = effClip.mode === 'cut' ? t('status_clipboard_cut') : t('status_clipboard_copy');
        diskParts.push(t('status_clipboard_info', { count: effClip.count, mode: modeTxt }));
    }
    if (pane.diskFreeBytes !== null && pane.diskFreeBytes !== undefined) {
        diskParts.push(t('status_disk_free', { size: formatBytes(pane.diskFreeBytes, 'auto') }));
    }
    diskEl.textContent = diskParts.join('  |  ');

    _uiRenderInspectorDrawer();
}

/* ==========================================================================
   TOOLBAR & MENU STATE SYNCHRONIZATION
   ========================================================================== */

export function updateToolbarState() {
    const tab = getActiveTab();
    const isExplorer = !!(tab && tab.kind === 'explorer');
    const pane = isExplorer ? getActivePane(tab) : null;
    const hasLocation = !!(pane && pane.location);
    const inMix = !!(hasLocation && isMixLocation(pane.location));
    const inBag = !!(hasLocation && isBagLocation(pane.location));
    const inDisk = !!(hasLocation && !inMix && !inBag);

    const selCount = (pane && pane.selectedKeys) ? pane.selectedKeys.size : 0;
    const hasSelection = isExplorer && selCount > 0;
    const hasSingleSelection = isExplorer && selCount === 1;

    const effClip = getEffectiveClipboardSummary();
    const hasClip = !!(effClip && effClip.count > 0);
    const clipBagIncompatible = !!(hasClip && inBag && effClip.bagCompatible === false);
    const canPaste = isExplorer && hasLocation && hasClip && !clipBagIncompatible;
    const canCut = hasSelection;
    const hasOpenPip = typeof _uiPipCountProvider === 'function' && Number(_uiPipCountProvider() || 0) > 0;
    const winState = typeof _uiWindowStateProvider === 'function' ? (_uiWindowStateProvider() || null) : null;
    const winTabCount = (winState && Number.isFinite(Number(winState.tabCount)))
        ? Number(winState.tabCount)
        : state.tabs.length;
    const winCount = (winState && Number.isFinite(Number(winState.windowCount)))
        ? Number(winState.windowCount)
        : 1;

    const enabledMap = {
        'new-tab': true,
        'new-window': true,
        'detach-active-tab': winTabCount > 1,
        'merge-all-windows': winCount > 1,
        'open-folder': true,
        'open-mix': true,
        'recents-menu': true,
        'new-menu': isExplorer && hasLocation,
        'toolbar-new-menu': isExplorer && hasLocation,
        'new-mix': inDisk || inMix,
        'new-bag': inDisk || inMix,
        'new-csf': inDisk || inMix,
        'new-fnt': inDisk || inMix,
        'new-text': inDisk || inMix,
        'new-pal': inDisk || inMix,
        'new-shp': inDisk || inMix,
        'new-tmp': inDisk || inMix,
        'new-image': inDisk || inMix,
        'new-audio': inDisk || inMix || inBag,
        'new-vpl': inDisk || inMix,
        'new-vxl': inDisk || inMix,
        'new-hva': inDisk || inMix,
        'new-binary': inDisk || inMix,
        'compact-bag': inBag,
        'mix-properties': inMix,
        'verify-checksum': inMix,
        'repair-mix': inMix,
        'open-in-explorer': hasLocation,
        'manage-profiles': true,
        'close-tab': state.tabs.length > 1,
        'reopen-tab': state.closedTabs.length > 0,
        'exit': true,
        'new-folder': inDisk,
        'copy': hasSelection,
        'cut': canCut,
        'paste': canPaste,
        'duplicate': hasSelection,
        'rename': hasSingleSelection,
        'delete': hasSelection,
        'delete-silent': hasSelection,
        'select-all': isExplorer && hasLocation,
        'invert-selection': isExplorer && hasLocation,
        'deselect-all': hasSelection,
        'preferences': true,
        'toggle-split': isExplorer,
        'toggle-inspector': true,
        'toggle-tasks': true,
        'col-type-menu': true,
        'toggle-col-type-disk': true,
        'toggle-col-type-mix': true,
        'toggle-col-type-mappack': true,
        'toggle-col-type-bag': true,
        'toggle-col-id': true,
        'toggle-col-offset': true,
        'toggle-col-checkboxes': true,
        'reload-pane': isExplorer && hasLocation,
        'reload-all': state.tabs.some((t) => t.kind === 'explorer'),
        'pip-cascade': hasOpenPip,
        'pip-tile': hasOpenPip,
        'pip-minimize-all': hasOpenPip,
        'pip-close-all': hasOpenPip,
        'open-search': true,
        'focus-filter': isExplorer && hasLocation,
        'search-active-pane': isExplorer && hasLocation,
        'search-all-tabs': state.tabs.some((t) => t.kind === 'explorer'),
        'shortcuts': true,
        'about': true
    };

    const drawerOpen = isRightDrawerOpen();
    const activeMap = {
        'toggle-split': !!(isExplorer && tab.splitEnabled),
        'toggle-inspector': drawerOpen && _uiDrawerMode === 'inspector',
        'toggle-tasks': drawerOpen && _uiDrawerMode === 'tasks',
        'toggle-col-type-disk': state.prefs.showTypeDisk !== false,
        'toggle-col-type-mix': state.prefs.showTypeMix !== false,
        'toggle-col-type-mappack': state.prefs.showTypeMapPack !== false,
        'toggle-col-type-bag': state.prefs.showTypeBag !== false,
        'toggle-col-id': state.prefs.showIdHex !== false,
        'toggle-col-offset': !!state.prefs.showOffset,
        'toggle-col-checkboxes': !!state.prefs.showCheckboxes
    };

    document.querySelectorAll('#quickToolbar [data-action]').forEach((btn) => {
        const action = btn.getAttribute('data-action');
        if (action in enabledMap) {
            btn.disabled = !enabledMap[action];
            btn.classList.toggle('disabled', !enabledMap[action]);
        }
        if (action in activeMap) {
            btn.classList.toggle('active', !!activeMap[action]);
        }
        if (action === 'cut') {
            btn.setAttribute('data-tooltip', t('tt_cut'));
        }
        if (action === 'paste' && clipBagIncompatible) {
            btn.setAttribute('data-tooltip', t('tt_paste_bag_audio_only'));
        } else if (action === 'paste') {
            btn.setAttribute('data-tooltip', t('tt_paste'));
        }
    });

    document.querySelectorAll('#mainMenu [data-action]').forEach((item) => {
        const action = item.getAttribute('data-action');
        if (action in enabledMap) {
            item.classList.toggle('disabled', !enabledMap[action]);
            if (action === 'new-menu' && !enabledMap[action]) {
                closeTopMenuSubmenus();
            }
        }
        if (action in activeMap) {
            item.classList.toggle('menu-checked', !!activeMap[action]);
        }
    });
}

/* ==========================================================================
   TOP MENU BAR CASCADING SUBMENUS
   ========================================================================== */

function _uiPositionTopSubmenu(triggerEl, submenuEl) {
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    submenuEl.style.left = '-9999px';
    submenuEl.style.top = '-9999px';

    const trRect = triggerEl.getBoundingClientRect();
    const subRect = submenuEl.getBoundingClientRect();

    let left = trRect.right - 2;
    let flipLeft = false;
    if (left + subRect.width > vw - pad) {
        left = trRect.left - subRect.width + 2;
        flipLeft = true;
    }
    left = Math.max(pad, Math.min(vw - subRect.width - pad, left));

    let top = trRect.top - 4;
    if (top + subRect.height > vh - pad) {
        top = Math.max(pad, vh - subRect.height - pad);
    }
    if (top < pad) top = pad;

    submenuEl.classList.toggle('flip-left', flipLeft);
    submenuEl.style.left = `${Math.round(left)}px`;
    submenuEl.style.top = `${Math.round(top)}px`;
}

export function closeTopMenuSubmenus(scopeEl = null) {
    const root = scopeEl || document;
    root.querySelectorAll('#mainMenu .menu-submenu-item.submenu-open, .menu-submenu-item.submenu-open').forEach((item) => {
        item.classList.remove('submenu-open');
        const trigger = item.querySelector('.menu-submenu-trigger');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
        const sub = item.querySelector('.menu-submenu');
        if (sub) {
            sub.classList.remove('flip-left');
            sub.style.left = '-9999px';
            sub.style.top = '-9999px';
        }
    });
}

export function initMenuSubmenus() {
    if (_uiMenuSubmenusBound) return;
    const mainMenu = document.getElementById('mainMenu');
    if (!mainMenu) return;
    _uiMenuSubmenusBound = true;

    const submenuItems = Array.from(mainMenu.querySelectorAll('.menu-submenu-item'));
    submenuItems.forEach((item) => {
        const trigger = item.querySelector('.menu-submenu-trigger');
        const submenu = item.querySelector('.menu-submenu');
        if (!trigger || !submenu) return;

        let closeTimer = null;
        const cancelClose = () => {
            if (closeTimer) {
                clearTimeout(closeTimer);
                closeTimer = null;
            }
        };

        const openSubmenu = () => {
            cancelClose();
            if (trigger.classList.contains('disabled')) return;
            const parentDropdown = item.closest('.menu-dropdown');
            if (parentDropdown) {
                parentDropdown.querySelectorAll('.menu-submenu-item.submenu-open').forEach((other) => {
                    if (other !== item) {
                        other.classList.remove('submenu-open');
                        const otherTrigger = other.querySelector('.menu-submenu-trigger');
                        if (otherTrigger) otherTrigger.setAttribute('aria-expanded', 'false');
                    }
                });
            }
            item.classList.add('submenu-open');
            trigger.setAttribute('aria-expanded', 'true');
            _uiPositionTopSubmenu(trigger, submenu);
        };

        const scheduleClose = () => {
            cancelClose();
            closeTimer = setTimeout(() => {
                closeTimer = null;
                item.classList.remove('submenu-open');
                trigger.setAttribute('aria-expanded', 'false');
                submenu.classList.remove('flip-left');
                submenu.style.left = '-9999px';
                submenu.style.top = '-9999px';
            }, 120);
        };

        item.addEventListener('mouseenter', openSubmenu);
        item.addEventListener('mouseleave', scheduleClose);
        trigger.addEventListener('focus', openSubmenu);
        trigger.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (trigger.classList.contains('disabled')) return;
            if (item.classList.contains('submenu-open')) {
                _uiPositionTopSubmenu(trigger, submenu);
            } else {
                openSubmenu();
            }
        });
        submenu.addEventListener('mouseenter', cancelClose);
        submenu.addEventListener('click', (e) => {
            const act = e.target && e.target.closest ? e.target.closest('.menu-action') : null;
            if (act && act.classList.contains('disabled')) {
                e.preventDefault();
                e.stopPropagation();
            }
        });

        const parentDropdown = item.closest('.menu-dropdown');
        if (parentDropdown) {
            Array.from(parentDropdown.children).forEach((sibling) => {
                if (sibling === item || !sibling.classList.contains('menu-action')) return;
                sibling.addEventListener('mouseenter', () => {
                    cancelClose();
                    item.classList.remove('submenu-open');
                    trigger.setAttribute('aria-expanded', 'false');
                    submenu.classList.remove('flip-left');
                    submenu.style.left = '-9999px';
                    submenu.style.top = '-9999px';
                });
            });
        }
    });

    window.addEventListener('resize', () => closeTopMenuSubmenus());
    window.addEventListener('blur', () => closeTopMenuSubmenus());
}

/* ==========================================================================
   SPLIT VIEW RESIZER
   ========================================================================== */

export function initSplitResizer(resizerEl, leftEl, rightEl, tab) {
    if (!resizerEl || !leftEl || !rightEl) return;

    const applyRatio = (ratio) => {
        const clamped = Math.min(0.8, Math.max(0.2, Number(ratio) || 0.5));
        if (tab) tab.splitRatio = clamped;
        leftEl.style.flex = `0 0 ${(clamped * 100).toFixed(2)}%`;
        rightEl.style.flex = '1 1 0';
    };

    applyRatio(tab && typeof tab.splitRatio === 'number' ? tab.splitRatio : 0.5);

    resizerEl.addEventListener('dblclick', () => {
        applyRatio(0.5);
        savePersistedState();
    });

    resizerEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const container = resizerEl.parentElement;
        if (!container) return;

        resizerEl.classList.add('dragging');
        document.body.style.cursor = 'ew-resize';

        const onMove = (moveEv) => {
            const rect = container.getBoundingClientRect();
            if (rect.width <= 0) return;
            const ratio = (moveEv.clientX - rect.left) / rect.width;
            applyRatio(ratio);
        };

        const onUp = () => {
            resizerEl.classList.remove('dragging');
            document.body.style.cursor = '';
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            savePersistedState();
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    });
}

/* ==========================================================================
   COLLAPSIBLE INSPECTOR DRAWER (FUTURE PREVIEWERS SLOT)
   ========================================================================== */

function _uiBindInspectorResizer() {
    if (_uiInspectorResizerBound) return;
    const resizer = document.getElementById('inspectorResizer');
    const drawer = document.getElementById('inspectorDrawer');
    if (!resizer || !drawer) return;
    _uiInspectorResizerBound = true;

    resizer.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const startX = e.clientX;
        const startWidth = drawer.getBoundingClientRect().width;
        resizer.classList.add('dragging');
        document.body.style.cursor = 'ew-resize';

        const onMove = (moveEv) => {
            const delta = startX - moveEv.clientX;
            const wsEl = document.getElementById('workspace') || document.body;
            const wsWidth = wsEl ? wsEl.getBoundingClientRect().width : window.innerWidth;
            const maxWidth = Math.max(240, Math.floor(wsWidth * 0.65));
            const nextWidth = Math.min(maxWidth, Math.max(240, startWidth + delta));
            drawer.style.width = `${Math.round(nextWidth)}px`;
        };

        const onUp = () => {
            resizer.classList.remove('dragging');
            document.body.style.cursor = '';
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            const finalWidth = Math.round(drawer.getBoundingClientRect().width);
            if (Number.isFinite(finalWidth) && finalWidth >= 240) {
                state.prefs.inspectorWidth = Math.min(1400, Math.max(240, finalWidth));
                savePersistedState();
            }
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    });
}

function _uiSetDrawerOpenState(nextOpen, opts = {}) {
    const drawer = document.getElementById('inspectorDrawer');
    const resizer = document.getElementById('inspectorResizer');
    if (!drawer) return false;

    const open = !!nextOpen;
    drawer.classList.toggle('collapsed', !open);
    if (resizer) {
        resizer.classList.toggle('collapsed', !open);
    }

    if (open) {
        if (typeof state.prefs.inspectorWidth === 'number' && Number.isFinite(state.prefs.inspectorWidth) && state.prefs.inspectorWidth >= 240) {
            drawer.style.width = `${Math.min(1400, Math.round(state.prefs.inspectorWidth))}px`;
        }
        _uiBindInspectorResizer();
    } else if (document.body) {
        document.body.classList.remove('pane-focus-outside');
    }

    state.prefs.showInspector = open;
    if (!(opts && opts.skipSave)) {
        savePersistedState();
    }
    return open;
}

export function syncDrawerChrome() {
    const drawer = document.getElementById('inspectorDrawer');
    if (!drawer) return;
    const titleEl = drawer.querySelector('.inspector-title');
    const inspBody = document.getElementById('inspectorBody');
    const tasksBody = document.getElementById('tasksBody');
    const pipBtn = document.getElementById('inspectorPipBtn');
    const isTasks = _uiDrawerMode === 'tasks';

    drawer.dataset.mode = _uiDrawerMode;
    if (inspBody) inspBody.hidden = isTasks;
    if (tasksBody) tasksBody.hidden = !isTasks;

    if (titleEl) {
        const key = isTasks ? 'tasks_title' : 'inspector_title';
        titleEl.setAttribute('data-i18n', key);
        titleEl.textContent = t(key);
    }
    if (pipBtn && isTasks) {
        const isPipOpen = typeof _uiTasksPipStateProvider === 'function' && !!_uiTasksPipStateProvider();
        pipBtn.hidden = false;
        pipBtn.classList.toggle('active', isPipOpen);
    }
}

export function setDrawerMode(mode, opts = {}) {
    const nextMode = mode === 'tasks' ? 'tasks' : 'inspector';
    _uiDrawerMode = nextMode;

    if (typeof opts.open === 'boolean') {
        _uiSetDrawerOpenState(opts.open, opts);
    }

    syncDrawerChrome();
    updateToolbarState();

    const open = isRightDrawerOpen();
    if (!open) {
        _uiRenderInspectorDrawer();
        return _uiDrawerMode;
    }

    if (nextMode === 'tasks') {
        const tasksBody = document.getElementById('tasksBody');
        if (tasksBody && typeof _uiTasksRenderer === 'function') {
            _uiTasksRenderer(tasksBody);
        }
    } else {
        _uiRenderInspectorDrawer();
    }
    return _uiDrawerMode;
}

export function closeRightDrawer(opts = {}) {
    _uiSetDrawerOpenState(false, opts);
    syncDrawerChrome();
    updateToolbarState();
    _uiRenderInspectorDrawer();
    return false;
}

export function toggleInspectorDrawer(force, opts = {}) {
    const drawer = document.getElementById('inspectorDrawer');
    if (!drawer) return false;

    const currentlyOpen = isRightDrawerOpen();
    if (typeof force === 'boolean') {
        if (force) {
            setDrawerMode('inspector', { ...opts, open: true });
            return true;
        }
        return closeRightDrawer(opts);
    }

    if (currentlyOpen && _uiDrawerMode === 'tasks') {
        setDrawerMode('inspector', { ...opts, open: true });
        return true;
    }

    const nextOpen = !currentlyOpen;
    setDrawerMode('inspector', { ...opts, open: nextOpen });
    return nextOpen;
}

export function toggleTasksDrawer(force, opts = {}) {
    const drawer = document.getElementById('inspectorDrawer');
    if (!drawer) return false;

    const currentlyOpen = isRightDrawerOpen();
    if (typeof force === 'boolean') {
        if (force) {
            setDrawerMode('tasks', { ...opts, open: true });
            return true;
        }
        if (_uiDrawerMode === 'tasks') {
            return closeRightDrawer(opts);
        }
        return currentlyOpen;
    }

    if (currentlyOpen && _uiDrawerMode === 'tasks') {
        return closeRightDrawer(opts);
    }

    setDrawerMode('tasks', { ...opts, open: true });
    return true;
}

/* ==========================================================================
   CASCADING DARK CONTEXT MENU (SUPPORTS NESTED item.children SUBMENUS)
   ========================================================================== */

function _uiCloseSubmenusFrom(depth = 0) {
    while (_uiOpenSubmenus.length > depth) {
        const entry = _uiOpenSubmenus.pop();
        if (entry && entry.triggerEl) {
            entry.triggerEl.classList.remove('submenu-open');
        }
        if (entry && entry.menuEl && entry.menuEl.parentNode) {
            entry.menuEl.parentNode.removeChild(entry.menuEl);
        }
    }
}

function _uiPositionFloatingMenu(menuEl, x, y, anchorRect = null) {
    const pad = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    menuEl.style.left = '-9999px';
    menuEl.style.top = '-9999px';
    menuEl.classList.add('active');

    const rect = menuEl.getBoundingClientRect();
    let left = x;
    let top = y;

    if (anchorRect) {
        // Cascading submenu: open to the right by default, flip left if overflowing viewport
        left = anchorRect.right - 2;
        top = anchorRect.top - 4;
        if (left + rect.width > vw - pad) {
            left = anchorRect.left - rect.width + 2;
        }
    } else {
        if (left + rect.width > vw - pad) {
            left = Math.max(pad, vw - rect.width - pad);
        }
    }

    if (top + rect.height > vh - pad) {
        top = Math.max(pad, vh - rect.height - pad);
    }
    if (left < pad) left = pad;
    if (top < pad) top = pad;

    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(top)}px`;
}

function _uiPopulateMenuContainer(container, items, depth) {
    container.innerHTML = '';

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item) continue;

        if (item.type === 'separator' || item.separator) {
            const div = document.createElement('div');
            div.className = 'context-menu-divider';
            container.appendChild(div);
            continue;
        }

        const hasChildren = Array.isArray(item.children) && item.children.length > 0;
        const row = document.createElement('div');
        row.className = 'context-menu-item';
        if (item.disabled) row.classList.add('disabled');
        if (item.danger) row.classList.add('context-menu-danger');
        if (item.checked) row.classList.add('checked');
        if (item.bold) row.classList.add('context-menu-default');
        if (hasChildren) row.classList.add('has-submenu');
        if (item.tooltip) row.setAttribute('data-tooltip', item.tooltip);

        if (item.icon) {
            const iconSpan = document.createElement('span');
            iconSpan.className = 'context-menu-icon';
            if (typeof item.icon === 'string' && item.icon.trim().startsWith('<svg')) {
                iconSpan.innerHTML = item.icon;
            } else if (typeof item.icon === 'string' && ICONS[item.icon]) {
                iconSpan.innerHTML = ICONS[item.icon];
            } else {
                iconSpan.textContent = String(item.icon);
            }
            row.appendChild(iconSpan);
        }

        const labelSpan = document.createElement('span');
        labelSpan.textContent = String(item.label || '');
        row.appendChild(labelSpan);

        if (item.shortcut && !hasChildren) {
            const scSpan = document.createElement('span');
            scSpan.className = 'context-menu-shortcut';
            scSpan.textContent = String(item.shortcut);
            row.appendChild(scSpan);
        }

        if (hasChildren) {
            const arrow = document.createElement('span');
            arrow.className = 'context-menu-arrow';
            arrow.textContent = '▸';
            row.appendChild(arrow);

            row.addEventListener('mouseenter', () => {
                if (item.disabled) return;
                _uiCloseSubmenusFrom(depth);
                row.classList.add('submenu-open');
                const subEl = document.createElement('div');
                subEl.className = 'context-submenu';
                subEl.setAttribute('role', 'menu');
                subEl.style.zIndex = String(100010 + depth);
                _uiPopulateMenuContainer(subEl, item.children, depth + 1);
                document.body.appendChild(subEl);
                _uiPositionFloatingMenu(subEl, 0, 0, row.getBoundingClientRect());
                _uiOpenSubmenus.push({ triggerEl: row, menuEl: subEl });
            });
        } else {
            row.addEventListener('mouseenter', () => {
                _uiCloseSubmenusFrom(depth);
            });
        }

        row.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (item.disabled) return;
            if (hasChildren && !item.onClick) {
                if (!row.classList.contains('submenu-open')) {
                    _uiCloseSubmenusFrom(depth);
                    row.classList.add('submenu-open');
                    const subEl = document.createElement('div');
                    subEl.className = 'context-submenu';
                    subEl.setAttribute('role', 'menu');
                    subEl.style.zIndex = String(100010 + depth);
                    _uiPopulateMenuContainer(subEl, item.children, depth + 1);
                    document.body.appendChild(subEl);
                    _uiPositionFloatingMenu(subEl, 0, 0, row.getBoundingClientRect());
                    _uiOpenSubmenus.push({ triggerEl: row, menuEl: subEl });
                }
                return;
            }
            hideAllPopups();
            if (typeof item.onClick === 'function') {
                item.onClick();
            }
        });

        container.appendChild(row);
    }
}

function _uiDismissContextMenus() {
    const ctx = document.getElementById('contextMenu');
    if (ctx) {
        ctx.classList.remove('active');
        ctx.style.left = '-9999px';
        ctx.style.top = '-9999px';
    }
    const tabCtx = document.getElementById('tabContextMenu');
    if (tabCtx) {
        tabCtx.classList.remove('active');
        tabCtx.style.left = '-9999px';
        tabCtx.style.top = '-9999px';
    }
    const toolbarNewBtn = document.getElementById('btnToolbarNew');
    if (toolbarNewBtn) {
        toolbarNewBtn.classList.remove('active');
        toolbarNewBtn.setAttribute('aria-expanded', 'false');
    }
    _uiCloseSubmenusFrom(0);
}

function _uiEnsureContextGlobalHandlers() {
    if (_uiContextBound) return;
    _uiContextBound = true;

    document.addEventListener('mousedown', (e) => {
        const target = e.target;
        if (target && target.closest && (
            target.closest('#contextMenu') ||
            target.closest('.context-submenu') ||
            target.closest('#tabContextMenu') ||
            target.closest('#btnToolbarNew')
        )) {
            return;
        }
        _uiDismissContextMenus();
    }, true);

    document.addEventListener('contextmenu', (e) => {
        const target = e.target;
        if (target && target.closest && (
            target.closest('#tabContextMenu') ||
            target.closest('.chrome-tab') ||
            target.closest('#contextMenu') ||
            target.closest('.context-submenu')
        )) {
            return;
        }
        const tabCtx = document.getElementById('tabContextMenu');
        if (tabCtx && tabCtx.classList.contains('active')) {
            tabCtx.classList.remove('active');
            tabCtx.style.left = '-9999px';
            tabCtx.style.top = '-9999px';
        }
    }, true);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const ctx = document.getElementById('contextMenu');
            const tabCtx = document.getElementById('tabContextMenu');
            const hadMenu =
                (ctx && ctx.classList.contains('active')) ||
                (tabCtx && tabCtx.classList.contains('active')) ||
                _uiOpenSubmenus.length > 0;
            if (hadMenu) {
                hideAllPopups();
            }
        }
    });

    window.addEventListener('blur', () => hideAllPopups());
    window.addEventListener('resize', () => hideAllPopups());
}

export function ensurePopupDismissHandlers() {
    _uiEnsureContextGlobalHandlers();
}

export function showContextMenu(x, y, items = []) {
    const menu = document.getElementById('contextMenu');
    if (!menu || !Array.isArray(items) || items.length === 0) return;

    _uiEnsureContextGlobalHandlers();
    hideAllPopups();

    _uiPopulateMenuContainer(menu, items, 0);
    _uiPositionFloatingMenu(menu, x, y, null);
}

export function hideAllPopups() {
    _uiCloseSubmenusFrom(0);
    closeTopMenuSubmenus();

    const ctx = document.getElementById('contextMenu');
    if (ctx) {
        ctx.classList.remove('active');
        ctx.style.left = '-9999px';
        ctx.style.top = '-9999px';
    }

    const tabCtx = document.getElementById('tabContextMenu');
    if (tabCtx) {
        tabCtx.classList.remove('active');
        tabCtx.style.left = '-9999px';
        tabCtx.style.top = '-9999px';
    }

    const tabsDropdown = document.getElementById('tabsDropdown');
    if (tabsDropdown) tabsDropdown.classList.remove('active');

    const tabsDropdownBtn = document.getElementById('tabsDropdownBtn');
    if (tabsDropdownBtn) tabsDropdownBtn.classList.remove('active');

    document.querySelectorAll('#mainMenu .menu-item.active').forEach((el) => {
        el.classList.remove('active');
    });

    document.querySelectorAll('.search-history-dropdown.active, .scope-add-dropdown.active, .palette-popover.active').forEach((el) => {
        el.classList.remove('active');
    });

    document.querySelectorAll('.search-history-btn.active, #profilesQuickBtn.active, .palette-pill.active').forEach((el) => {
        el.classList.remove('active');
    });

    const toolbarNewBtn = document.getElementById('btnToolbarNew');
    if (toolbarNewBtn) {
        toolbarNewBtn.classList.remove('active');
        toolbarNewBtn.setAttribute('aria-expanded', 'false');
    }

    const profDropdown = document.getElementById('profilesQuickDropdown');
    if (profDropdown) profDropdown.classList.remove('active');

    if (typeof _uiTooltipHideFn === 'function') {
        _uiTooltipHideFn();
    }

    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('ame:popups-hidden'));
    }
}

/* ==========================================================================
   HIGH-DPI PHYSICAL-PIXEL HELPERS & MONITOR-SWITCH DPR OBSERVER
   ========================================================================== */

const _uiDprWatchers = new Set();
let _uiDprBound = false;
let _uiDprLastValue = 1;
let _uiDprMediaQuery = null;

export function getDevicePixelRatio() {
    if (typeof window === 'undefined') return 1;
    const raw = Number(window.devicePixelRatio);
    return (Number.isFinite(raw) && raw > 0) ? raw : 1;
}

export function snapElementToPixel(el) {
    if (!el || typeof document === 'undefined' || !document.contains(el)) return;
    const dpr = getDevicePixelRatio();
    // Avoid CSS transform on canvas elements or wrappers: in Chromium/WebView2 D3D11
    // compositing, fractional translate() can stack on top of Blink's own ReplacedPainter
    // pixel snap and shift the GPU quad onto a .5 texel boundary. Snap via layout offsets.
    if (el.style.transform) el.style.transform = '';
    const cs = (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function')
        ? window.getComputedStyle(el)
        : null;
    const pos = cs ? cs.position : '';

    if (pos === 'absolute' || pos === 'fixed') {
        const prevX = Number(el.dataset.ameSnapX) || 0;
        const prevY = Number(el.dataset.ameSnapY) || 0;
        if (prevX !== 0 && el.style.left === el.dataset.ameSnapAppliedLeft) {
            const curL = parseFloat(el.style.left);
            if (Number.isFinite(curL)) el.style.left = `${curL - prevX}px`;
            el.dataset.ameSnapX = '0';
        }
        if (prevY !== 0 && el.style.top === el.dataset.ameSnapAppliedTop) {
            const curT = parseFloat(el.style.top);
            if (Number.isFinite(curT)) el.style.top = `${curT - prevY}px`;
            el.dataset.ameSnapY = '0';
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        const dx = (Math.round(rect.left * dpr) / dpr) - rect.left;
        const dy = (Math.round(rect.top * dpr) / dpr) - rect.top;
        if (Math.abs(dx) > 0.001) {
            const baseL = parseFloat(el.style.left);
            const resolvedL = Number.isFinite(baseL) ? baseL : (cs ? (parseFloat(cs.left) || 0) : 0);
            el.style.left = `${resolvedL + dx}px`;
            el.dataset.ameSnapX = String(dx);
            el.dataset.ameSnapAppliedLeft = el.style.left;
        }
        if (Math.abs(dy) > 0.001) {
            const baseT = parseFloat(el.style.top);
            const resolvedT = Number.isFinite(baseT) ? baseT : (cs ? (parseFloat(cs.top) || 0) : 0);
            el.style.top = `${resolvedT + dy}px`;
            el.dataset.ameSnapY = String(dy);
            el.dataset.ameSnapAppliedTop = el.style.top;
        }
        return;
    }

    el.style.left = '';
    el.style.top = '';
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const dx = (Math.round(rect.left * dpr) / dpr) - rect.left;
    const dy = (Math.round(rect.top * dpr) / dpr) - rect.top;
    if (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001) {
        if (pos === 'static') el.style.position = 'relative';
        if (Math.abs(dx) > 0.001) el.style.left = `${dx}px`;
        if (Math.abs(dy) > 0.001) el.style.top = `${dy}px`;
    }
}

function _uiNotifyDprWatchers(dprChanged) {
    const dpr = getDevicePixelRatio();
    _uiDprWatchers.forEach((cb) => {
        try {
            cb({ dprChanged, dpr });
        } catch (_) {}
    });
}

function _uiRebindDprMediaQuery() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    if (_uiDprMediaQuery) {
        try {
            _uiDprMediaQuery.removeEventListener('change', _uiHandleDprMediaChange);
        } catch (_) {}
        _uiDprMediaQuery = null;
    }
    const cur = getDevicePixelRatio();
    _uiDprMediaQuery = window.matchMedia(`(resolution: ${cur}dppx)`);
    try {
        _uiDprMediaQuery.addEventListener('change', _uiHandleDprMediaChange);
    } catch (_) {}
}

function _uiHandleDprMediaChange() {
    const cur = getDevicePixelRatio();
    const changed = Math.abs(cur - _uiDprLastValue) > 0.001;
    _uiDprLastValue = cur;
    _uiRebindDprMediaQuery();
    _uiNotifyDprWatchers(changed || true);
}

function _uiHandleWindowResizeForDpr() {
    const cur = getDevicePixelRatio();
    const changed = Math.abs(cur - _uiDprLastValue) > 0.001;
    if (changed) {
        _uiDprLastValue = cur;
        _uiRebindDprMediaQuery();
    }
    _uiNotifyDprWatchers(changed);
}

export function watchDevicePixelRatio(callback) {
    if (typeof callback !== 'function') return () => {};
    if (!_uiDprBound && typeof window !== 'undefined') {
        _uiDprBound = true;
        _uiDprLastValue = getDevicePixelRatio();
        window.addEventListener('resize', _uiHandleWindowResizeForDpr);
        _uiRebindDprMediaQuery();
    }
    _uiDprWatchers.add(callback);
    return () => {
        _uiDprWatchers.delete(callback);
    };
}
