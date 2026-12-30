// Tests for the "Move to Workspace" items of the taskbar icon context menu.
// Runs headlessly under plain `gjs -m tests/run.js`.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {
    movableWindows,
    planWorkspaceMoves,
} from '../modules/alienware-dash-to-panel@hsx2coder/taskbarMenuLogic.js';

// Three workspaces in a column: w0, w1, w2.
const spaces = [{n: 0}, {n: 1}, {n: 2}];
const neighborOf = (ws, direction) => {
    const step = {UP: -1, DOWN: 1}[direction] ?? 0;
    return spaces[ws.n + step] ?? ws;
};
const win = (workspace, {sticky = false, attached = false} = {}) => ({
    get_workspace: () => spaces[workspace] ?? null,
    is_on_all_workspaces: () => sticky,
    is_attached_dialog: () => attached,
});
const summary = plan => plan.map(e =>
    `${e.direction}:${e.moves.map(m => m.target.n).join('/')}:${e.choose ? 'pick' : 'plain'}`).join(' ');

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

export function run({assert, assertEqual}) {
    return [
        ['one window: a plain item for each direction that has a workspace', () => {
            assertEqual(summary(planWorkspaceMoves([win(0)], neighborOf)), 'DOWN:1:plain', 'first');
            assertEqual(summary(planWorkspaceMoves([win(1)], neighborOf)), 'UP:0:plain DOWN:2:plain', 'middle');
            assertEqual(summary(planWorkspaceMoves([win(2)], neighborOf)), 'UP:1:plain', 'last');
        }],
        ['several windows: the user picks, each moves from its own workspace', () => {
            assertEqual(summary(planWorkspaceMoves([win(1), win(1)], neighborOf)),
                'UP:0/0:pick DOWN:2/2:pick', 'same workspace');
            assertEqual(summary(planWorkspaceMoves([win(0), win(2)], neighborOf)),
                'UP:1:pick DOWN:1:pick', 'a window with no neighbour is left out of that direction');
        }],
        ['windows on all workspaces, attached dialogs and unmanaged ones never move', () => {
            const normal = win(1);
            const list = [win(1, {sticky: true}), win(1, {attached: true}), win(-1), normal];
            assertEqual(movableWindows(list).length, 1, 'one movable');
            assert(movableWindows(list)[0] === normal, 'the normal one');
            assertEqual(summary(planWorkspaceMoves(list, neighborOf)),
                'UP:0:plain DOWN:2:plain', 'plain, not a list');
        }],
        ['no items for a closed app or a single workspace', () => {
            assertEqual(planWorkspaceMoves([], neighborOf).length, 0, 'no windows');
            assertEqual(planWorkspaceMoves(null, neighborOf).length, 0, 'null');
            assertEqual(planWorkspaceMoves([win(0)], ws => ws).length, 0, 'no neighbour');
        }],
        ['taskbar menu fills its move section on every open', () => {
            const src = readText('modules/alienware-dash-to-panel@hsx2coder/appIcons.js');
            for (const label of ['Up', 'Down', 'Left', 'Right'])
                assert(src.includes(`_('Move to Workspace ${label}')`), `literal label ${label}`);
            assert(src.includes('this.addMenuItem(this._moveSection)'), 'section added in constructor');
            assert(src.includes('this._moveSection.removeAll()'), 'emptied before filling');
            const open = src.slice(src.indexOf('  updateQuitItems() {'));
            assert(open.slice(0, 200).includes('this._updateMoveWorkspaceItems()'), 'refreshed by updateQuitItems');
            assert(src.includes("import Meta from 'gi://Meta'"), 'Meta imported');
        }],
    ];
}
