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
            '_onSelectionChange', '_selectEntryWithDelay', '_clearDelayedSelectionTimeout'], {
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
