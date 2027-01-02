/**
 * One actor that paints the whole visualizer: a single rectangle with a
 * fragment shader. A new frame only uploads the bar heights, so the shell's
 * thread does no drawing work and nothing is laid out again.
 */

import Clutter from 'gi://Clutter'
import Cogl from 'gi://Cogl'
import GObject from 'gi://GObject'

import { COLOR_MODES, fragmentFor, LAYOUTS, PEAK_STYLES } from './shaders.js'

// One compiled pipeline per style; views paint with copies of it. Kept while the
// visualizer is off, as at every lock: Cogl tells shaders apart by snippet
// object, so a new template is a new program to compile.
const templates = new Map()

function pipelineFor(style) {
  let template = templates.get(style)
  if (!template) {
    const { declarations, code } = fragmentFor(style)
    const context = global.stage.get_context().get_backend().get_cogl_context()
    template = Cogl.Pipeline.new(context)
    // a layer, or the snippet has no texture coordinates to read
    template.set_layer_null_texture(0)
    // Cogl blends only what it knows to be translucent, and cannot know that
    // of a shader: without this the clear pixels are written as black holes.
    // The shader never reads this colour.
    template.set_color(new Cogl.Color({ red: 0, green: 0, blue: 0, alpha: 0 }))
    const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null)
    snippet.set_replace(code)
    template.add_snippet(snippet)
    templates.set(style, template)
  }
  return template.copy()
}

export const VisualizerView = GObject.registerClass(
  { GTypeName: 'HsxAudioVisualizerView' },
  class VisualizerView extends Clutter.Actor {
    constructor() {
      super({ name: 'hsxAudioVisualizer', reactive: false })
      this._rect = new Clutter.ActorBox()
      this._look = null
      this._pipeline = null
      this._locations = new Map()
    }

    _set(name, components, values) {
      let location = this._locations.get(name)
      if (location === undefined) {
        location = this._pipeline.get_uniform_location(name)
        this._locations.set(name, location)
      }
      this._pipeline.set_uniform_float(location, components, values.length / components, values)
    }

    /**
     * @param {object} look
     * @param {string} look.style key of STYLES
     * @param {string} look.layout one of LAYOUTS
     * @param {string} look.colorMode one of COLOR_MODES but 'accent'
     * @param {string} look.peakStyle one of PEAK_STYLES
     * @param {number[][]} look.colors three colours as [r, g, b] 0..1
     * @param {number[]|null} look.peakColor null: the colour of the bar
     * @param {number[]} look.hue first hue and span, in turns
     * @param {number} look.bars
     * Sizes in logical px (minHeight, thickness, blockHeight); the rest are
     * factors: gap, roundness, glow, reflection, opacity 0..1, fade -1..1.
     */
    setLook(look) {
      this._look = look
      this._pipeline = pipelineFor(look.style)
      this._locations.clear()
      const [first, middle, last] = look.colors
      this._set('u_c1', 3, first)
      this._set('u_c2', 3, middle)
      this._set('u_c3', 3, last)
      this._set('u_peak', 4, look.peakColor ? [...look.peakColor, 1] : [0, 0, 0, 0])
      this._set('u_shape', 4, [look.gap, look.minHeight, look.thickness, look.blockHeight])
      this._set('u_form', 4, [
        look.roundness,
        Math.max(0, LAYOUTS.indexOf(look.layout)),
        Math.max(0, PEAK_STYLES.indexOf(look.peakStyle)),
        Math.max(0, COLOR_MODES.indexOf(look.colorMode)),
      ])
      this.setLevels(new Array(look.bars).fill(0), new Array(look.bars).fill(0), 0)
    }

    /**
     * @param {number[]} bars heights 0..1 (a waveform: -1..1)
     * @param {number[]} peaks marks 0..1
     * @param {number} phase of the colour animation
     */
    setLevels(bars, peaks, phase) {
      this._set('u_h', 1, bars)
      this._set('u_p', 1, peaks)
      this._set('u_hue', 4, [...this._look.hue, phase, 0])
      this.queue_redraw()
    }

    vfunc_paint_node(root) {
      const look = this._look
      const [width, height] = this.get_size()
      if (!look || width <= 0 || height <= 0) return
      this._set('u_size', 4, [width, height, look.bars, 1 / this.get_resource_scale()])
      this._set('u_fx', 4, [
        (look.opacity * this.get_paint_opacity()) / 255,
        look.glow,
        look.fade,
        look.reflection,
      ])
      const node = new Clutter.PipelineNode(this._pipeline)
      this._rect.x2 = width
      this._rect.y2 = height
      node.add_texture_rectangle(this._rect, 0, 0, width, height)
      root.add_child(node)
    }
  },
)
