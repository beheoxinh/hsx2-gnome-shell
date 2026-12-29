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
/* exported placeInOrder */
'use strict';

/* Finds a cell for each icon when their places come from another grid, such as
 * one with smaller cells. Looking for the nearest free cell one icon at a time
 * mixes them up as soon as two want the same one. Here they are taken column by
 * column: a column keeps its cells when all are free, else its icons follow
 * each other in the free cells after them.
 *
 * `points` are pixels inside the grid, `isFree(column, row)` tells which cells
 * can be used, and `corner` is where the icons start: [right, bottom]. There
 * must be a free cell for each point. Returns [column, row] for each point. */
function placeInOrder(points, {columns, rows, cellWidth, cellHeight, corner, isFree}) {
    const clamp = (value, max) => Math.max(0, Math.min(value, max));
    const flipColumn = column => corner[0] ? columns - 1 - column : column;
    const flipRow = row => corner[1] ? rows - 1 - row : row;
    const toCell = place => [flipColumn(Math.floor(place / rows)), flipRow(place % rows)];

    const icons = points.map(([x, y], index) => ({
        index,
        x: corner[0] ? -x : x,
        y: corner[1] ? -y : y,
        column: flipColumn(clamp(Math.round(x / cellWidth), columns - 1)),
        row: flipRow(clamp(Math.round(y / cellHeight), rows - 1)),
    })).sort((a, b) => a.x - b.x);

    // places in reading order: down a column, then the next column
    let free = [];
    for (let place = 0; place < columns * rows; place++) {
        if (isFree(...toCell(place)))
            free.push(place);
    }

    const result = new Array(points.length);
    while (icons.length) {
        const next = icons.findIndex(icon => icon.x - icons[0].x > cellWidth / 2);
        const line = icons.splice(0, next < 0 ? icons.length : next).sort((a, b) => a.y - b.y);
        const available = new Set(free);

        let row = -1;
        let places = line.map(icon => {
            row = Math.max(icon.row, row + 1);
            return row < rows ? line[0].column * rows + row : -1;
        });
        if (!places.every(place => available.has(place))) {
            let last = -1;
            places = line.map((icon, i) => {
                const wanted = line[0].column * rows + icon.row;
                const after = free.findIndex(place => place >= wanted);
                // never so far that the rest of the line has no cell left
                last = Math.min(Math.max(after < 0 ? free.length : after, last + 1),
                    free.length - (line.length - i));
                return free[last];
            });
        }

        const used = new Set(places);
        free = free.filter(place => !used.has(place));
        line.forEach((icon, i) => {
            result[icon.index] = toCell(places[i]);
        });
    }
    return result;
}
