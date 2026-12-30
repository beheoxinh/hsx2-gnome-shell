// Unit tests only: Shell actors, settings and NetworkManager are in-process fakes.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {keepWiredVisible} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/panel-menus/wired-visibility.js';

const DIR = 'modules/alienware-gnome-customizer-manager@hsx2coder';
const KEY = 'quick-settings-wired-always-show';
const read = name => {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${DIR}/${name}`).load_contents(null);
    return new TextDecoder().decode(bytes).replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
};

class Signals {
    constructor() { this.handlers = new Map(); this.nextId = 1; }
    connect(signal, callback) {
        const id = this.nextId++;
        this.handlers.set(id, {signal, callback});
        return id;
    }
    disconnect(id) { this.handlers.delete(id); }
    emit(signal) {
        for (const {signal: name, callback} of [...this.handlers.values()]) {
            if (name === signal)
                callback(this);
        }
    }
    show() { this.visible = true; }
    hide() { this.visible = false; }
}

function fixture(enabled = false, lazyNetwork = false) {
    const settings = new Signals();
    settings.get_boolean = key => key === KEY ? enabled : true;
    const tile = {
        _client: {networking_enabled: true},
        _itemBinding: {source: null},
        visible: false,
        _sync() { this.visible = !!this._itemBinding.source; },
        activate() {},
        menu: {open() {}},
    };
    const sync = tile._sync;
    const network = {_wiredToggle: tile};
    const quickSettings = {
        container: new Signals(),
        _indicators: new Signals(),
        _darkMode: {quickSettingsItems: [new Signals()]},
        _nightLight: {quickSettingsItems: [new Signals()]},
        _doNotDisturb: {quickSettingsItems: [new Signals()]},
        _rfkill: {_rfkillToggle: new Signals(), _sync() {}},
        _network: lazyNetwork ? null : network,
    };
    const errors = [];
    const Customizer = new Function('Main', 'isHeadlessSession', 'hasBacklight',
        'keepWiredVisible', 'logError', `${read('subsystems/panel-menus/quick-settings.js')}\nreturn QuickSettingsCustomizer;`)(
        {panel: {statusArea: {quickSettings}}}, () => true, () => false,
        keepWiredVisible, error => errors.push(error.message));
    const customizer = new Customizer(settings, 50);
    return {
        customizer, settings, tile, sync, quickSettings, errors,
        toggle(value) { enabled = value; settings.emit(`changed::${KEY}`); },
        loadNetwork() {
            quickSettings._network = network;
            quickSettings._indicators.emit('child-added');
        },
    };
}

export function run({assert, assertEqual}) {
    return [
        ['unit: default setting leaves stock Wired untouched', () => {
            const f = fixture();
            f.customizer.start();
            assertEqual(f.tile._sync, f.sync);
            assertEqual(f.tile.visible, false);
            assertEqual(f.quickSettings._indicators.handlers.size, 0);
            f.customizer.stop();
            assertEqual(f.errors.length, 0);
        }],
        ['unit: settings switch takes effect live and restores native Wired on disable', () => {
            const f = fixture();
            f.customizer.start();
            f.toggle(true);
            assertEqual(f.tile.visible, true);
            f.toggle(true);
            f.toggle(false);
            assertEqual(f.tile._sync, f.sync);
            assertEqual(f.tile.visible, false);
            f.customizer.stop();
            assertEqual(f.errors.length, 0);
        }],
        ['unit: startup and lock/unlock cycles restore hooks and disconnect settings', () => {
            const f = fixture(true);
            for (let i = 0; i < 3; i++) {
                f.customizer.start();
                assertEqual(f.tile.visible, true);
                f.customizer.stop();
                assertEqual(f.tile._sync, f.sync);
                assertEqual(f.tile.visible, false);
                assertEqual(f.settings.handlers.size, 0);
                assertEqual(f.quickSettings._indicators.handlers.size, 0);
            }
            assertEqual(f.errors.length, 0);
        }],
        ['unit: lazily loaded Network indicator gets the requested visibility once', () => {
            const f = fixture(true, true);
            f.customizer.start();
            assertEqual(f.quickSettings._indicators.handlers.size, 1);
            f.loadNetwork();
            assertEqual(f.tile.visible, true);
            assertEqual(f.quickSettings._indicators.handlers.size, 0);
            f.customizer.stop();
            assertEqual(f.tile._sync, f.sync);
            assertEqual(f.errors.length, 0);
        }],
        ['unit: turning off before Network loads cancels the pending hook', () => {
            const f = fixture(true, true);
            f.customizer.start();
            f.toggle(false);
            assertEqual(f.quickSettings._indicators.handlers.size, 0);
            f.loadNetwork();
            assertEqual(f.tile._sync, f.sync);
            assertEqual(f.tile.visible, false);
            f.customizer.stop();
            assertEqual(f.errors.length, 0);
        }],
        ['unit: module disable before Network loads leaves no late callback', () => {
            const f = fixture(true, true);
            f.customizer.start();
            f.customizer.stop();
            f.loadNetwork();
            assertEqual(f.tile._sync, f.sync);
            assertEqual(f.settings.handlers.size, 0);
            assertEqual(f.quickSettings._indicators.handlers.size, 0);
            assertEqual(f.errors.length, 0);
        }],
        ['unit: a Shell without a Wired tile is handled without errors', () => {
            const f = fixture(true);
            f.quickSettings._network = {};
            f.customizer.start();
            f.customizer.stop();
            assertEqual(f.errors.length, 0);
        }],
        ['unit: Wired visibility key is boolean and preserves GNOME behavior by default', () => {
            const schema = Gio.SettingsSchemaSource.new_from_directory(`${DIR}/schemas`,
                Gio.SettingsSchemaSource.get_default(), false)
                .lookup('org.gnome.shell.extensions.gnome-customizer-manager', false);
            assert(schema.has_key(KEY), 'Wired visibility key is missing');
            const value = schema.get_key(KEY).get_default_value();
            assertEqual(value.get_type_string(), 'b');
            assertEqual(value.deepUnpack(), false);
        }],
        ['unit: Always show Wired is bound in GCM Quick Settings preferences', () => {
            class Widget {
                constructor(params) { Object.assign(this, params); this.children = []; }
                add(child) { this.children.push(child); }
            }
            const Adw = {PreferencesPage: Widget, PreferencesGroup: Widget, SwitchRow: Widget};
            const build = new Function('Adw', 'Gio', 'Gtk', 'buildProxyGroup', 'buildDisplayGroup',
                `${read('subsystems/panel-menus/prefs.js')}\nreturn buildQuickSettingsPage;`)(
                Adw, Gio, {}, () => new Widget(), () => new Widget());
            const bindings = [];
            const page = build({bind: (...args) => bindings.push(args)});
            assertEqual(page.title, 'Quick Settings');
            const binding = bindings.find(([key]) => key === KEY);
            assert(binding, 'Wired switch is missing from the Quick Settings page');
            assertEqual(binding[1].title, 'Always show Wired (LAN)');
            assertEqual(binding[2], 'active');
            assertEqual(binding[3], Gio.SettingsBindFlags.DEFAULT);
        }],
    ];
}
