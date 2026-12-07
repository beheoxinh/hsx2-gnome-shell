import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { shouldSkipElementUpdate } from '../modules/alienware-topbar@hsx2coder/subsystems/system-monitor/common.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [, bytes] = file.load_contents(null);
    return new TextDecoder().decode(bytes);
}

const ACTIVE_BASE = {
    monitorsCount: 2,
    monitorsOff: false,
    isLocked: false,
    shieldLocked: false,
    shieldActive: false,
    lockAnimating: false,
    menuOpen: false,
    actorVisible: true,
};

export function run({ assert, assertEqual }) {
    return [
        [
            'active desktop updates enabled elements',
            () => {
                assertEqual(shouldSkipElementUpdate(ACTIVE_BASE), false);
            },
        ],
        [
            'fullscreen game (panelBox unmapped, actor visible, unlocked) keeps monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsCount: 2 }), false);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsCount: 1 }), false);
            },
        ],
        [
            'DPMS display off stops monitoring even when actor is visible or menu is open',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsOff: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsOff: true, menuOpen: true }), true);
            },
        ],
        [
            'zero monitors stops monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsCount: 0 }), true);
            },
        ],
        [
            'idle blank / ScreenShield active stops monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, shieldActive: true }), true);
            },
        ],
        [
            'screen locked or lock animating stops monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, isLocked: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, shieldLocked: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, lockAnimating: true }), true);
            },
        ],
        [
            'disabled element skips when menu closed and updates when menu open unless locked/off',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: false }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: true }), false);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: true, monitorsOff: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: true, shieldLocked: true }), true);
            },
        ],
        [
            'system-monitor extension wires shouldSkipElementUpdate and cleans up power-save watch',
            () => {
                const src = readText('modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js');
                const timerStart = src.indexOf('restart_update_timer(');
                const timerEnd = src.indexOf('tip_format(', timerStart);
                const timerBody = src.slice(timerStart, timerEnd);
                assert(timerBody.includes('shouldSkipElementUpdate('),
                    'restart_update_timer must delegate gating to shouldSkipElementUpdate');
                const timerCode = timerBody.replace(/\/\/.*$/gm, '');
                assert(!/\bis_mapped\s*\(/.test(timerCode),
                    'restart_update_timer must not call actor.is_mapped()');

                const disableStart = src.indexOf('    disable() {');
                const disableBody = src.slice(disableStart);
                assert(disableBody.includes('this._powerSaveCancellable.cancel()'),
                    'disable() must cancel _powerSaveCancellable');
                assert(disableBody.includes('this._monitorManager.disconnect(this._powerSaveSignalId)'),
                    'disable() must disconnect _powerSaveSignalId');
            },
        ],
    ];
}
