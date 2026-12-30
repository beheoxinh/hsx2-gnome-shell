/**
 * The blur behind the menus of the desktop icons and of Files. Those are not
 * the Shell's: their own processes draw them in popup windows and make them
 * see-through there (desktop module, app/menuGlass.js and
 * nautilus/menu_glass.py). What is behind a window only the compositor can
 * blur: an actor under the menu's surface, the size of the menu without its
 * shadow. It goes with the window.
 */
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

const EFFECT = 'hsx2-glass';
const MENUS = [Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.POPUP_MENU, Meta.WindowType.MENU];

const FILES = 'org.gnome.Nautilus';
// MARGIN of the menus in nautilus/menu_glass.py. Files also has tooltips and
// popovers that stay opaque; only a see-through menu has this shadow margin.
const FILES_MARGIN = 23;

function hasFilesMargin(window) {
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    return [frame.x - buffer.x, frame.y - buffer.y,
        buffer.x + buffer.width - frame.x - frame.width,
        buffer.y + buffer.height - frame.y - frame.height,
    ].every(side => Math.abs(side - FILES_MARGIN) <= 1);
}

// a menu, or a menu of a menu, of the desktop icons or of Files
function seeThrough(window) {
    if (!window || !MENUS.includes(window.window_type))
        return false;
    for (let parent = window; parent; parent = parent.get_transient_for()) {
        if (parent.customJS_ding)
            return true;
        if (parent.get_wm_class() === FILES)
            return hasFilesMargin(window);
    }
    return false;
}

export class DesktopMenuBlur {
    #repaint;
    #blurs = new Set();
    #radius = 0;
    #listening = false;

    /** @param {import('./repaint.js').BlurRepaint} repaint redraws a blur when something in front or behind changes */
    constructor(repaint) {
        this.#repaint = repaint;
    }

    /** @param {number} radius in logical pixels, 0 for none */
    show(radius) {
        this.#radius = radius * St.ThemeContext.get_for_stage(global.stage).scaleFactor;
        if (!this.#radius) {
            this.hide();
            return;
        }
        for (const blur of this.#blurs)
            blur.get_effect(EFFECT).radius = this.#radius;
        if (this.#listening)
            return;
        this.#listening = true;
        global.window_manager.connectObject('map', (_wm, actor) => this.#add(actor), this);
    }

    hide() {
        global.window_manager.disconnectObject(this);
        this.#listening = false;
        [...this.#blurs].forEach(blur => blur.destroy());
    }

    #add(actor) {
        const window = actor.meta_window;
        if (!seeThrough(window))
            return;
        const blur = new St.Widget();
        blur.add_effect_with_name(EFFECT, new Shell.BlurEffect(
            {mode: Shell.BlurMode.BACKGROUND, brightness: 1, radius: this.#radius}));
        // under the menu's surface
        actor.insert_child_below(blur, null);
        const fit = () => {
            const frame = window.get_frame_rect();
            const buffer = window.get_buffer_rect();
            blur.set_position(frame.x - buffer.x, frame.y - buffer.y);
            blur.set_size(frame.width, frame.height);
        };
        fit();
        window.connectObject('size-changed', fit, blur);
        this.#blurs.add(blur);
        this.#repaint.follow(blur);
        blur.connectObject('destroy', () => {
            this.#repaint.forget(blur, true);
            this.#blurs.delete(blur);
        }, this);
    }
}
