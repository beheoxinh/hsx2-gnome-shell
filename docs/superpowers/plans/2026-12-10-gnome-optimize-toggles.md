# Gnome Optimize Toggles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Gnome Optimize prefs page into per-user, reversible optimization toggles with "Apply recommended" and "Restore all", and fold the frame probe into a collapsed section at the bottom.

**Architecture:** Prefs-only. A declarative catalog (`catalog.js`) lists items. Each item is a list of actions of three kinds: `gsetting`, `unit` and `cursor`. `actions.js` (pure, backends injected) reads status, applies and restores with a write-ahead snapshot in the GCM key `optimize-snapshot`. `backends.js` holds the real Gio/D-Bus/file backends, and `cursor.js` builds a still copy of an Xcursor theme. `prefs.js` draws the page. Nothing new runs inside gnome-shell.

**Tech Stack:** GJS (ESM), Gio.Settings, systemd user manager over D-Bus (`org.freedesktop.systemd1`), GTK4/libadwaita prefs, plain-gjs tests (`tests/run.js`), headless testbed (`.git/claude-wip/testbed/shield.sh`).

**Spec:** `docs/superpowers/specs/2026-12-10-gnome-optimize-toggles-design.md` (approved 2026-12-10).

## Global Constraints

- No new code runs in gnome-shell; every new file is imported only from prefs (spec G8, AGENT.md §5.1/§5.2).
- Every change is per-user and reversible; the prior value is saved before the first write (spec G5).
- Never touch CPU power, fans, GPU, kernel, PPD, IBus or `ibus-engine-ktelex` (spec §2).
- UI strings in English through `gettext as _` (spec §3).
- No key name may exist in two schema ids (AGENT.md §1.2 rule 2).
- All D-Bus and file I/O in prefs is async (spec §3).
- Tests never write the user's real dconf or systemd state: gsettings tests use `Gio.memory_settings_backend_new()`, units use a fake backend, files use a `GLib.dir_make_tmp` directory.
- Commit per task on `perf/lock-unlock-smoothness`; no push, no merge.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Full suite command: `gjs -m tests/run.js` with no arguments (a sorted glob breaks `test-nautilus-context`, which existed before this plan).
- `./tools/check-all.sh` must print `ALL CHECKS PASSED` at the end of every task.

## Rulings made while planning (from findings after the spec)

- **`autostart` kind dropped.** FACT: `evolution-alarm-notify.service` is `WantedBy=gnome-session-services.target` and the desktop file has `X-systemd-skip=true`, so an autostart override would not stop it. `no-calendar-reminders` uses `unit` with `mode: 'mask'` instead. Spec §5.4 left the mechanism to the builder.
- **`backends.js` added** next to the four spec files. It keeps `actions.js` free of Gio, so `actions.js` can be tested with fakes.
- **No snapshot on a non-gsetting action.** When an item is applied but has no snapshot (the user set it up that way before), restore cannot know the old state of a unit or a cursor theme. Such items show the switch on and insensitive, with the subtitle "Already set this way before Gnome Optimize: nothing to restore". `gsetting`-only items follow spec §5.4 (`reset`).
- **A stale snapshot entry is dropped.** If the live value of an action no longer equals its target (the user changed it elsewhere), that action's snapshot entry is removed when status is read. "Restore all" therefore never undoes a later choice the user made.
- **Snapshot entries are self-describing.** Each entry stores everything needed to restore it (schema, dir alias, key, GVariant type and prior value; or unit, mode and prior state; or prior theme). Restore still works if a later version drops the item from the catalog.

## Review Focus

1. Prefs window closed while an apply is in flight → the write-ahead snapshot lets the next window show "partly applied" and restore it. Test in Task 1.
2. A module's schema dir is missing (topbar module removed) → its items show as unavailable with a reason, and nothing throws. Tests in Task 1 (status) and Task 4 (`open` returns `null`).
3. A key changed elsewhere after apply → the switch turns off and the stale snapshot entry is dropped. Restoring other items leaves that key alone. Test in Task 1.
4. A snapshot entry whose item id is no longer in the catalog → "Restore all" still restores it. Test in Task 1.
5. A cursor theme whose animated names are symlinks (`watch` → `wait`) → every such name is still in the generated theme. Test in Task 3.

---

### Task 1: Snapshot key and the `gsetting` action

**Files:**
- Modify: `modules/alienware-gnome-customizer-manager@hsx2coder/schemas/org.gnome.shell.extensions.gnome-customizer-manager.gschema.xml` (add key), then recompile `gschemas.compiled` in the same dir
- Create: `modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/actions.js`
- Test: `tests/test-optimize-actions.js`

**Interfaces:**
- Produces:
  - `parseSnapshot(text: string) → object` (bad JSON or a non-object → `{}`);
  - `settingsStore(settings) → {read, write}` over the GCM key `optimize-snapshot` (`get_string`/`set_string` with the key as a literal, so the static checks see it; no Gio import);
  - `class Optimizer({catalog: Item[], store: {read(): string, write(text: string): void}, backends: {settings, units, cursor}})` with:
    - `async status(item) → {applied: bool, partial: bool, available: bool, reason: string|null, restorable: bool}`;
    - `async apply(item)` (on error: rolls back, then throws `Error` with a user-facing message);
    - `async restore(item)`;
    - `async applyRecommended() → {done: string[], failed: {id, message}[]}`;
    - `async restoreAll() → {done: string[], failed: {id, message}[]}`.
  - `Item` = `{id, group, title, subtitle, tradeoff, loss: 'none'|'look'|'function', evidence: {kind: 'here'|'testbed'|'none', text}, recommended: bool, stats?: string, actions: Action[]}`.
  - `Action` = `{kind: 'gsetting', schema, dir: 'gcm'|'topbar'|null, key, type, target}` | `{kind: 'unit', unit, mode: 'disable'|'mask'}` | `{kind: 'cursor'}`.
  - `settings` backend: `open(schema, dir) → {has(key), get(key) → JS value, isUserSet(key), set(key, type, value), reset(key)} | null`.
- Snapshot shape: `{"<item id>": [{"i": <action index>, ...self-describing prior}]}`.

- [ ] **Step 1: Add the key**

  Add to the GCM schema, after `frame-probe-next-login`:
  - name `optimize-snapshot`, type `s`, default `'{}'`;
  - summary "Gnome Optimize: values before each change";
  - description "Written by the preferences before the first change of each item, read by Restore. JSON."

  Run `glib-compile-schemas modules/alienware-gnome-customizer-manager@hsx2coder/schemas`.

- [ ] **Step 2: Write the failing tests** in `tests/test-optimize-actions.js`. The fake settings backend keeps `{value, userSet, default}` per key and counts writes. Tests:
  - `gsetting apply sets the target and saves the prior first`. Store-write order: the snapshot is written before the first `set`.
  - `gsetting restore of a default key resets it`: `isUserSet` false before apply → after restore `reset` was called and `isUserSet` is false.
  - `gsetting restore of a user value writes it back`: prior 2 set by the user → restore writes 2 and `isUserSet` is true.
  - `applying twice keeps the first snapshot`.
  - `a failing second action rolls back the first and drops the snapshot`: the item has two gsetting actions and the fake throws on the second `set` → the first key is back to its prior value, the item has no snapshot entry, and `apply` throws.
  - `a key changed elsewhere turns the item off and drops its stale entry` (Review Focus 3).
  - `an apply cut off after the snapshot write shows partly applied and restores` (Review Focus 1). The fake's second `set` returns a promise that never resolves. A new `Optimizer` over the same store reports `partial: true, restorable: true`, and `restore` returns both keys.
  - `restoreAll restores an entry whose item left the catalog` (Review Focus 4).
  - `applied without a snapshot: a gsetting-only item resets on restore`.
  - `parseSnapshot rejects bad JSON and non-objects`.
  - `a missing schema or key makes the item unavailable with a reason` (Review Focus 2): the fake `open` returns `null` → `available: false`, `reason` names the schema; `apply` throws without writing anything.
  - `settingsStore round-trips optimize-snapshot`: GCM schema from the module dir on `Gio.memory_settings_backend_new()`.

- [ ] **Step 3: Run and watch them fail**

  Run: `gjs -m tests/run.js x tests/test-optimize-actions.js`
  Expected: `load error` (module not found), then after a stub: FAIL on each case.

- [ ] **Step 4: Implement `actions.js`** for `gsetting`, with the snapshot rules above and the planning rulings. Compare values with a deep equality on unpacked JS values (`JSON.stringify` is enough for the types used: `b`, `i`, `s`, `as`). Units and cursor stay as `throw new Error('not implemented')` until Tasks 2–3.

- [ ] **Step 5: Run the tests**

  Run: `gjs -m tests/run.js x tests/test-optimize-actions.js`
  Expected: all PASS.

  Then run `./tools/check-all.sh`. Expected: `ALL CHECKS PASSED` (`settingsStore` is the reader the dead-keys check looks for).

- [ ] **Step 6: Commit**: `feat(gnome-optimize): snapshot key and gsetting actions`.

### Task 2: The `unit` action (disable and mask)

**Files:**
- Modify: `subsystems/optimize/actions.js`
- Test: `tests/test-optimize-actions.js`

**Interfaces:**
- Consumes: `Optimizer` and the snapshot format from Task 1.
- Produces: the `units` backend contract:
  - `state(unit) → Promise<{fileState: string, active: bool, memoryBytes: number|null, cpuNs: number|null} | null>`, where `null` means no such unit;
  - `stop(unit)`, `start(unit)`, `disable(unit)`, `enable(unit)`, `mask(unit)`, `unmask(unit)`, each returning `Promise<void>`.

- [ ] **Step 1: Write the failing tests**
  - `unit disable: stops and disables; restore enables and starts when it was enabled and active`;
  - `unit mask: masks and stops; restore unmasks and starts when it was active`;
  - `unit already disabled and inactive without snapshot: applied, not restorable` (ruling);
  - `missing unit: item unavailable with a reason`;
  - `remote desktop item: gsetting then unit; a unit failure rolls the gsettings back`.

  Applied means: for `disable`, `fileState` is not `enabled` and the unit is not active; for `mask`, `fileState` is `masked`.

- [ ] **Step 2: Run, watch fail.** Run: `gjs -m tests/run.js x tests/test-optimize-actions.js`. Expected: the new cases FAIL with "not implemented".
- [ ] **Step 3: Implement** the unit action. The snapshot entry is `{i, unit, mode, fileState, active}`.
- [ ] **Step 4: Run.** Expected: all PASS; then `./tools/check-all.sh` passes.
- [ ] **Step 5: Commit**: `feat(gnome-optimize): systemd user unit actions`.

### Task 3: Still cursor theme

**Files:**
- Create: `subsystems/optimize/cursor.js`
- Modify: `subsystems/optimize/actions.js` (the `cursor` action)
- Test: `tests/test-optimize-cursor.js`

**Interfaces:**
- Produces:
  - `frameCounts(bytes: Uint8Array) → Map<nominalSize, count>` (empty Map when the bytes are not Xcursor);
  - `firstFrames(bytes) → Uint8Array | null`: `null` when no size has more than one image; otherwise an Xcursor file with the first image chunk (in TOC order) of each nominal size. Comment chunks are dropped. Image chunks are copied byte for byte (36-byte header + width·height·4).
  - `async buildStillTheme({base, searchDirs: string[], outRoot: string}) → {name: string, animated: number}`;
  - `findThemeDir(base, searchDirs) → string | null`;
  - `isStillTheme(name, outRoot) → {base} | null` (reads the marker).
  - `cursor` backend for actions: `current() → {theme, userSet}`, `set(theme)`, `reset()`, `build(base) → {name, animated}`, `remove(name)`, `info(theme) → {animated: number, stillOf: string|null, stale: bool}`.

- [ ] **Step 1: Write the failing tests.** Build Xcursor bytes in the test with a small writer: magic `Xcur`, header 16, version `0x10000`, TOC entries `(0xfffd0002, size, pos)`, 2×2 images, delay 50. Tests:
  - `frame counts per nominal size`: 3 frames at 24, 3 at 32 → `{24: 3, 32: 3}`.
  - `first frames keeps the first image of each size in TOC order`: compare the output chunk bytes with the input's first chunks; `frameCounts` of the output is `{24: 1, 32: 1}`.
  - `a still file gives null`.
  - `buildStillTheme writes animated files, symlinks to animated files, index.theme and the marker` (Review Focus 5). In a tmp dir, the base theme has `wait` (animated), `watch → wait` (symlink), `left_ptr` (still) and `hand → left_ptr`. The output has `wait` (1 frame) and `watch` (a symlink to `wait`), and has neither `left_ptr` nor `hand`. `index.theme` contains `Inherits=<base>`; the marker `.gnome-optimize` holds `{"base": "<base>"}`.
  - `a theme without animation builds nothing`: `animated: 0`, no directory created.
  - `cursor action: apply switches to <base>-static, restore switches back and removes the dir`.

- [ ] **Step 2: Run, watch fail.** Run: `gjs -m tests/run.js x tests/test-optimize-cursor.js`. Expected: load error, then FAILs.
- [ ] **Step 3: Implement** `cursor.js` with `DataView` (little-endian) and the `cursor` action in `actions.js`.
  - Search dirs, in order: `GLib.get_user_data_dir()/icons`, `~/.icons`, then each of `GLib.get_system_data_dirs()` + `/icons`.
  - Output root: `GLib.get_user_data_dir()/icons`.
  - The generated name is `<base>-static`.
  - A symlink whose resolved file is animated becomes a symlink to the basename of that resolved file.
- [ ] **Step 4: Run.** Expected: all PASS.
- [ ] **Step 5: Cross-check with an independent reader** (read-only, no system change). Build the still theme of the real `hsx2-cursor` into a tmp root with a one-off gjs script in the scratchpad. Then load `wait` at size 24 from that root with libXcursor through Python ctypes (`XcursorLibraryLoadImages`, `XCURSOR_PATH=<tmp root>`). Expected: `nimage == 1` for `wait`, `progress` and `watch`; `nimage > 1` for the same names from the original theme. If libXcursor is not installed, record that in the ledger and rely on Step 4.
- [ ] **Step 6: Commit**: `feat(gnome-optimize): still copy of an animated cursor theme`.

### Task 4: Real backends

**Files:**
- Create: `subsystems/optimize/backends.js`
- Test: `tests/test-optimize-backends.js`

**Interfaces:**
- Produces `createBackends({moduleDir: string, backend?: Gio.SettingsBackend}) → {settings, units, cursor}` that fulfils the contracts of Tasks 1–3.
  - `settings.open(schema, dir)`: `dir` `'gcm'` → `<moduleDir>/schemas`; `'topbar'` → `<moduleDir>/../alienware-topbar@hsx2coder/schemas`; `null` → the default source. Look up the schema with `Gio.SettingsSchemaSource.new_from_directory(dir, default, false)`; return `null` when the dir or the schema is missing. Pass `backend` through to `new Gio.Settings({settings_schema, backend})`.
  - `units`: `Gio.DBusProxy`-free calls with `Gio.DBus.session.call` to `org.freedesktop.systemd1` / `/org/freedesktop/systemd1` / `org.freedesktop.systemd1.Manager`:
    - `GetUnitFileState` and `LoadUnit`, then `Properties.GetAll` for `ActiveState`, `MemoryCurrent` and `CPUUsageNSec`. A `MemoryCurrent` of 2^64−1 means `null`.
    - `StopUnit`/`StartUnit` (mode `replace`).
    - `DisableUnitFiles(files, false)`, `EnableUnitFiles(files, false, false)`, `MaskUnitFiles(files, false, false)` and `UnmaskUnitFiles(files, false)`, each followed by `Reload`.
    - `NoSuchUnit` → `state` returns `null`.
    - Reference: `modules/alienware-dash-to-panel@hsx2coder/aloneProcesses.js:369`.
  - `cursor`: `org.gnome.desktop.interface cursor-theme` through the same `settings.open`, plus `cursor.js` with the real dirs.

- [ ] **Step 1: Write the failing tests** (memory backend only; no D-Bus, no real dconf):
  - `settings.open finds the GCM schema in the module dir and round-trips set/reset/isUserSet`;
  - `settings.open returns null for a missing dir and for a missing schema` (Review Focus 2);
  - `settings.open with dir null finds org.gnome.desktop.interface`.
- [ ] **Step 2: Run, watch fail.** Run: `gjs -m tests/run.js x tests/test-optimize-backends.js`. Expected: load error.
- [ ] **Step 3: Implement** `backends.js`.
- [ ] **Step 4: Run.** Expected: PASS. Then run a read-only smoke from the scratchpad: `units.state('gnome-remote-desktop.service')` and `units.state('evolution-alarm-notify.service')`. Expected: `fileState` `enabled` / `disabled`, `active: true`, numbers present.
- [ ] **Step 5: Unit write path against a self-test unit.** This changes the live user manager for about 1 minute, so ask the user first with AskUserQuestion: create `~/.config/systemd/user/gnome-optimize-selftest.service` (`ExecStart=/usr/bin/sleep infinity`, `[Install] WantedBy=default.target`), run `Reload`, then drive disable/enable/mask/unmask/start/stop through `units`, then remove the file and `Reload`. Expected: each `state` matches. Afterwards `systemctl --user cat gnome-optimize-selftest.service` reports "No files found". If the user declines, record it in the ledger; the write path is then covered by the fake tests only.
- [ ] **Step 6: Commit**: `feat(gnome-optimize): settings, systemd and cursor backends`.

### Task 5: The catalog

**Files:**
- Create: `subsystems/optimize/catalog.js`
- Test: `tests/test-optimize-catalog.js`

**Interfaces:**
- Produces `CATALOG: Item[]` and `GROUPS: {id, title}[]` in page order: `effects` "Effects & overview", `topbar` "Top bar", `pointer` "Pointer", `services` "Background services".

- [ ] **Step 1: Write the failing tests:**
  - `every gsetting action names a key that exists, with the declared type`. Open each action through `createBackends({backend: memory})`; skip system schemas that are absent on the machine (Tracker3), but report them in the test name output.
  - `ids are unique and every item has title, tradeoff, loss, evidence`;
  - `recommended follows the spec rule`: `recommended ⇒ loss !== 'function' && (evidence.kind !== 'none' || loss === 'none')`;
  - `targets are inside the schema range`: `animation` 4 is within 0–8.
- [ ] **Step 2: Run, watch fail.** Run: `gjs -m tests/run.js x tests/test-optimize-catalog.js`.
- [ ] **Step 3: Write the catalog**: the 10 items of spec §5.2 with these exact values:

  | id | actions | loss | recommended now |
  |---|---|---|---|
  | `animation-faster` | gsetting GCM `animation` `i` 4 | look | false (Task 7 decides) |
  | `no-app-grid-workspaces` | gsetting GCM `workspaces-in-app-grid` `b` false | look | false (Task 7) |
  | `overview-search-apps-only` | gsetting `org.gnome.desktop.search-providers` `disable-external` `b` true | function | false |
  | `sysmon-slower` | gsetting topbar `org.gnome.shell.extensions.system-monitor-next-applet` `net-refresh-time` `i` 2000 and `cpu-refresh-time` `i` 3000 | look | false (Task 7) |
  | `clone-bars-no-status` | gsetting topbar `org.gnome.shell.extensions.alienware-topbar` `clone-show-tray` `b` false | function | false |
  | `still-busy-pointer` | cursor | look | true |
  | `index-not-on-battery` | gsetting `org.freedesktop.Tracker3.Miner.Files` `index-on-battery` `b` false | function | false |
  | `index-personal-folders` | gsetting same schema `index-recursive-directories` `as` `['&DESKTOP','&DOCUMENTS','&DOWNLOAD','&MUSIC','&PICTURES','&VIDEOS']` | function | false |
  | `no-calendar-reminders` | unit `evolution-alarm-notify.service` mask | function | false (stats: same unit) |
  | `no-remote-desktop` | gsetting `org.gnome.desktop.remote-desktop.rdp` `enable` `b` false, gsetting `org.gnome.desktop.remote-desktop.vnc` `enable` `b` false, unit `gnome-remote-desktop.service` disable | function | false (stats: same unit) |

  Evidence and trade-off texts follow spec §5.2, in English.
- [ ] **Step 4: Run.** Expected: PASS; `./tools/check-all.sh` passes. A key-usage check flagging a catalog key would mean the catalog uses `get_*('<key>')` literals: keep keys as data only.
- [ ] **Step 5: Commit**: `feat(gnome-optimize): catalog of the first ten toggles`.

### Task 6: The page

**Files:**
- Create: `subsystems/optimize/prefs.js`
- Modify: `subsystems/frame-probe/prefs.js` (export `buildFrameProbeSection(settings) → {widgets: Gtk.Widget[], destroy(): void}`; `buildFrameProbePage` is removed)
- Modify: `modules/alienware-gnome-customizer-manager@hsx2coder/prefs.js:142-148` (the `gnome-optimize` section calls `buildOptimizePage(settings, this.path)`)
- Test: the prefs harness `.git/claude-wip/prefs-harness/run.js` (copy to the scratchpad as before)

**Interfaces:**
- Consumes: `CATALOG`, `GROUPS`, `Optimizer`, `createBackends`, `buildFrameProbeSection`.
- Produces: `buildOptimizePage(settings: Gio.Settings, moduleDir: string, opts?: {backends}) → Adw.PreferencesPage` (`opts.backends` only for the harness; the GCM prefs passes two arguments).

- [ ] **Step 1: Extend the prefs harness first** (it is the test for this task). New cases with fake backends injected through `opts.backends`:
  - the page's first group is the header with the two buttons; the last group holds one collapsed `Adw.ExpanderRow` titled "Measure before/after (frame probe)" whose rows include Duration, Status and Results;
  - one row per catalog item, grouped by `GROUPS`; a recommended item shows the "Recommended" badge;
  - toggling a row on calls `apply`; the switch follows a key change made from outside;
  - "Apply recommended (N)" shows N = the number of recommended items not applied, and is insensitive at 0; "Restore all" is insensitive without a snapshot;
  - an apply error shows on the row subtitle and leaves the switch off.
- [ ] **Step 2: Run the harness, watch fail.**
- [ ] **Step 3: Implement** `optimize/prefs.js` and the probe section refactor (spec §5.6):
  - switch changes go through `Optimizer`, never straight to settings;
  - stats rows read `units.state` once per page map;
  - every `settings.connect` is undone on page `destroy`;
  - dialogs are `Adw.AlertDialog` with the item list and trade-offs.
- [ ] **Step 4: Run** the harness and `gjs -m tests/run.js` (full). Expected: harness ALL PASSED; suite all pass; `./tools/check-all.sh` passes.
- [ ] **Step 5: Commit**: `feat(gnome-optimize): toggles page with the probe folded at the bottom`.

### Task 7: Testbed measurements and the final evidence

**Files:**
- Create: `.git/claude-wip/testbed/probe/opt-ab.js` (not committed)
- Modify: `subsystems/optimize/catalog.js` (evidence text, `recommended`)
- Modify: `docs/just-perfection.md` (settings map: `optimize-snapshot`, the page), `docs/superpowers/specs/2026-12-10-gnome-optimize-toggles-design.md` (measured numbers in §5.2)

- [ ] **Step 1: Write `opt-ab.js`** from the `probe/fp-minors.js` pattern (PRE chunk, `//---`, END chunk). For a state S given by `SET`, it requests a 60 s frame-probe run. During the run it opens and closes the overview 10 times (2.5 s apart), then the app grid 10 times. It prints the result's `late.sumMs`, `late.count` and frames, plus the idle frames/s over the last 10 s, with no animation running.
- [ ] **Step 2: Run 3 times per state**, one shell at a time, checking the live dconf mtime and `LockedHint=no` before and after:
  - `animation` 1 vs 4;
  - `workspaces-in-app-grid` true vs false;
  - `net/cpu-refresh-time` 1000/1500 vs 2000/3000 (idle frames/s with the system monitor shown).

  Command per run (same form as the FP10-minors run): `IDLE=75 SET="<dconf path>=<value>" PRE=probe/opt-ab.js END=probe/fp/end.js bash ./shield.sh OPT-<item>-<state>-<n> 0`.
- [ ] **Step 3: Apply the rule** of spec §5.3: an effect means the median drops by at least 20% and the min–max ranges do not overlap. Set `recommended` and the evidence text ("Measured on the testbed: …" or "Measured on the testbed: no difference"). The catalog test from Task 5 must still pass.
- [ ] **Step 4: Round trip on the testbed.** In an END chunk (it runs inside the testbed shell, on its isolated bus and dconf): `dconf dump /`, apply every gsetting and cursor item through `Optimizer` + `createBackends`, restore all, `dconf dump /` again. Expected: the two dumps are identical except `optimize-snapshot`, and the generated `-static` theme dir is gone. Unit items are skipped and printed as skipped when `units.state` fails: INFERENCE, the testbed bus has no systemd user manager; the chunk records which case happened. Unit round trips rest on Task 2's fakes and Task 4 step 5.
- [ ] **Step 5: Update the docs**, run the full suite and `./tools/check-all.sh`, then commit: `feat(gnome-optimize): measured evidence for the toggles`.

---

Acceptance (spec §7): AC1 → Task 6 harness; AC2 → Tasks 1–3 tests + Task 7 step 4; AC3 → `git diff --stat` touches no shell file (`extension.js`, `subsystem.js`, `controller.js`, `recorder.js`); AC4 → Task 5 rule test + Task 7; AC5 → every task's last step.
