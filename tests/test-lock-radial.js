import Cairo from 'cairo';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    GLOW, SCRIM_BOTTOM, SCRIM_TOP, VIGNETTE, linearPixels, radialPixels,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/lock-screen/radial.js';

// The lock screen's glow and vignette used to be St.DrawingAreas painted with
// Cairo, its dark bands St widgets with a theme gradient. The shield restyles
// its whole subtree whenever a pseudo class above changes (key focus, first
// and last child), and a restyled widget redraws: the drawing areas repainted
// (~20 ms per toggle across three monitors), and the widgets under the blurs
// made every monitor blur its picture again. They are now pictures computed
// once (radial.js) on plain actors, kept between locks; they must look
// exactly like the Cairo ones.

const SUBSYSTEM = 'modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/lock-screen/subsystem.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

// What the old drawing area painted, read back premultiplied like Cogl's RGBA_8888_PRE
function cairoPixels(w, h, {rx, ry, cx, cy, stops}, dir) {
    return paintCairo(w, h, dir, cr => {
        const pat = new Cairo.RadialGradient(0, 0, 0, 0, 0, 1);
        for (const [o, r, g, b, a] of stops)
            pat.addColorStopRGBA(o, r, g, b, a);
        cr.translate(w * cx, h * cy);
        cr.scale(Math.max(1, w * rx), Math.max(1, h * ry));
        cr.setSource(pat);
        cr.identityMatrix();
    });
}

// What St paints for background-gradient-direction: vertical (st-theme-node-drawing.c)
function cairoLinear(w, h, {stops}, dir) {
    return paintCairo(w, h, dir, cr => {
        const pat = new Cairo.LinearGradient(0, 0, 0, h);
        for (const [o, r, g, b, a] of stops)
            pat.addColorStopRGBA(o, r, g, b, a);
        cr.setSource(pat);
    });
}

function paintCairo(w, h, dir, setSource) {
    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, h);
    const cr = new Cairo.Context(surface);
    setSource(cr);
    cr.paint();
    cr.$dispose();
    const path = GLib.build_filenamev([dir, `gradient-${w}x${h}.png`]);
    surface.writeToPNG(path);
    const pb = GdkPixbuf.Pixbuf.new_from_file(path);
    Gio.File.new_for_path(path).delete(null);
    const px = pb.read_pixel_bytes().toArray();
    const stride = pb.get_rowstride(), n = pb.get_n_channels();
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * stride + x * n, o = (y * w + x) * 4;
            const a = n === 4 ? px[i + 3] : 255;
            for (let c = 0; c < 3; c++)
                out[o + c] = Math.round(px[i + c] * a / 255);
            out[o + 3] = a;
        }
    }
    return out;
}

function compare(a, b) {
    let max = 0, sum = 0, at = -1;
    for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]);
        sum += d;
        if (d > max) {
            max = d;
            at = i;
        }
    }
    return {max, mean: sum / a.length, at};
}

export function run({assert}) {
    const src = readText(SUBSYSTEM);
    const sizes = [[160, 100], [97, 61], [640, 400]];
    const specs = {GLOW, VIGNETTE};

    return [
        ['radialPixels matches the Cairo gradient it replaces (each channel within 2, mean under 0.3)', () => {
            const dir = GLib.Dir.make_tmp('lock-radial-XXXXXX');
            try {
                for (const [name, spec] of Object.entries(specs)) {
                    for (const [w, h] of sizes) {
                        const ours = radialPixels(w, h, spec);
                        assert(ours.length === w * h * 4, `${name} ${w}x${h}: wrong size ${ours.length}`);
                        const r = compare(ours, cairoPixels(w, h, spec, dir));
                        const px = r.at >> 2;
                        assert(r.max <= 2 && r.mean < 0.3,
                            `${name} ${w}x${h}: max ${r.max} at (${px % w},${Math.floor(px / w)}) channel ${r.at & 3}, mean ${r.mean.toFixed(3)}`);
                    }
                }
            } finally {
                Gio.File.new_for_path(dir).delete(null);
            }
        }],
        ['linearPixels matches the St/Cairo vertical gradient of the dark bands (each channel within 2, mean under 0.3)', () => {
            const dir = GLib.Dir.make_tmp('lock-linear-XXXXXX');
            try {
                for (const [name, spec] of Object.entries({SCRIM_TOP, SCRIM_BOTTOM})) {
                    for (const h of [512, 384, 97, 2, 1]) {
                        const w = 3;
                        const column = linearPixels(h, spec);
                        assert(column.length === h * 4, `${name} h=${h}: wrong size ${column.length}`);
                        // the column is shown stretched across the band
                        const ours = new Uint8Array(w * h * 4);
                        for (let y = 0; y < h; y++) {
                            for (let x = 0; x < w; x++)
                                ours.set(column.subarray(y * 4, y * 4 + 4), (y * w + x) * 4);
                        }
                        const r = compare(ours, cairoLinear(w, h, spec, dir));
                        assert(r.max <= 2 && r.mean < 0.3,
                            `${name} h=${h}: max ${r.max} at row ${Math.floor((r.at >> 2) / w)} channel ${r.at & 3}, mean ${r.mean.toFixed(3)}`);
                    }
                }
            } finally {
                Gio.File.new_for_path(dir).delete(null);
            }
        }],
        ['the dark bands keep the theme\'s colours: rgba(0,0,0,.45) → clear on top, clear → rgba(0,0,0,.62) below', () => {
            const top = linearPixels(1000, SCRIM_TOP), bottom = linearPixels(1000, SCRIM_BOTTOM);
            const px = (d, y) => [...d.subarray(y * 4, y * 4 + 4)].join();
            assert(px(top, 0) === '0,0,0,115' && px(top, 999) === '0,0,0,0', `top band ends ${px(top, 0)} / ${px(top, 999)}`);
            assert(px(bottom, 0) === '0,0,0,0' && px(bottom, 999) === '0,0,0,158', `bottom band ends ${px(bottom, 0)} / ${px(bottom, 999)}`);
        }],
        ['radialPixels output is valid premultiplied RGBA and pads past the first and last stop', () => {
            for (const [name, spec] of Object.entries(specs)) {
                const d = radialPixels(97, 61, spec);
                for (let i = 0; i < d.length; i += 4)
                    assert(d[i] <= d[i + 3] && d[i + 1] <= d[i + 3] && d[i + 2] <= d[i + 3], `${name}: colour above alpha at pixel ${i / 4}`);
            }
            // small ellipse: the corners lie far past the last stop, the centre before the first
            const pad = radialPixels(41, 41, {rx: 0.1, ry: 0.1, cx: 0.5, cy: 0.5, stops: [[0.4, 0, 1, 0, 0.2], [1, 1, 0, 0, 0.6]]});
            const at = (x, y) => [...pad.subarray((y * 41 + x) * 4, (y * 41 + x) * 4 + 4)];
            for (const [x, y] of [[0, 0], [40, 0], [0, 40], [40, 40]])
                assert(at(x, y).join() === '153,0,0,153', `corner (${x},${y}) ${at(x, y)} is not the last stop`);
            assert(at(20, 20).join() === '0,51,0,51', `centre ${at(20, 20)} is not the first stop`);
            const one = radialPixels(4, 4, {rx: 0.5, ry: 0.5, cx: 0.5, cy: 0.5, stops: [[0.3, 1, 0, 0, 0.5]]});
            assert(one.every((v, i) => v === [128, 0, 0, 128][i % 4]), 'a single stop paints one flat colour');
        }],
        ['lock screen shows the gradients as cached pictures, not St.DrawingAreas', () => {
            assert(!src.includes('new St.DrawingArea') && !src.includes("from 'cairo'"),
                'subsystem.js must not draw the gradients with St.DrawingArea/Cairo (repaints on every dialog restyle)');
            assert(src.includes('gradientCache.get(key)') && /new St\.ImageContent\(/.test(src),
                'gradients must be St.ImageContent pictures from gradientCache');
            const destroy = src.slice(src.indexOf('    destroy() {'), src.indexOf('    _sizes() {'));
            assert(destroy.includes('gradientCache.clear()'), 'LockScreenStyle.destroy() must drop the cached pictures');
        }],
        ['nothing in a lock background holder is a St widget (a restyle would re-blur every monitor)', () => {
            const start = src.indexOf('    _makeBackground(monitorIndex, made) {');
            const body = src.slice(start, src.indexOf('\n    }\n', start));
            assert(start !== -1 && !/new St\./.test(body),
                '_makeBackground must build plain Clutter actors only: St restyles them with the shield and the blur under a restyled widget is redone');
            assert(/new Clutter\.Actor\(\{\s*width, height,\s*background_color: BASE,\s*effect: new Shell\.BlurEffect/.test(body),
                'each blurred layer must be a plain Clutter.Actor with the base colour and the blur');
            assert(body.includes('bandArea(0, width, band, SCRIM_TOP)') && body.includes('bandArea(height - band, width, band, SCRIM_BOTTOM)'),
                'the dark bands must be cached gradient pictures, not .hsx2-scrim-* St widgets');
            assert(body.includes('holder.add_child(intro)') && body.includes('intro.add_child(zoom)') &&
                body.includes('holder._hsx2 = {intro, zoom, prompt, glow}'),
                'every holder must wrap its content in its own intro actor');
        }],
        ['the open intro zooms each monitor about its own centre and replays as the lock fade starts', () => {
            const intro = src.slice(src.indexOf('    _intro(dialog) {'), src.indexOf('    // ---------- password page'));
            assert(!intro.includes('_backgroundGroup.set_pivot_point') && !/\bg\.set\(\{scale_x/.test(intro),
                'the intro must not zoom the background group that spans every monitor (holders move off centre, neighbours bleed in)');
            assert(intro.includes('holder._hsx2?.intro') && intro.includes('intro.set_pivot_point') === false,
                'the intro must zoom each holder\'s intro actor (its pivot is set once in _makeBackground)');
            assert(/if \(!isLockAnimating\(\)\)\s*return;/.test(intro) && intro.includes('onLockFadeStart('),
                'during an animated lock the intro must play again when the fade starts');
            assert(intro.includes("dialog.connect('destroy'") && intro.includes('cancel()') && intro.includes('!this._destroyed'),
                'the replay must be dropped with the dialog and skipped once the style is gone');
            assert(intro.includes("guarded('intro'"), 'the replay must be guarded');
        }],
        ['a failing lock screen background falls back to GNOME\'s own and never blocks the lock', () => {
            const start = src.indexOf("overrideMethod(U, '_createBackground'");
            const body = src.slice(start, src.indexOf("overrideMethod(U, '_updateBackgroundEffects'", start));
            assert(start !== -1 && body.includes('catch (e)') && body.includes('orig.call(this, monitorIndex)'),
                '_createBackground override must catch and fall back to GNOME\'s background');
            assert(body.includes('m.destroy()') && body.includes('made.holder?.destroy()'),
                'the fallback must destroy the half-built holder and its background managers');
            for (const name of ['_updateBackgroundEffects', '_setTransitionProgress', 'open', 'setUser', 'startSpinning', 'stopSpinning', '_onVerificationFailed']) {
                const at = src.indexOf(`'${name}', orig => function`);
                assert(at !== -1, `${name} override must call GNOME's method`);
                const next = src.indexOf('this._im.overrideMethod', at + 1);
                const part = src.slice(at, next === -1 ? src.indexOf('\n    }\n', at) : next);
                assert(part.includes('guarded('), `${name} override must guard the style code`);
                assert(/orig\.(call|apply)\(this/.test(part), `${name} override must call orig`);
            }
        }],
    ];
}
