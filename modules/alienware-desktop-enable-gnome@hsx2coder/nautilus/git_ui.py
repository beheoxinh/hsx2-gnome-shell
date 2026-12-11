# @@HEADER@@
"""Open with <label>: opens the git repository of the selected item, or of the
folder on screen (empty-space menu), in a Git client. Default: "Open with
Hsx2Git" running `hsx2devtools --git`, with the repository root appended.

Same entry and rule as in the desktop menus (keys context-git-ui,
git-ui-label and git-ui-command): one item, inside a git repository, and a
command that is found in PATH."""
# @@COMMON@@

GIT_UI_KEY = 'context-git-ui'
GIT_UI_LABEL_KEY = 'git-ui-label'
GIT_UI_COMMAND_KEY = 'git-ui-command'
DEFAULT_GIT_UI_LABEL = 'Hsx2Git'


def find_git_root(path):
    """Nearest folder at or above `path` that has a `.git` entry (a folder, or
    the file of a linked worktree or submodule), symlinks resolved first.

    The same rule as `hsx2devtools --git <path>` (git_launch.rs), so the entry
    shows exactly when the command accepts the path. None outside a repo or
    when the path does not exist."""
    try:
        real = os.path.realpath(path, strict=True)
    except (OSError, ValueError):
        return None
    cur = real if os.path.isdir(real) else os.path.dirname(real)
    while True:
        if os.path.exists(os.path.join(cur, '.git')):
            return cur
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent


def git_ui_argv():
    """argv of git-ui-command, or None when it is empty, does not parse or its
    program is not in PATH (the entry is then hidden, like on the desktop)."""
    command = get_string(GIT_UI_COMMAND_KEY).strip()
    if not command:
        return None
    try:
        ok, argv = GLib.shell_parse_argv(command)
    except GLib.Error:
        return None
    if not ok or not argv or GLib.find_program_in_path(argv[0]) is None:
        return None
    return list(argv)


def _entry(path, name):
    if not path or not enabled(GIT_UI_KEY):
        return []
    argv = git_ui_argv()
    if argv is None:
        return []
    root = find_git_root(path)
    if root is None:
        return []
    label = get_string(GIT_UI_LABEL_KEY).strip() or DEFAULT_GIT_UI_LABEL
    item = Nautilus.MenuItem(name=name, label=f'Open with {label}',
                             tip=f'Open the repository {root} with {label}')
    item.connect('activate', lambda _m: spawn(argv + [root], cwd=root))
    return [item]


class AlienwareGitUI(GObject.GObject, Nautilus.MenuProvider):
    def get_file_items(self, *args):
        files = args[-1]
        # One launch per repository: the Git client opens one window per call.
        if not files or len(files) != 1:
            return []
        return _entry(local_path(files[0]), 'Alienware::GitUI')

    def get_background_items(self, *args):
        folder = args[-1]
        return _entry(local_path(folder) if folder else None, 'Alienware::GitUIFolder')
