import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

const NAME = 'org.gnome.Mutter.DisplayConfig';
const PATH = '/org/gnome/Mutter/DisplayConfig';
const STATE_TYPE = '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})';

function properties(values) {
    return Object.fromEntries(Object.entries(values).map(([key, value]) => {
        const type = key === 'monitors-for-lease' ? 'a(ssss)' :
            typeof value === 'boolean' ? 'b' : 'u';
        return [key, new GLib.Variant(type, value)];
    }));
}

export class DisplayConfigTransport {
    constructor(bus = Gio.DBus.session, options = {}) {
        this._bus = bus;
        this._options = options;
    }

    watchConfirmation() {
        return this._options.watchConfirmation();
    }

    settle(cancellable) {
        const clock = this._options.clock ?? {
            add: fn => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => { fn(); return GLib.SOURCE_REMOVE; }),
            remove: id => GLib.source_remove(id),
        };
        return new Promise(resolve => {
            if (cancellable.is_cancelled()) {
                resolve();
                return;
            }
            let signal = 0;
            let source = 0;
            const done = () => {
                if (source)
                    clock.remove(source);
                if (signal)
                    GObject.Object.prototype.disconnect.call(cancellable, signal);
                source = 0; signal = 0;
                resolve();
            };
            source = clock.add(() => { source = 0; done(); });
            // Generic GObject signals permit disconnect inside the handler;
            // Gio.Cancellable's dedicated connect/disconnect API would deadlock.
            signal = GObject.Object.prototype.connect.call(cancellable, 'cancelled', done);
        });
    }

    async canRecover(cancellable) {
        if (!this._options.isSessionActive?.())
            return false;
        try {
            const [power] = await this._call('Get', new GLib.Variant('(ss)',
                [NAME, 'PowerSaveMode']), '(v)', cancellable, this._bus,
            'org.freedesktop.DBus.Properties');
            const [closed] = await this._call('Get', new GLib.Variant('(ss)',
                ['org.freedesktop.UPower', 'LidIsClosed']), '(v)', cancellable,
            this._options.systemBus ?? Gio.DBus.system, 'org.freedesktop.DBus.Properties',
            'org.freedesktop.UPower', '/org/freedesktop/UPower');
            return power === 0 && closed === false && this._options.isSessionActive();
        } catch (_e) {
            return false;
        }
    }

    createCancellable() {
        return new Gio.Cancellable();
    }

    _call(method, params, replyType, cancellable, bus = this._bus, iface = NAME, name = NAME, path = PATH) {
        return new Promise((resolve, reject) => {
            bus.call(name, path, iface, method, params, new GLib.VariantType(replyType),
                Gio.DBusCallFlags.NONE, 10000, cancellable, (bus, result) => {
                    try {
                        resolve(bus.call_finish(result).recursiveUnpack());
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    read(cancellable) {
        return this._call('GetCurrentState', null, STATE_TYPE, cancellable);
    }

    apply(serial, method, plan, cancellable) {
        const logicals = plan.logicals.map(l => [...l.slice(0, 5),
            l[5].map(([connector, mode, props]) => [connector, mode, properties(props)])]);
        const params = new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
            [serial, method, logicals, properties(plan.properties)]);
        return this._call('ApplyMonitorsConfig', params, '()', cancellable);
    }
}
