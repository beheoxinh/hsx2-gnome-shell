// Keyboard Shortcut: the reconcile controller end to end over fake settings,
// the real ledger and planner, and fake runtime parts.
import {KeyboardController} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/controller.js';
import {KeyboardLedger} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/ledger.js';
import {ALT_TAB, MUTTER, XKB} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/planner.js';
import {
    ALWAYS_ON_TOP, ARM_DEFAULT, CLIPBOARD_TOGGLE, KEYS, OPTIONS,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/rules.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const WM = {schema: 'org.gnome.desktop.wm.keybindings', dir: null, path: null, key: 'switch-input-source', type: 'as'};
const SHOT = {schema: 'org.gnome.shell.keybindings', dir: null, path: null, key: 'show-screenshot-ui', type: 'as'};
const TRAY = {schema: 'org.gnome.shell.keybindings', dir: null, path: null, key: 'toggle-message-tray', type: 'as'};
const CLIP = {...CLIPBOARD_TOGGLE, type: 'as'};
const TOP = {...ALWAYS_ON_TOP, type: 'as'};

/** @param {{xkb?: string[], shot?: string[], overlay?: string}} start */
function setup({xkb = [], shot = ['Print'], overlay} = {}) {
    const keys = {
        [XKB.schema]: {'xkb-options': {default: [], value: xkb, userSet: true}},
        [WM.schema]: {[WM.key]: {default: ['<Super>space']}, [TOP.key]: {default: []}},
        [SHOT.schema]: {[SHOT.key]: {default: ['Print'], value: shot, userSet: true}, [TRAY.key]: {default: ['<Super>v', '<Super>m']}},
        [CLIP.schema]: {[CLIP.key]: {default: ['<Control>F9']}},
        [MUTTER.schema]: {[MUTTER.key]: {default: 'Super_L', value: overlay, userSet: overlay !== undefined}},
        [ALT_TAB.schema]: {[ALT_TAB.key]: {default: 1}},
    };
    const log = [];
    const hooks = {beforeSet: null};
    const settings = {
        open(schema) {
            const k = keys[schema];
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
                },
            };
        },
    };
    const get = place => settings.open(place.schema).get(place.key);
    const external = (place, value) => {
        keys[place.schema][place.key].value = value;
        keys[place.schema][place.key].userSet = true;
    };

    // every fake key as the pass sees it: value and whether it is user set
    const dump = () => JSON.stringify(Object.entries(keys).map(([schema, k]) =>
        [schema, Object.keys(k).map(key => [key, k[key].userSet ? k[key].value : k[key].default, !!k[key].userSet])]));

    const bools = {};
    const strv = {
        [KEYS.arm]: [...ARM_DEFAULT], [KEYS.screenshotKey]: ['<Shift><Super>s'], [KEYS.clipboardKey]: ['<Super>v'],
        [KEYS.taskManagerKey]: ['<Control><Shift>Escape'], [KEYS.alwaysOnTopKey]: ['<Shift><Super>t'],
    };
    const clip = {topbar: true, keybindings: true};
    const strings = {[KEYS.snapshot]: '', [KEYS.status]: ''};
    const gcmLog = {reads: 0, setString: []};
    const gcm = {
        getBoolean: key => {
            gcmLog.reads++;
            return !!bools[key];
        },
        getStrv: key => strv[key] ?? [],
        getString: key => strings[key] ?? '',
        setString: (key, value) => {
            gcmLog.setString.push(key);
            strings[key] = value;
        },
    };
    const ledger = new KeyboardLedger({
        store: {read: () => gcm.getString(KEYS.snapshot), write: t => gcm.setString(KEYS.snapshot, t)},
        backends: {settings},
    });
    let worldReads = 0;
    const readWorld = (refs, {fixOverlayKey}) => {
        worldReads++;
        return {
            xkbOptions: get(XKB), sources: 2, ibusTriggers: ['<Super>space'],
            bindings: refs.map(ref => ({ref, value: get(ref)})),
            overlayKey: fixOverlayKey ? get(MUTTER) : null,
            superKeyMode: get(ALT_TAB),
            clipboard: {...clip},
        };
    };
    const part = () => ({calls: [], fail: null, sync(on) {
        this.calls.push(on);
        if (this.fail)
            throw new Error(this.fail);
        return null;
    }});
    const runtime = {ctrlShift: part(), screenshot: part(), taskManager: part()};
    const controller = new KeyboardController({gcm, ledger, readRefs: () => [WM, SHOT, TRAY, CLIP, TOP], readWorld, runtime});
    return {
        controller, ledger, runtime, log, hooks, bools, strv, gcmLog, get, external, clip, dump,
        status: () => JSON.parse(strings[KEYS.status] || '{}'),
        snapshot: () => JSON.parse(strings[KEYS.snapshot] || '{}'),
        worldReads: () => worldReads,
    };
}

export default [
    ['nothing to fix writes nothing', async () => {
        const t = setup({xkb: ['grp:caps_toggle', 'caps:internal_nocancel']});
        t.bools[KEYS.caps] = true;
        await t.controller.reconcile({fixOverlayKey: true});
        eq(t.log, [], 'no settings write on a clean world');
        eq(t.status().caps.state, 'active', 'caps active');
        t.gcmLog.setString.length = 0;
        await t.controller.reconcile({fixOverlayKey: true});
        eq(t.log, [], 'no settings write');
        eq(t.gcmLog.setString, [], 'no gcm write');
    }],
    ['caps on, then off', async () => {
        const t = setup({xkb: ['grp:alt_shift_toggle', 'caps:escape']});
        t.bools[KEYS.caps] = true;
        await t.controller.reconcile();
        eq(t.get(XKB), ['grp:caps_toggle'], 'fixed');
        eq(t.status().caps.state, 'active', 'active');
        assert(t.status().caps.changed.length > 0, 'changed listed');
        t.bools[KEYS.caps] = false;
        await t.controller.reconcile();
        eq(t.get(XKB), ['grp:alt_shift_toggle', 'caps:escape'], 'back');
        eq(t.status().caps.state, 'off', 'off');
        eq(t.snapshot(), {}, 'snapshot empty');
    }],
    ['both on, caps off', async () => {
        const t = setup({xkb: ['grp:ctrl_shift_toggle', 'grp:alt_shift_toggle']});
        t.bools[KEYS.caps] = true;
        await t.controller.reconcile();
        t.bools[KEYS.ctrlShift] = true;
        await t.controller.reconcile();
        eq(t.get(XKB), ['grp:caps_toggle'], 'both on');
        t.bools[KEYS.caps] = false;
        await t.controller.reconcile();
        eq(t.get(XKB), ['grp:alt_shift_toggle'], 'ctrl-shift keeps its conflict cleared');
        eq(t.status()['ctrl-shift'].state, 'active', 'ctrl-shift active');
        t.bools[KEYS.ctrlShift] = false;
        await t.controller.reconcile();
        eq(t.get(XKB), ['grp:ctrl_shift_toggle', 'grp:alt_shift_toggle'], 'start list');
        eq(t.snapshot(), {}, 'snapshot empty');
    }],
    // testbed round trip (spec §7): both options off in one pass must give
    // the list back in its first order, whatever that order was
    ['both on, both off in one pass: list order back', async () => {
        for (const start of [['caps:escape', 'grp:ctrl_shift_toggle'], ['grp:ctrl_shift_toggle', 'caps:escape']]) {
            const t = setup({xkb: start});
            t.bools[KEYS.caps] = true;
            t.bools[KEYS.ctrlShift] = true;
            await t.controller.reconcile();
            eq(t.get(XKB), ['grp:caps_toggle'], `both on from ${start}`);
            t.bools[KEYS.caps] = false;
            t.bools[KEYS.ctrlShift] = false;
            await t.controller.reconcile();
            eq(t.get(XKB), start, `both off from ${start}`);
            eq(t.snapshot(), {}, 'snapshot empty');
        }
    }],
    // the shell turns switches off one pass at a time (each key change runs a
    // pass): any start order, any switch-off order
    ['both on, then off one at a time: list order back', async () => {
        for (const start of [['caps:escape', 'grp:ctrl_shift_toggle'], ['grp:ctrl_shift_toggle', 'caps:escape']]) {
            for (const first of [KEYS.ctrlShift, KEYS.caps]) {
                const t = setup({xkb: start});
                t.bools[KEYS.caps] = true;
                t.bools[KEYS.ctrlShift] = true;
                await t.controller.reconcile();
                t.bools[first] = false;
                await t.controller.reconcile();
                t.bools[KEYS.caps] = false;
                t.bools[KEYS.ctrlShift] = false;
                await t.controller.reconcile();
                eq(t.get(XKB), start, `from ${start}, ${first} off first`);
                eq(t.snapshot(), {}, 'snapshot empty');
            }
        }
    }],
    ['G2 re-clear', async () => {
        const t = setup({xkb: ['grp:ctrl_shift_toggle']});
        t.bools[KEYS.ctrlShift] = true;
        await t.controller.reconcile();
        eq(t.get(XKB), [], 'cleared');
        t.external(XKB, ['grp:lctrl_toggle']);
        await t.controller.reconcile();
        eq(t.get(XKB), [], 'cleared again');
        eq(t.ledger.entries('ctrl-shift').length, 2, 'second entry');
    }],
    ['overlay-key not chased', async () => {
        const t = setup({overlay: ''});
        t.bools[KEYS.superAppGrid] = true;
        await t.controller.reconcile({fixOverlayKey: true});
        eq(t.get(MUTTER), 'Super', 'repaired');
        t.external(MUTTER, '');
        await t.controller.reconcile();
        eq(t.get(MUTTER), '', 'not chased');
        eq(t.status().super.state, 'active', 'super active');
    }],
    // '' is what an Alt-Tab crash leaves (spec §5.3): turning Super off must
    // not give that back, or the Super key stops doing anything
    ['overlay-key repair goes back to the default, not to empty', async () => {
        const t = setup({overlay: ''});
        t.bools[KEYS.superAppGrid] = true;
        await t.controller.reconcile({fixOverlayKey: true});
        eq(t.get(MUTTER), 'Super', 'repaired');
        t.bools[KEYS.superAppGrid] = false;
        await t.controller.reconcile();
        eq(t.get(MUTTER), 'Super_L', 'default after off');
        eq(t.snapshot(), {}, 'snapshot empty');
    }],
    ['unusable stored key', async () => {
        const t = setup({shot: ['s']});
        t.bools[KEYS.screenshot] = true;
        t.strv[KEYS.screenshotKey] = ['s'];
        await t.controller.reconcile();
        eq(t.runtime.screenshot.calls, [false], 'runtime off');
        eq(t.status().screenshot.state, 'problem', 'problem');
        eq(t.get(SHOT), ['s'], 'nothing cleared');
    }],
    ['clipboard on, then off: tray and menu back', async () => {
        const t = setup();
        t.bools[KEYS.clipboard] = true;
        await t.controller.reconcile();
        eq(t.get(TRAY), ['<Super>m'], 'tray cleared');
        eq(t.get(CLIP), ['<Control>F9', '<Super>v'], 'menu key added');
        eq(t.status().clipboard.state, 'active', 'active');
        eq(t.status().clipboard.changed, ['toggle-menu +<Super>v', 'toggle-message-tray −<Super>v'], 'changed');
        t.bools[KEYS.clipboard] = false;
        await t.controller.reconcile();
        eq(t.get(TRAY), ['<Super>v', '<Super>m'], 'tray back in order');
        eq(t.get(CLIP), ['<Control>F9'], 'menu back');
        eq(t.snapshot(), {}, 'snapshot empty');
    }],
    ['clipboard key change while on', async () => {
        const t = setup();
        t.bools[KEYS.clipboard] = true;
        await t.controller.reconcile();
        t.strv[KEYS.clipboardKey] = ['<Super>c'];
        await t.controller.reconcile();
        eq(t.get(TRAY), ['<Super>v', '<Super>m'], 'old key back');
        eq(t.get(CLIP), ['<Control>F9', '<Super>c'], 'only the new key');
        eq(t.status().clipboard.changed, ['toggle-menu +<Super>c'], 'changed');
    }],
    ['key already in target stays after off', async () => {
        const t = setup();
        t.external(CLIP, ['<Control>F9', '<Super>v']);
        t.bools[KEYS.clipboard] = true;
        await t.controller.reconcile();
        t.bools[KEYS.clipboard] = false;
        await t.controller.reconcile();
        eq(t.get(CLIP), ['<Control>F9', '<Super>v'], 'not ours, not removed');
        eq(t.get(TRAY), ['<Super>v', '<Super>m'], 'tray back');
    }],
    ['same key twice: the later option waits', async () => {
        const t = setup();
        t.strv[KEYS.alwaysOnTopKey] = ['<Super>v'];
        t.bools[KEYS.clipboard] = t.bools[KEYS.alwaysOnTop] = true;
        await t.controller.reconcile();
        eq(t.status()['always-on-top'], {on: true, state: 'problem', reason: 'Same key as "Clipboard history"', changed: []}, 'problem');
        eq(t.status().clipboard.state, 'active', 'the first one works');
        eq(t.get(TOP), [], 'nothing added');
        const writes = t.log.length;
        await t.controller.reconcile();
        eq(t.log.length, writes, 'no writes on the next pass');
        // the first one off: the second one takes the key
        t.bools[KEYS.clipboard] = false;
        await t.controller.reconcile();
        eq(t.get(TOP), ['<Super>v'], 'on top key added');
        eq(t.get(CLIP), ['<Control>F9'], 'menu back');
        eq(t.get(TRAY), ['<Super>m'], 'tray still cleared');
        eq(t.status()['always-on-top'].state, 'active', 'active');
    }],
    ['same key twice: runtime options wait too', async () => {
        const t = setup();
        t.strv[KEYS.taskManagerKey] = ['<Shift><Super>s'];
        t.bools[KEYS.screenshot] = t.bools[KEYS.taskManager] = true;
        await t.controller.reconcile();
        eq(t.runtime.screenshot.calls.at(-1), true, 'screenshot bound');
        eq(t.runtime.taskManager.calls.at(-1), false, 'task manager not bound');
        eq(t.status()['task-manager'].reason, 'Same key as "Area screenshot key"', 'reason');
    }],
    ['task manager runtime follows switch and key', async () => {
        const t = setup();
        t.bools[KEYS.taskManager] = true;
        await t.controller.reconcile();
        eq(t.runtime.taskManager.calls.at(-1), true, 'bound');
        t.strv[KEYS.taskManagerKey] = ['s'];
        await t.controller.reconcile();
        eq(t.runtime.taskManager.calls.at(-1), false, 'unbound');
        eq(t.status()['task-manager'].reason, 'The key needs Ctrl, Alt or Super', 'problem');
        t.bools[KEYS.taskManager] = false;
        await t.controller.reconcile();
        eq(t.runtime.taskManager.calls.at(-1), false, 'off');
    }],
    ['top bar off: clipboard problem but changes kept', async () => {
        const t = setup();
        t.clip.topbar = false;
        t.bools[KEYS.clipboard] = true;
        await t.controller.reconcile();
        eq(t.status().clipboard.reason, 'Turn on Top Bar: the clipboard history is part of it', 'problem');
        eq(t.get(CLIP), ['<Control>F9', '<Super>v'], 'still added');
        t.clip.topbar = true;
        await t.controller.reconcile();
        eq(t.status().clipboard.state, 'active', 'active once Top Bar is back');
    }],
    ['all seven on, then all off: every key back', async () => {
        const t = setup({xkb: ['grp:alt_shift_toggle', 'caps:escape'], shot: ['<Shift><Super>s', 'Print'], overlay: 'Super_L'});
        t.external(TRAY, ['<Super>v', '<Control><Shift>Escape', '<Super>m', '<Shift><Super>t']);
        const start = t.dump();
        for (const o of OPTIONS)
            t.bools[o.key] = true;
        await t.controller.reconcile({fixOverlayKey: true});
        eq(OPTIONS.map(o => t.status()[o.id].state), OPTIONS.map(() => 'active'), 'all active');
        eq(t.get(TRAY), ['<Super>m'], 'tray cleared of three keys');
        eq(t.get(TOP), ['<Shift><Super>t'], 'on top key');
        eq(t.get(SHOT), ['Print'], 'screenshot key cleared');
        for (const o of OPTIONS)
            t.bools[o.key] = false;
        await t.controller.reconcile();
        eq(t.dump(), start, 'every key back');
        eq(t.snapshot(), {}, 'snapshot empty');
    }],
    ['failsafe: runtime throws', async () => {
        const t = setup({xkb: ['caps:escape']});
        t.bools[KEYS.caps] = true;
        t.bools[KEYS.screenshot] = true;
        t.runtime.screenshot.fail = 'boom';
        await t.controller.reconcile();
        eq(t.status().screenshot.state, 'problem', 'screenshot problem');
        assert(t.status().screenshot.reason.includes('boom'), t.status().screenshot.reason);
        eq(t.status().caps.state, 'active', 'caps active');
        eq(t.get(XKB), ['grp:caps_toggle'], 'caps applied');
    }],
    ['failsafe: ledger failure', async () => {
        const t = setup({xkb: ['caps:escape'], shot: ['<Super><Shift>s', 'Print']});
        t.bools[KEYS.caps] = true;
        t.bools[KEYS.screenshot] = true;
        t.hooks.beforeSet = key => {
            if (key === SHOT.key)
                throw new Error('denied');
        };
        await t.controller.reconcile();
        eq(t.status().screenshot.state, 'problem', 'screenshot problem');
        eq(t.get(SHOT), ['<Super><Shift>s', 'Print'], 'binding unchanged');
        eq(t.get(XKB), ['grp:caps_toggle'], 'caps applied');
        eq(t.status().caps.state, 'active', 'caps active');
        eq(t.runtime.screenshot.calls, [true], 'runtime still on');
    }],
    ['coalesced', async () => {
        const t = setup();
        t.bools[KEYS.caps] = true;
        const a = t.controller.reconcile();
        const b = t.controller.reconcile();
        await Promise.all([a, b]);
        eq(t.worldReads(), 2, 'two passes');
        await t.controller.reconcile();
        eq(t.worldReads(), 3, 'a later call runs again');
    }],
    ['stopped', async () => {
        const t = setup({xkb: ['caps:escape']});
        t.bools[KEYS.caps] = true;
        t.controller.stop();
        await t.controller.reconcile();
        eq(t.gcmLog.reads, 0, 'no gcm reads');
        eq(t.worldReads(), 0, 'no world reads');
        eq(t.log, [], 'no writes');
        eq(t.runtime.ctrlShift.calls, [], 'no runtime');
    }],
    ['stopped during a pass', async () => {
        const t = setup({xkb: ['caps:escape']});
        t.bools[KEYS.caps] = true;
        t.hooks.beforeSet = () => t.controller.stop();
        await t.controller.reconcile();
        eq(t.runtime.ctrlShift.calls, [], 'no runtime after stop');
        eq(t.gcmLog.setString.includes(KEYS.status), false, 'no status after stop');
    }],
];
