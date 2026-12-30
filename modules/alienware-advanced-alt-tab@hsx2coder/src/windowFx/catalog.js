/**
 * Windows FX: which effects exist and which window action can use which.
 * Pure data (no shell or GTK imports), shared by the shell side, the prefs
 * page and the tests. Effects are stored in the settings by id.
 *
 * An effect is one of
 *   state   - actor properties at the "gone" end, from the options of the
 *             effect, eased (transform on the GPU, no offscreen rendering).
 *             `way` is where to, as a fraction of the window, and `distance`
 *             how far, percent
 *   shader  - class of effect in shaders.js, driven by progress
 *   lamp    - magic lamp mesh towards the panel icon
 *   icons   - for the Show Apps screen only: id of a motion of iconMotion.js,
 *             that every icon of the grid plays on its own
 * Entering plays gone -> window, leaving plays window -> gone. `time` is the
 * duration in ms when the user leaves it on automatic. `uses` names the shared
 * options that change the effect: grain (particle size), shape (of the
 * particles), direction and color (of the light). What belongs to one effect
 * alone is in options.js.
 *
 * For the whole Show Apps screen (screenFx.js):
 *   from: 'button' - it starts at the Show Apps button
 *   solid          - does not fade, as it covers or leaves the screen whole
 *   behind         - actor properties of the desktop behind it at the "there"
 *                    end, from the options: that moves away as the screen comes
 *
 * Effects with a `resize` label take a window from one size to another. The
 * old look is laid over the new one and leaves by `shader`, or fades. More for
 * these:
 *   resizeMode - curve of the size, or a function from the options to it;
 *                without it the new size is there at once
 *   perAxis    - first one direction, then the other
 *   newShader  - played by the new look
 *   turns      - the new look starts when the old one has gone
 *
 * Effects with a `move` label play while a window is dragged. They have no
 * duration and are implemented in moveEffects.js by their id. `bends` marks
 * those that change the outline, so that the focus glow can not follow.
 */

import {readOptions} from './options.js';

/** a window at rest */
export const REST = Object.freeze({
    scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0, rotation_angle_z: 0,
});

/** longest travel in px for each percent of the distance: large windows need less */
const TRAVEL = 8;

/** the choices of `side` in options.js: below, above, left, right */
const SIDES = [[0, 1], [0, -1], [-1, 0], [1, 0]];
const RESIZE_CURVES = ['EASE_OUT_EXPO', 'EASE_IN_OUT_CUBIC', 'LINEAR'];

export const EFFECTS = {
    fade: {enter: 'Fade in', leave: 'Fade out', time: 200, state: () => ({})},
    zoom: {
        enter: 'Zoom in', leave: 'Zoom out', time: 250,
        state: ({size}) => ({scale_x: size / 100, scale_y: size / 100}), enterMode: 'EASE_OUT_EXPO', leaveMode: 'EASE_OUT_QUAD',
    },
    pop: {
        enter: 'Pop in', leave: 'Pop out', time: 280,
        state: ({size}) => ({scale_x: size / 100, scale_y: size / 100}),
        enterMode: 'EASE_OUT_BACK', leaveMode: 'EASE_IN_BACK',
    },
    slide: {
        enter: 'Slide in', leave: 'Slide out', time: 260,
        state: ({side, distance}) => ({way: SIDES[side], distance}), enterMode: 'EASE_OUT_CUBIC', leaveMode: 'EASE_IN_CUBIC',
    },
    drop: {
        enter: 'Drop in', leave: 'Fall', time: 420,
        state: ({distance}) => ({way: [0, -1], distance}),
        leaveState: ({distance, angle}) => ({way: [0, 3], distance, rotation_angle_z: angle}),
        enterMode: 'EASE_OUT_BOUNCE', leaveMode: 'EASE_IN_QUAD',
    },
    fold: {
        enter: 'Unfold', leave: 'Fold', time: 260,
        state: ({axis}) => axis ? {scale_x: 0.02} : {scale_y: 0.02}, enterMode: 'EASE_OUT_CUBIC', leaveMode: 'EASE_IN_CUBIC',
    },
    flip: {
        enter: 'Flip in', leave: 'Flip out', resize: 'Flip over', time: 450,
        shader: 'flip', newShader: 'flipBack', turns: true, resizeMode: 'EASE_IN_OUT_CUBIC',
    },
    swing: {enter: 'Swing down', leave: 'Swing away', time: 700, shader: 'swing'},
    tip: {enter: 'Stand up', leave: 'Topple over', time: 450, shader: 'tip'},
    dissolve: {
        enter: 'Materialize', leave: 'Dissolve', resize: 'Dissolve', time: 450,
        shader: 'dissolve', resizeMode: 'EASE_OUT_EXPO', uses: ['grain', 'shape'],
    },
    burn: {
        enter: 'Form from embers', leave: 'Burn away', resize: 'Burn away', time: 650,
        shader: 'burn', resizeMode: 'EASE_OUT_EXPO', uses: ['grain'],
    },
    dust: {
        enter: 'Gather from dust', leave: 'Turn to dust', time: 800,
        shader: 'dust', uses: ['grain', 'shape', 'direction'],
    },
    smoke: {enter: 'Condense', leave: 'Evaporate', time: 750, shader: 'smoke', uses: ['grain', 'shape']},
    scatter: {
        enter: 'Assemble', leave: 'Scatter', time: 650,
        shader: 'scatter', uses: ['grain', 'shape'],
    },
    vortex: {
        enter: 'Swirl out', leave: 'Swirl into a point', time: 650,
        shader: 'vortex', uses: ['grain', 'shape'],
    },
    shatter: {enter: 'Mend from shards', leave: 'Shatter', time: 750, shader: 'shatter', uses: ['grain']},
    mosaic: {
        enter: 'From mosaic', leave: 'Break into mosaic', resize: 'Mosaic', time: 450,
        shader: 'mosaic', resizeMode: 'EASE_OUT_EXPO',
    },
    hexagons: {
        enter: 'Honeycomb', leave: 'Honeycomb', resize: 'Honeycomb', time: 600,
        shader: 'hexagons', resizeMode: 'EASE_OUT_EXPO', uses: ['grain', 'color'],
    },
    melt: {enter: 'Rise', leave: 'Melt down', time: 650, shader: 'melt', uses: ['grain']},
    portal: {enter: 'Portal', leave: 'Portal', time: 600, shader: 'portal', uses: ['color']},
    scan: {enter: 'Hologram scan', leave: 'Hologram scan', time: 800, shader: 'scan', uses: ['color']},
    matrix: {enter: 'Digital rain', leave: 'Digital rain', time: 900, shader: 'matrix', uses: ['color']},
    glitch: {
        enter: 'Glitch in', leave: 'Glitch out', resize: 'Glitch', time: 450,
        shader: 'glitch', resizeMode: 'EASE_OUT_EXPO', uses: ['color'],
    },
    tube: {enter: 'Old TV on', leave: 'Old TV off', time: 450, shader: 'tube', uses: ['color']},
    ripple: {enter: 'Surface from water', leave: 'Sink into water', time: 750, shader: 'ripple'},
    blinds: {enter: 'Open the blinds', leave: 'Close the blinds', time: 600, shader: 'blinds'},
    roll: {enter: 'Roll out', leave: 'Roll up', time: 600, shader: 'roll'},
    lamp: {enter: 'Magic lamp', leave: 'Magic lamp', time: 450, lamp: true},
    // the whole Show Apps screen only
    grow: {
        enter: 'Grow from the button', leave: 'Shrink into the button', time: 380,
        state: ({size}) => ({scale_x: size / 100, scale_y: size / 100}),
        enterMode: 'EASE_OUT_CUBIC', leaveMode: 'EASE_IN_CUBIC', from: 'button',
    },
    circle: {
        enter: 'Open from the button', leave: 'Close into the button', time: 500,
        shader: 'circle', uses: ['color'], from: 'button',
    },
    push: {
        enter: 'Push the desktop up', leave: 'Push the desktop back', time: 450,
        state: () => ({way: [0, 1], distance: 100, full: true}),
        behind: () => ({way: [0, -1], distance: 100, full: true}),
        enterMode: 'EASE_IN_OUT_CUBIC', leaveMode: 'EASE_IN_OUT_CUBIC', solid: true,
    },
    depth: {
        enter: 'Desktop sinks back', leave: 'Desktop comes forward', time: 380,
        state: ({size}) => ({scale_x: size / 100, scale_y: size / 100}),
        behind: ({back}) => ({scale_x: back / 100, scale_y: back / 100, opacity: 60}),
        enterMode: 'EASE_OUT_CUBIC', leaveMode: 'EASE_IN_CUBIC',
    },
    // Show Apps only: the icons of the grid come one after another
    cascade: {enter: 'Cascade', leave: 'Cascade', time: 560, icons: 'cascade'},
    rain: {enter: 'Rain', leave: 'Rain', time: 700, icons: 'rain'},
    fountain: {enter: 'Fountain', leave: 'Fountain', time: 600, icons: 'fountain'},
    cards: {enter: 'Flip cards', leave: 'Flip cards', time: 600, icons: 'cards'},
    wave: {enter: 'Waves', leave: 'Waves', time: 560, icons: 'wave'},
    twirl: {enter: 'Twirl', leave: 'Twirl', time: 600, icons: 'twirl'},
    // maximize only: the window goes from one size to another
    smooth: {resize: 'Smooth', time: 300, resizeMode: ({curve}) => RESIZE_CURVES[curve]},
    spring: {resize: 'Spring', time: 350, resizeMode: 'EASE_OUT_BACK'},
    crossfade: {resize: 'Cross-fade', time: 220},
    stretch: {resize: 'In two steps', time: 420, resizeMode: 'EASE_OUT_CUBIC', perAxis: true},
    jelly: {resize: 'Jelly', time: 750, resizeMode: 'EASE_OUT_EXPO', newShader: 'jelly'},
    shock: {resize: 'Shock wave', time: 650, resizeMode: 'EASE_OUT_EXPO', newShader: 'shock', uses: ['color']},
    shine: {resize: 'Shine', time: 600, resizeMode: 'EASE_OUT_EXPO', newShader: 'shine', uses: ['color']},
    // moving only
    wobbly: {move: 'Wobbly', bends: true},
    pendulum: {move: 'Pendulum'},
    tilt: {move: '3D tilt', bends: true},
    lift: {move: 'Lift'},
    rubber: {move: 'Rubber'},
    trail: {move: 'Afterimages'},
    sparks: {move: 'Sparks', uses: ['grain', 'shape', 'color']},
};

const WINDOW_EFFECTS = [
    'fade', 'zoom', 'pop', 'slide', 'drop', 'fold', 'flip', 'swing', 'tip', 'blinds', 'roll',
    'dissolve', 'burn', 'dust', 'smoke', 'scatter', 'vortex', 'shatter', 'mosaic', 'hexagons', 'melt',
    'ripple', 'portal', 'scan', 'matrix', 'glitch', 'tube',
];

/** what the Show Apps screen offers: its own icon effects, then those of a window that suit a screen */
const APPS_EFFECTS = [
    'cascade', 'rain', 'fountain', 'cards', 'wave', 'twirl',
    'lamp', 'fade', 'zoom', 'pop', 'slide', 'drop', 'fold', 'flip', 'swing', 'tip', 'blinds', 'roll',
    'dissolve', 'burn', 'dust', 'smoke', 'scatter', 'vortex', 'shatter', 'mosaic', 'hexagons', 'melt',
    'ripple', 'portal', 'scan', 'matrix', 'glitch', 'tube',
];

/** made for the whole Show Apps screen, listed first there; the lamp goes to its button */
const SCREEN_OWN = ['grow', 'circle', 'push', 'depth', 'lamp'];

/**
 * What a user can switch on and off. `label` names the EFFECTS field with the
 * text for that direction. Without a `timeKey` the user decides how long.
 */
/** the effect of the way out that is the one of the way in */
export const SAME = 'same';

export const COMPONENTS = {
    open: {
        key: 'fx-open', effectKey: 'fx-open-effect', timeKey: 'fx-open-time',
        label: 'enter', effects: WINDOW_EFFECTS,
    },
    close: {
        key: 'fx-close', effectKey: 'fx-close-effect', timeKey: 'fx-close-time',
        label: 'leave', effects: WINDOW_EFFECTS,
    },
    minimize: {
        key: 'fx-minimize', effectKey: 'fx-minimize-effect', timeKey: 'fx-minimize-time',
        label: 'leave', effects: ['lamp', ...WINDOW_EFFECTS],
    },
    restore: {
        key: 'fx-restore', effectKey: 'fx-restore-effect', timeKey: 'fx-restore-time',
        label: 'enter', effects: ['lamp', ...WINDOW_EFFECTS],
    },
    maximize: {
        key: 'fx-maximize', effectKey: 'fx-maximize-effect', timeKey: 'fx-maximize-time',
        label: 'resize', effects: [
            'smooth', 'spring', 'crossfade', 'stretch', 'jelly', 'flip', 'shock', 'shine',
            'dissolve', 'mosaic', 'hexagons', 'burn', 'glitch',
        ],
    },
    move: {
        key: 'fx-move', effectKey: 'fx-move-effect',
        label: 'move', effects: ['wobbly', 'pendulum', 'tilt', 'lift', 'rubber', 'trail', 'sparks'],
    },
    // `closeKey`: whether an effect plays when it closes; `closeEffectKey`: which,
    // SAME for the one of the way in the other way round
    appsScreen: {
        key: 'fx-apps-screen', effectKey: 'fx-apps-screen-effect', timeKey: 'fx-apps-screen-time',
        closeKey: 'fx-apps-screen-close', closeEffectKey: 'fx-apps-screen-close-effect',
        closeTimeKey: 'fx-apps-screen-close-time', label: 'enter', effects: [...SCREEN_OWN, ...WINDOW_EFFECTS],
        own: SCREEN_OWN,
    },
    apps: {
        key: 'fx-apps', effectKey: 'fx-apps-effect', timeKey: 'fx-apps-time', closeKey: 'fx-apps-close',
        closeEffectKey: 'fx-apps-close-effect', closeTimeKey: 'fx-apps-close-time',
        label: 'enter', effects: APPS_EFFECTS,
    },
};

/**
 * The effect a component plays now, or null to leave it to GNOME: switched
 * off, or an id this component does not have.
 *
 * @param {Gio.Settings} settings - Windows FX settings
 * @param {string} name - key of COMPONENTS
 * @returns {{id: string, effect: object, time: number, options: object}|null}
 */
export function pickEffect(settings, name) {
    return settings.get_boolean(COMPONENTS[name].key) ? chosenEffect(settings, name) : null;
}

/**
 * As pickEffect(), for the way out of a component with a `closeKey`.
 *
 * With no time of its own it takes the time of the way in where it is the same
 * effect, and else the time of the effect it is.
 */
export function pickClose(settings, name) {
    const component = COMPONENTS[name];
    return settings.get_boolean(component.key) && settings.get_boolean(component.closeKey)
        ? chosenClose(settings, name) : null;
}

/** As pickClose(), but also for one that is switched off. */
export function chosenClose(settings, name) {
    const component = COMPONENTS[name];
    const own = settings.get_string(component.closeEffectKey);
    const id = own === SAME ? settings.get_string(component.effectKey) : own;
    if (!component.effects.includes(id))
        return null;
    const effect = EFFECTS[id];
    const time = settings.get_int(component.closeTimeKey) ||
        own === SAME && settings.get_int(component.timeKey) || effect.time;
    return {id, effect, time, options: readOptions(settings, name, id)};
}

/** As pickEffect(), but also for a component that is switched off. */
export function chosenEffect(settings, name) {
    const component = COMPONENTS[name];
    const id = settings.get_string(component.effectKey);
    if (!component.effects.includes(id))
        return null;
    const effect = EFFECTS[id];
    const time = component.timeKey ? settings.get_int(component.timeKey) || effect.time : 0;
    return {id, effect, time, options: readOptions(settings, name, id)};
}

/**
 * The actor properties of a `state`.
 *
 * @param {object} state - what a `state` of EFFECTS gave
 * @param {number[]} size - width and height of the window, px
 */
export function actorProps({way = [0, 0], distance = 0, full = false, ...props}, size) {
    // a screen that pushes another one out goes the whole way, however far that is
    const most = full ? Infinity : TRAVEL * distance;
    const [x, y] = way.map((share, i) =>
        Math.max(-most, Math.min(most, share * distance / 100 * size[i])));
    return {...REST, ...props, translation_x: x, translation_y: y};
}
