// Unit tests only: monitor manager, settings and Shell UI are in-process fakes.
import {
    DisplayController, displayState,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/controller.js';

const TYPES = {ALL_MIRROR: 0, ALL_LINEAR: 1, EXTERNAL: 2, BUILTIN: 3, UNKNOWN: 4};

class Signals {
    constructor() {
        this.handlers = new Map();
        this.nextId = 1;
    }

    connect(signal, callback) {
        const id = this.nextId++;
        this.handlers.set(id, {signal, callback});
        return id;
    }

    disconnect(id) {
        this.handlers.delete(id);
    }

    emit(signal) {
        for (const handler of [...this.handlers.values()]) {
            if (handler.signal === signal)
                handler.callback(this);
        }
    }
}

function fixture(enabled = true) {
    const settings = new Signals();
    settings.enabled = enabled;
    settings.get_boolean = key => {
        if (key !== 'quick-settings-displays')
            throw new Error(`Unexpected key: ${key}`);
        return settings.enabled;
    };
    const manager = new Signals();
    manager.has_builtin_panel = true;
    manager.canSwitch = true;
    manager.current = TYPES.ALL_LINEAR;
    manager.calls = [];
    manager.can_switch_config = () => manager.canSwitch;
    manager.get_switch_config = () => manager.current;
    manager.switch_config = type => {
        if (manager.error)
            throw new Error('Unsupported monitor configuration');
        manager.calls.push(type);
    };
    const views = [];
    const errors = [];
    let closes = 0;
    const controller = new DisplayController(settings, manager, TYPES, {
        createView: select => {
            const view = {
                select,
                states: [],
                destroyed: false,
                setState(state) { this.states.push(state); },
                destroy() { this.destroyed = true; },
            };
            views.push(view);
            return view;
        },
        closeMenu: () => closes++,
        notifyError: error => errors.push(error.message),
    });
    const toggle = value => {
        settings.enabled = value;
        settings.emit('changed::quick-settings-displays');
    };
    return {controller, manager, settings, views, errors, toggle, get closes() { return closes; }};
}

function setLayout(manager, ...groups) {
    manager.get_logical_monitors = () => groups.map(builtins => ({
        get_monitors: () => builtins.map(builtin => ({is_builtin: () => builtin})),
    }));
}

export function run({assert, assertEqual}) {
    return [
        ['unit: laptop exposes the four native Mutter switch modes', () => {
            const {manager} = fixture();
            const state = displayState(manager, TYPES);
            assertEqual(state.modes.map(m => m.id).join(','), 'mirror,extend,external,builtin');
            assertEqual(state.modes.map(m => m.type).join(','), '0,1,2,3');
            assertEqual(state.current.id, 'extend');
            assertEqual(state.available, true);
        }],
        ['unit: desktop never offers built-in or external-only modes', () => {
            const {manager} = fixture();
            manager.has_builtin_panel = false;
            const state = displayState(manager, TYPES);
            assertEqual(state.modes.map(m => m.id).join(','), 'mirror,extend');
        }],
        ['unit: UNKNOWN without usable topology does not invent a current mode', () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            const state = displayState(manager, TYPES);
            assertEqual(state.current, null);
            assertEqual(state.available, true);
        }],
        ['unit: UNKNOWN switch config still detects Extend from two logical displays', () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [true], [false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'extend');
        }],
        ['unit: vertical or irregular multi-monitor arrangements are still Extend', () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [true], [false], [false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'extend');
        }],
        ['unit: multiple physical outputs in one logical display are Mirror', () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [true, false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'mirror');
        }],
        ['unit: only built-in or only external active outputs identify single-output modes', () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            for (const [builtin, expected] of [[true, 'builtin'], [false, 'external']]) {
                setLayout(manager, [builtin]);
                assertEqual(displayState(manager, TYPES).current?.id, expected);
            }
        }],
        ['unit: multiple external displays are External Only while the laptop panel is off', () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [false], [false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'external');
        }],
        ['unit: desktops infer Mirror or Extend without inventing laptop-only choices', () => {
            const {manager} = fixture();
            manager.has_builtin_panel = false;
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [false], [false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'extend');
            setLayout(manager, [false, false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'mirror');
            setLayout(manager, [false]);
            assertEqual(displayState(manager, TYPES).current, null);
        }],
        ['unit: empty or genuinely mixed mirror-and-extend topology is not falsely checked', () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager);
            assertEqual(displayState(manager, TYPES).current, null);
            setLayout(manager, []);
            assertEqual(displayState(manager, TYPES).current, null);
            setLayout(manager, [true, false], [false]);
            assertEqual(displayState(manager, TYPES).current, null);
        }],
        ['unit: reported native mode wins while applied topology is still transitioning', () => {
            const {manager} = fixture();
            manager.current = TYPES.ALL_LINEAR;
            setLayout(manager, [true, false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'extend');
        }],
        ['unit: choosing Extend stays selected after Mutter returns UNKNOWN on apply', () => {
            const f = fixture();
            f.manager.current = TYPES.UNKNOWN;
            setLayout(f.manager, [true, false]);
            f.manager.switch_config = type => {
                f.manager.calls.push(type);
                setLayout(f.manager, [true], [false]);
                f.manager.emit('monitors-changed');
            };
            f.controller.start();
            assertEqual(f.views[0].states.at(-1).current?.id, 'mirror');
            f.views[0].select('extend');
            assertEqual(f.manager.calls.join(','), `${TYPES.ALL_LINEAR}`);
            assertEqual(f.views[0].states.at(-1).current?.id, 'extend');
            assertEqual(f.closes, 1);
            f.views[0].select('extend');
            assertEqual(f.manager.calls.length, 1);
            f.controller.stop();
        }],
        ['unit: hotplug refreshes inferred modes without a remembered user selection', () => {
            const f = fixture();
            f.manager.current = TYPES.UNKNOWN;
            setLayout(f.manager, [true], [false]);
            f.controller.start();
            assertEqual(f.views[0].states.at(-1).current?.id, 'extend');
            setLayout(f.manager, [true, false]);
            f.manager.emit('monitors-changed');
            assertEqual(f.views[0].states.at(-1).current?.id, 'mirror');
            f.controller.stop();
        }],
        ['unit: restarting the controller re-detects Extend rather than reusing a saved click', () => {
            const f = fixture();
            f.manager.current = TYPES.UNKNOWN;
            setLayout(f.manager, [true]);
            f.controller.start();
            assertEqual(f.views[0].states.at(-1).current?.id, 'builtin');
            f.controller.stop();
            setLayout(f.manager, [true], [false]);
            f.controller.start();
            assertEqual(f.views[1].states.at(-1).current?.id, 'extend');
            f.controller.stop();
        }],
        ['unit: Mutter capability, not logical monitor count, gates switching', () => {
            const {manager} = fixture();
            manager.current = TYPES.ALL_MIRROR;
            assertEqual(displayState(manager, TYPES).available, true);
            manager.canSwitch = false;
            assertEqual(displayState(manager, TYPES).available, false);
        }],
        ['unit: disabled feature creates no UI and does not change monitors', () => {
            const f = fixture(false);
            f.controller.start();
            assertEqual(f.views.length, 0);
            assertEqual(f.manager.handlers.size, 0);
            assertEqual(f.manager.calls.length, 0);
            f.controller.stop();
            assertEqual(f.settings.handlers.size, 0);
        }],
        ['unit: start is idempotent and paints the current configuration', () => {
            const f = fixture();
            f.controller.start();
            f.controller.start();
            assertEqual(f.views.length, 1);
            assertEqual(f.settings.handlers.size, 1);
            assertEqual(f.manager.handlers.size, 1);
            assertEqual(f.views[0].states.at(-1).current.id, 'extend');
            assertEqual(f.manager.calls.length, 0);
            f.controller.stop();
        }],
        ['unit: hotplug and external mode changes refresh the tile', () => {
            const f = fixture();
            f.controller.start();
            f.manager.current = TYPES.ALL_MIRROR;
            f.manager.emit('monitors-changed');
            assertEqual(f.views[0].states.at(-1).current.id, 'mirror');
            f.manager.canSwitch = false;
            f.manager.emit('monitors-changed');
            assertEqual(f.views[0].states.at(-1).available, false);
            f.controller.stop();
        }],
        ['unit: valid choices call only the matching native Mutter operation', () => {
            for (const [id, type] of [['mirror', 0], ['extend', 1], ['external', 2], ['builtin', 3]]) {
                const f = fixture();
                f.manager.current = TYPES.UNKNOWN;
                f.controller.start();
                f.views[0].select(id);
                assertEqual(f.manager.calls.join(','), `${type}`);
                assertEqual(f.closes, 1);
                assertEqual(f.errors.length, 0);
                f.controller.stop();
            }
        }],
        ['unit: choosing the current mode is a no-op', () => {
            const f = fixture();
            f.controller.start();
            f.views[0].select('extend');
            assertEqual(f.manager.calls.length, 0);
            assertEqual(f.closes, 0);
            f.controller.stop();
        }],
        ['unit: invalid and unavailable choices cannot change displays', () => {
            const f = fixture();
            f.controller.start();
            f.views[0].select('unknown');
            f.manager.has_builtin_panel = false;
            f.views[0].select('builtin');
            f.views[0].select('external');
            f.manager.canSwitch = false;
            f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 0);
            assertEqual(f.closes, 0);
            f.controller.stop();
        }],
        ['unit: capability is re-read when selecting after a monitor disconnect', () => {
            const f = fixture();
            f.controller.start();
            f.manager.canSwitch = false;
            f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 0);
            f.controller.refresh();
            assertEqual(f.views[0].states.at(-1).available, false);
            f.controller.stop();
        }],
        ['unit: rejected switch is reported without pretending the mode changed', () => {
            const f = fixture();
            f.controller.start();
            f.manager.error = true;
            f.views[0].select('mirror');
            assertEqual(f.errors[0], 'Unsupported monitor configuration');
            assertEqual(f.closes, 0);
            assertEqual(f.views[0].states.at(-1).current.id, 'extend');
            f.manager.error = false;
            f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 1);
            f.controller.stop();
        }],
        ['unit: hiding destroys UI and subscriptions but leaves the layout intact', () => {
            const f = fixture();
            f.controller.start();
            f.toggle(false);
            assertEqual(f.views[0].destroyed, true);
            assertEqual(f.manager.handlers.size, 0);
            assertEqual(f.manager.calls.length, 0);
            f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 0);
            f.toggle(true);
            assertEqual(f.views.length, 2);
            assertEqual(f.manager.handlers.size, 1);
            f.controller.stop();
        }],
        ['unit: stop disconnects everything; stale callbacks cannot switch displays', () => {
            const f = fixture();
            f.controller.start();
            f.controller.stop();
            f.controller.stop();
            assertEqual(f.settings.handlers.size, 0);
            assertEqual(f.manager.handlers.size, 0);
            assert(f.views[0].destroyed);
            f.views[0].select('mirror');
            f.toggle(true);
            f.controller.refresh();
            assertEqual(f.manager.calls.length, 0);
            assertEqual(f.views.length, 1);
        }],
        ['unit: lock/unlock-style restart creates exactly one fresh view', () => {
            const f = fixture();
            f.controller.start();
            f.controller.stop();
            f.manager.current = TYPES.BUILTIN;
            f.controller.start();
            assertEqual(f.views.length, 2);
            assertEqual(f.views[1].states.at(-1).current.id, 'builtin');
            assertEqual(f.settings.handlers.size, 1);
            assertEqual(f.manager.handlers.size, 1);
            f.controller.stop();
        }],
    ];
}
