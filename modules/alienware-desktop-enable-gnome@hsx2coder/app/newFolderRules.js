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
/* exported checkName, commonPrefix */
'use strict';
const Gettext = imports.gettext;
const NewNames = imports.newNames;

/* The rules of the dialog in which Nautilus asks for the name of a new folder,
 * with its translations. Checked against nautilus-filename-validator.c of
 * Nautilus 50. */

const NAME_MAX_BYTES = 255;
// the least length of a name suggested from the selected files
const MIN_PREFIX_LENGTH = 4;

const _n = text => Gettext.dgettext('nautilus', text);

/* What a typed name gives: the name to create, whether it can be, and what to
 * say about it. exists(name) tells whether the folder already has it. */
var checkName = (typed, exists) => {
    const name = typed.trim();
    const refused = message => ({name, passed: false, message, duplicate: false});
    if (!name)
        return refused('');
    if (name.includes('/'))
        return refused(_n('Folder names cannot contain “/”'));
    if (name === '.')
        return refused(_n('A folder cannot be called “.”'));
    if (name === '..')
        return refused(_n('A folder cannot be called “..”'));
    if (new TextEncoder().encode(name).length > NAME_MAX_BYTES)
        return refused(_n('Folder name is too long'));
    if (exists(name))
        return {name, passed: false, message: _n('A folder with that name already exists'), duplicate: true};
    const message = name.startsWith('.') ? _n('Folders with “.” at the beginning of their name are hidden') : '';
    return {name, passed: true, message, duplicate: false};
};

/* The name suggested for a folder made from a selection: what the names of the
 * selected files start with, or nothing */
var commonPrefix = items => {
    const names = items.map(({name, isDirectory}) =>
        Array.from(NewNames.getFileExtensionOffset(name, {isDirectory}).basename));
    if (!names.length)
        return '';
    let length = 0;
    while (length < names[0].length && names.every(name => name[length] === names[0][length]))
        length++;
    const prefix = names[0].slice(0, length).join('').trimEnd();
    return Array.from(prefix).length < MIN_PREFIX_LENGTH ? '' : prefix;
};
