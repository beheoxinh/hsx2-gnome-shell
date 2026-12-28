/**
 * GLSL of the visualizer styles. Plain strings without GI imports.
 *
 * One rectangle is painted. Where there is no shape the output is fully
 * transparent: there is never a background.
 *
 * Kinds of style:
 * - slot: one shape per bar, `float av_sdf(vec2 q, float h, float hw)` gives
 *   the signed distance in px; q.x from the middle of the bar, q.y above the
 *   baseline, h the height of the bar, hw half its width
 * - curve: a line through the bar tops, `float av_paint(vec2 at, float slot,
 *   float high, out float dist)` gives the coverage
 * - scope: the same, for the waveform instead of the spectrum
 */

export const MAX_BARS = 192

export const LAYOUTS = ['bottom', 'center', 'reflection', 'arc', 'top']
export const PEAK_STYLES = ['none', 'line', 'dot']
export const COLOR_MODES = [
  'solid',
  'gradient-vertical',
  'gradient-horizontal',
  'rainbow',
  'level',
  'accent',
]

const COMMON = `
uniform float u_h[${MAX_BARS}];
uniform float u_p[${MAX_BARS}];
uniform vec4 u_size;   // width, height, bars, one device pixel
uniform vec4 u_shape;  // gap (share of a slot), min height, line width, block height
uniform vec4 u_form;   // roundness, layout, peak mark, colour mode
uniform vec4 u_fx;     // opacity, glow, fade, strength of the reflection
uniform vec4 u_hue;    // first hue, hues covered, animation phase, unused
uniform vec3 u_c1;
uniform vec3 u_c2;
uniform vec3 u_c3;
uniform vec4 u_peak;   // colour of the peak marks; a = 0: that of the bar

float av_box(vec2 p, vec2 half_size, float r) {
  vec2 q = abs(p) - half_size + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float av_cover(float d) {
  return clamp(0.5 - d / u_size.w, 0.0, 1.0);
}

float av_level(float i) {
  return u_h[int(clamp(i, 0.0, u_size.z - 1.0))];
}

float av_height(float i, float high) {
  return max(av_level(i) * high, u_shape.y);
}

// bars that meet their mirror image must not round off towards it
bool av_mirrored() {
  return int(u_form.y + 0.5) == 1;
}

vec3 av_ramp(float t) {
  return t < 0.5 ? mix(u_c1, u_c2, t * 2.0) : mix(u_c2, u_c3, t * 2.0 - 1.0);
}

vec3 av_hue(float t) {
  vec3 k = abs(fract(vec3(t) + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return mix(vec3(1.0), clamp(k - 1.0, 0.0, 1.0), 0.75);
}
`

// height (px) and slope of a Catmull-Rom curve through the bar tops
const CURVE = `
vec2 av_curve(float x, float slot, float high, float scale, float shift) {
  float t = x / slot - 0.5 + shift;
  float j = floor(t);
  float f = t - j;
  float p0 = av_height(j - 1.0, high) * scale;
  float p1 = av_height(j, high) * scale;
  float p2 = av_height(j + 1.0, high) * scale;
  float p3 = av_height(j + 2.0, high) * scale;
  float b = p2 - p0;
  float c = 2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3;
  float d = 3.0 * (p1 - p2) + p3 - p0;
  float top = 0.5 * (2.0 * p1 + f * (b + f * (c + f * d)));
  return vec2(max(top, 0.0), 0.5 * (b + f * (2.0 * c + 3.0 * f * d)) / slot);
}

// distance above the curve, along its normal
float av_above(float y, vec2 curve) {
  return (y - curve.x) / sqrt(1.0 + curve.y * curve.y);
}
`

// stacked cells: the distance to the nearest lit one
const STACK = `
float av_stack(float y, float h, float cell) {
  float pitch = cell + max(2.0, cell * 0.35);
  // half a gap, so the middle is spaced like the rest
  if (av_mirrored()) y -= 0.5 * (pitch - cell);
  float lit = ceil((h - cell * 0.5) / pitch) - 1.0;
  if (lit < 0.0) return 1e5;
  float k = clamp(floor(y / pitch), 0.0, lit);
  return y - k * pitch - cell * 0.5;
}
`

const slot = (body, extra = '') => ({
  kind: 'slot',
  code: `${extra}
float av_sdf(vec2 q, float h, float hw) {
  if (h < 0.5) return 1e5;
${body}
}
`,
})

const curve = (body, kind = 'curve') => ({
  kind,
  code: `${CURVE}
float av_paint(vec2 at, float slot, float high, out float dist) {
${body}
}
`,
})

export const STYLES = {
  bars: slot(`
  float r = min(min(hw, h) * u_form.x, h);
  return av_box(vec2(q.x, q.y - (h - r) * 0.5), vec2(hw, (h + r) * 0.5), r);`),

  capsules: slot(`
  float tall = max(h, 2.0 * hw);
  float low = av_mirrored() ? -hw : 0.0;
  return av_box(vec2(q.x, q.y - (tall + low) * 0.5), vec2(hw, (tall - low) * 0.5), hw);`),

  outline: slot(`
  float t = clamp(u_shape.z, 1.0, hw);
  float r = min(hw, h * 0.5) * u_form.x;
  float low = av_mirrored() ? -(r + t) : 0.0;
  float d = av_box(vec2(q.x, q.y - (h + low) * 0.5), vec2(hw, (h - low) * 0.5), r);
  return abs(d + t * 0.5) - t * 0.5;`),

  spikes: slot(`
  float side = (abs(q.x) - hw * (1.0 - q.y / h)) / sqrt(1.0 + hw * hw / (h * h));
  return max(side, q.y - h);`),

  needles: slot(`
  float t = min(u_shape.z, 2.0 * hw) * 0.5;
  float low = av_mirrored() ? -t : 0.0;
  float stem = av_box(vec2(q.x, q.y - (h + low) * 0.5), vec2(t, (h - low) * 0.5), t);
  float head = min(hw, t * 2.5 + 1.0);
  return min(stem, length(vec2(q.x, q.y - max(h - head, head))) - head);`),

  blocks: slot(
    `
  float cell = u_shape.w;
  float y = av_stack(q.y, h, cell);
  return av_box(vec2(q.x, y), vec2(hw, cell * 0.5), min(hw, cell * 0.5) * u_form.x);`,
    STACK,
  ),

  dots: slot(
    `
  return length(vec2(q.x, av_stack(q.y, h, 2.0 * hw))) - hw;`,
    STACK,
  ),

  diamonds: slot(
    `
  float y = av_stack(q.y, h, 2.0 * hw);
  return (abs(q.x) + abs(y) - hw) * 0.7071;`,
    STACK,
  ),

  beads: slot(`
  return length(vec2(q.x, q.y - max(h - hw, hw))) - hw;`),

  wave: curve(`
  vec2 c = av_curve(at.x, slot, high, 1.0, 0.0);
  float d = av_above(at.y, c);
  dist = 1e5;
  if (c.x < 0.5) return 0.0;
  dist = abs(d) - u_shape.z * 0.5;
  float fill = 0.45 * av_cover(d) * (0.3 + 0.7 * clamp(at.y / c.x, 0.0, 1.0));
  return max(av_cover(dist), fill);`),

  line: curve(`
  vec2 c = av_curve(at.x, slot, high, 1.0, 0.0);
  dist = c.x < 0.5 ? 1e5 : abs(av_above(at.y, c)) - u_shape.z * 0.5;
  return av_cover(dist);`),

  mountain: curve(`
  vec2 c = av_curve(at.x, slot, high, 1.0, 0.0);
  dist = c.x < 0.5 ? 1e5 : av_above(at.y, c);
  return av_cover(dist);`),

  layers: curve(`
  float a = 0.0;
  dist = 1e5;
  for (int k = 0; k < 3; k++) {
    float n = float(k);
    vec2 c = av_curve(at.x, slot, high, 1.0 - 0.26 * n, 2.5 * n);
    if (c.x < 0.5) continue;
    float d = av_above(at.y, c);
    dist = min(dist, d);
    a += (1.0 - a) * 0.42 * av_cover(d);
    a = max(a, 0.8 * av_cover(abs(d) - 0.6));
  }
  return a;`),

  strings: curve(`
  float a = 0.0;
  dist = 1e5;
  for (int k = 0; k < 5; k++) {
    float part = 1.0 - 0.2 * float(k);
    vec2 c = av_curve(at.x, slot, high, part, 0.0);
    if (c.x < 0.5) continue;
    float d = abs(av_above(at.y, c)) - u_shape.z * 0.5;
    dist = min(dist, d);
    a = max(a, av_cover(d) * (0.3 + 0.7 * part));
  }
  return a;`),

  scope: curve(
    `
  // u_h holds samples from -1 to 1 around the middle
  float t = clamp(at.x / slot - 0.5, 0.0, u_size.z - 1.0);
  float i = floor(t);
  float y0 = av_level(i);
  float y1 = av_level(i + 1.0);
  float amp = high * 0.5 - u_shape.z;
  vec2 c = vec2(high * 0.5 + mix(y0, y1, t - i) * amp, (y1 - y0) * amp / slot);
  dist = abs(av_above(at.y, c)) - u_shape.z * 0.5;
  return av_cover(dist);`,
    'scope',
  ),
}

// puts the point into "along the baseline" and "above it", per layout
const MAIN_START = `
vec2 tc = cogl_tex_coord_in[0].xy;
float wide = u_size.x;
float high = u_size.y;
float n = u_size.z;
vec2 at = vec2(tc.x, high - tc.y);
float span = wide;
float stretch = 1.0;
float dim = 1.0;
int layout_mode = int(u_form.y + 0.5);
`

const layoutCode = (kind) => `
if (layout_mode == 1) {
  ${kind === 'scope' ? '// a waveform has its own middle' : 'high *= 0.5;\n  at.y = abs(at.y - high);'}
} else if (layout_mode == 2) {
  float base = floor(high * 0.3);
  high -= base;
  if (at.y >= base) {
    at.y -= base;
  } else {
    dim = u_fx.w * at.y / base;
    at.y = (base - at.y) * high / base;
  }
} else if (layout_mode == 3) {
  // round the upper half of a circle, low notes on the left
  vec2 o = vec2(at.x - wide * 0.5, at.y);
  float radius = length(o);
  float outer = min(high, wide * 0.5);
  float inner = outer * 0.42;
  span = 3.14159265 * inner;
  at = vec2((1.0 - atan(o.y, o.x) / 3.14159265) * span, radius - inner);
  stretch = radius / inner;
  high = outer - inner;
} else if (layout_mode == 4) {
  at.y = high - at.y;
}
// the tips stay clear of the edge, or their line and glow are cut off
float glow_radius = 2.0 + 10.0 * u_fx.y;
high -= (u_fx.y > 0.0 ? glow_radius : 0.0) + ${kind === 'curve' ? 'u_shape.z * 0.5' : '0.0'};
float slot = span / n;
float i = clamp(floor(at.x / slot), 0.0, n - 1.0);
`

const SLOT_BODY = `
float hw = max(0.5 * slot * (1.0 - u_shape.x), 0.5);
float d = 1e5;
// neighbours only matter to the glow, which reaches into the gaps
for (int k = -1; k <= 1; k++) {
  if (k != 0 && u_fx.y <= 0.0) continue;
  float j = i + float(k);
  if (j < 0.0 || j > n - 1.0) continue;
  vec2 q = vec2((at.x - (j + 0.5) * slot) * stretch, at.y);
  d = min(d, av_sdf(q, av_height(j, high), hw));
}
d = max(d, -at.y);
float a = av_cover(d);
float mark_a = 0.0;
int mark = int(u_form.z + 0.5);
float level = u_p[int(i)] * high;
if (mark > 0 && level > 1.0) {
  vec2 q = vec2((at.x - (i + 0.5) * slot) * stretch, at.y);
  float y = min(level + 3.0, high - 1.0);
  float md = mark == 1 ? av_box(vec2(q.x, q.y - y), vec2(hw, 1.0), 0.5)
                       : length(vec2(q.x, q.y - y)) - clamp(hw, 1.5, 4.0);
  mark_a = av_cover(md);
}
`

const CURVE_BODY = `
float d = 1e5;
float a = at.y < 0.0 ? 0.0 : av_paint(vec2(at.x, at.y), slot, high, d);
float mark_a = 0.0;
`

const MAIN_END = `
float along = clamp(at.x / span, 0.0, 1.0);
float up = clamp(at.y / max(high, 1.0), 0.0, 1.0);
int mode = int(u_form.w + 0.5);
// gradients slide to and fro when animated
float slide = abs(fract((along + u_hue.z) * 0.5) * 2.0 - 1.0);
vec3 color = u_c1;
if (mode == 1)
  color = av_ramp(up);
else if (mode == 2)
  color = av_ramp(u_hue.z > 0.0 ? slide : along);
else if (mode == 3)
  color = av_hue(u_hue.x + u_hue.y * along + u_hue.z);
else if (mode == 4)
  color = av_ramp(clamp(av_level(i), 0.0, 1.0));

// a bell curve: it ends soon, or the gaps fill up into something like a background
float reach = max(d, 0.0) / glow_radius;
float halo = u_fx.y > 0.0 ? 0.65 * u_fx.y * exp(-reach * reach) : 0.0;
float alpha = max(a, halo);
if (mark_a > alpha) {
  alpha = mark_a;
  if (u_peak.a > 0.0) color = u_peak.rgb;
}
if (u_fx.z > 0.0) alpha *= 1.0 - u_fx.z * (1.0 - up);
else if (u_fx.z < 0.0) alpha *= 1.0 + u_fx.z * up;
alpha *= dim * u_fx.x;
cogl_color_out = vec4(color * alpha, alpha);
`

/** @returns {{declarations: string, code: string, kind: string}} */
export function fragmentFor(name) {
  const style = STYLES[name] ?? STYLES.bars
  const body = style.kind === 'slot' ? SLOT_BODY : CURVE_BODY
  return {
    kind: style.kind,
    declarations: COMMON + style.code,
    code: MAIN_START + layoutCode(style.kind) + body + MAIN_END,
  }
}
