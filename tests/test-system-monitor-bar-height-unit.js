// Headless unit: the disk-usage bar chart's height. The real Graph and Bar
// classes are cut from the source and run against fakes for St and Gio.
import GLib from 'gi://GLib';

const SOURCE = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';
const THICKNESS = 15;
const WIDTH = 300;

function slice(path, from, to) {
    const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const start = source.indexOf(from), end = source.indexOf(to, start);
    if (start === -1 || end === -1)
        throw new Error(`${path}: no block ${from} .. ${to}`);
    return source.slice(start, end);
}

function emitter(target) {
    const handlers = new Map();
    let next = 0;
    return Object.assign(target, {
        connect(signal, fn) {
            handlers.set(++next, [signal, fn]);
            return next;
        },
        disconnect(id) { handlers.delete(id); },
        emit(signal, ...args) {
            for (const [name, fn] of [...handlers.values()]) {
                if (name === signal)
                    fn(target, ...args);
            }
        },
    });
}

function makeBar({mounts = ['/'], scale = 1, textScaling = 1} = {}) {
    // Clutter keeps what was last set; sizeSets counts every request
    const actor = emitter({
        visible: true, width: null, height: null, sizeSets: 0, repaints: 0,
        set_width(value) { this.width = value; this.sizeSets++; },
        set_height(value) { this.height = value; this.sizeSets++; },
        queue_repaint() { this.repaints++; },
        get_surface_size() { return [this.width, this.height]; },
        get_context: () => new Proxy({}, {get: () => () => {}}),
        get_parent: () => null,
        destroy() { this.emit('destroy'); },
    });
    const theme = emitter({scale_factor: scale});
    const desktop = emitter({value: textScaling, get_double() { return this.value; }});
    const listeners = new Set();

    const Bar = new Function('St', 'Gio', 'GLib', 'global', 'color_from_string', 'format_bytes',
        `${slice(SOURCE, 'const Graph = class SystemMonitor_Graph', 'const Pie = class')}\nreturn Bar;`)(
        {
            DrawingArea: function () { return actor; },
            ThemeContext: {get_for_stage: () => theme},
        },
        {
            Cancellable: class { cancel() {} is_cancelled() { return false; } },
            Settings: function () { return desktop; },
        },
        {get_monotonic_time: () => 0},
        {stage: {}},
        value => value,
        String);

    const bar = new Bar({
        _Style: {
            get: name => name,
            bar_width: () => WIDTH,
            bar_thickness: () => THICKNESS,
            bar_fontsize: () => 14,
        },
        _MountsMonitor: {
            get_mounts: () => mounts,
            add_listener: fn => listeners.add(fn),
            remove_listener: fn => listeners.delete(fn),
        },
    });

    return {
        bar, actor, listeners,
        setMounts(next) {
            for (const fn of listeners)
                fn(next);
        },
        setScale(value) {
            theme.scale_factor = value;
            theme.emit('notify::scale-factor');
        },
        setTextScaling(value) {
            desktop.value = value;
            desktop.emit('changed::text-scaling-factor', 'text-scaling-factor');
        },
    };
}

const expected = (mounts, scale = 1, textScaling = 1) =>
    mounts * 3 * THICKNESS * scale * textScaling;

export function run({assertEqual}) {
    return [
        ['bar height: painting sets no size', () => {
            const {bar, actor} = makeBar({mounts: ['/', '/data']});
            const before = actor.sizeSets;
            bar._draw();
            assertEqual(actor.sizeSets, before, 'size requests made while painting');
        }],
        ['bar height: correct before the first paint, also when scaled', () => {
            const {actor} = makeBar({mounts: ['/', '/data'], scale: 2, textScaling: 1.25});
            assertEqual(actor.height, expected(2, 2, 1.25), 'height');
            assertEqual(actor.width, WIDTH * 2 * 1.25, 'width');
        }],
        ['bar height: follows a mount added and removed', () => {
            const {actor, setMounts} = makeBar();
            setMounts(['/', '/media/usb']);
            assertEqual(actor.height, expected(2), 'after add');
            setMounts(['/']);
            assertEqual(actor.height, expected(1), 'after remove');
            setMounts([]);
            assertEqual(actor.height, 0, 'no mounts');
        }],
        ['bar height: kept through a scale-factor change', () => {
            const {actor, setScale} = makeBar({mounts: ['/', '/data'], textScaling: 1.25});
            setScale(2);
            assertEqual(actor.height, expected(2, 2, 1.25), 'height');
            assertEqual(actor.width, WIDTH * 2 * 1.25, 'width');
        }],
        ['bar height: kept through a text-scaling change', () => {
            const {actor, setTextScaling} = makeBar({mounts: ['/', '/data'], scale: 2});
            setTextScaling(1.5);
            assertEqual(actor.height, expected(2, 2, 1.5), 'height');
        }],
        ['bar height: a mount added after both changes uses them', () => {
            const {actor, setMounts, setScale, setTextScaling} = makeBar();
            setScale(2);
            setTextScaling(1.5);
            setMounts(['/', '/media/usb', '/media/disk']);
            assertEqual(actor.height, expected(3, 2, 1.5), 'height');
        }],
        ['bar height: a mount change after the actor is gone touches nothing', () => {
            const {bar, actor, listeners, setMounts} = makeBar();
            actor.destroy();
            const before = [actor.sizeSets, actor.repaints].join();
            setMounts(['/', '/media/usb']);
            assertEqual([actor.sizeSets, actor.repaints].join(), before, 'calls on a dead actor');
            bar.destroy();
            assertEqual(listeners.size, 0, 'mounts listeners left');
        }],
    ];
}
