// Shared application and command choosers for every preferences page.
//
// AppPicker   — searchable popover of installed apps (and optionally hidden
//               launchers and programs on $PATH). It hands back the value the
//               caller stores: desktop id, id without ".desktop", window
//               class, display name or command line.
// attachCommandTools / createCommandRow
//             — a command entry with a status icon (program found or not),
//               the app/program picker and a "choose a file" button.
// AppListEditor
//             — a list of apps kept in a setting (exclusions, hidden apps):
//               rows with the app's icon and name, a remove button, an
//               "Add" picker and free text for apps that are not installed.
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {SearchListPopover, attachPopover} from './searchList.js';
import {chooseFile} from './pathPicker.js';

let DesktopAppInfo = null;
try {
    DesktopAppInfo = (await import('gi://GioUnix')).default.DesktopAppInfo;
} catch {
    DesktopAppInfo = Gio.DesktopAppInfo;
}

// ── Catalogues ──

let appCache = null;
let appMonitor = null;
let programCache = null;
let programTime = 0;

function call(fn) {
    try {
        return fn() ?? null;
    } catch {
        return null;
    }
}

function describe(app) {
    const id = app.get_id() ?? '';
    const base = id.replace(/\.desktop$/, '');
    const name = app.get_display_name() || app.get_name() || base;
    const wmClass = call(() => app.get_startup_wm_class());
    const generic = call(() => app.get_generic_name()) ?? '';
    const keywords = call(() => app.get_keywords()) ?? [];
    const categories = call(() => app.get_categories()) ?? '';
    const exec = app.get_executable() ?? '';
    return {
        app, id, base, name, wmClass, exec,
        description: app.get_description() ?? '',
        hidden: !app.should_show(),
        keys: [generic, keywords.join(' '), categories, exec, wmClass ?? ''].join(' '),
    };
}

/** Every installed app, sorted by name. Cached until the app list changes. */
export function listApps() {
    if (!appMonitor) {
        appMonitor = Gio.AppInfoMonitor.get();
        appMonitor.connect('changed', () => {
            appCache = null;
        });
    }
    if (!appCache) {
        appCache = Gio.AppInfo.get_all()
            .filter(a => a.get_id())
            .map(describe)
            .sort((a, b) => a.name.localeCompare(b.name));
    }
    return appCache;
}

/** Executables on $PATH as [{name, path}], cached for a minute. */
export function listPrograms() {
    if (programCache && GLib.get_monotonic_time() - programTime < 60e6)
        return programCache;
    const seen = new Map();
    for (const dir of (GLib.getenv('PATH') ?? '/usr/bin').split(':')) {
        if (!dir)
            continue;
        let en;
        try {
            en = Gio.File.new_for_path(dir).enumerate_children(
                'standard::name,standard::type,access::can-execute', Gio.FileQueryInfoFlags.NONE, null);
        } catch {
            continue;
        }
        let info;
        while ((info = en.next_file(null))) {
            const name = info.get_name();
            if (seen.has(name) || info.get_file_type() === Gio.FileType.DIRECTORY)
                continue;
            if (info.get_attribute_boolean('access::can-execute'))
                seen.set(name, GLib.build_filenamev([dir, name]));
        }
        en.close(null);
    }
    programCache = [...seen].sort((a, b) => a[0].localeCompare(b[0])).map(([name, path]) => ({name, path}));
    programTime = GLib.get_monotonic_time();
    return programCache;
}

// ── Values ──

/** Command line of an app without field codes (%U, %f, …) or flatpak markers. */
export function commandOf(app) {
    return (app.get_commandline() ?? '')
        .replace(/@@[a-z]?/g, '')
        .replace(/(^|\s)%[a-zA-Z]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * The value an app stands for in a setting.
 *
 * @param {object} entry - from listApps()
 * @param {'id'|'base'|'wmclass'|'name'|'command'|'exec'} kind
 */
export function appValue(entry, kind) {
    switch (kind) {
    case 'id': return entry.id;
    case 'base': return entry.base;
    case 'wmclass': return entry.wmClass || entry.base;
    case 'name': return entry.name;
    case 'exec': return entry.app.get_commandline() ?? '';
    default: return commandOf(entry.app);
    }
}

/** Find the installed app a stored value refers to (id, class, name …). */
export function findApp(value) {
    const v = String(value ?? '').trim();
    if (!v)
        return null;
    const apps = listApps();
    const lower = v.toLowerCase();
    const exact = apps.find(e => e.id === v || e.base === v);
    if (exact)
        return exact;
    const tests = [
        e => e.id.toLowerCase() === lower || e.base.toLowerCase() === lower,
        e => e.wmClass?.toLowerCase() === lower,
        e => e.base.toLowerCase().split('.').pop() === lower,
        e => e.name.toLowerCase() === lower,
    ];
    for (const t of tests) {
        const hit = apps.find(t);
        if (hit)
            return hit;
    }
    try {
        const info = DesktopAppInfo.new(v.endsWith('.desktop') ? v : `${v}.desktop`);
        if (info)
            return describe(info);
    } catch {}
    return null;
}

/** First program word of a command line (skips "env" and VAR=value). */
export function programOf(command) {
    const words = String(command ?? '').trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    let i = 0;
    if (words[i] === 'env')
        i++;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))
        i++;
    const w = words[i] ?? '';
    return w.replace(/^["']|["']$/g, '');
}

/**
 * Where the program of a command line lives.
 *
 * @returns {{state: 'empty'|'ok'|'missing'|'not-executable', program: string, path: string|null, app: object|null}}
 */
export function resolveCommand(command) {
    const program = programOf(command);
    if (!program)
        return {state: 'empty', program, path: null, app: null};
    let path;
    if (program.includes('/')) {
        path = program.startsWith('~/') ? GLib.build_filenamev([GLib.get_home_dir(), program.slice(2)]) : program;
        if (!GLib.file_test(path, GLib.FileTest.EXISTS))
            return {state: 'missing', program, path, app: null};
        if (!GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE) || GLib.file_test(path, GLib.FileTest.IS_DIR))
            return {state: 'not-executable', program, path, app: null};
    } else {
        path = GLib.find_program_in_path(program);
        if (!path)
            return {state: 'missing', program, path: null, app: null};
    }
    const base = GLib.path_get_basename(program);
    const app = listApps().find(e => !e.hidden && e.exec && GLib.path_get_basename(e.exec) === base) ?? null;
    return {state: 'ok', program, path, app};
}

// ── Picker ──

export class AppPicker {
    /**
     * @param {object} p
     * @param {(value: string, entry: object|null) => void} p.onPick
     * @param {'id'|'base'|'wmclass'|'name'|'command'|'exec'} [p.kind]
     * @param {boolean} [p.programs] - add a tab of programs on $PATH
     * @param {boolean} [p.hidden] - add a tab of launchers hidden from the app grid
     * @param {(value: string) => boolean} [p.isAdded] - marks values already in a list
     * @param {() => string} [p.getCurrent] - value shown with a check mark
     * @param {(text: string) => void} [p.onCustom] - Enter with no match
     * @param {string} [p.tooltip]
     * @param {string} [p.iconName]
     * @param {string} [p.label]
     */
    constructor({onPick, kind = 'id', programs = false, hidden = false, isAdded = null, getCurrent = null,
        onCustom = null, tooltip = 'Choose Application', iconName = 'view-app-grid-symbolic', label = null}) {
        this._kind = kind;
        this._isAdded = isAdded;
        const tabs = [{id: 'apps', label: 'Apps', tooltip: 'Apps shown in the app grid', items: () => this._appItems(false)}];
        if (hidden)
            tabs.push({id: 'hidden', label: 'Hidden', tooltip: 'Launchers hidden from the app grid (settings panels, helpers)', items: () => this._appItems(true)});
        if (programs)
            tabs.push({id: 'programs', label: 'Programs', tooltip: 'Executables on $PATH', items: () => this._programItems()});
        this.list = new SearchListPopover({
            tabs,
            noun: 'items',
            placeholder: programs ? 'Search apps or programs' : 'Search apps',
            emptyTitle: 'No Apps Found',
            iconSize: 32,
            current: getCurrent,
            onCustom,
            customHint: onCustom ? 'Press Enter to use the text as typed.' : null,
            onPick: it => onPick(it.id, it.data ?? null),
        });
        this.button = new Gtk.MenuButton({
            icon_name: label ? null : iconName,
            label,
            tooltip_text: tooltip,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            popover: this.list.popover,
        });
    }

    get popover() {
        return this.list.popover;
    }

    /** Use a plain button (e.g. from a .ui file) to open the picker. */
    attachTo(button) {
        // The popover starts out owned by our own MenuButton; release it first.
        if (this.button instanceof Gtk.MenuButton && this.button.popover === this.list.popover)
            this.button.popover = null;
        this.button = button;
        attachPopover(button, this.list.popover);
        return this;
    }

    _appItems(hidden) {
        return listApps().filter(e => e.hidden === hidden).map(e => {
            const value = appValue(e, this._kind);
            const added = this._isAdded?.(value) ?? false;
            let subtitle;
            if (this._kind === 'command' || this._kind === 'exec')
                subtitle = value;
            else if (this._kind === 'wmclass' && e.wmClass)
                subtitle = `${e.id} · class ${e.wmClass}`;
            else
                subtitle = e.id;
            return {
                id: value,
                title: e.name,
                subtitle,
                icon: e.app.get_icon() ?? 'application-x-executable',
                keys: `${e.id} ${e.keys} ${e.description}`,
                tooltip: [e.name, e.description, e.id].filter(Boolean).join('\n'),
                disabled: added,
                note: added ? 'Added' : null,
                data: e,
            };
        });
    }

    _programItems() {
        return listPrograms().map(p => {
            const added = this._isAdded?.(p.name) ?? false;
            return {
                id: p.name,
                title: p.name,
                subtitle: p.path,
                icon: 'application-x-executable-symbolic',
                disabled: added,
                note: added ? 'Added' : null,
                data: null,
            };
        });
    }
}

// ── Command rows ──

function setCommandStatus(image, row, command) {
    const r = resolveCommand(command);
    image.remove_css_class('alienware-path-missing');
    image.remove_css_class('dim-label');
    row.remove_css_class('warning');
    if (r.state === 'empty') {
        image.icon_name = 'utilities-terminal-symbolic';
        image.add_css_class('dim-label');
        image.tooltip_text = 'No command';
    } else if (r.state === 'ok') {
        if (r.app)
            image.gicon = r.app.app.get_icon();
        else
            image.icon_name = 'application-x-executable-symbolic';
        image.tooltip_text = r.app ? `${r.app.name}\n${r.path}` : r.path;
    } else {
        image.icon_name = 'dialog-warning-symbolic';
        image.add_css_class('alienware-path-missing');
        row.add_css_class('warning');
        image.tooltip_text = r.state === 'missing'
            ? `"${r.program}" was not found${r.program.includes('/') ? '' : ' on $PATH'}`
            : `"${r.program}" is not an executable file`;
    }
    return r;
}

/** Replace the program word of a command line, keeping its arguments. */
export function replaceProgram(command, program) {
    const quoted = /\s/.test(program) ? `"${program}"` : program;
    const text = String(command ?? '').trim();
    const prog = programOf(text);
    if (!prog)
        return quoted;
    const at = text.indexOf(prog.includes(' ') ? `"${prog}"` : prog);
    if (at < 0)
        return quoted;
    const len = prog.includes(' ') ? prog.length + 2 : prog.length;
    return text.slice(0, at) + quoted + text.slice(at + len);
}

/**
 * Add command tools to an existing Adw.EntryRow: status icon in front, then
 * app/program picker, file chooser and clear button behind.
 *
 * @param {Adw.EntryRow} row
 * @param {object} [p]
 * @param {'command'|'exec'} [p.kind] - what an app contributes ('exec' keeps %U)
 * @param {(row: Adw.EntryRow, value: string, entry: object|null) => void} [p.onPickApp] - replaces setting the text (entry is null for a program)
 * @param {(row: Adw.EntryRow, path: string) => void} [p.onPickFile] - replaces the default (swap the program word)
 * @param {boolean} [p.programs]
 * @param {boolean} [p.browse]
 * @param {boolean} [p.clearable]
 * @param {boolean} [p.status]
 * @returns {{picker: AppPicker, update: () => void, status: Gtk.Image|null}}
 */
export function attachCommandTools(row, {kind = 'command', onPickApp = null, onPickFile = null,
    programs = true, browse = true, clearable = false, status = true} = {}) {
    let image = null;
    if (status) {
        image = new Gtk.Image({pixel_size: 24, valign: Gtk.Align.CENTER});
        row.add_prefix(image);
    }
    let clear = null;
    if (clearable) {
        clear = new Gtk.Button({icon_name: 'edit-clear-symbolic', tooltip_text: 'Clear', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        clear.connect('clicked', () => {
            row.text = '';
        });
        row.add_suffix(clear);
    }
    const picker = new AppPicker({
        kind,
        programs,
        hidden: true,
        tooltip: programs ? 'Choose an App or Program' : 'Choose an App',
        getCurrent: () => row.text.trim(),
        onPick: (value, entry) => {
            if (onPickApp)
                onPickApp(row, value, entry);
            else
                row.text = value;
        },
    });
    row.add_suffix(picker.button);
    if (browse) {
        const file = new Gtk.Button({icon_name: 'document-open-symbolic', tooltip_text: 'Choose a Program File', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        file.connect('clicked', async () => {
            const current = resolveCommand(row.text);
            const path = await chooseFile(row, {mode: 'program', title: 'Choose a Program', current: current.path ?? ''});
            if (!path)
                return;
            if (onPickFile)
                onPickFile(row, path);
            else
                row.text = replaceProgram(row.text, path);
        });
        row.add_suffix(file);
    }
    const update = () => {
        if (image)
            setCommandStatus(image, row, row.text);
        if (clear)
            clear.visible = row.text.length > 0;
    };
    row.connect('changed', update);
    update();
    return {picker, update, status: image};
}

/**
 * A command entry row (see attachCommandTools).
 *
 * @param {object} p
 * @param {string} p.title
 * @param {string} [p.text]
 * @param {(value: string) => void} [p.onChanged]
 * @returns {Adw.EntryRow} with `.tools`
 */
export function createCommandRow({title, text = '', onChanged = null, ...opts}) {
    const row = new Adw.EntryRow({title, text: text ?? '', use_markup: false});
    row.tools = attachCommandTools(row, opts);
    if (onChanged)
        row.connect('changed', () => onChanged(row.text.trim()));
    return row;
}

// ── App lists ──

export class AppListEditor {
    /**
     * @param {object} p
     * @param {Adw.PreferencesGroup|Gtk.ListBox} p.container - rows go here
     * @param {() => string[]} p.get
     * @param {(values: string[]) => void} p.set
     * @param {'id'|'base'|'wmclass'|'name'} [p.kind] - value stored for a picked app
     * @param {Gtk.Button} [p.addButton] - existing button to open the picker from
     * @param {boolean} [p.manual] - offer a row to type a value
     * @param {string} [p.manualTitle]
     * @param {string} [p.emptyTitle]
     * @param {string} [p.emptySubtitle]
     * @param {boolean} [p.hidden] - offer launchers hidden from the app grid
     */
    constructor({container, get, set, kind = 'id', addButton = null, manual = true,
        manualTitle = 'Add by Name', emptyTitle = 'No apps yet', emptySubtitle = 'Use the add button to choose one.',
        hidden = true}) {
        this._container = container;
        this._get = get;
        this._set = set;
        this._kind = kind;
        this._rows = [];
        this._emptyTitle = emptyTitle;
        this._emptySubtitle = emptySubtitle;

        this.picker = new AppPicker({
            kind,
            hidden,
            tooltip: 'Add an App',
            iconName: 'list-add-symbolic',
            isAdded: v => this._has(v),
            onPick: v => this.add(v),
        });
        if (addButton)
            this.picker.attachTo(addButton);
        else if (container instanceof Adw.PreferencesGroup)
            container.set_header_suffix(this.picker.button);

        if (manual) {
            this._manual = new Adw.EntryRow({title: manualTitle, show_apply_button: true, use_markup: false});
            this._manual.connect('apply', () => {
                const v = this._manual.text.trim();
                if (v) {
                    this.add(v);
                    this._manual.text = '';
                }
            });
            if (!addButton && !(container instanceof Adw.PreferencesGroup))
                this._manual.add_suffix(this.picker.button);
            this._append(this._manual);
        }
        this.reload();
    }

    _append(row) {
        if (this._container.add)
            this._container.add(row);
        else
            this._container.append(row);
    }

    _has(v) {
        const lower = v.toLowerCase();
        return this._get().some(x => x.toLowerCase() === lower);
    }

    add(value) {
        const v = value.trim();
        if (!v || this._has(v))
            return;
        this._set([...this._get(), v]);
        this.reload();
    }

    remove(value) {
        this._set(this._get().filter(x => x !== value));
        this.reload();
    }

    /** Rebuild the rows from the setting (call it on external changes). */
    reload() {
        for (const r of this._rows)
            this._container.remove(r);
        this._rows = [];
        const values = this._get();
        if (!values.length) {
            const empty = new Adw.ActionRow({title: this._emptyTitle, subtitle: this._emptySubtitle, activatable: false});
            empty.add_prefix(new Gtk.Image({icon_name: 'view-app-grid-symbolic', pixel_size: 24, opacity: 0.5}));
            this._insert(empty);
            return;
        }
        for (const v of values) {
            const app = findApp(v);
            const row = new Adw.ActionRow({
                title: GLib.markup_escape_text(app?.name ?? v, -1),
                subtitle: GLib.markup_escape_text(app ? v : `${v} · no installed app matches`, -1),
                activatable: false,
            });
            const icon = new Gtk.Image({pixel_size: 32, valign: Gtk.Align.CENTER});
            if (app)
                icon.gicon = app.app.get_icon() ?? Gio.ThemedIcon.new('application-x-executable');
            else
                icon.icon_name = 'application-x-executable-symbolic';
            if (!app)
                icon.add_css_class('dim-label');
            row.add_prefix(icon);
            const del = new Gtk.Button({icon_name: 'user-trash-symbolic', tooltip_text: 'Remove', valign: Gtk.Align.CENTER, css_classes: ['flat']});
            del.connect('clicked', () => this.remove(v));
            row.add_suffix(del);
            this._insert(row);
        }
    }

    // Value rows go above the manual-entry row.
    _insert(row) {
        this._append(row);
        this._rows.push(row);
        if (this._manual) {
            this._container.remove(this._manual);
            this._append(this._manual);
        }
    }
}
