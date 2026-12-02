/*
 * "Kill Alone Process": find processes that an app left behind and that
 * nobody uses any more, so they can be terminated after the user confirms.
 *
 * What counts as left behind
 * --------------------------
 * GNOME starts every app it launches (dash, app grid, autostart, most
 * launchers) in its own systemd scope: app.slice/app-<launcher>-<id>-<pid>.scope,
 * where <pid> is the process that was launched. All helpers the app spawns
 * stay in that scope. A scope is abandoned only when ALL of these hold:
 *
 *   1. The launched process (<pid> in the scope name) no longer exists.
 *      Browsers and Electron apps move their main process to a second scope
 *      while their helpers stay in the first one; the main process is still
 *      alive then, so the helpers are kept.
 *   2. No process in the scope owns a window (minimized and other-workspace
 *      windows count), a tray icon (StatusNotifierItem), or belongs to an
 *      app GNOME Shell reports as running.
 *   3. Every process in the scope is orphaned: its parent is inside the same
 *      scope, or it was handed to the user's systemd / init after its real
 *      parent died. A process still parented by a live process elsewhere is
 *      in use by that process.
 *   4. The app is not a terminal emulator and not an autostart entry: work a
 *      user started from a terminal, and tray/background daemons that
 *      autostart, legitimately run without a window.
 *   5. No process in the scope is interactive or deliberately detached: it
 *      has no controlling terminal, does not ignore SIGHUP (nohup), is not a
 *      shell / ssh / tmux / screen, and belongs to this user.
 *
 * Flatpak scopes are skipped: the sandbox ends together with its app.
 *
 * Any doubt about a single process keeps the whole scope. The confirmation
 * dialog lists every scope before anything is signalled, and the scan is
 * repeated on confirm so only scopes that are still abandoned get killed.
 *
 * Zombies (state Z) are not handled: they hold no memory or CPU, only a pid,
 * and the only way to clear one is to end its parent, which is a live
 * program and often one in use. Re-sending SIGCHLD does not help either: the
 * kernel already sent it when the child died. Zombies inside an abandoned
 * scope go away with the scope.
 *
 * The scan runs on the shell's main loop, so it reads only what it must:
 * the few app scopes, and per-process files only for scopes that pass the
 * cheap name/pid checks. A full /proc walk took 50-80 ms there.
 */

import GLib from 'gi://GLib'
import Gio from 'gi://Gio'
import Shell from 'gi://Shell'

const SCOPE_RE = /^app-(.+)-(\d+)\.scope$/
// Prefixes launchers put in front of the desktop id in the scope name.
const LAUNCHER_PREFIXES = ['gnome-', 'flatpak-', 'kde-', 'xfce-']

// /proc comm values (cut by the kernel to 15 characters) of processes that
// are interactive or session plumbing; a scope containing one is kept.
const PROTECTED_NAMES = new Set([
  'systemd', 'gnome-shell', 'gnome-session-b', 'gnome-session-c',
  'gnome-session-s', 'dbus-daemon', 'dbus-broker', 'dbus-broker-lau',
  'Xwayland', 'pipewire', 'wireplumber', 'sshd', 'ssh', 'ssh-agent',
  'sudo', 'su', 'login', 'tmux: server', 'tmux', 'screen',
  'bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'nu',
])

const decoder = new TextDecoder()

function readText(path) {
  try {
    const [ok, raw] = GLib.file_get_contents(path)
    return ok ? decoder.decode(raw) : null
  } catch (_) {
    // the process exited between listing and reading
    return null
  }
}

// First whitespace-separated token of a /proc/<pid>/status line.
function statusField(text, key) {
  return text?.match(new RegExp(`^${key}:[ \\t]+(.*)$`, 'm'))?.[1].split(/\s+/)[0]
}

// Whole value: Name may contain spaces ("tmux: server").
function statusName(text) {
  return text?.match(/^Name:\t(.*)$/m)?.[1] ?? null
}

// comm in /proc/<pid>/stat can hold spaces and ')', so split after the last ')'.
function readStat(pid) {
  const text = readText(`/proc/${pid}/stat`)
  if (!text) return null
  const end = text.lastIndexOf(')')
  if (end < 0) return null
  const f = text.slice(end + 2).split(' ')
  // index = field number - 3 (see proc(5))
  return {
    state: f[0],
    ppid: parseInt(f[1]),
    tty: parseInt(f[4]),
  }
}

function listDir(path) {
  const names = []
  let enumerator
  try {
    enumerator = Gio.File.new_for_path(path).enumerate_children(
      'standard::name',
      Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
      null,
    )
    let info
    while ((info = enumerator.next_file(null)) !== null) names.push(info.get_name())
  } catch (_) {
    // missing directory: nothing to list
  } finally {
    try {
      enumerator?.close(null)
    } catch (_) { /* listing already read */ }
  }
  return names
}

function readPids(path) {
  const text = readText(path)
  if (!text) return []
  return text.split('\n').filter((l) => l).map((l) => parseInt(l)).filter((p) => p > 0)
}

function unescapeUnit(name) {
  return name.replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  )
}

// "gnome-org.foo.Bar" -> ["org.foo.Bar", "gnome-org.foo.Bar"]: the launcher
// prefix is optional and a desktop id may itself start with "gnome-".
function desktopIdCandidates(scopeApp) {
  const raw = unescapeUnit(scopeApp)
  const ids = []
  for (const prefix of LAUNCHER_PREFIXES) {
    if (raw.startsWith(prefix)) ids.push(raw.slice(prefix.length))
  }
  ids.push(raw)
  return ids
}

function lookupApp(appSystem, ids) {
  for (const id of ids) {
    const app = appSystem.lookup_app(`${id}.desktop`)
    if (app) return app
  }
  return null
}

function autostartIds() {
  const ids = new Set()
  const dirs = [GLib.get_user_config_dir(), ...GLib.get_system_config_dirs()]
  for (const dir of dirs) {
    for (const name of listDir(GLib.build_filenamev([dir, 'autostart']))) {
      if (name.endsWith('.desktop')) ids.add(name.slice(0, -'.desktop'.length))
    }
  }
  return ids
}

function dbusCall(bus, iface, path, method, params, replyType) {
  return new Promise((resolve, reject) => {
    Gio.DBus.session.call(
      bus, path, iface, method, params,
      replyType ? new GLib.VariantType(replyType) : null,
      Gio.DBusCallFlags.NO_AUTO_START,
      2000,
      null,
      (conn, res) => {
        try {
          resolve(conn.call_finish(res))
        } catch (e) {
          reject(e)
        }
      },
    )
  })
}

// Apps that closed their window but live on as a tray icon are in use.
async function trayIconPids() {
  const pids = new Set()
  let items
  try {
    const reply = await dbusCall(
      'org.kde.StatusNotifierWatcher',
      'org.freedesktop.DBus.Properties',
      '/StatusNotifierWatcher',
      'Get',
      new GLib.Variant('(ss)', ['org.kde.StatusNotifierWatcher', 'RegisteredStatusNotifierItems']),
      '(v)',
    )
    items = reply.recursiveUnpack()[0]
  } catch (_) {
    return pids // no tray host on this session
  }

  // entries are "busname", "busname/path" or "busname@/path"
  const names = new Set(items.map((i) => i.match(/^[^@/]+/)?.[0]).filter((n) => n))
  await Promise.all(
    [...names].map(async (name) => {
      try {
        const reply = await dbusCall(
          'org.freedesktop.DBus',
          'org.freedesktop.DBus',
          '/org/freedesktop/DBus',
          'GetConnectionUnixProcessID',
          new GLib.Variant('(s)', [name]),
          '(u)',
        )
        const pid = reply.deepUnpack()[0]
        if (pid > 0) pids.add(pid)
      } catch (_) {
        // the icon went away meanwhile
      }
    }),
  )
  return pids
}

// pids that are visibly in use: window owners, tray icons and apps the
// shell tracks as running.
async function pidsInUse() {
  const pids = await trayIconPids()
  for (const w of global.display.list_all_windows()) {
    const pid = w.get_pid()
    if (pid > 0) pids.add(pid)
  }
  for (const app of Shell.AppSystem.get_default().get_running()) {
    for (const pid of app.get_pids()) if (pid > 0) pids.add(pid)
  }
  return pids
}

// cgroup v2 directory of this user's app.slice, e.g.
// /sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice
function appSliceDir() {
  const line = readText('/proc/self/cgroup')?.split('\n').find((l) => l.startsWith('0::'))
  const m = line?.slice(3).match(/^(.*\/user@\d+\.service)\//)
  return m ? `/sys/fs/cgroup${m[1]}/app.slice` : null
}

function sessionInfo() {
  const selfPid = parseInt(GLib.file_read_link('/proc/self'))
  if (!Number.isInteger(selfPid) || selfPid <= 1)
    throw new Error('cannot determine own pid')

  const selfUid = statusField(readText(`/proc/${selfPid}/status`), 'Uid')
  if (!selfUid) throw new Error('cannot determine own uid')

  // gnome-shell and its ancestors are never signalled. The user's
  // systemd among them is where orphaned processes get re-parented.
  const ancestors = new Set([selfPid])
  const reapers = new Set([1])
  let status = readText(`/proc/${selfPid}/status`)
  for (let hops = 0; hops < 64; hops++) {
    const pid = parseInt(statusField(status, 'PPid'))
    if (!(pid > 1)) break
    ancestors.add(pid)
    status = readText(`/proc/${pid}/status`)
    if (statusName(status) === 'systemd') reapers.add(pid)
  }

  return { selfPid, selfUid, ancestors, reapers }
}

// Cheap pass on scope names only: rules (1) and (4), Flatpak.
function candidateScopes() {
  const sliceDir = appSliceDir()
  if (!sliceDir) return []

  const appSystem = Shell.AppSystem.get_default()
  let autostart = null
  const candidates = []

  for (const unit of listDir(sliceDir)) {
    const m = unit.match(SCOPE_RE)
    if (!m) continue

    // A Flatpak sandbox ends with its app (bwrap tears the pid namespace
    // down), so it cannot leave orphans; its scope number is an instance
    // id, not a pid, so rule (1) cannot be checked for it either.
    if (m[1].startsWith('flatpak-')) continue

    // (1) the launched process is still alive (possibly in another scope)
    if (GLib.file_test(`/proc/${m[2]}`, GLib.FileTest.EXISTS)) continue

    // (4) terminals and autostart entries run windowless work on purpose
    const ids = desktopIdCandidates(m[1])
    autostart ??= autostartIds()
    if (ids.some((id) => autostart.has(id))) continue
    const app = lookupApp(appSystem, ids)
    const categories = app?.app_info?.get_categories?.() ?? ''
    if (categories.split(';').includes('TerminalEmulator')) continue

    candidates.push({ unit, dir: `${sliceDir}/${unit}`, name: app?.get_name() ?? ids[0] })
  }

  return candidates
}

// Per-process pass: rules (2), (3) and (5). null keeps the scope.
function inspectScope(scope, session, inUse) {
  const pids = readPids(`${scope.dir}/cgroup.procs`)
  const members = new Set(pids)
  let rssKb = 0
  let count = 0

  for (const pid of pids) {
    // (2) owns a window or tray icon, or belongs to a running app
    if (inUse.has(pid) || session.ancestors.has(pid)) return null

    const stat = readStat(pid)
    const status = readText(`/proc/${pid}/status`)
    if (!stat || !status) continue // exited meanwhile
    if (stat.state === 'Z') continue // goes away with the scope

    // (3) a live parent outside the scope still uses it
    if (!members.has(stat.ppid) && !session.reapers.has(stat.ppid)) return null

    // (5) interactive, nohup'ed, shells/ssh/tmux, or someone else's
    const sigIgn = statusField(status, 'SigIgn')
    if (
      stat.tty !== 0 ||
      (sigIgn && (parseInt(sigIgn, 16) & 1) !== 0) ||
      PROTECTED_NAMES.has(statusName(status)) ||
      statusField(status, 'Uid') !== session.selfUid
    )
      return null

    rssKb += parseInt(statusField(status, 'VmRSS')) || 0
    count++
  }

  return count ? { unit: scope.unit, name: scope.name, count, rssKb } : null
}

/**
 * @returns {Promise<{unit: string, name: string, count: number, rssKb: number}[]>}
 *          abandoned scopes, largest memory first
 */
export async function scanAloneProcesses() {
  const candidates = candidateScopes()
  // Usually empty: every app scope still has its launched process.
  if (!candidates.length) return []

  const session = sessionInfo()
  const inUse = await pidsInUse()
  return candidates
    .map((scope) => inspectScope(scope, session, inUse))
    .filter((scope) => scope)
    .sort((a, b) => b.rssKb - a.rssKb)
}

/**
 * Stop each scope through systemd: SIGTERM to every process in its cgroup,
 * then SIGKILL once the scope's own stop timeout runs out. systemd does the
 * escalation, so nothing here has to outlive a lock/unlock cycle, and a
 * recycled pid outside the cgroup can never be hit.
 */
export function stopScopes(units) {
  for (const unit of units) {
    Gio.DBus.session.call(
      'org.freedesktop.systemd1',
      '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager',
      'StopUnit',
      new GLib.Variant('(ss)', [unit, 'replace']),
      null,
      Gio.DBusCallFlags.NONE,
      -1,
      null,
      (conn, res) => {
        try {
          conn.call_finish(res)
        } catch (e) {
          // NoSuchUnit: the scope already ended on its own
          if (Gio.DBusError.get_remote_error(e) !== 'org.freedesktop.systemd1.NoSuchUnit')
            console.log(`DTP: could not stop ${unit}: ${e.message}`)
        }
      },
    )
  }
}
