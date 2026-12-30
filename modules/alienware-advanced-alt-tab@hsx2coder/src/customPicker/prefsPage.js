/**
 * The "Custom Picker" preferences page: the portal file picker of
 * lib/filePicker. Whether it is on is not a setting but what
 * tools/portal-picker/picker-ctl.sh has installed, so the switches show and
 * change that. The other rows are settings the picker reads for each dialog.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {choiceDropDown, follow, numberRow, switchRow} from '../windowFx/prefsRows.js';

const [HERE] = GLib.filename_from_uri(import.meta.url);
const CTL = GLib.canonicalize_filename('../../../../../tools/portal-picker/picker-ctl.sh', HERE);
const STATE_DIR = GLib.build_filenamev([GLib.get_user_state_dir(), 'hsx2-picker']);
const LOG = GLib.build_filenamev([STATE_DIR, 'requests.log']);

const CHOICE_WIDTH = 210;

/** [keys, what they do]: as bound in lib/filePicker/window.js */
const SHORTCUTS = [
    ['Just type', 'Search the folder'],
    ['Ctrl+F', 'Search'],
    ['Ctrl+L, / or ~', 'Type a path, Tab completes'],
    ['Alt+Left, Alt+Right', 'Back, forward (also the mouse side buttons)'],
    ['Alt+Up, Backspace', 'Parent folder'],
    ['Ctrl+1, Ctrl+2', 'List, grid (thumbnails)'],
    ['Ctrl++, Ctrl+-, Ctrl+0, Ctrl+Scroll', 'Resize grid icons and thumbnails'],
    ['Ctrl+H', 'Hidden files'],
    ['Ctrl+P', 'Preview pane'],
    ['Ctrl+D', 'Bookmark this folder (remove bookmarks in Files)'],
    ['Ctrl+Shift+N', 'New folder'],
    ['F2, Delete', 'Rename, move to the trash'],
    ['Ctrl+Shift+C', 'Copy the path'],
    ['Ctrl+V', 'Go to a copied path'],
    ['Ctrl+Shift+T', 'Open a terminal here'],
    ['Ctrl+A', 'Select all'],
    ['Ctrl+Return', 'Accept'],
    ['Escape', 'Close the innermost thing, then the dialog'],
];

function run(argv) {
    return new Promise((resolve, reject) => {
        const process = Gio.Subprocess.new(argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        process.communicate_utf8_async(null, null, (source, result) => {
            try {
                const [, out, err] = source.communicate_utf8_finish(result);
                if (source.get_successful())
                    resolve(out.trim().split('\n'));
                else
                    reject(new Error((err || out).trim()));
            } catch (error) {
                reject(error);
            }
        });
    });
}

const ctl = (...args) => run(['bash', CTL, ...args]);

const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

function logLines() {
    try {
        const [, bytes] = GLib.file_get_contents(LOG);
        return new TextDecoder().decode(bytes).split('\n').filter(Boolean);
    } catch {
        return [];
    }
}

/** Ask the portal for a file dialog, like any app would. */
function openTestDialog(title) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop',
            'org.freedesktop.portal.FileChooser', 'OpenFile',
            new GLib.Variant('(ssa{sv})', ['', title, {}]),
            null, Gio.DBusCallFlags.NONE, 25000, null, (bus, result) => {
                try {
                    bus.call_finish(result);
                    resolve();
                } catch (error) {
                    reject(error);
                }
            });
    });
}

function button(label, clicked) {
    const widget = new Gtk.Button({label, valign: Gtk.Align.CENTER});
    widget.connect('clicked', clicked);
    return widget;
}

function dropDownRow(settings, key, title, subtitle, choices) {
    const row = new Adw.ActionRow({title, subtitle});
    const dropDown = choiceDropDown(settings, key, choices);
    dropDown.width_request = CHOICE_WIDTH;
    dropDown.update_property([Gtk.AccessibleProperty.LABEL], [title]);
    row.add_suffix(dropDown);
    row.activatable_widget = dropDown;
    return row;
}

/** The switches and the state of the installation. */
function installRows(_) {
    const enable = new Adw.SwitchRow({
        title: _('Use the Custom File Picker'),
        subtitle: _('Replaces GNOME\'s dialog for opening and saving files in apps that ask the desktop portal for one'),
        sensitive: false,
    });
    const gtk = new Adw.SwitchRow({
        title: _('GTK Apps Too'),
        subtitle: _('Makes GTK apps that show their own dialog ask the portal. Takes effect at the next login'),
        sensitive: false,
    });
    const status = new Adw.ActionRow({title: _('Status'), subtitle: _('Checking…')});
    const last = new Adw.ActionRow({title: _('Last Request'), use_markup: false});
    // set while the switches are moved to match what is installed
    let showing = false;
    let state = null;

    const showLast = () => {
        const line = logLines().at(-1);
        last.subtitle = line ?? _('The custom picker has not been asked yet');
    };

    const report = error => {
        logError(error, 'custom-picker');
        status.subtitle = error.message;
    };

    const refresh = async () => {
        const [installed, forced, applied] = await ctl('status');
        state = {
            on: installed === 'enabled', broken: installed === 'broken',
            gtk: forced === 'force-gtk on', applied: applied === 'active',
        };
        showing = true;
        enable.active = state.on || state.broken;
        gtk.active = state.gtk;
        showing = false;
        enable.sensitive = true;
        gtk.sensitive = state.on || state.gtk;
        repair.visible = state.broken;
        if (state.broken)
            status.subtitle = _('The installed files are incomplete or point to another place. Press Repair');
        else if (state.on)
            status.subtitle = state.applied ? _('On: apps get the custom picker') : _('On from the next login');
        else
            status.subtitle = state.applied ? _('Off: apps get GNOME\'s dialog') : _('Off from the next login');
        showLast();
    };

    const apply = async (command, ...args) => {
        enable.sensitive = gtk.sensitive = false;
        status.subtitle = _('Applying…');
        let failure = null;
        try {
            await ctl(command, ...args);
        } catch (error) {
            failure = error;
        }
        await refresh();
        if (failure)
            report(failure);
    };

    // The routing is read when the portal service starts: restarting it now
    // also ends what other apps do through it, so the user chooses.
    const ask = command => {
        const dialog = new Adw.AlertDialog({
            heading: command === 'enable' ? _('Turn the Custom Picker On?') : _('Turn the Custom Picker Off?'),
            body: _('Applying now restarts the desktop portal. Screen sharing, screen recording and other things apps are doing through it stop.'),
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('later', _('At Next Login'));
        dialog.add_response('now', _('Apply Now'));
        dialog.default_response = 'later';
        dialog.close_response = 'cancel';
        dialog.set_response_appearance('now', Adw.ResponseAppearance.SUGGESTED);
        dialog.connect('response', (_dialog, response) => {
            if (response === 'now')
                apply(command).catch(report);
            else if (response === 'later')
                apply(command, '--later').catch(report);
            else
                refresh().catch(report);
        });
        dialog.present(enable.get_root());
    };

    enable.connect('notify::active', () => {
        if (!showing)
            ask(enable.active ? 'enable' : 'disable');
    });
    gtk.connect('notify::active', () => {
        if (!showing)
            apply('force-gtk', gtk.active ? 'on' : 'off').catch(report);
    });

    const repair = button(_('Repair'), () => ask('enable'));
    repair.visible = false;
    const test = button(_('Test'), async () => {
        test.sensitive = false;
        try {
            const before = logLines().length;
            status.subtitle = _('Opening a test dialog…');
            await openTestDialog(_('Custom Picker Test'));
            // the picker logs a request as soon as it serves one
            for (let i = 0; i < 20 && logLines().length === before; i++)
                await wait(250);
            status.subtitle = logLines().length > before
                ? _('Working: the test dialog is the custom picker')
                : _('The test dialog is GNOME\'s: the custom picker was not asked');
            showLast();
        } catch (error) {
            report(error);
        }
        test.sensitive = true;
    });
    status.add_suffix(repair);
    status.add_suffix(test);

    return {rows: [enable, gtk, status, last], refresh: () => refresh().catch(report), showLast};
}

function startRows(settings, _) {
    const where = dropDownRow(settings, 'start-in', _('Open In'),
        _('A folder the app asks for always comes first'), [
            {id: 'last', label: _('Last Used Folder')},
            {id: 'home', label: _('Home Folder')},
            {id: 'fixed', label: _('A Chosen Folder')},
        ]);
    const folder = new Adw.ActionRow({title: _('Chosen Folder'), use_markup: false});
    folder.add_suffix(button(_('Choose…'), () => {
        const dialog = new Gtk.FileDialog({title: _('Chosen Folder'), modal: true});
        dialog.select_folder(folder.get_root(), null, (source, result) => {
            try {
                const path = source.select_folder_finish(result)?.get_path();
                if (path)
                    settings.set_string('start-folder', path);
            } catch {
                // dismissed
            }
        });
    }));
    follow(settings, ['start-in', 'start-folder'], folder, () => {
        folder.visible = settings.get_string('start-in') === 'fixed';
        folder.subtitle = settings.get_string('start-folder') || _('None: the home folder is used');
    });
    return [where, folder];
}

function columnsRow(settings, _) {
    const row = new Adw.ExpanderRow({title: _('List Columns'), subtitle: _('Besides the name')});
    for (const [id, title] of [['size', _('Size')], ['type', _('Type')], ['modified', _('Modified')]]) {
        const toggle = new Adw.SwitchRow({title});
        follow(settings, ['columns'], toggle, () => {
            toggle.active = settings.get_strv('columns').includes(id);
        });
        toggle.connect('notify::active', () => {
            const columns = settings.get_strv('columns').filter(c => c !== id);
            if (toggle.active !== settings.get_strv('columns').includes(id))
                settings.set_strv('columns', toggle.active ? [...columns, id] : columns);
        });
        row.add_row(toggle);
    }
    return row;
}

function historyRow(_, cleared) {
    const row = new Adw.ActionRow({
        title: _('Remembered Folders and Requests'),
        subtitle: _('Where each app was last, recently used folders and the log of which apps asked'),
    });
    row.add_suffix(button(_('Clear'), () => {
        for (const name of ['state.json', 'requests.log'])
            GLib.unlink(GLib.build_filenamev([STATE_DIR, name]));
        cleared();
    }));
    return row;
}

/**
 * @param {Gio.Settings} settings - org.gnome.shell.extensions.custom-picker
 * @param {Function} _ - gettext
 * @returns {Adw.PreferencesPage}
 */
export function buildCustomPickerPage(settings, _) {
    const page = new Adw.PreferencesPage({
        title: _('Custom Picker'),
        icon_name: 'folder-open-symbolic',
    });
    const group = (title, description, rows) => {
        const g = new Adw.PreferencesGroup({title, description});
        rows.forEach(r => g.add(r));
        page.add(g);
    };

    const install = installRows(_);
    group('', null, install.rows);
    // the state may have changed outside this window
    page.connect('map', install.refresh);

    group(_('Opening'), null, [
        ...startRows(settings, _),
        switchRow(settings, 'remember-view', _('Keep Changes Made in the Picker'),
            _('View, sorting, hidden files, preview and window size of the last dialog become these settings')),
        numberRow(settings, 'window-width', _('Window Width'), _('In pixels'), [560, 4000, 20]),
        numberRow(settings, 'window-height', _('Window Height'), _('In pixels'), [360, 3000, 20]),
    ]);

    group(_('Files'), null, [
        dropDownRow(settings, 'view', _('View'), null,
            [{id: 'list', label: _('List')}, {id: 'grid', label: _('Grid')}]),
        dropDownRow(settings, 'sort-column', _('Sort By'), null, [
            {id: 'name', label: _('Name')}, {id: 'size', label: _('Size')},
            {id: 'type', label: _('Type')}, {id: 'modified', label: _('Modified')},
        ]),
        switchRow(settings, 'sort-descending', _('Reverse Order'), _('Newest or largest first')),
        switchRow(settings, 'folders-first', _('Folders Before Files'), null),
        columnsRow(settings, _),
        numberRow(settings, 'grid-icon-size', _('Grid Icon Size'), _('In pixels'), [48, 256, 16]),
        switchRow(settings, 'grid-captions', _('Grid Captions'),
            _('Folder item counts, file sizes and modified dates under icons, synced with Files')),
        switchRow(settings, 'show-hidden', _('Show Hidden Files'), null),
        switchRow(settings, 'show-preview', _('Preview Pane'), null),
        switchRow(settings, 'thumbnails', _('Thumbnails'),
            _('Small pictures of images, videos and documents instead of their icons')),
        switchRow(settings, 'search-subfolders', _('Search in Subfolders'),
            _('Start with "Include subfolders" on')),
    ]);

    group(_('Sidebar'), _('Matches Files: Home, your bookmarks and drives without duplicates.'), [
        switchRow(settings, 'show-recent', _('Recent Files'), _('Only when opening files')),
        switchRow(settings, 'show-recent-folders', _('Recently Used Folders'),
            _('Extra folders not already in your bookmarks')),
    ]);

    group(_('History'), null, [historyRow(_, install.showLast)]);

    const shortcuts = new Adw.ExpanderRow({title: _('Shortcuts in the Picker')});
    for (const [keys, does] of SHORTCUTS)
        shortcuts.add_row(new Adw.ActionRow({title: _(does), subtitle: keys, use_markup: false}));
    group(_('Keyboard'), null, [shortcuts]);
    return page;
}
