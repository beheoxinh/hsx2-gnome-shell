// Shell-side entry point to the .desktop editor, shared by the app menu items
// (appsMenuEntry.js) and the App Property dialog, which dash-to-panel also
// opens from the taskbar. It reads the ding schema itself so the taskbar can
// edit launchers even while the desktop module is turned off.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';

import * as D from './desktopFiles.js';

const HERE = Gio.File.new_for_uri(import.meta.url).get_parent();
const LAUNCHER = HERE.get_child('editDesktop.js').get_path();
const SCHEMA_DIR = HERE.get_parent().get_child('schemas').get_path();

function _editorMode() {
    try {
        const source = Gio.SettingsSchemaSource.new_from_directory(
            SCHEMA_DIR, Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup('org.gnome.shell.extensions.ding', false);
        return new Gio.Settings({settings_schema: schema}).get_string(D.EDITOR_KEY);
    } catch (e) {
        console.warn(`[DING] Edit Desktop: cannot read ${D.EDITOR_KEY}: ${e.message}`);
        return D.Editor.BUILTIN;
    }
}

// False means "fall back to the built-in editor".
function _openInTextEditor(path) {
    const editor = D.defaultTextEditor();
    if (!editor) {
        Main.notify('Edit Desktop', 'No default text editor is set; using the built-in editor.');
        return false;
    }
    try {
        const target = D.ensureWritable(path);
        editor.launch([Gio.File.new_for_path(target)], global.create_app_launch_context(0, -1));
    } catch (e) {
        Main.notifyError('Edit Desktop', `Cannot open ${path}: ${e.message}`);
    }
    return true;
}

function _spawnEditor(title, path) {
    const gjs = GLib.find_program_in_path('gjs');
    if (!gjs) {
        Main.notifyError(title, 'gjs is not installed.');
        return;
    }
    Util.spawn([gjs, '-m', LAUNCHER, path]);
}

/** Open `path` in the editor chosen in Apps Modify (built-in or default text editor). */
export function editDesktopFile(path) {
    const current = path && D.resolvePath(path);
    if (!current) {
        Main.notifyError('Edit Desktop', path
            ? `${path} no longer exists. Log out and back in if the app still points to it.`
            : 'This app has no .desktop file.');
        return;
    }
    Main.overview.hide();
    if (_editorMode() === D.Editor.TEXT_EDITOR && _openInTextEditor(current))
        return;
    _spawnEditor('Edit Desktop', current);
}

function _cmdline(pid) {
    try {
        const [, bytes] = GLib.file_get_contents(`/proc/${pid}/cmdline`);
        const argv = new TextDecoder().decode(bytes).split('\0').filter(Boolean);
        if (argv.length && !argv[0].startsWith('/'))
            argv[0] = GLib.find_program_in_path(argv[0]) ?? GLib.file_read_link(`/proc/${pid}/exe`);
        return argv;
    } catch {
        return [];
    }
}

function _iconFor(names) {
    const theme = new St.IconTheme();
    return names.find(n => n && theme.has_icon(n)) ?? '';
}

/** True for a running program the shell knows only by its windows. */
export function needsDesktopFile(app) {
    return !app?.get_app_info() && app?.get_windows().length > 0;
}

/**
 * "Create Desktop": open the built-in editor on a new launcher prefilled from
 * the app's window and process. Always the built-in editor, since a text
 * editor cannot choose the new file's name.
 */
export function createDesktopFor(app) {
    const win = app.get_windows()[0];
    if (!win) {
        Main.notifyError('Create Desktop', 'The app has no window to read from.');
        return;
    }
    const pid = win.get_pid() > 0 ? win.get_pid() : app.get_pids()[0];
    const wmClass = win.get_wm_class() || win.get_wm_class_instance() || '';
    const text = D.windowTemplate({
        name: app.get_name() || win.get_title(),
        argv: pid ? _cmdline(pid) : [],
        wmClass,
        icon: _iconFor([wmClass.toLowerCase(), win.get_wm_class_instance()?.toLowerCase(), win.get_gtk_application_id()]),
        sandboxId: win.get_sandboxed_app_id() ?? '',
    });
    try {
        GLib.mkdir_with_parents(D.templateDir(), 0o700);
        const path = GLib.build_filenamev([D.templateDir(), `${GLib.uuid_string_random()}.desktop`]);
        GLib.file_set_contents(path, text);
        Main.overview.hide();
        _spawnEditor('Create Desktop', path);
    } catch (e) {
        Main.notifyError('Create Desktop', e.message);
    }
}
