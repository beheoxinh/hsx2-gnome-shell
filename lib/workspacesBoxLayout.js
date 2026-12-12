/**
 * Shared patch for ControlsManagerLayout._computeWorkspacesBoxForState.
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
let origSetPrimaryVisible = null;
let patchedDisplay = null;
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

function syncPrimaryWorkspaceVisible() {
    if (!patchedDisplay || !origSetPrimaryVisible || isShellClosing())
        return;
    origSetPrimaryVisible.call(
        patchedDisplay,
        desiredPrimaryVisible && !shouldHidePrimaryWorkspace()
    );
}

function install() {
    if (original)
        return;
    const ctrl = controls();
    const controlsLayout = ctrl?.layout_manager ?? null;
    if (!controlsLayout)
        return;

    original = controlsLayout._computeWorkspacesBoxForState;

    controlsLayout._computeWorkspacesBoxForState = (state, box, searchHeight, ...args) => {
        const inAppGrid = state === ControlsState.APP_GRID;

        if (inAppGrid) {
            for (const rec of records) {
                if (rec.searchEntryVisible === false)
                    searchHeight = EXTRA_SPACING_WITHOUT_SEARCH;
            }
        }

        const result = original.call(controlsLayout, state, box, searchHeight, ...args);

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

    const display = ctrl._workspacesDisplay;
    const adj = ctrl._stateAdjustment;
    if (display && typeof display.setPrimaryWorkspaceVisible === 'function' && adj) {
        patchedDisplay = display;
        origSetPrimaryVisible = display.setPrimaryWorkspaceVisible;
        desiredPrimaryVisible = display._primaryVisible ?? true;
        // Intercept ControlsManager._onSearchChanged() so clearing search while
        // still in APP_GRID does not unhide the zero-height primary workspace.
        display.setPrimaryWorkspaceVisible = visible => {
            desiredPrimaryVisible = visible;
            origSetPrimaryVisible.call(
                display,
                visible && !shouldHidePrimaryWorkspace()
            );
        };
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

    if (patchedDisplay && origSetPrimaryVisible) {
        const display = patchedDisplay;
        const orig = origSetPrimaryVisible;
        const restoreVisible = desiredPrimaryVisible;
        display.setPrimaryWorkspaceVisible = orig;
        patchedDisplay = null;
        origSetPrimaryVisible = null;
        desiredPrimaryVisible = true;
        if (!isShellClosing())
            orig.call(display, restoreVisible);
    }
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

/** Re-evaluate primary workspace visibility after mutating a registered record. */
export function syncWorkspacesBoxPatch() {
    syncPrimaryWorkspaceVisible();
}

/** True while the shell function is patched. Used by the suite self-checks. */
export function hasWorkspacesBoxPatch() {
    return original !== null;
}
