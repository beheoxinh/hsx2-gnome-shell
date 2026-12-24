/**
 * The "Windows FX" preferences page: a main switch, then one expander per
 * component with its own switch, effect and duration.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {COMPONENTS, EFFECTS} from './catalog.js';

const BIND = Gio.SettingsBindFlags.DEFAULT;

/** [component, title, subtitle], in page order */
const ACTIONS = [
    ['open', 'Opening', 'When a new window appears'],
    ['close', 'Closing', 'When a window is closed'],
    ['minimize', 'Minimizing', 'When a window goes to the panel'],
    ['restore', 'Restoring', 'When a minimized window comes back'],
    ['maximize', 'Maximizing', 'When a window is maximized or unmaximized'],
];

function choiceRow(settings, key, title, choices) {
    const row = new Adw.ComboRow({
        title,
        model: Gtk.StringList.new(choices.map(c => c.label)),
        enable_search: choices.length > 8,
        expression: Gtk.PropertyExpression.new(Gtk.StringObject, null, 'string'),
    });
    const show = () => {
        const index = choices.findIndex(c => c.id === settings.get_string(key));
        row.selected = index < 0 ? Gtk.INVALID_LIST_POSITION : index;
    };
    show();
    row.connect('notify::selected', () => {
        const choice = choices[row.selected];
        if (choice && choice.id !== settings.get_string(key))
            settings.set_string(key, choice.id);
    });
    const id = settings.connect(`changed::${key}`, show);
    row.connect('destroy', () => settings.disconnect(id));
    return row;
}

function numberRow(settings, key, title, subtitle, [lower, upper, step]) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5}),
    });
    settings.bind(key, row, 'value', BIND);
    return row;
}

function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', BIND);
    return row;
}

function expander(settings, key, title, subtitle, rows) {
    const row = new Adw.ExpanderRow({title, subtitle, show_enable_switch: true});
    settings.bind(key, row, 'enable-expansion', BIND);
    rows.forEach(r => row.add_row(r));
    return row;
}

/**
 * @param {Gio.Settings} settings - org.gnome.shell.extensions.windows-fx
 * @param {Function} _ - gettext
 * @returns {Adw.PreferencesPage}
 */
export function buildWindowFxPage(settings, _) {
    const page = new Adw.PreferencesPage({
        title: _('Windows FX'),
        icon_name: 'applications-graphics-symbolic',
    });
    const group = (title, description, rows, gated = true) => {
        const g = new Adw.PreferencesGroup({title, description});
        rows.forEach(r => g.add(r));
        if (gated)
            settings.bind('fx-enabled', g, 'sensitive', Gio.SettingsBindFlags.GET);
        page.add(g);
    };

    group('', null, [
        switchRow(settings, 'fx-enabled', _('Windows FX'),
            _('Effects for opening, closing, minimizing, maximizing and moving windows')),
    ], false);

    group(_('Effects'), _('Switch an action off to keep the GNOME animation for it'), [
        ...ACTIONS.map(([name, title, subtitle]) => {
            const {key, effectKey, timeKey, label, effects} = COMPONENTS[name];
            return expander(settings, key, _(title), _(subtitle), [
                choiceRow(settings, effectKey, _('Effect'),
                    effects.map(id => ({id, label: _(EFFECTS[id][label])}))),
                numberRow(settings, timeKey, _('Duration'),
                    _('Milliseconds, 0 for what suits the effect'), [0, 3000, 50]),
            ]);
        }),
        expander(settings, 'fx-move', _('Moving'), _('Wobbly windows while dragging'), [
            numberRow(settings, 'fx-move-strength', _('Wobble'),
                _('1 is stiff, 10 is jelly'), [1, 10, 1]),
        ]),
    ]);

    group(_('Details'), null, [
        switchRow(settings, 'fx-dialogs', _('Dialogs'),
            _('Use the opening and closing effects for dialogs too')),
        numberRow(settings, 'fx-particle-size', _('Particle Size'),
            _('Grain of the dissolving effects, in pixels'), [2, 24, 1]),
        choiceRow(settings, 'fx-dust-direction', _('Dust Direction'), [
            {id: 'right', label: _('To the right')},
            {id: 'left', label: _('To the left')},
        ]),
    ]);
    return page;
}
