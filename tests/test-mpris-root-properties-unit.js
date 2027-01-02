// Unit tests: exercise MprisPlayer with real GLib.Variants, no session bus or Shell.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {MprisConstants as C} from '../modules/alienware-dash-to-panel@hsx2coder/media/utils/mpris/MprisConstants.js';

const NAME = `${C.MPRIS_PREFIX}.Example.instance12`;
const text = value => new GLib.Variant('s', value);
const tick = () => new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

function fakeProxy(owner = ':1.42') {
    const signals = new Map();
    let last = 0;
    return {
        g_name_owner: owner, signals,
        get_cached_property: () => null,
        connect(name, cb) { signals.set(++last, cb); return last; },
        disconnect(id) { signals.delete(id); },
    };
}

async function settled(promise) {
    let done = false;
    promise.then(() => { done = true; });
    await tick();
    if (!done)
        throw new Error('addPlayer still waiting after the reply budget was consumed');
}

function fixture() {
    const calls = [], warnings = [], added = [], removed = [], connects = [];
    const budget = expected => {
        if (calls.length !== expected)
            throw new Error(`GetAll budget: expected ${expected} calls, got ${calls.length}`);
    };
    const bus = {
        call(destination, path, iface, method, params, replyType, flags, timeout, cancel, cb) {
            calls.push({destination, path, iface, method, params, replyType, flags, timeout, cancel, cb});
        },
        call_finish(reply) {
            if (reply instanceof Error)
                throw reply;
            return reply;
        },
    };
    const timers = new Map();
    let serial = 0, owner = ':1.42';
    const clock = {
        Variant: GLib.Variant, VariantType: GLib.VariantType,
        get_monotonic_time: () => 9000000,
        timeout_add(_priority, delay, cb) {
            timers.set(++serial, {delay, cb});
            return serial;
        },
        source_remove: id => timers.delete(id),
    };
    const fire = async delay => {
        for (const [id, timer] of [...timers]) {
            if (timer.delay !== delay || !timers.delete(id)) continue;
            timer.cb();
        }
        await tick();
    };
    const directory = 'modules/alienware-dash-to-panel@hsx2coder/media/utils/mpris';
    const [, bytes] = GLib.file_get_contents(`${directory}/MprisPlayer.js`);
    const code = new TextDecoder().decode(bytes).replace(/^import .*$/gm, '')
        .replace('export class MprisPlayer', 'class MprisPlayer');
    const [, managerBytes] = GLib.file_get_contents(`${directory}/MprisManager.js`);
    const managerCode = new TextDecoder().decode(managerBytes).replace(/^import .*$/gm, '')
        .replace('export class MprisManager', 'class MprisManager');
    const Manager = new Function('GLib', 'Gio', 'MprisConstants', 'MprisUtils', 'console', 'isNonPlayerBus',
        `${code}\n${managerCode}\nreturn MprisManager;`)(clock, Gio, C,
        {getString: () => null, getInt64: () => null, getInt32: () => null},
        {warn: message => warnings.push(message)}, () => false);
    const m = new Manager();
    m._bus = bus;
    m._onPlayerAdded = name => added.push(name);
    m._onPlayerRemoved = name => removed.push(name);
    const player = m._player;
    const change = (from, to, name = NAME) => {
        owner = to;
        if (m._proxies.has(name)) m._proxies.get(name).g_name_owner = to || null;
        return m._onNameOwnerChanged(bus, null, null, null, 'NameOwnerChanged',
            new GLib.Variant('(sss)', [name, from, to]));
    };
    player._createProxy = async () => {
        const proxy = fakeProxy(owner);
        connects.push(proxy);
        return proxy;
    };
    const reply = (index, props = {}, expected = ':1.42') => {
        const q = calls[index];
        if (!q || q.destination !== expected || q.method !== 'GetAll' || q.path !== C.MPRIS_PATH ||
            q.iface !== 'org.freedesktop.DBus.Properties' || q.params.deepUnpack()[0] !== C.MPRIS_IFACE)
            throw new Error(`call #${index}: expected GetAll at ${expected}, got ${q?.method} at ${q?.destination}`);
        q.cb(bus, props instanceof Error ? props : new GLib.Variant('(a{sv})', [props]));
    };
    const add = async (props, name = NAME, expected = owner) => {
        const start = calls.length;
        const adding = player.addPlayer(name);
        await tick();
        reply(start, props, expected);
        await settled(adding);
        budget(start + 1);
    };
    return {m, player, bus, calls, reply, add, warnings, added, removed, connects, change, fire, timers, budget};
}

export function run({assertEqual: eq}) {
    return [
        ...[true, false].map(oldFirst => [`unit: direct owner change during GetAll, ${oldFirst ? 'old' : 'new'} reply first`, async () => {
            const h = fixture();
            const old = h.player.addPlayer(NAME);
            await tick();
            await h.change(':1.42', ':1.43');
            eq(h.m._addPlayerTimers.size, 1, 'replacement needs its own debounce');
            const finishOld = async () => {
                h.reply(0, {Identity: text('Old'), DesktopEntry: text('obsolete')});
                await settled(old);
                eq(h.connects[0].signals.size, 0);
            };
            if (oldFirst) {
                await finishOld();
                eq(h.m._identities.size + h.m._desktopEntries.size, 0);
            }
            await h.fire(800);
            eq(h.calls.length, 2, 'one read per owner, no scan');
            h.reply(1, {Identity: text('New'), DesktopEntry: text('new-id')}, ':1.43');
            await tick();
            if (!oldFirst) await finishOld();
            eq(h.added.join(), NAME);
            eq(h.removed.length, 0, 'pending A was never published');
            eq(h.m._identities.get(NAME), 'New');
            eq(h.m._desktopEntries.get(NAME), 'new-id');
            eq(h.m._pendingProxies.size + h.timers.size, 0);
            eq(h.m._proxies.get(NAME), h.connects[1]);
            eq(h.calls.length, 2);
        }]),
        ['unit: delayed cleanup for A cannot remove B, other names still drain', async () => {
            const h = fixture();
            const other = `${NAME}.other`;
            await h.add({Identity: text('A')});
            await h.add({}, other);
            h.player.schedulePlayerRemoval(NAME);
            h.player.schedulePlayerRemoval(other);
            await h.fire(500);
            await h.change(':1.42', ':1.43');
            await h.fire(800);
            eq(h.calls.length, 3, 'B created once');
            h.reply(2, {Identity: text('B')}, ':1.43');
            await tick();
            for (const delay of [150, 100, 150, 100]) await h.fire(delay);
            h.budget(3);
            eq(h.m._identities.get(NAME), 'B');
            eq(h.connects[0].signals.size, 0);
            eq(h.connects[2].signals.size, 2);
            eq(h.m._proxies.has(other), false);
            eq(h.removed.join(), `${NAME},${other}`);
            eq(h.timers.size, 0);
        }],
        ['unit: repeated replacements coalesce, a filtered successor is never probed', async () => {
            const h = fixture();
            await h.change('', ':1.42');
            await h.change(':1.42', ':1.43');
            await h.change(':1.43', ':1.44');
            eq(h.timers.size, 1);
            await h.fire(800);
            h.budget(1);
            h.reply(0, {Identity: text('C')}, ':1.44');
            await tick();
            eq(h.m._identities.get(NAME), 'C');
            eq(h.added.join(), NAME);
            h.m._shouldIncludePlayer = () => false;
            await h.change(':1.44', ':1.45');
            await h.fire(800);
            h.budget(1);
            eq(h.m._proxies.size + h.timers.size, 0);
            eq(h.removed.join(), NAME);
        }],
        ['unit: handoff debounce is cancelled by pause, destroy or owner loss', async () => {
            for (const operation of ['pauseOperations', 'destroy', 'loss']) {
                const h = fixture();
                await h.change(':1.42', ':1.43');
                eq(h.m._addPlayerTimers.size, 1);
                if (operation === 'loss') await h.change(':1.43', '');
                else h.m[operation]();
                await h.fire(800);
                await h.fire(500);
                eq(h.calls.length + h.timers.size + h.m._addPlayerTimers.size, 0);
            }
        }],
        ['unit: pause or destroy makes both pending handoff replies inert', async () => {
            for (const operation of ['pauseOperations', 'destroy']) {
                const h = fixture();
                const old = h.player.addPlayer(NAME);
                await tick();
                await h.change(':1.42', ':1.43');
                await h.fire(800);
                eq(h.calls.length, 2);
                h.m[operation]();
                h.reply(1, {Identity: text('B')}, ':1.43');
                h.reply(0, new Error('owner gone'));
                await settled(old);
                eq(h.m._pendingProxies.size + h.m._proxies.size + h.m._identities.size, 0);
                h.budget(2);
                eq(h.added.length + h.warnings.length + h.removed.length, 0);
                eq(h.timers.size, 0);
            }
        }],
        ['unit: stale Position callbacks cannot overwrite replacement or stop its poll', async () => {
            const h = fixture();
            await h.add({Identity: text('A')});
            const old = h.m._proxies.get(NAME);
            old.get_cached_property = () => text('Playing');
            h.m._pollPlayerPosition(NAME);
            h.m._pollPlayerPosition(NAME);
            h.player._queryPositionAsync(NAME);
            eq(h.calls.length, 4);
            for (const call of h.calls.slice(1)) {
                eq(call.destination, ':1.42');
                eq(call.method, 'Get');
                eq(call.params.deepUnpack().join(), `${C.MPRIS_PLAYER_IFACE},Position`);
            }
            h.player.removePlayerSafe(NAME);
            eq(h.m._positionQueryAt.has(NAME), false, 'no per-name throttle inherited');
            const fresh = fakeProxy(':1.43');
            h.m._proxies.set(NAME, fresh);
            h.m._pollingPlayers.add(NAME);
            h.m._playerPositions.set(NAME, 123);
            const position = new GLib.Variant('(v)', [new GLib.Variant('x', 456)]);
            h.calls[1].cb(h.bus, new Error('org.freedesktop.DBus.Error.NameHasNoOwner'));
            eq(h.m._pollingPlayers.has(NAME), true, 'old NoOwner stopped new poll');
            for (const q of h.calls.slice(2)) {
                eq(q.method, 'Get');
                eq(q.params.deepUnpack()[1], 'Position');
                q.cb(h.bus, position);
                eq(h.m._playerPositions.get(NAME), 123, 'stale Position cached');
            }
            fresh.get_cached_property = () => text('Playing');
            h.m._pollPlayerPosition(NAME);
            h.calls[4].cb(h.bus, position);
            eq(h.m._playerPositions.get(NAME), 456, 'current Position accepted');
            h.m._pollPlayerPosition(NAME);
            h.calls[5].cb(h.bus, new Error('org.freedesktop.DBus.Error.NameHasNoOwner'));
            eq(h.m._pollingPlayers.has(NAME), false, 'current NoOwner still stops poll');
        }],
        ['unit: one bounded NO_AUTO_START GetAll of root, with exact signatures and signals', async () => {
            const h = fixture();
            await h.add({Identity: text('Example'), DesktopEntry: text('demo.desktop')});
            eq(h.calls.length, 1, 'must not issue sequential Gets');
            const q = h.calls[0];
            eq(q.method, 'GetAll');
            eq(q.iface, 'org.freedesktop.DBus.Properties');
            eq(q.path, C.MPRIS_PATH);
            eq(q.params.get_type_string(), '(s)');
            eq(q.params.deepUnpack().join(), C.MPRIS_IFACE);
            eq(q.replyType.dup_string(), '(a{sv})');
            eq(q.flags, Gio.DBusCallFlags.NO_AUTO_START);
            eq(q.timeout, C.DBUS_TIMEOUT);
            eq(h.m._identities.get(NAME), 'Example');
            eq(h.m._desktopEntries.get(NAME), 'demo.desktop');
            eq(h.added.join(), NAME);
            eq(h.connects[0].signals.size, 2);
            eq(h.m._pendingProxies.size, 0);
            eq(h.warnings.length, 0);
            h.player.removePlayerSafe(NAME);
            eq(h.connects[0].signals.size, 0);
        }],
        ['unit: optional DesktopEntry absent is silent, Identity remains available', async () => {
            const h = fixture();
            await h.add({Identity: text('Example')});
            eq(h.m._identities.get(NAME), 'Example');
            eq(h.m._desktopEntries.has(NAME), false);
            eq(h.warnings.length, 0, 'optional property is not a transport failure');
            eq(h.m._instanceMetadata.has(NAME), true);
        }],
        ['unit: missing, empty, nested and wrong string types never populate invalid cache entries', async () => {
            for (const invalid of [undefined, text(''), new GLib.Variant('o', '/Id'),
                new GLib.Variant('v', text('nested')), new GLib.Variant('i', 4)]) {
                const h = fixture();
                const props = invalid ? {Identity: invalid, DesktopEntry: invalid} : {};
                await h.add(props);
                eq(h.m._identities.get(NAME), 'Example.instance12', 'identity fallback');
                eq(h.m._desktopEntries.has(NAME), false);
                eq(h.warnings.length, 0);
                eq(h.added.length, 1);
            }
        }],
        ['unit: valid desktop entry independent of absent Identity', async () => {
            const h = fixture();
            await h.add({DesktopEntry: text('example-id')});
            eq(h.m._identities.get(NAME), 'Example.instance12');
            eq(h.m._desktopEntries.get(NAME), 'example-id');
            eq(h.warnings.length, 0);
        }],
        ['unit: real transport failures retain fallback and one warning per bus name', async () => {
            const h = fixture();
            for (const name of [NAME, NAME, `${C.MPRIS_PREFIX}.Second`]) {
                await h.add(new Error('simulated timeout'), name);
                eq(h.m._identities.get(name), name.slice(C.MPRIS_PREFIX.length + 1));
                eq(h.m._desktopEntries.has(name), false);
                eq(h.m._pendingProxies.size, 0);
                h.player.removePlayerSafe(name);
            }
            eq(h.calls.length, 3, 'no retries or extra Gets');
            eq(h.warnings.length, 2);
            eq(h.added.length, 3);
        }],
        ['unit: pause during root read drops unwired proxy, permits resume', async () => {
            const h = fixture();
            const old = h.player.addPlayer(NAME);
            await tick();
            h.m._operationsPaused = true;
            h.reply(0, {Identity: text('Stale')});
            await settled(old);
            eq(h.m._pendingProxies.size, 0);
            eq(h.m._proxies.size, 0);
            eq(h.m._proxySignals.size, 0);
            eq(h.m._identities.size, 0);
            eq(h.warnings.length + h.added.length + h.removed.length, 0);
            h.m._operationsPaused = false;
            await h.add({Identity: text('Fresh')});
            eq(h.m._identities.get(NAME), 'Fresh');
            eq(h.connects[1].signals.size, 2);
        }],
        ['unit: removal during GetAll releases pending immediately; old success cannot overwrite fresh owner', async () => {
            const h = fixture();
            const old = h.player.addPlayer(NAME);
            await tick();
            h.player.removePlayerSafe(NAME);
            eq(h.m._pendingProxies.size, 0, 'live name can be added again immediately');
            const fresh = fakeProxy(':1.43');
            h.player._createProxy = async () => fresh;
            await h.add({Identity: text('New'), DesktopEntry: text('new-id')}, NAME, fresh.g_name_owner);
            h.reply(0, {Identity: text('Stale')});
            await settled(old);
            eq(h.m._proxies.get(NAME), fresh);
            eq(h.m._identities.get(NAME), 'New');
            eq(h.m._desktopEntries.get(NAME), 'new-id');
            eq(h.added.length, 1);
            eq(h.removed.length, 1);
            eq(h.connects[0].signals.size, 0);
            eq(fresh.signals.size, 2);
        }],
        ['unit: stale transport failure does not unregister the pending replacement', async () => {
            const h = fixture();
            const old = h.player.addPlayer(NAME);
            await tick();
            h.player.removePlayerSafe(NAME);
            const fresh = h.player.addPlayer(NAME);
            await tick();
            eq(h.calls.length, 2);
            h.reply(0, new Error('old connection gone'));
            await settled(old);
            eq(h.m._pendingProxies.has(NAME), true);
            eq(h.m._proxies.get(NAME), h.connects[1]);
            eq(h.warnings.length, 0);
            h.reply(1, {Identity: text('Current')});
            await settled(fresh);
            eq(h.m._identities.get(NAME), 'Current');
            eq(h.m._pendingProxies.size, 0);
        }],
        ['unit: changed unique owner on same proxy invalidates old root properties', async () => {
            const h = fixture();
            const old = h.player.addPlayer(NAME);
            await tick();
            h.connects[0].g_name_owner = ':1.43';
            h.reply(0, {Identity: text('Stale'), DesktopEntry: text('obsolete')});
            await tick();
            eq(h.calls.length, 1, 'no extra call on owner loss');
            await settled(old);
            eq(h.m._identities.size + h.m._desktopEntries.size, 0);
            eq(h.connects[0].signals.size, 0);
            eq(h.m._pendingProxies.size + h.m._proxies.size, 0);
            eq(h.added.length + h.removed.length + h.warnings.length, 0);
        }],
        ['unit: failed second signal wiring detaches the first and drops pending', async () => {
            const h = fixture();
            const proxy = fakeProxy();
            const {connect} = proxy;
            proxy.connect = (name, cb) => {
                if (name === 'g-signal')
                    throw new Error('cannot wire Seeked');
                return connect(name, cb);
            };
            h.player._createProxy = async () => proxy;
            await h.add({Identity: text('Example')});
            eq(proxy.signals.size, 0);
            eq(h.m._proxies.size + h.m._pendingProxies.size, 0);
            eq(h.m._identities.size + h.m._desktopEntries.size + h.m._proxySignals.size, 0);
            eq(h.added.length + h.removed.length, 0);
        }],
        ['unit: removal before proxy creation finishes cannot replace another pending add', async () => {
            const h = fixture();
            let resolveOld;
            h.player._createProxy = () => new Promise(resolve => { resolveOld = resolve; });
            const old = h.player.addPlayer(NAME);
            h.player.removePlayerSafe(NAME);
            const fresh = fakeProxy(':1.43');
            h.player._createProxy = async () => fresh;
            const next = h.player.addPlayer(NAME);
            await tick();
            eq(h.calls.length, 1, 'new proxy is not blocked by the old create');
            resolveOld(fakeProxy());
            await settled(old);
            eq(h.m._pendingProxies.has(NAME), true);
            h.reply(0, {Identity: text('New')}, fresh.g_name_owner);
            await settled(next);
            eq(h.m._proxies.get(NAME), fresh);
            eq(h.m._pendingProxies.size, 0);
        }],
    ];
}
