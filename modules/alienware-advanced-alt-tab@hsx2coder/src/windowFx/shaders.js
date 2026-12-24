/**
 * Shader effects on a window actor. `progress` is a GObject property, so an
 * ordinary actor transition drives it: a uniform or two are written per frame
 * and everything else happens on the GPU.
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import {PROGRAMS, SHADER_PROGRAM, createParticles} from './glsl.js';

// clutter_actor_box_enlarge_for_effects() adds 3 px to an offscreen texture,
// at least one of them on the left and top
const TEXTURE_EXTRA = 3;
const TEXTURE_OFFSET = 2;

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
        this._progressLocation ??= this.get_uniform_location('fx_progress');
        this.set_uniform_float(this._progressLocation, 1, [value]);
        if (this._layersAt)
            this._setLayers(this._layersAt(value));
        this.queue_repaint();
    }

    /**
     * @param {object} uniforms - name -> number or vector
     * @param {Function|null} layersAt - from createParticles()
     */
    setup({fx_layer: layers, ...uniforms}, layersAt) {
        for (const [name, value] of Object.entries(uniforms)) {
            const list = Array.isArray(value) ? value : [value];
            this.set_uniform_float(this.get_uniform_location(name), list.length, list);
        }
        if (layers)
            this._setLayers(layers);
        this._layersAt = layersAt;
    }

    /** an array of vec4 */
    _setLayers(layers) {
        this._layerLocation ??= this.get_uniform_location('fx_layer');
        this.set_uniform_float(this._layerLocation, 4, layers);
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

/**
 * @param {string} shader - `shader` of a catalog entry
 * @param {number} width - window actor width
 * @param {number} height - window actor height
 * @param {{grain: number, direction: string, seed: number}} look - user options
 * @returns {{effect: Shell.GLSLEffect, room: Clutter.Effect|null}} add `room` first
 */
export function createShader(shader, width, height, {grain, direction, seed}) {
    const name = SHADER_PROGRAM[shader];
    const {pad} = PROGRAMS[name];
    const effect = new CLASSES[name]();
    const offset = pad + TEXTURE_OFFSET;
    const rect = [offset, offset, width, height];
    const particles = createParticles(shader, rect, direction);
    effect.setup({
        fx_size: [
            Math.round(width + 2 * pad) + TEXTURE_EXTRA,
            Math.round(height + 2 * pad) + TEXTURE_EXTRA,
        ],
        fx_rect: rect,
        fx_grain: grain,
        fx_seed: seed,
        ...particles?.uniforms,
    }, particles?.layersAt ?? null);
    return {effect, room: pad ? new RoomEffect(width, height, pad) : null};
}
