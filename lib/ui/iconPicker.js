// Shared icon chooser for every preferences page and editor in the suite.
//
// IconPicker is a MenuButton whose popover lists every icon the current icon
// theme knows (theme + hicolor + extra search paths), the icons of installed
// apps, and a "Load Icon from File" button. Searching ranks exact names
// first, then prefix matches, so Enter on "firefox" picks "firefox".
//
// createIconRow() wraps it in an Adw.EntryRow with a live preview, so a value
// can be typed, picked or loaded from a file, and is checked as it changes.
//
// Values are what the shell side expects everywhere: a theme icon name, or an
// absolute path (a leading "~/" or "$HOME/" is accepted and expanded).
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

const CSS = `
.alienware-icon-picker > contents { padding: 0; }
.alienware-icon-grid { padding: 8px 12px; background: transparent; }
.alienware-icon-grid > child { min-width: 44px; min-height: 44px; border-radius: 8px; }
.alienware-icon-picker-footer { padding: 4px 12px 8px 12px; }
.alienware-icon-preview-missing { color: @error_color; }
`;
const COLUMNS = 7;
const IMAGE_SUFFIXES = /\.(png|svg|svgz|xpm|jpe?g|gif|webp|bmp|ico)$/i;

/** Filter modes, in the order of the popover's toggle buttons. */
export const MODES = [
    ['color', 'Color', 'Full-colour icons (launchers, apps, places)'],
    ['symbolic', 'Symbolic', 'Monochrome -symbolic icons (panel, menus)'],
    ['all', 'All', 'Every icon in the theme'],
    ['apps', 'Apps', 'Icons of installed applications'],
];

let cssDisplay = null;

function installCss(display) {
    if (cssDisplay === display)
        return;
    const css = new Gtk.CssProvider();
    if (css.load_from_string)
        css.load_from_string(CSS);
    else
        css.load_from_data(CSS, -1);
    Gtk.StyleContext.add_provider_for_display(display, css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    cssDisplay = display;
}

// ── Icon catalogue, shared by every picker of a display ──
//
// A command menu or the tray page can hold dozens of pickers; listing and
// sorting ~20k theme icons once per display, not once per picker, keeps them
// cheap. A theme switch or a newly installed app invalidates the cache.

const catalogues = new Map(); // display -> Catalogue

class Catalogue {
    constructor(display) {
        this.theme = Gtk.IconTheme.get_for_display(display);
        this.shellTheme = this._makeShellTheme();
        this._sets = null;
        this.theme.connect('changed', () => {
            this.shellTheme = this._makeShellTheme();
            this._sets = null;
        });
        this._appMonitor = Gio.AppInfoMonitor.get();
        this._appMonitor.connect('changed', () => {
            if (this._sets)
                this._sets.apps = null;
        });
    }

    // The icons the shell can render: the same theme and folders, without
    // the GResource icons GTK and libadwaita add to this process (adw-*,
    // gesture-*), which St never sees. Picking one of those left the app's
    // own icon in place and a "not found" warning in the journal.
    _makeShellTheme() {
        const t = new Gtk.IconTheme({theme_name: this.theme.theme_name});
        t.set_search_path(this.theme.get_search_path());
        t.set_resource_path([]);
        return t;
    }

    _ensure() {
        if (this._sets)
            return;
        const all = [...new Set(this.shellTheme.get_icon_names())].sort();
        const color = [], symbolic = [];
        for (const n of all)
            (n.endsWith('-symbolic') ? symbolic : color).push(n);
        this._sets = {all, color, symbolic, apps: null};
        this._lower = {};
        this._lists = {};
    }

    // [{value, label}] for installed apps: the first themed name, or the
    // file path for apps that ship their icon as a file.
    _appEntries() {
        const seen = new Map();
        for (const app of Gio.AppInfo.get_all()) {
            if (!app.should_show())
                continue;
            const gicon = app.get_icon();
            let value = null;
            if (gicon instanceof Gio.ThemedIcon)
                value = gicon.get_names().find(n => this.shellTheme.has_icon(n)) ?? gicon.get_names()[0] ?? null;
            else if (gicon instanceof Gio.FileIcon)
                value = gicon.get_file()?.get_path() ?? null;
            if (value && !seen.has(value))
                seen.set(value, app.get_display_name());
        }
        return [...seen].sort((a, b) => a[1].localeCompare(b[1]));
    }

    /** @returns {string[]} icon values of a mode */
    names(mode) {
        this._ensure();
        if (mode === 'apps') {
            if (!this._sets.apps) {
                const entries = this._appEntries();
                this._sets.apps = entries.map(e => e[0]);
                this.appLabels = new Map(entries);
                delete this._lower.apps;
                delete this._lists.apps;
            }
            return this._sets.apps;
        }
        return this._sets[mode] ?? this._sets.all;
    }

    /** Lower-cased search keys, parallel to names(mode). */
    keys(mode) {
        const names = this.names(mode);
        if (!this._lower[mode]) {
            this._lower[mode] = mode === 'apps'
                ? names.map(n => `${n} ${this.appLabels.get(n) ?? ''}`.toLowerCase())
                : names.map(n => n.toLowerCase());
        }
        return this._lower[mode];
    }

    list(mode) {
        const names = this.names(mode);
        if (!this._lists[mode])
            this._lists[mode] = Gtk.StringList.new(names);
        return this._lists[mode];
    }

    label(value) {
        return this.appLabels?.get(value) ?? null;
    }
}

function catalogueFor(display) {
    let c = catalogues.get(display);
    if (!c) {
        c = new Catalogue(display);
        catalogues.set(display, c);
    }
    return c;
}

// ── Value helpers ──

/** Expand "~/" and "$HOME/" the way the shell side does. */
export function expandIconPath(value) {
    const v = String(value ?? '').trim();
    if (v.startsWith('~/') || v.startsWith('$HOME/'))
        return GLib.build_filenamev([GLib.get_home_dir(), v.substring(v.indexOf('/') + 1)]);
    return v;
}

/** True when the value names a file rather than a theme icon. */
export function isIconPath(value) {
    const v = String(value ?? '').trim();
    return v.includes('/');
}

/**
 * Show `value` (icon name or path) in a Gtk.Image.
 *
 * @param {Gtk.Image} image
 * @param {string} value
 * @param {string} [fallback] - icon shown when value is empty
 * @returns {boolean} false when the value does not resolve to an icon
 */
export function setIconPreview(image, value, fallback = 'image-x-generic-symbolic') {
    const v = String(value ?? '').trim();
    image.remove_css_class('alienware-icon-preview-missing');
    image.remove_css_class('dim-label');
    if (!v) {
        image.icon_name = fallback;
        image.add_css_class('dim-label');
        image.tooltip_text = null;
        return true;
    }
    let ok;
    if (isIconPath(v)) {
        const path = expandIconPath(v);
        ok = GLib.path_is_absolute(path) && GLib.file_test(path, GLib.FileTest.IS_REGULAR);
        if (ok)
            image.gicon = new Gio.FileIcon({file: Gio.File.new_for_path(path)});
        image.tooltip_text = ok ? path : `File not found: ${path}`;
    } else {
        // Checked against what the shell can render, not this process's
        // theme, which also holds GTK/libadwaita resource icons.
        const theme = catalogueFor(image.get_display()).shellTheme;
        // The tray accepts "name.png"; the theme lookup wants the bare name.
        const name = v.replace(IMAGE_SUFFIXES, '');
        ok = theme.has_icon(name);
        if (ok)
            image.icon_name = name;
        image.tooltip_text = ok ? name : `"${v}" is not in the current icon theme`;
    }
    if (!ok) {
        image.icon_name = 'image-missing-symbolic';
        image.add_css_class('alienware-icon-preview-missing');
    }
    return ok;
}

/**
 * Ask for an image file.
 *
 * @param {Gtk.Widget} widget - any widget of the parent window
 * @param {string} current - current value, to start in its folder
 * @param {(path: string) => void} onPicked
 */
export function chooseIconFile(widget, current, onPicked) {
    const filter = new Gtk.FileFilter({name: 'Images'});
    filter.add_pixbuf_formats();
    filter.add_mime_type('image/svg+xml');
    filter.add_suffix('svg');
    filter.add_suffix('png');
    const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
    filters.append(filter);
    const dialog = new Gtk.FileDialog({title: 'Choose Icon', modal: true, filters, default_filter: filter});
    const path = isIconPath(current) ? expandIconPath(current) : '';
    try {
        if (path && GLib.file_test(path, GLib.FileTest.IS_REGULAR))
            dialog.initial_file = Gio.File.new_for_path(path);
        else
            dialog.initial_folder = Gio.File.new_for_path(GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) ?? GLib.get_home_dir());
    } catch {}
    const root = widget?.get_root?.();
    dialog.open(root instanceof Gtk.Window ? root : null, null, (d, res) => {
        let file = null;
        try {
            file = d.open_finish(res);
        } catch {
            return; // dismissed
        }
        const p = file?.get_path();
        if (p)
            onPicked(p);
    });
}

// ── Picker ──

export class IconPicker {
    /**
     * @param {object} p
     * @param {(value: string) => void} p.onPick - an icon name or file path was chosen
     * @param {() => void} [p.onLoadFile] - replaces the built-in file chooser
     * @param {() => string} [p.getCurrent] - current value, to start the file chooser there
     * @param {'color'|'symbolic'|'all'|'apps'} [p.mode] - filter shown when the popover opens
     * @param {string} [p.tooltip]
     */
    constructor({onPick, onLoadFile = null, getCurrent = null, mode = 'color', tooltip = 'Choose Icon'}) {
        this._onPick = onPick;
        this._onLoadFile = onLoadFile;
        this._getCurrent = getCurrent;
        this._defaultMode = MODES.some(m => m[0] === mode) ? mode : 'color';
        this._mode = this._defaultMode;
        this._catalogue = null;

        this._popover = new Gtk.Popover({css_classes: ['alienware-icon-picker']});
        const button = new Gtk.MenuButton({
            icon_name: 'image-x-generic-symbolic',
            tooltip_text: tooltip,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            popover: this._popover,
        });
        // The popover's handlers reach this object: a strong reference back
        // to the button would keep it, the popover and its row for good.
        this._button = new WeakRef(button);
        // GJS may drop the wrapper of a widget that carries nothing of its
        // own while the widget lives on; this keeps it, and the WeakRef valid.
        button.iconPicker = this;
        // Built while open: most rows never open their picker.
        this._popover.connect('show', () => this._onShow());
        this._popover.connect('closed', () => this._releaseLater());
    }

    get button() {
        return this._button.deref() ?? null;
    }

    // Not from inside 'closed': a handler of a widget in the popover may
    // still be running.
    _releaseLater() {
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._popover.visible) {
                this._popover.child = null;
                this._catalogue = this._grid = this._search = this._model = null;
                this._results = this._stack = this._empty = this._count = null;
                this._modeButtons = null;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _build() {
        installCss(this.button.get_display());
        this._catalogue = catalogueFor(this.button.get_display());

        this._results = new Gtk.StringList();
        this._model = new Gtk.NoSelection();

        const factory = new Gtk.SignalListItemFactory();
        factory.connect('setup', (_f, item) => {
            item.child = new Gtk.Image({pixel_size: 32});
        });
        factory.connect('bind', (_f, item) => {
            const value = item.item.string;
            const image = item.child;
            if (isIconPath(value))
                image.gicon = new Gio.FileIcon({file: Gio.File.new_for_path(value)});
            else
                image.icon_name = value;
            const label = this._catalogue.label(value);
            image.tooltip_text = label ? `${label}\n${value}` : value;
        });
        this._grid = new Gtk.GridView({
            model: this._model,
            factory,
            single_click_activate: true,
            min_columns: COLUMNS,
            max_columns: COLUMNS,
            css_classes: ['alienware-icon-grid'],
        });
        this._grid.connect('activate', (_g, pos) => this._pick(pos));

        this._search = new Gtk.SearchEntry({placeholder_text: 'Search icons or apps', hexpand: true});
        this._search.connect('search-changed', () => this._applySearch());
        this._search.connect('activate', () => {
            // Nothing matches: take the text as typed (an icon the theme
            // will only have later, or a path).
            const typed = this._search.text.trim();
            if (!this._model.get_n_items() && typed) {
                this._popover.popdown();
                this._onPick(typed);
            } else {
                this._pick(0);
            }
        });
        this._search.connect('stop-search', () => this._popover.popdown());
        const fromFile = new Gtk.Button({icon_name: 'folder-open-symbolic', tooltip_text: 'Load Icon from File'});
        fromFile.connect('clicked', () => {
            this._popover.popdown();
            if (this._onLoadFile)
                this._onLoadFile();
            else
                chooseIconFile(this.button, this._getCurrent?.() ?? '', p => this._onPick(p));
        });
        const bar = new Gtk.Box({css_classes: ['toolbar'], spacing: 6});
        bar.append(this._search);
        bar.append(fromFile);

        // Filter toggles, linked like a segmented control.
        const modes = new Gtk.Box({css_classes: ['linked'], halign: Gtk.Align.CENTER, margin_bottom: 4});
        this._modeButtons = new Map();
        let first = null;
        for (const [id, label, tip] of MODES) {
            const b = new Gtk.ToggleButton({label, tooltip_text: tip, group: first});
            first ??= b;
            b.connect('toggled', () => {
                if (b.active && this._mode !== id) {
                    this._mode = id;
                    this._applySearch();
                }
            });
            modes.append(b);
            this._modeButtons.set(id, b);
        }

        this._stack = new Gtk.Stack();
        this._stack.add_named(new Gtk.ScrolledWindow({
            child: this._grid,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            propagate_natural_width: true,
            min_content_height: 380,
            max_content_height: 380,
            css_classes: ['undershoot-top'],
        }), 'grid');
        this._empty = new Adw.StatusPage({
            icon_name: 'edit-find-symbolic',
            title: 'No Icons Found',
            css_classes: ['compact'],
        });
        this._stack.add_named(this._empty, 'empty');

        this._count = new Gtk.Label({
            css_classes: ['dim-label', 'caption', 'alienware-icon-picker-footer'],
            xalign: 0,
            ellipsize: 3, // END
        });

        const top = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        top.append(bar);
        top.append(modes);
        const view = new Adw.ToolbarView({content: this._stack});
        view.add_top_bar(top);
        view.add_bottom_bar(this._count);
        this._popover.child = view;
    }

    _onShow() {
        if (!this._catalogue)
            this._build();
        this._mode = this._defaultMode;
        this._modeButtons.get(this._mode).active = true;
        this._search.text = '';
        this._applySearch();
        this._search.grab_focus();
    }

    // Every word must appear in the name (or app name); an exact name comes
    // first, then names starting with the first word.
    _applySearch() {
        // the search entry reports late, possibly after the popover closed
        if (!this._catalogue)
            return;
        const q = this._search.text.trim().toLowerCase();
        const words = q.split(/\s+/).filter(Boolean);
        // Asking for "-symbolic" from the Color view means the user wants them.
        const mode = this._mode === 'color' && q.includes('symbolic') ? 'all' : this._mode;
        const c = this._catalogue;
        if (!words.length) {
            this._model.model = c.list(mode);
        } else {
            const names = c.names(mode), keys = c.keys(mode);
            const ranked = [[], [], []];
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                if (!words.every(w => k.includes(w)))
                    continue;
                const n = names[i].toLowerCase();
                ranked[n === q ? 0 : n.startsWith(words[0]) ? 1 : 2].push(names[i]);
            }
            this._results.splice(0, this._results.get_n_items(), ranked.flat());
            this._model.model = this._results;
        }
        const n = this._model.get_n_items();
        const total = c.names(mode).length;
        this._count.label = words.length ? `${n} of ${total} icons` : `${total} icons`;
        this._empty.description = q
            ? GLib.markup_escape_text(`Press Enter to use "${this._search.text.trim()}" as typed, or load a file.`, -1)
            : null;
        this._stack.visible_child_name = n ? 'grid' : 'empty';
        if (n)
            this._grid.scroll_to(0, Gtk.ListScrollFlags.NONE, null);
    }

    _pick(pos) {
        const value = this._model?.get_item(pos)?.string;
        if (!value)
            return;
        this._popover.popdown();
        this._onPick(value);
    }
}

// Made outside createIconRow: the closures of one scope share everything any of
// them names, so one held by a child widget would hold the row itself.
const readText = ref => () => ref.deref()?.text ?? '';
const writeText = ref => value => {
    const row = ref.deref();
    if (row)
        row.text = value;
};
const clearText = ref => () => writeText(ref)('');

/**
 * An entry row for an icon value: preview in front, picker and clear button
 * behind. `onChanged` gets the trimmed value on every edit.
 *
 * @param {object} p
 * @param {string} p.title
 * @param {string} [p.text]
 * @param {(value: string) => void} [p.onChanged]
 * @param {'color'|'symbolic'|'all'|'apps'} [p.mode]
 * @param {string} [p.fallback] - preview icon while empty
 * @param {boolean} [p.clearable]
 * @param {number} [p.previewSize]
 * @returns {Adw.EntryRow} with `.preview` (Gtk.Image) and `.picker` (IconPicker)
 */
export function createIconRow({title, text = '', onChanged = null, mode = 'all',
    fallback = 'image-x-generic-symbolic', clearable = true, previewSize = 24}) {
    const row = new Adw.EntryRow({title, text: text ?? '', use_markup: false});
    const preview = new Gtk.Image({pixel_size: previewSize, valign: Gtk.Align.CENTER});
    row.add_prefix(preview);
    const weak = new WeakRef(row);

    let clear = null;
    if (clearable) {
        clear = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: 'Clear',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        clear.connect('clicked', clearText(weak));
        row.add_suffix(clear);
    }
    const picker = new IconPicker({
        mode,
        getCurrent: readText(weak),
        onPick: writeText(weak),
    });
    row.add_suffix(picker.button);

    const update = () => {
        setIconPreview(preview, row.text, fallback);
        if (clear)
            clear.visible = row.text.length > 0;
    };
    row.connect('changed', () => {
        update();
        onChanged?.(row.text.trim());
    });
    // The display (and so the icon theme) is known only once the row is shown.
    row.connect('realize', update);
    update();

    row.preview = preview;
    row.picker = picker;
    return row;
}
