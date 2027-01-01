/**
 * Frosted glass for whatever GNOME Shell pops up: every popup menu, the OSD,
 * notification banners, system dialogs, the window and workspace switchers, the
 * dock's window previews and the app folders (logic.js, surfacesOf), plus what
 * the suite's fans offer (lib/glassOffers.js). The overview gets a blurred
 * wallpaper to be glass over (overview.js). The menus on the desktop have an
 * opacity and a blur of their own, whether the desktop icons draw them
 * (desktopMenu.js) or the Shell does (its background menu).
 *
 * The shell theme keeps colour, border and shape: only the alpha of its own
 * popup colour changes, and a background blur is added behind the popup. Some
 * pop-ups write their own style on every opening (Alt+Tab, window previews),
 * so the alpha is put back on top whenever a style changes.
 * Shell.BlurEffect has no corner radius, so rounded themes get square blur.
 *
 * A background blur reads what is already painted in the current buffer. Menus
 * and dialogs paint into buffers of their own, where there is nothing behind,
 * so that is switched off while the glass is on. So is the Quick Settings dim
 * behind an open submenu (an effect on the BoxPointer, another buffer of its
 * own): the toggles fade instead.
 *
 * Tiles and cards get a class of their own (logic.js, ../../stylesheet.css).
 */

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {dropChip, eachChipTarget, surfacesOf, syncChip, tintedStyle} from './logic.js';
import {DesktopMenuBlur} from './desktopMenu.js';
import {OverviewBackdrop} from './overview.js';
import {BlurRepaint} from './repaint.js';
import {offeredGlass, onGlassOffered} from '../../../../lib/glassOffers.js';
import {isShellClosing} from '../../../../lib/shellClosing.js';
import * as NautilusSync from '../../../alienware-desktop-enable-gnome@hsx2coder/nautilusSync.js';

const KEY_ENABLED = 'glass-menus';
const KEY_OPACITY = 'glass-opacity';
const KEY_BLUR = 'glass-blur';
const KEY_DESKTOP_OPACITY = 'glass-desktop-opacity';
const KEY_DESKTOP_BLUR = 'glass-desktop-blur';

// where pop-ups are added; the banner bin has no public name
const containers = () => [Main.uiGroup, Main.layoutManager.modalDialogGroup,
    Main.layoutManager.screenshotUIGroup, Main.messageTray._bannerBin].filter(Boolean);
// before the frame that would show it without glass
const later = run => global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
    run();
    return false;
});
const unlater = id => global.compositor.get_laters().remove(id);
const EFFECT = 'hsx2-glass';
// what is left of the toggles behind an open submenu (GNOME: brightness -0.4)
const DIMMED_OPACITY = 150;
const DIM_TIME = 150;
// the plugin for the menus of Files is looked after once per session
let filesSynced = false;

export class GlassSubsystem {
    #settings = null;
    #surfaces = new Map(); // background widget → what it was like before
    #adoptId = 0;
    #chipsId = 0;
    #stale = new Set(); // open menus whose content changed
    #chips = new Set(); // tiles and cards being followed
    #unlisten = null;
    #repaint = new BlurRepaint();
    #backdrop = new OverviewBackdrop();
    #desktopMenu = new DesktopMenuBlur(this.#repaint);
    #filesId = 0;

    constructor(settings) {
        this.#settings = settings;
    }

    start() {
        const sync = () => this.#sync();
        for (const key of [KEY_ENABLED, KEY_OPACITY, KEY_BLUR, KEY_DESKTOP_OPACITY, KEY_DESKTOP_BLUR])
            this.#settings.connectObject(`changed::${key}`, sync, this);
        // a theme (re)load changes the colour the alpha is applied to
        St.ThemeContext.get_for_stage(global.stage).connectObject('changed', sync, this);
        // whatever pops up later, or is rebuilt
        for (const container of containers())
            container.connectObject('child-added', () => this.#queueAdopt(), this);
        // an app folder's dialog is made in the overview, on its first opening
        Main.layoutManager.overviewGroup.connectObject('child-added', () => this.#queueAdopt(), this);
        this.#unlisten = onGlassOffered(() => this.#queueAdopt());
        // Shell exits without stop(); the shutdown loop can still dispatch laters.
        Main.layoutManager.uiGroup.connectObject('destroy', () => this.#cancelPending(), this);
        this.#sync();
    }

    stop() {
        if (!this.#settings)
            return;
        this.#settings.disconnectObject(this);
        this.#cancelPending();
        if (isShellClosing()) {
            this.#settings = null;
            return;
        }
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        containers().forEach(container => container.disconnectObject(this));
        Main.layoutManager.overviewGroup.disconnectObject(this);
        this.#release();
        this.#settings = null;
    }

    #cancelPending() {
        this.#unlisten?.();
        this.#unlisten = null;
        if (this.#filesId)
            GLib.source_remove(this.#filesId);
        this.#filesId = 0;
        this.#cancelRedraws();
    }

    // away from the login's own work
    #queueFiles() {
        if (filesSynced || this.#filesId)
            return;
        this.#filesId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 5, () => {
            this.#filesId = 0;
            filesSynced = true;
            try {
                NautilusSync.syncStyle()?.errors.forEach(
                    error => console.warn(`[GCM] glass, Files: ${error}`));
            } catch (e) {
                logError(e, '[GCM] glass: the plugin for Files');
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    #sync() {
        if (isShellClosing())
            return;
        if (!this.#settings.get_boolean(KEY_ENABLED)) {
            this.#release();
            return;
        }
        this.#backdrop.show({
            radius: this.#settings.get_int(KEY_BLUR),
            opacity: this.#settings.get_int(KEY_OPACITY),
        });
        this.#desktopMenu.show(this.#settings.get_int(KEY_DESKTOP_BLUR));
        this.#queueFiles();
        for (const box of this.#surfaces.keys())
            this.#apply(box);
        this.#adopt();
    }

    #adopt() {
        const windows = [global.window_group, global.top_window_group, Main.layoutManager.overviewGroup];
        const popups = containers().flatMap(container => container.get_children())
            .filter(actor => !windows.includes(actor));
        popups.push(...Main.layoutManager.overviewGroup.get_children()
            .filter(actor => actor.child?.has_style_class_name?.('app-folder-dialog-container')));
        const found = popups.flatMap(actor => surfacesOf(actor).map(surface => [actor, surface]));
        // an offered widget not on the stage yet has no style to read
        found.push(...offeredGlass().filter(box => box.get_stage()).map(box => [box, {box}]));
        for (const [actor, surface] of found) {
            if (this.#surfaces.has(surface.box))
                continue;
            // a theme may give a pop-up no background at all: leave that one
            if (!surface.later && !surface.box.get_theme_node().get_background_color().alpha)
                continue;
            this.#prepare(actor, surface);
            this.#apply(surface.box);
        }
    }

    // a popup gets its content only after it was added
    #queueAdopt() {
        if (this.#adoptId || isShellClosing() || !this.#settings.get_boolean(KEY_ENABLED))
            return;
        this.#adoptId = later(() => {
            this.#adoptId = 0;
            if (!isShellClosing())
                this.#adopt();
        });
    }

    // a notification arriving in an open popup is a new card to mark
    #queueChips(menu) {
        if (isShellClosing() || !menu.isOpen)
            return;
        this.#stale.add(menu.box);
        this.#chipsId ||= later(() => {
            this.#chipsId = 0;
            if (isShellClosing()) {
                this.#stale.clear();
                return;
            }
            for (const stale of this.#stale)
                this.#markChips(stale);
            this.#stale.clear();
        });
    }

    #markChips(box) {
        if (isShellClosing() || !this.#surfaces.has(box))
            return;
        eachChipTarget(box, actor => {
            if (this.#chips.has(actor))
                return;
            this.#chips.add(actor);
            // a toggle switched on or off gains or loses its own colour
            actor.connectObject(
                'notify::pseudo-class', () => {
                    if (!isShellClosing() && this.#chips.has(actor))
                        syncChip(actor);
                },
                'destroy', () => this.#chips.delete(actor),
                this);
            syncChip(actor);
        });
    }

    #restoreSurface(box, before, destroyed = false) {
        const {style, applied, redirects, menu} = before;
        menu?.disconnectObject(this);
        this.#repaint.forget(box, destroyed);
        for (const [widget, redirect] of redirects)
            widget.offscreen_redirect = redirect;
        if (!destroyed) {
            box.remove_effect_by_name(EFFECT);
            if (box.get_style() === applied)
                box.set_style(style);
        }
        // back to GNOME's own method, on the prototype
        if (menu && Object.hasOwn(menu, '_setDimmed')) {
            delete menu._setDimmed;
            menu._grid.opacity = 255;
        }
    }

    #prepare(actor, {box, menu}) {
        // style: what the popup had by itself; applied: that plus the glass
        const before = {style: box.get_style(), applied: null, busy: false, redirects: [], menu,
            desktop: actor.has_style_class_name?.('background-menu')};
        before.applied = before.style;
        this.#surfaces.set(box, before);
        box.connectObject('destroy', () => {
            // a menu is no actor: nothing drops its handlers when it goes, and
            // they would keep this instance alive through it
            const surface = this.#surfaces.get(box);
            this.#surfaces.delete(box);
            this.#stale.delete(box);
            if (surface)
                this.#restoreSurface(box, surface, true);
            else
                this.#repaint.forget(box, true);
        }, this);
        this.#repaint.follow(box);
        box.connectObject('style-changed', () => this.#tint(box), this);
        // up to the popup itself: whatever paints into a buffer of its own
        for (let widget = box; widget; widget = widget.get_parent()) {
            if (widget.offscreen_redirect) {
                before.redirects.push([widget, widget.offscreen_redirect]);
                widget.offscreen_redirect = 0;
            }
            if (widget === actor)
                break;
        }
        if (!menu)
            return;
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
    }

    #apply(box) {
        this.#tint(box);
        this.#markChips(box);

        let effect = box.get_effect(EFFECT);
        if (!effect) {
            effect = new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, brightness: 1});
            box.add_effect_with_name(EFFECT, effect);
        }
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const key = this.#surfaces.get(box).desktop ? KEY_DESKTOP_BLUR : KEY_BLUR;
        effect.radius = this.#settings.get_int(key) * scaleFactor;
    }

    #tint(box) {
        // A popup can outlive the UI group and emit style-changed after stop().
        if (!this.#settings || isShellClosing())
            return;
        const before = this.#surfaces.get(box);
        if (!before || before.busy)
            return;
        // setting a style reports a changed style
        before.busy = true;
        // somebody else wrote a style since: the glass goes on top of that one
        if (box.get_style() !== before.applied)
            before.style = box.get_style();
        // read the popup's own colour, without the alpha applied last time
        box.set_style(before.style);
        const {red, green, blue, alpha} = box.get_theme_node().get_background_color();
        before.applied = alpha
            ? tintedStyle(before.style, {red, green, blue},
                this.#settings.get_int(before.desktop ? KEY_DESKTOP_OPACITY : KEY_OPACITY))
            : before.style;
        box.set_style(before.applied);
        before.busy = false;
    }

    #cancelRedraws() {
        if (this.#adoptId)
            unlater(this.#adoptId);
        if (this.#chipsId)
            unlater(this.#chipsId);
        this.#adoptId = 0;
        this.#chipsId = 0;
        this.#stale.clear();
    }

    #release() {
        this.#backdrop.hide();
        this.#desktopMenu.hide();
        this.#cancelRedraws();
        for (const actor of this.#chips) {
            actor.disconnectObject(this);
            dropChip(actor);
        }
        this.#chips.clear();
        for (const [box, before] of this.#surfaces) {
            box.disconnectObject(this);
            this.#restoreSurface(box, before);
        }
        this.#surfaces.clear();
    }
}
