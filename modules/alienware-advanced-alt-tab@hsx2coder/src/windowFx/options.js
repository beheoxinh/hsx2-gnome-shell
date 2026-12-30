/**
 * What can be set about single effects. Pure data and lookups, shared by the
 * shell, the settings window and the tests, like catalog.js.
 *
 * One setting holds all of them: '<component>/<effect>/<option>' -> number.
 * So closing and opening can use the same effect in two ways, and what nobody
 * has touched is not stored: it stays automatic, also after an update.
 *
 * A shader reads an option as fx_opt_<name>, everything else gets the whole
 * object. Values are whole numbers in the given unit; for a choice it is the
 * index. `auto` may depend on the strength of the move effects.
 */

export const OPTIONS_KEY = 'fx-options';

const number = unit => (title, auto, min, max, step, more) => ({title, unit, auto, min, max, step, ...more});
const px = number('px');
const percent = number('%');
const degrees = number('°');
const count = number('');
const choice = (title, ...choices) => ({title, choices, auto: 0, min: 0, max: choices.length - 1});

const bounce = auto => percent('Bounce', auto, 0, 95, 5);
/**
 * In which order the icons of the Show Apps screen go. The numbers are the
 * positions in iconMotion.js: ranks().
 */
export const ORDERS = [
    'Reading Order', 'From the Middle', 'Towards the Middle', 'Columns', 'Diagonal', 'Random',
    'From the Show Apps Button',
];
const order = auto => ({...choice('Order', ...ORDERS), auto});
const stagger = auto => percent('Stagger', auto, 0, 90, 5, {note: 'How much of the time the icons start one after another'});
const clumps = auto => px('Patch Size', auto, 10, 300, 10);
/** 100 at strength 1, 0 at strength 10 */
const calmer = strength => Math.round((10 - strength) * 100 / 9);

/** effect -> option -> what it is */
export const OPTIONS = {
    zoom: {size: percent('Start Size', 70, 10, 150, 5)},
    pop: {size: percent('Start Size', 60, 10, 150, 5), bounce: percent('Bounce', 50, 0, 200, 10)},
    slide: {
        side: choice('Side', 'Below', 'Above', 'Left', 'Right'),
        distance: percent('Distance', 20, 5, 100, 5),
    },
    drop: {
        distance: percent('Height', 20, 5, 100, 5),
        angle: degrees('Turn', 5, -45, 45, 5, {only: 'leave'}),
    },
    fold: {axis: choice('Direction', 'Top to Bottom', 'Side to Side')},
    flip: {axis: choice('Direction', 'Sideways', 'Head Over')},
    swing: {
        angle: degrees('Angle', 88, 20, 88, 4),
        swings: count('Swings', 3, 1, 12, 1),
    },
    tip: {side: choice('Edge', 'Bottom', 'Top', 'Left', 'Right')},
    blinds: {slats: count('Slats', 0, 0, 40, 1, {note: '0 follows the width of the window'})},
    roll: {radius: px('Roll Size', 26, 8, 80, 2)},
    dissolve: {clumps: clumps(70)},
    burn: {clumps: clumps(110), ember: percent('Ember', 100, 0, 200, 10)},
    dust: {
        distance: px('Distance', 150, 40, 400, 10),
        spread: percent('Spread', 70, 0, 200, 10),
    },
    smoke: {
        distance: px('Distance', 150, 40, 400, 10),
        spread: percent('Spread', 70, 0, 200, 10),
    },
    scatter: {
        distance: percent('Distance', 70, 10, 200, 10),
        turn: degrees('Turn', 14, 0, 180, 5),
    },
    vortex: {turn: degrees('Turn', 170, -720, 720, 10)},
    shatter: {
        distance: percent('Distance', 35, 0, 150, 5),
        fall: px('Fall', 260, 0, 800, 20),
    },
    mosaic: {tile: px('Tile Size', 56, 10, 200, 4)},
    hexagons: {stagger: percent('From the Middle Outwards', 60, 0, 200, 10)},
    melt: {uneven: percent('Unevenness', 55, 0, 200, 5)},
    ripple: {
        height: px('Wave Height', 26, 4, 80, 2),
        length: px('Wave Length', 126, 40, 400, 10),
    },
    portal: {rim: px('Rim', 70, 10, 200, 10), ragged: percent('Raggedness', 30, 0, 100, 5)},
    scan: {beam: px('Beam', 60, 10, 200, 10), grid: px('Grid', 40, 10, 120, 5)},
    matrix: {sign: px('Sign Size', 18, 8, 48, 2), tail: px('Tail', 200, 60, 600, 20)},
    glitch: {
        slip: px('Shift', 130, 0, 400, 10),
        jumps: count('Jumps', 18, 4, 60, 2),
    },
    tube: {glow: px('Glow', 26, 6, 100, 2)},
    // the whole Show Apps screen
    grow: {size: percent('Start Size', 8, 5, 60, 1)},
    circle: {
        edge: px('Soft Edge', 40, 4, 200, 4),
        glow: percent('Light on the Edge', 60, 0, 100, 5),
    },
    depth: {
        size: percent('Start Size of the Screen', 112, 100, 140, 2),
        back: percent('Size of the Desktop', 90, 60, 100, 2),
    },
    lamp: {bend: percent('Bending', 45, 15, 90, 5, {note: 'Share of the time, the rest is for the way'})},
    // the icons of the Show Apps screen
    cascade: {
        order: order(4), stagger: stagger(55),
        size: percent('Start Size', 55, 0, 150, 5), rise: px('Rise', 28, -200, 200, 4),
    },
    rain: {
        order: order(5), stagger: stagger(60),
        height: px('Height', 260, 40, 1000, 20), tumble: degrees('Tumble', 12, 0, 90, 2),
    },
    fountain: {order: order(6), stagger: stagger(50), size: percent('Start Size', 15, 0, 100, 5)},
    cards: {
        order: order(4), stagger: stagger(50), axis: choice('Turns Around', 'Vertical Axis', 'Horizontal Axis'),
    },
    wave: {stagger: stagger(50), distance: px('Distance', 140, 20, 600, 10)},
    twirl: {
        order: order(1), stagger: stagger(55),
        turn: degrees('Turn', 140, -720, 720, 10), size: percent('Start Size', 10, 0, 150, 5),
    },
    smooth: {curve: choice('Speed', 'Slows Down', 'Soft Start', 'Even')},
    spring: {bounce: percent('Bounce', 50, 0, 200, 10)},
    stretch: {
        first: choice('Starts With', 'Width', 'Height'),
        overlap: percent('Overlap', 35, 0, 100, 5),
    },
    jelly: {height: px('Bend', 36, 4, 100, 4), swings: count('Swings', 5, 1, 12, 1)},
    shock: {height: px('Wave Height', 34, 4, 100, 2), width: px('Wave Width', 90, 30, 300, 10)},
    shine: {width: percent('Width', 19, 5, 60, 1), light: percent('Brightness', 70, 10, 100, 5)},

    wobbly: {
        stiffness: percent('Stiffness', calmer, 0, 100, 5),
        damping: percent('Damping', calmer, 0, 100, 5, {note: 'More comes to rest sooner'}),
        reach: percent('Farthest Bend', 35, 5, 60, 5),
    },
    pendulum: {angle: degrees('Largest Angle', s => Math.round(4 + 2.4 * s), 2, 60, 2), bounce: bounce(76)},
    tilt: {angle: degrees('Largest Angle', s => 5 + 2 * s, 2, 45, 1), bounce: bounce(55)},
    lift: {size: percent('Lift', s => Math.max(1, Math.round(0.4 * s)), 1, 25, 1), bounce: bounce(45)},
    rubber: {stretch: percent('Farthest Stretch', s => 5 + 3 * s, 5, 100, 5), bounce: bounce(68)},
    trail: {
        delay: number('ms')('Delay', s => 14 + 7 * s, 5, 400, 5, {note: 'Of each picture behind the one before it'}),
        count: count('Pictures', 4, 1, 8, 1),
        opacity: percent('Opacity', 42, 5, 100, 5),
    },
    sparks: {
        amount: count('Sparks', s => Math.round(3.5 * s), 1, 100, 1, {note: 'For every 100 px of the way'}),
        life: number('ms')('Lifetime', 750, 200, 3000, 50),
        speed: px('Speed', 140, 0, 600, 10, {note: 'Per second'}),
        gravity: px('Gravity', 160, -600, 1200, 20, {note: 'Per second, less than 0 lets them rise'}),
    },
};

/**
 * What a component has as automatic instead of the value of the effect: a
 * screen is bigger than a window and wants less movement.
 */
const AUTOMATIC_FOR = {
    appsScreen: {zoom: {size: 90}, pop: {size: 88, bounce: 30}, slide: {distance: 30}, drop: {distance: 30}},
    apps: {zoom: {size: 88}, pop: {size: 82, bounce: 40}, slide: {distance: 14}, drop: {distance: 14}},
};

/** percent of 'Bounce' in pop and spring at which a curve is the usual one */
export const PLAIN_BOUNCE = 50;

/**
 * The options of an effect that make a difference for a component.
 *
 * @param {string} id - effect
 * @param {'enter'|'leave'|'resize'|'move'} [label] - `label` of the component,
 *   all options without it
 * @returns {[string, object][]} name and entry of OPTIONS
 */
export const optionsOf = (id, label) =>
    Object.entries(OPTIONS[id] ?? {}).filter(([, {only}]) => !label || !only || only === label);

export const automatic = ({auto}, strength) => typeof auto === 'function' ? auto(strength) : auto;

const pathOf = (component, id, name) => `${component}/${id}/${name}`;
const stored = settings => settings.get_value(OPTIONS_KEY).deepUnpack();

/** all options at their automatic value, in a component if it has its own */
export const automaticOptions = (id, strength = 5, component) =>
    Object.fromEntries(optionsOf(id).map(([name, option]) =>
        [name, AUTOMATIC_FOR[component]?.[id]?.[name] ?? automatic(option, strength)]));

/**
 * The options of one effect as they are now.
 *
 * @param {Gio.Settings} settings - Windows FX settings
 * @param {string} component - key of COMPONENTS
 * @param {string} id - effect
 * @returns {Object<string, number>} option -> value, always within its range
 */
export function readOptions(settings, component, id) {
    const options = automaticOptions(id, settings.get_int('fx-move-strength'), component);
    const own = stored(settings);
    for (const [name, {min, max}] of optionsOf(id)) {
        const value = own[pathOf(component, id, name)];
        if (value !== undefined)
            options[name] = Math.max(min, Math.min(max, value));
    }
    return options;
}

/** whether the user has set it */
export const isSet = (settings, component, id, name) =>
    pathOf(component, id, name) in stored(settings);

/**
 * @param {Gio.Settings} settings
 * @param {string} component
 * @param {string} id
 * @param {string} name
 * @param {number|null} value - null is automatic again
 * @param {Function} pack - values of a{si} -> GLib.Variant; this file has no imports
 */
export function writeOption(settings, component, id, name, value, pack) {
    const {[pathOf(component, id, name)]: _old, ...rest} = stored(settings);
    settings.set_value(OPTIONS_KEY, pack(value === null ? rest : {...rest, [pathOf(component, id, name)]: value}));
}
