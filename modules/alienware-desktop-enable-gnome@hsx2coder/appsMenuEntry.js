// "App Property" and "Edit Desktop" in the right-click menu of app icons (app
// grid, dash, taskbar: they all use AppMenu). The editor is GTK, which cannot
// run inside the shell, so appsModify/launch.js starts it as its own process.
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {AppIconRefresh} from './appIconRefresh.js';
import * as D from './appsModify/desktopFiles.js';
import {showAppProperty} from './appsModify/appProperty.js';
import {createDesktopFor, editDesktopFile, needsDesktopFile} from './appsModify/launch.js';

// AppMenu.prototype is shared: a second instance (module reloaded while the
// old one is still enabled) would stack a second override and item.
let owner = null;

export class AppsMenuEntry {
    constructor(settings) {
        this._settings = settings;
        this._injections = null;
        this._items = new Map();
        // Saving in the editor changes a launcher; show the new name and
        // icon without a re-login.
        this._iconRefresh = new AppIconRefresh();
    }

    enable() {
        if (this._injections || owner)
            return;
        owner = this;
        this._iconRefresh.enable();
        this._injections = new InjectionManager();
        // AppMenu inherits open() from PopupMenu; remember that so disable()
        // does not leave a copy of PopupMenu.open as an own property behind
        // (it would hide later patches of PopupMenu.prototype.open).
        this._hadOwnOpen = Object.hasOwn(AppMenu.prototype, 'open');
        const self = this;
        // Menus are built once per icon and reused, so the items are added and
        // their visibility refreshed on every open, not in setApp().
        this._injections.overrideMethod(AppMenu.prototype, 'open', original => function (...args) {
            try {
                self._sync(this);
            } catch (e) {
                console.warn(`[DING] App menu items: ${e.message}`);
            }
            return original.apply(this, args);
        });
    }

    disable() {
        if (!this._injections)
            return;
        this._injections.clear();
        this._injections = null;
        this._iconRefresh.disable();
        owner = null;
        if (!this._hadOwnOpen)
            delete AppMenu.prototype.open;
        for (const {property, edit} of this._items.values()) {
            property.destroy();
            edit.destroy();
        }
        this._items.clear();
    }

    _sync(menu) {
        // Only icons that stand for an app (grid, dash, taskbar, and the rows
        // of the taskbar overflow fan), not the alt-tab switcher, which closes
        // before a menu action could run.
        if (!(menu.sourceActor instanceof AppDisplay.AppIcon) && !menu.sourceActor?.isAppMenuSource)
            return;
        let items = this._items.get(menu);
        if (!items) {
            items = {
                property: new PopupMenu.PopupMenuItem('App Property'),
                edit: new PopupMenu.PopupMenuItem('Edit Desktop'),
            };
            items.property.connect('activate', () => menu._app && showAppProperty(menu._app));
            // One item: "Edit Desktop" for apps with a launcher, "Create
            // Desktop" for a running program that has none.
            items.edit.connect('activate', () => {
                const app = menu._app;
                if (needsDesktopFile(app))
                    createDesktopFor(app);
                else
                    editDesktopFile(app?.get_app_info()?.get_filename() ?? null);
            });
            // Destroying the menu destroys both items; forget the pair once.
            items.edit.connect('destroy', () => this._items.delete(menu));
            const at = menu._getMenuItems().indexOf(menu._detailsItem);
            const pos = at >= 0 ? at + 1 : undefined;
            menu.addMenuItem(items.edit, pos);
            menu.addMenuItem(items.property, pos);
            this._items.set(menu, items);
        }
        const path = menu._app?.get_app_info()?.get_filename() ?? null;
        const create = needsDesktopFile(menu._app);
        items.edit.label.text = create ? 'Create Desktop' : 'Edit Desktop';
        items.edit.visible = (!!path || create) && this._settings.get_boolean(D.MENU_KEY);
        // dash-to-panel's taskbar menu already has its own App Property item;
        // the same switch decides whether that one is shown.
        const showProperty = !!menu._app && this._settings.get_boolean(D.PROPERTY_KEY);
        items.property.visible = showProperty && !menu._appPropertyItem;
        if (menu._appPropertyItem)
            menu._appPropertyItem.visible = showProperty;
    }
}
