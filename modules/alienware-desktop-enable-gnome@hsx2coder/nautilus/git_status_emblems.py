# @@HEADER@@
"""Git status emblems for Nautilus (Tortoise-style).

Shows an emblem on files and folders in a git repository:
  clean     -> emblem-checked
  untracked -> emblem-question
  staged    -> emblem-added
  modified  -> emblem-warning
  conflict  -> emblem-error
A folder shows the last one of these found in it. Ignored files, and folders
without anything git knows about, have none.

The desktop shows the same ones: app/gitStatus.js, app/gitEmblems.js and
findGitPlace() in app/gitPaths.js follow the same rules; change both.
On/off: key context-git-emblems, which applies at once.
"""
# @@COMMON@@
import re  # noqa: E402
import time  # noqa: E402

# Everything runs on Nautilus' main loop: no Python threads (nautilus-python
# does not let them run reliably, and a lock shared with the UI thread can
# freeze Nautilus). So git only ever runs as an asynchronous Gio.Subprocess: a
# file gets its emblem when the answer is there.

SETTING_KEY = 'context-git-emblems'

IGNORED, CLEAN, UNTRACKED, STAGED, MODIFIED, CONFLICT = range(6)

# The other names are for icon themes without these emblems, such as Adwaita
EMBLEMS = {
    CLEAN: ('emblem-checked', 'emblem-ok-symbolic', 'object-select-symbolic'),
    UNTRACKED: ('emblem-question', 'dialog-question-symbolic'),
    STAGED: ('emblem-added', 'list-add-symbolic'),
    MODIFIED: ('emblem-warning', 'dialog-warning-symbolic'),
    CONFLICT: ('emblem-error', 'dialog-error-symbolic'),
}

SETTLE = 0.3
# A repository that changes all the time is read for at most a tenth of the time
REST_FACTOR = 10
MIN_REST = 1.0
TIMEOUT = 30
# Files shown again after this time have git asked again: not every change is
# in a folder that is followed.
STALE = 5.0
FOLDER_CACHE_TTL = 2.0

MAX_REPOS = 50
MAX_FILES = 5000  # in one repository
MAX_FILES_TOTAL = 20000
# Folders followed in one repository, the ones closest to its root first
MAX_WATCHED = 500
MAX_WATCHED_TOTAL = 4000
MAX_WAITING = 200

STATUS = ['--no-optional-locks', '--work-tree=.', 'status', '--porcelain=v2', '--branch',
          '--no-ahead-behind', '-z', '--no-renames', '--ignore-submodules=dirty',
          '--untracked-files=normal', '--ignored=matching']
FILTERS = ['config', '--show-scope', '--includes', '-z', '--get-regexp', r'^filter\.']
FOLDERS = ['ls-tree', '-r', '-d', '--name-only', '-z', '--full-tree']


class StatusMap:
    """The output of `git status`: paths are relative to the root, which is ''."""

    def __init__(self, text):
        self.commit = None
        self.tracked = frozenset()  # folders with tracked files in them
        self._files = {}
        self._folders = {}  # the highest state below each folder
        self._whole = {}  # folders listed without what is in them
        fields = iter(text.split('\0'))
        for line in fields:
            kind = line[:1]
            if kind == '#':
                if line.startswith('# branch.oid ') and not line.endswith('(initial)'):
                    self.commit = line.split(' ', 2)[2]
            elif kind == '1':
                self._add(line.split(' ', 8)[8], self._change(line))
            elif kind == '2':
                self._add(line.split(' ', 9)[9], self._change(line))
                next(fields, None)  # the old name
            elif kind == 'u':
                self._add(line.split(' ', 10)[10], CONFLICT)
            elif kind == '?':
                self._add(line[2:], UNTRACKED)
            elif kind == '!':
                self._add(line[2:], IGNORED)

    @staticmethod
    def _change(line):
        """"1 XY ...": X is the index, Y the working tree."""
        return STAGED if line[3] == '.' else MODIFIED

    def _add(self, path, state):
        if path.endswith('/'):
            path = path[:-1]
            self._whole[path] = state
        else:
            self._files[path] = state
        if state == IGNORED:
            return
        while path:
            path = os.path.dirname(path)
            if self._folders.get(path, IGNORED) >= state:
                return  # and so are the folders above it
            self._folders[path] = state

    def get(self, path, is_folder):
        """The state to show, or None."""
        own = self._listed(path)
        if own is not None:
            return None if own == IGNORED else own
        if not is_folder:
            return CLEAN
        clean = CLEAN if not path or path in self.tracked else None
        return self._folders.get(path, clean)

    def is_ignored(self, path):
        return self._listed(path) == IGNORED

    def folders(self):
        """Where changes can be told apart: not in ignored folders, and an
        untracked one only matters as a whole."""
        return self.tracked | {path for path, state in self._whole.items() if state != IGNORED}

    def _listed(self, path):
        if path in self._files:
            return self._files[path]
        while path:
            if path in self._whole:
                return self._whole[path]
            path = os.path.dirname(path)
        return None


def safe_config(filters):
    """A repository can name programs that git runs while it only looks at
    files. Its folder being shown is no reason to run any of them, so these
    settings replace the ones of the repository. The user's own filters stay."""
    drivers = {}
    users = {}
    fields = filters.split('\0')
    for scope, item in zip(fields[::2], fields[1::2]):
        key, newline, value = item.partition('\n')
        if scope in ('system', 'global'):
            users[key] = value if newline else 'true'
        else:
            drivers[key.rpartition('.')[0]] = True
    config = [('core.fsmonitor', 'false')]
    for driver in drivers:
        for name, value in (('clean', ''), ('smudge', ''), ('process', ''), ('required', 'false')):
            config.append((f'{driver}.{name}', users.get(f'{driver}.{name}', value)))
    return config


_KEPT_VARIABLE = re.compile(r'GIT_(CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)|EXEC_PATH)$')


def git_environ(root, config):
    environ = {name: value for name, value in os.environ.items()
               if not name.startswith('GIT_') or _KEPT_VARIABLE.match(name)}
    environ.update({
        'LC_ALL': 'C',
        # never download what a partial clone left out
        'GIT_NO_LAZY_FETCH': '1',
        'GIT_ALLOW_PROTOCOL': 'none',
        'GIT_LITERAL_PATHSPECS': '1',
        # a broken repository must not pass for the one around it
        'GIT_CEILING_DIRECTORIES': os.path.dirname(root),
        'GIT_CONFIG_COUNT': str(len(config)),
    })
    for i, (key, value) in enumerate(config):
        environ[f'GIT_CONFIG_KEY_{i}'] = key
        environ[f'GIT_CONFIG_VALUE_{i}'] = value
    return [f'{name}={value}' for name, value in environ.items()]


def root_above(folder):
    while not os.path.exists(os.path.join(folder, '.git')):
        parent = os.path.dirname(folder)
        if parent == folder:
            return None
        folder = parent
    return folder


def resolve_folder(folder):
    """(the folder without links, the root of its repository or None)."""
    try:
        real = os.path.realpath(folder, strict=True)
    except OSError:
        return None, None
    return real, root_above(real)


def find_place(path, resolve=resolve_folder):
    """(root, path in the repository, is a folder), or None outside of one and
    inside of `.git`. A link in a repository is an entry of its own there;
    elsewhere it stands for what it points to."""
    folder, root = resolve(os.path.dirname(path))
    if folder is None:
        return None
    own = os.path.normpath(os.path.join(folder, os.path.basename(path)))
    is_link = os.path.islink(own)
    is_folder = not is_link and os.path.isdir(own)
    if is_folder and os.path.exists(os.path.join(own, '.git')):
        root = own
    if root is None:
        if not is_link:
            return None
        try:
            return find_place(os.path.realpath(own, strict=True), resolve)
        except OSError:
            return None
    in_repo = '' if own == root else os.path.relpath(own, root)
    if in_repo == '.git' or in_repo.startswith('.git/'):
        return None
    return root, in_repo, is_folder


def git_directory(root):
    """The folder with the data of the repository: its `.git`, or what that
    file names in a linked worktree or submodule. None when unreadable."""
    path = os.path.join(root, '.git')
    if os.path.isdir(path):
        return path
    if not os.path.isfile(path):
        return None
    try:
        with open(path, encoding='utf-8', errors='surrogateescape') as f:
            target = re.match(r'gitdir: (.+)', f.readline())
    except OSError:
        return None
    return os.path.normpath(os.path.join(root, target[1])) if target else None


def autofs_folders():
    """Mount points nothing is mounted on yet. A look inside would mount what
    they stand for, and may wait for a server that is not there."""
    last = {}
    try:
        with open('/proc/self/mountinfo', encoding='utf-8', errors='surrogateescape') as f:
            for line in f:
                fields = line.split(' ')
                path = re.sub(r'\\(\d{3})', lambda m: chr(int(m[1], 8)), fields[4])
                last[path] = fields[fields.index('-') + 1]
    except (OSError, ValueError, IndexError):
        pass
    return {path for path, fs_type in last.items() if fs_type == 'autofs'}


def normalize_autofs_path(path):
    if not path:
        return None
    return os.path.normpath(path)


def matches_autofs_path(path, folders):
    normalized = normalize_autofs_path(path)
    if not normalized:
        return False
    for folder in folders:
        mount = normalize_autofs_path(folder)
        if not mount:
            continue
        if mount == '/':
            if normalized.startswith('/'):
                return True
        elif normalized == mount or normalized.startswith(mount + '/'):
            return True
    return False


def autofs_path_touches(path, folders, readlink=None):
    """Whether path or a symlink ancestor lands in an autofs mount.

    Symlinks are resolved with readlink() one component at a time. stat() or
    realpath() on an autofs path would trigger the mount being guarded against.
    """
    if readlink is None:
        def readlink(target):
            try:
                return os.readlink(target)
            except OSError:
                return None
    current = normalize_autofs_path(path)
    if not current:
        return False
    seen = set()
    for _ in range(40):
        if matches_autofs_path(current, folders):
            return True
        if current in seen:
            return False
        seen.add(current)
        parts = [part for part in current.split('/') if part]
        prefix = ''
        expanded = False
        for index, part in enumerate(parts):
            prefix += '/' + part
            if matches_autofs_path(prefix, folders):
                return True
            target = readlink(prefix)
            if not target:
                continue
            base = target if target.startswith('/') else os.path.join(os.path.dirname(prefix), target)
            rest = parts[index + 1:]
            combined = os.path.join(base, *rest) if rest else base
            current = normalize_autofs_path(combined)
            expanded = True
            break
        if not expanded or not current:
            return False
    return matches_autofs_path(current, folders)


def matters(repo, path):
    """Whether `path` can change the state of a file shown. In a repository
    around many folders, such as one of the home folder, most changes cannot."""
    # ignore rules and attributes reach into every folder below theirs
    if os.path.basename(path) in ('.gitignore', '.gitattributes'):
        return True
    if repo.places is None:
        shown = {path for path, _is_folder, _state in repo.shown.values()}
        above = set()
        for folder in shown:
            while folder:
                folder = os.path.dirname(folder)
                if folder in above:
                    break
                above.add(folder)
        repo.places = shown, above
    shown, above = repo.places
    if path in above:
        return True
    while path not in shown:
        if not path:
            return False
        path = os.path.dirname(path)
    return True


def emblem_name(state):
    names = EMBLEMS[state]
    try:
        from gi.repository import Gdk, Gtk
        theme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default())
        return next((name for name in names if theme.has_icon(name)), None)
    except Exception:
        return names[0]


class Repo:
    def __init__(self, root):
        self.root = root
        self.shown = {}  # {uri: (path, is a folder, the state shown)}
        self.places = None  # (paths shown, folders they are in), when asked
        self.status = None
        self.readable = None  # not known yet
        self.read_at = None
        self.rest_until = 0
        self.timer = 0
        self.reading = False
        self.changed = False
        self.monitors = {}
        self.new_folders = set()
        self.cancellable = Gio.Cancellable()


class AlienwareGitStatusEmblems(GObject.GObject, Nautilus.InfoProvider):
    def __init__(self):
        super().__init__()
        self._repos = {}  # {root: Repo}, the one used last at the end
        self._folders = {}  # {folder: (time, resolve_folder(folder))}
        self._autofs = (None, set())
        self._waiting = {}  # {folder outside of a repository: (monitor, uris)}
        self._queue = []
        self._reading = None
        self._real_files_seen = False
        if SETTINGS is not None and _SCHEMA.has_key(SETTING_KEY):
            SETTINGS.connect(f'changed::{SETTING_KEY}', self._on_setting_changed)

    def update_file_info(self, file):
        try:
            self._update(file)
        except Exception as e:
            print(f'git emblems: {type(e).__name__}: {e}')
        return Nautilus.OperationResult.COMPLETE

    def cancel_update(self, provider, handle):
        pass

    def _update(self, file):
        if not self._real_files_seen and isinstance(file, Nautilus.FileInfo):
            self._real_files_seen = True
        uri = file.get_uri()
        # other places can have a path too, but every look at one may be slow
        path = local_path(file) if uri and uri.startswith('file:') else None
        if not path or self._is_autofs(path):
            return
        on = enabled(SETTING_KEY)
        place = find_place(path, self._resolve_folder)
        if place is None:
            if on:
                self._wait_for_repo(path, uri)
            return
        root, in_repo, is_folder = place
        repo = self._repos.pop(root, None)
        if repo is None:
            repo = Repo(root)
            self._forget_old_repos()
        self._repos[root] = repo
        state = repo.status.get(in_repo, is_folder) if on and repo.status else None
        # Also remembered while off, so that turning it on shows the emblem
        old = repo.shown.pop(uri, None)
        repo.shown[uri] = (in_repo, is_folder, state)
        if old is None or old[0] != in_repo:
            repo.places = None
        if len(repo.shown) > MAX_FILES:
            repo.shown.pop(next(iter(repo.shown)))
            repo.places = None
        if state is not None:
            name = emblem_name(state)
            if name:
                file.add_emblem(name)
        if on and (repo.read_at is None or time.monotonic() - repo.read_at > STALE):
            self._schedule(repo, 0)

    def _forget_old_repos(self):
        """Drops the ones not used for the longest, to make room."""
        files = sum(len(repo.shown) for repo in self._repos.values())
        while self._repos and (len(self._repos) >= MAX_REPOS or files > MAX_FILES_TOTAL):
            repo = self._repos.pop(next(iter(self._repos)))
            files -= len(repo.shown)
            self._stop(repo)

    def _on_setting_changed(self, *_args):
        uris = [uri for repo in self._repos.values() for uri in repo.shown]
        if not enabled(SETTING_KEY):
            for root, repo in list(self._repos.items()):
                self._stop(repo)
                self._repos[root] = fresh = Repo(root)
                fresh.shown = repo.shown
            for monitor, _uris in self._waiting.values():
                monitor.cancel()
            self._waiting.clear()
        self._invalidate(uris)

    # ---------- where a file is ----------

    def _is_autofs(self, path):
        now = time.monotonic()
        read_at, folders = self._autofs
        if read_at is None or now - read_at > FOLDER_CACHE_TTL:
            folders = autofs_folders()
            self._autofs = (now, folders)
        return autofs_path_touches(path, folders)

    def _resolve_folder(self, folder):
        """All files of a folder are asked for one after another."""
        now = time.monotonic()
        cached = self._folders.get(folder)
        if cached and now - cached[0] < FOLDER_CACHE_TTL:
            return cached[1]
        if len(self._folders) > 1000:
            self._folders.clear()
        found = resolve_folder(folder)
        self._folders[folder] = (now, found)
        return found

    def _wait_for_repo(self, path, uri):
        """A folder can become a repository at any time."""
        for folder in (os.path.dirname(path), path):
            entry = self._waiting.pop(folder, None)
            if entry is None:
                if self._is_autofs(folder) or not os.path.isdir(folder):
                    continue
                monitor = self._monitor(folder, self._on_waiting_event, folder)
                if monitor is None:
                    continue
                entry = (monitor, {})
            self._waiting[folder] = entry
            entry[1][uri] = True
            if len(entry[1]) > MAX_FILES:
                entry[1].pop(next(iter(entry[1])))
        while len(self._waiting) > MAX_WAITING:
            self._waiting.pop(next(iter(self._waiting)))[0].cancel()

    def _on_waiting_event(self, file, _event, folder):
        if file.get_basename() != '.git' or folder not in self._waiting:
            return
        monitor, uris = self._waiting.pop(folder)
        monitor.cancel()
        self._folders.clear()
        self._invalidate(list(uris))

    # ---------- changes ----------

    def _monitor(self, folder, on_event, *args):
        def changed(monitor, file, _other, event):
            # CHANGED is followed by CHANGES_DONE_HINT
            if event != Gio.FileMonitorEvent.CHANGED and not monitor.is_cancelled():
                on_event(file, event, *args)
        try:
            monitor = Gio.File.new_for_path(folder).monitor_directory(Gio.FileMonitorFlags.NONE, None)
        except GLib.Error:
            return None
        monitor.connect('changed', changed)
        return monitor

    def _watch(self, repo):
        def absolute(path):
            return os.path.join(repo.root, path) if path else repo.root

        repo.new_folders = {path for path in repo.new_folders
                            if not (repo.status and repo.status.is_ignored(path)) and
                            not self._is_autofs(absolute(path)) and
                            os.path.isdir(absolute(path))}
        folders = repo.new_folders | (repo.status.folders() if repo.status else set())
        git_dir = git_directory(repo.root)
        others = sum(len(other.monitors) for other in self._repos.values() if other is not repo)
        limit = min(MAX_WATCHED, max(2, MAX_WATCHED_TOTAL - others))
        wanted = {}
        for path in [git_dir, repo.root, *map(absolute, sorted(folders, key=lambda path: path.count('/')))]:
            if len(wanted) >= limit:
                break
            # A deleted folder cannot be watched: GIO would look for it every
            # few seconds.
            if path and not self._is_autofs(path) and os.path.isdir(path):
                wanted[path] = True
        for path in [path for path in repo.monitors if path not in wanted]:
            repo.monitors.pop(path).cancel()
        for path in wanted:
            if path not in repo.monitors:
                on_event = self._on_git_event if path == git_dir else self._on_file_event
                monitor = self._monitor(path, on_event, repo)
                if monitor is not None:
                    repo.monitors[path] = monitor

    def _on_git_event(self, file, _event, repo):
        # locks come and go around every change, which has an event of its own
        if not file.get_basename().endswith('.lock'):
            self._schedule(repo)

    def _on_file_event(self, file, event, repo):
        if file.get_basename() == '.git':
            self._folders.clear()
            uris = list(repo.shown)
            if not os.path.exists(os.path.join(repo.root, '.git')):
                self._stop(repo)
                self._repos.pop(repo.root, None)
                self._invalidate(uris)
                return
        path = file.get_path()
        in_repo = os.path.relpath(path, repo.root)
        if in_repo != '.':  # the folder of the repository itself
            if repo.status and repo.status.is_ignored(in_repo) or not matters(repo, in_repo):
                return
            if (event == Gio.FileMonitorEvent.CREATED and len(repo.new_folders) < MAX_WATCHED
                    and in_repo != '.git' and not self._is_autofs(path)
                    and os.path.isdir(path)):
                repo.new_folders.add(in_repo)
        self._schedule(repo)

    # ---------- git ----------

    def _schedule(self, repo, settle=SETTLE):
        repo.changed = True
        if repo.timer or repo.reading or repo.readable is False or repo.cancellable.is_cancelled():
            return
        rest = repo.rest_until - time.monotonic()
        repo.timer = GLib.timeout_add(int(max(settle, rest) * 1000), self._on_timer, repo)

    def _on_timer(self, repo):
        repo.timer = 0
        repo.reading = True
        self._queue.append(repo)
        self._read_next()
        return GLib.SOURCE_REMOVE

    def _read_next(self):
        """One repository at a time."""
        while self._reading is None and self._queue:
            repo = self._queue.pop(0)
            if repo.cancellable.is_cancelled():
                continue
            self._reading = repo
            repo.changed = False
            repo.started = time.monotonic()
            if repo.readable:
                self._read_filters(repo)
            else:
                Gio.File.new_for_path(repo.root).query_filesystem_info_async(
                    'filesystem::remote', GLib.PRIORITY_LOW, repo.cancellable,
                    self._on_filesystem_known, repo)

    def _on_filesystem_known(self, file, result, repo):
        try:
            remote = file.query_filesystem_info_finish(result).get_attribute_boolean('filesystem::remote')
        except GLib.Error:
            remote = False
        repo.readable = not remote
        if remote:
            self._finish(repo, None)
        else:
            self._read_filters(repo)

    def _read_filters(self, repo):
        if repo.cancellable.is_cancelled():
            self._finish(repo, None)
            return
        self._git(repo, FILTERS, [], self._read_status, accepted=(0, 1))

    def _read_status(self, repo, output):
        # a name that is no UTF-8 could not be replaced, so it is an error here
        config = safe_config(output.decode('utf-8'))
        self._git(repo, [*STATUS, '--'], config, self._read_folders, config)

    def _read_folders(self, repo, output, config):
        status = StatusMap(os.fsdecode(output))
        if status.commit is None:
            self._finish(repo, status)
        elif repo.status and repo.status.commit == status.commit:
            status.tracked = repo.status.tracked
            self._finish(repo, status)
        else:
            self._git(repo, [*FOLDERS, status.commit], config, self._add_folders, status)

    def _add_folders(self, repo, output, status):
        status.tracked = frozenset(filter(None, os.fsdecode(output).split('\0')))
        self._finish(repo, status)

    def _git(self, repo, args, config, then, *data, accepted=(0,)):
        """Runs git and calls then(repo, output, *data)."""
        timer = 0

        def on_timeout(process):
            nonlocal timer
            timer = 0
            process.force_exit()
            return GLib.SOURCE_REMOVE

        def on_done(process, result):
            if timer:
                GLib.source_remove(timer)
            try:
                _ok, output, _errors = process.communicate_finish(result)
                if not process.get_if_exited() or process.get_exit_status() not in accepted:
                    raise ValueError('git failed')
                then(repo, output.get_data() or b'', *data)
            except (GLib.Error, ValueError):
                # git does not take it for a repository, or refuses to read it
                process.force_exit()
                self._finish(repo, None)

        try:
            launcher = Gio.SubprocessLauncher.new(
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE)
            launcher.set_cwd(repo.root)
            launcher.set_environ(git_environ(repo.root, config))
            process = launcher.spawnv(['git', *args])
        except (GLib.Error, ValueError):
            self._finish(repo, None)
            return
        timer = GLib.timeout_add_seconds(TIMEOUT, on_timeout, process)
        process.communicate_async(None, repo.cancellable, on_done)

    def _finish(self, repo, status):
        if self._reading is repo:
            self._reading = None
        repo.reading = False
        if not repo.cancellable.is_cancelled():
            repo.status = status
            repo.read_at = time.monotonic()
            repo.rest_until = repo.read_at + max(MIN_REST, (repo.read_at - repo.started) * REST_FACTOR)
            if repo.readable:
                self._watch(repo)
            self._invalidate([uri for uri, (path, is_folder, state) in repo.shown.items()
                              if (status.get(path, is_folder) if status else None) != state])
            if repo.changed:
                self._schedule(repo)
        self._read_next()

    def _stop(self, repo):
        repo.cancellable.cancel()
        if repo.timer:
            GLib.source_remove(repo.timer)
        repo.timer = 0
        for monitor in repo.monitors.values():
            monitor.cancel()
        repo.monitors.clear()

    def _invalidate(self, uris):
        """Has Nautilus ask again for these files."""
        # lookup_for_uri jumps through a function pointer Nautilus sets only
        # once its NautilusFile class exists; calling it earlier segfaults.
        # Any real FileInfo handed to update_file_info proves it is set.
        if not self._real_files_seen:
            return
        for uri in uris:
            file = Nautilus.FileInfo.lookup_for_uri(uri)
            if file is not None:
                file.invalidate_extension_info()
