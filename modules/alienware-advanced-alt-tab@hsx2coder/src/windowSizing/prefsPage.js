/**
 * The "Window Sizing" preferences page: how windows are resized. The first
 * group is this module's resize from the center; the second one shows the
 * settings of GNOME itself that decide how windows are resized, so that all
 * of it is in one place.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {choiceDropDown, follow, numberRow, switchRow} from '../windowFx/prefsRows.js';
import {KEY_NAMES, MODES, SPEED} from './resizeGeometry.js';

/** fits the longest choice, so that the column stays put */
const CHOICE_WIDTH = 210;

/** the names of keys are the same in every language */
const KEY_LABELS = {ctrl: 'Ctrl', alt: 'Alt', super: 'Super'};

function dropDownRow(title, subtitle, dropDown) {
    const row = new Adw.ActionRow({title, subtitle});
    dropDown.width_request = CHOICE_WIDTH;
    dropDown.update_property([Gtk.AccessibleProperty.LABEL], [title]);
    row.add_suffix(dropDown);
    row.activatable_widget = dropDown;
    return row;
}

/**
 * @param {Gio.Settings} settings - org.gnome.shell.extensions.window-sizing
 * @param {Function} _ - gettext
 * @returns {Adw.PreferencesPage}
 */
export function buildWindowSizingPage(settings, _) {
    const page = new Adw.PreferencesPage({
        title: _('Window Sizing'),
        icon_name: 'window-maximize-symbolic',
    });
    const group = (title, description, rows) => {
        const g = new Adw.PreferencesGroup({title, description});
        rows.forEach(r => g.add(r));
        page.add(g);
    };

    const modeLabels = {off: _('Off'), always: _('Always'), key: _('While holding a key')};
    const mode = dropDownRow(_('Resize from the Center'),
        _('Dragging one edge of a window moves the opposite edge too, so the window keeps its middle. Maximized, tiled and fullscreen windows are not changed.'),
        choiceDropDown(settings, 'resize-center', MODES.map(id => ({id, label: modeLabels[id]}))));
    const key = dropDownRow(_('Key'), _('Hold it while dragging an edge or a corner. The key for dragging windows (below) works only if pressed after the drag has begun'),
        choiceDropDown(settings, 'resize-center-key', KEY_NAMES.map(id => ({id, label: KEY_LABELS[id]}))));
    follow(settings, ['resize-center'], key, () => {
        key.sensitive = settings.get_string('resize-center') === 'key';
    });
    group(_('Window Edges'), null, [mode, key]);

    group(_('Sensitivity'), _('How far a window grows for the distance the pointer moves while you drag one of its edges. Keyboard resizing is not changed.'), [
        numberRow(settings, 'resize-speed', _('Resize Speed'),
            _('Percent of the pointer movement. 100 is what GNOME does; 200 resizes twice as fast, 50 half as fast.'),
            [SPEED.min, SPEED.max, SPEED.step]),
    ]);

    const mutter = new Gio.Settings({schema_id: 'org.gnome.mutter'});
    const wm = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
    const modifier = dropDownRow(_('Key for Dragging Windows'),
        _('Hold it and drag a window with the left button to move it, or with the button below to resize it from anywhere inside it'),
        choiceDropDown(wm, 'mouse-button-modifier', [
            {id: '<Super>', label: 'Super'},
            {id: '<Alt>', label: 'Alt'},
            {id: '<Control>', label: 'Ctrl'},
            {id: '', label: _('None')},
        ]));
    group(_('GNOME'), _('These are settings of GNOME itself, shared with other apps that change them.'), [
        switchRow(mutter, 'attach-modal-dialogs', _('Attach Dialogs to their Window'),
            _('A dialog that belongs to a window stays centered on it and moves with it, and is resized from its center. This is how the settings windows of this extension behave. Off makes them resize like other windows.')),
        modifier,
        switchRow(wm, 'resize-with-right-button', _('Resize with the Right Button'),
            _('With the key above held, the right button resizes and the middle button opens the window menu. Off swaps the two.')),
    ]);
    return page;
}
