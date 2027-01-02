// Unit tests of which processes the metrics helper scan reads. /proc and the
// session bus are in-process fakes; no socket or real process is touched.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const ENCODER = new TextEncoder();
const RENDERER = 'gjs\0-m\0/x/lib/liveWallpaper/renderer.js\0';
const TRANSCODE = 'gjs\0-m\0/x/lib/liveWallpaper/transcode.js\0';
const DING = 'gjs\0/x/desktop-enable-gnome@hsx2coder/app/ding.js\0-E\0';
const PICKER = 'gjs\0-m\0/x/tools/portal-picker/picker.js\0';
const RECORDER = 'pw-record\0--raw\0--properties=node.name=hsx-audio-visualizer\0-\0';

// `shell`: tid -> pids that thread started. `procs`: pid -> {cmdline, rssKb,
// threads: tid -> pids}. `owner`: pid holding the picker's bus name.
function harness({shell = {1: []}, procs = {}, owner = null, childrenFiles = true} = {}) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/lib/metrics.js`).load_contents(null);
    const source = new TextDecoder().decode(bytes).replace(/^import .*;$/gm, '')
        .replace(/export /g, '').replace(/#/g, '_');
    const reads = [], calls = [], pending = [];
    const threadsOf = pid => pid === 'self' ? shell : procs[pid] && (procs[pid].threads ?? {[pid]: []});
    const contents = path => {
        const [, pid, rest] = /^\/proc\/([^/]+)\/(.*)$/.exec(path);
        const task = /^task\/([^/]+)\/children$/.exec(rest);
        if (task) {
            const pids = threadsOf(pid)?.[task[1]];
            if (!childrenFiles || !pids)
                throw new Error(`no ${path}`);
            return ENCODER.encode(pids.map(p => `${p} `).join(''));
        }
        if (!procs[pid])
            throw new Error(`no ${path}`);
        return ENCODER.encode(rest === 'cmdline' ? procs[pid].cmdline : `VmRSS:\t${procs[pid].rssKb} kB\n`);
    };
    const proc = {
        enumerate_children_async(...args) { const cb = args.at(-1); pending.push(() => cb(proc, {})); },
        enumerate_children_finish() {
            let left = Object.keys(procs).map(pid => ({get_name: () => pid}));
            return {
                next_files_async(...args) { const cb = args.at(-1); pending.push(() => cb(this, {})); },
                next_files_finish() { const all = left; left = []; return all; },
                close_async() {},
            };
        },
    };
    const fakeGio = {
        Cancellable: class {
            cancelled = false;
            cancel() { this.cancelled = true; }
            is_cancelled() { return this.cancelled; }
        },
        FileQueryInfoFlags: {NONE: 0},
        DBusCallFlags: {NONE: 0},
        File: {new_for_path: path => path === '/proc' ? proc : {
            load_bytes_async(_cancellable, callback) {
                reads.push(path);
                pending.push(() => callback(this, {}));
            },
            load_bytes_finish() {
                const data = contents(path);
                return [{get_data: () => data}];
            },
        }},
        DBus: {session: {
            call(...args) {
                calls.push({method: args[3]});
                const callback = args.at(-1);
                pending.push(() => callback(this, {}));
            },
            call_finish() {
                if (owner === null)
                    throw new Error('NameHasNoOwner');
                return {deepUnpack: () => [owner]};
            },
        }},
    };
    const fakeGLib = {
        PRIORITY_LOW: 300,
        Variant: class {},
        VariantType: class {},
        file_get_contents: path => [true, contents(path)],
        Dir: {open(path) {
            const threads = threadsOf(/^\/proc\/([^/]+)\/task$/.exec(path)[1]);
            if (!threads)
                throw new Error(`no ${path}`);
            const names = Object.keys(threads);
            return {read_name: () => names.shift() ?? null, close() {}};
        }},
    };
    const Metrics = new Function('Gio', 'GLib', 'getGuardStats', 'logError', `${source}\nreturn Metrics;`)
        (fakeGio, fakeGLib, () => ({totalErrors: 0}), () => {});
    const metrics = new Metrics({path: '/fake/metrics.csv'});
    metrics._cancellable = new fakeGio.Cancellable();
    const step = () => pending.shift()?.();
    const drain = () => {
        while (pending.length)
            step();
    };
    return {
        metrics, reads, calls, step, drain, Cancellable: fakeGio.Cancellable,
        scan() {
            metrics._refreshHelpersRss();
            drain();
        },
    };
}

const helper = (cmdline, mb, threads) => ({cmdline, rssKb: mb * 1024, ...threads && {threads}});

export function run({assert, assertEqual}) {
    return [
        ['unit: helper scan reads the shell\'s children, theirs for a helper, and the picker', () => {
            const h = harness({
                // started by the main thread and by another one
                shell: {1: [10, 11, 12], 2: [13]},
                procs: {
                    10: helper(DING, 100),
                    11: helper('firefox\0', 900, {11: [21]}),
                    12: helper(RENDERER, 50, {12: [], 14: [20]}),
                    13: helper(RECORDER, 4),
                    20: helper(TRANSCODE, 30),
                    21: helper('firefox\0-contentproc\0', 700),
                    30: helper(PICKER, 20),
                    // nobody's child here: another session's icons
                    40: helper(DING, 500),
                },
                owner: 30,
            });
            h.scan();
            assertEqual(h.metrics._helpersRssMb, 100 + 50 + 4 + 30 + 20);
            const seen = h.reads.filter(path => path.endsWith('/cmdline'))
                .map(path => Number(path.split('/')[2])).sort((a, b) => a - b);
            assertEqual(seen.join(), '10,11,12,13,20,30');
            assertEqual(h.calls.map(c => c.method).join(), 'GetConnectionUnixProcessID');
        }],
        ['unit: helper scan without a picker on the bus still sums the rest', () => {
            const h = harness({shell: {1: [10]}, procs: {10: helper(DING, 100)}});
            h.scan();
            assertEqual(h.metrics._helpersRssMb, 100);
            assertEqual(h.metrics._scanningHelpers, false);
        }],
        ['unit: helper scan leaves out a child that exits while it runs', () => {
            const h = harness({shell: {1: [10, 99]}, procs: {10: helper(DING, 100)}});
            h.scan();
            assertEqual(h.metrics._helpersRssMb, 100);
            assertEqual(h.metrics._scanningHelpers, false);
        }],
        ['unit: helper scan on a kernel without children files is unavailable, not zero', () => {
            const h = harness({shell: {1: [10]}, procs: {10: helper(DING, 100)}, childrenFiles: false});
            h.scan();
            assertEqual(h.metrics._helpersRssMb, null);
            assertEqual(h.metrics._scanningHelpers, false);
            assertEqual(h.reads.length, 0, 'no fallback to a scan of all processes');
        }],
        ['unit: a stopped helper scan cannot release the busy flag of the next one', () => {
            const h = harness({shell: {1: [10]}, procs: {10: helper(DING, 100)}});
            h.metrics._refreshHelpersRss();
            h.metrics.stop();
            h.metrics._cancellable = new h.Cancellable();
            h.metrics._refreshHelpersRss();
            h.step(); // the bus answers the stopped scan
            assertEqual(h.metrics._scanningHelpers, true);
            h.drain();
            assertEqual(h.metrics._scanningHelpers, false);
            assertEqual(h.metrics._helpersRssMb, 100);
        }],
        ['unit: stop() in the middle of a helper scan starts no further read', () => {
            const h = harness({shell: {1: [10]}, procs: {10: helper(DING, 100)}});
            h.metrics._refreshHelpersRss();
            h.step(); // the bus answers, the cmdline read starts
            const started = h.reads.length;
            assert(started > 0, 'a read is under way');
            h.metrics.stop();
            for (let i = 0; i < 10; i++)
                h.step();
            assertEqual(h.reads.length, started);
            assertEqual(h.metrics._helpersRssMb, null);
        }],
    ];
}
