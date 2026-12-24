/**
 * Wobbly windows: attaches a WobblyEffect to the window being dragged.
 *
 * The effect is created on the first real move, so a click on a title bar
 * costs one signal handler and no offscreen rendering.
 */

import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {WobblyEffect} from './meshes.js';

const EFFECT_NAME = 'hsx-fx-wobbly';
const MOVE_OPS = [Meta.GrabOp.MOVING, Meta.GrabOp.MOVING_UNCONSTRAINED, Meta.GrabOp.KEYBOARD_MOVING];

export class WobblyWindows {
    /**
     * @param {Gio.Settings} settings - Windows FX settings
     * @param {{before: Function, after: Function}} hooks - called with the actor
     *   when it starts to bend and when it is straight again
     */
    constructor(settings, hooks) {
        this._settings = settings;
        this._hooks = hooks;
        // window actor -> {effect, x, y, width, height, grab}
        this._tracked = new Map();
    }

    start() {
        global.display.connectObject(
            'grab-op-begin', (_d, window, op) => this._begin(window, op),
            'grab-op-end', (_d, window) => this._end(window),
            this);
        // the overview draws clones of the windows: show them at rest
        Main.overview.connectObject('showing', () => this.dropAll(), this);
    }

    stop() {
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this.dropAll();
    }

    dropAll() {
        for (const actor of [...this._tracked.keys()])
            this.drop(actor);
    }

    /** back to a plain window at once */
    drop(actor) {
        const entry = this._tracked.get(actor);
        if (!entry)
            return;
        this._tracked.delete(actor);
        actor.disconnectObject(this);
        if (entry.effect) {
            actor.remove_effect(entry.effect);
            this._hooks.after(actor);
        }
    }

    _begin(window, op) {
        // dash-to-panel emits this signal by hand with no window
        if (!window || !MOVE_OPS.includes(op) || window.fullscreen ||
            !St.Settings.get().enable_animations)
            return;
        const actor = window.get_compositor_private();
        if (!actor)
            return;

        let entry = this._tracked.get(actor);
        if (!entry) {
            entry = {effect: null, grab: null};
            this._tracked.set(actor, entry);
            actor.connectObject(
                'notify::allocation', () => this._moved(actor, entry),
                'destroy', () => {
                    this._tracked.delete(actor);
                    this._hooks.after(actor);
                },
                this);
        }
        [entry.x, entry.y, entry.width, entry.height] = [actor.x, actor.y, actor.width, actor.height];
        const [px, py] = global.get_pointer();
        entry.grab = [(px - entry.x) / entry.width, (py - entry.y) / entry.height];
        entry.effect?.grab(...entry.grab);
    }

    _end(window) {
        const actor = window?.get_compositor_private();
        const entry = this._tracked.get(actor);
        if (!entry)
            return;
        entry.grab = null;
        if (entry.effect)
            entry.effect.release();
        else
            this.drop(actor);
    }

    _moved(actor, entry) {
        const box = actor.get_allocation_box();
        const dx = box.x1 - entry.x;
        const dy = box.y1 - entry.y;
        const width = box.x2 - box.x1;
        const height = box.y2 - box.y1;
        const resized = Math.abs(width - entry.width) > 0.5 || Math.abs(height - entry.height) > 0.5;
        [entry.x, entry.y, entry.width, entry.height] = [box.x1, box.y1, width, height];
        if (resized) {
            // a tile, maximize or restore: a jump, not a drag
            entry.effect?.windowResized(width, height);
            return;
        }
        if (!dx && !dy)
            return;
        if (!entry.effect) {
            if (!entry.grab)
                return;
            entry.effect = new WobblyEffect(
                this._settings.get_int('fx-move-strength'), width, height, () => this.drop(actor));
            actor.add_effect_with_name(EFFECT_NAME, entry.effect);
            entry.effect.grab(...entry.grab);
            this._hooks.before(actor);
        }
        entry.effect.windowMoved(dx, dy);
    }
}
