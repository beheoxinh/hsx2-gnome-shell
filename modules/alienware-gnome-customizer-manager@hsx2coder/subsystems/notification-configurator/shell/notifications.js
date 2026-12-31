import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import { InjectionManager } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as MessageTray from "resource:///org/gnome/shell/ui/messageTray.js";
import { FullscreenAdapter } from "../managers/message-tray/fullscreen.js";
import { IdleAdapter } from "../managers/message-tray/idle.js";
import { MessageTrayManager } from "../managers/message-tray/manager.js";
import { TimeoutAdapter } from "../managers/message-tray/timeout.js";
import { GroupingAdapter } from "../managers/notification-daemon/grouping.js";
import { NotificationDaemonManager } from "../managers/notification-daemon/manager.js";
import { UrgencyAdapter } from "../managers/source/urgency.js";
import { SourceManager } from "../managers/source/manager.js";
import { ProcessingAdapter } from "../managers/source/processing.js";
import { ActivateAdapter } from "../managers/window-attention/activate.js";
import { WindowAttentionManager } from "../managers/window-attention/manager.js";
import { getBannerBin, getMessageTrayContainer, hideBannerAppTitleRow, resolveNotificationWidgets, } from "./notification-widgets.js";
import { isShellClosing } from "../../../../../lib/shellClosing.js";
const ANIMATION_TIME = 200;
export class NotificationsManager {
    messageTrayManager;
    notificationDaemonManager;
    sourceManager;
    windowAttentionManager;
    fullscreenAdapter;
    groupingAdapter;
    idleAdapter;
    timeoutAdapter;
    urgencyAdapter;
    processingAdapter;
    activateAdapter;
    constructor(settingsManager) {
        this.messageTrayManager = new MessageTrayManager(settingsManager);
        this.notificationDaemonManager = new NotificationDaemonManager();
        this.sourceManager = new SourceManager(settingsManager);
        this.windowAttentionManager = new WindowAttentionManager();
        this.fullscreenAdapter = new FullscreenAdapter(settingsManager);
        this.groupingAdapter = new GroupingAdapter(settingsManager);
        this.idleAdapter = new IdleAdapter(settingsManager);
        this.timeoutAdapter = new TimeoutAdapter(settingsManager);
        this.urgencyAdapter = new UrgencyAdapter(settingsManager);
        this.processingAdapter = new ProcessingAdapter(settingsManager);
        this.activateAdapter = new ActivateAdapter(settingsManager);
        this.fullscreenAdapter.register(this.messageTrayManager);
        this.groupingAdapter.register(this.notificationDaemonManager);
        this.idleAdapter.register(this.messageTrayManager);
        this.timeoutAdapter.register(this.messageTrayManager);
        this.urgencyAdapter.register(this.sourceManager);
        this.processingAdapter.register(this.sourceManager);
        this.activateAdapter.register(this.windowAttentionManager);
        this.setupPositioning(settingsManager);
        this.enable();
    }
    positionSignalId;
    bannerBinDestroyId;
    bannerBinDestroyed = false;
    injectionManager = new InjectionManager();
    static HORIZONTAL_ALIGNMENT_MAP = {
        fill: Clutter.ActorAlign.FILL,
        left: Clutter.ActorAlign.START,
        right: Clutter.ActorAlign.END,
        center: Clutter.ActorAlign.CENTER,
    };
    static VERTICAL_ALIGNMENT_MAP = {
        fill: Clutter.ActorAlign.FILL,
        top: Clutter.ActorAlign.START,
        bottom: Clutter.ActorAlign.END,
        center: Clutter.ActorAlign.CENTER,
    };
    _isBannerAlive() {
        return !this.bannerBinDestroyed && !isShellClosing() && Boolean(getBannerBin());
    }
    isVerticalAlignTop() {
        if (!this._isBannerAlive())
            return true;
        const align = getBannerBin()?.get_y_align();
        return align === Clutter.ActorAlign.START || align === Clutter.ActorAlign.FILL;
    }
    patchAnimations() {
        const proto = MessageTray.MessageTray
            .prototype;
        const self = this;
        this.injectionManager.overrideMethod(proto, "_showNotification", (original) => function () {
            if (!self._isBannerAlive())
                return;
            original.call(this);
            if (!self.isVerticalAlignTop() && self._isBannerAlive()) {
                this._bannerBin.y = 0;
            }
        });
        this.injectionManager.overrideMethod(proto, "_updateShowingNotification", (original) => function () {
            if (!self._isBannerAlive())
                return;
            if (self.isVerticalAlignTop()) {
                original.call(this);
                return;
            }
            this._notificationState = MessageTray.State.SHOWING;
            this._bannerBin.remove_all_transitions();
            this._bannerBin.set_pivot_point(0.5, 0.5);
            this._bannerBin.scale_x = 0.9;
            this._bannerBin.scale_y = 0.9;
            this._bannerBin.ease({
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                duration: ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (!self._isBannerAlive())
                        return;
                    this._notificationState = MessageTray.State.SHOWN;
                    this._showNotificationCompleted();
                    this._updateState();
                },
            });
        });
        this.injectionManager.overrideMethod(proto, "_hideNotification", (original) => function (animate) {
            if (!self._isBannerAlive())
                return;
            if (self.isVerticalAlignTop()) {
                original.call(this, animate);
                return;
            }
            this._notificationFocusGrabber.ungrabFocus();
            this._banner?.disconnectObject(this);
            this._resetNotificationLeftTimeout();
            this._bannerBin.remove_all_transitions();
            const duration = animate ? ANIMATION_TIME : 0;
            this._notificationState = MessageTray.State.HIDING;
            this._bannerBin.ease({
                opacity: 0,
                scale_x: 0.9,
                scale_y: 0.9,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: () => {
                    if (!self._isBannerAlive())
                        return;
                    this._notificationState = MessageTray.State.HIDDEN;
                    this._hideNotificationCompleted();
                    this._updateState();
                },
            });
        });
    }
    setupPositioning(settingsManager) {
        const bannerBin = getBannerBin();
        if (bannerBin) {
            this.bannerBinDestroyId = bannerBin.connect("destroy", () => {
                this.bannerBinDestroyed = true;
                this.bannerBinDestroyId = undefined;
                this.positionSignalId = undefined;
            });
        }
        Main.messageTray.bannerAlignment =
            NotificationsManager.HORIZONTAL_ALIGNMENT_MAP[settingsManager.notificationPosition];
        bannerBin?.set_y_align(NotificationsManager.VERTICAL_ALIGNMENT_MAP[settingsManager.verticalPosition]);
        settingsManager.events.on("notificationPositionChanged", (position) => {
            if (!this._isBannerAlive())
                return;
            Main.messageTray.bannerAlignment =
                NotificationsManager.HORIZONTAL_ALIGNMENT_MAP[position];
        });
        settingsManager.events.on("verticalPositionChanged", (verticalPosition) => {
            if (!this._isBannerAlive())
                return;
            bannerBin?.set_y_align(NotificationsManager.VERTICAL_ALIGNMENT_MAP[verticalPosition]);
        });
        this.patchAnimations();
        const messageTrayContainer = getMessageTrayContainer();
        this.positionSignalId = messageTrayContainer?.connect("child-added", () => {
            if (!this._isBannerAlive())
                return;
            // Runs inside the shell's banner code: a throw here would abort
            // showing the notification itself.
            try {
                this.applyBannerRules(settingsManager, messageTrayContainer, bannerBin);
            } catch (e) {
                console.error(`[notifications] banner rules: ${e}`);
            }
        });
    }
    applyBannerRules(settingsManager, messageTrayContainer, bannerBin) {
        const widgets = resolveNotificationWidgets(messageTrayContainer);
        if (!widgets)
            return;
        const { sourceName, titleText, bodyText } = widgets;
        const position = settingsManager.getPositionFor(sourceName, titleText, bodyText);
        Main.messageTray.bannerAlignment =
            NotificationsManager.HORIZONTAL_ALIGNMENT_MAP[position];
        const verticalPosition = settingsManager.getVerticalPositionFor(sourceName, titleText, bodyText);
        bannerBin?.set_y_align(NotificationsManager.VERTICAL_ALIGNMENT_MAP[verticalPosition]);
        const shouldHideAppTitleRow = settingsManager.shouldHideAppTitleRowFor(sourceName, titleText, bodyText);
        const margins = settingsManager.getMarginsFor(sourceName, titleText, bodyText);
        if (margins) {
            widgets.container.set_style(`margin-top: ${margins.top}px; margin-bottom: ${margins.bottom}px; margin-left: ${margins.left}px; margin-right: ${margins.right}px;`);
        }
        if (shouldHideAppTitleRow && !this.hideTitleIdleId) {
            // Kept so dispose() can drop it: the callback reaches into
            // banner actors that a disable may already have destroyed.
            this.hideTitleIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this.hideTitleIdleId = 0;
                if (!this._isBannerAlive())
                    return GLib.SOURCE_REMOVE;
                try {
                    hideBannerAppTitleRow();
                } catch (e) {
                    console.error(`[notifications] hide title row: ${e}`);
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }
    enable() {
        this.messageTrayManager.enable();
        this.notificationDaemonManager.enable();
        this.sourceManager.enable();
        this.windowAttentionManager.enable();
    }
    disable() {
        this.windowAttentionManager.disable();
        this.sourceManager.disable();
        this.notificationDaemonManager.disable();
        this.messageTrayManager.disable();
    }
    dispose() {
        this.disable();
        this.injectionManager.clear();
        if (typeof this.positionSignalId === "number") {
            if (this._isBannerAlive())
                getMessageTrayContainer()?.disconnect(this.positionSignalId);
            this.positionSignalId = undefined;
        }
        if (typeof this.bannerBinDestroyId === "number") {
            if (!this.bannerBinDestroyed)
                getBannerBin()?.disconnect(this.bannerBinDestroyId);
            this.bannerBinDestroyId = undefined;
        }
        if (this.hideTitleIdleId) {
            GLib.source_remove(this.hideTitleIdleId);
            this.hideTitleIdleId = 0;
        }
        this.fullscreenAdapter.dispose();
        this.groupingAdapter.dispose();
        this.idleAdapter.dispose();
        this.timeoutAdapter.dispose();
        this.urgencyAdapter.dispose();
        this.processingAdapter.dispose();
        this.activateAdapter.dispose();
        this.messageTrayManager.dispose();
        this.notificationDaemonManager.dispose();
        this.sourceManager.dispose();
        this.windowAttentionManager.dispose();
        if (this._isBannerAlive()) {
            Main.messageTray.bannerAlignment = Clutter.ActorAlign.CENTER;
            getBannerBin()?.set_y_align(Clutter.ActorAlign.START);
        }
    }
}
