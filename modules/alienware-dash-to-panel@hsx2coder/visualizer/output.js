/**
 * Whether what is played can be heard: not while the default output (the one
 * that is recorded) is muted, at zero volume or missing. Asks the mixer behind
 * the Shell's volume slider and only listens to its signals.
 */

import Gvc from 'gi://Gvc'

import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js'

import { isAudible } from './analyzer.js'

export class OutputWatch {
  /** @param {() => void} onChange `audible` changed */
  constructor(onChange) {
    this.audible = true
    this._onChange = null
    this._sink = null
    this._control = Volume.getMixerControl()
    this._control.connectObject(
      'state-changed',
      () => this._follow(),
      'default-sink-changed',
      () => this._follow(),
      'stream-removed',
      () => this._follow(),
      this,
    )
    this._follow()
    this._onChange = onChange
  }

  destroy() {
    this._onChange = null
    this._control.disconnectObject(this)
    this._sink?.disconnectObject(this)
    this._sink = null
  }

  get _ready() {
    return this._control.get_state() === Gvc.MixerControlState.READY
  }

  // the default output is another stream after a device comes or goes
  _follow() {
    const sink = this._ready ? this._control.get_default_sink() : null
    if (sink !== this._sink) {
      this._sink?.disconnectObject(this)
      this._sink = sink
      sink?.connectObject(
        'notify::is-muted',
        () => this._update(),
        'notify::volume',
        () => this._update(),
        this,
      )
    }
    this._update()
  }

  _update() {
    const audible = isAudible(this._ready, this._sink)
    if (audible === this.audible) return
    this.audible = audible
    this._onChange?.()
  }
}
