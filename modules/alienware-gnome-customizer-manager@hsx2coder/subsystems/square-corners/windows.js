/**
 * Square windows for every app, whatever it is drawn with: the compositor
 * fills the round corners in. gtk.css only reaches GTK; Electron, Qt, Java
 * and the rest cut their own corners.
 *
 * Each window is measured, and only one whose corners really are round gets a
 * shader, so a square window costs nothing. A fullscreen or maximized window
 * is left alone.
 */
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {shapeChanged} from '../../../../lib/windowShape.js';
import {measureCorners} from '../../../alienware-advanced-alt-tab@hsx2coder/src/windowFx/windowCorners.js';

const TYPES = [
    Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY,
];
// a window draws its first frames and its new size in its own time
const SETTLE_MS = 400;
// clutter_actor_box_enlarge_for_effects() adds 3 px to an offscreen texture,
// 2 of them on the left and top
const EXTRA = 3;
const OFFSET = 2;

// p is in logical px of the texture, `sq_rect` the window as x1 y1 x2 y2.
// In a corner, what lies on or outside the round part takes the colour of the
// pixel straight past it, towards the nearer edge: the two edges meet in a
// mitre, and the app's own round outline goes with it. r - 1 is the middle of
// the arc, and up to 2 px inside it counts as outline.
const DECLARATIONS = `
uniform sampler2D sq_texture;
uniform vec2 sq_size;
uniform vec4 sq_rect;
uniform vec2 sq_radius;
`;

const CODE = `
vec2 uv = cogl_tex_coord_in[0].xy;
vec2 p = uv * sq_size;
vec4 color = texture2D(sq_texture, uv);
vec2 middle = 0.5 * (sq_rect.xy + sq_rect.zw);
bool top = p.y < middle.y;
float r = top ? sq_radius.x : sq_radius.y;
vec2 d = min(p - sq_rect.xy, sq_rect.zw - p);
if (d.x >= 0.0 && d.y >= 0.0 && d.x < r && d.y < r && distance(d, vec2(r - 1.0)) > r - 3.0) {
    vec2 q = p;
    if (d.x < d.y)
        q.y = top ? sq_rect.y + r : sq_rect.w - r;
    else
        q.x = p.x < middle.x ? sq_rect.x + r : sq_rect.z - r;
    color = texture2D(sq_texture, q / sq_size);
}
cogl_color_out = color * cogl_color_in.a;
`;

const FillEffect = GObject.registerClass({
    GTypeName: 'HsxSquareWindowEffect',
}, class FillEffect extends Shell.GLSLEffect {
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, CODE, true);
    }

    /**
     * @param {number[]} size - of the actor, width and height
     * @param {number[]} frame - the window in it: x, y, width, height
     * @param {number[]} radii - of the top and the bottom corners, px
     */
    fit([width, height], [x, y, w, h], radii) {
        const uniforms = {
            sq_size: [width + EXTRA, height + EXTRA],
            sq_rect: [x + OFFSET, y + OFFSET, x + OFFSET + w, y + OFFSET + h],
            // one px past the soft edge of the round part
            sq_radius: radii.map(radius => radius > 0 ? Math.ceil(radius) + 1 : 0),
        };
        for (const [name, list] of Object.entries(uniforms))
            this.set_uniform_float(this.get_uniform_location(name), list.length, list);
        this.queue_repaint();
    }
});

export class SquareWindows {
    // Meta.Window -> {actor, target, timer, effect, radii}
    #windows = new Map();

    enable() {
        global.display.connectObject('window-created',
            (_display, window) => this.#track(window), this);
        for (const actor of global.get_window_actors())
            this.#track(actor.meta_window);
    }

    disable() {
        global.display.disconnectObject(this);
        for (const window of [...this.#windows.keys()])
            this.#forget(window);
    }

    #track(window) {
        const actor = window?.get_compositor_private();
        if (!actor || this.#windows.has(window) || !TYPES.includes(window.window_type))
            return;
        // an X11 window actor also draws the shadow: leave that out
        const target = window.get_client_type() === Meta.WindowClientType.X11
            ? actor.get_first_child() ?? actor : actor;
        this.#windows.set(window, {actor, target, timer: 0, effect: null, radii: null});
        window.connectObject(
            'size-changed', () => this.#changed(window),
            'notify::fullscreen', () => this.#changed(window),
            'unmanaging', () => this.#forget(window),
            this);
        actor.connectObject(
            'first-frame', () => this.#later(window),
            'notify::visible', () => this.#later(window),
            'notify::size', () => this.#fit(window),
            'destroy', () => this.#forget(window),
            this);
        this.#later(window);
    }

    #forget(window) {
        const state = this.#windows.get(window);
        if (!state)
            return;
        this.#windows.delete(window);
        if (state.timer)
            GLib.source_remove(state.timer);
        this.#drop(window, state);
        window.disconnectObject(this);
        state.actor.disconnectObject(this);
    }

    #changed(window) {
        const state = this.#windows.get(window);
        if (!state)
            return;
        if (window.fullscreen || window.is_maximized())
            this.#drop(window, state);
        else
            this.#fit(window);
        this.#later(window);
    }

    #later(window) {
        const state = this.#windows.get(window);
        if (!state)
            return;
        if (state.timer)
            GLib.source_remove(state.timer);
        state.timer = GLib.timeout_add(GLib.PRIORITY_LOW, SETTLE_MS, () => {
            state.timer = 0;
            this.#measure(window).catch(e => logError(e, '[GCM] square windows'));
            return GLib.SOURCE_REMOVE;
        });
    }

    async #measure(window) {
        const state = this.#windows.get(window);
        // customJS_ding: the desktop's own windows and the hidden video ones.
        // Asked here, as the mark comes after the window does.
        if (!state?.actor.mapped || window.customJS_ding || window.fullscreen || window.is_maximized())
            return;
        // the picture is taken before the first await, so without our shader
        state.effect?.set_enabled(false);
        const pending = measureCorners(state.actor);
        state.effect?.set_enabled(true);
        const measured = await pending;
        // forgotten meanwhile, or a corner that says nothing: keep what was
        if (this.#windows.get(window) !== state || measured.every(radius => radius === null))
            return;
        state.radii = measured.map(radius => radius ?? 0);
        if (Math.max(...state.radii) < 1) {
            this.#drop(window, state);
            return;
        }
        if (state.effect) {
            this.#fit(window);
            return;
        }
        state.effect = new FillEffect();
        state.target.add_effect(state.effect);
        this.#fit(window);
        shapeChanged(window);
    }

    #fit(window) {
        const state = this.#windows.get(window);
        if (!state?.effect)
            return;
        const buffer = window.get_buffer_rect();
        const frame = window.get_frame_rect();
        state.effect.fit(state.target.get_size(),
            [frame.x - buffer.x, frame.y - buffer.y, frame.width, frame.height], state.radii);
    }

    #drop(window, state) {
        if (!state.effect)
            return;
        state.target.remove_effect(state.effect);
        state.effect = null;
        shapeChanged(window);
    }
}
