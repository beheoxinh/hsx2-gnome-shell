// Headless units. Model Main.loadTheme copying custom stylesheets *before*
// changing the stage theme. Keep duplicates observable after a single unload.
import Gio from 'gi://Gio';

const paths = ['file:///suite.css', 'file:///panel.css', 'file:///other.css'];
const foreign = 'file:///not-ours.css';
const file = uri => ({get_uri: () => uri, get_path: () => uri});
class Theme {
    constructor(inherited = []) {
        this.active = [foreign, ...inherited];
        this.loads = [];
        this.unloads = [];
    }
    get_custom_stylesheets() { return this.active.map(file); }
    load_stylesheet(f) {
        this.loads.push(f.get_uri());
        this.active.push(f.get_uri());
    }
    unload_stylesheet(f) {
        const uri = f.get_uri();
        this.unloads.push(uri);
        const index = this.active.indexOf(uri);
        if (index < 0) throw new Error(`not owned: ${uri}`);
        this.active.splice(index, 1);
    }
}

function harness(initial = new Theme()) {
    const state = {current: initial, frames: 0, cancelled: false, errors: []};
    const [, bytes] = Gio.File.new_for_path('extension.js').load_contents(null);
    const src = new TextDecoder().decode(bytes);
    const helpers = src.slice(src.indexOf('let _parkedStylesheets ='), src.indexOf('function _splitClassNames('));
    const body = src.slice(src.indexOf('    _teardown() {'), src.indexOf('    _reactToToggle('));
    const immediate = fn => fn();
    const Suite = new Function('St', 'global', 'Gio', 'withChromeUnmapped', 'withBatchedUiClasses',
        'MODULES', 'uninstallPanelKeeper', 'log', 'logError', `${helpers}\nreturn class {${body}};`)(
        {ThemeContext: {get_for_stage: () => ({get_theme: () => state.current})}},
        {stage: {}}, {File: {new_for_uri: file}}, immediate, immediate, [{uuid: 'theme'}], () => {}, () => {},
        error => state.errors.push(error.message));
    const suite = state.suite = new Suite();
    Object.assign(suite, {
        _suiteSettings: {}, _loaded: new Map(), _inFlightModules: new Map(), _isLockedState: () => false,
        _disableModule(def) {
            this._loaded.get(def.uuid).disable();
            this._loaded.delete(def.uuid);
        },
        _discoverStylesheetFiles: () => paths.map(file), _loadedStylesheets: null,
        _loadedTheme: null, _stylesheetsComplete: false,
    });
    state.stage = (next = () => true) => suite._ensureStylesheetsLoadedStaged({
        nextFrame: async () => {
            if (++state.frames > 3 * paths.length)
                throw new Error('theme churn exhausted the frame budget');
            return next(state.frames);
        },
    }, () => state.cancelled);
    state.switchTo = theme => {
        state.current = theme;
        suite._onThemeContextChanged();
    };
    return state;
}

export function run({assert, assertEqual}) {
    function complete(h) {
        assertEqual(h.suite._loadedTheme, h.current);
        assertEqual(h.suite._stylesheetsComplete, true);
        assertEqual(h.suite._loadedStylesheets.join(), paths.join());
        assertEqual(h.current.active.join(), [foreign, ...paths].join(), 'no missing or orphan copies');
        assertEqual(h.errors.length, 0);
    }
    return [
        ['unit: normal staging loads one file per frame; repeated enable does no work', async () => {
            const h = harness();
            assert(await h.stage(n => {
                assertEqual(h.current.loads.length, n);
                assertEqual(h.suite._stylesheetsComplete, false);
                return true;
            }));
            complete(h);
            assertEqual(await h.stage(), false);
            assertEqual(h.frames, paths.length);
        }],
        ['unit: unlocked module stop replaces a complete theme after changed was disconnected', async () => {
            const h = harness();
            const old = h.current;
            await h.stage();
            complete(h);
            h.suite._loaded.set('theme', {disable() {
                // UserShellThemeSubsystem.stop resets the shell stylesheet.
                // Main.loadTheme copies every custom sheet from the old theme.
                h.current = new Theme(old.active.slice(1));
            }});
            h.suite._teardown();
            assert(h.current !== old, 'disable really replaced the theme');
            assertEqual(old.active.join(), foreign);
            assertEqual(h.current.active.join(), foreign, 'remove inherited suite sheets, keep foreign CSS');
            assertEqual(h.current.unloads.join(), paths.join());
            h.suite._teardown();
            assertEqual(old.unloads.length, paths.length, 'owner is released exactly once');
            assertEqual(h.current.unloads.length, paths.length, 'no second release on replacement');
            assertEqual(h.errors.length, 0);
        }],
        ['unit: a replacement every frame cannot hold the login build open', async () => {
            const h = harness();
            const retired = [];
            await h.stage(() => {
                retired.push(h.current);
                h.switchTo(new Theme());
                return true;
            });
            assert(retired.every(theme => theme.active.join() === foreign), 'all previous owners released');
            complete(h);
            h.suite._teardown();
            assertEqual(h.current.active.join(), foreign);
        }],
        ['unit: Shell handoffs every frame preserve staging when the prefix is copied', async () => {
            const h = harness();
            await h.stage(n => {
                assertEqual(h.current.active.join(), [foreign, ...paths.slice(0, n)].join());
                assertEqual(h.current.loads.length, 1, 'only one disk load this frame');
                h.switchTo(new Theme(h.current.active.slice(1)));
                return true;
            });
            assertEqual(h.frames, paths.length, 'no extra waits for inherited CSS');
            complete(h);
        }],
        ['unit: cancelling with a partial set leaves the live owner available to teardown', async () => {
            const h = harness();
            await h.stage(() => false);
            assertEqual(h.suite._stylesheetsComplete, false);
            assertEqual(h.suite._loadedStylesheets.join(), paths[0]);
            h.suite._teardown();
            assertEqual(h.current.active.join(), foreign);
            assertEqual(h.current.unloads.join(), paths[0]);
        }],
        ['unit: teardown while no theme exists must not resurrect CSS on changed', async () => {
            const h = harness(null);
            await h.stage();
            h.suite._teardown();
            h.switchTo(new Theme());
            assertEqual(h.current.active.join(), foreign);
            assertEqual(h.suite._loadedTheme, null);
        }],
        ['unit: a replacement inherits partial suite CSS without a duplicate; teardown owns it', async () => {
            const h = harness();
            const first = h.current;
            await h.stage(n => {
                if (n === 1) h.switchTo(new Theme(first.active.slice(1)));
                return true;
            });
            assertEqual(first.active.join(), foreign);
            assertEqual(h.current.loads.join(), paths.slice(1).join());
            complete(h);
            h.suite._teardown();
            assertEqual(h.current.active.join(), foreign);
            assertEqual(h.current.unloads.join(), paths.join());
        }],
        ['unit: last-frame theme replacement can inherit all sheets', async () => {
            const h = harness();
            const old = h.current;
            await h.stage(n => {
                if (n === paths.length) h.switchTo(new Theme(paths));
                return true;
            });
            assertEqual(old.active.join(), foreign);
            assertEqual(h.current.loads.length, 0);
            complete(h);
        }],
        ...[0, 1, 3].map(at => [`unit: null theme at frame ${at} recovers on changed without polling`, async () => {
            const h = harness(at === 0 ? null : new Theme());
            const old = h.current;
            await h.stage(n => {
                if (n === at) h.switchTo(null);
                return true;
            });
            assert(!h.suite._stylesheetsComplete, 'missing theme is not a complete CSS set');
            if (old) assertEqual(old.active.join(), foreign);
            h.switchTo(new Theme());
            complete(h);
        }]),
        ['unit: a cancelled pass owns inherited sheets even beyond the current cursor', async () => {
            const h = harness(new Theme([paths[2]]));
            await h.stage(() => false);
            h.suite._teardown();
            assertEqual(h.current.active.join(), foreign, 'all suite URIs released');
            assertEqual(h.current.unloads.length, 2, 'unload one copied and one parsed sheet');
        }],
        ['unit: a cancelled build releases copied partial CSS before its continuation runs', async () => {
            const h = harness();
            const old = h.current;
            await h.stage(() => {
                h.switchTo(new Theme(old.active.slice(1)));
                h.cancelled = true;
                h.suite._teardown();
                return false;
            });
            assertEqual(old.active.join(), foreign);
            assertEqual(h.current.active.join(), foreign, 'no orphan inherited CSS on disable');
            assertEqual(h.suite._loadedStylesheets, null);
            h.switchTo(new Theme());
            assertEqual(h.current.loads.length, 0, 'no late CSS after disable');
        }],
        ['unit: partial CSS already present at login is adopted and returned on teardown', async () => {
            const h = harness(new Theme([paths[0]]));
            await h.stage();
            complete(h);
            assertEqual(h.current.loads.join(), paths.slice(1).join());
            h.suite._teardown();
            assertEqual(h.current.active.join(), foreign);
        }],
        ['unit: cancellation at a frame yield must not overwrite a new build', async () => {
            const h = harness();
            const old = h.current;
            await h.stage(() => {
                h.cancelled = true;
                h.suite._teardown();
                h.switchTo(new Theme());
                return true;
            });
            assertEqual(h.suite._loadedStylesheets, null);
            assertEqual(h.suite._loadedTheme, null);
            assertEqual(h.suite._stylesheetsComplete, false);
            assertEqual(old.active.join(), foreign);
            assertEqual(h.current.active.join(), foreign);
        }],
    ];
}
