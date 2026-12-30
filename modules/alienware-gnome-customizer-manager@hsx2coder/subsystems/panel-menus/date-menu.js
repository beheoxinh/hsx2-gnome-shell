/**
 * Clock & Calendar customizer — the stock GNOME date menu: clock visibility
 * and position in the top bar, and what the calendar popup shows.
 *
 * Moved here from alienware-topbar (subsystems/panel/api.js + extension.js):
 * the date menu is a default GNOME Shell component, so it belongs to the
 * module that customizes GNOME's own UI. Fixes made while moving:
 *   * "Right" with offset 0 used to reset the clock to the centre (the default
 *     check tested the wrong box index)
 *   * "Invert calendar items" applied unconditionally and could never be
 *     undone; it now follows the setting and restores the original order
 *   * clock visibility goes through lib/dateMenuVisibility.js, so the topbar
 *     System Monitor can take over the centre box without reading this
 *     module's settings
 *
 * @license GPL-3.0-only
 */

import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {DateMenuVisibility} from '../../../../lib/dateMenuVisibility.js';
import {
    DateMenuPopupController,
    collectDateMenus,
    isDateMenuPopupActor,
} from './date-menu-popup.js';

const LOG = '[GCM date-menu]';

/** clock-position nick -> index into #panelBoxes() */
const BOX_INDEX = {center: 0, right: 1, left: 2};

export class DateMenuCustomizer {
    #settings = null;
    #api = null;
    #shellVersion = 0;
    #signalIds = [];
    #boxSignals = null;
    #popups = new DateMenuPopupController();
    #panelsCreatedId = 0;
    #panelsCreatedSource = null;
    #uiGroupChildId = 0;
    #applyIdleId = 0;

    /**
     * @param {Gio.Settings} settings gnome-customizer-manager settings
     * @param {object} api GCM engine (lib/API.js), for UI style classes
     * @param {number} shellVersion major GNOME Shell version
     */
    constructor(settings, api, shellVersion) {
        this.#settings = settings;
        this.#api = api;
        this.#shellVersion = shellVersion;
    }

    start() {
        for (const [key, apply] of this.#table()) {
            this.#signalIds.push(this.#settings.connect(`changed::${key}`,
                () => this.#run(key, () => apply(false))));
        }
        this.#applyAll();
        this.#syncDtpWatcher();

        // Catch DateMenuButtons added after start (secondary monitors, lazy
        // standalone menus, or Dash-to-Panel being re-enabled with a new
        // global.dashToPanel emitter).
        if (Main.uiGroup) {
            const signal = this.#shellVersion >= 46 ? 'child-added' : 'actor-added';
            this.#uiGroupChildId = Main.uiGroup.connect(signal, (_group, actor) => {
                if (global.dashToPanel !== this.#panelsCreatedSource) {
                    this.#syncDtpWatcher();
                    this.#queueApply();
                } else if (isDateMenuPopupActor(actor)) {
                    this.#queueApply();
                }
            });
        }
    }

    stop() {
        if (this.#applyIdleId) {
            GLib.source_remove(this.#applyIdleId);
            this.#applyIdleId = 0;
        }

        if (this.#uiGroupChildId) {
            try {
                Main.uiGroup?.disconnect(this.#uiGroupChildId);
            } catch (_) {
                /* already gone */
            }
            this.#uiGroupChildId = 0;
        }

        this.#disconnectDtpWatcher();

        for (const id of this.#signalIds) {
            try {
                this.#settings.disconnect(id);
            } catch (_) {
                /* already gone */
            }
        }
        this.#signalIds = [];

        for (const [key, apply] of this.#table())
            this.#run(key, () => apply(true));
    }

    #syncDtpWatcher() {
        const dtp = global.dashToPanel ?? null;
        if (dtp === this.#panelsCreatedSource)
            return;

        this.#disconnectDtpWatcher();
        if (dtp) {
            this.#panelsCreatedSource = dtp;
            this.#panelsCreatedId = dtp.connect('panels-created', () => this.#applyAll());
        }
    }

    #disconnectDtpWatcher() {
        if (this.#panelsCreatedId) {
            try {
                this.#panelsCreatedSource?.disconnect(this.#panelsCreatedId);
            } catch (_) {
                /* already gone */
            }
            this.#panelsCreatedId = 0;
        }
        this.#panelsCreatedSource = null;
    }

    #queueApply() {
        if (this.#applyIdleId)
            return;
        this.#applyIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.#applyIdleId = 0;
            this.#applyAll();
            return GLib.SOURCE_REMOVE;
        });
    }

    #applyAll() {
        for (const [key, apply] of this.#table())
            this.#run(key, () => apply(false));
    }

    /** [key, apply(revert)] — `revert` restores the GNOME default */
    #table() {
        const s = this.#settings;
        const on = (key, revert) => revert || s.get_boolean(key);
        return [
            ['clock-visible', r => DateMenuVisibility.setWanted(on('clock-visible', r))],
            ['clock-position', r => this.#applyPosition(r)],
            ['clock-position-offset', r => this.#applyPosition(r)],
            ['world-clock', r => this.#popups.setWorldClocksVisible(on('world-clock', r), this.#dateMenus())],
            ['weather', r => this.#styleClass('no-weather', !on('weather', r))],
            ['events-button', r => this.#styleClass('no-events-button', !on('events-button', r))],
            ['calendar', r => this.#popups.setCalendarVisible(on('calendar', r), this.#dateMenus())],
            ['invert-calendar-column-items', r =>
                this.#popups.setCalendarInverted(!r && s.get_boolean('invert-calendar-column-items'), this.#dateMenus())],
        ];
    }

    #run(key, fn) {
        try {
            fn();
        } catch (e) {
            logError(e, `${LOG} apply ${key} failed`);
        }
    }

    /**
     * Every DateMenuButton in the session: stock Main.panel plus every
     * Dash-to-Panel monitor panel and any parked menu in Main.uiGroup.
     */
    #dateMenus() {
        return collectDateMenus({
            mainPanel: Main.panel,
            dashToPanel: global.dashToPanel,
            uiGroup: Main.uiGroup,
        });
    }

    #styleClass(type, add) {
        const name = `just-perfection-api-${type}`;
        if (add)
            this.#api?.UIStyleClassAdd(name);
        else
            this.#api?.UIStyleClassRemove(name);
    }

    // ── clock position ───────────────────────────────────────────────────

    #panelBoxes() {
        return [
            Main.panel._centerBox,
            Main.panel._rightBox,
            Main.panel._leftBox,
        ];
    }

    #applyPosition(revert) {
        const nick = this.#settings.get_string('clock-position');
        const pos = revert ? 0 : (BOX_INDEX[nick] ?? 0);
        const offset = revert ? 0 : this.#settings.get_int('clock-position-offset');

        if (pos === 0 && offset === 0) {
            this.#positionSet(0, 0);
            this.#disconnectBoxSignals();
            return;
        }
        this.#positionSet(pos, offset);
    }

    /**
     * Move the stock top bar date menu to box `pos` at child index `offset`,
     * and keep it there when other items are added to any box later.
     */
    #positionSet(pos, offset) {
        const dateMenu = Main.panel?.statusArea?.dateMenu;
        if (!dateMenu)
            return;

        const panelBoxes = this.#panelBoxes();
        this.#disconnectBoxSignals();

        let fromPos = -1;
        let fromIndex = -1;
        let toIndex = -1;
        for (let i = 0; i <= 2; i++) {
            const childIndex = panelBoxes[i].get_children().indexOf(dateMenu.container);
            if (childIndex !== -1) {
                fromPos = i;
                fromIndex = childIndex;
                // the date menu is removed before insertion, so count only the others
                const otherChildren = panelBoxes[pos].get_children()
                    .filter(child => child !== dateMenu.container).length;
                toIndex = Math.max(0, Math.min(offset, otherChildren));
                break;
            }
        }

        // removed by someone else (e.g. dash-to-panel took the date menu)
        if (fromPos === -1 || fromIndex === -1 || toIndex === -1)
            return;

        if (pos !== fromPos || toIndex !== fromIndex) {
            panelBoxes[fromPos].remove_child(dateMenu.container);
            panelBoxes[pos].insert_child_at_index(dateMenu.container, toIndex);
            DateMenuVisibility.sync();
            if (Main.sessionMode.isLocked)
                dateMenu.container.hide();
        }

        if (pos === 0 && offset === 0)
            return;

        this.#boxSignals = panelBoxes.map(box => [box, box.connect(
            this.#shellVersion >= 46 ? 'child-added' : 'actor-added',
            () => this.#positionSet(pos, offset))]);
    }

    #disconnectBoxSignals() {
        for (const [box, id] of this.#boxSignals ?? []) {
            try {
                box.disconnect(id);
            } catch (_) {}
        }
        this.#boxSignals = null;
    }
}
