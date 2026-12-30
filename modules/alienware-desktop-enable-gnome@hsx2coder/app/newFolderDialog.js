/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2026 Alienware Suite contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
/* exported NewFolderDialog */
'use strict';
const Gdk = imports.gi.Gdk;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Pango = imports.gi.Pango;
const Gettext = imports.gettext;

const DesktopIconsUtil = imports.desktopIconsUtil;
const NewFolderRules = imports.newFolderRules;

/* The dialog in which Nautilus asks for a name before it creates a folder,
 * as in nautilus-new-folder-dialog.ui of Nautilus 50. What a name may be is in
 * newFolderRules.js. */

// "already exists" waits this long, so that it does not flash while typing
const DUPLICATE_DELAY_MS = 500;

const _n = text => Gettext.dgettext('nautilus', text);

var NewFolderDialog = class {
    /* onClose(name) is called once: with the accepted name, or with null */
    constructor({initialName = '', exists, onClose}) {
        this._exists = exists;
        this._onClose = onClose;
        this._delayId = 0;

        this.window = new Gtk.Window({
            type: Gtk.WindowType.TOPLEVEL,
            type_hint: Gdk.WindowTypeHint.DIALOG,
            modal: true,
            resizable: false,
            window_position: Gtk.WindowPosition.CENTER,
        });
        this.window.get_style_context().add_class('ding-name-dialog');
        const header = new Gtk.HeaderBar({title: _n('New Folder'), show_close_button: true, decoration_layout: ':close'});
        this.window.set_titlebar(header);
        this.window.set_title(_n('New Folder'));

        const content = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        content.get_style_context().add_class('ding-name-content');
        this.entry = new Gtk.Entry({text: initialName});
        const label = new Gtk.Label({
            label: _n('_Folder Name'),
            use_underline: true,
            mnemonic_widget: this.entry,
            xalign: 0,
            margin_bottom: 6,
        });
        this.warning = new Gtk.Label({
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            xalign: 0,
            max_width_chars: 40,
            margin_top: 6,
            no_show_all: true,
        });
        this.warning.get_style_context().add_class('ding-name-warning');
        this.button = new Gtk.Button({
            label: _n('_Create'),
            use_underline: true,
            halign: Gtk.Align.CENTER,
            margin_top: 18,
        });
        this.button.get_style_context().add_class('suggested-action');
        this.button.get_style_context().add_class('ding-name-create');
        for (const widget of [label, this.entry, this.warning, this.button])
            content.pack_start(widget, false, false, 0);
        this.window.add(content);

        this.entry.connect('changed', () => this._validate());
        this.entry.connect('activate', () => this._accept());
        this.button.connect('clicked', () => this._accept());
        this.window.connect('delete-event', () => {
            this._close(null);
            return true;
        });
        this.window.connect('key-press-event', (_window, event) => {
            if (event.get_keyval()[1] !== Gdk.KEY_Escape)
                return false;
            this._close(null);
            return true;
        });

        DesktopIconsUtil.windowHidePagerTaskbarModal(this.window, true);
        this.window.show_all();
        this._validate();
        this.entry.grab_focus();
    }

    present() {
        this.window?.present();
    }

    _say(message) {
        this.warning.label = message;
        this.warning.visible = message !== '';
        const style = this.entry.get_style_context();
        if (message)
            style.add_class('warning');
        else
            style.remove_class('warning');
    }

    _cancelDelay() {
        if (this._delayId)
            GLib.source_remove(this._delayId);
        this._delayId = 0;
    }

    _validate() {
        this._cancelDelay();
        const {passed, message, duplicate} = NewFolderRules.checkName(this.entry.text, this._exists);
        this.button.sensitive = passed;
        if (!duplicate) {
            this._say(message);
            return;
        }
        this._say('');
        this._delayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DUPLICATE_DELAY_MS, () => {
            this._delayId = 0;
            this._say(message);
            return GLib.SOURCE_REMOVE;
        });
    }

    _accept() {
        // checked again: the disk may have changed since the last key
        const {name, passed, message} = NewFolderRules.checkName(this.entry.text, this._exists);
        if (passed) {
            this._close(name);
            return;
        }
        this._cancelDelay();
        this.button.sensitive = false;
        this._say(message);
    }

    _close(name) {
        if (!this.window)
            return;
        this._cancelDelay();
        const window = this.window;
        this.window = null;
        window.destroy();
        this._onClose(name);
    }
};
