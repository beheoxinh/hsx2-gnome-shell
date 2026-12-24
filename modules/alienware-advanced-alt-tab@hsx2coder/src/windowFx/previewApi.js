/**
 * How the settings window asks the shell to draw a preview. Plain data, shared
 * by preview.js (shell) and effectDialog.js (settings).
 *
 * Preview(title, area, component) draws over `area` of the caller's own window
 * with that title: x, y, width, height in logical px from the top left of its
 * surface. It returns false when there is no such window yet, or when
 * animations are off. The preview then follows the settings on its own and
 * goes away with the window. Asking again for the same one changes nothing.
 */

export const PREVIEW_BUS_NAME = 'org.gnome.Shell';
export const PREVIEW_PATH = '/io/github/hsx2coder/WindowsFx';
export const PREVIEW_IFACE = 'io.github.hsx2coder.WindowsFx';

export const PREVIEW_XML = `<node>
  <interface name="${PREVIEW_IFACE}">
    <method name="Preview">
      <arg type="s" direction="in" name="title"/>
      <arg type="(dddd)" direction="in" name="area"/>
      <arg type="s" direction="in" name="component"/>
      <arg type="b" direction="out" name="shown"/>
    </method>
  </interface>
</node>`;
