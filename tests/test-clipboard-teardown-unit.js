// Headless unit: run the real indicator including _init, _buildMenu and the
// native destroy signal. No Shell imports, clipboard access or main loop.
import GLib from 'gi://GLib';

const path = 'modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js';
const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
const fields = ['_entryItem', 'favoritesSeparator', 'historySeparator', 'clearMenuItem', 'emptyStateSection'];

async function fixture(cache = [], settingValues = {}) {
    const invalid = [], disconnected = [], cancelled = [], reads = [], listeners = [];
    const writes = [], timers = new Map(), intervals = new Map(), bindings = new Set();
    let settingsChanged = null;
    class Actor {
        constructor() {
            this.handlers = new Map();
            this.children = [];
            this.destroyed = false;
            this.actor = this;
            this.visible = true;
            this.styles = new Set();
        }

        add_style_class_name(name) { this.styles.add(name); }
        remove_style_class_name(name) { this.styles.delete(name); }
        has_style_class_name(name) { return this.styles.has(name); }
        destroy_all_children() {}

        connect(signal, fn) {
            if (!this.handlers.has(signal))
                this.handlers.set(signal, []);
            this.handlers.get(signal).push(fn);
            return fn;
        }

        disconnect(fn) {
            if (this.destroyed)
                invalid.push('disconnect after destroy');
            for (const handlers of this.handlers.values()) {
                const i = handlers.indexOf(fn);
                if (i !== -1) {
                    handlers.splice(i, 1);
                    return;
                }
            }
            invalid.push('disconnect unknown id');
        }

        add_child(child) { this.children.push(child); child.parent = this; }
        insert_child_at_index(child, i) { this.children.splice(i, 0, child); child.parent = this; }
        remove_child(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; }
        get_parent() { return this.parent ?? null; }
        contains(child) { return this.children.includes(child); }
        _getMenuItems() { return []; }
        disconnectObject() {}
        get_clutter_text() { return this; }
        set_text(text) { this.texts = [...this.texts ?? [], text]; }

        // GJS can log a critical without throwing. Record it outside the
        // indicator so that catch (_) {} cannot hide the invalid operation.
        destroy() {
            if (this.destroyed) {
                invalid.push(this.name);
                return;
            }
            this.dispose();
        }

        dispose() {
            for (const fn of this.handlers.get('destroy') ?? [])
                fn(this);
            this.handlers.clear();
            for (const child of this.children)
                child.dispose();
            this.destroyed = true;
        }
    }
    class Button extends Actor {
        _init() {
            this.menu = new Actor();
            this.menu.box = new Actor();
            this.menu.addMenuItem = item => this.menu.box.add_child(item);
        }
    }
    class Switch extends Actor {
        constructor(_label, state) {
            super();
            this.state = state;
        }

        toggle() {
            this.state = !this.state;
            for (const fn of this.handlers.get('toggled') ?? [])
                fn(this);
        }

        setToggleState(state) { this.state = state; }
    }
    class Registry {
        read() { return cache; }
        write(entries) { writes.push(entries); }
    }
    const mocks = {
        Shell: {Global: {get: () => ({display: {focusWindow: null}})}, ActionMode: {}},
        setTimeout: fn => { timers.set(42, fn); return 42; },
        setInterval: fn => { intervals.set(43, fn); return 43; },
        clearInterval: id => intervals.delete(id),
        GObject: {registerClass: (_meta, cls) => cls}, PanelMenu: {Button},
        PrefsFields: new Proxy({}, {get: (_target, key) => key}),
        Meta: {KeyBindingFlags: {}},
        Clutter: {Actor, ActorAlign: {}}, Registry, DialogManager: Actor,
        Main: {uiGroup: new Actor(), wm: {
            addKeybinding: name => bindings.add(name),
            removeKeybinding: name => bindings.delete(name),
        }},
        PopupMenu: {PopupBaseMenuItem: Actor, PopupSeparatorMenuItem: Actor, PopupMenuItem: Actor,
            PopupMenuSection: Actor, PopupSwitchMenuItem: Switch, arrowIcon: () => new Actor(),
            Ornament: {DOT: 1}},
        St: {Entry: Actor, ScrollView: Actor, BoxLayout: Actor, Button: Actor, Icon: Actor, Label: Actor,
            Bin: Actor, Side: {}, ClipboardType: {}},
        _: s => s, clearTimeout: id => { cancelled.push(id); timers.delete(id); },
    };
    const body = source.slice(source.indexOf('const CLIPBOARD_TYPE'), source.indexOf('export default class')) +
        source.slice(source.indexOf('const ClipboardIndicator ='));
    const Indicator = new Function(...Object.keys(mocks), `${body}\nreturn ClipboardIndicator;`)(...Object.values(mocks));
    const signals = {
        connect: (_name, fn) => { settingsChanged = fn; return 7; },
        disconnect: id => disconnected.push(id),
        get_boolean: key => settingValues[key] ?? false,
        get_int: key => settingValues[key] ?? 0,
        set_int: (key, value) => { settingValues[key] = value; },
        get_strv: () => [],
    };
    // Every call shares one evaluation of the module, like a re-enable in one
    // Shell session does.
    const construct = () => {
        const instance = new Indicator();
        Object.assign(instance, {
            _createHistoryLabel() {}, _updateTopbarLayout() {},
            _setupListener() { listeners.push('selection'); },
            _setupHistoryIntervalClearing() { listeners.push('timer'); },
            _removeHistoryLabel() {}, _destroyNotifSource() {}, _closeImagePreview() {},
            _keepFilesOfClosingApp() {},
        });
        instance._init({settings: signals});
        return instance;
    };
    const rebuild = async () => {
        const next = construct();
        await Promise.resolve();
        await Promise.resolve();
        return next;
    };
    const indicator = construct();
    const changeSettings = values => {
        Object.assign(settingValues, values);
        return settingsChanged();
    };
    const common = {indicator, listeners, invalid, disconnected, timers, intervals, bindings,
        writes, changeSettings, rebuild};
    // Flush the empty registry and _buildMenu().then() before ordinary teardown.
    await Promise.resolve();
    await Promise.resolve();
    if (!Array.isArray(cache))
        return common;
    indicator._settingsChangedId = 7;
    indicator.selection = signals;
    indicator._selectionOwnerChangedId = 8;
    indicator._setFocusOnOpenTimeout = 9;
    indicator._abandonRead = value => reads.push(value);
    const menuActors = fields.map(key => {
        const actor = indicator[key];
        actor.name = key;
        return actor;
    });
    return {...common, menuActors, cancelled, reads};
}

// A registry read that stays pending until the test resolves it.
async function buildingFixture(settingValues) {
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    const t = await fixture(pending, settingValues);
    t.finishBuild = async () => {
        resolve([]);
        await pending;
        await Promise.resolve();
        await Promise.resolve();
    };
    return t;
}

// The two menu sections as GNOME's PopupMenuSection behaves for moving items.
function menuSections(indicator) {
    const section = () => {
        const box = {
            children: [],
            remove_child(child) {
                this.children.splice(this.children.indexOf(child), 1);
                child.parent = null;
            },
        };
        return {
            box,
            _getMenuItems: () => [...box.children],
            disconnectObject() {},
            addMenuItem(item, position) {
                box.children.splice(position, 0, item);
                item.parent = box;
            },
            moveMenuItem(item, position) {
                box.remove_child(item);
                this.addMenuItem(item, position);
            },
        };
    };
    indicator.historySection = section();
    indicator.favoritesSection = section();
}

// Items are added oldest first, as the indicator keeps them.
function menuItems(indicator, names) {
    const destroyed = [];
    const items = names.map(name => {
        const item = {
            entry: {name, favorite: false, isFavorite() { return this.favorite; }, isImage: () => false},
            clipContents: name,
            currentlySelected: false,
            radioGroup: indicator.clipItemsRadioGroup,
            active: false,
            menu: {close() {}},
            get actor() { return this; },
            get_parent() { return this.parent; },
            disconnectObject() {},
            setOrnament() {},
            destroy() { destroyed.push(name); },
        };
        indicator.clipItemsRadioGroup.push(item);
        indicator.historySection.addMenuItem(item, 0);
        return item;
    });
    return {items, destroyed};
}

const names = list => list.map(item => item.entry.name).join();

const privateView = i => JSON.stringify({
    switch: i.privateModeMenuItem.state,
    style: i.hbox.has_style_class_name('private-mode'),
    history: i.scrollViewMenuSection.actor.visible,
    favorites: i.scrollViewFavoritesMenuSection.actor.visible,
    topbar: i._buttonText.texts?.at(-1),
});
const hidden = JSON.stringify({switch: true, style: true, history: false, favorites: false,
    topbar: '...'});

const textEntry = text => ({isText: () => true, isImage: () => false, getStringValue: () => text});

function mockRefresh(t) {
    const events = [];
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    Object.assign(t.indicator, {
        _getClipboardContent() { events.push('read'); return pending; },
        _addEntry(entry) { events.push('add'); this.clipItemsRadioGroup.push({entry}); },
        _removeOldestEntries() {}, _showNotification() {}, _blinkIcon() {},
        _showElements() {}, _selectMenuItem() {},
    });
    return {events, resolve};
}

export function run({assert, assertEqual}) {
    function cleaned(t, expectedTimers = '9', expectedReads = '[null]') {
        assertEqual(t.indicator.menu.box.handlers.get('destroy')?.length ?? 0, 0, 'box handler released');
        assertEqual(t.invalid.join(', '), '', 'attempted destroy on disposed actors');
        assert(t.menuActors.every(a => a.destroyed), 'detached actors must also be destroyed');
        assert(fields.every(k => !t.indicator[k]) && !t.indicator.searchEntry, 'released menu references');
        assertEqual(t.disconnected.sort().join(), '7,8', 'settings and selection disconnected once');
        assertEqual(t.cancelled.join(), expectedTimers, 'cancelled exactly the active timers');
        assertEqual(JSON.stringify(t.reads), expectedReads, 'only outstanding reads abandoned once');
    }
    return [
        ['Shell destroys three attached menu items before the indicator at logout', async () => {
            const t = await fixture();
            const {indicator, menuActors: [entry, , history, clear]} = t;
            // Search, history separator and clear are attached; favorites and
            // empty state are detached. Native disposal bypasses JS destroy().
            for (const actor of [entry, history, clear])
                indicator.menu.box.add_child(actor);
            indicator.menu.box.dispose();
            indicator.dispose();
            cleaned(t);
        }],
        ['normal disable releases detached actors and survives repeated teardown', async () => {
            const t = await fixture();
            t.indicator.destroy(); // JS teardown followed by the native signal
            t.indicator._teardown();
            cleaned(t);
        }],
        ['late registry result after native destroy cannot restart listeners or add actors', async () => {
            let resolve;
            const pending = new Promise(done => { resolve = done; });
            const {indicator, listeners} = await fixture(pending);
            indicator.dispose();
            resolve([]);
            await pending;
            await Promise.resolve();
            assert(fields.every(k => !indicator[k]), 'late cache read rebuilt the menu');
            assertEqual(listeners.length, 0, 'late completion restarted selection or timer');
        }],
        ['unit: dispose menu box while registry is pending and the indicator is still alive', async () => {
            let resolve;
            const pending = new Promise(done => { resolve = done; });
            const {indicator, listeners, invalid} = await fixture(pending);
            const box = indicator.menu.box;
            box.dispose();
            resolve([]);
            await pending;
            await Promise.resolve();
            assert(!indicator._destroyed, 'the button has not been destroyed');
            assert(!box.children.length && fields.every(key => !indicator[key]), 'built rows on disposed box');
            assertEqual(listeners.length, 0, 'activated listeners after menu disposal');
            indicator.dispose();
            assertEqual(invalid.length, 0, 'disconnected a disposed box');
        }],
        ['unit: dispose child during a read; no history replacement, actor calls or retry', async () => {
            const t = await fixture();
            const i = t.indicator;
            const {events, resolve} = mockRefresh(t);
            i._pendingHistory = [{}]; // history still lazy, radio group empty
            const reading = i._refreshIndicator();
            await i._refreshIndicator(); // queues another selection and a timeout
            assertEqual(t.timers.size, 1);
            const abandon = i._abandonRead;
            i._abandonRead = value => { t.reads.push(value); abandon(value); };
            t.menuActors[0].dispose();
            resolve({equals: () => false});
            await reading;
            assert(!i._destroyed, 'the indicator still owns other detached rows');
            assertEqual(t.writes.length, 0, 'late result replaced lazy history');
            assertEqual(events.join(), 'read', 'no insertion or retry');
            assert(!i._refreshPending && !i._refreshInProgress && !i._abandonRead, 'pending read released');
            assertEqual(t.timers.size, 0, 'read watchdog released');
            await i._refreshIndicator();
            assertEqual(events.join(), 'read', 'no new read from later selection');
            i.dispose();
            cleaned(t, '42,9');
        }],
        ['unit: menu disposal between race resolution and refresh continuation rejects a settled result', async () => {
            const t = await fixture();
            const {events, resolve} = mockRefresh(t);
            const reading = t.indicator._refreshIndicator();
            const abandon = t.indicator._abandonRead;
            t.indicator._abandonRead = value => { t.reads.push(value); abandon(value); };
            resolve({equals: () => false});
            await Promise.resolve(); // Promise.race already won, abandonment is too late
            t.indicator.menu.box.dispose();
            await reading;
            assertEqual(t.writes.length, 0, 'settled result replaced history');
            assertEqual(events.join(), 'read');
            t.indicator.dispose();
            cleaned(t);
        }],
        ['unit: live read keeps history and an already queued write survives menu disposal', async () => {
            const t = await fixture();
            const i = t.indicator;
            const {events, resolve} = mockRefresh(t);
            const old = {equals: () => false}, latest = {equals: () => false};
            i._pendingHistory = [old];
            const reading = i._refreshIndicator();
            resolve(latest);
            await reading;
            i.menu.box.dispose();
            await i._refreshIndicator();
            assertEqual(t.writes.length, 1);
            assert(t.writes[0][0] === old && t.writes[0][1] === latest, 'queued both entries');
            assertEqual(events.join(), 'read,add,add', 'no reads after box disposal');
            i.dispose();
            cleaned(t, '9', '[]');
        }],
        ['native teardown after detached separator and empty state were disposed', async () => {
            const t = await fixture();
            t.menuActors[1].dispose();
            t.menuActors[4].dispose();
            t.indicator.dispose();
            cleaned(t);
        }],
        ['unit: activating an item with paste-on-select moves it first without destroying it', async () => {
            const t = await fixture([], {PASTE_ON_SELECT: true, MOVE_ITEM_FIRST: true,
                OPEN_AT_CURSOR: true});
            const i = t.indicator;
            menuSections(i);
            const {items: [oldest], destroyed} = menuItems(i, ['a', 'b', 'c']);
            i._showElements = () => {};
            i._addEntry = () => {}; // a rebuild must show up as the destroy below
            t.writes.length = 0;
            i._onMenuItemSelectedAndMenuClose(oldest, false);
            assertEqual(destroyed.join(), '', 'the emitting item was destroyed in its own activate');
            assertEqual(names(i.clipItemsRadioGroup), 'b,c,a', 'history order, newest last');
            assertEqual(names(i.historySection._getMenuItems()), 'a,c,b', 'menu order, newest first');
            assertEqual(i._getCurrentlySelectedItem(), oldest, 'selection stays on the activated item');
            assertEqual(t.writes.map(w => w.map(e => e.name).join()).join('|'), 'b,c,a', 'one write');
            i.dispose();
        }],
        ['unit: pin and unpin hand the same item to the other section', async () => {
            const t = await fixture([]);
            const i = t.indicator;
            menuSections(i);
            const {items: [, b], destroyed} = menuItems(i, ['a', 'b', 'c']);
            i._showElements = () => {};
            i._addEntry = () => {}; // a rebuild must show up as the destroy below
            i._favoriteToggle(b);
            assertEqual(destroyed.join(), '', 'destroyed inside its own pin button emission');
            assertEqual(names(i.favoritesSection._getMenuItems()), 'b');
            assertEqual(names(i.historySection._getMenuItems()), 'c,a');
            i._favoriteToggle(b);
            assertEqual(names(i.favoritesSection._getMenuItems()), '');
            assertEqual(names(i.historySection._getMenuItems()), 'b,c,a');
            assertEqual(names(i.clipItemsRadioGroup), 'a,c,b');
            i.dispose();
        }],
        ['unit: shortcuts and settings wait for the menu, then use the current settings', async () => {
            const t = await buildingFixture({ENABLE_KEYBINDING: true});
            assertEqual(t.bindings.size, 0, 'shortcut reachable before the menu exists');
            await t.changeSettings({HISTORY_SIZE: 5});
            assertEqual(t.writes.length, 0, 'settings change acted on a menu that is not there');
            await t.finishBuild();
            assertEqual(t.bindings.size, 5, 'shortcuts bound once the menu is ready');
            t.indicator.dispose();
            assertEqual(t.bindings.size, 0, 'shortcuts released');
        }],
        ['unit: shortcuts disabled during the build are never bound', async () => {
            const t = await buildingFixture({ENABLE_KEYBINDING: true});
            await t.changeSettings({ENABLE_KEYBINDING: false});
            await t.finishBuild();
            assertEqual(t.bindings.size, 0);
            t.indicator.dispose();
        }],
        ['unit: disable during the build leaves no shortcut, signal, listener or timer', async () => {
            const t = await buildingFixture({ENABLE_KEYBINDING: true, CLEAR_HISTORY_ON_INTERVAL: true});
            t.indicator.dispose();
            await t.finishBuild();
            assertEqual(t.bindings.size, 0);
            assertEqual(t.disconnected.join(), '7', 'settings signal released');
            assertEqual(t.listeners.length, 0);
            assertEqual(t.timers.size + t.intervals.size, 0);
        }],
        ['unit: Shell disposing the menu releases the shortcuts of the living indicator', async () => {
            const t = await fixture([], {ENABLE_KEYBINDING: true});
            assertEqual(t.bindings.size, 5);
            t.indicator.menu.box.dispose();
            assertEqual(t.bindings.size, 0, 'a shortcut can still reach the disposed menu');
            t.indicator.dispose();
        }],
        ['unit: a menu rebuilt in private mode hides the history again', async () => {
            const settings = {SHOW_PRIVATE_MODE: true, TOPBAR_DISPLAY_MODE_ID: 1,
                TOPBAR_PREVIEW_SIZE: 20};
            const t = await fixture([textEntry('kept')], settings);
            t.indicator.privateModeMenuItem.toggle();
            assertEqual(privateView(t.indicator), hidden, 'switched on by hand');
            t.indicator.dispose(); // lock or disable
            const next = await t.rebuild();
            assertEqual(privateView(next), hidden, 'after the rebuild');

            // nothing was copied since, so the top bar gets the selected entry back
            next._ensureHistoryBuilt = next._showElements = () => {};
            next.clipItemsRadioGroup.push({currentlySelected: true, entry: textEntry('kept')});
            next.privateModeMenuItem.toggle();
            assertEqual(privateView(next), JSON.stringify({switch: false, style: false,
                history: true, favorites: true, topbar: 'kept'}), 'switched off after the rebuild');
            next.dispose();
        }],
        ['unit: a rebuilt menu with empty history still marks the button private', async () => {
            const settings = {SHOW_PRIVATE_MODE: true, TOPBAR_DISPLAY_MODE_ID: 1};
            const t = await fixture([], settings);
            t.indicator.privateModeMenuItem.toggle();
            t.indicator.dispose();
            const next = await t.rebuild();
            assertEqual(privateView(next), hidden);
            next.dispose();
        }],
        ['unit: private mode ends when its switch was hidden while there was no menu', async () => {
            const settings = {SHOW_PRIVATE_MODE: true};
            const t = await fixture([], settings);
            t.indicator.privateModeMenuItem.toggle();
            t.indicator.dispose();
            settings.SHOW_PRIVATE_MODE = false;
            const next = await t.rebuild();
            assertEqual(next.privateModeMenuItem.state, false, 'no way left to switch it off');
            assert(next.scrollViewMenuSection.actor.visible, 'history stays hidden');
            assert(!next.hbox.has_style_class_name('private-mode'));
            next.dispose();
        }],
        ['unit: countdown runs only while the built menu is open', async () => {
            const next = Math.ceil(Date.now() / 1000) + 90;
            const t = await buildingFixture({CLEAR_HISTORY_ON_INTERVAL: true, NEXT_HISTORY_CLEAR: next});
            const i = t.indicator;
            const toggle = open => i.menu.handlers.get('open-state-changed')[0](i.menu, open);
            toggle(true);
            i._updateIntervalTimer();
            assertEqual(t.intervals.size, 0, 'tick scheduled before the countdown label exists');
            toggle(false);
            await t.finishBuild();
            toggle(true);
            assertEqual(t.intervals.size, 1, 'open menu must tick');
            assert(/^1m \d+s$/.test(i.timerLabel.texts.at(-1)), 'label shows the time left');
            toggle(false);
            assertEqual(t.intervals.size, 0, 'closed menu must not tick');
            const label = i.timerLabel, painted = label.texts.length;
            i.menu.box.dispose();
            i.clearMenuItem?.dispose();
            i._updateIntervalTimer();
            i._startTimerLabelInterval();
            assertEqual(label.texts.length, painted, 'painted a disposed label');
            assertEqual(t.intervals.size, 0);
            i.dispose();
        }],
    ];
}
