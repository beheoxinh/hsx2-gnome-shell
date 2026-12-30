# @@HEADER@@
"""See-through right-click menus in Files, part of the suite's glass popups.

The menus get the theme's menu colour at the "Desktop menu opacity" and a
shadow that reaches MARGIN px on every side. The Shell puts its blur only
under popups of Files with exactly that margin (glass/desktopMenu.js), so a
tooltip, the rename popover or a header bar menu never gets one. Those menus
have an arrow, whose room the blur would fill. Settings and theme changes
apply at once."""
# @@COMMON@@
import re

gi.require_version('Gtk', '4.0')
gi.require_version('Gdk', '4.0')
gi.require_version('Adw', '1')
from gi.repository import Adw, Gdk, Gtk  # noqa: E402

MARGIN = 23  # FILES_MARGIN in glass/desktopMenu.js
# Not the menus of the header bar. An unparented popover does not match either:
# the theme's colour is read from one.
MENU = '*:not(menubutton):not(dropdown) > popover.menu'

# <suite>/modules/<desktop module>/schemas
_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_SCHEMA_DIR)))
_GCM = 'alienware-gnome-customizer-manager@hsx2coder'
SUITE_KEYS = ('enable-gnome-customizer-manager',)
GCM_KEYS = ('glass-menus', 'glass-desktop-opacity')


def _settings(directory, schema_id, keys):
    """Settings of a schema that has all of `keys`, or None.

    Reading a missing key aborts the process, and this file may be newer than
    the extension next to it."""
    try:
        source = Gio.SettingsSchemaSource.new_from_directory(
            directory, Gio.SettingsSchemaSource.get_default(), False)
        schema = source.lookup(schema_id, False)
        if schema is None or not all(schema.has_key(key) for key in keys):
            return None
        return Gio.Settings.new_full(schema, None, None)
    except GLib.Error:
        return None


class MenuGlass:
    def __init__(self, display, suite, gcm):
        self._display = display
        self._suite = suite
        self._gcm = gcm
        self._shell = Gio.Settings.new('org.gnome.shell')
        self._provider = Gtk.CssProvider()
        self._css = ''
        self._queued = 0
        Gtk.StyleContext.add_provider_for_display(
            display, self._provider, Gtk.STYLE_PROVIDER_PRIORITY_USER + 1)

        for source, keys in (
                (suite, SUITE_KEYS),
                (gcm, GCM_KEYS),
                (self._shell, ('enabled-extensions', 'disabled-extensions',
                               'disable-user-extensions'))):
            for key in keys:
                source.connect(f'changed::{key}', self._queue)
        look = Gtk.Settings.get_for_display(display)
        for name in ('gtk-theme-name', 'gtk-application-prefer-dark-theme'):
            look.connect(f'notify::{name}', self._queue)
        Adw.StyleManager.get_default().connect('notify::dark', self._queue)
        # at import time the theme is not loaded yet
        self._queue()

    def _queue(self, *_args):
        # several signals at once, and the theme reloads after its own
        if not self._queued:
            self._queued = GLib.idle_add(self._sync)

    def _wanted(self):
        uuid = os.path.basename(_ROOT)
        return (os.path.isdir(_ROOT)
                and not self._shell.get_boolean('disable-user-extensions')
                and uuid in self._shell.get_strv('enabled-extensions')
                and uuid not in self._shell.get_strv('disabled-extensions')
                and self._suite.get_boolean('enable-gnome-customizer-manager')
                and self._gcm.get_boolean('glass-menus'))

    def _sync(self):
        self._queued = 0
        css = ''
        if self._wanted():
            css = self._rules(self._gcm.get_int('glass-desktop-opacity') / 100)
        if css != self._css:
            self._css = css
            self._provider.load_from_string(css)
        return GLib.SOURCE_REMOVE

    def _rules(self, opacity):
        menu = Gtk.PopoverMenu()
        line = Gtk.Separator()
        menu.set_child(line)
        back = _background(menu.get_first_child())
        if back is None or back.alpha == 0:
            return ''
        css = (f'{MENU} > contents {{'
               f' background-color: rgba({round(back.red * 255)},'
               f' {round(back.green * 255)}, {round(back.blue * 255)},'
               f' {back.alpha * opacity:.3f});'
               f' background-image: none;'
               # a hairline and a soft shadow; the last, unseen one sets the margin
               f' box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15),'
               f' 0 0 0 1px alpha(currentColor, 0.12),'
               f' 0 0 0 {MARGIN}px transparent; }}\n')
        # a separator in the menu's own colour is meant to be unseen
        colour = _background(line)
        if colour is not None and colour.equal(back):
            css += f'{MENU} > contents separator {{ background-color: transparent; }}\n'
        return css


def _background(widget):
    """The colour the theme paints behind `widget`, or None."""
    if widget is None:
        return None
    snapshot = Gtk.Snapshot()
    snapshot.render_background(widget.get_style_context(), 0, 0, 8, 8)
    node = snapshot.to_node()
    if node is None:
        return None
    # the fill's own node: the background comes with the theme's box shadows,
    # which have colours too
    found = re.search(r'(?<![-\w])color \{[^{}]*?\bcolor:\s*([^;]+);',
                      node.serialize().get_data().decode())
    colour = Gdk.RGBA()
    return colour if found and colour.parse(found.group(1)) else None


def _start():
    display = Gdk.Display.get_default()
    suite = _settings(os.path.join(_ROOT, 'schemas'),
                      'org.gnome.shell.extensions.alienware-suite',
                      SUITE_KEYS)
    gcm = _settings(os.path.join(_ROOT, 'modules', _GCM, 'schemas'),
                    'org.gnome.shell.extensions.gnome-customizer-manager',
                    GCM_KEYS)
    if display is None or suite is None or gcm is None:
        return None
    return MenuGlass(display, suite, gcm)


_GLASS = _start()
