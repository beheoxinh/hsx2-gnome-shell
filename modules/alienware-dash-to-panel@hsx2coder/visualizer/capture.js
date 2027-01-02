/**
 * Reads what the speakers play: pw-record on PipeWire, or parec on PulseAudio /
 * pipewire-pulse as a cross-distro fallback. Samples are read asynchronously;
 * no shell thread ever blocks, and while the output sleeps nothing arrives.
 */

import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { SAMPLE_RATE } from './analyzer.js'

const STREAM = [
  // the monitor of an output, never a microphone
  'stream.capture.sink=true',
  // does not keep a sound card awake
  'node.passive=true',
  'node.name=hsx-audio-visualizer',
  'node.description="Audio Visualizer"',
  'application.name="Audio Visualizer"',
  'application.icon-name=audio-speakers-symbolic',
]

// how long a quiet pipe is left to fill: 10 wake-ups a second instead of 50
const QUIET_READ_MS = 100
// more than the recorder writes in that time
const READ_BYTES = 16384

// stdbuf disables stdio 4 KB buffering (~43 ms lag) when available
const withStdbuf = (argv, hasProgram) =>
  hasProgram('stdbuf') ? ['stdbuf', '-o0', ...argv] : argv

/**
 * Resolve the recorder argv for the current machine, or null if neither
 * PipeWire (pw-record) nor PulseAudio (parec) capture tools are installed.
 *
 * @param {(name: string) => boolean} [hasProgram]
 * @returns {string[]|null}
 */
export function resolveCaptureArgv(hasProgram = (name) => Boolean(GLib.find_program_in_path(name))) {
  if (hasProgram('pw-record')) {
    return withStdbuf([
      'pw-record',
      '--raw',
      '--format=s16',
      `--rate=${SAMPLE_RATE}`,
      '--channels=1',
      '--latency=20ms',
      '-P',
      `{ ${STREAM.join(' ')} }`,
      '-',
    ], hasProgram)
  }
  if (hasProgram('parec')) {
    return withStdbuf([
      'parec',
      '--format=s16le',
      `--rate=${SAMPLE_RATE}`,
      '--channels=1',
      '--latency-msec=20',
      '--device=@DEFAULT_MONITOR@',
    ], hasProgram)
  }
  return null
}

export const missingPrograms = (hasProgram = (name) => Boolean(GLib.find_program_in_path(name))) =>
  resolveCaptureArgv(hasProgram) ? [] : ['pw-record (or parec)']

export class AudioCapture {
  /**
   * @param {(pcm: Int16Array) => boolean|void} onSamples true when nothing
   *   was heard for a while: the recorder may then be read less often
   * @param {() => void} onStopped the recorder ended by itself
   */
  constructor(onSamples, onStopped) {
    this._onSamples = onSamples
    this._onStopped = onStopped
    this._process = null
    this._stdout = null
    this._cancellable = null
    this._readId = 0
  }

  get running() {
    return this._process !== null
  }

  start() {
    if (this._process) return true
    const argv = resolveCaptureArgv()
    if (!argv) return false
    try {
      this._process = Gio.Subprocess.new(
        argv,
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
      )
    } catch (e) {
      logError(e, `[audio-visualizer] cannot start ${argv[0]}`)
      return false
    }
    this._cancellable = new Gio.Cancellable()
    this._stdout = this._process.get_stdout_pipe()
    this._read(this._stdout, this._cancellable, null)
    return true
  }

  stop() {
    if (this._readId) GLib.source_remove(this._readId)
    this._readId = 0
    this._cancellable?.cancel()
    this._cancellable = null
    const stdout = this._stdout
    this._stdout = null
    if (stdout) {
      try {
        stdout.close_async(GLib.PRIORITY_DEFAULT, null, null)
      } catch {}
    }
    this._process?.force_exit()
    this._process = null
  }

  // carry: the first byte of a sample the last chunk cut in two
  _read(stream, cancellable, carry) {
    stream.read_bytes_async(READ_BYTES, GLib.PRIORITY_DEFAULT, cancellable, (source, result) => {
      let bytes = null
      try {
        bytes = source.read_bytes_finish(result)
      } catch {
        // cancelled by stop(), or the pipe broke: handled below
      }
      if (cancellable.is_cancelled()) return
      if (!bytes?.get_size()) {
        this.stop()
        this._onStopped()
        return
      }
      let data = bytes.toArray()
      if (carry !== null) {
        const joined = new Uint8Array(data.length + 1)
        joined[0] = carry
        joined.set(data, 1)
        data = joined
      }
      const samples = data.length >> 1
      const rest = data.length & 1 ? data[data.length - 1] : null
      if (data.byteOffset & 1) data = data.slice()
      const quiet = samples && this._onSamples(new Int16Array(data.buffer, data.byteOffset, samples))
      // the callback may have stopped the recorder
      if (cancellable.is_cancelled()) return
      // a full chunk: the shell hung, and older sound is still in the pipe
      const behind = bytes.get_size() === READ_BYTES
      if (!quiet || behind) return this._read(stream, cancellable, rest)
      this._readId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUIET_READ_MS, () => {
        this._readId = 0
        this._read(stream, cancellable, rest)
        return GLib.SOURCE_REMOVE
      })
    })
  }
}
