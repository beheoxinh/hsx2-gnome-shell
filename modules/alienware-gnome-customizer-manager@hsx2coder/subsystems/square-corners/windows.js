/**
 * Square windows for every app, whatever it is drawn with: the compositor
 * fills the round corners in. gtk.css only reaches GTK; Electron, Qt, Java
 * and the rest cut their own corners.
 *
 * Every window and menu gets a small patch over each corner, holding a clone
 * of the window there. Its shader finds in each frame whether the corner is
 * round and draws nothing if it is not. So there is no list of apps, and
 * nothing is measured beforehand (a window still drawing its first frames, or
 * in an opening animation, gives a wrong size that would stick). The window
 * itself is not redirected: at a fractional scale that blurs its text.
 *
 * The patches are children of the window actor, so thumbnails, animations and
 * screenshots have them too. A fullscreen or maximized window is left alone,
 * and so are the desktop and wallpaper windows. Those get no children at all:
 * Mutter scans a window out directly only if the top child of its actor is the
 * window's own surface, and a hidden patch counts as a child.
 *
 * A window hidden behind another one loses its patches: while a clone of a
 * window is mapped the compositor counts it as seen, and it goes on drawing
 * at full rate behind the others. They come back for the overview and the
 * window switcher, which show every window.
 */
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {onPreviews, previewing} from '../../../../lib/windowShape.js';

// every other window and menu gets patches
const SKIP = [Meta.WindowType.DESKTOP, Meta.WindowType.DOCK, Meta.WindowType.DND];
// the ones that hide what is under them
const SOLID = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG];
// px looked at from a corner; a rounder one is left as it is
const REACH = 24;
// of a patch, at most: half the window when that is less
const SIDE = REACH + 2;
const LEAST = 6;
// clutter_actor_box_enlarge_for_effects() adds 3 px to an offscreen texture,
// 2 of them on the left and top
const EXTRA = 3;
const OFFSET = 2;
// which way the window goes from each corner
const CORNERS = [[1, 1], [-1, 1], [1, -1], [-1, -1]];

// Positions are px from the corner into the window.
//
// A corner is round when its very tip is more see-through than the edge past
// it. Walking the two edges from the tip to where they turn solid gives t, and
// a circle of radius r crosses the first pixel row at t = r - sqrt(r - 0.25).
// What lies on or outside that circle (and 2.5 px inside, the app's own
// outline, and curves that are not quite circles) takes the colour of the pixel straight past it, towards the nearer
// edge: the two edges meet in a mitre. A square corner, a see-through window
// and a shape that is not solid within REACH px get nothing drawn over them.
const DECLARATIONS = `
uniform sampler2D sq_texture;
uniform vec2 sq_inward;
uniform float sq_side;

// where the window's corner is in the patch's texture
vec2 sqCorner() {
    return vec2(sq_inward.x > 0.0 ? ${OFFSET}.0 : ${OFFSET}.0 + sq_side,
        sq_inward.y > 0.0 ? ${OFFSET}.0 : ${OFFSET}.0 + sq_side);
}

vec4 sqPixel(vec2 d) {
    return texture2D(sq_texture, (sqCorner() + sq_inward * d) / (sq_side + ${EXTRA}.0));
}

// how far from the tip the edge along \`axis\` turns solid, -1 if it does not
float sqRun(vec2 axis, float solid) {
    vec2 across = vec2(0.5) - 0.5 * axis;
    float last = sqPixel(across + axis * 0.5).a;
    for (int i = 1; i <= ${REACH}; i++) {
        if (float(i) > sq_side - 2.0)
            break;
        float a = sqPixel(across + axis * (float(i) + 0.5)).a;
        if (a >= solid)
            return float(i) - 1.0 + (solid - last) / max(a - last, 0.001);
        last = a;
    }
    return -1.0;
}
`;

const CODE = `
vec2 d = (cogl_tex_coord_in[0].xy * (sq_side + ${EXTRA}.0) - sqCorner()) * sq_inward;
vec4 fill = vec4(0.0);
float far = sq_side - 1.0;
if (d.x >= 0.0 && d.y >= 0.0 && d.x < far && d.y < far) {
    float edge = min(sqPixel(vec2(far, 0.5)).a, sqPixel(vec2(0.5, far)).a);
    float solid = 0.7 * edge;
    if (edge > 0.1 && sqPixel(vec2(0.5)).a < solid) {
        float tx = sqRun(vec2(1.0, 0.0), solid);
        float ty = sqRun(vec2(0.0, 1.0), solid);
        if (tx >= 0.0 && ty >= 0.0) {
            float root = 0.5 + sqrt(0.5 * (tx + ty));
            float r = min(root * root + 0.25, far - 1.0);
            float side = ceil(r) + 1.0;
            if (d.x < side && d.y < side && distance(min(d, vec2(r)), vec2(r)) > r - 2.5)
                fill = sqPixel(d.x < d.y ? vec2(d.x, side) : vec2(side, d.y));
        }
    }
}
cogl_color_out = fill * cogl_color_in.a;
`;

const CornerEffect = GObject.registerClass({
    GTypeName: 'HsxSquareCornerEffect',
}, class CornerEffect extends Shell.GLSLEffect {
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, CODE, true);
    }
});

// A Clone takes the whole of what it clones as its paint volume, a clip on it
// ignored: then any damage anywhere in the window repaints all of the window.
// This one says it only covers its corner.
const CornerClone = GObject.registerClass({
    GTypeName: 'HsxSquareCornerClone',
}, class CornerClone extends Clutter.Clone {
    _init() {
        super._init();
        this.origin = new Graphene.Point3D();
        this.side = 0;
    }

    vfunc_get_paint_volume(volume) {
        volume.set_origin(this.origin);
        volume.set_width(this.side);
        volume.set_height(this.side);
        return true;
    }
});

function cornerPatch(inward) {
    const patch = new Clutter.Actor({name: 'hsxSquareCornerPatch', clip_to_allocation: true});
    patch.add_child(new CornerClone());
    const effect = new CornerEffect();
    effect.set_uniform_float(effect.get_uniform_location('sq_inward'), 2, inward);
    patch.add_effect(effect);
    return patch;
}

function resize(patch, side) {
    if (patch.width === side)
        return false;
    patch.set_size(side, side);
    const [effect] = patch.get_effects();
    effect.set_uniform_float(effect.get_uniform_location('sq_side'), 1, [side]);
    effect.queue_repaint();
    return true;
}

/** desktop icons and video wallpaper are windows too, known by their title */
const marked = window => Boolean(window.title?.startsWith('@!'));

function wanted(window) {
    return !window.fullscreen && !window.is_maximized() && !window.is_monitor_sized() &&
        !window.customJS_ding && !marked(window);
}

/** whether \`other\`, above, can hide \`window\` */
function canHide(other, window) {
    return other.is_on_all_workspaces() ||
        !window.is_on_all_workspaces() && other.get_workspace() === window.get_workspace();
}

export class SquareWindows {
    // Meta.Window -> {actor, patches, shown, covered}
    #windows = new Map();
    #coverId = 0;
    #unpreview = null;

    enable() {
        const cover = () => this.#queueCover();
        global.display.connectObject(
            'window-created', (_display, window) => this.#track(window),
            'restacked', cover,
            this);
        Main.overview.connectObject('showing', cover, 'hidden', cover, this);
        this.#unpreview = onPreviews(cover);
        for (const actor of global.get_window_actors())
            this.#track(actor.meta_window);
    }

    disable() {
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this.#unpreview?.();
        this.#unpreview = null;
        if (this.#coverId)
            global.compositor.get_laters().remove(this.#coverId);
        this.#coverId = 0;
        for (const [window, {actor, patches}] of this.#windows) {
            window.disconnectObject(this);
            actor.disconnectObject(this);
            patches.forEach(patch => {
                patch.first_child.disconnectObject(this);
                patch.destroy();
            });
        }
        this.#windows.clear();
    }

    #track(window) {
        const actor = window?.get_compositor_private();
        if (!actor || this.#windows.has(window) || SKIP.includes(window.window_type))
            return;
        const state = {actor, patches: CORNERS.map(cornerPatch), shown: false, covered: false,
            dirty: false, marked: marked(window)};
        this.#windows.set(window, state);
        for (const patch of state.patches) {
            const clone = patch.first_child;
            // Clutter clears the allocation flags when an actor maps and then
            // queues a relayout, setting them again. #show() could not allocate
            // while the window actor was unmapped; the clone maps last, so by
            // then both patch and clone can be allocated before the stage view
            // update warns.
            clone.connectObject('notify::mapped', () => {
                if (clone.mapped && patch.get_parent())
                    patch.allocate_preferred_size(patch.x, patch.y);
            }, this);
        }
        const sync = () => this.#sync(window);
        const cover = () => this.#queueCover();
        window.connectObject(
            'size-changed', sync,
            'notify::fullscreen', sync,
            // the mark may come late; other title changes (spinners) do not count
            'notify::title', () => {
                if (marked(window) !== state.marked) {
                    state.marked = !state.marked;
                    sync();
                }
            },
            'position-changed', cover,
            'notify::minimized', cover,
            'workspace-changed', cover,
            this);
        actor.connectObject(
            'first-frame', sync,
            'notify::size', sync,
            // the window's own picture may be replaced by a new actor
            'child-added', (_actor, child) => {
                if (state.patches.includes(child))
                    return;
                for (const patch of state.patches) {
                    if (patch.get_parent())
                        actor.set_child_above_sibling(patch, null);
                }
                sync();
            },
            // the patches go with it; until then they cover a closing window
            'destroy', () => {
                state.patches.forEach(patch => {
                    patch.first_child.disconnectObject(this);
                    if (!patch.get_parent())
                        patch.destroy();
                });
                window.disconnectObject(this);
                this.#windows.delete(window);
                cover();
            },
            this);
        sync();
    }

    #sync(window) {
        const state = this.#windows.get(window);
        if (!state)
            return;
        const {actor, patches} = state;
        const source = actor.get_children().find(child => !patches.includes(child));
        const frame = window.get_frame_rect();
        const side = Math.min(SIDE, Math.floor(Math.min(frame.width, frame.height) / 2));
        state.shown = Boolean(source) && side >= LEAST && wanted(window);
        let changed = false;
        if (state.shown) {
            const buffer = window.get_buffer_rect();
            patches.forEach((patch, i) => {
                const [inwardX, inwardY] = CORNERS[i];
                const x = frame.x - buffer.x + (inwardX > 0 ? 0 : frame.width - side);
                const y = frame.y - buffer.y + (inwardY > 0 ? 0 : frame.height - side);
                if (resize(patch, side))
                    changed = true;
                // Only what changed is set: every setter marks the window's subtree as needing an
                // allocation, and a resize syncs several times a frame, so the Shell would
                // warn "needs an allocation" for each of the four patches on each step.
                if (patch.x !== x || patch.y !== y) {
                    patch.set_position(x, y);
                    changed = true;
                }
                const clone = patch.first_child;
                if (clone.source !== source) {
                    clone.source = source;
                    changed = true;
                }
                clone.origin.x = x - source.x;
                clone.origin.y = y - source.y;
                if (clone.side !== side) {
                    clone.side = side;
                    // the paint volume is cached until a new layout
                    clone.queue_relayout();
                    changed = true;
                }
                if (clone.x !== source.x - x || clone.y !== source.y - y) {
                    clone.set_position(source.x - x, source.y - y);
                    changed = true;
                }
            });
        }
        state.dirty ||= changed;
        this.#show(state);
        this.#queueCover();
    }

    // on the window actor only while they draw
    #show(state) {
        const {actor, patches, shown, covered} = state;
        const on = shown && !covered;
        for (const patch of patches) {
            if (on && !patch.get_parent()) {
                actor.add_child(patch);
                // #show() can run inside BEFORE_REDRAW or notify::size after
                // layout finished; allocate immediately so Clutter does not
                // warn "needs an allocation" on stage view updates.
                patch.allocate_preferred_size(patch.x, patch.y);
                state.dirty = true;
            } else if (!on && patch.get_parent()) {
                actor.remove_child(patch);
                state.dirty = true;
            }
        }
        if (!on || !state.dirty)
            return;
        // A setter in #sync() queues a relayout, and a patch attached while the
        // window actor was unmapped could not be allocated yet; once mapped,
        // allocate before the next stage view update checks the flags.
        let pending = false;
        for (const patch of patches) {
            if (patch.get_parent() && patch.mapped)
                patch.allocate_preferred_size(patch.x, patch.y);
            else if (patch.get_parent())
                pending = true;
        }
        state.dirty = pending;
    }

    // once a frame, however many windows moved
    #queueCover() {
        this.#coverId ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this.#coverId = 0;
            this.#cover();
            return GLib.SOURCE_REMOVE;
        });
    }

    #cover() {
        const all = Main.overview.visible || previewing();
        const above = [];
        const stacked = global.display.sort_windows_by_stacking([...this.#windows.keys()]);
        for (const window of stacked.reverse()) {
            const state = this.#windows.get(window);
            const frame = window.get_frame_rect();
            const covered = !all && above.some(other =>
                canHide(other, window) && other.get_frame_rect().contains_rect(frame));
            if (covered !== state.covered) {
                state.covered = covered;
                this.#show(state);
            }
            if (!window.minimized && SOLID.includes(window.window_type) && !marked(window))
                above.push(window);
        }
    }
}
