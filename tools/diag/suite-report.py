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
OURS = re.compile(r'alienware|hsx2', re.I)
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
    r'has no handler with id|assertion .*failed|Assertion failed:',
    re.I,
)
HELPER_PERF = re.compile(r'\[(live-wallpaper|hsx2-picker|DING)\]\[perf\]\s*(.*)')
FRAME = re.compile(re.escape(SUITE) + r'/([^\s:]+):(\d+)')
COREDUMP = 'MESSAGE_ID=fc2e22bc6ee647b6b90729ab34a250b1'
SESSION_GAP_SECONDS = 900  # split sessions on >15 min gap (handles PID reuse across reboots)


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


def module_of(path):
    parts = path.split('/')
    if parts[0] == 'modules' and len(parts) > 1:
        return parts[1].split('@')[0].removeprefix('alienware-')
    return parts[0]


def errors(since, top, full):
    seen = collections.OrderedDict()
    shell_warns = collections.OrderedDict()
    perf = []
    helper_perf = collections.defaultdict(list)
    for e in journal('--user', '--since', since):
        text = e.get('MESSAGE')
        if not isinstance(text, str) or '--headless' in e.get('_CMDLINE', ''):
            continue
        if '[alienware-suite][perf]' in text:
            perf.append(f'{when(e):%F %T} {text.split("[perf] ")[-1][:150]}')
            continue
        hm = HELPER_PERF.search(text)
        if hm:
            helper_perf[hm.group(1)].append(f'{when(e):%F %T} {hm.group(2)[:120]}')
            continue
        frame = FRAME.search(text)
        shell_warn = e.get('_COMM') == 'gnome-shell' and SHELL_WARN.search(text)
        if not (frame or OURS.search(text) or shell_warn):
            continue
        if not (BAD.search(text) or int(e.get('PRIORITY', 6)) <= 3):
            if shell_warn:
                first = text.split('\n')[0]
                wkey = re.sub(r'0x[0-9a-f]+|\d+', '#', first)[:120]
                wrow = shell_warns.setdefault(wkey, {'n': 0, 'first': when(e), 'text': text})
                wrow['n'] += 1
                wrow['last'] = when(e)
            continue
        first = text.split('\n')[0]
        where = f'{frame[1]}:{frame[2]}' if frame else ''
        key = (module_of(frame[1]) if frame else '?',
               re.sub(r'0x[0-9a-f]+|\d+', '#', first)[:120], where)
        row = seen.setdefault(key, {'n': 0, 'first': when(e), 'text': text})
        row['n'] += 1
        row['last'] = when(e)

    totals = collections.Counter()
    for (module, _, _), row in seen.items():
        totals[module] += row['n']
    print('== errors by module ==')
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
        print('\n== shell warnings (non-suite frames: disposed / assertions / criticals / stage views) ==')
        for message, row in sorted(shell_warns.items(), key=lambda item: -item[1]['n'])[:top]:
            print(f'{row["n"]:6}x {message}')
            print(f'        {row["first"]:%m-%d %H:%M} .. {row["last"]:%m-%d %H:%M}')
            if full and '\n' in row['text']:
                print('\n'.join('        | ' + line for line in row['text'].split('\n')[:6]))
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
        cmdline = e.get('COREDUMP_CMDLINE', '')
        if '--headless' in cmdline:
            continue
        is_shell = comm == 'gnome-shell'
        is_helper = comm in ('gjs', 'gjs-console') and (SUITE in cmdline or OURS.search(cmdline))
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
