// This file is part of the AppIndicator/KStatusNotifierItem GNOME Shell extension
//
// This program is free software; you can redistribute it and/or
// modify it under the terms of the GNU General Public License
// as published by the Free Software Foundation; either version 2
// of the License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program; if not, write to the Free Software
// Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Meta from 'gi://Meta';

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Panel from 'resource:///org/gnome/shell/ui/panel.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import * as AppIndicator from './appIndicator.js';
import * as PromiseUtils from './promiseUtils.js';
import * as SettingsManager from './settingsManager.js';
import * as Util from './util.js';
import * as DBusMenu from './dbusMenu.js';
import {findCustomIconRule, isHiddenIndicator} from './customIconMatch.js';
import {applyBrightnessContrast, applySaturation} from './iconEffects.js';
import {getTrayFan} from './trayFan.js';
import {trayFanLabel} from './trayFanLogic.js';
import {TrayTooltip} from './trayTooltip.js';
import { PanelHost } from '../../../alienware-topbar@hsx2coder/subsystems/panel/host.js';

const DEFAULT_ICON_SIZE = Panel.PANEL_ICON_SIZE || 16;

export function addIconToPanel(statusIcon) {
    if (!(statusIcon instanceof BaseStatusIcon))
        throw TypeError(`Unexpected icon type: ${statusIcon}`);

    const settings = SettingsManager.getDefaultGSettings();
    const indicatorId = `appindicator-${statusIcon.uniqueId}`;

    // through the host API, not the raw statusArea dict: dash-to-panel may
    // have rerouted addToStatusArea, and only the host knows what it added
    // A stale icon under the same id (the app re-registered) goes away; the
    // icon itself must not, or it would be re-added already disposed.
    if (PanelHost.hasStatusItem(indicatorId) &&
        PanelHost.getStatusItem(indicatorId) !== statusIcon) {
        try {
            PanelHost.removeStatusItem(indicatorId);
        } catch (_) {}
    }

    PanelHost.addStatusItem(indicatorId, statusIcon, 1,
        settings.get_string('tray-pos'));

    getTrayFan()?.track(statusIcon);

    // Once per icon: a moved tray only needs its actor reparented.
    if (!statusIcon._trayPosConnected) {
        statusIcon._trayPosConnected = true;
        Util.connectSmart(settings, 'changed::tray-pos', statusIcon, () =>
            PanelHost.moveStatusItem(indicatorId, settings.get_string('tray-pos'), 1));
    }
}

export function getTrayIcons() {
    return Object.values(Main.panel.statusArea).filter(
        i => i instanceof IndicatorStatusTrayIcon);
}

export function getAppIndicatorIcons() {
    return Object.values(Main.panel.statusArea).filter(
        i => i instanceof IndicatorStatusIcon);
}

export const BaseStatusIcon = GObject.registerClass(
class IndicatorBaseStatusIcon extends PanelMenu.Button {
    _init(menuAlignment, nameText, iconActor, dontCreateMenu) {
        super._init(menuAlignment, nameText, dontCreateMenu);

        const settings = SettingsManager.getDefaultGSettings();
        Util.connectSmart(settings, 'changed::icon-opacity', this, this._updateOpacity);
        Util.connectSmart(settings, 'changed::hidden-icons', this, () => this._onHiddenIconsChanged());
        this.connect('notify::hover', () => this._onHoverChanged());

        if (!super._onDestroy)
            this.connect('destroy', () => this._onDestroy());

        this._box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        this.add_child(this._box);

        this._setIconActor(iconActor);
        this._showIfReady();

        this.set_style(IndicatorBaseStatusIcon.DEFAULT_STYLE);

        this._tooltip = new TrayTooltip(this, () =>
            settings.get_boolean('tray-hover-name') ? this.hoverName : '');
    }

    /** What the tooltip says; '' for none. */
    get hoverName() {
        return '';
    }

    // The same name as in the tray fan.
    _nameFor(item) {
        const rules = SettingsManager.getDefaultGSettings()
            .get_value('custom-names').deep_unpack();
        const customName = findCustomIconRule(rules, item.id ?? '', item.title ?? '')?.[1];
        return trayFanLabel({...item, customName});
    }

    _setIconActor(icon) {
        if (!(icon instanceof Clutter.Actor))
            throw new Error(`${icon} is not a valid actor`);

        if (this._icon && this._icon !== icon)
            this._icon.destroy();

        this._icon = icon;
        this._updateEffects();
        this._monitorIconEffects();

        if (this._icon) {
            this._box.add_child(this._icon);
            this._icon.connect('destroy', () => {
                // The handler dies with the icon: disconnecting it from inside
                // the destroy emission trips glib's "no handler with id" and
                // leaves the wrapper disposed-but-still-referenced.
                this._icon = null;
                this._monitorIconEffects();
            });
        }
    }

    _onDestroy() {
        if (this.menu && this.menu.isOpen)
            this.menu.close(false);

        if (this._icon)
            this._icon.destroy();

        if (super._onDestroy)
            super._onDestroy();
    }

    isReady() {
        throw new GObject.NotImplementedError('isReady() in %s'.format(this.constructor.name));
    }

    get icon() {
        return this._icon;
    }

    get uniqueId() {
        throw new GObject.NotImplementedError('uniqueId in %s'.format(this.constructor.name));
    }

    _showIfReady() {
        this.visible = this.isReady() && !this.isHiddenByUser();
    }

    /** True when a "hidden-icons" rule names this icon. */
    isHiddenByUser() {
        const settings = SettingsManager.getDefaultGSettings();
        return isHiddenIndicator(settings.get_strv('hidden-icons'), this.matchTarget);
    }

    /** What "hidden-icons" rules are matched against. */
    get matchTarget() {
        return {};
    }

    _onHiddenIconsChanged() {
        this._showIfReady();
    }

    _onHoverChanged() {
        if (this.hover) {
            this.opacity = 255;
            if (this._icon)
                this._icon.remove_effect_by_name('desaturate');
        } else {
            this._updateEffects();
        }
    }

    _updateOpacity() {
        const settings = SettingsManager.getDefaultGSettings();
        const userValue = settings.get_user_value('icon-opacity');
        if (userValue)
            this.opacity = userValue.unpack();
        else
            this.opacity = 255;
    }

    _updateEffects() {
        this._updateOpacity();

        if (this._icon) {
            this._updateSaturation();
            this._updateBrightnessContrast();
        }
    }

    _monitorIconEffects() {
        const settings = SettingsManager.getDefaultGSettings();
        const monitoring = !!this._iconSaturationIds;

        if (!this._icon && monitoring) {
            Util.disconnectSmart(settings, this, this._iconSaturationIds);
            delete this._iconSaturationIds;

            Util.disconnectSmart(settings, this, this._iconBrightnessIds);
            delete this._iconBrightnessIds;

            Util.disconnectSmart(settings, this, this._iconContrastIds);
            delete this._iconContrastIds;

            Util.disconnectSmart(settings, this, this._compactModeEnabledIds);
            delete this._compactModeEnabledIds;
        } else if (this._icon && !monitoring) {
            this._iconSaturationIds =
                Util.connectSmart(settings, 'changed::icon-saturation', this,
                    this._updateSaturation);
            this._iconBrightnessIds =
                Util.connectSmart(settings, 'changed::icon-brightness', this,
                    this._updateBrightnessContrast);
            this._iconContrastIds =
                Util.connectSmart(settings, 'changed::icon-contrast', this,
                    this._updateBrightnessContrast);
            this._compactModeEnabledIds =
                Util.connectSmart(settings, 'changed::compact-mode-enabled', this,
                    this._updateCompactMode);
        }
    }

    static get DEFAULT_STYLE() {
        const settings = SettingsManager.getDefaultGSettings();
        if (!settings.get_boolean('compact-mode-enabled'))
            return null; // drop to default -natural-hpadding.

        return '-natural-hpadding: 10px';
    }

    _updateCompactMode() {
        this._icon.set_style(AppIndicator.IconActor.DEFAULT_STYLE);
        this.set_style(IndicatorBaseStatusIcon.DEFAULT_STYLE);
    }

    _updateSaturation() {
        applySaturation(this._icon, SettingsManager.getDefaultGSettings());
    }

    _updateBrightnessContrast() {
        applyBrightnessContrast(this._icon, SettingsManager.getDefaultGSettings());
    }
});

/*
 * IndicatorStatusIcon implements an icon in the system status area
 */
export const IndicatorStatusIcon = GObject.registerClass(
class IndicatorStatusIcon extends BaseStatusIcon {
    _init(indicator) {
        super._init(0.5, indicator.accessibleName,
            new AppIndicator.IconActor(indicator, DEFAULT_ICON_SIZE));

        // Disable upstream's click gesture and fall back to vfunc_button_press_event etc.
        this._clickGesture?.set_enabled(false);

        this._indicator = indicator;

        this._lastClickTime = -1;
        this._lastClickX = -1;
        this._lastClickY = -1;

        this._box.add_style_class_name('appindicator-box');

        Util.connectSmart(this._indicator, 'ready', this, this._showIfReady);
        Util.connectSmart(this._indicator, 'menu', this, this._updateMenu);
        Util.connectSmart(this._indicator, 'label', this, this._updateLabel);
        Util.connectSmart(this._indicator, 'status', this, this._updateStatus);
        Util.connectSmart(this._indicator, 'reset', this, () => {
            this._updateStatus();
            this._updateLabel();
        });
        Util.connectSmart(this._indicator, 'accessible-name', this, () => {
            this.set_accessible_name(this._indicator.accessibleName);
            // A "hidden-icons" rule may name the Title, which can change.
            if (this.isReady())
                this._updateStatus();
        });
        Util.connectSmart(this._indicator, 'destroy', this, () => this.destroy());

        this.connect('notify::visible', () => this._updateMenu());

        this._showIfReady();
    }

    _onDestroy() {
        // a single click still waiting would toggle a menu that is gone
        this.cancelPendingPress();

        if (this.menu && this.menu.isOpen)
            this.menu.close(false);

        if (this._menuClient) {
            if (this._menuReadyId) {
                this._menuClient.disconnect(this._menuReadyId);
                this._menuReadyId = 0;
            }
            this._menuClient.destroy();
            this._menuClient = null;
        }

        super._onDestroy();
    }

    get uniqueId() {
        return this._indicator.uniqueId;
    }

    /** The StatusNotifierItem behind this icon; the tray fan draws it again. */
    get indicator() {
        return this._indicator;
    }

    isReady() {
        return this._indicator && this._indicator.isReady;
    }

    get matchTarget() {
        return {id: this._indicator?.id ?? '', title: this._indicator?.title ?? ''};
    }

    get hoverName() {
        if (!this._indicator)
            return '';
        // the app is looked up once, on the first hover
        if (this._appName === undefined) {
            this._appName = '';
            this._indicator.lookupApp().then(app => {
                if (!app)
                    return;
                this._appName = app.get_name();
                this._tooltip.refresh();
            }).catch(logError);
        }
        const {id, title} = this._indicator;
        return this._nameFor({id, title, appName: this._appName});
    }

    _onHiddenIconsChanged() {
        // Only visibility changes; the menu follows through notify::visible.
        if (this.isReady())
            this._updateStatus();
    }

    _updateLabel() {
        const {label} = this._indicator;
        if (label) {
            if (!this._label || !this._labelBin) {
                this._labelBin = new St.Bin({
                    yAlign: Clutter.ActorAlign.CENTER,
                });
                this._label = new St.Label();
                Util.addActor(this._labelBin, this._label);
                Util.addActor(this._box, this._labelBin);
            }
            this._label.set_text(label);
            if (!this._box.contains(this._labelBin))
                Util.addActor(this._box, this._labelBin); // FIXME: why is it suddenly necessary?
        } else if (this._label) {
            this._labelBin.destroy_all_children();
            Util.removeActor(this._box, this._labelBin);
            this._labelBin.destroy();
            delete this._labelBin;
            delete this._label;
        }
    }

    _updateStatus() {
        const wasShown = this._statusShown ?? this.visible;
        this._statusShown = this._indicator.status !== AppIndicator.SNIStatus.PASSIVE;
        this.visible = this._statusShown && !this.isHiddenByUser();

        // Only a Status change says anything about the app being alive; a
        // hide rule does not.
        if (this._statusShown !== wasShown)
            this._indicator.checkAlive().catch(logError);
    }

    _updateMenu() {
        if (this._menuClient) {
            // destroy() can re-enter through notify::visible, so the handler id
            // is cleared before the client goes away: a second disconnect of a
            // dead id is glib's "no handler with id" warning.
            if (this._menuReadyId) {
                this._menuClient.disconnect(this._menuReadyId);
                this._menuReadyId = 0;
            }
            this._menuClient.destroy();
            this._menuClient = null;
            this.menu.removeAll();
        }

        if (this.visible && this._indicator.menuPath) {
            this._menuClient = new DBusMenu.Client(this._indicator.busName,
                this._indicator.menuPath, this._indicator);

            if (this._menuClient.isReady)
                this._menuClient.attachToMenu(this.menu);

            this._menuReadyId = this._menuClient.connect('ready-changed', () => {
                if (this._menuClient.isReady)
                    this._menuClient.attachToMenu(this.menu);
                else
                    this._updateMenu();
            });
        }
    }

    _showIfReady() {
        if (!this.isReady())
            return;

        this._updateLabel();
        this._updateStatus();
        this._updateMenu();
    }

    _updateClickCount(event) {
        const [x, y] = event.get_coords();
        const time = event.get_time();
        const {doubleClickDistance, doubleClickTime} =
            Clutter.Settings.get_default();

        if (time > (this._lastClickTime + doubleClickTime) ||
            (Math.abs(x - this._lastClickX) > doubleClickDistance) ||
            (Math.abs(y - this._lastClickY) > doubleClickDistance))
            this._clickCount = 0;

        this._lastClickTime = time;
        this._lastClickX = x;
        this._lastClickY = y;

        this._clickCount = (this._clickCount % 2) + 1;

        return this._clickCount;
    }

    _maybeHandleDoubleClick(event) {
        if (this._indicator.supportsActivation === false)
            return Clutter.EVENT_PROPAGATE;

        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        if (this._updateClickCount(event) === 2) {
            this._indicator.open(...event.get_coords(), event.get_time());
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    async _waitForDoubleClick(toggleMenu) {
        const {doubleClickTime} = Clutter.Settings.get_default();
        this._waitDoubleClickPromise = new PromiseUtils.TimeoutPromise(
            doubleClickTime);

        try {
            await this._waitDoubleClickPromise;
            toggleMenu();
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
        } finally {
            delete this._waitDoubleClickPromise;
        }
    }

    vfunc_event(event) {
        if (this.menu.numMenuItems && event.type() === Clutter.EventType.TOUCH_BEGIN)
            this.menu.toggle();

        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_button_press_event(event) {
        // a left press on an icon that can be dragged may start a drag: it
        // counts when the button comes back up
        if (this.trayDraggable && event.get_button() === Clutter.BUTTON_PRIMARY) {
            this._primaryPressed = true;
            return Clutter.EVENT_PROPAGATE;
        }
        return this.handlePress(event, () => this.menu.toggle());
    }

    vfunc_button_release_event(event) {
        if (!this._primaryPressed || event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        this._primaryPressed = false;

        const [x, y] = event.get_coords();
        const [left, top] = this.get_transformed_position();
        const [width, height] = this.get_transformed_size();
        if (x < left || x >= left + width || y < top || y >= top + height)
            return Clutter.EVENT_PROPAGATE;
        return this.handlePress(event, () => this.menu.toggle());
    }

    /** Drop a single click still waiting to see whether a second one follows. */
    cancelPendingPress() {
        this._waitDoubleClickPromise?.cancel();
    }

    /**
     * A press on this icon, in the bar or on its row in the tray fan.
     *
     * @param {Clutter.Event} event
     * @param {Function} toggleMenu - shows or hides the app's menu
     * @param {Function} [onActivated] - the app was asked to act by itself
     */
    handlePress(event, toggleMenu, onActivated = null) {
        this.cancelPendingPress();

        // if middle mouse button clicked send SecondaryActivate dbus event and do not show appindicator menu
        if (event.get_button() === Clutter.BUTTON_MIDDLE) {
            if (Main.panel.menuManager.activeMenu)
                Main.panel.menuManager._closeMenu(true, Main.panel.menuManager.activeMenu);
            this._indicator.secondaryActivate(event.get_time(), ...event.get_coords());
            onActivated?.();
            return Clutter.EVENT_STOP;
        }

        if (event.get_button() === Clutter.BUTTON_SECONDARY) {
            toggleMenu();
            return Clutter.EVENT_PROPAGATE;
        }

        const doubleClickHandled = this._maybeHandleDoubleClick(event);
        if (doubleClickHandled === Clutter.EVENT_STOP) {
            onActivated?.();
        } else if (event.get_button() === Clutter.BUTTON_PRIMARY &&
            this.menu.numMenuItems) {
            if (this._indicator.supportsActivation !== false)
                this._waitForDoubleClick(toggleMenu).catch(logError);
            else
                toggleMenu();
        }

        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_scroll_event(event) {
        // Since Clutter 1.10, clutter will always send a smooth scrolling event
        // with explicit deltas, no matter what input device is used
        // In fact, for every scroll there will be a smooth and non-smooth scroll
        // event, and we can choose which one we interpret.
        if (event.get_scroll_direction() === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();

            this._indicator.scroll(dx, dy);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }
});

export const IndicatorStatusTrayIcon = GObject.registerClass(
class IndicatorTrayIcon extends BaseStatusIcon {
    _init(icon) {
        super._init(0.5, icon.wm_class, icon, {dontCreateMenu: true});
        Util.Logger.debug(`Adding legacy tray icon ${this.uniqueId}`);
        this._box.add_style_class_name('appindicator-trayicons-box');
        this.add_style_class_name('appindicator-icon');
        this.add_style_class_name('tray-icon');

        this.connect('button-press-event', (_actor, _event) => {
            this.add_style_pseudo_class('active');
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('button-release-event', (_actor, event) => {
            this._icon.click(event);
            this.remove_style_pseudo_class('active');
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('key-press-event', (_actor, event) => {
            this.add_style_pseudo_class('active');
            this._icon.click(event);
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('key-release-event', (_actor, event) => {
            this._icon.click(event);
            this.remove_style_pseudo_class('active');
            return Clutter.EVENT_PROPAGATE;
        });

        Util.connectSmart(this._icon, 'destroy', this, () => {
            icon.clear_effects();
            this.destroy();
        });

        const settings = SettingsManager.getDefaultGSettings();
        Util.connectSmart(settings, 'changed::icon-size', this, this._updateIconSize);

        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        Util.connectSmart(themeContext, 'notify::scale-factor', this, () =>
            this._updateIconSize());

        this._updateIconSize();
    }

    _onDestroy() {
        Util.Logger.debug(`Destroying legacy tray icon ${this.uniqueId}`);

        if (this._waitDoubleClickPromise) {
            this._waitDoubleClickPromise.cancel();
            delete this._waitDoubleClickPromise;
        }
        this._clearTouchPress();

        super._onDestroy();
    }

    isReady() {
        return !!this._icon;
    }

    get matchTarget() {
        return {wmClass: this._icon?.wm_class ?? '', title: this._icon?.title ?? ''};
    }

    get hoverName() {
        const id = this._icon?.wm_class ?? '';
        const title = this._icon?.title ?? '';
        return id || title ? this._nameFor({id, title}) : '';
    }

    get uniqueId() {
        return `legacy:${this._icon.wm_class}:${this._icon.pid}`;
    }

    vfunc_navigate_focus(from, direction) {
        this.grab_key_focus();
        return super.vfunc_navigate_focus(from, direction);
    }

    _clearTouchPress() {
        const press = this._touchPress;
        if (!press)
            return;

        this._touchPress = null;
        press.delay?.cancel();
        this.remove_style_pseudo_class('active');
    }

    _getSimulatedButtonEvent(touchEvent, createEvent) {
        const event = createEvent(Clutter.EventType.BUTTON_RELEASE);
        const setters = ['set_button', 'set_time', 'set_flags', 'set_stage', 'set_source', 'set_coords', 'set_state'];
        if (!setters.every(name => typeof event?.[name] === 'function'))
            return null;

        event.set_button(1);
        event.set_time(touchEvent.get_time());
        event.set_flags(touchEvent.get_flags());
        event.set_stage(global.stage);
        event.set_source(touchEvent.get_source());
        event.set_coords(...touchEvent.get_coords());
        event.set_state(touchEvent.get_state());
        return event;
    }

    vfunc_touch_event(event) {
        // Newer Mutter exposes immutable events. Leave touch to Shell there,
        // and to pointer emulation on X11. TrayIcon.click cannot take a touch.
        const createEvent = Clutter.Event.new;
        if (typeof createEvent !== 'function' || !Meta.is_wayland_compositor?.() ||
            typeof event.get_type !== 'function')
            return Clutter.EVENT_PROPAGATE;

        const slot = event.get_event_sequence?.()?.get_slot?.();
        const type = event.get_type();
        const press = this._touchPress;
        if (slot == null || (press && press.slot !== slot))
            return Clutter.EVENT_PROPAGATE;

        if (type === Clutter.EventType.TOUCH_CANCEL) {
            this._clearTouchPress();
        } else if (type === Clutter.EventType.TOUCH_BEGIN && !press) {
            const button = this._getSimulatedButtonEvent(event, createEvent);
            if (!button)
                return Clutter.EVENT_PROPAGATE;

            const delay = new PromiseUtils.TimeoutPromise(AppDisplay.MENU_POPUP_TIMEOUT);
            const pending = {slot, button, delay};
            this._touchPress = pending;
            this.add_style_pseudo_class('active');
            delay.then(() => {
                // A resolved timeout may still be queued after leave or destroy.
                if (this._touchPress !== pending)
                    return;
                pending.delay = null;
                this._clearTouchPress();
                pending.button.set_button(3);
                this._icon.click(pending.button);
            }).catch(e => {
                if (this._touchPress === pending) {
                    pending.delay = null;
                    this._clearTouchPress();
                }
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    Util.Logger.warn(`Touch delay error: ${e}`);
            });
        } else if (press && type === Clutter.EventType.TOUCH_END) {
            this._clearTouchPress();
            const button = this._getSimulatedButtonEvent(event, createEvent);
            if (button)
                this._icon.click(button);
        } else if (press && type === Clutter.EventType.TOUCH_UPDATE) {
            press.button = this._getSimulatedButtonEvent(event, createEvent);
            if (!press.button)
                this._clearTouchPress();
        }

        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_leave_event(event) {
        if (this._touchPress)
            this._clearTouchPress();
        else
            this.remove_style_pseudo_class('active'); // pointer press
        return super.vfunc_leave_event(event);
    }

    _updateIconSize() {
        const settings = SettingsManager.getDefaultGSettings();
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        let iconSize = settings.get_int('icon-size');

        if (iconSize <= 0)
            iconSize = DEFAULT_ICON_SIZE;

        this.height = -1;
        this._icon.set({
            width: iconSize * scaleFactor,
            height: iconSize * scaleFactor,
            xAlign: Clutter.ActorAlign.CENTER,
            yAlign: Clutter.ActorAlign.CENTER,
        });
    }
});
