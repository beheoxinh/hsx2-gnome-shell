/**
 * Windows FX: effects for opening, closing, minimizing, restoring,
 * maximizing and moving windows, for the Show Apps screen, and a glow around
 * the focused window. With the main switch off (the default) only the
 * settings handlers and the D-Bus object for the preview exist.
 */

import {AppGridFx} from './appGrid.js';
import {FocusGlow} from './focusGlow.js';
import {EffectPreview} from './preview.js';
import {AppScreenFx} from './screenFx.js';
import {dropTextures} from './textures.js';
import {WindowAnimations} from './windowAnimations.js';
import {WindowMoves} from './windowMoves.js';

export class WindowFx {
    /** @param {Gio.Settings} settings - org.gnome.shell.extensions.windows-fx */
    constructor(settings) {
        this._settings = settings;
        this._animations = null;
        this._moves = null;
        this._glow = null;
        this._apps = null;
        this._screen = null;
        this._preview = new EffectPreview(settings);
    }

    start() {
        this._settings.connectObject(
            'changed::fx-enabled', () => this._sync(),
            'changed::fx-move', () => this._sync(),
            'changed::fx-focus', () => this._sync(),
            'changed::fx-apps', () => this._sync(),
            'changed::fx-apps-screen', () => this._sync(),
            this);
        this._sync();
        // also while the effects are off: look first, then switch them on
        this._preview.start();
        // The Shell quits without disabling extensions, drops its JS engine and
        // only then destroys the window actors. An effect written in JS that is
        // still on one of them is called then, and the Shell crashes.
        global.connectObject('shutdown', () => this.stop(), this);
    }

    stop() {
        global.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._preview.stop();
        this._apply(false, false, false);
        dropTextures();
    }

    _sync() {
        const on = this._settings.get_boolean('fx-enabled');
        this._apply(on, on && this._settings.get_boolean('fx-move'), on && this._settings.get_boolean('fx-focus'),
            {apps: on && this._settings.get_boolean('fx-apps'), screen: on && this._settings.get_boolean('fx-apps-screen')});
    }

    _apply(animations, moves, glow, {apps = false, screen = false} = {}) {
        if (animations && !this._animations) {
            this._animations = new WindowAnimations(this._settings, {
                before: (actor, {shader, newShader, lamp}) => {
                    // one effect at a time
                    this._moves?.drop(actor);
                    if (shader || newShader || lamp)
                        this._glow?.hold(actor);
                },
                after: actor => this._glow?.release(actor),
            });
            this._animations.start();
        } else if (!animations && this._animations) {
            this._animations.stop();
            this._animations = null;
        }
        if (moves && !this._moves) {
            this._moves = new WindowMoves(this._settings, {
                before: actor => this._glow?.hold(actor),
                after: actor => this._glow?.release(actor),
                busy: actor => this._animations?.busy(actor) ?? false,
            });
            this._moves.start();
        } else if (!moves && this._moves) {
            this._moves.stop();
            this._moves = null;
        }
        if (screen && !this._screen) {
            this._screen = new AppScreenFx(this._settings, {
                coming: on => this._apps?.screenComes(on),
                came: () => this._apps?.screenCame(),
                leaving: (most, onDone) => this._apps?.screenLeaves(most, onDone) ?? 0,
            });
            this._screen.start();
        } else if (!screen && this._screen) {
            this._screen.stop();
            this._screen = null;
            this._apps?.screenComes(false);
        }
        if (apps && !this._apps) {
            this._apps = new AppGridFx(this._settings);
            this._apps.start();
        } else if (!apps && this._apps) {
            this._apps.stop();
            this._apps = null;
        }
        if (glow && !this._glow) {
            this._glow = new FocusGlow(this._settings);
            this._glow.start();
        } else if (!glow && this._glow) {
            this._glow.stop();
            this._glow = null;
        }
    }
}
