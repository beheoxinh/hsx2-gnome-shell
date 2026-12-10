// Keyboard Shortcut: what each option changes, who still needs an undo entry,
// and the status (spec §5.3, §5.5). Pure: the shell reads the settings into a
// `world` and the ledger (ledger.js) carries out the actions.

import {
    OPTIONS, bindingForbids, isUsableShortcut, xkbForbids, xkbRequires,
} from './rules.js';

export const XKB = Object.freeze({schema: 'org.gnome.desktop.input-sources', dir: null, path: null, key: 'xkb-options'});
export const MUTTER = Object.freeze({schema: 'org.gnome.mutter', dir: null, path: null, key: 'overlay-key'});
export const ALT_TAB = Object.freeze({
    schema: 'org.gnome.shell.extensions.advanced-alt-tab-window-switcher',
    dir: 'alienware-advanced-alt-tab@hsx2coder', path: null, key: 'super-key-mode',
});

/** prefs shows "not running" when the shell has not followed a switch this long */
export const NO_ANSWER_MS = 3000;

const SOURCES_PROBLEM = 'Needs at least 2 input sources';

/**
 * @typedef {{schema: string, dir: string|null, path: string|null, key: string, type: 'as'|'s'}} BindingRef
 * @typedef {{
 *   xkbOptions: string[], sources: number, ibusTriggers: string[]|null,
 *   bindings: {ref: BindingRef, value: string[]|string}[],
 *   overlayKey: string|null, superKeyMode: number|null,
 * }} World  overlayKey null: not repaired in this pass; superKeyMode null: no Alt-Tab
 * @typedef {{arm: string[], screenshotKey: string|null}} Opts
 */

const where = r => ({schema: r.schema, dir: r.dir ?? null, path: r.path ?? null});
const isAt = (action, place) => action.schema === place.schema && action.key === place.key;

// the screenshot option clears nothing while its key is unusable
function bindingOpts(id, opts) {
    return id === 'screenshot' && !isUsableShortcut(opts.screenshotKey ?? '') ? null : opts;
}

/**
 * @param {string} id option id
 * @param {World} world
 * @param {Opts} opts
 * @returns {object[]} ledger actions, one element or one key each
 */
export function planConflicts(id, world, opts) {
    const actions = [];
    if (id === 'super') {
        // '' is an Alt-Tab crash leftover, not a value to give back: the
        // undo resets the key to its default
        if (world.overlayKey === '')
            actions.push({kind: 'gsetting', ...MUTTER, type: 's', target: 'Super', restore: 'default'});
        if (world.superKeyMode !== null && world.superKeyMode !== undefined && world.superKeyMode !== 1)
            actions.push({kind: 'gsetting', ...ALT_TAB, type: 'i', target: 1});
        return actions;
    }
    for (const option of world.xkbOptions) {
        if (xkbForbids(id, option))
            actions.push({kind: 'gsetting-list', ...XKB, remove: [option], add: []});
    }
    for (const option of xkbRequires(id)) {
        if (!world.xkbOptions.includes(option))
            actions.push({kind: 'gsetting-list', ...XKB, remove: [], add: [option]});
    }
    const o = bindingOpts(id, opts);
    if (!o)
        return actions;
    for (const {ref, value} of world.bindings) {
        if (ref.type === 's') {
            if (typeof value === 'string' && bindingForbids(id, value, o))
                actions.push({kind: 'gsetting', ...where(ref), key: ref.key, type: 's', target: ''});
            continue;
        }
        for (const accel of Array.isArray(value) ? value : []) {
            if (bindingForbids(id, accel, o))
                actions.push({kind: 'gsetting-list', ...where(ref), key: ref.key, remove: [accel], add: []});
        }
    }
    return actions;
}

// does option `id` still need this entry's change?
function needs(id, action, prior, opts) {
    if (isAt(action, MUTTER) || isAt(action, ALT_TAB))
        return id === 'super';
    if (action.kind === 'gsetting-list' && isAt(action, XKB)) {
        return (action.remove ?? []).some(e => xkbForbids(id, e)) ||
            (action.add ?? []).some(e => xkbRequires(id).includes(e));
    }
    const o = bindingOpts(id, opts);
    if (!o)
        return false;
    if (action.kind === 'gsetting-list')
        return (action.remove ?? []).some(e => bindingForbids(id, e, o));
    if (action.kind === 'gsetting' && action.type === 's')
        return typeof prior?.value === 'string' && bindingForbids(id, prior.value, o);
    return false;
}

/**
 * The option that keeps an undo entry: `self` while it is active and still
 * needs it, else the first other active option that needs it, else null (the
 * change goes back).
 *
 * @param {object} action
 * @param {object} prior
 * @param {{active: string[], self: string, opts: Opts}} ctx
 * @returns {string|null}
 */
export function ownerOf(action, prior, {active, self, opts}) {
    const order = [self, ...OPTIONS.map(o => o.id).filter(id => id !== self)];
    for (const id of order) {
        if (active.includes(id) && needs(id, action, prior, opts))
            return id;
    }
    return null;
}

/**
 * @param {string} id option id
 * @param {World} world
 * @param {Opts} opts
 * @returns {{problem: string|null, warning: string|null}}
 */
export function problemsOf(id, world, opts) {
    if (id === 'screenshot') {
        if (!opts.screenshotKey)
            return {problem: 'Choose a key', warning: null};
        if (!isUsableShortcut(opts.screenshotKey))
            return {problem: 'The key needs Ctrl, Alt or Super', warning: null};
        return {problem: null, warning: null};
    }
    if (id !== 'caps' && id !== 'ctrl-shift')
        return {problem: null, warning: null};
    const problem = world.sources < 2 ? SOURCES_PROBLEM : null;
    const trigger = (world.ibusTriggers ?? []).find(t => bindingForbids(id, t, opts));
    const warning = trigger
        ? `IBus also switches on ${trigger}: remove it in IBus Preferences, Keyboard Shortcuts`
        : null;
    return {problem, warning};
}

const MINUS = '−';
const ARROW = '→';

function line({action, prior}) {
    if (action.kind === 'gsetting-list') {
        return [...(action.remove ?? []).map(e => `${action.key} ${MINUS}${e}`),
            ...(action.add ?? []).map(e => `${action.key} +${e}`)].join(', ');
    }
    if (isAt(action, MUTTER))
        return `overlay-key ${ARROW} ${action.target}`;
    if (isAt(action, ALT_TAB))
        return `Alt-Tab Super key mode ${ARROW} ${action.target}`;
    if (action.path && action.key === 'binding') {
        const name = action.path.split('/').filter(Boolean).pop();
        return `custom shortcut ${name} ${MINUS}${prior?.value ?? ''}`;
    }
    return `${action.key} ${ARROW} ${JSON.stringify(action.target)}`;
}

/** @returns {string[]} one readable line per undo entry */
export function summarize(entries) {
    return entries.map(line);
}

/**
 * @param {object} p
 * @param {boolean} p.on the switch value this pass acted on
 * @param {string|null} p.problem
 * @param {string|null} p.warning
 * @param {string|null} p.runtimeProblem
 * @param {string[]} p.failures
 * @param {object[]} p.entries the option's undo entries after the pass
 * @returns {{on: boolean, state: 'active'|'problem'|'off', reason: string, changed: string[]}}
 */
export function statusEntry({on, problem, warning, runtimeProblem, failures, entries}) {
    const failed = failures.join('; ');
    let state, reason;
    if (!on) {
        state = failed ? 'problem' : 'off';
        reason = failed;
    } else {
        state = failed || problem || runtimeProblem ? 'problem' : 'active';
        reason = problem || runtimeProblem || failed || warning || '';
    }
    return {on, state, reason, changed: summarize(entries)};
}

/**
 * What a prefs status row says.
 *
 * @param {object|undefined} entry the option in keyboard-status
 * @param {boolean} switchOn the switch in prefs
 * @param {number} waitedMs how long the switch and the status have disagreed
 * @returns {{kind: 'active'|'problem'|'off'|'waiting'|'absent', text: string}}
 */
export function statusText(entry, switchOn, waitedMs) {
    if (!switchOn && !entry?.on) {
        if (entry?.state === 'problem')
            return {kind: 'problem', text: `Not working: ${entry.reason}`};
        return {kind: 'off', text: 'Off'};
    }
    if (entry?.on !== switchOn) {
        if (waitedMs >= NO_ANSWER_MS) {
            return {
                kind: 'absent',
                text: 'The shell side is not running: log out and back in, or turn the suite on',
            };
        }
        return {kind: 'waiting', text: 'Waiting for the shell…'};
    }
    if (entry.state === 'problem')
        return {kind: 'problem', text: `Not working: ${entry.reason}`};
    if (entry.state === 'off')
        return {kind: 'off', text: 'Off'};
    return {kind: 'active', text: entry.reason ? `Active. ${entry.reason}` : 'Active'};
}
