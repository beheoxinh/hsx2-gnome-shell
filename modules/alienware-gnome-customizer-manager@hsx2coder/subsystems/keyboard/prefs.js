/**
 * Keyboard Shortcut: the page (spec §5.6). A switch per option and, under
 * it, what the shell reported for that option (keyboard-status). The shell
 * does the work; this page only writes the switches and the area key. Runs in
 * the prefs process only.
 */
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {NO_ANSWER_MS, statusText} from './planner.js';
import {KEYS, KEY_OPTIONS, OPTIONS, isUsableShortcut, optsFrom, sameKeyAs} from './rules.js';

// row titles come from OPTIONS; an option with a key of its own (accelKey)
// gets a key button left of its switch
const LAYOUT = [
    {
        title: 'Input source switching',
        rows: [
            {id: 'caps', subtitle: 'Shift+Caps Lock turns Caps Lock on and off'},
            {id: 'ctrl-shift', subtitle: 'Tap Ctrl+Shift and let go, like Unikey. Ctrl+Shift+key shortcuts keep working'},
        ],
    },
    {
        title: 'Shortcuts',
        rows: [
            {id: 'screenshot', subtitle: 'Opens the screenshot tool with Selection chosen'},
            {id: 'clipboard', subtitle: 'Opens the clipboard history of the top bar'},
            {id: 'task-manager', subtitle: 'Opens Mission Center, or System Monitor without it'},
            {id: 'always-on-top', subtitle: 'Turns always on top on and off for the focused window'},
        ],
    },
    {
        title: 'Super key',
        rows: [{id: 'super', subtitle: 'Replaces the Super options in Overview & Workspaces and in Alt-Tab while on'}],
    },
];

const optionOf = id => OPTIONS.find(o => o.id === id);

const ICONS = {
    active: ['emblem-ok-symbolic', 'success'],
    problem: ['dialog-warning-symbolic', 'error'],
    off: ['media-playback-stop-symbolic', 'dim-label'],
    waiting: ['content-loading-symbolic', 'dim-label'],
    absent: ['dialog-warning-symbolic', 'warning'],
};

// keys that only modify: the dialog waits for the key they go with
const MODIFIER_NAMES = new Set([
    'Shift_L', 'Shift_R', 'Control_L', 'Control_R', 'Alt_L', 'Alt_R', 'Meta_L', 'Meta_R',
    'Super_L', 'Super_R', 'Hyper_L', 'Hyper_R', 'ISO_Level3_Shift', 'ISO_Level5_Shift',
    'Caps_Lock', 'Shift_Lock', 'Num_Lock', 'ISO_Next_Group', 'ISO_Prev_Group',
]);

/**
 * What a key press in the shortcut dialog means.
 *
 * @param {number} keyval
 * @param {number} keycode
 * @param {number} mask Gdk.ModifierType of the event
 * @returns {{action: 'ignore'|'cancel'|'clear'|'set'|'refuse', accel?: string}}
 */
export function shortcutFromKey(keyval, keycode, mask) {
    if (MODIFIER_NAMES.has(Gdk.keyval_name(keyval) ?? ''))
        return {action: 'ignore'};
    const mods = mask & Gtk.accelerator_get_default_mod_mask();
    if (!mods && keyval === Gdk.KEY_Escape)
        return {action: 'cancel'};
    if (!mods && keyval === Gdk.KEY_BackSpace)
        return {action: 'clear'};
    const accel = Gtk.accelerator_name_with_keycode(null, keyval, keycode, mods);
    return {action: isUsableShortcut(accel) ? 'set' : 'refuse', accel};
}

/**
 * The dialog's answer for a key option: a key another key option holds (on
 * or off) is refused, so two options never fight over one key.
 *
 * @param {string} id the key option the dialog is for
 * @param {{action: string, accel?: string}} r from shortcutFromKey
 * @param {Object<string, string|null>} keys the key of each key option
 * @returns {{action: string, accel?: string, reason?: string}} r, or a refusal with its reason
 */
export function keyChoice(id, r, keys) {
    if (r.action === 'refuse')
        return {...r, reason: 'Add Ctrl, Alt or Super to this key'};
    if (r.action !== 'set')
        return r;
    const taken = sameKeyAs(id, {...keys, [id]: r.accel}, KEY_OPTIONS.map(o => o.id));
    return taken ? {action: 'refuse', accel: r.accel, reason: `Already used by "${optionOf(taken).title}"`} : r;
}

function keyLabel(settings, accelKey) {
    const accel = settings.get_strv(accelKey)[0];
    if (!accel)
        return _('Disabled');
    const [ok, key, mods] = Gtk.accelerator_parse(accel);
    return ok && key ? Gtk.accelerator_get_label(key, mods) : accel;
}

function openKeyDialog(settings, parent, option) {
    const dialog = new Adw.AlertDialog({
        heading: _('Press the new shortcut'),
        body: _('Esc cancels, Backspace clears'),
    });
    dialog.add_response('cancel', _('Cancel'));
    // capture: the keys must not reach the dialog's own button first
    const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    keys.connect('key-pressed', (_c, keyval, keycode, mask) => {
        const r = keyChoice(option.id, shortcutFromKey(keyval, keycode, mask), optsFrom(k => settings.get_strv(k)).keys);
        if (r.action === 'ignore')
            return Gdk.EVENT_PROPAGATE;
        if (r.action === 'refuse') {
            dialog.body = r.reason;
            return Gdk.EVENT_STOP;
        }
        if (r.action === 'clear')
            settings.set_strv(option.accelKey, []);
        else if (r.action === 'set')
            settings.set_strv(option.accelKey, [r.accel]);
        dialog.close();
        return Gdk.EVENT_STOP;
    });
    dialog.add_controller(keys);
    dialog.present(parent);
    return dialog;
}

function optionRow(settings, def, ids) {
    const option = optionOf(def.id);
    // plain text ("Overview & Workspaces"): use_markup goes off before the texts are set
    const plain = row => {
        row.use_markup = false;
        row.title = _(option.title);
        row.subtitle = _(def.subtitle);
        return row;
    };
    const props = {name: `keyboard-${def.id}`};
    if (!option.accelKey) {
        const row = plain(new Adw.SwitchRow(props));
        settings.bind(option.key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }
    // the key button sits left of the switch (an Adw.SwitchRow puts its
    // switch before any suffix added later)
    const row = plain(new Adw.ActionRow(props));
    const button = new Gtk.Button({
        label: keyLabel(settings, option.accelKey), valign: Gtk.Align.CENTER, name: `keyboard-key-${def.id}`,
    });
    button.connect('clicked', () => openKeyDialog(settings, row, option));
    ids.push(settings.connect(`changed::${option.accelKey}`, () => (button.label = keyLabel(settings, option.accelKey))));
    const sw = new Gtk.Switch({valign: Gtk.Align.CENTER});
    settings.bind(option.key, sw, 'active', Gio.SettingsBindFlags.DEFAULT);
    row.add_suffix(button);
    row.add_suffix(sw);
    row.activatable_widget = sw;
    return row;
}

function statusRow(id) {
    // reasons carry accelerators such as <Super>p: plain text, not markup
    const row = new Adw.ActionRow({name: `keyboard-status-${id}`, use_markup: false});
    const icon = new Gtk.Image({valign: Gtk.Align.CENTER});
    row.add_prefix(icon);
    return {row, icon};
}

function parseStatus(text) {
    try {
        const v = JSON.parse(text || '{}');
        return v && typeof v === 'object' ? v : {};
    } catch {
        return {};
    }
}

/**
 * @param {Gio.Settings} settings the GCM settings
 * @returns {Adw.PreferencesPage}
 */
export function buildKeyboardPage(settings) {
    const page = new Adw.PreferencesPage({
        title: _('Keyboard Shortcut'),
        icon_name: 'input-keyboard-symbolic',
        description: _('Each option clears the GNOME settings that would stop it from working, and puts them back when you turn it off.'),
    });
    const ids = [];
    const status = new Map();
    for (const group of LAYOUT) {
        const pg = new Adw.PreferencesGroup({title: _(group.title)});
        for (const def of group.rows) {
            pg.add(optionRow(settings, def, ids));
            const s = statusRow(def.id);
            pg.add(s.row);
            status.set(def.id, s);
        }
        page.add(pg);
    }

    // since when (ms, monotonic) a switch and the shell's answer disagree
    const since = new Map();
    let timer = 0;
    const render = () => {
        if (timer) {
            GLib.source_remove(timer);
            timer = 0;
        }
        const reported = parseStatus(settings.get_string(KEYS.status));
        const now = GLib.get_monotonic_time() / 1000;
        let wait = null;
        for (const {id, key} of OPTIONS) {
            const on = settings.get_boolean(key);
            const entry = reported[id];
            if (!!entry?.on === on) {
                since.delete(id);
            } else if (!since.has(id)) {
                since.set(id, now);
            }
            const waited = since.has(id) ? now - since.get(id) : 0;
            const {kind, text} = statusText(entry, on, waited);
            const {row, icon} = status.get(id);
            row.title = text;
            row.subtitle = Array.isArray(entry?.changed) ? entry.changed.join(', ') : '';
            const [iconName, cls] = ICONS[kind];
            icon.icon_name = iconName;
            icon.css_classes = [cls];
            if (kind === 'waiting')
                wait = Math.min(wait ?? NO_ANSWER_MS, NO_ANSWER_MS - waited);
        }
        if (wait !== null) {
            timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, Math.ceil(wait)), () => {
                timer = 0;
                render();
                return GLib.SOURCE_REMOVE;
            });
        }
    };
    for (const key of [KEYS.status, ...OPTIONS.map(o => o.key)])
        ids.push(settings.connect(`changed::${key}`, render));
    page.connect('destroy', () => {
        if (timer)
            GLib.source_remove(timer);
        timer = 0;
        for (const id of ids.splice(0))
            settings.disconnect(id);
    });
    render();
    return page;
}
