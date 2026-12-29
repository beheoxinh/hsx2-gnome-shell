// The suite must never replace something the user has just copied.
// The methods under test live in files that import the shell, so their source
// is lifted out and run against a fake clipboard.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CUT_MIMETYPES, cutUris, isSameCut} from '../modules/alienware-desktop-enable-gnome@hsx2coder/cutClipboard.js';

const TOPBAR = 'modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js';
const REGISTRY = 'modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/registry.js';
const DESKTOP = 'modules/alienware-desktop-enable-gnome@hsx2coder/extension.js';
const HELPER = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopManager.js';

function readText(rel) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${rel}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

// Methods are indented by four spaces: one ends at the first "    }" line.
function methods(rel, names, globals) {
    const src = readText(rel);
    const bodies = names.map(name => {
        const m = src.match(new RegExp(`^    (?:async )?${name} ?\\([^\\n]*\\{\\n[\\s\\S]*?^    \\}$`, 'm'));
        if (!m)
            throw new Error(`${name}() not found in ${rel}`);
        return m[0];
    });
    return new Function(...Object.keys(globals), `return {${bodies.join(',\n').replaceAll('this.#', 'this._')}};`)(...Object.values(globals));
}

function indicator(history) {
    const timers = new Map();
    let nextId = 1;
    const written = [];
    const ornament = {Ornament: {DOT: 1}};
    const self = {
        ...methods(TOPBAR, ['_ensureHistoryBuilt', '_selectMenuItem', '_onMenuItemSelected',
            '_onSelectionChange', '_selectEntryWithDelay', '_clearDelayedSelectionTimeout', '_trackCopiedFiles'], {
            PopupMenu: ornament,
            Meta: {SelectionType: {SELECTION_CLIPBOARD: 1}},
            DELAYED_SELECTION_TIMEOUT: 750,
            setTimeout: fn => {
                timers.set(nextId, fn);
                return nextId++;
            },
            clearTimeout: id => timers.delete(id),
        }),
        clipItemsRadioGroup: [],
        _clipboardSerial: 0,
        _copiedFiles: null,
        _pendingHistory: history,
        _pendingLastIdx: history.length - 1,
        refreshes: 0,
        _refreshIndicator() {
            this.refreshes++;
        },
        _updateIndicatorContent() {},
        _showElements() {},
        // the real one ends in set_content(), which emits owner-changed
        _updateClipboard(entry) {
            written.push(entry);
            this._onSelectionChange(null, 1, null);
        },
        _addEntry(entry) {
            this.clipItemsRadioGroup.push({entry, clipContents: entry, currentlySelected: false,
                radioGroup: this.clipItemsRadioGroup, setOrnament() {}});
        },
    };
    const fireTimers = () => {
        for (const [id, fn] of [...timers]) {
            timers.delete(id);
            fn();
        }
    };
    return {self, written, timers, fireTimers};
}

// The indicator with its real clipboard code on top of a fake Mutter clipboard.
// Like the real one, it frees the bytes it hands out when the callback returns.
function clipboardUser({history = ['old-1', 'old-2'], records = false} = {}) {
    let store = {};
    const timers = new Map();
    let nextId = 1;
    const readers = [];
    const encode = text => new TextEncoder().encode(text);
    const t = {
        text: mime => mime in store ? new TextDecoder().decode(store[mime]) : null,
        // what an app does on Ctrl+C / when it exits (Mutter then restores its text)
        copy: content => {
            store = Object.fromEntries(Object.entries(content).map(([m, v]) => [m, encode(v)]));
            t.self._onSelectionChange(null, 1, {});
        },
        exit: () => {
            const saved = store[TEXT];
            store = {};
            t.self._onSelectionChange(null, 1, null);
            if (!Object.keys(store).length && saved)
                t.copy({[TEXT]: new TextDecoder().decode(saved)});
        },
        settle: async () => {
            for (let i = 0; i < 40; i++) {
                await null;
                readers.splice(0).forEach(fn => fn());
            }
        },
        fire: () => {
            const due = [...timers.values()];
            timers.clear();
            due.forEach(fn => fn());
        },
        frozen: false, // the app on the clipboard no longer answers
        nautilusWindows: 1,
        deletedFiles: 0,
    };
    const clipboard = {
        // reads from whoever owns the clipboard now, even if the answer comes later
        get_content: (_type, mime, cb, data = store[mime]) => !t.frozen && readers.push(() => {
            let freed = false;
            const alive = fn => () => {
                if (freed)
                    throw new Error('clipboard bytes used after they were freed');
                return fn();
            };
            cb(null, data ? {get_size: alive(() => data.length), get_data: alive(() => data.slice())} : null);
            freed = true;
        }),
        set_content: (_type, mime, bytes) => {
            store = {[mime]: bytes.get_data?.() ?? encode(bytes)};
            t.self._onSelectionChange(null, 1, {});
        },
        set_text: (_type, text) => clipboard.set_content(_type, TEXT, encode(text)),
    };
    class ClipboardEntry {
        constructor(mimetype, data) {
            Object.assign(this, {type: mimetype, data});
        }

        mimetype() {
            return this.type;
        }

        getStringValue() {
            return new TextDecoder().decode(this.data);
        }

        asBytes() {
            return new GLib.Bytes(this.data);
        }

        equals(other) {
            return this.getStringValue() === other.getStringValue();
        }

        isFavorite() {
            return false;
        }

        isText() {
            return this.type.startsWith('text/');
        }

        isImage() {
            return this.type.startsWith('image/');
        }
    }
    const globals = {
        GLib, ClipboardEntry, TextDecoder,
        console: {error: e => {
            t.error = e;
        }},
        Meta: {SelectionType: {SELECTION_CLIPBOARD: 1}},
        Clutter: {InputContentPurpose: {TERMINAL: 1}},
        CLIPBOARD_TYPE: 1, FILES_MIMETYPE: FILES, RESTORE_READ_TIMEOUT: 300, CACHE_IMAGES: true, PRIVATEMODE: false,
        CLIPBOARD_MIMETYPES: [TEXT, 'image/png'], ABANDON_READ_TIMEOUT: 2000,
        MOVE_ITEM_FIRST: false, NOTIFY_ON_COPY: false, isExcludedWindow: () => false,
        Shell: {
            Global: {get: () => ({display: {focusWindow: null}})},
            AppSystem: {get_default: () => ({lookup_app: () => ({get_n_windows: () => t.nautilusWindows})})},
        },
        setTimeout: fn => {
            timers.set(nextId, fn);
            return nextId++;
        },
        clearTimeout: id => timers.delete(id),
    };
    const names = ['_onSelectionChange', '_trackCopiedFiles', '_rememberCopiedFiles', '_readClipboard', '_writeClipboard',
        '_clipboardMimetypes', '_ifClipboardHolds', '_readClipboardForRestore', '_pasteItem', '_removeEntry',
        '_clearClipboard', '_updateClipboard', '_getClipboardContent', '_getCurrentlySelectedItem', '_onPrivateModeSwitch',
        '_returnClipboard', '_keepFilesOfClosingApp', '_cancelNotification'];
    const widget = {actor: {}, add_style_class_name() {}, remove_style_class_name() {}};
    t.shown = [];
    t.self = {
        ...methods(TOPBAR, names, globals),
        extension: {clipboard},
        selection: {get_mimetypes: () => Object.keys(store)},
        registry: {writeEntryFile() {}, deleteEntryFile: () => t.deletedFiles++},
        menu: {close() {}},
        keyboard: {press() {}, release() {}},
        privateModeMenuItem: {state: false},
        scrollViewMenuSection: widget, scrollViewFavoritesMenuSection: widget, hbox: widget,
        _clipboardSerial: 0,
        _copiedFiles: null,
        _borrowed: null,
        _clearDelayedSelectionTimeout() {},
        ...records ? methods(TOPBAR, ['_refreshIndicator'], globals) : {_refreshIndicator() {}},
        _addToCache() {},
        _removeOldestEntries() {},
        _blinkIcon() {},
        _selectMenuItem() {},
        _addEntry(entry) {
            t.self.clipItemsRadioGroup.push({entry, destroy() {}});
        },
        _ensureHistoryBuilt() {},
        _updateCache() {},
        _showElements() {},
        _updateIndicatorContent(entry) {
            t.shown.push(entry?.getStringValue() ?? null);
        },
    };
    t.self.clipItemsRadioGroup = history.map((text, i) => ({entry: new ClipboardEntry(TEXT, encode(text)),
        currentlySelected: i === history.length - 1, destroy() {}}));
    t.marked = t.self.clipItemsRadioGroup.at(-1);
    t.history = () => t.self.clipItemsRadioGroup.map(item => item.entry.getStringValue());
    t.addImage = () => {
        t.self._addEntry(new ClipboardEntry('image/png', encode('png')));
        return t.self.clipItemsRadioGroup.at(-1);
    };
    return t;
}

function desktop(content) {
    const store = {...content};
    const Clipboard = {
        get_content: (_type, mime, cb) => cb(null, mime in store
            ? new GLib.Bytes(new TextEncoder().encode(store[mime])) : null),
        set_text: (_type, text) => {
            for (const k of Object.keys(store))
                delete store[k];
            store['text/plain;charset=utf-8'] = text;
        },
    };
    const self = methods(DESKTOP, ['_consumeCut'], {Clipboard, CLIPBOARD_TYPE: 1, CUT_MIMETYPES, isSameCut, TextDecoder});
    return {self, store};
}

// The part of the desktop extension that tells the helper which files are cut.
function cutPublisher() {
    const readers = [];
    const t = {
        content: {},
        published: [],
        // answers the oldest read with what the clipboard held when it was asked
        answer: () => readers.shift()(),
        waiting: () => readers.length,
    };
    const Clipboard = {
        get_mimetypes: () => Object.keys(t.content),
        get_content: (_type, mime, cb, text = t.content[mime]) => readers.push(() => {
            let freed = false;
            const alive = value => () => {
                if (freed)
                    throw new Error('clipboard bytes used after they were freed');
                return value;
            };
            const data = new TextEncoder().encode(text);
            cb(null, {get_size: alive(data.length), get_data: alive(data)});
            freed = true;
        }),
    };
    t.self = {
        ...methods(DESKTOP, ['_publishCutFiles'], {
            Clipboard, CLIPBOARD_TYPE: 1, CUT_MIMETYPES, cutUris, TextDecoder, Gio,
            GLib: {Variant: GLib.Variant, UserDirectory: {DIRECTORY_DESKTOP: 0}, get_user_special_dir: () => '/home/u/Desktop'},
        }),
        data: {cutFiles: {set_state: state => t.published.push(state.deepUnpack().join())}},
    };
    t.change = content => {
        t.content = content;
        t.self._publishCutFiles();
    };
    return t;
}

const FILES = 'x-special/gnome-copied-files';
const TEXT = 'text/plain;charset=utf-8';
const A = 'file:///home/u/a.txt';
const B = 'file:///home/u/b%20c.txt';

export function run({assert, assertEqual}) {
    return [
        ['building the history marks the last entry without writing it', () => {
            const t = indicator(['old-1', 'old-2']);
            t.self._ensureHistoryBuilt();
            assertEqual(t.written.length, 0, 'clipboard writes');
            assertEqual(t.self.clipItemsRadioGroup.map(i => i.currentlySelected).join(), 'false,true', 'marked');
        }],
        ['choosing an entry still writes it', () => {
            const t = indicator(['old-1', 'old-2']);
            t.self._ensureHistoryBuilt();
            t.self._selectMenuItem(t.self.clipItemsRadioGroup[0]);
            assertEqual(t.written.join(), 'old-1', 'written');
        }],
        ['prev/next entry is applied after the delay', () => {
            const t = indicator(['old-1', 'old-2']);
            t.self._ensureHistoryBuilt();
            t.self._selectEntryWithDelay(t.self.clipItemsRadioGroup[0]);
            assertEqual(t.written.length, 0, 'not written yet');
            t.fireTimers();
            assertEqual(t.written.join(), 'old-1', 'written once');
            assertEqual(t.self._delayedSelectionTimeoutId, null, 'no timer id left');
        }],
        ['a copy during the prev/next delay wins', () => {
            const t = indicator(['old-1', 'old-2']);
            t.self._ensureHistoryBuilt();
            t.self._selectEntryWithDelay(t.self.clipItemsRadioGroup[0]);
            t.self._onSelectionChange(null, 1, null);
            assertEqual(t.timers.size, 0, 'delayed write dropped');
            assertEqual(t.self.refreshes, 1, 'the copy is still read');
        }],
        ['another selection (primary, dnd) does not cancel the choice', () => {
            const t = indicator(['old-1', 'old-2']);
            t.self._ensureHistoryBuilt();
            t.self._selectEntryWithDelay(t.self.clipItemsRadioGroup[0]);
            t.self._onSelectionChange(null, 0, null);
            assertEqual(t.timers.size, 1, 'still waiting');
        }],
        ['deleting the marked entry spares anything else on the clipboard', async () => {
            for (const content of [{[FILES]: `copy\n${A}`}, {[TEXT]: 'not in the history'}]) {
                const t = clipboardUser();
                t.copy(content);
                t.self._removeEntry(t.marked, 'delete');
                await t.settle();
                const [mime] = Object.keys(content);
                assertEqual(t.text(mime), content[mime], 'kept');
            }
        }],
        ['deleting the entry that is on the clipboard still empties it', async () => {
            const t = clipboardUser();
            t.copy({[TEXT]: 'old-2'});
            t.self._removeEntry(t.marked, 'delete');
            await t.settle();
            assertEqual(t.text(TEXT), '', 'emptied');
        }],
        ['a copy made while the clipboard is being checked wins', async () => {
            const t = clipboardUser();
            t.copy({[TEXT]: 'old-2'});
            t.self._removeEntry(t.marked, 'delete');
            t.copy({[TEXT]: 'old-2'});
            await t.settle();
            assertEqual(t.text(TEXT), 'old-2', 'kept');
        }],
        ['the paste button puts back what it borrowed', async () => {
            for (const content of [{[TEXT]: 'mine'}, {[FILES]: `copy\n${A}`, [TEXT]: '/home/u/a.txt'},
                {'image/png': 'png'}, {'application/x-other': 'data'}]) {
                const t = clipboardUser();
                t.copy(content);
                t.self._pasteItem(t.self.clipItemsRadioGroup[0]);
                await t.settle();
                assertEqual(t.text(TEXT), 'old-1', 'pasted entry');
                t.fire();
                t.fire();
                const [mime] = Object.keys(content);
                assertEqual(t.text(mime), content[mime], 'restored');
            }
        }],
        ['a copy made during the paste button wins', async () => {
            const t = clipboardUser();
            t.copy({[TEXT]: 'mine'});
            t.self._pasteItem(t.self.clipItemsRadioGroup[0]);
            await t.settle();
            t.fire();
            t.copy({[TEXT]: 'newer'});
            t.fire();
            assertEqual(t.text(TEXT), 'newer', 'kept');
        }],
        ['copied files survive the exit of the app they came from', async () => {
            const t = clipboardUser();
            t.copy({[FILES]: `copy\n${A}`, [TEXT]: '/home/u/a.txt'});
            await t.settle();
            t.exit();
            assertEqual(t.text(FILES), `copy\n${A}`, 'kept');
            assertEqual(t.error, undefined, 'no error');
        }],
        ['cut files survive it too, but only until they are pasted', async () => {
            const t = clipboardUser();
            t.copy({[FILES]: `cut\n${A}`, [TEXT]: '/home/u/a.txt'});
            await t.settle();
            t.exit();
            assertEqual(t.text(FILES), `cut\n${A}`, 'kept');
            // Nautilus empties the clipboard after pasting a cut: the old source
            // goes away, then it owns a clipboard that offers nothing
            t.exit();
            t.copy({});
            await t.settle();
            t.exit();
            assertEqual(t.text(FILES), null, 'used up');
        }],
        ['files replaced by a newer copy do not come back', async () => {
            const t = clipboardUser();
            t.copy({[FILES]: `copy\n${A}`});
            await t.settle();
            t.copy({[TEXT]: 'newer'});
            await t.settle();
            t.exit();
            assertEqual(t.text(TEXT), 'newer', 'newer text');
            assertEqual(t.text(FILES), null, 'no files');
        }],
        ['a lock takes over the files only of a file manager that is about to exit', async () => {
            for (const [windows, formats] of [[0, [FILES]], [1, [FILES, TEXT]]]) {
                const t = clipboardUser();
                t.nautilusWindows = windows;
                t.copy({[FILES]: `copy\n${A}`, [TEXT]: '/home/u/a.txt'});
                await t.settle();
                t.self._keepFilesOfClosingApp();
                assertEqual(t.text(FILES), `copy\n${A}`, 'files');
                assertEqual(t.self.selection.get_mimetypes().join(), formats.join(), 'formats');
            }
        }],
        ['the paste button pressed twice still returns the copy', async () => {
            for (const settleBetween of [true, false]) {
                const t = clipboardUser();
                t.copy({[TEXT]: 'mine'});
                t.self._pasteItem(t.self.clipItemsRadioGroup[0]);
                if (settleBetween)
                    await t.settle();
                t.self._pasteItem(t.self.clipItemsRadioGroup[1]);
                await t.settle();
                assertEqual(t.text(TEXT), 'old-2', 'pasted entry');
                t.fire();
                t.fire();
                assertEqual(t.text(TEXT), 'mine', 'returned');
            }
        }],
        ['a copy made while the paste button reads the clipboard comes back', async () => {
            const t = clipboardUser();
            t.copy({[TEXT]: 'mine'});
            t.self._pasteItem(t.self.clipItemsRadioGroup[0]);
            t.copy({[TEXT]: 'newer'});
            await t.settle();
            assertEqual(t.text(TEXT), 'old-1', 'pasted entry');
            t.fire();
            t.fire();
            assertEqual(t.text(TEXT), 'newer', 'returned');
        }],
        ['the screen locking during a paste returns the copy', async () => {
            const src = readText(TOPBAR);
            const destroy = src.slice(src.indexOf('    destroy () {'));
            assert(destroy.indexOf('this._returnClipboard();') < destroy.indexOf('this._disconnectSelectionListener();'),
                'returned while the listener still counts changes');
            const t = clipboardUser();
            t.copy({[TEXT]: 'mine'});
            t.self._pasteItem(t.self.clipItemsRadioGroup[0]);
            await t.settle();
            t.self._returnClipboard();
            assertEqual(t.text(TEXT), 'mine', 'returned');
        }],
        ['an entry without data is not pasted', async () => {
            const t = clipboardUser();
            t.copy({[TEXT]: 'mine', 'text/html': '<b>mine</b>'});
            const item = t.addImage();
            item.entry.data = new Uint8Array();
            t.self._pasteItem(item);
            await t.settle();
            t.fire();
            t.fire();
            assertEqual(t.text('text/html'), '<b>mine</b>', 'clipboard untouched');
            assertEqual(t.self.preventIndicatorUpdate, false, 'top bar still updates');
        }],
        ['an image keeps its file when its entry only moves', () => {
            const t = clipboardUser();
            t.self._removeEntry(t.addImage());
            assertEqual(t.deletedFiles, 0, 'moved');
            t.self._removeEntry(t.addImage(), 'delete');
            assertEqual(t.deletedFiles, 1, 'deleted');
        }],
        ['an image that cannot be read is not saved as an empty file', async () => {
            let writes = 0;
            const registry = {
                ...methods(REGISTRY, ['writeEntryFile'], {
                    GLib,
                    Gio: {
                        FileCreateFlags: {},
                        file_new_for_path: () => ({replace_async: (...args) => {
                            writes++;
                            args.at(-1)({replace_finish: () => ({})}, null);
                        }}),
                    },
                    writeBytesAndClose: (_stream, _bytes, done) => done(),
                }),
                _entryFileExists: () => false,
                getEntryFilename: () => '/x/1',
            };
            await registry.writeEntryFile({asBytes: () => new GLib.Bytes(new Uint8Array())});
            assertEqual(writes, 0, 'empty');
            await registry.writeEntryFile({asBytes: () => new GLib.Bytes(new Uint8Array([1]))});
            assertEqual(writes, 1, 'with data');
        }],
        ['Cancel on the copy notification goes back one copy', async () => {
            const t = clipboardUser();
            t.copy({[TEXT]: 'old-2'});
            t.self._cancelNotification(t.marked.entry);
            await t.settle();
            assertEqual(t.text(TEXT), 'old-1', 'one copy back');
            assertEqual(t.history().join(), 'old-1', 'dropped from the history');
        }],
        ['Cancel leaves a newer copy alone', async () => {
            const t = clipboardUser();
            t.copy({[FILES]: `copy\n${A}`});
            t.self._cancelNotification(t.marked.entry);
            await t.settle();
            assertEqual(t.text(FILES), `copy\n${A}`, 'kept');
        }],
        ['an app that froze does not stop the history', async () => {
            const t = clipboardUser({records: true});
            t.frozen = true;
            t.copy({[TEXT]: 'frozen'});
            await t.settle();
            t.frozen = false;
            t.copy({[TEXT]: 'after'});
            await t.settle();
            t.fire();
            await t.settle();
            assertEqual(t.history().join(), 'old-1,old-2,after', 'recorded');
        }],
        ['a slow read is still recorded when a newer copy follows', async () => {
            const t = clipboardUser({records: true});
            t.copy({[TEXT]: 'one'});
            t.copy({[TEXT]: 'two'});
            await t.settle();
            t.fire();
            await t.settle();
            assertEqual(t.history().join(), 'old-1,old-2,one,two', 'both recorded');
            assertEqual(t.error, undefined, 'no error');
        }],
        ['leaving private mode keeps the copy and does not show it', async () => {
            const t = clipboardUser();
            t.copy({[TEXT]: 'secret'});
            t.self._onPrivateModeSwitch();
            await t.settle();
            assertEqual(t.text(TEXT), 'secret', 'kept');
            assert(!t.shown.includes('secret'), 'not in the top bar');
        }],
        ['isSameCut matches only this cut', () => {
            assert(isSameCut(`cut\n${A}\n${B}`, [A, B]), 'same');
            assert(isSameCut(`cut\n${A}\n`, [A]), 'trailing newline');
            assert(isSameCut(`x-special/nautilus-clipboard\ncut\n${A}\n`, [A]), 'old text format');
            assert(!isSameCut(`copy\n${A}`, [A]), 'a copy of the same file');
            assert(!isSameCut(`cut\n${B}`, [A]), 'another file');
            assert(!isSameCut(`cut\n${A}\n${B}`, [A]), 'more files');
            assert(!isSameCut(`cut\n${A}`, [A, B]), 'fewer files');
            assert(!isSameCut('hello', [A]), 'plain text');
            assert(!isSameCut('', [A]) && !isSameCut(null, [A]) && !isSameCut('cut', []), 'empty');
        }],
        ['cutUris lists the files of a cut only', () => {
            assertEqual(cutUris(`cut\n${A}\n${B}\n`).join(), `${A},${B}`, 'cut');
            assertEqual(cutUris(`x-special/nautilus-clipboard\ncut\n${A}\n`).join(), A, 'old text format');
            for (const text of [`copy\n${A}`, 'cut', 'hello', '', null])
                assertEqual(cutUris(text).length, 0, `${text}`);
        }],
        ['the helper is told which desktop files are cut', () => {
            const t = cutPublisher();
            const D = 'file:///home/u/Desktop';
            t.change({[FILES]: `cut\n${D}/a.txt\n${D}/b c.txt\n${A}\n${D}/sub/x\ntrash:///y`});
            t.answer();
            assertEqual(t.published.join('|'), `${D}/a.txt,${D}/b%20c.txt`, 'only direct children, as the helper spells them');
            t.change({[FILES]: `copy\n${D}/a.txt`});
            t.answer();
            assertEqual(t.published.at(-1), '', 'a copy ends the cut');
        }],
        ['text on the clipboard ends the cut without being read', () => {
            const t = cutPublisher();
            t.change({[TEXT]: 'cut\nfile:///home/u/Desktop/a.txt'});
            assertEqual(t.waiting(), 0, 'reads');
            assertEqual(t.published.join('|'), '', 'published');
            assertEqual(t.published.length, 1, 'once');
        }],
        ['a late answer about an older clipboard is ignored', () => {
            const t = cutPublisher();
            const D = 'file:///home/u/Desktop';
            t.change({[FILES]: `cut\n${D}/old`});
            t.change({[FILES]: `cut\n${D}/new`});
            t.answer();
            assertEqual(t.published.length, 0, 'the old cut');
            t.answer();
            assertEqual(t.published.join(), `${D}/new`, 'the new cut');
            t.change({[FILES]: `cut\n${D}/old`});
            t.change({});
            t.answer();
            assertEqual(t.published.at(-1), '', 'emptied');
            t.change({[FILES]: `cut\n${D}/old`});
            t.self.data.cutFiles = undefined; // disabled while the app answers
            t.answer();
        }],
        ['cut or copy with nothing selected keeps the clipboard', () => {
            const written = [];
            const self = methods(DESKTOP, ['manageCutCopy'], {
                CLIPBOARD_TYPE: 1, TextEncoder, GLib,
                Clipboard: {set_content: (_type, mime, bytes) => written.push(`${mime} ${new TextDecoder().decode(bytes.toArray())}`)},
            });
            for (const name of ['doCut', 'doCopy']) {
                self.manageCutCopy({name}, null);
                self.manageCutCopy({name}, new GLib.Variant('as', []));
            }
            assertEqual(written.length, 0, 'nothing written');
            self.manageCutCopy({name: 'doCut'}, new GLib.Variant('as', [A, B]));
            assertEqual(written.join(), `${FILES} cut\n${A}\n${B}`, 'a real cut');
        }],
        ['the helper cuts files only and marks them wherever they are listed', () => {
            const sent = [];
            const item = (uri, more = {}) => ({uri, isSelected: true, setCut(cut) {
                this.cut = cut;
            }, ...more});
            const drive = item('file:///run/media/u/usb', {isSpecial: true});
            const stack = item('file:///tmp/text', {isStackMarker: true});
            const [file, folded, other] = [item(A), item(B, {isSelected: false}), item('file:///home/u/c', {isSelected: false})];
            const self = {
                ...methods(HELPER, ['doCut', '_setCutFiles', '_showCutFiles', '_everyItem'], {
                    GLib, DBusUtils: {extensionControl: {activate_action: (name, v) => sent.push(`${name} ${v.deepUnpack()}`)}},
                }),
                _fileList: [drive, stack, file, other],
                _allFileList: [file, folded],
            };
            self.doCut();
            assertEqual(sent.join(), `doCut ${A}`, 'cut');
            self._setCutFiles([A, B]);
            assertEqual([drive, stack, file, folded, other].map(i => i.cut).join(), 'false,false,true,true,false', 'marked');
            self._allFileList = null;
            self._setCutFiles([]);
            assertEqual(file.cut, false, 'back to normal');
        }],
        ['a cut pasted through Nautilus is used up unless it was refused', async () => {
            for (const [isCut, error, want] of [[true, null, A], [true, new Error('no'), ''], [false, null, '']]) {
                const used = [];
                const answer = (_files, _dir, cb) => cb?.(null, error);
                const self = {
                    ...methods(HELPER, ['_doPaste'], {
                        Prefs: {desktopSettings: {get_boolean: () => true}},
                        DBusUtils: {RemoteFileOperations: {MoveURIsRemote: answer, CopyURIsRemote: answer}},
                    }),
                    _isCut: isCut,
                    _clipboardFiles: [A],
                    _desktopDir: Gio.File.new_for_path('/home/u/Desktop'),
                    _consumeCutClipboard: files => used.push(...files),
                };
                await self._doPaste();
                assertEqual(used.join(), want, `cut=${isCut} error=${error}`);
            }
        }],
        ['a moved cut is emptied from the clipboard', () => {
            const bin = desktop({[FILES]: `cut\n${A}`, [TEXT]: '/home/u/a.txt'});
            bin.self._consumeCut([A]);
            assertEqual(JSON.stringify(bin.store), JSON.stringify({[TEXT]: ''}), 'binary format');
            const old = desktop({[TEXT]: `x-special/nautilus-clipboard\ncut\n${A}\n`});
            old.self._consumeCut([A]);
            assertEqual(old.store[TEXT], '', 'text format');
        }],
        ['whatever was copied during the move is kept', () => {
            for (const content of [{[TEXT]: 'new text'}, {'image/png': 'png'}, {[FILES]: `cut\n${B}`},
                {[FILES]: `copy\n${A}`, [TEXT]: '/home/u/a.txt'}, {}]) {
                const t = desktop(content);
                t.self._consumeCut([A]);
                assertEqual(JSON.stringify(t.store), JSON.stringify(content), 'kept');
            }
        }],
        ['the desktop helper leaves emptying to the shell', () => {
            const src = readText(HELPER);
            assert(src.includes("activate_action('consumeCut'"), 'asks the extension');
            assert(!/clipboard\.(set_text|clear)\(/i.test(src), 'no direct clipboard write');
        }],
    ];
}
