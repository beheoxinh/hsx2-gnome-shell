// The spectrum maths of the audio visualizer, what counts as covered, and that
// styles, presets and settings agree (headless-safe).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    arrange,
    bandCount,
    demoLevels,
    isAudible,
    isCovered,
    Levels,
    peakOf,
    RealFFT,
    SAMPLE_RATE,
    SILENCE_DB,
    Spectrum,
    touches,
} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/analyzer.js';
import {LOOK_KEYS, PRESETS} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/presets.js';
import {
    COLOR_MODES,
    fragmentFor,
    LAYOUTS,
    PEAK_STYLES,
    STYLES,
} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/shaders.js';

const fail = msg => {
    throw new Error(msg);
};
const ok = (cond, msg) => {
    if (!cond)
        fail(msg);
};
const same = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
        fail(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

const sine = (hz, amplitude, samples = 4096) =>
    Int16Array.from({length: samples},
        (_, i) => Math.round(amplitude * 32767 * Math.sin(2 * Math.PI * hz * i / SAMPLE_RATE)));

const argmax = values => values.indexOf(Math.max(...values));

const schema = () => {
    const [here] = GLib.filename_from_uri(import.meta.url);
    const dir = GLib.build_filenamev([GLib.path_get_dirname(here), '..',
        'modules', 'alienware-dash-to-panel@hsx2coder', 'schemas']);
    return Gio.SettingsSchemaSource.new_from_directory(dir, null, false)
        .lookup('org.gnome.shell.extensions.dash-to-panel', false);
};
const choices = key => key.get_range().recursiveUnpack()[1];

const bandHz = (spectrum, i) => spectrum.bands[i].centre * SAMPLE_RATE / 2048;

export function run() {
    return [
        ['FFT agrees with a plain DFT', () => {
            const size = 64;
            const input = Float64Array.from({length: size},
                (_, i) => Math.sin(i * 0.7) + 0.5 * Math.cos(i * 2.3) - 0.2 + (i % 5) / 7);
            const out = new Float64Array(size / 2 + 1);
            new RealFFT(size).magnitudes(input, out);
            for (let k = 0; k <= size / 2; k++) {
                let re = 0;
                let im = 0;
                input.forEach((v, n) => {
                    re += v * Math.cos(-2 * Math.PI * k * n / size);
                    im += v * Math.sin(-2 * Math.PI * k * n / size);
                });
                ok(Math.abs(out[k] - Math.hypot(re, im)) < 1e-9, `bin ${k}: ${out[k]}`);
            }
        }],
        ['a tone lands in the band of its frequency', () => {
            const spectrum = new Spectrum(48);
            const db = new Array(48).fill(0);
            for (const hz of [100, 1000, 8000]) {
                spectrum.silence();
                spectrum.push(sine(hz, 0.5));
                const loudest = spectrum.analyse(db);
                const found = bandHz(spectrum, argmax(db));
                ok(Math.abs(Math.log2(found / hz)) < 0.25, `${hz} Hz read as ${found} Hz`);
                ok(Math.abs(loudest - 20 * Math.log10(0.5)) < 1.6, `level of ${hz} Hz: ${loudest}`);
            }
        }],
        ['samples survive being pushed in small chunks', () => {
            const whole = new Spectrum(32);
            const parts = new Spectrum(32);
            const pcm = sine(440, 0.3);
            whole.push(pcm);
            for (let at = 0; at < pcm.length; at += 100)
                parts.push(pcm.subarray(at, at + 100));
            const a = new Array(32).fill(0);
            const b = new Array(32).fill(0);
            whole.analyse(a);
            parts.analyse(b);
            same(a, b, 'bands');
        }],
        ['silence is below the gate', () => {
            const spectrum = new Spectrum(16);
            spectrum.push(new Int16Array(4096));
            ok(spectrum.analyse(new Array(16).fill(0)) <= SILENCE_DB, 'silence');
        }],
        ['bars rise, fall back to nothing and report quiet', () => {
            const levels = new Levels(4);
            const loud = [-10, -10, -10, -10];
            for (let i = 0; i < 30; i++)
                levels.update(loud, -10, 1 / 60);
            ok(levels.bars[0] > 0.9, `rose to ${levels.bars[0]}`);
            ok(!levels.quiet, 'moving');
            const top = levels.bars[0];
            levels.update(loud, -100, 1 / 60);
            ok(levels.bars[0] < top && levels.bars[0] > 0, 'falls, not cut');
            same(levels.peaks[0], top, 'the mark holds');
            let seconds = 0;
            while (!levels.quiet && seconds < 10) {
                levels.update(loud, -100, 1 / 60);
                seconds += 1 / 60;
            }
            ok(levels.quiet, 'quiet in the end');
            ok(seconds < 4, `quiet after ${seconds} s`);
        }],
        ['the loudness follower keeps quiet music tall', () => {
            const follow = new Levels(1);
            const fixed = new Levels(1);
            for (let i = 0; i < 600; i++) {
                follow.update([-34], -34, 1 / 60, {autoGain: true});
                fixed.update([-34], -34, 1 / 60, {autoGain: false});
            }
            ok(follow.bars[0] > 0.9, `followed ${follow.bars[0]}`);
            ok(fixed.bars[0] < 0.4, `fixed ${fixed.bars[0]}`);
        }],
        ['gain makes bars taller', () => {
            const low = new Levels(1);
            const high = new Levels(1);
            for (let i = 0; i < 60; i++) {
                low.update([-30], -30, 1 / 60, {autoGain: false, gain: 0.5});
                high.update([-30], -30, 1 / 60, {autoGain: false, gain: 2});
            }
            ok(high.bars[0] > low.bars[0], `${high.bars[0]} <= ${low.bars[0]}`);
        }],
        ['mirrored bars put the low notes in the middle', () => {
            same(bandCount(6, true), 3, 'bands for 6');
            same(bandCount(7, true), 4, 'bands for 7');
            same(bandCount(7, false), 7, 'plain');
            same(arrange([1, 2, 3], new Array(6), true), [3, 2, 1, 1, 2, 3], 'even');
            same(arrange([1, 2, 3, 4], new Array(7), true), [4, 3, 2, 1, 2, 3, 4], 'odd');
            same(arrange([1, 2, 3], new Array(3), false), [1, 2, 3], 'plain');
        }],
        ['the peak of a chunk counts negative samples', () => {
            same(peakOf(Int16Array.of(3, -900, 20)), 900, 'peak');
            same(peakOf(new Int16Array(8)), 0, 'silence');
            same(peakOf(Int16Array.of(-32768)), 32768, 'full scale');
        }],
        ['the waveform starts where the tone rises through zero', () => {
            const spectrum = new Spectrum(8);
            const starts = [];
            for (const length of [4096, 4096 + 37, 4096 + 911]) {
                spectrum.silence();
                spectrum.push(sine(200, 0.5, length));
                const out = new Array(64).fill(0);
                const peak = spectrum.waveform(out);
                ok(Math.abs(peak - 0.5) < 0.05, `peak ${peak}`);
                ok(out[0] > -0.02 && out[1] > out[0], `starts ${out[0]}, ${out[1]}`);
                starts.push(out[0]);
            }
            ok(Math.max(...starts) - Math.min(...starts) < 0.1, `stands still: ${starts}`);
            spectrum.silence();
            same(spectrum.waveform(new Array(8).fill(1)), 0, 'silence');
        }],
        ['rise, fall and the falling mark can be set', () => {
            const after = (options, db, frames) => {
                const levels = new Levels(1);
                for (let i = 0; i < 60; i++)
                    levels.update([-10], -10, 1 / 60, {rise: 0, ...options});
                for (let i = 0; i < frames; i++)
                    levels.update([db], db, 1 / 60, options);
                return levels;
            };
            const once = new Levels(1);
            const slowly = new Levels(1);
            once.update([-10], -10, 1 / 60, {rise: 0});
            slowly.update([-10], -10, 1 / 60, {rise: 1});
            ok(once.bars[0] > 2 * slowly.bars[0], `rise ${once.bars[0]} ${slowly.bars[0]}`);
            ok(after({fall: 1}, -100, 6).bars[0] > after({fall: 0}, -100, 6).bars[0], 'fall');
            const slow = after({peakHold: 0, peakFall: 0.5}, -100, 30).peaks[0];
            const fast = after({peakHold: 0, peakFall: 4}, -100, 30).peaks[0];
            ok(slow > fast, `mark ${slow} ${fast}`);
        }],
        ['tilt lifts the high notes', () => {
            const flat = new Spectrum(24, {tilt: 0});
            const lifted = new Spectrum(24, {tilt: 6});
            const a = new Array(24).fill(0);
            const b = new Array(24).fill(0);
            for (const spectrum of [flat, lifted])
                spectrum.push(sine(4000, 0.5));
            flat.analyse(a);
            lifted.analyse(b);
            const at = argmax(a);
            ok(Math.abs(b[at] - a[at] - 12) < 1.5, `two octaves above 1 kHz: ${b[at] - a[at]} dB`);
        }],
        ['the demonstration makes levels', () => {
            const db = new Array(32).fill(NaN);
            same(demoLevels(db, 3.2), -10, 'loudest');
            ok(db.every(v => Number.isFinite(v) && v < 0), `levels ${db}`);
        }],
        ['styles, layouts and modes are those of the settings', () => {
            const keys = schema();
            const of = name => choices(keys.get_key(`audio-visualizer-${name}`));
            same(Object.keys(STYLES), of('style'), 'styles');
            same(LAYOUTS, of('layout'), 'layouts');
            same(PEAK_STYLES, of('peak-style'), 'peak marks');
            same(COLOR_MODES, of('color-mode'), 'colour modes');
            for (const name of Object.keys(STYLES))
                ok(fragmentFor(name).code.includes('cogl_color_out'), name);
        }],
        ['every preset is made of valid settings', () => {
            const keys = schema();
            for (const name of LOOK_KEYS)
                ok(keys.has_key(`audio-visualizer-${name}`), `no setting ${name}`);
            for (const preset of PRESETS) {
                for (const [name, value] of Object.entries(preset.values)) {
                    ok(LOOK_KEYS.includes(name), `${preset.id}: ${name} is not part of a look`);
                    const key = keys.get_key(`audio-visualizer-${name}`);
                    const variant = new GLib.Variant(key.get_value_type().dup_string(), value);
                    ok(key.range_check(variant), `${preset.id}: ${name}=${value}`);
                }
            }
        }],
        ['only an output that can be heard counts', () => {
            const sink = {name: 'alsa_output.analog', is_muted: false, volume: 30000};
            ok(isAudible(true, sink), 'a sounding sink');
            ok(!isAudible(true, {...sink, is_muted: true}), 'muted');
            ok(!isAudible(true, {...sink, volume: 0}), 'at zero');
            ok(!isAudible(true, {...sink, name: 'auto_null'}), 'the dummy output');
            ok(!isAudible(true, null), 'no output');
            ok(isAudible(false, null), 'a mixer that is not up');
        }],
        ['covered needs the whole width and height', () => {
            const area = {left: 0, right: 1000, top: 900, bottom: 1000};
            const window = (x, width, y = 0, height = 1000) => ({x, y, width, height});
            ok(isCovered([window(0, 1000)], area), 'one window');
            ok(isCovered([window(500, 500), window(0, 500)], area), 'two side by side');
            ok(!isCovered([window(0, 499), window(500, 500)], area), 'a gap between them');
            ok(!isCovered([window(0, 1000, 0, 950)], area), 'stops above the bottom');
            ok(!isCovered([window(0, 1000, 920, 80)], area), 'starts below the top');
            ok(!isCovered([window(100, 900)], area), 'left edge free');
            ok(!isCovered([], area), 'nothing');
        }],
        ['a menu counts as soon as it reaches into the area', () => {
            const area = {left: 100, right: 900, top: 800, bottom: 1000};
            const menu = (x, y, width = 200, height = 300) => ({x, y, width, height});
            ok(touches([menu(300, 600)], area), 'from above');
            ok(touches([menu(0, 850)], area), 'from the side');
            ok(touches([menu(0, 0), menu(300, 850, 10, 10)], area), 'one of several');
            ok(!touches([menu(300, 500)], area), 'ends at the top edge');
            ok(!touches([menu(900, 850)], area), 'starts at the right edge');
            ok(!touches([], area), 'nothing');
        }],
    ];
}
