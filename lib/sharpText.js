/**
 * Small label text that stays crisp on a monitor with a fractional scale.
 *
 * Shell text is rasterised at the next whole scale (2 for 133 %) and shrunk
 * while painting, which leaves soft edges. A fragment shader on the text actor
 * puts the edge contrast back: same font, size and layout. It is a
 * Shell.GLSLEffect subclass, so no JavaScript runs while painting.
 *
 * Shell.GLSLEffect builds one Cogl pipeline (and one compiled program) per
 * GObject class, shared by every instance. A fresh Clutter.ShaderEffect per
 * label used to compile a separate program for each one (Cogl warns past 50).
 */
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

const EFFECT = 'hsx-sharp-text';

// Unsharp mask one screen pixel wide, then a mild contrast curve, both on the
// coverage only so the ink keeps its colour. Sampler uniforms default to
// texture unit 0, which is where Shell binds the actor's offscreen texture.
const DECLARATIONS = `
uniform sampler2D sharp_texture;
`;

const CODE = `
vec2 uv = cogl_tex_coord_in[0].xy;
vec2 d = fwidth(uv);
vec4 c = texture2D(sharp_texture, uv);
float around = (texture2D(sharp_texture, uv + vec2(d.x, 0.0)).a + texture2D(sharp_texture, uv - vec2(d.x, 0.0)).a
    + texture2D(sharp_texture, uv + vec2(0.0, d.y)).a + texture2D(sharp_texture, uv - vec2(0.0, d.y)).a) / 4.0;
float a = c.a + (c.a - around) * 0.45;
a = clamp((a - 0.5) * 1.2 + 0.5, 0.0, 1.0);
cogl_color_out = vec4(c.rgb / max(c.a, 0.001) * a, a) * cogl_color_in;
`;

const SharpenTextEffect = GObject.registerClass({
    GTypeName: 'HsxSharpTextEffect',
}, class SharpenTextEffect extends Shell.GLSLEffect {
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, CODE, true);
    }
});

// The effect draws the text into a texture as large as its ink. A text without
// any (empty, blank, zero-width) makes that 0 wide, and cogl logs it at every
// paint.
function hasInk(text) {
    const [ink] = text.create_pango_layout(text.text).get_pixel_extents();
    return ink.width > 0 && ink.height > 0;
}

function update(text) {
    const wanted = text._hsxFractionalScale && hasInk(text);
    if (wanted === Boolean(text.get_effect(EFFECT)))
        return;
    if (!wanted) {
        text.remove_effect_by_name(EFFECT);
        return;
    }
    text.add_effect_with_name(EFFECT, new SharpenTextEffect());
}

/**
 * The effect follows the label's text. Call it again when the label moves to
 * another monitor.
 *
 * @param {St.Label} label
 * @param {{index: number}} monitor where the label is shown
 */
export function sharpenText(label, monitor) {
    const text = label.clutter_text;
    const scale = global.display.get_monitor_scale(monitor.index);
    // The handler is on the ClutterText itself, so it goes away with the label.
    // Not notify::text: destroy() emits that too, and reading the text there
    // makes a new buffer.
    if (text._hsxFractionalScale === undefined)
        text.connect('text-changed', update);
    // with a whole scale the raster is shown as it is
    text._hsxFractionalScale = Math.abs(scale - Math.round(scale)) > 0.01;
    update(text);
}
