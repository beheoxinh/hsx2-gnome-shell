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
'use strict';
const Cairo = imports.cairo;
const Gdk = imports.gi.Gdk;
const GdkPixbuf = imports.gi.GdkPixbuf;
const GLib = imports.gi.GLib;

const Prefs = imports.preferences;

// Border metrics per icon size, from Nautilus 50 (nautilus-ui-utilities.c).
const DASHES = [
    {minSize: 96, width: 3, length: 15, radius: 8},
    {minSize: 48, width: 2, length: 10, radius: 5.33},
    {minSize: 0, width: 1.5, length: 6, radius: 4},
];
const DASH_FRACTION = 13 / 20;
const SCISSORS_FRACTION = 0.6;

// Nautilus draws on a plain view with 0.15 and 0.55. A wallpaper can have any
// colour, so these are its high contrast values, with a halo like the labels.
const BORDER_ALPHA = 0.5;
const SCISSORS_ALPHA = 0.9;
const HALO_ALPHA = 0.4;

/* What Nautilus shows in place of the icon of a cut file: a dashed frame with
 * scissors inside. */
var CutIcon = class {
    constructor(codePath) {
        this._file = GLib.build_filenamev([codePath, '..', 'icons', 'hicolor', 'scalable', 'actions', 'ding-cut-symbolic.svg']);
        this._scissors = new Map();
    }

    draw(cr, width, height, scale, darkText) {
        const main = darkText ? 0 : 1;
        this._drawBorder(cr, width, height, main);
        this._drawScissors(cr, width, height, scale, main);
    }

    _drawBorder(cr, width, height, main) {
        const iconSize = Prefs.get_icon_size();
        const dash = DASHES.find(d => iconSize >= d.minSize);
        // room for the halo, which is one pixel wider on each side
        const inset = dash.width / 2 + 1;
        const right = width - inset;
        const bottom = height - inset;
        const w = right - inset;
        const h = bottom - inset;
        if (w <= 0 || h <= 0)
            return;
        const r = Math.min(dash.radius, w / 2, h / 2);
        // a whole number of dashes, so that none is cut where the path closes
        const perimeter = 2 * (w + h) - (8 - 2 * Math.PI) * r;
        const step = perimeter / Math.max(1, Math.round(perimeter / (dash.length + dash.width)));

        cr.newSubPath();
        cr.arc(right - r, inset + r, r, -Math.PI / 2, 0);
        cr.arc(right - r, bottom - r, r, 0, Math.PI / 2);
        cr.arc(inset + r, bottom - r, r, Math.PI / 2, Math.PI);
        cr.arc(inset + r, inset + r, r, Math.PI, 3 * Math.PI / 2);
        cr.closePath();
        cr.setDash([step * DASH_FRACTION, step * (1 - DASH_FRACTION)], 0);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setSourceRGBA(1 - main, 1 - main, 1 - main, HALO_ALPHA);
        cr.setLineWidth(dash.width + 2);
        cr.strokePreserve();
        cr.setSourceRGBA(main, main, main, BORDER_ALPHA);
        cr.setLineWidth(dash.width);
        cr.stroke();
    }

    _drawScissors(cr, width, height, scale, main) {
        const size = Math.round(Math.min(width, height) * SCISSORS_FRACTION);
        const scissors = this._getScissors(size, scale);
        if (!scissors)
            return;
        const x = Math.round((width - size) / 2);
        const y = Math.round((height - size) / 2);
        cr.setSourceRGBA(1 - main, 1 - main, 1 - main, HALO_ALPHA);
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]])
            cr.maskSurface(scissors, x + dx, y + dy);
        cr.setSourceRGBA(main, main, main, SCISSORS_ALPHA);
        cr.maskSurface(scissors, x, y);
    }

    _getScissors(size, scale) {
        const key = `${size}@${scale}`;
        if (!this._scissors.has(key)) {
            let surface = null;
            try {
                const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_size(this._file, size * scale, size * scale);
                surface = Gdk.cairo_surface_create_from_pixbuf(pixbuf, scale, null);
            } catch (e) {
                // kept as null: the frame alone still marks the file, and a
                // retry on every redraw would only repeat the message
                print(`Cannot load ${this._file}: ${e.message}`);
            }
            this._scissors.set(key, surface);
        }
        return this._scissors.get(key);
    }
};
