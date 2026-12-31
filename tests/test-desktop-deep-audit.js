// In-process unit tests for desktop autofs guards, cut publishing, clipboard
// async ordering and one-shot Nautilus sync. All Shell/GTK/Gio I/O is faked.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CUT_MIMETYPES, cutUris} from '../modules/alienware-desktop-enable-gnome@hsx2coder/cutClipboard.js';

const MOD = 'modules/alienware-desktop-enable-gnome@hsx2coder';
imports.searchPath.unshift(`${GLib.get_current_dir()}/${MOD}/app`);
const AsyncFiles = imports.asyncFiles;

function readText(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function methodBody(rel, name) {
    const src = readText(rel);
    const m = src.match(new RegExp(`^    (?:async )?${name} ?\\([^\\n]*\\{\\n[\\s\\S]*?^    \\}$`, 'm'));
    if (!m)
        throw new Error(`method not found: ${name}`);
    return m[0];
}

function makeClass(body, params, values) {
    return new Function(...params, `class Fx {\n${body}\n}\nreturn Fx;`)(...values);
}

function mayReadHarness() {
    const body = methodBody(`${MOD}/app/gitStatus.js`, '_mayRead');
    const calls = [];
    const Fx = makeClass(body, ['Gio', 'mayRead', 'isAutofsPath'], [
        {FileQueryInfoFlags: {NOFOLLOW_SYMLINKS: 0}, FileType: {REGULAR: 1, DIRECTORY: 2}},
        async (file, _includeRemote, cancellable) => {
            calls.push({file, cancellable});
            return 'readable';
        },
        path => path === '/mnt/auto' || path.startsWith('/mnt/auto/'),
    ]);
    const make = () => {
        const art = new Fx();
        art._readable = new Map();
        return {art};
    };
    return {make, calls};
}

function cutPublisher() {
    const readers = [];
    const t = {content: {}, published: []};
    const Clipboard = {
        get_mimetypes: () => Object.keys(t.content),
        get_content: (_type, mime, cb, text = t.content[mime]) => readers.push(() => {
            let freed = false;
            const data = text === null || text === undefined ? null : new TextEncoder().encode(text);
            const alive = value => () => {
                if (freed)
                    throw new Error('clipboard bytes used after they were freed');
                return value;
            };
            const bytes = data ? {get_size: alive(data.length), get_data: alive(data)} : null;
            cb(null, bytes);
            freed = true;
        }),
    };
    const body = methodBody(`${MOD}/extension.js`, '_publishCutFiles');
    const Fx = makeClass(body, ['Clipboard', 'CLIPBOARD_TYPE', 'CUT_MIMETYPES', 'cutUris', 'TextDecoder', 'Gio', 'GLib'], [
        Clipboard, 1, CUT_MIMETYPES, cutUris, TextDecoder, Gio,
        {
            Variant: GLib.Variant,
            UserDirectory: {DIRECTORY_DESKTOP: 0},
            get_user_special_dir: () => '/home/u/Desktop',
        },
    ]);
    t.self = new Fx();
    t.self.data = {cutFiles: {set_state: state => t.published.push(state.deepUnpack().join())}};
    t.change = content => {
        t.content = content;
        t.self._publishCutFiles();
    };
    t.answerAt = index => readers.splice(index, 1)[0]?.();
    t.answer = () => t.answerAt(0);
    t.flush = () => {
        for (let i = 0; i < 20 && readers.length; i++)
            t.answer();
    };
    t.waiting = () => readers.length;
    return t;
}

function clipboardHarness() {
    const requests = [];
    const clipboard = {
        request_contents(atom, cb) { requests.push({kind: 'contents', atom, cb}); },
        request_text(cb) { requests.push({kind: 'text', cb}); },
    };
    const fakeGdk = {Atom: {intern: name => name}};
    const fakeGtk = {Clipboard: {get: () => clipboard}};
    const ByteArray = {toString: bytes => new TextDecoder().decode(bytes)};
    const body = methodBody(`${MOD}/app/desktopManager.js`, '_updateClipBoard');
    const Fx = makeClass(body, ['Gdk', 'Gtk', 'ByteArray'], [fakeGdk, fakeGtk, ByteArray]);
    const art = new Fx();
    art._isCut = false;
    art._clipboardFiles = null;
    const applied = [];
    art._setClipboardContent = text => applied.push(text);
    const answerContents = (request, text) => {
        const data = text === null ? null : new TextEncoder().encode(text);
        request.cb(clipboard, data ? {get_data: () => data} : null);
    };
    const answerText = (request, text) => request.cb(clipboard, text);
    return {art, requests, applied, answerContents, answerText};
}

function syncHarness() {
    const timers = [];
    const logs = [];
    const state = {calls: 0, behavior: () => ({written: [], errors: []})};
    const fakeGLib = {
        PRIORITY_LOW: 0,
        SOURCE_REMOVE: false,
        timeout_add_seconds(priority, seconds, cb) {
            timers.push({priority, seconds, cb});
            return timers.length;
        },
    };
    const fakeGio = {File: {new_for_path: path => ({path})}};
    const NautilusSync = {
        syncIfEnabled(file) {
            state.calls++;
            return state.behavior(file);
        },
    };
    const fakeConsole = {log: text => logs.push(text), warn: text => logs.push(text)};
    const body = methodBody(`${MOD}/extension.js`, '_scheduleNautilusSync');
    const api = new Function('GLib', 'Gio', 'NautilusSync', 'console',
        `let _nautilusSyncedOnce = false;
         class Fx {${body}}
         return {Fx, get once() { return _nautilusSyncedOnce; }, set once(v) { _nautilusSyncedOnce = v; }};`
    )(fakeGLib, fakeGio, NautilusSync, fakeConsole);
    const make = () => {
        const art = new api.Fx();
        art.data = {nautilusSyncId: 0};
        art.path = '/extension';
        return art;
    };
    return {api, state, timers, logs, make};
}

function extractMethodSource(source, signature) {
    const start = source.indexOf(signature);
    if (start < 0)
        throw new Error(`Missing method: ${signature}`);
    let i = source.indexOf('{', start);
    let depth = 0;
    let quote = null;
    for (; i < source.length; i++) {
        const c = source[i];
        if (quote) {
            if (c === '\\') {
                i++;
                continue;
            }
            if (c === quote)
                quote = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            quote = c;
            continue;
        }
        if (c === '/' && source[i + 1] === '/') {
            const nl = source.indexOf('\n', i);
            i = nl < 0 ? source.length : nl;
            continue;
        }
        if (c === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);
            i = end < 0 ? source.length : end + 1;
            continue;
        }
        if (c === '{')
            depth++;
        else if (c === '}' && --depth === 0)
            return source.slice(start, i + 1);
    }
    throw new Error(`Unclosed method: ${signature}`);
}

function methodBySignature(rel, signature) {
    return extractMethodSource(readText(rel), signature);
}

function methodByName(source, name) {
    let start = source.indexOf(`    ${name}(`);
    if (start < 0)
        start = source.indexOf(`    async ${name}(`);
    if (start < 0)
        return null;
    const brace = source.indexOf('{', start);
    return extractMethodSource(source, source.slice(start, brace + 1));
}

function makeEmitter() {
    let nextId = 1;
    const handlers = new Map();
    return {
        handlers,
        connect(name, cb) {
            const id = nextId++;
            handlers.set(id, {name, cb});
            return id;
        },
        disconnect(id) {
            handlers.delete(id);
        },
        emit(name, ...args) {
            for (const {name: event, cb} of [...handlers.values()]) {
                if (event === name)
                    cb(this, ...args);
            }
        },
    };
}

function autoArHarness({mode = 'passphrase'} = {}) {
    const rel = `${MOD}/app/autoAr.js`;
    const src = readText(rel);
    const methods = [
        methodBySignature(rel, '    async doExtractFile(fullPath, folder, folderName, counter = 1) {'),
        methodBySignature(rel, '    _waitButtons() {'),
        methodBySignature(rel, '    _destroy() {'),
    ];
    if (src.includes('    _cancelOperation() {'))
        methods.push(methodBySignature(rel, '    _cancelOperation() {'));
    const calls = {
        uninhibit: 0, disconnected: [], containerDestroyed: false, cancel: 0,
        unregister: 0, notify: [], finished: [],
    };
    const fakeGLib = {
        PRIORITY_DEFAULT: 0,
        timeout_add() { return 1; },
        source_remove() { return true; },
    };
    class FakeCancellable {
        constructor() {
            this.cancelled = false;
            this.cancelCount = 0;
        }
        cancel() {
            this.cancelled = true;
            this.cancelCount++;
            calls.cancel++;
        }
        is_cancelled() {
            return this.cancelled;
        }
    }
    const passErr = {
        code: 7, domain: 5, message: 'passphrase',
        matches() { return false; },
    };
    const folderError = {message: 'permission denied', matches() { return false; }};
    const fakeGio = {
        Cancellable: FakeCancellable,
        FileInfo: class { set_attribute_uint32() {} },
        FILE_ATTRIBUTE_UNIX_MODE: 0,
        FileQueryInfoFlags: {NONE: 0},
        IOErrorEnum: {CANCELLED: 1, EXISTS: 2},
        File: {new_for_path: path => ({
            get_basename: () => path.split('/').pop(),
            get_path: () => path,
            query_exists: () => false,
        })},
    };
    const extractor = {
        set_output_is_dest() {},
        set_passphrase() {},
        connect() { return 1; },
        disconnect() {},
        get_total_size() { return 0; },
    };
    const GnomeAutoar = {
        PASSPHRASE_REQUIRED_ERRNO: 7,
        Extractor: Object.assign(function () {}, {
            new: () => extractor,
            quark: () => 5,
        }),
    };
    const autoAr = {
        _elementsChangedId: 77,
        _desktopManager: {fileProgress: {unregisterExternal() { calls.unregister++; }}},
        async runToolAsync() {
            if (mode === 'passphrase')
                throw passErr;
        },
        notify(title, text) { calls.notify.push([title, text]); },
        disconnect(id) { calls.disconnected.push(id); },
        _updateLegacyWindowVisibility() {},
    };
    const container = {
        _waitingForPasswordDialog: false,
        destroyed: false,
        destroy() {
            this.destroyed = true;
            calls.containerDestroyed = true;
            calls.uninhibit++;
        },
    };
    const processLabel = {set_label(text) { this.text = text; }};
    const processBar = {pulse() {}, set_fraction() {}, hide() {}, show() {}};
    const passEntry = {show() {}, hide() {}, get_text() { return ''; }};
    const passOkButton = {show() {}, set_receives_default() {}};
    const folder = {
        async make_directory_async_promise() {
            if (mode === 'folder-error')
                throw folderError;
        },
        async set_attributes_async_promise() {},
        get_path: () => '/tmp/a',
        get_basename: () => 'a',
        query_exists: () => false,
    };
    const Fx = new Function('Gio', 'GLib', 'GnomeAutoar', '_',
        `return class {\n${methods.join('\n')}\n};`)(fakeGio, fakeGLib, GnomeAutoar, s => s);
    const dlg = new Fx();
    Object.assign(dlg, {
        _autoAr: autoAr, _waitingForPassword: false, _currentPassword: null,
        _buttonPromiseAccept: null, _cancellable: new FakeCancellable(),
        _container: container, _processLabel: processLabel, _processBar: processBar,
        _passEntry: passEntry, _passOkButton: passOkButton,
        _elementsChangedId: 77, _bubbleOp: {}, _destroyed: false, _timer: 0,
        _removeTimer() { this._timer = 0; },
        _finishBubble(state) { calls.finished.push(state); },
        async _cleanupFile() {},
    });
    return {dlg, folder, calls, methods};
}

function compressDialogHarness() {
    const rel = `${MOD}/app/autoAr.js`;
    const ctor = methodBySignature(rel,
        '    constructor(desktopManager, fileList, destinationFolder, parentWindow) {');
    const makeWidget = () => Object.assign(makeEmitter(), {
        pack_start() {}, add() {}, show_all() {}, show() {}, hide() {},
        popup() {}, get_style_context: () => ({add_class() {}}),
        add_button() { return makeWidget(); },
        get_content_area() { return makeWidget(); },
        get_text() { return 'archive'; },
        get_text_length() { return 7; },
        set_receives_default() {},
        close() {},
        response() {},
        add_class() {},
    });
    function Widget() { return makeWidget(); }
    const fakeGtk = {
        Dialog: class extends Widget {
            constructor() {
                const self = super();
                const content = makeWidget();
                self.get_content_area = () => content;
                self.add_button = () => makeWidget();
                return self;
            }
        },
        Label: Widget,
        Box: Widget,
        Entry: Widget,
        Button: Widget,
        Image: Widget,
        Popover: Widget,
        WindowPosition: {CENTER_ALWAYS: 1},
        Orientation: {VERTICAL: 1, HORIZONTAL: 2},
        Align: {CENTER: 1},
        InputPurpose: {PASSWORD: 1},
        ResponseType: {ACCEPT: 1, CANCEL: 2},
    };
    const hideCalls = [];
    const manager = {
        _fileList: [],
        hidePopup() { hideCalls.push('hide'); },
        showPopup() {},
    };
    const Cls = new Function('Gtk', 'Prefs', 'Enums', '_',
        `return class {\n${ctor}\n` +
        `_fillComboBox() { this._compressOptions = [{extension: '.zip', password: false, selected_icon: {}}]; }\n` +
        `_updateStatus() {}\n};`)(fakeGtk, {nautilusCompression: null},
        {CompressionType: {ZIP: 0}}, s => s);
    const dlg = new Cls(manager, [], '/tmp', null);
    return {dlg, hideCalls};
}

function fileProgressHarness() {
    const rel = `${MOD}/app/fileProgressManager.js`;
    const src = readText(rel);
    const managerMethods = [
        '_armHideTimerIfDone', '_hideOpNow', '_dismissOp', '_clearOpHideTimer',
        '_allOps', '_hideDelayFor',
    ].map(name => methodByName(src, name)).filter(Boolean);
    const itemMethods = ['requestCancel', 'setCancelled', 'setError', 'setCompleted']
        .map(name => methodByName(src, name)).filter(Boolean);
    const timers = new Map();
    let nextId = 1;
    const removed = [];
    const fakeGLib = {
        PRIORITY_DEFAULT: 0,
        timeout_add(_priority, delay, cb) {
            const id = nextId++;
            timers.set(id, {delay, cb, removed: false});
            return id;
        },
        source_remove(id) {
            removed.push(id);
            const timer = timers.get(id);
            if (timer)
                timer.removed = true;
            timers.delete(id);
            return true;
        },
        Source: {remove(id) { return fakeGLib.source_remove(id); }},
        get_monotonic_time: () => 0,
        format_size: n => `${n} B`,
    };
    const Manager = new Function('GLib', '_',
        `return class {\n${managerMethods.join('\n')}\n};`)(fakeGLib, s => s);
    const Item = new Function('GLib', '_',
        `return class {\n${itemMethods.join('\n')}\n};`)(fakeGLib, s => s);
    return {timers, removed, fakeGLib, Manager, Item};
}

function etaHarness() {
    const rel = `${MOD}/app/fileProgressManager.js`;
    const methods = ['_detailText', '_etaText', '_formatDuration']
        .map(name => methodBody(rel, name));
    const fakeGLib = {
        get_monotonic_time: () => 10 * 1000000,
        format_size: bytes => `${Math.round(bytes / 1048576)} MiB`,
    };
    const Cls = new Function('GLib', '_',
        `return class {\n${methods.join('\n')}\n};`)(fakeGLib, s => s);
    const art = new Cls();
    Object.assign(art, {
        _finished: false, _endState: null, _primaryText: null, _secondaryText: null,
        _doneBytes: 5 * 1048576, _totalBytes: 10 * 1048576,
        _completedItems: 0, _totalItems: 1, _startMono: 0,
    });
    return {art};
}

function fileItemHarness() {
    const rel = `${MOD}/app/fileItem.js`;
    const src = readText(rel);
    const methods = [
        methodBody(rel, '_refreshMetadataAsync'),
        methodBody(rel, '_refreshTrashIcon'),
    ];
    const setter = extractMethodSource(src, '    set metadataTrusted(value) {');
    const fakeGio = {
        Cancellable: class {
            constructor() {
                this.cancelled = false;
            }
            cancel() {
                this.cancelled = true;
            }
        },
        FileInfo: class { set_attribute_string() {} },
        FileQueryInfoFlags: {NONE: 0},
        IOErrorEnum: {CANCELLED: 1},
    };
    const fakeGLib = {PRIORITY_DEFAULT: 0, PRIORITY_LOW: 0};
    const Cls = new Function('Gio', 'GLib', 'Enums', 'print', '_',
        `return class {\n${methods.join('\n')}\n${setter}\n};`)(fakeGio, fakeGLib,
        {DEFAULT_ATTRIBUTES: 0}, () => {}, s => s);
    return {Cls, fakeGio};
}

function dragEmptyHarness() {
    const rel = `${MOD}/app/fileItem.js`;
    const src = readText(rel);
    const handler = extractMethodSource(src,
        '(widget, context, x, y, selection, info, time) => {');
    const calls = [];
    const fn = new Function('Gdk', 'DesktopIconsUtil', 'Enums', 'Gtk', 'Gio', 'DBusUtils', '_',
        `return (${handler});`)({
        DragAction: {COPY: 1},
        atom_intern: name => name,
    }, {
        getFilesFromNautilusDnD: () => [],
    }, {
        DndTargetInfo: {GNOME_ICON_LIST: 1, URI_LIST: 2},
        FileType: {USER_DIRECTORY_TRASH: 3, EXTERNAL_DRIVE: 4},
    }, {
        drag_finish(context, success, del, time) {
            calls.push({context, success, del, time});
        },
    }, {
        File: {new_for_uri: () => ({get_basename: () => 'x'})},
    }, {
        RemoteFileOperations: {
            MoveURIsRemote() {}, CopyURIsRemote() {}, TrashURIsRemote() {},
        },
    }, s => s);
    const self = {
        _hasToRouteDragToGrid: () => false,
        _desktopManager: {dragItem: null},
        _file: {get_uri: () => 'file:///desktop/a'},
        _isValidDesktopFile: false,
        _isSelected: false,
        _x1: 0, _y1: 0,
        _fileExtra: 0,
    };
    const context = {get_selected_action: () => 1};
    return {
        invoke() {
            fn.call(self, null, context, 0, 0, {}, 1, 999);
            return calls;
        },
    };
}

function makeFakeProgressItem(calls, message) {
    return {
        _endState: null, _finished: false, _cancelling: false, _primaryText: message,
        _cancelled: false, errors: 0, completed: 0,
        requestCancel() {
            this._cancelled = true;
            this._cancelling = true;
            this._endState = 'cancelled';
            this._primaryText = 'Cancelling…';
        },
        setCancelled(msg) {
            calls.cancelled = (calls.cancelled || 0) + 1;
            this._cancelled = true;
            this._cancelling = false;
            this._finished = true;
            this._endState = 'cancelled';
            this._primaryText = msg || 'Cancelled';
            calls.hideArmed = (calls.hideArmed || 0) + 1;
        },
        setError(msg) {
            this.errors++;
            this._finished = true;
            this._endState = 'error';
            this._primaryText = msg;
            calls.error++;
        },
        setCompleted() {
            this.completed++;
            this._finished = true;
            this._endState = 'done';
            calls.completed++;
        },
    };
}

function pasteHarness({mode = 'pending'} = {}) {
    const rel = `${MOD}/app/desktopManager.js`;
    const method = methodBody(rel, '_doPaste');
    const calls = {add: 0, error: 0, completed: 0, copy: 0, updates: 0,
        cancelled: 0, hideArmed: 0};
    const items = [];
    const pending = [];
    const fileProgress = {
        addOperation(id, type, count, message) {
            calls.add++;
            const item = makeFakeProgressItem(calls, message);
            items.push(item);
            return item;
        },
    };
    const LocalFileOps = {
        copyItemsWithProgress(files, folderUri, progressItem) {
            calls.copy++;
            if (mode === 'cancel-reject') {
                progressItem.requestCancel();
                return Promise.reject(new Error('Operation cancelled'));
            }
            return new Promise((resolve, reject) => {
                pending.push({resolve, reject, progressItem});
            });
        },
        moveItemsWithProgress(files, folderUri, progressItem) {
            return LocalFileOps.copyItemsWithProgress(files, folderUri, progressItem);
        },
    };
    const fakePrefs = {
        desktopSettings: {get_boolean: () => false},
    };
    const fakeGio = {
        File: {
            new_for_uri: uri => ({
                has_parent: () => true,
                get_basename: () => uri.split('/').pop(),
                get_child: () => ({query_exists: () => false}),
            }),
        },
    };
    const fakeGLib = {
        PRIORITY_DEFAULT: 0,
        timeout_add() { return 1; },
    };
    const Cls = new Function('Prefs', 'DBusUtils', 'Gio', 'GLib', 'LocalFileOps', '_',
        `return class {\n${method}\n};`)(fakePrefs, {
        RemoteFileOperations: {MoveURIsRemote() {}, CopyURIsRemote() {}},
    }, fakeGio, fakeGLib, LocalFileOps, s => s);
    const ctx = new Cls();
    Object.assign(ctx, {
        _clipboardFiles: [], _isCut: false,
        _desktopDir: {get_uri: () => 'file:///home/u/Desktop', equal: () => true,
            get_basename: () => 'Desktop', get_child: () => ({query_exists: () => false})},
        fileProgress,
        async _confirmOverwrite() { return true; },
        _consumeCutClipboard() {},
        async _updateDesktop() { calls.updates++; },
    });
    const folder = ctx._desktopDir;
    return {ctx, folder, calls, items, pending, LocalFileOps};
}

function removeLocalHarness({mode = 'cancel-reject'} = {}) {
    const rel = `${MOD}/app/desktopManager.js`;
    const src = readText(rel);
    const method = extractMethodSource(src, '    _removeLocalWithCard(uriList, mode) {');
    const calls = {add: 0, error: 0, completed: 0, cancelled: 0, hideArmed: 0,
        refreshes: 0, refreshKind: null};
    const items = [];
    const fileProgress = {
        addOperation(id, type, count, message) {
            calls.add++;
            const item = makeFakeProgressItem(calls, message);
            items.push(item);
            return item;
        },
    };
    const LocalFileOps = {
        removeItemsWithProgress(_uris, _mode, progressItem) {
            if (mode === 'cancel-reject') {
                progressItem.requestCancel();
                return Promise.reject(new Error('Operation cancelled'));
            }
            return Promise.resolve(true);
        },
    };
    const Cls = new Function('LocalFileOps', '_',
        `return class {\n${method}\n};`)(LocalFileOps, s => s);
    const ctx = new Cls();
    Object.assign(ctx, {
        fileProgress,
        _refreshAfterOp(kind) {
            calls.refreshes++;
            calls.refreshKind = kind;
        },
    });
    return {ctx, calls, items};
}

function emptyTrashHarness({itemCount = 0, mode = 'success'} = {}) {
    const rel = `${MOD}/app/desktopManager.js`;
    const src = readText(rel);
    const methods = [
        extractMethodSource(src, '    doEmptyTrash(askConfirmation = true) {'),
        extractMethodSource(src, '    async _emptyTrashWithCard() {'),
        extractMethodSource(src, '    _refreshAfterOp(_kind) {'),
    ];
    const calls = {enumerate: 0, add: 0, updates: 0, error: 0, completed: 0,
        cancelled: 0, hideArmed: 0, refreshes: 0};
    const items = [];
    let batchesLeft = itemCount > 0 ? 1 : 0;
    const enumerator = {
        next_files_async(_max, _prio, _cancel, cb) { cb(this, null); },
        next_files_finish() {
            if (batchesLeft <= 0)
                return [];
            batchesLeft--;
            return Array.from({length: itemCount}, (_, i) => ({
                get_name: () => `item${i}`,
            }));
        },
        close_async(_prio, _cancel, cb) { cb(this, null); },
        close_finish() {},
    };
    const trashDir = {
        enumerate_children_async(_attrs, _flags, _prio, _cancel, cb) {
            calls.enumerate++;
            cb(this, null);
        },
        enumerate_children_finish() { return enumerator; },
        get_child(child) {
            return {get_uri: () => `trash:///${child?.get_name?.() || 'item'}`};
        },
    };
    const fakeGio = {
        FILE_ATTRIBUTE_STANDARD_NAME: 0,
        FileQueryInfoFlags: {NONE: 0},
        File: {
            new_for_uri: () => trashDir,
            new_for_path: () => trashDir,
        },
    };
    const fakeGLib = {
        PRIORITY_DEFAULT: 0,
        timeout_add() { return 1; },
        get_user_data_dir: () => '/home/u/.local/share',
    };
    const Cls = new Function('Gio', 'GLib', 'LocalFileOps', '_',
        `return class {\n${methods.join('\n')}\n};`)(fakeGio, fakeGLib, {
        removeItemsWithProgress: async (_uris, _mode, progressItem) => {
            if (mode === 'cancel-reject') {
                progressItem.requestCancel();
                throw new Error('Operation cancelled');
            }
            return true;
        },
    }, s => s);
    const ctx = new Cls();
    Object.assign(ctx, {
        fileProgress: {
            addOperation(id, type, count, message) {
                calls.add++;
                const item = makeFakeProgressItem(calls, message);
                items.push(item);
                return item;
            },
        },
        _refreshAfterOp() { calls.refreshes++; },
        async _updateDesktop() { calls.updates++; },
    });
    return {ctx, calls, items};
}

function dbusProxyHarness() {
    const rel = `${MOD}/app/dbusUtils.js`;
    const src = readText(rel);
    const methods = [
        'connectSignalToProxy', 'connectToProxy',
        'disconnectFromProxy', 'disconnectSignalFromProxy', 'makeNewProxy',
    ].map(name => methodByName(src, name)).filter(Boolean);
    const calls = {connected: [], connectedSignals: [], disconnected: [], disconnectedSignals: [], errors: []};
    const proxies = [];
    const fakeGio = {
        DBus: {system: {}, session: {}},
        DBusProxyFlags: {NONE: 0, DO_NOT_AUTO_START_AT_CONSTRUCTION: 1},
        DBusProxy: {
            Flags: {NONE: 0, DO_NOT_AUTO_START_AT_CONSTRUCTION: 1},
            makeProxyWrapper: function () {
                return function (_session, _name, _path, callback) {
                    const proxy = {
                        id: proxies.length,
                        connect(signal, cb) {
                            calls.connected.push({id: this.id, signal, cb});
                            return calls.connected.length;
                        },
                        connectSignal(signal, cb) {
                            calls.connectedSignals.push({id: this.id, signal, cb});
                            return calls.connectedSignals.length;
                        },
                        disconnect(id) { calls.disconnected.push(id); },
                        disconnectSignal(id) { calls.disconnectedSignals.push(id); },
                    };
                    proxies.push(proxy);
                    callback(proxy, null);
                };
            },
        },
    };
    const Cls = new Function('Gio', 'DesktopIconsUtil', 'print', 'console',
        `return class {\n${methods.join('\n')}\n};`)(fakeGio, {
        waitDelayMs: async () => {},
    }, () => {}, {error(...args) { calls.errors.push(args.map(a => a?.message || String(a))); }});
    const pm = new Cls();
    Object.assign(pm, {
        _dbusManager: {
            getInterface: () => '<xml/>',
            checkIsAvailable: () => true,
        },
        _serviceName: 'svc', _objectName: '/obj', _interfaceName: 'iface',
        _inSystemBus: false, _signals: {}, _signalsIDs: {},
        _connectSignals: {}, _connectSignalsIDs: {},
        _beingLaunched: false, _available: false, _proxy: null,
        _programNeeded: ['title', 'body', 'prog'],
        emit() {},
    });
    return {pm, calls, proxies};
}

export function run({assert, assertEqual}) {
    return [
        ['unit K1: autofs helpers match descendants without sibling-prefix false positives', async () => {
            assertEqual(typeof AsyncFiles.normalizeAutofsPath, 'function', 'normalize helper exported');
            assertEqual(typeof AsyncFiles.matchesAutofsPath, 'function', 'match helper exported');
            assertEqual(typeof AsyncFiles.autofsPathTouches, 'function', 'symlink helper exported');
            assertEqual(AsyncFiles.normalizeAutofsPath('/mnt//auto/./dir/../file/'), '/mnt/auto/file');
            assert(AsyncFiles.matchesAutofsPath('/mnt/auto', ['/mnt/auto']), 'mount point itself matches');
            assert(AsyncFiles.matchesAutofsPath('/mnt/auto/sub/file', ['/mnt/auto']), 'descendant matches');
            assert(!AsyncFiles.matchesAutofsPath('/mnt/autofs/file', ['/mnt/auto']), 'sibling prefix does not match');
            assert(!AsyncFiles.matchesAutofsPath('/mnt/auto2', ['/mnt/auto']), 'partial component name does not match');
            const links = {'/home/u/link': '/mnt/auto/dir'};
            const readLink = path => links[path] ?? null;
            assert(AsyncFiles.autofsPathTouches('/home/u/link/sub/file', ['/mnt/auto'], readLink),
                'symlink ancestor into autofs is detected without stat');
            assert(!AsyncFiles.autofsPathTouches('/home/u/plain/file', ['/mnt/auto'], readLink),
                'ordinary path is not autofs');
        }],
        ['unit K1: git status guards autofs path before statting the file', async () => {
            const f = mayReadHarness();
            const {art} = f.make();
            let statted = 0;
            const file = {
                get_path: () => '/mnt/auto/project/a.txt',
                get_parent: () => ({get_uri: () => 'file:///mnt/auto/project'}),
                query_file_type() { statted++; throw new Error('stat would trigger autofs'); },
            };
            const result = await art._mayRead(file, null);
            assertEqual(result, false, 'autofs file is not readable in the background');
            assertEqual(statted, 0, 'query_file_type is never called for an autofs path');
            assertEqual(f.calls.length, 0, 'filesystem probe is skipped');

            const parent = {get_uri: () => 'file:///home/u/Desktop/project'};
            const plain = {
                get_path: () => '/home/u/Desktop/project/a.txt',
                get_parent: () => parent,
                query_file_type: () => 1,
            };
            const allowed = await art._mayRead(plain, null);
            assertEqual(allowed, 'readable', 'ordinary regular file still checks its parent');
            assertEqual(f.calls.length, 1, 'parent is probed once');
        }],
        ['unit K2: plain text clipboard ends the cut without being read', async () => {
            const t = cutPublisher();
            t.content = {'text/plain;charset=utf-8': 'cut\nfile:///home/u/Desktop/a.txt\n'};
            t.self._publishCutFiles();
            assertEqual(t.waiting(), 0, 'plain text is not read');
            assertEqual(t.published.at(-1), '', 'plain text publishes an empty cut');
        }],
        ['unit K2: cut publisher falls back when first mimetype is empty', async () => {
            const t = cutPublisher();
            t.content = {
                'x-special/gnome-copied-files': '',
                'text/plain;charset=utf-8': 'cut\nfile:///home/u/Desktop/legacy.txt\n',
            };
            t.self._publishCutFiles();
            t.flush();
            assertEqual(t.published.at(-1), 'file:///home/u/Desktop/legacy.txt',
                'empty first format falls back to legacy text');
        }],
        ['unit K2: late read from an older clipboard generation cannot overwrite newer cut state', async () => {
            const t = cutPublisher();
            const files = 'x-special/gnome-copied-files';
            t.content = {[files]: 'cut\nfile:///home/u/Desktop/old.txt\n'};
            t.self._publishCutFiles();
            assertEqual(t.waiting(), 1, 'first clipboard read is pending');
            t.content = {[files]: 'cut\nfile:///home/u/Desktop/new.txt\n'};
            t.self._publishCutFiles();
            assertEqual(t.waiting(), 2, 'second clipboard read is pending');
            // Answer the newer read first, then the older one.
            t.answerAt(1);
            t.answerAt(0);
            assertEqual(t.published.length, 1, 'old generation is ignored');
            assertEqual(t.published[0], 'file:///home/u/Desktop/new.txt', 'newer cut state is kept');
        }],
        ['unit K3: stale clipboard read callback cannot overwrite newer clipboard state', async () => {
            const f = clipboardHarness();
            let firstCallback = 0;
            let secondCallback = 0;
            f.art._updateClipBoard(() => firstCallback++);
            f.art._updateClipBoard(() => secondCallback++);
            assertEqual(f.requests.length, 2, 'two clipboard reads are pending');
            f.answerContents(f.requests[1], 'copy\nfile:///home/u/Desktop/new.txt');
            f.answerContents(f.requests[0], 'cut\nfile:///home/u/Desktop/old.txt');
            assertEqual(f.applied.length, 1, 'only the newest clipboard answer is applied');
            assertEqual(f.applied[0].includes('new.txt'), true, 'newer content is kept');
            assertEqual(secondCallback, 1, 'newer caller is notified');
            assertEqual(firstCallback, 0, 'stale caller is not notified');
        }],
        ['unit K3: stale text fallback is ignored after a newer clipboard read', async () => {
            const f = clipboardHarness();
            let firstCallback = 0;
            let secondCallback = 0;
            f.art._updateClipBoard(() => firstCallback++);
            f.answerContents(f.requests[0], null);
            assertEqual(f.requests.length, 2, 'text fallback requested');
            assertEqual(f.requests[1].kind, 'text', 'fallback uses request_text');
            f.art._updateClipBoard(() => secondCallback++);
            assertEqual(f.requests.length, 3, 'newer contents request queued');
            f.answerContents(f.requests[2], 'copy\nfile:///home/u/Desktop/new.txt');
            f.answerText(f.requests[1], 'cut\nfile:///home/u/Desktop/old.txt');
            assertEqual(f.applied.length, 1, 'stale text fallback is not applied');
            assertEqual(f.applied[0].includes('new.txt'), true);
            assertEqual(firstCallback, 0, 'stale text caller is not notified');
            assertEqual(secondCallback, 1);
        }],
        ['unit K4: failed Nautilus sync is retried instead of being marked done', async () => {
            const h = syncHarness();
            h.state.behavior = () => { throw new Error('schema missing'); };
            const art = h.make();
            art._scheduleNautilusSync();
            assertEqual(h.timers.length, 1, 'sync timer scheduled');
            assertEqual(h.timers[0].seconds, 5);
            h.timers[0].cb();
            assertEqual(h.api.once, false, 'failed sync is not cached as done');
            art._scheduleNautilusSync();
            assertEqual(h.timers.length, 2, 'a later enable can retry the failed sync');
        }],
        ['unit K4: successful Nautilus sync still runs once per process', async () => {
            const h = syncHarness();
            h.state.behavior = () => ({written: ['plugin.py'], errors: []});
            const art = h.make();
            art._scheduleNautilusSync();
            h.timers[0].cb();
            assertEqual(h.api.once, true, 'successful sync is marked done');
            assert(h.logs.some(line => line.includes('plugin.py')), 'written plugin is logged');
            art._scheduleNautilusSync();
            assertEqual(h.timers.length, 1, 'successful sync does not schedule again');
        }],
        ['unit F1: cancel while waiting for passphrase still destroys extraction card and inhibit', async () => {
            const h = autoArHarness({mode: 'passphrase'});
            const pending = h.dlg.doExtractFile('/tmp/a.zip', h.folder, '/tmp/a');
            for (let i = 0; i < 50 && !h.dlg._buttonPromiseAccept; i++)
                await Promise.resolve();
            assert(h.dlg._buttonPromiseAccept, 'passphrase wait is pending');
            if (typeof h.dlg._cancelOperation === 'function')
                h.dlg._cancelOperation();
            else
                h.dlg._buttonPromiseAccept(false);
            await pending;
            assertEqual(h.calls.containerDestroyed, true, 'progress container destroyed');
            assertEqual(h.calls.uninhibit, 1, 'inhibit released through container remove');
            assertEqual(h.calls.disconnected.includes(77), true, 'progress signal disconnected');
            assertEqual(h.calls.cancel > 0, true, 'cancellable cancelled');
            assertEqual(h.calls.unregister, 1, 'bubble op unregistered');
        }],
        ['unit F1: bubble cancel resolves passphrase wait and _destroy is idempotent', async () => {
            const h = autoArHarness({mode: 'passphrase'});
            const pending = h.dlg.doExtractFile('/tmp/a.zip', h.folder, '/tmp/a');
            for (let i = 0; i < 50 && !h.dlg._buttonPromiseAccept; i++)
                await Promise.resolve();
            assertEqual(typeof h.dlg._cancelOperation, 'function',
                'bubble cancel shares the pending-passphrase cancellation path');
            h.dlg._cancelOperation();
            await pending;
            assertEqual(h.calls.containerDestroyed, true, 'bubble cancel destroys the card');
            assertEqual(h.calls.uninhibit, 1, 'bubble cancel releases the inhibit');

            const h2 = autoArHarness({mode: 'passphrase'});
            const pending2 = h2.dlg.doExtractFile('/tmp/a.zip', h2.folder, '/tmp/a');
            for (let i = 0; i < 50 && !h2.dlg._buttonPromiseAccept; i++)
                await Promise.resolve();
            let settled = false;
            pending2.then(() => { settled = true; });
            h2.dlg._destroy();
            h2.dlg._destroy();
            for (let i = 0; i < 30 && !settled; i++)
                await Promise.resolve();
            assertEqual(settled, true, 'destroy resolves the pending wait');
            assertEqual(h2.calls.containerDestroyed, true, 'destroy is idempotent');
            assertEqual(h2.calls.uninhibit, 1, 'double destroy does not double-uninhibit');
        }],
        ['unit F2: destination folder failure destroys the extraction card and inhibit', async () => {
            const h = autoArHarness({mode: 'folder-error'});
            let thrown = null;
            try {
                await h.dlg.doExtractFile('/tmp/a.zip', h.folder, '/tmp/a');
            } catch (e) {
                thrown = e;
            }
            assert(thrown, 'folder creation error is still reported');
            assertEqual(h.calls.containerDestroyed, true, 'progress container destroyed');
            assertEqual(h.calls.uninhibit, 1, 'inhibit released');
            assertEqual(h.calls.disconnected.includes(77), true, 'progress signal disconnected');
            assertEqual(h.calls.unregister, 1, 'bubble op unregistered');
        }],
        ['unit F3: stale metadata callbacks cannot clear newer cancellable or touch destroyed item', async () => {
            const h = fileItemHarness();
            const callbacks = [];
            const file = {
                query_info_async(_attrs, _flags, _prio, cancellable, cb) {
                    callbacks.push({cancellable, cb});
                },
            };
            const item = new h.Cls();
            let mutations = 0;
            Object.assign(item, {
                _destroyed: false,
                _queryFileInfoCancellable: null,
                _queryTrashInfoCancellable: null,
                _setMetadataTrustedCancellable: null,
                _file: file,
                _fileInfo: null,
                _updateMetadataFromFileInfo() { mutations++; },
                updateCaptions() { mutations++; },
                _updateIcon: () => Promise.resolve(),
                _updateName() { mutations++; },
                _logAndPopupError() {},
            });
            item._refreshMetadataAsync(false);
            item._refreshMetadataAsync(false);
            const c1 = callbacks[0].cancellable;
            const c2 = callbacks[1].cancellable;
            assertEqual(c1.cancelled, true, 'older request cancelled');
            assertEqual(item._queryFileInfoCancellable, c2, 'newest request owns field');
            item._destroyed = true;
            c2.cancel();
            const fakeResult = {query_info_finish: () => ({get_display_name: () => 'x'})};
            callbacks[0].cb(fakeResult, {});
            assertEqual(item._queryFileInfoCancellable, c2,
                'stale callback 1 must not clear newest cancellable');
            callbacks[1].cb(fakeResult, {});
            assertEqual(mutations, 0, 'destroyed item is not mutated by stale callbacks');

            const trashCalls = [];
            const trashFile = {
                query_exists: () => true,
                query_info_async(_attrs, _flags, _prio, cancellable, cb) {
                    trashCalls.push({cancellable, cb});
                },
            };
            item._destroyed = false;
            item._file = trashFile;
            item._queryTrashInfoCancellable = null;
            item._refreshTrashIcon();
            item._refreshTrashIcon();
            const t1 = trashCalls[0].cancellable;
            const t2 = trashCalls[1].cancellable;
            assertEqual(t1.cancelled, true, 'older trash query cancelled');
            item._destroyed = true;
            t2.cancel();
            trashCalls[0].cb(fakeResult, {});
            assertEqual(item._queryTrashInfoCancellable, t2,
                'stale trash callback cannot clear newest cancellable');
            trashCalls[1].cb(fakeResult, {});
            assertEqual(mutations, 0, 'stale trash callback performs no caption/icon mutation');

            const trustedCalls = [];
            const trustedFile = {
                set_attributes_async(_info, _flags, _prio, cancellable, cb) {
                    trustedCalls.push({cancellable, cb});
                },
            };
            item._destroyed = false;
            item._file = trustedFile;
            item._setMetadataTrustedCancellable = null;
            item._refreshMetadataAsync = () => { mutations++; };
            item.metadataTrusted = true;
            item.metadataTrusted = false;
            const m1 = trustedCalls[0].cancellable;
            const m2 = trustedCalls[1].cancellable;
            assertEqual(m1.cancelled, true, 'older metadata set cancelled');
            item._destroyed = true;
            m2.cancel();
            trustedCalls[0].cb({set_attributes_finish() {}}, {});
            assertEqual(item._setMetadataTrustedCancellable, m2,
                'stale trusted callback cannot clear newest cancellable');
            trustedCalls[1].cb({set_attributes_finish() {}}, {});
            assertEqual(mutations, 0, 'stale trusted callback cannot refresh destroyed item');
        }],
        ['unit F5: cancel is an in-progress state and hide timers are tracked/removable', async () => {
            const h = fileProgressHarness();
            const mgr = new h.Manager();
            const card = {_dingOp: null, destroyed: false, destroy() { this.destroyed = true; }};
            const item = new h.Item();
            Object.assign(mgr, {
                _queue: [item], _item: item, _bubbles: [{list: {get_children: () => [card]}}],
                _bubbleConfig: () => ({hideDelay: 1000}),
                _syncUI() { this.syncCalls = (this.syncCalls || 0) + 1; },
                _refreshBubbleVisibility() {},
                _stopPulse() {},
            });
            Object.assign(item, {
                _manager: mgr, _finished: false, _endState: null, _cancelling: false,
                _cancelled: false, _cancelledByUser: false, _fraction: null,
                _primaryText: 'Copying…', _hoverIn: false, _hideArmed: false,
                _hideTimerId: 0, _cancellable: {
                    cancel() { this.cancelled = true; },
                    is_cancelled() { return Boolean(this.cancelled); },
                },
                cancel() { this.cancelCalled = true; },
            });
            card._dingOp = item;
            item.requestCancel();
            assertEqual(item._finished, false, 'requestCancel is not terminal yet');
            assertEqual(item._primaryText, 'Cancelling…', 'immediate cancel feedback is painted');
            assertEqual(h.timers.size, 0, 'no auto-hide timer before cancellation unwinds');
            assertEqual(mgr._queue.includes(item), true, 'operation remains queued while unwinding');
            assertEqual(card.destroyed, false, 'card remains present while unwinding');

            item.setCancelled();
            assertEqual(item._finished, true, 'resolved cancellation is terminal');
            assertEqual(item._endState, 'cancelled');
            assertEqual(h.timers.size, 1, 'hide timer armed after terminal state');
            const timerId = item._hideTimerId || [...h.timers.keys()][0];
            mgr._dismissOp(item);
            assertEqual(h.timers.has(timerId), false, 'dismiss removes pending hide timer');
            assertEqual(mgr._queue.includes(item), false, 'dismiss drops queued op once terminal');
        }],
        ['unit F7: ETA detail uses in-scope showRate and respects the preference', () => {
            const h = etaHarness();
            const withRate = h.art._detailText(true);
            const withoutRate = h.art._detailText(false);
            assert(withRate && withRate.includes('/s'), 'showRate=true includes transfer rate');
            assert(withoutRate && withoutRate.includes('left'), 'showRate=false keeps ETA');
            assert(!withoutRate.includes('/s'), 'showRate=false omits transfer rate');
            assertEqual(h.art._etaText(false).includes('/s'), false);
            assertEqual(h.art._etaText(true).includes('/s'), true);
        }],
        ['unit F9: empty URI drop list still finishes the GTK drag', () => {
            const h = dragEmptyHarness();
            const calls = h.invoke();
            assertEqual(calls.length, 1, 'drag_finish called exactly once');
            assertEqual(calls[0].success, false, 'empty drop is rejected');
        }],
        ['unit F10: paste failure after cancel finalizes cancelled state and never errors', async () => {
            const h = pasteHarness({mode: 'cancel-reject'});
            await h.ctx._doPaste(['file:///src/a'], false, h.folder);
            assertEqual(h.items.length, 1);
            assertEqual(h.calls.error, 0, 'setError not called after user cancelled');
            assertEqual(h.calls.cancelled, 1, 'setCancelled finalizes the cancelled paste');
            assertEqual(h.items[0]._finished, true, 'cancelled paste reaches a terminal state');
            assertEqual(h.items[0]._endState, 'cancelled', 'cancelled state preserved');
            assertEqual(h.items[0]._primaryText, 'Cancelled', 'terminal cancelled text replaces Cancelling…');
            assertEqual(h.calls.hideArmed, 1, 'hide timer is armed after cancellation finalizes');
        }],
        ['unit M1: cancelled local remove rejection finalizes the card instead of sticking', async () => {
            const h = removeLocalHarness();
            h.ctx._removeLocalWithCard(['file:///src/a'], 'delete');
            for (let i = 0; i < 20 && h.calls.cancelled === 0; i++)
                await Promise.resolve();
            assertEqual(h.calls.add, 1);
            assertEqual(h.calls.error, 0, 'cancelled remove is never shown as an error');
            assertEqual(h.calls.cancelled, 1, 'setCancelled finalizes the cancelled remove');
            assertEqual(h.items[0]._finished, true, 'cancelled remove is terminal');
            assertEqual(h.items[0]._endState, 'cancelled', 'cancelled state preserved');
            assertEqual(h.calls.hideArmed, 1, 'hide timer is armed after terminal cancellation');
            assertEqual(h.calls.refreshes, 1, 'desktop refresh still runs after cancellation');
        }],
        ['unit M1: cancelled empty-trash rejection finalizes the card instead of sticking', async () => {
            const h = emptyTrashHarness({itemCount: 1, mode: 'cancel-reject'});
            h.ctx.doEmptyTrash(false);
            for (let i = 0; i < 100 &&
                (h.calls.cancelled === 0 || h.ctx._emptyTrashInFlight); i++)
                await Promise.resolve();
            assertEqual(h.calls.add, 1, 'empty-trash card was created');
            assertEqual(h.calls.error, 0, 'cancelled empty-trash is never shown as an error');
            assertEqual(h.calls.cancelled, 1, 'setCancelled finalizes cancelled empty-trash');
            assertEqual(h.items[0]._finished, true, 'cancelled empty-trash is terminal');
            assertEqual(h.items[0]._endState, 'cancelled', 'cancelled state preserved');
            assertEqual(h.calls.hideArmed, 1, 'hide timer is armed after terminal cancellation');
            assertEqual(h.calls.refreshes, 1, 'desktop refresh still runs after cancellation');
        }],
        ['unit F16: compression popover closed handler is connected once', () => {
            const h = compressDialogHarness();
            const click = [...h.dlg._extensionDropdown.handlers.values()]
                .find(entry => entry.name === 'clicked');
            assert(click, 'dropdown clicked handler registered');
            click.cb();
            click.cb();
            click.cb();
            h.dlg._extensionPopover.emit('closed');
            assertEqual(h.hideCalls.length, 1, 'one popover close invokes hidePopup once');
        }],
        ['unit F17: disconnect removes callback maps so a new proxy never revives them', async () => {
            const h = dbusProxyHarness();
            const {pm} = h;
            await pm.makeNewProxy();
            assertEqual(h.proxies.length, 1, `first proxy created ${JSON.stringify(h.calls.errors)}`);
            let cbCalls = 0;
            let signalCalls = 0;
            pm.connectToProxy('Changed', () => cbCalls++);
            pm.connectSignalToProxy('ChangedSignal', () => signalCalls++);
            assertEqual(h.calls.connected.length, 1);
            assertEqual(h.calls.connectedSignals.length, 1);
            pm.disconnectFromProxy('Changed');
            pm.disconnectSignalFromProxy('ChangedSignal');
            await pm.makeNewProxy();
            assertEqual(h.proxies.length, 2, 'second proxy created after reconnect');
            assertEqual(h.calls.connected.length, 1, 'disconnected signal not attached to new proxy');
            assertEqual(h.calls.connectedSignals.length, 1,
                'disconnected D-Bus signal not attached to new proxy');
        }],
        ['unit F18: paste and empty-trash re-entry are ignored while in flight', async () => {
            const p = pasteHarness({mode: 'pending'});
            const first = p.ctx._doPaste(['file:///src/a'], false, p.folder);
            const second = p.ctx._doPaste(['file:///src/a'], false, p.folder);
            assertEqual(p.calls.add, 1, 'second paste does not add a duplicate card');
            assertEqual(p.calls.copy, 1, 'second paste does not start another copy');
            assertEqual(p.pending.length, 1);
            p.pending[0].resolve(true);
            await Promise.all([first, second]);
            assertEqual(p.ctx._pasteInFlight, false, 'paste in-flight flag cleared in finally');

            const t = emptyTrashHarness();
            t.ctx.doEmptyTrash(false);
            t.ctx.doEmptyTrash(false);
            assertEqual(t.calls.enumerate, 1, 'second empty-trash does not enumerate twice');
            for (let i = 0; i < 60 && t.ctx._emptyTrashInFlight; i++)
                await Promise.resolve();
            assertEqual(t.ctx._emptyTrashInFlight, false,
                'empty-trash in-flight flag cleared after completion');
            t.ctx.doEmptyTrash(false);
            assertEqual(t.calls.enumerate, 2, 'empty-trash can run again after completion');
        }],
    ];
}
