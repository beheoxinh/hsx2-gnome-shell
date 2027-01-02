// The name of a tray icon, under it while the pointer rests there.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {offerGlass} from '../../../../lib/glassOffers.js';
import {sharpenText} from '../../../../lib/sharpText.js';

const SHOW_DELAY_MS = 300;
// moving on to the next icon shows its name at once
const STILL_WARM_MS = 400;
const FADE_MS = 100;
const GAP = 6;
const EDGE = 4;

let warmUntil = 0;

const now = () => GLib.get_monotonic_time() / 1000;

export class TrayTooltip {
    /**
     * @param {St.Widget} button - the tray icon in the bar
     * @param {Function} getName - the text to show; '' shows nothing
     */
    constructor(button, getName) {
        this._button = button;
        this._getName = getName;
        this._label = null;
        this._monitor = null;
        this._timeoutId = 0;

        button.connect('notify::hover', () => {
            if (button.hover)
                this._arm();
            else
                this.hide();
        });
        button.connect('notify::mapped', () => {
            if (!button.mapped)
                this.hide();
        });
        // a click, a drag or a scroll: the name has served its purpose
        button.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if (type === Clutter.EventType.BUTTON_PRESS ||
                type === Clutter.EventType.TOUCH_BEGIN ||
                type === Clutter.EventType.SCROLL)
                this.hide();
            return Clutter.EVENT_PROPAGATE;
        });
        button.menu?.connect('open-state-changed', (_menu, open) => {
            if (open)
                this.hide();
        });
        button.connect('destroy', () => this.hide());
    }

    /** The name changed while it is on screen. */
    refresh() {
        // The app lookup can finish after removal but before destroy.
        if (!this._label)
            return;
        if (!this._label.get_stage()) {
            this.hide();
            return;
        }
        const text = this._getName();
        if (!text || text === this._label.text)
            return;
        this._label.text = text;
        this._place();
    }

    hide() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        if (!this._label)
            return;
        this._label.destroy();
        this._label = null;
        warmUntil = now() + STILL_WARM_MS;
    }

    _arm() {
        this.hide();
        const delay = now() < warmUntil ? 0 : SHOW_DELAY_MS;
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timeoutId = 0;
            this._show();
            return GLib.SOURCE_REMOVE;
        });
    }

    _show() {
        const button = this._button;
        // not over an open menu, nor while an icon is being dragged
        const [, , mods] = global.get_pointer();
        if (!button.hover || !button.mapped || Main.panel.menuManager.activeMenu ||
            (mods & Clutter.ModifierType.BUTTON1_MASK))
            return;
        const text = this._getName();
        if (!text)
            return;

        const monitor = Main.layoutManager.findMonitorForActor(button) ?? Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        // the look of the names in the tray fan
        const label = new St.Label({style_class: 'appindicator-fan-label', text, opacity: 0});
        this._label = label;
        label.connect('destroy', () => {
            if (this._label === label)
                this._label = null;
        });
        Main.uiGroup.add_child(label);
        offerGlass(label);
        this._monitor = monitor;
        sharpenText(label, this._monitor);
        this._place();
        label.ease({
            opacity: 255,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    // Centred under the icon, over it where the bar is at the bottom.
    _place() {
        const label = this._label;
        const monitor = this._monitor;
        if (!label || !monitor)
            return;
        const [x, y] = this._button.get_transformed_position();
        const [w, h] = this._button.get_transformed_size();
        const [, width] = label.get_preferred_width(-1);
        const [, height] = label.get_preferred_height(width);
        const left = Math.min(Math.round(x + (w - width) / 2),
            monitor.x + monitor.width - width - EDGE);
        const below = Math.round(y + h) + GAP;
        const fits = below + height <= monitor.y + monitor.height;
        // Not set_position(): after the measuring above Mutter would list the
        // label for layout a second time, and one entry outlives a label that is
        // hidden before its first frame (7 lines in the journal each time).
        label.translation_x = Math.max(monitor.x + EDGE, left);
        label.translation_y = fits ? below : Math.round(y - height) - GAP;
    }
}
