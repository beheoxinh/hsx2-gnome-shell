/**
 * The window that opens from a row of the Windows FX page: the effect of one
 * action playing at the top, what can be chosen about it below. A choice is
 * stored at once and the preview follows.
 *
 * The shell draws the preview (preview.js); this side leaves room for it and
 * says why when it stays empty.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Gtk from 'gi://Gtk';

import {COMPONENTS, EFFECTS, SAME, chosenClose, chosenEffect} from './catalog.js';
import {OPTIONS_KEY, optionsOf} from './options.js';
import {PREVIEW_BUS_NAME, PREVIEW_IFACE, PREVIEW_PATH} from './previewApi.js';
import {choiceDropDown, choiceGrid, colorRows, follow, numberRow, optionRow, switchRow} from './prefsRows.js';

const PREVIEW_WIDTH = 592;
const PREVIEW_HEIGHT = 333;
const MARGIN = 24;
const WIDTH = 760;
const COLUMNS = 4;
/** window heights: room for the options of most effects; the longest lists scroll */
const HEIGHT = 1040;
const SHORT = {maximize: 1050, move: 900, focus: 730};
/** what the group for the way out says, per component that has one */
const CLOSE_NOTES = {
    appsScreen: 'The icons leave first, then the screen. “Same as opening” plays the effect above the other way round, in 600 ms at most unless a duration is set',
    apps: 'Where the screen has a closing effect, the icons leave before it, in 300 ms at most unless a duration is set. Without one they are never longer than GNOME takes to close',
};
/**
 * The shell knows a new window a moment after GTK shows it, and after the
 * screen is unlocked it loads its extensions a moment after the windows.
 */
const RETRY_MS = 100;
const RETRIES = 20;

/**
 * Room for the preview, filled by the shell while the window is shown.
 *
 * @param {Gtk.Window} window - its title must be unique among our windows
 * @param {string} component - key of COMPONENTS, or 'focus'
 * @param {Function} _ - gettext
 */
function previewArea(window, component, _) {
    const message = new Gtk.Label({
        wrap: true, justify: Gtk.Justification.CENTER, css_classes: ['dim-label'],
        halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER, margin_start: 48, margin_end: 48,
    });
    const area = new Adw.Bin({
        child: message,
        width_request: PREVIEW_WIDTH, height_request: PREVIEW_HEIGHT,
        halign: Gtk.Align.CENTER, margin_top: 6, margin_bottom: 12, css_classes: ['card'],
    });
    const cancellable = new Gio.Cancellable();
    let timeoutId = 0;

    /** x, y, width, height on the surface, which includes the shadow */
    const place = () => {
        const [, origin] = area.compute_point(window, new Graphene.Point());
        const [dx, dy] = window.get_surface_transform();
        return [origin.x + dx, origin.y + dy, area.get_width(), area.get_height()];
    };
    const ask = left => {
        Gio.DBus.session.call(
            PREVIEW_BUS_NAME, PREVIEW_PATH, PREVIEW_IFACE, 'Preview',
            new GLib.Variant('(s(dddd)s)', [window.title, place(), component]), new GLib.VariantType('(b)'),
            Gio.DBusCallFlags.NONE, -1, cancellable, (bus, result) => {
                let shown = false;
                let reachable = true;
                try {
                    [shown] = bus.call_finish(result).deepUnpack();
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    reachable = false;
                }
                if (shown)
                    message.label = '';
                else if (reachable && !Gtk.Settings.get_default().gtk_enable_animations)
                    message.label = _('No preview: animations are turned off in the system settings.');
                else if (left > 0)
                    later(left - 1);
                else if (reachable)
                    message.label = _('No preview: the shell did not find this window, or does not have this effect yet. After an update, log out and log in again.');
                else
                    message.label = _('No preview: the running shell does not have it yet. Log out and log in again, then open this window once more.');
            });
    };
    const later = left => {
        if (timeoutId)
            GLib.source_remove(timeoutId);
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETRY_MS, () => {
            timeoutId = 0;
            ask(left);
            return GLib.SOURCE_REMOVE;
        });
    };
    window.connect('map', () => later(RETRIES));
    // after the screen was locked, which ends every preview
    window.connect('notify::is-active', () => window.is_active && later(RETRIES));
    window.connect('close-request', () => {
        cancellable.cancel();
        if (timeoutId)
            GLib.source_remove(timeoutId);
        timeoutId = 0;
        return false;
    });
    return area;
}

/** the effects, then the duration or strength and the options the chosen effect has */
function effectWidgets(settings, name, _) {
    const {effectKey, timeKey} = COMPONENTS[name];

    const choices = effectChoices(settings, name, _);

    const amount = timeKey
        ? numberRow(settings, timeKey, _('Duration'), '', [0, 3000, 50])
        : numberRow(settings, 'fx-move-strength', _('Strength'), _('1 is barely there, 10 is wild'), [1, 10, 1]);
    const grain = numberRow(settings, 'fx-particle-size', _('Particle Size'),
        _('In pixels, shared by all effects with particles'), [2, 64, 2]);
    const shape = pairRow(settings, 'fx-particle-shape', _('Particle Shape'), _('Shared, like the size'),
        [{id: 'circle', label: _('Round')}, {id: 'square', label: _('Square')}]);
    const direction = pairRow(settings, 'fx-dust-direction', _('Dust Direction'), _('Shared by all actions that use dust'),
        [{id: 'left', label: _('Left')}, {id: 'right', label: _('Right')}]);

    const details = new Adw.PreferencesGroup();
    amount.subtitle = '';
    details.add(amount);
    [grain, shape, direction].forEach(row => details.add(row));
    const light = new Adw.PreferencesGroup({
        title: _('Light'), description: _('Shared by all effects made of light and the glow of the focused window'),
    });
    colorRows(settings, 'fx-focus-color', _).forEach(row => light.add(row));
    const options = {grain, shape, direction, color: light};
    const {closeEffectKey} = COMPONENTS[name];
    follow(settings, closeEffectKey ? [effectKey, closeEffectKey] : [effectKey], details, () => {
        const effect = chosenEffect(settings, name)?.effect;
        const closing = closeEffectKey ? chosenClose(settings, name)?.effect : null;
        for (const [option, widget] of Object.entries(options))
            widget.visible = [effect, closing].some(e => e?.uses?.includes(option));
        if (timeKey)
            amount.subtitle = _('In milliseconds, 0 is automatic (%d)').replace('%d', effect?.time ?? 0);
    });
    const closing = closeEffectKey ? closeWidgets(settings, name, _) : [];
    return [...choices, details, ownOptions(settings, name, _), ...closing, light];
}

/** the way out: whether it has an effect, which one, how long it takes and what belongs to it */
function closeWidgets(settings, name, _) {
    const {effects, closeKey, closeEffectKey, closeTimeKey, effectKey} = COMPONENTS[name];
    const group = new Adw.PreferencesGroup({title: _('When It Closes'), description: _(CLOSE_NOTES[name])});
    group.add(switchRow(settings, closeKey, _('Effect When It Closes'), _('Off leaves closing to GNOME')));

    const row = new Adw.ActionRow({title: _('Closing Effect')});
    const choice = choiceDropDown(settings, closeEffectKey, [{id: SAME, label: _('Same as opening')},
        ...effects.map(id => ({id, label: _(EFFECTS[id].leave ?? EFFECTS[id].enter)}))]);
    choice.update_property([Gtk.AccessibleProperty.LABEL], [_('Closing Effect')]);
    row.add_suffix(choice);
    group.add(row);

    const time = numberRow(settings, closeTimeKey, _('Closing Duration'), '', [0, 1500, 50]);
    group.add(time);
    follow(settings, [closeKey, closeEffectKey, closeTimeKey, effectKey], group, () => {
        row.sensitive = time.sensitive = settings.get_boolean(closeKey);
        time.subtitle = _('In milliseconds, 0 is automatic (%d)').replace('%d', chosenClose(settings, name)?.effect.time ?? 0);
    });

    // of the same effect only what the way in does not show
    const own = ownOptions(settings, name, _, {
        pick: () => settings.get_boolean(closeKey) ? chosenClose(settings, name) : null,
        keys: [effectKey, closeEffectKey, closeKey],
        rows: pick => optionsOf(pick.id, 'leave').filter(([, {only}]) =>
            only === 'leave' || pick.id !== settings.get_string(effectKey)),
        title: pick => _(pick.effect.leave ?? pick.effect.enter),
        note: _('For closing only'),
    });
    return [group, own];
}

/**
 * The effects to choose from. Under their own titles where there are two kinds:
 * those made for a component (its `own`) and those shared with windows, or
 * those that move the icons of a grid one by one and those that move it whole.
 */
function effectChoices(settings, name, _) {
    const {effectKey, label, effects, own} = COMPONENTS[name];
    const grid = ids => choiceGrid(settings, effectKey,
        ids.map(id => ({id, label: _(EFFECTS[id][label])})), COLUMNS);
    const byIcon = effects.filter(id => EFFECTS[id].icons);
    const titles = own ? ['Made for This Screen', 'As for Windows']
        : ['One Icon After Another', 'The Whole List at Once'];
    const first = own ?? byIcon;
    if (!first.length)
        return [grid(effects)];
    return [first, effects.filter(id => !first.includes(id))].map((ids, i) => {
        const title = _(titles[i]);
        const group = new Adw.PreferencesGroup({title});
        group.add(grid(ids));
        return group;
    });
}

/** what belongs to the chosen effect alone */
function ownOptions(settings, name, _, of = null) {
    const {effectKey, label} = COMPONENTS[name];
    const what = of ?? {
        pick: () => chosenEffect(settings, name),
        keys: [effectKey],
        rows: pick => optionsOf(pick.id, label),
        title: pick => _(pick.effect[label]),
        note: _('For this action only'),
    };
    const group = new Adw.PreferencesGroup({description: what.note});
    let rows = [];
    follow(settings, what.keys, group, () => {
        rows.forEach(({row}) => group.remove(row));
        const pick = what.pick();
        rows = pick ? what.rows(pick).map(([option, about]) =>
            optionRow(settings, [name, pick.id, option], about, _)) : [];
        rows.forEach(({row}) => group.add(row));
        group.title = pick ? what.title(pick) : '';
        group.visible = rows.length > 0;
    });
    // what is automatic may follow the strength
    follow(settings, [OPTIONS_KEY, 'fx-move-strength'], group, () => rows.forEach(({update}) => update()));
    return group;
}

/** a row with its few choices side by side */
function pairRow(settings, key, title, subtitle, choices) {
    const row = new Adw.ActionRow({title, subtitle});
    const buttons = choiceGrid(settings, key, choices, choices.length);
    buttons.valign = Gtk.Align.CENTER;
    row.add_suffix(buttons);
    return row;
}

function focusWidgets(settings, _) {
    const color = new Adw.PreferencesGroup();
    colorRows(settings, 'fx-focus-color', _).forEach(row => color.add(row));
    const shape = new Adw.PreferencesGroup();
    shape.add(numberRow(settings, 'fx-focus-size', _('Light'), _('How far it reaches, in pixels'), [0, 60, 2]));
    shape.add(numberRow(settings, 'fx-focus-strength', _('Brightness'), _('Of the light, in percent'), [10, 100, 5]));
    shape.add(numberRow(settings, 'fx-focus-line', _('Line'), _('Width along the window edge, in pixels, 0 is none'), [0, 6, 1]));
    return [color, shape];
}

/** what can be set, for the components that have no choice of effects */
const WIDGETS = {focus: focusWidgets};

/**
 * @param {Gtk.Window|null} parent - the settings window
 * @param {Gio.Settings} settings - org.gnome.shell.extensions.windows-fx
 * @param {string} name - key of COMPONENTS, or 'focus'
 * @param {string} title - what the page calls it
 * @param {Function} _ - gettext
 * @returns {Adw.Window} already shown
 */
export function openEffectDialog(parent, settings, name, title, _) {
    const monitor = parent?.get_display().get_monitor_at_surface(parent.get_surface());
    const room = monitor ? monitor.get_geometry().height - 80 : HEIGHT;
    const window = new Adw.Window({
        title: `${title} – ${_('Windows FX')}`,
        transient_for: parent, modal: parent !== null, destroy_with_parent: true,
        resizable: false, default_width: WIDTH,
        default_height: Math.min(SHORT[name] ?? HEIGHT, room),
    });
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL, spacing: MARGIN, margin_top: 12,
        margin_bottom: MARGIN, margin_start: MARGIN, margin_end: MARGIN,
    });
    const widgets = WIDGETS[name]?.(settings, _) ?? effectWidgets(settings, name, _);
    widgets.forEach(w => box.append(w));

    const view = new Adw.ToolbarView({
        content: new Gtk.ScrolledWindow({child: box, hscrollbar_policy: Gtk.PolicyType.NEVER}),
    });
    view.add_top_bar(new Adw.HeaderBar({title_widget: new Adw.WindowTitle({title})}));
    // a top bar, so that it stays in place while the choices scroll
    view.add_top_bar(previewArea(window, name, _));
    window.content = view;
    window.add_controller(closeOnEscape(window));
    window.present();
    return window;
}

function closeOnEscape(window) {
    const controller = new Gtk.ShortcutController();
    controller.add_shortcut(new Gtk.Shortcut({
        trigger: Gtk.ShortcutTrigger.parse_string('Escape'),
        action: Gtk.CallbackAction.new(() => {
            window.close();
            return true;
        }),
    }));
    return controller;
}
