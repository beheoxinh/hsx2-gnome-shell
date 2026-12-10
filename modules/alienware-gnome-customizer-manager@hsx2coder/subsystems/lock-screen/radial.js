/**
 * Gradients of the lock screen background (see subsystem.js), computed here so
 * each picture is uploaded once and kept between locks. No shell imports:
 * tests/test-lock-radial.js checks them against Cairo under plain gjs.
 */

// Accent glow behind the avatar (password page only):
// CSS radial-gradient(38% 50% at 50% 46%, rgba(82,148,226,.20), rgba(82,148,226,.06) 55%, transparent 75%)
export const GLOW = Object.freeze({
    rx: 0.38, ry: 0.5, cx: 0.5, cy: 0.46,
    stops: [[0, 0.32, 0.58, 0.886, 0.20], [0.55, 0.32, 0.58, 0.886, 0.06], [0.75, 0.32, 0.58, 0.886, 0]],
});

// Vignette: CSS radial-gradient(75% 80% at 50% 48%, transparent 55%, rgba(0,0,0,.55))
export const VIGNETTE = Object.freeze({
    rx: 0.75, ry: 0.8, cx: 0.5, cy: 0.48,
    stops: [[0.55, 0, 0, 0, 0], [1, 0, 0, 0, 0.55]],
});

// Dark bands over the top and bottom 32% of each monitor (they keep the clock,
// the top bar and the status strip readable). They were St widgets styled by
// the shell theme's .hsx2-scrim-top/-bottom, and so were restyled and redrawn
// with the whole dialog (see _makeBackground in subsystem.js):
// background-gradient-direction: vertical, rgba(0,0,0,.45) → transparent and
// transparent → rgba(0,0,0,.62).
export const SCRIM_TOP = Object.freeze({stops: [[0, 0, 0, 0, 0.45], [1, 0, 0, 0, 0]]});
export const SCRIM_BOTTOM = Object.freeze({stops: [[0, 0, 0, 0, 0], [1, 0, 0, 0, 0.62]]});

const STEPS = 1024;   // colour table entries from the centre to the last stop

// The gradient's premultiplied RGBA bytes at offset t, into out[o .. o + 3].
// Colours between stops mix premultiplied (CSS); the end colours extend past
// the first and last stop (Cairo's PAD).
function colourAt(stops, t, out, o) {
    let k = 1;
    while (k < stops.length - 1 && t > stops[k][0])
        k++;
    const s0 = stops[k - 1], s1 = stops[k] ?? s0;
    let f = 1;
    if (t <= s0[0])
        f = 0;
    else if (s1[0] > s0[0])
        f = Math.min(1, (t - s0[0]) / (s1[0] - s0[0]));
    const a0 = s0[4], a1 = s1[4];
    for (let c = 1; c <= 3; c++)
        out[o + c - 1] = Math.round(255 * (s0[c] * a0 + (s1[c] * a1 - s0[c] * a0) * f));
    out[o + 3] = Math.round(255 * (a0 + (a1 - a0) * f));
}

/**
 * Premultiplied RGBA bytes (Cogl RGBA_8888_PRE), 1×h, of a vertical gradient
 * from offset 0 at the top to 1 at the bottom: one column of what Cairo's
 * LinearGradient(0, 0, 0, h) paints, sampled at pixel centres (St paints a
 * vertical background gradient that way). Shown stretched across the width.
 *
 * @param {number} h height in pixels
 * @param {{stops: number[][]}} spec stops as for radialPixels
 * @returns {Uint8Array}
 */
export function linearPixels(h, {stops}) {
    const data = new Uint8Array(h * 4);
    for (let y = 0; y < h; y++)
        colourAt(stops, (y + 0.5) / h, data, y * 4);
    return data;
}

/**
 * Premultiplied RGBA bytes (Cogl RGBA_8888_PRE), w×h, of a gradient on an
 * ellipse with radii (w·rx, h·ry) centred at (w·cx, h·cy): what Cairo's
 * RadialGradient(0, 0, 0, 0, 0, 1) paints under that scale, sampled at pixel
 * centres. Colours between stops mix premultiplied (CSS); the end colours
 * extend past the first and last stop (Cairo's PAD).
 *
 * @param {number} w width in pixels
 * @param {number} h height in pixels
 * @param {{rx: number, ry: number, cx: number, cy: number, stops: number[][]}} spec
 *   stops are [offset, r, g, b, a], offsets ascending, every value in [0, 1]
 * @returns {Uint8Array}
 */
export function radialPixels(w, h, {rx, ry, cx, cy, stops}) {
    const end = Math.max(stops.at(-1)[0], 1e-6);
    const table = new Uint8Array((STEPS + 1) * 4);
    for (let i = 0; i <= STEPS; i++)
        colourAt(stops, end * i / STEPS, table, i * 4);

    // whole pixels are copied from the table: the same bytes in either byte order
    const table32 = new Uint32Array(table.buffer);
    const data = new Uint8Array(w * h * 4);
    const data32 = new Uint32Array(data.buffer);
    const sx = Math.max(1, w * rx), sy = Math.max(1, h * ry);
    const uu = new Float64Array(w);
    for (let x = 0; x < w; x++)
        uu[x] = ((x + 0.5 - w * cx) / sx) ** 2;
    const toStep = STEPS / end;
    for (let y = 0, p = 0; y < h; y++) {
        const vv = ((y + 0.5 - h * cy) / sy) ** 2;
        for (let x = 0; x < w; x++, p++)
            data32[p] = table32[Math.min(STEPS, Math.round(Math.sqrt(uu[x] + vv) * toStep))];
    }
    return data;
}
