/**
 * The "Windows FX" preferences page: a main switch, then one row per window
 * action with its effect and its own switch, and one for the focus glow.
 * "Customize" opens effectDialog.js: the effect playing, and everything that
 * can be set about it.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {COMPONENTS, EFFECTS, chosenEffect} from './catalog.js';
import {openEffectDialog} from './effectDialog.js';
import {parseColor} from './glow.js';
import {choiceDropDown, follow, switchRow} from './prefsRows.js';

const {DEFAULT, GET} = Gio.SettingsBindFlags;
/** fits the longest effect name, so that the column stays put */
const CHOICE_WIDTH = 210;

/** [component, title, icon], in page order */
const ACTIONS = [
    ['open', 'Opening', 'window-new-symbolic'],
    ['close', 'Closing', 'window-close-symbolic'],
    ['minimize', 'Minimizing', 'window-minimize-symbolic'],
    ['restore', 'Restoring', 'window-restore-symbolic'],
    ['maximize', 'Maximizing', 'window-maximize-symbolic'],
    ['move', 'Moving', 'input-mouse-symbolic'],
];
/** the two parts of Show Apps, which play one after the other */
const SHOW_APPS = [
    ['appsScreen', 'Opening the Screen', 'view-fullscreen-symbolic'],
    ['apps', 'Icons and Grid', 'view-app-grid-symbolic'],
];
const FOCUS = ['focus', 'Focused Window', 'focus-windows-symbolic'];

/** components without a choice of effects: their switch, and what the row tells about them */
const SINGLE = {
    focus: {
        key: 'fx-focus', keys: ['fx-focus-color', 'fx-focus-size'], off: 'No glow',
        describe: (settings, _) => {
            const color = settings.get_string('fx-focus-color');
            return `${parseColor(color) ? color : _('Accent color')} · ${settings.get_int('fx-focus-size')} px`;
        },
    },
};

function actionRow(settings, [name, english, icon], _) {
    const title = _(english);
    const {key, effectKey, timeKey, label, effects} = COMPONENTS[name] ?? SINGLE[name];
    const row = new Adw.ActionRow({title});
    row.add_prefix(new Gtk.Image({icon_name: icon}));

    if (effects) {
        const choice = choiceDropDown(settings, effectKey,
            effects.map(id => ({id, label: _(EFFECTS[id][label])})));
        choice.update_property([Gtk.AccessibleProperty.LABEL], [`${title}: ${_('Effect')}`]);
        choice.width_request = CHOICE_WIDTH;
        follow(settings, ['fx-enabled', key], choice, () => {
            choice.sensitive = settings.get_boolean('fx-enabled') && settings.get_boolean(key);
        });
        row.add_suffix(choice);
    }

    const open = new Gtk.Button({label: _('Customize'), valign: Gtk.Align.CENTER});
    open.connect('clicked', () => openEffectDialog(row.get_root(), settings, name, title, _));
    row.add_suffix(open);
    // this one also works with everything off: look first, then switch it on
    row.activatable_widget = open;

    const toggle = new Gtk.Switch({valign: Gtk.Align.CENTER});
    toggle.update_property([Gtk.AccessibleProperty.LABEL], [title]);
    settings.bind(key, toggle, 'active', DEFAULT);
    settings.bind('fx-enabled', toggle, 'sensitive', GET);
    row.add_suffix(toggle);

    const single = SINGLE[name];
    follow(settings, [key, ...single?.keys ?? [effectKey, timeKey ?? 'fx-move-strength']], row, () => {
        if (!settings.get_boolean(key)) {
            row.subtitle = _(single?.off ?? 'GNOME animation');
        } else if (single) {
            row.subtitle = single.describe(settings, _);
        } else {
            const pick = chosenEffect(settings, name);
            const amount = timeKey ? `${pick?.time} ms` : `${_('Strength')} ${settings.get_int('fx-move-strength')}/10`;
            row.subtitle = pick ? amount : _('GNOME animation');
        }
    });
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
    const group = (title, description, rows) => {
        const g = new Adw.PreferencesGroup({title, description});
        rows.forEach(r => g.add(r));
        page.add(g);
    };

    group('', null, [
        switchRow(settings, 'fx-enabled', _('Windows FX'),
            _('Effects for opening, closing, minimizing, maximizing and moving windows, for the Show Apps screen, and a glow around the focused window')),
    ]);
    group(_('Effects'), _('Customize shows the effect playing, with its duration and other options. Switch an action off to keep the GNOME animation.'),
        ACTIONS.map(action => actionRow(settings, action, _)));

    const dialogs = switchRow(settings, 'fx-dialogs', _('Dialogs'),
        _('Use the opening and closing effects for dialogs too'));
    settings.bind('fx-enabled', dialogs, 'sensitive', GET);
    group('', null, [dialogs]);

    group(_('Show Apps'), _('The list of all apps. The screen as a whole can come in from the desktop with an effect, and its icons can then move on their own. Closing can have effects of its own.'),
        SHOW_APPS.map(action => actionRow(settings, action, _)));

    group(_('Focus'), _('A glow shows which window has the focus. Maximized and fullscreen windows have none.'),
        [actionRow(settings, FOCUS, _)]);
    return page;
}
