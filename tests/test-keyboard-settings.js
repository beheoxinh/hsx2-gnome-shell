// Keyboard Shortcut: the settings backend and the keybinding scan. A memory
// backend over the real system and module schemas: nothing reaches dconf.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    CUSTOM_SCHEMA, SUITE, SYSTEM_BINDING_SCHEMAS, bindingRefs, createKeyboardBackends, readWorld, watchedKey,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/settings.js';
import {CLIPBOARD_TOGGLE} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/rules.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const modulesDir = `${GLib.get_current_dir()}/modules`;
const fresh = () => createKeyboardBackends({modulesDir, backend: Gio.memory_settings_backend_new()});
const has = (refs, schema, key) => refs.find(r => r.schema === schema && r.key === key);
const MEDIA = 'org.gnome.settings-daemon.plugins.media-keys';
const GCM = 'org.gnome.shell.extensions.gnome-customizer-manager';
const C0 = '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/';

export default [
    ['open', () => {
        const b = fresh();
        const s = b.settings.open('org.gnome.shell.keybindings');
        assert(s, 'system handle');
        eq(b.settings.open('org.nope'), null, 'missing schema');
        eq(s.typeOf('show-screenshot-ui'), 'as', 'type');
        assert(b.settings.open('org.gnome.shell.keybindings') === s, 'cached');
        eq(b.settings.open(GCM, 'no-such-module@x'), null, 'missing module');
        eq(SYSTEM_BINDING_SCHEMAS.length, 5, 'five system schemas');
    }],
    ['system refs', () => {
        const refs = bindingRefs(fresh());
        const shot = has(refs, 'org.gnome.shell.keybindings', 'show-screenshot-ui');
        eq(shot, {schema: 'org.gnome.shell.keybindings', dir: null, path: null, key: 'show-screenshot-ui', type: 'as'}, 'screenshot ref');
        eq(has(refs, MEDIA, 'custom-keybindings'), undefined, 'custom list excluded');
        assert(has(refs, 'org.gnome.desktop.wm.keybindings', 'switch-input-source'), 'wm key');
    }],
    ['suite refs', () => {
        const refs = bindingRefs(fresh());
        const dtp = has(refs, 'org.gnome.shell.extensions.dash-to-panel', 'app-hotkey-1');
        eq(dtp?.dir, 'alienware-dash-to-panel@hsx2coder', 'dash-to-panel dir');
        eq(has(refs, 'org.gnome.shell.extensions.dash-to-panel', 'hidden-apps'), undefined, 'not an accelerator');
        eq(has(refs, GCM, 'proxy-bypass'), undefined, 'GCM proxy-bypass');
        eq(has(refs, GCM, 'keyboard-ctrl-shift-arm'), undefined, 'own arm key');
        eq(has(refs, GCM, 'keyboard-area-screenshot-key'), undefined, 'own screenshot key');
        eq(has(refs, 'org.gnome.shell.extensions.clipboard-indicator', 'toggle-menu')?.dir,
            'alienware-topbar@hsx2coder', 'second schema of a module');
    }],
    ['custom refs', () => {
        const b = fresh();
        b.settings.open(MEDIA).set('custom-keybindings', 'as', [C0]);
        b.settings.open(CUSTOM_SCHEMA, null, C0).set('binding', 's', '<Super>l');
        const refs = bindingRefs(b);
        const ref = refs.find(r => r.path === C0);
        eq(ref, {schema: CUSTOM_SCHEMA, dir: null, path: C0, key: 'binding', type: 's'}, 'ref');
        const world = readWorld(b, refs, {fixOverlayKey: false});
        eq(world.bindings.find(x => x.ref === ref)?.value, '<Super>l', 'value');
    }],
    ['world', () => {
        const b = fresh();
        const xkb = b.settings.open('org.gnome.desktop.input-sources');
        xkb.set('xkb-options', 'as', ['grp:caps_toggle']);
        xkb.set('sources', 'a(ss)', [['xkb', 'us'], ['ibus', 'KTelex']]);
        const off = readWorld(b, [], {fixOverlayKey: false});
        eq(off.xkbOptions, ['grp:caps_toggle'], 'xkb options');
        eq(off.sources, 2, 'sources');
        eq(off.overlayKey, null, 'overlay-key not read');
        eq(off.superKeyMode, 1, 'alt-tab default');
        eq(off.bindings, [], 'no refs');
        const ibus = b.settings.open('org.freedesktop.ibus.general.hotkey');
        eq(off.ibusTriggers, ibus ? ibus.get('triggers') : null, 'ibus triggers');
        const on = readWorld(b, [], {fixOverlayKey: true});
        eq(on.overlayKey, b.settings.open('org.gnome.mutter').get('overlay-key'), 'overlay-key read');
        assert(typeof on.overlayKey === 'string', 'overlay-key is text');
    }],
    ['world: clipboard', () => {
        eq(SUITE, {schema: 'org.gnome.shell.extensions.alienware-suite', dir: '..', path: null, key: 'enable-topbar'}, 'suite place');
        const src = Gio.SettingsSchemaSource.new_from_directory(`${GLib.get_current_dir()}/schemas`, null, false);
        const topbarDefault = src.lookup(SUITE.schema, false).get_key(SUITE.key).get_default_value().deepUnpack();
        const b = fresh();
        eq(readWorld(b, [], {fixOverlayKey: false}).clipboard, {topbar: topbarDefault, keybindings: true}, 'defaults');
        b.settings.open(SUITE.schema, SUITE.dir).set(SUITE.key, 'b', false);
        b.settings.open(CLIPBOARD_TOGGLE.schema, CLIPBOARD_TOGGLE.dir).set('enable-keybindings', 'b', false);
        eq(readWorld(b, [], {fixOverlayKey: false}).clipboard, {topbar: false, keybindings: false}, 'both off');
        const none = createKeyboardBackends({modulesDir: '/nonexistent', backend: Gio.memory_settings_backend_new()});
        eq(readWorld(none, [], {fixOverlayKey: false}).clipboard, {topbar: null, keybindings: null}, 'not installed');
    }],
    ['watchedKey: clipboard conditions', () => {
        assert(watchedKey({schema: SUITE.schema, path: null}, 'enable-topbar', []), 'top bar');
        assert(watchedKey({schema: CLIPBOARD_TOGGLE.schema, path: null}, 'enable-keybindings', []), 'clipboard keybindings');
        assert(!watchedKey({schema: SUITE.schema, path: null}, 'enable-dock', []), 'other module');
    }],
    ['defaultValue', () => {
        const b = fresh();
        const xkb = b.settings.open('org.gnome.desktop.input-sources');
        eq(xkb.defaultValue('xkb-options'), [], 'xkb-options');
        xkb.set('xkb-options', 'as', ['caps:escape']);
        eq(xkb.defaultValue('xkb-options'), [], 'still the default');
        assert(xkb.isUserSet('xkb-options'), 'user set');
        xkb.reset('xkb-options');
        assert(!xkb.isUserSet('xkb-options'), 'reset');
    }],
    ['watchedKey', () => {
        const XKB = {schema: 'org.gnome.desktop.input-sources', path: null};
        const ref = {schema: CUSTOM_SCHEMA, dir: null, path: C0, key: 'binding', type: 's'};
        const shot = {schema: 'org.gnome.shell.keybindings', dir: null, path: null, key: 'show-screenshot-ui', type: 'as'};
        const refs = [ref, shot];
        assert(watchedKey(XKB, 'xkb-options', refs), 'xkb options');
        assert(watchedKey(XKB, 'sources', refs), 'sources');
        assert(!watchedKey(XKB, 'mru-sources', refs), 'mru-sources changes on every switch');
        assert(!watchedKey({schema: 'org.gnome.mutter', path: null}, 'overlay-key', refs), 'overlay-key is not chased');
        assert(watchedKey({schema: 'org.gnome.shell.extensions.advanced-alt-tab-window-switcher', path: null},
            'super-key-mode', refs), 'alt-tab mode');
        assert(watchedKey({schema: MEDIA, path: null}, 'custom-keybindings', refs), 'custom list');
        assert(watchedKey({schema: 'org.freedesktop.ibus.general.hotkey', path: null}, 'triggers', refs), 'ibus');
        assert(watchedKey({schema: 'org.gnome.shell.keybindings', path: null}, 'show-screenshot-ui', refs), 'scanned key');
        assert(watchedKey({schema: CUSTOM_SCHEMA, path: C0}, 'binding', refs), 'custom binding');
        assert(!watchedKey({schema: CUSTOM_SCHEMA, path: C0}, 'command', refs), 'custom command');
        assert(!watchedKey({schema: CUSTOM_SCHEMA, path: '/other/'}, 'binding', refs), 'other path');
        assert(!watchedKey({schema: 'org.gnome.shell.extensions.dash-to-panel', path: null}, 'panel-sizes', refs), 'unrelated');
    }],
    ['watchAny', () => {
        const b = fresh();
        const xkb = b.settings.open('org.gnome.desktop.input-sources');
        const seen = [];
        xkb.get('xkb-options');
        const stop = xkb.watchAny(key => seen.push(key));
        xkb.set('xkb-options', 'as', ['caps:escape']);
        stop();
        xkb.set('xkb-options', 'as', []);
        eq(seen, ['xkb-options'], 'one change seen');
    }],
];
