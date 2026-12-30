// Window Sizing: where a window goes when it is resized from its center, and the schema behind the page.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-advanced-alt-tab@hsx2coder';
const {KEY_NAMES, MODES, SPEED, centeredPosition} =
    await import(`file://${GLib.get_current_dir()}/${DIR}/src/windowSizing/resizeGeometry.js`);

const schema = Gio.SettingsSchemaSource
    .new_from_directory(`${DIR}/schemas`, Gio.SettingsSchemaSource.get_default(), false)
    .lookup('org.gnome.shell.extensions.window-sizing', false);
const defaultOf = key => schema.get_key(key).get_default_value().deepUnpack();

const AREA = {x: 0, y: 28, width: 1920, height: 1172};
const START = {x: 500, y: 300, width: 900, height: 600};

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
        ['no mode or key is offered twice', () => {
            assertEqual(new Set(MODES).size, MODES.length);
            assertEqual(new Set(KEY_NAMES).size, KEY_NAMES.length);
        }],
    ];
}
