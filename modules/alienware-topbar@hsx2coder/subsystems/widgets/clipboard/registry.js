import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import { PrefsFields } from './constants.js';

const FileQueryInfoFlags = Gio.FileQueryInfoFlags;
const FileCopyFlags = Gio.FileCopyFlags;
const FileTest = GLib.FileTest;

// The stream comes from replace_async() or create_async(). After a failed write
// the close runs cancelled: where replace_async() wrote a temp file, GIO then
// drops it and keeps the old one, where a plain close would install the partial
// write. A file that was new keeps the partial data: writeEntryFile() removes
// it, while a partial registry stays, since with no registry at all the next
// load would prune every image. Either way the stream is closed, so its fd is
// not left open until GC. done() is told whether the file now holds it all.
function writeBytesAndClose (stream, bytes, done) {
    stream.write_bytes_async(bytes, GLib.PRIORITY_DEFAULT, null, (obj, res) => {
        let failed = false;
        try {
            // a short write (a full disk) is a failed one
            failed = obj.write_bytes_finish(res) < bytes.get_size();
        } catch (e) {
            console.error(e);
            failed = true;
        } finally {
            const cancellable = new Gio.Cancellable();
            if (failed)
                cancellable.cancel();
            try {
                stream.close(cancellable);
            } catch (e) {
                if (!failed)
                    console.error(e);
                failed = true;
            }
            done(!failed);
        }
    });
}

// Write state per registry path, kept at module level: lock/unlock disables
// and re-enables the suite, so a new Registry can start reading (and pruning
// image files) while the old instance still has writes in flight. Sharing the
// chain makes that read wait for them.
const writeStates = new Map();

function writeStateFor (path) {
    let state = writeStates.get(path);
    if (!state) {
        // queue: registry writes run one at a time on this chain. Parallel
        // replace_async() calls on the same path race, and a read must not
        // observe a registry that names image files still being written.
        // pending: the queued registry write that has not started yet, if any.
        state = {queue: Promise.resolve(), pending: null};
        writeStates.set(path, state);
    }
    return state;
}

export class Registry {
    constructor ({ settings, uuid }) {
        this.uuid = uuid;
        this.settings = settings;
        this.REGISTRY_FILE = 'registry.txt';
        this.REGISTRY_DIR = GLib.get_user_cache_dir() + '/' + this.uuid;
        this.REGISTRY_PATH = this.REGISTRY_DIR + '/' + this.REGISTRY_FILE;
        this.BACKUP_REGISTRY_PATH = this.REGISTRY_PATH + '~';
        this._writeState = writeStateFor(this.REGISTRY_PATH);
    }

    get _writeQueue () {
        return this._writeState.queue;
    }

    set _writeQueue (queue) {
        this._writeState.queue = queue;
    }

    get _pendingWrite () {
        return this._writeState.pending;
    }

    set _pendingWrite (pending) {
        this._writeState.pending = pending;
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

        // Every write carries the whole registry, so a write that has not
        // started yet is superseded by this one. Only its image writes still
        // have to land before the registry that names them.
        if (this._pendingWrite) {
            this._pendingWrite.contents = contents;
            this._pendingWrite.images.push(...pendingImages);
            return this._writeQueue;
        }

        const pending = {contents, images: [...pendingImages]};
        this._pendingWrite = pending;
        return this._enqueue(async () => {
            // Detached before the first await: a write arriving while this
            // job runs must queue its own job, not edit contents already sent.
            this._pendingWrite = null;
            await Promise.allSettled(pending.images);
            await this._replaceRegistryFile(pending.contents);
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

                writeBytesAndClose(stream, contents, resolve);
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

            file.query_info_async('standard::size', FileQueryInfoFlags.NONE,
                                  GLib.PRIORITY_DEFAULT, null, (src, res) => {
                try {
                    // Check if file size is larger than CACHE_FILE_SIZE
                    // If so, make a backup of file, and resolve with empty array
                    let file_info = src.query_info_finish(res);

                    if (file_info.get_size() >= CACHE_FILE_SIZE * 1024 * 1024) {
                        let destination = Gio.file_new_for_path(this.BACKUP_REGISTRY_PATH);

                        file.move_async(destination, FileCopyFlags.OVERWRITE,
                            GLib.PRIORITY_DEFAULT, null, null, (f, moveRes) => {
                                try {
                                    f.move_finish(moveRes);
                                } catch (e) {
                                    console.error(e);
                                }
                                resolve(empty);
                            });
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
                        // Valid JSON can still be null, an object or a string;
                        // the .map() calls below would throw on it.
                        if (!Array.isArray(registry)) {
                            console.error('Clipboard Indicator: registry file is not a list');
                            resolve({entries: [], referenced: null});
                            return;
                        }
                        // One malformed item drops itself, not the whole history.
                        registry = registry.filter(jsonEntry =>
                            jsonEntry !== null && typeof jsonEntry === 'object');
                    } catch (e) {
                        console.error(e);
                        resolve({entries: [], referenced: null});
                        return;
                    }

                    let referenced, max_size;
                    try {
                        referenced = new Set(registry
                            .map(jsonEntry => jsonEntry.contents)
                            .filter(c => typeof c === 'string')
                            .map(c => c.split('/').pop()));
                        max_size = this.settings.get_int(PrefsFields.HISTORY_SIZE);
                    } catch (e) {
                        console.error(e);
                        resolve({entries: [], referenced: null});
                        return;
                    }

                    // allSettled: one item that throws (a non-string mimetype, say)
                    // drops itself. Promise.all emptied the whole history, and the
                    // next write then saved that empty list over the file.
                    Promise.allSettled(registry.map(jsonEntry => ClipboardEntry.fromJSON(jsonEntry)))
                        .then(results => {
                            let clipboardEntries = [];
                            for (const result of results) {
                                if (result.status === 'fulfilled' && result.value)
                                    clipboardEntries.push(result.value);
                                else if (result.status === 'rejected')
                                    console.error(result.reason);
                            }

                            let noFavCount = 0;
                            for (const entry of clipboardEntries) {
                                if (!entry.isFavorite())
                                    noFavCount++;
                            }
                            if (noFavCount > max_size) {
                                let toDrop = noFavCount - max_size;
                                clipboardEntries = clipboardEntries.filter(entry => {
                                    if (toDrop > 0 && !entry.isFavorite()) {
                                        toDrop--;
                                        return false;
                                    }
                                    return true;
                                });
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
                    if (mtime && mtime.to_unix() >= Math.floor(startedAt / 1000000))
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
        return `${this.REGISTRY_DIR}/${entry.bytesHash()}`;
    }

    async writeEntryFile (entry) {
        if (this.#entryFileExists(entry)) return;

        // its file is gone and it was never read: an empty file would not help
        const bytes = entry.asBytes();
        if (!bytes.get_size()) return;

        // the first image can come before writeToFile() has made the folder
        GLib.mkdir_with_parents(this.REGISTRY_DIR, parseInt('0775', 8));
        const path = this.getEntryFilename(entry);
        let file = Gio.file_new_for_path(path);

        // create_async(), not replace_async(): only the call that made the file
        // writes it, so only that call removes it after a failure. Left there,
        // a partial file would pass for the image at every later write.
        return new Promise(resolve => {
            file.create_async(Gio.FileCreateFlags.NONE,
                              GLib.PRIORITY_DEFAULT, null, (obj, res) => {
                let stream;
                try {
                    stream = obj.create_finish(res);
                } catch (e) {
                    // EXISTS: another call has it
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                        console.error(e);
                    resolve();
                    return;
                }

                writeBytesAndClose(stream, bytes, written => {
                    // Only now: a file that is there may still be being written.
                    if (written) {
                        entry.keepOnDisk(path);
                    } else {
                        try {
                            file.delete(null);
                        } catch (e) {
                            console.error(e);
                        }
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
        const folder = Gio.file_new_for_path(this.REGISTRY_DIR);
        const run = () => new Promise(resolve => {
            folder.enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_LOW, null, (dir, res) => {
                let enumerator;
                try {
                    enumerator = dir.enumerate_children_finish(res);
                } catch (e) {
                    if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                        console.error(e);
                    resolve();
                    return;
                }
                const pump = () => enumerator.next_files_async(32, GLib.PRIORITY_LOW, null,
                    (en, r) => {
                    let infos;
                    try {
                        infos = en.next_files_finish(r);
                    } catch (e) {
                        console.error(e);
                        try { en.close(null); } catch {}
                        resolve();
                        return;
                    }
                    if (infos.length === 0) {
                        try { en.close(null); } catch {}
                        resolve();
                        return;
                    }
                    Promise.allSettled(infos.map(info => new Promise(done => {
                        const child = folder.get_child(info.get_name());
                        child.delete_async(GLib.PRIORITY_LOW, null, (f, d) => {
                            try {
                                f.delete_finish(d);
                            } catch {}
                            done();
                        });
                    }))).then(() => pump());
                });
                pump();
            });
        });
        this._writeQueue = this._writeQueue.then(run);
        return this._writeQueue;
    }
}

export class ClipboardEntry {
    #mimetype;
    #bytes;
    #favorite;
    #cachePath = null;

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
            if (typeof filename !== 'string') return null;

            const file = Gio.file_new_for_path(filename);
            const exists = await new Promise(resolve => file.query_info_async(
                'standard::type', FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null,
                (obj, res) => {
                    try {
                        obj.query_info_finish(res);
                        resolve(true);
                    } catch {
                        resolve(false);
                    }
                }));
            if (!exists) return null;

            const basename = filename.split('/').pop();
            const parsedHash = /^\d+$/.test(basename) ? Number.parseInt(basename, 10) : null;
            if (parsedHash !== null && Number.isSafeInteger(parsedHash)) {
                const entry = new ClipboardEntry(mimetype, null, favorite, parsedHash, filename);
                if (jsonEntry.tag) entry.setTag(jsonEntry.tag);
                return entry;
            }

            // Fallback for non-hash filenames: load bytes asynchronously.
            bytes = await new Promise(resolve => file.load_contents_async(null, (obj, res) => {
                try {
                    const [success, contents] = obj.load_contents_finish(res);
                    resolve(success ? contents : null);
                } catch (e) {
                    console.error(e);
                    resolve(null);
                }
            }));

            if (bytes === null) return null;
        }

        const entry = new ClipboardEntry(mimetype, bytes, favorite);
        if (jsonEntry.tag) entry.setTag(jsonEntry.tag);
        return entry;
    }

    constructor (mimetype, bytes, favorite, precomputedHash = null, cachePath = null) {
        this.#mimetype = mimetype;
        this.#bytes = bytes;
        this.#favorite = favorite;
        this.#hash = precomputedHash;
        this.#cachePath = cachePath;
    }

    #encode () {
        if (this.isText()) {
            return this.getStringValue();
        }

        return [...this.asBytes().get_data()]
            .map(x => x.toString(16).padStart(2, '0'))
            .join('');
    }

    getStringValue () {
        if (this.isImage()) {
            return `[Image ${this.bytesHash()}]`;
        }
        return new TextDecoder().decode(this.#bytes);
    }

    // Every clipboard change runs equals() and Registry.write() over the whole
    // history, and each call hashed every image byte by byte on the shell's
    // main loop. #bytes is only reassigned by setText(), which drops the cache.
    #hash = null;

    bytesHash () {
        this.#hash ??= this.asBytes().hash();
        return this.#hash;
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
        this.#hash = null;
        this.#cachePath = null;
    }

    #tag = null;

    getTag () {
        return this.#tag;
    }

    setTag (tag) {
        this.#tag = tag || null;
    }

    // The file at `path` holds the image now: a screenshot is megabytes that
    // need not stay in memory. The hash names the entry, so it is taken first.
    keepOnDisk (path) {
        this.bytesHash();
        this.#cachePath = path;
        this.#bytes = null;
    }

    asBytes () {
        if (!this.#bytes && this.#cachePath) {
            // read for this use only
            try {
                return Gio.file_new_for_path(this.#cachePath).load_bytes(null)[0];
            } catch (e) {
                console.error(e);
            }
        }
        return GLib.Bytes.new(this.#bytes ?? new Uint8Array());
    }

    equals (otherEntry) {
        return this.getStringValue() === otherEntry.getStringValue();
        // this.asBytes().equal(otherEntry.asBytes());
    }
}
