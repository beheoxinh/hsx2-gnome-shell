/*
 * Curved Fan Tree overlay shared by STACKED_FAN, PAGE_SNAP, and ELASTIC_SQUEEZE fallback.
 */

import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import GObject from 'gi://GObject'
import Pango from 'gi://Pango'
import St from 'gi://St'

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js'
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js'

import * as AppIcons from './appIcons.js'
import * as Utils from './utils.js'
import { SETTINGS } from './extension.js'
import {
  classifyFanPress,
  computeCurvedFanLayout,
  computeFanSizeMetrics,
} from './taskbarOverflowLogic.js'

const OPEN_ANIMATION_MS = 240
const CLOSE_ANIMATION_MS = 150
const SCROLL_ANIMATION_MS = 160
const HOVER_BRIDGE_GRACE_MS = 220

function _sideToPosition(side) {
  switch (side) {
    case St.Side.TOP:
      return 'TOP'
    case St.Side.LEFT:
      return 'LEFT'
    case St.Side.RIGHT:
      return 'RIGHT'
    default:
      return 'BOTTOM'
  }
}

function _isDescendantOf(actor, ancestor) {
  let cur = actor
  while (cur) {
    if (cur === ancestor) return true
    cur = cur.get_parent?.() ?? null
  }
  return false
}

function _isSafeActor(actor) {
  if (!actor) return false
  try {
    if (actor._isDestroyed === true || actor._destroyed === true) return false
    return true
  } catch (_) {
    return false
  }
}

function _watchDestroy(actor) {
  if (!actor || actor._isFanDestroyWatched) return
  try {
    actor._isFanDestroyWatched = true
    if (actor._isDestroyed !== true) actor._isDestroyed = false
    actor.connect('destroy', () => {
      actor._isDestroyed = true
    })
  } catch (_) {}
}

export const OverflowFanOverlay = GObject.registerClass(
  {
    Signals: { 'open-state-changed': {} },
  },
  class OverflowFanOverlay extends St.Widget {
    _init(panel) {
      super._init({
        name: 'dashtopanelOverflowFan',
        layout_manager: new Clutter.FixedLayout(),
        visible: false,
        reactive: false,
      })

      this._panel = panel
      this.opened = false
      this._destroyed = false
      this._closing = false
      this._items = []
      this._pendingItems = null
      this._itemsFingerprint = ''
      this._rows = []
      this._moreButton = null
      this._scrollOffset = 0
      this._anchorX = 0
      this._anchorY = 0
      this._triggerActor = null
      this._triggerSide = 'END'
      this._maxVisible = 10
      this._fanIconSize = 32
      this._lastDirY = -1
      this._lastLabelSide = 'LEFT'
      this._openedByHover = false
      this._openTimerId = 0
      this._closeGraceId = 0
      this._fanScrollAcc = 0
      this._fanScrollLastMs = 0
      this._fanScrollLastStepMs = 0
      this._stageCaptureId = 0
      this._activeMenu = null
      this._activeMenuOpenId = 0
      this._activeMenuSourceDestroyId = 0
      this._activeMenuSource = null
      this._activeMenuRow = null
      this._pendingMenuDestroyIds = new Map()

      this._itemsLayer = new St.Widget({
        name: 'dashtopanelOverflowFanLayer',
        layout_manager: new Clutter.FixedLayout(),
        reactive: false,
        track_hover: false,
      })
      this.add_child(this._itemsLayer)

      this._menuManager = new PopupMenu.PopupMenuManager(this)
      this._signalsHandler = new Utils.GlobalSignalsHandler()
    }

    enable() {
      if (this._destroyed) return
      Utils.addChrome(this, { affectsInputRegion: false })

      this._signalsHandler.add(
        [
          Main.overview,
          'showing',
          () => {
            if (this.opened || this._closing) this.close(true)
          },
        ],
        [
          Utils.DisplayWrapper.getScreen(),
          'in-fullscreen-changed',
          () => {
            const focusWin = global.display.focus_window
            if (
              focusWin &&
              focusWin.is_fullscreen() &&
              focusWin.get_monitor() === this._panel.monitor.index
            ) {
              if (this.opened || this._closing) this.close(true)
            }
          },
        ],
        [
          SETTINGS,
          'changed::hidden-apps',
          () => {
            if (this.opened || this._closing) this.close(false)
          },
        ],
        [
          SETTINGS,
          'changed::taskbar-overflow-fan-icon-size',
          () => {
            if (this.opened && !this._destroyed && !this._closing) {
              this.updateItems(this._items)
            }
          },
        ],
      )
    }

    disable() {
      this._clearTimers()
      this._disconnectStageCapture()
      this._closeActiveMenu(false)
      this._flushPendingMenuDestroys()
      this.close(true)

      if (this._signalsHandler) {
        this._signalsHandler.destroy()
      }

      this._clearRows()

      try {
        Main.layoutManager.removeChrome(this)
      } catch (_) {}
    }

    destroy() {
      if (this._destroyed) return
      this._destroyed = true
      this.disable()
      super.destroy()
    }

    _clearTimers() {
      if (this._openTimerId) {
        GLib.source_remove(this._openTimerId)
        this._openTimerId = 0
      }
      if (this._closeGraceId) {
        GLib.source_remove(this._closeGraceId)
        this._closeGraceId = 0
      }
    }

    cancelOpen() {
      if (this._openTimerId) {
        GLib.source_remove(this._openTimerId)
        this._openTimerId = 0
      }
    }

    cancelClose() {
      if (this._closeGraceId) {
        GLib.source_remove(this._closeGraceId)
        this._closeGraceId = 0
      }
    }

    requestOpen(params, delayMs = 180) {
      if (this._destroyed) return
      this.cancelClose()
      this.cancelOpen()
      if (this.opened && this._triggerActor === params?.anchorActor) {
        this.updateItems(params.items)
        return
      }
      this._openTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
        this._openTimerId = 0
        if (!this._destroyed) {
          this.open({ openedByHover: true, ...params })
        }
        return GLib.SOURCE_REMOVE
      })
    }

    promoteFromHover() {
      this._openedByHover = false
      this.cancelClose()
    }

    scheduleClose(delayMs = HOVER_BRIDGE_GRACE_MS) {
      if (this._destroyed || !this.opened) return
      if (this._activeMenu) return
      this.cancelClose()
      this._closeGraceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
        this._closeGraceId = 0
        if (this._destroyed || !this.opened || this._activeMenu) {
          return GLib.SOURCE_REMOVE
        }
        if (this._isPointerInsideFanOrTrigger()) {
          return GLib.SOURCE_REMOVE
        }
        this.close(false)
        return GLib.SOURCE_REMOVE
      })
    }

    _isPointerInsideFanOrTrigger() {
      if (this._activeMenu?.isOpen) return true
      if (this._triggerActor && _isSafeActor(this._triggerActor) && this._triggerActor.hover) {
        return true
      }
      if (this._rows.some((r) => _isSafeActor(r) && r.hover)) return true
      if (this._moreButton && _isSafeActor(this._moreButton) && this._moreButton.hover) {
        return true
      }

      try {
        const [px, py] = global.get_pointer()
        const checkActor = (actor) => {
          if (!_isSafeActor(actor) || !actor.visible) return false
          const [ax, ay] = actor.get_transformed_position()
          const [aw, ah] = actor.get_transformed_size()
          return px >= ax && px <= ax + aw && py >= ay && py <= ay + ah
        }
        if (checkActor(this._triggerActor)) return true
        if (this._rows.some((r) => checkActor(r))) return true
        if (checkActor(this._moreButton)) return true

        // Hover-bridge corridor between trigger actor and Row 0 so slow pointer
        // transit from the taskbar pill to the first fan row never drops the fan.
        const firstRow = this._rows[0]
        if (
          _isSafeActor(this._triggerActor) &&
          this._triggerActor.visible &&
          _isSafeActor(firstRow) &&
          firstRow.visible
        ) {
          const [tx, ty] = this._triggerActor.get_transformed_position()
          const [tw, th] = this._triggerActor.get_transformed_size()
          const targetBox =
            firstRow._iconBox && _isSafeActor(firstRow._iconBox)
              ? firstRow._iconBox
              : firstRow
          const [ix, iy] = targetBox.get_transformed_position()
          const [iw, ih] = targetBox.get_transformed_size()
          const panelPos = _sideToPosition(this._panel.geom.position)
          const isVert = panelPos === 'LEFT' || panelPos === 'RIGHT'
          const bx1 = isVert ? Math.min(tx, ix) : Math.min(tx, ix) - 10
          const bx2 = isVert ? Math.max(tx + tw, ix + iw) : Math.max(tx + tw, ix + iw) + 10
          const by1 = isVert ? Math.min(ty, iy) - 10 : Math.min(ty, iy)
          const by2 = isVert ? Math.max(ty + th, iy + ih) + 10 : Math.max(ty + th, iy + ih)
          if (px >= bx1 && px <= bx2 && py >= by1 && py <= by2) return true
        }
      } catch (_) {}

      return false
    }

    _installStageCapture() {
      if (this._stageCaptureId) return
      this._stageCaptureId = global.stage.connect(
        'captured-event',
        (_stage, event) => this._onStageCapturedEvent(event),
      )
    }

    _disconnectStageCapture() {
      if (this._stageCaptureId) {
        try {
          global.stage.disconnect(this._stageCaptureId)
        } catch (_) {}
        this._stageCaptureId = 0
      }
    }

    _getFocusableButtons() {
      const list = [...this._rows]
      if (this._moreButton && _isSafeActor(this._moreButton)) {
        list.push(this._moreButton)
      }
      return list.filter((b) => _isSafeActor(b) && b.visible)
    }

    _cancelRowTouchTimer(row) {
      if (row?._touchMenuTimerId) {
        try {
          GLib.source_remove(row._touchMenuTimerId)
        } catch (_) {}
        row._touchMenuTimerId = 0
      }
    }

    _onStageCapturedEvent(event) {
      if (!this.opened || this._destroyed) return Clutter.EVENT_PROPAGATE

      const type = event.type()
      if (type === Clutter.EventType.KEY_PRESS) {
        const sym = event.get_key_symbol()
        if (sym === Clutter.KEY_Escape) {
          if (this._activeMenu) {
            this._closeActiveMenu(true)
            return Clutter.EVENT_STOP
          }
          const shouldStop =
            !this._openedByHover || this._isPointerInsideFanOrTrigger()
          this.close(false)
          return shouldStop ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE
        }

        if (!this._activeMenu && Main.modalCount === 0) {
          if (sym === Clutter.KEY_Up || sym === Clutter.KEY_Down) {
            const buttons = this._getFocusableButtons()
            if (buttons.length > 0) {
              const focusIdx = buttons.findIndex((b) => b.has_key_focus?.())
              const hoverIdx =
                focusIdx !== -1
                  ? focusIdx
                  : buttons.findIndex((b) => b.hover)
              if (
                this._openedByHover &&
                focusIdx === -1 &&
                hoverIdx === -1 &&
                !this._isPointerInsideFanOrTrigger()
              ) {
                return Clutter.EVENT_PROPAGATE
              }
              const isUp = sym === Clutter.KEY_Up
              const dir =
                this._lastDirY < 0 ? (isUp ? 1 : -1) : isUp ? -1 : 1
              const nextIdx =
                hoverIdx === -1
                  ? dir > 0
                    ? 0
                    : buttons.length - 1
                  : (hoverIdx + dir + buttons.length) % buttons.length
              this.cancelClose()
              buttons[nextIdx].grab_key_focus()
              return Clutter.EVENT_STOP
            }
          } else if (
            sym === Clutter.KEY_Return ||
            sym === Clutter.KEY_KP_Enter ||
            sym === Clutter.KEY_space
          ) {
            const focused = this._getFocusableButtons().find((b) =>
              b.has_key_focus?.(),
            )
            if (focused) {
              if (focused === this._moreButton) {
                focused._activateMorePage?.()
              } else if (focused._item) {
                this._activateItem(focused._item, 1, event.get_state())
              }
              return Clutter.EVENT_STOP
            }
          } else if (
            sym === Clutter.KEY_Menu ||
            (sym === Clutter.KEY_F10 &&
              Boolean(event.get_state() & Clutter.ModifierType.SHIFT_MASK))
          ) {
            const targetRow =
              this._rows.find((r) => _isSafeActor(r) && r.has_key_focus?.()) ||
              this._rows.find((r) => _isSafeActor(r) && r.hover)
            if (targetRow && targetRow._item) {
              this._openSecondaryMenu(targetRow, targetRow._item)
              return Clutter.EVENT_STOP
            }
          }
        }
        return Clutter.EVENT_PROPAGATE
      }

      if (
        type === Clutter.EventType.BUTTON_PRESS ||
        type === Clutter.EventType.TOUCH_BEGIN
      ) {
        const target = global.stage.get_event_actor(event)
        const pressKind = classifyFanPress({
          target,
          rows: this._rows.filter(_isSafeActor),
          moreButton: _isSafeActor(this._moreButton) ? this._moreButton : null,
          triggerActor: _isSafeActor(this._triggerActor)
            ? this._triggerActor
            : null,
          menuActor: _isSafeActor(this._activeMenu?.actor)
            ? this._activeMenu.actor
            : null,
          modalGroup: Main.layoutManager?.modalDialogGroup ?? null,
          isDescendantOf: _isDescendantOf,
        })
        if (pressKind !== 'outside') {
          return Clutter.EVENT_PROPAGATE
        }
        this._closeActiveMenu(true)
        this.close(false)
      }

      return Clutter.EVENT_PROPAGATE
    }

    open({
      items = [],
      anchorActor = null,
      anchorX = null,
      anchorY = null,
      triggerSide = 'END',
      maxVisible = null,
      openedByHover = false,
    } = {}) {
      if (this._destroyed || !items || items.length === 0) return
      if (!anchorActor || !anchorActor.visible || !_isSafeActor(anchorActor)) {
        return
      }
      _watchDestroy(anchorActor)
      this.cancelOpen()
      this.cancelClose()

      if (this._closing) {
        this._closing = false
        this._clearRows()
      }

      this._items = items
      this._pendingItems = null
      this._triggerActor = anchorActor
      this._triggerSide = triggerSide || 'END'
      this._openedByHover = Boolean(openedByHover)
      this._scrollOffset = 0
      this._fanScrollAcc = 0
      this._fanScrollLastMs = 0
      this._fanScrollLastStepMs = 0
      this._maxVisible =
        maxVisible ?? SETTINGS.get_int('taskbar-overflow-fan-max-items')
      this._fanIconSize = SETTINGS.get_int('taskbar-overflow-fan-icon-size')

      if (anchorX != null && anchorY != null) {
        this._anchorX = anchorX
        this._anchorY = anchorY
      } else {
        try {
          const [ax, ay] = anchorActor.get_transformed_position()
          const [aw, ah] = anchorActor.get_transformed_size()
          this._anchorX = ax + aw * 0.5
          this._anchorY = ay + ah * 0.5
        } catch (_) {
          const mon = this._panel.monitor
          this._anchorX = mon.x + mon.width * 0.5
          this._anchorY = mon.y + mon.height - 24
        }
      }

      const mon = this._panel.monitor
      this.set_position(mon.x, mon.y)
      this.set_size(mon.width, mon.height)
      this._itemsLayer.set_position(0, 0)
      this._itemsLayer.set_size(mon.width, mon.height)

      this._clearRows()
      this.show()

      this.opened = true
      this._installStageCapture()
      try {
        this._renderLayout({ animateOpen: true, animateScroll: false })
        this._itemsFingerprint = this._computeItemsFingerprint(
          items,
          this._maxVisible,
          this._fanIconSize,
        )
      } catch (e) {
        this.opened = false
        this._itemsFingerprint = ''
        this._disconnectStageCapture()
        this._clearRows()
        this.hide()
        logError(e, 'DTP overflowFan:open')
        return
      }
      this.emit('open-state-changed')
    }

    _computeItemsFingerprint(items, maxVisible, iconSize = this._fanIconSize) {
      if (!Array.isArray(items) || items.length === 0) return ''
      const parts = items.map((item) => {
        const id = item.window
          ? `${item.app?.get_id?.() || ''}:${item.window.get_id?.() || ''}`
          : item.app?.get_id?.() || ''
        const label =
          item.label || item.window?.get_title?.() || item.app?.get_name?.() || ''
        const notif = item.notifState
        const notifCount = notif
          ? Number.isFinite(notif.total) && notif.total > 0
            ? notif.total
            : notif.count || 0
          : 0
        const urgent =
          notif && (notif.urgent || notif.trayUrgent || notif.unityUrgent)
            ? 1
            : 0
        return `${id}|${label}|${item.isRunning ? 1 : 0}|${item.isFocused ? 1 : 0}|${notifCount}|${urgent}`
      })
      return `${maxVisible}:${iconSize}::${parts.join(';;')}`
    }

    updateItems(items) {
      if (!this.opened || this._destroyed) return
      if (this._activeMenu) {
        this._pendingItems = items
        if (!Array.isArray(this._pendingItems)) this._pendingItems = []
        return
      }
      if (!items || items.length === 0) {
        this.close(false)
        return
      }

      let anchorMoved = false
      if (
        this._triggerActor &&
        _isSafeActor(this._triggerActor) &&
        this._triggerActor.visible
      ) {
        try {
          const [ax, ay] = this._triggerActor.get_transformed_position()
          const [aw, ah] = this._triggerActor.get_transformed_size()
          const nextX = ax + aw * 0.5
          const nextY = ay + ah * 0.5
          if (
            Math.abs(nextX - this._anchorX) > 1 ||
            Math.abs(nextY - this._anchorY) > 1
          ) {
            this._anchorX = nextX
            this._anchorY = nextY
            anchorMoved = true
          }
        } catch (_) {}
      }

      const nextMaxVisible = SETTINGS.get_int('taskbar-overflow-fan-max-items')
      const nextIconSize = SETTINGS.get_int('taskbar-overflow-fan-icon-size')
      const nextFp = this._computeItemsFingerprint(
        items,
        nextMaxVisible,
        nextIconSize,
      )
      if (nextFp === this._itemsFingerprint && !anchorMoved) return
      this._maxVisible = nextMaxVisible
      this._fanIconSize = nextIconSize
      this._itemsFingerprint = nextFp
      this._items = items
      this._renderLayout({ animateOpen: false, animateScroll: false })
    }

    close(immediate = false) {
      this.cancelOpen()
      this.cancelClose()
      this._disconnectStageCapture()
      this._pendingItems = null
      this._closeActiveMenu(!immediate && !this._destroyed)
      this._itemsFingerprint = ''
      this._openedByHover = false
      this._fanScrollAcc = 0
      this._fanScrollLastMs = 0
      this._fanScrollLastStepMs = 0

      if (!this.opened && !this._closing) {
        this._triggerActor = null
        this._items = []
        this._clearRows()
        this.hide()
        return
      }

      const wasOpened = this.opened
      const wasClosing = this._closing
      this.opened = false
      if (wasOpened) this.emit('open-state-changed')

      if (immediate || this._destroyed || this._rows.length === 0) {
        this._closing = false
        this._triggerActor = null
        this._items = []
        this._clearRows()
        this.hide()
        if (wasClosing && !wasOpened) this.emit('open-state-changed')
        return
      }

      this._closing = true
      const mon = this._panel.monitor
      const localAnchorX = this._anchorX - mon.x
      const localAnchorY = this._anchorY - mon.y

      const actorsToClose = [...this._rows]
      if (this._moreButton) actorsToClose.push(this._moreButton)

      actorsToClose.forEach((actor, idx) => {
        Utils.stopAnimations(actor)
        const [, , w, h] = actor.get_preferred_size()
        const targetX = actor._targetX ?? actor.x
        const targetY = actor._targetY ?? actor.y
        const iconOffset = actor._iconCenterOffsetX ?? w * 0.5
        const collapseDx = Math.round(localAnchorX - iconOffset - targetX)
        const collapseDy = Math.round(localAnchorY - h * 0.5 - targetY)
        const isLast = idx === actorsToClose.length - 1
        actor.ease({
          translation_x: collapseDx,
          translation_y: collapseDy,
          opacity: 0,
          scale_x: 0.45,
          scale_y: 0.45,
          rotation_angle_z: 0,
          duration: CLOSE_ANIMATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          onComplete: () => {
            if (isLast && this._closing) {
              this._closing = false
              this._triggerActor = null
              this._items = []
              this._clearRows()
              this.hide()
              this.emit('open-state-changed')
            }
          },
        })
      })
    }

    _clearRows() {
      for (const row of this._rows) {
        try {
          this._cancelRowTouchTimer(row)
          if (_isSafeActor(row)) {
            Utils.stopAnimations(row)
            row._iconBox?._signalsHandler?.destroy()
            row._signalsHandler?.destroy()
            row.destroy()
          }
        } catch (_) {}
      }
      this._rows = []

      if (this._moreButton) {
        try {
          if (_isSafeActor(this._moreButton)) {
            Utils.stopAnimations(this._moreButton)
            this._moreButton.destroy()
          }
        } catch (_) {}
        this._moreButton = null
      }

      // Sweep any orphan child left on _itemsLayer so nothing can stay stuck at (0, 0)
      try {
        for (const child of this._itemsLayer.get_children()) {
          this._cancelRowTouchTimer(child)
          if (_isSafeActor(child)) {
            Utils.stopAnimations(child)
            child._iconBox?._signalsHandler?.destroy()
            child._signalsHandler?.destroy()
            child.destroy()
          }
        }
      } catch (_) {}
    }

    _getSizeMetrics() {
      const configured =
        this._fanIconSize ??
        SETTINGS.get_int('taskbar-overflow-fan-icon-size')
      return computeFanSizeMetrics(configured)
    }

    _computeCurrentLayout(metrics = this._getSizeMetrics()) {
      const mon = this._panel.monitor
      const panelPosition = _sideToPosition(this._panel.geom.position)
      return computeCurvedFanLayout({
        totalCount: this._items.length,
        scrollOffset: this._scrollOffset,
        maxVisible: this._maxVisible,
        anchorX: this._anchorX,
        anchorY: this._anchorY,
        monitorRect: {
          x: mon.x,
          y: mon.y,
          width: mon.width,
          height: mon.height,
        },
        panelPosition,
        triggerSide: this._triggerSide,
        itemHeight: metrics.rowHeight,
        itemWidth:
          metrics.labelMaxWidth + metrics.iconBoxSize + metrics.rowSpacing,
        maxCurvePx: metrics.curveSweepPx,
      })
    }

    _renderLayout({ animateOpen, animateScroll }) {
      const mon = this._panel.monitor
      const metrics = this._getSizeMetrics()
      const layout = this._computeCurrentLayout(metrics)
      this._scrollOffset = layout.clampedOffset
      this._lastDirY = layout.dirY
      this._lastLabelSide = layout.labelSide

      this._clearRows()

      const localAnchorX = this._anchorX - mon.x
      const localAnchorY = this._anchorY - mon.y

      layout.items.forEach((slotPos) => {
        const item = this._items[slotPos.index]
        if (!item) return

        const row = this._buildFanRow(item, layout.labelSide)
        _watchDestroy(row)
        this._itemsLayer.add_child(row)
        this._rows.push(row)

        try {
          row.ensure_style()
          row._content?.ensure_style()
          row._iconBox?.ensure_style()

          const [, , rowW, rowH] = row.get_preferred_size()
          const [, , contentW] = row._content.get_preferred_size()
          const [, , iconBoxW] = row._iconBox.get_preferred_size()
          const sidePad = Math.max(0, (rowW - contentW) * 0.5)
          const iconCenterOffsetX =
            layout.labelSide === 'LEFT'
              ? rowW - sidePad - iconBoxW * 0.5
              : sidePad + iconBoxW * 0.5

          const targetX = Math.max(
            8,
            Math.min(
              mon.width - rowW - 8,
              Math.round(slotPos.x - mon.x - iconCenterOffsetX),
            ),
          )
          const targetY = Math.max(
            8,
            Math.min(
              mon.height - rowH - 8,
              Math.round(slotPos.y - mon.y - rowH * 0.5),
            ),
          )

          row._targetX = targetX
          row._targetY = targetY
          row._targetH = rowH
          row._iconCenterOffsetX = iconCenterOffsetX
          row._baseScale = slotPos.scale
          row._baseAngle = slotPos.angleDeg

          row.set_pivot_point(iconCenterOffsetX / Math.max(1, rowW), 0.5)
          row.set_position(targetX, targetY)

          if (animateOpen) {
            const startX = Math.round(localAnchorX - iconCenterOffsetX)
            const startY = Math.round(localAnchorY - rowH * 0.5)
            row.translation_x = startX - targetX
            row.translation_y = startY - targetY
            row.opacity = 0
            row.set_scale(0.45, 0.45)
            row.rotation_angle_z = 0

            row.ease({
              translation_x: 0,
              translation_y: 0,
              scale_x: slotPos.scale,
              scale_y: slotPos.scale,
              rotation_angle_z: slotPos.angleDeg,
              duration: OPEN_ANIMATION_MS,
              delay: slotPos.staggerMs,
              mode: Clutter.AnimationMode.EASE_OUT_BACK,
            })
            row.ease({
              opacity: 255,
              duration: 140,
              delay: slotPos.staggerMs,
              mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            })
          } else if (animateScroll) {
            row.translation_x = 0
            row.translation_y = layout.curveSign >= 0 ? 10 : -10
            row.opacity = 200
            row.set_scale(slotPos.scale, slotPos.scale)
            row.rotation_angle_z = slotPos.angleDeg
            row.ease({
              translation_y: 0,
              opacity: 255,
              duration: SCROLL_ANIMATION_MS,
              mode: Clutter.AnimationMode.EASE_OUT_EXPO,
            })
          } else {
            row.translation_x = 0
            row.translation_y = 0
            row.opacity = 255
            row.set_scale(slotPos.scale, slotPos.scale)
            row.rotation_angle_z = slotPos.angleDeg
          }
        } catch (e) {
          logError(e, 'DTP overflowFan:_renderLayout row')
        }
      })

      if (layout.morePill) {
        const moreBtn = this._buildMorePill(layout)
        _watchDestroy(moreBtn)
        this._itemsLayer.add_child(moreBtn)
        this._moreButton = moreBtn

        try {
          moreBtn.ensure_style()
          moreBtn._content?.ensure_style()
          moreBtn._iconBox?.ensure_style()

          const [, , pillW, pillH] = moreBtn.get_preferred_size()
          const [, , contentW] = moreBtn._content.get_preferred_size()
          const [, , iconBoxW] = moreBtn._iconBox.get_preferred_size()
          const sidePad = Math.max(0, (pillW - contentW) * 0.5)
          const iconCenterOffsetX =
            layout.labelSide === 'LEFT'
              ? pillW - sidePad - iconBoxW * 0.5
              : sidePad + iconBoxW * 0.5

          const targetX = Math.max(
            8,
            Math.min(
              mon.width - pillW - 8,
              Math.round(layout.morePill.x - mon.x - iconCenterOffsetX),
            ),
          )
          const targetY = Math.max(
            8,
            Math.min(
              mon.height - pillH - 8,
              Math.round(layout.morePill.y - mon.y - pillH * 0.5),
            ),
          )

          moreBtn._targetX = targetX
          moreBtn._targetY = targetY
          moreBtn._targetH = pillH
          moreBtn._iconCenterOffsetX = iconCenterOffsetX

          moreBtn.set_pivot_point(iconCenterOffsetX / Math.max(1, pillW), 0.5)
          moreBtn.set_position(targetX, targetY)

          if (animateOpen) {
            const startX = Math.round(localAnchorX - iconCenterOffsetX)
            const startY = Math.round(localAnchorY - pillH * 0.5)
            moreBtn.translation_x = startX - targetX
            moreBtn.translation_y = startY - targetY
            moreBtn.opacity = 0
            moreBtn.set_scale(0.5, 0.5)
            moreBtn.rotation_angle_z = 0

            moreBtn.ease({
              translation_x: 0,
              translation_y: 0,
              scale_x: 1,
              scale_y: 1,
              rotation_angle_z: layout.morePill.angleDeg,
              duration: OPEN_ANIMATION_MS,
              delay: layout.items.length * 22,
              mode: Clutter.AnimationMode.EASE_OUT_BACK,
            })
            moreBtn.ease({
              opacity: 255,
              duration: 140,
              delay: layout.items.length * 22,
              mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            })
          } else {
            moreBtn.translation_x = 0
            moreBtn.translation_y = 0
            moreBtn.opacity = 255
            moreBtn.set_scale(1, 1)
            moreBtn.rotation_angle_z = layout.morePill.angleDeg
          }
        } catch (e) {
          logError(e, 'DTP overflowFan:_renderLayout morePill')
        }
      }
    }

    _buildFanRow(item, labelSide) {
      const metrics = this._getSizeMetrics()
      const row = new St.Button({
        style_class: 'dtp-fan-row',
        reactive: true,
        track_hover: true,
        can_focus: true,
      })

      const content = new St.BoxLayout({
        style_class: 'dtp-fan-row-box',
        y_align: Clutter.ActorAlign.CENTER,
        text_direction: Clutter.TextDirection.LTR,
        style: `spacing: ${metrics.rowSpacing}px;`,
      })

      const labelText =
        item.label || item.window?.get_title?.() || item.app?.get_name?.() || ''
      const label = new St.Label({
        text: labelText,
        y_align: Clutter.ActorAlign.CENTER,
        style: `font-size: ${metrics.fontSize}px;`,
      })
      label.clutter_text.ellipsize = Pango.EllipsizeMode.END

      const labelPill = new St.Bin({
        style_class: 'dtp-fan-label-pill',
        child: label,
        y_align: Clutter.ActorAlign.CENTER,
        style:
          `max-width: ${metrics.labelMaxWidth}px; ` +
          `padding: ${metrics.labelPadV}px ${metrics.labelPadH}px; ` +
          `border-radius: ${metrics.labelRadius}px;`,
      })

      const iconBox = new St.Widget({
        style_class: 'dtp-fan-icon-box',
        layout_manager: new Clutter.BinLayout(),
        width: metrics.iconBoxSize,
        height: metrics.iconBoxSize,
      })

      const iconActor = item.app.create_icon_texture(metrics.iconSize)
      iconActor.set_x_align(Clutter.ActorAlign.CENTER)
      iconActor.set_y_align(Clutter.ActorAlign.CENTER)
      iconBox.add_child(iconActor)

      if (item.isRunning) {
        const dot = new St.Widget({
          style_class: item.isFocused
            ? 'dtp-fan-dot dtp-fan-dot-focused'
            : 'dtp-fan-dot',
          x_align: Clutter.ActorAlign.CENTER,
          y_align: Clutter.ActorAlign.END,
        })
        iconBox.add_child(dot)
      }

      const notif = item.notifState
      const count = notif
        ? Number.isFinite(notif.total) && notif.total > 0
          ? notif.total
          : notif.count || 0
        : 0
      const isUrgent = Boolean(
        notif && (notif.urgent || notif.trayUrgent || notif.unityUrgent),
      )

      if (count > 0 || isUrgent) {
        if (isUrgent) iconBox.add_style_class_name('dtp-fan-urgent')
        const badgeText = count > 9 ? '9+' : count > 0 ? String(count) : '!'
        const badge = new St.Label({
          style_class: isUrgent
            ? 'dtp-fan-badge dtp-fan-badge-urgent'
            : 'dtp-fan-badge',
          text: badgeText,
          x_align: Clutter.ActorAlign.END,
          y_align: Clutter.ActorAlign.START,
        })
        iconBox.add_child(badge)
      }

      // Context metadata for TaskbarSecondaryMenu
      this._attachMenuSourceContract(iconBox, row, item)

      if (labelSide === 'LEFT') {
        content.add_child(labelPill)
        content.add_child(iconBox)
      } else {
        content.add_child(iconBox)
        content.add_child(labelPill)
      }

      row.set_child(content)
      row._content = content
      row._iconBox = iconBox
      row._item = item
      row._lastPressModifiers = 0
      row._touchMenuTimerId = 0

      const updateHighlight = (active) => {
        if (active) {
          this.cancelClose()
          if (!row.has_style_class_name('dtp-fan-row-hover')) {
            row.add_style_class_name('dtp-fan-row-hover')
          }
          const baseScale = row._baseScale || 1
          row.ease({
            scale_x: baseScale * 1.06,
            scale_y: baseScale * 1.06,
            duration: 110,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          })
        } else {
          if (row.hover || row.has_key_focus?.()) return
          if (this._activeMenu && this._activeMenuRow === row) return
          row.remove_style_class_name('dtp-fan-row-hover')
          const baseScale = row._baseScale || 1
          row.ease({
            scale_x: baseScale,
            scale_y: baseScale,
            duration: 110,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          })
          if (this.opened && !this._activeMenu) {
            this.scheduleClose(HOVER_BRIDGE_GRACE_MS)
          }
        }
      }

      row.connect('notify::hover', () => {
        if (!row.hover) this._cancelRowTouchTimer(row)
        updateHighlight(row.hover)
      })
      row.connect('key-focus-in', () => updateHighlight(true))
      row.connect('key-focus-out', () => updateHighlight(false))
      row.connect('leave-event', () => {
        this._cancelRowTouchTimer(row)
        return Clutter.EVENT_PROPAGATE
      })
      row.connect('destroy', () => this._cancelRowTouchTimer(row))

      row.connect('button-press-event', (_actor, event) => {
        this._cancelRowTouchTimer(row)
        row._lastPressModifiers = event.get_state()
        const button = event.get_button()
        if (button === 3) {
          row.fake_release?.()
          this._openSecondaryMenu(row, item)
          return Clutter.EVENT_STOP
        }
        if (button === 2) {
          row.fake_release?.()
          this._activateItem(item, 2, row._lastPressModifiers)
          return Clutter.EVENT_STOP
        }
        return Clutter.EVENT_PROPAGATE
      })

      row.connect('touch-event', (_actor, event) => {
        const evType = event.type()
        if (evType === Clutter.EventType.TOUCH_BEGIN) {
          this._cancelRowTouchTimer(row)
          row._touchMenuTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            500,
            () => {
              row._touchMenuTimerId = 0
              if (!this._destroyed && this.opened && _isSafeActor(row)) {
                row.fake_release?.()
                this._openSecondaryMenu(row, item)
              }
              return GLib.SOURCE_REMOVE
            },
          )
        } else if (
          evType === Clutter.EventType.TOUCH_END ||
          evType === Clutter.EventType.TOUCH_CANCEL
        ) {
          this._cancelRowTouchTimer(row)
        }
        return Clutter.EVENT_PROPAGATE
      })

      row.connect('popup-menu', () => {
        this._openSecondaryMenu(row, item)
        return Clutter.EVENT_STOP
      })

      row.connect('scroll-event', (_actor, event) => this._onScrollEvent(event))

      row.connect('clicked', () => {
        const mods =
          Clutter.get_current_event()?.get_state?.() ??
          row._lastPressModifiers ??
          0
        this._activateItem(item, 1, mods)
      })

      return row
    }

    _buildMorePill(layout) {
      const metrics = this._getSizeMetrics()
      const btn = new St.Button({
        style_class: 'dtp-fan-row dtp-fan-more-row',
        reactive: true,
        track_hover: true,
        can_focus: true,
      })

      const content = new St.BoxLayout({
        style_class: 'dtp-fan-row-box',
        y_align: Clutter.ActorAlign.CENTER,
        text_direction: Clutter.TextDirection.LTR,
        style: `spacing: ${metrics.rowSpacing}px;`,
      })

      const wrapText =
        layout.dirY > 0 ? _('More… (Start)') : _('More… (Top)')
      const label = new St.Label({
        text: layout.morePill.isWrap
          ? wrapText
          : _('More (+%d)…').format(layout.morePill.remainingCount),
        y_align: Clutter.ActorAlign.CENTER,
        style: `font-size: ${metrics.fontSize}px;`,
      })
      const labelPill = new St.Bin({
        style_class: 'dtp-fan-label-pill dtp-fan-more-pill',
        child: label,
        y_align: Clutter.ActorAlign.CENTER,
        style:
          `max-width: ${metrics.labelMaxWidth}px; ` +
          `padding: ${metrics.labelPadV}px ${metrics.labelPadH}px; ` +
          `border-radius: ${metrics.labelRadius}px;`,
      })

      const iconBox = new St.Widget({
        style_class: 'dtp-fan-icon-box dtp-fan-more-icon-box',
        layout_manager: new Clutter.BinLayout(),
        width: metrics.iconBoxSize,
        height: metrics.iconBoxSize,
      })
      const wrapIconName =
        layout.dirY > 0 ? 'go-top-symbolic' : 'go-bottom-symbolic'
      const icon = new St.Icon({
        icon_name: layout.morePill.isWrap ? wrapIconName : 'view-more-symbolic',
        icon_size: metrics.moreIconSize,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
      })
      iconBox.add_child(icon)

      if (layout.labelSide === 'LEFT') {
        content.add_child(labelPill)
        content.add_child(iconBox)
      } else {
        content.add_child(iconBox)
        content.add_child(labelPill)
      }

      btn.set_child(content)
      btn._content = content
      btn._iconBox = iconBox

      const updateMoreHighlight = (active) => {
        if (active) {
          this.cancelClose()
          if (!btn.has_style_class_name('dtp-fan-row-hover')) {
            btn.add_style_class_name('dtp-fan-row-hover')
          }
          btn.ease({
            scale_x: 1.05,
            scale_y: 1.05,
            duration: 110,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          })
        } else {
          if (btn.hover || btn.has_key_focus?.()) return
          btn.remove_style_class_name('dtp-fan-row-hover')
          btn.ease({
            scale_x: 1,
            scale_y: 1,
            duration: 110,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          })
          if (this.opened && !this._activeMenu) {
            this.scheduleClose(HOVER_BRIDGE_GRACE_MS)
          }
        }
      }

      btn.connect('notify::hover', () => updateMoreHighlight(btn.hover))
      btn.connect('key-focus-in', () => updateMoreHighlight(true))
      btn.connect('key-focus-out', () => updateMoreHighlight(false))

      btn.connect('scroll-event', (_actor, event) => this._onScrollEvent(event))

      const activateMorePage = () => {
        const winSize = Math.max(1, layout.visibleIndices.length)
        const maxOffset = Math.max(0, this._items.length - winSize)
        if (maxOffset <= 0) return
        this._scrollOffset =
          this._scrollOffset >= maxOffset
            ? 0
            : Math.min(maxOffset, this._scrollOffset + winSize)
        this._renderLayout({ animateOpen: false, animateScroll: true })
      }
      btn._activateMorePage = activateMorePage
      btn.connect('clicked', activateMorePage)

      return btn
    }

    _attachMenuSourceContract(source, row, item) {
      if (!source || !_isSafeActor(source)) return
      source.app = item.app
      source.window = item.window || null
      source.dtpPanel = this._panel
      source.isLauncher = Boolean(item.isLauncher)
      source._confirmDialogOwner = this
      source._fanRow = row
      // The suite's "App Property" / "Edit Desktop" items (appsMenuEntry.js)
      // belong in this menu as in the one of a taskbar icon.
      source.isAppMenuSource = true
      if (!source._signalsHandler) {
        source._signalsHandler = new Utils.GlobalSignalsHandler()
      }
      if (source !== row && typeof source.fake_release !== 'function') {
        source.fake_release = () => row.fake_release?.()
      }
      source.getAppIconInterestingWindows = (isolateMonitors) =>
        AppIcons.getInterestingWindows(
          item.app,
          this._panel.monitor,
          isolateMonitors,
        )
      source.animateLaunch = () => {
        if (!_isSafeActor(row?._iconBox)) return
        Utils.stopAnimations(row._iconBox)
        row._iconBox.set_scale(1, 1)
        row._iconBox.ease({
          scale_x: 1.18,
          scale_y: 1.18,
          duration: 120,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          onComplete: () => {
            if (_isSafeActor(row._iconBox)) {
              row._iconBox.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
              })
            }
          },
        })
      }
    }

    _launchNewWindow(item) {
      try {
        if (item?.app?.can_open_new_window?.()) {
          item.app.open_new_window(-1)
        } else {
          item?.app?.activate?.()
        }
        if (Main.overview.visible) Main.overview.hide()
      } catch (e) {
        logError(e, 'DTP overflowFan:_launchNewWindow')
      }
      this.close(false)
    }

    _activateItem(item, button = 1, modifiers = 0) {
      const maskedMods =
        (modifiers || 0) &
        (Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK)
      const ctrlPressed = Boolean(
        maskedMods & Clutter.ModifierType.CONTROL_MASK,
      )
      const shiftPressed = Boolean(
        maskedMods & Clutter.ModifierType.SHIFT_MASK,
      )
      const actionKey =
        button === 2
          ? shiftPressed
            ? 'shift-middle-click-action'
            : 'middle-click-action'
          : shiftPressed
            ? 'shift-click-action'
            : 'click-action'
      const action = SETTINGS.get_string(actionKey)
      const isRunning =
        !item.isLauncher &&
        (item.isRunning ||
          AppIcons.getInterestingWindows(item.app, this._panel.monitor).length >
            0)

      if (!ctrlPressed && isRunning && action === 'NOTHING') {
        return
      }

      try {
        if (
          item.appIcon &&
          _isSafeActor(item.appIcon) &&
          typeof item.appIcon.activate === 'function'
        ) {
          item.appIcon.activate(button, maskedMods, false, {
            disablePreview: true,
          })
        } else if (ctrlPressed || (button === 2 && action === 'LAUNCH')) {
          this._launchNewWindow(item)
          return
        } else {
          if (item.window) {
            Main.activateWindow(item.window)
          } else {
            const windows = AppIcons.getInterestingWindows(
              item.app,
              this._panel.monitor,
            )
            if (windows.length > 0) {
              AppIcons.activateFirstWindow(item.app, this._panel.monitor)
            } else {
              const allWindows = item.app?.get_windows?.()
              if (allWindows && allWindows.length > 0) {
                Main.activateWindow(allWindows[0])
              } else if (typeof item.app?.activate === 'function') {
                item.app.activate()
              } else {
                item.app?.open_new_window?.(-1)
              }
            }
          }
          if (Main.overview.visible) Main.overview.hide()
        }
      } catch (e) {
        logError(e, 'DTP overflowFan:_activateItem')
      }
      this.close(false)
    }

    _openSecondaryMenu(row, item) {
      this._closeActiveMenu(false)
      this.cancelClose()
      this._cancelRowTouchTimer(row)

      if (!row || !_isSafeActor(row) || !item?.app) return
      const panelPos = _sideToPosition(this._panel.geom.position)
      const isVertical = panelPos === 'LEFT' || panelPos === 'RIGHT'
      const source = isVertical ? row : row._iconBox
      const menuSide = isVertical
        ? this._lastLabelSide === 'RIGHT'
          ? St.Side.LEFT
          : St.Side.RIGHT
        : this._panel.geom.position

      if (!source || !_isSafeActor(source)) return
      _watchDestroy(source)
      this._attachMenuSourceContract(source, row, item)

      if (!row.has_style_class_name('dtp-fan-row-hover')) {
        row.add_style_class_name('dtp-fan-row-hover')
      }

      const menu = new AppIcons.TaskbarSecondaryMenu(source, menuSide)
      menu.blockSourceEvents = true
      const origItemActivated = menu.itemActivated.bind(menu)
      menu.itemActivated = (animate) => {
        menu._dtpItemActivated = true
        origItemActivated(animate)
      }
      menu.setApp(item.app)
      Main.uiGroup.add_child(menu.actor)
      this._menuManager.addMenu(menu)
      menu.updateQuitItems()

      this._activeMenu = menu
      this._activeMenuSource = source
      this._activeMenuRow = row
      this._activeMenuSourceDestroyId = source.connect('destroy', () => {
        this._activeMenuSourceDestroyId = 0
        this._activeMenuSource = null
        this._activeMenuRow = null
        this._pendingItems = null
        this._closeActiveMenu(true)
        if (!this._destroyed && (this.opened || this._closing)) {
          this.close(true)
        }
      })
      this._activeMenuOpenId = menu.connect('open-state-changed', (_m, isOpen) => {
        if (!isOpen) {
          const wasActivated = Boolean(menu._dtpItemActivated)
          if (wasActivated) this._pendingItems = null
          this._closeActiveMenu(true)
          if (wasActivated) {
            this.close(false)
          } else if (this.opened && !this._isPointerInsideFanOrTrigger()) {
            this.scheduleClose(HOVER_BRIDGE_GRACE_MS)
          }
        }
      })

      menu.open(BoxPointer.PopupAnimation.FULL)
    }

    _flushPendingMenuDestroys() {
      for (const [idleId, menu] of this._pendingMenuDestroyIds.entries()) {
        try {
          GLib.source_remove(idleId)
        } catch (_) {}
        try {
          menu.destroy()
        } catch (_) {}
      }
      this._pendingMenuDestroyIds.clear()
    }

    _closeActiveMenu(deferred = false) {
      const menu = this._activeMenu
      if (!menu) return
      this._activeMenu = null

      if (this._activeMenuOpenId) {
        try {
          menu.disconnect(this._activeMenuOpenId)
        } catch (_) {}
        this._activeMenuOpenId = 0
      }

      const source = this._activeMenuSource
      const menuRow = this._activeMenuRow
      if (source && this._activeMenuSourceDestroyId) {
        try {
          if (_isSafeActor(source)) {
            source.disconnect(this._activeMenuSourceDestroyId)
          }
        } catch (_) {}
      }
      this._activeMenuSourceDestroyId = 0
      this._activeMenuSource = null
      this._activeMenuRow = null

      try {
        menu.close(BoxPointer.PopupAnimation.NONE)
      } catch (_) {}

      try {
        this._menuManager.removeMenu(menu)
      } catch (_) {}

      if (source && _isSafeActor(source) && source._signalsHandler) {
        try {
          source._signalsHandler.destroy()
          source._signalsHandler = new Utils.GlobalSignalsHandler()
        } catch (_) {}
      }

      const fanRow = menuRow || source?._fanRow
      if (
        fanRow &&
        _isSafeActor(fanRow) &&
        !fanRow.hover &&
        !fanRow.has_key_focus?.()
      ) {
        fanRow.remove_style_class_name('dtp-fan-row-hover')
        const baseScale = fanRow._baseScale || 1
        fanRow.ease({
          scale_x: baseScale,
          scale_y: baseScale,
          duration: 110,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        })
      }

      if (deferred && !this._destroyed) {
        const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
          this._pendingMenuDestroyIds.delete(idleId)
          try {
            menu.destroy()
          } catch (_) {}
          return GLib.SOURCE_REMOVE
        })
        this._pendingMenuDestroyIds.set(idleId, menu)
      } else {
        try {
          menu.destroy()
        } catch (_) {}
      }

      if (
        this._pendingItems &&
        this.opened &&
        !this._destroyed &&
        !this._closing
      ) {
        const pending = this._pendingItems
        this._pendingItems = null
        this.updateItems(pending)
      }
    }

    _onScrollEvent(event) {
      if (!this.opened || this._destroyed || this._items.length === 0) {
        return Clutter.EVENT_PROPAGATE
      }

      const nowMs = GLib.get_monotonic_time() / 1000
      let step = 0
      switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
        case Clutter.ScrollDirection.LEFT:
          step = 1
          break
        case Clutter.ScrollDirection.DOWN:
        case Clutter.ScrollDirection.RIGHT:
          step = -1
          break
        case Clutter.ScrollDirection.SMOOTH: {
          const [dx, dy] = event.get_scroll_delta()
          if (dx === 0 && dy === 0) {
            this._fanScrollAcc = 0
            this._fanScrollLastMs = 0
            return Clutter.EVENT_STOP
          }
          if (nowMs - this._fanScrollLastMs > 350) {
            this._fanScrollAcc = 0
          }
          const delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx
          if (
            this._fanScrollAcc !== 0 &&
            Math.sign(delta) !== Math.sign(this._fanScrollAcc)
          ) {
            this._fanScrollAcc = 0
          }
          this._fanScrollAcc += delta
          this._fanScrollLastMs = nowMs
          if (
            Math.abs(this._fanScrollAcc) >= 0.45 &&
            nowMs - this._fanScrollLastStepMs >= 120
          ) {
            step = this._fanScrollAcc < 0 ? 1 : -1
            this._fanScrollAcc = 0
            this._fanScrollLastStepMs = nowMs
          }
          break
        }
      }

      if (step === 0) return Clutter.EVENT_STOP

      const prevOffset = this._scrollOffset
      this._scrollOffset = Math.max(0, this._scrollOffset + step)
      const layout = this._computeCurrentLayout()
      this._scrollOffset = layout.clampedOffset

      if (this._scrollOffset !== prevOffset) {
        this._renderLayout({ animateOpen: false, animateScroll: true })
      }
      return Clutter.EVENT_STOP
    }
  },
)
