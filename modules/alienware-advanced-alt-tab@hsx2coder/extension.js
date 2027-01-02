/**
 * AATWS - Advanced Alt-Tab Window Switcher
 * Extension
 *
 * @author     GdH <G-dH@github.com>
 * @copyright  2021-2024
 * @license    GPL-3.0
 */

'use strict';

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';

import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import * as SwitcherPopup from 'resource:///org/gnome/shell/ui/switcherPopup.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';

import * as WindowSwitcherPopup from './src/windowSwitcherPopup.js';
import * as Settings from './src/settings.js';
import * as Util from './src/util.js';
import * as SwitcherList from './src/switcherList.js';
import * as SwitcherItems from './src/switcherItems.js';
import * as WindowMenu from './src/windowMenu.js';
import {WindowFx} from './src/windowFx/windowFx.js';
import {WindowSizing} from './src/windowSizing/windowSizing.js';
import {PortalWindowManager} from './src/customPicker/portalWindowManager.js';

import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import {AltTabApi} from './lib/api.js';

const HOT_CORNER_PRESSURE_TIMEOUT = 1000; // ms


export default class AATWS extends Extension {
    constructor(metadata) {
        super(metadata);

        this._originalOverlayKeyHandlerId = null;
        this._signalOverlayKey = null;
        this._wmFocusToActiveHandlerId = 0;
        this._monitorsChangedConId = 0;
        this._monitorsChangedDelayId = 0;
        this._pressureBarriers = null;
        this._dashHidden = false;
        this._windowFx = null;
        this._windowSizing = null;
        this._portalWindows = null;
    }

    enable() {

        try {
        const Me = {
            metadata: this.metadata,
            gSettings: this.getSettings(),
            _: this.gettext.bind(this),
        };
        Me.opt = new Settings.Options(Me);
        this._opt = Me.opt;
        this.Me = Me;

        WindowSwitcherPopup.init(Me);
        SwitcherList.init(Me);
        SwitcherItems.init(Me);
        WindowMenu.init(Me);

        this._overrides = new Util.Overrides();

        this._overrides.addOverride('WindowSwitcherPopup', AltTab.WindowSwitcherPopup.prototype, WindowSwitcherPopup.WindowSwitcherPopup);
        // AppSwitcherPopup is handled by the WindowSwitcherPopup
        this._overrides.addOverride('AppSwitcherPopup', AltTab.AppSwitcherPopup.prototype, WindowSwitcherPopup.WindowSwitcherPopup);
        this._overrides.addOverride('AppSwitcherPopupInit', AltTab.AppSwitcherPopup.prototype, WindowSwitcherPopup.AppSwitcherPopup);

        if (this._opt.get('superKeyMode') > 1)
            this._updateOverlayKeyHandler();

        this._updateHotTrigger();
        this._updateDashVisibility();

        this._updateSettings();
        this._opt.connect('changed', this._updateSettings.bind(this));

        console.debug(`${this.metadata.name}: enabled`);

        // === JP borrowed keys handler ===
        this._jpHandler = new _AatJpHandler(Me.gSettings);
        this._jpHandler.start();
            } catch (e) {
            logError(e, 'ALTTAB');
        }

        // on its own: the switcher and the window effects share nothing
        try {
            this._windowFx = new WindowFx(this.getSettings('org.gnome.shell.extensions.windows-fx'));
            this._windowFx.start();
        } catch (e) {
            logError(e, '[windows-fx]');
        }

        // resizing from the center and its speed: nothing to do with the effects either
        try {
            this._windowSizing = new WindowSizing(this.getSettings('org.gnome.shell.extensions.window-sizing'));
            this._windowSizing.start();
        } catch (e) {
            logError(e, '[window-sizing]');
        }

        // orphan (`parent=none`) portal picker dialogs: center over caller, float above, track logical parent
        try {
            this._portalWindows = new PortalWindowManager();
            this._portalWindows.start();
        } catch (e) {
            logError(e, '[portal-picker]');
        }
    }

    disable() {
        // Each step is isolated: a throw in one must not skip the overlay-key
        // restore, barrier removal or handler stop, which would leave Super
        // remapped or pressure barriers alive after the extension is gone.
        const step = (fn) => {
            try {
                fn();
            } catch (e) {
                logError(e, 'ALTTAB');
            }
        };

        step(() => {
            if (this._wmFocusToActiveHandlerId)
                global.display.disconnect(this._wmFocusToActiveHandlerId);
        });

        step(() => {
            Main.layoutManager.aatws?.destroy();
            Main.layoutManager.aatws = null;
        });

        step(() => {
            // Reverse order of addOverride: 'AppSwitcherPopupInit' saved the
            // already-patched _init, so it must be restored before the original.
            if (this._overrides) {
                this._overrides.removeOverride('WindowSwitcherPopup');
                this._overrides.removeOverride('AppSwitcherPopupInit');
                this._overrides.removeOverride('AppSwitcherPopup');
            }
            this._overrides = null;
        });

        step(() => this._restoreOverlayKeyHandler());
        step(() => this._removePressureBarrier());
        step(() => this._updateDashVisibility(true));

        step(() => {
            WindowSwitcherPopup.cleanGlobal();
            SwitcherList.cleanGlobal();
            SwitcherItems.cleanGlobal();
            WindowMenu.cleanGlobal();
        });

        step(() => {
            this._opt.destroy();
            this._opt = null;
            this.Me = null;
        });

        console.debug(`${this.metadata.name}: disabled`);

        step(() => {
            this._jpHandler?.stop();
            this._jpHandler = null;
        });

        step(() => {
            this._windowFx?.stop();
            this._windowFx = null;
        });

        step(() => {
            this._windowSizing?.stop();
            this._windowSizing = null;
        });

        step(() => {
            this._portalWindows?.stop();
            this._portalWindows = null;
        });
    }

    _updateSettings(settings, key) {
        // Option 3 - Show Window has been removed, switch to option 2 - Show Preview
        const previewMode = this._opt.get('switcherPopupPreviewSelected', true);
        if (previewMode === 3)
            this._opt.set('switcherPopupPreviewSelected', 2);

        if (key === 'super-key-mode')
            this._updateOverlayKeyHandler();


        if (key === 'hot-edge-position' || key === 'hot-edge-monitor' ||
        key === 'hot-edge-pressure' || key === 'hot-edge-width')
            this._updateHotTrigger();


        if (key === 'show-dash')
            this._updateDashVisibility();
    }

    _updateDashVisibility(reset) {
        // 0 - Leave Unchanged, 1 - Show, 2 - Hide
        const option = this._opt.get('showDash', true);
        const hide = !reset && option === 2;
        // Leave Unchanged: only undo what this extension hid earlier
        if (!hide && option === 0 && !this._dashHidden)
            return;

        Main.overview.dash.visible = !hide;
        this._dashHidden = hide;
    }

    _updateOverlayKeyHandler() {
    // Block original overlay key handler
        this._restoreOverlayKeyHandler();

        if (this._opt.get('superKeyMode', true) === 1)
            return;


        // signal_handler_find() returns 0 (not null) when no handler exists
        this._originalOverlayKeyHandlerId = GObject.signal_handler_find(global.display, { signalId: 'overlay-key' }) || null;
        if (this._originalOverlayKeyHandlerId)
            global.display.block_signal_handler(this._originalOverlayKeyHandlerId);


        // Connect modified overlay key handler
        let _a11ySettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.a11y.keyboard' });
        this._signalOverlayKey = global.display.connect('overlay-key', () => {
            if (_a11ySettings.get_boolean('stickykeys-enable'))
                return;
            this._toggleSwitcher();
        });
    }

    _restoreOverlayKeyHandler() {
    // Disconnect modified overlay key handler
        if (this._signalOverlayKey !== null) {
            global.display.disconnect(this._signalOverlayKey);
            this._signalOverlayKey = null;
        }

        // Unblock original overlay key handler
        if (this._originalOverlayKeyHandlerId) {
            global.display.unblock_signal_handler(this._originalOverlayKeyHandlerId);
            this._originalOverlayKeyHandlerId = null;
        }
    }

    _toggleSwitcher(mouseTriggered = false) {
        if (Main.overview._visible) {
            if (!mouseTriggered)
                Main.overview.toggle();
            return;
        }

        const altTabPopup = new AltTab.WindowSwitcherPopup();
        if (mouseTriggered) {
            altTabPopup._keyboardTriggered = false;
            altTabPopup._popupPosition = this._opt.get('hotEdgePosition') === 1 ? 1 : 3; // 1-top, 2-bottom > 1-top, 2-center, 3-bottom
            const appSwitcherMode = this._opt.get('hotEdgeMode') === 0;
            altTabPopup._showApps = !!appSwitcherMode;
            altTabPopup._switcherMode = appSwitcherMode ? 1 : 0;
            altTabPopup._monitorIndex = global.display.get_current_monitor();
        } else {
            altTabPopup._keyboardTriggered = true;
            const hotEdgePosition = this._opt.get('hotEdgePosition');
            let position = hotEdgePosition ? hotEdgePosition : null;
            if (position)
                altTabPopup._popupPosition = position === 1 ? 1 : 3;
            const appSwitcherMode = this._opt.get('superKeyMode') === 2;
            altTabPopup._switcherMode = appSwitcherMode ? 1 : 0;
            altTabPopup._showApps = !!appSwitcherMode;
            altTabPopup._overlayKeyTriggered = true;
        }
        altTabPopup._modifierMask = 0;
        altTabPopup._positionPointer = false;
        // show() returns false when there is nothing to switch to or it
        // failed; the popup may already hold the modal grab by then, so it
        // must be destroyed or the keyboard stays captured.
        if (!altTabPopup.show())
            altTabPopup.destroy();
    }

    _updateHotTrigger() {

        try {
        this._removePressureBarrier();

        const position = this._opt.get('hotEdgePosition', true);

        if (!position)
            return;

        this._pressureBarriers = [];
        const primaryMonitor = global.display.get_primary_monitor();

        for (let i = 0; i < Main.layoutManager.monitors.length; ++i) {
            if (!this._opt.get('hotEdgeMonitor', true) && i !== primaryMonitor)
                continue;
            // Use code of parent class to remove old barriers but new barriers
            // must be created here since the properties are construct only.
            // super.setBarrierSize(0);
            const geometry = global.display.get_monitor_geometry(i);
            const BD = Meta.BarrierDirection;
            // for X11 session:
            //  right vertical and bottom horizontal pointer barriers must be 1px further to match the screen edge
            // ...because barriers are actually placed between pixels, along the top/left edge of the addressed pixels
            // ...Wayland behave differently and addressed pixel means the one behind which pointer can't go
            // but avoid barriers that are at the same position
            // ...and block opposite directions. Neither with X nor with Wayland
            // ...such barriers work.

            const scale = this._opt.get('hotEdgeWidth', true) / 100;
            const offset = Math.round(geometry.width * (1 - scale) / 2);
            const x1 = geometry.x + offset;
            const x2 = geometry.x + geometry.width - offset;
            let y = position === 1 ? geometry.y : geometry.y + geometry.height;
            y = Math.max(y - (!Meta.is_wayland_compositor || Meta.is_wayland_compositor() ? 1 : 0), 0);

            let horizontalBarrier;
            // GS 46+ replaced the Meta.Barrier.display property with backend
            if (Meta.Barrier.prototype.backend) {
                horizontalBarrier = new Meta.Barrier({
                    backend: global.backend,
                    x1,
                    x2,
                    y1: y,
                    y2: y,
                    directions: position === 1 ? BD.POSITIVE_Y : BD.NEGATIVE_Y,
                });
            } else {
                horizontalBarrier = new Meta.Barrier({
                    display: global.display,
                    x1,
                    x2,
                    y1: y,
                    y2: y,
                    directions: position === 1 ? BD.POSITIVE_Y : BD.NEGATIVE_Y,
                });
            }

            const pressureBarrier = new Layout.PressureBarrier(
                this._opt.get('hotEdgePressure', true), // pressure threshold
                HOT_CORNER_PRESSURE_TIMEOUT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW
            );

            pressureBarrier.connect('trigger', this._onPressureTriggered.bind(this, Main.layoutManager.monitors[i]));
            pressureBarrier.addBarrier(horizontalBarrier);

            this._pressureBarriers.push([pressureBarrier, horizontalBarrier]);
            if (!this._monitorsChangedConId) {
                this._monitorsChangedConId = Main.layoutManager.connect('monitors-changed', () => {
                    // avoid unnecessary executions, the signal is being emitted multiple times
                    if (!this._monitorsChangedDelayId) {
                        this._monitorsChangedDelayId = GLib.timeout_add_seconds(
                            GLib.PRIORITY_DEFAULT,
                            1,
                            () => {
                                this._updateHotTrigger();
                                this._monitorsChangedDelayId = 0;
                                return GLib.SOURCE_REMOVE;
                            }
                        );
                    }
                    return GLib.SOURCE_CONTINUE;
                });
            }
        }
            } catch (e) {
            logError(e, 'ALTTAB');
        }
    }

    _removePressureBarrier() {

        try {
        if (this._pressureBarriers !== null) {
            this._pressureBarriers.forEach(barrier => {
                barrier[0].removeBarrier(barrier[1]);
                barrier[1].destroy();
                barrier[0].destroy();
            });

            this._pressureBarriers = null;
        }

        if (this._monitorsChangedConId) {
            Main.layoutManager.disconnect(this._monitorsChangedConId);
            this._monitorsChangedConId = 0;
        }
        if (this._monitorsChangedDelayId) {
            GLib.source_remove(this._monitorsChangedDelayId);
            this._monitorsChangedDelayId = 0;
        }
            } catch (e) {
            logError(e, 'ALTTAB');
        }
    }

    _onPressureTriggered(monitor) {

        try {
        const fsAllowed = this._opt.get('hotEdgeFullScreen');
        if (!(!fsAllowed && monitor.inFullscreen))
            this._toggleSwitcher(true);
            } catch (e) {
            logError(e, 'ALTTAB');
        }
    }
}

/**
 * JP borrowed keys handler — reads jp-alt-tab-* + jp-switcher-* keys.
 */
class _AatJpHandler {
    #s = null;
    #api = null;

    constructor(s) { this.#s = s; }

    start() {
        const shellVersion = Number.parseInt(Config.PACKAGE_VERSION.split('.')[0]);
        this.#api = new AltTabApi({
            'Main': Main,
            'AltTab': AltTab,
            'SwitcherPopup': SwitcherPopup,
            'WindowPreview': WindowPreview,
            'St': St,
            'GLib': GLib,
            'Clutter': Clutter,
        }, shellVersion);
        this.#api.open();

        this.#s.connectObject(
            'changed::jp-alt-tab-window-preview-size', () => this.#applyPreviewSize(false),
            'changed::jp-alt-tab-icons-size', () => this.#applyIconSize(false),
            'changed::jp-switcher-popup-delay', () => this.#applyPopupDelay(false),
            'changed::window-preview-caption', () => this.#applyPreviewCaption(false),
            'changed::window-preview-close-button', () => this.#applyPreviewCloseButton(false),
            this
        );
        this.#applyPreviewSize(false);
        this.#applyIconSize(false);
        this.#applyPopupDelay(false);
        this.#applyPreviewCaption(false);
        this.#applyPreviewCloseButton(false);
    }

    stop() {
        try { this.#s.disconnectObject(this); } catch(e) {}
        this.#api?.close();
        this.#api = null;
    }

    #applyPreviewCaption(f) {
        const a = this.#a();
        if (!a) return;
        if (f || this.#s.get_boolean('window-preview-caption'))
            a.windowPreviewCaptionEnable();
        else
            a.windowPreviewCaptionDisable();
    }

    #applyPreviewCloseButton(f) {
        const a = this.#a();
        if (!a) return;
        if (f || this.#s.get_boolean('window-preview-close-button'))
            a.windowPreviewCloseButtonEnable();
        else
            a.windowPreviewCloseButtonDisable();
    }

    #a() { return this.#api; }

    #applyPreviewSize(f) {
        const a = this.#a(); if (!a) return;
        const size = this.#s.get_int('jp-alt-tab-window-preview-size');
        if (f || size === 0)
            a.altTabWindowPreviewSetDefaultSize();
        else
            a.altTabWindowPreviewSetSize(size);
    }

    #applyIconSize(f) {
        const a = this.#a(); if (!a) return;
        const size = this.#s.get_int('jp-alt-tab-icons-size');
        if (f || size === 0)
            a.altTabIconSetDefaultSize();
        else
            a.altTabIconSetSize(size);
    }

    #applyPopupDelay(f) {
        const a = this.#a(); if (!a) return;
        // true = keep default delay, false = remove delay
        if (f || this.#s.get_boolean('jp-switcher-popup-delay'))
            a.switcherPopupDelaySetDefault();
        else
            a.removeSwitcherPopupDelay();
    }
}
