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
/* exported solve */
'use strict';

/* Rows as high as the tallest icon in them, as in Nautilus. The desktop cannot
 * scroll, so every icon has to end up above its far edge: columns are filled
 * only as deep as that allows.
 *
 * Columns and rows are counted from the start corner. `icons` are
 * {column, row, height, flows}, in the order they were added. One that `flows`
 * has no place of its own: it goes down the columns after those before it.
 *
 * Returns the [column, row] of each icon and the height of each of `rows` rows,
 * `emptyHeight` for those without an icon. */
function solve(icons, {columns, rows, height, emptyHeight}) {
    let layout = null;
    for (let depth = rows; depth > 0; depth--) {
        const cells = arrange(icons, columns, depth);
        if (!cells)
            break; // fewer rows have even fewer cells
        const heights = new Array(rows).fill(emptyHeight);
        let used = 0;
        cells.forEach(([, row], i) => {
            heights[row] = Math.max(heights[row], icons[i].height);
            used = Math.max(used, row + 1);
        });
        const total = heights.slice(0, used).reduce((sum, size) => sum + size, 0);
        layout = {cells, heights, total};
        if (total <= height)
            return {cells, heights};
    }
    // More icons than there is room for: rows are squeezed so that all are seen
    return {
        cells: layout.cells,
        heights: layout.heights.map(size => Math.floor(size * height / layout.total)),
    };
}

/* The cells when no column is deeper than `depth`, or null if they are too few.
 * An icon keeps its cell; one that is too far down goes as low in its column as
 * there is room, or to the next free cell after that column. */
function arrange(icons, columns, depth) {
    const count = columns * depth;
    if (icons.length > count)
        return null;
    const taken = new Set();
    const cells = new Array(icons.length);
    const put = (i, place) => {
        taken.add(place);
        cells[i] = [Math.floor(place / depth), place % depth];
    };
    const free = (place) => {
        while (taken.has(place % count))
            place++;
        return place % count;
    };
    const waiting = [];
    icons.forEach(({column, row, flows}, i) => {
        if (!flows && row < depth && !taken.has(column * depth + row))
            put(i, column * depth + row);
        else
            waiting.push(i);
    });
    for (const i of waiting) {
        const {column, flows} = icons[i];
        let place = 0;
        if (!flows) {
            place = (column + 1) * depth - 1;
            while (place >= column * depth && taken.has(place))
                place--;
            if (place < column * depth)
                place = (column + 1) * depth;
        }
        put(i, free(place));
    }
    return cells;
}
