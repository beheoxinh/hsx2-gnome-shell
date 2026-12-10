# Keyboard Shortcut quick keys Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add three options to the Keyboard Shortcut page, each with a key the user can change: clipboard history (Super+V), task manager (Ctrl+Shift+Esc) and always on top (Shift+Super+T).

**Architecture:**
- Clipboard and always-on-top add their key to a key that already exists: `clipboard-indicator toggle-menu` and wm `always-on-top`.
- Task manager is bound by the shell, like the area screenshot key.
- All three reuse the planner's conflict clearing and the ledger's undo.

**Tech Stack:**
- GJS ESM on GNOME Shell 50.6 (Wayland).
- GSettings.
- Adw 1.9 for prefs.
- Bare `gjs -m tests/run.js` for unit tests.
- Headless testbed (`.git/claude-wip/testbed/shield.sh`).

**Spec:** `docs/superpowers/specs/2026-12-10-keyboard-quick-keys-design.md` (addendum to `docs/superpowers/specs/2026-12-10-keyboard-shortcut-design.md`)

M = `modules/alienware-gnome-customizer-manager@hsx2coder`, K = `M/subsystems/keyboard`.

## Global Constraints

- Every rule of the base spec stays: undo only what the feature changed (G3), one ledger entry per element or key, failsafe per option (§5.7).
- AGENT.md §5.1 idle zero cost: no timers or polling, signal handlers only. AGENT.md §5.2 no leaks: every binding and signal is removed on stop/disable.
- UI copy is English. Option and status rows are plain text (`use_markup` off).
- Defaults:

  | Key | Default |
  |---|---|
  | `keyboard-clipboard-history-key` | `['<Super>v']` |
  | `keyboard-task-manager-key` | `['<Control><Shift>Escape']` |
  | `keyboard-always-on-top-key` | `['<Shift><Super>t']` |
  | The three switches | `false` |

- Task manager apps in this order: `io.missioncenter.MissionCenter.desktop`, then `org.gnome.SystemMonitor.desktop`.
- Problem texts, verbatim:

  | Option | Text |
  |---|---|
  | clipboard | `Turn on Top Bar: the clipboard history is part of it` |
  | clipboard | `Turn on keyboard shortcuts in Top Bar, Clipboard` |
  | task-manager | `Install Mission Center or System Monitor` |
  | key options | `Same key as "<title>"` |
  | dialog body | `Already used by "<title>"` |

- Tests never touch the real session settings: fakes, memory backend, or the testbed only.
- Testbed runs only through shield.sh, never two at once. Check live dconf mtime, `LockedHint`, `/dev/input` count and the single `ibus-engine-ktelex` before and after each run.
- After any schema edit, rebuild `gschemas.compiled` with `glib-compile-schemas M/schemas`.
- `./tools/check-all.sh` prints `ALL CHECKS PASSED`.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push.

## Review Focus

1. Key changed while the option is on (Super+V → Super+C). Expected: the old key is back in `toggle-message-tray`, and `toggle-menu` keeps only the new key. Owned by Task 3, test 'clipboard key change while on'.
2. Two key options hold the same key (written by hand in dconf, bypassing prefs). Expected: the later option shows a problem, and repeated passes write nothing. Owned by Task 3, test 'same key twice: the later option waits'.
3. Top Bar is turned off while clipboard is on. Expected: the status follows through a watched key, and the changes stay. Owned by Task 3, tests 'top bar off: clipboard problem but changes kept' and 'watchedKey: clipboard conditions'.
4. A key that was already in the target before the option was turned on. Expected: the key stays there when the option is turned off. Owned by Task 2 'clipboard, key already in target' and Task 3 'key already in target stays after off'.
5. Mission Center is uninstalled. Expected: the press falls back to System Monitor; with neither app, the status shows the problem. Owned by Task 4 (the lookup order comes from `TASK_MANAGER_APPS`, tested in Task 1) and the Task 6 testbed case 5.

---

### Task 1: Keys, options and key rules

**Files:**
- Modify: `M/schemas/org.gnome.shell.extensions.gnome-customizer-manager.gschema.xml` (+ `gschemas.compiled`)
- Modify: `K/rules.js`, `K/planner.js` (opts shape only), `K/controller.js` (opts shape only)
- Test: `tests/test-keyboard-rules.js`, `tests/test-keyboard-planner.js`, `tests/test-keyboard-controller.js` (opts shape only)

**Interfaces:**
- Produces in `rules.js`:
  - `KEYS` adds these keys:

    | Name | GSettings key |
    |---|---|
    | `clipboard` | `'keyboard-clipboard-history'` |
    | `clipboardKey` | `'keyboard-clipboard-history-key'` |
    | `taskManager` | `'keyboard-task-manager'` |
    | `taskManagerKey` | `'keyboard-task-manager-key'` |
    | `alwaysOnTop` | `'keyboard-always-on-top'` |
    | `alwaysOnTopKey` | `'keyboard-always-on-top-key'` |

  - `OPTIONS` items are `{id, key, title, accelKey?, target?}` (frozen). Order: ctrl-shift, caps, screenshot, super, clipboard, task-manager, always-on-top.
  - Titles:

    | id | Title |
    |---|---|
    | ctrl-shift | `'Ctrl+Shift switches input source'` |
    | caps | `'Caps Lock switches input source'` |
    | screenshot | `'Area screenshot key'` |
    | super | `'Super opens the app grid'` |
    | clipboard | `'Clipboard history'` |
    | task-manager | `'Task manager'` |
    | always-on-top | `'Keep window on top'` |

  - `accelKey` is set on screenshot (`KEYS.screenshotKey`) and the three new options.
  - `target` is `CLIPBOARD_TOGGLE` for clipboard and `ALWAYS_ON_TOP` for always-on-top.
  - `CLIPBOARD_TOGGLE = {schema: 'org.gnome.shell.extensions.clipboard-indicator', dir: 'alienware-topbar@hsx2coder', path: null, key: 'toggle-menu'}`
  - `ALWAYS_ON_TOP = {schema: 'org.gnome.desktop.wm.keybindings', dir: null, path: null, key: 'always-on-top'}`
  - `TASK_MANAGER_APPS = ['io.missioncenter.MissionCenter.desktop', 'org.gnome.SystemMonitor.desktop']`
  - `KEY_OPTIONS`: the `OPTIONS` that have `accelKey`.
  - `optsFrom(getStrv: (key) => string[]) → {arm: string[], keys: {[id]: string|null}}`. `keys[id]` is `getStrv(accelKey)[0] ?? null`.
  - `keyProblem(accel: string|null) → 'Choose a key' | 'The key needs Ctrl, Alt or Super' | null`.
  - `sameKeyAs(id, keys, ids: string[]) → string|null`: the first id in `ids` (not `id`) whose key has the same `normalizeAccel` as `keys[id]`. A null or unparsable key matches nothing.
  - `bindingForbids(id, accel, opts)`: for a key option, true when `normalizeAccel(accel) === normalizeAccel(opts.keys?.[id])`.
- Planner and controller read `opts.keys.screenshot` where they read `opts.screenshotKey` today.

- [ ] **Step 1: Write the failing tests** in `tests/test-keyboard-rules.js`:
  - Replace the 'option order' assertions with the 7-id order and the 7 keys.
  - Add these tests. Read the schema defaults the way the existing ARM_DEFAULT schema test does.

```js
['quick keys: options', () => {
    eq(KEY_OPTIONS.map(o => o.id), ['screenshot', 'clipboard', 'task-manager', 'always-on-top'], 'key options');
    eq(OPTIONS.find(o => o.id === 'clipboard').target, CLIPBOARD_TOGGLE, 'clipboard target');
    eq(OPTIONS.find(o => o.id === 'always-on-top').target, ALWAYS_ON_TOP, 'wm target');
    eq(TASK_MANAGER_APPS, ['io.missioncenter.MissionCenter.desktop', 'org.gnome.SystemMonitor.desktop'], 'apps');
    eq(OPTIONS.find(o => o.id === 'always-on-top').title, 'Keep window on top', 'title');
}],
['quick keys: schema defaults', () => {
    eq(schemaDefault(KEYS.clipboardKey), ['<Super>v'], 'clipboard key');
    eq(schemaDefault(KEYS.taskManagerKey), ['<Control><Shift>Escape'], 'task manager key');
    eq(schemaDefault(KEYS.alwaysOnTopKey), ['<Shift><Super>t'], 'on top key');
    for (const k of [KEYS.clipboard, KEYS.taskManager, KEYS.alwaysOnTop])
        eq(schemaDefault(k), false, k);
}],
['optsFrom', () => {
    const strv = {[KEYS.arm]: ['a'], [KEYS.screenshotKey]: ['<Super>s'], [KEYS.taskManagerKey]: ['<Control><Shift>Escape']};
    eq(optsFrom(k => strv[k] ?? []), {arm: ['a'], keys: {
        screenshot: '<Super>s', clipboard: null, 'task-manager': '<Control><Shift>Escape', 'always-on-top': null,
    }}, 'opts');
}],
['keyProblem', () => {
    eq(keyProblem(null), 'Choose a key', 'none');
    eq(keyProblem('s'), 'The key needs Ctrl, Alt or Super', 'bare letter');
    eq(keyProblem('<Super>v'), null, 'usable');
}],
['sameKeyAs', () => {
    const keys = {screenshot: '<Super>v', clipboard: '<super>V', 'task-manager': null, 'always-on-top': '<Shift><Super>t'};
    eq(sameKeyAs('clipboard', keys, ['screenshot']), 'screenshot', 'normalized match');
    eq(sameKeyAs('clipboard', keys, []), null, 'nobody before');
    eq(sameKeyAs('task-manager', keys, ['screenshot', 'clipboard']), null, 'no key');
    eq(sameKeyAs('always-on-top', keys, ['screenshot', 'clipboard']), null, 'different key');
}],
['bindingForbids: key options', () => {
    const o = {arm: [], keys: {screenshot: null, clipboard: '<Super>v', 'task-manager': '<Control><Shift>Escape', 'always-on-top': null}};
    assert(bindingForbids('clipboard', '<super>v', o), 'clipboard');
    assert(bindingForbids('task-manager', '<Shift><Control>Escape', o), 'task manager');
    assert(!bindingForbids('always-on-top', '<Super>v', o), 'no key');
    assert(!bindingForbids('screenshot', '<Super>v', o), 'other option');
}],
```

  Change the existing screenshot cases from `{screenshotKey: X}` to `{keys: {screenshot: X}}` in rules, planner (`opts` constant and the 'unusable key' case) and controller tests.

- [ ] **Step 2: Run to watch them fail**

Run: `timeout 300 gjs -m tests/run.js > $W/t1-red.txt 2>&1; grep -n "test-keyboard-rules\|passed," $W/t1-red.txt`, where `$W` is a scratch directory.

Expected: test-keyboard-rules.js fails on the missing exports.

- [ ] **Step 3: Implement**
  - Add the 6 schema keys with summaries, then run `glib-compile-schemas M/schemas`.
  - Make the `rules.js` additions above.
  - Planner: `bindingOpts` and `problemsOf('screenshot')` read `opts.keys.screenshot`.
  - Controller: `const opts = optsFrom(k => g.getStrv(k))`.

- [ ] **Step 4: Run to watch them pass**

Run: `timeout 300 gjs -m tests/run.js > $W/t1.txt 2>&1; grep -n "passed," $W/t1.txt; ./tools/check-all.sh | tail -1`

Expected: `N passed, 0 failed` and `ALL CHECKS PASSED`.

- [ ] **Step 5: Commit**: `feat(keyboard-shortcut): keys and rules for the quick keys`

### Task 2: Planner for the key options

**Files:**
- Modify: `K/planner.js`
- Test: `tests/test-keyboard-planner.js`

**Interfaces:**
- Consumes from Task 1: `KEY_OPTIONS`, `OPTIONS[].target`, `keyProblem`, `bindingForbids`, `CLIPBOARD_TOGGLE`, `ALWAYS_ON_TOP`.
- Produces:
  - `World` gains `clipboard: {topbar: boolean|null, keybindings: boolean|null}`.
  - `planConflicts(id, world, opts)` for a key option:
    1. `[]` when `keyProblem(opts.keys[id])` is set.
    2. Otherwise, if the option has a target, one target add `{kind: 'gsetting-list', ...target, remove: [], add: [opts.keys[id]]}`. It is added when the target's binding is missing from `world.bindings`, or when the target does not hold the key after normalizing.
    3. Then one removal per conflicting element in every other binding. The option's own target is skipped.
  - `ownerOf` keeps a target add while its option is active and `add` holds the option's current key.
  - `problemsOf(id, world, opts)`:
    1. For a key option, return `keyProblem` first.
    2. For clipboard, then return the Top Bar problem when `world.clipboard.topbar === false`.
    3. Then the keybindings problem when `world.clipboard.keybindings === false`.
    4. `world` may be null for a key-only check.

- [ ] **Step 1: Write the failing tests.**
  - The `world()` helper gains `clipboard: {topbar: true, keybindings: true}`.
  - `qk` is `{arm: ARM_DEFAULT, keys: {screenshot: '<Shift><Super>s', clipboard: '<Super>v', 'task-manager': '<Control><Shift>Escape', 'always-on-top': '<Shift><Super>t'}}`.
  - `TRAY` is `org.gnome.shell.keybindings toggle-message-tray` (type `as`).
  - `CLIP` is `{...CLIPBOARD_TOGGLE, type: 'as'}` and `TOP` is `{...ALWAYS_ON_TOP, type: 'as'}`.
  - `ladd(ref, e)` builds a gsetting-list action with `add: [e]`. It mirrors the existing `lrm`.

```js
['clipboard, live machine', () => {
    const w = world({bindings: [{ref: TRAY, value: ['<Super>v', '<Super>m']}, {ref: CLIP, value: ['<Control>F9']}]});
    eq(planConflicts('clipboard', w, qk), [ladd(CLIP, '<Super>v'), lrm(TRAY, '<Super>v')], 'add to target, clear tray');
}],
['clipboard, key already in target', () => {
    eq(planConflicts('clipboard', world({bindings: [{ref: CLIP, value: ['<super>V']}]}), qk), [], 'own target untouched');
}],
['clipboard, target not installed', () => {
    eq(planConflicts('clipboard', world(), qk), [ladd(CLIP, '<Super>v')], 'the ledger reports the failure');
}],
['always-on-top clears a custom shortcut', () => {
    const w = world({bindings: [{ref: TOP, value: []}, {ref: C0, value: '<Shift><Super>t'}]});
    eq(planConflicts('always-on-top', w, qk), [ladd(TOP, '<Shift><Super>t'),
        {kind: 'gsetting', schema: C0.schema, dir: null, path: C0.path, key: 'binding', type: 's', target: ''}], 'add + clear');
}],
['task-manager clears only', () => {
    const w = world({bindings: [{ref: TRAY, value: ['<Control><Shift>Escape']}]});
    eq(planConflicts('task-manager', w, qk), [lrm(TRAY, '<Control><Shift>Escape')], 'no target');
}],
['key options with an unusable key plan nothing', () => {
    for (const id of ['clipboard', 'task-manager', 'always-on-top'])
        eq(planConflicts(id, world({bindings: [{ref: TRAY, value: ['v']}]}), {...qk, keys: {...qk.keys, [id]: 'v'}}), [], id);
}],
['owner: a key change gives the old key back', () => {
    const ctx = key => ({active: ['clipboard'], self: 'clipboard', opts: {...qk, keys: {...qk.keys, clipboard: key}}});
    for (const a of [ladd(CLIP, '<Super>v'), lrm(TRAY, '<Super>v')]) {
        eq(ownerOf(a, {}, ctx('<Super>v')), 'clipboard', 'kept');
        eq(ownerOf(a, {}, ctx('<Super>c')), null, 'released');
    }
}],
['problems: key options', () => {
    const p = (id, over, keys = {}) => problemsOf(id, over === null ? null : world(over), {...qk, keys: {...qk.keys, ...keys}}).problem;
    eq(p('clipboard', {clipboard: {topbar: false, keybindings: true}}), 'Turn on Top Bar: the clipboard history is part of it', 'top bar');
    eq(p('clipboard', {clipboard: {topbar: true, keybindings: false}}), 'Turn on keyboard shortcuts in Top Bar, Clipboard', 'keybindings');
    eq(p('clipboard', {}), null, 'fine');
    eq(p('clipboard', {clipboard: {topbar: false, keybindings: true}}, {clipboard: null}), 'Choose a key', 'key first');
    eq(p('task-manager', null, {'task-manager': 's'}), 'The key needs Ctrl, Alt or Super', 'no world needed');
}],
['summary lines for the quick keys', () => {
    eq(summarize([{action: ladd(CLIP, '<Super>v')}, {action: lrm(TRAY, '<Super>v')}]),
        ['toggle-menu +<Super>v', 'toggle-message-tray −<Super>v'], 'lines');
}],
```

- [ ] **Step 2: Run to watch them fail.** Use the command from Task 1 Step 2, filtered on `test-keyboard-planner`.

Expected: the new planner tests fail and the older tests pass.

- [ ] **Step 3: Implement** `planConflicts`, `needs`, `problemsOf` and the `World` typedef in `planner.js`. A key option's target is matched by `isAt` (schema + key).

- [ ] **Step 4: Run to watch them pass.** Run the full suite and `check-all`.

Expected: 0 failed and `ALL CHECKS PASSED`.

- [ ] **Step 5: Commit**: `feat(keyboard-shortcut): plan the quick keys`

### Task 3: World, watch list and controller

**Files:**
- Modify: `K/settings.js`, `K/controller.js`
- Test: `tests/test-keyboard-settings.js`, `tests/test-keyboard-controller.js`

**Interfaces:**
- Consumes from Tasks 1–2: `optsFrom`, `sameKeyAs`, `keyProblem`, `KEY_OPTIONS`, `OPTIONS[].title`, and the planner.
- Produces:
  - `settings.js` exports `SUITE = {schema: 'org.gnome.shell.extensions.alienware-suite', dir: '..', path: null, key: 'enable-topbar'}`. `dir` is relative to `modulesDir`, so `'..'` is the suite's own `schemas/`.
  - `readWorld` returns `clipboard: {topbar, keybindings}`:
    - `topbar` is the value of `SUITE`;
    - `keybindings` is `enable-keybindings` of `CLIPBOARD_TOGGLE`'s schema;
    - each is null when the key cannot be read.
  - `WATCHED` adds `[SUITE.schema, 'enable-topbar']` and `[CLIPBOARD_TOGGLE.schema, 'enable-keybindings']`.
  - Controller:
    - A key option whose key `sameKeyAs` an earlier **active** key option is left out of `active`. Its status is problem `Same key as "<title>"`.
    - The runtime gains `taskManager: {sync(on): string|null}`. It is synced with `on['task-manager'] && !keyProblem && !blocked`.
    - Screenshot sync gets the same `!blocked` condition.

- [ ] **Step 1: Write the failing tests.**
  - In `test-keyboard-settings.js`, use the file's existing backends:
    - 'world: clipboard': `readWorld(...).clipboard` equals `{topbar: <enable-topbar default read from the suite schema>, keybindings: true}`.
    - 'watchedKey: clipboard conditions': both new WATCHED pairs return true.
  - In `test-keyboard-controller.js`, extend `setup()`:
    - fake `TRAY` (default `['<Super>v','<Super>m']`), `CLIP` (default `['<Control>F9']`) and `TOP` (default `[]`) schemas;
    - `readRefs` returns `[WM, SHOT, TRAY, CLIP, TOP]`;
    - `readWorld` adds `clipboard: {topbar: t.topbar ?? true, keybindings: true}`;
    - `runtime.taskManager = part()`;
    - `strv` adds the three default keys.

```js
['clipboard on, then off: tray and menu back', async () => {
    const t = setup();
    t.bools[KEYS.clipboard] = true;
    await t.controller.reconcile();
    eq(t.get(TRAY), ['<Super>m'], 'tray cleared');
    eq(t.get(CLIP), ['<Control>F9', '<Super>v'], 'menu key added');
    eq(t.status().clipboard.state, 'active', 'active');
    t.bools[KEYS.clipboard] = false;
    await t.controller.reconcile();
    eq(t.get(TRAY), ['<Super>v', '<Super>m'], 'tray back in order');
    eq(t.get(CLIP), ['<Control>F9'], 'menu back');
    eq(t.snapshot(), {}, 'snapshot empty');
}],
['clipboard key change while on', async () => {
    const t = setup();
    t.bools[KEYS.clipboard] = true;
    await t.controller.reconcile();
    t.strv[KEYS.clipboardKey] = ['<Super>c'];
    await t.controller.reconcile();
    eq(t.get(TRAY), ['<Super>v', '<Super>m'], 'old key back');
    eq(t.get(CLIP), ['<Control>F9', '<Super>c'], 'only the new key');
}],
['key already in target stays after off', async () => {
    const t = setup();
    t.external(CLIP, ['<Control>F9', '<Super>v']);
    t.bools[KEYS.clipboard] = true;
    await t.controller.reconcile();
    t.bools[KEYS.clipboard] = false;
    await t.controller.reconcile();
    eq(t.get(CLIP), ['<Control>F9', '<Super>v'], 'not ours, not removed');
}],
['same key twice: the later option waits', async () => {
    const t = setup();
    t.strv[KEYS.alwaysOnTopKey] = ['<Super>v'];
    t.bools[KEYS.clipboard] = t.bools[KEYS.alwaysOnTop] = true;
    await t.controller.reconcile();
    eq(t.status()['always-on-top'], {...t.status()['always-on-top'], state: 'problem', reason: 'Same key as "Clipboard history"'}, 'problem');
    eq(t.get(TOP), [], 'nothing added');
    const writes = t.log.length;
    await t.controller.reconcile();
    eq(t.log.length, writes, 'no writes on the next pass');
}],
['task manager runtime follows switch and key', async () => {
    const t = setup();
    t.bools[KEYS.taskManager] = true;
    await t.controller.reconcile();
    eq(t.runtime.taskManager.calls.at(-1), true, 'bound');
    t.strv[KEYS.taskManagerKey] = ['s'];
    await t.controller.reconcile();
    eq(t.runtime.taskManager.calls.at(-1), false, 'unbound');
    eq(t.status()['task-manager'].reason, 'The key needs Ctrl, Alt or Super', 'problem');
}],
['top bar off: clipboard problem but changes kept', async () => {
    const t = setup();
    t.topbar = false;
    t.bools[KEYS.clipboard] = true;
    await t.controller.reconcile();
    eq(t.status().clipboard.reason, 'Turn on Top Bar: the clipboard history is part of it', 'problem');
    eq(t.get(CLIP), ['<Control>F9', '<Super>v'], 'still added');
}],
```

  Add one round-trip test: all seven options on, then all off. Every fake key must equal its start value, and the snapshot must be `{}`.

- [ ] **Step 2: Run to watch them fail.**

Expected: the new settings and controller tests fail.

- [ ] **Step 3: Implement** the `settings.js` and `controller.js` changes above.

- [ ] **Step 4: Run to watch them pass.** Run the full suite and `check-all`.

Expected: 0 failed and `ALL CHECKS PASSED`.

- [ ] **Step 5: Commit**: `feat(keyboard-shortcut): quick keys in the reconcile pass`

### Task 4: Task manager key in the shell

**Files:**
- Create: `K/taskManagerKey.js`
- Modify: `K/subsystem.js`

**Interfaces:**
- Consumes: `KEYS.taskManagerKey`, `TASK_MANAGER_APPS`, `MODES` from `ctrlShift.js`, and the runtime contract from Task 3.
- Produces: `class TaskManagerKey`:
  - `constructor(settings)`;
  - `sync(on) → string|null`: returns `'Install Mission Center or System Monitor'` when no app in `TASK_MANAGER_APPS` is found by `Shell.AppSystem.get_default().lookup_app`, and `'GNOME refused the task manager key'` when the binding is refused;
  - `destroy()`.
  - Binding: `Main.wm.addKeybinding(KEYS.taskManagerKey, settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, MODES, handler)`, like `AreaScreenshotKey`.
  - The handler looks up the app again at press time, then calls `app.activate()`.
- `subsystem.js` passes `runtime.taskManager` and destroys it in `stop()`, in its own try/catch step.

- [ ] **Step 1:** Implement `taskManagerKey.js` and wire it in `subsystem.js`. This module imports `Main`, so it cannot load in bare gjs; Task 6 tests it in the testbed, as was done for `screenshotKey.js`.

- [ ] **Step 2: Run** the full suite and `./tools/check-all.sh`.

Expected: 0 failed and `ALL CHECKS PASSED`, with the import checks covering the new file.

- [ ] **Step 3: Commit**: `feat(keyboard-shortcut): task manager key`

### Task 5: Prefs page

**Files:**
- Modify: `K/prefs.js`
- Test: `.git/claude-wip/prefs-harness/run.js` (untracked harness, as for Optimize and the base feature)

**Interfaces:**
- Consumes: `OPTIONS[].title/accelKey`, `KEY_OPTIONS`, `optsFrom`, `sameKeyAs`.
- Produces:
  - `LAYOUT` rows hold `{id, subtitle}`. The title comes from `OPTIONS`, and a row gets a key button when its option has `accelKey`.
  - Group `'Shortcuts'` holds screenshot, clipboard, task-manager and always-on-top, in that order.
  - Subtitles:

    | Option | Subtitle |
    |---|---|
    | clipboard | `'Opens the clipboard history of the top bar'` |
    | task-manager | `'Opens Mission Center, or System Monitor without it'` |
    | always-on-top | `'Turns always on top on and off for the focused window'` |

  - Key button name: `keyboard-key-${id}`. The screenshot button name changes too, and the harness lookup is updated.
  - `export function keyChoice(id, r, keys) → r | {action: 'refuse', reason: string}`:
    - a `'set'` whose key `sameKeyAs` another key option, on or off, becomes a refusal with reason `Already used by "<title>"`;
    - an unusable `'refuse'` gets reason `'Add Ctrl, Alt or Super to this key'`.
  - The dialog shows the refusal reason as its body and stays open.

- [ ] **Step 1: Write the failing harness cases** in `run.js`:
  - the `'Shortcuts'` group holds the 4 rows `keyboard-${id}` in order;
  - each row has a `Gtk.Button` named `keyboard-key-${id}` and a `Gtk.Switch`;
  - each button label equals `Gtk.accelerator_get_label` of the schema default;
  - a status row exists for each of the 3 new ids;
  - `keyChoice('clipboard', {action: 'set', accel: '<Shift><Super>s'}, keys)` gives reason `Already used by "Area screenshot key"`;
  - `keyChoice('clipboard', {action: 'set', accel: '<Super>c'}, keys)` gives back the same `r`;
  - the existing case 13 (switch writes) covers the 3 new switches.

- [ ] **Step 2: Run to watch them fail**

Run: `GSETTINGS_BACKEND=memory H=$PWD/.git/claude-wip/prefs-harness REPO=$PWD timeout 120 gjs -m $PWD/.git/claude-wip/prefs-harness/run.js`

Expected: the new cases fail.

- [ ] **Step 3: Implement** the `prefs.js` changes.

- [ ] **Step 4: Run to watch them pass.** Run the harness, the full suite and `check-all`.

Expected: `ALL PASSED (0 failures)`, 0 failed, and `ALL CHECKS PASSED`.

- [ ] **Step 5: Commit**: `feat(keyboard-shortcut): quick keys on the prefs page`

### Task 6: Testbed check

**Files:**
- Create (scratch): `$W/qkspike/` from `kbspike/verify.sh` and `kbtest.js`, keeping the stale IBus socket cleanup.
- Modify: `docs/superpowers/specs/2026-12-10-keyboard-quick-keys-design.md` §5 (result block).

**Steps:**

- [ ] **Step 1:** Write the testbed chunks for the 9 cases of spec §5:
  - Case 5 stubs `Shell.App.prototype.activate` to record the app id instead of launching the app.
  - Case 6 uses a client window. Pressing Shift+Super+T must turn `window.is_above()` on, and a second press must turn it off.

- [ ] **Step 2:** Run the safety checks, then the testbed through shield.sh, then the safety checks again.

  Expected:
  - one PASS line per case;
  - WARN 0, JSERR 0;
  - every safety check unchanged.

  If the wm `always-on-top` key does not toggle `is_above()`:
  1. Ledger a Ruling.
  2. Switch `ALWAYS_ON_TOP.key` to `toggle-above` together with its tests.
  3. Re-run.

- [ ] **Step 3:** Write the result block into spec §5 and commit it: `docs(keyboard-shortcut): quick keys testbed result`
