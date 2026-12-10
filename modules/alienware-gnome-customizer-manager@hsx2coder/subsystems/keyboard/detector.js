// Keyboard Shortcut: the Unikey-style Ctrl+Shift detector (spec §5.5). Pure:
// the shell turns Clutter events into descriptors with describeEvent() and
// feeds them here; tests feed descriptors directly.
//
// mutter arms the detector when the second modifier of Ctrl+Shift goes down
// (a keybinding on `<Control>Shift_L`…). From then on the next input event
// decides: a Ctrl/Shift release switches, a Ctrl/Shift press, key-state,
// motion or repeat keeps waiting, anything else cancels.

/** Control_L, Control_R, Shift_L, Shift_R */
export const MODIFIER_KEYSYMS = new Set([0xffe3, 0xffe4, 0xffe1, 0xffe2]);

// mutter 50 sends CLUTTER_KEY_STATE (28) after a modifier; older typelibs
// have no name for it
const KEY_STATE_FALLBACK = 28;

/**
 * @typedef {{type: 'press'|'release'|'state'|'motion'|'other', keysym: number|null, repeated: boolean}} EventDesc
 */

/**
 * @param {object|null} ev a Clutter.Event (or a fake with type/get_key_symbol/get_flags)
 * @param {object} C Clutter, or a fake with EventType and EventFlags
 * @returns {EventDesc|null}
 */
export function describeEvent(ev, C) {
    if (!ev)
        return null;
    const t = ev.type();
    const repeated = !!(ev.get_flags() & C.EventFlags.FLAG_REPEATED);
    if (t === C.EventType.KEY_PRESS)
        return {type: 'press', keysym: ev.get_key_symbol(), repeated};
    if (t === C.EventType.KEY_RELEASE)
        return {type: 'release', keysym: ev.get_key_symbol(), repeated};
    if (t === (C.EventType.KEY_STATE ?? KEY_STATE_FALLBACK))
        return {type: 'state', keysym: null, repeated};
    if (t === C.EventType.MOTION)
        return {type: 'motion', keysym: null, repeated};
    return {type: 'other', keysym: null, repeated};
}

export class Detector {
    #armed = false;

    get armed() {
        return this.#armed;
    }

    /**
     * The arming chord was pressed. Only a fresh press arms.
     *
     * @param {EventDesc|null} e
     * @returns {boolean} armed
     */
    arm(e) {
        this.#armed = !!e && e.type === 'press' && !e.repeated;
        return this.#armed;
    }

    /**
     * @param {EventDesc|null} e the next input event
     * @returns {'wait'|'switch'|'cancel'}
     */
    next(e) {
        if (!this.#armed)
            return 'cancel';
        if (e && (e.type === 'state' || e.type === 'motion' || e.repeated))
            return 'wait';
        if (e?.type === 'press' && MODIFIER_KEYSYMS.has(e.keysym))
            return 'wait';
        this.#armed = false;
        if (e?.type === 'release' && MODIFIER_KEYSYMS.has(e.keysym))
            return 'switch';
        return 'cancel';
    }

    reset() {
        this.#armed = false;
    }
}
