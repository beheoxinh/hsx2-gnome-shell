/**
 * Square corners without a square theme: a stylesheet for the shell
 * (square-shell.css), a marked block in the user's gtk.css for the inside of
 * GTK apps (logic.js; apps read it when they start), and the windows of every
 * app, filled in by the compositor (windows.js).
 *
 * Both stay over a lock: unloading a `*` sheet restyles every widget, and the
 * gtk.css block would be written twice for nothing.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {setSquareShell, setSquareWindows} from '../../../../lib/windowShape.js';
import {addBlock, stripBlock, BEGIN} from './logic.js';
import {SquareWindows} from './windows.js';

const KEY_SHELL = 'square-corners-shell';
const KEY_APPS = 'square-corners-apps';
const VERSIONS = ['gtk-3.0', 'gtk-4.0'];

export class SquareCornersSubsystem {
    #settings;
    #interface = null;
    #windows = null;
    #sheet;

    constructor(settings, modulePath) {
        this.#settings = settings;
        this.#sheet = Gio.File.new_for_path(
            GLib.build_filenamev([modulePath, 'square-shell.css']));
    }

    start() {
        this.#interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.#interface.connectObject('changed::gtk-theme', () => this.#syncApps(true), this);
        this.#settings.connectObject(
            `changed::${KEY_SHELL}`, () => this.#syncShell(),
            `changed::${KEY_APPS}`, () => {
                this.#syncApps(true);
                this.#syncWindows();
            },
            this);
        this.#syncShell();
        this.#syncApps(false);
        this.#syncWindows();
    }

    stop() {
        this.#windows?.disable();
        this.#windows = null;
        setSquareWindows(false);
        this.#interface?.disconnectObject(this);
        this.#settings?.disconnectObject(this);
        if (!Main.sessionMode.isLocked) {
            this.#loadShell(false);
            for (const version of VERSIONS)
                this.#writeApps(version, false);
        }
        this.#interface = null;
        this.#settings = null;
    }

    #syncWindows() {
        const on = this.#settings.get_boolean(KEY_APPS);
        if (on && !this.#windows) {
            this.#windows = new SquareWindows();
            this.#windows.enable();
        } else if (!on && this.#windows) {
            this.#windows.disable();
            this.#windows = null;
        }
        setSquareWindows(on);
    }

    #syncShell() {
        this.#loadShell(this.#settings.get_boolean(KEY_SHELL));
    }

    #loadShell(on) {
        setSquareShell(on);
        // GNOME carries extension stylesheets over to a newly loaded theme
        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        const loaded = theme.get_custom_stylesheets().find(f => f.equal(this.#sheet));
        if (on && !loaded)
            theme.load_stylesheet(this.#sheet);
        else if (!on && loaded)
            theme.unload_stylesheet(loaded);
    }

    // `rebuild`: a changed key or theme. At start a block that is there is
    // kept; a reinstalled theme overwrites gtk.css and so loses it
    #syncApps(rebuild) {
        const on = this.#settings.get_boolean(KEY_APPS);
        for (const version of VERSIONS)
            this.#writeApps(version, on, rebuild);
    }

    #read(path) {
        try {
            const [, bytes] = GLib.file_get_contents(path);
            return new TextDecoder().decode(bytes);
        } catch {
            return '';
        }
    }

    #themeCss(version) {
        const name = this.#interface.get_string('gtk-theme');
        const dirs = [
            `${GLib.get_home_dir()}/.themes`,
            `${GLib.get_user_data_dir()}/themes`,
            ...GLib.get_system_data_dirs().map(d => `${d}/themes`),
        ];
        return dirs.map(d => this.#read(`${d}/${name}/${version}/gtk.css`)).find(css => css) ?? '';
    }

    #writeApps(version, on, rebuild = true) {
        const dir = `${GLib.get_user_config_dir()}/${version}`;
        const path = `${dir}/gtk.css`;
        try {
            const exists = GLib.file_test(path, GLib.FileTest.EXISTS);
            // a linked gtk.css belongs to whoever made the link
            if (GLib.file_test(path, GLib.FileTest.IS_SYMLINK)) {
                if (on)
                    console.warn(`[GCM] square corners: ${path} is a symlink, left alone`);
                return;
            }
            const css = exists ? this.#read(path) : '';
            const has = css.includes(BEGIN);
            if (on ? has && !rebuild : !has)
                return;
            const next = on ? addBlock(css, this.#themeCss(version)) : stripBlock(css);
            if (next === css)
                return;
            if (!next.trim()) {
                GLib.unlink(path);
                return;
            }
            GLib.mkdir_with_parents(dir, 0o755);
            // writes beside and renames: a hard-linked copy keeps its content
            GLib.file_set_contents(path, next);
        } catch (e) {
            logError(e, `[GCM] square corners: ${path}`);
        }
    }
}
