/**
 * The Show Apps button, where the effects of the Show Apps screen start from:
 * the one of the dash of the overview, or the one in a taskbar that replaces
 * it. Found by its style, in the actors of the interface that are on show.
 */

import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/** it is looked for in this many actors at most, and this deep */
const SEARCH_LIMIT = 600;
const SEARCH_DEPTH = 9;

/** The monitor currently showing the overview (Dash-to-Panel may move it off primary). */
function activeMonitor() {
    const {monitors, primaryMonitor} = Main.layoutManager;
    const constraints = Main.overview._overview?.get_constraints?.() ?? [];
    for (const constraint of constraints) {
        if (Number.isInteger(constraint.index) && constraint.index >= 0 && monitors[constraint.index])
            return monitors[constraint.index];
    }
    return primaryMonitor;
}

function onMonitor(actor, monitor) {
    if (!monitor)
        return true;
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    const cx = x + w / 2;
    const cy = y + h / 2;
    return cx >= monitor.x && cx < monitor.x + monitor.width &&
        cy >= monitor.y && cy < monitor.y + monitor.height;
}

export class AppsButton {
    constructor() {
        this._button = null;
    }

    /** nothing is held any more; `shellClosing` when the actors are gone already */
    forget(shellClosing = false) {
        if (!shellClosing)
            this._button?.disconnectObject(this);
        this._button = null;
    }

    /** The monitor the Show Apps screen is on right now. */
    monitor() {
        return activeMonitor();
    }

    /**
     * The button as a rectangle of the stage, with the overview at rest: a
     * point at the bottom of the monitor when there is none.
     */
    rect() {
        const button = this._find();
        if (!button) {
            const {x, y, width, height} = activeMonitor();
            return {x: x + width / 2, y: y + height - 1, width: 1, height: 1};
        }
        return restRect(button);
    }

    /** the middle of rect() */
    centre() {
        const {x, y, width, height} = this.rect();
        return [x + width / 2, y + height / 2];
    }

    _find() {
        const monitor = activeMonitor();
        if (this._button?.mapped && onMonitor(this._button, monitor))
            return this._button;
        this.forget();
        const {layoutManager} = Main;
        const skip = new Set([layoutManager.overviewGroup, global.window_group]);
        const queue = [...layoutManager.uiGroup.get_children().map(actor => [actor, 1])];
        let seen = 0;
        let fallback = null;
        while (queue.length && seen < SEARCH_LIMIT) {
            const [actor, depth] = queue.shift();
            seen++;
            if (skip.has(actor) || !actor.visible)
                continue;
            if (actor instanceof St.Button && actor.has_style_class_name('show-apps') && actor.mapped) {
                if (onMonitor(actor, monitor)) {
                    this._button = actor;
                    actor.connectObject('destroy', () => (this._button = null), this);
                    return actor;
                }
                fallback ??= actor;
            }
            if (depth < SEARCH_DEPTH)
                queue.push(...actor.get_children().map(child => [child, depth + 1]));
        }
        if (fallback) {
            this._button = fallback;
            fallback.connectObject('destroy', () => (this._button = null), this);
            return fallback;
        }
        // the button of the dash of the overview, when it is on show
        const stock = Main.overview.dash?.showAppsButton;
        return stock?.mapped ? stock : null;
    }
}

/**
 * A point of the stage that is inside the overview, where it is with the
 * overview at rest: the whole of it may be scaled and moved by an effect.
 */
export function restPoint(x, y) {
    const [ok, px, py] = Main.layoutManager.overviewGroup.transform_stage_point(x, y);
    return ok ? [px, py] : [x, y];
}

/** Where an actor is, as a rectangle of the stage; see restPoint() for one of the overview. */
export function restRect(actor) {
    let [x, y] = actor.get_transformed_position();
    let [width, height] = actor.get_transformed_size();
    if (Main.layoutManager.overviewGroup.contains(actor)) {
        [x, y] = restPoint(x, y);
        [width, height] = actor.get_size();
    }
    return {x, y, width, height};
}
