/**
 * The effect preview of the settings window. GTK can not run these effects
 * (they are Clutter meshes and shaders), so the shell draws a small desktop
 * right on top of the settings window, as a child of its window actor: it
 * moves, stacks and closes with that window and takes no input.
 *
 * Nothing exists here but one D-Bus object until a preview is asked for.
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {REST, chosenClose, chosenEffect} from './catalog.js';
import {GlowFrame, GlowTextures} from './glowFrame.js';
import {LEAVE_CAP, Play} from './gridFx.js';
import {startMove} from './moveEffects.js';
import {behind, enter, leave, resize} from './player.js';
import {PREVIEW_PATH, PREVIEW_XML} from './previewApi.js';
import {LEAVE_CAP as SCREEN_LEAVE_CAP} from './screenFx.js';

/** the desktop is drawn at this scale, so px sizes look as they do for real */
const SCALE = 0.5;
const PANEL_HEIGHT = 48;
const ICON_SIZE = 32;

const WALLPAPER = 'background-gradient-direction: vertical; background-gradient-start: #1b3a6b; background-gradient-end: #0c1a33; border-radius: 12px;';
const PANEL = 'background-color: rgba(0, 0, 0, 0.55); border-radius: 0 0 24px 24px;';
const ICONS = ['#f6d32d', '#ff7800', '#33d17a'];
const WINDOW_RADIUS = 14;
const WINDOW = 'background-color: #fafafa; border-radius: 14px; border: 1px solid rgba(0, 0, 0, 0.25);';
const HERO = 'background-gradient-direction: horizontal; background-gradient-start: #3584e4; background-gradient-end: #9141ac; color: #ffffff; font-size: 30px; font-weight: bold;';
const TEXT = 'color: #3d3846; font-size: 20px; padding: 18px 28px;';
const LOREM = 'The quick brown fox jumps over the lazy dog.\n'.repeat(5).trim();
// the Show Apps screen
const APP_COLORS = [
    '#3584e4', '#33d17a', '#f6d32d', '#ff7800', '#e01b24', '#9141ac', '#865e3c', '#62a0ea', '#57e389',
    '#f8e45c', '#ffa348', '#ed333b', '#c061cb', '#b5835a', '#99c1f1', '#8ff0a4', '#f9f06b', '#ffbe6f',
];
const APP_COLUMNS = 6;
const APP_ROWS = 3;
const APP_ICON = 76;
const SEARCH = 'background-color: rgba(255, 255, 255, 0.16); border-radius: 22px;';
const APP_LABEL = 'color: #ffffff; font-size: 17px;';
const APPS_SCREEN = 'background-gradient-direction: vertical; background-gradient-start: #26263a; background-gradient-end: #14141f; border-radius: 24px;';

function place(actor, {x, y, width, height}) {
    actor.set_position(x, y);
    actor.set_size(width, height);
}

/** the components that show the Show Apps screen: they have its button on the panel */
const WITH_BUTTON = ['apps', 'appsScreen'];

/** something that looks like a window, with edges and text to follow */
function sampleWindow(rect) {
    const window = new St.Widget({
        style: WINDOW,
        layout_manager: new Clutter.BoxLayout({orientation: Clutter.Orientation.VERTICAL}),
    });
    window.add_child(new St.Widget({height: 42, x_expand: true}));
    window.add_child(new St.Bin({
        style: HERO, x_expand: true, y_expand: true,
        child: new St.Label({
            text: 'Window', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        }),
    }));
    window.add_child(new St.Label({text: LOREM, style: TEXT, x_expand: true}));
    place(window, rect);
    return window;
}

/**
 * The Show Apps screen: a grid of icons in a box that has the size of the grid.
 * @returns {{box: St.Widget, items: St.Widget[], cols: number}}
 */
function sampleGrid({x, y, width, height}) {
    const box = new St.Widget({x, y, width, height});
    const [cellW, cellH] = [width / APP_COLUMNS, height / APP_ROWS];
    const items = APP_COLORS.slice(0, APP_COLUMNS * APP_ROWS).map((color, i) => {
        const item = new St.BoxLayout({vertical: true, width: Math.round(cellW), height: Math.round(cellH)});
        item.set_position(Math.round((i % APP_COLUMNS) * cellW), Math.round(Math.floor(i / APP_COLUMNS) * cellH));
        const icon = new St.Widget({
            width: APP_ICON, height: APP_ICON, x_align: Clutter.ActorAlign.CENTER, y_expand: false,
            style: `background-color: ${color}; border-radius: 20px;`,
        });
        item.add_child(new St.Widget({height: Math.round((cellH - APP_ICON - 26) / 2)}));
        item.add_child(icon);
        item.add_child(new St.Label({text: `App ${i + 1}`, style: APP_LABEL, x_align: Clutter.ActorAlign.CENTER}));
        box.add_child(item);
        return item;
    });
    return {box, items, cols: APP_COLUMNS};
}

class Stage {
    /**
     * @param {Gio.Settings} settings - Windows FX settings
     * @param {Meta.WindowActor} parent - window actor to draw on
     * @param {number[]} area - x, y, width, height inside it
     * @param {string} component - whose effect to play, key of CYCLES
     */
    constructor(settings, parent, [x, y, width, height], component) {
        this._settings = settings;
        this._component = component;
        /** screen pixels per px of the desktop */
        this._scale = SCALE * global.display.get_monitor_scale(parent.metaWindow.get_monitor());
        this._timeoutId = 0;
        // the effect of a dragged window
        this._move = null;
        // grows with every halt: what waits for an older number never goes on
        this._run = 0;
        // the Show Apps screen that is shown, and the play on it
        this._grid = null;
        this._play = null;

        this.root = new St.Widget({x, y, width, height, style: WALLPAPER, clip_to_allocation: true});
        this._desktop = new Clutter.Actor({scale_x: SCALE, scale_y: SCALE});
        this.root.add_child(this._desktop);

        const [w, h] = [width / SCALE, height / SCALE];
        this._monitor = {x: 0, y: 0, width: w, height: h};
        this._button = null;
        // the desktop behind the Show Apps screen, and that screen
        this._behind = null;
        this._screen = null;
        this._maximized = {x: 0, y: 0, width: w, height: h - PANEL_HEIGHT};
        this._normal = {
            x: Math.round(w * 0.19), y: Math.round(h * 0.12),
            width: Math.round(w * 0.62), height: Math.round(h * 0.66),
        };
        this._appGrid = {
            x: Math.round(w * 0.1), y: Math.round(h * 0.15),
            width: Math.round(w * 0.8), height: Math.round(h * 0.7 - PANEL_HEIGHT * 0.6),
        };
        const panel = this._addPanel(w, h);
        this._windows = new Clutter.Actor();
        this._desktop.add_child(this._windows);
        // the Show Apps screen is below the panel, as for real
        if (component === 'appsScreen')
            this._desktop.set_child_below_sibling(this._windows, panel);

        // plays only while it can be seen: not when the settings window is
        // minimized or on another workspace
        this.root.connect('notify::mapped', () => this._sync());
        this.root.connect('destroy', () => this._halt());
        settings.connectObject('changed', () => this._sync(), this.root);
        // nor when it is left open behind other windows
        this._watched = parent.metaWindow;
        this._resting = false;
        this._watched.connectObject('notify::appears-focused', () => {
            if (this._resting && this._watched.appears_focused)
                this._sync();
        }, this.root);
        parent.add_child(this.root);
    }

    _addPanel(width, height) {
        const y = height - PANEL_HEIGHT;
        const panel = new St.Widget({x: 0, y, width, height: PANEL_HEIGHT, style: PANEL});
        if (WITH_BUTTON.includes(this._component)) {
            // the button of the screen, at the end of the panel where it is in GNOME
            const button = new St.Icon({
                icon_name: 'view-app-grid-symbolic', icon_size: ICON_SIZE,
                style: 'color: #ffffff;',
            });
            button.set_position(24, (PANEL_HEIGHT - ICON_SIZE) / 2);
            panel.add_child(button);
            this._button = {x: 24, y: y + (PANEL_HEIGHT - ICON_SIZE) / 2, width: ICON_SIZE, height: ICON_SIZE};
            if (this._component === 'apps')
                this._desktop.add_child(this._searchField());
        }
        const step = ICON_SIZE + 20;
        const left = (width - step * ICONS.length + 20) / 2;
        const icons = ICONS.map((color, i) => ({
            x: left + i * step, y: (PANEL_HEIGHT - ICON_SIZE) / 2, width: ICON_SIZE, height: ICON_SIZE, color,
        }));
        for (const {color, ...rect} of icons) {
            const icon = new St.Widget({style: `background-color: ${color}; border-radius: 8px;`});
            place(icon, rect);
            panel.add_child(icon);
        }
        this._desktop.add_child(panel);
        // the lamp goes to the last one, so that its bend shows
        const {x, y: iconY} = icons.at(-1);
        this._icon = this._button ?? {x, y: y + iconY, width: ICON_SIZE, height: ICON_SIZE};
        return panel;
    }

    /** the field above the grid of the Show Apps screen */
    _searchField() {
        const {width, height} = this._monitor;
        const search = new St.Widget({style: SEARCH});
        place(search, {x: width * 0.32, y: height * 0.045, width: width * 0.36, height: 44});
        return search;
    }

    /** play from the start, over and over while the settings window has the focus */
    _sync() {
        this._halt();
        this._resting = false;
        if (this.root.mapped)
            this._loop().catch(e => logError(e, '[windows-fx] preview'));
    }

    async _loop() {
        const run = this._run;
        // at least one round: the change may come from another window, a color
        // chooser for one
        do {
            this._newWindow();
            // eslint-disable-next-line no-await-in-loop
            await CYCLES[this._component](this);
        } while (run === this._run && this._watched.appears_focused);
        if (run !== this._run)
            return;
        this._newWindow();
        this._resting = true;
    }

    /** end the running loop, wherever it is */
    _halt() {
        this._run++;
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._removeWindows();
    }

    /**
     * Wait for `start(done)` to call done(). After a halt this never
     * resolves, so no step of an old round can touch the new one.
     */
    _until(start) {
        const run = this._run;
        return new Promise(resolve => {
            start(() => {
                if (run === this._run)
                    resolve();
            });
        });
    }

    _removeWindows() {
        this._move?.remove();
        this._move = null;
        this._play?.reset();
        this._play = null;
        this._grid = null;
        // the end of an effect may touch both windows it runs on
        const windows = this._windows.get_children();
        windows.forEach(actor => actor.remove_all_transitions());
        windows.forEach(actor => actor.destroy());
        this._window = this._behind = this._screen = null;
    }

    /** a fresh one each time: nothing can be left over from the last effect */
    _newWindow() {
        this._removeWindows();
        if (this._component === 'appsScreen') {
            this._newScreen();
            return;
        }
        if (this._component === 'apps') {
            this._grid = sampleGrid(this._appGrid);
            this._window = this._grid.box;
        } else {
            this._window = sampleWindow(this._normal);
        }
        this._windows.add_child(this._window);
    }

    /** the desktop with a window, and the Show Apps screen above it */
    _newScreen() {
        const {width, height} = this._monitor;
        this._behind = new Clutter.Actor({width, height});
        this._behind.add_child(new St.Widget({width, height, style: WALLPAPER}));
        this._behind.add_child(sampleWindow(this._normal));
        this._screen = new St.Widget({width, height, style: APPS_SCREEN});
        this._screen.add_child(this._searchField());
        this._screen.add_child(sampleGrid(this._appGrid).box);
        this._screen.hide();
        this._windows.add_child(this._behind);
        this._windows.add_child(this._screen);
    }

    wait(ms) {
        return this._until(done => {
            this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._timeoutId = 0;
                done();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    async appear(name) {
        this._window.opacity = 0;
        await this.wait(300);
        await this._playOn(enter, name);
        await this.wait(1000);
    }

    async vanish(name) {
        await this.wait(700);
        await this._playOn(leave, name);
        this._window.hide();
        await this.wait(500);
    }

    _playOn(effect, name) {
        return this._until(onDone => {
            const pick = chosenEffect(this._settings, name);
            // an id written by hand that does not exist: nothing to show
            if (!pick) {
                onDone();
                return;
            }
            effect(this._window, pick, {
                settings: this._settings,
                lampTarget: () => [this._icon, this._monitor],
                onDone,
            });
        });
    }

    /** the Show Apps screen opens, stays, and goes away as GNOME has it do */
    async apps() {
        const {box} = this._grid;
        box.hide();
        await this.wait(300);
        await this._playGrid(false);
        await this.wait(1100);
        if (this._settings.get_boolean('fx-apps-close')) {
            await this._playGrid(true);
            box.hide();
        } else {
            box.hide();
        }
        await this.wait(600);
    }

    _playGrid(leaving) {
        return this._until(onDone => {
            const pick = (leaving ? chosenClose : chosenEffect)(this._settings, 'apps');
            if (!pick) {
                onDone();
                return;
            }
            const {box, items, cols} = this._grid;
            const [bx, by] = [box.x, box.y];
            const capped = leaving && !this._settings.get_int('fx-apps-close-time');
            const timed = capped ? {...pick, time: Math.min(pick.time, LEAVE_CAP)} : pick;
            box.show();
            this._play?.reset();
            const play = new Play({
                box, items, cols,
                points: items.map(item => [bx + item.x + item.width / 2, by + item.y + item.height / 2]),
                origin: [this._icon.x + this._icon.width / 2, this._icon.y + this._icon.height / 2],
                lampTarget: () => [this._icon, this._monitor],
            }, timed, {settings: this._settings, leaving, onDone: () => {
                if (!leaving)
                    play.reset();
                onDone();
            }});
            this._play = play;
            if (!play.start())
                onDone();
        });
    }

    /** the whole Show Apps screen comes in from the desktop, stays, and goes */
    async appsScreen() {
        const screen = this._screen;
        await this.wait(500);
        await this._playScreen(false);
        await this.wait(1100);
        if (this._settings.get_boolean('fx-apps-screen-close')) {
            await this._playScreen(true);
            screen.hide();
        } else {
            screen.hide();
        }
        await this.wait(600);
    }

    _playScreen(leaving) {
        return this._until(onDone => {
            const pick = (leaving ? chosenClose : chosenEffect)(this._settings, 'appsScreen');
            if (!pick) {
                onDone();
                return;
            }
            const screen = this._screen;
            const capped = leaving && !this._settings.get_int('fx-apps-screen-close-time');
            const timed = capped ? {...pick, time: Math.min(pick.time, SCREEN_LEAVE_CAP)} : pick;
            const {x, y, width, height} = this._icon;
            const centre = [x + width / 2, y + height / 2];
            const fromButton = pick.effect.from === 'button';
            screen.show();
            // the way out may be another effect: what is behind starts from where it belongs
            if (leaving)
                this._behind.set({...REST, opacity: 255});
            behind(this._behind, timed, leaving);
            (leaving ? leave : enter)(screen, timed, {
                settings: this._settings,
                pivot: fromButton ? [centre[0] / this._monitor.width, centre[1] / this._monitor.height] : undefined,
                origin: fromButton ? centre : undefined,
                lampTarget: () => [this._icon, this._monitor],
                onDone,
            });
        });
    }

    async maximize() {
        await this._resize(this._normal, this._maximized);
        await this._resize(this._maximized, this._normal);
    }

    async _resize(from, to) {
        await this.wait(700);
        const pick = chosenEffect(this._settings, 'maximize');
        if (!pick)
            return;
        const window = this._window;
        const clone = sampleWindow(from);
        this._windows.add_child(clone);
        // what GNOME does before it starts its own animation
        place(window, to);
        window.set_pivot_point(0, 0);
        window.set({
            scale_x: from.width / to.width, scale_y: from.height / to.height,
            translation_x: from.x - to.x, translation_y: from.y - to.y,
        });
        await this._until(onDone => resize(window, clone, to, pick, {settings: this._settings, onDone}));
        clone.destroy();
    }

    async drag() {
        const window = this._window;
        const {x, y} = this._normal;
        await this.wait(400);
        const pick = chosenEffect(this._settings, 'move');
        if (!pick) {
            await this.wait(1000);
            return;
        }
        let onSettled = () => {};
        const move = startMove(pick.id, window, {
            settings: this._settings,
            strength: this._settings.get_int('fx-move-strength'),
            options: pick.options,
            grab: [0.5, 0.04],
            margins: [0, 0, 0, 0],
            onSettled: () => onSettled(),
        });
        this._move = move;
        let last = [x, y];
        window.connect('notify::allocation', () => {
            const box = window.get_allocation_box();
            move.windowMoved(box.x1 - last[0], box.y1 - last[1]);
            last = [box.x1, box.y1];
        });
        for (const [dx, dy] of [[-0.16, 0.08], [0.17, -0.07], [0, 0]]) {
            // eslint-disable-next-line no-await-in-loop
            await this._until(onStopped => window.ease({
                x: x + dx * this._monitor.width, y: y + dy * this._monitor.height,
                duration: 380, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD, onStopped,
            }));
        }
        await this._until(done => {
            onSettled = done;
            move.release();
        });
    }

    /** two windows that take turns */
    async focus() {
        const [w, h] = [this._monitor.width, this._monitor.height];
        const size = {width: Math.round(w * 0.5), height: Math.round(h * 0.54)};
        const textures = new GlowTextures(this._settings);
        const pairs = [[0.3, 0.27, this._window], [0.13, 0.11, null]].map(([x, y, window]) => {
            const rect = {x: Math.round(w * x), y: Math.round(h * y), ...size};
            if (window)
                place(window, rect);
            else
                this._windows.add_child(window = sampleWindow(rect));
            const glow = new GlowFrame();
            place(glow, rect);
            glow.dress(textures, [WINDOW_RADIUS, WINDOW_RADIUS], this._scale);
            this._windows.add_child(glow);
            return [window, glow];
        });
        // lit from the start: this runs anew with every change of a setting
        pairs[1][1].opacity = 255;
        for (const [on, off] of [[0, 1], [1, 0]]) {
            // eslint-disable-next-line no-await-in-loop
            await this.wait(1300);
            const [window, glow] = pairs[on];
            this._windows.set_child_above_sibling(window, null);
            this._windows.set_child_above_sibling(glow, null);
            glow.fadeIn();
            pairs[off][1].fadeOut();
        }
        await this.wait(300);
    }
}

/** component -> one round of its preview */
const CYCLES = {
    open: stage => stage.appear('open'),
    close: stage => stage.vanish('close'),
    minimize: stage => stage.vanish('minimize'),
    restore: stage => stage.appear('restore'),
    maximize: stage => stage.maximize(),
    move: stage => stage.drag(),
    focus: stage => stage.focus(),
    apps: stage => stage.apps(),
    appsScreen: stage => stage.appsScreen(),
};

export class EffectPreview {
    /** @param {Gio.Settings} settings - Windows FX settings */
    constructor(settings) {
        this._settings = settings;
        this._bus = null;
        this._stage = null;
        // what the stage shows: window actor, area and component
        this._shown = null;
    }

    start() {
        this._bus = Gio.DBusExportedObject.wrapJSObject(PREVIEW_XML, this);
        this._bus.export(Gio.DBus.session, PREVIEW_PATH);
    }

    stop() {
        this._bus?.unexport();
        this._bus = null;
        this._clear();
    }

    _clear() {
        this._stage?.root.destroy();
        this._stage = null;
        this._shown = null;
    }

    /** D-Bus method, see previewApi.js */
    async PreviewAsync([title, area, component], invocation) {
        try {
            // from the bus, not from the caller: it can only draw on its own windows
            const pid = await callerPid(invocation.get_sender());
            const shown = this._bus !== null && this._show(pid, title, area, component);
            invocation.return_value(new GLib.Variant('(b)', [shown]));
        } catch (e) {
            logError(e, '[windows-fx] preview');
            invocation.return_gerror(e);
        }
    }

    _show(pid, title, area, component) {
        if (!Object.hasOwn(CYCLES, component) || !St.Settings.get().enable_animations ||
            !area.every(v => v >= 0 && v <= 8192) || area[2] < 100 || area[3] < 100)
            return false;
        const actor = global.get_window_actors().find(({metaWindow: w}) =>
            w && w.get_pid() === pid && w.title === title);
        if (!actor)
            return false;
        const shown = [actor, component, ...area];
        if (this._stage && shown.every((v, i) => v === this._shown[i]))
            return true;

        this._clear();
        const stage = new Stage(this._settings, actor, area, component);
        stage.root.connect('destroy', () => {
            if (this._stage === stage) {
                this._stage = null;
                this._shown = null;
            }
        });
        this._stage = stage;
        this._shown = shown;
        return true;
    }
}

function callerPid(sender) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionUnixProcessID', new GLib.Variant('(s)', [sender]), new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, -1, null, (bus, result) => {
                try {
                    resolve(bus.call_finish(result).deepUnpack()[0]);
                } catch (e) {
                    reject(e);
                }
            });
    });
}
