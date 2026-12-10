// Keyboard Shortcut: the task manager key's app lookup, and the watch that
// runs a pass when the first task manager app appears or the last one goes,
// so the status follows an install or a removal (quick keys spec §4.5).
import {TaskManagerApps} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/keyboard/taskManagerApps.js';

const MC = 'io.missioncenter.MissionCenter.desktop';
const SM = 'org.gnome.SystemMonitor.desktop';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

/** a Shell.AppSystem stand-in: lookup_app over a set, GObject-style signals */
function fakeApps(installed) {
    const set = new Set(installed);
    const handlers = new Map();
    let next = 1;
    return {
        set,
        handlers,
        lookup_app: id => set.has(id) ? {id} : null,
        connect(signal, fn) {
            const id = next++;
            handlers.set(id, [signal, fn]);
            return id;
        },
        disconnect(id) {
            if (!handlers.delete(id))
                throw new Error(`no handler ${id}`);
        },
        emit(signal) {
            for (const [s, fn] of [...handlers.values()]) {
                if (s === signal)
                    fn(this);
            }
        },
    };
}

export default [
    ['task manager apps: Mission Center first, then System Monitor, else none', () => {
        eq(new TaskManagerApps(fakeApps([SM, MC]), () => {}).find()?.id, MC, 'both');
        eq(new TaskManagerApps(fakeApps([SM]), () => {}).find()?.id, SM, 'System Monitor only');
        eq(new TaskManagerApps(fakeApps([]), () => {}).find(), null, 'none');
    }],
    ['task manager apps: a pass runs when the first app appears or the last one goes', () => {
        const apps = fakeApps([]);
        let passes = 0;
        const t = new TaskManagerApps(apps, () => passes++);
        eq(t.watch(), false, 'no app at the first pass');
        apps.emit('installed-changed');
        eq(passes, 0, 'another app installed: no pass');
        apps.set.add(SM);
        apps.emit('installed-changed');
        eq(passes, 1, 'System Monitor installed: one pass');
        eq(t.watch(), true, 'the pass sees it');
        apps.set.add(MC);
        apps.emit('installed-changed');
        eq(passes, 1, 'Mission Center added while System Monitor is there: no pass');
        apps.set.delete(MC);
        apps.set.delete(SM);
        apps.emit('installed-changed');
        eq(passes, 2, 'the last one removed: one pass');
        eq(t.watch(), false, 'the pass sees none');
        apps.emit('installed-changed');
        eq(passes, 2, 'still none: no pass');
    }],
    ['task manager apps: watch connects once, unwatch disconnects', () => {
        const apps = fakeApps([]);
        let passes = 0;
        const t = new TaskManagerApps(apps, () => passes++);
        t.watch();
        t.watch();
        eq(apps.handlers.size, 1, 'one handler after two passes');
        t.unwatch();
        eq(apps.handlers.size, 0, 'no handler after unwatch');
        t.unwatch();
        apps.set.add(SM);
        apps.emit('installed-changed');
        eq(passes, 0, 'no pass while not watching');
        assert(t.watch() === true, 'watching again reads the apps now');
        eq(apps.handlers.size, 1, 'connected again');
    }],
];
