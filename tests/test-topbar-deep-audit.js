// Headless unit tests for deep-audit regressions in Topbar.
// All GIO, settings, actors, clipboard images and timers are in-process fakes;
// no session bus, display server, shell, extension reload or GUI is used.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { isHiddenIndicator } from '../modules/alienware-topbar@hsx2coder/subsystems/appindicator/customIconMatch.js';
import { dropIndex, mergeOrder, moveItem } from '../modules/alienware-topbar@hsx2coder/subsystems/appindicator/trayFanLogic.js';
import { SettingsManager } from '../modules/alienware-topbar@hsx2coder/subsystems/appindicator/settingsManager.js';

const TOPBAR = 'modules/alienware-topbar@hsx2coder/';

function read(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function extractMethod(source, signature) {
    const start = source.indexOf(signature);
    if (start < 0)
        throw new Error(`Missing method: ${signature}`);
    let i = source.indexOf('{', start);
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
    throw new Error(`Unclosed method: ${signature}`);
}

function pruneHarness(files, referenced, startedAt) {
    const source = read(`${TOPBAR}subsystems/widgets/clipboard/registry.js`);
    const method = extractMethod(source, '_pruneOrphanImages (referenced, startedAt) {');
    const deleted = [];
    const fakeGio = {
        FileQueryInfoFlags: { NONE: 0 },
        file_new_for_path(path) {
            if (path === '/cache') {
                let first = true;
                const enumerator = {
                    next_files_async(_count, _priority, _cancel, callback) {
                        const infos = first ? files : [];
                        first = false;
                        callback(enumerator, { infos });
                    },
                    next_files_finish(res) { return res.infos; },
                    close() {},
                };
                return {
                    enumerate_children_async(_attrs, _flags, _priority, _cancel, callback) {
                        callback({ enumerate_children_finish: () => enumerator }, {});
                    },
                };
            }
            return {
                delete_async(_priority, _cancel, callback) {
                    deleted.push(path);
                    callback({ delete_finish() {} }, {});
                },
            };
        },
    };
    const fakeGLib = { PRIORITY_LOW: 0 };
    const Registry = new Function('Gio', 'GLib', `
        return class {
            constructor() { this.REGISTRY_DIR = '/cache'; }
            ${method}
        };
    `)(fakeGio, fakeGLib);
    const registry = new Registry();
    registry._pruneOrphanImages(new Set(referenced), startedAt);
    return { deleted };
}

function touchpadToggleHarness() {
    const source = read(`${TOPBAR}subsystems/capsnum-touchpad/extension.js`);
    const start = source.indexOf('const TouchpadToggle');
    if (start < 0)
        throw new Error('TouchpadToggle not found');
    const tail = source.slice(start);
    const update = extractMethod(tail, '    updateState(state) {');
    const switchTo = extractMethod(tail, '    switchTo(option, modifySettingsState = false) {');
    const Toggle = new Function('TouchpadState', 'Ornament',
        'TOGGLE_UNCHECKED_DISABLED', 'TOGGLE_UNCHECKED_MOUSE', 'TOGGLE_CHECKED_ENABLED', `
        return class {
            constructor() {
                this.lastDisabledState = 0;
                this.emits = [];
                this.enabledOption = { ornament: null, setOrnament(v) { this.ornament = v; } };
                this.disabledOption = { ornament: null, setOrnament(v) { this.ornament = v; } };
                this.offWithMouseOption = { ornament: null, setOrnament(v) { this.ornament = v; } };
            }
            emit(name, value) { this.emits.push([name, value]); }
            ${update}
            ${switchTo}
        };
    `)({ Disabled: 0, MouseOnly: 1, Enabled: 2 }, { CHECK: 1, NONE: 0 },
    'Disabled', 'Off with external mouse', 'Enabled');
    return new Toggle();
}

function trayDropHarness(rules, matchTarget) {
    const source = read(`${TOPBAR}subsystems/appindicator/trayFan.js`);
    const method = extractMethod(source, '    _drop(icon, x, y) {');
    const keys = ['A', 'B', 'C', 'D', 'E'];
    const icons = keys.map(key => ({
        key,
        matchTarget: key === 'C' ? matchTarget : { id: key, title: '' },
    }));
    const stored = new Map([
        ['tray-fan-pinned', [...rules]],
        ['tray-icon-order', []],
    ]);
    const writes = [];
    const settings = {
        get_strv: key => stored.get(key) ?? [],
        set_strv: (key, value) => {
            stored.set(key, [...value]);
            writes.push([key, [...value]]);
        },
    };
    const Controller = new Function('dropIndex', 'moveItem', 'mergeOrder', 'isHiddenIndicator', `
        return class {
            constructor(order, settings, target) {
                this._order = order;
                this._settings = settings;
                this._target = target;
            }
            _dropTarget() { return this._target; }
            _keys(list) { return list.map(icon => icon.key); }
            _planItems(list) {
                const pinned = this._settings.get_strv('tray-fan-pinned');
                return list.map(icon => ({
                    movable: true,
                    pinned: isHiddenIndicator(pinned, icon.matchTarget),
                }));
            }
            _planOptions() { return {}; }
            ${method}
        };
    `)(dropIndex, moveItem, mergeOrder, isHiddenIndicator);
    const controller = new Controller(icons, settings, { zone: 'row', index: 0 });
    return { controller, icons, stored, writes };
}

function trayIconsManagerHarness() {
    const source = read(`${TOPBAR}subsystems/appindicator/trayIconsManager.js`);
    const start = source.indexOf('let trayIconsManager;');
    const tail = source.slice(start).replace(/export /g, '');
    const created = [];
    class EventEmitter {
        emit(name) { created.push(['emit', name]); }
    }
    const settings = {
        connect: () => 7,
        get_boolean: () => false,
        disconnect: id => created.push(['disconnect', id]),
    };
    const Manager = new Function('Signals', 'SettingsManager', 'Main', 'Shell',
        'IndicatorStatusIcon', 'Util', `
        ${tail}
        return TrayIconsManager;
    `)({ EventEmitter },
    { getDefaultGSettings: () => settings },
    { panel: null },
    {},
    { getTrayIcons: () => [] },
    { Logger: { warn() {} } });
    return { Manager, created };
}

function clipboardTimerHarness() {
    const timers = new Map();
    let nextId = 1;
    const setTimeout = fn => {
        const id = nextId++;
        timers.set(id, { fn, cancelled: false });
        return id;
    };
    const clearTimeout = id => {
        const timer = timers.get(id);
        if (timer)
            timer.cancelled = true;
    };
    const runTimers = () => {
        for (const [id, timer] of [...timers]) {
            timers.delete(id);
            if (!timer.cancelled)
                timer.fn();
        }
    };
    return { setTimeout, clearTimeout, runTimers };
}

function indicatorHarness() {
    const source = read(`${TOPBAR}subsystems/widgets/clipboard/extension.js`);
    const update = extractMethod(source, '_updateIndicatorContent(entry) {');
    const setLabel = extractMethod(source, '    _setEntryLabel (menuItem) {');
    const clocks = clipboardTimerHarness();
    const Indicator = new Function('TOPBAR_DISPLAY_MODE', 'PRIVATEMODE',
        'MAX_TOPBAR_LENGTH', 'MAX_ENTRY_LENGTH', 'Clutter',
        'setTimeout', 'clearTimeout', 'console', `
        return class {
            constructor(registry) {
                this.registry = registry;
                this._destroyed = false;
                this.preventIndicatorUpdate = false;
                this.clipItemsRadioGroup = [];
                this._imagePreviewTimeout = null;
                this._buttonImgPreview = {
                    children: [],
                    _child: null,
                    destroy_all_children() {
                        for (const child of this.children)
                            child.destroy();
                        this.children = [];
                        this._child = null;
                    },
                    set_child(img) {
                        this.children = [img];
                        this._child = img;
                    },
                };
                this._buttonText = { text: '', set_text(text) { this.text = text; } };
            }
            _truncate(text, length) {
                return text.length > length ? text.slice(0, length - 1) + '...' : text;
            }
            ${update}
            ${setLabel}
        };
    `)(1, false, 15, 50, { ActorAlign: { CENTER: 2 } },
    clocks.setTimeout, clocks.clearTimeout, { error() {} });
    const indicator = new Indicator(null);
    return { indicator, clocks };
}

function deferredImageFactory() {
    const requests = [];
    const makeImage = entry => ({
        entry,
        destroyed: false,
        styleClass: '',
        y_align: 0,
        add_style_class_name(name) { this.styleClass = name; },
        destroy() { this.destroyed = true; },
    });
    const registry = {
        getEntryAsImage(entry) {
            let resolve;
            const promise = new Promise(r => { resolve = r; });
            requests.push({ entry, img: makeImage(entry), resolve, promise });
            return promise;
        },
    };
    return { registry, requests };
}

async function flushPromises() {
    for (let i = 0; i < 8; i++)
        await Promise.resolve();
}

function teardownHarness() {
    const source = read(`${TOPBAR}subsystems/widgets/clipboard/extension.js`);
    const teardown = extractMethod(source, '    _teardown () {');
    const clearTimeouts = extractMethod(source, '    _clearTimeouts () {');
    const cleared = [];
    const Indicator = new Function('clearTimeout', `
        return class {
            constructor() {
                this._destroyed = false;
                this._openDialogs = new Set();
                this._abandonReadTimeout = null;
                this._abandonRead = null;
            }
            _disconnectSettings() {}
            _unbindShortcuts() {}
            _returnClipboard() {}
            _keepFilesOfClosingApp() {}
            _disconnectSelectionListener() {}
            _clearDelayedSelectionTimeout() {}
            _closeImagePreview() {}
            _removeHistoryLabel() {}
            _destroyNotifSource() {}
            _stopTimerLabelInterval() {}
            ${clearTimeouts}
            ${teardown}
        };
    `)(id => cleared.push(id));
    return { indicator: new Indicator(), cleared };
}

function settingsChangeHarness() {
    const source = read(`${TOPBAR}subsystems/widgets/clipboard/extension.js`);
    const method = extractMethod(source, '    async _onSettingsChange () {');
    const Indicator = new Function('SHOW_PRIVATE_MODE', 'PRIVATEMODE',
        'PASTE_BUTTON', 'SHOW_DELETE_BUTTON', 'SHOW_TAG_BUTTON', 'SHOW_PIN_BUTTON',
        'SHOW_EDIT_BUTTON', 'SHOW_PREVIEW_BUTTON', 'ENABLE_KEYBINDING', 'console', `
        return class {
            constructor() {
                this._destroyed = false;
                this._clipboardSerial = 0;
                this.clipItemsRadioGroup = [];
                this.updated = [];
                this.privateModeMenuItem = null;
            }
            _fetchSettings() {}
            _removeOldestEntries() {}
            _getAllIMenuItems() { return []; }
            _updateTopbarLayout() {}
            _getClipboardContent() {
                return new Promise(resolve => { this.resolveContent = resolve; });
            }
            _updateIndicatorContent(entry) { this.updated.push(entry); }
            _bindShortcuts() {}
            _unbindShortcuts() {}
            _showElements() {}
            ${method}
        };
    `)(false, false, false, false, false, false, false, false, false, { error() {} });
    return new Indicator();
}

export function run({ assert, assertEqual }) {
    return [
        ['unit: clipboard prune keeps images written in the same second as the read', () => {
            const startedAt = 1000 * 1000000 + 900000;
            const files = [
                { name: '111', second: 1000 },
                { name: '222', second: 1000 },
                { name: '333', second: 999 },
            ].map(({ name, second }) => ({
                get_name: () => name,
                get_modification_date_time: () => ({
                    to_unix: () => second,
                    get_microsecond: () => 0,
                }),
            }));
            const { deleted } = pruneHarness(files, ['111'], startedAt);
            assertEqual(JSON.stringify(deleted), JSON.stringify(['/cache/333']),
                'only an orphan older than the read may be deleted');
        }],
        ['unit: external Disabled touchpad state never rewrites the remembered MouseOnly preference', () => {
            const toggle = touchpadToggleHarness();
            toggle.lastDisabledState = 1; // MouseOnly
            toggle.updateState(0); // Disabled from gsettings
            assertEqual(toggle.emits.length, 0,
                'sync from external setting must not emit state-updated');
            assertEqual(toggle.lastDisabledState, 0);
            assertEqual(toggle.subtitle, 'Disabled');
            assertEqual(toggle.disabledOption.ornament, 1);
        }],
        ['unit: dragging a pinned icon into the fan drops wildcard and wmClass pin rules too', () => {
            const h = trayDropHarness(['Fake*', 'ExactId', 'FakeWm', 'Other'],
                { id: 'ExactId', title: 'Title', wmClass: 'FakeWm' });
            const dragged = h.icons[2];
            assert(h.controller._drop(dragged, 0, 0), 'drop must be accepted');
            assertEqual(JSON.stringify(h.stored.get('tray-fan-pinned')),
                JSON.stringify(['Other']),
                'all rules matching the dragged icon must be removed');
        }],
        ['unit: TrayIconsManager destroy is safe before initialize and when called twice', () => {
            const h = trayIconsManagerHarness();
            h.Manager.destroy();
            const manager = h.Manager.initialize();
            assertEqual(h.Manager.initialize(), manager, 'initialize is idempotent');
            let threw = null;
            try {
                h.Manager.destroy();
                h.Manager.destroy();
            } catch (e) {
                threw = e;
            }
            assertEqual(threw, null, 'destroy must not throw on an absent manager');
            assertEqual(h.created.filter(([kind]) => kind === 'emit').length, 1,
                'the live manager is destroyed exactly once');
        }],
        ['unit: SettingsManager initializes once until destroyed', () => {
            SettingsManager.destroy();
            try {
                SettingsManager.initialize({ getSettings: () => ({ id: 1 }) });
                const first = SettingsManager.getDefault();
                let threw = null;
                try {
                    SettingsManager.initialize({ getSettings: () => ({ id: 2 }) });
                } catch (e) {
                    threw = e;
                }
                assert(threw, 'second initialize must be rejected while running');
                assertEqual(SettingsManager.getDefault(), first);
                assertEqual(first.gsettings.id, 1);
                SettingsManager.destroy();
                assertEqual(SettingsManager.getDefault(), null);
                SettingsManager.initialize({ getSettings: () => ({ id: 3 }) });
                assertEqual(SettingsManager.getDefault().gsettings.id, 3);
            } finally {
                SettingsManager.destroy();
            }
        }],
        ['unit: stale clipboard image cannot overwrite newer topbar image or text', async () => {
            const { indicator, clocks } = indicatorHarness();
            const { registry, requests } = deferredImageFactory();
            indicator.registry = registry;
            const image = name => ({
                name,
                isText: () => false,
                isImage: () => true,
                getStringValue: () => `[Image ${name}]`,
            });
            const text = {
                isText: () => true,
                isImage: () => false,
                getStringValue: () => 'newer text',
            };
            const entryA = image('A');
            const entryB = image('B');
            indicator._updateIndicatorContent(entryA);
            indicator._updateIndicatorContent(entryB);
            requests[1].resolve(requests[1].img);
            await flushPromises();
            clocks.runTimers();
            assertEqual(indicator._buttonImgPreview._child, requests[1].img);
            requests[0].resolve(requests[0].img);
            await flushPromises();
            clocks.runTimers();
            assertEqual(indicator._buttonImgPreview._child, requests[1].img,
                'older image completing last must not replace the newer preview');
            assert(requests[0].img.destroyed, 'stale image must be destroyed');

            indicator._updateIndicatorContent(text);
            assertEqual(indicator._buttonText.text, 'newer text');
            assertEqual(indicator._buttonImgPreview.children.length, 0);
        }],
        ['unit: stale clipboard menu image cannot overwrite a newer preview for the same item', async () => {
            const { indicator } = indicatorHarness();
            const { registry, requests } = deferredImageFactory();
            indicator.registry = registry;
            const entry = {
                isText: () => false,
                isImage: () => true,
                getStringValue: () => '[Image]',
            };
            const menuItem = {
                entry,
                label: { text: '', set_text(text) { this.text = text; } },
                previewImage: null,
                children: [],
                remove_child(img) {
                    this.children = this.children.filter(child => child !== img);
                },
                insert_child_below(img) {
                    this.previewImage = img;
                    this.children = [img];
                },
            };
            indicator.clipItemsRadioGroup.push(menuItem);
            indicator._setEntryLabel(menuItem);
            indicator._setEntryLabel(menuItem);
            requests[1].resolve(requests[1].img);
            await flushPromises();
            assertEqual(menuItem.previewImage, requests[1].img);
            requests[0].resolve(requests[0].img);
            await flushPromises();
            assertEqual(menuItem.previewImage, requests[1].img,
                'older label load must not replace the newest preview');
            assert(requests[0].img.destroyed, 'older label image must be destroyed');
        }],
        ['unit: clipboard teardown settles a pending abandoned read and clears its timer', () => {
            const { indicator, cleared } = teardownHarness();
            const settled = [];
            indicator._abandonRead = value => settled.push(value);
            indicator._abandonReadTimeout = 77;
            indicator._teardown();
            assertEqual(JSON.stringify(settled), JSON.stringify([null]),
                'teardown must resolve the abandoned read race');
            assertEqual(indicator._abandonRead, null);
            assert(cleared.includes(77), 'abandon timeout must be cleared');
            indicator._teardown();
            assertEqual(settled.length, 1, 'idempotent teardown must not settle twice');
        }],
        ['unit: settings change completing after a newer clipboard selection cannot overwrite topbar', async () => {
            const indicator = settingsChangeHarness();
            const newer = { equals: other => other === newer };
            indicator.clipItemsRadioGroup = [{ entry: newer }];
            const running = indicator._onSettingsChange();
            indicator._clipboardSerial++;
            indicator.resolveContent(newer);
            await running;
            assertEqual(indicator.updated.length, 0,
                'stale settings read must not update the topbar');

            const current = settingsChangeHarness();
            const entry = { equals: other => other === entry };
            current.clipItemsRadioGroup = [{ entry }];
            const done = current._onSettingsChange();
            current.resolveContent(entry);
            await done;
            assertEqual(current.updated.length, 1,
                'current settings read still updates the topbar');
            assertEqual(current.updated[0], entry);
        }],
    ];
}
