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
 * options that change the effect: grain (particle size) and direction.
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
    dissolve: {enter: 'Materialize', leave: 'Dissolve', time: 450, shader: 'dissolve', uses: ['grain']},
    burn: {enter: 'Form from embers', leave: 'Burn away', time: 650, shader: 'burn', uses: ['grain']},
    dust: {
        enter: 'Gather from dust', leave: 'Disintegrate into dust', time: 800,
        shader: 'dust', uses: ['grain', 'direction'],
    },
    smoke: {enter: 'Condense', leave: 'Evaporate', time: 750, shader: 'smoke', uses: ['grain']},
    scatter: {enter: 'Assemble from particles', leave: 'Scatter into particles', time: 650, shader: 'scatter', uses: ['grain']},
    vortex: {enter: 'Swirl out', leave: 'Swirl into a point', time: 650, shader: 'vortex', uses: ['grain']},
    mosaic: {enter: 'Sharpen from mosaic', leave: 'Break into mosaic', time: 450, shader: 'mosaic'},
    melt: {enter: 'Rise', leave: 'Melt down', time: 650, shader: 'melt', uses: ['grain']},
    lamp: {enter: 'Magic lamp', leave: 'Magic lamp', time: 450, lamp: true},
    // maximize only: the window goes from one size to another
    smooth: {resize: 'Smooth', time: 300, resizeMode: 'EASE_OUT_EXPO'},
    spring: {resize: 'Spring', time: 350, resizeMode: 'EASE_OUT_BACK'},
    crossfade: {resize: 'Cross-fade', time: 220},
};

const WINDOW_EFFECTS = [
    'fade', 'zoom', 'pop', 'slide', 'drop', 'fold',
    'dissolve', 'burn', 'dust', 'smoke', 'scatter', 'vortex', 'mosaic', 'melt',
];

/**
 * What a user can switch on and off. `label` names the EFFECTS field with the
 * text for that direction.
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
        label: 'resize', effects: ['smooth', 'spring', 'crossfade'],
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
    return {id, effect, time: settings.get_int(component.timeKey) || effect.time};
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
