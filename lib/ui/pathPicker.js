// Shared file / folder / path choosers for every preferences page.
//
// chooseFile()       — one promise-based wrapper around Gtk.FileDialog for
//                      open, image, program, folder and save, starting in the
//                      folder of the current value.
// attachPathTools()  — turns an Adw.EntryRow into a path field: type icon
//                      (or image thumbnail) in front, red when the path is
//                      missing, a browse button, a places menu (home folders,
//                      open the containing folder, copy the path) and drag and
//                      drop of a file from the file manager.
// createPathRow()    — the same as a new row.
//
// Paths are stored as typed; "~/" and "$HOME/" are accepted and expanded
// when checked or opened.
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {VIDEO_EXTENSIONS, isVideoPath} from '../liveWallpaper/media.js';
import {SearchListPopover, installPickerCss} from './searchList.js';

/** Expand "~/", "$HOME/" and file:// URIs to an absolute path. */
export function expandPath(value) {
    const v = String(value ?? '').trim();
    if (v.startsWith('file://'))
        return Gio.File.new_for_uri(v).get_path() ?? v;
    if (v === '~' || v === '$HOME')
        return GLib.get_home_dir();
    if (v.startsWith('~/') || v.startsWith('$HOME/'))
        return GLib.build_filenamev([GLib.get_home_dir(), v.substring(v.indexOf('/') + 1)]);
    return v;
}

/** Show a path under the home folder as "~/…". */
export function contractPath(path) {
    const home = GLib.get_home_dir();
    return path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

const IMAGE_MIME = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/gif', 'image/bmp', 'image/avif', 'image/jxl'];

/**
 * File filters as [{name, patterns?, mimeTypes?, images?}].
 *
 * @returns {Gio.ListStore|null}
 */
function makeFilters(specs) {
    if (!specs?.length)
        return null;
    const store = new Gio.ListStore({item_type: Gtk.FileFilter});
    for (const s of specs) {
        const f = new Gtk.FileFilter({name: s.name});
        for (const p of s.patterns ?? [])
            f.add_pattern(p);
        for (const m of s.mimeTypes ?? [])
            f.add_mime_type(m);
        if (s.images) {
            f.add_pixbuf_formats();
            for (const m of IMAGE_MIME)
                f.add_mime_type(m);
        }
        store.append(f);
    }
    const all = new Gtk.FileFilter({name: 'All Files'});
    all.add_pattern('*');
    store.append(all);
    return store;
}

export const IMAGE_FILTERS = [{name: 'Images', images: true}];
// wallpapers: still pictures, animations and videos
export const MEDIA_FILTERS = [{name: 'Pictures and Videos', images: true,
    patterns: VIDEO_EXTENSIONS.flatMap(e => [`*.${e}`, `*.${e.toUpperCase()}`])}];
const MODE_FILTERS = {image: IMAGE_FILTERS, media: MEDIA_FILTERS};
export const JSON_FILTERS = [{name: 'JSON Files', patterns: ['*.json'], mimeTypes: ['application/json']}];

function startFolder(path, mode) {
    if (path) {
        if (GLib.file_test(path, GLib.FileTest.IS_DIR))
            return mode === 'folder' ? {file: Gio.File.new_for_path(path)} : {folder: Gio.File.new_for_path(path)};
        if (GLib.file_test(path, GLib.FileTest.EXISTS))
            return {file: Gio.File.new_for_path(path)};
        const dir = GLib.path_get_dirname(path);
        if (GLib.file_test(dir, GLib.FileTest.IS_DIR))
            return {folder: Gio.File.new_for_path(dir), name: GLib.path_get_basename(path)};
    }
    const special = mode === 'image' || mode === 'media' ? GLib.UserDirectory.DIRECTORY_PICTURES : null;
    const home = (special !== null && GLib.get_user_special_dir(special)) || GLib.get_home_dir();
    if (mode === 'program')
        return {folder: Gio.File.new_for_path(GLib.file_test('/usr/bin', GLib.FileTest.IS_DIR) ? '/usr/bin' : home)};
    return {folder: Gio.File.new_for_path(home)};
}

/**
 * Ask for a file or folder.
 *
 * @param {Gtk.Widget} widget - any widget of the parent window
 * @param {object} [p]
 * @param {'open'|'image'|'media'|'program'|'folder'|'save'} [p.mode]
 * @param {string} [p.title]
 * @param {string} [p.current] - current value; the dialog starts there
 * @param {object[]} [p.filters] - see makeFilters
 * @param {string} [p.acceptLabel]
 * @param {string} [p.startIn] - folder to start in, overrides current
 * @returns {Promise<string|null>} the chosen path, null when dismissed
 */
export function chooseFile(widget, {mode = 'open', title = null, current = '', filters = null, acceptLabel = null, startIn = null} = {}) {
    const dialog = new Gtk.FileDialog({modal: true});
    dialog.title = title ?? {
        open: 'Choose a File', image: 'Choose an Image', media: 'Choose a Picture or Video',
        program: 'Choose a Program', folder: 'Choose a Folder', save: 'Save As',
    }[mode] ?? 'Choose a File';
    if (acceptLabel)
        dialog.accept_label = acceptLabel;
    const store = makeFilters(filters ?? MODE_FILTERS[mode] ?? null);
    if (store) {
        dialog.filters = store;
        dialog.default_filter = store.get_item(0);
    }
    try {
        const start = startIn ? {folder: Gio.File.new_for_path(startIn)} : startFolder(expandPath(current), mode);
        if (start.file)
            dialog.initial_file = start.file;
        else if (start.folder)
            dialog.initial_folder = start.folder;
        if (start.name && mode === 'save')
            dialog.initial_name = start.name;
    } catch {}
    const root = widget?.get_root?.();
    const parent = root instanceof Gtk.Window ? root : null;
    return new Promise(resolve => {
        const done = (d, res) => {
            let file = null;
            try {
                file = mode === 'folder' ? d.select_folder_finish(res)
                    : mode === 'save' ? d.save_finish(res) : d.open_finish(res);
            } catch {
                resolve(null); // dismissed
                return;
            }
            resolve(file?.get_path() ?? file?.get_uri() ?? null);
        };
        if (mode === 'folder')
            dialog.select_folder(parent, null, done);
        else if (mode === 'save')
            dialog.save(parent, null, done);
        else
            dialog.open(parent, null, done);
    });
}

// A dialog can finish after the editor closed or the row moved. Keep the
// guards through the await, not just until the FileDialog calls finish().
export async function pickRowFile(row, options, apply) {
    const root = row.get_root();
    let rowGone = false;
    let rootGone = false;
    const rowId = row.connect('destroy', () => { rowGone = true; });
    const rootId = root?.connect('destroy', () => { rootGone = true; });
    try {
        const path = await chooseFile(row, options);
        if (path && !rowGone && !rootGone && row.get_root() === root)
            apply(path);
    } finally {
        if (!rowGone)
            row.disconnect(rowId);
        if (rootId && !rootGone)
            root.disconnect(rootId);
    }
}

/**
 * Check a path value for a mode.
 *
 * @returns {{state: 'empty'|'ok'|'missing'|'wrong-type'|'new', path: string, message: string, icon: Gio.Icon|string}}
 */
export function describePath(value, mode = 'open') {
    const path = expandPath(value);
    if (!path)
        return {state: 'empty', path, message: '', icon: mode === 'folder' ? 'folder-symbolic' : 'document-open-symbolic'};
    if (!GLib.path_is_absolute(path))
        return {state: 'missing', path, message: 'Use an absolute path (or one starting with ~/)', icon: 'dialog-warning-symbolic'};
    const file = Gio.File.new_for_path(path);
    let info = null;
    try {
        info = file.query_info('standard::type,standard::icon,standard::symbolic-icon,standard::content-type,access::can-execute',
            Gio.FileQueryInfoFlags.NONE, null);
    } catch {}
    if (!info) {
        if (mode === 'save' && GLib.file_test(GLib.path_get_dirname(path), GLib.FileTest.IS_DIR))
            return {state: 'new', path, message: 'The file will be created', icon: 'document-new-symbolic'};
        return {state: 'missing', path, message: `Not found: ${path}`, icon: 'dialog-warning-symbolic'};
    }
    const isDir = info.get_file_type() === Gio.FileType.DIRECTORY;
    if (mode === 'folder' && !isDir)
        return {state: 'wrong-type', path, message: 'This is a file, not a folder', icon: 'dialog-warning-symbolic'};
    if (mode !== 'folder' && isDir)
        return {state: 'wrong-type', path, message: 'This is a folder, not a file', icon: 'dialog-warning-symbolic'};
    if (mode === 'program' && !info.get_attribute_boolean('access::can-execute'))
        return {state: 'wrong-type', path, message: 'This file is not executable', icon: 'dialog-warning-symbolic'};
    const type = String(info.get_content_type() ?? '');
    if (mode === 'image' && !type.startsWith('image/'))
        return {state: 'wrong-type', path, message: 'This file is not an image', icon: 'dialog-warning-symbolic'};
    if (mode === 'media' && !type.startsWith('image/') && !isVideoPath(path))
        return {state: 'wrong-type', path, message: 'This file is not a picture or a video', icon: 'dialog-warning-symbolic'};
    return {state: 'ok', path, message: path, icon: info.get_symbolic_icon() ?? info.get_icon() ?? 'text-x-generic-symbolic'};
}

function placeItems(mode) {
    const items = [];
    const add = (path, title, icon) => {
        if (path && GLib.file_test(path, GLib.FileTest.IS_DIR) && !items.some(i => i.id === `place:${path}`))
            items.push({id: `place:${path}`, title, subtitle: contractPath(path), icon, data: path});
    };
    add(GLib.get_home_dir(), 'Home', 'user-home-symbolic');
    const dirs = [
        [GLib.UserDirectory.DIRECTORY_DESKTOP, 'Desktop', 'user-desktop-symbolic'],
        [GLib.UserDirectory.DIRECTORY_DOCUMENTS, 'Documents', 'folder-documents-symbolic'],
        [GLib.UserDirectory.DIRECTORY_DOWNLOAD, 'Downloads', 'folder-download-symbolic'],
        [GLib.UserDirectory.DIRECTORY_PICTURES, 'Pictures', 'folder-pictures-symbolic'],
        [GLib.UserDirectory.DIRECTORY_MUSIC, 'Music', 'folder-music-symbolic'],
        [GLib.UserDirectory.DIRECTORY_VIDEOS, 'Videos', 'folder-videos-symbolic'],
    ];
    for (const [d, title, icon] of dirs)
        add(GLib.get_user_special_dir(d), title, icon);
    if (mode === 'image' || mode === 'media')
        add('/usr/share/backgrounds', 'System Backgrounds', 'folder-pictures-symbolic');
    if (mode === 'program') {
        add(GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin']), 'Local Programs', 'folder-symbolic');
        add('/usr/bin', 'System Programs', 'folder-symbolic');
    }
    add(GLib.get_user_config_dir(), 'Configuration', 'folder-symbolic');
    return items;
}

/**
 * Add path tools to an existing Adw.EntryRow.
 *
 * @param {Adw.EntryRow} row
 * @param {object} [p]
 * @param {'open'|'image'|'media'|'program'|'folder'|'save'} [p.mode]
 * @param {object[]} [p.filters]
 * @param {string} [p.title] - file dialog title
 * @param {(row: Adw.EntryRow, path: string) => void} [p.onPicked] - replaces setting the text
 * @param {boolean} [p.places] - add the places menu
 * @param {boolean} [p.clearable]
 * @param {string} [p.emptyMessage] - tooltip while empty, e.g. "Empty: desktop wallpaper"
 * @param {boolean} [p.warnMissing] - mark a missing path in red
 * @returns {{update: () => void, status: Gtk.Image}}
 */
export function attachPathTools(row, {mode = 'open', filters = null, title = null, onPicked = null, places = true,
    clearable = true, emptyMessage = null, warnMissing = true} = {}) {
    const pictures = mode === 'image' || mode === 'media';
    const status = new Gtk.Image({pixel_size: pictures ? 32 : 24, valign: Gtk.Align.CENTER});
    row.add_prefix(status);

    const set = path => {
        if (onPicked)
            onPicked(row, path);
        else
            row.text = path;
    };
    const browse = startIn => pickRowFile(row, {mode, filters, title, current: row.text, startIn}, set);

    let clear = null;
    if (clearable) {
        clear = new Gtk.Button({icon_name: 'edit-clear-symbolic', tooltip_text: 'Clear', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        clear.connect('clicked', () => set(''));
        row.add_suffix(clear);
    }

    if (places) {
        const list = new SearchListPopover({
            search: false,
            noun: 'places',
            iconSize: 16,
            width: 300,
            tabs: [{
                id: 'places', label: 'Places', items: () => {
                    const items = placeItems(mode);
                    const d = describePath(row.text, mode);
                    if (d.state === 'ok' || d.state === 'wrong-type') {
                        items.push({id: 'action:open', title: mode === 'folder' ? 'Open Folder' : 'Show in Folder', subtitle: contractPath(mode === 'folder' ? d.path : GLib.path_get_dirname(d.path)), icon: 'folder-open-symbolic'});
                        items.push({id: 'action:copy', title: 'Copy Path', subtitle: d.path, icon: 'edit-copy-symbolic'});
                    }
                    return items;
                },
            }],
            onPick: it => {
                if (it.id === 'action:open') {
                    const d = describePath(row.text, mode);
                    const dir = mode === 'folder' ? d.path : GLib.path_get_dirname(d.path);
                    try {
                        Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(dir).get_uri(), null);
                    } catch (e) {
                        logError(e, 'path picker: open folder');
                    }
                } else if (it.id === 'action:copy') {
                    row.get_clipboard().set(describePath(row.text, mode).path);
                } else if (mode === 'folder') {
                    set(it.data);
                } else {
                    browse(it.data);
                }
            },
        });
        row.add_suffix(new Gtk.MenuButton({
            icon_name: 'user-bookmarks-symbolic',
            tooltip_text: mode === 'folder' ? 'Places' : 'Browse from a Place',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            popover: list.popover,
        }));
    }

    const open = new Gtk.Button({
        icon_name: mode === 'folder' ? 'folder-open-symbolic' : 'document-open-symbolic',
        tooltip_text: {folder: 'Choose a Folder', image: 'Choose an Image', media: 'Choose a Picture or Video', program: 'Choose a Program', save: 'Choose Where to Save'}[mode] ?? 'Choose a File',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    open.connect('clicked', () => browse(null));
    row.add_suffix(open);

    // Drop a file or folder from the file manager onto the row.
    const drop = Gtk.DropTarget.new(Gio.File.$gtype, Gdk.DragAction.COPY);
    drop.connect('drop', (_t, file) => {
        const p = file?.get_path?.();
        if (!p)
            return false;
        set(p);
        return true;
    });
    row.add_controller(drop);

    const update = () => {
        installPickerCss(row.get_display());
        const d = describePath(row.text, mode);
        status.remove_css_class('alienware-path-missing');
        status.remove_css_class('dim-label');
        row.remove_css_class('error');
        if (d.state === 'empty') {
            status.icon_name = typeof d.icon === 'string' ? d.icon : null;
            status.add_css_class('dim-label');
            status.tooltip_text = emptyMessage;
        } else if (d.state === 'ok' && pictures && !isVideoPath(d.path)) {
            status.gicon = new Gio.FileIcon({file: Gio.File.new_for_path(d.path)});
            status.tooltip_text = d.path;
        } else {
            if (d.icon instanceof Gio.Icon)
                status.gicon = d.icon;
            else
                status.icon_name = d.icon;
            status.tooltip_text = d.message;
            if (warnMissing && (d.state === 'missing' || d.state === 'wrong-type')) {
                status.add_css_class('alienware-path-missing');
                row.add_css_class('error');
            }
        }
        if (clear)
            clear.visible = row.text.length > 0;
    };
    row.connect('changed', update);
    row.connect('realize', update);
    update();
    return {update, status};
}

/**
 * A path entry row (see attachPathTools).
 *
 * @param {object} p
 * @param {string} p.title
 * @param {string} [p.text]
 * @param {(value: string) => void} [p.onChanged] - every edit, or only on apply/pick with `apply`
 * @param {boolean} [p.apply] - commit with an apply button instead of on every key
 * @returns {Adw.EntryRow} with `.tools`
 */
export function createPathRow({title, text = '', onChanged = null, apply = false, ...opts}) {
    const row = new Adw.EntryRow({title, text: text ?? '', use_markup: false, show_apply_button: apply});
    const commit = () => onChanged?.(row.text.trim());
    row.tools = attachPathTools(row, {
        ...opts,
        // A pick is a deliberate choice: apply it even in apply mode. Through
        // the signal, so bindPathRow() saves it too, not only onChanged.
        onPicked: (r, path) => {
            r.text = path;
            if (apply)
                r.emit('apply');
        },
    });
    if (apply)
        row.connect('apply', commit);
    else
        row.connect('changed', commit);
    return row;
}

/**
 * Keep a path row and a string setting in step.
 *
 * @returns {Adw.EntryRow}
 */
export function bindPathRow(settings, key, row) {
    let syncing = false;
    const fromSettings = () => {
        const v = settings.get_string(key);
        if (row.text !== v) {
            syncing = true;
            row.text = v;
            syncing = false;
        }
    };
    fromSettings();
    const id = settings.connect(`changed::${key}`, fromSettings);
    row.connect('changed', () => {
        if (!syncing && !row.show_apply_button)
            settings.set_string(key, row.text.trim());
    });
    row.connect('apply', () => settings.set_string(key, row.text.trim()));
    row.connect('destroy', () => settings.disconnect(id));
    return row;
}
