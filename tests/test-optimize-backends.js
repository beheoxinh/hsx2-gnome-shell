// Gnome Optimize: the real settings backend, on Gio's memory backend only, so
// the user's dconf is never read or written. The systemd and cursor parts are
// checked against the live user manager by hand (Task 4 of the plan).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {createBackends, knownUint64}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/backends.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const MODULE_DIR = GLib.canonicalize_filename(`${HERE}/../modules/alienware-gnome-customizer-manager@hsx2coder`, null);
const GCM = 'org.gnome.shell.extensions.gnome-customizer-manager';

const backends = (moduleDir = MODULE_DIR) =>
    createBackends({moduleDir, backend: Gio.memory_settings_backend_new()});

export default [
    ['settings.open finds the GCM schema in the module dir and round-trips set/reset/isUserSet', () => {
        const s = backends().settings.open(GCM, 'gcm');
        assert(s, 'opened');
        assert(s.has('animation') && !s.has('no-such-key'), 'has');
        eq([s.get('animation'), s.isUserSet('animation')], [1, false], 'default');
        s.set('animation', 'i', 4);
        eq([s.get('animation'), s.isUserSet('animation')], [4, true], 'set');
        s.reset('animation');
        eq([s.get('animation'), s.isUserSet('animation')], [1, false], 'reset');
    }],
    ['settings.open reads the top bar module schemas from its own dir', () => {
        const s = backends().settings.open('org.gnome.shell.extensions.alienware-topbar', 'topbar');
        assert(s, 'opened');
        eq(s.get('clone-show-tray'), true, 'default');
    }],
    ['settings.open returns null for a missing dir and for a missing schema', () => {
        const tmp = GLib.dir_make_tmp('gnome-optimize-XXXXXX');
        try {
            eq(backends(`${tmp}/alienware-gnome-customizer-manager@hsx2coder`).settings.open(GCM, 'gcm'), null, 'no dir');
            eq(backends().settings.open('org.example.absent', 'gcm'), null, 'no schema in dir');
            eq(backends().settings.open('org.example.absent', null), null, 'no schema installed');
        } finally {
            Gio.File.new_for_path(tmp).delete(null);
        }
    }],
    ['settings.open with dir null finds org.gnome.desktop.interface', () => {
        const s = backends().settings.open('org.gnome.desktop.interface', null);
        assert(s && s.has('cursor-theme'), 'interface schema');
        eq(typeof s.get('cursor-theme'), 'string', 'string value');
    }],
    ['string arrays come back as JS arrays and can be written', () => {
        const t = backends().settings.open('org.gnome.desktop.search-providers', null);
        t.set('disabled', 'as', ['a.desktop', 'b.desktop']);
        eq(t.get('disabled'), ['a.desktop', 'b.desktop'], 'as');
    }],
    ['watch calls back on a change and stops after unwatch', () => {
        const s = backends().settings.open(GCM, 'gcm');
        let calls = 0;
        const unwatch = s.watch('animation', () => calls++);
        s.set('animation', 'i', 3);
        unwatch();
        s.set('animation', 'i', 5);
        eq(calls, 1, 'one change seen');
    }],
    ['systemd counters: 2^64-1 reads as unknown, other values as numbers', () => {
        const t = bytes => GLib.Variant.new_from_bytes(new GLib.VariantType('t'), new GLib.Bytes(bytes), true);
        eq(knownUint64(t(new Uint8Array(8).fill(255))), null, 'not known');
        eq(knownUint64(t(new Uint8Array([0x40, 0xe2, 0x01, 0, 0, 0, 0, 0]))), 123456, 'number');
        eq(knownUint64(new GLib.Variant('s', 'x')), null, 'not a counter');
    }],
    ['the backends carry units and cursor', () => {
        const b = backends();
        for (const fn of ['state', 'stop', 'start', 'disable', 'enable', 'mask', 'unmask'])
            eq(typeof b.units[fn], 'function', `units.${fn}`);
        for (const fn of ['current', 'set', 'reset', 'build', 'remove', 'info'])
            eq(typeof b.cursor[fn], 'function', `cursor.${fn}`);
    }],
];
