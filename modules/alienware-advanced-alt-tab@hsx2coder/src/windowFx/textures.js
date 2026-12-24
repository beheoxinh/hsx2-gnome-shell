/**
 * The textures that effects draw a window into, used again.
 *
 * One is as large as the window, 40 MB for a big one, and to get it takes the
 * kernel up to 15 ms: some frames, right when an effect starts. Clutter also
 * keeps it until the garbage collector takes the effect, up to 10 s after its
 * end. So an effect hands it on to the next one on a window of that size.
 */

import Cogl from 'gi://Cogl';

import {TexturePool} from './texturePool.js';

const pool = new TexturePool(
    (width, height, context) => Cogl.Texture2D.new_with_size(context, width, height),
    // the finished effects hold on to them for about as long
    {most: 3, seconds: 10});

/** effect -> what it has from the pool */
const lent = new WeakMap();

/** for vfunc_create_texture() of an offscreen effect */
export function borrowTexture(effect, context, width, height) {
    // Clutter asks again when the window changes its size
    returnTexture(effect);
    const mine = pool.take(Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height)), context);
    lent.set(effect, mine);
    return mine.texture;
}

/** for vfunc_set_actor(), when the effect is off its window for good */
export function returnTexture(effect) {
    const mine = lent.get(effect);
    if (!mine)
        return;
    lent.delete(effect);
    pool.give(mine);
}

export const dropTextures = () => pool.clear();
