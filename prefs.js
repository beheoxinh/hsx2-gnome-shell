import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';


import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import TopbarPrefs from './modules/alienware-topbar@hsx2coder/prefs.js';
import DashToPanelPrefs from './modules/alienware-dash-to-panel@hsx2coder/prefs.js';
import DingPrefs from './modules/alienware-desktop-enable-gnome@hsx2coder/prefs.js';
import AdvancedAltTabPrefs from './modules/alienware-advanced-alt-tab@hsx2coder/prefs.js';
import GnomeCustomizerManagerPrefs from './modules/alienware-gnome-customizer-manager@hsx2coder/prefs.js';

import {MODULES, buildSubMetadata} from './modules.js';
import {
    detectDistroFamily,
    findConflictingExtensions,
    libraryIssues,
    missingLibraries,
} from './lib/optional.js';
import {createDepIssueRow} from './lib/ui/depBanner.js';

const PREFS_REGISTRY = {
    'alienware-topbar@hsx2coder': TopbarPrefs,
    'alienware-dash-to-panel@hsx2coder': DashToPanelPrefs,
    'alienware-desktop-enable-gnome@hsx2coder': DingPrefs,
    'alienware-advanced-alt-tab@hsx2coder': AdvancedAltTabPrefs,
    'alienware-gnome-customizer-manager@hsx2coder': GnomeCustomizerManagerPrefs,
};

export default class AlienwareSuitePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        window.set_title('Alienware Suite — hsx2coder');
        window.set_default_size(1000, 750);

        const page = new Adw.PreferencesPage({
            title: _('Modules'),
            icon_name: 'preferences-system-symbolic',
        });

        const headerGroup = new Adw.PreferencesGroup({
            title: _('Alienware Suite'),
            description:
                'Master switches for every module. ' +
                'Open per-module settings with the Configure button.',
        });
        page.add(headerGroup);

        // filled once the libraries have been tried; hidden when all load
        const missingGroup = new Adw.PreferencesGroup({
            title: _('Optional system dependencies'),
            description: _('The suite runs without these, but the listed features stay limited until installed.'),
            visible: false,
        });
        page.add(missingGroup);
        let prefsClosed = false;
        window.connect('close-request', () => {
            prefsClosed = true;
            return false;
        });
        missingLibraries()
            .then(missing => {
                if (!prefsClosed)
                    this._showMissing(missingGroup, missing);
            })
            .catch(logError);

        const conflictGroup = new Adw.PreferencesGroup({
            title: _('Conflicting extensions enabled'),
            description: _('Disable these standalone extensions to avoid duplicate panels, icons, or menus.'),
            visible: false,
        });
        page.add(conflictGroup);
        this._showConflicts(conflictGroup);

        const togglesGroup = new Adw.PreferencesGroup({
            title: _('Modules'),
            description:
                'Disabling a module here unloads it immediately, without a shell reload. ' +
                'Re-enabling reloads it without restarting the shell.',
        });
        page.add(togglesGroup);

        for (const def of MODULES) {
            const row = new Adw.ActionRow({
                title: def.title.replace('&', '&amp;'),
            });

            if (def.iconName) {
                const icon = new Gtk.Image({
                    icon_name: def.iconName,
                    pixel_size: 20,
                    margin_end: 6,
                });
                row.add_prefix(icon);
            }

            const toggle = new Gtk.Switch({
                valign: Gtk.Align.CENTER,
                active: settings.get_boolean(def.enableKey),
            });
            settings.bind(
                def.enableKey,
                toggle,
                'active',
                Gio.SettingsBindFlags.DEFAULT,
            );
            row.add_suffix(toggle);

            if (def.prefsEntry && PREFS_REGISTRY[def.uuid]) {
                const button = new Gtk.Button({
                    icon_name: 'emblem-system-symbolic',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                    tooltip_text: _('Configure…'),
                });
                button.connect('clicked', () =>
                    this._openModuleWindow(window, def),
                );
                row.add_suffix(button);
            }

            row.activatable_widget = toggle;
            togglesGroup.add(row);
        }

        const inputGroup = new Adw.PreferencesGroup({title: _('Input Methods')});
        const helperRow = new Adw.SwitchRow({
            title: _('WMClass Helper'),
            subtitle: _('Allow apps on the session bus to read the focused window’s WM_CLASS, app ID and PID. Disable wmclass-helper@local before turning this on.'),
        });
        settings.bind('wm-class-helper', helperRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        inputGroup.add(helperRow);
        page.add(inputGroup);

        const aboutGroup = new Adw.PreferencesGroup({title: _('About')});
        const aboutRow = new Adw.ActionRow({
            title: _('Alienware Suite'),
            // metadata.json has no "version": with one, extensions.gnome.org
            // offers an update for a UUID it does not host, at every login
            subtitle: `${this.metadata.uuid} · v${this.metadata['version-name']}`,
        });
        const aboutIcon = new Gtk.Image({
            icon_name: 'help-about-symbolic',
            pixel_size: 20,
            margin_end: 6,
        });
        aboutRow.add_prefix(aboutIcon);
        aboutGroup.add(aboutRow);
        page.add(aboutGroup);

        window.add(page);

        // Deep links: the shell writes "<module uuid>/<section>[/<action>]"
        // to prefs-target and calls openPreferences(). Read it now for a new
        // window, and on change for one that is already open (the shell then
        // only raises it).
        const followTarget = () => {
            const target = settings.get_string('prefs-target');
            if (!target)
                return;
            settings.set_string('prefs-target', '');
            const [uuid, section, action] = target.split('/');
            const def = MODULES.find(m => m.uuid === uuid);
            if (def)
                this._openModuleWindow(window, def, {section, action});
        };
        const targetId = settings.connect('changed::prefs-target', followTarget);
        window.connect('close-request', () => {
            settings.disconnect(targetId);
            return false;
        });
        if (settings.get_string('prefs-target')) {
            // the module window is transient for this one: wait until it maps
            const mapId = window.connect('map', () => {
                window.disconnect(mapId);
                followTarget();
            });
        }
    }

    /**
     * @param {Adw.PreferencesGroup} group
     * @param {object[]} libraries entries of OPTIONAL_LIBRARIES that did not load
     */
    _showMissing(group, libraries) {
        const issues = libraryIssues(libraries, detectDistroFamily());
        for (const issue of issues)
            group.add(createDepIssueRow(issue));
        group.visible = issues.length > 0;
    }

    _showConflicts(group) {
        try {
            const shellSchema = Gio.SettingsSchemaSource.get_default()?.lookup('org.gnome.shell', true);
            if (!shellSchema)
                return;
            const shell = new Gio.Settings({settings_schema: shellSchema});
            const conflicts = findConflictingExtensions(
                shell.get_strv('enabled-extensions'),
                shell.get_strv('disabled-extensions'),
            );
            for (const {name, uuid, conflictsWith} of conflicts) {
                group.add(createDepIssueRow({
                    severity: 'warning',
                    title: `${name} (${uuid})`,
                    message: `Conflicts with ${conflictsWith}. Disable it with:`,
                    command: `gnome-extensions disable ${uuid}`,
                }));
            }
            group.visible = conflicts.length > 0;
        } catch (e) {
            logError(e, '[alienware-suite] conflict check');
        }
    }

    /**
     * @param {Gtk.Window} parent
     * @param {object} def MODULES entry
     * @param {{section?: string, action?: string}} [target] page to open on
     */
    _openModuleWindow(parent, def, target = null) {
        const PrefsClass = PREFS_REGISTRY[def.uuid];
        if (!PrefsClass) {
            this._notify(parent, `No preferences UI for ${def.title}`);
            return;
        }

        let subPrefs;
        let subMetadata;
        try {
            subMetadata = buildSubMetadata(this, def);
            subPrefs = new PrefsClass(subMetadata);
            subPrefs.prefsTarget = target;
            // Ensure translation lookup resolves sub-extension or suite fallback
            if (!subPrefs.gettext) {
                subPrefs.gettext = str => this.gettext ? this.gettext(str) : str;
                subPrefs.ngettext = (str, p, n) => this.ngettext ? this.ngettext(str, p, n) : (n === 1 ? str : p);
            }
        } catch (e) {
            logError(e, `[alienware-suite] cannot construct prefs for ${def.uuid}`);
            this._notify(parent, `Failed to load preferences for ${def.title}`);
            return;
        }

        // Module provides its own window (ViewSwitcher + ViewStack top tabs)
        if (typeof subPrefs.openPreferences === 'function') {
            try {
                subPrefs.openPreferences(parent);
            } catch (e) {
                logError(e, `[alienware-suite] openPreferences threw for ${def.uuid}`);
                this._notify(parent, `Preferences failed for ${def.title}`);
            }
            return;
        }

        // Fallback: legacy Adw.PreferencesWindow sub-window
        const subWindow = new Adw.PreferencesWindow({
            transient_for: parent,
            modal: true,
            title: def.title,
            search_enabled: true,
            default_width: 1000,
            default_height: 750,
        });
        subWindow.set_default_size(1000, 750);

        try {
            const result = subPrefs.fillPreferencesWindow(subWindow);
            if (result && typeof result.then === 'function') {
                result.catch(e =>
                    logError(e, `[alienware-suite] async fill failed for ${def.uuid}`),
                );
            }
        } catch (e) {
            logError(e, `[alienware-suite] fillPreferencesWindow threw for ${def.uuid}`);
            this._notify(parent, `Preferences failed for ${def.title}`);
            subWindow.destroy();
            return;
        }

        subWindow.present();
    }

    _notify(parent, message) {
        const dialog = new Adw.MessageDialog({
            transient_for: parent,
            modal: true,
            heading: 'Alienware Suite',
            body: message,
        });
        dialog.add_response('ok', 'OK');
        dialog.set_default_response('ok');
        dialog.present();
    }
}
