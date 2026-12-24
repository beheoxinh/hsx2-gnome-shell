/**
 * The "Windows FX" preferences page: a main switch, then one row per window
 * action with its own switch. A row opens effectDialog.js, where the effect
 * is chosen while it plays.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {COMPONENTS, chosenEffect} from './catalog.js';
import {openEffectDialog} from './effectDialog.js';
import {follow, switchRow} from './prefsRows.js';

const {DEFAULT, GET} = Gio.SettingsBindFlags;

/** [component, title, icon], in page order; `move` has no choice of effects */
const ACTIONS = [
    ['open', 'Opening', 'window-new-symbolic'],
    ['close', 'Closing', 'window-close-symbolic'],
    ['minimize', 'Minimizing', 'window-minimize-symbolic'],
    ['restore', 'Restoring', 'window-restore-symbolic'],
    ['maximize', 'Maximizing', 'window-maximize-symbolic'],
    ['move', 'Moving', 'view-app-grid-symbolic'],
];

function actionRow(settings, [name, english, icon], _) {
    const title = _(english);
    const {key, effectKey, timeKey, label} = COMPONENTS[name] ?? {key: 'fx-move'};
    const row = new Adw.ActionRow({title});
    row.add_prefix(new Gtk.Image({icon_name: icon}));

    const open = new Gtk.Button({label: _('Preview'), valign: Gtk.Align.CENTER});
    open.connect('clicked', () => openEffectDialog(row.get_root(), settings, name, title, _));
    row.add_suffix(open);
    // looking works with everything off, so only the switch follows fx-enabled
    row.activatable_widget = open;

    const toggle = new Gtk.Switch({valign: Gtk.Align.CENTER});
    toggle.update_property([Gtk.AccessibleProperty.LABEL], [title]);
    settings.bind(key, toggle, 'active', DEFAULT);
    settings.bind('fx-enabled', toggle, 'sensitive', GET);
    row.add_suffix(toggle);

    const keys = name === 'move' ? [key, 'fx-move-strength'] : [key, effectKey, timeKey];
    follow(settings, keys, row, () => {
        if (!settings.get_boolean(key)) {
            row.subtitle = _('GNOME animation');
        } else if (name === 'move') {
            row.subtitle = `${_('Wobbly windows')} · ${settings.get_int('fx-move-strength')}/10`;
        } else {
            const pick = chosenEffect(settings, name);
            row.subtitle = pick ? `${_(pick.effect[label])} · ${pick.time} ms` : _('GNOME animation');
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
            _('Effects for opening, closing, minimizing, maximizing and moving windows')),
    ]);
    group(_('Effects'), _('Open an action to choose its effect and watch it. Switch it off to keep the GNOME animation.'),
        ACTIONS.map(action => actionRow(settings, action, _)));

    const dialogs = switchRow(settings, 'fx-dialogs', _('Dialogs'),
        _('Use the opening and closing effects for dialogs too'));
    settings.bind('fx-enabled', dialogs, 'sensitive', GET);
    group('', null, [dialogs]);
    return page;
}
