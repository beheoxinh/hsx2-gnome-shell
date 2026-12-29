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
'use strict';
const GLib = imports.gi.GLib;

/* Names for new files next to others, the way Nautilus gives them. */

function getFileExtensionOffset(filename, opts = {'isDirectory': false}) {
    let offset = filename.length;
    let extension = '';
    if (!opts.isDirectory) {
        const doubleExtensions = ['.gz', '.bz2', '.sit', '.Z', '.bz', '.xz'];
        for (const item of doubleExtensions) {
            if (filename.endsWith(item)) {
                offset -= item.length;
                extension = filename.substring(offset);
                filename = filename.substring(0, offset);
                break;
            }
        }
        let lastDot = filename.lastIndexOf('.');
        if (lastDot > 0) {
            offset = lastDot;
            extension = filename.substring(offset) + extension;
            filename = filename.substring(0, offset);
        }
    }
    return {offset, 'basename': filename, extension};
}

// copyName(), duplicateName() and linkName() give the name to try on the n-th
// attempt, counted from 1.
function _numberedName(word, name, isDirectory) {
    const {basename, extension} = getFileExtensionOffset(name, {isDirectory});
    const stem = basename.replace(new RegExp(` \\(${word}(?: \\d+)?\\)$`), '');
    return n => `${stem} (${n === 1 ? word : `${word} ${n}`})${extension}`;
}

/** "a (Copy).txt", "a (Copy 2).txt" */
function copyName(name, isDirectory) {
    return _numberedName('Copy', name, isDirectory);
}

/** "a (Duplicate).txt", as in nautilus/duplicate.py */
function duplicateName(name, isDirectory) {
    return _numberedName('Duplicate', name, isDirectory);
}

/** "a.txt" where free (another folder), then "Link to a.txt", "Link to a.txt (2)" */
function linkName(name) {
    return n => n === 1 ? name : n === 2 ? `Link to ${name}` : `Link to ${name} (${n - 1})`;
}

/**
 * The first path in `folder` that is free: nothing there, not even a broken
 * link, and not in `taken` (names promised to files still on their way).
 *
 * @param {string} folder
 * @param {(n: number) => string} nameAt
 * @param {Set<string>} taken the path returned is added to it
 */
function freePath(folder, nameAt, taken = new Set()) {
    for (let n = 1; ; n++) {
        const path = GLib.build_filenamev([folder, nameAt(n)]);
        if (!taken.has(path) && !GLib.file_test(path, GLib.FileTest.EXISTS | GLib.FileTest.IS_SYMLINK)) {
            taken.add(path);
            return path;
        }
    }
}
