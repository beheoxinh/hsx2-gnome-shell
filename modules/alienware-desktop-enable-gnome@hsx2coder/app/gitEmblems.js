/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2025 Alienware Suite contributors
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
/* exported GitEmblems */
'use strict';
const Gdk = imports.gi.Gdk;
const Gtk = imports.gi.Gtk;

const {State} = imports.gitStatus;

/* The emblem of each state, the same as in nautilus/git_status_emblems.py.
 * The other names are for icon themes without these emblems, such as Adwaita;
 * they are symbolic icons, drawn in the color. */
const EMBLEMS = new Map([
    [State.CLEAN, [['emblem-checked', 'emblem-ok-symbolic', 'object-select-symbolic'], '#2ec27e']],
    [State.UNTRACKED, [['emblem-question', 'dialog-question-symbolic'], '#9a9996']],
    [State.STAGED, [['emblem-added', 'list-add-symbolic'], '#3584e4']],
    [State.MODIFIED, [['emblem-warning', 'dialog-warning-symbolic'], '#e5a50a']],
    [State.CONFLICT, [['emblem-error', 'dialog-error-symbolic'], '#e01b24']],
]);

/* Draws the git emblems over the icons. They are loaded once for each size. */
var GitEmblems = class {
    constructor() {
        this._surfaces = new Map();
        this._theme = Gtk.IconTheme.get_default();
        this._theme.connect('changed', () => this._surfaces.clear());
    }

    draw(cr, state, x, y, size, scale) {
        const surface = this._getSurface(state, size, scale);
        if (!surface)
            return;
        cr.setSourceSurface(surface, x, y);
        cr.paint();
    }

    _getSurface(state, size, scale) {
        const key = `${state}/${size}@${scale}`;
        if (!this._surfaces.has(key))
            this._surfaces.set(key, this._load(state, size, scale));
        return this._surfaces.get(key);
    }

    // null when there is no such icon: kept, so that it is not searched again
    _load(state, size, scale) {
        const [names, color] = EMBLEMS.get(state);
        try {
            const info = this._theme.choose_icon_for_scale(names, size, scale, Gtk.IconLookupFlags.FORCE_SIZE);
            if (!info)
                return null;
            const rgba = new Gdk.RGBA();
            rgba.parse(color);
            const pixbuf = info.is_symbolic() ? info.load_symbolic(rgba, null, null, null)[0] : info.load_icon();
            return Gdk.cairo_surface_create_from_pixbuf(pixbuf, scale, null);
        } catch (e) {
            print(`Cannot load the emblem ${names[0]}: ${e.message}`);
            return null;
        }
    }
};
