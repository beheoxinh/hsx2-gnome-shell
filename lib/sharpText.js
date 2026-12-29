/**
 * Small label text that stays crisp on a monitor with a fractional scale.
 *
 * Shell text is rasterised at the next whole scale (2 for 133 %) and shrunk
 * while painting, which leaves soft edges. A fragment shader on the text actor
 * puts the edge contrast back: same font, size and layout. It is a plain
 * Clutter.ShaderEffect, so no JavaScript runs while painting.
 */
import Clutter from 'gi://Clutter';

const EFFECT = 'hsx-sharp-text';

// Unsharp mask one screen pixel wide, then a mild contrast curve, both on the
// coverage only so the ink keeps its colour.
const SOURCE = `
uniform sampler2D tex;
void main() {
    vec2 uv = cogl_tex_coord_in[0].st;
    vec2 d = fwidth(uv);
    vec4 c = texture2D(tex, uv);
    float around = (texture2D(tex, uv + vec2(d.x, 0.0)).a + texture2D(tex, uv - vec2(d.x, 0.0)).a
        + texture2D(tex, uv + vec2(0.0, d.y)).a + texture2D(tex, uv - vec2(0.0, d.y)).a) / 4.0;
    float a = c.a + (c.a - around) * 0.45;
    a = clamp((a - 0.5) * 1.2 + 0.5, 0.0, 1.0);
    cogl_color_out = vec4(c.rgb / max(c.a, 0.001) * a, a) * cogl_color_in;
}`;

/**
 * Call it again when the label moves to another monitor.
 *
 * @param {St.Label} label
 * @param {{index: number}} monitor where the label is shown
 */
export function sharpenText(label, monitor) {
    const text = label.clutter_text;
    const scale = global.display.get_monitor_scale(monitor.index);
    // with a whole scale the raster is shown as it is
    const wanted = Math.abs(scale - Math.round(scale)) > 0.01;
    if (wanted === Boolean(text.get_effect(EFFECT)))
        return;
    if (!wanted) {
        text.remove_effect_by_name(EFFECT);
        return;
    }
    const effect = new Clutter.ShaderEffect();
    effect.set_shader_source(SOURCE);
    text.add_effect_with_name(EFFECT, effect);
}
