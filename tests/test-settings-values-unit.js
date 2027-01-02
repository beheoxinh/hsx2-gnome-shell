// Headless unit: setting values that broke the Shell, each run through the real
// function cut from the source, against fakes.
import GLib from 'gi://GLib';

const DTP = 'modules/alienware-dash-to-panel@hsx2coder';
const ALT_TAB = 'modules/alienware-advanced-alt-tab@hsx2coder';

function read(path) {
    return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
}

function slice(path, from, to) {
    const source = read(path);
    const start = source.indexOf(from), end = source.indexOf(to, start);
    if (start === -1 || end === -1)
        throw new Error(`${path}: no block ${from} .. ${to}`);
    return source.slice(start, end);
}

function evaluate(body, mocks, result) {
    return new Function(...Object.keys(mocks), `${body}\nreturn ${result};`)(...Object.values(mocks));
}

// --- taskbar: pinned divider whose target item is already destroyed ---

function allocateDivider(target) {
    class ActorBox { x1 = 0; x2 = 0; y1 = 0; y2 = 0; }
    const methods = evaluate(
        slice(`${DTP}/taskbar.js`, 'function _isSafeActor', '// Marks an actor as gone'), {
            Utils: {sanitizeBox() {}, finiteSize: value => value},
            Clutter: {ActorBox, TextDirection: {RTL: 1}, get_default_text_direction: () => 0},
            St: {Side: {TOP: 0, LEFT: 3}},
            OverflowMode: {PAGE_SNAP: 'page-snap'},
        }, `{${slice(`${DTP}/taskbar.js`,
            "vfunc_allocate(box) {\n      Utils.sanitizeBox(box, 'taskbar')\n",
            'vfunc_get_preferred_width(forHeight) {')}}`);
    const divider = {
        visible: true, opacity: 255, box: null,
        allocate({x1, x2, y1, y2}) { this.box = [x1, x2, y1, y2].join(); },
    };
    methods.set_allocation = () => {};
    methods.get_text_direction = () => 0;
    methods._delegate = {
        dtpPanel: {
            geom: {vertical: false, position: 2},
            fixedCoord: {c1: 'y1', c2: 'y2'},
            varCoord: {c1: 'x1', c2: 'x2'},
            sizeFunc: 'get_preferred_width',
            getOrientation: () => 'horizontal',
        },
        _scrollView: {
            get_preferred_width: () => [0, 400],
            allocate() {},
            hadjustment: {get_values: () => [0, 0, 400, 0, 0, 400]},
        },
        _pinnedDivider: divider,
        _dividerTargetItem: target,
        iconSize: 32,
        _maybeUpdateScrollviewFade() {},
        _needsLayoutFor: () => false,
        _getOverflowMode: () => 'none',
    };
    methods.vfunc_allocate({x1: 0, x2: 500, y1: 0, y2: 48});
    return divider;
}

// --- dash-to-panel: the panel's context menu ---

function showAppsMenu(entries) {
    const titles = [], errors = [];
    const dummyCursor = {};
    const methods = evaluate('', {
        Main: {layoutManager: {dummyCursor}},
        SETTINGS: {
            get_string: () => entries,
            get_strv: () => [],
            get_boolean: () => false,
        },
        TERMINALSETTINGS: null,
        GLib: {find_program_in_path: program => `/usr/bin/${program}`},
        // gettext refuses anything that is not a string
        _: text => {
            if (typeof text !== 'string')
                throw new TypeError(`Expected type string for argument 'msgid' but got type ${typeof text}`);
            return text;
        },
        Util: {spawn() {}},
        Utils: {},
        DTP_EXTENSION: {},
        PopupMenu: {PopupSeparatorMenuItem: class {}},
        logError: e => errors.push(e.message),
    }, `{${slice(`${DTP}/appIcons.js`, 'updateItems(sourceActor) {\n    try {\n      this.sourceActor',
        '_appendSeparator() {\n    let separator').replace(/\n {2}(\/\/[^\n]*\n {2})?(?=_append(Item|List)\()/g, ',\n')}}`);
    Object.assign(methods, {
        _dtpPanel: {_onShowDesktopButtonPress() {}},
        removeAll() {},
        addMenuItem() {},
        _appendSeparator() {},
        _appendMenuItem(title) {
            titles.push(title);
            return {connect() {}};
        },
        _killAloneProcess() {},
    });
    methods.updateItems(dummyCursor);
    return {titles, errors};
}

// --- dash-to-panel: stored panel layout and size ---

function monitorSetting(stored) {
    return {
        getSettingsJson: () => stored,
        monitorIndexToId: {},
        availableMonitors: [],
    };
}

function elementPositions(stored) {
    const path = `${DTP}/panelSettings.js`;
    const Pos = evaluate(read(`${DTP}/panelPositions.js`).replaceAll('export ', ''), {}, '{defaults}');
    const get = evaluate(
        (slice(path, 'function getMonitorSetting', 'function setMonitorSetting') +
            slice(path, 'export function getPanelElementPositions', 'export function setPanelElementPositions'))
            .replaceAll('export ', ''),
        {...monitorSetting({0: stored}), Pos, useCache: false, cache: {}},
        'getPanelElementPositions');
    return {merged: get({}, 0), defaults: Pos.defaults.map(e => e.element)};
}

function panelSize(stored, deprecatedSize) {
    const path = `${DTP}/panelSettings.js`;
    const get = evaluate(
        (slice(path, 'function getMonitorSetting', 'function setMonitorSetting') +
            slice(path, 'export function getPanelSize', 'export function setPanelSize'))
            .replaceAll('export ', ''),
        monitorSetting(stored), 'getPanelSize');
    return get({get_int: () => deprecatedSize}, 0);
}

function adjustPanelMenuButton(button) {
    const methods = evaluate('', {}, `{${slice(`${DTP}/panelManager.js`,
        '_adjustPanelMenuButton(button, monitor, arrowSide) {',
        '_getBoxPointerPreferredHeight(boxPointer, alloc, monitor) {')}}`);
    methods._adjustPanelMenuButton(button, {}, 2);
}

// --- advanced alt-tab ---

// GSettings in delay mode: the new value reads back and 'changed' is emitted at
// once, while the option cache is only refreshed 100 ms later.
function storedPreviewMode(value) {
    const settingsJs = `${ALT_TAB}/src/settings.js`;
    const options = evaluate('', {},
        `{${slice(settingsJs, 'get(option, updateCache = false) {', 'set(option, value) {')},
          ${slice(settingsJs, 'set(option, value) {', 'getDefault(option) {')}}`);
    const extension = evaluate('', {},
        `{${slice(`${ALT_TAB}/extension.js`, '_updateSettings(settings, key) {', '_updateDashVisibility(reset) {')}}`);
    const result = {stored: value, writes: 0};
    options.options = {switcherPopupPreviewSelected: ['int', 'switcher-popup-preview-selected']};
    options.cachedOptions = {switcherPopupPreviewSelected: value};
    options._gSettings = {
        get_value: () => ({deep_unpack: () => result.stored}),
        set_int(_key, next) {
            if (++result.writes > 3)
                throw new Error('the same value is written again from its own changed handler');
            result.stored = next;
            extension._updateSettings(null, 'switcher-popup-preview-selected');
        },
    };
    extension._opt = options;
    extension._updateSettings(null, 'switcher-popup-theme');
    return result;
}

function hotEdgeBarriers(position, monitors) {
    const barriers = [], errors = [];
    class Barrier {
        constructor(props) { barriers.push(props); }
        get backend() { return null; }
    }
    const methods = evaluate('', {
        Meta: {
            Barrier,
            BarrierDirection: {POSITIVE_Y: 2, NEGATIVE_Y: 8},
            is_wayland_compositor: () => true,
        },
        global: {
            backend: {},
            display: {get_primary_monitor: () => 0, get_monitor_geometry: i => monitors[i]},
        },
        Main: {layoutManager: {monitors, connect: () => 1}},
        Layout: {PressureBarrier: class { connect() {} addBarrier() {} }},
        Shell: {ActionMode: {NORMAL: 1, OVERVIEW: 2}},
        HOT_CORNER_PRESSURE_TIMEOUT: 1000,
        GLib: {},
        logError: e => errors.push(e.message),
    }, `{${slice(`${ALT_TAB}/extension.js`, '_updateHotTrigger() {', '_removePressureBarrier() {\n')}}`);
    const options = {hotEdgePosition: position, hotEdgeMonitor: true, hotEdgeWidth: 50, hotEdgePressure: 100};
    Object.assign(methods, {
        _opt: {get: name => options[name]},
        _removePressureBarrier() {},
        _onPressureTriggered() {},
        _monitorsChangedConId: 0,
    });
    methods._updateHotTrigger();
    return {barriers, errors};
}

export function run({assert, assertEqual}) {
    return [
        ['unit: a destroyed divider target is not read and the divider collapses', () => {
            const read_ = [];
            const divider = allocateDivider({
                _isDestroyed: true,
                get visible() { read_.push('visible'); return false; },
                get_allocation_box() { read_.push('allocation'); return {x1: 100, x2: 140}; },
            });
            assertEqual(read_.join(), '', 'members of the destroyed actor were read');
            assertEqual(divider.box, '0,0,0,0');
            assertEqual(divider.opacity, 0);
            const live = allocateDivider({visible: true, get_allocation_box: () => ({x1: 100, x2: 140})});
            assertEqual(live.opacity, 255, 'a live target lost its divider');
        }],
        ['unit: a malformed context-menu-entries value keeps the rest of the menu', () => {
            const good = '{"title":"Good","cmd":"true"}';
            const values = [
                ['', 0], ['{', 0], ['null', 0], ['{}', 0], ['5', 0],
                [`[null,${good}]`, 1], [`[{},${good}]`, 1], [`[{"title":"x","cmd":5},${good}]`, 1],
                [`[{"cmd":"true"},${good}]`, 1],
            ];
            for (const [value, entries] of values) {
                const {titles, errors} = showAppsMenu(value);
                assertEqual(errors.join('; '), '', `${value} logged`);
                assert(titles.includes('Lock taskbar'), `${value}: the menu stops before Lock taskbar`);
                assertEqual(titles.filter(t => t === 'Good').length, entries, `${value}: valid entry`);
            }
        }],
        ['unit: a null stored panel element still yields every element', () => {
            const kept = {element: 'taskbar', visible: false, position: 'stackedTL'};
            for (const stored of [[null], [null, kept, null]]) {
                const {merged, defaults} = elementPositions(stored);
                assertEqual(merged.map(e => e?.element).sort().join(), [...defaults].sort().join());
                if (stored.includes(kept))
                    assertEqual(merged.find(e => e.element === 'taskbar').visible, false, 'stored entry lost');
            }
        }],
        ['unit: a panel size that is not a number falls back to panel-size', () => {
            for (const value of ['x', {}, [], -4]) {
                assertEqual(panelSize({0: value}, 32), 32, `${JSON.stringify(value)} was returned`);
                assertEqual(panelSize({0: value}, 0), 48);
            }
            assertEqual(panelSize({0: 40}, 32), 40);
            // a hand-edited "64" still means 64, as a number so that sizes add up
            assertEqual(panelSize({0: '64'}, 32), 64);
        }],
        ['unit: a panel button whose menu has no box pointer is left alone', () => {
            // PanelMenu.Button without a menu of its own (Activities) has a dummy one
            adjustPanelMenuButton({menu: {}});
            const button = {menu: {_boxPointer: {sourceActor: 'old', vfunc_get_preferred_height() {}}}};
            adjustPanelMenuButton(button);
            assertEqual(button.menu._boxPointer.sourceActor, button, 'a real menu was not adjusted');
        }],
        ['unit: the removed preview mode 3 is rewritten to 2 once', () => {
            const {stored, writes} = storedPreviewMode(3);
            assertEqual(stored, 2);
            assertEqual(writes, 1);
        }],
        ['unit: a top hot edge never places its barrier above the stage', () => {
            const monitor = {x: 0, y: 0, width: 1920, height: 1080};
            const top = hotEdgeBarriers(1, [monitor]);
            assertEqual(top.errors.join('; '), '');
            assertEqual(top.barriers.length, 1);
            assert(top.barriers[0].y1 >= 0 && top.barriers[0].y2 >= 0, `top barrier at y=${top.barriers[0].y1}`);
            assertEqual(hotEdgeBarriers(2, [monitor]).barriers[0].y1, 1079, 'the bottom barrier moved');
        }],
    ];
}
