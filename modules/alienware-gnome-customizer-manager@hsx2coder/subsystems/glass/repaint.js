/**
 * A background blur samples all of its popup from the frame being drawn. When
 * only a part of it is redrawn, the rest of the buffer still holds the last
 * frame, popup included, and the redrawn part comes out wrong: a patch over
 * whatever moves behind or around a button that was pointed at. So the whole
 * popup is redrawn:
 *  - in the same frame, when a window changes under it;
 *  - one frame later, when something in it changes. Only painting tells that
 *    (hover, its fade, a slider, a new line of text), hence the effect.
 *
 * No window is followed while no glass popup is on screen.
 */
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const EFFECT = 'hsx2-glass-watch';

/** Says when its actor is painted because of a change inside it. */
const ContentWatch = GObject.registerClass(
class HsxGlassContentWatch extends Clutter.Effect {
    whole = false; // the next paint is a redraw of everything, asked for here
    changed = null;

    vfunc_paint(node, context, flags) {
        if (this.whole)
            this.whole = false;
        else if (flags & Clutter.EffectPaintFlags.ACTOR_DIRTY)
            this.changed?.();
        super.vfunc_paint(node, context, flags);
    }
});

const groups = () => [global.window_group, global.top_window_group];

export class BlurRepaint {
    #boxes = new Set(); // widgets with a blur
    #shown = new Set(); // those on screen
    #watching = false;
    #asked = new Set(); // to be redrawn as a whole before the next frame
    #laterId = 0;

    follow(box) {
        this.#boxes.add(box);
        const watch = new ContentWatch();
        watch.changed = () => this.#ask(box);
        box.add_effect_with_name(EFFECT, watch);
        box.connectObject('notify::mapped', () => this.#toggle(box), this);
        this.#toggle(box);
    }

    /**
     * @param {boolean} [destroyed] the widget is going away and drops its effects
     *   itself: removing one then makes Clutter complain
     */
    forget(box, destroyed = false) {
        if (!this.#boxes.delete(box))
            return;
        box.disconnectObject(this);
        if (!destroyed)
            box.remove_effect_by_name(EFFECT);
        this.#shown.delete(box);
        this.#asked.delete(box);
        if (!this.#asked.size && this.#laterId) {
            global.compositor.get_laters().remove(this.#laterId);
            this.#laterId = 0;
        }
        this.#watch(this.#shown.size > 0);
    }

    // not from inside the paint itself
    #ask(box) {
        this.#asked.add(box);
        this.#laterId ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this.#laterId = 0;
            this.#asked.forEach(asked => this.#redraw(asked));
            this.#asked.clear();
            return false;
        });
    }

    #redraw(box) {
        const watch = box.get_effect(EFFECT);
        if (watch && box.mapped)
            watch.whole = true;
        box.queue_redraw();
    }

    #toggle(box) {
        if (box.mapped)
            this.#shown.add(box);
        else
            this.#shown.delete(box);
        this.#watch(this.#shown.size > 0);
    }

    #watch(on) {
        if (on === this.#watching)
            return;
        this.#watching = on;
        for (const group of groups()) {
            if (on) {
                group.connectObject('child-added', (_group, child) => this.#followWindow(child), this);
                group.get_children().forEach(child => this.#followWindow(child));
            } else {
                group.disconnectObject(this);
                group.get_children().forEach(child => child.disconnectObject(this));
            }
        }
    }

    // not get_window_actors(): the video wallpaper's window is not listed there
    #followWindow(actor) {
        if (actor instanceof Meta.WindowActor)
            actor.connectObject('damaged', () => this.#damaged(actor), this);
    }

    #damaged(actor) {
        const window = actor.get_transformed_extents();
        for (const box of this.#shown) {
            // windows are not drawn behind what is part of the overview
            if (!Main.layoutManager.overviewGroup.contains(box) && box.get_paint_opacity() &&
                window.intersection(box.get_transformed_extents())[0])
                this.#redraw(box);
        }
    }
}
