/**
 * Focus glow: a line and a soft light around the window that has the focus.
 *
 * The glow is an actor of its own right above the window, not a child of it:
 * Mutter leaves children out of the redraw area of X11 windows, and paints
 * them into the picture when the window is shared. A constraint and property
 * bindings make it follow the window in the same frame: position, size, and
 * what GNOME or our own effects do to scale and opacity. Effects that take the
 * window apart or bend it can not be followed, so the glow steps aside for
 * those (hold and release).
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {onShapeChanged, windowsAreSquare} from '../../../../lib/windowShape.js';
import {GlowFrame, GlowTextures} from './glowFrame.js';
import {measureCorners} from './windowCorners.js';

/** an app needs a moment to draw itself anew, and no effect should stutter */
const MEASURE_DELAY = 300;
/** how often to come back to a window that is still being animated */
const MEASURE_TRIES = 10;
/** until a window has been measured */
const USUAL_RADII = [12, 12];

const KEYS = ['fx-focus-color', 'fx-focus-size', 'fx-focus-line', 'fx-focus-strength'];
const TYPES = [
    Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY,
];
const FOLLOWED = [
    'visible', 'opacity', 'pivot-point', 'scale-x', 'scale-y',
    'translation-x', 'translation-y', 'rotation-angle-z',
];

/** a maximized or fullscreen window has no edge to light up */
function wanted(window) {
    return window && TYPES.includes(window.window_type) && !window.customJS_ding &&
        !window.is_fullscreen() && !window.is_maximized() && !window.is_monitor_sized();
}

/** no animation has it at another size or place than its window */
function atRest({scale_x, scale_y, translation_x, translation_y}) {
    return scale_x === 1 && scale_y === 1 && translation_x === 0 && translation_y === 0;
}

/** Covers the window actor exactly, with the glow on the visible frame in it. */
const Follower = GObject.registerClass({
    GTypeName: 'HsxFxGlowFollower',
}, class Follower extends Clutter.Actor {
    constructor(source) {
        super();
        this.source = source;
        this.window = source.metaWindow;
        this._clipKey = '';
        this.frame = new GlowFrame();
        this.add_child(this.frame);
        this.add_constraint(new Clutter.BindConstraint({source, coordinate: Clutter.BindCoordinate.ALL}));
        for (const name of FOLLOWED)
            source.bind_property(name, this, name, GObject.BindingFlags.SYNC_CREATE);
        source.connectObject('destroy', () => this.destroy(), this);
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const frame = this.window.get_frame_rect();
        const buffer = this.window.get_buffer_rect();
        const x1 = frame.x - buffer.x;
        const y1 = frame.y - buffer.y;
        this.frame.allocate(new Clutter.ActorBox({x1, y1, x2: x1 + frame.width, y2: y1 + frame.height}));
        this._keepOnMonitor(frame, buffer);
    }

    /** no light on the next monitor from a window that ends at the border */
    _keepOnMonitor(frame, buffer) {
        const {reach} = this.frame;
        const monitor = Main.layoutManager.monitors[this.window.get_monitor()];
        const leaves = (r, pad) => r.x - pad < monitor.x || r.y - pad < monitor.y ||
            r.x + r.width + pad > monitor.x + monitor.width || r.y + r.height + pad > monitor.y + monitor.height;
        if (monitor && leaves(frame, reach) && !leaves(frame, 0)) {
            const cx = monitor.x - buffer.x;
            const cy = monitor.y - buffer.y;
            const key = `${cx},${cy},${monitor.width},${monitor.height}`;
            if (key !== this._clipKey) {
                this._clipKey = key;
                this.set_clip(cx, cy, monitor.width, monitor.height);
            }
        } else if (this._clipKey || this.has_clip) {
            this._clipKey = '';
            this.remove_clip();
        }
    }

    stack() {
        const parent = this.source.get_parent();
        if (parent && parent === this.get_parent() && this.get_previous_sibling() !== this.source)
            parent.set_child_above_sibling(this, this.source);
    }
});

export class FocusGlow {
    /** @param {Gio.Settings} settings - Windows FX settings */
    constructor(settings) {
        this._settings = settings;
        this._textures = null;
        /** the one that is lit; the others in the set are fading out */
        this._current = null;
        this._followers = new Set();
        /** window actors under an effect that the glow can not follow */
        this._held = new Set();
        /** window -> radii of its top and bottom corners, and the size it had then */
        this._corners = new WeakMap();
        this._window = null;
        this._measureId = 0;
        this._measureGeneration = 0;
        this._unlisten = null;
        /** counts the changes of shape, to drop a measurement that one overtook */
        this._shapes = 0;
    }

    start() {
        this._textures = new GlowTextures(this._settings);
        global.display.connectObject(
            'notify::focus-window', () => this._focusChanged(),
            'restacked', () => this._followers.forEach(f => f.stack()),
            'window-entered-monitor', (_d, _monitor, window) => window === this._window && this._dress(),
            this);
        const repaint = () => {
            this._textures = new GlowTextures(this._settings);
            this._dress();
        };
        this._settings.connectObject(...KEYS.flatMap(key => [`changed::${key}`, repaint]), this);
        St.Settings.get().connectObject('notify::accent-color', repaint, this);
        Main.layoutManager.connectObject('monitors-changed', () => this._dress(), this);
        // corners filled in or given back: what was measured no longer holds
        this._unlisten = onShapeChanged(() => {
            this._shapes++;
            this._corners = new WeakMap();
            this._dress();
            if (this._current)
                this._measureSoon();
        });
        this._focusChanged();
    }

    stop() {
        this._unlisten?.();
        this._unlisten = null;
        global.display.disconnectObject(this);
        this._settings.disconnectObject(this);
        St.Settings.get().disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._watch(null);
        this._cancelMeasure();
        this._current = null;
        for (const follower of [...this._followers])
            follower.destroy();
        this._held.clear();
        this._textures = null;
    }

    /** the window is about to be taken apart or bent */
    hold(actor) {
        this._held.add(actor);
        if (this._current?.source === actor)
            this._current.frame.fadeOut();
    }

    /** the window is itself again, or gone */
    release(actor) {
        if (this._held.delete(actor) && this._current?.source === actor)
            this._light(this._current);
    }

    _focusChanged() {
        this._watch(global.display.focus_window);
        this._sync();
    }

    /** a window gains and loses its edges while it keeps the focus */
    _watch(window) {
        this._window?.disconnectObject(this);
        this._window = window;
        window?.connectObject(
            'size-changed', () => this._sync(),
            'notify::fullscreen', () => this._sync(),
            this);
    }

    _sync() {
        const actor = wanted(this._window) ? this._window.get_compositor_private() : null;
        if (this._current?.source === actor) {
            this._measureSoon();
            return;
        }
        const last = this._current;
        this._cancelMeasure();
        this._current = null;
        last?.frame.fadeOut(() => last !== this._current && last.destroy());
        if (!actor)
            return;
        const existing = [...this._followers].find(f => f.source === actor);
        if (existing) {
            this._current = existing;
            this._dress();
        } else {
            const followed = this._follow(actor);
            if (!followed)
                return;
            this._current = followed;
        }
        this._light(this._current);
    }

    _follow(actor) {
        const parent = actor.get_parent();
        if (!parent)
            return null;
        const follower = new Follower(actor);
        this._followers.add(follower);
        follower.connect('destroy', () => {
            this._followers.delete(follower);
            if (this._current === follower)
                this._current = null;
        });
        // Dress before inserting into the stage so GlowFrame already has its
        // corner/edge geometry and textures on its first allocation and map.
        this._dressFollower(follower);
        parent.insert_child_above(follower, actor);
        // Connected after insertion: _sync() lights the initial map right after
        // this returns, so this only handles later re-maps (overview, workspace, dock).
        follower.frame.connect('notify::mapped', () => {
            if (follower.frame.mapped && follower === this._current) {
                follower.frame.opacity = 0;
                this._light(follower);
            }
        });
        return follower;
    }

    _light(follower) {
        if (this._held.has(follower.source))
            return;
        follower.frame.fadeIn();
        this._measureSoon();
    }

    /** give the glow its look, for this window on this monitor */
    _dress() {
        if (this._current)
            this._dressFollower(this._current);
    }

    _dressFollower(follower) {
        if (!this._textures)
            return;
        const {window, frame} = follower;
        const monitor = window.get_monitor();
        const scale = monitor >= 0 ? global.display.get_monitor_scale(monitor) : 1;
        // filled corners are square, whatever a measurement would say
        const radii = windowsAreSquare() ? [0, 0] : this._corners.get(window)?.radii ?? USUAL_RADII;
        frame.dress(this._textures, radii, scale);
    }

    _cancelMeasure() {
        this._measureGeneration++;
        if (this._measureId)
            GLib.source_remove(this._measureId);
        this._measureId = 0;
    }

    /** every app rounds its corners differently, and not when it is tiled */
    _measureSoon(tries = MEASURE_TRIES) {
        this._cancelMeasure();
        this._measureId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, MEASURE_DELAY, () => {
            this._measureId = 0;
            this._measure(tries).catch(e => logError(e, '[windows-fx] corners'));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _measure(tries) {
        const follower = this._current;
        if (windowsAreSquare() || !follower?.mapped || this._held.has(follower.source))
            return;
        const {window, source} = follower;
        if (!atRest(source)) {
            if (tries > 1)
                this._measureSoon(tries - 1);
            return;
        }
        const {width, height} = window.get_frame_rect();
        const size = `${width}x${height}`;
        // it costs a few ms, so not every time the focus comes back
        if (this._corners.get(window)?.size === size)
            return;
        const shapes = this._shapes;
        const generation = ++this._measureGeneration;
        const measured = await measureCorners(source);
        if (!this._textures || shapes !== this._shapes || generation !== this._measureGeneration ||
            this._current !== follower)
            return;
        // A readback can finish after a resize, a newer readback, or stop/start.
        const current = window.get_frame_rect();
        if (current.width !== width || current.height !== height)
            return;
        const known = this._corners.get(window)?.radii ?? USUAL_RADII;
        const radii = measured.map((r, i) => r ?? known[i]);
        this._corners.set(window, {size, radii});
        if (this._current?.window === window && radii.some((r, i) => r !== known[i]))
            this._dress();
    }
}
