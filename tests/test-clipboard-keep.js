// The suite must never replace something the user has just copied.
// The methods under test live in files that import the shell, so their source
// is lifted out and run against a fake clipboard.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CUT_MIMETYPES, isSameCut} from '../modules/alienware-desktop-enable-gnome@hsx2coder/cutClipboard.js';

const TOPBAR = 'modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js';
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
    return new Function(...Object.keys(globals), `return {${bodies.join(',\n')}};`)(...Object.values(globals));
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
function clipboardUser(history = ['old-1', 'old-2']) {
    let store = {};
    const timers = [];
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
        fire: () => timers.splice(0).forEach(fn => fn()),
    };
    const clipboard = {
        get_content: (_type, mime, cb) => readers.push(() => {
            let freed = false;
            const data = store[mime];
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
        CLIPBOARD_MIMETYPES: [TEXT, 'image/png'],
        setTimeout: fn => timers.push(fn),
        clearTimeout: () => {},
    };
    const names = ['_onSelectionChange', '_trackCopiedFiles', '_rememberCopiedFiles', '_readClipboard', '_writeClipboard',
        '_clipboardMimetypes', '_ifClipboardHolds', '_readClipboardForRestore', '_pasteItem', '_removeEntry',
        '_clearClipboard', '_updateClipboard', '_getClipboardContent', '_getCurrentlySelectedItem', '_onPrivateModeSwitch'];
    const widget = {actor: {}, add_style_class_name() {}, remove_style_class_name() {}};
    t.shown = [];
    t.self = {
        ...methods(TOPBAR, names, globals),
        extension: {clipboard},
        selection: {get_mimetypes: () => Object.keys(store)},
        registry: {writeEntryFile() {}, deleteEntryFile() {}},
        menu: {close() {}},
        keyboard: {press() {}, release() {}},
        privateModeMenuItem: {state: false},
        scrollViewMenuSection: widget, scrollViewFavoritesMenuSection: widget, hbox: widget,
        _clipboardSerial: 0,
        _copiedFiles: null,
        _clearDelayedSelectionTimeout() {},
        _refreshIndicator() {},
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
        ['a cut, or files replaced by a newer copy, do not come back', async () => {
            const cut = clipboardUser();
            cut.copy({[FILES]: `cut\n${A}`, [TEXT]: '/home/u/a.txt'});
            await cut.settle();
            cut.exit();
            assertEqual(cut.text(FILES), null, 'cut');
            const t = clipboardUser();
            t.copy({[FILES]: `copy\n${A}`});
            await t.settle();
            t.copy({[TEXT]: 'newer'});
            await t.settle();
            t.exit();
            assertEqual(t.text(TEXT), 'newer', 'newer text');
            assertEqual(t.text(FILES), null, 'no files');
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
