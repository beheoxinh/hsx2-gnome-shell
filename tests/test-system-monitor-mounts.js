import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { buildMountList } from '../modules/alienware-topbar@hsx2coder/subsystems/system-monitor/common.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [, bytes] = file.load_contents(null);
    return new TextDecoder().decode(bytes);
}

const SRC = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';

export function run({ assert, assertEqual }) {
    return [
        [
            'buildMountList puts /tmp last after base mounts and dynamic volume mounts',
            () => {
                const mounts = buildMountList(
                    ['/'],
                    ['/mnt/Working', '/mnt/WannaBeTheGuy', '/mnt/SubSystem'],
                    ['/tmp']
                );
                assertEqual(
                    JSON.stringify(mounts),
                    JSON.stringify(['/', '/mnt/Working', '/mnt/WannaBeTheGuy', '/mnt/SubSystem', '/tmp'])
                );
                assertEqual(mounts[mounts.length - 1], '/tmp');
            },
        ],
        [
            'buildMountList keeps /tmp last when extra volumes are added or removed',
            () => {
                const withExtra = buildMountList(
                    ['/', '/usr'],
                    ['/mnt/Working', '/run/media/alienware/USB'],
                    ['/tmp']
                );
                assertEqual(withExtra[withExtra.length - 1], '/tmp');
                assertEqual(withExtra.length, 5);

                const withoutVolumes = buildMountList(['/', '/usr'], [], ['/tmp']);
                assertEqual(
                    JSON.stringify(withoutVolumes),
                    JSON.stringify(['/', '/usr', '/tmp'])
                );
            },
        ],
        [
            'buildMountList filters excluded prefixes, empties, and duplicates while keeping tail /tmp',
            () => {
                const mounts = buildMountList(
                    ['/', null, '/'],
                    ['/boot', '/boot/efi', '/home', '/home/alienware', '/tmp', '/tmp/.mount_AppImage', '', null, '/mnt/Data', '/mnt/Data'],
                    ['/tmp', '/tmp']
                );
                assertEqual(
                    JSON.stringify(mounts),
                    JSON.stringify(['/', '/mnt/Data', '/tmp'])
                );
            },
        ],
        [
            'buildMountList omits /tmp when tailMounts is empty',
            () => {
                const mounts = buildMountList(['/'], ['/mnt/Working', '/tmp'], []);
                assertEqual(
                    JSON.stringify(mounts),
                    JSON.stringify(['/', '/mnt/Working'])
                );
            },
        ],
        [
            'smMountsMonitor wires tail_mounts and buildMountList into refresh',
            () => {
                const src = readText(SRC);
                const ctorStart = src.indexOf('const smMountsMonitor = class');
                const refreshStart = src.indexOf('    refresh() {', ctorStart);
                const refreshEnd = src.indexOf('    add_listener(cb) {', refreshStart);
                const ctorBody = src.slice(ctorStart, refreshStart);
                const refreshBody = src.slice(refreshStart, refreshEnd);

                assert(ctorBody.includes("this.is_sys_mount('/tmp/')"),
                    'smMountsMonitor constructor must check /tmp/ mountpoint status');
                assert(ctorBody.includes('this.tail_mounts'),
                    'smMountsMonitor constructor must initialize tail_mounts');
                assert(refreshBody.includes('buildMountList(this.base_mounts,'),
                    'smMountsMonitor.refresh() must assemble mounts with buildMountList');
                assert(refreshBody.includes('this.tail_mounts'),
                    'smMountsMonitor.refresh() must pass this.tail_mounts to buildMountList');
            },
        ],
    ];
}
