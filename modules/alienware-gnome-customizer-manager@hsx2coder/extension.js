/**
 * Gnome Customizer Manager — tweaks to GNOME Shell's own components.
 *
 * Everything here changes something GNOME ships (animations, windows, OSD,
 * overview & workspaces, the top bar's date menu and quick settings, shell
 * theme, lock screen, screenshot UI, notifications); panel geometry and panel items belong
 * to alienware-topbar, Alt+Tab to alienware-advanced-alt-tab, the dash to
 * alienware-dash-to-panel.
 *
 * The shell-tweak engine (lib/API.js) is owned here and handed directly to
 * CustomizerManager and WorkspaceControl; nothing crosses a module boundary.
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';
import * as WorkspaceSwitcherPopup from 'resource:///org/gnome/shell/ui/workspaceSwitcherPopup.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as OSDWindow from 'resource:///org/gnome/shell/ui/osdWindow.js';
import * as WindowMenu from 'resource:///org/gnome/shell/ui/windowMenu.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {isSuiteBuilding} from '../../lib/shieldFx.js';
import {Turns} from '../../lib/turns.js';
import {API} from './lib/API.js';
import {ScreenshotBox} from './lib/ScreenshotBox.js';
import {WorkspaceControl} from './subsystems/workspace-control.js';
import {UserShellThemeSubsystem} from './subsystems/user-shell-theme/subsystem.js';
import {NotificationConfiguratorSubsystem} from './subsystems/notification-configurator/subsystem.js';
import {QuickSettingsCustomizer} from './subsystems/panel-menus/quick-settings.js';
import {DateMenuCustomizer} from './subsystems/panel-menus/date-menu.js';
import {LockScreenSubsystem} from './subsystems/lock-screen/subsystem.js';
import {ProxyController} from './subsystems/proxy/indicator.js';
import {createDisplayController} from './subsystems/displays/indicator.js';
import {FrameProbeSubsystem} from './subsystems/frame-probe/subsystem.js';
import {KeyboardSubsystem} from './subsystems/keyboard/subsystem.js';
import {GlassSubsystem} from './subsystems/glass/subsystem.js';
import {SquareCornersSubsystem} from './subsystems/square-corners/subsystem.js';

/**
 * slow_down_factor for animation values 2..8 (0 = off, 1 = GNOME default).
 * The value used to be passed straight through, and since a bigger factor is
 * slower, every "faster" choice made animations 2-8x slower and 0 froze them.
 */
const ANIMATION_FACTORS = [0.01, 0.2, 0.6, 0.8, 1.3, 1.6, 2.8];

export default class GnomeCustomizerManagerExtension extends Extension {
    static shouldSkipStartupOverview(moduleDir) {
        try {
            const schemaDir = GLib.build_filenamev([moduleDir.get_path(), 'schemas']);
            const GioSSS = Gio.SettingsSchemaSource;
            const src = GLib.file_test(schemaDir, GLib.FileTest.IS_DIR)
                ? GioSSS.new_from_directory(schemaDir, GioSSS.get_default(), false)
                : GioSSS.get_default();
            const schema = src.lookup('org.gnome.shell.extensions.gnome-customizer-manager', true);
            return !!schema && new Gio.Settings({settings_schema: schema}).get_int('startup-status') === 0;
        } catch {
            return false;
        }
    }

    #api = null;
    #manager = null;
    #notifications = null;
    #shellTheme = null;
    #quickSettings = null;
    #proxy = null;
    #displays = null;
    #dateMenu = null;
    #lockScreen = null;
    #frameProbe = null;
    #keyboard = null;
    #glass = null;
    #squareCorners = null;
    #enabled = false;
    #enableGen = 0;
    #turns = null;

    enable() {
        this.#enabled = true;
        const gen = ++this.#enableGen;
        const shellVersion = Number.parseInt(
            Config.PACKAGE_VERSION.split('.')[0]
        );
        this.#api = new API(
            {
                Main,
                St,
                Clutter,
                Meta,
                GObject,
                OverviewControls,
                WorkspaceSwitcherPopup,
                WorkspaceThumbnail,
                WorkspacesView,
                Workspace,
                OSDWindow,
                WindowMenu,
                Util,
            },
            shellVersion
        );

        this.#api.open();

        const settings = this.getSettings();

        if (!isSuiteBuilding()) {
            this.#startStep1(settings, shellVersion);
            this.#startStep2(settings, shellVersion);
            this.#startStep3(settings);
            log('[gnome-customizer-manager] API engine active');
            return;
        }

        const turns = (this.#turns = new Turns());
        return (async () => {
            this.#startStep1(settings, shellVersion);
            if (!(await turns.nextFrame()) || !this.#enabled || gen !== this.#enableGen)
                return;
            this.#startStep2(settings, shellVersion);
            if (!(await turns.nextFrame()) || !this.#enabled || gen !== this.#enableGen)
                return;
            if (this.#turns === turns)
                this.#turns = null;
            this.#startStep3(settings);
            log('[gnome-customizer-manager] API engine active');
        })();
    }

    #startStep1(settings, shellVersion) {
        try {
            // first, so what the next steps build is square from the start
            this.#squareCorners = new SquareCornersSubsystem(settings, this.path);
            this.#squareCorners.start();
        } catch (e) {
            logError(e, '[GCM] square corners start failed');
        }
        this.#manager = new CustomizerManager(settings, this.#api);
        this.#manager.start();

        // GNOME's own top bar menus: Quick Settings and the date menu
        try {
            this.#quickSettings = new QuickSettingsCustomizer(settings, shellVersion);
            this.#quickSettings.start();
        } catch (e) {
            logError(e, '[GCM] quick settings start failed');
        }
        try {
            // only the toggle comes and goes with the extension; the proxy
            // service itself keeps running across lock/unlock
            this.#proxy = new ProxyController(settings);
            this.#proxy.start();
        } catch (e) {
            logError(e, '[GCM] proxy toggle start failed');
        }
        try {
            this.#displays = createDisplayController(settings);
            this.#displays.start();
        } catch (e) {
            logError(e, '[GCM] display toggle start failed');
        }
        try {
            // on demand only: one settings handler until a measurement is asked for
            this.#frameProbe = new FrameProbeSubsystem(settings);
            this.#frameProbe.start();
        } catch (e) {
            logError(e, '[GCM] frame probe start failed');
        }
    }

    #startStep2(settings, shellVersion) {
        try {
            this.#dateMenu = new DateMenuCustomizer(settings, this.#api, shellVersion);
            this.#dateMenu.start();
        } catch (e) {
            logError(e, '[GCM] date menu start failed');
        }

        try {
            this.#lockScreen = new LockScreenSubsystem(settings);
            this.#lockScreen.start();
        } catch (e) {
            logError(e, '[GCM] lock screen start failed');
        }
    }

    #startStep3(settings) {
        try {
            // first pass queued in a turn of its own (lib/turns.js)
            this.#keyboard = new KeyboardSubsystem(settings, {modulesDir: GLib.path_get_dirname(this.path)});
            this.#keyboard.start();
        } catch (e) {
            logError(e, '[GCM] keyboard shortcut start failed');
        }
        try {
            const notifSettings = this.getSettings('org.gnome.shell.extensions.notification-configurator');
            this.#notifications = new NotificationConfiguratorSubsystem(notifSettings);
            this.#notifications.start();
        } catch (e) {
            logError(e, '[GCM] notification subsystem start failed');
        }
        try {
            this.#shellTheme = new UserShellThemeSubsystem(this.path);
            this.#shellTheme.start();
        } catch (e) {
            logError(e, '[GCM] shell theme subsystem start failed');
        }

        try {
            // after the shell theme: the glass keeps that theme's colour
            this.#glass = new GlassSubsystem(settings);
            this.#glass.start();
        } catch (e) {
            logError(e, '[GCM] glass popups start failed');
        }

        // classes kept through the lock that this enable did not re-add
        try {
            this.#api.UIStyleClassFlushDeferred();
        } catch (e) {
            logError(e, '[GCM] deferred style class flush failed');
        }
    }

    disable() {
        this.#enabled = false;
        this.#enableGen++;
        this.#turns?.cancel();
        this.#turns = null;
        // Each part stops on its own: a throw in one must not skip the rest.
        // A skipped #api.close() left GNOME's patched workspace layout and its
        // refcount behind, and lock/unlock runs disable() every time.
        for (const [name, part] of [
            // first: a running measurement is saved before anything else goes
            ['frame probe', this.#frameProbe],
            ['keyboard shortcut', this.#keyboard],
            ['glass popups', this.#glass],
            ['square corners', this.#squareCorners],
            ['notification subsystem', this.#notifications],
            ['shell theme', this.#shellTheme],
            ['lock screen', this.#lockScreen],
            ['date menu', this.#dateMenu],
            ['proxy toggle', this.#proxy],
            ['display toggle', this.#displays],
            ['quick settings', this.#quickSettings],
            ['customizer manager', this.#manager],
        ]) {
            try {
                part?.stop();
            } catch (e) {
                logError(e, `[GCM] ${name} stop failed`);
            }
        }
        this.#frameProbe = null;
        this.#keyboard = null;
        this.#glass = null;
        this.#squareCorners = null;
        this.#notifications = null;
        this.#shellTheme = null;
        this.#lockScreen = null;
        this.#dateMenu = null;
        this.#quickSettings = null;
        this.#proxy = null;
        this.#displays = null;
        this.#manager = null;

        try {
            this.#api?.close();
        } catch (e) {
            logError(e, '[GCM] API close failed');
        }
        this.#api = null;
    }
}

class CustomizerManager {
    #settings = null;
    #api = null;
    #screenshotBox = null;
    #workspace = null;

    constructor(settings, api) {
        this.#settings = settings;
        this.#api = api;
        this.#screenshotBox = new ScreenshotBox({
            Settings: this.#settings,
        });
        this.#workspace = new WorkspaceControl(this.#settings, api);
    }

    start() {
        for (const [keys, apply] of this.#table()) {
            for (const key of keys)
                this.#settings.connectObject(`changed::${key}`, () => this.#run(key, apply, false), this);
            this.#run(keys[0], apply, false);
        }
        this.#screenshotBox?.enable();
        this.#workspace.start();
    }

    stop() {
        this.#workspace?.stop();
        this.#screenshotBox?.disable();
        this.#settings.disconnectObject(this);
        for (const [keys, apply] of this.#table())
            this.#run(keys[0], apply, true);
        this.#screenshotBox = null;
        this.#api = null;
    }

    #run(key, apply, revert) {
        try {
            apply(revert);
        } catch (e) {
            logError(e, `[GCM] ${revert ? 'revert' : 'apply'} ${key} failed`);
        }
    }

    /**
     * [[keys that feed it], apply(revert)]; `revert` restores GNOME's default
     */
    #table() {
        const a = this.#api;
        const s = this.#settings;
        const on = key => s.get_boolean(key);
        return [
            [['animation'], r => {
                const v = s.get_int('animation');
                if (r || v === 1) {
                    a.animationSpeedSetDefault();
                    a.animationsEnable();
                } else if (v === 0) {
                    a.animationSpeedSetDefault();
                    a.animationsDisable();
                } else {
                    a.animationsEnable();
                    a.animationSpeedSet(ANIMATION_FACTORS[v - 2] ?? 1);
                }
            }],
            [['window-demands-attention-focus'], r => !r && on('window-demands-attention-focus')
                ? a.windowDemandsAttentionFocusEnable() : a.windowDemandsAttentionFocusDisable()],
            [['window-maximized-on-create'], r => !r && on('window-maximized-on-create')
                ? a.windowMaximizedOnCreateEnable() : a.windowMaximizedOnCreateDisable()],
            [['window-picker-icon'], r => r || on('window-picker-icon')
                ? a.windowPickerIconEnable() : a.windowPickerIconDisable()],
            [['window-menu'], r => r || on('window-menu')
                ? a.windowMenuShow() : a.windowMenuHide()],
            [['window-menu-take-screenshot-button'], r => r || on('window-menu-take-screenshot-button')
                ? a.screenshotInWindowMenuShow() : a.screenshotInWindowMenuHide()],
            [['fullscreen-unredirect'], r => r || on('fullscreen-unredirect')
                ? a.fullscreenUnredirectEnable() : a.fullscreenUnredirectDisable()],
            [['osd'], r => r || on('osd') ? a.OSDEnable() : a.OSDDisable()],
            // 0 is "default"; 1..9 map onto the engine's 0-based XY_POSITION
            // (the value used to be passed as is, so every choice was one off
            // and the last one matched nothing)
            [['osd-position'], r => {
                const pos = s.get_int('osd-position');
                if (r || pos === 0)
                    a.osdPositionSetDefault();
                else
                    a.osdPositionSet(pos - 1);
            }],
            [['theme'], r => !r && on('theme')
                ? a.UIStyleClassAdd('just-perfection') : a.UIStyleClassRemove('just-perfection')],
        ];
    }
}
