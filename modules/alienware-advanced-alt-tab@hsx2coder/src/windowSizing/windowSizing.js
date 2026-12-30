/**
 * Window Sizing: resizing windows from their center.
 *
 * Mutter resizes a window from the edge the user holds. Here, every time the
 * window has the size Mutter asked for, it is moved so that its middle stays
 * where it was: both sides move, as Mutter does for a dialog attached to its
 * window. Only the position changes, which needs no round trip to the program,
 * and the move happens before the next frame is drawn, so the window is never
 * seen off-center.
 */

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';

import {PointerSpeed} from './pointerSpeed.js';
import {KEY_NAMES, SPEED, centeredPosition} from './resizeGeometry.js';

/** by the names of KEY_NAMES */
const KEYS = {
    shift: Clutter.ModifierType.SHIFT_MASK,
    ctrl: Clutter.ModifierType.CONTROL_MASK,
    alt: Clutter.ModifierType.MOD1_MASK,
    super: Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK,
};

/** every way of resizing a window: an edge or a corner, with the pointer or with the keyboard */
const RESIZE_OPS = new Set(Object.entries(Meta.GrabOp)
    .filter(([name]) => /RESIZING_/.test(name)).map(([, op]) => op));
/** a resize with the keyboard has no pointer to speed up */
const KEYBOARD_OPS = new Set(Object.entries(Meta.GrabOp)
    .filter(([name]) => /KEYBOARD_RESIZING_/.test(name)).map(([, op]) => op));

export class WindowSizing {
    /** @param {Gio.Settings} settings - org.gnome.shell.extensions.window-sizing */
    constructor(settings) {
        this._settings = settings;
        // the window being resized: {window, start, area}
        this._grab = null;
        this._pointer = new PointerSpeed();
        this._read();
    }

    start() {
        this._settings.connectObject('changed', () => this._read(), this);
        global.display.connectObject(
            'grab-op-begin', (_display, window, op) => this._begin(window, op),
            'grab-op-end', () => this._end(),
            this);
    }

    stop() {
        global.display.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._end();
        this._pointer.destroy();
    }

    /** the settings, read when they change and not at every step of a resize */
    _read() {
        const s = this._settings;
        this._center = s.get_string('resize-center');
        this._key = KEYS[s.get_string('resize-center-key')] ?? KEYS.alt;
        this._speed = s.get_int('resize-speed');
    }

    _begin(window, op) {
        this._end();
        const speed = this._speed !== SPEED.normal && !KEYBOARD_OPS.has(op);
        if (!window || (this._center === 'off' && !speed) || !RESIZE_OPS.has(op) || !this._eligible(window))
            return;
        const frame = window.get_frame_rect();
        const area = window.get_work_area_current_monitor();
        this._grab = {
            window,
            start: {x: frame.x, y: frame.y, width: frame.width, height: frame.height},
            area: {x: area.x, y: area.y, width: area.width, height: area.height},
        };
        if (this._center !== 'off')
            window.connectObject('size-changed', () => this._center_(window), this);
        if (speed)
            this._pointer.start(this._speed / 100);
    }

    _end() {
        this._grab?.window.disconnectObject(this);
        this._grab = null;
        this._pointer.stop();
    }

    /** a window that is maximized, tiled or fullscreen is not resized by dragging an edge */
    _eligible(window) {
        return window.allows_resize() && !window.fullscreen && !window.tile_match &&
            !window.maximized_horizontally && !window.maximized_vertically;
    }

    /** whether this step of the resize is from the center */
    _wanted() {
        if (this._center === 'always')
            return true;
        return this._center === 'key' && (global.get_pointer()[2] & this._key) !== 0;
    }

    _center_(window) {
        const grab = this._grab;
        if (!grab || grab.window !== window || !this._wanted())
            return;
        const {x, y, width, height} = window.get_frame_rect();
        const to = centeredPosition(grab.start, {width, height}, grab.area);
        if (to.x !== x || to.y !== y)
            window.move_frame(true, to.x, to.y);
    }
}
