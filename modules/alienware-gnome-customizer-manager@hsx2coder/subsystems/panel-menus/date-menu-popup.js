/**
 * Shell-free popup state management for GNOME's DateMenuButton instances.
 *
 * A session can hold multiple live DateMenuButton instances at once:
 *   - Main.panel.statusArea.dateMenu (stock top bar / Super+M)
 *   - one standalone DateMenuButton per monitor in Dash-to-Panel
 *   - parked DateMenuButton instances in Dash-to-Panel's reuse pool
 *
 * Keeping per-actor state in Maps ensures every monitor gets the same
 * calendar popup settings, panel rebuilds / pool swaps never re-show a
 * hidden World Clocks section or strand an inverted menu, and reverting
 * restores every menu that was customized (even while parked).
 *
 * @license GPL-3.0-only
 */

/**
 * @param {object} actor
 * @returns {boolean}
 */
export function isDateMenu(actor) {
    return Boolean(actor && (actor._clocksItem || actor._calendar));
}

/**
 * True if `actor` looks like a DateMenuButton's PopupMenu boxpointer added to
 * Main.uiGroup (including during DateMenuButton._init before its children are
 * constructed).
 *
 * @param {object} actor
 * @returns {boolean}
 */
export function isDateMenuPopupActor(actor) {
    const source = actor?._delegate?.sourceActor;
    if (!source)
        return false;
    return isDateMenu(source) || source.constructor?.name === 'DateMenuButton';
}

/**
 * Gather every unique DateMenuButton reachable from the stock panel,
 * Dash-to-Panel panels, and Main.uiGroup popup menus (including parked menus).
 *
 * @param {{mainPanel?: object, dashToPanel?: object, uiGroup?: object}} sources
 * @returns {object[]}
 */
export function collectDateMenus({mainPanel, dashToPanel, uiGroup} = {}) {
    const seen = new Set();
    const add = dm => {
        if (dm && !seen.has(dm))
            seen.add(dm);
    };

    add(mainPanel?.statusArea?.dateMenu);

    for (const panel of dashToPanel?.panels ?? [])
        add(panel?.statusArea?.dateMenu);

    for (const actor of uiGroup?.get_children?.() ?? []) {
        const source = actor?._delegate?.sourceActor;
        if (isDateMenu(source))
            add(source);
    }

    return [...seen];
}

function safeDisconnect(obj, id) {
    if (!obj || !id)
        return;
    try {
        obj.disconnect(id);
    } catch (_) {
        /* already gone */
    }
}

function isBoxInverted(calendarBox, date, calendar) {
    if (!calendarBox || !date || !calendar)
        return false;
    const children = calendarBox.get_children();
    const dateIdx = children.indexOf(date);
    const calIdx = children.indexOf(calendar);
    return dateIdx !== -1 && calIdx !== -1 && dateIdx > calIdx;
}

function canonicalOrder(box, preferred) {
    const current = box.get_children();
    const present = preferred.filter(child => child && current.includes(child));
    const extras = current.filter(child => !present.includes(child));
    return [...present, ...extras];
}

function applyOrder(box, children) {
    children.forEach((child, index) => {
        if (child.get_parent() === box)
            box.set_child_at_index(child, index);
    });
}

export class DateMenuPopupController {
    #clocks = new Map();          // clocksItem -> {ownSyncDesc, wrapper, showId, destroyId}
    #hiddenCalendars = new Map(); // calendar -> destroyId
    #calendarOrders = new Map();  // dateMenu -> {boxes: Array<[box, children]>, destroyId}

    /**
     * Show or hide World Clocks across every DateMenuButton.
     *
     * @param {boolean} visible
     * @param {object[]} dateMenus
     */
    setWorldClocksVisible(visible, dateMenus = []) {
        if (visible) {
            for (const [item, rec] of [...this.#clocks]) {
                this.#clocks.delete(item);
                safeDisconnect(item, rec.destroyId);
                safeDisconnect(item, rec.showId);
                if (item._sync === rec.wrapper) {
                    if (rec.ownSyncDesc)
                        Object.defineProperty(item, '_sync', rec.ownSyncDesc);
                    else
                        delete item._sync;
                }
                item._sync?.();
            }
            return;
        }

        for (const dm of dateMenus) {
            const item = dm?._clocksItem;
            if (!item)
                continue;

            if (this.#clocks.has(item)) {
                if (item.visible)
                    item.visible = false;
                continue;
            }

            const ownSyncDesc = Object.getOwnPropertyDescriptor(item, '_sync');
            const wrapper = function () {
                this.visible = false;
            };
            item._sync = wrapper;
            // GNOME binds its installed-changed handler to the original _sync,
            // bypassing the instance override above; guard visibility too.
            const showId = item.connect('notify::visible', () => {
                if (item.visible)
                    item.visible = false;
            });
            const destroyId = item.connect('destroy', () => {
                this.#clocks.delete(item);
            });
            this.#clocks.set(item, {ownSyncDesc, wrapper, showId, destroyId});
            item._sync();
        }
    }

    /**
     * Show or hide the month calendar grid across every DateMenuButton.
     *
     * @param {boolean} visible
     * @param {object[]} dateMenus
     */
    setCalendarVisible(visible, dateMenus = []) {
        if (visible) {
            for (const [cal, destroyId] of [...this.#hiddenCalendars]) {
                this.#hiddenCalendars.delete(cal);
                safeDisconnect(cal, destroyId);
                cal.show();
            }
            for (const dm of dateMenus)
                dm?._calendar?.show();
            return;
        }

        for (const dm of dateMenus) {
            const cal = dm?._calendar;
            if (!cal)
                continue;
            if (!this.#hiddenCalendars.has(cal)) {
                const destroyId = cal.connect('destroy', () => {
                    this.#hiddenCalendars.delete(cal);
                });
                this.#hiddenCalendars.set(cal, destroyId);
            }
            cal.hide();
        }
    }

    /**
     * Put weather/clocks/events above the calendar and the calendar above the
     * date across every DateMenuButton, or restore GNOME's default order.
     *
     * @param {boolean} inverted
     * @param {object[]} dateMenus
     */
    setCalendarInverted(inverted, dateMenus = []) {
        if (!inverted) {
            for (const [dm, entry] of [...this.#calendarOrders]) {
                this.#calendarOrders.delete(dm);
                safeDisconnect(dm, entry.destroyId);
                for (const [box, children] of entry.boxes)
                    applyOrder(box, children);
            }
            // Recover any menu left inverted by an earlier run before reload.
            for (const dm of dateMenus) {
                if (!dm)
                    continue;
                const {_calendar: calendar, _date: date, _eventsItem: eventsItem,
                    _clocksItem: clocksItem, _weatherItem: weatherItem} = dm;
                const calendarBox = calendar?.get_parent();
                if (!isBoxInverted(calendarBox, date, calendar))
                    continue;
                const displayBox = eventsItem?.get_parent();
                if (displayBox)
                    applyOrder(displayBox, canonicalOrder(displayBox, [eventsItem, clocksItem, weatherItem]));
                applyOrder(calendarBox, canonicalOrder(calendarBox, [date, calendar]));
            }
            return;
        }

        for (const dm of dateMenus) {
            if (!dm || this.#calendarOrders.has(dm))
                continue;

            const {_calendar: calendar, _date: date, _eventsItem: eventsItem,
                _clocksItem: clocksItem, _weatherItem: weatherItem} = dm;
            const displayBox = eventsItem?.get_parent() ?? null;
            const calendarBox = calendar?.get_parent() ?? null;
            if (!displayBox && !calendarBox)
                continue;

            // If a menu was already inverted before we started (e.g. parked in
            // DTP's pool during an extension reload), record GNOME's canonical
            // order so turning inversion off later actually restores it.
            const alreadyInverted = isBoxInverted(calendarBox, date, calendar);
            const boxes = [];
            if (displayBox) {
                boxes.push([
                    displayBox,
                    alreadyInverted
                        ? canonicalOrder(displayBox, [eventsItem, clocksItem, weatherItem])
                        : displayBox.get_children(),
                ]);
            }
            if (calendarBox) {
                boxes.push([
                    calendarBox,
                    alreadyInverted
                        ? canonicalOrder(calendarBox, [date, calendar])
                        : calendarBox.get_children(),
                ]);
            }

            const destroyId = typeof dm.connect === 'function'
                ? dm.connect('destroy', () => {
                    this.#calendarOrders.delete(dm);
                })
                : 0;
            this.#calendarOrders.set(dm, {boxes, destroyId});

            // Same remove/insert sequence as upstream Just Perfection so the
            // resulting layout is identical; the snapshot above undoes it.
            if (displayBox &&
                clocksItem?.get_parent() === displayBox &&
                eventsItem?.get_parent() === displayBox &&
                weatherItem?.get_parent() === displayBox) {
                displayBox.remove_child(clocksItem);
                displayBox.remove_child(eventsItem);
                displayBox.remove_child(weatherItem);
                displayBox.insert_child_at_index(weatherItem, 1);
                displayBox.insert_child_at_index(clocksItem, 2);
                displayBox.insert_child_at_index(eventsItem, 3);
            }

            if (calendarBox &&
                calendar?.get_parent() === calendarBox &&
                date?.get_parent() === calendarBox) {
                calendarBox.remove_child(calendar);
                calendarBox.remove_child(date);
                calendarBox.insert_child_at_index(calendar, 1);
                calendarBox.insert_child_at_index(date, 2);
            }
        }
    }

    /**
     * Restore every tracked DateMenuButton to stock GNOME defaults.
     *
     * @param {object[]} dateMenus
     */
    restoreAll(dateMenus = []) {
        this.setWorldClocksVisible(true, dateMenus);
        this.setCalendarVisible(true, dateMenus);
        this.setCalendarInverted(false, dateMenus);
    }
}
