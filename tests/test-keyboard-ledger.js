// Keyboard Shortcut: the list-key undo kind and the keyboard ledger. Fake
// settings, except one case that uses the real input-sources schema on a
// memory backend. Nothing here touches the user's dconf.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {reinsert} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/actions.js';
import {KeyboardLedger, keyboardStore}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/ledger.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const XKB = 'org.gnome.desktop.input-sources';
const CUSTOM = 'custom.binding';

/** keys: {schema: {key: {default, value?, userSet?}}}; hooks.beforeSet(key, value) may throw */
function setup(keys) {
    const log = [];
    const hooks = {beforeSet: null};
    const settings = {
        open(schema, dir = null, path = null) {
            const k = keys[path ? `${schema}:${path}` : schema];
            if (!k)
                return null;
            return {
                has: key => key in k,
                get: key => (k[key].userSet ? k[key].value : k[key].default),
                isUserSet: key => !!k[key].userSet,
                defaultValue: key => k[key].default,
                set(key, type, value) {
                    hooks.beforeSet?.(key, value);
                    log.push(['set', key, value]);
                    k[key].value = value;
                    k[key].userSet = true;
                },
                reset(key) {
                    log.push(['reset', key]);
                    k[key].userSet = false;
                    delete k[key].value;
                },
            };
        },
    };
    let text = '';
    const writes = [];
    const store = {read: () => text, write: t => {
        text = t;
        writes.push(t);
    }};
    const ledger = new KeyboardLedger({store, backends: {settings}});
    const value = (schema, key) => settings.open(schema).get(key);
    return {ledger, log, hooks, store, writes, value, snap: () => (text ? JSON.parse(text) : {})};
}

const xkbKeys = list => ({[XKB]: {'xkb-options': {default: [], value: list, userSet: true}}});
const rm = e => ({kind: 'gsetting-list', schema: XKB, dir: null, path: null, key: 'xkb-options', remove: [e], add: []});
const add = e => ({kind: 'gsetting-list', schema: XKB, dir: null, path: null, key: 'xkb-options', remove: [], add: [e]});
const none = () => null;

export default [
    ['reinsert keeps the original neighbours', () => {
        const before = ['a', 'x', 'b', 'y'];
        eq(reinsert(['a', 'b', 'y'], 'x', before), ['a', 'x', 'b', 'y'], 'after a');
        eq(reinsert(['b', 'y'], 'x', before), ['x', 'b', 'y'], 'before b when a is gone');
        eq(reinsert([], 'x', before), ['x'], 'empty');
        eq(reinsert(['q'], 'x', before), ['q', 'x'], 'no neighbour: append');
        eq(reinsert(['a', 'x'], 'x', before), ['a', 'x'], 'already there');
        eq(reinsert(['a'], 'z', before), ['a', 'z'], 'unknown element: append');
    }],
    ['write-ahead', async () => {
        const t = setup(xkbKeys(['grp:alt_shift_toggle']));
        let seen = null;
        t.hooks.beforeSet = () => {
            seen = t.snap();
        };
        eq(await t.ledger.apply('caps', [rm('grp:alt_shift_toggle')]), [], 'no failure');
        eq(seen?.caps?.length, 1, 'entry stored before the write');
        eq(seen.caps[0].prior, {before: ['grp:alt_shift_toggle'], userSet: true}, 'prior');
    }],
    ['per-element entries', async () => {
        const t = setup(xkbKeys(['grp:alt_shift_toggle', 'caps:internal_nocancel']));
        await t.ledger.apply('caps', [rm('grp:alt_shift_toggle'), add('grp:caps_toggle')]);
        eq(t.value(XKB, 'xkb-options'), ['caps:internal_nocancel', 'grp:caps_toggle'], 'value');
        eq(t.ledger.entries('caps').length, 2, 'two entries');
    }],
    ['at target writes nothing', async () => {
        const t = setup(xkbKeys(['grp:caps_toggle']));
        await t.ledger.apply('caps', [rm('caps:escape'), add('grp:caps_toggle')]);
        eq(t.log, [], 'no settings write');
        eq(t.writes, [], 'no snapshot write');
    }],
    ['exact order back, either release order', async () => {
        for (const order of [['p', 'q'], ['q', 'p']]) {
            const t = setup(xkbKeys(['a', 'grp:x', 'b', 'grp:y']));
            await t.ledger.apply('p', [rm('grp:x')]);
            await t.ledger.apply('q', [rm('grp:y')]);
            eq(t.value(XKB, 'xkb-options'), ['a', 'b'], 'removed');
            for (const id of order)
                eq(await t.ledger.release(id, none), [], `release ${id}`);
            eq(t.value(XKB, 'xkb-options'), ['a', 'grp:x', 'b', 'grp:y'], `order ${order}`);
            eq(t.snap(), {}, 'snapshot empty');
        }
    }],
    // two options remove neighbours with no element left between them: the
    // later entry only saw the list without the first removal, so the order
    // must come from the earlier entry (testbed round trip, spec §7)
    ['neighbours removed by two options: order back, any release order', async () => {
        for (const start of [['x', 'y'], ['y', 'x']]) {
            for (const order of [['p', 'q'], ['q', 'p']]) {
                const t = setup(xkbKeys(start));
                await t.ledger.apply('p', [rm('x')]);
                await t.ledger.apply('q', [rm('y')]);
                eq(t.value(XKB, 'xkb-options'), [], 'removed');
                for (const id of order)
                    eq(await t.ledger.release(id, none), [], `release ${id}`);
                eq(t.value(XKB, 'xkb-options'), start, `start ${start}, release ${order}`);
                eq(t.snap(), {}, 'snapshot empty');
            }
        }
    }],
    ['user addition kept', async () => {
        const t = setup(xkbKeys(['grp:alt_shift_toggle', 'lv3:ralt_switch']));
        await t.ledger.apply('caps', [rm('grp:alt_shift_toggle'), add('grp:caps_toggle')]);
        const k = t.value(XKB, 'xkb-options');
        t.ledger._backends.settings.open(XKB).set('xkb-options', 'as', [...k, 'compose:ralt']);
        await t.ledger.release('caps', none);
        eq(t.value(XKB, 'xkb-options'), ['grp:alt_shift_toggle', 'lv3:ralt_switch', 'compose:ralt'], 'value');
    }],
    ['hand-over', async () => {
        const t = setup(xkbKeys(['grp:ctrl_shift_toggle']));
        await t.ledger.apply('caps', [rm('grp:ctrl_shift_toggle'), add('grp:caps_toggle')]);
        const owner = action => (action.remove.includes('grp:ctrl_shift_toggle') ? 'ctrl-shift' : null);
        eq(await t.ledger.release('caps', owner), [], 'release caps');
        eq(t.value(XKB, 'xkb-options'), [], 'not re-added, caps toggle dropped');
        eq(t.ledger.entries('caps'), [], 'caps has no entry');
        eq(t.ledger.entries('ctrl-shift').length, 1, 'entry moved');
        await t.ledger.release('ctrl-shift', none);
        eq(t.value(XKB, 'xkb-options'), ['grp:ctrl_shift_toggle'], 'back');
    }],
    ['owner keeps its own entries', async () => {
        const t = setup(xkbKeys(['caps:escape']));
        await t.ledger.apply('caps', [rm('caps:escape')]);
        t.writes.length = 0;
        eq(await t.ledger.release('caps', () => 'caps'), [], 'release');
        eq(t.value(XKB, 'xkb-options'), [], 'still removed');
        eq(t.writes, [], 'no snapshot write');
    }],
    ['single key released only at target', async () => {
        const t = setup({[CUSTOM + ':/c0/']: {binding: {default: '', value: '<Super>p', userSet: true}}});
        const action = {kind: 'gsetting', schema: CUSTOM, dir: null, path: '/c0/', key: 'binding', type: 's', target: ''};
        await t.ledger.apply('screenshot', [action]);
        const s = t.ledger._backends.settings.open(CUSTOM, null, '/c0/');
        eq(s.get('binding'), '', 'cleared');
        s.set('binding', 's', '<Super>q');
        t.log.length = 0;
        await t.ledger.release('screenshot', none);
        eq(s.get('binding'), '<Super>q', 'user change kept');
        eq(t.log, [], 'no write');
        eq(t.snap(), {}, 'entry dropped');
    }],
    ['single key reverted at target', async () => {
        const t = setup({[CUSTOM + ':/c0/']: {binding: {default: '', value: '<Super>p', userSet: true}}});
        const action = {kind: 'gsetting', schema: CUSTOM, dir: null, path: '/c0/', key: 'binding', type: 's', target: ''};
        await t.ledger.apply('screenshot', [action]);
        await t.ledger.release('screenshot', none);
        eq(t.ledger._backends.settings.open(CUSTOM, null, '/c0/').get('binding'), '<Super>p', 'back');
    }],
    ['failed write', async () => {
        const t = setup(xkbKeys(['caps:escape']));
        t.hooks.beforeSet = () => {
            throw new Error('denied');
        };
        const failures = await t.ledger.apply('caps', [rm('caps:escape')]);
        eq(failures.length, 1, 'one failure');
        assert(failures[0].includes('xkb-options') && failures[0].includes('denied'), failures[0]);
        eq(t.snap(), {}, 'entry dropped');
        eq(t.value(XKB, 'xkb-options'), ['caps:escape'], 'unchanged');
    }],
    ['failed revert keeps the entry', async () => {
        const t = setup(xkbKeys(['caps:escape']));
        await t.ledger.apply('caps', [rm('caps:escape')]);
        t.hooks.beforeSet = () => {
            throw new Error('denied');
        };
        const failures = await t.ledger.release('caps', none);
        eq(failures.length, 1, 'one failure');
        eq(t.ledger.entries('caps').length, 1, 'entry kept');
        t.hooks.beforeSet = null;
        eq(await t.ledger.release('caps', none), [], 'second try');
        eq(t.value(XKB, 'xkb-options'), ['caps:escape'], 'back');
    }],
    ['entry for a write that never happened', async () => {
        const t = setup(xkbKeys(['caps:escape']));
        const entry = {action: rm('caps:escape'), prior: {before: ['caps:escape'], userSet: true}};
        t.store.write(JSON.stringify({caps: [entry]}));
        await t.ledger.release('caps', none);
        eq(t.log, [], 'no settings write');
        eq(t.snap(), {}, 'entry dropped');
    }],
    ['schema gone drops the entry', async () => {
        const t = setup(xkbKeys([]));
        const gone = {kind: 'gsetting', schema: 'gone.schema', dir: 'gone@x', path: null, key: 'super-key-mode', type: 'i', target: 1};
        t.store.write(JSON.stringify({super: [{action: gone, prior: {value: 2, userSet: true}}]}));
        eq(await t.ledger.release('super', none), [], 'no failure');
        eq(t.snap(), {}, 'dropped');
    }],
    ['empty snapshot stays empty', async () => {
        const t = setup(xkbKeys([]));
        eq(await t.ledger.release('caps', none), [], 'release');
        await t.ledger.apply('caps', []);
        eq(t.writes, [], 'no write of {}');
    }],
    ['reset to default', async () => {
        const backend = Gio.memory_settings_backend_new();
        const gs = new Gio.Settings({schema_id: XKB, backend});
        const handle = {
            has: k => gs.settings_schema.has_key(k),
            get: k => gs.get_value(k).deepUnpack(),
            isUserSet: k => gs.get_user_value(k) !== null,
            defaultValue: k => gs.get_default_value(k).deepUnpack(),
            set: (k, type, v) => gs.set_value(k, new GLib.Variant(type, v)),
            reset: k => gs.reset(k),
        };
        let text = '';
        const ledger = new KeyboardLedger({
            store: {read: () => text, write: x => {
                text = x;
            }},
            backends: {settings: {open: schema => (schema === XKB ? handle : null)}},
        });
        eq(await ledger.apply('caps', [add('grp:caps_toggle')]), [], 'apply');
        eq(gs.get_strv('xkb-options'), ['grp:caps_toggle'], 'added');
        eq(await ledger.release('caps', none), [], 'release');
        eq(gs.get_user_value('xkb-options'), null, 'unset again');
    }],
    ['store over the GCM key', () => {
        const backend = Gio.memory_settings_backend_new();
        const dir = `${GLib.get_current_dir()}/modules/alienware-gnome-customizer-manager@hsx2coder/schemas`;
        const src = Gio.SettingsSchemaSource.new_from_directory(dir, null, false);
        const schema = src.lookup('org.gnome.shell.extensions.gnome-customizer-manager', false);
        const gcm = new Gio.Settings({settings_schema: schema, backend});
        const store = keyboardStore(gcm);
        eq(store.read(), '', 'default');
        store.write('{"caps":[]}');
        eq(gcm.get_string('keyboard-snapshot'), '{"caps":[]}', 'written');
    }],
];
