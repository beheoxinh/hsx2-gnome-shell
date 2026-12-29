/** The "Audio Visualizer" section of the panel preferences. */

import Adw from 'gi://Adw'
import Gdk from 'gi://Gdk'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Gtk from 'gi://Gtk'

import { gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js'

import { LOOK_KEYS, PRESETS } from './presets.js'
import { STYLES } from './shaders.js'

const PREFIX = 'audio-visualizer-'

const STYLE_LABELS = [
  ['bars', 'Bars'],
  ['capsules', 'Capsules'],
  ['outline', 'Hollow bars'],
  ['spikes', 'Spikes'],
  ['needles', 'Needles'],
  ['blocks', 'LED blocks'],
  ['dots', 'Dots'],
  ['diamonds', 'Diamonds'],
  ['beads', 'Floating beads'],
  ['wave', 'Filled wave'],
  ['line', 'Line'],
  ['mountain', 'Mountain'],
  ['layers', 'Layered waves'],
  ['strings', 'Strings'],
  ['scope', 'Oscilloscope'],
]

/** the rows of one preferences section and the settings behind them */
class Builder {
  constructor(settings) {
    this.settings = settings
  }

  page(title, icon) {
    const page = new Adw.PreferencesPage({ title, icon_name: icon })
    page._handlers = []
    page.connect('destroy', () => page._handlers.forEach((id) => this.settings.disconnect(id)))
    this._page = page
    return page
  }

  group(title, description = null) {
    const group = new Adw.PreferencesGroup({ title, description })
    this._page.add(group)
    this._group = group
    return group
  }

  add(row) {
    this._group.add(row)
    return row
  }

  /** runs fn now and whenever one of the keys changes, while the page lives */
  watch(names, fn) {
    for (const name of names)
      this._page._handlers.push(this.settings.connect(`changed::${PREFIX}${name}`, fn))
    fn()
  }

  get(name) {
    return this.settings.get_value(PREFIX + name).unpack()
  }

  set(name, value) {
    const key = PREFIX + name
    const type = this.settings.settings_schema.get_key(key).get_value_type().dup_string()
    this.settings.set_value(key, new GLib.Variant(type, value))
  }

  toggle(name, title, subtitle = null) {
    const row = new Adw.SwitchRow({ title, subtitle })
    this.settings.bind(PREFIX + name, row, 'active', Gio.SettingsBindFlags.DEFAULT)
    return this.add(row)
  }

  /** the range is that of the schema */
  spin(name, title, step, subtitle = null) {
    const [, limits] = this.settings.settings_schema
      .get_key(PREFIX + name)
      .get_range()
      .recursiveUnpack()
    const row = new Adw.SpinRow({
      title,
      subtitle,
      adjustment: new Gtk.Adjustment({
        lower: limits[0],
        upper: limits[1],
        step_increment: step,
        page_increment: step * 4,
      }),
    })
    this.settings.bind(PREFIX + name, row, 'value', Gio.SettingsBindFlags.DEFAULT)
    return this.add(row)
  }

  /** @param {[string, string][]} choices stored value and label */
  choice(name, title, choices, subtitle = null) {
    const row = new Adw.ComboRow({
      title,
      subtitle,
      model: Gtk.StringList.new(choices.map(([, label]) => _(label))),
    })
    this.watch([name], () => {
      const value = this.get(name)
      row.selected = Math.max(0, choices.findIndex(([id]) => id === value))
    })
    row.connect('notify::selected', () => this.set(name, choices[row.selected][0]))
    return this.add(row)
  }

  color(name, title) {
    const row = new Adw.ActionRow({ title })
    const button = new Gtk.ColorDialogButton({
      dialog: new Gtk.ColorDialog({ with_alpha: false, title }),
      valign: Gtk.Align.CENTER,
    })
    const hex = (rgba) =>
      '#' +
      [rgba.red, rgba.green, rgba.blue]
        .map((v) => Math.round(v * 255).toString(16).padStart(2, '0'))
        .join('')
    this.watch([name], () => {
      const rgba = new Gdk.RGBA()
      if (rgba.parse(this.get(name)) && hex(rgba) !== hex(button.rgba)) button.rgba = rgba
    })
    button.connect('notify::rgba', () => this.set(name, hex(button.rgba)))
    row.add_suffix(button)
    row.activatable_widget = button
    return this.add(row)
  }

  button(title, subtitle, label, onClick) {
    const row = new Adw.ActionRow({ title, subtitle })
    const button = new Gtk.Button({ label, valign: Gtk.Align.CENTER })
    button.connect('clicked', onClick)
    row.add_suffix(button)
    row.activatable_widget = button
    return this.add(row)
  }
}

function generalPage(b) {
  const page = b.page(_('General'), 'preferences-system-symbolic')

  b.group(
    _('Audio Visualizer'),
    _('Draws what your speakers play, without any background. It never takes a click. It rests while the output is muted, at zero volume or missing. Only the output is read: the microphone is not used.'),
  )
  const missing = ['pw-record', 'stdbuf'].filter((name) => !GLib.find_program_in_path(name))
  if (missing.length)
    b.add(
      new Adw.ActionRow({
        title: _('Not available'),
        subtitle: `${_('Install these programs first:')} ${missing.join(', ')}`,
        css_classes: ['error'],
      }),
    )
  b.toggle('enabled', _('Show Audio Visualizer'))
  const demo = b.button(
    _('Try it out'),
    _('Eight seconds of made-up sound, to see a look while nothing plays'),
    _('Play demo'),
    () => b.set('preview', (b.get('preview') + 1) % 1000000000),
  )
  b.watch(['enabled'], () => (demo.sensitive = b.get('enabled')))

  b.group(_('Looks'))
  const looks = b.add(
    new Adw.ComboRow({
      title: _('Ready-made look'),
      subtitle: _('Replaces shape, colour and size'),
      model: Gtk.StringList.new([_('Choose…'), ...PRESETS.map((p) => _(p.name))]),
    }),
  )
  const apply = (values) => {
    for (const name of LOOK_KEYS) b.settings.reset(PREFIX + name)
    for (const [name, value] of Object.entries(values)) b.set(name, value)
  }
  looks.connect('notify::selected', () => {
    const preset = PRESETS[looks.selected - 1]
    if (!preset) return
    apply(preset.values)
    looks.selected = 0
  })
  b.button(_('Keep this look'), _('One look of your own'), _('Save'), () =>
    b.set('user-preset', JSON.stringify(Object.fromEntries(LOOK_KEYS.map((n) => [n, b.get(n)])))),
  )
  const restore = b.button(_('Return to your look'), null, _('Restore'), () => {
    try {
      apply(JSON.parse(b.get('user-preset')))
    } catch (e) {
      logError(e, '[audio-visualizer] saved look')
    }
  })
  b.watch(['user-preset'], () => (restore.sensitive = b.get('user-preset') !== ''))
  b.button(_('Start over'), _('Every visualizer setting back to its default'), _('Reset'), () => {
    for (const key of b.settings.list_keys())
      if (key.startsWith(PREFIX) && !/-(enabled|preview|user-preset)$/.test(key))
        b.settings.reset(key)
  })

  b.group(_('Placement'))
  const placement = b.choice('placement', _('Position'), [
    ['above-panel', 'On the panel'],
    ['desktop', 'On the wallpaper'],
  ])
  b.choice('monitors', _('Monitors'), [
    ['primary', 'Primary monitor'],
    ['all', 'All monitors'],
  ])
  b.spin('height', _('Height (px)'), 8)
  b.spin('width', _('Width (%)'), 5)
  const alignment = b.choice('alignment', _('Alignment'), [
    ['start', 'Left'],
    ['center', 'Centre'],
    ['end', 'Right'],
  ])
  b.watch(['width'], () => (alignment.visible = b.get('width') < 100))
  b.spin('offset', _('Raise by (px)'), 4, _('Distance from the panel or the bottom edge'))
  const maximized = b.toggle('hide-maximized', _('Hide while a window is maximized'))
  const menus = b.spin(
    'menu-opacity',
    _('Opacity under app menus (%)'),
    5,
    _('While a menu or tooltip of an app is over it: 0 hides it, 100 changes nothing'),
  )
  const covered = b.toggle(
    'pause-covered',
    _('Pause when covered'),
    _('While windows hide the wallpaper behind it'),
  )
  b.watch(['placement'], () => {
    const desktop = b.get('placement') === 'desktop'
    placement.subtitle = desktop
      ? _('Bottom of the screen, behind windows and the panel')
      : _('Over windows, clicks go through; hidden in fullscreen')
    covered.visible = desktop
    maximized.visible = menus.visible = !desktop
  })

  b.group(_('Performance'))
  b.spin('fps', _('Frames per second'), 15, _('30 costs less; 0 follows the refresh rate'))
  b.toggle('save-battery', _('Save power on battery'), _('At most 30 frames per second'))
  b.toggle('hide-silent', _('Fade out when nothing plays'))
  return page
}

function shapePage(b) {
  const page = b.page(_('Shape'), 'view-grid-symbolic')

  b.group(_('Style'))
  b.choice('style', _('Style'), STYLE_LABELS)
  b.choice('layout', _('Layout'), [
    ['bottom', 'Rising from the bottom'],
    ['center', 'Both ways from the middle'],
    ['reflection', 'With a reflection'],
    ['arc', 'Sunburst (half circle)'],
    ['top', 'Hanging from the top'],
  ])
  const reflection = b.spin('reflection', _('Reflection strength (%)'), 5)
  b.watch(['layout'], () => (reflection.visible = b.get('layout') === 'reflection'))

  b.group(_('Proportions'))
  b.spin('bars', _('Number of bars'), 8)
  const gap = b.spin('gap', _('Space between bars (%)'), 5)
  const roundness = b.spin('roundness', _('Rounded corners (%)'), 10)
  const thickness = b.spin('thickness', _('Line width (px)'), 1)
  const block = b.spin('block-height', _('Block height (px)'), 1)
  b.spin('min-height', _('Minimum bar height (px)'), 1)
  const mirrored = b.toggle('mirrored', _('Mirrored'), _('Low notes in the middle, high notes on both sides'))
  b.toggle('reverse', _('Reverse'), _('Low notes on the right'))

  const peaks = b.group(_('Peak marks'))
  b.choice('peak-style', _('Falling marks'), [
    ['none', 'None'],
    ['line', 'Dashes'],
    ['dot', 'Dots'],
  ])
  const hold = b.spin('peak-hold', _('Time they stay (ms)'), 100)
  const speed = b.spin('peak-fall', _('Falling speed (%)'), 10)
  b.watch(['peak-style'], () => (hold.visible = speed.visible = b.get('peak-style') !== 'none'))

  b.watch(['style'], () => {
    const style = b.get('style')
    const kind = STYLES[style]?.kind
    gap.visible = peaks.visible = kind === 'slot'
    mirrored.visible = kind !== 'scope'
    roundness.visible = ['bars', 'outline', 'blocks'].includes(style)
    thickness.visible = ['outline', 'needles', 'wave', 'line', 'strings', 'scope'].includes(style)
    block.visible = style === 'blocks'
  })
  return page
}

function colorPage(b) {
  const page = b.page(_('Colour'), 'applications-graphics-symbolic')

  b.group(_('Colouring'))
  b.choice('color-mode', _('Mode'), [
    ['rainbow', 'Spectrum'],
    ['gradient-horizontal', 'Gradient, left to right'],
    ['gradient-vertical', 'Gradient, bottom to top'],
    ['level', 'By loudness of each bar'],
    ['solid', 'One colour'],
    ['accent', 'System accent colour'],
  ])
  const first = b.color('color', _('First colour'))
  const second = b.color('color-2', _('Second colour'))
  const three = b.toggle('color-three', _('Three colours'))
  const third = b.color('color-3', _('Third colour'))
  const hueStart = b.spin('hue-start', _('First hue (°)'), 10)
  const hueSpan = b.spin('hue-span', _('Hues covered (°)'), 20, _('Negative runs the other way'))
  const cycle = b.spin('color-cycle', _('Moving colours'), 5, _('0 keeps them still'))
  b.watch(['color-mode', 'color-three'], () => {
    const mode = b.get('color-mode')
    const gradient = mode.startsWith('gradient') || mode === 'level'
    first.visible = gradient || mode === 'solid'
    second.visible = three.visible = gradient
    third.visible = gradient && b.get('color-three')
    hueStart.visible = hueSpan.visible = mode === 'rainbow'
    cycle.visible = mode === 'rainbow' || mode === 'gradient-horizontal'
  })

  b.group(_('Effects'))
  b.spin('opacity', _('Opacity (%)'), 5)
  b.spin('glow', _('Glow (%)'), 5)
  b.spin('fade', _('Fade (%)'), 10, _('Positive fades the base, negative the tips'))

  const marks = b.group(_('Peak mark colour'))
  b.toggle('peak-color-custom', _('Own colour'))
  const mark = b.color('peak-color', _('Colour'))
  b.watch(['peak-color-custom'], () => (mark.visible = b.get('peak-color-custom')))
  b.watch(['style', 'peak-style'], () => {
    marks.visible = STYLES[b.get('style')]?.kind === 'slot' && b.get('peak-style') !== 'none'
  })
  return page
}

function motionPage(b) {
  const page = b.page(_('Response'), 'audio-speakers-symbolic')

  b.group(_('Loudness'))
  b.toggle('auto-gain', _('Follow the loudness'), _('Same height at low and high volume'))
  b.spin('sensitivity', _('Sensitivity (%)'), 25)

  const motion = b.group(_('Movement'))
  b.spin('rise', _('Rise time (%)'), 5, _('0 jumps up at once'))
  b.spin('fall', _('Fall time (%)'), 5, _('Higher sinks more slowly'))

  const range = b.group(_('Frequencies'))
  b.spin('freq-min', _('Lowest (Hz)'), 10)
  b.spin('freq-max', _('Highest (Hz)'), 500)
  b.spin('tilt', _('Lift of the high notes (dB per octave)'), 1)

  b.watch(['style'], () => {
    motion.visible = range.visible = b.get('style') !== 'scope'
  })
  return page
}

/**
 * @param {Gio.Settings} settings the panel settings
 * @returns {Adw.PreferencesPage[]}
 */
export function buildAudioVisualizerPages(settings) {
  const builder = new Builder(settings)
  return [generalPage, shapePage, colorPage, motionPage].map((build) => build(builder))
}

/** the pages behind a switcher */
export function buildAudioVisualizerWidget(settings) {
  const stack = new Adw.ViewStack({ vexpand: true })
  buildAudioVisualizerPages(settings).forEach((page, i) =>
    stack.add_titled_with_icon(page, `audio-visualizer-${i}`, page.title, page.icon_name),
  )
  const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, margin_top: 12 })
  box.append(
    new Adw.ViewSwitcher({ stack, policy: Adw.ViewSwitcherPolicy.WIDE, halign: Gtk.Align.CENTER }),
  )
  box.append(stack)
  return box
}
