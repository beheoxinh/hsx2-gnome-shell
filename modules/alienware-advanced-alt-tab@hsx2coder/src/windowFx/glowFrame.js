/**
 * The focus glow as an actor: four corners and four edges around its own
 * allocation. Nothing is drawn over the inside, so a window costs the GPU a
 * thin border and not its whole area, and shows nothing through if it is
 * translucent.
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {cornerPicture, cornerSide, edgeDepth, edgePicture, reachOf, readLook} from './glow.js';

const FADE_IN = 220;
const FADE_OUT = 150;

function toContent(width, height, data) {
    const content = St.ImageContent.new_with_preferred_size(width, height);
    const context = global.stage.get_context().get_backend().get_cogl_context();
    content.set_bytes(context, new GLib.Bytes(data), Cogl.PixelFormat.RGBA_8888_PRE, width, height, 4 * width);
    return content;
}

function accentColor() {
    const [accent] = St.ThemeContext.get_for_stage(global.stage).get_accent_color();
    return [accent.red, accent.green, accent.blue].map(v => v / 255);
}

/**
 * The color of everything that shines: the glow and the effects made of light.
 *
 * @param {Gio.Settings} settings - Windows FX settings
 * @returns {number[]} red, green, blue, 0..1
 */
export const lightColor = settings => readLook(settings, accentColor()).color;

/** The textures of one look, made when first needed and shared by all frames. */
export class GlowTextures {
    /** @param {Gio.Settings} settings - Windows FX settings */
    constructor(settings) {
        this.look = readLook(settings, accentColor());
        this._made = new Map();
    }

    _get(key, make) {
        if (!this._made.has(key))
            this._made.set(key, make());
        return this._made.get(key);
    }

    corner(radius, scale) {
        return this._get(`${radius}/${scale}`, () => {
            const {width, height, data} = cornerPicture(this.look, radius, scale);
            return toContent(width, height, data);
        });
    }

    /** @returns {St.ImageContent[]} for the top and for the left edge */
    edges(scale) {
        return this._get(scale, () => {
            const {length, data} = edgePicture(this.look, scale);
            return [toContent(1, length, data), toContent(length, 1, data)];
        });
    }
}

export const GlowFrame = GObject.registerClass({
    GTypeName: 'HsxFxGlowFrame',
}, class GlowFrame extends Clutter.Actor {
    constructor() {
        super({opacity: 0});
        /** px the light goes beyond the allocation */
        this.reach = 0;
        // every picture is of the top left; the others are its mirror images
        const piece = (scale_x, scale_y) => {
            const actor = new Clutter.Actor({scale_x, scale_y});
            actor.set_pivot_point(0.5, 0.5);
            this.add_child(actor);
            return actor;
        };
        this._corners = [piece(1, 1), piece(-1, 1), piece(1, -1), piece(-1, -1)];
        this._edges = [piece(1, 1), piece(1, -1), piece(1, 1), piece(-1, 1)];
    }

    /**
     * @param {GlowTextures} textures
     * @param {number[]} radii - of the top and the bottom corners, px
     * @param {number} scale - screen pixels per px
     */
    dress(textures, radii, scale) {
        this.reach = reachOf(textures.look);
        this._sides = radii.map(radius => cornerSide(textures.look, radius, scale));
        this._depth = edgeDepth(textures.look, scale);
        this._corners.forEach((corner, i) => (corner.content = textures.corner(radii[i >> 1], scale)));
        const [horizontal, vertical] = textures.edges(scale);
        this._edges.forEach((edge, i) => (edge.content = i < 2 ? horizontal : vertical));
        this.queue_relayout();
    }

    fadeIn() {
        this._fade(255, FADE_IN);
    }

    fadeOut(onComplete = () => {}) {
        this._fade(0, FADE_OUT, onComplete);
    }

    _fade(opacity, duration, onComplete) {
        this.remove_all_transitions();
        this.ease({opacity, duration, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete});
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        if (!this._sides) {
            const zero = new Clutter.ActorBox({x1: 0, y1: 0, x2: 0, y2: 0});
            for (const actor of this._corners)
                actor.allocate(zero);
            for (const actor of this._edges)
                actor.allocate(zero);
            return;
        }
        const {reach, _depth: depth, _sides: [top, bottom]} = this;
        const right = box.get_width() + reach;
        const end = box.get_height() + reach;
        const put = (actor, x1, y1, x2, y2) => actor.allocate(new Clutter.ActorBox({
            x1, y1, x2: Math.max(x1, x2), y2: Math.max(y1, y2),
        }));
        const [topLeft, topRight, bottomLeft, bottomRight] = this._corners;
        put(topLeft, -reach, -reach, top - reach, top - reach);
        put(topRight, right - top, -reach, right, top - reach);
        put(bottomLeft, -reach, end - bottom, bottom - reach, end);
        put(bottomRight, right - bottom, end - bottom, right, end);
        const [above, below, left, rightEdge] = this._edges;
        put(above, top - reach, -reach, right - top, depth - reach);
        put(below, bottom - reach, end - depth, right - bottom, end);
        put(left, -reach, top - reach, depth - reach, end - bottom);
        put(rightEdge, right - depth, top - reach, right, end - bottom);
    }
});
