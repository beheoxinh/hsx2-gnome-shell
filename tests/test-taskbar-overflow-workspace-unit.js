// Unit: the real Taskbar redisplay, descriptors, partition and pill methods.
// Only Shell's work queue, windows and actor edges are replaced.
import GLib from 'gi://GLib';
import * as logic from '../modules/alienware-dash-to-panel@hsx2coder/taskbarOverflowLogic.js';

const [, bytes] = GLib.file_get_contents('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');
const source = new TextDecoder().decode(bytes).replace(/^import [^;]*? from '[^']+'$/gm, '')
    .replace(/^export /gm, '');

function pill() {
    return {visible: false, _items: [], _countLabel: {}, _tile: {},
        _grid: {destroy_all_children() {}, layout_manager: {attach() {}}},
        get_preferred_width: () => [36, 36], get_preferred_height: () => [36, 36]};
}

function fixture(a, b, {group = true, mru = false, scale = 1, pins = '', vertical = false,
    running = true, icons = 0, slot = 40} = {}) {
    let active = 0;
    const apps = new Map();
    // A third, inactive workspace keeps otherwise idle favorites running globally.
    const idle = [...pins].filter(key => !a.includes(key) && !b.includes(key));
    let nextWindow = 1000;
    function makeWindow(name, ws, seq) {
        if (!apps.has(name)) {
            apps.set(name, {state: 1, get_id: () => name, get_name: () => name,
                create_icon_texture: () => ({}), get_windows: () => windows().filter(w => w.app === apps.get(name))});
        }
        return {app: apps.get(name), get_id: () => seq, get_stable_sequence: () => seq,
            get_workspace: () => workspaces[ws], get_title: () => name};
    }
    const spaces = [a, b, idle].map((names, ws) => Array.from(names,
        (name, i) => makeWindow(name, ws, 1 + ws * 100 + i)));
    const windows = () => spaces.flat();
    const interesting = app => spaces[active].filter(w => !app || app === w.app);
    const workspaces = spaces.map(wins => {
        const handlers = new Map();
        return {list_windows: () => wins, connect(key, cb) { handlers.set(key, cb); return key; },
            disconnect: key => handlers.delete(key), emit(key, win) { handlers.get(key)?.(this, win); }};
    });
    const tracker = {get_window_app: w => w.app};
    const laters = new Map();
    let serial = 0, deferred = false;
    const global = {display: {}, compositor: {get_laters: () => ({
        add(_phase, cb) { laters.set(++serial, cb); return serial; }, remove: id => laters.delete(id),
    })}};
    const deps = {
        ...logic, global, tracker, EventEmitter: class {}, St: {Widget: class {}},
        GObject: {registerClass: (_props, cls) => cls}, Dash: {DashItemContainer: class {}},
        AppFavorites: {getAppFavorites: () => ({getFavorites: () => Array.from(pins, key => apps.get(key))})},
        SETTINGS: {get_boolean: key => key === 'isolate-workspaces', get_int: () => 0},
        Utils: {getAllMetaWindows: windows, getScaleFactor: () => 1, findIndex: (arr, pred) => arr.findIndex(pred),
            DisplayWrapper: {getWorkspaceManager: () => ({get_active_workspace: () => workspaces[active]})}},
        AppIcons: {getInterestingWindows: interesting, getIconPadding: () => 0,
            isPortalPickerApp: () => false, isPortalPickerWindow: () => false},
        Shell: {AppState: {RUNNING: 1}}, Meta: {LaterType: {BEFORE_REDRAW: 1}}, GLib: {SOURCE_REMOVE: false},
        Main: {overview: {}, queueDeferredWork() { deferred = true; }},
    };
    const Taskbar = new Function(...Object.keys(deps), `${source}\nreturn Taskbar;`)(...Object.values(deps));
    const children = [];
    const box = {
        get_children: () => children.slice(), queue_relayout() {},
        insert_child_at_index(actor, i) { children.splice(i < 0 ? children.length : i, 0, actor); },
        insert_child_above(actor, sibling) {
            // Clutter inserts above a null sibling at the top (last child).
            children.splice(sibling ? children.indexOf(sibling) + 1 : children.length, 0, actor);
        },
        remove_child(actor) { children.splice(children.indexOf(actor), 1); },
    };
    const panel = {geom: {iconSize: 40, vertical}, monitor: {index: 0},
        sizeFunc: vertical ? 'get_preferred_height' : 'get_preferred_width',
        _taskbarWidthSettings: icons ? {mode: 'ICONS', icons} : {mode: 'PERCENT', percent: 45}};
    const start = pill(), end = pill();
    const fan = {opened: false, updateItems(items) { this.items = items; }, close() { this.opened = false; }};
    const bar = Object.assign(Object.create(Taskbar.prototype), {
        dtpPanel: panel, _box: box, _container: {queue_relayout() {}}, _signalsHandler: {}, _workId: 1,
        _hiddenAppsSettings: {get_strv: () => []}, isGroupApps: group, allowSplitApps: !group && !pins,
        showRunningApps: running, showFavorites: !!pins, usingLaunchers: false, iconSize: 40,
        _overflowMode: logic.OverflowMode.STACKED_FAN, _fanLayout: pins ? 'PINNED' : mru ? 'SPLIT' : 'SINGLE',
        _mruPriorityEnabled: mru, _mruSeq: new Map(), _mruCounter: 0,
        _appliedSqueezePad: null, _appliedSqueezeMargin: null,
        _prevChevronBtn: {}, _nextChevronBtn: {}, _railActor: {},
        _overflowPinsBtn: start, _overflowStackBtn: end, overflowFan: fan,
        _getTaskbarPosition() {}, _adjustIconSize() {}, _updateAppIcons() {},
        _updateHotkeysNumberOverlay() {}, _maybeUpdateScrollviewFade() {},
        _createAppItem(app, window, isLauncher) {
            const delegate = {app, window, isLauncher, icon: {}, connect() {},
                onWindowsChanged() { this._nWindows = interesting(app).length; }};
            delegate.onWindowsChanged();
            const signals = new Map();
            return {
                child: {_delegate: delegate, get_preferred_width: () => [0, slot],
                    get_preferred_height: () => [0, slot]}, visible: true,
                connect(name, cb) { signals.set(name, cb); return name; },
                disconnect(name) { signals.delete(name); },
                emit(name) { signals.get(name)?.(this); },
                // DashItemContainer reports natural width multiplied by scale_x.
                show(animate) { this.scale_x = this.scale_y = animate ? scale : 1; },
                slot,
                get_preferred_width() { return [0, this.slot * this.scale_x]; },
                get_preferred_height() { return [0, this.slot * this.scale_y]; },
                get_scale() { return [this.scale_x, this.scale_y]; },
                has_style_class_name: () => false,
                destroy() { this.emit('destroy'); box.remove_child(this); },
                animateOutAndDestroy() { this.animatingOut = true; },
            };
        },
    });
    function frame() {
        if (deferred) {
            deferred = false;
            bar._redisplay();
        }
        for (const [id, callback] of [...laters]) {
            laters.delete(id);
            callback();
        }
    }
    function settle() {
        frame();
        for (const actor of box.get_children()) {
            if (actor.animatingOut) actor.destroy();
            else if (actor.scale_x !== 1) {
                actor.scale_x = actor.scale_y = 1;
                actor.emit('notify::scale-x');
                actor.emit('notify::scale-y');
                actor.emit('transitions-completed');
            }
        }
        // Relayout at the same budget, as in the panel allocation path.
        if (panel._taskbarAvailableVarSize > 0 && bar._needsLayoutFor(panel._taskbarAvailableVarSize))
            bar._scheduleOverflowLayout();
        frame();
    }
    function switchTo(index) {
        active = index;
        bar._connectWorkspaceSignals();
        bar.handleIsolatedWorkspaceSwitch();
    }
    function focus(name, index = 0) {
        global.display.focus_window = spaces[active].filter(w => w.app.get_id() === name)[index];
        tracker.focus_app = global.display.focus_window.app;
        bar._onFocusWindowChanged();
    }
    const id = item => item.app.get_id();
    const row = visible => children.filter(c => !c.animatingOut && c.visible === visible)
        .map(c => id(c.child._delegate)).join('');
    panel._taskbarAvailableVarSize = bar.getWidthLimit(pins ? 356 : 267); // 160px or 120px
    bar._connectWorkspaceSignals();
    bar._queueRedisplay();
    settle();
    return {bar, start, end, panel, fan, focus, switchTo, frame, settle, spaces,
        visibleWindows: () => children.filter(c => !c.animatingOut && c.visible)
            .map(c => c.child._delegate.window?.get_id()).join(','),
        // Like changed::show-running-apps: setAttributes() then immediate redisplay.
        showRunning(value) { bar.showRunningApps = value; bar._redisplay(); },
        addWindows(names) {
            for (const name of names) {
                const win = makeWindow(name, active, ++nextWindow);
                spaces[active].push(win);
                workspaces[active].emit('window-added', win);
            }
        },
        closeLast() { const win = spaces[active].pop(); workspaces[active].emit('window-removed', win); },
        visible: () => row(true), hidden: () => row(false),
        items: (trigger = end) => trigger._items.map(id).join(''),
        open(trigger = end) { Object.assign(fan, {opened: true, _triggerActor: trigger, items: trigger._items}); },
    };
}

export function run({assertEqual: eq}) {
    function expectBar(h, before, visible, after) {
        eq(h.visible(), visible, 'icons in physical order');
        eq(h.hidden(), before + after, 'hidden actors');
        for (const [pill, expected] of [[h.start, before], [h.end, after]]) {
            eq(pill.visible, Boolean(expected), 'trigger visibility');
            eq(h.items(pill), expected, 'fan content');
            if (expected) eq(pill._countLabel.text, `+${expected.length}`);
        }
    }
    const cases = [
        ['unit: ungrouped favorites-only pin keeps window MRU over A→B→A without a separate launcher', () => {
            const h = fixture('XXX', 'U', {group: false, running: false, pins: 'X', mru: true, icons: 2});
            h.focus('X', 2);
            h.focus('X', 0);
            h.settle();
            h.switchTo(1);
            h.focus('U');
            h.settle();
            expectBar(h, '', 'X', '');
            h.switchTo(0);
            h.focus('X');
            h.settle();
            eq(h.visibleWindows(), '1,3', 'X3 is still live and was focused more recently than X2');
            eq(h.end._items.map(item => item.window.get_id()).join(','), '2');
            h.closeLast();
            h.settle();
            eq(h.visibleWindows(), '1,2', 'closed window must yield its slot to the remaining sibling');
            eq(h.end.visible, false);
            eq(h.bar._mruSeq.has('w:3'), false);
            eq(h.bar._mruSeq.has('w:1'), true);
        }],
        ['unit: switching running apps off prunes closed pinned windows without losing live siblings', () => {
            const h = fixture('XXX', 'U', {group: false, pins: 'X', mru: true, icons: 2});
            h.focus('X', 2);
            h.focus('X');
            h.settle();
            h.showRunning(false);
            h.settle();
            h.closeLast();
            h.settle();
            eq(h.visibleWindows(), '1,2');
            eq(h.bar._mruSeq.has('w:3'), false, 'closed pinned window must expire without running-app enumeration');
            eq(h.bar._mruSeq.has('w:1'), true, 'live sibling keeps its own rank');
            h.showRunning(true);
            h.settle();
            h.focus('X', 1);
            h.settle();
            h.showRunning(false);
            h.closeLast();
            h.settle();
            eq(h.visibleWindows(), '1');
            eq(h.bar._mruSeq.has('w:2'), false, 'a second toggle leaves no stale rank');
            for (let i = 0; i < 6; i++) {
                h.addWindows('X');
                h.settle();
                h.focus('X', 1);
                h.settle();
                h.closeLast();
                h.focus('X');
                h.settle();
            }
            eq(h.bar._mruSeq.size, 2, 'only live app X and window X1 have been focused');
        }],
        ['unit: focus never records window MRU keys when no window row can be shown', () => {
            const h = fixture('XY', 'U', {group: false, running: false});
            h.focus('X');
            eq(h.bar._mruSeq.has('X'), true, 'app rank is still tracked');
            eq([...h.bar._mruSeq.keys()].some(key => key.startsWith('w:')), false,
                'neither running apps nor favorites are shown, so no window row exists');
        }],
        ['unit: labels settle to their final width after a window-added animation at fixed allocation', () => {
            const h = fixture('', '', {group: false, slot: 100, scale: 0.1});
            h.addWindows('ABCD');
            h.frame();
            eq(h.bar._getTaskbarIcons().length, 4);
            eq(h.bar._getTaskbarIcons()[0].get_preferred_width()[1], 10, 'new icon during scale-in');
            h.settle();
            eq(h.bar._getTaskbarIcons()[0].get_preferred_width()[1], 100);
            eq(h.panel._taskbarAvailableVarSize, 120);
            expectBar(h, '', 'A', 'BCD');
        }],
        ['unit: an ungrouped workspace switch shows its full labels without entrance animation', () => {
            const h = fixture('U', 'ABCD', {group: false, slot: 100, scale: 0.1});
            h.switchTo(1);
            h.frame();
            eq(h.bar._getTaskbarIcons()[0].get_preferred_width()[1], 100, 'switching does not animate window rows');
            h.settle();
            expectBar(h, '', 'A', 'BCD');
        }],
        ['unit: a newly running grouped app also reserves its styled width beyond the base slot', () => {
            const h = fixture('', '', {slot: 52, scale: 0.1});
            h.addWindows('ABCD');
            h.frame();
            h.settle();
            expectBar(h, '', 'A', 'BCD');
        }],
        ['unit: PINNED at 45% moves a workspace-only running favorite into the idle fan and back', () => {
            const h = fixture('PXYZT', 'UVWT', {pins: 'PQ', mru: true});
            h.focus('P');
            h.settle();
            eq(h.panel._taskbarAvailableVarSize, 160);
            expectBar(h, 'Q', 'PX', 'YZT');
            h.open(h.start);
            h.switchTo(1);
            h.focus('U');
            h.settle();
            expectBar(h, 'PQ', 'UV', 'WT');
            if (h.fan.opened) eq(h.fan.items.map(i => i.app.get_id()).join(''), 'PQ');
            h.switchTo(0);
            h.focus('P');
            h.settle();
            expectBar(h, 'Q', 'PX', 'YZT');
        }],
        ['unit: PINNED with animated icons keeps room for both triggers after switching back', () => {
            const h = fixture('PXYZT', 'U', {pins: 'PQ', mru: true, scale: 0.1});
            expectBar(h, 'Q', 'PX', 'YZT');
            h.switchTo(1);
            h.settle();
            expectBar(h, '', 'PQU', '');
            h.switchTo(0);
            h.settle();
            expectBar(h, 'Q', 'PX', 'YZT');
        }],
        ['unit: PINNED at 45% retains the preferred running icon when its workspace is inactive', () => {
            const h = fixture('PXYZT', 'U', {pins: 'PQ', mru: true});
            h.focus('Z');
            h.focus('P');
            h.settle();
            expectBar(h, 'Q', 'PZ', 'XYT');
            h.switchTo(1);
            h.focus('U');
            h.settle();
            expectBar(h, '', 'PQU', '');
            h.switchTo(0);
            h.focus('P');
            h.settle();
            expectBar(h, 'Q', 'PZ', 'XYT');
        }],
        ['unit: vertical taskbar uses full slots after switching during icon scale-in', () => {
            const h = fixture('U', 'XYZT', {scale: 0.1, vertical: true});
            h.switchTo(1);
            h.settle();
            expectBar(h, '', 'XY', 'ZT');
        }],
        ['unit: a previously hidden shared icon reappears and hides again on return', () => {
            const h = fixture('XYZT', 'Z');
            expectBar(h, '', 'XY', 'ZT');
            h.switchTo(1);
            h.settle();
            expectBar(h, '', 'Z', '');
            h.switchTo(0);
            h.settle();
            expectBar(h, '', 'XY', 'ZT');
        }],
        ['unit: workspace change during zero allocation is applied once the old budget returns', () => {
            const h = fixture('U', 'XYZT');
            h.panel._taskbarAvailableVarSize = 0;
            h.switchTo(1);
            h.frame();
            h.panel._taskbarAvailableVarSize = 120;
            h.settle();
            expectBar(h, '', 'XY', 'ZT');
        }],
        ['unit: grouped icons settle to the same slot count after a short workspace and back', () => {
            const h = fixture('ABCDE', 'U', {scale: 0.1});
            eq(h.visible(), 'AB');
            eq(h.items(), 'CDE');
            h.open();
            h.switchTo(1);
            h.settle();
            eq(h.visible(), 'U');
            eq(h.fan.opened, false);
            h.switchTo(0);
            h.settle();
            eq(h.visible(), 'AB', '120px holds two 40px icons and the fan');
            eq(h.hidden(), 'CDE');
            eq(h.end._countLabel.text, '+3');
            eq(h.items(), 'CDE');
        }],
        ['unit: outgoing actors do not shift new icons ahead of surviving ones', () => {
            const h = fixture('ASOT', 'SNT');
            h.switchTo(1);
            h.settle();
            eq(h.visible(), 'SNT', 'physical order after removing A and O');
            eq(h.end.visible, false);
        }],
        ['unit: ungrouped windows of one app keep separate MRU ranks and release only the closed window', () => {
            const h = fixture('XXXT', 'U', {group: false, mru: true});
            // Seed each window so the unfocused sibling is not using an app fallback.
            h.focus('X', 1);
            h.focus('X', 2);
            h.focus('X', 0);
            h.settle();
            const hiddenIds = () => h.end._items.map(item => item.window.get_id()).join(',');
            eq(hiddenIds(), '2,4');
            h.switchTo(1);
            h.focus('U');
            h.settle();
            h.switchTo(0);
            h.focus('X');
            h.settle();
            eq(hiddenIds(), '2,4', 'two X windows must not share an app-level rank');
            h.closeLast();
            h.closeLast();
            h.settle();
            eq(h.bar._mruSeq.has('X'), true);
            eq(h.bar._mruSeq.has('w:3'), false);
            eq(h.bar._mruSeq.has('w:1'), true);
        }],
        ['unit: ICONS budget tracks settled extra width without admitting a third icon', () => {
            const h = fixture('U', 'ABCDE', {scale: 0.1});
            h.panel._taskbarWidthSettings = {mode: 'ICONS', icons: 2};
            h.switchTo(1);
            h.frame();
            h.settle();
            eq(h.bar.getWidthLimit(800), 120);
            expectBar(h, '', 'AB', 'CDE');
            h.bar._getTaskbarIcons()[0].slot = 52;
            h.focus('A');
            h.settle();
            eq(h.bar.getWidthLimit(800), 132, 'retain measured extra width after the animation');
            h.panel._taskbarAvailableVarSize = 132;
            h.settle();
            expectBar(h, '', 'AB', 'CDE');
        }],
        ['unit: an existing hidden icon can move ahead of a live sibling during exit animation', () => {
            const h = fixture('ASOT', 'TSN');
            h.switchTo(1);
            h.frame();
            h.switchTo(0);
            h.settle();
            expectBar(h, '', 'AS', 'OT');
            h.switchTo(1);
            h.settle();
            expectBar(h, '', 'TSN', '');
        }],
        ['unit: coalesced switches with an open fan show only the latest equal-count workspace', () => {
            const h = fixture('ABCDE', 'UVWXY');
            h.open();
            h.switchTo(1);
            h.switchTo(0);
            h.switchTo(1);
            h.settle();
            eq(h.visible(), 'UV');
            eq(h.hidden(), 'WXY');
            eq(h.items(), 'WXY');
            if (h.fan.opened) eq(h.fan.items.map(i => i.app.get_id()).join(''), 'WXY');
            h.switchTo(0);
            h.settle();
            eq(h.visible(), 'AB');
            eq(h.hidden(), 'CDE');
            eq(h.items(), 'CDE');
        }],
    ];
    for (const group of [true, false]) {
        const mode = group ? 'grouped' : 'ungrouped';
        cases.push([`unit: ${mode} SPLIT retains live MRU priority across isolated workspaces`, () => {
            const h = fixture('XYZT', 'U', {group, mru: true});
            h.focus('Z');
            h.focus('X');
            h.settle();
            eq(h.visible(), 'XZ');
            h.switchTo(1);
            h.focus('U');
            h.settle();
            eq(h.visible(), 'U');
            h.switchTo(0);
            h.focus('X');
            h.settle();
            eq(h.visible(), 'XZ', 'still-live Z outranks Y after A→B→A');
            eq(h.items(), 'YT');
        }]);
        cases.push([`unit: ${mode} closed windows do not accumulate in MRU`, () => {
            const h = fixture('XYZ', 'U', {group, mru: true});
            h.focus('Z');
            h.settle();
            h.closeLast();
            h.focus('X');
            h.settle();
            eq(h.visible(), 'XY');
            eq(h.bar._mruSeq.has('Z'), false);
            eq(h.bar._mruSeq.has('w:3'), false);
        }]);
    }
    return cases;
}
