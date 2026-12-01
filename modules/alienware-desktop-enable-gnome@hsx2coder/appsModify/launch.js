// Shell-side entry point to the .desktop editor, shared by the app menu items
// (appsMenuEntry.js) and the App Property dialog, which dash-to-panel also
// opens from the taskbar. It reads the ding schema itself so the taskbar can
// edit launchers even while the desktop module is turned off.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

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

/** Open `path` in the editor chosen in Apps Modify (built-in or default text editor). */
export function editDesktopFile(path) {
    if (!path) {
        Main.notifyError('Edit Desktop', 'This app has no .desktop file.');
        return;
    }
    Main.overview.hide();
    if (_editorMode() === D.Editor.TEXT_EDITOR && _openInTextEditor(path))
        return;
    const gjs = GLib.find_program_in_path('gjs');
    if (!gjs) {
        Main.notifyError('Edit Desktop', 'gjs is not installed.');
        return;
    }
    Util.spawn([gjs, '-m', LAUNCHER, path]);
}
