/**
 * Gnome Optimize › a still copy of an animated pointer theme. Prefs only.
 *
 * An Xcursor file holds, per nominal size, one image per animation frame. The
 * still copy keeps the first frame of each size, so the "busy" pointer keeps
 * its shape but no longer animates: the shell then has no cursor frames to
 * repaint while an app starts. Only the animated names are written; the
 * generated theme inherits every other name from the base theme.
 *
 * Output: <outRoot>/<base>-static/{index.theme, .gnome-optimize, cursors/…}.
 * The marker file .gnome-optimize says the folder is ours; nothing without it
 * is ever replaced or deleted.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'read_async', 'read_finish');
Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async', 'enumerate_children_finish');
Gio._promisify(Gio.File.prototype, 'make_symbolic_link_async', 'make_symbolic_link_finish');
Gio._promisify(Gio.File.prototype, 'delete_async', 'delete_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async', 'next_files_finish');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');
Gio._promisify(Gio.InputStream.prototype, 'close_async', 'close_finish');

const IMAGE = 0xfffd0002;
const MARKER = '.gnome-optimize';
const SUFFIX = '-static';
const MAX_LINKS = 16;
const MAX_TOC_BYTES = 1 << 20; // a real table of contents is a few kB
const NOFOLLOW = Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS;

function view(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** @returns {{dv: DataView, toc: {type, subtype, pos}[]}|null} null when not Xcursor */
function parseToc(bytes) {
    if (!bytes || bytes.length < 16 || bytes[0] !== 0x58 || bytes[1] !== 0x63 || bytes[2] !== 0x75 || bytes[3] !== 0x72)
        return null;
    const dv = view(bytes);
    const head = dv.getUint32(4, true);
    const ntoc = dv.getUint32(12, true);
    if (head < 16 || head + ntoc * 12 > bytes.length)
        return null;
    const toc = [];
    for (let k = 0; k < ntoc; k++) {
        const at = head + k * 12;
        toc.push({type: dv.getUint32(at, true), subtype: dv.getUint32(at + 4, true), pos: dv.getUint32(at + 8, true)});
    }
    return {dv, toc};
}

/**
 * Images per nominal size. Needs only the header and the table of contents.
 * @param {Uint8Array} bytes
 * @returns {Map<number, number>} empty when the bytes are not an Xcursor file
 */
export function frameCounts(bytes) {
    const counts = new Map();
    for (const e of parseToc(bytes)?.toc ?? []) {
        if (e.type === IMAGE)
            counts.set(e.subtype, (counts.get(e.subtype) ?? 0) + 1);
    }
    return counts;
}

/**
 * The file with only the first image (in TOC order) of each nominal size.
 * Image chunks are copied byte for byte; comment chunks are dropped.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array|null} null when no size has more than one image
 */
export function firstFrames(bytes) {
    const parsed = parseToc(bytes);
    if (!parsed || ![...frameCounts(bytes).values()].some(n => n > 1))
        return null;
    const {dv, toc} = parsed;
    const seen = new Set();
    const chunks = [];
    for (const e of toc) {
        if (e.type !== IMAGE || seen.has(e.subtype))
            continue;
        seen.add(e.subtype);
        if (e.pos + 36 > bytes.length)
            throw new Error('The cursor file is cut short');
        const length = dv.getUint32(e.pos, true) + dv.getUint32(e.pos + 16, true) * dv.getUint32(e.pos + 20, true) * 4;
        if (e.pos + length > bytes.length)
            throw new Error('The cursor file is cut short');
        chunks.push({subtype: e.subtype, data: bytes.subarray(e.pos, e.pos + length)});
    }
    const head = 16 + chunks.length * 12;
    const out = new Uint8Array(head + chunks.reduce((n, c) => n + c.data.length, 0));
    const o = view(out);
    out.set(bytes.subarray(0, 4));
    o.setUint32(4, 16, true);
    o.setUint32(8, dv.getUint32(8, true), true);
    o.setUint32(12, chunks.length, true);
    let pos = head;
    chunks.forEach((c, k) => {
        o.setUint32(16 + k * 12, IMAGE, true);
        o.setUint32(20 + k * 12, c.subtype, true);
        o.setUint32(24 + k * 12, pos, true);
        out.set(c.data, pos);
        pos += c.data.length;
    });
    return out;
}

function isDir(path) {
    return GLib.file_test(path, GLib.FileTest.IS_DIR);
}

/** first <dir>/<base> that has a cursors folder, in search order */
export function findThemeDir(base, searchDirs) {
    if (!base || base.includes('/'))
        return null;
    return searchDirs.map(d => `${d}/${base}`).find(d => isDir(`${d}/cursors`)) ?? null;
}

/** @returns {object|null} the marker ({base, mtime}) when <outRoot>/<name> is ours */
export function isStillTheme(name, outRoot) {
    if (!name || name.includes('/'))
        return null;
    try {
        const [, bytes] = GLib.file_get_contents(`${outRoot}/${name}/${MARKER}`);
        const marker = JSON.parse(new TextDecoder().decode(bytes));
        return typeof marker?.base === 'string' ? marker : null;
    } catch {
        return null;
    }
}

/** newest modification time (seconds) of a theme's cursors folder */
function cursorsMtime(dir) {
    const info = Gio.File.new_for_path(`${dir}/cursors`).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
    return info.get_attribute_uint64('time::modified');
}

async function listDir(path) {
    const e = await Gio.File.new_for_path(path).enumerate_children_async(
        'standard::name,standard::type,standard::symlink-target', NOFOLLOW, GLib.PRIORITY_DEFAULT, null);
    const all = [];
    for (;;) {
        const infos = await e.next_files_async(64, GLib.PRIORITY_DEFAULT, null);
        if (!infos.length)
            break;
        all.push(...infos);
    }
    return all;
}

/** the path a name finally points to, following symlinks; null when broken */
function resolve(path) {
    for (let n = 0; n < MAX_LINKS; n++) {
        const file = Gio.File.new_for_path(path);
        const type = file.query_file_type(NOFOLLOW, null);
        if (type === Gio.FileType.REGULAR)
            return path;
        if (type !== Gio.FileType.SYMBOLIC_LINK)
            return null;
        const target = file.query_info('standard::symlink-target', NOFOLLOW, null).get_symlink_target();
        path = GLib.canonicalize_filename(target, GLib.path_get_dirname(path));
    }
    return null;
}

/** the first `size` bytes of a file, fewer when it is shorter */
async function readPrefix(path, size) {
    const stream = await Gio.File.new_for_path(path).read_async(GLib.PRIORITY_DEFAULT, null);
    try {
        const parts = [];
        let got = 0;
        while (got < size) {
            const chunk = (await stream.read_bytes_async(size - got, GLib.PRIORITY_DEFAULT, null)).toArray();
            if (!chunk.length)
                break;
            parts.push(chunk);
            got += chunk.length;
        }
        const out = new Uint8Array(got);
        let at = 0;
        for (const p of parts) {
            out.set(p, at);
            at += p.length;
        }
        return out;
    } finally {
        await stream.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
    }
}

/** true when the file is an Xcursor file with more than one image of a size */
async function isAnimated(path) {
    const head = await readPrefix(path, 16);
    if (!parseToc(head) && head.length === 16 && head[0] === 0x58) {
        const size = view(head).getUint32(4, true) + view(head).getUint32(12, true) * 12;
        if (size > MAX_TOC_BYTES)
            return false;
        return [...frameCounts(await readPrefix(path, size)).values()].some(n => n > 1);
    }
    return false;
}

/** names of a theme's cursors whose file is animated: [{name, resolved}] */
async function animatedNames(dir) {
    const cursors = `${dir}/cursors`;
    const found = [];
    for (const info of await listDir(cursors)) {
        const name = info.get_name();
        const resolved = resolve(`${cursors}/${name}`);
        if (resolved && await isAnimated(resolved).catch(() => false))
            found.push({name, resolved, link: info.get_file_type() === Gio.FileType.SYMBOLIC_LINK});
    }
    return found;
}

async function writeFile(path, bytes) {
    await Gio.File.new_for_path(path).replace_contents_bytes_async(
        new GLib.Bytes(bytes), null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
}

async function removeTree(path) {
    const file = Gio.File.new_for_path(path);
    if (file.query_file_type(NOFOLLOW, null) === Gio.FileType.DIRECTORY) {
        for (const info of await listDir(path))
            await removeTree(`${path}/${info.get_name()}`);
    }
    await file.delete_async(GLib.PRIORITY_DEFAULT, null);
}

/** deletes a still theme; refuses a folder without our marker */
export async function removeStillTheme(name, outRoot) {
    const dir = `${outRoot}/${name}`;
    if (!GLib.file_test(dir, GLib.FileTest.EXISTS))
        return;
    if (!isStillTheme(name, outRoot))
        throw new Error(`${dir} was not made by Gnome Optimize`);
    await removeTree(dir);
}

/**
 * Builds <outRoot>/<base>-static from the base theme. A previous build is
 * replaced; a folder of that name without our marker is left alone.
 * @returns {Promise<{name: string, animated: number}>} animated = names written
 */
export async function buildStillTheme({base, searchDirs, outRoot}) {
    const src = findThemeDir(base, searchDirs);
    if (!src)
        throw new Error(`The pointer theme ${base} was not found`);
    const name = `${base}${SUFFIX}`;
    const out = `${outRoot}/${name}`;
    if (GLib.file_test(out, GLib.FileTest.EXISTS) && !isStillTheme(name, outRoot))
        throw new Error(`${out} exists and was not made by Gnome Optimize`);

    const found = await animatedNames(src);
    if (!found.length)
        return {name, animated: 0};

    const cursors = GLib.canonicalize_filename(`${src}/cursors`, null);
    const tmp = `${outRoot}/.${name}.tmp-${GLib.get_monotonic_time()}`;
    GLib.mkdir_with_parents(`${tmp}/cursors`, 0o755);
    try {
        const local = new Set(found.filter(f => !f.link).map(f => f.name));
        for (const f of found) {
            const target = GLib.path_get_basename(f.resolved);
            if (f.link && GLib.path_get_dirname(f.resolved) === cursors && local.has(target)) {
                await Gio.File.new_for_path(`${tmp}/cursors/${f.name}`).make_symbolic_link_async(
                    target, GLib.PRIORITY_DEFAULT, null);
                continue;
            }
            const [bytes] = await Gio.File.new_for_path(f.resolved).load_contents_async(null);
            await writeFile(`${tmp}/cursors/${f.name}`, firstFrames(bytes));
        }
        const index = `[Icon Theme]\nName=${base} (still)\nComment=${base} without animated pointers, made by Gnome Optimize\nInherits=${base}\n`;
        await writeFile(`${tmp}/index.theme`, new TextEncoder().encode(index));
        await writeFile(`${tmp}/${MARKER}`, new TextEncoder().encode(JSON.stringify({base, mtime: cursorsMtime(src)})));
        if (GLib.file_test(out, GLib.FileTest.EXISTS))
            await removeStillTheme(name, outRoot);
        Gio.File.new_for_path(tmp).move(Gio.File.new_for_path(out), Gio.FileCopyFlags.NONE, null, null);
    } catch (e) {
        await removeTree(tmp).catch(() => {});
        throw e;
    }
    return {name, animated: found.length};
}

/**
 * The cursor backend of the Optimizer.
 * @param {object} p
 * @param {object|null} p.settings org.gnome.desktop.interface handle
 *   ({get, isUserSet, set, reset}), null when that schema is missing
 * @param {string[]} p.searchDirs icon theme folders, in lookup order
 * @param {string} p.outRoot where still themes are written
 */
export function createCursorBackend({settings, searchDirs, outRoot}) {
    const KEY = 'cursor-theme';
    const counted = new Map(); // theme → {mtime, animated}: one scan per theme change
    const need = () => {
        if (!settings)
            throw new Error('The desktop interface settings are not installed');
        return settings;
    };
    return {
        current: () => ({theme: need().get(KEY), userSet: need().isUserSet(KEY)}),
        set: theme => need().set(KEY, 's', theme),
        reset: () => need().reset(KEY),
        build: base => buildStillTheme({base, searchDirs, outRoot}),
        remove: name => removeStillTheme(name, outRoot),
        /** @returns {Promise<{found: boolean, animated: number, stillOf: string|null, stale: boolean}>} */
        async info(theme) {
            const marker = isStillTheme(theme, outRoot);
            if (marker) {
                const base = findThemeDir(marker.base, searchDirs);
                const stale = !!base && cursorsMtime(base) > (marker.mtime ?? 0);
                return {found: true, animated: 0, stillOf: marker.base, stale};
            }
            const dir = findThemeDir(theme, searchDirs);
            if (!dir)
                return {found: false, animated: 0, stillOf: null, stale: false};
            const mtime = cursorsMtime(dir);
            if (counted.get(theme)?.mtime !== mtime)
                counted.set(theme, {mtime, animated: (await animatedNames(dir)).length});
            return {found: true, animated: counted.get(theme).animated, stillOf: null, stale: false};
        },
    };
}
