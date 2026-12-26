/**
 * GLSL bodies of the effects that bend, turn or tile the window, for glsl.js
 * (see there for the units and the rules at progress 0 and 1). All of them ask
 * "what is at this pixel now", so each costs one texture read.
 */

const PI = Math.PI;

// seen through moving water; the middle comes up first
export const RIPPLE = `
vec2 d = p - (fx_rect.xy + 0.5 * fx_rect.zw);
float r = length(d);
// calm in the very middle, where the directions meet
float wave = sin(r * ${(2 * PI).toFixed(4)} / fx_opt_length + fx_progress * 24.0) * fx_progress * smoothstep(0.0, 90.0, r);
color = fx_sample(p + d / max(r, 1.0) * wave * fx_opt_height);
color.rgb = min(color.rgb * (1.0 + 0.5 * wave), vec3(color.a));
float shore = (1.0 - fx_progress) * 1.5;
color *= 1.0 - smoothstep(shore - 0.45, shore, r / (0.5 * length(fx_rect.zw)));
`;

// one wave runs outwards from the middle
export const SHOCK = `
vec2 d = p - (fx_rect.xy + 0.5 * fx_rect.zw);
float r = length(d);
float t = 1.0 - fx_progress;
float x = (r - mix(-fx_opt_width, 0.5 * length(fx_rect.zw) + fx_opt_width, t * (2.0 - t))) / fx_opt_width;
float ring = max(0.0, 1.0 - x * x);
ring *= ring * smoothstep(0.0, 0.25, fx_progress);
color = fx_sample(p - d / max(r, 1.0) * ring * fx_opt_height);
color.rgb = mix(color.rgb, mix(fx_color, vec3(1.0), 0.4) * color.a, 0.35 * ring);
`;

// the edges bow in and out while the corners stay
export const JELLY = `
vec2 centre = fx_rect.xy + 0.5 * fx_rect.zw;
vec2 u = (p - centre) / (0.5 * fx_rect.zw);
float bow = sin((1.0 - fx_progress) * ${PI.toFixed(4)} * fx_opt_swings) * fx_progress * fx_progress * fx_opt_height;
color = fx_sample(p + bow * vec2(u.x * (1.0 - u.y * u.y), -u.y * (1.0 - u.x * u.x)));
`;

// tiles that grow from the middle of the window outwards
export const HEXAGONS = `
vec2 s = vec2(1.0, 1.7320508);
float size = 26.0 + 2.0 * fx_grain;
vec2 h = (p - fx_rect.xy) / size;
vec4 cells = floor(vec4(h, h - vec2(0.5, 1.0)) / s.xyxy) + 0.5;
vec4 both = vec4(h - cells.xy * s, h - (cells.zw + 0.5) * s);
bool first = dot(both.xy, both.xy) < dot(both.zw, both.zw);
vec2 inside = abs(first ? both.xy : both.zw);
vec2 id = first ? cells.xy : cells.zw + 0.5;
float far = length(id * s * size - 0.5 * fx_rect.zw) / (0.5 * length(fx_rect.zw));
float stagger = 0.01 * fx_opt_stagger;
float late = stagger * (1.0 - min(far, 1.0)) + 0.25 * fx_hash(id + fx_seed);
float t = clamp(fx_progress * (1.25 + stagger) - late, 0.0, 1.0);
float edge = mix(0.56, -0.05, t * t);
float reach = max(dot(inside, s * 0.5), inside.x);
float rim = (1.0 - smoothstep(0.0, 0.07, abs(reach - edge + 0.03))) * smoothstep(0.0, 0.1, t) * (1.0 - t);
vec4 window = fx_sample(p);
color = window * (1.0 - smoothstep(edge - 0.03, edge, reach));
color += vec4(fx_color * rim, 0.5 * rim) * window.a;
`;

// upright slats that turn one after the other
export const BLINDS = `
float count = fx_opt_slats > 0.5 ? fx_opt_slats : clamp(floor(fx_rect.z / 90.0), 4.0, 14.0);
float wide = fx_rect.z / count;
float at = (p.x - fx_rect.x) / wide;
float slat = clamp(floor(at), 0.0, count - 1.0);
float t = clamp(fx_progress * 1.6 - 0.6 * slat / max(count - 1.0, 1.0), 0.0, 1.0);
float turn = t * t * (3.0 - 2.0 * t) * ${(PI / 2).toFixed(4)};
float x = at - slat - 0.5;
float u = x / max(cos(turn) - x * sin(turn) * 0.7, 0.001);
float middle = fx_rect.y + 0.5 * fx_rect.w;
vec2 q = vec2(fx_rect.x + (slat + 0.5 + u) * wide, middle + (p.y - middle) * (1.0 + 0.12 * u * sin(turn)));
if (t <= 0.0)
  color = fx_sample(p);
else if (t < 1.0 && abs(u) <= 0.5)
  color = fx_sample(q) * vec4(vec3(mix(0.35, 1.0, cos(turn))), 1.0);
`;

// a poster on a roll: s is how much paper lies between the axis and the pixel
export const ROLL = `
float radius = fx_opt_radius;
float axis = fx_rect.y + mix(fx_rect.w + radius, -radius, fx_progress);
float dy = p.y - axis;
if (dy < -radius) {
  color = fx_sample(p);
  color.rgb *= 1.0 - 0.35 * smoothstep(-radius - 34.0, -radius, dy) * min(fx_progress * 12.0, 1.0);
} else if (dy <= radius && fx_progress > 0.0) {
  float s = radius * (${PI.toFixed(4)} - asin(clamp(dy / radius, -1.0, 1.0)));
  float light = sqrt(max(0.0, 1.0 - dy * dy / (radius * radius)));
  color = fx_sample(vec2(p.x, axis + s));
  color.rgb = mix(color.rgb, vec3(0.92 * color.a), 0.55) * (0.45 + 0.55 * light);
}
color *= 1.0 - smoothstep(0.94, 1.0, fx_progress);
`;

// the window as a plane in space, turned in plane.js
export const PLANE_DECLARATIONS = `
uniform vec3 fx_plane[3];
uniform vec2 fx_pivot;
uniform vec2 fx_shade;
`;
export const PLANE = `
vec3 h = vec3(p - fx_pivot, 1.0);
float depth = dot(fx_plane[2], h);
if (fx_shade.y > 0.0 && depth > 0.0) {
  color = fx_sample(fx_pivot + vec2(dot(fx_plane[0], h), dot(fx_plane[1], h)) / depth) * fx_shade.y;
  color.rgb *= fx_shade.x;
}
`;
