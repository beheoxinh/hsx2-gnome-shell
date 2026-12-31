/**
 * The only writer of two shell functions that several parts of the suite change:
 * ControlsManagerLayout._computeWorkspacesBoxForState and
 * WorkspacesDisplay.setPrimaryWorkspaceVisible.
 *
 * Two different features adjust the workspace box while the overview is open:
 * the search entry (owned by the top bar module) and the "workspaces in app
 * grid" height (owned by the customizer). Before the suite was split by domain
 * both lived in one class and shared a single patch. After the split each would
 * save and restore the same shell function independently, and whichever module
 * unregistered last would restore the *other* module's wrapper and leak it.
 *
 * This module therefore owns the patch. Callers register one patch record and
 * keep mutating its fields; the shell function is restored once the last record
 * is unregistered, in any order.
 *
 * setPrimaryWorkspaceVisible has a second user, the dock. When both saved and
 * restored it on their own, a restore out of order put a released wrapper back,
 * the next save took it for the shell's function, and it called itself until
 * "too much recursion". So the dock hands its version to this module
 * (overridePrimaryWorkspaceVisible) instead of assigning it.
 *
 * Recognised record fields (all optional):
 *   searchEntryVisible - when false, ask the layout for extra top spacing
 *   appGridHeight      - when set, force the box height while in the app grid
 */

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';

import {isShellClosing} from './shellClosing.js';

const EXTRA_SPACING_WITHOUT_SEARCH = 40;
// When appGridHeight is 0, WorkspacesView still queries the APP_GRID target box
// on every frame of the 0 -> APP_GRID transition via _getInitialBoxes() /
// _getFirstFitAllWorkspaceBox(), where a 0px height causes 0/0 = NaN allocations
// inside WorkspaceLayout and Shell.WorkspaceBackground (-2147483648 x 0).
// Keep the computed box height >= MIN_APP_GRID_HEIGHT (2px, strictly positive
// after rounding at any scale) AND hide the primary WorkspacesView once the
// transition nears APP_GRID so nothing is drawn in App Grid.
const MIN_APP_GRID_HEIGHT = 2;
const APP_GRID_HIDE_THRESHOLD = ControlsState.APP_GRID - 0.05;

const records = new Set();
let original = null;
let primaryPatch = null;    // while setPrimaryWorkspaceVisible is patched
let primaryOverride = null; // {replacement}, the dock's version
let stateAdj = null;
let stateAdjId = 0;
let desiredPrimaryVisible = true;

function controls() {
    return Main.overview?._overview?._controls ?? null;
}

function layout() {
    return controls()?.layout_manager ?? null;
}

function hasZeroAppGridHeight() {
    for (const rec of records) {
        if (rec.appGridHeight !== undefined && rec.appGridHeight <= 0)
            return true;
    }
    return false;
}

function shouldHidePrimaryWorkspace() {
    if (!hasZeroAppGridHeight() || !stateAdj)
        return false;
    return stateAdj.value >= APP_GRID_HIDE_THRESHOLD;
}

// `shown` as last asked for, minus the zero-height case
function forwardPrimary(display, stock, shown) {
    (primaryOverride?.replacement ?? stock).call(display, shown && !shouldHidePrimaryWorkspace());
}

function syncPrimaryWorkspaceVisible() {
    if (!primaryPatch || isShellClosing())
        return;
    forwardPrimary(primaryPatch.display, primaryPatch.stock, desiredPrimaryVisible);
}

function patchPrimaryVisible() {
    if (primaryPatch)
        return true;
    const display = controls()?._workspacesDisplay;
    if (typeof display?.setPrimaryWorkspaceVisible !== 'function')
        return false;
    const stock = display.setPrimaryWorkspaceVisible;
    const patch = {display, stock, wrapper: null, active: true};
    // reads only what it captured: put back by someone else after the release,
    // it is a plain pass-through to the function it replaced
    patch.wrapper = shown => {
        if (!patch.active) {
            stock.call(display, shown);
            return;
        }
        desiredPrimaryVisible = shown;
        forwardPrimary(display, stock, shown);
    };
    desiredPrimaryVisible = display._primaryVisible ?? true;
    display.setPrimaryWorkspaceVisible = patch.wrapper;
    primaryPatch = patch;
    return true;
}

// once neither a record nor the dock needs it
function unpatchPrimaryVisible() {
    if (!primaryPatch || records.size > 0 || primaryOverride)
        return;
    const {display, stock, wrapper} = primaryPatch;
    const shown = desiredPrimaryVisible;
    primaryPatch.active = false;
    primaryPatch = null;
    desiredPrimaryVisible = true;
    if (display.setPrimaryWorkspaceVisible === wrapper) {
        display.setPrimaryWorkspaceVisible = stock;
        if (!isShellClosing())
            stock.call(display, shown && !shouldHidePrimaryWorkspace());
    }
}

function install() {
    if (original)
        return;
    const ctrl = controls();
    const controlsLayout = ctrl?.layout_manager ?? null;
    if (!controlsLayout)
        return;

    const stockBox = controlsLayout._computeWorkspacesBoxForState;
    original = stockBox;

    controlsLayout._computeWorkspacesBoxForState = (state, box, searchHeight, ...args) => {
        const inAppGrid = state === ControlsState.APP_GRID;

        if (inAppGrid) {
            for (const rec of records) {
                if (rec.searchEntryVisible === false)
                    searchHeight = EXTRA_SPACING_WITHOUT_SEARCH;
            }
        }

        const result = stockBox.call(controlsLayout, state, box, searchHeight, ...args);

        if (inAppGrid) {
            for (const rec of records) {
                if (rec.appGridHeight !== undefined) {
                    const safeHeight = rec.appGridHeight <= 0
                        ? MIN_APP_GRID_HEIGHT : rec.appGridHeight;
                    result.set_size(result.get_width(), safeHeight);
                }
            }
        }

        return result;
    };

    // Intercepts ControlsManager._onSearchChanged() too, so that clearing the
    // search while in APP_GRID does not unhide the zero-height workspace.
    const adj = ctrl._stateAdjustment;
    if (adj && patchPrimaryVisible()) {
        stateAdj = adj;
        stateAdjId = adj.connect('notify::value', () => syncPrimaryWorkspaceVisible());
    }
}

function uninstall() {
    if (records.size > 0 || !original)
        return;
    const controlsLayout = layout();
    if (controlsLayout)
        controlsLayout._computeWorkspacesBoxForState = original;
    original = null;

    if (stateAdj && stateAdjId)
        stateAdj.disconnect(stateAdjId);
    stateAdj = null;
    stateAdjId = 0;

    // nothing hides it any more: show what was last asked for
    if (primaryOverride)
        syncPrimaryWorkspaceVisible();
    unpatchPrimaryVisible();
}

/**
 * @param {{searchEntryVisible?: boolean, appGridHeight?: number}} record
 * @returns {() => void} unsubscribe
 */
export function addWorkspacesBoxPatch(record) {
    records.add(record);
    install();
    syncPrimaryWorkspaceVisible();
    return () => {
        records.delete(record);
        uninstall();
        syncPrimaryWorkspaceVisible();
    };
}

/**
 * Use `replacement` in place of the shell's setPrimaryWorkspaceVisible (the dock,
 * for a panel on another primary monitor). The zero-height case still applies.
 *
 * @param {(shown: boolean) => void} replacement called with `this` = the display
 * @returns {() => void} release
 */
export function overridePrimaryWorkspaceVisible(replacement) {
    if (!patchPrimaryVisible())
        return () => {};
    const override = {replacement};
    primaryOverride = override;
    return () => {
        if (primaryOverride !== override)
            return;
        primaryOverride = null;
        unpatchPrimaryVisible();
    };
}

/** Re-evaluate primary workspace visibility after mutating a registered record. */
export function syncWorkspacesBoxPatch() {
    syncPrimaryWorkspaceVisible();
}

/** True while the shell function is patched. Used by the suite self-checks. */
export function hasWorkspacesBoxPatch() {
    return original !== null;
}
