/**
 * Windows FX: effects for opening, closing, minimizing, restoring,
 * maximizing and moving windows. With the main switch off (the default) only
 * the settings handlers and the D-Bus object for the preview exist.
 */

import {EffectPreview} from './preview.js';
import {WindowAnimations} from './windowAnimations.js';
import {WobblyWindows} from './wobblyWindows.js';

export class WindowFx {
    /** @param {Gio.Settings} settings - org.gnome.shell.extensions.windows-fx */
    constructor(settings) {
        this._settings = settings;
        this._animations = null;
        this._wobbly = null;
        this._preview = new EffectPreview(settings);
    }

    start() {
        this._settings.connectObject(
            'changed::fx-enabled', () => this._sync(),
            'changed::fx-move', () => this._sync(),
            this);
        this._sync();
        // also while the effects are off: look first, then switch them on
        this._preview.start();
    }

    stop() {
        this._settings.disconnectObject(this);
        this._preview.stop();
        this._apply(false, false);
    }

    _sync() {
        const on = this._settings.get_boolean('fx-enabled');
        this._apply(on, on && this._settings.get_boolean('fx-move'));
    }

    _apply(animations, wobbly) {
        if (animations && !this._animations) {
            // a window about to animate must not wobble at the same time
            this._animations = new WindowAnimations(this._settings,
                actor => this._wobbly?.drop(actor));
            this._animations.start();
        } else if (!animations && this._animations) {
            this._animations.stop();
            this._animations = null;
        }
        if (wobbly && !this._wobbly) {
            this._wobbly = new WobblyWindows(this._settings);
            this._wobbly.start();
        } else if (!wobbly && this._wobbly) {
            this._wobbly.stop();
            this._wobbly = null;
        }
    }
}
