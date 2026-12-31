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

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Cogl from 'gi://Cogl';

import * as Params from 'resource:///org/gnome/shell/misc/params.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import * as DBusUtils from './dbusUtils.js';
import * as IconCache from './iconCache.js';
import * as Util from './util.js';
import * as Interfaces from './interfaces.js';
import * as PixmapsUtils from './pixmapsUtils.js';
import * as PromiseUtils from './promiseUtils.js';
import * as SettingsManager from './settingsManager.js';
import {DBusProxy} from './dbusProxy.js';
import {findCustomIconRule} from './customIconMatch.js';
import {appIdsFromUnit, appUnitPath, cgroupPath, parentPidFromStat} from './systemdUnit.js';
import {passThrough} from '../../../../lib/guard.js';

Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(GdkPixbuf.Pixbuf, 'get_file_info_async');
Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_at_scale_async',
    'new_from_stream_finish');
Gio._promisify(St.IconInfo.prototype, 'load_symbolic_async');
Gio._promisify(Gio.DBusConnection.prototype, 'call');

const MAX_UPDATE_FREQUENCY = 30; // In ms
const FALLBACK_ICON_NAME = 'image-loading-symbolic';
// Drawn once the item's own icon could not be loaded and no desktop app
// matches it: a generic application, not "loading" dots that never go away.
const MISSING_ICON_NAME = 'application-x-executable-symbolic';
const PIXMAPS_FORMAT = Cogl.PixelFormat.ARGB_8888;

// Executables shared by many apps, or wrappers that start one inside its
// unit: matching a desktop file on their name would pick an unrelated app.
const GENERIC_EXECUTABLES =
    /^(python[\d.]*|node(js)?|electron\d*|java|sh|bash|dash|zsh|perl|ruby|gjs|mono|wine.*|bwrap|flatpak(-spawn)?|env|nohup|setsid)$/;

const _pidAppCache = new Map();
const MAX_PID_APP_CACHE = 128;

function readProcFileAsync(pid, name, cancellable) {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(`/proc/${pid}/${name}`);
        file.load_contents_async(cancellable ?? null, (_f, res) => {
            try {
                const [ok, bytes] = file.load_contents_finish(res);
                resolve(ok ? new TextDecoder().decode(bytes) : '');
            } catch {
                resolve(''); // process gone, cancelled, or not ours to inspect
            }
        });
    });
}

function exeNameAsync(pid, cancellable) {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(`/proc/${pid}/exe`);
        file.query_info_async('standard::symlink-target',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT, cancellable ?? null, (_f, res) => {
                try {
                    const info = file.query_info_finish(res);
                    const target = info.get_symlink_target() ?? '';
                    resolve(target
                        ? GLib.path_get_basename(target).replace(/ \(deleted\)$/, '')
                        : '');
                } catch {
                    resolve('');
                }
            });
    });
}

// Whether the process is the one its app unit was started for, not one
// that app started (a terminal's shell, an IDE's or an assistant's
// commands): above it inside the unit there are only wrappers (sh, env…).
async function isUnitMainProcess(pid, unit, cancellable) {
    let parent = parentPidFromStat(await readProcFileAsync(pid, 'stat', cancellable));
    for (let depth = 0; parent > 1 && depth < 32; depth++) {
        if (cancellable?.is_cancelled())
            return false;
        const path = cgroupPath(await readProcFileAsync(parent, 'cgroup', cancellable));
        if (path !== unit && !path.startsWith(`${unit}/`))
            return true;
        if (!GENERIC_EXECUTABLES.test(await exeNameAsync(parent, cancellable)))
            return false;
        parent = parentPidFromStat(await readProcFileAsync(parent, 'stat', cancellable));
    }
    return true;
}

const PEER_GONE_ERRORS = [
    Gio.DBusError.NAME_HAS_NO_OWNER,
    Gio.DBusError.SERVICE_UNKNOWN,
    Gio.DBusError.UNKNOWN_OBJECT,
    Gio.DBusError.UNKNOWN_INTERFACE,
    Gio.DBusError.UNKNOWN_METHOD,
    Gio.DBusError.UNKNOWN_PROPERTY,
];

/* A tray app that quits, restarts or drops an object while a call is in
 * flight answers with one of these. It is routine, so callers log it at
 * debug level instead of an ERROR with a stack trace. */
function isPeerGoneError(e) {
    if (PEER_GONE_ERRORS.some(code => e?.matches?.(Gio.DBusError, code)))
        return true;
    return e instanceof GLib.Error && Gio.DBusError.is_remote_error(e) &&
        Gio.DBusError.get_remote_error(e) ===
            'org.freedesktop.DBus.Properties.Error.PropertyNotFound';
}

export const SNICategory = Object.freeze({
    APPLICATION: 'ApplicationStatus',
    COMMUNICATIONS: 'Communications',
    SYSTEM: 'SystemServices',
    HARDWARE: 'Hardware',
});

export const SNIStatus = Object.freeze({
    PASSIVE: 'Passive',
    ACTIVE: 'Active',
    NEEDS_ATTENTION: 'NeedsAttention',
});

const SNIconType = Object.freeze({
    NORMAL: 0,
    ATTENTION: 1,
    OVERLAY: 2,

    toPropertyName: (iconType, params = {isPixbuf: false}) => {
        let propertyName = 'Icon';

        if (iconType === SNIconType.OVERLAY)
            propertyName = 'OverlayIcon';
        else if (iconType === SNIconType.ATTENTION)
            propertyName = 'AttentionIcon';

        return `${propertyName}${params.isPixbuf ? 'Pixmap' : 'Name'}`;
    },
});

export const AppIndicatorProxy = GObject.registerClass(
class AppIndicatorProxy extends DBusProxy {
    static get interfaceInfo() {
        if (!this._interfaceInfo) {
            this._interfaceInfo = Gio.DBusInterfaceInfo.new_for_xml(
                Interfaces.StatusNotifierItem);
        }
        return this._interfaceInfo;
    }

    static get OPTIONAL_PROPERTIES() {
        return [
            'XAyatanaLabel',
            'XAyatanaLabelGuide',
            'XAyatanaOrderingIndex',
            'IconAccessibleDesc',
            'AttentionAccessibleDesc',
        ];
    }

    static get TUPLE_TYPE() {
        if (!this._tupleType)
            this._tupleType = new GLib.VariantType('()');

        return this._tupleType;
    }

    static destroy() {
        delete this._interfaceInfo;
        delete this._tupleType;
    }

    _init(busName, objectPath) {
        const {interfaceInfo} = AppIndicatorProxy;

        super._init(busName, objectPath, interfaceInfo,
            Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES);

        this.set_cached_property('Status',
            new GLib.Variant('s', SNIStatus.PASSIVE));


        this._accumulatedProperties = new Set();
        this._cancellables = new Map();
        this._changedProperties = Object.create(null);
    }

    async initAsync(cancellable) {
        await super.initAsync(cancellable);

        this._setupProxyPropertyList();
    }

    destroy() {
        const cachedProperties = this.get_cached_property_names();
        if (cachedProperties) {
            cachedProperties.forEach(propertyName =>
                this.set_cached_property(propertyName, null));
        }

        super.destroy();
    }

    _onNameOwnerChanged() {
        this._resetNeededProperties();

        if (!this.gNameOwner)
            this._cancelRefreshProperties();
        else
            this._setupProxyPropertyList();
    }

    _setupProxyPropertyList() {
        this._propertiesList =
            (this.get_cached_property_names() || []).filter(p =>
                this.gInterfaceInfo.properties.some(pInfo => pInfo.name === p));

        if (this._propertiesList.length) {
            AppIndicatorProxy.OPTIONAL_PROPERTIES.forEach(
                p => this._addExtraProperty(p));
        }
    }

    _addExtraProperty(name) {
        if (this._propertiesList.includes(name))
            return;

        if (!(name in this)) {
            Object.defineProperty(this, name, {
                configurable: false,
                enumerable: true,
                get: () => {
                    const v = this.get_cached_property(name);
                    return v ? v.deep_unpack() : null;
                },
            });
        }

        this._propertiesList.push(name);
    }

    _signalToPropertyName(signal) {
        if (signal.startsWith('New'))
            return signal.substr(3);
        else if (signal.startsWith('XAyatanaNew'))
            return `XAyatana${signal.substr(11)}`;

        return null;
    }

    // The Author of the spec didn't like the PropertiesChanged signal, so he invented his own
    async _refreshOwnProperties(prop) {
        await Promise.all(
            [prop, `${prop}Name`, `${prop}Pixmap`, `${prop}AccessibleDesc`].filter(p =>
                this._propertiesList.includes(p)).map(async p => {
                try {
                    await this.refreshProperty(p, {
                        skipEqualityCheck: p.endsWith('Pixmap'),
                    });
                } catch (e) {
                    if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    // Peers legitimately drop properties (a StatusNotifier item
                    // may never export an optional one, or may lose it while
                    // running) and may quit between the signal and our Get.
                    if (isPeerGoneError(e)) {
                        Util.Logger.debug(`${this.gName}: ${p} unavailable: ${e.message}`);
                        return;
                    }
                    const isRemoteDbError = e instanceof GLib.Error &&
                        (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.DBUS_ERROR) ||
                         Gio.DBusError.is_remote_error(e));
                    if (!AppIndicatorProxy.OPTIONAL_PROPERTIES.includes(p) || !isRemoteDbError)
                        logError(e);
                }
            }));
    }

    _onSignal(sender, signal, ...args) {
        this._onSignalAsync(sender, signal, ...args).catch(e => {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, `Error while processing signal '${signal}'`);
        });
    }

    async _onSignalAsync(_sender, signal, params) {
        const property = this._signalToPropertyName(signal);
        if (!property)
            return;

        if (this.status === SNIStatus.PASSIVE &&
            ![...AppIndicator.NEEDED_PROPERTIES, 'Status'].includes(property)) {
            this._accumulatedProperties.add(property);
            return;
        }

        const cancellable = this._cancellable;

        if (!params.get_type().equal(AppIndicatorProxy.TUPLE_TYPE)) {
            // If the property includes arguments, we can just queue the signal emission
            const [value] = params.unpack();
            try {
                await this._queuePropertyUpdate(property, value);
            } catch (e) {
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw e;
            }

            if (!this._accumulatedProperties.size)
                return;
        } else {
            this._accumulatedProperties.add(property);
        }

        if (this._signalsAccumulator)
            return;

        this._signalsAccumulator = new PromiseUtils.TimeoutPromise(
            MAX_UPDATE_FREQUENCY, GLib.PRIORITY_DEFAULT_IDLE, cancellable);
        try {
            await this._signalsAccumulator;
            const refreshPropertiesPromises =
                [...this._accumulatedProperties].map(p =>
                    this._refreshOwnProperties(p));
            this._accumulatedProperties.clear();
            await Promise.all(refreshPropertiesPromises);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
        } finally {
            delete this._signalsAccumulator;
        }
    }

    _resetNeededProperties() {
        AppIndicator.NEEDED_PROPERTIES.forEach(p =>
            this.set_cached_property(p, null));
    }

    async refreshAllProperties() {
        const cancellableName = 'org.freedesktop.DBus.Properties.GetAll';
        const cancellable = this._cancelRefreshProperties({
            propertyName: cancellableName,
            addNew: true,
        });

        try {
            const [valuesVariant] = (await this.getProperties(
                cancellable)).deep_unpack();

            this._cancellables.delete(cancellableName);

            await Promise.all(
                Object.entries(valuesVariant).map(([propertyName, valueVariant]) =>
                    this._queuePropertyUpdate(propertyName, valueVariant, {
                        skipEqualityCheck: true,
                        cancellable,
                    })));
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                // the property may not even exist, silently ignore it
                Util.Logger.debug(`While refreshing all properties: ${e}`);

                this.get_cached_property_names().forEach(propertyName =>
                    this.set_cached_property(propertyName, null));

                this._cancellables.delete(cancellableName);
                // passThrough(): AppIndicatorProxy is wrapped by guard.js, so a
                // bare throw gets logged and swallowed before callers can react.
                throw passThrough(e);
            }
        } finally {
            // The entry is removed from _cancellables on success, so nothing
            // else will cancel it; without this its parent handler lives on
            // the proxy's cancellable for every refresh.
            cancellable.disconnectFromParent();
        }
    }

    async refreshProperty(propertyName, params) {
        params = Params.parse(params, {
            skipEqualityCheck: false,
        });

        const cancellable = this._cancelRefreshProperties({
            propertyName,
            addNew: true,
        });

        try {
            const [valueVariant] = (await this.getProperty(
                propertyName, cancellable)).deep_unpack();

            this._cancellables.delete(propertyName);
            await this._queuePropertyUpdate(propertyName, valueVariant,
                Object.assign(params, {cancellable}));
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                // the property may not even exist, silently ignore it
                Util.Logger.debug(`Error when calling 'Get(${propertyName})' ` +
                    `in ${this.gName}, ${this.gObjectPath}, ` +
                    `org.freedesktop.DBus.Properties, ${this.gInterfaceName} ` +
                    `while refreshing property ${propertyName}: ${e}\n` +
                    `${e.stack}`);
                this.set_cached_property(propertyName, null);
                this._cancellables.delete(propertyName);
                delete this._changedProperties[propertyName];
                // passThrough(): callers filter optional/peer-gone errors and
                // retry needed properties; letting guard.js swallow it breaks both.
                throw passThrough(e);
            }
        } finally {
            cancellable.disconnectFromParent();
        }
    }

    async _queuePropertyUpdate(propertyName, value, params) {
        params = Params.parse(params, {
            skipEqualityCheck: false,
            cancellable: null,
        });

        if (!params.skipEqualityCheck) {
            const cachedProperty = this.get_cached_property(propertyName);

            if (value && cachedProperty &&
                value.equal(this.get_cached_property(propertyName)))
                return;
        }

        this.set_cached_property(propertyName, value);

        // synthesize a batched property changed event
        this._changedProperties[propertyName] = value;

        if (!this._propertiesEmitTimeout || !this._propertiesEmitTimeout.pending()) {
            const createdCancellable = !params.cancellable;
            if (createdCancellable) {
                params.cancellable = this._cancelRefreshProperties({
                    propertyName,
                    addNew: true,
                });
            }
            this._propertiesEmitTimeout = new PromiseUtils.TimeoutPromise(
                MAX_UPDATE_FREQUENCY * 2, GLib.PRIORITY_DEFAULT_IDLE, params.cancellable);
            try {
                await this._propertiesEmitTimeout;
            } finally {
                if (createdCancellable && params.cancellable) {
                    params.cancellable.disconnectFromParent();
                    if (this._cancellables.get(propertyName) === params.cancellable)
                        this._cancellables.delete(propertyName);
                }
            }

            if (Object.keys(this._changedProperties).length) {
                this.emit('g-properties-changed', GLib.Variant.new('a{sv}',
                    this._changedProperties), []);
                this._changedProperties = Object.create(null);
            }
        }
    }

    _cancelRefreshProperties(params) {
        params = Params.parse(params, {
            propertyName: undefined,
            addNew: false,
        });

        if (!this._cancellables.size && !params.addNew)
            return null;

        if (params.propertyName !== undefined) {
            let cancellable = this._cancellables.get(params.propertyName);
            if (cancellable) {
                cancellable.cancel();

                if (!params.addNew)
                    this._cancellables.delete(params.propertyName);
            }

            if (params.addNew) {
                cancellable = new Util.CancellableChild(this._cancellable);
                this._cancellables.set(params.propertyName, cancellable);
                return cancellable;
            }
        } else {
            this._cancellables.forEach(c => c.cancel());
            this._cancellables.clear();
            this._changedProperties = Object.create(null);
        }

        return null;
    }
});

/**
 * the AppIndicator class serves as a generic container for indicator information and functions common
 * for every displaying implementation (IndicatorMessageSource and IndicatorStatusIcon)
 */
export class AppIndicator extends Signals.EventEmitter {
    static get NEEDED_PROPERTIES() {
        return ['Id', 'Menu'];
    }

    constructor(service, busName, object) {
        super();

        this.isReady = false;
        this.busName = busName;
        this._uniqueId = Util.indicatorId(service, busName, object);

        this._cancellable = new Gio.Cancellable();
        this._proxy = new AppIndicatorProxy(busName, object);
        this._invalidatedPixmapsIcons = new Set();

        this._setupProxy().catch(logError);
        Util.connectSmart(this._proxy, 'g-properties-changed', this, this._onPropertiesChanged);
        Util.connectSmart(this._proxy, 'notify::g-name-owner', this, this._nameOwnerChanged);

        if (this.uniqueId === service) {
            this._nameWatcher = new Util.NameWatcher(service);
            Util.connectSmart(this._nameWatcher, 'changed', this, this._nameOwnerChanged);
        }
    }

    async _setupProxy() {
        const cancellable = this._cancellable;

        try {
            await this._proxy.initAsync(cancellable);
            this._checkIfReady();
            await this._checkNeededProperties();
        } catch (e) {
            // Cancelled means we are being destroyed: the proxy is gone, so
            // the introspection below would only throw on a null proxy.
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            // An app that quits right after registering is routine, not an
            // error worth a stack trace in the journal.
            if (isPeerGoneError(e))
                Util.Logger.debug(`${this._uniqueId} vanished during init: ${e.message}`);
            else
                logError(e, `While initalizing proxy for ${this._uniqueId}`);
            this.destroy();
            return;
        }

        if (cancellable.is_cancelled() || !this._proxy)
            return;

        // We try to lookup the activate method to see if the app supports it
        try {
            const introspectionVariant = await this._proxy.gConnection.call(
                this._proxy.gNameOwner, this._proxy.gObjectPath,
                'org.freedesktop.DBus.Introspectable', 'Introspect', null, null,
                Gio.DBusCallFlags.NONE, -1, cancellable);
            const [introspectionXml] = introspectionVariant.deep_unpack();
            const nodeInfo = Gio.DBusNodeInfo.new_for_xml(introspectionXml);
            const interfaceInfo = nodeInfo.lookup_interface(this._proxy.gInterfaceName);
            this.supportsActivation = !!interfaceInfo.lookup_method('Activate');
            this._hasAyatanaSecondaryActivate =
                !!interfaceInfo.lookup_method('XAyatanaSecondaryActivate');
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                Util.Logger.debug(
                    `${this.uniqueId}, check for Activation support: ${e.message}`);
            }
        }

        try {
            this._commandLine = await DBusUtils.getProcessName(this.busName,
                cancellable, GLib.PRIORITY_LOW);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                Util.Logger.debug(
                    `${this.uniqueId}, failed getting command line: ${e.message}`);
            }
        }
    }

    // The desktop app behind this item, whose icon is shown when the item's
    // own one cannot be loaded. Looked up once; resolves to null when no
    // desktop file matches.
    lookupApp() {
        this._appLookup ??= this._findApp().catch(e => {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                Util.Logger.debug(`${this.uniqueId}, no app found: ${e.message}`);
            return null;
        });
        return this._appLookup;
    }

    async _findApp() {
        if (this._destroyed)
            return null;
        const pid = await DBusUtils.getProcessId(this.busName, this._cancellable);
        if (this._destroyed)
            return null;
        const cacheKey = pid ? `${pid}:${this.busName}:${this._id ?? ''}` : null;
        if (cacheKey && _pidAppCache.has(cacheKey))
            return _pidAppCache.get(cacheKey);
        const cacheAndReturn = app => {
            if (cacheKey && app) {
                if (_pidAppCache.size >= MAX_PID_APP_CACHE)
                    _pidAppCache.delete(_pidAppCache.keys().next().value);
                _pidAppCache.set(cacheKey, app);
            }
            return app;
        };
        const tracked = pid
            ? Shell.WindowTracker.get_default().get_app_from_pid(pid) : null;
        if (tracked)
            return cacheAndReturn(tracked);

        const names = [];
        const exe = pid ? await exeNameAsync(pid, this._cancellable) : '';
        if (this._destroyed)
            return null;
        if (exe && !GENERIC_EXECUTABLES.test(exe))
            names.push(exe);
        names.push(this.title, this.id);

        const appSystem = Shell.AppSystem.get_default();
        for (const name of new Set(names.filter(Boolean))) {
            const app = appSystem.lookup_startup_wmclass(name) ??
                appSystem.lookup_desktop_wmclass(name) ??
                appSystem.lookup_app(`${name}.desktop`);
            if (app)
                return cacheAndReturn(app);
        }

        // Last, the systemd unit the app was launched in, named after its
        // desktop file. The unit also holds whatever the app started (a
        // terminal's shell, an IDE's run), which must not get its icon.
        const unit = pid ? appUnitPath(cgroupPath(await readProcFileAsync(pid, 'cgroup', this._cancellable))) : '';
        if (this._destroyed || !unit || !(await isUnitMainProcess(pid, unit, this._cancellable)))
            return null;
        for (const appId of appIdsFromUnit(unit)) {
            const app = appSystem.lookup_app(`${appId}.desktop`);
            const categories = app?.get_app_info()?.get_categories() ?? '';
            if (app && !categories.split(';').includes('TerminalEmulator'))
                return cacheAndReturn(app);
        }
        return null;
    }

    _checkIfReady() {
        const wasReady = this.isReady;
        let isReady = false;

        if (this.hasNameOwner && this.id && this._menuKnown)
            isReady = true;

        this.isReady = isReady;

        if (this.isReady && !wasReady) {
            if (this._delayCheck) {
                this._delayCheck.cancel();
                delete this._delayCheck;
            }

            this.emit('ready');
            return true;
        }

        return false;
    }

    // "/NO_DBUSMENU" is an answer too: such an item is complete without a menu
    get _menuKnown() {
        return !!this.menuPath || this._proxy.Menu === '/NO_DBUSMENU';
    }

    async _checkNeededProperties() {
        if (this.id && this._menuKnown)
            return true;

        const MAX_RETRIES = 3;
        const cancellable = this._cancellable;
        for (let checks = 0; checks < MAX_RETRIES; ++checks) {
            this._delayCheck = new PromiseUtils.TimeoutSecondsPromise(1,
                GLib.PRIORITY_DEFAULT_IDLE, cancellable);
            // eslint-disable-next-line no-await-in-loop
            await this._delayCheck;

            try {
                // eslint-disable-next-line no-await-in-loop
                await Promise.all(AppIndicator.NEEDED_PROPERTIES.map(p =>
                    this._proxy.refreshProperty(p)));
            } catch (e) {
                if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw e;

                if (checks < MAX_RETRIES - 1)
                    continue;

                throw e;
            }

            if (this.id && this._menuKnown)
                break;
        }

        return this.id && this._menuKnown;
    }

    async _nameOwnerChanged() {
        if (!this.hasNameOwner) {
            this._checkIfReady();
        } else {
            try {
                await this._checkNeededProperties();
            } catch (e) {
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    Util.Logger.warn(`${this.uniqueId}, Impossible to get basic properties: ${e}`);
                    this.checkAlive();
                }
            }
        }

        this.emit('name-owner-changed');
    }

    // public property getters
    get title() {
        return this._proxy.Title;
    }

    get id() {
        return this._proxy.Id;
    }

    get uniqueId() {
        return this._uniqueId;
    }

    get status() {
        return this._proxy.Status;
    }

    get label() {
        return this._proxy.XAyatanaLabel || null;
    }

    get accessibleName() {
        const accessibleDesc = this.status === SNIStatus.NEEDS_ATTENTION
            ? this._proxy.AccessibleDesc : this._proxy.IconAccessibleDesc;

        return accessibleDesc || this.title;
    }

    get menuPath() {
        if (this._proxy.Menu === '/NO_DBUSMENU')
            return null;

        return this._proxy.Menu;
    }

    get attentionIcon() {
        return {
            theme: this._proxy.IconThemePath,
            name: this._proxy.AttentionIconName,
            pixmap: this._getPixmapProperty(SNIconType.ATTENTION),
        };
    }

    get icon() {
        return {
            theme: this._proxy.IconThemePath,
            name: this._proxy.IconName,
            pixmap: this._getPixmapProperty(SNIconType.NORMAL),
        };
    }

    /** The name of the current picture, without touching the pixmap cache. */
    get iconSource() {
        return {
            theme: this._proxy?.IconThemePath,
            name: this._proxy?.IconName,
        };
    }

    /**
     * The item's IconPixmap read from the app: the cached one is dropped once
     * the bar has drawn it.
     *
     * @param {Gio.Cancellable} cancellable
     * @returns {Promise<GLib.Variant|null>}
     */
    fetchIconPixmap(cancellable) {
        const proxy = this._proxy;
        if (!proxy)
            return Promise.resolve(null);
        return new Promise((resolve, reject) => {
            proxy.g_connection.call(proxy.g_name_owner, proxy.g_object_path,
                'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', [proxy.g_interface_name, 'IconPixmap']),
                new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, cancellable,
                (connection, result) => {
                    try {
                        resolve(connection.call_finish(result).get_child_value(0).get_variant());
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    get overlayIcon() {
        return {
            theme: this._proxy.IconThemePath,
            name: this._proxy.OverlayIconName,
            pixmap: this._getPixmapProperty(SNIconType.OVERLAY),
        };
    }

    get hasOverlayIcon() {
        const {name, pixmap} = this.overlayIcon;

        return name || (pixmap && pixmap.n_children());
    }

    get hasNameOwner() {
        if (this._nameWatcher && !this._nameWatcher.nameOnBus)
            return false;
        return !!this._proxy.g_name_owner;
    }

    get cancellable() {
        return this._cancellable;
    }

    async checkAlive() {
        // Some applications (hey electron!) just remove the indicator object
        // from bus after hiding it, without closing its bus name, so we are
        // not able to understand whe they're gone.
        // Thus we just kill it when an expected well-known method is failing.
        if (this.status !== SNIStatus.PASSIVE && this._checkIfReady()) {
            if (this._checkAliveTimeout) {
                this._checkAliveTimeout.cancel();
                delete this._checkAliveTimeout;
            }
            return;
        }

        if (this._checkAliveTimeout)
            return;

        try {
            const cancellable = this._cancellable;
            this._checkAliveTimeout = new PromiseUtils.TimeoutSecondsPromise(10,
                GLib.PRIORITY_DEFAULT_IDLE, cancellable);
            Util.Logger.debug(`${this.uniqueId}: may not respond, checking...`);
            await this._checkAliveTimeout;

            // We should call the Ping method instead but in some containers
            // such as snaps that's not accessible, so let's just use our own
            await this._proxy.getProperty('Status', cancellable);
        } catch (e) {
            if (isPeerGoneError(e)) {
                Util.Logger.warn(`${this.uniqueId}: not on bus anymore, removing it`);
                this.destroy();
                return;
            }

            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e);
        } finally {
            delete this._checkAliveTimeout;
        }
    }

    _onPropertiesChanged(_proxy, changed, _invalidated) {
        const props = Object.keys(changed.unpack());
        const signalsToEmit = new Set();
        const checkIfReadyChanged = () => {
            if (checkIfReadyChanged.value === undefined)
                checkIfReadyChanged.value = this._checkIfReady();
            return checkIfReadyChanged.value;
        };

        props.forEach(property => {
            // some property changes require updates on our part,
            // a few need to be passed down to the displaying code
            if (property === 'Id')
                checkIfReadyChanged();

            // all these can mean that the icon has to be changed
            if (property.startsWith('Icon') ||
                property.startsWith('AttentionIcon'))
                signalsToEmit.add('icon');

            // same for overlays
            if (property.startsWith('OverlayIcon'))
                signalsToEmit.add('overlay-icon');

            // this may make all of our icons invalid
            if (property === 'IconThemePath') {
                signalsToEmit.add('icon');
                signalsToEmit.add('overlay-icon');
            }

            // the label will be handled elsewhere
            if (property === 'XAyatanaLabel')
                signalsToEmit.add('label');

            if (property === 'Menu') {
                if (!checkIfReadyChanged() && this.isReady)
                    signalsToEmit.add('menu');
            }

            if (property === 'IconAccessibleDesc' ||
                property === 'AttentionAccessibleDesc' ||
                property === 'Title')
                signalsToEmit.add('accessible-name');

            // status updates may cause the indicator to be hidden
            if (property === 'Status') {
                signalsToEmit.add('icon');
                signalsToEmit.add('overlay-icon');
                signalsToEmit.add('status');
                signalsToEmit.add('accessible-name');
            }
        });

        signalsToEmit.forEach(s => this.emit(s));
    }

    reset() {
        this.emit('reset');
    }

    destroy() {
        // Reached from several paths (failed setup, checkAlive, the owner),
        // and the second call would hit the proxy and cancellable deleted by
        // the first one.
        if (this._destroyed)
            return;
        this._destroyed = true;

        this.emit('destroy');

        this.disconnectAll();
        this._proxy.destroy();
        this._cancellable.cancel();
        this._invalidatedPixmapsIcons.clear();

        if (this._nameWatcher)
            this._nameWatcher.destroy();
        delete this._cancellable;
        delete this._proxy;
        delete this._nameWatcher;
    }

    _getPixmapProperty(iconType) {
        const propertyName = SNIconType.toPropertyName(iconType,
            {isPixbuf: true});
        const pixmap = this._proxy.get_cached_property(propertyName);
        const wasInvalidated = this._invalidatedPixmapsIcons.delete(iconType);

        if (!pixmap && wasInvalidated) {
            this._proxy.refreshProperty(propertyName, {
                skipEqualityCheck: true,
            }).catch(e => {
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) && !isPeerGoneError(e))
                    logError(e);
            });
        }

        return pixmap;
    }

    invalidatePixmapProperty(iconType) {
        this._invalidatedPixmapsIcons.add(iconType);
        this._proxy.set_cached_property(
            SNIconType.toPropertyName(iconType, {isPixbuf: true}), null);
    }

    _getActivationToken(timestamp) {
        const launchContext = global.create_app_launch_context(timestamp, -1);
        const fakeAppInfo = Gio.AppInfo.create_from_commandline(
            this._commandLine || 'true', this.id,
            Gio.AppInfoCreateFlags.SUPPORTS_STARTUP_NOTIFICATION);
        return [launchContext, launchContext.get_startup_notify_id(fakeAppInfo, [])];
    }

    async provideActivationToken(timestamp) {
        if (this._hasProvideXdgActivationToken === false)
            return;

        const [launchContext, activationToken] = this._getActivationToken(timestamp);
        try {
            await this._proxy.ProvideXdgActivationTokenAsync(activationToken,
                this._cancellable);
            this._hasProvideXdgActivationToken = true;
        } catch (e) {
            launchContext.launch_failed(activationToken);

            if (e?.matches?.(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD))
                this._hasProvideXdgActivationToken = false;
            else
                Util.Logger.warn(`${this.id}, failed to provide activation token: ${e.message}`);
        }
    }

    async open(x, y, timestamp) {
        const cancellable = this._cancellable;
        // we can't use WindowID because we're not able to get the x11 window id from a MetaWindow
        // nor can we call any X11 functions. Luckily, the Activate method usually works fine.
        // parameters are "an hint to the item where to show eventual windows" [sic]
        // ... and don't seem to have any effect.

        try {
            await this.provideActivationToken(timestamp);
            await this._proxy.ActivateAsync(x, y, cancellable);
            this.supportsActivation = true;
        } catch (e) {
            if (e?.matches?.(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD)) {
                this.supportsActivation = false;
                Util.Logger.warn(`${this.id}, does not support activation: ${e.message}`);
                return;
            }

            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                Util.Logger.critical(`${this.id}, failed to activate: ${e.message}`);
        }
    }

    async secondaryActivate(timestamp, x, y) {
        const cancellable = this._cancellable;

        try {
            await this.provideActivationToken(timestamp);

            if (this._hasAyatanaSecondaryActivate !== false) {
                try {
                    await this._proxy.XAyatanaSecondaryActivateAsync(timestamp, cancellable);
                    this._hasAyatanaSecondaryActivate = true;
                } catch (e) {
                    if (e?.matches?.(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD))
                        this._hasAyatanaSecondaryActivate = false;
                    else
                        throw e;
                }
            }

            if (!this._hasAyatanaSecondaryActivate)
                await this._proxy.SecondaryActivateAsync(x, y, cancellable);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                Util.Logger.critical(`${this.id}, failed to secondary activate: ${e.message}`);
        }
    }

    async scroll(dx, dy) {
        const cancellable = this._cancellable;

        try {
            const actions = [];

            if (dx !== 0) {
                actions.push(this._proxy.ScrollAsync(Math.floor(dx),
                    'horizontal', cancellable));
            }

            if (dy !== 0) {
                actions.push(this._proxy.ScrollAsync(Math.floor(dy),
                    'vertical', cancellable));
            }

            await Promise.all(actions);
        } catch (e) {
            Util.Logger.critical(`${this.id}, failed to scroll: ${e.message}`);
        }
    }
}

const StTextureCacheSkippingFileIcon = GObject.registerClass({
    Implements: [Gio.Icon],
}, class StTextureCacheSkippingFileIconImpl extends Gio.EmblemedIcon {
    _init(params) {
        // FIXME: We can't just inherit from Gio.FileIcon for some reason
        super._init({gicon: new Gio.FileIcon(params)});
    }

    vfunc_to_tokens() {
        // Disables the to_tokens() vfunc so that the icon to_string()
        // method won't work and thus can't be kept forever around by
        // StTextureCache, see the awesome debugging session in this thread:
        //   https://twitter.com/mild_sunrise/status/1458739604098621443
        // upstream bug is at:
        //   https://gitlab.gnome.org/GNOME/gnome-shell/-/issues/4944
        return [false, [], 0];
    }
});

export const IconActor = GObject.registerClass(
class AppIndicatorsIconActor extends St.Icon {
    static get DEFAULT_STYLE() {
        const settings = SettingsManager.getDefaultGSettings();
        if (!settings.get_boolean('compact-mode-enabled'))
            return 'padding: 0';
        else
            return 'padding: 0; margin: 0';
    }

    static get USER_WRITABLE_PATHS() {
        if (!this._userWritablePaths) {
            this._userWritablePaths = [
                GLib.get_user_cache_dir(),
                GLib.get_user_data_dir(),
                GLib.get_user_config_dir(),
                GLib.get_user_runtime_dir(),
                GLib.get_home_dir(),
                GLib.get_tmp_dir(),
            ];

            this._userWritablePaths.push(...Object.values(GLib.UserDirectory).slice(
                0, -1).map(dirId => GLib.get_user_special_dir(dirId)));
        }

        return this._userWritablePaths;
    }

    // fixedSize: keep iconSize, whatever the "icon-size" setting says (the
    // tray fan draws its rows larger than the bar)
    _init(indicator, iconSize, {fixedSize = false} = {}) {
        super._init({
            reactive: true,
            style_class: 'system-status-icon',
            fallbackIconName: FALLBACK_ICON_NAME,
        });

        this.name = this.constructor.name;
        this.add_style_class_name('appindicator-icon');
        this.add_style_class_name('status-notifier-icon');
        this.set_style(AppIndicatorsIconActor.DEFAULT_STYLE);

        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        this.height = iconSize * themeContext.scale_factor;

        this._indicator     = indicator;
        this._customIcons   = new Map();
        this._iconSize      = iconSize;
        this._fixedSize     = fixedSize;
        this._iconCache     = new IconCache.IconCache();
        this._cancellable   = new Gio.Cancellable();
        this._loadingIcons  = Object.create(null);

        Object.values(SNIconType).forEach(t => (this._loadingIcons[t] = new Map()));

        const refresh = () => {
            if (this.is_mapped())
                this._updateIcon();
            else
                this._iconStale = true;
        };
        Util.connectSmart(this._indicator, 'icon', this, refresh);
        Util.connectSmart(this._indicator, 'overlay-icon', this, refresh);
        // an icon the tray fan took out of the bar catches up when it returns
        this.connect('notify::mapped', () => {
            if (!this.is_mapped())
                return;
            // the fan's size holds even for an item still loading
            if (this._fixedSize)
                this._updateIconSize();
            if (this._iconStale) {
                this._iconStale = false;
                this._invalidateIcon();
            }
        });
        Util.connectSmart(this._indicator, 'reset', this, () => {
            this._updateCustomIcons();
            this._invalidateIconWhenFullyReady();
        });
        // A rule may name the indicator by its Title, which can change.
        Util.connectSmart(this._indicator, 'accessible-name', this, () => {
            if (this._updateCustomIcons())
                this._invalidateIconWhenFullyReady();
        });

        const settings = SettingsManager.getDefaultGSettings();
        Util.connectSmart(settings, 'changed::icon-size', this, () =>
            this._updateWhenFullyReady());
        Util.connectSmart(settings, 'changed::custom-icons', this, () => {
            this._updateCustomIcons();
            this._invalidateIconWhenFullyReady();
        });

        if (GObject.signal_lookup('resource-scale-changed', this))
            this.connect('resource-scale-changed', () => this._invalidateIcon());
        else
            this.connect('notify::resource-scale', () => this._invalidateIcon());

        Util.connectSmart(themeContext, 'notify::scale-factor', this, tc => {
            this._updateIconSize();
            this.height = this._iconSize * tc.scale_factor;
            this.width = -1;
            this._invalidateIcon();
        });

        Util.connectSmart(Util.getDefaultTheme(), 'changed', this,
            () => this._invalidateIconWhenFullyReady());

        this._updateWhenFullyReady();

        this.connect('destroy', () => {
            this._destroyed = true;
            this._iconCache.destroy();
            this._cancellable.cancel();
            this._cancellable = null;
            this._indicator = null;
            this._loadingIcons = null;
            this._iconTheme = null;
        });
    }

    get debugId() {
        return this._indicator ? this._indicator.id : this.toString();
    }

    // Start with the picture another actor of the same item already has: an
    // app sends some of them only once, and loading takes a D-Bus round trip.
    seedFrom(other) {
        if (other?.content) {
            const size = this._iconSize *
                St.ThemeContext.get_for_stage(global.stage).scale_factor;
            this._setImageContent(other.content, size, size);
        } else if (other?.gicon) {
            this.gicon = other.gicon;
        }
    }

    async _waitForFullyReady() {
        const waitConditions = [];

        if (!this.is_mapped()) {
            waitConditions.push(new PromiseUtils.SignalConnectionPromise(
                this, 'notify::mapped', this._cancellable));
        }

        if (!this._indicator.isReady) {
            waitConditions.push(new PromiseUtils.SignalConnectionPromise(
                this._indicator, 'ready', this._cancellable));
        }

        if (!waitConditions.length)
            return true;

        await Promise.all(waitConditions);
        return this._waitForFullyReady();
    }

    async _updateWhenFullyReady() {
        if (this._waitingReady)
            return;

        try {
            this._waitingReady = true;
            await this._waitForFullyReady();
            if (this._destroyed || !this._indicator)
                return;

            this._updateIconSize();
            this._updateIconClass();
            this._updateCustomIcons();
            this._invalidateIcon();
            this._updateAppFallback();
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e);
        } finally {
            delete this._waitingReady;
        }
    }

    // St draws the fallback whenever the icon cannot be drawn. It is the
    // "loading" dots only until the first icon load is over; then the app's
    // own icon when a desktop file matches the item, else a generic app
    // icon, so an item never stays at "…".
    async _updateAppFallback() {
        const app = await this._indicator?.lookupApp();
        if (this._destroyed)
            return;
        this._appFallbackGicon = app?.get_icon() ?? null;
        // no fallback at all means a custom image is shown: leave it alone
        if (this.fallbackGicon)
            this._resetFallback();
    }

    _resetFallback() {
        let fallback = this._appFallbackGicon;
        if (!fallback || !this._canDrawIcon(fallback)) {
            // as St builds it from fallback-icon-name, so equal() holds
            fallback = Gio.ThemedIcon.new_with_default_fallbacks(
                this._iconLoaded ? MISSING_ICON_NAME : FALLBACK_ICON_NAME);
        }
        // a new fallback makes St load the icon again
        if (!this.fallbackGicon?.equal(fallback))
            this.fallbackGicon = fallback;
    }

    // Whether St can draw the icon: a theme name must be in the current
    // icon theme, a file must exist. St draws the fallback otherwise.
    _canDrawIcon(gicon, iconSize = this._iconSize, iconScaling = 1) {
        if (gicon instanceof Gio.ThemedIcon) {
            return !!Util.getDefaultTheme().lookup_by_gicon_for_scale(gicon,
                iconSize, iconScaling, this._getIconLookupFlags(this.peek_theme_node()));
        }
        if (gicon instanceof Gio.FileIcon)
            return gicon.get_file().query_exists(null);
        return !!gicon;
    }

    _updateIconClass() {
        if (!this._indicator)
            return;

        this.add_style_class_name(
            `appindicator-icon-${this._indicator.id.toLowerCase().replace(/_|\s/g, '-')}`);
    }

    _cancelLoadingByType(iconType) {
        this._loadingIcons[iconType].forEach(c => c.cancel());
        this._loadingIcons[iconType].clear();
    }

    _ensureNoIconIsLoading(iconType, id) {
        if (this._loadingIcons[iconType].has(id)) {
            Util.Logger.debug(`${this.debugId}, Icon ${id} Is still loading, ignoring the request`);
            throw new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.PENDING,
                'Already in progress');
        } else if (this._loadingIcons[iconType].size > 0) {
            throw new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS,
                'Another icon is already loading');
        }
    }

    _getIconLoadingCancellable(iconType, loadingId) {
        try {
            this._ensureNoIconIsLoading(iconType, loadingId);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                throw e;
            this._cancelLoadingByType(iconType);
        }

        const cancellable = new Util.CancellableChild(this._cancellable);
        this._loadingIcons[iconType].set(loadingId, cancellable);

        return cancellable;
    }

    _cleanupIconLoadingCancellable(iconType, loadingId) {
        if (this._loadingIcons)
            this._loadingIcons[iconType].delete(loadingId);
    }

    _getResourceScale() {
        // Remove this when we remove support for versions earlier than 3.38
        const resourceScale = this.get_resource_scale();
        if (Array.isArray(resourceScale))
            return resourceScale[0] ? resourceScale[1] : 1.0;

        return resourceScale;
    }

    // Will look the icon up in the cache, if it's found
    // it will return it. Otherwise, it will create it and cache it.
    async _cacheOrCreateIconByName(iconType, iconSize, iconScaling, iconName, themePath) {
        const id = `${iconType}:${iconName}@${iconSize * iconScaling}:${themePath || ''}`;
        let gicon = this._iconCache.get(id);

        if (gicon)
            return gicon;

        const iconData = this._getIconData(iconName, themePath, iconSize, iconScaling);
        const loadingId = iconData.file ? iconData.file.get_path() : id;

        // Register and clean up under the SAME key. Registering under `id`
        // while the finally below deleted `loadingId` left file-based icons
        // in the map forever: every later update of that icon was rejected
        // with "Already in progress" and the icon froze.
        const cancellable = await this._getIconLoadingCancellable(iconType, loadingId);
        try {
            gicon = await this._createIconByIconData(iconData, iconSize,
                iconScaling, cancellable);
        } finally {
            this._cleanupIconLoadingCancellable(iconType, loadingId);
        }
        if (gicon)
            gicon = this._iconCache.add(id, gicon);
        return gicon;
    }

    _getIconLookupFlags(themeNode) {
        let lookupFlags = 0;

        if (!themeNode)
            return lookupFlags;

        const lookupFlagsEnum = St.IconLookupFlags;
        const iconStyle = themeNode.get_icon_style();
        if (iconStyle === St.IconStyle.REGULAR)
            lookupFlags |= lookupFlagsEnum.FORCE_REGULAR;
        else if (iconStyle === St.IconStyle.SYMBOLIC)
            lookupFlags |= lookupFlagsEnum.FORCE_SYMBOLIC;

        if (Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)
            lookupFlags |= lookupFlagsEnum.DIR_RTL;
        else
            lookupFlags |= lookupFlagsEnum.DIR_LTR;

        return lookupFlags;
    }

    async _createIconByIconData(iconData, iconSize, iconScaling, cancellable) {
        const {file, name} = iconData;

        if (!file && !name) {
            if (this._createIconIdle) {
                throw new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.PENDING,
                    'Already in progress');
            }

            try {
                this._createIconIdle = new PromiseUtils.IdlePromise(GLib.PRIORITY_DEFAULT_IDLE,
                    cancellable);
                await this._createIconIdle;
            } catch (e) {
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    logError(e);
                throw e;
            } finally {
                delete this._createIconIdle;
            }
            return this.gicon;
        } else if (this._createIconIdle) {
            this._createIconIdle.cancel();
            delete this._createIconIdle;
        }

        if (name)
            return new Gio.ThemedIcon({name});

        if (!file)
            throw new Error('Neither file or name are set');

        if (!this._isFileInWritableArea(file))
            return new Gio.FileIcon({file});

        // Tray apps write each new icon to a fresh file and delete the old
        // one, so a read can hit a file still being written (retry) or one
        // already gone (stop: the app moved on, or another app sharing the
        // same file name deleted it).
        let format, width, height, lastError = null;
        for (const delay of [0, 100, 300]) {
            if (delay) {
                await new PromiseUtils.TimeoutPromise(delay,
                    GLib.PRIORITY_DEFAULT_IDLE, cancellable);
            }
            try {
                [format, width, height] = await GdkPixbuf.Pixbuf.get_file_info_async(
                    file.get_path(), cancellable);
                if (format)
                    break;
            } catch (err) {
                if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw err;
                lastError = err;
                // GdkPixbuf reports a missing file as an unrecognized image
                // format, not as NOT_FOUND. passThrough(): the guard would
                // otherwise swallow it before _createAndSetIcon() sees it.
                if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) ||
                    !file.query_exists(null)) {
                    throw passThrough(new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND,
                        `icon file '${file.get_path()}' no longer exists`));
                }
            }
        }
        if (!format) {
            // _createAndSetIcon() keeps the current icon on INVALID_DATA
            // instead of blanking the indicator.
            throw passThrough(new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.INVALID_DATA,
                `Unreadable image '${file.get_path()}': ${lastError?.message ?? 'unknown format'}`));
        }

        try {
            if (width >= height * 1.5) {
                /* Hello indicator-multiload! */
                await this._loadCustomImage(file,
                    width, height, iconSize, iconScaling, cancellable);
                return null;
            } else {
                /* We'll wrap the icon so that it won't be cached forever by the shell */
                return new StTextureCacheSkippingFileIcon({file});
            }
        } catch (e) {
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            Util.Logger.warn(
                `${this.debugId}, Impossible to load image '${file.get_path()}': ${e}`);
            return null;
        }
    }

    async _loadCustomImage(file, width, height, iconSize, iconScaling, cancellable) {
        const textureCache = St.TextureCache.get_default();
        const customImage = textureCache.load_file_async(file, -1,
            height, 1, iconScaling);

        const setCustomImageActor = imageActor => {
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            const {content} = imageActor;
            imageActor.content = null;
            imageActor.destroy();

            this._setImageContent(content,
                width * scaleFactor, height * scaleFactor);
        };

        if (customImage.content) {
            setCustomImageActor(customImage);
            return;
        }

        const imageContentPromise = new PromiseUtils.SignalConnectionPromise(
            customImage, 'notify::content', cancellable);
        const waitPromise = new PromiseUtils.TimeoutSecondsPromise(
            1, GLib.PRIORITY_DEFAULT, cancellable);

        const racingPromises = [imageContentPromise, waitPromise];

        try {
            await Promise.race(racingPromises);
            if (!waitPromise.resolved())
                setCustomImageActor(customImage);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
        } finally {
            racingPromises.forEach(p => p.cancel());
        }
    }

    _isFileInWritableArea(file) {
        // No need to use IO here, we can just do some assumptions
        // print('Writable paths', IconActor.USER_WRITABLE_PATHS)
        const path = file.get_path();
        return IconActor.USER_WRITABLE_PATHS.some(writablePath =>
            path.startsWith(writablePath));
    }

    _createIconTheme(searchPath = []) {
        const iconTheme = new St.IconTheme();
        iconTheme.set_search_path(searchPath);

        return iconTheme;
    }

    _getIconData(name, themePath, size, scale) {
        const emptyIconData = {iconInfo: null, file: null, name: null};

        if (!name) {
            delete this._iconTheme;
            return emptyIconData;
        }

        // HACK: icon is a path name. This is not specified by the API,
        // but at least indicator-sensors uses it.
        if (name[0] === '/') {
            delete this._iconTheme;

            const file = Gio.File.new_for_path(name);
            return {file, iconInfo: null, name: null};
        }

        if (name.includes('.')) {
            const splits = name.split('.');

            if (['svg', 'png'].includes(splits[splits.length - 1]))
                name = splits.slice(0, -1).join('');
        }

        if (themePath && Util.getDefaultTheme().get_search_path().includes(themePath))
            themePath = null;

        if (themePath) {
            // If a theme path is provided, we need to lookup the icon ourself
            // as St won't be able to do it unless we mess with default theme
            // that is something we prefer not to do, as it would imply lots of
            // St.TextureCache cleanups.

            const newSearchPath = [themePath];
            if (!this._iconTheme) {
                this._iconTheme = this._createIconTheme(newSearchPath);
            } else {
                const currentSearchPath = this._iconTheme.get_search_path();

                // compare by value: set_search_path() drops the theme's
                // directory cache, so only call it when the path changed
                if (currentSearchPath.length !== 1 || currentSearchPath[0] !== themePath)
                    this._iconTheme.set_search_path(newSearchPath);
            }

            // try to look up the icon in the icon theme
            const iconInfo = this._iconTheme.lookup_icon_for_scale(`${name}`,
                size, scale, this._getIconLookupFlags(this.get_theme_node()) |
                St.IconLookupFlags.GENERIC_FALLBACK);

            if (iconInfo) {
                return {
                    iconInfo,
                    file: Gio.File.new_for_path(iconInfo.get_filename()),
                    name: null,
                };
            }

            const logger = this.gicon ? Util.Logger.debug : Util.Logger.warn;
            logger(`${this.debugId}, Impossible to lookup icon ` +
                `for '${name}' in ${themePath}`);

            return emptyIconData;
        }

        delete this._iconTheme;
        return {name, iconInfo: null, file: null};
    }

    _setImageContent(content, width, height) {
        this.set({
            content,
            width,
            height,
            contentGravity: Clutter.ContentGravity.RESIZE_ASPECT,
            fallbackIconName: null,
        });
    }

    // Back from a custom image to an icon: the image would stay drawn
    // under it, at the image's size.
    _clearImageContent() {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        this.set({
            content: null,
            width: -1,
            height: this._iconSize * scaleFactor,
        });
    }

    async _createIconFromPixmap(iconType, iconSize, iconScaling, scaleFactor, pixmapsVariant) {
        const {pixmapVariant, width, height, rowStride} =
            PixmapsUtils.getBestPixmap(pixmapsVariant, iconSize * iconScaling);

        const id = `__PIXMAP_ICON_${width}x${height}`;

        const imageContent = new St.ImageContent({
            preferredWidth: width,
            preferredHeight: height,
        });

        // Remove this dynamic check when we depend on GNOME 48.
        const coglContext = [];
        const mutterBackend = global.stage?.context?.get_backend?.();
        if (imageContent.set_bytes.length === 6 && mutterBackend?.get_cogl_context)
            coglContext.push(mutterBackend.get_cogl_context());
        imageContent.set_bytes(...coglContext, pixmapVariant.get_data_as_bytes(),
            PIXMAPS_FORMAT, width, height, rowStride);

        if (iconType !== SNIconType.OVERLAY && !this._indicator.hasOverlayIcon) {
            const scaledSize = iconSize * scaleFactor;
            this._setImageContent(imageContent, scaledSize, scaledSize);
            return null;
        }

        const cancellable = this._getIconLoadingCancellable(iconType, id);
        try {
            // FIXME: async API results in a gray icon for some reason
            const [inputStream] = imageContent.load(iconSize, cancellable);
            return await GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                inputStream, -1, iconSize * iconScaling, true, cancellable);
        } catch (e) {
            // the image data was probably bogus. We don't really know why, but it _does_ happen.
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                Util.Logger.warn(`${this.debugId}, Impossible to create image from data: ${e}`);
            throw e;
        } finally {
            this._cleanupIconLoadingCancellable(iconType, id);
        }
    }

    // The icon cache Active flag will be set to true if the used gicon matches
    // the cached one (as in some cases it may be equal, but not the same object).
    // So when it's not need anymore we make sure to check the active state
    // and set it to false so that it can be picked up by the garbage collector.
    _setGicon(iconType, gicon) {
        if (iconType !== SNIconType.OVERLAY) {
            if (gicon) {
                if (this.gicon === gicon ||
                    (this.gicon && this.gicon.get_icon() === gicon))
                    return;

                if (gicon instanceof Gio.EmblemedIcon)
                    this.gicon = gicon;
                else
                    this.gicon = new Gio.EmblemedIcon({gicon});

                this._iconCache.updateActive(SNIconType.NORMAL, gicon,
                    this.gicon.get_icon() === gicon);
            } else {
                this.gicon = null;
            }
        } else if (gicon) {
            this._emblem = new Gio.Emblem({icon: gicon});
            this._iconCache.updateActive(iconType, gicon, true);
        } else {
            this._emblem = null;
        }

        if (this.gicon) {
            if (!this.gicon.get_emblems().some(e => e.equal(this._emblem))) {
                this.gicon.clear_emblems();
                if (this._emblem)
                    this.gicon.add_emblem(this._emblem);
            }
        }
    }

    async _updateIconByType(iconType, iconSize) {
        let icon;
        switch (iconType) {
        case SNIconType.ATTENTION:
            icon = this._indicator.attentionIcon;
            break;
        case SNIconType.NORMAL:
            ({icon} = this._indicator);
            break;
        case SNIconType.OVERLAY:
            icon = this._indicator.overlayIcon;
            break;
        }

        const {theme, name, pixmap} = icon;

        if (this._customIcons.size) {
            if (iconType === SNIconType.OVERLAY) {
                // A replaced icon drops the app's overlay badge.
                await this._createAndSetIcon(null, null, null, iconType, iconSize);
                return;
            }
            const custom = this._usableCustomIcon(iconType === SNIconType.ATTENTION
                ? this._customIcons.get(SNIconType.ATTENTION) || this._customIcons.get(SNIconType.NORMAL)
                : this._customIcons.get(SNIconType.NORMAL));
            // A custom icon is a theme icon or a file of the user's: it is
            // looked up in the default theme, never in the app's
            // IconThemePath (Electron points that at a temp folder holding
            // only its own icons, so a theme name was never found there and
            // the app's icon stayed).
            if (custom && await this._createAndSetIcon(custom, null, null, iconType, iconSize))
                return;
        }
        await this._createAndSetIcon(name, pixmap, theme, iconType, iconSize);
    }

    // The custom icon as something _getIconData() resolves ("~/" and
    // file:// expanded), or null when it does not exist, so the app's own
    // icon is kept instead of a "missing image" one.
    _usableCustomIcon(value) {
        let icon = (value ?? '').trim();
        if (!icon)
            return null;
        if (icon.startsWith('file://')) {
            try {
                icon = GLib.filename_from_uri(icon)[0];
            } catch {
                return null;
            }
        } else if (icon === '~' || icon.startsWith('~/')) {
            icon = GLib.build_filenamev([GLib.get_home_dir(), icon.slice(1)]);
        }

        let found;
        if (icon.startsWith('/')) {
            found = GLib.file_test(icon, GLib.FileTest.IS_REGULAR);
        } else {
            // _getIconData() drops a .svg/.png suffix before the theme
            // lookup, and so does the prefs preview: check the same name.
            const themeName = icon.replace(/\.(svg|png)$/i, '');
            found = Util.getDefaultTheme().has_icon?.(themeName) ?? true;
        }
        if (!found) {
            if (this._missingCustomIcon !== icon) {
                this._missingCustomIcon = icon;
                Util.Logger.warn(`${this.debugId}, custom icon '${icon}' not found; keeping the app's icon`);
            }
            return null;
        }
        delete this._missingCustomIcon;
        return icon;
    }

    async _createAndSetIcon(name, pixmap, theme, iconType, iconSize) {
        let gicon = null;

        try {
            gicon = await this._createIcon(name, pixmap, theme, iconType, iconSize);
        } catch (e) {
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
                e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PENDING))
                return null;

            // The file the app named is gone. The icon on screen may be that
            // very file (St reloads it on the next restyle and draws
            // nothing), so drop it for the fallback, the app's own icon.
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                if (this._missingIconMessage !== e.message) {
                    this._missingIconMessage = e.message;
                    Util.Logger.warn(`${this.debugId} (${this._indicator?.title}), ` +
                        `${e.message}: deleted by the app, or by another app ` +
                        'writing icons under the same name');
                }
            // The app was still writing the image file: keep the icon on
            // screen, the app's next NewIcon brings the new one.
            } else if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.INVALID_DATA)) {
                const current = iconType === SNIconType.OVERLAY ? this._emblem : this.gicon;
                if (current) {
                    Util.Logger.debug(`${this.debugId}, keeping current icon: ${e.message}`);
                    return null;
                }
                Util.Logger.warn(`${this.debugId}, ${e.message}`);
            } else if (iconType === SNIconType.OVERLAY) {
                logError(e, `${this.debugId} unable to update icon emblem`);
            } else {
                logError(e, `${this.debugId} unable to update icon`);
            }
        }

        if (iconType !== SNIconType.OVERLAY && !this._destroyed) {
            // From here on a missing icon is not "loading" any more.
            this._iconLoaded = true;
            // No fallback is set while a custom image is shown (a pixmap or a
            // wide image): keep it, unless an icon replaces it now.
            if (gicon && this.content)
                this._clearImageContent();
            if (gicon || this.fallbackGicon)
                this._resetFallback();
        }

        try {
            this._setGicon(iconType, gicon);

            if (pixmap && this.gicon) {
                // The pixmap has been saved, we can free the variants memory
                this._indicator.invalidatePixmapProperty(iconType);
            }

            return gicon;
        } catch (e) {
            logError(e, 'Setting GIcon failed');
            return null;
        }
    }

    // updates the base icon
    async _createIcon(name, pixmap, theme, iconType, iconSize) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const resourceScale = this._getResourceScale();
        const iconScaling = Math.ceil(resourceScale * scaleFactor);

        // From now on we consider them the same thing, as one replaces the other
        if (iconType === SNIconType.ATTENTION)
            iconType = SNIconType.NORMAL;

        const hasPixmap = pixmap && pixmap.n_children();
        if (name) {
            const gicon = await this._cacheOrCreateIconByName(
                iconType, iconSize, iconScaling, name, theme);
            // A name the icon theme does not have would draw the fallback:
            // the pixmap the app sent along is the better picture.
            if (gicon instanceof Gio.ThemedIcon &&
                !this._canDrawIcon(gicon, iconSize, iconScaling)) {
                if (this._missingThemeIcon !== name) {
                    this._missingThemeIcon = name;
                    Util.Logger.warn(`${this.debugId} (${this._indicator?.title}), ` +
                        `the icon theme has no icon '${name}'` +
                        `${hasPixmap ? ', using the pixmap' : ''}`);
                }
            } else if (gicon) {
                return gicon;
            }
        }

        if (hasPixmap) {
            return this._createIconFromPixmap(iconType,
                iconSize, iconScaling, scaleFactor, pixmap);
        }

        return null;
    }

    // updates the base icon
    async _updateIcon() {
        if (this._indicator.status === SNIStatus.PASSIVE)
            return;

        if (this.gicon instanceof Gio.EmblemedIcon) {
            const {gicon} = this.gicon;
            this._iconCache.updateActive(SNIconType.NORMAL, gicon, false);
        }

        // we might need to use the AttentionIcon*, which have precedence over the normal icons
        const iconType = this._indicator.status === SNIStatus.NEEDS_ATTENTION
            ? SNIconType.ATTENTION : SNIconType.NORMAL;

        try {
            await this._updateIconByType(iconType, this._iconSize);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) &&
                !e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PENDING))
                logError(e, `${this.debugId}: Updating icon type ${iconType} failed`);
        }
    }

    async _updateOverlayIcon() {
        if (this._indicator.status === SNIStatus.PASSIVE)
            return;

        if (this._emblem) {
            const {icon} = this._emblem;
            this._iconCache.updateActive(SNIconType.OVERLAY, icon, false);
        }

        // KDE hardcodes the overlay icon size to 10px (normal icon size 16px)
        // we approximate that ratio for other sizes, too.
        // our algorithms will always pick a smaller one instead of stretching it.
        const iconSize = Math.floor(this._iconSize / 1.6);

        try {
            await this._updateIconByType(SNIconType.OVERLAY, iconSize);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) &&
                !e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PENDING))
                logError(e, `${this.debugId}: Updating overlay icon failed`);
        }
    }

    async _invalidateIconWhenFullyReady() {
        if (this._waitingInvalidation)
            return;

        try {
            this._waitingInvalidation = true;
            await this._waitForFullyReady();
            if (this._destroyed)
                return;
            this._invalidateIcon();
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e);
        } finally {
            delete this._waitingInvalidation;
        }
    }

    // called when the icon theme changes
    _invalidateIcon() {
        // destroy() nulls _cancellable and _loadingIcons; a theme or setting
        // signal can still arrive after that.
        if (this._destroyed)
            return;
        this._iconCache.clear();
        this._cancellable.cancel();
        this._cancellable = new Gio.Cancellable();
        Object.values(SNIconType).forEach(iconType =>
            this._loadingIcons[iconType].clear());

        this._updateIcon().catch(e => logError(e));
        this._updateOverlayIcon().catch(e => logError(e));
    }

    _updateIconSize() {
        if (this._destroyed)
            return;

        const settings = SettingsManager.getDefaultGSettings();
        const sizeValue = this._fixedSize ? 0 : settings.get_int('icon-size');

        if (sizeValue > 0) {
            if (!this._defaultIconSize)
                this._defaultIconSize = this._iconSize;

            this._iconSize = sizeValue;
        } else if (this._defaultIconSize) {
            this._iconSize = this._defaultIconSize;
            delete this._defaultIconSize;
        }

        const themeIconSize = Math.round(
            this.get_theme_node().get_length('icon-size'));
        let iconStyle = AppIndicatorsIconActor.DEFAULT_STYLE;

        if (themeIconSize > 0) {
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);

            if (themeIconSize / scaleFactor !== this._iconSize) {
                iconStyle = `${AppIndicatorsIconActor.DEFAULT_STYLE};` +
                    'icon-size: 0';
            }
        }

        this.set_style(iconStyle);
        this.set_icon_size(this._iconSize);
    }

    // Returns true when the rule for this indicator changed.
    _updateCustomIcons() {
        if (this._destroyed)
            return false;
        const settings = SettingsManager.getDefaultGSettings();
        const before = [...this._customIcons.values()].join('\n');
        this._customIcons.clear();

        // An exact ID or Title wins; otherwise the first "*" pattern that
        // matches, for apps whose ID carries a counter or PID (Electron:
        // "App_status_icon_1") or that share an ID (Tauri) and differ by Title.
        const rule = findCustomIconRule(settings.get_value('custom-icons').deep_unpack(),
            this._indicator?.id ?? '', this._indicator?.title ?? '');
        if (rule) {
            const [, normalIcon, attentionIcon] = rule;
            this._customIcons.set(SNIconType.NORMAL, normalIcon);
            this._customIcons.set(SNIconType.ATTENTION, attentionIcon);
        }
        return before !== [...this._customIcons.values()].join('\n');
    }
});
