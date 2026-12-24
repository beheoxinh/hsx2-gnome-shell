/** How round the corners of a window really are: looks at two of them. */

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

import {cornerRadius} from './glow.js';

/** px looked at; a rounder corner than this is not recognized */
const SIDE = 32;

/** a corner of the window's own picture, without what is behind or above it */
async function pixelsOf(actor, x, y) {
    const content = actor.paint_to_content(new Mtk.Rectangle({x, y, width: SIDE, height: SIDE}));
    const texture = content?.get_texture();
    if (!texture)
        return null;
    const stream = Gio.MemoryOutputStream.new_resizable();
    await new Promise((resolve, reject) => {
        Shell.Screenshot.composite_to_stream(texture, 0, 0, -1, -1, 1, null, 0, 0, 1, stream, (_o, result) => {
            try {
                Shell.Screenshot.composite_to_stream_finish(result);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
    });
    stream.close(null);
    return GdkPixbuf.Pixbuf.new_from_stream(
        Gio.MemoryInputStream.new_from_bytes(stream.steal_as_bytes()), null);
}

/**
 * @param {Meta.WindowActor} actor - on screen, without effects
 * @returns {Promise<(number|null)[]>} radius of the top and the bottom corners
 *   in px, null where it can not be told
 */
export async function measureCorners(actor) {
    const {x, y, width, height} = actor.metaWindow.get_frame_rect();
    if (width < 2 * SIDE || height < 2 * SIDE)
        return [null, null];
    const pictures = await Promise.all([pixelsOf(actor, x, y), pixelsOf(actor, x, y + height - SIDE)]);
    return pictures.map((picture, i) => {
        if (!picture?.has_alpha)
            return null;
        const n = picture.width;
        const stride = picture.rowstride;
        const pixels = picture.get_pixels();
        const radius = i === 0
            ? cornerRadius(pixels, stride, n, n / SIDE)
            : cornerRadius(upsideDown(pixels, stride, n), stride, n, n / SIDE);
        return radius === null ? null : Math.round(radius * 2) / 2;
    });
}

function upsideDown(pixels, stride, rows) {
    const out = new Uint8Array(stride * rows);
    for (let row = 0; row < rows; row++)
        out.set(pixels.subarray(row * stride, row * stride + 4 * rows), (rows - 1 - row) * stride);
    return out;
}
