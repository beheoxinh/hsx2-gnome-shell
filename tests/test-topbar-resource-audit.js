// Deterministic headless unit tests. D-Bus and cancellables are in-process fakes;
// no shell, display, service, or network connection is used.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function powerSaveHarness() {
    const path = `${GLib.get_current_dir()}/modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js`;
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    const source = new TextDecoder().decode(bytes);
    const start = source.indexOf('    _syncElementTimers() {');
    const end = source.indexOf('\n    enable() {', start);
    if (start < 0 || end < 0)
        throw new Error('System Monitor power-save method not found');
    const requests = [];
    class Cancellable {
        constructor() { this.cancelled = false; }
        cancel() { this.cancelled = true; }
        is_cancelled() { return this.cancelled; }
    }
    const fakeGio = {
        Cancellable,
        DBusCallFlags: {NO_AUTO_START: 1},
        IOErrorEnum: {CANCELLED: 2},
        DBus: {session: {call(...args) { requests.push(args); }}},
    };
    const Monitor = new Function('Gio', 'GLib', `return class {\n${source.slice(start, end)}\n};`)(fakeGio, GLib);
    const monitor = new Monitor();
    const timerStates = [];
    monitor.__sm = {elts: [{_syncUpdateTimer() { timerStates.push(monitor._monitorsOff); }}]};
    monitor._monitorsOff = false;
    monitor._powerSaveCancellable = new Cancellable();
    const reply = (index, mode, error = null) => {
        const args = requests[index];
        args.at(-1)({call_finish() {
            if (error)
                throw error;
            return {recursiveUnpack: () => [mode]};
        }}, {});
    };
    return {monitor, requests, reply, timerStates};
}

function iconCacheHarness() {
    const path = `${GLib.get_current_dir()}/modules/alienware-topbar@hsx2coder/subsystems/appindicator/iconCache.js`;
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    const source = new TextDecoder().decode(bytes).replace(/^import .*;$/gm, '').replace('export class', 'class');
    const timers = [];
    class Timeout {
        constructor() {
            this.promise = new Promise((resolve, reject) => {
                this.resolve = resolve;
                this.reject = reject;
            });
            timers.push(this);
        }
        then(...args) { return this.promise.then(...args); }
        cancel() { this.reject({matches: () => true}); }
    }
    class Icon { equal(other) { return this === other; } }
    const Cache = new Function('Gio', 'GLib', 'PromiseUtils', 'Util', 'logError',
        `${source}\nreturn IconCache;`)({Icon, IOErrorEnum: {CANCELLED: 1}}, GLib,
        {TimeoutSecondsPromise: Timeout}, {Logger: {debug() {}, critical() {}}}, e => { throw e; });
    return {cache: new Cache(), timers, Icon};
}

// Let the fake thenable and its awaiting GC method finish, without real timers.
async function flushPromises() {
    for (let i = 0; i < 6; i++)
        await Promise.resolve();
}

export function run({assert, assertEqual}) {
    return [
        ['unit: AppIndicator GC restarts when a previously active cached icon becomes unused', async () => {
            const {cache, timers, Icon} = iconCacheHarness();
            const icon = cache.add('icon', new Icon());
            cache.updateActive('main', icon, true);
            timers[0].resolve();
            await flushPromises();
            assert(!cache._gcTimeout, 'all-active cache may stop GC');
            cache.updateActive('main', icon, false);
            assert(cache._gcTimeout, 'deactivation must restart GC');
            cache._lifetime.set('icon', 0);
            timers.at(-1).resolve();
            await flushPromises();
            assertEqual(cache._cache.size, 0, 'expired unused icon must be removed');
            cache.destroy();
        }],
        ['unit: AppIndicator clear/add replaces cancelled GC without stale continuation deleting it', async () => {
            const {cache, timers, Icon} = iconCacheHarness();
            cache.add('old', new Icon());
            await flushPromises();
            cache.clear();
            cache.add('new', new Icon());
            await flushPromises();
            assertEqual(timers.length, 2, 'immediate add needs a replacement timeout');
            assertEqual(cache._gcTimeout, timers[1], 'old cancellation must not delete replacement');
            cache._lifetime.set('new', 0);
            timers[1].resolve();
            await flushPromises();
            assertEqual(cache._cache.size, 0);
            cache.destroy();
        }],
        ['unit: AppIndicator cache validates input, preserves active icons and destroys timers', async () => {
            const {cache, timers, Icon} = iconCacheHarness();
            assertEqual(cache.add('', new Icon()), null);
            assertEqual(cache.add('invalid', {}), null);
            assertEqual(timers.length, 0);
            const icon = cache.add('active', new Icon());
            assertEqual(cache.add('active', icon), icon);
            cache.updateActive('main', icon, true);
            cache._lifetime.set('active', 0);
            timers[0].resolve();
            await flushPromises();
            assertEqual(cache.get('active'), icon, 'active icons survive expiry');
            cache.weakClear();
            cache.destroy();
            await flushPromises();
            assertEqual(cache._cache.size, 0);
            assert(!cache._gcTimeout);
        }],
        ['unit: System Monitor ignores an old DPMS reply after a newer display state', () => {
            const {monitor, requests, reply} = powerSaveHarness();
            monitor._syncPowerSaveMode();
            monitor._syncPowerSaveMode();
            reply(1, 0);
            reply(0, 3);
            assertEqual(monitor._monitorsOff, false, 'late stale response must not suppress active monitoring');
            assert(requests[0].at(-2).is_cancelled(), 'superseded D-Bus read must be cancelled');
        }],
        ['unit: stale DPMS errors cannot reopen monitoring while displays are off', () => {
            const {monitor, reply} = powerSaveHarness();
            monitor._syncPowerSaveMode();
            monitor._syncPowerSaveMode();
            reply(1, 3);
            reply(0, null, new Error('old read failed'));
            assertEqual(monitor._monitorsOff, true, 'old error must not reset latest off state');
        }],
        ['unit: current DPMS reply covers on, standby, suspend, and off; current errors fall back on', () => {
            const {monitor, reply, timerStates} = powerSaveHarness();
            for (const [index, mode] of [0, 1, 2, 3].entries()) {
                monitor._syncPowerSaveMode();
                reply(index, mode);
                assertEqual(monitor._monitorsOff, mode !== 0);
            }
            monitor._syncPowerSaveMode();
            reply(4, null, new Error('unavailable'));
            assertEqual(monitor._monitorsOff, false);
            assertEqual(timerStates.join(','), 'true,false', 'park once; a failed current read must resume timers');
        }],
        ['unit: unsupported DPMS after off re-arms once; only modes 1 through 3 park', () => {
            const {monitor, reply, timerStates} = powerSaveHarness();
            for (const [index, mode] of [3, -1, -1, 0, 4, 1, 2, 3, 0].entries()) {
                monitor._syncPowerSaveMode();
                reply(index, mode);
                assertEqual(monitor._monitorsOff, [1, 2, 3].includes(mode), `DPMS ${mode} at read ${index}`);
                if (index === 2)
                    assertEqual(timerStates.join(','), 'true,false', '3 → -1 re-arms exactly once');
            }
            assertEqual(timerStates.join(','), 'true,false,true,false', 'only gate transitions resync timers');
        }],
        ['unit: cancelled or disabled DPMS lifecycle never starts or applies further reads', () => {
            const {monitor, requests, reply} = powerSaveHarness();
            monitor._syncPowerSaveMode();
            monitor._powerSaveCancellable.cancel();
            reply(0, 3);
            monitor._syncPowerSaveMode();
            assertEqual(monitor._monitorsOff, false);
            assertEqual(requests.length, 1);
            monitor._powerSaveCancellable = null;
            monitor._syncPowerSaveMode();
            assertEqual(requests.length, 1);
        }],
    ];
}
