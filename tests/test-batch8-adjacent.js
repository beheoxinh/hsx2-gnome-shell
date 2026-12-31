// Headless unit tests. Exercise production methods without importing the GI UI,
// Shell, or renderer entry points. Deferred callbacks are controlled by each test.
import GLib from 'gi://GLib';

function source(path) {
    const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/${path}`);
    return new TextDecoder().decode(bytes);
}

function block(src, signature, indent = '    ') {
    const start = src.indexOf(`\n${indent}${signature}`);
    const end = src.indexOf(`\n${indent}}\n`, start + 1);
    if (start < 0 || end < 0)
        throw new Error(`Missing block: ${signature}`);
    return src.slice(start, end + indent.length + 2);
}

function methods(src, signatures, bindings, setup = '') {
    const body = signatures.map(s => block(src, s)).join(',\n');
    return new Function(...Object.keys(bindings), `${setup}\nreturn {${body}};`)(...Object.values(bindings));
}

// A missing callback must fail rather than suspend the runner. Only promise
// continuations are involved, so a bounded microtask drain needs no clock.
async function settled(promise, label) {
    let result;
    promise.then(value => { result = {value}; }, error => { result = {error}; });
    for (let i = 0; i < 12 && !result; i++)
        await Promise.resolve();
    if (!result)
        throw new Error(`${label} still pending after editor cleanup without a dialog response`);
    if ('error' in result)
        throw result.error;
    return result.value;
}

function editorHarness() {
    const dialogs = [];
    const actions = [];
    const Adw = {
        ResponseAppearance: {DESTRUCTIVE: 1, SUGGESTED: 2},
        AlertDialog: class {
            add_response() {}
            set_response_appearance() {}
            choose(parent, cancel, done) {
                dialogs.push(response => done(this, response));
            }
            choose_finish(response) { return response; }
        },
    };
    const D = {
        parseText: text => ({text}), getString: () => 'Application', toText: kf => kf.text,
        validate: async () => [], fileTag: () => 'changed',
        write(path) { actions.push('write'); return path; },
    };
    const Gio = {File: {new_for_path: path => ({path})}};
    const src = source('modules/alienware-desktop-enable-gnome@hsx2coder/appsModify/editorWindow.js');
    const editor = methods(src, ['_ask(', '_cleanup(', '_confirmClose(', '_changed(', 'async _save(', 'async _openExternal('],
        {Adw, D, Gio, G: 'Desktop Entry'});
    Object.assign(editor, {
        _destroyed: false, _pendingAsks: new Set(), _dirty: true, _isNew: false,
        _target: '/fake/app.desktop', _targetTag: 'original',
        _currentId: () => 'app.desktop', _currentText: () => 'launcher', _missing: () => [],
        _saveBtn: {set sensitive(value) { if (editor._destroyed) actions.push('disposed button'); }},
        _onSaved: () => actions.push('saved'), _toast: message => actions.push(`toast: ${message}`),
        window: {
            close: () => actions.push('close'),
            get_display() {
                actions.push('display');
                return {get_app_launch_context: () => ({})};
            },
        },
    });
    return {editor, dialogs, actions, D};
}

function themeHarness() {
    const makeTheme = () => ({
        loaded: [], unloaded: [],
        load_stylesheet(file) { this.loaded.push(file.get_uri()); },
        unload_stylesheet(file) { this.unloaded.push(file.get_uri()); },
    });
    const old = makeTheme();
    const fresh = makeTheme();
    const paths = ['file:///suite.css', 'file:///old.css'];
    let current = old;
    let locked = true;
    const hooks = new Set();
    const file = uri => ({get_uri: () => uri});
    const noop = () => {};
    const immediate = fn => fn();
    const src = source('extension.js');
    const helpers = ['_unloadStylesheetUris', '_clearParkedStylesheets', '_parkStylesheets']
        .map(name => block(src, `function ${name}(`, '')).join('\n');
    const suite = methods(src, ['disable()', '_teardown()', '_ensureStylesheetsLoaded()',
        '_loadStylesheetsUnmapped()', '_loadStylesheets()', 'async _ensureStylesheetsLoadedStaged('], {
        St: {ThemeContext: {get_for_stage: () => ({get_theme: () => current})}},
        Gio: {File: {new_for_uri: file}}, global: {stage: {}},
        withBatchedUiClasses: immediate, withChromeUnmapped: immediate,
        MODULES: [{uuid: 'example'}], shellEnablesAgain: () => true,
        isLockAnimating: () => locked, setLoginBuilding: noop, setSuiteActive: noop,
        setRebuildPending: noop, uninstallPanelKeeper: noop, uninstallShieldFx: noop,
        onShieldFxUninstall(cb) { hooks.add(cb); return () => hooks.delete(cb); },
        log: noop, logError: error => { throw error; },
        LockChromeFade: class {
            constructor(teardown) { this.teardown = teardown; }
            start() {}
            teardownNow() { this.teardown?.(); this.teardown = null; }
        },
    }, `let _parkedStylesheets = null, _parkedCleanup = null;\n${helpers}`);
    Object.assign(suite, {
        uuid: 'suite', _loaded: new Map([['example', {}]]), _inFlightModules: new Set(),
        _loadedStylesheets: [...paths], _loadedTheme: old, _stylesheetsComplete: true,
        _isLockedState: () => locked, _disableModule(def) { this._loaded.delete(def.uuid); },
        _stopWaitingForSession: noop, _stopWaitingForOverview: noop, _removeLoginHideWatcher: noop,
        _endBuild: noop, _releaseUiBatch: noop, _signalIds: [], _loginRevealGen: 0,
    });
    return {suite, original: paths, old, fresh, hooks, unlock(newPaths) {
        locked = false;
        current = fresh;
        suite._discoverStylesheetFiles = () => newPaths.map(file);
    }};
}

function gifHarness(limit) {
    const src = source('lib/liveWallpaper/renderer.js').split('class TexturePlayer extends Source {')[1];
    const surface = {show() {}, _fail() {}, paused: false};
    const accounting = {};
    const player = methods(src, ['_addGifFrame(', 'remove(surface)'], {
        accounting,
        Gdk: {MemoryTexture: {new: () => ({})}, MemoryFormat: {R8G8B8A8: 1}},
        GLib: {Bytes: class {}}, Gst: {MSECOND: 1000000}, CACHE_BYTES: limit,
        stopTranscoder() {}, collectSoon() {}, players: new Map(),
    }, 'let cachedBytes = 320; accounting.read = () => cachedBytes;');
    // Include 192 bytes owned by another player: clamping a double subtraction
    // to zero would still corrupt its reservation.
    Object.assign(player, {
        _decodedBytes: 0, _kept: 128, _frames: [], _current: null,
        surfaces: new Set([surface]), _cancellable: {cancel() {}, is_cancelled: () => false},
        _drop() {}, _dropNext() {}, _stopTimer() {}, _closeGif() {},
    });
    return {player, surface, cached: accounting.read};
}

function sample(bytes) {
    return {
        get_caps: () => ({get_structure: () => ({get_int: () => [true, 4]})}),
        get_buffer: () => ({get_size: () => bytes, duration: 100000000, extract_dup: () => new Uint8Array(bytes)}),
    };
}

export function run({assert, assertEqual}) {
    return [
        ['unit: cleanup settles the pending close prompt as cancel without a native response', async () => {
            const {editor, dialogs, actions} = editorHarness();
            let response;
            const ask = editor._ask.bind(editor);
            editor._ask = (...args) => (response = ask(...args));
            editor._save = () => actions.push('save');
            assert(editor._confirmClose(), 'must wait for the unsaved changes question');
            assertEqual(dialogs.length, 1);
            editor._cleanup();
            assertEqual(await settled(response, '_ask'), 'cancel');
            dialogs[0]('save');
            await Promise.resolve();
            assertEqual(actions.join(','), '', 'late response must not save or close');
            assert(editor._dirty, 'destroy must not discard changes');
        }],
        ['unit: cleanup aborts a pending on-disk conflict prompt after successful validation', async () => {
            const {editor, dialogs, actions} = editorHarness();
            const saving = editor._save();
            await Promise.resolve();
            assertEqual(dialogs.length, 1, 'validation succeeded and the file tag changed');
            editor._cleanup();
            assertEqual(await settled(saving, '_save'), null);
            dialogs[0]('save');
            await Promise.resolve();
            assertEqual(actions.join(','), '', 'no write, close or UI access after destroy');
            assert(editor._dirty, 'aborted save leaves the launcher dirty');
        }],
        ['unit: a live conflict prompt can still replace the changed file and close once', async () => {
            const {editor, dialogs, actions} = editorHarness();
            const saving = editor._save();
            await Promise.resolve();
            assertEqual(dialogs.length, 1);
            dialogs[0]('save');
            assertEqual(await settled(saving, 'live save'), editor._target);
            assertEqual(actions.join(','), 'write,saved,close');
        }],
        ['unit: editing B during validation of A must not write A or close over dirty B', async () => {
            const {editor, D, actions} = editorHarness();
            const launcher = name => `[Desktop Entry]\nType=Application\nName=${name}\nExec=true\n`;
            let text = launcher('A');
            editor._currentText = () => text;
            editor._queueValidate = () => {};
            editor._targetTag = D.fileTag(editor._target); // no on-disk conflict
            let release, validating;
            D.validate = snapshot => new Promise(resolve => {
                validating = snapshot;
                release = resolve;
            });
            const writes = [];
            D.write = (path, content) => { writes.push(content); return path; };
            const saving = editor._save();
            assertEqual(validating, launcher('A'), 'save paused on validation of A');
            text = launcher('B');
            editor._changed('source');
            release([]);
            await settled(saving, '_save after editing');
            assert(!writes.includes(validating) && !actions.includes('close') && editor._dirty,
                `stale save: wrote A=${writes.includes(validating)}, actions=${actions.join(',')}, dirty=${editor._dirty}`);
        }],
        ['unit: cleanup between successful save and external launch must not access the dead window', async () => {
            const {editor, actions} = editorHarness();
            editor._save = async () => editor._target;
            const opening = editor._openExternal({launch() { actions.push('launch'); }});
            editor._cleanup();
            await settled(opening, '_openExternal');
            assertEqual(actions.join(','), '', 'no display, launch, toast or close after destroy');
        }],
        ['unit: theme switch before the deferred lock teardown unloads CSS on its original owner', () => {
            const {suite, old, fresh, original, unlock} = themeHarness();
            suite.disable();
            const pending = suite._lockFade;
            assert(pending, 'the locked disable must have scheduled a fade');
            assertEqual(old.unloaded.length, 0, 'still deferred');
            unlock(['file:///new.css']);
            pending.teardownNow();
            assertEqual(old.unloaded.join(','), original.join(','),
                `theme A must release each stylesheet once; theme B received ${fresh.unloaded.join(',')}`);
        }],
        ['unit: a theme change between staged frames must leave the full CSS set on the new theme', async () => {
            const {suite, old, fresh, original, unlock} = themeHarness();
            suite._loadedStylesheets = null;
            suite._loadedTheme = null;
            suite._stylesheetsComplete = false;
            suite._discoverStylesheetFiles = () => original.map(uri => ({get_uri: () => uri}));
            let frame = 0;
            await suite._ensureStylesheetsLoadedStaged({nextFrame: async () => {
                if (++frame === 1) {
                    assertEqual(old.loaded.join(','), original[0], 'first frame loaded CSS on A');
                    unlock(original);
                }
                return true;
            }}, () => false);
            assertEqual(fresh.loaded.join(','), original.join(','),
                `theme B needs all CSS; theme A loaded ${old.loaded.join(',')}`);
            assertEqual(old.unloaded.join(','), old.loaded.join(','), 'release the partial set on theme A');
            assertEqual(suite._loadedTheme, fresh);
            assertEqual(suite._stylesheetsComplete, true);
        }],
        ...[false, true].map(staged => [`unit: double-disable then ${staged ? 'staged' : 'sync'} unlock on a new theme replaces parked CSS`, async () => {
            const {suite, old, fresh, original, hooks, unlock} = themeHarness();
            suite.disable();
            assert(suite._lockFade, 'first disable must defer until covered');
            suite.disable();
            suite._lockFade?.teardownNow();
            assertEqual(hooks.size, 1, 'one parked stylesheet owner before unlock');
            assertEqual(old.unloaded.length, 0, 'parked CSS must stay loaded until unlock');
            // A new theme must load even when the URIs themselves are unchanged.
            const paths = staged ? ['file:///suite.css', 'file:///new.css'] : original;
            unlock(paths);
            const loaded = staged
                ? await suite._ensureStylesheetsLoadedStaged({nextFrame: async () => true}, () => false)
                : suite._ensureStylesheetsLoaded();
            assert(loaded, 'the previous theme cannot supply the new one');
            assertEqual(old.unloaded.join(','), original.join(','), 'release each old URI once');
            assertEqual(fresh.loaded.join(','), paths.join(','), 'load the fresh CSS set');
            assertEqual(suite._loadedTheme, fresh);
            assertEqual(suite._loadedStylesheets.join(','), paths.join(','));
            assertEqual(hooks.size, 0, 'no parked cleanup may target the live suite');
        }]),
        ...[352, 416, 512].map(limit => [`unit: GIF accounting at cap ${limit} releases only this player on remove`, () => {
            const {player, surface, cached} = gifHarness(limit);
            assert(player._addGifFrame(sample(64)), 'first frame fits the reservation');
            assertEqual(cached(), 320, 'do not charge the reservation twice');
            assert(player._addGifFrame(sample(96)), 'second frame grows the reservation within the cap');
            assertEqual(cached(), 352, 'only the excess over the reservation is added');
            const retained = player._addGifFrame(sample(64));
            const afterLastFrame = cached();
            const frameCount = player._frames.length;
            player.remove(surface);
            assertEqual(cached(), 192, 'remove must preserve other reservations');
            if (limit === 352) {
                assertEqual(retained, false, 'signal the streaming fallback');
                assertEqual(frameCount, 0, 'release the old frames on overflow');
                assertEqual(afterLastFrame, 192, 'release the entire overflowing reservation immediately');
            } else {
                assertEqual(retained, true, 'continue pulling frames');
                assertEqual(frameCount, 3, 'keep all three frames');
                assertEqual(afterLastFrame, 416, 'retain actual decoded size up to the cap');
            }
        }]),
    ];
}
