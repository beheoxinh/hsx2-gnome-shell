/**
 * Signal maths of the audio visualizer: 16-bit mono PCM in, bar heights 0..1
 * out. Plain JavaScript without GI imports, so the tests run it headless.
 */

export const SAMPLE_RATE = 48000
export const FFT_SIZE = 2048
/** below this peak (dB of full scale) the output counts as silent */
export const SILENCE_DB = -72

const RANGE_DB = 42

const clamp = (v, low, high) => Math.min(high, Math.max(low, v))

/** magnitude spectrum of real input, through a complex FFT of half its size */
export class RealFFT {
  constructor(size) {
    const half = size / 2
    this.size = size
    this._re = new Float64Array(half)
    this._im = new Float64Array(half)
    this._order = new Uint16Array(half)
    const bits = Math.log2(half)
    for (let i = 0; i < half; i++) {
      let reversed = 0
      for (let b = 0; b < bits; b++)
        reversed |= ((i >> b) & 1) << (bits - 1 - b)
      this._order[i] = reversed
    }
    const table = (count, turn, fn) =>
      Float64Array.from({ length: count }, (_, k) => fn((-2 * Math.PI * k) / turn))
    this._cos = table(half / 2, half, Math.cos)
    this._sin = table(half / 2, half, Math.sin)
    this._splitCos = table(half + 1, size, Math.cos)
    this._splitSin = table(half + 1, size, Math.sin)
  }

  /**
   * @param {Float64Array} input `size` samples
   * @param {Float64Array} out receives size/2 + 1 magnitudes
   */
  magnitudes(input, out) {
    const re = this._re
    const im = this._im
    const half = this.size / 2
    for (let i = 0; i < half; i++) {
      const at = this._order[i]
      re[at] = input[2 * i]
      im[at] = input[2 * i + 1]
    }
    for (let span = 1; span < half; span *= 2) {
      const stride = half / (2 * span)
      for (let start = 0; start < half; start += 2 * span) {
        for (let k = 0; k < span; k++) {
          const a = start + k
          const b = a + span
          const c = this._cos[k * stride]
          const s = this._sin[k * stride]
          const tr = re[b] * c - im[b] * s
          const ti = re[b] * s + im[b] * c
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] += tr
          im[a] += ti
        }
      }
    }
    for (let k = 0; k <= half; k++) {
      const i = k % half
      const j = (half - k) % half
      const er = 0.5 * (re[i] + re[j])
      const ei = 0.5 * (im[i] - im[j])
      const or = 0.5 * (im[i] + im[j])
      const oi = -0.5 * (re[i] - re[j])
      const c = this._splitCos[k]
      const s = this._splitSin[k]
      out[k] = Math.hypot(er + or * c - oi * s, ei + or * s + oi * c)
    }
  }
}

/** keeps the latest samples and reads log-spaced bands out of them */
export class Spectrum {
  /**
   * @param {number} bands
   * @param {{rate?: number, size?: number, minHz?: number, maxHz?: number,
   *   tilt?: number}} [options] tilt: dB added per octave above 1 kHz (music
   *   loses about 3)
   */
  constructor(bands, { rate = SAMPLE_RATE, size = FFT_SIZE, minHz = 40, maxHz = 16000, tilt = 3 } = {}) {
    this._rate = rate
    this._size = size
    this._minHz = minHz
    this._maxHz = maxHz
    this._tilt = tilt
    this._ring = new Float64Array(size)
    this._at = 0
    this._window = Float64Array.from(
      { length: size },
      (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size),
    )
    this._frame = new Float64Array(size)
    this._mag = new Float64Array(size / 2 + 1)
    this._fft = new RealFFT(size)
    this.setBands(bands)
  }

  setBands(count) {
    const perBin = this._rate / this._size
    const edge = (i) => this._minHz * (this._maxHz / this._minHz) ** (i / count)
    this.bands = Array.from({ length: count }, (_, i) => {
      const centre = Math.sqrt(edge(i) * edge(i + 1))
      return {
        low: edge(i) / perBin,
        high: edge(i + 1) / perBin,
        centre: centre / perBin,
        tilt: this._tilt * Math.log2(centre / 1000),
      }
    })
  }

  /** @param {Int16Array} pcm */
  push(pcm) {
    const ring = this._ring
    const mask = this._size - 1
    for (let i = Math.max(0, pcm.length - this._size); i < pcm.length; i++) {
      ring[this._at] = pcm[i] / 32768
      this._at = (this._at + 1) & mask
    }
  }

  silence() {
    this._ring.fill(0)
  }

  /**
   * The latest samples for an oscilloscope, starting where the wave last rose
   * through zero so that a steady tone stands still.
   * @param {number[]} out receives -1..1, `span` samples averaged down to it
   * @returns {number} their loudest absolute value
   */
  waveform(out, span = this._size / 2) {
    const size = this._size
    const mask = size - 1
    const ring = this._ring
    const oldest = this._at
    let start = size - span
    for (let i = start; i > 0; i--) {
      if (ring[(oldest + i - 1) & mask] < 0 && ring[(oldest + i) & mask] >= 0) {
        start = i
        break
      }
    }
    const step = span / out.length
    let peak = 0
    for (let i = 0; i < out.length; i++) {
      const from = start + Math.floor(i * step)
      const to = Math.max(from + 1, start + Math.floor((i + 1) * step))
      let sum = 0
      for (let k = from; k < to; k++) sum += ring[(oldest + k) & mask]
      const v = sum / (to - from)
      out[i] = v
      peak = Math.max(peak, Math.abs(v))
    }
    return peak
  }

  /**
   * @param {number[]} out receives one level per band, in dB of full scale
   * @returns {number} the loudest frequency before tilt, in dB
   */
  analyse(out) {
    const size = this._size
    const mask = size - 1
    for (let i = 0; i < size; i++)
      this._frame[i] = this._ring[(this._at + i) & mask] * this._window[i]
    const mag = this._mag
    this._fft.magnitudes(this._frame, mag)

    // a full-scale sine under a Hann window reaches size / 4
    const db = (m) => 20 * Math.log10((4 * m) / size + 1e-12)
    let loudest = 0
    for (let k = 1; k < mag.length; k++) if (mag[k] > loudest) loudest = mag[k]

    const last = mag.length - 1
    for (let b = 0; b < this.bands.length; b++) {
      const { low, high, centre, tilt } = this.bands[b]
      let value = 0
      const first = Math.ceil(low)
      if (first > Math.floor(high)) {
        // narrower than one bin: between its two neighbours
        const k = Math.min(Math.floor(centre), last - 1)
        value = mag[k] + (mag[k + 1] - mag[k]) * (centre - k)
      } else {
        for (let k = first; k <= Math.min(Math.floor(high), last); k++)
          if (mag[k] > value) value = mag[k]
      }
      out[b] = db(value) + tilt
    }
    return db(loudest)
  }
}

/** turns band levels into moving bars with falling peak marks */
export class Levels {
  constructor(count) {
    this.bars = new Array(count).fill(0)
    this.peaks = new Array(count).fill(0)
    this._hold = new Array(count).fill(0)
    this._fall = new Array(count).fill(0)
    this._ceiling = -12
  }

  /**
   * @param {number[]} db levels from Spectrum.analyse()
   * @param {number} loudest its return value
   * @param {number} dt seconds since the last update
   * @param {{gain?: number, autoGain?: boolean, rise?: number, fall?: number,
   *   peakHold?: number, peakFall?: number}} [options] gain is a factor, rise
   *   and fall 0 (at once) to 1 (slow), peakHold seconds, peakFall a factor
   */
  update(db, loudest, dt, options = {}) {
    const { gain = 1, autoGain = true, rise = 0.4, fall = 0.35 } = options
    const { peakHold = 0.4, peakFall = 1 } = options
    const heard = loudest > SILENCE_DB
    if (heard && autoGain) {
      let top = -Infinity
      for (const v of db) if (v > top) top = v
      // follows louder sound at once, quieter sound by 4 dB a second
      this._ceiling =
        top > this._ceiling
          ? this._ceiling + (top - this._ceiling) * (1 - Math.exp(-dt / 0.05))
          : Math.max(top, this._ceiling - 4 * dt)
      this._ceiling = clamp(this._ceiling, -36, 6)
    } else if (!autoGain) this._ceiling = -6

    const floor = this._ceiling - RANGE_DB - 20 * Math.log10(gain)
    const up = 1 - Math.exp(-dt / (0.008 + 0.06 * rise))
    const down = 1 - Math.exp(-dt / (0.04 + 0.5 * fall))

    for (let i = 0; i < this.bars.length; i++) {
      const target = heard ? clamp((db[i] - floor) / RANGE_DB, 0, 1) ** 1.4 : 0
      let bar = this.bars[i]
      bar += (target - bar) * (target > bar ? up : down)
      if (target === 0 && bar < 0.004) bar = 0
      this.bars[i] = bar

      if (bar >= this.peaks[i]) {
        this.peaks[i] = bar
        this._hold[i] = peakHold
        this._fall[i] = 0
      } else if (this._hold[i] > 0) this._hold[i] -= dt
      else {
        this._fall[i] += 2.2 * peakFall * dt
        this.peaks[i] = Math.max(bar, this.peaks[i] - this._fall[i] * dt)
        if (this.peaks[i] < 0.004) this.peaks[i] = 0
      }
    }
  }

  /** nothing left to move */
  get quiet() {
    return this.bars.every((v) => v === 0) && this.peaks.every((v) => v === 0)
  }
}

/**
 * Made-up levels, to try a look out while nothing plays.
 * @param {number[]} db receives one level per band
 * @param {number} t seconds
 * @returns {number} the loudest, like Spectrum.analyse()
 */
export function demoLevels(db, t) {
  const beat = Math.exp(-((t * 2) % 1) * 4)
  for (let i = 0; i < db.length; i++) {
    const x = i / db.length
    db[i] =
      -24 +
      16 * beat * Math.exp(-x * 5) +
      8 * Math.sin(x * 17 + t * 4) * Math.sin(x * 6 - t * 2.3) -
      8 * x
  }
  return -10
}

/** how many bands to analyse for `bars` bars */
export const bandCount = (bars, mirrored) => (mirrored ? Math.ceil(bars / 2) : bars)

/**
 * Lays the bands out over the bars: left to right, or mirrored with the low
 * end in the middle.
 * @param {number[]} values one per band
 * @param {number[]} out one per bar
 */
export function arrange(values, out, mirrored) {
  if (!mirrored) {
    for (let i = 0; i < out.length; i++) out[i] = values[i]
    return out
  }
  const middle = (out.length - 1) / 2
  for (let i = 0; i < out.length; i++)
    out[i] = values[Math.floor(Math.abs(i - middle))]
  return out
}

// what pipewire-pulse puts up when there is no sound device
const NO_DEVICE = 'auto_null'

/**
 * Can the default output be heard? A mixer that is not up (yet) says nothing,
 * and then it counts as audible.
 * @param {boolean} ready the mixer knows its streams
 * @param {{name: string, is_muted: boolean, volume: number} | null} sink
 */
export function isAudible(ready, sink) {
  if (!ready) return true
  return !!sink && sink.name !== NO_DEVICE && !sink.is_muted && sink.volume > 0
}

/** loudest absolute sample of a chunk */
export function peakOf(pcm) {
  let peak = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] < 0 ? -pcm[i] : pcm[i]
    if (v > peak) peak = v
  }
  return peak
}

/**
 * Is [left, right] x [top, bottom] behind these windows? Only windows that
 * span the whole height count; side by side they may share the width.
 * @param {{x: number, y: number, width: number, height: number}[]} windows
 */
export function isCovered(windows, { left, right, top, bottom }) {
  const spans = windows
    .filter((w) => w.y <= top && w.y + w.height >= bottom)
    .map((w) => [w.x, w.x + w.width])
    .sort((a, b) => a[0] - b[0])
  let reached = left
  for (const [from, to] of spans) {
    if (from > reached) break
    reached = Math.max(reached, to)
  }
  return reached >= right
}

/**
 * Does any of these windows reach into [left, right] x [top, bottom]?
 * @param {{x: number, y: number, width: number, height: number}[]} windows
 */
export function touches(windows, { left, right, top, bottom }) {
  return windows.some(
    (w) => w.x < right && w.x + w.width > left && w.y < bottom && w.y + w.height > top,
  )
}
