/**
 * The icon effects of the Show Apps screen, as numbers only: in which order
 * the icons go, when each one starts and how it looks before it is there. No
 * shell imports, so the tests can run it. gridFx.js puts the numbers on the
 * actors.
 *
 * An icon has a rank, 0 for the first one and 1 for the last. The effect
 * lasts `time`; of that, `stagger` percent is spent on starting the icons one
 * after another and the rest is the motion of every single one:
 *
 *   delay    = rank * stagger * time           (reversed when it closes)
 *   duration = (1 - stagger) * time
 *
 * so the last icon ends exactly at `time`, whatever the options are.
 */

/** curves for coming in, and the ones that mirror them for going out */
const OUT_TO_IN = {
    EASE_OUT_BACK: 'EASE_IN_BACK', EASE_OUT_BOUNCE: 'EASE_IN_QUAD', EASE_OUT_CUBIC: 'EASE_IN_CUBIC',
    EASE_OUT_QUAD: 'EASE_IN_QUAD',
};

/** shortest motion of an icon that turns round half way, ms */
const MIN_MOTION = 90;
/** how long an icon takes to turn round, share of the time, when an effect was cut short */
const TURN_ROUND = 0.45;
/** the way of an icon without a measured place: a guess, px */
const GUESS = 400;

/**
 * Where each icon is in the order of the choice 'Order' (options.js ORDERS):
 * the metric of every one, before it is put between 0 and 1.
 */
const METRICS = [
    ({index}) => index,
    ({near}) => near.middle,
    ({near}) => -near.middle,
    ({col, row, rows}) => col * rows + row,
    ({col, row}) => col + row,
    ({rand}) => rand,
    ({near}) => near.origin,
];

/** the two ends of a range, put at 0 and 1 */
function spread(values) {
    const low = Math.min(...values);
    const high = Math.max(...values);
    return values.map(v => high > low ? (v - low) / (high - low) : 0);
}

/**
 * @param {number} order - the choice of the 'Order' option
 * @param {object} layout
 * @param {number} layout.count - icons
 * @param {number} layout.cols - icons in a row of the grid
 * @param {number[][]} [layout.points] - where each icon is, any unit, the
 *   same as `origin`. Without them the grid is taken as even
 * @param {number[]} [layout.origin] - where the Show Apps button is
 * @param {Function} rand - () => number in 0..1, so that a run can be repeated
 * @returns {number[]} one rank per icon
 */
export function ranks(order, {count, cols, points, origin}, rand) {
    const rows = Math.ceil(count / cols);
    // the middle of the grid, and the button below it, when nothing is measured
    const middle = points ? [0, 1].map(k => points.reduce((sum, p) => sum + p[k], 0) / count)
        : [(cols - 1) / 2, (rows - 1) / 2];
    const button = points && origin ? origin : [(cols - 1) / 2, rows + 0.5];
    const metric = METRICS[order] ?? METRICS[0];
    return spread(Array.from({length: count}, (_, index) => {
        const col = index % cols;
        const row = Math.floor(index / cols);
        const at = points ? points[index] : [col, row];
        const away = target => Math.hypot(at[0] - target[0], at[1] - target[1]);
        return metric({
            index, col, row, rows, rand: rand(),
            near: {middle: away(middle), origin: away(button)},
        });
    }));
}

/**
 * How an icon looks before it comes in: what differs from the plain icon.
 * `scale` is both directions. `size` and the like are percent, as in options.
 */
const MOTIONS = {
    cascade: {
        mode: 'EASE_OUT_BACK',
        from: ({size, rise}) => ({scale: size / 100, translation_y: rise}),
    },
    rain: {
        mode: 'EASE_OUT_BOUNCE',
        from: ({height, tumble}, {rand}) => ({translation_y: -height, rotation_angle_z: (2 * rand - 1) * tumble}),
    },
    fountain: {
        mode: 'EASE_OUT_CUBIC',
        from: ({size}, {toOrigin}) => ({scale: size / 100, translation_x: toOrigin[0], translation_y: toOrigin[1]}),
    },
    cards: {
        mode: 'EASE_OUT_CUBIC',
        from: ({axis}) => axis ? {rotation_angle_x: -90} : {rotation_angle_y: 90},
    },
    wave: {
        mode: 'EASE_OUT_CUBIC',
        // the rows come from the two sides in turn
        from: ({distance}, {row}) => ({translation_x: (row % 2 ? 1 : -1) * distance}),
        // row by row, and within a row from the side it comes from
        rank: ({count, cols}, rand) => spread(Array.from({length: count}, (_, i) =>
            Math.floor(i / cols) + 0.4 * (Math.floor(i / cols) % 2 ? cols - 1 - i % cols : i % cols) / cols)),
    },
    twirl: {
        mode: 'EASE_OUT_BACK',
        from: ({turn, size}) => ({scale: size / 100, rotation_angle_z: turn}),
    },
};

/** whether the effect needs the places of the icons, and where the Show Apps button is */
export const needsPlaces = (id, options) => id === 'fountain' || options.order === 6;

/** a repeatable random sequence, 0 to 1 */
export function random(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Everything an effect of icons does, for each icon.
 *
 * @param {string} id - `icons` of a catalog entry
 * @param {object} options - of that effect, from options.js
 * @param {object} layout - as for ranks()
 * @param {object} run
 * @param {number} run.time - ms, the whole effect
 * @param {boolean} run.leaving - the icons go away, last one first
 * @param {boolean} run.resumed - an effect that was cut short: all at once
 * @param {Function} run.rand - () => number in 0..1
 * @returns {{delay: number, duration: number, from: object, mode: string}[]}
 *   `from` is the look before the icon is there, in properties of the actor
 *   with `scale` for both directions, `mode` the curve for the motion
 */
export function planIcons(id, options, layout, {time, leaving, resumed, rand}) {
    const motion = MOTIONS[id];
    const {count, cols, points, origin} = layout;
    const rank = motion.rank?.(layout, rand) ?? ranks(options.order ?? 0, layout, rand);
    const share = Math.max(0, Math.min(0.9, (options.stagger ?? 0) / 100));
    const duration = resumed ? Math.max(MIN_MOTION, Math.round(TURN_ROUND * time)) : Math.round((1 - share) * time);
    const mode = leaving ? OUT_TO_IN[motion.mode] ?? motion.mode : motion.mode;
    return Array.from({length: count}, (_, index) => {
        const place = points?.[index];
        const toOrigin = place && origin ? [origin[0] - place[0], origin[1] - place[1]] : [0, GUESS];
        const from = motion.from(options, {row: Math.floor(index / cols), toOrigin, rand: rand()});
        const start = leaving ? 1 - rank[index] : rank[index];
        return {delay: resumed ? 0 : Math.round(start * share * time), duration, from, mode};
    });
}
