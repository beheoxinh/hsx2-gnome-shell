// Unit tests only: preferences widgets and binding use in-process fakes;
// the schema is read locally without creating a dconf connection.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-gnome-customizer-manager@hsx2coder';
const KEY = 'quick-settings-displays';

function preferenceGroup() {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${DIR}/subsystems/displays/prefs.js`)
        .load_contents(null);
    const source = new TextDecoder().decode(bytes)
        .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
    const Adw = {
        PreferencesGroup: class {
            constructor(params) { Object.assign(this, params); this.rows = []; }
            add(row) { this.rows.push(row); }
        },
        SwitchRow: class {
            constructor(params) { Object.assign(this, params); }
        },
    };
    const bindings = [];
    const settings = {bind: (...args) => bindings.push(args)};
    const build = new Function('Adw', 'Gio', `${source}\nreturn buildDisplayGroup;`)(Adw, Gio);
    return {group: build(settings), bindings};
}

export function run({assert, assertEqual}) {
    return [
        ['unit: display preferences bind a visibility switch, not a monitor mode', () => {
            const {group, bindings} = preferenceGroup();
            assertEqual(group.title, 'Display Modes');
            assertEqual(group.rows.length, 1);
            assertEqual(group.rows[0].title, 'Show Displays in Quick Settings');
            assertEqual(bindings.length, 1);
            assertEqual(bindings[0][0], KEY);
            assertEqual(bindings[0][1], group.rows[0]);
            assertEqual(bindings[0][2], 'active');
            assertEqual(bindings[0][3], Gio.SettingsBindFlags.DEFAULT);
        }],
        ['unit: saved Extend profile has an empty string default and is not a mode switch', () => {
            const schema = Gio.SettingsSchemaSource.new_from_directory(`${DIR}/schemas`,
                Gio.SettingsSchemaSource.get_default(), false)
                .lookup('org.gnome.shell.extensions.gnome-customizer-manager', false);
            const key = 'quick-settings-displays-extend-profile';
            assert(schema.has_key(key));
            assertEqual(schema.get_key(key).get_default_value().deepUnpack(), '');
        }],
        ['unit: the display visibility schema is boolean and enabled by default', () => {
            const schema = Gio.SettingsSchemaSource.new_from_directory(`${DIR}/schemas`,
                Gio.SettingsSchemaSource.get_default(), false)
                .lookup('org.gnome.shell.extensions.gnome-customizer-manager', false);
            assert(schema.has_key(KEY), 'display visibility key is missing');
            const value = schema.get_key(KEY).get_default_value();
            assertEqual(value.get_type_string(), 'b');
            assertEqual(value.deepUnpack(), true);
        }],
    ];
}
