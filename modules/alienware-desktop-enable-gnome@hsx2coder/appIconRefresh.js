// Makes the app grid pick up an edited launcher (.desktop file) right away.
//
// When a launcher changes, Shell.AppSystem drops its ShellApp and creates a
// new one on the next lookup (shell-app-system.c, app_is_stale). The dash and
// the taskbar rebuild from fresh lookups, but the app grid reuses the icon it
// already has for that ID, which keeps the old ShellApp: the old name, the old
// icon, and clicking it still ran the old Exec until the next login.
//
// Fix: after "installed-changed", remove grid icons whose ShellApp is no longer
// the current one and let the grid redisplay; it builds new icons at the same
// saved positions. A running app keeps its icon (its windows still belong to
// the old ShellApp, so a new icon would lose the running dot and start a second
// instance); it is replaced once the app stops.
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// A package install rewrites many launchers in a burst; refresh once after.
const DELAY_MS = 400;

export class AppIconRefresh {
    constructor() {
        this._appSystem = null;
        this._signalIds = [];
        this._timeoutId = 0;
    }

    enable() {
        if (this._appSystem)
            return;
        this._appSystem = Shell.AppSystem.get_default();
        this._signalIds = [
            this._appSystem.connect('installed-changed', () => this._queue()),
            this._appSystem.connect('app-state-changed', (_s, app) => {
                if (app.state === Shell.AppState.STOPPED)
                    this._queue();
            }),
        ];
    }

    disable() {
        for (const id of this._signalIds)
            this._appSystem.disconnect(id);
        this._signalIds = [];
        this._appSystem = null;
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
    }

    _queue() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, DELAY_MS, () => {
            this._timeoutId = 0;
            try {
                this._refresh();
            } catch (e) {
                console.warn(`[DING] App grid refresh: ${e.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _isStale(item) {
        return item instanceof AppDisplay.AppIcon && !!item.app &&
            item.app.state === Shell.AppState.STOPPED &&
            this._appSystem.lookup_app(item.id) !== item.app;
    }

    _refresh() {
        const appDisplay = Main.overview._overview?.controls?._appDisplay;
        if (!appDisplay?._orderedItems)
            return;
        const views = [appDisplay, ...(appDisplay._folderIcons ?? []).map(f => f.view)];
        let removed = 0;
        for (const view of views) {
            for (const item of [...(view?._orderedItems ?? [])]) {
                if (!this._isStale(item))
                    continue;
                view._removeItem(item);
                item.destroy();
                removed++;
            }
        }
        // Redisplays the folders too, and creates the new icons.
        if (removed)
            appDisplay._redisplay();
    }
}
