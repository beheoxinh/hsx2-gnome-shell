"""Unit tests for the Shell API linter, using in-process GIR and JS fixtures."""
import contextlib
import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import mock_open, patch
import xml.etree.ElementTree as ET


spec = importlib.util.spec_from_file_location(
    'shell_api', Path(__file__).resolve().parents[1] / 'tools' / 'check-shell-api.py')
api = importlib.util.module_from_spec(spec)
with patch('os.chdir'):
    spec.loader.exec_module(api)


class ShellApiUnit(unittest.TestCase):
    def setUp(self):
        root = ET.fromstring('''
            <repository xmlns="http://www.gtk.org/introspection/core/1.0">
              <namespace name="Meta">
                <class name="WaylandClient">
                  <constructor name="new_subprocess"/>
                  <function name="lookup"/>
                  <method name="owns_window"/>
                  <property name="active"/>
                  <record name="WaylandClientClass"><function name="nested"/></record>
                </class>
                <record name="Widget"><constructor name="from_bytes"/></record>
              </namespace>
            </repository>''')
        with (patch.object(api, 'typelib_dirs', return_value=['/gi']),
              patch.object(api.os.path, 'exists', side_effect=lambda p: 'Meta' in p),
              patch.object(api.tempfile, 'TemporaryDirectory') as tmp,
              patch.object(api.subprocess, 'run') as run,
              patch.object(api.ET, 'parse', return_value=ET.ElementTree(root))):
            tmp.return_value.__enter__.return_value = '/out'
            run.return_value.returncode = 0
            self.known = api.load_known()

    def check_calls(self, text, filename='extension.js'):
        output = io.StringIO()
        with (patch.object(api, 'load_known', return_value=self.known),
              patch.object(api.os, 'walk', return_value=[('.', [], [filename])]),
              patch('builtins.open', mock_open(read_data=text)),
              contextlib.redirect_stdout(output)):
            try:
                status = api.main()
            except SystemExit as exc:
                status = exc.code
        return status, output.getvalue()

    def test_named_constructors_and_static_functions(self):
        status, output = self.check_calls('Meta.WaylandClient.new_subprocess ();\n'
                                          'Meta.WaylandClient.lookup();\nMeta.Widget.from_bytes();')
        self.assertEqual(status, 0, output)
        self.assertNotIn('note:', output)

    def test_only_direct_type_callables_are_static(self):
        for member in ('owns_window', 'active', 'nested', 'new_missing', 'new', 'copy', 'set', 'get', 'vfunc'):
            with self.subTest(member=member):
                call = f'Meta.WaylandClient.{member}()'
                status, output = self.check_calls('client.owns_window();\n' + call)
                self.assertEqual(status, 1, output)
                self.assertIn(f'./extension.js:2: {call}', output)

    def test_upstream_missing_constructor_is_reported_but_not_blocking(self):
        status, output = self.check_calls('Meta.WaylandClient.new_subprocess();\n'
                                          'Meta.WaylandClient.new_unknown();', 'upstream.js')
        self.assertEqual(status, 0, output)
        self.assertIn('note: 1 pre-existing call', output)

    def test_new_expression_still_checks_class_existence(self):
        status, output = self.check_calls('new Meta.Widget();\nnew Meta.Removed();')
        self.assertEqual(status, 1, output)
        self.assertIn('./extension.js:2: new Meta.Removed()', output)
        self.assertNotIn('new Meta.Widget()', output)
