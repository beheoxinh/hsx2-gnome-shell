// Cross-machine portability tests: sensor auto-selection, distro dependency
// hints, conflicting extension detection, audio capture fallback, and static
// guards against machine-specific defaults/paths creeping back in.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    OPTIONAL_LIBRARIES,
    detectDistroFamily,
    findConflictingExtensions,
    libraryIssues,
} from '../lib/optional.js';
import {
    pickDefaultSensor,
    pickMenuSensors,
} from '../modules/alienware-topbar@hsx2coder/subsystems/system-monitor/common.js';
import {
    missingPrograms,
    resolveCaptureArgv,
} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/capture.js';

function readText(path) {
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function walkFiles(dir, out = []) {
    const d = Gio.File.new_for_path(dir);
    let en;
    try {
        en = d.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return out;
    }
    let info;
    while ((info = en.next_file(null))) {
        const name = info.get_name();
        if (name.startsWith('.') || name === 'tests' || name === 'docs' || name === 'migrations')
            continue;
        const child = `${dir}/${name}`;
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            walkFiles(child, out);
        else
            out.push(child);
    }
    en.close(null);
    return out;
}

export function run({assert, assertEqual}) {
    return [
        ['pickDefaultSensor selects CPU temp across Intel, AMD, ThinkPad, Alienware, and ARM', () => {
            assertEqual(pickDefaultSensor({}, 'temp'), null);
            assertEqual(pickDefaultSensor({
                'acpitz - 1': '/a',
                'nvme - Composite': '/b',
                'coretemp - Core 0': '/c',
                'coretemp - Package id 0': '/d',
            }, 'temp'), 'coretemp - Package id 0');
            assertEqual(pickDefaultSensor({
                'amdgpu - edge': '/a',
                'k10temp - Tctl': '/b',
                'nvme - Composite': '/c',
            }, 'temp'), 'k10temp - Tctl');
            assertEqual(pickDefaultSensor({
                'iwlwifi_1 - 1': '/a',
                'alienware_wmi - GPU': '/b',
                'alienware_wmi - CPU': '/c',
            }, 'temp'), 'alienware_wmi - CPU');
            assertEqual(pickDefaultSensor({
                'thinkpad - CPU': '/a',
                'nvme - Composite': '/b',
            }, 'temp'), 'thinkpad - CPU');
            assertEqual(pickDefaultSensor({
                'cpu_thermal - 1': '/a',
            }, 'temp'), 'cpu_thermal - 1');
            assertEqual(pickDefaultSensor({
                'custom_board - sensor1': '/a',
            }, 'temp'), 'custom_board - sensor1');
        }],
        ['pickDefaultSensor & pickMenuSensors cover multi-domain temp and fan sensors', () => {
            const sensors = {
                'iwlwifi_1 - 1': '/1',
                'nvme - Composite': '/2',
                'spd5118 - 1': '/3',
                'amdgpu - edge': '/4',
                'k10temp - Tctl': '/5',
            };
            assertEqual(
                pickMenuSensors(sensors, 'temp', 4).join(', '),
                'k10temp - Tctl, amdgpu - edge, spd5118 - 1, nvme - Composite',
            );
            const fans = {
                'nct6775 - Chassis Fan': '/1',
                'amdgpu - GPU Fan': '/2',
                'nct6775 - CPU Fan': '/3',
            };
            assertEqual(pickDefaultSensor(fans, 'fan'), 'nct6775 - CPU Fan');
            assertEqual(
                pickMenuSensors(fans, 'fan', 2).join(', '),
                'nct6775 - CPU Fan, amdgpu - GPU Fan',
            );
        }],
        ['detectDistroFamily and libraryIssues produce distro-specific install hints', () => {
            assertEqual(detectDistroFamily('ID=fedora\n'), 'fedora');
            assertEqual(detectDistroFamily('ID=nobara\nID_LIKE=fedora\n'), 'fedora');
            assertEqual(detectDistroFamily('ID=ubuntu\nID_LIKE=debian\n'), 'debian');
            assertEqual(detectDistroFamily('ID=cachyos\nID_LIKE=arch\n'), 'arch');
            assertEqual(detectDistroFamily('ID=opensuse-tumbleweed\n'), 'suse');
            assertEqual(detectDistroFamily('ID=nixos\n'), 'unknown');

            for (const distro of ['fedora', 'debian', 'arch', 'suse', 'unknown']) {
                const issues = libraryIssues(OPTIONAL_LIBRARIES, distro);
                assertEqual(issues.length, OPTIONAL_LIBRARIES.length);
                for (const issue of issues)
                    assert(issue.command.length > 0 && issue.title.length > 0, `${distro}/${issue.id}`);
            }
        }],
        ['findConflictingExtensions flags active conflicts and ignores disabled ones', () => {
            const conflicts = findConflictingExtensions(
                ['ubuntu-dock@ubuntu.com', 'ding@rastersoft.com', 'some-other@ext'],
                ['ubuntu-dock@ubuntu.com'],
            );
            assertEqual(conflicts.map(c => c.uuid).join(','), 'ding@rastersoft.com');
            assertEqual(findConflictingExtensions(['alienware-hsx2coder-gnome@hsx2coder.github.com'], []).length, 0);
        }],
        ['Audio Visualizer capture prefers pw-record, falls back to parec, and handles missing stdbuf', () => {
            const has = (...bins) => name => bins.includes(name);
            const pwWithBuf = resolveCaptureArgv(has('pw-record', 'stdbuf'));
            assertEqual(pwWithBuf.slice(0, 3).join(' '), 'stdbuf -o0 pw-record');

            const pwNoBuf = resolveCaptureArgv(has('pw-record'));
            assertEqual(pwNoBuf[0], 'pw-record');

            const paFallback = resolveCaptureArgv(has('parec', 'stdbuf'));
            assertEqual(paFallback.slice(0, 3).join(' '), 'stdbuf -o0 parec');
            assertEqual(missingPrograms(has('parec')).length, 0);

            assertEqual(resolveCaptureArgv(has()), null);
            assert(missingPrograms(has()).length > 0);
        }],
        ['schema defaults contain no machine-specific hardware sensors, personal themes, or flatpak commands', () => {
            const root = GLib.get_current_dir();
            const xmls = walkFiles(root).filter(p => p.endsWith('.gschema.xml'));
            assert(xmls.length >= 10, `expected schemas, got ${xmls.length}`);
            const forbidden = /alienware_wmi|dell_ddv|hsx2-square-dark|jetbrains-toolbox|smart-ai|\/usr\/bin\/flatpak|Message_status_icon_1/;
            const bad = [];
            for (const path of xmls) {
                const text = readText(path);
                for (const [, defVal] of text.matchAll(/<default>([\s\S]*?)<\/default>/g)) {
                    if (forbidden.test(defVal))
                        bad.push(`${path.slice(root.length + 1)}: ${defVal.trim()}`);
                }
            }
            assertEqual(bad.join('\n'), '', 'machine-specific schema default found');
        }],
        ['runtime source has no hardcoded /home/alienware paths, /usr/bin/gjs shebangs, or unguarded org.gnome.Weather', () => {
            const root = GLib.get_current_dir();
            const files = walkFiles(root).filter(p => /\.(js|sh|py)$/.test(p));
            const badHome = [];
            const badShebang = [];
            for (const path of files) {
                const rel = path.slice(root.length + 1);
                if (rel.startsWith('tools/diag/'))
                    continue;
                const text = readText(path);
                if (/\/home\/alienware|\/mnt\/WannaBeTheGuy/.test(text))
                    badHome.push(rel);
                if (text.startsWith('#!/usr/bin/gjs'))
                    badShebang.push(rel);
            }
            assertEqual(badHome.join(', '), '', 'hardcoded user home path in runtime code');
            assertEqual(badShebang.join(', '), '', 'hardcoded #!/usr/bin/gjs shebang (use #!/usr/bin/env gjs)');

            const weatherSrc = readText(`${root}/modules/alienware-dash-to-panel@hsx2coder/weather.js`);
            assert(!/new Gio\.Settings\(\s*\{\s*schema_id:\s*['"]org\.gnome\.Weather['"]/.test(weatherSrc),
                'weather.js must lookup org.gnome.Weather schema before constructing Gio.Settings');

            const gpuSh = readText(`${root}/modules/alienware-topbar@hsx2coder/subsystems/system-monitor/gpu_usage.sh`);
            assert(gpuSh.includes('/sys/class/drm/card[0-9]*/device'),
                'gpu_usage.sh must scan all DRM cards for amdgpu');
        }],
    ];
}
