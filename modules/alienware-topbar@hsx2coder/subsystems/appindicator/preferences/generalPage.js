/* exported  GeneralPage*/

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import GObject from 'gi://GObject';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';


export var GeneralPage = GObject.registerClass(
class AppIndicatorGeneralPage extends Adw.PreferencesPage {
    _init(settings, settingsKey) {
        super._init({
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
            name: 'General Page',
        });

        this._settings = settings;
        this._settingsKey = settingsKey;

        this.group = new Adw.PreferencesGroup();  // no title since only single group

        const legacyTraySwitch = new Adw.SwitchRow({
            title: _('Enable Legacy Tray Icons support'),
            subtitle: _('Add X11 legacy tray icons to the panel area'),
            active: this._settings.get_boolean(this._settingsKey.LEGACY_TRAY_ENABLED),
        });

        legacyTraySwitch.connect('notify::active', widget =>
            this._settings.set_boolean(
                this._settingsKey.LEGACY_TRAY_ENABLED,
                widget.get_active()
            )
        );

        this.group.add(legacyTraySwitch);

        const compactModeSwitch = new Adw.SwitchRow({
            title: _('Compact Mode'),
            subtitle: _('Puts tray indicators closer together'),
            active: this._settings.get_boolean(this._settingsKey.COMPACT_MODE_ENABLED),
        });

        compactModeSwitch.connect('notify::active', widget =>
            this._settings.set_boolean(
                this._settingsKey.COMPACT_MODE_ENABLED,
                widget.get_active()
            )
        );

        this.group.add(compactModeSwitch);

        this._createSpinRow({
            title: _('Opacity'),
            settingsKey: this._settingsKey.ICON_OPACITY,
            from: 0,
            to: 255,
            step: 1,
            round: true,
        });

        this._createSpinRow({
            title: _('Desaturation'),
            settingsKey: this._settingsKey.ICON_SATURATION,
            from: 0.0,
            to: 1.0,
            step: 0.1,
        });

        this._createSpinRow({
            title: _('Brightness'),
            settingsKey: this._settingsKey.ICON_BRIGHTNESS,
            from: -1.0,
            to: 1.0,
            step: 0.1,
        });

        this._createSpinRow({
            title: _('Contrast'),
            settingsKey: this._settingsKey.ICON_CONTRAST,
            from: -1.0,
            to: 1.0,
            step: 0.1,
        });

        this._createSpinRow({
            title: _('Icon Size'),
            settingsKey: this._settingsKey.ICON_SIZE,
            from: 0,
            to: 96,
            step: 2,
            round: true,
        });

        const hoverName = new Adw.SwitchRow({
            title: _('Show the name on hover'),
            subtitle: _('Names can be changed under Custom Icons'),
        });
        this._settings.bind(this._settingsKey.HOVER_NAME, hoverName, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        this.group.add(hoverName);

        const alignmentList = new Gtk.StringList();
        const comboItems = [
            {pos: 'center', label: _('Center')},
            {pos: 'left', label: _('Left')},
            {pos: 'right', label: _('Right')},
        ];

        comboItems.forEach(item => alignmentList.append(item.label));

        const combo = new Adw.ComboRow({
            title: _('Tray Horizontal Alignment'),
            model: alignmentList,
        });
        const trayPos = this._settings.get_string(this._settingsKey.TRAY_POS);
        combo.set_selected(comboItems.findIndex(item => trayPos === item.pos));

        combo.connect('notify::selected', widget => this._settings.set_string(
            this._settingsKey.TRAY_POS, comboItems[widget.get_selected()].pos));

        this.group.add(combo);
        this.add(this.group);
        this._buildFanGroup();
    }

    // The fan the extra tray icons open in once there are too many of them.
    _buildFanGroup() {
        const keys = this._settingsKey;
        const group = new Adw.PreferencesGroup({
            title: _('Tray Fan'),
            description: _('With many tray icons, the extra ones leave the bar and open in an arc ' +
                'from a "+N" button. A row takes the same clicks and scroll as its icon, ' +
                'and right-click opens the app\'s menu beside it. ' +
                'Drag icons, on a row or in the bar, to reorder them or move them in and out. ' +
                'Right-click the "+N" button to open these settings.'),
        });
        const enable = new Adw.SwitchRow({title: _('Collapse extra tray icons into a fan')});
        this._settings.bind(keys.FAN_ENABLED, enable, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(enable);

        const spin = (key, title, subtitle, from, to) => {
            const row = Adw.SpinRow.new_with_range(from, to, 1);
            row.title = title;
            row.subtitle = subtitle;
            this._settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            this._settings.bind(keys.FAN_ENABLED, row, 'sensitive',
                Gio.SettingsBindFlags.GET);
            group.add(row);
        };
        spin(keys.FAN_THRESHOLD, _('Use the fan above'),
            _('Number of tray icons the bar shows as they are'), 1, 30);
        spin(keys.FAN_KEEP, _('Icons kept in the bar'),
            _('Beside the "+N" button; always fewer than the number above'), 0, 29);
        spin(keys.FAN_ICON_SIZE, _('Icon size in the fan'),
            _('In pixels; 0 is the same as "Icon Size" above'), 0, 48);

        const names = new Adw.SwitchRow({
            title: _('Show icon names in the fan'),
            subtitle: _('Names can be changed under Custom Icons'),
        });
        this._settings.bind(keys.FAN_SHOW_NAMES, names, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind(keys.FAN_ENABLED, names, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(names);

        const alerts = new Adw.SwitchRow({
            title: _('Show a notifying icon in the bar'),
            subtitle: _('While it asks for attention or draws a red badge. ' +
                'Off: a dot on the "+N" button'),
        });
        this._settings.bind(keys.FAN_SHOW_ALERTS, alerts, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind(keys.FAN_ENABLED, alerts, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(alerts);

        // pinned icons: added from the Custom Icons page, removable here even
        // when their app is not running
        const pinned = new Adw.ExpanderRow({title: _('Always in the bar')});
        let rows = [];
        const fill = () => {
            for (const row of rows)
                pinned.remove(row);
            rows = this._settings.get_strv(keys.FAN_PINNED).map(pattern => {
                const row = new Adw.ActionRow({
                    title: GLib.markup_escape_text(pattern, -1),
                });
                const remove = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    tooltip_text: _('Remove'),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                });
                remove.connect('clicked', () => this._settings.set_strv(keys.FAN_PINNED,
                    this._settings.get_strv(keys.FAN_PINNED).filter(p => p !== pattern)));
                row.add_suffix(remove);
                pinned.add_row(row);
                return row;
            });
            pinned.subtitle = rows.length
                ? _('These never move into the fan')
                : _('Pin one with the pin button under Custom Icons › Running Tray Icons');
        };
        const changedId = this._settings.connect(`changed::${keys.FAN_PINNED}`, fill);
        this.connect('destroy', () => this._settings.disconnect(changedId));
        fill();
        group.add(pinned);
        this.add(group);
    }

    _createSpinRow(args) {
        const {
            title = 'Default Title',
            subtitle = null,
            settingsKey = '',
            from = 0,
            to = 100,
            step = 1,
            round = false,
        } = args;

        const spin = Adw.SpinRow.new_with_range(from, to, step);
        spin.title = title;
        if (subtitle !== null)
            spin.subtitle = subtitle;

        // The non-round keys are doubles ('d'): reading them with get_int()
        // tripped a GVariant type assertion and always showed 0, and with no
        // digits a 0.1 step displayed as 0 or 1.
        spin.digits = round ? 0 : 2;
        spin.set_value(round
            ? this._settings.get_int(settingsKey)
            : this._settings.get_double(settingsKey));

        // notify::value fires on real changes only. The old 'output' handler
        // ran on every redraw and wrote the shown value back, so opening the
        // page could overwrite the stored one.
        spin.connect('notify::value', widget => {
            const value = widget.get_value();
            if (round)
                this._settings.set_int(settingsKey, Math.round(value));
            else
                this._settings.set_double(settingsKey, value);
        });

        this.group.add(spin);
    }
});
