// Regression tests for the comprehensive suite-wide stability, leak,
// performance, and telemetry audit across all 5 modules + core lib/.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {isHelperCmdline, METRICS_HEADER, parseStatusFields} from '../lib/metrics.js';
import {getGuardStats, logWarn} from '../lib/guard.js';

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
            assert(!isHelperCmdline('gnome-shell --headless --no-x11 /path/liveWallpaper/renderer.js'));
            assert(!isHelperCmdline('/usr/bin/firefox --new-window'));
            assert(!isHelperCmdline(''));
        }],

        ['guard: getGuardStats tracks totalErrors across logWarn calls', () => {
            const before = getGuardStats().totalErrors;
            logWarn(new Error('audit-probe'), 'test-comprehensive-audit');
            const after = getGuardStats().totalErrors;
            assertEqual(after, before + 1, 'totalErrors increments by 1');
        }],

        ['core & filePicker: iterator FD cleanup, destroyed guards, and cold-login opacity recovery', () => {
            const extSrc = readText('extension.js');
            assert(extSrc.includes('if (willParkFade) {\n                Main.layoutManager.panelBox.opacity = 255;'),
                'extension.js restores panelBox.opacity if cold-login build is cancelled');
            assert(extSrc.includes('delete this.DesktopIconsUsableArea;'),
                'extension.js deletes DesktopIconsUsableArea when DING fails to enable');

            const filesSrc = readText('lib/filePicker/files.js');
            assert(filesSrc.includes('finally {') && filesSrc.includes('iterator.close_async'),
                'filePicker/files.js closes directory enumerator in finally block');

            const thumbSrc = readText('lib/filePicker/thumbnails.js');
            assert(thumbSrc.includes('MAX_KNOWN') && thumbSrc.includes('job.resolve(null)'),
                'filePicker/thumbnails.js caps _known cache and resolves queued jobs on destroy');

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
            assert(apiSrc.includes('this.workspaceSwitcherShouldShowSetDefault();') &&
                apiSrc.includes('this.unblockOverlayKey();'),
                'GCM API.close() restores ThumbnailsBox and overlay-key');
            assert(apiSrc.includes('if (this._overlayKeyOldSignalId) {\n            return;\n        }'),
                'blockOverlayKey() is idempotent and never double-blocks');
            assert(!apiSrc.includes('!this.isWorkspaceSwitcherVisible()) {\n            return;\n        }\n\n        let ThumbnailsBoxProto'),
                'workspaceSwitcherShouldShowSetDefault() restores even while workspace switcher is hidden');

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
            assert(clipSrc.includes('0x7fffffff') && clipSrc.includes('this._openDialogs'),
                'ClipboardIndicator clamps 32-bit timeout and tracks open ModalDialogs');

            const dbusUtilsSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/appindicator/dbusUtils.js');
            assert(dbusUtilsSrc.includes('finally {\n        try {\n            inputStream.close_async'),
                'AppIndicator dbusUtils closes /proc cmdline stream in finally');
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
