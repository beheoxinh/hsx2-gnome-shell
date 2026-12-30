/**
 * The way into the Show Apps screen from the desktop, and out of it again: the
 * whole screen as one surface, over a picture of the desktop.
 *
 * GNOME moves every part of the overview on its own way there: windows shrink,
 * the grid slides up. Here that way is taken as done at once, so that the
 * screen is complete from the first frame, and it is the screen as a whole
 * that comes. Three methods of the controls of the overview are wrapped, on that
 * one object only, and GNOME's own are still what sets its state:
 *
 *   animateToOverview   - GNOME's way there is ended as it starts, and GNOME
 *     is told that the screen is shown when the effect has ended.
 *   animateFromOverview - GNOME's way back is only begun when the effect has
 *     ended, and ended at once.
 *   gestureBegin        - an effect that runs ends first, as GNOME cuts its own
 *     way short when fingers land on the touchpad. Without that the state of
 *     the overview breaks, and it can not be opened again.
 *
 * So only opening from the desktop straight into the grid, and leaving from
 * the grid, are touched: the window overview, a swipe on the touchpad, search
 * and the way between window overview and grid stay GNOME's.
 *
 *   - Below the screen is a clone of the windows and the wallpaper; the panels
 *     are above, as always.
 *   - Closed again while it opens, the screen goes back from where it is.
 *     Shown again while it goes, it is gone at once and GNOME takes over.
 *   - Whatever ends an effect early, GNOME is told what it waits for, once;
 *     a guard does it when the end of an effect never comes.
 *   - The icons of the grid (appGrid.js) come after the screen, and go before
 *     it: the two never play at the same time.
 *
 * Nothing runs while the screen is not coming or going.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';

import {AppsButton} from './appsButton.js';
import {REST, pickClose, pickEffect} from './catalog.js';
import {behind, enter, gone, halt, leave} from './player.js';

/** the way out is no longer than this with no time set for it, ms: the keyboard is the screen's until it is gone */
export const LEAVE_CAP = 600;
/** what the icons may take before the screen goes, ms */
export const ICONS_CAP = 300;
/** how long after its end an effect is given up on, ms */
const GUARD = 1000;

export class AppScreenFx {
    /**
     * @param {Gio.Settings} settings - Windows FX settings
     * @param {object} [hooks] - for the icons of the grid
     * @param {Function} [hooks.coming] - (on) => whether the screen is about to
     *   come by an effect of this
     * @param {Function} [hooks.came] - () => it has come, or the effect was cut short
     * @param {Function} [hooks.leaving] - (most ms) => the screen is about to go,
     *   and GNOME's own state says so only when it has gone; gives the ms to
     *   wait before it does
     */
    constructor(settings, {coming = () => {}, came = () => {}, leaving = () => 0} = {}) {
        this._settings = settings;
        this._hooks = {coming, came, leaving};
        this._button = new AppsButton();
        this._controls = null;
        this._adj = null;
        this._patched = [];
        // the effect that runs: {leaving, pick, seed, done, token, wait, guard}
        this._run = null;
        this._picture = null;
        this._token = 0;
        this._started = false;
        // the overview is destroyed at shutdown, before anything is told
        this._destroyed = false;
    }

    start() {
        if (this._started)
            return;
        const controls = Main.overview._overview?.controls ?? Main.overview._overview?._controls;
        if (typeof controls?.animateToOverview !== 'function' ||
            typeof controls.animateFromOverview !== 'function' ||
            typeof controls.gestureBegin !== 'function' ||
            typeof controls._stateAdjustment?.remove_transition !== 'function' || !Main.layoutManager.overviewGroup) {
            console.warn('[windows-fx] Show Apps screen effects not started, GNOME Shell has no overview they know');
            return;
        }
        this._started = true;
        this._destroyed = false;
        this._controls = controls;
        this._adj = controls._stateAdjustment;
        this._wrap('animateToOverview', (stock, state, callback) => this._open(stock, state, callback));
        this._wrap('animateFromOverview', (stock, callback) => this._close(stock, callback));
        this._wrap('gestureBegin', (stock, tracker) => {
            this._finish();
            return stock(tracker);
        });
        Main.layoutManager.overviewGroup.connectObject('destroy', () => this._onDestroyed(), this);
    }

    stop() {
        if (!this._started)
            return;
        // first: what GNOME is told below may come back into the wrappers
        this._started = false;
        this._unwrap();
        if (!this._destroyed) {
            Main.layoutManager.overviewGroup.disconnectObject(this);
            this._finish();
        }
        this._button.forget(this._destroyed);
        this._controls = this._adj = this._run = this._picture = null;
    }

    /** whether an effect is running */
    get busy() {
        return this._run !== null;
    }

    _onDestroyed() {
        this._destroyed = true;
        this._token++;
        this._disarm(this._run);
        this._run = null;
        this._picture = null;
        global.stage.disconnectObject(this);
    }

    /** a method of the controls, on this object only: the stock one is handed on */
    _wrap(name, handler) {
        const controls = this._controls;
        const own = Object.getOwnPropertyDescriptor(controls, name);
        const stock = controls[name];
        const self = this;
        const wrapper = function (...args) {
            if (!self._started || this !== controls)
                return stock.apply(this, args);
            const call = (...given) => stock.apply(this, given);
            try {
                return handler(call, ...args);
            } catch (e) {
                logError(e, '[windows-fx] Show Apps screen');
                self._finish(false);
                return call(...args);
            }
        };
        controls[name] = wrapper;
        this._patched.push({name, own, wrapper});
    }

    _unwrap() {
        const controls = this._controls;
        for (const {name, own, wrapper} of this._patched.splice(0)) {
            // somebody else that has patched it since keeps what it has, and ours then lets everything through
            if (this._destroyed || controls[name] !== wrapper)
                continue;
            if (own)
                Object.defineProperty(controls, name, own);
            else
                delete controls[name];
        }
    }

    /** the effect to play, or null to leave it to GNOME */
    _choose(leaving) {
        if (!St.Settings.get().enable_animations)
            return null;
        if (!leaving)
            return pickEffect(this._settings, 'appsScreen');
        const pick = pickClose(this._settings, 'appsScreen');
        if (!pick || this._settings.get_int('fx-apps-screen-close-time'))
            return pick;
        return {...pick, time: Math.min(pick.time, LEAVE_CAP)};
    }

    _open(stock, state, callback) {
        const pick = state === ControlsState.APP_GRID ? this._choose(false) : null;
        // what is left of a way out ends here, GNOME is past it
        this._finish(false);
        this._hooks.coming(Boolean(pick));
        if (!pick)
            return stock(state, callback);
        // GNOME's own, so that its button and state are set; its way there is then done
        stock(state, () => {});
        this._adj.remove_transition('value');
        this._adj.value = state;
        this._start(pick, false, callback);
        return undefined;
    }

    _close(stock, callback) {
        const running = this._take();
        const onGrid = running ||
            this._adj.value === ControlsState.APP_GRID && !this._adj.gestureInProgress &&
            !this._adj.get_transition('value');
        const pick = onGrid ? this._choose(true) : null;
        if (!pick) {
            // closed while it opens, and no effect for that: as GNOME would
            this._reset();
            this._hooks.coming(false);
            return stock(callback);
        }
        const done = () => {
            stock(callback);
            // GNOME's way back is done as it starts: the state, then the end of its transition
            this._adj.value = ControlsState.HIDDEN;
            this._adj.remove_transition('value');
        };
        // from where a way in was left, with the same effect
        const taken = running
            ? {...running.pick, time: Math.min(running.pick.time, LEAVE_CAP)} : pick;
        this._start(taken, true, done, running);
        return undefined;
    }

    /**
     * @param {object} pick - from pickEffect()
     * @param {boolean} leaving
     * @param {Function} done - tells GNOME, once
     * @param {object|null} [taken] - from _take()
     */
    _start(pick, leaving, done, taken = null) {
        const seed = taken?.seed ?? Math.floor(Math.random() * 1000);
        const run = {leaving, pick, seed, done, token: ++this._token, wait: 0, guard: 0};
        this._run = run;
        global.stage.connectObject('before-update', () => this._watch(), this);
        // the icons go before the screen; turned back half way, it goes at once
        const first = leaving ? this._hooks.leaving(ICONS_CAP) : 0;
        const wait = taken ? 0 : first;
        const slow = St.Settings.get().slow_down_factor;
        run.guard = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round((wait + pick.time) * slow) + GUARD, () => {
            run.guard = 0;
            console.warn(`[windows-fx] Show Apps screen effect did not end, given up: ${pick.id}`);
            this._finish();
            return GLib.SOURCE_REMOVE;
        });
        if (!wait) {
            this._play(run, taken);
            return;
        }
        run.wait = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(wait * slow), () => {
            run.wait = 0;
            try {
                this._play(run, null);
            } catch (e) {
                logError(e, '[windows-fx] Show Apps screen');
                this._finish();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    /** the effect of a run, on the screen and on what is behind it */
    _play(run, taken) {
        const {pick, leaving, seed, token} = run;
        const group = Main.layoutManager.overviewGroup;
        const desktop = this._desktop();
        const button = this._button.rect();
        const [width, height] = group.get_size();
        const centre = [button.x + button.width / 2 - group.x, button.y + button.height / 2 - group.y];
        const fromButton = pick.effect.from === 'button';
        const env = {
            settings: this._settings,
            seed,
            pivot: fromButton ? [centre[0] / width, centre[1] / height] : undefined,
            origin: fromButton ? centre : undefined,
            lampTarget: () => [button, Main.layoutManager.primaryMonitor],
            onDone: () => this._ended(token),
        };
        behind(desktop, pick, leaving, taken?.resume);
        (leaving ? leave : enter)(group, pick, env, taken?.resume ?? null);
    }

    /** the timers of a run */
    _disarm(run) {
        for (const name of ['wait', 'guard']) {
            if (run?.[name]) {
                GLib.source_remove(run[name]);
                run[name] = 0;
            }
        }
    }

    /**
     * The windows and the wallpaper below the screen: GNOME hides them while it
     * is shown. Above window_group, so that what is drawn over that (an audio
     * visualizer) stays over it.
     */
    _desktop() {
        if (!this._picture) {
            const source = global.window_group;
            // the box of an effect on it: the size of the desktop, which window_group does not tell
            const [width, height] = global.stage.get_size();
            this._picture = new Clutter.Actor({name: 'hsxScreenDesktop', width, height});
            const clone = new Clutter.Clone({source});
            // at its own size, so that it is painted as it is
            clone.set_size(...source.get_size());
            this._picture.add_child(clone);
            Main.layoutManager.uiGroup.insert_child_above(this._picture, source);
        }
        return this._picture;
    }

    /** the screen was asked to go while it comes, or to come while it goes */
    _watch() {
        const run = this._run;
        if (!run || Main.overview._shown === !run.leaving)
            return;
        if (run.leaving) {
            this._finish();
            return;
        }
        // GNOME calls animateFromOverview() in this: _close() takes over from where the screen is
        run.done();
        if (this._run === run)
            this._finish(false);
    }

    /** the effect of a run has come to its end */
    _ended(token) {
        if (this._run?.token === token)
            this._finish();
    }

    /**
     * End what runs where it is, and hand it over: the next effect goes on from
     * there. GNOME is not told, that is up to the caller.
     */
    _take() {
        const run = this._run;
        if (!run)
            return null;
        // before the effect is stopped: that calls back
        this._run = null;
        this._token++;
        this._disarm(run);
        const group = Main.layoutManager.overviewGroup;
        const [, height] = group.get_size();
        const amount = run.pick.effect.solid
            ? Math.min(1, Math.abs(group.translation_y) / height) : gone(group);
        halt(group);
        this._picture?.remove_all_transitions();
        return {...run, resume: {gone: amount}};
    }

    /**
     * Back to GNOME as it is, whatever runs.
     * @param {boolean} [tell] - GNOME waits for the end of this run
     */
    _finish(tell = true) {
        const run = this._take();
        this._reset();
        if (run && tell) {
            run.done();
            if (!run.leaving)
                this._hooks.came();
        }
    }

    _reset() {
        global.stage.disconnectObject(this);
        const group = Main.layoutManager.overviewGroup;
        group.set({...REST, opacity: 255});
        group.set_pivot_point(0, 0);
        this._picture?.destroy();
        this._picture = null;
    }
}
