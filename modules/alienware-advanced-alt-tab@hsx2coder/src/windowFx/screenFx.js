/**
 * The way into the Show Apps screen from the desktop, and out of it again: the
 * whole screen as one surface, over a picture of the desktop.
 *
 * GNOME moves every part of the overview on its own way there: windows shrink,
 * the grid slides up. Here that way is taken as done at once, so that the
 * screen is complete from the first frame, and it is the screen as a whole
 * that comes or goes. Three methods of the controls of the overview are
 * wrapped, on that one object only, and GNOME's own are still what sets its
 * state:
 *
 *   animateToOverview   - GNOME's way there is ended as it starts, and GNOME
 *     is told that the screen is shown when the effect has ended.
 *   animateFromOverview - the screen is taken as a still picture, GNOME is
 *     told that it is gone, and the effect plays on the picture over the
 *     desktop. So nothing waits for the way out: the keyboard and the pointer
 *     are the desktop's again, and the screen can be asked for again at once.
 *   gestureBegin        - an effect that runs ends first, as GNOME cuts its own
 *     way short when fingers land on the touchpad. Without that the state of
 *     the overview breaks, and it can not be opened again.
 *
 * So only opening from the desktop straight into the grid, and leaving from
 * the grid, are touched: the window overview, a swipe on the touchpad, search
 * and the way between window overview and grid stay GNOME's.
 *
 *   - Below a screen that comes is a clone of the windows and the wallpaper,
 *     as GNOME hides them then; below one that goes are the windows
 *     themselves. The panels are above, as always.
 *   - Closed again while it opens, the screen goes back from where it is.
 *     Asked for again while it goes, the picture is gone at once.
 *   - Whatever ends an effect early, GNOME is told what it waits for, once;
 *     a guard does it when the end of an effect never comes.
 *   - The icons of the grid (appGrid.js) come after the screen, and go before
 *     it: the two never play at the same time.
 *
 * Nothing runs while the screen is not coming or going.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';

import {AppsButton} from './appsButton.js';
import {REST, pickClose, pickEffect} from './catalog.js';
import {behind, enter, gone, halt, leave} from './player.js';

/** the way out is no longer than this with no time set for it, ms: it is in the way of what one went for */
export const LEAVE_CAP = 600;
/** what the icons may take before the screen goes, ms */
export const ICONS_CAP = 300;
/** how long after its end an effect is given up on, ms */
const GUARD = 1000;

/**
 * A clone of the desktop with its own answer to how far it paints: the size of
 * the screen. A clone asks its source, and Mutter measures a hidden
 * window_group as painting nowhere and keeps that. The clone was then left out,
 * and so was window_group when it showed again: the windows and the wallpaper
 * were not drawn, and what had been on the screen stayed there.
 */
const DesktopClone = GObject.registerClass(
class HsxDesktopClone extends Clutter.Clone {
    vfunc_get_paint_volume(volume) {
        volume.set_width(global.stage.width);
        volume.set_height(global.stage.height);
        return true;
    }
});

export class AppScreenFx {
    /**
     * @param {Gio.Settings} settings - Windows FX settings
     * @param {object} [hooks] - for the icons of the grid
     * @param {Function} [hooks.coming] - (on) => whether the screen is about to
     *   come by an effect of this
     * @param {Function} [hooks.came] - () => it has come, or the effect was cut short
     * @param {Function} [hooks.leaving] - (most ms) => the screen is about to go,
     *   and GNOME's own state says so only after what this gives, the ms to
     *   wait before its picture is taken
     */
    constructor(settings, {coming = () => {}, came = () => {}, leaving = () => 0} = {}) {
        this._settings = settings;
        this._hooks = {coming, came, leaving};
        this._button = new AppsButton();
        this._controls = null;
        this._adj = null;
        this._patched = [];
        // the effect that runs: {leaving, pick, seed, done, told, actor, token, wait, idle, guard}
        this._run = null;
        // the desktop below a screen that comes or, for some effects, goes
        this._desktopActor = null;
        this._backdrop = null;
        // the picture of a screen that goes
        this._screen = null;
        this._reopenApps = false;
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
        // the clone is not all that measures it while it is hidden
        global.window_group.connectObject('notify::visible', () => {
            if (global.window_group.visible)
                this._measureDesktop();
        }, this);
        // a picture of the screens as they were fits no others
        Main.layoutManager.connectObject('monitors-changed', () => this._finish(), this);
    }

    stop() {
        if (!this._started)
            return;
        // first: what GNOME is told below may come back into the wrappers
        this._started = false;
        this._unwrap();
        Main.layoutManager.disconnectObject(this);
        if (!this._destroyed) {
            Main.layoutManager.overviewGroup.disconnectObject(this);
            this._finish();
            global.window_group.disconnectObject(this);
            // nothing is left to do it when it shows
            this._measureDesktop();
        }
        this._button.forget(this._destroyed);
        this._reopenApps = false;
        this._controls = this._adj = this._run = this._desktopActor = this._backdrop = this._screen = null;
    }

    /** whether an effect is running */
    get busy() {
        return this._run !== null;
    }

    _onDestroyed() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._reopenApps = false;
        this._token++;
        this._disarm(this._run);
        this._run = null;
        this._dropDesktop();
        this._screen?.destroy();
        this._screen = null;
        global.stage.disconnectObject(this);
        global.window_group.disconnectObject(this);
    }

    /** a method of the controls, on this object only: the stock one is handed on */
    _wrap(name, handler) {
        const controls = this._controls;
        const own = Object.getOwnPropertyDescriptor(controls, name);
        const stock = controls[name];
        const self = this;
        const wrapper = function (...args) {
            if (!self._started || self._destroyed || this !== controls)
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
        // Re-opened while closing from APP_GRID: GNOME's _hideDone() hardcodes
        // WINDOW_PICKER when _shown flipped back during HIDING; restore APP_GRID.
        if (this._reopenApps) {
            this._reopenApps = false;
            state = ControlsState.APP_GRID;
        }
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
        if (running)
            this._tell(running);
        // the grid is on screen and at rest, or a screen on its way in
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
        // Uncheck the stock Show Apps button right away so Dash-to-Panel syncs
        // its taskbar buttons and a second click during the icon-close wait is
        // not swallowed as a no-op.
        const prevIgnore = this._controls._ignoreShowAppsButtonToggle;
        try {
            this._controls._ignoreShowAppsButtonToggle = true;
            if (this._controls.dash?.showAppsButton)
                this._controls.dash.showAppsButton.checked = false;
        } finally {
            this._controls._ignoreShowAppsButtonToggle = prevIgnore;
        }
        const done = () => {
            // Defer GNOME's callback until remove_transition('value') has returned.
            // libst's st_adjustment_remove_transition() runs g_hash_table_remove()
            // on priv->transitions before unreffing the empty table; firing _hideDone()
            // synchronously from onStopped re-enters _open() -> remove_transition('value'),
            // freeing priv->transitions while the outer g_hash_table_remove() is still
            // resizing it and crashing gnome-shell with SIGSEGV.
            let inRemove = true;
            let pending = false;
            stock(() => {
                if (inRemove)
                    pending = true;
                else
                    callback?.();
            });
            // GNOME's way back is done as it starts: the state, then the end of its transition
            this._adj.value = ControlsState.HIDDEN;
            this._adj.remove_transition('value');
            inRemove = false;
            if (pending)
                callback?.();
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
     * @param {Function} done - tells GNOME
     * @param {object|null} [taken] - from _take()
     */
    _start(pick, leaving, done, taken = null) {
        const seed = taken?.seed ?? Math.floor(Math.random() * 1000);
        const run = {leaving, pick, seed, done, told: false, actor: null, token: ++this._token, wait: 0, idle: 0, guard: 0};
        this._run = run;
        global.stage.connectObject('before-update', () => this._watch(), this);
        const slow = St.Settings.get().slow_down_factor;
        const scheduleDepart = () => {
            if (this._run !== run || run.told || run.idle)
                return;
            if (run.wait) {
                GLib.source_remove(run.wait);
                run.wait = 0;
            }
            // High-priority idle runs before the next frame so halting an open
            // shader or finishing icons never flashes an un-animated frame.
            run.idle = GLib.idle_add(GLib.PRIORITY_HIGH, () => {
                run.idle = 0;
                if (this._run !== run || run.told)
                    return GLib.SOURCE_REMOVE;
                try {
                    this._depart(run, taken);
                } catch (e) {
                    logError(e, '[windows-fx] Show Apps screen');
                    this._finish();
                }
                return GLib.SOURCE_REMOVE;
            });
        };
        // the icons go before the screen; turned back half way, it goes at once
        const first = leaving ? this._hooks.leaving(ICONS_CAP, taken ? null : scheduleDepart) : 0;
        const wait = taken ? 0 : first;
        run.guard = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round((wait + pick.time) * slow) + GUARD, () => {
            run.guard = 0;
            console.warn(`[windows-fx] Show Apps screen effect did not end, given up: ${pick.id}`);
            this._finish();
            return GLib.SOURCE_REMOVE;
        });
        if (!leaving) {
            run.actor = Main.layoutManager.overviewGroup;
            this._play(run, taken);
            return;
        }
        if (wait <= 0) {
            scheduleDepart();
            return;
        }
        // Fallback in case the icon play does not invoke scheduleDepart itself
        run.wait = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round((wait + 150) * slow), () => {
            run.wait = 0;
            scheduleDepart();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * The screen goes now: its picture takes its place, GNOME is told that it
     * is gone, and the effect plays on the picture.
     */
    _depart(run, taken) {
        const group = Main.layoutManager.overviewGroup;
        // the look a way in was left with goes on the picture, which is taken of the plain screen
        const [px, py] = group.get_pivot_point();
        const look = {
            opacity: group.opacity, scale_x: group.scale_x, scale_y: group.scale_y,
            translation_x: group.translation_x, translation_y: group.translation_y,
            rotation_angle_z: group.rotation_angle_z,
        };
        group.set({...REST, opacity: 255});
        const screen = this._snapshot();
        run.actor = this._screen = screen;
        screen.set_pivot_point(px, py);
        if (taken)
            screen.set(look);
        Main.layoutManager.uiGroup.insert_child_above(screen, group);
        // the windows themselves are below from here on, except where the desktop moves too
        if (run.pick.effect.behind)
            this._desktop(true);
        else
            this._dropDesktop();
        // GNOME is past this run: nothing is left to watch for
        global.stage.disconnectObject(this);
        this._tell(run);
        // asked for again while it was told: all of this is gone
        if (this._run === run)
            this._play(run, taken);
    }

    /** the screen as it is on the stage, without what is above it: panels, menus, notifications */
    _snapshot() {
        const {uiGroup, overviewGroup} = Main.layoutManager;
        const children = uiGroup.get_children();
        const above = children.slice(children.indexOf(overviewGroup) + 1)
            .filter(actor => actor.visible && actor.opacity)
            .map(actor => [actor, actor.get_opacity_override()]);
        const [width, height] = global.stage.get_size();
        const scale = Math.max(...Main.layoutManager.monitors.map(m => global.display.get_monitor_scale(m.index)));
        let content;
        try {
            // opacity_override hides actors for the capture without cancelling
            // any running opacity transitions on panels or notifications
            for (const [actor] of above)
                actor.set_opacity_override(0);
            content = global.stage.paint_to_content(new Mtk.Rectangle({x: 0, y: 0, width, height}),
                scale, global.stage.get_color_state(), Clutter.PaintFlag.NO_CURSORS);
        } finally {
            for (const [actor, prev] of above)
                actor.set_opacity_override(prev);
        }
        return new Clutter.Actor({name: 'hsxScreenPicture', width, height, content});
    }

    /** the effect of a run, on the screen or its picture and on what is behind */
    _play(run, taken) {
        const {actor, pick, leaving, seed, token} = run;
        const button = this._button.rect();
        const [width, height] = actor.get_size();
        const centre = [button.x + button.width / 2 - actor.x, button.y + button.height / 2 - actor.y];
        const fromButton = pick.effect.from === 'button';
        const env = {
            settings: this._settings,
            seed,
            pivot: fromButton ? [centre[0] / width, centre[1] / height] : undefined,
            origin: fromButton ? centre : undefined,
            lampTarget: () => [button, this._button.monitor()],
            onDone: () => this._ended(token),
        };
        if (!leaving || pick.effect.behind)
            behind(this._desktop(leaving), pick, leaving, taken?.resume);
        (leaving ? leave : enter)(actor, pick, env, taken?.resume ?? null);
    }

    /** GNOME is told what it waits for, once */
    _tell(run) {
        if (run.told)
            return;
        run.told = true;
        run.done();
    }

    /** the timers of a run */
    _disarm(run) {
        for (const name of ['wait', 'idle', 'guard']) {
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
     *
     * @param {boolean} backed - with black behind it, to hide the real ones
     *   where this one moves away from them
     */
    _desktop(backed) {
        const uiGroup = Main.layoutManager.uiGroup;
        const source = global.window_group;
        // the box of an effect on it: the size of the desktop, which window_group does not tell
        const [width, height] = global.stage.get_size();
        if (!this._desktopActor) {
            this._desktopActor = new Clutter.Actor({name: 'hsxScreenDesktop', width, height});
            const clone = new DesktopClone({source});
            // at its own size, so that it is painted as it is
            clone.set_size(...source.get_size());
            this._desktopActor.add_child(clone);
            uiGroup.insert_child_above(this._desktopActor, source);
        }
        if (backed && !this._backdrop) {
            this._backdrop = new St.Widget({name: 'hsxScreenBackdrop', style: 'background-color: black;', width, height});
            uiGroup.insert_child_below(this._backdrop, this._desktopActor);
        }
        return this._desktopActor;
    }

    /** have Mutter measure again how far window_group paints: a clip set on it does that */
    _measureDesktop() {
        const group = global.window_group;
        if (group.has_clip)
            return;
        group.set_clip(0, 0, ...global.stage.get_size());
        group.remove_clip();
    }

    _dropDesktop() {
        this._desktopActor?.destroy();
        this._backdrop?.destroy();
        this._desktopActor = this._backdrop = null;
    }

    /** the screen was asked to go while it comes, or to come while it has not gone yet */
    _watch() {
        const run = this._run;
        if (!run || Main.overview._shown === !run.leaving)
            return;
        if (run.leaving) {
            this._reopenApps = true;
            this._finish();
            return;
        }
        // GNOME calls animateFromOverview() in this: _close() takes over from where the screen is
        this._tell(run);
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
        global.stage.disconnectObject(this);
        const actor = run.actor ?? Main.layoutManager.overviewGroup;
        const [, height] = actor.get_size();
        const amount = run.pick.effect.solid
            ? Math.min(1, Math.abs(actor.translation_y) / height) : gone(actor);
        halt(actor);
        this._desktopActor?.remove_all_transitions();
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
            this._tell(run);
            if (!run.leaving)
                this._hooks.came();
        }
    }

    _reset() {
        global.stage.disconnectObject(this);
        if (!this._destroyed) {
            const group = Main.layoutManager.overviewGroup;
            if (group) {
                group.set({...REST, opacity: 255});
                group.set_pivot_point(0, 0);
            }
        }
        this._dropDesktop();
        this._screen?.destroy();
        this._screen = null;
    }
}
