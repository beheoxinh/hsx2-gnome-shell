// Unit: run the real renderer planner, players and timeout callbacks. No GTK,
// GStreamer, files of media, or native loop; even the large buffers are tokens.
import GLib from 'gi://GLib';

const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/lib/liveWallpaper/renderer.js`);
const src = new TextDecoder().decode(bytes);
const code = src.slice(src.indexOf('const GIF_ELEMENTS'), src.indexOf('// ---------- control'));
const move = src.slice(src.indexOf('    moveTo(player)'), src.indexOf('    destroy()'));
const width = 5121, height = 4095;
const frame = width * height * 4;
const padded = (width + 3) * height * 4; // 2 tight frames fit 160 MiB, 2 aligned ones do not

function harness() {
    const timers = new Map();
    const collections = [];
    let id = 0, now = 0, stamp = 1, predictedFrames = 2;
    const queue = [];
    const sink = {try_pull_sample: () => queue.shift(), is_eos: () => false};
    const bus = {pop_filtered: () => null, add_signal_watch() {}, connect() {}};
    const pipe = () => ({get_by_name: name => name === 'frames' ? sink : {}, get_bus: () => bus, set_state() {}});
    const Gio = {
        Cancellable: class { cancel() { this.cancelled = true; } is_cancelled() { return !!this.cancelled; } },
        FileQueryInfoFlags: {NONE: 0},
        File: {new_for_path: () => ({query_info: () => ({get_attribute_uint64: () => stamp, get_size: () => 17})})},
    };
    const libs = {
        get_monotonic_time: () => now, timeout_add: (_p, _ms, fn) => (timers.set(++id, fn), id),
        source_remove: key => timers.delete(key), SOURCE_CONTINUE: true, SOURCE_REMOVE: false,
        Bytes: class {}, file_get_contents: () => [true, []], filename_to_uri: path => `file://${path}`,
    };
    const Gst = {
        State: {}, MessageType: {}, MSECOND: 1, parse_launch: pipe, util_set_object_arg() {},
        ElementFactory: {find: () => true, make: name => name === 'gtk4paintablesink'
            ? {paintable: {connect() {}, disconnect() {}}} : pipe()},
    };
    const bindings = {
        GLib: libs, Gst, Gio, GstApp: {}, System: {gc() {}},
        Gdk: {MemoryTexture: {new: () => ({})}, MemoryFormat: {R8G8B8A8: 1}},
        gifInfo: () => ({width, height, frames: predictedFrames}), copyFor: () => null,
        COPY_WORTH_BYTES: 1, hardwareVp9: () => false,
        stopTranscoder() {}, convert() {}, collectSoon() { collections.push(api.used()); },
    };
    const api = new Function(...Object.keys(bindings), `${code}
        return {sourceFor, TexturePlayer, VideoPlayer, used: () => cachedBytes, move: {${move}}.moveTo};
    `)(...Object.values(bindings));
    function open(path = '/test.gif') {
        const spec = {path, kind: 'gif'};
        const surface = {spec, picture: {}, moveTo: api.move, show(texture) { this.picture.paintable = texture; this.ready = true; },
            _fail(message) { this.error = message; }, close() { this.player.remove(this); }};
        surface.moveTo(api.sourceFor(spec, 0));
        return surface;
    }
    function tick(player, ...sizes) {
        for (const size of sizes) {
            queue.push({
                get_caps: () => ({get_structure: () => ({get_int: key => [true, key === 'width' ? width : height]})}),
                get_buffer: () => ({get_size: () => size, extract_dup: () => [], duration: 100}),
            });
        }
        const key = player._pullId;
        if (!timers.get(key)())
            timers.delete(key);
    }
    return {...api, open, tick, timers, collections, replace() { stamp++; }, stall() { now += 11000000; },
        singleFrame() { predictedFrames = 1; }};
}

export function run({assert, assertEqual}) {
    return [
        ['unit: reopening an intrinsically oversized GIF streams until its stamp changes', () => {
            const h = harness();
            const a = h.open(), b = h.open();
            assertEqual(a.player, b.player);
            h.tick(a.player, padded, padded);
            assert(!a.error && !b.error, a.error ?? b.error);
            assert(a.player instanceof h.VideoPlayer && a.player === b.player, 'both windows transferred to one stream');
            assertEqual(h.used(), 0);
            a.close();
            b.close();
            const reopened = h.open();
            const streamed = reopened.player instanceof h.VideoPlayer;
            reopened.close();
            h.replace();
            const changed = h.open();
            assert(changed.player instanceof h.TexturePlayer, 'a replacement gets its own estimate');
            changed.close();
            assert(streamed, 'unchanged GIF must not rebuild the same overflowing cache');
        }],
        ['unit: a stalled GIF without a sample frees its reservation for another file', () => {
            const h = harness();
            const a = h.open();
            h.stall();
            h.tick(a.player);
            assert(a.error, 'stall must be terminal');
            assertEqual(h.used(), 0, 'failed GIF retained its entire reservation');
            const b = h.open('/other.gif');
            assert(b.player instanceof h.TexturePlayer, 'another GIF fits');
            a.close();
            assertEqual(h.used(), 2 * frame, 'closing failed player must not debit its replacement');
        }],
        ['unit: partial stall keeps just the frame shown, not the undecoded remainder', () => {
            const h = harness();
            const a = h.open();
            h.tick(a.player, frame);
            assertEqual(h.used(), 2 * frame, 'keep the full estimate during the pull');
            h.stall();
            h.tick(a.player);
            assert(a.ready && !a.error, 'partial animation keeps its picture');
            assertEqual(h.timers.size, 0, 'one frame needs no polling or replay');
            assertEqual(h.used(), frame, 'only one frame remains');
            a.close();
            assertEqual(h.used(), 0);
        }],
        ['unit: temporary pressure from another GIF must not blacklist one that fits alone', () => {
            const h = harness();
            h.singleFrame();
            const a = h.open(), b = h.open('/other.gif');
            assertEqual(h.used(), 2 * frame);
            h.tick(b.player, padded);
            assert(b.player instanceof h.VideoPlayer && !b.error, 'second GIF switched to a stream');
            assertEqual(h.used(), frame, 'first reservation is untouched');
            a.close();
            b.close();
            const solo = h.open('/other.gif');
            assert(solo.player instanceof h.TexturePlayer, 'fits once the other reservation is gone');
            h.tick(solo.player, padded);
            assert(solo.ready);
            assertEqual(h.used(), padded);
            solo.close();
            assertEqual(h.used(), 0);
        }],
        ['unit: last close requests collection once, after freeing shared GIF frames', () => {
            const h = harness();
            const a = h.open(), b = h.open();
            const old = a.player;
            assertEqual(b.player, old);
            h.tick(old, frame);
            assert(a.ready && b.ready, 'both windows show the retained frame');
            for (const [i, surface] of [a, a, b, b].entries()) {
                surface.close();
                assertEqual(h.collections.length, i < 2 ? 0 : 1, 'only the first last-surface close requests GC');
                assertEqual(h.used(), i < 2 ? 2 * frame : 0, 'only the last surface releases the cache');
            }
            assertEqual(h.collections[0], 0, 'bytes are released before collection');

            const reopened = h.open();
            assert(reopened.player !== old, 'last close evicts the old player');
            b.close();
            assertEqual(h.used(), 2 * frame, 'late close leaves the replacement reservation intact');
            assertEqual(h.collections.length, 1, 'late close cannot queue another collection');
            const joined = h.open();
            assertEqual(joined.player, reopened.player, 'late close leaves replacement registered');
            reopened.close();
            joined.close();
        }],
        ['unit: close collects an unused reservation but not an empty failed player', () => {
            const pending = harness();
            const fresh = pending.open();
            assert(pending.used() > 0 && !fresh.ready, 'reserved bytes without a decoded frame');
            fresh.close();
            assertEqual(pending.collections.length, 1);
            assertEqual(pending.collections[0], 0);

            const empty = harness();
            const failed = empty.open();
            empty.stall();
            empty.tick(failed.player);
            assert(failed.error && !failed.ready, 'failed before any frame');
            assertEqual(empty.used(), 0);
            failed.close();
            assertEqual(empty.collections.length, 0, 'no reservation or frame means no collection');
        }],
        ['unit: cancelling before the first sample isolates a late pull from a reopened GIF', () => {
            const h = harness();
            const a = h.open();
            const late = h.timers.get(a.player._pullId);
            a.close();
            assertEqual(h.timers.size, 0);
            assertEqual(h.used(), 0);
            const b = h.open();
            assertEqual(late(), false);
            h.tick(b.player, frame);
            assert(b.ready, 'replacement still pulls frames');
            b.close();
            assertEqual(h.used(), 0);
        }],
    ];
}
