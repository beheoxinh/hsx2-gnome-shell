// In-process unit tests: no Shell, GTK, subprocess, service, or display access.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function emitter(extra = {}) {
    let nextId = 1;
    const handlers = new Map();
    return Object.assign({
        handlers,
        connect(name, callback) {
            const id = nextId++;
            handlers.set(id, {name, callback});
            return id;
        },
        connect_after(name, callback) {
            return this.connect(name, callback);
        },
        disconnect(id) {
            handlers.delete(id);
        },
        emit(name, ...args) {
            for (const {name: event, callback} of [...handlers.values()]) {
                if (event === name)
                    callback(this, ...args);
            }
        },
    }, extra);
}

function fixture() {
    const path = `${GLib.get_current_dir()}/modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js`;
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    const source = new TextDecoder().decode(bytes);
    const display = emitter();
    const overview = emitter({visibleTarget: false});
    let skipped = 0;
    const Main = {overview, wm: {skipNextEffect() { skipped++; }}};
    const fakeGlobal = {display, window_manager: emitter()};
    const Emulator = new Function('Meta', 'GLib', 'Main', 'global',
        `${source.slice(source.indexOf('export class EmulateX11WindowType')).replace('export class', 'class')}\nreturn EmulateX11WindowType;`
    )({is_wayland_compositor: () => true}, {}, Main, fakeGlobal);
    const manager = new Emulator();
    manager.setWaylandClient({query_window_belongs_to: () => true});
    const win = emitter({title: '', get_title() { return this.title; }, get_compositor_private: () => ({})});
    return {manager, display, win, skipped: () => skipped};
}

export function run({assertEqual}) {
    return [
        ['unit DING disable releases pending identity watchers before map', () => {
            const f = fixture();
            f.manager.enable();
            f.display.emit('window-created', f.win);
            assertEqual(f.win.handlers.size, 2, 'late title is watched');
            f.manager.disable();
            assertEqual(f.win.handlers.size, 0, 'disable must release pre-map window signals');
            f.win.title = 'Desktop Icons 0';
            f.win.emit('notify::title');
            assertEqual(f.skipped(), 0, 'disabled manager must not change WM effects');
        }],
        ['unit DING pending identity releases signals on title resolution', () => {
            const f = fixture();
            f.manager.enable();
            f.display.emit('window-created', f.win);
            f.win.title = 'Desktop Icons 0';
            f.win.emit('notify::title');
            assertEqual(f.skipped(), 1, 'late desktop title suppresses the map effect');
            assertEqual(f.win.handlers.size, 0, 'successful title match disconnects both signals');
            f.manager.disable();
        }],
        ['unit DING pending identity releases signals on unmanaged and across cycles', () => {
            const f = fixture();
            for (let cycle = 0; cycle < 3; cycle++) {
                f.manager.enable();
                f.display.emit('window-created', f.win);
                f.win.emit('unmanaged');
                assertEqual(f.win.handlers.size, 0, 'unmanaged window releases identity signals');
                f.manager.disable();
                assertEqual(f.display.handlers.size, 0, 'global display signals are released');
            }
        }],
        ['unit DING ready desktop title installs no pending watchers', () => {
            const f = fixture();
            f.manager.enable();
            f.win.title = 'Desktop Icons 0';
            f.display.emit('window-created', f.win);
            assertEqual(f.win.handlers.size, 0, 'ready identity needs no signal watchers');
            assertEqual(f.skipped(), 1, 'ready desktop title suppresses the map effect');
            f.manager.disable();
        }],
    ];
}
