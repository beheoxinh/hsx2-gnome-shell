// Keyboard Shortcut: a key of the user's choice opens GNOME's screenshot tool
// with Selection chosen (spec §5.3). Shell only. mutter follows later changes
// of the key's value by itself, so a new key needs no re-bind.

import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MODES} from './ctrlShift.js';
import {KEYS} from './rules.js';

const NO_SELECTION = 'Opens the screenshot tool, but Selection cannot be chosen in advance';

export class AreaScreenshotKey {
    constructor(settings) {
        this._settings = settings;
        this._bound = false;
    }

    /**
     * @param {boolean} on
     * @returns {string|null} why the key cannot work as asked, if it cannot
     */
    sync(on) {
        if (!on) {
            this._unbind();
            return null;
        }
        if (!this._bound) {
            const action = Main.wm.addKeybinding(KEYS.screenshotKey, this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, MODES, () => this._press());
            if (action === Meta.KeyBindingAction.NONE)
                return 'GNOME refused the area screenshot key';
            this._bound = true;
        }
        return this._selection() ? null : NO_SELECTION;
    }

    // GNOME 50 ui/screenshot.js:1305 ScreenshotUI._selectionButton; its own
    // "s" key sets checked the same way (screenshot.js:2209)
    _selection() {
        const button = Main.screenshotUI?._selectionButton;
        return button && 'checked' in button ? button : null;
    }

    _press() {
        const button = this._selection();
        if (button)
            button.checked = true;
        Main.screenshotUI.open().catch(e => logError(e, '[GCM] area screenshot failed'));
    }

    _unbind() {
        if (!this._bound)
            return;
        Main.wm.removeKeybinding(KEYS.screenshotKey);
        this._bound = false;
    }

    destroy() {
        this._unbind();
    }
}
