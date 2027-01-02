import * as MessageTray from "resource:///org/gnome/shell/ui/messageTray.js";
export class ProcessingAdapter {
    settingsManager;
    timings = {};
    constructor(settingsManager) {
        this.settingsManager = settingsManager;
    }
    createHook() {
        const settingsManager = this.settingsManager;
        const timings = this.timings;
        return (_addNotification, notification, { source, update, block }) => {
            const sourceTitle = notification.source?.title ?? "UNK_SRC";
            const notificationTitle = notification.title ?? "";
            const notificationBody = notification.body ?? "";
            const configuration = settingsManager.getConfigurationFor(sourceTitle, notificationTitle, notificationBody);
            if (!configuration.enabled) {
                return;
            }
            // A plain Source is the Shell's or an extension's own: never limited.
            if (configuration.rateLimiting.enabled && source.constructor !== MessageTray.Source) {
                const threshold = configuration.rateLimiting.notificationThreshold;
                const lastNotification = timings[sourceTitle];
                if (lastNotification && Date.now() - lastNotification < threshold) {
                    // an update of a shown one is not a new one: never closed
                    if (!update && configuration.rateLimiting.action === "close") {
                        block();
                        return;
                    }
                    if (!update || update.quiet) {
                        notification.acknowledged = true;
                    }
                }
                else if (!update) {
                    timings[sourceTitle] = Date.now();
                }
            }
            const filterAction = settingsManager.getFilterFor(sourceTitle, notificationTitle, notificationBody);
            if (filterAction === "close") {
                block();
                return;
            }
            if (filterAction === "hide") {
                notification.acknowledged = true;
            }
        };
    }
    register(manager) {
        manager.registerAddNotificationHook(this.createHook());
    }
    dispose() {
        this.timings = {};
    }
}
