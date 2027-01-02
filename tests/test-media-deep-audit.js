// Deterministic in-process unit tests: fake streams, timers, DBus, Gio and GStreamer only.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function readText(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function progressSlider({callbacks, clocks}) {
    const src = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/ProgressSlider.js');
    const code = src.replace(/^import .*;$/gm, '').replace('export const ProgressSlider', 'const ProgressSlider');
    const fakeGLib = {
        PRIORITY_DEFAULT: 0,
        Variant: class {},
        timeout_add(_p, ms, cb) { const id = clocks.next++; callbacks.push({id, ms, cb}); return id; },
        source_remove(id) { const i = callbacks.findIndex(x => x.id === id); if (i >= 0) callbacks.splice(i, 1); },
    };
    class Cancellable { cancelled = false; cancel() { this.cancelled = true; } is_cancelled() { return this.cancelled; } }
    const calls = [];
    const fakeGio = {
        Cancellable,
        DBusCallFlags: {NONE: 0},
        DBus: {session: {call(...args) { calls.push(args); }}},
    };
    const ProgressSlider = new Function('St', 'GObject', 'GLib', 'Gio', 'Clutter', 'Slider',
        `${code}; return ProgressSlider;`
    )({BoxLayout: class {}}, {registerClass: (_m, c) => c}, fakeGLib, fakeGio, {}, {});
    const s = Object.create(ProgressSlider.prototype);
    Object.assign(s, {
        _isDestroyed: false, _isPlaying: true, _playerName: 'p', _trackLength: 0, _trackId: null,
        _updateInterval: null, _resumeTimeout: null, _sliderDragging: false, _currentPosition: 0,
        _pendingPositionCall: false, _loggedPositionWarn: false, _playerPositionLost: false,
        _playerCache: new Map(), _canSeek: true, _cancellable: null,
        _positionSlider: {reactive: false, value: 0, block_signal_handler() {}, unblock_signal_handler() {}},
        _currentTimeLabel: {text: ''}, _totalTimeLabel: {text: ''},
        visible: true, is_mapped: () => true, emit() {},
        _applyPosition: pos => calls.applied = (calls.applied ?? []).concat(pos),
        _saveCacheForCurrentPlayer() {},
    });
    clocks.next = 1;
    return {s, callbacks, calls};
}

function handlerHarness() {
    const src = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/indicator/IndicatorPlayerHandlers.js');
    const code = src.replace(/^import .*;$/gm, '').replace('export class', 'class');
    let now = 1_000_000;
    let nextId = 1;
    const timers = new Map();
    let removed = 0;
    const fakeGLib = {
        PRIORITY_LOW: 0,
        get_monotonic_time: () => now,
        timeout_add(_p, _ms, cb) { const id = nextId++; timers.set(id, cb); return id; },
        source_remove(id) { removed++; timers.delete(id); },
    };
    const Handler = new Function('GLib', `${code}; return IndicatorPlayerHandlers;`)(fakeGLib);
    const h = new Handler({
        _state: {_isInitializing: false, _sessionChanging: false, _lastUpdateTime: 980_000},
        _manager: {}, _uiUpdater: {}, _controls: {}, _panelUI: {},
    });
    const performed = [];
    h._performUpdate = name => performed.push(name);
    return {h, timers, performed, setNow: t => (now = t), removed: () => removed};
}

function iconResolver() {
    const src = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/icon/IconResolver.js');
    const code = src.replace(/^import .*;$/gm, '').replace(/^export /gm, '');
    let apps = [];
    let changed = null;
    class ThemedIcon {
        constructor(names) { this._names = names; }
        get_names() { return this._names; }
        static new(name) { return new ThemedIcon([name]); }
        static new_from_names(names) { return new ThemedIcon(names); }
    }
    class FileIcon { constructor(path) { this.path = path; } }
    const fakeGio = {
        ThemedIcon, FileIcon,
        AppInfoMonitor: {get: () => ({connect(_signal, cb) { changed = cb; }})},
        AppInfo: {get_all: () => apps},
    };
    const api = new Function('Gio', 'Clutter', `${code}; return {resolveGicon, resolveMonochromeGicon, clearIconCache};`)(
        fakeGio, {});
    return {
        api, ThemedIcon,
        setApps(next) { apps = next; },
        invalidate() { changed?.(); },
    };
}

function transcodeHarness() {
    const src = readText('lib/liveWallpaper/transcode.js');
    const fn = src.slice(src.indexOf('function transcode('), src.indexOf('\nfunction transcodeVideo'));
    let now = 0;
    let sleeps = 0;
    let stopped = [];
    const fakeGLib = {
        usleep(us) { sleeps++; now += us; if (sleeps > 20) throw new Error('transcode waited forever'); },
        get_monotonic_time: () => now,
    };
    const pipeline = kind => ({
        get_by_name(name) {
            if (name === 'file') return {location: ''};
            if (kind === 'source') {
                return {
                    is_eos: () => false,
                    try_pull_sample: () => ({
                        get_caps: () => 'caps',
                        get_buffer: () => ({extract_dup: () => new ArrayBuffer(4), pts: 0, duration: 0}),
                    }),
                };
            }
            return {
                get_current_level_bytes: () => 100_000_000,
                push_buffer: () => 'ok',
                end_of_stream() {},
            };
        },
        get_bus: () => ({pop_filtered: () => null, timed_pop_filtered: () => null}),
        set_state(state) { if (state === 'null') stopped.push(kind); return 'ok'; },
    });
    const fakeGst = {
        SECOND: 1000,
        State: {NULL: 'null', PLAYING: 'playing'},
        StateChangeReturn: {FAILURE: 'failure'},
        MessageType: {ERROR: 'error', EOS: 'eos'},
        FlowReturn: {OK: 'ok'},
        parse_launch: text => pipeline(text.includes('avdemux_gif') ? 'source' : 'target'),
        Buffer: {new_wrapped: b => b},
    };
    const transcode = new Function('Gst', 'GLib', 'System', 'ENCODER', 'VIDEO_ENCODER', 'TO_YUV',
        'STALL_NS', 'QUEUE_BYTES', 'GC_BYTES', `${fn}; return transcode;`)(
        fakeGst, fakeGLib, {gc() {}}, '', '', '', 30 * fakeGst.SECOND, 32 * 1024 * 1024, 16 * 1024 * 1024);
    return {transcode, sleeps: () => sleeps, stopped: () => stopped};
}

function probeHarness() {
    const src = readText('lib/liveWallpaper/deps.js');
    const fnStart = src.lastIndexOf('const PROBE_TIMEOUT_MS', src.indexOf('export function probeLiveDepsAsync'));
    const fn = src.slice(fnStart, src.indexOf('// ---------- CLI probe'))
        .replace('export function', 'function');
    let nextId = 1;
    const timers = new Map();
    const removed = [];
    const spawns = [];
    let forceExits = 0;
    let communicate = null;
    const fakeProc = {
        communicate_utf8_async(_stdin, cancellable, cb) { communicate = (_src, res) => cb(fakeProc, res); },
        communicate_utf8_finish() { return [true, this.stdout ?? '{"ok":true}', '']; },
        force_exit() { forceExits++; },
    };
    const fakeGLib = {
        PRIORITY_DEFAULT: 0, PRIORITY_LOW: 0,
        timeout_add(_p, ms, cb) { const id = nextId++; timers.set(id, {ms, cb}); return id; },
        source_remove(id) { removed.push(id); timers.delete(id); },
    };
    class Launcher {
        setenv() {}
        unsetenv() {}
        spawnv(argv) { spawns.push(argv); return fakeProc; }
    }
    const fakeGio = {
        SubprocessFlags: {STDOUT_PIPE: 1, STDERR_SILENCE: 2},
        SubprocessLauncher: Launcher,
    };
    const probe = new Function('Gio', 'GLib', 'decoderRanks', 'rendererGpuEnv', 'DEPS_PATH',
        `${fn}; return probeLiveDepsAsync;`)(
        fakeGio, fakeGLib, () => '', () => ({}), '/fake/deps.js');
    return {
        probe, timers, removed, spawns, communicate: () => communicate,
        forceExits: () => forceExits, setStdout: s => (fakeProc.stdout = s),
    };
}

function albumHarness() {
    const src = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/AlbumArt.js');
    const method = (startMark, endMark) => {
        const start = src.indexOf(startMark);
        const end = src.indexOf(endMark, start + 1);
        if (start < 0) return '';
        return src.slice(start, end > start ? end : undefined);
    };
    const prelude = src.slice(src.indexOf('// Remote covers'), src.indexOf('/** @param {Gio.Settings}'));
    const methods = [
        method('    loadCover(url, forceRefresh = false) {', '    _setCoverImage('),
        method('    _cancelCoverDownload() {', '    _downloadCover(url) {'),
        method('    _downloadCover(url) {', '    setDefaultCover() {'),
        method('    _release() {', '  },\n);'),
    ].join('\n');
    const queue = [];
    const shown = [];
    const writes = {};
    const closes = {};
    const files = new Map();
    class Cancellable {
        cancelled = false;
        cancel() { this.cancelled = true; }
        is_cancelled() { return this.cancelled; }
    }
    const streamFor = url => {
        const key = url.split('/').pop();
        return {
            bytes: 5,
            read_bytes_async(count, _p, cancellable, cb) {
                queue.push(() => cb(this, cancellable.is_cancelled() ? {error: true} : Math.min(count, this.bytes)));
            },
            read_bytes_finish(res) {
                if (res?.error) throw new Error('cancelled');
                this.bytes -= res;
                return {get_size: () => res, get_data: () => new Uint8Array(res)};
            },
            close_async(_p, cancellable, cb) {
                if (cancellable !== null) throw new Error('close must use independent cancellable');
                closes[key] = (closes[key] ?? 0) + 1;
                queue.push(() => cb(this, {}));
            },
            close_finish() {},
        };
    };
    const fileFor = path => {
        if (!files.has(path)) {
            const key = path.split('/').pop();
            files.set(path, {
                exists: false,
                query_exists() { return this.exists; },
                get_uri: () => `file://${path}`,
                replace_contents_bytes_async(bytes, _tag, _backup, _flags, _c, cb) {
                    writes[key] = bytes.get_size();
                    queue.push(() => cb(this, {}));
                },
                replace_contents_finish() {},
            });
        }
        return files.get(path);
    };
    const session = {
        send_async(msg, _p, cancellable, cb) {
            queue.push(() => cb(this, {msg, error: cancellable.is_cancelled()}));
        },
        send_finish(res) {
            if (res.error) throw new Error('cancelled');
            return res.msg.stream;
        },
    };
    const fakeGio = {
        Cancellable,
        FileCreateFlags: {REPLACE_DESTINATION: 0},
        File: {new_for_path: fileFor},
    };
    const fakeGLib = {
        ChecksumType: {MD5: 0}, PRIORITY_LOW: 0,
        get_monotonic_time: () => 0,
        compute_checksum_for_string: (_type, url) => url.split('/').pop(),
        build_filenamev: parts => parts.join('/'),
        get_user_cache_dir: () => '/fake/cache',
        mkdir_with_parents() {},
        Bytes: class { constructor(d) { this.d = d; } get_size() { return this.d.length; } },
    };
    const fakeSoup = {
        Session: function () { return session; },
        Message: {new: (_method, url) => ({url, stream: streamFor(url), get_status: () => 200})},
        Status: {OK: 200},
    };
    const Art = new Function('Gio', 'GLib', 'Soup', 'console',
        `${prelude}\nclass Art {${methods}}; return Art;`)(fakeGio, fakeGLib, fakeSoup, {warn() {}});
    const makeArt = () => {
        const art = new Art();
        Object.assign(art, {
            _isDestroyed: false, _released: false, _settings: null, _sizeChangedId: 0,
            _vinylContainer: null, _vinylLayer: null, _tonearm: null,
            _coverCache: new Map(), _currentArtUrl: null, _pendingCoverUrl: null,
            _downloadRequest: null, _downloadCancellable: new Cancellable(),
            _setCoverImage(url) { shown.push(url.split('/').pop()); },
            setDefaultCover() {}, _stopRotationInterval() {},
        });
        return art;
    };
    const step = async () => {
        const cb = queue.shift();
        if (!cb) return false;
        cb();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        return true;
    };
    const drain = async () => {
        for (let i = 0; i < 500; i++) {
            if (!(await step())) {
                await Promise.resolve();
                if (!queue.length) return;
            }
        }
        throw new Error('album callback queue did not drain');
    };
    return {makeArt, queue, shown, writes, closes, step, drain};
}

export function run({assert, assertEqual}) {
    return [
        ['unit M1: destroyed widget cancellation does not block a new widget downloading same cover', async () => {
            const f = albumHarness();
            const old = f.makeArt();
            const fresh = f.makeArt();
            old.loadCover('https://example.invalid/a');
            const oldCancellable = old._downloadCancellable;
            await f.step();
            old._release();
            assert(oldCancellable.is_cancelled(), 'destroy cancels old request');
            fresh.loadCover('https://example.invalid/a');
            assertEqual(f.queue.length, 2, 'new widget starts its own request despite pending old cleanup');
            await f.drain();
            assertEqual(f.writes.a, 5, 'new widget downloads and caches the cover');
            assertEqual(f.shown.at(-1), 'a', 'new widget displays the cover');
            assertEqual(f.closes.a, 2, 'old cancelled and new completed streams are each closed once');
        }],
        ['unit M2: switching track cancels previous request and does not write/stack old buffer', async () => {
            const f = albumHarness();
            const art = f.makeArt();
            art.loadCover('https://example.invalid/a');
            const firstCancellable = art._downloadCancellable;
            await f.step();
            art.loadCover('https://example.invalid/b');
            assert(firstCancellable.is_cancelled(), 'old request is cancelled when URL changes');
            await f.drain();
            assertEqual(f.writes.a, undefined, 'cancelled old track is not written');
            assertEqual(f.writes.b, 5, 'new track is written');
            assertEqual(f.shown.join(','), 'b', 'only new track is displayed');
            assertEqual(f.closes.a, 1, 'old stream is closed after cancellation');
            assertEqual(art._downloadRequest, null, 'request ownership released after completion');
        }],
        ['unit M3: slider stops 1s timer when new metadata lacks length/track id', async () => {
            const f = progressSlider({callbacks: [], clocks: {next: 1}});
            f.s.updatePlaybackState(true, {'mpris:length': 1000, 'mpris:trackid': 't1'});
            assert(f.callbacks.length > 0, 'precondition: valid metadata starts timer');
            f.s.updatePlaybackState(true, {'mpris:length': 0, 'mpris:trackid': null});
            assert(!f.s._updateInterval, 'missing seekable metadata must stop the timer');
            assertEqual(f.callbacks.filter(x => x.ms === 1000).length, 0, 'old 1s timer is removed');
        }],
        ['unit M4: stale Position reply for same player but prior track cannot apply', async () => {
            const f = progressSlider({callbacks: [], clocks: {next: 1}});
            f.s._trackLength = 100_000_000;
            f.s._trackId = 't1';
            f.s._currentPosition = 0;
            f.s._updateSliderPosition();
            assertEqual(f.calls.length, 1, 'precondition: one DBus call queued');
            f.s._trackId = 't2';
            const [, , , , , , , , , cb] = f.calls[0];
            const result = {pos: 90_000_000};
            cb({call_finish: () => ({recursiveUnpack: () => [result.pos]})}, result);
            assertEqual(f.s._currentPosition, 0, 'old-track position must not overwrite new track');
            assertEqual((f.calls.applied ?? []).length, 0, 'stale reply must not redraw slider');
            assertEqual(f.s._pendingPositionCall, false, 'stale reply releases the in-flight flag');
        }],
        ['unit M5: rapid player changes coalesce into one rescheduled timer, not timer churn', async () => {
            const f = handlerHarness();
            f.h.onPlayerChanged('p1');
            f.h.onPlayerChanged('p2');
            assertEqual(f.timers.size, 1, 'one pending throttle timer is enough');
            assertEqual(f.removed(), 0, 'a live throttle timer is not removed/recreated per event');
            const [id] = [...f.timers.keys()];
            f.timers.get(id)();
            assertEqual(f.performed.join(','), 'p1,p2', 'each changed player coalesced once');
        }],
        ['unit M6: app-list invalidation also clears resolved colour and mono icon caches', async () => {
            const f = iconResolver();
            const manager = {_identities: new Map([['org.mozilla.firefox', 'Firefox']]), getAppInfo: () => null};
            const makeApp = names => ({get_id: () => 'firefox.desktop', get_display_name: () => 'Firefox',
                get_executable: () => 'firefox', get_icon: () => new f.ThemedIcon(names)});
            f.setApps([makeApp(['firefox'])]);
            const firstMono = f.api.resolveMonochromeGicon('org.mozilla.firefox', manager);
            assertEqual(firstMono.get_names().join(','), 'firefox-symbolic,firefox', 'precondition: old mono cached');
            f.setApps([makeApp(['waterfox'])]);
            f.invalidate();
            const nextMono = f.api.resolveMonochromeGicon('org.mozilla.firefox', manager);
            assertEqual(nextMono.get_names().join(','), 'waterfox-symbolic,waterfox', 'mono cache refreshed');
        }],
        ['unit M7: transcode queue wait is bounded by the stall deadline', async () => {
            const f = transcodeHarness();
            let result;
            try { result = f.transcode('in.gif', 'out.webm'); }
            catch (e) { throw new Error(`queue wait did not stop: ${e.message}`); }
            assertEqual(result, false, 'deadline ends transcode in failure');
            assert(f.sleeps() <= 10, `bounded sleeps stop early (${f.sleeps()})`);
            assertEqual(f.stopped().join(','), 'source,target', 'pipelines are torn down');
        }],
        ['unit M8: dependency probe has finite timeout and force-exits orphan', async () => {
            const f = probeHarness();
            const pending = f.probe('auto');
            assertEqual(f.timers.size, 1, 'timeout is scheduled after spawn');
            const [{ms, cb}] = [...f.timers.values()];
            assert(ms > 0 && ms <= 30_000, `finite probe timeout: ${ms}`);
            cb();
            assertEqual(await pending, null, 'timeout resolves unavailable');
            assertEqual(f.forceExits(), 1, 'timeout force-exits the hung probe');
        }],
        ['unit M8: dependency probe clears timer on success and resolves once', async () => {
            const f = probeHarness();
            f.setStdout('{"gstAvailable":true}');
            const pending = f.probe('auto');
            f.communicate()(null, {});
            const result = await pending;
            assertEqual(result.gstAvailable, true, 'valid JSON is returned');
            assertEqual(f.removed.length, 1, 'timeout removed after successful communication');
            assertEqual(f.forceExits(), 0, 'successful probe is not killed');
        }],
        ['unit M8: cancelled dependency probe force-exits child and clears timer', async () => {
            const f = probeHarness();
            let listener = null;
            let disconnected = 0;
            const cancellable = {
                cancelled: false,
                is_cancelled() { return this.cancelled; },
                connect(cb) { listener = cb; return 7; },
                disconnect(id) { if (id === 7) disconnected++; },
                cancel() { this.cancelled = true; listener?.(this); },
            };
            const pending = f.probe('auto', cancellable);
            cancellable.cancel();
            assertEqual(await pending, null, 'cancel resolves unavailable');
            assertEqual(f.forceExits(), 1, 'cancel force-exits probe');
            assertEqual(f.timers.size, 0, 'cancel clears timeout');
            assertEqual(disconnected, 1, 'cancel disconnects signal listener');
        }],
    ];
}
