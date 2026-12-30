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

import {gifInfo} from './media.js';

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

const send = message => print(JSON.stringify(message));

// ---------- one window per (file, size) ----------

class Surface {
    constructor(spec, volume) {
        this.id = spec.id;
        this.spec = spec;
        this._volume = volume;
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

    setPaused(paused) {
        this._paused = paused;
    }

    setVolume(volume) {
        this._volume = volume;
    }

    destroy() {
        this.window.destroy();
    }
}

// one poster per video ever played (changed and deleted ones included): keep the
// newest, an older one is simply drawn again when its video plays
const MAX_POSTERS = 64;

function prunePosters(dir) {
    const list = Gio.File.new_for_path(dir).enumerate_children(
        'standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
    const found = [];
    let info;
    while ((info = list.next_file(null)) !== null) {
        if (info.get_name().endsWith('.png'))
            found.push([info.get_attribute_uint64('time::modified'), info.get_name()]);
    }
    list.close(null);
    for (const [, name] of found.sort((a, b) => b[0] - a[0]).slice(MAX_POSTERS))
        GLib.unlink(GLib.build_filenamev([dir, name]));
}

// GIFs are decoded by GStreamer, inside this process: Glycin's shared decoder
// process kept ~14 MB of every picture it had opened for as long as it lived.
// Glycin remains for animated WebP, PNG and AVIF.
const GIF_ELEMENTS = ['avdemux_gif', 'avdec_gif', 'videoconvert', 'appsink'];

// Decoded bytes of a GIF, or null if GStreamer cannot take it
function gifSize(path) {
    if (GIF_ELEMENTS.some(name => !Gst.ElementFactory.find(name)) || !GstApp)
        return null;
    try {
        const info = gifInfo(GLib.file_get_contents(path)[1]);
        return info && info.width * info.height * 4 * Math.max(1, info.frames);
    } catch {
        return null;
    }
}

// How a window is fed: 'stream' (a GStreamer pipeline that plays as it decodes),
// 'textures' (decoded once, then replayed). A GIF is kept as textures while all
// animations fit in CACHE_BYTES: GTK uploads each texture once, against ~10 ms
// of processor for every frame of a pipeline.
function planFor({kind, path}) {
    if (kind === 'video' || videos.has(`false:${path}`))
        return {how: 'stream'};
    if (players.has(path))
        return {how: 'textures'};
    const bytes = gifSize(path);
    if (bytes === null)
        return {how: 'textures'};
    // what a wallpaper being replaced holds is free in a moment
    const leaving = [...players.values()]
        .filter(p => p._frames && [...p.surfaces].every(s => s.spec.stale))
        .reduce((sum, p) => sum + p._kept, 0);
    return bytes <= CACHE_BYTES - cachedBytes + leaving ? {how: 'textures', gif: bytes} : {how: 'stream'};
}

// One pipeline per file: the windows of all monitor sizes draw the same
// paintable, so a video is decoded once however many screens show it.
const videos = new Map();

class VideoPlayer {
    constructor(key, path, volume, gif) {
        this.key = key;
        this.path = path;
        this.surfaces = new Set();
        this._gif = gif;
        this.hasAudio = volume > 0;
        this._volume = volume;
        this._pipe = null;
        this._paintable = null;
        this._prerolled = false;
        this._duration = null;  // seconds, once there is a picture
        this._error = null;
        this._posterId = 0;

        const sink = Gst.ElementFactory.make('gtk4paintablesink', null);
        const pipe = Gst.ElementFactory.make('playbin3', null) ?? Gst.ElementFactory.make('playbin', null);
        if (!sink || !pipe) {
            this._error = 'GStreamer is missing gtk4paintablesink or playbin (install gstreamer1-plugin-gtk4)';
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
        surface.picture.paintable = this._paintable;
        if (this._duration !== null)
            surface._onFirstFrame(this._duration);
        this.update();
    }

    remove(surface) {
        this.surfaces.delete(surface);
        if (this.surfaces.size) {
            this.update();
            return;
        }
        videos.delete(this.key);
        if (this._posterId) {
            GLib.source_remove(this._posterId);
            this._posterId = 0;
        }
        if (this._pipe) {
            this._paintable.disconnect(this._frameId);
            this._bus.disconnect(this._busId);
            this._bus.remove_signal_watch();
            this._pipe.set_state(Gst.State.NULL);
            this._pipe = null;
        }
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
            const still = playing && surface.paused && surface.ready;
            if (still !== surface.still) {
                surface.still = still;
                surface.picture.paintable = still ? this._paintable.get_current_image() : this._paintable;
            }
        }
        if (this.hasAudio) {
            this._pipe.volume = this._volume / 100;
            this._pipe.mute = surfaces.every(s => s.muted);
        }
        if (this._prerolled)
            this._pipe.set_state(playing ? Gst.State.PLAYING : Gst.State.PAUSED);
    }

    _onMessage(message) {
        const type = message.type;
        if (type === Gst.MessageType.ASYNC_DONE && !this._prerolled) {
            this._prerolled = true;
            // a segment seek ends each pass with SEGMENT_DONE instead of EOS:
            // the next one is queued without flushing, so the loop has no gap
            this._seek(Gst.SeekFlags.FLUSH);
            this.update();
        } else if (type === Gst.MessageType.SEGMENT_DONE) {
            this._seek(0);
            this._looped();
        } else if (type === Gst.MessageType.EOS) {
            // a GIF of one picture ends at once: starting it over would spin
            if (this._gif && this._shown() <= 1)
                return;
            this._seek(Gst.SeekFlags.FLUSH);
            this._looped();
        } else if (type === Gst.MessageType.ERROR) {
            const [error] = message.parse_error();
            this._error = error.message;
            for (const surface of this.surfaces)
                surface._fail(this._error);
            this._pipe.set_state(Gst.State.NULL);
        }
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
        if (this._duration !== null || this._paintable.get_intrinsic_width() <= 0)
            return;
        const [ok, ns] = this._pipe.query_duration(Gst.Format.TIME);
        this._duration = ok ? ns / Gst.SECOND : 0;
        for (const surface of this.surfaces)
            surface._onFirstFrame(this._duration);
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

class VideoSurface extends Surface {
    constructor(spec, volume) {
        super(spec, volume);
        this.muted = spec.muted;
        this.still = false;
        this.hasAudio = volume > 0;
        this._player = null;
        const key = `${this.hasAudio}:${spec.path}`;
        let player = videos.get(key);
        if (!player)
            videos.set(key, player = new VideoPlayer(key, spec.path, volume, spec.kind !== 'video'));
        this._player = player;
        player.add(this);
    }

    setPaused(paused) {
        super.setPaused(paused);
        this._player?.update();
    }

    setVolume(volume, muted) {
        super.setVolume(volume);
        this.muted = muted;
        this._player?.setVolume(volume);
    }

    destroy() {
        this._player?.remove(this);
        this._player = null;
        super.destroy();
    }
}

// Animations replayed from textures, one player per file, shared by the windows
// of all monitor sizes. A GIF comes here only if it fits (see planFor). The
// others are decoded by Glycin in its own sandbox: the frames of the first pass
// are kept while all animations together fit in CACHE_BYTES, and the decoder is
// then let go; a longer one is decoded as it plays.
const CACHE_BYTES = 512 * 1024 * 1024;
let cachedBytes = 0;
// a dropped frame is freed only when its JS wrapper is collected, and GJS does
// not know how large it is: left alone, gigabytes pile up
const GC_BYTES = 64 * 1024 * 1024;
const DECODE_STALL_US = 10 * 1000 * 1000;
const players = new Map();

class Player {
    constructor(path, gifBytes) {
        this.path = path;
        this.surfaces = new Set();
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
        this._pullId = 0;
        if (gifBytes) {
            this._readGif();
            // all of it is reserved at once, so the next file is planned right
            this._kept = gifBytes;
            cachedBytes += gifBytes;
            return;
        }
        if (!Gly || !GlyGtk4) {
            this._error = 'Glycin is not installed (libglycin-gtk4)';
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
        this.surfaces.delete(surface);
        if (this.surfaces.size) {
            this.update();
            return;
        }
        this._cancellable.cancel();
        this._stopTimer();
        this._closeGif();
        if (this._frames)
            cachedBytes -= this._kept;
        this._image = this._frames = this._current = null;
        players.delete(this.path);
    }

    // every frame at once: a GIF that fits takes well under a second
    _readGif() {
        this._pipe = Gst.parse_launch('filesrc name=file ! avdemux_gif ! avdec_gif ! videoconvert ! ' +
            'video/x-raw,format=RGBA ! appsink name=frames sync=false max-buffers=2 enable-last-sample=false');
        this._pipe.get_by_name('file').location = this.path;
        const sink = this._pipe.get_by_name('frames');
        const bus = this._pipe.get_bus();
        this._pipe.set_state(Gst.State.PLAYING);
        // the sink's signals come from a streaming thread, where JS cannot run
        let heard = GLib.get_monotonic_time();
        this._pullId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1, () => {
            const sample = sink.try_pull_sample(0);
            if (sample) {
                heard = GLib.get_monotonic_time();
                this._addGifFrame(sample);
                return GLib.SOURCE_CONTINUE;
            }
            const error = bus.pop_filtered(Gst.MessageType.ERROR);
            // neither an end nor an error: never poll for ever
            if (!error && !sink.is_eos() && GLib.get_monotonic_time() - heard < DECODE_STALL_US)
                return GLib.SOURCE_CONTINUE;
            this._pullId = 0;
            this._closeGif();
            if (this._frames.length)
                this._replay();
            else
                this._fail(error ? error.parse_error()[0] : new Error('no picture in this file'));
            return GLib.SOURCE_REMOVE;
        });
    }

    _addGifFrame(sample) {
        const size = sample.get_caps().get_structure(0);
        const [, width] = size.get_int('width');
        const [, height] = size.get_int('height');
        const buffer = sample.get_buffer();
        const bytes = buffer.get_size();
        const texture = Gdk.MemoryTexture.new(width, height, Gdk.MemoryFormat.R8G8B8A8,
            new GLib.Bytes(buffer.extract_dup(0, bytes)), bytes / height);
        const ms = buffer.duration / Gst.MSECOND;
        this._frames.push([texture, ms > 0 && ms < 3600000 ? ms : 100]);
        if (this._frames.length > 1)
            return;
        // the first picture shows while the rest is read
        this._current = texture;
        for (const surface of this.surfaces)
            surface.show(texture);
    }

    _closeGif() {
        if (this._pullId) {
            GLib.source_remove(this._pullId);
            this._pullId = 0;
        }
        this._pipe?.set_state(Gst.State.NULL);
        this._pipe = null;
    }

    // it runs while a window plays, or has no picture yet
    _wanted() {
        return [...this.surfaces].some(s => !s.paused || !s.ready);
    }

    update() {
        if (!this._wanted()) {
            this._stopTimer();
            return;
        }
        if (this._timerId || this._busy || this._still || this._error)
            return;
        if (this._at >= 0) {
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

class AnimationSurface extends Surface {
    constructor(spec, volume, gifBytes) {
        super(spec, volume);
        this._player = null;
        let player = players.get(spec.path);
        if (!player)
            players.set(spec.path, player = new Player(spec.path, gifBytes));
        this._player = player;
        player.add(this);
    }

    show(texture) {
        this.picture.paintable = texture;
        this._onFirstFrame();
    }

    setPaused(paused) {
        super.setPaused(paused);
        this._player?.update();
    }

    destroy() {
        this._player?.remove(this);
        this._player = null;
        super.destroy();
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
        // an audio branch can only be added or removed by a new pipeline
        if (surface instanceof VideoSurface && surface.hasAudio !== level > 0) {
            surface.destroy();
            surface = null;
        }
        try {
            if (!surface) {
                const {how, gif} = planFor(spec);
                surfaces.set(spec.id, how === 'stream'
                    ? new VideoSurface(spec, level) : new AnimationSurface(spec, level, gif));
                continue;
            }
            surface.setVolume(level, spec.muted);
            surface.setPaused(spec.paused);
        } catch (e) {
            send({event: 'error', id: spec.id, message: e.message});
        }
    }
}

Gst.init(null);
Gtk.init();

const css = new Gtk.CssProvider();
css.load_from_string('window.aw-live { background: transparent; }' +
    '.aw-live-page { background: black; border-radius: 0 0 1px 0; }');
Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
    Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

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
        loop.quit();
        return;
    }
    try {
        const message = JSON.parse(line);
        if (message.cmd === 'sync')
            sync(message);
    } catch (e) {
        printerr(`[live-wallpaper] bad command: ${e.message}`);
    }
    read();
});
read();
loop.run();
for (const surface of surfaces.values())
    surface.destroy();
