import Gio from 'gi://Gio';

const STANDALONE = 'wmclass-helper@local';
const BUS_NAME = 'org.gnome.Shell.WMClassHelper';
const OBJECT_PATH = '/org/gnome/Shell/WMClassHelper';
const XML = `<node>
  <interface name="${BUS_NAME}">
    <method name="GetFocusedWindowClass"><arg name="wm_class" type="s" direction="out"/></method>
    <method name="GetFocusedWindowAppId"><arg name="app_id" type="s" direction="out"/></method>
    <method name="GetFocusedWindowPID"><arg name="pid" type="i" direction="out"/></method>
  </interface>
</node>`;

function exportHelper(overview, display, gio) {
    const session = gio.DBus.session;
    const object = gio.DBusExportedObject.wrapJSObject(XML, {
        GetFocusedWindowClass() {
            return overview?.visible ? 'org.gnome.Overview' : display.focus_window?.get_wm_class?.() || '';
        },
        GetFocusedWindowAppId() {
            if (overview?.visible)
                return 'org.gnome.Overview';
            const win = display.focus_window;
            return win?.get_sandboxed_app_id?.() || win?.get_gtk_application_id?.() || win?.get_wm_class?.() || '';
        },
        GetFocusedWindowPID() {
            return overview?.visible ? 0 : display.focus_window?.get_pid?.() || 0;
        },
    });
    object.export(session, OBJECT_PATH);
    let id;
    try {
        id = session.own_name(BUS_NAME, gio.BusNameOwnerFlags.NONE, null, null);
    } catch (e) {
        object.unexport();
        throw e;
    }
    return () => {
        try {
            object.unexport();
        } finally {
            session.unown_name(id);
        }
    };
}

// Both extensions share the Shell's session connection, so a bus name check
// alone would not protect the object path from a second export.
export function watchWMClassHelper(settings, manager, states, overview, display, gio = Gio, report = logError) {
    let release = null;
    let stateId = 0;
    function sync() {
        const enabled = settings.get_boolean('wm-class-helper');
        if (enabled && !stateId) {
            stateId = manager.connect('extension-state-changed', (_manager, ext) => {
                if (ext.uuid === STANDALONE)
                    sync();
            });
        } else if (!enabled && stateId) {
            manager.disconnect(stateId);
            stateId = 0;
        }
        // DEACTIVATING is emitted *before* disable() unexports the old path.
        const state = enabled && manager.lookup(STANDALONE)?.state;
        const standalone = state != null && (state === (states.ACTIVE ?? states.ENABLED) ||
            state === (states.ACTIVATING ?? states.ENABLING) ||
            state === (states.DEACTIVATING ?? states.DISABLING));
        if (!enabled || standalone) {
            release?.();
            release = null;
        } else if (!release) {
            try {
                release = exportHelper(overview, display, gio);
            } catch (e) {
                report(e, '[alienware-suite] WMClass Helper');
            }
        }
    }
    const id = settings.connect('changed::wm-class-helper', sync);
    sync();
    return () => {
        settings.disconnect(id);
        if (stateId)
            manager.disconnect(stateId);
        release?.();
    };
}
