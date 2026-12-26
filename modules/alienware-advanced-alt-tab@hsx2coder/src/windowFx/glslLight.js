/**
 * GLSL bodies of the effects made of light, for glsl.js (see there for the
 * units and the rules at progress 0 and 1). Light is added on top of the
 * window: premultiplied, with little or no alpha of its own. It only shows
 * where the window has something, so none of these needs room around it.
 */

// a ring of light opens from the middle, with the window inside
export const PORTAL = `
vec2 d = p - (fx_rect.xy + 0.5 * fx_rect.zw);
float r = length(d);
float t = 1.0 - fx_progress;
float ragged = fx_noise(d / max(r, 1.0) * 2.5 + vec2(fx_seed, fx_progress * 5.0)) - 0.5;
float edge = (0.5 * length(fx_rect.zw) + fx_opt_rim + 20.0) * t * t * (3.0 - 2.0 * t)
           * (1.0 + 0.01 * fx_opt_ragged * ragged * fx_progress);
vec4 window = fx_sample(p);
float off = abs(r - edge);
float glow = max(0.0, 1.0 - off / fx_opt_rim);
glow *= glow * glow;
// at progress 0 they are out of reach, like the rim
float spark = step(0.97, fx_hash(floor(p / 3.0) + floor(fx_progress * 40.0)))
            * max(0.0, 1.0 - off / (2.0 * fx_opt_rim + 10.0)) * smoothstep(0.0, 0.1, fx_progress);
glow = min(glow + 0.8 * spark * spark, 1.0) * (1.0 - smoothstep(0.92, 1.0, fx_progress)) * window.a;
color = window * (1.0 - smoothstep(edge - 1.5, edge + 0.5, r));
color += vec4(mix(fx_color, vec3(1.0), glow * glow) * glow, 0.6 * glow);
`;

// a beam runs down; above it the window, below it a hologram of it
export const SCAN = `
vec4 window = fx_sample(p);
float t = 1.0 - fx_progress;
float beam = fx_rect.y + mix(-fx_opt_beam - 10.0, fx_rect.w + fx_opt_beam + 10.0, smoothstep(0.12, 1.0, t));
float grey = dot(window.rgb, vec3(0.30, 0.59, 0.11));
vec2 cell = abs(fract((p - fx_rect.xy) / fx_opt_grid) - 0.5);
float grid = step(0.5 - 1.0 / fx_opt_grid, max(cell.x, cell.y));
float ghost = smoothstep(0.0, 0.15, t) * window.a * (0.65 + 0.35 * step(0.5, fract(p.y / 4.0)))
            * (0.85 + 0.15 * fx_hash(vec2(floor(fx_progress * 40.0), fx_seed)));
vec4 hologram = vec4(fx_color * (0.15 + 0.6 * grey + 0.5 * grid), 0.45 + 0.3 * grid) * ghost;
float glow = max(0.0, 1.0 - abs(p.y - beam) / fx_opt_beam);
glow *= glow * glow * window.a;
color = mix(hologram, window, smoothstep(-1.0, 1.0, beam - p.y));
color += vec4(mix(fx_color, vec3(1.0), glow) * glow, 0.6 * glow);
`;

// an old television: down to a bright line, then to a dot
export const TUBE = `
vec2 centre = fx_rect.xy + 0.5 * fx_rect.zw;
vec2 d = p - centre;
float fall = min(fx_progress / 0.55, 1.0);
float tall = max(1.0 - fall * fall * (3.0 - 2.0 * fall), 0.003);
float wide = max(1.0 - smoothstep(0.5, 0.95, fx_progress), 0.002);
float hot = smoothstep(0.1, 0.5, fx_progress);
float left = 1.0 - smoothstep(0.93, 1.0, fx_progress);
color = fx_sample(centre + d / vec2(wide, tall));
color.rgb = mix(color.rgb, vec3(color.a), hot);
float glow = max(0.0, 1.0 - abs(d.y) / (fx_opt_glow + 0.5 * fx_rect.w * tall));
glow *= glow;
glow *= glow * hot * (1.0 - smoothstep(0.7, 1.05, abs(d.x) / (0.5 * fx_rect.z * wide + 12.0)));
color = (color + vec4(mix(fx_color, vec3(1.0), glow) * glow, 0.5 * glow)) * left;
`;

// columns of falling signs leave the window behind them
export const MATRIX = `
float tall = 1.5 * fx_opt_sign;
vec2 at = (p - fx_rect.xy) / vec2(fx_opt_sign, tall);
vec2 cell = floor(at);
float late = fx_hash(vec2(cell.x, fx_seed));
float t = 1.0 - fx_progress;
float behind = (1.6 * t - 0.6 * late) * (fx_rect.w + fx_opt_tail + 30.0) - cell.y * tall;
// signs of 5 x 7 dots, the same on both sides, like letters
vec2 bit = floor(fract(at) * vec2(6.0, 9.0));
float inside = step(bit.x, 4.5) * step(bit.y, 6.5);
bit.x = abs(bit.x - 2.0);
float lit = step(0.45, fx_hash(bit + cell * 7.3 + floor(t * 14.0 + late * 8.0))) * inside;
float tail = clamp(1.0 - behind / fx_opt_tail, 0.0, 1.0) * step(0.0, behind);
float shown = smoothstep(0.45 * fx_opt_tail, fx_opt_tail + 10.0, behind);
vec4 window = fx_sample(p);
color = window * shown;
color.a += 0.7 * step(0.0, behind) * (1.0 - shown) * window.a;
color.rgb += mix(fx_color, vec3(1.0), 0.2 + 0.8 * step(behind, tall)) * lit * tail * window.a;
`;

// bands slip sideways, the colours come apart and blocks drop out
export const GLITCH = `
float slot = floor(fx_progress * fx_opt_jumps);
float band = floor((p.y - fx_rect.y) / (10.0 + 40.0 * fx_hash(vec2(slot, fx_seed))));
float slip = 2.0 * fx_hash(vec2(band, slot + fx_seed)) - 1.0;
vec2 q = p + vec2(slip * slip * slip * fx_opt_slip * fx_progress, 0.0);
vec2 apart = vec2((4.0 + 14.0 * abs(slip)) * fx_progress, 0.0);
vec4 red = fx_sample(q + apart);
vec4 green = fx_sample(q);
vec4 blue = fx_sample(q - apart);
color = vec4(red.r, green.g, blue.b, max(green.a, max(red.a, blue.a)));
color.rgb *= 1.0 - 0.35 * fx_progress * step(0.5, fract(p.y / 4.0));
color.rgb += fx_color * color.a * step(0.86, abs(slip)) * 0.8 * fx_progress;
float gone = fx_hash(floor((p - fx_rect.xy) / vec2(70.0, 16.0)) + slot + fx_seed);
color *= step(smoothstep(0.35, 1.0, fx_progress) * 1.05, gone);
`;

// a band of light runs across the window
export const SHINE = `
vec2 way = vec2(0.86, 0.5);
float along = dot(p - fx_rect.xy, way) / dot(fx_rect.zw, way);
float wide = 0.01 * fx_opt_width;
float glow = max(0.0, 1.0 - abs(along - mix(1.01 + wide, -0.01 - wide, fx_progress)) / wide);
glow *= glow;
color = fx_sample(p);
// a tint, not only added light: that would not show on a white window
color.rgb = mix(color.rgb, mix(fx_color, vec3(1.0), glow * glow) * color.a, 0.01 * fx_opt_light * glow);
`;
