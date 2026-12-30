// Unit tests only: plain DisplayConfig tuples; no D-Bus connection or monitor changes.
import {captureExtend, planLayout} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/layout.js';

const spec = (connector, builtin = false) => [connector, builtin ? 'BOE' : 'AOC', 'Panel', connector];
const mode = (id, w, h, hz, scales, current = false, preferred = false) =>
    [id, w, h, hz, scales[0], scales, {'is-current': current, 'is-preferred': preferred}];
export function displayFixture() {
    const internal = spec('eDP-1', true);
    const external = spec('HDMI-1');
    return [7, [
        [external, [mode('1080-60', 1920, 1080, 60, [1, 4 / 3], true, true)],
            {'is-builtin': false, 'color-mode': 2, 'rgb-range': 1}],
        [internal, [mode('native-240', 2560, 1600, 240, [1, 4 / 3, 2], true, true),
            mode('1080-240', 1920, 1080, 240, [1, 4 / 3]),
            mode('1080-60', 1920, 1080, 60, [1, 4 / 3])],
            {'is-builtin': true, 'is-underscanning': false, 'color-mode': 0, 'rgb-range': 1}],
    ], [[1920, 0, 4 / 3, 0, true, [internal], {}], [0, 0, 1, 0, false, [external], {}]],
    {'layout-mode': 1, 'supports-changing-layout-mode': true}];
}
function mirrored(state) {
    const copy = JSON.parse(JSON.stringify(state));
    for (const monitor of copy[1]) {
        for (const m of monitor[1])
            m[6]['is-current'] = m[0] === (monitor[2]['is-builtin'] ? '1080-240' : '1080-60');
    }
    copy[2] = [[0, 0, 4 / 3, 0, true, [copy[1][1][0], copy[1][0][0]], {}]];
    return copy;
}
export function run({assert, assertEqual}) {
    const equal = (a, b) => assertEqual(JSON.stringify(a), JSON.stringify(b));
    const rejects = fn => {
        let error;
        try { fn(); } catch (e) { error = e; }
        assert(error instanceof Error, 'must reject unsupported configuration');
    };
    return [
        ['unit: Mirror keeps builtin primary first and its fractional scale, not external defaults', () => {
            const s = displayFixture();
            const plan = planLayout('mirror', s, captureExtend(s));
            assertEqual(plan.logicals.length, 1);
            equal(plan.logicals[0].slice(0, 5), [0, 0, 4 / 3, 0, true]);
            equal(plan.logicals[0][5].map(m => m.slice(0, 2)),
                [['eDP-1', '1080-240'], ['HDMI-1', '1080-60']]);
            assertEqual(plan.logicals[0][5][1][2]['color-mode'], 2);
            assertEqual(plan.logicals[0][5][0][2].underscanning, false);
            assertEqual(plan.properties['layout-mode'], 1);
        }],
        ['unit: Extend snapshot restores positions, primary, scale, transform and native refresh after Mirror', () => {
            const s = displayFixture();
            s[2][0][3] = 2;
            const saved = JSON.parse(JSON.stringify(captureExtend(s)));
            const plan = planLayout('extend', mirrored(s), saved);
            equal(plan.logicals.map(l => l.slice(0, 5)), s[2].map(l => l.slice(0, 5)));
            equal(plan.logicals.map(l => l[5][0].slice(0, 2)),
                [['eDP-1', 'native-240'], ['HDMI-1', '1080-60']]);
            equal(saved, captureExtend(s));
        }],
        ['unit: Mirror and partial external-only layouts never replace the full Extend snapshot', () => {
            assertEqual(captureExtend(mirrored(displayFixture())), null);
            const s = displayFixture();
            s[2] = [s[2][1]];
            assertEqual(captureExtend(s), null);
        }],
        ['unit: single-output choices recover saved native scale and resolution and normalize origin', () => {
            const s = displayFixture();
            const profile = captureExtend(s);
            for (const [id, connector, resolution, scale] of [
                ['builtin', 'eDP-1', 'native-240', 4 / 3],
                ['external', 'HDMI-1', '1080-60', 1],
            ]) {
                const l = planLayout(id, mirrored(s), profile).logicals[0];
                equal(l.slice(0, 5), [0, 0, scale, 0, true]);
                equal(l[5][0].slice(0, 2), [connector, resolution]);
            }
        }],
        ['unit: external main remains main in Mirror regardless of enumeration order', () => {
            const s = displayFixture();
            s[2][0][4] = false; s[2][1][4] = true;
            const l = planLayout('mirror', s, captureExtend(s)).logicals[0];
            assertEqual(l[5][0][0], 'HDMI-1');
            assertEqual(l[2], 1);
        }],
        ['unit: Mirror chooses the nearest supported shared scale when original scale is unavailable', () => {
            const s = displayFixture();
            s[1][0][1][0][5] = [1, 2];
            assertEqual(planLayout('mirror', s).logicals[0][2], 1);
        }],
        ['unit: incompatible resolutions or scales fail without an arbitrary native fallback', () => {
            const s = displayFixture();
            s[1][0][1][0][1] = 1024;
            rejects(() => planLayout('mirror', s));
            const t = displayFixture();
            t[1][0][1][0][5] = [1.5];
            rejects(() => planLayout('mirror', t));
        }],
        ['unit: corrupt, foreign or outdated saved profiles cannot apply stale connectors or modes', () => {
            const s = displayFixture();
            const profile = captureExtend(s);
            for (const invalid of [null, {}, {version: 99}, {...profile, logicals: null}])
                assertEqual(planLayout('extend', mirrored(s), invalid).logicals.length, 2);
            const changed = mirrored(s);
            changed[1][1][0][3] = 'different-panel';
            const p = planLayout('extend', changed, profile);
            assertEqual(p.logicals.length, 2);
            changed[1][1][1] = [changed[1][1][1][1]];
            assertEqual(planLayout('extend', changed, profile).logicals[0][5][0][1], '1080-240');
        }],
        ['unit: hotplug rebuilds Extend safely instead of applying a profile for a different setup', () => {
            const s = displayFixture();
            const profile = captureExtend(s);
            const third = spec('DP-2');
            s[1].push([third, [mode('720', 1280, 720, 60, [1], false, true)], {}]);
            const p = planLayout('extend', s, profile);
            assertEqual(p.logicals.length, 3);
            assertEqual(p.logicals.filter(l => l[4]).length, 1);
            assertEqual(new Set(p.logicals.map(l => `${l[0]},${l[1]}`)).size, 3);
        }],
        ['unit: disconnected or leased outputs are not accidentally activated', () => {
            const s = displayFixture();
            const leased = [spec('DP-lease'), [], {'is-for-lease': true}];
            s[1].push(leased);
            const p = planLayout('mirror', s);
            assertEqual(p.logicals[0][5].length, 2);
            equal(p.properties['monitors-for-lease'], [leased[0]]);
            s[1] = [s[1][1]];
            s[2] = [s[2][0]];
            rejects(() => planLayout('external', s));
            rejects(() => planLayout('mirror', s));
            rejects(() => planLayout('invalid', s));
        }],
        ['unit: invalid snapshot fields and missing current modes cannot poison a later switch', () => {
            const s = displayFixture();
            const profile = captureExtend(s);
            for (const edit of [
                p => { p.logicals[0] = null; },
                p => { p.logicals[0][5][0] = null; },
                p => { p.logicals[0][2] = 99; },
                p => { p.logicals[0][4] = false; },
                p => { p.logicals[0][5][0] = p.logicals[1][5][0]; },
            ]) {
                const corrupt = JSON.parse(JSON.stringify(profile));
                edit(corrupt);
                assertEqual(planLayout('extend', mirrored(s), corrupt).logicals.length, 2);
            }
            s[1][1][1].forEach(m => { m[6]['is-current'] = false; });
            assertEqual(captureExtend(s), null);
        }],
        ['unit: Extend rejects unusable hardware and incompatible global scales', () => {
            const s = displayFixture();
            s[1][1][1] = [];
            rejects(() => planLayout('extend', s));
            const t = displayFixture();
            t[3]['global-scale-required'] = true;
            t[1][0][1][0][5] = [1.5];
            rejects(() => planLayout('extend', t));
        }],
        ['unit: changed global-scale constraint adapts scales without resetting arrangement', () => {
            const s = displayFixture();
            const saved = captureExtend(s);
            const current = mirrored(s);
            current[3]['global-scale-required'] = true;
            const p = planLayout('extend', current, saved);
            equal(p.logicals.map(l => l.slice(0, 2)), [[1920, 0], [0, 0]]);
            assert(p.logicals.every(l => l[2] === 4 / 3));
            current[1][0][1][0][5] = [1.5];
            rejects(() => planLayout('extend', current, saved));
        }],
        ['unit: supported replacement mode IDs preserve the saved left/right and vertical offsets', () => {
            const s = displayFixture();
            s[2][0][1] = 120;
            const saved = captureExtend(s);
            const current = mirrored(s);
            // EDID/refresh negotiation can rename a mode without changing size.
            current[1][0][1][0][0] = '1080-59.94';
            current[1][0][1][0][3] = 59.94;
            const p = planLayout('extend', current, saved);
            equal(p.logicals.map(l => l.slice(0, 5)), s[2].map(l => l.slice(0, 5)));
            assertEqual(p.logicals[1][5][0][1], '1080-59.94');
            assertEqual(saved.logicals[1][5][0][1], '1080-60');
        }],
        ['unit: unavailable saved scale is adapted without discarding screen placement', () => {
            const s = displayFixture();
            const saved = captureExtend(s);
            const current = mirrored(s);
            current[1][1][1][0][5] = [1, 1.25, 2];
            const p = planLayout('extend', current, saved);
            equal(p.logicals.map(l => l.slice(0, 2)), [[1920, 0], [0, 0]]);
            assertEqual(p.logicals[0][2], 1.25);
            assertEqual(p.logicals[0][4], true);
        }],
        ['unit: Extend preserves all four directions and staggered alignment, independent of monitor enumeration', () => {
            for (const positions of [
                [[1920, 120], [0, 0]], [[0, 0], [1920, 120]],
                [[240, 1080], [0, 0]], [[0, 0], [240, 1200]],
            ]) {
                const s = displayFixture();
                s[2].forEach((l, i) => { [l[0], l[1]] = positions[i]; });
                const saved = captureExtend(s);
                const current = mirrored(s);
                current[1].reverse();
                const p = planLayout('extend', current, saved);
                equal(p.logicals.map(l => l.slice(0, 2)), positions);
            }
        }],
        ['unit: subset layouts preserve vertical arrangement and normalize only the origin', () => {
            const s = displayFixture();
            const third = spec('DP-2');
            s[1].push([third, [mode('720', 1280, 720, 60, [1], true, true)], {}]);
            s[2][0][0] = 1080;
            s[2][1][3] = 1;
            s[2].push([0, 1920, 1, 0, false, [third], {}]);
            const saved = captureExtend(s);
            const p = planLayout('external', s, saved);
            assertEqual(p.logicals.length, 2);
            equal(p.logicals.map(l => l.slice(0, 2)), [[0, 0], [0, 1920]]);
            assertEqual(p.logicals.filter(l => l[4]).length, 1);
            equal(planLayout('builtin', s, saved).logicals[0].slice(0, 2), [0, 0]);
            equal(saved, captureExtend(s));
        }],
        ['unit: subset translation keeps left/right order and staggered offsets instead of packing a row', () => {
            const s = displayFixture();
            const third = spec('DP-2');
            s[1].push([third, [mode('720', 1280, 720, 60, [1], true, true)], {}]);
            s[2][0][0] = 0;
            s[2][1][0] = 3200;
            s[2][1][1] = 120;
            s[2].push([1920, 240, 1, 0, false, [third], {}]);
            const p = planLayout('external', s, captureExtend(s));
            equal(p.logicals.map(l => l.slice(0, 2)), [[1280, 0], [0, 120]]);
        }],
        ['unit: rebuilt Extend honors global-scale and physical-layout constraints', () => {
            const s = mirrored(displayFixture());
            s[3]['global-scale-required'] = true;
            s[3]['layout-mode'] = 2;
            const p = planLayout('extend', s);
            assert(p.logicals.every(l => l[2] === p.logicals[0][2]));
            assertEqual(p.logicals[1][0], 2560);
            delete s[3]['supports-changing-layout-mode'];
            assertEqual(planLayout('extend', s).properties['layout-mode'], undefined);
        }],
    ];
}
