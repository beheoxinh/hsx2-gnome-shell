/**
 * Plays an effect on an actor. Knows nothing about windows or Main.wm: real
 * windows (windowAnimations.js) and the preview (preview.js) run this same
 * code, so the preview can not differ from what a window does.
 *
 * `onDone` runs once when the effect has ended or was interrupted. The actor
 * is then without effects but still in its end state; what happens to it
 * (hide, destroy, reset) is up to the caller, before the next frame.
 *
 * An effect can also go on from where another one was left, for the Show Apps
 * screen that is closed again while it opens: see `resume` of enter() and leave().
 */

import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';

import {easeDelayed} from '../../../../lib/delayedEase.js';
import {REST, actorProps} from './catalog.js';
import {lightColor} from './glowFrame.js';
import {lampSide} from './lamp.js';
import {MagicLampEffect} from './meshes.js';
import {PLAIN_BOUNCE} from './options.js';
import {createShader} from './shaders.js';

const EFFECT_NAME = 'hsx-fx';
const MIDDLE = [0.5, 0.5];
const LINEAR = Clutter.AnimationMode.LINEAR;
const FADE = Clutter.AnimationMode.EASE_OUT_QUAD;
/** the properties an effect with a `state` moves, and the name of the transition of a shader effect */
const STATE_PROPS = ['opacity', 'scale-x', 'scale-y', 'translation-x', 'translation-y', 'rotation-angle-z'];
const PROGRESS = `@effects.${EFFECT_NAME}.progress`;
/** shortest time of an effect that goes on from the middle, ms */
const MIN_RESUMED = 90;

/**
 * From nothing to the plain actor.
 *
 * @param {Clutter.Actor} actor - what to animate
 * @param {{effect: object, time: number, options: object}} pick - from pickEffect()
 * @param {object} env
 * @param {Gio.Settings} env.settings - Windows FX settings
 * @param {Function} env.lampTarget - () => [icon, monitor], rectangles in the
 *   coordinates of the actor's parent
 * @param {Function} env.onDone - see above
 * @param {number[]} [env.pivot] - what a state effect scales and turns about, as
 *   a share of the actor, the middle without it
 * @param {number[]} [env.origin] - where a shader that starts in one place
 *   starts, px inside the actor, the middle without it
 * @param {number} [env.seed] - the random seed of a shader effect, to play the
 *   same particles again when an effect goes on from the middle
 * @param {{gone: number}|null} [resume] - see leave()
 */
export function enter(actor, {effect, time, options}, env, resume = null) {
    actor.set_pivot_point(...env.pivot ?? MIDDLE);
    if (!effect.state) {
        if (!resume)
            actor.set({...REST, opacity: 255});
        progress(actor, parts(actor, effect, options, env), [resume?.gone ?? 1, 0], left(time, resume?.gone), env.onDone);
        return;
    }
    if (!resume)
        actor.set({...actorProps(effect.state(options), actor.get_size()), opacity: goneOpacity(effect)});
    ease(actor, REST, 255, left(time, resume?.gone), effect.enterMode, options, env.onDone);
}

/**
 * From the plain actor to nothing. Parameters as for enter().
 *
 * @param {{gone: number}|null} [resume] - how far from the plain actor it is
 *   now, 0 to 1: it goes on from there, over what is left of `time`
 */
export function leave(actor, {effect, time, options}, env, resume = null) {
    actor.set_pivot_point(...env.pivot ?? MIDDLE);
    if (!resume)
        actor.set({...REST, opacity: 255});
    if (!effect.state) {
        progress(actor, parts(actor, effect, options, env), [resume?.gone ?? 0, 1], left(time, 1 - (resume?.gone ?? 0)), env.onDone);
        return;
    }
    const state = effect.leaveState ?? effect.state;
    ease(actor, actorProps(state(options), actor.get_size()), goneOpacity(effect), left(time, resume ? 1 - resume.gone : 1),
        effect.leaveMode, options, env.onDone);
}

/**
 * What is behind an actor moves away as that comes, and back as it goes: the
 * effects with a `behind`. Over the same time and curve as enter() and leave().
 *
 * @param {Clutter.Actor} actor - what is behind, at rest before an effect
 * @param {{effect: object, time: number, options: object}} pick
 * @param {boolean} leaving - the one in front goes away
 * @param {{gone: number}|null} [resume] - as for leave(): from where it is
 */
export function behind(actor, {effect, time, options}, leaving, resume = null) {
    if (!effect.behind)
        return;
    const away = actorProps(effect.behind(options), actor.get_size());
    actor.set_pivot_point(...MIDDLE);
    if (!resume)
        actor.set(leaving ? away : {...REST, opacity: 255});
    actor.ease({
        ...leaving ? {...REST, opacity: 255} : {opacity: 255, ...away},
        duration: left(time, resume ? 1 - resume.gone : 1),
        mode: Clutter.AnimationMode[(leaving ? effect.leaveMode : effect.enterMode) ?? 'EASE_OUT_QUAD'],
    });
}

/**
 * How far from the plain actor an effect of enter() or leave() is, 0 to 1,
 * while it runs. 0 when none does.
 */
export function gone(actor) {
    const effect = actor.get_effect(EFFECT_NAME);
    if (effect)
        return effect.progress;
    return actor.get_transition('opacity') ? 1 - actor.opacity / 255 : 0;
}

/**
 * Stop an effect of enter() or leave() where it is: no more frames of it. The
 * actor keeps the look it has; its `onDone` is called before this returns,
 * so a caller that does not want it sets its own flag first.
 */
export function halt(actor) {
    for (const name of [PROGRESS, ...STATE_PROPS])
        actor.remove_transition(name);
}

/** a `solid` effect does not fade: one step, as the end of it is told by the opacity */
const goneOpacity = effect => effect.solid ? 254 : 0;

/** the time for the part of the way that is left, `share` of it, 1 when it starts anew */
const left = (time, share = 1) => share === 1 ? time : Math.max(MIN_RESUMED, Math.round(time * share));

/**
 * From one size to another. The actor has its new size already and is scaled
 * and moved back over the old one; `clone` shows the old content.
 *
 * @param {Clutter.Actor} actor - at its new size
 * @param {Clutter.Actor} clone - the old look, above the actor
 * @param {{x: number, y: number, width: number, height: number}} target - the
 *   new rectangle, in the coordinates of the clone's parent
 * @param {{effect: object, time: number, options: object}} pick - from pickEffect()
 * @param {{settings: Gio.Settings, onDone: Function}} env - as for enter()
 */
export function resize(actor, clone, target, {effect, time: duration, options}, {settings, onDone}) {
    const {shader, newShader, turns} = effect;
    // the last thing to stop ends the effect: the new look, where it plays
    // something, and else the old one
    let ended = false;
    const onOldGone = newShader ? () => {
        // stopped from outside, the old look may be the last to go
        if (ended)
            return;
        clone.hide();
        actor.opacity = 255;
    } : onDone;
    // an actor without opacity costs nothing
    if (turns)
        actor.opacity = 0;
    if (shader) {
        progress(clone, shaderParts(clone, shader, options, settings), [0, 1],
            turns ? duration / 2 : duration, onOldGone);
    } else {
        // quickly, where it would hide what the new one plays
        clone.ease({opacity: 0, duration: newShader ? duration / 3 : duration, mode: FADE, onStopped: onOldGone});
    }
    if (newShader) {
        // The second half of a turn waits by its progress, not with a delay:
        // Clutter does not tell when a transition is stopped before it starts,
        // and the shader would stay on the window.
        progress(actor, shaderParts(actor, newShader, options, settings), [turns ? 2 : 1, 0], duration, () => {
            ended = true;
            actor.opacity = 255;
            onDone();
        });
    }
    if (!effect.resizeMode) {
        actor.set({scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0});
        return;
    }
    const {resizeMode, perAxis} = effect;
    const mode = typeof resizeMode === 'function' ? resizeMode(options) : resizeMode;
    // While the size changes Clutter draws the window into the texture of its
    // shader for every frame, so a shader gets half of the time without that.
    const share = perAxis ? 1 / (2 - options.overlap / 100) : (shader || newShader) && !turns ? 0.5 : 1;
    const first = {duration: share * duration, mode: Clutter.AnimationMode[mode]};
    const second = perAxis ? {...first, delay: (1 - share) * duration} : first;
    const [across, down] = options.first ? [second, first] : [first, second];
    // one axis may be delayed, and another effect may cut in before it starts
    easeDelayed(clone, {x: target.x, scale_x: target.width / clone.width, ...across});
    easeDelayed(clone, {y: target.y, scale_y: target.height / clone.height, ...down});
    easeDelayed(actor, {scale_x: 1, translation_x: 0, ...across});
    easeDelayed(actor, {scale_y: 1, translation_y: 0, ...down});
    for (const moving of [clone, actor])
        bounceBy(moving, options, mode);
}

/** what an EASE_*_BACK curve may drive */
const BOUNCING = ['x', 'y', 'scale-x', 'scale-y', 'translation-x', 'translation-y'];
/** the control points that give the curves of Clutter, per percent of the option */
const OVERSHOOT = 0.56 / PLAIN_BOUNCE;

/** how far an EASE_*_BACK curve goes too far, for the effects with that option */
function bounceBy(actor, {bounce}, mode) {
    if (bounce === undefined || !mode.endsWith('_BACK'))
        return;
    const over = OVERSHOOT * bounce;
    const [a, b] = mode === 'EASE_IN_BACK' ? [[0.36, 0], [0.66, -over]] : [[0.34, 1 + over], [0.64, 1]];
    for (const name of BOUNCING) {
        actor.get_transition(name)?.set_cubic_bezier_progress(
            new Graphene.Point({x: a[0], y: a[1]}), new Graphene.Point({x: b[0], y: b[1]}));
    }
}

/**
 * Opacity runs on its own curve: a BACK curve overshoots, and Clutter stores
 * opacity in 8 bits, where 255 + 10 % is nearly transparent.
 */
function ease(actor, props, opacity, duration, mode = 'EASE_OUT_QUAD', options, onDone) {
    actor.ease({...props, duration, mode: Clutter.AnimationMode[mode]});
    bounceBy(actor, options, mode);
    // the end is tied to the opacity: nudge by 1/255 if already equal (e.g. a
    // solid effect reversed while still at 254) so Clutter always runs `duration`
    if (actor.opacity === opacity)
        actor.opacity = opacity === 255 ? 254 : opacity + 1;
    actor.ease({opacity, duration, mode: FADE, onStopped: onDone});
}

/**
 * Run the `progress` of a mesh or shader effect from one value to another.
 *
 * @param {Clutter.Actor} actor
 * @param {Clutter.Effect[]} effects - from parts()
 * @param {number[]} span - progress at the start and at the end
 * @param {number} duration - ms
 * @param {Function} onDone - as at the top
 */
function progress(actor, effects, [from, to], duration, onDone) {
    const main = effects.at(-1);
    main.progress = from;
    for (const effect of effects.slice(0, -1))
        actor.add_effect(effect);
    actor.add_effect_with_name(EFFECT_NAME, main);
    actor.ease_property(`@effects.${EFFECT_NAME}.progress`, to, {
        duration,
        mode: LINEAR,
        onStopped: () => {
            // no frame is drawn between this and onDone
            for (const effect of effects) {
                if (effect.get_actor())
                    actor.remove_effect(effect);
            }
            onDone();
        },
    });
}

/** the Clutter effects of a catalog entry, the one with the progress last */
function parts(actor, {lamp, shader}, options, {settings, lampTarget, seed, origin}) {
    if (!lamp)
        return shaderParts(actor, shader, options, settings, seed, origin);
    const [icon, monitor] = lampTarget();
    const win = {x: actor.x, y: actor.y, width: actor.width, height: actor.height};
    return [new MagicLampEffect(win, icon, lampSide(icon, monitor), options.bend)];
}

function shaderParts(actor, name, options, settings, seed = Math.floor(Math.random() * 1000), origin = undefined) {
    const {effect, room} = createShader(name, actor.width, actor.height, {
        grain: settings.get_int('fx-particle-size'),
        square: settings.get_string('fx-particle-shape') === 'square',
        color: lightColor(settings),
        direction: settings.get_string('fx-dust-direction'),
        seed,
        origin,
    }, options);
    return room ? [room, effect] : [effect];
}
