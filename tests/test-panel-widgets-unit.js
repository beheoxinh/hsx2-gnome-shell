// Unit test: when the weather and Bluetooth widgets of the panel ask again and
// when their open popup follows. Runs the real methods on fakes (no network,
// no bluez, no shell).
import GLib from 'gi://GLib';

const DTP = 'modules/alienware-dash-to-panel@hsx2coder';

/** An instance of a widget class without its _init(), built with fakes for what the file imports. */
function widget(path, name, names, fields) {
    const src = new TextDecoder().decode(GLib.file_get_contents(`${DTP}/${path}`)[1]);
    const at = src.indexOf(`class ${name} extends St.Button {`);
    const body = src.slice(at, src.indexOf('\n  }', at) + 4);
    const Class = new Function(...Object.keys(names), `return (${body});`)(...Object.values(names));
    return Object.assign(Object.create(Class.prototype), {rebuilt: []}, fields, {
        _rebuildMenuItems(...args) { this.rebuilt.push(args); },
    });
}

const FORECAST = JSON.stringify({properties: {timeseries: [{
    time: '2027-01-02T12:00:00Z',
    data: {
        instant: {details: {air_temperature: 20, relative_humidity: 50, wind_speed: 1}},
        next_1_hours: {summary: {symbol_code: 'fair_day'}},
    },
}]}});

/**
 * The weather widget; answer(status, text) replies to the request it made, status 0 is "no network".
 * setCity(latitude) changes the location of GNOME Weather, run() fires the pending one-shot queries,
 * resume() is logind waking the machine up.
 */
function weather() {
    const timers = new Map();
    const requests = [];
    let last = 0;
    const session = {send_and_read_async: (msg, _prio, _cancellable, done) => requests.push({msg, done})};
    let city = null, cityChanged = () => {}, sleepSignal = () => {};
    const settings = {
        get_value: () => ({recursiveUnpack: () => city === null ? []
            : [['', ['', '', false, [[city * Math.PI / 180, 0.5]]]]]}),
        connect: (_signal, handler) => {
            cityChanged = handler;
            return 1;
        },
        disconnect() {},
    };
    const wx = widget('weather.js', 'WeatherStatus', {
        _weatherSettings: settings,
        Gio: {DBus: {system: {signal_subscribe: (...args) => {
            sleepSignal = args.at(-1);
            return 1;
        }}}, DBusSignalFlags: {}},
        Main: {},
        WX_POLL_SEC: 1800,
        St: {Button: class {}},
        GLib: {
            SOURCE_REMOVE: false,
            timeout_add: (_prio, ms, fn) => timers.set(++last, {ms, fn}) && last,
            timeout_add_seconds: () => 100,
            source_remove: id => timers.delete(id),
            Uri: {parse: url => url},
        },
        Soup: {Message: class {
            request_headers = {append() {}};
            status_code = 0;
            constructor({uri}) { this.uri = uri; }
        }},
        _session_: () => session,
        _decoder: {decode: text => text},
        _symbol: () => ({e: '', d: ''}),
        _apparent: t => t,
        logError() {},
        TAG: '', WX_RETRY_SEC: 60,
    }, {
        _lat: 1, _lon: 1, _initQueryTimeoutId: 0, _cancellable: {is_cancelled: () => false},
        _updateDisplay() {},
    });
    const answer = (status, text) => {
        const {msg, done} = requests.shift();
        msg.status_code = status;
        done({send_and_read_finish() {
            if (!status) throw new Error('no network');
            return {get_data: () => text};
        }}, null);
    };
    const setCity = latitude => {
        city = latitude;
        cityChanged();
    };
    const run = () => {
        for (const [id, timer] of [...timers]) {
            timers.delete(id);
            timer.fn();
        }
    };
    const resume = () => sleepSignal(null, null, null, null, null, new GLib.Variant('(b)', [false]));
    /** Latitudes of the forecasts being asked for, 'where am I' for the IP lookup. */
    const asked = () => requests.map(({msg}) => /lat=([\d.]+)/.exec(msg.uri)?.[1] ?? 'where am I')
        .map(lat => Number(lat) ? `${Math.round(Number(lat))}` : lat).join();
    return {wx, timers, requests, answer, setCity, run, resume, asked};
}

function bluetooth(names = {}) {
    return widget('bluetoothStatus.js', 'BluetoothStatus', {
        St: {Button: class {}},
        parseManagedObjects: reply => reply,
        ...names,
    }, {_btPowered: true, _devices: [], menu: {isOpen: true}, _updateUI() {}});
}
/** The Bluetooth widget connected to a bluez that reply() answers for; vanish() and appear() are the bus. */
function bluez() {
    const calls = [];
    const bus = {};
    const proxy = {
        get_connection: () => ({signal_subscribe: () => 1}),
        call: (_method, _params, _flags, _timeout, _cancellable, done) => calls.push(done),
    };
    const bt = bluetooth({
        Gio: {
            DBusProxy: {
                new_for_bus: (...args) => args.at(-1)(null, null),
                new_for_bus_finish: () => proxy,
            },
            BusType: {}, DBusProxyFlags: {}, DBusSignalFlags: {}, DBusCallFlags: {}, BusNameWatcherFlags: {},
            bus_watch_name_on_connection: (_connection, _name, _flags, appeared, vanished) => {
                Object.assign(bus, {appear: appeared, vanish: vanished});
                return 1;
            },
        },
        GLib: {SOURCE_CONTINUE: true, timeout_add_seconds: () => 1},
        logError() {},
        TAG: '', BLUEZ_SERVICE: 'org.bluez', BLUEZ_ROOT: '/', DBUS_OM_IFACE: '', CALL_TIMEOUT: 5000,
        POLL_INTERVAL_SEC: 60,
    });
    let asked = 0;
    Object.assign(bt, {_cancellable: {is_cancelled: () => false}, _schedulePoll: () => asked++});
    const reply = result => calls.shift()({call_finish() {
        if (result instanceof Error)
            throw result;
        return result;
    }}, null);
    return {bt, bus, reply, scheduled: () => asked};
}
const mouse = battery => ({powered: true, devices: [{objPath: '/m', name: 'Mouse', battery, iconName: 'i'}]});

export function run({assertEqual}) {
    return [
        ['unit: weather without an answer is asked again after a minute, until one comes', () => {
            const {wx, timers, requests, answer} = weather();
            wx._execQuery();
            answer(0);
            assertEqual([...timers.values()].map(t => t.ms).join(), '60000', 'waiting');
            const [[id, retry]] = timers;
            timers.delete(id);
            retry.fn();
            assertEqual(requests.length, 1, 'asked again');
            answer(200, FORECAST);
            assertEqual(timers.size, 0, 'waiting after an answer');
            assertEqual(wx._weather.temp, 20, 'temperature');
        }],
        ['unit: a weather server that refuses is not asked every minute', () => {
            const {wx, timers, answer} = weather();
            wx._execQuery();
            answer(403, '');
            assertEqual(timers.size, 0, 'waiting');
        }],
        ['unit: the open weather popup shows the forecast that just came in', () => {
            const {wx, answer} = weather();
            for (const isOpen of [false, true]) {
                wx.menu = {isOpen};
                wx._execQuery();
                answer(200, FORECAST);
                assertEqual(wx.rebuilt.length, isOpen ? 1 : 0, `rows built, open: ${isOpen}`);
            }
        }],
        ['unit: the open Bluetooth popup follows a device change, and only a change', () => {
            const bt = bluetooth();
            bt._applyObjects(mouse(80));
            bt._applyObjects(mouse(80));
            assertEqual(JSON.stringify(bt.rebuilt), '[[false]]', 'connected, then the same again');
            bt._applyObjects(mouse(79));
            bt._applyObjects({powered: false, devices: []});
            assertEqual(bt.rebuilt.length, 3, 'battery, then off');
            bt.menu.isOpen = false;
            bt._applyObjects(mouse(79));
            assertEqual(bt.rebuilt.length, 3, 'closed');
        }],
        ['unit: Bluetooth shows off when bluez leaves the bus, not when one call times out', () => {
            const {bt, bus, reply, scheduled} = bluez();
            bt._connectAndPoll();
            reply(mouse(80));
            bt._poll();
            reply(new Error('Timeout was reached'));
            assertEqual(`${bt._btPowered} ${bt._devices.length}`, 'true 1', 'after a timeout');
            bus.appear();
            assertEqual(scheduled(), 0, 'bluez that was there all along');
            bus.vanish();
            assertEqual(`${bt._btPowered} ${bt._devices.length}`, 'false 0', 'bluez is gone');
            assertEqual(bt.rebuilt.length, 2, 'the open popup follows');
            bus.appear();
            assertEqual(scheduled(), 1, 'bluez is back: asked again');
        }],
        ['unit: a new city is shown without a rebuild, also while a request is out', () => {
            const {wx, answer, setCity, run, asked} = weather();
            wx._lat = wx._lon = null;
            setCity(10);
            wx._execQuery();
            assertEqual(asked(), '10', 'first city');
            setCity(50);
            run();
            answer(200, FORECAST);
            assertEqual(wx._weather, undefined, 'the forecast of the old city is not shown');
            run();
            assertEqual(asked(), '50', 'the new city');
            answer(200, FORECAST);
            setCity(50);
            assertEqual(asked(), '', 'the same city written again');
        }],
        ['unit: an IP location that comes late does not replace the chosen city', () => {
            const {wx, answer, setCity, run, asked} = weather();
            wx._lat = wx._lon = null;
            wx._execQuery();
            assertEqual(asked(), 'where am I', 'no city set');
            setCity(50);
            run();
            answer(200, JSON.stringify({lat: 10, lon: 10}));
            assertEqual(`${asked()} then ${Math.round(wx._lat)}`, '50 then 50', 'requests, latitude');
        }],
        ['unit: after sleep, old weather is asked again at once and fresh weather is not', () => {
            const {wx, resume, run, asked} = weather();
            wx._watchResume();
            wx._askedAt = Date.now() - 60e3;
            resume();
            run();
            assertEqual(asked(), '', 'a minute old');
            wx._askedAt = Date.now() - 31 * 60e3;
            resume();
            run();
            assertEqual(asked(), '1', 'half an hour old');
        }],
        ['unit: weather without an answer waits twice as long each time, up to the poll interval', () => {
            const {wx, timers, answer, run} = weather();
            const waiting = () => [...timers.values()].map(t => t.ms / 1000).join();
            const waits = [];
            wx._execQuery();
            for (let i = 0; i < 7; i++) {
                answer(0);
                waits.push(waiting());
                run();
            }
            assertEqual(waits.join(), '60,120,240,480,960,1800,1800', 'seconds waited');
            answer(403, '');
            wx._execQuery();
            answer(0);
            assertEqual(waiting(), '60', 'the server answered in between');
        }],
        ['unit: after sleep a request without an answer is tried at once, then after a minute again', () => {
            const {wx, timers, answer, run, resume, asked} = weather();
            const waiting = () => [...timers.values()].map(t => t.ms / 1000).join();
            wx._watchResume();
            wx._execQuery();
            answer(0);
            run();
            answer(0);
            assertEqual(waiting(), '120', 'before sleep');
            resume();
            assertEqual(waiting(), '3', 'after waking');
            run();
            assertEqual(asked(), '1', 'asked again');
            answer(0);
            assertEqual(waiting(), '60', 'still no network');
        }],
    ];
}
