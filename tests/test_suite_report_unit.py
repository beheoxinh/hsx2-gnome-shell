"""Unit tests for diagnostics; subprocesses and journals are in-process fakes."""
import contextlib
import importlib.util
import io
import pathlib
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


if __name__ == '__main__':
    unittest.main()
