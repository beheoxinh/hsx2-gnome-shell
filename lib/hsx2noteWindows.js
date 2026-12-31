import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import {location, restore, validId, watchPlacement} from './hsx2notePlacement.js';

const APP = 'com.hsx2note.sticky';
const CAPABILITY = 'com.hsx2note.Placement.AlienwareSuite';

function outputs(win) {
    const display = global.display;
    const backend = global.backend ?? display.get_context().get_backend();
    const logical = backend.get_monitor_manager().get_logical_monitors?.() ?? [];
    return Array.from({length: display.get_n_monitors()}, (_, index) => {
        const monitor = logical.find(m => m.get_number() === index)?.get_monitors()[0];
        const serial = monitor?.get_serial();
        const connector = monitor?.get_connector() ?? display.get_monitor_plug_name?.(index) ?? null;
        const key = serial && serial !== '0' && serial !== 'unknown'
            ? [monitor.get_vendor(), monitor.get_product(), serial].join(':') : connector;
        return {index, key, connector, area: win.get_work_area_for_monitor(index)};
    });
}

function normal(win) {
    return !win.minimized && !win.is_fullscreen() &&
        !(win.get_maximize_flags?.() ?? win.get_maximized?.() ?? win.is_maximized?.());
}

class NoteWindows {
    constructor() {
        this._windows = new Map();
        const dir = GLib.build_filenamev([GLib.get_user_config_dir(), 'hsx2note', 'positions-gnome']);
        this._dir = Gio.File.new_for_path(dir);
        this._map = global.window_manager.connect('map', (_, actor) => this._watch(actor.meta_window));
        try {
            for (const actor of global.get_window_actors())
                this._watch(actor.meta_window);
            // Settings checks the running capability, not the version installed on disk.
            this._owner = Gio.DBus.session.own_name(CAPABILITY, Gio.BusNameOwnerFlags.NONE, null, null);
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _watch(win) {
        try {
            if (!win || this._windows.has(win) || win.get_window_type() !== Meta.WindowType.NORMAL ||
                win.get_client_type() !== Meta.WindowClientType.WAYLAND || win.get_gtk_application_id() !== APP)
                return;
            const name = win.get_gtk_unique_bus_name();
            const path = win.get_gtk_window_object_path();
            if (!name || !path)
                return;
            const t = {signals: [], timer: 0, retry: 0, file: null, last: null};
            this._windows.set(win, t);
            t.signals.push(win.connect('unmanaged', () => this._forget(win)));
            const group = Gio.DBusActionGroup.get(Gio.DBus.session, name, path);
            group.list_actions();
            let attempts = 0;
            t.retry = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                try {
                    const key = group.get_action_state('placement-id')?.unpack();
                    if (!validId(key) && ++attempts < 40)
                        return GLib.SOURCE_CONTINUE;
                    t.retry = 0;
                    if (validId(key)) {
                        t.file = this._dir.get_child(`${key}.json`);
                        this._place(win, t);
                    } else {
                        this._forget(win);
                    }
                } catch (e) {
                    t.retry = 0;
                    this._forget(win);
                    console.warn(`[Hsx2Note] ${e.message}`);
                }
                return GLib.SOURCE_REMOVE;
            });
        } catch (e) {
            this._forget(win);
            console.warn(`[Hsx2Note] ${e.message}`);
        }
    }

    _place(win, t) {
        let saved = null;
        try {
            saved = JSON.parse(new TextDecoder().decode(t.file.load_contents(null)[1]));
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.warn(`[Hsx2Note] ${e.message}`);
        }
        const screens = outputs(win);
        const target = restore(saved, screens, global.display.get_primary_monitor(), win.get_frame_rect());
        if (target && normal(win)) {
            if (target.index !== win.get_monitor())
                win.move_to_monitor(target.index);
            win.move_frame(true, target.x, target.y);
        }
        const capture = () => {
            if (!normal(win) || t.timer)
                return;
            // Coalesce motion *before* enumerating monitors, not just before writing.
            t.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                t.timer = 0;
                this._save(win, t);
                return GLib.SOURCE_REMOVE;
            });
        };
        for (const signal of ['position-changed', 'size-changed'])
            t.signals.push(win.connect(signal, capture));
        if (!saved?.key || screens.some(s => s.key === saved.key))
            capture();
    }

    _save(win, t) {
        try {
            if (!normal(win))
                return;
            const screen = outputs(win).find(m => m.index === win.get_monitor());
            const pos = screen && location(screen, win.get_frame_rect());
            if (!pos)
                return;
            const json = JSON.stringify(pos);
            if (json === t.last)
                return;
            if (!this._ready) {
                if (GLib.mkdir_with_parents(this._dir.get_path(), 0o700) !== 0)
                    throw new Error('Cannot create the window placement folder');
                this._ready = true;
            }
            this._write(t, json);
        } catch (e) {
            console.warn(`[Hsx2Note] ${e.message}`);
        }
    }

    _write(t, json) {
        try {
            t.file.replace_contents(new TextEncoder().encode(json), null, false, Gio.FileCreateFlags.PRIVATE, null);
            t.last = json;
        } catch (e) {
            console.warn(`[Hsx2Note] ${e.message}`);
        }
    }

    _forget(win) {
        const t = this._windows.get(win);
        if (!t)
            return;
        this._windows.delete(win);
        for (const signal of t.signals)
            win.disconnect(signal);
        if (t.retry)
            GLib.Source.remove(t.retry);
        if (t.timer) {
            GLib.Source.remove(t.timer);
            this._save(win, t);
        }
    }

    destroy() {
        global.window_manager.disconnect(this._map);
        for (const win of this._windows.keys())
            this._forget(win);
        if (this._owner)
            Gio.DBus.session.unown_name(this._owner);
    }
}

export function startNotePlacement(manager, states) {
    return watchPlacement(manager, states, () => {
        const service = new NoteWindows();
        return () => service.destroy();
    });
}
