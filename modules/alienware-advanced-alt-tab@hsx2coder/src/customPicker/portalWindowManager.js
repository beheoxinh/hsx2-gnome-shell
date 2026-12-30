/**
 * Shell-side window manager for orphan (`parent=none`) custom portal picker
 * dialogs (`org.freedesktop.impl.portal.desktop.hsx2`).
 *
 * When a calling app (such as Electron / Antigravity's "Open workspace") does
 * not pass an xdg_foreign parent handle in FileChooser.OpenFile, Wayland gives
 * the picker process no way to attach itself to the caller. Running inside
 * Mutter lets us bridge that gap cleanly:
 *  - Remember the last focused user window as the picker's logical parent
 *    (`_hsx2LogicalParent`) so Dash-to-Panel keeps the caller's icon focused
 *    and Alt-Tab maps the picker to its caller instead of listing it.
 *  - Place the picker on the caller's workspace and center it over the caller
 *    (clamped to the monitor's work area).
 *  - Keep it floating above its caller while active, step aside when the user
 *    switches to an unrelated app, and pop back on top when returning to the
 *    caller.
 */

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    CALLER_STATE_FILENAME,
    computeCenteredPosition,
    isEligibleLogicalParent,
    isOrphanPortalPicker,
    isPortalPickerApp,
    isPortalPickerWindow,
    resolveOrphanFocusAction,
} from '../../../../lib/filePicker/windowPolicy.js';

const RECENTER_WINDOW_MS = 350;
const CALLER_HINT_REFRESH_MS = 60_000;

function readBootId() {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/sys/kernel/random/boot_id');
        return ok ? new TextDecoder().decode(bytes).trim() : '';
    } catch {
        return '';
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
        /** @type {Map<Meta.Window, {picker: Meta.Window, parent: Meta.Window|null, recenterUntil: number, recentered: boolean, userGrabbed: boolean}>} */
        this._managed = new Map();
        /** @type {Set<Meta.Window>} */
        this._pendingIdentity = new Set();
        /** @type {Map<Meta.Window, number>} */
        this._parentRefCount = new Map();
        /** @type {Set<Meta.Window>} */
        this._watchedParents = new Set();

        // Separate signal owner tags so disconnecting one role never strips
        // signals belonging to another role on the same Meta.Window.
        this._pendingTag = {};
        this._parentTag = {};
        this._pickerTag = {};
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
            'grab-op-begin', (_display, win) => this._onGrabBegin(win),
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

    _syncParentWatch(win) {
        if (!win)
            return;
        const needed = this._lastParent === win || (this._parentRefCount.get(win) || 0) > 0;
        const watched = this._watchedParents.has(win);
        if (needed && !watched) {
            this._watchedParents.add(win);
            win.connectObject('unmanaged', () => this._onWatchedParentUnmanaged(win), this._parentTag);
        } else if (!needed && watched) {
            this._watchedParents.delete(win);
            try {
                win.disconnectObject(this._parentTag);
            } catch {
                // Window already disposed.
            }
        }
    }

    _onWatchedParentUnmanaged(win) {
        this._watchedParents.delete(win);
        if (this._lastParent === win)
            this._lastParent = null;
        if (this._parentRefCount.delete(win)) {
            for (const entry of this._managed.values()) {
                if (entry.parent !== win)
                    continue;
                entry.parent = null;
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
                recenterUntil: GLib.get_monotonic_time() + RECENTER_WINDOW_MS * 1000,
                recentered: false,
                userGrabbed: false,
            };
            this._managed.set(win, entry);
            win._hsx2LogicalParent = parent;
            this._retainParent(parent);

            win.connectObject(
                'unmanaged', () => {
                    const current = this._managed.get(win);
                    if (current)
                        this._release(win, current, {restoreAbove: false});
                },
                'size-changed', () => this._onPickerSizeChanged(entry),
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
                win.change_workspace(parentWs);
        }

        this._setAbove(win, true);

        if (center) {
            entry.recenterUntil = GLib.get_monotonic_time() + RECENTER_WINDOW_MS * 1000;
            this._centerPicker(entry);
        }
    }

    _release(win, entry, {restoreAbove}) {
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

    _onGrabBegin(win) {
        const entry = this._managed.get(win);
        if (entry)
            entry.userGrabbed = true;
    }

    _onPickerSizeChanged(entry) {
        if (entry.userGrabbed || entry.recentered)
            return;
        if (GLib.get_monotonic_time() > entry.recenterUntil)
            return;
        entry.recentered = true;
        this._centerPicker(entry);
    }

    _centerPicker(entry) {
        const {picker, parent} = entry;
        const dialogRect = picker.get_frame_rect?.();
        if (!dialogRect || dialogRect.width <= 0 || dialogRect.height <= 0)
            return;

        const monitor = parent
            ? parent.get_monitor()
            : global.display.get_current_monitor();
        const nMonitors = global.display?.get_n_monitors?.() ?? 0;
        if (monitor < 0 || monitor >= nMonitors)
            return;
        const ws = parent?.get_workspace?.() ?? picker.get_workspace?.();
        const workArea = ws?.get_work_area_for_monitor?.(monitor) ??
            Main.layoutManager.getWorkAreaForMonitor(monitor);
        if (!workArea)
            return;

        const targetRect = parent ? parent.get_frame_rect?.() : workArea;
        const {x, y} = computeCenteredPosition(dialogRect, targetRect, workArea);
        if (x !== dialogRect.x || y !== dialogRect.y)
            picker.move_frame(true, x, y);
    }

    _onFocusChanged() {
        const prev = this._prevFocus;
        const next = global.display.focus_window;
        this._prevFocus = next;

        if (isEligibleLogicalParent(next))
            this._setLastParent(next);

        if (this._managed.size === 0)
            return;

        for (const entry of this._managed.values()) {
            const {above, activate} = resolveOrphanFocusAction(entry, prev, next);
            this._setAbove(entry.picker, above);
            if (activate) {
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
