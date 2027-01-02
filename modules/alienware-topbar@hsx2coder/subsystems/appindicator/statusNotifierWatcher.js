// This file is part of the AppIndicator/KStatusNotifierItem GNOME Shell extension
//
// This program is free software; you can redistribute it and/or
// modify it under the terms of the GNU General Public License
// as published by the Free Software Foundation; either version 2
// of the License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program; if not, write to the Free Software
// Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as AppIndicator from './appIndicator.js';
import * as IndicatorStatusIcon from './indicatorStatusIcon.js';
import * as Interfaces from './interfaces.js';
import * as PromiseUtils from './promiseUtils.js';
import * as Util from './util.js';
import * as DBusUtils from './dbusUtils.js';
import * as DBusMenu from './dbusMenu.js';

import {DBusProxy} from './dbusProxy.js';
import {isLockAnimating} from '../../../../lib/shieldFx.js';

Gio._promisify(Gio.Subprocess.prototype, 'wait_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_async');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');


// TODO: replace with org.freedesktop and /org/freedesktop when approved
const KDE_PREFIX = 'org.kde';

export const WATCHER_BUS_NAME = `${KDE_PREFIX}.StatusNotifierWatcher`;
const WATCHER_OBJECT = '/StatusNotifierWatcher';

const DEFAULT_ITEM_OBJECT_PATH = '/StatusNotifierItem';

// Known items parked across a screen lock so unlock re-registers them
// immediately without waiting 2s and spawning busAnalyzer.js.
let _parkedItems = null;

export function clearParkedItems() {
    _parkedItems = null;
}

/*
 * The StatusNotifierWatcher class implements the StatusNotifierWatcher dbus object
 */
export class StatusNotifierWatcher {
    constructor(_extension, watchDog) {
        this._watchDog = watchDog;
        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(Interfaces.StatusNotifierWatcher, this);
        try {
            this._dbusImpl.export(Gio.DBus.session, WATCHER_OBJECT);
        } catch (e) {
            Util.Logger.warn(`Failed to export ${WATCHER_OBJECT}`);
            logError(e);
        }
        this._cancellable = new Gio.Cancellable();
        this._everAcquiredName = false;
        this._ownName = Gio.DBus.session.own_name(WATCHER_BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            this._acquiredName.bind(this),
            this._lostName.bind(this));
        this._items = new Map();

        try {
            this._dbusImpl.emit_signal('StatusNotifierHostRegistered', null);
        } catch (e) {
            Util.Logger.warn(`Failed to notify registered host ${WATCHER_OBJECT}`);
        }

        this._seekStatusNotifierItems().catch(e => {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, 'Looking for StatusNotifierItem\'s');
        });
    }

    _acquiredName() {
        this._everAcquiredName = true;
        this._watchDog.nameAcquired = true;
    }

    _lostName() {
        if (this._everAcquiredName)
            Util.Logger.debug(`Lost name${WATCHER_BUS_NAME}`);
        else
            Util.Logger.warn(`Failed to acquire ${WATCHER_BUS_NAME}`);
        this._watchDog.nameAcquired = false;
    }

    async _registerItem(service, busName, objPath) {
        const id = Util.indicatorId(service, busName, objPath);

        if (this._items?.has(id)) {
            Util.Logger.debug(`Item ${id} is already registered`);
            return;
        }

        // A registration can arrive while the watcher is being destroyed.
        if (!this._items)
            return;

        Util.Logger.debug(`Registering StatusNotifierItem ${id}`);

        const indicator = new AppIndicator.AppIndicator(service, busName, objPath);
        try {
            indicator._snwReg = {service, busName, objPath};
            this._items.set(id, indicator);
            this._pendingRestore?.delete(id);
            indicator.connect('destroy', () => this._onIndicatorDestroyed(indicator));

            indicator.connect('name-owner-changed', async () => {
                if (!indicator.hasNameOwner) {
                    try {
                        await new PromiseUtils.TimeoutPromise(500,
                            GLib.PRIORITY_DEFAULT, this._cancellable);
                        if (this._items?.get(id) === indicator && !indicator.hasNameOwner)
                            indicator.destroy();
                    } catch (e) {
                        if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            logError(e);
                    }
                }
            });

            // A second request for this owner must wait for publication too.
            indicator._snwReady = this._publishItem(id, indicator);
            await indicator._snwReady;
            return indicator;
        } catch (e) {
            // A lock or a replacement may already have destroyed this instance.
            if (this._items?.get(id) === indicator) {
                this._items.delete(id);
                indicator.destroy();
            }
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e);
            throw e;
        } finally {
            delete indicator._snwReady;
        }
    }

    async _publishItem(id, indicator) {
        await Util.waitForStartupCompletion(indicator.cancellable);
        if (this._items?.get(id) !== indicator)
            return; // watcher disabled or the service changed owners during startup

        const statusIcon = new IndicatorStatusIcon.IndicatorStatusIcon(indicator);
        try {
            IndicatorStatusIcon.addIconToPanel(statusIcon);
        } catch (e) {
            statusIcon.destroy();
            throw e;
        }

        // The panel owns the icon now. A notification failure doesn't undo it.
        if (this._items?.get(id) !== indicator)
            return;
        indicator._snwPublished = true;
        try {
            this._dbusImpl.emit_signal('StatusNotifierItemRegistered',
                GLib.Variant.new('(s)', [indicator.uniqueId]));
            if (this._items?.get(id) !== indicator)
                return; // synchronous destruction already notified the property change
            this._dbusImpl.emit_property_changed('RegisteredStatusNotifierItems',
                GLib.Variant.new('as', this.RegisteredStatusNotifierItems));
        } catch (e) {
            Util.Logger.warn(`Failed to emit signals: ${e}`);
        }
    }

    async _ensureItemRegistered(service, busName, objPath) {
        const id = Util.indicatorId(service, busName, objPath);
        const item = this._items?.get(id);

        if (item?.busName === busName) {
            if (item._snwReady)
                await item._snwReady;
            else {
                Util.Logger.debug(`Attempting to re-register ${id}; resetting instead`);
                item.reset();
            }
            return item;
        }

        // The same well-known service can be re-registered by a new owner.
        // reset() cannot retarget a proxy bound to the old unique name.
        item?.destroy();
        return this._registerItem(service, busName, objPath);
    }

    async _seekStatusNotifierItems() {
        const cancellable = this._cancellable;
        if (_parkedItems !== null) {
            // Keep the in-flight lookup and the unvisited tail visible to destroy().
            const pending = _parkedItems;
            this._pendingRestore = pending;
            _parkedItems = null;
            for (const [id, {service, busName, objPath}] of pending) {
                if (cancellable.is_cancelled() || !this._items)
                    return;
                try {
                    // A service may have moved even though its old connection is
                    // still alive. Path registrations belong to the sender itself.
                    const [owner] = (await Gio.DBus.session.call(
                        'org.freedesktop.DBus', '/org/freedesktop/DBus',
                        'org.freedesktop.DBus', 'GetNameOwner',
                        new GLib.Variant('(s)', [id === service ? service : busName]),
                        new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE,
                        1000, cancellable)).deepUnpack();
                    // A client can register while we await D-Bus. Only restore
                    // is idempotent; don't reset the live indicator or warn.
                    if (owner !== busName || cancellable.is_cancelled() || !this._items ||
                        !pending.has(id) || this._items.has(id))
                        continue;
                    await this._registerItem(service, busName, objPath);
                } catch (e) {
                    if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        Util.Logger.debug(`Parked StatusNotifierItem ${service} skipped: ${e.message}`);
                } finally {
                    pending.delete(id);
                }
            }
            delete this._pendingRestore;
            return;
        }

        // Some indicators (*coff*, dropbox, *coff*) do not re-register again
        // when the plugin is enabled/disabled, thus we need to manually look
        // for the objects in the session bus that implements the
        // StatusNotifierItem interface... However let's do it after a low
        // priority timeout, and using an external process so that it won't
        // affect startup or memory (as it seems that gjs is not great at
        // handling the memory of the bus analyzer async code).
        await new PromiseUtils.TimeoutSecondsPromise(2, GLib.PRIORITY_LOW, cancellable);
        // Resolved next to this module, not under extension.path: in the
        // suite that is the topbar module root, which does not ship it.
        const busAnalyzer = Gio.File.new_for_uri(import.meta.url).get_parent()
            .resolve_relative_path('tools/busAnalyzer.js').get_path();
        if (!GLib.file_test(busAnalyzer, GLib.FileTest.EXISTS)) {
            Util.Logger.warn(`${busAnalyzer} is missing: tray items that do ` +
                'not register again after a lock or reload stay hidden');
            return;
        }

        const subProcess = Gio.Subprocess.new(['gjs', '-m', busAnalyzer],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);

        // A cancelled read leaves the child running and unreaped, so kill and
        // reap it on every exit path. Only killed when it was not already
        // waited for, to avoid signalling a reaped pid.
        let reaped = false;
        try {
            const stdOut = subProcess.get_stdout_pipe();
            const dataInputStream = new Gio.DataInputStream({base_stream: stdOut});
            const textDecoder = new TextDecoder();

            while (true) {
                // eslint-disable-next-line no-await-in-loop
                const [line] = await dataInputStream.read_line_async(GLib.PRIORITY_DEFAULT,
                    cancellable);
                if (!line)
                    break;

                try {
                    const {services, name, path} = JSON.parse(textDecoder.decode(line));
                    const ids = [null, ...services].map(s => Util.indicatorId(s, name, path));

                    if (!this._items || ids.every(id => !this._items.has(id))) {
                        const service = services.find(s =>
                            s && s.startsWith('org.kde.StatusNotifierItem')) || services[0];
                        const id = Util.indicatorId(
                            path === DEFAULT_ITEM_OBJECT_PATH ? service : null,
                            name, path);
                        Util.Logger.warn(`Using Brute-force mode for StatusNotifierItem ${id}`);
                        // eslint-disable-next-line no-await-in-loop
                        await this._registerItem(service, name, path);
                    }
                } catch (e) {
                    logError(e);
                }
            }

            const [, stdErr] = await subProcess.communicate_async(null, cancellable);
            await subProcess.wait_async(cancellable);
            reaped = true;

            if (subProcess.get_exit_status() !== 0) {
                const errorLines = textDecoder.decode(stdErr.toArray()).split('\n');
                const error = new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED,
                    errorLines[0]);
                error.stack = `${errorLines.slice(3).join('\n')}${error.stack}`;
                throw error;
            }
        } finally {
            if (!reaped) {
                subProcess.force_exit();
                await subProcess.wait_async(null);
            }
        }
    }

    async RegisterStatusNotifierItemAsync(params, invocation) {
        // it would be too easy if all application behaved the same
        // instead, ayatana patched gnome apps to send a path
        // while kde apps send a bus name
        const [service] = params;
        let busName, objPath;

        if (service.charAt(0) === '/') { // looks like a path
            busName = invocation.get_sender();
            objPath = service;
        } else if (service.match(DBusUtils.BUS_ADDRESS_REGEX)) {
            try {
                busName = await DBusUtils.getUniqueBusName(invocation.get_connection(),
                    service, this._cancellable);
            } catch (e) {
                // The app quit (or restarted) between RegisterStatusNotifierItem
                // and our GetNameOwner: expected, the caller gets the error.
                if (e.matches?.(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER) ||
                    e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    Util.Logger.debug(`Registering ${service}: ${e.message}`);
                else
                    logError(e);
            }
            objPath = DEFAULT_ITEM_OBJECT_PATH;
        }

        if (!busName || !objPath) {
            const error = `Impossible to register an indicator for parameters '${
                service.toString()}'`;
            Util.Logger.warn(error);

            invocation.return_dbus_error('org.gnome.gjs.JSError.ValueError',
                error);
            return;
        }

        let indicator;
        try {
            indicator = await this._ensureItemRegistered(service, busName, objPath);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e);
            invocation.return_dbus_error('org.gnome.gjs.JSError.ValueError',
                e.message);
            return;
        }

        // Check at the reply boundary, not only before _ensureItemRegistered
        // resolves. Even a synchronous reset yields to disable or replacement.
        if (!indicator || this._items?.get(indicator.uniqueId) !== indicator) {
            invocation.return_dbus_error('org.freedesktop.DBus.Error.Failed',
                'Registration cancelled: watcher stopped or item replaced');
            return;
        }
        invocation.return_value(null);
    }

    _onIndicatorDestroyed(indicator) {
        const {uniqueId} = indicator;
        if (this._items?.get(uniqueId) !== indicator)
            return;
        this._items.delete(uniqueId);
        if (!indicator._snwPublished)
            return;

        try {
            this._dbusImpl.emit_signal('StatusNotifierItemUnregistered',
                GLib.Variant.new('(s)', [uniqueId]));
            this._dbusImpl.emit_property_changed('RegisteredStatusNotifierItems',
                GLib.Variant.new('as', this.RegisteredStatusNotifierItems));
        } catch (e) {
            Util.Logger.warn(`Failed to emit signals: ${e}`);
        }
    }

    RegisterStatusNotifierHostAsync(_service, invocation) {
        invocation.return_error_literal(
            Gio.DBusError,
            Gio.DBusError.NOT_SUPPORTED,
            'Registering additional notification hosts is not supported');
    }

    IsNotificationHostRegistered() {
        return true;
    }

    get RegisteredStatusNotifierItems() {
        return Array.from(this._items?.values() ?? [])
            .filter(i => i._snwPublished)
            .map(i => i.uniqueId);
    }

    get IsStatusNotifierHostRegistered() {
        return true;
    }

    get ProtocolVersion() {
        return 0;
    }

    destroy() {
        if (this._isDestroyed)
            return;

        if (Main.sessionMode?.isLocked || Main.screenShield?.locked || isLockAnimating()) {
            // Copy before cancellation: late replies only drain this watcher's
            // map. A live registration always supersedes a parked one by id.
            _parkedItems = new Map();
            this._items.forEach((indicator, id) => _parkedItems.set(id, indicator._snwReg));
            for (const [id, reg] of this._pendingRestore ?? []) {
                if (!_parkedItems.has(id))
                    _parkedItems.set(id, reg);
            }
        } else {
            _parkedItems = null;
        }
        delete this._pendingRestore;

        // this doesn't do any sync operation and doesn't allow us to hook up
        // the event of being finished which results in our unholy debounce hack
        // (see extension.js)
        this._items.forEach(indicator => indicator.destroy());
        this._cancellable.cancel();

        try {
            this._dbusImpl.emit_signal('StatusNotifierHostUnregistered', null);
        } catch (e) {
            Util.Logger.warn(`Failed to emit uinregistered signal: ${e}`);
        }

        // unown_name() sends ReleaseName synchronously when the name is held,
        // so it must run before unexport(): the other way round the bus kept
        // routing the well-known name to an object that was already gone.
        // (A second, manual ReleaseName made GIO warn "Unexpected reply 2".)
        Gio.DBus.session.unown_name(this._ownName);
        // The name is ours no more; without this a quick re-enable waited
        // for the watchdog's 'vanished' before recreating the watcher.
        this._watchDog.nameAcquired = false;

        try {
            this._dbusImpl.unexport();
        } catch (e) {
            Util.Logger.warn(`Failed to unexport watcher object: ${e}`);
        }

        DBusMenu.DBusClient.destroy();
        AppIndicator.AppIndicatorProxy.destroy();
        DBusProxy.destroy();
        if (!_parkedItems)
            Util.destroyDefaultTheme();

        this._dbusImpl.run_dispose();
        delete this._dbusImpl;

        delete this._items;
        this._isDestroyed = true;
    }
}
