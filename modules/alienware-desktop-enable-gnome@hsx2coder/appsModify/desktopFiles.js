// .desktop file model shared by the Apps Modify prefs page, the standalone
// editor and the shell's app-menu item. GLib/Gio only, so it loads in the
// shell, in prefs and in plain gjs tests.
//
// Every write goes to ~/.local/share/applications: system and Flatpak files
// are read-only, and a file with the same desktop ID in the user dir wins
// over them (XDG menu spec), which is how "edit" and "hide" work for those.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// GSettings keys (ding schema). They live here because prefs cannot import
// the shell-side appsMenuEntry.js.
export const MENU_KEY = 'apps-menu-edit-desktop';
export const PROPERTY_KEY = 'apps-menu-app-property';
export const EDITOR_KEY = 'apps-menu-editor';
export const Editor = Object.freeze({BUILTIN: 'builtin', TEXT_EDITOR: 'text-editor'});

export const GROUP = 'Desktop Entry';
const KF_FLAGS = GLib.KeyFileFlags.KEEP_COMMENTS | GLib.KeyFileFlags.KEEP_TRANSLATIONS;

export const Source = Object.freeze({
    USER: 'user',
    SYSTEM: 'system',
    FLATPAK: 'flatpak',
    SNAP: 'snap',
});

export function userDir() {
    return GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
}

export function userPathFor(id) {
    return GLib.build_filenamev([userDir(), id]);
}

// User dir first: it shadows everything below it.
export function appDirs() {
    const dirs = [userDir()];
    for (const d of GLib.get_system_data_dirs()) {
        const p = GLib.build_filenamev([d, 'applications']);
        if (!dirs.includes(p))
            dirs.push(p);
    }
    return dirs;
}

export function sourceOf(path) {
    if (path.startsWith(`${userDir()}/`))
        return Source.USER;
    if (path.includes('/flatpak/exports/'))
        return Source.FLATPAK;
    if (path.includes('/snapd/'))
        return Source.SNAP;
    return Source.SYSTEM;
}

// Desktop ID = path below the applications dir, '/' replaced by '-'.
export function desktopIdFor(path) {
    const marker = '/applications/';
    const at = path.lastIndexOf(marker);
    const rel = at >= 0 ? path.slice(at + marker.length) : GLib.path_get_basename(path);
    return rel.split('/').join('-');
}

/**
 * Where an edit of `path` is written: a user file in place (it may sit in a
 * subdirectory, and writing a flat copy would create a second file with the
 * same desktop ID), anything else as an override named after its ID.
 */
export function targetFor(path) {
    return sourceOf(path) === Source.USER ? path : userPathFor(desktopIdFor(path));
}

// Only for new files: existing IDs keep whatever name their package chose.
export function isValidId(id) {
    return /^[A-Za-z0-9_][A-Za-z0-9_.+-]*\.desktop$/.test(id);
}

export function loadKeyFile(path) {
    const kf = new GLib.KeyFile();
    kf.load_from_file(path, KF_FLAGS);
    return kf;
}

export function parseText(text) {
    const kf = new GLib.KeyFile();
    kf.load_from_data(text, new TextEncoder().encode(text).length, KF_FLAGS);
    if (!kf.has_group(GROUP))
        throw new Error(`missing [${GROUP}] group`);
    return kf;
}

export function toText(kf) {
    const [text] = kf.to_data();
    return text.endsWith('\n') ? text : `${text}\n`;
}

export function readText(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return new TextDecoder('utf-8').decode(bytes);
}

export function getString(kf, key) {
    try {
        return kf.get_string(GROUP, key);
    } catch {
        return '';
    }
}

function _localeString(kf, key) {
    try {
        return kf.get_locale_string(GROUP, key, null);
    } catch {
        return '';
    }
}

function _bool(kf, key) {
    try {
        return kf.get_boolean(GROUP, key);
    } catch {
        return false;
    }
}

function _list(kf, key) {
    return getString(kf, key).split(';').map(s => s.trim()).filter(Boolean);
}

function _desktops() {
    return (GLib.getenv('XDG_CURRENT_DESKTOP') ?? '')
        .split(':').map(s => s.trim()).filter(Boolean);
}

// Mirrors g_desktop_app_info_should_show() plus the TryExec check done at
// load time: what the app grid would show.
function _shouldShow(kf) {
    if (_bool(kf, 'NoDisplay') || _bool(kf, 'Hidden'))
        return false;
    // GIO refuses to load a launcher whose TryExec is missing.
    const tryExec = getString(kf, 'TryExec');
    if (tryExec && !(tryExec.startsWith('/')
        ? GLib.file_test(tryExec, GLib.FileTest.IS_EXECUTABLE)
        : GLib.find_program_in_path(tryExec)))
        return false;
    const current = _desktops();
    const only = _list(kf, 'OnlyShowIn');
    if (only.length && !only.some(d => current.includes(d)))
        return false;
    const not = _list(kf, 'NotShowIn');
    if (not.some(d => current.includes(d)))
        return false;
    return true;
}

function _entry(path, id, mtime, kf, error = null) {
    const source = sourceOf(path);
    return {
        id,
        path,
        mtime,
        source,
        writable: source === Source.USER,
        shadowed: [],
        type: kf ? getString(kf, 'Type') : '',
        name: (kf && _localeString(kf, 'Name')) || id.replace(/\.desktop$/, ''),
        comment: kf ? _localeString(kf, 'Comment') : '',
        icon: kf ? getString(kf, 'Icon') : '',
        exec: kf ? getString(kf, 'Exec') : '',
        mime: kf ? getString(kf, 'MimeType') : '',
        noDisplay: kf ? _bool(kf, 'NoDisplay') : false,
        hidden: kf ? _bool(kf, 'Hidden') : false,
        visible: kf ? _shouldShow(kf) : false,
        error,
    };
}

function _walk(dir, prefix, out) {
    let en;
    try {
        en = Gio.File.new_for_path(dir).enumerate_children(
            'standard::name,standard::type,time::modified',
            Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return;
    }
    let info;
    while ((info = en.next_file(null))) {
        const name = info.get_name();
        const path = GLib.build_filenamev([dir, name]);
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            _walk(path, `${prefix}${name}-`, out);
        else if (name.endsWith('.desktop'))
            out.push([path, `${prefix}${name}`, info.get_attribute_uint64('time::modified')]);
    }
    en.close(null);
}

/**
 * Every desktop ID once, resolved the way GNOME resolves it: the first dir in
 * appDirs() that has the ID wins; later files with the same ID are listed in
 * `shadowed` (the system file an override replaces).
 */
export function scan(dirs = appDirs()) {
    const byId = new Map();
    for (const dir of dirs) {
        const files = [];
        _walk(dir, '', files);
        for (const [path, id, mtime] of files) {
            const known = byId.get(id);
            if (known) {
                known.shadowed.push(path);
                continue;
            }
            let entry;
            try {
                entry = _entry(path, id, mtime, loadKeyFile(path));
            } catch (e) {
                entry = _entry(path, id, mtime, null, e.message);
            }
            byId.set(id, entry);
        }
    }
    return [...byId.values()].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, {sensitivity: 'base'}) || a.id.localeCompare(b.id));
}

/**
 * The file that is in effect for `path`'s desktop ID now, or null. The shell
 * keeps an app's old file name after that file is gone (a user copy removed
 * by Clean Up or Reset), so the path it hands over can be stale.
 */
export function resolvePath(path, dirs = appDirs()) {
    if (GLib.file_test(path, GLib.FileTest.EXISTS))
        return path;
    const id = desktopIdFor(path);
    for (const dir of dirs) {
        const p = GLib.build_filenamev([dir, id]);
        if (GLib.file_test(p, GLib.FileTest.EXISTS))
            return p;
    }
    // IDs of launchers in subdirectories ("kde-foo.desktop" from kde/foo.desktop).
    try {
        return Gio.DesktopAppInfo.new(id)?.get_filename() ?? null;
    } catch {
        return null;
    }
}

/** The file that wins for `entry.id` right now (an override may have appeared since the scan). */
export function currentPath(entry) {
    if (entry.writable)
        return entry.path;
    const user = userPathFor(entry.id);
    return GLib.file_test(user, GLib.FileTest.EXISTS) ? user : entry.path;
}

/** Content tag of `path` (null when missing), to detect edits made elsewhere. */
export function fileTag(path) {
    try {
        const info = Gio.File.new_for_path(path).query_info('etag::value', Gio.FileQueryInfoFlags.NONE, null);
        return info.get_etag();
    } catch {
        return null;
    }
}

/** True when the file behind `entry` changed after it was scanned. */
export function isStale(entry) {
    if (currentPath(entry) !== entry.path)
        return true;
    try {
        const info = Gio.File.new_for_path(entry.path).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        return info.get_attribute_uint64('time::modified') !== entry.mtime;
    } catch {
        return true;
    }
}

export function isOverride(entry) {
    return entry.writable && entry.shadowed.length > 0;
}

// mimeinfo.cache maps types to desktop IDs; a stale one keeps offering a
// removed launcher in "Open With". Only rebuilt when it matters.
function _refreshMimeCache(hadMime) {
    const tool = GLib.find_program_in_path('update-desktop-database');
    if (!tool)
        return;
    if (!hadMime && !GLib.file_test(userPathFor('mimeinfo.cache'), GLib.FileTest.EXISTS))
        return;
    try {
        Gio.Subprocess.new([tool, '-q', userDir()], Gio.SubprocessFlags.STDERR_SILENCE);
    } catch {}
}

function _assertUserDesktop(path) {
    if (!path.startsWith(`${userDir()}/`) || !path.endsWith('.desktop') || path.includes('/../'))
        throw new Error(`refusing to write outside ${userDir()}: ${path}`);
}

/**
 * Write `text` to `path` (inside the user dir). Parses first, so a broken
 * file never lands on disk. REPLACE_DESTINATION swaps a symlink for a
 * regular file instead of writing through it.
 */
export function write(path, text) {
    _assertUserDesktop(path);
    const kf = parseText(text);
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    Gio.File.new_for_path(path).replace_contents(
        new TextEncoder().encode(toText(kf)), null, false,
        Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    _refreshMimeCache(!!getString(kf, 'MimeType'));
    return path;
}

/** A new launcher; never overwrites. */
export function create(id, text) {
    if (!isValidId(id))
        throw new Error(`invalid file name "${id}": use letters, digits, . _ + - and end in .desktop`);
    const path = userPathFor(id);
    if (GLib.file_test(path, GLib.FileTest.EXISTS))
        throw new Error(`${id} already exists`);
    return write(path, text);
}

export function trash(path) {
    if (sourceOf(path) !== Source.USER)
        throw new Error(`refusing to remove a file outside ${userDir()}: ${path}`);
    let hadMime = false;
    try {
        hadMime = !!getString(loadKeyFile(path), 'MimeType');
    } catch {}
    Gio.File.new_for_path(path).trash(null);
    _refreshMimeCache(hadMime);
}

/**
 * A user-writable copy of `path` for an external text editor: the file
 * itself when it is the user's, otherwise an override with identical content
 * (left as is if one already exists).
 */
export function ensureWritable(path) {
    const target = targetFor(path);
    if (target !== path && !GLib.file_test(target, GLib.FileTest.EXISTS))
        write(target, readText(path));
    return target;
}

/** Hide from the app grid by writing Hidden=true into the user copy. */
export function hide(entry) {
    const path = currentPath(entry);
    const kf = loadKeyFile(path);
    kf.set_boolean(GROUP, 'Hidden', true);
    return write(targetFor(path), toText(kf));
}

/**
 * Undo hide(): drop the user copy when it only added Hidden=true to a system
 * file, otherwise remove the key and keep the user's other edits.
 */
export function unhide(entry) {
    const path = currentPath(entry);
    const kf = loadKeyFile(path);
    try {
        kf.remove_key(GROUP, 'Hidden');
    } catch {}
    const system = entry.shadowed[0] ?? (path !== entry.path ? entry.path : null);
    if (system && sourceOf(path) === Source.USER && sameContent(kf, loadKeyFile(system))) {
        trash(path);
        return system;
    }
    return write(targetFor(path), toText(kf));
}

/** Remove a user override so the system file shows again. */
export function reset(entry) {
    if (!isOverride(entry))
        throw new Error(`${entry.id} is not an override`);
    trash(entry.path);
}

/**
 * "Delete" from the user's point of view: a file only the user has goes to
 * the Trash; anything with a system file behind it gets hidden, because
 * removing the user copy would just bring the system one back.
 */
export function remove(entry) {
    if (currentPath(entry) !== entry.path)
        throw new Error(`${entry.id} changed since the list was loaded; reload and try again`);
    if (entry.writable && !entry.shadowed.length) {
        trash(entry.path);
        return 'trashed';
    }
    hide(entry);
    return 'hidden';
}

function _canonical(kf) {
    const out = [];
    const [groups] = kf.get_groups();
    for (const g of [...groups].sort()) {
        const [keys] = kf.get_keys(g);
        for (const k of [...keys].sort())
            out.push(`${g}\0${k}\0${kf.get_value(g, k).trim()}`);
    }
    return out.join('\n');
}

export function sameContent(a, b) {
    return _canonical(a) === _canonical(b);
}

// Field codes and Flatpak's @@ file-forwarding markers differ between
// otherwise identical launchers.
export function normalizeExec(exec) {
    return exec
        .replace(/%[fFuUdDnNickvm]/g, '')
        .replace(/(^|\s)@@[uf]?(?=\s|$)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const EXEC_RESERVED = /[\s"'\\><~|&;$*?#()`]/;

/**
 * One Exec argument quoted per the Desktop Entry spec: double quotes, with
 * " ` $ \ escaped by a backslash, and % doubled (it starts field codes).
 */
export function quoteExecArg(arg) {
    const pct = arg.replace(/%/g, '%%');
    if (!EXEC_RESERVED.test(pct))
        return pct;
    return `"${pct.replace(/(["`$\\])/g, '\\$1')}"`;
}

// "x.desktop.bak", "x.desktop~", "x.desktop-old", "x.desktop.bak-igpu"…:
// copies of a launcher that GNOME ignores because of the suffix. A name that
// still ends in .desktop ("ai.opencode.desktop.desktop") is a real launcher.
export function isBackupName(name) {
    return !name.endsWith('.desktop') && /\.desktop(~|[.~_-].+)$/.test(name);
}

function _groupBy(entries, keyFn) {
    const map = new Map();
    for (const e of entries) {
        const k = keyFn(e);
        if (!k)
            continue;
        if (!map.has(k))
            map.set(k, []);
        map.get(k).push(e);
    }
    return [...map.entries()]
        .filter(([, list]) => list.length > 1)
        .map(([key, list]) => ({key, entries: list}));
}

/**
 * Candidates for the clean-up dialog. Nothing here is removed; the caller
 * decides. Exec/Name groups only consider launchers the grid really shows.
 */
export function findDuplicates(entries, dir = userDir()) {
    const redundant = [];
    for (const e of entries) {
        if (!isOverride(e) || e.error)
            continue;
        try {
            if (sameContent(loadKeyFile(e.path), loadKeyFile(e.shadowed[0])))
                redundant.push(e);
        } catch {}
    }

    const shown = entries.filter(e => e.visible && !e.error && e.type === 'Application');
    const sameExec = _groupBy(shown, e => normalizeExec(e.exec));
    const sameName = _groupBy(shown, e => e.name.trim().toLowerCase());

    const backups = [];
    try {
        const en = Gio.File.new_for_path(dir).enumerate_children(
            'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = en.next_file(null))) {
            if (info.get_file_type() === Gio.FileType.REGULAR && isBackupName(info.get_name()))
                backups.push(GLib.build_filenamev([dir, info.get_name()]));
        }
        en.close(null);
    } catch {}
    backups.sort();

    return {redundant, sameExec, sameName, backups};
}

/**
 * desktop-file-validate errors (not warnings or hints) for `text`, run off
 * the main thread. Empty when the tool is missing.
 */
export async function validate(text, id = 'launcher.desktop', cancellable = null) {
    const tool = GLib.find_program_in_path('desktop-file-validate');
    if (!tool)
        return [];
    const dir = GLib.dir_make_tmp('desktop-validate-XXXXXX');
    // The tool checks the file name too, so keep the real basename.
    const tmp = GLib.build_filenamev([dir, isValidId(id) ? id : 'launcher.desktop']);
    try {
        GLib.file_set_contents(tmp, text);
        const proc = Gio.Subprocess.new([tool, '--no-hints', tmp],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        const out = await new Promise((resolve, reject) => {
            proc.communicate_utf8_async(null, cancellable, (p, res) => {
                try {
                    resolve(p.communicate_utf8_finish(res)[1] ?? '');
                } catch (e) {
                    reject(e);
                }
            });
        });
        return out.split('\n')
            .filter(l => /\berror:/.test(l))
            .map(l => l.replace(`${tmp}: `, '').replace(/^error:\s*/, ''));
    } catch (e) {
        if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            throw e;
        return [];
    } finally {
        GLib.unlink(tmp);
        GLib.rmdir(dir);
    }
}

/**
 * Where the shell drops a prefilled launcher for the editor process
 * (editDesktop.js opens files from here as new, unsaved launchers).
 */
export function templateDir() {
    return GLib.build_filenamev([GLib.get_user_runtime_dir(), 'alienware-desktop-editor']);
}

export function isTemplatePath(path) {
    return path.startsWith(`${templateDir()}/`);
}

/**
 * A launcher for a running program that has none: what the window and its
 * process tell about it. StartupWMClass lets GNOME match the window to it.
 */
export function windowTemplate({name, argv = [], wmClass = '', icon = '', sandboxId = ''}) {
    const kf = newTemplate();
    kf.set_string(GROUP, 'Name', name || wmClass || 'Application');
    let exec = argv.map(quoteExecArg).join(' ');
    if (sandboxId)
        exec = `flatpak run ${quoteExecArg(sandboxId)}`;
    kf.set_string(GROUP, 'Exec', exec);
    kf.set_string(GROUP, 'Icon', icon || 'application-x-executable');
    if (wmClass)
        kf.set_string(GROUP, 'StartupWMClass', wmClass);
    return toText(kf);
}

export function newTemplate() {
    const kf = new GLib.KeyFile();
    kf.set_string(GROUP, 'Type', 'Application');
    kf.set_string(GROUP, 'Version', '1.5');
    kf.set_string(GROUP, 'Name', 'New Application');
    kf.set_string(GROUP, 'Comment', '');
    kf.set_string(GROUP, 'Exec', '');
    kf.set_string(GROUP, 'Icon', 'application-x-executable');
    kf.set_boolean(GROUP, 'Terminal', false);
    kf.set_string(GROUP, 'Categories', 'Utility;');
    return kf;
}

/** A free user ID derived from `name`: "My App" -> my-app.desktop, my-app-2.desktop… */
export function suggestId(name, taken = new Set()) {
    const base = name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/đ/g, 'd')
        .replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'app';
    let id = `${base}.desktop`;
    for (let n = 2; taken.has(id) || GLib.file_test(userPathFor(id), GLib.FileTest.EXISTS); n++)
        id = `${base}-${n}.desktop`;
    return id;
}

/** The app that opens text/plain, or null. */
export function defaultTextEditor() {
    return Gio.AppInfo.get_default_for_type('text/plain', false);
}
