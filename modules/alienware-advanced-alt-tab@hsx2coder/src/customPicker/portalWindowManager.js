/**
 * Shell-side window manager for orphan (`parent=none`) custom portal picker
 * dialogs (`org.freedesktop.impl.portal.desktop.hsx2`).
 *
 * When a calling app (such as Electron / Antigravity's "Open workspace") does
 * not pass an xdg_foreign parent handle in FileChooser.OpenFile, Wayland gives
 * the picker process no way to attach itself to the caller. Running inside
 * Mutter lets us replicate native attached modal dialog behavior seamlessly:
 *  - Remember the last focused user window as the picker's logical parent
 *    (`_hsx2LogicalParent`) so Dash-to-Panel keeps the caller's icon focused,
 *    Alt-Tab maps the picker to its caller, and the picker header displays the
 *    caller's icon and name.
 *  - Center the picker on the caller and dim the caller (when GNOME's
 *    `attach-modal-dialogs` preference is enabled).
 *  - Couple movement rigidly in both directions: dragging the picker moves the
 *    caller with it (and prevents the picker from detaching or escaping the
 *    caller), and moving/resizing the caller carries the picker along.
 *  - Synchronize workspace, minimize/unminimize, stacking order, and modal
 *    focus between the picker and its caller.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    CALLER_STATE_FILENAME,
    computeAttachedOffset,
    computeCenteredOffset,
    computeCenteredPosition,
    computeLockedPickerPosition,
    computeParentTargetForPickerMove,
    isEligibleLogicalParent,
    isOrphanPortalPicker,
    isPortalPickerApp,
    isPortalPickerWindow,
    portalGrabOpKinds,
    resolveOrphanFocusAction,
    shouldUnmaximizeParentOnDrag,
} from '../../../../lib/filePicker/windowPolicy.js';

const RECENTER_WINDOW_MS = 350;
const CALLER_HINT_REFRESH_MS = 60_000;
const PARENT_DIMMER_NAME = 'hsx2-portal-parent-dimmer';
const PARENT_DIM_BRIGHTNESS = -0.2;

const {isMove: isMoveGrab, isResize: isResizeGrab} = portalGrabOpKinds(Meta.GrabOp);

function readBootId() {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/sys/kernel/random/boot_id');
        return ok ? new TextDecoder().decode(bytes).trim() : '';
    } catch {
        return '';
    }
}

function copyRect(r) {
    return {x: r.x, y: r.y, width: r.width, height: r.height};
}

function isWindowMaximized(win) {
    if (!win)
        return false;
    return Boolean(
        win.is_maximized?.() ||
        win.maximized_horizontally ||
        win.maximized_vertically
    );
}

function isWindowTiled(win) {
    return Boolean(win?.get_tile_match?.() || win?.tile_match);
}

function unmaximizeWindow(win) {
    try {
        // Mutter 18+ (GNOME 50) takes 0 arguments; GNOME 46–49 take MaximizeFlags.BOTH.
        if (typeof win.set_unmaximize_flags === 'function')
            win.unmaximize();
        else
            win.unmaximize(Meta.MaximizeFlags.BOTH);
    } catch {
        try {
            win.unmaximize();
        } catch {
            // Window may not allow unmaximize.
        }
    }
}

export class PortalWindowManager {
    constructor() {
        this._started = false;
        this._lastParent = null;
        this._prevFocus = null;
        this._lastCallerKey = '';
        this._lastCallerTs = 0;
        this._bootId = readBootId();
        this._syncing = false;
        this._activeGrab = null;
        this._parentGrab = null;

        /**
         * @type {Map<Meta.Window, {
         *   picker: Meta.Window,
         *   parent: Meta.Window|null,
         *   offset: {x: number, y: number}|null,
         *   recenterUntil: number,
         *   recentered: boolean,
         *   userGrabbed: boolean,
         * }>}
         */
        this._managed = new Map();
        /** @type {Set<Meta.Window>} */
        this._pendingIdentity = new Set();
        /** @type {Map<Meta.Window, number>} */
        this._parentRefCount = new Map();
        /** @type {Set<Meta.Window>} */
        this._watchedParents = new Set();
        /** @type {Set<Meta.Window>} */
        this._coupledParents = new Set();

        // Separate signal owner tags so disconnecting one role never strips
        // signals belonging to another role on the same Meta.Window.
        this._pendingTag = {};
        this._parentTag = {};
        this._parentCouplingTag = {};
        this._pickerTag = {};
    }

    _attachEnabled() {
        try {
            return Meta.prefs_get_attach_modal_dialogs?.() ?? true;
        } catch {
            return true;
        }
    }

    start() {
        if (this._started)
            return;
        this._started = true;

        const currentFocus = global.display.focus_window;
        this._prevFocus = currentFocus;
        if (isEligibleLogicalParent(currentFocus))
            this._setLastParent(currentFocus);

        global.display.connectObject(
            'notify::focus-window', () => this._onFocusChanged(),
            'window-created', (_display, win) => this._onWindowCreated(win),
            'grab-op-begin', (_display, win, op) => this._onGrabBegin(win, op),
            'grab-op-end', (_display, win) => this._onGrabEnd(win),
            this);

        global.window_manager.connectObject(
            'map', (_wm, actor) => this._onMap(actor),
            this);

        // Re-adopt any orphan picker already open across lock/unlock cycles.
        for (const win of global.display.list_all_windows()) {
            if (isOrphanPortalPicker(win))
                this._adopt(win, {center: false});
        }
    }

    stop() {
        if (!this._started)
            return;
        this._started = false;
        this._activeGrab = null;
        this._parentGrab = null;

        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);

        for (const win of [...this._pendingIdentity])
            this._unwatchPending(win);

        for (const [win, entry] of [...this._managed.entries()])
            this._release(win, entry, {restoreAbove: true});

        this._lastParent = null;
        this._lastCallerKey = '';
        this._lastCallerTs = 0;
        this._parentRefCount.clear();
        for (const win of [...this._coupledParents])
            this._uncoupleParent(win);
        for (const win of [...this._watchedParents]) {
            this._watchedParents.delete(win);
            try {
                win.disconnectObject(this._parentTag);
            } catch {
                // Window already disposed.
            }
        }
        this._prevFocus = null;
        this._clearCallerHint();
    }

    _withSync(fn) {
        if (this._syncing)
            return;
        this._syncing = true;
        try {
            fn();
        } finally {
            this._syncing = false;
        }
    }

    _syncParentWatch(win) {
        if (!win)
            return;
        const activeParent = (this._parentRefCount.get(win) || 0) > 0;
        const needed = this._lastParent === win || activeParent;
        const watched = this._watchedParents.has(win);
        if (needed && !watched) {
            this._watchedParents.add(win);
            win.connectObject(
                'unmanaging', () => this._onWatchedParentUnmanaged(win),
                'unmanaged', () => this._onWatchedParentUnmanaged(win),
                this._parentTag);
        } else if (!needed && watched) {
            this._watchedParents.delete(win);
            try {
                win.disconnectObject(this._parentTag);
            } catch {
                // Window already disposed.
            }
        }

        if (activeParent && !this._coupledParents.has(win))
            this._coupleParent(win);
        else if (!activeParent && this._coupledParents.has(win))
            this._uncoupleParent(win);
    }

    _coupleParent(parent) {
        this._coupledParents.add(parent);
        parent.connectObject(
            'position-changed', () => this._onParentGeometryChanged(parent, false),
            'size-changed', () => this._onParentGeometryChanged(parent, true),
            'workspace-changed', () => this._onParentWorkspaceChanged(parent),
            'notify::minimized', () => this._onParentMinimizedChanged(parent),
            this._parentCouplingTag);
        if (this._attachEnabled())
            this._setParentDimmed(parent, true);
    }

    _uncoupleParent(parent) {
        this._coupledParents.delete(parent);
        this._setParentDimmed(parent, false);
        try {
            parent.disconnectObject(this._parentCouplingTag);
        } catch {
            // Window already disposed.
        }
    }

    _setParentDimmed(parent, dimmed) {
        try {
            const actor = parent?.get_compositor_private?.();
            if (!actor)
                return;
            let effect = actor.get_effect(PARENT_DIMMER_NAME);
            if (dimmed) {
                if (!effect) {
                    effect = new Clutter.BrightnessContrastEffect({name: PARENT_DIMMER_NAME});
                    effect.set_brightness(PARENT_DIM_BRIGHTNESS);
                    actor.add_effect(effect);
                }
                effect.enabled = true;
            } else if (effect) {
                actor.remove_effect(effect);
            }
        } catch {
            // Actor may already be destroyed.
        }
    }

    _onWatchedParentUnmanaged(win) {
        this._watchedParents.delete(win);
        this._uncoupleParent(win);
        if (this._lastParent === win)
            this._lastParent = null;
        if (this._activeGrab?.entry?.parent === win)
            this._activeGrab = null;
        if (this._parentGrab === win)
            this._parentGrab = null;
        if (this._parentRefCount.delete(win)) {
            for (const entry of this._managed.values()) {
                if (entry.parent !== win)
                    continue;
                entry.parent = null;
                entry.offset = null;
                entry.picker._hsx2LogicalParent = null;
                this._setAbove(entry.picker, true);
            }
        }
    }

    _setLastParent(win) {
        if (this._lastParent === win)
            return;
        const old = this._lastParent;
        this._lastParent = win;
        if (old)
            this._syncParentWatch(old);
        if (win) {
            this._syncParentWatch(win);
            this._writeCallerHint(win);
        }
    }

    _callerHintPath() {
        return GLib.build_filenamev([GLib.get_user_runtime_dir(), CALLER_STATE_FILENAME]);
    }

    _writeCallerHint(win) {
        try {
            const app = Shell.WindowTracker.get_default().get_window_app(win);
            if (isPortalPickerApp(app))
                return;
            const rawId = app?.get_id?.() ?? '';
            const desktopId = rawId && !rawId.startsWith('window:') ? rawId : '';
            const name = app?.get_name?.() || win.get_wm_class?.() || '';
            if (!desktopId && !name)
                return;
            const now = Date.now();
            const key = `${desktopId}|${name}`;
            if (key === this._lastCallerKey && now - this._lastCallerTs < CALLER_HINT_REFRESH_MS)
                return;
            this._lastCallerKey = key;
            this._lastCallerTs = now;
            const payload = JSON.stringify({
                desktopId,
                name,
                ts: now,
                bootId: this._bootId,
            });
            GLib.file_set_contents(this._callerHintPath(), payload);
        } catch {
            // Runtime dir write failure is non-fatal.
        }
    }

    _clearCallerHint() {
        try {
            GLib.unlink(this._callerHintPath());
        } catch {
            // Already absent.
        }
    }

    _retainParent(parent) {
        if (!parent)
            return;
        this._parentRefCount.set(parent, (this._parentRefCount.get(parent) || 0) + 1);
        this._syncParentWatch(parent);
    }

    _releaseParent(parent) {
        if (!parent)
            return;
        const next = (this._parentRefCount.get(parent) || 0) - 1;
        if (next > 0)
            this._parentRefCount.set(parent, next);
        else
            this._parentRefCount.delete(parent);
        this._syncParentWatch(parent);
    }

    _resolveParentFor(picker) {
        if (this._lastParent && this._lastParent !== picker && isEligibleLogicalParent(this._lastParent))
            return this._lastParent;

        const focus = global.display.focus_window;
        if (focus && focus !== picker && isEligibleLogicalParent(focus))
            return focus;

        // Fall back to the most recently used normal window on the active workspace.
        const ws = global.workspace_manager.get_active_workspace();
        if (ws) {
            for (const w of global.display.get_tab_list(Meta.TabList.NORMAL, ws)) {
                if (w !== picker && isEligibleLogicalParent(w))
                    return w;
            }
        }
        return null;
    }

    _onWindowCreated(win) {
        if (!win)
            return;

        if (isPortalPickerWindow(win)) {
            if (!win.get_transient_for())
                this._adopt(win, {center: false});
            return;
        }

        // Wayland app_id / gtk_application_id is normally ready at window-created,
        // but watch briefly until map/unmanaged in case it arrives a tick later.
        if (win.window_type === Meta.WindowType.NORMAL && !win.get_transient_for()) {
            this._pendingIdentity.add(win);
            win.connectObject(
                'notify::wm-class', () => this._checkPendingIdentity(win),
                'notify::gtk-application-id', () => this._checkPendingIdentity(win),
                'unmanaged', () => this._unwatchPending(win),
                this._pendingTag);
        }
    }

    _checkPendingIdentity(win) {
        if (!this._pendingIdentity.has(win))
            return;
        if (isPortalPickerWindow(win)) {
            this._unwatchPending(win);
            if (!win.get_transient_for())
                this._adopt(win, {center: false});
        }
    }

    _unwatchPending(win) {
        if (!this._pendingIdentity.delete(win))
            return;
        try {
            win.disconnectObject(this._pendingTag);
        } catch {
            // Window already disposed.
        }
    }

    _onMap(actor) {
        const win = actor?.metaWindow ?? actor?.meta_window;
        if (!win)
            return;

        this._unwatchPending(win);

        if (!isPortalPickerWindow(win))
            return;

        // If a real Wayland/X11 transient parent exists, Mutter already handles
        // placement and stacking natively — release any early adoption.
        if (win.get_transient_for()) {
            const existing = this._managed.get(win);
            if (existing)
                this._release(win, existing, {restoreAbove: true});
            return;
        }

        this._adopt(win, {center: true});
    }

    _adopt(win, {center}) {
        let entry = this._managed.get(win);
        if (!entry) {
            const parent = this._resolveParentFor(win);
            entry = {
                picker: win,
                parent,
                offset: null,
                recenterUntil: GLib.get_monotonic_time() + RECENTER_WINDOW_MS * 1000,
                recentered: false,
                userGrabbed: false,
            };
            this._managed.set(win, entry);
            win._hsx2LogicalParent = parent;
            this._retainParent(parent);

            win.connectObject(
                'unmanaging', () => {
                    const current = this._managed.get(win);
                    if (current)
                        this._release(win, current, {restoreAbove: false});
                },
                'unmanaged', () => {
                    const current = this._managed.get(win);
                    if (current)
                        this._release(win, current, {restoreAbove: false});
                },
                'position-changed', () => this._onPickerPositionChanged(entry),
                'size-changed', () => this._onPickerSizeChanged(entry),
                'workspace-changed', () => this._onPickerWorkspaceChanged(entry),
                'notify::minimized', () => this._onPickerMinimizedChanged(entry),
                'notify::maximized-horizontally', () => this._preventAttachedMaximize(entry),
                'notify::maximized-vertically', () => this._preventAttachedMaximize(entry),
                'notify::transient-for', () => {
                    if (win.get_transient_for()) {
                        const current = this._managed.get(win);
                        if (current)
                            this._release(win, current, {restoreAbove: true});
                    }
                },
                this._pickerTag);
        }

        // Keep on the calling app's workspace so it feels attached to the caller.
        if (entry.parent) {
            const parentWs = entry.parent.get_workspace?.();
            if (parentWs && parentWs !== win.get_workspace?.())
                this._withSync(() => win.change_workspace(parentWs));
        }

        this._setAbove(win, true);

        if (center) {
            entry.recenterUntil = GLib.get_monotonic_time() + RECENTER_WINDOW_MS * 1000;
            this._centerPicker(entry);
        } else if (entry.parent) {
            const pr = entry.parent.get_frame_rect?.();
            const dr = win.get_frame_rect?.();
            if (pr && dr && dr.width > 0 && pr.width > 0)
                entry.offset = computeAttachedOffset(dr, pr);
        }
    }

    _release(win, entry, {restoreAbove}) {
        if (this._activeGrab?.entry === entry)
            this._activeGrab = null;
        this._managed.delete(win);
        try {
            win.disconnectObject(this._pickerTag);
        } catch {
            // Window already disposed.
        }
        if (win._hsx2LogicalParent === entry.parent)
            delete win._hsx2LogicalParent;
        this._releaseParent(entry.parent);
        if (restoreAbove)
            this._setAbove(win, false);
    }

    _preventAttachedMaximize(entry) {
        if (!entry.parent || !this._attachEnabled() || this._syncing)
            return;
        if (isWindowMaximized(entry.picker)) {
            this._withSync(() => {
                unmaximizeWindow(entry.picker);
                this._centerPicker(entry);
            });
        }
    }

    _onGrabBegin(win, op) {
        if (this._coupledParents.has(win)) {
            this._parentGrab = win;
            return;
        }
        const entry = this._managed.get(win);
        if (!entry)
            return;
        entry.userGrabbed = true;

        if (!entry.parent || !this._attachEnabled()) {
            this._activeGrab = null;
            return;
        }

        const pickerRect = win.get_frame_rect?.();
        const parentRect = entry.parent.get_frame_rect?.();
        if (!pickerRect || !parentRect)
            return;

        if (isMoveGrab(op)) {
            const offset = entry.offset ?? computeAttachedOffset(pickerRect, parentRect);
            entry.offset = offset;
            const [ptrX, ptrY] = global.get_pointer();
            this._activeGrab = {
                kind: 'picker-move',
                entry,
                offset: {x: offset.x, y: offset.y},
                startPickerRect: copyRect(pickerRect),
                startPointer: {x: ptrX, y: ptrY},
                unmaximizing: false,
            };
        } else if (isResizeGrab(op)) {
            this._activeGrab = {
                kind: 'picker-resize',
                entry,
            };
        } else {
            this._activeGrab = null;
        }
    }

    _onGrabEnd(win) {
        if (this._parentGrab === win) {
            this._parentGrab = null;
            if (this._attachEnabled()) {
                for (const entry of this._managed.values()) {
                    if (entry.parent !== win)
                        continue;
                    if (entry.offset)
                        this._lockPickerToParent(entry, entry.offset);
                    else
                        this._centerPicker(entry);
                    if (!entry.picker.minimized && global.display.focus_window === win)
                        entry.picker.activate(global.get_current_time());
                }
            }
            return;
        }
        const grab = this._activeGrab;
        if (!grab || grab.entry.picker !== win)
            return;
        this._activeGrab = null;

        const {entry} = grab;
        if (!entry.parent || !this._attachEnabled())
            return;

        if (grab.kind === 'picker-move') {
            // Guarantee final lock to parent's settled frame (handles any late
            // constraint or cancelled drag).
            this._lockPickerToParent(entry, grab.offset);
        } else if (grab.kind === 'picker-resize') {
            this._centerPicker(entry);
        }
    }

    _onPickerPositionChanged(entry) {
        if (this._syncing || !entry.parent || !this._attachEnabled())
            return;

        const grab = this._activeGrab;
        if (grab?.kind === 'picker-move' && grab.entry === entry) {
            this._handleCoupledPickerMove(grab);
            return;
        }

        // Outside an active coupled drag, never allow the attached picker to
        // drift away from its parent (e.g. compositor placement or tiling snap).
        if (!grab) {
            if (entry.offset)
                this._lockPickerToParent(entry, entry.offset);
            else
                this._centerPicker(entry);
        }
    }

    _handleCoupledPickerMove(grab) {
        const {entry} = grab;
        const {picker, parent} = entry;
        const curPicker = picker.get_frame_rect?.();
        const curParent = parent.get_frame_rect?.();
        if (!curPicker || !curParent)
            return;

        // Fullscreen or immovable parents cannot move: keep picker locked to parent.
        if (parent.fullscreen || !parent.allows_move?.()) {
            this._withSync(() => {
                const locked = computeLockedPickerPosition(curParent, grab.offset);
                if (curPicker.x !== locked.x || curPicker.y !== locked.y)
                    picker.move_frame(true, locked.x, locked.y);
            });
            return;
        }

        // Maximized or tiled parent: keep picker anchored until drag passes the
        // unmaximize threshold, then unmaximize parent so both move together.
        if (isWindowMaximized(parent) || isWindowTiled(parent)) {
            const [ptrX, ptrY] = global.get_pointer();
            const movedEnough =
                shouldUnmaximizeParentOnDrag(grab.startPointer, {x: ptrX, y: ptrY}) ||
                shouldUnmaximizeParentOnDrag(grab.startPickerRect, curPicker);
            if (!grab.unmaximizing && movedEnough) {
                grab.unmaximizing = true;
                unmaximizeWindow(parent);
            }
            this._withSync(() => {
                const locked = computeLockedPickerPosition(curParent, grab.offset);
                if (curPicker.x !== locked.x || curPicker.y !== locked.y)
                    picker.move_frame(true, locked.x, locked.y);
            });
            return;
        }

        // Floating parent: move parent rigidly with the dragged picker, then
        // read back Mutter's constrained parent frame so picker cannot escape
        // if parent hits the top bar or screen edge.
        this._withSync(() => {
            const wantParent = computeParentTargetForPickerMove(curPicker, grab.offset);
            if (wantParent.x !== curParent.x || wantParent.y !== curParent.y)
                parent.move_frame(true, wantParent.x, wantParent.y);

            const actualParent = parent.get_frame_rect?.() ?? curParent;
            const lockedPicker = computeLockedPickerPosition(actualParent, grab.offset);
            if (curPicker.x !== lockedPicker.x || curPicker.y !== lockedPicker.y)
                picker.move_frame(true, lockedPicker.x, lockedPicker.y);
        });
    }

    _onPickerSizeChanged(entry) {
        if (this._syncing)
            return;

        // When attached to a parent, always keep picker centered on parent
        // during both initial layout and user resizes.
        if (entry.parent && this._attachEnabled()) {
            this._centerPicker(entry);
            return;
        }

        if (entry.userGrabbed || entry.recentered)
            return;
        if (GLib.get_monotonic_time() > entry.recenterUntil)
            return;
        entry.recentered = true;
        this._centerPicker(entry);
    }

    _onParentGeometryChanged(parent, resized) {
        if (this._syncing || !this._attachEnabled())
            return;

        for (const entry of this._managed.values()) {
            if (entry.parent !== parent)
                continue;

            const grab = this._activeGrab;
            if (grab?.kind === 'picker-move' && grab.entry === entry) {
                // Parent just finished unmaximizing mid-drag: place the newly
                // floating parent centered underneath the picker and resume
                // rigid coupled dragging seamlessly.
                if (grab.unmaximizing && resized && !isWindowMaximized(parent) && !isWindowTiled(parent)) {
                    grab.unmaximizing = false;
                    this._withSync(() => {
                        const pickerRect = entry.picker.get_frame_rect?.();
                        const parentRect = parent.get_frame_rect?.();
                        if (!pickerRect || !parentRect)
                            return;
                        const newOffset = computeCenteredOffset(pickerRect, parentRect);
                        grab.offset = newOffset;
                        entry.offset = {x: newOffset.x, y: newOffset.y};
                        const wantParent = computeParentTargetForPickerMove(pickerRect, newOffset);
                        parent.move_frame(true, wantParent.x, wantParent.y);
                        const actualParent = parent.get_frame_rect?.() ?? parentRect;
                        const lockedPicker = computeLockedPickerPosition(actualParent, newOffset);
                        entry.picker.move_frame(true, lockedPicker.x, lockedPicker.y);
                    });
                }
                continue;
            }

            if (resized || !entry.offset)
                this._centerPicker(entry);
            else
                this._lockPickerToParent(entry, entry.offset);
        }
    }

    _onParentWorkspaceChanged(parent) {
        if (this._syncing)
            return;
        const ws = parent.get_workspace?.();
        if (!ws)
            return;
        this._withSync(() => {
            for (const entry of this._managed.values()) {
                if (entry.parent === parent && entry.picker.get_workspace?.() !== ws)
                    entry.picker.change_workspace(ws);
            }
        });
    }

    _onPickerWorkspaceChanged(entry) {
        if (this._syncing || !entry.parent || !this._attachEnabled())
            return;
        const ws = entry.picker.get_workspace?.();
        if (!ws || entry.parent.is_on_all_workspaces?.())
            return;
        this._withSync(() => {
            if (entry.parent.get_workspace?.() !== ws)
                entry.parent.change_workspace(ws);
        });
    }

    _onParentMinimizedChanged(parent) {
        if (this._syncing)
            return;
        this._withSync(() => {
            for (const entry of this._managed.values()) {
                if (entry.parent !== parent)
                    continue;
                if (parent.minimized) {
                    if (!entry.picker.minimized)
                        entry.picker.minimize();
                } else {
                    if (entry.picker.minimized)
                        entry.picker.unminimize();
                    if (this._attachEnabled())
                        this._centerPicker(entry);
                }
            }
        });
    }

    _onPickerMinimizedChanged(entry) {
        if (this._syncing || !entry.parent || !this._attachEnabled())
            return;
        this._withSync(() => {
            if (entry.picker.minimized) {
                if (!entry.parent.minimized && entry.parent.can_minimize?.())
                    entry.parent.minimize();
            } else if (entry.parent.minimized) {
                entry.parent.unminimize();
            }
        });
    }

    _lockPickerToParent(entry, offset) {
        const {picker, parent} = entry;
        if (!parent)
            return;
        const parentRect = parent.get_frame_rect?.();
        const pickerRect = picker.get_frame_rect?.();
        if (!parentRect || !pickerRect)
            return;

        this._withSync(() => {
            const locked = computeLockedPickerPosition(parentRect, offset);
            if (pickerRect.x !== locked.x || pickerRect.y !== locked.y)
                picker.move_frame(true, locked.x, locked.y);
            const finalPicker = picker.get_frame_rect?.() ?? pickerRect;
            entry.offset = computeAttachedOffset(finalPicker, parentRect);
        });
    }

    _centerPicker(entry) {
        const {picker, parent} = entry;
        const dialogRect = picker.get_frame_rect?.();
        if (!dialogRect || dialogRect.width <= 0 || dialogRect.height <= 0)
            return;

        const monitor = parent
            ? parent.get_monitor()
            : global.display.get_current_monitor();
        const ws = parent?.get_workspace?.() ?? picker.get_workspace?.();
        const workArea = ws?.get_work_area_for_monitor?.(monitor) ??
            Main.layoutManager.getWorkAreaForMonitor(monitor);
        if (!workArea)
            return;

        const targetRect = parent ? parent.get_frame_rect?.() : workArea;
        const {x, y} = computeCenteredPosition(dialogRect, targetRect, workArea);
        this._withSync(() => {
            if (x !== dialogRect.x || y !== dialogRect.y)
                picker.move_frame(true, x, y);
            if (parent && targetRect) {
                const placed = picker.get_frame_rect?.() ?? {x, y, width: dialogRect.width, height: dialogRect.height};
                entry.offset = computeAttachedOffset(placed, targetRect);
            }
        });
    }

    _onFocusChanged() {
        const prev = this._prevFocus;
        const next = global.display.focus_window;
        this._prevFocus = next;

        if (isEligibleLogicalParent(next))
            this._setLastParent(next);

        if (this._managed.size === 0)
            return;

        const attached = this._attachEnabled();
        for (const entry of this._managed.values()) {
            const {above, activate, raiseParent} = resolveOrphanFocusAction(
                entry, prev, next, {attached});
            this._setAbove(entry.picker, above);

            if (raiseParent && entry.parent && !entry.parent.minimized) {
                const parentWs = entry.parent.get_workspace?.();
                const pickerWs = entry.picker.get_workspace?.();
                if (!parentWs || !pickerWs || parentWs === pickerWs) {
                    try {
                        entry.parent.raise();
                        entry.picker.raise();
                    } catch {
                        // Window may have closed.
                    }
                }
            }

            if (activate && !entry.picker.minimized && this._parentGrab !== entry.parent) {
                const parentWs = entry.parent?.get_workspace?.();
                const pickerWs = entry.picker.get_workspace?.();
                if (!parentWs || !pickerWs || parentWs === pickerWs)
                    entry.picker.activate(global.get_current_time());
            }
        }
    }

    _setAbove(win, wantAbove) {
        try {
            if (wantAbove) {
                if (!win.is_above?.())
                    win.make_above?.();
            } else if (win.is_above?.()) {
                win.unmake_above?.();
            }
        } catch {
            // Window may already be unmanaged during teardown.
        }
    }
}
