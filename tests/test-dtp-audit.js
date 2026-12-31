import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function sliceMethod(src, startSig, endSig) {
    const start = src.indexOf(startSig);
    if (start === -1)
        throw new Error(`Signature not found: ${startSig}`);
    const end = endSig ? src.indexOf(endSig, start + startSig.length) : src.length;
    if (end === -1)
        throw new Error(`End signature not found: ${endSig}`);
    return src.slice(start, end);
}

export function run({assert}) {
    const nmSrc = readText('modules/alienware-dash-to-panel@hsx2coder/notificationsMonitor.js');
    const ihSrc = readText('modules/alienware-dash-to-panel@hsx2coder/intellihide.js');
    const pmSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panelManager.js');
    const aiSrc = readText('modules/alienware-dash-to-panel@hsx2coder/appIcons.js');
    const tbSrc = readText('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');
    const extSrc = readText('modules/alienware-dash-to-panel@hsx2coder/extension.js');
    const panelSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panel.js');
    const psSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panelStyle.js');
    const psetSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panelSettings.js');
    const proxSrc = readText('modules/alienware-dash-to-panel@hsx2coder/proximity.js');
    const transSrc = readText('modules/alienware-dash-to-panel@hsx2coder/transparency.js');
    const wpSrc = readText('modules/alienware-dash-to-panel@hsx2coder/windowPreview.js');
    const wxSrc = readText('modules/alienware-dash-to-panel@hsx2coder/weather.js');
    const btSrc = readText('modules/alienware-dash-to-panel@hsx2coder/bluetoothStatus.js');
    const panelUiSrc = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/indicator/PanelUI.js');
    const sliderSrc = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/ProgressSlider.js');
    const mprisSrc = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/mpris/MprisManager.js');
    const artSrc = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/AlbumArt.js');
    const tonearmSrc = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/widgets/tonearm.js');

    return [
        ['notificationsMonitor: Map/Set multi-source tracking, no /g regex, no JSON.stringify', () => {
            assert(!nmSrc.includes('/g]'), 'knownIdMappings must not use global /g regex flag');
            assert(!nmSrc.includes('JSON.stringify'), 'NotificationsMonitor must not use JSON.stringify state diffing');
            assert(nmSrc.includes('new Map()') && nmSrc.includes('new WeakSet()'),
                'NotificationsMonitor uses Map and WeakSet');
            assert(nmSrc.includes("rawId.startsWith('window:')"),
                'NotificationsMonitor preserves window: app ids');
            assert(nmSrc.includes('Shell.AppSystem?.get_default'),
                'NotificationsMonitor resolves app ids via Shell.AppSystem');
            assert(nmSrc.includes('source._window'),
                'NotificationsMonitor resolves WindowAttentionSource via _window');
            assert(nmSrc.includes("'notification-added'") &&
                nmSrc.includes("'notification-removed'") &&
                nmSrc.includes("'destroy'"),
                'NotificationsMonitor tracks notification-added, notification-removed, and destroy');
            assert(nmSrc.includes('meta.notifLabels') && nmSrc.includes('_detachNotification'),
                'NotificationsMonitor attaches/detaches per-notification labels cleanly');
            assert(nmSrc.includes('_isStateEmpty') && nmSrc.includes('this._state.delete(appId)'),
                'NotificationsMonitor prunes empty notification state entries');
            const focusFn = sliceMethod(nmSrc, '  _onFocusAppChanged()', '  _acquireUnityDBus()');
            assert(focusFn.includes('trayCount: 0') && !focusFn.includes('count: 0'),
                '_onFocusAppChanged clears tray notifications without wiping Unity count');
        }],

        ['intellihide: Hold.NOTIFY refcounting, lock guard, and cleanup', () => {
            assert(ihSrc.includes('this._notifyHolders = new Set()'),
                'Intellihide tracks _notifyHolders Set');
            const revealFn = sliceMethod(ihSrc, '  revealAndHold(', '  release(');
            assert(revealFn.includes('this._notifyHolders.add'),
                'revealAndHold records Hold.NOTIFY holder');
            const releaseFn = sliceMethod(ihSrc, '  release(', '  _queueUpdatePanelPosition');
            assert(releaseFn.includes('this._notifyHolders.delete') &&
                releaseFn.includes('if (this._notifyHolders.size > 0) return'),
                'release only clears Hold.NOTIFY after last holder releases');
            assert(ihSrc.includes("addWithLabel('startupHide'"),
                'Intellihide uses one-shot startupHide signal label');
            assert(ihSrc.includes('if (!actorData) return'),
                '_setTrackPanel guards missing actorData');
            assert(ihSrc.includes('this._edgeBarrier = 0'),
                '_removeRevealMechanism zeroes _edgeBarrier');
            assert(ihSrc.includes('this._proximityWatchId = 0'),
                'disable zeroes _proximityWatchId');
            const checkFn = sliceMethod(ihSrc, '  _checkMousePointer(x, y)', '  _pointerIn');
            assert(checkFn.includes('Main.sessionMode?.isLocked'),
                '_checkMousePointer returns early when locked');
        }],

        ['panelManager: single notificationsMonitor in _beginEnable, clean teardown, low-prio margins timer', () => {
            const beginFn = sliceMethod(pmSrc, '  _beginEnable()', '  _addPanel(');
            assert(beginFn.includes('this.notificationsMonitor ??= new NotificationsMonitor()'),
                '_beginEnable initializes notificationsMonitor before adding panels');
            const stagedFn = sliceMethod(pmSrc, '  async enableStaged(', '  _beginEnable()');
            assert(!stagedFn.includes('new NotificationsMonitor'),
                'enableStaged does not allocate duplicate NotificationsMonitor');
            const globalsFn = sliceMethod(pmSrc, '  _enableGlobals()', '  _setDesktopIconsMargins(');
            assert(!globalsFn.includes('new NotificationsMonitor'),
                '_enableGlobals does not allocate duplicate NotificationsMonitor');
            assert(globalsFn.includes('timeout_add_seconds(\n      GLib.PRIORITY_LOW,\n      5,') &&
                globalsFn.includes('Main.screenShield?.active'),
                '_marginsTimerId runs on 5s PRIORITY_LOW and skips locked/screenShield');
            assert(pmSrc.includes('_restoreOverviewSpread()'),
                'PanelManager extracts and calls _restoreOverviewSpread');
            const disableFn = sliceMethod(pmSrc, '  disable(reset)', '  _emptyFunc()');
            assert(disableFn.includes("'_dtpSourceActor' in pmb.menu._boxPointer") &&
                disableFn.includes('delete pmb.menu._boxPointer._dtpInPanel') &&
                disableFn.includes('delete pmb.menu._boxPointer._dtpGetPreferredHeightId') &&
                disableFn.includes('this.notificationsMonitor = null'),
                'PanelManager.disable cleanly restores BoxPointer fields and nulls notificationsMonitor');
        }],

        ['appIcons: real-time notification sync on pinned icons, holder release, cached settings', () => {
            const notifFn = sliceMethod(aiSrc, '    _handleNotifications(', '    _maybeUpdateNumberOverlay()');
            assert(notifFn.includes('if (this.isLauncher) return') &&
                notifFn.includes("iconCfg.bool('progress-show-count')") &&
                notifFn.includes('Hold.NOTIFY, false, this') &&
                notifFn.includes('release(Hold.NOTIFY, this)'),
                '_handleNotifications works on pinned icons, cleans up disabled state, and passes holder');
            assert(aiSrc.includes('this._handleNotifications(this.dtpPanel.intellihide.enabled)'),
                'notify::mapped syncs notifications without triggering intellihide reveal');
            assert(aiSrc.includes('() => this._handleNotifications(false)'),
                'signal callbacks invoke _handleNotifications(false) cleanly');
            const overlayFn = sliceMethod(aiSrc, '    _maybeUpdateNumberOverlay()', '    _numberOverlay()');
            assert(overlayFn.includes('labelText !== this._numberOverlayLabel.get_text()'),
                '_maybeUpdateNumberOverlay compares stringified labelText');
            const destroyFn = sliceMethod(aiSrc, '    _onDestroy()', '    onWindowsChanged()');
            assert(destroyFn.includes('_iconIconBinActorAddedId') &&
                destroyFn.includes('_dtpMappedSizeId') &&
                destroyFn.includes('release(Hold.NOTIFY, this)') &&
                destroyFn.includes('getCurrentAppIcon?.() === this'),
                '_onDestroy cleans up icon bin signals, notification hold, and preview ownership');
            const actAllFn = sliceMethod(aiSrc, 'export function activateAllWindows', 'export function activateFirstWindow');
            assert(actAllFn.indexOf('if (windows.length <= 0) return') < actAllFn.indexOf('windows[0]'),
                'activateAllWindows checks empty windows before indexing');
            const actFirstFn = sliceMethod(aiSrc, 'export function activateFirstWindow', 'export function cycleThroughWindows');
            assert(actFirstFn.includes('if (windows.length <= 0) return'),
                'activateFirstWindow checks empty windows');
            assert(aiSrc.includes('activateFirstWindow(this.app, this.dtpPanel.monitor)'),
                'handleDragOver uses this.dtpPanel.monitor');
        }],

        ['taskbar and extension: Map hotkeyAppNumbers, monotonic clock, safe clone destroy', () => {
            assert(tbSrc.includes('export var hotkeyAppNumbers = new Map()') &&
                tbSrc.includes('export function resetHotkeyAppNumbers()'),
                'taskbar uses Map and exports resetHotkeyAppNumbers');
            assert(!tbSrc.includes('Date.now()') && tbSrc.includes('GLib.get_monotonic_time() / 1000'),
                'taskbar uses monotonic clock instead of Date.now()');
            assert(tbSrc.includes('if (_isSafeActor(cloneContainer)) cloneContainer.destroy()'),
                'taskbar guards cloneContainer before destroy');
            assert(extSrc.includes('Taskbar.resetHotkeyAppNumbers?.()'),
                'extension.disable resets hotkeyAppNumbers');
        }],

        ['core panel modules: clean teardown, no-op skips, and race guards', () => {
            assert(panelSrc.includes('this._dateMenuIndicatorPadContraints = null'),
                'panel.js clears _dateMenuIndicatorPadContraints');
            assert(panelSrc.includes('let comp = w.get_compositor_private()\n          if (comp)'),
                'panel.js guards get_compositor_private()');
            assert(panelSrc.includes('if (!source) return false') &&
                panelSrc.includes('source.get_parent()?._dtpIgnoreScroll'),
                'panel.js guards null source in _checkIfIgnoredScrollSource');
            assert(psSrc.includes('this.panel = null') && !psSrc.includes('for (let i in configKeys)'),
                'panelStyle.js nulls panel on disable and avoids array for..in');
            const monitorStateFn = sliceMethod(psetSrc,
                'export function setMonitorsInfo(settings)', 'function _saveMonitors(');
            const callback = monitorStateFn.slice(monitorStateFn.indexOf('proxy.GetCurrentStateRemote('));
            const guard = callback.indexOf('if (!isCurrent()) return resolve()');
            const snapshot = callback.indexOf('const nextIdToIndex = {}');
            const commit = callback.indexOf('monitorIdToIndex = nextIdToIndex');
            const save = callback.indexOf('_saveMonitors(settings, monitorInfos)');
            assert(guard >= 0 && snapshot > guard && commit > snapshot && save > commit &&
                callback.includes('const nextIndexToId = {}') &&
                callback.includes('nextIdToIndex[id] = i') &&
                callback.includes('nextIndexToId[i] = id') &&
                callback.includes('monitorIndexToId = nextIndexToId') &&
                !callback.includes('monitorIdToIndex = {}') &&
                !callback.includes('monitorIndexToId = {}') &&
                monitorStateFn.includes('generation === monitorRequestGeneration') &&
                psetSrc.includes('let parsed = getSettingsJson'),
                'panelSettings.js commits fresh monitor-map snapshots only after the current-request guard and guards parsed JSON');
            const proxDestroy = sliceMethod(proxSrc, '  destroy()', '  _bindSignals()');
            assert(!proxDestroy.includes('this.removeWatch(') && proxDestroy.includes('this._watchCount = 0'),
                'proximity.js destroy clears watches without reallocating handlers');
            assert(proxSrc.includes('this._watches[id].mode !== Mode.FOCUSED_WINDOWS') &&
                proxSrc.includes('if (needHandledWindows) metaWindows = this._getHandledWindows()'),
                'proximity.js skips _getHandledWindows when unneeded');
            assert(transSrc.includes('_cachedStageTheme'),
                'transparency.js tracks _cachedStageTheme in theme cache');
            assert(wpSrc.includes('this._destroyed = true') &&
                wpSrc.includes('if (this._destroyed || !this.currentAppIcon) return'),
                'windowPreview.js guards _destroyed and currentAppIcon');
        }],

        ['weather and bluetoothStatus: cascade cleanup, screenShield skip, interval listener', () => {
            assert(wxSrc.includes('const _decoder = new TextDecoder()') &&
                !sliceMethod(wxSrc, '    _fetchWeather', '    destroy()').includes('new TextDecoder()'),
                'weather.js reuses module-level TextDecoder');
            assert(wxSrc.includes("this.connect('destroy', () => this._cleanup())") &&
                wxSrc.includes('this._localMgr.removeMenu(this.menu)'),
                'weather.js performs idempotent cascade cleanup');
            assert(!btSrc.includes('this._signals = []'),
                'bluetoothStatus.js removes dead _signals array');
            assert(btSrc.includes('changed::bt-roller-interval') &&
                btSrc.includes("this.connect('destroy', () => this._cleanup())") &&
                btSrc.includes('Main.screenShield?.active'),
                'bluetoothStatus.js reacts to bt-roller-interval, skips screenShield, cleans up on destroy');
        }],

        ['media widgets: label reuse, cascade cleanup, conn.call_finish, cancellable downloads', () => {
            assert(panelUiSrc.includes('function _isDarkTheme(settings = null)') &&
                panelUiSrc.includes('this._labelContainer.destroy_all_children()') &&
                panelUiSrc.includes('this._staticLabel'),
                'PanelUI reuses theme settings, caches static label, destroys replaced labels');
            assert(sliderSrc.includes('this._playerCache.clear()') &&
                sliderSrc.includes('if (!this.is_mapped()) {\n            this._updateInterval = null;\n            return GLib.SOURCE_REMOVE;'),
                'ProgressSlider stops interval when unmapped and cleans up resumeTimeout/cache on destroy');
            assert(mprisSrc.includes('conn.call_finish(res)') && !mprisSrc.includes('this._bus.call_finish(res)'),
                'MprisManager setPosition uses callback conn.call_finish');
            assert(artSrc.includes('this._downloadCancellable = new Gio.Cancellable()') &&
                artSrc.includes('this._downloadCancellable.cancel()'),
                'AlbumArt cancels in-flight cover download on release');
            assert(tonearmSrc.includes('if (this._isDestroyed || !this.is_mapped())'),
                'Tonearm halts animation timer when unmapped');
        }],
    ];
}
