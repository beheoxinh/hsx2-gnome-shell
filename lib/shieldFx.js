// Lock / unlock transitions for the whole suite.
//
// Stock GNOME slides the lock curtain down on lock. On unlock it pulls the
// curtain up, and for a password unlock (logind's Unlock -> deactivate(false))
// it simply drops the curtain in one frame. The suite's chrome (panels, dock,
// desktop) sits above the shield in uiGroup and is torn down / rebuilt right
// at those moments, so the user saw:
//   lock:   the chrome vanish in the frame before the curtain started, the
//           desktop (window_group is hidden by the 'unlock-dialog' mode) go
//           black, and the first curtain frames stall
//   unlock: the bare desktop pop up, then the panels pop in a moment later
//
// This file replaces both with crossfades. For the length of a transition the
// shield is raised to the top of uiGroup, so the lock dialog covers all the
// chrome however modules add, show or animate it, and only the dialog's
// opacity is animated:
//   lock:   the dialog fades in over the live desktop. Once it is opaque the
//           suite's chrome is hidden and the shield goes back to its slot;
//           the modules are only torn down when the screen has gone black
//           (or a fallback timeout), so that stall is never on screen.
//   unlock: the dialog stays up while the suite rebuilds underneath it; once
//           the rebuild has settled the dialog fades out over the desktop.
//
// The ScreenShield hooks have to outlive the suite's locked disable() (that
// is when the unlock happens), so their state lives on globalThis and is only
// removed by a real disable.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Lightbox from 'resource:///org/gnome/shell/ui/lightbox.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {ScreenShield} from 'resource:///org/gnome/shell/ui/screenShield.js';

const LOCK_FADE_IN = 320;       // lock dialog fade in
const UNLOCK_FADE = 280;        // lock dialog fade out
const CHROME_FADE_IN = 250;     // shell chrome back over the lock screen
export const WARMUP_OPACITY = 1;       // paints, but invisible
const FIRST_FRAME_WAIT = 250;   // max wait for the warm-up frame
const READY_CAP = 2500;         // max time the unlock waits for the rebuild
const SETTLE_TICK = 16;         // settle probe interval
const SETTLE_GAP = 24;          // a probe later than this saw a stall
const SETTLE_CALM = 2;          // calm probes in a row = settled
const TEARDOWN_FALLBACK = 1600; // lock: tear down even if the screen never blanks
const TEARDOWN_MAX_WAIT = 12000; // max deferral while user is actively interacting on lock screen
const GUARD_SLACK = 400;        // extra time before a stuck fade is forced
// Hard limits: past these the transition is finished without animation, so a
// bug or a stalled main loop can never leave the session behind the shield.
const LOCK_DEADLINE = 2 * FIRST_FRAME_WAIT + LOCK_FADE_IN + GUARD_SLACK;
const UNLOCK_DEADLINE = READY_CAP + FIRST_FRAME_WAIT + UNLOCK_FADE + 2 * GUARD_SLACK + 500;

const STATE_KEY = '__alienwareShieldFx';
const STATE = globalThis[STATE_KEY] ??= {};
STATE.orig ??= null;          // original ScreenShield methods while hooked
STATE.lockAnimate ??= false;  // an animated activate() is in progress
STATE.lockAnimateId ??= 0;    // idle that ends lockAnimate
STATE.lockGen ??= 0;          // bumped per lock/unlock; stale callbacks bail
STATE.lockCancel ??= null;    // cancels pending lock fade timers/frames
STATE.suiteActive ??= false;  // the suite is enabled (not just hooked)
STATE.uninstallId ??= 0;      // idle that drops the hooks after an unlock
STATE.unlock ??= null;        // running UnlockFade
STATE.builds ??= 0;           // suite rebuilds in flight
STATE.loginBuild ??= false;   // a cold-login build is in flight
STATE.raise ??= null;         // {next, addedId, laterId} while the shield is on top
STATE.onCovered ??= new Set(); // run once the lock dialog is opaque

const ease = Clutter.AnimationMode.EASE_OUT_QUAD;

function animationsEnabled() {
    return St.Settings.get().enable_animations;
}

function removeSource(id) {
    if (id)
        GLib.source_remove(id);
    return 0;
}

/**
 * Run `cb` once, right after the next painted frame (or after `cap` ms if
 * nothing paints, e.g. with the outputs off). Returns a cancel function.
 */
export function afterNextFrame(cb, cap = FIRST_FRAME_WAIT) {
    let paintId = 0;
    let timerId = 0;
    let idleId = 0;
    let done = false;
    const stop = () => {
        done = true;
        if (paintId)
            global.stage.disconnect(paintId);
        paintId = 0;
        timerId = removeSource(timerId);
    };
    const fire = () => {
        if (done)
            return;
        stop();
        cb();
    };
    try {
        paintId = global.stage.connect('after-paint', () => {
            // leave the paint emission before touching the scene graph
            if (!idleId) {
                idleId = GLib.idle_add(GLib.PRIORITY_HIGH, () => {
                    idleId = 0;
                    fire();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
    } catch {
        paintId = 0;
    }
    timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, cap, () => {
        timerId = 0;
        fire();
        return GLib.SOURCE_REMOVE;
    });
    return () => {
        stop();
        idleId = removeSource(idleId);
    };
}

/**
 * Call `cb` once the main loop has been free of long stalls for a few probes
 * in a row, or after `cap` ms. The probe runs at PRIORITY_LOW, below the idle
 * handlers the modules use to finish building, so it also waits those out.
 * Returns a cancel function.
 */
export function whenSettled(cb, cap) {
    const start = GLib.get_monotonic_time();
    let last = start;
    let calm = 0;
    let id = GLib.timeout_add(GLib.PRIORITY_LOW, SETTLE_TICK, () => {
        const now = GLib.get_monotonic_time();
        const gap = (now - last) / 1000;
        last = now;
        calm = gap < SETTLE_GAP ? calm + 1 : 0;
        if (calm < SETTLE_CALM && (now - start) / 1000 < cap)
            return GLib.SOURCE_CONTINUE;
        id = 0;
        cb();
        return GLib.SOURCE_REMOVE;
    });
    return () => {
        id = removeSource(id);
    };
}

/**
 * The uiGroup children that are "the desktop chrome": everything stacked
 * above the screen shield except the shell's own overlays that keep working
 * over the lock screen.
 */
function isChrome(actor) {
    const lm = Main.layoutManager;
    if (actor === lm.screenShieldGroup || actor === lm.modalDialogGroup ||
        actor === lm.keyboardBox || actor === lm.screenshotUIGroup ||
        actor === lm.dummyCursor || actor === lm.screenTransition ||
        actor === global.compositor.get_feedback_group())
        return false;
    return !(actor instanceof Meta.WindowGroup || actor instanceof Lightbox.Lightbox);
}

function chromeAboveShield() {
    const lm = Main.layoutManager;
    const children = lm.uiGroup.get_children();
    const shieldAt = children.indexOf(lm.screenShieldGroup);
    return children.slice(shieldAt + 1).filter(isChrome);
}

// ---------------------------------------------------------------- stacking

function toTop() {
    const lm = Main.layoutManager;
    lm.uiGroup.set_child_above_sibling(lm.screenShieldGroup, null);
}

/** Put the shield on top of uiGroup and keep it there until restored. */
function raiseShield() {
    const lm = Main.layoutManager;
    const ug = lm.uiGroup;
    if (!STATE.raise) {
        const raise = {next: lm.screenShieldGroup.get_next_sibling(), addedId: 0, laterId: 0};
        // addChrome() restacks the new actor right after adding it, so raise
        // again before the frame is drawn as well
        raise.addedId = ug.connect('child-added', () => {
            toTop();
            if (!raise.laterId) {
                raise.laterId = global.compositor.get_laters().add(
                    Meta.LaterType.BEFORE_REDRAW, () => {
                        raise.laterId = 0;
                        if (STATE.raise === raise)
                            toTop();
                        return GLib.SOURCE_REMOVE;
                    });
            }
        });
        STATE.raise = raise;
    }
    toTop();
}

/** Put the shield back into its slot (right below panelBox). */
function restoreShield() {
    const raise = STATE.raise;
    if (!raise)
        return;
    STATE.raise = null;
    const lm = Main.layoutManager;
    const ug = lm.uiGroup;
    ug.disconnect(raise.addedId);
    if (raise.laterId)
        global.compositor.get_laters().remove(raise.laterId);
    const ref = [raise.next, lm.panelBox].find(a => a && a.get_parent() === ug && isChrome(a));
    if (ref)
        ug.set_child_below_sibling(lm.screenShieldGroup, ref);
}

/** Fade in whatever the shell shows over the lock screen (its top bar). */
function fadeInChromeAbove(duration = CHROME_FADE_IN) {
    for (const actor of chromeAboveShield()) {
        if (!actor.mapped || actor.opacity === 0 || actor.get_transition('opacity'))
            continue;
        const target = actor.opacity;
        actor.opacity = 0;
        actor.ease({opacity: target, duration, mode: ease});
    }
}

/** Run each step; a failing one is logged and the rest still run. */
function steps(what, ...fns) {
    for (const fn of fns) {
        try {
            fn();
        } catch (e) {
            logError(e, `[alienware-suite] ${what}`);
        }
    }
}

function runCovered() {
    const callbacks = [...STATE.onCovered];
    STATE.onCovered.clear();
    for (const cb of callbacks) {
        try {
            cb();
        } catch (e) {
            logError(e, '[alienware-suite] lock cover callback');
        }
    }
}

// ---------------------------------------------------------------- unlock

class UnlockFade {
    constructor(shield) {
        this._shield = shield;
        this._since = GLib.get_monotonic_time();
        this._deadlineId = 0;
        this._capId = 0;
        this._guardId = 0;
        this._cancelSettle = null;
        this._cancelFrame = null;
        this._started = false;
        this._fading = false;
        this._done = false;
    }

    // runs after the original _continueDeactivate(): the suite has been
    // enabled by then (popMode) and may be rebuilding in an idle
    start() {
        this._started = true;
        // armed first: whatever fails below, the unlock completes
        this._deadlineId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNLOCK_DEADLINE, () => {
            this._deadlineId = 0;
            console.warn('[alienware-suite] unlock fade hit its deadline, unlocking directly');
            this.finish();
            return GLib.SOURCE_REMOVE;
        });
        raiseShield();
        this._capId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, READY_CAP, () => {
            this._capId = 0;
            this._fade();
            return GLib.SOURCE_REMOVE;
        });
        if (STATE.builds === 0)
            this.suiteReady();
    }

    // the suite has finished (or never started) its rebuild
    suiteReady() {
        if (!this._started || this._fading || this._done || this._cancelSettle)
            return;
        this._cancelSettle = whenSettled(() => {
            this._cancelSettle = null;
            this._fade();
        }, READY_CAP);
    }

    _fade() {
        if (this._fading || this._done)
            return;
        this._fading = true;
        this._capId = removeSource(this._capId);
        this._cancelSettle?.();
        this._cancelSettle = null;

        // no painted frames (outputs off, headless RDP): the ease never
        // completes, so never let it hold the session locked
        this._guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            FIRST_FRAME_WAIT + UNLOCK_FADE + GUARD_SLACK, () => {
                this._guardId = 0;
                if (!this._done)
                    console.warn('[alienware-suite] unlock fade did not complete, unlocking directly');
                this.finish();
                return GLib.SOURCE_REMOVE;
            });
        // one frame first, so a pending relayout is not the fade's first step
        this._cancelFrame = afterNextFrame(() => {
            this._cancelFrame = null;
            if (this._done)
                return;
            try {
                this._shield._lockDialogGroup.ease({
                    opacity: 0,
                    duration: UNLOCK_FADE,
                    mode: ease,
                    onComplete: () => this.finish(),
                });
            } catch (e) {
                logError(e, '[alienware-suite] unlock fade');
                this.finish();
            }
        });
    }

    // Complete the deactivation the way the removed slide would have.
    finish() {
        if (this._done)
            return;
        this._done = true;
        STATE.lockGen++;
        if (STATE.unlock === this)
            STATE.unlock = null;
        this._deadlineId = removeSource(this._deadlineId);
        this._capId = removeSource(this._capId);
        this._guardId = removeSource(this._guardId);
        this._cancelSettle?.();
        this._cancelSettle = null;
        this._cancelFrame?.();
        this._cancelFrame = null;

        const shield = this._shield;
        steps('unlock finish',
            () => {
                const group = shield._lockDialogGroup;
                group.remove_all_transitions();
                group.translation_y = -global.screen_height;
            },
            () => {
                if (shield._lockScreenState !== MessageTray.State.HIDDEN)
                    shield._hideLockScreenComplete();
            },
            restoreShield);
        // GNOME's own deactivation; this is what lets the session go
        shield._completeDeactivate();
    }
}

// ---------------------------------------------------------------- hooks

function hookedActivate(animate) {
    // a re-lock while the unlock fade is still running: finish the unlock
    // first so the shield builds a fresh dialog. Nothing here may keep the
    // shell from locking.
    steps('lock prepare', () => {
        STATE.unlock?.finish();
        STATE.lockAnimate = !!animate && animationsEnabled() && !Main.sessionMode.isGreeter;
        // pushMode() disables extensions from an async loop: only the first
        // one runs inside this call, the rest from promise jobs once it has
        // returned. Promise jobs all run before the main loop's next idle, so
        // end the flag there instead of in a finally.
        STATE.lockAnimateId = removeSource(STATE.lockAnimateId);
        STATE.lockAnimateId = GLib.idle_add(GLib.PRIORITY_HIGH, () => {
            STATE.lockAnimateId = 0;
            STATE.lockAnimate = false;
            return GLib.SOURCE_REMOVE;
        });
    });
    return STATE.orig.activate.call(this, animate);
}

function hookedResetLockScreen(params) {
    const group = this._lockDialogGroup;
    const wasHidden = this._lockScreenState === MessageTray.State.HIDDEN;
    STATE.orig._resetLockScreen.call(this, params);
    if (!wasHidden)
        return;
    if (!group.get_transition('translation-y') || !animationsEnabled()) {
        group.opacity = 255;
        runCovered();
        return;
    }
    try {
        fadeInLockScreen(this, params);
    } catch (e) {
        logError(e, '[alienware-suite] lock fade, showing the lock screen directly');
        showLockScreenNow(this, params);
    }
}

function clearLockCancel() {
    const c = STATE.lockCancel;
    STATE.lockCancel = null;
    c?.();
}

/** Lock fade failed or stalled: the lock screen fully up, no animation. */
function showLockScreenNow(shield, params) {
    clearLockCancel();
    STATE.lockGen++; // stops the fade's callbacks
    const group = shield._lockDialogGroup;
    steps('lock fallback',
        () => {
            group.remove_all_transitions();
            group.translation_y = 0;
            group.opacity = 255;
        },
        () => {
            global.window_group.visible = Main.sessionMode.hasWindows &&
                !Main.layoutManager._inOverview;
        },
        runCovered,
        restoreShield);
    if (shield._lockScreenState === MessageTray.State.SHOWING)
        shield._lockScreenShown({fadeToBlack: params.fadeToBlack, animateFade: true});
}

function fadeInLockScreen(shield, params) {
    const group = shield._lockDialogGroup;
    // curtain slide -> fade; the slide's onComplete (_lockScreenShown) is
    // dropped with it and called from the fade instead
    group.remove_transition('translation-y');
    group.translation_y = 0;
    // The first frame that paints the dialog (blurred background, textures)
    // costs ~150 ms; painting it at an invisible opacity before the fade
    // starts keeps that frame out of the animation.
    group.opacity = WARMUP_OPACITY;
    raiseShield();
    // a quick lock -> unlock -> lock must not let this lock's frame callbacks
    // and guard act on the next lock's dialog
    const gen = ++STATE.lockGen;
    const current = () => gen === STATE.lockGen;

    // 'unlock-dialog' has no windows, so pushMode already hid window_group
    // (and the wallpaper inside it): the dialog would fade in over black.
    // Keep the desktop under the fade. Only window_group is put back after:
    // _updateVisibility() would also re-show tracked chrome hidden on lock.
    const lm = Main.layoutManager;
    global.window_group.show();
    const restoreWindows = () => {
        global.window_group.visible = Main.sessionMode.hasWindows && !lm._inOverview;
    };

    const fadeToBlack = params.fadeToBlack;
    let shownCalled = false;
    // The whole fade (warm-up frames included) must end by LOCK_DEADLINE:
    // the shield only goes 'active' (blanking, suspend inhibitor release)
    // from _lockScreenShown().
    let guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOCK_DEADLINE, () => {
        guardId = 0;
        if (current() && !shownCalled &&
            shield._lockScreenState === MessageTray.State.SHOWING) {
            console.warn('[alienware-suite] lock fade did not complete, showing the lock screen directly');
            showLockScreenNow(shield, params);
        }
        return GLib.SOURCE_REMOVE;
    });
    const shown = () => {
        clearLockCancel();
        guardId = removeSource(guardId);
        if (shownCalled || !current())
            return;
        shownCalled = true;
        // The guard is gone by now: a throw in our steps must not keep the
        // shield from going active (blanking, suspend inhibitor).
        steps('lock shown', restoreWindows, runCovered, restoreShield, fadeInChromeAbove);
        shield._lockScreenShown({fadeToBlack, animateFade: true});
    };
    // two frames: the first paints the dialog, the second can still carry
    // follow-up work (offscreen buffers, the intro's first step)
    const startFade = () => {
        if (!current() || shield._lockScreenState !== MessageTray.State.SHOWING)
            return; // deactivated meanwhile; the unlock owns the shield now
        if (group.opacity !== WARMUP_OPACITY) {
            // someone else set it; don't animate from there, just finish
            group.opacity = 255;
            shown();
            return;
        }
        group.ease({
            opacity: 255,
            duration: LOCK_FADE_IN,
            mode: ease,
            onStopped: finished => {
                if (finished)
                    shown();
                else if (current() && !STATE.unlock)
                    restoreWindows();
            },
        });
    };
    let cancelFrame1 = null;
    let cancelFrame2 = null;
    STATE.lockCancel = () => {
        guardId = removeSource(guardId);
        cancelFrame1?.();
        cancelFrame1 = null;
        cancelFrame2?.();
        cancelFrame2 = null;
    };
    cancelFrame1 = afterNextFrame(() => {
        cancelFrame1 = null;
        cancelFrame2 = afterNextFrame(() => {
            cancelFrame2 = null;
            startFade();
        });
    });
}

/**
 * _lockScreenShown() fades to black from a 300 ms timer it never cancels. If
 * the session is unlocked within that beat, the black-out lands on the
 * unlocked desktop (and with the unlock fade waiting for the rebuild, that
 * window is no longer tiny). The short lightbox only ever serves that timer.
 */
function hookedActivateFade(lightbox, time) {
    if (lightbox === this._shortLightbox && (STATE.unlock || !this.actor.visible))
        return;
    STATE.orig._activateFade.call(this, lightbox, time);
}

function hookedContinueDeactivate(animate) {
    clearLockCancel();
    const running = STATE.unlock;
    if (running) {
        // A repeated deactivate() while fading out. One that outlived its
        // deadline is stuck (its timers never ran): complete it now so a new
        // unlock attempt always gets the session back.
        const age = (GLib.get_monotonic_time() - running._since) / 1000;
        if (age > UNLOCK_DEADLINE + 1000)
            running.finish();
        return;
    }
    if (this._isGreeter || !animationsEnabled() || !this.actor.visible) {
        steps('unlock prepare', () => STATE.lockGen++, runCovered, restoreShield);
        STATE.orig._continueDeactivate.call(this, animate);
        return;
    }
    STATE.lockGen++;
    const fade = new UnlockFade(this);
    STATE.unlock = fade;
    try {
        STATE.orig._continueDeactivate.call(this, animate);
    } catch (e) {
        STATE.unlock = null;
        throw e;
    }
    // The original ends with a slide whose onComplete is _completeDeactivate;
    // UnlockFade.finish() calls it instead. Keep the dialog covering the
    // screen (at whatever opacity a cut-short lock fade left it) until the
    // desktop is ready to fade in.
    try {
        const group = this._lockDialogGroup;
        group.remove_all_transitions();
        group.translation_y = 0;
        STATE.onCovered.clear(); // the lock never got covered; nothing to hide
        fade.start();
    } catch (e) {
        logError(e, '[alienware-suite] unlock fade, unlocking directly');
        fade.finish();
    }
}

function hookedCompleteDeactivate() {
    STATE.orig._completeDeactivate.call(this);
    steps('unlock complete', () => {
        this._lockDialogGroup.opacity = 255;
        // The hooks outlive a locked disable(); if the suite was not enabled
        // again on unlock (switched off while locked), nothing else removes
        // them.
        if (!STATE.uninstallId) {
            STATE.uninstallId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                STATE.uninstallId = 0;
                if (!STATE.suiteActive && !Main.screenShield?.locked)
                    uninstallShieldFx();
                return GLib.SOURCE_REMOVE;
            });
        }
    });
}

/** Install the ScreenShield hooks (idempotent). */
export function installShieldFx() {
    if (!Main.screenShield)
        return;
    const proto = ScreenShield.prototype;
    if (STATE.orig) {
        if (proto.activate === hookedActivate)
            return;
        // hooks of an earlier copy of this file (reloaded while locked):
        // put the shell's methods back before hooking them again
        uninstallShieldFx();
    }
    STATE.orig = {
        activate: proto.activate,
        _resetLockScreen: proto._resetLockScreen,
        _continueDeactivate: proto._continueDeactivate,
        _completeDeactivate: proto._completeDeactivate,
        _activateFade: proto._activateFade,
    };
    proto.activate = hookedActivate;
    proto._resetLockScreen = hookedResetLockScreen;
    proto._continueDeactivate = hookedContinueDeactivate;
    proto._completeDeactivate = hookedCompleteDeactivate;
    proto._activateFade = hookedActivateFade;
}

/** Remove the hooks; only on a real disable, never while locked. */
export function uninstallShieldFx() {
    if (!STATE.orig)
        return;
    steps('unhook', () => STATE.unlock?.finish());
    clearLockCancel();
    STATE.unlock = null;
    const proto = ScreenShield.prototype;
    for (const [name, fn] of Object.entries(STATE.orig))
        proto[name] = fn;
    STATE.orig = null;
    STATE.lockAnimateId = removeSource(STATE.lockAnimateId);
    STATE.uninstallId = removeSource(STATE.uninstallId);
    STATE.lockAnimate = false;
    STATE.lockGen++;
    STATE.builds = 0;
    STATE.loginBuild = false;
    STATE.onCovered.clear();
    restoreShield();
    const group = Main.screenShield?._lockDialogGroup;
    if (group)
        group.opacity = 255;
}

/** The suite's enable()/disable() state; the hooks drop themselves when false. */
export function setSuiteActive(active) {
    STATE.suiteActive = !!active;
}

/** True while an animated lock is being activated (inside pushMode). */
export function isLockAnimating() {
    return !!STATE.orig && STATE.lockAnimate;
}

/** True while the unlock fade holds the lock dialog up. */
export function isUnlocking() {
    return !!STATE.unlock;
}

/** True while the suite is running a staged sequential build (login or unlock). */
export function isSuiteBuilding() {
    return STATE.builds > 0;
}

/** True while the suite is running a cold-login build (until reveal starts). */
export function setLoginBuilding(active) {
    STATE.loginBuild = !!active;
}

export function isLoginBuilding() {
    return !!STATE.loginBuild;
}

/** The suite started rebuilding; the unlock fade waits for endSuiteBuild(). */
export function beginSuiteBuild() {
    STATE.builds++;
}

export function endSuiteBuild() {
    STATE.builds = Math.max(0, STATE.builds - 1);
    if (STATE.builds === 0)
        STATE.unlock?.suiteReady();
}

// ---------------------------------------------------------------- lock

/**
 * Keep the suite alive under the incoming lock dialog, hide its chrome the
 * moment the dialog is opaque, and run `teardown` once the screen is black
 * (or after a fallback timeout). Until then the modules' keybindings are
 * switched off; pointer input cannot reach them, the dialog is on top.
 *
 * `baseline` is Main.wm's keybinding mode map from before the modules were
 * built; any binding added or re-enabled since belongs to the suite.
 */
export class LockChromeFade {
    constructor(teardown, baseline) {
        this._teardown = teardown;
        this._baseline = baseline ?? {};
        this._entries = [];
        this._blocked = new Map();
        this._onCovered = () => this._hide();
        this._fallbackId = 0;
        this._idleId = 0;
        this._activeId = 0;
        this._startedAt = 0;
        this._hidden = false;
        this._finished = false;
    }

    // called from disable() inside pushMode, before the dialog is shown
    start() {
        this._startedAt = GLib.get_monotonic_time();
        this._entries = chromeAboveShield()
            .filter(actor => actor.visible)
            .map(actor => {
                const entry = {actor, watchId: 0, destroyId: 0, dead: false};
                entry.destroyId = actor.connect('destroy', () => {
                    entry.dead = true;
                });
                return entry;
            });
        this._blockKeybindings();
        STATE.onCovered.add(this._onCovered);

        const shield = Main.screenShield;
        if (shield) {
            this._activeId = shield.connect('active-changed', () => {
                if (shield.active)
                    this._scheduleTeardown();
            });
        }
        this._fallbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            TEARDOWN_FALLBACK, () => {
                if (!Main.screenShield?.active &&
                    (GLib.get_monotonic_time() - this._startedAt) / 1000 < TEARDOWN_MAX_WAIT) {
                    return GLib.SOURCE_CONTINUE;
                }
                this._fallbackId = 0;
                this.teardownNow();
                return GLib.SOURCE_REMOVE;
            });
    }

    _blockKeybindings() {
        const allowed = Main.wm?._allowedKeybindings;
        if (!allowed)
            return;
        for (const [name, mode] of Object.entries(allowed)) {
            if (mode === Shell.ActionMode.NONE || this._baseline[name] === mode)
                continue;
            this._blocked.set(name, mode);
            Main.wm.allowKeybinding(name, Shell.ActionMode.NONE);
        }
    }

    _restoreKeybindings() {
        const allowed = Main.wm?._allowedKeybindings ?? {};
        for (const [name, mode] of this._blocked) {
            // still blocked by us (a module may have re-set it meanwhile)
            if (name in allowed && allowed[name] === Shell.ActionMode.NONE)
                Main.wm.allowKeybinding(name, mode);
        }
        this._blocked.clear();
    }

    _hide() {
        if (this._hidden)
            return;
        this._hidden = true;
        STATE.onCovered.delete(this._onCovered);
        for (const entry of this._live()) {
            const {actor} = entry;
            actor.hide();
            // anything that shows itself again while locked must not stay
            // over the lock screen: tear down now
            entry.watchId = actor.connect('notify::visible', () => {
                if (actor.visible)
                    this._scheduleTeardown();
            });
        }
    }

    _live() {
        return this._entries.filter(entry => !entry.dead);
    }

    _unwatch() {
        for (const entry of this._live()) {
            if (entry.watchId)
                entry.actor.disconnect(entry.watchId);
            entry.watchId = 0;
        }
    }

    _release() {
        for (const entry of this._live())
            entry.actor.disconnect(entry.destroyId);
        this._entries = [];
    }

    _stopTriggers() {
        STATE.onCovered.delete(this._onCovered);
        if (this._activeId) {
            Main.screenShield?.disconnect(this._activeId);
            this._activeId = 0;
        }
        this._fallbackId = removeSource(this._fallbackId);
        this._idleId = removeSource(this._idleId);
    }

    _scheduleTeardown() {
        if (this._finished || this._idleId)
            return;
        // out of the signal emission that triggered it
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            this.teardownNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Tear the modules down now; the shell's own chrome comes back. */
    teardownNow() {
        if (this._finished)
            return;
        this._finished = true;
        this._stopTriggers();
        this._hide();
        this._unwatch();

        // Give every binding its real mode back first: modules guard their
        // removal on the mode (dash-to-panel skips removeKeybinding() for a
        // falsy one), so a NONE left here kept their Meta binding alive with
        // a dead handler, and restoring it afterwards made the next enable()
        // skip re-adding it. Nothing can trigger a binding while this
        // synchronous teardown runs.
        this._restoreKeybindings();

        const touched = new Set();
        for (const entry of this._live()) {
            entry.watchId = entry.actor.connect('notify::visible',
                () => touched.add(entry.actor));
        }
        try {
            this._teardown();
        } finally {
            this._unwatch();
            const ug = Main.layoutManager.uiGroup;
            const screenBlanked = Boolean(Main.screenShield?._shortLightbox?.active ||
                Main.screenShield?._longLightbox?.active);
            const black = (Main.screenShield?.active && screenBlanked) || !animationsEnabled();
            for (const {actor} of this._live()) {
                if (actor.get_parent() !== ug)
                    continue; // moved by its owner
                if (touched.has(actor) && !actor.visible)
                    continue;
                // survivors are the shell's own chrome (the lock screen's top
                // bar lives in panelBox): bring them back
                actor.show();
                if (!black && !actor.get_transition('opacity')) {
                    const target = actor.opacity;
                    actor.opacity = 0;
                    actor.ease({opacity: target, duration: CHROME_FADE_IN, mode: ease});
                }
            }
            this._release();
        }
    }

    /**
     * The session came back before the teardown ran: keep the modules and
     * show their chrome again. During an unlock the shield is on top, so it
     * fades in with the desktop.
     */
    revive() {
        if (this._finished)
            return;
        this._finished = true;
        this._stopTriggers();
        this._unwatch();
        this._restoreKeybindings();
        for (const {actor} of this._live())
            actor.show();
        this._release();
    }
}
