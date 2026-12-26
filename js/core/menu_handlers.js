/**
 * Advanced MIX Editor — Menu Bar, Quick Toolbar, Saved Paths & Aliases Dropdown,
 * Global Keyboard Shortcuts, and Preferences Integration.
 */

import { MIX_GAMES, GITHUB_REPO_URL, ICONS } from './constants.js';
import { api } from './native_bridge.js';
import { checkForUpdates, openExternalUrl } from './update_checker.js';
import { t } from '../i18n/index.js';
import {
    matchesHotkey,
    matchHotkeyAction,
    isHotkeyRecording,
    syncMenuShortcuts
} from './hotkeys.js';
import {
    state,
    cloneLocation,
    isMixLocation,
    isBagLocation,
    getActiveTab,
    getActivePane,
    clearRecentLocations,
    savePersistedState
} from './state.js';
import {
    escapeHtml,
    showNotification,
    refreshTooltips,
    updateStatusBar,
    updateToolbarState,
    toggleInspectorDrawer,
    toggleTasksDrawer,
    setDrawerMode,
    closeRightDrawer,
    getDrawerMode,
    showContextMenu,
    hideAllPopups,
    initMenuSubmenus,
    closeTopMenuSubmenus
} from './ui.js';
import {
    hasActiveBackgroundTasks,
    confirmAbortTasksAndExit,
    openTasksInPip
} from './task_manager.js';
import {
    openNewBlankWindow,
    detachTabToNewWindow,
    mergeAllWindowsIntoCurrent
} from './window_manager.js';
import {
    showShortcutsDialog,
    showAboutDialog,
    showGameProfilesDialog,
    showPreferencesDialog
} from '../dialogs/index.js';
import {
    copySelected,
    cutSelected,
    pasteInto,
    duplicateSelected,
    createFolderInPane,
    createMixInPane,
    createBlankFileInPane,
    createNewVplInPane,
    openMixProperties,
    verifyActiveMixChecksum,
    renameSelected,
    deleteSelected
} from '../explorer/operations.js';
import {
    openPalettePopoverForActiveViewer,
    cycleActivePalette
} from '../viewers/media_viewer.js';
import {
    createNewBagInPane,
    compactBagInPane,
    toggleActiveAudioPlayback,
    isActiveAudioViewer,
    saveActiveAudioViewer,
    isAudioEditorFocused
} from '../viewers/audio_viewer.js';
import {
    isActiveVideoPlayer,
    toggleActiveVideoPlayback,
    stepActiveVideoFrame
} from '../viewers/video_viewer.js';
import {
    isActiveShpViewer,
    toggleActiveShpPlayback,
    stepActiveShpFrame,
    openPalettePopoverForActiveShpViewer,
    cycleActiveShpPalette
} from '../viewers/shp_viewer.js';
import {
    isActiveVxlViewer,
    isActiveVplViewer,
    saveActiveVplViewer,
    toggleActiveVxlPlayback,
    stepActiveVxlFrame,
    openPalettePopoverForActiveVxlViewer,
    cycleActiveVxlPalette
} from '../viewers/vxl_viewer.js';
import {
    createNewCsfInPane,
    isActiveCsfViewer,
    saveActiveCsfViewer
} from '../viewers/csf_viewer.js';
import {
    isActiveTextViewer,
    saveActiveTextViewer,
    isTextEditorFocused
} from '../viewers/text_hex_viewer.js';
import {
    isActiveTmpViewer,
    saveActiveTmpViewer,
    openActiveTmpPalettePopover,
    cycleActiveTmpPalette
} from '../viewers/tmp_viewer.js';
import {
    isActiveMapViewer,
    saveActiveMapViewer
} from '../viewers/map_viewer.js';
import {
    cascadePipWindows,
    tilePipWindows,
    minimizeAllPipWindows,
    closeAllPipWindows
} from '../viewers/pip_manager.js';
import { openMixRepairFlow } from '../explorer/mix_repair.js';
import {
    findPaneById,
    loadPaneLocation,
    reloadPane,
    navigatePaneBack,
    navigatePaneForward,
    navigatePaneUp,
    selectAllInPane,
    invertSelectionInPane,
    deselectAllInPane,
    focusActivePaneFilter,
    startPanePathEdit,
    refreshActivePanesDom,
    renderInspectorSlot,
    openActiveInspectorInPip,
    buildCreateNewMenuItems
} from '../explorer/pane.js';
import { buildScopeFromLocation, focusSearchQueryInput } from '../explorer/search.js';
import {
    openNewExplorerTab,
    openSearchTab,
    closeTab,
    reopenClosedTab,
    switchRelativeTab,
    toggleSplitView,
    reloadAllTabs,
    renderTabs
} from '../explorer/tabs.js';

let _menuInitialized = false;

function _menuIsEditableTarget(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
        const t = (el.type || 'text').toLowerCase();
        return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(t);
    }
    if (el.closest && el.closest('.ced-root, .ced-input-sink')) return true;
    return !!el.isContentEditable;
}

function _menuHasOpenDialog() {
    return !!document.querySelector('dialog[open]');
}

function _menuCloseTopMenus() {
    closeTopMenuSubmenus();
    document.querySelectorAll('#mainMenu .menu-item.active').forEach((el) => {
        el.classList.remove('active');
    });
}

function _menuDefaultPickDir() {
    const pane = getActivePane();
    if (pane && pane.location) {
        if (!isMixLocation(pane.location) && pane.location.path) {
            return pane.location.path;
        }
    }
    return state.lastDir || state.defaultDir || null;
}

export async function syncFileAssociationsMenuState() {
    const item = document.querySelector('#mainMenu [data-action="file-associations"]');
    if (!item) return;
    if (state.fileAssociationsSupported === false) {
        item.hidden = true;
        item.classList.remove('menu-checked');
        return;
    }
    item.hidden = false;
    try {
        const registered = await api.check_file_associations();
        item.classList.toggle('menu-checked', !!registered);
    } catch (_) {}
}

async function _menuToggleFileAssociations() {
    if (state.fileAssociationsSupported === false) return;
    try {
        const already = await api.check_file_associations();
        if (already) {
            await api.unregister_file_associations();
            showNotification(t('menu_assoc_removed'), 'info', 3500);
        } else {
            await api.register_file_associations();
            showNotification(t('menu_assoc_registered'), 'success', 3500);
        }
        await syncFileAssociationsMenuState();
    } catch (err) {
        showNotification(err && err.message ? err.message : t('menu_assoc_error'), 'error', 4500);
    }
}

async function _menuOpenFolderDialog() {
    try {
        const picked = await api.pick_folder({ defaultDir: _menuDefaultPickDir() });
        if (!picked) return;
        const loc = { kind: 'dir', path: picked };
        const tab = getActiveTab();
        const pane = getActivePane(tab);
        if (pane) {
            await loadPaneLocation(pane, loc, { pushHistory: true });
        } else {
            await openNewExplorerTab(loc, { activate: true });
        }
    } catch (err) {
        showNotification(err && err.message ? err.message : t('menu_open_folder_error'), 'error', 4000);
    }
}

async function _menuOpenMixDialog() {
    try {
        const files = await api.pick_mix_files({ defaultDir: _menuDefaultPickDir(), multiple: true });
        if (!Array.isArray(files) || files.length === 0) return;

        const tab = getActiveTab();
        const pane = getActivePane(tab);

        for (let i = 0; i < files.length; i++) {
            const loc = { kind: 'mix', rootPath: files[i], nestedChain: [] };
            if (i === 0 && pane && files.length === 1) {
                await loadPaneLocation(pane, loc, { pushHistory: true });
            } else {
                await openNewExplorerTab(loc, { activate: i === files.length - 1, insertAfterActive: true });
            }
        }
    } catch (err) {
        showNotification(err && err.message ? err.message : t('menu_open_mix_error'), 'error', 4000);
    }
}

async function _menuManageProfiles() {
    const changed = await showGameProfilesDialog();
    renderProfilesQuickDropdown();
    if (changed) {
        refreshActivePanesDom();
        updateStatusBar();
    }
}

async function _menuOpenPreferences(initialTab = 'general') {
    await showPreferencesDialog({ initialTab });
    await syncFileAssociationsMenuState();
    syncMenuShortcuts();
    renderTabs();
    refreshActivePanesDom();
    renderProfilesQuickDropdown();
    updateStatusBar();
    updateToolbarState();
    renderInspectorSlot(getActivePane(), true);
}

export async function dispatchAction(action) {
    if (!action || action === 'new-menu' || action === 'col-type-menu' || action === 'recents-menu') return;
    _menuCloseTopMenus();

    const tab = getActiveTab();
    const pane = getActivePane(tab);

    switch (action) {
        case 'new-tab':
            await openNewExplorerTab(null, { activate: true });
            break;
        case 'new-window':
            await openNewBlankWindow();
            break;
        case 'detach-active-tab':
            if (tab && state.tabs.length > 1) {
                await detachTabToNewWindow(tab.id);
            }
            break;
        case 'merge-all-windows':
            await mergeAllWindowsIntoCurrent();
            break;
        case 'open-folder':
            await _menuOpenFolderDialog();
            break;
        case 'open-mix':
            await _menuOpenMixDialog();
            break;
        case 'toolbar-new-menu': {
            const newBtn = document.getElementById('btnToolbarNew');
            if (newBtn && newBtn.classList.contains('active')) {
                hideAllPopups();
                break;
            }
            if (!pane || !pane.location) break;
            const items = buildCreateNewMenuItems(pane, { includeFolder: false });
            if (newBtn) {
                const rect = newBtn.getBoundingClientRect();
                showContextMenu(Math.round(rect.left), Math.round(rect.bottom + 4), items);
                newBtn.classList.add('active');
                newBtn.setAttribute('aria-expanded', 'true');
            }
            break;
        }
        case 'new-mix':
            if (pane) await createMixInPane(pane);
            break;
        case 'new-bag':
            if (pane) await createNewBagInPane(pane);
            break;
        case 'new-text':
            if (pane) await createBlankFileInPane(pane, 'text');
            break;
        case 'new-csf':
            if (pane) await createNewCsfInPane(pane);
            break;
        case 'new-pal':
            if (pane) await createBlankFileInPane(pane, 'palette');
            break;
        case 'new-shp':
            if (pane) await createBlankFileInPane(pane, 'shp');
            break;
        case 'new-tmp':
            if (pane) await createBlankFileInPane(pane, 'tmp');
            break;
        case 'new-image':
            if (pane) await createBlankFileInPane(pane, 'image');
            break;
        case 'new-audio':
            if (pane) await createBlankFileInPane(pane, 'audio');
            break;
        case 'new-vpl':
            if (pane) await createNewVplInPane(pane);
            break;
        case 'new-vxl':
            if (pane) await createBlankFileInPane(pane, 'vxl');
            break;
        case 'new-hva':
            if (pane) await createBlankFileInPane(pane, 'hva');
            break;
        case 'new-fnt':
            if (pane) await createBlankFileInPane(pane, 'fnt');
            break;
        case 'new-binary':
            if (pane) await createBlankFileInPane(pane, 'binary');
            break;
        case 'compact-bag':
            if (pane) await compactBagInPane(pane);
            break;
        case 'mix-properties':
            if (pane) await openMixProperties(pane);
            break;
        case 'repair-mix':
            if (pane) await openMixRepairFlow(pane);
            break;
        case 'verify-checksum':
            if (pane) await verifyActiveMixChecksum(pane);
            break;
        case 'open-in-explorer':
            if (pane && pane.location) {
                let loc = pane.location;
                if (isBagLocation(loc) && loc.parent) {
                    loc = loc.parent;
                }
                const targetPath = isMixLocation(loc) ? loc.rootPath : loc.path;
                if (targetPath) {
                    api.open_in_os_explorer({ path: targetPath }).catch((err) => {
                        showNotification(err && err.message ? err.message : t('menu_open_explorer_error'), 'error', 4000);
                    });
                }
            }
            break;
        case 'file-associations':
            await _menuToggleFileAssociations();
            break;
        case 'manage-profiles':
            await _menuManageProfiles();
            break;
        case 'preferences':
            await _menuOpenPreferences();
            break;
        case 'close-tab':
            if (tab) await closeTab(tab.id);
            break;
        case 'reopen-tab':
            await reopenClosedTab();
            break;
        case 'exit':
            if (hasActiveBackgroundTasks()) {
                await confirmAbortTasksAndExit();
                break;
            }
            try {
                await savePersistedState(true);
            } catch (_) {}
            api.force_exit_app().catch(() => window.close());
            break;

        case 'new-folder':
            if (pane) await createFolderInPane(pane);
            break;
        case 'copy':
            if (pane) copySelected(pane);
            break;
        case 'cut':
            if (pane) cutSelected(pane);
            break;
        case 'paste':
            if (pane) await pasteInto(pane);
            break;
        case 'duplicate':
            if (pane) await duplicateSelected(pane);
            break;
        case 'rename':
            if (pane) await renameSelected(pane);
            break;
        case 'delete':
            if (pane) await deleteSelected(pane);
            break;
        case 'delete-silent':
            if (pane) await deleteSelected(pane, { skipConfirm: true });
            break;
        case 'select-all':
            if (pane) selectAllInPane(pane);
            break;
        case 'invert-selection':
            if (pane) invertSelectionInPane(pane);
            break;
        case 'deselect-all':
            if (pane) deselectAllInPane(pane);
            break;

        case 'toggle-split':
            await toggleSplitView(tab);
            break;
        case 'toggle-inspector':
            toggleInspectorDrawer();
            break;
        case 'toggle-tasks':
            toggleTasksDrawer();
            break;
        case 'close-drawer':
            closeRightDrawer();
            break;
        case 'inspector-pip':
            if (getDrawerMode() === 'tasks') {
                await openTasksInPip();
            } else if (pane) {
                await openActiveInspectorInPip(pane);
            }
            break;
        case 'pip-cascade':
            cascadePipWindows();
            break;
        case 'pip-tile':
            tilePipWindows();
            break;
        case 'pip-minimize-all':
            minimizeAllPipWindows();
            break;
        case 'pip-close-all':
            await closeAllPipWindows();
            break;
        case 'toggle-col-type-disk':
            state.prefs.showTypeDisk = state.prefs.showTypeDisk === false;
            savePersistedState();
            refreshActivePanesDom();
            updateToolbarState();
            break;
        case 'toggle-col-type-mix':
            state.prefs.showTypeMix = state.prefs.showTypeMix === false;
            savePersistedState();
            refreshActivePanesDom();
            updateToolbarState();
            break;
        case 'toggle-col-type-mappack':
            state.prefs.showTypeMapPack = state.prefs.showTypeMapPack === false;
            savePersistedState();
            refreshActivePanesDom();
            updateToolbarState();
            break;
        case 'toggle-col-type-bag':
            state.prefs.showTypeBag = state.prefs.showTypeBag === false;
            savePersistedState();
            refreshActivePanesDom();
            updateToolbarState();
            break;
        case 'toggle-col-id':
            state.prefs.showIdHex = state.prefs.showIdHex === false;
            savePersistedState();
            refreshActivePanesDom();
            updateToolbarState();
            break;
        case 'toggle-col-offset':
            state.prefs.showOffset = !state.prefs.showOffset;
            savePersistedState();
            refreshActivePanesDom();
            updateToolbarState();
            break;
        case 'reload-pane':
            if (pane) await reloadPane(pane);
            break;
        case 'reload-all':
            await reloadAllTabs();
            renderTabs();
            showNotification(t('menu_reloaded_all_tabs'), 'info', 2200);
            break;
        case 'toggle-splash':
            state.prefs.showSplash = state.prefs.showSplash === false;
            if (document.documentElement) {
                document.documentElement.classList.toggle('no-splash', !state.prefs.showSplash);
            }
            savePersistedState(true);
            updateToolbarState();
            break;

        case 'open-search':
            openSearchTab([], '');
            break;
        case 'focus-filter':
            if (tab && tab.kind === 'search') {
                focusSearchQueryInput();
            } else {
                focusActivePaneFilter();
            }
            break;
        case 'search-active-pane':
            if (pane && pane.location) {
                openSearchTab([buildScopeFromLocation(pane.location)], '');
            } else {
                openSearchTab([], '');
            }
            break;
        case 'search-all-tabs':
            openSearchTab([], '', { useAllTabs: true });
            break;

        case 'shortcuts': {
            const scResult = await showShortcutsDialog();
            if (scResult === 'open-shortcuts-prefs') {
                await _menuOpenPreferences('shortcuts');
            }
            break;
        }
        case 'check-updates':
            await checkForUpdates({ manual: true });
            break;
        case 'open-github':
            await openExternalUrl(GITHUB_REPO_URL);
            break;
        case 'about':
            await showAboutDialog();
            break;

        default:
            break;
    }
}

/* ==========================================================================
   FILE > RECENT LOCATIONS SUBMENU (#menuRecentsSubmenu)
   ========================================================================== */

function _menuRecentLeafLabel(loc) {
    if (!loc || typeof loc !== 'object') return '';
    if (isBagLocation(loc)) {
        return String(loc.bagName || 'BAG');
    }
    if (isMixLocation(loc)) {
        const rootRaw = String(loc.rootPath || '');
        const rootBase = rootRaw.split(/[\\/]+/).filter(Boolean).pop() || rootRaw;
        const chain = Array.isArray(loc.nestedChain) ? loc.nestedChain : [];
        if (chain.length > 0) {
            const tail = chain.map((s) => s.name || `0x${(Number(s.id) >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ');
            return `${rootBase} › ${tail}`;
        }
        return rootBase;
    }
    const dirRaw = String(loc.path || '').replace(/[\\/]+$/, '');
    if (!dirRaw) return String(loc.path || '');
    if (/^[a-zA-Z]:$/.test(dirRaw)) return `${dirRaw}\\`;
    const leaf = dirRaw.split(/[\\/]+/).filter(Boolean).pop();
    return leaf || dirRaw;
}

function _menuRecentFullTooltip(loc) {
    if (!loc || typeof loc !== 'object') return '';
    if (isBagLocation(loc)) {
        const parentTxt = loc.parent ? _menuRecentFullTooltip(loc.parent) : '';
        return parentTxt ? `${parentTxt} › ${loc.bagName}` : String(loc.bagName || '');
    }
    if (isMixLocation(loc)) {
        const chain = Array.isArray(loc.nestedChain) ? loc.nestedChain : [];
        if (chain.length > 0) {
            const tail = chain.map((s) => s.name || `0x${(Number(s.id) >>> 0).toString(16).toUpperCase().padStart(8, '0')}`).join(' › ');
            return `${loc.rootPath} › ${tail}`;
        }
        return String(loc.rootPath || '');
    }
    return String(loc.path || '');
}

export function renderRecentsSubmenu() {
    const submenu = document.getElementById('menuRecentsSubmenu');
    if (!submenu) return;
    const list = Array.isArray(state.recentLocations) ? state.recentLocations : [];
    if (list.length === 0) {
        submenu.innerHTML = `<div class="menu-action disabled"><span>${escapeHtml(t('menu_recents_empty'))}</span></div>`;
        return;
    }
    const itemsHtml = list.map((loc, idx) => {
        const label = _menuRecentLeafLabel(loc);
        const fullPath = _menuRecentFullTooltip(loc);
        const iconSvg = isBagLocation(loc)
            ? (ICONS.audio || ICONS.mix || '')
            : (isMixLocation(loc) ? (ICONS.mix || '') : (ICONS.folder || ''));
        const badge = isBagLocation(loc)
            ? 'BAG'
            : (isMixLocation(loc) ? 'MIX' : '');
        const tip = t('tt_menu_recent_item', { path: fullPath });
        return `
            <div class="menu-action menu-recent-item" data-recent-idx="${idx}" data-tooltip="${escapeHtml(tip)}">
                <span class="menu-svg-icon">${iconSvg}</span>
                <span class="menu-recent-label">${escapeHtml(label)}</span>
                ${badge ? `<span class="shortcut">${badge}</span>` : ''}
            </div>
        `;
    }).join('');
    submenu.innerHTML = `
        ${itemsHtml}
        <div class="menu-divider"></div>
        <div class="menu-action" data-recent-clear="1">
            <span class="menu-svg-icon">${ICONS.trash || ''}</span>
            <span>${escapeHtml(t('menu_recents_clear'))}</span>
        </div>
    `;
    refreshTooltips(submenu);
}

function _menuOpenRecentLocation(loc, inNewTab) {
    if (!loc) return;
    const targetLoc = cloneLocation(loc);
    if (!targetLoc) return;
    _menuCloseTopMenus();
    if (inNewTab) {
        openNewExplorerTab(targetLoc, { activate: true, insertAfterActive: true });
        return;
    }
    const tab = getActiveTab();
    const pane = getActivePane(tab);
    if (pane) {
        loadPaneLocation(pane, targetLoc, { pushHistory: true });
    } else {
        openNewExplorerTab(targetLoc, { activate: true });
    }
}

/* ==========================================================================
   SAVED PATHS & ALIASES QUICK NAVIGATION DROPDOWN (#profilesQuickBtn)
   ========================================================================== */

function _menuGroupLabelForGame(gameId) {
    const found = MIX_GAMES.find((g) => g.id === gameId);
    if (found) return found.labelKey ? t(found.labelKey) : found.label;
    return t('prof_group_generic');
}

function _menuNavigateToProfile(profile, inNewTab) {
    if (!profile || !profile.path) return;
    hideAllPopups();
    const loc = { kind: 'dir', path: profile.path };
    if (inNewTab) {
        openNewExplorerTab(loc, { activate: true, insertAfterActive: true });
        return;
    }
    const tab = getActiveTab();
    const pane = getActivePane(tab);
    if (pane) {
        loadPaneLocation(pane, loc, { pushHistory: true });
    } else {
        openNewExplorerTab(loc, { activate: true });
    }
}

export function renderProfilesQuickDropdown() {
    const dropdown = document.getElementById('profilesQuickDropdown');
    if (!dropdown) return;

    const profiles = Array.isArray(state.gameProfiles) ? state.gameProfiles : [];
    const favorites = profiles.filter((p) => p.favorite);
    const others = profiles.filter((p) => !p.favorite);

    const renderItem = (p) => {
        const gCode = p.game && p.game !== 'other' ? p.game.toUpperCase() : '';
        const gameBadge = gCode ? `<span class="meta-chip meta-chip-game">${escapeHtml(gCode)}</span>` : '';
        const modBadge = p.isMod ? '<span class="meta-chip meta-chip-mod">MOD</span>' : '';
        const star = p.favorite ? '<span style="color:var(--warning); flex-shrink:0;">★</span>' : '';
        const tip = t('prof_tooltip', { name: p.name, path: p.path });
        return `
            <div class="profiles-dropdown-item" data-prof-id="${escapeHtml(p.id)}" data-tooltip="${escapeHtml(tip)}">
                ${star}
                <span class="profiles-dropdown-name">${escapeHtml(p.name)}</span>
                ${gameBadge}
                ${modBadge}
            </div>
        `;
    };

    let listHtml = '';
    if (profiles.length === 0) {
        listHtml = `
            <div class="search-history-empty">
                ${t('prof_dropdown_empty_html')}
            </div>
        `;
    } else {
        if (favorites.length > 0) {
            listHtml += `<div class="profiles-dropdown-section">${escapeHtml(t('prof_section_favorites'))}</div>`;
            listHtml += favorites.map(renderItem).join('');
        }

        // Group non-favorites cleanly by game (in canonical order) + generic aliases
        const gameOrder = ['td', 'ra1', 'ts', 'ra2', 'yr', 'other'];
        for (let i = 0; i < gameOrder.length; i++) {
            const gId = gameOrder[i];
            const groupItems = others.filter((p) => (p.game || 'other') === gId);
            if (groupItems.length === 0) continue;
            listHtml += `<div class="profiles-dropdown-section">${escapeHtml(_menuGroupLabelForGame(gId))}</div>`;
            listHtml += groupItems.map(renderItem).join('');
        }
    }

    dropdown.innerHTML = `
        <div class="profiles-dropdown-list">${listHtml}</div>
        <div class="profiles-dropdown-footer">
            <span style="font-size:11px; color:var(--text-muted);">${escapeHtml(t('prof_ctrl_click_hint'))}</span>
            <button type="button" class="btn btn-sm btn-accent" data-prof-manage>${escapeHtml(t('prof_manage_btn'))}</button>
        </div>
    `;

    dropdown.querySelectorAll('.profiles-dropdown-item').forEach((row) => {
        const pid = row.getAttribute('data-prof-id');
        const profile = state.gameProfiles.find((p) => p.id === pid);
        if (!profile) return;

        row.addEventListener('click', (e) => {
            e.stopPropagation();
            _menuNavigateToProfile(profile, e.ctrlKey || e.metaKey);
        });

        row.addEventListener('auxclick', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
                _menuNavigateToProfile(profile, true);
            }
        });
    });

    const manageBtn = dropdown.querySelector('[data-prof-manage]');
    if (manageBtn) {
        manageBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideAllPopups();
            _menuManageProfiles();
        });
    }

    refreshTooltips(dropdown);
}

/* ==========================================================================
   GLOBAL KEYBOARD SHORTCUTS & MENU INITIALIZATION
   ========================================================================== */

function _menuCanFireWhileTyping(inInput, e) {
    if (!inInput) return true;
    const ctrl = !!(e.ctrlKey || e.metaKey);
    const alt = !!e.altKey;
    const shift = !!e.shiftKey;
    const k = String(e.key || '').toLowerCase();
    if (ctrl && !alt) {
        if (!shift && (k === 'a' || k === 'c' || k === 'x' || k === 'v' || k === 'z' || k === 'y')) {
            return false;
        }
        if (shift && k === 'z') {
            return false;
        }
        return true;
    }
    if (alt) return true;
    return /^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(k);
}

function _menuBindKeyboardShortcuts() {
    window.addEventListener('keydown', (e) => {
        if (!e.key) return;
        if (isHotkeyRecording()) return;
        if (_menuHasOpenDialog()) return;

        const inInput = _menuIsEditableTarget(e.target);
        const targetNode = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        const inCodeEditor = !!(
            (targetNode && targetNode.closest && targetNode.closest('.ced-root, .ced-input-sink, .ced-find-bar, .ced-goto-bar'))
            || isTextEditorFocused()
        );
        const canFireInInput = _menuCanFireWhileTyping(inInput, e);

        // Always-active tab switching shortcuts (even inside filter/search inputs or code editor)
        if (canFireInInput && matchesHotkey('prev-tab', e)) {
            e.preventDefault();
            switchRelativeTab(-1);
            return;
        }
        if (canFireInInput && matchesHotkey('next-tab', e)) {
            e.preventDefault();
            switchRelativeTab(1);
            return;
        }

        // Keep editing, search, line, and navigation shortcuts strictly inside the focused code editor
        if (inCodeEditor) {
            const inPipWindow = !!(targetNode && targetNode.closest && targetNode.closest('.pip-window'));
            if (matchesHotkey('save-viewer', e) && !inPipWindow) {
                if (isActiveMapViewer()) {
                    e.preventDefault();
                    saveActiveMapViewer();
                } else if (isActiveTextViewer()) {
                    e.preventDefault();
                    saveActiveTextViewer();
                }
            }
            return;
        }

        if (canFireInInput) {
            if (matchesHotkey('new-tab', e)) {
                e.preventDefault();
                dispatchAction('new-tab');
                return;
            }
            if (matchesHotkey('reopen-tab', e)) {
                e.preventDefault();
                dispatchAction('reopen-tab');
                return;
            }
            if (matchesHotkey('close-tab', e)) {
                e.preventDefault();
                dispatchAction('close-tab');
                return;
            }
            if (matchesHotkey('toggle-split', e)) {
                e.preventDefault();
                dispatchAction('toggle-split');
                return;
            }
            if (matchesHotkey('open-search', e)) {
                e.preventDefault();
                dispatchAction('open-search');
                return;
            }
            if (matchesHotkey('focus-filter', e)) {
                e.preventDefault();
                dispatchAction('focus-filter');
                return;
            }
            if (matchesHotkey('edit-path', e)) {
                e.preventDefault();
                const pane = getActivePane();
                if (pane) startPanePathEdit(pane);
                return;
            }
            if (matchesHotkey('toggle-inspector', e)) {
                e.preventDefault();
                dispatchAction('toggle-inspector');
                return;
            }
            if (matchesHotkey('toggle-tasks', e)) {
                e.preventDefault();
                dispatchAction('toggle-tasks');
                return;
            }
            if (matchesHotkey('open-mix', e)) {
                e.preventDefault();
                dispatchAction('open-mix');
                return;
            }
            if (matchesHotkey('open-folder', e)) {
                e.preventDefault();
                dispatchAction('open-folder');
                return;
            }
            if (matchesHotkey('new-mix', e)) {
                e.preventDefault();
                dispatchAction('new-mix');
                return;
            }
            if (matchesHotkey('new-folder', e)) {
                e.preventDefault();
                dispatchAction('new-folder');
                return;
            }
            if (matchesHotkey('new-window', e)) {
                e.preventDefault();
                dispatchAction('new-window');
                return;
            }
            if (matchesHotkey('save-viewer', e)) {
                if (isActiveCsfViewer()) {
                    e.preventDefault();
                    saveActiveCsfViewer();
                    return;
                }
                if (isActiveTextViewer()) {
                    e.preventDefault();
                    saveActiveTextViewer();
                    return;
                }
                if (isActiveTmpViewer()) {
                    e.preventDefault();
                    saveActiveTmpViewer();
                    return;
                }
                if (isActiveMapViewer()) {
                    e.preventDefault();
                    saveActiveMapViewer();
                    return;
                }
                if (isActiveVplViewer()) {
                    e.preventDefault();
                    saveActiveVplViewer();
                    return;
                }
                if (isActiveAudioViewer() && !e.defaultPrevented) {
                    const inPipWindow = !!(targetNode && targetNode.closest && targetNode.closest('.pip-window'));
                    if (!inPipWindow) {
                        e.preventDefault();
                        saveActiveAudioViewer();
                        return;
                    }
                }
            }
            if (matchesHotkey('preferences', e)) {
                e.preventDefault();
                dispatchAction('preferences');
                return;
            }
            if (matchesHotkey('open-palette', e)) {
                if (!inInput) {
                    e.preventDefault();
                    if (isActiveVxlViewer()) {
                        openPalettePopoverForActiveVxlViewer();
                    } else if (isActiveShpViewer()) {
                        openPalettePopoverForActiveShpViewer();
                    } else if (isActiveTmpViewer()) {
                        openActiveTmpPalettePopover();
                    } else {
                        openPalettePopoverForActiveViewer();
                    }
                    return;
                }
                if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'r') {
                    e.preventDefault();
                    return;
                }
            }
            if (matchesHotkey('reload-all', e)) {
                e.preventDefault();
                dispatchAction('reload-all');
                return;
            }
            if (matchesHotkey('reload-pane', e)) {
                e.preventDefault();
                dispatchAction('reload-pane');
                return;
            }
            if (matchesHotkey('shortcuts', e)) {
                e.preventDefault();
                dispatchAction('shortcuts');
                return;
            }
            if (matchesHotkey('nav-back', e)) {
                e.preventDefault();
                const pane = getActivePane();
                if (pane) navigatePaneBack(pane);
                return;
            }
            if (matchesHotkey('nav-forward', e)) {
                e.preventDefault();
                const pane = getActivePane();
                if (pane) navigatePaneForward(pane);
                return;
            }
            if (matchesHotkey('mix-properties', e)) {
                const pane = getActivePane();
                if (pane && isMixLocation(pane.location)) {
                    e.preventDefault();
                    openMixProperties(pane);
                    return;
                }
            }
        }

        // Guard standard text editing shortcuts when typing in inputs
        if (inInput) return;

        if (matchesHotkey('viewer-play-pause', e)) {
            const activeEl = document.activeElement;
            const activeTag = activeEl ? (activeEl.tagName || '').toLowerCase() : '';
            const isInteractiveEl = ['button', 'a', 'select', 'summary'].includes(activeTag);
            const inModal = !!(activeEl && activeEl.closest && activeEl.closest('.modal-overlay'));
            if (!isInteractiveEl && !inModal) {
                const toggled = isActiveVideoPlayer()
                    ? toggleActiveVideoPlayback()
                    : (isActiveVxlViewer()
                        ? toggleActiveVxlPlayback()
                        : (isActiveShpViewer()
                            ? toggleActiveShpPlayback()
                            : toggleActiveAudioPlayback()));
                if (toggled) {
                    e.preventDefault();
                    return;
                }
            }
        }

        const isPrevFrame = matchesHotkey('viewer-prev-frame', e);
        const isNextFrame = !isPrevFrame && matchesHotkey('viewer-next-frame', e);
        if (isPrevFrame || isNextFrame) {
            const activeEl = document.activeElement;
            const activeTag = activeEl ? (activeEl.tagName || '').toLowerCase() : '';
            const isOtherRange = activeTag === 'input'
                && (activeEl.type || '').toLowerCase() === 'range'
                && !activeEl.hasAttribute('data-vv-seek')
                && !activeEl.hasAttribute('data-pip-seek')
                && !activeEl.hasAttribute('data-pip-fs-seek')
                && !activeEl.hasAttribute('data-shp-seek')
                && !activeEl.hasAttribute('data-vxl-slider')
                && !activeEl.hasAttribute('data-hva-slider');
            const hasOpenMenu = !!document.querySelector('.menu-item.active');
            const inModal = !!(activeEl && activeEl.closest && activeEl.closest('.modal-overlay'));
            if (activeTag !== 'select' && !isOtherRange && !hasOpenMenu && !inModal) {
                const delta = isPrevFrame ? -1 : 1;
                const stepped = isActiveVideoPlayer()
                    ? stepActiveVideoFrame(delta)
                    : (isActiveVxlViewer()
                        ? stepActiveVxlFrame(delta)
                        : (isActiveShpViewer()
                            ? stepActiveShpFrame(delta)
                            : stepActiveVideoFrame(delta)));
                if (stepped) {
                    e.preventDefault();
                    return;
                }
            }
        }

        // Keep clip editing shortcuts inside the focused audio waveform editor
        if (isAudioEditorFocused()) {
            const k = e.key.toLowerCase();
            const ctrl = e.ctrlKey || e.metaKey;
            const alt = e.altKey;
            const shift = e.shiftKey;
            if (ctrl && !alt && !shift && (k === 'c' || k === 'x' || k === 'v' || k === 'z' || k === 'y')) {
                return;
            }
            if (ctrl && !alt && shift && k === 'z') {
                return;
            }
            if (!ctrl && !alt && !shift && (e.key === 'Delete' || e.code === 'Delete')) {
                return;
            }
            if (e.key === 'Escape' && e.defaultPrevented) {
                return;
            }
        }

        if (matchesHotkey('copy', e)) {
            const selText = window.getSelection ? window.getSelection().toString() : '';
            if (selText.length > 0) return;
            e.preventDefault();
            dispatchAction('copy');
            return;
        }
        if (matchesHotkey('cut', e)) {
            e.preventDefault();
            dispatchAction('cut');
            return;
        }
        if (matchesHotkey('paste', e)) {
            e.preventDefault();
            dispatchAction('paste');
            return;
        }
        if (matchesHotkey('duplicate', e)) {
            e.preventDefault();
            dispatchAction('duplicate');
            return;
        }
        if (matchesHotkey('palette-prev', e)) {
            e.preventDefault();
            if (isActiveVxlViewer()) {
                cycleActiveVxlPalette(-1);
            } else if (isActiveShpViewer()) {
                cycleActiveShpPalette(-1);
            } else if (isActiveTmpViewer()) {
                cycleActiveTmpPalette(-1);
            } else {
                cycleActivePalette(-1);
            }
            return;
        }
        if (matchesHotkey('palette-next', e)) {
            e.preventDefault();
            if (isActiveVxlViewer()) {
                cycleActiveVxlPalette(1);
            } else if (isActiveShpViewer()) {
                cycleActiveShpPalette(1);
            } else if (isActiveTmpViewer()) {
                cycleActiveTmpPalette(1);
            } else {
                cycleActivePalette(1);
            }
            return;
        }
        if (matchesHotkey('select-all', e)) {
            e.preventDefault();
            dispatchAction('select-all');
            return;
        }
        if (matchesHotkey('rename', e)) {
            e.preventDefault();
            dispatchAction('rename');
            return;
        }
        if (matchesHotkey('delete-silent', e)) {
            e.preventDefault();
            dispatchAction('delete-silent');
            return;
        }
        if (matchesHotkey('delete', e)) {
            e.preventDefault();
            dispatchAction('delete');
            return;
        }
        if (matchesHotkey('deselect-all', e)) {
            if (document.fullscreenElement) {
                return;
            }
            hideAllPopups();
            const pane = getActivePane();
            if (pane && pane.selectedKeys.size > 0) {
                deselectAllInPane(pane);
            }
            return;
        }
        if (e.key === 'Escape' && !document.fullscreenElement) {
            hideAllPopups();
        }
    });

    // Support Mouse Back (button 3) and Mouse Forward (button 4) navigation & custom bindings
    const suppressMouseNavButton = (e) => {
        if (e.button === 3 || e.button === 4) {
            e.preventDefault();
        }
    };
    window.addEventListener('mousedown', suppressMouseNavButton);
    window.addEventListener('auxclick', suppressMouseNavButton);
    window.addEventListener('mouseup', (e) => {
        if (e.button !== 3 && e.button !== 4) return;
        e.preventDefault();
        if (isHotkeyRecording()) return;
        if (_menuHasOpenDialog()) return;

        const targetNode = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
        const paneEl = targetNode && targetNode.closest ? targetNode.closest('.explorer-pane[data-pane-id]') : null;
        const hoveredPane = paneEl ? findPaneById(paneEl.getAttribute('data-pane-id')) : null;
        const targetPane = hoveredPane || getActivePane();

        if (matchesHotkey('nav-back', e)) {
            if (targetPane) navigatePaneBack(targetPane);
            return;
        }
        if (matchesHotkey('nav-forward', e)) {
            if (targetPane) navigatePaneForward(targetPane);
            return;
        }
        if (matchesHotkey('nav-up', e)) {
            if (targetPane && targetPane.parentLocation) navigatePaneUp(targetPane);
            return;
        }
        if (matchesHotkey('prev-tab', e)) {
            switchRelativeTab(-1);
            return;
        }
        if (matchesHotkey('next-tab', e)) {
            switchRelativeTab(1);
            return;
        }
        if (matchesHotkey('palette-prev', e)) {
            if (isActiveVxlViewer()) cycleActiveVxlPalette(-1);
            else if (isActiveShpViewer()) cycleActiveShpPalette(-1);
            else if (isActiveTmpViewer()) cycleActiveTmpPalette(-1);
            else cycleActivePalette(-1);
            return;
        }
        if (matchesHotkey('palette-next', e)) {
            if (isActiveVxlViewer()) cycleActiveVxlPalette(1);
            else if (isActiveShpViewer()) cycleActiveShpPalette(1);
            else if (isActiveTmpViewer()) cycleActiveTmpPalette(1);
            else cycleActivePalette(1);
            return;
        }
        if (matchesHotkey('open-palette', e)) {
            if (isActiveVxlViewer()) openPalettePopoverForActiveVxlViewer();
            else if (isActiveShpViewer()) openPalettePopoverForActiveShpViewer();
            else if (isActiveTmpViewer()) openActiveTmpPalettePopover();
            else openPalettePopoverForActiveViewer();
            return;
        }
        if (matchesHotkey('viewer-prev-frame', e)) {
            if (isActiveVideoPlayer()) stepActiveVideoFrame(-1);
            else if (isActiveVxlViewer()) stepActiveVxlFrame(-1);
            else if (isActiveShpViewer()) stepActiveShpFrame(-1);
            return;
        }
        if (matchesHotkey('viewer-next-frame', e)) {
            if (isActiveVideoPlayer()) stepActiveVideoFrame(1);
            else if (isActiveVxlViewer()) stepActiveVxlFrame(1);
            else if (isActiveShpViewer()) stepActiveShpFrame(1);
            return;
        }
        if (matchesHotkey('viewer-play-pause', e)) {
            if (isActiveVideoPlayer()) toggleActiveVideoPlayback();
            else if (isActiveVxlViewer()) toggleActiveVxlPlayback();
            else if (isActiveShpViewer()) toggleActiveShpPlayback();
            else toggleActiveAudioPlayback();
            return;
        }
        const matched = matchHotkeyAction(e);
        if (matched) {
            dispatchAction(matched);
        }
    });
}

export function initMenuHandlers() {
    if (_menuInitialized) return;
    _menuInitialized = true;

    // Main menu dropdown open and hover switching
    const menuItems = Array.from(document.querySelectorAll('#mainMenu .menu-item'));
    menuItems.forEach((item) => {
        const btn = item.querySelector('.menu-btn');
        if (!btn) return;

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const wasActive = item.classList.contains('active');
            hideAllPopups();
            if (!wasActive) {
                item.classList.add('active');
            }
        });

        btn.addEventListener('mouseenter', () => {
            const anyOpen = menuItems.some((i) => i.classList.contains('active'));
            if (anyOpen) {
                _menuCloseTopMenus();
                item.classList.add('active');
            }
        });
    });

    // Wire cascading top-menu submenus and all [data-action] controls in menus, toolbar, and inspector header
    initMenuSubmenus();
    renderRecentsSubmenu();
    window.addEventListener('ame:recents-changed', renderRecentsSubmenu);
    const recentsSubmenu = document.getElementById('menuRecentsSubmenu');
    if (recentsSubmenu) {
        recentsSubmenu.addEventListener('click', (e) => {
            e.stopPropagation();
            const clearEl = e.target.closest('[data-recent-clear]');
            if (clearEl) {
                clearRecentLocations();
                _menuCloseTopMenus();
                return;
            }
            const itemEl = e.target.closest('[data-recent-idx]');
            if (!itemEl) return;
            const idx = Number(itemEl.getAttribute('data-recent-idx'));
            const loc = Array.isArray(state.recentLocations) ? state.recentLocations[idx] : null;
            if (loc) {
                _menuOpenRecentLocation(loc, e.ctrlKey || e.metaKey);
            }
        });
        recentsSubmenu.addEventListener('auxclick', (e) => {
            if (e.button !== 1) return;
            const itemEl = e.target.closest('[data-recent-idx]');
            if (!itemEl) return;
            e.preventDefault();
            e.stopPropagation();
            const idx = Number(itemEl.getAttribute('data-recent-idx'));
            const loc = Array.isArray(state.recentLocations) ? state.recentLocations[idx] : null;
            if (loc) {
                _menuOpenRecentLocation(loc, true);
            }
        });
    }
    const recentsTrigger = document.querySelector('#mainMenu [data-submenu="recents-menu"]');
    if (recentsTrigger) {
        recentsTrigger.addEventListener('mouseenter', renderRecentsSubmenu);
        recentsTrigger.addEventListener('focus', renderRecentsSubmenu);
    }
    document.querySelectorAll('#mainMenu [data-action], #quickToolbar [data-action], #inspectorPipBtn[data-action], #inspectorCloseBtn[data-action]').forEach((el) => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            if (el.disabled || el.classList.contains('disabled')) return;
            const action = el.getAttribute('data-action');
            if (action === 'new-menu' || el.hasAttribute('data-submenu')) return;
            dispatchAction(action);
        });
    });

    // Quick game profiles dropdown (#profilesQuickBtn)
    const profBtn = document.getElementById('profilesQuickBtn');
    const profDropdown = document.getElementById('profilesQuickDropdown');
    if (profBtn && profDropdown) {
        profBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = !profDropdown.classList.contains('active');
            hideAllPopups();
            if (willOpen) {
                renderProfilesQuickDropdown();
                profDropdown.classList.add('active');
                profBtn.classList.add('active');
            }
        });
    }

    // Close top menus and popups on outside click
    document.addEventListener('mousedown', (e) => {
        const target = e.target;
        if (!target || !target.closest) return;
        if (!target.closest('#mainMenu')) {
            _menuCloseTopMenus();
        }
        if (profDropdown && profDropdown.classList.contains('active') && !target.closest('#profilesQuickWrap')) {
            profDropdown.classList.remove('active');
            if (profBtn) profBtn.classList.remove('active');
        }
        if (!target.closest('.search-history-wrap')) {
            document.querySelectorAll('.search-history-dropdown.active').forEach((d) => d.classList.remove('active'));
            document.querySelectorAll('.search-history-btn.active').forEach((b) => b.classList.remove('active'));
        }
        if (!target.closest('.scope-add-wrap')) {
            document.querySelectorAll('.scope-add-dropdown.active').forEach((d) => d.classList.remove('active'));
        }
    });

    // Keyboard shortcuts & live menu shortcut display sync
    syncMenuShortcuts();
    _menuBindKeyboardShortcuts();
}
