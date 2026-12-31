/**
 * alienware-topbar — sole owner of the GNOME Shell top bar.
 *
 * Subsystems, in enable order:
 *   panel          geometry, visibility, panel items
 *                  (clock & calendar and quick settings are GNOME's own menus:
 *                  they live in alienware-gnome-customizer-manager)
 *   topbar-clone   the same bar rendered on every secondary monitor
 *   widgets        clipboard indicator and command menus injected into the bar
 *
 * Everything that needs to reach the panel from another module goes through
 * PanelHost (subsystems/panel/host.js); nothing outside this directory may
 * import Main.panel for writing.
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';

import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {DateMenuVisibility} from '../../lib/dateMenuVisibility.js';
import {isHeadlessSession} from '../../lib/headless.js';
import {isLoginBuilding, isSuiteBuilding} from '../../lib/shieldFx.js';
import {Turns} from '../../lib/turns.js';
import {PanelHost} from './subsystems/panel/host.js';
import {PanelExtension} from './subsystems/panel/extension.js';
import {TopbarCloneSubsystem} from './subsystems/topbar-clone/main.js';
import ClipboardIndicatorExtension from './subsystems/widgets/clipboard/extension.js';
import CommandMenuExtension from './subsystems/widgets/command-menu/extension.js';
import SystemMonitorExtension, {unavailable as systemMonitorError} from './subsystems/system-monitor/extension.js';
import {prefetch_sensors} from './subsystems/system-monitor/common.js';
import AppIndicatorExtension from './subsystems/appindicator/extension.js';
import CapsNumTouchpadExtension from './subsystems/capsnum-touchpad/extension.js';

const SUB_SCHEMAS = {
    clipboard: 'org.gnome.shell.extensions.clipboard-indicator',
    commandMenu: 'org.gnome.shell.extensions.commandmenu2',
    systemMonitor: 'org.gnome.shell.extensions.system-monitor-next-applet',
    appIndicator: 'org.gnome.shell.extensions.indicators-appindicator',
    capsNumTouchpad: 'org.gnome.shell.extensions.capsnum-touchpad',
};

let toldNoSystemMonitor = false;

/** Once per Shell run: the clock stays where it is and this says why. */
function reportNoSystemMonitor() {
    if (toldNoSystemMonitor)
        return;
    toldNoSystemMonitor = true;
    logError(systemMonitorError, '[alienware-topbar] System Monitor is off on this system');
    Main.notify('Alienware Suite', `System Monitor is off: ${systemMonitorError.message}`);
}

export default class TopbarExtension extends Extension {
    #settingsRef = null;
    #panel = null;
    #clone = null;
    #clipboard = null;
    #commandMenu = null;
    #systemMonitor = null;
    #systemMonitorWait = null;
    #systemMonitorReady = null;
    #appIndicator = null;
    #capsNumTouchpad = null;
    #hostUnwatch = null;
    #settingsIds = [];
    #enableTurns = null;
    #enabled = false;

    enable() {
        this.#enabled = true;
        const shellVersion = Number.parseInt(Config.PACKAGE_VERSION.split('.')[0]);
        PanelHost.enable(shellVersion);

        if (isHeadlessSession())
            log('[alienware-topbar] headless session detected: hardware-only toggles disabled');

        const settings = this.getSettings();
        this.#settingsRef = settings;

        this.#panel = new PanelExtension(settings);
        this.#panel.enable();

        // widgets are panel items: rebuild them when the panel engine restarts
        this.#hostUnwatch = PanelHost.watch(() => this.#rebuildWidgets());

        this.#clone = new TopbarCloneSubsystem({settings, extension: this});
        this.#clone.enable();

        // System Monitor hands the clock back through DateMenuVisibility when it
        // is torn down, so toggle each optional subsystem on its own
        this.#settingsIds.push(settings.connect('changed::enable-system-monitor', () => this.#syncSystemMonitor()));
        this.#settingsIds.push(settings.connect('changed::enable-indicators', () => this.#syncAppIndicator()));

        if (isSuiteBuilding()) {
            const turns = (this.#enableTurns = new Turns());
            return (async () => {
                try {
                    if (!(await turns.nextFrame()) || !this.#enabled || !PanelHost.available)
                        return;
                    if (this.#enableTurns === turns)
                        this.#enableTurns = null;
                    this.#rebuildWidgets();
                    if (this.#systemMonitorReady)
                        await this.#systemMonitorReady;
                } finally {
                    if (this.#enableTurns === turns)
                        this.#enableTurns = null;
                }
            })();
        }

        this.#rebuildWidgets();
        // the suite's unlock build waits for the deferred System Monitor too
        return this.#systemMonitorReady ?? undefined;
    }

    disable() {
        this.#enabled = false;
        this.#enableTurns?.cancel();
        this.#enableTurns = null;
        // Extension.getSettings() hands back a fresh Gio.Settings each call, so
        // disconnecting through it targets an object that never owned the ids.
        for (const id of this.#settingsIds) {
            try { this.#settingsRef?.disconnect(id); } catch (e) {}
        }
        this.#settingsIds = [];
        this.#settingsRef = null;
        this.#rebuildWidgets(true);
        this.#hostUnwatch?.();
        this.#hostUnwatch = null;

        this.#clone?.disable();
        this.#clone = null;

        this.#panel?.disable();
        this.#panel = null;

        PanelHost.disable();
    }

    /**
     * Tear the widget subsystems down, then build them again unless this is
     * the disabling pass. One teardown path so a future field cannot be added
     * to only one of two identical blocks.
     * @param {boolean} teardown true while disabling
     */
    #rebuildWidgets(teardown = false) {
        if (!teardown && this.#enableTurns)
            return;

        try {
            this.#capsNumTouchpad?.disable();
        } catch (e) {
            logError(e, '[alienware-topbar] capsNumTouchpad disable failed');
        }
        this.#capsNumTouchpad = null;

        try {
            this.#appIndicator?.disable();
        } catch (e) {
            logError(e, '[alienware-topbar] appIndicator disable failed');
        }
        this.#appIndicator = null;

        if (this.#systemMonitorWait) {
            this.#systemMonitorWait();
            this.#systemMonitorWait = null;
            // the deferred build never ran: give the clock its place back
            if (!this.#systemMonitor)
                DateMenuVisibility.setOccupied(false);
        }
        this.#systemMonitorReady = null;
        try {
            this.#systemMonitor?.disable();
        } catch (e) {
            logError(e, '[alienware-topbar] systemMonitor disable failed');
        }
        this.#systemMonitor = null;

        try {
            this.#commandMenu?.disable();
        } catch (e) {
            logError(e, '[alienware-topbar] commandMenu disable failed');
        }
        this.#commandMenu = null;

        try {
            this.#clipboard?.disable();
        } catch (e) {
            logError(e, '[alienware-topbar] clipboard disable failed');
        }
        this.#clipboard = null;

        if (teardown)
            return;

        const settings = this.#settingsRef ?? this.getSettings();

        // each widget subsystem is a real Extension and needs its own
        // settings-schema, but the schemas dir is this module's
        const baseMeta = {
            uuid: this.uuid,
            dir: this.dir,
            path: this.path,
            url: `file://${this.path}/`,
        };

        try {
            this.#clipboard = new ClipboardIndicatorExtension({
                ...baseMeta,
                ...this.metadata,
                'settings-schema': SUB_SCHEMAS.clipboard,
            });
            this.#clipboard.enable();
        } catch (e) {
            logError(e, '[alienware-topbar] clipboard enable failed');
        }

        try {
            this.#commandMenu = new CommandMenuExtension({
                ...baseMeta,
                ...this.metadata,
                'settings-schema': SUB_SCHEMAS.commandMenu,
            });
            this.#commandMenu.enable();
        } catch (e) {
            logError(e, '[alienware-topbar] commandMenu enable failed');
        }

        if (settings.get_boolean('enable-system-monitor')) {
            this.#syncSystemMonitor();
        }

        if (settings.get_boolean('enable-indicators')) {
            this.#syncAppIndicator();
        }

        try {
            this.#capsNumTouchpad = new CapsNumTouchpadExtension({
                ...baseMeta,
                ...this.metadata,
                'settings-schema': SUB_SCHEMAS.capsNumTouchpad,
            });
            this.#capsNumTouchpad.enable();
        } catch (e) {
            logError(e, '[alienware-topbar] capsNumTouchpad enable failed');
        }
    }

    #baseMeta() {
        return {
            uuid: this.uuid,
            dir: this.dir,
            path: this.path,
            url: `file://${this.path}/`,
        };
    }

    #syncSystemMonitor() {
        if (this.#enableTurns || !this.#enabled)
            return;
        if (this.#systemMonitorWait) {
            this.#systemMonitorWait();
            this.#systemMonitorWait = null;
        }
        this.#systemMonitorReady = null;
        try {
            this.#systemMonitor?.disable();
        } catch (e) {
            logError(e, '[alienware-topbar] systemMonitor disable failed');
        }
        this.#systemMonitor = null;
        DateMenuVisibility.setOccupied(false);

        const settings = this.#settingsRef ?? this.getSettings();
        if (!settings.get_boolean('enable-system-monitor'))
            return;
        if (systemMonitorError) {
            reportNoSystemMonitor();
            return;
        }
        const baseMeta = this.#baseMeta();
        const build = async turns => {
            try {
                this.#systemMonitor = new SystemMonitorExtension({
                    ...baseMeta,
                    ...this.metadata,
                    'settings-schema': SUB_SCHEMAS.systemMonitor,
                });
                await this.#systemMonitor.enableAsync(turns);
            } catch (e) {
                logError(e, '[alienware-topbar] systemMonitor enable failed');
                try {
                    this.#systemMonitor?.disable();
                } catch {}
                this.#systemMonitor = null;
            }
        };
        this.#systemMonitorWait = this.#deferSystemMonitor(build);
    }

    #syncAppIndicator() {
        if (this.#enableTurns || !this.#enabled)
            return;
        try {
            this.#appIndicator?.disable();
        } catch (e) {
            logError(e, '[alienware-topbar] appIndicator disable failed');
        }
        this.#appIndicator = null;

        const settings = this.#settingsRef ?? this.getSettings();
        if (!settings.get_boolean('enable-indicators'))
            return;
        const baseMeta = this.#baseMeta();
        try {
            this.#appIndicator = new AppIndicatorExtension({
                ...baseMeta,
                ...this.metadata,
                'settings-schema': SUB_SCHEMAS.appIndicator,
            });
            this.#appIndicator.enable();
        } catch (e) {
            logError(e, '[alienware-topbar] appIndicator enable failed');
        }
    }

    /**
     * Build System Monitor in a main loop turn of its own. Its enable() makes
     * a dozen charts and reads /proc and sysfs: ~200 ms in the login log,
     * 40-65 ms per unlock on the testbed, the largest single piece of the
     * topbar. At login it waits for the session to be up as well, since the
     * modules are enabled right as the shell starts its opening animation;
     * on unlock it runs as its own step of the suite's staged build
     * (#systemMonitorReady keeps the lock dialog up until it is done).
     * The clock's place is held meanwhile, so the clock does not show and then
     * get swapped out.
     *
     * The first build of the session also scans the hwmon chips (~145 ms of
     * the login cost on the testbed); that scan runs on GIO's threads while
     * the shell starts up, and the build waits for it. Later builds find it
     * cached and do not wait.
     * @param {Function} build builds and enables the applet
     * @returns {Function} cancels the wait
     */
    #deferSystemMonitor(build) {
        DateMenuVisibility.setOccupied(true);
        const atLogin = Main.layoutManager._startingUp;
        let startupId = 0;
        let cancelled = false;
        let resolve;
        this.#systemMonitorReady = new Promise(r => (resolve = r));
        const scan = new Gio.Cancellable();
        const scanned = prefetch_sensors(['temp', 'fan'], scan);
        // a turn of its own in the suite's shared queue, between the other
        // modules' staged steps
        const turns = new Turns();

        let cancel = null;
        const run = async () => {
            await scanned; // never rejects
            if (cancelled)
                return;
            turns.run(async () => {
                try {
                    await build(turns);
                } finally {
                    if (this.#systemMonitorWait === cancel)
                        this.#systemMonitorWait = null;
                    if (!cancelled) {
                        if (!this.#systemMonitor)   // construction failed: hand the clock back
                            DateMenuVisibility.setOccupied(false);
                        const tray = this.#systemMonitor?.__sm?.tray;
                        // on unlock the lock dialog still covers the bar; on cold login
                        // the whole panelBox fades in once settled
                        if (tray && atLogin && !isLoginBuilding()) {
                            tray.opacity = 0;
                            tray.ease({opacity: 255, duration: 250, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                        }
                    }
                    resolve();
                }
            });
        };

        if (atLogin) {
            startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(startupId);
                startupId = 0;
                run();
            });
        } else {
            run();
        }
        cancel = () => {
            cancelled = true;
            scan.cancel();
            turns.cancel();
            if (startupId)
                Main.layoutManager.disconnect(startupId);
            startupId = 0;
            resolve(); // never leave the unlock build waiting on a cancelled build
        };
        return cancel;
    }
}
