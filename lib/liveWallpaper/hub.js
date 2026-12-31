// Live wallpapers inside GNOME Shell. One hub per shell process (globalThis), so
// that it survives the suite being disabled for the lock screen.
//
// Video is decoded by renderer.js, a separate process. Its windows are kept
// invisible; every place that shows the wallpaper gets a layer holding a
// Clutter.Clone of one. A layer without a ready window stays empty, so whatever
// is under it (the poster or the static wallpaper) shows: that is the fallback
// for every failure here.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {isShellClosing} from '../shellClosing.js';
import {isMissingDepError} from './deps.js';
import {
    decoderRanks,
    mediaKind,
    pauseReason,
    posterFor,
    rendererGpuEnv,
    selectHomeMonitor,
    unionArea,
} from './media.js';

const GLOBAL_KEY = '__alienwareLiveWallpaper';
const SCHEMA_ID = 'org.gnome.shell.extensions.ding';
const SCHEMA_DIR = 'modules/alienware-desktop-enable-gnome@hsx2coder/schemas';
const TITLE_PREFIX = 'aw-live:';
const FADE_MS = 600;
// Overview, crossfades and monitor changes drop a layer and make a new one
const CLOSE_GRACE_MS = 3000;
// Nobody claimed the hub again this long after an unlock: the suite is not coming back
const UNCLAIMED_GRACE_S = 20;
const RESPAWN_WINDOW_US = 60_000_000;
const MAX_CRASHES = 3;
const WRITE_TIMEOUT_MS = 5000;

// The shell and DING's window emulation must leave these windows alone
const WINDOW_MARKER = Object.freeze({hideFromWindowList: true, _keepAtBottom: true});

// ---------- rounded corners (overview workspaces) ----------

const ROUNDED_DECLARATIONS = `
uniform vec4 bounds;
uniform float radius;
uniform vec2 size;
`;
// premultiplied colour: the mask scales all four channels
const ROUNDED_CODE = `
vec2 p = cogl_tex_coord_in[0].xy * size;
vec2 half_size = (bounds.zw - bounds.xy) / 2.0;
vec2 d = abs(p - (bounds.xy + half_size)) - half_size + vec2(radius);
float dist = length(max(d, vec2(0.0))) - radius;
cogl_color_out *= 1.0 - smoothstep(-0.5, 0.5, dist);
`;

const RoundedEffect = GObject.registerClass(
class AwLiveRoundedEffect extends Shell.GLSLEffect {
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, ROUNDED_DECLARATIONS, ROUNDED_CODE, false);
    }

    update(bounds, radius, width, height) {
        const key = `${bounds[0]},${bounds[1]},${bounds[2]},${bounds[3]}|${radius}|${width}|${height}`;
        if (key === this._lastUniformKey)
            return;
        this._lastUniformKey = key;
        this.set_uniform_float(this.get_uniform_location('bounds'), 4, bounds);
        this.set_uniform_float(this.get_uniform_location('radius'), 1, [radius]);
        this.set_uniform_float(this.get_uniform_location('size'), 2, [width, height]);
        this.queue_repaint();
    }
});

// Mutter 49 replaced get_maximized() with is_maximized()
const isMaximized = window => window.is_maximized?.() ?? window.get_maximized() === Meta.MaximizeFlags.BOTH;

const LiveLayer = GObject.registerClass(
class AwLiveLayer extends Clutter.Actor {});

// ---------- the hub ----------

// lib/liveWallpaper/hub.js → the suite's folder
const ROOT = GLib.path_get_dirname(GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.filename_from_uri(import.meta.url)[0])));

export function getLiveHub() {
    globalThis[GLOBAL_KEY] ??= new LiveHub(ROOT);
    return globalThis[GLOBAL_KEY];
}

export function peekLiveHub() {
    return globalThis[GLOBAL_KEY] ?? null;
}

/* For whoever lowers the desktop icons' windows, to call at once: the videos'
 * windows are then above them. Waiting for 'restacked' is one frame late. */
export function keepVideosUnder() {
    peekLiveHub()?._sink();
}

class LiveHub {
    constructor(extensionPath) {
        this._path = extensionPath;
        this._owners = new Map();
        this._entries = new Map();
        this._nextId = 1;
        this._attached = 0;  // how many layers so far: tells which wallpaper is newest
        this._destroyed = false;

        this._client = null;
        this._process = null;
        this._stdin = null;
        this._cancellable = null;
        this._writing = false;
        this._pendingWrite = null;
        this._writeTimerId = 0;
        this._sent = '';
        this._crashes = [];
        this._unavailable = '';
        this._depNotified = false;
        this._lastStatus = '';

        this._syncId = 0;
        this._unclaimedId = 0;
        this._signals = [];
        this._loopWaiters = new Map();

        this._sleeping = false;
        this._screenOff = false;
        this._onBattery = false;
        this._upower = null;
        this._asyncCancellable = new Gio.Cancellable();

        const source = Gio.SettingsSchemaSource.new_from_directory(
            `${extensionPath}/${SCHEMA_DIR}`, Gio.SettingsSchemaSource.get_default(), false);
        this.settings = new Gio.Settings({settings_schema: source.lookup(SCHEMA_ID, true)});

        this._installBackgroundHook();
        this._connectSignals();
    }

    // ---------- owners ----------

    /** handlers: {onError(path, message), onStatus()} */
    retain(owner, handlers = {}) {
        this._owners.set(owner, handlers);
        this._clearUnclaimed();
    }

    release(owner) {
        this._owners.delete(owner);
        if (!this._owners.size)
            this.destroy();
    }

    /** The owner's extension code is being disabled for the lock screen */
    park(owner) {
        if (this._owners.has(owner))
            this._owners.set(owner, {parked: true});
    }

    _notify(method, ...args) {
        for (const handlers of this._owners.values()) {
            try {
                handlers[method]?.(...args);
            } catch (e) {
                logError(e, '[live-wallpaper]');
            }
        }
    }

    // ---------- what to show ----------

    get enabled() {
        return this.settings.get_boolean('background-live-enabled');
    }

    get animatesOnLock() {
        return this.enabled && this.settings.get_boolean('background-live-on-lock');
    }

    /** {path, kind, fit} when the file should play, else null */
    describe(path, fit = 'cover') {
        if (!path || !this.enabled)
            return null;
        const kind = mediaKind(path);
        return kind === 'image' ? null : {path, kind, fit};
    }

    /**
     * Show `spec` over `parent`, filling it. Returns the layer, a child of parent;
     * it goes away with it. rounded: the MetaBackgroundContent whose corner
     * radius the layer has to follow.
     */
    attach(parent, spec, {monitorIndex, rounded = null} = {}) {
        const monitor = Main.layoutManager.monitors[monitorIndex];
        if (this._destroyed || !monitor || !spec)
            return null;
        const key = [spec.path, monitor.width, monitor.height, spec.fit].join('\n');
        let entry = this._entries.get(key);
        if (!entry) {
            entry = {
                id: this._nextId++, key, spec,
                width: monitor.width, height: monitor.height,
                layers: new Set(), ready: false, failed: false, duration: 0,
                // read once here: _sync() runs on every restack and resize step
                poster: spec.kind === 'video' ? posterFor(spec.path) : null,
                window: null, actor: null, windowSignals: [], closeId: 0, pinId: 0,
                seat: null, homeMonitor: -1, reason: 'hidden',
            };
            this._entries.set(key, entry);
        }
        if (entry.closeId) {
            GLib.source_remove(entry.closeId);
            entry.closeId = 0;
        }
        entry.newest = ++this._attached;

        const layer = new LiveLayer({layout_manager: new Clutter.BinLayout()});
        layer.add_constraint(new Clutter.BindConstraint({source: parent, coordinate: Clutter.BindCoordinate.SIZE}));
        layer._hsx2 = {monitor: monitorIndex, content: rounded, effect: null, radiusId: 0};
        parent.add_child(layer);
        entry.layers.add(layer);
        layer.connect('destroy', () => {
            if (layer._hsx2.radiusId)
                layer._hsx2.content.disconnect(layer._hsx2.radiusId);
            entry.layers.delete(layer);
            if (!entry.layers.size)
                this._closeLater(entry);
            this._queueSync();
        });
        layer.connect('notify::mapped', () => this._queueSync());
        if (rounded) {
            layer._hsx2.radiusId = rounded.connect('notify::rounded-clip-radius', () => this._round(layer));
            layer.connect('notify::allocation', () => {
                if (rounded.rounded_clip_radius > 0 || layer._hsx2.effect?.enabled)
                    this._round(layer);
            });
        }
        if (entry.ready && entry.actor)
            this._fill(entry, layer, false);
        this._queueSync();
        return layer;
    }

    _round(layer) {
        const data = layer._hsx2;
        const radius = data.content.rounded_clip_radius;
        const [width, height] = [layer.width, layer.height];
        const monitor = Main.layoutManager.monitors[data.monitor];
        if (!(radius > 0) || !width || !height || !monitor) {
            if (data.effect)
                data.effect.enabled = false;
            return;
        }
        if (!data.effect) {
            data.effect = new RoundedEffect();
            layer.add_effect(data.effect);
        }
        const area = Main.layoutManager.getWorkAreaForMonitor(data.monitor);
        const sx = width / monitor.width, sy = height / monitor.height;
        const left = (area.x - monitor.x) * sx, top = (area.y - monitor.y) * sy;
        data.effect.enabled = true;
        data.effect.update([left, top, left + area.width * sx, top + area.height * sy], radius, width, height);
    }

    _fill(entry, layer, animate) {
        if (layer.get_first_child())
            return;
        const clone = new Clutter.Clone({source: entry.actor, x_expand: true, y_expand: true});
        layer.add_child(clone);
        if (animate && clone.mapped) {
            clone.opacity = 0;
            clone.ease({opacity: 255, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    _empty(entry) {
        for (const layer of entry.layers)
            layer.destroy_all_children();
    }

    _closeLater(entry) {
        if (entry.closeId || this._destroyed)
            return;
        entry.closeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_GRACE_MS, () => {
            entry.closeId = 0;
            if (!entry.layers.size) {
                this._unbindWindow(entry);
                this._entries.delete(entry.key);
                this._queueSync();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    /** duration and whether it is moving now, for "finish the video first" */
    videoState(path) {
        for (const entry of this._entries.values()) {
            if (entry.spec.path === path && entry.spec.kind === 'video' && entry.ready && !entry.failed)
                return {duration: entry.duration, playing: entry.reason === null};
        }
        return null;
    }

    /** callback once, at the end of the current pass of `path` */
    onNextLoop(path, callback) {
        this._loopWaiters.set(path, callback);
    }

    cancelNextLoop(path) {
        this._loopWaiters.delete(path);
    }

    status() {
        const items = [...this._entries.values()].filter(e => e.layers.size).map(e => ({
            name: GLib.path_get_basename(e.spec.path),
            kind: e.spec.kind,
            state: e.failed ? 'error' : !e.ready ? 'loading' : e.reason ?? 'playing',
        }));
        return {error: this._unavailable, items};
    }

    // ---------- hooks ----------

    _installBackgroundHook() {
        const proto = Background.BackgroundManager.prototype;
        const original = proto._createBackgroundActor;
        this._hookedProto = proto;
        this._originalCreate = original;
        this._hook = function () {
            const actor = original.call(this);
            try {
                // _hsx2Still: a holder that wants the picture only (glass overview)
                const live = !this._container?._hsx2Still && actor.content?.background?._hsx2Live;
                if (live) {
                    globalThis[GLOBAL_KEY]?.attach(actor, live,
                        {monitorIndex: this._monitorIndex, rounded: actor.content});
                }
            } catch (e) {
                logError(e, '[live-wallpaper] background');
            }
            return actor;
        };
        proto._createBackgroundActor = this._hook;
    }

    _connect(object, signal, handler) {
        this._signals.push([object, object.connect(signal, handler)]);
    }

    _connectSignals() {
        const sync = () => this._queueSync();
        this._connect(this.settings, 'changed', (_s, key) => this._onSetting(key));
        this._connect(global.display, 'window-created', (_d, window) => this._onWindowCreated(window));
        this._connect(global.display, 'restacked', () => {
            this._sink();
            this._queueSync();
        });
        this._connect(global.display, 'in-fullscreen-changed', sync);
        this._connect(global.display, 'window-entered-monitor', sync);
        this._connect(global.display, 'window-left-monitor', sync);
        this._connect(global.display, 'notify::focus-window', () => this._giveFocusAway());
        this._connect(global.window_manager, 'size-changed', sync);
        this._connect(global.window_manager, 'minimize', sync);
        this._connect(global.window_manager, 'unminimize', sync);
        this._connect(global.window_manager, 'destroy', sync);
        this._connect(global.window_manager, 'switch-workspace', sync);
        this._connect(Main.overview, 'showing', sync);
        this._connect(Main.overview, 'hidden', sync);
        this._connect(Main.sessionMode, 'updated', () => {
            this._watchUnclaimed();
            this._queueSync();
        });
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            // mutter may have moved them, even to where they were asked to be
            for (const entry of this._entries.values()) {
                entry.seat = null;
                entry.homeMonitor = -1;
            }
            this._queueSync();
        });
        if (Main.screenShield) {
            this._connect(Main.screenShield, 'active-changed', sync);
            this._connect(Main.screenShield, 'locked-changed', sync);
        }
        const monitorManager = global.backend.get_monitor_manager();
        this._connect(monitorManager, 'power-save-mode-changed', () => this._readPowerSave());
        this._connect(LoginManager.getLoginManager(), 'prepare-for-sleep', (_m, about) => {
            this._sleeping = about;
            this._queueSync();
        });
        this._readPowerSave();
        this._watchBattery();
    }

    _onSetting(key) {
        if (!key.startsWith('background-live-'))
            return;
        this._crashes = [];
        this._unavailable = '';
        this._depNotified = false;
        if (key === 'background-live-decoder')
            this._stopProcess();
        this._queueSync();
    }

    _readPowerSave() {
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
            null, Gio.DBusCallFlags.NO_AUTO_START, 1000, this._asyncCancellable, (bus, result) => {
                try {
                    const [mode] = bus.call_finish(result).recursiveUnpack();
                    this._screenOff = Number(mode) !== 0;
                    this._queueSync();
                } catch {}
            });
    }

    _watchBattery() {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_AUTO_START, null,
            'org.freedesktop.UPower', '/org/freedesktop/UPower', 'org.freedesktop.UPower',
            this._asyncCancellable, (_s, result) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(result);
                    if (this._destroyed)
                        return;
                    this._upower = proxy;
                    const read = () => {
                        this._onBattery = proxy.get_cached_property('OnBattery')?.unpack() === true;
                        this._queueSync();
                    };
                    this._connect(proxy, 'g-properties-changed', read);
                    read();
                } catch {}
            });
    }

    _clearUnclaimed() {
        if (this._unclaimedId) {
            GLib.source_remove(this._unclaimedId);
            this._unclaimedId = 0;
        }
    }

    _watchUnclaimed() {
        this._clearUnclaimed();
        if (Main.sessionMode.isLocked || ![...this._owners.values()].some(h => h.parked))
            return;
        this._unclaimedId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, UNCLAIMED_GRACE_S, () => {
            this._unclaimedId = 0;
            for (const [owner, handlers] of [...this._owners]) {
                if (handlers.parked)
                    this.release(owner);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---------- renderer windows ----------

    _onWindowCreated(window) {
        if (!this._client?.owns_window(window))
            return;
        const identify = () => {
            const title = window.get_title() ?? '';
            if (!title.startsWith(TITLE_PREFIX))
                return false;
            const entry = [...this._entries.values()].find(e => `${TITLE_PREFIX}${e.id}` === title);
            if (entry)
                this._bindWindow(entry, window);
            return true;
        };
        if (identify())
            return;
        let titleId = 0;
        let unmanagingId = 0;
        const cleanup = () => {
            if (titleId) {
                try {
                    window.disconnect(titleId);
                } catch {}
                titleId = 0;
            }
            if (unmanagingId) {
                try {
                    window.disconnect(unmanagingId);
                } catch {}
                unmanagingId = 0;
            }
        };
        titleId = window.connect('notify::title', () => {
            if (identify())
                cleanup();
        });
        unmanagingId = window.connect('unmanaging', cleanup);
    }

    _hideFromLists(window) {
        if (window.hide_from_window_list)
            window.hide_from_window_list();
        else
            this._client?.hide_from_window_list?.(window);
    }

    _bindWindow(entry, window) {
        const actor = window.get_compositor_private();
        if (!actor)
            return;
        this._unbindWindow(entry);
        entry.window = window;
        entry.actor = actor;
        entry.boundActor = actor;
        entry.actorDestroyed = false;
        window.customJS_ding = WINDOW_MARKER;
        Main.wm.skipNextEffect?.(actor);

        const connect = (object, signal, handler) =>
            entry.windowSignals.push([object, object.connect(signal, handler)]);
        connect(actor, 'destroy', () => {
            entry.actorDestroyed = true;
            if (entry.actor === actor)
                entry.actor = null;
            if (entry.pinId) {
                global.compositor.get_laters().remove(entry.pinId);
                entry.pinId = 0;
            }
        });
        const hide = () => {
            if (!entry.actorDestroyed && actor.opacity !== 0)
                actor.opacity = 0;
        };
        hide();
        connect(actor, 'notify::opacity', hide);
        // A panel's strut pushes the window down, and mutter leaves out what is
        // then off screen even when a clone in the window group paints it. The
        // actor (not the window, which mutter would push back) goes to the
        // monitor's corner. Never from the notify itself: it can come in the
        // middle of an allocation, and moving an actor there leaves the whole
        // window group unallocated for good.
        connect(actor, 'notify::x', () => this._pin(entry));
        connect(actor, 'notify::y', () => this._pin(entry));
        connect(window, 'notify::minimized', () => {
            if (window.minimized)
                window.unminimize();
        });
        const settle = () => {
            this._hideFromLists(window);
            window.lower();
            window.stick();
            entry.seat = null;
            this._seat(entry);
            hide();
            this._giveFocusAway();
        };
        connect(window, 'shown', settle);
        // the title can arrive after the window is already on screen
        if (actor.mapped)
            settle();
        connect(window, 'unmanaging', () => {
            this._empty(entry);
            this._unbindWindow(entry);
            entry.ready = false;
        });
        this._hideFromLists(window);
        window.stick();
        if (entry.ready)
            this._present(entry);
    }

    _unbindWindow(entry) {
        // The window is about to go: no close effect for it. The request made
        // when it was bound was used up by the open effect.
        if (entry.actor && !entry.actorDestroyed)
            Main.wm.skipNextEffect?.(entry.actor);
        for (const [object, id] of entry.windowSignals) {
            if (object === entry.boundActor && entry.actorDestroyed)
                continue;
            try {
                object.disconnect(id);
            } catch {}
        }
        entry.windowSignals = [];
        if (entry.pinId) {
            global.compositor.get_laters().remove(entry.pinId);
            entry.pinId = 0;
        }
        this._empty(entry);
        entry.window = null;
        entry.actor = null;
        entry.boundActor = null;
        entry.actorDestroyed = false;
        entry.seat = null;
        entry.homeMonitor = -1;
    }

    // Where the renderer window sits: prefer an uncovered monitor that actually
    // hosts this entry's clone(s) (matching size, sharpest first). Keeping each
    // entry on its own visible monitor prevents Mutter's occlusion culling on a
    // covered same-size monitor from stalling wl_surface.frame callbacks and
    // freezing an uncovered monitor's clone.
    _home(entry, env = null) {
        const monitors = Main.layoutManager.monitors;
        if (!monitors.length)
            return Main.layoutManager.primaryMonitor;
        const shield = Main.layoutManager.screenShieldGroup;
        const locked = env ? env.locked : Boolean(Main.sessionMode.isLocked || Main.screenShield?.locked);
        const layerMonitors = new Set();
        for (const layer of entry.layers) {
            if (shield.contains(layer) === locked)
                layerMonitors.add(layer._hsx2.monitor);
        }
        if (!layerMonitors.size) {
            for (const layer of entry.layers)
                layerMonitors.add(layer._hsx2.monitor);
        }
        const metrics = env ? {coverage: env.coverage, overlap: env.overlap} : this._monitorMetrics();
        const candidates = monitors.map(m => ({
            monitor: m,
            index: m.index,
            width: m.width,
            height: m.height,
            scale: global.display.get_monitor_scale(m.index),
        }));
        const chosen = selectHomeMonitor(candidates, entry.width, entry.height, {
            layerMonitors,
            coverage: metrics.coverage,
            overlap: metrics.overlap,
        });
        return chosen?.monitor ?? Main.layoutManager.primaryMonitor;
    }

    _seat(entry, env = null) {
        if (!entry.layers.size && entry.homeMonitor >= 0)
            return;
        const monitor = entry.window && this._home(entry, env);
        if (!monitor)
            return;
        const seat = `${monitor.index}:${monitor.x},${monitor.y},${global.display.get_monitor_scale(monitor.index)}`;
        if (entry.seat === seat && entry.homeMonitor === monitor.index &&
            entry.window.get_monitor() === monitor.index)
            return;
        entry.seat = seat;
        entry.homeMonitor = monitor.index;
        // move_resize_frame() alone can be rejected across monitors when panel
        // struts shrink the target work area below entry.width x entry.height;
        // explicitly moving to the monitor first keeps window & actor together.
        if (entry.window.get_monitor() !== monitor.index)
            entry.window.move_to_monitor(monitor.index);
        entry.window.move_resize_frame(true, monitor.x, monitor.y, entry.width, entry.height);
        this._pin(entry);
    }

    _pin(entry) {
        if (this._destroyed || isShellClosing() || !entry.actor || entry.actorDestroyed)
            return;
        entry.pinId ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            entry.pinId = 0;
            if (this._destroyed || isShellClosing() || !entry.actor || entry.actorDestroyed)
                return GLib.SOURCE_REMOVE;
            const monitor = Main.layoutManager.monitors[entry.homeMonitor] ?? this._home(entry);
            if (monitor && (entry.actor.x !== monitor.x || entry.actor.y !== monitor.y))
                entry.actor.set_position(monitor.x, monitor.y);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Under the desktop icons' windows, which lower themselves on every click and
    // would end up under the videos. Mutter may put the top window of a monitor
    // straight on the screen, whatever its actor's opacity: the video then
    // replaces the panels and the icons. Below the icons it is never the top one.
    _sink() {
        // lower() restacks, which can come straight back here
        if (this._sinking || isShellClosing())
            return;
        const videos = [...this._entries.values()].map(e => e.window).filter(Boolean);
        if (!videos.length)
            return;
        const icons = this._iconWindows();
        if (!icons.length)
            return;
        const order = global.display.sort_windows_by_stacking([...videos, ...icons]);
        const floor = order.findIndex(w => icons.includes(w));
        if (!order.slice(floor).some(w => videos.includes(w)))
            return;
        this._sinking = true;
        videos.forEach(w => w.lower());
        this._sinking = false;
    }

    _present(entry) {
        for (const layer of entry.layers)
            this._fill(entry, layer, true);
    }

    // a click never reaches them, but a new window can be given the focus
    _giveFocusAway() {
        const focus = global.display.focus_window;
        if (focus?.customJS_ding !== WINDOW_MARKER)
            return;
        const workspace = global.workspace_manager.get_active_workspace();
        // Skip windows that are already unmanaging/destroyed so Mutter never
        // trips meta_window_is_focusable: assertion '!window->unmanaging'.
        const alive = w => Boolean(w && !w.customJS_ding?.windowUnmanaged && w.get_compositor_private?.());
        // nothing else open: the desktop icons' window, so their keys work
        const next = global.display.get_tab_list(Meta.TabList.NORMAL, workspace)
            .find(w => w.customJS_ding !== WINDOW_MARKER && !w.minimized && alive(w)) ??
            this._iconWindows()[0];
        if (alive(next))
            next.focus(global.get_current_time());
    }

    // Not global.get_window_actors(): the desktop icons' module replaces it to
    // leave these windows (and the videos') out of the shell's lists.
    _iconWindows() {
        return global.display.list_all_windows()
            .filter(w => w.customJS_ding && w.customJS_ding !== WINDOW_MARKER &&
                !w.customJS_ding.windowUnmanaged);
    }

    // ---------- policy ----------

    _monitorMetrics() {
        const monitors = Main.layoutManager.monitors;
        const coverage = monitors.map(() => 'none');
        const rectsPerMonitor = monitors.map(() => []);
        const workspace = global.workspace_manager.get_active_workspace();
        for (const window of workspace.list_windows()) {
            const monitor = window.get_monitor();
            if (monitor < 0 || monitor >= monitors.length || window.minimized || window.customJS_ding ||
                window.window_type !== Meta.WindowType.NORMAL ||
                window.get_title?.()?.startsWith(TITLE_PREFIX))
                continue;
            if (window.is_fullscreen() || (window.is_monitor_sized?.() && !isMaximized(window)))
                coverage[monitor] = 'fullscreen';
            else if (isMaximized(window) && coverage[monitor] === 'none')
                coverage[monitor] = 'maximized';
            try {
                const r = window.get_frame_rect();
                if (r && r.width > 0 && r.height > 0)
                    rectsPerMonitor[monitor].push(r);
            } catch {}
        }
        const overlap = monitors.map((m, i) => {
            if (!rectsPerMonitor[i].length)
                return 0;
            let bounds = m;
            try {
                const wa = Main.layoutManager.getWorkAreaForMonitor(i);
                if (wa && wa.width > 0 && wa.height > 0)
                    bounds = wa;
            } catch {}
            const total = bounds.width * bounds.height;
            return total > 0 ? unionArea(rectsPerMonitor[i], bounds) / total : 0;
        });
        return {coverage, overlap};
    }

    _coverage() {
        return this._monitorMetrics().coverage;
    }

    _environment() {
        const {coverage, overlap} = this._monitorMetrics();
        return {
            screenOff: this._screenOff,
            sleeping: this._sleeping,
            onBattery: this._onBattery,
            pauseOnBattery: this.settings.get_boolean('background-live-pause-on-battery'),
            locked: Boolean(Main.sessionMode.isLocked || Main.screenShield?.locked),
            onLock: this.settings.get_boolean('background-live-on-lock'),
            pauseMode: this.settings.get_string('background-live-pause'),
            overview: Main.overview.visible,
            coverage,
            overlap,
        };
    }

    _queueSync() {
        // restacks and resizes are frequent: nothing to do without a wallpaper
        if (this._syncId || this._destroyed || (!this._entries.size && !this._process))
            return;
        this._syncId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        // the shell's actors are already gone while it shuts down
        if (isShellClosing())
            return;
        // the icons' windows are taken over again after an unlock without a restack
        this._sink();
        const env = this._environment();
        const shield = Main.layoutManager.screenShieldGroup;
        const windows = [];
        // one voice per file, and none on the lock screen
        const heard = new Set();
        // the newest wallpaper of each screen; any other is on its way out
        const newest = new Map();
        const slot = layer => `${layer._hsx2.monitor}:${shield.contains(layer)}`;
        for (const entry of this._entries.values()) {
            for (const layer of entry.layers)
                newest.set(slot(layer), Math.max(newest.get(slot(layer)) ?? 0, entry.newest));
        }
        for (const entry of this._entries.values()) {
            this._seat(entry, env);
            const layers = [...entry.layers].map(l => ({monitor: l._hsx2.monitor, lock: shield.contains(l)}));
            entry.reason = this.enabled ? pauseReason(env, layers) : 'hidden';
            const muted = env.locked || heard.has(entry.spec.path);
            heard.add(entry.spec.path);
            // lock-still keeps the first frame: a paused pipeline still shows it
            windows.push({
                muted,
                id: entry.id,
                path: entry.spec.path,
                kind: entry.spec.kind,
                width: entry.width,
                height: entry.height,
                fit: entry.spec.fit,
                paused: entry.reason !== null,
                poster: entry.poster,
                // its memory is about to be free again (renderer.js, planFor)
                stale: ![...entry.layers].some(l => newest.get(slot(l)) === entry.newest),
            });
        }

        if (!windows.length) {
            this._stopProcess();
        } else if (this._ensureProcess()) {
            const volume = this.settings.get_int('background-live-volume');
            const message = JSON.stringify({cmd: 'sync', volume, windows});
            if (message !== this._sent)
                this._send(message);
        }
        this._publishStatus();
    }

    // Non-blocking async write with single-slot coalescing and a stall watchdog:
    // a synchronous write_all() on a full pipe would freeze GNOME Shell's main
    // thread if the renderer stalls in a driver or decoder call.
    _send(message) {
        if (!this._stdin || !this._process)
            return;
        this._sent = message;
        this._pendingWrite = message;
        if (!this._writing)
            this._flushWrite();
    }

    _clearWriteTimer() {
        if (this._writeTimerId) {
            GLib.source_remove(this._writeTimerId);
            this._writeTimerId = 0;
        }
    }

    _flushWrite() {
        if (this._writing || this._pendingWrite === null || !this._stdin || !this._process)
            return;
        const message = this._pendingWrite;
        this._pendingWrite = null;
        const stream = this._stdin;
        const process = this._process;
        const cancellable = this._cancellable;
        const payload = new TextEncoder().encode(`${message}\n`);
        this._writing = true;
        this._clearWriteTimer();
        this._writeTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WRITE_TIMEOUT_MS, () => {
            this._writeTimerId = 0;
            if (this._process === process && this._writing) {
                console.warn('[live-wallpaper] the renderer stopped reading, restarting it');
                process.force_exit();
            }
            return GLib.SOURCE_REMOVE;
        });

        const writeSlice = offset => {
            if (this._process !== process || cancellable?.is_cancelled()) {
                this._writing = false;
                this._clearWriteTimer();
                return;
            }
            const chunk = offset === 0 ? payload : payload.subarray(offset);
            stream.write_bytes_async(new GLib.Bytes(chunk), GLib.PRIORITY_DEFAULT, cancellable, (src, res) => {
                let written = 0;
                try {
                    written = src.write_bytes_finish(res);
                } catch (e) {
                    this._writing = false;
                    this._clearWriteTimer();
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) && this._process === process)
                        console.warn(`[live-wallpaper] renderer is gone: ${e.message}`);
                    return;
                }
                if (this._process !== process || cancellable?.is_cancelled()) {
                    this._writing = false;
                    this._clearWriteTimer();
                    return;
                }
                if (written > 0 && offset + written < payload.length) {
                    writeSlice(offset + written);
                    return;
                }
                this._writing = false;
                this._clearWriteTimer();
                if (this._pendingWrite !== null)
                    this._flushWrite();
            });
        };
        writeSlice(0);
    }

    _publishStatus() {
        const status = JSON.stringify(this.status());
        if (status === this._lastStatus)
            return;
        this._lastStatus = status;
        this._notify('onStatus');
    }

    // ---------- renderer process ----------

    _ensureProcess() {
        if (this._process)
            return true;
        if (this._unavailable || isShellClosing())
            return false;
        const flags = Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE;
        const launcher = new Gio.SubprocessLauncher({flags});
        const decoderMode = this.settings.get_string('background-live-decoder');
        launcher.setenv('GST_PLUGIN_FEATURE_RANK', decoderRanks(decoderMode), true);
        // Pin to the integrated GPU on hybrid (iGPU + NVIDIA) laptops so the
        // wallpaper never wakes the dGPU out of RTD3 or forces cross-GPU copies.
        launcher.unsetenv('OBS_VKCAPTURE');
        for (const [k, v] of Object.entries(rendererGpuEnv(decoderMode)))
            launcher.setenv(k, v, true);
        launcher.setenv('GTK_A11Y', 'none', true);
        // The renderer is a background video surface, never a file dialog host:
        // forcing GTK4 portals stalls startup if xdg-desktop-portal is still
        // starting at login.
        launcher.setenv('GTK_USE_PORTAL', '0', true);
        launcher.setenv('GDK_DEBUG', 'no-portals', true);
        launcher.setenv('ADW_DISABLE_PORTAL', '1', true);
        // decoded frames (including smaller 480x270 ~500 KB GIF frames) must go
        // through mmap/munmap so glibc returns them to the OS after a wallpaper
        // rotation instead of pinning 150+ MB permanently in the main [heap].
        launcher.setenv('MALLOC_ARENA_MAX', '2', true);
        launcher.setenv('MALLOC_MMAP_THRESHOLD_', '131072', true);
        const argv = ['gjs', '-m', `${this._path}/lib/liveWallpaper/renderer.js`];
        try {
            if (Meta.WaylandClient.new_subprocess) {
                this._client = Meta.WaylandClient.new_subprocess(global.context, launcher, argv);
                this._process = this._client.get_subprocess();
            } else {
                this._client = Meta.WaylandClient.new(global.context, launcher);
                this._process = this._client.spawnv(global.display, argv);
            }
        } catch (e) {
            this._unavailable = `The video renderer could not start: ${e.message}`;
            console.warn(`[live-wallpaper] ${this._unavailable}`);
            return false;
        }
        this._sent = '';
        this._spawnUs = GLib.get_monotonic_time();
        this._firstFrameLogged = false;
        this._cancellable = new Gio.Cancellable();
        this._stdin = this._process.get_stdin_pipe();
        this._read(new Gio.DataInputStream({base_stream: this._process.get_stdout_pipe()}), this._cancellable);
        const process = this._process;
        process.wait_async(null, () => this._onExit(process));
        return true;
    }

    _read(stream, cancellable) {
        stream.read_line_async(GLib.PRIORITY_LOW, cancellable, (source, result) => {
            let line;
            try {
                [line] = source.read_line_finish_utf8(result);
            } catch {
                return;
            }
            if (line === null)
                return;
            try {
                if (line.startsWith('{'))
                    this._onEvent(JSON.parse(line));
            } catch (e) {
                console.warn(`[live-wallpaper] ${e.message}`);
            }
            this._read(stream, cancellable);
        });
    }

    _onEvent({event, id, duration, message}) {
        const entry = [...this._entries.values()].find(e => e.id === id);
        if (!entry)
            return;
        if (event === 'ready') {
            entry.ready = true;
            // a new renderer or decoder got it to play after all
            entry.failed = false;
            entry.duration = duration ?? 0;
            if (!this._firstFrameLogged && this._spawnUs) {
                this._firstFrameLogged = true;
                const ms = Math.round((GLib.get_monotonic_time() - this._spawnUs) / 1000);
                console.log(`[live-wallpaper][perf] first-frame=${ms}ms kind=${entry.spec.kind} id=${id}`);
            }
            if (entry.actor)
                this._present(entry);
            this._publishStatus();
        } else if (event === 'loop') {
            const waiter = this._loopWaiters.get(entry.spec.path);
            this._loopWaiters.delete(entry.spec.path);
            waiter?.();
        } else if (event === 'error') {
            console.warn(`[live-wallpaper] ${entry.spec.path}: ${message}`);
            entry.failed = true;
            entry.ready = false;
            this._empty(entry);
            if (!this._depNotified && isMissingDepError(message)) {
                this._depNotified = true;
                try {
                    Main.notify('Live Wallpaper — Missing Dependency', message);
                } catch {}
            }
            this._notify('onError', entry.spec.path, message);
            this._publishStatus();
        }
    }

    _onExit(process) {
        if (this._process !== process)
            return;
        // not stopped by _stopProcess(): it died
        this._dropProcess();
        for (const entry of this._entries.values()) {
            this._unbindWindow(entry);
            entry.ready = false;
        }
        if (this._destroyed || isShellClosing())
            return;
        const now = GLib.get_monotonic_time();
        this._crashes = [...this._crashes.filter(t => now - t < RESPAWN_WINDOW_US), now];
        if (this._crashes.length >= MAX_CRASHES) {
            this._unavailable = 'The video renderer keeps stopping; showing still pictures';
            console.warn(`[live-wallpaper] ${this._unavailable}`);
            this._publishStatus();
        } else {
            this._queueSync();
        }
    }

    _dropProcess() {
        this._clearWriteTimer();
        this._writing = false;
        this._pendingWrite = null;
        this._cancellable?.cancel();
        this._cancellable = null;
        this._process = null;
        this._client = null;
        this._stdin = null;
        this._sent = '';
    }

    _stopProcess() {
        if (!this._process)
            return;
        const process = this._process;
        for (const entry of this._entries.values()) {
            this._unbindWindow(entry);
            entry.ready = false;
        }
        this._dropProcess();
        // closing stdin asks it to leave; the exit is forced if it does not
        try {
            process.get_stdin_pipe().close_async(GLib.PRIORITY_LOW, null, null);
        } catch {
            try {
                process.get_stdin_pipe().close(null);
            } catch {}
        }
        let killId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 3, () => {
            killId = 0;
            process.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        process.wait_async(null, () => {
            if (killId)
                GLib.source_remove(killId);
        });
    }

    // ---------- teardown ----------

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (globalThis[GLOBAL_KEY] === this)
            delete globalThis[GLOBAL_KEY];
        this._asyncCancellable.cancel();
        this._clearUnclaimed();
        if (this._syncId) {
            GLib.source_remove(this._syncId);
            this._syncId = 0;
        }
        if (this._hookedProto._createBackgroundActor === this._hook)
            this._hookedProto._createBackgroundActor = this._originalCreate;
        for (const [object, id] of this._signals) {
            try {
                object.disconnect(id);
            } catch {}
        }
        this._signals = [];
        this._loopWaiters.clear();
        this._owners.clear();
        if (isShellClosing())
            return;
        this._stopProcess();
        for (const entry of this._entries.values()) {
            if (entry.closeId)
                GLib.source_remove(entry.closeId);
            for (const layer of [...entry.layers])
                layer.destroy();
        }
        this._entries.clear();
    }
}
