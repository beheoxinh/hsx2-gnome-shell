// .desktop editor window: a form for the common keys plus the raw file in a
// source view. Used by the Apps Modify prefs page and by editDesktop.js (the
// process the shell's "Edit Desktop" menu item starts).
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import * as D from './desktopFiles.js';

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
                icon_name: 'document-open-symbolic',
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
        page.add(fileGroup);

        const basics = new Adw.PreferencesGroup({
            title: 'Launcher',
            description: 'Fields show what GNOME displays for your language. Other translations and app actions are kept; edit them in Source.',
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
                row.add_suffix(this._pickButton('Choose an image', () => this._pickFile(row, 'icon')));
            } else if (kind === 'exec') {
                row.add_suffix(this._pickButton('Choose a program', () => this._pickFile(row, 'exec')));
            } else if (kind === 'folder') {
                row.add_suffix(this._pickButton('Choose a folder', () => this._pickFile(row, 'folder')));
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

    _pickButton(tooltip, fn) {
        const b = new Gtk.Button({
            icon_name: 'document-open-symbolic',
            tooltip_text: tooltip,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        b.connect('clicked', fn);
        return b;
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
    _localeOf(key) {
        try {
            return this._kf.get_locale_for_key(G, key, null);
        } catch {
            return null;
        }
    }

    _readField(key, localized) {
        try {
            return localized ? this._kf.get_locale_string(G, key, null) : this._kf.get_string(G, key);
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
            const locale = localized ? this._localeOf(key) : null;
            if (locale && v.trim())
                this._kf.set_locale_string(G, key, locale, v.trim());
            else if (locale)
                this._removeKey(`${key}[${locale}]`);
            else if (v.trim())
                this._kf.set_string(G, key, v.trim());
            else
                this._removeKey(key);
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
        this._formChanged = false;
    }

    _removeKey(key) {
        try {
            this._kf.remove_key(G, key);
        } catch {}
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
        const v = this._rows.get('Icon').text.trim();
        if (v.startsWith('/') && GLib.file_test(v, GLib.FileTest.EXISTS))
            this._iconPreview.set_from_file(v);
        else
            this._iconPreview.icon_name = v || 'application-x-executable';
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
            this._targetRow.subtitle = id ? D.userPathFor(id) : '—';
        } else {
            this._targetRow.subtitle = this._target;
        }
    }

    _pickFile(row, kind) {
        const dialog = new Gtk.FileDialog({modal: true});
        if (kind === 'icon') {
            const filter = new Gtk.FileFilter({name: 'Images'});
            filter.add_pixbuf_formats();
            filter.add_mime_type('image/svg+xml');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            dialog.filters = filters;
            dialog.title = 'Choose Icon';
        } else {
            dialog.title = kind === 'exec' ? 'Choose Program' : 'Choose Working Directory';
        }
        const done = (d, res) => {
            let path = null;
            try {
                const f = kind === 'folder' ? d.select_folder_finish(res) : d.open_finish(res);
                path = f?.get_path() ?? null;
            } catch {
                return; // dismissed
            }
            if (path)
                row.text = kind === 'exec' ? D.quoteExecArg(path) : path;
        };
        if (kind === 'folder')
            dialog.select_folder(this.window, null, done);
        else
            dialog.open(this.window, null, done);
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
        return new Promise(resolve => {
            alert.choose(this.window, null, (a, res) => resolve(a.choose_finish(res)));
        });
    }

    /** Validate and write; resolves to the written path, or null. */
    async _save({close = true} = {}) {
        if (this._saving)
            return null;
        this._saving = true;
        this._saveBtn.sensitive = false;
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

            const errors = await D.validate(final, id);
            if (errors.length) {
                const r = await this._ask('The file has errors',
                    `${errors.slice(0, 8).join('\n')}\n\nGNOME may not show this launcher.`,
                    [['cancel', 'Keep Editing'], ['save', 'Save Anyway', Adw.ResponseAppearance.DESTRUCTIVE]],
                    'cancel');
                if (r !== 'save')
                    return null;
            }

            if (!this._isNew && D.fileTag(this._target) !== this._targetTag) {
                const r = await this._ask('Changed on disk',
                    `${this._target} was changed or created by something else after this editor opened. Saving replaces that version.`,
                    [['cancel', 'Cancel'], ['save', 'Replace', Adw.ResponseAppearance.DESTRUCTIVE]],
                    'cancel');
                if (r !== 'save')
                    return null;
            }

            const path = this._isNew ? D.create(id, final) : D.write(this._target, final);
            this._targetTag = D.fileTag(path);
            if (this._isNew) {
                this._isNew = false;
                this._id = id;
                this._srcPath = this._target = path;
                this._idRow.sensitive = false;
            }
            this._dirty = false;
            this._onSaved?.(path);
            if (close)
                this.window.close();
            else
                this._toast('Saved');
            return path;
        } catch (e) {
            this._toast(e.message);
            return null;
        } finally {
            this._saving = false;
            this._saveBtn.sensitive = true;
        }
    }

    async _openExternal(app) {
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
        try {
            app.launch([Gio.File.new_for_path(target)], this.window.get_display().get_app_launch_context());
        } catch (e) {
            this._toast(`Cannot start ${app.get_display_name()}: ${e.message}`);
            return;
        }
        this.window.close();
    }

    _confirmClose() {
        if (!this._dirty || this._saving)
            return this._saving;
        this._ask('Discard changes?', 'The launcher has unsaved changes.',
            [['cancel', 'Cancel'], ['discard', 'Discard', Adw.ResponseAppearance.DESTRUCTIVE],
                ['save', 'Save', Adw.ResponseAppearance.SUGGESTED]],
            'save').then(r => {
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
