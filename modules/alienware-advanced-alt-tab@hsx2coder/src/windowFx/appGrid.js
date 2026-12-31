/**
 * Effects for the Show Apps screen of GNOME, the grid of all apps.
 *
 * GNOME slides the grid up from below, as part of the layout of the overview:
 * ControlsManagerLayout works out where the grid is between two states from
 * the state adjustment. So that the grid can play its own effect, the layout
 * is told, on this one object only, to keep the grid at the place it has in
 * the end while an effect runs. Nothing else is patched: the adjustment goes
 * on as it does, and the windows and the dash move with it.
 *
 *   - The effect is on the box of the grid, below the search and above the
 *     dash (BaseAppView._box), that GNOME leaves alone, or on its icons.
 *   - It is driven by the time, not by the adjustment, so that the duration
 *     is the user's. On the way out it is cut to what is left of the
 *     adjustment: the overview is gone when that ends.
 *   - A swipe on the touchpad is left to GNOME, the grid then follows the
 *     fingers.
 *   - When the screen is closed again while it opens, or the other way
 *     round, the effect goes back from where it is.
 *   - Where the whole screen comes by an effect of its own (screenFx.js), the
 *     icons wait for it to be there, and they go before it does.
 *
 * Nothing runs while the overview is not changing its state.
 */

import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';

import {AppsButton, restPoint} from './appsButton.js';
import {pickClose, pickEffect} from './catalog.js';
import {Play} from './gridFx.js';
import {needsPlaces} from './iconMotion.js';

/** shortest time of an effect on the way out, ms */
const MIN_LEAVE = 120;
/** what is read of GNOME: the box it has the layout, grid and more of */
const NEEDED = ['_stateAdjustment', 'layout_manager', 'appDisplay'];

export class AppGridFx {
    /** @param {Gio.Settings} settings - Windows FX settings */
    constructor(settings) {
        this._settings = settings;
        this._controls = null;
        this._adj = null;
        this._layout = null;
        this._appDisplay = null;
        this._box = null;
        this._original = null;
        this._hold = false;
        this._shown = false;
        this._gesture = false;
        this._play = null;
        this._pick = null;
        this._points = null;
        // the screen is on its way by itself, and the play that waits for it
        this._waits = false;
        this._pending = null;
        this._onLeft = null;
        this._token = 0;
        this._dirty = false;
        this._button = new AppsButton();
        this._started = false;
        this._watched = null;
        this._settling = 0;
        // the overview is destroyed at shutdown, before anything is told: what is gone is not touched
        this._destroyed = false;
    }

    start() {
        if (this._started)
            return;
        const controls = Main.overview._overview?.controls ?? Main.overview._overview?._controls;
        const missing = NEEDED.filter(name => !controls?.[name]);
        if (!controls?.appDisplay?._box || !controls.appDisplay._grid ||
            typeof controls.layout_manager?._getAppDisplayBoxForState !== 'function' ||
            typeof controls._stateAdjustment?.getStateTransitionParams !== 'function')
            missing.push('the grid of apps');
        if (missing.length) {
            console.warn(`[windows-fx] Show Apps effects not started, GNOME Shell has no ${[...new Set(missing)].join(', ')}`);
            return;
        }
        this._started = true;
        this._destroyed = false;
        this._controls = controls;
        this._adj = controls._stateAdjustment;
        this._layout = controls.layout_manager;
        this._appDisplay = controls.appDisplay;
        this._box = this._appDisplay._box;
        this._hold = false;
        this._gesture = false;
        this._shown = this._targetsGrid();
        this._keepGrid();
        this._box.connectObject('destroy', () => this._onDestroyed(), this);
        Main.overview.connectObject('hidden', () => this._guarded(() => this._abandon()), this);
        this._adj.connectObject('notify::value', () => this._guarded(() => this._onValue()), this);
        this._appDisplay.connectObject('notify::visible', () => this._guarded(() => this._onVisible()), this);
    }

    stop() {
        if (!this._started)
            return;
        this._started = false;
        Main.overview.disconnectObject(this);
        this._unwatch();
        for (const object of [this._adj, this._appDisplay, this._box]) {
            if (object && !object.get_disposed?.())
                object.disconnectObject(this);
        }
        if (!this._destroyed) {
            this._abandon();
            if (this._original)
                this._restoreLayout();
        }
        this._button.forget(this._destroyed);
        this._original = null;
        this._controls = this._adj = this._layout = this._appDisplay = this._box = null;
    }

    _onDestroyed() {
        this._destroyed = true;
        this._unwatch();
        this._token++;
        this._hold = false;
        this._play?.forget();
        this._play = null;
        this._notifyLeft();
    }

    _notifyLeft() {
        const cb = this._onLeft;
        this._onLeft = null;
        cb?.();
    }

    /**
     * @param {boolean} coming - the whole screen is about to come by itself
     *   (screenFx.js): the icons come when it has
     */
    screenComes(coming) {
        this._waits = coming;
        if (!coming && this._pending)
            this._abandon();
    }

    /** the screen is there, or was cut short: the icons come now */
    screenCame() {
        this._waits = false;
        const pick = this._pending;
        this._pending = null;
        if (!pick || !this._started || this._destroyed || !Main.overview.visible ||
            this._controls.searchController?.searchActive) {
            if (this._dirty && !this._destroyed && this._box) {
                this._box.opacity = 255;
                this._dirty = false;
            }
            return;
        }
        const token = this._token;
        if (needsPlaces(pick.effect.icons, pick.options) && !this._box.has_allocation()) {
            this._layout.ensureAllocation().then(() => {
                if (token === this._token)
                    this._guarded(() => this._run(pick, false, null));
            }).catch(e => logError(e, '[windows-fx] Show Apps'));
            return;
        }
        this._guarded(() => this._run(pick, false, null));
    }

    /**
     * The whole screen is about to go (screenFx.js), and GNOME moves its
     * adjustment only at the end of that: the icons are told now, and go first.
     *
     * @param {number} most - ms they may take
     * @param {Function} [onDone] - called when the icon close effect ends
     * @returns {number} ms they take
     */
    screenLeaves(most, onDone = null) {
        this._waits = false;
        this._onLeft = null;
        if (!this._started || this._destroyed || this._gesture || !this._shown)
            return 0;
        let time = 0;
        this._guarded(() => {
            this._shown = false;
            // a time the user has set for it is theirs
            time = this._begin(false, this._settings.get_int('fx-apps-close-time') || most);
        });
        if (time > 0 && this._play?.running)
            this._onLeft = onDone;
        return time;
    }

    /** whether a play of this is going on or the grid is held */
    get busy() {
        return this._hold || Boolean(this._play) || Boolean(this._pending);
    }

    /** the grid is kept at its place while an effect runs, and else as GNOME has it */
    _keepGrid() {
        const layout = this._layout;
        const own = Object.getOwnPropertyDescriptor(layout, '_getAppDisplayBoxForState');
        const stock = layout._getAppDisplayBoxForState;
        this._original = {own};
        const self = this;
        const wrapper = function (state, ...args) {
            const state_ = self._hold && state !== ControlsState.APP_GRID && !self._adj?.gestureInProgress
                ? ControlsState.APP_GRID : state;
            return stock.call(this, state_, ...args);
        };
        layout._getAppDisplayBoxForState = wrapper;
        this._original.wrapper = wrapper;
    }

    _restoreLayout() {
        const layout = this._layout;
        const {own, wrapper} = this._original;
        // somebody else that has patched it since keeps what it has, and ours then lets everything through
        if (layout._getAppDisplayBoxForState !== wrapper)
            return;
        if (own)
            Object.defineProperty(layout, '_getAppDisplayBoxForState', own);
        else
            delete layout._getAppDisplayBoxForState;
    }

    /** the state the adjustment is on, or on the way to, is the grid of apps */
    _targetsGrid({transitioning, currentState, finalState} = this._adj.getStateTransitionParams()) {
        return (transitioning ? finalState : currentState) === ControlsState.APP_GRID;
    }

    /**
     * The adjustment has no signal for the end of a transition, and the last
     * change of its value comes while it still has one: it is watched itself.
     */
    _watch() {
        const transition = this._adj.get_transition('value');
        if (transition === this._watched)
            return;
        this._watched?.disconnectObject(this);
        this._watched = transition;
        transition?.connectObject('stopped', () => {
            if (this._settling)
                return;
            // not inside its own signal
            this._settling = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._settling = 0;
                this._guarded(() => this._settle());
                return GLib.SOURCE_REMOVE;
            });
        }, this);
    }

    _unwatch() {
        this._watched?.disconnectObject(this);
        this._watched = null;
        if (this._settling) {
            GLib.source_remove(this._settling);
            this._settling = 0;
        }
    }

    /** GNOME has got to its state: the grid is where that puts it, and nothing of an effect is left but on the grid */
    _settle() {
        if (!this._started || this._destroyed || this._gesture || this._play?.running)
            return;
        const params = this._adj.getStateTransitionParams();
        if (params.transitioning)
            return;
        if (this._targetsGrid(params))
            this._hold = false;
        else
            this._abandon();
    }

    _guarded(fn) {
        try {
            fn();
        } catch (e) {
            logError(e, '[windows-fx] Show Apps');
            this._abandon();
        }
    }

    _onValue() {
        if (!this._started || this._destroyed || !this._adj)
            return;
        const adj = this._adj;
        const params = adj.getStateTransitionParams();
        const {transitioning} = params;
        this._watch();
        // Dash-to-Panel sets showAppsButton.checked before Main.overview.show(2):
        // do not start or arm an icon animation while the overview is still hidden.
        if (!Main.overview.visible) {
            this._shown = false;
            if (this._play || this._pending || this._hold)
                this._abandon();
            return;
        }
        if (adj.gestureInProgress) {
            // fingers on the touchpad: GNOME slides the grid, and what comes after the swipe is GNOME's too
            this._gesture = true;
            this._abandon();
            this._shown = this._targetsGrid(params);
            return;
        }
        const target = this._targetsGrid(params);
        if (this._gesture) {
            this._shown = target;
            this._gesture = transitioning;
            return;
        }
        if (target !== this._shown) {
            this._shown = target;
            // Ignore the brief value=0 dip inside ControlsManager.animateToOverview
            // while AppScreenFx is taking over the open.
            if (!target && this._waits && !this._play && !this._pending)
                return;
            this._begin(target);
        } else if (!transitioning && !this._play?.running) {
            this._settle();
        }
    }

    _onVisible() {
        if (!this._started || this._destroyed || !this._appDisplay)
            return;
        // out of the overview, or into a search: the grid is not on show, and the next time it is plain
        if (!this._appDisplay.visible)
            this._abandon();
    }

    /** nothing of an effect is left, whatever state it was in */
    _abandon() {
        this._token++;
        const held = this._hold;
        this._hold = false;
        const play = this._play;
        this._play = null;
        this._points = null;
        this._pending = null;
        play?.reset();
        if (this._dirty && this._box && !this._destroyed) {
            this._box.opacity = 255;
            this._dirty = false;
        }
        // the grid is where GNOME puts it again, before the next frame
        if (held && !this._destroyed)
            this._controls?.queue_relayout();
        this._notifyLeft();
    }

    /**
     * @param {boolean} entering - the grid is shown, else it goes away
     * @param {number} [most] - ms an effect on the way out may take, else as much as GNOME takes
     * @returns {number} ms of the play that has been started
     */
    _begin(entering, most = 0) {
        if (this._pending) {
            this._pending = null;
            // the icons never came: they stay unseen and go with the screen
            if (!entering) {
                this._hold = true;
                return 0;
            }
        }
        const previous = this._play;
        const token = ++this._token;
        let resume = null;
        let pick = null;
        if (previous?.running) {
            // closed while it opens, or the other way: go back from where it is
            resume = previous.halt();
            pick = this._pick;
        } else {
            previous?.reset();
            this._play = null;
        }
        if (!pick) {
            pick = this._choose(!entering);
            if (!pick) {
                // GNOME's own, and the grid is plain again when an effect had hidden it
                this._abandon();
                return 0;
            }
            this._pick = pick;
        }
        const timed = {...pick, time: entering ? pick.time : this._leaveTime(pick.time, most)};
        this._hold = true;
        if (entering && this._waits && !resume) {
            this._pending = timed;
            this._box.opacity = 0;
            this._dirty = true;
            return 0;
        }
        if (entering && !resume && needsPlaces(pick.effect.icons, pick.options)) {
            // the places of the icons are known after the first allocation: nothing is shown till then
            this._box.opacity = 0;
            this._dirty = true;
            this._layout.ensureAllocation().then(() => {
                if (token === this._token)
                    this._guarded(() => this._run(timed, !entering, null));
            }).catch(e => logError(e, '[windows-fx] Show Apps'));
            return timed.time;
        }
        this._run(timed, !entering, resume);
        return this._play?.running ? timed.time : 0;
    }

    /** the effect to play, or null to leave it to GNOME */
    _choose(leaving) {
        if (!St.Settings.get().enable_animations)
            return null;
        return (leaving ? pickClose : pickEffect)(this._settings, 'apps');
    }

    /** on the way out the grid is gone when the overview is: at the end of what GNOME has begun */
    _leaveTime(time, most) {
        const transition = this._adj.get_transition('value');
        const left = most || (transition ? transition.get_duration() - transition.get_elapsed_time() : time);
        return Math.max(MIN_LEAVE, Math.min(time, left));
    }

    _run(pick, leaving, resume) {
        const target = this._target(pick, resume !== null);
        if (!target) {
            this._abandon();
            return;
        }
        if (this._dirty && !leaving) {
            // hidden while the places of the icons were not known: the icons start hidden themselves
            this._box.opacity = 255;
            this._dirty = false;
        }
        if (target.points)
            this._points = target.points;
        const play = new Play(target, pick, {
            settings: this._settings, leaving, resume,
            onDone: () => this._guarded(() => this._done(play)),
        });
        this._play = play;
        if (!play.start())
            this._done(play);
    }

    _done(play) {
        if (play !== this._play)
            return;
        if (play.leaving) {
            // gone, until GNOME has taken the grid away; a shader leaves it plain
            this._box.opacity = 0;
            this._dirty = true;
            this._settle();
            this._notifyLeft();
            return;
        }
        play.reset();
        this._play = null;
        this._dirty = false;
        // without a way of GNOME's own there is no end of it to wait for
        this._settle();
    }

    /** the grid and its icons as the effect needs them, or null when it is not on show */
    _target(pick, resumed) {
        const box = this._box;
        const grid = this._appDisplay._grid;
        if (!box.mapped)
            return null;
        let items = [];
        try {
            items = grid.layout_manager.getItemsAtPage(grid.currentPage).filter(item => item.visible);
        } catch (e) {
            // a page that is not there (yet): the effect is for the box alone
            items = [];
        }
        const target = {
            box, items, cols: Math.max(1, grid.layout_manager.columns_per_page ?? 1),
            lampTarget: () => this._lampTarget(), points: null, origin: null,
        };
        if (pick.effect.icons && needsPlaces(pick.effect.icons, pick.options)) {
            // icons that are on their way are not where they are: the places are from the start
            target.points = resumed && this._points?.length === items.length
                ? this._points : items.map(item => centreOf(item));
            target.origin = this._button.centre();
        }
        return target;
    }

    /** [the Show Apps button, the monitor], as rectangles in the coordinates the grid is placed in */
    _lampTarget() {
        // where the parent of the grid is in the overview at rest: the screen may be on its way
        const [ox, oy] = restPoint(...this._box.get_parent().get_transformed_position());
        const inside = ({x, y, width, height}) => ({x: x - ox, y: y - oy, width, height});
        return [inside(this._button.rect()), inside(this._button.monitor())];
    }
}

/** the middle of an actor of the overview, in the coordinates of the stage with that at rest */
function centreOf(actor) {
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    return restPoint(x + width / 2, y + height / 2);
}
