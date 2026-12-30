import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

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
    constructor(bus = Gio.DBus.session) {
        this._bus = bus;
    }

    createCancellable() {
        return new Gio.Cancellable();
    }

    _call(method, params, replyType, cancellable) {
        return new Promise((resolve, reject) => {
            this._bus.call(NAME, PATH, NAME, method, params, new GLib.VariantType(replyType),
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
