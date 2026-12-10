// Gnome Optimize: apply, restore and the write-ahead snapshot. Fake settings
// and unit backends, a fake snapshot store; one case uses the real GCM schema
// on a memory backend. Nothing here touches the user's dconf or systemd.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {Optimizer, parseSnapshot, settingsStore}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/actions.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

async function rejects(promise, msg) {
    try {
        await promise;
    } catch (e) {
        return e;
    }
    throw new Error(`${msg}: did not throw`);
}

async function ticks(n = 20) {
    for (let i = 0; i < n; i++)
        await null;
}

const SCHEMA = 's.one';

/** keys: {name: {default, value?, userSet?}}; hooks.beforeSet(key, value) may
 * throw, or return a promise after which the write happens */
function setup(keys) {
    const log = [];
    const hooks = {beforeSet: null};
    const schemas = {[SCHEMA]: keys};
    const settings = {
        open(schema) {
            const k = schemas[schema];
            if (!k)
                return null;
            const write = (key, value) => {
                log.push(['set', key, value]);
                k[key].value = value;
                k[key].userSet = true;
            };
            return {
                has: key => key in k,
                get: key => (k[key].userSet ? k[key].value : k[key].default),
                isUserSet: key => !!k[key].userSet,
                set(key, type, value) {
                    const wait = hooks.beforeSet?.(key, value);
                    if (wait)
                        return wait.then(() => write(key, value));
                    write(key, value);
                    return undefined;
                },
                reset(key) {
                    log.push(['reset', key]);
                    k[key].userSet = false;
                    delete k[key].value;
                },
            };
        },
    };
    const store = {
        text: '{}',
        read() {
            return this.text;
        },
        write(text) {
            log.push(['store']);
            this.text = text;
        },
    };
    return {settings, store, log, hooks, keys, s: () => settings.open(SCHEMA)};
}

const ANIM = {kind: 'gsetting', schema: SCHEMA, dir: null, key: 'anim', type: 'i', target: 4};
const GRID = {kind: 'gsetting', schema: SCHEMA, dir: null, key: 'grid', type: 'b', target: false};

function item(id, actions, extra = {}) {
    return {
        id, group: 'effects', title: id, subtitle: '', tradeoff: '', loss: 'look',
        evidence: {kind: 'none', text: ''}, recommended: false, actions, ...extra,
    };
}

function optimizer(t, catalog, units = undefined) {
    return new Optimizer({catalog, store: t.store, backends: {settings: t.settings, units}});
}

/** units: {name: {fileState, active}}; fail[op] makes that operation throw;
 * holdNext() makes the next state() read now and answer when released */
function fakeUnits(units) {
    const calls = [];
    const fail = {};
    let hold = null;
    const op = (name, unit, change) => {
        calls.push(`${name} ${unit}`);
        if (fail[name])
            throw fail[name];
        change(units[unit]);
    };
    return {
        calls, fail, units,
        holdNext() {
            let release;
            hold = new Promise(r => (release = r));
            return () => release();
        },
        async state(unit) {
            const u = units[unit];
            const st = u ? {fileState: u.fileState, active: u.active, memoryBytes: 1000, cpuNs: 2000} : null;
            if (hold) {
                const wait = hold;
                hold = null;
                await wait;
            }
            return st;
        },
        stop: async unit => op('stop', unit, u => (u.active = false)),
        start: async unit => op('start', unit, u => (u.active = true)),
        disable: async unit => op('disable', unit, u => (u.fileState = 'disabled')),
        enable: async unit => op('enable', unit, u => (u.fileState = 'enabled')),
        mask: async unit => op('mask', unit, u => {
            u.unmasked = u.fileState;
            u.fileState = 'masked';
        }),
        unmask: async unit => op('unmask', unit, u => (u.fileState = u.unmasked ?? 'disabled')),
    };
}

const RD = {kind: 'unit', unit: 'rd.service', mode: 'disable'};
const ALARM = {kind: 'unit', unit: 'alarm.service', mode: 'mask'};

export default [
    ['gsetting apply sets the target and saves the prior first', async () => {
        const t = setup({anim: {default: 1}});
        const it = item('faster', [ANIM]);
        const opt = optimizer(t, [it]);
        await opt.apply(it);
        eq(t.s().get('anim'), 4, 'target');
        const firstStore = t.log.findIndex(e => e[0] === 'store');
        const firstSet = t.log.findIndex(e => e[0] === 'set');
        assert(firstStore >= 0 && firstStore < firstSet, `store before set: ${JSON.stringify(t.log)}`);
        const entry = parseSnapshot(t.store.read()).faster;
        eq(entry.length, 1, 'one entry');
        eq([entry[0].i, entry[0].action.key, entry[0].prior], [0, 'anim', {value: 1, userSet: false}], 'prior');
        const st = await opt.status(it);
        eq([st.applied, st.partial, st.available, st.restorable], [true, false, true, true], 'status');
    }],
    ['gsetting restore of a default key resets it', async () => {
        const t = setup({anim: {default: 1}});
        const it = item('faster', [ANIM]);
        const opt = optimizer(t, [it]);
        await opt.apply(it);
        await opt.restore(it);
        assert(t.log.some(e => e[0] === 'reset' && e[1] === 'anim'), 'reset called');
        eq([t.s().isUserSet('anim'), t.s().get('anim')], [false, 1], 'back to default');
        eq(parseSnapshot(t.store.read()).faster, undefined, 'entry gone');
        eq((await opt.status(it)).applied, false, 'off');
    }],
    ['gsetting restore of a user value writes it back', async () => {
        const t = setup({anim: {default: 1, value: 2, userSet: true}});
        const it = item('faster', [ANIM]);
        const opt = optimizer(t, [it]);
        await opt.apply(it);
        eq(t.s().get('anim'), 4, 'applied');
        await opt.restore(it);
        eq([t.s().isUserSet('anim'), t.s().get('anim')], [true, 2], 'user value back');
    }],
    ['applying twice keeps the first snapshot', async () => {
        const t = setup({anim: {default: 1}});
        const it = item('faster', [ANIM]);
        const opt = optimizer(t, [it]);
        await opt.apply(it);
        await opt.apply(it);
        eq(parseSnapshot(t.store.read()).faster[0].prior.value, 1, 'prior kept');
        await opt.restore(it);
        eq(t.s().get('anim'), 1, 'restored to the first prior');
    }],
    ['a failing second action rolls back the first and drops the snapshot', async () => {
        const t = setup({anim: {default: 1, value: 2, userSet: true}, grid: {default: true}});
        t.hooks.beforeSet = key => {
            if (key === 'grid')
                throw new Error('denied');
        };
        const it = item('two', [ANIM, GRID]);
        const opt = optimizer(t, [it]);
        const e = await rejects(opt.apply(it), 'apply');
        assert(/denied/.test(e.message), `message: ${e.message}`);
        eq([t.s().get('anim'), t.s().isUserSet('anim')], [2, true], 'first key rolled back');
        eq(t.s().get('grid'), true, 'second key untouched');
        eq(parseSnapshot(t.store.read()).two, undefined, 'no entry');
    }],
    ['a key changed elsewhere turns the item off and drops its stale entry', async () => {
        const t = setup({anim: {default: 1}});
        const it = item('faster', [ANIM]);
        const opt = optimizer(t, [it]);
        await opt.apply(it);
        t.s().set('anim', 'i', 6);
        const st = await opt.status(it);
        eq([st.applied, st.partial], [false, false], 'off');
        eq(parseSnapshot(t.store.read()).faster, undefined, 'stale entry dropped');
        await opt.restoreAll();
        eq(t.s().get('anim'), 6, 'later choice kept');
    }],
    ['an apply cut off after the snapshot write shows partly applied and restores', async () => {
        const t = setup({anim: {default: 1, value: 2, userSet: true}, grid: {default: true}});
        t.hooks.beforeSet = key => (key === 'grid' ? new Promise(() => {}) : null);
        const it = item('two', [ANIM, GRID]);
        optimizer(t, [it]).apply(it); // never finishes: the window was closed
        await ticks();
        t.hooks.beforeSet = null;
        const opt = optimizer(t, [it]);
        const st = await opt.status(it);
        eq([st.applied, st.partial, st.restorable], [false, true, true], 'partly applied');
        await opt.restore(it);
        eq([t.s().get('anim'), t.s().isUserSet('anim')], [2, true], 'anim back');
        eq([t.s().get('grid'), t.s().isUserSet('grid')], [true, false], 'grid untouched');
    }],
    ['status during an apply keeps the entries of that item', async () => {
        const t = setup({anim: {default: 1}, grid: {default: true, value: true, userSet: true}});
        let release;
        t.hooks.beforeSet = key => (key === 'grid' ? new Promise(r => (release = r)) : null);
        const it = item('two', [ANIM, GRID]);
        const opt = optimizer(t, [it]);
        const applying = opt.apply(it);
        await ticks();
        eq((await opt.status(it)).partial, true, 'mid-apply');
        t.hooks.beforeSet = null;
        release();
        await applying;
        await opt.restore(it);
        eq([t.s().get('grid'), t.s().isUserSet('grid')], [true, true], 'grid user value written back, not reset');
    }],
    ['restoreAll restores an entry whose item left the catalog', async () => {
        const t = setup({anim: {default: 1, value: 3, userSet: true}});
        const it = item('faster', [ANIM]);
        await optimizer(t, [it]).apply(it);
        const result = await optimizer(t, []).restoreAll();
        eq(result.done, ['faster'], 'done');
        eq(t.s().get('anim'), 3, 'restored');
        eq(t.store.read(), '{}', 'snapshot empty');
    }],
    ['applied without a snapshot: a gsetting-only item resets on restore', async () => {
        const t = setup({anim: {default: 1, value: 4, userSet: true}});
        const it = item('faster', [ANIM]);
        const opt = optimizer(t, [it]);
        const st = await opt.status(it);
        eq([st.applied, st.restorable], [true, true], 'on, restorable');
        await opt.restore(it);
        eq([t.s().isUserSet('anim'), t.s().get('anim')], [false, 1], 'reset');
    }],
    ['parseSnapshot rejects bad JSON and non-objects', () => {
        for (const text of ['', 'x', 'null', '[1]', '"s"', '3'])
            eq(parseSnapshot(text), {}, text);
        eq(parseSnapshot('{"a":[{"i":0}]}'), {a: [{i: 0}]}, 'object');
    }],
    ['a missing schema or key makes the item unavailable with a reason', async () => {
        const t = setup({anim: {default: 1}});
        const noSchema = item('gone', [{...ANIM, schema: 'absent.schema'}]);
        const noKey = item('nokey', [{...ANIM, key: 'nope'}]);
        const opt = optimizer(t, [noSchema, noKey]);
        const a = await opt.status(noSchema);
        eq(a.available, false, 'schema');
        assert(a.reason.includes('absent.schema'), `reason: ${a.reason}`);
        const b = await opt.status(noKey);
        eq(b.available, false, 'key');
        assert(b.reason.includes('nope'), `reason: ${b.reason}`);
        await rejects(opt.apply(noSchema), 'apply');
        eq([t.store.read(), t.log.length], ['{}', 0], 'nothing written');
    }],
    ['applyRecommended applies recommended items that are off and skips unavailable ones', async () => {
        const t = setup({anim: {default: 1}, grid: {default: true}});
        const rec = item('faster', [ANIM], {recommended: true});
        const other = item('grid', [GRID]);
        const gone = item('gone', [{...ANIM, schema: 'absent.schema'}], {recommended: true});
        const result = await optimizer(t, [rec, other, gone]).applyRecommended();
        eq(result, {done: ['faster'], failed: []}, 'result');
        eq([t.s().get('anim'), t.s().get('grid')], [4, true], 'values');
    }],
    ['unit disable: stops and disables; restore enables and starts when it was enabled and active', async () => {
        const t = setup({});
        const u = fakeUnits({'rd.service': {fileState: 'enabled', active: true}});
        const it = item('rd', [RD]);
        const opt = optimizer(t, [it], u);
        await opt.apply(it);
        eq(u.units['rd.service'], {fileState: 'disabled', active: false}, 'applied');
        eq(u.calls, ['disable rd.service', 'stop rd.service'], 'calls');
        eq(parseSnapshot(t.store.read()).rd[0].prior, {fileState: 'enabled', active: true}, 'prior');
        eq((await opt.status(it)).applied, true, 'on');
        await opt.restore(it);
        eq(u.units['rd.service'], {fileState: 'enabled', active: true}, 'restored');
        eq((await opt.status(it)).applied, false, 'off');
    }],
    ['unit mask: masks and stops; restore unmasks and starts when it was active', async () => {
        const t = setup({});
        const u = fakeUnits({'alarm.service': {fileState: 'disabled', active: true}});
        const it = item('alarm', [ALARM]);
        const opt = optimizer(t, [it], u);
        await opt.apply(it);
        eq([u.units['alarm.service'].fileState, u.units['alarm.service'].active], ['masked', false], 'applied');
        eq(u.calls, ['mask alarm.service', 'stop alarm.service'], 'calls');
        await opt.restore(it);
        eq([u.units['alarm.service'].fileState, u.units['alarm.service'].active], ['disabled', true], 'restored');
    }],
    ['unit already disabled and inactive without snapshot: applied, not restorable', async () => {
        const t = setup({});
        const u = fakeUnits({'rd.service': {fileState: 'disabled', active: false}});
        const it = item('rd', [RD]);
        const opt = optimizer(t, [it], u);
        const st = await opt.status(it);
        eq([st.applied, st.restorable], [true, false], 'on, nothing to restore');
        await opt.restore(it);
        eq(u.calls, [], 'restore touched nothing');
    }],
    ['missing unit: item unavailable with a reason', async () => {
        const t = setup({});
        const u = fakeUnits({});
        const it = item('rd', [RD]);
        const st = await optimizer(t, [it], u).status(it);
        eq(st.available, false, 'unavailable');
        assert(st.reason.includes('rd.service'), `reason: ${st.reason}`);
        const none = await optimizer(t, [it]).status(it);
        eq(none.available, false, 'no units backend');
    }],
    ['remote desktop item: gsetting then unit; a unit failure rolls the gsettings back', async () => {
        const t = setup({rdp: {default: true}, vnc: {default: false, value: true, userSet: true}});
        const u = fakeUnits({'rd.service': {fileState: 'enabled', active: true}});
        u.fail.disable = new Error('access denied');
        const rdp = {kind: 'gsetting', schema: SCHEMA, dir: null, key: 'rdp', type: 'b', target: false};
        const vnc = {...rdp, key: 'vnc'};
        const it = item('no-rd', [rdp, vnc, RD]);
        const e = await rejects(optimizer(t, [it], u).apply(it), 'apply');
        assert(/rd\.service.*access denied/.test(e.message), `message: ${e.message}`);
        eq([t.s().get('rdp'), t.s().isUserSet('rdp')], [true, false], 'rdp reset');
        eq([t.s().get('vnc'), t.s().isUserSet('vnc')], [true, true], 'vnc user value back');
        eq(u.units['rd.service'], {fileState: 'enabled', active: true}, 'unit untouched');
        eq(parseSnapshot(t.store.read())['no-rd'], undefined, 'no entry');
    }],
    ['mask restore leaves a unit masked when it was masked before', async () => {
        const t = setup({});
        const u = fakeUnits({'alarm.service': {fileState: 'masked', active: true}});
        const it = item('alarm', [ALARM]);
        const opt = optimizer(t, [it], u);
        await opt.apply(it);
        await opt.restore(it);
        eq([u.units['alarm.service'].fileState, u.units['alarm.service'].active], ['masked', true], 'as before');
        eq(u.calls, ['stop alarm.service', 'start alarm.service'], 'calls');
    }],
    ['a unit that fails to stop is enabled again', async () => {
        const t = setup({});
        const u = fakeUnits({'rd.service': {fileState: 'enabled', active: true}});
        u.fail.stop = new Error('timeout');
        const it = item('rd', [RD]);
        await rejects(optimizer(t, [it], u).apply(it), 'apply');
        eq(u.units['rd.service'], {fileState: 'enabled', active: true}, 'back as it was');
        eq(u.calls, ['disable rd.service', 'stop rd.service', 'enable rd.service'], 'calls');
    }],
    ['a failed undo of a mask keeps the snapshot, says so, and Restore all unmasks later', async () => {
        const t = setup({});
        const u = fakeUnits({'alarm.service': {fileState: 'disabled', active: true}});
        u.fail.stop = new Error('timeout');
        u.fail.unmask = new Error('unmask denied');
        const it = item('alarm', [ALARM]);
        const opt = optimizer(t, [it], u);
        const e = await rejects(opt.apply(it), 'apply');
        assert(/timeout/.test(e.message) && /Undo also failed: .*alarm\.service: unmask denied/.test(e.message), `message: ${e.message}`);
        eq(u.units['alarm.service'].fileState, 'masked', 'still masked');
        const st = await opt.status(it);
        eq([st.applied, st.partial, st.restorable], [false, true, true], 'partly applied, restorable');
        eq(parseSnapshot(t.store.read()).alarm?.[0]?.prior, {fileState: 'disabled', active: true}, 'entry kept through status');
        delete u.fail.unmask;
        delete u.fail.stop;
        eq(await opt.restoreAll(), {done: ['alarm'], failed: []}, 'restoreAll');
        eq(u.units['alarm.service'].fileState, 'disabled', 'unmasked');
        eq(u.units['alarm.service'].active, true, 'still running');
        eq(t.store.read(), '{}', 'snapshot empty');
    }],
    ['a status whose probe is slower than an apply of the same item keeps the apply\'s entries', async () => {
        const t = setup({anim: {default: 1, value: 2, userSet: true}});
        const u = fakeUnits({'rd.service': {fileState: 'enabled', active: true}});
        const animPrior = {value: 2, userSet: true};
        // left from an earlier apply that was undone elsewhere; this apply reuses them as they are
        t.store.text = JSON.stringify({two: [
            {i: 0, action: ANIM, prior: animPrior},
            {i: 1, action: RD, prior: {fileState: 'enabled', active: true}},
        ]});
        const it = item('two', [ANIM, RD]);
        const opt = optimizer(t, [it], u);
        const release = u.holdNext();
        const checking = opt.status(it); // anim read as 2, the unit read as running; answers late
        await ticks();
        await opt.apply(it);
        release();
        await checking;
        eq(parseSnapshot(t.store.read()).two?.[0]?.prior, animPrior, 'anim entry of the apply kept');
        await opt.restore(it);
        eq([t.s().get('anim'), t.s().isUserSet('anim')], [2, true], 'user value back, not the default');
        eq(u.units['rd.service'], {fileState: 'enabled', active: true}, 'unit back');
    }],
    ['settingsStore round-trips optimize-snapshot', () => {
        const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
        const dir = `${here}/../modules/alienware-gnome-customizer-manager@hsx2coder/schemas`;
        const source = Gio.SettingsSchemaSource.new_from_directory(dir, Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup('org.gnome.shell.extensions.gnome-customizer-manager', false);
        const gs = new Gio.Settings({settings_schema: schema, backend: Gio.memory_settings_backend_new()});
        const store = settingsStore(gs);
        eq(store.read(), '{}', 'default');
        store.write('{"a":[]}');
        eq(gs.get_string('optimize-snapshot'), '{"a":[]}', 'written');
    }],
];
