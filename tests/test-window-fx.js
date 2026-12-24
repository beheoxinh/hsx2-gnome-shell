// Windows FX: catalog <-> schema consistency, lamp geometry, wobble model.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-advanced-alt-tab@hsx2coder';
const load = name => import(`file://${GLib.get_current_dir()}/${DIR}/src/windowFx/${name}.js`);
const {COMPONENTS, EFFECTS, REST, actorProps, chosenEffect, pickEffect} = await load('catalog');
const {LAYERS, PROGRAMS, SHADER_PROGRAM, createParticles} = await load('glsl');
const {createLamp, lampSide} = await load('lamp');
const {WobbleModel} = await load('wobble');
const {PREVIEW_IFACE, PREVIEW_XML} = await load('previewApi');

const schema = Gio.SettingsSchemaSource
    .new_from_directory(`${DIR}/schemas`, Gio.SettingsSchemaSource.get_default(), false)
    .lookup('org.gnome.shell.extensions.windows-fx', false);
const defaultOf = key => schema.get_key(key).get_default_value().deepUnpack();

const fakeSettings = values => ({
    get_boolean: k => values[k] ?? defaultOf(k),
    get_string: k => values[k] ?? defaultOf(k),
    get_int: k => values[k] ?? defaultOf(k),
});
const near = (a, b, e = 0.01) => Math.abs(a - b) <= e;

export function run({assert, assertEqual}) {
    return [
        ['every component has its keys, and a default effect it really offers', () => {
            for (const [name, c] of Object.entries(COMPONENTS)) {
                for (const key of [c.key, c.effectKey, c.timeKey])
                    assert(schema.has_key(key), `${name}: no key ${key}`);
                assert(c.effects.includes(defaultOf(c.effectKey)), `${name}: default not offered`);
                assertEqual(new Set(c.effects).size, c.effects.length, `${name}: duplicate`);
            }
        }],
        ['every offered effect has a label, a duration and one way to run', () => {
            for (const [name, c] of Object.entries(COMPONENTS)) {
                for (const id of c.effects) {
                    const e = EFFECTS[id];
                    assert(e?.[c.label], `${name}/${id}: no ${c.label} label`);
                    assert(e.time >= 50 && e.time <= 1500, `${id}: time ${e.time}`);
                    if (c.label !== 'resize') {
                        assertEqual([e.state, e.shader, e.lamp].filter(Boolean).length, 1, id);
                        if (e.shader)
                            assert(PROGRAMS[SHADER_PROGRAM[e.shader]], `${id}: no shader program`);
                    }
                }
            }
        }],
        ['off by default; a switched off or unknown effect is left to GNOME', () => {
            assertEqual(defaultOf('fx-enabled'), false);
            assertEqual(pickEffect(fakeSettings({'fx-close': false}), 'close'), null);
            assertEqual(pickEffect(fakeSettings({'fx-close-effect': 'gone'}), 'close'), null);
            assertEqual(pickEffect(fakeSettings({'fx-close-effect': 'smooth'}), 'close'), null);
        }],
        ['the preview still knows the effect of an action that is switched off', () => {
            const settings = fakeSettings({'fx-close': false, 'fx-close-effect': 'burn'});
            assertEqual(chosenEffect(settings, 'close').id, 'burn');
            assertEqual(chosenEffect(fakeSettings({'fx-close-effect': 'gone'}), 'close'), null);
        }],
        ['`uses` names the options an effect really reads', () => {
            for (const [id, {shader, uses = []}] of Object.entries(EFFECTS)) {
                const code = shader ? Object.values(PROGRAMS[SHADER_PROGRAM[shader]]).join('\n') : '';
                assertEqual(uses.includes('grain'), /fx_grain/.test(code.replace('uniform float fx_grain;', '')), `${id}: grain`);
                const front = direction => shader &&
                    JSON.stringify(createParticles(shader, [122, 122, 800, 600], direction, () => 0.5)?.uniforms);
                assertEqual(uses.includes('direction'), front('left') !== front('right'), `${id}: direction`);
            }
        }],
        ['the preview interface is valid D-Bus XML', () => {
            const iface = Gio.DBusNodeInfo.new_for_xml(PREVIEW_XML).lookup_interface(PREVIEW_IFACE);
            assertEqual(iface.lookup_method('Preview').in_args.map(a => a.signature).join(''), 's(dddd)s');
        }],
        ['duration 0 is automatic, anything else is used as is', () => {
            const at = time => pickEffect(
                fakeSettings({'fx-close-effect': 'dust', 'fx-close-time': time}), 'close').time;
            assertEqual(at(0), EFFECTS.dust.time);
            assertEqual(at(333), 333);
        }],
        ['actorProps limits the travel and never leaks catalog fields', () => {
            const p = actorProps({rise: 0.6}, 4000);
            assertEqual(p.translation_y, 160);
            assert(!('rise' in p));
            assertEqual(JSON.stringify(actorProps({}, 900)), JSON.stringify({...REST, translation_y: 0}));
        }],
        ['dust starts at the edge it blows towards, and ends at the other', () => {
            const rect = [122, 122, 800, 600];
            const startAt = (u, x, y) => u.fx_front_start + u.fx_front[0] * x + u.fx_front[1] * y;
            const uniforms = (...a) => createParticles(...a).uniforms;
            const right = uniforms('dust', rect, 'right');
            assert(near(startAt(right, 922, 0), 0) && near(startAt(right, 122, 0), 1.1));
            const left = uniforms('dust', rect, 'left');
            assert(near(startAt(left, 122, 0), 0) && near(startAt(left, 922, 0), 1.1));
            const smoke = uniforms('smoke', rect, 'right');
            assert(near(startAt(smoke, 0, 122), 0) && near(startAt(smoke, 0, 722), 1.1));
        }],
        ['every particle layer can be solved for, and is gone at progress 1', () => {
            const rect = [122, 122, 800, 600];
            for (const r of [0, 0.5, 0.999]) {
                for (const id of ['dust', 'smoke']) {
                    const {fx_layer: l, fx_clock_end: end} = createParticles(id, rect, 'left', () => r).uniforms;
                    assertEqual(l.length, 4 * LAYERS);
                    for (let i = 0; i < l.length; i += 4) {
                        assert(l[i + 3] <= 0, `${id}: k ${l[i + 3]}`);
                        // the last pixel to start: age 1 or more at the end
                        assert(end - 1.1 - l[i + 2] >= 1 - 1e-9, `${id}: not finished`);
                    }
                }
                for (const id of ['scatter', 'vortex']) {
                    const {layersAt} = createParticles(id, rect, 'left', () => r);
                    assertEqual(layersAt(0).slice(0, 3).join(), '1,0,0');
                    const l = layersAt(1);
                    assert(l.every(Number.isFinite) && l[2] >= 1 - 1e-9, `${id}: age ${l[2]}`);
                }
            }
            assertEqual(createParticles('burn', rect, 'left'), null);
        }],
        ['lamp: untouched at 0, inside the icon at 1, on all four sides', () => {
            const monitor = {x: 0, y: 0, width: 1920, height: 1080};
            const win = {x: 500, y: 200, width: 800, height: 600};
            const icons = {
                bottom: {x: 300, y: 1040, width: 40, height: 40},
                top: {x: 900, y: 0, width: 40, height: 30},
                left: {x: 0, y: 500, width: 40, height: 40},
                right: {x: 1880, y: 400, width: 40, height: 40},
            };
            for (const [side, icon] of Object.entries(icons)) {
                assertEqual(lampSide(icon, monitor), side);
                const lamp = createLamp(win, icon, side);
                for (const [tx, ty] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.3]]) {
                    let [x, y] = lamp.at(0, tx, ty, []);
                    assert(near(x, tx * 800) && near(y, ty * 600), `${side} start ${x},${y}`);
                    [x, y] = lamp.at(1, tx, ty, []);
                    x += win.x;
                    y += win.y;
                    assert(x >= icon.x - 1 && x <= icon.x + 41 && y >= icon.y - 1 && y <= icon.y + 41,
                        `${side} end ${x},${y}`);
                }
            }
        }],
        ['wobble: bounded, holds the grabbed point, comes to rest at every strength', () => {
            for (let strength = 1; strength <= 10; strength++) {
                const m = new WobbleModel(strength, 200);
                m.grab(0.5, 0);
                for (let i = 0; i < 240; i++) {
                    m.windowMoved(i % 40 < 20 ? 30 : -30, 12);
                    m.advance(1 / 240);
                }
                const mesh = m.mesh(10, new Float64Array(242));
                const reach = Math.max(...m.reach());
                assert(reach <= 260 && mesh.every(v => Math.abs(v) <= reach + 1e-9), `strength ${strength}`);
                m.release();
                let t = 0;
                while (!m.settled && t < 5) {
                    m.advance(1 / 240);
                    t += 1 / 240;
                }
                assert(m.settled, `strength ${strength} still moving after 5 s`);
            }
        }],
        ['wobble: a stalled frame does not blow up', () => {
            const m = new WobbleModel(10, 200);
            m.windowMoved(5000, -5000);
            m.advance(30);
            assert(m.mesh(10, new Float64Array(242)).every(v => Math.abs(v) <= 260));
        }],
    ];
}
