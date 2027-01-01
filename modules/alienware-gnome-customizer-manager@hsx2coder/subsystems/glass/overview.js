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

import {isShellClosing} from '../../../../lib/shellClosing.js';

// a whole screen needs more than a menu: at the default 30, GNOME's lock screen (90)
const BLUR_FACTOR = 3;
// Shell.BlurEffect in ACTOR mode expands the actor's paint volume by its blur
// radius (up to 90 px) and caches the first offscreen paint in actor_fb until
// ACTOR_DIRTY. Without a clipping parent, a monitor's holder intersects the
// adjacent monitor's StageView; and when MetaBackgroundActor is untransformed
// (scale 1, rotation 0), MetaBackgroundContent clips painting to the current
// StageView's redraw_clip — empty on the adjacent view, or partial during
// clipped redraws / pure-translation animations — caching a blank FBO so the
// overview stays solid theme colour. Wrapping each holder in a monitor-clipped
// parent stops cross-monitor paints/bleed, and scaling the wallpaper actor by
// 1.001 (centred) keeps meta_actor_is_untransformed() false under all redraws.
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
        const keepBottom = () => {
            if (this.#layer && !isShellClosing())
                group.set_child_below_sibling(this.#layer, null);
        };
        this.#layer = new St.Widget({name: 'hsx2GlassBackdrop'});
        group.insert_child_at_index(this.#layer, 0);
        // the top bar, hidden, moves itself to the bottom of the group too
        group.connectObject('child-added', keepBottom, this);
        Main.overview.connectObject('showing', keepBottom, this);
        Main.layoutManager.connectObject('monitors-changed', () => this.#build(), this);
        St.ThemeContext.get_for_stage(global.stage).connectObject('notify::scale-factor', () => this.#style(), this);
        this.#build();
    }

    hide() {
        if (!this.#layer)
            return;
        Main.layoutManager.overviewGroup.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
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
        if (!this.#layer || isShellClosing())
            return;
        this.#empty();
        Main.layoutManager.monitors.forEach(({x, y, width, height}, monitorIndex) => {
            // clip_to_allocation on the parent stops the blur's expanded paint
            // volume from reaching across the seam into an adjacent monitor
            const clip = new St.Widget({x, y, width, height, clip_to_allocation: true});
            const holder = new St.Widget({width, height, clip_to_allocation: true});
            holder._hsx2Still = true;
            const blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, brightness: 1});
            holder.add_effect(blur);
            // every actor the manager makes, one per change of wallpaper
            holder.connect('child-added', (_holder, actor) => {
                actor.set_pivot_point(0.5, 0.5);
                actor.set_scale(NOT_AS_IT_IS, NOT_AS_IT_IS);
            });
            this.#managers.push(new Background.BackgroundManager(
                {container: holder, monitorIndex, controlPosition: false}));
            clip.add_child(holder);
            const shade = new St.Widget({x, y, width, height});
            this.#blurs.push(blur);
            this.#shades.push(shade);
            this.#layer.add_child(clip);
            this.#layer.add_child(shade);
        });
        this.#style();
    }

    #style() {
        if (!this.#layer || isShellClosing())
            return;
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
