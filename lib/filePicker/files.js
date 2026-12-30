// Async file listing, subfolder search and recent files.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

import {matchesQuery} from './logic.js';

Gio._promisify(Gio.File.prototype, 'enumerate_children_async', 'enumerate_children_finish');
Gio._promisify(Gio.File.prototype, 'query_info_async', 'query_info_finish');
Gio._promisify(Gio.File.prototype, 'read_async', 'read_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async', 'next_files_finish');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');

export const ATTRIBUTES = [
    'standard::name', 'standard::display-name', 'standard::type', 'standard::size',
    'standard::content-type', 'standard::icon', 'standard::is-hidden', 'standard::is-backup',
    'time::modified', 'thumbnail::path',
].join(',');

const PRIORITY = GLib.PRIORITY_DEFAULT;

/** DirectoryList and search results both carry the file on the info. */
export const fileOf = info => info.get_attribute_object('standard::file');
export const isFolder = info => info.get_file_type() === Gio.FileType.DIRECTORY;

export const isDirectoryPath = path =>
    GLib.file_test(path, GLib.FileTest.IS_DIR);

/** Call `each(infos)` with batches of a folder's entries; return true to stop. */
export async function enumerate(folder, cancellable, each, attributes = ATTRIBUTES) {
    const iterator = await folder.enumerate_children_async(
        attributes, Gio.FileQueryInfoFlags.NONE, PRIORITY, cancellable);
    for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const infos = await iterator.next_files_async(200, PRIORITY, cancellable);
        if (!infos.length)
            break;
        for (const info of infos)
            info.set_attribute_object('standard::file', iterator.get_child(info));
        if (each(infos))
            break;
    }
    iterator.close_async(PRIORITY, null, null);
}

/**
 * Breadth first, symlinked folders not followed (no cycles). Appends matches to
 * `store` as they are found.
 */
export async function searchTree(root, query, {hidden, store, cancellable, limit = 500}) {
    const queue = [root];
    let visited = 0;
    while (queue.length && store.get_n_items() < limit && visited < 5000) {
        const folder = queue.shift();
        visited++;
        try {
            // eslint-disable-next-line no-await-in-loop
            await enumerate(folder, cancellable, infos => {
                for (const info of infos) {
                    if (!hidden && info.get_is_hidden())
                        continue;
                    if (isFolder(info) && !info.get_is_symlink())
                        queue.push(fileOf(info));
                    if (matchesQuery(info.get_display_name(), query) && store.get_n_items() < limit)
                        store.append(info);
                }
                return store.get_n_items() >= limit;
            }, `${ATTRIBUTES},standard::is-symlink`);
        } catch (error) {
            if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            // a folder we may not read
        }
    }
}

export async function listRecent(store, cancellable) {
    const recent = Gtk.RecentManager.get_default().get_items()
        .filter(item => item.get_uri().startsWith('file://'))
        .sort((a, b) => b.get_modified().to_unix() - a.get_modified().to_unix())
        .slice(0, 100);
    for (const item of recent) {
        const file = Gio.File.new_for_uri(item.get_uri());
        try {
            // eslint-disable-next-line no-await-in-loop
            const info = await file.query_info_async(
                ATTRIBUTES, Gio.FileQueryInfoFlags.NONE, PRIORITY, cancellable);
            info.set_attribute_object('standard::file', file);
            store.append(info);
        } catch {
            if (cancellable.is_cancelled())
                return;
            // the file is gone
        }
    }
}
