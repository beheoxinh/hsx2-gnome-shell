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

SUITE = 'alienware-hsx2coder-gnome@hsx2coder.github.com'
OURS = re.compile(r'alienware|hsx2', re.I)
BAD = re.compile(r'JS ERROR|CRITICAL|alienware-guard|already disposed|already deallocated|Traceback|SyntaxError', re.I)
SHELL_WARN = re.compile(
    r'already disposed|already deallocated|meta_window_is_focusable|'
    r'meta_window_set_stack_position|Can\'t update stage views',
    re.I,
)
FRAME = re.compile(re.escape(SUITE) + r'/([^\s:]+):(\d+)')
COREDUMP = 'MESSAGE_ID=fc2e22bc6ee647b6b90729ab34a250b1'


def journal(*args):
    proc = subprocess.Popen(['journalctl', '-o', 'json', '--no-pager', *args],
                            stdout=subprocess.PIPE, text=True)
    for line in proc.stdout:
        yield json.loads(line)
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
    for e in journal('--user', '--since', since):
        text = e.get('MESSAGE')
        if not isinstance(text, str) or '--headless' in e.get('_CMDLINE', ''):
            continue
        if '[alienware-suite][perf]' in text:
            perf.append(f'{when(e):%F %T} {text.split("[perf] ")[-1][:150]}')
            continue
        frame = FRAME.search(text)
        if not (frame or OURS.search(text)):
            if e.get('_COMM') == 'gnome-shell' and SHELL_WARN.search(text):
                first = text.split('\n')[0]
                wkey = re.sub(r'0x[0-9a-f]+|\d+', '#', first)[:120]
                wrow = shell_warns.setdefault(wkey, {'n': 0, 'first': when(e), 'text': text})
                wrow['n'] += 1
                wrow['last'] = when(e)
            continue
        if not (BAD.search(text) or int(e.get('PRIORITY', 6)) <= 3):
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
        print('\n== shell warnings (non-suite frames: disposed / assertions / stage views) ==')
        for message, row in sorted(shell_warns.items(), key=lambda item: -item[1]['n'])[:top]:
            print(f'{row["n"]:6}x {message}')
            print(f'        {row["first"]:%m-%d %H:%M} .. {row["last"]:%m-%d %H:%M}')
            if full and '\n' in row['text']:
                print('\n'.join('        | ' + line for line in row['text'].split('\n')[:6]))
    print('\n== login / unlock builds ==')
    print('\n'.join(perf[-8:]) or 'none')


def crashes(since):
    print('\n== gnome-shell crashes ==')
    found = False
    for e in journal('--since', since, COREDUMP):
        if e.get('COREDUMP_COMM') == 'gnome-shell' and '--headless' not in e.get('COREDUMP_CMDLINE', ''):
            found = True
            print(f'{when(e):%F %T} {e.get("COREDUMP_SIGNAL_NAME")} pid {e.get("COREDUMP_PID")}'
                  f'   (coredumpctl info {e.get("COREDUMP_PID")})')
    if not found:
        print('none')


def metrics():
    state = os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state')
    path = os.path.join(state, 'hsx2-suite', 'metrics.csv')
    sessions = collections.OrderedDict()
    for name in (path + '.1', path):
        if os.path.exists(name):
            with open(name, newline='') as f:
                for row in csv.DictReader(f):
                    sessions.setdefault(row['pid'], []).append(row)
    print('\n== shell process, per session (first -> last) ==')
    for pid, rows in list(sessions.items())[-6:]:
        def span(key):
            values = [float(r[key]) for r in rows if r.get(key)]
            return f'{values[0]:.0f}->{values[-1]:.0f} (max {max(values):.0f})' if values else '-'
        cpu = [float(r['cpu_pct']) for r in rows]
        print(f'pid {pid}  {rows[0]["time"]} .. {rows[-1]["time"]}  {len(rows)} samples\n'
              f'    rss MB {span("rss_mb")}   fds {span("fds")}   actors {span("actors")}'
              f'   cpu avg {sum(cpu) / len(cpu):.1f}% max {max(cpu):.1f}%')
    if not sessions:
        print(f'no samples yet in {path}')


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--since', default='-7 days')
    parser.add_argument('--top', type=int, default=20)
    parser.add_argument('--full', action='store_true', help='with stack traces')
    args = parser.parse_args()
    errors(args.since, args.top, args.full)
    crashes(args.since)
    metrics()


if __name__ == '__main__':
    main()
