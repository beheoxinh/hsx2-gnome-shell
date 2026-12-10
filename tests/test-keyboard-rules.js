// Keyboard Shortcut: accelerator normalization and the conflict rules. The
// xkb drift case recomputes both option lists from the installed
// xkeyboard-config, so an update that adds or drops an option turns it red.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    ARM_DEFAULT, CAPS_CONFLICTS, CAPS_TOGGLE, CTRL_SHIFT_CONFLICTS, KEYS, OPTIONS,
    accelKeysym, bindingForbids, isAcceleratorList, isUsableShortcut, normalizeAccel,
    xkbForbids, xkbRequires,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/rules.js';

const GCM_SCHEMAS = `${GLib.get_current_dir()}/modules/alienware-gnome-customizer-manager@hsx2coder/schemas`;
const XKB = '/usr/share/X11/xkb';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

function readText(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return new TextDecoder().decode(bytes);
}

// `! option = symbols` lines of rules/evdev: [[option, value]]
function optionSymbols() {
    const out = [];
    let section = null;
    for (const raw of readText(`${XKB}/rules/evdev`).split('\n')) {
        const line = raw.trim();
        if (line.startsWith('!')) {
            const [lhs, rhs = ''] = line.slice(1).split('=');
            section = {lhs: lhs.trim().split(/\s+/), rhs: rhs.trim()};
            continue;
        }
        if (!line || line.startsWith('//') || !section)
            continue;
        if (section.lhs.length === 1 && section.lhs[0] === 'option' &&
            section.rhs === 'symbols' && line.includes('=')) {
            const i = line.indexOf('=');
            out.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
        }
    }
    return out;
}

const fileCache = new Map();

// body of `xkb_symbols "name" { ... }` in symbols/<file>, brace-balanced
function section(file, name) {
    const path = `${XKB}/symbols/${file}`;
    if (!fileCache.has(path))
        fileCache.set(path, GLib.file_test(path, GLib.FileTest.EXISTS) ? readText(path) : null);
    const text = fileCache.get(path);
    if (text === null)
        return null;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`xkb_\\w+\\s+"${escaped}"\\s*\\{`).exec(text);
    if (!m)
        return null;
    let i = m.index + m[0].length;
    let depth = 1;
    while (depth && i < text.length) {
        if (text[i] === '{')
            depth++;
        else if (text[i] === '}')
            depth--;
        i++;
    }
    return text.slice(m.index + m[0].length, i);
}

// every symbols body a rules value pulls in, following include "file(name)"
function bodies(value, seen = new Set()) {
    const out = [];
    for (const [, file, name] of value.matchAll(/([\w/]+)\(([\w-]+)\)/g)) {
        const id = `${file}(${name})`;
        if (seen.has(id))
            continue;
        seen.add(id);
        const body = section(file, name);
        if (body === null)
            continue;
        out.push(body);
        for (const [, inc] of body.matchAll(/include\s+"([^"]+)"/g))
            out.push(...bodies(inc, seen));
    }
    return out;
}

const GROUP_SYMS = /ISO_(Next|Prev|First|Last)_Group|ISO_Group_(Shift|Latch|Lock)|Mode_switch/;

function derivedLists() {
    const caps = new Set();
    const ctrlShift = new Set();
    for (const [option, value] of optionSymbols()) {
        for (const body of bodies(value)) {
            if (/key\s*<CAPS>/.test(body))
                caps.add(option);
            for (const m of body.matchAll(/key\s*<(LCTL|RCTL|LFSH|RTSH)>\s*\{([^}]*)\}/g)) {
                if (GROUP_SYMS.test(m[2]) && !m[2].includes('PC_ALT_LEVEL2'))
                    ctrlShift.add(option);
            }
        }
    }
    caps.delete(CAPS_TOGGLE);
    return {caps: [...caps].sort(), ctrlShift: [...ctrlShift].sort()};
}

export default [
    ['normalize equivalents', () => {
        for (const a of ['<Ctrl>Shift_L', '<Control>Shift_L', '<Primary>Shift_L'])
            eq(normalizeAccel(a), '<Control>Shift_L', a);
        eq(normalizeAccel('<Super><Shift>S'), '<Shift><Super>s', 'super shift S');
        eq(normalizeAccel('<Shift><Mod4>s'), '<Shift><Super>s', 'mod4');
        eq(normalizeAccel('<Alt>F4'), normalizeAccel('<Mod1>F4'), 'alt/mod1');
        eq(normalizeAccel('<Alt>F4'), '<Alt>F4', 'alt F4');
        for (const bad of ['', 'disabled', '/org/x/', '<Bogus>a'])
            eq(normalizeAccel(bad), null, `bad ${JSON.stringify(bad)}`);
    }],
    ['keysym', () => {
        eq(accelKeysym('<Shift>Caps_Lock'), 'Caps_Lock', 'shift caps');
        eq(accelKeysym('ISO_Next_Group'), 'ISO_Next_Group', 'bare');
        eq(accelKeysym('nope nope'), null, 'not an accelerator');
    }],
    ['accelerator list', () => {
        assert(isAcceleratorList(['<Super>1']), 'super 1');
        assert(isAcceleratorList(['<Control>F8', '<Shift><Super>s']), 'two');
        assert(!isAcceleratorList([]), 'empty');
        assert(!isAcceleratorList(['localhost']), 'host');
        assert(!isAcceleratorList(['a.desktop']), 'desktop id');
        assert(!isAcceleratorList(['Print']), 'no modifier');
    }],
    ['usable shortcut', () => {
        for (const ok of ['<Shift><Super>s', '<Control>Print', 'Print', 'F5', '<Alt>F24'])
            assert(isUsableShortcut(ok), `usable ${ok}`);
        for (const bad of ['s', '<Shift>s', 'Caps_Lock', '<Super>Shift_L', '', 'F25'])
            assert(!isUsableShortcut(bad), `unusable ${bad}`);
    }],
    ['caps xkb', () => {
        eq(CAPS_CONFLICTS.size, 32, 'caps list size');
        for (const o of CAPS_CONFLICTS)
            assert(xkbForbids('caps', o), `caps forbids ${o}`);
        assert(xkbForbids('caps', 'grp:alt_shift_toggle'), 'other grp');
        assert(!xkbForbids('caps', CAPS_TOGGLE), 'caps toggle kept');
        assert(!xkbForbids('caps', 'caps:internal_nocancel'), 'types-only option kept');
        assert(!xkbForbids('caps', 'lv3:ralt_switch'), 'unrelated kept');
        eq(xkbRequires('caps'), [CAPS_TOGGLE], 'caps requires');
    }],
    ['ctrl-shift xkb', () => {
        eq(CTRL_SHIFT_CONFLICTS.size, 13, 'ctrl-shift list size');
        for (const o of CTRL_SHIFT_CONFLICTS)
            assert(xkbForbids('ctrl-shift', o), `ctrl-shift forbids ${o}`);
        assert(!xkbForbids('ctrl-shift', 'grp:alt_shift_toggle'), 'needs Alt: kept');
        assert(!xkbForbids('ctrl-shift', CAPS_TOGGLE), 'caps toggle kept');
        eq(xkbRequires('ctrl-shift'), [], 'ctrl-shift requires');
        assert(!xkbForbids('screenshot', 'grp:ctrl_shift_toggle'), 'screenshot has no xkb');
        assert(!xkbForbids('super', 'caps:escape'), 'super has no xkb');
    }],
    ['bindings', () => {
        const opts = {arm: ARM_DEFAULT, screenshotKey: '<Shift><Super>s'};
        assert(bindingForbids('caps', '<Shift>Caps_Lock', opts), 'shift caps');
        assert(bindingForbids('caps', 'ISO_Next_Group', opts), 'next group');
        assert(!bindingForbids('caps', '<Super>space', opts), 'super space');
        assert(bindingForbids('ctrl-shift', '<Ctrl>Shift_L', opts), 'ctrl shift_l');
        assert(bindingForbids('ctrl-shift', '<Shift>Control_R', opts), 'shift control_r');
        assert(!bindingForbids('ctrl-shift', '<Control><Shift>c', opts), 'ctrl shift c');
        assert(bindingForbids('screenshot', '<Super><Shift>S', opts), 'screenshot key');
        assert(!bindingForbids('screenshot', '<Super>s', opts), 'other key');
        assert(!bindingForbids('screenshot', '<Shift><Super>s', {...opts, screenshotKey: null}), 'no key');
        assert(!bindingForbids('super', '<Super>a', opts), 'super forbids nothing');
    }],
    ['options and keys', () => {
        eq(OPTIONS.map(o => o.id), ['ctrl-shift', 'caps', 'screenshot', 'super'], 'option order');
        eq(OPTIONS.map(o => o.key), [KEYS.ctrlShift, KEYS.caps, KEYS.screenshot, KEYS.superAppGrid], 'option keys');
        assert(Object.isFrozen(OPTIONS) && Object.isFrozen(KEYS), 'frozen');
    }],
    ['arm default matches schema', () => {
        const src = Gio.SettingsSchemaSource.new_from_directory(GCM_SCHEMAS, null, false);
        const schema = src.lookup('org.gnome.shell.extensions.gnome-customizer-manager', false);
        for (const k of Object.values(KEYS))
            assert(schema.has_key(k), `schema has ${k}`);
        eq(schema.get_key(KEYS.arm).get_default_value().deepUnpack(), ARM_DEFAULT, 'arm default');
    }],
    ['xkb drift', () => {
        if (!GLib.file_test(`${XKB}/rules/evdev`, GLib.FileTest.EXISTS)) {
            print('SKIP xkb drift: no xkeyboard-config');
            return;
        }
        const {caps, ctrlShift} = derivedLists();
        eq([...CAPS_CONFLICTS].sort(), caps, 'caps list vs xkeyboard-config');
        eq([...CTRL_SHIFT_CONFLICTS].sort(), ctrlShift, 'ctrl-shift list vs xkeyboard-config');
    }],
];
