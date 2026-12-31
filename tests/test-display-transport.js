// Unit tests only: real GLib tuple serialization over an in-process fake bus.
import GLib from 'gi://GLib';
import {DisplayConfigTransport} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/transport.js';
import {displayFixture} from './test-display-layout.js';

function variants(props) {
    return Object.fromEntries(Object.entries(props).map(([k, v]) =>
        [k, new GLib.Variant(typeof v === 'boolean' ? 'b' : 'u', v)]));
}
export function run({assert, assertEqual}) {
    return [
        ['unit: GetCurrentState uses the exact Mutter tuple signature and recursively unpacks variant properties', async () => {
            const state = displayFixture();
            const encoded = [state[0], state[1].map(([spec, modes, props]) =>
                [spec, modes.map(m => [...m.slice(0, 6), variants(m[6])]), variants(props)]),
            state[2].map(l => [...l.slice(0, 6), variants(l[6])]), variants(state[3])];
            const bus = {
                call(...args) {
                    assertEqual(args[0], 'org.gnome.Mutter.DisplayConfig');
                    assertEqual(args[1], '/org/gnome/Mutter/DisplayConfig');
                    assertEqual(args[2], args[0]);
                    assertEqual(args[3], 'GetCurrentState');
                    assertEqual(args[4], null);
                    assertEqual(args[5].dup_string(), '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})');
                    args.at(-1)(bus, {});
                },
                call_finish: () => new GLib.Variant(
                    '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})', encoded),
            };
            const transport = new DisplayConfigTransport(bus);
            const token = transport.createCancellable();
            assertEqual(token.is_cancelled(), false);
            const decoded = await transport.read(token);
            assertEqual(JSON.stringify(decoded), JSON.stringify(state));
            token.cancel();
            assert(token.is_cancelled());
        }],
        ['unit: ApplyMonitorsConfig encodes scale/primary/mode and only supported property types', async () => {
            const plan = {logicals: [[0, 0, 4 / 3, 2, true,
                [['eDP-1', '1080-240', {underscanning: false, 'color-mode': 2, 'rgb-range': 1}]]]],
            properties: {'layout-mode': 1, 'monitors-for-lease': [['DP-2', 'V', 'P', 'S']]}};
            let calls = 0;
            const bus = {
                call(...args) {
                    calls++;
                    assertEqual(args[3], 'ApplyMonitorsConfig');
                    assertEqual(args[4].get_type_string(), '(uua(iiduba(ssa{sv}))a{sv})');
                    const [serial, method, logicals, props] = args[4].recursiveUnpack();
                    assertEqual(serial, 9);
                    assertEqual(method, 2);
                    assertEqual(JSON.stringify(logicals), JSON.stringify(plan.logicals));
                    assertEqual(JSON.stringify(props), JSON.stringify(plan.properties));
                    args.at(-1)(bus, {});
                },
                call_finish: () => new GLib.Variant('()', []),
            };
            await new DisplayConfigTransport(bus).apply(9, 2, plan, null);
            assertEqual(calls, 1);
        }],
        ['unit: recovery guard reads power on session bus and lid on system bus and fails closed', async () => {
            for (const [power,lid,active,expected] of [[0,false,true,true],[1,false,true,false],[0,true,true,false],[0,false,false,false]]) {
                let calls=0;
                const bus={call(...args){calls++;assertEqual(args[3],'Get');args.at(-1)(bus,{});},
                    call_finish:()=>new GLib.Variant('(v)',[new GLib.Variant('i',power)])};
                const system={call(...args){calls++;assertEqual(args[0],'org.freedesktop.UPower');
                    assertEqual(args[1],'/org/freedesktop/UPower');
                    assertEqual(args[4].recursiveUnpack()[1],'LidIsClosed');args.at(-1)(system,{});},
                call_finish:()=>new GLib.Variant('(v)',[new GLib.Variant('b',lid)])};
                const t=new DisplayConfigTransport(bus,{systemBus:system,isSessionActive:()=>active});
                assertEqual(await t.canRecover(null),expected);
                assertEqual(calls,active?2:0);
            }
            const bus={call(...args){args.at(-1)(bus,{});},call_finish(){throw Error('denied');}};
            assertEqual(await new DisplayConfigTransport(bus,{isSessionActive:()=>true}).canRecover(null),false);
        }],
        ['unit: hotplug settle delay and cancellation remove all scheduled callbacks', async () => {
            const scheduled=new Map();let id=0;
            const clock={add(fn){scheduled.set(++id,fn);return id;},remove(source){scheduled.delete(source);}};
            const t=new DisplayConfigTransport({}, {clock});
            const token=t.createCancellable();const waiting=t.settle(token);
            const callback=scheduled.values().next().value;scheduled.clear();callback();await waiting;
            assertEqual(scheduled.size,0);
            const cancel=t.createCancellable();const pending=t.settle(cancel);cancel.cancel();await pending;
            assertEqual(scheduled.size,0);
            await t.settle(cancel);assertEqual(scheduled.size,0);
        }],
        ['unit: D-Bus finish errors propagate without retry or hidden native switching', async () => {
            const bus = {
                call(...args) { args.at(-1)(bus, {}); },
                call_finish() { throw new Error('Access denied'); },
            };
            let error;
            try { await new DisplayConfigTransport(bus).read(null); } catch (e) { error = e; }
            assertEqual(error?.message, 'Access denied');
        }],
    ];
}
