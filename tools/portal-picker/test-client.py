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

# Click the only item (default view is grid with thumbnails) and verify portal WM_CLASS
# and that the window paints an opaque background (never transparent over desktop).
open_request('OpenFile', 'open_clicked_file', dict(folder))
found_open = windows('open_clicked_file')
if found_open:
    props = subprocess.run(['xprop', '-id', found_open[0], 'WM_CLASS', '_GTK_APPLICATION_ID'],
                           capture_output=True, text=True).stdout.strip()
    check('wm_class_is_portal_id',
          'WM_CLASS(STRING) = "org.freedesktop.impl.portal.desktop.hsx2"' in props
          and '_GTK_APPLICATION_ID(UTF8_STRING) = "org.freedesktop.impl.portal.desktop.hsx2"' in props,
          props)
    subprocess.run(['import', '-window', 'root', f'{SHOTS}/open.png'], check=True)
    bg_hex = subprocess.run(
        ['magick', f'{SHOTS}/open.png', '-format', '%[hex:p{600,300}]', 'info:'],
        capture_output=True, text=True, check=True,
    ).stdout.strip().upper()
    check('window_background_opaque', not bg_hex.startswith('000000') and not bg_hex.startswith('FF00FF'),
          f'pixel(600,300)=#{bg_hex}')
    xdo('mousemove', '280', '180', 'click', '1')
    xdo('key', 'alt+o')
    expect('open_clicked_file', 0, [uri('a.txt')])

open_request('OpenFile', 'open_escape', dict(folder))
xdo('key', 'Escape')
expect('open_escape', 1)

open_request('SaveFile', 'save_new', {**folder, 'current_name': GLib.Variant('s', 'new.txt')})
subprocess.run(['import', '-window', 'root', f'{SHOTS}/save.png'], check=True)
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

# Everything below works in a folder with a subfolder, hidden file and picture.
RICH = f'{FILES}/../rich'
os.makedirs(f'{RICH}/sub', exist_ok=True)
for name, text in [('b.txt', 'first line\nsecond line\n'), ('c.md', '# title\n'),
                   ('.hidden', 'x'), ('sub/deep-note.txt', 'deep\n')]:
    with open(f'{RICH}/{name}', 'w') as out:
        out.write(text)
subprocess.run(['magick', '-size', '320x200', 'gradient:red-blue', f'{RICH}/pic.png'], check=True)
RICH = os.path.realpath(RICH)
rich = {'current_folder': path_bytes(RICH)}


def rich_uri(name):
    return GLib.filename_to_uri(f'{RICH}/{name}', None)


def shot(name):
    pump(0.8)
    subprocess.run(['import', '-window', 'root', f'{SHOTS}/{name}.png'], check=True)


def typed(text):
    xdo('type', '--delay', '30', text)


open_request('OpenFile', 'typed_path', dict(folder))
xdo('key', 'ctrl+l')
xdo('key', 'ctrl+a')
typed(f'{RICH}/b.txt')
xdo('key', 'Return')
expect('typed_path', 0, [rich_uri('b.txt')])

open_request('OpenFile', 'tab_completes', dict(rich))
xdo('key', 'ctrl+l')
typed('su')
xdo('key', 'Tab')
typed('dee')
xdo('key', 'Tab')
shot('completed')
xdo('key', 'Return')
expect('tab_completes', 0, [rich_uri('sub/deep-note.txt')])

open_request('OpenFile', 'type_to_search', dict(rich))
typed('pic')
pump(0.6)
shot('search')
xdo('key', 'Return')
expect('type_to_search', 0, [rich_uri('pic.png')])

open_request('OpenFile', 'search_subfolders', dict(rich))
xdo('key', 'ctrl+f')
typed('deep')
shot('search-empty')
xdo('key', 'Tab')
xdo('key', 'space')
pump(1.0)
shot('search-deep')
xdo('key', 'shift+Tab')
xdo('key', 'Return')
expect('search_subfolders', 0, [rich_uri('sub/deep-note.txt')])

open_request('OpenFile', 'multi_select', {**rich, 'multiple': GLib.Variant('b', True)})
xdo('key', 'ctrl+a')
shot('multi')
xdo('key', 'alt+o')
got = responses.get('multi_select') or (None, {})
pump(5, lambda: 'multi_select' in responses)
got = responses.get('multi_select') or (None, {})
check('multi_select', got[0] == 0 and sorted(got[1]['uris']) ==
      sorted(rich_uri(n) for n in ('b.txt', 'c.md', 'pic.png')), f'response={got}')

FILTERS = GLib.Variant('a(sa(us))', [('Images', [(0, '*.png')]), ('Text', [(0, '*.txt')])])
CHOICES = GLib.Variant('a(ssa(ss)s)', [
    ('enc', 'Encoding', [('utf8', 'UTF-8'), ('latin', 'Latin')], 'latin'),
    ('ro', 'Read only', [], 'true')])
open_request('OpenFile', 'filters_choices', {**rich, 'filters': FILTERS, 'choices': CHOICES})
typed('pic')
pump(0.6)
shot('filters')
xdo('key', 'Return')
pump(5, lambda: 'filters_choices' in responses)
got = responses.get('filters_choices') or (None, {})
check('filters_choices', got[0] == 0 and got[1].get('uris') == [rich_uri('pic.png')]
      and got[1].get('choices') == [('enc', 'latin'), ('ro', 'true')]
      and got[1].get('current_filter', ('',))[0] == 'Images', f'response={got}')

open_request('SaveFile', 'save_typed_name', dict(rich))
typed('mine.txt')
xdo('key', 'Return')
expect('save_typed_name', 0, [rich_uri('mine.txt')])

open_request('OpenFile', 'new_folder', {**rich, 'directory': GLib.Variant('b', True),
                                        'accept_label': GLib.Variant('s', '_Pick')})
xdo('key', 'ctrl+shift+n')
shot('new-folder')
typed('made here')
xdo('key', 'Return')
pump(1.0)
xdo('key', 'alt+p')
expect('new_folder', 0, [rich_uri('made here')])

open_request('OpenFile', 'mouse_back', {**rich, 'directory': GLib.Variant('b', True),
                                        'accept_label': GLib.Variant('s', '_Pick')})
xdo('key', 'alt+Up')
pump(1.0)
xdo('mousemove', '500', '400', 'click', '8')
pump(1.0)
xdo('key', 'alt+p')
expect('mouse_back', 0, [GLib.filename_to_uri(RICH, None)])

# Row order in RICH (list view): folders (made here, sub), then b.txt, c.md, pic.png.
ROW = {'b.txt': 268, 'pic.png': 340}
open_request('OpenFile', 'views', dict(rich))
xdo('key', 'ctrl+1')
pump(0.6)
xdo('mousemove', '320', str(ROW['pic.png']), 'click', '1')
shot('preview-image')
xdo('mousemove', '320', str(ROW['b.txt']), 'click', '1')
shot('preview-text')
xdo('key', 'ctrl+h')
shot('hidden')
xdo('key', 'ctrl+h')
xdo('key', 'ctrl+2')
shot('grid')
xdo('mousemove', '1002', '110', 'click', '1')
pump(0.8)
shot('hamburger')
xdo('key', 'Escape')
check('escape_closes_hamburger_only', bool(windows('views')) and 'views' not in responses)
xdo('key', 'ctrl+1')
xdo('mousemove', '320', str(ROW['b.txt']), 'click', '3')
shot('menu')
xdo('key', 'Escape')
check('escape_closes_menu_only', bool(windows('views')) and 'views' not in responses)
xdo('mousemove', '320', str(ROW['b.txt']), 'click', '1')
xdo('key', '68')
shot('rename')
typed('renamed')
xdo('key', 'Return')
pump(1.0)
check('rename', os.path.exists(f'{RICH}/renamed.txt') and not os.path.exists(f'{RICH}/b.txt'))
xdo('mousemove', '320', '304', 'click', '1')
xdo('key', 'Delete')
pump(1.5)
shot('trashed')
check('trash', not os.path.exists(f'{RICH}/pic.png'))
xdo('key', 'alt+Up')
pump(1.0)
shot('parent')
xdo('key', 'alt+Left')
pump(1.0)
xdo('key', 'Escape')
expect('views', 1)

# The preferences of the settings page, read by the picker for each dialog.
KEYFILE = f"{os.environ['XDG_CONFIG_HOME']}/glib-2.0/settings/keyfile"


def prefer(**values):
    os.makedirs(os.path.dirname(KEYFILE), exist_ok=True)
    lines = [f"{key.replace('_', '-')}={value}" for key, value in values.items()]
    with open(KEYFILE, 'w') as out:
        out.write('\n'.join(['[org/gnome/shell/extensions/custom-picker]', *lines, '']))
    pump(1.0)


def stored():
    with open(KEYFILE) as keyfile:
        return keyfile.read()


prefer(start_in="'fixed'", start_folder=f"'{RICH}'")
open_request('OpenFile', 'pref_start_folder', {})
typed('c.md')
xdo('key', 'Return')
expect('pref_start_folder', 0, [rich_uri('c.md')])

prefer(view="'grid'", grid_icon_size='96', folders_first='false')
open_request('OpenFile', 'pref_view', dict(rich))
shot('pref-grid')
xdo('key', 'ctrl+1')
xdo('key', 'Escape')
expect('pref_view', 1)
pump(1.0)
check('view_change_is_remembered', "\nview='list'" in stored(), stored())

prefer(remember_view='false', view="'list'", columns="['modified']")
open_request('OpenFile', 'pref_forget', dict(rich))
shot('pref-columns')
xdo('key', 'ctrl+2')
xdo('key', 'Escape')
expect('pref_forget', 1)
pump(1.0)
check('view_change_is_not_remembered', "\nview='list'" in stored(), stored())

# The bookmarks of Files are listed read-only; Ctrl+D does not modify them.
BOOKMARKS = f"{os.environ['XDG_CONFIG_HOME']}/gtk-3.0/bookmarks"
os.makedirs(os.path.dirname(BOOKMARKS), exist_ok=True)
listed = f'{GLib.filename_to_uri(RICH, None)} My Work\n'
with open(BOOKMARKS, 'w') as out:
    out.write(listed)


def bookmarks():
    with open(BOOKMARKS) as saved:
        return saved.read()


prefer()
open_request('OpenFile', 'bookmarked_folder', dict(rich))
shot('bookmarks')
xdo('key', 'ctrl+d')
check('bookmarks_read_only_existing', bookmarks() == listed, repr(bookmarks()))
xdo('key', 'Escape')
expect('bookmarked_folder', 1)
open_request('OpenFile', 'readonly_bookmark', {'current_folder': path_bytes(f'{RICH}/sub')})
xdo('key', 'ctrl+d')
check('bookmarks_read_only_new', bookmarks() == listed, repr(bookmarks()))
xdo('key', 'Escape')
expect('readonly_bookmark', 1)

# Open in Terminal launches the terminal at the current folder with clean env.
TERM_LOG = os.environ['PICKER_TERM_LOG']
if os.path.exists(TERM_LOG):
    os.unlink(TERM_LOG)
open_request('OpenFile', 'open_terminal', dict(rich))
xdo('key', 'ctrl+shift+t')
pump(2.0, lambda: os.path.exists(TERM_LOG))
term_out = open(TERM_LOG).read().strip() if os.path.exists(TERM_LOG) else ''
check('open_terminal', term_out == f'cwd={RICH}|args=--dir={RICH}|adw=|gdk=|gtk=', repr(term_out))
xdo('key', 'Escape')
expect('open_terminal', 1)

# Drag-and-drop from another window navigates to a dropped folder or selects a dropped file.
DRAG_HELPER = f'{FILES}/../drag-source.mjs'
with open(DRAG_HELPER, 'w') as out:
    out.write("""import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

Gtk.init();
const uri = System.programArgs[0];
const win = new Gtk.Window({title: 'hsx2_drag_source', default_width: 180, default_height: 180, decorated: false});
const label = new Gtk.Label({label: 'DRAG', hexpand: true, vexpand: true});
const drag = new Gtk.DragSource({actions: Gdk.DragAction.COPY});
drag.connect('prepare', () => Gdk.ContentProvider.new_for_bytes(
    'text/uri-list', new TextEncoder().encode(`${uri}\\r\\n`)));
label.add_controller(drag);
win.set_child(label);
win.present();
new GLib.MainLoop(null, false).run();
""")


def drag_uri_to_picker(uri_text):
    proc = subprocess.Popen(['gjs', '-m', DRAG_HELPER, uri_text])
    try:
        pump(5.0, lambda: windows('hsx2_drag_source'))
        src_wins = windows('hsx2_drag_source')
        assert src_wins, 'drag helper window did not appear'
        subprocess.run(['xdotool', 'windowmove', src_wins[0], '1080', '200'], check=True)
        pump(0.5)
        subprocess.run(['xdotool',
                        'mousemove', '1150', '290', 'mousedown', '1', 'sleep', '0.15',
                        'mousemove', '1110', '290', 'sleep', '0.15',
                        'mousemove', '700', '290', 'sleep', '0.15',
                        'mousemove', '500', '290', 'sleep', '0.15', 'mouseup', '1'],
                       check=True)
        pump(1.2)
    finally:
        proc.terminate()
        proc.wait(timeout=5)


open_request('OpenFile', 'drop_folder', {**folder, 'directory': GLib.Variant('b', True),
                                         'accept_label': GLib.Variant('s', '_Pick')})
drag_uri_to_picker(rich_uri('sub'))
shot('drop-folder')
xdo('key', 'alt+p')
expect('drop_folder', 0, [rich_uri('sub')])

open_request('OpenFile', 'drop_file', dict(folder))
drag_uri_to_picker(rich_uri('sub/deep-note.txt'))
shot('drop-file')
xdo('key', 'alt+o')
expect('drop_file', 0, [rich_uri('sub/deep-note.txt')])

# Folder mode keeps files visible (dimmed) for reference without accepting them as folders.
open_request('OpenFile', 'folder_shows_files', {'current_folder': path_bytes(f'{RICH}/sub'),
                                                'directory': GLib.Variant('b', True),
                                                'accept_label': GLib.Variant('s', '_Pick')})
xdo('mousemove', '280', '180', 'click', '1')  # click dimmed deep-note.txt to preview it
shot('folder-with-files')
xdo('key', 'alt+p')
expect('folder_shows_files', 0, [rich_uri('sub')])

# Ctrl+Shift+C copies a file path and Ctrl+V jumps straight to it from another folder.
open_request('OpenFile', 'paste_path', {'current_folder': path_bytes(f'{RICH}/sub')})
xdo('mousemove', '280', '180', 'click', '1')
xdo('key', 'ctrl+shift+c')
pump(0.4)
xdo('key', 'alt+Up')
pump(0.6)
xdo('key', 'ctrl+v')
pump(0.8)
xdo('key', 'alt+o')
expect('paste_path', 0, [rich_uri('sub/deep-note.txt')])

# Grid thumbnail zoom (Ctrl++, Ctrl+Scroll, Ctrl+0, Ctrl+-) walks Nautilus zoom levels and persists.
prefer(view="'grid'", grid_icon_size='96')
open_request('OpenFile', 'grid_zoom', dict(rich))
xdo('key', 'ctrl+plus')  # 96 -> 128
xdo('mousemove', '400', '300', 'keydown', 'Control_L', 'click', '4', 'keyup', 'Control_L')  # 128 -> 160
shot('grid-zoomed')
xdo('key', 'ctrl+0')  # reset -> 96
xdo('key', 'ctrl+minus')  # 96 -> 80
xdo('key', 'Escape')
expect('grid_zoom', 1)
pump(1.0)
check('grid_zoom_persisted', '\ngrid-icon-size=80' in stored(), stored())

print('FAILED:' if failures else 'ALL PASS', ' '.join(failures))
sys.exit(1 if failures else 0)
