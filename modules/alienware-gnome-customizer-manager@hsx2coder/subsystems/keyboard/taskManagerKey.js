// Keyboard Shortcut: a key of the user's choice opens the task manager,
// Mission Center or else System Monitor (quick keys spec §4.5). Shell only.
// mutter follows later changes of the key's value by itself, so a new key
// needs no re-bind. While bound, an install or a removal that changes whether
// a task manager app exists asks for a pass, so the status follows it.

import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MODES} from './ctrlShift.js';
import {KEYS} from './rules.js';
import {TaskManagerApps} from './taskManagerApps.js';

const NO_APP = 'Install Mission Center or System Monitor';

export class TaskManagerKey {
    /**
     * @param {Gio.Settings} settings the GCM settings
     * @param {() => void} onAppsChanged asks for a pass
     */
    constructor(settings, onAppsChanged) {
        this._settings = settings;
        this._apps = new TaskManagerApps(Shell.AppSystem.get_default(), onAppsChanged);
        this._bound = false;
    }

    /**
     * Binds even with no app installed: the press looks the app up again,
     * so one installed later works without a re-bind.
     *
     * @param {boolean} on
     * @returns {string|null} why the key cannot work as asked, if it cannot
     */
    sync(on) {
        if (!on) {
            this._unbind();
            return null;
        }
        if (!this._bound) {
            const action = Main.wm.addKeybinding(KEYS.taskManagerKey, this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, MODES, () => this._press());
            if (action === Meta.KeyBindingAction.NONE)
                return 'GNOME refused the task manager key';
            this._bound = true;
        }
        return this._apps.watch() ? null : NO_APP;
    }

    _press() {
        try {
            this._apps.find()?.activate();
        } catch (e) {
            logError(e, '[GCM] task manager key failed');
        }
    }

    _unbind() {
        this._apps.unwatch();
        if (!this._bound)
            return;
        Main.wm.removeKeybinding(KEYS.taskManagerKey);
        this._bound = false;
    }

    destroy() {
        this._unbind();
    }
}
