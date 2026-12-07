// This file is part of the AppIndicator/KStatusNotifierItem GNOME Shell extension
//
// This program is free software; you can redistribute it and/or
// modify it under the terms of the GNU General Public License
// as published by the Free Software Foundation; either version 2
// of the License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program; if not, write to the Free Software
// Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA.

import GLib from 'gi://GLib';
export let StatusNotifierItem = null;
export let StatusNotifierWatcher = null;
export let DBusMenu = null;

let _cachedXml = null;

// loads a xml file into an in-memory string
function loadInterfaceXml(extension, filename) {
    const interfacesDir = extension.dir.get_child('interfaces-xml');
    const file = interfacesDir.get_child(filename);
    const [result, contents] = GLib.file_get_contents(file.get_path());

    if (result) {
        const nodeContents = contents instanceof Uint8Array
            ? new TextDecoder().decode(contents)
            : String(contents);
        return `<node>${nodeContents}</node>`;
    } else {
        throw new Error(`AppIndicatorSupport: Could not load file: ${filename}`);
    }
}

export function initialize(extension) {
    if (!_cachedXml) {
        _cachedXml = {
            item: loadInterfaceXml(extension, 'StatusNotifierItem.xml'),
            watcher: loadInterfaceXml(extension, 'StatusNotifierWatcher.xml'),
            menu: loadInterfaceXml(extension, 'DBusMenu.xml'),
        };
    }
    StatusNotifierItem = _cachedXml.item;
    StatusNotifierWatcher = _cachedXml.watcher;
    DBusMenu = _cachedXml.menu;
}

export function destroy() {
    StatusNotifierItem = null;
    StatusNotifierWatcher = null;
    DBusMenu = null;
}
