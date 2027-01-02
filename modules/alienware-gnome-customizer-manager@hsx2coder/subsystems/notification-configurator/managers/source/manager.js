import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { InjectionManager } from "resource:///org/gnome/shell/extensions/extension.js";
import { NotificationDestroyedReason, Source, } from "resource:///org/gnome/shell/ui/messageTray.js";
import { NOTIFICATIONS_PER_SOURCE_DEFAULT, } from "../../utils/settings.js";
// Sooner, GNOME can lose the NotificationClosed and `notify-send --wait` hangs.
const DROP_DELAY_MS = 200;
export class SourceManager {
    // One InjectionManager per manager (source, message-tray, notification-daemon,
    // window-attention) is intentional, not duplication: each manager restores only
    // its own prototype patches via injectionManager.clear() in disable(), so a
    // shared instance would let one manager's disable() undo another's live patches.
    settingsManager;
    injectionManager = new InjectionManager();
    addNotificationHooks = [];
    // {notification, source, id} until drop()
    blocked = new Set();
    constructor(settingsManager) {
        this.settingsManager = settingsManager;
    }
    registerAddNotificationHook(hook) {

        try {
        this.addNotificationHooks.push(hook);
            } catch (e) {
            logError(e, 'NC-SOURCE');
        }
    }
    enable() {

        try {
        this.patchAddNotification();
            } catch (e) {
            logError(e, 'NC-SOURCE');
        }
    }
    disable() {

        try {
        this.injectionManager.clear();
        for (const entry of this.blocked)
            this.drop(entry);
            } catch (e) {
            logError(e, 'NC-SOURCE');
        }
    }
    patchAddNotification() {

        try {
        const hooks = this.addNotificationHooks;
        const manager = this;
        this.injectionManager.overrideMethod(Source.prototype, "addNotification", () => function (notification) {
            let handled = false;
            let blocked = false;
            // {id, quiet} of a shown one replaced just before this call
            const update = this.ncReplaced?.id === notification.id ? this.ncReplaced : null;
            delete this.ncReplaced;
            const addNotification = (notificationToAdd) => {
                handled = true;
                manager.addNotification(this, notificationToAdd, manager.getMaximumPerSource(this, notificationToAdd));
            };
            for (const hook of hooks) {
                hook(addNotification, notification, {
                    source: this,
                    update,
                    block: () => {
                        blocked = true;
                    },
                });
                if (blocked) {
                    // A shown one is only being updated. A new one goes after
                    // this call: the daemon still answers the sender with its id.
                    // A plain Source belongs to the Shell or an extension, whose maker
                    // keeps the notification ('destroy' cancels a password prompt,
                    // Time Limits shows the same object again): leave both alone.
                    if (this.constructor !== Source && !this.notifications.includes(notification)) {
                        const entry = { notification, source: this, id: 0 };
                        manager.blocked.add(entry);
                        notification.connect("destroy", () => { entry.notification = null; });
                        entry.id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DROP_DELAY_MS, () => {
                            entry.id = 0;
                            manager.drop(entry);
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                    return;
                }
            }
            if (!handled && !blocked) {
                addNotification(notification);
            }
        });
            } catch (e) {
            logError(e, 'NC-SOURCE');
        }
    }
    // The daemon made a blocked notification, and maybe its source, and lets go
    // of them only when they are destroyed.
    drop(entry) {
        if (entry.id)
            GLib.source_remove(entry.id);
        this.blocked.delete(entry);
        const { notification, source } = entry;
        // a later call may have shown it meanwhile
        if (notification && !source.notifications.includes(notification))
            notification.destroy(NotificationDestroyedReason.EXPIRED);
        // not Main.messageTray.contains(): it never lists an app with notifications off.
        // The source goes with its last pending one: `replaces_id` reuses notification.source
        if (!source.notifications.length && !source._inDestruction &&
            ![...this.blocked].some(other => other.source === source))
            source.destroy(NotificationDestroyedReason.EXPIRED);
    }
    getMaximumPerSource(source, notification) {

        try {
        const configuration = this.settingsManager.getConfigurationFor(notification.source?.title ?? source.title, notification.title, notification.body);
        const maximumPerSource = configuration.enabled
            ? configuration.notificationCenter.maximumPerSource
            : NOTIFICATIONS_PER_SOURCE_DEFAULT;
        return maximumPerSource > 0
            ? Math.trunc(maximumPerSource)
            : NOTIFICATIONS_PER_SOURCE_DEFAULT;
            } catch (e) {
            logError(e, 'NC-SOURCE');
        }
    }
    addNotification(source, notification, maximumPerSource) {

        try {
        // Adapted from GNOME Shell js/ui/messageTray.js Source.addNotification().
        if (source.notifications.includes(notification)) {
            return;
        }
        while (source.notifications.length >= maximumPerSource) {
            const [oldestNotification] = source.notifications;
            oldestNotification.destroy(NotificationDestroyedReason.EXPIRED);
        }
        notification.connect("destroy", (_notification, reason) => {
            // read before the source lets it go: the tray drops its banner then
            const quiet = notification.acknowledged && Main.messageTray._notification !== notification;
            source._onNotificationDestroy(notification);
            // The GTK daemon does this when the same id is sent again. Noted on the
            // source: this handler outlives a lock screen, the manager does not.
            if (reason === NotificationDestroyedReason.REPLACED)
                source.ncReplaced = { id: notification.id, quiet };
        });
        notification.connect("notify::acknowledged", () => {
            source.countUpdated();
            if (!notification.acknowledged) {
                source.emit("notification-request-banner", notification);
            }
        });
        source.notifications.push(notification);
        source.emit("notification-added", notification);
        source.emit("notification-request-banner", notification);
        source.countUpdated();
            } catch (e) {
            logError(e, 'NC-SOURCE');
        }
    }
    dispose() {

        try {
        this.disable();
        this.addNotificationHooks = [];
            } catch (e) {
            logError(e, 'NC-SOURCE');
        }
    }
}
