/* -*- mode: js2; js2-basic-offset: 4; indent-tabs-mode: nil -*- */

'use strict';

import Gio from "gi://Gio";

function parse_bytearray(maybeBA) {
    const decoder = new TextDecoder('utf-8');
    return decoder.decode(maybeBA);
}

// The scan reads every hwmon chip's files synchronously (~50 ms for "temp"
// on a 24-thread machine) and the applet is rebuilt on every unlock, so keep
// the result for the life of the process. Callers that miss a label ask for
// a fresh scan (a chip whose driver loaded later).
const sensorCache = new Map();

function check_sensors(sensor_type, { fresh = false } = {}) {
    if (!fresh && sensorCache.has(sensor_type))
        return { ...sensorCache.get(sensor_type) };
    const sensors = scan_sensors(sensor_type);
    sensorCache.set(sensor_type, sensors);
    return { ...sensors };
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

function scan_sensors(sensor_type) {
    const hwmon_path = '/sys/class/hwmon/';
    const hwmon_dir = Gio.file_new_for_path(hwmon_path);

    const sensors = {};

    function get_label_from(file) {
        if (file.query_exists(null)) {
            // load_contents (and even cat) fails with "Invalid argument" for some label files
            try {
                let [success, contents] = file.load_contents(null);
                if (success) {
                    // NOTE: contents of "name" and "*_label" files have a trailing newline
                    return parse_bytearray(contents).trim('\n');
                }
            } catch (e) {
                // Ignore unreadable sysfs sensor labels
            }
        }
        return null;
    }

    function list_children(dir) {
        const children = [];
        const en = dir.enumerate_children(
            'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)))
            children.push(info);
        en.close(null);
        return children.sort((a, b) => byNumericName(a.get_name(), b.get_name()));
    }

    function add_sensors_from(chip_dir, chip_label) {
        let chip_children;
        try {
            chip_children = list_children(chip_dir);
        } catch (e) {
            console.warn(`system-monitor: cannot list ${chip_dir.get_path()}: ${e.message}`);
            return false;
        }

        const input_entry_regex = new RegExp(`^${sensor_type}(\\d+)_input$`);
        let added = false;
        for (const info of chip_children) {
            if (info.get_file_type() !== Gio.FileType.REGULAR) {
                continue;
            }
            const matches = info.get_name().match(input_entry_regex);
            if (!matches) {
                continue;
            }
            const input_ordinal = matches[1];
            const input = chip_dir.get_child(info.get_name());
            const input_label = get_label_from(chip_dir.get_child(`${sensor_type}${input_ordinal}_label`));

            const label = uniqueLabel(sensors, `${chip_label} - ${input_label || input_ordinal}`);
            sensors[label] = input.get_path();
            added = true;
        }
        return added;
    }

    let hwmon_children;
    try {
        hwmon_children = list_children(hwmon_dir);
    } catch (e) {
        console.warn(`system-monitor: cannot list ${hwmon_path}: ${e.message}`);
        return {};
    }

    for (const info of hwmon_children) {
        if (info.get_file_type() !== Gio.FileType.DIRECTORY || !info.get_name().match(/^hwmon\d+$/)) {
            continue;
        }
        const chip = hwmon_dir.get_child(info.get_name());
        const chip_label = get_label_from(chip.get_child('name')) || chip.get_basename();

        if (!add_sensors_from(chip, chip_label)) {
            // Some hwmon devices don't place their sensor files
            // into their "/sys/hwmon/hwmonN" directory, but into
            // the "device" sub directory instead. An example is the
            // Apple System Management Controller (kernel module "applesmc")
            // in Intel-based Macs.
            const device = chip.get_child('device');
            if (device.query_exists(null)) {
                const device_label = get_label_from(device.get_child('name')) || chip_label;
                add_sensors_from(device, device_label);
            }
        }
    }

    return Object.fromEntries(
        Object.entries(sensors).sort(([a], [b]) => byNumericName(a, b)));
}

export { parse_bytearray, check_sensors };
