// "App Property" dialog. One implementation for the taskbar menu
// (dash-to-panel) and the app grid / dash menu (appsMenuEntry.js), so both
// show the same facts and edit the .desktop file with the same editor.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import * as D from './desktopFiles.js';
import {createDesktopFor, editDesktopFile, needsDesktopFile} from './launch.js';

const NA = 'N/A';

const SOURCE_LABEL = {
    [D.Source.USER]: 'User',
    [D.Source.SYSTEM]: 'System',
    [D.Source.FLATPAK]: 'Flatpak',
    [D.Source.SNAP]: 'Snap',
};

function _string(info, key) {
    try {
        return info?.get_string(key) ?? null;
    } catch {
        return null;
    }
}

function _formatSize(bytes) {
    if (!(bytes > 0))
        return NA;
    const units = [['GB', 1 << 30], ['MB', 1 << 20], ['KB', 1 << 10]];
    for (const [unit, size] of units) {
        if (bytes >= size)
            return `${(bytes / size).toFixed(1)} ${unit}`;
    }
    return `${bytes} B`;
}

// The system file a user copy replaces; same lookup order as scan().
function _shadowedBy(path) {
    const id = D.desktopIdFor(path);
    for (const dir of D.appDirs().slice(1)) {
        const p = GLib.build_filenamev([dir, id]);
        if (GLib.file_test(p, GLib.FileTest.EXISTS))
            return p;
    }
    return null;
}

/** Everything the dialog shows, as [label, value] pairs plus the file to edit. */
export function collectAppProperty(app) {
    const info = app.get_app_info();
    const windows = app.get_windows();
    const desktopFile = info?.get_filename() ?? null;

    // Exec's first word, resolved like the launcher would (relative names
    // go through PATH), rather than split(' ') on the raw command line.
    const exe = info?.get_executable() || null;
    const binary = exe && (exe.startsWith('/') ? exe : GLib.find_program_in_path(exe));
    const source = desktopFile ? D.sourceOf(desktopFile) : null;

    let location = NA;
    if (source === D.Source.FLATPAK)
        location = `Flatpak${_string(info, 'X-Flatpak') ? ` (${_string(info, 'X-Flatpak')})` : ''}`;
    else if (source === D.Source.SNAP || binary?.startsWith('/snap/'))
        location = 'Snap';
    else if (binary?.startsWith('/usr/'))
        location = 'System (/usr)';
    else if (binary?.startsWith('/opt/'))
        location = binary.split('/').slice(0, 3).join('/');
    else if (binary)
        location = GLib.path_get_dirname(binary);

    // For Flatpak/Snap the binary is the sandbox runner, not the app.
    let size = NA;
    if (binary && location !== 'Snap' && source !== D.Source.FLATPAK) {
        try {
            const fi = Gio.File.new_for_path(binary).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
            size = _formatSize(fi.get_size());
        } catch {}
    }

    let origin = NA;
    if (source) {
        origin = SOURCE_LABEL[source];
        const original = source === D.Source.USER ? _shadowedBy(desktopFile) : null;
        if (original)
            origin += ` copy, replaces ${original}`;
    }

    const pids = app.get_pids();
    // "Version=" in a .desktop file is the spec version (1.0, 1.5), not the
    // app's, so only the AppStream version counts.
    const rows = [
        ['App ID', app.get_id() || NA],
        ['WM_CLASS', windows[0]?.get_wm_class() || _string(info, 'StartupWMClass') || NA],
        ['WM_CLASS Instance', windows[0]?.get_wm_class_instance() || NA],
        ['Desktop File', desktopFile ?? NA],
        ['Launcher Source', origin],
        ['Exec', info?.get_commandline() || NA],
        ['Install Location', location],
        ['Binary Size', size],
        ['Version', _string(info, 'X-AppStream-Version') || NA],
        ['PID(s)', pids.length ? pids.join(', ') : NA],
        ['Windows', `${windows.length}`],
    ];
    return {
        name: app.get_name() || NA,
        description: info?.get_description() || '',
        desktopFile,
        rows,
    };
}

function _copy(text) {
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
}

function _copyButton(value) {
    const icon = new St.Icon({icon_name: 'edit-copy-symbolic', icon_size: 14, style: 'color: #888;'});
    const btn = new St.Button({
        child: icon,
        y_align: Clutter.ActorAlign.CENTER,
        accessible_name: 'Copy',
        style: 'padding: 2px 4px; background: none; border: none;',
    });
    let resetId = 0;
    btn.connect('clicked', () => {
        _copy(value);
        icon.style = 'color: #6f8;';
        if (resetId)
            GLib.source_remove(resetId);
        resetId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            resetId = 0;
            icon.style = 'color: #888;';
            return GLib.SOURCE_REMOVE;
        });
    });
    // The dialog can close inside the 800 ms window.
    btn.connect('destroy', () => {
        if (resetId)
            GLib.source_remove(resetId);
        resetId = 0;
    });
    return btn;
}

export function showAppProperty(app) {
    const p = collectAppProperty(app);
    const dialog = new ModalDialog.ModalDialog({destroyOnClose: true});

    const title = new St.BoxLayout({style: 'spacing: 12px; margin-bottom: 8px;'});
    const icon = app.create_icon_texture(48);
    if (icon)
        title.add_child(icon);
    const titleText = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER});
    titleText.add_child(new St.Label({text: p.name, style: 'font-size: 17px; font-weight: bold;'}));
    if (p.description) {
        const desc = new St.Label({text: p.description, style: 'font-size: 11px; color: #aaa;'});
        desc.clutter_text.line_wrap = true;
        titleText.add_child(desc);
    }
    title.add_child(titleText);
    dialog.contentLayout.add_child(title);

    dialog.contentLayout.add_child(new St.Widget({
        style: 'background-color: rgba(255,255,255,0.12); min-height: 1px; margin: 8px 0;',
        x_expand: true,
    }));

    const edit = () => {
        dialog.close();
        editDesktopFile(p.desktopFile);
    };
    const canCreate = !p.desktopFile && needsDesktopFile(app);
    const create = () => {
        dialog.close();
        createDesktopFor(app);
    };

    const grid = new St.BoxLayout({vertical: true, style: 'spacing: 4px;', x_expand: true});
    for (const [label, value] of p.rows) {
        const row = new St.BoxLayout({style: 'spacing: 8px;', x_expand: true});
        row.add_child(_copyButton(value));
        row.add_child(new St.Label({
            text: label,
            style: 'font-size: 12px; color: #999; min-width: 125px;',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const val = new St.Label({text: value, style: 'font-size: 12px;', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        val.clutter_text.line_wrap = true;
        row.add_child(val);
        if (label === 'Desktop File' && (p.desktopFile || canCreate)) {
            const btn = new St.Button({
                label: p.desktopFile ? 'Edit' : 'Create',
                y_align: Clutter.ActorAlign.CENTER,
                style: 'font-size: 11px; color: #8af; padding: 2px 10px; background-color: rgba(136,170,255,0.15); border-radius: 0;',
            });
            btn.connect('clicked', p.desktopFile ? edit : create);
            row.add_child(btn);
        }
        grid.add_child(row);
    }
    dialog.contentLayout.add_child(grid);

    dialog.setButtons([
        {
            label: 'Copy All',
            action: () => _copy([`App: ${p.name}`, ...p.rows.map(([l, v]) => `${l}: ${v}`)].join('\n')),
        },
        ...canCreate ? [{label: 'Create Desktop', action: create}] : [],
        {
            label: 'Close',
            action: () => dialog.close(),
            key: Clutter.KEY_Escape,
            default: true,
        },
    ]);
    dialog.open();
}
