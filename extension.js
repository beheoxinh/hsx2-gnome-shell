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

import TopbarExtension from './modules/alienware-topbar@hsx2coder/extension.js';
import DashToPanelExtension from './modules/alienware-dash-to-panel@hsx2coder/extension.js';
import DingExtension from './modules/alienware-desktop-enable-gnome@hsx2coder/extension.js';
import AdvancedAltTabExtension from './modules/alienware-advanced-alt-tab@hsx2coder/extension.js';
import GnomeCustomizerManagerExtension from './modules/alienware-gnome-customizer-manager@hsx2coder/extension.js';

import {MODULES, buildSubMetadata} from './modules.js';
import {runMigrations} from './migrations.js';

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
        if (!child.visible || keep.has(child) || child instanceof Meta.WindowGroup)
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
        this._sessionWaitShieldId = 0;
        this._sessionWaitModeId = 0;
        this._sessionWaitPollId = 0;
        this._togglesWatched = false;
        this._validEnableKeys = null;
    }

    enable() {
        this.initTranslations();


        // On unlock this runs while the lock screen is still sliding away;
        // with the chrome unmapped each load restyles only the lock dialog.
        withChromeUnmapped(() => {
            try {
                this._loadStylesheets();
            } catch (e) {
                logError(e, '[alienware-suite] stylesheets skipped');
            }
        });
        this._suiteSettings = this.getSettings();

        // before any module reads its schema, so a returning user keeps the
        // values they set under the old schema ids
        try {
            runMigrations(this, msg => log(msg));
        } catch (e) {
            logError(e, '[alienware-suite] migration failed, continuing with defaults');
        }

        const validKeys = this._suiteSettings.settings_schema.list_keys();
        this._validEnableKeys = new Set(validKeys);

        // The shell enables an extension as soon as its session mode matches.
        // During a lock/unlock the mode can flip back and forth, so building
        // every module (topbar clones, desktop icons, dash) inside that window
        // puts actors on a stage Mutter is rebuilding -- the teardown of those
        // actors then deadlocks the shell main loop. Defer until 'user' is the
        // settled mode instead of trusting the enable() timing.
        if (!this._isSessionSettled()) {
            log('[alienware-suite] session not settled, deferring module enable');
            this._waitForSettledSession();
            return;
        }

        this._enableModules();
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
        if (Main.screenShield?.locked)
            return false;
        return true;
    }

    _enableModules() {
        const validKeys = this._validEnableKeys ?? new Set();
        withBatchedUiClasses(() => {
            for (const def of MODULES) {
                if (!validKeys.has(def.enableKey))
                    continue;

                if (this._loaded.has(def.uuid))
                    continue;

                if (this._suiteSettings.get_boolean(def.enableKey))
                    this._enableModule(def);
            }
        });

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

    disable() {
        this._stopWaitingForSession();
        if (this._deferredEnableId) {
            GLib.source_remove(this._deferredEnableId);
            this._deferredEnableId = 0;
        }
        this._togglesWatched = false;
        this._validEnableKeys = null;
        for (const id of this._signalIds)
            this._suiteSettings?.disconnect(id);
        this._signalIds = [];

        withChromeUnmapped(() => withBatchedUiClasses(() => this._teardown()));
        this._suiteSettings = null;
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
        const names = modulesDir.enumerate_children('standard::name', Gio.DIRECTORY_QUERY_FLAGS_NONE, null);
        let info;
        while ((info = names.next_file(null)) !== null) {
            const child = modulesDir.get_child(info.get_name());
            if (!child.query_file_type(Gio.FileQueryInfoFlags.NONE, null))
                continue;
            const css = child.get_child('stylesheet.css');
            if (css.query_exists(null))
                files.push(css);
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
            instance.openPreferences = function () {
                suiteExt.openPreferences();
            };

            const pending = instance.enable();
            // dash-to-panel's enable() is async; a rejection after its first
            // await never reaches the catch below, so clean up from here.
            if (pending && typeof pending.then === 'function') {
                pending.catch(e => {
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

            log(`[alienware-suite] enabled module ${def.uuid}`);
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
