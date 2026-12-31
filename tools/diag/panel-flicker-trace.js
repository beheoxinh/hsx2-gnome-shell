// Diagnostic only: logs to the journal ("[FLK] ...") every shell-side event that
// can make the Dash to Panel bottom panel blink. Nothing here changes behavior.
//
// Looking Glass (Alt+F2 → lg → Evaluator), one line:
//   (await import('file:///home/alienware/.local/share/gnome-shell/extensions/alienware-hsx2coder-gnome@hsx2coder.github.com/tools/diag/panel-flicker-trace.js')).start()
// Stop:  (await import('file:///…/panel-flicker-trace.js')).stop()
// Read:  journalctl --user -b -o short-precise | grep '\[FLK\]'
//
// Lives until stop() or the next re-login. Re-hooks the panels itself after
// a Dash to Panel reset and after the suite is re-enabled (unlock).

import GLib from 'gi://GLib'
import St from 'gi://St'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'

const SUITE_UUID = 'alienware-hsx2coder-gnome@hsx2coder.github.com'
const STALL_TICK_MS = 200
const STALL_REPORT_MS = 400

let state = null

const log = (msg) => console.log(`[FLK] ${msg}`)

function monitorsSummary() {
  const lm = Main.layoutManager
  return lm.monitors
    .map(
      (m) =>
        `${m.index}:${m.width}x${m.height}+${m.x}+${m.y}@${m.geometry_scale}` +
        `${m.index === lm.primaryIndex ? '*' : ''}${m.inFullscreen ? 'F' : ''}`,
    )
    .join(' ')
}

function focusSummary() {
  const w = global.display.focus_window
  if (!w) return 'focus=none'
  return (
    `focus=${w.get_wm_class() ?? '?'} mon=${w.get_monitor()} ` +
    `fs=${w.is_fullscreen()} type=${w.get_window_type()}`
  )
}

function connect(obj, signal, fn) {
  const id = obj.connect(signal, fn)
  state.handlers.push([obj, id])
}

function hookPanels() {
  for (const [obj, id] of state.panelHandlers) {
    try {
      obj.disconnect(id)
    } catch {}
  }
  state.panelHandlers = []

  const panels = global.dashToPanel?.panels ?? []
  const pm = panels[0]?.panelManager
  // Prune wrapped PanelManagers from prior disable/enable cycles so they
  // aren't retained across lock/unlock while tracing.
  state.wrapped = state.wrapped.filter(([w]) => !w._disabled)
  if (pm && !pm.__flkWrapped) {
    const orig = pm._reset
    pm._reset = function (...args) {
      const t0 = GLib.get_monotonic_time()
      log(`DTP _reset begin (${monitorsSummary()})`)
      const ret = orig.apply(this, args)
      log(`DTP _reset end ${((GLib.get_monotonic_time() - t0) / 1000).toFixed(0)}ms`)
      if (state && !state.rehookIdleId) {
        state.rehookIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
          if (state) {
            state.rehookIdleId = 0
            hookPanels()
          }
          return GLib.SOURCE_REMOVE
        })
      }
      return ret
    }
    pm.__flkWrapped = true
    if (!state.wrapped.some(([w]) => w === pm))
      state.wrapped.push([pm, orig])
  }

  for (const p of panels) {
    const box = p.panelBox
    if (!box) continue
    const id = box.connect('notify::visible', () =>
      log(`panelBox mon=${p.monitor?.index} visible=${box.visible} ${focusSummary()}`),
    )
    state.panelHandlers.push([box, id])
  }
  log(`hooked ${panels.length} panel(s)`)
}

export function start() {
  if (state) {
    log('already running')
    return 'already running'
  }
  state = { handlers: [], panelHandlers: [], wrapped: [], stallId: 0, rehookTimeoutId: 0, rehookIdleId: 0, lastTick: 0 }

  const mm = global.backend.get_monitor_manager()
  connect(mm, 'monitors-changed', () =>
    log(`MonitorManager monitors-changed (before LM update: ${monitorsSummary()})`),
  )
  connect(mm, 'power-save-mode-changed', () =>
    log(`MonitorManager power-save-mode=${mm.power_save_mode}`),
  )
  connect(Main.layoutManager, 'monitors-changed', () =>
    log(`LayoutManager monitors-changed (${monitorsSummary()})`),
  )
  connect(global.display, 'in-fullscreen-changed', () =>
    log(`in-fullscreen-changed (${monitorsSummary()}) ${focusSummary()}`),
  )
  connect(global.display, 'workareas-changed', () => log('workareas-changed'))
  connect(St.TextureCache.get_default(), 'icon-theme-changed', () =>
    log('TextureCache icon-theme-changed'),
  )
  connect(St.ThemeContext.get_for_stage(global.stage), 'changed', () =>
    log('ThemeContext changed (stylesheet/theme reload)'),
  )
  connect(Main.overview, 'showing', () => log('overview showing'))
  connect(Main.overview, 'hidden', () => log('overview hidden'))
  connect(Main.sessionMode, 'updated', () =>
    log(`sessionMode updated -> ${Main.sessionMode.currentMode}`),
  )
  connect(Main.extensionManager, 'extension-state-changed', (_m, ext) => {
    log(`extension ${ext.uuid} state=${ext.state}`)
    if (ext.uuid === SUITE_UUID) {
      if (state.rehookTimeoutId) GLib.source_remove(state.rehookTimeoutId)
      state.rehookTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
        if (state) {
          state.rehookTimeoutId = 0
          hookPanels()
        }
        return GLib.SOURCE_REMOVE
      })
    }
  })

  // Main-thread stalls: a gap this long between 200 ms ticks means the shell
  // did not paint for that long (a frozen, then jumping, panel).
  state.lastTick = GLib.get_monotonic_time()
  state.stallId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STALL_TICK_MS, () => {
    const now = GLib.get_monotonic_time()
    const gap = (now - state.lastTick) / 1000
    if (gap > STALL_REPORT_MS) log(`main loop stall ~${gap.toFixed(0)}ms`)
    state.lastTick = now
    return GLib.SOURCE_CONTINUE
  })

  hookPanels()
  log(`started (${monitorsSummary()}) ${focusSummary()}`)
  return 'started'
}

export function stop() {
  if (!state) return 'not running'
  for (const [obj, id] of [...state.handlers, ...state.panelHandlers]) {
    try {
      obj.disconnect(id)
    } catch {}
  }
  for (const [pm, orig] of state.wrapped) {
    pm._reset = orig
    delete pm.__flkWrapped
  }
  if (state.stallId) GLib.source_remove(state.stallId)
  if (state.rehookTimeoutId) GLib.source_remove(state.rehookTimeoutId)
  if (state.rehookIdleId) GLib.source_remove(state.rehookIdleId)
  state = null
  log('stopped')
  return 'stopped'
}
