// .desktop editor window: a form for the common keys plus the raw file in a
// source view. Used by the Apps Modify prefs page and by editDesktop.js (the
// process the shell's "Edit Desktop" menu item starts).
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import * as D from './desktopFiles.js';
import {IconPicker, setIconPreview} from '../../../lib/ui/iconPicker.js';
import {attachCommandTools} from '../../../lib/ui/appPicker.js';
import {attachPathTools, chooseFile} from '../../../lib/ui/pathPicker.js';

// GtkSourceView gives highlighting, line numbers and search; without it the
// Source tab is a plain monospace text view.
let GtkSource = null;
try {
    GtkSource = (await import('gi://GtkSource?version=5')).default;
    GtkSource.init();
} catch {
    GtkSource = null;
}

const G = D.GROUP;
const VALIDATE_DELAY_MS = 700;

// [key, title, kind, localized, required]
const TEXT_FIELDS = [
    ['Name', 'Name', 'entry', true, true],
    ['GenericName', 'Generic Name', 'entry', true, false],
    ['Comment', 'Comment', 'entry', true, false],
    ['Exec', 'Command (Exec)', 'exec', false, true],
    ['Path', 'Working Directory', 'folder', false, false],
    ['Icon', 'Icon', 'icon', false, false],
    ['Categories', 'Categories', 'entry', false, false],
    ['Keywords', 'Keywords', 'entry', true, false],
    ['StartupWMClass', 'Window Class (StartupWMClass)', 'entry', false, false],
];
const BOOL_FIELDS = [
    ['Terminal', 'Run in Terminal', 'Start the command inside a terminal window.'],
    ['NoDisplay', 'Hide from App Grid', 'Keep the launcher for file associations but do not show it.'],
    ['PrefersNonDefaultGPU', 'Prefer Discrete GPU', 'Launch on the non-default (usually discrete) graphics card.'],
];

/**
 * @param {object} p
 * @param {string} [p.path] - existing .desktop file; omitted for a new one
 * @param {string} [p.template] - prefilled text for a new launcher
 * @param {Gtk.Application} [p.application]
 * @param {Gtk.Window} [p.transientFor]
 * @param {(path: string) => void} [p.onSaved]
 * @returns {DesktopEditor}
 */
export function openEditor(p = {}) {
    const editor = new DesktopEditor(p);
    editor.window.present();
    return editor;
}

class DesktopEditor {
    constructor({path = null, template = null, application = null, transientFor = null, onSaved = null}) {
        if (path) {
            const current = D.resolvePath(path);
            if (!current)
                throw new Error(`${path} no longer exists, and no other launcher has the ID ${D.desktopIdFor(path)}`);
            path = current;
        }
        this._onSaved = onSaved;
        this._isNew = !path;
        this._srcPath = path;
        this._target = path ? D.targetFor(path) : null;
        this._id = path ? D.desktopIdFor(path) : null;
        this._rows = new Map();
        this._orig = new Map();
        this._loading = false;
        this._dirty = false;
        this._formChanged = false;
        this._sourceChanged = false;
        this._saving = false;
        this._validateId = 0;
        this._validateCancel = null;
        this._problems = [];
        this._switching = false;
        this._actionRows = [];
        this._closePrompt = false;
        this._destroyed = false;
        this._pendingAsks = new Set();
        // Live validation is superseded by every edit; save validation is not.
        this._saveCancel = new Gio.Cancellable();
        // What was on disk at the target when the editor opened, to notice
        // a save made elsewhere (prefs Hide, another editor) in between.
        this._targetTag = this._target ? D.fileTag(this._target) : null;

        // Throws only when the file cannot be read; a file that does not
        // parse still opens, in the Source tab, so it can be fixed.
        const text = path ? D.readText(path) : template ?? D.toText(D.newTemplate());
        let loadError = null;
        try {
            this._kf = D.parseText(text);
        } catch (e) {
            this._kf = null;
            loadError = e.message;
        }

        this.window = new Adw.Window({
            default_width: 720,
            default_height: 780,
            modal: !!transientFor,
            transient_for: transientFor,
            destroy_with_parent: !!transientFor,
            application,
        });
        this.window.set_size_request(360, 420);

        this._toasts = new Adw.ToastOverlay();
        const view = new Adw.ToolbarView({top_bar_style: Adw.ToolbarStyle.RAISED});
        this._toasts.set_child(view);
        this.window.set_content(this._toasts);

        this._stack = new Adw.ViewStack();
        const header = new Adw.HeaderBar({
            title_widget: new Adw.ViewSwitcher({stack: this._stack, policy: Adw.ViewSwitcherPolicy.WIDE}),
        });
        const cancel = new Gtk.Button({label: 'Cancel'});
        cancel.connect('clicked', () => this.window.close());
        header.pack_start(cancel);
        this._saveBtn = new Gtk.Button({label: 'Save', css_classes: ['suggested-action'], tooltip_text: 'Save (Ctrl+S)'});
        this._saveBtn.connect('clicked', () => this._save());
        header.pack_end(this._saveBtn);
        const editorApp = D.defaultTextEditor();
        if (editorApp) {
            const ext = new Gtk.Button({
                icon_name: 'text-editor-symbolic',
                tooltip_text: `Open in ${editorApp.get_display_name()}`,
            });
            ext.connect('clicked', () => this._openExternal(editorApp));
            header.pack_end(ext);
        }
        view.add_top_bar(header);

        this._banner = new Adw.Banner({button_label: 'Details'});
        this._banner.connect('button-clicked', () => this._showProblems());
        view.add_top_bar(this._banner);
        view.set_content(this._stack);

        this._stack.add_titled_with_icon(this._buildForm(), 'form', 'Fields', 'document-edit-symbolic');
        this._stack.add_titled_with_icon(this._buildSource(), 'source', 'Source', 'text-x-generic-symbolic');

        this._withoutTracking(() => {
            this._setSource(text);
            if (this._kf)
                this._loadForm();
            else
                this._stack.visible_child_name = 'source';
        });
        this._updateTitle();
        this._stack.connect('notify::visible-child-name', () => this._onPageChanged());

        this._installShortcuts();
        this.window.connect('close-request', () => this._confirmClose());
        this.window.connect('destroy', () => this._cleanup());

        if (loadError)
            this._setProblems([`Not a valid .desktop file: ${loadError}`]);
        else
            this._queueValidate(0);
    }

    // ── Layout ──

    _buildForm() {
        const page = new Adw.PreferencesPage();

        const fileGroup = new Adw.PreferencesGroup({title: 'File'});
        if (this._isNew) {
            this._idRow = new Adw.EntryRow({title: 'File Name', use_markup: false});
            this._idRow.set_tooltip_text('Letters, digits, . _ + - ; ".desktop" is added if missing');
            this._idRow.connect('changed', () => {
                if (!this._loading)
                    this._idTouched = true;
                this._updateTarget();
            });
            fileGroup.add(this._idRow);
        }
        this._targetRow = new Adw.ActionRow({title: 'Saves To', subtitle_selectable: true, use_markup: false});
        this._targetRow.add_prefix(new Gtk.Image({icon_name: 'document-save-symbolic'}));
        fileGroup.add(this._targetRow);
        if (this._srcPath && this._target !== this._srcPath) {
            const exists = GLib.file_test(this._target, GLib.FileTest.EXISTS);
            const note = new Adw.ActionRow({
                title: 'System launcher',
                subtitle: `${this._srcPath} is read-only. Saving ${exists ? 'updates your existing copy' : 'creates a copy in your applications folder'} that replaces it; "Reset" in Apps Modify removes the copy again.`,
                use_markup: false,
            });
            note.add_prefix(new Gtk.Image({icon_name: 'dialog-information-symbolic'}));
            fileGroup.add(note);
        }
        const installed = this._srcPath && this._target === this._srcPath ? D.installedFor(this._srcPath) : null;
        if (installed) {
            // Same test as the "installed version is newer" tag in Apps Modify.
            const newer = (D.mtimeOf(installed) ?? 0) > (D.mtimeOf(this._srcPath) ?? 0);
            const note = new Adw.ActionRow({
                title: newer ? 'Installed version is newer' : 'Your copy of an installed launcher',
                subtitle: newer
                    ? `${installed} was updated after this copy was made; the copy hides that update. Compare to take over new values.`
                    : `Replaces ${installed}.`,
                use_markup: false,
            });
            note.add_prefix(new Gtk.Image({icon_name: newer ? 'software-update-available-symbolic' : 'edit-copy-symbolic'}));
            const compare = new Gtk.Button({label: 'Compare', valign: Gtk.Align.CENTER});
            compare.connect('clicked', () => this._compare(installed));
            note.add_suffix(compare);
            fileGroup.add(note);
        }
        page.add(fileGroup);

        const basics = new Adw.PreferencesGroup({
            title: 'Launcher',
            description: 'Fields show what GNOME displays for your language. Other translations and keys are kept; edit them in Source.',
        });
        this._iconPreview = new Gtk.Image({pixel_size: 48, margin_top: 6, margin_bottom: 6});
        for (const [key, title, kind, , required] of TEXT_FIELDS) {
            const row = new Adw.EntryRow({title, use_markup: false});
            row.connect('changed', () => {
                if (required)
                    this._markRequired(row);
                if (key === 'Icon')
                    this._updateIcon();
                if (key === 'Name')
                    this._onNameChanged();
                this._changed('form');
            });
            if (kind === 'icon') {
                row.add_prefix(this._iconPreview);
                const picker = new IconPicker({
                    mode: 'color',
                    onPick: name => {
                        row.text = name;
                    },
                    onLoadFile: () => this._pickFile(row, 'icon'),
                });
                row.add_suffix(picker.button);
            } else if (kind === 'exec') {
                this._execTools(row);
            } else if (kind === 'folder') {
                attachPathTools(row, {mode: 'folder', title: 'Choose Working Directory'});
            }
            basics.add(row);
            this._rows.set(key, row);
        }
        page.add(basics);

        const flags = new Adw.PreferencesGroup({title: 'Options'});
        for (const [key, title, subtitle] of BOOL_FIELDS) {
            const row = new Adw.SwitchRow({title, subtitle});
            row.connect('notify::active', () => this._changed('form'));
            flags.add(row);
            this._rows.set(key, row);
        }
        page.add(flags);

        this._actionsGroup = new Adw.PreferencesGroup({
            title: 'Actions',
            description: 'Extra items in the app\'s right-click menu, such as New Window.',
        });
        const add = new Gtk.Button({icon_name: 'list-add-symbolic', tooltip_text: 'Add Action', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        add.connect('clicked', () => this._addAction());
        this._actionsGroup.set_header_suffix(add);
        page.add(this._actionsGroup);
        return page;
    }

    _buildSource() {
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        let view;
        if (GtkSource) {
            this._buffer = new GtkSource.Buffer({
                language: GtkSource.LanguageManager.get_default().get_language('desktop'),
                highlight_matching_brackets: false,
                implicit_trailing_newline: true,
            });
            view = new GtkSource.View({
                buffer: this._buffer,
                monospace: true,
                show_line_numbers: true,
                highlight_current_line: true,
                auto_indent: false,
                tab_width: 4,
                wrap_mode: Gtk.WrapMode.WORD_CHAR,
                top_margin: 8, bottom_margin: 8, left_margin: 8, right_margin: 8,
                vexpand: true,
            });
            const styles = Adw.StyleManager.get_default();
            const applyScheme = () => {
                this._buffer.style_scheme = GtkSource.StyleSchemeManager.get_default()
                    .get_scheme(styles.dark ? 'Adwaita-dark' : 'Adwaita');
            };
            applyScheme();
            this._darkId = styles.connect('notify::dark', applyScheme);
            box.append(this._buildSearchBar(view));
        } else {
            this._buffer = new Gtk.TextBuffer();
            view = new Gtk.TextView({
                buffer: this._buffer,
                monospace: true,
                wrap_mode: Gtk.WrapMode.WORD_CHAR,
                top_margin: 12, bottom_margin: 12, left_margin: 12, right_margin: 12,
                vexpand: true,
            });
        }
        this._sourceView = view;
        this._buffer.connect('changed', () => this._changed('source'));
        box.append(new Gtk.ScrolledWindow({child: view, vexpand: true}));
        return box;
    }

    _buildSearchBar(view) {
        const settings = new GtkSource.SearchSettings({wrap_around: true});
        this._search = new GtkSource.SearchContext({buffer: this._buffer, settings, highlight: true});
        const entry = new Gtk.SearchEntry({placeholder_text: 'Find', hexpand: true});
        const go = forward => {
            const [, start, end] = this._buffer.get_selection_bounds();
            const [found, s, e] = forward
                ? this._search.forward(end)
                : this._search.backward(start);
            if (found) {
                this._buffer.select_range(s, e);
                view.scroll_to_iter(s, 0.2, false, 0, 0);
            }
        };
        entry.connect('search-changed', () => {
            settings.search_text = entry.text || null;
            go(true);
        });
        entry.connect('activate', () => go(true));
        entry.connect('next-match', () => go(true));
        entry.connect('previous-match', () => go(false));
        entry.connect('stop-search', () => {
            this._searchBar.search_mode_enabled = false;
            view.grab_focus();
        });
        const prev = new Gtk.Button({icon_name: 'go-up-symbolic', tooltip_text: 'Previous (Shift+Enter)'});
        prev.connect('clicked', () => go(false));
        const next = new Gtk.Button({icon_name: 'go-down-symbolic', tooltip_text: 'Next (Enter)'});
        next.connect('clicked', () => go(true));
        const row = new Gtk.Box({spacing: 6, css_classes: ['linked']});
        row.append(entry);
        row.append(prev);
        row.append(next);
        this._searchBar = new Gtk.SearchBar({child: row, show_close_button: true});
        this._searchBar.connect_entry(entry);
        this._searchEntry = entry;
        return this._searchBar;
    }

    _installShortcuts() {
        const sc = new Gtk.ShortcutController({scope: Gtk.ShortcutScope.MANAGED});
        const add = (trigger, fn) => sc.add_shortcut(new Gtk.Shortcut({
            trigger: Gtk.ShortcutTrigger.parse_string(trigger),
            action: Gtk.CallbackAction.new(() => {
                fn();
                return true;
            }),
        }));
        add('<Control>s', () => this._save());
        add('Escape', () => this.window.close());
        if (this._searchBar) {
            add('<Control>f', () => {
                this._stack.visible_child_name = 'source';
                this._searchBar.search_mode_enabled = true;
                this._searchEntry.grab_focus();
            });
        }
        this.window.add_controller(sc);
    }

    // Exec field: program status, app/program picker and a file chooser.
    // A chosen file replaces only the program word; arguments and field
    // codes (%U) after it stay. A chosen app brings its whole Exec line.
    _execTools(row) {
        attachCommandTools(row, {
            kind: 'exec',
            onPickFile: (r, path) => {
                r.text = D.replaceExecProgram(r.text, path);
            },
        });
    }

    // ── Change tracking ──

    _withoutTracking(fn) {
        const was = this._loading;
        this._loading = true;
        try {
            fn();
        } finally {
            this._loading = was;
        }
    }

    _changed(where) {
        if (this._loading)
            return;
        this._dirty = true;
        if (where === 'form')
            this._formChanged = true;
        else
            this._sourceChanged = true;
        this._queueValidate();
    }

    _setSource(text) {
        this._withoutTracking(() => {
            // Programmatic loads are not something to undo back into.
            this._buffer.begin_irreversible_action();
            this._buffer.text = text;
            this._buffer.end_irreversible_action();
        });
        this._sourceChanged = false;
    }

    _sourceText() {
        const [start, end] = this._buffer.get_bounds();
        const text = this._buffer.get_text(start, end, false);
        return text.endsWith('\n') ? text : `${text}\n`;
    }

    // ── Form <-> key file ──

    // The locale GNOME displays for `key` (Name[vi] over Name), or null.
    _localeOf(key, group = G) {
        try {
            return this._kf.get_locale_for_key(group, key, null);
        } catch {
            return null;
        }
    }

    _readField(key, localized, group = G) {
        try {
            return localized ? this._kf.get_locale_string(group, key, null) : this._kf.get_string(group, key);
        } catch {
            return '';
        }
    }

    _loadForm() {
        this._withoutTracking(() => {
            for (const [key, , , localized, required] of TEXT_FIELDS) {
                const v = this._readField(key, localized);
                this._orig.set(key, v);
                const row = this._rows.get(key);
                row.text = v;
                if (required)
                    this._markRequired(row);
            }
            for (const [key] of BOOL_FIELDS) {
                let v = false;
                try {
                    v = this._kf.get_boolean(G, key);
                } catch {}
                this._orig.set(key, v);
                this._rows.get(key).active = v;
            }
            this._loadActions();
            if (this._isNew && !this._idTouched)
                this._idRow.text = D.suggestId(this._idSeed());
            this._updateIcon();
            this._updateTarget();
        });
        this._formChanged = false;
    }

    // Only fields the user changed are written, so untouched keys keep their
    // exact text (spacing, escapes, empty values).
    _applyForm() {
        for (const [key, , , localized] of TEXT_FIELDS) {
            const v = this._rows.get(key).text;
            if (v === this._orig.get(key))
                continue;
            this._setText(G, key, localized ? this._localeOf(key) : null, v);
            this._orig.set(key, v);
        }
        for (const [key] of BOOL_FIELDS) {
            const on = this._rows.get(key).active;
            if (on === this._orig.get(key))
                continue;
            if (on)
                this._kf.set_boolean(G, key, true);
            else
                this._removeKey(key);
            this._orig.set(key, on);
        }
        this._applyActions();
        this._formChanged = false;
    }

    _removeKey(key, group = G) {
        try {
            this._kf.remove_key(group, key);
        } catch {}
    }

    // Set a value the form shows for the user's language: the translation
    // GNOME displays when there is one, else the untranslated key.
    _setText(group, key, locale, v) {
        if (locale && v.trim())
            this._kf.set_locale_string(group, key, locale, v.trim());
        else if (locale)
            this._removeKey(`${key}[${locale}]`, group);
        else if (v.trim())
            this._kf.set_string(group, key, v.trim());
        else
            this._removeKey(key, group);
    }

    // ── Desktop actions ──

    _actionList() {
        return D.getString(this._kf, 'Actions').split(';').map(s => s.trim()).filter(Boolean);
    }

    _loadActions() {
        for (const a of this._actionRows)
            this._actionsGroup.remove(a.row);
        this._actionRows = [];
        const esc = t => GLib.markup_escape_text(t, -1);
        for (const id of this._actionList()) {
            const group = `Desktop Action ${id}`;
            if (!this._kf.has_group(group))
                continue;
            const name = this._readField('Name', true, group);
            const exec = this._readField('Exec', false, group);
            const row = new Adw.ExpanderRow({title: esc(name || id), subtitle: esc(id)});
            const nameRow = new Adw.EntryRow({title: 'Name', text: name, use_markup: false});
            const execRow = new Adw.EntryRow({title: 'Command (Exec)', text: exec, use_markup: false});
            nameRow.connect('changed', () => {
                row.title = esc(nameRow.text || id);
                this._changed('form');
            });
            execRow.connect('changed', () => this._changed('form'));
            this._execTools(execRow);
            const del = new Gtk.Button({icon_name: 'user-trash-symbolic', tooltip_text: 'Remove Action', valign: Gtk.Align.CENTER, css_classes: ['flat']});
            del.connect('clicked', () => this._removeAction(id));
            row.add_suffix(del);
            row.add_row(nameRow);
            row.add_row(execRow);
            this._actionsGroup.add(row);
            this._actionRows.push({id, group, row, nameRow, execRow, name, exec});
        }
    }

    _applyActions() {
        for (const a of this._actionRows) {
            const name = a.nameRow.text, exec = a.execRow.text;
            if (name !== a.name) {
                this._setText(a.group, 'Name', this._localeOf('Name', a.group), name);
                a.name = name;
            }
            if (exec !== a.exec) {
                this._setText(a.group, 'Exec', null, exec);
                a.exec = exec;
            }
        }
    }

    // Adding or removing an action changes groups, not just values: apply
    // pending edits, change the key file, then reload form and source.
    _restructure(fn) {
        if (!this._kf) {
            this._toast('Fix the source first');
            return;
        }
        if (this._stack.visible_child_name === 'source' && this._sourceChanged) {
            try {
                this._kf = D.parseText(this._sourceText());
            } catch (e) {
                this._toast(`Fix the source first: ${e.message}`);
                return;
            }
        }
        this._applyForm();
        fn();
        this._setSource(D.toText(this._kf));
        this._loadForm();
        this._dirty = true;
        this._queueValidate();
    }

    _addAction() {
        let added = null;
        this._restructure(() => {
            const ids = this._actionList();
            let n = 1;
            do
                added = `action-${n++}`;
            while (ids.includes(added) || this._kf.has_group(`Desktop Action ${added}`));
            const group = `Desktop Action ${added}`;
            this._kf.set_string(group, 'Name', 'New Action');
            this._kf.set_string(group, 'Exec', D.getString(this._kf, 'Exec'));
            this._kf.set_string(G, 'Actions', `${[...ids, added].join(';')};`);
        });
        const a = this._actionRows.find(r => r.id === added);
        if (a) {
            a.row.expanded = true;
            a.nameRow.grab_focus();
        }
    }

    _removeAction(id) {
        this._restructure(() => {
            const ids = this._actionList().filter(x => x !== id);
            if (ids.length)
                this._kf.set_string(G, 'Actions', `${ids.join(';')};`);
            else
                this._removeKey('Actions');
            try {
                this._kf.remove_group(`Desktop Action ${id}`);
            } catch {}
        });
    }

    // ── Compare with the installed file ──

    _compare(installedPath) {
        let mine, installed;
        try {
            mine = D.parseText(this._currentText());
            installed = D.loadKeyFile(installedPath);
        } catch (e) {
            this._toast(`Cannot compare: ${e.message}`);
            return;
        }
        const diff = D.diffKeys(mine, installed);
        if (!diff.length) {
            this._toast('Your copy matches the installed file');
            return;
        }
        const dialog = new Adw.Dialog({title: 'Compare with Installed', content_width: 680, content_height: 600});
        const view = new Adw.ToolbarView();
        const header = new Adw.HeaderBar();
        const apply = new Gtk.Button({css_classes: ['suggested-action']});
        header.pack_end(apply);
        view.add_top_bar(header);
        const page = new Adw.PreferencesPage();
        view.set_content(page);
        dialog.set_child(view);

        page.add(new Adw.PreferencesGroup({
            description: `Ticked keys take the value from ${installedPath}. Keys the update added are ticked; ` +
                'untick what you changed on purpose. Nothing is written until you Save.',
        }));
        const list = s => (s ?? '').split(';').map(x => x.trim()).filter(Boolean);
        const show = v => v === null ? '(not set)' : v || '(empty)';
        const groups = new Map();
        const checks = []; // [check, [diff…]]
        const update = () => {
            const n = checks.filter(([c]) => c.active).reduce((sum, [, ds]) => sum + ds.length, 0);
            apply.sensitive = n > 0;
            apply.label = n ? `Use Installed (${n})` : 'Use Installed';
        };
        // Package updates mostly add translations; dozens of Name[xx] rows
        // would bury the keys that matter, so other languages are one row.
        const languages = new Set(GLib.get_language_names());
        const isOther = d => {
            const m = /\[([^\]]+)\]$/.exec(d.key);
            return !!m && !languages.has(m[1]);
        };
        const others = diff.filter(isOther);
        for (const d of diff.filter(x => !isOther(x))) {
            let group = groups.get(d.group);
            if (!group) {
                group = new Adw.PreferencesGroup({title: GLib.markup_escape_text(d.group, -1)});
                groups.set(d.group, group);
                page.add(group);
            }
            // New keys and a grown action list come from the update; a value
            // both sides have may be the user's own edit.
            const grown = d.group === G && d.key === 'Actions' &&
                list(d.mine).every(a => list(d.installed).includes(a));
            const check = new Gtk.CheckButton({active: d.mine === null || grown, valign: Gtk.Align.CENTER});
            check.connect('toggled', update);
            const row = new Adw.ActionRow({
                title: d.key,
                subtitle: `Yours: ${show(d.mine)}\nInstalled: ${show(d.installed)}`,
                subtitle_lines: 6,
                use_markup: false,
                activatable_widget: check,
            });
            row.add_prefix(check);
            group.add(row);
            checks.push([check, [d]]);
        }
        if (others.length) {
            const group = new Adw.PreferencesGroup({title: 'Translations'});
            const check = new Gtk.CheckButton({active: true, valign: Gtk.Align.CENTER});
            check.connect('toggled', update);
            const names = [...new Set(others.map(d => d.key))];
            const row = new Adw.ActionRow({
                title: `Other languages (${others.length} ${others.length === 1 ? 'key' : 'keys'})`,
                subtitle: names.slice(0, 12).join(', ') + (names.length > 12 ? ', …' : ''),
                subtitle_lines: 3,
                use_markup: false,
                activatable_widget: check,
            });
            row.add_prefix(check);
            group.add(row);
            page.add(group);
            checks.push([check, others]);
        }
        update();
        apply.connect('clicked', () => {
            const picks = checks.filter(([c]) => c.active).flatMap(([, ds]) => ds);
            D.takeInstalled(mine, installed, picks);
            this._kf = mine;
            this._setSource(D.toText(mine));
            this._loadForm();
            this._updateTitle();
            this._dirty = true;
            this._queueValidate();
            dialog.close();
            this._toast(`${picks.length} ${picks.length === 1 ? 'value' : 'values'} taken from the installed file; Save to keep them`);
        });
        dialog.present(this.window);
    }

    // Fields -> Source regenerates the text only when a field changed, and
    // Source -> Fields reparses only when the text changed, so switching
    // tabs never reformats a file by itself.
    _onPageChanged() {
        // Going back to Source after a parse error re-enters this handler.
        if (this._switching)
            return;
        if (this._stack.visible_child_name === 'source') {
            if (this._kf && this._formChanged) {
                this._applyForm();
                this._setSource(D.toText(this._kf));
            }
            return;
        }
        if (!this._sourceChanged && this._kf)
            return;
        try {
            this._kf = D.parseText(this._sourceText());
        } catch (e) {
            this._toast(`Fix the source first: ${e.message}`);
            this._switching = true;
            this._stack.visible_child_name = 'source';
            this._switching = false;
            return;
        }
        this._sourceChanged = false;
        this._loadForm();
        this._updateTitle();
    }

    _currentText() {
        if (this._stack.visible_child_name === 'source' || !this._kf)
            return this._sourceText();
        if (this._formChanged)
            this._applyForm();
        // Keep the Source tab in step so a later switch shows the same text.
        const text = D.toText(this._kf);
        if (text !== this._sourceText())
            this._setSource(text);
        return text;
    }

    _markRequired(row) {
        if (row.text.trim())
            row.remove_css_class('error');
        else
            row.add_css_class('error');
    }

    _onNameChanged() {
        if (this._isNew && !this._idTouched) {
            this._withoutTracking(() => {
                this._idRow.text = D.suggestId(this._idSeed());
            });
        }
        this._updateTitle();
    }

    // A file named after the window class lets GNOME match windows to the
    // launcher even without StartupWMClass, so it beats the display name.
    _idSeed() {
        return this._rows.get('StartupWMClass').text.trim() || this._rows.get('Name').text || 'app';
    }

    _updateTitle() {
        const name = this._kf ? this._rows.get('Name').text : '';
        this.window.title = this._isNew ? `New Launcher — ${name || 'Untitled'}` : `Edit Desktop — ${name || this._id}`;
    }

    _updateIcon() {
        // Same check as every other icon field: a name the theme lacks or a
        // missing file shows a red "missing" icon with the reason as tooltip.
        setIconPreview(this._iconPreview, this._rows.get('Icon').text, 'application-x-executable');
    }

    _currentId() {
        if (!this._isNew)
            return this._id;
        const t = this._idRow.text.trim();
        return t && !t.endsWith('.desktop') ? `${t}.desktop` : t;
    }

    _updateTarget() {
        if (this._isNew) {
            const id = this._currentId();
            // Saving would replace that launcher in the app grid; create()
            // refuses it, so say so while typing.
            const taken = !!id && D.isValidId(id) && D.idInUse(id);
            this._targetRow.subtitle = !id ? '—'
                : taken ? `${D.userPathFor(id)} — this name is already used by another launcher` : D.userPathFor(id);
            if (taken)
                this._idRow.add_css_class('error');
            else
                this._idRow.remove_css_class('error');
        } else {
            this._targetRow.subtitle = this._target;
        }
    }

    async _pickFile(row, kind) {
        if (kind !== 'icon')
            return;
        const path = await chooseFile(this.window, {
            mode: 'image',
            title: 'Choose Icon',
            current: row.text.startsWith('/') ? row.text : '',
        });
        if (path && !this._destroyed)
            row.text = path;
    }

    // ── Validation ──

    _missing(kf) {
        const type = D.getString(kf, 'Type') || 'Application';
        const need = ['Name', ...(type === 'Link' ? ['URL'] : type === 'Directory' ? [] : ['Exec'])];
        return need.filter(k => !D.getString(kf, k).trim());
    }

    _queueValidate(delay = VALIDATE_DELAY_MS) {
        if (this._validateId)
            GLib.source_remove(this._validateId);
        this._validateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, delay, () => {
            this._validateId = 0;
            this._validateNow().catch(() => {});
            return GLib.SOURCE_REMOVE;
        });
    }

    async _validateNow() {
        this._validateCancel?.cancel();
        const cancel = new Gio.Cancellable();
        this._validateCancel = cancel;
        let text;
        try {
            text = this._currentText();
        } catch (e) {
            this._setProblems([e.message]);
            return;
        }
        let kf;
        try {
            kf = D.parseText(text);
        } catch (e) {
            this._setProblems([`Not a valid .desktop file: ${e.message}`]);
            return;
        }
        const missing = this._missing(kf).map(k => `${k} cannot be empty`);
        const errors = await D.validate(text, this._currentId() || 'launcher.desktop', cancel);
        if (!cancel.is_cancelled())
            this._setProblems([...missing, ...errors]);
    }

    _setProblems(list) {
        this._problems = list;
        if (!list.length) {
            this._banner.revealed = false;
            return;
        }
        this._banner.title = GLib.markup_escape_text(
            list.length === 1 ? list[0] : `${list.length} problems: ${list[0]}`, -1);
        this._banner.revealed = true;
    }

    _showProblems() {
        const alert = new Adw.AlertDialog({heading: 'Problems', body: this._problems.join('\n')});
        alert.add_response('ok', 'OK');
        alert.present(this.window);
    }

    // ── Save / external editor / close ──

    _ask(heading, body, responses, defaultResponse) {
        const alert = new Adw.AlertDialog({heading, body});
        for (const [id, label, appearance] of responses) {
            alert.add_response(id, label);
            if (appearance)
                alert.set_response_appearance(id, appearance);
        }
        alert.default_response = defaultResponse;
        alert.close_response = responses[0][0];
        // A destroyed parent may never deliver a dialog response.
        let cancel;
        return new Promise(resolve => {
            cancel = () => resolve('cancel');
            this._pendingAsks.add(cancel);
            alert.choose(this.window, null, (a, res) => {
                if (this._destroyed)
                    return;
                try {
                    resolve(a.choose_finish(res));
                } catch {
                    cancel();
                }
            });
        }).finally(() => this._pendingAsks.delete(cancel));
    }

    /** Validate and write; resolves to the written path, or null. */
    async _save({close = true} = {}) {
        if (this._saving || this._destroyed)
            return null;
        this._saving = true;
        this._saveBtn.sensitive = false;
        let saved = null;
        try {
            const id = this._currentId();
            if (this._isNew && !D.isValidId(id))
                throw new Error('File name must use letters, digits, . _ + - and end in .desktop');
            const text = this._currentText();
            const kf = D.parseText(text);
            if (!D.getString(kf, 'Type')) {
                kf.set_string(G, 'Type', 'Application');
            }
            const missing = this._missing(kf);
            if (missing.length)
                throw new Error(`${missing.join(' and ')} cannot be empty`);
            const final = D.toText(kf);

            // Validation and either confirmation can outlive the input they
            // refer to. Never overwrite or close over a newer draft.
            const stale = () => this._destroyed || this._currentId() !== id || this._currentText() !== text;
            const errors = await D.validate(final, id, this._saveCancel);
            if (stale())
                return null;
            if (errors.length) {
                const r = await this._ask('The file has errors',
                    `${errors.slice(0, 8).join('\n')}\n\nGNOME may not show this launcher.`,
                    [['cancel', 'Keep Editing'], ['save', 'Save Anyway', Adw.ResponseAppearance.DESTRUCTIVE]],
                    'cancel');
                if (r !== 'save' || stale())
                    return null;
            }

            if (!this._isNew && D.fileTag(this._target) !== this._targetTag) {
                const r = await this._ask('Changed on disk',
                    `${this._target} was changed or created by something else after this editor opened. Saving replaces that version.`,
                    [['cancel', 'Cancel'], ['save', 'Replace', Adw.ResponseAppearance.DESTRUCTIVE]],
                    'cancel');
                if (r !== 'save' || stale())
                    return null;
            }

            const path = this._isNew ? D.create(id, final) : D.write(this._target, final);
            if (this._destroyed)
                return null;
            this._targetTag = D.fileTag(path);
            if (this._isNew) {
                this._isNew = false;
                this._id = id;
                this._srcPath = this._target = path;
                this._idRow.sensitive = false;
            }
            this._dirty = false;
            this._onSaved?.(path);
            saved = path;
        } catch (e) {
            if (!this._destroyed)
                this._toast(e.message);
        } finally {
            this._saving = false;
            if (!this._destroyed)
                this._saveBtn.sensitive = true;
        }
        if (this._destroyed || this._dirty)
            return null;
        // Only after _saving is cleared: _confirmClose() refuses to close
        // while a save is running, which kept the window open after Save.
        if (saved && close)
            this.window.close();
        else if (saved)
            this._toast('Saved');
        return saved;
    }

    async _openExternal(app) {
        if (this._destroyed)
            return;
        let target;
        if (this._dirty || this._isNew) {
            target = await this._save({close: false});
            if (!target)
                return;
        } else {
            try {
                target = D.ensureWritable(this._srcPath);
            } catch (e) {
                this._toast(`Cannot copy the launcher: ${e.message}`);
                return;
            }
            if (target !== this._srcPath)
                this._onSaved?.(target);
        }
        if (this._destroyed)
            return;
        try {
            app.launch([Gio.File.new_for_path(target)], this.window.get_display().get_app_launch_context());
        } catch (e) {
            if (!this._destroyed)
                this._toast(`Cannot start ${app.get_display_name()}: ${e.message}`);
            return;
        }
        if (!this._destroyed)
            this.window.close();
    }

    _confirmClose() {
        // Escape, Cancel and the window's close button can all fire while the
        // question is already showing.
        if (this._saving || this._closePrompt)
            return true;
        if (!this._dirty)
            return false;
        this._closePrompt = true;
        this._ask('Discard changes?', 'The launcher has unsaved changes.',
            [['cancel', 'Cancel'], ['discard', 'Discard', Adw.ResponseAppearance.DESTRUCTIVE],
                ['save', 'Save', Adw.ResponseAppearance.SUGGESTED]],
            'save').then(r => {
            this._closePrompt = false;
            if (this._destroyed)
                return;
            if (r === 'discard') {
                this._dirty = false;
                this.window.close();
            } else if (r === 'save') {
                this._save();
            }
        });
        return true;
    }

    _cleanup() {
        this._destroyed = true;
        this._saveCancel?.cancel();
        for (const cancel of this._pendingAsks)
            cancel();
        this._pendingAsks.clear();
        if (this._validateId) {
            GLib.source_remove(this._validateId);
            this._validateId = 0;
        }
        this._validateCancel?.cancel();
        if (this._darkId) {
            Adw.StyleManager.get_default().disconnect(this._darkId);
            this._darkId = 0;
        }
    }

    _toast(msg) {
        this._toasts.add_toast(new Adw.Toast({title: GLib.markup_escape_text(msg, -1), timeout: 4}));
    }
}
