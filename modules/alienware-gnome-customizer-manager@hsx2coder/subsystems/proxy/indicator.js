/**
 * Quick Settings toggle for the system proxy (sing-box in TUN mode).
 *
 * The shell never runs sing-box itself. alienware-proxy.service does, as the
 * sing-box user, with a configuration only the root helper writes. This side:
 *   * shows the service state, read from systemd over D-Bus (no polling)
 *   * starts / stops it, and re-applies a running proxy when its settings
 *     change, by running the helper through pkexec
 *   * picks the active server from the toggle's menu
 *   * checks the server before turning the proxy on, so a dead server or a
 *     wrong password does not cut the network
 *   * re-applies quietly when the network changes (the helper restarts the
 *     service only if the network's DNS servers or the proxy's address moved)
 *
 * disable() (every screen lock) leaves the service alone: the proxy keeps
 * running while locked and after the shell restarts, like a VPN does.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {SUITE_SCHEMA} from '../../../../modules.js';
import {
    CONFIG_KEYS, UNIT_OBJECT_PATH, activeProfile, buildPayload, describeProfile,
    installState, isUsable, profileLabel, proxyIcon,
} from './common.js';
import {lookupPassword} from './secrets.js';
import {canRunWithoutPrompt, checkServer, runHelper} from './helperClient.js';

const MODULE_UUID = 'alienware-gnome-customizer-manager@hsx2coder';
const APPLY_DELAY_MS = 800;
// networks flap while connecting (Wi-Fi roaming, VPNs coming up): wait for
// them to settle before asking the helper to look again
const NETWORK_DELAY_S = 5;
const RUNNING = new Set(['active', 'activating', 'reloading']);

// What a controller stopped by the screen lock hands to the one start()ed
// after unlock. Only filled while locked; any other stop() clears it.
const lockCarry = {lastApplied: null, networkChanged: false, monitor: null, monitorId: 0};

function dropLockCarry() {
    if (lockCarry.monitorId)
        lockCarry.monitor?.disconnect(lockCarry.monitorId);
    lockCarry.monitor = null;
    lockCarry.monitorId = 0;
    lockCarry.lastApplied = null;
    lockCarry.networkChanged = false;
}

const ProxyIndicator = GObject.registerClass(
class AlienwareProxyIndicator extends SystemIndicator {
    constructor() {
        super();
        this._icon = this._addIndicator();
        this._icon.gicon = proxyIcon();
        this._icon.visible = false;
    }

    setShown(shown) {
        this._icon.visible = shown;
    }
});

const ProxyToggle = GObject.registerClass(
class AlienwareProxyToggle extends QuickMenuToggle {
    constructor(controller) {
        super({title: 'Proxy', gicon: proxyIcon(), toggleMode: false});
        this._controller = controller;
        this.connect('clicked', () => controller.toggle());

        this.menu.setHeader(this.gicon, 'System Proxy');
        this._profiles = new PopupMenu.PopupMenuSection();
        this._profileItems = new Map();
        this._profileOrder = [];
        this.menu.addMenuItem(this._profiles);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Proxy Settings', () => controller.openPrefs('proxy'));

        // QuickSettingsMenu parents item.menu.actor into its overlay and never
        // removes it; destroying the toggle alone would leak the menu per lock
        this.connect('destroy', () => {
            this._profileItems.clear();
            this._profileOrder = [];
            this._profiles = null;
            this.menu?.destroy();
            this.menu = null;
            this._controller = null;
        });
    }

    /** @param {{profiles: object[], active: object|null}} list */
    setProfiles({profiles, active}) {
        if (!this._profiles)
            return;
        if (profiles.length === 0) {
            this._profileItems.clear();
            this._profileOrder = [];
            this._profiles.removeAll();
            const item = new PopupMenu.PopupMenuItem('No proxy server yet');
            item.sensitive = false;
            this._profiles.addMenuItem(item);
            return;
        }
        const sameOrder = profiles.length === this._profileOrder.length &&
            profiles.every((p, i) => p.id === this._profileOrder[i] && this._profileItems.has(p.id));
        if (sameOrder) {
            // Update in-place so clicking a profile inside its own 'activate'
            // handler does not destroy the emitting PopupMenuItem mid-callback.
            for (const p of profiles) {
                const item = this._profileItems.get(p.id);
                item.label.text = p.name ? `${p.name}  ·  ${describeProfile(p)}` : describeProfile(p);
                item.setOrnament(p.id === active?.id ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            }
            return;
        }
        this._profileItems.clear();
        this._profileOrder = [];
        this._profiles.removeAll();
        for (const p of profiles) {
            const item = new PopupMenu.PopupMenuItem(
                p.name ? `${p.name}  ·  ${describeProfile(p)}` : describeProfile(p));
            item.setOrnament(p.id === active?.id ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => this._controller?.selectProfile(p.id));
            this._profiles.addMenuItem(item);
            this._profileItems.set(p.id, item);
            this._profileOrder.push(p.id);
        }
    }

    setStatus(checked, subtitle, headerSubtitle) {
        this.checked = checked;
        this.subtitle = subtitle;
        this.menu.setHeader(this.gicon, 'System Proxy', headerSubtitle);
    }
});

export class ProxyController {
    #settings;
    #toggle = null;
    #indicator = null;
    #unit = null;
    #unitCancel = null;
    #runCancel = null;
    #state = 'inactive';
    #busy = null;           // 'check' | 'start' | 'stop' | 'apply' | 'refresh'
    #applyPending = false;
    #applyId = 0;
    #networkId = 0;
    #monitor = null;
    #lastApplied = null;    // JSON of the payload the running service got from us
    #alive = false;
    #restarting = false;    // systemd is restarting a crashed sing-box
    #restartNotified = false;
    #resumeUnchanged = false;

    /** @param {Gio.Settings} settings gnome-customizer-manager settings */
    constructor(settings) {
        this.#settings = settings;
    }

    start() {
        this.#alive = true;
        // Coming back from a screen lock: the controller is rebuilt, but if
        // the network did not change while locked the service already runs
        // what we last applied, and the re-apply (pkcheck + pkexec + helper
        // after 5 s) on every unlock is wasted.
        this.#lastApplied = lockCarry.lastApplied;
        this.#resumeUnchanged = lockCarry.lastApplied !== null && !lockCarry.networkChanged;
        dropLockCarry();
        this.#settings.connectObject(
            'changed::quick-settings-proxy', () => this.#onFeatureChanged(),
            'changed::proxy-show-indicator', () => this.#updateUi(),
            this);
        for (const key of CONFIG_KEYS)
            this.#settings.connectObject(`changed::${key}`, () => this.#onConfigChanged(), this);
        this.#monitor = Gio.NetworkMonitor.get_default();
        this.#monitor.connectObject('network-changed', () => this.#scheduleRefresh(), this);
        this.#sync();
    }

    stop() {
        this.#alive = false;
        this.#runCancel?.cancel();
        this.#runCancel = null;
        dropLockCarry();
        if (Main.sessionMode.isLocked && RUNNING.has(this.#state) && this.#lastApplied &&
            !this.#restarting) {
            // one cheap signal while locked, so start() knows whether the
            // network moved and a re-apply is really needed
            lockCarry.lastApplied = this.#lastApplied;
            lockCarry.monitor = Gio.NetworkMonitor.get_default();
            lockCarry.monitorId = lockCarry.monitor.connect('network-changed', () => {
                lockCarry.networkChanged = true;
            });
        }
        this.#settings.disconnectObject(this);
        this.#monitor?.disconnectObject(this);
        this.#monitor = null;
        if (this.#applyId) {
            GLib.source_remove(this.#applyId);
            this.#applyId = 0;
        }
        if (this.#networkId) {
            GLib.source_remove(this.#networkId);
            this.#networkId = 0;
        }
        this.#destroyUi();
    }

    // ── state ────────────────────────────────────────────────────────────

    #wanted() {
        return this.#settings.get_boolean('quick-settings-proxy') && isUsable(installState());
    }

    #sync() {
        if (this.#wanted())
            this.#buildUi();
        else
            this.#destroyUi();
    }

    #onFeatureChanged() {
        // turning the feature off in preferences also turns the proxy off,
        // otherwise it would keep running with no switch left to stop it
        if (!this.#settings.get_boolean('quick-settings-proxy') && RUNNING.has(this.#state) &&
            isUsable(installState()))
            this.#run('stop').catch(() => {});
        this.#sync();
    }

    #buildUi() {
        if (this.#toggle)
            return;
        this.#indicator = new ProxyIndicator();
        this.#toggle = new ProxyToggle(this);
        this.#indicator.quickSettingsItems.push(this.#toggle);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this.#indicator);
        this.#watchUnit();
        this.#updateProfiles();
        this.#updateUi();
    }

    #destroyUi() {
        this.#unitCancel?.cancel();
        this.#unitCancel = null;
        if (this.#unit) {
            this.#unit.disconnectObject(this);
            this.#unit = null;
        }
        if (this.#indicator) {
            this.#indicator.quickSettingsItems.forEach(i => i.destroy());
            this.#indicator.destroy();
        }
        this.#indicator = null;
        this.#toggle = null;
    }

    /** ActiveState of alienware-proxy.service, pushed by systemd. */
    #watchUnit() {
        this.#unitCancel = new Gio.Cancellable();
        const cancellable = this.#unitCancel;
        // systemd only emits unit PropertiesChanged while someone subscribed;
        // the subscription belongs to the shell's bus connection and is
        // refcounted by systemd, so it is never undone here
        Gio.DBus.system.call('org.freedesktop.systemd1', '/org/freedesktop/systemd1',
            'org.freedesktop.systemd1.Manager', 'Subscribe', null, null,
            Gio.DBusCallFlags.NONE, -1, cancellable, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (_) {}  // already subscribed / cancelled
            });
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, 'org.freedesktop.systemd1', UNIT_OBJECT_PATH,
            'org.freedesktop.systemd1.Unit', cancellable, (_src, res) => {
                let unit;
                try {
                    unit = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError(e, '[proxy] cannot watch alienware-proxy.service');
                    return;
                }
                if (cancellable.is_cancelled())
                    return;
                this.#unit = unit;
                unit.connectObject('g-properties-changed', () => this.#readUnit(), this);
                this.#readUnit(true);
            });
    }

    #readUnit(initial = false) {
        const state = this.#unit?.get_cached_property('ActiveState')?.unpack() ?? 'inactive';
        // 'activating' covers both a first start and systemd waiting to
        // restart a sing-box that crashed (SubState auto-restart)
        const sub = this.#unit?.get_cached_property('SubState')?.unpack() ?? '';
        const restarting = state === 'activating' && sub === 'auto-restart';
        if (state === this.#state && restarting === this.#restarting && !initial)
            return;
        const was = this.#state;
        const wasRestarting = this.#restarting;
        this.#state = state;
        this.#restarting = restarting;
        if (!RUNNING.has(state))
            this.#lastApplied = null;
        // already running when the shell starts (boot, login, unlock): the
        // config may have been written on another network. Skipped after an
        // unlock when nothing changed while the screen was locked.
        if (initial && RUNNING.has(state) && !this.#resumeUnchanged)
            this.#scheduleRefresh();
        if (state === 'failed' && was !== 'failed' && !initial && this.#busy !== 'stop') {
            Main.notifyError('Proxy stopped',
                'sing-box exited with an error. Details: journalctl -u alienware-proxy');
        } else if (restarting && !wasRestarting && !initial && !this.#restartNotified) {
            // once per crash loop: each retry flips SubState back and forth
            this.#restartNotified = true;
            Main.notifyError('Proxy reconnecting',
                'sing-box exited with an error and is being restarted. Details: journalctl -u alienware-proxy');
        }
        if (state === 'active' || !RUNNING.has(state))
            this.#restartNotified = false;
        this.#updateUi();
    }

    #updateProfiles() {
        this.#toggle?.setProfiles(activeProfile(this.#settings));
    }

    #updateUi() {
        if (!this.#toggle)
            return;
        const {active} = activeProfile(this.#settings);
        const running = RUNNING.has(this.#state);
        const name = active ? profileLabel(active) : 'No server';
        let subtitle;
        if (this.#busy === 'check')
            subtitle = 'Checking server…';
        else if (this.#busy === 'start')
            subtitle = 'Connecting…';
        else if (this.#busy === 'stop')
            subtitle = 'Turning off…';
        else if (this.#busy === 'apply')
            subtitle = 'Applying…';
        else if (this.#restarting)
            subtitle = 'Error · retrying…';
        else if (this.#state === 'activating')
            subtitle = 'Connecting…';
        else if (this.#state === 'failed')
            subtitle = 'Failed';
        else
            subtitle = name;

        const header = running ? `On · ${active ? describeProfile(active) : ''}` : 'Off';
        this.#toggle.setStatus(running && this.#busy !== 'stop', subtitle, header);
        this.#indicator.setShown(running && this.#settings.get_boolean('proxy-show-indicator'));
    }

    // ── actions ──────────────────────────────────────────────────────────

    toggle() {
        if (this.#busy)
            return;
        this.#run(RUNNING.has(this.#state) ? 'stop' : 'start').catch(() => {});
    }

    selectProfile(id) {
        // a running proxy follows through #onConfigChanged
        this.#settings.set_string('proxy-active-profile', id);
    }

    openPrefs(action) {
        Main.panel.closeQuickSettings?.();
        try {
            const suite = Extension.lookupByURL(import.meta.url);
            suite.getSettings(SUITE_SCHEMA).set_string('prefs-target',
                `${MODULE_UUID}/quick-settings${action ? `/${action}` : ''}`);
            suite.openPreferences();
        } catch (e) {
            logError(e, '[proxy] cannot open preferences');
        }
    }

    #onConfigChanged() {
        this.#updateProfiles();
        this.#updateUi();
        if (!RUNNING.has(this.#state))
            return;
        if (this.#applyId)
            GLib.source_remove(this.#applyId);
        // the preferences write a key per keystroke or toggle; one restart
        // of the service after the user stops typing is enough
        this.#applyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, APPLY_DELAY_MS, () => {
            this.#applyId = 0;
            if (this.#busy)
                this.#applyPending = true;
            else if (RUNNING.has(this.#state))
                this.#run('apply').catch(() => {});
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Re-apply once the network has settled, only while the proxy runs. */
    #scheduleRefresh() {
        if (!this.#toggle || !RUNNING.has(this.#state))
            return;
        if (this.#networkId)
            GLib.source_remove(this.#networkId);
        this.#networkId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, NETWORK_DELAY_S, () => {
            this.#networkId = 0;
            this.#refresh().catch(e => logError(e, '[proxy] refresh'));
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * The helper re-reads the network's DNS servers and re-resolves the proxy
     * host, and restarts the service only if that changed the config. Never
     * asks for a password: skipped when polkit would prompt.
     */
    async #refresh() {
        if (this.#busy || !RUNNING.has(this.#state) || !this.#monitor?.network_available)
            return;
        if (!await canRunWithoutPrompt() || !this.#alive || this.#busy)
            return;
        await this.#run('apply', {quiet: true});
    }

    async #payload() {
        const {active} = activeProfile(this.#settings);
        if (!active)
            return null;
        const password = active.username ? await lookupPassword(active.id) : '';
        // an unreadable keyring is not "no password": sending '' would log
        // the running proxy out and cut the network
        if (password === null)
            throw new Error('Cannot read the proxy password from the keyring');
        return buildPayload(this.#settings, active, password);
    }

    /**
     * @param {'start'|'stop'|'apply'} command
     * @param {{quiet?: boolean}} [opts] quiet: a background re-apply (network
     *   change): always sent, no "Applying…", errors only logged
     */
    async #run(command, {quiet = false} = {}) {
        if (command !== 'stop' && !isUsable(installState())) {
            Main.notifyError('Proxy', 'The proxy service is not installed or out of date. Open Proxy Settings to set it up.');
            this.#sync();
            return;
        }

        // Claimed before the first await: the keyring lookup below yields to
        // the main loop, and a second click or a settings change arriving
        // then saw #busy unset and started a second helper run.
        this.#busy = quiet ? 'refresh' : command;
        let payload = null;
        try {
            if (command !== 'stop') {
                try {
                    payload = await this.#payload();
                } catch (e) {
                    if (this.#alive && !quiet)
                        Main.notifyError('Proxy', e.message);
                    logError(e, `[proxy] ${command}`);
                    return;
                }
                if (!payload && quiet)
                    return;
                if (!payload) {
                    Main.notify('Proxy', 'Add a proxy server first.');
                    this.openPrefs('proxy');
                    return;
                }
                if (command === 'apply' && !quiet && JSON.stringify(payload) === this.#lastApplied)
                    return;
            }
            if (!this.#alive)
                return;
            this.#updateUi();
            await this.#runHelper(command, payload);
        } finally {
            this.#busy = null;
            if (this.#alive) {
                this.#updateUi();
                if (this.#applyPending) {
                    this.#applyPending = false;
                    if (RUNNING.has(this.#state))
                        this.#run('apply').catch(() => {});
                }
            }
        }
    }

    async #runHelper(command, payload) {
        this.#runCancel?.cancel();
        const cancellable = new Gio.Cancellable();
        this.#runCancel = cancellable;
        try {
            if (command === 'start') {
                this.#busy = 'check';
                this.#updateUi();
                const {active} = activeProfile(this.#settings);
                const problem = await checkServer(active, payload.server.password, cancellable);
                // Lock/disable may retire this controller while the server
                // check is pending. Never start a new privileged operation then.
                if (!this.#alive || cancellable.is_cancelled())
                    return;
                if (problem) {
                    if (this.#alive) {
                        Main.notifyError('Proxy not turned on',
                            `${profileLabel(active)} does not answer: ${problem}`);
                    }
                    return;
                }
                this.#busy = command;
                this.#updateUi();
            }
            await runHelper(command, payload, cancellable);
            if (!this.#alive || cancellable.is_cancelled())
                return;
            this.#lastApplied = payload ? JSON.stringify(payload) : null;
        } catch (e) {
            const cancelled = e?.cancelled ||
                e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
                cancellable.is_cancelled();
            const quiet = this.#busy === 'refresh';
            if (!cancelled && this.#alive && !quiet) {
                const what = {start: 'Cannot turn the proxy on', stop: 'Cannot turn the proxy off',
                    apply: 'Cannot apply proxy settings'}[command];
                Main.notifyError(what, e.detail ? `${e.message}: ${e.detail}` : e.message);
            }
            if (!cancelled)
                logError(e, `[proxy] helper ${command}`);
        } finally {
            if (this.#runCancel === cancellable)
                this.#runCancel = null;
        }
    }
}
