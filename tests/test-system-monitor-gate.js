import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { shouldSkipElementUpdate } from '../modules/alienware-topbar@hsx2coder/subsystems/system-monitor/common.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [, bytes] = file.load_contents(null);
    return new TextDecoder().decode(bytes);
}

const ACTIVE_BASE = {
    monitorsCount: 2,
    monitorsOff: false,
    isLocked: false,
    shieldLocked: false,
    shieldActive: false,
    lockAnimating: false,
    menuOpen: false,
    actorVisible: true,
};

// Run the element's actual refresh methods with in-process timers and Shell state.
function unitTimer(visible, {open = false, show = true} = {}) {
    const src = readText('modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js');
    const methods = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));
    const sources = new Map();
    let next = 0;
    let nowMs = 10000;
    const advance = ms => { nowMs += ms; };
    const timers = {
        get_monotonic_time: () => nowMs * 1000,
        SOURCE_CONTINUE: true, SOURCE_REMOVE: false,
        timeout_add(_priority, interval, callback) {
            sources.set(++next, {interval, callback});
            return next;
        },
        timeout_add_seconds(priority, seconds, callback) {
            return timers.timeout_add(priority, seconds * 1000, callback);
        },
        Source: {remove(id) {
            if (!sources.delete(id)) throw new Error(`stale timer: ${id}`);
        }},
    };
    const main = {layoutManager: {monitors: [{}]}, sessionMode: {}, screenShield: {}};
    const element = new Function('GLib', 'Main', 'isLockAnimating', 'shouldSkipElementUpdate',
        'build_menu_info', 'UPower', 'Gio', `return new class {
        ${methods('    restart_update_timer(interval', '    tip_format(')}
        ${methods('    _stopUpdates() {', '    reset_style(')}
        ${methods('    update_battery() {', '    get_battery_unit()')}
    };`)(timers, main, () => false, shouldSkipElementUpdate, () => {},
        {DeviceKind: {BATTERY: 2}}, {icon_new_for_string: s => s});
    const reads = [];
    const bus = {call(...args) { reads.push(args[args.length - 1]); }};
    const gio = {Cancellable: Gio.Cancellable, DBus: {session: bus}, DBusCallFlags: Gio.DBusCallFlags};
    element.extension = new Function('Gio', 'GLib', `return new class {
        ${methods('    _syncElementTimers() {', '    enable() {')}
    };`)(gio, GLib);
    Object.assign(element.extension, {
        _menuIsOpen: open, _monitorsOff: false, _powerSaveCancellable: new Gio.Cancellable(),
        __sm: {elts: [element]},
    });
    const powerRead = () => {
        element.extension._syncPowerSaveMode();
        const callback = reads.pop();
        return mode => callback({call_finish() {
            if (mode instanceof Error) throw mode;
            return {recursiveUnpack: () => [mode]};
        }});
    };
    const panelVisible = value => {
        if (element.actor.visible !== value) {
            element.actor.visible = value;
            element._syncUpdateTimer(); // notify::visible
        }
    };
    element.actor = {visible, hide: () => panelVisible(false), show: () => panelVisible(true), connect() {}};
    element.samples = 0;
    element.update = () => element.samples++;
    const changeMenu = new Function('build_menu_info', `
        ${methods('function change_menu()', 'function change_usage(')}
        return change_menu;
    `)(() => {});
    let changed;
    element.elt = 'freq';
    element.menu_visible = true;
    element.color_name = [];
    element.extension._Schema = {
        get_boolean: key => key === 'freq-show-menu' ? show : visible,
        get_int: () => 2000,
        connect(key, callback) {
            if (key === 'changed::freq-show-menu') changed = callback;
        },
    };
    // Exercise the first timer arm and menu flag read in real constructor order.
    const init = new Function('extension', 'l_limit', 'St', '_', 'Chart', 'change_text', 'change_menu', `
        ${methods('        const Schema = extension._Schema;', '        this.label_bin = new St.Bin')}
    `);
    element.extension._Style = {get() { return ''; }};
    init.call(element, element.extension, n => n, {Label: class {}}, s => s, class {}, () => {}, changeMenu);
    const menu = open => {
        element.extension._menuIsOpen = open;
        element.extension._syncElementTimers();
    };
    element.extension._menuBuilt = true;
    const showInMenu = enabled => {
        show = enabled;
        changed();
    };
    return {element, main, sources, powerRead, advance, menu, showInMenu};
}

export function run({ assert, assertEqual }) {
    return [
        ['unit: closed menu parks hidden timers; reopening uses the latest interval once', () => {
            const {element, sources, powerRead, advance} = unitTimer(false);
            assertEqual(sources.size, 0, 'no idle wakeups');
            element.restart_update_timer(5000);
            assertEqual(sources.size, 0, 'refresh-time change stays parked');
            element.extension._menuIsOpen = true;
            element._syncUpdateTimer();
            element._syncUpdateTimer();
            assertEqual(sources.size, 1);
            const source = sources.get(element.timeout);
            assertEqual(source.interval, 5000);
            const beforeTick = element.samples;
            assert(beforeTick <= 1, 'repeated sync cannot force another menu sample');
            advance(source.interval);
            assertEqual(source.callback(), true);
            assertEqual(element.samples, beforeTick + 1, 'one sample per regular interval');
            element.extension._menuIsOpen = false;
            element._syncUpdateTimer();
            assertEqual(sources.size, 0);
            element.actor.visible = true;
            element._syncUpdateTimer();
            assertEqual(sources.size, 1, 'display setting restores sampling');
            element._stopUpdates();
            powerRead()(3);
            powerRead()(0);
            element._syncUpdateTimer();
            element.restart_update_timer(2000);
            assertEqual(sources.size, 0, 'destroyed elements stay stopped');
        }],
        ['unit: short menu visits refresh an overdue hidden metric, not every open', () => {
            const {element, sources, advance, menu} = unitTimer(false);
            advance(10000);
            menu(true);
            assertEqual(element.samples, 1, 'an overdue hidden metric must sample before the first timer tick');
            advance(100);
            menu(false);
            assertEqual(sources.size, 0);
            advance(300);
            menu(true);
            assertEqual(element.samples, 1, 'a quick reopen must reuse the fresh sample');
            menu(false);
            advance(2000);
            menu(true);
            assertEqual(element.samples, 2, 'short visits cannot starve future samples');
            menu(false);
            assertEqual(sources.size, 0, 'no background polling after close');
        }],
        ['unit: initial schema sync corrects the provisional menu flag while already open', () => {
            const {element, sources, showInMenu, advance} = unitTimer(false, {open: true, show: false});
            assertEqual(element.samples, 0, 'initial timer must not sample before reading the menu setting');
            assertEqual(sources.size, 0, 'the configured hidden row stays parked');
            advance(2000);
            showInMenu(true);
            assertEqual(sources.size, 1, 'wake without reopening the menu');
            assertEqual(sources.get(element.timeout).interval, 2000);
            assertEqual(element.samples, 1, 'the first visible overdue row samples exactly once');
        }],
        ['unit: opening the menu never wakes a metric disabled in both locations', () => {
            const {element, sources, advance, menu, showInMenu} = unitTimer(false);
            showInMenu(false);
            advance(10000);
            menu(true);
            assertEqual(sources.size, 0, 'hidden metric has no repeating source');
            assertEqual(element.samples, 0, 'no hidden menu sample');
            showInMenu(true);
            assertEqual(sources.size, 1);
            assertEqual(element.samples, 1, 'showing an overdue row samples immediately');
            showInMenu(false);
            assertEqual(sources.size, 0, 'hide the row without closing the menu');
            advance(200);
            showInMenu(true);
            assertEqual(element.samples, 1, 'reuse a recent sample');
            menu(false);
            advance(2000);
            menu(true);
            assertEqual(element.samples, 2, 'one overdue sample on reopen');
            assertEqual(sources.size, 1);
        }],
        ['unit: disabling a menu-only row stops its timer across lock and teardown', () => {
            const {element, main, sources, advance, menu, showInMenu} = unitTimer(false);
            menu(true);
            main.sessionMode.isLocked = true;
            showInMenu(false);
            assertEqual(sources.size, 0, 'no hidden timer while locked');
            advance(3000);
            showInMenu(true);
            const source = sources.get(element.timeout);
            assertEqual(source.callback(), true);
            assertEqual(element.samples, 1, 'lock prevents both immediate and scheduled reads');
            main.sessionMode.isLocked = false;
            source.callback();
            assertEqual(element.samples, 2, 'resume on next unlocked tick');
            element._stopUpdates();
            showInMenu(false);
            showInMenu(true);
            assertEqual(sources.size, 0, 'late changes cannot revive a disabled element');
        }],
        ['unit: show-menu changes never restart a visible panel timer', () => {
            const {element, sources, advance, menu, showInMenu} = unitTimer(true);
            const timer = element.timeout;
            menu(true);
            advance(2000);
            showInMenu(false);
            showInMenu(true);
            assertEqual(element.timeout, timer, 'preserve graph cadence');
            assertEqual(sources.size, 1, 'one panel timer');
            assertEqual(element.samples, 0, 'no extra read before the scheduled tick');
            sources.get(timer).callback();
            assertEqual(element.samples, 1);
        }],
        ['unit: losing and regaining a menu-only battery resyncs without another menu open', () => {
            const {element, sources, menu, advance} = unitTimer(false);
            element.elt = 'battery';
            element.extension._Schema.get_boolean = key => key === 'battery-show-menu';
            menu(true);
            for (const proxy of [{Type: 0}, {GetDevicesRemote: cb => cb([[]], null)}]) {
                element._proxy = proxy;
                element.update_battery();
                assertEqual(sources.size, 0, 'absent battery must cancel the pending tick');
                advance(3000);
                element._proxy = {Type: 2, Percentage: 70, TimeToEmpty: 0, IconName: 'battery-good'};
                const before = element.samples;
                element.update_battery();
                element.update_battery();
                assertEqual(element.samples, before + 1, 'return signal samples only once');
                assertEqual(sources.size, 1, 'device return wakes the visible row');
            }
            element._stopUpdates();
        }],
        ['unit: menu toggles leave the visible graph cadence and sample count alone', () => {
            const {element, sources, advance, menu} = unitTimer(true);
            const timer = element.timeout;
            advance(2000);
            sources.get(timer).callback();
            for (const open of [true, false, true, false]) {
                advance(100);
                menu(open);
                assertEqual(element.timeout, timer, 'do not rearm the visible graph');
                assertEqual(element.samples, 1, 'do not force samples on active graphs');
            }
            assertEqual(sources.size, 1);
        }],
        ['unit: hidden metric remains overdue across locked and monitor-less menu opens', () => {
            const {element, main, advance, menu} = unitTimer(false);
            advance(10000);
            main.sessionMode.isLocked = true;
            menu(true);
            assertEqual(element.samples, 0, 'skip while locked');
            menu(false);
            main.sessionMode.isLocked = false;
            main.layoutManager.monitors = [];
            menu(true);
            assertEqual(element.samples, 0, 'skip during hotplug');
            menu(false);
            main.layoutManager.monitors = [{}];
            menu(true);
            assertEqual(element.samples, 1, 'skipped attempts must not mark the metric fresh');
            menu(false);
        }],
        ['unit: DPMS parks even with menu open; lock and hotplug recover on the next tick', () => {
            const {element, main, sources, powerRead} = unitTimer(true);
            const initial = element.timeout;
            element.extension._menuIsOpen = true;
            element.extension._syncElementTimers();
            assertEqual(element.timeout, initial, 'menu must not shift active graphs');
            const staleOn = powerRead();
            powerRead()(3);
            staleOn(0);
            assertEqual(sources.size, 0, 'DPMS off removes the timer despite a stale reply');
            main.screenShield.active = true;
            powerRead()(0);
            const source = sources.get(element.timeout);
            assertEqual(source.callback(), true);
            assertEqual(element.samples, 0, 'no sample during lock');
            main.screenShield.active = false;
            main.layoutManager.monitors = [];
            assertEqual(source.callback(), true);
            assertEqual(element.samples, 0, 'no sample mid-hotplug');
            main.layoutManager.monitors = [{}];
            source.callback();
            assertEqual(element.samples, 1, 'resume without a lock animation signal');
            element._stopUpdates();
            element._stopUpdates();
            assertEqual(sources.size, 0, 'idempotent cleanup');
        }],
        [
            'active desktop updates enabled elements',
            () => {
                assertEqual(shouldSkipElementUpdate(ACTIVE_BASE), false);
            },
        ],
        [
            'fullscreen game (panelBox unmapped, actor visible, unlocked) keeps monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsCount: 2 }), false);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsCount: 1 }), false);
            },
        ],
        [
            'DPMS display off stops monitoring even when actor is visible or menu is open',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsOff: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsOff: true, menuOpen: true }), true);
            },
        ],
        [
            'zero monitors stops monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, monitorsCount: 0 }), true);
            },
        ],
        [
            'idle blank / ScreenShield active stops monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, shieldActive: true }), true);
            },
        ],
        [
            'screen locked or lock animating stops monitoring',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, isLocked: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, shieldLocked: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, lockAnimating: true }), true);
            },
        ],
        [
            'disabled element skips when menu closed and updates when menu open unless locked/off',
            () => {
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: false }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: true }), false);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: true, monitorsOff: true }), true);
                assertEqual(shouldSkipElementUpdate({ ...ACTIVE_BASE, actorVisible: false, menuOpen: true, shieldLocked: true }), true);
            },
        ],
        [
            'system-monitor extension wires shouldSkipElementUpdate and cleans up power-save watch',
            () => {
                const src = readText('modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js');
                const timerStart = src.indexOf('restart_update_timer(');
                const timerEnd = src.indexOf('tip_format(', timerStart);
                const timerBody = src.slice(timerStart, timerEnd);
                assert(timerBody.includes('shouldSkipElementUpdate('),
                    'restart_update_timer must delegate gating to shouldSkipElementUpdate');
                const timerCode = timerBody.replace(/\/\/.*$/gm, '');
                assert(!/\bis_mapped\s*\(/.test(timerCode),
                    'restart_update_timer must not call actor.is_mapped()');

                const disableStart = src.indexOf('    disable() {');
                const disableBody = src.slice(disableStart);
                assert(disableBody.includes('this._powerSaveCancellable.cancel()'),
                    'disable() must cancel _powerSaveCancellable');
                assert(disableBody.includes('this._monitorManager.disconnect(this._powerSaveSignalId)'),
                    'disable() must disconnect _powerSaveSignalId');
            },
        ],
    ];
}
