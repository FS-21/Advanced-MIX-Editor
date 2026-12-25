/**
 * Advanced MIX Editor — Automatic GitHub Releases Update Checker
 * Checks GitHub Releases API asynchronously without blocking startup and
 * persists preferences exclusively via Advanced-MIX-Editor.ini.
 */

import {
    APP_NAME,
    APP_VERSION,
    GITHUB_LATEST_RELEASE_API,
    GITHUB_RELEASES_URL,
    ICONS
} from './constants.js';
import { api, isNativeApp, listenEvent } from './native_bridge.js';
import { state, savePersistedState, formatBytes } from './state.js';
import { escapeHtml, showNotification } from './ui.js';
import { t } from '../i18n/index.js';
import { _dlgMountDialog, _dlgRunModal } from '../dialogs/dialog_base.js';

export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const _UPD_STARTUP_DELAY_MS = 2000;
const _UPD_FETCH_TIMEOUT_MS = 6000;

let _updInitialized = false;
let _updAutoCheckInFlight = null;
let _updManualCheckInFlight = null;
let _updDialogOpen = false;

/**
 * Parses a SemVer string (with optional leading "v"/"V", prerelease, and build metadata).
 * Returns null if the core numeric version cannot be parsed safely.
 */
export function parseSemver(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().replace(/^[vV]/, '');
    if (!trimmed) return null;

    const withoutBuild = trimmed.split('+', 1)[0];
    const dashIdx = withoutBuild.indexOf('-');
    const corePart = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
    const prePart = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : '';

    const parts = corePart.split('.');
    if (parts.length < 1 || parts.length > 3) return null;

    const nums = [];
    for (let i = 0; i < 3; i++) {
        if (i < parts.length) {
            if (!/^\d+$/.test(parts[i])) return null;
            nums.push(Number.parseInt(parts[i], 10));
        } else {
            nums.push(0);
        }
    }

    const prerelease = prePart
        ? prePart.split('.').filter((seg) => seg.length > 0)
        : [];

    return {
        major: nums[0],
        minor: nums[1],
        patch: nums[2],
        prerelease
    };
}

/**
 * Compares two SemVer strings according to SemVer 2.0.0 precedence rules.
 * Returns 1 when remoteTag > localVersion, -1 when remoteTag < localVersion,
 * and 0 when equal or when either version string is invalid.
 */
export function compareSemver(remoteTag, localVersion) {
    const a = parseSemver(remoteTag);
    const b = parseSemver(localVersion);
    if (!a || !b) return 0;

    if (a.major !== b.major) return a.major > b.major ? 1 : -1;
    if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
    if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

    const aHasPre = a.prerelease.length > 0;
    const bHasPre = b.prerelease.length > 0;
    if (!aHasPre && !bHasPre) return 0;
    if (!aHasPre && bHasPre) return 1;
    if (aHasPre && !bHasPre) return -1;

    const len = Math.max(a.prerelease.length, b.prerelease.length);
    for (let i = 0; i < len; i++) {
        if (i >= a.prerelease.length) return -1;
        if (i >= b.prerelease.length) return 1;

        const segA = a.prerelease[i];
        const segB = b.prerelease[i];
        if (segA === segB) continue;

        const numA = /^\d+$/.test(segA);
        const numB = /^\d+$/.test(segB);
        if (numA && numB) {
            const valA = Number.parseInt(segA, 10);
            const valB = Number.parseInt(segB, 10);
            if (valA !== valB) return valA > valB ? 1 : -1;
        } else if (numA && !numB) {
            return -1;
        } else if (!numA && numB) {
            return 1;
        } else {
            return segA > segB ? 1 : -1;
        }
    }

    return 0;
}

function _updNormalizeTagKey(tag) {
    return String(tag || '').trim().replace(/^[vV]/, '').toLowerCase();
}

function _updFormatDisplayTag(tag) {
    const clean = String(tag || '').trim().replace(/^[vV]/, '');
    return clean ? `v${clean}` : '';
}

function _updIsSafeHttpUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    return /^https?:\/\/[^\s"'<>|`\\]+$/i.test(trimmed);
}

export async function openExternalUrl(url) {
    if (!_updIsSafeHttpUrl(url)) return false;
    const target = url.trim();
    try {
        if (isNativeApp() && api && typeof api.openUrl === 'function') {
            await api.openUrl(target);
            return true;
        }
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
            window.open(target, '_blank', 'noopener,noreferrer');
            return true;
        }
    } catch (_) {
        showNotification(t('upd_open_url_error'), 'error', 4000);
    }
    return false;
}

function _updDetectPlatform() {
    if (typeof navigator === 'undefined') return 'windows';
    const ua = String(navigator.userAgent || '').toLowerCase();
    const plat = String(navigator.platform || '').toLowerCase();
    if (plat.includes('win') || ua.includes('windows')) return 'windows';
    if (plat.includes('mac') || ua.includes('macintosh') || ua.includes('mac os')) return 'macos';
    if (plat.includes('linux') || ua.includes('linux')) return 'linux';
    return 'windows';
}

function _updNormalizeReleaseAssets(assets) {
    if (!Array.isArray(assets) || assets.length === 0) return [];
    return assets
        .filter((item) => (
            item
            && typeof item.name === 'string'
            && item.name.trim().length > 0
            && typeof item.browser_download_url === 'string'
            && /^https:\/\//i.test(item.browser_download_url.trim())
        ))
        .map((item) => ({
            name: item.name.trim(),
            size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
            downloadUrl: item.browser_download_url.trim()
        }));
}

function _updSelectPlatformAsset(assets) {
    const valid = _updNormalizeReleaseAssets(assets);
    if (valid.length === 0) return null;

    const platform = _updDetectPlatform();
    const patterns = platform === 'windows'
        ? [/\.exe$/i, /\.msi$/i, /win.*\.zip$/i, /\.zip$/i]
        : (platform === 'macos'
            ? [/\.dmg$/i, /\.pkg$/i, /\.app\.tar\.gz$/i, /\.zip$/i]
            : [/\.appimage$/i, /\.deb$/i, /\.rpm$/i, /\.tar\.gz$/i]);

    for (let i = 0; i < patterns.length; i++) {
        const match = valid.find((item) => patterns[i].test(item.name));
        if (match) {
            return match;
        }
    }

    return null;
}

function _updSelectSelfUpdateAsset(validAssets, installKind) {
    if (!Array.isArray(validAssets) || validAssets.length === 0) return null;
    if (installKind === 'windows_portable') {
        return validAssets.find((a) => /^advanced-mix-editor\.zip$/i.test(a.name))
            || validAssets.find((a) => /\.zip$/i.test(a.name))
            || validAssets.find((a) => /\.exe$/i.test(a.name))
            || null;
    }
    if (installKind === 'linux_appimage') {
        return validAssets.find((a) => /\.appimage$/i.test(a.name)) || null;
    }
    if (installKind === 'macos_app') {
        return validAssets.find((a) => /\.app\.tar\.gz$/i.test(a.name)) || null;
    }
    return null;
}

function _updSelectChecksumsAsset(validAssets, platform) {
    if (!Array.isArray(validAssets) || validAssets.length === 0) return null;
    if (platform === 'macos') {
        return validAssets.find((a) => /^sha256sums-macos\.txt$/i.test(a.name))
            || validAssets.find((a) => /^sha256sums\.txt$/i.test(a.name))
            || null;
    }
    return validAssets.find((a) => /^sha256sums\.txt$/i.test(a.name)) || null;
}

function _updFormatPublishedDate(isoString) {
    if (typeof isoString !== 'string' || !isoString.trim()) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return '';
    try {
        const loc = (state && state.prefs && state.prefs.language) ? state.prefs.language : 'en';
        return new Intl.DateTimeFormat(loc, {
            year: 'numeric',
            month: 'short',
            day: 'numeric'
        }).format(d);
    } catch (_) {
        const pad = (v) => String(v).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }
}

function _updTrimTrailingUrlPunctuation(rawUrl) {
    let url = String(rawUrl || '');
    let suffix = '';
    while (url.length > 0) {
        const last = url[url.length - 1];
        if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?') {
            suffix = last + suffix;
            url = url.slice(0, -1);
            continue;
        }
        if (last === ')') {
            const opens = (url.match(/\(/g) || []).length;
            const closes = (url.match(/\)/g) || []).length;
            if (closes > opens) {
                suffix = last + suffix;
                url = url.slice(0, -1);
                continue;
            }
        }
        if (last === ']') {
            const opens = (url.match(/\[/g) || []).length;
            const closes = (url.match(/\]/g) || []).length;
            if (closes > opens) {
                suffix = last + suffix;
                url = url.slice(0, -1);
                continue;
            }
        }
        break;
    }
    return { url, suffix };
}

function _updRenderNotesLinkHtml(url, label) {
    const safeHref = escapeHtml(url);
    const safeLabel = escapeHtml(label);
    return `<a href="${safeHref}" class="upd-notes-link" data-external-url="${safeHref}" data-tooltip="${safeHref}">${safeLabel}</a>`;
}

function _updApplyInlineFormat(rawText) {
    const tokens = [];
    const stash = (html) => {
        const idx = tokens.length;
        tokens.push(html);
        return `\u0000UPD_TOK_${idx}\u0000`;
    };

    let work = String(rawText || '');

    // Preserve inline code spans verbatim so URLs inside backticks are not linkified.
    work = work.replace(/`([^`\n]+)`/g, (_, codeText) => stash(`<code>${escapeHtml(codeText)}</code>`));

    // Convert Markdown links [label](https://...) into safe external browser links.
    work = work.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (match, label, rawUrl) => {
        const cleanUrl = rawUrl.trim();
        if (!_updIsSafeHttpUrl(cleanUrl)) return match;
        return stash(_updRenderNotesLinkHtml(cleanUrl, label));
    });

    // Convert bare https:// or http:// URLs into clickable external browser links.
    work = work.replace(/https?:\/\/[^\s<>"']+/g, (match) => {
        const { url, suffix } = _updTrimTrailingUrlPunctuation(match);
        if (!_updIsSafeHttpUrl(url)) return match;
        return `${stash(_updRenderNotesLinkHtml(url, url))}${suffix}`;
    });

    let out = escapeHtml(work);
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\u0000UPD_TOK_(\d+)\u0000/g, (_, idxStr) => tokens[Number(idxStr)] || '');
    return out;
}

function _updFormatReleaseNotesHtml(rawBody) {
    const body = typeof rawBody === 'string' ? rawBody.trim() : '';
    if (!body) {
        return `<p class="upd-notes-empty">${escapeHtml(t('upd_no_notes'))}</p>`;
    }

    const lines = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const htmlParts = [];
    let inList = false;

    const closeList = () => {
        if (inList) {
            htmlParts.push('</ul>');
            inList = false;
        }
    };

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        if (!trimmed) {
            closeList();
            continue;
        }

        const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
        if (headingMatch) {
            closeList();
            htmlParts.push(`<div class="upd-notes-heading">${_updApplyInlineFormat(headingMatch[1])}</div>`);
            continue;
        }

        const bulletMatch = trimmed.match(/^[-*+]\s+(.+)$/);
        if (bulletMatch) {
            if (!inList) {
                htmlParts.push('<ul class="upd-notes-list">');
                inList = true;
            }
            htmlParts.push(`<li>${_updApplyInlineFormat(bulletMatch[1])}</li>`);
            continue;
        }

        closeList();
        htmlParts.push(`<p class="upd-notes-p">${_updApplyInlineFormat(trimmed)}</p>`);
    }

    closeList();
    return htmlParts.join('');
}

async function _updFetchLatestRelease() {
    if (typeof fetch !== 'function') {
        return { status: 'error' };
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller
        ? setTimeout(() => {
            try {
                controller.abort();
            } catch (_) {}
        }, _UPD_FETCH_TIMEOUT_MS)
        : null;

    try {
        const response = await fetch(GITHUB_LATEST_RELEASE_API, {
            method: 'GET',
            headers: {
                Accept: 'application/vnd.github+json'
            },
            cache: 'no-store',
            signal: controller ? controller.signal : undefined
        });

        if (response.status === 404) {
            return { status: 'not_found', httpStatus: 404 };
        }
        if (response.status === 403 || response.status === 429) {
            return { status: 'rate_limited', httpStatus: response.status };
        }
        if (!response.ok) {
            return { status: 'error', httpStatus: response.status };
        }

        const data = await response.json();
        if (!data || typeof data !== 'object' || typeof data.tag_name !== 'string') {
            return { status: 'no_stable_release' };
        }
        if (data.draft || data.prerelease) {
            return { status: 'no_stable_release' };
        }

        const tagName = data.tag_name.trim();
        if (!parseSemver(tagName)) {
            return { status: 'no_stable_release' };
        }

        const htmlUrl = _updIsSafeHttpUrl(data.html_url)
            ? data.html_url.trim()
            : GITHUB_RELEASES_URL;

        const validAssets = _updNormalizeReleaseAssets(data.assets);
        return {
            status: 'ok',
            release: {
                tagName,
                displayVersion: _updFormatDisplayTag(tagName),
                name: (typeof data.name === 'string' && data.name.trim()) ? data.name.trim() : tagName,
                body: typeof data.body === 'string' ? data.body : '',
                htmlUrl,
                publishedAt: typeof data.published_at === 'string' ? data.published_at : '',
                asset: _updSelectPlatformAsset(data.assets),
                assets: validAssets
            }
        };
    } catch (_) {
        return { status: 'error' };
    } finally {
        if (timeoutId !== null) {
            clearTimeout(timeoutId);
        }
    }
}

function _updCapabilityHintText(cap) {
    if (!cap || cap.supported) return '';
    if (cap.reason === 'notWritable') return t('upd_hint_not_writable');
    if (cap.reason === 'readOnlyVolume') return t('upd_hint_readonly_vol');
    if (cap.reason === 'systemPackage') return t('upd_hint_system_pkg');
    return '';
}

function _updFormatPhaseText(ev) {
    const phase = String((ev && ev.phase) || '');
    const done = Number((ev && ev.downloadedBytes) || 0);
    const total = Number((ev && ev.totalBytes) || 0);
    const pct = Number((ev && ev.percent) || 0);

    if (phase === 'downloading_checksum') {
        return { label: t('upd_phase_checksum'), meta: '', indeterminate: true, pct: 0 };
    }
    if (phase === 'downloading') {
        const meta = total > 0
            ? `${formatBytes(done)} / ${formatBytes(total)} · ${pct}%`
            : (done > 0 ? formatBytes(done) : '');
        return { label: t('upd_phase_downloading'), meta, indeterminate: total <= 0, pct };
    }
    if (phase === 'verifying') {
        return { label: t('upd_phase_verifying'), meta: 'SHA-256', indeterminate: true, pct: 100 };
    }
    if (phase === 'extracting') {
        return { label: t('upd_phase_extracting'), meta: '', indeterminate: true, pct: 100 };
    }
    if (phase === 'applying') {
        return { label: t('upd_phase_applying'), meta: '', indeterminate: true, pct: 100 };
    }
    if (phase === 'relaunching') {
        return { label: t('upd_phase_relaunching'), meta: '100%', indeterminate: false, pct: 100 };
    }
    return { label: t('upd_phase_downloading'), meta: '', indeterminate: true, pct: 0 };
}

export async function showUpdateAvailableDialog(release) {
    if (!release || _updDialogOpen) return 'dismissed';
    _updDialogOpen = true;

    let cap = null;
    if (isNativeApp() && api && typeof api.get_self_update_capability === 'function') {
        try {
            cap = await api.get_self_update_capability();
        } catch (_) {
            cap = null;
        }
    }

    const currentTag = _updFormatDisplayTag(APP_VERSION);
    const remoteTag = release.displayVersion || _updFormatDisplayTag(release.tagName);
    const publishedStr = _updFormatPublishedDate(release.publishedAt);
    const publishedHtml = publishedStr
        ? `<span class="upd-published-date">${escapeHtml(t('upd_published_on', { date: publishedStr }))}</span>`
        : '';

    const releaseAssets = Array.isArray(release.assets) ? release.assets : [];
    const asset = release.asset;
    const selfUpdateAsset = (cap && cap.supported)
        ? _updSelectSelfUpdateAsset(releaseAssets, cap.installKind)
        : null;
    const checksumsAsset = (cap && cap.supported)
        ? _updSelectChecksumsAsset(releaseAssets, cap.platform)
        : null;
    const canSelfUpdate = !!(cap && cap.supported && selfUpdateAsset && checksumsAsset);

    const downloadLabel = asset
        ? (asset.size > 0
            ? t('upd_btn_download_asset_size', { name: asset.name, size: formatBytes(asset.size) })
            : t('upd_btn_download_asset', { name: asset.name }))
        : '';

    const selfUpdateLabel = canSelfUpdate
        ? (selfUpdateAsset.size > 0
            ? t('upd_btn_update_now_size', { size: formatBytes(selfUpdateAsset.size) })
            : t('upd_btn_update_now'))
        : '';

    const primaryActionHtml = canSelfUpdate
        ? `<button type="button" class="btn btn-accent" id="dlgUpdBtnSelfUpdate"><span class="upd-btn-icon">${ICONS.refresh}</span><span id="dlgUpdBtnSelfUpdateText">${escapeHtml(selfUpdateLabel)}</span></button>`
        : (asset
            ? `<button type="button" class="btn btn-accent" id="dlgUpdBtnDownload"><span class="upd-btn-icon">${ICONS.download}</span><span>${escapeHtml(downloadLabel)}</span></button>`
            : '');

    const fallbackDownloadBtnHtml = (canSelfUpdate && asset)
        ? `<button type="button" class="btn btn-primary hidden" id="dlgUpdBtnFallbackDownload"><span class="upd-btn-icon">${ICONS.download}</span><span>${escapeHtml(downloadLabel)}</span></button>`
        : '';

    const githubBtnClass = (canSelfUpdate || asset) ? 'btn btn-primary' : 'btn btn-accent';
    const capHintText = !canSelfUpdate ? _updCapabilityHintText(cap) : '';
    const capHintHtml = capHintText
        ? `<div class="upd-cap-hint">${escapeHtml(capHintText)}</div>`
        : '';

    const dialog = _dlgMountDialog({
        title: t('upd_modal_title'),
        dialogClass: 'dialog-update',
        bodyHtml: `
            <div class="upd-hero">
                <div class="upd-hero-top">
                    <div class="upd-version-badges">
                        <span class="upd-ver-badge is-current" data-tooltip="${escapeHtml(t('upd_current_version'))}">${escapeHtml(currentTag)}</span>
                        <span class="upd-ver-arrow" aria-hidden="true">&#8594;</span>
                        <span class="upd-ver-badge is-latest" data-tooltip="${escapeHtml(t('upd_latest_version'))}">${escapeHtml(remoteTag)}</span>
                    </div>
                    ${publishedHtml}
                </div>
                <div class="upd-release-title">${escapeHtml(release.name || `${APP_NAME} ${remoteTag}`)}</div>
                ${capHintHtml}
            </div>
            <div class="upd-notes-section">
                <div class="upd-notes-label">${escapeHtml(t('upd_release_notes_label'))}</div>
                <div class="upd-notes-box">${_updFormatReleaseNotesHtml(release.body)}</div>
            </div>
            <div class="upd-progress-wrap hidden" id="dlgUpdProgressWrap">
                <div class="upd-progress-header">
                    <span class="upd-progress-label" id="dlgUpdProgressLabel"></span>
                    <span class="upd-progress-meta" id="dlgUpdProgressMeta"></span>
                </div>
                <div class="upd-progress-track">
                    <div class="upd-progress-fill" id="dlgUpdProgressFill"></div>
                </div>
            </div>
            <div class="upd-error-box hidden" id="dlgUpdErrorBox"></div>
        `,
        footerHtml: `
            <button type="button" class="btn btn-sm btn-cancel dialog-footer-spacer" id="dlgUpdBtnSkip">${escapeHtml(t('upd_btn_skip_version'))}</button>
            <div class="upd-footer-actions">
                <button type="button" class="btn btn-cancel" id="dlgUpdBtnLater">${escapeHtml(t('upd_btn_remind_later'))}</button>
                <button type="button" class="${githubBtnClass}" id="dlgUpdBtnGitHub"><span class="upd-btn-icon">${ICONS.external}</span><span>${escapeHtml(t('upd_btn_view_github'))}</span></button>
                ${fallbackDownloadBtnHtml}
                ${primaryActionHtml}
            </div>
        `
    });

    let unlistenProgress = null;
    let isUpdating = false;
    let isApplyingCritical = false;

    const cleanupListener = () => {
        if (typeof unlistenProgress === 'function') {
            try {
                unlistenProgress();
            } catch (_) {}
            unlistenProgress = null;
        }
    };

    return _dlgRunModal(dialog, 'later', (finish) => {
        const notesBox = dialog.querySelector('.upd-notes-box');
        const skipBtn = dialog.querySelector('#dlgUpdBtnSkip');
        const laterBtn = dialog.querySelector('#dlgUpdBtnLater');
        const githubBtn = dialog.querySelector('#dlgUpdBtnGitHub');
        const downloadBtn = dialog.querySelector('#dlgUpdBtnDownload');
        const selfUpdateBtn = dialog.querySelector('#dlgUpdBtnSelfUpdate');
        const selfUpdateText = dialog.querySelector('#dlgUpdBtnSelfUpdateText');
        const fallbackBtn = dialog.querySelector('#dlgUpdBtnFallbackDownload');
        const progressWrap = dialog.querySelector('#dlgUpdProgressWrap');
        const progressLabel = dialog.querySelector('#dlgUpdProgressLabel');
        const progressMeta = dialog.querySelector('#dlgUpdProgressMeta');
        const progressFill = dialog.querySelector('#dlgUpdProgressFill');
        const errorBox = dialog.querySelector('#dlgUpdErrorBox');
        const closeXBtn = dialog.querySelector('[data-dlg-close]');

        const setUpdatingUi = (active) => {
            isUpdating = active;
            if (skipBtn) skipBtn.disabled = active;
            if (githubBtn) githubBtn.disabled = active;
            if (selfUpdateBtn) selfUpdateBtn.disabled = active;
            if (closeXBtn) closeXBtn.disabled = active;
            if (laterBtn) {
                laterBtn.textContent = active ? t('dlg_btn_cancel') : t('upd_btn_remind_later');
                laterBtn.disabled = false;
            }
        };

        const renderProgress = (ev) => {
            if (!progressWrap || !progressLabel || !progressMeta || !progressFill) return;
            const info = _updFormatPhaseText(ev);
            progressWrap.classList.remove('hidden');
            progressLabel.textContent = info.label;
            progressMeta.textContent = info.meta;
            progressFill.classList.toggle('is-indeterminate', !!info.indeterminate);
            progressFill.style.width = info.indeterminate ? '100%' : `${Math.max(0, Math.min(100, info.pct))}%`;
            if (ev && (ev.phase === 'applying' || ev.phase === 'relaunching')) {
                isApplyingCritical = true;
                if (laterBtn) laterBtn.disabled = true;
            }
        };

        if (notesBox) {
            const handleNoteLinkActivation = (e) => {
                const linkEl = e.target && e.target.closest ? e.target.closest('a[data-external-url]') : null;
                if (!linkEl) return;
                e.preventDefault();
                const url = linkEl.getAttribute('data-external-url');
                if (url && _updIsSafeHttpUrl(url)) {
                    openExternalUrl(url);
                }
            };
            notesBox.addEventListener('click', handleNoteLinkActivation);
            notesBox.addEventListener('auxclick', (e) => {
                if (e.button === 1) handleNoteLinkActivation(e);
            });
        }

        if (skipBtn) {
            skipBtn.addEventListener('click', () => {
                if (isUpdating) return;
                if (state && state.prefs) {
                    state.prefs.skippedUpdateVersion = release.tagName;
                    savePersistedState(true);
                }
                showNotification(t('upd_skipped_notice', { version: remoteTag }), 'info', 3500);
                finish('skipped');
            });
        }

        if (laterBtn) {
            laterBtn.addEventListener('click', () => {
                if (isApplyingCritical) return;
                if (isUpdating) {
                    laterBtn.disabled = true;
                    api.cancel_self_update().catch(() => {});
                    return;
                }
                finish('later');
            });
        }

        if (githubBtn) {
            githubBtn.addEventListener('click', () => {
                if (isUpdating) return;
                openExternalUrl(release.htmlUrl || GITHUB_RELEASES_URL);
            });
        }

        if (downloadBtn && asset) {
            downloadBtn.addEventListener('click', () => {
                openExternalUrl(asset.downloadUrl);
            });
        }

        if (fallbackBtn && asset) {
            fallbackBtn.addEventListener('click', () => {
                openExternalUrl(asset.downloadUrl);
            });
        }

        if (selfUpdateBtn && canSelfUpdate) {
            selfUpdateBtn.addEventListener('click', async () => {
                if (isUpdating) return;
                if (errorBox) {
                    errorBox.classList.add('hidden');
                    errorBox.textContent = '';
                }
                if (fallbackBtn) {
                    fallbackBtn.classList.add('hidden');
                }
                isApplyingCritical = false;
                setUpdatingUi(true);
                renderProgress({ phase: 'downloading_checksum', downloadedBytes: 0, totalBytes: 0, percent: 0 });

                cleanupListener();
                unlistenProgress = await listenEvent('self-update-progress', (payload) => {
                    if (!payload || typeof payload !== 'object') return;
                    if (payload.phase === 'cancelled' || payload.phase === 'error') return;
                    renderProgress(payload);
                });

                try {
                    const res = await api.start_self_update({
                        assetUrl: selfUpdateAsset.downloadUrl,
                        assetName: selfUpdateAsset.name,
                        checksumsUrl: checksumsAsset.downloadUrl,
                        expectedSize: selfUpdateAsset.size > 0 ? selfUpdateAsset.size : null
                    });
                    if (res && res.status === 'cancelled') {
                        cleanupListener();
                        isApplyingCritical = false;
                        setUpdatingUi(false);
                        if (progressWrap) progressWrap.classList.add('hidden');
                        showNotification(t('upd_cancelled_notice'), 'info', 3000);
                        return;
                    }
                    if (res && res.status === 'relaunching') {
                        renderProgress({ phase: 'relaunching', downloadedBytes: 1, totalBytes: 1, percent: 100 });
                        return;
                    }
                } catch (err) {
                    cleanupListener();
                    isApplyingCritical = false;
                    setUpdatingUi(false);
                    if (progressWrap) progressWrap.classList.add('hidden');
                    const errMsg = (err && err.message) ? err.message : t('upd_self_update_failed');
                    if (errorBox) {
                        errorBox.textContent = errMsg;
                        errorBox.classList.remove('hidden');
                    }
                    if (selfUpdateText) {
                        selfUpdateText.textContent = t('upd_btn_retry');
                    }
                    if (fallbackBtn) {
                        fallbackBtn.classList.remove('hidden');
                    }
                }
            });
        }
    }, {
        beforeCancel: (finish) => {
            if (isApplyingCritical) return;
            if (isUpdating) {
                api.cancel_self_update().catch(() => {});
                return;
            }
            finish('later');
        }
    }).finally(() => {
        cleanupListener();
        _updDialogOpen = false;
    });
}

async function _updRunCheck({ manual = false, notify = true, beforeOpenModal = null } = {}) {
    if (!manual) {
        if (!state || !state.prefs || state.prefs.checkUpdatesOnStartup === false) {
            return { status: 'disabled', message: '', kind: 'info', release: null };
        }
        const lastTs = Number(state.prefs.lastUpdateCheckTs) || 0;
        if (Date.now() - lastTs < UPDATE_CHECK_INTERVAL_MS) {
            return { status: 'throttled', message: '', kind: 'info', release: null };
        }
    }

    const res = await _updFetchLatestRelease();

    if (res.status === 'ok' || res.status === 'not_found' || res.status === 'no_stable_release' || res.status === 'rate_limited') {
        if (state && state.prefs) {
            state.prefs.lastUpdateCheckTs = Date.now();
            savePersistedState();
        }
    }

    if (res.status === 'not_found' || res.status === 'no_stable_release') {
        const message = t('upd_no_releases_yet');
        if (manual && notify) {
            showNotification(message, 'info', 4500);
        }
        return { status: 'not_found', message, kind: 'info', release: null };
    }

    if (res.status !== 'ok' || !res.release) {
        const message = t('upd_check_error');
        if (manual && notify) {
            showNotification(message, 'warning', 4500);
        }
        return { status: 'error', message, kind: 'warning', release: null };
    }

    const release = res.release;
    const cmp = compareSemver(release.tagName, APP_VERSION);

    if (cmp <= 0) {
        const message = t('upd_up_to_date', { version: APP_VERSION });
        if (manual && notify) {
            showNotification(message, 'success', 4000);
        }
        return { status: 'up_to_date', message, kind: 'success', release };
    }

    if (!manual) {
        const skippedKey = _updNormalizeTagKey(state && state.prefs ? state.prefs.skippedUpdateVersion : '');
        const remoteKey = _updNormalizeTagKey(release.tagName);
        if (skippedKey && remoteKey && skippedKey === remoteKey) {
            return { status: 'skipped_version', message: '', kind: 'info', release };
        }
        if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) {
            return { status: 'deferred', message: '', kind: 'info', release };
        }
    }

    if (typeof beforeOpenModal === 'function') {
        try {
            beforeOpenModal(release);
        } catch (_) {}
    }

    await showUpdateAvailableDialog(release);
    return { status: 'update_available', message: '', kind: 'info', release };
}

export function checkForUpdates(options = {}) {
    const manual = !!(options && options.manual);
    if (manual) {
        if (_updManualCheckInFlight) return _updManualCheckInFlight;
        const task = _updRunCheck({
            manual: true,
            notify: options.notify !== false,
            beforeOpenModal: options.beforeOpenModal || null
        }).finally(() => {
            if (_updManualCheckInFlight === task) {
                _updManualCheckInFlight = null;
            }
        });
        _updManualCheckInFlight = task;
        return task;
    }

    if (_updAutoCheckInFlight || _updManualCheckInFlight) {
        return _updAutoCheckInFlight || _updManualCheckInFlight;
    }

    const task = _updRunCheck({
        manual: false,
        notify: false,
        beforeOpenModal: null
    }).finally(() => {
        if (_updAutoCheckInFlight === task) {
            _updAutoCheckInFlight = null;
        }
    });

    _updAutoCheckInFlight = task;
    return task;
}

export function initUpdateChecker() {
    if (_updInitialized) return;
    _updInitialized = true;

    if (typeof document !== 'undefined' && document.body && document.body.classList.contains('ame-pip-host')) {
        return;
    }
    if (!state || !state.prefs || state.prefs.checkUpdatesOnStartup === false) {
        return;
    }

    const lastTs = Number(state.prefs.lastUpdateCheckTs) || 0;
    if (Date.now() - lastTs < UPDATE_CHECK_INTERVAL_MS) {
        return;
    }

    setTimeout(() => {
        checkForUpdates({ manual: false }).catch(() => {});
    }, _UPD_STARTUP_DELAY_MS);
}
