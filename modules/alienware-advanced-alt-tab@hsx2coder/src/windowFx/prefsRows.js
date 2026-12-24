/** Rows bound to a setting, for the Windows FX page and its effect window. */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

const BIND = Gio.SettingsBindFlags.DEFAULT;

/**
 * Run `update` now and whenever one of the keys changes, as long as the
 * widget lives.
 */
export function follow(settings, keys, widget, update) {
    const ids = keys.map(key => settings.connect(`changed::${key}`, update));
    widget.connect('destroy', () => ids.splice(0).forEach(id => settings.disconnect(id)));
    update();
}

export function numberRow(settings, key, title, subtitle, [lower, upper, step]) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5}),
    });
    settings.bind(key, row, 'value', BIND);
    return row;
}

export function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', BIND);
    return row;
}

/**
 * A drop-down for a key that holds one id.
 *
 * @param {Gio.Settings} settings
 * @param {string} key
 * @param {{id: string, label: string}[]} choices
 */
export function choiceDropDown(settings, key, choices) {
    const dropDown = new Gtk.DropDown({
        model: Gtk.StringList.new(choices.map(c => c.label)), valign: Gtk.Align.CENTER,
    });
    follow(settings, [key], dropDown, () => {
        const index = choices.findIndex(c => c.id === settings.get_string(key));
        // a drop-down always shows something: an unknown id leaves it as it was
        if (index >= 0)
            dropDown.selected = index;
    });
    dropDown.connect('notify::selected', () => {
        const choice = choices[dropDown.selected];
        if (choice && choice.id !== settings.get_string(key))
            settings.set_string(key, choice.id);
    });
    return dropDown;
}

/**
 * One toggle per choice, all in sight, for a key that holds one id.
 *
 * @param {Gio.Settings} settings
 * @param {string} key
 * @param {{id: string, label: string}[]} choices
 * @param {number} columns
 */
export function choiceGrid(settings, key, choices, columns) {
    const grid = new Gtk.Grid({column_homogeneous: true, column_spacing: 6, row_spacing: 6});
    const buttons = new Map();
    let group = null;
    choices.forEach(({id, label}, i) => {
        const button = new Gtk.ToggleButton({label, group, hexpand: true});
        group ??= button;
        button.connect('toggled', () => {
            if (button.active && settings.get_string(key) !== id)
                settings.set_string(key, id);
        });
        buttons.set(id, button);
        grid.attach(button, i % columns, Math.floor(i / columns), 1, 1);
    });
    follow(settings, [key], grid, () => {
        const chosen = buttons.get(settings.get_string(key));
        if (chosen)
            chosen.active = true;
        else // an id this build does not know
            buttons.forEach(button => (button.active = false));
    });
    return grid;
}
