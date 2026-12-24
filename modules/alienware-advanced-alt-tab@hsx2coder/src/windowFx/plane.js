/**
 * The window as a plane that turns in space (pure), for the PLANE program.
 *
 * Clutter can turn an actor by itself, but it looks at the whole stage from
 * one point: on a desk with several monitors a window far from the middle
 * would swing away sideways by hundreds of px. Here every window is looked at
 * from straight ahead.
 */

const DEG = Math.PI / 180;

/** @param {number[]} size - width, height of the window */
const viewDistance = size => 3 * Math.max(...size, 400);

/**
 * From the screen back to the window, both relative to the pivot: for a pixel
 * h = (x, y, 1) the window point is (row0 · h, row1 · h) / (row2 · h).
 *
 * @param {number} aroundX - degrees, the bottom comes forward when positive
 * @param {number} aroundY - degrees, the left side comes forward when positive
 * @param {number[]} size - width, height of the window
 * @returns {number[]|null} three rows, null when the plane is edge-on
 */
export function planeRows(aroundX, aroundY, size) {
    const [sa, ca] = [Math.sin(aroundX * DEG), Math.cos(aroundX * DEG)];
    const [sb, cb] = [Math.sin(aroundY * DEG), Math.cos(aroundY * DEG)];
    if (ca * cb < 0.01)
        return null;
    const far = viewDistance(size);
    // where the two edges of the window point: [x, y, z], z towards the viewer
    const across = [cb, sb * sa, -sb * ca];
    const down = [0, ca, sa];
    const det = across[0] * down[1] - down[0] * across[1];
    return [
        down[1] / det, -down[0] / det, 0,
        -across[1] / det, across[0] / det, 0,
        (down[1] * across[2] - across[1] * down[2]) / (far * det),
        (across[0] * down[2] - down[0] * across[2]) / (far * det), 1,
    ];
}

/** shader id -> pivot (0..1 in the window) and [aroundX, aroundY] at a progress */
const TURNS = {
    flip: {pivot: [0.5, 0.5], at: p => [0, 90 * p * p]},
    // the second half of a full turn
    flipBack: {pivot: [0.5, 0.5], at: p => [0, -90 * p * p]},
    // hangs from its top edge and comes to rest
    swing: {pivot: [0.5, 0], at: p => [88 * p * p * Math.cos((1 - p) * 9), 0]},
    tip: {pivot: [0.5, 1], at: p => [-90 * p * p, 0]},
};

/** uniforms of the PLANE program for one position */
export function planeUniforms(aroundX, aroundY, size, alpha = 1) {
    const rows = planeRows(aroundX, aroundY, size);
    // what turns away from the viewer gets darker
    const light = 0.45 + 0.55 * Math.cos(aroundX * DEG) * Math.cos(aroundY * DEG);
    return {
        fx_plane: rows ?? [1, 0, 0, 0, 1, 0, 0, 0, 1],
        fx_shade: [light, rows ? alpha : 0],
    };
}

/**
 * @param {string} shader - effect id
 * @param {number[]} rect - window in the texture: x, y, width, height
 * @returns {{uniforms: object, uniformsAt: Function}|null} null for the
 *   effects that do not turn
 */
export function createTurn(shader, [x, y, width, height]) {
    if (!Object.hasOwn(TURNS, shader))
        return null;
    const {pivot: [px, py], at} = TURNS[shader];
    return {
        uniforms: {fx_pivot: [x + px * width, y + py * height]},
        uniformsAt: progress =>
            planeUniforms(...at(progress), [width, height], Math.min(1, (1 - progress) * 5)),
    };
}
