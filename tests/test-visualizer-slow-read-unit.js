// Unit test: the recorder is read slowly only while the picture lies still and
// the pipe holds no older sound (fake stream and clock; no pw-record, no shell).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {AudioCapture} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/capture.js';
import {peakOf, SILENCE_DB, Spectrum} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/analyzer.js';

const CONTROLLER = 'modules/alienware-dash-to-panel@hsx2coder/visualizer/controller.js';

/** The real _onSamples() with only what it reads. */
function controller(clock) {
    const [, bytes] = GLib.file_get_contents(CONTROLLER);
    const src = new TextDecoder().decode(bytes);
    const part = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
    const constants = part('const STOP_RECORDER_MS', 'const FADE_MS');
    const method = part('\n  _onSamples(pcm) {', '\n  // PipeWire restarted');
    const Fake = new Function('GLib', 'peakOf', `${constants}\nreturn class {${method}};`)(
        {get_monotonic_time: () => clock.now}, peakOf);
    return Object.assign(new Fake(), {
        _output: {audible: true},
        _options: {above: true},
        _spectrum: new Spectrum(32),
        _clock: null,
        _loudAt: 0,
        _wake() {
            this._clock = {};
        },
    });
}

const tone = peak => Int16Array.from({length: 4096}, (_, i) => peak * Math.sin(i * 0.13));

export function run({assert, assertEqual}) {
    return [
        ['unit: faint sound that still moves the bars is read at full speed', () => {
            const clock = {now: 10e6};
            const c = controller(clock);
            c._onSamples(tone(9000));
            const faint = tone(30);
            clock.now += 3e6;
            const slow = c._onSamples(faint);
            assert(c._spectrum.analyse([]) > SILENCE_DB, 'the spectrum hears it: the clock keeps running');
            assert(!slow, 'picture moving: next read at once');
            c._clock = null;
            assertEqual(c._onSamples(faint), true, 'picture still: read less often');
        }],
        ['unit: a full chunk in silence is followed by the next read at once', () => {
            const reads = [];
            const capture = new AudioCapture(() => true, () => {});
            const cancellable = capture._cancellable = new Gio.Cancellable();
            capture._read({
                read_bytes_async: (size, _priority, _cancellable, done) => reads.push({size, done}),
            }, cancellable, null);
            const answer = size => reads.at(-1).done(
                {read_bytes_finish: () => new GLib.Bytes(new Uint8Array(size))}, null);
            answer(reads[0].size);
            assertEqual(reads.length, 2, 'the pipe holds more: read on');
            answer(9600);
            assertEqual(reads.length, 2, 'pipe empty: wait');
            capture.stop();
        }],
    ];
}
