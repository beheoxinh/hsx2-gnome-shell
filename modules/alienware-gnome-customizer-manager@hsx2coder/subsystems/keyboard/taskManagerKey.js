// Keyboard Shortcut: a key of the user's choice opens the task manager,
// Mission Center or else System Monitor (quick keys spec §3). Shell only.
// mutter follows later changes of the key's value by itself, so a new key
// needs no re-bind.

import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MODES} from './ctrlShift.js';
import {KEYS, TASK_MANAGER_APPS} from './rules.js';

const NO_APP = 'Install Mission Center or System Monitor';

/** @returns {Shell.App|null} the first task manager that is installed */
function taskManager() {
    const apps = Shell.AppSystem.get_default();
    for (const id of TASK_MANAGER_APPS) {
        const app = apps.lookup_app(id);
        if (app)
            return app;
    }
    return null;
}

export class TaskManagerKey {
    constructor(settings) {
        this._settings = settings;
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
        return taskManager() ? null : NO_APP;
    }

    _press() {
        try {
            taskManager()?.activate();
        } catch (e) {
            logError(e, '[GCM] task manager key failed');
        }
    }

    _unbind() {
        if (!this._bound)
            return;
        Main.wm.removeKeybinding(KEYS.taskManagerKey);
        this._bound = false;
    }

    destroy() {
        this._unbind();
    }
}
