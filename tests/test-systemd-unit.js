// Pure-function tests: a tray app's systemd unit, read from /proc.
import {
    appIdsFromUnit,
    appUnitPath,
    cgroupPath,
    parentPidFromStat,
} from '../modules/alienware-topbar@hsx2coder/subsystems/appindicator/systemdUnit.js';

const APP_SLICE = '/user.slice/user-1000.slice/user@1000.service/app.slice';

const fail = msg => {
    throw new Error(msg);
};

const expectIds = (unit, want) => {
    const got = JSON.stringify(appIdsFromUnit(appUnitPath(`${APP_SLICE}/${unit}`)));
    if (got !== JSON.stringify(want))
        fail(`${unit}: ${got}, want ${JSON.stringify(want)}`);
};

export default [
    ['cgroup v2 path from /proc/<pid>/cgroup', () => {
        if (cgroupPath(`0::${APP_SLICE}/app-gnome-x-1.scope\n`) !== `${APP_SLICE}/app-gnome-x-1.scope`)
            fail('path');
        if (cgroupPath('1:name=systemd:/\n') !== '' || cgroupPath(undefined) !== '')
            fail('no v2 line');
    }],
    ['scope started by GNOME Shell drops the launcher', () => {
        expectIds('app-gnome-ai.hsx2bridgeweb-1438735.scope',
            ['gnome-ai.hsx2bridgeweb', 'ai.hsx2bridgeweb']);
    }],
    ['scope without a launcher', () => {
        expectIds('app-antigravity-17276.scope', ['antigravity']);
    }],
    ['escaped "-" stays inside the id', () => {
        expectIds('app-gnome-google\\x2dchrome-1234.scope', ['gnome-google-chrome', 'google-chrome']);
    }],
    ['flatpak scope', () => {
        expectIds('app-flatpak-org.telegram.desktop-5678.scope',
            ['flatpak-org.telegram.desktop', 'org.telegram.desktop']);
    }],
    ['autostart service', () => {
        expectIds('app-gnome-org.gnome.Evolution\\x2dalarm\\x2dnotify@autostart.service',
            ['gnome-org.gnome.Evolution-alarm-notify', 'org.gnome.Evolution-alarm-notify']);
    }],
    ['cgroup nested inside the app unit', () => {
        const unit = `${APP_SLICE}/app-gnome-firefox-42.scope`;
        if (appUnitPath(`${unit}/tab-1`) !== unit)
            fail('unit path');
        expectIds('app-gnome-firefox-42.scope/tab-1', ['gnome-firefox', 'firefox']);
    }],
    ['plain services and terminal tabs are not apps', () => {
        expectIds('gpu_indicator.service', []);
        expectIds('vte-spawn-0c1d.scope', []);
        if (appUnitPath(APP_SLICE) !== '' || appUnitPath('') !== '')
            fail('slice');
    }],
    ['parent pid from /proc/<pid>/stat', () => {
        if (parentPidFromStat('4242 (gjs) S 4100 4242 4100 0 -1') !== 4100)
            fail('plain');
        if (parentPidFromStat('77 (a ) b) R 12 77 77 0') !== 12)
            fail('name with ") "');
        if (parentPidFromStat('') !== 0 || parentPidFromStat(undefined) !== 0)
            fail('empty');
    }],
];
