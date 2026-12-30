// Pure window-identity, geometry, coupled-drag, and focus-transition policy
// for the custom xdg-desktop-portal file/folder picker (no GI / GNOME Shell
// imports so every rule is directly unit-testable in headless GJS).

export const PORTAL_PICKER_ID = 'org.freedesktop.impl.portal.desktop.hsx2';
export const PORTAL_PICKER_DESKTOP = `${PORTAL_PICKER_ID}.desktop`;
export const CALLER_STATE_FILENAME = 'hsx2-portal-caller.json';
export const DRAG_UNMAXIMIZE_THRESHOLD_PX = 32;
const DEFAULT_CALLER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Matches Meta.WindowType values we never want to adopt as a logical parent
// (DESKTOP = 1, DOCK = 2, SPLASHSCREEN = 6, OVERRIDE_OTHER = 15).
const INELIGIBLE_WINDOW_TYPES = new Set([1, 2, 6, 15]);

/**
 * True when `win` belongs to our custom xdg-desktop-portal picker process.
 * Works from frame 0 because the picker sets both WM_CLASS and
 * _GTK_APPLICATION_ID before realizing its window.
 */
export function isPortalPickerWindow(win) {
    if (!win)
        return false;
    return (
        win.get_wm_class?.() === PORTAL_PICKER_ID ||
        win.get_wm_class_instance?.() === PORTAL_PICKER_ID ||
        win.get_gtk_application_id?.() === PORTAL_PICKER_ID
    );
}

/** True when `app` (Shell.App) is the portal picker's synthetic desktop entry. */
export function isPortalPickerApp(app) {
    return app?.get_id?.() === PORTAL_PICKER_DESKTOP;
}

/**
 * True when `win` is our portal picker AND the calling app did not supply a
 * Wayland/X11 parent handle (`parent=none`), so Mutter created it as a
 * standalone top-level window.
 */
export function isOrphanPortalPicker(win) {
    return isPortalPickerWindow(win) && !win.get_transient_for?.();
}

/**
 * Resolve the nearest non-picker parent window for `win`, walking both real
 * Mutter `transient_for` links and the `_hsx2LogicalParent` link assigned by
 * PortalWindowManager for `parent=none` dialogs.
 */
export function effectiveParentWindow(win) {
    let cur = win;
    for (let depth = 0; cur && depth < 8; depth++) {
        const next = cur.get_transient_for?.() || cur._hsx2LogicalParent || null;
        if (!next || next === cur || next === win)
            return null;
        if (!isPortalPickerWindow(next))
            return next;
        cur = next;
    }
    return null;
}

/**
 * True when `win` is a normal/dialog user window suitable to act as the
 * logical parent of an orphan (`parent=none`) portal picker.
 */
export function isEligibleLogicalParent(win) {
    if (!win)
        return false;
    if (isPortalPickerWindow(win))
        return false;
    if (win.customJS_ding)
        return false;
    if (win.minimized)
        return false;
    if (win.is_override_redirect?.())
        return false;
    if (typeof win.window_type === 'number' && INELIGIBLE_WINDOW_TYPES.has(win.window_type))
        return false;
    if (win.skip_taskbar && !win.get_transient_for?.())
        return false;
    return true;
}

/**
 * Classify Mutter Meta.GrabOp bitmasks into move vs resize operations across
 * pointer, keyboard, and unconstrained (Super+drag) variants.
 *
 * @param {object} OP - Meta.GrabOp
 * @returns {{isMove: (op: number) => boolean, isResize: (op: number) => boolean}}
 */
export function portalGrabOpKinds(OP) {
    const edges = (OP.RESIZING_W | OP.RESIZING_E | OP.RESIZING_N | OP.RESIZING_S) & ~OP.MOVING;
    const keyboard = OP.KEYBOARD_MOVING & ~OP.MOVING;
    const unconstrained = OP.MOVING_UNCONSTRAINED & ~OP.MOVING;
    const isResize = op =>
        (op & edges) !== 0 || (op & ~unconstrained) === OP.KEYBOARD_RESIZING_UNKNOWN;
    const isMove = op =>
        !isResize(op) && (op & ~(keyboard | unconstrained)) === OP.MOVING;
    return {isMove, isResize};
}

/**
 * Center `dialogRect` over `targetRect` and clamp the resulting top-left
 * coordinate inside `workArea` so neither header nor action bar is clipped
 * off-screen or tucked under panels.
 *
 * @param {{width: number, height: number}} dialogRect
 * @param {{x: number, y: number, width: number, height: number}|null} targetRect
 * @param {{x: number, y: number, width: number, height: number}} workArea
 * @returns {{x: number, y: number}}
 */
export function computeCenteredPosition(dialogRect, targetRect, workArea) {
    const ref = targetRect && targetRect.width > 0 && targetRect.height > 0
        ? targetRect
        : workArea;
    const rawX = Math.round(ref.x + (ref.width - dialogRect.width) / 2);
    const rawY = Math.round(ref.y + (ref.height - dialogRect.height) / 2);

    const maxX = Math.max(workArea.x, workArea.x + workArea.width - dialogRect.width);
    const maxY = Math.max(workArea.y, workArea.y + workArea.height - dialogRect.height);

    return {
        x: Math.min(Math.max(rawX, workArea.x), maxX),
        y: Math.min(Math.max(rawY, workArea.y), maxY),
    };
}

/** Compute rigid offset of `dialogRect` relative to `parentRect`. */
export function computeAttachedOffset(dialogRect, parentRect) {
    return {
        x: Math.round(dialogRect.x - parentRect.x),
        y: Math.round(dialogRect.y - parentRect.y),
    };
}

/** Compute the centered offset for `dialogRect` inside a parent of `parentSize`. */
export function computeCenteredOffset(dialogRect, parentSize) {
    return {
        x: Math.round((parentSize.width - dialogRect.width) / 2),
        y: Math.round((parentSize.height - dialogRect.height) / 2),
    };
}

/** Desired parent top-left when `pickerRect` is dragged while locked by `offset`. */
export function computeParentTargetForPickerMove(pickerRect, offset) {
    return {
        x: Math.round(pickerRect.x - offset.x),
        y: Math.round(pickerRect.y - offset.y),
    };
}

/** Exact picker top-left locked to `parentRect` using `offset`. */
export function computeLockedPickerPosition(parentRect, offset) {
    return {
        x: Math.round(parentRect.x + offset.x),
        y: Math.round(parentRect.y + offset.y),
    };
}

/** True once a drag of a picker attached to a maximized parent exceeds threshold. */
export function shouldUnmaximizeParentOnDrag(
    startPickerRect,
    curPickerRect,
    threshold = DRAG_UNMAXIMIZE_THRESHOLD_PX,
) {
    const dx = curPickerRect.x - startPickerRect.x;
    const dy = curPickerRect.y - startPickerRect.y;
    return Math.hypot(dx, dy) >= threshold;
}

/**
 * Decide how an orphan portal picker should react to a focus-window change so
 * it behaves like an attached modal dialog without getting stuck over other
 * apps.
 *
 * @param {{picker: object, parent: object|null}} entry
 * @param {object|null} prevFocus - focus window right before this change
 * @param {object|null} nextFocus - new focus window
 * @param {{attached?: boolean}} [opts]
 * @returns {{above: boolean, activate: boolean, raiseParent: boolean}}
 */
export function resolveOrphanFocusAction(entry, prevFocus, nextFocus, {attached = true} = {}) {
    const {picker, parent} = entry;

    // Without a logical parent (e.g. opened on an empty workspace), keep the
    // picker above other windows so it can never vanish behind a maximized app
    // while hidden from the taskbar and Alt-Tab.
    if (!parent)
        return {above: true, activate: false, raiseParent: false};

    // Focusing the picker itself keeps it above its parent and lifts the parent
    // directly beneath it so no unrelated window is sandwiched between them.
    if (nextFocus === picker)
        return {above: true, activate: false, raiseParent: attached};

    // Focus landed on the calling app:
    // - When attached modal mode is active, immediately refocus the picker
    //   just like clicking the dimmed parent behind a native attached modal.
    // - When detached, only steal focus if returning from a different app.
    if (nextFocus === parent) {
        const fromOtherApp = prevFocus !== picker && prevFocus !== parent;
        return {
            above: true,
            activate: attached || fromOtherApp,
            raiseParent: false,
        };
    }

    // User switched to a completely different window: drop always-on-top so
    // the picker does not obscure unrelated apps.
    if (nextFocus)
        return {above: false, activate: false, raiseParent: false};

    // Transient null focus (during window close/switch): keep current above.
    return {above: true, activate: false, raiseParent: false};
}

/**
 * Parse the runtime JSON written by PortalWindowManager identifying the last
 * focused user app so unsandboxed (`app_id=""`) portal requests can display
 * which app requested the file/folder dialog.
 *
 * @param {string} raw
 * @param {number} nowMs
 * @param {number} [maxAgeMs]
 * @param {string|null} [currentBootId]
 * @returns {{desktopId: string, name: string}|null}
 */
export function parseCallerState(raw, nowMs = Date.now(), maxAgeMs = DEFAULT_CALLER_MAX_AGE_MS, currentBootId = null) {
    if (typeof raw !== 'string' || !raw.trim())
        return null;
    let data;
    try {
        data = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!data || typeof data !== 'object')
        return null;
    const desktopId = typeof data.desktopId === 'string' ? data.desktopId.trim() : '';
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    const ts = typeof data.ts === 'number' ? data.ts : 0;
    const bootId = typeof data.bootId === 'string' ? data.bootId.trim() : '';
    if (!desktopId && !name)
        return null;
    if (desktopId === PORTAL_PICKER_DESKTOP || desktopId === PORTAL_PICKER_ID)
        return null;
    if (currentBootId && bootId && bootId !== currentBootId)
        return null;
    if (!ts || nowMs - ts > maxAgeMs || ts - nowMs > 60_000)
        return null;
    return {desktopId, name};
}
