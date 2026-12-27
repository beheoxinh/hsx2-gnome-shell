// The tray fan: past a configured number of tray icons, the extra ones leave
// the bar and a "+N" button opens them in an arc. A row behaves like the icon
// it stands for (the same clicks, scroll and app menu), so no menu is built
// twice: the icon's own menu is shown next to its row.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {PanelHost} from '../panel/host.js';
import * as AppIndicator from './appIndicator.js';
import {isHiddenIndicator} from './customIconMatch.js';
import {computeTrayFanLayout, planTrayFan, trayFanLabel} from './trayFanLogic.js';

export const TRAY_FAN_ROLE = 'appindicator-tray-fan';

const OPEN_MS = 180;
const STAGGER_MS = 18;
const CLOSE_MS = 110;

const SETTINGS_KEYS = [
    'tray-fan-enabled',
    'tray-fan-threshold',
    'tray-fan-keep',
    'tray-fan-pinned',
    'tray-fan-icon-size',
    'tray-pos',
    'hidden-icons',
];

let activeFan = null;

/** Put a menu shown from the fan back where the icon in the bar expects it. */
function restoreRowMenu(menu) {
    const origin = menu._trayFanOrigin;
    if (!origin || menu.isOpen)
        return;
    delete menu._trayFanOrigin;
    menu.sourceActor = origin.source;
    if (origin.arrowSide !== undefined)
        menu._boxPointer?.updateArrowSide(origin.arrowSide);
}

/** The controller of the running tray, or null while the tray is off. */
export function getTrayFan() {
    return activeFan;
}

/** The "+N" button that stands for the icons moved out of the bar. */
const TrayFanButton = GObject.registerClass(
class AppIndicatorTrayFanButton extends PanelMenu.Button {
    _init(onToggle) {
        super._init(0.5, 'Hidden tray icons', true);
        this._onToggle = onToggle;
        this.add_style_class_name('appindicator-fan-button');

        const box = new St.BoxLayout({
            style_class: 'appindicator-fan-pill',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        // a tight panel would otherwise squeeze the count into "…"
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._dot = new St.Widget({
            style_class: 'appindicator-fan-attention',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        box.add_child(this._label);
        box.add_child(this._dot);
        this.add_child(box);

        // the menu-less button's own gesture stays off: it expects a menu
        const click = new Clutter.ClickGesture();
        click.set_recognize_on_press(true);
        click.connect('recognize', () => this._onToggle());
        this.add_action(click);
    }

    setState(count, attention) {
        this._label.text = `+${count}`;
        this._dot.visible = attention;
        this.accessible_name = `${count} more tray icons`;
    }

    vfunc_key_press_event(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_space) {
            this._onToggle(true);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});

/** The open fan: a transparent cover of the screen holding the rows. */
class TrayFanView {
    constructor({button, iconSize, onClosed}) {
        this._button = button;
        this._iconSize = iconSize;
        this._onClosed = onClosed;
        this._rows = [];
        this._icons = [];
        this._rowMenu = null;
        this._pendingIcons = null;
        this._pressedIcon = null;
        this._switchId = 0;
        this._grab = null;
        this._signals = [];
        this._labelSide = 'left';
        this._dirY = 1;

        this.actor = new St.Widget({
            name: 'appindicatorTrayFan',
            reactive: true,
            can_focus: true,
        });
        this.actor.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        this.actor.connect('button-press-event', () => this._onOutsidePress());
        this.actor.connect('touch-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.TOUCH_BEGIN)
                this._onOutsidePress();
            return Clutter.EVENT_STOP;
        });
        this.actor.connect('key-press-event', (_actor, event) => this._onKeyPress(event));
        this.actor.connect('destroy', () => {
            this.actor = null;
            this.close();
        });
    }

    open(icons, keyboard) {
        Main.uiGroup.add_child(this.actor);
        this._grab = Main.pushModal(this.actor, {actionMode: Shell.ActionMode.POPUP});

        const watch = (source, signal) =>
            this._signals.push([source, source.connect(signal, () => this.close())]);
        watch(Main.layoutManager, 'monitors-changed');
        watch(Main.layoutManager, 'system-modal-opened');
        watch(Main.overview, 'showing');
        watch(Main.sessionMode, 'updated');

        this._build(icons, true);
        this._button.add_style_pseudo_class('active');
        if (keyboard)
            this._rows[0]?.grab_key_focus();
        else
            this.actor.grab_key_focus();
    }

    /** The icons behind the button changed while the fan is open. */
    update(icons) {
        if (icons.length === this._icons.length &&
            icons.every((icon, i) => icon === this._icons[i]))
            return;
        // moving rows under an open app menu would pull the menu along
        if (this._rowMenu) {
            this._pendingIcons = icons;
            return;
        }
        const focused = this._rows.find(row => row.has_key_focus())?._icon;
        this._clearRows();
        this._build(icons, false);
        if (focused)
            (this._rows.find(row => row._icon === focused) ?? this.actor).grab_key_focus();
    }

    close(animate = true) {
        if (this._closed)
            return;
        this._closed = true;

        this._cancelPendingPress();
        if (this._switchId) {
            GLib.source_remove(this._switchId);
            this._switchId = 0;
        }
        this._closeRowMenu();
        for (const [source, id] of this._signals)
            source.disconnect(id);
        this._signals = [];
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._button?.remove_style_pseudo_class('active');

        const actor = this.actor;
        this.actor = null;
        if (actor) {
            actor.reactive = false;
            for (const row of this._rows)
                row.reactive = false;
            if (animate) {
                actor.ease({
                    opacity: 0,
                    duration: CLOSE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onStopped: () => actor.destroy(),
                });
            } else {
                actor.destroy();
            }
        }
        this._rows = [];
        this._icons = [];
        this._onClosed?.();
    }

    // ── rows ────────────────────────────────────────────────────────────

    _build(icons, animate) {
        const [x, y] = this._button.get_transformed_position();
        const [width, height] = this._button.get_transformed_size();
        const anchor = {x, y, width, height};
        const monitor = Main.layoutManager.findMonitorForActor(this._button) ??
            Main.layoutManager.primaryMonitor;
        // decided before the rows: their label and icon swap sides
        this._labelSide = computeTrayFanLayout(
            {count: 0, anchor, monitor}).labelSide;

        this._icons = [...icons];
        this._rows = this._icons.map(icon => this._buildRow(icon));
        let rowWidth = 0;
        let rowHeight = 0;
        let iconBoxSize = 0;
        const sizes = this._rows.map(row => {
            this.actor.add_child(row);
            row.ensure_style();
            const [, , w, h] = row.get_preferred_size();
            const [, , contentWidth] = row._content.get_preferred_size();
            const [, , boxWidth] = row._iconBox.get_preferred_size();
            rowWidth = Math.max(rowWidth, w);
            rowHeight = Math.max(rowHeight, h);
            iconBoxSize = Math.max(iconBoxSize, boxWidth);
            return {w, h, contentWidth, boxWidth};
        });

        const layout = computeTrayFanLayout(
            {count: this._rows.length, anchor, monitor, rowHeight, iconBoxSize, rowWidth});
        this._dirY = layout.dirY;

        layout.rows.forEach((slot, i) => {
            const row = this._rows[i];
            const {w, h, contentWidth, boxWidth} = sizes[i];
            const side = Math.max(0, (w - contentWidth) / 2);
            const iconCentre = this._labelSide === 'left'
                ? w - side - boxWidth / 2
                : side + boxWidth / 2;
            const left = Math.round(Math.max(monitor.x, Math.min(
                monitor.x + monitor.width - w, slot.x - iconCentre)));
            const top = Math.round(Math.max(monitor.y, Math.min(
                monitor.y + monitor.height - h, slot.y - h / 2)));

            row.set_pivot_point(iconCentre / Math.max(1, w), 0.5);
            row.set_position(left, top);
            if (!animate) {
                row.rotation_angle_z = slot.angle;
                return;
            }
            row.translation_x = Math.round(anchor.x + anchor.width / 2 - iconCentre) - left;
            row.translation_y = Math.round(anchor.y + anchor.height / 2 - h / 2) - top;
            row.opacity = 0;
            row.set_scale(0.6, 0.6);
            row.ease({
                translation_x: 0,
                translation_y: 0,
                scale_x: 1,
                scale_y: 1,
                opacity: 255,
                rotation_angle_z: slot.angle,
                delay: i * STAGGER_MS,
                duration: OPEN_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
    }

    _buildRow(icon) {
        const {indicator} = icon;
        const row = new St.BoxLayout({
            style_class: 'appindicator-fan-row',
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        const iconActor = new AppIndicator.IconActor(indicator, this._iconSize, {fixedSize: true});
        iconActor.reactive = false;
        iconActor.seedFrom(icon.icon);
        const iconBox = new St.Bin({
            style_class: 'appindicator-fan-icon-box',
            child: iconActor,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            style_class: 'appindicator-fan-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const content = new St.BoxLayout({style_class: 'appindicator-fan-row-box', x_expand: true});
        content.add_child(this._labelSide === 'left' ? label : iconBox);
        content.add_child(this._labelSide === 'left' ? iconBox : label);
        row.add_child(content);
        row._icon = icon;
        row._content = content;
        row._iconBox = iconBox;

        let appName = '';
        const refresh = () => {
            const text = trayFanLabel({
                title: indicator.title,
                id: indicator.id,
                appName,
                label: indicator.label,
            });
            label.text = text;
            row.accessible_name = text;
            if (indicator.status === AppIndicator.SNIStatus.NEEDS_ATTENTION)
                row.add_style_class_name('appindicator-fan-urgent');
            else
                row.remove_style_class_name('appindicator-fan-urgent');
        };
        refresh();
        const ids = ['label', 'status', 'accessible-name'].map(signal =>
            indicator.connect(signal, refresh));
        let alive = true;
        row.connect('destroy', () => {
            alive = false;
            for (const id of ids) {
                try {
                    indicator.disconnect(id);
                } catch {}
            }
        });
        indicator.lookupApp().then(app => {
            if (!alive || !app)
                return;
            appName = app.get_name();
            refresh();
        }).catch(e => logError(e));

        row.connect('button-press-event', (_actor, event) => this._onRowPress(row, event));
        row.connect('button-release-event', () => Clutter.EVENT_STOP);
        row.connect('touch-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.TOUCH_BEGIN)
                this._activateRow(row, event.get_time());
            return Clutter.EVENT_STOP;
        });
        row.connect('scroll-event', (_actor, event) => icon.vfunc_scroll_event(event));
        return row;
    }

    _clearRows() {
        this._cancelPendingPress();
        for (const row of this._rows)
            row.destroy();
        this._rows = [];
        this._icons = [];
    }

    // ── input ───────────────────────────────────────────────────────────

    _onOutsidePress() {
        this.close();
        return Clutter.EVENT_STOP;
    }

    _cancelPendingPress() {
        // the icon may be gone by now; its timer died with it
        if (this._pressedIcon && this._icons.includes(this._pressedIcon))
            this._pressedIcon.cancelPendingPress?.();
        this._pressedIcon = null;
    }

    _onRowPress(row, event) {
        const icon = row._icon;
        if (this._pressedIcon !== icon)
            this._cancelPendingPress();
        this._pressedIcon = icon;

        // without a menu a single click has nothing to wait for
        if (event.get_button() === Clutter.BUTTON_PRIMARY && !icon.menu.numMenuItems &&
            icon.indicator.supportsActivation !== false) {
            const time = event.get_time();
            icon.indicator.open(...event.get_coords(), time);
            this.close();
            return Clutter.EVENT_STOP;
        }

        icon.handlePress(event, () => this._toggleRowMenu(row), () => this.close());
        return Clutter.EVENT_STOP;
    }

    /** Enter or a tap: the app's menu, or the app itself when it has none. */
    _activateRow(row, time) {
        const icon = row._icon;
        if (icon.menu.numMenuItems) {
            this._toggleRowMenu(row);
        } else if (icon.indicator.supportsActivation !== false) {
            const [x, y] = row.get_transformed_position();
            icon.indicator.open(x, y, time);
            this.close();
        }
    }

    _onKeyPress(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }

        const focused = this._rows.findIndex(row => row.has_key_focus());
        const forward = this._dirY > 0 ? Clutter.KEY_Down : Clutter.KEY_Up;
        const back = this._dirY > 0 ? Clutter.KEY_Up : Clutter.KEY_Down;
        let next = null;
        if (symbol === forward || symbol === Clutter.KEY_Tab)
            next = focused + 1;
        else if (symbol === back || symbol === Clutter.KEY_ISO_Left_Tab)
            next = focused < 0 ? this._rows.length - 1 : focused - 1;
        if (next !== null) {
            this._rows[(next + this._rows.length) % this._rows.length]?.grab_key_focus();
            return Clutter.EVENT_STOP;
        }

        const row = this._rows[focused];
        if (!row)
            return Clutter.EVENT_PROPAGATE;
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_space) {
            this._activateRow(row, event.get_time());
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Menu || symbol === Clutter.KEY_Left ||
            symbol === Clutter.KEY_Right) {
            if (row._icon.menu.numMenuItems)
                this._toggleRowMenu(row);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // ── the app's own menu, shown beside its row ────────────────────────

    _toggleRowMenu(row) {
        if (this._closed || !this._rows.includes(row))
            return;
        const icon = row._icon;
        const {menu} = icon;
        if (this._rowMenu?.menu === menu) {
            menu.close(BoxPointer.PopupAnimation.FULL);
            return;
        }
        this._closeRowMenu();
        if (!menu.numMenuItems)
            return;

        // kept on the menu: it may be reopened before the last close restored it
        menu._trayFanOrigin ??= {
            source: menu.sourceActor,
            arrowSide: menu._boxPointer?._userArrowSide,
        };
        menu.sourceActor = row;
        menu._boxPointer?.updateArrowSide(
            this._labelSide === 'left' ? St.Side.RIGHT : St.Side.LEFT);
        row.add_style_class_name('appindicator-fan-row-active');

        const entry = {menu, row};
        entry.openId = menu.connect('open-state-changed', (_menu, open) => {
            if (!open)
                this._onRowMenuClosed(entry);
        });
        this._rowMenu = entry;
        Main.uiGroup.set_child_above_sibling(menu.actor, this.actor);
        menu.open(BoxPointer.PopupAnimation.FULL);
        if (!menu.isOpen)
            this._releaseRowMenu();
    }

    // Forgets the open row menu; it goes back to its icon once the close
    // animation is over, so it does not jump while fading.
    _releaseRowMenu() {
        const entry = this._rowMenu;
        if (!entry)
            return;
        this._rowMenu = null;
        const {menu, row, openId} = entry;
        try {
            menu.disconnect(openId);
        } catch {}
        if (this._rows.includes(row))
            row.remove_style_class_name('appindicator-fan-row-active');

        if (menu._boxPointer?.visible) {
            const id = menu.connect('menu-closed', () => {
                menu.disconnect(id);
                restoreRowMenu(menu);
            });
        } else {
            restoreRowMenu(menu);
        }
    }

    _closeRowMenu() {
        const entry = this._rowMenu;
        if (!entry)
            return;
        this._releaseRowMenu();
        // no animation: the row it points at is going away
        entry.menu.close(BoxPointer.PopupAnimation.NONE);
        restoreRowMenu(entry.menu);
    }

    // The menu closed by itself: stay for Escape or a press on a row, leave
    // once something was picked or the user clicked elsewhere.
    _onRowMenuClosed(entry) {
        if (this._rowMenu !== entry)
            return;
        const event = Clutter.get_current_event();
        this._releaseRowMenu();

        let stay = false;
        let next = null;
        let secondary = false;
        const type = event?.type();
        if (type === Clutter.EventType.KEY_PRESS) {
            stay = event.get_key_symbol() === Clutter.KEY_Escape;
        } else if (type === Clutter.EventType.BUTTON_PRESS ||
                   type === Clutter.EventType.TOUCH_BEGIN) {
            const target = global.stage.get_event_actor(event);
            const pressed = this._rows.find(row => row === target || row.contains(target));
            stay = !!pressed;
            // the menu manager swallows this press: act on that row for it
            if (pressed && pressed !== entry.row)
                next = pressed;
            secondary = type === Clutter.EventType.BUTTON_PRESS &&
                event.get_button() === Clutter.BUTTON_SECONDARY;
        }
        if (!stay) {
            this.close();
            return;
        }

        entry.row.grab_key_focus();
        if (next) {
            const time = event.get_time();
            // after this press is over: the menu manager is still handling it
            this._switchId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._switchId = 0;
                if (secondary)
                    this._toggleRowMenu(next);
                else if (this._rows.includes(next))
                    this._activateRow(next, time);
                return GLib.SOURCE_REMOVE;
            });
        } else if (this._pendingIcons) {
            const icons = this._pendingIcons;
            this._pendingIcons = null;
            this.update(icons);
        }
    }
}

/**
 * Keeps the tray to the configured number of icons: hides the extra ones,
 * shows the "+N" button beside the rest and opens the fan.
 */
export class TrayFanController {
    constructor(settings) {
        this._settings = settings;
        this._icons = new Map();
        this._hidden = [];
        this._button = null;
        this._view = null;
        this._laterId = 0;
        this._settingsIds = SETTINGS_KEYS.map(key =>
            settings.connect(`changed::${key}`, () => {
                if (key === 'tray-fan-icon-size')
                    this.close();
                this._queueSync();
            }));
        activeFan = this;
    }

    destroy() {
        if (activeFan === this)
            activeFan = null;
        this.close(false);
        if (this._laterId) {
            global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        }
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];
        for (const icon of [...this._icons.keys()]) {
            this._showInBar(icon, true);
            this._untrack(icon);
        }
        this._hidden = [];
        this._removeButton();
    }

    /** Called for every tray icon added to (or moved in) the bar. */
    track(icon) {
        if (!this._icons.has(icon)) {
            const connections = [
                [icon, icon.connect('notify::visible', () => this._queueSync())],
                [icon, icon.connect('destroy', () => {
                    this._untrack(icon, true);
                    this._queueSync();
                })],
            ];
            const {indicator} = icon;
            if (indicator) {
                for (const signal of ['status', 'accessible-name'])
                    connections.push([indicator, indicator.connect(signal, () => this._queueSync())]);
            }
            this._icons.set(icon, connections);
        }
        this._queueSync();
    }

    toggle(keyboard = false) {
        if (this._view) {
            this.close();
            return;
        }
        if (!this._button || !this._hidden.length)
            return;
        this._view = new TrayFanView({
            button: this._button,
            iconSize: this._settings.get_int('tray-fan-icon-size'),
            onClosed: () => (this._view = null),
        });
        this._view.open(this._hidden, keyboard);
    }

    close(animate = true) {
        this._view?.close(animate);
        this._view = null;
    }

    _untrack(icon, destroyed = false) {
        for (const [source, id] of this._icons.get(icon) ?? []) {
            // a destroyed icon drops its own handlers
            if (destroyed && source === icon)
                continue;
            try {
                source.disconnect(id);
            } catch {}
        }
        this._icons.delete(icon);
        const index = this._hidden.indexOf(icon);
        if (index >= 0) {
            this._hidden.splice(index, 1);
            this._view?.update([...this._hidden]);
        }
    }

    _queueSync() {
        if (this._laterId || activeFan !== this)
            return;
        // before the next frame, so a new icon never flashes in the bar
        this._laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** The icons that are shown, in bar order. */
    _shownIcons() {
        const boxes = ['left', 'center', 'right'].map(side => PanelHost.getBox(side));
        return [...this._icons.keys()]
            .filter(icon => icon.visible)
            .map(icon => {
                const parent = icon.container.get_parent();
                const box = boxes.indexOf(parent);
                return {icon, box, index: box < 0 ? -1 : parent.get_children().indexOf(icon.container)};
            })
            .filter(entry => entry.box >= 0)
            .sort((a, b) => a.box - b.box || a.index - b.index)
            .map(entry => entry.icon);
    }

    _showInBar(icon, show) {
        // only undo what the fan did: others may hide a container too
        if (!show) {
            icon._hiddenByTrayFan = true;
            icon.container.hide();
        } else if (icon._hiddenByTrayFan) {
            delete icon._hiddenByTrayFan;
            icon.container.show();
        }
    }

    _sync() {
        const icons = this._shownIcons();
        const pinned = this._settings.get_strv('tray-fan-pinned');
        const plan = planTrayFan(icons.map(icon => ({
            movable: !!icon.indicator,
            pinned: isHiddenIndicator(pinned, icon.matchTarget),
        })), {
            enabled: this._settings.get_boolean('tray-fan-enabled'),
            threshold: this._settings.get_int('tray-fan-threshold'),
            keep: this._settings.get_int('tray-fan-keep'),
        });

        this._hidden = plan.hidden.map(i => icons[i]);
        const hidden = new Set(this._hidden);
        for (const icon of this._icons.keys()) {
            if (hidden.has(icon) && icon.menu?.isOpen && !this._view)
                icon.menu.close();
            this._showInBar(icon, !hidden.has(icon));
        }

        if (!hidden.size) {
            this.close();
            this._removeButton();
            return;
        }
        this._placeButton(icons[0]);
        this._button?.setState(hidden.size, this._hidden.some(icon =>
            icon.indicator.status === AppIndicator.SNIStatus.NEEDS_ATTENTION));
        this._view?.update([...this._hidden]);
    }

    _placeButton(leftmost) {
        if (!this._button) {
            const button = new TrayFanButton(keyboard => this.toggle(keyboard));
            button.connect('destroy', () => {
                if (this._button === button) {
                    this.close(false);
                    this._button = null;
                }
            });
            this._button = button;
            PanelHost.addStatusItem(TRAY_FAN_ROLE, button, 0,
                this._settings.get_string('tray-pos'));
            PanelHost.removeFromMenuManager(TRAY_FAN_ROLE);
        }
        PanelHost.placeStatusItemBefore(TRAY_FAN_ROLE, leftmost.container);
    }

    _removeButton() {
        if (!this._button)
            return;
        this._button = null;
        PanelHost.removeStatusItem(TRAY_FAN_ROLE);
    }
}
