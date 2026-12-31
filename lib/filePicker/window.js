// The picker window of one portal request.
import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';

import {
    ATTRIBUTES, enumerate, fileOf, isDirectoryPath, isFolder, listRecent, searchTree,
} from './files.js';
import {
    GRID_ZOOM_LEVELS, History, compareNames, complete, describeFilter, dialogHeaderInfo,
    dropTarget, duplicateName, gridZoomPercent, loadState, matchesQuery, nameError,
    parseDroppedPaths, rememberFolder, resolvePath, saveState, splitTyped, startFolder,
    stemLength, stepGridSize, terminalArgv, uniqueName,
} from './logic.js';
import {FolderCounts, NautilusPrefs} from './metadata.js';
import {pickerSettings} from './settings.js';
import {Sidebar} from './sidebar.js';
import {Thumbnails} from './thumbnails.js';
import {CALLER_STATE_FILENAME, parseCallerState} from './windowPolicy.js';

const DONE = 0;
const CANCELLED = 1;

/** what a dialog may change: name here, settings key, GSettings type */
const VIEW_KEYS = [
    ['width', 'window-width', 'int'],
    ['height', 'window-height', 'int'],
    ['view', 'view', 'string'],
    ['gridIconSize', 'grid-icon-size', 'int'],
    ['showCaptions', 'grid-captions', 'boolean'],
    ['showHidden', 'show-hidden', 'boolean'],
    ['sortColumn', 'sort-column', 'string'],
    ['sortDescending', 'sort-descending', 'boolean'],
];

const CSS = `
window.picker-window {
    background-color: @window_bg_color;
    border-top: 2px solid @accent_bg_color;
}
window.picker-window.mode-folder {
    border-top-color: @warning_bg_color;
}
window.picker-window.mode-save {
    border-top-color: @success_bg_color;
}

/* ── Tier 1: Spacious Dialog Title Bar ── */
window.picker-window headerbar.picker-dialog-header {
    min-height: 56px;
    padding: 8px 14px;
    background-color: mix(@window_bg_color, #000000, 0.14);
    border-bottom: 1px solid alpha(@window_fg_color, 0.08);
    box-shadow: none;
}
window.picker-window .picker-title-box {
    padding: 2px 8px;
}
window.picker-window .picker-title {
    font-size: 1.05em;
    font-weight: 700;
    letter-spacing: 0.01em;
}
window.picker-window .picker-subtitle {
    font-size: 0.82em;
    opacity: 0.68;
}
window.picker-window .picker-mode-badge {
    padding: 5px 11px;
    border-radius: 7px;
    font-size: 0.82em;
    font-weight: 700;
    letter-spacing: 0.01em;
    background-color: alpha(@accent_bg_color, 0.18);
    border: 1px solid alpha(@accent_bg_color, 0.36);
    color: @accent_color;
}
window.picker-window .picker-mode-badge.folder {
    background-color: alpha(@warning_bg_color, 0.18);
    border-color: alpha(@warning_bg_color, 0.40);
    color: @warning_color;
}
window.picker-window .picker-mode-badge.save {
    background-color: alpha(@success_bg_color, 0.18);
    border-color: alpha(@success_bg_color, 0.40);
    color: @success_color;
}
window.picker-window .picker-app-chip {
    padding: 4px 10px;
    border-radius: 7px;
    font-size: 0.82em;
    font-weight: 600;
    background-color: alpha(@window_fg_color, 0.08);
    border: 1px solid alpha(@window_fg_color, 0.14);
    color: alpha(@window_fg_color, 0.90);
}
window.picker-window button.picker-close-btn {
    min-width: 28px;
    min-height: 28px;
    padding: 0;
    margin: 0;
    border-radius: 6px;
    border: none;
    background: transparent;
    box-shadow: none;
    opacity: 0.78;
}
window.picker-window button.picker-close-btn:hover {
    background-color: alpha(@destructive_bg_color, 0.85);
    color: #ffffff;
    opacity: 1;
}
window.picker-window button.picker-close-btn:active {
    background-color: @destructive_bg_color;
    color: #ffffff;
    opacity: 1;
}

/* ── Tier 2: Navigation & View Toolbar ── */
window.picker-window .picker-nav-bar {
    padding: 7px 14px;
    background-color: @window_bg_color;
    border-bottom: 1px solid alpha(@window_fg_color, 0.08);
}
window.picker-window .picker-nav-bar button {
    min-height: 30px;
    border-radius: 6px;
}
window.picker-window .picker-path-box {
    padding: 2px 4px;
    border-radius: 7px;
    background-color: alpha(@window_fg_color, 0.05);
    border: 1px solid alpha(@window_fg_color, 0.10);
}
window.picker-window .picker-crumb {
    min-height: 26px;
    padding: 2px 8px;
    border-radius: 5px;
    font-weight: 500;
    background: transparent;
    border: none;
    box-shadow: none;
}
window.picker-window .picker-crumb:hover {
    background-color: alpha(@window_fg_color, 0.09);
}
window.picker-window .picker-crumb.current {
    font-weight: 700;
    background-color: alpha(@accent_bg_color, 0.18);
    color: @accent_color;
}
window.picker-window .picker-crumb-sep {
    opacity: 0.40;
    padding: 0 1px;
}
window.picker-window .picker-path-edit {
    min-height: 26px;
    min-width: 28px;
    padding: 2px 6px;
    border-radius: 5px;
    background: transparent;
    border: none;
    box-shadow: none;
    opacity: 0.72;
}
window.picker-window .picker-path-edit:hover {
    background-color: alpha(@window_fg_color, 0.09);
    opacity: 1;
}
window.picker-window .picker-segmented {
    border-radius: 7px;
    background-color: alpha(@window_fg_color, 0.05);
    border: 1px solid alpha(@window_fg_color, 0.10);
    padding: 2px;
}
window.picker-window .picker-segmented > button {
    min-height: 26px;
    min-width: 30px;
    padding: 2px 8px;
    border-radius: 5px;
    border: none;
    background: transparent;
    box-shadow: none;
}
window.picker-window .picker-segmented > button:hover {
    background-color: alpha(@window_fg_color, 0.08);
}
window.picker-window .picker-segmented > button:checked {
    background-color: alpha(@accent_bg_color, 0.24);
    color: @accent_color;
}

/* ── Contextual Save & Filter Bars ── */
window.picker-window .picker-save-bar {
    padding: 8px 14px;
    background-color: mix(@window_bg_color, @success_bg_color, 0.07);
    border-bottom: 1px solid alpha(@window_fg_color, 0.08);
}
window.picker-window .picker-context-bar {
    padding: 6px 14px;
    background-color: mix(@window_bg_color, @accent_bg_color, 0.09);
    border-bottom: 1px solid alpha(@window_fg_color, 0.08);
}

/* ── Three-Pane Surface Hierarchy ── */
window.picker-window .picker-sidebar {
    background-color: mix(@window_bg_color, #000000, 0.15);
}
window.picker-window .picker-sidebar list {
    background: transparent;
    padding: 8px 6px;
}
window.picker-window .picker-sidebar row {
    border-radius: 6px;
    padding: 6px 10px;
    margin: 1px 0;
}
window.picker-window .picker-sidebar row:selected {
    background-color: alpha(@accent_bg_color, 0.22);
    color: @window_fg_color;
}
window.picker-window .picker-view {
    padding: 6px;
}
window.picker-window .picker-view row, window.picker-window .picker-view cell {
    min-height: 32px;
}
window.picker-window .picker-cell { padding: 3px 4px; }
window.picker-window .picker-grid-cell {
    padding: 8px 6px;
    border-radius: 8px;
}
window.picker-window gridview.picker-view > child {
    border-radius: 8px;
    padding: 2px;
}
window.picker-window .picker-caption {
    font-size: 0.80em;
    opacity: 0.70;
}
window.picker-window .picker-zoom-row { padding: 4px 8px; }
window.picker-window .picker-dim-item { opacity: 0.48; }
window.picker-window .picker-thumb {
    border-radius: 6px;
    box-shadow: 0 2px 6px alpha(#000000, 0.35);
}
window.picker-window .picker-list-thumb { border-radius: 4px; }
window.picker-window .picker-video-badge {
    background: alpha(#000000, 0.76);
    color: #ffffff;
    border-radius: 99px;
    padding: 3px;
    margin: 4px;
}

/* ── Bottom Dialog Action Bar ── */
window.picker-window .picker-action-bar {
    padding: 10px 14px;
    background-color: mix(@window_bg_color, #000000, 0.12);
    border-top: 1px solid alpha(@window_fg_color, 0.10);
}
window.picker-window .picker-action-btn {
    min-height: 34px;
    padding: 4px 16px;
    border-radius: 7px;
    font-weight: 600;
}
window.picker-window .picker-drop-active {
    outline: 2px dashed @accent_color;
    outline-offset: -4px;
}
`;

const PORTAL_APP_ID = 'org.freedesktop.impl.portal.desktop.hsx2';

let GdkWayland = null;
let DesktopAppInfo = null;
let optionalGiLoaded = false;

/**
 * Load platform-specific / GLib-version-specific GI namespaces dynamically so
 * the picker never fails to start on X11-only builds or older GLib (< 2.80).
 */
export async function preloadOptionalGi() {
    if (optionalGiLoaded)
        return;
    optionalGiLoaded = true;
    try {
        GdkWayland = (await import('gi://GdkWayland?version=4.0')).default;
    } catch {
        GdkWayland = null;
    }
    try {
        DesktopAppInfo = (await import('gi://GioUnix')).default.DesktopAppInfo;
    } catch {
        DesktopAppInfo = Gio.DesktopAppInfo ?? null;
    }
}

let cachedBootId = null;
function currentBootId() {
    if (cachedBootId !== null)
        return cachedBootId;
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/sys/kernel/random/boot_id');
        cachedBootId = ok ? new TextDecoder().decode(bytes).trim() : '';
    } catch {
        cachedBootId = '';
    }
    return cachedBootId;
}

let prepared = false;
let pickerApp = null;
function prepare() {
    if (prepared)
        return;
    if (GLib.get_prgname() !== PORTAL_APP_ID)
        GLib.set_prgname(PORTAL_APP_ID);
    if (!GLib.get_application_name())
        GLib.set_application_name('File Picker');
    // A dialog focuses its entry a moment after opening; selecting everything
    // then would drop the stem-only selection, and typing the extension.
    Gtk.Settings.get_default().gtk_entry_select_on_focus = false;
    pickerApp = new Adw.Application({
        application_id: PORTAL_APP_ID,
        flags: Gio.ApplicationFlags.NON_UNIQUE,
    });
    pickerApp.register(null);
    const provider = new Gtk.CssProvider();
    provider.load_from_string(CSS);
    // Scoped strictly to window.picker-window; priority above user gtk.css so
    // custom themes cannot crush header spacing or strip rounded badges.
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider,
        Gtk.STYLE_PROVIDER_PRIORITY_USER + 1);
    prepared = true;
}

/** `ay` path options are NUL-terminated byte strings. */
const pathFromBytes = bytes => bytes
    ? new TextDecoder().decode(bytes).replace(/\0+$/, '')
    : null;

function buildFilter([name, rules]) {
    const filter = new Gtk.FileFilter({name});
    for (const [type, value] of rules) {
        if (type === 0)
            filter.add_pattern(value);
        else
            filter.add_mime_type(value);
    }
    return filter;
}

const items = model => Array.from({length: model.get_n_items()}, (_, i) => model.get_item(i));
const pathExists = path => GLib.file_test(path, GLib.FileTest.EXISTS);

const iconButton = (icon, tooltip, action) => new Gtk.Button({
    icon_name: icon, tooltip_text: tooltip, action_name: action,
});

class Picker {
    constructor(request, reply) {
        this._cleanups = [];
        try {
            this._build(request, reply);
        } catch (error) {
            // openPicker has not returned an owner to the portal yet.
            this.destroy(false);
            throw error;
        }
    }

    _build({kind, appId, parent, title, options}, reply) {
        prepare();
        const option = key => options[key]?.recursiveUnpack();
        this._kind = kind;
        this._appId = appId;
        this._reply = reply;
        this._option = option;
        this._save = kind === 'SaveFile';
        this._folderMode = kind === 'SaveFiles' || (kind === 'OpenFile' && !!option('directory'));
        this._multiple = kind === 'OpenFile' && !!option('multiple');
        this._settings = pickerSettings();
        // The view as this dialog opened, to tell what was changed in it.
        this._opened = Object.fromEntries(VIEW_KEYS.map(
            ([name, key, type]) => [name, this._settings[`get_${type}`](key)]));
        this._state = {...loadState(), ...this._opened};
        this._history = new History();
        this._source = 'folder';
        this._searchStore = new Gio.ListStore({item_type: Gio.FileInfo});
        this._work = new Gio.Cancellable();
        this._nautilus = new NautilusPrefs(() => this._refreshMetadata());
        this._folderCounts = new FolderCounts({
            showHidden: this._state.showHidden,
            rule: this._nautilus.countRule,
        });
        this._thumbnails = this._settings.get_boolean('thumbnails') ? new Thumbnails() : null;

        this._window = new Adw.Window({
            application: pickerApp,
            title: title || (this._save ? 'Save File' : 'Open File'),
            default_width: this._state.width,
            default_height: this._state.height,
            width_request: 560,
            height_request: 360,
            modal: option('modal') ?? true,
        });
        // add_css_class preserves Adw.Window's default .background / .csd classes;
        // passing css_classes in the constructor would wipe them and make the window transparent.
        this._window.add_css_class('picker-window');

        this._buildFilters();
        this._buildModel();
        this._buildViews();
        this._buildLayout(title);
        this._buildActions();
        this._connectKeys();
        this._connectDrop();

        const start = startFolder({
            folder: pathFromBytes(option('current_folder')),
            file: pathFromBytes(option('current_file')),
        }, this._state, appId, isDirectoryPath, undefined, {
            startIn: this._settings.get_string('start-in'),
            fixed: this._settings.get_string('start-folder'),
        });
        this._navigate(start);

        if (this._save) {
            const file = pathFromBytes(option('current_file'));
            this._name.text = file
                ? GLib.filename_display_basename(file)
                : option('current_name') ?? '';
        }

        this._window.connect('close-request', () => {
            this._reply(CANCELLED);
            return true;
        });
        // xdg-foreign: attach to the calling window during realize — BEFORE
        // present() commits the initial Wayland surface — so Mutter marks the
        // dialog transient/skip-taskbar on frame 0 without flashing on the panel.
        if (parent.startsWith('wayland:')) {
            const handle = parent.slice('wayland:'.length);
            this._window.connect('realize', () => {
                const surface = this._window.get_surface();
                if (typeof surface?.set_transient_for_exported === 'function')
                    surface.set_transient_for_exported(handle);
                else if (GdkWayland && surface instanceof GdkWayland.WaylandToplevel)
                    surface.set_transient_for_exported(handle);
            });
        }
        this._window.present();

        if (this._save) {
            this._name.grab_focus();
            this._name.select_region(0, stemLength(this._name.text));
        } else {
            this._focusView();
        }
        // Initial focus may have picked a sidebar row.
        this._sidebar.select(start);
    }

    _toTop() {
        const flags = Gtk.ListScrollFlags.FOCUS;
        if (this._state.view === 'list')
            this._list.scroll_to(0, null, flags, null);
        else
            this._grid.scroll_to(0, flags, null);
        this._focusView();
    }

    _focusView() {
        const name = this._viewStack.visible_child_name;
        if (name === 'list')
            this._list.grab_focus();
        else if (name === 'grid')
            this._grid.grab_focus();
        else
            this._viewStack.grab_focus();
    }

    destroy(saveChoices = true) {
        if (this._destroyed)
            return;
        this._destroyed = true;
        // A failed settings write or a partially built widget must not leave
        // GTK holding JS factory callbacks until a later GC sweep.
        const release = cleanup => {
            try { cleanup(); } catch (error) { logError(error, 'hsx2-picker: cleanup'); }
        };
        this._cleanups.forEach(release);
        this._cleanups.length = 0;
        release(() => this._work?.cancel());
        release(() => this._searchWork?.cancel());
        if (saveChoices)
            release(() => this._saveChoices());

        if (this._crumbScrollIdleId) {
            release(() => GLib.source_remove(this._crumbScrollIdleId));
            this._crumbScrollIdleId = 0;
        }
        if (this._popupResizeIdleId) {
            release(() => GLib.source_remove(this._popupResizeIdleId));
            this._popupResizeIdleId = 0;
        }
        for (const cells of [this._gridBoxes, this._listSizeLabels, this._listModLabels]) {
            for (const cell of cells ?? []) {
                release(() => {
                    cell.info = null;
                    cell._picture?.set_paintable(null);
                });
            }
            cells?.clear();
        }
        for (const service of [this._nautilus, this._folderCounts, this._sidebar, this._thumbnails])
            release(() => service?.destroy());
        // Detach both models while their factories are disconnected, even
        // if the first view was only partly constructed.
        release(() => this._list?.set_model(null));
        release(() => this._grid?.set_model(null));
        release(() => this._dirList?.set_file(null));
        release(() => this._window?.destroy());
    }

    _saveChoices() {
        if (this._accepted) {
            // Another dialog may have saved since this one opened.
            const state = loadState();
            rememberFolder(state, this._appId, this._accepted);
            saveState(state);
        }
        if (!this._settings.get_boolean('remember-view'))
            return;
        const [width, height] = this._window.get_default_size();
        const [sortColumn, order] = this._sortBeforeRecent ?? this._sortChoice();
        const now = {
            ...this._state, width, height, sortColumn,
            sortDescending: order === Gtk.SortType.DESCENDING,
        };
        // Only what changed here: the settings page may be open.
        for (const [name, key, type] of VIEW_KEYS) {
            if (now[name] !== this._opened[name])
                this._settings[`set_${type}`](key, now[name]);
        }
    }

    // ── model ────────────────────────────────────────────────────────────

    _buildFilters() {
        const current = this._option('current_filter');
        const specs = [...this._option('filters') ?? []];
        if (current && !specs.some(spec => spec[0] === current[0]))
            specs.push(current);
        this._syntheticAllIndex = -1;
        let infos = specs.map(([name, rules]) => describeFilter(name, rules));
        if (specs.length && !infos.some(info => info.allFiles)) {
            this._syntheticAllIndex = specs.length;
            specs.push(['All Files', [[0, '*']]]);
            infos = specs.map(([name, rules]) => describeFilter(name, rules));
        }
        this._filterSpecs = specs;
        this._filterInfo = infos;
        this._fileFilters = specs.map(buildFilter);
        this._filterIndex = Math.max(0, specs.findIndex(spec => spec[0] === current?.[0]));
        this._allFilesIndex = infos.findIndex(info => info.allFiles);
        this._preferredFilterIndex = this._filterInfo[this._filterIndex]?.allFiles
            ? Math.max(0, infos.findIndex(info => !info.allFiles))
            : this._filterIndex;
    }

    _visible(info) {
        if (!this._state.showHidden && (info.get_is_hidden() || info.get_is_backup()) &&
            this._source !== 'recent')
            return false;
        // A subfolder search matched already; the box filters what is shown.
        if (this._source === 'folder' && this._query &&
            !matchesQuery(info.get_display_name(), this._query))
            return false;
        if (isFolder(info))
            return true;
        // Keep files visible (dimmed) in folder mode so users can verify a folder's contents.
        if (this._folderMode)
            return true;
        const filter = this._fileFilters[this._filterIndex];
        return !filter || filter.match(info);
    }

    _buildModel() {
        this._dirList = new Gtk.DirectoryList({attributes: ATTRIBUTES, monitored: true});
        this._filter = Gtk.CustomFilter.new(info => this._visible(info));
        this._filtered = new Gtk.FilterListModel({model: this._dirList, filter: this._filter});
        this._sorted = new Gtk.SortListModel({model: this._filtered});
        this._selection = this._multiple
            ? new Gtk.MultiSelection({model: this._sorted})
            : new Gtk.SingleSelection({model: this._sorted, autoselect: false, can_unselect: true});
        this._selection.connect('selection-changed', () => this._onSelection());
        this._sorted.connect('items-changed', () => this._onItems());
        this._dirList.connect('notify::loading', () => this._onItems());
        this._dirList.connect('notify::error', () => this._onItems());
    }

    _selected() {
        const bitset = this._selection.get_selection();
        return Array.from({length: bitset.get_size()},
            (_, i) => this._sorted.get_item(bitset.get_nth(i))).filter(Boolean);
    }

    // ── views ────────────────────────────────────────────────────────────

    _factory(build, update) {
        const factory = new Gtk.SignalListItemFactory();
        const connect = (signal, handler) => {
            const id = factory.connect(signal, handler);
            this._cleanups.push(() => factory.disconnect(id));
        };
        connect('setup', (_factory, cell) => {
            const widget = build();
            const click = new Gtk.GestureClick({button: 3});
            click.connect('pressed', (gesture, _n, x, y) => {
                gesture.set_state(Gtk.EventSequenceState.CLAIMED);
                const position = cell.get_position();
                if (!this._selection.is_selected(position))
                    this._selection.select_item(position, true);
                this._popup(widget, x, y, this._fileMenu());
            });
            widget.add_controller(click);
            cell.set_child(widget);
        });
        connect('bind', (_factory, cell) => update(cell.get_child(), cell.get_item()));
        connect('unbind', (_factory, cell) => {
            const widget = cell.get_child();
            if (!widget)
                return;
            widget.info = null;
            if (widget._picture) {
                widget._picture.set_paintable(null);
                widget._picture.visible = false;
            }
        });
        return factory;
    }

    _column(id, title, build, update, compare, expand = false) {
        const column = new Gtk.ColumnViewColumn({
            title, expand, resizable: true,
            factory: this._factory(build, update),
            sorter: Gtk.CustomSorter.new((a, b) => compare(a, b)),
        });
        column.sortId = id;
        column.visible = id === 'name' || this._settings.get_strv('columns').includes(id);
        this._columns.push(column);
        this._list.append_column(column);
    }

    _applyDim(widget, info) {
        if (this._folderMode && !isFolder(info))
            widget.add_css_class('picker-dim-item');
        else
            widget.remove_css_class('picker-dim-item');
    }

    _showThumb(box, info, path) {
        box._picture.set_filename(path);
        box._picture.visible = true;
        box._icon.visible = false;
        if (box._videoBadge)
            box._videoBadge.visible = (info.get_content_type() ?? '').startsWith('video/');
    }

    _sizeGridBox(box, size) {
        const chars = Math.max(12, Math.round((size + 28) / 8));
        box.width_request = Math.max(108, size + 36);
        box._thumbBox.set_size_request(size, size);
        box._picture.set_size_request(size, size);
        box._icon.set_size_request(size, size);
        box._icon.pixel_size = size;
        box._label.max_width_chars = chars;
        for (const caption of box._captions)
            caption.max_width_chars = chars + 2;
    }

    _zoomGrid(direction) {
        const next = stepGridSize(this._state.gridIconSize, direction);
        if (next === this._state.gridIconSize)
            return;
        this._state.gridIconSize = next;
        for (const box of this._gridBoxes)
            this._sizeGridBox(box, next);
        this._syncZoomUi();
    }

    _syncZoomUi() {
        const size = this._state.gridIconSize;
        if (this._zoomResetButton) {
            this._zoomResetButton.label = `${gridZoomPercent(size)}%`;
            this._zoomResetButton.tooltip_text = `${size} px — click to reset (Ctrl+0)`;
        }
        if (this._zoomOutAction)
            this._zoomOutAction.enabled = size > GRID_ZOOM_LEVELS[0];
        if (this._zoomInAction)
            this._zoomInAction.enabled = size < GRID_ZOOM_LEVELS[GRID_ZOOM_LEVELS.length - 1];
    }

    _updateGridCaptions(box, info, count = null) {
        const types = this._state.showCaptions ? this._nautilus.captions : [];
        const resolvedCount = count ?? (isFolder(info) ? this._folderCounts.peek(info) : null);
        for (let i = 0; i < box._captions.length; i++) {
            const label = box._captions[i];
            if (i < types.length) {
                label.label = this._nautilus.formatter.get(types[i], info, resolvedCount);
                label.visible = true;
            } else {
                label.label = '';
                label.visible = false;
            }
        }
    }

    _bindGridCaptions(box, info) {
        this._updateGridCaptions(box, info);
        if (this._state.showCaptions && isFolder(info) &&
            this._nautilus.captions.includes('size') &&
            this._folderCounts.peek(info) === null) {
            this._folderCounts.request(info).then(count => {
                if (!this._destroyed && count !== null && box.info === info)
                    this._updateGridCaptions(box, info, count);
            });
        }
    }

    _bindListSize(label, info) {
        label.info = info;
        if (!isFolder(info)) {
            label.label = GLib.format_size(info.get_size());
            return;
        }
        const cached = this._folderCounts.peek(info);
        label.label = cached === null ? '' : this._nautilus.formatter.itemCount(cached);
        if (cached === null) {
            this._folderCounts.request(info).then(count => {
                if (!this._destroyed && count !== null && label.info === info)
                    label.label = this._nautilus.formatter.itemCount(count);
            });
        }
    }

    _refreshMetadata() {
        this._folderCounts.configure({
            showHidden: this._state.showHidden,
            rule: this._nautilus.countRule,
        });
        for (const box of this._gridBoxes) {
            if (box.info)
                this._bindGridCaptions(box, box.info);
        }
        for (const label of this._listSizeLabels) {
            if (label.info)
                this._bindListSize(label, label.info);
        }
        for (const label of this._listModLabels) {
            if (label.info)
                label.label = this._nautilus.formatter.formatDate(label.info, 'date_modified');
        }
        this._onSelection();
    }

    _buildViews() {
        this._columns = [];
        this._gridBoxes = new Set();
        this._listSizeLabels = new Set();
        this._listModLabels = new Set();
        this._list = new Gtk.ColumnView();
        this._list.add_css_class('data-table');
        this._list.add_css_class('picker-view');
        const nameCell = () => {
            const box = new Gtk.Box({spacing: 8, css_classes: ['picker-cell']});
            const icon = new Gtk.Image({pixel_size: 20, width_request: 24, height_request: 24});
            const picture = new Gtk.Picture({
                width_request: 24, height_request: 24,
                content_fit: Gtk.ContentFit.CONTAIN, can_shrink: true,
                css_classes: ['picker-list-thumb'], visible: false,
            });
            const label = new Gtk.Label({
                xalign: 0, hexpand: true, ellipsize: Pango.EllipsizeMode.MIDDLE,
            });
            box.append(icon);
            box.append(picture);
            box.append(label);
            box._icon = icon;
            box._picture = picture;
            box._label = label;
            return box;
        };
        const textCell = () => new Gtk.Label({
            xalign: 0, css_classes: ['picker-cell', 'dim-label'],
            ellipsize: Pango.EllipsizeMode.END,
        });
        const byName = (a, b) => compareNames(a.get_display_name(), b.get_display_name());
        const time = info => info.get_modification_date_time()?.to_unix() ?? 0;
        const type = info => isFolder(info)
            ? 'Folder' : Gio.content_type_get_description(info.get_content_type() ?? '');

        this._column('name', 'Name', nameCell, (box, info) => {
            box.info = info;
            box._picture.set_paintable(null);
            box._picture.visible = false;
            box._icon.visible = true;
            box._icon.gicon = info.get_icon();
            box._label.label = info.get_display_name();
            // Search and recent mix folders: say where each file is.
            box.tooltip_text = fileOf(info)?.get_path() ?? null;
            this._applyDim(box, info);
            if (this._thumbnails && !isFolder(info)) {
                const thumbnail = info.get_attribute_byte_string('thumbnail::path');
                if (thumbnail) {
                    this._showThumb(box, info, thumbnail);
                } else {
                    this._thumbnails.request(info).then(path => {
                        if (!this._destroyed && path && box.info === info)
                            this._showThumb(box, info, path);
                    });
                }
            }
        }, byName, true);
        this._column('size', 'Size', () => {
            const label = textCell();
            this._listSizeLabels.add(label);
            return label;
        }, (label, info) => {
            this._bindListSize(label, info);
            this._applyDim(label, info);
        }, (a, b) => {
            if (isFolder(a) && isFolder(b)) {
                const ca = this._folderCounts.peek(a) ?? -1;
                const cb = this._folderCounts.peek(b) ?? -1;
                return Math.sign(ca - cb) || byName(a, b);
            }
            return Math.sign(a.get_size() - b.get_size()) || byName(a, b);
        });
        this._column('type', 'Type', () => {
            const label = textCell();
            label.width_chars = 14;
            label.max_width_chars = 18;
            return label;
        }, (label, info) => {
            label.label = type(info);
            this._applyDim(label, info);
        }, (a, b) => compareNames(type(a), type(b)) || byName(a, b));
        this._column('modified', 'Modified', () => {
            const label = textCell();
            this._listModLabels.add(label);
            return label;
        }, (label, info) => {
            label.info = info;
            label.label = this._nautilus.formatter.formatDate(info, 'date_modified');
            this._applyDim(label, info);
        }, (a, b) => Math.sign(time(a) - time(b)) || byName(a, b));

        const sorter = new Gtk.MultiSorter();
        if (this._settings.get_boolean('folders-first'))
            sorter.append(Gtk.CustomSorter.new((a, b) => isFolder(b) - isFolder(a)));
        sorter.append(this._list.get_sorter());
        this._sorted.sorter = sorter;
        this._sortBy(this._state.sortColumn,
            this._state.sortDescending ? Gtk.SortType.DESCENDING : Gtk.SortType.ASCENDING);

        this._grid = new Gtk.GridView({
            max_columns: 20, min_columns: 2,
            factory: this._factory(() => {
                const size = this._state.gridIconSize;
                const box = new Gtk.Box({
                    orientation: Gtk.Orientation.VERTICAL, spacing: 4,
                    css_classes: ['picker-grid-cell'],
                });
                const slot = new Gtk.Box({
                    halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER,
                });
                const icon = new Gtk.Image({pixel_size: size});
                const picture = new Gtk.Picture({
                    content_fit: Gtk.ContentFit.CONTAIN, can_shrink: true,
                    css_classes: ['picker-thumb'], visible: false,
                });
                slot.append(icon);
                slot.append(picture);
                const thumbBox = new Gtk.Overlay({
                    halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER,
                });
                thumbBox.set_child(slot);
                const videoBadge = new Gtk.Image({
                    icon_name: 'media-playback-start-symbolic', pixel_size: 12,
                    css_classes: ['picker-video-badge'],
                    halign: Gtk.Align.END, valign: Gtk.Align.END, visible: false,
                });
                thumbBox.add_overlay(videoBadge);
                const label = new Gtk.Label({
                    wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, lines: 2,
                    ellipsize: Pango.EllipsizeMode.END, justify: Gtk.Justification.CENTER,
                    max_width_chars: 14,
                });
                const captions = Array.from({length: 3}, () => new Gtk.Label({
                    wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, lines: 2,
                    ellipsize: Pango.EllipsizeMode.END, justify: Gtk.Justification.CENTER,
                    css_classes: ['dim-label', 'picker-caption'],
                    visible: false,
                }));
                box.append(thumbBox);
                box.append(label);
                for (const caption of captions)
                    box.append(caption);
                box._thumbBox = thumbBox;
                box._icon = icon;
                box._picture = picture;
                box._videoBadge = videoBadge;
                box._label = label;
                box._captions = captions;
                this._sizeGridBox(box, size);
                this._gridBoxes.add(box);
                return box;
            }, (box, info) => {
                // Cells are recycled: remember which file this one shows now.
                box.info = info;
                this._sizeGridBox(box, this._state.gridIconSize);
                box._picture.set_paintable(null);
                box._picture.visible = false;
                box._videoBadge.visible = false;
                box._icon.visible = true;
                box._icon.gicon = info.get_icon();
                box._label.label = info.get_display_name();
                box.tooltip_text = fileOf(info)?.get_path() ?? null;
                this._applyDim(box, info);
                this._bindGridCaptions(box, info);
                if (this._thumbnails && !isFolder(info)) {
                    const thumbnail = info.get_attribute_byte_string('thumbnail::path');
                    if (thumbnail) {
                        this._showThumb(box, info, thumbnail);
                    } else {
                        this._thumbnails.request(info).then(path => {
                            if (!this._destroyed && path && box.info === info)
                                this._showThumb(box, info, path);
                        });
                    }
                }
            }),
        });
        this._grid.add_css_class('picker-view');

        for (const view of [this._list, this._grid]) {
            view.model = this._selection;
            view.connect('activate', (_view, position) =>
                this._activate(this._sorted.get_item(position)));
        }
    }

    _sortBy(id, order) {
        const column = this._columns.find(c => c.sortId === id) ?? this._columns[0];
        this._list.sort_by_column(column, order);
    }

    _sortChoice() {
        const sorter = this._list.get_sorter();
        const column = sorter.get_primary_sort_column();
        return [column?.sortId ?? 'name', sorter.get_primary_sort_order()];
    }

    // ── layout ───────────────────────────────────────────────────────────

    _lookupDesktopApp(id) {
        if (!id)
            return null;
        const desktopId = id.endsWith('.desktop') ? id : `${id}.desktop`;
        const Ctor = DesktopAppInfo ?? Gio.DesktopAppInfo;
        if (!Ctor)
            return null;
        try {
            const info = Ctor.new(desktopId);
            if (info)
                return {name: info.get_display_name() || id, icon: info.get_icon()};
        } catch {
            // Unknown or malformed desktop id.
        }
        return null;
    }

    _resolveCallerApp() {
        const direct = this._lookupDesktopApp(this._appId);
        if (direct)
            return direct;
        if (this._appId)
            return {name: this._appId, icon: null};

        try {
            const path = GLib.build_filenamev([GLib.get_user_runtime_dir(), CALLER_STATE_FILENAME]);
            if (!GLib.file_test(path, GLib.FileTest.EXISTS))
                return null;
            const [ok, bytes] = GLib.file_get_contents(path);
            if (!ok)
                return null;
            const hint = parseCallerState(
                new TextDecoder().decode(bytes),
                Date.now(),
                undefined,
                currentBootId() || null,
            );
            if (!hint)
                return null;
            const info = this._lookupDesktopApp(hint.desktopId);
            if (info)
                return info;
            return hint.name ? {name: hint.name, icon: null} : null;
        } catch {
            return null;
        }
    }

    _buildLayout(title) {
        const headerInfo = dialogHeaderInfo({
            kind: this._kind,
            appId: this._appId,
            title,
            multiple: this._multiple,
            folderMode: this._folderMode,
            saveFilesCount: (this._option('files') ?? []).length,
        });

        // Tier 1: Spacious, unmistakable Dialog Title Bar.
        this._window.add_css_class(`mode-${headerInfo.badgeKind}`);
        const titleBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL, spacing: 3,
            valign: Gtk.Align.CENTER, halign: Gtk.Align.CENTER,
            css_classes: ['picker-title-box'],
        });
        titleBox.append(new Gtk.Label({
            label: headerInfo.heading,
            ellipsize: Pango.EllipsizeMode.END,
            css_classes: ['picker-title'],
        }));
        titleBox.append(new Gtk.Label({
            label: headerInfo.subtitle,
            ellipsize: Pango.EllipsizeMode.END,
            css_classes: ['picker-subtitle'],
        }));
        const dialogHeader = new Adw.HeaderBar({
            show_start_title_buttons: false,
            show_end_title_buttons: false,
            title_widget: titleBox,
        });
        dialogHeader.add_css_class('picker-dialog-header');
        const badge = new Gtk.Box({
            spacing: 6, valign: Gtk.Align.CENTER,
            css_classes: ['picker-mode-badge', headerInfo.badgeKind],
        });
        badge.append(new Gtk.Image({icon_name: headerInfo.badgeIcon, pixel_size: 14}));
        badge.append(new Gtk.Label({label: headerInfo.badge}));
        dialogHeader.pack_start(badge);

        const callerApp = this._resolveCallerApp();
        if (callerApp) {
            const chip = new Gtk.Box({
                spacing: 6, valign: Gtk.Align.CENTER,
                tooltip_text: `Requested by ${callerApp.name}`,
                css_classes: ['picker-app-chip'],
            });
            chip.append(callerApp.icon
                ? new Gtk.Image({gicon: callerApp.icon, pixel_size: 15})
                : new Gtk.Image({icon_name: 'application-x-executable-symbolic', pixel_size: 14}));
            chip.append(new Gtk.Label({
                label: callerApp.name,
                ellipsize: Pango.EllipsizeMode.END,
                max_width_chars: 22,
            }));
            dialogHeader.pack_start(chip);
        }
        const closeBtn = new Gtk.Button({
            icon_name: 'window-close-symbolic',
            tooltip_text: 'Close (Escape)',
            action_name: 'picker.cancel',
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.CENTER,
        });
        closeBtn.add_css_class('picker-close-btn');
        dialogHeader.pack_end(closeBtn);

        // Tier 2: Sleek Navigation & View Toolbar.
        const navBar = new Gtk.Box({spacing: 10, css_classes: ['picker-nav-bar']});
        const history = new Gtk.Box({css_classes: ['linked']});
        history.append(iconButton('go-previous-symbolic', 'Back (Alt+Left)', 'picker.back'));
        history.append(iconButton('go-next-symbolic', 'Forward (Alt+Right)', 'picker.forward'));
        history.append(iconButton('go-up-symbolic', 'Parent folder (Alt+Up)', 'picker.up'));
        navBar.append(history);

        this._crumbs = new Gtk.Box({spacing: 2});
        this._crumbScroll = new Gtk.ScrolledWindow({
            child: this._crumbs, hexpand: true, vscrollbar_policy: Gtk.PolicyType.NEVER,
            hscrollbar_policy: Gtk.PolicyType.EXTERNAL,
        });
        const editPathBtn = iconButton('document-edit-symbolic', 'Type a path (Ctrl+L)',
            'picker.location');
        editPathBtn.add_css_class('picker-path-edit');
        const crumbArea = new Gtk.Box({spacing: 4, css_classes: ['picker-path-box']});
        crumbArea.append(this._crumbScroll);
        crumbArea.append(editPathBtn);
        this._location = new Gtk.Entry({
            hexpand: true, placeholder_text: 'Path, ~ or file:// — Tab completes',
        });
        this._location.connect('activate', () => this._goTyped());
        this._pathStack = new Gtk.Stack({hexpand: true});
        this._pathStack.add_named(crumbArea, 'crumbs');
        this._pathStack.add_named(this._location, 'entry');
        navBar.append(this._pathStack);

        const menu = new Gio.Menu();
        const zoomSection = new Gio.Menu();
        const zoomItem = Gio.MenuItem.new(null, null);
        zoomItem.set_attribute_value('custom', new GLib.Variant('s', 'zoom'));
        zoomSection.append_item(zoomItem);
        menu.append_section(null, zoomSection);
        const views = new Gio.Menu();
        views.append('List', 'picker.view::list');
        views.append('Grid (Thumbnails)', 'picker.view::grid');
        menu.append_section(null, views);
        const sorts = new Gio.Menu();
        for (const [id, label] of [['name', 'Name'], ['size', 'Size'], ['type', 'Type'],
            ['modified', 'Modified']])
            sorts.append(label, `picker.sort::${id}`);
        sorts.append('Reverse order', 'picker.reverse');
        menu.append_submenu('Sort by', sorts);
        const toggles = new Gio.Menu();
        toggles.append('Show hidden files', 'picker.hidden');
        toggles.append('Grid captions', 'picker.captions');
        menu.append_section(null, toggles);
        const actions = new Gio.Menu();
        actions.append('New folder', 'picker.new-folder');
        actions.append('Refresh', 'picker.refresh');
        actions.append('Open in Terminal', 'picker.open-terminal');
        menu.append_section(null, actions);

        const zoomControls = new Gtk.Box({
            css_classes: ['linked', 'picker-zoom-row'], homogeneous: false, halign: Gtk.Align.CENTER,
        });
        zoomControls.append(new Gtk.Button({
            icon_name: 'zoom-out-symbolic', tooltip_text: 'Smaller icons (Ctrl+-)',
            action_name: 'picker.zoom-out',
        }));
        this._zoomResetButton = new Gtk.Button({
            action_name: 'picker.zoom-reset', width_request: 64,
        });
        zoomControls.append(this._zoomResetButton);
        zoomControls.append(new Gtk.Button({
            icon_name: 'zoom-in-symbolic', tooltip_text: 'Larger icons (Ctrl++)',
            action_name: 'picker.zoom-in',
        }));
        const menuPopover = Gtk.PopoverMenu.new_from_model(menu);
        menuPopover.add_child(zoomControls, 'zoom');

        const tools = new Gtk.Box({spacing: 6});
        if (this._save || this._folderMode)
            tools.append(iconButton('folder-new-symbolic', 'New folder (Ctrl+Shift+N)', 'picker.new-folder'));
        this._searchButton = new Gtk.ToggleButton({
            icon_name: 'system-search-symbolic', tooltip_text: 'Search (Ctrl+F, or just type)',
        });
        tools.append(this._searchButton);

        const viewSwitch = new Gtk.Box({spacing: 2, css_classes: ['picker-segmented']});
        this._listViewBtn = new Gtk.ToggleButton({
            icon_name: 'view-list-symbolic', tooltip_text: 'List view (Ctrl+1)',
            action_name: 'picker.view', action_target: new GLib.Variant('s', 'list'),
        });
        this._gridViewBtn = new Gtk.ToggleButton({
            icon_name: 'view-grid-symbolic', tooltip_text: 'Grid thumbnail view (Ctrl+2)',
            action_name: 'picker.view', action_target: new GLib.Variant('s', 'grid'),
        });
        viewSwitch.append(this._listViewBtn);
        viewSwitch.append(this._gridViewBtn);
        tools.append(viewSwitch);

        tools.append(new Gtk.MenuButton({
            icon_name: 'open-menu-symbolic', tooltip_text: 'View and folder options',
            popover: menuPopover,
        }));
        navBar.append(tools);

        const view = new Adw.ToolbarView({top_bar_style: Adw.ToolbarStyle.FLAT});
        view.add_top_bar(dialogHeader);
        view.add_top_bar(navBar);

        const contextBar = this._buildContextBar();
        if (contextBar)
            view.add_top_bar(contextBar);

        if (this._save) {
            const row = new Gtk.Box({
                spacing: 8, css_classes: ['picker-save-bar'],
            });
            this._name = new Gtk.Entry({hexpand: true, activates_default: true});
            this._nameNote = new Gtk.Label({css_classes: ['warning'], visible: false});
            this._name.connect('changed', () => this._onName());
            row.append(new Gtk.Label({label: 'Save as', css_classes: ['heading']}));
            row.append(this._name);
            row.append(this._nameNote);
            view.add_top_bar(row);
        }

        this._searchEntry = new Gtk.SearchEntry({hexpand: true, placeholder_text: 'Search'});
        this._deep = new Gtk.CheckButton({
            label: 'Include subfolders',
            active: this._settings.get_boolean('search-subfolders'),
        });
        const searchRow = new Gtk.Box({spacing: 12});
        searchRow.append(this._searchEntry);
        searchRow.append(this._deep);
        this._searchBar = new Gtk.SearchBar({
            child: new Adw.Clamp({child: searchRow, maximum_size: 600}),
        });
        this._searchBar.connect_entry(this._searchEntry);
        this._searchButton.bind_property('active', this._searchBar, 'search-mode-enabled',
            1 | 2 /* bidirectional, sync create */);
        this._searchBar.connect('notify::search-mode-enabled', () => {
            if (!this._searchBar.search_mode_enabled)
                this._search('');
        });
        this._searchEntry.connect('search-changed', () => this._search(this._searchEntry.text));
        this._searchEntry.connect('activate', () => this._acceptFirstMatch());
        this._deep.connect('toggled', () => this._search(this._searchEntry.text));
        view.add_top_bar(this._searchBar);

        this._empty = new Adw.StatusPage({css_classes: ['compact']});
        this._viewStack = new Gtk.Stack({hexpand: true, vexpand: true, focusable: true});
        this._viewStack.add_named(new Gtk.ScrolledWindow({child: this._list}), 'list');
        this._viewStack.add_named(new Gtk.ScrolledWindow({child: this._grid}), 'grid');
        this._viewStack.add_named(this._empty, 'empty');
        this._searchBar.key_capture_widget = this._viewStack;
        const background = new Gtk.GestureClick({button: 3});
        background.connect('pressed', (_gesture, _n, x, y) =>
            this._popup(this._viewStack, x, y, this._folderMenu()));
        this._viewStack.add_controller(background);

        this._sidebar = new Sidebar({
            open: path => this._navigate(path),
            recent: () => this._showRecent(),
            error: message => this._toast(message),
            mountOperation: () => new Gtk.MountOperation({parent: this._window}),
        }, this._settings.get_boolean('show-recent-folders') ? this._state.recentFolders : [], {
            recent: this._settings.get_boolean('show-recent') &&
                !this._save && !this._folderMode,
        });
        this._sidebar.widget.add_css_class('picker-sidebar');

        this._body = new Gtk.Box();
        this._body.append(this._sidebar.widget);
        this._body.append(new Gtk.Separator({orientation: Gtk.Orientation.VERTICAL}));
        this._body.append(this._viewStack);
        this._toasts = new Adw.ToastOverlay({child: this._body});
        view.set_content(this._toasts);
        view.add_bottom_bar(this._buildFooter());

        this._window.content = view;
        this._window.set_default_widget(this._acceptButton);
    }

    _buildFooter() {
        const footer = new Gtk.Box({
            spacing: 10, css_classes: ['picker-action-bar'],
        });
        this._status = new Gtk.Label({
            xalign: 0, hexpand: true, ellipsize: Pango.EllipsizeMode.MIDDLE,
            css_classes: ['dim-label'],
        });
        footer.append(this._status);

        this._choices = [];
        for (const [id, label, entries, initial] of this._option('choices') ?? []) {
            if (entries.length) {
                const drop = Gtk.DropDown.new_from_strings(entries.map(e => e[1]));
                drop.selected = Math.max(0, entries.findIndex(e => e[0] === initial));
                footer.append(new Gtk.Label({label}));
                footer.append(drop);
                this._choices.push([id, () => entries[drop.selected][0]]);
            } else {
                const check = new Gtk.CheckButton({label, active: initial === 'true'});
                footer.append(check);
                this._choices.push([id, () => String(check.active)]);
            }
        }

        if (this._fileFilters.length) {
            this._filterDrop = Gtk.DropDown.new_from_strings(
                this._filterInfo.map(info => info.label));
            this._filterDrop.selected = this._filterIndex;
            this._filterDrop.connect('notify::selected', () => {
                if (this._filterDrop.selected !== this._filterIndex)
                    this._selectFilter(this._filterDrop.selected);
            });
            footer.append(this._filterDrop);
        }

        const cancel = new Gtk.Button({
            label: '_Cancel', use_underline: true, action_name: 'picker.cancel',
            width_request: 88,
        });
        cancel.add_css_class('picker-action-btn');
        const fallback = this._save ? '_Save' : this._folderMode ? '_Select' : '_Open';
        this._acceptButton = new Gtk.Button({
            label: this._option('accept_label') || fallback,
            use_underline: true, action_name: 'picker.accept', width_request: 102,
        });
        this._acceptButton.add_css_class('suggested-action');
        this._acceptButton.add_css_class('picker-action-btn');
        footer.append(cancel);
        footer.append(this._acceptButton);
        this._syncFilterUi();
        return footer;
    }

    _buildContextBar() {
        if (this._folderMode || !this._fileFilters.length)
            return null;
        const bar = new Gtk.Box({
            spacing: 8,
            css_classes: ['picker-context-bar'],
        });
        this._contextIcon = new Gtk.Image({
            icon_name: 'document-properties-symbolic',
        });
        this._contextLabel = new Gtk.Label({
            xalign: 0, hexpand: true, ellipsize: Pango.EllipsizeMode.END,
        });
        bar.append(this._contextIcon);
        bar.append(this._contextLabel);
        if (this._allFilesIndex >= 0 && this._preferredFilterIndex !== this._allFilesIndex) {
            this._filterToggleButton = new Gtk.Button({
                css_classes: ['flat', 'caption'],
                valign: Gtk.Align.CENTER,
            });
            this._filterToggleButton.connect('clicked', () => {
                const target = this._filterIndex === this._allFilesIndex
                    ? this._preferredFilterIndex : this._allFilesIndex;
                this._selectFilter(target);
            });
            bar.append(this._filterToggleButton);
        }
        return bar;
    }

    _selectFilter(index) {
        if (index < 0 || index >= this._fileFilters.length)
            return;
        this._filterIndex = index;
        if (!this._filterInfo[index]?.allFiles)
            this._preferredFilterIndex = index;
        if (this._filterDrop && this._filterDrop.selected !== index)
            this._filterDrop.selected = index;
        this._syncFilterUi();
        this._refilter();
    }

    _syncFilterUi() {
        if (!this._contextLabel || this._folderMode || !this._filterInfo?.length)
            return;
        const active = this._filterInfo[this._filterIndex];
        if (!active)
            return;
        if (active.allFiles) {
            this._contextLabel.label = 'Showing all files';
            this._contextLabel.tooltip_text = null;
            if (this._filterToggleButton) {
                const preferred = this._filterSpecs[this._preferredFilterIndex]?.[0] || 'filter';
                this._filterToggleButton.label = `Use “${preferred}”`;
            }
        } else {
            this._contextLabel.label = `Accepted files: ${active.label}`;
            this._contextLabel.tooltip_text = active.fullPatterns || active.label;
            if (this._filterToggleButton)
                this._filterToggleButton.label = 'Show All Files';
        }
    }

    // ── actions and keys ─────────────────────────────────────────────────

    _buildActions() {
        this._actions = new Gio.SimpleActionGroup();
        const add = (name, run, accels = []) => {
            const action = new Gio.SimpleAction({name});
            action.connect('activate', () => run());
            this._actions.add_action(action);
            for (const accel of accels) {
                this._shortcuts.add_shortcut(new Gtk.Shortcut({
                    trigger: Gtk.ShortcutTrigger.parse_string(accel),
                    action: Gtk.NamedAction.new(`picker.${name}`),
                }));
            }
            return action;
        };
        const stateful = (name, type, value, run) => {
            const action = new Gio.SimpleAction({
                name, parameter_type: type, state: value,
            });
            action.connect('activate', (_action, parameter) => run(action, parameter));
            this._actions.add_action(action);
            return action;
        };
        this._shortcuts = new Gtk.ShortcutController({scope: Gtk.ShortcutScope.GLOBAL});

        add('cancel', () => this._reply(CANCELLED));
        add('accept', () => this._accept(), ['<Control>Return']);
        this._back = add('back', () => this._go(this._history.back()), ['<Alt>Left']);
        this._forward = add('forward', () => this._go(this._history.forward()), ['<Alt>Right']);
        add('up', () => this._up(), ['<Alt>Up']);
        add('location', () => this._showLocation(this._folderText()), ['<Control>l']);
        add('search', () => {
            this._searchBar.search_mode_enabled = true;
            this._searchEntry.grab_focus();
        }, ['<Control>f']);
        add('new-folder', () => this._newFolder(), ['<Control><Shift>n']);
        add('refresh', () => this._refreshFolder(), ['F5', '<Control>r']);
        add('rename', () => this._rename(), ['F2']);
        add('duplicate', () => this._duplicate());
        add('trash', () => this._trash(), ['Delete']);
        add('copy-path', () => this._copyPath(), ['<Control><Shift>c']);
        add('copy-name', () => this._copyName());
        add('open-external', () => this._openExternal());
        add('use-name', () => this._useSelectedName());
        add('open-terminal', () => this._openTerminal(), ['<Control><Shift>t']);
        add('show-in-files', () => this._showInFiles());
        add('paste-path', () => this._pastePath());
        add('open-item', () => this._activate(this._selected()[0]));
        add('select-all', () => this._selection.select_all(), ['<Control>a']);

        const string = new GLib.VariantType('s');
        const view = stateful('view', string, new GLib.Variant('s', this._state.view),
            (action, parameter) => {
                action.set_state(parameter);
                this._state.view = parameter.unpack();
                this._onItems();
            });
        add('view-list', () => view.activate(new GLib.Variant('s', 'list')), ['<Control>1']);
        add('view-grid', () => view.activate(new GLib.Variant('s', 'grid')), ['<Control>2']);
        this._zoomInAction = add('zoom-in', () => this._zoomGrid(1),
            ['<Control>plus', '<Control>equal', '<Control>KP_Add']);
        this._zoomOutAction = add('zoom-out', () => this._zoomGrid(-1),
            ['<Control>minus', '<Control>KP_Subtract']);
        add('zoom-reset', () => this._zoomGrid(0), ['<Control>0', '<Control>KP_0']);
        this._syncZoomUi();
        stateful('sort', string, new GLib.Variant('s', this._state.sortColumn),
            (action, parameter) => {
                action.set_state(parameter);
                this._sortBy(parameter.unpack(), this._sortChoice()[1]);
            });
        add('reverse', () => {
            const [column, order] = this._sortChoice();
            this._sortBy(column, order === Gtk.SortType.ASCENDING
                ? Gtk.SortType.DESCENDING : Gtk.SortType.ASCENDING);
        });
        const toggle = (name, key, apply, accel = null) => {
            const action = stateful(name, null, new GLib.Variant('b', this._state[key]), () => {
                this._state[key] = !this._state[key];
                action.set_state(new GLib.Variant('b', this._state[key]));
                apply(this._state[key]);
            });
            if (accel) {
                this._shortcuts.add_shortcut(new Gtk.Shortcut({
                    trigger: Gtk.ShortcutTrigger.parse_string(accel),
                    action: Gtk.NamedAction.new(`picker.${name}`),
                }));
            }
        };
        toggle('hidden', 'showHidden', () => {
            this._refilter();
            this._refreshMetadata();
        }, '<Control>h');
        toggle('captions', 'showCaptions', () => this._refreshMetadata());

        this._window.insert_action_group('picker', this._actions);
        this._window.add_controller(this._shortcuts);
    }

    _connectKeys() {
        const keys = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        keys.connect('key-pressed', (_controller, keyval, _code, mods) => {
            const focus = this._window.get_focus();
            const typing = focus instanceof Gtk.Editable;
            if (keyval === Gdk.KEY_Escape)
                return this._escape();
            if (keyval === Gdk.KEY_Tab && this._inLocation(focus) && !mods) {
                this._complete();
                return true;
            }
            if (!typing && (keyval === Gdk.KEY_slash || keyval === Gdk.KEY_asciitilde)) {
                this._showLocation(String.fromCharCode(keyval));
                return true;
            }
            // The hidden search box would swallow these before the shortcuts.
            if (!typing && !mods && !this._window.get_visible_dialog() &&
                (keyval === Gdk.KEY_F2 || keyval === Gdk.KEY_Delete)) {
                this._actions.activate_action(
                    keyval === Gdk.KEY_F2 ? 'rename' : 'trash', null);
                return true;
            }
            if (!typing && keyval === Gdk.KEY_BackSpace) {
                this._up();
                return true;
            }
            if (!typing && !this._window.get_visible_dialog() &&
                (mods & Gdk.ModifierType.CONTROL_MASK) &&
                !(mods & (Gdk.ModifierType.SHIFT_MASK | Gdk.ModifierType.ALT_MASK)) &&
                (keyval === Gdk.KEY_v || keyval === Gdk.KEY_V)) {
                this._pastePath();
                return true;
            }
            return false;
        });
        this._window.add_controller(keys);

        // The mouse's back and forward buttons.
        const mouse = new Gtk.GestureClick({
            button: 0, propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        mouse.connect('pressed', gesture => {
            const button = gesture.get_current_button();
            if (button !== 8 && button !== 9)
                return;
            gesture.set_state(Gtk.EventSequenceState.CLAIMED);
            this._actions.activate_action(button === 8 ? 'back' : 'forward', null);
        });
        this._window.add_controller(mouse);

        // Ctrl + mouse wheel / touchpad scroll zooms the grid view like Nautilus.
        let scrollAcc = 0;
        let lastScrollUs = 0;
        const scroll = new Gtk.EventControllerScroll({
            flags: Gtk.EventControllerScrollFlags.VERTICAL,
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        scroll.connect('scroll', (controller, _dx, dy) => {
            const state = controller.get_current_event_state();
            if (!(state & Gdk.ModifierType.CONTROL_MASK) || this._state.view !== 'grid')
                return false;
            const now = GLib.get_monotonic_time();
            if (now - lastScrollUs > 300000 || (scrollAcc !== 0 && Math.sign(dy) !== Math.sign(scrollAcc)))
                scrollAcc = 0;
            lastScrollUs = now;
            scrollAcc += dy;
            if (Math.abs(scrollAcc) >= 0.8) {
                this._zoomGrid(scrollAcc < 0 ? 1 : -1);
                scrollAcc = 0;
            }
            return true;
        });
        this._viewStack.add_controller(scroll);
    }

    _connectDrop() {
        const builder = new Gdk.ContentFormatsBuilder();
        builder.add_gtype(Gdk.FileList.$gtype);
        builder.add_gtype(Gio.File.$gtype);
        builder.add_mime_type('text/uri-list');
        builder.add_mime_type('text/plain;charset=utf-8');
        builder.add_mime_type('text/plain');
        const drop = new Gtk.DropTargetAsync({
            actions: Gdk.DragAction.COPY,
            formats: builder.to_formats(),
        });
        drop.connect('drag-enter', () => {
            this._body.add_css_class('picker-drop-active');
            return Gdk.DragAction.COPY;
        });
        drop.connect('drag-motion', () => Gdk.DragAction.COPY);
        drop.connect('drag-leave', () => {
            this._body.remove_css_class('picker-drop-active');
        });
        drop.connect('drop', (_target, gdkDrop) => {
            this._body.remove_css_class('picker-drop-active');
            this._readDrop(gdkDrop);
            return true;
        });
        this._body.add_controller(drop);
    }

    _readDrop(gdkDrop) {
        const formats = gdkDrop.get_formats();
        const done = paths => {
            const ok = !this._work.is_cancelled() && this._applyDrop(paths);
            gdkDrop.finish(ok ? Gdk.DragAction.COPY : 0);
        };
        if (formats.contain_gtype(Gdk.FileList.$gtype)) {
            gdkDrop.read_value_async(Gdk.FileList.$gtype, GLib.PRIORITY_DEFAULT, this._work,
                (source, res) => {
                    try {
                        const list = source.read_value_finish(res);
                        const files = list instanceof Gdk.FileList ? list.get_files() : [];
                        done(files.map(file => file.get_path()).filter(Boolean));
                    } catch {
                        gdkDrop.finish(0);
                    }
                });
            return;
        }
        if (formats.contain_gtype(Gio.File.$gtype)) {
            gdkDrop.read_value_async(Gio.File.$gtype, GLib.PRIORITY_DEFAULT, this._work,
                (source, res) => {
                    try {
                        const file = source.read_value_finish(res);
                        const path = file instanceof Gio.File ? file.get_path() : null;
                        done(path ? [path] : []);
                    } catch {
                        gdkDrop.finish(0);
                    }
                });
            return;
        }
        gdkDrop.read_async(['text/uri-list', 'text/plain;charset=utf-8', 'text/plain'],
            GLib.PRIORITY_DEFAULT, this._work, async (source, res) => {
                try {
                    const [stream] = source.read_finish(res);
                    const bytes = await stream.read_bytes_async(
                        65536, GLib.PRIORITY_DEFAULT, this._work);
                    stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
                    const text = new TextDecoder().decode(bytes.toArray());
                    done(parseDroppedPaths(text, this._history.current));
                } catch {
                    gdkDrop.finish(0);
                }
            });
    }

    _applyDrop(paths) {
        if (!paths.length) {
            this._toast('Only local files can be dropped');
            return false;
        }
        const target = dropTarget(paths, isDirectoryPath, pathExists);
        if (!target) {
            this._toast('Dropped file or folder does not exist');
            return false;
        }
        const selectFiles = !this._save && !this._folderMode && target.files.length
            ? (this._multiple ? target.files : [target.files[0]])
            : null;
        if (this._history.current === target.folder && this._source === 'folder') {
            this._pendingSelect = selectFiles ? new Set(selectFiles) : null;
            this._applyPendingSelect();
        } else {
            this._navigate(target.folder, selectFiles);
        }
        if (this._save && target.files.length) {
            this._name.text = GLib.filename_display_basename(target.files[0]);
            this._name.grab_focus();
            this._name.select_region(0, stemLength(this._name.text));
        }
        return true;
    }

    _applyPendingSelect() {
        if (!this._pendingSelect)
            return false;
        const wanted = this._pendingSelect;
        const positions = [];
        const total = this._sorted.get_n_items();
        for (let i = 0; i < total; i++) {
            const path = fileOf(this._sorted.get_item(i))?.get_path();
            if (path && wanted.has(path))
                positions.push(i);
        }
        this._pendingSelect = null;
        if (!positions.length)
            return false;
        this._wantsViewFocus = false;
        this._selection.unselect_all();
        for (const pos of positions)
            this._selection.select_item(pos, false);
        const first = positions[0];
        const flags = Gtk.ListScrollFlags.FOCUS;
        if (this._state.view === 'list')
            this._list.scroll_to(first, null, flags, null);
        else
            this._grid.scroll_to(first, flags, null);
        this._focusView();
        return true;
    }

    _inLocation(focus) {
        return !!focus && (focus === this._location || focus.is_ancestor(this._location));
    }

    /** Escape closes the innermost thing first. Popovers and dialogs eat their own. */
    _escape() {
        if (this._window.get_visible_dialog())
            return false;
        if (this._popover?.visible)
            this._popover.popdown();
        else if (this._pathStack.visible_child_name === 'entry')
            this._hideLocation();
        else if (this._searchBar.search_mode_enabled)
            this._searchBar.search_mode_enabled = false;
        else
            this._reply(CANCELLED);
        return true;
    }

    // ── navigation ───────────────────────────────────────────────────────

    _navigate(path, selectFiles = null) {
        this._history.push(path);
        this._go(path, selectFiles);
    }

    _go(path, selectFiles = null) {
        this._pendingSelect = selectFiles?.length ? new Set(selectFiles) : null;
        this._source = 'folder';
        this._searchWork?.cancel();
        if (this._sortBeforeRecent) {
            this._sortBy(...this._sortBeforeRecent);
            this._sortBeforeRecent = null;
        }
        if (this._searchBar.search_mode_enabled)
            this._searchBar.search_mode_enabled = false;
        this._query = '';
        this._selection.unselect_all();
        this._filtered.model = this._dirList;
        this._dirList.set_file(Gio.File.new_for_path(path));
        this._refilter();
        this._buildCrumbs(path);
        this._hideLocation();
        this._sidebar.select(path);
        this._back.enabled = this._history.canBack;
        this._forward.enabled = this._history.canForward;
        this._onName();
        this._onSelection();
        // Once the folder has loaded, the keyboard goes to the files.
        this._wantsViewFocus = !this._save;
        this._onItems();
    }

    _up() {
        const current = this._history.current;
        if (this._source !== 'folder')
            this._go(current);
        else if (current !== '/')
            this._navigate(GLib.path_get_dirname(current));
    }

    _showRecent() {
        this._source = 'recent';
        this._searchWork?.cancel();
        this._searchWork = new Gio.Cancellable();
        this._searchStore.remove_all();
        this._selection.unselect_all();
        this._filtered.model = this._searchStore;
        this._sortBeforeRecent ??= this._sortChoice();
        this._sortBy('modified', Gtk.SortType.DESCENDING);
        this._refilter();
        listRecent(this._searchStore, this._searchWork)
            .catch(error => logError(error, 'hsx2-picker: recent'));
        this._onItems();
    }

    _buildCrumbs(path) {
        let child = this._crumbs.get_first_child();
        while (child) {
            this._crumbs.remove(child);
            child = this._crumbs.get_first_child();
        }
        const home = GLib.get_home_dir();
        const inHome = path === home || path.startsWith(`${home}/`);
        const parts = [];
        for (let at = path; ; at = GLib.path_get_dirname(at)) {
            parts.unshift(at);
            if (at === '/' || (inHome && at === home))
                break;
        }
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (i > 0) {
                this._crumbs.append(new Gtk.Label({
                    label: '›', css_classes: ['picker-crumb-sep'],
                }));
            }
            const label = part === home ? 'Home'
                : part === '/' ? '/' : GLib.filename_display_basename(part);
            const current = part === path;
            const button = new Gtk.Button({label});
            button.add_css_class('picker-crumb');
            if (current)
                button.add_css_class('current');
            button.connect('clicked', () => {
                if (part !== path || this._source !== 'folder')
                    this._navigate(part);
            });
            this._crumbs.append(button);
        }
        // Keep the deepest folder in view once the new buttons are measured.
        if (this._crumbScrollIdleId)
            GLib.source_remove(this._crumbScrollIdleId);
        this._crumbScrollIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._crumbScrollIdleId = 0;
            if (!this._destroyed && this._crumbScroll) {
                const adjustment = this._crumbScroll.hadjustment;
                adjustment.value = adjustment.upper;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _folderText() {
        const path = this._history.current;
        return path === '/' ? '/' : `${path}/`;
    }

    _showLocation(text) {
        this._pathStack.visible_child_name = 'entry';
        this._location.text = text;
        this._location.grab_focus_without_selecting();
        this._location.set_position(-1);
    }

    _hideLocation() {
        if (this._pathStack.visible_child_name !== 'entry')
            return;
        this._pathStack.visible_child_name = 'crumbs';
        this._focusView();
    }

    async _complete() {
        const text = this._location.text;
        const [folderPart] = splitTyped(text);
        const folder = resolvePath(folderPart || './', this._history.current);
        if (!folder)
            return;
        const entries = [];
        try {
            await enumerate(Gio.File.new_for_path(folder), this._work, infos => {
                for (const info of infos)
                    entries.push({name: info.get_name(), isDir: isFolder(info)});
                return entries.length > 5000;
            }, 'standard::name,standard::type');
        } catch {
            return;
        }
        if (this._work.is_cancelled() || this._location.text !== text)
            return;
        const result = complete(text, entries);
        this._location.text = result.text;
        this._location.set_position(-1);
        this._status.label = result.matches.length > 1
            ? result.matches.slice(0, 8).join('   ') : '';
    }

    _goTyped() {
        const path = resolvePath(this._location.text, this._history.current);
        if (!path || !pathExists(path)) {
            this._toast('No such file or folder');
            return;
        }
        if (isDirectoryPath(path)) {
            this._navigate(path);
            return;
        }
        this._navigate(GLib.path_get_dirname(path));
        if (this._save) {
            this._name.text = GLib.filename_display_basename(path);
            this._name.grab_focus();
        } else if (!this._folderMode) {
            this._finish([Gio.File.new_for_path(path)]);
        }
    }

    // ── search ───────────────────────────────────────────────────────────

    _search(text) {
        const query = text.trim();
        this._query = query;
        if (this._source === 'recent') {
            this._refilter();
            return;
        }
        const deep = this._deep.active && query;
        this._searchWork?.cancel();
        this._source = deep ? 'search' : 'folder';
        this._selection.unselect_all();
        this._searchStore.remove_all();
        this._filtered.model = deep ? this._searchStore : this._dirList;
        this._refilter();
        if (deep) {
            this._searchWork = new Gio.Cancellable();
            searchTree(Gio.File.new_for_path(this._history.current), query, {
                hidden: this._state.showHidden, store: this._searchStore,
                cancellable: this._searchWork,
            }).catch(error => logError(error, 'hsx2-picker: search'));
        }
        this._onItems();
    }

    _acceptFirstMatch() {
        // search-changed is delayed: Enter may come first.
        if (this._searchEntry.text.trim() !== this._query)
            this._search(this._searchEntry.text);
        if (!this._query || !this._sorted.get_n_items())
            return;
        if (!this._selected().length)
            this._selection.select_item(0, true);
        this._activate(this._selected()[0]);
    }

    _refilter() {
        this._filter.changed(Gtk.FilterChange.DIFFERENT);
        this._onItems();
    }

    // ── state of the view ────────────────────────────────────────────────

    _onItems() {
        if (!this._viewStack)
            return;
        const empty = this._sorted.get_n_items() === 0;
        const error = this._source === 'folder' ? this._dirList.get_error() : null;
        if (error) {
            this._empty.icon_name = 'action-unavailable-symbolic';
            this._empty.title = 'Cannot open this folder';
            this._empty.description = error.message;
        } else if (empty) {
            this._empty.icon_name = this._query
                ? 'system-search-symbolic' : 'folder-open-symbolic';
            this._empty.title = this._dirList.is_loading() ? 'Loading…'
                : this._query ? 'No matches' : 'Empty';
            this._empty.description = null;
        }
        const waiting = this._window.get_focus() === this._viewStack;
        this._viewStack.visible_child_name = error || empty ? 'empty' : this._state.view;
        const loading = this._source === 'folder' && this._dirList.is_loading();
        if (waiting)
            this._wantsViewFocus = true;
        if (!loading && !empty && !error && this._window.get_mapped()) {
            if (this._pendingSelect && this._applyPendingSelect()) {
                // dropped file(s) highlighted and focused
            } else if (this._wantsViewFocus) {
                this._wantsViewFocus = false;
                // Not if the user started typing while the folder was loading.
                if (!(this._window.get_focus() instanceof Gtk.Editable))
                    this._toTop();
            }
        }
        this._updateStatus();
    }

    _onSelection() {
        const selected = this._selected();
        if (this._save && selected.length === 1 && !isFolder(selected[0]))
            this._name.text = selected[0].get_display_name();
        this._updateStatus();
    }

    _updateStatus() {
        if (!this._status)
            return;
        const selected = this._selected();
        if (this._folderMode) {
            const folders = selected.filter(isFolder);
            if (folders.length) {
                this._status.label = folders.length === 1
                    ? `Folder “${folders[0].get_display_name()}” selected`
                    : `${folders.length} folders selected`;
                return;
            }
            const current = this._history.current
                ? GLib.filename_display_basename(this._history.current) : '';
            if (selected.length) {
                this._status.label = `Selecting folder “${current}” · “${selected[0].get_display_name()}” is a file`;
                return;
            }
            const count = this._sorted.get_n_items();
            this._status.label = `Selecting folder “${current}” · ${count} item${count === 1 ? '' : 's'}`;
            return;
        }
        if (selected.length) {
            const size = selected.filter(i => !isFolder(i))
                .reduce((sum, i) => sum + i.get_size(), 0);
            const what = selected.length === 1
                ? `“${selected[0].get_display_name()}” selected`
                : `${selected.length} items selected`;
            this._status.label = size ? `${what} · ${GLib.format_size(size)}` : what;
        } else {
            const count = this._sorted.get_n_items();
            this._status.label = `${count} item${count === 1 ? '' : 's'}`;
        }
    }

    _onName() {
        if (!this._save || !this._nameNote)
            return;
        const name = this._name.text;
        const folder = this._history.current;
        const exists = folder && !nameError(name) &&
            pathExists(GLib.build_filenamev([folder, name]));
        this._nameNote.label = exists ? 'Will replace an existing file' : '';
        this._nameNote.visible = !!exists;
    }

    // ── accepting ────────────────────────────────────────────────────────

    _activate(info) {
        if (!info)
            return;
        const file = fileOf(info);
        if (isFolder(info))
            this._navigate(file.get_path());
        else if (this._save)
            this._confirmReplace([file], () => this._finish([file]));
        else if (!this._folderMode)
            this._finish(this._multiple ? this._selected().map(fileOf) : [file]);
    }

    _accept() {
        const selected = this._selected();
        if (this._folderMode) {
            const selectedFolders = selected.filter(isFolder);
            const folders = selectedFolders.length
                ? selectedFolders.map(fileOf)
                : [Gio.File.new_for_path(this._history.current)];
            if (this._kind !== 'SaveFiles') {
                this._finish(folders);
                return;
            }
            const targets = (this._option('files') ?? []).map(name => folders[0].get_child(
                GLib.path_get_basename(pathFromBytes(name))));
            this._confirmReplace(targets, () => this._finish(targets));
            return;
        }

        if (this._save) {
            this._acceptName();
            return;
        }

        const files = selected.filter(info => !isFolder(info)).map(fileOf);
        if (selected.length === 1 && !files.length)
            this._navigate(fileOf(selected[0]).get_path());
        else if (files.length)
            this._finish(files);
    }

    _acceptName() {
        const name = this._name.text;
        // A path typed into the name box goes there instead.
        if (name.startsWith('/') || name.startsWith('~/')) {
            const path = resolvePath(name, this._history.current);
            const folder = isDirectoryPath(path) ? path : GLib.path_get_dirname(path);
            if (!isDirectoryPath(folder)) {
                this._toast('No such folder');
                return;
            }
            this._navigate(folder);
            this._name.text = folder === path ? '' : GLib.path_get_basename(path);
            return;
        }
        const problem = nameError(name);
        if (problem) {
            this._toast(problem);
            return;
        }
        const path = GLib.build_filenamev([this._history.current, name]);
        if (isDirectoryPath(path)) {
            this._navigate(path);
            this._name.text = '';
            return;
        }
        const file = Gio.File.new_for_path(path);
        this._confirmReplace([file], () => this._finish([file]));
    }

    _confirmReplace(files, then) {
        const existing = files.filter(file => file.query_exists(null));
        if (!existing.length) {
            then();
            return;
        }
        const more = existing.length > 1 ? ` and ${existing.length - 1} more` : '';
        this._ask(`Replace “${existing[0].get_basename()}”${more}?`,
            'Its contents will be overwritten.', 'Replace', then);
    }

    _finish(files) {
        // The portal contract only carries file:// URIs.
        if (!files.length || files.some(file => !file.get_path())) {
            this._toast('Only local files can be chosen');
            return;
        }
        if (files.some(file => !this._save && this._kind !== 'SaveFiles' &&
            !file.query_exists(null)))
            return;
        const results = {
            uris: new GLib.Variant('as',
                files.map(file => GLib.filename_to_uri(file.get_path(), null))),
        };
        if (this._choices.length) {
            results.choices = new GLib.Variant('a(ss)',
                this._choices.map(([id, value]) => [id, value()]));
        }
        const filter = this._filterSpecs[this._filterIndex];
        if (filter && this._filterIndex !== this._syntheticAllIndex)
            results.current_filter = new GLib.Variant('(sa(us))', filter);
        if (this._kind === 'OpenFile')
            results.writable = new GLib.Variant('b', true);

        const first = files[0].get_path();
        this._accepted = this._folderMode && this._kind !== 'SaveFiles'
            ? first : GLib.path_get_dirname(first);
        if (!this._folderMode)
            this._addRecent(files);
        this._reply(DONE, results);
    }

    _addRecent(files) {
        const schema = Gio.SettingsSchemaSource.get_default()
            ?.lookup('org.gnome.desktop.privacy', true);
        if (schema) {
            const privacy = new Gio.Settings({settings_schema: schema});
            if (!privacy.get_boolean('remember-recent-files'))
                return;
        }
        for (const file of files)
            Gtk.RecentManager.get_default().add_item(file.get_uri());
    }

    // ── dialogs, menu and file operations ────────────────────────────────

    _ask(heading, body, verb, then, entry = null) {
        const dialog = new Adw.AlertDialog({heading, body: body ?? '', extra_child: entry});
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('ok', verb);
        dialog.close_response = 'cancel';
        if (entry) {
            dialog.default_response = 'ok';
            dialog.set_response_appearance('ok', Adw.ResponseAppearance.SUGGESTED);
        } else {
            dialog.default_response = 'cancel';
            dialog.set_response_appearance('ok', Adw.ResponseAppearance.DESTRUCTIVE);
        }
        dialog.connect('response', (_dialog, response) => {
            if (response === 'ok' && !this._work.is_cancelled())
                then();
        });
        dialog.present(this._window);
        entry?.grab_focus();
    }

    _askName(heading, initial, verb, then) {
        const entry = new Gtk.Entry({text: initial, activates_default: true});
        this._ask(heading, null, verb, () => {
            const problem = nameError(entry.text);
            if (problem) {
                this._toast(problem);
                return;
            }
            try {
                then(entry.text);
            } catch (error) {
                this._toast(error.message);
            }
        }, entry);
        entry.select_region(0, stemLength(initial));
    }

    _newFolder() {
        const parent = Gio.File.new_for_path(this._history.current);
        const name = uniqueName('New Folder', n => parent.get_child(n).query_exists(null));
        this._askName('New Folder', name, 'Create', chosen => {
            const folder = parent.get_child(chosen);
            folder.make_directory(null);
            this._navigate(folder.get_path());
        });
    }

    _rename() {
        const [info, ...others] = this._selected();
        if (!info || others.length)
            return;
        const file = fileOf(info);
        this._askName('Rename', info.get_display_name(), 'Rename', name => {
            file.set_display_name(name, null);
            if (this._source !== 'folder')
                this._go(this._history.current);
        });
    }

    _trash() {
        const files = this._selected().map(fileOf);
        for (const file of files) {
            file.trash_async(GLib.PRIORITY_DEFAULT, this._work, (source, result) => {
                try {
                    source.trash_finish(result);
                    this._forget(source);
                    this._toast(`Moved “${source.get_basename()}” to the trash`);
                } catch (error) {
                    if (!this._work.is_cancelled())
                        this._toast(error.message);
                }
            });
        }
    }

    /** Search and recent results are not monitored like a folder is. */
    _forget(file) {
        const index = items(this._searchStore).findIndex(info => fileOf(info).equal(file));
        if (index >= 0)
            this._searchStore.remove(index);
    }

    _copyPath() {
        const paths = this._selected().map(info => fileOf(info).get_path());
        const text = paths.length ? paths.join('\n') : this._history.current;
        this._window.get_clipboard().set(text);
        this._toast('Path copied');
    }

    _copyName() {
        const names = this._selected().map(info => info.get_display_name());
        const text = names.length
            ? names.join('\n')
            : GLib.filename_display_basename(this._history.current);
        this._window.get_clipboard().set(text);
        this._toast(names.length > 1 ? 'Names copied' : 'Name copied');
    }

    _useSelectedName() {
        const [info] = this._selected();
        if (!this._save || !info || isFolder(info))
            return;
        this._name.text = info.get_display_name();
        this._name.grab_focus();
        this._name.select_region(0, stemLength(this._name.text));
    }

    _openExternal() {
        const [info] = this._selected();
        if (!info || isFolder(info))
            return;
        const uri = fileOf(info).get_uri();
        Gio.AppInfo.launch_default_for_uri_async(uri, null, this._work, (_source, result) => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(result);
            } catch (error) {
                if (!this._work.is_cancelled())
                    this._toast(error.message);
            }
        });
    }

    _duplicate() {
        const [info, ...others] = this._selected();
        if (!info || others.length || isFolder(info))
            return;
        const src = fileOf(info);
        const parent = src.get_parent();
        if (!parent)
            return;
        const targetName = duplicateName(info.get_display_name(),
            name => parent.get_child(name).query_exists(null));
        const dest = parent.get_child(targetName);
        src.copy_async(dest, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, this._work, null,
            (source, result) => {
                try {
                    source.copy_finish(result);
                    this._toast(`Duplicated as “${targetName}”`);
                } catch (error) {
                    if (!this._work.is_cancelled())
                        this._toast(error.message);
                }
            });
    }

    _refreshFolder() {
        const current = this._history.current;
        if (!current)
            return;
        this._folderCounts.configure({
            showHidden: !this._state.showHidden,
            rule: this._nautilus.countRule,
        });
        this._folderCounts.configure({
            showHidden: this._state.showHidden,
            rule: this._nautilus.countRule,
        });
        if (this._source === 'recent') {
            this._showRecent();
            return;
        }
        this._dirList.set_file(null);
        this._dirList.set_file(Gio.File.new_for_path(current));
    }

    _pastePath() {
        this._window.get_clipboard().read_text_async(this._work, (clipboard, result) => {
            try {
                const text = clipboard.read_text_finish(result);
                if (!text || this._work.is_cancelled())
                    return;
                const paths = parseDroppedPaths(text, this._history.current);
                if (paths.length)
                    this._applyDrop(paths);
                else
                    this._toast('Clipboard does not contain a local path');
            } catch {
                // clipboard empty or non-text
            }
        });
    }

    _showInFiles() {
        const [info] = this._selected();
        const uri = info
            ? fileOf(info).get_uri()
            : GLib.filename_to_uri(this._history.current, null);
        const fallbackFolderUri = GLib.filename_to_uri(this._history.current, null);
        Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
            'org.freedesktop.FileManager1', info ? 'ShowItems' : 'ShowFolders',
            new GLib.Variant('(ass)', [[uri], '']), null, Gio.DBusCallFlags.NONE, -1, null,
            (bus, result) => {
                try {
                    bus.call_finish(result);
                } catch (error) {
                    try {
                        Gio.AppInfo.launch_default_for_uri(fallbackFolderUri, null);
                    } catch {
                        logError(error, 'hsx2-picker: show in files');
                    }
                }
            });
    }

    _openTerminal() {
        const [info] = this._selected();
        const selectedDir = info
            ? (isFolder(info) ? fileOf(info).get_path() : fileOf(info).get_parent()?.get_path())
            : null;
        const dir = selectedDir && isDirectoryPath(selectedDir)
            ? selectedDir : this._history.current;
        if (!dir || !isDirectoryPath(dir)) {
            this._toast('Cannot open a terminal here');
            return;
        }
        const candidates = [];
        const schema = Gio.SettingsSchemaSource.get_default()
            ?.lookup('org.gnome.desktop.default-applications.terminal', true);
        if (schema) {
            const configured = new Gio.Settings({settings_schema: schema}).get_string('exec')?.trim();
            if (configured) {
                try {
                    const [ok, argv] = GLib.shell_parse_argv(configured);
                    if (ok && argv?.length)
                        candidates.push(argv[0]);
                } catch {
                    candidates.push(configured);
                }
            }
        }
        candidates.push(
            'xdg-terminal-exec', 'ptyxis', 'kgx', 'gnome-terminal', 'ghostty',
            'kitty', 'alacritty', 'wezterm', 'foot', 'blackbox-terminal', 'blackbox',
            'tilix', 'terminator', 'konsole', 'xfce4-terminal', 'mate-terminal',
            'x-terminal-emulator', 'xterm',
        );
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
        launcher.set_cwd(dir);
        // Strip the portal-disabling env vars used by this backend process so
        // the terminal starts with normal desktop portal behavior.
        if (GLib.getenv('ADW_DISABLE_PORTAL') === '1')
            launcher.unsetenv('ADW_DISABLE_PORTAL');
        if (GLib.getenv('GDK_DEBUG') === 'no-portals')
            launcher.unsetenv('GDK_DEBUG');
        if (GLib.getenv('GTK_USE_PORTAL') === '0')
            launcher.unsetenv('GTK_USE_PORTAL');

        const tried = new Set();
        for (const name of candidates) {
            const exec = name ? GLib.find_program_in_path(name) : null;
            if (!exec || tried.has(exec))
                continue;
            tried.add(exec);
            try {
                launcher.spawnv(terminalArgv(exec, dir));
                return;
            } catch (error) {
                logError(error, `hsx2-picker: open terminal (${exec})`);
            }
        }
        this._toast('No terminal emulator found');
    }

    _fileMenu() {
        const selected = this._selected();
        const [info] = selected;
        const folder = info && isFolder(info);
        const menu = new Gio.Menu();

        const primary = new Gio.Menu();
        if (folder) {
            primary.append('Open Folder', 'picker.open-item');
            if (this._folderMode)
                primary.append('Select This Folder', 'picker.accept');
        } else {
            if (this._save) {
                primary.append('Use This Name', 'picker.use-name');
            } else if (!this._folderMode) {
                primary.append(
                    selected.length > 1 ? `Select ${selected.length} Files` : 'Select File',
                    'picker.accept',
                );
            }
            primary.append('Open Externally', 'picker.open-external');
        }
        menu.append_section(null, primary);

        const inspect = new Gio.Menu();
        inspect.append('Copy Path', 'picker.copy-path');
        inspect.append(selected.length > 1 ? 'Copy Names' : 'Copy File Name', 'picker.copy-name');
        inspect.append('Show in Files', 'picker.show-in-files');
        inspect.append('Open in Terminal', 'picker.open-terminal');
        menu.append_section(null, inspect);

        const edit = new Gio.Menu();
        if (selected.length === 1)
            edit.append('Rename…', 'picker.rename');
        if (selected.length === 1 && !folder)
            edit.append('Duplicate', 'picker.duplicate');
        edit.append('Move to Trash', 'picker.trash');
        menu.append_section(null, edit);
        return menu;
    }

    _folderMenu() {
        const menu = new Gio.Menu();

        const main = new Gio.Menu();
        if (this._folderMode)
            main.append('Select Current Folder', 'picker.accept');
        main.append('New Folder…', 'picker.new-folder');
        main.append('Refresh', 'picker.refresh');
        main.append('Paste Path & Go', 'picker.paste-path');
        menu.append_section(null, main);

        const tools = new Gio.Menu();
        tools.append('Copy Folder Path', 'picker.copy-path');
        tools.append('Show in Files', 'picker.show-in-files');
        tools.append('Open in Terminal', 'picker.open-terminal');
        menu.append_section(null, tools);

        const view = new Gio.Menu();
        if (this._multiple)
            view.append('Select All', 'picker.select-all');
        view.append('Show Hidden Files', 'picker.hidden');
        menu.append_section(null, view);
        return menu;
    }

    _popup(widget, x, y, menu) {
        if (!this._popover) {
            this._popover = new Gtk.PopoverMenu({has_arrow: false, halign: Gtk.Align.START});
            this._popover.set_parent(this._viewStack);
            this._cleanups.push(() => this._popover.unparent());
        }
        const [ok, point] = widget.compute_point(this._viewStack, new Graphene.Point({x, y}));
        if (!ok)
            return;
        this._popover.menu_model = menu;
        this._popover.pointing_to = new Gdk.Rectangle({x: point.x, y: point.y, width: 1, height: 1});
        this._popover.popup();
        // A menu with sections is measured a few pixels short the first time:
        // measure again once it is up, or its last item is clipped.
        const popover = this._popover;
        if (this._popupResizeIdleId)
            GLib.source_remove(this._popupResizeIdleId);
        this._popupResizeIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._popupResizeIdleId = 0;
            if (!this._destroyed && popover.visible) {
                popover.queue_resize();
                popover.present();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _toast(message) {
        this._toasts.add_toast(new Adw.Toast({title: GLib.markup_escape_text(message, -1),
            timeout: 3}));
    }
}

/**
 * Show the picker for one request; `reply(code, results)` ends it, and the
 * caller then calls destroy().
 */
export function openPicker(request, reply) {
    return new Picker(request, reply);
}
