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
/* exported State, StatusMap, safeConfig, readStatus, GitStatus */
'use strict';
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

const {call, mayRead, isAutofsPath} = imports.asyncFiles;
const {findGitPlace, gitDirectory} = imports.gitPaths;

/* What git says about a file. A folder shows the highest state found in it.
 * nautilus/git_status_emblems.py follows the same rules: change both. */
var State = {IGNORED: 0, CLEAN: 1, UNTRACKED: 2, STAGED: 3, MODIFIED: 4, CONFLICT: 5};

const SETTLE_MS = 300;
// A repository that changes all the time is read for at most a tenth of the time.
const REST_FACTOR = 10;
const MIN_REST_MS = 1000;
const TIMEOUT_S = 30;
// Folders followed in one repository, the ones closest to its root first.
// A change further down shows up with the next change git itself makes.
const MAX_WATCHED = 500;
// And in all repositories together: each costs a few KB and an inotify watch.
const MAX_WATCHED_TOTAL = 4000;

const STATUS = ['--no-optional-locks', '--work-tree=.', 'status', '--porcelain=v2', '--branch',
    '--no-ahead-behind', '-z', '--no-renames', '--ignore-submodules=dirty',
    '--untracked-files=normal', '--ignored=matching'];
const FILTERS = ['config', '--show-scope', '--includes', '-z', '--get-regexp', '^filter\\.'];
const FOLDERS = ['ls-tree', '-r', '-d', '--name-only', '-z', '--full-tree'];

function parentOf(path) {
    return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

/* The output of `git status`: paths are relative to the root, which is ''. */
var StatusMap = class {
    constructor(text) {
        this.commit = null;
        this._files = new Map();
        this._folders = new Map(); // the highest state below each folder
        this._whole = new Map(); // folders listed without what is in them
        this._tracked = new Set();
        const fields = text.split('\0');
        for (let i = 0; i < fields.length; i++) {
            const line = fields[i];
            const path = skipped => line.split(' ').slice(skipped).join(' ');
            switch (line[0]) {
            case '#':
                if (line.startsWith('# branch.oid ') && !line.endsWith('(initial)'))
                    this.commit = path(2);
                break;
            case '1':
                this._add(path(8), StatusMap._change(line));
                break;
            case '2':
                this._add(path(9), StatusMap._change(line));
                i++; // the old name
                break;
            case 'u':
                this._add(path(10), State.CONFLICT);
                break;
            case '?':
                this._add(path(1), State.UNTRACKED);
                break;
            case '!':
                this._add(path(1), State.IGNORED);
                break;
            }
        }
    }

    // "1 XY ...": X is the index, Y the working tree
    static _change(line) {
        return line[3] === '.' ? State.STAGED : State.MODIFIED;
    }

    _add(path, state) {
        if (path.endsWith('/')) {
            path = path.slice(0, -1);
            this._whole.set(path, state);
        } else {
            this._files.set(path, state);
        }
        if (state === State.IGNORED)
            return;
        while (path) {
            path = parentOf(path);
            if ((this._folders.get(path) ?? State.IGNORED) >= state)
                return; // and so are the folders above it
            this._folders.set(path, state);
        }
    }

    /* The folders with tracked files in them. */
    setFolders(folders) {
        this._tracked = folders;
    }

    /* The state to show, or null for none. */
    get(path, isFolder) {
        const own = this._listed(path);
        if (own !== null)
            return own === State.IGNORED ? null : own;
        if (!isFolder)
            return State.CLEAN;
        return this._folders.get(path) ?? (path === '' || this._tracked.has(path) ? State.CLEAN : null);
    }

    isIgnored(path) {
        return this._listed(path) === State.IGNORED;
    }

    /* Where changes can be told apart: not in ignored folders, and an
     * untracked one only matters as a whole. */
    get folders() {
        return [...this._tracked, ...[...this._whole].filter(([, state]) => state !== State.IGNORED).map(([path]) => path)];
    }

    _listed(path) {
        const own = this._files.get(path);
        if (own !== undefined)
            return own;
        for (; path; path = parentOf(path)) {
            if (this._whole.has(path))
                return this._whole.get(path);
        }
        return null;
    }
};

/* A repository can name programs that git runs while it only looks at files.
 * Its folder being shown is no reason to run any of them, so these settings
 * replace the ones of the repository. The user's own filters stay. */
function safeConfig(filters) {
    const drivers = new Set();
    const users = new Map();
    const fields = filters.split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
        const [key, ...lines] = fields[i + 1].split('\n');
        if (fields[i] === 'system' || fields[i] === 'global')
            users.set(key, lines.length ? lines.join('\n') : 'true');
        else
            drivers.add(key.slice(0, key.lastIndexOf('.')));
    }
    const config = [['core.fsmonitor', 'false']];
    for (const driver of drivers) {
        for (const [name, value] of [['clean', ''], ['smudge', ''], ['process', ''], ['required', 'false']])
            config.push([`${driver}.${name}`, users.get(`${driver}.${name}`) ?? value]);
    }
    return config;
}

function gitEnviron(root, config) {
    const environ = GLib.get_environ().filter(variable => !variable.startsWith('GIT_') ||
        /^GIT_(CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)|EXEC_PATH)=/.test(variable))
        // the private socket of the desktop windows
        .filter(variable => !variable.startsWith('WAYLAND_SOCKET='));
    const set = (name, value) => environ.push(`${name}=${value}`);
    set('LC_ALL', 'C');
    // never download what a partial clone left out
    set('GIT_NO_LAZY_FETCH', '1');
    set('GIT_ALLOW_PROTOCOL', 'none');
    set('GIT_LITERAL_PATHSPECS', '1');
    // a broken repository must not pass for the one around it
    set('GIT_CEILING_DIRECTORIES', GLib.path_get_dirname(root));
    set('GIT_CONFIG_COUNT', config.length);
    config.forEach(([key, value], i) => {
        set(`GIT_CONFIG_KEY_${i}`, key);
        set(`GIT_CONFIG_VALUE_${i}`, value);
    });
    return environ;
}

async function git(root, args, config, cancellable, accepted = [0]) {
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
    });
    launcher.set_cwd(root);
    launcher.set_environ(gitEnviron(root, config));
    const process = launcher.spawnv(['git', ...args]);
    let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TIMEOUT_S, () => {
        timer = 0;
        process.force_exit();
        return GLib.SOURCE_REMOVE;
    });
    try {
        const [, output] = await call(process, 'communicate', null, cancellable);
        if (!process.get_if_exited() || !accepted.includes(process.get_exit_status()))
            throw new Error(`git ${args.find(arg => !arg.startsWith('-'))} failed`);
        return output.get_data() ?? new Uint8Array();
    } finally {
        if (timer)
            GLib.source_remove(timer);
        process.force_exit();
    }
}

/* Asks git about the whole repository, or only about `paths`. `known` is an
 * earlier answer to the same question. */
async function readStatus(root, paths, known, cancellable) {
    // a name that is no UTF-8 could not be replaced, so it is an error here
    const filters = new TextDecoder('utf-8', {fatal: true})
        .decode(await git(root, FILTERS, [], cancellable, [0, 1]));
    const config = safeConfig(filters);
    const limits = paths.includes('') ? [] : paths;
    const decode = output => new TextDecoder().decode(output);
    const status = new StatusMap(decode(await git(root, [...STATUS, '--', ...limits], config, cancellable)));
    status.question = [status.commit, ...limits].join('\0');
    if (known?.question === status.question)
        status.setFolders(known._tracked);
    else if (status.commit)
        status.setFolders(new Set(decode(await git(root, [...FOLDERS, status.commit, '--', ...limits], config, cancellable))
            .split('\0').filter(path => path)));
    return status;
}

/* Knows the git state of the files and folders on the desktop and keeps it up
 * to date. Everything runs in the background, one repository at a time.
 *
 * onChanged() tells that there are other states to show. */
var GitStatus = class {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._items = new Map();
        this._repos = new Map();
        this._readable = new Map(); // answers being waited for
        this._queue = Promise.resolve();
    }

    destroy() {
        this.sync([]);
    }

    getState(uri) {
        return this._items.get(uri)?.state ?? null;
    }

    /* `items` are the ones to follow from now on: [{uri, file}]. */
    sync(items) {
        const wanted = new Map(items.map(item => [item.uri, item]));
        const folders = new Map();
        for (const [uri, item] of this._items) {
            if (!wanted.has(uri)) {
                this._drop(item);
            } else if (item.path !== null) {
                if (isAutofsPath(item.path)) {
                    this._drop(item);
                    this._follow(uri, item.file);
                } else {
                    this._place(item, folders); // a link can point elsewhere by now
                }
            }
        }
        for (const [uri, {file}] of wanted) {
            if (!this._items.has(uri))
                this._follow(uri, file);
        }
    }

    /* Looks again, for changes that nothing told about. */
    refresh() {
        for (const repo of this._repos.values())
            this._schedule(repo);
    }

    _follow(uri, file) {
        const item = {
            uri, file,
            path: null,
            state: null,
            place: null,
            type: undefined, // outside of a repository: of the file
            repo: null,
            monitor: null,
            cancellable: new Gio.Cancellable(),
        };
        this._items.set(uri, item);
        this._mayRead(file, item.cancellable).then(readable => {
            if (item.cancellable.is_cancelled() || !readable)
                return;
            item.path = file.get_path();
            if (item.path !== null)
                this._place(item);
        }).catch(e => this._report(uri, e));
    }

    // Slow and autofs folders are left alone. A plain file is where its folder
    // is, so one look does for all of them.
    async _mayRead(file, cancellable) {
        const path = file.get_path();
        if (path !== null && isAutofsPath(path))
            return false;
        const parent = file.get_parent();
        if (!parent || file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) !== Gio.FileType.REGULAR)
            return mayRead(file, false, cancellable);
        const key = parent.get_uri();
        let answer = this._readable.get(key);
        if (!answer) {
            answer = mayRead(parent, false, null).finally(() => this._readable.delete(key));
            this._readable.set(key, answer);
        }
        return answer;
    }

    _drop(item) {
        this._items.delete(item.uri);
        item.cancellable.cancel();
        this._leave(item);
        this._stopWaiting(item);
    }

    /* Finds the repository an item belongs to, now that this may have changed. */
    _place(item, folders) {
        const place = findGitPlace(item.path, folders);
        const type = place ? null : item.file.query_file_type(Gio.FileQueryInfoFlags.NONE, null);
        if (type === item.type && ['root', 'path', 'isFolder'].every(key => place?.[key] === item.place?.[key]))
            return;
        this._leave(item);
        this._stopWaiting(item);
        item.type = type;
        item.place = place;
        if (place) {
            item.repo = this._getRepo(place.root);
            item.repo.items.add(item);
            this._schedule(item.repo);
        } else {
            if (this._setState(item, null))
                this._onChanged();
            // A folder can become a repository at any time.
            if (type === Gio.FileType.DIRECTORY) {
                item.monitor = this._monitor(item.file, file => {
                    if (file.get_basename() === '.git')
                        this._place(item);
                });
            }
        }
    }

    _leave(item) {
        const {repo} = item;
        item.repo = null;
        item.place = null;
        repo?.items.delete(item);
        if (repo?.items.size === 0)
            this._dropRepo(repo);
    }

    _setState(item, state) {
        if (state === item.state)
            return false;
        item.state = state;
        return true;
    }

    _stopWaiting(item) {
        item.monitor?.cancel();
        item.monitor = null;
    }

    _monitor(folder, onEvent) {
        try {
            const monitor = folder.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            monitor.connect('changed', (_monitor, file, _other, event) => {
                // CHANGED is followed by CHANGES_DONE_HINT
                if (event !== Gio.FileMonitorEvent.CHANGED && !monitor.is_cancelled())
                    onEvent(file, event);
            });
            return monitor;
        } catch (e) {
            this._report(folder.get_uri(), e);
            return null;
        }
    }

    _getRepo(root) {
        let repo = this._repos.get(root);
        if (!repo) {
            repo = {
                root,
                items: new Set(),
                status: null,
                failure: null,
                monitors: new Map(),
                newFolders: new Set(),
                timer: 0,
                reading: false,
                changed: false,
                restUntil: 0,
                cancellable: new Gio.Cancellable(),
            };
            this._repos.set(root, repo);
        }
        return repo;
    }

    _dropRepo(repo) {
        this._repos.delete(repo.root);
        repo.cancellable.cancel();
        for (const monitor of repo.monitors.values())
            monitor?.cancel();
        repo.monitors.clear();
        if (repo.timer)
            GLib.source_remove(repo.timer);
        repo.timer = 0;
    }

    _schedule(repo) {
        repo.changed = true;
        if (repo.timer || repo.reading)
            return;
        const rest = Math.ceil((repo.restUntil - GLib.get_monotonic_time()) / 1000);
        repo.timer = GLib.timeout_add(GLib.PRIORITY_LOW, Math.max(SETTLE_MS, rest), () => {
            repo.timer = 0;
            repo.reading = true;
            this._queue = this._queue.then(() => this._read(repo)).catch(e => this._report(repo.root, e));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _read(repo) {
        if (repo.cancellable.is_cancelled())
            return;
        repo.changed = false;
        const start = GLib.get_monotonic_time();
        const paths = [...new Set([...repo.items].map(item => item.place.path))].sort();
        let status = null;
        let failure = null;
        try {
            status = await readStatus(repo.root, paths, repo.status, repo.cancellable);
        } catch (e) {
            failure = e; // git does not take it for a repository, or refuses to read it
        } finally {
            repo.reading = false;
        }
        if (repo.cancellable.is_cancelled())
            return;
        if (failure && failure.message !== repo.failure?.message)
            this._report(repo.root, failure);
        repo.failure = failure;
        repo.status = status;
        this._watch(repo, paths);
        const now = GLib.get_monotonic_time();
        repo.restUntil = now + Math.max(MIN_REST_MS * 1000, (now - start) * REST_FACTOR);
        let changed = false;
        for (const item of repo.items)
            changed = this._setState(item, status?.get(item.place.path, item.place.isFolder) ?? null) || changed;
        if (changed)
            this._onChanged();
        if (repo.changed)
            this._schedule(repo);
    }

    _watch(repo, paths) {
        const absolute = path => path ? GLib.build_filenamev([repo.root, path]) : repo.root;
        // The folder of a deleted one cannot be watched: GIO would look for it
        // every few seconds.
        const isFolder = path => path && !isAutofsPath(path) && GLib.file_test(path, GLib.FileTest.IS_DIR);
        const newFolders = [...repo.newFolders].filter(path =>
            !repo.status?.isIgnored(path) && isFolder(absolute(path)));
        repo.newFolders = new Set(newFolders);
        const depth = path => path ? path.split('/').length : 0;
        const folders = [...new Set([...paths.map(parentOf), ...repo.status?.folders ?? [], ...newFolders])]
            .sort((a, b) => depth(a) - depth(b));
        let others = 0;
        for (const other of this._repos.values())
            others += other === repo ? 0 : other.monitors.size;
        const limit = Math.min(MAX_WATCHED, Math.max(2, MAX_WATCHED_TOTAL - others));
        const wanted = new Set();
        const gitDir = gitDirectory(repo.root);
        for (const path of [gitDir, repo.root, ...folders.map(absolute)]) {
            if (wanted.size >= limit)
                break;
            if (path && isFolder(path))
                wanted.add(path);
        }
        for (const [path, monitor] of repo.monitors) {
            if (!wanted.has(path)) {
                monitor?.cancel();
                repo.monitors.delete(path);
            }
        }
        const root = Gio.File.new_for_path(repo.root);
        for (const path of wanted) {
            if (repo.monitors.has(path))
                continue;
            repo.monitors.set(path, this._monitor(Gio.File.new_for_path(path), path === gitDir
                ? file => this._onGitEvent(repo, file)
                : (file, event) => this._onFileEvent(repo, root, file, event)));
        }
    }

    // Whether `path` can change the state of an item. In a repository around
    // the desktop, such as one of the home folder, most changes cannot.
    static _matters(repo, path) {
        // ignore rules and attributes reach into every folder below theirs
        if (/(^|\/)\.git(ignore|attributes)$/.test(path))
            return true;
        for (const item of repo.items) {
            const own = item.place.path;
            if (own === '' || path === own || path.startsWith(`${own}/`) || own.startsWith(`${path}/`))
                return true;
        }
        return false;
    }

    _onGitEvent(repo, file) {
        // locks come and go around every change, which has an event of its own
        if (!file.get_basename().endsWith('.lock'))
            this._schedule(repo);
    }

    _onFileEvent(repo, root, file, event) {
        if (file.get_basename() === '.git') {
            for (const item of [...repo.items])
                this._place(item);
            if (repo.items.size)
                this._schedule(repo);
            return;
        }
        let path = null;
        try {
            path = root.get_relative_path(file);
        } catch (e) {
            // not UTF-8
        }
        if (path !== null) {
            if (repo.status?.isIgnored(path) || !GitStatus._matters(repo, path))
                return;
            const createdPath = file.get_path();
            if (event === Gio.FileMonitorEvent.CREATED && repo.newFolders.size < MAX_WATCHED &&
                createdPath && !isAutofsPath(createdPath) &&
                GLib.file_test(createdPath, GLib.FileTest.IS_DIR))
                repo.newFolders.add(path);
        }
        this._schedule(repo);
    }

    _report(what, e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            print(`Cannot follow the git status of ${what}: ${e.message}`);
    }
};
