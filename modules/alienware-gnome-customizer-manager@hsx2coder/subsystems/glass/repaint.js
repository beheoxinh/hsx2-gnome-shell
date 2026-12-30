/**
 * A background blur samples all of its popup from the frame being drawn. When
 * only a part of it is redrawn, the rest of the buffer still holds the last
 * frame, popup included, and the redrawn part comes out wrong: a hard-edged
 * patch over whatever moves behind. So a window changing under a popup on
 * screen redraws the whole popup, in that same frame.
 *
 * No window is followed while no glass popup is on screen.
 */
import Meta from 'gi://Meta';

const groups = () => [global.window_group, global.top_window_group];

export class BlurRepaint {
    #boxes = new Set(); // widgets with a blur
    #shown = new Set(); // those on screen
    #watching = false;

    follow(box) {
        this.#boxes.add(box);
        box.connectObject('notify::mapped', () => this.#toggle(box), this);
        this.#toggle(box);
    }

    forget(box) {
        if (!this.#boxes.delete(box))
            return;
        box.disconnectObject(this);
        this.#shown.delete(box);
        this.#watch(this.#shown.size > 0);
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
            if (box.get_paint_opacity() && window.intersection(box.get_transformed_extents())[0])
                box.queue_redraw();
        }
    }
}
