// Unit tests: fake the Shell, settings signals and session bus entirely in process.
import Gio from 'gi://Gio';
import {watchWMClassHelper} from '../lib/wmClassHelper.js';

function signals() {
    const handlers = new Map();
    let next = 1;
    return {
        handlers,
        connect(name, fn) {
            handlers.set(next, {name, fn});
            return next++;
        },
        disconnect(id) { handlers.delete(id); },
        emit(name, arg) {
            for (const h of [...handlers.values()]) {
                if (h.name === name)
                    h.fn(this, arg);
            }
        },
    };
}

function fixture(assertEqual, enabled = true, state = 2) {
    const settings = signals();
    const manager = signals();
    const standalone = {uuid: 'wmclass-helper@local', state};
    manager.lookup = uuid => uuid === standalone.uuid ? standalone : null;
    settings.get_boolean = key => {
        assertEqual(key, 'wm-class-helper');
        return enabled;
    };
    const calls = [];
    const shell = {overview: {}, display: {}, calls, manager, settings};
    const session = {
        own_name(name, flags) {
            assertEqual(name, 'org.gnome.Shell.WMClassHelper');
            assertEqual(flags, Gio.BusNameOwnerFlags.NONE);
            if (shell.failOwn)
                throw new Error('name unavailable');
            calls.push('own');
            return 42;
        },
        unown_name(id) {
            assertEqual(id, 42);
            calls.push('release');
        },
    };
    const gio = {
        DBus: {session}, BusNameOwnerFlags: Gio.BusNameOwnerFlags,
        DBusExportedObject: {
            wrapJSObject(xml, methods) {
                shell.iface = Gio.DBusNodeInfo.new_for_xml(xml).interfaces[0];
                shell.methods = methods;
                return {
                    export(bus, path) {
                        assertEqual(bus, session);
                        assertEqual(path, '/org/gnome/Shell/WMClassHelper');
                        if (shell.failExport)
                            throw new Error('duplicate path');
                        calls.push('export');
                    },
                    unexport() { calls.push('unexport'); },
                };
            },
        },
    };
    shell.toggle = value => {
        enabled = value;
        settings.emit('changed::wm-class-helper');
    };
    shell.changeState = value => {
        standalone.state = value;
        manager.emit('extension-state-changed', standalone);
    };
    shell.stop = watchWMClassHelper(settings, manager, {ACTIVE: 1, ACTIVATING: 8, DEACTIVATING: 7},
        shell.overview, shell.display, gio, e => calls.push(e.message));
    return shell;
}

export function run({assertEqual}) {
    return [
        ['unit: original API and fresh focus on every request', () => {
            const f = fixture(assertEqual);
            assertEqual(f.iface.name, 'org.gnome.Shell.WMClassHelper');
            assertEqual(f.iface.methods.map(m => `${m.name}(${m.in_args.length}):${m.out_args.map(a => a.signature)}`).join(','),
                'GetFocusedWindowClass(0):s,GetFocusedWindowAppId(0):s,GetFocusedWindowPID(0):i');
            const m = f.methods;
            assertEqual(m.GetFocusedWindowClass(), '');
            assertEqual(m.GetFocusedWindowAppId(), '');
            assertEqual(m.GetFocusedWindowPID(), 0);
            const win = f.display.focus_window = {
                get_wm_class: () => 'Editor', get_pid: () => 321,
                get_sandboxed_app_id: () => 'sandbox', get_gtk_application_id: () => 'gtk',
            };
            assertEqual(m.GetFocusedWindowClass(), 'Editor');
            assertEqual(m.GetFocusedWindowAppId(), 'sandbox');
            assertEqual(m.GetFocusedWindowPID(), 321);
            win.get_sandboxed_app_id = () => '';
            assertEqual(m.GetFocusedWindowAppId(), 'gtk');
            delete win.get_gtk_application_id;
            assertEqual(m.GetFocusedWindowAppId(), 'Editor');
            f.overview.visible = true;
            assertEqual(m.GetFocusedWindowClass(), 'org.gnome.Overview');
            assertEqual(m.GetFocusedWindowAppId(), 'org.gnome.Overview');
            assertEqual(m.GetFocusedWindowPID(), 0);
            f.overview.visible = false;
            f.display.focus_window = {};
            assertEqual(m.GetFocusedWindowClass(), '');
            assertEqual(m.GetFocusedWindowPID(), 0);
            f.stop();
        }],
        ['unit: opt-in, live toggle, disable while active and signal cleanup', () => {
            const f = fixture(assertEqual, false);
            assertEqual(f.calls.length, 0);
            f.toggle(true);
            f.manager.emit('extension-state-changed', {uuid: 'other'});
            f.toggle(true);
            assertEqual(f.calls.join(), 'export,own');
            f.toggle(false);
            assertEqual(f.calls.join(), 'export,own,unexport,release');
            f.toggle(true);
            f.stop();
            f.changeState(2);
            f.toggle(true);
            assertEqual(f.calls.join(), 'export,own,unexport,release,export,own,unexport,release');
            assertEqual(f.manager.handlers.size + f.settings.handlers.size, 0);
        }],
        ['unit: yield to standalone helper and resume after it stops', () => {
            const f = fixture(assertEqual, true, 1);
            assertEqual(f.calls.length, 0);
            f.changeState(7);
            assertEqual(f.calls.length, 0);
            f.changeState(2);
            f.changeState(8);
            assertEqual(f.calls.join(), 'export,own,unexport,release');
            f.changeState(1);
            assertEqual(f.calls.join(), 'export,own,unexport,release');
            f.changeState(2);
            assertEqual(f.calls.join(), 'export,own,unexport,release,export,own');
            f.stop();
        }],
        ['unit: failed export never owns name, failed ownership rolls back export', () => {
            const f = fixture(assertEqual, false);
            f.failExport = true;
            f.toggle(true);
            assertEqual(f.calls.join(), 'duplicate path');
            f.toggle(false);
            f.failExport = false;
            f.failOwn = true;
            f.toggle(true);
            f.stop();
            assertEqual(f.calls.join(), 'duplicate path,export,unexport,name unavailable');
        }],
    ];
}
