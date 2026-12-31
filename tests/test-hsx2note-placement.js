// Unit tests: no session bus, compositor, filesystem or GTK process.
import {restore, validId, location, watchPlacement} from '../lib/hsx2notePlacement.js';

export function run({assertEqual}) {
    const left = {index: 1, key: 'Dell:U:100', connector: 'DP-1', area: {x: -1920, y: 24, width: 1920, height: 1080}};
    const primary = {index: 0, key: 'laptop', connector: 'eDP', area: {x: 0, y: 0, width: 1280, height: 720}};
    const frame = {x: -1440, y: 294, width: 300, height: 300};
    const saved = {key: left.key, connector: 'DP-1', dx: 480, dy: 270, w: 1920, h: 1080};
    return [
        ['unit: only UUIDs and the overview can name files', () => {
            assertEqual(validId('overview'), true);
            assertEqual(validId('f74cdc75-4879-4a13-8461-99c5b1f772bf'), true);
            for (const key of ['../../elsewhere', 'note', '', null, 10, 'overview.json'])
                assertEqual(validId(key), false);
        }],
        ['unit: retain existing coordinates and connector on identical panels', () => {
            assertEqual(JSON.stringify(location(left, frame)), JSON.stringify(saved));
            const mirror = {...primary, key: left.key};
            const result = restore(saved, [mirror, left], 0, frame);
            assertEqual(result.index, 1);
            assertEqual(result.x, -1440);
            assertEqual(result.y, 294);
            assertEqual(restore({...saved, dx: -12}, [left], 1, frame).x, -1932);
            assertEqual(restore({...saved, dy: -180}, [left], 1, frame).y, 24);
        }],
        ['unit: rescale and clamp on fallback, reject bad data', () => {
            const result = restore(saved, [primary], 0, frame);
            assertEqual(result.x, 320);
            assertEqual(result.y, 180);
            assertEqual(restore({...saved, dx: 9999}, [primary], 0, frame).x, 980);
            assertEqual(restore(saved, [], 0, frame), null);
            assertEqual(restore({...saved, w: 0}, [left], 1, frame), null);
            assertEqual(restore({...saved, dy: NaN}, [left], 1, frame), null);
            assertEqual(location(left, {...frame, width: 0}), null);
            assertEqual(location({...left, area: {...left.area, height: 0}}, frame), null);
        }],
        ['unit: v2 yields to the Suite, v1 releases only after disable', () => {
            let emit;
            let running = 0;
            const other = {uuid: 'placement@hsx2note.local', state: 7, stateObj: {}};
            const manager = {
                lookup: () => other,
                connect: (_, fn) => { emit = fn; return 1; },
                disconnect: () => { emit = null; },
            };
            const stop = watchPlacement(manager, {ACTIVE: 1, DEACTIVATING: 7}, () => {
                running++;
                return () => running--;
            });
            assertEqual(running, 0);
            other.state = 2;
            emit(manager, other);
            assertEqual(running, 1);
            other.state = 1;
            other.stateObj.yieldsToSuite = true;
            emit(manager, other);
            assertEqual(running, 1);
            stop();
            assertEqual(running, 0);
        }],
        ['unit: one owner, fallback to older standalone, no duplicate listeners', () => {
            let emit;
            let standalone;
            const calls = [];
            const manager = {
                lookup: () => standalone,
                connect: (_, fn) => { emit = fn; return 9; },
                disconnect: id => { assertEqual(id, 9); emit = null; },
            };
            const stop = watchPlacement(manager, {ACTIVE: 1}, () => {
                calls.push('start');
                return () => calls.push('stop');
            });
            assertEqual(calls.join(), 'start');
            standalone = {uuid: 'placement@hsx2note.local', state: 1};
            emit(manager, standalone);
            emit(manager, standalone);
            assertEqual(calls.join(), 'start,stop');
            standalone.state = 2;
            emit(manager, standalone);
            emit(manager, {uuid: 'unrelated'});
            assertEqual(calls.join(), 'start,stop,start');
            stop();
            assertEqual(emit, null);
            assertEqual(calls.join(), 'start,stop,start,stop');
        }],
    ];
}
