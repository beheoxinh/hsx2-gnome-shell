// Deterministic unit tests. All files, /proc reads, cancellables and async I/O
// are in-process fakes; no real metrics files, process scan or timers are used.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function harness() {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/lib/metrics.js`).load_contents(null);
    const source = new TextDecoder().decode(bytes).replace(/^import .*;$/gm, '')
        .replace(/export /g, '').replace(/#/g, '_');
    const query = [], append = [], read = [], enumerate = [], batch = [], close = [], write = [];
    const counts = {appendFinish: 0, readFinish: 0, closes: 0, writes: 0};
    const stream = {
        close_async(_priority, _cancel, callback) { counts.closes++; if (callback) close.push(callback); },
        write_bytes_async(_bytes, _priority, _cancel, callback) { counts.writes++; write.push(callback); },
        write_bytes_finish() { return 10000; },
        read_bytes_async() { throw new Error('must not read cancelled stream'); },
    };
    const file = {
        query_info_async(...args) { query.push(args.at(-1)); },
        query_info_finish(res) { if (res.error) throw res.error; return {get_size: () => res.size}; },
        append_to_async(...args) { append.push(args.at(-1)); },
        append_to_finish(res) { counts.appendFinish++; if (res.error) throw res.error; return stream; },
        read_async(...args) { read.push(args.at(-1)); },
        read_finish(res) { counts.readFinish++; if (res.error) throw res.error; return stream; },
    };
    const enumerator = {
        next_files_async(...args) { batch.push(args.at(-1)); },
        next_files_finish(res) { if (res.error) throw res.error; return res.infos || []; },
        close_async() { counts.closes++; },
    };
    const proc = {
        enumerate_children_async(...args) { enumerate.push(args.at(-1)); },
        enumerate_children_finish(res) { if (res.error) throw res.error; return enumerator; },
    };
    class Cancellable {
        cancelled = false;
        cancel() { this.cancelled = true; }
        is_cancelled() { return this.cancelled; }
    }
    const fakeGio = {Cancellable, File: {new_for_path: path => path === '/proc' ? proc : file},
        FileQueryInfoFlags: {NONE: 0}, FileCreateFlags: {PRIVATE: 1}, IOErrorEnum: {CANCELLED: 1, NOT_FOUND: 2}};
    const Metrics = new Function('Gio', 'GLib', 'getGuardStats', 'logError', `${source}\nreturn Metrics;`)
        (fakeGio, GLib, () => ({totalErrors: 0}), () => {});
    const metrics = new Metrics({path: '/fake/metrics.csv'});
    metrics._cancellable = new Cancellable();
    return {metrics, file, proc, stream, enumerator, Cancellable,
        query, append, read, enumerate, batch, close, write, counts};
}

export function run({assertEqual, assert}) {
    return [
        ['unit: metrics finishes and closes append stream even if cancelled before callback', () => {
            const h = harness();
            h.metrics._append('old');
            h.query[0](h.file, {size: 0});
            h.metrics.stop();
            h.append[0](h.file, {});
            assertEqual(h.counts.appendFinish, 1);
            assertEqual(h.counts.closes, 1);
            assertEqual(h.counts.writes, 0);
        }],
        ['unit: metrics finishes and closes late header stream after cancellation', () => {
            const h = harness();
            h.metrics._append('old');
            h.query[0](h.file, {size: 100});
            h.metrics.stop();
            h.read[0](h.file, {});
            assertEqual(h.counts.readFinish, 1);
            assertEqual(h.counts.closes, 1);
            assertEqual(h.append.length, 0);
        }],
        ['unit: old metrics close completion cannot unlock new lifecycle writer', () => {
            const h = harness();
            h.metrics._append('old');
            h.query[0](h.file, {size: 0});
            h.append[0](h.file, {});
            h.write[0](h.stream, {});
            assertEqual(h.close.length, 1);
            h.metrics.stop();
            h.metrics._cancellable = new h.Cancellable();
            h.metrics._append('new');
            h.close[0]();
            assert(h.metrics._writing, 'new writer must retain ownership');
            h.metrics._append('queued');
            assertEqual(h.query.length, 2, 'queued rows must not start concurrent drain');
        }],
        ['unit: metrics scanner enumeration failure releases busy flag and permits retry', () => {
            const h = harness();
            h.metrics._refreshHelpersRss();
            h.enumerate[0](h.proc, {error: new Error('proc unavailable')});
            assertEqual(h.metrics._scanningHelpers, false);
            assertEqual(h.metrics._helpersRssMb, null, 'unavailable is not measured zero');
            h.metrics._refreshHelpersRss();
            assertEqual(h.enumerate.length, 2);
        }],
        ['unit: metrics scanner batch failure closes enumerator and permits retry', () => {
            const h = harness();
            h.metrics._refreshHelpersRss();
            h.enumerate[0](h.proc, {});
            h.batch[0](h.enumerator, {error: new Error('proc disappeared')});
            assertEqual(h.counts.closes, 1);
            assertEqual(h.metrics._scanningHelpers, false);
            h.metrics._refreshHelpersRss();
            assertEqual(h.enumerate.length, 2);
        }],
        ['unit: failed old metrics scan cannot clear replacement scanner ownership', () => {
            const h = harness();
            h.metrics._refreshHelpersRss();
            h.metrics.stop();
            h.metrics._cancellable = new h.Cancellable();
            h.metrics._refreshHelpersRss();
            h.enumerate[0](h.proc, {error: new Error('old failure')});
            assertEqual(h.metrics._scanningHelpers, true);
            h.enumerate[1](h.proc, {});
            h.batch[0](h.enumerator, {});
            assertEqual(h.metrics._scanningHelpers, false);
            assertEqual(h.metrics._helpersRssMb, 0);
        }],
        ['unit: cancelled metrics append finish errors do not leak or write and stop stays idempotent', () => {
            const h = harness();
            h.metrics._append('old');
            h.query[0](h.file, {size: 0});
            h.metrics.stop();
            h.append[0](h.file, {error: {matches: () => true}});
            assertEqual(h.counts.appendFinish, 1);
            assertEqual(h.counts.closes, 0);
            assertEqual(h.counts.writes, 0);
            h.metrics.stop();
            assertEqual(h.metrics._writing, false);
        }],
    ];
}
