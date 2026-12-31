// Imported first on purpose: lib/guard.js patches GObject.registerClass as a
// side effect of being evaluated, and ESM evaluates imports in source order, so
// this guarantees every GObject class in the tree is registered through the
// patched function.
import {guardClass} from './lib/guard.js';
import {installPanelKeeper, uninstallPanelKeeper} from './lib/panelKeeper.js';
import {Metrics} from './lib/metrics.js';

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Lightbox from 'resource:///org/gnome/shell/ui/lightbox.js';

import TopbarExtension from './modules/alienware-topbar@hsx2coder/extension.js';
import DashToPanelExtension from './modules/alienware-dash-to-panel@hsx2coder/extension.js';
import DingExtension from './modules/alienware-desktop-enable-gnome@hsx2coder/extension.js';
import AdvancedAltTabExtension from './modules/alienware-advanced-alt-tab@hsx2coder/extension.js';
import GnomeCustomizerManagerExtension from './modules/alienware-gnome-customizer-manager@hsx2coder/extension.js';

import {MODULES, buildSubMetadata} from './modules.js';
import {runMigrations} from './migrations.js';
import {
    LockChromeFade, WARMUP_OPACITY, afterNextFrame, beginSuiteBuild,
    endSuiteBuild, installShieldFx, isLockAnimating, isLoginBuilding,
    isUnlocking, setLoginBuilding, setRebuildPending, setSuiteActive,
    uninstallShieldFx, whenSettled,
} from './lib/shieldFx.js';
import {prefetch_sensors} from './modules/alienware-topbar@hsx2coder/subsystems/system-monitor/common.js';
import {Turns} from './lib/turns.js';

const LOGIN_REVEAL_DEADLINE = 2500;

const CLASS_REGISTRY = {
    'alienware-topbar@hsx2coder': TopbarExtension,
    'alienware-dash-to-panel@hsx2coder': DashToPanelExtension,
    'alienware-desktop-enable-gnome@hsx2coder': DingExtension,
    'alienware-advanced-alt-tab@hsx2coder': AdvancedAltTabExtension,
    'alienware-gnome-customizer-manager@hsx2coder': GnomeCustomizerManagerExtension,
};

/**
 * Run `fn` with the shell chrome unmapped: every visible child of uiGroup
 * except the lock screen, the window groups, the modal dialog group and the
 * on-screen keyboard. Unmapped means visible = false, set back afterwards.
 *
 * Tearing the modules down adds and removes style classes on uiGroup and
 * unloads stylesheets, and St restyles every *mapped* widget under it
 * synchronously each time (45-95 ms per change with the panels, the dock and
 * the lock dialog all mapped). The shell runs disable() on the main thread
 * right before the lock curtain starts, so all of that showed up as a freeze
 * when locking. Unmapped widgets are only marked dirty and restyle once when
 * shown again. Nothing is painted while `fn` runs, so the hide never shows.
 *
 * A child whose `visible` changes while `fn` runs was set by a module on
 * purpose and keeps that value.
 */
function withChromeUnmapped(fn) {
    const lm = Main.layoutManager;
    const keep = new Set([lm.screenShieldGroup, lm.modalDialogGroup, lm.keyboardBox]);
    const hidden = [];
    for (const child of lm.uiGroup.get_children()) {
        // the screen shield's black-out lightbox may be up (lock teardown)
        if (!child.visible || keep.has(child) || child instanceof Meta.WindowGroup ||
            child instanceof Lightbox.Lightbox)
            continue;
        child.hide();
        const entry = {child, id: 0, touched: false};
        entry.id = child.connect('notify::visible', () => {
            entry.touched = true;
        });
        hidden.push(entry);
    }
    try {
        fn();
    } finally {
        const alive = new Set(lm.uiGroup.get_children());
        for (const {child, id, touched} of hidden) {
            if (!alive.has(child))
                continue;
            child.disconnect(id);
            if (!touched)
                child.show();
        }
    }
}

let _uiBatchState = null;
let _parkedStylesheets = null;
let _cachedStylesheetPaths = null;

function _splitClassNames(names) {
    return String(names ?? '').split(/\s+/).filter(Boolean);
}

/**
 * Begin a refcounted uiGroup style-class batch. Nested calls share the outer
 * pending list and flush once when the outermost batch closes.
 */
function beginUiClassBatch() {
    const ug = Main.layoutManager.uiGroup;
    if (_uiBatchState && _uiBatchState.ug === ug) {
        _uiBatchState.depth++;
        return;
    }
    const classSet = new Set(_splitClassNames(ug.get_style_class_name()));
    const state = {ug, classSet, depth: 1, forceRefresh: false};
    _uiBatchState = state;
    ug.add_style_class_name = names => {
        for (const name of _splitClassNames(names)) {
            if (name === 'just-perfection-api-refresh-styles')
                state.forceRefresh = true;
            classSet.add(name);
        }
    };
    ug.remove_style_class_name = names => {
        for (const name of _splitClassNames(names)) {
            if (name === 'just-perfection-api-refresh-styles')
                state.forceRefresh = true;
            classSet.delete(name);
        }
    };
    ug.has_style_class_name = name => classSet.has(name);
}

function endUiClassBatch() {
    const state = _uiBatchState;
    if (!state)
        return;
    state.depth--;
    if (state.depth > 0)
        return;
    _uiBatchState = null;
    const {ug, classSet: wanted, forceRefresh} = state;
    delete ug.add_style_class_name;
    delete ug.remove_style_class_name;
    delete ug.has_style_class_name;
    const now = new Set(_splitClassNames(ug.get_style_class_name()));
    const same = now.size === wanted.size && [...wanted].every(c => now.has(c));
    if (!same)
        ug.set_style_class_name([...wanted].join(' ') || null);
    else if (forceRefresh)
        ug.style_changed();
}

/**
 * Run `fn` with uiGroup's style class changes batched into one.
 */
function withBatchedUiClasses(fn) {
    beginUiClassBatch();
    try {
        fn();
    } finally {
        endUiClassBatch();
    }
}

export default class AlienwareSuiteExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this._suiteSettings = null;
        this._loaded = new Map();
        this._signalIds = [];
        this._deferredEnableId = 0;
        this._turns = null;         // steps of a staged unlock build
        this._sessionWaitShieldId = 0;
        this._sessionWaitModeId = 0;
        this._sessionWaitPollId = 0;
        this._togglesWatched = false;
        this._validEnableKeys = null;
        this._lockFade = null;      // LockChromeFade with the teardown pending
        this._building = false;     // an unlock or login build is in flight
        this._buildToken = null;    // identifies the build in flight
        this._keyBaseline = null;   // Main.wm keybinding modes before the build
        this._startupCompleteId = 0;
        this._overviewHiddenId = 0;
        this._overviewHiddenTimeoutId = 0;
        this._heldStartupOverview = false;
        this._origStartInOverview = undefined;
        this._loginPanelHidden = false;
        this._pendingLoginBuild = false;
        this._loginPrefetchCancel = null;
        this._cancelLoginReveal = null;
        this._loginRevealGen = 0;
        this._loginChildAddedId = 0;
        this._holdingUiBatch = false;
        this._loadedTheme = null;
        this._stylesheetsComplete = false;
        this._themeChangedId = 0;
        this._inFlightModules = new Set();
        this._toggleDirty = false;
    }

    enable() {
        this.initTranslations();
        this._metrics ??= new Metrics();
        this._metrics.start();
        // lock/unlock fades; they stay installed across a locked disable()
        installShieldFx();
        setSuiteActive(true);
        // stays across a lock that keeps the modules loaded; _teardown() removes it
        installPanelKeeper(Main.panel, Main.sessionMode);
        // The lock's disable() announced this rebuild to the unlock fade. With
        // no fade running (it already ended, or this unlock had none) nothing
        // waits for it; a fade that is still waiting hears of it from
        // _beginBuild() below.
        if (!isUnlocking())
            setRebuildPending(false);

        // Unlocked again before the lock's deferred teardown ran: the modules
        // and stylesheets are all still loaded, only their chrome is hidden.
        const fade = this._lockFade;
        this._lockFade = null;

        // An unlock (and cold login) adopts/loads them as the first step of the
        // staged build instead: this enable() runs inside popMode or _startingUp,
        // on top of the shell's own work.
        const coldLogin = !fade && !!Main.layoutManager._startingUp;
        const currentTheme = St.ThemeContext.get_for_stage(global.stage)?.get_theme() ?? null;
        if ((!fade && !isUnlocking() && !coldLogin) || (fade && this._loadedTheme !== currentTheme))
            this._ensureStylesheetsLoaded();
        if (!this._themeChangedId) {
            const ctx = St.ThemeContext.get_for_stage(global.stage);
            this._themeChangedId = ctx.connect('changed', () => this._onThemeContextChanged());
        }
        this._suiteSettings = this.getSettings();

        // before any module reads its schema, so a returning user keeps the
        // values they set under the old schema ids
        if (!fade) {
            try {
                runMigrations(this, msg => log(msg), this._suiteSettings);
            } catch (e) {
                logError(e, '[alienware-suite] migration failed, continuing with defaults');
            }
        }

        const validKeys = this._suiteSettings.settings_schema.list_keys();
        this._validEnableKeys = new Set(validKeys);

        if (fade) {
            fade.revive();
            // toggles flipped while locked were not watched (disable() drops
            // the handlers); switch off what was turned off meanwhile, the
            // build below adds what was turned on
            withBatchedUiClasses(() => {
                for (const def of [...MODULES].reverse()) {
                    if (this._loaded.has(def.uuid) && this._validEnableKeys.has(def.enableKey) &&
                        !this._suiteSettings.get_boolean(def.enableKey))
                        this._disableModule(def);
                }
            });
        }

        // Defer login module build until GNOME's startup animation finishes so
        // the shell doesn't stutter during its opening transition, while still
        // applying the startup-overview preference before _prepareStartupAnimation().
        if (!fade && Main.layoutManager._startingUp) {
            const skipOverview = this._shouldSkipStartupOverview();
            let hideOverviewOnComplete = false;
            if (skipOverview) {
                if (!Main.overview?.visible) {
                    this._origStartInOverview = Main.layoutManager.startInOverview;
                    Main.sessionMode.hasOverview = false;
                    Main.layoutManager.startInOverview = false;
                    this._heldStartupOverview = true;
                } else {
                    // The usual case: GNOME read hasOverview in
                    // _prepareStartupAnimation() long before the shell got
                    // to this extension (it loads after user-theme, ddterm
                    // and wmclass-helper), so runStartupAnimation() is in
                    // flight. Hiding overviewGroup now would freeze its
                    // pending transitions and hang _doStartupAnimation().
                    // Hide cleanly on startup-complete.
                    hideOverviewOnComplete = true;
                }
            }
            setLoginBuilding(true);
            if (Main.layoutManager.panelBox) {
                Main.layoutManager.panelBox.opacity = 0;
                this._loginPanelHidden = true;
            }
            if (this._validEnableKeys.has('enable-topbar') &&
                this._suiteSettings.get_boolean('enable-topbar')) {
                this._loginPrefetchCancel?.cancel();
                this._loginPrefetchCancel = new Gio.Cancellable();
                prefetch_sensors(['temp', 'fan'], this._loginPrefetchCancel).catch(() => {});
            }
            this._startupCompleteId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupCompleteId);
                this._startupCompleteId = 0;
                this._pendingLoginBuild = false;
                if (this._heldStartupOverview) {
                    if (!this._isLockedState())
                        Main.sessionMode.hasOverview = true;
                    if (this._origStartInOverview !== undefined) {
                        Main.layoutManager.startInOverview = this._origStartInOverview;
                        this._origStartInOverview = undefined;
                    }
                    this._heldStartupOverview = false;
                }
                if (hideOverviewOnComplete && Main.overview?.visibleTarget) {
                    Main.overview.hide();
                    // The stylesheet loads and first module enables right
                    // after startup-complete are the heaviest frames of the
                    // login; run under the close animation they made it
                    // stutter. Build once the Overview is off screen.
                    if (Main.overview.visible && this._suiteSettings) {
                        this._startLoginBuildAfterOverview();
                        return;
                    }
                }
                this._startLoginBuild();
            });
            return;
        }

        // The shell enables an extension as soon as its session mode matches.
        // During a lock/unlock the mode can flip back and forth, so building
        // every module (topbar clones, desktop icons, dash) inside that window
        // puts actors on a stage Mutter is rebuilding -- the teardown of those
        // actors then deadlocks the shell main loop. Defer until 'user' is the
        // settled mode instead of trusting the enable() timing; on an unlock
        // that is the idle right after popMode, with the lock dialog still up
        // and waiting for us (see lib/shieldFx.js).
        if (isUnlocking() || !this._isSessionSettled()) {
            if (isUnlocking())
                this._beginBuild();
            else
                log('[alienware-suite] session not settled, deferring module enable');
            this._waitForSettledSession();
            return;
        }

        this._enableModules();
    }

    _startLoginBuild() {
        this._pendingLoginBuild = false;
        if (!this._suiteSettings)
            return;
        if (!this._isSessionSettled()) {
            this._pendingLoginBuild = true;
            this._waitForSettledSession();
            return;
        }
        this._beginBuild();
        this._enableModules({isLogin: true});
    }

    _startLoginBuildAfterOverview() {
        this._stopWaitingForOverview();
        this._pendingLoginBuild = true;
        const go = () => {
            this._stopWaitingForOverview();
            this._startLoginBuild();
        };
        this._overviewHiddenId = Main.overview.connect('hidden', go);
        // 'hidden' is the normal path; this only covers a close that never
        // completes (the Overview reopened mid-animation, say).
        this._overviewHiddenTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            this._overviewHiddenTimeoutId = 0;
            go();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopWaitingForOverview() {
        if (this._overviewHiddenId) {
            Main.overview.disconnect(this._overviewHiddenId);
            this._overviewHiddenId = 0;
        }
        if (this._overviewHiddenTimeoutId) {
            GLib.source_remove(this._overviewHiddenTimeoutId);
            this._overviewHiddenTimeoutId = 0;
        }
    }

    _shouldSkipStartupOverview() {
        const valid = this._validEnableKeys;
        const s = this._suiteSettings;
        if (!valid || !s)
            return false;
        const modulesDir = this.dir.get_child('modules');
        for (const def of MODULES) {
            if (!valid.has(def.enableKey) || !s.get_boolean(def.enableKey))
                continue;
            const Klass = CLASS_REGISTRY[def.uuid];
            if (Klass?.shouldSkipStartupOverview?.(modulesDir.get_child(def.uuid)))
                return true;
        }
        return false;
    }

    _acquireUiBatch() {
        if (this._holdingUiBatch)
            return;
        this._holdingUiBatch = true;
        beginUiClassBatch();
    }

    _releaseUiBatch() {
        if (!this._holdingUiBatch)
            return;
        this._holdingUiBatch = false;
        endUiClassBatch();
    }

    _beginBuild() {
        if (this._building)
            return;
        this._building = true;
        this._buildToken = {};
        beginSuiteBuild();
    }

    _endBuild() {
        if (!this._building)
            return;
        this._building = false;
        this._buildToken = null;
        endSuiteBuild();
    }

    /** True from the moment the shell starts locking until it is unlocked. */
    _isLockedState() {
        return Main.sessionMode?.isLocked ||
            Main.sessionMode?.currentMode === 'unlock-dialog' ||
            !!Main.screenShield?.locked;
    }

    /**
     * On unlock the shell enables extensions as soon as 'unlock-dialog' is
     * popped, but ScreenShield only clears `locked` once its slide-out
     * animation completes. That animation needs painted frames, so with the
     * outputs in DPMS-off or an RDP session without a client it can take
     * arbitrarily long. A fixed retry budget gave up and left the session
     * with no panel/dock/desktop until the next lock, so wait on the actual
     * signals instead, with a cheap periodic check as a safety net.
     */
    _waitForSettledSession() {
        this._stopWaitingForSession();

        const tryEnable = () => {
            if (!this._suiteSettings || !this._isSessionSettled())
                return false;
            this._stopWaitingForSession();
            // Let the shell finish the emission that settled the session
            // before actors are added to the stage.
            this._deferredEnableId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._deferredEnableId = 0;
                if (this._suiteSettings && this._isSessionSettled()) {
                    const isLogin = this._pendingLoginBuild;
                    this._pendingLoginBuild = false;
                    if (isLogin)
                        this._beginBuild();
                    this._enableModules({isLogin});
                } else if (this._suiteSettings)
                    this._waitForSettledSession();
                return GLib.SOURCE_REMOVE;
            });
            return true;
        };

        if (Main.screenShield) {
            this._sessionWaitShieldId = Main.screenShield.connect(
                'locked-changed', () => tryEnable());
        }
        this._sessionWaitModeId = Main.sessionMode.connect(
            'updated', () => tryEnable());
        this._sessionWaitPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            if (!this._suiteSettings || !this._isSessionSettled())
                return GLib.SOURCE_CONTINUE;
            // returning REMOVE below drops this source; don't remove it twice
            this._sessionWaitPollId = 0;
            tryEnable();
            return GLib.SOURCE_REMOVE;
        });

        // already settled (an unlock fade is holding the dialog up for us)
        tryEnable();
    }

    _stopWaitingForSession() {
        if (this._sessionWaitShieldId) {
            Main.screenShield?.disconnect(this._sessionWaitShieldId);
            this._sessionWaitShieldId = 0;
        }
        if (this._sessionWaitModeId) {
            Main.sessionMode.disconnect(this._sessionWaitModeId);
            this._sessionWaitModeId = 0;
        }
        if (this._sessionWaitPollId) {
            GLib.source_remove(this._sessionWaitPollId);
            this._sessionWaitPollId = 0;
        }
    }

    /** True when the shell is in the settled interactive session. */
    _isSessionSettled() {
        const mode = Main.sessionMode?.currentMode;
        if (mode && mode !== 'user')
            return false;
        if (Main.sessionMode?.isLocked)
            return false;
        // ScreenShield only clears `locked` when the dialog is gone; during
        // the unlock fade the dialog stays up until we are built
        if (Main.screenShield?.locked && !isUnlocking())
            return false;
        return true;
    }

    _enableModules(opts = {}) {
        const validKeys = this._validEnableKeys ?? new Set();
        // what Main.wm allowed before the modules added their keybindings;
        // the lock fade switches off everything added on top of it
        if (this._loaded.size === 0)
            this._keyBaseline = {...Main.wm?._allowedKeybindings};
        // checked when the module's turn comes, so a toggle flipped during a
        // staged build is honoured
        const wanted = def => validKeys.has(def.enableKey) &&
            !this._loaded.has(def.uuid) &&
            !!this._suiteSettings?.get_boolean(def.enableKey);

        if (this._building) {
            this._buildSequential(wanted, opts);
        } else {
            withBatchedUiClasses(() => {
                for (const def of MODULES) {
                    if (wanted(def))
                        this._enableModule(def);
                }
            });
        }

        // Watch toggles once, regardless of which path enabled the modules.
        if (!this._togglesWatched) {
            this._togglesWatched = true;
            for (const def of MODULES) {
                if (!validKeys.has(def.enableKey))
                    continue;
                const handlerId = this._suiteSettings.connect(
                    `changed::${def.enableKey}`,
                    () => this._reactToToggle(def),
                );
                this._signalIds.push(handlerId);
            }
        }
    }

    _collectPanelActors() {
        const actors = new Set();
        if (Main.layoutManager.panelBox)
            actors.add(Main.layoutManager.panelBox);
        for (const p of global.dashToPanel?.panels ?? []) {
            if (p?.panelBox)
                actors.add(p.panelBox);
        }
        for (const child of Main.layoutManager.uiGroup.get_children()) {
            if (child.name === 'panelBox' || child._isClonePanelBox) {
                actors.add(child);
                continue;
            }
            const first = child.get_first_child?.();
            if (first?.name === 'panelBox')
                actors.add(first);
        }
        return actors;
    }

    _installLoginHideWatcher() {
        if (this._loginChildAddedId)
            return;
        const ug = Main.layoutManager.uiGroup;
        if (!ug)
            return;
        this._loginChildAddedId = ug.connect('child-added', (_ug, child) => {
            if (!isLoginBuilding())
                return;
            if (child?.name === 'panelBox' || child?._isClonePanelBox) {
                child.opacity = 0;
                return;
            }
            const first = child?.get_first_child?.();
            if (first?.name === 'panelBox')
                first.opacity = 0;
        });
    }

    _removeLoginHideWatcher() {
        if (this._loginChildAddedId) {
            try {
                Main.layoutManager.uiGroup?.disconnect(this._loginChildAddedId);
            } catch {}
            this._loginChildAddedId = 0;
        }
    }

    _startLoginReveal() {
        this._cancelLoginReveal?.();
        this._cancelLoginReveal = null;
        const gen = ++this._loginRevealGen;
        const startUs = GLib.get_monotonic_time();

        let deadlineId = 0;
        let cancelSettle = null;
        let cancelFrame = null;
        let done = false;

        const stop = () => {
            done = true;
            if (deadlineId) {
                GLib.source_remove(deadlineId);
                deadlineId = 0;
            }
            cancelSettle?.();
            cancelSettle = null;
            cancelFrame?.();
            cancelFrame = null;
            if (this._cancelLoginReveal === cancel)
                this._cancelLoginReveal = null;
        };

        const revealNow = (via = 'settle') => {
            if (done || gen !== this._loginRevealGen)
                return;
            stop();
            const elapsedMs = Math.round((GLib.get_monotonic_time() - startUs) / 1000);
            log(`[alienware-suite][perf] phase=login-reveal elapsed=${elapsedMs}ms via=${via}`);
            this._removeLoginHideWatcher();
            setLoginBuilding(false);
            const animate = St.Settings.get().enable_animations;
            const mode = Clutter.AnimationMode.EASE_OUT_QUAD;
            let pendingEases = 0;
            for (const actor of this._collectPanelActors()) {
                if (actor.opacity >= 255)
                    continue;
                actor.remove_transition('opacity');
                if (animate && actor.mapped) {
                    pendingEases++;
                    actor.ease({
                        opacity: 255,
                        duration: 320,
                        mode,
                        onStopped: () => {
                            pendingEases--;
                            if (pendingEases <= 0 && gen === this._loginRevealGen)
                                this._loginPanelHidden = false;
                        },
                    });
                } else {
                    actor.opacity = 255;
                }
            }
            if (pendingEases === 0)
                this._loginPanelHidden = false;
        };

        const cancel = () => {
            stop();
        };
        this._cancelLoginReveal = cancel;

        deadlineId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOGIN_REVEAL_DEADLINE, () => {
            deadlineId = 0;
            revealNow('deadline');
            return GLib.SOURCE_REMOVE;
        });

        cancelSettle = whenSettled(() => {
            cancelSettle = null;
            if (done || gen !== this._loginRevealGen)
                return;
            this._removeLoginHideWatcher();
            setLoginBuilding(false);
            for (const actor of this._collectPanelActors()) {
                if (actor.opacity === 0) {
                    if (actor.mapped)
                        actor.opacity = WARMUP_OPACITY;
                    else
                        actor.opacity = 255;
                }
            }
            cancelFrame = afterNextFrame(() => {
                cancelFrame = null;
                revealNow('settle');
            }, 150);
        }, 900);
    }

    async _reconcileToggles(turns, token) {
        const validKeys = this._validEnableKeys ?? new Set();
        while (this._toggleDirty && this._buildToken === token && this._suiteSettings) {
            this._toggleDirty = false;
            for (const def of [...MODULES].reverse()) {
                if (this._buildToken !== token || !this._suiteSettings)
                    return;
                if (this._loaded.has(def.uuid) && validKeys.has(def.enableKey) &&
                    !this._suiteSettings.get_boolean(def.enableKey))
                    this._disableModule(def);
            }
            for (const def of MODULES) {
                if (this._buildToken !== token || !this._suiteSettings)
                    return;
                if (!this._loaded.has(def.uuid) && validKeys.has(def.enableKey) &&
                    this._suiteSettings.get_boolean(def.enableKey)) {
                    const pending = this._enableModule(def);
                    if (pending && typeof pending.then === 'function')
                        await pending;
                    if (this._buildToken !== token)
                        return;
                    if (!(await turns.nextFrame()) || this._buildToken !== token)
                        return;
                }
            }
        }
    }

    /**
     * Strictly sequential, frame-paced build for both unlock and login.
     * Awaits each module's async enable() (and a painted compositor frame)
     * before starting the next module, while holding a single uiGroup class
     * batch so the stage restyles once at the end.
     */
    _buildSequential(wanted, {isLogin = false} = {}) {
        const token = this._buildToken;
        const turns = this._turns = new Turns();
        this._acquireUiBatch();

        const hideLoginPanels = () => {
            for (const actor of this._collectPanelActors())
                actor.opacity = 0;
        };

        if (isLogin) {
            setLoginBuilding(true);
            this._installLoginHideWatcher();
            hideLoginPanels();
        }

        const buildStartUs = GLib.get_monotonic_time();
        let cssMs = 0;
        const modTimings = [];
        let lastTickUs = buildStartUs;
        let maxGapMs = 0;
        let maxGapPhase = 'init';
        let currentPhase = 'css';
        let gapProbeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const now = GLib.get_monotonic_time();
            const gapMs = (now - lastTickUs) / 1000;
            lastTickUs = now;
            if (gapMs > maxGapMs) {
                maxGapMs = gapMs;
                maxGapPhase = currentPhase;
            }
            if (this._buildToken !== token) {
                gapProbeId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        const stopGapProbe = () => {
            if (gapProbeId) {
                GLib.source_remove(gapProbeId);
                gapProbeId = 0;
            }
        };

        (async () => {
            try {
                if (!this._loadedStylesheets) {
                    currentPhase = 'css';
                    const cssStart = GLib.get_monotonic_time();
                    await this._ensureStylesheetsLoadedStaged(turns, () => this._buildToken !== token);
                    cssMs = Math.round((GLib.get_monotonic_time() - cssStart) / 1000);
                    if (this._buildToken !== token)
                        return;
                }

                for (const def of MODULES) {
                    if (this._buildToken !== token)
                        return;
                    if (!wanted(def))
                        continue;

                    const shortName = def.uuid.replace(/^alienware-|@hsx2coder$/g, '');
                    currentPhase = shortName;
                    const modStart = GLib.get_monotonic_time();
                    const pending = this._enableModule(def);
                    if (pending && typeof pending.then === 'function')
                        await pending;
                    const modMs = Math.round((GLib.get_monotonic_time() - modStart) / 1000);
                    modTimings.push(`${shortName}:${modMs}ms`);

                    if (this._buildToken !== token)
                        return;
                    if (isLogin)
                        hideLoginPanels();
                    if (!(await turns.nextFrame()) || this._buildToken !== token)
                        return;
                }

                if (this._toggleDirty && this._buildToken === token) {
                    currentPhase = 'reconcile';
                    await this._reconcileToggles(turns, token);
                    if (isLogin && this._buildToken === token)
                        hideLoginPanels();
                }

                if (this._buildToken === token) {
                    currentPhase = 'finalize';
                    // Push panel margins to DING immediately instead of waiting
                    // for PanelManager's 3s safety timer.
                    const dtp = this._loaded.get('alienware-dash-to-panel@hsx2coder');
                    dtp?.panelManager?._setDesktopIconsMargins?.(true);

                    this._releaseUiBatch();
                    const totalMs = Math.round((GLib.get_monotonic_time() - buildStartUs) / 1000);
                    log(`[alienware-suite][perf] phase=${isLogin ? 'login' : 'unlock'} ` +
                        `total=${totalMs}ms css=${cssMs}ms maxGap=${Math.round(maxGapMs)}ms@${maxGapPhase} ` +
                        `modules=${modTimings.join(',')}`);
                    if (isLogin)
                        this._startLoginReveal();
                    this._endBuild();
                }
            } catch (e) {
                logError(e, '[alienware-suite] sequential build failed');
                if (this._buildToken === token) {
                    this._releaseUiBatch();
                    if (isLogin)
                        this._startLoginReveal();
                    this._endBuild();
                } else if (isLogin) {
                    this._removeLoginHideWatcher();
                    setLoginBuilding(false);
                }
            } finally {
                stopGapProbe();
            }
        })();
    }

    disable() {
        this._metrics?.stop();
        this._metrics = null;
        this._stopWaitingForSession();
        if (this._themeChangedId) {
            try {
                St.ThemeContext.get_for_stage(global.stage)?.disconnect(this._themeChangedId);
            } catch {}
            this._themeChangedId = 0;
        }
        if (this._startupCompleteId) {
            Main.layoutManager.disconnect(this._startupCompleteId);
            this._startupCompleteId = 0;
        }
        this._stopWaitingForOverview();
        this._pendingLoginBuild = false;
        this._toggleDirty = false;
        this._loginPrefetchCancel?.cancel();
        this._loginPrefetchCancel = null;
        this._loginRevealGen++;
        this._cancelLoginReveal?.();
        this._cancelLoginReveal = null;
        this._removeLoginHideWatcher();
        setLoginBuilding(false);
        if (this._heldStartupOverview) {
            if (!this._isLockedState())
                Main.sessionMode.hasOverview = true;
            if (this._origStartInOverview !== undefined) {
                Main.layoutManager.startInOverview = this._origStartInOverview;
                this._origStartInOverview = undefined;
            }
            this._heldStartupOverview = false;
        }
        const lockingNow = isLockAnimating() && this._isLockedState();
        const hadInFlightBuild = this._building || this._inFlightModules.size > 0;
        const willParkFade = !hadInFlightBuild && lockingNow && this._loaded.size > 0;
        if (this._loginPanelHidden) {
            for (const actor of this._collectPanelActors()) {
                actor.remove_transition('opacity');
                // If LockChromeFade won't own reviving chrome (e.g. lock interrupted
                // a cold login build before modules loaded), restore opacity now so
                // panelBox never stays invisible after the subsequent unlock.
                if (!willParkFade)
                    actor.opacity = 255;
            }
            this._loginPanelHidden = false;
        }
        if (this._deferredEnableId) {
            GLib.source_remove(this._deferredEnableId);
            this._deferredEnableId = 0;
        }
        this._turns?.cancel();
        this._turns = null;
        this._endBuild();
        this._togglesWatched = false;
        this._validEnableKeys = null;
        for (const id of this._signalIds)
            this._suiteSettings?.disconnect(id);
        this._signalIds = [];

        this._lockFade?.teardownNow(); // never two pending teardowns
        const teardown = () =>
            withChromeUnmapped(() => withBatchedUiClasses(() => {
                this._releaseUiBatch();
                this._teardown();
            }));

        // isLockAnimating() spans the extension system's whole disable loop;
        // the locked check keeps a user disable racing a lock out of it, and
        // an interrupted async build must tear down immediately so pending
        // promises/turns cannot add actors on top of the lock screen.
        if (willParkFade) {
            withChromeUnmapped(() => this._releaseUiBatch());
            // Animated lock: the shell calls this inside pushMode, before the
            // lock dialog has drawn a single frame. Tearing down here is what
            // made the chrome vanish ahead of the lock screen (and stalled its
            // first frames). Fade the chrome out over the incoming dialog and
            // tear down once the screen is black instead.
            const fade = new LockChromeFade(() => {
                if (this._lockFade === fade)
                    this._lockFade = null;
                teardown();
            }, this._keyBaseline, this.uuid);
            this._lockFade = fade;
            fade.start();
        } else {
            teardown();
        }
        this._suiteSettings = null;

        setSuiteActive(false);
        // 'user' is the suite's only session mode: a locked disable() is
        // undone by the shell on unlock, and the unlock fade waits for that
        if (this._isLockedState())
            setRebuildPending(true, this.uuid);
        else
            uninstallShieldFx();
    }

    /** Disable every module, then park (on lock) or unload stylesheets. */
    _teardown() {
        withBatchedUiClasses(() => {
            for (const def of [...MODULES].reverse()) {
                if (this._loaded.has(def.uuid))
                    this._disableModule(def);
            }
        });
        this._inFlightModules.clear();
        uninstallPanelKeeper();

        if (this._isLockedState() && this._stylesheetsComplete && this._loadedStylesheets?.length) {
            _parkedStylesheets = {
                uris: this._loadedStylesheets,
                theme: this._loadedTheme,
            };
            this._loadedStylesheets = null;
            this._loadedTheme = null;
            this._stylesheetsComplete = false;
            return;
        }

        const urisToUnload = new Set([
            ...(this._loadedStylesheets ?? []),
            ...(_parkedStylesheets?.uris ?? []),
        ]);
        if (urisToUnload.size > 0) {
            const theme = St.ThemeContext.get_for_stage(global.stage)?.get_theme();
            if (theme) {
                for (const uri of urisToUnload) {
                    try {
                        theme.unload_stylesheet(Gio.File.new_for_uri(uri));
                    } catch (e) {
                        logError(e, `[alienware-suite] could not unload ${uri}`);
                    }
                }
            }
        }
        this._loadedStylesheets = null;
        this._loadedTheme = null;
        this._stylesheetsComplete = false;
        _parkedStylesheets = null;
    }

    /**
     * Reuse parked stylesheets if St.Theme did not change across lock/unlock
     * (0 ms, no CSS reparse or screenShieldGroup restyle); otherwise load fresh.
     * @returns {boolean} true if stylesheets had to be loaded from disk
     */
    _ensureStylesheetsLoaded() {
        const theme = St.ThemeContext.get_for_stage(global.stage)?.get_theme() ?? null;
        if (this._loadedStylesheets && this._stylesheetsComplete && this._loadedTheme === theme)
            return false;
        if (_parkedStylesheets && _parkedStylesheets.theme === theme && theme) {
            this._loadedStylesheets = _parkedStylesheets.uris;
            this._loadedTheme = theme;
            this._stylesheetsComplete = true;
            _parkedStylesheets = null;
            return false;
        }
        _parkedStylesheets = null;
        this._loadStylesheetsUnmapped();
        return true;
    }

    /**
     * If Main.loadTheme() replaced the St.Theme object (e.g. User Themes),
     * re-attach the suite/module stylesheets so custom themes don't wipe them.
     */
    _onThemeContextChanged() {
        if (!this._suiteSettings || !this._loadedStylesheets?.length)
            return;
        const theme = St.ThemeContext.get_for_stage(global.stage)?.get_theme() ?? null;
        if (!theme || theme === this._loadedTheme)
            return;
        this._loadedTheme = theme;
        const alreadyLoaded = new Set(
            (theme.get_custom_stylesheets?.() ?? []).map(f => f.get_uri()));
        const missing = this._loadedStylesheets.filter(uri => !alreadyLoaded.has(uri));
        if (missing.length === 0)
            return;
        withChromeUnmapped(() => {
            for (const uri of missing) {
                try {
                    theme.load_stylesheet(Gio.File.new_for_uri(uri));
                } catch (e) {
                    logError(e, `[alienware-suite] could not reload ${uri}`);
                }
            }
        });
    }

    /**
     * On unlock this runs while the lock dialog still covers the screen; with
     * the chrome unmapped each load restyles only that.
     */
    _loadStylesheetsUnmapped() {
        withChromeUnmapped(() => {
            try {
                this._loadStylesheets();
            } catch (e) {
                logError(e, '[alienware-suite] stylesheets skipped');
            }
        });
    }

    /**
     * Register the suite's own suite.css, then every module stylesheet,
     * discovered instead of declared: the old `hasStylesheet` flag was never
     * read, so the clipboard indicator, the media controller and the dash were
     * all running unstyled.
     *
     * The suite's sheet is deliberately not named stylesheet.css. The shell
     * loads that name itself, outside our control: before enable() and after
     * disable(), i.e. right at lock and unlock with everything on screen, so
     * each load restyled the panel and the lock dialog. Loading the same file
     * a second time from here also replaced the shell's entry in StTheme's
     * file map, so every lock/unlock cycle left an orphan copy in the theme
     * and restyles got slower the longer the session ran. Owning the load
     * fixes both; suite.css goes first, where the shell used to put it.
     */
    /**
     * Staged stylesheet loader for sequential builds: loads one stylesheet per
     * frame turn so 90 KB of CSS never stalls a single frame.
     * @returns {Promise<boolean>} true if any stylesheet was loaded from disk
     */
    async _ensureStylesheetsLoadedStaged(turns, isCancelled) {
        const theme = St.ThemeContext.get_for_stage(global.stage)?.get_theme() ?? null;
        if (this._loadedStylesheets && this._stylesheetsComplete && this._loadedTheme === theme)
            return false;
        if (_parkedStylesheets && _parkedStylesheets.theme === theme && theme) {
            this._loadedStylesheets = _parkedStylesheets.uris;
            this._loadedTheme = theme;
            this._stylesheetsComplete = true;
            _parkedStylesheets = null;
            return false;
        }
        _parkedStylesheets = null;
        this._stylesheetsComplete = false;
        const files = this._discoverStylesheetFiles();
        this._loadedStylesheets = [];
        this._loadedTheme = theme;
        if (!theme || files.length === 0) {
            this._stylesheetsComplete = true;
            log(`[alienware-suite] 0/${files.length} stylesheet(s) registered`);
            return false;
        }
        let loaded = 0;
        for (let i = 0; i < files.length; i++) {
            if (isCancelled?.())
                return loaded > 0;
            const file = files[i];
            withChromeUnmapped(() => {
                try {
                    theme.load_stylesheet(file);
                    this._loadedStylesheets.push(file.get_uri());
                    loaded++;
                } catch (e) {
                    logError(e, `[alienware-suite] could not load ${file.get_path()}`);
                }
            });
            if (!(await turns.nextFrame()) || isCancelled?.())
                return loaded > 0;
        }
        this._stylesheetsComplete = true;
        log(`[alienware-suite] ${loaded}/${files.length} stylesheet(s) registered`);
        return loaded > 0;
    }

    _discoverStylesheetFiles() {
        if (_cachedStylesheetPaths)
            return _cachedStylesheetPaths.map(p => Gio.File.new_for_path(p));

        const candidates = [];
        const own = this.dir.get_child('suite.css');
        if (own.query_exists(null))
            candidates.push(own);
        const modulesDir = this.dir.get_child('modules');
        let names = null;
        try {
            names = modulesDir.enumerate_children('standard::name', Gio.DIRECTORY_QUERY_FLAGS_NONE, null);
            let info;
            while ((info = names.next_file(null)) !== null) {
                const child = modulesDir.get_child(info.get_name());
                if (!child.query_file_type(Gio.FileQueryInfoFlags.NONE, null))
                    continue;
                const css = child.get_child('stylesheet.css');
                if (css.query_exists(null))
                    candidates.push(css);
            }
        } catch (e) {
            logError(e, '[alienware-suite] listing module stylesheets');
        } finally {
            try {
                names?.close(null);
            } catch {}
        }

        const valid = [];
        const validPaths = [];
        for (const file of candidates) {
            let info;
            try {
                info = file.query_info('standard::type,standard::size',
                    Gio.FileQueryInfoFlags.NONE, null);
            } catch (e) {
                logError(e, `[alienware-suite] could not stat ${file.get_path()}`);
                continue;
            }
            if (info.get_file_type() !== Gio.FileType.REGULAR ||
                info.get_size() === 0) {
                log(`[alienware-suite] skipped ${file.get_path()}`);
                continue;
            }
            valid.push(file);
            validPaths.push(file.get_path());
        }
        _cachedStylesheetPaths = validPaths;
        return valid;
    }

    _loadStylesheets() {
        const files = this._discoverStylesheetFiles();
        let loaded = 0;
        this._loadedStylesheets = [];
        this._stylesheetsComplete = false;
        try {
            const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
            this._loadedTheme = theme;
            for (const file of files) {
                try {
                    theme.load_stylesheet(file);
                    // Store the URI, never the GFile: a GFile captured from one
                    // theme instance must not be reused after a theme reload, and
                    // a URI is resolved against whatever theme is current.
                    this._loadedStylesheets.push(file.get_uri());
                    loaded++;
                } catch (e) {
                    logError(e, `[alienware-suite] could not load ${file.get_path()}`);
                }
            }
            this._stylesheetsComplete = true;
        } catch (err) {
            logError(err, '[alienware-suite] failed to access shell theme context');
        }
        log(`[alienware-suite] ${loaded}/${files.length} stylesheet(s) registered`);
    }

    _reactToToggle(def) {
        if (this._building) {
            this._toggleDirty = true;
            return;
        }
        const wantOn = this._suiteSettings.get_boolean(def.enableKey);
        const isOn = this._loaded.has(def.uuid);
        withBatchedUiClasses(() => {
            if (wantOn && !isOn)
                this._enableModule(def);
            else if (!wantOn && isOn)
                this._disableModule(def);
        });
    }

    /**
     * The extensions prefs service shows one window at a time and answers a
     * second request with "Already showing a prefs dialog" (logged, nothing
     * happens). Raise the open window instead.
     */
    openPreferences() {
        const prefs = global.get_window_actors()
            .map(a => a.get_meta_window())
            .find(w => w?.get_wm_class() === 'org.gnome.Shell.Extensions');
        if (prefs) {
            prefs.change_workspace(global.workspace_manager.get_active_workspace());
            Main.activateWindow(prefs);
            return;
        }
        super.openPreferences();
    }

    /** Enable one module; returns the promise of an async enable(), if any. */
    _enableModule(def) {
        try {
            const Klass = CLASS_REGISTRY[def.uuid];
            if (typeof Klass !== 'function')
                throw new Error(`No class registered for ${def.uuid}`);

            const subMetadata = buildSubMetadata(this, def);
            const instance = new Klass(subMetadata);
            this._loaded.set(def.uuid, instance);

            if (def.uuid === 'alienware-desktop-enable-gnome@hsx2coder') {
                Object.defineProperty(this, 'DesktopIconsUsableArea', {
                    get: () => instance.DesktopIconsUsableArea,
                    configurable: true,
                    enumerable: true,
                });
            }

            const suiteExt = this;
            instance.openPreferences = () => suiteExt.openPreferences();

            const pending = instance.enable();
            log(`[alienware-suite] enabled module ${def.uuid}`);
            // dash-to-panel's enable() is async; a rejection after its first
            // await never reaches the catch below, so clean up from here.
            if (pending && typeof pending.then === 'function') {
                this._inFlightModules.add(def.uuid);
                return pending
                    .catch(e => {
                        logError(e, `[alienware-suite] async enable of ${def.uuid} failed`);
                        if (this._loaded.get(def.uuid) !== instance)
                            return;
                        try {
                            instance.disable();
                        } catch (cleanupError) {
                            logError(cleanupError,
                                `[alienware-suite] cleanup of ${def.uuid} also failed`);
                        }
                        if (def.uuid === 'alienware-desktop-enable-gnome@hsx2coder')
                            delete this.DesktopIconsUsableArea;
                        this._loaded.delete(def.uuid);
                    })
                    .finally(() => {
                        this._inFlightModules.delete(def.uuid);
                    });
            }
        } catch (e) {
            logError(e, `[alienware-suite] failed to enable ${def.uuid}`);
            // a module that threw halfway through may already have put actors
            // in the panel; without this they stay there forever
            const partial = this._loaded.get(def.uuid);
            if (partial) {
                try {
                    partial.disable();
                } catch (cleanupError) {
                    logError(cleanupError,
                        `[alienware-suite] cleanup of ${def.uuid} also failed`);
                }
                if (def.uuid === 'alienware-desktop-enable-gnome@hsx2coder')
                    delete this.DesktopIconsUsableArea;
                this._loaded.delete(def.uuid);
            }
        }
    }

    _disableModule(def) {
        this._inFlightModules.delete(def.uuid);
        const instance = this._loaded.get(def.uuid);
        if (!instance)
            return;
        try {
            instance.disable();
        } catch (e) {
            logError(e, `[alienware-suite] failed to disable ${def.uuid}`);
        }
        if (def.uuid === 'alienware-desktop-enable-gnome@hsx2coder') {
            delete this.DesktopIconsUsableArea;
        }
        this._loaded.delete(def.uuid);
        log(`[alienware-suite] disabled module ${def.uuid}`);
    }
}

// Wrap the suite itself and every module entry point. Extension subclasses are
// plain classes, so they do not pass through GObject.registerClass; without
// this their enable()/disable() bodies would escape the guard layer.
// enable()/disable() of the modules stay unwrapped on purpose: the suite's
// _enableModule()/_disableModule() already catch, and only an exception that
// reaches them triggers the partial-enable cleanup. Swallowing it inside the
// module left half-enabled modules with actors nobody removed.
for (const [uuid, Klass] of Object.entries(CLASS_REGISTRY))
    guardClass(Klass, uuid, {skip: ['enable', 'disable']});
guardClass(AlienwareSuiteExtension, 'alienware-suite');
