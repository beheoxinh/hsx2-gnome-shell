// Regression tests for the comprehensive suite-wide stability, leak,
// performance, and telemetry audit across all 5 modules + core lib/.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {isHelperCmdline, METRICS_HEADER, parseStatusFields} from '../lib/metrics.js';
import {Thumbnails} from '../lib/filePicker/thumbnails.js';
import {getGuardStats, logWarn} from '../lib/guard.js';
import {resolveCaptureArgv} from '../modules/alienware-dash-to-panel@hsx2coder/visualizer/capture.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg || 'assertion failed');
}

function assertEqual(actual, expected, msg) {
    if (actual !== expected)
        throw new Error(`${msg || 'not equal'}: ${actual} !== ${expected}`);
}

const ROOT = GLib.path_get_dirname(GLib.path_get_dirname(
    Gio.File.new_for_uri(import.meta.url).get_path()));

function readText(rel) {
    const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([ROOT, rel]));
    return new TextDecoder().decode(bytes);
}

// Shell imports are unavailable headlessly. Exercise the actual disable method
// with independent panel actors, not just the primary panelBox.
// The clipboard's clear timers on a fake clock. A suspend moves the wall clock
// and stops the timers, which is what GLib timeouts do.
function clearTimerWorld(source) {
    const timers = new Map();
    let wall = 1000000000, nextId = 1, clears = 0;
    class Clock {
        getTime() { return wall; }
        static now() { return wall; }
    }
    const methods = ['_setupHistoryIntervalClearing', '_scheduleNextHistoryClear']
        .map(name => source.match(new RegExp(`^    ${name}\\([^\\n]*\\{\\n[\\s\\S]*?^    \\}$`, 'm'))[0]);
    const limit = source.match(/^const HISTORY_CHECK_MS = .*;$/m)?.[0] ?? '';
    const self = new Function('Date', 'setTimeout', 'clearTimeout', 'clearInterval', 'PrefsFields', `
        let CLEAR_HISTORY_ON_INTERVAL = true, CLEAR_HISTORY_INTERVAL = 60, NEXT_HISTORY_CLEAR = -1;
        ${limit}
        return {${methods.join(',\n')}};`)(
        Clock,
        (fn, ms) => { timers.set(nextId, {fn, left: ms}); return nextId++; },
        id => timers.delete(id),
        () => {},
        {});
    Object.assign(self, {
        extension: {settings: {connect: () => 1, disconnect() {}, set_int() {}}},
        _onHistoryIntervalClearSettingsChanged() {},
        _fetchSettings() {},
        _updateIntervalTimer() {},
        _startTimerLabelInterval() {},
        _stopTimerLabelInterval() {},
        _clearHistory: () => clears++,
    });
    const awake = minutes => {
        let left = minutes * 60000;
        while (left > 0) {
            const step = Math.min(left, 1000);
            left -= step;
            wall += step;
            for (const [id, timer] of [...timers]) {
                timer.left -= step;
                if (timer.left <= 0 && timers.delete(id))
                    timer.fn();
            }
        }
    };
    return {self, awake, suspend: minutes => { wall += minutes * 60000; }, clears: () => clears};
}

function checkPanelRecovery(source) {
    const method = source.match(/^    disable\(\) \{[\s\S]*?^    \}/m)?.[0];
    assert(method, 'missing suite disable()');
    const noop = () => {};
    const immediate = fn => fn();
    const panelBox = {opacity: 0, remove_transition: noop};
    const deps = {
        Main: {layoutManager: {panelBox}}, isLockAnimating: () => true,
        setLoginBuilding: noop, setSuiteActive: noop, setRebuildPending: noop,
        withChromeUnmapped: immediate, withBatchedUiClasses: immediate,
        LockChromeFade: class { start() {} },
    };
    const disable = new Function(...Object.keys(deps), `return {${method}}.disable;`)(...Object.values(deps));
    for (const building of [true, false]) {
        const otherPanel = {opacity: 0, remove_transition: noop};
        panelBox.opacity = 0;
        const suite = {
            _building: building, _loginPanelHidden: true, _loaded: new Map([['panel', {}]]),
            _inFlightModules: new Map(), _signalIds: [], _isLockedState: () => true,
            _collectPanelActors: () => [panelBox, otherPanel],
            _stopWaitingForSession: noop, _stopWaitingForOverview: noop, _removeLoginHideWatcher: noop,
            _endBuild: noop, _releaseUiBatch: noop, _teardown: noop,
        };
        disable.call(suite);
        assert(!suite._loginPanelHidden, 'disable must release the cold-login hide');
        for (const actor of [panelBox, otherPanel])
            assertEqual(actor.opacity, building ? 255 : 0,
                building ? 'cancelled login must restore every panel' : 'parked fade owns the reveal');
    }
}

// Leave all workers busy; no real thumbnailer or files are involved.
async function checkThumbnailCleanup() {
    const queue = new Thumbnails();
    const running = new Set();
    queue._make = ({uri}) => {
        running.add(uri);
        return new Promise(() => {});
    };
    const uriOf = id => `file:///mock/${id}`;
    const info = id => ({
        get_attribute_object: () => ({get_uri: () => uriOf(id), get_path: () => null}),
        get_modification_date_time: () => null,
        has_attribute: () => false,
    });
    const requests = Array.from({length: 1001}, (_, i) => queue.request(info(i)));
    const last = requests.at(-1);
    assert(queue._known.size > 0 && queue._known.size <= 1000, 'thumbnail cache must stay bounded');
    assertEqual(queue.request(info(1000)), last, 'duplicate requests share the cached promise');
    const waiting = requests.filter((_, i) => !running.has(uriOf(i)));
    assert(waiting.length > 1, 'fixture must have waiting jobs');
    queue.destroy();
    assertEqual(queue._known.size, 0, 'destroy drops cached promises');
    assertEqual(queue._queue.length, 0, 'destroy drains the queue');
    // Race against an already settled promise so a broken destroy fails instead of hanging.
    for (const request of waiting)
        assertEqual(await Promise.race([request, Promise.resolve('pending')]), null, 'queued request settles on destroy');
}

function checkGcmCleanup(source) {
    // Keep the full class so close() and the private originals table are real.
    const display = {};
    const API = new Function('global', 'logError',
        `${source.slice(source.indexOf('const XY_POSITION')).replace('export class API', 'class API')}\nreturn API;`)(
        {display}, error => { throw error; });
    const styles = new Set();
    const uiGroup = {
        add_style_class_name: name => styles.add(name),
        remove_style_class_name: name => styles.delete(name),
        has_style_class_name: name => styles.has(name),
    };
    class ThumbnailsBox { _updateShouldShow() {} }
    const original = ThumbnailsBox.prototype._updateShouldShow;
    const signals = [];
    const api = new API({
        Main: {layoutManager: {uiGroup}}, WorkspaceThumbnail: {ThumbnailsBox},
        GObject: {
            signal_handler_find: (target, {signalId}) => target === display && signalId === 'overlay-key' ? 17 : 0,
            signal_handler_block: (target, id) => signals.push(['block', target, id]),
            signal_handler_unblock: (target, id) => signals.push(['unblock', target, id]),
        },
    }, 50);
    api.open();
    api.workspaceSwitcherHide();
    assert(!api.isWorkspaceSwitcherVisible(), 'switcher must be hidden before close');
    assert(ThumbnailsBox.prototype._updateShouldShow !== original, 'hide must install an override');
    api.blockOverlayKey();
    api.blockOverlayKey();
    assertEqual(signals.length, 1, 'overlay-key must be blocked only once');
    api.close();
    assertEqual(ThumbnailsBox.prototype._updateShouldShow, original, 'close restores the hidden switcher');
    assertEqual(signals.length, 2, 'close must unblock exactly once');
    for (const [i, action] of ['block', 'unblock'].entries()) {
        assertEqual(signals[i][0], action);
        assertEqual(signals[i][1], display);
        assertEqual(signals[i][2], 17);
    }
}

export function tests() {
    return [
        ['metrics: parseStatusFields extracts VmRSS, RssAnon, RssShmem, VmHWM, Threads', () => {
            const sample = [
                'Name:\tgnome-shell',
                'VmHWM:\t  614400 kB',
                'VmRSS:\t  491520 kB',
                'RssAnon:\t  204800 kB',
                'RssFile:\t  245760 kB',
                'RssShmem:\t   40960 kB',
                'Threads:\t32',
            ].join('\n');
            const parsed = parseStatusFields(sample);
            assertEqual(parsed.rssMb, 480, 'VmRSS in MB');
            assertEqual(parsed.anonMb, 200, 'RssAnon in MB');
            assertEqual(parsed.shmemMb, 40, 'RssShmem in MB');
            assertEqual(parsed.hwmMb, 600, 'VmHWM in MB');
            assertEqual(parsed.threads, 32, 'Threads count');
            assert(METRICS_HEADER.includes('rss_anon_mb') &&
                METRICS_HEADER.includes('helpers_rss_mb') &&
                METRICS_HEADER.includes('guard_errors'),
                'extended METRICS_HEADER includes memory breakdown, helpers, and guard_errors');
        }],

        ['metrics: isHelperCmdline matches suite helpers and ignores headless/unrelated processes', () => {
            assert(isHelperCmdline('gjs -m /home/u/.local/share/gnome-shell/extensions/x/lib/liveWallpaper/renderer.js'));
            assert(isHelperCmdline('gjs /path/modules/alienware-desktop-enable-gnome@hsx2coder/app/ding.js -E'));
            assert(isHelperCmdline('gjs -m /path/tools/portal-picker/picker.js'));
            assert(isHelperCmdline('bash /path/gpu_reader.sh'));
            // the recorder as the visualizer starts it; stdbuf execs it
            for (const program of ['pw-record', 'parec']) {
                const argv = resolveCaptureArgv(name => name === program);
                assert(isHelperCmdline(argv.join(' ')), `counts the visualizer's ${program}`);
            }
            assert(!isHelperCmdline('pw-record --rate=48000 interview.wav'), "the user's own recording");
            assert(!isHelperCmdline('parec --device=@DEFAULT_MONITOR@ --file-format=wav'), "the user's own recording");
            assert(!isHelperCmdline('gnome-shell --headless --no-x11 /path/liveWallpaper/renderer.js'));
            assert(!isHelperCmdline('/usr/bin/firefox --new-window'));
            assert(!isHelperCmdline(''));
        }],

        ['metadata: version-name only, so extensions.gnome.org has no version to compare', () => {
            const metadata = JSON.parse(readText('metadata.json'));
            assert(!Object.hasOwn(metadata, 'version'), 'an integer version brings a failed update at each login');
            assert(metadata['version-name'], 'the About row shows it');
            const read = [...readText('prefs.js').matchAll(/metadata(?:\.(\w+)|\[['"]([\w-]+)['"]\])/g)]
                .map(m => m[1] ?? m[2]);
            assert(read.includes('version-name'), 'the About row reads version-name');
            assert(!read.includes('version'), 'prefs must not show an undefined version');
        }],

        ['guard: getGuardStats tracks totalErrors across logWarn calls', () => {
            const before = getGuardStats().totalErrors;
            logWarn(new Error('audit-probe'), 'test-comprehensive-audit');
            const after = getGuardStats().totalErrors;
            assertEqual(after, before + 1, 'totalErrors increments by 1');
        }],

        ['core & filePicker: iterator FD cleanup, destroyed guards, and cold-login opacity recovery', async () => {
            const extSrc = readText('extension.js');
            checkPanelRecovery(extSrc);
            assert(extSrc.includes('delete this.DesktopIconsUsableArea;'),
                'extension.js deletes DesktopIconsUsableArea when DING fails to enable');

            const filesSrc = readText('lib/filePicker/files.js');
            assert(filesSrc.includes('finally {') && filesSrc.includes('iterator.close_async'),
                'filePicker/files.js closes directory enumerator in finally block');

            await checkThumbnailCleanup();

            const metaSrc = readText('lib/filePicker/metadata.js');
            assert(metaSrc.includes('job.resolve(null)'),
                'filePicker/metadata.js resolves queued FolderCounts jobs on destroy/configure');

            const winSrc = readText('lib/filePicker/window.js');
            assert(winSrc.includes('this._destroyed = true;') &&
                winSrc.includes('_crumbScrollIdleId') &&
                winSrc.includes('_popupResizeIdleId'),
                'filePicker/window.js tracks destroyed state and removes pending idle sources');

            const hubSrc = readText('lib/liveWallpaper/hub.js');
            assert(hubSrc.includes("window.connect('unmanaging', cleanup)") &&
                hubSrc.includes('if (this._destroyed || isShellClosing() || !entry.actor || entry.actorDestroyed)'),
                'liveWallpaper/hub.js cleans up notify::title on unmanaging and guards _pin');
        }],

        ['GCM: API prototype/overlay-key cleanup, ProxyToggle item reuse, ThemesManager & QuickSettings safety', () => {
            const apiSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/lib/API.js');
            checkGcmCleanup(apiSrc);

            const proxySrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/proxy/indicator.js');
            assert(proxySrc.includes('this._profileItems') && proxySrc.includes('if (sameOrder)'),
                'ProxyToggle updates PopupMenuItems in-place during activate');

            const themesSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/utils/themes.js');
            assert(themesSrc.includes('settingsManager.events.off(this.colorsEnabledEventId)') &&
                themesSrc.includes('messageTrayContainer.connect("destroy"'),
                'ThemesManager unsubscribes event emitter and tracks container destroy');

            const notifSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/shell/notifications.js');
            assert(notifSrc.includes('onComplete: () => {\n                    if (!self._isBannerAlive())'),
                'NotificationsManager guards ease onComplete/onStopped callbacks');
        }],

        ['Dash-to-Panel: unlock fast-path, intellihide teardown order, cancellable-first async callbacks, FD close', () => {
            const panelSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panel.js');
            assert(panelSrc.includes('if (!forceIconReset)') && panelSrc.includes('this._isVerticalApplied'),
                'panel.js short-circuits redundant _resetGeometry(false) and horizontal _setVertical walks');

            const ihSrc = readText('modules/alienware-dash-to-panel@hsx2coder/intellihide.js');
            assert(ihSrc.indexOf('this._signalsHandler.destroy()') < ihSrc.indexOf('this._revealPanel(!reset)') &&
                ihSrc.includes('Utils.setDisplayUnredirect(true)'),
                'Intellihide tears down signals before reveal and always restores display unredirect');

            const capSrc = readText('modules/alienware-dash-to-panel@hsx2coder/visualizer/capture.js');
            assert(capSrc.includes('stdout.close_async'),
                'AudioCapture closes stdout pipe immediately on stop()');

            const tbSrc = readText('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');
            assert(tbSrc.includes('DND.removeDragMonitor(this._dragMonitor)') &&
                tbSrc.includes('if (this.child == null) {\n        this.set_allocation(box)'),
                'Taskbar removes active dragMonitor on destroy and TaskbarItemContainer allocates empty box');

            const wxSrc = readText('modules/alienware-dash-to-panel@hsx2coder/weather.js');
            assert(wxSrc.includes('if (cancellable.is_cancelled()) return\n          this._wxPending = false'),
                'WeatherStatus checks cancellable before mutating this');

            const btSrc = readText('modules/alienware-dash-to-panel@hsx2coder/bluetoothStatus.js');
            assert(btSrc.includes('if (cancellable.is_cancelled()) return\n            this._pollInFlight = false'),
                'BluetoothStatus checks cancellable before mutating this');

            const psSrc = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/ProgressSlider.js');
            assert(psSrc.includes('if (cancellable.is_cancelled()) return;\n          this._pendingPositionCall = false;'),
                'ProgressSlider uses Gio.Cancellable and checks before mutating this');

            const ptSrc = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/PlayerTabs.js');
            assert(ptSrc.includes('_cachedThemeSettings'),
                'PlayerTabs caches dark-theme Gio.Settings across updateTabs() calls');
        }],

        ['Topbar: clone parent guard, system-monitor color/prototype/destroy fixes, clipboard & appindicator safety', () => {
            const cloneSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/topbar-clone/main.js');
            assert(cloneSrc.includes("Main.layoutManager.panelBox?.get_parent() === Main.uiGroup") &&
                cloneSrc.includes("src.connect('destroy'"),
                'TopbarClone guards reparented panelBox and tracks SizedClone source destroy');

            const smSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js');
            assert(!smSrc.includes('Clutter.Actor.prototype.raise_top') &&
                !smSrc.includes('Clutter.Actor.prototype.reparent'),
                'system-monitor does not monkey-patch Clutter.Actor.prototype');
            assert(smSrc.includes('this.colors[idx] = color_from_string'),
                'ElementBase updates this.colors[idx] instead of dead this.clutterColor');

            const clipSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js');
            assert(clipSrc.includes('this._openDialogs'), 'ClipboardIndicator tracks open ModalDialogs');

            const dbusUtilsSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/appindicator/dbusUtils.js');
            assert(dbusUtilsSrc.includes('finally {\n        try {\n            inputStream.close_async'),
                'AppIndicator dbusUtils closes /proc cmdline stream in finally');
        }],

        ['unit: a clipboard clear that fell due while suspended runs soon after, never before', () => {
            const clock = clearTimerWorld(readText('modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js'));
            clock.self._scheduleNextHistoryClear(); // in 60 min
            clock.awake(10);
            clock.suspend(120);
            clock.awake(1);
            assertEqual(clock.clears(), 1, 'cleared within a minute of resume');

            clock.awake(59);
            assertEqual(clock.clears(), 1, 'not before the next deadline');
            clock.awake(1);
            assertEqual(clock.clears(), 2, 'at the deadline');

            clock.suspend(-30); // the wall clock was set back
            clock.awake(89);
            assertEqual(clock.clears(), 2, 'a timer that fires early only re-arms');
            clock.awake(1);
            assertEqual(clock.clears(), 3, 'then at the deadline');
        }],

        ['Alt-Tab & DING: clean Overrides restore, windowMenu/inputHandler action calls, portal unmanaging, DING EOF stop', () => {
            const utilSrc = readText('modules/alienware-advanced-alt-tab@hsx2coder/src/util.js');
            assert(utilSrc.includes('OWN_MISSING') && utilSrc.includes('delete proto[symbol]'),
                'Overrides.overrideProto deletes non-own properties on restore');

            const menuSrc = readText('modules/alienware-advanced-alt-tab@hsx2coder/src/windowMenu.js');
            assert(!menuSrc.includes('_wsp._moveWinToAdjacentWs') &&
                menuSrc.includes('this._actions.moveWinToAdjacentWs(dir)'),
                'WindowMenu calls this._actions.moveWinToAdjacentWs');

            const ihSrc = readText('modules/alienware-advanced-alt-tab@hsx2coder/src/inputHandler.js');
            assert(!ihSrc.includes('_wsp.moveWinToAdjacentWs') &&
                !ihSrc.includes('_wsp.moveWinToNewAdjacentWs'),
                'InputHandler calls workspace move helpers on this._actions');

            const pmSrc = readText('modules/alienware-advanced-alt-tab@hsx2coder/src/customPicker/portalWindowManager.js');
            assert(pmSrc.includes("'unmanaging', () => this._onWatchedParentUnmanaged(win)"),
                'PortalWindowManager watches unmanaging in addition to unmanaged');

            const dingSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/extension.js');
            assert(dingSrc.includes('if (output === null)') && dingSrc.includes('object.close_async'),
                'DING LaunchSubprocess.read_output stops on EOF and closes stdout stream');
        }],
    ];
}
