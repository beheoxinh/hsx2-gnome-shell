/**
 * Plays an effect on an actor. Knows nothing about windows or Main.wm: real
 * windows (windowAnimations.js) and the preview (preview.js) run this same
 * code, so the preview can not differ from what a window does.
 *
 * `onDone` runs once when the effect has ended or was interrupted. The actor
 * is then without effects but still in its end state; what happens to it
 * (hide, destroy, reset) is up to the caller, before the next frame.
 */

import Clutter from 'gi://Clutter';

import {REST, actorProps} from './catalog.js';
import {lampSide} from './lamp.js';
import {MagicLampEffect} from './meshes.js';
import {createShader} from './shaders.js';

const EFFECT_NAME = 'hsx-fx';
const LINEAR = Clutter.AnimationMode.LINEAR;
const FADE = Clutter.AnimationMode.EASE_OUT_QUAD;

/**
 * From nothing to the plain actor.
 *
 * @param {Clutter.Actor} actor - what to animate
 * @param {{effect: object, time: number}} pick - from pickEffect()
 * @param {object} env
 * @param {Gio.Settings} env.settings - Windows FX settings
 * @param {Function} env.lampTarget - () => [icon, monitor], rectangles in the
 *   coordinates of the actor's parent
 * @param {Function} env.onDone - see above
 */
export function enter(actor, {effect, time}, env) {
    actor.set_pivot_point(0.5, 0.5);
    if (!effect.state) {
        actor.set({...REST, opacity: 255});
        progress(actor, effect, 1, 0, time, env);
        return;
    }
    actor.set({...actorProps(effect.state, actor.height), opacity: 0});
    ease(actor, REST, 255, time, effect.enterMode, env.onDone);
}

/** From the plain actor to nothing. Parameters as for enter(). */
export function leave(actor, {effect, time}, env) {
    actor.set_pivot_point(0.5, 0.5);
    actor.set({...REST, opacity: 255});
    if (!effect.state) {
        progress(actor, effect, 0, 1, time, env);
        return;
    }
    const state = effect.leaveState ?? effect.state;
    ease(actor, actorProps(state, actor.height), 0, time, effect.leaveMode, env.onDone);
}

/**
 * From one size to another. The actor has its new size already and is scaled
 * and moved back over the old one; `clone` shows the old content.
 *
 * @param {Clutter.Actor} actor - at its new size
 * @param {Clutter.Actor} clone - the old look, above the actor
 * @param {{x: number, y: number, width: number, height: number}} target - the
 *   new rectangle, in the coordinates of the clone's parent
 * @param {{effect: object, time: number}} pick - from pickEffect()
 * @param {Function} onDone - see above
 */
export function resize(actor, clone, target, {effect, time: duration}, onDone) {
    // the old size fades out above the new one; its end ends the effect
    clone.ease({opacity: 0, duration, mode: FADE, onStopped: onDone});
    if (!effect.resizeMode) {
        actor.set({scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0});
        return;
    }
    const mode = Clutter.AnimationMode[effect.resizeMode];
    clone.ease({
        x: target.x,
        y: target.y,
        scale_x: target.width / clone.width,
        scale_y: target.height / clone.height,
        duration,
        mode,
    });
    actor.ease({scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0, duration, mode});
}

/**
 * Opacity runs on its own curve: a BACK curve overshoots, and Clutter stores
 * opacity in 8 bits, where 255 + 10 % is nearly transparent.
 */
function ease(actor, props, opacity, duration, mode, onDone) {
    actor.ease({...props, duration, mode: Clutter.AnimationMode[mode ?? 'EASE_OUT_QUAD']});
    // the end is tied to the opacity: it always changes, while a property
    // that keeps its value may get no transition and stop at once
    actor.ease({opacity, duration, mode: FADE, onStopped: onDone});
}

/** a mesh or shader effect */
function progress(actor, effect, from, to, duration, {settings, lampTarget, onDone}) {
    const parts = effect.lamp ? [lamp(actor, lampTarget())] : shader(actor, effect.shader, settings);
    const main = parts.at(-1);
    main.progress = from;
    for (const part of parts.slice(0, -1))
        actor.add_effect(part);
    actor.add_effect_with_name(EFFECT_NAME, main);
    actor.ease_property(`@effects.${EFFECT_NAME}.progress`, to, {
        duration,
        mode: LINEAR,
        onStopped: () => {
            // no frame is drawn between this and onDone
            for (const part of parts) {
                if (part.get_actor())
                    actor.remove_effect(part);
            }
            onDone();
        },
    });
}

function shader(actor, name, settings) {
    const {effect, room} = createShader(name, actor.width, actor.height, {
        grain: settings.get_int('fx-particle-size'),
        direction: settings.get_string('fx-dust-direction'),
        seed: Math.floor(Math.random() * 1000),
    });
    return room ? [room, effect] : [effect];
}

function lamp(actor, [icon, monitor]) {
    const win = {x: actor.x, y: actor.y, width: actor.width, height: actor.height};
    return new MagicLampEffect(win, icon, lampSide(icon, monitor));
}
