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

/**
 * What the grab ops of Mutter are. An op is a set of bits, not a list: the edges that move, a bit
 * for the keyboard and a bit for "unconstrained". Mutter uses the last one for a resize with a
 * modifier and the right button (Super + right button by default), which is not one of the named
 * ops, so ops are told apart by their bits, taken from the named ones.
 *
 * @param {object} OP - Meta.GrabOp
 * @returns {{isResize: Function, isKeyboard: Function}}
 */
export function grabOpKinds(OP) {
    const edges = (OP.RESIZING_W | OP.RESIZING_E | OP.RESIZING_N | OP.RESIZING_S) & ~OP.MOVING;
    const keyboard = OP.KEYBOARD_MOVING & ~OP.MOVING;
    const unconstrained = OP.MOVING_UNCONSTRAINED & ~OP.MOVING;
    return {
        // an edge or a corner, with the pointer or with the keyboard (which starts as "unknown",
        // and as unconstrained: Alt+F8 begins with op 0x701)
        isResize: op => (op & edges) !== 0 || (op & ~unconstrained) === OP.KEYBOARD_RESIZING_UNKNOWN,
        isKeyboard: op => (op & keyboard) !== 0,
    };
}

/**
 * One poll of the pointer, for the speed of a resize: how far the pointer is to be moved, on top of
 * what the user moved it.
 *
 * Every monitor has its own frame clock, so the stage can update twice with no input handled
 * between the two: the move added by the first poll has not reached the pointer yet, and would be
 * read as the user moving it back. A pointer still where it was polled, after a move was sent, is
 * that case: the poll waits.
 * [Inference] A user move of exactly minus what was added, in the same frame, looks the same and
 * is missed for one frame.
 *
 * @param {number[]} pos - [x, y] of the pointer now
 * @param {{last: number[], sent: ?number[]}} state - where the pointer is expected (where it was
 *   and what was added to it), and where it was when the last move was sent (null: none pending)
 * @param {number} extra - speed factor - 1
 * @param {{x: number, y: number, width: number, height: number}} bounds - the monitor of the pointer:
 *   Mutter stops the pointer at its edge, and what was added would not be what was expected
 * @returns {?{ex: number, ey: number, state: object}} null to wait, with the state kept
 */
export function boostStep(pos, state, extra, bounds) {
    const [x, y] = pos;
    if (state.sent && x === state.sent[0] && y === state.sent[1])
        return null;
    const dx = x - state.last[0];
    const dy = y - state.last[1];
    if (dx === 0 && dy === 0)
        return {ex: 0, ey: 0, state: {last: state.last, sent: null}};
    const ex = Math.max(bounds.x, Math.min(x + dx * extra, bounds.x + bounds.width - 1)) - x;
    const ey = Math.max(bounds.y, Math.min(y + dy * extra, bounds.y + bounds.height - 1)) - y;
    return {ex, ey, state: {last: [x + ex, y + ey], sent: ex !== 0 || ey !== 0 ? [x, y] : null}};
}

/** the range of "resize speed", in percent of what the pointer moves */
export const SPEED = {min: 25, max: 400, step: 5, normal: 100};

/** the values of the key resize-center: when a window is resized from its center */
export const MODES = ['off', 'always', 'key'];

/**
 * The values of the key resize-center-key. Not Shift: with it held, Mutter snaps the dragged
 * edge to the screen edge (measured at stock: 900 px wide jumps to 1420 on the first step).
 */
export const KEY_NAMES = ['ctrl', 'alt', 'super'];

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
