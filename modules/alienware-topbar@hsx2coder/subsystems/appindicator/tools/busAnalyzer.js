#!/usr/bin/env gjs -m

// Run by StatusNotifierWatcher._seekStatusNotifierItems() in a child process:
// prints one JSON line per StatusNotifierItem object found on the session bus,
// so items that do not re-register with a restarted watcher (after a lock
// cycle or an extension reload) are picked up again.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';

import * as DBusUtils from '../dbusUtils.js';

async function seekStatusNotifierItems() {
    const cancellable = null;
    const bus = Gio.DBus.session;
    const uniqueNames = await DBusUtils.getBusNames(bus, cancellable);

    const stdout = new GioUnix.OutputStream({fd: 1, closeFd: true});
    const introspectName = async name => {
        const nodes = DBusUtils.introspectBusObject(bus, name, cancellable,
            ['org.kde.StatusNotifierItem']);
        const services = [...uniqueNames.get(name)];

        for await (const node of nodes) {
            const {path} = node;
            stdout.write(`${JSON.stringify({services, name, path})}\n`,
                cancellable);
        }
    };
    await Promise.allSettled([...uniqueNames.keys()].map(n => introspectName(n)));
}

function main(_argv) {
    const loop = new GLib.MainLoop(null, false);

    let exitCode = 0;
    seekStatusNotifierItems().catch(e => {
        logError(e);
        exitCode = 1;
    }).finally(() => loop.quit());
    loop.run();

    return exitCode;
}

imports.system.exit(main(ARGV));
