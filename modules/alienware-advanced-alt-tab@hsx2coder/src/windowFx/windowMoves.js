/**
 * Move effects on real windows: starts the chosen one from moveEffects.js on
 * the window that is being dragged.
 *
 * The effect is created on the first real move, so a click on a title bar
 * costs one signal handler and no offscreen rendering.
 */

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {pickEffect} from './catalog.js';
import {startMove} from './moveEffects.js';

const MOVE_OPS = [Meta.GrabOp.MOVING, Meta.GrabOp.MOVING_UNCONSTRAINED, Meta.GrabOp.KEYBOARD_MOVING];
/** @param {Meta.GrabOp} op */
export const isMove = op => MOVE_OPS.includes(op);

const share = (v, size) => Math.max(0, Math.min(1, v / size));

export class WindowMoves {
    /**
     * @param {Gio.Settings} settings - Windows FX settings
     * @param {{before: Function, after: Function, busy: Function}} hooks - called
     *   with the actor when it starts to bend, when any effect is over, and to
     *   ask whether another effect of ours has it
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
            'restacked', () => this._tracked.forEach(({effect}) => effect?.restack?.()),
            this);
        // GNOME is about to scale the window, and so may the effect
        global.window_manager.connectObject('size-change', (_wm, actor) => {
            const effect = this._tracked.get(actor)?.effect;
            if (effect && !effect.windowResized)
                this.drop(actor);
        }, this);
        // the overview draws clones of the windows: show them at rest
        Main.overview.connectObject('showing', () => this.dropAll(), this);
        // the next drag takes over an effect that has not come to rest yet,
        // which would then be the one from before the change
        this._settings.connectObject('changed', () => this.dropAll(), this);
    }

    stop() {
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._settings.disconnectObject(this);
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
            entry.effect.remove();
            this._hooks.after(actor);
        }
    }

    // Not in the middle of a layout: it may have come to the window by way of a
    // picture of the trail, which Clutter goes on with after the signal.
    _dropSoon(actor, entry) {
        global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            if (this._tracked.get(actor) === entry)
                this.drop(actor);
            return GLib.SOURCE_REMOVE;
        });
    }

    _begin(window, op) {
        // dash-to-panel emits this signal by hand with no window
        if (!window || !isMove(op) || window.fullscreen ||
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
        // "Move" in the window menu starts from outside of the window
        entry.grab = [share(px - entry.x, entry.width), share(py - entry.y, entry.height)];
        entry.effect?.grab(entry.grab);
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
            if (entry.effect?.windowResized)
                entry.effect.windowResized(width, height);
            else if (entry.effect)
                this._dropSoon(actor, entry);
            return;
        }
        if (!dx && !dy)
            return;
        if (!entry.effect) {
            const pick = pickEffect(this._settings, 'move');
            // it may still be on its way out of the maximized state for one:
            // both would scale it
            if (!entry.grab || !pick || this._hooks.busy(actor) ||
                actor.get_transition('scale-x') || actor.get_transition('scale-y'))
                return;
            entry.effect = startMove(pick.id, actor, {
                settings: this._settings,
                strength: this._settings.get_int('fx-move-strength'),
                options: pick.options,
                grab: entry.grab,
                margins: shadowMargins(actor.metaWindow),
                onSettled: () => this.drop(actor),
            });
            if (pick.effect.bends)
                this._hooks.before(actor);
        }
        entry.effect.windowMoved(dx, dy);
    }
}

/** what the window actor is larger than the visible window: left, top, right, bottom */
function shadowMargins(window) {
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    return [
        frame.x - buffer.x, frame.y - buffer.y,
        buffer.x + buffer.width - frame.x - frame.width, buffer.y + buffer.height - frame.y - frame.height,
    ];
}
