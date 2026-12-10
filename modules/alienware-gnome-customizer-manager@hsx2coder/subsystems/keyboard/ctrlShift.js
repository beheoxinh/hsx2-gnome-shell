// Keyboard Shortcut: tap Ctrl+Shift to switch the input source, Unikey style
// (spec §5.5). Shell only.
//
// mutter matches the arm accelerators (`<Control>Shift_L`…) when the second
// modifier goes down. filter-keybinding returns true for them, so mutter does
// not consume the key and the app still sees it. The detector then waits for
// the next input event through a one-shot user-active watch of the core idle
// monitor: a Ctrl/Shift release switches, anything else cancels. Proven on
// the testbed with a real ibus-daemon (spec §4).

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getInputSourceManager} from 'resource:///org/gnome/shell/ui/status/keyboard.js';

import {Detector, describeEvent} from './detector.js';
import {KEYS} from './rules.js';

/** every mode except the login, lock and unlock screens */
export const MODES = Shell.ActionMode.ALL &
    ~(Shell.ActionMode.LOGIN_SCREEN | Shell.ActionMode.LOCK_SCREEN | Shell.ActionMode.UNLOCK_SCREEN);

export class CtrlShiftSwitcher {
    constructor(settings) {
        this._settings = settings;
        this._detector = new Detector();
        this._bound = false;
        this._filterId = 0;
        this._watchId = 0;
        this._monitor = null;
    }

    /**
     * @param {boolean} on
     * @returns {string|null} why the switch cannot work, if it cannot
     */
    sync(on) {
        if (!on) {
            this._unbind();
            return null;
        }
        if (this._bound)
            return null;
        // GNOME 50 ui/status/keyboard.js:407, InputSourceManager._modifiersSwitcher()
        const manager = getInputSourceManager();
        if (typeof manager?._modifiersSwitcher !== 'function')
            return 'GNOME Shell has no input source switcher to call';
        const action = Main.wm.addKeybinding(KEYS.arm, this._settings, Meta.KeyBindingFlags.NONE, MODES, () => {});
        if (action === Meta.KeyBindingAction.NONE)
            return 'GNOME refused the Ctrl+Shift binding';
        this._bound = true;
        this._monitor = global.backend.get_core_idle_monitor();
        this._filterId = global.window_manager.connect('filter-keybinding', (_wm, binding) => {
            if (binding.get_name() !== KEYS.arm)
                return false;
            if (this._detector.arm(describeEvent(Clutter.get_current_event(), Clutter)))
                this._watch();
            return true;
        });
        return null;
    }

    _watch() {
        if (this._watchId || !this._monitor)
            return;
        this._watchId = this._monitor.add_user_active_watch(() => {
            this._watchId = 0;
            const verdict = this._detector.next(describeEvent(Clutter.get_current_event(), Clutter));
            if (verdict === 'wait')
                this._watch();
            else if (verdict === 'switch')
                this._switch();
        });
    }

    _switch() {
        try {
            getInputSourceManager()._modifiersSwitcher();
        } catch (e) {
            logError(e, '[GCM] Ctrl+Shift input source switch failed');
        }
    }

    _unbind() {
        if (this._watchId) {
            this._monitor?.remove_watch(this._watchId);
            this._watchId = 0;
        }
        if (this._filterId) {
            global.window_manager.disconnect(this._filterId);
            this._filterId = 0;
        }
        if (this._bound) {
            Main.wm.removeKeybinding(KEYS.arm);
            this._bound = false;
        }
        this._monitor = null;
        this._detector.reset();
    }

    destroy() {
        this._unbind();
    }
}
