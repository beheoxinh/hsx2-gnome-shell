/**
 * Gnome Optimize › the real backends of the Optimizer (actions.js). Prefs only.
 *
 * settings: Gio.Settings of the suite's own schema dirs or of the system;
 * units: the systemd user manager over the session bus; cursor: cursor.js on
 * the user's icon folders. Every systemd call is async; a stop or start waits
 * for its job to finish, so the state read right after is the final one.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {createCursorBackend} from './cursor.js';

Gio._promisify(Gio.DBusConnection.prototype, 'call', 'call_finish');

const SYSTEMD = 'org.freedesktop.systemd1';
const MANAGER_PATH = '/org/freedesktop/systemd1';
const MANAGER = 'org.freedesktop.systemd1.Manager';
const CALL_TIMEOUT_MS = 25000;
const JOB_TIMEOUT_MS = 30000;
const NOT_FOUND = ['org.freedesktop.systemd1.NoSuchUnit', 'org.freedesktop.DBus.Error.FileNotFound', 'System.Error.ENOENT'];
const UNSET = 1n << 63n; // systemd sends 2^64-1 for "not known"

/**
 * A systemd uint64 counter as a number, null when systemd does not know it.
 * Read through the text form: unpacking 2^64-1 to a JS number logs a warning.
 * @param {GLib.Variant} v
 * @returns {number|null}
 */
export function knownUint64(v) {
    if (v.get_type_string() !== 't')
        return null;
    const n = BigInt(v.print(false));
    return n < UNSET ? Number(n) : null;
}

/** schema dirs by alias: the GCM module's own, and the top bar module next to it */
function schemaDir(moduleDir, dir) {
    if (dir === 'gcm')
        return `${moduleDir}/schemas`;
    if (dir === 'topbar')
        return `${GLib.path_get_dirname(moduleDir)}/alienware-topbar@hsx2coder/schemas`;
    throw new Error(`Unknown schema folder ${dir}`);
}

function lookup(moduleDir, schema, dir) {
    const system = Gio.SettingsSchemaSource.get_default();
    if (dir === null)
        return system?.lookup(schema, true) ?? null;
    const path = schemaDir(moduleDir, dir);
    if (!GLib.file_test(`${path}/gschemas.compiled`, GLib.FileTest.EXISTS))
        return null;
    try {
        return Gio.SettingsSchemaSource.new_from_directory(path, system, false).lookup(schema, false);
    } catch {
        return null;
    }
}

function settingsHandle(gs, schema) {
    return {
        has: key => schema.has_key(key),
        get: key => gs.get_value(key).recursiveUnpack(),
        isUserSet: key => gs.get_user_value(key) !== null,
        set(key, type, value) {
            if (!gs.set_value(key, new GLib.Variant(type, value)))
                throw new Error(`${key} cannot be written`);
        },
        reset: key => gs.reset(key),
        /** @returns {function} stops watching */
        watch(key, fn) {
            const id = gs.connect(`changed::${key}`, () => fn());
            return () => gs.disconnect(id);
        },
    };
}

function createSettings(moduleDir, backend) {
    const cache = new Map();
    return {
        /** @returns {object|null} null when the schema (or its folder) is not installed */
        open(schema, dir = null) {
            const id = `${dir}:${schema}`;
            if (!cache.has(id)) {
                const found = lookup(moduleDir, schema, dir);
                cache.set(id, found
                    ? settingsHandle(new Gio.Settings({settings_schema: found, ...backend ? {backend} : {}}), found)
                    : null);
            }
            return cache.get(id);
        },
    };
}

function remoteError(e) {
    return Gio.DBusError.get_remote_error(e) ?? '';
}

function createUnits(bus) {
    const call = async (path, iface, method, params, reply) => {
        const result = await bus().call(SYSTEMD, path, iface, method, params,
            reply ? new GLib.VariantType(reply) : null, Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, null);
        return result.deepUnpack();
    };
    const manager = (method, params = null, reply = null) => call(MANAGER_PATH, MANAGER, method, params, reply);
    /** @returns {Promise<GLib.Variant>} the property's value, still packed */
    const prop = async (path, iface, name) => {
        const result = await bus().call(SYSTEMD, path, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [iface, name]), new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, null);
        return result.get_child_value(0).get_variant();
    };

    // JobRemoved reaches only subscribed clients; the subscription lives as long as the connection
    let subscribed = null;
    const subscribe = () => {
        subscribed ??= manager('Subscribe').catch(e => {
            if (!remoteError(e).endsWith('AlreadySubscribed'))
                subscribed = null;
        });
        return subscribed;
    };

    /** runs StartUnit/StopUnit and resolves when systemd removes the job */
    const runJob = async (method, unit) => {
        await subscribe();
        const done = new Map(); // job path → result, for jobs that end before we know our path
        let waiting = null;
        const sid = bus().signal_subscribe(SYSTEMD, MANAGER, 'JobRemoved', MANAGER_PATH, null,
            Gio.DBusSignalFlags.NONE, (c, s, p, i, n, params) => {
                const [, job, , result] = params.deepUnpack();
                if (waiting?.job === job)
                    waiting.resolve(result);
                else
                    done.set(job, result);
            });
        let timer = 0;
        try {
            const [job] = await manager(method, new GLib.Variant('(ss)', [unit, 'replace']), '(o)');
            const result = done.get(job) ?? await new Promise((resolve, reject) => {
                waiting = {job, resolve};
                timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, JOB_TIMEOUT_MS, () => {
                    timer = 0;
                    reject(new Error(`${unit} did not ${method === 'StopUnit' ? 'stop' : 'start'} within ${JOB_TIMEOUT_MS / 1000} s`));
                    return GLib.SOURCE_REMOVE;
                });
            });
            if (result !== 'done')
                throw new Error(`${unit}: ${result}`);
        } finally {
            if (timer)
                GLib.source_remove(timer);
            bus().signal_unsubscribe(sid);
        }
    };

    /** a unit file change, then Reload so the manager sees it */
    const fileChange = async (method, params) => {
        await manager(method, params);
        await manager('Reload');
    };

    return {
        /** @returns {Promise<object|null>} null when there is no such unit */
        async state(unit) {
            let fileState;
            try {
                [fileState] = await manager('GetUnitFileState', new GLib.Variant('(s)', [unit]), '(s)');
            } catch (e) {
                if (NOT_FOUND.includes(remoteError(e)) || /No such file/.test(e.message))
                    return null;
                throw e;
            }
            const [path] = await manager('LoadUnit', new GLib.Variant('(s)', [unit]), '(o)');
            const activeState = (await prop(path, 'org.freedesktop.systemd1.Unit', 'ActiveState')).unpack();
            const known = name => prop(path, 'org.freedesktop.systemd1.Service', name)
                .then(knownUint64, () => null);
            return {
                fileState,
                active: ['active', 'activating', 'reloading'].includes(activeState),
                memoryBytes: await known('MemoryCurrent'),
                cpuNs: await known('CPUUsageNSec'),
            };
        },
        stop: unit => runJob('StopUnit', unit),
        start: unit => runJob('StartUnit', unit),
        disable: unit => fileChange('DisableUnitFiles', new GLib.Variant('(asb)', [[unit], false])),
        enable: unit => fileChange('EnableUnitFiles', new GLib.Variant('(asbb)', [[unit], false, false])),
        mask: unit => fileChange('MaskUnitFiles', new GLib.Variant('(asbb)', [[unit], false, false])),
        unmask: unit => fileChange('UnmaskUnitFiles', new GLib.Variant('(asb)', [[unit], false])),
    };
}

/** icon theme folders in the order GTK and libXcursor search them */
function iconDirs() {
    return [
        `${GLib.get_user_data_dir()}/icons`,
        `${GLib.get_home_dir()}/.icons`,
        ...GLib.get_system_data_dirs().map(d => `${d}/icons`),
    ];
}

/**
 * @param {object} p
 * @param {string} p.moduleDir the GCM module folder (its prefs `this.path`)
 * @param {Gio.SettingsBackend} [p.backend] for tests: a memory backend
 * @returns {{settings, units, cursor}}
 */
export function createBackends({moduleDir, backend = null}) {
    const settings = createSettings(moduleDir, backend);
    return {
        settings,
        units: createUnits(() => Gio.DBus.session),
        cursor: createCursorBackend({
            settings: settings.open('org.gnome.desktop.interface', null),
            searchDirs: iconDirs(),
            outRoot: `${GLib.get_user_data_dir()}/icons`,
        }),
    };
}
