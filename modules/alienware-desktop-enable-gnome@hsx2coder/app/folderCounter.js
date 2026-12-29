/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2025 Alienware Suite contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
/* exported FolderCounter */
'use strict';
const Gio = imports.gi.Gio;
const GioUnix = imports.gi.GioUnix;
const GLib = imports.gi.GLib;

const BATCH = 100;
const SETTLE_MS = 300;
// A folder that changes all the time is read for at most a tenth of the time.
const REST_FACTOR = 10;

function call(object, method, ...args) {
    return new Promise((resolve, reject) => {
        object[`${method}_async`](...args, (source, result) => {
            try {
                resolve(source[`${method}_finish`](result));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/* Knows how many files each folder on the desktop has and keeps that number up
 * to date. It follows the rules of Nautilus: hidden files count only when they
 * are shown, and slow file systems are left alone unless the user wants them.
 *
 * onChanged(uri, contentsChanged) tells that there is something new to show;
 * contentsChanged also means a new modification time. */
var FolderCounter = class {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._folders = new Map();
        this._rules = {countItems: true, includeRemote: false, showHidden: false};
    }

    setRules(rules) {
        if (Object.keys(rules).every(name => rules[name] === this._rules[name]))
            return;
        this._rules = {...this._rules, ...rules};
        const folders = [...this._folders.values()];
        this.sync([]);
        this.sync(folders);
    }

    getCount(uri) {
        return this._folders.get(uri)?.count ?? null;
    }

    /* `folders` are the ones to follow from now on: [{uri, file, id}]. The id
     * tells a folder from another one that took its place. */
    sync(folders) {
        const wanted = new Map(folders.map(folder => [folder.uri, folder]));
        for (const [uri, entry] of this._folders) {
            if (wanted.get(uri)?.id !== entry.id)
                this._drop(uri);
        }
        for (const [uri, {file, id}] of wanted) {
            const entry = this._folders.get(uri);
            if (!entry)
                this._follow(uri, file, id);
            else if (entry.followed && !entry.monitor)
                this._schedule(entry); // it cannot be watched, so look again
        }
    }

    _follow(uri, file, id) {
        const entry = {
            uri, file, id,
            count: null,
            followed: false,
            monitor: null,
            timer: 0,
            reading: false,
            changed: false,
            restUntil: 0,
            cancellable: new Gio.Cancellable(),
        };
        this._folders.set(uri, entry);
        this._start(entry).catch(e => this._report(entry, e));
    }

    _drop(uri) {
        const entry = this._folders.get(uri);
        this._folders.delete(uri);
        entry.cancellable.cancel();
        entry.monitor?.cancel();
        entry.monitor = null;
        if (entry.timer)
            GLib.source_remove(entry.timer);
        entry.timer = 0;
    }

    async _start(entry) {
        if (!await this._mayRead(entry) || entry.cancellable.is_cancelled())
            return;
        entry.followed = true;
        try {
            entry.monitor = entry.file.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            entry.monitor.connect('changed', (monitor, file, otherFile, event) => {
                switch (event) {
                case Gio.FileMonitorEvent.CREATED:
                case Gio.FileMonitorEvent.DELETED:
                case Gio.FileMonitorEvent.MOVED_IN:
                case Gio.FileMonitorEvent.MOVED_OUT:
                case Gio.FileMonitorEvent.RENAMED:
                    entry.changed = true;
                    this._schedule(entry);
                }
            });
        } catch (e) {
            this._report(entry, e);
        }
        await this._read(entry);
    }

    async _mayRead(entry) {
        if (this._isAutofs(entry.file))
            return false;
        let info;
        try {
            info = await call(entry.file, 'query_filesystem_info',
                'filesystem::remote,filesystem::use-preview', GLib.PRIORITY_LOW, entry.cancellable);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            return true; // unknown: taken as local, like Nautilus does
        }
        const preview = info.get_attribute_uint32('filesystem::use-preview');
        if (preview === Gio.FilesystemPreviewType.NEVER)
            return false;
        return this._rules.includeRemote || preview === Gio.FilesystemPreviewType.IF_LOCAL ||
            !info.get_attribute_boolean('filesystem::remote');
    }

    // Reading an autofs directory would mount what it stands for.
    _isAutofs(file) {
        const path = file.get_path();
        const mount = path ? GioUnix.mount_entry_at(path)[0] : null;
        return mount !== null && GioUnix.mount_get_fs_type(mount) === 'autofs';
    }

    _schedule(entry) {
        if (entry.timer || entry.reading)
            return;
        const rest = Math.ceil((entry.restUntil - GLib.get_monotonic_time()) / 1000);
        entry.timer = GLib.timeout_add(GLib.PRIORITY_LOW, Math.max(SETTLE_MS, rest), () => {
            entry.timer = 0;
            this._read(entry).catch(e => this._report(entry, e));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _read(entry) {
        const contentsChanged = entry.changed;
        entry.changed = false;
        entry.reading = true;
        const start = GLib.get_monotonic_time();
        let count = null;
        try {
            if (this._rules.countItems)
                count = await this._count(entry);
        } catch (e) {
            // not readable: Nautilus shows no number either
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PERMISSION_DENIED) &&
                !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        } finally {
            entry.reading = false;
        }
        if (entry.cancellable.is_cancelled())
            return;
        const now = GLib.get_monotonic_time();
        entry.restUntil = now + (now - start) * REST_FACTOR;
        if (count !== entry.count || contentsChanged) {
            entry.count = count;
            this._onChanged(entry.uri, contentsChanged);
        }
        if (entry.changed)
            this._schedule(entry);
    }

    async _count({file, cancellable}) {
        const enumerator = await call(file, 'enumerate_children',
            'standard::name,standard::is-hidden,standard::is-backup',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, cancellable);
        let count = 0;
        try {
            while (true) {
                // eslint-disable-next-line no-await-in-loop
                const infos = await call(enumerator, 'next_files', BATCH, GLib.PRIORITY_LOW, cancellable);
                if (infos.length === 0)
                    return count;
                for (const info of infos) {
                    if (this._rules.showHidden || !(info.get_is_hidden() || info.get_is_backup()))
                        count++;
                }
            }
        } finally {
            enumerator.close_async(GLib.PRIORITY_LOW, null, null);
        }
    }

    _report(entry, e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            print(`Cannot follow the contents of ${entry.uri}: ${e.message}`);
    }
};
