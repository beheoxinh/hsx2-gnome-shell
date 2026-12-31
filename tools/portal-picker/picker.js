// xdg-desktop-portal FileChooser backend. Not part of the Shell
// extension: D-Bus starts it as its own process (see picker-ctl.sh).
// It must run with GDK_DEBUG=no-portals, or GTK calls the portal that is
// still waiting for this very process to come up.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

// The settings portal is served through the frontend that is waiting for this
// very process: read GSettings instead.
GLib.setenv('ADW_DISABLE_PORTAL', '1', true);

const BUS_NAME = 'org.freedesktop.impl.portal.desktop.hsx2';
const OBJECT_PATH = '/org/freedesktop/portal/desktop';
const CANCELLED = 1;
const FAILED = 2;

// Set Wayland app_id / X11 WM_CLASS before Adw.init() so the shell and panel
// recognize picker windows on frame 0 before they are ever mapped.
GLib.set_prgname(BUS_NAME);
GLib.set_application_name('File Picker');

const START_US = GLib.get_monotonic_time();

// Keep GTK4/Adwaita/EGL uninitialized at login: xdg-desktop-portal probes this
// bus name at session start, and eagerly calling Adw.init() pins ~190 MB of
// idle RSS before the user ever opens a file dialog. Load UI modules on demand
// when the first dialog request actually arrives (or during --check).
let uiPromise = null;
function ensureUi() {
    uiPromise ??= (async () => {
        try {
            const t0 = GLib.get_monotonic_time();
            const [{default: Adw}, {openPicker, preloadOptionalGi}] = await Promise.all([
                import('gi://Adw?version=1'),
                import('../../lib/filePicker/window.js'),
            ]);
            await preloadOptionalGi();
            // Also initializes GTK; without that the first widget segfaults.
            Adw.init();
            const ms = Math.round((GLib.get_monotonic_time() - t0) / 1000);
            console.log(`[hsx2-picker][perf] ui-ready=${ms}ms`);
            return openPicker;
        } catch (error) {
            uiPromise = null;
            throw error;
        }
    })();
    return uiPromise;
}

// picker-ctl.sh asks this before it routes dialogs here: everything the picker
// imports and its settings loaded.
if (System.programArgs.includes('--check')) {
    const {pickerSettings} = await import('../../lib/filePicker/settings.js');
    await import('gi://Adw?version=1');
    const {preloadOptionalGi} = await import('../../lib/filePicker/window.js');
    await preloadOptionalGi();
    pickerSettings();
    System.exit(0);
}

const method = name => `
    <method name="${name}">
      <arg type="o" name="handle" direction="in"/>
      <arg type="s" name="app_id" direction="in"/>
      <arg type="s" name="parent_window" direction="in"/>
      <arg type="s" name="title" direction="in"/>
      <arg type="a{sv}" name="options" direction="in"/>
      <arg type="u" name="response" direction="out"/>
      <arg type="a{sv}" name="results" direction="out"/>
    </method>`;
const FILE_CHOOSER_XML = `<node><interface name="org.freedesktop.impl.portal.FileChooser">
    ${method('OpenFile')}${method('SaveFile')}${method('SaveFiles')}
</interface></node>`;
const REQUEST_XML = `<node><interface name="org.freedesktop.impl.portal.Request">
    <method name="Close"/>
</interface></node>`;

let activeDialogs = 0;
let gcTimerId = 0;
let idleExitTimerId = 0;
// Once GTK4/Adwaita/EGL is loaded for a dialog, the process pins ~240 MB RSS.
// Exit cleanly after 3 minutes of inactivity so D-Bus re-activates it on demand
// (~300 ms) instead of holding that memory for the rest of the session.
const IDLE_EXIT_S = (() => {
    const raw = GLib.getenv('HSX2_PICKER_IDLE_EXIT_S');
    if (raw === null || raw === '')
        return 180;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 180;
})();

function cancelIdleExit() {
    if (idleExitTimerId) {
        GLib.source_remove(idleExitTimerId);
        idleExitTimerId = 0;
    }
}

function scheduleIdleExit() {
    cancelIdleExit();
    if (activeDialogs > 0 || IDLE_EXIT_S <= 0)
        return;
    idleExitTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, IDLE_EXIT_S, () => {
        idleExitTimerId = 0;
        if (activeDialogs === 0)
            loop.quit();
        return GLib.SOURCE_REMOVE;
    });
}

function scheduleGc() {
    if (activeDialogs > 0 || gcTimerId)
        return;
    gcTimerId = GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
        gcTimerId = 0;
        if (activeDialogs === 0) {
            System.gc();
            scheduleIdleExit();
        }
        return GLib.SOURCE_REMOVE;
    });
}

const MAX_LOG_BYTES = 256 * 1024;

/** Which apps reach this picker. No paths. */
function logRequest(kind, appId, parent, title) {
    try {
        const dir = GLib.build_filenamev([GLib.get_user_state_dir(), 'hsx2-picker']);
        GLib.mkdir_with_parents(dir, 0o700);
        const file = Gio.File.new_for_path(`${dir}/requests.log`);
        try {
            const info = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_size() > MAX_LOG_BYTES) {
                file.move(Gio.File.new_for_path(`${dir}/requests.log.1`),
                    Gio.FileCopyFlags.OVERWRITE, null, null);
            }
        } catch {}
        const stream = file.append_to(Gio.FileCreateFlags.PRIVATE, null);
        const time = GLib.DateTime.new_now_local().format('%F %T');
        const window = parent.split(':')[0] || 'none';
        stream.write_all(new TextEncoder().encode(
            `${time} ${kind} app=${appId || '?'} parent=${window} title=${JSON.stringify(title)}\n`), null);
        stream.close(null);
    } catch (error) {
        logError(error, 'hsx2-picker: log');
    }
}

async function serve(kind, [handle, appId, parent, title, options], invocation) {
    let picker = null;
    let request = null;
    let replied = false;
    activeDialogs++;
    cancelIdleExit();
    if (gcTimerId) {
        GLib.source_remove(gcTimerId);
        gcTimerId = 0;
    }
    const closePicker = () => {
        const owner = picker;
        picker = null;
        try {
            owner?.destroy();
        } catch (error) {
            logError(error, 'hsx2-picker: close');
        }
    };
    const reply = (code, results = {}) => {
        if (replied)
            return;
        replied = true;
        activeDialogs = Math.max(0, activeDialogs - 1);
        try {
            try {
                request?.unexport();
            } catch (error) {
                logError(error, 'hsx2-picker: unexport');
            }
            invocation.return_value(new GLib.Variant('(ua{sv})', [code, results]));
        } finally {
            closePicker();
            scheduleGc();
        }
    };

    try {
        logRequest(kind, appId, parent, title);
        request = Gio.DBusExportedObject.wrapJSObject(REQUEST_XML, {
            Close: () => reply(CANCELLED),
        });
        request.export(Gio.DBus.session, handle);
        const openPicker = await ensureUi();
        if (replied)
            return;
        picker = openPicker({kind, appId, parent, title, options}, reply);
        // A synchronous close during present() ran before the assignment.
        if (replied)
            closePicker();
    } catch (error) {
        logError(error, `hsx2-picker: ${kind}`);
        reply(FAILED);
    }
}

const chooserObject = Gio.DBusExportedObject.wrapJSObject(FILE_CHOOSER_XML, {
    OpenFileAsync: (params, invocation) => { serve('OpenFile', params, invocation); },
    SaveFileAsync: (params, invocation) => { serve('SaveFile', params, invocation); },
    SaveFilesAsync: (params, invocation) => { serve('SaveFiles', params, invocation); },
});

const loop = new GLib.MainLoop(null, false);
Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME, Gio.BusNameOwnerFlags.NONE,
    connection => chooserObject.export(connection, OBJECT_PATH),
    () => {
        const ms = Math.round((GLib.get_monotonic_time() - START_US) / 1000);
        console.log(`[hsx2-picker][perf] bus-ready=${ms}ms`);
        scheduleIdleExit();
    },
    () => loop.quit());
loop.run();
