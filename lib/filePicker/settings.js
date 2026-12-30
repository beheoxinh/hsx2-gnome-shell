// The picker's preferences. It runs outside the Shell, so the schema is loaded
// from the directory of the module that owns the settings page.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const SCHEMA_ID = 'org.gnome.shell.extensions.custom-picker';
const SCHEMA_DIR = '../../modules/alienware-advanced-alt-tab@hsx2coder/schemas';

export function pickerSettings() {
    const [file] = GLib.filename_from_uri(import.meta.url);
    const source = Gio.SettingsSchemaSource.new_from_directory(
        GLib.canonicalize_filename(SCHEMA_DIR, GLib.path_get_dirname(file)),
        Gio.SettingsSchemaSource.get_default(), false);
    return new Gio.Settings({settings_schema: source.lookup(SCHEMA_ID, false)});
}
