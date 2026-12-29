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
/* exported findGitRoot, findGitPlace, gitDirectory */
'use strict';
const GLib = imports.gi.GLib;

/**
 * `path` with every symlink resolved, like realpath(3), or null when a part
 * of it does not exist or the links loop. ".." inside a link target is taken
 * lexically, relative to the already resolved folder holding the link.
 *
 * @param {string} path absolute path
 * @param {{n: number}} hops links followed so far (loop guard)
 */
function realPath(path, hops = {n: 0}) {
    path = GLib.canonicalize_filename(path, '/');
    if (path === '/')
        return path;
    const parent = realPath(GLib.path_get_dirname(path), hops);
    if (parent === null)
        return null;
    const full = GLib.build_filenamev([parent, GLib.path_get_basename(path)]);
    if (!GLib.file_test(full, GLib.FileTest.IS_SYMLINK))
        return GLib.file_test(full, GLib.FileTest.EXISTS) ? full : null;
    if (++hops.n > 40)
        return null;
    let target;
    try {
        target = GLib.file_read_link(full);
    } catch (e) {
        return null;
    }
    return realPath(GLib.path_is_absolute(target) ? target : GLib.build_filenamev([parent, target]), hops);
}

/**
 * Root of the git repository holding `path`: the nearest folder at or above
 * it with a `.git` entry (a folder, or the file of a linked worktree or
 * submodule), symlinks resolved first. Same rule as `hsx2devtools --git` and
 * as the Nautilus entry (nautilus/git_ui.py), so the entry shows exactly when
 * the command accepts the path. null outside a repository.
 *
 * @param {string|null} path
 */
function findGitRoot(path) {
    const real = path ? realPath(path) : null;
    if (real === null)
        return null;
    return gitRootAbove(GLib.file_test(real, GLib.FileTest.IS_DIR) ? real : GLib.path_get_dirname(real));
}

function gitRootAbove(cur) {
    for (;;) {
        if (GLib.file_test(GLib.build_filenamev([cur, '.git']), GLib.FileTest.EXISTS))
            return cur;
        const parent = GLib.path_get_dirname(cur);
        if (parent === cur)
            return null;
        cur = parent;
    }
}

/**
 * Where `path` is in its git repository, or null outside of one and inside of
 * `.git`. The root itself has the path ''. A link in a repository is an entry
 * of its own there; elsewhere it stands for what it points to.
 * nautilus/git_status_emblems.py follows the same rule.
 *
 * @param {string|null} path
 * @param {Map} folders what is known of the folders of other paths asked about
 *   at the same time
 * @returns {{root: string, path: string, isFolder: boolean}|null}
 */
function findGitPlace(path, folders = new Map()) {
    if (!path)
        return null;
    const parent = GLib.path_get_dirname(path);
    if (!folders.has(parent)) {
        const real = realPath(parent);
        folders.set(parent, {real, root: real === null ? null : gitRootAbove(real)});
    }
    const {real: folder, root: outer} = folders.get(parent);
    if (folder === null)
        return null;
    const own = GLib.canonicalize_filename(GLib.path_get_basename(path), folder);
    const isLink = GLib.file_test(own, GLib.FileTest.IS_SYMLINK);
    const isFolder = !isLink && GLib.file_test(own, GLib.FileTest.IS_DIR);
    const root = isFolder && GLib.file_test(`${own}/.git`, GLib.FileTest.EXISTS) ? own : outer;
    if (root === null)
        return isLink ? findGitPlace(realPath(own), folders) : null;
    const inRepo = own === root ? '' : own.slice(root === '/' ? 1 : root.length + 1);
    return inRepo === '.git' || inRepo.startsWith('.git/') ? null : {root, path: inRepo, isFolder};
}

/**
 * The folder with the data of the repository at `root`: its `.git`, or what
 * that file names in a linked worktree or submodule. null when unreadable.
 */
function gitDirectory(root) {
    const path = GLib.build_filenamev([root, '.git']);
    if (GLib.file_test(path, GLib.FileTest.IS_DIR))
        return path;
    if (!GLib.file_test(path, GLib.FileTest.IS_REGULAR))
        return null;
    try {
        const [, bytes] = GLib.file_get_contents(path);
        const target = new TextDecoder().decode(bytes).match(/^gitdir: (.+)/)?.[1];
        return target ? GLib.canonicalize_filename(target, root) : null;
    } catch (e) {
        return null;
    }
}
