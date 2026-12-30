// Keyboard Shortcut: Super opens the app grid. The press decision is pure;
// WorkspaceControl is checked for the order of its API calls with fakes.
import {superAppGridPress} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/superKey.js';
import {WorkspaceControl} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/workspace-control.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

function fakeOverview(visible, closing = false) {
    const calls = {hide: 0, showApps: 0};
    return {calls, visible, closing, hide: () => calls.hide++, showApps: () => calls.showApps++};
}

const OVERLAY = ['superToAppGridDisable', 'superToAppGridEnable', 'doubleSuperToAppGridEnable',
    'doubleSuperToAppGridDisable', 'blockOverlayKey', 'unblockOverlayKey'];

function setup(bools) {
    const handlers = new Map();
    const settings = {
        get_boolean: k => !!bools[k],
        get_int: () => 0,
        connectObject(...args) {
            for (let i = 0; i + 1 < args.length; i += 2) {
                if (typeof args[i] === 'string')
                    handlers.set(args[i], [...handlers.get(args[i]) ?? [], args[i + 1]]);
            }
        },
        disconnectObject: () => handlers.clear(),
    };
    const calls = [];
    const api = new Proxy({}, {
        get: (_t, name) => (...args) => {
            calls.push(name);
            if (name === 'superToAppGridEnable')
                assert(typeof args[0] === 'function', 'sticky keys reader passed');
        },
    });
    const emit = signal => (handlers.get(signal) ?? []).forEach(fn => fn());
    const overlayCalls = () => calls.filter(c => OVERLAY.includes(c));
    return {control: new WorkspaceControl(settings, api), calls, emit, overlayCalls, bools};
}

export default [
    ['superAppGridPress', () => {
        const a = fakeOverview(false);
        eq(superAppGridPress(a, true), 'ignored', 'sticky keys');
        eq(a.calls, {hide: 0, showApps: 0}, 'nothing called');
        eq(superAppGridPress(a, false), 'apps', 'hidden overview');
        eq(a.calls, {hide: 0, showApps: 1}, 'app grid shown');
        const b = fakeOverview(true);
        eq(superAppGridPress(b, false), 'hide', 'visible overview');
        eq(b.calls, {hide: 1, showApps: 0}, 'hidden');
        const c = fakeOverview(true, true);
        eq(superAppGridPress(c, false), 'apps', 'closing overview re-opens apps');
        eq(c.calls, {hide: 0, showApps: 1}, 're-opened while closing');
    }],
    ['WorkspaceControl call order', () => {
        const t = setup({'overlay-key': true, 'keyboard-super-appgrid': true});
        t.control.start();
        eq(t.overlayCalls(), ['superToAppGridDisable', 'doubleSuperToAppGridEnable', 'unblockOverlayKey',
            'superToAppGridEnable'], 'on at start');

        t.calls.length = 0;
        t.bools['keyboard-super-appgrid'] = false;
        t.emit('changed::keyboard-super-appgrid');
        const off = t.overlayCalls();
        eq(off[0], 'superToAppGridDisable', 'disabled first');
        assert(off.indexOf('unblockOverlayKey') > 0, `unblock after: ${off}`);
        assert(!off.includes('superToAppGridEnable'), 'not enabled again');

        t.calls.length = 0;
        t.bools['keyboard-super-appgrid'] = true;
        t.emit('changed::keyboard-super-appgrid');
        eq(t.overlayCalls().at(-1), 'superToAppGridEnable', 'on again');

        t.calls.length = 0;
        t.control.stop();
        eq(t.overlayCalls()[0], 'superToAppGridDisable', 'stop disables first');
        assert(!t.overlayCalls().includes('superToAppGridEnable'), 'not enabled on stop');
    }],
    ['overview options still work when off', () => {
        const t = setup({'overlay-key': false});
        t.control.start();
        eq(t.overlayCalls(), ['superToAppGridDisable', 'doubleSuperToAppGridEnable', 'blockOverlayKey'],
            'Super does nothing');
    }],
];
