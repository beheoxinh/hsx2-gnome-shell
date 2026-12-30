import Gio from 'gi://Gio';

import {
    DateMenuPopupController,
    collectDateMenus,
    isDateMenuPopupActor,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/panel-menus/date-menu-popup.js';

class FakeActor {
    constructor(name) {
        this.name = name;
        this._visible = true;
        this._parent = null;
        this._children = [];
        this._nextId = 1;
        this._handlers = new Map();
        this.destroyed = false;
    }

    get visible() {
        return this._visible;
    }

    set visible(v) {
        const next = Boolean(v);
        if (this._visible === next)
            return;
        this._visible = next;
        this.emit('notify::visible');
    }

    show() {
        this.visible = true;
    }

    hide() {
        this.visible = false;
    }

    get_parent() {
        return this._parent;
    }

    get_children() {
        return [...this._children];
    }

    add_child(child) {
        if (child._parent)
            child._parent.remove_child(child);
        child._parent = this;
        this._children.push(child);
    }

    remove_child(child) {
        const i = this._children.indexOf(child);
        if (i === -1)
            throw new Error(`remove_child: ${child.name} is not a child of ${this.name}`);
        this._children.splice(i, 1);
        child._parent = null;
    }

    insert_child_at_index(child, index) {
        if (child._parent)
            child._parent.remove_child(child);
        child._parent = this;
        const pos = index < 0 || index >= this._children.length
            ? this._children.length
            : index;
        this._children.splice(pos, 0, child);
    }

    set_child_at_index(child, index) {
        const i = this._children.indexOf(child);
        if (i === -1)
            throw new Error(`set_child_at_index: ${child.name} is not a child of ${this.name}`);
        this._children.splice(i, 1);
        const pos = index < 0 || index >= this._children.length
            ? this._children.length
            : index;
        this._children.splice(pos, 0, child);
    }

    connect(signal, cb) {
        if (this.destroyed)
            throw new Error(`connect on destroyed ${this.name}`);
        const id = this._nextId++;
        this._handlers.set(id, {signal, cb});
        return id;
    }

    disconnect(id) {
        if (this.destroyed)
            throw new Error(`disconnect on destroyed ${this.name}`);
        if (!this._handlers.has(id))
            throw new Error(`no handler ${id} on ${this.name}`);
        this._handlers.delete(id);
    }

    emit(signal, ...args) {
        for (const {signal: s, cb} of [...this._handlers.values()]) {
            if (s === signal)
                cb(this, ...args);
        }
    }

    destroy() {
        this.emit('destroy');
        this._handlers.clear();
        this.destroyed = true;
    }

    handlerCount(signal = null) {
        let n = 0;
        for (const {signal: s} of this._handlers.values()) {
            if (!signal || s === signal)
                n++;
        }
        return n;
    }
}

class FakeWorldClocksSection extends FakeActor {
    constructor(name, clocksInstalled = true) {
        super(name);
        this.clocksInstalled = clocksInstalled;
        this.boundSync = this._sync.bind(this);
        this._sync();
    }

    _sync() {
        this.visible = this.clocksInstalled;
    }
}

class DateMenuButton extends FakeActor {
    constructor(name, {clocksInstalled = true, initChildren = true} = {}) {
        super(name);
        this.menuActor = new FakeActor(`${name}.menuActor`);
        this.menu = {actor: this.menuActor, sourceActor: this};
        this.menuActor._delegate = this.menu;

        if (!initChildren)
            return;

        this._date = new FakeActor(`${name}.date`);
        this._calendar = new FakeActor(`${name}.calendar`);
        this._displaysSection = new FakeActor(`${name}.displaysSection`);
        this._displaysBox = new FakeActor(`${name}.displaysBox`);
        this._eventsItem = new FakeActor(`${name}.events`);
        this._clocksItem = new FakeWorldClocksSection(`${name}.clocks`, clocksInstalled);
        this._weatherItem = new FakeActor(`${name}.weather`);

        this._calendarBox = new FakeActor(`${name}.calendarBox`);
        this._calendarBox.add_child(this._date);
        this._calendarBox.add_child(this._calendar);
        this._calendarBox.add_child(this._displaysSection);

        this._displaysBox.add_child(this._eventsItem);
        this._displaysBox.add_child(this._clocksItem);
        this._displaysBox.add_child(this._weatherItem);
    }

    calendarOrder() {
        return this._calendarBox.get_children().map(c => c.name.split('.').pop());
    }

    displayOrder() {
        return this._displaysBox.get_children().map(c => c.name.split('.').pop());
    }
}

export function run({assert, assertEqual}) {
    return [
        ['collectDateMenus gathers stock, all DTP monitors, and parked uiGroup menus without duplicates', () => {
            const mainDm = new DateMenuButton('main');
            const dtp0 = new DateMenuButton('dtp0');
            const dtp1 = new DateMenuButton('dtp1');
            const parked = new DateMenuButton('parked');
            const otherPopup = new FakeActor('quickSettingsMenu');
            otherPopup._delegate = {sourceActor: new FakeActor('quickSettings')};

            const uiGroup = new FakeActor('uiGroup');
            uiGroup.add_child(mainDm.menuActor);
            uiGroup.add_child(dtp0.menuActor);
            uiGroup.add_child(dtp1.menuActor);
            uiGroup.add_child(parked.menuActor);
            uiGroup.add_child(otherPopup);

            const found = collectDateMenus({
                mainPanel: {statusArea: {dateMenu: mainDm}},
                dashToPanel: {panels: [{statusArea: {dateMenu: dtp0}}, {statusArea: {dateMenu: dtp1}}]},
                uiGroup,
            });
            assertEqual(found.length, 4);
            assert(found.includes(mainDm), 'includes Main.panel dateMenu');
            assert(found.includes(dtp0), 'includes DTP panel 0 dateMenu');
            assert(found.includes(dtp1), 'includes DTP panel 1 dateMenu');
            assert(found.includes(parked), 'includes parked dateMenu from uiGroup');
        }],

        ['world-clock=false hides every monitor and blocks GNOME bound _sync re-showing', () => {
            const ctrl = new DateMenuPopupController();
            const mainDm = new DateMenuButton('main');
            const mon0 = new DateMenuButton('mon0');
            const mon1 = new DateMenuButton('mon1');
            const noApp = new DateMenuButton('noApp', {clocksInstalled: false});
            const all = [mainDm, mon0, mon1, noApp];

            ctrl.setWorldClocksVisible(false, all);
            for (const dm of all)
                assertEqual(dm._clocksItem.visible, false, `${dm.name} clocks hidden`);

            // Simulate GNOME's installed-changed bound _sync and explicit show()
            mon0._clocksItem.boundSync();
            mon1._clocksItem.show();
            mainDm._clocksItem._sync();
            assertEqual(mon0._clocksItem.visible, false, 'mon0 stays hidden after boundSync');
            assertEqual(mon1._clocksItem.visible, false, 'mon1 stays hidden after show()');
            assertEqual(mainDm._clocksItem.visible, false, 'main stays hidden after _sync()');

            // Turning back on restores exact GNOME visibility (respecting clocksInstalled)
            ctrl.setWorldClocksVisible(true, all);
            assertEqual(mainDm._clocksItem.visible, true, 'main clocks restored');
            assertEqual(mon0._clocksItem.visible, true, 'mon0 clocks restored');
            assertEqual(mon1._clocksItem.visible, true, 'mon1 clocks restored');
            assertEqual(noApp._clocksItem.visible, false, 'noApp stays hidden when Clocks app absent');
            for (const dm of all) {
                assertEqual(dm._clocksItem.handlerCount(), 0, `${dm.name} handlers disconnected`);
                assert(!Object.hasOwn(dm._clocksItem, '_sync'), `${dm.name} prototype _sync restored`);
            }
        }],

        ['DTP LIFO pool swap across monitors does not re-show world clocks or lose invert state', () => {
            const ctrl = new DateMenuPopupController();
            const dm0 = new DateMenuButton('dm0');
            const dm1 = new DateMenuButton('dm1');

            ctrl.setWorldClocksVisible(false, [dm0, dm1]);
            ctrl.setCalendarInverted(true, [dm0, dm1]);
            assertEqual(dm0._clocksItem.visible, false);
            assertEqual(dm1._clocksItem.visible, false);
            assertEqual(dm0.calendarOrder().join(','), 'displaysSection,calendar,date');
            assertEqual(dm1.calendarOrder().join(','), 'displaysSection,calendar,date');

            // DTP rebuilds panels and pops PERSISTENTSTORAGE in reverse order: [dm1, dm0]
            ctrl.setWorldClocksVisible(false, [dm1, dm0]);
            ctrl.setCalendarInverted(true, [dm1, dm0]);
            assertEqual(dm0._clocksItem.visible, false, 'dm0 stays hidden after swap');
            assertEqual(dm1._clocksItem.visible, false, 'dm1 stays hidden after swap');
            assertEqual(dm0.calendarOrder().join(','), 'displaysSection,calendar,date');
            assertEqual(dm1.calendarOrder().join(','), 'displaysSection,calendar,date');
            assertEqual(dm0.displayOrder().join(','), 'weather,clocks,events');
            assertEqual(dm1.displayOrder().join(','), 'weather,clocks,events');

            // Reverting restores both cleanly
            ctrl.restoreAll([dm1, dm0]);
            assertEqual(dm0._clocksItem.visible, true);
            assertEqual(dm1._clocksItem.visible, true);
            assertEqual(dm0.calendarOrder().join(','), 'date,calendar,displaysSection');
            assertEqual(dm1.calendarOrder().join(','), 'date,calendar,displaysSection');
            assertEqual(dm0.displayOrder().join(','), 'events,clocks,weather');
            assertEqual(dm1.displayOrder().join(','), 'events,clocks,weather');
        }],

        ['parked menu removed from active panels is still restored on toggle/stop', () => {
            const ctrl = new DateMenuPopupController();
            const dm0 = new DateMenuButton('dm0');
            const dm1 = new DateMenuButton('dm1');

            ctrl.setWorldClocksVisible(false, [dm0, dm1]);
            ctrl.setCalendarVisible(false, [dm0, dm1]);
            ctrl.setCalendarInverted(true, [dm0, dm1]);

            // Monitor 2 unplugged: dm1 is parked and no longer passed in dateMenus
            ctrl.setWorldClocksVisible(false, [dm0]);
            assertEqual(dm1._clocksItem.visible, false, 'parked dm1 stays hidden while off');

            // User turns settings back to defaults while dm1 is still parked
            ctrl.restoreAll([dm0]);
            assertEqual(dm1._clocksItem.visible, true, 'parked dm1 clocks restored');
            assertEqual(dm1._calendar.visible, true, 'parked dm1 calendar restored');
            assertEqual(dm1.calendarOrder().join(','), 'date,calendar,displaysSection');
            assertEqual(dm1.displayOrder().join(','), 'events,clocks,weather');
        }],

        ['new monitor DateMenu added later inherits active settings without disturbing existing ones', () => {
            const ctrl = new DateMenuPopupController();
            const dm0 = new DateMenuButton('dm0');
            ctrl.setWorldClocksVisible(false, [dm0]);
            ctrl.setCalendarVisible(false, [dm0]);
            ctrl.setCalendarInverted(true, [dm0]);

            const dm2 = new DateMenuButton('dm2');
            ctrl.setWorldClocksVisible(false, [dm0, dm2]);
            ctrl.setCalendarVisible(false, [dm0, dm2]);
            ctrl.setCalendarInverted(true, [dm0, dm2]);

            assertEqual(dm2._clocksItem.visible, false);
            assertEqual(dm2._calendar.visible, false);
            assertEqual(dm2.calendarOrder().join(','), 'displaysSection,calendar,date');
            assertEqual(dm0.calendarOrder().join(','), 'displaysSection,calendar,date');
            assertEqual(dm0._clocksItem.handlerCount('notify::visible'), 1, 'dm0 not double-hooked');
        }],

        ['recovers canonical order for a DateMenu left inverted before reload', () => {
            const oldCtrl = new DateMenuPopupController();
            const stuck = new DateMenuButton('stuck');
            oldCtrl.setCalendarInverted(true, [stuck]);
            assertEqual(stuck.calendarOrder().join(','), 'displaysSection,calendar,date');

            // New controller starts after reload while stuck is already inverted
            const newCtrl = new DateMenuPopupController();
            newCtrl.setCalendarInverted(true, [stuck]);
            assertEqual(stuck.calendarOrder().join(','), 'displaysSection,calendar,date');

            newCtrl.setCalendarInverted(false, [stuck]);
            assertEqual(stuck.calendarOrder().join(','), 'date,calendar,displaysSection');
            assertEqual(stuck.displayOrder().join(','), 'events,clocks,weather');
        }],

        ['destroyed DateMenu / children clean up map entries cleanly', () => {
            const ctrl = new DateMenuPopupController();
            const dm = new DateMenuButton('ephemeral');
            ctrl.setWorldClocksVisible(false, [dm]);
            ctrl.setCalendarVisible(false, [dm]);
            ctrl.setCalendarInverted(true, [dm]);

            dm._clocksItem.destroy();
            dm._calendar.destroy();
            dm.destroy();

            // Must not throw when restoring after destruction
            ctrl.restoreAll([]);
        }],

        ['isDateMenuPopupActor detects DateMenuButton even mid-_init and ignores others', () => {
            const midInit = new DateMenuButton('mid', {initChildren: false});
            const ready = new DateMenuButton('ready');
            const other = new FakeActor('otherMenu');
            other._delegate = {sourceActor: new FakeActor('quickSettings')};

            assert(isDateMenuPopupActor(midInit.menuActor), 'detects mid-_init DateMenuButton');
            assert(isDateMenuPopupActor(ready.menuActor), 'detects initialized DateMenuButton');
            assert(!isDateMenuPopupActor(other), 'ignores non-DateMenu popup');
            assert(!isDateMenuPopupActor(new FakeActor('plain')), 'ignores plain actor');
        }],

        ['date-menu.js wires Main.panel positioning, uiGroup watcher, and cleanup', () => {
            const file = Gio.File.new_for_path(
                'modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/panel-menus/date-menu.js');
            const [, bytes] = file.load_contents(null);
            const src = new TextDecoder().decode(bytes);

            assert(src.includes('Main.panel?.statusArea?.dateMenu'),
                '#positionSet targets Main.panel dateMenu directly');
            assert(src.includes('collectDateMenus'),
                'date-menu.js collects all DateMenuButton instances');
            assert(src.includes('Main.uiGroup'),
                'date-menu.js watches Main.uiGroup for new DateMenus / DTP replacement');
            assert(src.includes('GLib.source_remove(this.#applyIdleId)'),
                'stop() cancels queued idle apply');
        }],
    ];
}
