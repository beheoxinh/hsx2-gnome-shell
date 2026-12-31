// In-process unit tests of async ordering; all actor/readback/timer dependencies are fakes.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function fixture() {
    const path = `${GLib.get_current_dir()}/modules/alienware-advanced-alt-tab@hsx2coder/src/windowFx/focusGlow.js`;
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    const source = new TextDecoder().decode(bytes);
    const pending = [];
    const measureCorners = () => new Promise(resolve => pending.push(resolve));
    const FocusGlow = new Function('measureCorners', 'windowsAreSquare', 'atRest', 'USUAL_RADII', 'GLib',
        `${source.slice(source.indexOf('export class FocusGlow')).replace('export class', 'class')}\nreturn FocusGlow;`
    )(measureCorners, () => false, () => true, [12, 12], {source_remove() {}});
    const glow = new FocusGlow({});
    let width = 100;
    const win = {get_frame_rect: () => ({width, height: width})};
    glow._textures = {};
    glow._current = {mapped: true, window: win, source: {}};
    let dressed = 0;
    glow._dress = () => dressed++;
    return {glow, win, pending, resize(size) { width = size; }, dressed: () => dressed};
}

export function run({assertEqual}) {
    return [
        ['unit FocusGlow stale async measurement cannot overwrite newer resize result', async () => {
            const f = fixture();
            const old = f.glow._measure(1);
            f.resize(200);
            const next = f.glow._measure(1);
            f.pending[1]([20, 20]);
            await next;
            f.pending[0]([5, 5]);
            await old;
            assertEqual(f.glow._corners.get(f.win).size, '200x200', 'newest window size must remain cached');
            assertEqual(f.glow._corners.get(f.win).radii.join(','), '20,20', 'old readback must not replace new radii');
            assertEqual(f.dressed(), 1, 'stale completion must not redraw');
        }],
        ['unit FocusGlow ignores a readback when the window size changed in flight', async () => {
            const f = fixture();
            const read = f.glow._measure(1);
            f.resize(200);
            f.pending[0]([5, 5]);
            await read;
            assertEqual(f.glow._corners.has(f.win), false, 'old-size readback is not cached');
            assertEqual(f.dressed(), 0, 'old-size readback is not rendered');
        }],
        ['unit FocusGlow cancellation invalidates a readback even after re-enable', async () => {
            const f = fixture();
            const read = f.glow._measure(1);
            f.glow._cancelMeasure();
            f.glow._textures = {};
            f.pending[0]([5, 5]);
            await read;
            assertEqual(f.glow._corners.has(f.win), false, 'completion from stopped lifecycle is ignored');
        }],
        ['unit FocusGlow current readback merges unknown radii and avoids duplicate work', async () => {
            const f = fixture();
            const read = f.glow._measure(1);
            f.pending[0]([7, null]);
            await read;
            assertEqual(f.glow._corners.get(f.win).radii.join(','), '7,12', 'unknown radius uses existing/default value');
            await f.glow._measure(1);
            assertEqual(f.pending.length, 1, 'same-size cached geometry avoids another readback');
            assertEqual(f.dressed(), 1, 'accepted changed geometry redraws once');
        }],
        ['unit FocusGlow shape change rejects pending readback', async () => {
            const f = fixture();
            const read = f.glow._measure(1);
            f.glow._shapes++;
            f.pending[0]([5, 5]);
            await read;
            assertEqual(f.glow._corners.has(f.win), false, 'changed shape invalidates old readback');
        }],
    ];
}
