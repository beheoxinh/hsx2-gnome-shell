import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {MODULES} from '../modules.js';
import {libraryError, missingLibraries, optionalLibrary} from '../lib/optional.js';

// What a GNOME install cannot be without: gnome-shell links or imports these
// itself (the preferences process: GTK and libadwaita).
const SHELL_HAS = new Set([
    'Clutter', 'Cogl', 'GDesktopEnums', 'GLib', 'GObject', 'GdkPixbuf', 'Gio',
    'GioUnix', 'Graphene', 'Gvc', 'Meta', 'Mtk', 'Pango', 'Shell', 'Soup', 'St', 'UPowerGlib',
]);
const PREFS_HAS = new Set([
    'Adw', 'GLib', 'GObject', 'Gdk', 'GdkPixbuf', 'Gio', 'GioUnix', 'Graphene', 'Gtk',
]);

const STATIC_IMPORT = /^\s*(?:import|export)\s+(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

function readText(path) {
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    return new TextDecoder().decode(bytes);
}

/** gi namespaces that loading `entry` requires, with a file that asks for each */
function staticLibraries(entry) {
    const seen = new Set();
    const libraries = new Map();
    const queue = [GLib.canonicalize_filename(entry, GLib.get_current_dir())];
    while (queue.length > 0) {
        const path = queue.shift();
        if (seen.has(path))
            continue;
        seen.add(path);
        for (const [, spec] of readText(path).matchAll(STATIC_IMPORT)) {
            if (spec.startsWith('gi://'))
                libraries.set(spec.slice(5).split('?')[0], path);
            else if (spec.startsWith('.'))
                queue.push(GLib.canonicalize_filename(spec, GLib.path_get_dirname(path)));
        }
    }
    return libraries;
}

function unexpected(fileName, allowed) {
    const entries = [fileName, ...MODULES.map(m => `modules/${m.uuid}/${fileName}`)];
    const found = [];
    for (const entry of entries) {
        for (const [namespace, path] of staticLibraries(entry)) {
            if (!allowed.has(namespace))
                found.push(`${namespace} (${path.slice(GLib.get_current_dir().length + 1)})`);
        }
    }
    return [...new Set(found)].join(', ');
}

/** Every file reached from `entry` through static imports. */
function staticFiles(entry) {
    const seen = new Set();
    const queue = [GLib.canonicalize_filename(entry, GLib.get_current_dir())];
    while (queue.length > 0) {
        const path = queue.shift();
        if (seen.has(path))
            continue;
        seen.add(path);
        for (const [, spec] of readText(path).matchAll(STATIC_IMPORT)) {
            if (spec.startsWith('.'))
                queue.push(GLib.canonicalize_filename(spec, GLib.path_get_dirname(path)));
        }
    }
    return [...seen];
}

/**
 * Parse a module's body as a plain function, where `await` at the top level
 * is a syntax error. Nothing is run.
 */
function hasTopLevelAwait(source) {
    const body = source
        .replace(/^\s*import\s[^;'"]*?from\s*['"][^'"]+['"];?/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"];?/gm, '')
        .replace(/^\s*export\s*(\*|\{[^}]*\})(\s*from\s*['"][^'"]+['"])?;?/gm, '')
        .replace(/^export\s+default\s+(?=(async\s+)?(class\s+(?!extends\b)\w|function[\s*]+\w))/gm, '')
        .replace(/^export\s+default\s+/gm, 'const defaultExport = ')
        .replace(/^export\s+/gm, '')
        .replace(/\bimport\.meta\b/g, 'importMeta');
    try {
        new Function(body);
        return false;
    } catch (e) {
        if (/await/.test(e.message))
            return true;
        const asAsync = Object.getPrototypeOf(async () => {}).constructor;
        new asAsync(body);  // throws when the rewrite above broke the source
        return true;
    }
}

export function run({assert, assertEqual}) {
    return [
        [
            'optionalLibrary returns the namespace, or null and the reason',
            async () => {
                assert(await optionalLibrary('GLib') === GLib && libraryError('GLib') === null,
                    'an installed library is returned');
                assert(await optionalLibrary('NoSuchLibrary') === null &&
                    libraryError('NoSuchLibrary') instanceof Error, 'a missing one is not');
            },
        ],
        [
            'missingLibraries lists only what does not load',
            async () => assertEqual(
                (await missingLibraries([{namespace: 'GLib'}, {namespace: 'NoSuchLibrary'}]))
                    .map(l => l.namespace).join(), 'NoSuchLibrary'),
        ],
        [
            'the shell side needs no library at load time that GNOME does not bring',
            () => assertEqual(unexpected('extension.js', SHELL_HAS), '',
                'load it with optionalLibrary() so that only its feature is lost'),
        ],
        [
            'the preferences need no library at load time that GNOME does not bring',
            () => assertEqual(unexpected('prefs.js', PREFS_HAS), '',
                'load it with optionalLibrary() so that only its feature is lost'),
        ],
        [
            'the top-level await detector sees one, and only at the top level',
            () => {
                assert(hasTopLevelAwait('import x from "y";\nconst a = await x();'), 'a plain await');
                assert(hasTopLevelAwait('try {\n    await 1;\n} catch {}'), 'an indented one in a block');
                assert(!hasTopLevelAwait('export default class extends B {\n    async f() { await 1; }\n}'),
                    'an await inside a method is fine');
            },
        ],
        [
            'what the shell loads awaits no file of the suite at the top level',
            () => {
                const entries = ['extension.js',
                    ...MODULES.map(m => `modules/${m.uuid}/extension.js`)];
                const files = new Set(entries.flatMap(staticFiles));
                const awaiting = [...files].filter(path => hasTopLevelAwait(readText(path)));
                const found = awaiting.filter(path => /\bimport\(\s*['"`]\./.test(readText(path)))
                    .map(path => path.slice(GLib.get_current_dir().length + 1));
                assert(files.size > 150 && awaiting.length > 0,
                    `walked ${files.size} files, ${awaiting.length} with a top-level await`);
                assertEqual(found.join(', '), '',
                    'it delays the whole login (~0.9 s on the testbed)');
            },
        ],
    ];
}
