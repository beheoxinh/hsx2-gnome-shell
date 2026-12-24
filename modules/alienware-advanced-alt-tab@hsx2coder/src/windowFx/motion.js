import Clutter from 'gi://Clutter';

/** What the move effects share, see moveEffects.js: the timeline and the layer. */
export class Motion {
    constructor(actor, {onSettled}) {
        this.actor = actor;
        this.held = true;
        this._onSettled = onSettled;
        this._timeline = null;
        this._layer = null;
        actor.connectObject('destroy', () => this._end(), this);
    }

    /** an actor under the window, in the coordinates of the window's parent */
    get layer() {
        this._layer ??= new Clutter.Actor();
        return this._layer;
    }

    restack() {
        const parent = this.actor.get_parent();
        if (!this._layer || !parent)
            return;
        if (this._layer.get_parent() !== parent) {
            this._layer.get_parent()?.remove_child(this._layer);
            parent.add_child(this._layer);
            // a drag starts in the middle of a layout, which is over before it
            // comes to a new actor: Clutter would warn about each one in it
            this._layer.allocate_preferred_size(0, 0);
        }
        if (this._layer.get_next_sibling() !== this.actor)
            parent.set_child_below_sibling(this._layer, this.actor);
    }

    grab() {
        this.held = true;
    }

    release() {
        this.held = false;
        // may be at rest already: the first tick then ends it
        this.run();
    }

    remove() {
        this.actor.disconnectObject(this);
        this._end();
    }

    _end() {
        this._halt();
        this._layer?.destroy();
        this._layer = null;
    }

    run() {
        if (this._timeline)
            return;
        this._timeline = new Clutter.Timeline({actor: this.actor, duration: 1000, repeat_count: -1});
        this._timeline.connect('new-frame', timeline => this._tick(timeline.get_delta() / 1000));
        this._timeline.start();
    }

    _halt() {
        const timeline = this._timeline;
        this._timeline = null;
        timeline?.stop();
    }

    _tick(seconds) {
        // advance() of the subclass draws the next frame and says when nothing moves
        if (!this._timeline || !this.advance(seconds))
            return;
        this._halt();
        if (!this.held)
            this._onSettled();
    }
}
