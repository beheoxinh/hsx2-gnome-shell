"""Unit tests for diagnostics; subprocesses and journals are in-process fakes."""
import contextlib
import importlib.util
import io
import pathlib
import re
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location(
    'suite_report', pathlib.Path(__file__).resolve().parents[1] / 'tools/diag/suite-report.py')
REPORT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REPORT)


class FakeJournalProcess:
    def __init__(self, stdout='', stderr='', returncode=0):
        self.stdout = io.StringIO(stdout)
        self.stderr_text = stderr
        self.returncode = returncode
        self.waited = False
        self.terminated = False

    def wait(self):
        self.waited = True
        return self.returncode

    def poll(self):
        return self.returncode if self.waited else None

    def terminate(self):
        self.terminated = True

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.wait()


class SuiteReportUnitTests(unittest.TestCase):
    def journal_process(self, fake):
        def popen(*_args, **kwargs):
            if 'stderr' in kwargs:
                kwargs['stderr'].write(fake.stderr_text)
            return fake
        return mock.patch.object(REPORT.subprocess, 'Popen', side_effect=popen)

    def test_unit_journal_nonzero_is_not_reported_as_no_errors(self):
        fake = FakeJournalProcess(stderr='Permission denied', returncode=1)
        with self.journal_process(fake), self.assertRaisesRegex(RuntimeError, 'Permission denied'):
            list(REPORT.journal('--user'))
        self.assertTrue(fake.waited)

    def test_unit_missing_journal_with_success_exit_is_unavailable(self):
        fake = FakeJournalProcess(stderr='No journal files were found.\n')
        with self.journal_process(fake), self.assertRaisesRegex(RuntimeError, 'No journal files'):
            list(REPORT.journal())

    def test_unit_empty_readable_journal_is_valid(self):
        fake = FakeJournalProcess()
        with self.journal_process(fake):
            self.assertEqual(list(REPORT.journal()), [])
        self.assertTrue(fake.waited)

    def test_unit_journal_records_remain_streamed(self):
        fake = FakeJournalProcess(stdout='{"MESSAGE":"one"}\n{"MESSAGE":"two"}\n')
        with self.journal_process(fake):
            self.assertEqual(list(REPORT.journal()), [{'MESSAGE': 'one'}, {'MESSAGE': 'two'}])

    def test_unit_malformed_record_is_a_diagnostic_failure(self):
        fake = FakeJournalProcess(stdout='not-json\n')
        with self.journal_process(fake), self.assertRaisesRegex(RuntimeError, 'invalid JSON'):
            list(REPORT.journal())
        self.assertTrue(fake.waited)

    def test_unit_partial_output_does_not_hide_failed_journal(self):
        fake = FakeJournalProcess(stdout='{"MESSAGE":"one"}\n', returncode=2)
        with self.journal_process(fake), self.assertRaisesRegex(RuntimeError, 'exit 2'):
            list(REPORT.journal())

    def test_unit_main_fails_clearly_without_printing_clean_crashes(self):
        stderr = io.StringIO()
        with mock.patch('sys.argv', ['suite-report.py']), \
                mock.patch.object(REPORT, 'errors', side_effect=RuntimeError('journal inaccessible')), \
                mock.patch.object(REPORT, 'crashes') as crashes, \
                mock.patch.object(REPORT, 'metrics') as metrics, \
                contextlib.redirect_stderr(stderr):
            self.assertEqual(REPORT.main(), 1)
        self.assertIn('diagnostics unavailable', stderr.getvalue())
        self.assertIn('journal inaccessible', stderr.getvalue())
        crashes.assert_not_called()
        metrics.assert_not_called()

    def test_unit_journal_early_close_reaps_reader(self):
        fake = FakeJournalProcess(stdout='{"MESSAGE":"one"}\n{"MESSAGE":"two"}\n')
        with self.journal_process(fake):
            records = REPORT.journal()
            self.assertEqual(next(records), {'MESSAGE': 'one'})
            records.close()
        self.assertTrue(fake.terminated)
        self.assertTrue(fake.waited)
        self.assertTrue(fake.stdout.closed)

    def test_unit_missing_journalctl_has_clear_cli_failure(self):
        stderr = io.StringIO()
        with mock.patch('sys.argv', ['suite-report.py']), \
                mock.patch.object(REPORT.subprocess, 'Popen', side_effect=FileNotFoundError('journalctl')), \
                contextlib.redirect_stderr(stderr):
            self.assertEqual(REPORT.main(), 1)
        self.assertIn('diagnostics unavailable', stderr.getvalue())

    def test_unit_main_success_runs_all_sections(self):
        with mock.patch('sys.argv', ['suite-report.py', '--since', '-1 hour']), \
                mock.patch.object(REPORT, 'errors') as errors, \
                mock.patch.object(REPORT, 'crashes') as crashes, \
                mock.patch.object(REPORT, 'metrics') as metrics:
            self.assertEqual(REPORT.main(), 0)
        errors.assert_called_once_with('-1 hour', 20, False)
        crashes.assert_called_once_with('-1 hour')
        metrics.assert_called_once_with()

    def error_report(self, entries, top=1, full=False):
        out = io.StringIO()
        with mock.patch.object(REPORT, 'journal', return_value=iter(entries)), \
                contextlib.redirect_stdout(out):
            REPORT.errors('-2 days', top, full)
        return out.getvalue()

    def test_unit_stage_views_counts_raw_shell_events_by_boot_pid_before_top(self):
        old, new = 'ab12' * 8, 'cd34' * 8
        entries = []

        def warning(boot, pid, actor, **extra):
            offset = len(entries) * 1_000_000
            entries.append({
                '_COMM': 'gnome-shell', '_BOOT_ID': boot, '_PID': pid, 'PRIORITY': '4',
                '__REALTIME_TIMESTAMP': str(1_700_000_000_000_000 + offset),
                '__MONOTONIC_TIMESTAMP': str(90_000_000 + offset),
                'MESSAGE': f"Can't update stage views actor {actor} is on because it needs an allocation.",
                **extra,
            })

        # Identical warnings across boots with PID reuse, and a second Shell on the same boot.
        patch = 'hsxSquareCornerPatch [ClutterActor]'
        warning(old, '7312', patch)
        warning(old, '7312', patch)
        warning(old, '7312', 'unnamed [HsxSquareCornerClone]')
        warning(old, '7312', 'unnamed [ClutterActor]')
        warning(old, '7312', 'unnamed [MetaWindowActorWayland]')
        warning(old, '7312', 'unnamed [StButton]')
        warning(new, '7312', patch)
        warning(new, '7312', 'unnamed [HsxSquareCornerClone]', PRIORITY='3')
        warning(new, '8642', 'unnamed [MetaWindowActorWayland]')
        warning(new, '8642', 'PrivateTitle-812345 [ClutterActor]')
        warning(new, '8642', patch, _CMDLINE='gnome-shell --headless --wayland')
        warning(new, '8642', patch, _COMM='other-app')
        warning(new, '8642', patch, MESSAGE="Can't update stage views: unrelated reason")
        warning(new, '9021', patch, MESSAGE='GNOME Shell started')

        output = self.error_report(entries)
        self.assertIn('shell warnings', output)
        self.assertIn("Can't update stage views actor hsxSquareCornerPatch [ClutterActor]", output)
        sections = re.split(r'(?m)^== (.*?) ==$', output)
        summary = [body for title, body in zip(sections[1::2], sections[2::2])
                   if 'stage views' in title.lower() and 'shell warnings' not in title.lower()]
        self.assertEqual(len(summary), 1, output)
        self.assertNotIn('PrivateTitle', summary[0])
        self.assertNotIn('812345', summary[0])
        rows = [dict(re.findall(r'(\w+)=(\S+)', line)) for line in summary[0].splitlines() if 'pid=' in line]
        self.assertEqual(len(rows), 4, summary[0])
        fields = ('total', 'square', 'patch', 'clone', 'wayland', 'unnamed', 'other')
        actual = {}
        for row in rows:
            self.assertTrue(row['first'] and row['last'])
            actual[row['boot'][:8], row['pid']] = tuple(int(row[key]) for key in fields)
        self.assertEqual(actual, {
            (old[:8], '7312'): (6, 3, 2, 1, 1, 1, 1),
            (new[:8], '7312'): (2, 2, 1, 1, 0, 0, 0),
            (new[:8], '8642'): (2, 0, 0, 0, 1, 0, 1),
            (new[:8], '9021'): (0, 0, 0, 0, 0, 0, 0),
        })

    def test_unit_no_shell_records_do_not_imply_zero_stage_warnings(self):
        output = self.error_report([])
        self.assertNotIn('total=0', output)
        self.assertNotIn('square=0', output)

    def test_unit_structured_warnings_are_attributed_once_without_message_details(self):
        root = f'/home/test/.local/share/gnome-shell/extensions/{REPORT.SUITE}'
        topbar = 'alienware-topbar@hsx2coder'
        watcher = f'{root}/modules/{topbar}/subsystems/appindicator/statusNotifierWatcher.js'
        desktop = f'{root}/modules/alienware-desktop-enable-gnome@hsx2coder/app/ding.js'
        panel = f'{root}/modules/alienware-dash-to-panel@hsx2coder/extension.js'
        shell = {'_COMM': 'gnome-shell', '_PID': '7312', 'PRIORITY': '4',
                 '__REALTIME_TIMESTAMP': '1700000000000000',
                 'MESSAGE': 'Item :1.245@/StatusNotifierItem is already registered'}
        entries = [
            {**shell, 'SYSLOG_IDENTIFIER': topbar},
            {**shell, 'SYSLOG_IDENTIFIER': topbar, 'CODE_FILE': watcher, 'CODE_LINE': '104'},
            {**shell, 'SYSLOG_IDENTIFIER': REPORT.SUITE, 'CODE_FILE': desktop},
            {**shell, 'SYSLOG_IDENTIFIER': REPORT.SUITE,
             'MESSAGE': f'PrivateWindowTitle\nupdate@file://{panel}:57:4'},
            {**shell, 'SYSLOG_IDENTIFIER': REPORT.SUITE},
            {**shell, '_COMM': 'gjs', '_CMDLINE': f'gjs -m {root}/lib/liveWallpaper/renderer.js'},
            {**shell, 'SYSLOG_IDENTIFIER': topbar, '_CMDLINE': 'gnome-shell --headless'},
            {**shell, 'SYSLOG_IDENTIFIER': topbar, 'PRIORITY': '6'},
            {**shell, 'SYSLOG_IDENTIFIER': topbar + '.unrelated'},
            {**shell, '_COMM': 'gjs', '_CMDLINE': 'gjs -m /home/alienware/other/app.js',
             '_HOSTNAME': 'alienware'},
            {**shell, 'SYSLOG_IDENTIFIER': topbar, 'MESSAGE': f'JS ERROR: boom\n@{watcher}:104:1'},
            {**shell, 'MESSAGE': "g_object_unref: assertion 'G_IS_OBJECT (object)' failed"},
        ]
        output = self.error_report(entries, top=20)
        _, found, errors = output.partition('== suite warnings by module ==')
        self.assertTrue(found, output)
        summary, found, errors = errors.partition('== errors by module ==')
        self.assertTrue(found, output)
        # Only counts and module names: no private titles, paths, item IDs or message text.
        self.assertCountEqual([line.split() for line in summary.splitlines() if line.strip()], [
            ['2', 'topbar'], ['1', 'desktop-enable-gnome'], ['1', 'dash-to-panel'],
            ['1', 'suite'], ['1', 'lib'],
        ])
        self.assertEqual(errors.split('==', 1)[0].split(), ['1', 'topbar'])
        self.assertEqual(output.count('JS ERROR: boom'), 1)
        self.assertEqual(output.count('g_object_unref: assertion'), 1)

    def test_unit_shell_priority_four_includes_unmatched_messages_and_suite_subset(self):
        event = {'_COMM': 'gnome-shell', '_PID': '7211', 'PRIORITY': '4',
                 '__REALTIME_TIMESTAMP': '1700000000000000'}
        item = 'Item :1.245@/StatusNotifierItem is already registered'
        topbar = {**event, 'SYSLOG_IDENTIFIER': 'alienware-topbar@hsx2coder', 'MESSAGE': item}
        output = self.error_report([
            {**event, 'MESSAGE': 'st_widget_get_theme_node called on a widget not in the stage'},
            {**event, 'MESSAGE': 'Spurious clutter_actor_allocate called for actor StWidget'},
            {**event, 'MESSAGE': 'Unrecognized layout warning'},
            topbar, dict(topbar), {**event, 'SYSLOG_IDENTIFIER': 'other-extension', 'MESSAGE': item},
            {**event, 'MESSAGE': 'Ignored headless', '_CMDLINE': 'gnome-shell --headless'},
            {**event, 'MESSAGE': 'Ignored info', 'PRIORITY': '6'},
            {**event, 'MESSAGE': 'Ignored other process', '_COMM': 'other-app'},
        ], top=20)
        sections = re.split(r'(?m)^== (.*?) ==$', output)
        sections = dict(zip(sections[1::2], sections[2::2]))
        shell = next((body for name, body in sections.items() if name.startswith('shell warnings')), '')
        for text in ('st_widget_get_theme_node', 'Spurious clutter_actor_allocate', 'Unrecognized layout warning'):
            self.assertIn(text, shell, output)
        self.assertNotIn('Ignored', shell)
        counts = re.findall(r'(?m)^\s*(\d+)x .*already registered', shell)
        self.assertEqual(sum(map(int, counts)), 3, shell)
        # These two entries are a subset of the Shell warnings, not additional errors.
        self.assertEqual(sections['suite warnings by module'].split(), ['2', 'topbar'])
        self.assertFalse(sections['errors by module'].strip())

    def test_unit_crashes_require_suite_helper_path_not_home_or_hostname(self):
        root = f'/home/test/.local/share/gnome-shell/extensions/{REPORT.SUITE}'

        def crash(pid, comm, command):
            return {'COREDUMP_COMM': comm, 'COREDUMP_CMDLINE': command, 'COREDUMP_PID': str(pid),
                    'COREDUMP_SIGNAL_NAME': 'SIGSEGV', '__REALTIME_TIMESTAMP': '1700000000000000',
                    '_HOSTNAME': 'alienware'}

        events = [
            crash(8111, 'gjs', 'gjs -m /home/alienware/other/app.js'),
            crash(8112, 'gjs-console', 'gjs-console -m /opt/unrelated/app.js'),
            crash(8113, 'gjs', f'gjs -m {root}/lib/liveWallpaper/renderer.js'),
            crash(8114, 'gjs-console', f'gjs-console -m {root}/modules/alienware-desktop-enable-gnome@hsx2coder/app/ding.js'),
            crash(8115, 'gnome-shell', 'gnome-shell --wayland'),
            crash(8116, 'gnome-shell', 'gnome-shell --headless'),
        ]
        out = io.StringIO()
        with mock.patch.object(REPORT, 'journal', return_value=iter(events)), \
                contextlib.redirect_stdout(out):
            REPORT.crashes('-1 day')
        self.assertCountEqual(re.findall(r'\bpid (\d+)\b', out.getvalue()), ['8113', '8114', '8115'])

    def test_unit_bad_journal_fields_leave_later_warnings_readable(self):
        event = {'_COMM': 'gnome-shell', 'PRIORITY': '4', 'MESSAGE': 'Layout notification',
                 '__REALTIME_TIMESTAMP': '1700000000000000'}
        for field in ('_CMDLINE', 'MESSAGE', 'CODE_FILE', 'SYSLOG_IDENTIFIER', 'PRIORITY'):
            for value in (None, ['not', 'scalar']):
                with self.subTest(field=field, value=value):
                    output = self.error_report([
                        {**event, field: value},
                        {**event, 'MESSAGE': 'Assertion failed: valid event after malformed metadata',
                         'SYSLOG_IDENTIFIER': 'alienware-topbar@hsx2coder'},
                    ], top=20)
                    self.assertRegex(output, r'(?m)^\s*1\s+topbar\s*$')
                    self.assertIn('Assertion failed', output)

    def test_unit_private_shell_details_require_full_even_for_single_line_actors(self):
        event = {'_COMM': 'gnome-shell', 'PRIORITY': '4', '__REALTIME_TIMESTAMP': '1700000000000000'}
        entries = [
            {**event, 'MESSAGE': 'PrivateTitleDocument could not be placed'},
            {**event, 'MESSAGE': "Can't update stage views actor PrivateTitleWindow [ClutterActor] "
                                  'is on because it needs an allocation.'},
        ]
        output = self.error_report(entries, top=20)
        self.assertNotIn('PrivateTitle', output)
        self.assertIn('2 records before --top', output)
        self.assertIn('other=1', output)
        details = self.error_report(entries, top=20, full=True)
        for event in entries:
            self.assertIn(event['MESSAGE'], details)

    def test_unit_unknown_priority_three_shell_event_is_reported_as_error(self):
        output = self.error_report([
            {'_COMM': 'gnome-shell', 'PRIORITY': '3', 'MESSAGE': 'Unexpected compositor failure',
             '__REALTIME_TIMESTAMP': '1700000000000000'},
        ], top=20, full=True)
        self.assertRegex(output, r'== errors by module ==\s+1\s+')

    def test_unit_malformed_coredump_cmdline_does_not_hide_later_crash(self):
        crash = {'COREDUMP_COMM': 'gjs', 'COREDUMP_PID': '8201', '__REALTIME_TIMESTAMP': '1700000000000000'}
        helper = f'gjs -m /extensions/{REPORT.SUITE}/lib/liveWallpaper/renderer.js'
        for value in (None, [helper, 'other']):
            with self.subTest(cmdline=value):
                out = io.StringIO()
                entries = [{**crash, 'COREDUMP_CMDLINE': value},
                           {**crash, 'COREDUMP_PID': '8202', 'COREDUMP_CMDLINE': helper}]
                with mock.patch.object(REPORT, 'journal', return_value=iter(entries)), \
                        contextlib.redirect_stdout(out):
                    REPORT.crashes('-1 day')
                self.assertEqual(re.findall(r'\bpid (\d+)\b', out.getvalue()), ['8202'])

    def test_unit_helper_evidence_must_be_the_launched_script(self):
        root = f'/home/test/.local/share/gnome-shell/extensions/{REPORT.SUITE}'
        renderer = f'{root}/lib/liveWallpaper/renderer.js'
        commands = [f'gjs -m /other.js {renderer}', f'gjs -c "print(\'{renderer}\')"',
                    f'gjs -m {root}/tests/probe.js', f'gjs -m {renderer}']
        event = {'_COMM': 'gjs', 'COREDUMP_COMM': 'gjs', 'PRIORITY': '4',
                 '__REALTIME_TIMESTAMP': '1700000000000000', 'MESSAGE': 'Playback warning'}
        events = [{**event, '_CMDLINE': command, 'COREDUMP_CMDLINE': command, 'COREDUMP_PID': str(pid)}
                  for pid, command in enumerate(commands, 8301)]
        with self.subTest(source='warnings'):
            output = self.error_report(events, top=20)
            summary = output.partition('== suite warnings by module ==')[2].split('==', 1)[0]
            self.assertEqual(summary.split(), ['1', 'lib'])
        with self.subTest(source='crashes'):
            out = io.StringIO()
            with mock.patch.object(REPORT, 'journal', return_value=iter(events)), \
                    contextlib.redirect_stdout(out):
                REPORT.crashes('-1 day')
            self.assertEqual(re.findall(r'\bpid (\d+)\b', out.getvalue()), ['8304'])

    def test_unit_gjs_sweep_requires_suite_evidence_outside_shell(self):
        warning = 'Attempting to call back into JSAPI during the sweeping phase'
        event = {'_COMM': 'gjs', 'PRIORITY': '4', '__REALTIME_TIMESTAMP': '1700000000000000'}
        output = self.error_report([
            {**event, 'MESSAGE': f'{warning}\n@/extensions/{REPORT.SUITE}/lib/helper.js:42:3'},
            {**event, 'MESSAGE': f'{warning}\n@/other-app/private.js:17:4'},
        ], top=20, full=True)
        self.assertIn(warning, output)
        self.assertIn('lib/helper.js:42', output)
        self.assertNotIn('private.js', output)

    def test_unit_shell_assertions_from_previous_boot_are_not_dropped(self):
        messages = [
            "g_object_unref: assertion 'G_IS_OBJECT (object)' failed",
            "clutter_actor_get_allocation_box: assertion 'CLUTTER_IS_ACTOR (self)' failed",
            'Assertion failed: Time limits should not be disabled when updating timer',
        ]
        for message in messages:
            with self.subTest(message=message):
                self.assertIsNotNone(REPORT.SHELL_WARN.search(message))
        self.assertIsNone(REPORT.SHELL_WARN.search('ordinary informational event'))

    def test_unit_shell_assertion_mentioning_suite_is_still_grouped(self):
        entry = {
            '_COMM': 'gnome-shell',
            'PRIORITY': '6',
            'MESSAGE': 'Assertion failed: bad state at /home/x/alienware-hsx2coder-gnome@hsx2coder.github.com/extension.js:1',
            '__REALTIME_TIMESTAMP': '1700000000000000',
        }
        out = io.StringIO()
        with mock.patch.object(REPORT, 'journal', return_value=[entry]), \
                contextlib.redirect_stdout(out):
            REPORT.errors('-1 hour', 20, False)
        self.assertIn('shell warnings', out.getvalue())
        self.assertIn('Assertion failed', out.getvalue())

    def test_unit_known_shell_warnings_group_without_private_details(self):
        event = {'_COMM': 'gnome-shell', '_PID': '7211', 'PRIORITY': '4',
                 '__REALTIME_TIMESTAMP': '1700000000000000'}
        entries = [
            {**event, 'MESSAGE': "../clutter/clutter/clutter-actor.c:8934: Actor "
                                  "'PrivateTitle [StDrawingArea]' tried to allocate a size of "
                                  '-2147483648,00 x -2147483648,00'},
            {**event, 'MESSAGE': "../gobject/gsignal.c:2723: instance '0x55dc' "
                                  "has no handler with id '7181523'"},
            {**event, 'MESSAGE': "g_closure_unref: assertion 'old_flags.flags.ref_count > 0' failed"},
        ]
        output = self.error_report(entries, top=20)
        self.assertNotIn('PrivateTitle', output)
        self.assertIn('3 records before --top', output)
        self.assertRegex(output, r'(?m)^\s*1x tried to allocate a size$')
        self.assertRegex(output, r'(?m)^\s*1x has no handler with id$')
        self.assertRegex(output, r'(?m)^\s*1x g_closure_unref$')
        self.assertNotIn('other Shell warning', output)

    def test_unit_shell_update_download_warning_is_reported_at_priority_five(self):
        event = {'_COMM': 'gnome-shell', '_PID': '7211', 'PRIORITY': '5',
                 '__REALTIME_TIMESTAMP': '1700000000000000'}
        entries = [
            {**event, 'MESSAGE': 'Error while downloading update for extension '
                                  'alienware-hsx2coder-gnome@hsx2coder.github.com: '
                                  '(Unexpected response: Not Found)'},
            {**event, 'MESSAGE': 'Error while downloading update for extension '
                                  'placement@hsx2note.local: (Unexpected response: Not Found)'},
        ]
        output = self.error_report(entries + entries[1:], top=20)
        # One line per extension: a suite failure that stopped must not hide behind others.
        self.assertRegex(output, r'(?m)^\s*1x extension update download failed: '
                                 r'alienware-hsx2coder-gnome@hsx2coder\.github\.com$')
        self.assertRegex(output, r'(?m)^\s*2x extension update download failed: '
                                 r'placement@hsx2note\.local$')
        self.assertNotIn('Not Found', output)
        self.assertNotIn('[?]', output)

    def test_unit_update_failure_without_a_uuid_keeps_its_text_private(self):
        event = {'_COMM': 'gnome-shell', '_PID': '7211', 'PRIORITY': '5',
                 '__REALTIME_TIMESTAMP': '1700000000000000'}
        output = self.error_report([
            {**event, 'MESSAGE': 'Error while downloading update for extension '
                                  '/home/x/PrivateName: (Unexpected response: Not Found)'},
        ], top=20)
        self.assertRegex(output, r'(?m)^\s*1x extension update download failed$')
        self.assertNotIn('PrivateName', output)

    def test_unit_errors_logged_below_warning_priority_are_still_reported(self):
        # GJS logs a JS error and a helper's stderr at priority 5-6
        event = {'_COMM': 'gnome-shell', '_PID': '7211', '__REALTIME_TIMESTAMP': '1700000000000000'}
        frame = f'@file:///x/{REPORT.SUITE}/modules/alienware-topbar@hsx2coder/extension.js:12:3'
        for priority in ('5', '6'):
            with self.subTest(priority=priority):
                output = self.error_report([
                    {**event, 'PRIORITY': priority, 'MESSAGE': f'JS ERROR: TypeError: x is null\n{frame}'},
                    {**event, 'PRIORITY': priority, 'MESSAGE': '[alienware-suite] enabled'},
                ], top=20)
                self.assertIn('1x [topbar] JS ERROR: TypeError: x is null', output)
                self.assertNotIn('enabled', output)


if __name__ == '__main__':
    unittest.main()
