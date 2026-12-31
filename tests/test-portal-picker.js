// Unit tests for the xdg-desktop-portal picker idle-exit lifecycle. The D-Bus
// service and GLib main loop are replaced by in-process fakes; no process,
// bus, GTK or file is created.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const ROOT = 'tools/portal-picker/';

function read(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function pickerHarness(env = null) {
    const source = read(`${ROOT}picker.js`);
    const start = source.indexOf('let activeDialogs = 0;');
    const end = source.indexOf('const MAX_LOG_BYTES');
    if (start < 0 || end < 0)
        throw new Error('portal-picker idle-exit block not found');
    const stateSource = source.slice(start, end);

    const timers = new Map();
    let nextId = 1;
    const secondAdds = [];
    const timeoutAdds = [];
    let gcCalls = 0;
    let quitCalls = 0;

    const fakeGLib = {
        PRIORITY_LOW: 300,
        SOURCE_REMOVE: false,
        getenv(name) {
            return name === 'HSX2_PICKER_IDLE_EXIT_S' ? env : null;
        },
        source_remove(id) {
            return timers.delete(id);
        },
        timeout_add_seconds(_priority, seconds, callback) {
            const id = nextId++;
            const timer = {kind: 'seconds', seconds, callback};
            timers.set(id, timer);
            secondAdds.push({id, ...timer});
            return id;
        },
        timeout_add(_priority, milliseconds, callback) {
            const id = nextId++;
            const timer = {kind: 'timeout', milliseconds, callback};
            timers.set(id, timer);
            timeoutAdds.push({id, ...timer});
            return id;
        },
        get_monotonic_time() {
            return 0;
        },
    };
    const fakeSystem = {
        gc() {
            gcCalls++;
        },
    };
    const fakeLoop = {
        quit() {
            quitCalls++;
        },
    };

    const factory = new Function('GLib', 'System', 'loop', `
        ${stateSource}
        return {
            get activeDialogs() { return activeDialogs; },
            set activeDialogs(value) { activeDialogs = value; },
            get idleExitTimerId() { return idleExitTimerId; },
            get gcTimerId() { return gcTimerId; },
            cancelIdleExit,
            scheduleIdleExit,
            scheduleGc,
            IDLE_EXIT_S,
        };
    `);
    const api = factory(fakeGLib, fakeSystem, fakeLoop);

    const fireSecond = () => {
        const entry = secondAdds.find(e => timers.has(e.id));
        if (!entry)
            return false;
        const timer = timers.get(entry.id);
        timers.delete(entry.id);
        timer.callback();
        return true;
    };
    const fireTimeout = () => {
        const entry = timeoutAdds.find(e => timers.has(e.id));
        if (!entry)
            return false;
        const timer = timers.get(entry.id);
        timers.delete(entry.id);
        timer.callback();
        return true;
    };

    return {
        source,
        api,
        timers,
        secondAdds,
        timeoutAdds,
        fireSecond,
        fireTimeout,
        get gcCalls() { return gcCalls; },
        get quitCalls() { return quitCalls; },
    };
}

function busReadyCallback(source) {
    const match = source.match(
        /Gio\.bus_own_name\([\s\S]*?\(\) => \{([\s\S]*?)\},\s*\(\) => loop\.quit\(\)\);/,
    );
    if (!match)
        throw new Error('bus-ready callback not found');
    return new Function('GLib', 'START_US', 'scheduleIdleExit', 'console', match[1]);
}

export function run({assert, assertEqual}) {
    return [
        ['unit F13: bus acquisition arms idle exit before any dialog loads UI', () => {
            const h = pickerHarness(null);
            assertEqual(h.api.IDLE_EXIT_S, 180, 'default idle exit is 180 seconds');

            let armed = 0;
            const ready = busReadyCallback(h.source);
            ready(
                {get_monotonic_time: () => 0},
                0,
                () => {
                    armed++;
                    h.api.scheduleIdleExit();
                },
                {log() {}},
            );
            assertEqual(armed, 1, 'bus-ready callback schedules idle exit');
            assertEqual(h.secondAdds.length, 1, 'idle timer is armed without a loaded UI');
            assertEqual(h.secondAdds[0].seconds, 180, 'idle timer uses configured seconds');
            assert(h.api.idleExitTimerId !== 0, 'idle timer id is tracked');
            const fired = h.fireSecond();
            assert(fired, 'idle timer callback runs');
            assertEqual(h.api.idleExitTimerId, 0, 'timer id clears when it fires');
            assertEqual(h.quitCalls, 1, 'idle loop quits after the timeout');
        }],
        ['unit F13: active dialog cancels idle exit and reply re-arms it after GC', () => {
            const h = pickerHarness('42');
            h.api.scheduleIdleExit();
            assertEqual(h.secondAdds.length, 1, 'idle exit armed while idle');
            assertEqual(h.secondAdds[0].seconds, 42, 'custom idle timeout is honored');

            h.api.activeDialogs = 1;
            h.api.scheduleIdleExit();
            assertEqual(h.secondAdds.length, 1, 'active dialog does not arm idle exit');
            assertEqual(h.api.idleExitTimerId, 0, 'active dialog leaves no timer id');

            h.api.activeDialogs = 0;
            h.api.scheduleGc();
            assertEqual(h.timeoutAdds.length, 1, 'GC timer armed after dialog closes');
            assertEqual(h.fireTimeout(), true, 'GC callback runs');
            assertEqual(h.gcCalls, 1, 'GC runs before idle timer');
            assertEqual(h.secondAdds.length, 2, 'reply path re-arms idle exit');
        }],
        ['unit F13: zero idle timeout disables automatic exit', () => {
            const h = pickerHarness('0');
            assertEqual(h.api.IDLE_EXIT_S, 0, 'zero disables idle exit');
            h.api.scheduleIdleExit();
            assertEqual(h.secondAdds.length, 0, 'no idle timer is armed');
            assertEqual(h.api.idleExitTimerId, 0, 'no idle timer id is tracked');
            assertEqual(h.quitCalls, 0, 'loop stays alive');
        }],
        ['unit F13: cancel clears a pending idle timer and GC waits for active dialogs', () => {
            const h = pickerHarness(null);
            h.api.scheduleIdleExit();
            const timerId = h.api.idleExitTimerId;
            assert(timerId !== 0, 'timer armed');
            h.api.cancelIdleExit();
            assertEqual(h.api.idleExitTimerId, 0, 'cancel zeroes timer id');
            assert(!h.timers.has(timerId), 'cancel removes the GLib source');
            assertEqual(h.fireSecond(), false, 'cancelled timer cannot fire');

            h.api.cancelIdleExit();
            h.api.activeDialogs = 1;
            h.api.scheduleGc();
            assertEqual(h.timeoutAdds.length, 0, 'GC is not scheduled mid-dialog');
        }],
    ];
}
