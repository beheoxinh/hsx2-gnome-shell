/**
 * The picture of the focus glow, computed once per look: a bright line along
 * the window edge and a soft light that fades outwards. Pure maths, no shell
 * imports, shared with the tests.
 *
 * A window needs three small pictures, not one of its own size: a corner and
 * a 1 px wide slice of a horizontal and of a vertical edge. glowFrame.js
 * mirrors and stretches them.
 */

/** the pictures cover this much of the window, to close the gap at its edge */
const OVERLAP = 1;
/** where the line starts: half on top of the window's own soft edge */
const INNER_EDGE = -0.5;
/** how much white is mixed into the line, so that it stands out of the light */
const LINE_WHITE = 0.25;
/** radius of a quarter circle that leaves 1 px² of its square empty */
const RADIUS_OF_UNIT_GAP = 1 / Math.sqrt(1 - Math.PI / 4);

const clamp = v => Math.max(0, Math.min(1, v));

/** px the glow reaches outside the window */
export const reachOf = ({size, line}) => Math.max(size, line) + 1;

/** up to a whole texture pixel, so that corners and edges share one grid */
const snap = (length, scale) => Math.ceil(length * scale - 1e-6) / scale;

/**
 * Side of the square corner picture, px; `scale` is texture pixels per px.
 * Half a pixel more than the round part, so that it ends in a straight one.
 */
export const cornerSide = (look, radius, scale) =>
    snap(reachOf(look) + Math.max(radius, OVERLAP) + 0.5 / scale, scale);

/** thickness of an edge picture, px */
export const edgeDepth = (look, scale) => snap(reachOf(look) + OVERLAP, scale);

/**
 * Write one pixel, premultiplied RGBA.
 *
 * @param {object} look - from readLook()
 * @param {number} d - distance from the window edge, px, negative inside
 * @param {number} pixel - size of a texture pixel, px
 */
function shade({color, size, line, strength}, d, pixel, out, at) {
    const inside = clamp((d - INNER_EDGE) / pixel + 0.5);
    const lineAlpha = line > 0 ? inside * clamp((line - d) / pixel + 0.5) : 0;
    const t = size > 0 ? clamp(d / size) : 1;
    const light = inside * strength * (1 - t) ** 2 * (1 - lineAlpha);
    for (let i = 0; i < 3; i++) {
        const lineColor = color[i] + (1 - color[i]) * LINE_WHITE;
        out[at + i] = Math.round(255 * (lineColor * lineAlpha + color[i] * light));
    }
    out[at + 3] = Math.round(255 * (lineAlpha + light));
}

/**
 * The top left corner.
 *
 * @param {object} look - from readLook()
 * @param {number} radius - of the window corner, px
 * @param {number} scale - texture pixels per px
 * @returns {{width: number, height: number, data: Uint8Array}}
 */
export function cornerPicture(look, radius, scale) {
    const n = Math.round(cornerSide(look, radius, scale) * scale);
    const pixel = 1 / scale;
    const center = reachOf(look) + radius;
    const data = new Uint8Array(4 * n * n);
    for (let row = 0; row < n; row++) {
        const y = center - (row + 0.5) * pixel;
        for (let column = 0; column < n; column++) {
            const x = center - (column + 0.5) * pixel;
            const d = Math.hypot(Math.max(x, 0), Math.max(y, 0)) + Math.min(Math.max(x, y), 0) - radius;
            shade(look, d, pixel, data, 4 * (row * n + column));
        }
    }
    return {width: n, height: n, data};
}

/** A slice of an edge, from the outside in; the parameters as above. */
export function edgePicture(look, scale) {
    const n = Math.round(edgeDepth(look, scale) * scale);
    const pixel = 1 / scale;
    const data = new Uint8Array(4 * n);
    for (let i = 0; i < n; i++)
        shade(look, reachOf(look) - (i + 0.5) * pixel, pixel, data, 4 * i);
    return {length: n, data};
}

/**
 * How round a window corner is, from a picture of it: the round part leaves a
 * gap whose area gives the radius. Works on a translucent window and through
 * the shadow that a window draws around itself.
 *
 * @param {Uint8Array} pixels - RGBA, the corner at the top left
 * @param {number} stride - bytes per row
 * @param {number} n - pixels per side
 * @param {number} scale - pixels per px
 * @returns {number|null} px, null when this is not a plain round corner
 */
export function cornerRadius(pixels, stride, n, scale) {
    const alpha = (x, y) => pixels[y * stride + 4 * x + 3];
    const solid = 0.7 * alpha(n - 1, n - 1);
    if (solid < 25)
        return null;
    let gap = 0;
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            if (alpha(x, y) >= solid)
                continue;
            // reaches the far side: not a corner that fits in the picture
            if (x === n - 1 || y === n - 1)
                return null;
            gap++;
        }
    }
    return Math.sqrt(gap) / scale * RADIUS_OF_UNIT_GAP;
}

/**
 * @param {Gio.Settings} settings - Windows FX settings
 * @param {number[]} accent - the system accent color, r, g, b in 0..1
 * @returns {{color: number[], size: number, line: number, strength: number}}
 */
export function readLook(settings, accent) {
    return {
        color: parseColor(settings.get_string('fx-focus-color')) ?? accent,
        size: settings.get_int('fx-focus-size'),
        line: settings.get_int('fx-focus-line'),
        strength: settings.get_int('fx-focus-strength') / 100,
    };
}

/** '#rrggbb' as r, g, b in 0..1; null for anything else, such as 'accent' */
export function parseColor(text) {
    const hex = /^#([0-9a-f]{6})$/i.exec(text)?.[1];
    return hex ? [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255) : null;
}
