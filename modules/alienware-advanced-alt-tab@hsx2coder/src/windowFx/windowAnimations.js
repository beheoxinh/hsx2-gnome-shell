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

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {REST, actorProps, pickEffect} from './catalog.js';
import {lampSide} from './lamp.js';
import {MagicLampEffect} from './meshes.js';
import {createShader} from './shaders.js';

const EFFECT_NAME = 'hsx-fx';
const LINEAR = Clutter.AnimationMode.LINEAR;
const FADE = Clutter.AnimationMode.EASE_OUT_QUAD;

/** private parts of WindowManager this file relies on */
const NEEDED = [
    '_minimizing', '_unminimizing', '_mapping', '_destroying', '_resizing',
    '_minimizeWindowDone', '_unminimizeWindowDone', '_mapWindowDone',
    '_destroyWindowDone', '_sizeChangeWindowDone', '_waitForOverviewToHide',
];

export class WindowAnimations {
    /**
     * @param {Gio.Settings} settings - Windows FX settings
     * @param {Function} beforeEffect - called with each actor about to animate
     */
    constructor(settings, beforeEffect) {
        this._settings = settings;
        this._beforeEffect = beforeEffect;
        // actor -> name of the *Done() method that ends its effect
        this._running = new Map();
        this._sizeChange = new WeakMap();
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
    }

    stop() {
        this._started = false;
        global.window_manager.disconnectObject(this);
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
        actor.remove_all_transitions();
        actor.set(REST);
        Main.wm[done](global.window_manager, actor);
    }

    /**
     * Stop GNOME's transition without ending the effect: its onStopped looks
     * the actor up in `set` first.
     *
     * @returns {boolean} false when GNOME is not animating this actor
     */
    _takeOver(actor, set, done) {
        if (!set.delete(actor))
            return false;
        try {
            actor.remove_all_transitions();
        } finally {
            set.add(actor);
        }
        this._running.set(actor, done);
        this._beforeEffect(actor);
        return true;
    }

    /** dialogs only when asked for; fullscreen windows keep GNOME's effects */
    _wanted(actor) {
        const window = actor.metaWindow;
        if (window.is_monitor_sized())
            return false;
        return this._settings.get_boolean('fx-dialogs') ||
            window.window_type === Meta.WindowType.NORMAL && !window.get_transient_for();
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
            if (this._takeOver(actor, wm._mapping, '_mapWindowDone'))
                this._enter(actor, pick);
        } catch (e) {
            logError(e, '[windows-fx] open');
            this._finish(actor);
        }
    }

    _destroy(actor) {
        const pick = pickEffect(this._settings, 'close');
        if (pick && this._wanted(actor) &&
            this._takeOver(actor, Main.wm._destroying, '_destroyWindowDone'))
            this._leave(actor, pick);
    }

    _minimize(actor) {
        const pick = pickEffect(this._settings, 'minimize');
        if (pick && !actor.metaWindow.is_monitor_sized() &&
            this._takeOver(actor, Main.wm._minimizing, '_minimizeWindowDone'))
            this._leave(actor, pick);
    }

    _unminimize(actor) {
        const pick = pickEffect(this._settings, 'restore');
        if (!pick || actor.metaWindow.is_monitor_sized() ||
            !this._takeOver(actor, Main.wm._unminimizing, '_unminimizeWindowDone'))
            return;
        // GNOME has moved the actor onto the icon to start from there
        const rect = actor.metaWindow.get_buffer_rect();
        actor.set_position(rect.x, rect.y);
        this._enter(actor, pick);
    }

    /** from nothing to the plain window */
    _enter(actor, {effect, time}) {
        actor.set_pivot_point(0.5, 0.5);
        if (!effect.state) {
            actor.set({...REST, opacity: 255});
            this._progress(actor, effect, 1, 0, time);
            return;
        }
        actor.set({...actorProps(effect.state, actor.height), opacity: 0});
        this._ease(actor, REST, 255, time, effect.enterMode);
    }

    /** from the plain window to nothing */
    _leave(actor, {effect, time}) {
        actor.set_pivot_point(0.5, 0.5);
        actor.set({...REST, opacity: 255});
        if (!effect.state) {
            this._progress(actor, effect, 0, 1, time);
            return;
        }
        const state = effect.leaveState ?? effect.state;
        this._ease(actor, actorProps(state, actor.height), 0, time, effect.leaveMode);
    }

    /**
     * Opacity runs on its own curve: a BACK curve overshoots, and Clutter
     * stores opacity in 8 bits, where 255 + 10 % is nearly transparent.
     */
    _ease(actor, props, opacity, duration, mode = 'EASE_OUT_QUAD') {
        actor.ease({...props, duration, mode: Clutter.AnimationMode[mode]});
        // the end is tied to the opacity: it always changes, while a property
        // that keeps its value may get no transition and stop at once
        actor.ease({opacity, duration, mode: FADE, onStopped: () => this._finish(actor)});
    }

    /** a mesh or shader effect */
    _progress(actor, effect, from, to, duration) {
        const parts = effect.lamp ? [this._createLamp(actor)] : this._createShader(actor, effect.shader);
        const main = parts.at(-1);
        main.progress = from;
        for (const part of parts.slice(0, -1))
            actor.add_effect(part);
        actor.add_effect_with_name(EFFECT_NAME, main);
        actor.ease_property(`@effects.${EFFECT_NAME}.progress`, to, {
            duration,
            mode: LINEAR,
            onStopped: () => {
                // no frame is drawn between these two
                for (const part of parts) {
                    if (part.get_actor())
                        actor.remove_effect(part);
                }
                this._finish(actor);
            },
        });
    }

    _createShader(actor, shader) {
        const {effect, room} = createShader(shader, actor.width, actor.height, {
            grain: this._settings.get_int('fx-particle-size'),
            direction: this._settings.get_string('fx-dust-direction'),
            seed: Math.floor(Math.random() * 1000),
        });
        return room ? [room, effect] : [effect];
    }

    _createLamp(actor) {
        const [icon, monitor] = this._iconRect(actor.metaWindow);
        const win = {x: actor.x, y: actor.y, width: actor.width, height: actor.height};
        return new MagicLampEffect(win, icon, lampSide(icon, monitor));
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
            !this._takeOver(actor, Main.wm._resizing, '_sizeChangeWindowDone'))
            return;
        clone.remove_all_transitions();

        const {effect, time: duration} = pick;
        // the old size fades out above the new one; its end ends the effect
        clone.ease({opacity: 0, duration, mode: FADE, onStopped: () => this._finish(actor)});
        if (!effect.resizeMode) {
            actor.set({scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0});
            return;
        }
        const mode = Clutter.AnimationMode[effect.resizeMode];
        const target = actor.metaWindow.get_frame_rect();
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
}
