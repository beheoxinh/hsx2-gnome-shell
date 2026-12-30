/**
 * GLSL of the shader effects: what they share, the ones that take the window
 * apart, and the table of all programs. The others are in glslLight.js and
 * glslShape.js. Text and numbers only, no shell imports.
 *
 * Units are logical px with the origin at the top left of the texture, which
 * is the window plus `pad` px on every side. progress 0 must give back the
 * window unchanged and 1 must give nothing, whatever the options are:
 * fx_opt_<name> is the option <name> of the effect in options.js.
 *
 * Colours stay premultiplied from the texture to the screen. The blend string
 * in shell-glsl-effect.c reads like straight alpha, but that is not what GNOME
 * 50 draws (measured: vec4(0.5, 0, 0, 0.5) on blue gives 128, 0, 127), and
 * dividing by alpha puts a bright line around the window.
 */

import {GLITCH, MATRIX, PORTAL, SCAN, SHINE, TUBE} from './glslLight.js';
import {
    BLINDS, HEXAGONS, JELLY, PLANE, PLANE_DECLARATIONS, RIPPLE, ROLL, SHOCK,
} from './glslShape.js';
import {automaticOptions} from './options.js';
import {createTurn} from './plane.js';

const COMMON = `
uniform sampler2D fx_window_texture;
uniform float fx_progress;
uniform vec2 fx_size;
uniform vec4 fx_rect;
uniform float fx_grain;
uniform float fx_square;
uniform vec3 fx_color;
uniform float fx_seed;

float fx_hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float fx_noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fx_hash(i), fx_hash(i + vec2(1.0, 0.0)), f.x),
             mix(fx_hash(i + vec2(0.0, 1.0)), fx_hash(i + vec2(1.0, 1.0)), f.x), f.y);
}

vec4 fx_sample(vec2 p) {
  return texture2D(fx_window_texture, p / fx_size);
}

// how far v is from the middle of a grain: 0.5 on its edge
float fx_reach(vec2 v) {
  return mix(length(v), max(abs(v.x), abs(v.y)), fx_square);
}
`;

const BEGIN = `
vec2 p = cogl_tex_coord_in[0].xy * fx_size;
vec4 color = vec4(0.0);
`;

const EMIT = `
cogl_color_out = color * cogl_color_in.a;
`;

// a grain shrinks away when `t` passes its noise value; whole clumps go first
const DISSOLVE = `
vec2 g = p / fx_grain;
float n = mix(fx_noise(((floor(g) + 0.5) * fx_grain + fx_seed) / fx_opt_clumps), fx_hash(floor(g) + fx_seed), 0.5);
float t = fx_progress * 1.45;
float radius = 0.85 * smoothstep(t - 0.45, t, n);
color = fx_sample(p) * (1.0 - smoothstep(radius - 0.12, radius, fx_reach(fract(g) - 0.5)));
`;

const BURN = `
float n = 0.65 * fx_noise((p + fx_seed) / fx_opt_clumps) + 0.25 * fx_noise((p + fx_seed) * 4.0 / fx_opt_clumps)
        + 0.10 * fx_hash(floor(p / fx_grain) + fx_seed);
float t = fx_progress * 1.2;
float d = n - t + 0.2;
color = fx_sample(p);
float keep = smoothstep(0.0, 0.03, d);
// at progress 0 the smallest d is 0.2: outside both the glow and the char
float glow = 1.0 - smoothstep(0.0, max(0.001 * fx_opt_ember, 0.001), d);
float burnt = 1.0 - smoothstep(0.05, 0.19, d);
vec3 ember = mix(vec3(1.0, 0.25, 0.02), vec3(1.0, 0.85, 0.35), glow);
color.rgb *= 1.0 - 0.75 * burnt;
color.rgb += ember * glow * glow * color.a;
color *= keep;
`;

/**
 * Particles. The window is cut in grains and each grain belongs to one of
 * LAYERS layers. A layer has one start delay and one velocity, so for a pixel
 * p the grain now covering it can be solved for exactly instead of drawing
 * every particle:
 *
 *   blow:  q = p - v * age^2,  age = c - dot(g, q)   (g: start time gradient)
 *          => k age^2 - age + A = 0,  k = dot(g, v),  A = c - dot(g, p)
 *          v points where the start comes from, so k <= 0: always one root
 *   burst: q = centre + rotate(p - centre) / grow
 *
 * What is the same for a whole layer comes in fx_layer, computed once in JS
 * by createParticles(). The texture is read only for the layer that owns the
 * grain, and pixels not reached yet leave before the loop.
 */
export const LAYERS = 8;

const PARTICLES_DECLARATIONS = `
uniform vec4 fx_layer[${LAYERS}];
`;

const BLOW_DECLARATIONS = `${PARTICLES_DECLARATIONS}
uniform vec2 fx_front;
uniform float fx_front_start;
uniform float fx_clock_end;
`;

// the grain of layer i at q, `age` 0..1 into its flight
const GRAIN = `
    vec2 r = q - fx_rect.xy;
    if (r.x < -2.0 || r.y < -2.0 || r.x > fx_rect.z + 2.0 || r.y > fx_rect.w + 2.0)
      continue;
    vec2 g = q / fx_grain;
    if (int(fx_hash(floor(g) + fx_seed) * ${LAYERS}.0) != i)
      continue;
    // all of its square at rest, a shrinking dot or square in flight
    float radius = mix(0.95, 0.12, sqrt(age));
    float alpha = (1.0 - smoothstep(radius - 0.12, radius, fx_reach(fract(g) - 0.5)))
                * (1.0 - smoothstep(0.45, 1.0, age));
    color += (1.0 - color.a) * alpha * fx_sample(q);
    if (color.a > 0.98)
      break;
`;

// as GRAIN, but triangles with a bright edge, like broken glass
const SHARD = `
    vec2 r = q - fx_rect.xy;
    if (r.x < -2.0 || r.y < -2.0 || r.x > fx_rect.z + 2.0 || r.y > fx_rect.w + 2.0)
      continue;
    vec2 g = r / (50.0 + 2.0 * fx_grain);
    g = vec2(g.x - 0.5 * g.y, 1.1547 * g.y);
    vec2 f = fract(g);
    float upper = step(1.0, f.x + f.y);
    if (int(fx_hash(floor(g) + upper * vec2(17.3, 5.1) + fx_seed) * ${LAYERS}.0) != i)
      continue;
    f = mix(f, 1.0 - f, upper);
    // 0 on the edges, 1/3 in the middle
    float inside = min(min(f.x, f.y), 1.0 - f.x - f.y);
    float cut = mix(-0.02, 0.16, age);
    float alpha = smoothstep(cut, cut + 0.02, inside) * (1.0 - smoothstep(0.5, 1.0, age));
    vec4 piece = fx_sample(q);
    piece.rgb += 0.45 * piece.a * (1.0 - smoothstep(cut + 0.02, cut + 0.05, inside)) * min(age * 5.0, 1.0);
    color += (1.0 - color.a) * alpha * piece;
    if (color.a > 0.98)
      break;
`;

// nothing may end in a straight cut at the border of the texture
const SOFT_BORDER = `
  vec2 border = smoothstep(vec2(0.0), vec2(24.0), min(p, fx_size - p));
  vec2 inside = step(fx_rect.xy, p) * step(p, fx_rect.xy + fx_rect.zw);
  color *= max(border.x * border.y, inside.x * inside.y);
`;

// fx_layer: velocity, start, k
const BLOW = `
float reached = fx_progress * fx_clock_end - fx_front_start - dot(fx_front, p);
if (reached <= 0.0) {
  color = fx_sample(p);
} else {
  for (int i = 0; i < ${LAYERS}; i++) {
    vec4 l = fx_layer[i];
    float a = max(reached - l.z, 0.0);
    float age = 2.0 * a / (1.0 + sqrt(1.0 - 4.0 * l.w * a));
    if (age >= 1.0)
      continue;
    vec2 q = p - l.xy * age * age;
${GRAIN}
  }
${SOFT_BORDER}
}
`;

// fx_layer: cos / grow, sin / grow, age, fall in px
const burst = piece => `
if (fx_progress <= 0.0) {
  color = fx_sample(p);
} else {
  vec2 centre = fx_rect.xy + 0.5 * fx_rect.zw;
  for (int i = 0; i < ${LAYERS}; i++) {
    vec4 l = fx_layer[i];
    float age = l.z;
    if (age >= 1.0)
      continue;
    vec2 d = p - centre - vec2(0.0, l.w);
    vec2 q = centre + vec2(l.x * d.x + l.y * d.y, l.x * d.y - l.y * d.x);
${piece}
  }
${SOFT_BORDER}
}
`;

const MOSAIC = `
float size = max(1.0, fx_opt_tile * fx_progress * fx_progress);
vec2 q = size > 1.5 ? (floor((p - fx_rect.xy) / size) + 0.5) * size + fx_rect.xy : p;
float gone = fx_hash(floor((p - fx_rect.xy) / size) + fx_seed);
float t = smoothstep(0.35, 1.0, fx_progress) * 1.2;
color = fx_sample(q) * smoothstep(t - 0.2, t, gone);
`;

const MELT = `
float column = floor(p.x / max(2.0, fx_grain));
float uneven = 0.01 * fx_opt_uneven;
float late = uneven * fx_noise(vec2(column * 0.11, fx_seed)) + 0.15 * fx_hash(vec2(column, fx_seed));
float flow = max(0.0, fx_progress * (1.15 + uneven) - late);
float y = p.y - flow * flow * fx_rect.w * 1.02;
color = y < fx_rect.y - 2.0 ? vec4(0.0) : fx_sample(vec2(p.x, y));
color *= 1.0 - smoothstep(0.75, 1.0, fx_progress);
`;

// a circle about fx_origin: all of the window at 0, nothing at 1, with light on its edge
const CIRCLE = `
vec2 far = max(fx_origin - fx_rect.xy, fx_rect.xy + fx_rect.zw - fx_origin);
float t = fx_progress * fx_progress * (3.0 - 2.0 * fx_progress);
float radius = (1.0 - t) * (length(far) + fx_opt_edge);
float d = length(p - fx_origin);
color = fx_sample(p) * (1.0 - smoothstep(radius - fx_opt_edge, radius, d));
float rim = smoothstep(radius - 3.0 * fx_opt_edge, radius - fx_opt_edge, d) * smoothstep(0.0, 0.1, fx_progress);
color.rgb += fx_color * (rim * color.a * 0.01 * fx_opt_glow);
`;

const CIRCLE_DECLARATIONS = `
uniform vec2 fx_origin;
`;

/** names of the options a shader reads */
const optionsIn = body => [...new Set([...body.matchAll(/fx_opt_(\w+)/g)].map(([, name]) => name))];

const program = (body, declarations = '', pad = 0) => {
    const options = optionsIn(body);
    const uniforms = options.map(name => `uniform float fx_opt_${name};\n`).join('');
    const fromPoint = body.includes('fx_origin');
    return {declarations: COMMON + uniforms + declarations, code: BEGIN + body + EMIT, pad, options, fromPoint};
};

/** `pad` is the room around the window, px, or a function from the options to it */
export const PROGRAMS = {
    dissolve: program(DISSOLVE),
    burn: program(BURN),
    mosaic: program(MOSAIC),
    melt: program(MELT),
    circle: program(CIRCLE, CIRCLE_DECLARATIONS),
    blow: program(BLOW, BLOW_DECLARATIONS, ({distance}) => Math.max(120, Math.min(280, 0.8 * distance))),
    burst: program(burst(GRAIN), PARTICLES_DECLARATIONS, 120),
    shatter: program(burst(SHARD), PARTICLES_DECLARATIONS, 120),
    portal: program(PORTAL),
    scan: program(SCAN),
    tube: program(TUBE),
    matrix: program(MATRIX),
    glitch: program(GLITCH, '', ({slip}) => Math.max(80, 0.6 * slip)),
    shine: program(SHINE),
    ripple: program(RIPPLE, '', ({height}) => height + 4),
    shock: program(SHOCK),
    jelly: program(JELLY, '', ({height}) => height + 4),
    hexagons: program(HEXAGONS),
    blinds: program(BLINDS),
    roll: program(ROLL),
    plane: program(PLANE, PLANE_DECLARATIONS, 120),
};

/** `shader` of catalog.js -> program, where the two differ */
const SHARED = {
    dust: 'blow', smoke: 'blow', scatter: 'burst', vortex: 'burst',
    flip: 'plane', flipBack: 'plane', swing: 'plane', tip: 'plane',
};
export const programOf = shader => SHARED[shader] ?? shader;

/** share of the clock over which the layers start */
const DELAY = 0.35;
/** share of the clock the start needs to cross the window */
const SPAN = 1.1;

const DEG = Math.PI / 180;

/** `tumble` is how far the layers turn at random, `swirl` all of them the same way */
const BURSTS = {
    scatter: ({distance, turn}) => ({spread: distance / 100, swirl: 0, tumble: 2 * turn * DEG, fall: 0}),
    vortex: ({turn}) => ({spread: -1, swirl: turn * DEG, tumble: 0.5, fall: 0}),
    shatter: ({distance, fall}) => ({spread: distance / 100, swirl: 0, tumble: 0.5, fall}),
};

/**
 * The layers of a particle effect.
 *
 * @param {string} shader - dust, smoke, scatter, vortex or shatter
 * @param {number[]} rect - window in the texture: x, y, width, height
 * @param {'left'|'right'} direction - where dust is blown to
 * @param {object} options - of the effect, from options.js
 * @param {Function} random - 0..1, Math.random outside the tests
 * @returns {{uniforms: object, uniformsAt: Function|null}|null} `uniformsAt`
 *   gives the uniforms that change with the progress; null for the effects
 *   without particles
 */
export function createParticles(shader, rect, direction, options = automaticOptions(shader), random = Math.random) {
    const [x, y, width, height] = rect;
    const layers = Array.from({length: LAYERS}, () =>
        ({start: DELAY * random(), speed: random(), side: random() - 0.5, turn: random()}));

    if (shader in BURSTS) {
        const {spread, swirl, tumble, fall} = BURSTS[shader](options);
        const layersAt = progress => layers.flatMap(({start, speed, side, turn}) => {
            const age = Math.max(progress * (1 + DELAY) - start, 0);
            const grow = Math.max(1 + spread * (0.5 + 0.5 * speed) * age * age, 0.02);
            const angle = swirl * (0.6 + 0.4 * turn) * age * age + side * tumble * age;
            return [Math.cos(angle) / grow, Math.sin(angle) / grow, age, fall * age * age];
        });
        return {uniforms: {}, uniformsAt: progress => ({fx_layer: layersAt(progress)})};
    }

    // the start enters at the edge the wind blows towards
    const {distance} = options;
    let wind, front, frontStart;
    if (shader === 'smoke') {
        wind = [0, -distance];
        front = [0, SPAN / height];
        frontStart = -front[1] * y;
    } else if (shader === 'dust') {
        const left = direction === 'left';
        wind = [left ? -distance : distance, -0.3 * distance];
        front = [(left ? 1 : -1) * SPAN / width, 0];
        frontStart = -front[0] * (left ? x : x + width);
    } else {
        return null;
    }
    const flat = layers.flatMap(({start, speed, side}) => {
        const along = 0.4 + 0.6 * speed;
        const aside = side * options.spread / 100;
        const vx = wind[0] * along - wind[1] * aside;
        const vy = wind[1] * along + wind[0] * aside;
        return [vx, vy, start, Math.min(front[0] * vx + front[1] * vy, 0)];
    });
    return {
        uniforms: {
            fx_front: front, fx_front_start: [frontStart], fx_clock_end: [1 + DELAY + SPAN],
            fx_layer: flat,
        },
        uniformsAt: null,
    };
}

/** What only some shaders need, as from createParticles(). */
export function extraUniforms(shader, rect, direction, options) {
    return createParticles(shader, rect, direction, options) ?? createTurn(shader, rect, options) ??
        {uniforms: {}, uniformsAt: null};
}
