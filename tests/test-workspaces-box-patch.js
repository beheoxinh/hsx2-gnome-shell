// lib/workspacesBoxLayout.js against a fake overview: who wraps first and who
// lets go first must not matter.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const PATH = 'lib/workspacesBoxLayout.js';
const APP_GRID = 2;

function readText(path) {
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    return new TextDecoder().decode(bytes);
}

/** A fresh instance of the library, its shell imports replaced by fakes. */
function world() {
    const body = readText(PATH).replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const names = ['addWorkspacesBoxPatch', 'overridePrimaryWorkspaceVisible',
        'hasWorkspacesBoxPatch'].filter(n => body.includes(`function ${n}(`));

    class Display {
        _primaryVisible = true;

        setPrimaryWorkspaceVisible(shown) {
            this._primaryVisible = shown;
        }
    }
    const display = new Display();
    let notify = null;
    const adjustment = {
        value: 0,
        connect: (_signal, fn) => ((notify = fn), 1),
        disconnect: () => (notify = null),
    };
    const stockBox = () => ({
        height: 300,
        get_width: () => 100,
        set_size(_width, height) {
            this.height = height;
        },
    });
    const layoutManager = {_computeWorkspacesBoxForState: stockBox};
    const Main = {overview: {_overview: {_controls: {
        layout_manager: layoutManager,
        _workspacesDisplay: display,
        _stateAdjustment: adjustment,
    }}}};
    const lib = new Function('Main', 'ControlsState', 'isShellClosing',
        `${body}\nreturn {${names.join()}};`)(Main, {APP_GRID}, () => false);

    return {
        lib, display, layoutManager, stockBox,
        stock: Display.prototype.setPrimaryWorkspaceVisible,
        move(value) {
            adjustment.value = value;
            notify?.();
        },
    };
}

// the dock's version: like the shell's, and it says it ran
function dockVersion(shown) {
    this.dockSaw = shown;
    this._primaryVisible = shown;
}

/** every order of the two attaching and releasing */
function orders() {
    const found = [];
    const walk = (done, left) => {
        if (left.length === 0)
            found.push(done);
        for (const step of left) {
            const needs = {'dock off': 'dock on', 'patch off': 'patch on'}[step];
            if (!needs || done.includes(needs))
                walk([...done, step], left.filter(s => s !== step));
        }
    };
    walk([], ['dock on', 'dock off', 'patch on', 'patch off']);
    return found;
}

function play(w, steps, check) {
    let releaseDock = null;
    let releasePatch = null;
    for (const step of steps) {
        if (step === 'dock on')
            releaseDock = w.lib.overridePrimaryWorkspaceVisible(dockVersion);
        else if (step === 'dock off')
            releaseDock();
        else if (step === 'patch on')
            releasePatch = w.lib.addWorkspacesBoxPatch({appGridHeight: 0});
        else
            releasePatch();
        check(step, {dock: steps.indexOf('dock on') <= steps.indexOf(step) &&
            steps.indexOf(step) < steps.indexOf('dock off')});
    }
}

export function run({assert, assertEqual}) {
    return [
        [
            'every order of dock and patch, over repeated cycles, ends at the shell functions',
            () => {
                const all = orders();
                assertEqual(all.length, 6, 'orders');
                for (const first of all) {
                    for (const second of all) {
                        const w = world();
                        for (const steps of [first, second, first]) {
                            play(w, steps, (step, {dock}) => {
                                delete w.display.dockSaw;
                                w.display.setPrimaryWorkspaceVisible(false);
                                w.display.setPrimaryWorkspaceVisible(true);
                                assert(w.display._primaryVisible, `${steps} at ${step}: not shown`);
                                assertEqual(w.display.dockSaw !== undefined, dock,
                                    `${steps} at ${step}: whose version runs`);
                            });
                            assert(w.display.setPrimaryWorkspaceVisible === w.stock &&
                                w.layoutManager._computeWorkspacesBoxForState === w.stockBox &&
                                !w.lib.hasWorkspacesBoxPatch(), `${steps}: left patched`);
                        }
                    }
                }
            },
        ],
        [
            'a zero app grid height hides the primary workspace, with the dock or without',
            () => {
                for (const dock of [false, true]) {
                    const w = world();
                    if (dock)
                        w.lib.overridePrimaryWorkspaceVisible(dockVersion);
                    const release = w.lib.addWorkspacesBoxPatch({appGridHeight: 0});
                    w.move(APP_GRID);
                    assert(!w.display._primaryVisible, 'hidden in the app grid');
                    w.display.setPrimaryWorkspaceVisible(true);   // the search was cleared
                    assert(!w.display._primaryVisible, 'still hidden');
                    release();
                    assert(w.display._primaryVisible, 'shown again without the patch');
                }
            },
        ],
        [
            'a wrapper put back by someone else after the release does not call itself',
            () => {
                const w = world();
                for (let cycle = 0; cycle < 3; cycle++) {
                    const release = w.lib.addWorkspacesBoxPatch({appGridHeight: 0});
                    const saved = w.display.setPrimaryWorkspaceVisible;
                    w.display.setPrimaryWorkspaceVisible = shown => saved.call(w.display, shown);
                    release();
                    w.display.setPrimaryWorkspaceVisible = saved;   // out of order
                    w.display.setPrimaryWorkspaceVisible(false);
                    w.display.setPrimaryWorkspaceVisible(true);
                    assert(w.display._primaryVisible, `cycle ${cycle}`);
                }
            },
        ],
        [
            'only the shared patch writes the two shell functions',
            () => {
                const writers = [];
                const walk = dir => {
                    const list = Gio.File.new_for_path(dir).enumerate_children(
                        'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
                    for (let info = list.next_file(null); info; info = list.next_file(null)) {
                        const path = GLib.build_filenamev([dir, info.get_name()]);
                        if (info.get_file_type() === Gio.FileType.DIRECTORY)
                            walk(path);
                        else if (path.endsWith('.js') && /\.(setPrimaryWorkspaceVisible|_computeWorkspacesBoxForState)\s*=[^=]/
                            .test(readText(path)))
                            writers.push(path);
                    }
                };
                walk('modules');
                walk('lib');
                assertEqual(writers.sort().join(', '), PATH, 'add to the shared patch instead');
            },
        ],
    ];
}
