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
            if (d.x < side && d.y < side && distance(min(d, vec2(r)), vec2(r)) > r - 2.5) {
                fill = sqPixel(d.x < d.y ? vec2(d.x, side) : vec2(side, d.y));
                // a see-through window: only what its own edge lacks, or the two add up
                if (fill.a < 0.99) {
                    float own = sqPixel(d).a;
                    fill *= max(fill.a - own, 0.0) / max(fill.a * (1.0 - own), 0.001);
                }
            }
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

// Mutter lays out nothing on a hidden window, but GNOME may still paint one
// (the picture for its maximize effect). So a patch is see-through, which is
// not painted at all, until it has a place.
function cornerPatch(inward) {
    const patch = new Clutter.Actor({name: 'hsxSquareCornerPatch', clip_to_allocation: true, opacity: 0});
    patch.connect('notify::allocation', self => {
        self.opacity = 255;
    });
    patch.add_child(new CornerClone());
    const effect = new CornerEffect();
    effect.set_uniform_float(effect.get_uniform_location('sq_inward'), 2, inward);
    patch.add_effect(effect);
    return patch;
}

function resize(patch, side) {
    if (patch.width === side)
        return;
    patch.set_size(side, side);
    const [effect] = patch.get_effects();
    effect.set_uniform_float(effect.get_uniform_location('sq_side'), 1, [side]);
    effect.queue_repaint();
}

// Mutter's own actor for what the app draws. A window actor has others: a black
// background under a fullscreen window, GNOME's "not responding" dialog and the
// preview of an effect over it.
const isSurface = child => child.constructor.$gtype.name.startsWith('MetaSurface');

/** desktop icons and video wallpaper are windows too, known by their title */
const marked = window => Boolean(window.title?.startsWith('@!'));

function wanted(window) {
    return !window.fullscreen && !window.is_maximized() && !window.is_monitor_sized() &&
        !window.customJS_ding && !marked(window);
}

/** whether `other`, above, can hide `window` */
function canHide(other, window) {
    return other.is_on_all_workspaces() ||
        !window.is_on_all_workspaces() && other.get_workspace() === window.get_workspace();
}

/** how much of that corner of `frame` lies under `rect`, in px */
function overCorner(rect, frame, [inwardX, inwardY]) {
    const x = inwardX > 0 ? frame.x : frame.x + frame.width - SIDE;
    const y = inwardY > 0 ? frame.y : frame.y + frame.height - SIDE;
    const width = Math.min(rect.x + rect.width, x + SIDE) - Math.max(rect.x, x);
    const height = Math.min(rect.y + rect.height, y + SIDE) - Math.max(rect.y, y);
    return Math.max(width, 0) * Math.max(height, 0);
}

export class SquareWindows {
    // Meta.Window -> {actor, source, patches, shown, covered, hidden, marked}
    #windows = new Map();
    // windows whose corners may have moved
    #dirty = new Set();
    #laterId = 0;
    #unpreview = null;

    enable() {
        const cover = () => this.#queue();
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
        if (this.#laterId)
            global.compositor.get_laters().remove(this.#laterId);
        this.#laterId = 0;
        this.#dirty.clear();
        for (const [window, {actor, patches}] of this.#windows) {
            window.disconnectObject(this);
            actor.disconnectObject(this);
            patches.forEach(patch => patch.destroy());
        }
        this.#windows.clear();
    }

    #track(window) {
        const actor = window?.get_compositor_private();
        if (!actor || this.#windows.has(window) || SKIP.includes(window.window_type))
            return;
        const state = {actor, source: null, patches: CORNERS.map(cornerPatch), shown: false, covered: false,
            hidden: CORNERS.map(() => 0), marked: marked(window)};
        this.#windows.set(window, state);
        const sync = () => this.#queue(window);
        const cover = () => this.#queue();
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
            // its animation has hidden more than the window does now, of any window
            'effects-completed', () => this.#windows.forEach((_state, other) => this.#queue(other)),
            // the window's own picture may be replaced by a new actor
            'child-added', (_actor, child) => {
                if (!state.patches.includes(child))
                    sync();
            },
            // the patches go with it; until then they cover a closing window
            'destroy', () => {
                state.patches.filter(patch => !patch.get_parent()).forEach(patch => patch.destroy());
                window.disconnectObject(this);
                this.#windows.delete(window);
                this.#dirty.delete(window);
                cover();
            },
            this);
        sync();
    }

    // Touching a patch makes the window actor need a new layout. 'notify::size'
    // comes in the middle of one, and Mutter warns about an actor that needs
    // another right after it. So the signals only say that something changed,
    // and it is all done in one go before the next layout.
    #queue(window = null) {
        if (window)
            this.#dirty.add(window);
        this.#laterId ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this.#laterId = 0;
            this.#update();
            return GLib.SOURCE_REMOVE;
        });
    }

    #update() {
        const all = Main.overview.visible || previewing();
        // [window, frame] of all that may hide a corner; `above` may hide a window
        const over = [];
        const above = [];
        const stacked = global.display.sort_windows_by_stacking([...this.#windows.keys()]);
        for (const window of stacked.reverse()) {
            const state = this.#windows.get(window);
            const frame = window.get_frame_rect();
            const covered = !all && above.some(other =>
                canHide(other, window) && other.get_frame_rect().contains_rect(frame));
            const dirty = this.#dirty.has(window);
            const changed = dirty || covered !== state.covered;
            if (dirty)
                this.#place(window, state, frame);
            if (changed) {
                state.covered = covered;
                this.#show(state);
            }
            // Mutter leaves out of a surface what a window above hides, in the
            // clone too, and the effect keeps that picture. So a corner is drawn
            // anew when less of it is hidden. Not at each move: four pictures a
            // window in every frame take as long as all the rest of it.
            const {x, y, width, height} = frame;
            const rect = {x, y, width, height};
            if (state.shown && !covered) {
                state.patches.forEach((patch, i) => {
                    let hidden = 0;
                    for (const [other, its] of all ? [] : over) {
                        const part = overCorner(its, rect, CORNERS[i]);
                        if (part && canHide(other, window))
                            hidden += part;
                    }
                    if (changed || hidden < state.hidden[i])
                        patch.queue_redraw();
                    state.hidden[i] = hidden;
                });
            }
            if (window.minimized || marked(window))
                continue;
            over.push([window, rect]);
            if (SOLID.includes(window.window_type))
                above.push(window);
        }
        this.#dirty.clear();
    }

    #place(window, state, frame) {
        const {actor, patches} = state;
        const source = state.source = actor.get_children().find(isSurface) ?? null;
        const side = Math.min(SIDE, Math.floor(Math.min(frame.width, frame.height) / 2));
        state.shown = Boolean(source) && side >= LEAST && wanted(window);
        if (!state.shown)
            return;
        const buffer = window.get_buffer_rect();
        patches.forEach((patch, i) => {
            const [inwardX, inwardY] = CORNERS[i];
            const x = frame.x - buffer.x + (inwardX > 0 ? 0 : frame.width - side);
            const y = frame.y - buffer.y + (inwardY > 0 ? 0 : frame.height - side);
            resize(patch, side);
            patch.set_position(x, y);
            const clone = patch.first_child;
            // queues a layout even for the source that is there
            if (clone.source !== source)
                clone.source = source;
            clone.origin.x = x - source.x;
            clone.origin.y = y - source.y;
            if (clone.side !== side) {
                clone.side = side;
                // the paint volume is cached until a new layout
                clone.queue_relayout();
            }
            clone.set_position(source.x - x, source.y - y);
        });
    }

    // on the window actor only while they draw, and then right above its surface
    #show({actor, source, patches, shown, covered}) {
        if (!shown || covered) {
            for (const patch of patches.filter(p => p.get_parent())) {
                actor.remove_child(patch);
                patch.opacity = 0;
            }
        } else if (!patches.includes(source.get_next_sibling())) {
            for (const patch of patches) {
                if (patch.get_parent())
                    actor.set_child_above_sibling(patch, source);
                else
                    actor.insert_child_above(patch, source);
            }
            // Mutter asks for this only on a window that is mapped or cloned;
            // the next clone of a hidden one has to give the patches a place.
            actor.queue_relayout();
        }
    }
}
