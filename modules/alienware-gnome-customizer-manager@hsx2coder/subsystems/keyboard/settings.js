// Keyboard Shortcut: settings access for the shell side (spec §5.3). Opens
// system schemas and the suite modules' own schemas, lists every keybinding
// key to scan, and reads the world the planner works on. Reads only; the
// ledger does every write through the same handles.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CLIPBOARD_TOGGLE, isAcceleratorList} from './rules.js';
import {ALT_TAB, MUTTER, XKB} from './planner.js';

/** The suite's Top Bar switch: its schema sits in the suite's own schemas/ (dir is relative to modulesDir). */
export const SUITE = Object.freeze({schema: 'org.gnome.shell.extensions.alienware-suite', dir: '..', path: null, key: 'enable-topbar'});
const CLIPBOARD_KEYS = Object.freeze({...CLIPBOARD_TOGGLE, key: 'enable-keybindings'});

export const SYSTEM_BINDING_SCHEMAS = Object.freeze([
    'org.gnome.desktop.wm.keybindings',
    'org.gnome.shell.keybindings',
    'org.gnome.mutter.keybindings',
    'org.gnome.mutter.wayland.keybindings',
    'org.gnome.settings-daemon.plugins.media-keys',
]);
export const CUSTOM_SCHEMA = 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding';

const MEDIA_KEYS = 'org.gnome.settings-daemon.plugins.media-keys';
const CUSTOM_LIST = 'custom-keybindings';
const GCM_SCHEMA = 'org.gnome.shell.extensions.gnome-customizer-manager';
const IBUS_HOTKEY = 'org.freedesktop.ibus.general.hotkey';
const OWN_KEY_PREFIX = 'keyboard-';

function handle(gs, schema) {
    return {
        has: key => schema.has_key(key),
        keys: () => schema.list_keys(),
        get: key => gs.get_value(key).recursiveUnpack(),
        isUserSet: key => gs.get_user_value(key) !== null,
        defaultValue: key => gs.get_default_value(key)?.recursiveUnpack(),
        typeOf: key => schema.get_key(key).get_value_type().dup_string(),
        set(key, type, value) {
            if (!gs.set_value(key, new GLib.Variant(type, value)))
                throw new Error(`${key} cannot be written`);
        },
        reset: key => gs.reset(key),
        /**
         * GSettings reports a key only after it was read once while watched:
         * read the keys after this call.
         *
         * @param {(key: string) => void} fn
         * @returns {() => void} stops watching
         */
        watchAny(fn) {
            const id = gs.connect('changed', (_s, key) => fn(key));
            return () => gs.disconnect(id);
        },
    };
}

/**
 * @param {object} p
 * @param {string} p.modulesDir the folder that holds the suite's modules
 * @param {Gio.SettingsBackend|null} [p.backend] null: the session's dconf
 */
export function createKeyboardBackends({modulesDir, backend = null}) {
    const system = Gio.SettingsSchemaSource.get_default();
    const sources = new Map();
    const handles = new Map();
    let modules = null;

    const sourceOf = dir => {
        if (dir === null)
            return system;
        if (!sources.has(dir)) {
            const path = `${modulesDir}/${dir}/schemas`;
            let source = null;
            if (GLib.file_test(`${path}/gschemas.compiled`, GLib.FileTest.EXISTS)) {
                try {
                    source = Gio.SettingsSchemaSource.new_from_directory(path, system, false);
                } catch {
                    source = null;
                }
            }
            sources.set(dir, source);
        }
        return sources.get(dir);
    };

    const settings = {
        /**
         * @param {string} schema
         * @param {string|null} [dir] a module folder under modulesDir, null for the system
         * @param {string|null} [path] for a relocatable schema
         * @returns {object|null} null when the schema is not installed
         */
        open(schema, dir = null, path = null) {
            const id = `${dir}:${schema}:${path}`;
            if (!handles.has(id)) {
                const found = sourceOf(dir)?.lookup(schema, dir === null) ?? null;
                let h = null;
                if (found && (path === null) === (found.get_path() !== null)) {
                    try {
                        const gs = new Gio.Settings({
                            settings_schema: found,
                            ...path ? {path} : {},
                            ...backend ? {backend} : {},
                        });
                        h = handle(gs, found);
                    } catch {
                        h = null;
                    }
                }
                handles.set(id, h);
            }
            return handles.get(id);
        },
    };

    /** @returns {{schema: string, dir: string}[]} every fixed-path schema of every module */
    const moduleSchemas = () => {
        if (modules)
            return modules;
        modules = [];
        let names = [];
        try {
            const en = Gio.File.new_for_path(modulesDir).enumerate_children('standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE, null);
            for (let info = en.next_file(null); info; info = en.next_file(null)) {
                if (info.get_file_type() === Gio.FileType.DIRECTORY)
                    names.push(info.get_name());
            }
            en.close(null);
        } catch {
            names = [];
        }
        for (const dir of names.sort()) {
            const [fixed] = sourceOf(dir)?.list_schemas(false) ?? [[]];
            for (const schema of fixed)
                modules.push({schema, dir});
        }
        return modules;
    };

    return {settings, moduleSchemas};
}

/**
 * Every key that holds keybindings: the system's, the custom shortcuts, and
 * the suite's own accelerator lists (judged by their default), except this
 * feature's keys.
 *
 * @returns {{schema: string, dir: string|null, path: string|null, key: string, type: 'as'|'s'}[]}
 */
export function bindingRefs(backends) {
    const refs = [];
    for (const schema of SYSTEM_BINDING_SCHEMAS) {
        const s = backends.settings.open(schema);
        for (const key of s?.keys() ?? []) {
            if (s.typeOf(key) === 'as' && !(schema === MEDIA_KEYS && key === CUSTOM_LIST))
                refs.push({schema, dir: null, path: null, key, type: 'as'});
        }
    }
    const media = backends.settings.open(MEDIA_KEYS);
    for (const path of media?.has(CUSTOM_LIST) ? media.get(CUSTOM_LIST) : []) {
        if (backends.settings.open(CUSTOM_SCHEMA, null, path)?.has('binding'))
            refs.push({schema: CUSTOM_SCHEMA, dir: null, path, key: 'binding', type: 's'});
    }
    for (const {schema, dir} of backends.moduleSchemas()) {
        const s = backends.settings.open(schema, dir);
        for (const key of s?.keys() ?? []) {
            if (schema === GCM_SCHEMA && key.startsWith(OWN_KEY_PREFIX))
                continue;
            if (s.typeOf(key) === 'as' && isAcceleratorList(s.defaultValue(key)))
                refs.push({schema, dir, path: null, key, type: 'as'});
        }
    }
    return refs;
}

// keys outside the scanned bindings that a pass reads
const WATCHED = Object.freeze([
    [XKB.schema, XKB.key],
    [XKB.schema, 'sources'],
    [MEDIA_KEYS, CUSTOM_LIST],
    [IBUS_HOTKEY, 'triggers'],
    [ALT_TAB.schema, ALT_TAB.key],
    [SUITE.schema, SUITE.key],
    [CLIPBOARD_KEYS.schema, CLIPBOARD_KEYS.key],
]);

/**
 * Whether a change of `key` in the settings opened at `place` can change what
 * a pass does. overlay-key is left out on purpose: Alt-Tab clears it while it
 * runs, and the pass repairs it only on enable and switch-on.
 *
 * @param {{schema: string, path?: string|null}} place
 * @param {string} key
 * @param {object[]} refs the scanned bindings
 * @returns {boolean}
 */
export function watchedKey(place, key, refs) {
    const path = place.path ?? null;
    return refs.some(r => r.schema === place.schema && (r.path ?? null) === path && r.key === key) ||
        (path === null && WATCHED.some(([schema, k]) => schema === place.schema && k === key));
}

function read(backends, place, key = place.key) {
    const s = backends.settings.open(place.schema, place.dir ?? null, place.path ?? null);
    return s?.has(key) ? s.get(key) : undefined;
}

/**
 * The settings the planner judges, read now. Writes nothing.
 *
 * @param {object} backends
 * @param {object[]} refs from bindingRefs
 * @param {{fixOverlayKey: boolean}} p overlay-key is read only when it may be repaired
 * @returns {object} the planner's world
 */
export function readWorld(backends, refs, {fixOverlayKey}) {
    const xkb = read(backends, XKB);
    const sources = read(backends, XKB, 'sources');
    const triggers = read(backends, {schema: IBUS_HOTKEY, key: 'triggers'});
    const bindings = [];
    for (const ref of refs) {
        const value = read(backends, ref);
        if (value !== undefined)
            bindings.push({ref, value});
    }
    const mode = read(backends, ALT_TAB);
    const flag = place => {
        const v = read(backends, place);
        return typeof v === 'boolean' ? v : null;
    };
    return {
        xkbOptions: Array.isArray(xkb) ? xkb : [],
        sources: Array.isArray(sources) ? sources.length : 0,
        ibusTriggers: Array.isArray(triggers) ? triggers : null,
        bindings,
        overlayKey: fixOverlayKey ? read(backends, MUTTER) ?? null : null,
        superKeyMode: typeof mode === 'number' ? mode : null,
        clipboard: {topbar: flag(SUITE), keybindings: flag(CLIPBOARD_KEYS)},
    };
}
