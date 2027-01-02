/*
 * This file is part of the Dash-To-Panel extension for Gnome 3
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 *
 * Credits:
 * This file is based on code from the Dash to Dock extension by micheleg
 * and code from the Taskbar extension by Zorin OS
 * Some code was also adapted from the upstream Gnome Shell source code.
 */

import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import GObject from 'gi://GObject'
import Meta from 'gi://Meta'
import Shell from 'gi://Shell'
import St from 'gi://St'

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js'
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js'
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import { EventEmitter } from 'resource:///org/gnome/shell/misc/signals.js'

import * as AppIcons from './appIcons.js'
import * as OverflowFan from './overflowFan.js'
import * as PanelManager from './panelManager.js'
import * as PanelSettings from './panelSettings.js'
import * as Pos from './panelPositions.js'
import * as Utils from './utils.js'
import * as WindowPreview from './windowPreview.js'
import { sharpenText } from '../../lib/sharpText.js'
import { SETTINGS, tracker } from './extension.js'
import {
  OverflowMode,
  computeElasticSqueeze,
  computeAdaptiveHoverZoom,
  partitionStackedFanItems,
  computePageSnapState,
  computePageSnapTarget,
  computeTaskbarWidthLimit,
  isIdlePin,
  stackPillsForCount,
  aggregateHiddenNotifications,
} from './taskbarOverflowLogic.js'

function _isSafeActor(actor) {
  if (!actor) return false
  try {
    // Never stringify a GObject wrapper: the stringify itself emits
    // "Object St.Label (0x...), has been already disposed" warnings.
    // Only JS-side flags are safe to read (same pattern as host.js).
    if (actor._isDestroyed === true) return false
    if (actor._destroyed === true) return false
    return true
  } catch (_) {
    return false
  }
}

// Marks an actor as gone the moment it is destroyed, so _isSafeActor() can
// answer without ever touching the (possibly disposed) GObject wrapper.
function _watchDestroy(actor) {
  if (!actor || actor._isDestroyWatched) return
  try {
    actor._isDestroyWatched = true
    if (actor._isDestroyed !== true) actor._isDestroyed = false
    actor.connect('destroy', () => { actor._isDestroyed = true })
  } catch (_) {}
}

const SearchController = Main.overview.searchController

export var hotkeyAppNumbers = new Map()

export function resetHotkeyAppNumbers() {
  hotkeyAppNumbers.clear()
}

export const DASH_ANIMATION_TIME = 0.2 // Dash.DASH_ANIMATION_TIME is now private
const DASH_ITEM_HOVER_TIMEOUT = 300 // Dash.DASH_ITEM_HOVER_TIMEOUT is now private
export const MIN_ICON_SIZE = 4
const PINNED_DIVIDER_SIZE = 10
const MIN_STACK_TRIGGER_SIZE = 40

const T1 = 'ensureAppIconVisibilityTimeout'
const T2 = 'showLabelTimeout'
const T3 = 'resetHoverTimeout'

/**
 * Extend DashItemContainer
 *
 * - set label position based on taskbar orientation
 *
 *  I can't subclass the original object because of this: https://bugzilla.gnome.org/show_bug.cgi?id=688973.
 *  thus use this ugly pattern.
 */

export function extendDashItemContainer(dashItemContainer) {
  dashItemContainer.showLabel = AppIcons.ItemShowLabel
}

// Read on every pointer motion over the taskbar, per icon: with RIPPLE or
// PLANK each getter unpacked a GVariant dict, about a hundred per tick for
// twenty icons. The values are cached until an animate-appicon-hover* key
// changes (Taskbar connects invalidate()) or SETTINGS is a new object after
// a lock cycle.
const iconAnimationSettings = {
  _cache: null,
  _cacheFor: null,

  invalidate() {
    this._cache = null
    this._cacheFor = null
  },

  _values() {
    if (this._cache && this._cacheFor === SETTINGS) return this._cache

    const type = SETTINGS.get_string('animate-appicon-hover-animation-type')
    const dictValue = (key) =>
      SETTINGS.get_value(`animate-appicon-hover-animation-${key}`).deep_unpack()[type] || 0

    this._cache = {
      type: SETTINGS.get_boolean('animate-appicon-hover') ? type : '',
      convexity: Math.max(0, dictValue('convexity')),
      duration: dictValue('duration'),
      extent: Math.max(1, dictValue('extent')),
      rotation: dictValue('rotation'),
      travel: Math.max(-1, dictValue('travel')),
      zoom: Math.max(0.5, dictValue('zoom')),
    }
    this._cacheFor = SETTINGS
    return this._cache
  },

  get type() {
    return this._values().type
  },

  get convexity() {
    return this._values().convexity
  },

  get duration() {
    return this._values().duration
  },

  get extent() {
    return this._values().extent
  },

  get rotation() {
    return this._values().rotation
  },

  get travel() {
    return this._values().travel
  },

  get zoom() {
    return this._values().zoom
  },
}

const OverflowRailActor = GObject.registerClass(
  {},
  class OverflowRailActor extends St.Widget {
    _init(delegate) {
      super._init({
        style_class: 'dtp-overflow-rail',
        layout_manager: new Clutter.FixedLayout(),
        reactive: true,
        visible: false,
      })
      this._delegate = delegate
      this._railLen = 0
      this._railThick = 0
      this._thumbStartFrac = 0
      this._thumbSizeFrac = 1
      this._lastThumbPos = -1
      this._lastThumbLen = -1

      this._track = new St.Widget({
        style_class: 'dtp-overflow-rail-track',
        reactive: false,
      })
      this._thumb = new St.Widget({
        style_class: 'dtp-overflow-rail-thumb',
        reactive: false,
      })
      this.add_child(this._track)
      this.add_child(this._thumb)
    }

    _computeThumbMetrics(railLen) {
      const vertical = this._delegate.dtpPanel.geom.vertical
      const thumbLen = Math.max(8, Math.round(railLen * this._thumbSizeFrac))
      let thumbPos = Math.min(
        Math.max(0, railLen - thumbLen),
        Math.round(railLen * this._thumbStartFrac),
      )
      const isRtl =
        !vertical &&
        (this.get_text_direction() === Clutter.TextDirection.RTL ||
          Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)
      if (isRtl) {
        thumbPos = Math.max(0, railLen - thumbLen - thumbPos)
      }
      return { thumbPos, thumbLen }
    }

    setThumbRatios(startFrac, sizeFrac) {
      const nextStart = Number.isFinite(startFrac)
        ? Math.max(0, Math.min(1, startFrac))
        : 0
      const nextSize = Number.isFinite(sizeFrac)
        ? Math.max(0.08, Math.min(1, sizeFrac))
        : 1
      if (
        Math.abs(nextStart - this._thumbStartFrac) < 1e-4 &&
        Math.abs(nextSize - this._thumbSizeFrac) < 1e-4
      ) {
        return
      }
      this._thumbStartFrac = nextStart
      this._thumbSizeFrac = nextSize

      if (this._railLen <= 0 || this._railThick <= 0) return

      const vertical = this._delegate.dtpPanel.geom.vertical
      const { thumbPos, thumbLen } = this._computeThumbMetrics(this._railLen)
      if (
        thumbPos === this._lastThumbPos &&
        thumbLen === this._lastThumbLen
      ) {
        return
      }

      if (thumbLen !== this._lastThumbLen) {
        this._lastThumbPos = thumbPos
        this._lastThumbLen = thumbLen
        this.queue_relayout()
        return
      }

      this._lastThumbPos = thumbPos
      if (vertical) {
        this._thumb.translation_x = 0
        this._thumb.translation_y = thumbPos
      } else {
        this._thumb.translation_y = 0
        this._thumb.translation_x = thumbPos
      }
    }

    vfunc_allocate(box) {
      Utils.sanitizeBox(box, 'taskbar-rail')
      this.set_allocation(box)
      const panel = this._delegate.dtpPanel
      const vertical = panel.geom.vertical
      const c1 = panel.varCoord.c1
      const c2 = panel.varCoord.c2
      const fc1 = panel.fixedCoord.c1
      const fc2 = panel.fixedCoord.c2
      const railLen = Math.max(0, box[c2] - box[c1])
      const railThick = Math.max(0, box[fc2] - box[fc1])
      this._railLen = railLen
      this._railThick = railThick

      const trackThick = Math.min(2, railThick)
      const crossOff = Math.max(0, Math.round((railThick - trackThick) * 0.5))

      const trackBox = new Clutter.ActorBox()
      trackBox[c1] = 0
      trackBox[c2] = railLen
      trackBox[fc1] = crossOff
      trackBox[fc2] = crossOff + trackThick
      Utils.sanitizeBox(trackBox, 'taskbar-rail-track')
      this._track.allocate(trackBox)

      const psState = this._delegate._pageSnapState
      if (psState) {
        this._thumbStartFrac = psState.railThumbStart
        this._thumbSizeFrac = psState.railThumbSize
      }
      const { thumbPos, thumbLen } = this._computeThumbMetrics(railLen)
      this._lastThumbPos = thumbPos
      this._lastThumbLen = thumbLen

      const thumbBox = new Clutter.ActorBox()
      thumbBox[c1] = 0
      thumbBox[c2] = Math.min(railLen, thumbLen)
      thumbBox[fc1] = crossOff
      thumbBox[fc2] = crossOff + trackThick
      Utils.sanitizeBox(thumbBox, 'taskbar-rail-thumb')
      this._thumb.allocate(thumbBox)

      if (vertical) {
        this._thumb.translation_x = 0
        this._thumb.translation_y = thumbPos
      } else {
        this._thumb.translation_y = 0
        this._thumb.translation_x = thumbPos
      }
    }
  },
)

/* This class is a fork of the upstream DashActor class (ui.dash.js)
 *
 * Summary of changes:
 * - modified chldBox calculations for when 'show-apps-at-top' option is checked
 * - handle horizontal dash
 */
export const TaskbarActor = GObject.registerClass(
  {},
  class TaskbarActor extends St.Widget {
    _init(delegate) {
      this._delegate = delegate
      this._lastAvailVarSize = 0
      super._init({
        name: 'dashtopanelTaskbar',
        layout_manager: new Clutter.BoxLayout({
          orientation:
            Clutter.Orientation[
              delegate.dtpPanel.getOrientation().toUpperCase()
            ],
        }),
        clip_to_allocation: true,
      })
    }

    vfunc_allocate(box) {
      Utils.sanitizeBox(box, 'taskbar')
      this.set_allocation(box)

      let panel = this._delegate.dtpPanel
      let isVertical = panel.geom.vertical
      let availFixedSize = box[panel.fixedCoord.c2] - box[panel.fixedCoord.c1]
      let availVarSize = box[panel.varCoord.c2] - box[panel.varCoord.c1]
      this._lastAvailVarSize = availVarSize

      let scrollview = this._delegate._scrollView
      let stackBtn = this._delegate._overflowStackBtn
      let pinsBtn = this._delegate._overflowPinsBtn
      let prevBtn = this._delegate._prevChevronBtn
      let nextBtn = this._delegate._nextChevronBtn
      let railActor = this._delegate._railActor
      let divider = this._delegate._pinnedDivider

      let isRtl =
        !isVertical &&
        (this.get_text_direction() === Clutter.TextDirection.RTL ||
          Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)

      let orientation = panel.getOrientation()
      let childBox = new Clutter.ActorBox()

      let prevSize =
        prevBtn && prevBtn.visible
          ? Math.min(
              availVarSize,
              Utils.finiteSize(prevBtn[panel.sizeFunc](availFixedSize)[1], 30, 'prev-btn'),
            )
          : 0
      let nextSize =
        nextBtn && nextBtn.visible
          ? Math.min(
              availVarSize,
              Utils.finiteSize(nextBtn[panel.sizeFunc](availFixedSize)[1], 30, 'next-btn'),
            )
          : 0
      let stackSize =
        stackBtn && stackBtn.visible
          ? Math.min(
              availVarSize,
              Utils.finiteSize(stackBtn[panel.sizeFunc](availFixedSize)[1], 40, 'stack-btn'),
            )
          : 0

      let pinsSize =
        pinsBtn && pinsBtn.visible
          ? Math.min(
              availVarSize,
              Utils.finiteSize(pinsBtn[panel.sizeFunc](availFixedSize)[1], 40, 'pins-btn'),
            )
          : 0

      let prevGap = prevSize > 0 ? prevSize + 4 : 0
      let nextGap = nextSize > 0 ? nextSize + 4 : 0
      let stackGap = stackSize > 0 ? stackSize + 4 : 0
      let pinsGap = pinsSize > 0 ? pinsSize + 4 : 0

      let [, rawScrollNat] = scrollview[panel.sizeFunc](availFixedSize)
      rawScrollNat = Utils.finiteSize(rawScrollNat, 0, 'taskbar-scroll')

      let scrollStart
      let scrollEnd
      if (isRtl) {
        scrollEnd = Math.max(
          box[panel.varCoord.c1],
          box[panel.varCoord.c2] - prevGap - pinsGap,
        )
        let minScrollStart = Math.min(
          scrollEnd,
          box[panel.varCoord.c1] + nextGap + stackGap,
        )
        scrollStart =
          stackGap > 0 || (prevGap === 0 && nextGap === 0)
            ? Math.max(minScrollStart, scrollEnd - rawScrollNat)
            : minScrollStart
      } else {
        scrollStart = box[panel.varCoord.c1] + prevGap + pinsGap
        let maxScrollEnd = Math.max(
          scrollStart,
          box[panel.varCoord.c2] - nextGap - stackGap,
        )
        scrollEnd =
          stackGap > 0 || (prevGap === 0 && nextGap === 0)
            ? Math.min(maxScrollEnd, scrollStart + rawScrollNat)
            : maxScrollEnd
      }

      let railThickness = railActor && railActor.visible ? 3 : 0
      let fixedStart = box[panel.fixedCoord.c1]
      let fixedEnd = box[panel.fixedCoord.c2]
      if (railThickness > 0) {
        if (
          panel.geom.position === St.Side.TOP ||
          panel.geom.position === St.Side.LEFT
        ) {
          fixedStart += railThickness
        } else {
          fixedEnd -= railThickness
        }
      }

      childBox[panel.varCoord.c1] = scrollStart
      childBox[panel.varCoord.c2] = Math.max(scrollStart, scrollEnd)
      childBox[panel.fixedCoord.c1] = fixedStart
      childBox[panel.fixedCoord.c2] = Math.max(fixedStart, fixedEnd)
      Utils.sanitizeBox(childBox, 'taskbar-scroll')
      scrollview.allocate(childBox)

      let [scrollValue, , upper, , , pageSize] =
        scrollview[orientation[0] + 'adjustment'].get_values()
      upper = Math.floor(upper)
      scrollview._dtpFadeSize =
        upper > pageSize ? Math.min(28, Math.round(this._delegate.iconSize * 0.7)) : 0
      this._delegate._maybeUpdateScrollviewFade()

      const allocatePill = (btn, size, start) => {
        let [, crossNat] = btn[isVertical ? 'get_preferred_width' : 'get_preferred_height'](
          size,
        )
        let crossH = Math.min(
          availFixedSize,
          Utils.finiteSize(crossNat, availFixedSize, 'stack-cross'),
        )
        let crossOffset = Math.max(0, Math.round((availFixedSize - crossH) * 0.5))
        childBox[panel.varCoord.c1] = Math.max(box[panel.varCoord.c1], start)
        childBox[panel.varCoord.c2] = Math.min(
          box[panel.varCoord.c2],
          childBox[panel.varCoord.c1] + size,
        )
        childBox[panel.fixedCoord.c1] = box[panel.fixedCoord.c1] + crossOffset
        childBox[panel.fixedCoord.c2] = childBox[panel.fixedCoord.c1] + crossH
        Utils.sanitizeBox(childBox, 'taskbar-stack')
        btn.allocate(childBox)
      }
      if (stackBtn && stackBtn.visible) {
        allocatePill(
          stackBtn,
          stackSize,
          isRtl
            ? scrollStart - 4 - stackSize
            : Math.min(box[panel.varCoord.c2] - stackSize, scrollEnd + 4),
        )
      }
      if (pinsBtn && pinsBtn.visible) {
        allocatePill(
          pinsBtn,
          pinsSize,
          isRtl
            ? Math.min(box[panel.varCoord.c2] - pinsSize, scrollEnd + 4)
            : scrollStart - 4 - pinsSize,
        )
      }

      if (prevBtn && prevBtn.visible) {
        let [, crossNat] = prevBtn[isVertical ? 'get_preferred_width' : 'get_preferred_height'](
          prevSize,
        )
        let crossH = Math.min(
          availFixedSize,
          Utils.finiteSize(crossNat, availFixedSize, 'prev-cross'),
        )
        let crossOffset = Math.max(0, Math.round((availFixedSize - crossH) * 0.5))
        if (isRtl) {
          childBox[panel.varCoord.c1] = Math.max(
            box[panel.varCoord.c1],
            box[panel.varCoord.c2] - prevSize,
          )
          childBox[panel.varCoord.c2] = box[panel.varCoord.c2]
        } else {
          childBox[panel.varCoord.c1] = box[panel.varCoord.c1]
          childBox[panel.varCoord.c2] = box[panel.varCoord.c1] + prevSize
        }
        childBox[panel.fixedCoord.c1] = box[panel.fixedCoord.c1] + crossOffset
        childBox[panel.fixedCoord.c2] = childBox[panel.fixedCoord.c1] + crossH
        Utils.sanitizeBox(childBox, 'taskbar-prev')
        prevBtn.allocate(childBox)
      }

      if (nextBtn && nextBtn.visible) {
        let [, crossNat] = nextBtn[isVertical ? 'get_preferred_width' : 'get_preferred_height'](
          nextSize,
        )
        let crossH = Math.min(
          availFixedSize,
          Utils.finiteSize(crossNat, availFixedSize, 'next-cross'),
        )
        let crossOffset = Math.max(0, Math.round((availFixedSize - crossH) * 0.5))
        if (isRtl) {
          childBox[panel.varCoord.c1] = box[panel.varCoord.c1]
          childBox[panel.varCoord.c2] = box[panel.varCoord.c1] + nextSize
        } else {
          childBox[panel.varCoord.c1] = Math.max(
            box[panel.varCoord.c1],
            box[panel.varCoord.c2] - nextSize,
          )
          childBox[panel.varCoord.c2] = box[panel.varCoord.c2]
        }
        childBox[panel.fixedCoord.c1] = box[panel.fixedCoord.c1] + crossOffset
        childBox[panel.fixedCoord.c2] = childBox[panel.fixedCoord.c1] + crossH
        Utils.sanitizeBox(childBox, 'taskbar-next')
        nextBtn.allocate(childBox)
      }

      if (railActor && railActor.visible) {
        let railStart = scrollStart
        let railEnd = Math.max(railStart, scrollEnd)
        let isOuterStart =
          panel.geom.position === St.Side.TOP ||
          panel.geom.position === St.Side.LEFT
        let hitThick = Math.min(6, Math.max(2, availFixedSize))
        let railF1 = isOuterStart
          ? box[panel.fixedCoord.c1]
          : Math.max(box[panel.fixedCoord.c1], box[panel.fixedCoord.c2] - hitThick)
        childBox[panel.varCoord.c1] = railStart
        childBox[panel.varCoord.c2] = railEnd
        childBox[panel.fixedCoord.c1] = railF1
        childBox[panel.fixedCoord.c2] = railF1 + hitThick
        Utils.sanitizeBox(childBox, 'taskbar-rail')
        railActor.allocate(childBox)
      }

      if (divider) {
        let target = divider.visible ? this._delegate._dividerTargetItem : null
        let divOpacity = 0
        let divAllocated = false
        if (target && _isSafeActor(target) && target.visible) {
          let targetAlloc = target.get_allocation_box()
          let divPos = isRtl
            ? Math.round(
                scrollStart + targetAlloc[panel.varCoord.c2] - scrollValue + 5,
              )
            : Math.round(
                scrollStart + targetAlloc[panel.varCoord.c1] - scrollValue - 5,
              )
          if (divPos >= scrollStart + 1 && divPos <= scrollEnd - 2) {
            let divLen = Math.max(12, Math.round(availFixedSize * 0.52))
            let divOffset = Math.max(
              0,
              Math.round((availFixedSize - divLen) * 0.5),
            )
            childBox[panel.varCoord.c1] = divPos
            childBox[panel.varCoord.c2] = divPos + 1
            childBox[panel.fixedCoord.c1] = box[panel.fixedCoord.c1] + divOffset
            childBox[panel.fixedCoord.c2] =
              childBox[panel.fixedCoord.c1] + divLen
            Utils.sanitizeBox(childBox, 'taskbar-divider')
            divider.allocate(childBox)
            divAllocated = true
            divOpacity = 255
            const fadeMargin = scrollview._dtpFadeSize || 0
            if (fadeMargin > 0) {
              const minDist = Math.min(
                divPos - scrollStart,
                scrollEnd - divPos,
              )
              if (minDist < fadeMargin) {
                divOpacity = Math.round(
                  255 * Math.max(0, minDist / fadeMargin),
                )
              }
            }
          }
        }
        if (!divAllocated) {
          childBox[panel.varCoord.c1] = 0
          childBox[panel.varCoord.c2] = 0
          childBox[panel.fixedCoord.c1] = 0
          childBox[panel.fixedCoord.c2] = 0
          divider.allocate(childBox)
        }
        if (divider.opacity !== divOpacity) divider.opacity = divOpacity
      }

      const effectiveAvail =
        panel._taskbarAvailableVarSize > 0
          ? panel._taskbarAvailableVarSize
          : availVarSize
      if (this._delegate._needsLayoutFor(effectiveAvail)) {
        this._delegate._scheduleOverflowLayout()
      } else if (
        this._delegate._getOverflowMode() === OverflowMode.PAGE_SNAP &&
        (Math.abs(upper - (this._delegate._lastPageSnapUpper ?? -1)) > 1 ||
          Math.abs(pageSize - (this._delegate._lastPageSnapPage ?? -1)) > 1)
      ) {
        this._delegate._schedulePageSnapRefresh()
      }
    }

    vfunc_get_preferred_width(forHeight) {
      let panel = this._delegate.dtpPanel
      let [, natWidth] = this._delegate._scrollView.get_preferred_width(forHeight)
      for (const btn of this._delegate._overflowButtons()) {
        if (!btn?.visible) continue
        const width = btn.get_preferred_width(forHeight)[1]
        // across a vertical panel: room for a button even with no icon on the bar
        natWidth = panel.geom.vertical
          ? Math.max(natWidth, width)
          : natWidth + width + 4
      }
      return [0, natWidth]
    }

    vfunc_get_preferred_height(forWidth) {
      let panel = this._delegate.dtpPanel
      let [, natHeight] = this._delegate._scrollView.get_preferred_height(forWidth)
      if (panel.geom.vertical) {
        for (const btn of this._delegate._overflowButtons()) {
          if (btn?.visible) natHeight += btn.get_preferred_height(forWidth)[1] + 4
        }
      }
      return [0, natHeight]
    }
  },
)

/* This class is a fork of the upstream dash class (ui.dash.js)
 *
 * Summary of changes:
 * - disconnect global signals adding a destroy method;
 * - play animations even when not in overview mode
 * - set a maximum icon size
 * - show running and/or favorite applications
 * - emit a custom signal when an app icon is added
 * - Add scrollview
 *   Ensure actor is visible on keyfocus inside the scrollview
 * - add 128px icon size, might be useful for hidpi display
 * - Sync minimization application target position.
 */

export const Taskbar = class extends EventEmitter {
  constructor(panel) {
    super()

    this.dtpPanel = panel

    // Compute the target icon size up front so initial St.Icon textures are
    // rasterized once at their final size instead of 16px -> ~40px.
    const rawIconSize = panel.geom?.iconSize
    if (rawIconSize > 0) {
      const panelSize = rawIconSize / Utils.getScaleFactor()
      const availSize = panelSize - SETTINGS.get_int('appicon-padding') * 2
      const minIconSize = MIN_ICON_SIZE + (panelSize % 2)
      this.iconSize = availSize < minIconSize ? minIconSize : availSize
    } else {
      this.iconSize = 16
    }

    this._shownInitially = false

    this._signalsHandler = new Utils.GlobalSignalsHandler()
    this._timeoutsHandler = new Utils.TimeoutsHandler()

    this._labelShowing = false
    this._labelShowingItem = null
    this._labelTimeoutItem = null
    this._resetHoverTimeoutItem = null
    this.fullScrollView = 0

    let isVertical = panel.geom.vertical

    this._box = Utils.createBoxLayout({
      vertical: isVertical,
      clip_to_allocation: false,
      x_align: Clutter.ActorAlign.START,
      y_align: Clutter.ActorAlign.START,
    })

    this._container = new TaskbarActor(this)
    this._scrollView = new St.ScrollView({
      name: 'dashtopanelScrollview',
      hscrollbar_policy: St.PolicyType.NEVER,
      vscrollbar_policy: St.PolicyType.NEVER,
      enable_mouse_scrolling: true,
    })

    this._scrollView.connect('leave-event', this._onLeaveEvent.bind(this))
    this._scrollView.connect('motion-event', this._onMotionEvent.bind(this))
    this._scrollView.connect('scroll-event', this._onScrollEvent.bind(this))
    this._scrollView.add_child(this._box)

    this._showAppsIconWrapper = panel.showAppsIconWrapper
    this._showAppsIconWrapper.connect(
      'menu-state-changed',
      (showAppsIconWrapper, opened) => {
        this._itemMenuStateChanged(showAppsIconWrapper, opened)
      },
    )
    // an instance of the showAppsIcon class is encapsulated in the wrapper
    this._showAppsIcon = this._showAppsIconWrapper.realShowAppsIcon
    this.showAppsButton = this._showAppsIcon.toggleButton

    if (isVertical) {
      this.showAppsButton.set_width(panel.geom.w)
    }

    this.showAppsButton.connect(
      'notify::checked',
      this._onShowAppsButtonToggled.bind(this),
    )

    this.showAppsButton.checked = SearchController._showAppsButton
      ? SearchController._showAppsButton.checked
      : false

    this._showAppsIcon.childScale = 1
    this._showAppsIcon.childOpacity = 255
    this._showAppsIcon.icon.setIconSize(this.iconSize)
    this._hookUpLabel(this._showAppsIcon, this._showAppsIconWrapper)

    this._container.add_child(this._scrollView)

    let orientation = panel.getOrientation()

    this._destroyed = false
    this._mruSeq = new Map()
    this._mruCounter = 0
    this._notifSubIds = new Map()
    this._overflowLaterId = 0
    this._pageSnapRefreshLaterId = 0
    this._cloneSyncLaterId = 0
    this._overflowDirty = true
    this._lastLayoutAvail = -1
    this._stableAvail = null
    this._idlePinCount = 0
    this._lastPageSnapUpper = -1
    this._lastPageSnapPage = -1
    this._squeezeState = null
    this._appliedSqueezePad = null
    this._appliedSqueezeMargin = null
    this._dividerTargetItem = null
    this._pageSnapState = null
    this._pageSnapDescriptors = []
    this._cachedPageSnapOffsets = null
    this._cachedPageSnapSizes = null
    this._lastFadeKey = ''
    this._activeHoverZoom = null
    this._smoothScrollAcc = 0
    this._smoothScrollInputMs = 0
    this._smoothScrollLastStepMs = 0
    this._syncOverflowSettingsCache()
    this._initOverflowWidgets(isVertical)

    this.overflowFan = new OverflowFan.OverflowFanOverlay(panel)
    this.overflowFan.enable()

    this.previewMenu = new WindowPreview.PreviewMenu(panel)
    this.previewMenu.enable()

    let rtl = Clutter.get_default_text_direction() == Clutter.TextDirection.RTL
    this.actor = new St.Bin({
      child: this._container,
      y_align: Clutter.ActorAlign.START,
      x_align: rtl ? Clutter.ActorAlign.END : Clutter.ActorAlign.START,
    })

    const adjustment = this._scrollView[orientation[0] + 'adjustment']

    this._workId = Main.initializeDeferredWork(
      this._box,
      this._redisplay.bind(this),
    )

    // Main drops the deferred work when _box is destroyed. If the panel is
    // torn down by a parent cascade (or Panel.disable() throws before it
    // reaches taskbar.destroy()), the per-workspace window-added/removed
    // handlers used to survive, and every window opened/closed afterwards
    // ran them for a dead taskbar ("Invalid work id N" + JS stack trace in
    // the journal, once per leaked panel). Tie their lifetime to _box.
    this._box.connect('destroy', () => {
      // no icon row, nothing left to lay out: signals that still arrive (the
      // shell closing its windows) must not queue more work
      this._destroyed = true
      this._workId = null
      this._disconnectWorkspaceSignals()
      if (this._overflowLaterId) {
        global.compositor.get_laters().remove(this._overflowLaterId)
        this._overflowLaterId = 0
      }
      if (this._pageSnapRefreshLaterId) {
        global.compositor.get_laters().remove(this._pageSnapRefreshLaterId)
        this._pageSnapRefreshLaterId = 0
      }
      if (this._container?._fadeStyleLaterId) {
        global.compositor.get_laters().remove(this._container._fadeStyleLaterId)
        this._container._fadeStyleLaterId = 0
      }
      if (this._cloneSyncLaterId) {
        global.compositor.get_laters().remove(this._cloneSyncLaterId)
        this._cloneSyncLaterId = 0
      }
    })

    this._settings = global.settings
    this._hiddenAppsSettings = SETTINGS

    this._appSystem = Shell.AppSystem.get_default()

    this.iconAnimator = new PanelManager.IconAnimator(this.dtpPanel.panel)

    this._signalsHandler.add(
      [
        SETTINGS,
        'changed',
        (_settings, key) => {
          if (key.startsWith('animate-appicon-hover'))
            iconAnimationSettings.invalidate()
        },
      ],
      [this.dtpPanel.panel, 'notify::height', () => this._queueRedisplay()],
      [this.dtpPanel.panel, 'notify::width', () => this._queueRedisplay()],
      // The taskbar (or its icon row) moving takes no icon's own allocation
      // with it.
      [this.actor, 'notify::allocation', () => this._scheduleCloneSync()],
      [this._scrollView, 'notify::allocation', () => this._scheduleCloneSync()],
      [this._box, 'notify::allocation', () => this._scheduleCloneSync()],
      [
        this._appSystem,
        'installed-changed',
        () => {
          AppFavorites.getAppFavorites().reload()
          this._queueRedisplay()
        },
      ],
      [
        this._appSystem,
        'app-state-changed',
        (_sys, app) => {
          if (AppIcons.isPortalPickerApp(app)) return
          this._onAppStateChanged(app)
          this._queueRedisplay()
        },
      ],
      [
        global.display,
        'notify::focus-window',
        () => this._onFocusWindowChanged(),
      ],
      [
        SETTINGS,
        [
          'changed::taskbar-overflow-mode',
          'changed::taskbar-overflow-pinned-divider',
          'changed::taskbar-overflow-urgent-beacon',
          'changed::taskbar-overflow-mru-priority',
          'changed::taskbar-overflow-fan-layout',
          'changed::taskbar-overflow-fan-max-items',
          'changed::taskbar-overflow-fan-hover-open',
          'changed::taskbar-overflow-squeeze-min-icon-size',
        ],
        (_settings, key) => this._onOverflowSettingChanged(key),
      ],
      [
        SETTINGS,
        'changed::progress-show-count',
        () => {
          this._beaconEnabled =
            SETTINGS.get_boolean('taskbar-overflow-urgent-beacon') &&
            SETTINGS.get_boolean('progress-show-count')
          this._refreshOverflowNotifications()
        },
      ],
      [
        AppFavorites.getAppFavorites(),
        'changed',
        this._queueRedisplay.bind(this),
      ],
      [
        global.window_manager,
        'switch-workspace',
        () => this._connectWorkspaceSignals(),
      ],
      [
        Utils.DisplayWrapper.getScreen(),
        ['window-entered-monitor', 'window-left-monitor'],
        () => {
          if (SETTINGS.get_boolean('isolate-monitors')) {
            this._queueRedisplay()
          }
        },
      ],
      [Main.overview, 'item-drag-begin', this._onDragBegin.bind(this)],
      [Main.overview, 'item-drag-end', this._onDragEnd.bind(this)],
      [Main.overview, 'item-drag-cancelled', this._onDragCancelled.bind(this)],
      [
        // Ensure the ShowAppsButton status is kept in sync
        SearchController._showAppsButton,
        'notify::checked',
        this._syncShowAppsButtonToggled.bind(this),
      ],
      [
        SETTINGS,
        [
          'changed::dot-size',
          'changed::show-favorites',
          'changed::show-running-apps',
          'changed::show-favorites-all-monitors',
        ],
        () => {
          setAttributes()
          this._redisplay()
        },
      ],
      [
        this._hiddenAppsSettings,
        'changed::hidden-apps',
        () => this._queueRedisplay(),
      ],
      [
        SETTINGS,
        'changed::group-apps',
        () => {
          setAttributes()
          this._connectWorkspaceSignals()
        },
      ],
      [
        SETTINGS,
        [
          'changed::appicon-style',
          'changed::group-apps-use-launchers',
          'changed::taskbar-locked',
        ],
        () => {
          setAttributes()
          this.resetAppIcons()
        },
      ],
      [
        adjustment,
        ['notify::upper', 'notify::page-size'],
        () => this._onScrollSizeChange(adjustment),
      ],
      [
        adjustment,
        'notify::value',
        () => {
          if (this._getOverflowMode() === OverflowMode.PAGE_SNAP) {
            this._updatePageSnapScrollViewOnly(adjustment)
          } else {
            this._maybeUpdateScrollviewFade(adjustment)
          }
        },
      ],
    )

    let setAttributes = () => {
      this.isGroupApps = SETTINGS.get_boolean('group-apps')
      this.usingLaunchers =
        !this.isGroupApps && SETTINGS.get_boolean('group-apps-use-launchers')
      this.showFavorites =
        SETTINGS.get_boolean('show-favorites') &&
        (this.dtpPanel.isPrimary ||
          SETTINGS.get_boolean('show-favorites-all-monitors'))
      this.showRunningApps = SETTINGS.get_boolean('show-running-apps')
      this.allowSplitApps =
        this.usingLaunchers || (!this.isGroupApps && !this.showFavorites)
    }

    setAttributes()

    this._onScrollSizeChange(adjustment)
    this._connectWorkspaceSignals()
  }

  destroy() {
    this._destroyed = true
    // First, so nothing below (which may throw on a half-torn-down panel)
    // can leave window-added/removed handlers connected to the workspace.
    this._disconnectWorkspaceSignals()

    if (this._waitIdleId) {
      GLib.source_remove(this._waitIdleId)
      this._waitIdleId = 0
    }
    if (this._overflowLaterId) {
      global.compositor.get_laters().remove(this._overflowLaterId)
      this._overflowLaterId = 0
    }
    if (this._pageSnapRefreshLaterId) {
      global.compositor.get_laters().remove(this._pageSnapRefreshLaterId)
      this._pageSnapRefreshLaterId = 0
    }
    if (this._container?._fadeStyleLaterId) {
      global.compositor.get_laters().remove(this._container._fadeStyleLaterId)
      this._container._fadeStyleLaterId = 0
    }
    if (this._cloneSyncLaterId) {
      global.compositor.get_laters().remove(this._cloneSyncLaterId)
      this._cloneSyncLaterId = 0
    }

    this._clearNotifSubscriptions()
    this._dividerTargetItem = null
    this._mruSeq?.clear()

    this._timeoutsHandler.destroy()
    this.iconAnimator.destroy()
    // Drops the reference to this cycle's Gio.Settings.
    iconAnimationSettings.invalidate()

    this._signalsHandler.destroy()
    this._signalsHandler = 0

    if (this._dragMonitor) {
      if (
        this._dragInfo &&
        this._dragInfo[1]?._dashItemContainer instanceof DragPlaceholderItem
      ) {
        try {
          this._dragInfo[1]._dashItemContainer.destroy()
        } catch (_) {}
        delete this._dragInfo[1]._dashItemContainer
      }
      this._dragInfo = null
      try {
        DND.removeDragMonitor(this._dragMonitor)
      } catch (_) {}
      this._dragMonitor = null
    }

    if (this.overflowFan) {
      this.overflowFan.destroy()
      this.overflowFan = null
    }

    // A hovered icon's raised clone lives in Main.uiGroup, outside the
    // container destroyed below. Once its source is gone, raise(0) can no
    // longer drop it, so a lock while hovering leaked one actor per cycle.
    // Destroying the clone runs its own handler, which removes the holder.
    this._box?.get_children().forEach((item) => {
      const clone = item?._raisedClone
      if (!clone) return
      try {
        Utils.stopAnimations(clone)
        if (clone.source) clone.source.opacity = 255
        clone.destroy()
      } catch (_) {}
    })

    if (this._overviewHiddenId) {
      try {
        Main.overview.disconnect(this._overviewHiddenId)
      } catch (_) {}
      this._overviewHiddenId = 0
      delete SearchController._onStageKeyPress
    }

    this._container.destroy()

    this.previewMenu.disable()
    this.previewMenu.destroy()

    this._disconnectWorkspaceSignals()
  }

  _dropIconAnimations() {
    this._getTaskbarIcons().forEach((item) => {
      // raise()/stretch() throw on a disposed actor.
      try {
        item.raise(0)
        item.stretch(0)
      } catch (_) {}
    })
  }

  _updateIconAnimations(pointerX, pointerY) {
    this._iconAnimationTimestamp = GLib.get_monotonic_time() / 1000
    let type = iconAnimationSettings.type
    let vertical = this.dtpPanel.geom.vertical

    this._activeHoverZoom = this.getEffectiveHoverZoom()

    if (!pointerX || !pointerY) [pointerX, pointerY] = global.get_pointer()

    const icons = this._getTaskbarIcons().filter((item) => item.visible)
    const iconCount = icons.length
    const taskbarPos = this._getTaskbarPosition()
    icons.forEach((item, idx) => {
      // A disposed GObject throws on get_transformed_*(); measure defensively so
      // one mid-teardown icon can never abort the whole animation pass.
      let x = 0, y = 0, width = 0, height = 0
      try {
        const pos = item.get_transformed_position()
        const sz = item.get_transformed_size()
        x = pos[0]; y = pos[1]; width = sz[0]; height = sz[1]
      } catch (_) { return }
      let [centerX, centerY] = [x + width / 2, y + height / 2]
      let size = vertical ? height : width
      let difference = vertical ? pointerY - centerY : pointerX - centerX
      let distance = Math.abs(difference)
      let maxDistance = (iconAnimationSettings.extent / 2) * size

      // An icon detached mid-pass throws in raise() (get_parent().get_parent());
      // without the catch the remaining icons lost their animation on every motion.
      try {
        if (type == 'PLANK') {
          // Make the position stable for items that are far from the pointer.
          let translation =
            distance <= maxDistance
              ? distance / (2 + (8 * distance) / maxDistance)
              : // the previous expression with distance = maxDistance
                maxDistance / 10

          if (difference > 0) translation *= -1

          item.stretch(translation)
        }

        if (distance <= maxDistance) {
          let level = (maxDistance - distance) / maxDistance
          level = Math.pow(level, iconAnimationSettings.convexity)
          item.raise(level, idx, iconCount, taskbarPos)
        } else {
          item.raise(0, idx, iconCount, taskbarPos)
        }
      } catch (_) {}
    })
  }

  // The raised clones of the hover animation sit in Main.uiGroup, at the place
  // their icon had. Follow the icons once a layout change has settled.
  _scheduleCloneSync() {
    if (this._destroyed || this._cloneSyncLaterId) return
    if (!this._getTaskbarIcons().some((item) => item._raisedClone)) return

    this._cloneSyncLaterId = global.compositor.get_laters().add(
      Meta.LaterType.BEFORE_REDRAW,
      () => {
        this._cloneSyncLaterId = 0
        this._syncRaisedClones()
        return GLib.SOURCE_REMOVE
      },
    )
  }

  _syncRaisedClones() {
    let moved = false
    for (const item of this._getTaskbarIcons())
      if (item._raisedClone) moved = item._syncRaisedClone() || moved
    if (!moved) return

    // Another icon, or none, may be under the pointer now.
    const [pointerX, pointerY] = global.get_pointer()
    const [x, y] = this.actor.get_transformed_position()
    const [width, height] = this.actor.get_transformed_size()
    if (
      pointerX >= x &&
      pointerX < x + width &&
      pointerY >= y &&
      pointerY < y + height
    )
      this._updateIconAnimations(pointerX, pointerY)
    else this._dropIconAnimations()
  }

  _onLeaveEvent(actor) {
    if (
      iconAnimationSettings.type == 'RIPPLE' ||
      iconAnimationSettings.type == 'PLANK'
    )
      this._dropIconAnimations()

    return Clutter.EVENT_PROPAGATE
  }

  _onMotionEvent(actor_, event) {
    if (
      iconAnimationSettings.type == 'RIPPLE' ||
      iconAnimationSettings.type == 'PLANK'
    ) {
      let timestamp = GLib.get_monotonic_time() / 1000
      if (
        !this._iconAnimationTimestamp ||
        timestamp - this._iconAnimationTimestamp >=
          iconAnimationSettings.duration / 2
      ) {
        let [pointerX, pointerY] = event.get_coords()
        this._updateIconAnimations(pointerX, pointerY)
      }
    }

    this._maybeUpdateScrollviewFade()

    return Clutter.EVENT_PROPAGATE
  }

  _maybeUpdateScrollviewFade(adjustment) {
    adjustment =
      adjustment ||
      this._scrollView[this.dtpPanel.getOrientation()[0] + 'adjustment']
    let [value, , upper, , , pageSize] = adjustment.get_values()
    const mode = this._getOverflowMode()
    const fadeEnabled =
      (mode === OverflowMode.PAGE_SNAP || mode === OverflowMode.NONE) &&
      this._scrollView._dtpFadeSize > 0
    const fadeSize = fadeEnabled ? this._scrollView._dtpFadeSize : 0
    const isVert = this.dtpPanel.geom.vertical
    const isRtl = this._isHorizontalRtl()
    const hasLeftPixels = fadeEnabled && value > 1
    const hasRightPixels = fadeEnabled && value + pageSize < upper - 1
    const startFade = (isRtl ? hasRightPixels : hasLeftPixels) ? fadeSize : 0
    const endFade = (isRtl ? hasLeftPixels : hasRightPixels) ? fadeSize : 0

    const left = isVert ? 0 : isRtl ? endFade : startFade
    const right = isVert ? 0 : isRtl ? startFade : endFade
    const top = isVert ? startFade : 0
    const bottom = isVert ? endFade : 0
    const fadeKey = `${left},${right},${top},${bottom}`

    if (fadeKey !== this._lastFadeKey) {
      this._lastFadeKey = fadeKey
      this._pendingFadeMargin = { left, right, top, bottom }
      if (this._container && !this._container._fadeStyleLaterId) {
        this._container._fadeStyleLaterId = global.compositor.get_laters().add(
          Meta.LaterType.BEFORE_REDRAW,
          () => {
            if (this._container) this._container._fadeStyleLaterId = 0
            if (!this._destroyed && this._scrollView && this._pendingFadeMargin) {
              this._scrollView.update_fade_effect(
                new Clutter.Margin(this._pendingFadeMargin),
              )
            }
            return GLib.SOURCE_REMOVE
          },
        )
      }
    }
  }

  _onScrollEvent(actor, event) {
    let orientation = this.dtpPanel.getOrientation()

    // cancel a pending hover-scroll so it does not fight the user's scroll
    this._timeoutsHandler.remove(T1)

    // Skip to avoid double events mouse
    if (event.is_pointer_emulated()) return Clutter.EVENT_STOP

    let adjustment = this._scrollView[orientation[0] + 'adjustment']
    const mode = this._getOverflowMode()

    if (mode === OverflowMode.PAGE_SNAP && this._pageSnapState?.isOverflowing) {
      const isRtl = this._isHorizontalRtl()
      let direction = 0
      switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
          direction = -1
          break
        case Clutter.ScrollDirection.DOWN:
          direction = 1
          break
        case Clutter.ScrollDirection.LEFT:
          direction = isRtl ? 1 : -1
          break
        case Clutter.ScrollDirection.RIGHT:
          direction = isRtl ? -1 : 1
          break
        case Clutter.ScrollDirection.SMOOTH: {
          const [dx, dy] = event.get_scroll_delta()
          const nowMs = GLib.get_monotonic_time() / 1000
          if (dx === 0 && dy === 0) {
            this._smoothScrollAcc = 0
            this._smoothScrollInputMs = 0
            return Clutter.EVENT_STOP
          }
          if (nowMs - this._smoothScrollInputMs > 350) {
            this._smoothScrollAcc = 0
          }
          const rawDelta = Math.abs(dy) >= Math.abs(dx) ? dy : dx
          const delta =
            isRtl && Math.abs(dx) > Math.abs(dy) ? -rawDelta : rawDelta
          if (
            this._smoothScrollAcc !== 0 &&
            Math.sign(delta) !== Math.sign(this._smoothScrollAcc)
          ) {
            this._smoothScrollAcc = 0
          }
          this._smoothScrollAcc += delta
          this._smoothScrollInputMs = nowMs
          if (
            Math.abs(this._smoothScrollAcc) >= 0.35 &&
            nowMs - this._smoothScrollLastStepMs >= 140
          ) {
            direction = this._smoothScrollAcc > 0 ? 1 : -1
            this._smoothScrollAcc = 0
            this._smoothScrollLastStepMs = nowMs
          }
          break
        }
      }

      if (direction !== 0) {
        this._snapPage(direction)
      }
      return Clutter.EVENT_STOP
    }

    let delta = 0
    let increment = adjustment.step_increment

    switch (event.get_scroll_direction()) {
      case Clutter.ScrollDirection.UP:
      case Clutter.ScrollDirection.LEFT:
        delta = -increment
        break
      case Clutter.ScrollDirection.DOWN:
      case Clutter.ScrollDirection.RIGHT:
        delta = +increment
        break
      case Clutter.ScrollDirection.SMOOTH: {
        let [dx, dy] = event.get_scroll_delta()
        delta = dy * increment
        delta += dx * increment
        break
      }
    }

    adjustment.set_value(adjustment.get_value() + delta)

    this._maybeUpdateScrollviewFade(adjustment)

    return Clutter.EVENT_STOP
  }

  _onScrollSizeChange(adjustment) {
    // Update minimization animation target position on scrollview change.
    // The fades are refreshed by TaskbarActor.vfunc_allocate, once
    // _dtpFadeSize matches the new adjustment values (here it is still stale).
    this._updateAppIcons()

    // When applications are ungrouped and there is some empty space on the horizontal taskbar,
    // force a fixed label width to prevent the icons from "wiggling" when an animation runs
    // (adding or removing an icon). When the taskbar is full, revert to a dynamic label width
    // to allow them to resize and make room for new icons.
    if (!this.dtpPanel.geom.vertical && !this.isGroupApps) {
      let initial = this.fullScrollView

      if (
        !this.fullScrollView &&
        Math.floor(adjustment.upper) > adjustment.page_size
      ) {
        this.fullScrollView = adjustment.page_size
      } else if (adjustment.page_size < this.fullScrollView) {
        this.fullScrollView = 0
      }

      if (initial != this.fullScrollView && !this._waitIdleId) {
        this._waitIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
          this._getAppIcons().forEach((a) => a.updateTitleStyle())
          this._waitIdleId = 0

          return GLib.SOURCE_REMOVE
        })
      }
    }
  }

  _onDragBegin() {
    this._dragCancelled = false
    this._dragMonitor = {
      dragMotion: this._onDragMotion.bind(this),
    }
    DND.addDragMonitor(this._dragMonitor)

    if (this._box.get_n_children() == 0) {
      // dash.js's EmptyDropTargetItem, which it does not export
      this._emptyDropTarget = new Dash.DashItemContainer()
      this._emptyDropTarget.setChild(
        new St.Bin({
          style: `width: ${this.iconSize}px; height: ${this.iconSize}px;`,
        }),
      )
      this._box.insert_child_at_index(this._emptyDropTarget, 0)
      this._emptyDropTarget.show(true)
    }

    this._toggleFavoriteHighlight(true)
  }

  _onDragCancelled() {
    this._dragCancelled = true

    if (this._dragInfo) {
      this._box.set_child_at_index(
        this._dragInfo[1]._dashItemContainer,
        this._dragInfo[0],
      )
    }

    this._endDrag()
  }

  _onDragEnd() {
    if (this._dragCancelled) return

    this._endDrag()
  }

  _endDrag() {
    if (
      this._dragInfo &&
      this._dragInfo[1]._dashItemContainer instanceof DragPlaceholderItem
    ) {
      this._box.remove_child(this._dragInfo[1]._dashItemContainer)
      this._dragInfo[1]._dashItemContainer.destroy()
      delete this._dragInfo[1]._dashItemContainer
    }

    this._dragInfo = null
    this._clearEmptyDropTarget()
    this._showAppsIcon.setDragApp(null)
    DND.removeDragMonitor(this._dragMonitor)

    this._dragMonitor = null
    this.emit('end-drag')

    this._toggleFavoriteHighlight()
    this._overflowDirty = true
    this._scheduleOverflowLayout()
  }

  _onDragMotion(dragEvent) {
    let app = Dash.Dash.getAppFromSource(dragEvent.source)
    if (app == null) return DND.DragMotionResult.CONTINUE

    let showAppsHovered = this._showAppsIcon.contains(dragEvent.targetActor)

    if (showAppsHovered) this._showAppsIcon.setDragApp(app)
    else this._showAppsIcon.setDragApp(null)

    return DND.DragMotionResult.CONTINUE
  }

  _toggleFavoriteHighlight(show) {
    let appFavorites = AppFavorites.getAppFavorites()
    let cssFuncName = (show ? 'add' : 'remove') + '_style_class_name'

    if (this.showFavorites)
      this._getAppIcons()
        .filter(
          (appIcon) =>
            (this.usingLaunchers && appIcon.isLauncher) ||
            (!this.usingLaunchers &&
              appFavorites.isFavorite(appIcon.app.get_id())),
        )
        .forEach((fav) => fav._container[cssFuncName]('favorite'))
  }

  handleIsolatedWorkspaceSwitch() {
    this._shownInitially = this.isGroupApps
    this._queueRedisplay()
  }

  _connectWorkspaceSignals() {
    this._disconnectWorkspaceSignals()

    // Taskbar already torn down: do not attach to the new workspace.
    if (this._workId == null) return

    this._lastWorkspace =
      Utils.DisplayWrapper.getWorkspaceManager().get_active_workspace()

    this._workspaceWindowAddedId = this._lastWorkspace.connect(
      'window-added',
      (_ws, win) => {
        if (!AppIcons.isPortalPickerWindow(win)) this._queueRedisplay()
      },
    )
    this._workspaceWindowRemovedId = this._lastWorkspace.connect(
      'window-removed',
      (_ws, win) => {
        if (!AppIcons.isPortalPickerWindow(win)) this._queueRedisplay()
      },
    )
  }

  _disconnectWorkspaceSignals() {
    if (this._lastWorkspace) {
      this._lastWorkspace.disconnect(this._workspaceWindowAddedId)
      this._lastWorkspace.disconnect(this._workspaceWindowRemovedId)

      this._lastWorkspace = null
    }
  }

  _queueRedisplay() {
    if (this._workId == null) return
    Main.queueDeferredWork(this._workId)
  }

  _hookUpLabel(item, syncHandler) {
    item.child.connect('notify::hover', () => {
      this._syncLabel(item, syncHandler)
    })

    syncHandler.connect('sync-tooltip', () => {
      this._syncLabel(item, syncHandler)
    })

    item.connect('destroy', () => {
      if (this._labelTimeoutItem === item) {
        this._labelTimeoutItem = null
        this._timeoutsHandler.remove(T2)
      }
      if (this._resetHoverTimeoutItem === item) {
        this._resetHoverTimeoutItem = null
        this._timeoutsHandler.remove(T3)
      }
      if (this._labelShowingItem === item) {
        this._labelShowingItem = null
        this._labelShowing = false
      }
    })
  }

  _createAppItem(app, window, isLauncher, isDraggable = !SETTINGS.get_boolean('taskbar-locked')) {
    let appIcon = new AppIcons.TaskbarAppIcon(
      {
        app,
        window,
        isLauncher,
      },
      this.dtpPanel,
      {
        setSizeManually: true,
        showLabel: false,
        isDraggable,
      },
      this.previewMenu,
      this.iconAnimator,
    )

    if (appIcon._draggable) {
      appIcon._draggable.connect('drag-begin', () => {
        appIcon.opacity = 0
        appIcon.isDragged = 1
        this._dropIconAnimations()
      })
      appIcon._draggable.connect('drag-end', () => {
        appIcon.opacity = 255
        delete appIcon.isDragged
        this._updateAppIcons()
      })
    }

    appIcon.connect('menu-state-changed', (appIcon, opened) => {
      this._itemMenuStateChanged(item, opened)
    })

    let item = new TaskbarItemContainer()

    item._dtpPanel = this.dtpPanel
    item._dtpTaskbar = this
    extendDashItemContainer(item)

    item.setChild(appIcon)
    appIcon._dashItemContainer = item

    appIcon.connect('notify::hover', () => {
      if (appIcon.hover) {
        this._hoverScrollIcon = appIcon
        this._timeoutsHandler.add([
          T1,
          100,
          () => {
            try {
              Utils.ensureActorVisibleInScrollView(
              this._scrollView,
              appIcon,
              this._scrollView._dtpFadeSize,
              );
            } catch (e) {
              console.warn('[dash-to-panel] hover-scroll: ' + (e && e.message ? e.message : e));
            }
          },
        ])

        if (!appIcon.isDragged && iconAnimationSettings.type == 'SIMPLE')
          appIcon.get_parent().raise(1)
        else if (
          !appIcon.isDragged &&
          (iconAnimationSettings.type == 'RIPPLE' ||
            iconAnimationSettings.type == 'PLANK')
        )
          this._updateIconAnimations()
      } else {
        this._timeoutsHandler.remove(T1)

        if (!appIcon.isDragged && iconAnimationSettings.type == 'SIMPLE')
          appIcon.get_parent().raise(0)
      }
    })

    // The pending hover-scroll would otherwise run on this disposed actor.
    // T1 is shared by all icons: when it belongs to another icon, removing it
    // here would cancel that icon's scroll instead.
    appIcon.connect('destroy', () => {
      if (this._hoverScrollIcon !== appIcon)
        return
      this._hoverScrollIcon = null
      this._timeoutsHandler.remove(T1)
    })

    appIcon.connect('clicked', (actor) => {
      Utils.ensureActorVisibleInScrollView(
        this._scrollView,
        actor,
        this._scrollView._dtpFadeSize,
      )
    })

    appIcon.connect('key-focus-in', (actor) => {
      let [x_shift, y_shift] = Utils.ensureActorVisibleInScrollView(
        this._scrollView,
        actor,
        this._scrollView._dtpFadeSize,
      )

      // This signal is triggered also by mouse click. The popup menu is opened at the original
      // coordinates. Thus correct for the shift which is going to be applied to the scrollview.
      if (appIcon._menu) {
        appIcon._menu._boxPointer.xOffset = -x_shift
        appIcon._menu._boxPointer.yOffset = -y_shift
      }
    })

    // Override default AppIcon label_actor, now the
    // accessible_name is set at DashItemContainer.setLabelText
    appIcon.label_actor = null
    item.setLabelText(app.get_name())

    appIcon.icon.setIconSize(this.iconSize)
    this._hookUpLabel(item, appIcon)

    return item
  }

  // Return an array with the "proper" appIcons currently in the taskbar
  _getAppIcons() {
    // Only consider children which are "proper" icons and which are not
    // animating out (which means they will be destroyed at the end of
    // the animation)
    return this._getTaskbarIcons().map(function (actor) {
      return actor.child._delegate
    })
  }

  _getTaskbarIcons(includeAnimated) {
    return this._box.get_children().filter(function (actor) {
      // Watch each icon and its delegate once: a C-side destroy then flips
      // _isDestroyed, which is what _isSafeActor() reads.
      if (actor) {
        _watchDestroy(actor)
        if (
          actor._isDestroyed !== true &&
          actor._destroyed !== true &&
          actor.child
        )
          _watchDestroy(actor.child._delegate)
      }
      return (
        actor &&
        actor._isDestroyed !== true &&
        actor._destroyed !== true &&
        actor.child &&
        actor.child._delegate &&
        actor.child._delegate.icon &&
        (includeAnimated || !actor.animatingOut)
      )
    })
  }

  _updateAppIcons() {
    let appIcons = this._getAppIcons()

    appIcons
      .filter((icon) => icon.constructor === AppIcons.TaskbarAppIcon)
      .forEach((icon) => {
        icon.updateIcon()
      })
  }

  _itemMenuStateChanged(item, opened) {
    // When the menu closes, it calls sync_hover, which means
    // that the notify::hover handler does everything we need to.
    if (opened) {
      this._labelTimeoutItem = null
      this._timeoutsHandler.remove(T2)

      item.hideLabel()
    } else {
      // I want to listen from outside when a menu is closed. I used to
      // add a custom signal to the appIcon, since gnome 3.8 the signal
      // calling this callback was added upstream.
      this.emit('menu-closed')

      // The icon menu grabs the events and, once it is closed, the pointer is maybe
      // no longer over the taskbar and the animations are not dropped.
      if (
        iconAnimationSettings.type == 'RIPPLE' ||
        iconAnimationSettings.type == 'PLANK'
      ) {
        this._scrollView.sync_hover()
        if (!this._scrollView.hover) this._dropIconAnimations()
      }
    }
  }

  _syncLabel(item, syncHandler) {
    let shouldShow = syncHandler
      ? syncHandler.shouldShowTooltip()
      : item.child.get_hover()

    if (shouldShow) {
      if (!this._timeoutsHandler.getId(T2)) {
        let timeout = this._labelShowing ? 0 : DASH_ITEM_HOVER_TIMEOUT

        this._labelTimeoutItem = item
        this._timeoutsHandler.add([
          T2,
          timeout,
          () => {
            if (this._labelTimeoutItem === item) this._labelTimeoutItem = null
            if (!_isSafeActor(item)) return
            this._labelShowing = true
            this._labelShowingItem = item
            item.showLabel()
          },
        ])

        if (this._resetHoverTimeoutItem) this._resetHoverTimeoutItem = null
        this._timeoutsHandler.remove(T3)
      }
    } else {
      this._labelTimeoutItem = null
      this._timeoutsHandler.remove(T2)

      item.hideLabel()
      if (this._labelShowing) {
        this._resetHoverTimeoutItem = item
        this._timeoutsHandler.add([
          T3,
          DASH_ITEM_HOVER_TIMEOUT,
          () => {
            if (this._resetHoverTimeoutItem === item) this._resetHoverTimeoutItem = null
            if (!_isSafeActor(item)) return
            if (this._labelShowingItem === item) this._labelShowingItem = null
            this._labelShowing = false
          },
        ])
      }
    }
  }

  _getBaseIconSize() {
    let panelSize = this.dtpPanel.geom.iconSize / Utils.getScaleFactor()
    let availSize = panelSize - SETTINGS.get_int('appicon-padding') * 2
    let minIconSize = MIN_ICON_SIZE + (panelSize % 2)
    return availSize < minIconSize ? minIconSize : availSize
  }

  _getBaseSlotSize() {
    const baseIcon = this._getBaseIconSize()
    const basePad = AppIcons.getIconPadding(this.dtpPanel)
    const baseMargin = SETTINGS.get_int('appicon-margin')
    return baseIcon + 2 * basePad + 2 * baseMargin
  }

  _adjustIconSize() {
    let availSize = this._getBaseIconSize()
    const isSqueezed =
      this._getOverflowMode() === OverflowMode.ELASTIC_SQUEEZE &&
      this._squeezeState?.isSqueezed &&
      Number.isFinite(this._squeezeState.iconSize)
    if (isSqueezed) {
      availSize = this._squeezeState.iconSize
    }

    if (availSize == this.iconSize) return

    // For the icon size, we only consider children which are "proper"
    // icons and which are not animating out (which means they will be
    // destroyed at the end of the animation)
    let iconChildren = isSqueezed
      ? this._getTaskbarIcons()
      : this._getTaskbarIcons().concat([this._showAppsIcon])
    let scale = this.iconSize / availSize

    this.iconSize = availSize

    for (let i = 0; i < iconChildren.length; i++) {
      const delegate = iconChildren[i].child._delegate
      let icon = delegate.icon

      // Set the new size immediately, to keep the icons' sizes
      // in sync with this.iconSize
      icon.setIconSize(this.iconSize)

      if (
        delegate instanceof AppIcons.TaskbarAppIcon &&
        delegate._isGroupApps &&
        delegate._dotsConfigured
      ) {
        delegate._resetDots()
        delegate._displayProperIndicator()
      }

      // Don't animate the icon size change when the overview
      // is transitioning, or when initially filling
      // the taskbar
      if (Main.overview.animationInProgress || !this._shownInitially) continue

      let [targetWidth, targetHeight] = icon.icon.get_size()

      // Scale the icon's texture to the previous size and
      // tween to the new size
      icon.icon.set_size(icon.icon.width * scale, icon.icon.height * scale)

      Utils.animate(icon.icon, {
        width: targetWidth,
        height: targetHeight,
        time: DASH_ANIMATION_TIME,
        transition: 'easeOutQuad',
      })
    }
  }

  sortAppsCompareFunction(appA, appB) {
    return (
      getAppStableSequence(appA, this.dtpPanel.monitor) -
      getAppStableSequence(appB, this.dtpPanel.monitor)
    )
  }

  _getTaskbarPosition() {
    const panelElementPositions = PanelSettings.getPanelElementPositions(
      SETTINGS,
      this.dtpPanel.monitor.index,
    )
    const entry = panelElementPositions.find((pos) => pos.element == 'taskbar')
    this._taskbarPosition = entry ? entry.position : Pos.CENTERED_MONITOR
    return this._taskbarPosition
  }

  getAppInfos() {
    const hiddenSet = new Set(this._hiddenAppsSettings.get_strv('hidden-apps'))

    //get the user's favorite apps
    let favoriteApps = this.showFavorites
      ? AppFavorites.getAppFavorites()
          .getFavorites()
          .filter((app) => !hiddenSet.has(app.get_id()))
      : []
    const favoriteSet = new Set(favoriteApps)

    const allInteresting = AppIcons.getInterestingWindows(
      null,
      this.dtpPanel.monitor,
    )
    const windowsByApp = new Map()
    for (let i = 0, l = allInteresting.length; i < l; ++i) {
      const w = allInteresting[i]
      const wApp = tracker.get_window_app(w)
      if (!wApp) continue
      let list = windowsByApp.get(wApp)
      if (!list) {
        list = []
        windowsByApp.set(wApp, list)
      }
      list.push(w)
    }

    //find the apps that should be in the taskbar: the favorites first, then add the running apps
    // When using isolation, we filter out apps that have no windows in
    // the current workspace (this check is done in AppIcons.getInterestingWindows)
    let runningApps = []
    if (this.showRunningApps) {
      const visibleRunning = this._getRunningApps().filter(
        (app) => !hiddenSet.has(app.get_id()),
      )
      const seqMap = new Map()
      for (const app of visibleRunning) {
        const wins = windowsByApp.get(app)
        let seq = Number.MAX_SAFE_INTEGER
        if (wins) {
          for (let i = 0; i < wins.length; i++) {
            const s = wins[i].get_stable_sequence()
            if (s < seq) seq = s
          }
        }
        seqMap.set(app, seq)
      }
      runningApps = visibleRunning.sort((a, b) => seqMap.get(a) - seqMap.get(b))
    } else if (this._mruSeq.size) {
      // Ungrouped favorites can still expand into window rows without a
      // separate launcher. Keep live siblings even on other workspaces.
      const liveWindows = new Set()
      if (!this.isGroupApps && !this.usingLaunchers) {
        for (const app of favoriteApps) {
          for (const win of app.get_windows()) {
            liveWindows.add(`w:${win.get_id()}`)
          }
        }
      }
      for (const key of this._mruSeq.keys()) {
        if (key.startsWith('w:') && !liveWindows.has(key)) this._mruSeq.delete(key)
      }
    }
    let appInfos

    if (this.allowSplitApps) {
      appInfos = this._createAppInfos(favoriteApps, [], true, windowsByApp).concat(
        this._createAppInfos(runningApps, undefined, undefined, windowsByApp).filter(
          (appInfo) => appInfo.windows.length,
        ),
      )
    } else {
      appInfos = this._createAppInfos(
        favoriteApps.concat(
          runningApps.filter((app) => !favoriteSet.has(app)),
        ),
        undefined,
        undefined,
        windowsByApp,
      ).filter(
        (appInfo) =>
          appInfo.windows.length || favoriteSet.has(appInfo.app),
      )
    }

    return appInfos
  }

  _redisplay() {
    if (!this._signalsHandler) {
      return
    }
    this._getTaskbarPosition()

    //get the currently displayed appIcons
    let currentAppIcons = this._getTaskbarIcons()
    let expectedAppInfos = this.getAppInfos()
    const isDraggable = !SETTINGS.get_boolean('taskbar-locked')

    //remove the appIcons which are not in the expected apps list
    for (let i = currentAppIcons.length - 1; i > -1; --i) {
      let appIcon = currentAppIcons[i].child._delegate
      let appIndex = Utils.findIndex(
        expectedAppInfos,
        (appInfo) =>
          appInfo.app == appIcon.app &&
          (!this.allowSplitApps ||
            this.isGroupApps ||
            appInfo.windows[0] == appIcon.window) &&
          appInfo.isLauncher == appIcon.isLauncher,
      )

      if (
        appIndex < 0 ||
        (appIcon.window &&
          (this.isGroupApps ||
            expectedAppInfos[appIndex].windows.indexOf(appIcon.window) < 0)) ||
        (!appIcon.window &&
          !appIcon.isLauncher &&
          !this.isGroupApps &&
          expectedAppInfos[appIndex].windows.length)
      ) {
        currentAppIcons[i][
          this._shownInitially ? 'animateOutAndDestroy' : 'destroy'
        ]()
        currentAppIcons.splice(i, 1)
      }
    }

    // Indexes in currentAppIcons omit actors still animating out of the box.
    // Use the previous live sibling instead of assuming physical indexes match.
    let currentPosition = 0
    const insertAtPosition = (item) => {
      if (currentPosition === 0) this._box.insert_child_at_index(item, 0)
      else this._box.insert_child_above(item, currentAppIcons[currentPosition - 1])
      currentAppIcons.splice(currentPosition, 0, item)
    }
    for (let i = 0, l = expectedAppInfos.length; i < l; ++i) {
      let neededAppIcons =
        this.isGroupApps || !expectedAppInfos[i].windows.length
          ? [
              {
                app: expectedAppInfos[i].app,
                window: null,
                isLauncher: expectedAppInfos[i].isLauncher,
              },
            ]
          : expectedAppInfos[i].windows.map((window) => ({
              app: expectedAppInfos[i].app,
              window: window,
              isLauncher: false,
            }))

      for (let j = 0, ll = neededAppIcons.length; j < ll; ++j) {
        //check if the icon already exists
        let matchingAppIconIndex = Utils.findIndex(
          currentAppIcons,
          (appIcon) =>
            appIcon.child._delegate.app == neededAppIcons[j].app &&
            appIcon.child._delegate.window == neededAppIcons[j].window,
        )

        // index 0 must be movable too; otherwise an icon at the front stays there
        if (
          matchingAppIconIndex >= 0 &&
          matchingAppIconIndex != currentPosition
        ) {
          //moved icon, reposition it
          let movedAppIcon = currentAppIcons[matchingAppIconIndex]
          this._box.remove_child(movedAppIcon)
          currentAppIcons.splice(matchingAppIconIndex, 1)
          insertAtPosition(movedAppIcon)
          const existingIcon = movedAppIcon.child._delegate
          if (
            this.isGroupApps &&
            existingIcon._nWindows !== expectedAppInfos[i].windows.length
          ) {
            existingIcon.onWindowsChanged()
          }
          ++currentPosition
        } else if (matchingAppIconIndex < 0) {
          //the icon doesn't exist yet, create a new one
          let newAppIcon = this._createAppItem(
            neededAppIcons[j].app,
            neededAppIcons[j].window,
            neededAppIcons[j].isLauncher,
            isDraggable,
          )

          if (newAppIcon) {
            insertAtPosition(newAppIcon)

            // Skip animations on first run when adding the initial set
            // of items, to avoid all items zooming in at once
            newAppIcon.show(this._shownInitially)
            ++currentPosition
          }
        } else {
          const existingIcon =
            currentAppIcons[matchingAppIconIndex].child._delegate
          if (
            this.isGroupApps &&
            existingIcon._nWindows !== expectedAppInfos[i].windows.length
          ) {
            existingIcon.onWindowsChanged()
          }
          ++currentPosition
        }
      }
    }

    this._adjustIconSize()

    // Workaround for https://bugzilla.gnome.org/show_bug.cgi?id=692744
    // Without it, StBoxLayout may use a stale size cache
    this._box.queue_relayout()

    // This is required for icon reordering when the scrollview is used.
    this._updateAppIcons()

    // This will update the size, and the corresponding number for each icon
    this._updateHotkeysNumberOverlay()

    this._overflowDirty = true
    this._scheduleOverflowLayout()

    this._shownInitially = true
  }

  _getRunningApps() {
    let windows = Utils.getAllMetaWindows()
    const seen = new Set()
    // Visibility is workspace/monitor-local, lifetime is not. Prune on this
    // existing pass over all windows, never on a focus-only overflow layout.
    const liveMruKeys = this._mruSeq.size ? new Set() : null
    let apps = []

    for (let i = 0, l = windows.length; i < l; ++i) {
      if (AppIcons.isPortalPickerWindow(windows[i])) continue
      let app = tracker.get_window_app(windows[i])
      if (liveMruKeys) liveMruKeys.add(`w:${windows[i].get_id()}`)

      if (app && !AppIcons.isPortalPickerApp(app) && !seen.has(app)) {
        seen.add(app)
        apps.push(app)
        if (liveMruKeys) liveMruKeys.add(app.get_id())
      }
    }

    if (liveMruKeys) {
      for (const key of this._mruSeq.keys()) {
        if (!liveMruKeys.has(key)) this._mruSeq.delete(key)
      }
    }
    return apps
  }

  _createAppInfos(apps, defaultWindows, defaultIsLauncher, windowsByApp = null) {
    if (this.allowSplitApps && !defaultIsLauncher) {
      let separateApps = []

      if (apps.length) {
        const appSet = new Set(apps)
        let windows = AppIcons.getInterestingWindows(
          null,
          this.dtpPanel.monitor,
        ).sort(sortWindowsCompareFunction)

        windows.forEach((w) => {
          let windowApp = tracker.get_window_app(w)

          if (appSet.has(windowApp))
            separateApps.push({
              app: windowApp,
              isLauncher: false,
              windows: [w],
            })
        })
      }

      return separateApps
    }

    return apps.map((app) => {
      const wins =
        defaultWindows ||
        (windowsByApp
          ? [...(windowsByApp.get(app) ?? [])]
          : AppIcons.getInterestingWindows(app, this.dtpPanel.monitor)
        ).sort(sortWindowsCompareFunction)
      return {
        app: app,
        isLauncher: defaultIsLauncher || false,
        windows: wins,
      }
    })
  }

  // Reset the displayed apps icon to mantain the correct order
  resetAppIcons(geometryChange) {
    let children = this._getTaskbarIcons(true)

    for (let i = 0; i < children.length; i++) {
      let item = children[i]
      item.destroy()
    }

    // to avoid ugly animations, just suppress them like when taskbar is first loaded.
    this._shownInitially = false
    this._redisplay()

    if (geometryChange) {
      this.previewMenu._updateClip()
    }
  }

  _updateHotkeysNumberOverlay() {
    let counter = 0

    if (this.dtpPanel.isPrimary) hotkeyAppNumbers.clear()

    this._getAppIcons().forEach((icon) => {
      const appKey = icon.app?.get_id?.() || icon.app
      if (
        this.dtpPanel.isPrimary &&
        (!hotkeyAppNumbers.has(appKey) || this.allowSplitApps)
      ) {
        hotkeyAppNumbers.set(appKey, ++counter)
      }

      let label = hotkeyAppNumbers.get(appKey)

      if (label <= 10) {
        icon.setHotkeysNumberOverlayLabel(label == 10 ? 0 : label)
      } else {
        // No overlay after 10
        icon.setHotkeysNumberOverlayLabel(-1)
      }
    })

    if (
      SETTINGS.get_boolean('hot-keys') &&
      SETTINGS.get_string('hotkeys-overlay-combo') === 'ALWAYS'
    )
      this.toggleHotkeysNumberOverlay(true)
  }

  toggleHotkeysNumberOverlay(activate) {
    const combo = activate ? SETTINGS.get_string('hotkeys-overlay-combo') : false
    let appIcons = this._getAppIcons()
    appIcons.forEach(function (icon) {
      icon.toggleHotkeysNumberOverlay(combo)
    })
  }

  _clearEmptyDropTarget() {
    if (this._emptyDropTarget) {
      this._emptyDropTarget.animateOutAndDestroy()
      this._emptyDropTarget = null
    }
  }

  handleDragOver(source, actor, x, y) {
    if (source == Main.xdndHandler) return DND.DragMotionResult.CONTINUE

    // Don't allow favoriting of transient apps
    if (source.app == null || source.app.is_window_backed())
      return DND.DragMotionResult.NO_DROP

    if (!this._settings.is_writable('favorite-apps'))
      return DND.DragMotionResult.NO_DROP

    let isVertical = this.dtpPanel.geom.vertical

    if (!this._box.contains(source) && !source._dashItemContainer) {
      //not an appIcon of the taskbar, probably from the applications view
      source._dashItemContainer = new DragPlaceholderItem(
        source,
        this.iconSize,
        isVertical,
      )
      this._box.insert_child_above(source._dashItemContainer, null)
    }

    let sizeProp = isVertical ? 'height' : 'width'
    let posProp = isVertical ? 'y' : 'x'
    // from the taskbar's coordinates to the icon box's: the left pill comes
    // before the scroll view
    const adjustment = isVertical
      ? this._scrollView.vadjustment
      : this._scrollView.hadjustment
    const scrollBox = this._scrollView.get_allocation_box()
    let pos =
      (isVertical ? y - scrollBox.y1 : x - scrollBox.x1) + adjustment.value

    const allAppIcons = this._getAppIcons()
    const currentAppIcons = allAppIcons.filter(
      (appIcon) => appIcon._dashItemContainer?.visible !== false,
    )
    const realSourceIndex = allAppIcons.indexOf(source)
    const sourceIndex = currentAppIcons.indexOf(source)
    const hoveredIndex = Utils.findIndex(
      currentAppIcons,
      (appIcon) =>
        pos >= appIcon._dashItemContainer[posProp] &&
        pos <=
          appIcon._dashItemContainer[posProp] +
            appIcon._dashItemContainer[sizeProp],
    )

    if (!this._dragInfo) {
      this._dragInfo = [realSourceIndex, source]
    }

    if (hoveredIndex >= 0) {
      let isLeft =
        pos <
        currentAppIcons[hoveredIndex]._dashItemContainer[posProp] +
          currentAppIcons[hoveredIndex]._dashItemContainer[sizeProp] * 0.5
      let prevIcon = currentAppIcons[hoveredIndex - 1]
      let nextIcon = currentAppIcons[hoveredIndex + 1]

      // Don't allow positioning before or after self and between icons of same app if ungrouped and showing favorites
      if (
        !(
          hoveredIndex === sourceIndex ||
          (isLeft && hoveredIndex - 1 == sourceIndex) ||
          (!this.allowSplitApps &&
            isLeft &&
            hoveredIndex - 1 >= 0 &&
            source.app != prevIcon.app &&
            prevIcon.app == currentAppIcons[hoveredIndex].app) ||
          (!isLeft && hoveredIndex + 1 == sourceIndex) ||
          (!this.allowSplitApps &&
            !isLeft &&
            hoveredIndex + 1 < currentAppIcons.length &&
            source.app != nextIcon.app &&
            nextIcon.app == currentAppIcons[hoveredIndex].app)
        )
      ) {
        const targetActor = currentAppIcons[hoveredIndex]?._dashItemContainer
        let boxIndex = targetActor
          ? this._box.get_children().indexOf(targetActor)
          : hoveredIndex
        // Taking the hovered icon's place puts an actor that comes from behind
        // it in front of it. A new app goes where the pointer is.
        if (
          !isLeft &&
          source._dashItemContainer instanceof DragPlaceholderItem &&
          this._box.get_children().indexOf(source._dashItemContainer) > boxIndex
        )
          boxIndex++
        if (boxIndex >= 0) {
          this._box.set_child_at_index(source._dashItemContainer, boxIndex)
        }

        // Ensure the next and previous icon are visible when moving the icon
        // (I assume there's room for both of them)
        if (hoveredIndex > 1 && currentAppIcons[hoveredIndex - 1])
          Utils.ensureActorVisibleInScrollView(
            this._scrollView,
            currentAppIcons[hoveredIndex - 1]._dashItemContainer,
            this._scrollView._dtpFadeSize,
          )
        if (
          hoveredIndex < currentAppIcons.length - 1 &&
          currentAppIcons[hoveredIndex + 1]
        )
          Utils.ensureActorVisibleInScrollView(
            this._scrollView,
            currentAppIcons[hoveredIndex + 1]._dashItemContainer,
            this._scrollView._dtpFadeSize,
          )
      }
    }

    return this._dragInfo[0] !== realSourceIndex
      ? DND.DragMotionResult.MOVE_DROP
      : DND.DragMotionResult.CONTINUE
  }

  // Draggable target interface
  acceptDrop(source) {
    // Don't allow favoriting of transient apps
    if (
      !this._dragInfo ||
      !source.app ||
      source.app.is_window_backed() ||
      !this._settings.is_writable('favorite-apps')
    ) {
      return false
    }

    let appIcons = this._getAppIcons()
    let sourceIndex = appIcons.indexOf(source)
    let usingLaunchers = !this.isGroupApps && this.usingLaunchers

    let appFavorites = AppFavorites.getAppFavorites()
    let sourceAppId = source.app.get_id()
    let isPinnedIcon = (icon) =>
      usingLaunchers
        ? icon.isLauncher
        : appFavorites.isFavorite(icon.app.get_id())
    // icons put away in an overflow stack are not where the drop can be seen;
    // with none in sight, the last pinned one in front of it marks the place
    let inFront = appIcons.slice(0, Math.max(sourceIndex, 0))
    let previous =
      inFront.findLast((icon) => icon._dashItemContainer?.visible !== false) ??
      inFront.findLast(isPinnedIcon)

    // A new app starts out last, so a drop there reads below as "original
    // position" and, behind the last favourite, as outside the favourites.
    if (
      source._dashItemContainer instanceof DragPlaceholderItem &&
      this.showFavorites &&
      !appFavorites.isFavorite(sourceAppId) &&
      (!previous || isPinnedIcon(previous))
    ) {
      appFavorites.addFavoriteAtPos(
        sourceAppId,
        previous ? appFavorites.getFavorites().indexOf(previous.app) + 1 : 0,
      )
      return true
    }

    // dragging the icon to its original position
    if (this._dragInfo[0] === sourceIndex) {
      return true
    }

    let appIsFavorite =
      this.showFavorites && appFavorites.isFavorite(sourceAppId)
    let replacingIndex =
      sourceIndex + (sourceIndex > this._dragInfo[0] ? -1 : 1)
    let favoriteIndex =
      replacingIndex >= 0
        ? appFavorites.getFavorites().indexOf(appIcons[replacingIndex].app)
        : 0
    let sameApps = this.allowSplitApps
      ? []
      : appIcons.filter((a) => a != source && a.app == source.app)
    let favoritesCount = 0
    let position = 0
    let interestingWindows = {}
    let getAppWindows = (app) => {
      if (!interestingWindows[app]) {
        interestingWindows[app] = AppIcons.getInterestingWindows(
          app,
          this.dtpPanel.monitor,
        )
      }

      let appWindows = interestingWindows[app] //prevents "reference to undefined property Symbol.toPrimitive" warning
      return appWindows
    }

    if (
      sameApps.length &&
      (!appIcons[sourceIndex - 1] ||
        appIcons[sourceIndex - 1].app !== source.app) &&
      (!appIcons[sourceIndex + 1] ||
        appIcons[sourceIndex + 1].app !== source.app)
    ) {
      appIcons.splice(appIcons.indexOf(sameApps[0]), sameApps.length)
      Array.prototype.splice.apply(
        appIcons,
        [sourceIndex + 1, 0].concat(sameApps),
      )
    }

    for (let i = 0, l = appIcons.length; i < l; ++i) {
      let windows = []

      if (!usingLaunchers || (!source.isLauncher && !appIcons[i].isLauncher)) {
        windows = appIcons[i].window
          ? [appIcons[i].window]
          : getAppWindows(appIcons[i].app)
      }

      windows.forEach((w) => (w._dtpPosition = position++))

      if (
        this.showFavorites &&
        ((usingLaunchers && appIcons[i].isLauncher) ||
          (!usingLaunchers &&
            appFavorites.isFavorite(appIcons[i].app.get_id())))
      ) {
        ++favoritesCount
      }
    }

    if (sourceIndex < favoritesCount) {
      if (appIsFavorite) {
        appFavorites.moveFavoriteToPos(sourceAppId, favoriteIndex)
      } else {
        appFavorites.addFavoriteAtPos(sourceAppId, favoriteIndex)
      }
    } else if (
      appIsFavorite &&
      this.showFavorites &&
      (!usingLaunchers || source.isLauncher)
    ) {
      appFavorites.removeFavorite(sourceAppId)
    }

    appFavorites.emit('changed')
    this._overflowDirty = true
    this._scheduleOverflowLayout()

    return true
  }

  _onShowAppsButtonToggled() {
    // Sync the status of the default appButtons. Only if the two statuses are
    // different, that means the user interacted with the extension provided
    // application button, cutomize the behaviour. Otherwise the shell has changed the
    // status (due to the _syncShowAppsButtonToggled function below) and it
    // has already performed the desired action.
    let selector = SearchController

    if (
      selector._showAppsButton &&
      selector._showAppsButton.checked !== this.showAppsButton.checked
    ) {
      // find visible view

      if (this.showAppsButton.checked) {
        if (SETTINGS.get_boolean('show-apps-override-escape')) {
          //override escape key to return to the desktop when entering the overview using the showapps button
          SearchController._onStageKeyPress = function (actor, event) {
            if (
              Main.modalCount == 1 &&
              event.get_key_symbol() === Clutter.KEY_Escape
            ) {
              this._searchActive ? this.reset() : Main.overview.hide()

              return Clutter.EVENT_STOP
            }

            return Object.getPrototypeOf(this)._onStageKeyPress.call(
              this,
              actor,
              event,
            )
          }

          if (this._overviewHiddenId) {
            Main.overview.disconnect(this._overviewHiddenId)
            this._overviewHiddenId = 0
          }
          this._overviewHiddenId = Main.overview.connect('hidden', () => {
            if (this._overviewHiddenId) {
              Main.overview.disconnect(this._overviewHiddenId)
              this._overviewHiddenId = 0
            }
            delete SearchController._onStageKeyPress
          })
        }

        // force exiting overview if needed
        if (!Main.overview._shown) {
          this.forcedOverview = true
        }

        //temporarily use as primary the monitor on which the showapps btn was clicked, this is
        //restored by the panel when exiting the overview
        this.dtpPanel.panelManager.setFocusedMonitor(this.dtpPanel.monitor)

        // Finally show the overview
        selector._showAppsButton.checked = true
        Main.overview.show(2 /*APP_GRID*/)
      } else {
        if (this.forcedOverview) {
          // force exiting overview if needed
          Main.overview.hide()
        } else {
          selector._showAppsButton.checked = false
        }

        this.forcedOverview = false
      }
    }
  }

  _syncShowAppsButtonToggled() {
    let status = SearchController._showAppsButton.checked
    if (this.showAppsButton.checked !== status)
      this.showAppsButton.checked = status
  }

  // ── Taskbar Overflow (Stacked Fan, Page Snap + Rail, Elastic Squeeze, Divider, Beacon) ──

  _isHorizontalRtl() {
    return (
      !this.dtpPanel.geom.vertical &&
      (this._container?.get_text_direction() === Clutter.TextDirection.RTL ||
        Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)
    )
  }

  _syncOverflowSettingsCache() {
    this._overflowMode =
      SETTINGS.get_string('taskbar-overflow-mode') || OverflowMode.STACKED_FAN
    this._dividerEnabled = SETTINGS.get_boolean(
      'taskbar-overflow-pinned-divider',
    )
    this._beaconEnabled =
      SETTINGS.get_boolean('taskbar-overflow-urgent-beacon') &&
      SETTINGS.get_boolean('progress-show-count')
    this._mruPriorityEnabled = SETTINGS.get_boolean(
      'taskbar-overflow-mru-priority',
    )
    this._fanHoverOpenEnabled = SETTINGS.get_boolean(
      'taskbar-overflow-fan-hover-open',
    )
    this._fanLayout = SETTINGS.get_string('taskbar-overflow-fan-layout')
  }

  _getOverflowMode() {
    return this._overflowMode || OverflowMode.STACKED_FAN
  }

  getEffectiveIconPadding() {
    if (
      this._getOverflowMode() === OverflowMode.ELASTIC_SQUEEZE &&
      this._squeezeState?.isSqueezed
    ) {
      return this._squeezeState.padding
    }
    return null
  }

  getEffectiveIconMargin() {
    if (
      this._getOverflowMode() === OverflowMode.ELASTIC_SQUEEZE &&
      this._squeezeState?.isSqueezed
    ) {
      return this._squeezeState.margin
    }
    return null
  }

  getEffectiveHoverZoom() {
    const baseZoom = iconAnimationSettings.zoom
    if (
      !SETTINGS.get_boolean('animate-appicon-hover') ||
      this._getOverflowMode() !== OverflowMode.ELASTIC_SQUEEZE ||
      !this._squeezeState?.isSqueezed
    ) {
      return baseZoom
    }
    return computeAdaptiveHoverZoom({
      baseIconSize: this._getBaseIconSize(),
      currentIconSize: this.iconSize,
      baseZoom,
      maxZoom: 2.2,
    })
  }

  _initOverflowWidgets(isVertical) {
    this._pinnedDivider = new St.Widget({
      style_class: 'dtp-pinned-divider',
      reactive: false,
      visible: false,
    })
    this._container.add_child(this._pinnedDivider)

    // Stacked Fan pills: one after the icons, and one before them for the
    // layouts that keep idle pins in a fan of their own.
    this._overflowPinsBtn = this._makeStackPill('START')
    this._overflowStackBtn = this._makeStackPill('END')
    this._container.add_child(this._overflowPinsBtn)
    this._container.add_child(this._overflowStackBtn)

    // Page Snap floating glass chevron pills
    const makeChevronBtn = (side) => {
      const label = new St.Label({
        y_align: Clutter.ActorAlign.CENTER,
        x_align: Clutter.ActorAlign.CENTER,
      })
      const beaconDot = new St.Widget({
        style_class: 'dtp-urgent-beacon-dot',
        visible: false,
        x_align: Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.START,
      })
      const box = new St.BoxLayout({
        style_class: 'dtp-overflow-chevron-box',
        y_align: Clutter.ActorAlign.CENTER,
        x_align: Clutter.ActorAlign.CENTER,
      })
      box.add_child(label)

      const wrapper = new St.Widget({
        layout_manager: new Clutter.BinLayout(),
      })
      wrapper.add_child(box)
      wrapper.add_child(beaconDot)

      const btn = new St.Button({
        style_class: 'dtp-overflow-chevron-pill',
        child: wrapper,
        reactive: true,
        track_hover: true,
        visible: false,
      })
      btn._countLabel = label
      btn._beaconDot = beaconDot

      btn.connect('clicked', () => {
        this._snapPage(side === 'START' ? -1 : 1)
      })
      btn.connect('notify::hover', () => {
        if (!this._fanHoverOpenEnabled) return
        if (btn.hover) {
          const sideItems = this._getPageSnapHiddenFanItems(side)
          if (sideItems.length > 0) {
            this.overflowFan?.requestOpen(
              {
                items: sideItems,
                // Unlike a stack pill, a chevron has no live _items array.
                getItems: () => this._destroyed ? [] : this._getPageSnapHiddenFanItems(side),
                anchorActor: btn,
                triggerSide: this._getFanTriggerSide(side),
              },
              200,
            )
          }
        } else {
          this.overflowFan?.cancelOpen()
          this.overflowFan?.scheduleClose(220)
        }
      })
      return btn
    }

    this._prevChevronBtn = makeChevronBtn('START')
    this._nextChevronBtn = makeChevronBtn('END')
    this._container.add_child(this._prevChevronBtn)
    this._container.add_child(this._nextChevronBtn)

    // 2px Micro-Rail
    this._railActor = new OverflowRailActor(this)
    this._railActor.connect('button-press-event', (_actor, event) => {
      if (event.get_button() !== 1 || !this._pageSnapState?.isOverflowing) {
        return Clutter.EVENT_PROPAGATE
      }
      const [px, py] = event.get_coords()
      const [rx, ry] = this._railActor.get_transformed_position()
      const [rw, rh] = this._railActor.get_transformed_size()
      const vertical = this.dtpPanel.geom.vertical
      const len = vertical ? rh : rw
      if (len <= 0) return Clutter.EVENT_STOP
      const frac = Math.max(0, Math.min(1, (vertical ? py - ry : px - rx) / len))
      const adjustment =
        this._scrollView[this.dtpPanel.getOrientation()[0] + 'adjustment']
      const target = Math.round(frac * this._pageSnapState.maxScroll)
      adjustment.remove_transition?.('value')
      adjustment.ease(target, {
        duration: 240,
        mode: Clutter.AnimationMode.EASE_OUT_EXPO,
        onComplete: () => this._schedulePageSnapRefresh(),
      })
      return Clutter.EVENT_STOP
    })
    this._container.add_child(this._railActor)
  }

  // Everything that sits beside the icons and takes room of its own.
  _overflowButtons() {
    return [
      this._overflowPinsBtn,
      this._overflowStackBtn,
      this._prevChevronBtn,
      this._nextChevronBtn,
    ]
  }

  // A "+N" pill: a square tile with a 2x2 preview of what its fan holds, the
  // count on its top right corner and the notification beacon on the other. `side` is the end of the taskbar it sits at, which is
  // also the way its fan leans.
  _makeStackPill(side) {
    const grid = new St.Widget({
      style_class: 'dtp-overflow-mini-grid',
      layout_manager: new Clutter.GridLayout({
        row_spacing: 2,
        column_spacing: 2,
      }),
      y_align: Clutter.ActorAlign.CENTER,
      x_align: Clutter.ActorAlign.CENTER,
    })
    const tile = new St.Bin({
      style_class: 'dtp-overflow-stack-tile',
      child: grid,
      y_align: Clutter.ActorAlign.CENTER,
      x_align: Clutter.ActorAlign.CENTER,
    })
    const countLabel = new St.Label({
      style_class: 'dtp-overflow-count-badge',
      text: '+0',
      x_expand: true,
      y_expand: true,
      x_align: Clutter.ActorAlign.END,
      y_align: Clutter.ActorAlign.START,
    })
    sharpenText(countLabel, this.dtpPanel.monitor)

    const beaconDot = new St.Widget({
      style_class: 'dtp-urgent-beacon-dot',
      visible: false,
      x_expand: true,
      y_expand: true,
      x_align: Clutter.ActorAlign.START,
      y_align: Clutter.ActorAlign.START,
    })
    const overlay = new St.Widget({ layout_manager: new Clutter.BinLayout() })
    overlay.add_child(tile)
    overlay.add_child(countLabel)
    overlay.add_child(beaconDot)

    const pill = new St.Button({
      style_class: 'dtp-overflow-stack-pill',
      child: overlay,
      reactive: true,
      track_hover: true,
      visible: false,
    })
    pill._grid = grid
    pill._tile = tile
    pill._countLabel = countLabel
    pill._beaconDot = beaconDot
    pill._items = []
    pill._previewKey = ''
    this._sizeStackTile(pill)

    const fanParams = () => ({
      items: pill._items,
      anchorActor: pill,
      triggerSide: this._getFanTriggerSide(side),
    })
    pill.connect('clicked', () => {
      const fan = this.overflowFan
      if (fan?.opened && fan._triggerActor === pill) {
        if (fan._openedByHover) fan.promoteFromHover()
        else fan.close(false)
      } else if (pill._items.length > 0) {
        fan?.open(fanParams())
      }
    })
    pill.connect('notify::hover', () => {
      if (!this._fanHoverOpenEnabled) return
      if (pill.hover) {
        if (pill._items.length > 0)
          this.overflowFan?.requestOpen(fanParams(), 180)
      } else {
        this.overflowFan?.cancelOpen()
        this.overflowFan?.scheduleClose(220)
      }
    })
    return pill
  }

  _getFanTriggerSide(side) {
    if (
      !this.dtpPanel.geom.vertical &&
      Clutter.get_default_text_direction() === Clutter.TextDirection.RTL
    ) {
      return side === 'START' ? 'END' : 'START'
    }
    return side
  }

  _onOverflowSettingChanged(key) {
    this._syncOverflowSettingsCache()
    // the open fan's pill may be gone, or hold other apps now
    if (key === 'taskbar-overflow-fan-layout') this.overflowFan?.close(true)
    if (key === 'taskbar-overflow-mode') {
      this.overflowFan?.close(true)
      const orientation = this.dtpPanel.getOrientation()
      const adjustment = this._scrollView[orientation[0] + 'adjustment']
      if (adjustment) {
        // St.Adjustment only exposes remove_transition, not remove_all_transitions
        adjustment.remove_transition?.('value')
        const startVal = this._isHorizontalRtl()
          ? Math.max(0, adjustment.upper - adjustment.page_size)
          : 0
        adjustment.set_value(startVal)
      }
      this._pageSnapState = null
      this._cachedPageSnapOffsets = null
      this._cachedPageSnapSizes = null
      this._lastPageSnapUpper = -1
      this._lastPageSnapPage = -1
      this._smoothScrollAcc = 0
      this._smoothScrollInputMs = 0
      this._smoothScrollLastStepMs = 0
      this._lastFadeKey = ''
      this._pendingFadeMargin = { top: 0, right: 0, bottom: 0, left: 0 }
      this._scrollView.update_fade_effect(
        new Clutter.Margin({ top: 0, right: 0, bottom: 0, left: 0 }),
      )
      this._clearSqueezeState(true)
      this._getTaskbarIcons().forEach((item) => {
        if (!item.visible) item.visible = true
      })
    }
    this._overflowDirty = true
    this._scheduleOverflowLayout()
    this._maybeUpdateScrollviewFade()
  }

  _onAppStateChanged(app) {
    if (AppIcons.isPortalPickerApp(app)) return
    const appId = app?.get_id?.()
    if (!appId) return
    if (app.state === Shell.AppState.STOPPED) {
      this._mruSeq.delete(appId)
    } else if (
      app.state === Shell.AppState.RUNNING &&
      !this._mruSeq.has(appId)
    ) {
      this._mruSeq.set(appId, ++this._mruCounter)
    }
  }

  _onFocusWindowChanged() {
    const rawWin = global.display.focus_window
    const win = AppIcons.isPortalPickerWindow(rawWin)
      ? AppIcons.effectiveParentWindow(rawWin)
      : rawWin
    const app = win ? tracker.get_window_app(win) : null
    if (AppIcons.isPortalPickerApp(app)) return
    const appId = app?.get_id?.()
    const hasWindowRows =
      this.showRunningApps ||
      (this.showFavorites && !this.isGroupApps && !this.usingLaunchers)
    if (win && hasWindowRows) {
      this._mruSeq.set(`w:${win.get_id()}`, ++this._mruCounter)
    }
    if (appId) {
      this._mruSeq.set(appId, ++this._mruCounter)
    }

    const mode = this._getOverflowMode()
    if (mode === OverflowMode.STACKED_FAN || mode === OverflowMode.ELASTIC_SQUEEZE) {
      this._overflowDirty = true
      this._scheduleOverflowLayout()
    } else if (mode === OverflowMode.PAGE_SNAP && win) {
      const targetItem = this._getTaskbarIcons().find((item) => {
        const d = item.child?._delegate
        if (!d) return false
        return d.window ? d.window === win : d.app === app
      })
      if (targetItem && targetItem.visible) {
        try {
          const orientation = this.dtpPanel.getOrientation()
          const adjustment = this._scrollView[orientation[0] + 'adjustment']
          const [scrollValue, , upper, , , pageSize] = adjustment.get_values()
          const maxScroll = Math.max(0, upper - pageSize)
          if (maxScroll > 1) {
            const vertical = this.dtpPanel.geom.vertical
            const alloc = targetItem.get_allocation_box()
            const itemStart = vertical ? alloc.y1 : alloc.x1
            const itemEnd = vertical ? alloc.y2 : alloc.x2
            const pad = Math.max(this._scrollView._dtpFadeSize || 0, 8)
            if (
              itemStart < scrollValue + pad ||
              itemEnd > scrollValue + pageSize - pad
            ) {
              let rawTarget
              if (itemStart < scrollValue + pad) {
                rawTarget = Math.max(0, itemStart - pad)
                if (rawTarget <= pad) rawTarget = 0
              } else {
                rawTarget = Math.min(maxScroll, itemEnd + pad - pageSize)
                if (rawTarget >= maxScroll - pad) rawTarget = maxScroll
              }
              const target = Math.max(0, Math.min(maxScroll, Math.round(rawTarget)))
              if (Math.abs(target - scrollValue) > 1) {
                adjustment.remove_transition?.('value')
                adjustment.ease(target, {
                  duration: 240,
                  mode: Clutter.AnimationMode.EASE_OUT_EXPO,
                  onComplete: () => this._schedulePageSnapRefresh(),
                })
                return
              }
            }
          }
        } catch (_) {}
      }
      this._schedulePageSnapRefresh()
    }
  }

  _clearNotifSubscriptions() {
    const mon = this.dtpPanel?.panelManager?.notificationsMonitor
    if (mon && this._notifSubIds.size > 0) {
      for (const sigId of this._notifSubIds.values()) {
        try {
          mon.disconnect(sigId)
        } catch (_) {}
      }
    }
    this._notifSubIds.clear()
  }

  _syncNotifSubscriptions(descriptors) {
    const mon = this.dtpPanel?.panelManager?.notificationsMonitor
    if (!mon) return
    const activeIds = new Set()
    for (const d of descriptors) {
      const appId = d.app?.get_id?.()
      if (appId) activeIds.add(appId)
    }
    for (const [appId, sigId] of this._notifSubIds.entries()) {
      if (!activeIds.has(appId)) {
        try {
          mon.disconnect(sigId)
        } catch (_) {}
        this._notifSubIds.delete(appId)
      }
    }
    for (const appId of activeIds) {
      if (!this._notifSubIds.has(appId)) {
        const sigId = mon.connect(`update-${appId}`, () =>
          this._refreshOverflowNotifications(),
        )
        this._notifSubIds.set(appId, sigId)
      }
    }
  }

  _refreshOverflowNotifications() {
    if (this._destroyed) return
    const mon = this.dtpPanel?.panelManager?.notificationsMonitor
    const mode = this._getOverflowMode()
    if (
      mode === OverflowMode.STACKED_FAN ||
      (mode === OverflowMode.ELASTIC_SQUEEZE && this._squeezeState?.needsFallback)
    ) {
      for (const pill of [this._overflowPinsBtn, this._overflowStackBtn]) {
        if (!pill?._items.length) continue
        for (const item of pill._items) {
          item.notifState = mon?.getState?.(item.app) ?? null
        }
        this._updateBeaconWidget(
          pill,
          pill._beaconDot,
          pill._items.map((i) => i.notifState),
        )
        if (this.overflowFan?.opened && this.overflowFan._triggerActor === pill) {
          this.overflowFan.updateItems(pill._items)
        }
      }
    } else if (mode === OverflowMode.PAGE_SNAP) {
      this._schedulePageSnapRefresh()
    }
  }

  _updateBeaconWidget(btn, dot, states) {
    if (!btn || !dot) return
    if (!this._beaconEnabled) {
      if (btn.has_style_class_name('dtp-urgent-beacon')) {
        btn.remove_style_class_name('dtp-urgent-beacon')
      }
      if (dot.visible) dot.visible = false
      return
    }
    const agg = aggregateHiddenNotifications(states)
    if (agg.active) {
      if (!btn.has_style_class_name('dtp-urgent-beacon')) {
        btn.add_style_class_name('dtp-urgent-beacon')
      }
      if (!dot.visible) dot.visible = true
    } else {
      if (btn.has_style_class_name('dtp-urgent-beacon')) {
        btn.remove_style_class_name('dtp-urgent-beacon')
      }
      if (dot.visible) dot.visible = false
    }
  }

  // Whether laying out again with this much room could change anything. The
  // stacked fan only depends on how many icons fit, so its last answer holds
  // while the room stays within the same step (a neighbor in the panel that
  // changes width would otherwise cost a full layout every time).
  _needsLayoutFor(available) {
    if (this._overflowDirty) return true
    if (Math.abs(available - this._lastLayoutAvail) <= 1) return false
    const stable = this._stableAvail
    return !stable || available < stable.from || available >= stable.below
  }

  _scheduleOverflowLayout() {
    if (this._destroyed || this._overflowLaterId) return
    this._overflowLaterId = global.compositor.get_laters().add(
      Meta.LaterType.BEFORE_REDRAW,
      () => {
        this._overflowLaterId = 0
        this._applyOverflowLayout()
        return GLib.SOURCE_REMOVE
      },
    )
  }

  _schedulePageSnapRefresh() {
    if (this._destroyed || this._pageSnapRefreshLaterId) return
    this._pageSnapRefreshLaterId = global.compositor.get_laters().add(
      Meta.LaterType.BEFORE_REDRAW,
      () => {
        this._pageSnapRefreshLaterId = 0
        if (!this._destroyed && this._getOverflowMode() === OverflowMode.PAGE_SNAP) {
          this._updatePageSnapState(this._buildItemDescriptors())
        }
        return GLib.SOURCE_REMOVE
      },
    )
  }

  _buildItemDescriptors() {
    const appIcons = this._getTaskbarIcons()
    const favIds = new Set(
      this.showFavorites
        ? AppFavorites.getAppFavorites()
            .getFavorites()
            .map((a) => a.get_id())
        : [],
    )
    const focusApp = tracker.focus_app
    const focusWin = global.display.focus_window
    const mon = this.dtpPanel.panelManager?.notificationsMonitor
    const baseSlot = this._getBaseSlotSize()
    const stacked = this._getOverflowMode() === OverflowMode.STACKED_FAN
    const scaleAxis = this.dtpPanel.geom.vertical ? 'scale_y' : 'scale_x'

    return appIcons.map((itemContainer) => {
      const d = itemContainer.child._delegate
      const app = d.app
      const appId = app?.get_id?.() || ''
      const id = d.window ? `${appId}:${d.window.get_id()}` : appId
      const isPinned =
        this.showFavorites &&
        ((this.usingLaunchers && d.isLauncher) ||
          (!this.usingLaunchers && favIds.has(appId)))
      const windows = d.window
        ? [d.window]
        : AppIcons.getInterestingWindows(app, this.dtpPanel.monitor)
      const isRunning = d.window
        ? true
        : app?.state === Shell.AppState.RUNNING && windows.length > 0
      const isFocused = d.window ? focusWin === d.window : focusApp === app
      if (itemContainer.visible) {
        // DashItemContainer multiplies the child's preferred size by the
        // entrance scale. A fixed fan budget may never request a second pass.
        const scaling = stacked && (itemContainer[scaleAxis] ?? 1) !== 1
        const measure = scaling ? itemContainer.child : itemContainer
        let [, natW] = measure[this.dtpPanel.sizeFunc](-1)
        if (Number.isFinite(natW) && natW > 0) {
          if (itemContainer.has_style_class_name('dtp-running-group-start')) {
            natW = Math.max(1, natW - 10)
          }
          itemContainer._dtpLastSlotWidth = natW
        }
      }
      const width = itemContainer._dtpLastSlotWidth || baseSlot
      const mruKey = d.window ? `w:${d.window.get_id()}` : appId
      return {
        itemContainer,
        delegate: d,
        app,
        window: d.window || null,
        isLauncher: Boolean(d.isLauncher),
        id,
        label: d.window?.get_title?.() || app?.get_name?.() || '',
        isPinned,
        isRunning,
        isFocused,
        // A focused sibling must not lend its rank to an untouched window.
        lastActiveSeq: this._mruSeq.get(mruKey) ?? 0,
        width,
        notifState: mon?.getState?.(app) ?? null,
      }
    })
  }

  _clearSqueezeState(refreshIcons) {
    const hadSqueeze =
      this._squeezeState?.isSqueezed ||
      this._appliedSqueezePad !== null ||
      this._appliedSqueezeMargin !== null
    this._squeezeState = null
    this._appliedSqueezePad = null
    this._appliedSqueezeMargin = null
    if (refreshIcons && this.fullScrollView && !this.isGroupApps && !this.dtpPanel.geom.vertical) {
      this.fullScrollView = 0
      this._getAppIcons().forEach((a) => a.updateTitleStyle?.())
    }
    if (hadSqueeze && refreshIcons) {
      this._getAppIcons().forEach((a) => a._setAppIconPadding())
      this._adjustIconSize()
    }
  }

  _applyDividerTarget(descriptors, showDivider, dividerBeforeId) {
    const prevTarget = this._dividerTargetItem
    let nextTarget = null
    if (showDivider && dividerBeforeId) {
      const match = descriptors.find((d) => d.id === dividerBeforeId)
      if (match && match.itemContainer.visible) {
        nextTarget = match.itemContainer
      }
    }
    if (
      prevTarget &&
      prevTarget !== nextTarget &&
      _isSafeActor(prevTarget) &&
      prevTarget.has_style_class_name('dtp-running-group-start')
    ) {
      prevTarget.remove_style_class_name('dtp-running-group-start')
    }
    if (
      nextTarget &&
      _isSafeActor(nextTarget) &&
      !nextTarget.has_style_class_name('dtp-running-group-start')
    ) {
      nextTarget.add_style_class_name('dtp-running-group-start')
    }
    this._dividerTargetItem = nextTarget
    if (this._pinnedDivider) {
      this._pinnedDivider.visible = Boolean(nextTarget)
    }
  }

  _findDividerBefore(descriptors) {
    let hasPinned = false
    for (const d of descriptors) {
      if (!d.itemContainer.visible) continue
      if (d.isPinned) {
        hasPinned = true
      } else if (d.isRunning && hasPinned) {
        return d.id
      }
    }
    return null
  }

  _updateStackPill(pill, hiddenDescriptors) {
    const miniIconSize = this._sizeStackTile(pill)
    const preview = hiddenDescriptors.slice(0, 4)
    const key =
      preview
        .map((d) => {
          const appId = d.app?.get_id?.() || d.id
          const windowId = d.window?.get_id?.() ?? d.id
          return `${appId}:${windowId}`
        })
        .join('|') +
      ':' +
      miniIconSize
    pill._items = hiddenDescriptors.map((d) => ({
      app: d.app,
      window: d.window,
      appIcon: d.delegate,
      isLauncher: d.isLauncher,
      label: d.label,
      isRunning: d.isRunning,
      isFocused: d.isFocused,
      notifState: d.notifState,
    }))

    if (key !== pill._previewKey) {
      pill._previewKey = key
      pill._grid.destroy_all_children()
      const layout = pill._grid.layout_manager
      preview.forEach((d, idx) => {
        const icon = d.app.create_icon_texture(miniIconSize)
        layout.attach(icon, idx % 2, Math.floor(idx / 2), 1, 1)
      })
    }

    const nextText = `+${hiddenDescriptors.length}`
    if (pill._countLabel.text !== nextText) {
      pill._countLabel.text = nextText
    }
    this._updateBeaconWidget(
      pill,
      pill._beaconDot,
      hiddenDescriptors.map((d) => d.notifState),
    )
    pill.visible = hiddenDescriptors.length > 0
  }

  // A square tile inset in the room of an app icon, so the count has a corner
  // to sit on; it follows the icons when they are resized or squeezed. Small
  // icons leave no room to inset. Returns the size of the preview's icons.
  _sizeStackTile(pill) {
    const box = this.iconSize
    const side = Math.max(box - 8, Math.min(box, 24))
    if (pill._tileSide !== side) {
      pill._tileSide = side
      const margin = Math.floor((box - side) / 2)
      // more room beside the tile lets the count hang further out and cover
      // less of the preview; a vertical panel has none to give
      const aside = this.dtpPanel.geom.vertical ? margin : margin + 3
      // the CSS size leaves out the 1px border on each side
      pill._tile.style =
        `width: ${side - 2}px; height: ${side - 2}px; ` +
        `margin: ${margin}px ${aside}px;`
    }
    return Math.max(8, Math.floor((side - 12) / 2))
  }

  // Shows the pill with what its fan now holds, or takes it away with its fan.
  _applyStackPill(pill, hiddenDescriptors) {
    const fan = this.overflowFan
    const ownsFan = fan?.opened && fan._triggerActor === pill
    if (hiddenDescriptors.length > 0) {
      this._updateStackPill(pill, hiddenDescriptors)
      if (ownsFan) fan.updateItems(pill._items)
    } else {
      pill.visible = false
      pill._items = []
      pill._previewKey = ''
      pill._grid.destroy_all_children()
      if (ownsFan) fan.close(false)
    }
  }

  // Modes without the fans: no pills, and no fan hanging from one.
  _hideStackPills() {
    this._applyStackPill(this._overflowPinsBtn, [])
    this._applyStackPill(this._overflowStackBtn, [])
  }

  // Room a "+N" pill takes next to the icons, spacing included.
  _getStackTriggerSize(pill) {
    const [, natural] = pill[this.dtpPanel.sizeFunc](-1)
    return Math.max(MIN_STACK_TRIGGER_SIZE, Math.ceil(natural) + 4)
  }

  // The longest the user lets the taskbar be (Infinity without a limit). Asked
  // by the panel while it allocates, so it only reads what is already known.
  getWidthLimit(panelLength) {
    const settings = this.dtpPanel._taskbarWidthSettings
    if (!settings || settings.mode === 'NONE') return Infinity

    let iconsSize = 0
    let controlsSize = 0
    if (settings.mode === 'ICONS') {
      const items = this._getTaskbarIcons()
      const count = Math.min(settings.icons, items.length)
      const mode = this._getOverflowMode()
      const slot = this._getBaseSlotSize()
      // Icons are measured as they are now, squeezed or not. The limit is in
      // full-size icons, else squeezing would shorten it and squeeze again.
      const currentSlot =
        mode === OverflowMode.ELASTIC_SQUEEZE && this._squeezeState?.isSqueezed
          ? this._squeezeState.slotSize
          : slot
      let extra = 0 // what an icon takes beyond its slot (style, window title)
      for (let i = 0; i < count; i++) {
        const measured = items[i]._dtpLastSlotWidth
        if (measured) extra = Math.max(0, measured - currentSlot)
        iconsSize += slot + extra
      }

      if (items.length > count) {
        if (mode === OverflowMode.STACKED_FAN) {
          const pills = stackPillsForCount({
            total: items.length,
            idle: this._idlePinCount,
            count: settings.icons,
            layout: this._fanLayout,
          })
          controlsSize =
            (pills.start
              ? this._getStackTriggerSize(this._overflowPinsBtn)
              : 0) +
            (pills.end
              ? this._getStackTriggerSize(this._overflowStackBtn)
              : 0)
        } else if (mode === OverflowMode.PAGE_SNAP)
          controlsSize = [this._prevChevronBtn, this._nextChevronBtn].reduce(
            (size, btn) => size + btn[this.dtpPanel.sizeFunc](-1)[1] + 4,
            0,
          )
      }
    }

    return computeTaskbarWidthLimit({
      mode: settings.mode,
      iconsSize,
      controlsSize,
      dividerSize: this._dividerEnabled ? PINNED_DIVIDER_SIZE : 0,
      percent: settings.percent,
      panelLength,
    })
  }

  _applyStackedFanPartition(descriptors, availableSize, slotSize, dividerWidth) {
    const layout = this._fanLayout
    const pinsPill = this._overflowPinsBtn
    const endPill = this._overflowStackBtn
    const limit = this.dtpPanel._taskbarWidthSettings
    // a squeezing taskbar shows more, smaller icons than the limit counts
    const maxVisible =
      limit?.mode === 'ICONS' &&
      this._getOverflowMode() === OverflowMode.STACKED_FAN
        ? limit.icons
        : Infinity
    this._idlePinCount = descriptors.filter(isIdlePin).length
    const partition = (startTriggerSize, triggerSize) =>
      partitionStackedFanItems({
        items: descriptors,
        availableSize,
        slotSize,
        startTriggerSize,
        triggerSize,
        dividerSize: dividerWidth,
        // the single right fan holds what sits at the right end, nothing else
        preferMru: layout !== 'SINGLE' && Boolean(this._mruPriorityEnabled),
        layout,
        maxVisible,
      })

    // A pill's width is only known once it shows its count, so make room for
    // the real one in a second pass when it turns out wider.
    const pinsSize = this._getStackTriggerSize(pinsPill)
    const endSize = this._getStackTriggerSize(endPill)
    let part = partition(pinsSize, endSize)
    if (part.showTrigger) {
      if (part.showStartTrigger) this._updateStackPill(pinsPill, part.hiddenStart)
      if (part.showEndTrigger) this._updateStackPill(endPill, part.hiddenEnd)
      const pinsNeeded = this._getStackTriggerSize(pinsPill)
      const endNeeded = this._getStackTriggerSize(endPill)
      if (pinsNeeded > pinsSize || endNeeded > endSize)
        part = partition(
          Math.max(pinsSize, pinsNeeded),
          Math.max(endSize, endNeeded),
        )
    }

    const visibleSet = new Set(part.visibleItems.map((d) => d.itemContainer))
    let visibilityChanged = false
    for (const d of descriptors) {
      const shouldShow = visibleSet.has(d.itemContainer)
      if (d.itemContainer.visible !== shouldShow) {
        if (!shouldShow) {
          try {
            d.itemContainer.raise?.(0)
            d.itemContainer.stretch?.(0)
            if (d.itemContainer._raisedClone) {
              const clone = d.itemContainer._raisedClone
              Utils.stopAnimations(clone)
              if (clone.source) clone.source.opacity = 255
              clone.destroy()
              delete d.itemContainer._raisedClone
            }
          } catch (_) {}
          if (this.previewMenu?.getCurrentAppIcon?.() === d.delegate) {
            this.previewMenu.close(true)
          }
        }
        d.itemContainer.visible = shouldShow
        visibilityChanged = true
      }
    }

    this._applyDividerTarget(
      descriptors,
      dividerWidth > 0 && part.showDivider,
      part.dividerBeforeId,
    )

    this._applyStackPill(pinsPill, part.hiddenStart)
    this._applyStackPill(endPill, part.hiddenEnd)

    if (visibilityChanged) {
      this._box.queue_relayout()
      this._container.queue_relayout()
    }
    return part
  }

  _measureBoxItems(descriptors) {
    const offsets = []
    const sizes = []
    const vertical = this.dtpPanel.geom.vertical
    const c1 = vertical ? 'y1' : 'x1'
    const c2 = vertical ? 'y2' : 'x2'
    let cursor = 0

    for (const d of descriptors) {
      const alloc = d.itemContainer.get_allocation_box()
      let start = alloc[c1]
      let sz = alloc[c2] - alloc[c1]
      if (!Number.isFinite(sz) || sz <= 0) {
        start = cursor
        sz = d.width
      }
      offsets.push(start)
      sizes.push(sz)
      cursor = start + sz
    }
    return { offsets, sizes }
  }

  _applyPageSnapUiState(state, descriptors, adjustment, { relayoutRail = false } = {}) {
    this._pageSnapState = state
    const vertical = this.dtpPanel.geom.vertical
    const isRtl = this._isHorizontalRtl()
    const prevWasVis = this._prevChevronBtn.visible
    const nextWasVis = this._nextChevronBtn.visible
    const railWasVis = this._railActor.visible

    if (state.isOverflowing) {
      this._prevChevronBtn.visible = state.canScrollPrev
      if (state.canScrollPrev) {
        const txt = vertical
          ? `▲ ${state.hiddenPrevCount}`
          : isRtl
            ? `${state.hiddenPrevCount} ›`
            : `‹ ${state.hiddenPrevCount}`
        if (this._prevChevronBtn._countLabel.text !== txt) {
          this._prevChevronBtn._countLabel.text = txt
        }
        this._updateBeaconWidget(
          this._prevChevronBtn,
          this._prevChevronBtn._beaconDot,
          state.hiddenPrevIndices.map((idx) => descriptors[idx]?.notifState),
        )
      }

      this._nextChevronBtn.visible = state.canScrollNext
      if (state.canScrollNext) {
        const txt = vertical
          ? `${state.hiddenNextCount} ▼`
          : isRtl
            ? `‹ ${state.hiddenNextCount}`
            : `${state.hiddenNextCount} ›`
        if (this._nextChevronBtn._countLabel.text !== txt) {
          this._nextChevronBtn._countLabel.text = txt
        }
        this._updateBeaconWidget(
          this._nextChevronBtn,
          this._nextChevronBtn._beaconDot,
          state.hiddenNextIndices.map((idx) => descriptors[idx]?.notifState),
        )
      }

      this._railActor.visible = true
      this._railActor.setThumbRatios(state.railThumbStart, state.railThumbSize)

      if (this.overflowFan?.opened) {
        if (this.overflowFan._triggerActor === this._prevChevronBtn) {
          this.overflowFan.updateItems(this._getPageSnapHiddenFanItems('START'))
        } else if (this.overflowFan._triggerActor === this._nextChevronBtn) {
          this.overflowFan.updateItems(this._getPageSnapHiddenFanItems('END'))
        }
      }
    } else {
      this._prevChevronBtn.visible = false
      this._nextChevronBtn.visible = false
      this._railActor.visible = false
      if (this.overflowFan?.opened) {
        this.overflowFan.close(false)
      }
    }

    if (
      prevWasVis !== this._prevChevronBtn.visible ||
      nextWasVis !== this._nextChevronBtn.visible ||
      railWasVis !== this._railActor.visible
    ) {
      this._container.queue_relayout()
    } else if (relayoutRail && this._railActor.visible) {
      this._railActor.queue_relayout()
    }
    this._maybeUpdateScrollviewFade(adjustment)
  }

  _updatePageSnapScrollViewOnly(adjustment) {
    adjustment =
      adjustment ||
      this._scrollView[this.dtpPanel.getOrientation()[0] + 'adjustment']
    const [scrollValue, , upper, , , pageSize] = adjustment.get_values()
    if (
      !this._cachedPageSnapOffsets ||
      this._cachedPageSnapOffsets.length !== this._pageSnapDescriptors.length ||
      Math.abs(upper - this._lastPageSnapUpper) > 1 ||
      Math.abs(pageSize - this._lastPageSnapPage) > 1
    ) {
      this._schedulePageSnapRefresh()
      return
    }
    const state = computePageSnapState({
      scrollValue,
      upper,
      pageSize,
      itemOffsets: this._cachedPageSnapOffsets,
      itemSizes: this._cachedPageSnapSizes,
      epsilon: 1,
      isRtl: this._isHorizontalRtl(),
    })
    this._applyPageSnapUiState(state, this._pageSnapDescriptors, adjustment, {
      relayoutRail: false,
    })
  }

  _updatePageSnapState(descriptors) {
    this._pageSnapDescriptors = descriptors
    const orientation = this.dtpPanel.getOrientation()
    const adjustment = this._scrollView[orientation[0] + 'adjustment']
    const [scrollValue, , upper, , , pageSize] = adjustment.get_values()
    this._lastPageSnapUpper = upper
    this._lastPageSnapPage = pageSize

    const { offsets, sizes } = this._measureBoxItems(descriptors)
    this._cachedPageSnapOffsets = offsets
    this._cachedPageSnapSizes = sizes
    const state = computePageSnapState({
      scrollValue,
      upper,
      pageSize,
      itemOffsets: offsets,
      itemSizes: sizes,
      epsilon: 1,
      isRtl: this._isHorizontalRtl(),
    })
    this._applyPageSnapUiState(state, descriptors, adjustment, {
      relayoutRail: true,
    })
  }

  _getPageSnapHiddenFanItems(side) {
    if (!this._pageSnapState) return []
    const indices =
      side === 'START'
        ? this._pageSnapState.hiddenPrevIndices
        : this._pageSnapState.hiddenNextIndices
    return indices
      .map((idx) => this._pageSnapDescriptors[idx])
      .filter(Boolean)
      .map((d) => ({
        app: d.app,
        window: d.window,
        appIcon: d.delegate,
        isLauncher: d.isLauncher,
        label: d.label,
        isRunning: d.isRunning,
        isFocused: d.isFocused,
        notifState: d.notifState,
      }))
  }

  _snapPage(direction) {
    const orientation = this.dtpPanel.getOrientation()
    const adjustment = this._scrollView[orientation[0] + 'adjustment']
    const [scrollValue, , upper, , , pageSize] = adjustment.get_values()
    const descriptors = this._buildItemDescriptors()
    const { offsets, sizes } = this._measureBoxItems(descriptors)
    const target = computePageSnapTarget({
      scrollValue,
      upper,
      pageSize,
      itemOffsets: offsets,
      itemSizes: sizes,
      direction,
      epsilon: 1,
      isRtl: this._isHorizontalRtl(),
    })

    adjustment.remove_transition?.('value')
    adjustment.ease(target, {
      duration: 240,
      mode: Clutter.AnimationMode.EASE_OUT_EXPO,
      onComplete: () => this._schedulePageSnapRefresh(),
    })
  }

  _applyOverflowLayout() {
    if (this._destroyed || !this._box || !this._container) return
    const availableSize =
      this.dtpPanel._taskbarAvailableVarSize > 0
        ? this.dtpPanel._taskbarAvailableVarSize
        : this._container._lastAvailVarSize || 0
    // A temporarily unallocated panel cannot consume a pending redisplay.
    if (availableSize <= 0) return
    this._overflowDirty = false
    this._lastLayoutAvail = availableSize
    this._stableAvail = null

    const descriptors = this._buildItemDescriptors()
    this._syncNotifSubscriptions(descriptors)

    const mode = this._getOverflowMode()
    const dividerEnabled = Boolean(this._dividerEnabled)
    const dividerWidth = dividerEnabled ? PINNED_DIVIDER_SIZE : 0

    if (mode === OverflowMode.NONE) {
      this._clearSqueezeState(true)
      descriptors.forEach((d) => {
        if (!d.itemContainer.visible) d.itemContainer.visible = true
      })
      this._hideStackPills()
      this._prevChevronBtn.visible = false
      this._nextChevronBtn.visible = false
      this._railActor.visible = false
      const divId = dividerEnabled ? this._findDividerBefore(descriptors) : null
      this._applyDividerTarget(descriptors, divId !== null, divId)
      this._maybeUpdateScrollviewFade()
      if (this.overflowFan?.opened) this.overflowFan.close(false)
      return
    }

    if (mode === OverflowMode.STACKED_FAN) {
      this._clearSqueezeState(true)
      this._prevChevronBtn.visible = false
      this._nextChevronBtn.visible = false
      this._railActor.visible = false
      const part = this._applyStackedFanPartition(
        descriptors,
        availableSize,
        this._getBaseSlotSize(),
        dividerWidth,
      )
      // window titles change item widths, which only a new layout picks up
      if (this.isGroupApps || this.dtpPanel.geom.vertical)
        this._stableAvail = part.stable
      this._maybeUpdateScrollviewFade()
      return
    }

    if (mode === OverflowMode.PAGE_SNAP) {
      this._clearSqueezeState(true)
      descriptors.forEach((d) => {
        if (!d.itemContainer.visible) d.itemContainer.visible = true
      })
      this._hideStackPills()
      const divId = dividerEnabled ? this._findDividerBefore(descriptors) : null
      this._applyDividerTarget(descriptors, divId !== null, divId)
      this._updatePageSnapState(descriptors)
      return
    }

    if (mode === OverflowMode.ELASTIC_SQUEEZE) {
      this._prevChevronBtn.visible = false
      this._nextChevronBtn.visible = false
      this._railActor.visible = false

      const baseIconSize = this._getBaseIconSize()
      const basePadding = AppIcons.getIconPadding(this.dtpPanel)
      const baseMargin = SETTINGS.get_int('appicon-margin')
      const minIconSize = SETTINGS.get_int(
        'taskbar-overflow-squeeze-min-icon-size',
      )
      const hasDivider =
        dividerEnabled &&
        descriptors.some((d) => d.isPinned) &&
        descriptors.some((d) => !d.isPinned && d.isRunning)

      let extraItemSize = 0
      const vertical = this.dtpPanel.geom.vertical
      if (!this.isGroupApps && !vertical && descriptors.length > 0) {
        const totalCurrentW =
          descriptors.reduce((sum, d) => sum + d.width, 0) +
          (hasDivider ? dividerWidth : 0)
        const nextFull = this.fullScrollView
          ? totalCurrentW > availableSize - 4
            ? 1
            : 0
          : totalCurrentW > availableSize
            ? 1
            : 0
        if (this.fullScrollView !== nextFull) {
          this.fullScrollView = nextFull
          this._getAppIcons().forEach((a) => a.updateTitleStyle?.())
        }
        const curSlot =
          (this._squeezeState?.iconSize ?? baseIconSize) +
          2 * (this._squeezeState?.padding ?? basePadding) +
          2 * (this._squeezeState?.margin ?? baseMargin)
        let sumExtra = 0
        let measured = 0
        for (const d of descriptors) {
          if (d.itemContainer.visible) {
            let [, natW] = d.itemContainer[this.dtpPanel.sizeFunc](-1)
            if (d.itemContainer.has_style_class_name('dtp-running-group-start')) {
              natW = Math.max(0, natW - dividerWidth)
            }
            if (Number.isFinite(natW) && natW > curSlot) {
              sumExtra += natW - curSlot
            }
            measured++
          }
        }
        if (measured > 0) {
          extraItemSize = Math.round(sumExtra / measured)
        }
      }

      const squeeze = computeElasticSqueeze({
        availableSize,
        itemCount: descriptors.length,
        baseIconSize,
        basePadding,
        baseMargin,
        minIconSize,
        minPadding: 2,
        minMargin: 0,
        dividerSize: hasDivider ? dividerWidth : 0,
        prevStage: this._squeezeState?.stage ?? 0,
        prevMargin: this._squeezeState?.margin ?? null,
        prevPadding: this._squeezeState?.padding ?? null,
        prevIconSize: this._squeezeState?.iconSize ?? null,
        extraItemSize,
        hysteresisPx: 4,
      })
      this._squeezeState = squeeze

      if (
        this._appliedSqueezePad !== squeeze.padding ||
        this._appliedSqueezeMargin !== squeeze.margin
      ) {
        this._appliedSqueezePad = squeeze.padding
        this._appliedSqueezeMargin = squeeze.margin
        this._getAppIcons().forEach((a) => a._setAppIconPadding())
      }

      this._adjustIconSize()

      if (squeeze.needsFallback) {
        const fanDescriptors = descriptors.map((d) => ({
          ...d,
          width:
            !this.isGroupApps && !vertical
              ? Math.min(d.width, squeeze.slotSize)
              : squeeze.slotSize,
        }))
        this._applyStackedFanPartition(
          fanDescriptors,
          availableSize,
          squeeze.slotSize,
          dividerWidth,
        )
      } else {
        descriptors.forEach((d) => {
          if (!d.itemContainer.visible) d.itemContainer.visible = true
        })
        this._hideStackPills()
        const divId = dividerEnabled ? this._findDividerBefore(descriptors) : null
        this._applyDividerTarget(descriptors, divId !== null, divId)
      }
      this._maybeUpdateScrollviewFade()
    }
  }

}

export const TaskbarItemContainer = GObject.registerClass(
  {},
  class TaskbarItemContainer extends Dash.DashItemContainer {
    _init() {
      super._init()
      this.x_expand = this.y_expand = false
      this._isDestroyed = false
      this.connect('destroy', () => {
        this._isDestroyed = true
        if (this._raisedClone) {
          const clone = this._raisedClone
          const container = this._raisedCloneContainer
          delete this._raisedClone
          delete this._raisedCloneContainer
          try {
            Utils.stopAnimations(clone)
            if (clone.source && _isSafeActor(clone.source))
              clone.source.opacity = 255
            if (_isSafeActor(clone)) clone.destroy()
          } catch (_) {}
          try {
            if (container && _isSafeActor(container)) container.destroy()
          } catch (_) {}
        }
      })
    }

    // DashItemContainer destroys the child from a 'destroy' handler that runs
    // before ours. With the pointer on that child, its leave-event animates the
    // items, this one included, and a transition added while 'destroy' is being
    // emitted keeps handler ids that dispose removes ("no handler with id").
    setChild(actor) {
      super.setChild(actor)
      this._childDestroyed = false
      actor.connect('destroy', () => (this._childDestroyed = true))
    }

    vfunc_allocate(box) {
      if (this.child == null) {
        this.set_allocation(box)
        return
      }

      Utils.sanitizeBox(box, 'taskbar-item')
      this.set_allocation(box)

      let availWidth = box.x2 - box.x1
      let availHeight = box.y2 - box.y1
      let [, , natChildWidth, natChildHeight] = this.child.get_preferred_size()
      let [childScaleX, childScaleY] = this.child.get_scale()

      let childWidth = Math.min(natChildWidth * childScaleX, availWidth)
      let childHeight = Math.min(natChildHeight * childScaleY, availHeight)
      let childBox = new Clutter.ActorBox()

      childBox.x1 = (availWidth - childWidth) / 2
      childBox.y1 = (availHeight - childHeight) / 2
      childBox.x2 = childBox.x1 + childWidth
      childBox.y2 = childBox.y1 + childHeight

      Utils.sanitizeBox(childBox, 'taskbar-item-child')
      this.child.allocate(childBox)
    }

    // In case appIcon is removed from the taskbar while it is hovered,
    // restore opacity before dashItemContainer.animateOutAndDestroy does the destroy animation.
    animateOutAndDestroy() {
      if (this._raisedClone && this._raisedClone.source) {
        this._raisedClone.source.opacity = 255
        this._raisedClone.destroy()
      }

      super.animateOutAndDestroy()
    }

    // For ItemShowLabel
    _getIconAnimationOffset() {
      if (!SETTINGS.get_boolean('animate-appicon-hover')) return 0

      let travel = iconAnimationSettings.travel
      let zoom =
        this._dtpTaskbar?.getEffectiveHoverZoom?.() ?? iconAnimationSettings.zoom
      return (
        this._dtpPanel.geom.innerSize * Math.max(0, travel + (zoom - 1) / 2)
      )
    }

    _updateCloneContainerPosition(cloneContainer) {
      if (!_isSafeActor(this) || !_isSafeActor(cloneContainer)) return
      let [stageX, stageY] = this.get_transformed_position()

      cloneContainer.set_position(
        stageX - this._dtpPanel.panelBox.translation_x - this.translation_x,
        stageY - this._dtpPanel.panelBox.translation_y - this.translation_y,
      )
    }

    _createRaisedClone() {
      // A disposed actor throws on get_transformed_size(); degrade to a zero-size
    // clone instead of crashing the zoom animation.
    let width = 0, height = 0
    try { const sz = this.get_transformed_size(); width = sz[0]; height = sz[1] } catch (_) {}

      // "clone" of this child (appIcon actor)
      let cloneButton = this.child._delegate.getCloneButton()

      // "clone" of this (taskbarItemContainer)
      let cloneContainer = new St.Bin({
        child: cloneButton,
        width: width,
        height: height,
        reactive: false,
      })

      this._updateCloneContainerPosition(cloneContainer)

      // For the stretch animation
      let boundProperty = this._dtpPanel.geom.vertical
        ? 'translation_y'
        : 'translation_x'
      this.bind_property(
        boundProperty,
        cloneContainer,
        boundProperty,
        GObject.BindingFlags.SYNC_CREATE,
      )

      // The clone follows its source when the taskbar is scrolled.
      let taskbarScrollView = this.get_parent().get_parent()
      let adjustment = this._dtpPanel.geom.vertical
        ? taskbarScrollView.get_vadjustment()
        : taskbarScrollView.get_hadjustment()
      let adjustmentChangedId = adjustment.connect('notify::value', () =>
        this._updateCloneContainerPosition(cloneContainer),
      )

      // And when the icon moves inside the taskbar (added, removed, reordered
      // neighbours). The taskbar moving as a whole is watched by Taskbar.
      const itemAllocationChangedId = this.connect('notify::allocation', () =>
        this._dtpTaskbar?._scheduleCloneSync(),
      )

      // The clone itself
      this._raisedClone = cloneButton.child
      this._raisedCloneContainer = cloneContainer
      _watchDestroy(cloneContainer)
      _watchDestroy(taskbarScrollView)
      this._raisedClone.connect('destroy', () => {
        // the scrollview or the item may already be disposed (taskbar teardown),
        // and then their handler ids are gone too. A scrollview disposes its
        // adjustments, and GJS logs a call on one instead of throwing
        try {
          if (_isSafeActor(taskbarScrollView))
            adjustment.disconnect(adjustmentChangedId)
        } catch (_) {}
        try {
          if (this._isDestroyed !== true) this.disconnect(itemAllocationChangedId)
        } catch (_) {}
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
          if (_isSafeActor(cloneContainer)) cloneContainer.destroy()
          return GLib.SOURCE_REMOVE
        })
        delete this._raisedClone
        delete this._raisedCloneContainer
      })

      if (this._raisedClone && this._raisedClone.source) this._raisedClone.source.opacity = 0
      Main.uiGroup.add_child(cloneContainer)
    }

    // Put the raised clone back over its icon. True when it had to move.
    _syncRaisedClone() {
      const container = this._raisedCloneContainer
      if (!container || !_isSafeActor(container)) return false
      const [x, y] = container.get_position()
      this._updateCloneContainerPosition(container)
      const [newX, newY] = container.get_position()
      return Math.abs(newX - x) > 0.5 || Math.abs(newY - y) > 0.5
    }

    // Animate the clone.
    // AppIcon actors cannot go outside the taskbar so the animation is done with a clone.
    // If level is zero, the clone is dropped and destroyed.
    raise(level, itemIndex, itemCount, cachedTaskbarPos) {
      if (this._raisedClone) Utils.stopAnimations(this._raisedClone)
      else if (level) this._createRaisedClone()
      else return

      let panelPosition = this._dtpPanel.geom.position
      let taskbarPosition = cachedTaskbarPos
      if (!taskbarPosition) {
        let panelElementPositions = PanelSettings.getPanelElementPositions(
          SETTINGS,
          this._dtpPanel.monitor.index,
        )
        taskbarPosition = panelElementPositions.filter(
          (pos) => pos.element == 'taskbar',
        )[0].position
      }

      let vertical =
        panelPosition == St.Side.LEFT || panelPosition == St.Side.RIGHT
      let translationDirection =
        panelPosition == St.Side.TOP || panelPosition == St.Side.LEFT ? 1 : -1
      let rotationDirection
      if (panelPosition == St.Side.LEFT || taskbarPosition == Pos.STACKED_TL)
        rotationDirection = -1
      else if (
        panelPosition == St.Side.RIGHT ||
        taskbarPosition == Pos.STACKED_BR
      )
        rotationDirection = 1
      else if (itemIndex !== undefined && itemCount !== undefined) {
        rotationDirection =
          itemCount > 1
            ? (itemIndex - (itemCount - 1) / 2) / ((itemCount - 1) / 2)
            : 0
      } else {
        // a lone icon has no neighbours to fan out from; 0/0 would give NaN rotation
        let items = this.get_parent().get_children()
        let index = items.indexOf(this)
        rotationDirection =
          items.length > 1
            ? (index - (items.length - 1) / 2) / ((items.length - 1) / 2)
            : 0
      }

      let duration = iconAnimationSettings.duration / 1000
      let rotation = iconAnimationSettings.rotation
      let travel = iconAnimationSettings.travel
      let zoom =
        this._dtpTaskbar?.getEffectiveHoverZoom?.() ?? iconAnimationSettings.zoom

      // level is about 1 for the icon that is hovered, less for others.
      // time depends on the translation to do.
      // The clone's source actor can already be gone (or disposed) while the
      // zoom animation is still scheduled; measure defensively.
      const _cloneSrc = this._raisedClone && this._raisedClone.source
      let width = 0, height = 0
      try { const sz = _cloneSrc.get_transformed_size(); width = sz[0]; height = sz[1] } catch (_) {}
      let translationMax =
        (vertical ? width : height) * (travel + (zoom - 1) / 2)
      let translationEnd = translationMax * level
      let translationDone = vertical
        ? this._raisedClone.translation_x
        : this._raisedClone.translation_y
      let translationTodo =
        Math.sign(travel) * Math.abs(translationEnd - translationDone)
      let scale = 1 + (zoom - 1) * level
      let rotationAngleZ = rotationDirection * rotation * level
      // translationMax is 0 when the source has no size (gone or not yet allocated)
      let time = translationMax
        ? Math.abs((duration * translationTodo) / translationMax)
        : 0

      let options = {
        scale_x: scale,
        scale_y: scale,
        rotation_angle_z: rotationAngleZ,
        time: time,
        transition: 'easeOutQuad',
        onComplete: () => {
          if (!level && !this._isDestroyed && this._raisedClone && this._raisedClone.source) {
            this._raisedClone.source.opacity = 255
            this._raisedClone.destroy()
            delete this._raisedClone
          }
        },
      }
      options[vertical ? 'translation_x' : 'translation_y'] =
        translationDirection * translationEnd

      Utils.animate(this._raisedClone, options)
    }

    // Animate this and cloneContainer, since cloneContainer translation is bound to this.
    stretch(translation) {
      if (this._childDestroyed) return

      let duration = iconAnimationSettings.duration / 1000
      let zoom =
        this._dtpTaskbar?.getEffectiveHoverZoom?.() ?? iconAnimationSettings.zoom
      let animatedProperty = this._dtpPanel.geom.vertical
        ? 'translation_y'
        : 'translation_x'
      let isShowing = this.opacity != 255 || this.child.opacity != 255

      if (isShowing) {
        // Do no stop the animation initiated in DashItemContainer.show.
        this[animatedProperty] = zoom * translation
      } else {
        let options = {
          time: duration,
          transition: 'easeOutQuad',
        }
        options[animatedProperty] = zoom * translation

        Utils.stopAnimations(this)
        Utils.animate(this, options)
      }
    }
  },
)

const DragPlaceholderItem = GObject.registerClass(
  {},
  class DragPlaceholderItem extends St.Widget {
    _init(appIcon, iconSize, isVertical) {
      super._init({
        style: AppIcons.getIconContainerStyle(isVertical),
        layout_manager: new Clutter.BinLayout(),
      })

      this.child = { _delegate: appIcon }

      this._clone = new Clutter.Clone({
        source: appIcon.icon._iconBin,
        width: iconSize,
        height: iconSize,
      })

      this.add_child(this._clone)
    }

    destroy() {
      this._clone.destroy()
      super.destroy()
    }
  },
)

export function getAppStableSequence(app, monitor) {
  let windows = AppIcons.getInterestingWindows(app, monitor)

  return windows.reduce((prevWindow, window) => {
    return Math.min(prevWindow, getWindowStableSequence(window))
  }, Infinity)
}

export function sortWindowsCompareFunction(windowA, windowB) {
  return getWindowStableSequence(windowA) - getWindowStableSequence(windowB)
}

export function getWindowStableSequence(window) {
  return '_dtpPosition' in window
    ? window._dtpPosition
    : window.get_stable_sequence()
}
