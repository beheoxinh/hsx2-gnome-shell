/**
 * Glass for the overview (Show Apps, Activities, search). GNOME and the shell
 * theme fill it with one solid colour, so there is nothing to see through:
 * the wallpaper goes in as its bottom layer, blurred, with that colour over it
 * at the glass opacity.
 *
 * A still picture, blurred as GNOME's lock screen does it: the result is kept
 * and only drawn again until the wallpaper changes. A video wallpaper stays
 * away (lib/liveWallpaper/hub.js), or every frame of it would be blurred anew.
 * Nothing here is drawn while the overview is closed.
 */

import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// a whole screen needs more than a menu: at the default 30, GNOME's lock screen (90)
const BLUR_FACTOR = 3;
// A wallpaper drawn exactly as it is came out of the blur empty on one monitor,
// in most openings and not all: the overview was plain there. Scaled by this
// much it never did. Probably because Mutter then paints all of it, not only what
// lies on the view being painted, while the blur takes its picture once and
// keeps it (measured on Mutter 50, the reason not read in its source).
const NOT_AS_IT_IS = 1.001;

export class OverviewBackdrop {
    #layer = null; // bottom child of the overview group
    #managers = [];
    #blurs = [];
    #shades = [];
    #radius = 0;
    #opacity = 100;

    /** Put it there, or bring it up to the given settings. */
    show({radius, opacity}) {
        this.#radius = radius;
        this.#opacity = opacity;
        if (this.#layer) {
            this.#style();
            return;
        }
        const group = Main.layoutManager.overviewGroup;
        this.#layer = new St.Widget({name: 'hsx2GlassBackdrop'});
        group.insert_child_at_index(this.#layer, 0);
        // the top bar, hidden, moves itself to the bottom of the group too
        group.connectObject('child-added', () => group.set_child_below_sibling(this.#layer, null), this);
        Main.layoutManager.connectObject('monitors-changed', () => this.#build(), this);
        this.#build();
    }

    hide() {
        if (!this.#layer)
            return;
        Main.layoutManager.overviewGroup.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this.#empty();
        this.#layer.destroy();
        this.#layer = null;
    }

    #empty() {
        this.#managers.forEach(manager => manager.destroy());
        this.#managers = [];
        this.#blurs = [];
        this.#shades = [];
        this.#layer.destroy_all_children();
    }

    #build() {
        this.#empty();
        Main.layoutManager.monitors.forEach(({x, y, width, height}, monitorIndex) => {
            const holder = new St.Widget({x, y, width, height, clip_to_allocation: true});
            holder._hsx2Still = true;
            const blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, brightness: 1});
            holder.add_effect(blur);
            // every actor the manager makes, one per change of wallpaper
            holder.connect('child-added', (_holder, actor) => actor.set_scale(NOT_AS_IT_IS, NOT_AS_IT_IS));
            this.#managers.push(new Background.BackgroundManager(
                {container: holder, monitorIndex, controlPosition: false}));
            const shade = new St.Widget({x, y, width, height});
            this.#blurs.push(blur);
            this.#shades.push(shade);
            this.#layer.add_child(holder);
            this.#layer.add_child(shade);
        });
        this.#style();
    }

    #style() {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        for (const blur of this.#blurs)
            blur.radius = this.#radius * BLUR_FACTOR * scaleFactor;
        // the group's own colour, the one the theme gives the overview
        const {red, green, blue} = Main.layoutManager.overviewGroup.get_theme_node().get_background_color();
        const style = `background-color: rgba(${red}, ${green}, ${blue}, ${this.#opacity / 100});`;
        for (const shade of this.#shades) {
            if (shade.get_style() !== style)
                shade.set_style(style);
        }
    }
}
