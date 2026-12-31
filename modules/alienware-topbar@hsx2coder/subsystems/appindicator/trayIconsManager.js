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

import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import * as IndicatorStatusIcon from './indicatorStatusIcon.js';
import * as Util from './util.js';
import * as SettingsManager from './settingsManager.js';

let trayIconsManager;

export class TrayIconsManager extends Signals.EventEmitter {
    static initialize() {
        if (!trayIconsManager)
            trayIconsManager = new TrayIconsManager();
        return trayIconsManager;
    }

    static destroy() {
        if (!trayIconsManager)
            return;
        const manager = trayIconsManager;
        trayIconsManager = null;
        manager.destroy();
    }

    constructor() {
        super();

        if (trayIconsManager)
            throw new Error('TrayIconsManager is already constructed');

        this._changedId = SettingsManager.getDefaultGSettings().connect(
            'changed::legacy-tray-enabled', () => this._toggle());

        this._toggle();
    }

    _toggle() {
        if (SettingsManager.getDefaultGSettings().get_boolean('legacy-tray-enabled'))
            this._enable();
        else
            this._disable();
    }

    _getPanelBgColor() {
        return Main.panel?.get_parent()
            ? Main.panel.get_theme_node()?.get_background_color() : null;
    }

    _enable() {
        if (this._tray)
            return;

        this._tray = new Shell.TrayManager({bgColor: this._getPanelBgColor()});
        this._trayAddedId = this._tray.connect('tray-icon-added',
            (_tray, icon) => this.onTrayIconAdded(_tray, icon));
        this._trayRemovedId = this._tray.connect('tray-icon-removed',
            (_tray, icon) => this.onTrayIconRemoved(_tray, icon));

        this._tray.manage_screen(Main.panel);
    }

    _disable() {
        if (!this._tray)
            return;

        if (this._trayAddedId) {
            try { this._tray.disconnect(this._trayAddedId); } catch (_) {}
            this._trayAddedId = 0;
        }
        if (this._trayRemovedId) {
            try { this._tray.disconnect(this._trayRemovedId); } catch (_) {}
            this._trayRemovedId = 0;
        }
        IndicatorStatusIcon.getTrayIcons().forEach(i => i.destroy());
        this._tray.unmanage_screen();
        this._tray = null;
    }

    onTrayIconAdded(_tray, icon) {
        const trayIcon = new IndicatorStatusIcon.IndicatorStatusTrayIcon(icon);
        IndicatorStatusIcon.addIconToPanel(trayIcon);
    }

    onTrayIconRemoved(_tray, icon) {
        const trayIcon = IndicatorStatusIcon.getTrayIcons().find(i => i.icon === icon);
        if (!trayIcon) {
            Util.Logger.warn(`No icon container found for ${icon.title} (${icon})`);
            return;
        }
        trayIcon.destroy();
    }

    destroy() {
        this.emit('destroy');
        try { SettingsManager.getDefaultGSettings()?.disconnect(this._changedId); } catch (e) {}
        this._changedId = 0;
        this._disable();
        trayIconsManager = null;
    }
}
