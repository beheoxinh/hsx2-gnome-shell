// Pure helpers for the taskbar icon context menu ("Move to Workspace ...").
// Must remain pure JS with zero gi:// or resource:// imports so headless
// GJS unit tests run without a compositor.

/**
 * The window the "Move to Workspace" items act on, as the title bar menu of
 * one window would. An ungrouped icon stands for exactly one window. A
 * grouped icon stands for several: take the focused one if it belongs to the
 * app, else the first of the list (Shell lists an app's windows most recently
 * used first).
 *
 * @param {object|null} ownWindow window of an ungrouped icon, else null
 * @param {object[]} windows candidate windows of a grouped icon
 * @param {object|null} focusWindow currently focused window
 * @returns {object|null}
 */
export function pickMoveWindow(ownWindow, windows, focusWindow) {
    if (ownWindow)
        return ownWindow;
    if (!windows?.length)
        return null;
    if (focusWindow && windows.includes(focusWindow))
        return focusWindow;
    return windows[0];
}

/**
 * Directions of the two items, in menu order, for the workspace layout
 * (vertical: Up/Down, horizontal: Left/Right), the same as the title bar menu.
 *
 * @param {boolean} vertical
 * @returns {['UP', 'DOWN'] | ['LEFT', 'RIGHT']}
 */
export function workspaceMoveDirections(vertical) {
    return vertical ? ['UP', 'DOWN'] : ['LEFT', 'RIGHT'];
}

/**
 * Whether the items are offered for a window at all: the session has
 * workspaces and the window sits on one workspace (a window on every
 * workspace has nowhere to move to).
 *
 * @param {boolean} hasWorkspaces
 * @param {boolean} isSticky window is on all workspaces
 * @param {boolean} hasWindow
 * @returns {boolean}
 */
export function canOfferWorkspaceMove(hasWorkspaces, isSticky, hasWindow) {
    return Boolean(hasWorkspaces && hasWindow && !isSticky);
}
