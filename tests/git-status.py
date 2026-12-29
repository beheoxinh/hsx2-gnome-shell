"""What the Nautilus plugin makes of each path: one line of JSON for
test-git-status.js. Usage: git-status.py <rendered plugin> <paths...>
or git-status.py <rendered plugin> --matters <JSON of the paths shown> <paths...>"""
import json
import subprocess
import sys
import types


class _Anything:
    def __getattr__(self, name):
        return type(name, (), {})


gi = types.ModuleType('gi')
gi.require_version = lambda *_args: None
repository = types.ModuleType('gi.repository')
for name in ('Nautilus', 'GObject', 'Gio', 'GLib'):
    setattr(repository, name, _Anything())
sys.modules.update({'gi': gi, 'gi.repository': repository})

plugin = {'__name__': 'plugin'}
with open(sys.argv[1], encoding='utf-8') as f:
    exec(compile(f.read(), sys.argv[1], 'exec'), plugin)


def git(root, args, config):
    environ = dict(variable.split('=', 1) for variable in plugin['git_environ'](root, config))
    return subprocess.run(['git', *args], cwd=root, env=environ, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, check=False)


def read(root):
    config = plugin['safe_config'](git(root, plugin['FILTERS'], []).stdout.decode('utf-8'))
    answer = git(root, [*plugin['STATUS'], '--'], config)
    if answer.returncode:
        return None
    status = plugin['StatusMap'](answer.stdout.decode('utf-8', 'surrogateescape'))
    if status.commit:
        folders = git(root, [*plugin['FOLDERS'], status.commit], config).stdout.decode('utf-8', 'surrogateescape')
        status.tracked = frozenset(filter(None, folders.split('\0')))
    return status


if sys.argv[2] == '--matters':
    repo = types.SimpleNamespace(places=None, shown={path: (path, False, None) for path in json.loads(sys.argv[3])})
    print(json.dumps([plugin['matters'](repo, path) for path in sys.argv[4:]]))
    sys.exit()

repos = {}
states = []
for path in sys.argv[2:]:
    place = plugin['find_place'](path)
    if place is None:
        states.append(None)
        continue
    root, in_repo, is_folder = place
    try:
        status = repos[root] if root in repos else repos.setdefault(root, read(root))
    except UnicodeDecodeError:
        status = repos[root] = None
    states.append(status.get(in_repo, is_folder) if status else None)
print(json.dumps(states))
