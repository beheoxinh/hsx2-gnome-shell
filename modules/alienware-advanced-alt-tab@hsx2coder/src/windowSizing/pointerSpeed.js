/**
 * Window Sizing: the pointer moves faster or slower while a window is resized.
 *
 * Mutter sizes the window by how far the pointer has gone. To make a resize
 * more or less sensitive, the pointer is made to go further or less far while
 * it lasts: for what the user has moved it since the last frame, a move of
 * (factor - 1) times as much is added from a virtual pointer, or taken away.
 * The pointer then stays on the edge it holds, and the window follows it.
 *
 * Mutter hands the events of a resize to its own grab, so nothing here can
 * listen to them: the pointer is read once a frame instead, which is as often
 * as the window can change.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import {boostStep} from './resizeGeometry.js';

export class PointerSpeed {
    constructor() {
        this._device = null;
        this._extra = 0;
        // where the pointer is expected to be, and where a move was sent from (see boostStep)
        this._state = null;
    }

    /** @param {number} factor - 2 for twice as far as the user moves the pointer */
    start(factor) {
        this.stop();
        this._extra = factor - 1;
        this._device ??= Clutter.get_default_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._state = {last: global.get_pointer().slice(0, 2), sent: null};
        global.stage.connectObject('before-update', () => this._poll(), this);
    }

    stop() {
        global.stage.disconnectObject(this);
        this._state = null;
    }

    /** also gives up the virtual pointer */
    destroy() {
        this.stop();
        this._device = null;
    }

    _poll() {
        if (!this._state)
            return;
        const [x, y] = global.get_pointer();
        const display = global.display;
        const monitor = display.get_monitor_geometry(display.get_current_monitor());
        const step = boostStep([x, y], this._state, this._extra, monitor);
        if (!step)
            return;
        this._state = step.state;
        if (step.ex !== 0 || step.ey !== 0)
            this._device.notify_relative_motion(GLib.get_monotonic_time(), step.ex, step.ey);
    }
}
