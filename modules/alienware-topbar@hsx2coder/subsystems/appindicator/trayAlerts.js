// Which tray items show a notification. Few apps set the NeedsAttention
// status: most (every Electron app) draw a red badge into the icon itself, so
// the picture has to be looked at. Each new picture is read once, small and
// off the main loop.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as AppIndicator from './appIndicator.js';
import {getBestPixmap} from './pixmapsUtils.js';
import {hasAlertName, hasRedBadge, BADGE_GRID} from './trayFanLogic.js';

// an app that animates its icon is looked at twice a second at most
const SETTLE_MS = 500;

const promisify = (object, method, finish) => (...args) => new Promise((resolve, reject) => {
    object[method](...args, (source, result) => {
        try {
            resolve(source[finish](result));
        } catch (e) {
            reject(e);
        }
    });
});

/** The file behind an icon name, or null for a theme icon or a missing one. */
function iconFile(theme, name) {
    if (!name)
        return null;
    const paths = name.startsWith('/') ? [name]
        : theme ? [`${theme}/${name}.png`, `${theme}/${name}.svg`, `${theme}/${name}`] : [];
    return paths.find(path => GLib.file_test(path, GLib.FileTest.IS_REGULAR)) ?? null;
}

async function fileHasBadge(path, cancellable) {
    const file = Gio.File.new_for_path(path);
    const stream = await promisify(file, 'read_async', 'read_finish')(
        GLib.PRIORITY_DEFAULT_IDLE, cancellable);
    try {
        const pixbuf = await new Promise((resolve, reject) => {
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream,
                BADGE_GRID, BADGE_GRID, true, cancellable, (_source, result) => {
                    try {
                        resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        const data = pixbuf.get_pixels();
        const stride = pixbuf.get_rowstride();
        const channels = pixbuf.get_n_channels();
        return hasRedBadge((x, y) => {
            const at = y * stride + x * channels;
            return [data[at], data[at + 1], data[at + 2], channels > 3 ? data[at + 3] : 255];
        }, pixbuf.get_width(), pixbuf.get_height());
    } finally {
        stream.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, null);
    }
}

function pixmapHasBadge(pixmaps) {
    if (!pixmaps?.n_children())
        return false;
    const {pixmapVariant, width, height, rowStride} = getBestPixmap(pixmaps, BADGE_GRID);
    const data = pixmapVariant.get_data_as_bytes().toArray();
    // ARGB, in network byte order
    return hasRedBadge((x, y) => {
        const at = y * rowStride + x * 4;
        return [data[at + 1], data[at + 2], data[at + 3], data[at]];
    }, width, height);
}

export class TrayAlerts {
    constructor(onChange) {
        this._onChange = onChange;
        this._items = new Map();
    }

    watch(indicator) {
        if (this._items.has(indicator))
            return;
        const item = {badge: false, timeoutId: 0, cancellable: null};
        const queue = () => this._queue(indicator, item);
        item.ids = ['icon', 'reset', 'ready'].map(signal => indicator.connect(signal, queue));
        this._items.set(indicator, item);
        queue();
    }

    unwatch(indicator) {
        const item = this._items.get(indicator);
        if (!item)
            return;
        this._items.delete(indicator);
        if (item.timeoutId)
            GLib.source_remove(item.timeoutId);
        item.cancellable?.cancel();
        for (const id of item.ids) {
            try {
                indicator.disconnect(id);
            } catch {}
        }
    }

    /** True while the item asks to be looked at. */
    has(indicator) {
        return indicator.status === AppIndicator.SNIStatus.NEEDS_ATTENTION ||
            !!this._items.get(indicator)?.badge;
    }

    destroy() {
        for (const indicator of [...this._items.keys()])
            this.unwatch(indicator);
    }

    _queue(indicator, item) {
        if (item.timeoutId)
            return;
        item.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, SETTLE_MS, () => {
            item.timeoutId = 0;
            this._look(indicator, item).catch(e => {
                // apps delete and rewrite these files at will
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.debug(`[tray alerts] ${indicator.uniqueId}: ${e.message}`);
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    async _look(indicator, item) {
        item.cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        item.cancellable = cancellable;

        const {theme, name} = indicator.iconSource;
        let badge = hasAlertName(name);
        if (!badge) {
            const path = iconFile(theme, name);
            if (path)
                badge = await fileHasBadge(path, cancellable);
            else if (!name || name.startsWith('/'))
                badge = pixmapHasBadge(await indicator.fetchIconPixmap(cancellable));
        }

        if (cancellable.is_cancelled() || item.badge === badge)
            return;
        item.badge = badge;
        this._onChange();
    }
}
