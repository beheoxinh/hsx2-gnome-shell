/**
 * Sparks behind a dragged window: one actor that paints all of them with a
 * few calls. They are ordered by brightness, because one paint node has one
 * opacity for all its rectangles.
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';

import {lightColor} from './glowFrame.js';
import {Motion} from './motion.js';
import {Sparks} from './moveModels.js';

const PICTURE = 48;
const LEVELS = 8;

/** a bright middle and a soft light around it, premultiplied RGBA */
function sparkPicture(color, square) {
    const data = new Uint8Array(4 * PICTURE * PICTURE);
    for (let y = 0; y < PICTURE; y++) {
        for (let x = 0; x < PICTURE; x++) {
            const [dx, dy] = [x, y].map(v => Math.abs((v + 0.5) / PICTURE * 2 - 1));
            const far = square ? Math.max(dx, dy) : Math.hypot(dx, dy);
            const core = Math.max(0, Math.min(1, (0.5 - far) * PICTURE / 4));
            const light = 0.6 * Math.max(0, 1 - far) ** 2 * (1 - core);
            const at = 4 * (y * PICTURE + x);
            color.forEach((c, i) => (data[at + i] = 255 * ((c + (1 - c) * 0.55) * core + c * light)));
            data[at + 3] = 255 * (core + light);
        }
    }
    return data;
}

const SparkLayer = GObject.registerClass({
    GTypeName: 'HsxFxSparkLayer',
}, class SparkLayer extends Clutter.Actor {
    constructor(sparks, color, square) {
        // all over the stage: what is drawn anew is told frame by frame
        super({width: global.stage.width, height: global.stage.height});
        this._sparks = sparks;
        const context = global.stage.get_context().get_backend().get_cogl_context();
        this._texture = Cogl.Texture2D.new_from_data(
            context, PICTURE, PICTURE, Cogl.PixelFormat.RGBA_8888_PRE, 4 * PICTURE, sparkPicture(color, square));
        this._drawn = null;
    }

    /** redraw where sparks were and where they are now */
    update() {
        const now = this._sparks.bounds();
        const boxes = [this._drawn, now].filter(Boolean);
        this._drawn = now;
        if (!boxes.length)
            return;
        const x = Math.floor(Math.min(...boxes.map(b => b[0]))) - 1;
        const y = Math.floor(Math.min(...boxes.map(b => b[1]))) - 1;
        this.queue_redraw_with_clip(new Mtk.Rectangle({
            x, y,
            width: Math.ceil(Math.max(...boxes.map(b => b[2]))) + 1 - x,
            height: Math.ceil(Math.max(...boxes.map(b => b[3]))) + 1 - y,
        }));
    }

    vfunc_paint_node(root) {
        const nodes = [];
        const box = new Clutter.ActorBox();
        for (const {x, y, size, age} of this._sparks.live) {
            const level = Math.ceil((1 - age * age) * LEVELS);
            nodes[level] ??= this._node(level / LEVELS);
            const half = size * (1 - 0.6 * age) / 2;
            box.x1 = x - half;
            box.y1 = y - half;
            box.x2 = x + half;
            box.y2 = y + half;
            nodes[level].add_rectangle(box);
        }
        nodes.forEach(node => root.add_child(node));
    }

    _node(opacity) {
        const v = 255 * opacity * this.get_paint_opacity() / 255;
        return new Clutter.TextureNode(
            this._texture, new Cogl.Color({red: v, green: v, blue: v, alpha: v}),
            Clutter.ScalingFilter.LINEAR, Clutter.ScalingFilter.LINEAR);
    }
});

export class SparkMotion extends Motion {
    constructor(actor, env) {
        super(actor, env);
        const {settings, strength, margins} = env;
        this._margins = margins;
        // the light takes half of the picture
        const size = 10 + 2 * settings.get_int('fx-particle-size');
        this._sparks = new Sparks(strength, size);
        this._picture = new SparkLayer(
            this._sparks, lightColor(settings), settings.get_string('fx-particle-shape') === 'square');
        this.layer.add_child(this._picture);
        this.restack();
        this.grab(env.grab);
    }

    windowMoved(dx, dy) {
        const {x, y, width, height} = this.actor;
        const [left, top, right, bottom] = this._margins;
        this._sparks.windowMoved(
            {x: x + left, y: y + top, width: width - left - right, height: height - top - bottom}, dx, dy);
        this.run();
    }

    advance(seconds) {
        this._sparks.advance(seconds);
        this._picture.update();
        return this._sparks.live.length === 0;
    }
}
