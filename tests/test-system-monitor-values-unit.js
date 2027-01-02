// Unit test: what System Monitor shows against what its sources say. Runs the
// real element classes with fake counters (no libgtop, NetworkManager or shell).
import GLib from 'gi://GLib';

const SYSMON = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';
const label = () => ({text: ''});

/** What the real ElementBase gives a subclass, without actors. */
class ElementBase {
    constructor(extension, props) {
        Object.assign(this, {
            extension, tip_vals: [], vals: [], tipUnits: [], _lastInterval: 2000, menu_visible: true,
            actor: {visible: false, connect() {}},
            text_items: Array.from({length: 6}, label),
            menu_items: Array.from({length: 6}, label),
            menu_item_labels: Array.from({length: 4}, label),
        }, props);
    }
    tip_format() {}
    _setTipUnit(i, unit) { this.tipUnits[i] = unit; }
    update() { this.refresh(); this._apply(); }
    _stopUpdates() { this._disposed = true; }
    destroy() { this._stopUpdates(); }
}

/** The real classes, on fakes: clock.us, files {path: text}, gtop (the counters). */
function load({clock = {us: 1e9}, files = {}, gtop = {}} = {}) {
    const src = new TextDecoder().decode(GLib.file_get_contents(SYSMON)[1]);
    const upTo = (from, end) => {
        const at = src.indexOf(from);
        const m = end.exec(src.slice(at));
        return src.slice(at, at + m.index + m[0].length);
    };
    const classes = ['CpuFreqSampler', 'smStyleManager', 'Cpu', 'Disk', 'Freq', 'Net', 'Fan', 'Gpu'];
    const file = path => ({
        load_contents_async: (_c, done) => {
            const answer = () => done({
                load_contents_finish: () => {
                    if (!(path in files))
                        throw Object.assign(new Error('not found'), {matches: () => false});
                    return [true, files[path]];
                },
            }, null);
            // files.later, when set, holds the reads until the test runs them
            if (files.later)
                files.later.push(answer);
            else
                answer();
        },
    });
    const timers = new Map();
    let lastTimer = 0;
    const names = {
        ElementBase,
        GLib: {
            get_monotonic_time: () => clock.us, idle_add: () => 1, file_test: () => true, FileTest: {},
            SOURCE_REMOVE: false,
            timeout_add: (_priority, ms, tick) => {
                timers.set(++lastTimer, {ms, tick});
                return lastTimer;
            },
            Source: {remove: id => timers.delete(id)},
        },
        Gio: {file_new_for_path: file, File: {new_for_path: file}, Cancellable: class {}, IOErrorEnum: {CANCELLED: 19}},
        GTop: {
            glibtop_cpu: class {},
            glibtop_get_cpu: o => Object.assign(o, gtop),
        },
        NetworkManager: {
            DeviceState: {ACTIVATED: 100},
            DeviceType: {ETHERNET: 1, WIFI: 2, BOND: 10, BRIDGE: 13, TEAM: 15, TUN: 16, IP_TUNNEL: 17, VETH: 20, WIREGUARD: 29, LOOPBACK: 32},
        },
        GObject: {signal_handler_disconnect: (object, id) => object.handlers.delete(id)},
        parse_bytearray: s => s,
        _: s => s,
        check_sensors: () => ({'chip - CPU Fan': '/fan1_input'}),
        pickDefaultSensor: () => 'chip - CPU Fan',
        pickMenuSensors: () => ['chip - CPU Fan'],
        // no answer yet
        try_read_int_file: () => true,
        try_read_int_file_once: () => true,
        setText: (actor, text) => { actor.text = text; },
        cpuCount: () => 4,
        _cachedGpuBackend: undefined,
    };
    const made = new Function(...Object.keys(names),
        `${upTo('function format_bytes(', /\n}\n/)}
        ${classes.map(c => upTo(`const ${c} = class`, /\n};?\n/)).join('\n')}
        return {format_bytes, ${classes.join()}};`)(...Object.values(names));
    const settings = {
        get_boolean: key => key === 'compact-display' || key === 'net-speed-in-bits',
        get_string: () => '',
        get_enum: () => 1,
        connect() {},
    };
    const extension = {
        _Schema: settings, _Locale: 'en-US', _menuIsOpen: true,
        _MountsMonitor: {get_mounts: () => [], add_listener() {}, remove_listener() {}},
    };
    extension._Style = new made.smStyleManager(extension);
    return {...made, extension, timers};
}

/** A Disk element on a fake /proc/diskstats, nothing read yet. */
function disk(interval = 5000) {
    const clock = {us: 1e9}, files = {};
    const {Disk, extension, timers} = load({clock, files});
    const element = new Disk(extension);
    element._lastInterval = interval;
    const sectors = mib => { files['/proc/diskstats'] = `8 0 sda 1 0 ${mib * 2048} 0 1 0 0 0 0 0 0\n`; };
    sectors(1000);
    const tick = () => {
        const [[id, timer]] = timers;
        if (!timer.tick())
            timers.delete(id);
    };
    return {element, extension, clock, files, timers, sectors, tick};
}

/** A Net element past its first sample, showing these bytes a second. */
function net(bytesDown, {bits = false} = {}) {
    const clock = {us: 1e9};
    const {Net, extension} = load({clock});
    const element = Object.assign(Object.create(Net.prototype), new ElementBase(extension, {}), {
        ifs: [], usage: [0, 0, 0, 0, 0], kbits: [0, 0, 0, 0, 0], last: [0, 0, 0, 0, 0],
        last_time: clock.us * 0.001024, speed_in_bits: bits,
    });
    element.last[0] = -bytesDown; // the counters stay at 0
    clock.us += 1e6;
    element.update();
    return element;
}

/** The interfaces a Net element counts among these NetworkManager devices. */
function counted(devices) {
    const {Net} = load();
    const element = Object.assign(Object.create(Net.prototype), {ifs: [], client: {get_devices: () => devices}});
    element.update_iface_list();
    return element.ifs.join(' ');
}

const device = (name, type, software, state = 100) => ({
    state, get_device_type: () => type, is_software: () => software,
    get_ip_iface: () => name, get_iface: () => name,
});
const LO = device('lo', 32, true);
const VPN = device('tailscale0', 16, true);
const BRIDGE = device('docker0', 13, true);
const VLAN = device('eth0.5', 11, true);

export function run({assertEqual}) {
    return [
        ['unit: net counts the real devices, not loopback or what runs through them', () => {
            assertEqual(counted([LO, device('eth0', 1, false), VPN, BRIDGE, VLAN, device('wlan0', 2, false)]),
                'eth0 wlan0');
        }],
        ['unit: net counts the software devices but loopback when no real one is up', () => {
            assertEqual(counted([LO, VPN, BRIDGE]), 'tailscale0 docker0');
        }],
        ['unit: net leaves out a real device that is not activated', () => {
            assertEqual(counted([LO, device('eth1', 1, false, 30), device('wlan0', 2, false), VPN]), 'wlan0');
        }],
        ['unit: net lets go of a device without calling its own disconnect()', () => {
            // NM.Device.disconnect(cancellable) takes the network device down
            const handlers = new Map();
            const dev = {handlers, connect: (_signal, run) => handlers.set(7, run) && 7,
                disconnect() { throw new Error('this is the network device, not the signal'); }};
            const element = Object.assign(Object.create(load().Net.prototype), {NMsigID: [], _nmDevices: []});
            element._watchNmDevice(dev);
            assertEqual(handlers.size, 1);
            element._unwatchNmDevice(dev);
            assertEqual(handlers.size, 0);
        }],
        ['unit: net shows 1000 to 1023 of a unit as digits, not as 1.02e+3', () => {
            assertEqual(net(1010 * 2 ** 20).text_items[1].text, '1010');
            assertEqual(net(5.25 * 2 ** 20).text_items[1].text, '5.25');
            assertEqual(net(999.8e6 / 8, {bits: true}).text_items[1].text, '1000');
        }],
        ['unit: net bits come from the bytes, not from whole KiB/s', () => {
            assertEqual(net(450, {bits: true}).text_items[1].text.trim(), '4', '3.6 kbit/s');
            assertEqual(net(1500, {bits: true}).text_items[1].text.trim(), '12', '12 kbit/s');
        }],
        ['unit: cpu shows no number before it has measured, then the share of all cores', () => {
            const gtop = {user: 100, sys: 50, nice: 0, idle: 850, iowait: 0, irq: 0, softirq: 0, total: 1000};
            const {Cpu, extension} = load({gtop});
            const cpu = new Cpu(extension, -1);
            cpu.update();
            assertEqual(cpu.text_items[0].text, '--', 'same counters as at the start');
            // 3 s on 4 cores: 1200 ticks
            Object.assign(gtop, {user: 700, sys: 170, idle: 1330, total: 2200});
            cpu.update();
            assertEqual(cpu.text_items[0].text, '60', 'panel');
            assertEqual(cpu.tip_vals.slice(0, 2).join(' '), '50 10', 'tooltip: user and system add up to the panel');
            assertEqual(cpu.vals[0], 200, 'the graph is scaled to the sum over the cores');
        }],
        ['unit: the average frequency leaves out cores that are off', () => {
            const at = i => `/sys/devices/system/cpu/cpu${i}/cpufreq/scaling_cur_freq`;
            const {CpuFreqSampler, Freq, Cpu, extension} = load({files: {[at(0)]: '3000000', [at(2)]: '2000000'}});
            extension._freqSampler = new CpuFreqSampler(4);
            const freq = new Freq(extension);
            freq.update();
            assertEqual(freq.text_items[0].text.trim(), '2500');
            assertEqual(new Cpu(extension, -1).max_freq_ghz, '--', 'limit not known: no made-up 5.0');
        }],
        ['unit: cpu stops sweeping with the menu closed once a sweep found no cpufreq', () => {
            const {Cpu, extension} = load();
            let kicks = 0;
            extension._menuIsOpen = false;
            extension._freqSampler = {hasSample: true, averageKHz: 0, kick: () => kicks++};
            const cpu = new Cpu(extension, -1);
            cpu.refresh();
            cpu.refresh();
            assertEqual(kicks, 1);
            assertEqual(cpu.current_freq_ghz, '--', 'no cpufreq is not 0.00 GHz');
        }],
        ['unit: no cpufreq, fan or GPU answer: no number instead of 0', () => {
            const {CpuFreqSampler, Freq, Fan, Gpu, extension} = load();
            extension._freqSampler = new CpuFreqSampler(4);
            const freq = new Freq(extension), fan = new Fan(extension), gpu = new Gpu(extension);
            gpu.refresh = () => {};
            for (const element of [freq, fan, gpu])
                element.update();
            assertEqual([freq, fan, gpu].map(e => e.text_items[0].text.trim()).join(' '), '-- -- --');
            assertEqual(gpu.menu_items[3].text, '--', 'GPU memory');
            assertEqual(fan.menu_item_labels[0].text, 'CPU Fan: --', 'fan in the menu');
            assertEqual(gpu.tip_vals.join(' '), '-- --', 'GPU tooltip');
            assertEqual(gpu.tipUnits[1], '', 'no "/ 0 MiB" in the tooltip');
            assertEqual([...freq.vals, ...fan.vals, ...gpu.vals].join(), '0,0,0,0', 'graphs get numbers');
            gpu._readTemperature('8192\n2048\n37');
            gpu._apply();
            assertEqual(gpu.text_items[0].text, '37');
            gpu._gpuBackend = 'glx';
            gpu._apply();
            assertEqual(gpu.text_items[0].text, '--', 'glxinfo knows no usage');
        }],
        ['unit: disk shows no rate over the time the menu was closed', () => {
            const clock = {us: 1e9}, files = {};
            const {Disk, extension} = load({clock, files});
            const sectors = mib => { files['/proc/diskstats'] = `8 0 sda 1 0 ${mib * 2048} 0 1 0 0 0 0 0 0\n`; };
            const disk = new Disk(extension);
            const shown = () => disk.text_items[1].text;
            sectors(1000);
            disk.update();
            assertEqual(shown(), '--', 'first sample');
            clock.us += 2e6;
            sectors(1010);
            // refresh() only: the read answers after the tick's _apply()
            disk.refresh();
            assertEqual(shown(), '5', 'as soon as two samples are there');
            clock.us += 3600e6;
            sectors(8210);
            files.later = [];
            disk.update();
            assertEqual(shown(), '--', 'an hour later, before the read answers: not the old rate');
            files.later.shift()();
            files.later = null;
            assertEqual(shown(), '--', 'nor the average over that hour');
            clock.us += 2e6;
            sectors(8290);
            disk.update();
            assertEqual(shown(), '40', 'two seconds after that');
        }],
        ['unit: disk reads once more 1 s after a bare baseline and shows that rate', () => {
            const {element, clock, timers, sectors, tick} = disk();
            element.update();
            element.refresh();
            assertEqual([...timers.values()].map(t => t.ms).join(), '1000', 'one timer, also after a second bare read');
            clock.us += 1e6;
            sectors(1005);
            tick();
            assertEqual(element.text_items[1].text, '5');
            assertEqual(timers.size, 0, 'one shot');
            clock.us += 3600e6;
            element.refresh();
            assertEqual(timers.size, 1, 'armed again for the baseline after the next pause');
        }],
        ['unit: disk second read: none at 1 s intervals, after destroy, when parked or on a failed read', () => {
            const quick = disk(1000);
            quick.element.update();
            assertEqual(quick.timers.size, 0, 'the regular tick is as quick');

            const gone = disk();
            gone.element.update();
            gone.element.destroy();
            assertEqual(gone.timers.size, 0, 'destroy() removes the source');

            const parked = disk();
            parked.element.update();
            parked.extension._menuIsOpen = false;
            parked.files.later = [];
            parked.tick();
            assertEqual(parked.files.later.length, 0, 'menu closed: no read');

            const broken = disk();
            broken.element.update();
            delete broken.files['/proc/diskstats'];
            broken.clock.us += 1e6;
            broken.tick();
            assertEqual(broken.timers.size, 0, 'no re-arm when the read fails');
            broken.element.refresh();
            assertEqual(broken.timers.size, 0, 'nor without a baseline');
        }],
    ];
}
