// Unit: System Monitor elements due in the same second share a redraw frame.
// Runs the real _syncUpdateTimer() with a fake GLib.
import GLib from 'gi://GLib';

const SYSMON = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';

/** An element with only what _syncUpdateTimer() reads, and the sources it made. */
function element() {
    const [, bytes] = GLib.file_get_contents(SYSMON);
    const src = new TextDecoder().decode(bytes);
    const start = src.indexOf('\n    _syncUpdateTimer(restart = false) {');
    const body = src.slice(start, src.indexOf('\n    _sampleIfActive(', start));
    const added = [], removed = [];
    const add = kind => (priority, interval) => added.push({kind, interval});
    const Fake = new Function('GLib', `return class {${body}};`)({
        PRIORITY_DEFAULT_IDLE: 0,
        SOURCE_REMOVE: false,
        SOURCE_CONTINUE: true,
        timeout_add: add('ms'),
        timeout_add_seconds: add('s'),
        Source: {remove: id => removed.push(id)},
    });
    const elt = Object.assign(new Fake(), {
        actor: {visible: true},
        menu_visible: false,
        extension: {_monitorsOff: false},
        timeout: null,
    });
    const start_ = interval => {
        elt._lastInterval = interval;
        elt._syncUpdateTimer(true);
        return added.at(-1);
    };
    return {elt, added, removed, start: start_};
}

export function run({assertEqual}) {
    return [
        ['unit: a whole number of seconds is scheduled in seconds', () => {
            for (const ms of [1000, 2000, 3000, 5000]) {
                const {kind, interval} = element().start(ms);
                assertEqual(`${kind} ${interval}`, `s ${ms / 1000}`, `${ms} ms`);
            }
        }],
        ['unit: any other interval keeps milliseconds, replacing the old source', () => {
            const {removed, start} = element();
            start(2000);
            const {kind, interval} = start(1500);
            assertEqual(`${kind} ${interval}`, 'ms 1500');
            assertEqual(removed.join(), '1', 'the seconds source is removed');
        }],
    ];
}
