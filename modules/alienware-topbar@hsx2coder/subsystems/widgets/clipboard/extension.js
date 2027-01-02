import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AnimationUtils from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { Registry, ClipboardEntry } from './registry.js';
import { DialogManager } from './confirmDialog.js';
import { PrefsFields } from './constants.js';
import { Keyboard } from './keyboard.js';

const CLIPBOARD_TYPE = St.ClipboardType.CLIPBOARD;
const FILES_MIMETYPE = 'x-special/gnome-copied-files';
const RESTORE_READ_TIMEOUT = 300;
const ABANDON_READ_TIMEOUT = 2000;
// Formats the history can hold, best first.
const CLIPBOARD_MIMETYPES = [
    'text/plain;charset=utf-8',
    'UTF8_STRING',
    'text/plain',
    'STRING',
    'image/gif',
    'image/png',
    'image/jpg',
    'image/jpeg',
    'image/webp',
    'image/svg+xml',
    'text/html',
];

const INDICATOR_ICON = 'edit-paste-symbolic';
// a suspend stops a timer's clock, not the wall clock: look at the deadline again this often
const HISTORY_CHECK_MS = 60 * 1000;

let DELAYED_SELECTION_TIMEOUT = 750;
let MAX_REGISTRY_LENGTH       = 15;
let MAX_ENTRY_LENGTH          = 50;
let CACHE_ONLY_FAVORITE       = false;
let DELETE_ENABLED            = true;
let MOVE_ITEM_FIRST           = false;
let ENABLE_KEYBINDING         = true;
let PRIVATEMODE               = false;
let NOTIFY_ON_COPY            = true;
let NOTIFY_ON_CYCLE           = true;
let NOTIFY_ON_CLEAR           = true;
let CONFIRM_ON_CLEAR          = true;
let CONFIRM_ON_PINNED_DELETE  = false;
let MAX_TOPBAR_LENGTH         = 15;
let TOPBAR_DISPLAY_MODE       = 1; //0 - only icon, 1 - only clipboard content, 2 - both, 3 - neither
let CLEAR_ON_BOOT             = false;
let PASTE_ON_SELECT           = false;
let DISABLE_DOWN_ARROW        = false;
let BLINK_ICON_ON_COPY        = false;
let STRIP_TEXT                = false;
let KEEP_SELECTED_ON_CLEAR    = false;
let PASTE_BUTTON              = true;
let PINNED_ON_BOTTOM          = false;
let CACHE_IMAGES              = true;
let EXCLUDED_APPS             = [];
let CLEAR_HISTORY_ON_INTERVAL = false;
let CLEAR_HISTORY_INTERVAL    = 60;
let NEXT_HISTORY_CLEAR        = -1;
let CASE_SENSITIVE_SEARCH     = false;
let REGEX_SEARCH              = false;
let OPEN_AT_CURSOR            = false;
let SHOW_SEARCH_BAR           = true;
let SHOW_PRIVATE_MODE         = true;
let SHOW_SETTINGS_BUTTON      = true;
let SHOW_CLEAR_HISTORY_BUTTON = true;
let SHOW_DELETE_BUTTON        = true;
let _clearedOnBoot            = false;
let SHOW_TAG_BUTTON           = true;
let SHOW_PIN_BUTTON           = true;
let SHOW_EDIT_BUTTON          = true;
let SHOW_PREVIEW_BUTTON       = true;

// Excluded apps are stored as a window class or an app id (with or without
// ".desktop"); older entries were stored either way, so accept both and
// ignore case.
function isExcludedWindow (win) {
    if (!win || EXCLUDED_APPS.length === 0) return false;
    const names = new Set();
    const add = v => {
        if (!v) return;
        const lower = String(v).toLowerCase();
        names.add(lower);
        names.add(lower.replace(/\.desktop$/, ''));
    };
    add(win.get_wm_class());
    add(win.get_wm_class_instance?.());
    add(win.get_gtk_application_id?.());
    add(win.get_sandboxed_app_id?.());
    try {
        add(Shell.WindowTracker.get_default().get_window_app(win)?.get_id());
    } catch (_) {}
    return EXCLUDED_APPS.some(app => names.has(app));
}

export default class ClipboardIndicatorExtension extends Extension {
    enable () {
        let current = Main.panel.statusArea['clipboardIndicator'];
        if (current) {
            try { current.destroy(); } catch (_) {}
            delete Main.panel.statusArea['clipboardIndicator'];
        }

        try {
            this.clipboardIndicator = new ClipboardIndicator({
                clipboard: St.Clipboard.get_default(),
                settings: this.getSettings(),
                openSettings: this.openPreferences,
                uuid: this.uuid
            });

            this.clipboardIndicator.connect('destroy', () => {
                if (Main.panel.statusArea['clipboardIndicator'] === this.clipboardIndicator) {
                    delete Main.panel.statusArea['clipboardIndicator'];
                }
            });

            if (Main.panel.statusArea['clipboardIndicator']) {
                delete Main.panel.statusArea['clipboardIndicator'];
            }

            Main.panel.addToStatusArea('clipboardIndicator', this.clipboardIndicator, 1);
        } catch (e) {
            logError(e, '[alienware-topbar] clipboardIndicator enable failed');
        }
    }

    disable () {
        if (this.clipboardIndicator) {
            try { this.clipboardIndicator.destroy(); } catch (_) {}
            this.clipboardIndicator = null;
        }
        if (Main.panel.statusArea['clipboardIndicator']) {
            try { Main.panel.statusArea['clipboardIndicator'].destroy(); } catch (_) {}
            delete Main.panel.statusArea['clipboardIndicator'];
        }
        EXCLUDED_APPS = [];
    }
}

const ClipboardIndicator = GObject.registerClass({
    GTypeName: 'ClipboardIndicator'
}, class ClipboardIndicator extends PanelMenu.Button {
    _refreshInProgress = false;
    __imagePreviewOverlay = null;
    // Goes up with every clipboard change, whoever made it.
    _clipboardSerial = 0;
    // Invalidates async image previews when the topbar content changes again.
    _indicatorContentSerial = 0;
    // The file list an app (Nautilus) has on the clipboard, see _trackCopiedFiles().
    _copiedFiles = null;
    // While the paste button uses the clipboard: what to put back, see _pasteItem().
    _borrowed = null;

    destroy () {
        this._teardown();
        super.destroy();
    }

    _teardown () {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._menuUnavailable = true;
        if (this._menuBox) {
            this._menuBox.disconnect(this._menuBoxDestroyId);
            this._menuBox = null;
        }
        if (this._abandonRead) {
            const abandonRead = this._abandonRead;
            this._abandonRead = null;
            abandonRead(null);
        }
        this._disconnectSettings();
        this._unbindShortcuts();
        this._returnClipboard();
        this._keepFilesOfClosingApp();
        this._disconnectSelectionListener();
        this._clearDelayedSelectionTimeout();
        this._clearTimeouts();
        this._closeImagePreview();
        if (this._openDialogs) {
            for (const dlg of [...this._openDialogs]) {
                try { dlg.close(); } catch (_) {}
            }
            this._openDialogs.clear();
        }
        this._removeHistoryLabel();
        this._destroyNotifSource();
        try { this.dialogManager?.destroy(); } catch (_) {}
        try { this.keyboard?.destroy(); } catch (_) {}
        this.keyboard = null;
        try { this._cursorActor?.destroy(); } catch (_) {}
        this._cursorActor = null;

        // _hideElements()/_showElements() take these out of menu.box, and a
        // detached actor is not destroyed with the menu. The search entry's
        // ClutterText (held by its parent in C) keeps its 'text-changed'
        // handler, which is bound to this indicator: one whole indicator
        // leaked per rebuild (every lock/unlock). Destroy them explicitly.
        // Read each field just before destroying it: one destroy can trigger
        // another, and Shell may already have disposed the attached items.
        for (const key of ['_entryItem', 'favoritesSeparator', 'historySeparator',
            'clearMenuItem', 'emptyStateSection']) {
            const actor = this[key];
            this[key] = null;
            try {
                actor?.destroy();
            } catch (e) {
                logError(e, `[alienware-topbar] clipboard: destroying ${key}`);
            }
        }
        this.searchEntry = this.timerLabel = this.resetTimerButton = null;
    }

    _invalidateMenu () {
        // Shell can dispose the menu while the panel button is still alive.
        // Finish the read race even if its provider never answers; leave any
        // writes already queued in the registry alone.
        this._menuUnavailable = true;
        this._unbindShortcuts();
        this._refreshPending = false;
        this._abandonRead?.(null);
        this._abandonRead = null;
    }

    _trackMenuActor (key, actor) {
        this[key] = actor;
        const owner = new WeakRef(this);
        actor.connect('destroy', destroyed => {
            const indicator = owner.deref();
            if (indicator?.[key] !== destroyed)
                return;
            indicator[key] = null;
            indicator._invalidateMenu();
            if (key === '_entryItem')
                indicator.searchEntry = null;
            if (key === 'clearMenuItem') {
                indicator.timerLabel = indicator.resetTimerButton = null;
                indicator._stopTimerLabelInterval();
            }
        });
    }

    _init (extension) {
        super._init(0.0, "ClipboardIndicator");

        this._cursorActor = new Clutter.Actor({ opacity: 0, width: 1, height: 1 });
        Main.uiGroup.add_child(this._cursorActor);

        // True until _buildMenu() is done, and again once Shell disposed the
        // menu or the indicator is torn down.
        this._menuUnavailable = true;

        this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (this._destroyed)
                return;
            if (!isOpen)
                this.menu.sourceActor = this;
            this._menuOpen = isOpen;
            if (isOpen)
                this._startTimerLabelInterval();
            else
                this._stopTimerLabelInterval();
        });

        this.extension = extension;
        this._destroyed = false;
        this._openDialogs = new Set();
        // C-side teardown (panel/stage destruction at logout) emits 'destroy'
        // without calling the JS destroy() override; run full teardown here so
        // shortcuts, settings, detached actors, and timers are all released.
        this.connect('destroy', () => {
            this._teardown();
        });
        this.registry = new Registry(extension);
        this.keyboard = null;
        this._settingsChangedId = null;
        this._selectionOwnerChangedId = null;
        this._historyLabel = null;
        this._buttonText = null;
        this._disableDownArrow = null;

        this._shortcutsBindingIds = [];
        this.clipItemsRadioGroup = [];

        let hbox = new St.BoxLayout({
            style_class: 'panel-status-menu-box clipboard-indicator-hbox'
        });

        this.hbox = hbox;

        this.icon = new St.Icon({
            icon_name: INDICATOR_ICON,
            style_class: 'system-status-icon clipboard-indicator-icon'
        });

        this._buttonText = new St.Label({
            text: _('Text will be here'),
            y_align: Clutter.ActorAlign.CENTER
        });

        this._buttonImgPreview = new St.Bin({
            style_class: 'clipboard-indicator-topbar-preview'
        });

        hbox.add_child(this.icon);
        hbox.add_child(this._buttonText);
        hbox.add_child(this._buttonImgPreview);
        this._downArrow = PopupMenu.arrowIcon(St.Side.BOTTOM);
        hbox.add_child(this._downArrow);
        this.add_child(hbox);
        this._createHistoryLabel();
        this._loadSettings();

        if (CLEAR_ON_BOOT && !_clearedOnBoot) {
            _clearedOnBoot = true;
            this.registry.clearCacheFolder();
        }

        // The box may be gone before the registry read creates the first row.
        const owner = new WeakRef(this);
        this._menuBox = this.menu.box;
        this._menuBoxDestroyId = this._menuBox.connect('destroy', box => {
            const indicator = owner.deref();
            if (indicator?._menuBox !== box)
                return;
            indicator._menuBox = null;
            indicator._invalidateMenu();
        });
        this.dialogManager = new DialogManager();
        this._buildMenu().then(() => {
            if (this._menuUnavailable) {
                return;
            }
            this._updateTopbarLayout();
            this._setupListener();
            this._setupHistoryIntervalClearing(true);
            // only now: every shortcut acts on the menu
            if (ENABLE_KEYBINDING)
                this._bindShortcuts();
        });
    }

    _updateIndicatorContent(entry) {
        this._indicatorContentSerial = (this._indicatorContentSerial || 0) + 1;
        const serial = this._indicatorContentSerial;
        if (this._destroyed || this.preventIndicatorUpdate || (TOPBAR_DISPLAY_MODE !== 1 && TOPBAR_DISPLAY_MODE !== 2)) {
            return;
        }

        if (!entry || PRIVATEMODE) {
            this._buttonImgPreview.destroy_all_children();
            this._buttonText.set_text("...");
        } else {
            if (entry.isText()) {
                this._buttonText.set_text(this._truncate(entry.getStringValue(), MAX_TOPBAR_LENGTH));
                this._buttonImgPreview.destroy_all_children();
            }
            else if (entry.isImage()) {
                this._buttonText.set_text('');
                this._buttonImgPreview.destroy_all_children();
                this.registry.getEntryAsImage(entry).then(img => {
                    // The load can finish after a lock cycle destroyed the
                    // button: set_child() on it hits a disposed actor. It can
                    // also finish after newer topbar content replaced this one.
                    if (this._destroyed || serial !== this._indicatorContentSerial) {
                        img.destroy();
                        return;
                    }
                    img.add_style_class_name('clipboard-indicator-img-preview');
                    img.y_align = Clutter.ActorAlign.CENTER;

                    // icon only renders properly in setTimeout for some arcane reason
                    if (this._imagePreviewTimeout) clearTimeout(this._imagePreviewTimeout);
                    this._imagePreviewTimeout = setTimeout(() => {
                        this._imagePreviewTimeout = null;
                        if (this._destroyed || serial !== this._indicatorContentSerial) {
                            img.destroy();
                            return;
                        }
                        this._buttonImgPreview.set_child(img);
                    }, 0);
                }).catch(e => console.error(e));
            }
        }
    }

    _blinkIcon () {
        if (!BLINK_ICON_ON_COPY || !this.icon || this._destroyed) {
            return;
        }

        if (this._blinkAnimationTimeout) {
            clearTimeout(this._blinkAnimationTimeout);
            this._blinkAnimationTimeout = null;
        }

        // Set inverted colors
        this.set_style('background-color: rgba(255, 255, 255, 0.9);');
        this.icon.set_style('color: rgba(0, 0, 0, 0.9);');

        // Revert back to normal after delay
        this._blinkAnimationTimeout = setTimeout(() => {
            this._blinkAnimationTimeout = null;
            if (this._destroyed)
                return;
            this.set_style(null);
            this.icon?.set_style(null);
        }, 200);
    }

    async _buildMenu () {
        const clipHistory = await this._getCache();
        // torn down, or Shell disposed the menu, while the registry was read
        if (!this._menuBox) {
            return;
        }
        // settings changed meanwhile were ignored: there was no menu to update
        this._fetchSettings();
        let lastIdx = clipHistory.length - 1;

        /* This create the search entry, which is add to a menuItem.
        The searchEntry is connected to the function for research.
        The menu itself is connected to some shitty hack in order to
        grab the focus of the keyboard. */
        this._trackMenuActor('_entryItem', new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false
        }));
        this.searchEntry = new St.Entry({
            name: 'searchEntry',
            style_class: 'search-entry',
            can_focus: true,
            hint_text: _('Type here to search...'),
            track_hover: true,
            x_expand: true,
            y_expand: true,
            primary_icon: new St.Icon({ icon_name: 'edit-find-symbolic' })
        });

        this.searchEntry.get_clutter_text().connect(
            'text-changed',
            this._onSearchTextChanged.bind(this)
        );

        this._entryItem.add_child(this.searchEntry);

        this.menu.connect('open-state-changed', (self, open) => {
            if (this._menuUnavailable)
                return;
            if (open)
                this._ensureHistoryBuilt();
            // Only the last id is cleared on destroy, so an earlier timer
            // must not be left running unreferenced.
            if (this._setFocusOnOpenTimeout) clearTimeout(this._setFocusOnOpenTimeout);
            this._setFocusOnOpenTimeout = setTimeout(() => {
                this._setFocusOnOpenTimeout = null;
                if (!open || this._menuUnavailable) return;

                const item = this._focusItemOnOpen;
                this._focusItemOnOpen = null;
                // The item may have been removed while the menu was closed
                // (history limit, clear timer): its actor is disposed then.
                if (item && this.clipItemsRadioGroup.includes(item)) {
                    global.stage.set_key_focus(item.actor);
                } else if (SHOW_SEARCH_BAR && this.clipItemsRadioGroup.length > 0) {
                    this.searchEntry.set_text('');
                    global.stage.set_key_focus(this.searchEntry);
                } else if (this.clipItemsRadioGroup.length > 0) {
                    const currentItem = this._getCurrentlySelectedItem();
                    if (currentItem) global.stage.set_key_focus(currentItem.actor);
                } else if (SHOW_PRIVATE_MODE && this.privateModeMenuItem) {
                    global.stage.set_key_focus(this.privateModeMenuItem.actor);
                }
            }, 50);
        });

        // Create menu sections for items
        // Favorites
        this.favoritesSection = new PopupMenu.PopupMenuSection();

        this.scrollViewFavoritesMenuSection = new PopupMenu.PopupMenuSection();
        this.favoritesScrollView = new St.ScrollView({
            style_class: 'ci-history-menu-section',
            overlay_scrollbars: true
        });
        this.favoritesScrollView.add_child(this.favoritesSection.actor);

        this.scrollViewFavoritesMenuSection.actor.add_child(this.favoritesScrollView);
        this._trackMenuActor('favoritesSeparator', new PopupMenu.PopupSeparatorMenuItem());

        // History
        this.historySection = new PopupMenu.PopupMenuSection();

        this.scrollViewMenuSection = new PopupMenu.PopupMenuSection();
        this.historyScrollView = new St.ScrollView({
            style_class: 'ci-main-menu-section ci-history-menu-section',
            overlay_scrollbars: true
        });
        this.historyScrollView.add_child(this.historySection.actor);

        this.scrollViewMenuSection.actor.add_child(this.historyScrollView);

        // Add separator
        this._trackMenuActor('historySeparator', new PopupMenu.PopupSeparatorMenuItem());

        // Add sections ordered according to settings
        if (PINNED_ON_BOTTOM) {
            this.menu.addMenuItem(this.scrollViewMenuSection);
            this.menu.addMenuItem(this.scrollViewFavoritesMenuSection);
        }
        else {
            this.menu.addMenuItem(this.scrollViewFavoritesMenuSection);
            this.menu.addMenuItem(this.scrollViewMenuSection);
        }

        // Private mode switch. The mode outlives the menu, and the toggle may
        // have been hidden while there was none to force it off.
        if (!SHOW_PRIVATE_MODE)
            PRIVATEMODE = false;
        this.privateModeMenuItem = new PopupMenu.PopupSwitchMenuItem(
            _("Private mode"), PRIVATEMODE, { reactive: true });
        this.privateModeMenuItem.connect('toggled',
            this._onPrivateModeSwitch.bind(this));
        this.privateModeMenuItem.insert_child_at_index(
            new St.Icon({
                icon_name: 'security-medium-symbolic',
                style_class: 'clipboard-menu-icon',
                y_align: Clutter.ActorAlign.CENTER
            }),
            0
        );
        this.menu.addMenuItem(this.privateModeMenuItem);

        // Add 'Clear' button which removes all items from cache
        this._trackMenuActor('clearMenuItem', new PopupMenu.PopupMenuItem(_('Clear history')));
        this.clearMenuItem.insert_child_at_index(
            new St.Icon({
                icon_name: 'user-trash-symbolic',
                style_class: 'clipboard-menu-icon',
                y_align: Clutter.ActorAlign.CENTER
            }),
            0
        );

        let timerBox = new St.BoxLayout({
            x_align: Clutter.ActorAlign.END,
            x_expand: true
        });

        this.timerLabel = new St.Label({
            text: '',
            style: 'font-family: monospace;',
            x_align: Clutter.ActorAlign.END,
            x_expand: true
        });

        this.resetTimerButton = new St.Button({
            style_class: 'ci-action-btn',
            can_focus: true,
            accessible_name: _('Reset Timer'),
            child: new St.Icon({
                icon_name: 'view-refresh-symbolic',
                style_class: 'system-status-icon',
                icon_size: 14
            }),
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this.resetTimerButton.connect('clicked', () => {
            this._scheduleNextHistoryClear();
        });

        timerBox.add_child(this.timerLabel);
        timerBox.add_child(this.resetTimerButton);
        this.clearMenuItem.add_child(timerBox);

        this.clearMenuItem.connect('activate', this._removeAll.bind(this));

        // Empty state section
        this._trackMenuActor('emptyStateSection', new St.BoxLayout({
            style_class: 'clipboard-indicator-empty-state',
            vertical: true
        }));
        this.emptyStateSection.add_child(new St.Icon({
            icon_name: INDICATOR_ICON,
            style_class: 'system-status-icon clipboard-indicator-icon',
            x_align: Clutter.ActorAlign.CENTER
        }));
        this.emptyStateSection.add_child(new St.Label({
            text: _('Clipboard is empty'),
            x_align: Clutter.ActorAlign.CENTER
        }));

        // Defer creating PopupMenuItems + action buttons for cached entries until
        // the menu opens or a live clipboard event needs them.
        this._historyBuilt = false;
        this._pendingHistory = clipHistory;
        this._pendingLastIdx = lastIdx;
        // The mode outlives the menu, so a rebuilt one has to show it too: the
        // switch's own handler does that (it leaves the history unbuilt).
        if (PRIVATEMODE)
            this._onPrivateModeSwitch();
        else if (lastIdx >= 0 && clipHistory[lastIdx])
            this._updateIndicatorContent(clipHistory[lastIdx]);
        this._menuUnavailable = false;
    }

    _ensureHistoryBuilt () {
        if (this._historyBuilt)
            return;
        this._historyBuilt = true;
        const history = this._pendingHistory ?? [];
        const lastIdx = this._pendingLastIdx ?? -1;
        this._pendingHistory = null;
        this._pendingLastIdx = -1;

        history.forEach(entry => this._addEntry(entry));

        // Mark only, never write: this can run right after a copy was read
        // (first copy since login/unlock), and writing the old entry here
        // replaced what the user had just copied.
        if (lastIdx >= 0 && this.clipItemsRadioGroup[lastIdx]) {
            this._selectMenuItem(this.clipItemsRadioGroup[lastIdx], false);
        }

        this._showElements();
    }

    _hideElements() {
        if (this.menu.box.contains(this._entryItem)) this.menu.box.remove_child(this._entryItem);
        if (this.menu.box.contains(this.favoritesSeparator)) this.menu.box.remove_child(this.favoritesSeparator);
        if (this.menu.box.contains(this.historySeparator)) this.menu.box.remove_child(this.historySeparator);
        if (this.clearMenuItem?.actor && this.menu.box.contains(this.clearMenuItem.actor))
            this.menu.box.remove_child(this.clearMenuItem.actor);
        if (this.menu.box.contains(this.emptyStateSection)) this.menu.box.remove_child(this.emptyStateSection);
    }

    _showElements() {
        if (this._menuUnavailable) {
            return;
        }

        // Remove empty-state if items exist
        if (this.clipItemsRadioGroup.length > 0 &&
            this.menu.box.contains(this.emptyStateSection)) {
            this.menu.box.remove_child(this.emptyStateSection);
        }

        // Search bar
        if (SHOW_SEARCH_BAR && !PRIVATEMODE) {
            if (!this.menu.box.contains(this._entryItem))
                this.menu.box.insert_child_at_index(this._entryItem, 0);
        } else {
            if (this.menu.box.contains(this._entryItem))
                this.menu.box.remove_child(this._entryItem);
        }

        // Keep the private-mode switch in place; only gate its visibility
        if (this.privateModeMenuItem?.actor) {
            this.privateModeMenuItem.actor.visible = SHOW_PRIVATE_MODE;
        }

        // Favorites separator (only when there are favorites and any items at all)
        if (this.clipItemsRadioGroup.length > 0) {
            if (this.favoritesSection._getMenuItems().length > 0 && !PRIVATEMODE) {
                if (this.menu.box.contains(this.favoritesSeparator) === false) {
                    this.menu.box.insert_child_above(this.favoritesSeparator, this.scrollViewFavoritesMenuSection.actor);
                }
            }
            else if (this.menu.box.contains(this.favoritesSeparator) === true) {
                this.menu.box.remove_child(this.favoritesSeparator);
            }
        }

        // History separator (between history and toggled buttons)
        if (this.clipItemsRadioGroup.length > 0 &&
            this.historySection._getMenuItems().length > 0 && !PRIVATEMODE &&
            (SHOW_PRIVATE_MODE || SHOW_CLEAR_HISTORY_BUTTON)) {
            if (!this.menu.box.contains(this.historySeparator))
                this.menu.box.insert_child_above(this.historySeparator, this.scrollViewMenuSection.actor);
        } else if (this.menu.box.contains(this.historySeparator)) {
            this.menu.box.remove_child(this.historySeparator);
        }

        // If no items, render empty state and (if toggled on) only show Private/Settings
        if (this.clipItemsRadioGroup.length === 0) {
            if (!this.menu.box.contains(this.emptyStateSection))
                this._renderEmptyState();
            return;
        }

        // Re-append toggled buttons at end in fixed order
        if (this.menu.box.contains(this.clearMenuItem?.actor))
            this.menu.box.remove_child(this.clearMenuItem.actor);

        let index = this.menu.box.get_n_children(); // append
        if (SHOW_CLEAR_HISTORY_BUTTON && this.clearMenuItem && !PRIVATEMODE)
            this.menu.box.insert_child_at_index(this.clearMenuItem.actor, index++);
    }

    _renderEmptyState () {
        this._hideElements();
        this.menu.box.insert_child_at_index(this.emptyStateSection, 0);
    }

    /* When text change, this function will check, for each item of the
    historySection and favoritesSestion, if it should be visible or not (based on words contained
    in the clipContents attribute of the item). It doesn't destroy or create
    items. It the entry is empty, the section is restored with all items
    set as visible. */
    _onSearchTextChanged () {
        if (this._destroyed || !this.searchEntry)
            return;

        // Text to be searched converted to lowercase if search is case insensitive
        let searchedText = this.searchEntry.get_text();
        if (!CASE_SENSITIVE_SEARCH) searchedText = searchedText.toLowerCase();

        if(searchedText === '') {
            this._getAllIMenuItems().forEach(function(mItem){
                mItem.actor.visible = true;
            });
        }
        else {
            // Compile once per keystroke, not once per item. A half-typed
            // pattern such as "[" or "(" is not a valid RegExp: fall back to
            // a plain substring search instead of throwing from the handler.
            let re = null;
            if (REGEX_SEARCH) {
                try {
                    re = new RegExp(searchedText, 'm' + (CASE_SENSITIVE_SEARCH ? '' : 'i'));
                } catch {
                    re = null;
                }
            }

            this._getAllIMenuItems().forEach((mItem) => {
                let text = mItem.clipContents || '';
                let tag = mItem.entry.getTag() || '';
                if (!CASE_SENSITIVE_SEARCH) {
                    text = text.toLowerCase();
                    tag = tag.toLowerCase();
                }

                let isMatching = false;
                if (re) {
                    isMatching = re.test(text) || re.test(tag);
                } else {
                    isMatching = text.includes(searchedText) || tag.includes(searchedText);
                }
                mItem.actor.visible = isMatching;
            });
        }
    }

    _truncate (string, length) {
        let shortened = string.replace(/\s+/g, ' ');

        let chars = [...shortened]
        if (chars.length > length)
            shortened = chars.slice(0, length - 1).join('') + '...';

        return shortened;
    }

    _setEntryLabel (menuItem) {
        const serial = (menuItem._labelLoadSerial = (menuItem._labelLoadSerial || 0) + 1);
        const { entry } = menuItem;
        if (entry.isText()) {
            menuItem.label.set_text(this._truncate(entry.getStringValue(), MAX_ENTRY_LENGTH));
        }
        else if (entry.isImage()) {
            this.registry.getEntryAsImage(entry).then(img => {
                if (!img)
                    return;
                if (this._destroyed || !this.clipItemsRadioGroup.includes(menuItem) ||
                    serial !== menuItem._labelLoadSerial) {
                    img.destroy();
                    return;
                }
                img.add_style_class_name('clipboard-menu-img-preview');
                if (menuItem.previewImage) {
                    menuItem.remove_child(menuItem.previewImage);
                    menuItem.previewImage.destroy();
                }
                menuItem.previewImage = img;
                menuItem.insert_child_below(img, menuItem.label);
            });
        }
    }

    _findNextMenuItem (currentMenutItem) {
        let currentIndex = this.clipItemsRadioGroup.indexOf(currentMenutItem);

        // for only one item
        if(this.clipItemsRadioGroup.length === 1) {
            return null;
        }

        // when focus is in middle of the displayed list
        for (let i = currentIndex - 1; i >= 0; i--) {
            let menuItem = this.clipItemsRadioGroup[i];
            if (menuItem.actor.visible) {
                return menuItem;
            }
        }

        // when focus is at the last element of the displayed list
        let beforeMenuItem = this.clipItemsRadioGroup[currentIndex + 1];
        if(beforeMenuItem.actor.visible){
          return beforeMenuItem;
        }

        return null;
    }

    _selectNextMenuItem (menuItem) {
        let nextMenuItem = this._findNextMenuItem(menuItem);

        if (nextMenuItem) {
            nextMenuItem.actor.grab_key_focus();
        } else if (this.privateModeMenuItem?.actor) {
            this.privateModeMenuItem.actor.grab_key_focus();
        }
    }

    _addEntry (entry, autoSelect, autoSetClip) {
        let menuItem = new PopupMenu.PopupMenuItem('');

        menuItem.menu = this.menu;
        menuItem.entry = entry;
        menuItem.clipContents = entry.getStringValue();
        menuItem.radioGroup = this.clipItemsRadioGroup;

        // CLICK fix for Paste on Select: clicking behaves like Enter
        menuItem.connect('activate', () => {
            if (PASTE_ON_SELECT) {
                this._pasteItem(menuItem);
                this._onMenuItemSelectedAndMenuClose(menuItem, false);
            } else {
                this._onMenuItemSelectedAndMenuClose(menuItem, true);
            }
        });

        menuItem.connect('key-focus-in', () => {
            const viewToScroll = menuItem.entry.isFavorite() ?
                this.favoritesScrollView : this.historyScrollView;
            AnimationUtils.ensureActorVisibleInScrollView(viewToScroll, menuItem);
        });
        menuItem.actor.connect('key-press-event', (actor, event) => {
            switch (event.get_key_symbol()) {
                case Clutter.KEY_Delete:
                    if (menuItem.entry.isFavorite()) {
                        if (CONFIRM_ON_PINNED_DELETE) {
                            this._confirmRemovePinnedEntry(menuItem, true);
                        } else {
                            this._selectNextMenuItem(menuItem);
                            this._removeEntry(menuItem, 'delete');
                        }
                    } else {
                        this._selectNextMenuItem(menuItem);
                        this._removeEntry(menuItem, 'delete');
                    }
                    return Clutter.EVENT_STOP;
                case Clutter.KEY_p:
                    this._selectNextMenuItem(menuItem);
                    this._favoriteToggle(menuItem);
                    return Clutter.EVENT_STOP;
                case Clutter.KEY_v:
                    this._pasteItem(menuItem);
                    return Clutter.EVENT_STOP;
                case Clutter.KEY_h:
                    if (entry.isImage()) {
                        this._showImagePreview(entry, () => {
                            this._focusItemOnOpen = menuItem;
                            this.menu.open();
                        });
                        return Clutter.EVENT_STOP;
                    }
                    break;
                case Clutter.KEY_e:
                    if (entry.isText()) {
                        this._showEditDialog(menuItem, true);
                        return Clutter.EVENT_STOP;
                    }
                    break;
                case Clutter.KEY_t:
                    this._showTagDialog(menuItem, true);
                    return Clutter.EVENT_STOP;
                case Clutter.KEY_KP_Enter:
                case Clutter.KEY_Return:
                    if (PASTE_ON_SELECT) {
                        this._pasteItem(menuItem);
                        this._onMenuItemSelectedAndMenuClose(menuItem, false);
                    } else {
                        this._onMenuItemSelectedAndMenuClose(menuItem, true);
                    }
                    return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._setEntryLabel(menuItem);
        this.clipItemsRadioGroup.push(menuItem);

        if (entry.getTag()) {
            menuItem.tagLabel = new St.Label({
                text: entry.getTag(),
                style_class: 'ci-tag-label',
                y_align: Clutter.ActorAlign.CENTER,
            });
            menuItem.actor.add_child(menuItem.tagLabel);
        }

        menuItem.actionsSpacer = new St.Widget({
            x_expand: true,
        });
        menuItem.actor.add_child(menuItem.actionsSpacer);

        // Image preview button
        if (entry.isImage()) {
            menuItem.imagePreviewBtn = new St.Button({
                style_class: 'ci-action-btn',
                can_focus: true,
                accessible_name: _('Preview Image'),
                child: new St.Icon({
                    icon_name: 'image-x-generic-symbolic',
                    style_class: 'system-status-icon'
                }),
                visible: SHOW_PREVIEW_BUTTON,
                x_expand: false,
                y_expand: true,
            });
            menuItem.imagePreviewBtn.connect('clicked', () => this._showImagePreview(entry));
            menuItem.actor.add_child(menuItem.imagePreviewBtn);
        }

        // Edit button (text entries only)
        if (entry.isText()) {
            menuItem.editBtn = new St.Button({
                style_class: 'ci-action-btn',
                can_focus: true,
                accessible_name: _('Edit'),
                child: new St.Icon({
                    icon_name: 'document-edit-symbolic',
                    style_class: 'system-status-icon',
                }),
                visible: SHOW_EDIT_BUTTON,
                x_expand: false,
                y_expand: true,
            });
            menuItem.editBtn.connect('clicked', () => this._showEditDialog(menuItem));
            menuItem.actor.add_child(menuItem.editBtn);
        }

        // Favorite button
        let iconfav = new St.Icon({
            icon_name: 'view-pin-symbolic',
            style_class: 'system-status-icon'
        });

        let icofavBtn = new St.Button({
            style_class: 'ci-pin-btn ci-action-btn',
            can_focus: true,
            child: iconfav,
            visible: SHOW_PIN_BUTTON,
            x_expand: false,
            y_expand: true
        });

        menuItem.actor.add_child(icofavBtn);
        menuItem.icofavBtn = icofavBtn;
        menuItem.favoritePressId = icofavBtn.connect('clicked',
            () => this._favoriteToggle(menuItem)
        );

        // Paste button
        menuItem.pasteBtn = new St.Button({
            style_class: 'ci-action-btn',
            can_focus: true,
            accessible_name: _('Paste'),
            child: new St.Icon({
                icon_name: 'edit-paste-symbolic',
                style_class: 'system-status-icon'
            }),
            x_expand: false,
            y_expand: true,
            visible: PASTE_BUTTON
        });

        menuItem.pasteBtn.connect('clicked',
            () => this._pasteItem(menuItem)
        );

        menuItem.actor.add_child(menuItem.pasteBtn);

        // Tag button
        const tagIcon = new St.Icon({
            icon_name: 'user-bookmarks-symbolic',
            style_class: 'system-status-icon',
        });

        menuItem.tagBtn = new St.Button({
            style_class: 'ci-action-btn',
            can_focus: true,
            child: tagIcon,
            visible: SHOW_TAG_BUTTON,
            x_expand: false,
            y_expand: true,
        });
        menuItem.tagBtn.connect('clicked', () => this._showTagDialog(menuItem));
        menuItem.actor.add_child(menuItem.tagBtn);

        // Delete button
        let icon = new St.Icon({
            icon_name: 'edit-delete-symbolic', //'mail-attachment-symbolic',
            style_class: 'system-status-icon'
        });

        let icoBtn = new St.Button({
            style_class: 'ci-action-btn',
            can_focus: true,
            child: icon,
            visible: SHOW_DELETE_BUTTON,
            x_expand: false,
            y_expand: true
        });

        menuItem.actor.add_child(icoBtn);
        menuItem.icoBtn = icoBtn;
        menuItem.deletePressId = icoBtn.connect('clicked',
            () => menuItem.entry.isFavorite()
                ? (CONFIRM_ON_PINNED_DELETE
                    ? this._confirmRemovePinnedEntry(menuItem)
                    : this._removeEntry(menuItem, 'delete'))
                : this._removeEntry(menuItem, 'delete')
        );

        if (entry.isFavorite()) {
            this.favoritesSection.addMenuItem(menuItem, 0);
        } else {
            this.historySection.addMenuItem(menuItem, 0);
        }

        if (autoSelect === true) {
            this._selectMenuItem(menuItem, autoSetClip);
        }
        else {
            menuItem.setOrnament(PopupMenu.Ornament.DOT);
            if (menuItem._ornamentIcon) menuItem._ornamentIcon.opacity = 0;
        }

        this._showElements();
    }

    _favoriteToggle (menuItem) {
        menuItem.entry.favorite = menuItem.entry.isFavorite() ? false : true;
        this._moveItemFirst(menuItem);
        this._updateCache();
        this._showElements();
    }

    _confirmRemovePinnedEntry (menuItem, selectNext = false) {
        const title = _("Delete pinned item?");
        const message = _("Are you sure you want to delete this pinned item?");
        const sub_message = _("This operation cannot be undone.");

        this.dialogManager.open(title, message, sub_message, _("Delete"), _("Cancel"), () => {
            if (selectNext) this._selectNextMenuItem(menuItem);
            this._removeEntry(menuItem, 'delete');
        });
    }

    _confirmRemoveAll () {
        const title = _("Clear all?");
        const message = _("Are you sure you want to delete all clipboard items?");
        const sub_message = _("This operation cannot be undone.");

        this.dialogManager.open(title, message, sub_message, _("Clear"), _("Cancel"), () => {
            this._clearHistory();
        }
      );
    }

    _clearHistory (invokedAutomatically = false) {
        // the clear timer and the confirm dialog can outlive the menu
        if (this._menuUnavailable)
            return;
        this._ensureHistoryBuilt();
        // Don't remove pinned items
        this.historySection._getMenuItems().forEach(mItem => {
            if (KEEP_SELECTED_ON_CLEAR === false || !mItem.currentlySelected) {
                this._removeEntry(mItem, 'delete');
            }
        });

        if (NOTIFY_ON_CLEAR) {
            const message = invokedAutomatically
                ? _("Clipboard history cleared automatically")
                : _("Clipboard history cleared");
            this._showNotification(message);
        }
    }

    _removeAll () {
        if (PRIVATEMODE) return;

        if (CONFIRM_ON_CLEAR) {
            this._confirmRemoveAll();
        } else {
            this._clearHistory();
        }
    }

    _removeEntry (menuItem, event) {
        let itemIdx = this.clipItemsRadioGroup.indexOf(menuItem);

        if(event === 'delete' && menuItem.currentlySelected) {
            this._ifClipboardHolds(menuItem.entry, () => this._clearClipboard());
        }

        if (this._focusItemOnOpen === menuItem)
            this._focusItemOnOpen = null;
        menuItem.destroy();
        this.clipItemsRadioGroup.splice(itemIdx,1);

        // Only a real removal ('delete', 'cancel') takes the image file with it.
        if (event && menuItem.entry.isImage()) {
            this.registry.deleteEntryFile(menuItem.entry);
        }

        this._updateCache();
        this._showElements();
    }

    _removeOldestEntries () {
        this._ensureHistoryBuilt();
        const group = this.clipItemsRadioGroup;
        let noFavCount = 0;
        for (const item of group) {
            if (!item.entry.isFavorite())
                noFavCount++;
        }
        if (noFavCount <= MAX_REGISTRY_LENGTH)
            return;

        let toDrop = noFavCount - MAX_REGISTRY_LENGTH;
        let write = 0;
        let changed = false;
        for (let read = 0; read < group.length; read++) {
            const item = group[read];
            if (toDrop > 0 && !item.entry.isFavorite()) {
                toDrop--;
                changed = true;
                if (this._focusItemOnOpen === item)
                    this._focusItemOnOpen = null;
                if (item.entry.isImage())
                    this.registry.deleteEntryFile(item.entry);
                item.destroy();
            } else {
                group[write++] = item;
            }
        }
        if (changed) {
            group.length = write;
            this._updateCache();
            this._showElements();
        }
    }

    _onMenuItemSelected (menuItem, autoSet) {
        if (this._destroyed)
            return;
        for (let otherMenuItem of menuItem.radioGroup) {
            let clipContents = menuItem.clipContents;

            if (otherMenuItem === menuItem && clipContents) {
                menuItem.setOrnament(PopupMenu.Ornament.DOT);
                if (menuItem._ornamentIcon) menuItem._ornamentIcon.opacity = 255;
                menuItem.currentlySelected = true;
                if (autoSet !== false)
                    this._updateClipboard(menuItem.entry);
            }
            else {
                otherMenuItem.setOrnament(PopupMenu.Ornament.DOT);
                if (otherMenuItem._ornamentIcon) otherMenuItem._ornamentIcon.opacity = 0;
                otherMenuItem.currentlySelected = false;
            }
        }
    }

    _selectMenuItem (menuItem, autoSet) {
        if (this._destroyed)
            return;
        this._onMenuItemSelected(menuItem, autoSet);
        this._updateIndicatorContent(menuItem.entry);
    }

    _onMenuItemSelectedAndMenuClose (menuItem, autoSet) {
        if (this._destroyed)
            return;
        for (let otherMenuItem of menuItem.radioGroup) {
            let clipContents = menuItem.clipContents;

            if (menuItem === otherMenuItem && clipContents) {
                menuItem.setOrnament(PopupMenu.Ornament.DOT);
                if (menuItem._ornamentIcon) menuItem._ornamentIcon.opacity = 255;
                menuItem.currentlySelected = true;
                if (autoSet !== false)
                    this._updateClipboard(menuItem.entry);
            }
            else {
                otherMenuItem.setOrnament(PopupMenu.Ornament.DOT);
                if (otherMenuItem._ornamentIcon) otherMenuItem._ornamentIcon.opacity = 0;
                otherMenuItem.currentlySelected = false;
            }
        }

        // Ensure MOVE_ITEM_FIRST also applies when PASTE_ON_SELECT fast-path skips _refreshIndicator()
        if (PASTE_ON_SELECT && MOVE_ITEM_FIRST && !menuItem.entry.isFavorite()) {
            this._moveItemFirst(menuItem);
        }

        menuItem.menu.close();
    }

    _getCache () {
        return this.registry.read();
    }

    _addToCache (entry) {
        const entries = this.clipItemsRadioGroup
            .map(menuItem => menuItem.entry)
            .filter(entry => CACHE_ONLY_FAVORITE == false || entry.isFavorite())
            .concat([entry]);
        this.registry.write(entries);
    }

    _updateCache () {
        const entries = this.clipItemsRadioGroup
            .map(menuItem => menuItem.entry)
            .filter(entry => CACHE_ONLY_FAVORITE == false || entry.isFavorite());

        this.registry.write(entries);
    }

    async _onSelectionChange (selection, selectionType, selectionSource) {
        if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD) {
            // A copy made while a prev/next entry choice is still waiting to
            // be applied is newer than that choice: keep the copy.
            this._clearDelayedSelectionTimeout();
            this._clipboardSerial++;
            this._trackCopiedFiles(selectionSource);
            this._refreshIndicator();
        }
    }

    // When the app that owns the clipboard exits, Mutter puts back only its text
    // or image, so a file copied in Nautilus could no longer be pasted some 12 s
    // after its window was closed. Remember the file list and own it from then
    // on. A missing owner is reported here before Mutter reacts to it, and it
    // leaves the clipboard alone once there is a new owner.
    _trackCopiedFiles (source) {
        const files = this._copiedFiles;
        if (source)
            this._rememberCopiedFiles();
        else if (files)
            this._writeClipboard(FILES_MIMETYPE, files);
    }

    // Nautilus lives on for some 12 s after its last window closed. If the screen
    // locks in that time, nobody is listening when it exits: take over now.
    _keepFilesOfClosingApp () {
        const nautilus = Shell.AppSystem.get_default().lookup_app('org.gnome.Nautilus.desktop');
        if (this._copiedFiles && nautilus?.get_n_windows() === 0 && this._clipboardMimetypes().length > 1)
            this._writeClipboard(FILES_MIMETYPE, this._copiedFiles);
    }

    _rememberCopiedFiles () {
        this._copiedFiles = null;
        const serial = this._clipboardSerial;
        if (!this._clipboardMimetypes().includes(FILES_MIMETYPE))
            return;
        this._readClipboard(FILES_MIMETYPE).then(data => {
            if (data && serial === this._clipboardSerial && /^(copy|cut)\n/.test(new TextDecoder().decode(data)))
                this._copiedFiles = data;
        }).catch(e => console.error(e));
    }

    // Resolves to a copy of the data (Uint8Array), or null. Never keep the
    // GLib.Bytes itself: it is freed as soon as the callback returns, and using
    // it later crashes the whole shell.
    _readClipboard (mimetype) {
        return new Promise(resolve => this.extension.clipboard.get_content(CLIPBOARD_TYPE, mimetype,
            (_clipboard, bytes) => resolve(bytes?.get_size() ? bytes.get_data() : null)));
    }

    _writeClipboard (mimetype, data) {
        this.extension.clipboard.set_content(CLIPBOARD_TYPE, mimetype, new GLib.Bytes(data));
    }

    _clipboardMimetypes () {
        return this.selection?.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD) ?? [];
    }

    // The marked entry is not always what the clipboard holds: files copied on
    // the desktop and copies made in private mode or in an excluded app are not
    // in the history. Look before replacing it on behalf of that entry.
    async _ifClipboardHolds (entry, action) {
        const text = entry.getStringValue();
        const serial = this._clipboardSerial;
        try {
            const current = await this._getClipboardContent(false);
            if (!this._destroyed && serial === this._clipboardSerial && current?.getStringValue() === text)
                action();
        } catch (e) {
            console.error(e);
        }
    }

    // What to put back after the paste button borrowed the clipboard. A memory
    // source holds a single format, so take the most useful one: files, then
    // text, then an image, then whatever there is.
    async _readClipboardForRestore () {
        const offered = this._clipboardMimetypes();
        const mimetype = [FILES_MIMETYPE, ...CLIPBOARD_MIMETYPES].find(m => offered.includes(m)) ?? offered[0];
        if (!mimetype)
            return null;
        const data = await Promise.race([
            this._readClipboard(mimetype),
            // an app that does not answer must not block the paste
            new Promise(resolve => setTimeout(() => resolve(null), RESTORE_READ_TIMEOUT)),
        ]);
        return data && {mimetype: mimetype === 'UTF8_STRING' ? 'text/plain;charset=utf-8' : mimetype, data};
    }

    async _refreshIndicator () {
        if (PRIVATEMODE || this._menuUnavailable) return;

        const focussedWindow = Shell.Global.get().display.focusWindow;
        if (isExcludedWindow(focussedWindow)) return; // Excluded app, do not.

        // A copy made while the previous read is still in flight would be
        // lost; remember it and read the clipboard again when that finishes.
        if (this._refreshInProgress) {
            this._refreshPending = true;
            // An app that froze never finishes that read: stop waiting for it,
            // or nothing would be recorded until it is closed.
            this._abandonReadTimeout ??= setTimeout(() => this._abandonRead?.(null), ABANDON_READ_TIMEOUT);
            return;
        }
        this._refreshInProgress = true;
        this._refreshPending = false;

        try {
            const result = await Promise.race([
                this._getClipboardContent(),
                new Promise(resolve => {
                    this._abandonRead = resolve;
                }),
            ]);
            if (this._menuUnavailable) {
                return;
            }

            if (result) {
                this._ensureHistoryBuilt();
                for (let menuItem of this.clipItemsRadioGroup) {
                    if (menuItem.entry.equals(result)) {
                        this._selectMenuItem(menuItem, false);

                        if (!menuItem.entry.isFavorite() && MOVE_ITEM_FIRST) {
                            this._moveItemFirst(menuItem);
                        }

                        return;
                    }
                }

                this._addToCache(result);
                this._addEntry(result, true, false);
                this._removeOldestEntries();
                if (NOTIFY_ON_COPY) {
                    this._showNotification(_("Copied to clipboard"), notif => {
                        notif.addAction(_('Cancel'), () => this._cancelNotification(result));
                    });
                }
                this._blinkIcon();
            }
        }
        catch (e) {
            console.error('Clipboard Indicator: Failed to refresh indicator');
            console.error(e);
        }
        finally {
            if (this._abandonReadTimeout)
                clearTimeout(this._abandonReadTimeout);
            this._abandonReadTimeout = this._abandonRead = null;
            this._refreshInProgress = false;
            if (this._refreshPending && !this._menuUnavailable) {
                this._refreshPending = false;
                this._refreshIndicator();
            }
        }
    }

    // Makes the item the newest one. It is moved, never rebuilt: this runs
    // inside the item's own 'activate' or pin button emission.
    _moveItemFirst (item) {
        if (this._destroyed)
            return;
        const group = this.clipItemsRadioGroup;
        group.splice(group.indexOf(item), 1);
        group.push(item);

        const favorite = item.entry.isFavorite();
        const section = favorite ? this.favoritesSection : this.historySection;
        const other = favorite ? this.historySection : this.favoritesSection;
        if (item.actor.get_parent() === other.box) {
            // pinned or unpinned: hand the item and its signals to the other section
            item.active = false;
            item.disconnectObject(other);
            other.disconnectObject(item);
            other.box.remove_child(item.actor);
            section.addMenuItem(item, 0);
        } else {
            section.moveMenuItem(item, 0);
        }

        if (item.currentlySelected)
            this._updateIndicatorContent(item.entry);
        this._updateCache();
        this._showElements();
    }

    _findItem (text) {
        return this.clipItemsRadioGroup.filter(
            item => item.clipContents === text)[0];
    }

    _getCurrentlySelectedItem () {
        return this.clipItemsRadioGroup.find(item => item.currentlySelected);
    }

    _getAllIMenuItems () {
        return this.historySection._getMenuItems().concat(this.favoritesSection._getMenuItems());
    }

    _setupListener () {
        const metaDisplay = Shell.Global.get().get_display();
        const selection = metaDisplay.get_selection();
        this._setupSelectionTracking(selection);
    }

    _setupSelectionTracking (selection) {
        this.selection = selection;
        this._selectionOwnerChangedId = selection.connect('owner-changed', (selection, selectionType, selectionSource) => {
            this._onSelectionChange(selection, selectionType, selectionSource);
        });
        this._rememberCopiedFiles();
    }

    _setupHistoryIntervalClearing(skipFetch = false) {
        if (!skipFetch)
            this._fetchSettings();

        if (this._intervalSettingChangedId) {
            this.extension.settings.disconnect(this._intervalSettingChangedId);
            this._intervalSettingChangedId = null;
        }
        if (this._intervalToggleChangedId) {
            this.extension.settings.disconnect(this._intervalToggleChangedId);
            this._intervalToggleChangedId = null;
        }
        if (this._historyClearTimeoutId) {
            clearTimeout(this._historyClearTimeoutId);
            this._historyClearTimeoutId = null;
        }

        this._intervalSettingChangedId = this.extension.settings.connect(
            `changed::${PrefsFields.CLEAR_HISTORY_INTERVAL}`,
            this._onHistoryIntervalClearSettingsChanged.bind(this)
        );
        this._intervalToggleChangedId = this.extension.settings.connect(
            `changed::${PrefsFields.CLEAR_HISTORY_ON_INTERVAL}`,
            this._onHistoryIntervalClearSettingsChanged.bind(this)
        );

        if (!CLEAR_HISTORY_ON_INTERVAL) {
            this._updateIntervalTimer(true);
            return;
        }

        const currentTime = Math.ceil(new Date().getTime() / 1000);

        if (NEXT_HISTORY_CLEAR === -1) { //new timer
            this._scheduleNextHistoryClear();
        }
        else if (NEXT_HISTORY_CLEAR < currentTime) { //timer expired
            this._clearHistory(true);
            this._scheduleNextHistoryClear();
        }
        else { //timer already set, but not expired
            // Clean up existing timers before reassigning
            if (this._historyClearTimeoutId) {
                clearTimeout(this._historyClearTimeoutId);
                this._historyClearTimeoutId = null;
            }
            if (this._timerIntervalId) {
                clearInterval(this._timerIntervalId);
                this._timerIntervalId = null;
            }
            
            const timeoutMs = Math.min(Math.max(1000, (NEXT_HISTORY_CLEAR - currentTime) * 1000), HISTORY_CHECK_MS);
            this._historyClearTimeoutId = setTimeout(() => {
                this._historyClearTimeoutId = null;
                if (this._destroyed) return;
                if (Math.ceil(Date.now() / 1000) < NEXT_HISTORY_CLEAR) {
                    this._setupHistoryIntervalClearing(true);
                    return;
                }
                this._clearHistory(true);
                this._scheduleNextHistoryClear();
            }, timeoutMs);
            this._startTimerLabelInterval();
        }
    }

    _onHistoryIntervalClearSettingsChanged(_settings, key) {
        this._fetchSettings();
        if (key === PrefsFields.CLEAR_HISTORY_INTERVAL) {
            this._scheduleNextHistoryClear();
        }
        else if (key === PrefsFields.CLEAR_HISTORY_ON_INTERVAL) {
            if (CLEAR_HISTORY_ON_INTERVAL) {
                this._resetHistoryClearTimer();
                this._setupHistoryIntervalClearing();
            } else {
                this._resetHistoryClearTimer();
            }
        }
    }

    _scheduleNextHistoryClear() {
        this._fetchSettings();

        this._stopTimerLabelInterval();
        if (this._historyClearTimeoutId) {
            clearTimeout(this._historyClearTimeoutId);
            this._historyClearTimeoutId = null;
        }

        if(!CLEAR_HISTORY_ON_INTERVAL) {
            this._resetHistoryClearTimer();
            return;
        }

        const currentTime = Math.ceil(new Date().getTime() / 1000);
        NEXT_HISTORY_CLEAR = currentTime + CLEAR_HISTORY_INTERVAL * 60;
        const timeoutMs = Math.min(Math.max(1000, (NEXT_HISTORY_CLEAR - currentTime) * 1000), HISTORY_CHECK_MS);

        this.extension.settings.set_int(PrefsFields.NEXT_HISTORY_CLEAR, NEXT_HISTORY_CLEAR);

        this._updateIntervalTimer();
        this._startTimerLabelInterval();

        this._historyClearTimeoutId = setTimeout(() => {
            this._historyClearTimeoutId = null;
            if (this._destroyed) return;
            if (Math.ceil(Date.now() / 1000) < NEXT_HISTORY_CLEAR) {
                this._setupHistoryIntervalClearing(true);
                return;
            }
            this._clearHistory(true);
            this._scheduleNextHistoryClear();
        }, timeoutMs);
    }

    _resetHistoryClearTimer() {
        //basically just reset and stop the timer
        if (this._historyClearTimeoutId) {
            clearTimeout(this._historyClearTimeoutId);
            this._historyClearTimeoutId = null;
        }
        clearInterval(this._timerIntervalId);
        this._timerIntervalId = null;
        this._updateIntervalTimer();
        this.extension.settings.set_int(PrefsFields.NEXT_HISTORY_CLEAR, -1);
    }

    // The 1 s tick only repaints the countdown label, which is visible only
    // while the menu is open. The clear timeout is separate and always runs.
    _startTimerLabelInterval() {
        if (this._menuUnavailable || !this._menuOpen ||
            !CLEAR_HISTORY_ON_INTERVAL || this._timerIntervalId)
            return;
        this._timerIntervalId = setInterval(() => this._updateIntervalTimer(), 1000);
        this._updateIntervalTimer();
    }

    _stopTimerLabelInterval() {
        if (this._timerIntervalId) {
            clearInterval(this._timerIntervalId);
            this._timerIntervalId = null;
        }
    }

    _updateIntervalTimer(skipFetch = false) {
        if (this._menuUnavailable)
            return;
        if (!skipFetch)
            this._fetchSettings();
        this.resetTimerButton.visible = CLEAR_HISTORY_ON_INTERVAL;
        this.timerLabel.visible = CLEAR_HISTORY_ON_INTERVAL;
        if (!CLEAR_HISTORY_ON_INTERVAL) return;


        let currentTime = Math.ceil(new Date().getTime() / 1000);
        let timeLeft = NEXT_HISTORY_CLEAR - currentTime;

        if (timeLeft <= 0) {
            this.timerLabel.set_text('');
            return;
        }

        let hours = Math.floor(timeLeft / 3600);
        let minutes = Math.floor((timeLeft % 3600) / 60);
        let seconds = Math.floor(timeLeft % 60);

        let formattedTime = '';
        if (hours > 0) {
            formattedTime += `${hours}h `;
        }
        if (minutes > 0) {
            formattedTime += `${minutes}m `;
        }
        formattedTime += `${seconds}s`;
        this.timerLabel.set_text(formattedTime);
    }

    _initNotifSource () {
        if (!this._notifSource) {
            this._notifSource = new MessageTray.Source({
                title: 'Clipboard Indicator',
                'icon-name': INDICATOR_ICON
            });

            this._notifSource.connect('destroy', () => {
                this._notifSource = null;
            });

            Main.messageTray.add(this._notifSource);
        }
    }

    _destroyNotifSource () {
        if (this._notifSource) {
            this._notifSource.destroy();
            this._notifSource = null;
        }
    }

    // "Cancel" on the copy notification: forget that copy and go back one.
    _cancelNotification (entry) {
        const index = this.clipItemsRadioGroup.findIndex(item => item.entry === entry);
        if (index < 0)
            return;
        const previous = this.clipItemsRadioGroup[index - 1];
        this._ifClipboardHolds(entry, () => previous
            ? this._updateClipboard(previous.entry)
            : this._clearClipboard());
        this._removeEntry(this.clipItemsRadioGroup[index], 'cancel');
    }

    _showNotification (message, transformFn) {
        const dndOn = () =>
            Main.panel.statusArea.dateMenu?._indicator?._settings?.get_boolean(
                'show-banners',
            ) === false;
        if (PRIVATEMODE || dndOn()) {
            return;
        }

        let notification = null;

        this._initNotifSource();

        if (this._notifSource.count === 0) {
            notification = new MessageTray.Notification({
                source: this._notifSource,
                body: message,
                'is-transient': true
            });
        }
        else {
            notification = this._notifSource.notifications[0];
            notification.body = message;
            notification.clearActions();
        }

        if (typeof transformFn === 'function') {
            transformFn(notification);
        }

        this._notifSource.addNotification(notification);
    }

    _createHistoryLabel () {
        this._historyLabel = new St.Label({
            style_class: 'ci-notification-label',
            text: ''
        });

        global.stage.add_child(this._historyLabel);

        this._historyLabel.hide();
    }

    _removeHistoryLabel () {
        if (this._historyLabel) {
            if (this._historyLabel.get_parent()) {
                global.stage.remove_child(this._historyLabel);
            }
            this._historyLabel.destroy();
            this._historyLabel = null;
        }
    }

    togglePrivateMode () {
        this.privateModeMenuItem.toggle();
    }

    _onPrivateModeSwitch () {
        PRIVATEMODE = this.privateModeMenuItem.state;
        // We hide the history in private ModeTypee because it will be out of sync (selected item will not reflect clipboard)
        this.scrollViewMenuSection.actor.visible = !PRIVATEMODE;
        this.scrollViewFavoritesMenuSection.actor.visible = !PRIVATEMODE;
        if (!PRIVATEMODE) {
            this._ensureHistoryBuilt();
            // Whatever was copied in private mode stays on the clipboard; it is
            // only left out of the history and of the top bar text.
            const selected = this._getCurrentlySelectedItem();
            if (selected && this._clipboardSerial === this._privateModeSerial)
                this._updateIndicatorContent(selected.entry);

            this.hbox.remove_style_class_name('private-mode');
            this._showElements();
        } else {
            this._privateModeSerial = this._clipboardSerial;
            this.hbox.add_style_class_name('private-mode');
            this._updateIndicatorContent(null);
            this._showElements();
        }
    }

    _loadSettings () {
        this._settingsChangedId = this.extension.settings.connect('changed',
            this._onSettingsChange.bind(this));

        this._fetchSettings();
    }

    _fetchSettings () {
        const { settings } = this.extension;
        MAX_REGISTRY_LENGTH         = settings.get_int(PrefsFields.HISTORY_SIZE);
        MAX_ENTRY_LENGTH            = settings.get_int(PrefsFields.PREVIEW_SIZE);
        CACHE_ONLY_FAVORITE         = settings.get_boolean(PrefsFields.CACHE_ONLY_FAVORITE);
        DELETE_ENABLED              = settings.get_boolean(PrefsFields.DELETE);
        MOVE_ITEM_FIRST             = settings.get_boolean(PrefsFields.MOVE_ITEM_FIRST);
        NOTIFY_ON_COPY              = settings.get_boolean(PrefsFields.NOTIFY_ON_COPY);
        NOTIFY_ON_CYCLE             = settings.get_boolean(PrefsFields.NOTIFY_ON_CYCLE);
        NOTIFY_ON_CLEAR             = settings.get_boolean(PrefsFields.NOTIFY_ON_CLEAR);
        CONFIRM_ON_CLEAR            = settings.get_boolean(PrefsFields.CONFIRM_ON_CLEAR);
        CONFIRM_ON_PINNED_DELETE    = settings.get_boolean(PrefsFields.CONFIRM_ON_PINNED_DELETE);
        ENABLE_KEYBINDING           = settings.get_boolean(PrefsFields.ENABLE_KEYBINDING);
        MAX_TOPBAR_LENGTH           = settings.get_int(PrefsFields.TOPBAR_PREVIEW_SIZE);
        TOPBAR_DISPLAY_MODE         = settings.get_int(PrefsFields.TOPBAR_DISPLAY_MODE_ID);
        CLEAR_ON_BOOT               = settings.get_boolean(PrefsFields.CLEAR_ON_BOOT);
        PASTE_ON_SELECT             = settings.get_boolean(PrefsFields.PASTE_ON_SELECT);
        DISABLE_DOWN_ARROW          = settings.get_boolean(PrefsFields.DISABLE_DOWN_ARROW);
        BLINK_ICON_ON_COPY          = settings.get_boolean(PrefsFields.BLINK_ICON_ON_COPY);
        STRIP_TEXT                  = settings.get_boolean(PrefsFields.STRIP_TEXT);
        KEEP_SELECTED_ON_CLEAR      = settings.get_boolean(PrefsFields.KEEP_SELECTED_ON_CLEAR);
        PASTE_BUTTON                = settings.get_boolean(PrefsFields.PASTE_BUTTON);
        PINNED_ON_BOTTOM            = settings.get_boolean(PrefsFields.PINNED_ON_BOTTOM);
        CACHE_IMAGES                = settings.get_boolean(PrefsFields.CACHE_IMAGES);
        EXCLUDED_APPS               = settings.get_strv(PrefsFields.EXCLUDED_APPS)
            .map(app => app.trim().toLowerCase().replace(/\.desktop$/, '')).filter(Boolean);
        CLEAR_HISTORY_ON_INTERVAL   = settings.get_boolean(PrefsFields.CLEAR_HISTORY_ON_INTERVAL);
        CLEAR_HISTORY_INTERVAL      = settings.get_int(PrefsFields.CLEAR_HISTORY_INTERVAL);
        NEXT_HISTORY_CLEAR          = settings.get_int(PrefsFields.NEXT_HISTORY_CLEAR);
        CASE_SENSITIVE_SEARCH       = settings.get_boolean(PrefsFields.CASE_SENSITIVE_SEARCH);
        REGEX_SEARCH                = settings.get_boolean(PrefsFields.REGEX_SEARCH);
        OPEN_AT_CURSOR              = settings.get_boolean(PrefsFields.OPEN_AT_CURSOR);
        SHOW_SEARCH_BAR             = settings.get_boolean(PrefsFields.SHOW_SEARCH_BAR);
        SHOW_PRIVATE_MODE           = settings.get_boolean(PrefsFields.SHOW_PRIVATE_MODE);
        SHOW_SETTINGS_BUTTON        = settings.get_boolean(PrefsFields.SHOW_SETTINGS_BUTTON);
        SHOW_CLEAR_HISTORY_BUTTON   = settings.get_boolean(PrefsFields.SHOW_CLEAR_HISTORY_BUTTON);
        SHOW_DELETE_BUTTON          = settings.get_boolean(PrefsFields.SHOW_DELETE_BUTTON);
        SHOW_TAG_BUTTON             = settings.get_boolean(PrefsFields.SHOW_TAG_BUTTON);
        SHOW_PIN_BUTTON             = settings.get_boolean(PrefsFields.SHOW_PIN_BUTTON);
        SHOW_EDIT_BUTTON            = settings.get_boolean(PrefsFields.SHOW_EDIT_BUTTON);
        SHOW_PREVIEW_BUTTON         = settings.get_boolean(PrefsFields.SHOW_PREVIEW_BUTTON);
    }

    async _onSettingsChange () {
        if (this._menuUnavailable)
            return;
        try {
            // Load the settings into variables
            this._fetchSettings();

            // If the toggle is hidden but private mode is on, force it off now
            if (!SHOW_PRIVATE_MODE && PRIVATEMODE && this.privateModeMenuItem) {
                this.privateModeMenuItem.setToggleState(false);
                this._onPrivateModeSwitch();
            }

            // Remove old entries in case the registry size changed
            this._removeOldestEntries();

            // Re-set menu-items lables in case preview size changed
            this._getAllIMenuItems().forEach(mItem => {
                this._setEntryLabel(mItem);
                mItem.pasteBtn.visible = PASTE_BUTTON;
                mItem.icoBtn.visible = SHOW_DELETE_BUTTON;
                mItem.tagBtn.visible = SHOW_TAG_BUTTON;
                mItem.icofavBtn.visible = SHOW_PIN_BUTTON;
                if (mItem.editBtn) mItem.editBtn.visible = SHOW_EDIT_BUTTON;
                if (mItem.imagePreviewBtn) mItem.imagePreviewBtn.visible = SHOW_PREVIEW_BUTTON;
            });

            //update topbar
            this._updateTopbarLayout();
            const serial = this._clipboardSerial;
            const content = await this._getClipboardContent(false);
            if (this._menuUnavailable)
                return;
            // Only what the history knows: a copy made in private mode or in an
            // excluded app must not show up in the top bar. A newer clipboard
            // selection while this read was pending owns the top bar now.
            if (serial === this._clipboardSerial) {
                this._updateIndicatorContent(content &&
                    this.clipItemsRadioGroup.find(item => item.entry.equals(content))?.entry);
            }

            // Bind or unbind shortcuts
            if (ENABLE_KEYBINDING)
                this._bindShortcuts();
            else
                this._unbindShortcuts();

            // Respect UI toggles
            this._showElements();
        } catch (e) {
            console.error('Clipboard Indicator: Failed to update registry');
            console.error(e);
        }
    }

    _bindShortcuts () {
        this._unbindShortcuts();
        this._bindShortcut(PrefsFields.BINDING_CLEAR_HISTORY, this._removeAll);
        this._bindShortcut(PrefsFields.BINDING_PREV_ENTRY, this._previousEntry);
        this._bindShortcut(PrefsFields.BINDING_NEXT_ENTRY, this._nextEntry);
        this._bindShortcut(PrefsFields.BINDING_TOGGLE_MENU, this._toggleMenu);
        this._bindShortcut(PrefsFields.BINDING_PRIVATE_MODE, this.togglePrivateMode);
    }

    _unbindShortcuts () {
        this._shortcutsBindingIds.forEach(
            (id) => Main.wm.removeKeybinding(id)
        );

        this._shortcutsBindingIds = [];
    }

    _bindShortcut (name, cb) {
        Main.wm.addKeybinding(
            name,
            this.extension.settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            cb.bind(this)
        );

        this._shortcutsBindingIds.push(name);
    }

    _updateTopbarLayout () {
        if(TOPBAR_DISPLAY_MODE === 0){
            this.icon.visible = true;
            this._buttonText.visible = false;
            this._buttonImgPreview.visible = false;
            this.show();
        }
        if(TOPBAR_DISPLAY_MODE === 1){
            this.icon.visible = false;
            this._buttonText.visible = true;
            this._buttonImgPreview.visible = true;
            this.show();
        }
        if(TOPBAR_DISPLAY_MODE === 2){
            this.icon.visible = true;
            this._buttonText.visible = true;
            this._buttonImgPreview.visible = true;
            this.show();
        }
        if (TOPBAR_DISPLAY_MODE === 3) {
            this.hide();
        }
        if(!DISABLE_DOWN_ARROW) {
            this._downArrow.visible = true;
        } else {
            this._downArrow.visible = false;
        }
    }

    _disconnectSettings () {
        if (!this._settingsChangedId)
            return;

        this.extension.settings.disconnect(this._settingsChangedId);
        this._settingsChangedId = null;

        if (this._intervalSettingChangedId) {
            this.extension.settings.disconnect(this._intervalSettingChangedId);
            this._intervalSettingChangedId = null;
        }

        if (this._intervalToggleChangedId) {
            this.extension.settings.disconnect(this._intervalToggleChangedId);
            this._intervalToggleChangedId = null;
        }

        if (this._historyClearTimeoutId) {
            clearTimeout(this._historyClearTimeoutId);
            this._historyClearTimeoutId = null;
        }
    }

    _disconnectSelectionListener () {
        if (!this._selectionOwnerChangedId)
            return;

        this.selection?.disconnect(this._selectionOwnerChangedId);
        this._selectionOwnerChangedId = 0;
        this.selection = null;
    }

    _clearDelayedSelectionTimeout () {
        if (this._delayedSelectionTimeoutId) {
            clearTimeout(this._delayedSelectionTimeoutId);
            this._delayedSelectionTimeoutId = null;
        }
    }

    _selectEntryWithDelay (entry) {
        this._selectMenuItem(entry, false);

        this._delayedSelectionTimeoutId = setTimeout(() => {
            // Before the write: it emits owner-changed, which clears this id.
            this._delayedSelectionTimeoutId = null;
            this._selectMenuItem(entry);  //select the item
        }, DELAYED_SELECTION_TIMEOUT);
    }

    _previousEntry () {
        if (PRIVATEMODE) return;
        this._ensureHistoryBuilt();

        this._clearDelayedSelectionTimeout();

        this._getAllIMenuItems().some((mItem, i, menuItems) => {
            if (mItem.currentlySelected) {
                i--;                                 //get the previous index
                if (i < 0) i = menuItems.length - 1; //cycle if out of bound
                let index = i + 1;                   //index to be displayed

                if(NOTIFY_ON_CYCLE) {
                    this._showNotification(index + ' / ' + menuItems.length + ': ' + menuItems[i].entry.getStringValue());
                }
                if (MOVE_ITEM_FIRST) {
                    this._selectEntryWithDelay(menuItems[i]);
                }
                else {
                    this._selectMenuItem(menuItems[i]);
                }
                return true;
            }
            return false;
        });
    }

    _nextEntry () {
        if (PRIVATEMODE) return;
        this._ensureHistoryBuilt();

        this._clearDelayedSelectionTimeout();

        this._getAllIMenuItems().some((mItem, i, menuItems) => {
            if (mItem.currentlySelected) {
                i++;                                 //get the next index
                if (i === menuItems.length) i = 0;   //cycle if out of bound
                let index = i + 1;                     //index to be displayed

                if(NOTIFY_ON_CYCLE) {
                    this._showNotification(index + ' / ' + menuItems.length + ': ' + menuItems[i].entry.getStringValue());
                }
                if (MOVE_ITEM_FIRST) {
                    this._selectEntryWithDelay(menuItems[i]);
                }
                else {
                    this._selectMenuItem(menuItems[i]);
                }
                return true;
            }
            return false;
        });
    }

    _toggleMenu () {
        if (!this.menu.isOpen && OPEN_AT_CURSOR) {
            const [x, y] = global.get_pointer();
            this._cursorActor.set_position(x, y);
            this.menu.sourceActor = this._cursorActor;
        }
        this.menu.toggle();
    }




    async _pasteItem (menuItem) {
        const entry = menuItem.entry;
        this.menu.close();
        let previous, serial;
        do {
            // Pressed again before the last paste was over: what the clipboard
            // holds now is borrowed, not the user's copy.
            this._returnClipboard();
            serial = this._clipboardSerial;
            previous = await this._readClipboardForRestore();
            if (this._destroyed) return;
        } while (serial !== this._clipboardSerial); // a newer copy: read that one
        this.preventIndicatorUpdate = true;
        this._updateClipboard(entry);
        if (serial === this._clipboardSerial) { // nothing to paste
            this.preventIndicatorUpdate = false;
            return;
        }
        this._borrowed = {previous, serial: this._clipboardSerial};
        if (this._pastingKeypressTimeout) {
            clearTimeout(this._pastingKeypressTimeout);
            this._pastingKeypressTimeout = null;
        }
        if (this._pastingResetTimeout) {
            clearTimeout(this._pastingResetTimeout);
            this._pastingResetTimeout = null;
        }
        this._pastingKeypressTimeout = setTimeout(() => {
            this._pastingKeypressTimeout = null;
            if (this._destroyed) return;
            this.keyboard ??= new Keyboard();
            if (this.keyboard.purpose === Clutter.InputContentPurpose.TERMINAL) {
                this.keyboard.press(Clutter.KEY_Control_L);
                this.keyboard.press(Clutter.KEY_Shift_L);
                this.keyboard.press(Clutter.KEY_Insert);
                this.keyboard.release(Clutter.KEY_Insert);
                this.keyboard.release(Clutter.KEY_Shift_L);
                this.keyboard.release(Clutter.KEY_Control_L);
            }
            else {
                this.keyboard.press(Clutter.KEY_Shift_L);
                this.keyboard.press(Clutter.KEY_Insert);
                this.keyboard.release(Clutter.KEY_Insert);
                this.keyboard.release(Clutter.KEY_Shift_L);
            }

            this._pastingResetTimeout = setTimeout(() => {
                this._pastingResetTimeout = null;
                if (this._destroyed) return;
                this.preventIndicatorUpdate = false;
                this._returnClipboard();
            }, 50);
        }, 50);
    }

    // Ends what _pasteItem() started: puts back what was on the clipboard before.
    _returnClipboard () {
        const {previous, serial} = this._borrowed ?? {};
        this._borrowed = null;
        // a copy made meanwhile is newer than what was there before
        if (previous && serial === this._clipboardSerial)
            this._writeClipboard(previous.mimetype, previous.data);
    }

    _showImagePreview (entry, onClose = null) {
        this._closeImagePreview();
        this.menu.close();

        const monitor = Main.layoutManager.currentMonitor;

        const overlay = new St.Widget({
            reactive: true,
            can_focus: true,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            style: 'background-color: rgba(0, 0, 0, 0.75);',
        });

        this.__imagePreviewOverlay = overlay;
        global.stage.add_child(overlay);
        overlay.grab_key_focus();

        const close = () => {
            this._closeImagePreview();
            if (onClose) onClose();
        };

        overlay._previewClickId = overlay.connect('button-press-event', () => {
            close();
            return Clutter.EVENT_STOP;
        });

        overlay._previewKeyId = overlay.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const maxW = Math.floor(monitor.width * 0.5);
        const maxH = Math.floor(monitor.height * 0.4);

        const bin = new St.Bin({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        bin.add_constraint(new Clutter.AlignConstraint({
            source: overlay,
            align_axis: Clutter.AlignAxis.X_AXIS,
            factor: 0.5,
        }));
        bin.add_constraint(new Clutter.AlignConstraint({
            source: overlay,
            align_axis: Clutter.AlignAxis.Y_AXIS,
            factor: 0.5,
        }));
        overlay.add_child(bin);

        this.registry.getEntryAsTexture(entry).then(actor => {
            if (this._destroyed || this.__imagePreviewOverlay !== overlay) {
                try { actor?.destroy(); } catch (_) {}
                return;
            }
            if (!actor) return;

            let contentHandlerId = actor.connect('notify::content', () => {
                const [, natW] = actor.get_preferred_width(-1);
                const [, natH] = actor.get_preferred_height(-1);

                if (natW > 0 && natH > 0) {
                    actor.disconnect(contentHandlerId);
                    contentHandlerId = null;
                    const scale = Math.min(1, maxW / natW, maxH / natH);
                    bin.set_size(Math.round(natW * scale), Math.round(natH * scale));
                }
            });

            actor.connect('destroy', () => {
                if (contentHandlerId) {
                    actor.disconnect(contentHandlerId);
                    contentHandlerId = null;
                }
            });

            bin.set_child(actor);
        }).catch(e => {
            console.error('Clipboard Indicator: failed to load image preview');
            console.error(e);
        });
    }

    _showTagDialog (menuItem, reopenOnClose = false) {
        if (this._destroyed) return;
        const dialog = new ModalDialog.ModalDialog({ destroyOnClose: true });
        this._openDialogs?.add(dialog);
        dialog.connect('closed', () => this._openDialogs?.delete(dialog));

        const onDialogClose = () => {
            if (this._destroyed) return;
            if (reopenOnClose) {
                this._focusItemOnOpen = menuItem;
                this.menu.open();
            }
        };

        const textEntry = new St.Entry({
            text: menuItem.entry.getTag() || '',
            hint_text: _('Enter tag…'),
            can_focus: true,
            x_expand: true,
            style: 'min-width: 300px;',
        });

        dialog.contentLayout.add_child(textEntry);

        dialog.addButton({
            label: _('Discard'),
            action: () => {
                dialog.close();
                onDialogClose();
            },
            key: Clutter.KEY_Escape,
        });

        dialog.addButton({
            label: _('Save'),
            action: () => {
                if (this._destroyed) {
                    dialog.close();
                    return;
                }
                const tag = textEntry.get_text().trim() || null;
                menuItem.entry.setTag(tag);
                this._updateTagLabel(menuItem);
                this._updateCache();
                dialog.close();
                onDialogClose();
            },
            default: true,
        });

        dialog.open();
        textEntry.grab_key_focus();
    }

    _updateTagLabel (menuItem) {
        if (menuItem.tagLabel) {
            menuItem.actor.remove_child(menuItem.tagLabel);
            menuItem.tagLabel.destroy();
            menuItem.tagLabel = null;
        }

        const tag = menuItem.entry.getTag();
        if (tag) {
            menuItem.tagLabel = new St.Label({
                text: tag,
                style_class: 'ci-tag-label',
                y_align: Clutter.ActorAlign.CENTER,
            });
            menuItem.actor.insert_child_above(menuItem.tagLabel, menuItem.label);
        }
    }

    _showEditDialog (menuItem, reopenOnClose = false) {
        if (this._destroyed) return;
        const dialog = new ModalDialog.ModalDialog({ destroyOnClose: true });
        this._openDialogs?.add(dialog);
        dialog.connect('closed', () => this._openDialogs?.delete(dialog));

        const onDialogClose = () => {
            if (this._destroyed) return;
            if (reopenOnClose) {
                this._focusItemOnOpen = menuItem;
                this.menu.open();
            }
        };

        const scrollView = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: false,
            style: 'min-width: 400px; min-height: 100px; max-height: 400px;',
        });

        const clutterText = new Clutter.Text({
            text: menuItem.entry.getStringValue(),
            editable: true,
            reactive: true,
            single_line_mode: false,
            activatable: false,
            line_wrap: true,

        });

        const white = new Cogl.Color();
        white.init_from_4f(1.0, 1.0, 1.0, 1.0);
        const selectionBlue = new Cogl.Color();
        selectionBlue.init_from_4f(0.39, 0.59, 1.0, 0.71);
        clutterText.color = white;
        clutterText.selection_color = selectionBlue;
        clutterText.selected_text_color = white;

        const textBox = new St.BoxLayout({
            style_class: 'ci-edit-textbox',
            x_expand: true,
            y_expand: true,
            vertical: true,
        });

        textBox.add_child(clutterText);

        scrollView.add_child(textBox);
        dialog.contentLayout.add_child(scrollView);

        dialog.addButton({
            label: _('Discard'),
            action: () => {
                dialog.close();
                onDialogClose();
            },
            key: Clutter.KEY_Escape,
        });

        dialog.addButton({
            label: _('Save'),
            action: () => {
                if (this._destroyed) {
                    dialog.close();
                    return;
                }
                const newText = clutterText.get_text();
                // compares with the text from before the edit
                if (menuItem.currentlySelected)
                    this._ifClipboardHolds(menuItem.entry, () => this._updateClipboard(menuItem.entry));
                menuItem.entry.setText(newText);
                menuItem.clipContents = newText;
                this._setEntryLabel(menuItem);
                this._updateCache();
                dialog.close();
                onDialogClose();
            },
            default: true,
        });

        if (reopenOnClose) this.menu.close();
        dialog.open();
        clutterText.grab_key_focus();
    }

    _closeImagePreview () {
        if (!this.__imagePreviewOverlay) return;

        const overlay = this.__imagePreviewOverlay;
        this.__imagePreviewOverlay = null;

        if (overlay._previewClickId) overlay.disconnect(overlay._previewClickId);
        if (overlay._previewKeyId) overlay.disconnect(overlay._previewKeyId);

        if (overlay.get_parent()) global.stage.remove_child(overlay);
        overlay.destroy();
    }

    _clearTimeouts () {
        if (this._imagePreviewTimeout) clearTimeout(this._imagePreviewTimeout);
        if (this._setFocusOnOpenTimeout) clearTimeout(this._setFocusOnOpenTimeout);
        if (this._pastingKeypressTimeout) clearTimeout(this._pastingKeypressTimeout);
        if (this._pastingResetTimeout) clearTimeout(this._pastingResetTimeout);
        if (this._historyClearTimeoutId) clearTimeout(this._historyClearTimeoutId);
        this._stopTimerLabelInterval();
        if (this._blinkAnimationTimeout) clearTimeout(this._blinkAnimationTimeout);
        if (this._abandonReadTimeout) clearTimeout(this._abandonReadTimeout);
    }

    _clearClipboard () {
        this.extension.clipboard.set_text(CLIPBOARD_TYPE, "");
        this._updateIndicatorContent(null);
    }

    _updateClipboard (entry) {
        const bytes = entry.asBytes();
        if (entry.isImage() && (!bytes || bytes.get_size() === 0))
            return;
        this.extension.clipboard.set_content(CLIPBOARD_TYPE, entry.mimetype(), bytes);
        this._updateIndicatorContent(entry);
    }

    async _getClipboardContent (cacheImage = true) {
        for (let type of CLIPBOARD_MIMETYPES) {
            if (this._destroyed)
                return null;
            let result = await new Promise(resolve => this.extension.clipboard.get_content(CLIPBOARD_TYPE, type, (clipBoard, bytes) => {
                if (this._destroyed || bytes === null || bytes.get_size() === 0) {
                    resolve(null);
                    return;
                }

                // HACK: workaround for GNOME 2nd+ copy mangling mimetypes https://gitlab.gnome.org/GNOME/gnome-shell/-/issues/8233
                // In theory GNOME or XWayland should auto-convert this back to UTF8_STRING for legacy apps when it's needed https://gitlab.gnome.org/GNOME/gtk/-/merge_requests/5300
                if (type === "UTF8_STRING") {
                    type = "text/plain;charset=utf-8";
                }

                const entry = new ClipboardEntry(type, bytes.get_data(), false);
                if (CACHE_IMAGES && cacheImage && entry.isImage()) {
                    this.registry.writeEntryFile(entry);
                }
                resolve(entry);
            }));

            if (result) {
                if (!CACHE_IMAGES && result.isImage()) {
                    return null;
                }
                else {
                    return result;
                }
            }
        }

        return null;
    }
});
