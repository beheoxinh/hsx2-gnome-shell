#!/usr/bin/env python3
"""End-to-end cases, run by test.sh on a private bus under Xvfb.

Each case calls the real xdg-desktop-portal frontend, drives the picker window
with xdotool and checks the Response signal.
"""
import os
import subprocess
import sys

from gi.repository import Gio, GLib

FILES = os.environ['PICKER_FILES']
SHOTS = os.environ['PICKER_SHOTS']
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
responses = {}
failures = []


def on_response(_bus, _sender, path, _iface, _signal, params):
    responses[path.rsplit('/', 1)[1]] = params.unpack()


bus.signal_subscribe(None, 'org.freedesktop.portal.Request', 'Response', None, None,
                     Gio.DBusSignalFlags.NONE, on_response)


def pump(seconds, until=lambda: False):
    end = GLib.get_monotonic_time() + int(seconds * 1e6)
    while GLib.get_monotonic_time() < end and not until():
        GLib.MainContext.default().iteration(False)
        GLib.usleep(10000)


def windows(title):
    run = subprocess.run(['xdotool', 'search', '--onlyvisible', '--name', f'^{title}$'],
                         capture_output=True, text=True)
    return run.stdout.split()


def xdo(*args):
    subprocess.run(['xdotool', *args], check=True)
    pump(0.6)


def open_request(method, token, options):
    options['handle_token'] = GLib.Variant('s', token)
    handle = bus.call_sync(
        'org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop',
        'org.freedesktop.portal.FileChooser', method,
        GLib.Variant('(ssa{sv})', ('', token, options)),
        None, Gio.DBusCallFlags.NONE, 20000, None).unpack()[0]
    pump(8, lambda: windows(token))
    found = windows(token)
    if not found:
        check(token, False, 'no window appeared')
        return handle
    pump(1.0)
    xdo('windowfocus', found[0])
    return handle


def check(name, ok, detail=''):
    print(f"{'PASS' if ok else 'FAIL'} {name} {detail}")
    if not ok:
        failures.append(name)


def expect(token, code, uris=None):
    pump(5, lambda: token in responses)
    got = responses.get(token)
    ok = got is not None and got[0] == code and (uris is None or got[1].get('uris') == uris)
    if not ok:
        subprocess.run(['import', '-window', 'root', f'{SHOTS}/fail-{token}.png'], check=False)
    check(token, ok, f'response={got}')


def path_bytes(path):
    return GLib.Variant('ay', path.encode() + b'\0')


def uri(name):
    return GLib.filename_to_uri(f'{FILES}/{name}', None)


folder = {'current_folder': path_bytes(FILES)}

# Click the only row. The path entry is not driven here: GTK's asynchronous
# completion garbles synthetic typing.
open_request('OpenFile', 'open_clicked_file', dict(folder))
if windows('open_clicked_file'):
    subprocess.run(['import', '-window', 'root', f'{SHOTS}/open.png'], check=True)
    xdo('mousemove', '194', '140', 'click', '1')
    xdo('key', 'alt+o')
    expect('open_clicked_file', 0, [uri('a.txt')])

open_request('OpenFile', 'open_escape', dict(folder))
xdo('key', 'Escape')
expect('open_escape', 1)

open_request('SaveFile', 'save_new', {**folder, 'current_name': GLib.Variant('s', 'new.txt')})
xdo('key', 'Return')
expect('save_new', 0, [uri('new.txt')])

open_request('SaveFile', 'save_existing', {**folder, 'current_name': GLib.Variant('s', 'a.txt')})
xdo('key', 'Return')
subprocess.run(['import', '-window', 'root', f'{SHOTS}/overwrite.png'], check=True)
xdo('key', 'Return')  # the default button of the question is Cancel
check('overwrite_asks_first', 'save_existing' not in responses)
xdo('key', 'Escape')
expect('save_existing', 1)

open_request('OpenFile', 'open_directory', {**folder, 'directory': GLib.Variant('b', True),
                                            'accept_label': GLib.Variant('s', '_Pick')})
xdo('key', 'alt+p')
expect('open_directory', 0, [GLib.filename_to_uri(FILES, None)])

open_request('SaveFiles', 'save_many', {**folder, 'accept_label': GLib.Variant('s', '_Pick'),
                                        'files': GLib.Variant('aay', [b'x.bin\0', b'y.bin\0'])})
xdo('key', 'alt+p')
expect('save_many', 0, [uri('x.bin'), uri('y.bin')])

handle = open_request('OpenFile', 'caller_closes', dict(folder))
bus.call_sync('org.freedesktop.portal.Desktop', handle, 'org.freedesktop.portal.Request',
              'Close', None, None, Gio.DBusCallFlags.NONE, 5000, None)
pump(3, lambda: not windows('caller_closes'))
check('caller_closes', not windows('caller_closes'))

print('FAILED:' if failures else 'ALL PASS', ' '.join(failures))
sys.exit(1 if failures else 0)
