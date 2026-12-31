// Unit tests for taskbar hover timeout lifecycle, scale, fan descriptor
// destruction flags and overflow stack pill preview cleanup. No Shell, GTK or
// live actors are created; all widgets and timers are local fakes.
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

function timeoutsHandler() {
    const entries = new Map();
    const adds = [];
    return {
        adds,
        entries,
        add([name, delay, cb]) {
            adds.push({name, delay, cb});
            entries.set(name, {delay, cb});
        },
        remove(name) {
            entries.delete(name);
        },
        getId(name) {
            return entries.has(name) ? 1 : 0;
        },
        fire(name) {
            const entry = entries.get(name);
            if (!entry)
                return false;
            entries.delete(name);
            entry.cb();
            return true;
        },
    };
}

function emitter() {
    let nextId = 1;
    const handlers = new Map();
    return {
        handlers,
        connect(name, cb) {
            const id = nextId++;
            handlers.set(id, {name, cb});
            return id;
        },
        disconnect(id) {
            handlers.delete(id);
        },
        emit(name, ...args) {
            for (const {name: event, cb} of [...handlers.values()]) {
                if (event === name)
                    cb(this, ...args);
            }
        },
    };
}

function labelHarness() {
    const source = read(`${ROOT}taskbar.js`);
    const hoverMatch = source.match(/const DASH_ITEM_HOVER_TIMEOUT = ([0-9.]+)/);
    if (!hoverMatch)
        throw new Error('DASH_ITEM_HOVER_TIMEOUT not found');
    const hoverTimeout = Number(hoverMatch[1]);
    const methods = [
        extractMethod(source, '_hookUpLabel(item, syncHandler) {'),
        extractMethod(source, '_syncLabel(item, syncHandler) {'),
    ];
    const isSafeActor = actor => Boolean(actor) &&
        actor._isDestroyed !== true && actor._destroyed !== true;
    const Fx = new Function('DASH_ITEM_HOVER_TIMEOUT', '_isSafeActor', 'T2', 'T3',
        `return class {\n${methods.join('\n')}\n};`)(hoverTimeout, isSafeActor,
        'showLabelTimeout', 'resetHoverTimeout');
    const makeSync = () => Object.assign(emitter(), {
        shouldShow: true,
        shouldShowTooltip() { return this.shouldShow; },
    });
    const makeItem = () => {
        const handlers = new Map();
        let nextId = 1;
        const item = {
            _isDestroyed: false,
            showCalls: 0,
            hideCalls: 0,
            child: Object.assign(emitter(), {hover: true, get_hover() { return this.hover; }}),
            handlers,
            connect(name, cb) {
                const id = nextId++;
                handlers.set(id, {name, cb});
                return id;
            },
            disconnect(id) {
                handlers.delete(id);
            },
            showLabel() { this.showCalls++; },
            hideLabel() { this.hideCalls++; },
            destroy() {
                this._isDestroyed = true;
                for (const {name, cb} of [...handlers.values()]) {
                    if (name === 'destroy')
                        cb(this);
                }
            },
        };
        return item;
    };
    const make = () => {
        const timeouts = timeoutsHandler();
        const art = new Fx();
        Object.assign(art, {
            _timeoutsHandler: timeouts,
            _labelShowing: false,
            _labelShowingItem: null,
            _labelTimeoutItem: null,
            _resetHoverTimeoutItem: null,
            _hoverScrollIcon: null,
            _itemMenuStateChanged() {},
        });
        return {art, timeouts};
    };
    return {make, makeItem, makeSync, hoverTimeout};
}

function taskbarIconsHarness() {
    const source = read(`${ROOT}taskbar.js`);
    const watchText = extractMethod(source, 'function _watchDestroy(actor) {');
    const watchDestroy = new Function(`return (${watchText});`)();
    const getIcons = extractMethod(source, '_getTaskbarIcons(includeAnimated) {');
    const Fx = new Function('_watchDestroy', `return class {\n${getIcons}\n};`)(watchDestroy);
    return {Fx};
}

function stackPillHarness() {
    const source = read(`${ROOT}taskbar.js`);
    const methods = [
        extractMethod(source, '_updateStackPill(pill, hiddenDescriptors) {'),
        extractMethod(source, '_applyStackPill(pill, hiddenDescriptors) {'),
    ];
    const Fx = new Function(`return class {\n${methods.join('\n')}\n};`)();
    const makePill = () => {
        const grid = {
            children: [],
            destroyCalls: 0,
            layout_manager: {
                attach(icon, col, row, width, height) {
                    grid.children.push({icon, col, row, width, height});
                },
            },
            destroy_all_children() {
                grid.destroyCalls++;
                grid.children.length = 0;
            },
        };
        return {
            visible: false,
            _items: [],
            _previewKey: '',
            _grid: grid,
            _countLabel: {text: ''},
            _beaconDot: {},
            _tileSide: 0,
            _tile: {style: ''},
        };
    };
    const makeCtx = () => {
        const ctx = new Fx();
        Object.assign(ctx, {
            overflowFan: null,
            _sizeStackTile: () => 24,
            _updateBeaconWidget() {},
            _dtpPanel: {geom: {vertical: false}},
            iconSize: 24,
        });
        return ctx;
    };
    return {makePill, makeCtx};
}

function descriptor(appId, windowId) {
    return {
        app: {get_id: () => appId, create_icon_texture: size => ({size})},
        window: windowId === null ? null : {get_id: () => windowId},
        delegate: {id: 'delegate'},
        id: windowId === null ? appId : `${appId}:${windowId}`,
        label: 'app',
        isLauncher: false,
        isRunning: true,
        isFocused: false,
        notifState: null,
    };
}

export function run({assert, assertEqual}) {
    return [
        ['unit F8: destroyed taskbar item clears hover label timeout and cannot show label', () => {
            const h = labelHarness();
            const {art, timeouts} = h.make();
            const item = h.makeItem();
            const sync = h.makeSync();
            art._hookUpLabel(item, sync);
            item.child.hover = true;
            item.child.emit('notify::hover');
            assert(timeouts.entries.has('showLabelTimeout'), 'T2 scheduled on hover');
            const timer = timeouts.entries.get('showLabelTimeout');
            item.destroy();
            assertEqual(timeouts.getId('showLabelTimeout'), 0,
                'destroy removes the owned show-label timeout');
            timer.cb();
            assertEqual(item.showCalls, 0, 'destroyed item never shows its label');
            assertEqual(art._labelShowing, false, 'stale T2 callback does not set _labelShowing');

            const item2 = h.makeItem();
            const sync2 = h.makeSync();
            art._hookUpLabel(item2, sync2);
            item2.child.hover = true;
            item2.child.emit('notify::hover');
            timeouts.fire('showLabelTimeout');
            assertEqual(art._labelShowing, true, 'live item label is showing');
            assertEqual(item2.showCalls, 1, 'live item shows its label once');
            sync2.shouldShow = false;
            sync2.emit('sync-tooltip');
            assert(timeouts.entries.has('resetHoverTimeout'), 'T3 scheduled on leave');
            const resetTimer = timeouts.entries.get('resetHoverTimeout');
            item2.destroy();
            assertEqual(timeouts.getId('resetHoverTimeout'), 0,
                'destroy removes the owned reset-hover timeout');
            assertEqual(art._labelShowing, false,
                'destroying the label-owning item clears _labelShowing');
            resetTimer.cb();
            assertEqual(art._labelShowing, false,
                'stale reset-hover callback does not re-arm showing state');
            assertEqual(item2.showCalls, 1, 'stale reset-hover callback does not re-show label');
        }],
        ['unit L1: destroying the label-owning item makes the next label wait the full timeout', () => {
            const h = labelHarness();
            const {art, timeouts} = h.make();
            const owner = h.makeItem();
            const ownerSync = h.makeSync();
            art._hookUpLabel(owner, ownerSync);
            owner.child.hover = true;
            owner.child.emit('notify::hover');
            timeouts.fire('showLabelTimeout');
            assertEqual(art._labelShowing, true, 'owner label is showing');
            assertEqual(owner.showCalls, 1);
            owner.destroy();
            assertEqual(art._labelShowing, false, 'destroy resets showing state');

            const next = h.makeItem();
            const nextSync = h.makeSync();
            art._hookUpLabel(next, nextSync);
            next.child.emit('notify::hover');
            const adds = timeouts.adds.filter(entry => entry.name === 'showLabelTimeout');
            const last = adds[adds.length - 1];
            assertEqual(last.delay, 300, 'next icon waits the full hover timeout');
        }],
        ['unit F12: hover label timeouts use milliseconds', () => {
            const h = labelHarness();
            assertEqual(h.hoverTimeout, 300, 'hover timeout constant is in milliseconds');
            const {art, timeouts} = h.make();
            const item = h.makeItem();
            art._syncLabel(item, null);
            const t2 = timeouts.adds.find(entry => entry.name === 'showLabelTimeout');
            assert(t2 && t2.delay >= 100, 'show-label timeout is at least 100 ms');
            art._labelShowing = true;
            item.child.hover = false;
            art._syncLabel(item, null);
            const t3 = timeouts.adds.find(entry => entry.name === 'resetHoverTimeout');
            assert(t3 && t3.delay >= 100, 'reset-hover timeout is at least 100 ms');
        }],
        ['unit F14: taskbar icons watch the delegate actor for destroy', () => {
            const h = taskbarIconsHarness();
            const ctx = new h.Fx();
            const delegate = Object.assign(emitter(), {icon: {}});
            delegate._isDestroyed = undefined;
            const actor = Object.assign(emitter(), {
                _isDestroyed: false,
                _destroyed: false,
                animatingOut: false,
                child: {_delegate: delegate},
            });
            ctx._box = {get_children: () => [actor]};
            const icons = ctx._getTaskbarIcons();
            assertEqual(icons.length, 1, 'icon is returned as safe initially');
            assertEqual(delegate._isDestroyed, false,
                'descriptor appIcon gets a JS destroy flag');
            assertEqual(delegate._isDestroyWatched, true,
                'descriptor appIcon destroy is watched');
            delegate.emit('destroy');
            assertEqual(delegate._isDestroyed, true,
                'actor destroy flips the descriptor appIcon flag');
        }],
        ['unit F15: hidden stack pill drops preview actors and keys per window', () => {
            const h = stackPillHarness();
            const ctx = h.makeCtx();
            const pill = h.makePill();
            const first = descriptor('app', 1);
            const second = descriptor('app', 2);
            ctx._updateStackPill(pill, [first]);
            assertEqual(pill._grid.children.length, 1, 'first preview icon shown');
            const firstKey = pill._previewKey;
            ctx._applyStackPill(pill, []);
            assertEqual(pill.visible, false, 'empty pill is hidden');
            assertEqual(pill._grid.children.length, 0, 'hidden pill drops stale preview actors');
            assertEqual(pill._previewKey, '', 'hidden pill resets preview key');

            ctx._updateStackPill(pill, [first]);
            ctx._updateStackPill(pill, [second]);
            assert(pill._previewKey !== firstKey,
                'two windows of the same app produce different preview keys');
        }],
    ];
}
