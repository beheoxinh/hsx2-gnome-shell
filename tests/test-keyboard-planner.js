// Keyboard Shortcut: which changes each option plans, who owns an undo entry,
// and the status texts. Pure: worlds are plain objects.
import {
    ALWAYS_ON_TOP, ARM_DEFAULT, CLIPBOARD_TOGGLE,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/rules.js';
import {
    ALT_TAB, MUTTER, NO_ANSWER_MS, XKB, ownerOf, planConflicts, problemsOf, statusEntry, statusText, summarize,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/planner.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const world = (over = {}) => ({
    xkbOptions: [], sources: 2, ibusTriggers: ['<Super>space'], bindings: [],
    overlayKey: null, superKeyMode: 1, clipboard: {topbar: true, keybindings: true}, ...over,
});
const opts = {arm: ARM_DEFAULT, keys: {screenshot: '<Shift><Super>s'}};
const qk = {arm: ARM_DEFAULT, keys: {
    screenshot: '<Shift><Super>s', clipboard: '<Super>v', 'task-manager': '<Control><Shift>Escape',
    'always-on-top': '<Shift><Super>t',
}};
const TRAY = {schema: 'org.gnome.shell.keybindings', dir: null, path: null, key: 'toggle-message-tray', type: 'as'};
const CLIP = {...CLIPBOARD_TOGGLE, type: 'as'};
const TOP = {...ALWAYS_ON_TOP, type: 'as'};
const SHOT = {schema: 'org.gnome.shell.keybindings', dir: null, path: null, key: 'show-screenshot-ui', type: 'as'};
const WM = {schema: 'org.gnome.desktop.wm.keybindings', dir: null, path: null, key: 'switch-input-source', type: 'as'};
const C0 = {
    schema: 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding', dir: null,
    path: '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/', key: 'binding', type: 's',
};
const xrm = e => ({kind: 'gsetting-list', ...XKB, remove: [e], add: []});
const xadd = e => ({kind: 'gsetting-list', ...XKB, remove: [], add: [e]});
const lrm = (ref, e) => ({kind: 'gsetting-list', schema: ref.schema, dir: ref.dir, path: ref.path, key: ref.key, remove: [e], add: []});
const ladd = (ref, e) => ({kind: 'gsetting-list', schema: ref.schema, dir: ref.dir, path: ref.path, key: ref.key, remove: [], add: [e]});

export default [
    ['caps, live machine', () => {
        eq(planConflicts('caps', world({xkbOptions: ['grp:caps_toggle', 'caps:internal_nocancel']}), opts), [], 'nothing');
    }],
    ['caps, messy', () => {
        const w = world({xkbOptions: ['grp:alt_shift_toggle', 'caps:escape', 'ctrl:nocaps', 'lv3:ralt_switch', 'caps:internal_nocancel']});
        eq(planConflicts('caps', w, opts), [
            xrm('grp:alt_shift_toggle'), xrm('caps:escape'), xrm('ctrl:nocaps'), xadd('grp:caps_toggle'),
        ], 'actions');
    }],
    ['caps bindings', () => {
        const w = world({bindings: [
            {ref: WM, value: ['<Shift>Caps_Lock', '<Super>x']},
            {ref: C0, value: 'ISO_Next_Group'},
        ]});
        eq(planConflicts('caps', w, opts), [
            xadd('grp:caps_toggle'),
            lrm(WM, '<Shift>Caps_Lock'),
            {kind: 'gsetting', schema: C0.schema, dir: null, path: C0.path, key: 'binding', type: 's', target: ''},
        ], 'actions');
    }],
    ['ctrl-shift', () => {
        const all = ['grp:ctrl_shift_toggle', 'grp:ctrl_shift_toggle_bidir', 'grp:lctrl_lshift_toggle', 'grp:ctrls_toggle',
            'grp:lctrl_toggle', 'grp:rctrl_toggle', 'grp:lshift_toggle', 'grp:rshift_toggle', 'grp:ctrl_select',
            'grp:lctrl_rctrl_switch', 'grp:rctrl_switch', 'ctrl:grouptoggle_capscontrol', 'ctrl:swapcaps_and_switch_layout'];
        const w = world({xkbOptions: [...all, 'grp:alt_shift_toggle'], bindings: [{ref: WM, value: ['<Ctrl>Shift_L']}]});
        eq(planConflicts('ctrl-shift', w, opts), [...all.map(xrm), lrm(WM, '<Ctrl>Shift_L')], 'actions');
    }],
    ['screenshot', () => {
        const w = world({bindings: [{ref: SHOT, value: ['<Super><Shift>S', 'Print']}]});
        eq(planConflicts('screenshot', w, opts), [lrm(SHOT, '<Super><Shift>S')], 'actions');
        eq(planConflicts('screenshot', w, {...opts, keys: {screenshot: 's'}}), [], 'unusable key clears nothing');
    }],
    ['super', () => {
        eq(planConflicts('super', world({overlayKey: ''}), opts),
            [{kind: 'gsetting', ...MUTTER, type: 's', target: 'Super', restore: 'default'}], 'overlay-key empty');
        eq(planConflicts('super', world({overlayKey: null}), opts), [], 'not checked now');
        eq(planConflicts('super', world({overlayKey: 'Super_L'}), opts), [], 'set');
        eq(planConflicts('super', world({superKeyMode: 2}), opts),
            [{kind: 'gsetting', ...ALT_TAB, type: 'i', target: 1}], 'alt-tab mode');
        eq(planConflicts('super', world({superKeyMode: null}), opts), [], 'no alt-tab');
        eq(planConflicts('super', world({bindings: [{ref: WM, value: ['<Super>a']}]}), opts), [], 'no bindings');
    }],
    ['clipboard, live machine', () => {
        const w = world({bindings: [{ref: TRAY, value: ['<Super>v', '<Super>m']}, {ref: CLIP, value: ['<Control>F9']}]});
        eq(planConflicts('clipboard', w, qk), [ladd(CLIP, '<Super>v'), lrm(TRAY, '<Super>v')], 'add to target, clear tray');
    }],
    ['clipboard, key already in target', () => {
        eq(planConflicts('clipboard', world({bindings: [{ref: CLIP, value: ['<super>V']}]}), qk), [], 'own target untouched');
    }],
    ['clipboard, target not installed', () => {
        eq(planConflicts('clipboard', world(), qk), [ladd(CLIP, '<Super>v')], 'the ledger reports the failure');
    }],
    ['always-on-top clears a custom shortcut', () => {
        const w = world({bindings: [{ref: TOP, value: []}, {ref: C0, value: '<Shift><Super>t'}]});
        eq(planConflicts('always-on-top', w, qk), [ladd(TOP, '<Shift><Super>t'),
            {kind: 'gsetting', schema: C0.schema, dir: null, path: C0.path, key: 'binding', type: 's', target: ''}], 'add + clear');
    }],
    ['task-manager clears only', () => {
        const w = world({bindings: [{ref: TRAY, value: ['<Control><Shift>Escape']}]});
        eq(planConflicts('task-manager', w, qk), [lrm(TRAY, '<Control><Shift>Escape')], 'no target');
    }],
    ['key options with an unusable key plan nothing', () => {
        for (const id of ['clipboard', 'task-manager', 'always-on-top'])
            eq(planConflicts(id, world({bindings: [{ref: TRAY, value: ['v']}]}), {...qk, keys: {...qk.keys, [id]: 'v'}}), [], id);
    }],
    ['owner: a key change gives the old key back', () => {
        const ctx = key => ({active: ['clipboard'], self: 'clipboard', opts: {...qk, keys: {...qk.keys, clipboard: key}}});
        for (const a of [ladd(CLIP, '<Super>v'), lrm(TRAY, '<Super>v')]) {
            eq(ownerOf(a, {}, ctx('<Super>v')), 'clipboard', `kept ${a.key}`);
            eq(ownerOf(a, {}, ctx('<Super>c')), null, `released ${a.key}`);
        }
        // nobody else keeps a target add
        eq(ownerOf(ladd(CLIP, '<Super>v'), {}, {active: ['screenshot', 'task-manager', 'always-on-top'], self: 'clipboard',
            opts: {...qk, keys: {...qk.keys, 'task-manager': '<Super>v'}}}), null, 'clipboard off');
    }],
    ['problems: key options', () => {
        const p = (id, over, keys = {}) => problemsOf(id, over === null ? null : world(over), {...qk, keys: {...qk.keys, ...keys}}).problem;
        eq(p('clipboard', {clipboard: {topbar: false, keybindings: true}}), 'Turn on Top Bar: the clipboard history is part of it', 'top bar');
        eq(p('clipboard', {clipboard: {topbar: true, keybindings: false}}), 'Turn on keyboard shortcuts in Top Bar, Clipboard', 'keybindings');
        eq(p('clipboard', {clipboard: {topbar: null, keybindings: null}}), null, 'unknown is not a problem');
        eq(p('clipboard', {}), null, 'fine');
        eq(p('clipboard', {clipboard: {topbar: false, keybindings: true}}, {clipboard: null}), 'Choose a key', 'key first');
        eq(p('task-manager', null, {'task-manager': 's'}), 'The key needs Ctrl, Alt or Super', 'no world needed');
        eq(p('always-on-top', {clipboard: {topbar: false, keybindings: false}}), null, 'top bar is a clipboard matter');
    }],
    ['summary lines for the quick keys', () => {
        eq(summarize([{action: ladd(CLIP, '<Super>v')}, {action: lrm(TRAY, '<Super>v')}]),
            ['toggle-menu +<Super>v', 'toggle-message-tray −<Super>v'], 'lines');
    }],
    ['owner hand-over', () => {
        eq(ownerOf(xrm('grp:ctrl_shift_toggle'), null, {active: ['ctrl-shift'], self: 'caps', opts}), 'ctrl-shift', 'taken over');
        eq(ownerOf(xrm('caps:escape'), null, {active: ['ctrl-shift'], self: 'caps', opts}), null, 'let go');
        eq(ownerOf(xrm('grp:ctrl_shift_toggle'), null, {active: ['caps', 'ctrl-shift'], self: 'caps', opts}), 'caps', 'self first');
        eq(ownerOf(xadd('grp:caps_toggle'), null, {active: ['caps'], self: 'caps', opts}), 'caps', 'required stays');
        eq(ownerOf(xadd('grp:caps_toggle'), null, {active: ['ctrl-shift'], self: 'caps', opts}), null, 'required, caps off');
    }],
    ['owner of single keys', () => {
        const set = {kind: 'gsetting', ...C0, type: 's', target: ''};
        eq(ownerOf(set, {value: 'ISO_Next_Group', userSet: true}, {active: ['caps'], self: 'caps', opts}), 'caps', 'binding prior');
        eq(ownerOf(set, {value: '<Super>p', userSet: true}, {active: ['caps'], self: 'caps', opts}), null, 'other prior');
        const ov = {kind: 'gsetting', ...MUTTER, type: 's', target: 'Super'};
        eq(ownerOf(ov, {value: '', userSet: true}, {active: ['super'], self: 'super', opts}), 'super', 'overlay-key');
        eq(ownerOf(ov, {value: '', userSet: true}, {active: ['caps'], self: 'super', opts}), null, 'super off');
    }],
    ['owner after key change', () => {
        const a = lrm(SHOT, '<Shift><Super>s');
        eq(ownerOf(a, null, {active: ['screenshot'], self: 'screenshot', opts: {...opts, keys: {screenshot: '<Super>p'}}}), null, 'new key');
        eq(ownerOf(a, null, {active: ['screenshot'], self: 'screenshot', opts}), 'screenshot', 'same key');
    }],
    ['problems', () => {
        eq(problemsOf('caps', world({sources: 1}), opts).problem, 'Needs at least 2 input sources', 'caps sources');
        eq(problemsOf('ctrl-shift', world({sources: 0}), opts).problem, 'Needs at least 2 input sources', 'ctrl-shift sources');
        const cs = problemsOf('ctrl-shift', world({ibusTriggers: ['<Control>Shift_L']}), opts);
        eq(cs.problem, null, 'no problem');
        assert(cs.warning?.includes('<Control>Shift_L') && cs.warning.includes('IBus Preferences'), `warning: ${cs.warning}`);
        const caps = problemsOf('caps', world({ibusTriggers: ['Caps_Lock']}), opts).warning;
        assert(caps?.includes('Caps_Lock') && caps.includes('IBus Preferences'), `caps warning: ${caps}`);
        eq(problemsOf('ctrl-shift', world(), opts), {problem: null, warning: null}, 'live machine');
        eq(problemsOf('caps', world({ibusTriggers: null}), opts), {problem: null, warning: null}, 'no ibus');
        eq(problemsOf('screenshot', world(), {...opts, keys: {screenshot: 's'}}).problem, 'The key needs Ctrl, Alt or Super', 'unusable');
        eq(problemsOf('screenshot', world(), {...opts, keys: {screenshot: null}}).problem, 'Choose a key', 'none');
        eq(problemsOf('screenshot', world(), opts), {problem: null, warning: null}, 'good key');
        eq(problemsOf('super', world({sources: 0}), opts), {problem: null, warning: null}, 'super');
    }],
    ['summarize', () => {
        const entries = [
            {action: xrm('grp:alt_shift_toggle'), prior: {}},
            {action: xadd('grp:caps_toggle'), prior: {}},
            {action: lrm(SHOT, '<Shift><Super>s'), prior: {}},
            {action: {kind: 'gsetting', ...C0, type: 's', target: ''}, prior: {value: '<Super>p'}},
            {action: {kind: 'gsetting', ...MUTTER, type: 's', target: 'Super'}, prior: {value: ''}},
            {action: {kind: 'gsetting', ...ALT_TAB, type: 'i', target: 1}, prior: {value: 2}},
        ];
        eq(summarize(entries), [
            'xkb-options −grp:alt_shift_toggle',
            'xkb-options +grp:caps_toggle',
            'show-screenshot-ui −<Shift><Super>s',
            'custom shortcut custom0 −<Super>p',
            'overlay-key → Super',
            'Alt-Tab Super key mode → 1',
        ], 'lines');
    }],
    ['status entry', () => {
        const base = {problem: null, warning: null, runtimeProblem: null, failures: [], entries: []};
        eq(statusEntry({...base, on: true}), {on: true, state: 'active', reason: '', changed: []}, 'active');
        eq(statusEntry({...base, on: true, warning: 'w'}).state, 'active', 'warning stays active');
        eq(statusEntry({...base, on: true, warning: 'w'}).reason, 'w', 'warning reason');
        eq(statusEntry({...base, on: true, problem: 'p'}), {on: true, state: 'problem', reason: 'p', changed: []}, 'problem');
        eq(statusEntry({...base, on: true, runtimeProblem: 'r'}).state, 'problem', 'runtime problem');
        eq(statusEntry({...base, on: false, problem: 'p'}), {on: false, state: 'off', reason: '', changed: []}, 'off');
        eq(statusEntry({...base, on: false, failures: ['f']}).state, 'problem', 'off with a failed undo');
        eq(statusEntry({...base, on: true, failures: ['a', 'b']}).reason, 'a; b', 'failures');
        eq(statusEntry({...base, on: true, entries: [{action: xadd('grp:caps_toggle'), prior: {}}]}).changed,
            ['xkb-options +grp:caps_toggle'], 'changed');
    }],
    ['status text', () => {
        const active = {on: true, state: 'active', reason: '', changed: []};
        eq(statusText(active, true, 0).kind, 'active', 'active');
        eq(statusText({...active, state: 'problem', reason: 'x'}, true, 0), {kind: 'problem', text: 'Not working: x'}, 'problem');
        eq(statusText({on: false, state: 'off', reason: '', changed: []}, false, 0).kind, 'off', 'off');
        eq(statusText(undefined, false, NO_ANSWER_MS).kind, 'off', 'never ran, switch off');
        eq(statusText({...active, on: false}, true, 0).kind, 'waiting', 'waiting');
        eq(statusText({...active, on: false}, true, NO_ANSWER_MS - 1).kind, 'waiting', 'still waiting');
        const absent = statusText(undefined, true, NO_ANSWER_MS);
        eq(absent.kind, 'absent', 'absent');
        assert(absent.text.startsWith('The shell side is not running'), absent.text);
        eq(statusText(active, false, NO_ANSWER_MS).kind, 'absent', 'switched off, shell did not answer');
        eq(NO_ANSWER_MS, 3000, 'wait');
    }],
];
