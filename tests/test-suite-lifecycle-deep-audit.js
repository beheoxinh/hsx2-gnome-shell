// Headless unit tests for shared/root lifecycle findings R1, R2, R3, R5, R6, R7.
// In-process fakes only: no shell, no services, no live session.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return {promise, resolve, reject};
}

async function flush() {
    for (let i = 0; i < 20; i++)
        await Promise.resolve();
}

function sliceTopLevel(src, head) {
    const start = src.indexOf(head);
    if (start === -1)
        return '';
    return src.slice(start, src.indexOf('\n}\n', start) + 3);
}

function sliceMethod(src, head) {
    const start = src.indexOf(head);
    if (start === -1)
        throw new Error(`${head} not found`);
    return src.slice(start, src.indexOf('\n    }\n', start) + 7);
}

// ---------------------------------------------------------------- R1
function extensionStylesheetHarness({locked = true, enablable = true} = {}) {
    const source = readText('extension.js');
    const methods = [
        sliceMethod(source, '    _teardown() {'),
        sliceMethod(source, '    _ensureStylesheetsLoaded() {'),
        sliceMethod(source, '    async _ensureStylesheetsLoadedStaged(turns, isCancelled) {'),
    ].join('\n');
    const helpers = [
        '_unloadStylesheetUris',
        '_parkStylesheets',
        '_clearParkedStylesheets',
    ].map(name => {
        const head = `function ${name}(`;
        const start = source.indexOf(head);
        if (start === -1)
            return '';
        return source.slice(start, source.indexOf('\n}\n', start) + 3);
    }).join('\n');

    const unloaded = [];
    const theme = {
        unload_stylesheet(file) {
            unloaded.push(file.get_uri());
        },
    };
    const registered = new Map();
    let nextToken = 1;
    const onShieldFxUninstall = cb => {
        const token = nextToken++;
        registered.set(token, cb);
        return () => registered.delete(token);
    };
    const fireUninstall = () => {
        const callbacks = [...registered.values()];
        registered.clear();
        for (const cb of callbacks)
            cb();
    };

    const Suite = new Function(
        'withBatchedUiClasses', 'MODULES', 'uninstallPanelKeeper',
        'St', 'global', 'Gio', 'log', 'logError',
        'onShieldFxUninstall', 'shellEnablesAgain',
        `let _parkedStylesheets = null;
         let _parkedCleanup = null;
         ${helpers}
         return class {
            constructor() {
                this.uuid = 'alienware-suite@unit';
                this._loaded = new Map();
                this._inFlightModules = new Set();
                this._loadedStylesheets = null;
                this._loadedTheme = null;
                this._stylesheetsComplete = false;
                this._lockState = ${locked ? 'true' : 'false'};
                this._loads = 0;
            }
            _isLockedState() { return this._lockState; }
            _disableModule() {}
            _loadStylesheetsUnmapped() { this._loads++; }
            ${methods}
         };`,
    )(
        fn => fn(),
        [],
        () => {},
        {ThemeContext: {get_for_stage: () => ({get_theme: () => theme})}},
        {stage: {}},
        {File: {new_for_uri: uri => ({get_uri: () => uri})}},
        () => {},
        () => {},
        onShieldFxUninstall,
        () => enablable,
    );

    const suite = new Suite();
    suite._loadedStylesheets = ['file:///suite.css', 'file:///module.css'];
    suite._loadedTheme = theme;
    suite._stylesheetsComplete = true;

    return {
        suite,
        theme,
        unloaded,
        registered,
        fireUninstall,
        getParked: () => {
            // No direct access to the closure variable; infer by behavior.
            return suite;
        },
    };
}

// ---------------------------------------------------------------- R2
function dateMenuWorld() {
    const source = readText('lib/dateMenuVisibility.js')
        .replace(/^import .*$/gm, '')
        .replace(/^export /gm, '');
    const listeners = new Map();
    let nextId = 1;
    const sessionMode = {
        isLocked: true,
        connect(signal, cb) {
            const id = nextId++;
            listeners.set(id, {signal, cb});
            return id;
        },
        disconnect(id) {
            listeners.delete(id);
        },
        emit(signal) {
            for (const {signal: s, cb} of [...listeners.values()]) {
                if (s === signal)
                    cb();
            }
        },
    };
    const container = {
        visible: false,
        shows: 0,
        hides: 0,
        show() {
            this.visible = true;
            this.shows++;
        },
        hide() {
            this.visible = false;
            this.hides++;
        },
    };
    const Main = {panel: {statusArea: {dateMenu: {container}}}, sessionMode};
    const DateMenuVisibility = new Function('Main', `${source}
        return DateMenuVisibility;`)(Main);
    return {DateMenuVisibility, sessionMode, container};
}

// ---------------------------------------------------------------- R1 shieldFx
function shieldFxUninstallHarness() {
    const source = readText('lib/shieldFx.js');
    const on = sliceTopLevel(source, 'export function onShieldFxUninstall(cb) {')
        .replace(/^export /, '');
    const uninstall = sliceTopLevel(source, 'export function uninstallShieldFx() {')
        .replace(/^export /, '');
    const STATE = {
        onUninstall: new Set(),
        orig: null,
        onCovered: new Set(),
        onFadeStart: new Set(),
        unlock: null,
    };
    const steps = (_what, fn) => fn();
    return new Function(
        'STATE', 'removeFocusGuard', 'steps', 'clearLockCancel',
        'ScreenShield', 'removeSource', 'restoreShield', 'Main',
        `${on}\n${uninstall}
         return {onShieldFxUninstall, uninstallShieldFx};`,
    )(
        STATE, () => {}, steps, () => {}, {prototype: {}},
        x => x, () => {}, {},
    );
}

// ---------------------------------------------------------------- R3
function topbarHarness({suiteBuilding = true, nextFrameResult = true, panelAvailable = false} = {}) {
    const source = readText('modules/alienware-topbar@hsx2coder/extension.js')
        .replace(/^import .*$/gm, '')
        .replace(/^export default /m, '');
    const appIndicators = [];
    const settingsValues = new Map([
        ['enable-system-monitor', false],
        ['enable-indicators', false],
    ]);
    const handlers = new Map();
    let nextId = 1;
    const settings = {
        get_boolean(key) {
            return !!settingsValues.get(key);
        },
        connect(signal, cb) {
            const id = nextId++;
            handlers.set(id, {signal, cb});
            return id;
        },
        disconnect(id) {
            handlers.delete(id);
        },
    };
    const trigger = signal => {
        for (const {signal: s, cb} of [...handlers.values()]) {
            if (s === signal)
                cb();
        }
    };
    const setBoolean = (key, value) => settingsValues.set(key, value);

    let frameImpl = () => Promise.resolve(nextFrameResult);
    class Turns {
        nextFrame() {
            return frameImpl();
        }
        run(fn) {
            fn();
        }
        cancel() {}
    }
    class BaseExtension {
        constructor(metadata) {
            this.metadata = metadata ?? {};
            this.uuid = 'alienware-topbar@hsx2coder';
            this.dir = '/tmp/topbar';
            this.path = '/tmp/topbar';
        }
        getSettings() {
            return settings;
        }
    }
    class PanelExtension {
        enable() {}
        disable() {}
    }
    class TopbarCloneSubsystem {
        enable() {}
        disable() {}
    }
    class ClipboardIndicatorExtension {
        enable() {}
        disable() {}
    }
    class CommandMenuExtension {
        enable() {}
        disable() {}
    }
    class CapsNumTouchpadExtension {
        enable() {}
        disable() {}
    }
    class SystemMonitorExtension {
        constructor() {}
        async enableAsync() {}
        disable() {}
    }
    class AppIndicatorExtension {
        constructor(metadata) {
            this.metadata = metadata;
            this.enabled = false;
            appIndicators.push(this);
        }
        enable() {
            this.enabled = true;
        }
        disable() {
            this.enabled = false;
        }
    }
    const PanelHost = {
        available: panelAvailable,
        enabled: false,
        watchCb: null,
        enable() {
            this.enabled = true;
        },
        disable() {
            this.enabled = false;
        },
        watch(cb) {
            this.watchCb = cb;
            return () => {
                this.watchCb = null;
            };
        },
    };
    const DateMenuVisibility = {setOccupied() {}};
    const Main = {
        layoutManager: {
            _startingUp: false,
            connect: () => 1,
            disconnect: () => {},
        },
        notify() {},
    };
    const Clutter = {AnimationMode: {EASE_OUT_QUAD: 0}};
    const GioFake = {
        Cancellable: class {
            cancel() {}
            is_cancelled() {
                return false;
            }
        },
    };
    const Extension = BaseExtension;
    const TopbarExtension = new Function(
        'Clutter', 'Gio', 'Config', 'Main', 'Extension',
        'DateMenuVisibility', 'isHeadlessSession', 'isLoginBuilding',
        'isSuiteBuilding', 'Turns', 'PanelHost', 'PanelExtension',
        'TopbarCloneSubsystem', 'ClipboardIndicatorExtension',
        'CommandMenuExtension', 'SystemMonitorExtension',
        'systemMonitorError', 'prefetch_sensors', 'AppIndicatorExtension',
        'CapsNumTouchpadExtension', 'log', 'logError',
        `${source}
        return TopbarExtension;`,
    )(
        Clutter, GioFake, {PACKAGE_VERSION: '48.0'}, Main, Extension,
        DateMenuVisibility, () => false, () => false, () => suiteBuilding,
        Turns, PanelHost, PanelExtension, TopbarCloneSubsystem,
        ClipboardIndicatorExtension, CommandMenuExtension,
        SystemMonitorExtension, null, async () => [], AppIndicatorExtension,
        CapsNumTouchpadExtension, () => {}, () => {},
    );

    return {
        TopbarExtension,
        PanelHost,
        appIndicators,
        setBoolean,
        trigger,
        setNextFrameImpl(fn) {
            frameImpl = fn;
        },
    };
}

// ---------------------------------------------------------------- R5
function buildSequentialHarness() {
    const source = readText('extension.js');
    const methods = [
        sliceMethod(source, '    _buildSequential(wanted, {isLogin = false} = {}) {'),
        sliceMethod(source, '    async _reconcileToggles(turns, token) {'),
    ].join('\n');
    let turnsNext = true;
    class Turns {
        async nextFrame() {
            return turnsNext;
        }
        cancel() {}
    }
    const built = {enabled: [], disabled: [], released: 0, ended: 0, errors: []};
    const Suite = new Function(
        'Turns', 'GLib', 'MODULES', 'log', 'logError',
        'isLoginBuilding', 'setLoginBuilding', 'built',
        `return class {
            constructor() {
                this._buildToken = {};
                this._building = true;
                this._toggleDirty = true;
                this._loaded = new Map([['a', {}]]);
                this._validEnableKeys = new Set(['enable-a', 'enable-b']);
                this._suiteSettings = {
                    get_boolean(key) {
                        return { 'enable-a': false, 'enable-b': true}[key] ?? false;
                    },
                };
                this._loadedStylesheets = null;
            }
            _acquireUiBatch() {}
            _releaseUiBatch() { this._held = false; }
            _collectPanelActors() { return []; }
            _startLoginReveal() {}
            _installLoginHideWatcher() {}
            _removeLoginHideWatcher() {}
            async _ensureStylesheetsLoadedStaged() { throw new Error('css boom'); }
            _enableModule(def) { built.enabled.push(def.uuid); this._loaded.set(def.uuid, {}); }
            _disableModule(def) { built.disabled.push(def.uuid); this._loaded.delete(def.uuid); }
            _endBuild() { this._building = false; this._buildToken = null; built.ended++; }
            ${methods}
        };`,
    )(
        Turns,
        {
            PRIORITY_DEFAULT: 0,
            SOURCE_REMOVE: 0,
            SOURCE_CONTINUE: 1,
            get_monotonic_time: () => 0,
            timeout_add: () => 1,
            source_remove: () => {},
        },
        [{uuid: 'a', enableKey: 'enable-a'}, {uuid: 'b', enableKey: 'enable-b'}],
        () => {},
        e => built.errors.push(String(e)),
        () => false,
        () => {},
        built,
    );
    const suite = new Suite();
    suite._releaseUiBatch = () => {
        built.released++;
    };
    return {suite, built};
}

// ---------------------------------------------------------------- R6
function workspacesWorld({primaryVisible = true} = {}) {
    const source = readText('lib/workspacesBoxLayout.js')
        .replace(/^import .*$/gm, '')
        .replace(/^export /gm, '');
    const names = ['addWorkspacesBoxPatch', 'overridePrimaryWorkspaceVisible',
        'hasWorkspacesBoxPatch'].filter(n => source.includes(`function ${n}(`));
    class Display {
        constructor() {
            this._primaryVisible = primaryVisible;
            this.stockCalls = [];
        }
        setPrimaryWorkspaceVisible(shown) {
            this.stockCalls.push(shown);
            if (this._primaryVisible === shown)
                return;
            this._primaryVisible = shown;
        }
    }
    const display = new Display();
    let notify = null;
    const adjustment = {
        value: 0,
        connect: (_signal, fn) => ((notify = fn), 1),
        disconnect: () => (notify = null),
    };
    const stockBox = () => ({
        height: 300,
        get_width: () => 100,
        set_size(_width, height) {
            this.height = height;
        },
    });
    const layoutManager = {_computeWorkspacesBoxForState: stockBox};
    const Main = {overview: {_overview: {_controls: {
        layout_manager: layoutManager,
        _workspacesDisplay: display,
        _stateAdjustment: adjustment,
    }}}};
    const lib = new Function('Main', 'ControlsState', 'isShellClosing',
        `${source}\nreturn {${names.join()}};`)(Main, {APP_GRID: 2}, () => false);
    return {lib, display, stock: Display.prototype.setPrimaryWorkspaceVisible};
}

// ---------------------------------------------------------------- R7
function stylesheetDiscoveryHarness() {
    const source = readText('extension.js');
    const method = sliceMethod(source, '    _discoverStylesheetFiles() {');
    const world = {
        failEnumerate: false,
        failInfo: new Set(),
        enumerateCalls: 0,
        files: new Map(),
    };
    const makeFile = path => {
        if (world.files.has(path))
            return world.files.get(path);
        const file = {
            get_path: () => path,
            get_uri: () => `file://${path}`,
            query_exists: () => true,
            query_file_type: () => {
                if (path === '/suite/modules' || path === '/suite/modules/modA')
                    return Gio.FileType.DIRECTORY;
                return Gio.FileType.REGULAR;
            },
            get_child(name) {
                const childPath = `${path}/${name}`;
                if (!world.files.has(childPath))
                    world.files.set(childPath, makeFile(childPath));
                return world.files.get(childPath);
            },
            enumerate_children() {
                if (path !== '/suite/modules')
                    throw new Error(`not a directory: ${path}`);
                world.enumerateCalls++;
                if (world.failEnumerate)
                    throw new Error('transient enumerate failure');
                let first = true;
                return {
                    next_file() {
                        if (!first)
                            return null;
                        first = false;
                        return {get_name: () => 'modA'};
                    },
                    close() {},
                };
            },
            query_info() {
                if (world.failInfo.has(path))
                    throw new Error(`transient query_info failure: ${path}`);
                return {
                    get_file_type: () => Gio.FileType.REGULAR,
                    get_size: () => 123,
                };
            },
        };
        world.files.set(path, file);
        return file;
    };
    const GioFake = {
        FileQueryInfoFlags: {NONE: 0},
        FileType: Gio.FileType,
        File: {
            new_for_path: path => makeFile(path),
        },
    };
    const Suite = new Function('Gio', 'log', 'logError',
        `let _cachedStylesheetPaths = null;
         return class {
            constructor(dir) { this.dir = dir; }
            ${method}
         };`)(GioFake, () => {}, () => {});
    const suite = new Suite(makeFile('/suite'));
    return {
        world,
        discover: () => suite._discoverStylesheetFiles().map(f => f.get_path()),
    };
}

// ---------------------------------------------------------- one relayout entry
// An actor under a NO_LAYOUT parent must be listed for relayout once per frame,
// or tearing it down in that frame leaves a stale entry
// ("Spurious clutter_actor_allocate").
const SUBSYSTEMS = 'modules/alienware-topbar@hsx2coder/subsystems';

/** The source from `start` up to and including `end`, evaluated on `fakes`. */
function evaluate(file, start, end, fakes) {
    const src = readText(`${SUBSYSTEMS}/${file}`);
    const from = src.indexOf(start);
    const code = src.slice(from, src.indexOf(end, from) + end.length);
    return new Function(...Object.keys(fakes), `return (${code});`)(...Object.values(fakes));
}

/**
 * The Caps/Num Lock notification on a stage that keeps the relayout list the
 * way a headless shell showed it: a relayout lists the actor unless it is
 * listed already, show() always lists it, and a size read unlists it.
 */
function notificationHarness(direction = 'LTR') {
    const idles = [];
    class Box {
        constructor() {
            this.entries = 0;
            this.listed = false;
            this.visible = false;
            this._init();
        }
        _init() {}
        relayout() {
            if (!this.listed)
                this.entries++;
            this.listed = true;
        }
        show() {
            if (this.visible)
                return;
            this.visible = true;
            this.listed = false;
            this.relayout();
        }
        hide() {
            this.visible = false;
            this.relayout();
        }
        get width() {
            this.listed = false;
            return 192;
        }
        set_position() {
            this.relayout();
        }
        set_translation(x, y) {
            this.translation = [x, y];
        }
        get_text_direction() {
            return direction;
        }
        add_child(child) {
            child.parent = this;
        }
        add_constraint(constraint) {
            this.constraint = constraint;
        }
        connect() {}
        remove_all_transitions() {}
        ease() {}
    }
    class Child {
        set icon_name(_name) {
            this.parent?.relayout();
        }
        set text(_text) {
            this.parent?.relayout();
        }
    }
    const Widget = evaluate('capsnum-touchpad/extension.js', 'class NotificationWidget extends', '\n    }', {
        St: {BoxLayout: Box, Icon: Child, Label: Child},
        Clutter: {ActorAlign: {}, AnimationMode: {}, TextDirection: {LTR: 'LTR', RTL: 'RTL'}},
        GLib: {
            PRIORITY_DEFAULT: 0,
            SOURCE_REMOVE: false,
            idle_add: (_priority, fn) => idles.push(fn),
            timeout_add: () => 1,
            source_remove() {},
        },
        Layout: {MonitorConstraint: class {
            constructor(props) {
                Object.assign(this, props);
            }
        }},
        Main: {uiGroup: {add_child() {}}, layoutManager: {primaryMonitor: {x: 0, y: 0, width: 1920}}, panel: {height: 28}},
    });
    return {widget: new Widget(), frame: () => idles.splice(0).forEach(fn => fn())};
}

/** A readout label put in its slot, before it was ever styled. */
function unstyledReadout() {
    const label = {
        visible: true,
        sizes: [],
        set_size: (width, height) => label.sizes.push([width, height]),
        peek_theme_node: () => null,
        bind_property() {},
        connect() {},
        connect_after() {},
    };
    evaluate('system-monitor/extension.js', 'function slotReadout(label) {', '\n}', {
        Clutter: {Actor: class {
            set_no_layout() {}
            add_child() {}
            connect() {}
        }},
        GObject: {BindingFlags: {}},
    })(label);
    return label;
}

export function run({assert, assertEqual}) {
    return [
        ['unit: a lock in the frame of a Caps Lock notification leaves one relayout entry', () => {
            const {widget, frame} = notificationHarness();
            widget.showNotification('caps-lock-symbolic', 'Caps Lock ON');
            frame();
            widget.hide();
            assertEqual(widget.entries, 1, 'entries the teardown has to drop');
            assertEqual(String(widget.translation), '-20,48', 'inset from the top right corner');
            assertEqual(widget.constraint?.primary, true, 'on the primary monitor');
        }],
        ['unit: right to left, the Caps Lock notification is inset from the mirrored corner', () => {
            const {widget, frame} = notificationHarness('RTL');
            widget.showNotification('caps-lock-symbolic', 'Caps Lock ON');
            frame();
            assertEqual(String(widget.translation), '20,48', 'into the screen, not out of it');
        }],
        ['unit: a system monitor readout label has a size before anything reads one', () => {
            assertEqual(JSON.stringify(unstyledReadout().sizes), '[[0,0]]', 'pinned when it enters the slot');
        }],

        // R1: parked stylesheets survive lock only while the suite can return;
        // a real uninstall after unlock-without-reenable must unload them.
        ['unit R1: locked teardown parks and uninstalling without re-enable unloads parked stylesheets', () => {
            const h = extensionStylesheetHarness({locked: true, enablable: true});
            h.suite._teardown();
            assertEqual(h.unloaded.length, 0, 'parked stylesheets stay loaded while locked');
            h.fireUninstall();
            assertEqual(h.unloaded.length, 2,
                'real teardown after unlock without re-enable must unload parked uris');
            assertEqual(h.unloaded[0], 'file:///suite.css');
            assertEqual(h.unloaded[1], 'file:///module.css');
        }],
        ['unit R1: locked teardown does not park when the shell will not re-enable the suite', () => {
            const h = extensionStylesheetHarness({locked: true, enablable: false});
            h.suite._teardown();
            // enablable false represents shellEnablesAgain() returning false
            assertEqual(h.unloaded.length, 2,
                'a suite switched off while locked must unload instead of parking');
        }],
        ['unit R1: enable() reuses parked stylesheets on unlock without unloading them', () => {
            const h = extensionStylesheetHarness({locked: true, enablable: true});
            h.suite._teardown();
            assertEqual(h.unloaded.length, 0);
            h.suite._ensureStylesheetsLoaded();
            assertEqual(h.unloaded.length, 0, 'reused stylesheets must not be unloaded');
            assertEqual(h.suite._stylesheetsComplete, true, 'reused stylesheets stay complete');
            assertEqual(h.suite._loadedTheme, h.theme, 'reused stylesheets keep their theme');
            assertEqual(h.suite._loadedStylesheets.length, 2, 'loaded uris restored from parked');
            h.fireUninstall();
            assertEqual(h.unloaded.length, 0,
                'uninstall after reuse must not unload stylesheets still owned by the live suite');
        }],
        ['unit R1: staged unlock reuses parked stylesheets without unloading them', async () => {
            const h = extensionStylesheetHarness({locked: true, enablable: true});
            h.suite._teardown();
            assertEqual(h.unloaded.length, 0);
            const neededLoad = await h.suite._ensureStylesheetsLoadedStaged({}, () => false);
            assertEqual(neededLoad, false, 'staged path reuses parked stylesheets');
            assertEqual(h.unloaded.length, 0, 'staged reuse must not unload them');
            assertEqual(h.suite._stylesheetsComplete, true);
            assertEqual(h.suite._loadedStylesheets.length, 2);
            h.fireUninstall();
            assertEqual(h.unloaded.length, 0);
        }],
        ['unit R1: uninstallShieldFx runs registered cleanup once and drops cancelled callbacks', () => {
            const {onShieldFxUninstall, uninstallShieldFx} = shieldFxUninstallHarness();
            const calls = [];
            const cancel = onShieldFxUninstall(() => calls.push('cancelled'));
            onShieldFxUninstall(() => calls.push('kept'));
            cancel();
            uninstallShieldFx();
            assertEqual(calls.join(','), 'kept', 'only live callbacks run on uninstall');
            uninstallShieldFx();
            assertEqual(calls.join(','), 'kept', 'callbacks run once');
        }],

        // R2: session-mode unlock must reconcile visibility without any module caller.
        ['unit R2: date menu visibility is reconciled on session-mode unlock when no module re-syncs', () => {
            const w = dateMenuWorld();
            w.DateMenuVisibility.setOccupied(true);
            assertEqual(w.container.visible, false, 'occupied hides the clock');
            w.DateMenuVisibility.setOccupied(false);
            assertEqual(w.container.visible, false, 'still locked: never show while locked');
            w.sessionMode.isLocked = false;
            w.sessionMode.emit('updated');
            assertEqual(w.container.visible, true,
                'unlock must re-show the clock even though topbar/customizer are gone');
        }],
        ['unit R2: session-mode updates never show the clock while locked', () => {
            const w = dateMenuWorld();
            w.DateMenuVisibility.setOccupied(true);
            w.DateMenuVisibility.setOccupied(false);
            w.sessionMode.emit('updated');
            assertEqual(w.container.visible, false, 'locked update must not show the clock');
            assertEqual(w.container.shows, 0, 'no show call while locked');
        }],

        // R3: staged enable turn guard must clear on every exit path.
        ['unit R3: staged topbar enable clears turn guard when PanelHost is unavailable', async () => {
            const h = topbarHarness({suiteBuilding: true, nextFrameResult: true, panelAvailable: false});
            const ext = new h.TopbarExtension({});
            await ext.enable();
            assertEqual(h.appIndicators.length, 0, 'no widget built before PanelHost is available');
            h.PanelHost.available = true;
            h.setBoolean('enable-indicators', true);
            h.trigger('changed::enable-indicators');
            assertEqual(h.appIndicators.length, 1,
                'later toggle must rebuild widgets after an early staged-enable exit');
        }],
        ['unit R3: staged topbar enable clears turn guard when nextFrame is cancelled', async () => {
            const h = topbarHarness({suiteBuilding: true, nextFrameResult: false, panelAvailable: true});
            const ext = new h.TopbarExtension({});
            await ext.enable();
            h.setBoolean('enable-indicators', true);
            h.trigger('changed::enable-indicators');
            assertEqual(h.appIndicators.length, 1,
                'cancelled staged enable must not leave the turn guard stuck');
        }],
        ['unit R3: staged topbar enable still defers widget builds until its turn', async () => {
            const h = topbarHarness({suiteBuilding: true, panelAvailable: true});
            const gate = deferred();
            h.setNextFrameImpl(() => gate.promise);
            const ext = new h.TopbarExtension({});
            const enabling = ext.enable();
            h.setBoolean('enable-indicators', true);
            h.trigger('changed::enable-indicators');
            assertEqual(h.appIndicators.length, 0, 'toggle is ignored while the staged turn is pending');
            gate.resolve(true);
            await enabling;
            assertEqual(h.appIndicators.length, 1, 'widgets build after the turn and honour the toggle');
        }],

        // R5: a failed sequential build must still reconcile held toggles.
        ['unit R5: failed staged build reconciles toggles left dirty by a mid-build change', async () => {
            const {suite, built} = buildSequentialHarness();
            const wanted = def => suite._suiteSettings.get_boolean(def.enableKey);
            suite._buildSequential(wanted);
            await flush();
            assertEqual(built.ended, 1, 'build failure still ends the build');
            assert(built.errors.length >= 1, 'build failure is logged');
            assertEqual(suite._buildToken, null, 'build token cleared');
            assertEqual(suite._toggleDirty, false, 'toggle dirty flag consumed');
            assert(built.disabled.includes('a'), 'module turned off during build is disabled');
            assert(built.enabled.includes('b'), 'module turned on during build is enabled');
            assert(!suite._loaded.has('a') && suite._loaded.has('b'),
                'final module set matches suite settings');
        }],

        // R6: releasing the dock override forwards the last desired visibility.
        ['unit R6: releasing the dock override forwards the last desired workspace visibility', () => {
            const w = workspacesWorld({primaryVisible: true});
            const release = w.lib.overridePrimaryWorkspaceVisible(function (shown) {
                this.dockSaw = shown;
                this._primaryVisible = shown;
            });
            w.display.setPrimaryWorkspaceVisible(false);
            assertEqual(w.display._primaryVisible, false, 'dock override hid the workspace');
            w.display.stockCalls.length = 0;
            release();
            assertEqual(w.display.setPrimaryWorkspaceVisible, w.stock, 'stock function restored');
            assertEqual(w.display.stockCalls.length, 1,
                'stock must be called with the last desired state after dock release');
            assertEqual(w.display.stockCalls[0], false, 'last desired visible state forwarded');
        }],
        ['unit R6: releasing the dock override forwards a desired visible state of true', () => {
            const w = workspacesWorld({primaryVisible: false});
            const release = w.lib.overridePrimaryWorkspaceVisible(function (shown) {
                this.dockSaw = shown;
                this._primaryVisible = shown;
            });
            w.display.setPrimaryWorkspaceVisible(true);
            w.display.stockCalls.length = 0;
            release();
            assertEqual(w.display.setPrimaryWorkspaceVisible, w.stock, 'stock function restored');
            assertEqual(w.display.stockCalls.length, 1);
            assertEqual(w.display.stockCalls[0], true, 'desired true forwarded to stock');
        }],

        // R7: transient discovery failures must not poison the path cache.
        ['unit R7: transient enumerate failure does not cache a partial stylesheet list', () => {
            const h = stylesheetDiscoveryHarness();
            h.world.failEnumerate = true;
            const partial = h.discover();
            assertEqual(partial.join(','), '/suite/suite.css', 'own stylesheet still found');
            h.world.failEnumerate = false;
            const retried = h.discover();
            assertEqual(retried.join(','), '/suite/suite.css,/suite/modules/modA/stylesheet.css',
                'next discovery retries and finds module stylesheet');
            const cached = h.discover();
            assertEqual(cached.join(','), retried.join(','), 'complete discovery is cached');
            assertEqual(h.world.enumerateCalls, 2, 'cached discovery skips enumeration');
        }],
        ['unit R7: transient query_info failure does not cache a partial stylesheet list', () => {
            const h = stylesheetDiscoveryHarness();
            h.world.failInfo.add('/suite/suite.css');
            const partial = h.discover();
            assertEqual(partial.join(','), '/suite/modules/modA/stylesheet.css',
                'unstatable stylesheet skipped for this pass');
            h.world.failInfo.delete('/suite/suite.css');
            const retried = h.discover();
            assertEqual(retried.join(','), '/suite/suite.css,/suite/modules/modA/stylesheet.css',
                'next discovery retries the stat and finds all stylesheets');
        }],
    ];
}
