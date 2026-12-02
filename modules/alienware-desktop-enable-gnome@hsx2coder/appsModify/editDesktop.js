// Standalone "Edit Desktop" editor, started by the shell's app menu item:
//   gjs -m editDesktop.js /path/to/app.desktop   (no argument: new launcher)
// Single instance: a second call opens another window in the running one.
import 'gi://Gtk?version=4.0';
import 'gi://Adw?version=1';
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import * as D from './desktopFiles.js';
import {openEditor} from './editorWindow.js';

const app = new Adw.Application({
    application_id: 'io.github.hsx2coder.AlienwareDesktopEditor',
    flags: Gio.ApplicationFlags.HANDLES_OPEN,
});

const fail = (what, message) => {
    // No editor window exists to parent an Adw dialog; keep the app
    // alive until this standalone alert is dismissed.
    app.hold();
    new Gtk.AlertDialog({message: 'Cannot open launcher', detail: `${what}\n${message}`})
        .choose(null, null, () => app.release());
};

// A prefilled launcher from the shell ("Create Desktop") is read and
// deleted at once: it is only a hand-over, never the file being edited.
const openTemplate = path => {
    let template;
    try {
        template = D.readText(path);
    } finally {
        GLib.unlink(path);
    }
    openEditor({template, application: app});
};

const open = path => {
    try {
        if (path && D.isTemplatePath(path))
            openTemplate(path);
        else
            openEditor({path, application: app});
    } catch (e) {
        fail(path ?? '', e.message);
    }
};

app.connect('activate', () => open(null));
// A non-local URI has no path; treating it as "no argument" would silently
// open an empty new-launcher form instead.
app.connect('open', (_app, files) => files.forEach(f => {
    const path = f.get_path();
    if (path)
        open(path);
    else
        fail(f.get_uri(), 'Only local .desktop files can be edited.');
}));

// ARGV is gjs' global argument list (without the program name).
// runAsync, not run: the imports use top-level await, so this module body
// runs inside a promise job, and a loop started by run() there never drains
// later promise jobs. Validation and Save then stall until some other JS
// callback happens to run, and the window cannot be closed meanwhile.
await app.runAsync(['editDesktop', ...ARGV]);
