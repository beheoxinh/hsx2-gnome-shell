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
 */

import Gio from 'gi://Gio'
import Shell from 'gi://Shell'

import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js'
import { EventEmitter } from 'resource:///org/gnome/shell/misc/signals.js'

import { tracker } from './extension.js'
import * as Utils from './utils.js'

const knownIdMappings = {
  'org.gnome.Evolution': [/^org\.gnome\.[eE]volution([.-].+)?$/],
}

export const NotificationsMonitor = class extends EventEmitter {
  // What each app last sent, by app id. The suite is torn down on lock and
  // built again on unlock, and an app sends its badge only when it changes.
  static keptLaunchers = new Map()

  constructor() {
    super()

    this._state = new Map()
    this._appSources = new Map()
    this._sourceMeta = new Map()
    this._seenNotifications = new WeakSet()
    this._clearedSources = new WeakSet()
    this._nextSourceId = 1
    this._nextNotifId = 1
    this._signalsHandler = new Utils.GlobalSignalsHandler()
    this._unityBusId = 0
    this._launcherEntryId = 0
    this._launcherWatches = new Map()

    // Subscribe to Unity LauncherEntry DBus updates (progress/badge counts)
    this._launcherEntryId = Gio.DBus.session.signal_subscribe(
      null,
      'com.canonical.Unity.LauncherEntry',
      'Update',
      null,
      null,
      Gio.DBusSignalFlags.NONE,
      (
        _connection,
        senderName,
        _objectPath,
        _interfaceName,
        _signalName,
        parameters,
      ) => this._handleLauncherUpdate(senderName, parameters),
    )

    if (tracker) {
      this._signalsHandler.add([
        tracker,
        'notify::focus-app',
        () => this._onFocusAppChanged(),
      ])
    }

    this._acquireUnityDBus()
    this._checkNotifications()

    // an app that quit in the meantime is reported vanished by its watch
    for (const [appId, { senderName, values }] of this.constructor
      .keptLaunchers) {
      this._updateState(appId, values)
      this._watchLauncher(appId, senderName)
    }
  }

  destroy() {
    if (this._launcherEntryId) {
      Gio.DBus.session.signal_unsubscribe(this._launcherEntryId)
      this._launcherEntryId = 0
    }
    for (const { id } of this._launcherWatches.values())
      Gio.DBus.session.unwatch_name(id)
    this._launcherWatches.clear()

    this._releaseUnityDBus()
    this._signalsHandler.destroy()

    this._sourceMeta.clear()
    this._appSources.clear()
    this._state.clear()
  }

  getState(app) {
    if (!app) return null
    const rawId = app.get_id?.() || app.id
    if (!rawId) return null
    return this._state.get(rawId) || this._state.get(this._normalizeAppId(rawId)) || null
  }

  _getDefaultState() {
    return {
      count: 0,
      'count-visible': false,
      progress: 0,
      'progress-visible': false,
      unityUrgent: false,
      trayCount: 0,
      trayUrgent: false,
      urgent: false,
      total: 0,
    }
  }

  _isStateEmpty(state) {
    return (
      !state.count &&
      !state['count-visible'] &&
      !state.progress &&
      !state['progress-visible'] &&
      !state.unityUrgent &&
      !state.trayCount &&
      !state.trayUrgent &&
      !state.urgent &&
      !state.total
    )
  }

  _normalizeAppId(rawId, ignoreMapping = false) {
    if (!rawId || typeof rawId !== 'string') return null

    if (rawId.startsWith('window:')) return rawId

    let baseId = rawId.replace(/\.desktop$/, '')
    if (!baseId) return null

    if (!ignoreMapping && !knownIdMappings[baseId]) {
      const mapped = Object.keys(knownIdMappings).find((k) =>
        knownIdMappings[k].some((regex) => regex.test(baseId)),
      )
      if (mapped) baseId = mapped
    }

    const desktopId = `${baseId}.desktop`
    const appSys = Shell.AppSystem?.get_default?.()
    if (appSys) {
      const matched =
        appSys.lookup_app(desktopId) ||
        appSys.lookup_heuristic_basename?.(desktopId) ||
        appSys.lookup_heuristic_basename?.(baseId) ||
        appSys.lookup_desktop_wmclass?.(baseId) ||
        appSys.lookup_startup_wmclass?.(baseId)

      const matchedId = matched?.get_id?.()
      if (matchedId) return matchedId
    }

    return desktopId
  }

  _updateState(rawAppId, updates, ignoreMapping = false) {
    const appId = this._normalizeAppId(rawAppId, ignoreMapping)
    if (!appId) return

    const existing = this._state.get(appId)
    const state = existing || this._getDefaultState()

    if (!existing && this._shouldSkipEmptyUpdate(updates)) return

    if (this._mergeState(appId, state, updates)) {
      if (this._isStateEmpty(state)) this._state.delete(appId)
      else this._state.set(appId, state)

      this.emit(`update-${appId}`)
    }
  }

  _shouldSkipEmptyUpdate(updates) {
    return (
      !updates.count &&
      !updates['count-visible'] &&
      !updates.progress &&
      !updates['progress-visible'] &&
      !updates.unityUrgent &&
      !updates.urgent &&
      !updates.trayCount &&
      !updates.trayUrgent
    )
  }

  _mergeState(appId, target, updates) {
    const prevCount = target.count
    const prevCountVisible = target['count-visible']
    const prevProgress = target.progress
    const prevProgressVisible = target['progress-visible']
    const prevUnityUrgent = target.unityUrgent
    const prevTrayCount = target.trayCount
    const prevTrayUrgent = target.trayUrgent
    const prevUrgent = target.urgent
    const prevTotal = target.total

    for (const key in updates) {
      if (key === 'urgent') target.unityUrgent = Boolean(updates.urgent)
      else if (key === 'count') target.count = Number(updates.count) || 0
      else if (key === 'count-visible')
        target['count-visible'] = Boolean(updates['count-visible'])
      else if (key === 'progress') target.progress = Number(updates.progress) || 0
      else if (key === 'progress-visible')
        target['progress-visible'] = Boolean(updates['progress-visible'])
      else if (key === 'trayCount')
        target.trayCount = Math.max(0, Number(updates.trayCount) || 0)
      else if (key === 'trayUrgent')
        target.trayUrgent = Boolean(updates.trayUrgent)
      else if (key === 'unityUrgent')
        target.unityUrgent = Boolean(updates.unityUrgent)
    }

    target.urgent = Boolean(
      target.unityUrgent || (target.trayUrgent && target.trayCount > 0),
    )
    target.total =
      (target['count-visible'] ? target.count : 0) + target.trayCount

    return (
      prevCount !== target.count ||
      prevCountVisible !== target['count-visible'] ||
      prevProgress !== target.progress ||
      prevProgressVisible !== target['progress-visible'] ||
      prevUnityUrgent !== target.unityUrgent ||
      prevTrayCount !== target.trayCount ||
      prevTrayUrgent !== target.trayUrgent ||
      prevUrgent !== target.urgent ||
      prevTotal !== target.total
    )
  }

  _onFocusAppChanged() {
    const focusedId = this._normalizeAppId(
      tracker?.focus_app?.get_id?.() || tracker?.focus_app?.id,
    )
    if (!focusedId) return

    const sources = this._appSources.get(focusedId)
    if (sources) {
      for (const source of sources) {
        this._clearedSources.add(source)
        if (Array.isArray(source.notifications)) {
          for (const n of source.notifications) {
            this._seenNotifications.add(n)
          }
        }
      }
    }

    if (this._state.has(focusedId)) {
      this._updateState(focusedId, { trayCount: 0, trayUrgent: false }, true)
    }
  }

  _acquireUnityDBus() {
    if (!this._unityBusId) {
      this._unityBusId = Gio.DBus.session.own_name(
        'com.canonical.Unity',
        Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT,
        null,
        null,
      )
    }
  }

  _releaseUnityDBus() {
    if (this._unityBusId) {
      Gio.DBus.session.unown_name(this._unityBusId)
      this._unityBusId = 0
    }
  }

  _handleLauncherUpdate(senderName, parameters) {
    if (!senderName || !parameters) return

    let appUri, properties
    try {
      ;[appUri, properties] = parameters.deep_unpack()
    } catch {
      return
    }

    if (!appUri || !properties) return

    const appId = appUri.replace(/(^\w+:|^)\/\//, '')
    const updates = {}

    // https://wiki.ubuntu.com/Unity/LauncherAPI#Low_level_DBus_API:_com.canonical.Unity.LauncherEntry
    for (const property in properties) {
      updates[property] = properties[property].unpack()
    }

    this._updateState(appId, updates)
    this._watchLauncher(appId, senderName)
    this._keepLauncher(appId, senderName, updates)
  }

  _keepLauncher(uriId, senderName, updates) {
    const appId = this._normalizeAppId(uriId)
    if (!appId) return

    const kept = this.constructor.keptLaunchers
    const before = kept.get(appId)
    const values = {
      ...(before?.senderName === senderName ? before.values : null),
      ...updates,
    }
    const shown = [
      'count',
      'count-visible',
      'progress',
      'progress-visible',
      'urgent',
    ].some((key) => values[key])

    if (shown) kept.set(appId, { senderName, values })
    else kept.delete(appId)
  }

  // An app that quits or crashes does not take its badge back: clear it when
  // the bus name it came from goes away.
  _watchLauncher(uriId, senderName) {
    // the badge is kept under the normalised id, so is its watch
    const appId = this._normalizeAppId(uriId)
    if (!appId) return

    const watch = this._launcherWatches.get(appId)
    if (watch?.senderName === senderName) return
    if (watch) Gio.DBus.session.unwatch_name(watch.id)

    const id = Gio.DBus.session.watch_name(
      senderName,
      Gio.BusNameWatcherFlags.NONE,
      null,
      () => {
        Gio.DBus.session.unwatch_name(id)
        this._launcherWatches.delete(appId)
        this.constructor.keptLaunchers.delete(appId)
        this._updateState(appId, {
          count: 0,
          'count-visible': false,
          progress: 0,
          'progress-visible': false,
          urgent: false,
        })
      },
    )
    this._launcherWatches.set(appId, { senderName, id })
  }

  _getSourceId(source) {
    if (!source) return null

    const rawId =
      source.app?.get_id?.() ||
      source.app?.id ||
      source._appId ||
      (source.policy instanceof MessageTray.NotificationApplicationPolicy &&
        source.policy.id) ||
      (source._window ? tracker?.get_window_app?.(source._window)?.get_id?.() : null)

    return this._normalizeAppId(rawId)
  }

  _recomputeAppTray(appId) {
    const sources = this._appSources.get(appId)
    let trayCount = 0
    let trayUrgent = false

    if (sources) {
      for (const source of sources) {
        const notifications = Array.isArray(source.notifications)
          ? source.notifications
          : null

        if (notifications && notifications.length > 0) {
          let sourceCount = 0
          for (const n of notifications) {
            if (!n || this._seenNotifications.has(n) || n.acknowledged)
              continue

            sourceCount++
            if (
              (n.urgency ?? 0) > MessageTray.Urgency.NORMAL ||
              source.constructor?.name === 'WindowAttentionSource'
            ) {
              trayUrgent = true
            }
          }
          trayCount += sourceCount
        } else if (source.count > 0 && !this._clearedSources.has(source)) {
          trayCount += source.count
          if (source.constructor?.name === 'WindowAttentionSource')
            trayUrgent = true
        }
      }
    }

    this._updateState(appId, { trayCount, trayUrgent }, true)
  }

  _attachNotificationSignals(source, appId, notification) {
    if (!notification || typeof notification.connect !== 'function') return

    const meta = this._sourceMeta.get(source)
    if (!meta || meta.notifLabels.has(notification)) return

    const notifLabel = `notif:${this._nextNotifId++}`
    meta.notifLabels.set(notification, notifLabel)

    this._signalsHandler.addWithLabel(
      notifLabel,
      [
        notification,
        'notify::urgency',
        () => this._recomputeAppTray(appId),
      ],
      [
        notification,
        'notify::acknowledged',
        () => {
          if (notification.acknowledged)
            this._seenNotifications.add(notification)
          this._recomputeAppTray(appId)
        },
      ],
      [
        notification,
        'destroy',
        () => {
          this._detachNotification(source, notification)
          this._recomputeAppTray(appId)
        },
      ],
    )
  }

  _detachNotification(source, notification) {
    if (!notification) return

    const meta = this._sourceMeta.get(source)
    if (!meta) return

    const notifLabel = meta.notifLabels.get(notification)
    if (!notifLabel) return

    meta.notifLabels.delete(notification)
    this._signalsHandler.removeWithLabel(notifLabel)
  }

  _addSource(source) {
    if (!source || this._sourceMeta.has(source)) return

    const appId = this._getSourceId(source)
    if (!appId) return

    const label = `src:${this._nextSourceId++}`
    this._sourceMeta.set(source, {
      appId,
      label,
      lastRawCount: source.count || 0,
      notifLabels: new Map(),
    })

    let sources = this._appSources.get(appId)
    if (!sources) {
      sources = new Set()
      this._appSources.set(appId, sources)
    }
    sources.add(source)

    this._signalsHandler.addWithLabel(
      label,
      [
        source,
        'notify::count',
        () => {
          const meta = this._sourceMeta.get(source)
          const currentCount = source.count || 0
          if (meta) {
            if (currentCount > meta.lastRawCount)
              this._clearedSources.delete(source)
            meta.lastRawCount = currentCount
          }
          this._recomputeAppTray(appId)
        },
      ],
      [
        source,
        'notification-added',
        (_src, notification) => {
          this._clearedSources.delete(source)
          if (notification) this._seenNotifications.delete(notification)
          this._attachNotificationSignals(source, appId, notification)
          this._recomputeAppTray(appId)
        },
      ],
      [
        source,
        'notification-removed',
        (_src, notification) => {
          this._detachNotification(source, notification)
          this._recomputeAppTray(appId)
        },
      ],
      [
        source,
        'destroy',
        () => this._removeSource(source),
      ],
    )

    if (Array.isArray(source.notifications)) {
      for (const n of source.notifications) {
        this._attachNotificationSignals(source, appId, n)
      }
    }

    this._recomputeAppTray(appId)
  }

  _removeSource(source) {
    const meta = this._sourceMeta.get(source)
    if (!meta) return

    this._sourceMeta.delete(source)
    for (const notifLabel of meta.notifLabels.values()) {
      this._signalsHandler.removeWithLabel(notifLabel)
    }
    meta.notifLabels.clear()
    this._signalsHandler.removeWithLabel(meta.label)

    const sources = this._appSources.get(meta.appId)
    if (sources) {
      sources.delete(source)
      if (sources.size === 0) this._appSources.delete(meta.appId)
    }

    this._recomputeAppTray(meta.appId)
  }

  _checkNotifications() {
    if (!Main.messageTray) return

    this._signalsHandler.add(
      [
        Main.messageTray,
        'source-added',
        (_tray, source) => this._addSource(source),
      ],
      [
        Main.messageTray,
        'source-removed',
        (_tray, source) => this._removeSource(source),
      ],
    )

    Main.messageTray.getSources().forEach((s) => this._addSource(s))
  }
}
