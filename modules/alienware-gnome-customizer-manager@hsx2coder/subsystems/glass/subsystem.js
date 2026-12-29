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
 *
 * Tiles and cards get a class of their own (logic.js, ../../stylesheet.css).
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {dropChip, eachChipTarget, popupMenus, syncChip, tintedStyle} from './logic.js';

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
    #adoptId = 0;
    #chipsId = 0;
    #stale = new Set(); // open menus whose content changed
    #chips = new Set(); // tiles and cards being followed

    constructor(settings) {
        this.#settings = settings;
    }

    start() {
        const sync = () => this.#sync();
        for (const key of [KEY_ENABLED, KEY_OPACITY, KEY_BLUR])
            this.#settings.connectObject(`changed::${key}`, sync, this);
        // a theme (re)load changes the colour the alpha is applied to
        St.ThemeContext.get_for_stage(global.stage).connectObject('changed', sync, this);
        // every popup menu lands in uiGroup: that is how the menus of a dock
        // built (or rebuilt) after this are found
        Main.uiGroup.connectObject('child-added', () => this.#queueAdopt(), this);
        this.#sync();
    }

    stop() {
        this.#settings?.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        Main.uiGroup.disconnectObject(this);
        this.#release();
        this.#settings = null;
    }

    #popupMenus() {
        return popupMenus([Main.panel.statusArea,
            ...global.dashToPanel?.panels?.map(p => p.statusArea) ?? []], MENUS);
    }

    #sync() {
        if (!this.#settings.get_boolean(KEY_ENABLED)) {
            this.#release();
            return;
        }
        for (const menu of this.#popupMenus())
            this.#apply(menu);
    }

    // the dock enters a menu in its status area only after adding it to uiGroup
    #queueAdopt() {
        if (this.#adoptId || !this.#settings.get_boolean(KEY_ENABLED))
            return;
        this.#adoptId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.#adoptId = 0;
            for (const menu of this.#popupMenus()) {
                if (!this.#menus.has(menu))
                    this.#apply(menu);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // a notification arriving in an open popup is a new card to mark
    #queueChips(menu) {
        if (!menu.isOpen)
            return;
        this.#stale.add(menu);
        this.#chipsId ||= GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.#chipsId = 0;
            for (const stale of this.#stale)
                this.#markChips(stale.box);
            this.#stale.clear();
            return GLib.SOURCE_REMOVE;
        });
    }

    #markChips(box) {
        eachChipTarget(box, actor => {
            if (this.#chips.has(actor))
                return;
            this.#chips.add(actor);
            // a toggle switched on or off gains or loses its own colour
            actor.connectObject(
                'notify::pseudo-class', () => syncChip(actor),
                'destroy', () => this.#chips.delete(actor),
                this);
            syncChip(actor);
        });
    }

    #prepare(menu) {
        // not menu.actor: Quick Settings wraps its BoxPointer in another widget
        const {box, _boxPointer: pointer} = menu;
        const before = {style: box.get_style(), redirect: pointer.offscreen_redirect};
        this.#menus.set(menu, before);
        pointer.connectObject('destroy', () => {
            this.#menus.delete(menu);
            this.#stale.delete(menu);
        }, this);
        pointer.offscreen_redirect = 0;
        menu.connectObject('open-state-changed', (_menu, open) => {
            if (open)
                this.#markChips(box);
        }, this);
        box.connectObject('queue-relayout', () => this.#queueChips(menu), this);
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
        box.set_style(tintedStyle(style, {red, green, blue}, this.#settings.get_int(KEY_OPACITY)));
        this.#markChips(box);

        let effect = box.get_effect(EFFECT);
        if (!effect) {
            effect = new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, brightness: 1});
            box.add_effect_with_name(EFFECT, effect);
        }
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        effect.radius = this.#settings.get_int(KEY_BLUR) * scaleFactor;
    }

    #release() {
        if (this.#adoptId)
            GLib.source_remove(this.#adoptId);
        if (this.#chipsId)
            GLib.source_remove(this.#chipsId);
        this.#adoptId = 0;
        this.#chipsId = 0;
        this.#stale.clear();
        for (const actor of this.#chips) {
            actor.disconnectObject(this);
            dropChip(actor);
        }
        this.#chips.clear();
        for (const [menu, {style, redirect}] of this.#menus) {
            const {box, _boxPointer: pointer} = menu;
            pointer.disconnectObject(this);
            menu.disconnectObject(this);
            box.disconnectObject(this);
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
