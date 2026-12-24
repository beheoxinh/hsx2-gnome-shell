/**
 * Windows FX: which effects exist and which window action can use which.
 * Pure data (no shell or GTK imports), shared by the shell side, the prefs
 * page and the tests. Effects are stored in the settings by id.
 *
 * An effect is one of
 *   state   - actor properties at the "gone" end, eased (transform on the GPU,
 *             no offscreen rendering)
 *   shader  - class of effect in shaders.js, driven by progress
 *   lamp    - magic lamp mesh towards the panel icon
 * Entering plays gone -> window, leaving plays window -> gone. `time` is the
 * duration in ms when the user leaves it on automatic. `uses` names the shared
 * options that change the effect: grain (particle size), shape (of the
 * particles), direction and color (of the light).
 *
 * Effects with a `resize` label take a window from one size to another. The
 * old look is laid over the new one and leaves by `shader`, or fades. More for
 * these:
 *   resizeMode - curve of the size; without it the new size is there at once
 *   perAxis    - first the width, then the height
 *   newShader  - played by the new look
 *   turns      - the new look starts when the old one has gone
 *
 * Effects with a `move` label play while a window is dragged. They have no
 * duration and are implemented in moveEffects.js by their id. `bends` marks
 * those that change the outline, so that the focus glow can not follow.
 */

/** a window at rest */
export const REST = Object.freeze({
    scale_x: 1, scale_y: 1, translation_y: 0, rotation_angle_z: 0,
});

/** longest vertical travel, px */
const MAX_TRAVEL = 160;

export const EFFECTS = {
    fade: {enter: 'Fade in', leave: 'Fade out', time: 200, state: {}},
    zoom: {
        enter: 'Zoom in', leave: 'Zoom out', time: 250,
        state: {scale_x: 0.7, scale_y: 0.7}, enterMode: 'EASE_OUT_EXPO', leaveMode: 'EASE_OUT_QUAD',
    },
    pop: {
        enter: 'Pop in', leave: 'Pop out', time: 280,
        state: {scale_x: 0.6, scale_y: 0.6}, enterMode: 'EASE_OUT_BACK', leaveMode: 'EASE_IN_BACK',
    },
    slide: {
        enter: 'Slide up', leave: 'Slide down', time: 260,
        state: {rise: 0.2}, enterMode: 'EASE_OUT_CUBIC', leaveMode: 'EASE_IN_CUBIC',
    },
    drop: {
        enter: 'Drop in', leave: 'Fall', time: 420,
        state: {rise: -0.2}, leaveState: {rise: 0.6, rotation_angle_z: 5},
        enterMode: 'EASE_OUT_BOUNCE', leaveMode: 'EASE_IN_QUAD',
    },
    fold: {
        enter: 'Unfold', leave: 'Fold', time: 260,
        state: {scale_y: 0.02}, enterMode: 'EASE_OUT_CUBIC', leaveMode: 'EASE_IN_CUBIC',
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
    // maximize only: the window goes from one size to another
    smooth: {resize: 'Smooth', time: 300, resizeMode: 'EASE_OUT_EXPO'},
    spring: {resize: 'Spring', time: 350, resizeMode: 'EASE_OUT_BACK'},
    crossfade: {resize: 'Cross-fade', time: 220},
    stretch: {resize: 'Width, then height', time: 420, resizeMode: 'EASE_OUT_CUBIC', perAxis: true},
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

/**
 * What a user can switch on and off. `label` names the EFFECTS field with the
 * text for that direction. Without a `timeKey` the user decides how long.
 */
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
};

/**
 * The effect a component plays now, or null to leave it to GNOME: switched
 * off, or an id this component does not have.
 *
 * @param {Gio.Settings} settings - Windows FX settings
 * @param {string} name - key of COMPONENTS
 * @returns {{id: string, effect: object, time: number}|null}
 */
export function pickEffect(settings, name) {
    return settings.get_boolean(COMPONENTS[name].key) ? chosenEffect(settings, name) : null;
}

/** As pickEffect(), but also for a component that is switched off. */
export function chosenEffect(settings, name) {
    const component = COMPONENTS[name];
    const id = settings.get_string(component.effectKey);
    if (!component.effects.includes(id))
        return null;
    const effect = EFFECTS[id];
    const time = component.timeKey ? settings.get_int(component.timeKey) || effect.time : 0;
    return {id, effect, time};
}

/**
 * Actor properties of a `state`. `rise` is a vertical offset as a fraction of
 * the window height.
 *
 * @param {object} state - from EFFECTS
 * @param {number} height - window height, px
 */
export function actorProps(state, height) {
    const {rise = 0, ...props} = state;
    const travel = Math.max(-MAX_TRAVEL, Math.min(MAX_TRAVEL, rise * height));
    return {...REST, ...props, translation_y: travel};
}
