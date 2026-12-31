// In-process unit tests for AltTab lifecycle, cleanup and API null guards.
// All actors, windows and Shell APIs are deterministic local fakes.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-advanced-alt-tab@hsx2coder';

function readText(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function slice(src, startMark, endMark) {
    const start = src.indexOf(startMark);
    if (start < 0)
        throw new Error(`missing source marker: ${startMark}`);
    if (!endMark)
        return src.slice(start, src.lastIndexOf('\n}'));
    const end = src.indexOf(endMark, start + startMark.length);
    if (end < 0)
        throw new Error(`missing end marker: ${endMark}`);
    return src.slice(start, end);
}

function makeClass(methods, params, values) {
    const body = methods.join('\n');
    return new Function(...params,
        `class Fx {\n${body}\n}\nreturn Fx;`)(...values);
}

function screenFxHarness() {
    const src = readText(`${DIR}/src/windowFx/screenFx.js`);
    const methods = [
        slice(src, '    _onDestroyed() {', '    /** a method of the controls'),
        slice(src, '    _wrap(name, handler) {', '    _unwrap() {'),
        slice(src, '    _dropDesktop() {', '    /** the screen was asked to go'),
        slice(src, '    _disarm(run) {', '    /**\n     * The windows and the wallpaper'),
        slice(src, '    _reset() {'),
    ];
    const calls = {
        stageDisconnect: 0, windowDisconnect: 0, groupSet: 0, groupPivot: 0,
        removedSources: [],
    };
    const group = {
        disposed: false,
        set(props) {
            if (this.disposed)
                throw new Error('overviewGroup is disposed');
            calls.groupSet++;
            return props;
        },
        set_pivot_point() {
            if (this.disposed)
                throw new Error('overviewGroup is disposed');
            calls.groupPivot++;
        },
    };
    const fakeGlobal = {
        stage: {disconnectObject: () => calls.stageDisconnect++},
        window_group: {disconnectObject: () => calls.windowDisconnect++},
    };
    const fakeMain = {layoutManager: {overviewGroup: group}};
    const fakeGLib = {source_remove: id => calls.removedSources.push(id)};
    const REST = {opacity: 0, scale_x: 1, scale_y: 1};
    const Fx = makeClass(methods, ['global', 'Main', 'GLib', 'logError', 'REST'],
        [fakeGlobal, fakeMain, fakeGLib, () => {}, REST]);
    const actor = () => ({destroyed: false, destroy() { this.destroyed = true; }});
    const make = () => {
        const art = new Fx();
        const run = {wait: 11, idle: 0, guard: 0};
        Object.assign(art, {
            _destroyed: false, _started: true, _reopenApps: true, _token: 4,
            _run: run, _desktopActor: actor(), _backdrop: actor(), _screen: actor(),
            _controls: null,
        });
        return {art, run};
    };
    return {Fx, calls, group, make};
}

function closeHarness() {
    const src = readText(`${DIR}/src/windowFx/screenFx.js`);
    const methods = [
        slice(src, '    _close(stock, callback) {', '    /**\n     * The screen goes now'),
        slice(src, '    _tell(run) {', '    /** the timers of a run */'),
    ];
    const Fx = makeClass(methods, ['ControlsState', 'LEAVE_CAP'],
        [{APP_GRID: 2}, 600]);
    const make = ({pick}) => {
        const art = new Fx();
        const state = {done: 0, reset: 0, stock: 0, callback: 0, coming: [], starts: []};
        const running = {pick: {time: 900, effect: {}}, told: false, done: () => state.done++};
        Object.assign(art, {
            _take: () => running,
            _choose: () => pick,
            _reset: () => state.reset++,
            _start: (...args) => state.starts.push(args),
            _hooks: {coming: value => state.coming.push(value)},
            _controls: {_ignoreShowAppsButtonToggle: false, dash: {showAppsButton: {checked: true}}},
        });
        return {art, running, state};
    };
    return {make};
}

function focusGlowHarness(options = {}) {
    const src = readText(`${DIR}/src/windowFx/focusGlow.js`);
    const methods = [
        slice(src, '    _sync() {', '    _follow(actor) {'),
        slice(src, '    _follow(actor) {', '    _light(follower) {'),
        slice(src, '    _cancelMeasure() {', '    /** every app rounds'),
        slice(src, '    async _measure(tries) {'),
    ];
    const created = [];
    class FakeFollower {
        constructor(source) {
            this.source = source;
            this.window = source.metaWindow ?? null;
            this.frame = {
                mapped: false,
                opacity: 1,
                fadeIn() {},
                fadeOut(callback) {
                    this.fadedOut = true;
                    callback?.();
                },
                connect() {},
            };
            created.push(this);
        }
        connect(name, cb) { if (name === 'destroy') this.destroyCb = cb; }
        destroy() { this.destroyed = true; this.destroyCb?.(); }
    }
    const measureCorners = options.measureCorners ?? (async () => [12, 12]);
    const Fx = makeClass(methods, [
        'Follower', 'wanted', 'GLib', 'measureCorners',
        'windowsAreSquare', 'atRest', 'USUAL_RADII', 'logError',
    ], [
        FakeFollower, () => true, {source_remove() {}}, measureCorners,
        () => false, () => true, [12, 12], () => {},
    ]);
    const make = ({parent}) => {
        const art = new Fx();
        const lit = [];
        const actor = Object.assign({get_parent: () => parent}, {_name: 'actor'});
        Object.assign(art, {
            _followers: new Set(), _current: null, _window: {get_compositor_private: () => actor},
            _dressFollower() {}, _dress() {},
            _held: new Set(), _corners: new WeakMap(), _textures: {},
            _shapes: 0, _measureId: 0, _measureGeneration: 0,
            _light(follower) {
                if (!follower)
                    throw new Error('light called without follower');
                lit.push(follower);
            },
        });
        return {art, actor, parent, lit, created};
    };
    return {make, Fx, FakeFollower};
}

function sizingHarness() {
    const src = readText(`${DIR}/src/windowSizing/windowSizing.js`);
    const methods = [
        slice(src, '    _end() {', '    /** a window that is maximized'),
        slice(src, '    _center_(window) {'),
    ];
    const Fx = makeClass(methods, ['centeredPosition'],
        [(start, size) => ({x: start.x + (start.width - size.width) / 2,
            y: start.y + (start.height - size.height) / 2})]);
    const make = ({window}) => {
        const art = new Fx();
        let stopped = 0;
        Object.assign(art, {
            _grab: {window, start: {x: 500, y: 300, width: 900, height: 600},
                area: {x: 0, y: 0, width: 1920, height: 1080}},
            _pointer: {stop: () => stopped++, destroy() {}},
            _wanted: () => true,
        });
        return {art, stopped: () => stopped};
    };
    return {make};
}

function appGridHarness() {
    const src = readText(`${DIR}/src/windowFx/appGrid.js`);
    const methods = [
        slice(src, '    stop() {', '    _onDestroyed() {'),
        slice(src, '    _onVisible() {', '    /** nothing of an effect is left'),
        slice(src, '    _onValue() {', '    _onVisible() {'),
    ];
    const calls = {mainDisconnect: 0};
    const fakeMain = {
        overview: {
            visible: true,
            disconnectObject() { calls.mainDisconnect++; },
        },
    };
    const Fx = makeClass(methods, ['Main', 'GLib'], [fakeMain, {source_remove() {}}]);
    return {Fx, calls};
}

const apiPath = `file://${GLib.get_current_dir()}/${DIR}/lib/api.js`;
const {AltTabApi} = await import(apiPath);

function apiHarness() {
    const classes = new Set();
    const uiGroup = {
        _jpClassRefs: new Map(),
        add_style_class_name(name) { classes.add(name); },
        remove_style_class_name(name) { classes.delete(name); },
    };
    const main = {layoutManager: {uiGroup}};
    function WindowIcon() {}
    const originalInit = function (window, mode) { this.initialized = [window, mode]; };
    WindowIcon.prototype._init = originalInit;
    const altTab = {WindowIcon, APP_ICON_SIZE: 64, APP_ICON_SIZE_SMALL: 48, WINDOW_PREVIEW_SIZE: 106};
    const api = new AltTabApi({Main: main, AltTab: altTab}, 50);
    return {api, classes, WindowIcon, originalInit, main, altTab};
}

export function run({assert, assertEqual}) {
    return [
        ['unit A1: overview destruction destroys screen actors and is idempotent', async () => {
            const f = screenFxHarness();
            const {art, run} = f.make();
            const actors = [art._desktopActor, art._backdrop, art._screen];
            art._onDestroyed();
            assert(actors.every(a => a.destroyed), 'desktop/backdrop/screen actors are destroyed');
            assertEqual(art._desktopActor, null);
            assertEqual(art._backdrop, null);
            assertEqual(art._screen, null);
            assertEqual(art._run, null, 'running effect is cleared');
            assertEqual(f.calls.removedSources.length, 1, 'run timer is removed');
            assertEqual(run.wait, 0, 'timer id is cleared');
            assertEqual(f.calls.stageDisconnect, 1);
            assertEqual(f.calls.windowDisconnect, 1);
            art._onDestroyed();
            assertEqual(f.calls.stageDisconnect, 1, 'second destruction is a no-op');
            assertEqual(f.calls.windowDisconnect, 1, 'second destruction is a no-op');
        }],
        ['unit A1: destroyed screen wrapper passes through and reset skips overviewGroup', async () => {
            const f = screenFxHarness();
            const {art} = f.make();
            let stockCalls = 0;
            let handled = 0;
            const controls = {
                animateToOverview(...args) {
                    stockCalls++;
                    return ['stock', ...args];
                },
            };
            art._controls = controls;
            art._patched = [];
            art._open = () => { handled++; return 'handled'; };
            art._finish = () => {};
            art._wrap('animateToOverview', (stock, state, callback) => art._open(stock, state, callback));
            art._onDestroyed();
            const result = controls.animateToOverview(2);
            assertEqual(result[0], 'stock', 'destroyed wrapper calls GNOME stock method');
            assertEqual(stockCalls, 1);
            assertEqual(handled, 0, 'destroyed wrapper does not run extension handler');
            f.group.disposed = true;
            art._reset();
            assertEqual(f.calls.groupSet, 0, 'reset must not touch destroyed overviewGroup');
            assertEqual(f.calls.groupPivot, 0, 'reset must not set pivot on destroyed overviewGroup');
        }],
        ['unit A3: closing while opening resolves the running run exactly once', async () => {
            const f = closeHarness();
            const noEffect = f.make({pick: null});
            let stock = 0;
            let callback = 0;
            noEffect.art._close(cb => { stock++; cb?.(); }, () => callback++);
            assertEqual(noEffect.state.done, 1, 'old open callback is told even without a close effect');
            assertEqual(noEffect.running.told, true, 'run is marked told');
            assertEqual(noEffect.state.reset, 1);
            assertEqual(noEffect.state.coming.join(','), 'false');
            assertEqual(stock, 1);
            assertEqual(callback, 1);

            const withEffect = f.make({pick: {time: 300, effect: {}}});
            withEffect.art._close(() => {}, () => {});
            assertEqual(withEffect.state.done, 1, 'old open callback is told before close effect starts');
            assertEqual(withEffect.state.starts.length, 1, 'close effect starts once');
            assertEqual(withEffect.state.starts[0][3], withEffect.running, 'close effect resumes from old run');
        }],
        ['unit A5: orphaned window actor is not followed or leaked', async () => {
            const f = focusGlowHarness();
            const orphan = f.make({parent: null});
            orphan.art._sync();
            assertEqual(orphan.art._current, null, 'no glow follower is assigned');
            assertEqual(orphan.art._followers.size, 0, 'no follower remains in the set');
            assertEqual(orphan.created.length, 0, 'no follower actor is created without a parent');
            assertEqual(orphan.lit.length, 0, 'nothing is lit');

            const parent = {inserted: [], insert_child_above(follower, source) { this.inserted.push([follower, source]); }};
            const attached = f.make({parent});
            attached.art._sync();
            assert(attached.art._current, 'attached actor gets a follower');
            assertEqual(attached.art._followers.size, 1);
            assertEqual(parent.inserted.length, 1, 'follower is inserted above the window actor');
            assertEqual(attached.lit.length, 1, 'attached follower is lit exactly once');
        }],
        ['unit A8: dropping the focused window cancels an in-flight corner readback', async () => {
            let resolveMeasure;
            const pendingMeasure = new Promise(resolve => { resolveMeasure = resolve; });
            const f = focusGlowHarness({measureCorners: () => pendingMeasure});
            const rectCalls = [];
            const window = {
                get_frame_rect() {
                    rectCalls.push(true);
                    return {width: 800, height: 600};
                },
            };
            const source = {
                metaWindow: window,
                scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0,
            };
            const art = new f.Fx();
            const follower = new f.FakeFollower(source);
            follower.mapped = true;
            const droppedWindow = {get_compositor_private: () => null};
            Object.assign(art, {
                _followers: new Set([follower]),
                _current: follower,
                _window: droppedWindow,
                _held: new Set(),
                _corners: new WeakMap(),
                _textures: {},
                _shapes: 0,
                _measureId: 0,
                _measureGeneration: 0,
                _dressFollower() {},
                _dress() {},
                _light() {},
            });

            const pending = art._measure(1);
            assertEqual(rectCalls.length, 1, 'measurement read the frame before awaiting corners');
            art._sync();
            assertEqual(art._current, null, 'no-actor sync drops the focused follower');
            resolveMeasure([12, 12]);
            await pending;
            assertEqual(rectCalls.length, 1,
                'corner readback finishing after the window is dropped does not read the frame again');
            assertEqual(art._corners.has(window), false,
                'stale corner measurement is not cached for the dropped window');
        }],
        ['unit A6: window sizing ends grab safely after window disposal', async () => {
            const disposed = sizingHarness().make({window: {
                get_disposed: () => true,
                disconnectObject() { throw new Error('disposed window'); },
            }});
            let error = null;
            try { disposed.art._end(); } catch (e) { error = e; }
            assertEqual(error, null, 'disposed window must not reject signal cleanup');
            assertEqual(disposed.art._grab, null, 'grab state is cleared');
            assertEqual(disposed.stopped(), 1, 'pointer speed is stopped');

            const throwing = sizingHarness().make({window: {
                get_disposed: () => false,
                disconnectObject() { throw new Error('window vanished'); },
            }});
            try { throwing.art._end(); } catch (_e) {}
            assertEqual(throwing.art._grab, null, 'grab state is cleared even if disconnect throws');
            assertEqual(throwing.stopped(), 1, 'pointer speed is stopped even if disconnect throws');

            const centered = sizingHarness().make({window: {
                get_disposed: () => true,
                get_frame_rect() { throw new Error('disposed rect'); },
                move_frame() { throw new Error('disposed move'); },
            }});
            let centerError = null;
            try { centered.art._center_(centered.art._grab.window); } catch (e) { centerError = e; }
            assertEqual(centerError, null, 'centering skips a disposed window');

            let moved = null;
            const alive = sizingHarness().make({window: {
                get_disposed: () => false,
                get_frame_rect: () => ({x: 510, y: 300, width: 1000, height: 700}),
                move_frame: (...args) => { moved = args; },
            }});
            alive.art._center_(alive.art._grab.window);
            assertEqual(moved?.join(','), 'true,450,250', 'live centered resize still moves the window');
        }],
        ['unit A7: app grid stop disconnects live objects after destruction and guards handlers', async () => {
            const f = appGridHarness();
            const disc = {adj: 0, app: 0, box: 0, unwatch: 0, forget: []};
            const live = key => ({get_disposed: () => false, disconnectObject() { disc[key]++; }});
            const adj = live('adj');
            const app = live('app');
            const box = live('box');
            const art = new f.Fx();
            Object.assign(art, {
                _started: true, _destroyed: true, _adj: adj, _appDisplay: app, _box: box,
                _controls: null, _layout: null, _original: null,
                _button: {forget(arg) { disc.forget.push(arg); }},
                _unwatch: () => disc.unwatch++,
                _abandon: () => { throw new Error('destroyed stop must not abandon'); },
                _restoreLayout: () => { throw new Error('destroyed stop must not restore layout'); },
            });
            art.stop();
            assertEqual(disc.adj, 1, 'live adjustment is disconnected after box destruction');
            assertEqual(disc.app, 1, 'live app display is disconnected');
            assertEqual(disc.box, 1, 'box is disconnected');
            assertEqual(disc.unwatch, 1);
            assertEqual(disc.forget.join(','), 'true');
            assertEqual(art._adj, null);
            assertEqual(art._appDisplay, null);
            art.stop();
            assertEqual(disc.adj, 1, 'second stop is idempotent');
            assertEqual(f.calls.mainDisconnect, 1, 'overview disconnected once');
            assertEqual(disc.unwatch, 1);

            const disposed = new f.Fx();
            const disc2 = {adj: 0, app: 0, box: 0};
            const gone = key => ({
                get_disposed: () => true,
                disconnectObject() { disc2[key]++; throw new Error('disposed'); },
            });
            Object.assign(disposed, {
                _started: true, _destroyed: true, _adj: gone('adj'), _appDisplay: gone('app'),
                _box: gone('box'), _button: {forget() {}}, _unwatch() {}, _original: null,
            });
            let stopError = null;
            try { disposed.stop(); } catch (e) { stopError = e; }
            assertEqual(stopError, null, 'disposed overview objects do not break stop');
            assertEqual(disc2.adj + disc2.app + disc2.box, 0, 'disposed objects are not touched');

            const stopped = new f.Fx();
            Object.assign(stopped, {
                _started: false, _destroyed: true, _adj: null, _appDisplay: null, _box: null,
                _button: {forget() {}}, _unwatch() {}, _original: null,
            });
            let handlerError = null;
            try {
                stopped._onValue();
                stopped._onVisible();
            } catch (e) { handlerError = e; }
            assertEqual(handlerError, null, 'signal handlers return safely after stop');
        }],
        ['unit A2: AltTab API close restores state when SwitcherPopup is absent', async () => {
            const h = apiHarness();
            h.api.open();
            const cls = 'just-perfection-api-gnome50';
            assert(h.classes.has(cls), 'precondition: open adds shell style class');
            h.api.altTabIconSetSize(80);
            assert(h.WindowIcon.prototype._init !== h.originalInit, 'precondition: size patch installed');
            let error = null;
            try { h.api.close(); } catch (e) { error = e; }
            assertEqual(error, null, 'close must not throw without SwitcherPopup dependency');
            assert(!h.classes.has(cls), 'shell style class is removed');
            assertEqual(h.WindowIcon.prototype._init, h.originalInit, 'WindowIcon prototype is restored');
            assertEqual('_initOld' in h.WindowIcon.prototype, false, 'saved init is deleted');
        }],
        ['unit A2: missing SwitcherPopup does not break removeSwitcherPopupDelay', async () => {
            const h = apiHarness();
            let error = null;
            try { h.api.removeSwitcherPopupDelay(); } catch (e) { error = e; }
            assertEqual(error, null, 'removeSwitcherPopupDelay returns safely without dependency');
        }],
        ['unit A2: SwitcherPopup delay patch still restores with dependency present', async () => {
            const h = apiHarness();
            function SwitcherPopup() {}
            const originalShow = function () { return true; };
            SwitcherPopup.prototype.show = originalShow;
            const api = new AltTabApi({Main: h.main, AltTab: h.altTab,
                SwitcherPopup: {SwitcherPopup}}, 50);
            api.removeSwitcherPopupDelay();
            assert(SwitcherPopup.prototype.show !== originalShow, 'show is patched');
            assertEqual(SwitcherPopup.prototype.showOld, originalShow, 'original show is saved');
            api.close();
            assertEqual(SwitcherPopup.prototype.show, originalShow, 'original show is restored');
        }],
    ];
}
