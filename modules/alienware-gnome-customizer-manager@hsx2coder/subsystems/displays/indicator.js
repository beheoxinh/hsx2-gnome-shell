import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {DisplayController} from './controller.js';
import {DisplaySwitcher} from './switcher.js';
import {DisplayConfigTransport} from './transport.js';
import {watchDisplayConfirmation} from './confirmation.js';

const DisplayToggle = GObject.registerClass(
class AlienwareDisplayToggle extends QuickMenuToggle {
    constructor(select) {
        super({title: 'Displays', iconName: 'video-display-symbolic', toggleMode: false});
        // A click opens the chooser instead of unexpectedly turning a display off.
        this.connect('clicked', () => this.menu.open());
        this._select = select;
        this._modes = new PopupMenu.PopupMenuSection();
        this._modeItems = new Map();
        this._modeIds = [];
        this.menu.addMenuItem(this._modes);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._outputs = new PopupMenu.PopupMenuSection();
        this._outputItems = new Map();
        this._outputIds = [];
        this._syncingOutputs = false;
        this.menu.addMenuItem(this._outputs);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addSettingsAction('Display Settings…', 'gnome-display-panel.desktop');
        this.connect('destroy', () => {
            // QuickSettingsMenu reparents this actor into its overlay.
            this.menu?.destroy();
            this.menu = null;
            this._modeItems.clear();
            this._modeIds = [];
            this._outputItems.clear();
            this._outputIds = [];
            this._select = null;
        });
    }

    setState({modes, current, available, busy = false, displays = [], modeAvailable = available}) {
        this.subtitle = current?.title ?? (available ? 'Custom Layout' : 'Single Display');
        this.icon_name = current?.icon ?? 'video-display-symbolic';
        this.checked = current !== null;
        this.menu.setHeader(this.icon_name, 'Displays', busy
            ? 'Applying display configuration…'
            : available ? 'Mirror or extend your desktop'
                : 'Connect another display to switch modes');
        // Reuse existing PopupMenuItems when the mode list is unchanged:
        // select() calls setState({busy: true}) synchronously from inside an
        // item's 'activate' handler, and destroying the item there makes
        // Clutter.ClickGesture's subsequent notify::pressed hit a disposed item.
        const nextIds = modes.map(mode => mode.id);
        const sameModes = nextIds.length === this._modeIds.length &&
            nextIds.every((id, i) => id === this._modeIds[i]);
        if (!sameModes) {
            this._modes.removeAll();
            this._modeItems.clear();
            this._modeIds = nextIds;
            for (const mode of modes) {
                const item = new PopupMenu.PopupMenuItem(mode.title);
                item.connect('activate', () => this._select?.(mode.id));
                this._modes.addMenuItem(item);
                this._modeItems.set(mode.id, item);
            }
        }
        for (const mode of modes) {
            const item = this._modeItems.get(mode.id);
            if (!item)
                continue;
            if (item.label && item.label.text !== mode.title)
                item.label.text = mode.title;
            const selected = mode.id === current?.id;
            item.setOrnament(selected ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            if (selected)
                item.add_style_class_name('hsx2-display-mode-current');
            else
                item.remove_style_class_name?.('hsx2-display-mode-current');
            item.setSensitive(available && modeAvailable && !busy);
        }
        const ids = displays.map(d => d.connector);
        if (ids.length !== this._outputIds.length || ids.some((id,i) => id !== this._outputIds[i])) {
            this._outputs.removeAll();
            this._outputItems.clear();
            this._outputIds = ids;
            for (const output of displays) {
                const item = new PopupMenu.PopupSwitchMenuItem(output.title, output.enabled);
                item.connect('toggled', (_item, enabled) => {
                    if (!this._syncingOutputs && this._outputItems.get(output.connector) === item)
                        this._select?.({connector: output.connector, enabled});
                });
                this._outputs.addMenuItem(item);
                this._outputItems.set(output.connector, item);
            }
        }
        this._syncingOutputs = true;
        try {
            for (const output of displays) {
                const item = this._outputItems.get(output.connector);
                const title = `${output.title}${output.primary ? ' — Primary' : ''}${output.enabled && !output.sensitive ? ' — Keep one display enabled' : ''}`;
                if (item.label.text !== title)
                    item.label.text = title;
                item.setToggleState(output.enabled);
                item.setSensitive(available && !busy && output.sensitive);
            }
        } finally {
            this._syncingOutputs = false;
        }
    }
});

export function createDisplayView(select) {
    // No extra panel icon: only the tile belongs to this indicator.
    const indicator = new SystemIndicator();
    const toggle = new DisplayToggle(select);
    indicator.quickSettingsItems.push(toggle);
    Main.panel.statusArea.quickSettings.addExternalIndicator(indicator);
    return {
        setState: state => toggle.setState(state),
        destroy() {
            toggle.destroy();
            indicator.quickSettingsItems.length = 0;
            indicator.destroy();
        },
    };
}

export function createDisplayController(settings) {
    return new DisplayController(settings, global.backend.get_monitor_manager(),
        Meta.MonitorSwitchConfigType, {
            createView: createDisplayView,
            closeMenu: () => Main.panel.closeQuickSettings(),
            notifyError: e => Main.notifyError('Cannot switch display mode', e.message),
        }, new DisplaySwitcher(settings, new DisplayConfigTransport(undefined, {
            watchConfirmation: () => watchDisplayConfirmation(global.window_manager, Main.layoutManager.modalDialogGroup),
            isSessionActive: () => !Main.sessionMode.isLocked && !Main.screenShield.active,
        })));
}
