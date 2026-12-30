/* exported MenuGlass */
/**
 * The suite's glass on the menus of the desktop and its icons. This process
 * draws them, so only it can make them see-through; the blur behind them is
 * the Shell's (customizer module, subsystems/glass/desktopMenu.js). The theme's
 * menu colour stays, at the opacity set for these menus.
 */
'use strict';
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Gdk = imports.gi.Gdk;
const PrefsWindow = imports.prefswindow;

const SUITE = 'org.gnome.shell.extensions.alienware-suite';
const CUSTOMIZER = 'org.gnome.shell.extensions.gnome-customizer-manager';
const CUSTOMIZER_DIR = 'alienware-gnome-customizer-manager@hsx2coder';

/**
 * @param {Gtk.Widget} widget a widget without the desktop menus' class
 */
function themeColour(widget) {
    return widget.get_style_context().get_background_color(Gtk.StateFlags.NORMAL);
}

/**
 * @param {number} opacity of the theme's menu colour, 0..1
 */
function css(opacity) {
    const menu = new Gtk.Menu();
    const separator = new Gtk.SeparatorMenuItem();
    menu.append(separator);
    const back = themeColour(menu);
    const line = themeColour(separator);
    menu.destroy();
    // a theme that paints its menus with no colour keeps them as they are
    if (!back.alpha) {
        return '';
    }
    const [red, green, blue] = [back.red, back.green, back.blue].map(c => Math.round(c * 255));
    // the popup window around the menu has the theme's window colour
    let style = `window.desktopmenu {
        background-color: transparent;
        background-image: none;
    }
    menu.desktopmenu {
        background-color: rgba(${red}, ${green}, ${blue}, ${opacity * back.alpha});
        background-image: none;
    }`;
    // a separator of the menu's own colour would show as a solid stripe
    if (line.equal(back)) {
        style += ' menu.desktopmenu separator { background-color: transparent; }';
    }
    return style;
}

var MenuGlass = class {
    constructor(codePath) {
        const settings = (schema, ...dir) => PrefsWindow.get_schema(GLib.build_filenamev([codePath, ...dir]), schema);
        try {
            this._suite = settings(SUITE, '..', '..', '..');
            this._settings = settings(CUSTOMIZER, '..', '..', CUSTOMIZER_DIR);
        } catch (e) {
            print(`No glass on the desktop menus: ${e.message}`);
            return;
        }
        this._provider = new Gtk.CssProvider();
        // above the user's gtk.css: that one styles every menu
        Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), this._provider,
            Gtk.STYLE_PROVIDER_PRIORITY_USER + 1);
        this._suite.connect('changed::enable-gnome-customizer-manager', () => this._update());
        for (const key of ['glass-menus', 'glass-desktop-opacity']) {
            this._settings.connect(`changed::${key}`, () => this._update());
        }
        const gtk = Gtk.Settings.get_default();
        for (const property of ['gtk-theme-name', 'gtk-application-prefer-dark-theme']) {
            // after GTK has loaded the other theme
            gtk.connect(`notify::${property}`, () => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._update();
                return GLib.SOURCE_REMOVE;
            }));
        }
        this._update();
    }

    _update() {
        const on = this._suite.get_boolean('enable-gnome-customizer-manager') &&
            this._settings.get_boolean('glass-menus');
        this._provider.load_from_data(on ? css(this._settings.get_int('glass-desktop-opacity') / 100) : '');
    }
};
