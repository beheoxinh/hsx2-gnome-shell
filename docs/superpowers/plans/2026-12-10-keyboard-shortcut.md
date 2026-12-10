# Keyboard Shortcut Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a "Keyboard Shortcut" page to the Gnome Customizer Manager with four options: Caps Lock switches input source, Unikey-style Ctrl+Shift switches input source, a user-picked area-screenshot key, and Super opens the app grid. Each option clears every known conflict while it is on and gives back only its own changes when it is off.

**Architecture:**
- The shell side reconciles. On enable, and on a change to any key it depends on, it:
  1. releases snapshot entries that no active option still needs;
  2. plans the conflicts of each active option and writes them through a write-ahead ledger (`keyboard-snapshot`);
  3. syncs the runtime parts;
  4. writes `keyboard-status`.
- Pure parts are testable under bare gjs:
  - `rules.js`, `detector.js`, `planner.js`, `ledger.js`, `controller.js`;
  - the new `gsetting-list` kind in `optimize/actions.js`.
- Gio and shell parts: `settings.js`, `ctrlShift.js`, `screenshotKey.js`, `subsystem.js`, plus the API/WorkspaceControl Super hook.
- Prefs only writes GCM `keyboard-*` keys.

**Tech Stack:** GJS (ESM), Gio.Settings, mutter keybindings (`Main.wm.addKeybinding`, ShellWM `filter-keybinding`), core idle monitor user-active watch, GTK4/libadwaita prefs, bare-gjs tests (`tests/run.js`), headless testbed (`.git/claude-wip/testbed/shield.sh`).

**Spec:** `docs/superpowers/specs/2026-12-10-keyboard-shortcut-design.md` (approved 2026-12-10; real-IBus gate passed, commit eefe527).

Paths below use `M` = `modules/alienware-gnome-customizer-manager@hsx2coder` and `K` = `M/subsystems/keyboard`.

## Global Constraints

- GNOME Shell 50.6, mutter 50.6, xkeyboard-config 2.47, IBus 1.5.34, Wayland (spec §3).
- Only the shell side writes configuration. Prefs writes only GCM keys: the four switches and `keyboard-area-screenshot-key` (spec §5.1).
- Never write IBus settings. Never touch an IBus engine. Ktelex never runs on the testbed (spec §2, §7).
- Idle cost is zero:
  - no timer and no polling in the shell;
  - the idle-monitor watch exists only while Ctrl+Shift is armed (spec A3, AGENT.md §5.1).
- `stop()` removes every keybinding, signal handler, watch and queued turn, even after a half-finished start (AGENT.md §5.2, spec §5.7).
- Shell disable keeps the written configuration (spec §5.4).
- Every new key starts with `keyboard-`. No key name may exist in two schema ids (AGENT.md §1.2 rule 2).
- UI strings are English, through `gettext as _` (spec §5.6).
- Tests never write the user's dconf. They use fakes or `Gio.memory_settings_backend_new()`.
- Work happens in the live checkout on branch `feat/keyboard-shortcut`. The live shell loads nothing new until re-login.
- Commit per task. No push, no merge.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Full suite: `timeout 300 gjs -m tests/run.js` with no arguments.
- `./tools/check-all.sh` must print `ALL CHECKS PASSED` at the end of every task.
- Testbed safety, before and after every testbed run:
  - live dconf mtime unchanged (`stat -c %Y /home/alienware/.config/dconf/user`);
  - `loginctl show-session 4 -p LockedHint --value` = `no`;
  - `/dev/input` count unchanged;
  - exactly 1 `ibus-engine-ktelex`.

## Rulings made while planning (findings after the spec)

- **The ledger is a new class, not `Optimizer`.**
  - FACT: `Optimizer.apply` replaces an item's entries with its current action list (`actions.js:338`). A second conflict found while an option is on (G2) would drop the first entry, and its prior with it (breaks G3).
  - The ledger reuses the kinds, `parseSnapshot` and the same rules: write-ahead, keep an entry whose undo failed.
- **One snapshot entry per removed or added element.**
  - The prior is the whole list before that write.
  - Release puts an element back between the neighbours it had in that list. The original order comes back whatever order the options are turned off in.
  - An element another active option still forbids is handed to that option, not re-added. Spec §5.4: turning Caps off does not re-add `grp:ctrl_shift_toggle` while Ctrl+Shift is on.
- **A released list equal to the schema default is reset, not written.** The `dconf dump` round trip of spec §7 then matches when the key was unset before. Cost: a key the user had explicitly set to its default ends up unset, with the same effective value.
- **`overlay-key` is repaired only when the Super switch turns on and at shell enable.** A later change of `org.gnome.mutter` does not trigger it.
  - FACT: Alt-Tab writes `''` on purpose while its switcher is open (`alienware-advanced-alt-tab@hsx2coder/src/inputHandler.js:72`).
  - Cost: if `overlay-key` becomes `''` while the option is on, Super does nothing until the next unlock or a switch toggle.
- **`WorkspaceControl` is the only GCM code that blocks GNOME's `overlay-key` handler.** It also connects the app-grid handler, through new API methods.
  - The keyboard subsystem writes only configuration for Super (`overlay-key`, Alt-Tab `super-key-mode`).
  - This is the "one owner at a time" of spec §5.5.
- **The status carries `on`, the switch value the shell acted on.**
  - Prefs shows "not running" when a switch and its `on` disagree for 3 s, like the frame probe's NO_ANSWER.
  - The shell never rewrites an unchanged status, so an unlock writes nothing (spec §3).
- **The shortcut dialog is new code.** The clipboard prefs widget is a private method of its class (`alienware-topbar@hsx2coder/subsystems/widgets/clipboard/prefs.js:380`). It leaves its key controller attached and uses a 400 ms timer. Spec §5.6 said "reuse if one exists".
- **A usable area-screenshot key has Ctrl, Alt or Super, or is `Print` or `F1`–`F24`.** A plain letter or Shift+letter would eat typing. Prefs refuses such a key. The shell reports `problem` for a stored one and does not bind it.
- **An IBus trigger that overlaps is a warning on an active option**: the state stays `active` and the reason holds the warning. The option still works; IBus may also switch (spec §5.3).
- **Fewer than 2 input sources:** conflicts are still cleared, and the status is `problem` (spec §5.3).
- **Suite accelerator keys** are `as` keys whose schema default is a non-empty list in which every element is an accelerator with at least one modifier. GCM `keyboard-*` keys are never scanned, so the feature cannot delete its own keys (spec §5.3, §8).
- **File layout.** The detector state machine lives in `detector.js`, not `rules.js`. Spec §5.1 put it in `rules.js`; spec §8 lets the builder choose the layout.

## Review Focus

1. **Both switch options on, and something rewrites `xkb-options`; then the user turns Caps off.**
   - Expected: options Ctrl+Shift forbids stay removed and move to Ctrl+Shift.
   - Expected: turning Ctrl+Shift off afterwards restores the original list exactly.
   - Tests: Task 3 (hand-over in the ledger) and Task 6 (end to end in the controller).
2. **The suite's own accelerator keys** (`keyboard-ctrl-shift-arm`, `keyboard-area-screenshot-key`). Expected: they are never scanned as conflicts. Test: Task 5.
3. **Alt-Tab writes `overlay-key` `''` while the Super option is on.** Expected: no repair until enable or a switch toggle. Test: Task 6.
4. **A stored screenshot key without Ctrl/Alt/Super** (e.g. `s`, `<Shift>s`). Expected: no keybinding and status `problem`. Tests: Task 1 and Task 6.
5. **Enable (unlock) with nothing to fix.** Expected: zero settings writes (snapshot and status unchanged). Tests: Task 6 and testbed Task 10.

---

### Task 1: Keys and the pure rules

**Files:**
- Modify: `M/schemas/org.gnome.shell.extensions.gnome-customizer-manager.gschema.xml` (8 keys after `optimize-snapshot`), then `glib-compile-schemas M/schemas`
- Create: `K/rules.js`
- Test: `tests/test-keyboard-rules.js`

**Interfaces:**
- Produces, from `K/rules.js` (no imports):
  - `KEYS`: frozen object with all 8 key names as string literals (`caps`, `ctrlShift`, `arm`, `screenshot`, `screenshotKey`, `superAppGrid`, `snapshot`, `status`). `tools/check-dead-keys.sh` counts a key as used when its name appears quoted in any `.js` file, so all 8 pass from this task on.
  - `OPTIONS`: frozen `[{id:'ctrl-shift', key:'keyboard-ctrl-shift-switch'}, {id:'caps', key:'keyboard-caps-switch'}, {id:'screenshot', key:'keyboard-area-screenshot'}, {id:'super', key:'keyboard-super-appgrid'}]`. This order is used everywhere.
  - `CAPS_TOGGLE = 'grp:caps_toggle'`.
  - `CAPS_CONFLICTS`: `Set` of the 32 options in spec §5.3.
  - `CTRL_SHIFT_CONFLICTS`: `Set` of the 13 options in spec §5.3.
  - `ARM_DEFAULT = ['<Control>Shift_L','<Control>Shift_R','<Shift>Control_L','<Shift>Control_R']`.
  - `normalizeAccel(text: string) → string|null`.
  - `accelKeysym(text) → string|null`.
  - `isAcceleratorList(list: string[]) → boolean`.
  - `isUsableShortcut(text) → boolean`.
  - `xkbForbids(id, option: string) → boolean`.
  - `xkbRequires(id) → string[]`.
  - `bindingForbids(id, accel: string, opts: {arm: string[], screenshotKey: string|null}) → boolean`.

- [ ] **Step 1: Add the keys and compile.** Spec §5.2, each with a `<summary>`:
  - `keyboard-caps-switch` b false
  - `keyboard-ctrl-shift-switch` b false
  - `keyboard-ctrl-shift-arm` as = `ARM_DEFAULT`
  - `keyboard-area-screenshot` b false
  - `keyboard-area-screenshot-key` as `['<Shift><Super>s']`
  - `keyboard-super-appgrid` b false
  - `keyboard-snapshot` s `''`
  - `keyboard-status` s `''`

  Then run `glib-compile-schemas M/schemas`.
- [ ] **Step 2: Write the failing tests** in `tests/test-keyboard-rules.js` (export `default [[name, fn], …]`):
  - `normalize equivalents`:
    - `<Ctrl>Shift_L`, `<Control>Shift_L` and `<Primary>Shift_L` give `'<Control>Shift_L'`;
    - `<Super><Shift>S` and `<Shift><Mod4>s` give `'<Shift><Super>s'`;
    - `<Alt>F4` and `<Mod1>F4` give the same string;
    - `''`, `'disabled'`, `'/org/x/'`, `'<Bogus>a'` give `null`.
  - `keysym`: `accelKeysym('<Shift>Caps_Lock') === 'Caps_Lock'`.
  - `accelerator list`:
    - `['<Super>1']` → true;
    - `[]`, `['localhost']`, `['a.desktop']` → false.
  - `usable shortcut`:
    - true: `<Shift><Super>s`, `<Control>Print`, `Print`, `F5`;
    - false: `s`, `<Shift>s`, `Caps_Lock`, `<Super>Shift_L`.
  - `caps xkb`:
    - every element of `CAPS_CONFLICTS` is forbidden for `caps`;
    - `grp:alt_shift_toggle` is forbidden for `caps`;
    - `grp:caps_toggle` and `caps:internal_nocancel` are not;
    - `xkbRequires('caps')` equals `['grp:caps_toggle']`;
    - `CAPS_CONFLICTS.size === 32`.
  - `ctrl-shift xkb`:
    - the 13 are forbidden; `CTRL_SHIFT_CONFLICTS.size === 13`;
    - `grp:alt_shift_toggle` is not forbidden;
    - `xkbRequires('ctrl-shift')` equals `[]`.
  - `bindings`:
    - `caps` forbids `<Shift>Caps_Lock` and `ISO_Next_Group`;
    - `ctrl-shift` forbids `<Ctrl>Shift_L` with `arm = ARM_DEFAULT`;
    - `screenshot` forbids `<Super><Shift>S` when `screenshotKey = '<Shift><Super>s'`;
    - `super` forbids nothing.
  - `arm default matches schema`: read the compiled GCM schema with `Gio.SettingsSchemaSource.new_from_directory`; the default of `keyboard-ctrl-shift-arm` equals `ARM_DEFAULT`.
  - `xkb drift`. If `/usr/share/X11/xkb/rules/evdev` is missing, print `SKIP xkb drift` and return. Otherwise compute both lists from the files and compare as sorted arrays with `CAPS_CONFLICTS` and `CTRL_SHIFT_CONFLICTS`:
    1. Read the `! option = symbols` sections of `rules/evdev`: `option = +file(section)…` lines.
    2. For each `file(section)` in the value, find `xkb_symbols "section" { … }` in `symbols/file` (brace-balanced). Follow `include "file(section)"` recursively, each pair once.
    3. Caps list: options whose bodies match `key\s*<CAPS>`, minus `grp:caps_toggle`.
    4. Ctrl/Shift list: options with at least one body `key\s*<(LCTL|RCTL|LFSH|RTSH)>\s*\{([^}]*)\}` whose braces match `ISO_(Next|Prev|First|Last)_Group|ISO_Group_(Shift|Latch|Lock)|Mode_switch` and do not contain `PC_ALT_LEVEL2`.
- [ ] **Step 3: Run** `timeout 60 gjs -m tests/run.js tests/test-keyboard-rules.js`. Expected: FAIL (load error: `rules.js` missing).
- [ ] **Step 4: Implement `K/rules.js`.**
  - `normalizeAccel` grammar: `^(<[A-Za-z0-9]+>)*[A-Za-z0-9_]+$`.
  - Modifier aliases, case-insensitive:
    - control/ctrl/primary → Control;
    - shift → Shift;
    - alt/mod1 → Alt;
    - super/mod4 → Super;
    - hyper → Hyper;
    - meta → Meta.
  - Any other modifier → `null`.
  - Output modifiers in the order Shift, Control, Alt, Super, Hyper, Meta, then the key. A one-character key is lower-cased.
  - `isUsableShortcut`:
    - false when the key is in {Shift_L, Shift_R, Control_L, Control_R, Alt_L, Alt_R, Super_L, Super_R, Meta_L, Meta_R, Hyper_L, Hyper_R, Caps_Lock, ISO_Next_Group, ISO_Level3_Shift};
    - otherwise true when it has Control, Alt or Super, or the key matches `^(Print|F([1-9]|1[0-9]|2[0-4]))$`.
  - `xkbForbids('caps', o)` = `CAPS_CONFLICTS.has(o) || (o.startsWith('grp:') && o !== CAPS_TOGGLE)`.
- [ ] **Step 5: Run** the same command. Expected: all PASS. Then run the full suite and `./tools/check-all.sh` → `ALL CHECKS PASSED`. The schema dir must be recompiled, or the dead-keys check reports a stale `gschemas.compiled`.
- [ ] **Step 6: Commit** `feat(keyboard-shortcut): keys and conflict rules`.

### Task 2: The Ctrl+Shift detector

**Files:**
- Create: `K/detector.js`
- Test: `tests/test-keyboard-detector.js`

**Interfaces:**
- Produces, from `K/detector.js` (no imports):
  - `describeEvent(ev, C) → {type:'press'|'release'|'state'|'motion'|'other', keysym:number|null, repeated:boolean} | null`
    - `C` is `Clutter`, or a fake with `EventType` and `EventFlags`.
    - Type mapping:
      - `KEY_PRESS` → press;
      - `KEY_RELEASE` → release;
      - `KEY_STATE` → state; also numeric type `28` when `C.EventType.KEY_STATE` is undefined;
      - `MOTION` → motion;
      - everything else → other.
    - `repeated` = `!!(ev.get_flags() & C.EventFlags.FLAG_REPEATED)`.
    - `null` in → `null` out.
  - `MODIFIER_KEYSYMS`: `Set` of `0xffe3` (Control_L), `0xffe4` (Control_R), `0xffe1` (Shift_L), `0xffe2` (Shift_R).
  - `class Detector` with:
    - `get armed`;
    - `arm(e) → boolean`;
    - `next(e) → 'wait'|'switch'|'cancel'`;
    - `reset()`.

- [ ] **Step 1: Write the failing tests.** Event helpers: `P(sym)`, `R(sym)`, `S` (state), `MOT`, `BTN` (other), `rep(P(sym))`.
  - Spike cases (spec §4.1). Mutter arms only on the second modifier press:
    1. `ctrl,shift` → `arm(P(Shift_L))` true, `next(S)` wait, `next(R(Shift_L))` switch;
    2. `ctrl,shift,C` → `next(P(0x63))` cancel, then `next(R(Shift_L))` cancel (not armed);
    3. `shift,ctrl` → `arm(P(Control_L))`, `next(R(Control_L))` switch;
    4. `rshift` → `arm(P(Shift_R))`, `next(R(Control_L))` switch;
    5. `hold` → `next(rep(P(Shift_L)))` wait, then release switch;
    6. `motion` → `next(MOT)` wait, then release switch;
    7. `caps` → idle `next(P(0xffe5))` cancel and `armed === false`;
    8. `shift+caps` → same as 7;
    9. `ctrl only` → idle `next(R(Control_L))` cancel;
    10. `ctrl+alt+shift` → never armed, `next(R(Shift_L))` cancel;
    11. `repeat does not arm` → `arm(rep(P(Shift_L)))` false.
  - Extra cases: `button between` → cancel; `scroll between` (other) → cancel; `null event` → cancel; after `switch`, `armed === false`.
  - `describeEvent` with a fake `C`:
    - type 28 with no `KEY_STATE` constant → `state`;
    - `FLAG_REPEATED` set → `repeated: true`;
    - `BUTTON_PRESS` → `other`.
- [ ] **Step 2: Run** `timeout 60 gjs -m tests/run.js tests/test-keyboard-detector.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `K/detector.js`.**
  - `arm` arms on a non-repeated press only.
  - `next` follows the table in spec §5.5 step 3. When not armed it returns `cancel`.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then run the full suite and check-all.
- [ ] **Step 5: Commit** `feat(keyboard-shortcut): Unikey-style Ctrl+Shift detector`.

### Task 3: The list kind and the keyboard ledger

**Files:**
- Modify: `M/subsystems/optimize/actions.js`
  - `const KINDS` → `export const KINDS`;
  - `gsettingOpen` passes `action.path ?? null` as the third argument of `backends.settings.open`;
  - add `KINDS['gsetting-list']` and `export function reinsert`.
- Create: `K/ledger.js`
- Test: `tests/test-keyboard-ledger.js`. `tests/test-optimize-actions.js` must stay green unchanged.

**Interfaces:**
- Consumes the `gsetting` kind as it is: action `{kind:'gsetting', schema, dir, path?, key, type, target}`, prior `{value, userSet}`.
- Produces:
  - **List action:** `{kind:'gsetting-list', schema, dir: string|null, path: string|null, key, remove: string[], add: string[]}`. The planner always emits one element in `remove` or one in `add`.
  - **List prior:** `{before: string[], userSet: boolean}`.
  - **List kind methods:**
    - `probe` → `atTarget` = no `remove` element present and every `add` element present;
    - `capture` → `{before: current, userSet}`;
    - `write` → current minus `remove`, plus missing `add` appended;
    - `revert(action, prior)` → drop `action.add` elements, `reinsert` each missing `action.remove` element using `prior.before`; then `s.reset(key)` when the result equals `s.defaultValue?.(key)`, else `s.set(key, 'as', next)`; nothing when unchanged;
    - `changed` → some `remove` element is absent or some `add` element is present.
  - `reinsert(list, element, before) → string[]`:
    - insert after the nearest earlier neighbour (in `before`) that is in `list`;
    - else before the nearest later one;
    - else append.
    - An element not in `before` is appended.
  - `keyboardStore(settings) → {read, write}` over `keyboard-snapshot`. Use literal `get_string`/`set_string` with the key name.
  - `class KeyboardLedger({store, backends})` with:
    - `entries(id) → {action, prior}[]`;
    - `async apply(id, actions) → string[]` (failure texts);
    - `async release(id, owner: (action, prior) → string|null) → string[]`.
  - Snapshot shape: `{"<option id>": [{action, prior}]}`.

- [ ] **Step 1: Write the failing tests.** Reuse the fake settings backend style of `test-optimize-actions.js`; add `defaultValue(key)` to the fake handle.
  - `write-ahead`: during the fake `set`, the store already holds the entry.
  - `per-element entries`:
    - `xkb-options` = `['grp:alt_shift_toggle','caps:internal_nocancel']`;
    - apply remove `grp:alt_shift_toggle` and add `grp:caps_toggle` as 2 actions;
    - value = `['caps:internal_nocancel','grp:caps_toggle']`; 2 entries.
  - `exact order back`:
    - original `['a','grp:x','b','grp:y']`;
    - remove `grp:x`, then `grp:y`, as two options `p` and `q`;
    - release `p` then `q`, both with a null owner → original;
    - also release in the other order → original.
  - `user addition kept`: after apply, the user appends `compose:ralt`. After release it is still there, in its place.
  - `hand-over`:
    - `caps` removed `grp:ctrl_shift_toggle`;
    - `release('caps', () => 'ctrl-shift')` → element not re-added; the entry now sits under `ctrl-shift`;
    - `release('ctrl-shift', () => null)` → re-added at its original place.
  - `single key released only at target`: a `gsetting` entry whose key the user changed → entry dropped, value untouched.
  - `failed write`: the entry is reverted and dropped, and a failure text is returned.
  - `failed revert`: the entry is kept and a failure text is returned.
  - `entry for a write that never happened`: snapshot has an entry but the value was never written → release is a no-op and the entry is dropped.
  - `reset to default` (real schema on a memory backend):
    - `org.gnome.desktop.input-sources xkb-options` unset;
    - apply add `grp:caps_toggle`, then release;
    - `get_user_value('xkb-options') === null`.
- [ ] **Step 2: Run** `timeout 60 gjs -m tests/run.js tests/test-keyboard-ledger.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the kind, `reinsert`, `keyboardStore` and `KeyboardLedger`.
  - `apply`, per action in order:
    1. probe; unavailable → failure;
    2. at target → skip;
    3. capture, push the entry, write the store;
    4. write;
    5. on a write error, revert, and drop the entry only if the revert succeeded.
  - `release`:
    1. Ask `owner` for every entry.
    2. Write the store once with the hand-overs moved. Entries still to revert stay listed.
    3. Revert the rest last-first. A `gsetting` entry is reverted only while its probe is at target; a list entry always.
    4. Drop each entry that went back; keep the failed ones.
    5. Write the store only when an entry was added, moved or dropped. The empty default `''` therefore stays `''` when there is nothing to do.
  - Failure text format: `Could not change ${key}: ${message}`.
- [ ] **Step 4: Run** both ledger and optimize tests. Expected: PASS. Then run the full suite and check-all.
- [ ] **Step 5: Commit** `feat(keyboard-shortcut): list-key undo and the keyboard ledger`.

### Task 4: The planner

**Files:**
- Create: `K/planner.js`
- Test: `tests/test-keyboard-planner.js`

**Interfaces:**
- Consumes: `rules.js` (Task 1), action and prior shapes (Task 3).
- Produces:
  - `XKB = {schema:'org.gnome.desktop.input-sources', dir:null, path:null, key:'xkb-options'}`.
  - `MUTTER = {schema:'org.gnome.mutter', dir:null, path:null, key:'overlay-key'}`.
  - `ALT_TAB = {schema:'org.gnome.shell.extensions.advanced-alt-tab-window-switcher', dir:'alienware-advanced-alt-tab@hsx2coder', path:null, key:'super-key-mode'}`.
  - World shape:

    ```
    world = {
      xkbOptions: string[],
      sources: number,
      ibusTriggers: string[] | null,
      bindings: {ref: {schema, dir, path, key, type: 'as'|'s'}, value}[],
      overlayKey: string | null,    // null = do not repair now
      superKeyMode: number | null,  // null = Alt-Tab not installed
    }
    ```
  - `opts = {arm: string[], screenshotKey: string|null}`.
  - `planConflicts(id, world, opts) → Action[]`:
    - one action per element to remove or add (Task 3 shapes);
    - a custom keybinding (`type 's'`) that conflicts → `{kind:'gsetting', …ref, type:'s', target:''}`;
    - super, when `overlayKey === ''` → `{kind:'gsetting', …MUTTER, type:'s', target:'Super'}`;
    - super, when `superKeyMode` is not null and not 1 → `{kind:'gsetting', …ALT_TAB, type:'i', target:1}`.
  - `ownerOf(action, prior, {active: string[], self: string, opts}) → string|null`:
    - candidates: `self` first if active, then the other active ids in `OPTIONS` order;
    - the first candidate that still forbids the removed element (or requires the added one) owns the entry;
    - a binding `gsetting` entry is judged on `prior.value`;
    - MUTTER and ALT_TAB entries belong to `super`.
  - `problemsOf(id, world, opts) → {problem: string|null, warning: string|null}`.
  - `summarize(entries) → string[]`. Examples:
    - `xkb-options −grp:alt_shift_toggle`
    - `xkb-options +grp:caps_toggle`
    - `show-screenshot-ui −<Shift><Super>s`
    - `custom shortcut custom0 −<Super>p`
    - `overlay-key → Super`
    - `Alt-Tab Super key mode → 1`
  - `statusEntry({on, problem, warning, runtimeProblem, failures, entries}) → {on, state, reason, changed}`:
    - state is `problem` when there are failures, or when `on` and (`problem` or `runtimeProblem`); else `off` when `!on`; else `active`;
    - reason is the first non-empty of: `problem`, `runtimeProblem`, `failures.join('; ')`, `warning`, `''`.
  - `NO_ANSWER_MS = 3000`.
  - `statusText(entry|undefined, switchOn: boolean, waitedMs: number) → {kind:'active'|'problem'|'off'|'waiting'|'absent', text}`:
    - `absent` when `entry?.on !== switchOn` and `waitedMs >= NO_ANSWER_MS`, with text `The shell side is not running: log out and back in, or turn the suite on`;
    - `waiting` before that;
    - `off` with an empty `entry`.

- [ ] **Step 1: Write the failing tests.**
  - `caps, live machine`: `xkbOptions = ['grp:caps_toggle','caps:internal_nocancel']`, no bindings → `[]`.
  - `caps, messy`:
    - `xkbOptions = ['grp:alt_shift_toggle','caps:escape','ctrl:nocaps','lv3:ralt_switch','caps:internal_nocancel']`;
    - result: 3 removes and 1 add of `grp:caps_toggle`;
    - `lv3:ralt_switch` and `caps:internal_nocancel` stay.
  - `caps bindings`:
    - binding `['<Shift>Caps_Lock','<Super>x']` → remove only `<Shift>Caps_Lock`;
    - custom `'ISO_Next_Group'` → gsetting target `''`.
  - `ctrl-shift`:
    - all 13 removed; `grp:alt_shift_toggle` kept;
    - binding `['<Ctrl>Shift_L']` removed with `arm = ARM_DEFAULT`.
  - `screenshot`: `show-screenshot-ui` `['<Super><Shift>S','Print']` → remove `<Super><Shift>S` only.
  - `super`:
    - `overlayKey ''` → set `Super`;
    - `overlayKey null` → nothing;
    - `superKeyMode 2` → set 1;
    - `superKeyMode null` → nothing.
  - `owner hand-over`:
    - a caps entry removing `grp:ctrl_shift_toggle`, with `active=['ctrl-shift']` and `self='caps'` → `'ctrl-shift'`;
    - a caps entry removing `caps:escape`, same context → `null`.
  - `owner after key change`: a screenshot entry removing `<Shift><Super>s`, with `opts.screenshotKey='<Super>p'` → `null`.
  - `problems`:
    - `sources 1` → caps and ctrl-shift problem `Needs at least 2 input sources`;
    - IBus triggers `['<Control>Shift_L']` → ctrl-shift warning that names the trigger and says to remove it in IBus Preferences;
    - IBus triggers `['Caps_Lock']` → caps warning of the same form;
    - IBus triggers `['<Super>space']` (the live machine) → no warning;
    - screenshot key `'s'` → problem `The key needs Ctrl, Alt or Super`;
    - no screenshot key → problem `Choose a key`.
  - `status`:
    - `statusEntry` gives `active`, `problem` and `off` (including off with a failure → `problem`);
    - `statusText` gives `waiting` at 0 ms and `absent` at 3000 ms when `entry.on !== switchOn`.
- [ ] **Step 2: Run** `timeout 60 gjs -m tests/run.js tests/test-keyboard-planner.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `K/planner.js`.**
- [ ] **Step 4: Run** the same command. Expected: PASS. Then run the full suite and check-all.
- [ ] **Step 5: Commit** `feat(keyboard-shortcut): conflict planner and status`.

### Task 5: Settings backend and the keybinding scan

**Files:**
- Create: `K/settings.js`
- Test: `tests/test-keyboard-settings.js`

**Interfaces:**
- Consumes: `isAcceleratorList` (Task 1), `XKB`/`MUTTER`/`ALT_TAB` (Task 4).
- Produces:
  - `SYSTEM_BINDING_SCHEMAS`: the 5 schemas of spec §5.3.
  - `CUSTOM_SCHEMA = 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding'`.
  - `createKeyboardBackends({modulesDir, backend = null}) → {settings: {open(schema, dir = null, path = null) → handle|null}, moduleSchemas() → {schema, dir}[]}`:
    - `dir` is a module folder name under `modulesDir`; `null` means the system source;
    - handles are cached per `dir:schema:path`.
  - Handle methods:
    - the same as `optimize/backends.js`: `has`, `get`, `isUserSet`, `set(key, type, value)`, `reset`;
    - plus `defaultValue(key)`, `typeOf(key) → GVariant type string`, `watchAny(fn(key)) → unwatch`.
  - `bindingRefs(backends) → ref[]`:
    - every `as` key of the system binding schemas except media-keys `custom-keybindings`;
    - `{schema: CUSTOM_SCHEMA, dir: null, path, key:'binding', type:'s'}` for each path in `custom-keybindings`;
    - every `as` key of each module schema whose default passes `isAcceleratorList`, except GCM keys that start with `keyboard-`.
  - `readWorld(backends, refs, {fixOverlayKey: boolean}) → world` (Task 4 shape):
    - `ibusTriggers` is read from `org.freedesktop.ibus.general.hotkey triggers`, or `null` when that schema is absent;
    - nothing is written.

- [ ] **Step 1: Write the failing tests.** Use a memory backend and the real system and module schemas. `modulesDir` = `${cwd}/modules`.
  - `open`:
    - `org.gnome.shell.keybindings` → handle;
    - `org.nope` → `null`;
    - `typeOf('show-screenshot-ui') === 'as'`.
  - `system refs`:
    - includes `org.gnome.shell.keybindings show-screenshot-ui`;
    - excludes media-keys `custom-keybindings`.
  - `suite refs`:
    - includes `org.gnome.shell.extensions.dash-to-panel app-hotkey-1` with `dir === 'alienware-dash-to-panel@hsx2coder'`;
    - excludes `hidden-apps`, GCM `proxy-bypass`, `keyboard-ctrl-shift-arm` and `keyboard-area-screenshot-key`.
  - `custom refs`: set `custom-keybindings` to one path and its `binding` to `'<Super>l'` → the ref exists and `readWorld` gives `value === '<Super>l'`.
  - `world`:
    - `xkbOptions` and `sources` are read;
    - `overlayKey === null` with `fixOverlayKey: false`, and the mutter value with `true`;
    - `superKeyMode === 1` (Alt-Tab schema default).
  - `defaultValue`: `xkb-options` → `[]`.
- [ ] **Step 2: Run** `timeout 60 gjs -m tests/run.js tests/test-keyboard-settings.js`. Expected: FAIL.
- [ ] **Step 3: Implement `K/settings.js`.**
  - Module schemas: for each folder in `modulesDir` that has `schemas/gschemas.compiled`, use `Gio.SettingsSchemaSource.new_from_directory(dir, default, false).list_schemas(false)[0]` (non-relocatable). Memoize the result.
  - Relocatable schemas: `new Gio.Settings({settings_schema, path, backend?})`.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then run the full suite and check-all.
- [ ] **Step 5: Commit** `feat(keyboard-shortcut): settings backend and keybinding scan`.

### Task 6: The reconcile controller

**Files:**
- Create: `K/controller.js`
- Test: `tests/test-keyboard-controller.js`

**Interfaces:**
- Consumes: Tasks 1, 3, 4. `readWorld` is injected (Task 5 signature).
- Produces: `class KeyboardController({gcm, ledger, readRefs, readWorld, runtime})`, where:
  - `gcm` = `{getBoolean(key), getStrv(key), getString(key), setString(key, value)}`;
  - `readRefs() → ref[]` (Task 5 `bindingRefs` with the backends bound);
  - `readWorld(refs, {fixOverlayKey})` (Task 5 `readWorld` with the backends bound);
  - `runtime` = `{ctrlShift: {sync(on) → string|null}, screenshot: {sync(on) → string|null}}` (the return value is a runtime problem).
  - Methods:
    - `async reconcile({fixOverlayKey = false} = {})`. While a pass runs, a further call sets a dirty flag. The running pass loops once more, and later calls `await` the same pass.
    - `stop()`. Later calls do nothing.
- Pass order:
  1. Read the switches, `arm`, and the screenshot key (`getStrv(...)[0] ?? null`).
  2. `ledger.release(id, owner)` for all four ids.
  3. `readWorld`.
  4. `ledger.apply(id, planConflicts(...))` for each active id.
  5. `runtime.ctrlShift.sync(on)`. `runtime.screenshot.sync(on && usable key && no problem)`.
  6. Write `keyboard-status` as JSON `{id: statusEntry(...)}` only when the text differs.
- Each id runs in its own `try/catch`. An exception becomes that id's `runtimeProblem`.

- [ ] **Step 1: Write the failing tests.** Fake settings backend (Task 3 style) plus fake runtime parts that record `sync` calls.
  - `nothing to fix writes nothing`:
    - the world is already clean and the status text is already equal;
    - after `reconcile()`, zero `set` calls on any fake settings and zero `setString` calls on `gcm`.
  - `caps on, then off`:
    - on → xkb fixed, status `caps.state === 'active'`, `changed` non-empty;
    - off → xkb back to the original, `caps.state === 'off'`, snapshot `{}`.
  - `both on, caps off` (Review Focus 1):
    - start `['grp:ctrl_shift_toggle','grp:alt_shift_toggle']`;
    - caps on, then ctrl-shift on, then caps off → `['grp:alt_shift_toggle']`;
    - then ctrl-shift off → the start list.
  - `G2 re-clear`: ctrl-shift on; a fake external write adds `grp:lctrl_toggle`; `reconcile()` → removed, with a second entry.
  - `overlay-key not chased` (Review Focus 3): super on with `fixOverlayKey: true` → `Super`; an external write `''`, then `reconcile()` → still `''`.
  - `unusable stored key` (Review Focus 4): `keyboard-area-screenshot-key = ['s']` → `screenshot.sync(false)`, status `problem`.
  - `failsafe`:
    - `runtime.screenshot.sync` throws → screenshot `problem`, caps still `active`;
    - a ledger failure on one id leaves the others applied.
  - `coalesced`: two `reconcile()` calls in the same tick → exactly 2 passes.
  - `stopped`: `stop()` then `reconcile()` → no reads, no writes.
- [ ] **Step 2: Run** `timeout 60 gjs -m tests/run.js tests/test-keyboard-controller.js`. Expected: FAIL.
- [ ] **Step 3: Implement `K/controller.js`.**
- [ ] **Step 4: Run** the same command. Expected: PASS. Then run the full suite and check-all.
- [ ] **Step 5: Commit** `feat(keyboard-shortcut): reconcile controller`.

### Task 7: Shell runtime and wiring

**Files:**
- Create:
  - `K/ctrlShift.js`
  - `K/screenshotKey.js`
  - `K/subsystem.js`
- Modify: `M/extension.js` (start in `#startStep3`; stop right after the frame probe in `disable()`)
- Test: none in bare gjs (shell-only). Verified in Task 10. Every pure decision is already tested in Tasks 2 and 6.

**Interfaces:**
- Consumes: `Detector` and `describeEvent` (Task 2), `KeyboardController` (Task 6), Task 5 backends, `Turns` (`lib/turns.js`).
- Produces:
  - `MODES = Shell.ActionMode.ALL & ~(LOGIN_SCREEN | LOCK_SCREEN | UNLOCK_SCREEN)`, exported from `K/ctrlShift.js`.
  - `class CtrlShiftSwitcher(settings)`:
    - `sync(on) → string|null`;
    - `destroy()`.
  - `class AreaScreenshotKey(settings)`:
    - `sync(on) → string|null`;
    - `destroy()`.
  - `class KeyboardSubsystem(settings, {modulesDir})`:
    - `start()`;
    - `stop()`.
- `CtrlShiftSwitcher.sync(true)`:
  1. `Main.wm.addKeybinding('keyboard-ctrl-shift-arm', settings, Meta.KeyBindingFlags.NONE, MODES, () => {})`. A result of `Meta.KeyBindingAction.NONE` returns `'GNOME refused the Ctrl+Shift binding'`.
  2. Connect `global.window_manager` `filter-keybinding`:
     - own binding → `detector.arm(describeEvent(Clutter.get_current_event(), Clutter))`, add a watch if armed and none exists, return `true`;
     - any other binding → return `false`.
  3. The watch is `global.backend.get_core_idle_monitor().add_user_active_watch(...)`. Its callback clears the watch id, then acts on `detector.next(...)`:
     - `wait` → add a new watch;
     - `switch` → call the switcher;
     - `cancel` → do nothing.
  4. The switcher is `getInputSourceManager()._modifiersSwitcher()` from `resource:///org/gnome/shell/ui/status/keyboard.js`. If it is missing, return `'GNOME Shell has no input source switcher to call'` and bind nothing.
- `CtrlShiftSwitcher.sync(false)` and `destroy()`: remove the watch, disconnect, `Main.wm.removeKeybinding`, `detector.reset()`. Calling it twice is safe.
- `AreaScreenshotKey`:
  - Binds `keyboard-area-screenshot-key` with `Meta.KeyBindingFlags.IGNORE_AUTOREPEAT` and `MODES`.
  - Handler:
    1. If `Main.screenshotUI._selectionButton` exists, set its `checked` to `true`. Otherwise keep the problem `Opens the screenshot tool, but Selection cannot be chosen in advance`.
    2. Then `Main.screenshotUI.open().catch(e => logError(e, …))`.
  - mutter follows later changes of the key's value by itself, so there is no re-bind on change.
- `KeyboardSubsystem.start()`:
  1. Create the backends (`modulesDir` = `GLib.path_get_dirname(this.path)` passed from `extension.js`), the ledger, the runtime parts and the controller. `gcm` and the runtime parts wrap the GCM settings.
  2. Connect GCM `changed` for keys that start with `keyboard-`, except `keyboard-status` and `keyboard-snapshot`. Pass `fixOverlayKey: key === 'keyboard-super-appgrid'`.
  3. After each pass, `watchAny` every handle the pass opened that is not yet watched. Ignore `overlay-key` events.
  4. Queue the first `reconcile({fixOverlayKey: true})` with `new Turns().run(...)` (spec §3).
- `KeyboardSubsystem.stop()`: cancel the turns, unwatch everything, `controller.stop()`, `destroy()` both runtime parts. Each step in its own `try`.

- [ ] **Step 1: Implement the three files and the `extension.js` wiring.**
- [ ] **Step 2: Run** the full suite and `./tools/check-all.sh`. Expected: no regressions, `ALL CHECKS PASSED`. Private API flagged by `check-shell-api.py` gets the allowlisting the tool asks for, with a comment that names the GNOME 50 source line.
- [ ] **Step 3: Testbed smoke.** Run `bash ./shield.sh KB-smoke 0` with the extension enabled (no `NOEXT`), after the safety checks of Global Constraints. Expected:
  - the log has `[gnome-customizer-manager] API engine active`;
  - no JS error mentions `keyboard`;
  - the safety checks are unchanged afterwards.
- [ ] **Step 4: Commit** `feat(keyboard-shortcut): shell runtime for Ctrl+Shift and the area key`.

### Task 8: Super opens the app grid

**Files:**
- Create: `K/superKey.js`
- Modify:
  - `M/lib/API.js`: add `superToAppGridEnable(isStickyKeys)` and `superToAppGridDisable()` next to `doubleSuperToAppGridDisable`;
  - `M/subsystems/workspace-control.js`.
- Test: `tests/test-keyboard-super.js`

**Interfaces:**
- Produces:
  - `superAppGridPress(overview, stickyKeys: boolean) → 'ignored'|'hide'|'apps'` (pure):
    - sticky keys on → `'ignored'`;
    - `overview.visible` → `overview.hide()`;
    - else → `overview.showApps()`.
  - `API.superToAppGridEnable(isStickyKeys: () => boolean)`:
    - does nothing when it is already enabled;
    - otherwise `this.blockOverlayKey()`, then `this._superAppGridSignalId = global.display.connect('overlay-key', () => superAppGridPress(this._main.overview, isStickyKeys()))`.
  - `API.superToAppGridDisable()`: does nothing when not enabled; otherwise disconnects, deletes the id, then `this.unblockOverlayKey()`.
- WorkspaceControl:
  - Connects `changed::keyboard-super-appgrid` → `#applyOverlayKey(false)`.
  - `#applyOverlayKey(force)` always calls `api.superToAppGridDisable()` first. Then:
    - `force` → the existing branch;
    - `keyboard-super-appgrid` on → `api.doubleSuperToAppGridEnable(); api.unblockOverlayKey(); api.superToAppGridEnable(() => this.#stickyKeys())`;
    - else → the existing branches.
  - `#stickyKeys()` reads `stickykeys-enable` from a lazily created `org.gnome.desktop.a11y.keyboard` Gio.Settings. The settings object is dropped in `stop()`.

- [ ] **Step 1: Write the failing tests.**
  - `superAppGridPress`, with a fake overview: all three outcomes, and the call counts of `hide` and `showApps`.
  - `WorkspaceControl call order`, with fake settings (get_boolean/get_int/connectObject/disconnectObject) and a fake API that records calls:
    - start with the option on → `superToAppGridDisable, doubleSuperToAppGridEnable, unblockOverlayKey, superToAppGridEnable` appear in this order inside the overlay-key part;
    - flip the option off → `superToAppGridDisable` comes before `unblockOverlayKey`;
    - `stop()` → `superToAppGridDisable` is called.
- [ ] **Step 2: Run** `timeout 60 gjs -m tests/run.js tests/test-keyboard-super.js`. Expected: FAIL.
- [ ] **Step 3: Implement** `K/superKey.js`, the two API methods, and the WorkspaceControl change.
- [ ] **Step 4: Run** the same command, the full suite and check-all. Expected: PASS and `ALL CHECKS PASSED`.
- [ ] **Step 5: Commit** `feat(keyboard-shortcut): Super opens the app grid`.

### Task 9: The prefs page

**Files:**
- Create: `K/prefs.js`
- Modify: `M/prefs.js`
  - a section `keyboard-shortcut`, titled `Keyboard Shortcut`, icon `input-keyboard-symbolic`, pushed right after the `PAGES` loop;
  - the `Super key` group of the overview page gets `managedBy: 'keyboard-super-appgrid'`.
- Verify: the prefs harness (`.git/claude-wip/prefs-harness/run.js`, untracked tool): add a keyboard section.

**Interfaces:**
- Consumes: `statusText`, `NO_ANSWER_MS` (Task 4), `isUsableShortcut`, `OPTIONS` (Task 1).
- Produces:
  - `buildKeyboardPage(settings) → Adw.PreferencesPage`, following the mock in spec §5.6:
    - groups `Input source switching`, `Screenshot`, `Super key`;
    - each option = an `Adw.SwitchRow` bound to its key, then a status `Adw.ActionRow` named `keyboard-status-<id>`. Its title is the status text; its subtitle is `changed` joined with `, `.
  - `shortcutFromKey(keyval, keycode, mask) → {action:'ignore'|'cancel'|'clear'|'set'|'refuse', accel?: string}`:
    - modifier keyval → `ignore`;
    - Esc without modifiers → `cancel`;
    - BackSpace without modifiers → `clear`;
    - otherwise `Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask & Gtk.accelerator_get_default_mod_mask())` → `set` when `isUsableShortcut`, else `refuse`.
  - The key button:
    - its label is `Gtk.accelerator_get_label` of the stored key, or `Disabled`;
    - it opens an `Adw.AlertDialog` (heading `Press the new shortcut`, body `Esc cancels, Backspace clears`) with an `EventControllerKey`;
    - `refuse` sets the body to `Add Ctrl, Alt or Super to this key`.
- `buildPage` in `M/prefs.js`: a row of a group with `managedBy` is sensitive only when `!managedBy` and its `dependsOn` (if any) is on. The group description becomes `Managed by Keyboard Shortcut while "Super opens the app grid" is on`. Both are synced on `changed::` of both keys; the handlers are disconnected on page `destroy`.
- Status rows update on `changed::keyboard-status` and on each switch key. When a switch and its status `on` differ, one GLib timeout of `NO_ANSWER_MS` re-renders. The timeout is removed on update and on page `destroy`.

- [ ] **Step 1: Implement `K/prefs.js` and the `M/prefs.js` changes.**
- [ ] **Step 2: Extend the prefs harness and run it.** Command: `GSETTINGS_BACKEND=memory H=$PWD/.git/claude-wip/prefs-harness REPO=$PWD timeout 120 gjs -m $H/run.js`. Checks:
  - the page builds, with 4 switch rows and 4 status rows;
  - flipping each switch row writes its key;
  - `shortcutFromKey` with `s` and Super gives `set '<Super>s'`, plain `s` gives `refuse`, Esc gives `cancel`, BackSpace gives `clear`;
  - status rows show active, problem and off texts from a written `keyboard-status`;
  - with a switch on and status `on:false`, the row shows waiting, then the absent text after `NO_ANSWER_MS`;
  - the overview `Super key` rows are insensitive when `keyboard-super-appgrid` is true and sensitive again when it is false.

  Expected: every check prints PASS and the harness exits 0.
- [ ] **Step 3: Run** the full suite and check-all. Expected: green and `ALL CHECKS PASSED`.
- [ ] **Step 4: Commit** `feat(keyboard-shortcut): Keyboard Shortcut prefs page`.

### Task 10: Testbed verification and the record

**Files:**
- Create (scratch, untracked): a PRE chunk `kbtest.js` in the session scratchpad, plus a DCONF keyfile in the `ibus-gate.dconf` style (built-in xkb engines only).
- Modify: `docs/superpowers/specs/2026-12-10-keyboard-shortcut-design.md` §7 (append a short "Kết quả testbed" note with the run name and results).

**Interfaces:** consumes everything above, running inside the testbed shell.

- [ ] **Step 1: Safety checks before the run.**
- [ ] **Step 2: Run** `REALIBUS=1 DCONF=<keyfile> PRE=<kbtest.js> bash ./shield.sh KB-verify 0`, with the extension enabled and the GTK4 client from the gate. The chunk checks each item of spec §7 "Testbed" and prints `PASS`/`FAIL` per line:
  1. The 11 spike cases on the real subsystem, through the virtual keyboard. Ctrl+Shift also switches while the overview is open.
  2. The client receives every key of Ctrl+Shift+C; no Shift press or release is missing.
  3. A conflicting option written into `xkb-options` while the switch is on is removed again.
  4. Super opens the app grid; pressing it again closes the overview.
  5. The area key opens the screenshot UI with `_selectionButton.checked === true`.
  6. Round trip: `dconf dump /` of the testbed before switching on equals the dump after switching off.
  7. Leaks after `stop()`:
     - `GObject.signal_handler_find` finds no handler of ours on `global.window_manager` `filter-keybinding`;
     - `Main.wm` has no keybinding named `keyboard-*`;
     - no idle-monitor watch.
  8. Idle: with every option on and no input for 10 s, no GLib source of ours runs. Use the leak method of the earlier features.
- [ ] **Step 3: Run** 3 lock/unlock cycles with shield.sh's real lock cycle. Expected:
  - the `keyboard-snapshot` and `keyboard-status` values are byte-identical before and after;
  - the dconf mtime of the testbed did not change on unlock with nothing to fix;
  - the leak checks of Step 2 item 7 pass after the third cycle, and after the third unlock exactly one `filter-keybinding` handler of ours exists;
  - no JS error.
- [ ] **Step 4: Safety checks after the run.** Every check unchanged; no ALERT line.
- [ ] **Step 5: Record and commit.** Append the results to spec §7. Commit `docs(keyboard-shortcut): testbed result`.
- [ ] **Step 6: Hand the real-machine checklist of spec §7 to the user** for after re-login. This is not a commit.
