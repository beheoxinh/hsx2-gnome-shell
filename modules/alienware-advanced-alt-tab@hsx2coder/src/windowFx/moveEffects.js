/**
 * The effects of a window that is being dragged. windowMoves.js runs them on
 * real windows and preview.js on the sample window.
 *
 * All have the same few methods: windowMoved() for every step of the window,
 * grab() and release() for the button, remove() to take the effect away at
 * once. After a release `onSettled` is called when the window is at rest.
 * windowResized() exists only where the effect can go on after a jump, and
 * restack() only where the effect has an actor next to the window.
 *
 * Each runs on a timeline that stops as soon as nothing moves, also while the
 * button is still held.
 */

import Clutter from 'gi://Clutter';

import {REST} from './catalog.js';
import {WobblyEffect} from './meshes.js';
import {Drag, Speed, Spring, pendulumAngle, tiltAngles} from './moveModels.js';
import {createPlane} from './shaders.js';
import {SparkMotion} from './sparkMotion.js';
import {Motion} from './motion.js';

const EFFECT_NAME = 'hsx-fx-move';
/** seconds in which the fixed point follows to where a window is grabbed anew */
const PIVOT_TIME = 0.06;

/** percent for the user -> damping of a spring */
const dampingOf = bounce => 1 - bounce / 100;

class Wobbly {
    constructor(actor, {options, grab, onSettled}) {
        this._actor = actor;
        this._effect = new WobblyEffect(options, actor.width, actor.height, onSettled);
        actor.add_effect_with_name(EFFECT_NAME, this._effect);
        this.grab(grab);
    }

    grab([tx, ty]) {
        this._effect.grab(tx, ty);
    }

    release() {
        this._effect.release();
    }

    windowMoved(dx, dy) {
        this._effect.windowMoved(dx, dy);
    }

    windowResized(width, height) {
        this._effect.windowResized(width, height);
    }

    remove() {
        this._actor.remove_effect(this._effect);
    }
}

/**
 * Springs that follow the speed, or the button, and move the whole window
 * around the grabbed point. That point stays under the pointer.
 */
class SpringMotion extends Motion {
    /** @param {Spring[]} springs */
    constructor(actor, env, springs) {
        super(actor, env);
        this.springs = springs;
        this.strength = env.strength;
        this.options = env.options;
        this.point = env.grab;
        this._pivot = [...env.grab];
        this._speed = new Speed();
        this._free = 0;
        actor.set_pivot_point(...env.grab);
    }

    /**
     * Another fixed point moves the picture of a window that is turned or
     * scaled. It may be, from the last drag, so the point goes there bit by
     * bit instead of at once.
     */
    grab(point) {
        super.grab(point);
        this.point = point;
        this.run();
    }

    /** @returns {boolean} whether the fixed point has arrived */
    _followGrab(seconds) {
        const pivot = this._pivot;
        if (pivot.every((v, i) => v === this.point[i]))
            return true;
        const left = Math.exp(-seconds / PIVOT_TIME);
        this.point.forEach((v, i) => {
            pivot[i] = Math.abs(v - pivot[i]) < 0.001 ? v : v + (pivot[i] - v) * left;
        });
        this.pivot(...pivot);
        return false;
    }

    pivot(tx, ty) {
        this.actor.set_pivot_point(tx, ty);
    }

    windowMoved(dx, dy) {
        this._speed.moved(dx, dy);
        this.run();
    }

    advance(seconds) {
        this._speed.advance(seconds);
        this._free = this.held ? 0 : this._free + seconds;
        const targets = this.targets(this._speed);
        this.springs.forEach((spring, i) => {
            spring.target = targets[i];
            spring.advance(seconds, this._free);
        });
        const arrived = this._followGrab(seconds);
        const settled = arrived && this._speed.still && this.springs.every(s => s.settled);
        this.show(this.springs.map(s => settled ? s.target : s.value));
        return settled;
    }

    remove() {
        super.remove();
        this.actor.set({...REST});
        this.actor.set_pivot_point(0, 0);
    }
}

class Pendulum extends SpringMotion {
    constructor(actor, env) {
        super(actor, env, [new Spring(1.5, dampingOf(env.options.bounce), 0.02)]);
    }

    targets(speed) {
        const {width, height} = this.actor;
        return [pendulumAngle(speed, this.strength, this.options.angle, this.point, [width, height])];
    }

    show([angle]) {
        this.actor.rotation_angle_z = angle;
    }
}

class Tilt extends SpringMotion {
    constructor(actor, env) {
        super(actor, env, [0, 1].map(() => new Spring(2, dampingOf(env.options.bounce), 0.04)));
        this._plane = createPlane(actor.width, actor.height);
        this._plane.pivot(...env.grab);
        actor.add_effect(this._plane.room);
        actor.add_effect_with_name(EFFECT_NAME, this._plane.effect);
    }

    pivot(tx, ty) {
        this._plane.pivot(tx, ty);
    }

    targets(speed) {
        return tiltAngles(speed, this.strength, this.options.angle);
    }

    show([aroundX, aroundY]) {
        this._plane.turn(aroundX, aroundY);
    }

    remove() {
        super.remove();
        this.actor.remove_effect(this._plane.effect);
        this.actor.remove_effect(this._plane.room);
    }
}

class Lift extends SpringMotion {
    constructor(actor, env) {
        super(actor, env, [new Spring(2.4, dampingOf(env.options.bounce), 0.0004)]);
    }

    targets() {
        return [this.held ? this.options.size / 100 : 0];
    }

    show([more]) {
        this.actor.set({scale_x: 1 + more, scale_y: 1 + more});
    }
}

class Rubber extends SpringMotion {
    constructor(actor, env) {
        const {stretch, bounce} = env.options;
        super(actor, env, [actor.width, actor.height].map(size =>
            new Drag(4.2 - 0.22 * env.strength, dampingOf(bounce), stretch / 100 * size)));
    }

    windowMoved(dx, dy) {
        [dx, dy].forEach((step, i) => this.springs[i].moved(step));
        // in this very frame, or the end behind would jump ahead with the window
        this.show(this.springs.map(s => s.value));
        this.run();
    }

    targets() {
        return [0, 0];
    }

    /** what it gains in one direction it loses in the other */
    show(behind) {
        const {actor, springs} = this;
        const [x, y] = [actor.width, actor.height].map((size, i) =>
            Math.min(Math.abs(behind[i]), springs[i].limit) / size);
        actor.set({scale_x: 1 + x - 0.5 * y, scale_y: 1 + y - 0.5 * x});
    }
}

/** Each picture runs after the one before it, the first after the window. */
class Trail extends Motion {
    constructor(actor, env) {
        super(actor, env);
        const {delay, count, opacity} = env.options;
        this._delay = delay / 1000;
        // nearest first
        this._opacities = Array.from({length: count}, (_, i) =>
            2.55 * opacity * (1 - i / (count + 0.5)) ** 1.2);
        // not seen before the first step has put them in place
        this._clones = this._opacities.map(() => new Clutter.Clone({source: actor, opacity: 0}));
        const {x, y} = actor;
        this._places = this._opacities.map(() => [x, y]);
        // the farthest at the bottom
        [...this._clones].reverse().forEach(clone => this.layer.add_child(clone));
        this.restack();
        this.grab(env.grab);
    }

    windowMoved() {
        this.run();
    }

    advance(seconds) {
        const share = 1 - Math.exp(-seconds / this._delay);
        let ahead = [this.actor.x, this.actor.y];
        const start = ahead;
        let far = 0;
        this._places.forEach((place, i) => {
            place[0] += (ahead[0] - place[0]) * share;
            place[1] += (ahead[1] - place[1]) * share;
            ahead = place;
            const distance = Math.hypot(place[0] - start[0], place[1] - start[1]);
            far = Math.max(far, distance);
            // no sudden start, and nothing under a window that stands still
            this._clones[i].set({
                translation_x: place[0], translation_y: place[1],
                opacity: this._opacities[i] * Math.min(1, distance / 60),
            });
        });
        return far < 0.5;
    }
}

const MOVES = {wobbly: Wobbly, pendulum: Pendulum, tilt: Tilt, lift: Lift, rubber: Rubber, trail: Trail, sparks: SparkMotion};

/**
 * @param {string} id - effect of the component `move` in catalog.js
 * @param {Clutter.Actor} actor - the window, at rest
 * @param {object} env
 * @param {Gio.Settings} env.settings - Windows FX settings
 * @param {number} env.strength - 1..10
 * @param {object} env.options - of this effect, from chosenEffect()
 * @param {number[]} env.grab - grabbed point, 0..1 in the window
 * @param {number[]} env.margins - px of the actor outside the visible window:
 *   left, top, right, bottom
 * @param {Function} env.onSettled - see above; remove() is up to the caller
 */
export const startMove = (id, actor, env) => new MOVES[id](actor, env);
