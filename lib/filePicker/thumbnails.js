// Thumbnails through GNOME's thumbnailers, into the cache Files also uses.
import Gio from 'gi://Gio';
import GnomeDesktop from 'gi://GnomeDesktop?version=4.0';

import {fileOf} from './files.js';

const factoryProto = GnomeDesktop.DesktopThumbnailFactory.prototype;
for (const name of ['generate_thumbnail', 'save_thumbnail', 'create_failed_thumbnail'])
    Gio._promisify(factoryProto, `${name}_async`, `${name}_finish`);

const PARALLEL = 4;

export class Thumbnails {
    constructor() {
        this._factory = GnomeDesktop.DesktopThumbnailFactory.new(
            GnomeDesktop.DesktopThumbnailSize.LARGE);
        this._cancellable = new Gio.Cancellable();
        this._known = new Map();
        this._queue = [];
        this._running = 0;
    }

    destroy() {
        this._cancellable.cancel();
        this._queue = [];
        this._known.clear();
    }

    /** Resolves to the thumbnail's path, or null. Never rejects. */
    request(info) {
        const uri = fileOf(info).get_uri();
        const mtime = info.get_modification_date_time()?.to_unix() ?? 0;
        const key = `${mtime} ${uri}`;
        let promise = this._known.get(key);
        if (!promise) {
            promise = new Promise(resolve => this._queue.push(
                {uri, mtime, type: info.get_content_type(), resolve}));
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

    async _make({uri, mtime, type}) {
        const factory = this._factory;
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
