// Gnome Optimize: the still copy of an animated Xcursor theme. Xcursor files
// are written by the test; themes live in a GLib.dir_make_tmp folder. The
// cursor action runs on a fake org.gnome.desktop.interface handle.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {frameCounts, firstFrames, buildStillTheme, isStillTheme, createCursorBackend}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/cursor.js';
import {Optimizer, parseSnapshot}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/actions.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const IMAGE = 0xfffd0002;
const COMMENT = 0xfffe0001;

/** Xcursor bytes; chunks: [{size, frame}] images (2×2, pixels = size*100+frame) or {comment} */
function xcur(chunks) {
    const bodies = chunks.map(c => {
        if (c.comment !== undefined) {
            const text = new TextEncoder().encode(c.comment);
            const b = new DataView(new ArrayBuffer(20 + text.length));
            b.setUint32(0, 20, true);
            b.setUint32(4, COMMENT, true);
            b.setUint32(8, 1, true);
            b.setUint32(12, 1, true);
            b.setUint32(16, text.length, true);
            new Uint8Array(b.buffer).set(text, 20);
            return {type: COMMENT, subtype: 1, bytes: new Uint8Array(b.buffer)};
        }
        const b = new DataView(new ArrayBuffer(36 + 16));
        [36, IMAGE, c.size, 1, 2, 2, 0, 0, 50].forEach((v, k) => b.setUint32(k * 4, v, true));
        for (let p = 0; p < 4; p++)
            b.setUint32(36 + p * 4, c.size * 100 + c.frame, true);
        return {type: IMAGE, subtype: c.size, bytes: new Uint8Array(b.buffer)};
    });
    const head = 16 + 12 * bodies.length;
    const total = head + bodies.reduce((n, c) => n + c.bytes.length, 0);
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    out.set([0x58, 0x63, 0x75, 0x72]);
    dv.setUint32(4, 16, true);
    dv.setUint32(8, 0x10000, true);
    dv.setUint32(12, bodies.length, true);
    let pos = head;
    bodies.forEach((c, k) => {
        dv.setUint32(16 + k * 12, c.type, true);
        dv.setUint32(20 + k * 12, c.subtype, true);
        dv.setUint32(24 + k * 12, pos, true);
        out.set(c.bytes, pos);
        pos += c.bytes.length;
    });
    return out;
}

const frames = (size, n) => Array.from({length: n}, (_, frame) => ({size, frame}));

/** the image chunks of a file, in TOC order: [{size, pixel}] */
function images(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const list = [];
    for (let k = 0; k < dv.getUint32(12, true); k++) {
        if (dv.getUint32(16 + k * 12, true) !== IMAGE)
            continue;
        const pos = dv.getUint32(24 + k * 12, true);
        list.push({size: dv.getUint32(pos + 8, true), pixel: dv.getUint32(pos + 36, true)});
    }
    return list;
}

function tmpDir() {
    return GLib.dir_make_tmp('gnome-optimize-XXXXXX');
}

function rmTree(path) {
    const file = Gio.File.new_for_path(path);
    const info = file.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const e = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let child;
        while ((child = e.next_file(null)))
            rmTree(`${path}/${child.get_name()}`);
    }
    file.delete(null);
}

function write(path, bytes) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, bytes);
}

function symlink(path, target) {
    Gio.File.new_for_path(path).make_symbolic_link(target, null);
}

function read(path) {
    return GLib.file_get_contents(path)[1];
}

function kind(path) {
    return Gio.File.new_for_path(path).query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
}

/** base theme T: wait (animated), watch → wait, left_ptr (still), hand → left_ptr; U: still only */
function themes(root) {
    const t = `${root}/share/icons/T/cursors`;
    write(`${t}/wait`, xcur([...frames(24, 3), ...frames(32, 3)]));
    symlink(`${t}/watch`, 'wait');
    write(`${t}/left_ptr`, xcur([{size: 24, frame: 0}]));
    symlink(`${t}/hand`, 'left_ptr');
    write(`${root}/share/icons/U/cursors/left_ptr`, xcur([{size: 24, frame: 0}]));
    return {searchDirs: [`${root}/share/icons`], outRoot: `${root}/out`};
}

function fakeInterface(theme) {
    const k = {value: theme, userSet: true, default: 'Adwaita'};
    return {
        k,
        has: key => key === 'cursor-theme',
        get: () => (k.userSet ? k.value : k.default),
        isUserSet: () => k.userSet,
        set(key, type, value) {
            k.value = value;
            k.userSet = true;
        },
        reset() {
            k.userSet = false;
        },
    };
}

function memoryStore() {
    return {
        text: '{}',
        read() {
            return this.text;
        },
        write(text) {
            this.text = text;
        },
    };
}

const POINTER = {
    id: 'still-busy-pointer', group: 'pointer', title: 'p', subtitle: '', tradeoff: '', loss: 'look',
    evidence: {kind: 'none', text: ''}, recommended: true, actions: [{kind: 'cursor'}],
};

export default [
    ['frame counts per nominal size', () => {
        eq([...frameCounts(xcur([...frames(24, 3), ...frames(32, 3)]))], [[24, 3], [32, 3]], 'counts');
    }],
    ['not an Xcursor file: no counts, no first frames', () => {
        const junk = new TextEncoder().encode('not a cursor at all');
        eq([...frameCounts(junk)], [], 'counts');
        eq(firstFrames(junk), null, 'first frames');
    }],
    ['first frames keeps the first image of each size in TOC order', () => {
        const input = xcur([
            {comment: 'made by hand'},
            {size: 24, frame: 0}, {size: 32, frame: 0},
            {size: 24, frame: 1}, {size: 32, frame: 1},
            {size: 24, frame: 2}, {size: 32, frame: 2},
        ]);
        const out = firstFrames(input);
        eq([...frameCounts(out)], [[24, 1], [32, 1]], 'one frame per size');
        eq(images(out), [{size: 24, pixel: 2400}, {size: 32, pixel: 3200}], 'first images, intact');
        eq(out.length, 16 + 2 * 12 + 2 * 52, 'comment dropped');
    }],
    ['a still file gives null', () => {
        eq(firstFrames(xcur([{size: 24, frame: 0}, {size: 32, frame: 0}])), null, 'still');
    }],
    ['buildStillTheme writes animated files, symlinks to animated files, index.theme and the marker', async () => {
        const root = tmpDir();
        try {
            const dirs = themes(root);
            const result = await buildStillTheme({base: 'T', ...dirs});
            eq(result, {name: 'T-static', animated: 2}, 'result');
            const out = `${dirs.outRoot}/T-static`;
            eq(kind(`${out}/cursors/wait`), Gio.FileType.REGULAR, 'wait is a file');
            eq([...frameCounts(read(`${out}/cursors/wait`))], [[24, 1], [32, 1]], 'wait still');
            eq(kind(`${out}/cursors/watch`), Gio.FileType.SYMBOLIC_LINK, 'watch is a link');
            eq(GLib.file_read_link(`${out}/cursors/watch`), 'wait', 'watch → wait');
            eq([kind(`${out}/cursors/left_ptr`), kind(`${out}/cursors/hand`)],
                [Gio.FileType.UNKNOWN, Gio.FileType.UNKNOWN], 'still names inherited, not copied');
            const index = new TextDecoder().decode(read(`${out}/index.theme`));
            assert(index.includes('Inherits=T\n'), index);
            eq(isStillTheme('T-static', dirs.outRoot)?.base, 'T', 'marker');
            eq(isStillTheme('T', dirs.outRoot), null, 'not a still theme');
        } finally {
            rmTree(root);
        }
    }],
    ['a theme without animation builds nothing', async () => {
        const root = tmpDir();
        try {
            const dirs = themes(root);
            eq(await buildStillTheme({base: 'U', ...dirs}), {name: 'U-static', animated: 0}, 'result');
            eq(kind(`${dirs.outRoot}/U-static`), Gio.FileType.UNKNOWN, 'no folder');
        } finally {
            rmTree(root);
        }
    }],
    ['build refuses to replace a folder it did not make', async () => {
        const root = tmpDir();
        try {
            const dirs = themes(root);
            write(`${dirs.outRoot}/T-static/cursors/mine`, xcur([{size: 24, frame: 0}]));
            let error = null;
            try {
                await buildStillTheme({base: 'T', ...dirs});
            } catch (e) {
                error = e;
            }
            assert(error && /not made by Gnome Optimize/.test(error.message), `error: ${error?.message}`);
            eq(kind(`${dirs.outRoot}/T-static/cursors/mine`), Gio.FileType.REGULAR, 'kept');
        } finally {
            rmTree(root);
        }
    }],
    ['cursor action: apply switches to <base>-static, restore switches back and removes the dir', async () => {
        const root = tmpDir();
        try {
            const dirs = themes(root);
            const iface = fakeInterface('T');
            const cursor = createCursorBackend({settings: iface, ...dirs});
            const store = memoryStore();
            const opt = new Optimizer({catalog: [POINTER], store, backends: {cursor}});
            await opt.apply(POINTER);
            eq(iface.get(), 'T-static', 'switched');
            eq(kind(`${dirs.outRoot}/T-static/index.theme`), Gio.FileType.REGULAR, 'built');
            eq(parseSnapshot(store.read())['still-busy-pointer'][0].prior, {theme: 'T', userSet: true}, 'prior');
            eq((await opt.status(POINTER)).applied, true, 'on');
            await opt.restore(POINTER);
            eq([iface.get(), iface.isUserSet()], ['T', true], 'back');
            eq(kind(`${dirs.outRoot}/T-static`), Gio.FileType.UNKNOWN, 'removed');
        } finally {
            rmTree(root);
        }
    }],
    ['cursor without a snapshot: restore switches to the base theme and removes the copy', async () => {
        const root = tmpDir();
        try {
            const dirs = themes(root);
            await buildStillTheme({base: 'T', ...dirs});
            const iface = fakeInterface('T-static');
            const cursor = createCursorBackend({settings: iface, ...dirs});
            const opt = new Optimizer({catalog: [POINTER], store: memoryStore(), backends: {cursor}});
            const st = await opt.status(POINTER);
            eq([st.applied, st.restorable], [true, true], 'on, restorable');
            await opt.restore(POINTER);
            eq(iface.get(), 'T', 'base theme');
            eq(kind(`${dirs.outRoot}/T-static`), Gio.FileType.UNKNOWN, 'removed');
        } finally {
            rmTree(root);
        }
    }],
    ['cursor action: a theme without animation is unavailable', async () => {
        const root = tmpDir();
        try {
            const dirs = themes(root);
            const cursor = createCursorBackend({settings: fakeInterface('U'), ...dirs});
            const st = await new Optimizer({catalog: [POINTER], store: memoryStore(), backends: {cursor}}).status(POINTER);
            eq(st.available, false, 'unavailable');
            assert(/U/.test(st.reason) && /animat/.test(st.reason), `reason: ${st.reason}`);
        } finally {
            rmTree(root);
        }
    }],
];
