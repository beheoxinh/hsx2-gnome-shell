// The tray fan: past a configured number of tray icons, the extra ones leave
// the bar and a "+N" button opens them in an arc. A row behaves like the icon
// it stands for (the same clicks, scroll and app menu), so no menu is built
// twice: the icon's own menu is shown next to its row. The rows are kept while
// the fan is closed, so only the first opening has to build them.
//
// Icons are dragged to reorder them, on a row or in the bar: the ones nearest
// the system menu stay in the bar, so the order also says which are in the fan.
// An icon with a notification is out of the fan for as long as it lasts.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {offerGlass} from '../../../../lib/glassOffers.js';
import {sharpenText} from '../../../../lib/sharpText.js';
import {PanelHost} from '../panel/host.js';
import * as AppIndicator from './appIndicator.js';
import {findCustomIconRule, isHiddenIndicator, ruleKeyFor} from './customIconMatch.js';
import {applyBrightnessContrast, applySaturation, ICON_LOOK_KEYS} from './iconEffects.js';
import {TrayAlerts} from './trayAlerts.js';
import {
    computeTrayFanLayout,
    dropIndex,
    fanIconSize,
    isPointInTrayFan,
    mergeOrder,
    moveItem,
    orderIndices,
    planTrayFan,
    staggerStep,
    trayFanLabel,
} from './trayFanLogic.js';

export const TRAY_FAN_ROLE = 'appindicator-tray-fan';

// The rows start together and land one after another. No ease() here waits
// before it starts: GNOME Shell keeps the handlers of a delayed one that is
// cancelled first, for as long as the session lasts.
const OPEN_MS = 180;
const STAGGER_MS = 18;
const STAGGER_TOTAL_MS = 90;
const CLOSE_MS = 100;
const CLOSE_STAGGER_MS = 10;
const CLOSE_STAGGER_TOTAL_MS = 30;
const MOVE_MS = 150;
const HOVER_OPEN_MS = 120;
const HOVER_CLOSE_MS = 220;
// how far off the tray a drop still counts, in pixels
const DROP_SLACK_X = 32;
const DROP_SLACK_Y = 10;
const DRAGGED_OPACITY = 90;

// the rows are built with these: they are built again when one changes
const ROW_KEYS = ['tray-fan-icon-size', 'tray-fan-show-names', 'custom-names',
    'icon-size', ...ICON_LOOK_KEYS];

const SETTINGS_KEYS = [
    ...ROW_KEYS,
    'tray-fan-enabled',
    'tray-fan-threshold',
    'tray-fan-keep',
    'tray-fan-pinned',
    'tray-fan-show-alerts',
    'tray-icon-order',
    'tray-pos',
    'hidden-icons',
];

let activeFan = null;

/** True when a stage point is over `actor`, or close to it. */
function isOver(actor, x, y, slackX = 0, slackY = 0) {
    const [left, top] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    return x >= left - slackX && x < left + width + slackX &&
        y >= top - slackY && y < top + height + slackY;
}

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
    _init(onToggle, onHover) {
        super._init(0.5, 'Hidden tray icons', true);
        this._onToggle = onToggle;
        this._onHover = onHover;
        this.track_hover = true;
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
        click.connect('recognize', () => {
            if (click.get_button() === Clutter.BUTTON_PRIMARY)
                this._onToggle();
        });
        this.add_action(click);

        this.connect('notify::hover', () => this._onHover(this.hover));
        this.connect('notify::mapped', () => {
            if (!this.mapped)
                this._onHover(false);
        });
    }

    // the count goes with the size of the icons beside it
    setIconSize(size) {
        const px = Math.max(9, Math.min(18, Math.round(size * 0.8)));
        const style = `font-size: ${px}px;`;
        const pill = this._label.get_parent();
        if (pill.style !== style)
            pill.style = style;
    }

    setState(count, attention) {
        const text = `+${count}`;
        if (this._label.text !== text) {
            this._label.text = text;
            this.accessible_name = `${count} more tray icons`;
        }
        this._dot.visible = attention;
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

/**
 * The fan: a transparent cover of the screen holding the rows. Closing hides
 * it with the rows inside, so opening again only has to move them.
 */
class TrayFanView {
    constructor({getButton, iconSize, settings, isAlerted, isDragging, makeDraggable, onClosed}) {
        this.opened = false;
        this.openedByHover = false;
        this._getButton = getButton;
        this._isAlerted = isAlerted;
        this._isDragging = isDragging;
        this._makeDraggable = makeDraggable;
        this._onClosed = onClosed;
        this._iconSize = iconSize;
        this._settings = settings;
        this._rows = [];
        this._rowMenu = null;
        this._pendingIcons = null;
        this._pressedIcon = null;
        this._switchId = 0;
        this._closeTimerId = 0;
        this._stageCaptureId = 0;
        this._signals = [];
        this._labelSide = 'left';
        this._dirY = 1;
        this._monitor = null;
        this._run = 0; // tells a finished close animation it is outdated
        this._closing = false;
        this._disposed = false;

        this.actor = new St.Widget({
            name: 'appindicatorTrayFan',
            can_focus: true,
            reactive: false,
            visible: false,
        });
        this.actor.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        this.actor.connect('destroy', () => {
            this.actor = null;
            this._rows = []; // destroyed with their parent
            this.cancelClose();
            this._disconnectStageCapture();
            this.close(false);
        });
        Main.uiGroup.add_child(this.actor);
    }

    open(icons, {keyboard = false, byHover = false} = {}) {
        if (!this.actor)
            return;
        this.cancelClose();
        this.opened = true;
        this.openedByHover = byHover;
        this._closing = false;
        this._run++;
        for (const row of this._rows)
            row.remove_all_transitions();
        this._syncRows(icons);

        this.actor.show();
        Main.uiGroup.set_child_above_sibling(this.actor, null);
        this._connectStageCapture();

        const watch = (source, signal, handler = () => this.close()) =>
            this._signals.push([source, source.connect(signal, handler)]);
        watch(Main.layoutManager, 'monitors-changed');
        watch(Main.layoutManager, 'system-modal-opened');
        watch(Main.overview, 'showing');
        watch(Main.sessionMode, 'updated');
        watch(global.display, 'in-fullscreen-changed', () => {
            const focusWin = global.display.focus_window;
            if (focusWin?.is_fullscreen() &&
                focusWin.get_monitor() === this._monitor?.index)
                this.close(false);
        });

        this._arrange('open');
        this._getButton()?.add_style_pseudo_class('active');
        if (keyboard)
            this._rows[0]?.grab_key_focus();
    }

    promoteFromHover() {
        this.openedByHover = false;
        this.cancelClose();
    }

    cancelClose() {
        if (this._closeTimerId) {
            GLib.source_remove(this._closeTimerId);
            this._closeTimerId = 0;
        }
    }

    scheduleClose(ms = HOVER_CLOSE_MS) {
        if (!this.opened || !this.openedByHover || this._rowMenu || this._isDragging())
            return;
        if (this._closeTimerId)
            return;
        this._closeTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._closeTimerId = 0;
            if (!this.opened || !this.openedByHover || this._rowMenu || this._isDragging())
                return GLib.SOURCE_REMOVE;
            if (this.isPointerInFanZone())
                return GLib.SOURCE_REMOVE;
            this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    isPointerInFanZone(x, y) {
        if (x === undefined || y === undefined)
            [x, y] = global.get_pointer();
        const button = this._getButton();
        let buttonRect = null;
        if (button?.visible && button.mapped) {
            const [bx, by] = button.get_transformed_position();
            const [bw, bh] = button.get_transformed_size();
            buttonRect = {x: bx, y: by, width: bw, height: bh};
        }
        const rows = this._rows
            .filter(row => row.visible && row._width > 0 && row._height > 0)
            .map(row => ({x: row._left, y: row._top, width: row._width, height: row._height}));
        return isPointInTrayFan({x, y, button: buttonRect, rows});
    }

    /** The icons behind the button are now `icons`. */
    update(icons) {
        if (!this.opened) {
            // the rows of the icons that stayed wait for the next opening
            for (const row of this._rows.filter(r => !icons.includes(r._icon)))
                this._removeRow(row);
            return;
        }
        if (icons.length === this._rows.length &&
            icons.every((icon, i) => icon === this._rows[i]._icon)) {
            this._pendingIcons = null;
            for (const row of this._rows)
                row.visible = true;
            return;
        }
        if (this._rowMenu) {
            if (icons.includes(this._rowMenu.row._icon)) {
                // moving rows under an open app menu would pull the menu
                // along: only hide those that left
                this._pendingIcons = icons;
                for (const row of this._rows)
                    row.visible = icons.includes(row._icon);
                return;
            }
            this._closeRowMenu();
        }
        this._rebuild(icons, 'move');
    }

    /** A notification came or went. */
    refreshAlerts() {
        for (const row of this._rows)
            row._refresh();
    }

    /** The icon whose row is under a stage point, while the fan is open. */
    iconAt(x, y) {
        return this._rows.find(row => row.visible && isOver(row, x, y))?._icon ?? null;
    }

    /** An icon is being dragged: no click and no menu goes on beside it. */
    dragStarted() {
        this.cancelClose();
        this._cancelPendingPress();
        this._closeRowMenu();
        for (const row of this._rows)
            row._pressed = false;
    }

    /** An icon was destroyed: its row goes at once, whatever else is open. */
    forget(icon) {
        if (this._pressedIcon === icon)
            this._pressedIcon = null; // its timer died with it
        if (this._pendingIcons)
            this._pendingIcons = this._pendingIcons.filter(other => other !== icon);
        const row = this._rows.find(r => r._icon === icon);
        if (!row)
            return;
        if (this._rowMenu?.row === row)
            this._closeRowMenu();
        this._removeRow(row);
    }

    close(animate = true) {
        if (!this.opened)
            return;
        this.opened = false;
        this.openedByHover = false;

        this.cancelClose();
        this._disconnectStageCapture();
        this._cancelPendingPress();
        if (this._switchId) {
            GLib.source_remove(this._switchId);
            this._switchId = 0;
        }
        this._closeRowMenu();
        this._pendingIcons = null;
        for (const [source, id] of this._signals)
            source.disconnect(id);
        this._signals = [];
        this._getButton()?.remove_style_pseudo_class('active');
        this._onClosed();

        if (!this.actor)
            return;
        for (const row of this._rows) {
            row.reactive = false;
            row.hover = false;
        }
        if (!animate || !this._rows.length) {
            this._settle();
            return;
        }

        // back into the button, the far end first
        this._closing = true;
        const run = ++this._run;
        const last = this._rows.length - 1;
        const step = staggerStep(this._rows.length, CLOSE_STAGGER_MS, CLOSE_STAGGER_TOTAL_MS);
        this._rows.forEach((row, i) => {
            row.ease({
                translation_x: row._fromX,
                translation_y: row._fromY,
                scale_x: 0.6,
                scale_y: 0.6,
                opacity: 0,
                duration: Math.round(CLOSE_MS + (last - i) * step),
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                // the first row is the last to arrive
                onStopped: i === 0 ? () => {
                    if (run === this._run)
                        this._settle();
                } : undefined,
            });
        });
    }

    /** Close and destroy: this view will not be opened again. */
    dispose(animate = false) {
        this._disposed = true;
        this.cancelClose();
        this._disconnectStageCapture();
        if (this.opened)
            this.close(animate);
        else if (!animate || !this._closing)
            this.actor?.destroy();
    }

    _settle() {
        this._closing = false;
        if (this._disposed)
            this.actor?.destroy();
        else
            this.actor?.hide();
    }

    // ── rows ────────────────────────────────────────────────────────────

    // One row per icon, in that order: kept where there is one already.
    // Returns the rows that are new.
    _syncRows(icons) {
        const have = new Map(this._rows.map(row => [row._icon, row]));
        const added = [];
        this._rows = icons.map(icon => {
            let row = have.get(icon);
            have.delete(icon);
            if (!row) {
                row = this._buildRow(icon);
                this.actor.add_child(row);
                added.push(row);
            }
            row.visible = true;
            row.reactive = true;
            return row;
        });
        for (const row of have.values())
            row.destroy();
        // children in row order, which is also the order assistive tools read
        this._rows.forEach((row, i) => {
            if (this.actor.get_child_at_index(i) !== row)
                this.actor.set_child_at_index(row, i);
        });
        return added;
    }

    _removeRow(row) {
        this._rows.splice(this._rows.indexOf(row), 1);
        row.destroy();
    }

    _rebuild(icons, mode) {
        if (this._pressedIcon && !icons.includes(this._pressedIcon))
            this._cancelPendingPress();
        this._pendingIcons = null;
        const focused = this._rows.find(row => row.has_key_focus())?._icon;
        const added = this._syncRows(icons);
        this._arrange(mode, added);
        if (focused)
            (this._rows.find(row => row._icon === focused) ?? this.actor).grab_key_focus();
    }

    // Changes that waited for the row menu to go.
    _applyPending(mode) {
        if (this._pendingIcons)
            this._rebuild(this._pendingIcons, mode);
    }

    // Puts the rows along the arc: 'open' fans them out of the button, 'move'
    // glides them to their new places, otherwise they are simply there.
    _arrange(mode, added = []) {
        const button = this._getButton();
        const [x, y] = button.get_transformed_position();
        const [width, height] = button.get_transformed_size();
        const anchor = {x, y, width, height};
        const monitor = Main.layoutManager.findMonitorForActor(button) ??
            Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        this._monitor = monitor;
        // decided before measuring: the label and the icon swap sides
        this._labelSide = computeTrayFanLayout({count: 0, anchor, monitor}).labelSide;

        let rowWidth = 0;
        let rowHeight = 0;
        let iconBoxSize = 0;
        for (const row of this._rows) {
            this._turnRow(row, this._labelSide);
            sharpenText(row._label, monitor);
            row.ensure_style();
            const [, , w, h] = row.get_preferred_size();
            const [, , boxWidth] = row._iconBox.get_preferred_size();
            rowWidth = Math.max(rowWidth, w);
            rowHeight = Math.max(rowHeight, h);
            iconBoxSize = Math.max(iconBoxSize, boxWidth);
        }

        const count = this._rows.length;
        const layout = computeTrayFanLayout(
            {count, anchor, monitor, rowHeight, iconBoxSize, rowWidth});
        this._dirY = layout.dirY;
        const step = staggerStep(count, STAGGER_MS, STAGGER_TOTAL_MS);

        layout.rows.forEach((slot, i) => {
            const row = this._rows[i];
            // where it is drawn now, before it moves
            const wasX = row._left + row.translation_x;
            const wasY = row._top + row.translation_y;
            row._slot = slot;
            this._placeRow(row);
            row._fromX = Math.round(anchor.x + anchor.width / 2 - row._iconCentre) - row._left;
            row._fromY = Math.round(anchor.y + anchor.height / 2 - row._height / 2) - row._top;

            const shown = {scale_x: 1, scale_y: 1, opacity: 255};
            const fanOut = mode === 'open';
            if (fanOut || (mode === 'move' && added.includes(row))) {
                row.translation_x = fanOut ? row._fromX : 0;
                row.translation_y = fanOut ? row._fromY : 0;
                row.opacity = 0;
                row.set_scale(0.6, 0.6);
                row.ease({
                    ...shown,
                    translation_x: 0,
                    translation_y: 0,
                    duration: fanOut ? Math.round(OPEN_MS + i * step) : OPEN_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            } else if (mode === 'move') {
                row.translation_x = wasX - row._left;
                row.translation_y = wasY - row._top;
                row.ease({
                    ...shown,
                    translation_x: 0,
                    translation_y: 0,
                    duration: MOVE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            } else {
                Object.assign(row, shown, {translation_x: 0, translation_y: 0});
            }
        });
    }

    // Puts a row so that its icon sits on its slot, however long its label is.
    _placeRow(row) {
        const monitor = this._monitor;
        const [, , w, h] = row.get_preferred_size();
        const [, , contentWidth] = row._content.get_preferred_size();
        const [, , boxWidth] = row._iconBox.get_preferred_size();
        const side = Math.max(0, (w - contentWidth) / 2);
        const iconCentre = this._labelSide === 'left'
            ? w - side - boxWidth / 2
            : side + boxWidth / 2;
        row._left = Math.round(Math.max(monitor.x, Math.min(
            monitor.x + monitor.width - w, row._slot.x - iconCentre)));
        row._top = Math.round(Math.max(monitor.y, Math.min(
            monitor.y + monitor.height - h, row._slot.y - h / 2)));
        row._iconCentre = iconCentre;
        row._width = w;
        row._height = h;
        row.set_pivot_point(iconCentre / Math.max(1, w), 0.5);
        row.set_position(row._left, row._top);
    }

    // The label goes towards the middle of the screen.
    _turnRow(row, side) {
        if (row._side === side)
            return;
        row._side = side;
        row._content.set_child_at_index(row._iconBox, side === 'left' ? 1 : 0);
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
        iconActor.opacity = this._settings.get_int('icon-opacity');
        applySaturation(iconActor, this._settings);
        applyBrightnessContrast(iconActor, this._settings);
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
        content.add_child(label);
        content.add_child(iconBox);
        row.add_child(content);
        row._icon = icon;
        row._content = content;
        row._iconBox = iconBox;
        row._label = label;
        row._side = 'left';
        row._slot = null;
        row._left = row._top = 0;
        row._width = row._height = 0;

        // Apps may change their label every second: the settings are read
        // here only, the rows being built again when one of them changes.
        const showNames = this._settings.get_boolean('tray-fan-show-names');
        const nameRules = this._settings.get_value('custom-names').deep_unpack();
        let customName, namedTitle = false;
        let appName = '';
        const refresh = () => {
            if (this._isAlerted(icon))
                row.add_style_class_name('appindicator-fan-urgent');
            else
                row.remove_style_class_name('appindicator-fan-urgent');
            // a rule may name the Title, which can change
            if (indicator.title !== namedTitle) {
                namedTitle = indicator.title;
                customName = findCustomIconRule(nameRules, indicator.id ?? '',
                    namedTitle ?? '')?.[1];
            }
            const name = trayFanLabel({
                customName,
                title: indicator.title,
                id: indicator.id,
                appName,
                label: indicator.label,
            });
            row.accessible_name = name;
            // without names only the app's own text is left beside the icon
            const text = showNames ? name : (indicator.label ?? '').trim();
            label.visible = text !== '';
            if (label.text === text)
                return;
            label.text = text;
            // the row grew or shrank under its label: keep the icon where it is
            if (this.opened && row._slot && row.get_stage())
                this._placeRow(row);
        };
        offerGlass(label);
        offerGlass(iconBox);
        row._refresh = refresh;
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

        this._makeDraggable(row, icon, iconBox);
        row.connect('notify::hover', () => {
            if (row.hover)
                this.cancelClose();
            else if (this.opened && this.openedByHover && !this._rowMenu && !this._isDragging())
                this.scheduleClose();
        });
        row.connect('button-press-event', (_actor, event) => this._onRowPress(row, event));
        row.connect('button-release-event', (_actor, event) => this._onRowRelease(row, event));
        row.connect('touch-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.TOUCH_BEGIN)
                this._activateRow(row, event.get_time());
            return Clutter.EVENT_STOP;
        });
        row.connect('scroll-event', (_actor, event) => icon.vfunc_scroll_event(event));
        return row;
    }

    // ── input ───────────────────────────────────────────────────────────

    _connectStageCapture() {
        if (this._stageCaptureId)
            return;
        this._stageCaptureId = global.stage.connect('captured-event',
            (_stage, event) => this._onStageCapturedEvent(event));
    }

    _disconnectStageCapture() {
        if (this._stageCaptureId) {
            global.stage.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }
    }

    _onStageCapturedEvent(event) {
        if (!this.opened)
            return Clutter.EVENT_PROPAGATE;
        const type = event.type();

        if (type === Clutter.EventType.MOTION) {
            if (this.openedByHover && !this._rowMenu && !this._isDragging()) {
                const [x, y] = event.get_coords();
                if (this.isPointerInFanZone(x, y))
                    this.cancelClose();
                else
                    this.scheduleClose();
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.KEY_PRESS) {
            if (this._rowMenu)
                return Clutter.EVENT_PROPAGATE;
            return this._onKeyPress(event);
        }

        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            if (this._rowMenu || this._isDragging())
                return Clutter.EVENT_PROPAGATE;
            const target = global.stage.get_event_actor(event);
            const button = this._getButton();
            const onButton = button && (target === button || button.contains(target));
            const onRow = this._rows.some(row => target === row || row.contains(target));
            if (!onButton && !onRow)
                this.close();
            return Clutter.EVENT_PROPAGATE;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _cancelPendingPress() {
        // the icon may be gone by now; its timer died with it
        if (this._rows.some(row => row._icon === this._pressedIcon))
            this._pressedIcon.cancelPendingPress?.();
        this._pressedIcon = null;
    }

    _onRowPress(row, event) {
        this.cancelClose();
        const icon = row._icon;
        if (this._pressedIcon !== icon)
            this._cancelPendingPress();
        this._pressedIcon = icon;

        // a left press may start a drag: it counts when the button comes back up
        if (event.get_button() === Clutter.BUTTON_PRIMARY) {
            row._pressed = true;
            return Clutter.EVENT_PROPAGATE;
        }
        return this._clickRow(row, event);
    }

    _onRowRelease(row, event) {
        if (!row._pressed || event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_STOP;
        row._pressed = false;
        return isOver(row, ...event.get_coords())
            ? this._clickRow(row, event) : Clutter.EVENT_STOP;
    }

    _clickRow(row, event) {
        const icon = row._icon;
        // without a menu a single click has nothing to wait for
        if (event.get_button() === Clutter.BUTTON_PRIMARY && !icon.menu.numMenuItems &&
            icon.indicator.supportsActivation !== false) {
            const time = event.get_time();
            icon.indicator.open(...event.get_coords(), time);
            this.close();
            return Clutter.EVENT_STOP;
        }

        if (event.get_button() === Clutter.BUTTON_PRIMARY && icon.menu.numMenuItems)
            this.promoteFromHover();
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
        const rows = this._rows.filter(row => row.visible);
        const focused = rows.findIndex(row => row.has_key_focus());
        if (symbol === Clutter.KEY_Escape) {
            const stop = !this.openedByHover || focused >= 0 || this.isPointerInFanZone();
            this.close();
            return stop ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        // Hover-opened without keyboard focus: leave keys to the active app.
        if (this.openedByHover && focused < 0)
            return Clutter.EVENT_PROPAGATE;
        if (Main.modalCount > 0)
            return Clutter.EVENT_PROPAGATE;

        const forward = this._dirY > 0 ? Clutter.KEY_Down : Clutter.KEY_Up;
        const back = this._dirY > 0 ? Clutter.KEY_Up : Clutter.KEY_Down;
        let next = null;
        if (symbol === forward || symbol === Clutter.KEY_Tab)
            next = focused + 1;
        else if (symbol === back || symbol === Clutter.KEY_ISO_Left_Tab)
            next = focused < 0 ? rows.length - 1 : focused - 1;
        if (next !== null) {
            this.promoteFromHover();
            rows[(next + rows.length) % rows.length]?.grab_key_focus();
            return Clutter.EVENT_STOP;
        }

        const row = rows[focused];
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
        if (!this.opened || !this._rows.includes(row))
            return;
        this.cancelClose();
        if (this._rowMenu?.row === row) {
            this._rowMenu.menu.close(BoxPointer.PopupAnimation.FULL);
            return;
        }
        this._closeRowMenu();
        // no menu is open now: let the rows that waited move first
        this._applyPending(null);
        if (!this._rows.includes(row))
            return;
        const {menu} = row._icon;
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
            if (this._switchId)
                GLib.source_remove(this._switchId);
            this._switchId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._switchId = 0;
                if (secondary)
                    this._toggleRowMenu(next);
                else if (this._rows.includes(next))
                    this._activateRow(next, time);
                return GLib.SOURCE_REMOVE;
            });
        } else {
            this._applyPending('move');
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
        this._hoverOpenId = 0;
        // the icons shown, in bar order, as of the last sync
        this._order = [];
        this._promoted = new Set();
        this._indicators = new Map();
        this._draggables = new Map();
        this._dragging = null;
        this._alerts = new TrayAlerts(() => this._queueSync());
        this._settingsIds = SETTINGS_KEYS.map(key =>
            settings.connect(`changed::${key}`, () => {
                if (ROW_KEYS.includes(key))
                    this._dropView();
                this._queueSync();
            }));
        activeFan = this;
    }

    destroy() {
        if (activeFan === this)
            activeFan = null;
        this._cancelHoverOpen();
        this._dropView();
        if (this._laterId) {
            global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        }
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];
        this._onDragEnd();
        for (const icon of [...this._icons.keys()]) {
            this._showInBar(icon, true);
            this._untrack(icon);
        }
        this._alerts.destroy();
        this._hidden = [];
        this._order = [];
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
            if (indicator) {
                this._indicators.set(icon, indicator);
                this._alerts.watch(indicator);
                icon.trayDraggable = true;
                this._draggables.set(icon, this._makeDraggable(icon, icon, icon._box));
            }
        }
        this._queueSync();
    }

    toggle(keyboard = false) {
        this._cancelHoverOpen();
        if (this._view?.opened) {
            if (!keyboard && this._view.openedByHover)
                this._view.promoteFromHover();
            else
                this.close();
            return;
        }
        this._open({keyboard, byHover: false});
    }

    _open({keyboard = false, byHover = false} = {}) {
        if (!this._button || !this._hidden.length)
            return;
        if (!this._view?.actor) {
            this._view = new TrayFanView({
                getButton: () => this._button,
                iconSize: fanIconSize(this._settings.get_int('tray-fan-icon-size'),
                    this._settings.get_int('icon-size')),
                settings: this._settings,
                isAlerted: icon => this._alerts.has(icon.indicator),
                isDragging: () => Boolean(this._dragging),
                makeDraggable: (...args) => this._makeDraggable(...args),
                // icons that waited for the fan to close may leave it now
                onClosed: () => this._queueSync(),
            });
        }
        this._view.open(this._hidden, {keyboard, byHover});
    }

    _cancelHoverOpen() {
        if (this._hoverOpenId) {
            GLib.source_remove(this._hoverOpenId);
            this._hoverOpenId = 0;
        }
    }

    _canHoverOpen() {
        if (!this._button?.hover || !this._button.mapped || !this._hidden.length)
            return false;
        if (this._dragging || this._view?.opened)
            return false;
        if (Main.overview.visible || Main.modalCount > 0 || Main.panel.menuManager.activeMenu)
            return false;
        const [, , mods] = global.get_pointer();
        return !(mods & Clutter.ModifierType.BUTTON1_MASK);
    }

    _onButtonHover(hover) {
        if (hover) {
            if (this._view?.opened) {
                this._view.cancelClose();
                return;
            }
            if (!this._canHoverOpen() || this._hoverOpenId)
                return;
            this._hoverOpenId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_OPEN_MS, () => {
                this._hoverOpenId = 0;
                if (this._canHoverOpen())
                    this._open({byHover: true});
                return GLib.SOURCE_REMOVE;
            });
        } else {
            this._cancelHoverOpen();
            if (this._view?.opened && this._view.openedByHover && !this._dragging)
                this._view.scheduleClose();
        }
    }

    close(animate = true) {
        this._cancelHoverOpen();
        this._view?.close(animate);
    }

    // The rows built for the fan go with it.
    _dropView(animate = false) {
        const view = this._view;
        this._view = null;
        view?.dispose(animate);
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

        const indicator = this._indicators.get(icon);
        if (indicator)
            this._alerts.unwatch(indicator);
        this._indicators.delete(icon);
        const draggable = this._draggables.get(icon);
        this._draggables.delete(icon);
        if (draggable && !destroyed) {
            icon.remove_action(draggable.startGesture);
            for (const name of ['trayIcon', 'getDragActor', 'getDragActorSource'])
                delete icon._delegate[name];
            delete icon.trayDraggable;
        }
        this._promoted.delete(icon);
        this._order = this._order.filter(other => other !== icon);
        if (destroyed)
            this._view?.forget(icon);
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

    // ── order ───────────────────────────────────────────────────────────

    /** What the saved order calls each icon. */
    _keys(icons) {
        const targets = icons.map(icon => icon.matchTarget);
        return targets.map(target => target.wmClass ?? ruleKeyFor(target, targets));
    }

    // Puts the tray icons into the saved order, each box keeping the places
    // its tray icons hold. Returns the icons in the order they now have.
    _applyOrder(icons) {
        const saved = this._settings.get_strv('tray-icon-order');
        if (!saved.length)
            return icons;
        const order = orderIndices(this._keys(icons), saved);
        if (order.every((from, i) => from === i))
            return icons;
        const sorted = order.map(i => icons[i].container);
        const moved = new Set(sorted);
        for (const box of new Set(sorted.map(container => container.get_parent()))) {
            const mine = sorted.filter(container => container.get_parent() === box);
            const wanted = box.get_children()
                .map(child => moved.has(child) ? mine.shift() : child);
            wanted.forEach((child, i) => {
                if (box.get_child_at_index(i) !== child)
                    box.set_child_at_index(child, i);
            });
        }
        return this._shownIcons();
    }

    // ── dragging ────────────────────────────────────────────────────────

    _makeDraggable(actor, icon, picture) {
        // a panel button is its own delegate already: add to it
        actor._delegate = Object.assign(actor._delegate ?? {}, {
            trayIcon: icon,
            getDragActor: () => new Clutter.Clone({source: picture}),
            getDragActorSource: () => picture,
        });
        const draggable = DND.makeDraggable(actor);
        draggable.connect('drag-begin', () => this._onDragBegin(icon, picture));
        draggable.connect('drag-end', () => this._onDragEnd());
        return draggable;
    }

    _onDragBegin(icon, picture) {
        this._cancelHoverOpen();
        icon.cancelPendingPress?.();
        icon._primaryPressed = false;
        this._view?.dragStarted();
        picture.opacity = DRAGGED_OPACITY;
        // the stage takes the drop wherever it falls: the open fan covers the
        // bar, so where it fell is worked out from the positions
        const drag = {picture, delegate: global.stage._delegate, x: 0, y: 0};
        // the monitor is given stage coordinates; what DND hands the stage as
        // a drop target is not usable
        drag.monitor = {
            dragMotion: event => {
                [drag.x, drag.y] = [event.x, event.y];
                return this._dropTarget(icon, drag.x, drag.y)
                    ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.NO_DROP;
            },
            dragDrop: event => {
                [drag.x, drag.y] = event.clutterEvent.get_coords();
                return DND.DragDropResult.CONTINUE;
            },
        };
        DND.addDragMonitor(drag.monitor);
        this._dragging = drag;
        global.stage._delegate = {acceptDrop: () => this._drop(icon, drag.x, drag.y)};
        picture.connectObject('destroy', () => {
            drag.picture = null;
        }, drag);
    }

    _onDragEnd() {
        const drag = this._dragging;
        if (!drag)
            return;
        this._dragging = null;
        DND.removeDragMonitor(drag.monitor);
        global.stage._delegate = drag.delegate;
        if (drag.picture) {
            drag.picture.disconnectObject(drag);
            drag.picture.opacity = 255;
        }
        if (this._view?.opened && this._view.openedByHover && !this._view.isPointerInFanZone())
            this._view.scheduleClose();
    }

    /** Where a drop at a stage point would put `icon`, or null for nowhere. */
    _dropTarget(icon, x, y) {
        const icons = this._order;
        if (!icons.includes(icon))
            return null;
        if (this._view?.opened) {
            const other = this._view.iconAt(x, y);
            if (other && other !== icon)
                return {zone: 'row', index: icons.indexOf(other)};
        }
        const button = this._button;
        if (button && isOver(button, x, y, 0, DROP_SLACK_Y))
            return {zone: 'button'};

        const shown = icons.filter(other => other.container.visible);
        const strip = button ? [button, ...shown] : shown;
        if (!strip.some(other => isOver(other, x, y, DROP_SLACK_X, DROP_SLACK_Y)))
            return null;
        const next = shown.find(other => {
            const [left] = other.get_transformed_position();
            return other !== icon && x < left + other.get_transformed_size()[0] / 2;
        });
        return {
            zone: 'bar',
            index: next ? icons.indexOf(next) : icons.indexOf(shown.at(-1)) + 1,
        };
    }

    _drop(icon, x, y) {
        const target = this._dropTarget(icon, x, y);
        if (!target)
            return false;
        const icons = this._order;
        const from = icons.indexOf(icon);
        const intoFan = target.zone !== 'bar';
        const items = this._planItems(icons);
        if (intoFan)
            items[from].pinned = false;
        const to = dropIndex({items, options: this._planOptions(), from, ...target});

        // a pinned icon put into the fan is not pinned any more
        if (intoFan && this._planItems([icon])[0].pinned) {
            this._settings.set_strv('tray-fan-pinned', this._settings
                .get_strv('tray-fan-pinned')
                .filter(p => !isHiddenIndicator([p], icon.matchTarget)));
        }
        this._settings.set_strv('tray-icon-order', mergeOrder(
            this._keys(moveItem(icons, from, to)),
            this._settings.get_strv('tray-icon-order')));
        return true;
    }

    // ── the bar ─────────────────────────────────────────────────────────

    _planItems(icons) {
        const pinned = this._settings.get_strv('tray-fan-pinned');
        return icons.map(icon => ({
            movable: !!icon.indicator,
            pinned: isHiddenIndicator(pinned, icon.matchTarget),
        }));
    }

    _planOptions() {
        return {
            enabled: this._settings.get_boolean('tray-fan-enabled'),
            threshold: this._settings.get_int('tray-fan-threshold'),
            keep: this._settings.get_int('tray-fan-keep'),
        };
    }

    _sync() {
        const icons = this._applyOrder(this._shownIcons());
        this._order = icons;
        const plan = planTrayFan(this._planItems(icons), this._planOptions());

        const alerted = new Set(icons.filter(icon =>
            icon.indicator && this._alerts.has(icon.indicator)));
        // an icon with a notification comes out of the fan while it lasts;
        // with the fan open only those already out stay out, so no row jumps
        const wanted = this._settings.get_boolean('tray-fan-show-alerts') ? [...alerted] : [];
        this._promoted = new Set(this._view?.opened
            ? wanted.filter(icon => this._promoted.has(icon))
            : wanted);
        this._hidden = plan.hidden.map(i => icons[i])
            .filter(icon => !this._promoted.has(icon));
        const hidden = new Set(this._hidden);
        for (const icon of this._icons.keys()) {
            if (hidden.has(icon) && icon.menu?.isOpen && !this._view?.opened)
                icon.menu.close();
            this._showInBar(icon, !hidden.has(icon));
        }

        if (!hidden.size) {
            this._dropView(true);
            this._removeButton();
            return;
        }
        this._placeButton(icons[0]);
        this._button?.setIconSize(this._settings.get_int('icon-size') || 16);
        this._button?.setState(hidden.size, this._hidden.some(icon => alerted.has(icon)));
        this._view?.update([...this._hidden]);
        this._view?.refreshAlerts();
    }

    _placeButton(leftmost) {
        if (!this._button) {
            const button = new TrayFanButton(
                keyboard => this.toggle(keyboard),
                hover => this._onButtonHover(hover));
            button.connect('destroy', () => {
                if (this._button === button) {
                    this._cancelHoverOpen();
                    this._dropView();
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
        this._cancelHoverOpen();
        if (!this._button)
            return;
        this._button = null;
        PanelHost.removeStatusItem(TRAY_FAN_ROLE);
    }
}
