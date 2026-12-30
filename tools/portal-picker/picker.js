// Prototype xdg-desktop-portal FileChooser backend. Not part of the Shell
// extension: D-Bus starts it as its own process (see picker-ctl.sh).
// It must run with GDK_DEBUG=no-portals, or GTK calls the portal that is
// still waiting for this very process to come up.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import GdkWayland from 'gi://GdkWayland?version=4.0';

// Importing Gtk 4 as an ES module does not initialize it: without this the
// first widget segfaults.
Gtk.init();

const BUS_NAME = 'org.freedesktop.impl.portal.desktop.hsx2';
const OBJECT_PATH = '/org/freedesktop/portal/desktop';
const DONE = 0;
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

/** Which apps reach this picker: the point of the prototype. No paths. */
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

/** `ay` path options are NUL-terminated byte strings. */
const fileFromBytes = bytes => bytes
    ? Gio.File.new_for_path(new TextDecoder().decode(bytes).replace(/\0+$/, ''))
    : null;

function buildFilter([name, rules]) {
    const filter = new Gtk.FileFilter({name});
    for (const [type, value] of rules) {
        if (type === 0)
            filter.add_pattern(value);
        else
            filter.add_mime_type(value);
    }
    return filter;
}

function listItems(model) {
    return Array.from({length: model.get_n_items()}, (_, i) => model.get_item(i));
}

const isDirectory = file =>
    file.query_file_type(Gio.FileQueryInfoFlags.NONE, null) === Gio.FileType.DIRECTORY;

/** Build the window for one request; `reply(code, results)` ends it. */
function openPicker(kind, parent, title, options, reply) {
    const option = key => options[key]?.recursiveUnpack();
    const multiple = kind === 'OpenFile' && !!option('multiple');
    let action = Gtk.FileChooserAction.OPEN;
    if (kind === 'SaveFile')
        action = Gtk.FileChooserAction.SAVE;
    else if (kind === 'SaveFiles' || option('directory'))
        action = Gtk.FileChooserAction.SELECT_FOLDER;

    const chooser = new Gtk.FileChooserWidget({
        action, select_multiple: multiple, hexpand: true, vexpand: true,
    });

    const filters = new Map();
    const current = option('current_filter');
    for (const spec of option('filters') ?? []) {
        const filter = buildFilter(spec);
        filters.set(filter, spec);
        chooser.add_filter(filter);
        if (current && spec[0] === current[0])
            chooser.set_filter(filter);
    }
    if (current && !filters.size) {
        const filter = buildFilter(current);
        filters.set(filter, current);
        chooser.add_filter(filter);
    }

    const choices = option('choices') ?? [];
    for (const [id, label, entries, initial] of choices) {
        chooser.add_choice(id, label,
            entries.length ? entries.map(e => e[0]) : null,
            entries.length ? entries.map(e => e[1]) : null);
        if (initial)
            chooser.set_choice(id, initial);
    }

    const folder = fileFromBytes(option('current_folder'));
    if (folder)
        chooser.set_current_folder(folder);
    if (kind === 'SaveFile') {
        const file = fileFromBytes(option('current_file'));
        if (file)
            chooser.set_file(file);
        else if (option('current_name'))
            chooser.set_current_name(option('current_name'));
    }

    const window = new Gtk.Window({
        title: title || 'HSX2 File Picker',
        default_width: 900,
        default_height: 600,
        modal: option('modal') ?? true,
        child: chooser,
    });
    const header = new Gtk.HeaderBar({show_title_buttons: false});
    const heading = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.CENTER});
    heading.append(new Gtk.Label({label: window.title, css_classes: ['title']}));
    heading.append(new Gtk.Label({label: 'HSX2 prototype', css_classes: ['subtitle']}));
    header.title_widget = heading;
    const fallbackLabel = action === Gtk.FileChooserAction.SAVE ? '_Save' : '_Open';
    const cancel = new Gtk.Button({label: '_Cancel', use_underline: true});
    const accept = new Gtk.Button({
        label: option('accept_label') || fallbackLabel,
        use_underline: true,
        css_classes: ['suggested-action'],
    });
    header.pack_start(cancel);
    header.pack_end(accept);
    window.set_titlebar(header);
    window.set_default_widget(accept);

    const finish = files => {
        // The portal contract only carries file:// URIs.
        if (files.some(file => !file.get_path())) {
            new Gtk.AlertDialog({message: 'Only local files can be returned.'}).show(window);
            return;
        }
        const results = {
            uris: new GLib.Variant('as', files.map(f => GLib.filename_to_uri(f.get_path(), null))),
        };
        if (choices.length) {
            results.choices = new GLib.Variant('a(ss)',
                choices.map(([id]) => [id, chooser.get_choice(id) ?? '']));
        }
        const filter = filters.get(chooser.get_filter());
        if (filter)
            results.current_filter = new GLib.Variant('(sa(us))', filter);
        if (kind === 'OpenFile')
            results.writable = new GLib.Variant('b', true);
        reply(DONE, results);
    };

    // A bare FileChooserWidget never asks before overwriting.
    const confirmOverwrite = (files, then) => {
        const existing = files.filter(file => file.query_exists(null));
        if (!existing.length) {
            then();
            return;
        }
        const dialog = new Gtk.AlertDialog({
            message: `Replace “${existing[0].get_basename()}”?`,
            buttons: ['Cancel', 'Replace'],
            cancel_button: 0,
            default_button: 0,
        });
        if (existing.length > 1)
            dialog.detail = `and ${existing.length - 1} more`;
        dialog.choose(window, null, (source, result) => {
            try {
                if (source.choose_finish(result) === 1)
                    then();
            } catch {
                // dismissed, or the request ended first
            }
        });
    };

    accept.connect('clicked', () => {
        if (action === Gtk.FileChooserAction.SELECT_FOLDER) {
            let chosen = listItems(chooser.get_files());
            if (!chosen.length)
                chosen = [chooser.get_current_folder()].filter(Boolean);
            if (!chosen.length || !chosen.every(isDirectory))
                return;
            if (kind !== 'SaveFiles') {
                finish(chosen);
                return;
            }
            const targets = (option('files') ?? []).map(name =>
                chosen[0].get_child(fileFromBytes(name).get_basename()));
            confirmOverwrite(targets, () => finish(targets));
            return;
        }

        if (action === Gtk.FileChooserAction.SAVE) {
            const file = chooser.get_file();
            if (!file || !chooser.get_current_name())
                return;
            if (isDirectory(file)) {
                chooser.set_current_folder(file);
                return;
            }
            confirmOverwrite([file], () => finish([file]));
            return;
        }

        const files = multiple
            ? listItems(chooser.get_files())
            : [chooser.get_file()].filter(Boolean);
        if (files.length === 1 && isDirectory(files[0])) {
            chooser.set_current_folder(files[0]);
            return;
        }
        if (files.length && files.every(file => file.query_exists(null)))
            finish(files);
    });

    cancel.connect('clicked', () => reply(CANCELLED));
    window.connect('close-request', () => {
        reply(CANCELLED);
        return true;
    });
    // Bubble phase: the search bar and path entry consume Escape first.
    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_controller, keyval) => {
        if (keyval !== 0xff1b)
            return false;
        reply(CANCELLED);
        return true;
    });
    window.add_controller(keys);

    window.present();
    // xdg-foreign: stack the picker on the window that asked for it.
    const surface = window.get_surface();
    if (parent.startsWith('wayland:') && surface instanceof GdkWayland.WaylandToplevel)
        surface.set_transient_for_exported(parent.slice('wayland:'.length));
    return window;
}

function serve(kind, [handle, appId, parent, title, options], invocation) {
    let window = null;
    let request = null;
    let replied = false;
    const reply = (code, results = {}) => {
        if (replied)
            return;
        replied = true;
        request?.unexport();
        window?.destroy();
        invocation.return_value(new GLib.Variant('(ua{sv})', [code, results]));
    };

    try {
        logRequest(kind, appId, parent, title);
        request = Gio.DBusExportedObject.wrapJSObject(REQUEST_XML, {
            Close: () => reply(CANCELLED),
        });
        request.export(Gio.DBus.session, handle);
        window = openPicker(kind, parent, title, options, reply);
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
