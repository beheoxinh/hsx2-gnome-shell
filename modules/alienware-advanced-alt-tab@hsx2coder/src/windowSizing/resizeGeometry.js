/**
 * Window Sizing: where a window goes while it is being resized.
 *
 * Mutter resizes a window from the edge the user holds and leaves the opposite
 * edge where it is. For a resize from the center the window gets the size
 * Mutter asked for, and this works out where to put it. Nothing here knows
 * Mutter, so it can be tested.
 */

/**
 * @typedef {{x: number, y: number, width: number, height: number}} Rect
 */

/** the range of "resize speed", in percent of what the pointer moves */
export const SPEED = {min: 25, max: 400, step: 5, normal: 100};

/** the values of the key resize-center: when a window is resized from its center */
export const MODES = ['off', 'always', 'key'];

/** the values of the key resize-center-key */
export const KEY_NAMES = ['shift', 'ctrl', 'alt', 'super'];

/**
 * One axis of a frame that keeps its middle where it was.
 *
 * @param {number} pos0 - where the window was, on this axis
 * @param {number} size0 - how large it was
 * @param {number} size - how large it is now
 * @param {number} lo - start of the work area, on this axis
 * @param {number} hi - end of the work area
 * @returns {number} the new position
 */
function middle(pos0, size0, size, lo, hi) {
    const pos = Math.round(pos0 + (size0 - size) / 2);
    // the screen is not left: if it is too small for the window, the start is what shows
    return Math.max(lo, Math.min(pos, hi - size));
}

/**
 * Where a window of this size goes when it is resized from the center.
 *
 * @param {Rect} start - the frame when the resize began
 * @param {{width: number, height: number}} size - the size it has now
 * @param {Rect} area - the work area
 * @returns {{x: number, y: number}}
 */
export function centeredPosition(start, size, area) {
    return {
        x: middle(start.x, start.width, size.width, area.x, area.x + area.width),
        y: middle(start.y, start.height, size.height, area.y, area.y + area.height),
    };
}
