// Live wallpaper renderer: a separate GTK4 process, so decoding, a broken file or
// a crashing driver never touch GNOME Shell. The shell clones its windows into
// the desktop, overview and lock screen backgrounds (hub.js).
//
// stdin, one JSON object per line:
//   {cmd: 'sync', volume, windows: [{id, path, kind, width, height, fit, paused, muted, poster, stale}]}
// stdout, one JSON object per line:
//   {event: 'ready', id, duration} | {event: 'loop', id} | {event: 'error', id, message}
// The process ends when stdin closes.
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import Gtk from 'gi://Gtk?version=4.0';
import cairo from 'cairo';
import System from 'system';

import {detectDistro, installHint} from './deps.js';
import {cacheDir, copyFor, gifInfo, isHardwareDecoderName, isSoftwareDecoderName} from './media.js';

const optional = async name => {
    try {
        return (await import(name)).default;
    } catch {
        return null;
    }
};
const GioUnix = await optional('gi://GioUnix?version=2.0');
const Gly = await optional('gi://Gly?version=2');
const GlyGtk4 = await optional('gi://GlyGtk4?version=2');
const GstApp = await optional('gi://GstApp?version=1.0');

const FIT = {
    'cover': Gtk.ContentFit.COVER,
    'contain': Gtk.ContentFit.CONTAIN,
    'fill': Gtk.ContentFit.FILL,
    'scale-down': Gtk.ContentFit.SCALE_DOWN,
};
const MIN_FRAME_MS = 16;
// how long an old window stays, blank, before it goes: time for the blank
// picture to reach the shell
const BLANK_MS = 250;

const send = message => print(JSON.stringify(message));

// ---------- one window per (file, size) ----------

class Surface {
    constructor(spec, volume) {
        this.id = spec.id;
        this.spec = spec;
        this.muted = spec.muted;
        this.hasAudio = volume > 0;
        this.still = false;  // keeps one picture while other windows play
        this.player = null;  // what it draws from, see sourceFor
        this._paused = spec.paused;
        this._ready = false;

        this.picture = new Gtk.Picture({content_fit: FIT[spec.fit] ?? Gtk.ContentFit.COVER, can_shrink: true});
        // One rounded corner of 1 px, so the surface is never opaque. Mutter
        // puts the top window that is opaque and as large as the monitor
        // straight on the screen, whatever its actor's opacity: with no other
        // window open the video then replaced the panels and the desktop icons.
        // Not enough alone: the hub also keeps these windows under the icons'.
        const page = new Gtk.Box({css_classes: ['aw-live-page'], overflow: Gtk.Overflow.HIDDEN});
        this.picture.hexpand = true;
        // the minimum size keeps the compositor from shrinking it to the work area
        this.picture.set_size_request(spec.width, spec.height);
        page.append(this.picture);
        this.window = new Gtk.Window({
            title: `aw-live:${spec.id}`,
            decorated: false,
            deletable: false,
            default_width: spec.width,
            default_height: spec.height,
            child: page,
            css_classes: ['aw-live'],
        });
        // it is only ever seen through the shell's clones: never take a click
        this.window.connect('realize', () => this.window.get_surface().set_input_region(new cairo.Region()));
        this.window.present();
    }

    _onFirstFrame(duration = 0) {
        if (this._ready)
            return;
        this._ready = true;
        send({event: 'ready', id: this.id, duration});
    }

    _fail(message) {
        send({event: 'error', id: this.id, message});
    }

    get paused() {
        return this._paused;
    }

    get ready() {
        return this._ready;
    }

    show(texture) {
        this.picture.paintable = texture;
        this._onFirstFrame();
    }

    setPaused(paused) {
        this._paused = paused;
        this.player?.update();
    }

    setVolume(volume, muted) {
        this.muted = muted;
        this.player?.setVolume(volume);
    }

    // to another player, in the same window
    moveTo(player) {
        const old = this.player;
        this.still = false;
        this.player = player;
        player.add(this);
        old?.remove(this);
    }

    destroy() {
        this.player?.remove(this);
        this.player = null;
        // The shell may run a close effect on what the window last showed, and
        // raise its opacity for it (Windows FX: the whole old wallpaper burst
        // apart on screen at every change). So it shows nothing first.
        this.window.child.opacity = 0;
        this.picture.paintable = null;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, BLANK_MS, () => {
            this.window.destroy();
            return GLib.SOURCE_REMOVE;
        });
    }
}

// one poster per video ever played (changed and deleted ones included): keep the
// newest, an older one is simply drawn again when its video plays
const MAX_POSTERS = 64;
// video copies of GIFs, a few MB each
const COPY_BYTES = 256 * 1024 * 1024;
const STALE_PART_S = 3600;

// newest first
function filesIn(dir) {
    const list = Gio.File.new_for_path(dir).enumerate_children(
        'standard::name,standard::size,time::modified', Gio.FileQueryInfoFlags.NONE, null);
    const found = [];
    let info;
    while ((info = list.next_file(null)) !== null) {
        found.push({
            name: info.get_name(), path: GLib.build_filenamev([dir, info.get_name()]),
            size: info.get_size(), modified: info.get_attribute_uint64('time::modified'),
        });
    }
    list.close(null);
    return found.sort((a, b) => b.modified - a.modified);
}

function prunePosters(dir) {
    for (const {path} of filesIn(dir).filter(f => f.name.endsWith('.png')).slice(MAX_POSTERS))
        GLib.unlink(path);
}

// the oldest copies go once they take too much, and what a stopped converter left
function pruneCopies(keep) {
    let total = 0;
    const now = GLib.get_real_time() / GLib.USEC_PER_SEC;
    for (const {name, path, size, modified} of filesIn(cacheDir())) {
        if (name.endsWith('.part') && now - modified > STALE_PART_S) {
            GLib.unlink(path);
        } else if (name.endsWith('.webm')) {
            total += size;
            if (total > COPY_BYTES && path !== keep)
                GLib.unlink(path);
        }
    }
}

// ---------- video copies of GIFs ----------

// A streamed GIF costs a new texture for every frame (~15% of a processor for
// 1068x600 at 10 fps): its VP9 copy costs ~2% with the video hardware (~8%
// without). One kept as textures is the cheapest to play (~1%) but holds every
// frame in memory, so a copy of it is worth it only when that is much. The GIF
// plays at once while the copy is written by another process, one at a time and
// at a low priority.
const TRANSCODER = GLib.build_filenamev([
    GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]), 'transcode.js']);
const unconverted = new Set();  // copies that failed: not tried again
let converting = false;
let transcoderProcess = null;
let transcoderInput = null;
// Decoded bytes from which a VP9 copy is worth it when hardware VP9 is
// available: frees raw RGBA frames at a ~0.5% CPU/monitor cost. Measured across
// 3 monitors on real Intel VA-API Wayland (feu + train + corps): 557 MB RSS /
// 675 MB HWM (460 MB Anon) as RGBA textures vs 158.5 MB RSS / 52 MB Anon as VP9.
const COPY_WORTH_BYTES = 64 * 1024 * 1024;

// Short silent software-decoded loop videos (<= 120 s) are cached once as VP9
// so Intel/AMD vavp9dec plays them at ~3% CPU when H.264/HEVC VA-API is absent.
const VIDEO_CACHE_MAX_S = 120;

// without it, replaying textures costs less processor than decoding the copy
const hardwareVp9 = () =>
    ['vavp9dec', 'qsvvp9dec', 'nvvp9dec'].some(name => Gst.ElementFactory.find(name)?.get_rank() > 0);

function stopTranscoder(onlyForInput = null) {
    if (onlyForInput && transcoderInput !== onlyForInput)
        return;
    const proc = transcoderProcess;
    transcoderProcess = null;
    transcoderInput = null;
    if (!proc)
        return;
    try {
        proc.send_signal(15);
    } catch {}
}

function convert(input, mode = 'gif') {
    const able = ['vp9enc', 'webmmux'].every(name => Gst.ElementFactory.find(name));
    const copy = !converting && able ? copyFor(input) : null;
    // the source still plays for a while after its copy is written
    if (!copy || unconverted.has(copy) || GLib.file_test(copy, GLib.FileTest.EXISTS))
        return;
    const failed = e => {
        unconverted.add(copy);
        printerr(`[live-wallpaper] no video copy of ${input}: ${e.message}`);
    };
    try {
        // stdout is the line to the shell
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_SILENCE});
        launcher.setenv('MALLOC_ARENA_MAX', '2', true);
        launcher.setenv('GTK_USE_PORTAL', '0', true);
        launcher.setenv('GDK_DEBUG', 'no-portals', true);
        const argv = mode === 'video'
            ? ['nice', '-n', '19', 'gjs', '-m', TRANSCODER, '--video', input, copy]
            : ['nice', '-n', '19', 'gjs', '-m', TRANSCODER, input, copy];
        const process = launcher.spawnv(argv);
        converting = true;
        transcoderProcess = process;
        transcoderInput = input;
        process.wait_check_async(null, (source, result) => {
            converting = false;
            const aborted = transcoderProcess !== process;
            if (transcoderProcess === process) {
                transcoderProcess = null;
                transcoderInput = null;
            }
            try {
                source.wait_check_finish(result);
                pruneCopies(copy);
                videos.get(`false:${input}`)?.becomes(copy);
                players.get(input)?.becomes(copy);
            } catch (e) {
                if (!aborted)
                    failed(e);
            }
            // another large GIF or software-decoded video may be waiting its turn
            for (const player of videos.values())
                player.update();
        });
    } catch (e) {
        failed(e);
    }
}

// GIFs are decoded by GStreamer, inside this process: Glycin's shared decoder
// process kept ~14 MB of every picture it had opened for as long as it lived.
// Glycin remains for animated WebP, PNG and AVIF.
const GIF_ELEMENTS = ['avdemux_gif', 'avdec_gif', 'videoconvert', 'appsink'];
const _gifSizes = new Map();

// Decoded bytes of a GIF, or null if GStreamer cannot take it (cached per path+stamp)
function gifSize(path) {
    if (GIF_ELEMENTS.some(name => !Gst.ElementFactory.find(name)) || !GstApp)
        return null;
    try {
        const stat = Gio.File.new_for_path(path).query_info(
            'time::modified,standard::size', Gio.FileQueryInfoFlags.NONE, null);
        const stamp = `${stat.get_attribute_uint64('time::modified')}:${stat.get_size()}`;
        const hit = _gifSizes.get(path);
        if (hit?.stamp === stamp)
            return hit.bytes;
        const raw = GLib.file_get_contents(path)[1];
        const info = gifInfo(raw);
        const bytes = info && info.width * info.height * 4 * Math.max(1, info.frames);
        if (_gifSizes.size >= 256)
            _gifSizes.clear();
        _gifSizes.set(path, {stamp, bytes});
        if (raw.length >= 8 * 1024 * 1024)
            collectSoon();
        return bytes;
    } catch {
        return null;
    }
}

// How a file is played: 'stream' (a GStreamer pipeline that plays as it
// decodes: videos and the copies of GIFs) or 'textures' (decoded once, then
// replayed). A GIF without a copy is kept as textures while all animations fit
// in CACHE_BYTES: GTK uploads each texture once, against ~10 ms of processor
// for every frame of a pipeline.
function planFor({kind, path}, volume = 0) {
    // a window of the same file joins the ones already playing it
    if (kind === 'video') {
        if (volume === 0 && hardwareVp9()) {
            const copy = copyFor(path);
            if (copy && !unconverted.has(copy) &&
                (videos.has(`false:${copy}`) || GLib.file_test(copy, GLib.FileTest.EXISTS)))
                return {how: 'stream', copy};
        }
        return {how: 'stream'};
    }
    if (videos.has(`false:${path}`))
        return {how: 'stream'};
    if (players.has(path))
        return {how: 'textures'};
    const copy = copyFor(path);
    if (copy && videos.has(`false:${copy}`))
        return {how: 'stream', copy};
    const made = copy !== null && GLib.file_test(copy, GLib.FileTest.EXISTS);
    const played = made ? {how: 'stream', copy} : {how: 'stream'};
    const bytes = gifSize(path);
    if (bytes === null)
        return made ? played : {how: 'textures'};
    // what a wallpaper being replaced holds is free in a moment
    const leaving = [...players.values()]
        .filter(p => p._frames && [...p.surfaces].every(s => s.spec.stale))
        .reduce((sum, p) => sum + p._kept, 0);
    // a copy made earlier is played only where it is worth it (see above)
    const fits = bytes <= CACHE_BYTES - cachedBytes + leaving;
    return fits && !(made && bytes >= COPY_WORTH_BYTES && hardwareVp9())
        ? {how: 'textures', gif: bytes}
        : played;
}

// the player a window draws from
function sourceFor(spec, volume) {
    const {how, copy, gif} = planFor(spec, volume);
    if (how === 'stream')
        return videoPlayer(copy ?? spec.path, volume, spec.kind !== 'video' && !copy);
    let player = players.get(spec.path);
    if (!player)
        players.set(spec.path, player = new TexturePlayer(spec.path, gif));
    return player;
}

// ---------- players ----------

// What windows draw from. The player of a GIF hands them over to the player of
// its video copy, once that one has a picture.
class Source {
    constructor(path) {
        this.path = path;
        this.surfaces = new Set();
        this._next = null;
    }

    // it gets ready now and takes over where the GIF starts again
    becomes(copy) {
        this._next ??= videoPlayer(copy, 0, false);
    }

    _handOver() {
        const next = this._next;
        this._next = null;
        for (const surface of [...this.surfaces])
            surface.moveTo(next);  // the last one closes this player
        collectSoon();
    }

    _dropNext() {
        if (this._next && !this._next.surfaces.size)
            this._next.close();
        this._next = null;
    }
}

// While a pipeline is being set up its own thread holds the sink's lock and
// waits for the main one (gtk4paintablesink makes its parts there): changing
// the volume, asking or stopping it from here then hangs the process for good.
// So it is left alone until it has prerolled, or, to be stopped, for this long.
// (long: under load a preroll takes seconds, and stopping too early hangs)
const SETUP_MS = 30000;

// One pipeline per file: the windows of all monitor sizes draw the same
// paintable, so a video is decoded once however many screens show it.
const videos = new Map();

function videoPlayer(path, volume, gif) {
    const key = `${volume > 0}:${path}`;
    let player = videos.get(key);
    if (!player)
        videos.set(key, player = new VideoPlayer(key, path, volume, gif));
    return player;
}

class VideoPlayer extends Source {
    constructor(key, path, volume, gif) {
        super(path);
        this.key = key;
        this._gif = gif;
        this.hasAudio = volume > 0;
        this._volume = volume;
        this._pipe = null;
        this._paintable = null;
        this._prerolled = false;
        this._duration = null;  // seconds, once there is a picture
        this._error = null;
        this._posterId = 0;
        this._closed = false;
        this._stopId = 0;

        const sink = Gst.ElementFactory.make('gtk4paintablesink', null);
        const pipe = Gst.ElementFactory.make('playbin3', null) ?? Gst.ElementFactory.make('playbin', null);
        if (!sink || !pipe) {
            this._error = `GStreamer is missing gtk4paintablesink or playbin (${installHint(detectDistro(), 'gtk4_sink')})`;
            return;
        }
        this._sink = sink;
        this._paintable = sink.paintable;
        let videoSink = sink;
        if (this._paintable.gl_context) {
            const gl = Gst.ElementFactory.make('glsinkbin', null);
            if (gl) {
                gl.set_property('sink', sink);
                videoSink = gl;
            }
        }
        pipe.video_sink = videoSink;
        // no audio branch at all while muted: nothing decoded, no stream in the mixer
        Gst.util_set_object_arg(pipe, 'flags', this.hasAudio ? 'video+audio+soft-volume' : 'video');
        if (this.hasAudio) {
            pipe.volume = volume / 100;
            pipe.mute = true;  // until update() knows who listens
        }
        pipe.uri = GLib.filename_to_uri(path, null);
        this._pipe = pipe;

        this._bus = pipe.get_bus();
        this._bus.add_signal_watch();
        this._busId = this._bus.connect('message', (_bus, message) => this._onMessage(message));
        this._frameId = this._paintable.connect('invalidate-contents', () => this._onFrame());
        pipe.set_state(Gst.State.PAUSED);
    }

    add(surface) {
        this.surfaces.add(surface);
        if (this._error) {
            surface._fail(this._error);
            return;
        }
        // without a picture yet, a window keeps the one it has
        if (this._duration !== null || !surface.picture.paintable)
            surface.picture.paintable = this._paintable;
        if (this._duration !== null)
            surface._onFirstFrame(this._duration);
        this.update();
    }

    remove(surface) {
        this.surfaces.delete(surface);
        if (this.surfaces.size)
            this.update();
        else
            this.close();
    }

    close() {
        if (videos.get(this.key) === this)
            videos.delete(this.key);
        stopTranscoder(this.path);
        this._dropNext();
        if (this._posterId) {
            GLib.source_remove(this._posterId);
            this._posterId = 0;
        }
        if (!this._pipe || this._closed)
            return;
        this._closed = true;
        this._paintable.disconnect(this._frameId);
        if (this._prerolled || this._error) {
            this._stop();
            return;
        }
        this._stopId = GLib.timeout_add(GLib.PRIORITY_LOW, SETUP_MS, () => {
            this._stopId = 0;
            this._stop();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stop() {
        if (this._stopId) {
            GLib.source_remove(this._stopId);
            this._stopId = 0;
        }
        this._bus?.disconnect(this._busId);
        this._bus?.remove_signal_watch();
        this._pipe?.set_state(Gst.State.NULL);
        this._pipe = null;
        this._sink = null;
        this._paintable = null;
        this._bus = null;
        collectSoon();
    }

    setVolume(volume) {
        this._volume = volume;
        this.update();
    }

    // It plays while any of its windows does. A paused window next to a playing
    // one is given the current picture to keep, so it is not redrawn.
    update() {
        if (!this._pipe || this._error)
            return;
        const surfaces = [...this.surfaces];
        const playing = surfaces.some(s => !s.paused);
        for (const surface of surfaces) {
            const still = playing && surface.paused && surface.ready && this._duration !== null;
            if (still !== surface.still) {
                surface.still = still;
                surface.picture.paintable = still ? this._paintable.get_current_image() : this._paintable;
            }
        }
        if (this.hasAudio && this._prerolled) {
            this._pipe.volume = this._volume / 100;
            this._pipe.mute = surfaces.every(s => s.muted);
        }
        if (this._prerolled)
            this._pipe.set_state(playing ? Gst.State.PLAYING : Gst.State.PAUSED);
        // not while paused: on battery the converter would be the only thing running
        if (playing) {
            if (this._gif)
                convert(this.path, 'gif');
            else if (this._shouldCacheVideo())
                convert(this.path, 'video');
        }
    }

    _usesSoftwareDecoder() {
        if (!this._pipe || !this._prerolled)
            return false;
        let sawSw = false;
        let sawHw = false;
        try {
            const iter = this._pipe.iterate_recurse();
            for (;;) {
                const [res, elem] = iter.next();
                if (res === Gst.IteratorResult.OK) {
                    const name = elem?.get_factory?.()?.get_name?.();
                    if (isHardwareDecoderName(name))
                        sawHw = true;
                    else if (isSoftwareDecoderName(name))
                        sawSw = true;
                } else if (res === Gst.IteratorResult.RESYNC) {
                    iter.resync();
                } else {
                    break;
                }
            }
        } catch {}
        return sawSw && !sawHw;
    }

    _shouldCacheVideo() {
        return !this._gif && !this.hasAudio && this._prerolled &&
            this._duration > 0 && this._duration <= VIDEO_CACHE_MAX_S &&
            hardwareVp9() && !this.path.startsWith(`${cacheDir()}/`) &&
            this._usesSoftwareDecoder();
    }

    _onMessage(message) {
        const type = message.type;
        if (this._closed) {
            // set up at last: safe to stop now
            if (type === Gst.MessageType.ASYNC_DONE)
                this._stop();
        } else if (type === Gst.MessageType.ASYNC_DONE && !this._prerolled) {
            this._prerolled = true;
            this._onFrame();
            // a segment seek ends each pass with SEGMENT_DONE instead of EOS:
            // the next one is queued without flushing, so the loop has no gap
            this._seek(Gst.SeekFlags.FLUSH);
            this.update();
        } else if (type === Gst.MessageType.SEGMENT_DONE) {
            this._looped();
            if (this._next?.hasPicture)
                this._handOver();
            else
                this._seek(0);
        } else if (type === Gst.MessageType.EOS) {
            // a GIF of one picture ends at once: starting it over would spin
            if (this._gif && this._shown() <= 1)
                return;
            this._looped();
            if (this._next?.hasPicture)
                this._handOver();
            else
                this._seek(Gst.SeekFlags.FLUSH);
        } else if (type === Gst.MessageType.ERROR) {
            const [error] = message.parse_error();
            this._error = error.message;
            // otherwise close() stops it, later
            if (this._prerolled)
                this._pipe.set_state(Gst.State.NULL);
            // in the cache and not what a window asked for: the copy of a GIF
            if (this.path.startsWith(`${cacheDir()}/`) && [...this.surfaces].every(s => s.spec.path !== this.path)) {
                this._backToGif();
                return;
            }
            for (const surface of this.surfaces)
                surface._fail(this._error);
        }
    }

    // a copy that does not play: its windows return to the GIF, and no new copy
    // is made now, which could fail the same way for ever
    _backToGif() {
        printerr(`[live-wallpaper] video copy does not play: ${this._error}`);
        GLib.unlink(this.path);
        unconverted.add(this.path);
        videos.delete(this.key);
        for (const surface of [...this.surfaces])
            surface.moveTo(sourceFor(surface.spec, 0));
    }

    get hasPicture() {
        return this._duration !== null && !this._error;
    }

    _looped() {
        for (const surface of this.surfaces)
            send({event: 'loop', id: surface.id});
    }

    // frames since the last flush
    _shown() {
        const {stats} = this._sink;
        return stats.get_uint64('rendered')[1] + stats.get_uint64('dropped')[1];
    }

    _seek(flags) {
        // the GIF demuxer cannot loop a segment: past the first pass it ended
        // one every few milliseconds without a new frame. It loops at EOS.
        this._pipe.seek(1.0, Gst.Format.TIME, this._gif ? flags : flags | Gst.SeekFlags.SEGMENT,
            Gst.SeekType.SET, 0, Gst.SeekType.NONE, 0);
    }

    _onFrame() {
        if (!this._prerolled || this._duration !== null || this._paintable.get_intrinsic_width() <= 0)
            return;
        const [ok, ns] = this._pipe.query_duration(Gst.Format.TIME);
        this._duration = ok ? ns / Gst.SECOND : 0;
        for (const surface of this.surfaces) {
            surface.picture.paintable = this._paintable;
            surface._onFirstFrame(this._duration);
        }
        this.update();
        const poster = [...this.surfaces][0]?.spec.poster;
        if (poster && !GLib.file_test(poster, GLib.FileTest.EXISTS)) {
            this._posterId = GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
                this._posterId = 0;
                this._writePoster(poster);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _writePoster(path) {
        try {
            const width = this._paintable.get_intrinsic_width();
            const height = this._paintable.get_intrinsic_height();
            const snapshot = Gtk.Snapshot.new();
            this._paintable.snapshot(snapshot, width, height);
            const [{window}] = this.surfaces;
            const texture = window.get_renderer().render_texture(snapshot.to_node(), null);
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
            texture.save_to_png(`${path}.tmp`);
            GLib.rename(`${path}.tmp`, path);
            prunePosters(GLib.path_get_dirname(path));
        } catch (e) {
            printerr(`[live-wallpaper] no poster for ${this.path}: ${e.message}`);
        }
    }
}

// Animations replayed from textures, one player per file, shared by the windows
// of all monitor sizes. A GIF comes here only if it fits (see planFor) and has
// no video copy yet; a big one gets a copy made and is handed over to it. The
// others are decoded by Glycin in its own sandbox: the frames of the first pass
// are kept while all animations together fit in CACHE_BYTES, and the decoder is
// then let go; a longer one is decoded as it plays.
// Kept at 160 MB (not 512 MB): raw RGBA frames double in RSS once uploaded by
// GTK4, so 512 MB of cached GIFs across 3 monitors pushed renderer RSS to 800-957 MB.
const CACHE_BYTES = 160 * 1024 * 1024;
let cachedBytes = 0;
// a dropped frame is freed only when its JS wrapper is collected, and GJS does
// not know how large it is: left alone, gigabytes pile up
const GC_BYTES = 64 * 1024 * 1024;
const DECODE_STALL_US = 10 * 1000 * 1000;
const players = new Map();

class TexturePlayer extends Source {
    constructor(path, gifBytes) {
        super(path);
        this._worthCopy = gifBytes >= COPY_WORTH_BYTES && hardwareVp9();
        this._current = null;
        this._error = null;
        this._cancellable = new Gio.Cancellable();
        this._timerId = 0;
        this._busy = false;
        this._still = false;
        this._image = null;
        this._frames = [];  // [texture, delay ms]; null once they are too large
        this._kept = 0;     // bytes in _frames
        this._at = -1;      // the next one of _frames, once they are all there
        this._loose = 0;    // bytes dropped since the last collection
        this._lag = 0;      // ms the frame shown took to decode
        this._pipe = null;  // the GIF being decoded
        this._gifSink = null;
        this._gifBus = null;
        this._gifHeard = 0;
        this._gifPaused = false;
        this._pullId = 0;
        if (gifBytes !== null && gifBytes !== undefined) {
            if (gifBytes <= 0) {
                this._error = 'no picture in this file';
                return;
            }
            // Keep the estimate for this stamp, not a later file at the same path.
            this._gifEstimate = _gifSizes.get(path);
            this._readGif();
            // all of it is reserved at once, so the next file is planned right
            this._kept = gifBytes;
            this._decodedBytes = 0;
            cachedBytes += gifBytes;
            return;
        }
        if (!Gly || !GlyGtk4) {
            this._error = `Glycin is not installed (${installHint(detectDistro(), 'glycin')})`;
            return;
        }
        this._once = new Gly.FrameRequest();
        this._once.set_loop_animation(false);
        const loader = new Gly.Loader({file: Gio.File.new_for_path(path)});
        loader.load_async(this._cancellable, (source, result) => {
            try {
                this._image = source.load_finish(result);
                this.update();
            } catch (e) {
                this._fail(e);
            }
        });
    }

    add(surface) {
        this.surfaces.add(surface);
        if (this._current)
            surface.show(this._current);
        if (this._error)
            surface._fail(this._error);
        this.update();
    }

    remove(surface) {
        if (!this.surfaces.delete(surface))
            return;
        if (this.surfaces.size) {
            this.update();
            return;
        }
        const hadFrames = this._kept > 0 || this._current !== null;
        stopTranscoder(this.path);
        this._dropNext();
        this._cancellable.cancel();
        this._stopTimer();
        this._closeGif();
        if (this._frames)
            cachedBytes -= this._kept;
        this._image = this._frames = this._current = null;
        players.delete(this.path);
        // drop freed Gdk.MemoryTexture wrappers promptly instead of keeping
        // hundreds of MB of dead frames around until the next idle GC
        if (hadFrames)
            collectSoon();
    }

    setVolume() {}  // silent

    // once a pass: a ready copy takes over, or a big GIF gets one made
    _copyTakesOver() {
        if (this._next?.hasPicture) {
            this._handOver();
            return true;
        }
        // not while paused: on battery the converter would be the only thing running
        if (this._worthCopy && [...this.surfaces].some(s => !s.paused))
            convert(this.path);
        return false;
    }

    // every frame at once: a GIF that fits takes well under a second. If all
    // surfaces are paused (e.g. desktop covered, battery, or lock-still), stop
    // after frame 1 so we do not waste CPU and RAM decoding hidden frames;
    // update() resumes decoding when a surface wants playback.
    _readGif() {
        this._pipe = Gst.parse_launch('filesrc name=file ! avdemux_gif ! avdec_gif ! videoconvert ! ' +
            'video/x-raw,format=RGBA ! appsink name=frames sync=false max-buffers=2 enable-last-sample=false');
        this._pipe.get_by_name('file').location = this.path;
        this._gifSink = this._pipe.get_by_name('frames');
        this._gifBus = this._pipe.get_bus();
        this._gifPaused = false;
        this._pipe.set_state(Gst.State.PLAYING);
        this._startGifPull();
    }

    _startGifPull() {
        if (this._pullId || !this._pipe || !this._gifSink)
            return;
        // the sink's signals come from a streaming thread, where JS cannot run;
        // pull ready frames in a small time-bounded batch per 12 ms tick instead
        // of spinning a 1 ms (1000 Hz) polling timer.
        this._gifHeard = GLib.get_monotonic_time();
        const pullId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 12, () => {
            if (this._pullId !== pullId)
                return GLib.SOURCE_REMOVE;
            if (this._frames.length >= 1 && !this._wanted()) {
                this._pauseGif();
                return GLib.SOURCE_REMOVE;
            }
            const deadline = GLib.get_monotonic_time() + 8000;
            let pulled = 0;
            while (pulled < 6 && GLib.get_monotonic_time() < deadline) {
                const sample = this._gifSink.try_pull_sample(0);
                if (!sample)
                    break;
                this._gifHeard = GLib.get_monotonic_time();
                if (!this._addGifFrame(sample)) {
                    // The decoded animation did not fit. Use the same streaming
                    // player as planFor() does for oversized GIFs.
                    this._pullId = 0;
                    this._closeGif();
                    this._next ??= videoPlayer(this.path, 0, true);
                    this._handOver();
                    return GLib.SOURCE_REMOVE;
                }
                pulled++;
                if (this._frames.length >= 1 && !this._wanted()) {
                    this._pauseGif();
                    return GLib.SOURCE_REMOVE;
                }
            }
            if (pulled > 0)
                return GLib.SOURCE_CONTINUE;
            const error = this._gifBus.pop_filtered(Gst.MessageType.ERROR);
            // neither an end nor an error: never poll for ever
            if (!error && !this._gifSink.is_eos() && GLib.get_monotonic_time() - this._gifHeard < DECODE_STALL_US)
                return GLib.SOURCE_CONTINUE;
            this._pullId = 0;
            this._closeGif();
            // EOS, error or stall: no more frames can consume the reservation.
            cachedBytes -= this._kept - this._decodedBytes;
            this._kept = this._decodedBytes;
            if (this._frames.length)
                this._replay();
            else
                this._fail(error ? error.parse_error()[0] : new Error('no picture in this file'));
            return GLib.SOURCE_REMOVE;
        });
        this._pullId = pullId;
    }

    _pauseGif() {
        this._pullId = 0;
        if (!this._pipe || this._gifPaused)
            return;
        this._gifPaused = true;
        this._pipe.set_state(Gst.State.PAUSED);
    }

    _resumeGif() {
        if (!this._pipe || !this._gifPaused)
            return;
        this._gifPaused = false;
        this._pipe.set_state(Gst.State.PLAYING);
        this._startGifPull();
    }

    _addGifFrame(sample) {
        const size = sample.get_caps().get_structure(0);
        const [, width] = size.get_int('width');
        const [, height] = size.get_int('height');
        const buffer = sample.get_buffer();
        const bytes = buffer.get_size();
        // Decoded row padding can exceed the tight GIF reservation. Release
        // only our share before copying a frame that would overflow the cache.
        const decoded = (this._decodedBytes ?? 0) + bytes;
        const extra = Math.max(0, decoded - this._kept);
        if (extra && cachedBytes + extra > CACHE_BYTES) {
            // Only an animation too large on its own must stream on reopen.
            // Other players may have freed their share by then.
            if (decoded > CACHE_BYTES && this._gifEstimate)
                this._gifEstimate.bytes = decoded;
            cachedBytes -= this._kept;
            this._frames.length = 0;
            this._kept = this._decodedBytes = 0;
            this._drop(decoded - bytes);
            return false;
        }
        const texture = Gdk.MemoryTexture.new(width, height, Gdk.MemoryFormat.R8G8B8A8,
            new GLib.Bytes(buffer.extract_dup(0, bytes)), bytes / height);
        // extract_dup() leaves a temporary JS Uint8Array of `bytes` each frame;
        // account for it so GC reclaims copies instead of doubling peak RSS.
        this._drop(bytes);
        const ms = buffer.duration / Gst.MSECOND;
        this._decodedBytes = decoded;
        cachedBytes += extra;
        this._kept += extra;
        this._frames.push([texture, ms > 0 && ms < 3600000 ? ms : 100]);
        if (this._frames.length > 1)
            return true;
        // the first picture shows while the rest is read
        this._current = texture;
        for (const surface of this.surfaces)
            surface.show(texture);
        return true;
    }

    _closeGif() {
        if (this._pullId) {
            GLib.source_remove(this._pullId);
            this._pullId = 0;
        }
        this._pipe?.set_state(Gst.State.NULL);
        this._pipe = null;
        this._gifSink = null;
        this._gifBus = null;
        this._gifPaused = false;
    }

    // it runs while a window plays, or has no picture yet
    _wanted() {
        return [...this.surfaces].some(s => !s.paused || !s.ready);
    }

    update() {
        if (!this._wanted()) {
            this._stopTimer();
            if (this._pipe && this._frames?.length >= 1) {
                if (this._pullId) {
                    GLib.source_remove(this._pullId);
                    this._pullId = 0;
                }
                this._pauseGif();
            }
            return;
        }
        if (this._pipe && this._gifPaused) {
            this._resumeGif();
            return;
        }
        if (this._timerId || this._busy || this._still || this._error)
            return;
        if (this._at >= 0) {
            if (this._at === 0 && this._copyTakesOver())
                return;
            const [texture, delay] = this._frames[this._at];
            this._at = (this._at + 1) % this._frames.length;
            this._show(texture, delay);
        } else if (this._image) {
            this._decode();
        }
    }

    _decode() {
        const firstPass = this._frames !== null;
        const asked = GLib.get_monotonic_time();
        const done = (image, result) => {
            this._busy = false;
            if (this._cancellable.is_cancelled())
                return;
            try {
                const frame = firstPass
                    ? image.get_specific_frame_finish(result)
                    : image.next_frame_finish(result);
                // not the first one: that wait is the decoder starting
                this._lag = this._current ? (GLib.get_monotonic_time() - asked) / 1000 : 0;
                this._take(frame);
            } catch (e) {
                if (firstPass && this._frames?.length && e.matches?.(Gly.LoaderError, Gly.LoaderError.NO_MORE_FRAMES))
                    this._replay();
                else
                    this._fail(e);
            }
        };
        this._busy = true;
        if (firstPass)
            this._image.get_specific_frame_async(this._once, this._cancellable, done);
        else
            this._image.next_frame_async(this._cancellable, done);
    }

    _take(frame) {
        const texture = GlyGtk4.frame_get_texture(frame);
        const bytes = texture.get_width() * texture.get_height() * 4;
        let delay = frame.get_delay() / 1000;
        // a picture with one frame says so by having no delay
        this._still = !this._current && delay <= 0;
        if (delay <= 0)
            delay = 100;
        if (this._frames) {
            this._frames.push([texture, delay]);
            this._kept += bytes;
            cachedBytes += bytes;
            // the one still growing gives up: the short ones are done first
            if (cachedBytes > CACHE_BYTES) {
                cachedBytes -= this._kept;
                this._frames = null;
                this._drop(this._kept);
            }
        } else {
            this._drop(bytes);
        }
        this._show(texture, delay);
    }

    _drop(bytes) {
        this._loose += bytes;
        if (this._loose >= GC_BYTES) {
            this._loose = 0;
            System.gc();
        }
    }

    // every frame is here: the decoder and its process are not needed any more
    _replay() {
        this._still = this._frames.length === 1;
        this._at = 0;
        this._lag = 0;
        this._image = null;
        System.gc();
        this.update();
    }

    _show(texture, delay) {
        this._current = texture;
        for (const surface of this.surfaces) {
            if (!surface.paused || !surface.ready)
                surface.show(texture);
        }
        if (!this._still && this._wanted())
            this._schedule(delay);
    }

    _fail(error) {
        if (this._cancellable.is_cancelled())
            return;
        this._error = error.message;
        this._stopTimer();
        for (const surface of this.surfaces)
            surface._fail(this._error);
    }

    _schedule(delayMs) {
        // the next frame appears once it is decoded: ask that much earlier, or a
        // long animation plays slower than its file says
        const wait = Math.max(MIN_FRAME_MS, delayMs) - this._lag;
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, Math.round(wait)), () => {
            this._timerId = 0;
            this.update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopTimer() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
    }
}

// ---------- control ----------

const surfaces = new Map();
let collectId = 0;

// a closed pipeline frees its frames only once its JS wrappers are collected,
// and a process this idle would rarely get to it by itself
function collectSoon() {
    collectId ||= GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
        collectId = 0;
        System.gc();
        return GLib.SOURCE_REMOVE;
    });
}

function sync({windows = [], volume = 0}) {
    const wanted = new Set(windows.map(w => w.id));
    for (const [id, surface] of surfaces) {
        if (!wanted.has(id)) {
            surface.destroy();
            surfaces.delete(id);
            collectSoon();
        }
    }
    // before anything new is planned
    for (const spec of windows) {
        const surface = surfaces.get(spec.id);
        if (surface)
            surface.spec = spec;
    }
    for (const spec of windows) {
        let surface = surfaces.get(spec.id);
        const level = spec.kind === 'video' ? volume : 0;
        try {
            // an audio branch can only be added or removed by a new pipeline:
            // the same window keeps its picture until that one has its own
            if (surface && surface.hasAudio !== level > 0) {
                surface.hasAudio = level > 0;
                surface.picture.paintable = surface.picture.paintable?.get_current_image() ?? null;
                surface.moveTo(sourceFor(spec, level));
            }
            if (!surface) {
                const player = sourceFor(spec, level);
                surfaces.set(spec.id, surface = new Surface(spec, level));
                surface.moveTo(player);
                continue;
            }
            surface.setVolume(level, spec.muted);
            surface.setPaused(spec.paused);
        } catch (e) {
            send({event: 'error', id: spec.id, message: e.message});
        }
    }
}

// Each command is the whole state: of those queued while this process was busy
// or starting, only the last is applied, not a pipeline opened for every one.
let latest = null;
let applyId = 0;

function queueSync(message) {
    latest = message;
    // below the reading of the next line, above the redraw
    applyId ||= GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
        applyId = 0;
        sync(latest);
        return GLib.SOURCE_REMOVE;
    });
}

// Connect to Mutter's single-use WAYLAND_SOCKET before Gst.init() can spawn
// gst-plugin-scanner: otherwise the scanner inherits WAYLAND_SOCKET and
// deadlocks probing Wayland/GL plugins whenever the GStreamer registry rebuilds.
Gtk.init();
GLib.unsetenv('WAYLAND_SOCKET');
Gst.init(null);

const css = new Gtk.CssProvider();
css.load_from_string('window.aw-live { background: transparent; }' +
    '.aw-live-page { background: black; border-radius: 0 0 1px 0; }');
// Above the user's gtk.css: a theme copy there paints `.background`, and this
// suite's square corners set `* { border-radius: 0; }`. Either one made the
// surface opaque again, and a click on the desktop flashed the bare video.
Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
    Gtk.STYLE_PROVIDER_PRIORITY_USER + 1);

const loop = new GLib.MainLoop(null, false);
const InputStream = GioUnix?.InputStream ?? Gio.UnixInputStream;
const input = new Gio.DataInputStream({base_stream: new InputStream({fd: 0, close_fd: false})});

const read = () => input.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
    let line = null;
    try {
        [line] = stream.read_line_finish_utf8(result);
    } catch (e) {
        printerr(`[live-wallpaper] ${e.message}`);
    }
    if (line === null) {
        // the windows are blanked and closed (Surface.destroy), then we leave
        stopTranscoder();
        if (applyId)
            GLib.source_remove(applyId);
        for (const surface of surfaces.values())
            surface.destroy();
        surfaces.clear();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, BLANK_MS + 50, () => {
            loop.quit();
            return GLib.SOURCE_REMOVE;
        });
        return;
    }
    try {
        const message = JSON.parse(line);
        if (message.cmd === 'sync')
            queueSync(message);
    } catch (e) {
        printerr(`[live-wallpaper] bad command: ${e.message}`);
    }
    read();
});
read();
loop.run();
