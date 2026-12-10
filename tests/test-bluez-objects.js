// Bluetooth indicator: reading bluez replies without deep_unpack().
// The old code is kept below as the reference: the new reader must give the
// same devices and the same signal verdicts on the same GVariants.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {
    deviceIconName,
    isRelevantSignal,
    parseManagedObjects,
} from '../modules/alienware-dash-to-panel@hsx2coder/bluezObjects.js';

const DEV = 'org.bluez.Device1';
const BAT = 'org.bluez.Battery1';
const ADP = 'org.bluez.Adapter1';

// ---- reference: the code bluetoothStatus.js had before -----------------------
function gv(v) {
    if (v === null || v === undefined) return v;
    if (typeof v.value !== 'undefined') return v.value;
    if (typeof v.deep_unpack === 'function') return v.deep_unpack();
    return v;
}
function oldIconName(dev) {
    const icon = gv(dev.Icon) || '';
    const cls = gv(dev.Class) || 0;
    const major = (cls >> 8) & 0x1f;
    if (icon.includes('headset') || icon.includes('headphone')) return 'audio-headphones-symbolic';
    if (icon.includes('audio') || icon.includes('speaker') || major === 4) return 'audio-speakers-symbolic';
    if (icon.includes('keyboard')) return 'input-keyboard-symbolic';
    if (icon.includes('mouse')) return 'input-mouse-symbolic';
    if (icon.includes('phone') || major === 2) return 'phone-symbolic';
    if (major === 5) {
        const minor = (cls >> 2) & 0x3f;
        return minor === 1 || minor === 2 ? 'input-gaming-symbolic' : 'input-keyboard-symbolic';
    }
    return 'bluetooth-symbolic';
}
function oldParse(result) {
    const unpacked = result.deep_unpack();
    const objects = unpacked && unpacked[0] && typeof unpacked[0] === 'object' ? unpacked[0] : unpacked;
    const devices = [];
    let powered = false;
    for (const [objPath, interfaces] of Object.entries(objects)) {
        const adapter = interfaces[ADP];
        if (adapter && gv(adapter.Powered) === true) powered = true;
        const dev = interfaces[DEV];
        if (!dev) continue;
        if (gv(dev.Connected) !== true) continue;
        const batteryIface = interfaces[BAT];
        devices.push({
            name: gv(dev.Name) || gv(dev.Alias) || 'Unknown',
            battery: batteryIface ? gv(batteryIface.Percentage) : null,
            iconName: oldIconName(dev),
            objPath,
        });
    }
    return { powered, devices };
}
const DEVICE_KEYS = ['Connected', 'Name', 'Alias', 'Icon', 'Class'];
function oldRelevant(signal, params) {
    try {
        if (signal === 'InterfacesAdded' || signal === 'InterfacesRemoved') return true;
        if (signal !== 'PropertiesChanged') return false;
        const iface = params.get_child_value(0).unpack();
        if (iface === BAT) return true;
        if (iface !== DEV && iface !== ADP) return false;
        const changed = params.get_child_value(1).deep_unpack();
        const invalidated = params.get_child_value(2).deep_unpack();
        if (iface === ADP) return 'Powered' in changed || invalidated.includes('Powered');
        return DEVICE_KEYS.some(k => k in changed || invalidated.includes(k));
    } catch (_e) {
        return true;
    }
}
// -----------------------------------------------------------------------------

const b = v => GLib.Variant.new_boolean(v);
const s = v => GLib.Variant.new_string(v);
const u = v => GLib.Variant.new_uint32(v);
const y = v => GLib.Variant.new_byte(v);

function reply(objects) {
    return new GLib.Variant('(a{oa{sa{sv}}})', [objects]);
}

// what bluez sends for an ordinary desk: adapter on, a headset with battery,
// a phone known only by alias, a disconnected mouse, a pad with Battery1 but
// no reading yet, and a cached BLE beacon full of properties
function desk({ powered = true } = {}) {
    const busy = {};
    for (let i = 0; i < 12; i++)
        busy[`ServiceData${i}`] = s('x'.repeat(40));
    return reply({
        '/org/bluez/hci0': {
            [ADP]: { Powered: b(powered), Discovering: b(false), Alias: s('desk') },
            'org.freedesktop.DBus.Introspectable': {},
        },
        '/org/bluez/hci0/dev_00_11_22_33_44_55': {
            [DEV]: { Connected: b(true), Name: s('WH-1000XM4'), Alias: s('WH-1000XM4'), Icon: s('audio-headset'), Class: u(0x240404) },
            [BAT]: { Percentage: y(80) },
        },
        '/org/bluez/hci0/dev_66_77_88_99_AA_BB': {
            [DEV]: { Connected: b(true), Alias: s('Pixel'), Class: u(0x5a020c) },
        },
        '/org/bluez/hci0/dev_CC_DD_EE_FF_00_11': {
            [DEV]: { Connected: b(false), Name: s('MX Master'), Icon: s('input-mouse') },
            [BAT]: { Percentage: y(55) },
        },
        '/org/bluez/hci0/dev_12_34_56_78_9A_BC': {
            [DEV]: { Connected: b(true), Name: s('Pad'), Class: u(0x000508) },
            [BAT]: {},
        },
        '/org/bluez/hci0/dev_DE_AD_BE_EF_00_01': {
            [DEV]: { Connected: b(false), Alias: s('beacon'), ...busy },
        },
    });
}

function props(iface, changed, invalidated = []) {
    return new GLib.Variant('(sa{sv}as)', [iface, changed, invalidated]);
}

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [, bytes] = file.load_contents(null);
    return new TextDecoder().decode(bytes);
}

export function run({ assert, assertEqual }) {
    const same = (a, c, what) => assertEqual(JSON.stringify(a), JSON.stringify(c), what);
    return [
        ['reads the connected devices, their battery and icon', () => {
            const got = parseManagedObjects(desk());
            assertEqual(got.powered, true, 'adapter powered');
            same(got.devices, [
                { name: 'WH-1000XM4', battery: 80, iconName: 'audio-headphones-symbolic', objPath: '/org/bluez/hci0/dev_00_11_22_33_44_55' },
                { name: 'Pixel', battery: null, iconName: 'phone-symbolic', objPath: '/org/bluez/hci0/dev_66_77_88_99_AA_BB' },
                { name: 'Pad', battery: null, iconName: 'input-gaming-symbolic', objPath: '/org/bluez/hci0/dev_12_34_56_78_9A_BC' },
            ], 'devices');
        }],
        ['gives what the deep_unpack code gave', () => {
            for (const r of [desk(), desk({ powered: false }), reply({}), reply({ '/x': { [DEV]: { Connected: b(true) } } })]) {
                const ref = oldParse(r);
                // the old code kept undefined for a Battery1 without Percentage;
                // both mean "no reading" to the indicator (battery != null)
                for (const d of ref.devices)
                    d.battery ??= null;
                same(parseManagedObjects(r), ref, 'same result as before');
            }
        }],
        ['adapter off or absent: not powered', () => {
            assertEqual(parseManagedObjects(desk({ powered: false })).powered, false, 'off');
            const noAdapter = parseManagedObjects(reply({ '/x': { [DEV]: { Connected: b(true), Name: s('a') } } }));
            assertEqual(noAdapter.powered, false, 'no adapter');
            assertEqual(noAdapter.devices.length, 1, 'device still read; the indicator drops it');
        }],
        ['a reply of another shape is refused, not thrown', () => {
            assertEqual(parseManagedObjects(null), null, 'null');
            assertEqual(parseManagedObjects(new GLib.Variant('(s)', ['x'])), null, 'other type');
        }],
        ['a property of an unexpected type does not stop the others', () => {
            const r = reply({
                '/a': { [ADP]: { Powered: b(true) } },
                '/a/odd': { [DEV]: { Connected: b(true), Name: u(7), Alias: s('odd'), Icon: u(1), Class: s('x') } },
                '/a/ok': { [DEV]: { Connected: b(true), Name: s('ok') } },
            });
            const got = parseManagedObjects(r);
            assertEqual(got.devices.length, 2, 'both connected devices read');
            assertEqual(got.devices[1].name, 'ok', 'second device intact');
            assertEqual(got.devices[0].iconName, 'bluetooth-symbolic', 'odd icon/class fall back');
        }],
        ['icon names match the old mapping', () => {
            const cases = [
                ['audio-headset', 0], ['audio-headphones', 0], ['audio-card', 0], ['', 0x240404],
                ['input-keyboard', 0], ['input-mouse', 0], ['phone', 0], ['', 0x5a020c],
                ['', 0x000504], ['', 0x000508], ['', 0x000540], ['', 0], [undefined, undefined],
            ];
            for (const [icon, cls] of cases) {
                const dev = {};
                if (icon !== undefined) dev.Icon = s(icon);
                if (cls !== undefined) dev.Class = u(cls);
                assertEqual(deviceIconName(icon, cls), oldIconName(dev), `icon ${icon} class ${cls}`);
            }
        }],
        ['signal filter keeps the old verdicts', () => {
            const cases = [
                ['InterfacesAdded', null, true],
                ['InterfacesRemoved', null, true],
                ['SomethingElse', null, false],
                ['PropertiesChanged', props(DEV, { RSSI: GLib.Variant.new_int16(-60) }), false],
                ['PropertiesChanged', props(DEV, { ManufacturerData: s('x'), RSSI: GLib.Variant.new_int16(-70) }), false],
                ['PropertiesChanged', props(DEV, { Connected: b(true) }), true],
                ['PropertiesChanged', props(DEV, {}, ['Name']), true],
                ['PropertiesChanged', props(DEV, {}, ['RSSI']), false],
                ['PropertiesChanged', props(BAT, { Percentage: y(40) }), true],
                ['PropertiesChanged', props(ADP, { Discovering: b(true) }), false],
                ['PropertiesChanged', props(ADP, { Powered: b(false) }), true],
                ['PropertiesChanged', props(ADP, {}, ['Powered']), true],
                ['PropertiesChanged', props('org.bluez.MediaTransport1', { Volume: GLib.Variant.new_uint16(3) }), false],
            ];
            for (const [signal, params, want] of cases) {
                assertEqual(isRelevantSignal(signal, params), want, `${signal} ${params?.print(false)}`);
                assertEqual(oldRelevant(signal, params), want, `reference agrees: ${signal} ${params?.print(false)}`);
            }
            // malformed: still "yes, poll", now without the GLib-CRITICAL the
            // old get_child_value(1) printed on it
            assertEqual(isRelevantSignal('PropertiesChanged', new GLib.Variant('(s)', [DEV])), true, 'malformed');
        }],
        ['a busy reply is read quickly', () => {
            const objects = { '/org/bluez/hci0': { [ADP]: { Powered: b(true) } } };
            for (let i = 0; i < 300; i++) {
                const p = {};
                for (let k = 0; k < 20; k++)
                    p[`Prop${k}`] = s('v'.repeat(24));
                objects[`/org/bluez/hci0/dev_${i}`] = { [DEV]: { Connected: b(i % 50 === 0), Name: s(`d${i}`), ...p } };
            }
            const r = reply(objects);
            const time = f => {
                const t = GLib.get_monotonic_time();
                let out;
                for (let k = 0; k < 5; k++)
                    out = f(r);
                return [out, (GLib.get_monotonic_time() - t) / 5000];
            };
            const [ref, oldMs] = time(oldParse);
            const [got, newMs] = time(parseManagedObjects);
            same(got, ref, 'same devices');
            assertEqual(got.devices.length, 6, 'six connected');
            print(`    300 devices: deep_unpack ${oldMs.toFixed(2)} ms, lookup ${newMs.toFixed(2)} ms`);
            assert(newMs < oldMs, 'lookups are cheaper than deep_unpack');
        }],
        ['bluetoothStatus.js reads bluez through bluezObjects.js', () => {
            const src = readText('modules/alienware-dash-to-panel@hsx2coder/bluetoothStatus.js');
            assert(!src.includes('deep_unpack'), 'no deep_unpack left on the bluez path');
            assert(src.includes("from './bluezObjects.js'"), 'imports the reader');
            assert(src.includes('parseManagedObjects(result)') && src.includes('isRelevantSignal(signal, params)'),
                'poll replies and signals go through the reader');
        }],
    ];
}
