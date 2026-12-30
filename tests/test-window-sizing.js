// Window Sizing: where a window goes when it is resized from its center, and the schema behind the page.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-advanced-alt-tab@hsx2coder';
const {KEY_NAMES, MODES, SPEED, boostStep, centeredPosition, grabOpKinds} =
    await import(`file://${GLib.get_current_dir()}/${DIR}/src/windowSizing/resizeGeometry.js`);

const schema = Gio.SettingsSchemaSource
    .new_from_directory(`${DIR}/schemas`, Gio.SettingsSchemaSource.get_default(), false)
    .lookup('org.gnome.shell.extensions.window-sizing', false);
const defaultOf = key => schema.get_key(key).get_default_value().deepUnpack();

const AREA = {x: 0, y: 28, width: 1920, height: 1172};
const START = {x: 500, y: 300, width: 900, height: 600};

// the values of Meta.GrabOp in the typelib of Mutter 50
const OP = {
    NONE: 0, WINDOW_BASE: 1, MOVING: 1, MOVING_UNCONSTRAINED: 0x401,
    RESIZING_NW: 0x9001, RESIZING_N: 0x8001, RESIZING_NE: 0xa001, RESIZING_E: 0x2001,
    RESIZING_SW: 0x5001, RESIZING_S: 0x4001, RESIZING_SE: 0x6001, RESIZING_W: 0x1001,
    KEYBOARD_MOVING: 0x101, KEYBOARD_RESIZING_UNKNOWN: 0x301,
    KEYBOARD_RESIZING_NW: 0x9101, KEYBOARD_RESIZING_N: 0x8101, KEYBOARD_RESIZING_NE: 0xa101,
    KEYBOARD_RESIZING_E: 0x2101, KEYBOARD_RESIZING_SW: 0x5101, KEYBOARD_RESIZING_S: 0x4101,
    KEYBOARD_RESIZING_SE: 0x6101, KEYBOARD_RESIZING_W: 0x1101,
};

export function run({assert, assertEqual}) {
    const at = (size, start = START, area = AREA) => centeredPosition(start, size, area);
    return [
        ['a window that grows keeps its middle: both sides move by half', () => {
            const {x, y} = at({width: 1000, height: 700});
            assertEqual(x, 450);
            assertEqual(y, 250);
        }],
        ['a window that shrinks keeps its middle too', () => {
            const {x, y} = at({width: 700, height: 500});
            assertEqual(x, 600);
            assertEqual(y, 350);
        }],
        ['an axis that did not change stays where it was', () => {
            const {x, y} = at({width: 1100, height: 600});
            assertEqual(x, 400);
            assertEqual(y, 300);
        }],
        ['an odd change lands on a whole pixel, within one of the exact middle', () => {
            const {x} = at({width: 901, height: 600});
            assertEqual(x, Math.round(x));
            assert(Math.abs((x + 901 / 2) - (500 + 900 / 2)) <= 1, `middle at ${x + 901 / 2}`);
        }],
        ['the screen is not left: growing at an edge pushes the window back in', () => {
            const near = {x: 10, y: 40, width: 400, height: 300};
            const {x, y} = at({width: 600, height: 500}, near);
            assertEqual(x, 0);
            assertEqual(y, 28);
            const far = {x: 1500, y: 800, width: 400, height: 380};
            const to = at({width: 600, height: 500}, far);
            assertEqual(to.x, 1320);
            assertEqual(to.y, 700);
        }],
        ['a window larger than the screen shows its start', () => {
            const {x, y} = at({width: 2400, height: 1500});
            assertEqual(x, AREA.x);
            assertEqual(y, AREA.y);
        }],
        ['the work area does not have to start at 0', () => {
            const area = {x: 1920, y: 0, width: 1280, height: 1024};
            const {x} = at({width: 1000, height: 600}, {x: 1930, y: 100, width: 600, height: 600}, area);
            assertEqual(x, 1930 - 200 < 1920 ? 1920 : 1730);
        }],
        ['the schema has both keys, with defaults the page offers', () => {
            assert(schema.has_key('resize-center') && schema.has_key('resize-center-key'));
            assert(MODES.includes(defaultOf('resize-center')), 'default mode is not offered');
            assert(KEY_NAMES.includes(defaultOf('resize-center-key')), 'default key is not offered');
            // off by default: GNOME behaves as it always did until it is asked to
            assertEqual(defaultOf('resize-center'), 'off');
        }],
        ['the speed range of the page is the range of the schema, and 100 is GNOME', () => {
            const [lo, hi] = [schema.get_key('resize-speed').get_range().deepUnpack()[1].deepUnpack()]
                .flatMap(r => r.deepUnpack ? r.deepUnpack() : r);
            assertEqual(SPEED.min, lo);
            assertEqual(SPEED.max, hi);
            assertEqual(defaultOf('resize-speed'), SPEED.normal);
            assertEqual(SPEED.normal, 100);
            assert(SPEED.min < SPEED.normal && SPEED.normal < SPEED.max, 'range does not contain GNOME speed');
        }],
        ['every named resize op is a resize, no move is', () => {
            const {isResize} = grabOpKinds(OP);
            for (const [name, op] of Object.entries(OP))
                assertEqual(isResize(op), /RESIZING_/.test(name), name);
        }],
        ['a resize with a modifier and the right button (op 0x6401, "unconstrained") is a resize', () => {
            const {isResize, isKeyboard} = grabOpKinds(OP);
            // Super + right button on the south-east quarter of a window, as measured in the headless shell
            assert(isResize(OP.RESIZING_SE | 0x400), 'SE | unconstrained');
            assert(isResize(OP.RESIZING_NW | 0x400), 'NW | unconstrained');
            assert(!isKeyboard(OP.RESIZING_SE | 0x400), 'it is a pointer resize');
            assert(!isResize(OP.MOVING_UNCONSTRAINED), 'unconstrained move');
        }],
        ['Alt+F8 begins as op 0x701: a keyboard resize that is still of no edge', () => {
            const {isResize, isKeyboard} = grabOpKinds(OP);
            assert(isResize(0x701), 'a resize');
            assert(isKeyboard(0x701), 'with the keyboard');
            assert(!isResize(OP.KEYBOARD_MOVING | 0x400), 'a keyboard move is not');
        }],
        ['only the keyboard ops are keyboard ops', () => {
            const {isKeyboard} = grabOpKinds(OP);
            for (const [name, op] of Object.entries(OP))
                assertEqual(isKeyboard(op), /KEYBOARD_/.test(name), name);
        }],
        ['Shift is not offered: Mutter snaps the dragged edge with it', () => {
            assert(!KEY_NAMES.includes('shift'), 'shift is offered');
        }],
        ['pointer speed: a step adds (factor - 1) times the move, from the pointer to its expected place', () => {
            const bounds = {x: 0, y: 0, width: 1920, height: 1200};
            const s = boostStep([110, 50], {last: [100, 50], sent: null}, 1, bounds);
            assertEqual(s.ex, 10); assertEqual(s.ey, 0);
            assertEqual(JSON.stringify(s.state), JSON.stringify({last: [120, 50], sent: [110, 50]}));
            const slow = boostStep([110, 50], {last: [100, 50], sent: null}, -0.5, bounds);
            assertEqual(slow.ex, -5);
            const diag = boostStep([108, 66], {last: [100, 60], sent: null}, 2, bounds);
            assertEqual(diag.ex, 16); assertEqual(diag.ey, 12);
        }],
        ['pointer speed: no move, no step; the state is kept', () => {
            const bounds = {x: 0, y: 0, width: 1920, height: 1200};
            const s = boostStep([120, 50], {last: [120, 50], sent: [110, 50]}, 1, bounds);
            assertEqual(s.ex, 0); assertEqual(s.ey, 0);
            assertEqual(s.state.sent, null);
            assertEqual(JSON.stringify(s.state.last), '[120,50]');
        }],
        ['pointer speed: a second update before the move was handled waits instead of undoing it', () => {
            const bounds = {x: 0, y: 0, width: 1920, height: 1200};
            // the poll sent +10 from 110; the pointer is still on 110: a second frame clock ran
            const state = {last: [120, 50], sent: [110, 50]};
            assertEqual(boostStep([110, 50], state, 1, bounds), null);
            // the move arrived, and the user went on: the step is again relative to what was expected
            const next = boostStep([130, 50], state, 1, bounds);
            assertEqual(next.ex, 10);
        }],
        ['pointer speed: not past the monitor the pointer is on', () => {
            const bounds = {x: 1280, y: 0, width: 1280, height: 800};
            const s = boostStep([2550, 400], {last: [2540, 400], sent: null}, 2, bounds);
            assertEqual(s.ex, 9);
            const back = boostStep([1285, 400], {last: [1295, 400], sent: null}, 2, bounds);
            assertEqual(back.ex, -5);
            const top = boostStep([500, 3], {last: [500, 13], sent: null}, 2, {x: 0, y: 0, width: 1000, height: 800});
            assertEqual(top.ey, -3);
        }],
        ['pointer speed: nothing sent when the clamp leaves nothing to add, and nothing then waits', () => {
            const bounds = {x: 0, y: 0, width: 1000, height: 800};
            const s = boostStep([999, 400], {last: [989, 400], sent: null}, 2, bounds);
            assertEqual(s.ex, 0);
            assertEqual(s.state.sent, null);
        }],
        ['no mode or key is offered twice', () => {
            assertEqual(new Set(MODES).size, MODES.length);
            assertEqual(new Set(KEY_NAMES).size, KEY_NAMES.length);
        }],
    ];
}
