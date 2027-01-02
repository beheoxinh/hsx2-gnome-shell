/**
 * The audio visualizer: one view per monitor, fed by one recorder and one
 * frame clock. Nothing runs that nobody can see or hear: the clock stops once
 * the picture has settled, the recorder while no view can be shown (fullscreen,
 * overview) or the output cannot be heard, and while the output sleeps no
 * sample arrives at all.
 */

import Clutter from 'gi://Clutter'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Meta from 'gi://Meta'
import Shell from 'gi://Shell'
import St from 'gi://St'

import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import { isShellClosing } from '../../../lib/shellClosing.js'

import {
  arrange,
  bandCount,
  demoLevels,
  isCovered,
  Levels,
  peakOf,
  SILENCE_DB,
  Spectrum,
  touches,
} from './analyzer.js'
import { AudioCapture, missingPrograms } from './capture.js'
import { OutputWatch } from './output.js'
import { STYLES } from './shaders.js'
import { VisualizerView } from './view.js'

const PREFIX = 'audio-visualizer-'
// keys that change nothing about what is on screen
const NO_REBUILD = ['enabled', 'preview', 'user-preset'].map((k) => PREFIX + k)
const STOP_RECORDER_MS = 2000
const DEMO_US = 8e6
// no sample for this long: the output sleeps
const STALE_US = 150000
// no audible sample for this long: the clock may stop
const QUIET_US = 500000
const COVER_CHECK_US = 400000
// no audible sample for this long: read the recorder less often
const SLOW_READ_US = 2e6
// an audible chunk, of 32767 (about -60 dB)
const LOUD = 33
const FADE_MS = 250
const MENU_FADE_MS = 120
// what the menus and tooltips of Wayland apps are: mutter keeps them among the
// windows, so under a view that lies above those
const MENUS = [
  Meta.WindowType.DROPDOWN_MENU,
  Meta.WindowType.POPUP_MENU,
  Meta.WindowType.COMBO,
  Meta.WindowType.TOOLTIP,
]

const rgb = (text) => {
  const hex = /^#?([0-9a-f]{6})/i.exec(text)?.[1] ?? 'ffffff'
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
}

export class AudioVisualizer {
  constructor(settings) {
    this._settings = settings
    this._views = []
    this._capture = null
    this._output = null
    this._clock = null
    this._clockActor = null
    this._rebuildId = 0
    this._syncId = 0
    this._stopId = 0
    this._retryId = 0
    this._retryMs = 0
    this._inOverview = false
    this._onBattery = false
    this._samplesAt = 0
    this._loudAt = 0
    this._coverAt = 0
    this._demoUntil = 0
    this._silent = false
    this._phase = 0
    this._scopeGain = 1
  }

  enable() {
    const missing = missingPrograms()
    if (missing.length) {
      console.warn(`[audio-visualizer] missing programs: ${missing.join(', ')}`)
      return
    }

    this._capture = new AudioCapture(
      (pcm) => this._onSamples(pcm),
      () => this._onRecorderStopped(),
    )
    this._inOverview = Main.overview.visible

    this._settings.connectObject(
      'changed',
      (_settings, key) => {
        if (key === `${PREFIX}preview`) this._demo()
        else if (key.startsWith(PREFIX) && !NO_REBUILD.includes(key)) this._queueRebuild()
      },
      this,
    )
    // GSettings reports only keys that were read
    this._settings.get_int(`${PREFIX}preview`)
    this._theme = St.ThemeContext.get_for_stage(global.stage)
    // accent colour and scale factor
    this._theme.connectObject('changed', () => this._queueRebuild(), this)
    Main.layoutManager.connectObject('monitors-changed', () => this._queueRebuild(), this)
    Main.overview.connectObject(
      'showing',
      () => {
        this._inOverview = true
        this._sync()
      },
      'hidden',
      () => {
        this._inOverview = false
        this._sync()
      },
      this,
    )
    global.display.connectObject(
      'in-fullscreen-changed',
      () => this._queueSync(),
      'restacked',
      () => this._queueSync(),
      this,
    )
    global.workspace_manager.connectObject('active-workspace-changed', () => this._queueSync(), this)
    // what covers or maximizes changes without a restack
    global.window_manager.connectObject(
      'minimize',
      () => this._queueSync(),
      'unminimize',
      () => this._queueSync(),
      'size-changed',
      () => this._queueSync(),
      // a menu has its place once mapped, and is gone with its actor
      'map',
      () => this._queueSync(),
      'destroy',
      () => this._queueSync(),
      this,
    )
    this._panelsId = global.dashToPanel?.connect('panels-created', () => this._queueRebuild())
    this._watchPower()
    this._output = new OutputWatch(() => this._onOutputChanged())
    this._rebuild()
  }

  disable() {
    this._stopClock()
    for (const id of ['_rebuildId', '_stopId', '_retryId']) {
      if (this[id]) GLib.source_remove(this[id])
      this[id] = 0
    }
    this._capture?.stop()
    this._output?.destroy()
    this._output = null

    this._settings.disconnectObject(this)
    this._theme?.disconnectObject(this)
    this._theme = null
    Main.layoutManager.disconnectObject(this)
    Main.overview.disconnectObject(this)
    global.display.disconnectObject(this)
    global.workspace_manager.disconnectObject(this)
    global.window_manager.disconnectObject(this)
    if (this._panelsId) global.dashToPanel?.disconnect(this._panelsId)
    this._panelsId = 0

    this._powerCancel?.cancel()
    this._powerCancel = null
    if (this._powerId) this._power.disconnect(this._powerId)
    this._powerId = 0
    this._power = null

    this._clearViews()
    this._capture = null
  }

  _readOptions() {
    const s = this._settings
    const int = (name) => s.get_int(PREFIX + name)
    const bool = (name) => s.get_boolean(PREFIX + name)
    const text = (name) => s.get_string(PREFIX + name)
    const part = (name) => int(name) / 100
    const scale = this._theme.scale_factor

    this._options = {
      above: text('placement') === 'above-panel',
      allMonitors: text('monitors') === 'all',
      height: int('height') * scale,
      width: part('width'),
      alignment: text('alignment'),
      offset: int('offset') * scale,
      bars: int('bars'),
      mirrored: bool('mirrored'),
      reverse: bool('reverse'),
      fps: int('fps'),
      // Levels
      gain: part('sensitivity'),
      autoGain: bool('auto-gain'),
      rise: part('rise'),
      fall: part('fall'),
      peakHold: int('peak-hold') / 1000,
      peakFall: part('peak-fall'),
      // Spectrum
      minHz: int('freq-min'),
      maxHz: int('freq-max'),
      tilt: int('tilt'),
      cycle: part('color-cycle'),
      hideSilent: bool('hide-silent'),
      hideMaximized: bool('hide-maximized'),
      pauseCovered: bool('pause-covered'),
      saveBattery: bool('save-battery'),
      // as an actor opacity
      menuOpacity: Math.round(part('menu-opacity') * 255),
    }

    let colorMode = text('color-mode')
    let first = rgb(text('color'))
    if (colorMode === 'accent') {
      const accent = this._theme.get_accent_color?.()[0]
      if (accent) first = [accent.red / 255, accent.green / 255, accent.blue / 255]
      colorMode = 'solid'
    }
    let middle = rgb(text('color-2'))
    let last = rgb(text('color-3'))
    if (!bool('color-three')) {
      last = middle
      middle = first.map((v, i) => (v + last[i]) / 2)
    }

    const style = text('style')
    this._kind = STYLES[style]?.kind ?? 'slot'
    this._look = {
      style,
      layout: text('layout'),
      colorMode,
      colors: [first, middle, last],
      hue: [int('hue-start') / 360, int('hue-span') / 360],
      peakStyle: this._kind === 'slot' ? text('peak-style') : 'none',
      peakColor: bool('peak-color-custom') ? rgb(text('peak-color')) : null,
      bars: this._options.bars,
      gap: part('gap'),
      roundness: part('roundness'),
      minHeight: int('min-height') * scale,
      thickness: int('thickness') * scale,
      blockHeight: int('block-height') * scale,
      glow: part('glow'),
      fade: part('fade'),
      reflection: part('reflection'),
      opacity: part('opacity'),
    }
  }

  _queueRebuild() {
    if (this._rebuildId) return
    this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      this._rebuildId = 0
      this._rebuild()
      return GLib.SOURCE_REMOVE
    })
  }

  _rebuild() {
    if (isShellClosing()) return
    this._clearViews()
    this._readOptions()

    const { bars, mirrored, allMonitors } = this._options
    const bands = bandCount(bars, mirrored)
    this._spectrum = new Spectrum(bands, this._options)
    this._levels = new Levels(bands)
    this._db = new Array(bands).fill(-100)
    this._heights = new Array(bars).fill(0)
    this._marks = new Array(bars).fill(0)
    this._flat = true
    this._silent = this._options.hideSilent

    const monitors = Main.layoutManager.monitors
    const primary = Main.layoutManager.primaryIndex
    const indexes = allMonitors ? monitors.map((_, i) => i) : [primary]
    for (const index of indexes) if (monitors[index]) this._addView(index)
    this._sync()
    this._wake()
  }

  _bottomPanel(index) {
    return global.dashToPanel?.panels?.find(
      (p) => p.monitor.index === index && p.geom?.position === St.Side.BOTTOM,
    )
  }

  _addView(index) {
    const view = new VisualizerView()
    const entry = {
      index,
      view,
      panel: null,
      box: null,
      opacity: 255,
      underMenu: false,
      destroyed: false,
    }
    view.setLook(this._look)
    // the Shell destroys its actors at shutdown without disabling extensions,
    // and timers still run while it writes its session history
    view.connect('destroy', () => {
      entry.destroyed = true
      entry.box?.disconnectObject(entry)
      entry.box = null
      this._views = this._views.filter((e) => e !== entry)
      if (!this._views.length) {
        this._stopClock()
      } else if (this._clockActor === view) {
        this._stopClock()
        if (!isShellClosing() && this._views.some((e) => !e.destroyed && e.view.visible))
          this._wake()
      }
    })
    if (this._silent) view.opacity = entry.opacity = 0
    // not reactive is enough for clicks, but the Shell looks for drop targets
    // among all actors: keep the view out of every pick
    Shell.util_set_hidden_from_pick(view, true)

    if (this._options.above) {
      // above every window, below the overview, the panels and their menus
      Main.uiGroup.insert_child_above(view, global.window_group)
      entry.panel = this._bottomPanel(index) ?? null
      if (entry.panel) {
        entry.box = entry.panel.panelBox
        // rest on the panel wherever intellihide takes it
        entry.box.connectObject(
          'notify::translation-y',
          () => this._follow(entry),
          'notify::visible',
          () => this._follow(entry),
          'notify::allocation',
          () => this._follow(entry),
          'destroy',
          () => {
            entry.box = null
            entry.panel = null
          },
          entry,
        )
      }
    } else {
      // on the wallpaper, behind desktop icons, windows and panels
      Main.layoutManager._backgroundGroup.add_child(view)
    }

    this._views.push(entry)
    this._place(entry)
  }

  _place(entry) {
    const monitor = Main.layoutManager.monitors[entry.index]
    const { width: share, height: wanted, alignment } = this._options
    const width = Math.round(monitor.width * share)
    const height = Math.min(wanted, monitor.height)
    const room = monitor.width - width
    const left = alignment === 'start' ? 0 : alignment === 'end' ? room : Math.round(room / 2)

    entry.view.set_position(monitor.x + left, monitor.y + monitor.height - height)
    entry.view.set_size(width, height)
    this._follow(entry)
  }

  // a translation, so that nothing is laid out while the panel slides
  _follow(entry) {
    if (entry.destroyed || isShellClosing()) return
    const { index, view, panel, box } = entry
    const monitor = Main.layoutManager.monitors[index]
    if (!monitor) return
    let lift = 0
    if (panel?.geom && box?.visible)
      lift = monitor.y + monitor.height - panel.geom.y - box.translation_y
    lift = Math.min(Math.max(lift, 0), monitor.height / 2)
    view.translation_y = -(lift + this._options.offset)
  }

  _clearViews() {
    this._cancelSync()
    this._stopClock()
    for (const entry of [...this._views]) {
      entry.box?.disconnectObject(entry)
      entry.box = null
      if (!entry.destroyed) {
        entry.destroyed = true
        entry.view.destroy()
      }
    }
    this._views = []
  }

  _shownWindows() {
    return global.workspace_manager
      .get_active_workspace()
      .list_windows()
      .filter(
        (w) =>
          w.showing_on_its_workspace() &&
          // the desktop icons are a window too
          !w.customJS_ding &&
          w.get_window_type() !== Meta.WindowType.DESKTOP,
      )
  }

  // where a view is on the stage, lifted by the panel under it
  _area(view) {
    const top = view.y + view.translation_y
    return { left: view.x, right: view.x + view.width, top, bottom: top + view.height }
  }

  // only what an opaque bottom panel does not already hide counts
  _covered({ index, view }, windows) {
    const area = this._area(view)
    const panel = this._bottomPanel(index)
    if (
      panel?.panelBox.visible &&
      !panel.panelBox.translation_y &&
      (panel.dynamicTransparency?.alpha ?? 1) >= 0.99
    )
      area.bottom = Math.min(area.bottom, panel.geom.y)
    return isCovered(windows, area)
  }

  _opaqueFrames() {
    return this._shownWindows()
      .filter((w) => (w.get_compositor_private()?.opacity ?? 0) === 255)
      .map((w) => w.get_frame_rect())
  }

  // frames of the app menus that are drawn under the views
  _menuFrames() {
    return global
      .get_window_actors()
      .filter(
        (a) =>
          a.visible &&
          a.get_parent() === global.window_group &&
          MENUS.includes(a.meta_window?.get_window_type()),
      )
      .map((a) => a.meta_window.get_frame_rect())
  }

  // Restacks, maps and geometry changes often describe the same frame. Read
  // final positions before paint, including menus that must dim the bars.
  _queueSync() {
    if (this._syncId || !this._capture || isShellClosing()) return
    this._syncId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
      this._syncId = 0
      this._sync()
      return GLib.SOURCE_REMOVE
    })
  }

  _cancelSync() {
    if (this._syncId) global.compositor.get_laters().remove(this._syncId)
    this._syncId = 0
  }

  /** what is shown, and whether the recorder and the clock are needed */
  _sync() {
    this._cancelSync()
    if (!this._capture || isShellClosing()) return
    const { above, pauseCovered, hideMaximized, menuOpacity } = this._options
    const menus = above && menuOpacity < 255 ? this._menuFrames() : []
    const maximized =
      above && hideMaximized
        ? this._shownWindows()
            .filter((w) => w.is_maximized())
            .map((w) => w.get_monitor())
        : []
    let wanted = false
    let appeared = false
    let windows

    const nMonitors = global.display?.get_n_monitors?.() ?? 0
    for (const entry of this._views) {
      if (entry.destroyed) continue
      const possible =
        !this._inOverview &&
        entry.index >= 0 &&
        entry.index < nMonitors &&
        !global.display.get_monitor_in_fullscreen(entry.index) &&
        !maximized.includes(entry.index)
      wanted ||= possible
      if (possible && !above && pauseCovered) windows ??= this._opaqueFrames()
      const visible = possible && !(windows && this._covered(entry, windows))
      appeared ||= visible && !entry.view.visible
      entry.view.visible = visible
      entry.underMenu = touches(menus, this._area(entry.view))
    }
    this._fade(MENU_FADE_MS)

    if (wanted && this._output.audible) {
      if (this._stopId) GLib.source_remove(this._stopId)
      this._stopId = 0
      if (!this._retryId) this._capture.start()
    } else if (this._capture.running && !this._stopId) {
      // not at once: the overview and the mute key come and go
      this._stopId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STOP_RECORDER_MS, () => {
        this._stopId = 0
        this._capture.stop()
        this._spectrum.silence()
        return GLib.SOURCE_REMOVE
      })
    }

    if (!this._views.some((e) => e.view.visible)) this._stopClock()
    // shows what is true now, then stops again if there is nothing to move
    else if (appeared) this._wake()
  }

  /** made-up sound for a few seconds, to try a look out */
  _demo() {
    this._demoUntil = GLib.get_monotonic_time() + DEMO_US
    this._wake()
  }

  // muted, at zero or without a device: the picture settles as in silence
  _onOutputChanged() {
    if (!this._output.audible) this._spectrum.silence()
    this._sync()
  }

  _onSamples(pcm) {
    // what is recorded before the volume applies is not heard
    if (!this._output.audible) return true
    const now = GLib.get_monotonic_time()
    this._samplesAt = now
    this._retryMs = 0
    this._spectrum.push(pcm)
    // true: nothing heard for a while and the picture lies still, the recorder
    // may be read less often (sound below LOUD can still move the bars)
    if (peakOf(pcm) <= LOUD) return !this._clock && now - this._loudAt > SLOW_READ_US
    this._loudAt = now
    // windows that move away raise no signal of their own
    if (!this._options.above && this._options.pauseCovered && now - this._coverAt > COVER_CHECK_US) {
      this._coverAt = now
      this._queueSync()
    }
    if (!this._clock) this._wake()
  }

  // PipeWire restarted, for one
  _onRecorderStopped() {
    if (this._retryId) return
    this._retryMs = Math.min(this._retryMs * 2 || 1000, 30000)
    this._retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._retryMs, () => {
      this._retryId = 0
      this._sync()
      return GLib.SOURCE_REMOVE
    })
  }

  _frameRate() {
    const { fps, saveBattery } = this._options
    if (saveBattery && this._onBattery) return fps ? Math.min(fps, 30) : 30
    return fps
  }

  _wake() {
    if (this._clock || isShellClosing()) return
    const entry = this._views.find((e) => !e.destroyed && e.view.visible)
    if (!entry) return
    this._last = GLib.get_monotonic_time()
    const rate = this._frameRate()
    if (rate) {
      // a timer: a timeline would wake the shell at every refresh
      const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.floor(1000 / rate), () => {
        this._tick()
        return GLib.SOURCE_CONTINUE
      })
      this._clock = { stop: () => GLib.source_remove(id) }
      this._clockActor = null
    } else {
      const timeline = new Clutter.Timeline({ actor: entry.view, duration: 1000, repeat_count: -1 })
      timeline.connect('new-frame', () => this._tick())
      timeline.start()
      this._clock = timeline
      this._clockActor = entry.view
    }
  }

  _stopClock() {
    this._clock?.stop()
    this._clock = null
    this._clockActor = null
  }

  // called every frame: only a new target starts a transition
  _fade(duration = FADE_MS) {
    if (isShellClosing()) return
    const { menuOpacity } = this._options
    for (const entry of this._views) {
      if (entry.destroyed) continue
      const opacity = this._silent ? 0 : entry.underMenu ? menuOpacity : 255
      if (entry.opacity === opacity) continue
      entry.opacity = opacity
      entry.view.ease({ opacity, duration, mode: Clutter.AnimationMode.EASE_OUT_QUAD })
    }
  }

  // bars and peak marks into _heights and _marks; true when nothing moves
  _spectrumFrame(now, dt, demo) {
    const loudest = demo
      ? demoLevels(this._db, now / 1e6)
      : this._spectrum.analyse(this._db)
    this._levels.update(this._db, loudest, dt, this._options)
    const { mirrored } = this._options
    arrange(this._levels.bars, this._heights, mirrored)
    arrange(this._levels.peaks, this._marks, mirrored)
    return this._levels.quiet && loudest <= SILENCE_DB
  }

  // the waveform into _heights
  _scopeFrame(now, dt, demo) {
    const out = this._heights
    let peak = 0.6
    if (demo) {
      const t = now / 1e6
      for (let i = 0; i < out.length; i++)
        out[i] = 0.6 * Math.sin(i * 0.19 + t * 9) * Math.sin(i * 0.031 + t * 1.3)
    } else peak = this._spectrum.waveform(out)
    const quiet = peak < 10 ** (SILENCE_DB / 20)
    const { gain, autoGain } = this._options
    const target = gain * (autoGain ? Math.min(12, 0.9 / Math.max(peak, 0.001)) : 1)
    // down at once, up slowly
    const speed = 1 - Math.exp(-dt / (target < this._scopeGain ? 0.02 : 0.6))
    this._scopeGain += (target - this._scopeGain) * speed
    for (let i = 0; i < out.length; i++)
      out[i] = quiet ? 0 : Math.max(-1, Math.min(1, out[i] * this._scopeGain))
    return quiet
  }

  _tick() {
    if (isShellClosing()) {
      this._stopClock()
      return
    }
    const now = GLib.get_monotonic_time()
    const dt = Math.min((now - this._last) / 1e6, 0.1)
    this._last = now
    const demo = now < this._demoUntil
    if (now - this._samplesAt > STALE_US) this._spectrum.silence()
    const quiet =
      this._kind === 'scope'
        ? this._scopeFrame(now, dt, demo)
        : this._spectrumFrame(now, dt, demo)

    // a picture that lies still stays as painted
    if (!(quiet && this._flat)) {
      const { reverse, cycle, hideSilent } = this._options
      if (reverse) {
        this._heights.reverse()
        this._marks.reverse()
      }
      this._phase = (this._phase + dt * cycle * 0.5) % 2
      for (const entry of this._views)
        if (!entry.destroyed && entry.view.visible)
          entry.view.setLevels(this._heights, this._marks, this._phase)
      this._flat = quiet
      if (!quiet && hideSilent) {
        this._silent = false
        this._fade()
      }
    }

    if (quiet && !demo && now - this._loudAt > QUIET_US) {
      this._stopClock()
      if (this._options.hideSilent) {
        this._silent = true
        this._fade()
      }
    }
  }

  // 30 frames a second are enough on battery
  _watchPower() {
    this._powerCancel = new Gio.Cancellable()
    Gio.DBusProxy.new_for_bus(
      Gio.BusType.SYSTEM,
      Gio.DBusProxyFlags.DO_NOT_AUTO_START,
      null,
      'org.freedesktop.UPower',
      '/org/freedesktop/UPower',
      'org.freedesktop.UPower',
      this._powerCancel,
      (_source, result) => {
        let proxy
        try {
          proxy = Gio.DBusProxy.new_for_bus_finish(result)
        } catch {
          return // no UPower: a desktop, or a testbed
        }
        if (!this._capture) return
        const read = () => {
          const onBattery = !!proxy.get_cached_property('OnBattery')?.unpack()
          if (onBattery === this._onBattery) return
          this._onBattery = onBattery
          // the next frame runs at the new rate
          if (!this._clock) return
          this._stopClock()
          this._wake()
        }
        this._power = proxy
        this._powerId = proxy.connect('g-properties-changed', read)
        read()
      },
    )
  }
}
