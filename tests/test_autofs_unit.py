"""In-process unit tests for the autofs path guard in the Nautilus plugin.

The pure Python helpers are compiled from the plugin source without importing
Nautilus/GI, and all filesystem/symlink probes are local fakes.
"""
import ast
import os
import re
import time
import types
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
SOURCE_PATH = ROOT / "modules/alienware-desktop-enable-gnome@hsx2coder/nautilus/git_status_emblems.py"


def load_autofs_namespace():
    source = SOURCE_PATH.read_text(encoding="utf-8")
    tree = ast.parse(source)
    functions = {
        "normalize_autofs_path",
        "matches_autofs_path",
        "autofs_path_touches",
        "autofs_folders",
    }
    nodes = [node for node in tree.body
             if isinstance(node, ast.FunctionDef) and node.name in functions]
    plugin = next(node for node in tree.body
                  if isinstance(node, ast.ClassDef)
                  and node.name == "AlienwareGitStatusEmblems")
    for name in ("_is_autofs", "_update"):
        method = next(node for node in plugin.body
                      if isinstance(node, ast.FunctionDef) and node.name == name)
        nodes.append(method)
    module = ast.Module(body=nodes, type_ignores=[])
    ast.fix_missing_locations(module)
    namespace = {"os": os, "re": re, "time": time, "FOLDER_CACHE_TTL": 2.0}
    exec(compile(module, str(SOURCE_PATH), "exec"), namespace)
    return namespace


class AutofsUnitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ns = load_autofs_namespace()

    def test_descendant_and_component_boundary_matching(self):
        normalize = self.ns["normalize_autofs_path"]
        matches = self.ns["matches_autofs_path"]
        self.assertEqual(normalize("/mnt//auto/./dir/../file/"), "/mnt/auto/file")
        self.assertTrue(matches("/mnt/auto", ["/mnt/auto"]))
        self.assertTrue(matches("/mnt/auto/sub/file", ["/mnt/auto"]))
        self.assertFalse(matches("/mnt/autofs/file", ["/mnt/auto"]))
        self.assertFalse(matches("/mnt/auto2", ["/mnt/auto"]))

    def test_symlink_ancestor_into_autofs_is_detected_without_stat(self):
        touches = self.ns["autofs_path_touches"]
        links = {"/home/u/link": "/mnt/auto/dir"}
        readlink = links.get
        self.assertTrue(touches("/home/u/link/sub/file", ["/mnt/auto"], readlink=readlink))
        self.assertFalse(touches("/home/u/plain/file", ["/mnt/auto"], readlink=readlink))

    def test_plugin_is_autofs_matches_descendants(self):
        class Fake:
            pass

        fake = Fake()
        fake._autofs = (time.monotonic(), {"/mnt/auto"})
        fake._is_autofs = types.MethodType(self.ns["_is_autofs"], fake)
        self.assertTrue(fake._is_autofs("/mnt/auto/project/file.txt"))
        self.assertFalse(fake._is_autofs("/mnt/autofs/project/file.txt"))

    def test_update_guards_autofs_before_resolving_place(self):
        class Fake:
            _real_files_seen = True

            def __init__(self):
                self._is_autofs = lambda path: path.startswith("/mnt/auto")

        fake = Fake()
        file = SimpleNamespace(get_uri=lambda: "file:///mnt/auto/project/file.txt")

        def fail(*_args, **_kwargs):
            raise AssertionError("autofs path reached find_place/enabled")

        self.ns["local_path"] = lambda _file: "/mnt/auto/project/file.txt"
        self.ns["find_place"] = fail
        self.ns["enabled"] = fail
        self.ns["Nautilus"] = SimpleNamespace(FileInfo=type("FileInfo", (), {}))
        self.ns["_update"](fake, file)


if __name__ == "__main__":
    unittest.main()
