/*
 * Dash-To-Panel extension for Gnome 3
 * Copyright 2016 Jason DeRose (jderose9) and Charles Gagnon (charlesg99)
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
 */

import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Shell from 'gi://Shell'
import St from 'gi://St'
import Clutter from 'gi://Clutter'

import * as Config from 'resource:///org/gnome/shell/misc/config.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js'
import { EventEmitter } from 'resource:///org/gnome/shell/misc/signals.js'
import {
  Extension,
  gettext as _,
} from 'resource:///org/gnome/shell/extensions/extension.js'
import * as PanelSettings from './panelSettings.js'

import * as PanelManager from './panelManager.js'
import * as AppIcons from './appIcons.js'
import * as Taskbar from './taskbar.js'
import * as Utils from './utils.js'
import MediaControllerExtension from './media/MediaController.js'
import { AudioVisualizer } from './visualizer/controller.js'
import { DashApi } from './lib/api.js'
import { isUnlocking, isSuiteBuilding } from '../../lib/shieldFx.js'
import { Turns } from '../../lib/turns.js'

const UBUNTU_DOCK_UUID = 'ubuntu-dock@ubuntu.com'

let panelManager
let startupCompleteHandler
let ubuntuDockDelayId = 0
let cachedDtpSchemaObj = null

export let DTP_EXTENSION = null
export let SETTINGS = null
export let DESKTOPSETTINGS = null
export let TERMINALSETTINGS = null
export let NOTIFICATIONSSETTINGS = null
export let PERSISTENTSTORAGE = null
export let EXTENSION_PATH = null
export let tracker = null

export default class DashToPanelExtension extends Extension {
  static shouldSkipStartupOverview(moduleDir) {
    try {
      const schemaDir = GLib.build_filenamev([moduleDir.get_path(), 'schemas'])
      const GioSSS = Gio.SettingsSchemaSource
      const src = GLib.file_test(schemaDir, GLib.FileTest.IS_DIR)
        ? GioSSS.new_from_directory(schemaDir, GioSSS.get_default(), false)
        : GioSSS.get_default()
      const schema = src.lookup('org.gnome.shell.extensions.dash-to-panel', true)
      return !!schema && new Gio.Settings({ settings_schema: schema }).get_boolean('hide-overview-on-startup')
    } catch {
      return false
    }
  }

  constructor(metadata) {
    super(metadata)

    this._realHasOverview = Main.sessionMode.hasOverview

    //create an object that persists until gnome-shell is restarted, even if the extension is disabled
    // The suite constructs a new instance on every enable (each unlock), so
    // resetting the pool here dropped the panel menus parked by
    // Panel._removePanelMenu without destroying them: one QuickSettings +
    // DateMenu set leaked per monitor per lock cycle. Keep the pool for the
    // whole shell session so parked menus are actually reused.
    if (!PERSISTENTSTORAGE) {
      PERSISTENTSTORAGE = {}
      // The shell exits without disable(). A parked menu button has no parent,
      // so the teardown of the stage misses it and the last garbage collection
      // frees it, when its 'destroy' handlers can no longer run. Destroy it
      // together with the shell's own panel. Connected once, like the pool.
      Main.layoutManager.uiGroup.connect('destroy', () => {
        for (const parked of Object.values(PERSISTENTSTORAGE))
          parked.splice(0).forEach((panelMenu) => panelMenu.container.destroy())
      })
    }
    this._enabled = false
    this._enableGeneration = 0
    this._turns = null
  }

  async enable() {
    this._enabled = true
    const generation = ++this._enableGeneration
    // On unlock or staged login, the suite builds its modules one step per
    // main loop turn and awaits this promise: build the panels the same way.
    const staged = isUnlocking() || isSuiteBuilding()
    DTP_EXTENSION = this
    // load settings manually so schema source is correct (cached across unlocks
    // to avoid re-parsing gschemas.compiled from disk on every screen unlock)
    if (!cachedDtpSchemaObj) {
      const GioSSS = Gio.SettingsSchemaSource
      const schemaDir = GLib.build_filenamev([this.path, 'schemas'])
      const schemaSource = GLib.file_test(schemaDir, GLib.FileTest.IS_DIR)
        ? GioSSS.new_from_directory(schemaDir, GioSSS.get_default(), false)
        : GioSSS.get_default()
      cachedDtpSchemaObj = schemaSource.lookup('org.gnome.shell.extensions.dash-to-panel', true)
    }
    SETTINGS = new Gio.Settings({settings_schema: cachedDtpSchemaObj})
    DESKTOPSETTINGS = new Gio.Settings({
      schema_id: 'org.gnome.desktop.interface',
    })
    const termSchema = Gio.SettingsSchemaSource.get_default()?.lookup(
      'org.gnome.desktop.default-applications.terminal',
      true,
    )
    TERMINALSETTINGS = termSchema
      ? new Gio.Settings({ settings_schema: termSchema })
      : null
    NOTIFICATIONSSETTINGS = new Gio.Settings({
      schema_id: 'org.gnome.desktop.notifications',
    })
    EXTENSION_PATH = this.path

    tracker = Shell.WindowTracker.get_default()

    //create a global object that can emit signals and conveniently expose functionalities to other extensions
    global.dashToPanel = new EventEmitter()

    // init media controller
    this._mcSettings = null
    this._mediaController = null
    this._loadMcSettings()

    // reset to be safe
    if (SETTINGS.get_boolean('prefs-opened'))
      SETTINGS.set_boolean('prefs-opened', false)

    // Built-in portal picker filtering hides it unconditionally, so prune any
    // temporary hidden-apps entry used before the shell reloaded.
    const hiddenApps = SETTINGS.get_strv('hidden-apps')
    if (hiddenApps.includes(AppIcons.PORTAL_PICKER_DESKTOP)) {
      SETTINGS.set_strv(
        'hidden-apps',
        hiddenApps.filter((id) => id !== AppIcons.PORTAL_PICKER_DESKTOP),
      )
    }

    try {
      await PanelSettings.init(SETTINGS)
    } catch (e) {
      // A failed DisplayConfig query must not leave the module without
      // panels: continue with whatever monitor info is cached.
      logError(e, '[dash-to-panel] monitor info unavailable, using cached state')
    }

    // The suite does not await enable(). If disable() ran while we were
    // waiting on Mutter (lock right after unlock), building panels now
    // would put them on the lock screen with nothing left to remove them.
    if (!this._enabled || generation !== this._enableGeneration) return

    // To remove later, try to map settings using monitor indexes to monitor ids
    PanelSettings.adjustMonitorSettings(SETTINGS)

    // if new version, display a notification linking to release notes
    if (this.metadata.version != SETTINGS.get_int('extension-version')) {
      Utils.notify(
        _('Dash to Panel has been updated!'),
        _('You are now running version') + ` ${this.metadata.version}.`,
        'software-update-available-symbolic',
        Gio.icon_new_for_string(
          `${this.path}/img/dash-to-panel-logo-light.svg`,
        ),
        {
          text: _(`See what's new`),
          func: () =>
            Gio.app_info_launch_default_for_uri(
              `${this.metadata.url}/releases/tag/v${this.metadata.version}`,
              global.create_app_launch_context(0, -1),
            ),
        },
      )

      SETTINGS.set_int('extension-version', this.metadata.version)
    }

    Main.layoutManager.startInOverview = !SETTINGS.get_boolean(
      'hide-overview-on-startup',
    )

    if (
      SETTINGS.get_boolean('hide-overview-on-startup') &&
      Main.layoutManager._startingUp
    ) {
      Main.sessionMode.hasOverview = false
      startupCompleteHandler = Main.layoutManager.connect(
        'startup-complete',
        () => {
          if (startupCompleteHandler) {
            Main.layoutManager.disconnect(startupCompleteHandler)
            startupCompleteHandler = null
          }
          if (!Main.sessionMode?.isLocked && Main.sessionMode?.currentMode !== 'unlock-dialog')
            Main.sessionMode.hasOverview = this._realHasOverview
        },
      )
    }

    this.enableGlobalStyles()

    let completed = false
    let completeEnable = () => {
      if (completed || !this._enabled || generation !== this._enableGeneration)
        return GLib.SOURCE_REMOVE
      completed = true
      panelManager = new PanelManager.PanelManager()
      panelManager.enable()
      ubuntuDockDelayId = 0

      // enable media controller
      if (this._mcSettings && SETTINGS.get_boolean('show-media-player'))
        this._enableMediaController()

      this._syncVisualizer()

      return GLib.SOURCE_REMOVE
    }

    // disable ubuntu dock if present
    if (Main.extensionManager._extensionOrder.indexOf(UBUNTU_DOCK_UUID) >= 0) {
      let disabled = global.settings.get_strv('disabled-extensions')

      if (disabled.indexOf(UBUNTU_DOCK_UUID) < 0) {
        disabled.push(UBUNTU_DOCK_UUID)
        global.settings.set_strv('disabled-extensions', disabled)
      }

      // The Dock can remain in extensionOrder while already pending disable.
      // Both states need bounded completion after it restores showappsbutton.
      ubuntuDockDelayId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        200,
        completeEnable,
      )
    } else if (staged) {
      if (!(await this._enableStaged())) return
      if (!this._enabled || generation !== this._enableGeneration) return
    } else completeEnable()

    // === JP borrowed keys handler ===
    this._jpHandler = new _JpHandler(SETTINGS);
    this._jpHandler.start();

    // Dynamically react to show-media-player toggle
    SETTINGS.connectObject(
      'changed::show-media-player',
      () => {
        if (SETTINGS.get_boolean('show-media-player')) {
          this._loadMcSettings()
          this._enableMediaController()
        } else {
          this._disableMediaController()
        }
      },
      this
    )
    SETTINGS.connectObject(
      'changed::audio-visualizer-enabled',
      () => this._syncVisualizer(),
      this,
    )
  }

  /**
   * completeEnable() for the unlock build: the panels (see
   * PanelManager.enableStaged), then the media controller, each in turns of
   * their own in the suite's shared queue, and one more turn for the caller's
   * JP handler (DashApi.open() took up to 26 ms on the testbed).
   * @returns {Promise<boolean>} false when disable() ran meanwhile
   */
  async _enableStaged() {
    const turns = (this._turns = new Turns())
    const manager = (panelManager = new PanelManager.PanelManager())

    if (!(await manager.enableStaged(turns))) return false

    if (this._mcSettings && SETTINGS.get_boolean('show-media-player')) {
      if (!(await turns.next())) return false
      this._enableMediaController()
    }

    if (SETTINGS.get_boolean('audio-visualizer-enabled')) {
      if (!(await turns.next())) return false
      this._syncVisualizer()
    }

    return turns.next()
  }

  disable() {
    this._enabled = false
    // before anything is torn down: no staged step may run after this
    this._turns?.cancel()
    this._turns = null
    SETTINGS?.disconnectObject(this)
    if (ubuntuDockDelayId) {
      GLib.Source.remove(ubuntuDockDelayId)
      ubuntuDockDelayId = 0
    }

    // reads the panels, so it goes before them
    this._visualizer?.disable()
    this._visualizer = null

    // Tear the media controller down FIRST. panelManager.disable() destroys
    // the panel and disposes the indicator actor behind its back; running
    // controller.disable() afterwards touches that disposed actor
    // (_removeFromDTP -> get_parent throws) and aborts before
    // indicator.destroy() runs, leaving a live MPRIS manager firing into a
    // dead GObject forever ("has been already disposed" storm).
    if (this._mediaController) {
      this._mediaController.disable()
      this._mediaController = null
    }

    if (SETTINGS) PanelSettings.disable(SETTINGS)
    // panelManager is still null when disable() lands while enable() is
    // awaiting monitor info; the rest of the teardown must still run.
    panelManager?.disable()
    PanelSettings.clearCache()

    DTP_EXTENSION = null
    if (Shell.WindowTracker.get_default()._dtp_orig_get_window_app) {
      let tr = Shell.WindowTracker.get_default()
      tr.get_window_app = tr._dtp_orig_get_window_app
      delete tr._dtp_orig_get_window_app
    }
    SETTINGS = null
    DESKTOPSETTINGS = null
    TERMINALSETTINGS = null
    NOTIFICATIONSSETTINGS = null
    panelManager = null

    delete global.dashToPanel

    this.disableGlobalStyles()

    AppIcons.resetIconSettingsCache?.()
    AppIcons.resetRecentlyClickedApp()
    Taskbar.resetHotkeyAppNumbers?.()

    if (startupCompleteHandler) {
      Main.layoutManager.disconnect(startupCompleteHandler)
      startupCompleteHandler = null
      if (!Main.sessionMode?.isLocked && Main.sessionMode?.currentMode !== 'unlock-dialog')
        Main.sessionMode.hasOverview = this._realHasOverview
    }

    this._jpHandler?.stop()
    this._jpHandler = null
  }

  _loadMcSettings() {
    if (this._mcSettings) return
    try {
      const GioSSS = Gio.SettingsSchemaSource
      const schemaDir = GLib.build_filenamev([this.path, 'media', 'schemas'])
      if (GLib.file_test(schemaDir, GLib.FileTest.IS_DIR)) {
        const schemaSource = GioSSS.new_from_directory(schemaDir, GioSSS.get_default(), false)
        const schemaObj = schemaSource.lookup('org.gnome.shell.extensions.advanced-media-controller', true)
        if (schemaObj)
          this._mcSettings = new Gio.Settings({settings_schema: schemaObj})
      }
    } catch (e) {
      logError(e, '[MC] Failed to load Media Controller settings')
    }
  }

  _enableMediaController() {
    if (this._mediaController) return
    this._mediaController = new MediaControllerExtension(this._mcSettings, this.path + '/media')
    this._mediaController.enable()
  }

  _disableMediaController() {
    if (!this._mediaController) return
    this._mediaController.disable()
    this._mediaController = null
  }

  _syncVisualizer() {
    const wanted = SETTINGS.get_boolean('audio-visualizer-enabled')
    if (wanted === !!this._visualizer) return
    try {
      if (wanted) {
        this._visualizer = new AudioVisualizer(SETTINGS)
        this._visualizer.enable()
      } else {
        this._visualizer.disable()
        this._visualizer = null
      }
    } catch (e) {
      // the panels work without it
      logError(e, '[dash-to-panel] audio visualizer')
    }
  }

  openPreferences() {
    if (SETTINGS.get_boolean('prefs-opened')) {
      let prefsWindow = Utils.getAllMetaWindows().find(
        (w) =>
          w.title == 'Dash to Panel' &&
          w.wm_class == 'org.gnome.Shell.Extensions',
      )

      if (prefsWindow) Main.activateWindow(prefsWindow)

      return
    }

    super.openPreferences()
  }

  resetGlobalStyles() {
    this.disableGlobalStyles()
    this.enableGlobalStyles()
  }

  enableGlobalStyles() {
    let globalBorderRadius = SETTINGS.get_int('global-border-radius')

    if (globalBorderRadius)
      Main.layoutManager.uiGroup.add_style_class_name(
        `br${globalBorderRadius * 4}`,
      )
  }

  disableGlobalStyles() {
    ;['br4', 'br8', 'br12', 'br16', 'br20'].forEach((c) =>
      Main.layoutManager.uiGroup.remove_style_class_name(c),
    )
  }
}

/**
 * JP borrowed keys handler — reads jp-dash-* keys and calls API methods.
 */
class _JpHandler {
  #s = null
  #api = null

  constructor(s) { this.#s = s }

  start() {
    try {
      const shellVersion = Number.parseInt(Config.PACKAGE_VERSION.split('.')[0])
      this.#api = new DashApi({
        'Main': Main,
        'WindowPreview': WindowPreview,
        'St': St,
        'GLib': GLib,
        'Clutter': Clutter,
      }, shellVersion)
      this.#api.open()
      if (this.#api) {
        log('[DTP-JP] API ready, connecting JP dash keys')
        this.#s.connectObject(
          'changed::jp-dash-override',    () => this.#applyDash(false),
          'changed::jp-dash-icon-size',    () => this.#applyDashIconSize(false),
          'changed::jp-dash-separator',    () => this.#applyDashSep(false),
          'changed::jp-dash-app-running',  () => this.#applyDashAppRun(false),
          this
        )
        this.#applyAll()
      }
    } catch (e) {
      logError(e, '[DTP-JP] init failed')
    }
  }

  stop() {
    try { this.#s.disconnectObject(this) } catch(e) {console.warn('[dash-to-panel] stop: ' + ((e && e.message) ? e.message : e)) }
    this.#api?.close()
    this.#api = null
  }

  #a() { return this.#api }

  #applyAll() {
    this.#applyDash(false)
    this.#applyDashIconSize(false)
    this.#applyDashSep(false)
    this.#applyDashAppRun(false)
  }

  #applyDash(f) {
    const a = this.#a(); if (!a) return
    if (f || this.#s.get_boolean('jp-dash-override'))
      a.dashShow()
    else
      a.dashHide()
  }

  #applyDashIconSize(f) {
    const a = this.#a(); if (!a) return
    const size = this.#s.get_int('jp-dash-icon-size')
    if (f || size === 0)
      a.dashIconSizeSetDefault()
    else
      a.dashIconSizeSet(size)
  }

  #applyDashSep(f) {
    const a = this.#a(); if (!a) return
    if (f || this.#s.get_boolean('jp-dash-separator'))
      a.dashSeparatorShow()
    else
      a.dashSeparatorHide()
  }

  #applyDashAppRun(f) {
    const a = this.#a(); if (!a) return
    if (f || this.#s.get_boolean('jp-dash-app-running'))
      a.dashAppRunningDotShow()
    else
      a.dashAppRunningDotHide()
  }
}
