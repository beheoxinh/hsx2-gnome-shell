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
 * along with this program. If not, see <http://www.gnu.org/licenses/>.
 */

import Gio from 'gi://Gio'

import * as Pos from './panelPositions.js'

const displayConfigWrapper = Gio.DBusProxy.makeProxyWrapper(
  `<node>
    <interface name="org.gnome.Mutter.DisplayConfig">
      <signal name="MonitorsChanged" />
      <method name="GetCurrentState">
        <arg name="serial" direction="out" type="u" />
        <arg name="monitors" direction="out" type="a((ssss)a(siiddada{sv})a{sv})" />
        <arg name="logical_monitors" direction="out" type="a(iiduba(ssss)a{sv})" />
        <arg name="properties" direction="out" type="a{sv}" />
      </method>
    </interface>
  </node>`,
)

// Stable id for the single virtual monitor in a headless/RDP session.
// Mutter's DisplayConfig can report no monitors there, which made Dash to
// Panel fall back to defaults on every boot.
const HEADLESS_MONITOR_ID = 'headless-virtual-0'

// the module variables here are different in the settings dialog (gjs process)
// and in gnome-shell (gnome-shell process)
let prefsOpenedId = null
let useCache = false
let cache = {}
let monitorIdToIndex = {}
let monitorIndexToId = {}
let monitorRequestGeneration = 0

export var displayConfigProxy = null
export var availableMonitors = []

export async function init(settings) {
  useCache = true
  cache = {}
  prefsOpenedId = settings.connect(
    'changed::prefs-opened',
    () => (useCache = !settings.get_boolean('prefs-opened')),
  )

  await setMonitorsInfo(settings)
}

export async function disable(settings) {
  ++monitorRequestGeneration
  useCache = false
  if (prefsOpenedId) {
    settings?.disconnect(prefsOpenedId)
    prefsOpenedId = null
  }
}

export function clearCache(setting) {
  if (setting) {
    cache[setting] = null
    if (setting === 'panel-element-positions' || setting === 'changed::panel-element-positions') {
      for (const k of Object.keys(cache)) {
        if (k.startsWith('__merged_elem_pos_'))
          delete cache[k]
      }
    }
    return
  }

  cache = {}
}

/** Return object representing a settings value that is stored as JSON. */
export function getSettingsJson(settings, setting) {
  try {
    if (useCache && cache[setting]) return cache[setting]

    let res = JSON.parse(settings.get_string(setting))

    cache[setting] = res

    return res
  } catch (e) {
    console.log('Error parsing positions: ' + e.message)
  }
}
/** Write value object as JSON to setting in settings. */
export function setSettingsJson(settings, setting, value) {
  try {
    const json = JSON.stringify(value)
    settings.set_string(setting, json)
    cache[setting] = value
  } catch (e) {
    console.log('Error serializing setting: ' + e.message)
  }
}

// Previously, the monitor index was used as an id to persist per monitor
// settings. Since these indexes are unreliable AF, switch to use the monitor
// serial as its id while keeping it backward compatible.
function getMonitorSetting(settings, settingName, monitorIndex, fallback) {
  let monitorId = monitorIndexToId[monitorIndex]

  let parsed = getSettingsJson(settings, settingName)
  if (!parsed) return fallback

  return (
    parsed[monitorId] ||
    parsed[monitorIndex] ||
    parsed[availableMonitors[monitorIndex]?.id] ||
    fallback
  )
}

function setMonitorSetting(settings, settingName, monitorIndex, value) {
  let monitorId = monitorIndexToId[monitorIndex]
  let usedId = monitorId || monitorIndex

  let currentSettings = getSettingsJson(settings, settingName)

  if (monitorId) delete currentSettings[monitorIndex]

  currentSettings[usedId] = value
  setSettingsJson(settings, settingName, currentSettings)
}

/** Returns size of panel on a specific monitor, in pixels. */
export function getPanelSize(settings, monitorIndex) {
  // Pull in deprecated setting if panel-sizes does not have setting for monitor.
  const fallback = settings.get_int('panel-size') || 48
  const size = Number(
    getMonitorSetting(settings, 'panel-sizes', monitorIndex, fallback),
  )
  return size > 0 ? size : fallback
}

export function setPanelSize(settings, monitorIndex, value) {
  if (!(Number.isInteger(value) && value <= 128 && value >= 16)) {
    console.log('Not setting invalid panel size: ' + value)
    return
  }

  setMonitorSetting(settings, 'panel-sizes', monitorIndex, value)
}

/**
 * Returns length of panel on a specific monitor, as a whole number percent,
 * from settings. e.g. 100, or -1 for a dynamic panel length
 */
export function getPanelLength(settings, monitorIndex) {
  return getMonitorSetting(settings, 'panel-lengths', monitorIndex, 100)
}

export function setPanelLength(settings, monitorIndex, value) {
  if (
    !(Number.isInteger(value) && ((value <= 100 && value >= 20) || value == -1))
  ) {
    console.log('Not setting invalid panel length: ' + value, new Error().stack)
    return
  }

  setMonitorSetting(settings, 'panel-lengths', monitorIndex, value)
}

/** Returns position of panel on a specific monitor. */
export function getPanelPosition(settings, monitorIndex) {
  return getMonitorSetting(
    settings,
    'panel-positions',
    monitorIndex,
    settings.get_string('panel-position') || Pos.BOTTOM,
  )
}

export function setPanelPosition(settings, monitorIndex, value) {
  if (
    !(
      value === Pos.TOP ||
      value === Pos.BOTTOM ||
      value === Pos.LEFT ||
      value === Pos.RIGHT
    )
  ) {
    console.log('Not setting invalid panel position: ' + value)
    return
  }

  setMonitorSetting(settings, 'panel-positions', monitorIndex, value)
}

/** Returns anchor location of panel on a specific monitor. */
export function getPanelAnchor(settings, monitorIndex) {
  return getMonitorSetting(settings, 'panel-anchors', monitorIndex, Pos.MIDDLE)
}

export function setPanelAnchor(settings, monitorIndex, value) {
  if (!(value === Pos.START || value === Pos.MIDDLE || value === Pos.END)) {
    console.log('Not setting invalid panel anchor: ' + value)
    return
  }

  setMonitorSetting(settings, 'panel-anchors', monitorIndex, value)
}

export function getPanelElementPositions(settings, monitorIndex) {
  const cacheKey = `__merged_elem_pos_${monitorIndex}`
  if (useCache && cache[cacheKey]) return cache[cacheKey]
  let stored = getMonitorSetting(
    settings,
    'panel-element-positions',
    monitorIndex,
    null,
  )
  if (!stored || !Array.isArray(stored)) return Pos.defaults
  stored = stored.filter(e => typeof e?.element === 'string')
  let existing = new Set(stored.map(e => e.element))
  let merged = [...stored]
  for (let d of Pos.defaults) {
    if (!existing.has(d.element)) {
      let idx = Pos.defaults.indexOf(d)
      let insertAt = merged.findIndex(
        e => Pos.defaults.findIndex(d2 => d2.element === e.element) > idx,
      )
      if (insertAt === -1) insertAt = merged.length
      merged.splice(insertAt, 0, { ...d })
    }
  }
  if (useCache) cache[cacheKey] = merged
  return merged
}

export function setPanelElementPositions(settings, monitorIndex, value) {
  setMonitorSetting(settings, 'panel-element-positions', monitorIndex, value)
}

export function getPrimaryIndex(dtpPrimaryId) {
  if (dtpPrimaryId in monitorIdToIndex) return monitorIdToIndex[dtpPrimaryId]

  if (dtpPrimaryId.match(/^\d{1,2}$/) && availableMonitors[dtpPrimaryId])
    return dtpPrimaryId

  return availableMonitors.findIndex((am) => am.primary)
}

function isVirtualRemoteMonitor(connector, vendor) {
  return Boolean(
    (typeof connector === 'string' && connector.startsWith('Meta-')) ||
      vendor === 'MetaVendor',
  )
}

export function setMonitorsInfo(settings) {
  const generation = ++monitorRequestGeneration
  const isCurrent = () => generation === monitorRequestGeneration
  return new Promise((resolve, reject) => {
    try {
      let monitorInfos = []
      let saveMonitorState = (proxy) => {
        if (!isCurrent()) return resolve()
        proxy.GetCurrentStateRemote((displayInfo, e) => {
          if (!isCurrent()) return resolve()
          if (e) return reject(`Error getting display state: ${e}`)

          let ids = {}
          let virtualCount = 0
          const nextIdToIndex = {}
          const nextIndexToId = {}

          //https://gitlab.gnome.org/GNOME/mutter/-/blob/main/data/dbus-interfaces/org.gnome.Mutter.DisplayConfig.xml#L347
          displayInfo[2].forEach((logicalMonitor, i) => {
            let [connector, vendor, product, serial] = logicalMonitor[5][0]
            let id = i
            let primary = logicalMonitor[4]

            if (isVirtualRemoteMonitor(connector, vendor)) {
              id =
                virtualCount === 0
                  ? HEADLESS_MONITOR_ID
                  : `${HEADLESS_MONITOR_ID}-${virtualCount}`
              virtualCount++
            } else if (vendor && serial) {
              // if by any chance 2 monitors have the same id, use the connector string
              // instead, which should be unique but varies between x11 and wayland :(
              // worst case scenario, resort to using the dumbass index
              id = `${vendor}-${serial}`
            }

            if (ids[id]) id = connector && !ids[connector] ? connector : i

            monitorInfos.push({
              id,
              product,
              primary,
            })

            nextIdToIndex[id] = i
            nextIndexToId[i] = id
            ids[id] = 1
          })

          if (monitorInfos.length === 0) {
            // Headless/RDP session: Mutter may expose no monitor through
            // DisplayConfig even though the shell has a virtual monitor.
            // Use a stable synthetic id so per-monitor settings survive reboots.
            monitorInfos.push({
              id: HEADLESS_MONITOR_ID,
              product: 'Virtual',
              primary: true,
            })
            nextIdToIndex[HEADLESS_MONITOR_ID] = 0
            nextIndexToId[0] = HEADLESS_MONITOR_ID
          }

          monitorIdToIndex = nextIdToIndex
          monitorIndexToId = nextIndexToId
          _saveMonitors(settings, monitorInfos)

          resolve()
        })
      }

      if (!displayConfigProxy)
        new displayConfigWrapper(
          Gio.DBus.session,
          'org.gnome.Mutter.DisplayConfig',
          '/org/gnome/Mutter/DisplayConfig',
          (proxy, e) => {
            if (!isCurrent()) return resolve()
            if (e) return reject(`Error creating display proxy: ${e}`)

            displayConfigProxy = proxy
            saveMonitorState(proxy)
          },
        )
      else saveMonitorState(displayConfigProxy)
    } catch (e) {
      reject(e)
    }
  })
}

function _saveMonitors(settings, monitorInfos) {
  let keyPrimary = 'primary-monitor'
  let dtpPrimaryMonitor = settings.get_string(keyPrimary)

  // convert previously saved index to monitor id
  if (dtpPrimaryMonitor.match(/^\d{1,2}$/) && monitorInfos[dtpPrimaryMonitor])
    settings.set_string(keyPrimary, monitorInfos[dtpPrimaryMonitor].id)

  availableMonitors = Object.freeze(monitorInfos)
}

// this is for backward compatibility, to remove in a few versions
/** Returns whether the panel is visible on a specific monitor. */
export function isPanelVisible(settings, monitorIndex) {
  let monitorId = monitorIndexToId[monitorIndex]
  let json = getSettingsJson(settings, 'panel-visible') || {}

  // Explicit check for the key because false is a valid value
  if (monitorId && monitorId in json) return json[monitorId]
  if (monitorIndex in json) return json[monitorIndex]
  if (availableMonitors[monitorIndex]?.id in json)
    return json[availableMonitors[monitorIndex].id]

  // Default: panel is visible
  return true
}

export function setPanelVisible(settings, monitorIndex, value) {
  setMonitorSetting(settings, 'panel-visible', monitorIndex, value)
}

const PANEL_MONITOR_SETTINGS = [
  'panel-sizes',
  'panel-lengths',
  'panel-positions',
  'panel-anchors',
  'panel-element-positions',
  'panel-visible',
]

function isEphemeralMonitorKey(key) {
  return key === '-1' || key.startsWith('MetaVendor-')
}

function isHeadlessMonitorList() {
  return (
    availableMonitors.length === 1 &&
    availableMonitors[0].id === HEADLESS_MONITOR_ID
  )
}

function migrateHeadlessMonitorSettings(settings, originals) {
  if (!isHeadlessMonitorList()) return

  for (const settingName of PANEL_MONITOR_SETTINGS) {
    let current = getSettingsJson(settings, settingName)
    if (!current || typeof current !== 'object') continue
    if (HEADLESS_MONITOR_ID in current) continue

    const original = originals[settingName] || {}
    const sourceKeys = Object.keys(original).filter(
      (key) => key !== HEADLESS_MONITOR_ID,
    )
    if (sourceKeys.length === 0) continue

    // Prefer the most recent virtual-monitor entry (edits made directly in
    // RDP), otherwise fall back to a saved physical monitor's layout. This is
    // only a one-time seed for the stable headless id; later edits are stored
    // under that id directly.
    const metaKeys = sourceKeys.filter((key) => key.startsWith('MetaVendor-'))
    const sourceKey =
      metaKeys[metaKeys.length - 1] ||
      sourceKeys.find((key) => !isEphemeralMonitorKey(key)) ||
      sourceKeys[sourceKeys.length - 1]

    current[HEADLESS_MONITOR_ID] = original[sourceKey]
    setSettingsJson(settings, settingName, current)
  }
}

export function adjustMonitorSettings(settings) {
  const originals = {}
  if (isHeadlessMonitorList()) {
    for (const settingName of PANEL_MONITOR_SETTINGS) {
      const json = getSettingsJson(settings, settingName)
      if (json && typeof json === 'object') originals[settingName] = {...json}
    }
  }

  let updateSettings = (settingName) => {
    let monitorSettings = getSettingsJson(settings, settingName)
    if (
      !monitorSettings ||
      typeof monitorSettings !== 'object' ||
      Array.isArray(monitorSettings)
    )
      return
    let updatedSettings = {}

    Object.keys(monitorSettings).forEach((key) => {
      let initialKey = key

      if (key.match(/^\d{1,2}$/)) key = monitorIndexToId[key] || key

      updatedSettings[key] = monitorSettings[initialKey]
    })

    if (JSON.stringify(updatedSettings) !== JSON.stringify(monitorSettings))
      setSettingsJson(settings, settingName, updatedSettings)
  }

  PANEL_MONITOR_SETTINGS.forEach(updateSettings)

  migrateHeadlessMonitorSettings(settings, originals)

  for (const settingName of PANEL_MONITOR_SETTINGS) {
    let current = getSettingsJson(settings, settingName)
    if (!current || typeof current !== 'object') continue
    const ephemeralKeys = Object.keys(current).filter(isEphemeralMonitorKey)
    if (ephemeralKeys.length === 0) continue
    for (const key of ephemeralKeys) delete current[key]
    setSettingsJson(settings, settingName, current)
  }
}
