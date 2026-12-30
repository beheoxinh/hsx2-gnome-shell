// Places, recently used folders, bookmarks and drives.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';

import {parseBookmarks, serializeBookmarks} from './logic.js';

const bookmarksFile = () => Gio.File.new_for_path(
    GLib.build_filenamev([GLib.get_user_config_dir(), 'gtk-3.0', 'bookmarks']));

function readBookmarks() {
    try {
        const [, bytes] = bookmarksFile().load_contents(null);
        return parseBookmarks(new TextDecoder().decode(bytes));
    } catch {
        return [];
    }
}

/** The same file Files uses, so bookmarks are shared with it. */
function writeBookmarks(list) {
    const file = bookmarksFile();
    GLib.mkdir_with_parents(file.get_parent().get_path(), 0o700);
    file.replace_contents(new TextEncoder().encode(serializeBookmarks(list)),
        null, false, Gio.FileCreateFlags.NONE, null);
}

const XDG_PLACES = [
    [GLib.UserDirectory.DIRECTORY_DESKTOP, 'user-desktop-symbolic'],
    [GLib.UserDirectory.DIRECTORY_DOCUMENTS, 'folder-documents-symbolic'],
    [GLib.UserDirectory.DIRECTORY_DOWNLOAD, 'folder-download-symbolic'],
    [GLib.UserDirectory.DIRECTORY_MUSIC, 'folder-music-symbolic'],
    [GLib.UserDirectory.DIRECTORY_PICTURES, 'folder-pictures-symbolic'],
    [GLib.UserDirectory.DIRECTORY_VIDEOS, 'folder-videos-symbolic'],
];

export class Sidebar {
    /**
     * @param {object} handlers - open(path), recent(), mountOperation()
     * @param {string[]} recentFolders - folders used lately in this picker
     * @param {object} options - recent: offer recent files (only when opening)
     */
    constructor(handlers, recentFolders, {recent}) {
        this._showRecent = recent;
        this._handlers = handlers;
        this._recentFolders = recentFolders;
        this._cancellable = new Gio.Cancellable();
        this.list = new Gtk.ListBox({css_classes: ['navigation-sidebar']});
        this.list.set_header_func((row, before) => {
            row.set_header(before && before.section !== row.section
                ? new Gtk.Separator() : null);
        });
        this.list.connect('row-activated', (_list, row) => row.activateRow());
        this.widget = new Gtk.ScrolledWindow({
            child: this.list, hscrollbar_policy: Gtk.PolicyType.NEVER, width_request: 190,
        });

        this._monitor = Gio.VolumeMonitor.get();
        this._monitorIds = ['mount-added', 'mount-removed', 'volume-added', 'volume-removed']
            .map(signal => this._monitor.connect(signal, () => this.rebuild()));
        this.rebuild();
    }

    destroy() {
        this._cancellable.cancel();
        this._monitorIds.forEach(id => this._monitor.disconnect(id));
        this._monitorIds = [];
    }

    _row(section, iconName, label, activate, {path = null, button = null} = {}) {
        const box = new Gtk.Box({spacing: 10});
        box.append(new Gtk.Image({icon_name: iconName}));
        box.append(new Gtk.Label({
            label, xalign: 0, hexpand: true, ellipsize: Pango.EllipsizeMode.MIDDLE,
        }));
        if (button)
            box.append(button);
        const row = new Gtk.ListBoxRow({child: box, tooltip_text: path});
        row.section = section;
        row.path = path;
        row.activateRow = activate;
        this.list.append(row);
    }

    _folderRow(section, iconName, label, path, button) {
        this._row(section, iconName, label, () => this._handlers.open(path), {path, button});
    }

    _smallButton(iconName, tooltip, onClick) {
        const button = new Gtk.Button({
            icon_name: iconName, tooltip_text: tooltip, css_classes: ['flat', 'small-button'],
            valign: Gtk.Align.CENTER,
        });
        button.connect('clicked', onClick);
        return button;
    }

    rebuild() {
        this.list.remove_all();
        const home = GLib.get_home_dir();
        if (this._showRecent) {
            this._row('places', 'document-open-recent-symbolic', 'Recent',
                () => this._handlers.recent());
        }
        this._folderRow('places', 'user-home-symbolic', 'Home', home);
        for (const [directory, icon] of XDG_PLACES) {
            const path = GLib.get_user_special_dir(directory);
            if (path && path !== home && GLib.file_test(path, GLib.FileTest.IS_DIR))
                this._folderRow('places', icon, GLib.filename_display_basename(path), path);
        }

        for (const path of this._recentFolders.slice(0, 4)) {
            if (path !== home && GLib.file_test(path, GLib.FileTest.IS_DIR))
                this._folderRow('used', 'folder-open-symbolic',
                    GLib.filename_display_basename(path), path);
        }

        for (const bookmark of readBookmarks()) {
            const path = Gio.File.new_for_uri(bookmark.uri).get_path();
            if (!path)
                continue;
            this._folderRow('bookmarks', 'user-bookmarks-symbolic',
                bookmark.label ?? GLib.filename_display_basename(path), path,
                this._smallButton('window-close-symbolic', 'Remove bookmark',
                    () => this.toggleBookmark(path)));
        }

        this._folderRow('devices', 'drive-harddisk-symbolic', 'Computer', '/');
        const mounts = this._monitor.get_mounts().filter(mount => !mount.is_shadowed());
        for (const mount of mounts) {
            const path = mount.get_root().get_path();
            if (path)
                this._folderRow('devices', 'drive-removable-media-symbolic',
                    mount.get_name(), path);
        }
        for (const volume of this._monitor.get_volumes()) {
            if (volume.get_mount() || !volume.can_mount())
                continue;
            this._row('devices', 'drive-harddisk-symbolic', volume.get_name(),
                () => this._mount(volume));
        }
    }

    _mount(volume) {
        volume.mount(Gio.MountMountFlags.NONE, this._handlers.mountOperation(),
            this._cancellable, (source, result) => {
                try {
                    source.mount_finish(result);
                    const path = source.get_mount()?.get_root().get_path();
                    if (path)
                        this._handlers.open(path);
                } catch (error) {
                    if (!this._cancellable.is_cancelled())
                        this._handlers.error(error.message);
                }
            });
    }

    toggleBookmark(path) {
        const uri = GLib.filename_to_uri(path, null);
        const list = readBookmarks();
        const kept = list.filter(b => b.uri !== uri);
        if (kept.length === list.length)
            kept.push({uri, label: null});
        try {
            writeBookmarks(kept);
        } catch (error) {
            this._handlers.error(error.message);
        }
        this.rebuild();
        return kept.length > list.length;
    }

    /** Highlight the row of the folder being shown. */
    select(path) {
        let found = null;
        for (let i = 0; ; i++) {
            const row = this.list.get_row_at_index(i);
            if (!row)
                break;
            if (path && row.path === path) {
                found = row;
                break;
            }
        }
        if (found)
            this.list.select_row(found);
        else
            this.list.unselect_all();
    }
}
