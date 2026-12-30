/**
 * Whether corners are square, shared between modules: the compositor fills
 * windows in (square-corners), and whoever draws to a corner itself asks here.
 * The focus glow draws to the shape of a window; inline styles can not be
 * overridden by a stylesheet.
 */
const listeners = new Set();
let squareShell = false;
let squareWindows = false;

/** @param {boolean} square */
export function setSquareShell(square) {
    squareShell = square;
}

/** `radius` as an inline style should use it */
export function shellRadius(radius) {
    return squareShell ? 0 : radius;
}

/** @param {boolean} square */
export function setSquareWindows(square) {
    if (square === squareWindows)
        return;
    squareWindows = square;
    listeners.forEach(listener => listener());
}

export function windowsAreSquare() {
    return squareWindows;
}

/**
 * @param {() => void} listener - the shape of windows changed
 * @returns {() => void} call it to stop listening
 */
export function onShapeChanged(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

let previews = 0;
const previewListeners = new Set();

/** the window switcher is showing windows that others hide */
export function holdPreviews() {
    previews++;
    previewListeners.forEach(listener => listener());
    let held = true;
    return () => {
        if (!held)
            return;
        held = false;
        previews--;
        previewListeners.forEach(listener => listener());
    };
}

export function previewing() {
    return previews > 0;
}

export function onPreviews(listener) {
    previewListeners.add(listener);
    return () => previewListeners.delete(listener);
}
