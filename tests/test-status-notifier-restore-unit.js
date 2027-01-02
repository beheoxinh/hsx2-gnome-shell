// Unit: real watcher lifecycle with a deferred session bus and no Shell, UI or services.
import GLib from 'gi://GLib';

const ROOT = 'modules/alienware-topbar@hsx2coder/subsystems/appindicator';
const SERVICE = 'org.example.Indicator';
const PATH = '/StatusNotifierItem';
const A = ['/A', ':1.1', '/A'];
const B = ['/B', ':1.2', '/B'];
const NAMED = [SERVICE, ':1.3', PATH];

function source(file) {
    const [, bytes] = GLib.file_get_contents(`${ROOT}/${file}.js`);
    return new TextDecoder().decode(bytes);
}

function setup() {
    const pending = [], warnings = [], debugs = [], errors = [], icons = [], signals = [];
    const instances = [], actors = [];
    const Main = {sessionMode: {isLocked: false}};
    const session = {
        own_name() {}, unown_name() {},
        call(_dest, _path, _iface, method, params, _reply, _flags, _timeout, _cancel, callback) {
            const [name] = params.deepUnpack();
            const result = owner => {
                if (owner instanceof Error)
                    throw owner;
                return {deepUnpack: () => [method === 'NameHasOwner' ? Boolean(owner) : owner]};
            };
            if (callback) {
                pending.push({name, reply: owner => callback({call_finish: () => result(owner)}, null)});
                return undefined;
            }
            return new Promise((resolve, reject) => {
                pending.push({name, reply: owner => owner instanceof Error ? reject(owner) : resolve(result(owner))});
            });
        },
    };
    const Gio = {
        IOErrorEnum: {CANCELLED: 1}, DBusError: {NAME_HAS_NO_OWNER: 2},
        DBus: {session}, DBusCallFlags: {NONE: 0}, BusNameOwnerFlags: {NONE: 0},
        Cancellable: class {
            cancel() { this.dead = true; }
            is_cancelled() { return !!this.dead; }
        },
        DBusExportedObject: {wrapJSObject: () => ({
            export() {}, unexport() {}, run_dispose() {}, emit_property_changed() {},
            emit_signal(name) { signals.push(name); },
        })},
    };
    const BUS_ADDRESS_REGEX = /([a-zA-Z0-9._-]+\.[a-zA-Z0-9.-]+)|(:[0-9]+\.[0-9]+)$/;
    const idSource = source('util').match(/export function indicatorId[^]*?\n}/)[0];
    const Util = {
        indicatorId: new Function('BUS_ADDRESS_REGEX', `${idSource.slice(7)}; return indicatorId;`)(BUS_ADDRESS_REGEX),
        Logger: {debug: msg => debugs.push(msg), warn: msg => warnings.push(msg)},
        waitForStartupCompletion: async () => {}, destroyDefaultTheme() {},
    };
    class Indicator {
        constructor(service, busName, objPath) {
            this.busName = busName;
            this.uniqueId = Util.indicatorId(service, busName, objPath);
            instances.push(this);
            this.resets = 0;
            this.destroyCalls = 0;
        }
        connect(name, cb) {
            if (name === 'destroy')
                this.onDestroy = cb;
            else if (name === 'name-owner-changed')
                this.ownerChanged = cb;
        }
        reset() { this.resets++; }
        destroy() {
            this.destroyCalls++;
            if (!this.dead) {
                this.dead = true;
                this.onDestroy();
            }
        }
        get hasNameOwner() {
            if (this.dead)
                throw new Error('disposed proxy read by delayed owner callback');
            return false;
        }
    }
    const proxy = {destroy() {}};
    const timeouts = [];
    const mocks = {
        Main, Gio, GLib, Util, Interfaces: {}, isLockAnimating: () => false,
        AppIndicator: {AppIndicator: Indicator, AppIndicatorProxy: proxy},
        DBusMenu: {DBusClient: proxy}, DBusProxy: proxy,
        DBusUtils: {BUS_ADDRESS_REGEX, getUniqueBusName: async bus => bus.owner},
        IndicatorStatusIcon: {
            IndicatorStatusIcon: class {
                constructor(item) {
                    this.item = item;
                    this.destroyCalls = 0;
                    actors.push(this);
                }
                destroy() { this.destroyCalls++; }
            },
            addIconToPanel: icon => icons.push(icon.item),
        },
        logError: e => errors.push(e),
        PromiseUtils: {
            TimeoutPromise: class {
                constructor() { return new Promise(resolve => timeouts.push(resolve)); }
            },
            TimeoutSecondsPromise: class {
                constructor() { return new Promise(() => {}); } // no real analyzer on cold enable
            },
        },
    };
    const code = source('statusNotifierWatcher').replace(/^import .*$/gm, '')
        .replace(/^Gio\._promisify.*$/gm, '').replace(/^export /gm, '')
        .replace('import.meta.url', '"file:///fake"');
    const Watcher = new Function(...Object.keys(mocks), `${code}\nreturn StatusNotifierWatcher;`)(...Object.values(mocks));
    const seek = Watcher.prototype._seekStatusNotifierItems;
    Watcher.prototype._seekStatusNotifierItems = function () {
        this.done = seek.call(this);
        return this.done;
    };
    const enable = () => {
        Main.sessionMode.isLocked = false;
        return new Watcher(null, {});
    };
    const stop = (watcher, locked = true) => {
        Main.sessionMode.isLocked = locked;
        watcher.destroy();
    };
    const unlock = async (...items) => {
        const first = enable();
        for (const item of items)
            await first._ensureItemRegistered(...item);
        stop(first);
        icons.length = signals.length = 0;
        return enable();
    };
    return {pending, warnings, debugs, icons, signals, errors, timeouts, Util, enable, stop, unlock,
        instances, actors, panel: mocks.IndicatorStatusIcon};
}

async function request(watcher, [service, owner]) {
    const replies = [];
    await watcher.RegisterStatusNotifierItemAsync([service], {
        get_sender: () => owner, get_connection: () => ({owner}),
        return_value() { replies.push('success'); },
        return_dbus_error() { replies.push('error'); },
    });
    return replies.join();
}

async function register(watcher, item) {
    const reply = await request(watcher, item);
    if (reply !== 'success')
        throw new Error(`expected one successful reply, got ${reply}`);
}

export function run({assertEqual: eq}) {
    return [
        ['unit: re-lock during owner lookup retains the whole tail, not just live icons', async () => {
            const h = setup();
            const old = await h.unlock(A, B);
            const stale = h.pending.shift();
            await register(old, A);
            stale.reply(A[1]);
            await Promise.resolve();
            eq(h.pending.length, 1, 'B owner lookup has started');
            const interrupted = h.pending.shift();
            h.stop(old);
            const next = h.enable();
            interrupted.reply(B[1]);
            await old.done;
            eq(h.pending.length, 1, 'next watcher starts its own lookup');
            h.pending.shift().reply(A[1]);
            // Let all resolved startup and registration promises drain.
            await new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            }));
            eq(h.pending.length, 1, 'B still pending after relock');
            h.pending.shift().reply(B[1]);
            await next.done;
            eq(next.RegisteredStatusNotifierItems.join(), ':1.1@/A,:1.2@/B');
            eq(h.icons.length, 3, 'one live before relock and two after');
            eq(h.warnings.length, 0);
        }],
        ['unit: re-lock before first lookup completes preserves the current lookup and unvisited tail', async () => {
            const h = setup();
            const old = await h.unlock(A, B);
            const stale = h.pending.shift();
            h.stop(old);
            stale.reply(A[1]);
            await old.done;
            eq(h.icons.length, 0, 'late success cannot add a stale icon');
            const next = h.enable();
            eq(h.pending.length, 1, 'current lookup survived cancellation');
            h.pending.shift().reply(null);
            await Promise.resolve();
            eq(h.pending.length, 1, 'unvisited B survived cancellation');
            h.pending.shift().reply(B[1]);
            await next.done;
            eq(next.RegisteredStatusNotifierItems.join(), ':1.2@/B');
            eq(h.icons.length, 1);
        }],
        ['unit: lock while waiting for startup preserves the new indicator and remaining lookups', async () => {
            const h = setup();
            const w = await h.unlock(A, B);
            let release;
            h.Util.waitForStartupCompletion = () => new Promise(resolve => { release = resolve; });
            h.pending.shift().reply(A[1]);
            await Promise.resolve();
            eq(w.RegisteredStatusNotifierItems.length, 0, 'pending is private until panel attach');
            h.stop(w);
            release();
            await w.done;
            eq(h.signals.includes('StatusNotifierItemUnregistered'), false, 'no unregistration of pending item');
            eq(h.icons.length, 0);
            eq(h.errors.length, 0);
            const next = h.enable();
            eq(h.pending.length, 1);
            h.pending.shift().reply(null);
            await Promise.resolve();
            eq(h.pending.length, 1, 'unvisited owner lookup after startup cancellation');
            h.Util.waitForStartupCompletion = async () => {};
            h.pending.shift().reply(B[1]);
            await next.done;
            eq(h.icons.length, 1);
            eq(h.icons[0].busName, B[1]);
        }],
        ['unit: live registration wins during lookup without warning, reset or duplicate panel signal', async () => {
            const h = setup();
            const w = await h.unlock(A);
            await register(w, A);
            h.pending.shift().reply(A[1]);
            await w.done;
            eq(h.icons.length, 1);
            eq(h.icons[0].resets, 0);
            eq(h.signals.filter(s => s === 'StatusNotifierItemRegistered').length, 1);
            eq(h.warnings.length, 0, 'restore must be idempotent');
            await register(w, A);
            eq(h.icons[0].resets, 1, 'actual client re-registration still resets');
            await w._registerItem(...A);
            eq(h.warnings.length, 0, 'duplicate registration is not a journal warning');
            eq(h.debugs.filter(m => m.includes('already registered')).length, 1,
                'duplicate registration stays traceable at debug level');
        }],
        ['unit: new service owner wins over parked metadata even if old connection remains alive', async () => {
            const h = setup();
            const w = await h.unlock(NAMED);
            const query = h.pending.shift();
            query.reply(':1.4');
            await w.done;
            eq(h.icons.length, 0, 'no old proxy and no implicit registration for new owner');
            eq(query.name, SERVICE);
            await register(w, [SERVICE, ':1.4']);
            eq(h.icons[0].busName, ':1.4');
        }],
        ['unit: live new owner survives a stale lookup and a second lock', async () => {
            const h = setup();
            const old = await h.unlock(NAMED);
            await register(old, [SERVICE, ':1.4']);
            h.stop(old);
            const next = h.enable();
            h.pending.shift().reply(':1.3');
            await old.done;
            h.pending.shift().reply(':1.4');
            await next.done;
            eq(h.icons.length, 2);
            eq(h.icons[1].busName, ':1.4');
            eq(h.pending.length, 0, 'exactly one parked record per id');
        }],
        ['unit: service changes owner while old icon awaits startup; only current owner emits', async () => {
            const h = setup();
            const w = await h.unlock(NAMED);
            let release;
            h.Util.waitForStartupCompletion = () => new Promise(resolve => { release = resolve; });
            h.pending.shift().reply(':1.3');
            await Promise.resolve();
            h.Util.waitForStartupCompletion = async () => {};
            await register(w, [SERVICE, ':1.4']);
            release();
            await w.done;
            eq(h.icons.length, 1);
            eq(h.icons[0].busName, ':1.4', 'no reset of dead owner');
            eq(h.signals.filter(s => s === 'StatusNotifierItemRegistered').length, 1);
            eq(w.RegisteredStatusNotifierItems.join(), SERVICE);
        }],
        ['unit: delayed owner loss cannot touch the disposed proxy after a client changes owner', async () => {
            const h = setup();
            const w = await h.unlock(NAMED);
            h.pending.shift().reply(NAMED[1]);
            await w.done;
            const timeout = h.icons[0].ownerChanged();
            await register(w, [SERVICE, ':1.4']);
            h.timeouts.shift()();
            await timeout;
            eq(h.errors.length, 0, 'timeout must compare instance before reading old owner');
            eq(h.icons[0].dead, true);
            eq(h.icons[1].busName, ':1.4');
            eq(w.RegisteredStatusNotifierItems.join(), SERVICE);
        }],
        ['unit: real disable cancels pending owner lookup and never re-parks its late reply', async () => {
            const h = setup();
            const w = await h.unlock(A, B);
            h.stop(w, false);
            h.pending.shift().reply(A[1]);
            await w.done;
            const next = h.enable();
            eq(h.pending.length, 0);
            eq(next.RegisteredStatusNotifierItems.length, 0);
            eq(h.icons.length, 0);
            eq(h.errors.length, 0);
        }],
        ['unit: publishing A never exposes pending B, even if B later fails to attach', async () => {
            const h = setup();
            const w = h.enable();
            const starts = [], snapshots = [], gets = [];
            h.Util.waitForStartupCompletion = () => new Promise(resolve => starts.push(resolve));
            w._dbusImpl.emit_property_changed = (_key, value) => snapshots.push(value.deepUnpack().join());
            const attach = h.panel.addIconToPanel;
            h.panel.addIconToPanel = icon => {
                gets.push(w.RegisteredStatusNotifierItems.join());
                if (icon.item.busName === B[1])
                    throw new Error('cannot attach B');
                attach(icon);
            };
            const a = request(w, A);
            const b = request(w, B);
            eq(starts.length, 2, 'both IDs await startup');
            const before = w.RegisteredStatusNotifierItems.join();
            starts.shift()();
            eq(await a, 'success');
            const during = w.RegisteredStatusNotifierItems.join();
            starts.shift()();
            eq(await b, 'error');
            eq(snapshots.join('|'), ':1.1@/A', 'only A announced, no ghost ID or duplicate update');
            eq(before, '', 'GET while both are pending');
            eq(during, ':1.1@/A', 'GET after A and before B');
            eq(gets.join('|'), '|:1.1@/A', 'not visible until addIconToPanel returns');
            eq(w.RegisteredStatusNotifierItems.join(), ':1.1@/A');
            eq(h.signals.filter(s => s === 'StatusNotifierItemRegistered').length, 1);
            eq(h.signals.includes('StatusNotifierItemUnregistered'), false, 'B never published');
            eq(h.icons.length, 1);
        }],
        ['unit: synchronous destroy inside registration signal unregisters once without a second property update', async () => {
            const h = setup();
            const w = h.enable();
            const snapshots = [];
            let duringSignal;
            w._dbusImpl.emit_property_changed = (_key, value) => snapshots.push(value.deepUnpack());
            w._dbusImpl.emit_signal = name => {
                h.signals.push(name);
                if (name === 'StatusNotifierItemRegistered') {
                    duringSignal = w.RegisteredStatusNotifierItems.join();
                    h.icons[0].destroy();
                }
            };
            eq(await request(w, A), 'error');
            eq(duringSignal, ':1.1@/A', 'visible before the signal');
            eq(h.signals.filter(s => s.startsWith('StatusNotifierItem')).join(),
                'StatusNotifierItemRegistered,StatusNotifierItemUnregistered');
            eq(snapshots.length, 1, 'outer registration must not notify again');
            eq(snapshots[0].length, 0);
            eq(w.RegisteredStatusNotifierItems.length, 0);
            eq(h.instances[0].destroyCalls, 1);
        }],
        ['unit: startup failure rolls back A, allows B to restore and A to retry', async () => {
            const h = setup();
            const w = await h.unlock(A, B);
            const i = h.instances.length;
            h.Util.waitForStartupCompletion = async () => { throw new Error('startup failed'); };
            h.pending.shift().reply(A[1]);
            await new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            }));
            h.Util.waitForStartupCompletion = async () => {};
            eq(h.pending.length, 1, 'B must still be attempted');
            h.pending.shift().reply(B[1]);
            await w.done;
            eq(w.RegisteredStatusNotifierItems.join(), ':1.2@/B', 'no ghost A');
            eq(h.instances[i].destroyCalls, 1);
            eq(h.signals.includes('StatusNotifierItemUnregistered'), false, 'never announced A');
            await register(w, A);
            eq(h.icons.length, 2);
            eq(h.icons[1].busName, A[1]);
        }],
        ['unit: panel failure tears down an unattached actor and indicator exactly once and permits retry', async () => {
            const h = setup();
            const w = h.enable();
            const attach = h.panel.addIconToPanel;
            h.panel.addIconToPanel = () => { throw new Error('panel refused icon'); };
            eq(await request(w, A), 'error');
            eq(w.RegisteredStatusNotifierItems.length, 0);
            eq(h.instances[0].destroyCalls, 1);
            eq(h.actors[0].destroyCalls, 1);
            eq(h.signals.includes('StatusNotifierItemRegistered'), false);
            h.panel.addIconToPanel = attach;
            await register(w, A);
            eq(h.icons.length, 1);
            eq(h.icons[0].busName, A[1]);
        }],
        ['unit: icon constructor failure does not leave a reset-only registration', async () => {
            const h = setup();
            const w = h.enable();
            const Icon = h.panel.IndicatorStatusIcon;
            h.panel.IndicatorStatusIcon = class {
                constructor() { throw new Error('icon construction failed'); }
            };
            eq(await request(w, A), 'error');
            eq(w.RegisteredStatusNotifierItems.length, 0);
            eq(h.instances[0].destroyCalls, 1);
            eq(h.signals.includes('StatusNotifierItemUnregistered'), false);
            h.panel.IndicatorStatusIcon = Icon;
            await register(w, A);
            eq(h.icons.length, 1);
        }],
        ['unit: concurrent clients share the attached icon and survive a property-notify error', async () => {
            const h = setup();
            const w = h.enable();
            w._dbusImpl.emit_property_changed = () => { throw new Error('property failed'); };
            const replies = await Promise.all([request(w, A), request(w, A)]);
            eq(replies.join(), 'success,success');
            eq(h.icons.length, 1);
            eq(h.instances[0].resets, 0);
            eq(h.instances[0].destroyCalls, 0);
            eq(h.warnings.length, 1);
            eq(h.signals.filter(s => s === 'StatusNotifierItemRegistered').length, 1);
        }],
        ['unit: signal failure does not roll back a published icon or attach a second one', async () => {
            const h = setup();
            const w = h.enable();
            w._dbusImpl.emit_signal = () => { throw new Error('signal failed'); };
            await register(w, A);
            eq(w.RegisteredStatusNotifierItems.length, 1);
            eq(h.actors[0].destroyCalls, 0);
            eq(h.instances[0].destroyCalls, 0);
            eq(h.warnings.length, 1, 'notification error remains visible');
            await register(w, A);
            eq(h.icons.length, 1);
            eq(h.icons[0].resets, 1);
        }],
        ['unit: disable after ensure resolves but before return_value replies exactly once with error', async () => {
            const h = setup();
            const w = h.enable();
            await register(w, A);
            const reply = request(w, A); // existing owner: reset returns an already resolved promise
            h.stop(w, false);
            eq(await reply, 'error');
            eq(h.errors.length, 0, 'expected shutdown is not a logged failure');
        }],
        ['unit: a second client request for a pending registration shares startup failure', async () => {
            const h = setup();
            const w = h.enable();
            let fail;
            h.Util.waitForStartupCompletion = () => new Promise((_, reject) => { fail = reject; });
            const first = request(w, A);
            const second = request(w, A);
            fail(new Error('not ready'));
            eq((await Promise.all([first, second])).join(), 'error,error');
            eq(w.RegisteredStatusNotifierItems.length, 0);
            eq(h.instances.length, 1);
            eq(h.instances[0].destroyCalls, 1);
        }],
        ['unit: stale startup failure cannot roll back or acknowledge the replacement owner', async () => {
            const h = setup();
            const w = h.enable();
            let fail;
            h.Util.waitForStartupCompletion = () => new Promise((_, reject) => { fail = reject; });
            const old = request(w, NAMED);
            await Promise.resolve();
            h.Util.waitForStartupCompletion = async () => {};
            await register(w, [SERVICE, ':1.4']);
            fail(new Error('previous owner left'));
            eq(await old, 'error');
            eq(h.instances[0].destroyCalls, 1);
            eq(h.instances[1].destroyCalls, 0);
            eq(h.icons.length, 1);
            eq(w.RegisteredStatusNotifierItems.join(), SERVICE);
            eq(h.signals.filter(s => s === 'StatusNotifierItemRegistered').length, 1);
        }],
        ['unit: stale startup success cannot acknowledge a different live owner', async () => {
            const h = setup();
            const w = h.enable();
            let release;
            h.Util.waitForStartupCompletion = () => new Promise(resolve => { release = resolve; });
            const old = request(w, NAMED);
            await Promise.resolve();
            h.Util.waitForStartupCompletion = async () => {};
            await register(w, [SERVICE, ':1.4']);
            release();
            eq(await old, 'error');
            eq(h.icons.length, 1);
            eq(h.icons[0].busName, ':1.4');
            eq(w.RegisteredStatusNotifierItems.join(), SERVICE);
        }],
        ['unit: failed lookup skips departed item and continues restoring live path', async () => {
            const h = setup();
            const w = await h.unlock(A, B);
            h.pending.shift().reply(new Error('owner gone'));
            await Promise.resolve();
            const query = h.pending.shift();
            eq(query.name, B[1]);
            query.reply(B[1]);
            await w.done;
            eq(w.RegisteredStatusNotifierItems.join(), ':1.2@/B');
            eq(h.icons.length, 1);
            eq(h.warnings.length, 0);
        }],
    ];
}
