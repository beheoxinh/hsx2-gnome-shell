#!/usr/bin/env python3
"""What went wrong in the suite, from the journal and lib/metrics.js's file.

    tools/diag/suite-report.py [--since "-7 days"] [--top 20] [--full]

Headless test shells are left out. Nothing is sent anywhere or changed.
"""
import argparse
import collections
import csv
import datetime
import json
import os
import re
import subprocess
import sys
import tempfile

SUITE = 'alienware-hsx2coder-gnome@hsx2coder.github.com'
OURS = re.compile(r'alienware-|hsx2-', re.I)
MODULE_ID = re.compile(r'alienware-([a-z0-9-]+)@hsx2coder')
SUITE_PATH = re.compile(r'(?:^|/)' + re.escape(SUITE) + r'/([^\s:]+)')
HELPER_SCRIPTS = {
    'lib/liveWallpaper/deps.js', 'lib/liveWallpaper/renderer.js', 'lib/liveWallpaper/transcode.js',
    'modules/alienware-desktop-enable-gnome@hsx2coder/app/ding.js',
    'modules/alienware-desktop-enable-gnome@hsx2coder/appsModify/editDesktop.js',
    'modules/alienware-topbar@hsx2coder/subsystems/appindicator/tools/busAnalyzer.js',
    'tools/portal-picker/picker.js',
}
BAD = re.compile(
    r'JS ERROR|CRITICAL|alienware-guard|already disposed|already deallocated|'
    r'Traceback|SyntaxError|Attempting to call back into JSAPI',
    re.I,
)
SHELL_WARN = re.compile(
    r'already disposed|already deallocated|meta_window_is_focusable|'
    r'meta_window_set_stack_position|Can\'t update stage views|'
    r'Clutter-CRITICAL|St-CRITICAL|GLib-GObject-CRITICAL|Gjs-CRITICAL|'
    r'Attempting to call back into JSAPI|Source ID \d+ was not found|'
    r'has no handler with id|assertion .*failed|Assertion failed:|'
    r'Error while downloading update for extension',
    re.I,
)
UPDATE_FAILURE_UUID = re.compile(
    r'Error while downloading update for extension ([A-Za-z0-9._-]+@[A-Za-z0-9._-]+):')
# Count only allocation warnings, not every line mentioning stage views. Actor
# names help locate a symptom; they do not identify who invalidated the layout.
STAGE_ALLOCATION = re.compile(
    r"Can't update stage views actor ([^\n]*) is on because it needs an allocation\.", re.I)
STAGE_ACTORS = {
    'hsxSquareCornerPatch [ClutterActor]': 'patch',
    'unnamed [HsxSquareCornerClone]': 'clone',
    'unnamed [MetaWindowActorWayland]': 'wayland',
    'unnamed [ClutterActor]': 'unnamed',
}
HELPER_PERF = re.compile(r'\[(live-wallpaper|hsx2-picker|DING)\]\[perf\]\s*(.*)')
FRAME = re.compile(re.escape(SUITE) + r'/([^\s:]+):(\d+)')
COREDUMP = 'MESSAGE_ID=fc2e22bc6ee647b6b90729ab34a250b1'
SESSION_GAP_SECONDS = 900  # split sessions on >15 min gap (handles PID reuse across reboots)
# All that errors() reads (the timestamp always comes). With every field, a
# week of journal can be over 1 GB of JSON.
ERROR_FIELDS = 'MESSAGE,PRIORITY,_COMM,_CMDLINE,_PID,_BOOT_ID,CODE_FILE,SYSLOG_IDENTIFIER'


def journal(*args):
    # Keep stdout streaming; a pipe for unread stderr could deadlock journalctl.
    with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as stderr:
        proc = subprocess.Popen(['journalctl', '-o', 'json', '--no-pager', *args],
                                stdout=subprocess.PIPE, stderr=stderr, text=True)
        try:
            for line in proc.stdout:
                try:
                    yield json.loads(line)
                except json.JSONDecodeError as exc:
                    raise RuntimeError('journalctl returned invalid JSON') from exc
            status = proc.wait()
            stderr.seek(0)
            detail = stderr.read(4096).strip()
            if status:
                raise RuntimeError(f'journalctl failed (exit {status}): {detail or "no details"}')
            if 'No journal files were found' in detail:
                raise RuntimeError(f'journal unavailable: {detail}')
        finally:
            proc.stdout.close()
            if proc.poll() is None:
                proc.terminate()
                proc.wait()


def when(entry):
    return datetime.datetime.fromtimestamp(int(entry['__REALTIME_TIMESTAMP']) / 1e6)


def field(entry, name):
    # journalctl -o json also emits null (oversized) and arrays (binary or
    # repeated fields). Never infer process identity from ambiguous metadata.
    value = entry.get(name)
    return value if isinstance(value, str) else ''


def helper_script(comm, command):
    # Only the entry point counts, not a document or a string passed to -c.
    if comm not in ('gjs', 'gjs-console'):
        return None
    argv = command.split()
    if not argv or os.path.basename(argv[0]) not in ('gjs', 'gjs-console'):
        return None
    index = 2 if argv[1:2] in (['-m'], ['--module']) else 1
    if index < len(argv):
        script = SUITE_PATH.search(argv[index])
        if script and script[1] in HELPER_SCRIPTS:
            return script[1]
    return None


def module_of(path):
    parts = path.split('/')
    if parts[0] == 'modules' and len(parts) > 1:
        module = MODULE_ID.fullmatch(parts[1])
        return module[1] if module else 'modules'
    return parts[0] if parts[0] in ('lib', 'tools') else 'suite'


def suite_module(entry, frame):
    # Prefer a source location to the logger's (sometimes suite-wide) UUID.
    if frame:
        return module_of(frame[1])
    source = SUITE_PATH.search(field(entry, 'CODE_FILE'))
    if source:
        return module_of(source[1])
    identifier = field(entry, 'SYSLOG_IDENTIFIER')
    if identifier == SUITE:
        return 'suite'
    module = MODULE_ID.fullmatch(identifier)
    if module:
        return module[1]
    script = helper_script(field(entry, '_COMM'), field(entry, '_CMDLINE'))
    return module_of(script) if script else None


def shell_summary(text):
    # Actor names may be window titles. Preserve known signatures for grouping,
    # and keep arbitrary new warning text local to the opt-in --full details.
    match = STAGE_ALLOCATION.search(text)
    if match:
        actor = match[1] if match[1] in STAGE_ACTORS else '(other)'
        return f"Can't update stage views actor {actor}"
    if text.startswith('Item ') and 'already registered' in text:
        return 'Item already registered'
    if 'Error while downloading update for extension' in text:
        # Only a well-formed UUID leaves the message; the rest stays in --full.
        uuid = UPDATE_FAILURE_UUID.search(text)
        return 'extension update download failed' + (f': {uuid[1]}' if uuid else '')
    if 'tried to allocate a size of' in text:
        return 'tried to allocate a size'
    if 'has no handler with id' in text:
        return 'has no handler with id'
    if text.startswith('g_closure_unref:'):
        return 'g_closure_unref'
    signature = re.match(r'(?:Spurious )?[a-z]+_[a-z_]+(?:: assertion)?|Assertion failed|'
                         r'[A-Za-z]+ layout warning\b|(?:GLib-GObject|Clutter|St|Gjs)-CRITICAL', text)
    return signature[0] if signature else 'other Shell warning'


def print_stage_views(sessions):
    print('\n== stage views by Shell process (allocation log lines, not dropped frames) ==')
    if not sessions:
        print('no Shell records in this interval')
    for (boot, pid), row in sessions.items():
        counts = row['counts']
        square = counts['patch'] + counts['clone']
        fields = ' '.join(f'{name}={counts[name]}' for name in ('patch', 'clone', 'wayland', 'unnamed', 'other'))
        first, last = row['first'], row['last']
        print(f'boot={boot} pid={pid} total={counts.total()} square={square} {fields} '
              f'first={first:%FT%T} last={last:%FT%T}')


def errors(since, top, full):
    seen = collections.OrderedDict()
    shell_warns = collections.OrderedDict()
    suite_warns = collections.Counter()
    sessions = {}
    perf = []
    helper_perf = collections.defaultdict(list)
    for e in journal('--user', f'--output-fields={ERROR_FIELDS}', '--since', since):
        text = field(e, 'MESSAGE') or '(message unavailable)'
        if '--headless' in field(e, '_CMDLINE'):
            continue
        is_shell = e.get('_COMM') == 'gnome-shell'
        # Track observed processes even when they have no warnings. Keep raw
        # counts independent of the severity, message grouping and --top.
        if is_shell:
            session = (field(e, '_BOOT_ID') or '?', field(e, '_PID') or '?')
            if session not in sessions:
                sessions[session] = {'counts': collections.Counter(), 'first': when(e)}
            row = sessions[session]
            row['last'] = when(e)
            match = STAGE_ALLOCATION.search(text)
            if match:
                row['counts'][STAGE_ACTORS.get(match[1], 'other')] += 1
        level = field(e, 'PRIORITY')
        priority = int(level) if len(level) == 1 and level in '01234567' else 6
        if priority > 4:
            if '[alienware-suite][perf]' in text:
                perf.append(f'{when(e):%F %T} {text.split("[perf] ")[-1][:150]}')
                continue
            hm = HELPER_PERF.search(text)
            if hm:
                helper_perf[hm.group(1)].append(f'{when(e):%F %T} {hm.group(2)[:120]}')
                continue
        frame = FRAME.search(text)
        module = suite_module(e, frame)
        shell_warn = is_shell and (priority <= 4 or SHELL_WARN.search(text))
        if not (module or OURS.search(text) or shell_warn):
            continue
        if not (BAD.search(text) or priority <= 3):
            if priority == 4 and module:
                suite_warns[module] += 1
            if shell_warn:
                wkey = shell_summary(text)
                wrow = shell_warns.setdefault(wkey, {'n': 0, 'first': when(e), 'text': text})
                wrow['n'] += 1
                wrow['last'] = when(e)
            continue
        if is_shell and not module:
            first = 'Shell error (use --full for details)'
        else:
            first = text.split('\n')[0]
        where = f'{frame[1]}:{frame[2]}' if frame else ''
        key = (module or '?',
               re.sub(r'0x[0-9a-f]+|\d+', '#', first)[:120], where)
        row = seen.setdefault(key, {'n': 0, 'first': when(e), 'text': text})
        row['n'] += 1
        row['last'] = when(e)

    totals = collections.Counter()
    for (module, _, _), row in seen.items():
        totals[module] += row['n']
    print('== suite warnings by module ==')
    for module, n in suite_warns.most_common():
        print(f'{n:7}  {module}')
    print('\n== errors by module ==')
    for module, n in totals.most_common():
        print(f'{n:7}  {module}')
    print('\n== errors, most frequent first ==')
    ordered = sorted(seen.items(), key=lambda item: -item[1]['n'])[:top]
    for (module, message, where), row in ordered:
        print(f'{row["n"]:6}x [{module}] {message}')
        print(f'        {where or "(no suite frame)"}   {row["first"]:%m-%d %H:%M} .. {row["last"]:%m-%d %H:%M}')
        if full:
            print('\n'.join('        | ' + line for line in row['text'].split('\n')[:14]))
    if shell_warns:
        print('\n== shell warnings (includes suite warnings from Shell; do not add counts) ==')
        print(f'{sum(row["n"] for row in shell_warns.values())} records before --top')
        for message, row in sorted(shell_warns.items(), key=lambda item: -item[1]['n'])[:top]:
            print(f'{row["n"]:6}x {message}')
            print(f'        {row["first"]:%m-%d %H:%M} .. {row["last"]:%m-%d %H:%M}')
            if full:
                print('\n'.join('        | ' + line for line in row['text'].split('\n')[:6]))
    print_stage_views(sessions)
    print('\n== login / unlock builds ==')
    print('\n'.join(perf[-8:]) or 'none')
    if helper_perf:
        print('\n== helper perf ==')
        for name, lines in sorted(helper_perf.items()):
            print(f'[{name}] ({len(lines)} event(s), last 4):')
            for line in lines[-4:]:
                print(f'    {line}')


def crashes(since):
    print('\n== gnome-shell & suite helper crashes ==')
    found = False
    for e in journal('--since', since, COREDUMP):
        comm = e.get('COREDUMP_COMM', '')
        cmdline = field(e, 'COREDUMP_CMDLINE')
        if '--headless' in cmdline:
            continue
        is_shell = comm == 'gnome-shell'
        is_helper = helper_script(comm, cmdline)
        if is_shell or is_helper:
            found = True
            print(f'{when(e):%F %T} {comm} {e.get("COREDUMP_SIGNAL_NAME")} pid {e.get("COREDUMP_PID")}'
                  f'   (coredumpctl info {e.get("COREDUMP_PID")})')
    if not found:
        print('none')


def _parse_iso(ts):
    try:
        return datetime.datetime.fromisoformat(ts)
    except (TypeError, ValueError):
        return None


def _rate(rows, key, unit):
    pts = []
    for r in rows:
        val = r.get(key)
        dt = _parse_iso(r.get('time'))
        if val not in (None, '') and dt is not None:
            try:
                pts.append((dt, float(val)))
            except ValueError:
                pass
    if len(pts) < 2:
        return ''
    hours = (pts[-1][0] - pts[0][0]).total_seconds() / 3600.0
    if hours < 5.0 / 60.0:
        return ''
    delta = pts[-1][1] - pts[0][1]
    return f' ({delta / hours:+.1f} {unit}/hr)'


def metrics():
    state = os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state')
    path = os.path.join(state, 'hsx2-suite', 'metrics.csv')
    sessions = []
    for name in (path + '.1', path):
        if os.path.exists(name):
            with open(name, newline='') as f:
                for row in csv.DictReader(f):
                    pid = row.get('pid')
                    if not pid:
                        continue
                    ts = _parse_iso(row.get('time'))
                    if sessions:
                        last_pid, last_rows, last_ts = sessions[-1]
                        gap = (ts - last_ts).total_seconds() if (ts and last_ts) else 0
                        if pid == last_pid and 0 <= gap <= SESSION_GAP_SECONDS:
                            last_rows.append(row)
                            sessions[-1] = (last_pid, last_rows, ts or last_ts)
                            continue
                    sessions.append((pid, [row], ts))
    print('\n== shell process, retained sessions (not filtered by --since; first -> last) ==')
    for pid, rows, _ in sessions[-6:]:
        def span(key, digits=0):
            values = []
            for r in rows:
                v = r.get(key)
                if v not in (None, ''):
                    try:
                        values.append(float(v))
                    except ValueError:
                        pass
            if not values:
                return '-'
            fmt = f'{{:.{digits}f}}'
            return f'{fmt.format(values[0])}->{fmt.format(values[-1])} (max {fmt.format(max(values))})'
        cpu = []
        for r in rows:
            if r.get('cpu_pct') not in (None, ''):
                try:
                    cpu.append(float(r['cpu_pct']))
                except ValueError:
                    pass
        cpu_str = f'avg {sum(cpu) / len(cpu):.1f}% max {max(cpu):.1f}%' if cpu else '-'
        line1 = (f'pid {pid}  {rows[0]["time"]} .. {rows[-1]["time"]}  {len(rows)} samples\n'
                 f'    rss MB {span("rss_mb")}{_rate(rows, "rss_mb", "MB")}   '
                 f'fds {span("fds")}{_rate(rows, "fds", "fd")}   '
                 f'actors {span("actors")}{_rate(rows, "actors", "act")}   cpu {cpu_str}')
        extras = []
        if any(r.get('rss_anon_mb') for r in rows):
            extras.append(f'anon MB {span("rss_anon_mb")}')
        if any(r.get('hwm_mb') for r in rows):
            extras.append(f'hwm MB {span("hwm_mb")}')
        if any(r.get('helpers_rss_mb') for r in rows):
            extras.append(f'helpers MB {span("helpers_rss_mb")}')
        if any(r.get('threads') for r in rows):
            extras.append(f'threads {span("threads")}')
        if any(r.get('guard_errors') for r in rows):
            extras.append(f'guard_err {span("guard_errors")}')
        if extras:
            line1 += '\n    ' + '   '.join(extras)
        print(line1)
    if not sessions:
        print(f'no samples yet in {path}')


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--since', default='-7 days')
    parser.add_argument('--top', type=int, default=20)
    parser.add_argument('--full', action='store_true', help='with stack traces')
    args = parser.parse_args()
    try:
        errors(args.since, args.top, args.full)
        crashes(args.since)
        metrics()
    except (OSError, RuntimeError) as exc:
        print(f'diagnostics unavailable: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
