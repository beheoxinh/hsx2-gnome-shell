/**
 * Frosted glass for the Quick Settings and date menu popups (prototype).
 *
 * The shell theme keeps colour, border and shape: only the alpha of its own
 * popup colour changes, and a background blur is added behind the popup.
 * Shell.BlurEffect has no corner radius, so rounded themes get square blur.
 *
 * A background blur reads what is already painted in the current buffer. The
 * BoxPointer of every popup paints into a buffer of its own, where there is
 * nothing behind, so that is switched off while the glass is on. So is the
 * Quick Settings dim behind an open submenu (an effect on the BoxPointer,
 * another buffer of its own): the toggles fade instead.
 */

import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const KEY_ENABLED = 'glass-menus';
const KEY_OPACITY = 'glass-opacity';
const KEY_BLUR = 'glass-blur';

const MENUS = ['quickSettings', 'dateMenu'];
const EFFECT = 'hsx2-glass';
// what is left of the toggles behind an open submenu (GNOME: brightness -0.4)
const DIMMED_OPACITY = 150;
const DIM_TIME = 150;

export class GlassSubsystem {
    #settings = null;
    #menus = new Map(); // popup menu → what it was like before
    #dock = null;
    #dockId = 0;

    constructor(settings) {
        this.#settings = settings;
    }

    start() {
        const sync = () => this.#sync();
        for (const key of [KEY_ENABLED, KEY_OPACITY, KEY_BLUR])
            this.#settings.connectObject(`changed::${key}`, sync, this);
        // a theme (re)load changes the colour the alpha is applied to
        St.ThemeContext.get_for_stage(global.stage).connectObject('changed', sync, this);
        // the dock builds its own menus on every other monitor
        this.#dock = global.dashToPanel ?? null;
        this.#dockId = this.#dock?.connect('panels-created', sync) ?? 0;
        this.#sync();
    }

    stop() {
        this.#settings?.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        if (this.#dockId)
            this.#dock.disconnect(this.#dockId);
        this.#dockId = 0;
        this.#dock = null;
        this.#release();
        this.#settings = null;
    }

    #popupMenus() {
        const areas = [Main.panel.statusArea,
            ...global.dashToPanel?.panels?.map(p => p.statusArea) ?? []];
        return new Set(areas
            .flatMap(area => MENUS.map(name => area?.[name]?.menu))
            .filter(menu => menu?.box && menu._boxPointer));
    }

    #sync() {
        if (!this.#settings.get_boolean(KEY_ENABLED)) {
            this.#release();
            return;
        }
        for (const menu of this.#popupMenus())
            this.#apply(menu);
    }

    #prepare(menu) {
        // not menu.actor: Quick Settings wraps its BoxPointer in another widget
        const {box, _boxPointer: pointer} = menu;
        const before = {style: box.get_style(), redirect: pointer.offscreen_redirect};
        this.#menus.set(menu, before);
        pointer.connectObject('destroy', () => this.#menus.delete(menu), this);
        pointer.offscreen_redirect = 0;
        if (menu._setDimmed && menu._grid) {
            menu._setDimmed = dim => menu._grid.ease({
                opacity: dim ? DIMMED_OPACITY : 255,
                duration: DIM_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        return before;
    }

    #apply(menu) {
        const {style} = this.#menus.get(menu) ?? this.#prepare(menu);
        const {box} = menu;

        // read the theme's own colour, without the alpha applied last time
        box.set_style(style);
        const {red, green, blue} = box.get_theme_node().get_background_color();
        const alpha = this.#settings.get_int(KEY_OPACITY) / 100;
        box.set_style([style, `background-color: rgba(${red}, ${green}, ${blue}, ${alpha}) !important;`]
            .filter(Boolean).join('; '));

        let effect = box.get_effect(EFFECT);
        if (!effect) {
            effect = new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, brightness: 1});
            box.add_effect_with_name(EFFECT, effect);
        }
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        effect.radius = this.#settings.get_int(KEY_BLUR) * scaleFactor;
    }

    #release() {
        for (const [menu, {style, redirect}] of this.#menus) {
            const {box, _boxPointer: pointer} = menu;
            pointer.disconnectObject(this);
            pointer.offscreen_redirect = redirect;
            box.remove_effect_by_name(EFFECT);
            box.set_style(style);
            // back to GNOME's own method, on the prototype
            if (Object.hasOwn(menu, '_setDimmed')) {
                delete menu._setDimmed;
                menu._grid.opacity = 255;
            }
        }
        this.#menus.clear();
    }
}
