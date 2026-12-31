// Unit tests only: DisplayConfig, settings, panel UI and timers are pure fakes.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function read(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}
const ROOT = 'modules/alienware-dash-to-panel@hsx2coder/';

function monitorHarness() {
    const source = read(`${ROOT}panelSettings.js`);
    const start = source.indexOf('let prefsOpenedId');
    const end = source.indexOf('const PANEL_MONITOR_SETTINGS');
    const requests = [], writes = [];
    const api = new Function('Gio', `const HEADLESS_MONITOR_ID = 'headless';
        ${source.slice(start, end).replace(/export /g, '')}
        displayConfigProxy = {GetCurrentStateRemote(callback) { requests.push(callback); }};
        return {setMonitorsInfo, disable, get: () => ({availableMonitors, monitorIdToIndex, monitorIndexToId})};
    `.replace('requests.push(callback)', 'Gio.requests.push(callback)'))({requests});
    const settings = {get_string: () => '0', set_string(...args) { writes.push(args); }};
    const reply = (index, serial, error = null) => requests[index](
        [1, [], serial === null ? [] : [[0, 0, 1, 0, true, [['DP-1', 'Vendor', 'Display', serial]], {}]], {}], error);
    return {api, settings, requests, writes, reply};
}

function dockHarness({alreadyDisabled = false, dockPresent = true, staged = false} = {}) {
    const source = read(`${ROOT}extension.js`);
    const completionStart = source.indexOf('    let completed = false');
    const start = completionStart >= 0 ? completionStart : source.indexOf('    let completeEnable = () => {');
    const end = source.indexOf('    // === JP borrowed keys handler', start);
    const disableStart = source.indexOf('  disable() {');
    const disableEnd = source.indexOf('    // reads the panels', disableStart);
    const timers = new Map(), removed = [], builds = [], writes = [], visuals = [];
    let nextId = 0;
    const fakeGLib = {SOURCE_REMOVE: false, PRIORITY_DEFAULT: 0,
        timeout_add(_priority, delay, callback) { const id = ++nextId; timers.set(id, {delay, callback}); return id; },
        Source: {remove(id) { removed.push(id); timers.delete(id); }}};
    const settings = {get_boolean: () => false, disconnectObject() {}};
    const globalFake = {settings: {get_strv: () => alreadyDisabled ? ['ubuntu-dock@ubuntu.com'] : [],
        set_strv(...args) { writes.push(args); }}};
    const Controller = new Function('GLib', 'Main', 'global', 'PanelManager', 'SETTINGS', 'visuals', `
        const UBUNTU_DOCK_UUID = 'ubuntu-dock@ubuntu.com';
        let panelManager, ubuntuDockDelayId = 0;
        return class {
            _enabled = true; _enableGeneration = 1; _mcSettings = null;
            _syncVisualizer() { visuals.push('sync'); }
            async _enableStaged() { new PanelManager.PanelManager().enable(); return true; }
            async start(staged) { const generation = this._enableGeneration;
                ${source.slice(start, end)}
            }
            ${source.slice(disableStart, disableEnd)} }
        };`)(fakeGLib, {extensionManager: {_extensionOrder: dockPresent ? ['ubuntu-dock@ubuntu.com'] : []}}, globalFake,
        {PanelManager: class {enable() { builds.push('panel'); }}}, settings, visuals);
    return {controller: new Controller(), timers, removed, builds, writes, staged, visuals};
}

export function run({assert, assertEqual}) {
    return [
        ['unit: DisplayConfig old result cannot overwrite maps or settings after disable/re-enable', async () => {
            const h = monitorHarness();
            const old = h.api.setMonitorsInfo(h.settings);
            await h.api.disable(h.settings);
            const current = h.api.setMonitorsInfo(h.settings);
            h.reply(1, 'new');
            await current;
            const writesBeforeOld = h.writes.length;
            h.reply(0, 'old');
            await old;
            assertEqual(h.api.get().availableMonitors[0].id, 'Vendor-new');
            assertEqual(h.api.get().monitorIndexToId[0], 'Vendor-new');
            assertEqual(h.api.get().monitorIdToIndex['Vendor-old'], undefined);
            assertEqual(h.writes.length, writesBeforeOld, 'stale response must never write settings');
        }],
        ['unit: overlapping hotplug reads only commit newest topology without requiring disable', async () => {
            const h = monitorHarness();
            const first = h.api.setMonitorsInfo(h.settings);
            const second = h.api.setMonitorsInfo(h.settings);
            h.reply(1, 'new'); await second;
            h.reply(0, 'old'); await first;
            assertEqual(h.api.get().availableMonitors[0].id, 'Vendor-new');
            assertEqual(h.writes.length, 1);
        }],
        ['unit: disabled DisplayConfig callback performs no writes; current error and headless fallback settle', async () => {
            const h = monitorHarness();
            const pending = h.api.setMonitorsInfo(h.settings);
            await h.api.disable(h.settings);
            h.reply(0, 'old'); await pending;
            assertEqual(h.writes.length, 0);
            assertEqual(h.api.get().availableMonitors.length, 0);
            const failed = h.api.setMonitorsInfo(h.settings);
            h.reply(1, null, new Error('D-Bus unavailable'));
            let rejected = false;
            try { await failed; } catch (_) { rejected = true; }
            assert(rejected, 'current errors must be reported');
            const headless = h.api.setMonitorsInfo(h.settings);
            h.reply(2, null); await headless;
            assertEqual(h.api.get().availableMonitors[0].id, 'headless');
            assertEqual(h.api.get().monitorIndexToId[0], 'headless');
        }],
        ['unit: Ubuntu Dock both pending-disable states build exactly once after bounded wait', async () => {
            for (const alreadyDisabled of [false, true]) {
                const h = dockHarness({alreadyDisabled});
                await h.controller.start(false);
                assertEqual(h.timers.size, 1, 'both Dock states must schedule completion');
                const timer = [...h.timers.values()][0];
                assert(timer.delay > 0 && timer.delay <= 1000);
                assertEqual(h.builds.length, 0);
                timer.callback();
                timer.callback();
                assertEqual(h.builds.length, 1);
                assertEqual(h.visuals.length, 1);
                assertEqual(h.writes.length, alreadyDisabled ? 0 : 1);
            }
        }],
        ['unit: disable cancels Ubuntu Dock callback and stale generation cannot create panels', async () => {
            const h = dockHarness();
            await h.controller.start(false);
            const timer = [...h.timers.values()][0];
            h.controller.disable();
            assertEqual(h.timers.size, 0);
            assertEqual(h.removed.length, 1);
            timer.callback();
            h.controller._enabled = true;
            h.controller._enableGeneration++;
            timer.callback();
            assertEqual(h.builds.length, 0);
        }],
        ['unit: no Ubuntu Dock preserves normal and staged panel paths', async () => {
            for (const staged of [false, true]) {
                const h = dockHarness({dockPresent: false});
                await h.controller.start(staged);
                assertEqual(h.timers.size, 0);
                assertEqual(h.builds.length, 1);
            }
        }],
    ];
}
