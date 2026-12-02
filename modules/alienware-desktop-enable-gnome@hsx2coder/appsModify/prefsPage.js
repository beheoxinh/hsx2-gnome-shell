// Apps Modify tab of the Desktop, Context Menu preferences: the app-menu
// switch, every launcher GNOME knows about, and the clean-up dialog.
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import * as D from './desktopFiles.js';
import {openEditor} from './editorWindow.js';

const SOURCE_LABEL = {
    [D.Source.USER]: 'User',
    [D.Source.SYSTEM]: 'System',
    [D.Source.FLATPAK]: 'Flatpak',
    [D.Source.SNAP]: 'Snap',
};

const EDITORS = [D.Editor.BUILTIN, D.Editor.TEXT_EDITOR];

const esc = s => GLib.markup_escape_text(s ?? '', -1);

function iconImage(icon, size) {
    const img = new Gtk.Image({pixel_size: size});
    if (icon?.startsWith('/') && GLib.file_test(icon, GLib.FileTest.EXISTS))
        img.set_from_file(icon);
    else
        img.icon_name = icon || 'application-x-executable';
    return img;
}

function flatButton(icon, tooltip, fn) {
    const b = new Gtk.Button({icon_name: icon, tooltip_text: tooltip, valign: Gtk.Align.CENTER, css_classes: ['flat']});
    b.connect('clicked', fn);
    return b;
}

// [label, predicate] for the list's filter drop-down; first is the default.
const FILTERS = [
    ['All Launchers', () => true],
    ['In App Grid', e => e.visible],
    ['Not in App Grid', e => !e.visible && !e.hidden && !e.error],
    ['Removed', e => e.hidden],
    ['Your Files', e => e.writable && !e.shadowed.length],
    ['Your Copies', e => D.isOverride(e)],
    ['Outdated Copies', e => e.outdated],
    ['System', e => e.source === D.Source.SYSTEM],
    ['Flatpak / Snap', e => e.source === D.Source.FLATPAK || e.source === D.Source.SNAP],
    ['Errors', e => !!e.error],
];

// A row is rebuilt only when what it shows can have changed: its file, the
// files it replaces, and what depends on other files (TryExec programs, a
// newer installed version).
const rowKey = e => `${e.path}|${e.mtime}|${e.shadowed.join(':')}|${e.visible}|${e.outdated}`;

export class AppsModifyPage {
    constructor(schema) {
        this._schema = schema;
        this._entries = [];
        this._rows = new Map();
        this._shown = [];
        this._dups = null;
        this._refreshId = 0;
        this._filterFn = FILTERS[0][1];
        this._loaded = false;
        this._destroyed = false;
        this._monitors = [];

        this._buildMenuGroup();
        this._buildToolsGroup();
        this._buildListGroup();

        // Scanning ~250 launchers and building their rows is the slow part of
        // this tab; do it when the tab is first shown, not when prefs opens.
        this._mapId = this.listGroup.connect('map', () => {
            this.listGroup.disconnect(this._mapId);
            this._mapId = 0;
            this._startMonitor();
            this.refresh();
        });
    }

    get groups() {
        return [this.menuGroup, this.toolsGroup, this.listGroup];
    }

    destroy() {
        this._destroyed = true;
        if (this._mapId) {
            this.listGroup.disconnect(this._mapId);
            this._mapId = 0;
        }
        if (this._refreshId) {
            GLib.source_remove(this._refreshId);
            this._refreshId = 0;
        }
        if (this._editorChangedId) {
            this._schema.disconnect(this._editorChangedId);
            this._editorChangedId = 0;
        }
        for (const m of this._monitors)
            m.cancel();
        this._monitors = [];
        this._rows.clear();
    }

    _buildMenuGroup() {
        this.menuGroup = new Adw.PreferencesGroup({
            title: 'Apps Menu',
            description: 'Right-click entries added to app icons in the app grid, the dash and the taskbar.',
        });
        const menuRow = new Adw.SwitchRow({
            title: 'Edit Desktop',
            subtitle: 'Show "Edit Desktop" in the app menu, or "Create Desktop" for a running program that has no .desktop file.',
        });
        menuRow.add_prefix(new Gtk.Image({icon_name: 'document-edit-symbolic'}));
        this._schema.bind(D.MENU_KEY, menuRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.menuGroup.add(menuRow);

        const propRow = new Adw.SwitchRow({
            title: 'App Property',
            subtitle: 'Show "App Property" in the app menu: app ID, WM_CLASS, .desktop file, command and install location.',
        });
        propRow.add_prefix(new Gtk.Image({icon_name: 'dialog-information-symbolic'}));
        this._schema.bind(D.PROPERTY_KEY, propRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.menuGroup.add(propRow);

        const app = D.defaultTextEditor();
        const editorRow = new Adw.ComboRow({
            title: 'Open With',
            subtitle: 'Editor used by "Edit Desktop", the Edit button of App Property (taskbar too) and the Edit buttons below.',
            model: Gtk.StringList.new([
                'Built-in Editor',
                app ? `Default Text Editor (${app.get_display_name()})` : 'Default Text Editor (none set)',
            ]),
        });
        editorRow.add_prefix(new Gtk.Image({icon_name: 'text-editor-symbolic'}));
        // A string key with choices cannot be bound to "selected" directly.
        const sync = () => {
            const i = EDITORS.indexOf(this._schema.get_string(D.EDITOR_KEY));
            editorRow.selected = Math.max(i, 0);
        };
        sync();
        editorRow.connect('notify::selected', () => {
            const v = EDITORS[editorRow.selected] ?? D.Editor.BUILTIN;
            if (this._schema.get_string(D.EDITOR_KEY) !== v)
                this._schema.set_string(D.EDITOR_KEY, v);
        });
        this._editorChangedId = this._schema.connect(`changed::${D.EDITOR_KEY}`, sync);
        this.menuGroup.add(editorRow);
    }

    _buildToolsGroup() {
        this.toolsGroup = new Adw.PreferencesGroup({
            title: 'Launchers',
            description: `Changes are saved to ${D.userDir()}. System and Flatpak files are never modified: editing saves a copy there that takes their place.`,
        });
        const newRow = new Adw.ActionRow({title: 'New Launcher', subtitle: 'Create a .desktop file for a program or script.', activatable: true});
        newRow.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
        newRow.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        newRow.connect('activated', () => this._edit(null));
        this.toolsGroup.add(newRow);

        this._cleanRow = new Adw.ActionRow({title: 'Clean Up Duplicates', subtitle: 'Scanning…', activatable: true});
        this._cleanRow.add_prefix(new Gtk.Image({icon_name: 'edit-clear-all-symbolic'}));
        this._cleanRow.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        this._cleanRow.connect('activated', () => this._openCleanup());
        this.toolsGroup.add(this._cleanRow);

        this._outdatedRow = new Adw.ActionRow({
            title: 'Outdated Copies',
            subtitle: '',
            activatable: true,
            visible: false,
        });
        this._outdatedRow.add_prefix(new Gtk.Image({icon_name: 'software-update-available-symbolic'}));
        this._outdatedRow.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        this._outdatedRow.connect('activated', () => {
            this._kinds.selected = FILTERS.findIndex(([label]) => label === 'Outdated Copies');
        });
        this.toolsGroup.add(this._outdatedRow);
    }

    _buildListGroup() {
        this._search = new Gtk.SearchEntry({placeholder_text: 'Search name, ID or command', valign: Gtk.Align.CENTER, width_chars: 20});
        this._search.connect('search-changed', () => this._filter());
        this.listGroup = new Adw.PreferencesGroup({title: 'Installed Apps'});
        const suffix = new Gtk.Box({spacing: 6});
        const kinds = this._kinds = new Gtk.DropDown({
            model: Gtk.StringList.new(FILTERS.map(([label]) => label)),
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Filter',
        });
        kinds.connect('notify::selected', () => {
            this._filterFn = FILTERS[kinds.selected]?.[1] ?? FILTERS[0][1];
            this._filter();
        });
        suffix.append(kinds);
        suffix.append(this._search);
        suffix.append(flatButton('view-refresh-symbolic', 'Reload', () => this.refresh()));
        this.listGroup.set_header_suffix(suffix);
    }

    // Edits from the shell's "Edit Desktop" window or a text editor land in
    // the user dir, package installs and updates in the system dirs, while
    // prefs is open.
    _startMonitor() {
        try {
            GLib.mkdir_with_parents(D.userDir(), 0o755);
        } catch {}
        for (const dir of D.appDirs()) {
            if (!GLib.file_test(dir, GLib.FileTest.IS_DIR))
                continue;
            try {
                const m = Gio.File.new_for_path(dir).monitor_directory(Gio.FileMonitorFlags.NONE, null);
                m.connect('changed', () => this._queueRefresh());
                this._monitors.push(m);
            } catch (e) {
                console.warn(`[DING] Apps Modify: cannot watch ${dir}: ${e.message}`);
            }
        }
    }

    _queueRefresh() {
        if (this._refreshId || this._destroyed || !this._loaded)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 400, () => {
            this._refreshId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    refresh() {
        if (this._destroyed)
            return;
        this._loaded = true;
        this._entries = D.scan();
        this._dups = null;

        for (const {row} of this._shown)
            this.listGroup.remove(row);
        const next = new Map();
        this._shown = this._entries.map(e => {
            const key = rowKey(e);
            const row = this._rows.get(key) ?? this._buildRow(e);
            next.set(key, row);
            return {entry: e, row};
        });
        this._rows = next;
        for (const {row} of this._shown)
            this.listGroup.add(row);
        this._filter();

        const d = this._duplicates();
        const parts = [
            [d.redundant.length, 'unneeded copy', 'unneeded copies'],
            [d.backups.length, 'backup file', 'backup files'],
            [d.sameExec.length, 'same-command group', 'same-command groups'],
            [d.sameName.length, 'same-name group', 'same-name groups'],
        ].filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
        this._cleanRow.subtitle = parts.length ? parts.join(', ') : 'Nothing to clean up.';

        const outdated = this._entries.filter(e => e.outdated).length;
        this._outdatedRow.visible = outdated > 0;
        this._outdatedRow.subtitle = `${outdated} of your copies ${outdated === 1 ? 'hides' : 'hide'} a newer installed version. ` +
            'Open one and use Compare to take over the new values, or Reset it.';
    }

    // findDuplicates() reads every override twice; only once per scan.
    _duplicates() {
        this._dups ??= D.findDuplicates(this._entries);
        return this._dups;
    }

    _filter() {
        const q = this._search.text.trim().toLowerCase();
        let shown = 0;
        for (const {entry: e, row} of this._shown) {
            const match = !q || [e.name, e.id, e.exec].some(s => s.toLowerCase().includes(q));
            row.visible = match && this._filterFn(e);
            if (row.visible)
                shown++;
        }
        this.listGroup.description = `${shown} of ${this._shown.length} launchers`;
    }

    _buildRow(e) {
        const own = e.writable && !e.shadowed.length;
        const tags = [SOURCE_LABEL[e.source] ?? e.source];
        if (D.isOverride(e))
            tags.push(e.outdated ? 'outdated copy' : 'your copy');
        if (e.hidden)
            tags.push('removed');
        else if (!e.visible)
            tags.push('not in app grid');
        if (e.error)
            tags.push(`error: ${e.error}`);
        const row = new Adw.ActionRow({
            title: esc(e.name),
            subtitle: esc(`${e.id} · ${tags.join(' · ')}`),
            subtitle_lines: 1,
            activatable: true,
            tooltip_text: e.path + (e.shadowed.length ? `\nreplaces ${e.shadowed.join(', ')}` : '') +
                (e.outdated ? '\nThe installed version was updated after this copy was made.' : ''),
        });
        row.add_prefix(iconImage(e.icon, 32));
        row.connect('activated', () => this._edit(e));

        if (D.isOverride(e)) {
            row.add_suffix(flatButton('edit-undo-symbolic', 'Reset to the installed version',
                () => this._confirm(`Reset ${e.name}?`,
                    `Your copy ${e.path} goes to the Trash and the installed version is used again. This also undoes Remove.`,
                    'Reset', () => D.reset(e), e)));
        }
        // Restore keeps the user's other edits; Reset throws them away.
        if (e.hidden) {
            row.add_suffix(flatButton('view-reveal-symbolic', 'Restore',
                () => this._run(() => D.unhide(e), e)));
        }
        if (own) {
            row.add_suffix(flatButton('user-trash-symbolic', 'Move to Trash',
                () => this._confirm(`Delete ${e.name}?`, `${e.path} goes to the Trash.`,
                    'Delete', () => D.remove(e), e)));
        } else if (!e.hidden) {
            row.add_suffix(flatButton('user-trash-symbolic', 'Remove',
                () => this._confirm(`Remove ${e.name}?`,
                    `${e.name} is installed by the system, so a copy marked Hidden is saved in your applications folder. ` +
                    'That removes it from the app grid, search and "Open With". Use Reset to bring it back.\n\n' +
                    'To only hide it from the app grid, edit it and turn on NoDisplay instead.',
                    'Remove', () => D.remove(e), e)));
        }
        row.add_suffix(flatButton('document-edit-symbolic', 'Edit', () => this._edit(e)));
        return row;
    }

    _window() {
        return this.listGroup.get_root();
    }

    _edit(entry) {
        if (entry && this._schema.get_string(D.EDITOR_KEY) === D.Editor.TEXT_EDITOR && this._openInTextEditor(entry))
            return;
        try {
            openEditor({
                path: entry?.path ?? null,
                transientFor: this._window(),
                onSaved: () => this._queueRefresh(),
            });
        } catch (e) {
            this._error(`Cannot open ${entry?.path ?? 'the editor'}: ${e.message}`);
        }
    }

    // False means "fall back to the built-in editor".
    _openInTextEditor(entry) {
        const app = D.defaultTextEditor();
        if (!app)
            return false;
        try {
            const target = D.ensureWritable(D.resolvePath(entry.path) ?? entry.path);
            const ctx = this._window()?.get_display()?.get_app_launch_context() ?? null;
            app.launch([Gio.File.new_for_path(target)], ctx);
        } catch (e) {
            this._error(`Cannot open ${entry.path}: ${e.message}`);
        }
        return true;
    }

    _run(fn, entry = null) {
        try {
            if (entry && D.isStale(entry))
                throw new Error(`${entry.id} changed since the list was loaded. The list is reloaded; try again.`);
            fn();
        } catch (e) {
            this._error(e.message);
        }
        this.refresh();
    }

    _confirm(heading, body, verb, fn, entry) {
        const alert = new Adw.AlertDialog({heading, body});
        alert.add_response('cancel', 'Cancel');
        alert.add_response('ok', verb);
        alert.set_response_appearance('ok', Adw.ResponseAppearance.DESTRUCTIVE);
        alert.set_close_response('cancel');
        alert.connect('response', (_a, r) => {
            if (r === 'ok')
                this._run(fn, entry);
        });
        alert.present(this._window());
    }

    // Success is visible in the list itself; only failures need a message.
    _error(msg) {
        if (this._destroyed)
            return;
        const alert = new Adw.AlertDialog({heading: 'Apps Modify', body: msg});
        alert.add_response('ok', 'OK');
        alert.present(this._window());
    }

    // ── Clean-up dialog ──

    _openCleanup() {
        if (!this._loaded)
            this.refresh();
        const d = this._duplicates();
        const win = new Adw.Window({
            title: 'Clean Up Launchers',
            transient_for: this._window(),
            modal: true,
            destroy_with_parent: true,
            default_width: 720,
            default_height: 720,
        });
        const view = new Adw.ToolbarView();
        const header = new Adw.HeaderBar();
        const apply = new Gtk.Button({label: 'Remove Selected', css_classes: ['destructive-action'], sensitive: false});
        header.pack_end(apply);
        view.add_top_bar(header);
        win.set_content(view);

        const page = new Adw.PreferencesPage();
        view.set_content(page);

        // path -> {entry|null, kind, checks}; one pick per file even if it is
        // in several groups, so the same file is never removed twice.
        const picks = new Map();
        const update = () => {
            const n = [...picks.values()].filter(p => p.checks.some(c => c.active)).length;
            apply.sensitive = n > 0;
            apply.label = n ? `Remove Selected (${n})` : 'Remove Selected';
        };
        const pickRow = (group, {entry = null, kind, path, title, subtitle, icon, checked}) => {
            let pick = picks.get(path);
            if (!pick) {
                pick = {entry, kind, path, checks: []};
                picks.set(path, pick);
            }
            const check = new Gtk.CheckButton({active: pick.checks[0]?.active ?? checked, valign: Gtk.Align.CENTER});
            const row = new Adw.ActionRow({title: esc(title), subtitle: esc(subtitle), activatable_widget: check});
            // add_prefix() prepends, so the icon goes in first to end up
            // right of the check box.
            if (icon !== undefined)
                row.add_prefix(iconImage(icon, 24));
            row.add_prefix(check);
            pick.checks.push(check);
            check.connect('toggled', () => {
                for (const c of pick.checks) {
                    if (c !== check && c.active !== check.active)
                        c.active = check.active;
                }
                update();
            });
            group.add(row);
        };
        const describe = e => `${e.id} · ${SOURCE_LABEL[e.source]}${D.isOverride(e) ? ' copy' : ''} · ${e.exec}`;

        let any = false;
        if (d.redundant.length) {
            any = true;
            const g = new Adw.PreferencesGroup({
                title: 'Unneeded Copies',
                description: 'Your copy is identical to the installed file it replaces. Removing it changes nothing in the app grid.',
            });
            for (const e of d.redundant)
                pickRow(g, {entry: e, kind: 'redundant', path: e.path, title: e.name, subtitle: e.path, icon: e.icon, checked: true});
            page.add(g);
        }
        if (d.backups.length) {
            any = true;
            const g = new Adw.PreferencesGroup({
                title: 'Backup Files',
                description: 'Leftover backups in your applications folder. GNOME ignores them.',
            });
            for (const p of d.backups)
                pickRow(g, {kind: 'backup', path: p, title: GLib.path_get_basename(p), subtitle: p, checked: true});
            page.add(g);
        }
        const dupGroups = (list, title, why) => {
            for (const {key, entries} of list) {
                any = true;
                const g = new Adw.PreferencesGroup({title, description: why(key)});
                for (const e of entries)
                    pickRow(g, {entry: e, kind: 'duplicate', path: e.path, title: e.name, subtitle: describe(e), icon: e.icon, checked: false});
                page.add(g);
            }
        };
        dupGroups(d.sameExec, 'Same Command', key => `These launchers run the same command:\n${key}`);
        dupGroups(d.sameName, 'Same Name', key => `The app grid shows several apps named "${key}".`);

        if (!any) {
            page.add(new Adw.PreferencesGroup({
                title: 'Nothing to clean up',
                description: 'No duplicate or leftover launchers were found.',
            }));
        } else {
            page.add(new Adw.PreferencesGroup({
                description: 'Files in your applications folder go to the Trash. System and Flatpak launchers are removed with a Hidden copy instead and can be restored from the list.',
            }));
        }
        update();

        apply.connect('clicked', () => {
            const errors = [];
            for (const p of picks.values()) {
                if (!p.checks.some(c => c.active))
                    continue;
                try {
                    this._applyPick(p);
                } catch (e) {
                    errors.push(`${GLib.path_get_basename(p.path)}: ${e.message}`);
                }
            }
            win.close();
            this.refresh();
            if (errors.length)
                this._error(`Some launchers were not removed:\n${errors.join('\n')}`);
        });

        win.present();
    }

    // The dialog may have stayed open while files changed; every action is
    // re-checked against the disk before it runs.
    _applyPick({entry, kind, path}) {
        if (kind === 'backup') {
            if (!GLib.file_test(path, GLib.FileTest.EXISTS))
                return;
            D.trash(path);
            return;
        }
        if (D.isStale(entry))
            throw new Error('changed since the list was loaded; skipped');
        if (kind === 'redundant') {
            if (!D.sameContent(D.loadKeyFile(entry.path), D.loadKeyFile(entry.shadowed[0])))
                throw new Error('no longer identical to the installed file; skipped');
            D.reset(entry);
            return;
        }
        D.remove(entry);
    }
}
