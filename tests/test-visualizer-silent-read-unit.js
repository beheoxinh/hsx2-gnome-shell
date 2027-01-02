// Unit test: a quiet recorder is read later, an audible one at once (fake
// stream; no pw-record, no shell).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {AudioCapture} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/capture.js';

// longer than the wait between two quiet reads
const wait = () => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

function recorder(quiet) {
    const stream = {
        reads: [],
        read_bytes_async(size, priority, cancellable, done) {
            this.reads.push(done);
        },
    };
    const capture = new AudioCapture(() => quiet.value, () => {});
    const cancellable = new Gio.Cancellable();
    capture._cancellable = cancellable;
    capture._read(stream, cancellable, null);
    const answer = () => stream.reads.at(-1)(
        {read_bytes_finish: () => new GLib.Bytes(new Uint8Array(8))}, null);
    return {capture, stream, answer};
}

export function run({assertEqual}) {
    return [
        ['unit: the next read is at once when audible, later when quiet', async () => {
            const quiet = {value: false};
            const {stream, answer} = recorder(quiet);
            answer();
            assertEqual(stream.reads.length, 2, 'audible chunk: next read issued at once');
            quiet.value = true;
            answer();
            assertEqual(stream.reads.length, 2, 'quiet chunk: next read is not issued at once');
            await wait();
            assertEqual(stream.reads.length, 3, 'quiet chunk: exactly one read follows');
            quiet.value = false;
            answer();
            assertEqual(stream.reads.length, 4, 'sound back: reads follow at once again');
        }],
        ['unit: stop() drops a read that is still waiting', async () => {
            const {capture, stream, answer} = recorder({value: true});
            answer();
            capture.stop();
            await wait();
            assertEqual(stream.reads.length, 1, 'stop() while waiting: nothing is read afterwards');
        }],
    ];
}
