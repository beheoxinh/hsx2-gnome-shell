import Adw from 'gi://Adw';
import Gio from 'gi://Gio';

export function buildDisplayGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Display Modes',
        description: 'Choose which connected displays are enabled, then mirror or extend the active displays. ' +
            'At least one display stays enabled; the built-in panel is recovered if all external displays are unplugged. ' +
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
