// Windows FX: catalog <-> schema consistency, lamp geometry, planes in space, move models, focus glow,
// textures used again.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-advanced-alt-tab@hsx2coder';
const load = name => import(`file://${GLib.get_current_dir()}/${DIR}/src/windowFx/${name}.js`);
const {COMPONENTS, EFFECTS, REST, actorProps, chosenEffect, pickEffect} = await load('catalog');
const {LAYERS, PROGRAMS, createParticles, extraUniforms, programOf} = await load('glsl');
const {createLamp, lampSide} = await load('lamp');
const {WobbleModel} = await load('wobble');
const {planeRows} = await load('plane');
const {Sparks, Speed, Spring, liftScale, pendulumAngle, rubberStretch, tiltAngles} = await load('moveModels');
const {PREVIEW_IFACE, PREVIEW_XML} = await load('previewApi');
const {TexturePool} = await load('texturePool');
const {cornerPicture, cornerRadius, cornerSide, edgeDepth, edgePicture, parseColor, reachOf, readLook} = await load('glow');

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
                for (const key of [c.key, c.effectKey, c.timeKey ?? 'fx-move-strength'])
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
                    if (c.label === 'move')
                        continue;
                    assert(e.time >= 50 && e.time <= 1500, `${id}: time ${e.time}`);
                    if (c.label !== 'resize')
                        assertEqual([e.state, e.shader, e.lamp].filter(Boolean).length, 1, id);
                    for (const shader of [e.shader, e.newShader].filter(Boolean))
                        assert(PROGRAMS[programOf(shader)], `${id}: no program for ${shader}`);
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
            const read = {grain: /fx_grain/, shape: /fx_reach\(/, color: /fx_color/};
            for (const [id, {move, shader, newShader, uses = []}] of Object.entries(EFFECTS)) {
                if (move)
                    continue;
                const code = [shader, newShader].filter(Boolean).map(n => PROGRAMS[programOf(n)].code).join('\n');
                for (const [option, pattern] of Object.entries(read))
                    assertEqual(uses.includes(option), pattern.test(code), `${id}: ${option}`);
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
            const startAt = (u, x, y) => u.fx_front_start[0] + u.fx_front[0] * x + u.fx_front[1] * y;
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
                    const {fx_layer: l, fx_clock_end: [end]} = createParticles(id, rect, 'left', () => r).uniforms;
                    assertEqual(l.length, 4 * LAYERS);
                    for (let i = 0; i < l.length; i += 4) {
                        assert(l[i + 3] <= 0, `${id}: k ${l[i + 3]}`);
                        // the last pixel to start: age 1 or more at the end
                        assert(end - 1.1 - l[i + 2] >= 1 - 1e-9, `${id}: not finished`);
                    }
                }
                for (const id of ['scatter', 'vortex', 'shatter']) {
                    const {uniformsAt} = createParticles(id, rect, 'left', () => r);
                    const layersAt = progress => uniformsAt(progress).fx_layer;
                    assertEqual(layersAt(0).slice(0, 3).join(), '1,0,0');
                    const l = layersAt(1);
                    assert(l.every(Number.isFinite) && l[2] >= 1 - 1e-9, `${id}: age ${l[2]}`);
                }
            }
            assertEqual(createParticles('burn', rect, 'left'), null);
        }],
        ['every uniform is a list of finite numbers, at every progress', () => {
            const shaders = Object.values(EFFECTS).flatMap(e => [e.shader, e.newShader]).filter(Boolean);
            for (const shader of new Set(shaders)) {
                const {uniforms, uniformsAt} = extraUniforms(shader, [122, 122, 800, 600], 'left');
                for (const progress of [0, 0.01, 0.5, 0.99, 1]) {
                    for (const [name, list] of Object.entries({...uniforms, ...uniformsAt?.(progress)}))
                        assert(Array.isArray(list) && list.every(Number.isFinite), `${shader} ${progress}: ${name}`);
                }
            }
        }],
        ['a plane: itself at 0, the pivot stays, the right side comes nearer', () => {
            const size = [800, 600];
            const back = (rows, x, y) => {
                const [u, v, w] = [0, 3, 6].map(i => rows[i] * x + rows[i + 1] * y + rows[i + 2]);
                return [u / w, v / w];
            };
            // what planeRows() inverts: turn, then look from straight ahead
            const forth = (ax, ay, u, v) => {
                const [a, b] = [ax, ay].map(d => d * Math.PI / 180);
                const [x, y, z] = [u * Math.cos(b), u * Math.sin(b) * Math.sin(a) + v * Math.cos(a),
                    -u * Math.sin(b) * Math.cos(a) + v * Math.sin(a)];
                const near = 2400 / (2400 - z);
                return [x * near, y * near];
            };
            assertEqual(planeRows(0, 0, size).map(v => v + 0).join(), '1,0,0,0,1,0,0,0,1');
            for (const [ax, ay] of [[20, 0], [0, -35], [15, 25], [-70, 10]]) {
                for (const [u, v] of [[0, 0], [400, 300], [-400, 120]]) {
                    const [bu, bv] = back(planeRows(ax, ay, size), ...forth(ax, ay, u, v));
                    assert(near(bu, u) && near(bv, v), `${ax}/${ay}: ${u},${v} -> ${bu},${bv}`);
                }
            }
            assertEqual(planeRows(90, 0, size), null);
            // positive around y: the left edge is taller than the right one
            const height = u => forth(0, 30, u, 300)[1];
            assert(height(-400) > height(400));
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
        ['moving: a spring reaches its target at any frame rate, and stops', () => {
            for (const [frequency, damping] of [[1.5, 0.24], [2.6, 0.32], [2, 0.45]]) {
                for (const fps of [30, 60, 240]) {
                    const spring = new Spring(frequency, damping, 0.02);
                    spring.target = 10;
                    let t = 0;
                    let most = 0;
                    for (; !spring.settled && t < 5; t += 1 / fps) {
                        spring.advance(1 / fps);
                        most = Math.max(most, spring.value);
                    }
                    assert(spring.settled && t < 4, `${frequency} Hz at ${fps} fps: ${t} s`);
                    assert(most > 11 && most < 20, `overshoots a little: ${most}`);
                }
            }
        }],
        ['moving: the speed is that of the window at any frame rate, and ends at 0', () => {
            for (const fps of [30, 60, 240]) {
                const speed = new Speed();
                assert(speed.still);
                speed.moved(5, 0);
                // the first frame of a timeline takes no time
                speed.advance(0);
                assert(!speed.still, 'a step not counted yet');
                for (let t = 0; t < 0.5; t += 1 / fps) {
                    speed.moved(1200 / fps, -600 / fps);
                    speed.advance(1 / fps);
                }
                assert(near(speed.x, 1200, 5) && near(speed.y, -600, 5), `${speed.x}, ${speed.y}`);
                for (let t = 0; t < 1; t += 1 / fps)
                    speed.advance(1 / fps);
                assert(speed.still);
            }
        }],
        ['moving: what trails behind is on the right side, and has a limit', () => {
            const size = [900, 600];
            const right = {x: 1500, y: 0};
            for (let strength = 1; strength <= 10; strength++) {
                // held at the top it hangs, held at the bottom it stands
                assert(pendulumAngle(right, strength, [0.5, 0], size) > 0);
                assert(pendulumAngle(right, strength, [0.5, 1], size) < 0);
                // held at the left and moved down, the right side stays up
                assert(pendulumAngle({x: 0, y: 1500}, strength, [0, 0], size) < 0);
                const mad = {x: 1e6, y: -1e6};
                assert(Math.abs(pendulumAngle(mad, strength, [0.2, 0], size)) <= 28);
                assert(tiltAngles(mad, strength).every(a => a > 0 && a <= 25));
                const [x, y] = rubberStretch(mad, strength);
                assert(x <= 0.35 && 1 + y - 0.5 * x > 0.5, `rubber ${x}`);
                assert(liftScale(strength) > 1 && liftScale(strength) <= 1.08);
            }
        }],
        ['sparks: fly off the edge behind, are limited and burn out', () => {
            const rect = {x: 100, y: 100, width: 400, height: 300};
            const s = new Sparks(5, 20);
            s.windowMoved(rect, 60, 0);
            assert(s.live.length === 10 && s.live.every(p => p.x <= 100 && p.x >= 40 && p.y >= 100 && p.y <= 400));
            s.windowMoved(rect, 0, 1e6);
            assertEqual(s.live.length, 160);
            const [x1, y1, x2, y2] = s.bounds();
            assert(s.live.every(p => p.x > x1 && p.x < x2 && p.y > y1 && p.y < y2));
            for (let t = 0; t < 1; t += 1 / 60)
                s.advance(1 / 60);
            assertEqual(s.live.length, 0);
            assertEqual(s.bounds(), null);
        }],
        ['focus glow: the settings give a look, a bad color falls back to the accent', () => {
            const accent = [0.1, 0.2, 0.3];
            assertEqual(readLook(fakeSettings({}), accent).color, accent);
            assertEqual(readLook(fakeSettings({'fx-focus-color': '#12'}), accent).color, accent);
            assertEqual(readLook(fakeSettings({'fx-focus-color': '#ff0033'}), accent).color.join(), '1,0,0.2');
            assertEqual(parseColor('accent'), null);
        }],
        ['focus glow: nothing over the window, solid line, gone at the outer end', () => {
            for (const scale of [0.5, 1, 4 / 3, 2]) {
                const look = {color: [1, 0.5, 0], size: 20, line: 2, strength: 0.7};
                const {length, data} = edgePicture(look, scale);
                assert(near(length, edgeDepth(look, scale) * scale, 1e-6), `whole pixels at ${scale}`);
                const at = d => data.slice(4 * Math.floor((reachOf(look) - d) * scale)).slice(0, 4);
                assert(at(reachOf(look) - 0.01)[3] <= 2, `outer end at ${scale}`);
                // a line of 2 px has no whole pixel of its own at scale 0.5
                assert(at(1)[3] >= (scale < 1 ? 200 : 250), `line at ${scale}: ${at(1)[3]}`);
                assert(at(6)[3] > at(12)[3] && at(12)[3] > 0, `falls off at ${scale}`);
                for (let i = 0; i < data.length; i += 4)
                    assert(Math.max(...data.slice(i, i + 3)) <= data[i + 3], 'premultiplied');
                const corner = cornerPicture(look, 15, scale);
                const last = corner.data.at(-1);
                assertEqual(last, 0, 'inside the window');
            }
        }],
        ['focus glow: a corner ends in exactly the edge next to it', () => {
            const look = {color: [0.2, 0.6, 1], size: 28, line: 2, strength: 0.65};
            for (const scale of [0.5, 1, 4 / 3, 2]) {
                for (const radius of [0, 5, 14.5, 15]) {
                    const edge = edgePicture(look, scale);
                    const {width, height, data} = cornerPicture(look, radius, scale);
                    assert(near(width, cornerSide(look, radius, scale) * scale, 1e-6) && width === height);
                    for (let i = 0; i < Math.min(edge.length, height); i++) {
                        const below = 4 * (i * width + width - 1);
                        for (let c = 0; c < 4; c++) {
                            assert(Math.abs(data[below + c] - edge.data[4 * i + c]) <= 1,
                                `scale ${scale} radius ${radius} pixel ${i}: ${data[below + c]} / ${edge.data[4 * i + c]}`);
                        }
                    }
                }
            }
        }],
        ['focus glow: reads the radius of a corner, also translucent and with a shadow', () => {
            const picture = (radius, scale, opacity, shadow) => {
                const n = Math.round(32 * scale);
                const data = new Uint8Array(4 * n * n);
                for (let y = 0; y < n; y++) {
                    for (let x = 0; x < n; x++) {
                        const [dx, dy] = [x, y].map(v => Math.max(radius - (v + 0.5) / scale, 0));
                        const cover = Math.max(0, Math.min(1, (radius - Math.hypot(dx, dy)) * scale + 0.5));
                        data[4 * (y * n + x) + 3] = 255 * (cover * opacity + (1 - cover) * shadow);
                    }
                }
                return [data, 4 * n, n, scale];
            };
            for (const scale of [1, 4 / 3, 2]) {
                for (const [opacity, shadow] of [[1, 0], [0.8, 0.3]]) {
                    for (const radius of [5, 8, 12, 15, 24]) {
                        const got = cornerRadius(...picture(radius, scale, opacity, shadow));
                        assert(near(got, radius, 1), `${radius} at ${scale}, ${opacity}: ${got}`);
                    }
                }
            }
            assertEqual(cornerRadius(...picture(0, 1, 1, 0)), 0);
            assertEqual(cornerRadius(new Uint8Array(4 * 32 * 32), 128, 32, 1), null);
        }],
        ['textures: the same one again for the same size, never one that is in use', () => {
            const pool = new TexturePool((width, height) => ({width, height}), {most: 2, seconds: 60});
            const a = pool.take(800, 600);
            const b = pool.take(800, 600);
            assert(a.texture !== b.texture, 'two windows at once');
            pool.give(a);
            assert(pool.take(801, 600).texture !== a.texture, 'another size');
            assert(pool.take(800, 600).texture === a.texture, 'not used again');
            assert(![a.texture, b.texture].includes(pool.take(800, 600).texture), 'still in use');
            pool.clear();
        }],
        ['textures: only a few wait, and not for long', async () => {
            let made = 0;
            const pool = new TexturePool(() => ({id: ++made}), {most: 2, seconds: 1});
            [1, 2, 3].map(size => pool.take(size, size)).forEach(t => pool.give(t));
            assertEqual(pool.take(3, 3).texture.id, 3);
            assertEqual(pool.take(1, 1).texture.id, 4, 'the oldest has to go');
            await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_LOW, 2100, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            }));
            assertEqual(pool.take(2, 2).texture.id, 5, 'kept too long');
            pool.give(pool.take(9, 9));
            pool.clear();
            assertEqual(pool.take(9, 9).texture.id, 7, 'clear() keeps nothing');
        }],
    ];
}
