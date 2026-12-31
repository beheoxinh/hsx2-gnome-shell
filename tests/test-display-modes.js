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
    const switcher = {
        select: id => manager.switch_config({mirror: 0, extend: 1, external: 2, builtin: 3}[id]),
        cancel() {},
        async rememberLayout() {},
        async reconcile() {},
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
    }, switcher);
    const toggle = value => {
        settings.enabled = value;
        settings.emit('changed::quick-settings-displays');
    };
    return {controller, switcher, manager, settings, views, errors, toggle, get closes() { return closes; }};
}

function setLayout(manager, ...groups) {
    manager.get_logical_monitors = () => groups.map(builtins => ({
        get_monitors: () => builtins.map(builtin => ({is_builtin: () => builtin})),
    }));
}

export function run({assert, assertEqual}) {
    return [
        ['unit: laptop exposes the four native Mutter switch modes', async () => {
            const {manager} = fixture();
            const state = displayState(manager, TYPES);
            assertEqual(state.modes.map(m => m.id).join(','), 'mirror,extend,external,builtin');
            assertEqual(state.modes.map(m => m.type).join(','), '0,1,2,3');
            assertEqual(state.current.id, 'extend');
            assertEqual(state.available, true);
        }],
        ['unit: desktop never offers built-in or external-only modes', async () => {
            const {manager} = fixture();
            manager.has_builtin_panel = false;
            const state = displayState(manager, TYPES);
            assertEqual(state.modes.map(m => m.id).join(','), 'mirror,extend');
        }],
        ['unit: UNKNOWN without usable topology does not invent a current mode', async () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            const state = displayState(manager, TYPES);
            assertEqual(state.current, null);
            assertEqual(state.available, true);
        }],
        ['unit: UNKNOWN switch config still detects Extend from two logical displays', async () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [true], [false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'extend');
        }],
        ['unit: vertical or irregular multi-monitor arrangements are still Extend', async () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [true], [false], [false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'extend');
        }],
        ['unit: multiple physical outputs in one logical display are Mirror', async () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [true, false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'mirror');
        }],
        ['unit: only built-in or only external active outputs identify single-output modes', async () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            for (const [builtin, expected] of [[true, 'builtin'], [false, 'external']]) {
                setLayout(manager, [builtin]);
                assertEqual(displayState(manager, TYPES).current?.id, expected);
            }
        }],
        ['unit: multiple external displays are External Only while the laptop panel is off', async () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager, [false], [false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'external');
        }],
        ['unit: desktops infer Mirror or Extend without inventing laptop-only choices', async () => {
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
        ['unit: empty or genuinely mixed mirror-and-extend topology is not falsely checked', async () => {
            const {manager} = fixture();
            manager.current = TYPES.UNKNOWN;
            setLayout(manager);
            assertEqual(displayState(manager, TYPES).current, null);
            setLayout(manager, []);
            assertEqual(displayState(manager, TYPES).current, null);
            setLayout(manager, [true, false], [false]);
            assertEqual(displayState(manager, TYPES).current, null);
        }],
        ['unit: reported native mode wins while applied topology is still transitioning', async () => {
            const {manager} = fixture();
            manager.current = TYPES.ALL_LINEAR;
            setLayout(manager, [true, false]);
            assertEqual(displayState(manager, TYPES).current?.id, 'extend');
        }],
        ['unit: choosing Extend stays selected after Mutter returns UNKNOWN on apply', async () => {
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
            await f.views[0].select('extend');
            assertEqual(f.manager.calls.join(','), `${TYPES.ALL_LINEAR}`);
            assertEqual(f.views[0].states.at(-1).current?.id, 'extend');
            assertEqual(f.closes, 1);
            await f.views[0].select('extend');
            assertEqual(f.manager.calls.length, 1);
            f.controller.stop();
        }],
        ['unit: hotplug refreshes inferred modes without a remembered user selection', async () => {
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
        ['unit: restarting the controller re-detects Extend rather than reusing a saved click', async () => {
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
        ['unit: Mutter capability, not logical monitor count, gates switching', async () => {
            const {manager} = fixture();
            manager.current = TYPES.ALL_MIRROR;
            assertEqual(displayState(manager, TYPES).available, true);
            manager.canSwitch = false;
            assertEqual(displayState(manager, TYPES).available, false);
        }],
        ['unit: disabled feature creates no UI and does not change monitors', async () => {
            const f = fixture(false);
            f.controller.start();
            assertEqual(f.views.length, 0);
            assertEqual(f.manager.handlers.size, 1, 'visibility hides UI but retains hotplug safety');
            assertEqual(f.manager.calls.length, 0);
            f.controller.stop();
            assertEqual(f.settings.handlers.size, 0);
        }],
        ['unit: start is idempotent and paints the current configuration', async () => {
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
        ['unit: hotplug and external mode changes refresh the tile', async () => {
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
        ['unit: hotplug aborts an in-flight selection and last-output/unknown toggles cannot submit', async () => {
            const f=fixture();let outputs=[];
            const make=c=>({get_connector:()=>c,get_display_name:()=>c,is_active:()=>true,is_primary:()=>true,is_builtin:()=>true});
            outputs=[make('eDP-1'),make('HDMI-1')];
            f.manager.get_monitors=()=>outputs;f.manager.get_logical_monitors=()=>outputs.map(o=>({get_monitors:()=>[o]}));
            let finish;let requests=0;
            f.switcher.select=()=>{requests++;return new Promise(resolve=>{finish=resolve;});};
            f.controller.start();const pending=f.views[0].select({connector:'HDMI-1',enabled:false});
            outputs=[outputs[0]];f.manager.emit('monitors-changed');finish();await pending;
            assertEqual(f.closes,0);
            await f.views[0].select({connector:'eDP-1',enabled:false});
            await f.views[0].select({connector:'missing',enabled:true});
            assertEqual(requests,1);assertEqual(f.views[0].states.at(-1).busy,false);
            f.controller.stop();
        }],
        ['unit: reconciliation errors report once while active, never after stop', async () => {
            const f=fixture();const pending=[];
            f.switcher.reconcile=()=>new Promise((resolve,reject)=>pending.push({resolve,reject}));
            f.controller.start();pending[0].reject(Error('recovery failed'));await Promise.resolve();
            assertEqual(f.errors[0],'recovery failed');
            f.manager.emit('monitors-changed');f.controller.stop();pending[1].reject(Error('stale'));await Promise.resolve();
            assertEqual(f.errors.length,1);
        }],
        ['unit: monitor toggles use connector identity, guard last screen and reconcile hotplug while tile is hidden', async () => {
            const f=fixture();
            const outputs=[['eDP-1',false,true],['HDMI-1',true,false],['DP-1',true,false]].map(([c,a,b])=>({
                get_connector:()=>c,get_display_name:()=>c,is_active:()=>a,is_builtin:()=>b,is_primary:()=>c==='HDMI-1'}));
            f.manager.get_monitors=()=>outputs;
            f.manager.get_logical_monitors=()=>outputs.filter(o=>o.is_active()).map(o=>({get_monitors:()=>[o]}));
            let reconciles=0;const changes=[];
            f.switcher.reconcile=async()=>{reconciles++;};f.switcher.select=async action=>changes.push(action);
            f.controller.start();
            assertEqual(f.views[0].states.at(-1).modes.map(m=>m.id).join(','),'mirror,extend');
            assertEqual(f.views[0].states.at(-1).displays.length,3);
            await f.views[0].select({connector:'DP-1',enabled:false});
            assertEqual(changes[0].connector,'DP-1');
            const before=reconciles;
            f.toggle(false);f.manager.emit('monitors-changed');
            assert(reconciles>before,'safety listener survives visibility switch');
            f.controller.stop();assertEqual(f.manager.handlers.size,0);
        }],
        ['unit: startup and monitor changes remember the current arrangement but own switch refreshes do not', async () => {
            const f = fixture();
            let remembers = 0;
            f.switcher.rememberLayout = async () => { remembers++; };
            f.controller.start();
            assertEqual(remembers, 1);
            f.manager.emit('monitors-changed');
            assertEqual(remembers, 2);
            f.switcher.select = async () => { f.manager.emit('monitors-changed'); };
            await f.views[0].select('mirror');
            assertEqual(remembers, 2);
            f.controller.stop();
            f.manager.emit('monitors-changed');
            assertEqual(remembers, 2);
        }],
        ['unit: passive snapshot failures are handled without an unhandled rejection or stale UI notification', async () => {
            const f = fixture();
            const pending = [];
            f.switcher.rememberLayout = () => new Promise((resolve, reject) => pending.push({resolve, reject}));
            f.controller.start();
            pending[0].reject(new Error('Cannot save arrangement'));
            await Promise.resolve();
            assertEqual(f.errors[0], 'Cannot save arrangement');
            f.manager.emit('monitors-changed');
            f.toggle(false);
            f.toggle(true);
            pending[1].reject(new Error('stale cancelled read'));
            pending[2].resolve();
            await Promise.resolve();
            assertEqual(f.errors.length, 1);
            f.controller.stop();
        }],
        ['unit: pending managed switch disables choices, ignores double clicks and cancels on hide', async () => {
            const f = fixture();
            let finish;
            let requests = 0;
            let cancelled = 0;
            f.switcher.select = () => { requests++; return new Promise(resolve => { finish = resolve; }); };
            f.switcher.cancel = () => cancelled++;
            f.controller.start();
            const pending = f.views[0].select('mirror');
            assertEqual(f.views[0].states.at(-1).busy, true);
            assertEqual(f.views[0].states.at(-1).available, false);
            await f.views[0].select('builtin');
            assertEqual(requests, 1);
            f.toggle(false);
            assertEqual(cancelled, 1);
            f.toggle(true);
            finish();
            await pending;
            assertEqual(f.errors.length, 0);
            assertEqual(f.views[1].states.at(-1).busy, false);
            f.controller.stop();
        }],
        ['unit: stale destroyed tile cannot apply a layout after a new tile was created', async () => {
            const f = fixture();
            f.controller.start();
            const stale = f.views[0];
            f.toggle(false);
            f.toggle(true);
            await stale.select('mirror');
            assertEqual(f.manager.calls.length, 0);
            f.controller.stop();
        }],
        ['unit: valid choices delegate to the managed switcher rather than native layout policy', async () => {
            for (const [id, type] of [['mirror', 0], ['extend', 1], ['external', 2], ['builtin', 3]]) {
                const f = fixture();
                f.manager.current = TYPES.UNKNOWN;
                f.controller.start();
                await f.views[0].select(id);
                assertEqual(f.manager.calls.join(','), `${type}`);
                assertEqual(f.closes, 1);
                assertEqual(f.errors.length, 0);
                f.controller.stop();
            }
        }],
        ['unit: choosing the current mode is a no-op', async () => {
            const f = fixture();
            f.controller.start();
            await f.views[0].select('extend');
            assertEqual(f.manager.calls.length, 0);
            assertEqual(f.closes, 0);
            f.controller.stop();
        }],
        ['unit: invalid and unavailable choices cannot change displays', async () => {
            const f = fixture();
            f.controller.start();
            await f.views[0].select('unknown');
            f.manager.has_builtin_panel = false;
            await f.views[0].select('builtin');
            await f.views[0].select('external');
            f.manager.canSwitch = false;
            await f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 0);
            assertEqual(f.closes, 0);
            f.controller.stop();
        }],
        ['unit: capability is re-read when selecting after a monitor disconnect', async () => {
            const f = fixture();
            f.controller.start();
            f.manager.canSwitch = false;
            await f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 0);
            f.controller.refresh();
            assertEqual(f.views[0].states.at(-1).available, false);
            f.controller.stop();
        }],
        ['unit: rejected switch is reported without pretending the mode changed', async () => {
            const f = fixture();
            f.controller.start();
            f.manager.error = true;
            await f.views[0].select('mirror');
            assertEqual(f.errors[0], 'Unsupported monitor configuration');
            assertEqual(f.closes, 0);
            assertEqual(f.views[0].states.at(-1).current.id, 'extend');
            f.manager.error = false;
            await f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 1);
            f.controller.stop();
        }],
        ['unit: hiding destroys UI and subscriptions but leaves the layout intact', async () => {
            const f = fixture();
            f.controller.start();
            f.toggle(false);
            assertEqual(f.views[0].destroyed, true);
            assertEqual(f.manager.handlers.size, 1, 'visibility hides UI but retains hotplug safety');
            assertEqual(f.manager.calls.length, 0);
            await f.views[0].select('mirror');
            assertEqual(f.manager.calls.length, 0);
            f.toggle(true);
            assertEqual(f.views.length, 2);
            assertEqual(f.manager.handlers.size, 1);
            f.controller.stop();
        }],
        ['unit: stop disconnects everything; stale callbacks cannot switch displays', async () => {
            const f = fixture();
            f.controller.start();
            f.controller.stop();
            f.controller.stop();
            assertEqual(f.settings.handlers.size, 0);
            assertEqual(f.manager.handlers.size, 0);
            assert(f.views[0].destroyed);
            await f.views[0].select('mirror');
            f.toggle(true);
            f.controller.refresh();
            assertEqual(f.manager.calls.length, 0);
            assertEqual(f.views.length, 1);
        }],
        ['unit: lock/unlock-style restart creates exactly one fresh view', async () => {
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
