// Thumbnails through GNOME's thumbnailers, into the cache Files also uses.
// Loads GnomeDesktop-4.0 dynamically so minimal GNOME installs without
// gir1.2-gnomedesktop-4.0 still run cleanly (falling back to the XDG thumbnail
// cache and direct local image previews).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {fileOf} from './files.js';

const PARALLEL = 4;
const MAX_CACHE_ENTRIES = 1000;
const DIRECT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

let gnomeDesktopPromise = null;
function loadGnomeDesktop() {
    gnomeDesktopPromise ??= (async () => {
        try {
            const mod = (await import('gi://GnomeDesktop?version=4.0')).default;
            const proto = mod.DesktopThumbnailFactory.prototype;
            for (const name of ['generate_thumbnail', 'save_thumbnail', 'create_failed_thumbnail'])
                Gio._promisify(proto, `${name}_async`, `${name}_finish`);
            return mod;
        } catch {
            return null;
        }
    })();
    return gnomeDesktopPromise;
}

/** Look up an already-generated FreeDesktop thumbnail in XDG_CACHE_HOME. */
export function lookupCachedThumbnail(uri, cacheDir = GLib.get_user_cache_dir()) {
    if (!uri)
        return null;
    const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, uri, -1);
    for (const size of ['large', 'normal']) {
        const candidate = GLib.build_filenamev([cacheDir, 'thumbnails', size, `${hash}.png`]);
        if (GLib.file_test(candidate, GLib.FileTest.IS_REGULAR))
            return candidate;
    }
    return null;
}

export class Thumbnails {
    constructor() {
        this._factory = undefined; // undefined = loading, null = unavailable
        this._cancellable = new Gio.Cancellable();
        this._known = new Map();
        this._queue = [];
        this._running = 0;
    }

    destroy() {
        this._cancellable.cancel();
        for (const job of this._queue)
            job.resolve(null);
        this._queue = [];
        this._known.clear();
    }

    /** Resolves to the thumbnail's path, or null. Never rejects. */
    request(info) {
        const file = fileOf(info);
        if (!file)
            return Promise.resolve(null);
        const uri = file.get_uri();
        const path = file.get_path();
        const mtime = info.get_modification_date_time()?.to_unix() ?? 0;
        const type = info.has_attribute('standard::content-type') ? info.get_content_type() : null;
        const size = info.has_attribute('standard::size') ? info.get_size() : 0;
        const key = `${mtime} ${uri}`;
        let promise = this._known.get(key);
        if (!promise) {
            if (this._known.size >= MAX_CACHE_ENTRIES)
                this._known.delete(this._known.keys().next().value);
            promise = new Promise(resolve => this._queue.push(
                {uri, path, mtime, type, size, resolve}));
            this._known.set(key, promise);
            this._next();
        }
        return promise;
    }

    _next() {
        while (this._running < PARALLEL && this._queue.length) {
            // Newest first: that is what is on screen after scrolling.
            const job = this._queue.pop();
            this._running++;
            this._make(job).catch(() => null).then(path => {
                this._running--;
                job.resolve(path);
                this._next();
            });
        }
    }

    async _getFactory() {
        if (this._factory !== undefined)
            return this._factory;
        const GnomeDesktop = await loadGnomeDesktop();
        if (GnomeDesktop) {
            try {
                this._factory = GnomeDesktop.DesktopThumbnailFactory.new(
                    GnomeDesktop.DesktopThumbnailSize.LARGE);
            } catch {
                this._factory = null;
            }
        } else {
            this._factory = null;
        }
        return this._factory;
    }

    async _make({uri, path, mtime, type, size}) {
        const factory = await this._getFactory();
        if (!factory) {
            const cached = lookupCachedThumbnail(uri);
            if (cached)
                return cached;
            if (path && type?.startsWith('image/') && size > 0 && size <= DIRECT_IMAGE_MAX_BYTES)
                return path;
            return null;
        }
        const cached = factory.lookup(uri, mtime);
        if (cached)
            return cached;
        if (!type || factory.has_valid_failed_thumbnail(uri, mtime) ||
            !factory.can_thumbnail(uri, type, mtime))
            return null;
        try {
            const pixbuf = await factory.generate_thumbnail_async(uri, type, this._cancellable);
            await factory.save_thumbnail_async(pixbuf, uri, mtime, this._cancellable);
        } catch {
            if (!this._cancellable.is_cancelled())
                await factory.create_failed_thumbnail_async(uri, mtime, this._cancellable);
            return null;
        }
        return factory.lookup(uri, mtime);
    }
}
