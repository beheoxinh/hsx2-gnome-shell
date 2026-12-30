/**
 * Open, close, minimize, restore and maximize effects.
 *
 * Nothing in GNOME is patched. Main.wm connects its handlers first, so when
 * ours run it has already decided whether this window animates at all
 * (overview, skipNextEffect(), window type) and put the actor in one of its
 * sets. We then swap its transition for ours and end through its own *Done()
 * method. Mutter's completed_*() call, kill-window-effects and the property
 * reset therefore stay GNOME's, and a window can not get stuck half way.
 *
 * Every effect is an ordinary transition of the window actor, so "Animation
 * speed" and the system's "Animations" switch apply to all of them.
 */

import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {releaseDelayed} from '../../../../lib/delayedEase.js';
import {isPortalPickerWindow} from '../../../../lib/filePicker/windowPolicy.js';
import {REST, pickEffect} from './catalog.js';
import {enter, leave, resize} from './player.js';
import {isMove} from './windowMoves.js';

/**
 * Longest change of size, ms, for a window that is being dragged: as long as
 * in GNOME. Until it is over the window is not where the hand has it.
 */
const DRAGGED_TIME = 250;

/** private parts of WindowManager this file relies on */
const NEEDED = [
    '_minimizing', '_unminimizing', '_mapping', '_destroying', '_resizing',
    '_minimizeWindowDone', '_unminimizeWindowDone', '_mapWindowDone',
    '_destroyWindowDone', '_sizeChangeWindowDone', '_waitForOverviewToHide',
];

export class WindowAnimations {
    /**
     * @param {Gio.Settings} settings - Windows FX settings
     * @param {{before: Function, after: Function}} hooks - before(actor, effect)
     *   and after(actor) run around every effect
     */
    constructor(settings, hooks) {
        this._settings = settings;
        this._hooks = hooks;
        // actor -> name of the *Done() method that ends its effect
        this._running = new Map();
        this._sizeChange = new WeakMap();
        this._dragged = null;
        this._started = false;
    }

    start() {
        const missing = NEEDED.filter(name => !(name in Main.wm));
        if (missing.length) {
            console.warn(`[windows-fx] not started, GNOME Shell has no ${missing.join(', ')}`);
            return;
        }
        this._started = true;
        const guard = fn => (_wm, actor, ...args) => {
            try {
                fn.call(this, actor, ...args);
            } catch (e) {
                logError(e, '[windows-fx]');
                this._finish(actor);
            }
        };
        global.window_manager.connectObject(
            'map', guard(this._map),
            'destroy', guard(this._destroy),
            'minimize', guard(this._minimize),
            'unminimize', guard(this._unminimize),
            'size-change', guard((actor, change) => this._sizeChange.set(actor, change)),
            'size-changed', guard(this._sizeChanged),
            this);
        global.display.connectObject(
            'grab-op-begin', (_d, window, op) => (this._dragged = isMove(op) ? window : null),
            'grab-op-end', () => (this._dragged = null),
            this);
    }

    /** whether an effect runs on this window */
    busy(actor) {
        return this._running.has(actor);
    }

    stop() {
        this._started = false;
        global.window_manager.disconnectObject(this);
        global.display.disconnectObject(this);
        this._dragged = null;
        for (const actor of [...this._running.keys()])
            this._finish(actor);
    }

    _finish(actor) {
        const done = this._running.get(actor);
        this._running.delete(actor);
        if (!done)
            return;
        // GNOME resets only what its own effects change; nothing is drawn
        // before *Done() has hidden or destroyed a leaving window
        releaseDelayed(actor);
        actor.remove_all_transitions();
        actor.set(REST);
        Main.wm[done](global.window_manager, actor);
        this._hooks.after(actor);
    }

    /**
     * Stop GNOME's transition without ending the effect: its onStopped looks
     * the actor up in `set` first.
     *
     * @returns {boolean} false when GNOME is not animating this actor
     */
    _takeOver(actor, set, done, {effect}) {
        if (!set.delete(actor))
            return false;
        try {
            // ends an effect of ours that is still running, a maximize for
            // one: its clone would cut the new effect short when it is done
            this._finish(actor);
            actor.remove_all_transitions();
        } finally {
            set.add(actor);
        }
        this._running.set(actor, done);
        this._hooks.before(actor, effect);
        return true;
    }

    /** dialogs only when asked for; fullscreen windows keep GNOME's effects */
    _wanted(actor) {
        const window = actor.metaWindow;
        // the desktop's own windows (icons, live wallpaper) never play one
        if (window.customJS_ding || window.is_monitor_sized())
            return false;
        return this._settings.get_boolean('fx-dialogs') ||
            window.window_type === Meta.WindowType.NORMAL && !window.get_transient_for() && !isPortalPickerWindow(window);
    }

    async _map(actor) {
        const wm = Main.wm;
        const pick = pickEffect(this._settings, 'open');
        if (!pick || !wm._mapping.has(actor) || !this._wanted(actor))
            return;
        try {
            // GNOME waits the same way before it starts its transition; ours
            // is queued behind it, still before the next frame
            await wm._waitForOverviewToHide();
            // the desktop icon windows fade in on their own
            if (!this._started || !wm._mapping.has(actor) || actor.metaWindow.customJS_ding)
                return;
            if (this._takeOver(actor, wm._mapping, '_mapWindowDone', pick))
                enter(actor, pick, this._env(actor));
        } catch (e) {
            logError(e, '[windows-fx] open');
            this._finish(actor);
        }
    }

    _destroy(actor) {
        const pick = pickEffect(this._settings, 'close');
        if (pick && this._wanted(actor) &&
            this._takeOver(actor, Main.wm._destroying, '_destroyWindowDone', pick))
            leave(actor, pick, this._env(actor));
    }

    _minimize(actor) {
        const pick = pickEffect(this._settings, 'minimize');
        if (pick && !actor.metaWindow.is_monitor_sized() &&
            this._takeOver(actor, Main.wm._minimizing, '_minimizeWindowDone', pick))
            leave(actor, pick, this._env(actor));
    }

    _unminimize(actor) {
        const pick = pickEffect(this._settings, 'restore');
        if (!pick || actor.metaWindow.is_monitor_sized() ||
            !this._takeOver(actor, Main.wm._unminimizing, '_unminimizeWindowDone', pick))
            return;
        // GNOME has moved the actor onto the icon to start from there
        const rect = actor.metaWindow.get_buffer_rect();
        actor.set_position(rect.x, rect.y);
        enter(actor, pick, this._env(actor));
    }

    /** what player.js needs to know about a window */
    _env(actor) {
        return {
            settings: this._settings,
            lampTarget: () => this._iconRect(actor.metaWindow),
            onDone: () => this._finish(actor),
        };
    }

    /** where the window goes, and the monitor that is on */
    _iconRect(window) {
        const [known, icon] = window.get_icon_geometry();
        const {monitors, primaryMonitor} = Main.layoutManager;
        const own = monitors[window.get_monitor()] ?? primaryMonitor;
        if (!known || !icon.width || !icon.height)
            return [{x: own.x + own.width / 2, y: own.y + own.height - 1, width: 1, height: 1}, own];
        const cx = icon.x + icon.width / 2;
        const cy = icon.y + icon.height / 2;
        const monitor = monitors.find(m => cx >= m.x && cx < m.x + m.width &&
            cy >= m.y && cy < m.y + m.height);
        return [icon, monitor ?? own];
    }

    _sizeChanged(actor) {
        const change = this._sizeChange.get(actor);
        // size-changed also comes with no size-change before it
        this._sizeChange.delete(actor);
        if (change !== Meta.SizeChange.MAXIMIZE && change !== Meta.SizeChange.UNMAXIMIZE)
            return;
        const pick = pickEffect(this._settings, 'maximize');
        const clone = actor.__animationInfo?.clone;
        if (!pick || !clone ||
            !this._takeOver(actor, Main.wm._resizing, '_sizeChangeWindowDone', pick))
            return;
        clone.remove_all_transitions();

        const window = actor.metaWindow;
        const dragged = window === this._dragged;
        if (dragged)
            keepWith(clone, actor);
        resize(actor, clone, window.get_frame_rect(), dragged ? hurried(pick) : pick, this._env(actor));
    }
}

/** out of the maximized state by dragging: soon in the hand, and all of it at once */
const hurried = ({effect, time, ...pick}) =>
    ({...pick, effect: {...effect, perAxis: false}, time: Math.min(time, DRAGGED_TIME)});

/**
 * The old look goes to a place on the screen that is fixed when the size
 * changes, while the window moves on with the pointer. Without this there are
 * two windows, one of them left behind.
 */
function keepWith(clone, actor) {
    const {x, y} = actor;
    actor.connectObject('notify::allocation', () => {
        clone.set({translation_x: actor.x - x, translation_y: actor.y - y});
    }, clone);
}
