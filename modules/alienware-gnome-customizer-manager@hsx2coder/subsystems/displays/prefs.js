import Adw from 'gi://Adw';
import Gio from 'gi://Gio';

export function buildDisplayGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Display Modes',
        description: 'Mirror the same desktop on every display, extend it across displays, ' +
            'or use only the built-in or external displays. ' +
            'Quick Settings is provided by Gnome Customizer Manager; keep that module enabled.',
    });
    const row = new Adw.SwitchRow({
        title: 'Show Displays in Quick Settings',
        subtitle: 'Only hides or shows the tile; your current display layout is not changed. ' +
            'Use Display Settings in the tile menu for arrangement, resolution, scale and primary display.',
    });
    settings.bind('quick-settings-displays', row, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
    return group;
}
