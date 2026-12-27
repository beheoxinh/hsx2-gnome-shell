/**
 * PanelHost — the single door to the GNOME Shell top bar.
 *
 * Only this module may touch Main.panel, its _leftBox / _centerBox / _rightBox
 * or its statusArea. Other modules ask PanelHost instead, so no module has to
 * reach across a module boundary to get at the bar.
 *
 * PanelApi (moved out of the old shared gnome-customizer-manager engine) is the
 * implementation behind it; its method bodies are unchanged.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as BackgroundMenu from 'resource:///org/gnome/shell/ui/backgroundMenu.js';
import * as Search from 'resource:///org/gnome/shell/ui/search.js';
import * as SearchController from 'resource:///org/gnome/shell/ui/searchController.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';

import {PanelApi} from './api.js';

const BOXES = ['left', 'center', 'right'];

export const SIDE = {LEFT: 0, CENTER: 1, RIGHT: 2};

function _isSafeActor(actor) {
    if (!actor) return false;
    try {
        // A disposed GJS wrapper must never be touched here: stringifying it or
        // reading its GObject properties emits "already disposed — impossible to
        // get any property from it" as a *warning*, not an exception, so the
        // try/catch below cannot contain it. Only JS-side flags are safe.
        if (actor._isDestroyed === true)
            return false;
        return true;
    } catch (_) {
        return false;
    }
}

// Marks an actor as gone the moment it is destroyed, so _isSafeActor() can
// answer without ever touching the (possibly disposed) GObject wrapper.
function _watchDestroy(actor) {
    if (!actor || actor._isDestroyWatched)
        return;
    try {
        actor._isDestroyWatched = true;
        actor._isDestroyed = false;
        actor.connect('destroy', () => {
            actor._isDestroyed = true;
        });
    } catch (_) {}
}

// Upstream leak (gnome-shell panel.js _onMenuSet): the panel ties each
// indicator menu to itself with menu.connectObject(..., panel). PopupMenu is
// not a signalTracker "destroyable type", so destroying the indicator (and its
// menu) never untracks it: the panel's 'destroy' handler keeps the tracker,
// the menu, the indicator and everything they reference alive for the whole
// session. Every widget rebuild (each lock/unlock cycle tears the modules
// down) leaked a full set of indicators. Untrack the menu ourselves when the
// indicator goes away or swaps its menu.
let addToPanelBoxPatch = null;

function _untrackMenu(panel, menu) {
    try {
        menu?.disconnectObject?.(panel);
    } catch (_) {}
}

function _installMenuUntrack() {
    const panel = Main.panel;
    if (addToPanelBoxPatch || typeof panel?._addToPanelBox !== 'function')
        return;
    const hadOwn = Object.prototype.hasOwnProperty.call(panel, '_addToPanelBox');
    const orig = panel._addToPanelBox;
    const patch = {active: true, hadOwn, orig, fn: null};
    patch.fn = function (role, indicator, ...rest) {
        const ret = orig.call(this, role, indicator, ...rest);
        // `this` is the panel that tracked the menu (dash-to-panel's own
        // panels call this method on themselves too)
        if (!patch.active || !(indicator instanceof PanelMenu.Button))
            return ret;
        // an indicator moved between panels is tracked by whichever panel
        // saw its menu first; untrack from every panel it was added to
        const hosts = indicator._hsx2MenuHosts;
        if (hosts) {
            hosts.add(this);
            return ret;
        }
        const set = new Set([this]);
        let menu = indicator.menu;
        indicator._hsx2MenuHosts = set;
        try {
            indicator.connect('menu-set', () => {
                if (menu !== indicator.menu)
                    set.forEach(p => _untrackMenu(p, menu));
                menu = indicator.menu;
            });
            indicator.connect('destroy', () => {
                set.forEach(p => _untrackMenu(p, indicator.menu ?? menu));
                set.clear();
                menu = null;
            });
        } catch (e) {
            logError(e, '[alienware-topbar] menu untrack hook failed');
        }
        return ret;
    };
    panel._addToPanelBox = patch.fn;
    addToPanelBoxPatch = patch;
}

function _uninstallMenuUntrack() {
    const patch = addToPanelBoxPatch;
    addToPanelBoxPatch = null;
    if (!patch)
        return;
    // Hooks already on live indicators stay: they only untrack on destroy.
    patch.active = false;
    const panel = Main.panel;
    if (!panel || panel._addToPanelBox !== patch.fn)
        return; // someone wrapped us; the inactive wrapper is a pass-through
    if (patch.hadOwn)
        panel._addToPanelBox = patch.orig;
    else
        delete panel._addToPanelBox;
}

class PanelHostImpl {
    #api = null;
    #listeners = new Set();
    /** role -> actor, so remove() reaches the same object add() created even
     *  when a dash-to-panel override reroutes addToStatusArea elsewhere */
    #owned = new Map();

    get api() {
        return this.#api;
    }

    get available() {
        return this.#api !== null;
    }

    get panel() {
        return Main.panel;
    }

    get statusArea() {
        return Main.panel?.statusArea ?? null;
    }

    /**
     * @param {number} shellVersion major GNOME Shell version
     */
    enable(shellVersion) {
        if (this.#api)
            return;

        try {
            _installMenuUntrack();
        } catch (e) {
            logError(e, '[alienware-topbar] menu untrack install failed');
        }

        this.#api = new PanelApi({
            'Main': Main,
            'PanelMenu': PanelMenu,
            'BackgroundMenu': BackgroundMenu,
            'Search': Search,
            // The module: PanelApi patches SearchController.prototype.
            // search.js has no SearchController, so this used to be null
            // and turning "type to search" off threw a TypeError.
            'SearchController': SearchController,
            'InterfaceSettings': new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}),
            'OverviewControls': OverviewControls,
            'WorkspaceThumbnail': WorkspaceThumbnail,
            'WorkspacesView': WorkspacesView,
            'WindowPreview': WindowPreview,
            'St': St,
            'GLib': GLib,
            'Clutter': Clutter,
            'Meta': Meta,
            'GObject': GObject,
        }, shellVersion);

        this.#api.open();
        this.#emit();
    }

    disable() {
        for (const actor of this.#owned.values()) {
            try {
                if (_isSafeActor(actor))
                    actor.destroy();
            } catch (_) {
                /* already gone */
            }
        }
        this.#owned.clear();
        this.#api?.close();
        this.#api = null;
        try {
            _uninstallMenuUntrack();
        } catch (e) {
            logError(e, '[alienware-topbar] menu untrack uninstall failed');
        }
        this.#emit();
    }

    // ── consumers ────────────────────────────────────────────────────────

    /**
     * Add an indicator to the status area. box is 'right' (default), 'center'
     * or 'left'. Goes through Main.panel.addToStatusArea on purpose so a
     * dash-to-panel override installed on the panel object is still honoured.
     */
    addStatusItem(role, indicator, position = 0, box = 'right') {
        const boxName = typeof box === 'string' ? box : (box === Main.panel?._leftBox ? 'left' : (box === Main.panel?._centerBox ? 'center' : 'right'));
        const target = this.getBox(boxName);
        if (!target) {
            logError(new Error('no panel'), `[alienware-topbar] cannot add ${role}`);
            return null;
        }
        // Adding the indicator that already holds the role: just place it.
        if (Main.panel.statusArea?.[role] === indicator) {
            this.#owned.set(role, indicator);
            this.moveStatusItem(role, boxName, position);
            return indicator;
        }
        if (Main.panel.statusArea?.[role]) {
            try {
                const old = Main.panel.statusArea[role];
                if (_isSafeActor(old))
                    old.destroy();
            } catch (_) {}
            delete Main.panel.statusArea[role];
        }
        try {
            const oldOwned = this.#owned.get(role);
            if (_isSafeActor(oldOwned))
                oldOwned.destroy();
        } catch (_) {}
        this.#owned.set(role, indicator);
        _watchDestroy(indicator);
        return Main.panel.addToStatusArea(role, indicator, position, boxName);
    }

    /** The actor PanelHost added for this role, or undefined. */
    getStatusItem(role) {
        return this.#owned.get(role) ?? Main.panel?.statusArea?.[role];
    }

    hasStatusItem(role) {
        return this.#owned.has(role) || !!Main.panel?.statusArea?.[role];
    }

    /** Same as addStatusItem but for raw actors that are not indicators. */
    addPanelBoxItem(role, actor, position = 0, box = 'right') {
        const target = this.getBox(box);
        if (!target) {
            logError(new Error('no panel'), `[alienware-topbar] cannot add ${role}`);
            return null;
        }
        try {
            const oldOwned = this.#owned.get(role);
            if (_isSafeActor(oldOwned))
                oldOwned.destroy();
        } catch (_) {}
        this.#owned.set(role, actor);
        _watchDestroy(actor);
        if (typeof Main.panel._addToPanelBox === 'function')
            return Main.panel._addToPanelBox(role, actor, position, target);
        return Main.panel.addToStatusArea(role, actor, position, target);
    }

    /**
     * Put an actor in the shell's chrome layer, so a cloned or injected bar
     * participates in fullscreen, workspace and monitor-change handling.
     * @param {Clutter.Actor} actor
     * @param {object} params trackFullscreen, affectsStruts, affectsInputRegion
     */
    addChrome(actor, params = {}) {
        try {
            if (this.#api) {
                this.#api.chromeAdd(actor, params);
            } else {
                Main.layoutManager.addChrome(actor, {
                    affectsStruts: false,
                    trackFullscreen: true,
                    ...params,
                });
            }
        } catch (e) {
            logError(e, '[alienware-topbar] addChrome failed');
            return false;
        }
        return true;
    }

    removeChrome(actor) {
        // never let a failed remove abort the caller's teardown loop
        try {
            if (this.#api) {
                this.#api.chromeRemove(actor);
            } else {
                Main.layoutManager.removeChrome(actor);
            }
        } catch (e) {
            logError(e, '[alienware-topbar] removeChrome failed');
            return false;
        }
        return true;
    }

    removeStatusItem(role) {
        const actor = this.getStatusItem(role);
        this.#owned.delete(role);
        if (!actor)
            return false;
        try {
            if (_isSafeActor(actor))
                actor.destroy();
        } catch (_) {}
        return true;
    }

    /** Keep the panel's menu manager from treating this item as a menu. */
    removeFromMenuManager(role) {
        const menu = this.getStatusItem(role)?.menu;
        if (menu)
            Main.panel.menuManager?.removeMenu(menu);
    }

    /** Move an item PanelHost added so it sits just before `sibling`. */
    placeStatusItemBefore(role, sibling) {
        const container = this.getStatusItem(role)?.container;
        const box = sibling?.get_parent();
        if (!box || !_isSafeActor(container))
            return false;
        if (container.get_parent() !== box) {
            container.get_parent()?.remove_child(container);
            box.add_child(container);
        }
        if (sibling.get_previous_sibling() !== container)
            box.set_child_below_sibling(container, sibling);
        return true;
    }

    /**
     * Move an indicator PanelHost added to another box without destroying
     * it. Re-adding would destroy the live actor first (it is the one held
     * under the role) and then insert the disposed one.
     */
    moveStatusItem(role, box = 'right', position = 0) {
        const indicator = this.getStatusItem(role);
        const target = this.getBox(box);
        const container = indicator?.container;
        if (!target || !_isSafeActor(container))
            return false;
        const parent = container.get_parent();
        if (parent === target)
            return true;
        parent?.remove_child(container);
        target.insert_child_at_index(container,
            Math.min(position, target.get_n_children()));
        return true;
    }

    /** @param {'left'|'center'|'right'} side */
    getBox(side) {
        // null-safe: consumers call this from their own enable(), which may run
        // before the panel exists (and when this module is disabled entirely)
        const panel = Main.panel;
        switch (side) {
        case 'left':
            return panel?._leftBox ?? null;
        case 'center':
            return panel?._centerBox ?? null;
        default:
            return panel?._rightBox ?? null;
        }
    }

    /** Clamp a stored integer position onto a valid side name. */
    sideForIndex(index) {
        if (typeof index === 'string')
            return index;
        return BOXES[Math.max(0, Math.min(BOXES.length - 1, Number(index) || 0))];
    }

    /** Notify consumers when the panel engine came up or went down. */
    watch(cb) {
        this.#listeners.add(cb);
        return () => this.#listeners.delete(cb);
    }

    #emit() {
        for (const cb of this.#listeners) {
            try {
                cb();
            } catch (e) {
                logError(e, '[alienware-topbar] PanelHost listener failed');
            }
        }
    }
}

export const PanelHost = new PanelHostImpl();
