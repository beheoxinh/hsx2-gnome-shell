// Windows FX: catalog <-> schema consistency, lamp geometry, planes in space, move models, focus glow,
// textures used again.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-advanced-alt-tab@hsx2coder';
const load = name => import(`file://${GLib.get_current_dir()}/${DIR}/src/windowFx/${name}.js`);
const {COMPONENTS, EFFECTS, REST, SAME, actorProps, chosenEffect, pickClose, pickEffect} = await load('catalog');
const {LAYERS, PROGRAMS, createParticles, extraUniforms, programOf} = await load('glsl');
const {createLamp, lampSide} = await load('lamp');
const {WobbleModel} = await load('wobble');
const {planeRows} = await load('plane');
const {Drag, Sparks, Speed, Spring, pendulumAngle, tiltAngles} = await load('moveModels');
const {OPTIONS, OPTIONS_KEY, ORDERS, automatic, automaticOptions, isSet, optionsOf, readOptions, writeOption} = await load('options');
const {needsPlaces, planIcons, random, ranks} = await load('iconMotion');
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
    get_value: k => values[k] ?? schema.get_key(k).get_default_value(),
    set_value: (k, v) => (values[k] = v),
});
const pack = all => new GLib.Variant('a{si}', all);
/** the options of an effect with one of them at its smallest or largest value */
const extremes = id => [automaticOptions(id), ...optionsOf(id).flatMap(([name, {min, max}]) =>
    [min, max].map(value => ({...automaticOptions(id), [name]: value})))];
const near = (a, b, e = 0.01) => Math.abs(a - b) <= e;

/** how far the picture of a point is from its place in the window */
function shownAt(model, tx, ty) {
    const mesh = model.mesh(20, new Float64Array(882));
    const i = 2 * (Math.round(ty * 20) * 21 + Math.round(tx * 20));
    return Math.hypot(mesh[i], mesh[i + 1]);
}

export function run({assert, assertEqual}) {
    return [
        ['every component has its keys, and a default effect it really offers', () => {
            for (const [name, c] of Object.entries(COMPONENTS)) {
                for (const key of [c.key, c.effectKey, c.timeKey ?? 'fx-move-strength', c.closeKey].filter(Boolean))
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
                        assertEqual([e.state, e.shader, e.lamp, e.icons].filter(Boolean).length, 1, id);
                    for (const shader of [e.shader, e.newShader].filter(Boolean))
                        assert(PROGRAMS[programOf(shader)], `${id}: no program for ${shader}`);
                }
            }
        }],
        ['on by default; a switched off or unknown effect is left to GNOME', () => {
            assertEqual(defaultOf('fx-enabled'), true);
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
                const front = direction => shader && JSON.stringify(
                    createParticles(shader, [122, 122, 800, 600], direction, undefined, () => 0.5)?.uniforms);
                assertEqual(uses.includes('direction'), front('left') !== front('right'), `${id}: direction`);
            }
        }],
        ['every option belongs to an effect, and is automatic within its range', () => {
            for (const [id, options] of Object.entries(OPTIONS)) {
                assert(EFFECTS[id], `no effect ${id}`);
                for (const [name, option] of Object.entries(options)) {
                    const {title, min, max, step, choices, only} = option;
                    assert(title && min < max && (choices || step > 0), `${id}/${name}`);
                    assert(!only || EFFECTS[id][only], `${id}/${name}: only for ${only}`);
                    for (let strength = 1; strength <= 10; strength++) {
                        const value = automatic(option, strength);
                        assert(Number.isInteger(value) && value >= min && value <= max,
                            `${id}/${name}: ${value} at strength ${strength}`);
                    }
                }
            }
        }],
        ['a shader has exactly the options it reads', () => {
            for (const [id, {shader, newShader}] of Object.entries(EFFECTS)) {
                const read = [shader, newShader].filter(Boolean).flatMap(n => PROGRAMS[programOf(n)].options);
                const offered = Object.keys(OPTIONS[id] ?? {});
                assert(read.every(name => offered.includes(name)), `${id}: reads ${read}`);
                // the others are for the particles and planes, worked out in JS
                if (read.length || !shader && newShader)
                    assertEqual([...new Set(read)].sort().join(), [...offered].sort().join(), id);
            }
        }],
        ['the options worked out in JS make a difference', () => {
            for (const id of ['dust', 'smoke', 'scatter', 'vortex', 'shatter', 'flip', 'swing', 'tip']) {
                const shown = options => {
                    const {uniforms, uniformsAt} = createParticles(id, [122, 122, 800, 600], 'left', options, () => 0.8) ??
                        extraUniforms(id, [122, 122, 800, 600], 'left', options);
                    return JSON.stringify([uniforms, uniformsAt?.(0.4)]);
                };
                const [plain, ...others] = extremes(id);
                for (const options of others) {
                    if (JSON.stringify(options) !== JSON.stringify(plain))
                        assert(shown(options) !== shown(plain), `${id}: ${JSON.stringify(options)}`);
                }
            }
        }],
        ['an option is kept per action, within its range, and can be automatic again', () => {
            // no option set yet (the schema default sets some)
            const values = {'fx-move-strength': 10, [OPTIONS_KEY]: pack({})};
            const settings = fakeSettings(values);
            const delay = () => chosenEffect(fakeSettings({...values, 'fx-move-effect': 'trail'}), 'move').options.delay;
            assertEqual(delay(), 84);
            writeOption(settings, 'move', 'trail', 'delay', 200, pack);
            writeOption(settings, 'open', 'zoom', 'size', 30, pack);
            assertEqual(delay(), 200);
            assertEqual(readOptions(settings, 'open', 'zoom').size, 30);
            assertEqual(readOptions(settings, 'close', 'zoom').size, 70, 'another action');
            assert(isSet(settings, 'move', 'trail', 'delay') && !isSet(settings, 'move', 'trail', 'count'));
            writeOption(settings, 'move', 'trail', 'delay', null, pack);
            assertEqual(delay(), 84);
            assertEqual(Object.keys(values[OPTIONS_KEY].deepUnpack()).join(), 'open/zoom/size');
            values[OPTIONS_KEY] = pack({'move/trail/delay': -5, 'move/trail/count': 1e6, 'nothing/like/it': 1});
            const {count} = readOptions(settings, 'move', 'trail');
            assertEqual([delay(), count].join(), '5,8', 'written by hand');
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
            const travel = (id, state, options, size) => {
                const p = actorProps(EFFECTS[id][state]({...automaticOptions(id), ...options}), size);
                return [p.translation_x, p.translation_y].join();
            };
            assertEqual(travel('drop', 'leaveState', {}, [3000, 4000]), '0,160');
            assertEqual(travel('slide', 'state', {}, [900, 600]), '0,120');
            assertEqual(travel('slide', 'state', {side: 2, distance: 50}, [600, 400]), '-300,0');
            const p = actorProps({way: [0, 1], distance: 20}, [900, 600]);
            assert(!('way' in p) && !('distance' in p));
            assertEqual(JSON.stringify(actorProps({}, [900, 600])), JSON.stringify(REST));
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
                const each = ids => ids.flatMap(id => extremes(id).map(options => [id, options]));
                for (const [id, options] of each(['dust', 'smoke'])) {
                    const {fx_layer: l, fx_clock_end: [end]} =
                        createParticles(id, rect, 'left', options, () => r).uniforms;
                    assertEqual(l.length, 4 * LAYERS);
                    for (let i = 0; i < l.length; i += 4) {
                        assert(l[i + 3] <= 0, `${id}: k ${l[i + 3]}`);
                        // the last pixel to start: age 1 or more at the end
                        assert(end - 1.1 - l[i + 2] >= 1 - 1e-9, `${id}: not finished`);
                    }
                }
                for (const [id, options] of each(['scatter', 'vortex', 'shatter'])) {
                    const {uniformsAt} = createParticles(id, rect, 'left', options, () => r);
                    const layersAt = progress => uniformsAt(progress).fx_layer;
                    assertEqual(layersAt(0).slice(0, 3).map(v => v + 0).join(), '1,0,0');
                    const l = layersAt(1);
                    assert(l.every(Number.isFinite) && l[2] >= 1 - 1e-9, `${id}: age ${l[2]}`);
                }
            }
            assertEqual(createParticles('burn', rect, 'left'), null);
        }],
        ['every uniform is a list of finite numbers, at every progress', () => {
            const shaders = Object.entries(EFFECTS).flatMap(([id, e]) => [e.shader, e.newShader]
                .filter(Boolean).flatMap(shader => extremes(id).map(options => [shader, options])));
            for (const [shader, options] of shaders) {
                const {uniforms, uniformsAt} = extraUniforms(shader, [122, 122, 800, 600], 'left', options);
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
                const lamp = createLamp(win, icon, side, 0.45);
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
                const m = new WobbleModel(automaticOptions('wobbly', strength), 200);
                for (const [tx, ty] of [[0.5, 0], [0.8, 0.1], [0.3, 0.6]]) {
                    m.grab(tx, ty);
                    for (let i = 0; i < 240; i++) {
                        m.windowMoved(i % 40 < 20 ? 30 : -30, 12);
                        // the held point still comes from the last grab
                        if (i > 100)
                            assert(shownAt(m, tx, ty) < 0.5, `strength ${strength}: slips by ${shownAt(m, tx, ty)}`);
                        m.advance(1 / 240);
                    }
                }
                const mesh = m.mesh(10, new Float64Array(242));
                const reach = Math.max(...m.reach());
                assert(reach <= 400 && mesh.every(v => Math.abs(v) <= reach + 1e-9), `strength ${strength}: ${reach}`);
                m.release();
                let t = 0;
                while (!m.settled && t < 5) {
                    m.advance(1 / 240);
                    t += 1 / 240;
                }
                assert(m.settled, `strength ${strength} still moving after 5 s`);
            }
        }],
        ['wobble: grabbed again on the move it does not jump', () => {
            const swinging = () => {
                const m = new WobbleModel(automaticOptions('wobbly', 10), 200);
                m.grab(0.9, 0);
                for (let i = 0; i < 40; i++) {
                    m.windowMoved(-8, 1);
                    m.advance(1 / 240);
                }
                m.release();
                m.advance(1 / 60);
                return m;
            };
            const [free, m] = [swinging(), swinging()];
            const picture = model => [...model.mesh(10, new Float64Array(242))];
            const far = (p, q) => Math.max(...p.map((v, i) => Math.abs(v - q[i])));
            assert(shownAt(m, 0.1, 0) > 20, 'has to be off for this test');
            m.grab(0.1, 0);
            assert(far(picture(m), picture(free)) < 1e-6, 'at once');
            for (let i = 0; i < 60; i++) {
                const before = [picture(m), picture(free)];
                [m, free].forEach(model => model.advance(1 / 240));
                const steps = [m, free].map((model, k) => far(picture(model), before[k]));
                assert(steps[0] < steps[1] + 5, `frame ${i}: ${steps}`);
            }
            assert(shownAt(m, 0.1, 0) < 1, 'under the pointer');
        }],
        ['moving: let go, even the bounciest spring is soon at rest', () => {
            for (const id of ['pendulum', 'tilt', 'lift', 'rubber']) {
                const bounce = OPTIONS[id].bounce.max;
                const spring = new Spring(1.5, 1 - bounce / 100, 0.02);
                spring.value = 45;
                let t = 0;
                for (; !spring.settled && t < 10; t += 1 / 240)
                    spring.advance(1 / 240, t);
                assert(t < 3.6, `${id}: ${t} s`);
            }
        }],
        ['moving: every frame gets the same share of the motion', () => {
            const spring = new Spring(2, 0.45, 0.04);
            spring.target = 100;
            const steps = [];
            for (let i = 0, last = 0; i < 48; i++) {
                spring.advance(1 / 240);
                steps.push(spring.value - last);
                last = spring.value;
            }
            // a frame that is counted twice stands out from its neighbors
            for (let i = 8; i < steps.length - 1; i++)
                assert(near(steps[i], (steps[i - 1] + steps[i + 1]) / 2, 0.1), `frame ${i}: ${steps[i]}`);
        }],
        ['wobble: a stalled frame does not blow up', () => {
            const m = new WobbleModel(automaticOptions('wobbly', 10), 200);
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
                assert(pendulumAngle(right, strength, 20, [0.5, 0], size) > 0);
                assert(pendulumAngle(right, strength, 20, [0.5, 1], size) < 0);
                // held at the left and moved down, the right side stays up
                assert(pendulumAngle({x: 0, y: 1500}, strength, 20, [0, 0], size) < 0);
                const mad = {x: 1e6, y: -1e6};
                assert(Math.abs(pendulumAngle(mad, strength, 20, [0.2, 0], size)) <= 20);
                assert(tiltAngles(mad, strength, 25).every(a => a > 0 && a <= 25));
            }
        }],
        ['moving: the end behind of a rubber window never moves against the hand', () => {
            for (const strength of [1, 5, 10]) {
                for (const perFrame of [2, 8, 40]) {
                    const drag = new Drag(4.2 - 0.22 * strength, 0.32, 300);
                    let hand = 0;
                    let end = 0;
                    for (let i = 0; i < 120; i++) {
                        drag.moved(perFrame);
                        hand += perFrame;
                        assert(hand + drag.value >= end - 1e-9, `strength ${strength}: back by ${end - hand - drag.value}`);
                        end = hand + drag.value;
                        drag.advance(1 / 240);
                        // the spring has only pulled it closer
                        assert(hand + drag.value >= end - 1e-9);
                        end = hand + drag.value;
                    }
                    assert(drag.value < 0 && drag.value >= -300, `behind by ${drag.value}`);
                    let t = 0;
                    for (; !drag.settled && t < 5; t += 1 / 240)
                        drag.advance(1 / 240);
                    assert(t < 4, `${t} s`);
                }
            }
        }],
        ['sparks: fly off the edge behind, are limited and burn out', () => {
            const rect = {x: 100, y: 100, width: 400, height: 300};
            const s = new Sparks(automaticOptions('sparks', 6), 20);
            s.windowMoved(rect, 60, 0);
            assert(s.live.length === 12 && s.live.every(p => p.x <= 100 && p.x >= 40 && p.y >= 100 && p.y <= 400));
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
            assertEqual(readLook(fakeSettings({'fx-focus-color': 'accent'}), accent).color, accent);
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
        ['Show Apps: its keys are there, on by default, and the effects are the ones of the catalog', () => {
            const apps = COMPONENTS.apps;
            assert(apps, 'no component');
            assertEqual(defaultOf(apps.key), true);
            assertEqual(defaultOf(apps.closeKey), true);
            assertEqual(defaultOf(apps.timeKey), 0, '0 is the time of the effect');
            for (const id of ['cascade', 'rain', 'fountain', 'cards', 'wave', 'twirl'])
                assert(apps.effects.includes(id) && EFFECTS[id].icons === id, `${id} is not an effect of icons`);
            // an effect of icons is for this screen only
            for (const [name, c] of Object.entries(COMPONENTS)) {
                if (name === 'apps')
                    continue;
                for (const id of c.effects)
                    assert(!EFFECTS[id].icons, `${name}/${id}: icons outside of Show Apps`);
            }
        }],
        ['Show Apps: its own sizes for the effects that are on the whole screen', () => {
            const settings = fakeSettings({});
            assertEqual(readOptions(settings, 'apps', 'zoom').size, 88);
            assertEqual(readOptions(settings, 'open', 'zoom').size, 70);
            writeOption(settings, 'apps', 'zoom', 'size', 100, pack);
            assertEqual(readOptions(settings, 'apps', 'zoom').size, 100);
            assertEqual(readOptions(settings, 'open', 'zoom').size, 70, 'the other component is left alone');
            assert(isSet(settings, 'apps', 'zoom', 'size'));
            writeOption(settings, 'apps', 'zoom', 'size', null, pack);
            assertEqual(readOptions(settings, 'apps', 'zoom').size, 88);
        }],
        ['Show Apps screen: its keys are there, on by default, with effects of its own first', () => {
            const screen = COMPONENTS.appsScreen;
            assertEqual(defaultOf(screen.key), true);
            assertEqual(defaultOf(screen.closeKey), true);
            assertEqual(defaultOf(screen.timeKey), 0, '0 is the time of the effect');
            assertEqual(defaultOf(screen.effectKey), 'grow');
            assertEqual(JSON.stringify(screen.effects.slice(0, screen.own.length)), JSON.stringify(screen.own));
            for (const id of ['grow', 'circle', 'push', 'depth', 'lamp', 'fade', 'burn'])
                assert(screen.effects.includes(id), `${id} is not offered`);
            // what moves the desktop behind, or starts at the button, is for this screen only
            for (const [name, c] of Object.entries(COMPONENTS)) {
                if (name === 'appsScreen')
                    continue;
                for (const id of c.effects) {
                    const {behind: desktop, from, solid} = EFFECTS[id];
                    assert(!desktop && !from && !solid, `${name}/${id}: made for the Show Apps screen`);
                }
            }
        }],
        ['Show Apps screen: its own sizes, and the desktop behind ends where it can be seen to', () => {
            const settings = fakeSettings({});
            assertEqual(readOptions(settings, 'appsScreen', 'zoom').size, 90);
            assertEqual(readOptions(settings, 'appsScreen', 'slide').distance, 30);
            assertEqual(readOptions(settings, 'appsScreen', 'grow').size, 8);
            const size = [1920, 1200];
            for (const id of COMPONENTS.appsScreen.effects.filter(effect => EFFECTS[effect].behind)) {
                for (const options of extremes(id)) {
                    const props = actorProps(EFFECTS[id].behind(options), size);
                    assert(Object.values(props).every(Number.isFinite), `${id}: ${JSON.stringify(props)}`);
                }
            }
        }],
        ['a push goes the whole way, however far the screen is', () => {
            const {state, behind: desktop} = EFFECTS.push;
            assertEqual(actorProps(state({}), [3840, 2160]).translation_y, 2160);
            assertEqual(actorProps(desktop({}), [3840, 2160]).translation_y, -2160);
            // without `full` a way is cut to what a window may travel
            assertEqual(actorProps({way: [0, 1], distance: 20}, [3840, 2160]).translation_y, 160);
        }],
        ['only a shader that starts in one place is told where', () => {
            for (const [name, {code, fromPoint}] of Object.entries(PROGRAMS))
                assertEqual(fromPoint, /fx_origin/.test(code), name);
            assert(PROGRAMS.circle.fromPoint && !PROGRAMS.portal.fromPoint);
        }],
        ['icon ranks: 0 to 1, one per icon, and every order puts the right icons first', () => {
            const layout = {count: 22, cols: 6};
            const first = r => r.indexOf(Math.min(...r));
            const last = r => r.indexOf(Math.max(...r));
            for (let order = 0; order < ORDERS.length; order++) {
                const r = ranks(order, layout, random(7));
                assertEqual(r.length, 22, `order ${order}`);
                assert(r.every(v => Number.isFinite(v) && v >= 0 && v <= 1), `order ${order} is out of 0..1`);
                assertEqual(Math.min(...r), 0);
                assertEqual(Math.max(...r), 1);
            }
            const reading = ranks(0, layout, random(1));
            assert(reading.every((v, i) => i === 0 || v > reading[i - 1]), 'reading order grows');
            // 4 rows of 6, the middle is between the columns 2 and 3 and the rows 1 and 2
            assert([8, 9, 14, 15].includes(first(ranks(1, layout, random(1)))), 'from the middle');
            assert([0, 5, 18].includes(last(ranks(1, layout, random(1)))), 'from the middle ends at a corner');
            assert([8, 9, 14, 15].includes(last(ranks(2, layout, random(1)))), 'towards the middle');
            assertEqual(first(ranks(3, layout, random(1))), 0, 'columns');
            assertEqual(last(ranks(4, layout, random(1))), 17, 'diagonal ends at the far corner: column 5 of row 2');
            // measured places: the icon nearest to the button goes first
            const points = Array.from({length: 22}, (_, i) => [(i % 6) * 100, Math.floor(i / 6) * 100]);
            assertEqual(first(ranks(6, {...layout, points, origin: [210, 450]}, random(1))), 20, 'from the button');
            assertEqual(first(ranks(6, {...layout, points, origin: [-300, -100]}, random(1))), 0, 'button at the top left');
        }],
        ['icon ranks: random, and the same again with the same seed', () => {
            const layout = {count: 22, cols: 6};
            const a = ranks(5, layout, random(11));
            assertEqual(JSON.stringify(a), JSON.stringify(ranks(5, layout, random(11))));
            assert(JSON.stringify(a) !== JSON.stringify(ranks(5, layout, random(12))), 'another seed is another order');
            assert(a.some((v, i) => i && v < a[i - 1]), 'not the reading order');
            // one icon and no icon do not break
            assertEqual(ranks(1, {count: 1, cols: 6}, random(1)).length, 1);
            assertEqual(ranks(5, {count: 0, cols: 6}, random(1)).length, 0);
        }],
        ['icon plans: finite, inside the time, and the last icon ends with it', () => {
            const ids = Object.keys(EFFECTS).filter(id => EFFECTS[id].icons);
            assert(ids.length >= 6, 'effects of icons');
            const points = Array.from({length: 22}, (_, i) => [(i % 6) * 100, Math.floor(i / 6) * 100]);
            for (const id of ids) {
                for (const options of extremes(id)) {
                    for (const layout of [{count: 22, cols: 6}, {count: 22, cols: 6, points, origin: [250, 450]}, {count: 1, cols: 6}]) {
                        for (const time of [100, 560, 3000]) {
                            for (const leaving of [false, true]) {
                                const plan = planIcons(id, options, layout, {time, leaving, resumed: false, rand: random(3)});
                                const what = `${id} ${JSON.stringify(options)} t=${time} leaving=${leaving}`;
                                assertEqual(plan.length, layout.count, what);
                                for (const {delay, duration, from, mode} of plan) {
                                    assert(Number.isFinite(delay) && delay >= 0, `${what}: delay ${delay}`);
                                    assert(Number.isFinite(duration) && duration > 0, `${what}: duration ${duration}`);
                                    assert(delay + duration <= time + 1, `${what}: ends at ${delay + duration}`);
                                    assert(/^EASE_/.test(mode), `${what}: mode ${mode}`);
                                    assert(Object.values(from).every(Number.isFinite), `${what}: from ${JSON.stringify(from)}`);
                                }
                                if (options.stagger === 0)
                                    assert(plan.every(p => p.delay === 0), `${what}: stagger 0 starts all at once`);
                            }
                        }
                    }
                }
            }
        }],
        ['icon plans: out is the way in backwards, and a cut-short effect turns round at once', () => {
            const layout = {count: 22, cols: 6};
            for (const id of Object.keys(EFFECTS).filter(e => EFFECTS[e].icons)) {
                const options = {...automaticOptions(id), stagger: 50};
                const run = (leaving, resumed = false) =>
                    planIcons(id, options, layout, {time: 600, leaving, resumed, rand: random(5)});
                const [inward, outward, resumed] = [run(false), run(true), run(true, true)];
                // 600 * 50 percent: what one icon waits in, the same icon waits less out
                inward.forEach((p, i) => assert(Math.abs(p.delay + outward[i].delay - 300) <= 1, `${id}/${i}: ${p.delay} + ${outward[i].delay}`));
                assert(resumed.every(p => p.delay === 0 && p.duration >= 90), `${id}: resumed ${JSON.stringify(resumed[0])}`);
                assert(resumed.every(p => p.duration <= 600), `${id}: resumed is no longer than the effect`);
            }
        }],
        ['icon plans: only the effects that need the places of the icons ask for them', () => {
            assert(needsPlaces('fountain', {}), 'fountain');
            assert(!needsPlaces('cascade', {order: 0}));
            assert(needsPlaces('cascade', {order: 6}), 'any effect from the button');
            assert(needsPlaces('rain', {order: 6}));
            assert(!needsPlaces('twirl', {order: 5}));
        }],
        ['closing Show Apps: the effect of the way in unless one of its own is chosen', () => {
            for (const name of ['appsScreen', 'apps']) {
                const {effectKey, timeKey, closeKey, closeEffectKey, closeTimeKey} = COMPONENTS[name];
                assertEqual(defaultOf(closeEffectKey), SAME, `${name}: default`);
                const same = pickClose(fakeSettings({[effectKey]: 'lamp', [timeKey]: 700}), name);
                assertEqual(`${same.id} ${same.time}`, 'lamp 700', `${name}: same effect, same time`);
                const own = pickClose(fakeSettings({[timeKey]: 700, [closeEffectKey]: 'dissolve'}), name);
                assertEqual(`${own.id} ${own.time}`, `dissolve ${EFFECTS.dissolve.time}`, `${name}: its own time`);
                const timed = pickClose(fakeSettings({[closeEffectKey]: 'dissolve', [closeTimeKey]: 900}), name);
                assertEqual(timed.time, 900, `${name}: time set`);
                assertEqual(pickClose(fakeSettings({[closeKey]: false}), name), null, `${name}: no way out`);
                assertEqual(pickClose(fakeSettings({[COMPONENTS[name].key]: false}), name), null, `${name}: off`);
                assertEqual(pickClose(fakeSettings({[closeEffectKey]: 'gone'}), name), null, `${name}: unknown`);
            }
        }],
        ['icon plans: from the button, the icons that are far go in the direction of it', () => {
            const points = Array.from({length: 18}, (_, i) => [(i % 6) * 100, Math.floor(i / 6) * 100]);
            const origin = [250, 800];
            const plan = planIcons('fountain', automaticOptions('fountain'), {count: 18, cols: 6, points, origin},
                {time: 600, leaving: false, resumed: false, rand: random(1)});
            plan.forEach(({from}, i) => {
                assertEqual(from.translation_x, origin[0] - points[i][0], `icon ${i} x`);
                assertEqual(from.translation_y, origin[1] - points[i][1], `icon ${i} y`);
            });
        }],
        ['screenFx: defers GNOME hideDone callback until after St.Adjustment.remove_transition returns (prevents libst GHashTable UAF SIGSEGV)', () => {
            const [, bytes] = GLib.file_get_contents(`${DIR}/src/windowFx/screenFx.js`);
            const src = new TextDecoder().decode(bytes);
            const start = src.indexOf('const done = () => {');
            const end = src.indexOf('};', start);
            assert(start > 0 && end > start, 'done() exists in screenFx.js');
            const body = src.slice(start, end);
            assert(!body.includes('stock(callback)'),
                'done() must not pass callback directly to stock(): onStopped fires synchronously inside st_adjustment_remove_transition');
            const rmIdx = body.indexOf("this._adj.remove_transition('value')");
            const cbIdx = body.indexOf('if (pending)');
            assert(rmIdx > 0 && cbIdx > rmIdx,
                'callback must run only after this._adj.remove_transition(\'value\') has returned');
        }],
    ];
}
