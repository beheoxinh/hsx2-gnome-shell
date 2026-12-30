/**
 * Plays an effect of the Show Apps screen on a grid of icons.
 *
 * Two kinds of effect: those of a window, that play on the whole grid as if it
 * was one picture (player.js), and those of the icons, where every icon moves
 * on its own, one after another (iconMotion.js). The grid and its icons are
 * given by the caller, so that the preview in the settings plays the same
 * code on a model of the screen.
 *
 * A Play can be stopped in the middle (halt()) and the next one can go on from
 * there with the `resume` it gave: that is what a screen that is opened and
 * closed again within a moment needs.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {REST} from './catalog.js';
import {planIcons, random} from './iconMotion.js';
import {enter, gone, halt, leave} from './player.js';

const MODES = Clutter.AnimationMode;
const FADE = MODES.EASE_OUT_QUAD;
/** what an icon moves, as its properties */
const MOVED = ['scale-x', 'scale-y', 'translation-x', 'translation-y', 'rotation-angle-x', 'rotation-angle-y', 'rotation-angle-z', 'opacity'];
const ICON_REST = {...REST, rotation_angle_x: 0, rotation_angle_y: 0, opacity: 255};
/** an icon gets solid before it has arrived: share of the duration of its motion */
const FADE_SHARE = 0.6;
/** the Timeline of a play ends this long after the last icon, ms: the icons are then at their end for sure */
const MARGIN = 40;
/** a mid-way icon is at its place when it is nearer than this, px or degrees or percent of 1 */
const NEAR = 0.01;
/** shortest fade of an icon, ms */
const MIN_FADE = 60;

/** longest time of an effect on the way out, ms: what GNOME takes to leave the overview */
export const LEAVE_CAP = 250;

/** the properties of the icon look that a plan calls `from` */
function lookOf({scale, ...props}) {
    return {...ICON_REST, ...props, ...scale === undefined ? {} : {scale_x: scale, scale_y: scale}, opacity: 0};
}

/**
 * Move an icon with the transitions of Clutter itself. ease() of GNOME Shell
 * does the same for three times the time (4.5 ms against 1.3 ms for a page of
 * 24 icons), and keeps handlers for a delayed one that is removed. The setters
 * used here already follow the animation speed of the Shell.
 */
function animate(icon, props, delay, duration, mode) {
    for (const name of Object.keys(props))
        icon.remove_transition(name.replaceAll('_', '-'));
    icon.save_easing_state();
    icon.set_easing_delay(Math.round(delay));
    icon.set_easing_duration(Math.round(duration));
    icon.set_easing_mode(mode);
    icon.set(props);
    icon.restore_easing_state();
}

const sameLook = (icon, look) =>
    Object.entries(look).every(([name, value]) => Math.abs(icon[name] - value) <= NEAR * (name === 'opacity' ? 255 : 1));

export class Play {
    /**
     * @param {object} target - what the effect plays on
     * @param {Clutter.Actor} target.box - the whole grid
     * @param {Clutter.Actor[]} target.items - its icons, those on show
     * @param {number} target.cols - icons in a row
     * @param {number[][]} [target.points] - the centre of each icon, in the
     *   same coordinates as `origin`
     * @param {number[]} [target.origin] - where the screen comes from: the Show Apps button
     * @param {Function} [target.lampTarget] - for the lamp, as in windowAnimations.js
     * @param {{effect: object, time: number, options: object}} pick - from pickEffect()
     * @param {object} env
     * @param {Gio.Settings} env.settings
     * @param {boolean} env.leaving - the screen goes away
     * @param {object|null} [env.resume] - what halt() of the play it goes on from gave
     * @param {Function} env.onDone - the play is over: the grid is in its end
     *   look, to be changed before the next frame
     */
    constructor(target, pick, {settings, leaving, resume = null, onDone}) {
        this._target = target;
        this._pick = pick;
        this._settings = settings;
        this._leaving = leaving;
        this._resume = resume;
        this._onDone = onDone;
        this.seed = resume?.seed ?? Math.floor(Math.random() * 1000);
        this._running = false;
        this._timeline = null;
        this._icons = null;
        this._pivot = null;
    }

    get running() {
        return this._running;
    }

    get leaving() {
        return this._leaving;
    }

    /**
     * @returns {boolean} false when there is nothing to play, because it is at
     *   its end already: nothing was changed and onDone will not be called
     */
    start() {
        this._running = true;
        const started = this._pick.effect.icons ? this._startIcons() : this._startGrid();
        this._running = started;
        return started;
    }

    /**
     * Stop now, where it is. onDone is not called. The next play takes over
     * what this one has changed on the actors (their pivots), so that it can
     * put them back, and this one lets go of them.
     * @returns {{gone: number, seed: number, pivot: number[]|null, pivots: Map|null}} for the
     *   `resume` of the next play
     */
    halt() {
        const where = this._pick.effect.icons ? 0 : gone(this._target.box);
        this._stop();
        const {_pivot: pivot, _icons: pivots} = this;
        this._pivot = null;
        this._icons = null;
        for (const icon of pivots?.keys() ?? [])
            icon.disconnectObject(this);
        return {gone: where, seed: this.seed, pivot, pivots};
    }

    _stop() {
        this._running = false;
        this._stopIcons();
        halt(this._target.box);
    }

    /** The actors are gone: let go of them without touching them. */
    forget() {
        this._running = false;
        if (this._timeline) {
            const timeline = this._timeline;
            this._timeline = null;
            timeline.stop();
            timeline.run_dispose();
        }
        this._icons = null;
        this._pivot = null;
    }

    /** Everything as it was before: also for a play that is over. */
    reset() {
        const {box} = this._target;
        this._stop();
        box.set({...ICON_REST});
        if (this._pivot)
            box.set_pivot_point(...this._pivot);
        this._pivot = null;
        for (const [icon, pivot] of this._icons ?? []) {
            icon.disconnectObject(this);
            icon.set({...ICON_REST});
            icon.set_pivot_point(...pivot);
        }
        this._icons = null;
    }

    _startGrid() {
        const {box, lampTarget} = this._target;
        this._pivot = this._resume?.pivot ?? box.get_pivot_point();
        const run = this._leaving ? leave : enter;
        run(box, this._pick, {
            settings: this._settings, lampTarget, seed: this.seed,
            onDone: () => {
                if (!this._running)
                    return;
                this._running = false;
                this._onDone();
            },
        }, this._resume);
        return true;
    }

    _startIcons() {
        const {items, cols, points, origin, box} = this._target;
        const {effect, time, options} = this._pick;
        const resumed = this._resume !== null;
        const plan = planIcons(effect.icons, options, {count: items.length, cols, points, origin},
            {time, leaving: this._leaving, resumed, rand: random(this.seed)});
        // the pivot an icon had before the first play, which an icon that is on its way no longer shows
        const pivots = this._resume?.pivots;
        this._icons = new Map(items.map(icon => [icon, pivots?.get(icon) ?? icon.get_pivot_point()]));
        // icons of the first play that this one does not move (another page was turned to): put back with the rest
        for (const [icon, pivot] of pivots ?? []) {
            if (this._icons.has(icon))
                continue;
            this._icons.set(icon, pivot);
            icon.connectObject('destroy', () => this._icons?.delete(icon), this);
        }
        let ends = 0;
        items.forEach((icon, i) => {
            icon.connectObject('destroy', () => this._icons?.delete(icon), this);
            icon.set_pivot_point(0.5, 0.5);
            const {delay, duration, from, mode} = plan[i];
            const look = lookOf(from);
            const end = this._leaving ? look : ICON_REST;
            // a plan that goes on leaves the icons that are at their end where they are
            if (resumed && sameLook(icon, end))
                return;
            if (!this._leaving && !resumed)
                icon.set(look);
            animate(icon, withoutOpacity(end), delay, duration, Clutter.AnimationMode[mode]);
            animate(icon, {opacity: end.opacity}, delay, Math.max(MIN_FADE, FADE_SHARE * duration), FADE);
            ends = Math.max(ends, delay + duration);
        });
        if (!ends)
            return false;
        // one clock for the end of all the icons
        const timeline = new Clutter.Timeline({actor: box,
            duration: Math.max(1, Math.round((ends + MARGIN) * St.Settings.get().slow_down_factor))});
        this._timeline = timeline;
        timeline.connect('completed', () => {
            if (this._timeline !== timeline)
                return;
            this._timeline = null;
            this._running = false;
            // not inside its own signal
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => (timeline.run_dispose(), GLib.SOURCE_REMOVE));
            this._onDone();
        });
        timeline.start();
        return true;
    }

    _stopIcons() {
        if (this._timeline) {
            const timeline = this._timeline;
            this._timeline = null;
            timeline.stop();
            timeline.run_dispose();
        }
        for (const icon of this._icons?.keys() ?? []) {
            for (const name of MOVED)
                icon.remove_transition(name);
        }
    }
}

const withoutOpacity = ({opacity, ...props}) => props;
