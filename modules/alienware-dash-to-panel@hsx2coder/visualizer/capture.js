/**
 * Reads what the speakers play: pw-record on the monitor of the default
 * output, its samples read asynchronously. No shell thread ever blocks, and
 * while the output sleeps nothing arrives at all.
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

// stdbuf: pw-record writes through stdio, which would hold back 4 KB (43 ms)
const ARGV = [
  'stdbuf',
  '-o0',
  'pw-record',
  '--raw',
  '--format=s16',
  `--rate=${SAMPLE_RATE}`,
  '--channels=1',
  '--latency=20ms',
  '-P',
  `{ ${STREAM.join(' ')} }`,
  '-',
]

export const missingPrograms = () =>
  ['pw-record', 'stdbuf'].filter((name) => !GLib.find_program_in_path(name))

export class AudioCapture {
  /**
   * @param {(pcm: Int16Array) => void} onSamples
   * @param {() => void} onStopped the recorder ended by itself
   */
  constructor(onSamples, onStopped) {
    this._onSamples = onSamples
    this._onStopped = onStopped
    this._process = null
    this._cancellable = null
  }

  get running() {
    return this._process !== null
  }

  start() {
    if (this._process) return true
    try {
      this._process = Gio.Subprocess.new(
        ARGV,
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
      )
    } catch (e) {
      logError(e, '[audio-visualizer] cannot start pw-record')
      return false
    }
    this._cancellable = new Gio.Cancellable()
    this._read(this._process.get_stdout_pipe(), this._cancellable, null)
    return true
  }

  stop() {
    this._cancellable?.cancel()
    this._cancellable = null
    this._process?.force_exit()
    this._process = null
  }

  // carry: the first byte of a sample the last chunk cut in two
  _read(stream, cancellable, carry) {
    stream.read_bytes_async(16384, GLib.PRIORITY_DEFAULT, cancellable, (source, result) => {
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
      if (samples) this._onSamples(new Int16Array(data.buffer, data.byteOffset, samples))
      // the callback may have stopped the recorder
      if (!cancellable.is_cancelled()) this._read(stream, cancellable, rest)
    })
  }
}
