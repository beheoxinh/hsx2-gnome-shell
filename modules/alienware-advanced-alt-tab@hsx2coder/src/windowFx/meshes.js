/**
 * The two mesh effects: MagicLampEffect (driven by its `progress` property,
 * so an ordinary actor transition runs it) and WobblyEffect (driven by its own
 * timeline, which stops as soon as the window is at rest).
 *
 * deform_vertex() runs once per mesh point per frame, in JS. The meshes are
 * therefore as small as the shape allows.
 */

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';

import {createLamp} from './lamp.js';
import {borrowTexture, returnTexture} from './textures.js';
import {WobbleModel} from './wobble.js';

// rows follow the bend, columns only the straight cut across it
const LAMP_TILES_ALONG = 32;
const LAMP_TILES_ACROSS = 2;
const WOBBLE_TILES = 8;

export const MagicLampEffect = GObject.registerClass({
    GTypeName: 'HsxFxMagicLamp',
    Properties: {
        'progress': GObject.ParamSpec.double(
            'progress', null, null, GObject.ParamFlags.READWRITE, 0, 1, 0),
    },
}, class MagicLampEffect extends Clutter.DeformEffect {
    /**
     * @param {object} win - window actor rectangle, stage px
     * @param {object} icon - icon rectangle, stage px
     * @param {string} side - from lampSide()
     * @param {number} bend - percent of the time in which it bends
     */
    constructor(win, icon, side, bend) {
        super();
        this._width = win.width;
        this._height = win.height;
        this._lamp = createLamp(win, icon, side, bend / 100);
        this._point = [0, 0];
        // the redraw area: everything between the window and the icon
        this._box = new Clutter.ActorBox({
            x1: Math.min(0, icon.x - win.x),
            y1: Math.min(0, icon.y - win.y),
            x2: Math.max(win.width, icon.x + icon.width - win.x),
            y2: Math.max(win.height, icon.y + icon.height - win.y),
        });
        const vertical = side === 'bottom' || side === 'top';
        this.set_n_tiles(
            vertical ? LAMP_TILES_ACROSS : LAMP_TILES_ALONG,
            vertical ? LAMP_TILES_ALONG : LAMP_TILES_ACROSS);
    }

    get progress() {
        return this._progress ?? 0;
    }

    set progress(value) {
        if (this._progress === value)
            return;
        this._progress = value;
        this.invalidate();
    }

    vfunc_deform_vertex(width, height, vertex) {
        const point = this._point;
        this._lamp.at(this._progress, vertex.tx, vertex.ty, point);
        // the texture may be larger than the actor (monitor scale)
        vertex.x = point[0] * width / this._width;
        vertex.y = point[1] * height / this._height;
    }

    vfunc_create_texture(context, width, height) {
        return borrowTexture(this, context, width, height);
    }

    vfunc_set_actor(actor) {
        super.vfunc_set_actor(actor);
        if (!actor)
            returnTexture(this);
    }

    vfunc_modify_paint_volume(volume) {
        volume.union_box(this._box);
        return true;
    }
});

export const WobblyEffect = GObject.registerClass({
    GTypeName: 'HsxFxWobbly',
}, class WobblyEffect extends Clutter.DeformEffect {
    /**
     * @param {{stiffness: number, damping: number, reach: number}} options -
     *   percent; `reach` is how far a point may trail behind, of the shorter side
     * @param {number} width - window actor size
     * @param {number} height - window actor size
     * @param {Function} onSettled - called at rest once released
     */
    constructor(options, width, height, onSettled) {
        super();
        this._width = width;
        this._height = height;
        this._model = new WobbleModel(options, options.reach / 100 * Math.min(width, height));
        this._box = new Clutter.ActorBox();
        this._mesh = new Float64Array(2 * (WOBBLE_TILES + 1) ** 2);
        this._meshStale = true;
        this._onSettled = onSettled;
        this._held = false;
        this._timeline = null;
        this._updateBox();
        this.set_n_tiles(WOBBLE_TILES, WOBBLE_TILES);
    }

    /** the redraw area: the window plus how far it swings right now */
    _updateBox() {
        const [x, y] = this._model.reach();
        this._box.x1 = -x;
        this._box.y1 = -y;
        this._box.x2 = this._width + x;
        this._box.y2 = this._height + y;
    }

    grab(tx, ty) {
        this._held = true;
        this._model.grab(tx, ty);
    }

    release() {
        this._held = false;
        this._model.release();
        // may already be at rest: the first tick then ends it
        this._run();
    }

    windowMoved(dx, dy) {
        this._model.windowMoved(dx, dy);
        this._changed();
        this._run();
    }

    windowResized(width, height) {
        this._width = width;
        this._height = height;
        this._changed();
    }

    _changed() {
        this._meshStale = true;
        this._updateBox();
        this.invalidate();
    }

    _run() {
        const actor = this.get_actor();
        if (this._timeline || !actor)
            return;
        this._timeline = new Clutter.Timeline({actor, duration: 1000, repeat_count: -1});
        this._timeline.connect('new-frame', timeline => this._tick(timeline.get_delta()));
        this._timeline.start();
    }

    _halt() {
        const timeline = this._timeline;
        this._timeline = null;
        timeline?.stop();
    }

    _tick(msecs) {
        if (!this._timeline)
            return;
        this._model.advance(msecs / 1000);
        if (this._model.settled) {
            this._model.settle();
            this._halt();
            this._changed();
            if (!this._held)
                this._onSettled();
            return;
        }
        this._changed();
    }

    vfunc_set_actor(actor) {
        // also the way out when the window goes away
        if (!actor)
            this._halt();
        super.vfunc_set_actor(actor);
        if (!actor)
            returnTexture(this);
    }

    vfunc_create_texture(context, width, height) {
        return borrowTexture(this, context, width, height);
    }

    vfunc_deform_vertex(width, height, vertex) {
        if (this._meshStale) {
            this._meshStale = false;
            this._model.mesh(WOBBLE_TILES, this._mesh);
        }
        const i = 2 * (Math.round(vertex.ty * WOBBLE_TILES) * (WOBBLE_TILES + 1) +
            Math.round(vertex.tx * WOBBLE_TILES));
        vertex.x += this._mesh[i] * width / this._width;
        vertex.y += this._mesh[i + 1] * height / this._height;
    }

    vfunc_modify_paint_volume(volume) {
        volume.union_box(this._box);
        return true;
    }
});
