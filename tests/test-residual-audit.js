// Residual-risk unit tests (batch 7).
// Deterministic, headless, in-process only: no GTK/Shell/GStreamer/session state.
// Source functions/methods are extracted verbatim and run with fake bindings so
// every test exercises the production code path it names.
import GLib from 'gi://GLib';

function readText(relPath) {
    const [ok, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/${relPath}`);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

// Extract a function or method body by matching braces, skipping strings and
// comments. Used for direct, verifiable execution of production code.
function extractBlock(source, signature) {
    const start = source.indexOf(signature);
    if (start < 0)
        throw new Error(`Signature not found: ${signature}`);
    const open = signature.endsWith('{')
        ? start + signature.length - 1
        : source.indexOf('{', start + signature.length);
    if (open < 0)
        throw new Error(`Opening brace not found: ${signature}`);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        const c = source[i];
        if (c === '/' && source[i + 1] === '/') {
            const nl = source.indexOf('\n', i + 2);
            if (nl < 0)
                break;
            i = nl;
            continue;
        }
        if (c === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);
            if (end < 0)
                break;
            i = end + 1;
            continue;
        }
        if (c === "'" || c === '"' || c === '`') {
            const quote = c;
            i++;
            while (i < source.length && source[i] !== quote) {
                if (source[i] === '\\')
                    i++;
                i++;
            }
            continue;
        }
        if (c === '{') {
            depth++;
        } else if (c === '}') {
            depth--;
            if (depth === 0)
                return source.slice(start, i + 1);
        }
    }
    throw new Error(`Unclosed block: ${signature}`);
}

function methodObject(methodSource, bindings) {
    return new Function(...Object.keys(bindings), `return {\n${methodSource}\n};`)(...Object.values(bindings));
}

function standaloneFunction(fnSource, name, bindings) {
    return new Function(...Object.keys(bindings), `${fnSource}\nreturn ${name};`)(...Object.values(bindings));
}

const EDITOR_PATH = 'modules/alienware-desktop-enable-gnome@hsx2coder/appsModify/editorWindow.js';
const DESKTOP_PATH = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopIconsUtil.js';
const RENDERER_PATH = 'lib/liveWallpaper/renderer.js';
const EDITOR_SRC = readText(EDITOR_PATH);
const DESKTOP_SRC = readText(DESKTOP_PATH);
const RENDERER_SRC = readText(RENDERER_PATH);

const PICK_FILE_SRC = extractBlock(EDITOR_SRC, '    async _pickFile(row, kind) {');
const SAVE_SRC = extractBlock(EDITOR_SRC, '    async _save({close = true} = {}) {');
const WRITE_TEXT_SRC = extractBlock(DESKTOP_SRC, 'function writeTextFileToDesktop(text, filename, dropCoordinates) {');
const MODAL_SRC = extractBlock(DESKTOP_SRC, 'function windowHidePagerTaskbarModal(window, modal) {');
const GIF_FRAME_SRC = extractBlock(RENDERER_SRC, '    _addGifFrame(sample) {');

function pickRow(editor) {
    let text = '';
    const writes = [];
    return {
        get text() { return text; },
        set text(value) {
            writes.push({value, destroyed: editor._destroyed});
            text = value;
        },
        writes,
    };
}

function saveHarness({validate = async () => [], write = null, create = null} = {}) {
    const events = {writes: 0, creates: 0, toast: [], closed: 0, closeDestroyed: null,
        saved: [], button: []};
    const D = {
        parseText: () => ({set_string() {}}),
        getString: (_kf, key) => key === 'Type' ? 'Application' : '',
        toText: () => '[Desktop Entry]\nType=Application\nName=X\nExec=true\n',
        validate: validate,
        fileTag: () => 'tag1',
        write: (path, text) => {
            events.writes++;
            return write ? write(path, text) : path;
        },
        create: (id, text) => {
            events.creates++;
            return create ? create(id, text) : `/home/u/.local/share/applications/${id}`;
        },
        isValidId: () => true,
    };
    const obj = methodObject(SAVE_SRC, {
        D,
        G: 'Desktop Entry',
        Adw: {ResponseAppearance: {DESTRUCTIVE: 1, SUGGESTED: 2}},
    });
    const editor = Object.assign(obj, {
        _saving: false,
        _destroyed: false,
        _isNew: false,
        _target: '/home/u/.local/share/applications/x.desktop',
        _targetTag: 'tag1',
        _id: 'x.desktop',
        _srcPath: '/home/u/.local/share/applications/x.desktop',
        _dirty: true,
        _currentId: () => 'x.desktop',
        _currentText: () => '[Desktop Entry]\nType=Application\nName=X\nExec=true\n',
        _missing: () => [],
        _toast: message => events.toast.push({message, destroyed: editor._destroyed}),
        _onSaved: path => events.saved.push(path),
        window: {
            close: () => {
                events.closed++;
                events.closeDestroyed = editor._destroyed;
            },
        },
    });
    const saveBtn = {};
    Object.defineProperty(saveBtn, 'sensitive', {
        get: () => true,
        set: value => events.button.push({value, destroyed: editor._destroyed}),
    });
    editor._saveBtn = saveBtn;
    return {editor, events};
}

function desktopWriteHarness({failWrite = false, failClose = false, existing = []} = {}) {
    const printed = [];
    const files = [];
    const existingNames = new Set(existing);
    const GLibFake = {
        UserDirectory: {DIRECTORY_DESKTOP: 0},
        get_user_special_dir: () => '/home/u/Desktop',
        build_filenamev: parts => parts.join('/'),
        mkdir_with_parents: () => 0,
    };
    const GioFake = {
        FileCreateFlags: {NONE: 0},
        FileQueryInfoFlags: {NOFOLLOW_SYMLINKS: 1},
        FILE_ATTRIBUTE_ID_FILE: 'id::file',
        IOErrorEnum: {EXISTS: 17},
        File: {
            new_for_path(path) {
                const entry = {
                    path,
                    exists: existingNames.has(path),
                    created: false,
                    deleted: false,
                    bytes: null,
                    closed: false,
                };
                const ioError = (message, exists) => {
                    const err = new Error(message);
                    err.matches = (domain, code) =>
                        exists && domain === GioFake.IOErrorEnum && code === GioFake.IOErrorEnum.EXISTS;
                    return err;
                };
                entry.create = () => {
                    if (entry.exists)
                        throw ioError('Target exists', true);
                    entry.exists = true;
                    entry.created = true;
                    files.push(entry);
                    const id = `l1:${files.length}`;
                    const info = {get_attribute_string: key => key === 'id::file' ? id : null};
                    entry.query_info = (_attrs, _flags, _cancel) => info;
                    return {
                        query_info: (_attrs, _cancel) => info,
                        write_all(bytes) {
                            if (failWrite)
                                throw ioError('No space left on device', false);
                            entry.bytes = bytes;
                        },
                        close() {
                            entry.closed = true;
                            if (failClose)
                                throw ioError('Input/output error on close', false);
                        },
                    };
                };
                entry.get_path = () => path;
                entry.delete = () => {
                    entry.deleted = true;
                    entry.exists = false;
                };
                entry.trash = () => {
                    entry.deleted = true;
                    entry.exists = false;
                };
                return entry;
            },
        },
    };
    class FakeTextEncoder {
        encode(text) { return text; }
    }
    const write = standaloneFunction(WRITE_TEXT_SRC, 'writeTextFileToDesktop', {
        Gio: GioFake,
        GLib: GLibFake,
        TextEncoder: FakeTextEncoder,
        print: (...args) => printed.push(args.join(' ')),
    });
    return {write, files, printed, GioFake};
}

function modalHarness(displayName) {
    const state = {title: '', typeHint: null, skipTaskbar: null, skipPager: null,
        keepAbove: 0, stick: 0, grabFocus: 0};
    const handlers = new Map();
    let nextId = 1;
    const win = {
        set_type_hint: value => { state.typeHint = value; },
        set_skip_taskbar_hint: value => { state.skipTaskbar = value; },
        set_skip_pager_hint: value => { state.skipPager = value; },
        set_keep_above: value => { if (value) state.keepAbove++; },
        stick: () => { state.stick++; },
        grab_focus: () => { state.grabFocus++; },
        get_title: () => state.title,
        set_title: value => { state.title = value; },
        connect: (signal, callback) => {
            const id = nextId++;
            handlers.set(id, {signal, callback});
            return id;
        },
        disconnect: id => { handlers.delete(id); },
    };
    const Display = class {
        static get_default() { return new Display(); }
    };
    Display.$gtype = {name: displayName};
    const Gdk = {Display, WindowTypeHint: {NORMAL: 0}};
    const fn = standaloneFunction(MODAL_SRC, 'windowHidePagerTaskbarModal', {Gdk});
    const focusHandlers = () => [...handlers.values()].filter(h => h.signal === 'focus-out-event');
    return {fn, win, state, handlers, focusHandlers};
}

function gifFrameHarness({cacheBytes, cachedBytes, kept}) {
    const dropped = [];
    const Gdk = {
        MemoryFormat: {R8G8B8A8: 'rgba'},
        MemoryTexture: {
            new: (width, height, format, bytes, stride) =>
                ({width, height, format, bytes, stride}),
        },
    };
    const GLibFake = {Bytes: class { constructor(data) { this.data = data; } }};
    const Gst = {MSECOND: 1000000};
    const factory = new Function('Gdk', 'GLib', 'Gst', 'CACHE_BYTES', 'cachedBytes', `
        return {
            ${GIF_FRAME_SRC},
            getCachedBytes() { return cachedBytes; },
        };
    `);
    const player = factory(Gdk, GLibFake, Gst, cacheBytes, cachedBytes);
    player._decodedBytes = 0;
    player._kept = kept;
    player._frames = [];
    player._current = null;
    player.surfaces = [];
    player._drop = bytes => dropped.push(bytes);
    player.dropped = dropped;
    return player;
}

function gifSample(width, height, bytes, duration = 100 * 1000000) {
    return {
        get_caps: () => ({
            get_structure: () => ({
                get_int: key => [true, key === 'width' ? width : height],
            }),
        }),
        get_buffer: () => ({
            get_size: () => bytes,
            duration,
            extract_dup: () => new ArrayBuffer(0),
        }),
    };
}

export function run({assert, assertEqual}) {
    return [
        // ── 1. editorWindow async lifecycle ───────────────────────────────
        ['unit: _pickFile applies the chosen icon while the editor is alive', async () => {
            const editor = Object.assign(
                methodObject(PICK_FILE_SRC, {chooseFile: async () => '/usr/share/icons/a.png'}),
                {_destroyed: false, window: {}},
            );
            const row = pickRow(editor);
            await editor._pickFile(row, 'icon');
            assertEqual(row.text, '/usr/share/icons/a.png', 'chosen icon path');
            assertEqual(row.writes.length, 1, 'exactly one row write');
            assertEqual(row.writes[0].destroyed, false, 'write happened while alive');
        }],

        ['unit: _pickFile ignores non-icon rows without opening a chooser', async () => {
            let called = 0;
            const editor = Object.assign(
                methodObject(PICK_FILE_SRC, {chooseFile: async () => { called++; return '/x'; }}),
                {_destroyed: false, window: {}},
            );
            const row = pickRow(editor);
            await editor._pickFile(row, 'exec');
            assertEqual(called, 0, 'chooser calls');
            assertEqual(row.writes.length, 0, 'row writes');
        }],

        ['RED _pickFile: chooser result must be discarded when the editor was destroyed while waiting', async () => {
            let resolveChoice;
            const chooseFile = () => new Promise(resolve => { resolveChoice = resolve; });
            const editor = Object.assign(methodObject(PICK_FILE_SRC, {chooseFile}), {
                _destroyed: false,
                window: {},
            });
            const row = pickRow(editor);
            const pending = editor._pickFile(row, 'icon');
            assert(typeof resolveChoice === 'function', 'chooseFile must be called');
            editor._destroyed = true;
            resolveChoice('/usr/share/icons/a.png');
            await pending;
            assertEqual(row.writes.length, 0,
                `row written after editor destroy: ${JSON.stringify(row.writes)}`);
        }],

        ['unit: _save writes, reports and closes while the editor is alive', async () => {
            const {editor, events} = saveHarness();
            const result = await editor._save();
            assertEqual(result, '/home/u/.local/share/applications/x.desktop', 'saved path');
            assertEqual(events.writes, 1, 'write calls');
            assertEqual(events.creates, 0, 'create calls');
            assertEqual(events.closed, 1, 'window close calls');
            assertEqual(events.closeDestroyed, false, 'close while alive');
            assertEqual(events.saved.length, 1, '_onSaved calls');
            assertEqual(events.button.length, 2, 'save button toggled twice');
            assertEqual(events.button[0].value, false, 'button disabled while saving');
            assertEqual(events.button[1].value, true, 'button re-enabled');
            assertEqual(events.button.some(b => b.destroyed), false, 'button touched only while alive');
        }],

        ['RED _save: must abort when the editor is destroyed during async validation', async () => {
            let releaseValidation;
            const {editor, events} = saveHarness({
                validate: () => new Promise(resolve => { releaseValidation = resolve; }),
            });
            const pending = editor._save();
            assert(typeof releaseValidation === 'function', 'validate must be called');
            editor._destroyed = true;
            releaseValidation([]);
            const result = await pending;
            const buttonAfterDestroy = events.button.filter(entry => entry.destroyed);
            assert(events.writes === 0 && events.creates === 0 && events.closed === 0 &&
                buttonAfterDestroy.length === 0,
            `_save continued after destroy: result=${JSON.stringify(result)} ` +
                `writes=${events.writes} creates=${events.creates} closed=${events.closed} ` +
                `buttonAfterDestroy=${JSON.stringify(buttonAfterDestroy)} ` +
                `toast=${JSON.stringify(events.toast)}`);
            assertEqual(result, null, 'result after destroyed');
        }],

        // ── 2. desktopIconsUtil write cleanup and modal listener ──────────
        ['unit: writeTextFileToDesktop writes content and picks a free suffix on collisions', () => {
            const h = desktopWriteHarness({existing: ['/home/u/Desktop/note.txt']});
            h.write('hello', 'note.txt');
            const created = h.files.filter(entry => entry.created);
            assertEqual(created.length, 1, 'created file count');
            assertEqual(created[0].path, '/home/u/Desktop/note (2).txt', 'collision suffix');
            assertEqual(created[0].bytes, 'hello', 'written text');
            assertEqual(created[0].closed, true, 'stream closed');
            assertEqual(created[0].deleted, false, 'successful file kept');
            assertEqual(h.printed.length, 0, 'no error printed');
        }],

        ['RED writeTextFileToDesktop: write_all failure must remove the partial file', () => {
            const h = desktopWriteHarness({failWrite: true});
            h.write('hello', 'note.txt');
            const created = h.files.find(entry => entry.created);
            assert(created, 'candidate file was created');
            assert(created.deleted || !created.exists,
                `partial desktop file left after write_all failure: path=${created.path} ` +
                `exists=${created.exists} closed=${created.closed}`);
            assert(h.printed.length === 1, 'failure must still be reported');
        }],

        ['RED writeTextFileToDesktop: close failure must remove the partial file', () => {
            const h = desktopWriteHarness({failClose: true});
            h.write('hello', 'note.txt');
            const created = h.files.find(entry => entry.created);
            assert(created, 'candidate file was created');
            assert(created.deleted || !created.exists,
                `partial desktop file left after close failure: path=${created.path} ` +
                `exists=${created.exists} closed=${created.closed}`);
            assert(h.printed.length === 1, 'failure must still be reported');
        }],

        ['unit: windowHidePagerTaskbarModal sets X11 hints and grabs focus', () => {
            const h = modalHarness('GdkX11Display');
            h.fn(h.win, true);
            assertEqual(h.state.typeHint, 0, 'normal type hint');
            assertEqual(h.state.skipTaskbar, true, 'skip taskbar');
            assertEqual(h.state.skipPager, true, 'skip pager');
            assertEqual(h.state.grabFocus, 1, 'focus grabbed once');
        }],

        ['unit: windowHidePagerTaskbarModal non-modal call attaches no focus-out handler', () => {
            const h = modalHarness('GdkWaylandDisplay');
            h.fn(h.win, false);
            assertEqual(h.focusHandlers().length, 0, 'non-modal must not add focus-out handler');
            assertEqual(h.state.grabFocus, 0, 'non-modal must not grab focus');
            assertEqual(h.state.title, ' ', 'title keeps the Wayland trailing space');
        }],

        ['unit: windowHidePagerTaskbarModal keeps a modal Wayland window above on focus-out', () => {
            const h = modalHarness('GdkWaylandDisplay');
            h.fn(h.win, true);
            const handlers = h.focusHandlers();
            assertEqual(handlers.length, 1, 'one focus-out handler');
            handlers[0].callback();
            assertEqual(h.state.keepAbove, 1, 'keep above on focus out');
            assertEqual(h.state.stick, 1, 'stick on focus out');
            assert(h.state.grabFocus >= 2, 'focus grabbed on connect and focus-out');
        }],

        ['RED windowHidePagerTaskbarModal: repeated modal calls must not stack focus-out handlers', () => {
            const h = modalHarness('GdkWaylandDisplay');
            h.fn(h.win, true);
            h.fn(h.win, true);
            assertEqual(h.focusHandlers().length, 1,
                `repeated calls stacked ${h.focusHandlers().length} focus-out handlers`);
        }],

        // ── 3. taskbarOverflowLogic residual boundaries ───────────────────
        ['unit: stackPillsForCount places start and end pills for split layouts', async () => {
            const {stackPillsForCount} = await import(
                '../modules/alienware-dash-to-panel@hsx2coder/taskbarOverflowLogic.js');
            assertEqual(JSON.stringify(stackPillsForCount({total: 3, idle: 1, count: 3, layout: 'SPLIT'})),
                JSON.stringify({start: false, end: false}), 'no overflow');
            assertEqual(JSON.stringify(stackPillsForCount({total: 4, idle: 2, count: 3, layout: 'SPLIT'})),
                JSON.stringify({start: true, end: false}), 'only idle pins overflow');
            assertEqual(JSON.stringify(stackPillsForCount({total: 4, idle: 1, count: 2, layout: 'PINNED'})),
                JSON.stringify({start: true, end: true}), 'both fans overflow');
            assertEqual(JSON.stringify(stackPillsForCount({total: 4, idle: 1, count: 3, layout: 'SINGLE'})),
                JSON.stringify({start: false, end: true}), 'single fan only at the end');
            assertEqual(JSON.stringify(stackPillsForCount({total: 4, idle: 4, count: 2, layout: 'SPLIT'})),
                JSON.stringify({start: true, end: false}), 'all idle pins stay in the start fan');
        }],

        ['unit: partitionStackedFanItems respects maxVisible even when pixels fit', async () => {
            const {partitionStackedFanItems} = await import(
                '../modules/alienware-dash-to-panel@hsx2coder/taskbarOverflowLogic.js');
            const items = [
                {id: 'a', isPinned: true, isRunning: true, lastActiveSeq: 3, width: 10},
                {id: 'b', isPinned: true, isRunning: true, lastActiveSeq: 2, width: 10},
                {id: 'c', isPinned: true, isRunning: true, lastActiveSeq: 1, width: 10},
            ];
            const result = partitionStackedFanItems({
                items, availableSize: 1000, slotSize: 10, preferMru: false,
                layout: 'SINGLE', maxVisible: 2,
            });
            assertEqual(result.visibleIds.join(','), 'a,b', 'count-limited visible items');
            assertEqual(result.hiddenIds.join(','), 'c', 'count-limited hidden items');
            assertEqual(result.showTrigger, true, 'overflow trigger shown');
        }],

        // ── 4. liveWallpaper GIF cache accounting ─────────────────────────
        ['unit: _addGifFrame stores a frame within the reservation when actual bytes match the estimate', () => {
            const cache = 1024 * 1024;
            const width = 100;
            const height = 1;
            const estimate = width * height * 4;
            const player = gifFrameHarness({cacheBytes: cache, cachedBytes: estimate, kept: estimate});
            player._addGifFrame(gifSample(width, height, estimate));
            assertEqual(player._frames.length, 1, 'frame stored');
            assertEqual(player._frames[0][1], 100, 'delay ms');
            assertEqual(player.getCachedBytes(), estimate, 'accounted bytes unchanged');
            assertEqual(player._current, player._frames[0][0], 'first frame shown');
            assertEqual(player.dropped.length, 1, 'temporary bytes dropped');
        }],

        ['RED _addGifFrame: actual frame bytes above the reservation must not overrun CACHE_BYTES', () => {
            const cache = 1024 * 1024;
            const width = 100;
            const height = 1;
            const estimate = width * height * 4;
            // The reservation (from gifInfo's tight width*height*4) is already
            // counted at the cap; the decoder hands over a larger buffer (e.g.
            // padded rowstride), which the method's own upward-adjustment branch
            // accepts without checking CACHE_BYTES.
            const actualFrameBytes = estimate + 512;
            const player = gifFrameHarness({cacheBytes: cache, cachedBytes: cache, kept: estimate});
            player._addGifFrame(gifSample(width, height, actualFrameBytes));
            assert(player.getCachedBytes() <= cache,
                `cachedBytes=${player.getCachedBytes()} exceeds CACHE_BYTES=${cache} ` +
                `(reserved=${estimate}, actual=${actualFrameBytes}, kept=${player._kept}, ` +
                `frames=${player._frames.length})`);
        }],
    ];
}
