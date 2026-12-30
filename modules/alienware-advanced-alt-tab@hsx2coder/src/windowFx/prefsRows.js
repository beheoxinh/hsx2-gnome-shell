/** Rows bound to a setting, for the Windows FX page and its effect window. */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {parseColor} from './glow.js';
import {isSet, readOptions, writeOption} from './options.js';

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

const spinRow = (title, subtitle, [lower, upper, step]) => new Adw.SpinRow({
    title,
    subtitle,
    adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5}),
});

export function numberRow(settings, key, title, subtitle, range) {
    const row = spinRow(title, subtitle, range);
    settings.bind(key, row, 'value', BIND);
    return row;
}

/**
 * A color for a key that holds 'accent' (the system accent color) or #rrggbb.
 *
 * @returns {Gtk.Widget[]} a switch for the accent color, and the color itself
 */
export function colorRows(settings, key, _) {
    const accent = new Adw.SwitchRow({
        title: _('System Accent Color'), subtitle: _('Follows Settings › Appearance'),
    });
    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({with_alpha: false, modal: true}), valign: Gtk.Align.CENTER,
    });
    const color = new Adw.ActionRow({title: _('Color'), activatable_widget: button});
    color.add_suffix(button);
    const hex = ({red, green, blue}) =>
        `#${[red, green, blue].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;

    follow(settings, [key], accent, () => {
        const custom = parseColor(settings.get_string(key));
        accent.active = !custom;
        color.sensitive = custom !== null;
        const rgba = custom
            ? new Gdk.RGBA({red: custom[0], green: custom[1], blue: custom[2], alpha: 1})
            : Adw.StyleManager.get_default().accent_color_rgba;
        if (!rgba.equal(button.rgba))
            button.rgba = rgba;
    });
    const store = value => value !== settings.get_string(key) && settings.set_string(key, value);
    accent.connect('notify::active', () => {
        if (accent.active !== !parseColor(settings.get_string(key)))
            store(accent.active ? 'accent' : hex(button.rgba));
    });
    button.connect('notify::rgba', () => !accent.active && store(hex(button.rgba)));
    return [accent, color];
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
 * One toggle per choice, all in sight.
 *
 * @param {{id: string|number, label: string}[]} choices
 * @param {number} columns
 * @param {Function} onChosen - called with the id of the one that is now on
 * @returns {{grid: Gtk.Grid, show: Function}} show(id) switches that one on,
 *   and all off for an id that is not there
 */
function toggles(choices, columns, onChosen) {
    const grid = new Gtk.Grid({column_homogeneous: true, column_spacing: 6, row_spacing: 6});
    const buttons = new Map();
    let group = null;
    choices.forEach(({id, label}, i) => {
        const button = new Gtk.ToggleButton({label, group, hexpand: true, can_shrink: true});
        group ??= button;
        button.connect('toggled', () => button.active && onChosen(id));
        buttons.set(id, button);
        grid.attach(button, i % columns, Math.floor(i / columns), 1, 1);
    });
    const show = id => {
        const chosen = buttons.get(id);
        if (chosen)
            chosen.active = true;
        else
            buttons.forEach(button => (button.active = false));
    };
    return {grid, show};
}

/** The toggles for a key that holds one id. Parameters as for toggles(). */
export function choiceGrid(settings, key, choices, columns) {
    const {grid, show} = toggles(choices, columns, id => {
        if (settings.get_string(key) !== id)
            settings.set_string(key, id);
    });
    // an id this build does not know leaves all of them off
    follow(settings, [key], grid, () => show(settings.get_string(key)));
    return grid;
}

/** more choices than this do not fit side by side with their words: a drop-down then */
const SIDE_BY_SIDE = 4;

const UNITS = {
    'px': 'In pixels', '%': 'In percent', '°': 'In degrees', 'ms': 'In milliseconds',
};

/**
 * A row for one option of one effect, see options.js. It shows the value in
 * use; a button makes one that was set automatic again.
 *
 * @param {Gio.Settings} settings
 * @param {string[]} path - component, effect and name of the option
 * @param {object} option - entry of OPTIONS
 * @param {Function} _ - gettext
 * @returns {{row: Adw.PreferencesRow, update: Function}} update() after a
 *   change of the settings
 */
export function optionRow(settings, path, option, _) {
    const [component, id, name] = path;
    const {title, choices, unit, note, min, max, step} = option;
    const current = () => readOptions(settings, component, id)[name];
    const store = value => writeOption(settings, ...path, value, all => new GLib.Variant('a{si}', all));
    const choose = value => value !== current() && store(value);
    const automatic = new Gtk.Button({
        icon_name: 'edit-undo-symbolic', tooltip_text: _('Automatic'), valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    automatic.connect('clicked', () => store(null));

    let row, show;
    if (choices?.length > SIDE_BY_SIDE) {
        row = new Adw.ComboRow({title: _(title), model: Gtk.StringList.new(choices.map(c => _(c)))});
        row.connect('notify::selected', () => choose(row.selected));
        show = value => (row.selected = value);
        row.add_suffix(automatic);
    } else if (choices) {
        row = new Adw.ActionRow({title: _(title)});
        const {grid, show: showChoice} = toggles(
            choices.map((label, index) => ({id: index, label: _(label)})), choices.length, choose);
        grid.valign = Gtk.Align.CENTER;
        row.add_suffix(grid);
        show = showChoice;
    } else {
        const about = [UNITS[unit], note].filter(Boolean).map(text => _(text)).join(' · ');
        row = spinRow(_(title), about, [min, max, step]);
        row.connect('notify::value', () => choose(Math.round(row.value)));
        show = value => (row.value = value);
        row.add_suffix(automatic);
    }
    const update = () => {
        show(current());
        automatic.visible = isSet(settings, ...path);
    };
    update();
    return {row, update};
}
