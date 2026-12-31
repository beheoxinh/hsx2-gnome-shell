/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2019 Sergio Costas (rastersoft@gmail.com)
 * Based on code original (C) Carlos Soriano
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
'use strict';
import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import Gio from 'gi://Gio'
import Meta from 'gi://Meta'
import St from 'gi://St'

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js'

import * as EmulateX11 from './emulateX11WindowType.js';
import * as VisibleArea from './visibleArea.js';
import * as GnomeShellOverride from './gnomeShellOverride.js';
import * as NautilusSync from './nautilusSync.js';
import {AppsMenuEntry} from './appsMenuEntry.js';
import {BackgroundController} from './background/controller.js';
import {isShellClosing} from '../../lib/shellClosing.js';
import {CUT_MIMETYPES, cutUris, isSameCut} from './cutClipboard.js';

const Clipboard = St.Clipboard.get_default();
const CLIPBOARD_TYPE = St.ClipboardType.CLIPBOARD;

function is_wayland_compositor() {
    return Meta.is_wayland_compositor === undefined ||
           Meta.is_wayland_compositor();
}

// Once per shell process; see the constructor.
let _oldProcessesKilled = false;
let _nautilusSyncedOnce = false;

// Respawn backoff for the desktop helper process.
const RESPAWN_HEALTHY_US = 30 * 1000000;
const RESPAWN_MAX_DELAY_MS = 60 * 1000;

/* A lock runs disable() and then enable() on this module with the desktop
 * still on screen. Stopping the helper there meant a new gjs+Gtk process and
 * a full redraw on every unlock, so a locked disable() parks the running
 * helper and its D-Bus control endpoint here, and the next enable() adopts
 * them. This must live at module scope: the suite drops the instance that
 * parked them on unlock. At most one parked set exists. If the screen unlocks
 * and no enable() takes it, it is released after a grace period, so the helper
 * cannot outlive the module. */
let _lockHandoff = null;
const LOCK_HANDOFF_GRACE_S = 15;

function _isScreenLocked() {
    return Main.sessionMode?.isLocked === true;
}

/* SIGTERM, then SIGKILL after 2 s. A helper stuck in a Gtk/IO call ignores
 * SIGTERM; without the kill it lives on beside its replacement and both draw
 * the desktop. The timer only holds the subprocess, so it is not tied to any
 * instance: it must still fire across a lock/unlock. */
function _terminateDesktopProcess(proc) {
    proc.cancel_timer();
    proc.cancellable?.cancel();
    const subprocess = proc.subprocess;
    if (!subprocess)
        return;
    subprocess.send_signal(15);
    GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 2, () => {
        try {
            if (subprocess.get_identifier())
                subprocess.force_exit();
        } catch (e) {}
        return GLib.SOURCE_REMOVE;
    });
}

function _releaseControlBus(bus) {
    if (bus.connection && bus.groupId)
        bus.connection.unexport_action_group(bus.groupId);
    if (bus.nameId)
        Gio.bus_unown_name(bus.nameId);
}

function _takeLockHandoff() {
    const handoff = _lockHandoff;
    _lockHandoff = null;
    if (handoff) {
        if (handoff.lockSignalId)
            Main.screenShield?.disconnect(handoff.lockSignalId);
        if (handoff.graceTimerId)
            GLib.source_remove(handoff.graceTimerId);
    }
    return handoff;
}

function _destroyLockHandoff() {
    const handoff = _takeLockHandoff();
    if (!handoff)
        return;
    if (handoff.process)
        _terminateDesktopProcess(handoff.process);
    if (handoff.bus)
        _releaseControlBus(handoff.bus);
}

function _parkForLock(process, bus, geometrySig = null) {
    _destroyLockHandoff();
    const handoff = {process, bus, geometrySig, lockSignalId: 0, graceTimerId: 0};
    _lockHandoff = handoff;
    if (!Main.screenShield)
        return;
    handoff.lockSignalId = Main.screenShield.connect('locked-changed', () => {
        if (Main.screenShield.locked || handoff.graceTimerId)
            return;
        handoff.graceTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, LOCK_HANDOFF_GRACE_S, () => {
            handoff.graceTimerId = 0;
            if (_lockHandoff === handoff)
                _destroyLockHandoff();
            return GLib.SOURCE_REMOVE;
        });
    });
}

export default class DING extends Extension {
    constructor(metadata) {
        super(metadata);
        this.DesktopIconsUsableArea = null;
        this.data = {};
        this.data.isEnabled = false;
        this._geomIdleId = 0;
        this._lastGeometrySig = null;
        this.data.launchDesktopId = 0;
        this.data.currentProcess = null;
        this.data.dbusTimeoutId = 0;
        this.data.switchWorkspaceId = 0;

        this.data.GnomeShellOverride = null;

        /* The constructor of the EmulateX11 class only initializes some
        * internal properties, but nothing else. In fact, it has its own
        * enable() and disable() methods. That's why it could have been
        * created here, in init(). But since the rule seems to be NO CLASS
        * CREATION IN INIT UNDER NO CIRCUMSTANCES...
        */
        this.data.x11Manager = null;
        this.data.visibleArea = null;

        /* Ensures that there aren't "rogue" processes.
        * This is a safeguard measure for the case of Gnome Shell being
        * relaunched (for example, under X11, with Alt+F2 and R), to kill
        * any old DING instance. That's why it must be here, in init(),
        * and not in enable() or disable() (disable already guarantees that
        * the current instance is killed).
        *
        * The suite builds a new instance of this class on every unlock, and
        * the scan below is async: run on each construction it raced the
        * launch in enable() and could kill the freshly started desktop.
        * Only the first construction in this shell process can find
        * leftovers from a previous shell, so run it once.
        */
        if (!_oldProcessesKilled) {
            _oldProcessesKilled = true;
            this.doKillAllOldDesktopProcesses();
        }
        this.data.fastFailures = 0;
        this.data.launchAttempts = 0;
        this.data.unlockRecoveryId = 0;
    }

    enable() {
        if (!this.data.GnomeShellOverride) {
            this.data.GnomeShellOverride = new GnomeShellOverride.GnomeShellOverride();
        }
        if (!this.data.x11Manager) {
            this.data.x11Manager = new EmulateX11.EmulateX11WindowType();
        }
        if (!this.DesktopIconsUsableArea) {
            this.DesktopIconsUsableArea = new VisibleArea.VisibleArea();
            this.data.visibleArea = this.DesktopIconsUsableArea;
        }
        if (!this.data.appsMenuEntry)
            this.data.appsMenuEntry = new AppsMenuEntry(this.getSettings());
        this.data.appsMenuEntry.enable();
        // If the desktop is still starting up, we wait until it is ready
        if (Main.layoutManager._startingUp) {
            this.data.startupPreparedId = Main.layoutManager.connect('startup-complete', () => this.innerEnable());
        } else {
            this.data.startupPreparedId = null;
            this.innerEnable();
        }
    }

    disable() {
        this.DesktopIconsUsableArea = null;
        this.data.isEnabled = false;
        const proc = this._detachDesktopProcess();
        const bus = this._detachControlBus();
        // Locked: the helper and its D-Bus name outlive this instance and are
        // adopted by the next enable(). Unlocked: a real disable, nothing survives.
        if (bus?.connection && _isScreenLocked()) {
            _parkForLock(proc, bus, this._lastGeometrySig);
        } else {
            if (proc)
                _terminateDesktopProcess(proc);
            if (bus)
                _releaseControlBus(bus);
            _destroyLockHandoff();
        }
        this.data.GnomeShellOverride.disable();
        this.data.x11Manager.disable();
        this.data.visibleArea.disable();
        this.data.appsMenuEntry?.disable();
        this.data.backgroundController?.disable({locked: _isScreenLocked()});
        this.data.backgroundController = null;

        if (this.data.switchWorkspaceId) {
            global.window_manager.disconnect(this.data.switchWorkspaceId);
            this.data.switchWorkspaceId = 0;
        }
        if (this._geomIdleId) {
            GLib.source_remove(this._geomIdleId);
            this._geomIdleId = 0;
        }

        if (this.data.scaleFactorId) {
            St.ThemeContext.get_for_stage(global.stage).disconnect(this.data.scaleFactorId);
            this.data.scaleFactorId = 0;
        }
        if (this.data.lockedChangedId && Main.screenShield) {
            Main.screenShield.disconnect(this.data.lockedChangedId);
            this.data.lockedChangedId = 0;
        }
        if (this.data.visibleAreaId) {
            this.data.visibleArea.disconnect(this.data.visibleAreaId);
            this.data.visibleAreaId = 0;
        }
        if (this.data.startupPreparedId) {
            Main.layoutManager.disconnect(this.data.startupPreparedId);
            this.data.startupPreparedId = 0;
        }
        if (this.data.monitorsChangedId) {
            Main.layoutManager.disconnect(this.data.monitorsChangedId);
            this.data.monitorsChangedId = 0;
        }
        if (this.data.workareasChangedId) {
            global.display.disconnect(this.data.workareasChangedId);
            this.data.workareasChangedId = 0;
        }
        if (this.data.sizeChangedId) {
            global.window_manager.disconnect(this.data.sizeChangedId);
            this.data.sizeChangedId = 0;
        }
        if (this.data.dbusTimeoutId) {
            GLib.source_remove(this.data.dbusTimeoutId);
            this.data.dbusTimeoutId = 0;
        }
        if (this.data.unlockRecoveryId) {
            GLib.source_remove(this.data.unlockRecoveryId);
            this.data.unlockRecoveryId = 0;
        }
        if (this.data.launchDesktopId) {
            GLib.source_remove(this.data.launchDesktopId);
            this.data.launchDesktopId = 0;
        }
        if (this.data.nautilusSyncId) {
            GLib.source_remove(this.data.nautilusSyncId);
            this.data.nautilusSyncId = 0;
        }
    }

    /**
     * Push an updated Nautilus snapshot (nautilus/*.py) once per enable, only
     * when the user turned "Install into Nautilus" on. Runs on a low-priority
     * idle a few seconds after startup; a handful of small files.
     * Prefs does the install/remove itself when the switch is flipped.
     */
    _scheduleNautilusSync() {
        if (_nautilusSyncedOnce || this.data.nautilusSyncId)
            return;
        this.data.nautilusSyncId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 5, () => {
            this.data.nautilusSyncId = 0;
            try {
                const result = NautilusSync.syncIfEnabled(Gio.File.new_for_path(this.path));
                _nautilusSyncedOnce = true;
                if (!result)
                    return GLib.SOURCE_REMOVE;
                if (result.written.length)
                    console.log(`[DING] Nautilus snapshot updated: ${result.written.join(', ')}`);
                for (const err of result.errors)
                    console.warn(`[DING] Nautilus sync: ${err}`);
            } catch (e) {
                console.warn(`[DING] Nautilus sync failed: ${e.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * The true code that configures everything and launches the desktop program
     */
    innerEnable() {
        if (this.data.startupPreparedId !== null) {
            Main.layoutManager.disconnect(this.data.startupPreparedId);
            this.data.startupPreparedId = null;
        }

        this.data.GnomeShellOverride.enable();
        this._scheduleNautilusSync();

        // under X11 we don't need to cheat, so only do all this under wayland
        if (is_wayland_compositor()) {
            this.data.x11Manager.enable();
        } else {
            this.data.switchWorkspaceId = global.window_manager.connect('switch-workspace', () => {
                let windows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, global.workspace_manager.get_active_workspace());
                windows = global.display.sort_windows_by_stacking(windows);
                if (windows.length) {
                    let topWindow = windows[windows.length - 1];
                    topWindow.focus(Clutter.CURRENT_TIME);
                }
            });
        }

        /*
        * If the desktop geometry changes (because a new monitor has been added, for example),
        * we kill the desktop program. It will be relaunched automatically with the new geometry,
        * thus adapting to it on-the-fly.
        */
        this.data.monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => this.updateDesktopGeometry());
        /*
        * Any change in the workareas must be detected too, for example if the used size
        * changes.
        */
        this.data.workareasChangedId = global.display.connect('workareas-changed', () => this.updateDesktopGeometry());

        /*
        * This callback allows to detect a change in the working area (like when changing the Scale value)
        */
        this.data.visibleAreaId = this.data.visibleArea.connect('updated-usable-area', () => this.updateDesktopGeometry());

        /*
         * This callback allows to detect a change in the scale factor, to adapt the desktop geometry to it.
         */
        this.data.scaleFactorId = St.ThemeContext.get_for_stage(global.stage).connect('notify::scale-factor',
            () => this.updateDesktopGeometry());

        /*
         * Recover margins and geometry when unlocking screen or waking up from lock
         */
        if (Main.screenShield) {
            this.data.lockedChangedId = Main.screenShield.connect('locked-changed', () => {
                if (!Main.screenShield.locked) {
                    // Delay slightly to let Mutter chrome and panels finish layout after unlock
                    if (this.data.unlockRecoveryId)
                        GLib.source_remove(this.data.unlockRecoveryId);
                    this.data.unlockRecoveryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                        this.data.unlockRecoveryId = 0;
                        if (!this.data.isEnabled || isShellClosing())
                            return GLib.SOURCE_REMOVE;
                        try {
                            this.data.visibleArea._refreshMargins();
                            this.updateDesktopGeometry();
                            const dtpModule = Main.extensionManager?.lookup?.('alienware-hsx2coder-gnome@hsx2coder.github.com')?.stateObj?._loaded?.get('alienware-dash-to-panel@hsx2coder');
                            if (dtpModule?.panelManager?._setDesktopIconsMargins) {
                                dtpModule.panelManager._setDesktopIconsMargins();
                            }
                        } catch (e) {
                            logError(e, 'DING screenShield unlock geometry recovery');
                        }
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
        }

        this.data.isEnabled = true;
        this.data.fastFailures = 0;
        if (this.data.launchDesktopId) {
            GLib.source_remove(this.data.launchDesktopId);
            this.data.launchDesktopId = 0;
        }

        if (!this.data.backgroundController) {
            this.data.backgroundController = new BackgroundController(
                this.getSettings(),
                statusJson => this._publishBackgroundStatus(statusJson),
            );
        }
        this.data.backgroundController.enable();

        /*
        * Due to a problem in the Clipboard API in Gtk3, it is not possible to do the CUT/COPY operation from
        * dynamic languages like Javascript, because one of the methods needed is marked as NOT INTROSPECTABLE
        *
        * https://discourse.gnome.org/t/missing-gtk-clipboard-set-with-data-in-gtk-3/6920
        *
        * The right solution is to migrate DING to Gtk4, where the whole API is available, but that is a very
        * big task, so in the meantime, we take advantage of the fact that the St API, in Gnome Shell, can put
        * binary contents in the clipboard, so we use DBus to notify that we want to do a CUT or a COPY operation,
        * passing the URIs as parameters, and delegate that to the DING Gnome Shell extension. This is easily done
        * with a GLib.SimpleAction.
        */
        const handoff = _takeLockHandoff();
        if (handoff?.bus) {
            // Same D-Bus name and exported actions as before the lock; only the
            // handlers belong to this instance now.
            this._lastGeometrySig = handoff.geometrySig ?? null;
            this.data.dbusConnectionId = handoff.bus.nameId;
            this._attachControlBus(handoff.bus);
            // Monitors and the usable area may have changed while locked.
            this.updateDesktopGeometry();
            if (handoff.process?.process_running) {
                // disable() kept no monitor data and updateDesktopGeometry()
                // only pushes it from an idle; the adopted windows parse their
                // "Desktop Icons N" title right now and need it to be placed.
                if (Main.layoutManager.monitors.length)
                    this.getDesktopGeometry();
                this._adoptDesktopProcess(handoff.process);
            } else {
                this.launchDesktop();
            }
            return;
        }

        this.data.dbusConnectionId = Gio.bus_own_name(Gio.BusType.SESSION, 'com.rastersoft.dingextension', Gio.BusNameOwnerFlags.NONE, null, (connection, name) => {
            this._attachControlBus(this._createControlBus(connection));
            this.launchDesktop();
        }, null);
    }

    /* The D-Bus control endpoint: the actions the desktop helper activates
     * (copy, cut, geometry refresh). Created once per name ownership and
     * exported; handlers are attached per instance, see _attachControlBus. */
    _createControlBus(connection) {
        const doCopy = new Gio.SimpleAction({
            name: 'doCopy',
            parameter_type: new GLib.VariantType('as'),
        });
        const doCut = new Gio.SimpleAction({
            name: 'doCut',
            parameter_type: new GLib.VariantType('as'),
        });
        const consumeCut = new Gio.SimpleAction({
            name: 'consumeCut',
            parameter_type: new GLib.VariantType('as'),
        });
        const cutFiles = Gio.SimpleAction.new_stateful('cutFiles', null, new GLib.Variant('as', []));
        const disableTimer = new Gio.SimpleAction({
            name: 'disableTimer',
        });
        const refreshGeometry = new Gio.SimpleAction({
            name: 'refreshGeometry',
        });
        const desktopGeometry = Gio.SimpleAction.new_stateful('desktopGeometry', new GLib.VariantType('av'), this.getDesktopGeometry());
        desktopGeometry.set_enabled(true);
        const nextBackground = new Gio.SimpleAction({
            name: 'nextBackground',
            parameter_type: new GLib.VariantType('i'),
        });
        const nextBackgroundConnector = new Gio.SimpleAction({
            name: 'nextBackgroundConnector',
            parameter_type: new GLib.VariantType('s'),
        });
        const initialBgStatus = this.data.backgroundController?.getStatusJson()
            ?? '{"enabled":false,"canAdvance":false}';
        const backgroundStatus = Gio.SimpleAction.new_stateful(
            'backgroundStatus',
            null,
            new GLib.Variant('s', initialBgStatus),
        );
        backgroundStatus.set_enabled(true);
        const actionGroup = new Gio.SimpleActionGroup();
        for (const action of [doCopy, doCut, consumeCut, cutFiles, disableTimer, refreshGeometry, desktopGeometry, nextBackground, nextBackgroundConnector, backgroundStatus])
            actionGroup.add_action(action);
        const groupId = connection.export_action_group('/com/rastersoft/dingextension/control', actionGroup);
        return {connection, groupId, actionGroup, doCopy, doCut, consumeCut, cutFiles, disableTimer, refreshGeometry, desktopGeometry, nextBackground, nextBackgroundConnector, backgroundStatus};
    }

    /* Handlers hold `this` of the instance that attached them, so they are
     * attached per instance and removed in _detachControlBus(); the actions
     * themselves can outlive the instance. */
    _attachControlBus(bus) {
        const d = this.data;
        d.dbusConnection = bus.connection;
        d.dbusConnectionGroupId = bus.groupId;
        d.actionGroup = bus.actionGroup;
        d.doCopy = bus.doCopy;
        d.doCut = bus.doCut;
        d.consumeCut = bus.consumeCut;
        d.cutFiles = bus.cutFiles;
        d.disableTimer = bus.disableTimer;
        d.refreshGeometry = bus.refreshGeometry;
        d.desktopGeometry = bus.desktopGeometry;
        d.nextBackground = bus.nextBackground;
        d.nextBackgroundConnector = bus.nextBackgroundConnector;
        d.backgroundStatus = bus.backgroundStatus;
        d.doCopyId = bus.doCopy.connect('activate', (action, parameters) => this.manageCutCopy(action, parameters));
        d.doCutId = bus.doCut.connect('activate', (action, parameters) => this.manageCutCopy(action, parameters));
        d.consumeCutId = bus.consumeCut.connect('activate', (_action, parameters) => {
            if (parameters)
                this._consumeCut(parameters.deepUnpack());
        });
        d.clipboardOwnerId = global.display.get_selection().connect('owner-changed', (_selection, type) => {
            if (type === Meta.SelectionType.SELECTION_CLIPBOARD)
                this._publishCutFiles();
        });
        // nobody watched the clipboard until now, e.g. during a lock
        this._publishCutFiles();
        d.disableTimerId = bus.disableTimer.connect('activate', () => {
            if (this.data.currentProcess && this.data.currentProcess.subprocess) {
                this.data.currentProcess.cancel_timer();
            }
        });
        d.nextBackgroundId = bus.nextBackground.connect('activate', (_action, parameters) => {
            const monitorIndex = parameters ? parameters.deepUnpack() : -1;
            this.data.backgroundController?.advance(monitorIndex);
        });
        d.nextBackgroundConnectorId = bus.nextBackgroundConnector.connect('activate', (_action, parameters) => {
            const connector = parameters ? parameters.deepUnpack() : '';
            this.data.backgroundController?.advanceConnector(connector);
        });
        this.data.backgroundController?.forcePublishStatus();
        d.refreshGeometryId = bus.refreshGeometry.connect('activate', () => {
            try {
                // Force refresh margins from usable area and update desktop geometry
                this.data.visibleArea._refreshMargins();
                this.updateDesktopGeometry(true);
                // Also trigger dash-to-panel sync if available
                const dtpModule = Main.extensionManager?.lookup?.('alienware-hsx2coder-gnome@hsx2coder.github.com')?.stateObj?._loaded?.get('alienware-dash-to-panel@hsx2coder');
                if (dtpModule?.panelManager?._setDesktopIconsMargins) {
                    dtpModule.panelManager._setDesktopIconsMargins();
                }
            } catch (e) {
                logError(e, 'DING refreshGeometry');
            }
        });
    }

    /* Returns the bus this instance owns (name, connection, actions) without
     * unexporting it, or null if there is none. A bus whose name is still
     * pending has no connection; the caller releases it. */
    _detachControlBus() {
        const d = this.data;
        if (!d.dbusConnectionId)
            return null;
        if (d.doCopyId) {
            d.doCopy.disconnect(d.doCopyId);
            d.doCopyId = 0;
        }
        if (d.doCutId) {
            d.doCut.disconnect(d.doCutId);
            d.doCutId = 0;
        }
        if (d.consumeCutId) {
            d.consumeCut.disconnect(d.consumeCutId);
            d.consumeCutId = 0;
        }
        if (d.clipboardOwnerId) {
            global.display.get_selection().disconnect(d.clipboardOwnerId);
            d.clipboardOwnerId = 0;
        }
        if (d.disableTimerId) {
            d.disableTimer.disconnect(d.disableTimerId);
            d.disableTimerId = 0;
        }
        if (d.refreshGeometryId) {
            d.refreshGeometry.disconnect(d.refreshGeometryId);
            d.refreshGeometryId = 0;
        }
        if (d.nextBackgroundId) {
            d.nextBackground.disconnect(d.nextBackgroundId);
            d.nextBackgroundId = 0;
        }
        if (d.nextBackgroundConnectorId) {
            d.nextBackgroundConnector.disconnect(d.nextBackgroundConnectorId);
            d.nextBackgroundConnectorId = 0;
        }
        const bus = {
            nameId: d.dbusConnectionId,
            connection: d.dbusConnection ?? null,
            groupId: d.dbusConnectionGroupId,
            actionGroup: d.actionGroup,
            doCopy: d.doCopy,
            doCut: d.doCut,
            consumeCut: d.consumeCut,
            cutFiles: d.cutFiles,
            disableTimer: d.disableTimer,
            refreshGeometry: d.refreshGeometry,
            desktopGeometry: d.desktopGeometry,
            nextBackground: d.nextBackground,
            nextBackgroundConnector: d.nextBackgroundConnector,
            backgroundStatus: d.backgroundStatus,
        };
        d.dbusConnectionId = 0;
        d.dbusConnection = undefined;
        d.dbusConnectionGroupId = 0;
        d.actionGroup = undefined;
        d.doCopy = undefined;
        d.doCut = undefined;
        d.consumeCut = undefined;
        d.cutFiles = undefined;
        d.disableTimer = undefined;
        d.refreshGeometry = undefined;
        d.desktopGeometry = undefined;
        d.nextBackground = undefined;
        d.nextBackgroundConnector = undefined;
        d.backgroundStatus = undefined;
        return bus;
    }

    _publishBackgroundStatus(statusJson) {
        try {
            if (this.data.actionGroup && typeof statusJson === 'string')
                this.data.actionGroup.change_action_state('backgroundStatus', new GLib.Variant('s', statusJson));
        } catch (e) {
            logError(e, 'DING backgroundStatus');
        }
    }

    /*
    * Before Gnome Shell 40, St API couldn't access binary data in the clipboard, only text data. Also, the
    * original Desktop Icons was a pure extension, so it was limited to what Clutter and St offered. That was
    * the reason why Nautilus accepted a text format for CUT and COPY operations in the form
    *
    *     x-special/nautilus-clipboard
    *     OPERATION
    *     FILE_URI
    *     [FILE_URI]
    *     [...]
    *
    * In Gnome Shell 40, St was enhanced and now it supports binary data; that's why Nautilus migrated to a
    * binary format identified by the atom 'x-special/gnome-copied-files', where the CUT or COPY operation is
    * shared.
    *
    */
    /**
     *
     * @param action
     * @param parameters
     */
    manageCutCopy(action, parameters) {
        let content = '';
        if (action.name == 'doCut') {
            content += 'cut\n';
        } else {
            content += 'copy\n';
        }

        // A D-Bus caller can activate the action without a parameter, and the
        // helper sends an empty list when nothing is selected. Neither may
        // replace what the user copied before.
        const files = parameters?.recursiveUnpack() ?? [];
        if (!files.length) {
            return;
        }
        let first = true;
        for (let file of files) {
            if (!first) {
                content += '\n';
            }
            first = false;
            content += file;
        }
        let obj = new TextEncoder();
        Clipboard.set_content(CLIPBOARD_TYPE, 'x-special/gnome-copied-files', new GLib.Bytes(obj.encode(content)));
    }

    /**
     * Empties the clipboard once the desktop helper has moved a cut, so the
     * same cut cannot be pasted twice. A move can take minutes: anything the
     * user copied meanwhile is kept. The check is here because the helper
     * cannot see the clipboard while another window has the focus.
     *
     * @param {string[]} uris the files that were moved
     * @param {string[]} mimetypes formats left to look at
     */
    _consumeCut(uris, mimetypes = CUT_MIMETYPES) {
        const [mimetype, ...rest] = mimetypes;
        if (!mimetype)
            return;
        Clipboard.get_content(CLIPBOARD_TYPE, mimetype, (_clipboard, bytes) => {
            const text = bytes?.get_size() ? new TextDecoder().decode(bytes.get_data()) : null;
            if (isSameCut(text, uris))
                Clipboard.set_text(CLIPBOARD_TYPE, '');
            else if (!text)
                this._consumeCut(uris, rest);
        });
    }

    /**
     * Tells the desktop helper which files on the desktop are cut, so that it
     * draws them that way. The clipboard decides, not the key press: a cut made
     * in a file manager counts too, and a newer copy or a finished paste ends
     * it. This runs here because the helper cannot see the clipboard while
     * another window has the focus.
     */
    _publishCutFiles() {
        // a read can be answered after a newer clipboard change, or never
        const serial = this.data.cutSerial = (this.data.cutSerial ?? 0) + 1;
        const publish = uris => this.data.cutFiles?.set_state(new GLib.Variant('as', uris));
        const mimetypes = Clipboard.get_mimetypes(CLIPBOARD_TYPE);
        // Plain text is not a file clipboard: only the file format starts a
        // read; the legacy text format is consulted when that read is empty.
        if (!mimetypes.includes(CUT_MIMETYPES[0])) {
            publish([]);
            return;
        }
        const read = index => {
            if (serial !== this.data.cutSerial)
                return;
            const mimetype = CUT_MIMETYPES[index];
            if (!mimetype) {
                publish([]);
                return;
            }
            if (!mimetypes.includes(mimetype)) {
                if (index + 1 < CUT_MIMETYPES.length)
                    read(index + 1);
                else
                    publish([]);
                return;
            }
            Clipboard.get_content(CLIPBOARD_TYPE, mimetype, (_clipboard, bytes) => {
                if (serial !== this.data.cutSerial)
                    return;
                const text = bytes?.get_size() ? new TextDecoder().decode(bytes.get_data()) : null;
                if (!text) {
                    if (index + 1 < CUT_MIMETYPES.length) {
                        read(index + 1);
                        return;
                    }
                    publish([]);
                    return;
                }
                const desktopPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
                if (!desktopPath) {
                    publish([]);
                    return;
                }
                const desktop = Gio.File.new_for_path(desktopPath);
                publish(cutUris(text)
                    .map(uri => Gio.File.new_for_uri(uri))
                    .filter(file => file.has_parent(desktop))
                    .map(file => file.get_uri()));
            });
        };
        read(0);
    }

    /**
     * Stops this instance's respawn timer and exit watcher and detaches the
     * helper from it. Returns the helper so the caller can terminate it or park
     * it for a lock. The exit watcher checks the detach, so it never respawns a
     * helper that now belongs to someone else.
     */
    _detachDesktopProcess() {
        if (this.data.launchDesktopId) {
            GLib.source_remove(this.data.launchDesktopId);
            this.data.launchDesktopId = 0;
        }
        // Retires this instance's exit watcher. Without this every lock adds one
        // more closure on the same long-lived subprocess, each holding an old instance.
        this.data.watchCancellable?.cancel();
        this.data.watchCancellable = null;
        const proc = this.data.currentProcess;
        this.data.currentProcess = null;
        this.data.x11Manager.setWaylandClient(null);
        return proc;
    }

    /**
     * Takes over a helper that survived a lock. disable() dropped every window
     * hook, and the helper's windows are already mapped, so no 'map' will fire
     * for them: adoptDesktopWindows() re-hooks them.
     */
    _adoptDesktopProcess(proc) {
        this.data.currentProcess = proc;
        this.data.x11Manager.setWaylandClient(proc);
        this.data.x11Manager.adoptDesktopWindows();
        this._watchDesktopProcess(proc);
    }

    /**
     *
     */
    updateDesktopGeometry(force = false) {
        // the shell emits monitors/workareas-changed while tearing down,
        // after panelBox is disposed and without calling disable()
        if (isShellClosing())
            return;
        try {
        if (this._geomIdleId) {
            GLib.source_remove(this._geomIdleId);
        }
        if (force)
            this._lastGeometrySig = null;
        this._geomIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._geomIdleId = 0;
            if (isShellClosing())
                return GLib.SOURCE_REMOVE;
            if (this.data.actionGroup && (Main.layoutManager.monitors.length != 0)) {
                const {variant, sig} = this._buildDesktopGeometry();
                if (sig !== this._lastGeometrySig) {
                    this._lastGeometrySig = sig;
                    this.data.actionGroup.change_action_state('desktopGeometry', variant);
                    this.data.x11Manager.refreshWindowsPosition();
                }
            }
            return GLib.SOURCE_REMOVE;
        });
            } catch (e) {
            logError(e, 'DING');
        }
    }

    _buildDesktopGeometry() {
        let desktopVariantList = [];
        let desktopList = [];
        const ws = global.workspace_manager.get_active_workspace();
        const { scaleFactor } = St.ThemeContext.get_for_stage(global.stage);
        for (let monitorIndex = 0; monitorIndex < Main.layoutManager.monitors.length; monitorIndex++) {
            let area = this.data.visibleArea.getMonitorGeometry(ws, monitorIndex);
            let monitorData = {
                'x': area.x,
                'y': area.y,
                'width': area.width,
                'height': area.height,
                'scaleFactor': scaleFactor,
                'marginTop': area.marginTop,
                'marginBottom': area.marginBottom,
                'marginLeft': area.marginLeft,
                'marginRight': area.marginRight,
                monitorIndex,
                'primaryMonitor': Main.layoutManager.primaryIndex,
            };
            let desktopListElement = new GLib.Variant('a{sd}', monitorData);
            desktopVariantList.push(desktopListElement);
            desktopList.push(monitorData);
        }
        this.data.x11Manager.setMonitorData(desktopList);
        return {
            variant: new GLib.Variant('av', desktopVariantList),
            sig: JSON.stringify(desktopList),
            list: desktopList,
        };
    }

    /**
     *
     */
    getDesktopGeometry() {
        try {
            return this._buildDesktopGeometry().variant;
        } catch (e) {
            logError(e, 'DING');
        }
    }

    /**
     * This function checks all the processes in the system and kills those
     * that are a desktop manager from the current user (but not others).
     * This allows to avoid having several ones in case gnome shell resets,
     * or other odd cases. It requires the /proc virtual filesystem, but
     * doesn't fail if it doesn't exist.
     */

    /**
     *
     */
    doKillAllOldDesktopProcesses() {
        const procFolder = Gio.File.new_for_path('/proc');
        const entries = [];
        procFolder.enumerate_children_async(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW,
            null,
            (_f, res) => {
                let fileEnum = null;
                try {
                    fileEnum = procFolder.enumerate_children_finish(res);
                } catch {
                    return;
                }
                const readBatch = () => {
                    fileEnum.next_files_async(64, GLib.PRIORITY_LOW, null, (_e, batchRes) => {
                        try {
                            const files = fileEnum.next_files_finish(batchRes);
                            if (!files || files.length === 0) {
                                try { fileEnum.close(null); } catch (_) {}
                                this._killOldDesktopProcesses(entries);
                                return;
                            }
                            for (const info of files) {
                                const filename = info.get_name();
                                if (filename && /^[0-9]+$/.test(filename))
                                    entries.push(filename);
                            }
                            readBatch();
                        } catch (e) {
                            try { fileEnum.close(null); } catch (_) {}
                            logError(e, 'DING /proc scan');
                            this._killOldDesktopProcesses(entries);
                        }
                    });
                };
                readBatch();
            },
        );
    }

    /**
     * Same dangling-process cleanup as before, but each /proc/<pid>/cmdline is
     * read asynchronously in bounded batches and /bin/kill is waited on
     * asynchronously, so a scan over every running process never blocks the
     * shell's main loop and finishes quickly instead of 700+ serial turns.
     * @param {string[]} entries - /proc entries left to inspect
     */
    _killOldDesktopProcesses(entries) {
        const CONCURRENCY = 16;
        const targetPrefix = `gjs ${GLib.build_filenamev([this.path, 'app', 'ding.js'])}`;
        let cursor = 0;

        const next = () => {
            if (cursor >= entries.length)
                return;
            const entry = entries[cursor++];
            const processUser = Gio.File.new_for_path(GLib.build_filenamev(['/proc', entry, 'cmdline']));
            processUser.load_bytes_async(null, (file, res) => {
                let binaryData = null;
                try {
                    binaryData = file.load_bytes_finish(res);
                } catch (e) {
                    // process vanished between the scan and the read: nothing to kill
                    binaryData = null;
                }
                if (Array.isArray(binaryData)) {
                    binaryData = binaryData[0];
                }

                let contents = '';
                if (binaryData) {
                    const readData = binaryData.get_data();
                    for (let i = 0; i < readData.length; i++) {
                        contents += readData[i] < 32 ? ' ' : String.fromCharCode(readData[i]);
                    }
                }

                // The scan is async and can still be running when enable()
                // launches the new helper: never kill our own process.
                const ownPid = this.data.currentProcess?.subprocess?.get_identifier?.();
                if (contents.startsWith(targetPrefix) && entry !== ownPid) {
                    try {
                        const proc = new Gio.Subprocess({argv: ['/bin/kill', entry]});
                        proc.init(null);
                        proc.wait_async(null, () => next());
                        return;
                    } catch {}
                }
                next();
            });
        };

        const workers = Math.min(CONCURRENCY, entries.length);
        for (let i = 0; i < workers; i++)
            next();
    }

    /**
     *
     * @param reloadTime
     */
    /**
     * Delay before the next respawn. A helper that ran for a while and then
     * died comes back at once; one that keeps dying young (no display for
     * Gtk, RDP session without a client, the 3 s window-detection kill) backs
     * off 1, 2, 4 ... 60 s instead of spawning a gjs+Gtk process every
     * second forever.
     *
     * @param {boolean} healthy whether the last process stayed up long enough
     * @returns {number} milliseconds
     */
    _nextRespawnDelay(healthy) {
        if (healthy) {
            this.data.fastFailures = 0;
            return 1;
        }
        this.data.fastFailures = (this.data.fastFailures ?? 0) + 1;
        const delay = Math.min(1000 * 2 ** (this.data.fastFailures - 1), RESPAWN_MAX_DELAY_MS);
        if (this.data.fastFailures === 6)
            console.warn(`DING: desktop process keeps exiting, retrying every ${RESPAWN_MAX_DELAY_MS / 1000}s at most`);
        return delay;
    }

    doRelaunch(reloadTime) {
        this.data.currentProcess = null;
        this.data.x11Manager.setWaylandClient(null);
        // The helper exits first when the shell shuts down; respawning there
        // reads already-disposed panel actors because disable() never runs.
        if (this.data.isEnabled && !isShellClosing()) {
            if (this.data.launchDesktopId) {
                GLib.source_remove(this.data.launchDesktopId);
            }
            this.data.launchDesktopId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, reloadTime, () => {
                this.data.launchDesktopId = 0;
                if (!this.data.isEnabled || isShellClosing())
                    return false;
                this.launchDesktop();
                return false;
            });
        }
    }

    /**
     * Launches the desktop program, passing to it the current desktop geometry for each monitor
     * and the path where it is stored. It also monitors it, to relaunch it in case it dies or is
     * killed. Finally, it reads STDOUT and STDERR and redirects them to the journal, to help to
     * debug it.
     */
    launchDesktop() {
        if (isShellClosing())
            return;

        try {
        console.log('Launching DING process');
        let argv = [];
        argv.push(GLib.build_filenamev([this.path, 'app', 'ding.js']));
        // Specify that it must work as true desktop
        argv.push('-E');
        // The path. Allows the program to find translations, settings and modules.
        argv.push('-P');
        argv.push(GLib.build_filenamev([this.path, 'app']));
        if (Main.layoutManager.monitors.length > 0) {
            const {variant, sig, list} = this._buildDesktopGeometry();
            this._lastGeometrySig = sig;
            this.data.actionGroup?.change_action_state('desktopGeometry', variant);
            argv.push('-M', `${Main.layoutManager.primaryIndex}`);
            for (const d of list) {
                argv.push(
                    '-D',
                    `${d.x}:${d.y}:${d.width}:${d.height}:${d.scaleFactor}:` +
                    `${d.marginTop}:${d.marginBottom}:${d.marginLeft}:${d.marginRight}:${d.monitorIndex}`
                );
            }
        }

        this.data.launchAttempts = (this.data.launchAttempts ?? 0) + 1;
        this.data.currentProcess = new LaunchSubprocess(0, 'DING', this.data.launchAttempts);
        this.data.currentProcess.set_cwd(GLib.get_home_dir());
        if (this.data.currentProcess.spawnv(argv) === null) {
            this.doRelaunch(this._nextRespawnDelay(false));
            return;
        }
        this.data.x11Manager.setWaylandClient(this.data.currentProcess);
        // Kept on the helper, not the instance: an adopted helper keeps its
        // original start time, so its health is judged from its real start.
        this.data.currentProcess.launchTime = GLib.get_monotonic_time();
        this._watchDesktopProcess(this.data.currentProcess);

        } catch (e) {
            logError(e, 'DING');
        }
    }

    /*
    * If the desktop process dies, wait 100ms and relaunch it, unless the exit status is different than
    * zero, in which case it will wait one second. This is done this way to avoid relaunching the desktop
    * too fast if it has a bug that makes it fail continuously, avoiding filling the journal too fast.
    *
    * Each watch has its own cancellable, retired by _detachDesktopProcess(), so a
    * helper that is handed over does not keep the old instance alive.
    */
    _watchDesktopProcess(proc) {
        const cancellable = new Gio.Cancellable();
        this.data.watchCancellable = cancellable;
        proc.subprocess.wait_async(cancellable, (obj, res) => {
            const delta = GLib.get_monotonic_time() - proc.launchTime;
            try {
                obj.wait_finish(res);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    logError(e, 'DING wait');
            }
            if (this.data.currentProcess !== proc || isShellClosing()) {
                return;
            }
            // A clean exit after the first second is an orderly shutdown of
            // the helper, not a crash loop: respawn at once as before.
            const cleanExit = obj.get_if_exited() && obj.get_exit_status() === 0;
            const healthy = delta >= RESPAWN_HEALTHY_US || (cleanExit && delta >= 1000000);
            this.doRelaunch(this._nextRespawnDelay(healthy));
        });
    }
}
/**
 * This class encapsulates the code to launch a subprocess that can detect whether a window belongs to it
 * It only accepts to do it under Wayland, because under X11 there is no need to do these tricks
 *
 * It is compatible with https://gitlab.gnome.org/GNOME/mutter/merge_requests/754 to simplify the code
 *
 * @param {int} flags Flags for the SubprocessLauncher class
 * @param {string} process_id An string id for the debug output
 */
class LaunchSubprocess {
    constructor(flags, process_id, attempt = 1) {
        this._process_id = process_id;
        this._attempt = attempt;
        this._spawnUs = 0;
        this._expectedMonitors = 0;
        this.cancellable = new Gio.Cancellable();
        this._launcher = new Gio.SubprocessLauncher({flags: flags | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE});
        // DING is a desktop-layer helper with a 3s startup watchdog: forcing it
        // through xdg-desktop-portal stalls Gtk.init() whenever the portal is
        // still starting at login, triggering kill/backoff loops that delay
        // desktop icons by 20+ seconds.
        this._launcher.setenv('GTK_USE_PORTAL', '0', true);
        this._launcher.setenv('GDK_DEBUG', 'no-portals', true);
        this.subprocess = null;
        this.process_running = false;
        this._launch_timer = 0;
        this._waiting_for_windows = 0;
    }

    spawnv(argv) {
        try {
            if (is_wayland_compositor()) {
                if (Meta.WaylandClient.new_subprocess) {
                    // New API introduced in https://gitlab.gnome.org/GNOME/mutter/-/merge_requests/4491
                    this._waylandClient = Meta.WaylandClient.new_subprocess (global.context, this._launcher, argv);
                    this.subprocess = this._waylandClient.get_subprocess();
                } else {
                    // Old APIs
                    try {
                        // Oldest API
                        this._waylandClient = Meta.WaylandClient.new(this._launcher);
                    } catch (e) {
                        // Not-so-old API
                        this._waylandClient = Meta.WaylandClient.new(global.context,
                                                                    this._launcher);
                    }
                    this.subprocess = this._waylandClient.spawnv(global.display, argv);
                }
            } else {
                this.subprocess = this._launcher.spawnv(argv);
            }
        } catch (e) {
            this.subprocess = null;
            console.log(`Error while trying to launch DING process: ${e.message}\n${e.stack}`);
        }
        // This is for GLib 2.68 or greater
        if (this._launcher.close) {
            this._launcher.close();
        }
        this._launcher = null;
        if (this.subprocess) {
            /*
                 * It reads STDOUT and STDERR and sends it to the journal using console.log(). This allows to
                 * have any error from the desktop app in the same journal than other extensions. Every line from
                 * the desktop program is prepended with the "process_id" parameter sent in the constructor.
                 */
            this._dataInputStream = Gio.DataInputStream.new(this.subprocess.get_stdout_pipe());
            this.read_output();
            this.subprocess.wait_async(this.cancellable, () => {
                this.process_running = false;
                const stream = this._dataInputStream;
                this._dataInputStream = null;
                try { this.cancellable?.cancel(); } catch {}
                this.cancellable = null;
                if (stream) {
                    try { stream.close_async(GLib.PRIORITY_LOW, null, null); } catch {}
                }
                if (this._launch_timer != 0) {
                    GLib.source_remove(this._launch_timer);
                    this._launch_timer = 0;
                    this._waiting_for_windows = 0;
                }
            });
            this.process_running = true;
            this._spawnUs = GLib.get_monotonic_time();
            if (is_wayland_compositor() && (Main.layoutManager.monitors.length != 0)) {
                // This ensures that, if the DING window isn't detected in three seconds
                // after launch, the desktop will be killed and, thus, relaunched again.
                this._expectedMonitors = Main.layoutManager.monitors.length;
                this._waiting_for_windows = this._expectedMonitors;
                this._launch_timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                    this._launch_timer = 0;
                    console.warn(`[DING][perf] watchdog-kill after=3000ms attempt=${this._attempt} remaining=${this._waiting_for_windows}`);
                    this.subprocess.force_exit();
                    return false;
                });
            }
        }
        return this.subprocess;
    }

    cancel_timer() {
        if (this._launch_timer != 0) {
            GLib.source_remove(this._launch_timer);
            this._launch_timer = 0;
            this._waiting_for_windows = 0;
        }
    }

    set_cwd(cwd) {
        this._launcher.set_cwd(cwd);
    }

    read_output() {
        const stream = this._dataInputStream;
        const cancellable = this.cancellable;
        if (!stream) {
            return;
        }
        stream.read_line_async(GLib.PRIORITY_LOW, cancellable, (object, res) => {
            try {
                const [output, length] = object.read_line_finish_utf8(res);
                if (output === null) {
                    if (this._dataInputStream === object)
                        this._dataInputStream = null;
                    try { object.close_async(GLib.PRIORITY_LOW, null, null); } catch {}
                    return;
                }
                if (length) {
                    print(`${this._process_id}: ${output}`);
                }
            } catch (e) {
                if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    return;
                }
                console.error(e, `${this._process_id}_Error`);
                if (this._dataInputStream === object)
                    this._dataInputStream = null;
                try { object.close_async(GLib.PRIORITY_LOW, null, null); } catch {}
                return;
            }

            if (!cancellable?.is_cancelled() && this._dataInputStream === object)
                this.read_output();
        });
    }

    /**
     * Queries whether the passed window belongs to the launched subprocess or not.
     *
     * @param {MetaWindow} window The window to check.
     */
    query_window_belongs_to(window) {
        if (!is_wayland_compositor()) {
            return false;
        }
        if (!this.process_running) {
            return false;
        }
        try {
            let ownsWindow = this._waylandClient.owns_window(window);
            if (ownsWindow && (this._launch_timer != 0) && (this._waiting_for_windows != 0)) {
                console.log(`Received notification for window. ${this._waiting_for_windows - 1} notifications remaining.`);
                this._waiting_for_windows--;
                if (this._waiting_for_windows == 0) {
                    GLib.source_remove(this._launch_timer);
                    this._launch_timer = 0;
                    const readyMs = Math.round((GLib.get_monotonic_time() - this._spawnUs) / 1000);
                    console.log(`[DING][perf] ready=${readyMs}ms attempts=${this._attempt} monitors=${this._expectedMonitors}`);
                }
            }
            return ownsWindow;
        } catch (error) {
            console.log(`Exception error: ${error.message}\n${error.stack}`);
            return false;
        }
    }

    show_in_window_list(window) {
        if (is_wayland_compositor() && this.process_running) {
            if (window.show_in_window_list) {
                window.show_in_window_list();
            } else {
                this._waylandClient.show_in_window_list(window);
            }
        }
    }

    hide_from_window_list(window) {
        if (is_wayland_compositor() && this.process_running) {
            if (window.hide_from_window_list) {
                window.hide_from_window_list();
            } else {
                this._waylandClient.hide_from_window_list(window);
            }
        }
    }
};
