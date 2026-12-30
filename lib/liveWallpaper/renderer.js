// Live wallpaper renderer: a separate GTK4 process, so decoding, a broken file or
// a crashing driver never touch GNOME Shell. The shell clones its windows into
// the desktop, overview and lock screen backgrounds (hub.js).
//
// stdin, one JSON object per line:
//   {cmd: 'sync', volume, windows: [{id, path, kind, width, height, fit, paused, muted, poster}]}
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

// One pipeline per file: the windows of all monitor sizes draw the same
// paintable, so a video is decoded once however many screens show it.
const videos = new Map();

class VideoPlayer {
    constructor(key, path, volume) {
        this.key = key;
        this.path = path;
        this.surfaces = new Set();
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

    _seek(flags) {
        this._pipe.seek(1.0, Gst.Format.TIME, flags | Gst.SeekFlags.SEGMENT,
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
            videos.set(key, player = new VideoPlayer(key, spec.path, volume));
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

// GIF, animated WebP / PNG / AVIF: Glycin decodes them in its own sandbox. One
// player per file, shared by the windows of all monitor sizes. The frames of the
// first pass are kept when they fit in CACHE_BYTES and the decoder is then let
// go; a longer animation is decoded as it plays.
const CACHE_BYTES = 320 * 1024 * 1024;
// a dropped frame is freed only when its JS wrapper is collected, and GJS does
// not know how large it is: left alone, gigabytes pile up
const GC_BYTES = 64 * 1024 * 1024;
const players = new Map();

class Player {
    constructor(path) {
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
        this._image = this._frames = this._current = null;
        players.delete(this.path);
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
        const done = (image, result) => {
            this._busy = false;
            if (this._cancellable.is_cancelled())
                return;
            try {
                const frame = firstPass
                    ? image.get_specific_frame_finish(result)
                    : image.next_frame_finish(result);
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
            if (this._kept > CACHE_BYTES) {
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
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(MIN_FRAME_MS, delayMs), () => {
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
    constructor(spec, volume) {
        super(spec, volume);
        this._player = null;
        if (!Gly || !GlyGtk4) {
            this._fail('Glycin is not installed (libglycin-gtk4)');
            return;
        }
        let player = players.get(spec.path);
        if (!player)
            players.set(spec.path, player = new Player(spec.path));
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
    for (const spec of windows) {
        let surface = surfaces.get(spec.id);
        // an audio branch can only be added or removed by a new pipeline
        if (surface instanceof VideoSurface && surface.hasAudio !== volume > 0) {
            surface.destroy();
            surface = null;
        }
        try {
            if (!surface) {
                const Kind = spec.kind === 'video' ? VideoSurface : AnimationSurface;
                surfaces.set(spec.id, new Kind(spec, volume));
                continue;
            }
            surface.setVolume(volume, spec.muted);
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
