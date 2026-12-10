// Keyboard Shortcut: the Unikey-style Ctrl+Shift state machine. Cases 1-11 are
// the spike table of the design (spec §4.1); mutter arms the detector on the
// second modifier press, so each case starts there.
import {Detector, MODIFIER_KEYSYMS, describeEvent}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/detector.js';

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const Shift_L = 0xffe1, Shift_R = 0xffe2, Control_L = 0xffe3, Control_R = 0xffe4;
const Caps_Lock = 0xffe5, c = 0x63;

const P = keysym => ({type: 'press', keysym, repeated: false});
const R = keysym => ({type: 'release', keysym, repeated: false});
const rep = e => ({...e, repeated: true});
const S = {type: 'state', keysym: null, repeated: false};
const MOT = {type: 'motion', keysym: null, repeated: false};
const OTHER = {type: 'other', keysym: null, repeated: false};

function run(steps) {
    const d = new Detector();
    return steps.map(([fn, e]) => d[fn](e));
}

// a fake Clutter with only what describeEvent reads
const C = {
    EventType: {KEY_PRESS: 1, KEY_RELEASE: 2, MOTION: 3, BUTTON_PRESS: 4, SCROLL: 5},
    EventFlags: {FLAG_REPEATED: 8},
};
const ev = (type, sym = 0, flags = 0) => ({type: () => type, get_key_symbol: () => sym, get_flags: () => flags});

export default [
    ['modifier keysyms', () => {
        eq([...MODIFIER_KEYSYMS].sort(), [Shift_L, Shift_R, Control_L, Control_R].sort(), 'set');
    }],
    ['1 ctrl, shift', () => eq(run([['arm', P(Shift_L)], ['next', S], ['next', R(Shift_L)]]),
        [true, 'wait', 'switch'], 'switch on release')],
    ['2 ctrl, shift, C', () => eq(run([['arm', P(Shift_L)], ['next', P(c)], ['next', R(Shift_L)]]),
        [true, 'cancel', 'cancel'], 'third key cancels')],
    ['3 shift, ctrl', () => eq(run([['arm', P(Control_L)], ['next', R(Control_L)]]),
        [true, 'switch'], 'other order')],
    ['4 right shift', () => eq(run([['arm', P(Shift_R)], ['next', R(Control_L)]]),
        [true, 'switch'], 'right shift')],
    ['5 hold', () => eq(run([['arm', P(Shift_L)], ['next', rep(P(Shift_L))], ['next', S], ['next', R(Shift_L)]]),
        [true, 'wait', 'wait', 'switch'], 'held keys')],
    ['6 motion', () => eq(run([['arm', P(Shift_L)], ['next', MOT], ['next', R(Control_L)]]),
        [true, 'wait', 'switch'], 'pointer motion ignored')],
    ['7 caps', () => {
        const d = new Detector();
        eq(d.next(P(Caps_Lock)), 'cancel', 'idle caps');
        eq(d.armed, false, 'not armed');
    }],
    ['8 shift+caps', () => {
        const d = new Detector();
        eq([d.next(P(Shift_L)), d.next(P(Caps_Lock)), d.next(R(Caps_Lock))], ['cancel', 'cancel', 'cancel'], 'idle');
        eq(d.armed, false, 'not armed');
    }],
    ['9 ctrl only', () => eq(run([['next', P(Control_L)], ['next', R(Control_L)]]),
        ['cancel', 'cancel'], 'never armed')],
    ['10 ctrl+alt+shift', () => eq(run([['next', R(Shift_L)]]), ['cancel'], 'mutter never arms it')],
    ['11 repeat does not arm', () => {
        const d = new Detector();
        eq(d.arm(rep(P(Shift_L))), false, 'repeat');
        eq(d.armed, false, 'not armed');
    }],
    ['button between', () => eq(run([['arm', P(Shift_L)], ['next', OTHER], ['next', R(Shift_L)]]),
        [true, 'cancel', 'cancel'], 'button cancels')],
    ['scroll between', () => eq(run([['arm', P(Control_L)], ['next', S], ['next', OTHER], ['next', R(Control_L)]]),
        [true, 'wait', 'cancel', 'cancel'], 'scroll cancels')],
    ['null event', () => eq(run([['arm', P(Shift_L)], ['next', null], ['next', R(Shift_L)]]),
        [true, 'cancel', 'cancel'], 'null cancels')],
    ['disarmed after switch', () => {
        const d = new Detector();
        d.arm(P(Shift_L));
        eq(d.next(R(Shift_L)), 'switch', 'switch');
        eq(d.armed, false, 'not armed');
        eq(d.next(R(Control_L)), 'cancel', 'second release does nothing');
    }],
    ['arm null', () => eq(new Detector().arm(null), false, 'null')],
    ['reset', () => {
        const d = new Detector();
        d.arm(P(Shift_L));
        d.reset();
        eq(d.armed, false, 'reset');
    }],
    ['describe press and release', () => {
        eq(describeEvent(ev(1, Shift_L), C), {type: 'press', keysym: Shift_L, repeated: false}, 'press');
        eq(describeEvent(ev(2, Control_R), C), {type: 'release', keysym: Control_R, repeated: false}, 'release');
        eq(describeEvent(ev(1, Shift_L, 8), C).repeated, true, 'repeated flag');
    }],
    ['describe key state without the constant', () => {
        eq(describeEvent(ev(28), C), {type: 'state', keysym: null, repeated: false}, 'type 28');
        eq(describeEvent(ev(29), {...C, EventType: {...C.EventType, KEY_STATE: 29}}).type, 'state', 'named constant');
    }],
    ['describe others', () => {
        eq(describeEvent(ev(3), C).type, 'motion', 'motion');
        eq(describeEvent(ev(4), C).type, 'other', 'button');
        eq(describeEvent(ev(5), C).type, 'other', 'scroll');
        eq(describeEvent(null, C), null, 'null');
    }],
];
