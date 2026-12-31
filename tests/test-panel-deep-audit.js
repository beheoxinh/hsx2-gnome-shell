// Headless unit tests for deep-audit regressions in Dash to Panel core.
// All GIO, settings, DisplayConfig and panel state here are in-process fakes;
// no session bus, display server, shell, extension reload or GUI is used.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const ROOT = 'modules/alienware-dash-to-panel@hsx2coder/';

function read(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function extractMethod(source, signature) {
    const start = source.indexOf(signature);
    if (start < 0)
        throw new Error(`Missing method: ${signature}`);
    let i = source.indexOf('{', start);
    const open = i;
    let depth = 0;
    let quote = null;
    for (; i < source.length; i++) {
        const c = source[i];
        if (quote) {
            if (c === '\\') {
                i++;
                continue;
            }
            if (c === quote)
                quote = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            quote = c;
            continue;
        }
        if (c === '/' && source[i + 1] === '/') {
            const nl = source.indexOf('\n', i);
            i = nl < 0 ? source.length : nl;
            continue;
        }
        if (c === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);
            i = end < 0 ? source.length : end + 1;
            continue;
        }
        if (c === '{')
            depth++;
        else if (c === '}' && --depth === 0)
            return source.slice(start, i + 1);
    }
    throw new Error(`Unclosed method at ${open}: ${signature}`);
}

function proxyInitHarness() {
    const source = read(`${ROOT}panelSettings.js`);
    const start = source.indexOf('let prefsOpenedId');
    const end = source.indexOf('const PANEL_MONITOR_SETTINGS');
    const pending = [];
    let attempts = 0;
    let deadProxy = null;
    class FakeWrapper {
        constructor(_session, _name, _path, callback) {
            attempts++;
            const proxy = {
                GetCurrentStateRemote(reply) {
                    pending.push(reply);
                },
            };
            if (attempts === 1) {
                deadProxy = proxy;
                callback(proxy, new Error('session bus unavailable'));
            } else {
                callback(proxy, null);
            }
        }
    }
    const api = new Function('Gio', 'displayConfigWrapper', `
        const HEADLESS_MONITOR_ID = 'headless';
        ${source.slice(start, end).replace(/export /g, '')}
        return {
            setMonitorsInfo,
            proxy: () => displayConfigProxy,
            state: () => ({availableMonitors, monitorIdToIndex, monitorIndexToId}),
        };
    `)({DBus: {session: {}}}, FakeWrapper);
    const settings = {
        get_string: () => '0',
        set_string() {},
        connect() { return 1; },
        disconnect() {},
    };
    return {api, settings, attempts: () => attempts, pending, deadProxy};
}

function adjustSettingsHarness() {
    const source = read(`${ROOT}panelSettings.js`);
    const getJson = extractMethod(source, 'export function getSettingsJson(settings, setting)')
        .replace(/^export /, '');
    const setJson = extractMethod(source, 'export function setSettingsJson(settings, setting, value)')
        .replace(/^export /, '');
    const adjust = extractMethod(source, 'export function adjustMonitorSettings(settings)')
        .replace(/^export /, '');
    const cache = {};
    const adjustMonitorSettings = new Function(
        'useCache', 'cache', 'PANEL_MONITOR_SETTINGS', 'isHeadlessMonitorList',
        'migrateHeadlessMonitorSettings', 'isEphemeralMonitorKey', 'monitorIndexToId',
        'console', `
        ${getJson}
        ${setJson}
        ${adjust}
        return adjustMonitorSettings;
        `)(false, cache, ['panel-sizes', 'panel-lengths', 'panel-positions'],
        () => false, () => {}, () => false, {0: 'Vendor-serial'},
        {log() {}});
    const values = new Map([
        ['panel-sizes', '{bad json'],
        ['panel-lengths', 'null'],
        ['panel-positions', '{"0":"top"}'],
    ]);
    const writes = [];
    const settings = {
        get_string: key => values.get(key),
        set_string: (key, value) => {
            writes.push([key, value]);
            values.set(key, value);
        },
    };
    return {adjustMonitorSettings, settings, values, writes};
}

function panelStyleHarness() {
    const source = read(`${ROOT}panelManager.js`);
    const reset = extractMethod(source, '  _reset() {');
    const sync = extractMethod(source, '  _syncPanelStyleOverride() {');
    const state = {keep: false, Main: {panel: {}}, calls: []};
    const SETTINGS = {get_boolean: name => {
        if (name !== 'stockgs-keep-top-panel')
            throw new Error(`unexpected setting ${name}`);
        return state.keep;
    }};
    const Manager = new Function('SETTINGS', 'Main', `
        return class {
            disable(reset) { this.calls.push(['disable', reset]); }
            enable(reset) { this.calls.push(['enable', reset]); }
            ${reset}
            ${sync}
        };
    `)(SETTINGS, state.Main);
    const manager = new Manager();
    manager.calls = state.calls;
    return {manager, state, Main: state.Main};
}

function extractArrowBody(source, marker) {
    const start = source.indexOf(marker);
    if (start < 0)
        throw new Error(`Missing arrow marker: ${marker}`);
    const open = marker.trimEnd().endsWith('{')
        ? start + marker.length - 1
        : source.indexOf('{', start);
    let depth = 0;
    let quote = null;
    for (let i = open; i < source.length; i++) {
        const c = source[i];
        if (quote) {
            if (c === '\\') {
                i++;
                continue;
            }
            if (c === quote)
                quote = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            quote = c;
            continue;
        }
        if (c === '/' && source[i + 1] === '/') {
            const nl = source.indexOf('\n', i);
            i = nl < 0 ? source.length : nl;
            continue;
        }
        if (c === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);
            i = end < 0 ? source.length : end + 1;
            continue;
        }
        if (c === '{')
            depth++;
        else if (c === '}' && --depth === 0)
            return source.slice(open + 1, i);
    }
    throw new Error(`Unclosed arrow: ${marker}`);
}

function prefsLifecycleHarness() {
    const source = read(`${ROOT}prefs.js`);
    const thenBody = extractArrowBody(source,
        'PanelSettings.setMonitorsInfo(settings).then(() => {');
    const closeBody = extractArrowBody(source,
        "window.connect('close-request', () => {");
    const onCloseText = source.includes('  _onClose() {')
        ? extractMethod(source, '  _onClose() {')
        : null;
    const handlers = new Map();
    let nextId = 1;
    const proxy = {
        connectSignal(name, cb) {
            const id = nextId++;
            handlers.set(id, {name, cb});
            return id;
        },
        disconnectSignal(id) {
            handlers.delete(id);
        },
    };
    const make = () => {
        const state = {deferNext: false, resolve: null};
        const prefs = {
            _closed: false,
            _monitorsChangedId: 0,
            _scaleCleanups: [],
            _builder: {get_objects: () => [], get_object: () => ({})},
            bindCalls: 0,
            hiddenCalls: 0,
            setMonCalls: 0,
            _bindSettings() { this.bindCalls++; },
            _loadHiddenApps() { this.hiddenCalls++; },
            _setMonitorsInfo() { this.setMonCalls++; },
        };
        if (onCloseText) {
            const CloseCls = new Function('PanelSettings', 'GLib',
                `return class {\n${onCloseText}\n};`)({
                displayConfigProxy: proxy,
            }, {Source: {remove() {}}});
            prefs._onClose = function (...args) {
                return CloseCls.prototype._onClose.call(this, ...args);
            };
        }
        const settings = {
            get_string: () => '',
            set_string() {},
            set_boolean() {},
            connect() { this.connectCalls = (this.connectCalls || 0) + 1; return 1; },
            disconnect() {},
        };
        const window = {
            _settings: settings,
            _dtpPreferences: prefs,
            disconnect() { this.disconnected = true; },
        };
        const panelSettings = {
            displayConfigProxy: proxy,
            setMonitorsInfo(settingsArg) {
                if (state.deferNext) {
                    state.deferNext = false;
                    return new Promise(resolve => { state.resolve = resolve; });
                }
                return Promise.resolve(settingsArg);
            },
        };
        const runInit = () => {
            const callback = new Function('PanelSettings', 'settings', 'window',
                'upgradeComboBoxTexts', 'choiceDetails', 'logError', thenBody);
            return callback.call(prefs, panelSettings, settings, window,
                () => {}, () => ({}), e => { throw e; });
        };
        const runClose = () => {
            const callback = new Function('window', 'closeRequestId', closeBody);
            callback(window, 7);
        };
        return {prefs, settings, window, state, runInit, runClose};
    };
    return {make, handlers, proxy, source};
}

function scaleDebounceHarness() {
    const source = read(`${ROOT}prefs.js`);
    const connectText = extractMethod(source,
        'let connectValueChanged = (scaleObj, scaleInfo) => {');
    const maybeText = extractMethod(source,
        'let maybeSetPanelLengthScaleValueChange = (value) => {');
    const connectArrow = connectText.slice(connectText.indexOf('=') + 1).trim();
    const maybeArrow = maybeText.slice(maybeText.indexOf('=') + 1).trim();
    const onCloseText = source.includes('  _onClose() {')
        ? extractMethod(source, '  _onClose() {')
        : null;
    const timers = new Map();
    const removed = [];
    let nextId = 1;
    const fakeGLib = {
        PRIORITY_DEFAULT: 0,
        SOURCE_REMOVE: false,
        timeout_add(_priority, delay, cb) {
            const id = nextId++;
            timers.set(id, {delay, cb, removed: false});
            return id;
        },
        Source: {
            remove(id) {
                removed.push(id);
                const timer = timers.get(id);
                if (timer)
                    timer.removed = true;
                timers.delete(id);
            },
        },
    };
    const connectFactory = new Function('GLib', 'SCALE_UPDATE_TIMEOUT',
        `return function () { return (${connectArrow}); }`);
    const maybeFactory = new Function('connectValueChanged', 'panelLengthScale',
        `return function () { return (${maybeArrow}); }`);
    const makePrefs = () => {
        const scaleObj = {
            handlers: new Map(),
            nextHandler: 1,
            connect(name, cb) {
                const id = this.nextHandler++;
                this.handlers.set(id, {name, cb});
                return id;
            },
            disconnect(id) { this.handlers.delete(id); },
            trigger() {
                for (const {name, cb} of [...this.handlers.values()]) {
                    if (name === 'value-changed')
                        cb(this);
                }
            },
            get_value() { return 42; },
            set_value(value) { this.value = value; },
        };
        const prefs = {
            _closed: false,
            _scaleCleanups: [],
            _builder: {get_object: name => name === 'panel_length_scale' ? scaleObj : null},
            _settings: {
                set_int(_name, value) { this.writes = this.writes || []; this.writes.push(value); },
            },
        };
        if (onCloseText) {
            const CloseCls = new Function('PanelSettings', 'GLib',
                `return class {\n${onCloseText}\n};`)({
                displayConfigProxy: {disconnectSignal() {}},
            }, fakeGLib);
            prefs._onClose = function (...args) {
                return CloseCls.prototype._onClose.call(this, ...args);
            };
        }
        return {prefs, scaleObj};
    };
    return {
        makePrefs, timers, removed, source, fakeGLib,
        makeConnect(prefs) {
            return connectFactory(fakeGLib, 500).call(prefs);
        },
        makeMaybe(prefs, connectValueChanged, panelLengthScale) {
            return maybeFactory(connectValueChanged, panelLengthScale).call(prefs);
        },
    };
}

export function run({assert, assertEqual}) {
    return [
        ['unit: failed DisplayConfig proxy creation is not cached as a usable proxy', async () => {
            const h = proxyInitHarness();
            let failed = false;
            try {
                await h.api.setMonitorsInfo(h.settings);
            } catch (_) {
                failed = true;
            }
            assert(failed, 'first proxy failure must still reject');
            assertEqual(h.api.proxy(), null,
                'a proxy whose construction failed must not stay cached');
            assertEqual(h.attempts(), 1);

            const retry = h.api.setMonitorsInfo(h.settings);
            assertEqual(h.attempts(), 2, 'retry must construct a fresh proxy');
            h.pending.at(-1)([1, [], [[0, 0, 1, 0, true,
                [['DP-1', 'Vendor', 'Display', 'serial']], {}]], {}], null);
            await retry;
            assertEqual(h.api.state().availableMonitors[0].id, 'Vendor-serial');
        }],
        ['unit: malformed monitor JSON is skipped without aborting panel enable migration', () => {
            const h = adjustSettingsHarness();
            let threw = null;
            try {
                h.adjustMonitorSettings(h.settings);
            } catch (e) {
                threw = e;
            }
            assertEqual(threw, null, 'malformed monitor settings must not throw');
            assertEqual(h.values.get('panel-sizes'), '{bad json');
            assertEqual(h.values.get('panel-lengths'), 'null');
            assertEqual(h.values.get('panel-positions'), '{"Vendor-serial":"top"}');
            assertEqual(h.writes.length, 1, 'only the valid legacy key is migrated');
        }],
        ['unit: reset reconciles Main.panel.style override with stockgs-keep-top-panel', () => {
            const h = panelStyleHarness();
            h.state.keep = false;
            h.manager._syncPanelStyleOverride();
            h.Main.panel.style = 'must-be-ignored';
            assertEqual(h.Main.panel.style, undefined,
                'override blocks style assignments while custom panel is active');

            h.state.keep = true;
            h.manager._reset();
            assertEqual(JSON.stringify(h.state.calls),
                JSON.stringify([['disable', true], ['enable', true]]));
            h.Main.panel.style = 'stock-style';
            assertEqual(h.Main.panel.style, 'stock-style',
                'stock top panel must get its style setter back after reset');

            h.state.keep = false;
            h.manager._reset();
            h.Main.panel.style = 'must-be-ignored';
            assertEqual(h.Main.panel.style, undefined,
                'custom panel must reinstall the override after reset');
        }],
        ['unit F4: prefs close disconnects DisplayConfig handler and guards monitor refresh', async () => {
            const h = prefsLifecycleHarness();
            const first = h.make();
            first.runInit();
            assertEqual(h.handlers.size, 1, 'monitor handler registered on open');
            first.runClose();
            assertEqual(h.handlers.size, 0, 'close disconnects monitor handler');

            const second = h.make();
            second.runInit();
            assertEqual(h.handlers.size, 1, 'only new lifecycle handler remains');
            for (const entry of [...h.handlers.values()]) {
                if (entry.name === 'MonitorsChanged')
                    await entry.cb();
            }
            assertEqual(first.prefs.setMonCalls, 0, 'closed prefs is never refreshed');
            assertEqual(second.prefs.setMonCalls, 1, 'live prefs refreshes once');

            const source = read(`${ROOT}prefs.js`);
            const method = extractMethod(source, '  _setMonitorsInfo() {');
            const Cls = new Function('PanelSettings', '_',
                `return class {\n${method}\n};`)({availableMonitors: []}, s => s);
            const closed = new Cls();
            closed._closed = true;
            closed._builder = {get_object() { throw new Error('disposed widget touched'); }};
            let threw = null;
            try {
                closed._setMonitorsInfo();
            } catch (e) {
                threw = e;
            }
            assertEqual(threw, null, 'closed prefs does not touch disposed monitor combos');
        }],
        ['unit F6: prefs async initialization is dropped after window close', async () => {
            const h = prefsLifecycleHarness();
            const closedEarly = h.make();
            closedEarly.runClose();
            closedEarly.runInit();
            assertEqual(closedEarly.prefs.bindCalls, 0, 'closed window does not bind settings');
            assertEqual(closedEarly.prefs.hiddenCalls, 0, 'closed window does not load hidden apps');
            assertEqual(h.handlers.size, 0, 'closed window registers no monitor handler');

            const live = h.make();
            live.runInit();
            assertEqual(h.handlers.size, 1);
            live.state.deferNext = true;
            const handler = [...h.handlers.values()]
                .find(entry => entry.name === 'MonitorsChanged');
            const pending = handler.cb();
            live.runClose();
            live.state.resolve(live.settings);
            await pending;
            assertEqual(live.prefs.setMonCalls, 0,
                'monitor refresh after awaiting a D-Bus reply is skipped after close');
        }],
        ['unit F11: scale debounce timer is cancelled on close and re-bind', () => {
            const h = scaleDebounceHarness();
            const closed = h.makePrefs();
            const connect = h.makeConnect(closed.prefs);
            const scaleInfo = {
                objectName: 'panel_length_scale', valueName: '', manualConnect: true,
                setValue(value) { this.values = this.values || []; this.values.push(value); },
            };
            connect(closed.scaleObj, scaleInfo);
            closed.scaleObj.trigger();
            assertEqual(h.timers.size, 1, 'debounce timer scheduled');
            const staleCb = [...h.timers.values()][0].cb;
            if (typeof closed.prefs._onClose === 'function')
                closed.prefs._onClose();
            assertEqual(h.timers.size, 0, 'close cancels pending scale debounce');
            staleCb();
            assertEqual((closed.prefs._settings.writes || []).length, 0,
                'cancelled timer does not write after close');

            const rebound = h.makePrefs();
            const connect2 = h.makeConnect(rebound.prefs);
            const lengthInfo = {
                objectName: 'panel_length_scale', valueName: '', manualConnect: true,
                setValue(value) { this.values = this.values || []; this.values.push(value); },
            };
            connect2(rebound.scaleObj, lengthInfo);
            rebound.scaleObj.trigger();
            assertEqual(h.timers.size, 1, 'debounce timer scheduled before re-bind');
            const maybe = h.makeMaybe(rebound.prefs, connect2, lengthInfo);
            maybe(-1);
            assertEqual(h.timers.size, 0, 're-bind cancels the prior pending debounce timer');
        }],
    ];
}
