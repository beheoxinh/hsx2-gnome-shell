/**
 * Shape, shared between modules: who draws to the shape of a window (the focus
 * glow) hears from who changed it, and inline styles, which no stylesheet can
 * override, ask whether corners are square.
 */
const listeners = new Set();
let squareShell = false;

/** @param {boolean} square */
export function setSquareShell(square) {
    squareShell = square;
}

/** `radius` as an inline style should use it */
export function shellRadius(radius) {
    return squareShell ? 0 : radius;
}

/**
 * @param {(window: Meta.Window) => void} listener
 * @returns {() => void} call it to stop listening
 */
export function onShapeChanged(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** @param {Meta.Window} window */
export function shapeChanged(window) {
    listeners.forEach(listener => listener(window));
}
