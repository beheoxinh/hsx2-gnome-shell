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
/* exported call, mayRead */
'use strict';
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

const MOUNTS_TTL_US = 2 * GLib.USEC_PER_SEC;
let autofsFolders = new Set();
let autofsReadAt = 0;

/**
 * Calls `${method}_async` and `${method}_finish` of a GIO object as a promise.
 */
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

// The mount points nothing is mounted on yet.
function readAutofsFolders() {
    const types = new Map(); // of the mount on top
    try {
        const [, bytes] = GLib.file_get_contents('/proc/self/mountinfo');
        for (const line of new TextDecoder().decode(bytes).split('\n')) {
            const fields = line.split(' ');
            const separator = fields.indexOf('-');
            if (separator > 0) {
                const path = fields[4].replace(/\\(\d{3})/g, (_match, code) => String.fromCharCode(parseInt(code, 8)));
                types.set(path, fields[separator + 1]);
            }
        }
    } catch (e) {
        print(`Cannot read the mount points: ${e.message}`);
    }
    return new Set([...types].filter(([, type]) => type === 'autofs').map(([path]) => path));
}

// Reading an autofs directory would mount what it stands for. The mount points
// are read for all files asked about together: looking each one up costs more.
function isAutofs(file) {
    const now = GLib.get_monotonic_time();
    if (!autofsReadAt || now - autofsReadAt > MOUNTS_TTL_US) {
        autofsFolders = readAutofsFolders();
        autofsReadAt = now;
    }
    const path = file.get_path();
    return path !== null && autofsFolders.has(path);
}

/**
 * Whether the contents of a folder may be read in the background. Slow file
 * systems are left alone, as Nautilus does, unless `includeRemote`.
 */
async function mayRead(file, includeRemote, cancellable) {
    if (isAutofs(file))
        return false;
    let info;
    try {
        info = await call(file, 'query_filesystem_info',
            'filesystem::remote,filesystem::use-preview', GLib.PRIORITY_LOW, cancellable);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            throw e;
        return true; // unknown: taken as local, like Nautilus does
    }
    const preview = info.get_attribute_uint32('filesystem::use-preview');
    if (preview === Gio.FilesystemPreviewType.NEVER)
        return false;
    return includeRemote || preview === Gio.FilesystemPreviewType.IF_LOCAL ||
        !info.get_attribute_boolean('filesystem::remote');
}
