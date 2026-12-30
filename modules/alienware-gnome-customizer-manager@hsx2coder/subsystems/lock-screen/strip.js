/**
 * Bottom status strip of the lock screen: now playing (MPRIS), weather (the
 * date menu's WeatherClient) and battery (UPower display device). An item with
 * no data hides; the strip hides when all three are empty.
 *
 * Sizes are the 1080p design values times `k` (logical screen height / 1080),
 * set as inline styles so text stays sharp at any resolution. Colours and the
 * remaining look live in the shell theme (hsx2-strip*, hsx2-stat*, hsx2-prog*).
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {MprisSource} from 'resource:///org/gnome/shell/ui/mpris.js';
import {loadInterfaceXML} from 'resource:///org/gnome/shell/misc/dbusUtils.js';

import {easeDelayed, releaseDelayed} from '../../../../lib/delayedEase.js';

const M = Clutter.AnimationMode;
const VI = (GLib.get_language_names()[0] ?? '').startsWith('vi');
const TEXT = VI
    ? {charging: 'Đang sạc', discharging: 'Đang dùng pin', full: 'Đã sạc đầy', pending: 'Chờ sạc', paused: 'Tạm dừng'}
    : {charging: 'Charging', discharging: 'On battery', full: 'Fully charged', pending: 'Not charging', paused: 'Paused'};

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';
const PowerProxy = Gio.DBusProxy.makeProxyWrapper(loadInterfaceXML('org.freedesktop.UPower.Device'));
// UPower.DeviceState
const CHARGING = 1, DISCHARGING = 2, FULL = 4, PENDING_CHARGE = 5;

const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_PLAYER = 'org.mpris.MediaPlayer2.Player';

const sf = () => St.ThemeContext.get_for_stage(global.stage).scale_factor;
const capitalize = s => s ? s[0].toLocaleUpperCase() + s.slice(1) : s;

// GNOME's MprisSource has no destroy(): its NameOwnerChanged subscription and
// the players it builds stay alive after the last reference is dropped, so a
// new one per StatusSources left an extra live source (and a player proxy per
// MPRIS app) behind on every style rebuild. One shared source, as the shell's
// own media section does; StatusSources only connects/disconnects to it.
let sharedMpris = null;
const getMprisSource = () => (sharedMpris ??= new MprisSource());

/** Data for the strip. Lives as long as the lock-screen style, across locks. */
export class StatusSources {
    constructor() {
        this._listeners = new Set();
        this._mpris = getMprisSource();
        this._mpris.connectObject(
            'player-added', (_s, player) => {
                player.connectObject('changed', () => this._emit(), this);
                this._emit();
            },
            'player-removed', (_s, player) => {
                player.disconnectObject(this);
                this._emit();
            }, this);
        // a shared source already announced the players it has
        for (const player of this._mpris.players)
            player.connectObject('changed', () => this._emit(), this);
        this._power = null;
        this._cancellable = new Gio.Cancellable();
        new PowerProxy(Gio.DBus.system, UPOWER_BUS, UPOWER_PATH, (proxy, error) => {
            if (error || this._destroyed)
                return;
            this._power = proxy;
            proxy.connectObject('g-properties-changed', () => this._emit(), this);
            this._emit();
        }, this._cancellable);
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        this._mpris.disconnectObject(this);
        for (const p of this._mpris.players)
            p.disconnectObject(this);
        this._power?.disconnectObject(this);
        this._power = null;
        this._unwatchWeather();
        this._listeners.clear();
    }

    subscribe(fn) {
        this._listeners.add(fn);
        this._watchWeather();
        return () => {
            this._listeners.delete(fn);
            // nobody shows the weather any more: stop waking up for it
            if (!this._listeners.size)
                this._unwatchWeather();
        };
    }

    _emit() {
        for (const fn of this._listeners) {
            try {
                fn();
            } catch (e) {
                logError(e, '[GCM] lock screen strip');
            }
        }
    }

    // GNOME's own client from the date menu: same location and units as the panel
    get _weatherClient() {
        return Main.panel?.statusArea?.dateMenu?._weatherItem?._weatherClient ?? null;
    }

    // Called on subscribe and again from weather(): the date menu's client
    // may not exist yet when the first strip subscribes, and the old one-shot
    // watch then never attached (the weather item stayed stale for the
    // lifetime of the style). A different client replaces the old watch.
    _watchWeather() {
        if (this._destroyed || !this._listeners.size)
            return;
        const client = this._weatherClient;
        if (client === this._weatherClientRef)
            return;
        this._unwatchWeather();
        if (!client)
            return;
        this._weatherClientRef = client;
        this._weatherId = client.connect('changed', () => this._emit());
    }

    _unwatchWeather() {
        if (this._weatherId)
            this._weatherClientRef?.disconnect(this._weatherId);
        this._weatherId = 0;
        this._weatherClientRef = null;
    }

    music() {
        const players = this._mpris.players;
        const player = players.find(p => p.status === 'Playing') ??
            players.find(p => p.status === 'Paused');
        if (!player || !player.trackTitle)
            return null;
        let length = 0;
        try {
            length = Number(player._playerProxy?.Metadata?.['mpris:length']?.deepUnpack() ?? 0);
        } catch {}
        return {
            title: player.trackTitle,
            artist: (player.trackArtists ?? []).join(', '),
            playing: player.status === 'Playing',
            busName: player._busName,
            length,
        };
    }

    weather() {
        this._watchWeather();
        const client = this._weatherClient;
        if (!client?.available || !client.hasLocation || client.loading)
            return null;
        const {info} = client;
        if (!info?.is_valid())
            return null;
        const temp = info.get_temp_summary().replace(/\s*°\s*[CF]?$/u, '°');
        let cond = info.get_conditions();
        if (!cond || cond === '-')
            cond = info.get_sky();
        let place = null;
        try {
            place = info.get_location()?.get_city_name();
        } catch {}
        place ||= info.get_location_name() ?? '';
        return {
            title: `${temp}  ${place}`.trim(),
            sub: capitalize(cond && cond !== '-' ? cond : ''),
            icon: info.get_symbolic_icon_name() || 'weather-clear-symbolic',
        };
    }

    battery() {
        const p = this._power;
        if (!p?.IsPresent)
            return null;
        const state = p.State;
        const sub = state === CHARGING ? TEXT.charging
            : state === FULL ? TEXT.full
                : state === PENDING_CHARGE ? TEXT.pending
                    : state === DISCHARGING ? TEXT.discharging : '';
        return {
            title: `${Math.round(p.Percentage)}%`,
            sub,
            icon: p.IconName || 'battery-symbolic',
        };
    }
}

export class LockStatusStrip {
    constructor(sources, k) {
        this._sources = sources;
        const px = n => Math.round(n * k);
        this._px = px;

        this.actor = new St.Widget({
            style_class: 'hsx2-strip',
            layout_manager: new Clutter.BinLayout(),
            style: `height: ${px(128)}px;`,
            x_expand: true, y_expand: true,
            y_align: Clutter.ActorAlign.END,
        });
        // hairline across the top, 96px in from each side
        this._line = new St.Widget({
            style_class: 'hsx2-strip-line',
            style: `margin: 0 ${px(96)}px;`,
            x_expand: true, y_expand: true,
            y_align: Clutter.ActorAlign.START,
        });
        this._line.set_pivot_point(0.5, 0.5);
        this.actor.add_child(this._line);

        this._stats = new St.BoxLayout({
            style_class: 'hsx2-stats',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.actor.add_child(this._stats);

        this._music = this._item('audio-x-generic-symbolic', true);
        this._weather = this._item('weather-clear-symbolic', false);
        this._battery = this._item('battery-symbolic', false);

        this._pollId = 0;
        this._posCancellable = null;
        this._posInFlight = false;
        this._lastFillWidth = -1;
        this._screenOff = false;
        this._powerSaveCancellable = null;
        this._parentActor = null;
        this._parentOpacityId = 0;

        this._monitorManager = global.backend?.get_monitor_manager?.() ?? null;
        this._monitorManager?.connectObject('power-save-mode-changed', () => this._syncPowerSaveMode(), this);
        this._syncPowerSaveMode();

        this._unsubscribe = sources.subscribe(() => this.update());
        this.actor.connect('notify::mapped', () => this._syncPoll());
        this.actor.connect('notify::visible', () => this._syncPoll());
        this.actor.connect('parent-set', () => this._watchParent());
        this.actor.connect('destroy', () => this._cleanup());
        this._watchParent();
        this.update();
    }

    destroy() {
        this.actor.destroy();
    }

    _cleanup() {
        this._unsubscribe?.();
        this._unsubscribe = null;
        this._unwatchParent();
        this._monitorManager?.disconnectObject(this);
        this._monitorManager = null;
        this._powerSaveCancellable?.cancel();
        this._powerSaveCancellable = null;
        this._posCancellable?.cancel();
        this._posCancellable = null;
        this._posInFlight = false;
        this._stopPoll();
    }

    _watchParent() {
        const parent = this.actor.get_parent();
        if (parent === this._parentActor)
            return;
        this._unwatchParent();
        if (!parent)
            return;
        this._parentActor = parent;
        this._parentOpacityId = parent.connect('notify::opacity', () => this._syncPoll());
    }

    _unwatchParent() {
        if (this._parentActor && this._parentOpacityId) {
            try {
                this._parentActor.disconnect(this._parentOpacityId);
            } catch {}
        }
        this._parentActor = null;
        this._parentOpacityId = 0;
    }

    _syncPowerSaveMode() {
        this._powerSaveCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._powerSaveCancellable = cancellable;
        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            500,
            cancellable,
            (conn, res) => {
                if (cancellable.is_cancelled() || !this._unsubscribe)
                    return;
                try {
                    const [mode] = conn.call_finish(res).recursiveUnpack();
                    const off = Number(mode) !== 0;
                    if (off !== this._screenOff) {
                        this._screenOff = off;
                        this._syncPoll();
                    }
                } catch {}
            },
        );
    }

    _item(iconName, withProgress) {
        const px = this._px;
        const box = new St.BoxLayout({
            style_class: 'hsx2-stat',
            style: `spacing: ${px(16)}px; padding: 0 ${px(44)}px;`,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        const icon = new St.Icon({
            style_class: 'hsx2-stat-icon',
            icon_name: iconName,
            style: `icon-size: ${px(26)}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const text = new St.BoxLayout({
            style_class: 'hsx2-stat-text',
            orientation: Clutter.Orientation.VERTICAL,
            style: `spacing: ${px(4)}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({style_class: 'hsx2-stat-title', style: `font-size: ${px(19)}px; max-width: ${px(280)}px;`});
        const sub = new St.Label({style_class: 'hsx2-stat-sub', style: `font-size: ${px(13)}px; max-width: ${px(280)}px;`});
        text.add_child(title);
        text.add_child(sub);
        let prog = null, fill = null;
        if (withProgress) {
            prog = new St.Widget({
                style_class: 'hsx2-prog',
                layout_manager: new Clutter.BinLayout(),
                style: `width: ${px(120)}px; margin-top: ${px(4)}px;`,
            });
            fill = new St.Widget({style_class: 'hsx2-prog-fill', x_align: Clutter.ActorAlign.START, width: 0});
            prog.add_child(fill);
            text.add_child(prog);
        }
        box.add_child(icon);
        box.add_child(text);
        this._stats.add_child(box);
        return {box, icon, title, sub, prog, fill};
    }

    update() {
        const music = this._sources.music();
        const weather = this._sources.weather();
        const battery = this._sources.battery();

        const m = this._music;
        m.box.visible = !!music;
        this._track = music;
        if (music) {
            m.title.text = music.title;
            m.sub.text = music.playing ? music.artist : [TEXT.paused, music.artist].filter(Boolean).join(' · ');
            m.prog.visible = music.length > 0;
            this._position();
        } else {
            this._lastFillWidth = -1;
            this._stopPoll();
        }

        const w = this._weather;
        w.box.visible = !!weather;
        if (weather) {
            w.title.text = weather.title;
            w.sub.text = weather.sub;
            w.sub.visible = !!weather.sub;
            w.icon.icon_name = weather.icon;
        }

        const b = this._battery;
        b.box.visible = !!battery;
        if (battery) {
            b.title.text = battery.title;
            b.sub.text = battery.sub;
            b.sub.visible = !!battery.sub;
            b.icon.icon_name = battery.icon;
        }

        // the first shown item has no separator on its left
        let first = true;
        for (const it of [m, w, b]) {
            if (it.box.visible && first) {
                it.box.add_style_class_name('hsx2-first');
                first = false;
            } else {
                it.box.remove_style_class_name('hsx2-first');
            }
        }
        this.actor.visible = !first;
        this._syncPoll();
    }

    _shouldPoll() {
        if (!this._unsubscribe || this._screenOff)
            return false;
        const track = this._track;
        if (!track?.playing || !(track.length > 0))
            return false;
        if (!this.actor.visible || !this.actor.mapped)
            return false;
        const parent = this.actor.get_parent();
        if (parent && parent.opacity === 0)
            return false;
        return true;
    }

    _syncPoll() {
        if (this._shouldPoll()) {
            const wasPolling = this._pollId !== 0;
            this._startPoll();
            if (!wasPolling)
                this._position();
        } else {
            this._stopPoll();
        }
    }

    // MPRIS does not signal Position changes, so poll it once a second while
    // playing AND visible on an active display (never when DPMS-off or hidden).
    _startPoll() {
        if (this._pollId)
            return;
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (!this._shouldPoll()) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._position();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPoll() {
        if (this._pollId)
            GLib.source_remove(this._pollId);
        this._pollId = 0;
    }

    _position() {
        const track = this._track;
        if (!track?.busName || !(track.length > 0) || this._screenOff || this._posInFlight)
            return;
        this._posCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._posCancellable = cancellable;
        this._posInFlight = true;
        Gio.DBus.session.call(track.busName, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [MPRIS_PLAYER, 'Position']), null,
            Gio.DBusCallFlags.NONE, 500, cancellable, (conn, res) => {
                this._posInFlight = false;
                if (cancellable.is_cancelled() || !this._unsubscribe)
                    return;
                try {
                    const [pos] = conn.call_finish(res).recursiveUnpack();
                    const frac = Math.max(0, Math.min(1, Number(pos) / track.length));
                    const w = Math.round(this._px(120) * sf() * frac);
                    if (w !== this._lastFillWidth) {
                        this._lastFillWidth = w;
                        this._music.fill.width = w;
                    }
                } catch {}
            });
    }

    intro() {
        releaseDelayed(this._line);
        this._line.remove_all_transitions();
        this._line.scale_x = 0;
        easeDelayed(this._line, {scale_x: 1, delay: 300, duration: 900, mode: M.EASE_OUT_CUBIC});
        const s = this._stats;
        releaseDelayed(s);
        s.remove_all_transitions();
        s.set({opacity: 0, translation_y: 10 * sf()});
        easeDelayed(s, {opacity: 255, translation_y: 0, delay: 350, duration: 700, mode: M.EASE_OUT_CUBIC});
    }
}
