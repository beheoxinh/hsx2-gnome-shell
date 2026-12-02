import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import { PrefsFields } from './constants.js';

const FileQueryInfoFlags = Gio.FileQueryInfoFlags;
const FileCopyFlags = Gio.FileCopyFlags;
const FileTest = GLib.FileTest;

export class Registry {
    constructor ({ settings, uuid }) {
        this.uuid = uuid;
        this.settings = settings;
        this.REGISTRY_FILE = 'registry.txt';
        this.REGISTRY_DIR = GLib.get_user_cache_dir() + '/' + this.uuid;
        this.REGISTRY_PATH = this.REGISTRY_DIR + '/' + this.REGISTRY_FILE;
        this.BACKUP_REGISTRY_PATH = this.REGISTRY_PATH + '~';
        // Registry and image writes run one at a time on this chain. Parallel
        // replace_async() calls on the same path race, and a read must not
        // observe a registry that names image files still being written.
        this._writeQueue = Promise.resolve();
    }

    write (entries) {
        const registryContent = [];
        const imageWrites = [];

        for (let entry of entries) {
            const item = {
                favorite: entry.isFavorite(),
                mimetype: entry.mimetype()
            };

            registryContent.push(item);

            if (entry.isText()) {
                item.contents = entry.getStringValue();
            }
            else if (entry.isImage()) {
                const filename = this.getEntryFilename(entry);
                item.contents = filename;
                imageWrites.push(this.writeEntryFile(entry));
            }

            if (entry.getTag()) item.tag = entry.getTag();
        }

        this.writeToFile(registryContent, imageWrites);
    }

    writeToFile (registry, pendingImages = []) {
        let json = JSON.stringify(registry);
        let contents = new GLib.Bytes(json);

        // Make sure dir exists
        GLib.mkdir_with_parents(this.REGISTRY_DIR, parseInt('0775', 8));

        this._enqueue(async () => {
            await Promise.allSettled(pendingImages);
            await this._replaceRegistryFile(contents);
        });
    }

    _enqueue (job) {
        // The chain must never reject: one failed job would block every
        // later write and read.
        this._writeQueue = this._writeQueue
            .then(job)
            .catch(e => console.error(e));
        return this._writeQueue;
    }

    _replaceRegistryFile (contents) {
        return new Promise(resolve => {
            let file = Gio.file_new_for_path(this.REGISTRY_PATH);
            file.replace_async(null, false, Gio.FileCreateFlags.NONE,
                                GLib.PRIORITY_DEFAULT, null, (obj, res) => {
                let stream;
                try {
                    stream = obj.replace_finish(res);
                } catch (e) {
                    console.error(e);
                    resolve();
                    return;
                }

                stream.write_bytes_async(contents, GLib.PRIORITY_DEFAULT,
                                    null, (w_obj, w_res) => {
                    try {
                        w_obj.write_bytes_finish(w_res);
                        stream.close(null);
                    } catch (e) {
                        console.error(e);
                    }
                    resolve();
                });
            });
        });
    }

    async read () {
        await this._writeQueue;

        const startedAt = GLib.get_real_time();
        const {entries, referenced} = await this._loadEntries();
        this._pruneOrphanImages(referenced, startedAt);
        return entries;
    }

    // Resolves on every path. A throw inside a GIO callback is swallowed by
    // the loop, so an unsettled promise here would hang the caller for good.
    // `referenced` is null when the registry could not be parsed: the image
    // files may still belong to it, so nothing is pruned.
    _loadEntries () {
        return new Promise(resolve => {
            const empty = {entries: [], referenced: new Set()};
            if (!GLib.file_test(this.REGISTRY_PATH, FileTest.EXISTS)) {
                resolve(empty);
                return;
            }

            let file = Gio.file_new_for_path(this.REGISTRY_PATH);
            let CACHE_FILE_SIZE = this.settings.get_int(PrefsFields.CACHE_FILE_SIZE);

            file.query_info_async('*', FileQueryInfoFlags.NONE,
                                  GLib.PRIORITY_DEFAULT, null, (src, res) => {
                try {
                    // Check if file size is larger than CACHE_FILE_SIZE
                    // If so, make a backup of file, and resolve with empty array
                    let file_info = src.query_info_finish(res);

                    if (file_info.get_size() >= CACHE_FILE_SIZE * 1024 * 1024) {
                        let destination = Gio.file_new_for_path(this.BACKUP_REGISTRY_PATH);

                        file.move(destination, FileCopyFlags.OVERWRITE, null, null);
                        resolve(empty);
                        return;
                    }
                } catch (e) {
                    console.error(e);
                    resolve({entries: [], referenced: null});
                    return;
                }

                file.load_contents_async(null, (obj, res) => {
                    let registry;
                    try {
                        let [success, contents] = obj.load_contents_finish(res);
                        if (!success) {
                            console.error('Clipboard Indicator: failed to open registry file');
                            resolve({entries: [], referenced: null});
                            return;
                        }

                        const cacheTextData = new TextDecoder().decode(contents);
                        if (cacheTextData.trim().length == 0) {
                            registry = [];
                        } else {
                            registry = JSON.parse(cacheTextData);
                        }
                    } catch (e) {
                        console.error(e);
                        resolve({entries: [], referenced: null});
                        return;
                    }

                    const referenced = new Set(registry
                        .map(jsonEntry => jsonEntry?.contents)
                        .filter(c => typeof c === 'string')
                        .map(c => c.split('/').pop()));
                    let max_size = this.settings.get_int(PrefsFields.HISTORY_SIZE);

                    Promise.all(registry.map(jsonEntry => ClipboardEntry.fromJSON(jsonEntry)))
                        .then(clipboardEntries => {
                            clipboardEntries = clipboardEntries
                                .filter(entry => entry !== null);

                            let registryNoFavorite = clipboardEntries
                                .filter(entry => !entry.isFavorite());

                            while (registryNoFavorite.length > max_size) {
                                let oldestNoFavorite = registryNoFavorite.shift();
                                let itemIdx = clipboardEntries.indexOf(oldestNoFavorite);
                                clipboardEntries.splice(itemIdx,1);

                                registryNoFavorite = clipboardEntries.filter(
                                    entry => !entry.isFavorite()
                                );
                            }

                            resolve({entries: clipboardEntries, referenced});
                        })
                        .catch(e => {
                            console.error(e);
                            resolve({entries: [], referenced: null});
                        });
                });
            });
        });
    }

    // Best effort: image files are named by their Bytes hash, so only
    // all-digit names are candidates. Files modified after the read began are
    // kept, since they may belong to an entry that is being copied right now.
    _pruneOrphanImages (referenced, startedAt) {
        if (!referenced)
            return;

        const folder = Gio.file_new_for_path(this.REGISTRY_DIR);
        folder.enumerate_children_async('standard::name,time::modified',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, null, (dir, res) => {
            let enumerator;
            try {
                enumerator = dir.enumerate_children_finish(res);
            } catch (_e) {
                // no cache folder yet: nothing to prune
                return;
            }

            const pump = () => enumerator.next_files_async(32, GLib.PRIORITY_LOW, null,
                (en, r) => {
                let infos;
                try {
                    infos = en.next_files_finish(r);
                } catch (e) {
                    console.error(e);
                    return;
                }
                if (infos.length === 0) {
                    en.close(null);
                    return;
                }

                for (const info of infos) {
                    const name = info.get_name();
                    if (!/^\d+$/.test(name) || referenced.has(name))
                        continue;
                    const mtime = info.get_modification_date_time();
                    if (mtime && mtime.to_unix() * 1000000 >= startedAt)
                        continue;

                    Gio.file_new_for_path(`${this.REGISTRY_DIR}/${name}`).delete_async(
                        GLib.PRIORITY_LOW, null, (f, d) => {
                            try {
                                f.delete_finish(d);
                            } catch (_e) { /* best effort */ }
                        });
                }
                pump();
            });
            pump();
        });
    }

    #entryFileExists (entry) {
        const filename = this.getEntryFilename(entry);
        return GLib.file_test(filename, FileTest.EXISTS);
    }

    async getEntryAsImage (entry) {
        if (entry.isImage() === false) return;

        if (this.#entryFileExists(entry) == false) {
            await this.writeEntryFile(entry);
        }

        const gicon = Gio.icon_new_for_string(this.getEntryFilename(entry));
        const stIcon = new St.Icon({ gicon });
        return stIcon;
    }

    async getEntryAsTexture (entry) {
        if (entry.isImage() === false) return null;

        if (this.#entryFileExists(entry) === false) {
            await this.writeEntryFile(entry);
        }

        const file = Gio.file_new_for_path(this.getEntryFilename(entry));
        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        return St.TextureCache.get_default().load_file_async(file, -1, -1, scaleFactor, 1.0);
    }

    getEntryFilename (entry) {
        return `${this.REGISTRY_DIR}/${entry.asBytes().hash()}`;
    }

    async writeEntryFile (entry) {
        if (this.#entryFileExists(entry)) return;

        let file = Gio.file_new_for_path(this.getEntryFilename(entry));

        return new Promise(resolve => {
            file.replace_async(null, false, Gio.FileCreateFlags.NONE,
                               GLib.PRIORITY_DEFAULT, null, (obj, res) => {
                let stream;
                try {
                    stream = obj.replace_finish(res);
                } catch (e) {
                    console.error(e);
                    resolve();
                    return;
                }

                stream.write_bytes_async(entry.asBytes(), GLib.PRIORITY_DEFAULT,
                                         null, (w_obj, w_res) => {
                    try {
                        w_obj.write_bytes_finish(w_res);
                        stream.close(null);
                    } catch (e) {
                        console.error(e);
                    }
                    resolve();
                });
            });
        });
    }

    async deleteEntryFile (entry) {
        const file = Gio.file_new_for_path(this.getEntryFilename(entry));

        try {
            await file.delete_async(GLib.PRIORITY_DEFAULT, null);
        }
        catch (e) {
            console.error(e);
        }
    }

    clearCacheFolder() {

        const CANCELLABLE = null;
        try {
            const folder = Gio.file_new_for_path(this.REGISTRY_DIR);
            const enumerator = folder.enumerate_children("", 1, CANCELLABLE);

            let file;
            while ((file = enumerator.iterate(CANCELLABLE)[2]) != null) {
                file.delete(CANCELLABLE);
            }

        }
        catch (e) {
            // nothing cached yet (fresh profile, or the folder was cleaned):
            // there is nothing to clear
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.error(e);
        }
    }
}

export class ClipboardEntry {
    #mimetype;
    #bytes;
    #favorite;

    static #decode (contents) {
        return Uint8Array.from(contents.match(/.{1,2}/g).map((byte) => parseInt(byte, 16)));
    }

    static __isText (mimetype) {
        return mimetype.startsWith('text/') ||
            mimetype === 'STRING' ||
            mimetype === 'UTF8_STRING';
    }

    static async fromJSON (jsonEntry) {
        const mimetype = jsonEntry.mimetype || 'text/plain;charset=utf-8';
        const favorite = jsonEntry.favorite;
        let bytes;

        if (ClipboardEntry.__isText(mimetype)) {
            bytes = new TextEncoder().encode(jsonEntry.contents);
        }
        else {
            const filename = jsonEntry.contents;
            if (!GLib.file_test(filename, FileTest.EXISTS)) return null;

            let file = Gio.file_new_for_path(filename);

            const contentType = await file.query_info_async('*', FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (obj, res) => {
                try {
                    const fileInfo = obj.query_info_finish(res);
                    return fileInfo.get_content_type();
                } catch (e) {
                    console.error(e);
                }
            });

            if (contentType && !contentType.startsWith('image/') && !contentType.startsWith('text/')) {
                bytes = new TextEncoder().encode(jsonEntry.contents);
            }
            else {
                bytes = await new Promise((resolve, reject) => file.load_contents_async(null, (obj, res) => {
                    let [success, contents] = obj.load_contents_finish(res);

                    if (success) {
                        resolve(contents);
                    }
                    else {
                        reject(
                            new Error('Clipboard Indicator: could not read image file from cache')
                        );
                    }
                }));
            }
        }

        const entry = new ClipboardEntry(mimetype, bytes, favorite);
        if (jsonEntry.tag) entry.setTag(jsonEntry.tag);
        return entry;
    }

    constructor (mimetype, bytes, favorite) {
        this.#mimetype = mimetype;
        this.#bytes = bytes;
        this.#favorite = favorite;
    }

    #encode () {
        if (this.isText()) {
            return this.getStringValue();
        }

        return [...this.#bytes]
            .map(x => x.toString(16).padStart(2, '0'))
            .join('');
    }

    getStringValue () {
        if (this.isImage()) {
            return `[Image ${this.asBytes().hash()}]`;
        }
        return new TextDecoder().decode(this.#bytes);
    }

    mimetype () {
        return this.#mimetype;
    }

    isFavorite () {
        return this.#favorite;
    }

    set favorite (val) {
        this.#favorite = !!val;
    }

    isText () {
        return ClipboardEntry.__isText(this.#mimetype);
    }

    isImage () {
        return this.#mimetype.startsWith('image/');
    }

    setText (text) {
        if (!this.isText()) return;
        this.#bytes = new TextEncoder().encode(text);
    }

    #tag = null;

    getTag () {
        return this.#tag;
    }

    setTag (tag) {
        this.#tag = tag || null;
    }

    asBytes () {
        return GLib.Bytes.new(this.#bytes);
    }

    equals (otherEntry) {
        return this.getStringValue() === otherEntry.getStringValue();
        // this.asBytes().equal(otherEntry.asBytes());
    }
}
