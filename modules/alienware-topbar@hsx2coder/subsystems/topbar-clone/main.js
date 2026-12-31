import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {PanelHost} from '../panel/host.js';
import {isShellClosing} from '../../../../lib/shellClosing.js';
import {isLoginBuilding, isUnlocking} from '../../../../lib/shieldFx.js';
import * as CtrlAltTab from 'resource:///org/gnome/shell/ui/ctrlAltTab.js';

const LOG_PREFIX = '[alienware-topbar/clone] ';

export class TopbarCloneSubsystem {
    static SCHEMA_ID = 'org.gnome.shell.extensions.alienware-topbar';

    constructor(ctx) {
        this._settings = ctx.settings;
        this._ext = ctx.extension;
        this._boxes = [];
        this._monitorsChangedId = 0;
        this._workareasChangedId = 0;
        this._rebuildIdleId = 0;
        this._syncGeometryIdle = 0;
        this._sessionModeId = 0;
        this._panelHeightId = 0;
        this._panelDestroyId = 0;
        this._builtSignature = null;
    }

    enable() {
        // the master switch is watched for the whole lifetime so toggling it
        // never needs a shell restart; the old code returned early and left the
        // feature unreachable with no way back
        this._settingsChangedIds ??= [];
        this._settingsChangedIds.push(
            this._settings.connect('changed::clone-topbar',
                () => this._syncEnabledState()));

        // connected once per enable(), never per toggle
        if (!this._monitorsChangedId) {
            this._monitorsChangedId = Main.layoutManager.connect('monitors-changed',
                () => this._scheduleRebuild());
            this._workareasChangedId = global.display.connect('workareas-changed',
                () => this._syncGeometry());
            if (Main.panel && !this._panelHeightId) {
                this._panelHeightId = Main.panel.connect('notify::height',
                    () => this._syncGeometry());
                this._panelDestroyId = Main.panel.connect('destroy', () => {
                    this._panelHeightId = 0;
                    this._panelDestroyId = 0;
                });
            }
            if (Main.screenShield) {
                Main.screenShield.connectObject('locked-changed', () => {
                    // Do not destroy chrome from the lock animation callback.
                    // GNOME will disable this user-session extension through
                    // SessionMode; destroying here races Mutter's stage rebuild.
                    if (!Main.screenShield.locked)
                        this._scheduleRebuild();
                }, this);
            }
        }

        // The clone may be skipped while the session mode is not 'user'
        // (lock screen, unlock animation). Rebuild as soon as the session is
        // settled again, otherwise the second monitor stays without a topbar.
        if (!this._sessionModeId) {
            this._sessionModeId = Main.sessionMode.connect('updated', () => {
                if (!Main.sessionMode.isLocked &&
                    Main.sessionMode.currentMode === 'user' &&
                    !Main.screenShield?.locked)
                    this._scheduleRebuild();
            });
        }

        this._syncEnabledState();
    }

    _syncEnabledState() {
        if (!this._settings.get_boolean('clone-topbar')) {
            log(`${LOG_PREFIX} disabled via settings`);
            this._teardown();
            return;
        }

        if (Main.layoutManager.monitors.length <= 1) {
            log(`${LOG_PREFIX} only one monitor, nothing to clone`);
            this._teardown();
            return;
        }

        this._build();


        log(`${LOG_PREFIX} enabled (${this._boxes.length} clone panel(s))`);
    }

    disable() {
        if (this._rebuildIdleId) {
            GLib.source_remove(this._rebuildIdleId);
            this._rebuildIdleId = 0;
        }
        if (this._syncGeometryIdle) {
            GLib.source_remove(this._syncGeometryIdle);
            this._syncGeometryIdle = 0;
        }
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._workareasChangedId) {
            global.display.disconnect(this._workareasChangedId);
            this._workareasChangedId = 0;
        }
        if (this._sessionModeId) {
            Main.sessionMode.disconnect(this._sessionModeId);
            this._sessionModeId = 0;
        }
        if (this._panelHeightId) {
            try { Main.panel?.disconnect(this._panelHeightId); } catch (_e) {}
            this._panelHeightId = 0;
        }
        if (this._panelDestroyId) {
            try { Main.panel?.disconnect(this._panelDestroyId); } catch (_e) {}
            this._panelDestroyId = 0;
        }
        if (Main.screenShield) {
            Main.screenShield.disconnectObject(this);
        }
        if (this._settingsChangedIds) {
            for (const id of this._settingsChangedIds)
                this._settings.disconnect(id);
            this._settingsChangedIds = null;
        }

        this._teardown();
        log(`${LOG_PREFIX} disabled`);
    }

    _build() {
        // always tear down first: _syncEnabledState can reach here with clones
        // already on the stage (toggling clone-topbar off then on), and building
        // on top of them leaks a clone panel per toggle
        this._teardown();

        // Never build while the session is locked or the shell is in a
        // transition, EXCEPT during our own UnlockFade where the shield holds
        // the dialog above uiGroup until the rebuild settles.
        if (Main.screenShield?.locked && !isUnlocking())
            return;
        if (Main.sessionMode?.isLocked && !isUnlocking())
            return;
        if (Main.sessionMode?.currentMode &&
            Main.sessionMode.currentMode !== 'user' &&
            !isUnlocking())
            return;

        const monitors = Main.layoutManager.monitors || [];
        const primaryIndex = Main.layoutManager.primaryIndex;

        for (let i = 0; i < monitors.length; i++) {
            if (i === primaryIndex)
                continue;
            try {
                const box = new ClonePanelBox(i, monitors[i], this._settings);
                if (box.panelBox)
                    box.panelBox._isClonePanelBox = true;
                this._boxes.push(box);
            } catch (e) {
                logError(e, `${LOG_PREFIX} failed to build clone for monitor ${i}`);
            }
        }
        this._builtSignature = this._computeSignature();
    }

    _computeSignature() {
        const lm = Main.layoutManager;
        const mons = (lm.monitors || [])
            .map((m, i) => `${i}:${m.width}x${m.height}+${m.x}+${m.y}`)
            .join(',');
        return `${lm.primaryIndex}|${mons}|` +
            `${this._settings.get_boolean('clone-topbar')}`;
    }

    _teardown() {
        this._builtSignature = null;
        while (this._boxes.length > 0) {
            const box = this._boxes.pop();
            try {
                box.destroy();
            } catch (e) {
                logError(e, `${LOG_PREFIX} failed to destroy clone panel`);
            }
        }
    }

    _scheduleRebuild() {
        // the shell's last monitors-changed comes after Main.panel is gone
        if (isShellClosing())
            return;
        if (this._rebuildIdleId) {
            GLib.source_remove(this._rebuildIdleId);
            this._rebuildIdleId = 0;
        }
        this._rebuildIdleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._rebuildIdleId = 0;
            if (isShellClosing())
                return GLib.SOURCE_REMOVE;
            if (Main.layoutManager.monitors.length <= 1 ||
                !this._settings.get_boolean('clone-topbar')) {
                this._teardown();
            } else if (this._boxes.length > 0 &&
                this._builtSignature === this._computeSignature()) {
                this._syncGeometry();
            } else {
                this._build();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncGeometry() {
        if (this._syncGeometryIdle || isShellClosing())
            return;
        this._syncGeometryIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncGeometryIdle = 0;
            if (isShellClosing())
                return GLib.SOURCE_REMOVE;
            const monitors = Main.layoutManager.monitors || [];
            for (const box of this._boxes) {
                const idx = box._monitorIndex;
                if (idx < monitors.length && monitors[idx] && !isNaN(monitors[idx].x))
                    box.updateMonitor(monitors[idx]);
            }
            return GLib.SOURCE_REMOVE;
        });
    }
}

// -- Supporting classes (adapted from original topbar-clone extension.js) --

const SizedClone = GObject.registerClass(
class SizedClone extends Clutter.Clone {
    _init(params) {
        super._init(params);
        this._relayoutLaterId = 0;
        this._srcMappedId = 0;
        this._srcDestroyId = 0;
        // The parent can destroy this clone from C (shell teardown, a parent
        // actor destroyed without going through our JS destroy()), so the
        // later and the source handler are released on the signal.
        this.connect('destroy', () => this._release());
        const src = this.source;
        if (src) {
            this._src = src;
            // The source's size changes while the stage is allocating it
            // (Main.panel's boxes, or Clutter.Clone force-allocating a source
            // that sits in a hidden panel). Queueing a relayout right there
            // marks the clone chain (clone, CloneTopBar, the clone panel box)
            // as needing allocation after the stage already allocated it, and
            // Mutter logs "Can't update stage views actor ... needs an
            // allocation" for each of them on that frame. Relayout before the
            // next frame is drawn instead, once per frame however many times
            // the size changed.
            this._srcNotifyId = src.connect('notify::size', () => this._queueRelayout());
            this._srcMappedId = src.connect('notify::mapped', () => this._queueRelayout());
            this._srcDestroyId = src.connect('destroy', () => {
                this._src = null;
                this._srcNotifyId = 0;
                this._srcMappedId = 0;
                this._srcDestroyId = 0;
            });
            // No notify::allocation handler: relayout from it caused an
            // allocation storm during lock/unlock, and the empty handler
            // that replaced it still crossed into JS on every allocation of
            // the cloned top-bar box (each clock tick, graph repaint and
            // indicator change), per secondary monitor, for nothing.
        }
    }

    _queueRelayout() {
        if (this._relayoutLaterId || this._isDestroyed || !this.source)
            return;
        this._relayoutLaterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW, () => {
                this._relayoutLaterId = 0;
                if (this._isDestroyed || !this.source)
                    return GLib.SOURCE_REMOVE;
                // Painting a source that sits in a hidden bar maps it for that
                // one paint. Relayouting on that notify::mapped painted again,
                // and so on: every monitor redrew at its refresh rate while
                // the primary one was fullscreen. Only a lasting change counts.
                const {mapped, width, height} = this.source;
                const seen = `${mapped} ${width} ${height}`;
                if (seen !== this._seen) {
                    this._seen = seen;
                    this.queue_relayout();
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    vfunc_get_preferred_width(forHeight) {
        if (this._isDestroyed || !this.source)
            return [0, 0];
        const s = this.source;
        let w = s.width;
        if (!Number.isFinite(w) || w <= 0) {
            w = 0;
            try {
                const [, natW] = s.get_preferred_width(forHeight);
                if (Number.isFinite(natW) && natW > 0) w = natW;
            } catch (_e) {}
        }
        return [w, w];
    }

    vfunc_get_preferred_height(forWidth) {
        if (this._isDestroyed || !this.source)
            return [0, 0];
        const s = this.source;
        if (s.mapped) {
            const panelH = Main.panel?.height;
            if (Number.isFinite(panelH) && panelH > 0)
                return [panelH, panelH];
        }
        let h = s.height;
        if (!Number.isFinite(h) || h <= 0) {
            h = 0;
            try {
                const [, natH] = s.get_preferred_height(forWidth);
                if (Number.isFinite(natH) && natH > 0) h = natH;
            } catch (_e) {}
        }
        return [h, h];
    }

    _release() {
        this._isDestroyed = true;
        if (this._relayoutLaterId) {
            global.compositor.get_laters().remove(this._relayoutLaterId);
            this._relayoutLaterId = 0;
        }
        // Clutter.Clone can drop its source in dispose before 'destroy' is
        // emitted, so disconnect through the reference kept in _init.
        if (this._src && this._srcNotifyId) {
            try { this._src.disconnect(this._srcNotifyId); } catch (_e) { /* already disconnected */ }
        }
        if (this._src && this._srcMappedId) {
            try { this._src.disconnect(this._srcMappedId); } catch (_e) { /* already disconnected */ }
        }
        if (this._src && this._srcDestroyId) {
            try { this._src.disconnect(this._srcDestroyId); } catch (_e) { /* already disconnected */ }
        }
        this._srcNotifyId = 0;
        this._srcMappedId = 0;
        this._srcDestroyId = 0;
        this._src = null;
    }

    destroy() {
        this._release();
        this.source = null;
        super.destroy();
    }
});

const CloneTopBar = GObject.registerClass(
class CloneTopBar extends St.Widget {
    _init(monitorIndex, settings) {
        super._init({
            name: 'panel',
            reactive: true,
            style_class: 'panel',
            style: 'padding: 0; margin: 0; border: none;',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });

        this.monitorIndex = monitorIndex;
        this._menuCloseIds = new Map();
        this._settings = settings;
        this.connect('destroy', () => this._cleanup());

        this.connect('button-press-event', (_a, event) => {
            const b = event.get_button();
            if (b === Clutter.BUTTON_SECONDARY || b === Clutter.BUTTON_MIDDLE)
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        });

        const mkClone = (source) => new SizedClone({
            source,
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.CENTER,
        });

        const activities = Main.panel.statusArea?.activities;
        const qs = Main.panel.statusArea?.quickSettings;

        // LEFT: workspace switcher
        this._wsClone = mkClone(activities?.container ?? activities ?? Main.panel._leftBox);
        this._wsButton = new St.Button({
            reactive: true, can_focus: true, track_hover: true,
            style: 'padding: 0 4px; margin: 0;',
            child: this._wsClone,
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._wsButton.connect('clicked', () => Main.overview.toggle());
        this._wsButton.connect('scroll-event', (_a, event) =>
            (Main.wm.handleWorkspaceScroll
                ? Main.wm.handleWorkspaceScroll(event)
                : Clutter.EVENT_PROPAGATE));
        this.add_child(this._wsButton);

        // CENTER: clock / system-monitor clone (centered geometrically in vfunc_allocate)
        this._centerClone = mkClone(Main.panel._centerBox);
        this.add_child(this._centerClone);

        // RIGHT: QuickSettings clone
        this._qsClone = mkClone(qs?.container ?? qs ?? Main.panel._rightBox);
        this._qsButton = new St.Button({
            reactive: true, can_focus: true, track_hover: true,
            style: 'padding: 0 4px; margin: 0;',
            child: this._qsClone,
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._qsButton.connect('clicked', () =>
            this._openIndicatorMenu(qs, this._qsButton, 'quickSettings'));
        this.add_child(this._qsButton);

        this._settings = settings;

        this._onOverviewShowing = () => {
            if (!this._isDestroyed)
                this.add_style_pseudo_class('overview');
        };
        this._onOverviewHiding = () => {
            if (!this._isDestroyed)
                this.remove_style_pseudo_class('overview');
        };
        Main.overview.connectObject('showing', this._onOverviewShowing,
                                   'hiding', this._onOverviewHiding, this);

        this._syncClock();
        this._syncTray();
        this._settingIds = [];
        if (this._settings) {
            this._settingIds.push(
                this._settings.connect('changed::clone-show-clock', () => this._syncClock()),
                this._settings.connect('changed::clone-show-tray', () => this._syncTray()),
            );
        }
    }

    _syncClock() {
        if (this._centerClone)
            this._centerClone.visible = this._bool('clone-show-clock', true);
    }

    /** Status area section of the clone, toggled by clone-show-tray. */
    _syncTray() {
        if (this._qsButton)
            this._qsButton.visible = this._bool('clone-show-tray', true);
    }

    _bool(key, fallback) {
        try {
            if (this._settings && typeof this._settings.get_boolean === 'function')
                return this._settings.get_boolean(key);
        } catch (_) {
            /* settings went away with the actor */
        }
        return fallback;
    }

    _openIndicatorMenu(indicator, button, role) {
        if (!indicator) return;
        const menu = indicator.menu;
        if (!menu) return;
        if (menu.isOpen) {
            menu.close(true);
            return;
        }
        const originalSource = menu.sourceActor;
        menu.sourceActor = button;
        if (typeof indicator._toggleMenu === 'function')
            indicator._toggleMenu(indicator);
        else
            menu.open(true);
        if (!this._menuCloseIds.has(role)) {
            let destroyId = 0;
            const id = menu.connect('open-state-changed', (m, isOpen) => {
                if (!isOpen) {
                    m.sourceActor = originalSource;
                    try { m.disconnect(id); } catch (_e) {}
                    if (destroyId) {
                        try { m.disconnect(destroyId); } catch (_e) {}
                        destroyId = 0;
                    }
                    this._menuCloseIds?.delete(role);
                }
            });
            destroyId = menu.connect('destroy', () => {
                destroyId = 0;
                this._menuCloseIds?.delete(role);
            });
            this._menuCloseIds.set(role, {id, destroyId, menu, originalSource});
        }
    }

    vfunc_get_preferred_width(_forHeight) {
        const mon = Main.layoutManager.monitors?.[this.monitorIndex];
        const w = mon?.width ?? 0;
        return [0, w];
    }

    vfunc_get_preferred_height(_forWidth) {
        const h = Main.panel?.height ?? 32;
        return [0, Number.isFinite(h) && h > 0 ? h : 32];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const allocW = box.x2 - box.x1;
        const allocH = box.y2 - box.y1;
        const childBox = new Clutter.ActorBox();

        let leftW = 0;
        if (this._wsButton?.visible) {
            const [, natW] = this._wsButton.get_preferred_width(allocH);
            leftW = Math.min(Math.ceil(natW), allocW);
            childBox.x1 = 0;
            childBox.y1 = 0;
            childBox.x2 = leftW;
            childBox.y2 = allocH;
            this._wsButton.allocate(childBox);
        }

        let rightW = 0;
        if (this._qsButton?.visible) {
            const [, natW] = this._qsButton.get_preferred_width(allocH);
            rightW = Math.min(Math.ceil(natW), Math.max(0, allocW - leftW));
            childBox.x1 = allocW - rightW;
            childBox.y1 = 0;
            childBox.x2 = allocW;
            childBox.y2 = allocH;
            this._qsButton.allocate(childBox);
        }

        if (this._centerClone?.visible) {
            const [, natW] = this._centerClone.get_preferred_width(allocH);
            const [, natH] = this._centerClone.get_preferred_height(allocW);
            const centerW = Math.ceil(natW);
            const centerH = Math.min(Math.ceil(natH), allocH);
            const maxX = Math.max(leftW, allocW - rightW - centerW);
            const cx = Math.max(leftW, Math.min(Math.floor((allocW - centerW) / 2), maxX));
            const cy = Math.max(0, Math.floor((allocH - centerH) / 2));
            childBox.x1 = cx;
            childBox.y1 = cy;
            childBox.x2 = cx + centerW;
            childBox.y2 = cy + centerH;
            this._centerClone.allocate(childBox);
        }
    }

    _cleanup() {
        if (this._isDestroyed)
            return;
        this._isDestroyed = true;
        Main.overview.disconnectObject(this);
        if (this._settingIds && this._settings) {
            for (const id of this._settingIds) {
                try { this._settings.disconnect(id); } catch (_e) { /* already disconnected */ }
            }
            this._settingIds = null;
        }
        if (this._menuCloseIds) {
            for (const {id, destroyId, menu, originalSource} of this._menuCloseIds.values()) {
                try {
                    // A menu destroyed without closing takes its handlers
                    // with it; disconnecting a dead id is glib's
                    // "has no handler with id" warning, not an exception.
                    if (GObject.signal_handler_is_connected(menu, id))
                        menu.disconnect(id);
                    if (destroyId && GObject.signal_handler_is_connected(menu, destroyId))
                        menu.disconnect(destroyId);
                    // Restore what the menu had before the clone borrowed it,
                    // the same as the close path does; the indicator itself is
                    // not necessarily the original source.
                    if (originalSource)
                        menu.sourceActor = originalSource;
                } catch (_e) { /* already disconnected */ }
            }
            this._menuCloseIds.clear();
            this._menuCloseIds = null;
        }
        this._settings = null;
    }

    destroy() {
        this._cleanup();
        for (const a of [this._wsClone, this._centerClone, this._qsClone,
            this._wsButton, this._qsButton]) {
            try { a?.destroy(); } catch (_e) { /* already disconnected */ }
        }
        this._wsClone = this._centerClone = this._qsClone = null;
        this._wsButton = this._qsButton = null;
        super.destroy();
    }
});

class ClonePanelBox {
    constructor(monitorIndex, monitor, settings) {
        this._monitorIndex = monitorIndex;
        this._monitor = null;
        this._chromeAdded = false;
        this._groupAdded = false;

        this.panelBox = new St.BoxLayout({
            name: 'alienwareCloneTopBarBox',
            vertical: true,
            clip_to_allocation: true,
            visible: true,
            opacity: isLoginBuilding() ? 0 : 255,
        });
        this.panelBox._isClonePanelBox = true;

        // The caller only learns about this box once the constructor
        // returns, so a throw past this point would leave the clones, their
        // source handlers and a struts-affecting chrome actor on the stage
        // with nothing left to destroy them.
        try {
            this.panel = new CloneTopBar(monitorIndex, settings);
            this.panelBox.add_child(this.panel);

            // Geometry first: addChrome() stacks the actor on the stage at
            // once, so it should not start life at the default 0x0 size.
            this._height = this._nativePanelHeight();
            this._setMonitorData(monitor);
            if (this._monitor) {
                this.panelBox.set_position(this._monitor.x, this._monitor.y);
                this.panelBox.set_size(this._monitor.width, this._height);
            }

            PanelHost.addChrome(this.panelBox, {
                trackFullscreen: true,
                affectsStruts: true,
            });
            this._chromeAdded = true;

            Main.ctrlAltTabManager.addGroup(this.panel, 'Top Bar',
                'shell-focus-top-bar-symbolic', {sortGroup: CtrlAltTab.SortGroup.TOP});
            this._groupAdded = true;

            if (Main.layoutManager.panelBox?.get_parent() === Main.uiGroup)
                Main.uiGroup.set_child_below_sibling(this.panelBox, Main.layoutManager.panelBox);
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _nativePanelHeight() {
        try {
            const h = Main.panel?.height;
            if (h && h > 0 && !isNaN(h)) return h;
        } catch (_e) { /* already disconnected */ }
        try {
            if (!Main.panel) return 32;
            const [, natHeight] = Main.panel.get_preferred_height(-1);
            if (natHeight > 0 && !isNaN(natHeight)) return natHeight;
        } catch (_e) { /* already disconnected */ }
        const boxHeight = Main.layoutManager.panelBox?.height;
        if (boxHeight && boxHeight > 0 && !isNaN(boxHeight)) return boxHeight;
        return 32;
    }

    _needsUpdate() {
        if (!this._monitor || !this.panelBox) return false;
        return (
            Math.round(this.panelBox.x) !== this._monitor.x ||
            Math.round(this.panelBox.y) !== this._monitor.y ||
            Math.round(this.panelBox.width) !== this._monitor.width ||
            Math.round(this.panelBox.height) !== this._height
        );
    }

    _setMonitorData(monitor) {
        if (!monitor || isNaN(monitor.x) || isNaN(monitor.y) || !monitor.width || monitor.width <= 0) {
            this._monitor = null;
            return;
        }
        this._monitor = {x: monitor.x, y: monitor.y, width: monitor.width};
    }

    _applyGeometry() {
        if (!this.panelBox || !this._monitor) return;
        if (!this._needsUpdate()) return;
        this.panelBox.set_position(this._monitor.x, this._monitor.y);
        this.panelBox.set_size(this._monitor.width, this._height);
        Main.layoutManager._queueUpdateRegions?.();
    }

    updateMonitor(monitor) {
        const prevMonitor = this._monitor;
        this._setMonitorData(monitor);
        if (!this._monitor) {
            this._monitor = prevMonitor;
            return;
        }
        const h = this._nativePanelHeight();
        if (h > 0) this._height = h;
        this._applyGeometry();
    }

    destroy() {
        if (this._groupAdded) {
            try { Main.ctrlAltTabManager.removeGroup(this.panel); } catch (_e) { /* already gone */ }
            this._groupAdded = false;
        }
        if (this.panel) {
            try { this.panel.destroy(); } catch (_e) {}
            this.panel = null;
        }
        if (this.panelBox) {
            if (this._chromeAdded) {
                PanelHost.removeChrome(this.panelBox);
                this._chromeAdded = false;
            }
            try { this.panelBox.destroy(); } catch (_e) {}
            this.panelBox = null;
            Main.layoutManager._queueUpdateRegions?.();
        }
        this._monitor = null;
    }
}
