/**
 * Shader effects on a window actor. `progress` is a GObject property, so an
 * ordinary actor transition drives it: a uniform or two are written per frame
 * and everything else happens on the GPU.
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import {PROGRAMS, extraUniforms, programOf} from './glsl.js';
import {planeUniforms} from './plane.js';
import {borrowTexture, returnTexture} from './textures.js';

// clutter_actor_box_enlarge_for_effects() adds 3 px to an offscreen texture,
// at least one of them on the left and top
const TEXTURE_EXTRA = 3;
const TEXTURE_OFFSET = 2;

/** components of the uniforms that are arrays of vectors */
const VECTORS = {fx_layer: 4, fx_plane: 3};

/**
 * Makes room around the window for particles. An offscreen effect sizes its
 * texture by the paint volume of the effects before it, so this one goes
 * first and draws nothing itself.
 */
const RoomEffect = GObject.registerClass(
class HsxFxRoomEffect extends Clutter.Effect {
    constructor(width, height, pad) {
        super();
        this._box = new Clutter.ActorBox({x1: -pad, y1: -pad, x2: width + pad, y2: height + pad});
    }

    vfunc_modify_paint_volume(volume) {
        volume.union_box(this._box);
        return true;
    }
});

const ShaderEffect = GObject.registerClass({
    GTypeFlags: GObject.TypeFlags.ABSTRACT,
    Properties: {
        'progress': GObject.ParamSpec.double(
            'progress', null, null, GObject.ParamFlags.READWRITE, 0, 1, 0),
    },
}, class HsxFxShaderEffect extends Shell.GLSLEffect {
    get progress() {
        return this._progress ?? 0;
    }

    set progress(value) {
        if (this._progress === value)
            return;
        this._progress = value;
        this.show({fx_progress: [value], ...this._uniformsAt?.(value)});
    }

    vfunc_create_texture(context, width, height) {
        return borrowTexture(this, context, width, height);
    }

    vfunc_set_actor(actor) {
        super.vfunc_set_actor(actor);
        if (!actor)
            returnTexture(this);
    }

    /**
     * @param {object} uniforms - name -> list of numbers
     * @param {Function|null} uniformsAt - from extraUniforms()
     */
    setup(uniforms, uniformsAt) {
        this._locations = new Map();
        this._uniformsAt = uniformsAt;
        this.show(uniforms);
    }

    /** draw the next frame with these uniforms, given as for setup() */
    show(uniforms) {
        for (const [name, list] of Object.entries(uniforms)) {
            if (!this._locations.has(name))
                this._locations.set(name, this.get_uniform_location(name));
            this.set_uniform_float(this._locations.get(name), VECTORS[name] ?? list.length, list);
        }
        this.queue_repaint();
    }
});

// Shell.GLSLEffect builds one pipeline per class: one class per program
const CLASSES = {};
for (const [name, program] of Object.entries(PROGRAMS)) {
    CLASSES[name] = GObject.registerClass({
        GTypeName: `HsxFxShader_${name}`,
    }, class extends ShaderEffect {
        vfunc_build_pipeline() {
            this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, program.declarations, program.code, true);
        }
    });
}

const textureSize = (width, height, pad) =>
    [width, height].map(v => Math.round(v + 2 * pad) + TEXTURE_EXTRA);

/**
 * @param {string} shader - `shader` of a catalog entry
 * @param {number} width - window actor width
 * @param {number} height - window actor height
 * @param {{grain: number, square: boolean, color: number[], direction: string, seed: number}} look
 *   - user options
 * @returns {{effect: Shell.GLSLEffect, room: Clutter.Effect|null}} add `room` first
 */
export function createShader(shader, width, height, {grain, square, color, direction, seed}) {
    const name = programOf(shader);
    const {pad} = PROGRAMS[name];
    const effect = new CLASSES[name]();
    const offset = pad + TEXTURE_OFFSET;
    const rect = [offset, offset, width, height];
    const {uniforms, uniformsAt} = extraUniforms(shader, rect, direction);
    effect.setup({
        fx_size: textureSize(width, height, pad),
        fx_rect: rect,
        fx_grain: [grain],
        fx_square: [square ? 1 : 0],
        fx_color: color,
        fx_seed: [seed],
        ...uniforms,
    }, uniformsAt);
    return {effect, room: pad ? new RoomEffect(width, height, pad) : null};
}

/**
 * The window as a plane that is turned by hand, for dragging.
 *
 * @returns {{effect: Shell.GLSLEffect, room: Clutter.Effect, pivot: Function, turn: Function}}
 *   add `room` first; pivot(tx, ty) is the point that stays, 0..1 in the
 *   window, turn(aroundX, aroundY) is in degrees
 */
export function createPlane(width, height) {
    const {pad} = PROGRAMS.plane;
    const offset = pad + TEXTURE_OFFSET;
    const effect = new CLASSES.plane();
    effect.setup({
        fx_size: textureSize(width, height, pad),
        ...planeUniforms(0, 0, [width, height]),
    }, null);
    return {
        effect,
        room: new RoomEffect(width, height, pad),
        pivot: (tx, ty) => effect.show({fx_pivot: [offset + tx * width, offset + ty * height]}),
        turn: (aroundX, aroundY) => effect.show(planeUniforms(aroundX, aroundY, [width, height])),
    };
}
