// File picker logic without any widget, so tests/test-file-picker.js can run it.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});

export const compareNames = (a, b) => collator.compare(a, b);

/** Lower case without accents, so "ghi chu" finds "Ghi chú" and "đơn" matches "don". */
export const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/đ/g, 'd');

export const matchesQuery = (name, query) => {
    const haystack = fold(name);
    return fold(query).split(/\s+/).filter(Boolean).every(word => haystack.includes(word));
};

/** What the user typed in the path bar, as an absolute path (null: not local). */
export function resolvePath(text, base, home = GLib.get_home_dir()) {
    const typed = text.trim();
    if (!typed)
        return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(typed))
        return Gio.File.new_for_uri(typed).get_path();
    const expanded = typed === '~' || typed.startsWith('~/') ? home + typed.slice(1) : typed;
    return GLib.canonicalize_filename(expanded, base);
}

/** Parse a dropped text/uri-list or newline-separated list of local paths. */
export function parseDroppedPaths(text, base, home = GLib.get_home_dir()) {
    const seen = new Set();
    const paths = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#'))
            continue;
        const path = resolvePath(line, base, home);
        if (path && !seen.has(path)) {
            seen.add(path);
            paths.push(path);
        }
    }
    return paths;
}

/**
 * Resolve dropped local paths into the folder to navigate to and any files
 * inside that folder to highlight/fill in. Returns null if nothing exists.
 */
export function dropTarget(paths, isDir, exists) {
    const existing = paths
        .map(path => path ? GLib.canonicalize_filename(path, '/') : null)
        .filter(path => path && exists(path));
    if (!existing.length)
        return null;
    const first = existing[0];
    if (isDir(first))
        return {folder: first, files: []};
    const folder = GLib.canonicalize_filename(GLib.path_get_dirname(first), '/');
    const files = existing.filter(
        path => !isDir(path) && GLib.canonicalize_filename(GLib.path_get_dirname(path), '/') === folder
    );
    return {folder, files};
}

/** Build argv to open a terminal emulator at `workdir`. */
export function terminalArgv(exec, workdir) {
    const name = GLib.path_get_basename(exec);
    if (name === 'ptyxis')
        return [exec, '--new-window', ...(workdir ? ['-d', workdir] : [])];
    if (name === 'xdg-terminal-exec')
        return [exec, ...(workdir ? [`--dir=${workdir}`] : [])];
    if (['ghostty', 'foot', 'terminator'].includes(name))
        return [exec, ...(workdir ? [`--working-directory=${workdir}`] : [])];
    if (['kgx', 'gnome-terminal', 'alacritty', 'xfce4-terminal', 'mate-terminal', 'tilix'].includes(name))
        return [exec, ...(workdir ? ['--working-directory', workdir] : [])];
    if (['blackbox', 'blackbox-terminal'].includes(name))
        return [exec, ...(workdir ? ['-w', workdir] : [])];
    if (name === 'kitty')
        return [exec, ...(workdir ? ['--directory', workdir] : [])];
    if (name === 'konsole')
        return [exec, ...(workdir ? ['--workdir', workdir] : [])];
    if (name === 'wezterm')
        return [exec, ...(workdir ? ['start', '--cwd', workdir] : [])];
    return [exec];
}

/** True when a portal filter's rules accept every file. */
export function isAllFilesFilter(rules) {
    if (!rules?.length)
        return true;
    return rules.some(([type, value]) =>
        (type === 0 && (value === '*' || value === '*.*')) ||
        (type === 1 && value === '*/*'));
}

const MIME_LABELS = {
    'image/jpeg': '*.jpg',
    'image/svg+xml': '*.svg',
    'video/x-matroska': '*.mkv',
    'video/quicktime': '*.mov',
    'audio/mpeg': '*.mp3',
    'text/markdown': '*.md',
    'text/plain': 'text/plain',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '*.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '*.xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '*.pptx',
};

function formatFilterRule(type, value) {
    if (!value)
        return '';
    if (type === 0)
        return value;
    if (value === '*/*')
        return '*';
    if (value.endsWith('/*'))
        return value;
    if (MIME_LABELS[value])
        return MIME_LABELS[value];
    const [, sub] = value.split('/');
    if (sub) {
        const clean = sub.replace(/\+xml$/, '');
        if (/^[a-z0-9]{1,8}$/i.test(clean))
            return `*.${clean.toLowerCase()}`;
    }
    return value;
}

/**
 * Format a portal file filter [name, rules] so the user always sees which
 * extensions or MIME types the app expects.
 */
export function describeFilter(name, rules = []) {
    const allFiles = isAllFilesFilter(rules);
    const seen = new Set();
    const patterns = [];
    for (const [type, value] of rules) {
        const formatted = formatFilterRule(type, value);
        if (!formatted || formatted === '*' || formatted === '*.*' || seen.has(formatted))
            continue;
        seen.add(formatted);
        patterns.push(formatted);
    }
    const fullPatterns = patterns.join(', ');
    const shortPatterns = patterns.length > 4
        ? `${patterns.slice(0, 4).join(', ')}, +${patterns.length - 4}`
        : fullPatterns;
    const cleanName = (name ?? '').trim();
    let label;
    if (allFiles)
        label = cleanName || 'All Files';
    else if (cleanName && (cleanName.includes('(') || cleanName.includes('*.')))
        label = cleanName;
    else if (shortPatterns)
        label = cleanName ? `${cleanName} (${shortPatterns})` : shortPatterns;
    else
        label = cleanName || 'Filtered files';
    return {label, shortPatterns, fullPatterns, allFiles};
}

/**
 * Keep only folders not already present in the sidebar (Home, bookmarks, mounts).
 */
export function uniqueSidebarFolders(candidates, existing, isDir, limit = 4) {
    const seen = new Set(existing);
    const out = [];
    for (const path of candidates) {
        if (!path || seen.has(path) || !isDir(path))
            continue;
        seen.add(path);
        out.push(path);
        if (out.length >= limit)
            break;
    }
    return out;
}

/** Nautilus-like discrete zoom steps for the grid view (in pixels). */
export const GRID_ZOOM_LEVELS = Object.freeze([48, 64, 80, 96, 128, 160, 200, 256]);
export const DEFAULT_GRID_SIZE = 96;

/** Step grid icon size up (+1), down (-1), or reset to default (0). */
export function stepGridSize(current, direction) {
    if (direction === 0)
        return DEFAULT_GRID_SIZE;
    if (direction > 0) {
        const next = GRID_ZOOM_LEVELS.find(size => size > current);
        return next ?? GRID_ZOOM_LEVELS[GRID_ZOOM_LEVELS.length - 1];
    }
    for (let i = GRID_ZOOM_LEVELS.length - 1; i >= 0; i--) {
        if (GRID_ZOOM_LEVELS[i] < current)
            return GRID_ZOOM_LEVELS[i];
    }
    return GRID_ZOOM_LEVELS[0];
}

/** Zoom percentage relative to the 96px default (100%). */
export const gridZoomPercent = size => Math.round((size / DEFAULT_GRID_SIZE) * 100);

/** Turn a portal app_id like 'com.anthropic.Claude' into a readable app name. */
export function formatAppName(appId) {
    const raw = (appId ?? '').trim().replace(/\.desktop$/i, '');
    if (!raw || raw === '?')
        return null;
    const segment = raw.includes('.') ? raw.split('.').pop() : raw;
    if (!segment)
        return null;
    const spaced = segment
        .replace(/[-_]+/g, ' ')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .trim();
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Title bar badge, heading, and subtitle that clearly identify the window as
 * a File/Folder Selector dialog rather than a regular file manager window.
 */
export function dialogHeaderInfo({
    kind, appId = '', title = '', multiple = false, folderMode = false, saveFilesCount = 0,
}) {
    const app = formatAppName(appId);
    const save = kind === 'SaveFile';
    let badge;
    let badgeIcon;
    let badgeKind;
    let defaultHeading;
    let hint;

    if (folderMode) {
        badge = 'Folder Selector';
        badgeIcon = 'folder-open-symbolic';
        badgeKind = 'folder';
        defaultHeading = kind === 'SaveFiles' ? 'Save Files' : 'Choose a Folder';
        hint = kind === 'SaveFiles' && saveFilesCount > 0
            ? `Choose a folder for ${saveFilesCount} file${saveFilesCount === 1 ? '' : 's'} · files inside are shown for reference`
            : 'Choose a folder · files inside are shown for reference';
    } else if (save) {
        badge = 'Save File';
        badgeIcon = 'document-save-symbolic';
        badgeKind = 'save';
        defaultHeading = 'Save File';
        hint = 'Choose a location and file name';
    } else if (multiple) {
        badge = 'Select Files';
        badgeIcon = 'document-open-symbolic';
        badgeKind = 'open';
        defaultHeading = 'Open Files';
        hint = 'Select one or more files';
    } else {
        badge = 'File Selector';
        badgeIcon = 'document-open-symbolic';
        badgeKind = 'open';
        defaultHeading = 'Open File';
        hint = 'Select a file';
    }

    const heading = (title ?? '').trim() || defaultHeading;
    const subtitle = app ? `${app} · ${hint}` : hint;
    return {badge, badgeIcon, badgeKind, heading, subtitle};
}

/** "~/Doc" -> ["~/", "Doc"]: the folder to list and the part to complete. */
export function splitTyped(text) {
    const cut = text.lastIndexOf('/') + 1;
    return [text.slice(0, cut), text.slice(cut)];
}

const commonPrefix = names => names.reduce((prefix, name) => {
    let i = 0;
    while (i < prefix.length && i < name.length &&
           prefix[i].toLowerCase() === name[i].toLowerCase())
        i++;
    return prefix.slice(0, i);
});

/**
 * Tab completion. `entries` are {name, isDir} of the folder part of `text`.
 * Returns the new text and the names that still match.
 */
export function complete(text, entries) {
    const [folder, prefix] = splitTyped(text);
    const visible = entries.filter(e => prefix.startsWith('.') || !e.name.startsWith('.'));
    let matches = visible.filter(e => e.name.startsWith(prefix));
    if (!matches.length)
        matches = visible.filter(e => e.name.toLowerCase().startsWith(prefix.toLowerCase()));
    if (!matches.length)
        return {text, matches: []};
    matches.sort((a, b) => compareNames(a.name, b.name));
    const names = matches.map(e => e.name);
    let done = commonPrefix(names);
    if (done.length < prefix.length)
        done = prefix;
    const slash = matches.length === 1 && matches[0].isDir ? '/' : '';
    return {text: folder + done + slash, matches: names};
}

export class History {
    constructor() {
        this._back = [];
        this._forward = [];
        this.current = null;
    }

    get canBack() {
        return this._back.length > 0;
    }

    get canForward() {
        return this._forward.length > 0;
    }

    push(path) {
        if (path === this.current)
            return;
        if (this.current !== null)
            this._back.push(this.current);
        this.current = path;
        this._forward = [];
    }

    back() {
        if (this.canBack) {
            this._forward.push(this.current);
            this.current = this._back.pop();
        }
        return this.current;
    }

    forward() {
        if (this.canForward) {
            this._back.push(this.current);
            this.current = this._forward.pop();
        }
        return this.current;
    }
}

/** Why a file name cannot be used, or null. */
export function nameError(name) {
    if (!name)
        return 'Enter a name';
    if (name === '.' || name === '..')
        return `“${name}” is reserved`;
    if (name.includes('/'))
        return 'A name cannot contain “/”';
    if (new TextEncoder().encode(name).length > 255)
        return 'The name is too long';
    return null;
}

export function uniqueName(base, exists) {
    let name = base;
    for (let n = 2; exists(name); n++)
        name = `${base} ${n}`;
    return name;
}

/** Pick a non-colliding copy name while preserving file extensions (incl. .tar.gz). */
export function duplicateName(name, exists) {
    const chars = [...name];
    const stemLen = stemLength(name);
    const stem = chars.slice(0, stemLen).join('');
    const ext = chars.slice(stemLen).join('');
    let candidate = `${stem} (copy)${ext}`;
    for (let n = 2; exists(candidate); n++)
        candidate = `${stem} (copy ${n})${ext}`;
    return candidate;
}

/** Length of the name without its extension: what Save As preselects. */
export function stemLength(name) {
    const tar = name.match(/\.tar\.[a-z0-9]+$/i);
    const dot = tar ? tar.index : name.lastIndexOf('.');
    return [...(dot > 0 ? name.slice(0, dot) : name)].length;
}

export function parseBookmarks(text) {
    return text.split('\n').filter(Boolean).map(line => {
        const space = line.indexOf(' ');
        const uri = space < 0 ? line : line.slice(0, space);
        return {uri, label: space < 0 ? null : line.slice(space + 1)};
    });
}

export const serializeBookmarks = list =>
    list.map(b => b.label ? `${b.uri} ${b.label}\n` : `${b.uri}\n`).join('');

/** What the picker remembers by itself; its preferences are GSettings. */
export const DEFAULT_STATE = Object.freeze({
    folders: {},
    recentFolders: [],
});

/** Stored state, ignoring anything of the wrong type. */
export function parseState(text) {
    let stored = {};
    try {
        stored = JSON.parse(text) ?? {};
    } catch {
        // a truncated or hand-edited file: start over
    }
    const state = {};
    for (const [key, fallback] of Object.entries(DEFAULT_STATE)) {
        const value = stored[key];
        const sameShape = typeof value === typeof fallback &&
            Array.isArray(value) === Array.isArray(fallback) && value !== null;
        state[key] = sameShape ? value : structuredCloneJson(fallback);
    }
    return state;
}

const structuredCloneJson = value => JSON.parse(JSON.stringify(value));

export function rememberFolder(state, appId, folder) {
    if (appId)
        state.folders[appId] = folder;
    state.recentFolders = [folder, ...state.recentFolders.filter(f => f !== folder)].slice(0, 6);
}

/**
 * Where a new dialog opens: what the app asked for, else what the preference
 * `startIn` says: where it was last, the home folder or a fixed folder.
 */
export function startFolder({folder, file}, state, appId, isDir, home = GLib.get_home_dir(),
    {startIn = 'last', fixed = ''} = {}) {
    const candidates = [folder, file ? GLib.path_get_dirname(file) : null];
    if (startIn === 'last')
        candidates.push(state.folders[appId], state.recentFolders[0]);
    else if (startIn === 'fixed')
        candidates.push(fixed);
    const found = candidates.find(path => path && isDir(path));
    return found ? GLib.canonicalize_filename(found, '/') : home;
}

const statePath = () =>
    GLib.build_filenamev([GLib.get_user_state_dir(), 'hsx2-picker', 'state.json']);

export function loadState() {
    try {
        const [, bytes] = GLib.file_get_contents(statePath());
        return parseState(new TextDecoder().decode(bytes));
    } catch {
        return parseState('{}');
    }
}

export function saveState(state) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(statePath()), 0o700);
        GLib.file_set_contents(statePath(), JSON.stringify(state));
    } catch (error) {
        logError(error, 'hsx2-picker: state');
    }
}
