// Pure helpers for the taskbar icon context menu ("Move to Workspace ...").
// Must remain pure JS with zero gi:// or resource:// imports so headless
// GJS unit tests run without a compositor.

export const MOVE_DIRECTIONS = Object.freeze(['UP', 'DOWN', 'LEFT', 'RIGHT']);

/**
 * Windows that can be sent to another workspace. A window on every workspace
 * (also every window on a secondary monitor with workspaces on the primary
 * only) has nowhere to go; an attached dialog follows its parent.
 *
 * @param {object[]} windows Meta.Window like objects
 * @returns {object[]}
 */
export function movableWindows(windows) {
    return (windows ?? []).filter(w =>
        !w.is_on_all_workspaces() && !w.is_attached_dialog() && w.get_workspace());
}

/**
 * The items to offer, one per direction that has a neighbour workspace, as the
 * title bar menu does. `choose` is set when the icon stands for several
 * windows, so the user has to pick which of `moves` to make.
 *
 * @param {object[]} windows windows of the icon, most recently used first
 * @param {(workspace: object, direction: string) => object|null} neighborOf
 * @returns {{direction: string, choose: boolean, moves: {window: object, target: object}[]}[]}
 */
export function planWorkspaceMoves(windows, neighborOf) {
    const movable = movableWindows(windows);
    const choose = movable.length > 1;

    return MOVE_DIRECTIONS.map(direction => ({
        direction,
        choose,
        moves: movable.flatMap(window => {
            const from = window.get_workspace();
            const target = neighborOf(from, direction);
            return target && target !== from ? [{window, target}] : [];
        }),
    })).filter(entry => entry.moves.length > 0);
}
