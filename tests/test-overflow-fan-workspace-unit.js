// Unit: real fan timers, open/update, menu drain, row callbacks and activation.
// Only the stage, geometry, St, Shell app icons and GLib clock are fakes.
import GLib from 'gi://GLib';

const [, bytes] = GLib.file_get_contents('modules/alienware-dash-to-panel@hsx2coder/overflowFan.js');
const source = new TextDecoder().decode(bytes);
const start = source.indexOf('function _isSafeActor(');
const end = source.lastIndexOf('\n  },');
const overlay = source.slice(start, end + 4).replace('export const OverflowFanOverlay', 'const OverflowFanOverlay') + ')';

class Actor {
    visible = true;
    handlers = new Map();
    clutter_text = {};
    connect(name, cb) {
        if (!this.handlers.has(name)) this.handlers.set(name, []);
        this.handlers.get(name).push(cb);
    }
    emit(name, ...args) {
        for (const cb of this.handlers.get(name) ?? []) cb(this, ...args);
    }
    destroy() { this.emit('destroy'); }
    get_transformed_position() { return [40, 0]; }
    get_transformed_size() { return [40, 40]; }
    add_child() {}
    set_child() {}
    set_x_align() {}
    set_y_align() {}
    set_position() {}
    set_size() {}
    show() { this.visible = true; }
    hide() { this.visible = false; }
}

function fixture() {
    const timers = new Map(), calls = [], menus = [];
    let next = 0;
    const clock = {
        timeout_add(_priority, ms, fire) { timers.set(++next, {ms, fire}); return next; },
        source_remove(id) { timers.delete(id); },
    };
    function tick(ms) {
        const entry = [...timers].find(([, t]) => t.ms === ms);
        if (!entry) throw new Error(`No ${ms}ms timeout`);
        timers.delete(entry[0]);
        entry[1].fire();
    }
    const Clutter = {get_current_event: () => null, ActorAlign: {}, TextDirection: {}, BinLayout: class {}, ModifierType: {},
        EventType: {KEY_PRESS: 1, TOUCH_BEGIN: 2}, KEY_Return: 42, EVENT_STOP: 1};
    const St = {Widget: Actor, Button: Actor, BoxLayout: Actor, Label: Actor, Bin: Actor};
    const Menu = new Function('St', 'Clutter', 'GLib', 'Pango', 'SETTINGS', 'Main', 'Utils', `
        const GObject = {registerClass: (_, cls) => cls};
        const BoxPointer = {PopupAnimation: {NONE: 0}};
        const sharpenText = () => {}, shellRadius = () => 0, offerGlass = () => {};
        const logError = e => { throw e; };
        ${overlay}
        return OverflowFanOverlay;
    `)(St, Clutter, clock, {EllipsizeMode: {}}, {get_int: () => 10, get_string: () => 'ACTIVATE'},
        {modalCount: 0}, {addChrome() {}, DisplayWrapper: {getScreen: () => ({})},
            stopAnimations() {}, GlobalSignalsHandler: class {destroy() {}}});
    const handlers = new Map();
    const signals = {
        add(...entries) { for (const [, name, cb] of entries) handlers.set(name, cb); },
        destroy() { handlers.clear(); },
    };
    const resize = size => {
        fan._resolveFanIconSize = () => size;
        handlers.get('changed::taskbar-overflow-fan-icon-size')();
    };
    const fan = Object.assign(new Menu(), {
        _signalsHandler: signals,
        _panel: {monitor: {x: 0, y: 0, width: 1920, height: 1080}},
        _itemsLayer: new Actor(), _rows: [], _items: [], opened: false,
        _resolveFanIconSize: () => 32, _getSizeMetrics: () => ({}),
        _installStageCapture() {}, _disconnectStageCapture() {},
        _renderLayout() {
            this._clearRows();
            this._rows = this._items.map((item, index) => {
                const row = this._buildFanRow(item, 'LEFT');
                row._itemIndex = index;
                return row;
            });
        },
        _openSecondaryMenu(row, item) { menus.push(item.appIcon); },
        close() { this.cancelOpen(); this.opened = false; },
    });
    const app = {get_id: () => 'browser.desktop', create_icon_texture: () => new Actor()};
    const item = name => ({app, label: 'Browser', isRunning: true, isFocused: false,
        window: null, isLauncher: false, appIcon: {activate() { calls.push(name); }}});
    const a = item('A'), b = item('B'), back = item('new A');
    const pill = Object.assign(new Actor(), {hover: true, _items: [a]});
    const params = () => ({anchorActor: pill, items: pill._items});
    return {a, b, back, fan, pill, params, tick, calls, timers, menus, resize};
}

// Use the taskbar's actual notify::hover handler, not a copy of request parameters.
function hoverChevron(h, side) {
    const [, data] = GLib.file_get_contents('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');
    const text = new TextDecoder().decode(data);
    const begin = text.indexOf('const makeChevronBtn =');
    const code = text.slice(begin, text.indexOf('\n    }', begin) + 6);
    const make = new Function('St', 'Clutter', 'side', `${code}; return makeChevronBtn(side);`);
    const bar = {_fanHoverOpenEnabled: true, overflowFan: h.fan, _getFanTriggerSide: s => s,
        _getPageSnapHiddenFanItems: s => s === side ? h.pill._items : []};
    const btn = make.call(bar, {Label: Actor, Widget: Actor, BoxLayout: Actor, Button: Actor},
        {ActorAlign: {}, BinLayout: class {}}, side);
    btn.hover = true;
    btn.emit('notify::hover');
    return btn;
}

export function run({assertEqual: eq}) {
    return [
        ['unit: Page Snap START/END hover fetches live items after a workspace change within 200ms', () => {
            for (const side of ['START', 'END']) {
                const h = fixture();
                const anchor = hoverChevron(h, side);
                h.pill._items = [h.b];
                h.tick(200);
                eq(h.fan._triggerActor, anchor);
                h.fan._rows[0].emit('clicked');
                eq(h.calls.join(), 'B');
            }
        }],
        ['unit: Page Snap hover ignores an empty new page and cancels on leave', () => {
            const h = fixture();
            hoverChevron(h, 'END');
            h.pill._items = [];
            h.tick(200);
            eq(h.fan.opened, false);
            eq(h.timers.size, 0);
            h.pill._items = [h.b];
            const btn = hoverChevron(h, 'END');
            btn.hover = false;
            btn.emit('notify::hover');
            eq(h.timers.size, 0);
        }],
        ['unit: delayed chevrons never fetch data after overlay or anchor teardown', () => {
            for (const state of ['destroyed', 'hidden', 'disposed']) {
                const h = fixture();
                const btn = new Actor();
                let reads = 0;
                h.fan.requestOpen({anchorActor: btn, items: [h.a], getItems() { reads++; return [h.b]; }}, 200);
                if (state === 'destroyed') h.fan._destroyed = true;
                if (state === 'hidden') btn.visible = false;
                if (state === 'disposed') btn._isDestroyed = true;
                h.tick(200);
                eq(reads, 0);
                eq(h.timers.size, 0);
                eq(h.fan._openTimerId, 0);
                eq(h.fan.opened, false);
            }
        }],
        ['unit: resizing icons while a menu owns A must preserve deferred B or an empty list', () => {
            for (const empty of [false, true]) {
                const h = fixture();
                h.fan.enable();
                h.fan.open(h.params());
                h.fan._activeMenu = {close() {}, destroy() {}};
                h.fan.updateItems(empty ? [] : [h.b]);
                h.resize(48);
                eq(h.fan._items[0], h.a);
                h.fan._closeActiveMenu();
                eq(h.fan._pendingItems, null);
                eq(h.fan.opened, !empty);
                if (!empty) {
                    eq(h.fan._fanIconSize, 48);
                    h.fan._rows[0].emit('clicked');
                    eq(h.calls.join(), 'B');
                }
            }
        }],
        ['unit: icon resize without pending data honors open and closing state', () => {
            const h = fixture();
            h.fan.enable();
            h.fan.open(h.params());
            const first = h.fan._rows[0];
            h.resize(32);
            eq(h.fan._rows[0], first);
            h.resize(48);
            eq(h.fan._fanIconSize, 48);
            eq(h.fan._rows[0]._item, h.a);
            h.fan._closing = true;
            h.resize(64);
            eq(h.fan._fanIconSize, 48);
            h.fan._closing = false;
            h.fan._destroyed = true;
            h.resize(64);
            eq(h.fan._fanIconSize, 48);
        }],
        ['unit: pending hover reads the current hidden apps, including hide and show within 180ms', () => {
            for (const hideFirst of [true, false]) {
                const h = fixture();
                h.fan.requestOpen(h.params(), 180);
                if (hideFirst) {
                    h.pill.visible = false;
                    h.pill._items = [];
                    h.pill.visible = true;
                }
                h.pill._items = [h.b];
                h.tick(180);
                eq(h.fan.opened, true);
                eq(h.fan._openedByHover, true);
                h.fan._rows[0].emit('clicked');
                eq(h.calls.join(), 'B');
            }
        }],
        ['unit: pending hover stays closed when pill loses all entries', () => {
            const h = fixture();
            h.fan.requestOpen(h.params(), 180);
            h.pill._items = [];
            h.tick(180);
            eq(h.fan.opened, false);
        }],
        ['unit: cancelled hover, disposed pill and non-stack anchors', () => {
            const h = fixture();
            h.fan.requestOpen(h.params(), 180);
            h.fan.cancelOpen();
            eq(h.timers.size, 0);
            h.fan.requestOpen(h.params(), 180);
            h.pill._isDestroyed = true;
            h.tick(180);
            eq(h.fan.opened, false);
            h.fan.requestOpen({anchorActor: new Actor(), items: [h.b]}, 200);
            h.tick(200);
            eq(h.fan._items[0], h.b);
        }],
        ['unit: open fan dispatches click to the new delegate even with identical visual fingerprint', () => {
            const h = fixture();
            h.fan.open(h.params());
            h.fan.updateItems([h.b]);
            h.fan._rows[0].emit('clicked');
            eq(h.calls.join(), 'B');
        }],
        ['unit: menu defers A → B → A then keyboard activates the replacement, not the old A', () => {
            const h = fixture();
            h.fan.open(h.params());
            const row = h.fan._rows[0];
            row.has_key_focus = () => true;
            h.fan._activeMenu = {close() {}, destroy() {}};
            h.fan.updateItems([h.b]);
            h.fan.updateItems([h.back]);
            eq(h.fan._rows[0], row);
            eq(row._item, h.a);
            h.fan._closeActiveMenu();
            eq(h.fan._pendingItems, null);
            eq(h.fan._rows[0], row, 'same visual row keeps key focus');
            h.fan._onStageCapturedEvent({type: () => 1, get_key_symbol: () => 42, get_state: () => 0});
            eq(h.calls.join(), 'new A');
        }],
        ['unit: deferred touch and popup handlers follow the latest delegate without rebuilding the row', () => {
            const h = fixture();
            h.fan.open(h.params());
            const row = h.fan._rows[0];
            row.emit('touch-event', {type: () => 2});
            h.fan.updateItems([h.b]);
            eq(h.fan._rows[0], row);
            h.tick(500);
            row.emit('popup-menu');
            const press = button => row.emit('button-press-event', {get_button: () => button, get_state: () => 0});
            press(3);
            eq(h.menus.length, 3);
            for (const icon of h.menus) eq(icon, h.b.appIcon);
            press(2);
            eq(h.calls.join(), 'B');
        }],
        ['unit: equal text and ids cannot reuse a different app, window or launcher contract', () => {
            for (const field of ['app', 'window', 'isLauncher']) {
                const h = fixture();
                if (field === 'app') h.b.app = {...h.a.app};
                if (field === 'window') {
                    h.a.window = {get_id: () => 7};
                    h.b.window = {get_id: () => 7};
                }
                if (field === 'isLauncher') h.b.isLauncher = true;
                h.fan.open(h.params());
                const row = h.fan._rows[0];
                h.fan.updateItems([h.b]);
                eq(h.fan._rows[0] !== row, true, field);
                eq(h.fan._rows[0]._iconBox.window, h.b.window);
                eq(h.fan._rows[0]._iconBox.app, h.b.app);
                eq(h.fan._rows[0]._iconBox.isLauncher, h.b.isLauncher);
            }
        }],
        ['unit: unchanged delegate deduplicates, while a different window id rebuilds and cancels touch', () => {
            const h = fixture();
            h.fan.open(h.params());
            const row = h.fan._rows[0];
            h.fan.updateItems([{...h.a}]);
            eq(h.fan._rows[0], row);
            row.emit('touch-event', {type: () => 2});
            eq(h.timers.size, 1);
            h.b.window = {get_id: () => 55};
            h.fan.updateItems([h.b]);
            eq(h.timers.size, 0);
            eq(h.fan._rows[0]._item, h.b);
        }],
    ];
}
