// Unit: network bytes are shown in KiB/s, errors and collisions per second.
// Runs the real Net.refresh() with a fake GTop and clock.
import GLib from 'gi://GLib';

const SYSMON = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';

/** The real refresh() of Net; `sample(counters)` reads them one second later. */
function net() {
    const [, bytes] = GLib.file_get_contents(SYSMON);
    const src = new TextDecoder().decode(bytes);
    const start = src.indexOf('\n    refresh() {\n        let accum = [0, 0, 0, 0, 0];');
    const body = src.slice(start, src.indexOf('\n    // pad a string with leading spaces', start));
    let nowUs = 0, counters;
    const Fake = new Function('GLib', 'GTop', `return class {${body}};`)(
        {get_monotonic_time: () => nowUs},
        {glibtop_get_netload: gtop => Object.assign(gtop, counters)});
    const element = Object.assign(new Fake(), {
        ifs: ['eth0'], gtop: {}, vals: [],
        last: [0, 0, 0, 0, 0], usage: [0, 0, 0, 0, 0], last_time: 0, _rebaseline: true,
    });
    return ([bytes_in, errors_in, bytes_out, errors_out, collisions]) => {
        counters = {bytes_in, errors_in, bytes_out, errors_out, collisions};
        nowUs += 1e6;
        element.refresh();
        return element.usage.join();
    };
}

export function run({assertEqual}) {
    return [
        ['unit: bytes give KiB/s, errors and collisions give counts per second', () => {
            const sample = net();
            sample([0, 0, 0, 0, 0]);
            assertEqual(sample([500 * 1024, 100, 20 * 1024, 7, 3]), '500,100,20,7,3');
        }],
        ['unit: a counter that went backwards gives 0', () => {
            const sample = net();
            sample([9000, 900, 9000, 900, 900]);
            assertEqual(sample([0, 0, 0, 0, 0]), '0,0,0,0,0');
        }],
    ];
}
