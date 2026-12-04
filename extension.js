// Imported first on purpose: lib/guard.js patches GObject.registerClass as a
// side effect of being evaluated, and ESM evaluates imports in source order, so
// this guarantees every GObject class in the tree is registered through the
// patched function.
import {guardClass} from './lib/guard.js';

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
    LockChromeFade, beginSuiteBuild, endSuiteBuild, installShieldFx,
    isLockAnimating, isUnlocking, setSuiteActive, uninstallShieldFx,
} from './lib/shieldFx.js';
import {Turns} from './lib/turns.js';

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

/**
 * Run `fn` with uiGroup's style class changes batched into one.
 *
 * The modules toggle dozens of marker classes on uiGroup while they start and
 * stop (63 per lock/unlock cycle with all modules on), and St restyles the
 * whole tree under uiGroup on every single add/remove: 8-30 ms each, over
 * 200 ms per cycle in total. While `fn` runs, add/remove/has on uiGroup work
 * on a pending list instead; afterwards the list is replayed onto the classes
 * uiGroup has at that moment (so a change made behind our back is kept) and
 * written in one go, which restyles once.
 *
 * Only JS callers that go through the uiGroup instance are batched, which is
 * every caller in the suite (lib/API.js, panel/api.js, alt-tab's api.js).
 */
function withBatchedUiClasses(fn) {
    const ug = Main.layoutManager.uiGroup;
    const ops = [];
    const split = names => String(names ?? '').split(/\s+/).filter(Boolean);
    const current = () => {
        const set = new Set(split(ug.get_style_class_name()));
        for (const [add, name] of ops) {
            if (add)
                set.add(name);
            else
                set.delete(name);
        }
        return set;
    };
    ug.add_style_class_name = names => {
        for (const name of split(names))
            ops.push([true, name]);
    };
    ug.remove_style_class_name = names => {
        for (const name of split(names))
            ops.push([false, name]);
    };
    ug.has_style_class_name = name => current().has(name);
    try {
        fn();
    } finally {
        const wanted = current();
        delete ug.add_style_class_name;
        delete ug.remove_style_class_name;
        delete ug.has_style_class_name;
        const now = new Set(split(ug.get_style_class_name()));
        const same = now.size === wanted.size && [...wanted].every(c => now.has(c));
        if (!same)
            ug.set_style_class_name([...wanted].join(' ') || null);
        else if (ops.length > 0)
            ug.style_changed(); // an add+remove pair is used to force a restyle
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
        this._building = false;     // an unlock fade is waiting on our rebuild
        this._buildToken = null;    // identifies the build in flight
        this._keyBaseline = null;   // Main.wm keybinding modes before the build
    }

    enable() {
        this.initTranslations();
        // lock/unlock fades; they stay installed across a locked disable()
        installShieldFx();
        setSuiteActive(true);

        // Unlocked again before the lock's deferred teardown ran: the modules
        // and stylesheets are all still loaded, only their chrome is hidden.
        const fade = this._lockFade;
        this._lockFade = null;

        // An unlock loads them as the first step of the staged build instead:
        // this enable() runs inside popMode, on top of the shell's own work.
        if (!fade && !isUnlocking())
            this._loadStylesheetsUnmapped();
        this._suiteSettings = this.getSettings();

        // before any module reads its schema, so a returning user keeps the
        // values they set under the old schema ids
        if (!fade) {
            try {
                runMigrations(this, msg => log(msg));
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
                if (this._suiteSettings && this._isSessionSettled())
                    this._enableModules();
                else if (this._suiteSettings)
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

    _enableModules() {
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
            this._buildStaged(wanted);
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

    /**
     * The unlock rebuild, one step per main loop turn: the stylesheets, then
     * one module per step. Done in one go it held the main loop for 700-800 ms
     * on the headless testbed (230 ms in the longest single stretch), and
     * every frame and pointer update waited behind it while the lock dialog
     * sat frozen. Between steps the shell draws the frames that are due and
     * handles input; the dialog stays up until the last step has settled
     * (endSuiteBuild, then the settle probe in lib/shieldFx.js).
     *
     * The steps go through the suite's shared turn queue (lib/turns.js),
     * with the staged work of the modules (dash-to-panel's panels and
     * geometry resets, System Monitor's build): one job per main loop
     * iteration. Separate PRIORITY_LOW idles ran in one batch with no frame
     * between them. Steps one or two priorities lower were measured too: they
     * were pushed back onto dash-to-panel's own bursts, and both the stalls
     * and the build time got worse.
     */
    _buildStaged(wanted) {
        // a disable()+enable() before this build ends starts a new build;
        // only this build's steps and promises may continue or end it
        const token = this._buildToken;
        const pending = [];
        const queue = MODULES.map(def => () => {
            if (!wanted(def))
                return;
            withBatchedUiClasses(() => {
                const result = this._enableModule(def);
                if (result)
                    pending.push(result); // dash-to-panel's and the topbar's async tail
            });
        });
        if (!this._loadedStylesheets)
            queue.unshift(() => this._loadStylesheetsUnmapped());

        const turns = this._turns = new Turns();
        const step = () => {
            if (this._buildToken !== token)
                return;
            try {
                queue.shift()();
            } catch (e) {
                logError(e, '[alienware-suite] unlock build step');
            }
            if (queue.length > 0) {
                turns.run(step);
            } else {
                Promise.allSettled(pending).then(() => {
                    if (this._buildToken === token)
                        this._endBuild();
                });
            }
        };
        // already inside the idle that follows the settled session
        step();
    }

    disable() {
        this._stopWaitingForSession();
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
            withChromeUnmapped(() => withBatchedUiClasses(() => this._teardown()));

        // isLockAnimating() spans the extension system's whole disable loop;
        // the locked check keeps a user disable racing a lock out of it
        if (isLockAnimating() && this._isLockedState() && this._loaded.size > 0) {
            // Animated lock: the shell calls this inside pushMode, before the
            // lock dialog has drawn a single frame. Tearing down here is what
            // made the chrome vanish ahead of the lock screen (and stalled its
            // first frames). Fade the chrome out over the incoming dialog and
            // tear down once the screen is black instead.
            const fade = new LockChromeFade(() => {
                if (this._lockFade === fade)
                    this._lockFade = null;
                teardown();
            }, this._keyBaseline);
            this._lockFade = fade;
            fade.start();
        } else {
            teardown();
        }
        this._suiteSettings = null;

        setSuiteActive(false);
        if (!this._isLockedState())
            uninstallShieldFx();
    }

    /** Disable every module, then drop the suite and module stylesheets. */
    _teardown() {
        for (const def of [...MODULES].reverse()) {
            if (this._loaded.has(def.uuid))
                this._disableModule(def);
        }

        if (this._loadedStylesheets) {
            const theme = St.ThemeContext.get_for_stage(global.stage)?.get_theme();
            if (theme) {
                for (const uri of this._loadedStylesheets) {
                    try {
                        theme.unload_stylesheet(Gio.File.new_for_uri(uri));
                    } catch (e) {
                        // A hash lookup miss in st_theme_unload_stylesheet() is a
                        // silent no-op, so a stale entry is harmless here.
                        logError(e, `[alienware-suite] could not unload ${uri}`);
                    }
                }
            }
            this._loadedStylesheets = null;
        }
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
    _loadStylesheets() {
        const files = [];
        const own = this.dir.get_child('suite.css');
        if (own.query_exists(null))
            files.push(own);
        const modulesDir = this.dir.get_child('modules');
        // Runs on every unlock: an enumerator left open is a file descriptor
        // held until GC, and a throw here must not skip the suite's own sheet.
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
                    files.push(css);
            }
        } catch (e) {
            logError(e, '[alienware-suite] listing module stylesheets');
        } finally {
            try {
                names?.close(null);
            } catch {}
        }

        let loaded = 0;
        this._loadedStylesheets = [];
        try {
            const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
            for (const file of files) {
                // Guard the trust boundary: only existing, readable regular files
                // reach the shell, so a missing stylesheet in any module can never
                // corrupt the theme's custom stylesheet list.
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
        } catch (err) {
            logError(err, '[alienware-suite] failed to access shell theme context');
        }
        log(`[alienware-suite] ${loaded}/${files.length} stylesheet(s) registered`);
    }

    _reactToToggle(def) {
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
                return pending.catch(e => {
                    logError(e, `[alienware-suite] async enable of ${def.uuid} failed`);
                    if (this._loaded.get(def.uuid) !== instance)
                        return;
                    try {
                        instance.disable();
                    } catch (cleanupError) {
                        logError(cleanupError,
                            `[alienware-suite] cleanup of ${def.uuid} also failed`);
                    }
                    this._loaded.delete(def.uuid);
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
                this._loaded.delete(def.uuid);
            }
        }
    }

    _disableModule(def) {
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
