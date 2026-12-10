// One long-lived gpu_reader.sh process for the GPU readout.
//
// A spawn from gnome-shell forks a process of several hundred MB and blocks
// the compositor's main thread for 13-30 ms. The GPU element spawned
// nvidia-smi (or gpu_usage.sh) on every 5 s refresh, so every monitor dropped
// frames every 5 s. GpuReader spawns gpu_reader.sh once and sends it one
// request line per refresh; the answer comes back on a pipe, read
// asynchronously. The script runs a command only when asked, so the dGPU can
// still runtime-suspend between requests.
//
// Only Gio and GLib here, so tests can drive a real reader process.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const END_MARK = '@@gpu-end ';

export class GpuReader {
    /**
     * @param {string} script path of gpu_reader.sh
     * @param {Gio.SubprocessLauncher} [launcher] tests: their own environment
     */
    constructor(script, launcher = null) {
        const argv = ['/usr/bin/env', 'bash', script];
        const flags = Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
            Gio.SubprocessFlags.STDERR_SILENCE;
        if (launcher) {
            launcher.set_flags(flags);
            this._proc = launcher.spawnv(argv);
        } else {
            this._proc = Gio.Subprocess.new(argv, flags);
        }
        this._stdin = this._proc.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
            close_base_stream: true,
        });
        this._cancellable = new Gio.Cancellable();
        this._pending = null;
        this._closed = false;
        // a pipe is closed only when no async call on it is in flight: the
        // callback of that call closes it (closing earlier fails as pending)
        this._writing = false;
        this._reading = false;
        this._stdinClosed = false;
        this._stdoutClosed = false;
        this._encoder = new TextEncoder();
        // not fatal: a stray non-UTF-8 byte must not end the reader
        this._decoder = new TextDecoder();
        this._proc.wait_async(null, (proc, res) => {
            try {
                proc.wait_finish(res);
            } catch (_e) {}
            this._shutdown();
        });
    }

    /** False once the process exited or close() was called. */
    get alive() {
        return !this._closed;
    }

    /** Monotonic time (µs) the request in flight was sent; 0 when idle. */
    get busySince() {
        return this._pending?.sentAt ?? 0;
    }

    /**
     * Sends one request. The callback runs once, with (output, ok): output is
     * the command's stdout without the trailing newline, or null when the
     * reader ended before answering; ok is true for exit status 0.
     *
     * @param {string} mode 'nvidia', 'probe', 'amdgpu' or 'glx'
     * @param {function(?string, boolean): void} callback
     * @returns {boolean} false (and no callback) when closed or busy
     */
    request(mode, callback) {
        if (this._closed || this._pending || this._writing)
            return false;
        this._pending = {callback, lines: [], sentAt: GLib.get_monotonic_time()};
        // GBytes keeps the buffer alive for the async write (a JS array
        // passed to write_all_async may be freed before the write runs). A
        // pipe write this short is atomic: all of it or an error.
        const bytes = new GLib.Bytes(this._encoder.encode(`${mode}\n`));
        this._writing = true;
        this._stdin.write_bytes_async(bytes, GLib.PRIORITY_DEFAULT, this._cancellable,
            (stream, res) => {
                this._writing = false;
                let ok = false;
                try {
                    ok = stream.write_bytes_finish(res) === bytes.get_size();
                } catch (_e) {}
                if (this._closed)
                    this._closePipes();
                else if (!ok)
                    this._shutdown();
            });
        this._readLine();
        return true;
    }

    _readLine() {
        this._reading = true;
        this._stdout.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (stream, res) => {
            this._reading = false;
            let bytes = null;
            let failed = false;
            try {
                [bytes] = stream.read_line_finish(res);
            } catch (_e) {
                failed = true;
            }
            if (this._closed) {
                this._closePipes();
                return;
            }
            if (failed || bytes === null) {
                this._shutdown(); // a read error, or EOF: the reader exited
                return;
            }
            const pending = this._pending;
            if (!pending)
                return;
            const line = this._decoder.decode(bytes);
            // the mark may follow output that did not end with a newline
            const at = line.indexOf(END_MARK);
            if (at < 0) {
                pending.lines.push(line);
                this._readLine();
                return;
            }
            if (at > 0)
                pending.lines.push(line.slice(0, at));
            this._pending = null;
            this._answer(pending, pending.lines.join('\n'),
                line.slice(at + END_MARK.length).trim() === '0');
        });
    }

    _answer(pending, output, ok) {
        try {
            pending.callback(output, ok);
        } catch (e) {
            logError(e, 'GPU reader callback');
        }
    }

    /** Ends the reader: closes its pipes and kills it. Idempotent. */
    close() {
        this._shutdown();
    }

    _closePipes() {
        // EOF on its stdin also ends the script's loop
        if (!this._writing && !this._stdinClosed) {
            this._stdinClosed = true;
            try {
                this._stdin.close(null);
            } catch (_e) {}
        }
        if (!this._reading && !this._stdoutClosed) {
            this._stdoutClosed = true;
            try {
                this._stdout.close(null);
            } catch (_e) {}
        }
    }

    _shutdown() {
        if (this._closed)
            return;
        this._closed = true;
        // calls in flight end as cancelled; their callbacks close their pipe
        this._cancellable.cancel();
        this._closePipes();
        // a command the script is still running ends by timeout(1) there
        try {
            this._proc.force_exit();
        } catch (_e) {}
        const pending = this._pending;
        this._pending = null;
        if (pending)
            this._answer(pending, null, false);
    }
}
