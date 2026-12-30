// xdg-desktop-portal FileChooser backend. Not part of the Shell
// extension: D-Bus starts it as its own process (see picker-ctl.sh).
// It must run with GDK_DEBUG=no-portals, or GTK calls the portal that is
// still waiting for this very process to come up.

import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {pickerSettings} from '../../lib/filePicker/settings.js';
import {openPicker} from '../../lib/filePicker/window.js';

// picker-ctl.sh asks this before it routes dialogs here: everything the picker
// imports and its settings loaded.
if (System.programArgs.includes('--check')) {
    pickerSettings();
    System.exit(0);
}

// The settings portal is served through the frontend that is waiting for this
// very process: read GSettings instead.
GLib.setenv('ADW_DISABLE_PORTAL', '1', true);
// Also initializes GTK; without that the first widget segfaults.
Adw.init();

const BUS_NAME = 'org.freedesktop.impl.portal.desktop.hsx2';
const OBJECT_PATH = '/org/freedesktop/portal/desktop';
const CANCELLED = 1;
const FAILED = 2;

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

/** Which apps reach this picker. No paths. */
function logRequest(kind, appId, parent, title) {
    try {
        const dir = GLib.build_filenamev([GLib.get_user_state_dir(), 'hsx2-picker']);
        GLib.mkdir_with_parents(dir, 0o700);
        const stream = Gio.File.new_for_path(`${dir}/requests.log`)
            .append_to(Gio.FileCreateFlags.PRIVATE, null);
        const time = GLib.DateTime.new_now_local().format('%F %T');
        const window = parent.split(':')[0] || 'none';
        stream.write_all(new TextEncoder().encode(
            `${time} ${kind} app=${appId || '?'} parent=${window} title=${JSON.stringify(title)}\n`), null);
        stream.close(null);
    } catch (error) {
        logError(error, 'hsx2-picker: log');
    }
}

function serve(kind, [handle, appId, parent, title, options], invocation) {
    let picker = null;
    let request = null;
    let replied = false;
    const reply = (code, results = {}) => {
        if (replied)
            return;
        replied = true;
        request?.unexport();
        invocation.return_value(new GLib.Variant('(ua{sv})', [code, results]));
        try {
            picker?.destroy();
        } catch (error) {
            logError(error, 'hsx2-picker: close');
        }
    };

    try {
        logRequest(kind, appId, parent, title);
        request = Gio.DBusExportedObject.wrapJSObject(REQUEST_XML, {
            Close: () => reply(CANCELLED),
        });
        request.export(Gio.DBus.session, handle);
        picker = openPicker({kind, appId, parent, title, options}, reply);
    } catch (error) {
        logError(error, `hsx2-picker: ${kind}`);
        reply(FAILED);
    }
}

const chooserObject = Gio.DBusExportedObject.wrapJSObject(FILE_CHOOSER_XML, {
    OpenFileAsync: (params, invocation) => serve('OpenFile', params, invocation),
    SaveFileAsync: (params, invocation) => serve('SaveFile', params, invocation),
    SaveFilesAsync: (params, invocation) => serve('SaveFiles', params, invocation),
});

const loop = new GLib.MainLoop(null, false);
Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME, Gio.BusNameOwnerFlags.NONE,
    connection => chooserObject.export(connection, OBJECT_PATH),
    null,
    () => loop.quit());
loop.run();
