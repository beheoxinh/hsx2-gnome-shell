// Tests for the "Move to Workspace" items of the taskbar icon context menu.
// Runs headlessly under plain `gjs -m tests/run.js`.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {
    canOfferWorkspaceMove,
    pickMoveWindow,
    workspaceMoveDirections,
} from '../modules/alienware-dash-to-panel@hsx2coder/taskbarMenuLogic.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

export function run({assert, assertEqual}) {
    const a = {id: 'a'};
    const b = {id: 'b'};
    const c = {id: 'c'};

    return [
        ['pickMoveWindow: an ungrouped icon moves its own window', () => {
            assertEqual(pickMoveWindow(a, [b, c], b), a, 'own window wins');
        }],
        ['pickMoveWindow: a grouped icon moves the focused window of the app', () => {
            assertEqual(pickMoveWindow(null, [a, b, c], c), c, 'focused');
        }],
        ['pickMoveWindow: focus outside the app falls back to the most recent', () => {
            assertEqual(pickMoveWindow(null, [a, b], c), a, 'first of list');
            assertEqual(pickMoveWindow(null, [a, b], null), a, 'no focus');
        }],
        ['pickMoveWindow: nothing to move for a closed app', () => {
            assertEqual(pickMoveWindow(null, [], a), null, 'empty');
            assertEqual(pickMoveWindow(null, null, a), null, 'null list');
            assertEqual(pickMoveWindow(null, undefined, null), null, 'undefined list');
        }],
        ['workspaceMoveDirections follows the workspace layout', () => {
            assertEqual(workspaceMoveDirections(true).join(), 'UP,DOWN', 'vertical');
            assertEqual(workspaceMoveDirections(false).join(), 'LEFT,RIGHT', 'horizontal');
        }],
        ['canOfferWorkspaceMove: only for one window on one workspace', () => {
            assert(canOfferWorkspaceMove(true, false, true), 'normal window');
            assert(!canOfferWorkspaceMove(true, true, true), 'sticky window');
            assert(!canOfferWorkspaceMove(true, false, false), 'no window');
            assert(!canOfferWorkspaceMove(false, false, true), 'session without workspaces');
        }],
        ['taskbar menu creates the items once and refreshes them per open', () => {
            const src = readText('modules/alienware-dash-to-panel@hsx2coder/appIcons.js');
            for (const label of ['Up', 'Down', 'Left', 'Right'])
                assert(src.includes(`_('Move to Workspace ${label}')`), `literal label ${label}`);
            assert(src.includes('this._moveWorkspaceItems = this._createMoveWorkspaceItems()'), 'built in constructor');
            const open = src.slice(src.indexOf('  updateQuitItems() {'));
            assert(open.slice(0, 200).includes('this._updateMoveWorkspaceItems()'), 'refreshed by updateQuitItems');
            assert(src.includes("import Meta from 'gi://Meta'"), 'Meta imported');
        }],
    ];
}
