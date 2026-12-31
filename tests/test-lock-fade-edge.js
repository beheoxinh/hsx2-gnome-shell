// RED regression test for the double-disable lock-fade edge in root extension.js.
// A pending _lockFade from a previous locked disable() runs its teardownNow()
// synchronously during the next disable(), parking _loadedStylesheets. The outer
// disable() must not create a second teardown that unloads the parked stylesheets
// (and clears _parkedStylesheets) while the session is still locked.
import GLib from 'gi://GLib';

function readText(relPath) {
    const [ok, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/${relPath}`);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function sliceMethod(src, head) {
    const start = src.indexOf(head);
    if (start === -1)
        throw new Error(`${head} not found`);
    const end = src.indexOf('\n    }\n', start);
    if (end === -1)
        throw new Error(`end of ${head} not found`);
    return src.slice(start, end + 7);
}

function sliceTopLevelFunction(src, name, exportPrefix = false) {
    const head = `${exportPrefix ? 'export ' : ''}function ${name}(`;
    const start = src.indexOf(head);
    if (start === -1)
        throw new Error(`${name}() not found`);
    const end = src.indexOf('\n}\n', start);
    if (end === -1)
        throw new Error(`end of ${name}() not found`);
    return src.slice(start, end + 3).replace(/^export /, '');
}

// Real extension.js disable()/_teardown() plus the parked-stylesheet helpers,
// with a fake LockChromeFade that records the created fade and lets the test
// finish it deterministically.
function lockFadeHarness({locked = true, enablable = true} = {}) {
    const source = readText('extension.js');
    const methods = [
        sliceMethod(source, '    disable() {'),
        sliceMethod(source, '    _teardown() {'),
    ].join('\n');
    const helpers = [
        '_unloadStylesheetUris',
        '_parkStylesheets',
        '_clearParkedStylesheets',
    ].map(name => sliceTopLevelFunction(source, name)).join('\n');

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

    const fades = [];
    class LockChromeFade {
        constructor(teardown, baseline, uuid) {
            this.teardown = teardown;
            this.baseline = baseline;
            this.uuid = uuid;
            this.started = false;
            this.finished = false;
            fades.push(this);
        }
        start() {
            this.started = true;
        }
        finish() {
            if (this.finished)
                return;
            this.finished = true;
            this.teardown?.();
        }
        teardownNow() {
            this.finish();
        }
    }

    const built = new Function(
        'withBatchedUiClasses', 'withChromeUnmapped', 'MODULES', 'uninstallPanelKeeper',
        'St', 'global', 'Gio', 'log', 'logError', 'onShieldFxUninstall',
        'shellEnablesAgain', 'LockChromeFade', 'isLockAnimating',
        'setLoginBuilding', 'setSuiteActive', 'setRebuildPending', 'uninstallShieldFx',
        'Main', 'GLib',
        `let _parkedStylesheets = null;
         let _parkedCleanup = null;
         ${helpers}
         class Suite {
            constructor(lockState) {
                this.uuid = 'alienware-suite@unit';
                this._loaded = new Map([['mod@unit', {disable() {}}]]);
                this._inFlightModules = new Set();
                this._loadedStylesheets = ['file:///suite.css', 'file:///module.css'];
                this._loadedTheme = null;
                this._stylesheetsComplete = true;
                this._lockState = lockState;
                this._metrics = null;
                this._themeChangedId = 0;
                this._startupCompleteId = 0;
                this._pendingLoginBuild = false;
                this._toggleDirty = false;
                this._loginPrefetchCancel = null;
                this._loginRevealGen = 0;
                this._cancelLoginReveal = null;
                this._heldStartupOverview = false;
                this._origStartInOverview = undefined;
                this._building = false;
                this._loginPanelHidden = false;
                this._deferredEnableId = 0;
                this._turns = null;
                this._togglesWatched = false;
                this._validEnableKeys = null;
                this._signalIds = [];
                this._suiteSettings = null;
                this._lockFade = null;
                this._keyBaseline = {};
                this.disabledModules = [];
            }
            _isLockedState() { return this._lockState; }
            _stopWaitingForSession() {}
            _stopWaitingForOverview() {}
            _removeLoginHideWatcher() {}
            _endBuild() {}
            _releaseUiBatch() {}
            _collectPanelActors() { return []; }
            _disableModule(def) {
                this._inFlightModules.delete(def.uuid);
                if (this._loaded.has(def.uuid)) {
                    this._loaded.delete(def.uuid);
                    this.disabledModules.push(def.uuid);
                }
            }
            ${methods}
         }
         return {Suite, getParked: () => _parkedStylesheets};`,
    )(
        fn => fn(),
        fn => fn(),
        [{uuid: 'mod@unit'}],
        () => {},
        {ThemeContext: {get_for_stage: () => ({get_theme: () => theme})}},
        {stage: {}},
        {File: {new_for_uri: uri => ({get_uri: () => uri})}},
        () => {},
        () => {},
        onShieldFxUninstall,
        () => enablable,
        LockChromeFade,
        () => true,
        () => {},
        () => {},
        () => {},
        () => {},
        {sessionMode: {isLocked: locked}},
        {source_remove: () => true},
    );

    const suite = new built.Suite(locked);
    suite._loadedTheme = theme;

    return {
        suite,
        theme,
        unloaded,
        fades,
        fireUninstall,
        getParked: built.getParked,
        makePendingFade() {
            const oldFade = {
                teardownNow() {
                    if (suite._lockFade === oldFade)
                        suite._lockFade = null;
                    suite._teardown();
                },
            };
            return oldFade;
        },
    };
}

export function run({assert, assertEqual}) {
    return [
        ['unit: first locked disable parks stylesheets once its fade finishes', () => {
            const h = lockFadeHarness({locked: true, enablable: true});
            h.suite.disable();
            assertEqual(h.unloaded.length, 0, 'nothing unloaded while the first fade is pending');
            assertEqual(h.fades.length, 1, 'one lock fade created');
            assertEqual(h.fades[0].started, true, 'fade started');
            h.fades[0].finish();
            assertEqual(h.unloaded.length, 0, 'parked stylesheets stay loaded while locked');
            const parked = h.getParked();
            assert(parked, 'stylesheets parked after the fade teardown');
            assertEqual(parked.uris.join(','), 'file:///suite.css,file:///module.css', 'parked uris');
            assertEqual(h.suite._loaded.size, 0, 'module disabled');
        }],

        ['unit RED: second locked disable with a pending lock fade keeps parked stylesheets parked', () => {
            const h = lockFadeHarness({locked: true, enablable: true});
            const oldFade = h.makePendingFade();
            h.suite._lockFade = oldFade;

            // A pending lock fade from a previous locked disable(). Its
            // teardownNow() runs synchronously inside disable() and parks the
            // already-loaded stylesheets.
            h.suite.disable();
            const parkedAfterFirstTeardown = h.getParked();
            assert(parkedAfterFirstTeardown, 'old fade teardown parked the stylesheets');
            assertEqual(h.unloaded.length, 0, 'no stylesheet unloaded during first teardown');

            // Let any fresh fade created by this second disable() finish. A
            // correct implementation must not run a second unloading teardown
            // over the parked stylesheets while the session is still locked.
            for (const fade of [...h.fades]) {
                if (fade.started && !fade.finished)
                    fade.finish();
            }

            assertEqual(h.unloaded.length, 0,
                `parked stylesheets unloaded while locked: ${JSON.stringify(h.unloaded)}`);
            assert(h.getParked(),
                '_parkedStylesheets was cleared by the second locked teardown');
            assertEqual(h.getParked().uris.join(','),
                'file:///suite.css,file:///module.css', 'parked uris preserved');
        }],
    ];
}
