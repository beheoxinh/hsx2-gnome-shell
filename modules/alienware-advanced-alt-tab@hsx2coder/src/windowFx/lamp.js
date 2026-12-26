/**
 * Magic lamp geometry (pure).
 *
 * Everything is computed along two axes: `main` runs from the window towards
 * the icon and `cross` is the other one. The two window edges parallel to
 * `main` bend into S-curves that end on the icon (bend, first part of the
 * animation), while the content slides along them into the icon (slide).
 */

const clamp01 = v => Math.max(0, Math.min(1, v));
const mix = (a, b, t) => a + (b - a) * t;
const smooth = t => t * t * (3 - 2 * t);

const SLIDE_START = 0.2;

/**
 * Screen edge the icon belongs to: the nearest one of its monitor.
 *
 * @returns {'bottom'|'top'|'left'|'right'}
 */
export function lampSide(icon, monitor) {
    const cx = icon.x + icon.width / 2;
    const cy = icon.y + icon.height / 2;
    return [
        ['bottom', monitor.y + monitor.height - cy],
        ['top', cy - monitor.y],
        ['left', cx - monitor.x],
        ['right', monitor.x + monitor.width - cx],
    ].reduce((best, s) => s[1] < best[1] ? s : best)[0];
}

/**
 * @param {{x, y, width, height}} win - window actor, stage px
 * @param {{x, y, width, height}} icon - target, stage px
 * @param {string} side - from lampSide()
 * @param {number} bendEnd - progress at which it is bent all the way
 * @returns {{at(progress: number, tx: number, ty: number, out: number[]): number[]}}
 *   at() gives the position of a texture point relative to the window origin;
 *   progress 0 is the untouched window, 1 is all inside the icon
 */
export function createLamp(win, icon, side, bendEnd) {
    const vertical = side === 'bottom' || side === 'top';
    const flip = side === 'top' || side === 'left';
    const [pos, size, crossPos, crossSize] = vertical
        ? ['y', 'height', 'x', 'width'] : ['x', 'width', 'y', 'height'];

    // distances along `main`, measured from the window edge far from the icon
    const length = win[size];
    const target = Math.max(1, flip
        ? win[pos] + length - (icon[pos] + icon[size])
        : icon[pos] - win[pos]);
    const nearStart = 0;
    const nearEnd = win[crossSize];
    const iconStart = icon[crossPos] - win[crossPos];
    const iconEnd = iconStart + icon[crossSize];
    const farthest = Math.max(length, target);

    let last = -1;
    let bend = 0;
    let slide = 0;
    let limit = 0;

    return {
        at(progress, tx, ty, out) {
            if (progress !== last) {
                last = progress;
                bend = smooth(clamp01(progress / bendEnd));
                slide = smooth(clamp01((progress - SLIDE_START) / (1 - SLIDE_START)));
                limit = mix(farthest, target, bend);
            }
            const tMain = vertical ? ty : tx;
            const tCross = vertical ? tx : ty;
            const along = flip ? 1 - tMain : tMain;

            // what has reached the icon stays there with no area left
            const main = Math.min(limit, slide * target + along * length);
            const curve = smooth(clamp01(main / target)) * bend;
            const cross = mix(mix(nearStart, iconStart, curve), mix(nearEnd, iconEnd, curve), tCross);
            const mainOut = flip ? length - main : main;

            out[0] = vertical ? cross : mainOut;
            out[1] = vertical ? mainOut : cross;
            return out;
        },
    };
}
