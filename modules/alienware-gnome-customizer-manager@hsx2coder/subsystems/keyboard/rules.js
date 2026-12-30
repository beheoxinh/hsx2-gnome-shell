// Keyboard Shortcut: which settings conflict with which option. Pure: no
// imports, so prefs, the shell and bare-gjs tests share it.
//
// The two xkb lists come from xkeyboard-config 2.47; tests/test-keyboard-rules.js
// recomputes them from /usr/share/X11/xkb and fails when they drift.

/** Every GSettings key of the feature, in the GCM schema. */
export const KEYS = Object.freeze({
    caps: 'keyboard-caps-switch',
    ctrlShift: 'keyboard-ctrl-shift-switch',
    arm: 'keyboard-ctrl-shift-arm',
    screenshot: 'keyboard-area-screenshot',
    screenshotKey: 'keyboard-area-screenshot-key',
    superAppGrid: 'keyboard-super-appgrid',
    clipboard: 'keyboard-clipboard-history',
    clipboardKey: 'keyboard-clipboard-history-key',
    taskManager: 'keyboard-task-manager',
    taskManagerKey: 'keyboard-task-manager-key',
    alwaysOnTop: 'keyboard-always-on-top',
    alwaysOnTopKey: 'keyboard-always-on-top-key',
    snapshot: 'keyboard-snapshot',
    status: 'keyboard-status',
});

/** The list key the clipboard history of the topbar module binds. */
export const CLIPBOARD_TOGGLE = Object.freeze({
    schema: 'org.gnome.shell.extensions.clipboard-indicator', dir: 'alienware-topbar@hsx2coder', path: null,
    key: 'toggle-menu',
});
/** The list key mutter binds to always on top. */
export const ALWAYS_ON_TOP = Object.freeze({
    schema: 'org.gnome.desktop.wm.keybindings', dir: null, path: null, key: 'always-on-top',
});
/** The task manager key opens the first of these that is installed. */
export const TASK_MANAGER_APPS = Object.freeze([
    'io.missioncenter.MissionCenter.desktop',
    'net.nokyan.Resources.desktop',
    'org.gnome.SystemMonitor.desktop',
    'gnome-system-monitor.desktop',
]);

/**
 * The options, in the order every pass walks them. A key option (accelKey)
 * has a key the user picks; one with a target adds that key to a list key
 * someone else binds.
 */
export const OPTIONS = Object.freeze([
    Object.freeze({id: 'ctrl-shift', key: KEYS.ctrlShift, title: 'Ctrl+Shift switches input source'}),
    Object.freeze({id: 'caps', key: KEYS.caps, title: 'Caps Lock switches input source'}),
    Object.freeze({id: 'screenshot', key: KEYS.screenshot, title: 'Area screenshot key', accelKey: KEYS.screenshotKey}),
    Object.freeze({id: 'super', key: KEYS.superAppGrid, title: 'Super opens the app grid'}),
    Object.freeze({
        id: 'clipboard', key: KEYS.clipboard, title: 'Clipboard history', accelKey: KEYS.clipboardKey,
        target: CLIPBOARD_TOGGLE,
    }),
    Object.freeze({id: 'task-manager', key: KEYS.taskManager, title: 'Task manager', accelKey: KEYS.taskManagerKey}),
    Object.freeze({
        id: 'always-on-top', key: KEYS.alwaysOnTop, title: 'Keep window on top', accelKey: KEYS.alwaysOnTopKey,
        target: ALWAYS_ON_TOP,
    }),
]);

/** The options that have a key of the user's choice. */
export const KEY_OPTIONS = Object.freeze(OPTIONS.filter(o => o.accelKey));

export const CAPS_TOGGLE = 'grp:caps_toggle';

/** Options that redefine <CAPS> (other than grp:caps_toggle). */
export const CAPS_CONFLICTS = new Set([
    'caps:backspace', 'caps:capslock', 'caps:ctrl_modifier', 'caps:ctrl_shifted_capslock',
    'caps:escape', 'caps:escape_shifted_capslock', 'caps:escape_shifted_compose', 'caps:hyper',
    'caps:menu', 'caps:none', 'caps:numlock', 'caps:return', 'caps:shiftlock', 'caps:super',
    'caps:swapescape',
    'compose:caps', 'compose:caps-altgr',
    'ctrl:grouptoggle_capscontrol', 'ctrl:hyper_capscontrol', 'ctrl:nocaps', 'ctrl:swapcaps',
    'ctrl:swapcaps_and_switch_layout', 'ctrl:swapcaps_hyper',
    'grp:alt_caps_toggle', 'grp:caps_select', 'grp:caps_switch', 'grp:shift_caps_switch',
    'grp:shift_caps_toggle',
    'lv3:caps_switch', 'lv3:caps_switch_capslock_with_ctrl', 'lv3:caps_switch_latch',
    'lv5:caps_switch',
]);

/** Options that put a group switch on Ctrl or Shift without a third key. */
export const CTRL_SHIFT_CONFLICTS = new Set([
    'grp:ctrl_shift_toggle', 'grp:ctrl_shift_toggle_bidir', 'grp:lctrl_lshift_toggle',
    'grp:ctrls_toggle',
    'grp:lctrl_toggle', 'grp:rctrl_toggle', 'grp:lshift_toggle', 'grp:rshift_toggle',
    'grp:ctrl_select', 'grp:lctrl_rctrl_switch', 'grp:rctrl_switch',
    'ctrl:grouptoggle_capscontrol', 'ctrl:swapcaps_and_switch_layout',
]);

/** Default of keyboard-ctrl-shift-arm (a test checks the schema agrees). */
export const ARM_DEFAULT = Object.freeze([
    '<Control>Shift_L', '<Control>Shift_R', '<Shift>Control_L', '<Shift>Control_R',
]);

const MODIFIERS = {
    shift: 'Shift',
    control: 'Control', ctrl: 'Control', primary: 'Control',
    alt: 'Alt', mod1: 'Alt',
    super: 'Super', mod4: 'Super',
    hyper: 'Hyper',
    meta: 'Meta',
};
const MODIFIER_ORDER = ['Shift', 'Control', 'Alt', 'Super', 'Hyper', 'Meta'];

const ACCEL = /^((?:<[A-Za-z0-9]+>)*)([A-Za-z0-9_]+)$/;

// keys that only modify, or that the Caps/Ctrl+Shift options themselves use
const NOT_A_SHORTCUT_KEY = new Set([
    'Shift_L', 'Shift_R', 'Control_L', 'Control_R', 'Alt_L', 'Alt_R', 'Super_L', 'Super_R',
    'Meta_L', 'Meta_R', 'Hyper_L', 'Hyper_R', 'Caps_Lock', 'ISO_Next_Group', 'ISO_Level3_Shift',
]);
const ALONE_OK = /^(Print|F([1-9]|1[0-9]|2[0-4]))$/;

function parse(text) {
    if (typeof text !== 'string' || text === 'disabled')
        return null;
    const m = ACCEL.exec(text);
    if (!m)
        return null;
    const mods = new Set();
    for (const [, name] of m[1].matchAll(/<([A-Za-z0-9]+)>/g)) {
        const mod = MODIFIERS[name.toLowerCase()];
        if (!mod)
            return null;
        mods.add(mod);
    }
    const key = m[2].length === 1 ? m[2].toLowerCase() : m[2];
    return {mods, key};
}

/**
 * One spelling per accelerator: modifier aliases merged, modifiers in a fixed
 * order, a single letter lower-cased. Not an accelerator → null.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function normalizeAccel(text) {
    const p = parse(text);
    if (!p)
        return null;
    return MODIFIER_ORDER.filter(m => p.mods.has(m)).map(m => `<${m}>`).join('') + p.key;
}

/** @returns {string|null} the key part of an accelerator */
export function accelKeysym(text) {
    return parse(text)?.key ?? null;
}

/**
 * True for a non-empty list in which every element is an accelerator with at
 * least one modifier: how a suite `as` key is recognised as a keybinding.
 *
 * @param {string[]} list
 */
export function isAcceleratorList(list) {
    return Array.isArray(list) && list.length > 0 &&
        list.every(e => /^(<[A-Za-z0-9_]+>)+[A-Za-z0-9_]+$/.test(e) && parse(e) !== null);
}

/**
 * A key that may open the area screenshot without eating typing: it has
 * Ctrl, Alt or Super, or it is Print or F1–F24.
 *
 * @param {string} text
 */
export function isUsableShortcut(text) {
    const p = parse(text);
    if (!p || NOT_A_SHORTCUT_KEY.has(p.key))
        return false;
    return p.mods.has('Control') || p.mods.has('Alt') || p.mods.has('Super') || ALONE_OK.test(p.key);
}

/**
 * @param {string|null} accel
 * @returns {string|null} why a key option cannot use this key
 */
export function keyProblem(accel) {
    if (!accel)
        return 'Choose a key';
    return isUsableShortcut(accel) ? null : 'The key needs Ctrl, Alt or Super';
}

/**
 * @param {(key: string) => string[]} getStrv reads a GCM key
 * @returns {{arm: string[], keys: Object<string, string|null>}} what the rules need
 */
export function optsFrom(getStrv) {
    return {
        arm: getStrv(KEYS.arm),
        keys: Object.fromEntries(KEY_OPTIONS.map(o => [o.id, getStrv(o.accelKey)[0] ?? null])),
    };
}

/**
 * @param {string} id a key option
 * @param {Object<string, string|null>} keys the key of each key option
 * @param {string[]} ids the options to compare with
 * @returns {string|null} the first of `ids` (not `id`) that has the same key
 */
export function sameKeyAs(id, keys, ids) {
    const mine = normalizeAccel(keys[id] ?? '');
    if (!mine)
        return null;
    return ids.find(other => other !== id && normalizeAccel(keys[other] ?? '') === mine) ?? null;
}

/**
 * @param {string} id option id
 * @param {string} option one element of xkb-options
 * @returns {boolean} the option must not be in xkb-options while `id` is on
 */
export function xkbForbids(id, option) {
    if (id === 'caps')
        return CAPS_CONFLICTS.has(option) || (option.startsWith('grp:') && option !== CAPS_TOGGLE);
    if (id === 'ctrl-shift')
        return CTRL_SHIFT_CONFLICTS.has(option);
    return false;
}

/** @returns {string[]} xkb options that must be present while `id` is on */
export function xkbRequires(id) {
    return id === 'caps' ? [CAPS_TOGGLE] : [];
}

/**
 * @param {string} id option id
 * @param {string} accel one accelerator of some keybinding
 * @param {{arm: string[], keys: Object<string, string|null>}} opts
 * @returns {boolean} the accelerator must be removed while `id` is on
 */
export function bindingForbids(id, accel, opts) {
    const norm = normalizeAccel(accel);
    if (!norm)
        return false;
    if (id === 'caps') {
        const key = accelKeysym(accel);
        return key === 'Caps_Lock' || key === 'ISO_Next_Group';
    }
    if (id === 'ctrl-shift')
        return (opts.arm ?? []).some(a => normalizeAccel(a) === norm);
    const mine = opts.keys?.[id];
    return KEY_OPTIONS.some(o => o.id === id) && !!mine && normalizeAccel(mine) === norm;
}
