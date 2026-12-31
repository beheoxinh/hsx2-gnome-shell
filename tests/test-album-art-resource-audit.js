// Headless unit tests: fake HTTP streams, files, clock and callbacks only.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const LIMIT = 8 * 1024 * 1024;
function fixture(options = {}) {
    const [, data] = Gio.File.new_for_path(`${GLib.get_current_dir()}/modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/AlbumArt.js`).load_contents(null);
    const source = new TextDecoder().decode(data);
    const queue = [];
    const metrics = {read: 0, closes: 0, writes: 0, shown: 0, scans: 0, deletes: 0, closeFinishes: 0};
    let remaining = options.size ?? 5;
    let now = 0;
    const cancelled = {value: false, is_cancelled() { return this.value; }, cancel() { this.value = true; }};
    const stream = {
        read_bytes_async(count, _p, _c, cb) {
            if (options.readScheduleError) throw new Error('read scheduling failed');
            const size = Math.min(count, remaining, options.shortRead ?? Infinity);
            remaining -= size;
            metrics.read += size;
            queue.push(() => cb(this, size));
        },
        read_bytes_finish(size) {
            if (options.readError) throw new Error('read failed');
            return {get_size: () => size, get_data: () => new Uint8Array(size)};
        },
        close_async(_p, cancellable, cb) {
            if (options.closeScheduleError) throw new Error('close scheduling failed');
            metrics.closes++;
            if (cancellable !== null) throw new Error('close must not reuse cancelled operation');
            queue.push(() => cb(this, {}));
        },
        close_finish() {
            metrics.closeFinishes++;
            if (options.closeError) throw new Error('close failed');
        },
    };
    const en = {
        next_files_async(_n, _p, _c, cb) {
            const infos = this.used ? [] : (options.files ?? []);
            this.used = true;
            queue.push(() => cb(this, infos));
        },
        next_files_finish(infos) {
            if (options.scanError || (options.partialScanError && !infos.length)) throw new Error('scan failed');
            return infos.map(([name, mtime]) => ({get_name: () => name, get_attribute_uint64: () => mtime}));
        },
        close_async(_p, _c, cb) { queue.push(() => cb?.(this, {})); },
        close_finish() {},
    };
    const folder = {
        enumerate_children_async(_attrs, _flags, _p, _c, cb) {
            if (options.enumerateScheduleError) throw new Error('enumerate scheduling failed');
            metrics.scans++;
            en.used = false;
            queue.push(() => cb(this, {}));
        },
        enumerate_children_finish() {
            if (options.enumerateError) throw new Error('enumerate failed');
            return en;
        },
        get_child() {
            return {
                delete_async(_p, _c, cb) { metrics.deletes++; queue.push(() => cb(this, {})); },
                delete_finish() { if (options.deleteError) throw new Error('delete failed'); },
            };
        },
    };
    const file = {
        query_exists: () => false,
        get_uri: () => 'file:///fake/cache/cover',
        replace_contents_bytes_async(bytes, _etag, _backup, _flags, _c, cb) {
            if (options.writeScheduleError) throw new Error('write scheduling failed');
            metrics.writes++;
            metrics.writtenSize = bytes.get_size();
            queue.push(() => cb(this, {}));
        },
        replace_contents_finish() { if (options.writeError) throw new Error('write failed'); },
    };
    const session = {
        send_async(_msg, _p, _c, cb) {
            if (options.sendScheduleError) throw new Error('send scheduling failed');
            queue.push(() => cb(this, {}));
        },
        send_finish() { if (options.sendError) throw new Error('send failed'); return stream; },
        send_and_read_async(_msg, _p, _c, cb) {
            metrics.read += remaining;
            queue.push(() => cb(this, {}));
        },
        send_and_read_finish() { return {get_size: () => remaining}; },
    };
    const fakeGLib = {
        PRIORITY_LOW: 0, ChecksumType: {MD5: 0},
        compute_checksum_for_string: () => 'cover',
        build_filenamev: parts => parts.join('/'), get_user_cache_dir: () => '/fake/cache',
        mkdir_with_parents() {}, get_monotonic_time: () => now,
        Bytes: class { constructor(bytes) { this.bytes = bytes; } get_size() { return this.bytes.length; } },
    };
    const fakeGio = {FileQueryInfoFlags: {NOFOLLOW_SYMLINKS: 0}, FileCreateFlags: {REPLACE_DESTINATION: 0}, IOErrorEnum: {CANCELLED: 1},
        File: {new_for_path: path => path.endsWith('/cover') ? file : folder}};
    const Soup = {Session: function () { return session; }, Status: {OK: 200},
        Message: {new: () => ({get_status: () => options.status ?? 200})}};
    const prelude = source.slice(source.indexOf('// Remote covers'), source.indexOf('/** @param {Gio.Settings}'));
    const method = (startMark, endMark) => {
        const start = source.indexOf(startMark);
        const end = source.indexOf(endMark, start + 1);
        return start < 0 ? '' : source.slice(start, end > start ? end : undefined);
    };
    const methods = [
        method('    _cancelCoverDownload() {', '    _downloadCover(url) {'),
        method('    _downloadCover(url) {', '    setDefaultCover() {'),
    ].join('\n');
    const module = new Function('Gio', 'GLib', 'Soup', 'console',
        `${prelude}\nclass Art {${methods}}; return {Art, prune: _pruneCoverDir};`
    )(fakeGio, fakeGLib, Soup, {warn() {}});
    const art = new module.Art();
    art._downloadCancellable = cancelled;
    art._downloadRequest = null;
    art._isDestroyed = false;
    art._setCoverImage = () => metrics.shown++;
    art.setDefaultCover = () => {};
    async function tick() {
        queue.shift()?.();
        for (let i = 0; i < 8; i++) await Promise.resolve();
    }
    async function drain() {
        for (let n = 0; n < 2000; n++) {
            await tick();
            if (!queue.length) {
                await tick();
                if (!queue.length) return;
            }
        }
        throw new Error('callback queue did not drain');
    }
    return {art, metrics, cancelled, ...module, tick, drain, advance() { now += 61000000; }};
}

export function run({assert, assertEqual}) {
    return [
        ['unit AlbumArt rejects oversized stream after cap plus one byte', async () => {
            const f = fixture({size: LIMIT * 4});
            f.art._downloadCover('https://example.invalid/art');
            await f.drain();
            assert(f.metrics.read <= LIMIT + 1, 'oversized HTTP body must stop reading at cap plus probe');
            assertEqual(f.metrics.writes, 0, 'oversized body is never cached');
            assertEqual(f.metrics.closes, 1, 'oversized stream closes exactly once');
            assertEqual(f.art._downloadRequest, null, 'oversized URL ownership released');
        }],
        ['unit AlbumArt exact cap and short reads reach EOF and write once', async () => {
            for (const options of [{size: LIMIT}, {size: 5, shortRead: 2}]) {
                const f = fixture(options);
                f.art._downloadCover('https://example.invalid/art');
                await f.drain();
                assertEqual(f.metrics.writes, 1, 'valid body writes once');
                assertEqual(f.metrics.writtenSize, options.size, 'all short chunks are retained');
                assertEqual(f.metrics.closes, 1, 'valid stream is closed');
                assertEqual(f.metrics.shown, 1, 'latest valid art is shown');
            }
        }],
        ['unit AlbumArt rejects empty and non-200 bodies and closes streams', async () => {
            for (const options of [{size: 0}, {status: 404}]) {
                const f = fixture(options);
                f.art._downloadCover('https://example.invalid/art');
                await f.drain();
                assertEqual(f.metrics.writes, 0, 'invalid body is not cached');
                assertEqual(f.metrics.closes, 1, 'invalid stream closes');
                assertEqual(f.art._downloadRequest, null, 'URL ownership released');
            }
        }],
        ['unit AlbumArt cancellation during read closes without write', async () => {
            const f = fixture();
            f.art._downloadCover('https://example.invalid/art');
            await f.tick();
            f.cancelled.value = true;
            await f.drain();
            assertEqual(f.metrics.writes, 0, 'cancelled body is not written');
            assertEqual(f.metrics.closes, 1, 'cancelled stream closes using independent cleanup');
            assertEqual(f.metrics.closeFinishes, 1, 'close callback is consumed');
            assertEqual(f.art._downloadRequest, null, 'cancelled URL released');
        }],
        ['unit AlbumArt send/read/close/write failures release ownership', async () => {
            for (const key of ['sendError', 'readError', 'closeError', 'writeError',
                'sendScheduleError', 'readScheduleError', 'closeScheduleError', 'writeScheduleError']) {
                const f = fixture({[key]: true});
                f.art._downloadCover('https://example.invalid/art');
                await f.drain();
                assertEqual(f.art._downloadRequest, null, `${key} releases URL ownership`);
                assertEqual(f.metrics.shown, 0, `${key} does not update actor`);
            }
        }],
        ['unit AlbumArt cancellation before headers and after write never updates actor', async () => {
            const early = fixture();
            early.art._downloadCover('https://example.invalid/art');
            early.cancelled.value = true;
            await early.drain();
            assertEqual(early.metrics.read, 0, 'cancelled header callback does not start body read');
            assertEqual(early.metrics.closes, 1, 'response stream still closes');
            assertEqual(early.art._downloadRequest, null, 'header cancellation releases URL');
            for (const destroy of [false, true]) {
                const late = fixture();
                late.art._downloadCover('https://example.invalid/art');
                for (let n = 0; n < 20 && !late.metrics.writes; n++) await late.tick();
                if (destroy) late.art._isDestroyed = true;
                else late.cancelled.value = true;
                await late.drain();
                assertEqual(late.metrics.shown, 0, 'cancelled/destroyed actor is not updated');
                assertEqual(late.art._downloadRequest, null, 'terminal write callback releases URL');
            }
        }],
        ['unit AlbumArt deduplicates until cache write completion and ignores stale art', async () => {
            const f = fixture();
            const url = 'https://example.invalid/art';
            f.art._downloadCover(url);
            for (let n = 0; n < 20 && !f.metrics.writes; n++) await f.tick();
            assertEqual(f.art._downloadRequest?.url, url, 'URL remains owned while write is pending');
            f.art._pendingCoverUrl = 'newer-track';
            await f.drain();
            assertEqual(f.metrics.shown, 0, 'old art cannot overwrite newer track');
            assertEqual(f.art._downloadRequest, null, 'write completion releases ownership');
        }],
        ['unit AlbumArt cache pruning repeats after throttle and never overlaps', async () => {
            const f = fixture();
            f.prune('/fake/cache/mpris-covers');
            f.prune('/fake/cache/mpris-covers');
            assertEqual(f.metrics.scans, 1, 'in-flight prune is deduplicated');
            await f.drain();
            f.prune('/fake/cache/mpris-covers');
            assertEqual(f.metrics.scans, 1, 'recent prune is throttled');
            f.advance();
            f.prune('/fake/cache/mpris-covers');
            await f.drain();
            assertEqual(f.metrics.scans, 2, 'cache maintenance is not once per process');
        }],
        ['unit AlbumArt prune error releases guard and incomplete scan deletes nothing', async () => {
            for (const key of ['enumerateError', 'scanError', 'partialScanError']) {
                const f = fixture({[key]: true, files: [['old', 0]]});
                f.prune('/fake/cache/mpris-covers');
                await f.drain();
                assertEqual(f.metrics.deletes, 0, 'partial/error scan is never pruned');
                f.advance();
                f.prune('/fake/cache/mpris-covers');
                await f.drain();
                assertEqual(f.metrics.scans, 2, `${key} must not wedge future maintenance`);
            }
        }],
        ['unit AlbumArt prune waits for deletes and retains newest 300 files', async () => {
            const time = Date.now() / 1000;
            const files = Array.from({length: 301}, (_, n) => [`cover-${n}`, time - n]);
            const f = fixture({files, deleteError: true});
            f.prune('/fake/cache/mpris-covers');
            for (let n = 0; n < 20 && !f.metrics.deletes; n++) await f.tick();
            f.advance();
            f.prune('/fake/cache/mpris-covers');
            assertEqual(f.metrics.scans, 1, 'pending deletion still owns prune guard');
            await f.drain();
            assertEqual(f.metrics.deletes, 1, 'only oldest excess cover is deleted');
            f.prune('/fake/cache/mpris-covers');
            await f.drain();
            assertEqual(f.metrics.scans, 2, 'delete error releases prune guard');
        }],
    ];
}
