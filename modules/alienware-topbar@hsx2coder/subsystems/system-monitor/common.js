/* -*- mode: js2; js2-basic-offset: 4; indent-tabs-mode: nil -*- */

'use strict';

import Gio from "gi://Gio";
import GLib from "gi://GLib";

const UTF8_DECODER = new TextDecoder('utf-8');

function parse_bytearray(maybeBA) {
    return UTF8_DECODER.decode(maybeBA);
}

// The scan reads every hwmon chip's files synchronously (~50 ms for "temp"
// on a 24-thread machine) and the applet is rebuilt on every unlock, so keep
// the result for the life of the process. Callers that miss a label ask for
// a fresh scan (a chip whose driver loaded later).
const sensorCache = new Map();

function check_sensors(sensor_type, { fresh = false } = {}) {
    if (!fresh && sensorCache.has(sensor_type))
        return { ...sensorCache.get(sensor_type) };
    const sensors = runSync(scan_sensors(sensor_type));
    sensorCache.set(sensor_type, sensors);
    return { ...sensors };
}

/**
 * Fill the cache for `types` without blocking the shell: the same scan as
 * check_sensors(), with the sysfs reads done by GIO's worker threads. The
 * first scan at login took ~145 ms of main loop time for "temp" and "fan"
 * on the testbed, all of it inside the System Monitor build.
 * Resolves (never rejects) once every type is cached or the scan failed.
 * @param {string[]} types sensor types, e.g. ['temp', 'fan']
 * @param {Gio.Cancellable} cancellable stops the scan; nothing is cached
 */
async function prefetch_sensors(types, cancellable) {
    for (const type of types) {
        if (sensorCache.has(type))
            continue;
        try {
            const sensors = await runAsync(scan_sensors(type), cancellable);
            if (!cancellable?.is_cancelled() && !sensorCache.has(type))
                sensorCache.set(type, sensors);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`system-monitor: sensor prefetch (${type}) failed: ${e.message}`);
            return; // check_sensors() scans synchronously as before
        }
    }
}

// scan_sensors() yields its I/O as [op, Gio.File] and gets the result back,
// so one scan runs both synchronously and on GIO's worker threads.
//   'list'  -> [{name, type}] sorted by name (throws like enumerate_children)
//   'label' -> trimmed contents, or null when missing or unreadable
//   'exists'-> boolean
const syncIo = {
    list: dir => {
        const children = [];
        const en = dir.enumerate_children(
            'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
        try {
            let info;
            while ((info = en.next_file(null)))
                children.push({ name: info.get_name(), type: info.get_file_type() });
        } finally {
            en.close(null);
        }
        return children.sort((a, b) => byNumericName(a.name, b.name));
    },
    label: file => {
        if (!file.query_exists(null))
            return null;
        // load_contents (and even cat) fails with "Invalid argument" for some label files
        try {
            const [success, contents] = file.load_contents(null);
            // NOTE: contents of "name" and "*_label" files have a trailing newline
            return success ? parse_bytearray(contents).trim('\n') : null;
        } catch (e) {
            return null;
        }
    },
    exists: file => file.query_exists(null),
};

function asyncCall(obj, method, finish, ...args) {
    return new Promise((resolve, reject) => {
        obj[method](...args, (o, res) => {
            try {
                resolve(o[finish](res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function isCancelled(e) {
    return e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

const asyncIo = {
    list: async (dir, c) => {
        const en = await asyncCall(dir, 'enumerate_children_async', 'enumerate_children_finish',
            'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, c);
        const children = [];
        try {
            for (;;) {
                const infos = await asyncCall(en, 'next_files_async', 'next_files_finish',
                    64, GLib.PRIORITY_DEFAULT, c);
                if (infos.length === 0)
                    break;
                for (const info of infos)
                    children.push({ name: info.get_name(), type: info.get_file_type() });
            }
        } finally {
            en.close_async(GLib.PRIORITY_DEFAULT, null, null);
        }
        return children.sort((a, b) => byNumericName(a.name, b.name));
    },
    label: async (file, c) => {
        try {
            const [success, contents] = await asyncCall(file, 'load_contents_async', 'load_contents_finish', c);
            return success ? parse_bytearray(contents).trim('\n') : null;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            return null; // missing, or the "Invalid argument" label files
        }
    },
    exists: async (file, c) => {
        try {
            await asyncCall(file, 'query_info_async', 'query_info_finish',
                'standard::type', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, c);
            return true;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            return false;
        }
    },
};

function runSync(scan) {
    let step = scan.next();
    while (!step.done) {
        const [op, file] = step.value;
        let value;
        try {
            value = syncIo[op](file);
        } catch (e) {
            step = scan.throw(e);
            continue;
        }
        step = scan.next(value);
    }
    return step.value;
}

async function runAsync(scan, cancellable) {
    let step = scan.next();
    while (!step.done) {
        const [op, file] = step.value;
        let value;
        try {
            value = await asyncIo[op](file, cancellable);
        } catch (e) {
            if (isCancelled(e))
                throw e;
            step = scan.throw(e);
            continue;
        }
        step = scan.next(value);
    }
    return step.value;
}

// Readdir order is not stable across boots, and the labels are the keys saved
// in the user's settings, so scan in a fixed order and return sorted labels.
function byNumericName(a, b) {
    return a.localeCompare(b, undefined, { numeric: true });
}

// Two chips can report the same name (two identical NVMe drives both called
// "Composite"). The first keeps the plain label, so settings saved against
// labels that were already unique still match; later ones get a suffix.
function uniqueLabel(sensors, label) {
    if (!Object.hasOwn(sensors, label))
        return label;
    let n = 2;
    while (Object.hasOwn(sensors, `${label} #${n}`))
        n++;
    return `${label} #${n}`;
}

// A generator: see syncIo/asyncIo above for what each yield does.
function* scan_sensors(sensor_type) {
    const hwmon_path = '/sys/class/hwmon/';
    const hwmon_dir = Gio.file_new_for_path(hwmon_path);

    const sensors = {};

    function* add_sensors_from(chip_dir, chip_label) {
        let chip_children;
        try {
            chip_children = yield ['list', chip_dir];
        } catch (e) {
            console.warn(`system-monitor: cannot list ${chip_dir.get_path()}: ${e.message}`);
            return false;
        }

        const input_entry_regex = new RegExp(`^${sensor_type}(\\d+)_input$`);
        let added = false;
        for (const info of chip_children) {
            if (info.type !== Gio.FileType.REGULAR) {
                continue;
            }
            const matches = info.name.match(input_entry_regex);
            if (!matches) {
                continue;
            }
            const input_ordinal = matches[1];
            const input = chip_dir.get_child(info.name);
            const input_label = yield ['label', chip_dir.get_child(`${sensor_type}${input_ordinal}_label`)];

            const label = uniqueLabel(sensors, `${chip_label} - ${input_label || input_ordinal}`);
            sensors[label] = input.get_path();
            added = true;
        }
        return added;
    }

    let hwmon_children;
    try {
        hwmon_children = yield ['list', hwmon_dir];
    } catch (e) {
        console.warn(`system-monitor: cannot list ${hwmon_path}: ${e.message}`);
        return {};
    }

    for (const info of hwmon_children) {
        if (info.type !== Gio.FileType.DIRECTORY || !info.name.match(/^hwmon\d+$/)) {
            continue;
        }
        const chip = hwmon_dir.get_child(info.name);
        const chip_label = (yield ['label', chip.get_child('name')]) || chip.get_basename();

        if (!(yield* add_sensors_from(chip, chip_label))) {
            // Some hwmon devices don't place their sensor files
            // into their "/sys/hwmon/hwmonN" directory, but into
            // the "device" sub directory instead. An example is the
            // Apple System Management Controller (kernel module "applesmc")
            // in Intel-based Macs.
            const device = chip.get_child('device');
            if (yield ['exists', device]) {
                const device_label = (yield ['label', device.get_child('name')]) || chip_label;
                yield* add_sensors_from(device, device_label);
            }
        }
    }

    return Object.fromEntries(
        Object.entries(sensors).sort(([a], [b]) => byNumericName(a, b)));
}

// Fullscreen games hide Main.layoutManager.panelBox (unmapping the primary
// bar) while actor.visible stays true; gating on actorVisible instead of
// is_mapped() keeps CloneTopBar live on secondary monitors and preserves
// in-game graph history, while still parking updates when outputs are off,
// the session is blanked/locked, or the metric itself is turned off.
function shouldSkipElementUpdate({
    monitorsCount = 0,
    monitorsOff = false,
    isLocked = false,
    shieldLocked = false,
    shieldActive = false,
    lockAnimating = false,
    menuOpen = false,
    actorVisible = false,
} = {}) {
    if (monitorsCount <= 0 ||
        monitorsOff ||
        isLocked ||
        shieldLocked ||
        shieldActive ||
        lockAnimating)
        return true;
    if (!menuOpen && !actorVisible)
        return true;
    return false;
}

/**
 * Next pinned size of a panel readout slot (see slotReadout in extension.js).
 *
 * The width is the fixed width from the settings when there is one;
 * otherwise it grows to the widest text shown so far. The height only
 * grows. Sizes are not rounded: the label had its natural size before it
 * had a slot, so it keeps the same box. A measurement that is missing,
 * negative or not a number keeps the current size.
 */
function growSlotSize({
    fixedWidth = 0,
    neededWidth = 0,
    neededHeight = 0,
    width = 0,
    height = 0,
} = {}) {
    const grow = (current, needed) =>
        Number.isFinite(needed) && needed > current ? needed : current;
    return {
        width: fixedWidth > 0 ? fixedWidth : grow(width, neededWidth),
        height: grow(height, neededHeight),
    };
}

/**
 * Assemble ordered, deduplicated mount points for disk usage monitoring.
 *
 * Tail mounts (such as `/tmp`) are appended last so `Pie` always renders them
 * as the smallest, innermost concentric ring regardless of dynamic volumes.
 */
function buildMountList(baseMounts = [], volumeMounts = [], tailMounts = []) {
    const result = [];
    const seen = new Set();
    const pushUnique = path => {
        if (!path || seen.has(path))
            return;
        seen.add(path);
        result.push(path);
    };
    for (const m of baseMounts ?? [])
        pushUnique(m);
    for (const m of volumeMounts ?? []) {
        if (m && !m.startsWith('/tmp') && !m.startsWith('/boot') && !m.startsWith('/home'))
            pushUnique(m);
    }
    for (const m of tailMounts ?? [])
        pushUnique(m);
    return result;
}

/**
 * Pick the best primary sensor label for a fresh/auto configuration on any
 * Linux machine (Intel, AMD, ThinkPad, Dell/Alienware, Asus, ARM, VMs).
 * Pure: takes a `{label: sysfsPath}` map from check_sensors().
 *
 * @param {Record<string, string>|null|undefined} sensors
 * @param {'temp'|'fan'} kind
 * @returns {string|null}
 */
function pickDefaultSensor(sensors, kind = 'temp') {
    const labels = Object.keys(sensors ?? {});
    if (labels.length === 0)
        return null;
    const patterns = kind === 'fan'
        ? [
            /\bcpu\b/i,
            /\bprocessor\b/i,
            /\b(thinkpad|dell_smm|alienware_wmi|asus|nct|it87|corsair)\b/i,
            /\bfan\s*1\b/i,
        ]
        : [
            /^coretemp\s*-\s*package\b/i,
            /^k10temp\s*-\s*(tctl|tdie)\b/i,
            /^zenpower\s*-\s*(tctl|tdie)\b/i,
            /^(alienware_wmi|dell_smm|thinkpad|asus[_-]ec[_-]sensors)\s*-\s*cpu\b/i,
            /^(cpu_thermal|x86_pkg_temp)\b/i,
            /^coretemp\s*-\s*core\s*0\b/i,
            /\b(package|tctl|tdie|cpu)\b/i,
            /^acpitz\b/i,
        ];
    for (const rx of patterns) {
        const match = labels.find(label => rx.test(label));
        if (match)
            return match;
    }
    return labels[0];
}

/**
 * Pick up to `count` distinct default menu sensors covering the most useful
 * domains on the machine (CPU, GPU, Memory, NVMe/Storage, then remaining).
 *
 * @param {Record<string, string>|null|undefined} sensors
 * @param {'temp'|'fan'} kind
 * @param {number} count
 * @returns {string[]}
 */
function pickMenuSensors(sensors, kind = 'temp', count = 4) {
    const labels = Object.keys(sensors ?? {});
    if (labels.length === 0 || count <= 0)
        return [];
    const chosen = [];
    const take = label => {
        if (label && !chosen.includes(label) && chosen.length < count)
            chosen.push(label);
    };
    take(pickDefaultSensor(sensors, kind));
    const slotPatterns = kind === 'fan'
        ? [
            /\bgpu\b/i,
            /\b(sys|system|chassis|case|aux)\b/i,
        ]
        : [
            /^(amdgpu|nouveau|radeon|nvidia)\b|\bgpu\b/i,
            /^(spd5118|jc42|ddr)\b|\b(memory|ram|dimm|sodimm)\b/i,
            /^(nvme|drivetemp)\b|\b(composite|ssd|disk)\b/i,
        ];
    for (const rx of slotPatterns) {
        const match = labels.find(label => !chosen.includes(label) && rx.test(label));
        take(match);
    }
    for (const label of labels) {
        if (chosen.length >= count)
            break;
        take(label);
    }
    return chosen;
}

export {
    parse_bytearray,
    check_sensors,
    prefetch_sensors,
    pickDefaultSensor,
    pickMenuSensors,
    shouldSkipElementUpdate,
    growSlotSize,
    buildMountList,
};
