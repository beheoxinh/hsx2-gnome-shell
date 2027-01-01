// Headless unit: run the real indicator including _init, _buildMenu and the
// native destroy signal. No Shell imports, clipboard access or main loop.
import GLib from 'gi://GLib';

const path = 'modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js';
const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
const fields = ['_entryItem', 'favoritesSeparator', 'historySeparator', 'clearMenuItem', 'emptyStateSection'];

async function fixture(cache = []) {
    const invalid = [], disconnected = [], cancelled = [], reads = [], listeners = [];
    const writes = [], timers = new Map();
    class Actor {
        constructor() {
            this.handlers = new Map();
            this.children = [];
            this.destroyed = false;
            this.actor = this;
        }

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

        add_child(child) { this.children.push(child); }
        insert_child_at_index(child, i) { this.children.splice(i, 0, child); }
        get_clutter_text() { return this; }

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
    class Registry {
        read() { return cache; }
        write(entries) { writes.push(entries); }
    }
    const mocks = {
        Shell: {Global: {get: () => ({display: {focusWindow: null}})}},
        setTimeout: fn => { timers.set(42, fn); return 42; },
        GObject: {registerClass: (_meta, cls) => cls}, PanelMenu: {Button},
        Clutter: {Actor, ActorAlign: {}}, Main: {uiGroup: new Actor()}, Registry, DialogManager: Actor,
        PopupMenu: {PopupBaseMenuItem: Actor, PopupSeparatorMenuItem: Actor, PopupMenuItem: Actor,
            PopupMenuSection: Actor, PopupSwitchMenuItem: Actor, arrowIcon: () => new Actor()},
        St: {Entry: Actor, ScrollView: Actor, BoxLayout: Actor, Button: Actor, Icon: Actor, Label: Actor,
            Bin: Actor, Side: {}, ClipboardType: {}},
        _: s => s, clearTimeout: id => { cancelled.push(id); timers.delete(id); },
    };
    const body = source.slice(source.indexOf('const CLIPBOARD_TYPE'), source.indexOf('export default class')) +
        source.slice(source.indexOf('const ClipboardIndicator ='));
    const Indicator = new Function(...Object.keys(mocks), `${body}\nreturn ClipboardIndicator;`)(...Object.values(mocks));
    const indicator = new Indicator();
    Object.assign(indicator, {
        _createHistoryLabel() {}, _loadSettings() {}, _updateTopbarLayout() {},
        _setupListener() { listeners.push('selection'); },
        _setupHistoryIntervalClearing() { listeners.push('timer'); }, _unbindShortcuts() {},
        _removeHistoryLabel() {}, _destroyNotifSource() {}, _closeImagePreview() {}, _keepFilesOfClosingApp() {},
    });
    const signals = {disconnect: id => disconnected.push(id)};
    indicator._init({settings: signals});
    // Flush the empty registry and _buildMenu().then() before ordinary teardown.
    await Promise.resolve();
    await Promise.resolve();
    if (!Array.isArray(cache))
        return {indicator, listeners, invalid};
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
    return {indicator, menuActors, invalid, disconnected, cancelled, reads, writes, timers};
}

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
    ];
}
