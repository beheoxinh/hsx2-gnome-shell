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
 * Credits:
 * This file is based on code from the Dash to Dock extension by micheleg
 * and code from the Taskbar extension by Zorin OS
 *
 * Code to re-anchor the panel was taken from Thoma5 BottomPanel:
 * https://github.com/Thoma5/gnome-shell-extension-bottompanel
 *
 * Pattern for moving clock based on Frippery Move Clock by R M Yorston
 * http://frippery.org/extensions/
 *
 * Some code was also adapted from the upstream Gnome Shell source code.
 */

import * as Overview from './overview.js'
import * as Panel from './panel.js'
import * as PanelSettings from './panelSettings.js'
import * as Proximity from './proximity.js'
import * as Utils from './utils.js'
import * as DesktopIconsIntegration from './desktopIconsIntegration.js'
import { overridePrimaryWorkspaceVisible } from '../../lib/workspacesBoxLayout.js'
import { DTP_EXTENSION, SETTINGS, tracker } from './extension.js'

import GLib from 'gi://GLib'
import GObject from 'gi://GObject'
import Clutter from 'gi://Clutter'
import Meta from 'gi://Meta'
import Shell from 'gi://Shell'
import St from 'gi://St'

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js'
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js'
import * as LookingGlass from 'resource:///org/gnome/shell/ui/lookingGlass.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js'
import { NotificationsMonitor } from './notificationsMonitor.js'
import { Workspace } from 'resource:///org/gnome/shell/ui/workspace.js'
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js'
import { InjectionManager } from 'resource:///org/gnome/shell/extensions/extension.js'
import {
  SecondaryMonitorDisplay,
  WorkspacesView,
} from 'resource:///org/gnome/shell/ui/workspacesView.js'
import { isShellClosing } from '../../lib/shellClosing.js'
import { isLoginBuilding } from '../../lib/shieldFx.js'

// vfunc overrides go through Gi.hook_up_vfunc, and GJS keeps every function
// it ever hooked up for the life of the shell, restore or not. A function
// created inside enable() therefore pinned that enable's whole scope (this
// PanelManager, its panels, taskbars, settings...) once per enable, i.e. per
// lock/unlock cycle. The overrides are created once here instead and reach
// the live instance through this pointer, cleared on disable.
let activePanelManager = null

function boxPointerPreferredHeight(forWidth) {
  let alloc = { min_size: 0, natural_size: 0 }

  ;[alloc.min_size, alloc.natural_size] =
    this.vfunc_get_preferred_height(forWidth)

  // the hook outlives disable only until the injection manager restores the
  // original; never reach a disabled manager meanwhile
  if (!activePanelManager) return [alloc.min_size, alloc.natural_size]
  return activePanelManager._getBoxPointerPreferredHeight(this, alloc)
}

// one override per original, so the same function is hooked again each cycle
const workspaceDotWidthOverrides = new WeakMap()

function workspaceDotPreferredWidth(get_preferred_width) {
  if (typeof get_preferred_width !== 'function')
    return function (forHeight) {
      return Utils.getBoxLayoutVertical(this.get_parent())
        ? [0, forHeight]
        : [0, 0]
    }
  let override = workspaceDotWidthOverrides.get(get_preferred_width)
  if (!override) {
    override = function (forHeight) {
      return Utils.getBoxLayoutVertical(this.get_parent())
        ? [0, forHeight]
        : get_preferred_width.call(this, forHeight)
    }
    workspaceDotWidthOverrides.set(get_preferred_width, override)
  }
  return override
}

export const PanelManager = class {
  constructor() {
    this.overview = new Overview.Overview(this)
    this._injectionManager = new InjectionManager()
  }

  enable(reset) {
    this._suppressHotCorners = true
    try {
      this._beginEnable().forEach((entry) => this._addPanel(entry))
      this._panelsCreated(this._getMonitorLayoutSignature())
    } finally {
      this._suppressHotCorners = false
    }
    if (!reset) this._enableGlobals()
    else Main.layoutManager._updateHotCorners()
  }

  /**
   * enable() spread over main loop turns, for the suite's unlock build. Done
   * in one go it held the main loop for ~100 ms on the headless testbed (the
   * first panel alone ~70 ms), and the panels' geometry resets ran as one
   * batch of idles right after. Here each panel, the global hooks, and each
   * panel's geometry reset get a turn of their own in the suite's shared
   * queue, in the same order as enable().
   * @param {Turns} turns the caller's turns, cancelled by its disable()
   * @returns {Promise<boolean>} false when cancelled before the end
   */
  async enableStaged(turns) {
    if (!(await turns.nextFrame())) return false

    const plan = this._beginEnable()
    // the layout the plan was made for, see _onMonitorsChanged
    const signature = this._getMonitorLayoutSignature()

    // Panel.enable() leaves its geometry reset to the turns below
    this._stagedResets = true
    this._suppressHotCorners = true
    try {
      for (const entry of plan) {
        if (!(await turns.nextFrame())) return false
        // Panel.vfunc_allocate() only allocates the elements grouped by
        // updateElementPositions(), which enable() runs before the first frame
        // (_panelsCreated). Frames come between these turns: without it a new
        // panel left all its boxes unallocated ("needs an allocation").
        this._addPanel(entry).updateElementPositions()
      }
      this._stagedResets = false

      if (!(await turns.nextFrame())) return false
      this._panelsCreated(signature, true)
      if (!(await turns.nextFrame())) return false
      this._enableGlobals()

      // The monitors-changed handlers were only connected just now: a change
      // while the panels were built a turn apart has to be picked up here.
      if (
        this._getMonitorLayoutSignature() !== signature ||
        this.allPanels.some((p) => !Main.layoutManager.monitors.includes(p.monitor))
      )
        this._onMonitorsChanged()

      for (const panel of [...this.allPanels]) {
        if (!(await turns.nextFrame())) return false
        // a reset meanwhile rebuilt the panels; the new ones reset themselves
        if (this.allPanels.includes(panel)) panel._resetGeometry(false)
      }
    } finally {
      this._stagedResets = false
      this._suppressHotCorners = false
    }
    Main.layoutManager._updateHotCorners()

    return true
  }

  // the panels to create, in order; sets up what each _addPanel() needs
  _beginEnable() {
    let dtpPrimaryIndex = PanelSettings.getPrimaryIndex(
      SETTINGS.get_string('primary-monitor'),
    )

    this.allPanels = []
    this.dtpPrimaryMonitor =
      Main.layoutManager.monitors[dtpPrimaryIndex] ||
      Main.layoutManager.primaryMonitor
    this.proximityManager = new Proximity.ProximityManager()
    this.notificationsMonitor ??= new NotificationsMonitor()

    // g-s version 49 switched to clutter gestures
    if (!AppDisplay.AppIcon.prototype._removeMenuTimeout)
      AppDisplay.AppIcon.prototype._setPopupTimeout =
        AppDisplay.AppIcon.prototype._removeMenuTimeout = this._emptyFunc

    Main.layoutManager.findIndexForActor = (actor) =>
      '_dtpIndex' in actor
        ? actor._dtpIndex
        : Layout.LayoutManager.prototype.findIndexForActor.call(
            Main.layoutManager,
            actor,
          )

    const plan = []

    if (this.dtpPrimaryMonitor)
      plan.push({
        monitor: this.dtpPrimaryMonitor,
        isStandalone: SETTINGS.get_boolean('stockgs-keep-top-panel'),
        primary: true,
      })

    if (SETTINGS.get_boolean('multi-monitors')) {
      Main.layoutManager.monitors
        .filter((m) => m != this.dtpPrimaryMonitor)
        .forEach((m) => {
          if (PanelSettings.isPanelVisible(SETTINGS, m.index))
            plan.push({ monitor: m, isStandalone: true, primary: false })
        })
    }

    return plan
  }

  _addPanel({ monitor, isStandalone, primary }) {
    const panel = this._createPanel(monitor, isStandalone)

    this.allPanels.push(panel)

    if (primary) {
      this.primaryPanel = panel
      this.overview.enable(panel)

      this.setFocusedMonitor(monitor)
    }

    return panel
  }

  // signature: the monitor layout these panels were built for
  _panelsCreated(signature, skipElementPositions = false) {
    global.dashToPanel.panels = this.allPanels
    global.dashToPanel.emit('panels-created')

    this._setDesktopIconsMargins()
    this._lastMarginsSignature = null

    if (!skipElementPositions)
      this._updatePanelElementPositions()

    // see _onMonitorsChanged
    this._layoutSignature = signature
  }

  // everything enable() hooks into the shell once, kept across a reset
  _enableGlobals() {
    this._globalsEnabled = true

    this._desktopIconsUsableArea =
      new DesktopIconsIntegration.DesktopIconsUsableAreaClass()

    this._disabled = false
    this._lastMarginsTarget = null
    this._lastMarginsSignature = null

    // The call above ran before the usable-area client existed, so nothing
    // was sent; publish now instead of waiting for the first 3 s tick.
    this._setDesktopIconsMargins()

    // Safety net for the desktop module losing our margins (it builds a new
    // usable-area object on each of its enables, and being part of the same
    // suite it never triggers extension-state-changed). Only resend when the
    // receiver or the panel geometry actually changed: resending every 3 s
    // made the desktop helper re-layout over D-Bus forever.
    this._marginsTimerId = GLib.timeout_add_seconds(
      GLib.PRIORITY_LOW,
      5,
      () => {
        if (
          this._disabled ||
          Main.sessionMode?.isLocked ||
          Main.screenShield?.active ||
          !Main.layoutManager.monitors.length
        )
          return GLib.SOURCE_CONTINUE

        const uuid = this._desktopIconsUsableArea?._UUID
        const target = uuid
          ? Main.extensionManager.lookup(uuid)?.stateObj?.DesktopIconsUsableArea ?? null
          : null
        const signature = this._getMarginsSignature()
        if (
          target !== this._lastMarginsTarget ||
          signature !== this._lastMarginsSignature
        )
          this._setDesktopIconsMargins()
        this._lastMarginsTarget = target
        this._lastMarginsSignature = signature
        return GLib.SOURCE_CONTINUE
      },
    )

    this._oldUpdatePanelBarrier = Main.layoutManager._updatePanelBarrier
    Main.layoutManager._updatePanelBarrier = (panel) => {
      let panelUpdates = panel ? [panel] : this.allPanels

      panelUpdates.forEach((p) =>
        newUpdatePanelBarrier.call(Main.layoutManager, p),
      )
    }
    Main.layoutManager._updatePanelBarrier()

    this._oldUpdateHotCorners = Main.layoutManager._updateHotCorners
    Main.layoutManager._updateHotCorners = newUpdateHotCorners.bind(
      Main.layoutManager,
    )
    Main.layoutManager._updateHotCorners()

    this._forceHotCornerId = SETTINGS.connect(
      'changed::stockgs-force-hotcorner',
      () => Main.layoutManager._updateHotCorners(),
    )

    if (Main.layoutManager._interfaceSettings) {
      this._enableHotCornersId = Main.layoutManager._interfaceSettings.connect(
        'changed::enable-hot-corners',
        () => Main.layoutManager._updateHotCorners(),
      )
    }

    this._oldUpdateWorkspacesViews =
      Main.overview._overview._controls._workspacesDisplay._updateWorkspacesViews
    Main.overview._overview._controls._workspacesDisplay._updateWorkspacesViews =
      this._newUpdateWorkspacesViews.bind(
        Main.overview._overview._controls._workspacesDisplay,
      )

    // the top bar and the customizer filter this function too, so it has one
    // writer (see lib/workspacesBoxLayout.js)
    this._releasePrimaryWorkspaceVisible = overridePrimaryWorkspaceVisible(
      this._newSetPrimaryWorkspaceVisible,
    )

    activePanelManager = this
    this._injectionManager.overrideMethod(
      BoxPointer.BoxPointer.prototype,
      'vfunc_get_preferred_height',
      () => boxPointerPreferredHeight,
    )

    let activitiesChild = Main.panel.statusArea.activities?.get_first_child?.()

    if (activitiesChild?.constructor.name == 'WorkspaceIndicators') {
      this._injectionManager.overrideMethod(
        Object.getPrototypeOf(
          // WorkspaceDot in activities button
          activitiesChild.get_first_child(),
        ),
        'vfunc_get_preferred_width',
        workspaceDotPreferredWidth,
      )
    }

    if (Main.panel._clickGesture) Main.panel._clickGesture.set_enabled(false)

    LookingGlass.LookingGlass.prototype._oldResize =
      LookingGlass.LookingGlass.prototype._resize
    LookingGlass.LookingGlass.prototype._resize = _newLookingGlassResize

    LookingGlass.LookingGlass.prototype._oldOpen =
      LookingGlass.LookingGlass.prototype.open
    LookingGlass.LookingGlass.prototype.open = _newLookingGlassOpen

    // At logout the actors are destroyed while extensions still run: ddterm
    // then drops its notification, and the tray eases a banner that is gone.
    this._bannerBinDestroyId = Main.messageTray._bannerBin.connect(
      'destroy',
      () => (this._bannerBinDestroyId = 0),
    )
    Main.messageTray._bannerBin.ease = (params) => {
      if (this._disabled || !this._bannerBinDestroyId || isShellClosing()) return

      if (params.y === 0) {
        let panelOnPrimary = this.allPanels.find(
          (p) => p.monitor == Main.layoutManager.primaryMonitor,
        )

        if (
          panelOnPrimary &&
          panelOnPrimary.intellihide?.enabled &&
          panelOnPrimary.geom.position == St.Side.TOP &&
          panelOnPrimary.panelBox.visible
        )
          params.y += panelOnPrimary.geom.outerSize
      }

      try {
        Object.getPrototypeOf(Main.messageTray._bannerBin).ease.call(
          Main.messageTray._bannerBin,
          params,
        )
      } catch {}
    }

    this._signalsHandler = new Utils.GlobalSignalsHandler()

    //listen settings
    this._signalsHandler.add(
      [
        SETTINGS,
        'changed::global-border-radius',
        () => DTP_EXTENSION.resetGlobalStyles(),
      ],
      [
        SETTINGS,
        [
          'changed::primary-monitor',
          'changed::multi-monitors',
          'changed::isolate-monitors',
          'changed::panel-positions',
          'changed::panel-lengths',
          'changed::panel-anchors',
          'changed::panel-visible',
          'changed::stockgs-keep-top-panel',
        ],
        (settings, settingChanged) => {
          PanelSettings.clearCache(settingChanged)
          this._scheduleReset()
        },
      ],
      [
        SETTINGS,
        'changed::panel-element-positions',
        () => {
          PanelSettings.clearCache('panel-element-positions')
          this._updatePanelElementPositions()
        },
      ],
      [
        SETTINGS,
        'changed::intellihide-key-toggle-text',
        () => this._setKeyBindings(true),
      ],
      [
        SETTINGS,
        'changed::panel-sizes',
        () => {
          if (this._panelSizesIdleId) {
            GLib.source_remove(this._panelSizesIdleId)
            this._panelSizesIdleId = 0
          }
          this._panelSizesIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._panelSizesIdleId = 0
            if (!this._disabled) this._setDesktopIconsMargins()
            return GLib.SOURCE_REMOVE
          })
        },
      ],
      [
        Utils.DisplayWrapper.getMonitorManager(),
        'monitors-changed',
        () => this._onMonitorsChanged(),
      ],
      [
        Main.layoutManager,
        'monitors-changed',
        () => this._onMonitorsChanged(),
      ],
    )

    Panel.panelBoxes.forEach((c) =>
      this._signalsHandler.add([
        Main.panel[c],
        'child-added',
        (parent, child) => {
          this.primaryPanel &&
            child instanceof St.Bin &&
            this._adjustPanelMenuButton(
              this._getPanelMenuButton(child.get_first_child()),
              this.primaryPanel.monitor,
              this.primaryPanel.geom.position,
            )
        },
      ]),
    )

    this._setKeyBindings(true)

    this._syncPanelStyleOverride()
  }

  // keep GS overview.js from blowing away custom panel styles
  _syncPanelStyleOverride() {
    if (SETTINGS.get_boolean('stockgs-keep-top-panel')) {
      delete Main.panel.style
      return
    }
    Object.defineProperty(Main.panel, 'style', {
      configurable: true,
      set() {},
    })
  }

  disable(reset) {
    if (this._resetTimeoutId) {
      GLib.source_remove(this._resetTimeoutId)
      this._resetTimeoutId = 0
    }
    if (this._panelSizesIdleId) {
      GLib.source_remove(this._panelSizesIdleId)
      this._panelSizesIdleId = 0
    }
    this._stagedResets = false

    // enableStaged() cancelled before its first turn: nothing was set up
    if (!this.allPanels) {
      this._disabled = true
      return
    }

    this.primaryPanel && this.overview.disable()
    this.proximityManager.destroy()

    if (AppDisplay.AppIcon.prototype._removeMenuTimeout == this._emptyFunc) {
      delete AppDisplay.AppIcon.prototype._setPopupTimeout
      delete AppDisplay.AppIcon.prototype._removeMenuTimeout
    }

    this.allPanels.forEach((p) => {
      p.taskbar.iconAnimator.pause()

      this._findPanelMenuButtons(p.panelBox).forEach((pmb) => {
        if (pmb.menu._boxPointer._dtpGetPreferredHeightId) {
          pmb.menu._boxPointer._container.disconnect(
            pmb.menu._boxPointer._dtpGetPreferredHeightId,
          )
          delete pmb.menu._boxPointer._dtpGetPreferredHeightId
        }

        if ('_dtpSourceActor' in pmb.menu._boxPointer) {
          pmb.menu._boxPointer.sourceActor = pmb.menu._boxPointer._dtpSourceActor
          delete pmb.menu._boxPointer._dtpSourceActor
        }
        delete pmb.menu._boxPointer._dtpInPanel
        pmb.menu._boxPointer._userArrowSide = St.Side.TOP
      })

      this._removePanelBarriers(p)

      p.disable()

      Main.layoutManager._untrackActor(p)
      Main.layoutManager._untrackActor(p.panelBox)

      if (p.isStandalone) {
        p.panelBox.destroy()
      } else {
        p.panelBox.remove_child(p)
        p.remove_child(p.panel)
        p.panelBox.add_child(p.panel)

        p.panelBox.set_position(p.clipContainer.x, p.clipContainer.y)

        delete p.panelBox._dtpIndex

        p.clipContainer.remove_child(p.panelBox)
        p.destroy()
        Utils.addChrome(p.panelBox, {
          affectsStruts: true,
          trackFullscreen: true,
        })
      }

      Main.layoutManager.removeChrome(p.clipContainer)
      p.clipContainer.destroy()
    })

    if (Main.layoutManager.primaryMonitor) {
      Main.layoutManager.panelBox.set_position(
        Main.layoutManager.primaryMonitor.x,
        Main.layoutManager.primaryMonitor.y,
      )
      Main.layoutManager.panelBox.set_size(
        Main.layoutManager.primaryMonitor.width,
        -1,
      )
    }

    if (reset) return

    // enableStaged() cancelled before _enableGlobals(): only _beginEnable()'s
    // override and the notifications monitor are in place
    if (!this._globalsEnabled) {
      delete Main.layoutManager.findIndexForActor
      this.notificationsMonitor?.destroy()
      this.notificationsMonitor = null
      this._disabled = true
      return
    }
    this._globalsEnabled = false

    // Torn down only on real disable: reset() re-runs enable(true) which
    // returns early before recreating _desktopIconsUsableArea/_marginsTimerId.
    if (this._marginsTimerId) {
      GLib.source_remove(this._marginsTimerId)
      this._marginsTimerId = 0
    }
    this._desktopIconsUsableArea?.destroy()
    this._desktopIconsUsableArea = null

    this._disabled = true

    this._injectionManager.clear()
    if (activePanelManager === this) activePanelManager = null

    this._setKeyBindings(false)

    this.notificationsMonitor?.destroy()
    this.notificationsMonitor = null

    this._restoreOverviewSpread()
    this._signalsHandler.destroy()

    Main.layoutManager._updateHotCorners = this._oldUpdateHotCorners
    Main.layoutManager._updateHotCorners()

    delete Main.layoutManager.findIndexForActor

    // ids cleared so a second disable() (or an enable() that skips the
    // connect) never disconnects a stale id
    if (this._forceHotCornerId) {
      SETTINGS.disconnect(this._forceHotCornerId)
      this._forceHotCornerId = 0
    }

    if (this._enableHotCornersId) {
      Main.layoutManager._interfaceSettings?.disconnect(this._enableHotCornersId)
      this._enableHotCornersId = 0
    }

    Main.layoutManager._updatePanelBarrier = this._oldUpdatePanelBarrier
    Main.layoutManager._updatePanelBarrier()

    Main.overview._overview._controls._workspacesDisplay._updateWorkspacesViews =
      this._oldUpdateWorkspacesViews
    this._releasePrimaryWorkspaceVisible?.()
    this._releasePrimaryWorkspaceVisible = null

    if (Main.panel._clickGesture) Main.panel._clickGesture.set_enabled(true)

    LookingGlass.LookingGlass.prototype._resize =
      LookingGlass.LookingGlass.prototype._oldResize
    delete LookingGlass.LookingGlass.prototype._oldResize

    LookingGlass.LookingGlass.prototype.open =
      LookingGlass.LookingGlass.prototype._oldOpen
    delete LookingGlass.LookingGlass.prototype._oldOpen

    if (this._bannerBinDestroyId) {
      Main.messageTray._bannerBin.disconnect(this._bannerBinDestroyId)
      this._bannerBinDestroyId = 0
    }
    delete Main.messageTray._bannerBin.ease

    delete Main.panel.style
  }

  _emptyFunc() {}

  _getMarginsSignature() {
    return (this.allPanels || [])
      .map((p) => `${p.monitor?.index}:${p.geom?.position}:${p.geom?.outerSize}`)
      .join('|')
  }

  _setDesktopIconsMargins(immediate = false) {
    this._desktopIconsUsableArea?.resetMargins()
    this.allPanels.forEach((p) => {
      switch (p.geom.position) {
        case St.Side.TOP:
          this._desktopIconsUsableArea?.setMargins(
            p.monitor.index,
            p.geom.outerSize,
            0,
            0,
            0,
          )
          break
        case St.Side.BOTTOM:
          this._desktopIconsUsableArea?.setMargins(
            p.monitor.index,
            0,
            p.geom.outerSize,
            0,
            0,
          )
          break
        case St.Side.LEFT:
          this._desktopIconsUsableArea?.setMargins(
            p.monitor.index,
            0,
            0,
            p.geom.outerSize,
            0,
          )
          break
        case St.Side.RIGHT:
          this._desktopIconsUsableArea?.setMargins(
            p.monitor.index,
            0,
            0,
            0,
            p.geom.outerSize,
          )
          break
      }
    })
    if (immediate) {
      this._desktopIconsUsableArea?.flushMarginsNow()
      const uuid = this._desktopIconsUsableArea?._UUID
      this._lastMarginsTarget = uuid
        ? Main.extensionManager.lookup(uuid)?.stateObj?.DesktopIconsUsableArea ?? null
        : null
      this._lastMarginsSignature = this._getMarginsSignature()
    }
  }

  setFocusedMonitor(monitor) {
    this.focusedMonitorPanel = this.allPanels.find((p) => p.monitor == monitor)

    if (!this.checkIfFocusedMonitor(monitor)) {
      Main.overview._overview.clear_constraints()
      Main.overview._overview.add_constraint(
        new Layout.MonitorConstraint({ index: monitor.index }),
      )

      Main.overview._overview._controls._workspacesDisplay._primaryIndex =
        monitor.index

      // https://gitlab.gnome.org/GNOME/gnome-shell/-/merge_requests/2395
      // The overview allocation used to calculate its workarea based on the monitor where the overview
      // was displayed, but it got changed back to always use the primary monitor. So now, temporarily assign
      // the primary monitor to dtp focused monitor while recalculating the overview workarea
      Main.layoutManager.primaryMonitor = monitor
      Main.overview._overview._controls.layout_manager._updateWorkAreaBox()
      Main.layoutManager.primaryMonitor =
        Main.layoutManager.monitors[Main.layoutManager.primaryIndex]
      if (!Main.layoutManager.primaryMonitor) {
        Main.layoutManager.primaryMonitor =
          Main.layoutManager.monitors[0]
      }
    }
  }

  showFocusedAppInOverview(app, keepOverviewOpen) {
    if (app == this.focusedApp) {
      if (!keepOverviewOpen && Main.overview._shown) Main.overview.hide()

      return
    }

    let isolateWorkspaces = SETTINGS.get_boolean('isolate-workspaces')
    let isolateMonitors =
      !SETTINGS.get_boolean('multi-monitors') ||
      SETTINGS.get_boolean('isolate-monitors')

    this.focusedApp = app

    if (!this._signalsHandler.hasLabel('overview-spread')) {
      if (!Workspace.prototype._oldIsMyWindow) {
        this._overviewSpreadHasWorkspaces = Main.sessionMode.hasWorkspaces
        Workspace.prototype._oldIsMyWindow = Workspace.prototype._isMyWindow
      }
      let maybeDisableWorkspacesClick = () => {
        if (!isolateWorkspaces)
          Utils.getOverviewWorkspaces().forEach(
            (w) => (w._container.get_actions()[0].enabled = false),
          )
      }
      let isIncludedWindow = (metaWindow) =>
        !this.focusedApp ||
        tracker.get_window_app(metaWindow) == this.focusedApp

      Main.sessionMode.hasWorkspaces = isolateWorkspaces
      maybeDisableWorkspacesClick()

      Workspace.prototype._isMyWindow = function (metaWindow) {
        if (!metaWindow) return false

        return (
          isIncludedWindow(metaWindow) &&
          (this.metaWorkspace === null ||
            (!isolateWorkspaces && this.metaWorkspace.active) ||
            (isolateWorkspaces &&
              metaWindow.located_on_workspace(this.metaWorkspace))) &&
          (!isolateMonitors || metaWindow.get_monitor() === this.monitorIndex)
        )
      }

      this.focusedWorkspace = !isolateWorkspaces
        ? Utils.getCurrentWorkspace()
        : null

      this._signalsHandler.addWithLabel(
        'overview-spread',
        [Main.overview, 'showing', maybeDisableWorkspacesClick],
        [
          Main.overview,
          'hidden',
          () => {
            Utils.getCurrentWorkspace()
              .list_windows()
              .forEach((w) => {
                if (
                  !w.minimized &&
                  !w.customJS_ding &&
                  global.display.focus_window != w &&
                  tracker.get_window_app(w) != this.focusedApp
                ) {
                  let window = w.get_compositor_private()
                  if (!window) return

                  ;(window.get_first_child() || window).opacity = 0

                  Utils.animateWindowOpacity(window, {
                    opacity: 255,
                    time: 0.25,
                    transition: 'easeOutQuad',
                  })
                }
              })

            this._restoreOverviewSpread()
          },
        ],
      )
    }

    if (Main.overview._shown) {
      Utils.getOverviewWorkspaces().forEach((w) => {
        let metaWindows = []
        let metaWorkspace =
          w.metaWorkspace ||
          Utils.DisplayWrapper.getWorkspaceManager().get_active_workspace()

        w._container.layout_manager._windows.forEach((info, preview) =>
          preview.destroy(),
        )

        if (this.focusedWorkspace && this.focusedWorkspace == metaWorkspace)
          metaWindows = Utils.getAllMetaWindows()
        else if (!this.focusedWorkspace)
          metaWindows = metaWorkspace.list_windows()

        metaWindows.forEach((mw) => w._doAddWindow(mw))
      })
    } else Main.overview.show()
  }

  _newSetPrimaryWorkspaceVisible(visible) {
    if (this._primaryVisible === visible) return

    this._primaryVisible = visible

    const primaryIndex =
      Main.overview._overview._controls._workspacesDisplay._primaryIndex
    const primaryWorkspace = this._workspacesViews[primaryIndex]
    if (primaryWorkspace) primaryWorkspace.visible = visible
  }

  _newUpdateWorkspacesViews() {
    for (let i = 0; i < this._workspacesViews.length; i++)
      this._workspacesViews[i].destroy()

    this._workspacesViews = []
    let monitors = Main.layoutManager.monitors
    for (let i = 0; i < monitors.length; i++) {
      let view
      if (i === this._primaryIndex) {
        view = new WorkspacesView(
          i,
          this._controls,
          this._scrollAdjustment,
          this._fitModeAdjustment,
          this._overviewAdjustment,
        )

        view.visible = this._primaryVisible
        this.bind_property(
          'opacity',
          view,
          'opacity',
          GObject.BindingFlags.SYNC_CREATE,
        )
        this.add_child(view)
      } else {
        // No idea why atm, but we need the import at the top of this file and to use the
        // full imports ns here, otherwise SecondaryMonitorDisplay can't be used ¯\_(ツ)_/¯
        view = new SecondaryMonitorDisplay(
          i,
          this._controls,
          this._scrollAdjustment,
          this._fitModeAdjustment,
          this._overviewAdjustment,
        )
        Main.layoutManager.overviewGroup.add_child(view)
      }

      this._workspacesViews.push(view)
    }
  }

  checkIfFocusedMonitor(monitor) {
    return (
      Main.overview._overview._controls._workspacesDisplay._primaryIndex ==
      monitor.index
    )
  }

  _createPanel(monitor, isStandalone) {
    let panelBox
    let panel
    let clipContainer = new Clutter.Actor({ name: 'dtp-clip-container' })

    if (isStandalone) {
      panelBox = new Utils.createBoxLayout({ name: 'panelBox' })
    } else {
      panelBox = Main.layoutManager.panelBox
      Main.layoutManager._untrackActor(panelBox)
      panelBox.remove_child(Main.panel)
      Main.layoutManager.removeChrome(panelBox)
    }

    if (isLoginBuilding()) panelBox.opacity = 0

    Utils.addChrome(clipContainer, { affectsInputRegion: false })
    clipContainer.add_child(panelBox)

    panel = new Panel.Panel(
      this,
      monitor,
      clipContainer,
      panelBox,
      isStandalone,
    )
    panelBox.add_child(panel)
    panel.enable()

    panelBox._dtpIndex = monitor.index
    panelBox.set_position(0, 0)
    panelBox.set_width(-1)

    Utils.trackChrome(panel, {
      affectsInputRegion: true,
      affectsStruts: false,
    })

    Utils.trackChrome(panelBox, {
      trackFullscreen: true,
      affectsStruts: true,
    })

    // intellihide changes the chrome when enabled, so init after setting initial chrome params
    panel.intellihide.init()

    this._findPanelMenuButtons(panelBox).forEach((pmb) =>
      this._adjustPanelMenuButton(pmb, monitor, panel.geom.position),
    )

    panel.taskbar.iconAnimator.start()

    return panel
  }

  async _onMonitorsChanged() {
    // the shell's last monitors-changed arrives after the panels are disposed
    if (this._disabled || isShellClosing() || !Main.layoutManager.primaryMonitor)
      return

    // Both the monitor manager and the layout manager emit
    // monitors-changed for one change: coalesce them into one
    // DisplayConfig query, re-run once if another arrived meanwhile.
    if (this._monitorsInfoPending) {
      this._monitorsInfoRerun = true
      return
    }
    this._monitorsInfoPending = true
    try {
      do {
        this._monitorsInfoRerun = false
        // SETTINGS is nulled by the extension's disable(); capture it now.
        const settings = SETTINGS
        await PanelSettings.setMonitorsInfo(settings).catch((e) => console.log(e))
      } while (this._monitorsInfoRerun && !this._disabled)
    } finally {
      this._monitorsInfoPending = false
    }

    // Monitors commonly change around lock (DPMS, dock unplug, RDP resize):
    // a reply that lands after disable() must not re-arm a reset on a
    // manager whose panels are already gone.
    if (this._disabled) return

    // Mutter also emits monitors-changed when nothing a panel depends on
    // changed (a Type-C/DP link re-training, a monitor waking up, a
    // DisplayConfig re-apply). Rebuilding then blanks and re-lays out every
    // panel on every monitor at once (a visible blink, ~100 ms of main
    // thread), so only rebuild when the layout the panels were built for
    // changed. A layout that changed and came back before the pending reset
    // ran needs no reset either.
    if (this._getMonitorLayoutSignature() === this._layoutSignature) {
      if (this._resetTimeoutId) {
        GLib.source_remove(this._resetTimeoutId)
        this._resetTimeoutId = 0
      }
      this._rebindMonitors()
      console.log('[dash-to-panel] monitors changed, same layout: panels kept')
      return
    }

    console.log('[dash-to-panel] monitor layout changed: rebuilding panels')
    this._scheduleReset()
  }

  _getMonitorLayoutSignature() {
    const lm = Main.layoutManager

    return JSON.stringify([
      lm.monitors.map((m) => [m.x, m.y, m.width, m.height, m.geometry_scale]),
      lm.primaryIndex,
      // per-monitor panel settings are keyed by these ids
      PanelSettings.availableMonitors.map((m) => [m.id, m.primary]),
      St.ThemeContext.get_for_stage(global.stage).scale_factor,
    ])
  }

  // Same layout, but LayoutManager replaced every Monitor object. Panels are
  // matched by identity (p.monitor == monitor) and read monitor.inFullscreen,
  // which only the new objects keep up to date, so point them at those.
  _rebindMonitors() {
    const monitors = Main.layoutManager.monitors

    this.dtpPrimaryMonitor =
      monitors[this.dtpPrimaryMonitor?.index] ||
      Main.layoutManager.primaryMonitor

    this.allPanels.forEach((p) => {
      p.monitor = monitors[p.monitor.index]
      if (p.intellihide?._monitor) p.intellihide._monitor = p.monitor
    })

    // LayoutManager._updateBoxes() just moved the shell panelBox to the
    // primary monitor origin. When it hosts our primary panel it belongs at
    // the origin of its clip container, as _createPanel placed it.
    if (this.primaryPanel && !this.primaryPanel.isStandalone) {
      Main.layoutManager.panelBox.set_position(0, 0)
      Main.layoutManager.panelBox.set_width(-1)
    }

    // the hot corners were rebuilt on the new Monitor objects, and the
    // barriers are placed against them (hc._monitor == panel.monitor)
    Main.layoutManager._updatePanelBarrier()
  }

  _scheduleReset() {
    if (this._disabled) return
    if (this._resetTimeoutId) {
      GLib.source_remove(this._resetTimeoutId)
      this._resetTimeoutId = 0
    }
    if (this._panelSizesIdleId) {
      GLib.source_remove(this._panelSizesIdleId)
      this._panelSizesIdleId = 0
    }
    this._resetTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
      this._resetTimeoutId = 0
      if (isShellClosing()) return GLib.SOURCE_REMOVE
      this._reset()
      return GLib.SOURCE_REMOVE
    })
  }

  _reset() {
    this.disable(true)
    this.allPanels = []
    this.enable(true)
    this._syncPanelStyleOverride()
  }

  _updatePanelElementPositions() {
    this.allPanels.forEach((p) => p.updateElementPositions())
  }

  _restoreOverviewSpread() {
    this._signalsHandler.removeWithLabel('overview-spread')
    this.focusedApp = null
    this.focusedWorkspace = null

    if (this._overviewSpreadHasWorkspaces !== undefined) {
      Main.sessionMode.hasWorkspaces = this._overviewSpreadHasWorkspaces
      this._overviewSpreadHasWorkspaces = undefined
    }

    if (Workspace.prototype._oldIsMyWindow) {
      Workspace.prototype._isMyWindow = Workspace.prototype._oldIsMyWindow
      delete Workspace.prototype._oldIsMyWindow
    }
  }

  _adjustPanelMenuButton(button, monitor, arrowSide) {
    if (button?.menu?._boxPointer) {
      if (!('_dtpSourceActor' in button.menu._boxPointer)) {
        button.menu._boxPointer._dtpSourceActor =
          button.menu._boxPointer.sourceActor
      }
      button.menu._boxPointer.sourceActor = button
      button.menu._boxPointer._userArrowSide = arrowSide
      button.menu._boxPointer._dtpInPanel = 1

      if (button.menu._boxPointer._dtpGetPreferredHeightId) {
        button.menu._boxPointer._container.disconnect(
          button.menu._boxPointer._dtpGetPreferredHeightId,
        )
        delete button.menu._boxPointer._dtpGetPreferredHeightId
      }

      if (!button.menu._boxPointer.vfunc_get_preferred_height) {
        button.menu._boxPointer._dtpGetPreferredHeightId =
          button.menu._boxPointer._container.connect(
            'get-preferred-height',
            (actor, forWidth, alloc) => {
              this._getBoxPointerPreferredHeight(
                button.menu._boxPointer,
                alloc,
                monitor,
              )
            },
          )
      }
    }
  }

  _getBoxPointerPreferredHeight(boxPointer, alloc, monitor) {
    if (
      boxPointer._dtpInPanel &&
      boxPointer.sourceActor &&
      SETTINGS.get_boolean('intellihide')
    ) {
      monitor =
        monitor ||
        Main.layoutManager.findMonitorForActor(boxPointer.sourceActor)
      if (!monitor) return [alloc.min_size, alloc.natural_size]
      let panel = Utils.find(
        global.dashToPanel.panels,
        (p) => p.monitor == monitor,
      )
      if (!panel?.geom) return [alloc.min_size, alloc.natural_size]
      let excess = alloc.natural_size + (panel.geom.outerSize || 0) + 10 - monitor.height // 10 is arbitrary

      if (excess > 0) {
        alloc.natural_size -= excess
      }
    }

    return [alloc.min_size, alloc.natural_size]
  }

  _findPanelMenuButtons(container) {
    let panelMenuButtons = []
    let panelMenuButton

    let find = (parent) =>
      parent.get_children().forEach((c) => {
        if ((panelMenuButton = this._getPanelMenuButton(c))) {
          panelMenuButtons.push(panelMenuButton)
        }

        find(c)
      })

    find(container)

    return panelMenuButtons
  }

  _removePanelBarriers(panel) {
    if (panel.isStandalone && panel._rightPanelBarrier) {
      panel._rightPanelBarrier.destroy()
    }

    if (panel._leftPanelBarrier) {
      panel._leftPanelBarrier.destroy()
      delete panel._leftPanelBarrier
    }
  }

  _getPanelMenuButton(obj) {
    return obj instanceof PanelMenu.Button && obj.menu?._boxPointer ? obj : 0
  }

  _setKeyBindings(enable) {
    let keys = {
      'intellihide-key-toggle': () =>
        this.allPanels.forEach((p) => p.intellihide.toggle()),
    }

    Object.keys(keys).forEach((k) => {
      Utils.removeKeybinding(k)

      if (enable) {
        Utils.addKeybinding(k, SETTINGS, keys[k], Shell.ActionMode.NORMAL)
      }
    })
  }
}

// This class drives long-running icon animations, to keep them running in sync
// with each other.
export const IconAnimator = class {
  constructor(actor) {
    this._count = 0
    this._started = false
    this._animations = {
      dance: [],
    }
    this._timeline = new Clutter.Timeline({
      duration: 3000,
      repeat_count: -1,
    })

    /* Just use the construction property when no need to support 3.36 */
    if (this._timeline.set_actor) this._timeline.set_actor(actor)

    this._timeline.connect('new-frame', () => {
      const progress = this._timeline.get_progress()
      const danceRotation =
        progress < 1 / 6 ? 15 * Math.sin(progress * 24 * Math.PI) : 0
      const dancers = this._animations.dance
      for (let i = 0, iMax = dancers.length; i < iMax; i++) {
        dancers[i].target.rotation_angle_z = danceRotation
      }
    })
  }

  destroy() {
    this._timeline.stop()
    this._timeline = null
    for (let name in this._animations) {
      const pairs = this._animations[name]
      for (let i = 0, iMax = pairs.length; i < iMax; i++) {
        const pair = pairs[i]
        pair.target.disconnect(pair.targetDestroyId)
      }
    }
    this._animations = null
  }

  pause() {
    if (this._started && this._count > 0) {
      this._timeline.stop()
    }
    this._started = false
  }

  start() {
    if (!this._started && this._count > 0) {
      this._timeline.start()
    }
    this._started = true
  }

  addAnimation(target, name) {
    if (!this._animations) return
    // before adding a new animation, remove previous one to only have one running
    let animationNames = Object.keys(this._animations)

    for (let i = 0; i < animationNames.length; ++i) {
      let n = animationNames[i]
      let currentAnimationPair = this._animations[n].find(
        (p) => p.target == target,
      )

      if (currentAnimationPair) {
        if (n == name) return // already have this animation running, nothing else to do

        this.removeAnimation(currentAnimationPair.target, n)
      }
    }

    const targetDestroyId = target.connect('destroy', () =>
      this.removeAnimation(target, name),
    )
    this._animations[name].push({
      target: target,
      targetDestroyId: targetDestroyId,
    })
    if (this._started && this._count === 0) {
      this._timeline.start()
    }
    this._count++
  }

  removeAnimation(target, name) {
    // Taskbar.destroy() tears the animator down before its icons are
    // destroyed, and every TaskbarAppIcon._onDestroy() lands here after.
    const pairs = this._animations?.[name]
    if (!pairs) return
    for (let i = 0, iMax = pairs.length; i < iMax; i++) {
      const pair = pairs[i]
      if (pair.target === target) {
        target.disconnect(pair.targetDestroyId)
        pairs.splice(i, 1)
        this._count--
        if (this._started && this._count === 0) {
          this._timeline.stop()
        }

        if (name == 'dance') target.rotation_angle_z = 0

        return
      }
    }
  }
}

function newUpdateHotCorners() {
  // destroy old hot corners
  this.hotCorners.forEach(function (corner) {
    if (corner) corner.destroy()
  })
  this.hotCorners = []

  //global.settings is ubuntu specific setting to disable the hot corner (Tweak tool > Top Bar > Activities Overview Hot Corner)
  //this._interfaceSettings is for the setting to disable the hot corner introduced in gnome-shell 3.34
  if (
    (global.settings.settings_schema.has_key('enable-hot-corners') &&
      !global.settings.get_boolean('enable-hot-corners')) ||
    (this._interfaceSettings &&
      !this._interfaceSettings.get_boolean('enable-hot-corners'))
  ) {
    this.emit('hot-corners-changed')
    return
  }

  // build new hot corners
  for (let i = 0; i < this.monitors.length; i++) {
    let panel = Utils.find(
      global.dashToPanel.panels,
      (p) => p.monitor.index == i,
    )
    let panelPosition = panel ? panel.geom.position : St.Side.BOTTOM
    let panelTopLeft =
      panelPosition == St.Side.TOP || panelPosition == St.Side.LEFT
    let monitor = this.monitors[i]
    let cornerX = this._rtl ? monitor.x + monitor.width : monitor.x
    let cornerY = monitor.y

    let haveTopLeftCorner = true

    // If the panel is on the bottom, unless this is explicitly forced, don't add a topleft
    // hot corner unless it is actually a top left panel. Otherwise, it stops the mouse
    // as you are dragging across. In the future, maybe we will automatically move the
    // hotcorner to the bottom when the panel is positioned at the bottom
    if (
      i != this.primaryIndex ||
      (!panelTopLeft && !SETTINGS.get_boolean('stockgs-force-hotcorner'))
    ) {
      // Check if we have a top left (right for RTL) corner.
      // I.e. if there is no monitor directly above or to the left(right)
      let besideX = this._rtl ? monitor.x + 1 : cornerX - 1
      let besideY = cornerY
      let aboveX = cornerX
      let aboveY = cornerY - 1

      for (let j = 0; j < this.monitors.length; j++) {
        if (i == j) continue
        let otherMonitor = this.monitors[j]
        if (
          besideX >= otherMonitor.x &&
          besideX < otherMonitor.x + otherMonitor.width &&
          besideY >= otherMonitor.y &&
          besideY < otherMonitor.y + otherMonitor.height
        ) {
          haveTopLeftCorner = false
          break
        }
        if (
          aboveX >= otherMonitor.x &&
          aboveX < otherMonitor.x + otherMonitor.width &&
          aboveY >= otherMonitor.y &&
          aboveY < otherMonitor.y + otherMonitor.height
        ) {
          haveTopLeftCorner = false
          break
        }
      }
    }

    if (haveTopLeftCorner) {
      let corner = new Layout.HotCorner(this, monitor, cornerX, cornerY)

      corner.setBarrierSize = (size) =>
        Object.getPrototypeOf(corner).setBarrierSize.call(
          corner,
          Math.min(size, Panel.GS_PANEL_SIZE),
        )
      corner.setBarrierSize(panel ? panel.geom.innerSize : Panel.GS_PANEL_SIZE)
      this.hotCorners.push(corner)
    } else {
      this.hotCorners.push(null)
    }
  }

  this.emit('hot-corners-changed')
}

function newUpdatePanelBarrier(panel) {
  let barriers = {
    _rightPanelBarrier: [panel.isStandalone ? panel : this],
    _leftPanelBarrier: [panel],
  }

  Object.keys(barriers).forEach((k) => {
    let obj = barriers[k][0]

    if (obj[k]) {
      obj[k].destroy()
      obj[k] = null
    }
  })

  if (!this.primaryMonitor || !panel.panelBox.height) {
    return
  }

  let barrierSize = Math.min(10, panel.panelBox.height)
  let fixed1 = panel.monitor.y
  let fixed2 = panel.monitor.y + barrierSize

  if (panel.geom.vertical) {
    barriers._rightPanelBarrier.push(
      panel.monitor.y + panel.monitor.height,
      Meta.BarrierDirection.NEGATIVE_Y,
    )
    barriers._leftPanelBarrier.push(
      panel.monitor.y,
      Meta.BarrierDirection.POSITIVE_Y,
    )
  } else {
    barriers._rightPanelBarrier.push(
      panel.monitor.x + panel.monitor.width,
      Meta.BarrierDirection.NEGATIVE_X,
    )
    barriers._leftPanelBarrier.push(
      panel.monitor.x,
      Meta.BarrierDirection.POSITIVE_X,
    )
  }

  switch (panel.geom.position) {
    //values are initialized as St.Side.TOP
    case St.Side.BOTTOM:
      fixed1 = panel.monitor.y + panel.monitor.height - barrierSize
      fixed2 = panel.monitor.y + panel.monitor.height
      break
    case St.Side.LEFT:
      fixed1 = panel.monitor.x + barrierSize
      fixed2 = panel.monitor.x
      break
    case St.Side.RIGHT:
      fixed1 = panel.monitor.x + panel.monitor.width - barrierSize
      fixed2 = panel.monitor.x + panel.monitor.width
      break
  }

  //remove left barrier if it overlaps one of the hotcorners
  for (let k in this.hotCorners) {
    let hc = this.hotCorners[k]

    if (
      hc &&
      hc._monitor == panel.monitor &&
      (fixed1 == hc._x || fixed2 == hc._x || fixed1 == hc._y || fixed2 == hc._y)
    ) {
      delete barriers._leftPanelBarrier
      break
    }
  }

  Object.keys(barriers).forEach((k) => {
    let barrierOptions = {
      backend: global.backend,
      directions: barriers[k][2],
    }

    barrierOptions[panel.varCoord.c1] = barrierOptions[panel.varCoord.c2] =
      barriers[k][1]
    barrierOptions[panel.fixedCoord.c1] = fixed1
    barrierOptions[panel.fixedCoord.c2] = fixed2

    barriers[k][0][k] = new Meta.Barrier(barrierOptions)
  })
}

function _newLookingGlassResize() {
  let primaryMonitorPanel = Utils.find(
    global.dashToPanel.panels,
    (p) => p.monitor == Main.layoutManager.primaryMonitor,
  )
  if (!primaryMonitorPanel || !primaryMonitorPanel.geom)
    return
  let topOffset =
    primaryMonitorPanel.geom.position == St.Side.TOP
      ? primaryMonitorPanel.geom.outerSize +
        (SETTINGS.get_boolean('stockgs-keep-top-panel')
          ? Main.layoutManager.panelBox.height
          : 0) +
        8
      : Panel.GS_PANEL_SIZE

  this._oldResize()

  this._hiddenY = Main.layoutManager.primaryMonitor.y + topOffset - this.height
  this._targetY = this._hiddenY + this.height
  this.y = this._hiddenY

  this._objInspector.set_position(
    this.x + Math.floor(this.width * 0.1),
    this._targetY + Math.floor(this.height * 0.1),
  )
}

function _newLookingGlassOpen() {
  if (this._open) return

  this._resize()
  this._oldOpen()
}
