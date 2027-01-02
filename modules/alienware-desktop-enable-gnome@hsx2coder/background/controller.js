// Native GNOME Shell 50.6 Background Manager controller.
// Hooks BackgroundSource.prototype.getBackground idempotently so Desktop,
// Overview, Workspace Swipe, and Lock Screen share native-DPI per-monitor
// Meta.Background instances with 1000 ms GPU crossfades, zero temp files,
// zero per-image Gio.FileMonitor inotify leaks, and clean lock/unlock handoff.
import Cogl from 'gi://Cogl';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';

import {getLiveHub} from '../../../lib/liveWallpaper/hub.js';
import {fitForStyle, mediaKind, posterFor} from '../../../lib/liveWallpaper/media.js';
import {isLockAnimating} from '../../../lib/shieldFx.js';
import {isShellClosing} from '../../../lib/shellClosing.js';
import {
    BG_KEYS,
    GNOME_BACKGROUND_SCHEMA_ID,
    clampIntervalSeconds,
    expandFolderPath,
    parseMonitorFolders,
} from './constants.js';
import {
    PlaylistEngine,
    computeNextDelaySeconds,
    shouldRunAutoTick,
} from './playlist.js';
import {FolderCatalog} from './scanner.js';

const LOCK_HANDOFF_GRACE_S = 15;
const FOLDER_DEBOUNCE_MS = 300;
const STATE_SAVE_DEBOUNCE_MS = 2000;
const WAKE_SETTLE_MS = 1500;
const MAX_LOAD_RETRIES = 5;
// a paused or stalled video never reports the end of its pass
const VIDEO_END_SLACK_S = 5;
const LIVE_OWNER = 'desktop';

const FALLBACK_COLOR = new Cogl.Color({red: 20, green: 20, blue: 20, alpha: 255});
const BLACK = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 255});

const STYLE_MAP = Object.freeze({
    zoom: GDesktopEnums.BackgroundStyle.ZOOM,
    scaled: GDesktopEnums.BackgroundStyle.SCALED,
    stretched: GDesktopEnums.BackgroundStyle.STRETCHED,
    centered: GDesktopEnums.BackgroundStyle.CENTERED,
    wallpaper: GDesktopEnums.BackgroundStyle.WALLPAPER,
});

// Registered once at module scope so lock/unlock cycles never re-register GTypes.
const ManagedBackground = GObject.registerClass({
    Signals: {
        loaded: {},
        'bg-changed': {},
    },
}, class ManagedBackground extends Meta.Background {
    _init({file, filePath, live, style, slot, slotKey, bgSettings}) {
        super._init({meta_display: global.display});
        this.managedFilePath = filePath;
        // read by the live wallpaper hub when it builds a background actor
        this._hsx2Live = live;
        this.managedStyle = style;
        this.managedSlot = slot;
        this.managedSlotKey = slotKey ?? 'shared';
        this.isLoaded = false;

        this._destroyed = false;
        this._loadedIdleId = 0;
        this._failIdleId = 0;
        this._pendingImage = null;
        this._imageLoadedId = 0;

        // file: the picture itself, or the poster of a video; null before the
        // first time a video played (the renderer writes the poster then)
        if (file) {
            this._applyFallbackPattern(bgSettings);
            this._loadImage(file, style);
        } else {
            this.set_color(BLACK);
            this._setLoaded();
        }
    }

    _applyFallbackPattern(bgSettings) {
        if (!bgSettings) {
            this.set_color(FALLBACK_COLOR);
            return;
        }
        try {
            const primaryStr = bgSettings.get_string('primary-color');
            const [ok1, color1] = Cogl.Color.from_string(primaryStr);
            const secondaryStr = bgSettings.get_string('secondary-color');
            const [ok2, color2] = Cogl.Color.from_string(secondaryStr);
            const shading = bgSettings.get_enum('color-shading-type');
            const c1 = ok1 ? color1 : FALLBACK_COLOR;
            const c2 = ok2 ? color2 : FALLBACK_COLOR;
            if (shading === GDesktopEnums.BackgroundShading.SOLID)
                this.set_color(c1);
            else
                this.set_gradient(shading, c1, c2);
        } catch {
            this.set_color(FALLBACK_COLOR);
        }
    }

    _loadImage(file, style) {
        this.set_file(file, style);
        const cache = Meta.BackgroundImageCache.get_default();
        const image = cache.load(file);

        if (image.is_loaded()) {
            const ok = image.get_success();
            this._setLoaded();
            if (!ok)
                this._notifyLoadFailed();
            return;
        }

        this._pendingImage = image;
        this._imageLoadedId = image.connect('loaded', () => {
            const ok = image.get_success();
            this._releasePendingImage();
            this._setLoaded();
            if (!ok)
                this._notifyLoadFailed();
        });
    }

    _releasePendingImage() {
        if (this._pendingImage && this._imageLoadedId) {
            try {
                this._pendingImage.disconnect(this._imageLoadedId);
            } catch {}
        }
        this._imageLoadedId = 0;
        this._pendingImage = null;
    }

    _notifyLoadFailed() {
        // a bad poster says nothing about the video: the renderer reports that
        if (this._destroyed || this._failIdleId || this._hsx2Live?.kind === 'video')
            return;
        const slotKey = this.managedSlotKey;
        const path = this.managedFilePath;
        this._failIdleId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
            this._failIdleId = 0;
            if (!this._destroyed)
                _activeController?.onManagedImageLoadFailed?.(slotKey, path);
        });
    }

    _setLoaded() {
        if (this.isLoaded || this._destroyed)
            return;
        this.isLoaded = true;
        _activeController?.onManagedImageLoaded?.(this.managedSlotKey);
        this._loadedIdleId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
            this._loadedIdleId = 0;
            if (!this._destroyed)
                this.emit('loaded');
        });
    }

    // Required by GNOME Shell's BackgroundSource._onMonitorsChanged().
    updateResolution() {}

    destroy() {
        this._destroyed = true;
        this._releasePendingImage();
        if (this._loadedIdleId) {
            GLib.source_remove(this._loadedIdleId);
            this._loadedIdleId = 0;
        }
        if (this._failIdleId) {
            GLib.source_remove(this._failIdleId);
            this._failIdleId = 0;
        }
    }
});

// Module-level prototype hook & lock handoff state (prevents closures from
// retaining old controller instances across lock/unlock cycles).
let _activeController = null;
let _patchedProto = null;
let _origGetBackground = null;
let _bgLockHandoff = null;

function patchedGetBackground(monitorIndex) {
    /* eslint-disable no-invalid-this */
    if (!_activeController || this._settings?.schema_id !== GNOME_BACKGROUND_SCHEMA_ID)
        return _origGetBackground.call(this, monitorIndex);

    const spec = _activeController.resolveForMonitor(monitorIndex);
    if (!spec)
        return _origGetBackground.call(this, monitorIndex);

    const {slot, slotKey, file, filePath, live, style} = spec;
    if (!(slot in this._backgrounds)) {
        const background = new ManagedBackground({
            file,
            filePath,
            live,
            style,
            slot,
            slotKey,
            bgSettings: _activeController.gnomeBgSettings,
        });
        background._changedId = background.connect('bg-changed', () => {
            background.disconnect(background._changedId);
            background.destroy();
            if (this._backgrounds && this._backgrounds[slot] === background)
                delete this._backgrounds[slot];
        });
        this._backgrounds[slot] = background;
    }
    return this._backgrounds[slot];
    /* eslint-enable no-invalid-this */
}

function getStockBackgroundSource() {
    return Main.layoutManager?._bgManagers?.[0]?._backgroundSource ?? null;
}

function installBackgroundPatch() {
    const bgSource = getStockBackgroundSource();
    if (!bgSource)
        return false;
    const proto = Object.getPrototypeOf(bgSource);
    if (!proto)
        return false;
    if (_patchedProto === proto && proto.getBackground === patchedGetBackground)
        return true;
    uninstallBackgroundPatch();
    _origGetBackground = proto.getBackground;
    _patchedProto = proto;
    proto.getBackground = patchedGetBackground;
    return true;
}

function uninstallBackgroundPatch() {
    if (_patchedProto && _origGetBackground && _patchedProto.getBackground === patchedGetBackground)
        _patchedProto.getBackground = _origGetBackground;
    _patchedProto = null;
    _origGetBackground = null;
}

function revertAnyManagedBackgrounds() {
    if (isShellClosing())
        return;
    const bgSource = getStockBackgroundSource();
    if (!bgSource?._backgrounds)
        return;
    const snapshot = Object.values(bgSource._backgrounds);
    for (const bg of snapshot) {
        if (bg instanceof ManagedBackground) {
            try {
                bg.emit('bg-changed');
            } catch {}
        }
    }
}

function takeBackgroundLockHandoff() {
    const handoff = _bgLockHandoff;
    _bgLockHandoff = null;
    if (handoff) {
        if (handoff.lockSignalId && Main.screenShield)
            Main.screenShield.disconnect(handoff.lockSignalId);
        if (handoff.graceTimerId)
            GLib.source_remove(handoff.graceTimerId);
    }
    return handoff;
}

function destroyBackgroundLockHandoff() {
    const handoff = takeBackgroundLockHandoff();
    if (handoff)
        revertAnyManagedBackgrounds();
}

function parkBackgroundForLock(state) {
    takeBackgroundLockHandoff();
    const handoff = {
        state,
        lockSignalId: 0,
        graceTimerId: 0,
    };
    _bgLockHandoff = handoff;
    if (!Main.screenShield)
        return;
    handoff.lockSignalId = Main.screenShield.connect('locked-changed', () => {
        if (Main.screenShield.locked || handoff.graceTimerId)
            return;
        handoff.graceTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, LOCK_HANDOFF_GRACE_S, () => {
            handoff.graceTimerId = 0;
            if (_bgLockHandoff === handoff)
                destroyBackgroundLockHandoff();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function stateFilePath() {
    return GLib.build_filenamev([GLib.get_user_state_dir(), 'alienware-ding', 'background-state.json']);
}

export class BackgroundController {
    constructor(settings, onStatusChanged = null) {
        this._settings = settings;
        this._onStatusChanged = onStatusChanged;
        this._gnomeBgSettings = new Gio.Settings({schema_id: GNOME_BACKGROUND_SCHEMA_ID});
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._playlist = new PlaylistEngine({
            order: this._settings.get_string(BG_KEYS.ORDER),
        });
        this._catalog = null;

        this._enabled = false;
        this._destroyed = false;
        this._monitorsOff = false;
        this._nextDueUs = 0;
        this._savedAssignments = null;
        this._stateLoaded = false;

        this._timerId = 0;
        this._settleId = 0;
        this._folderDebounceId = 0;
        this._saveDebounceId = 0;

        this._hub = null;
        this._videoWaitId = 0;
        this._videoWaitPath = '';

        this._powerSaveCancellable = null;
        this._stateCancellable = null;
        this._writeCancellable = null;

        this._monitorConnectors = [];
        this._loadRetries = new Map();
        this._loggedBad = new Set();
        this._truncated = new Set();  // folders with more files than are used
        this._lastPublishedStatus = null;

        this._signalSubs = [];
    }

    get gnomeBgSettings() {
        return this._gnomeBgSettings;
    }

    enable() {
        this._destroyed = false;
        this._lastPublishedStatus = null;
        const handoff = takeBackgroundLockHandoff();
        if (handoff?.state) {
            this._playlist.importState(handoff.state.playlistState);
            this._savedAssignments = handoff.state.playlistState?.assignments ?? null;
            this._nextDueUs = handoff.state.nextDueUs ?? 0;
            this._stateLoaded = true;
        }

        this._connectSignals();
        this._syncPowerSaveMode();
        this._syncEnabledState({fromUnlock: Boolean(handoff)});
    }

    disable({locked = false} = {}) {
        this._destroyed = true;
        this._cancelAsyncOps();
        this._stopTimers();
        this._disconnectSignals();

        if (this._catalog) {
            this._catalog.destroy();
            this._catalog = null;
        }

        const wasActive = this._enabled;
        this._enabled = false;
        if (_activeController === this)
            _activeController = null;
        uninstallBackgroundPatch();

        if (locked && wasActive && !isShellClosing()) {
            // the renderer stays for the lock screen
            this._hub?.park(LIVE_OWNER);
            this._hub = null;
            parkBackgroundForLock({
                playlistState: this._playlist.exportState(),
                nextDueUs: this._nextDueUs,
            });
        } else {
            takeBackgroundLockHandoff();
            if (wasActive && !isShellClosing())
                revertAnyManagedBackgrounds();
            this._releaseHub();
        }
        this._onStatusChanged = null;
        this._settings = null;
        this._gnomeBgSettings = null;
        this._interfaceSettings = null;
        this._lastPublishedStatus = null;
    }

    // ---------- videos and animations ----------

    // Made before the first background, not on demand: it hooks the actor that
    // is being built while getBackground() runs.
    _claimHub() {
        if (this._hub || !this._settings.get_boolean(BG_KEYS.LIVE_ENABLED))
            return;
        try {
            this._hub = getLiveHub();
            this._hub.retain(LIVE_OWNER, {
                onError: path => this._onLiveError(path),
                onStatus: () => this._publishStatus(),
            });
        } catch (e) {
            this._hub = null;
            logError(e, '[DING] live wallpapers unavailable');
        }
    }

    _releaseHub() {
        this._hub?.release(LIVE_OWNER);
        this._hub = null;
    }

    _onLiveError(path) {
        // a picture the renderer cannot animate still shows as a still
        if (!this._enabled || this._destroyed || mediaKind(path) !== 'video' || this._isSingleFile())
            return;
        for (const spec of this._getSlotSpecs()) {
            if (this._playlist.getAssignment(spec.slotKey) === path)
                this.onManagedImageLoadFailed(spec.slotKey, path);
        }
    }

    // null for a slideshow XML, which Meta.Background cannot load
    _gnomeWallpaper() {
        const dark = this._interfaceSettings.get_string('color-scheme') === 'prefer-dark';
        const uri = this._gnomeBgSettings.get_string(dark ? 'picture-uri-dark' : 'picture-uri');
        if (!uri || uri.endsWith('.xml'))
            return null;
        const file = Gio.File.new_for_commandline_arg(uri);
        return file.query_exists(null) ? file : null;
    }

    _isSingleFile() {
        return this._settings.get_string(BG_KEYS.SOURCE) === 'file';
    }

    _singleFile() {
        const path = expandFolderPath(this._settings.get_string(BG_KEYS.FILE));
        return path && GLib.file_test(path, GLib.FileTest.IS_REGULAR) ? path : '';
    }

    _cancelVideoWait() {
        if (this._videoWaitId) {
            GLib.source_remove(this._videoWaitId);
            this._videoWaitId = 0;
        }
        if (this._videoWaitPath) {
            this._hub?.cancelNextLoop(this._videoWaitPath);
            this._videoWaitPath = '';
        }
    }

    // A change that falls due while a video plays happens when its pass ends
    _autoAdvance() {
        if (!this._hub || !this._settings.get_boolean(BG_KEYS.LIVE_FINISH_VIDEO)) {
            this.advance(-1, {resetTimer: true});
            return;
        }
        let path = '';
        let state = null;
        for (const spec of this._getSlotSpecs()) {
            const file = this._playlist.getAssignment(spec.slotKey);
            const video = file ? this._hub.videoState(file) : null;
            if (video?.playing && video.duration > (state?.duration ?? 0))
                [path, state] = [file, video];
        }
        if (!state) {
            this.advance(-1, {resetTimer: true});
            return;
        }
        this._cancelVideoWait();
        const finish = () => {
            this._cancelVideoWait();
            if (this._canRunAutoTick())
                this.advance(-1, {resetTimer: true});
        };
        this._videoWaitPath = path;
        this._hub.onNextLoop(path, finish);
        this._videoWaitId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW,
            Math.ceil(state.duration) + VIDEO_END_SLACK_S, () => {
                this._videoWaitId = 0;
                finish();
                return GLib.SOURCE_REMOVE;
            });
    }

    _sub(obj, signal, handler) {
        if (!obj)
            return;
        const id = obj.connect(signal, handler);
        this._signalSubs.push([obj, id]);
    }

    _connectSignals() {
        this._sub(this._settings, 'changed', (_s, key) => this._onSettingChanged(key));
        this._sub(this._gnomeBgSettings, 'changed', (_s, key) => {
            if (!this._enabled ||
                (key !== 'primary-color' && key !== 'secondary-color' && key !== 'color-shading-type'))
                return;
            const style = this._settings.get_string(BG_KEYS.STYLE);
            if (style === 'scaled' || style === 'centered' || style === 'wallpaper')
                this._syncDisplay(true);
        });
        this._sub(Main.layoutManager, 'monitors-changed', () => {
            if (!this._enabled)
                return;
            // GNOME's 1 s crossfade outlives its BackgroundManager.destroy()
            const held = new Set((Main.layoutManager._bgManagers ?? [])
                .flatMap(m => [m.backgroundActor, m._newBackgroundActor]));
            for (const actor of Main.layoutManager._backgroundGroup?.get_children() ?? []) {
                if (actor instanceof Meta.BackgroundActor && !held.has(actor))
                    actor.destroy();
            }
            installBackgroundPatch();
            this._refreshFoldersAndSlots();
            this._armTimer();
            this._publishStatus();
        });
        this._sub(Main.layoutManager, 'startup-complete', () => {
            if (!this._enabled)
                return;
            installBackgroundPatch();
            this._syncDisplay(false);
        });

        const monitorManager = global.backend?.get_monitor_manager?.();
        this._sub(monitorManager, 'power-save-mode-changed', () => this._syncPowerSaveMode());

        if (Main.screenShield) {
            this._sub(Main.screenShield, 'active-changed', () => this._onGateChanged());
            this._sub(Main.screenShield, 'locked-changed', () => this._onGateChanged());
        }
        this._sub(global.display, 'in-fullscreen-changed', () => this._onGateChanged());

        const loginManager = LoginManager.getLoginManager();
        this._sub(loginManager, 'prepare-for-sleep', (_lm, aboutToSuspend) => {
            if (!aboutToSuspend)
                this._onGateChanged(true);
        });
    }

    _disconnectSignals() {
        for (const [obj, id] of this._signalSubs) {
            try {
                obj.disconnect(id);
            } catch {}
        }
        this._signalSubs = [];
    }

    _stopTimers() {
        this._cancelVideoWait();
        const unsaved = this._saveDebounceId !== 0;
        for (const field of ['_timerId', '_settleId', '_folderDebounceId', '_saveDebounceId']) {
            if (this[field]) {
                GLib.source_remove(this[field]);
                this[field] = 0;
            }
        }
        // a change made just before the screen locked or the session ended
        if (unsaved)
            this._writePersistedStateAsync();
    }

    _cancelAsyncOps() {
        this._powerSaveCancellable?.cancel();
        this._powerSaveCancellable = null;
        this._stateCancellable?.cancel();
        this._stateCancellable = null;
        this._writeCancellable?.cancel();
        this._writeCancellable = null;
    }

    _syncPowerSaveMode() {
        this._powerSaveCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._powerSaveCancellable = cancellable;
        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            500,
            cancellable,
            (conn, res) => {
                try {
                    const [mode] = conn.call_finish(res).recursiveUnpack();
                    if (!cancellable.is_cancelled() && !this._destroyed) {
                        const prev = this._monitorsOff;
                        this._monitorsOff = Number(mode) !== 0;
                        if (prev !== this._monitorsOff)
                            this._onGateChanged(prev && !this._monitorsOff);
                    }
                } catch {}
            },
        );
    }

    _onSettingChanged(key) {
        if (this._destroyed || !key || !key.startsWith('background-'))
            return;

        if (key === BG_KEYS.ENABLED) {
            this._syncEnabledState({fromUnlock: false});
            return;
        }
        if (!this._enabled) {
            this._publishStatus();
            return;
        }

        if (key === BG_KEYS.LIVE_ENABLED) {
            if (this._settings.get_boolean(key)) {
                this._claimHub();
            } else {
                this._cancelVideoWait();
                this._releaseHub();
            }
            this._refreshFoldersAndSlots();
            this._syncDisplay(true);
            return;
        }
        if (key === BG_KEYS.SOURCE || key === BG_KEYS.FILE) {
            this._refreshFoldersAndSlots();
            this._armTimer();
            return;
        }
        if (key === BG_KEYS.FOLDER || key === BG_KEYS.MONITOR_FOLDERS) {
            this._scheduleFolderRefresh();
            return;
        }
        if (key === BG_KEYS.INCLUDE_SUBFOLDERS || key === BG_KEYS.MULTI_MONITOR || key === BG_KEYS.PER_MONITOR_FOLDERS) {
            this._refreshFoldersAndSlots();
            // other slots may have something to advance
            this._armTimer();
            this._publishStatus();
            return;
        }
        if (key === BG_KEYS.ORDER) {
            this._playlist.setOrder(this._settings.get_string(BG_KEYS.ORDER));
            this._publishStatus();
            return;
        }
        if (key === BG_KEYS.STYLE) {
            this._syncDisplay(false);
            return;
        }
        if (key === BG_KEYS.INTERVAL_SECONDS) {
            const intervalSec = clampIntervalSeconds(this._settings.get_int(BG_KEYS.INTERVAL_SECONDS));
            this._nextDueUs = GLib.get_monotonic_time() + intervalSec * 1_000_000;
            this._armTimer();
            this._publishStatus();
            return;
        }
        if (key === BG_KEYS.AUTO_CHANGE || key === BG_KEYS.PAUSED || key === BG_KEYS.PAUSE_FULLSCREEN) {
            if (!this._settings.get_boolean(BG_KEYS.PAUSED) && this._settings.get_boolean(BG_KEYS.AUTO_CHANGE)) {
                if (!this._nextDueUs) {
                    const intervalSec = clampIntervalSeconds(this._settings.get_int(BG_KEYS.INTERVAL_SECONDS));
                    this._nextDueUs = GLib.get_monotonic_time() + intervalSec * 1_000_000;
                }
            }
            this._armTimer();
            this._publishStatus();
            return;
        }
        if (key === BG_KEYS.NEXT_SCOPE || key === BG_KEYS.CHANGE_ON_STARTUP)
            this._publishStatus();
    }

    _syncEnabledState({fromUnlock}) {
        const wantEnabled = this._settings.get_boolean(BG_KEYS.ENABLED);
        if (wantEnabled === this._enabled) {
            if (wantEnabled) {
                this._claimHub();
                installBackgroundPatch();
                this._syncDisplay(false);
                this._armTimer();
            }
            this._publishStatus();
            return;
        }

        if (!wantEnabled) {
            this._enabled = false;
            this._stopTimers();
            if (this._catalog) {
                this._catalog.destroy();
                this._catalog = null;
            }
            if (_activeController === this)
                _activeController = null;
            uninstallBackgroundPatch();
            revertAnyManagedBackgrounds();
            this._releaseHub();
            this._publishStatus();
            return;
        }

        this._enabled = true;
        _activeController = this;
        this._claimHub();
        installBackgroundPatch();
        this._catalog = new FolderCatalog((folderPath, result) => this._onFolderScanned(folderPath, result));

        if (!fromUnlock && !this._stateLoaded) {
            this._loadPersistedStateAsync().then(() => {
                if (this._enabled && !this._destroyed)
                    this._refreshFoldersAndSlots();
            });
        } else {
            this._refreshFoldersAndSlots();
        }
        this._armTimer();
        this._publishStatus();
    }

    _scheduleFolderRefresh() {
        if (this._folderDebounceId) {
            GLib.source_remove(this._folderDebounceId);
            this._folderDebounceId = 0;
        }
        this._folderDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOLDER_DEBOUNCE_MS, () => {
            this._folderDebounceId = 0;
            if (this._enabled && !this._destroyed)
                this._refreshFoldersAndSlots();
            return GLib.SOURCE_REMOVE;
        });
    }

    _computeMonitorConnectors() {
        const monitors = Main.layoutManager?.monitors ?? [];
        const n = monitors.length;
        const result = new Array(n);
        const manager = global.backend?.get_monitor_manager?.();

        if (manager) {
            try {
                for (const m of manager.get_monitors() ?? []) {
                    if (!m?.is_active?.())
                        continue;
                    const connector = m.get_connector?.();
                    if (!connector)
                        continue;
                    const idx = manager.get_monitor_for_connector(connector);
                    if (idx >= 0 && idx < n)
                        result[idx] = connector;
                }
            } catch {}
        }

        for (let i = 0; i < n; i++) {
            if (!result[i])
                result[i] = `monitor-${i}`;
        }
        this._monitorConnectors = result;
        return result;
    }

    _getSlotSpecs() {
        // one file for every monitor: no folders, nothing to advance
        if (this._isSingleFile())
            return [];
        const connectors = this._computeMonitorConnectors();
        const multiMonitor = this._settings.get_boolean(BG_KEYS.MULTI_MONITOR);
        const perMonitor = this._settings.get_boolean(BG_KEYS.PER_MONITOR_FOLDERS);
        const defaultFolder = expandFolderPath(this._settings.get_string(BG_KEYS.FOLDER));
        const perMap = perMonitor
            ? parseMonitorFolders(this._settings.get_string(BG_KEYS.MONITOR_FOLDERS))
            : {};

        if (!multiMonitor) {
            return defaultFolder
                ? [{slotKey: 'shared', folderPath: defaultFolder, monitorIndices: connectors.map((_, i) => i)}]
                : [];
        }

        const specs = [];
        for (let i = 0; i < connectors.length; i++) {
            const connector = connectors[i];
            const custom = perMonitor ? expandFolderPath(perMap[connector] ?? '') : '';
            const folderPath = custom || defaultFolder;
            if (folderPath)
                specs.push({slotKey: connector, folderPath, monitorIndices: [i]});
        }
        return specs;
    }

    _refreshFoldersAndSlots() {
        if (!this._enabled || this._destroyed || !this._catalog)
            return;
        const specs = this._getSlotSpecs();
        const includeSubfolders = this._settings.get_boolean(BG_KEYS.INCLUDE_SUBFOLDERS);
        const folderPaths = [...new Set(specs.map(s => s.folderPath).filter(Boolean))];
        this._catalog.setFolders(folderPaths, includeSubfolders,
            this._settings.get_boolean(BG_KEYS.LIVE_ENABLED));
        if (this._isSingleFile()) {
            // the playlist keeps its place for when the folder comes back
            this._syncDisplay(false);
            this._publishStatus();
            return;
        }
        this._playlist.pruneFolders(folderPaths);

        if (this._loggedBad.size > 0) {
            const prefixes = folderPaths.map(p => (p === '/' ? '/' : `${p}/`));
            for (const bad of Array.from(this._loggedBad)) {
                if (!prefixes.some(pre => bad.startsWith(pre)))
                    this._loggedBad.delete(bad);
            }
            if (this._loggedBad.size > 500)
                this._loggedBad.clear();
        }

        const changeOnStartup = this._settings.get_boolean(BG_KEYS.CHANGE_ON_STARTUP);
        const {changedSlots} = this._playlist.syncSlots(specs, {
            savedAssignments: this._savedAssignments,
            changeOnStartup,
        });
        // folders already read: no rescan follows to save these
        if (changedSlots.length > 0)
            this._scheduleSaveState();
        this._syncDisplay(false);
        this._publishStatus();
    }

    _onFolderScanned(folderPath, result) {
        if (!this._enabled || this._destroyed)
            return;
        if (result.error)
            this._playlist.setFolderFiles(folderPath, []);
        else
            this._playlist.setFolderFiles(folderPath, result.files);
        if (result.truncated)
            this._truncated.add(folderPath);
        else
            this._truncated.delete(folderPath);

        const specs = this._getSlotSpecs();
        const changeOnStartup = this._settings.get_boolean(BG_KEYS.CHANGE_ON_STARTUP);
        const {changedSlots} = this._playlist.syncSlots(specs, {
            savedAssignments: this._savedAssignments,
            changeOnStartup,
        });
        if (changedSlots.length > 0) {
            if (!this._nextDueUs) {
                const intervalSec = clampIntervalSeconds(this._settings.get_int(BG_KEYS.INTERVAL_SECONDS));
                this._nextDueUs = GLib.get_monotonic_time() + intervalSec * 1_000_000;
            }
            this._scheduleSaveState();
        }
        this._syncDisplay(false);
        this._armTimer();
        this._publishStatus();
    }

    resolveForMonitor(monitorIndex) {
        if (!this._enabled || this._destroyed)
            return null;

        const multiMonitor = this._settings.get_boolean(BG_KEYS.MULTI_MONITOR);
        const connectors = this._computeMonitorConnectors();
        const slotKey = multiMonitor ? (connectors[monitorIndex] ?? `monitor-${monitorIndex}`) : 'shared';
        const filePath = this._isSingleFile() ? this._singleFile() : this._playlist.getAssignment(slotKey);
        if (!filePath)
            return null;

        const styleKey = this._settings.get_string(BG_KEYS.STYLE);
        const kind = mediaKind(filePath);
        const live = kind !== 'image' && this._settings.get_boolean(BG_KEYS.LIVE_ENABLED)
            ? {path: filePath, kind, fit: fitForStyle(styleKey)} : null;
        let file = Gio.File.new_for_path(filePath);
        if (kind === 'video') {
            const poster = posterFor(filePath);
            // never played yet, or it cannot be: GNOME's own wallpaper under it
            file = poster && GLib.file_test(poster, GLib.FileTest.EXISTS)
                ? Gio.File.new_for_path(poster) : live ? this._gnomeWallpaper() : null;
            if (!file && !live)
                return null;
        }
        const style = STYLE_MAP[styleKey] ?? GDesktopEnums.BackgroundStyle.ZOOM;
        const slot = multiMonitor ? monitorIndex : 0;

        return {
            slot,
            slotKey,
            filePath,
            file,
            live,
            style,
        };
    }

    onManagedImageLoaded(slotKey) {
        if (!this._enabled || this._destroyed)
            return;
        this._loadRetries.set(slotKey, 0);
    }

    onManagedImageLoadFailed(slotKey, badPath) {
        if (!this._enabled || this._destroyed)
            return;
        if (!this._loggedBad.has(badPath)) {
            this._loggedBad.add(badPath);
            console.warn(`[DING] Skipping unreadable wallpaper image: ${badPath}`);
        }
        this._playlist.markBad(badPath);
        const retries = (this._loadRetries.get(slotKey) ?? 0) + 1;
        this._loadRetries.set(slotKey, retries);
        if (retries > MAX_LOAD_RETRIES) {
            this._syncDisplay(false);
            this._publishStatus();
            return;
        }
        const specs = this._getSlotSpecs();
        this._playlist.advance([slotKey], specs);
        this._syncDisplay(false);
        this._publishStatus();
    }

    _syncDisplay(forceInvalidateAll) {
        const bgSource = getStockBackgroundSource();
        if (!bgSource?._backgrounds)
            return;

        const toInvalidate = new Set();

        if (forceInvalidateAll) {
            for (const bg of Object.values(bgSource._backgrounds))
                toInvalidate.add(bg);
        } else {
            for (const mgr of Main.layoutManager?._bgManagers ?? []) {
                const expected = this.resolveForMonitor(mgr._monitorIndex);
                const activeBg = mgr._newBackgroundActor?.content?.background
                    ?? mgr.backgroundActor?.content?.background
                    ?? null;
                if (!activeBg)
                    continue;
                if (!expected) {
                    if (activeBg instanceof ManagedBackground)
                        toInvalidate.add(activeBg);
                    continue;
                }
                if (!(activeBg instanceof ManagedBackground) ||
                    activeBg.managedSlot !== expected.slot ||
                    activeBg.managedFilePath !== expected.filePath ||
                    activeBg.managedStyle !== expected.style ||
                    activeBg._hsx2Live?.fit !== expected.live?.fit)
                    toInvalidate.add(activeBg);
            }
        }

        for (const bg of toInvalidate) {
            try {
                bg.emit('bg-changed');
            } catch {}
        }
    }

    advanceConnector(connector, {resetTimer = true} = {}) {
        if (!this._enabled || this._destroyed)
            return false;
        const multiMonitor = this._settings.get_boolean(BG_KEYS.MULTI_MONITOR);
        if (!connector || !multiMonitor)
            return this.advance(-1, {resetTimer});

        const specs = this._getSlotSpecs();
        if (!specs.some(s => s.slotKey === connector))
            return false;

        const {changedSlots} = this._playlist.advance([connector], specs);
        if (resetTimer) {
            const intervalSec = clampIntervalSeconds(this._settings.get_int(BG_KEYS.INTERVAL_SECONDS));
            this._nextDueUs = GLib.get_monotonic_time() + intervalSec * 1_000_000;
            this._armTimer();
        }
        if (changedSlots.length > 0) {
            this._syncDisplay(false);
            this._scheduleSaveState();
        }
        this._publishStatus();
        return changedSlots.length > 0;
    }

    advance(monitorIndex = -1, {resetTimer = true} = {}) {
        if (!this._enabled || this._destroyed)
            return false;

        const specs = this._getSlotSpecs();
        if (!specs.length)
            return false;

        const multiMonitor = this._settings.get_boolean(BG_KEYS.MULTI_MONITOR);
        const scope = this._settings.get_string(BG_KEYS.NEXT_SCOPE);

        let targetSlotKeys;
        if (!multiMonitor) {
            targetSlotKeys = ['shared'];
        } else if (monitorIndex >= 0 && scope === 'current-monitor') {
            const connector = this._monitorConnectors[monitorIndex] ?? `monitor-${monitorIndex}`;
            targetSlotKeys = [connector];
        } else {
            targetSlotKeys = specs.map(s => s.slotKey);
        }

        const {changedSlots} = this._playlist.advance(targetSlotKeys, specs);
        if (resetTimer) {
            const intervalSec = clampIntervalSeconds(this._settings.get_int(BG_KEYS.INTERVAL_SECONDS));
            this._nextDueUs = GLib.get_monotonic_time() + intervalSec * 1_000_000;
            this._armTimer();
        }
        if (changedSlots.length > 0) {
            this._syncDisplay(false);
            this._scheduleSaveState();
        }
        this._publishStatus();
        return changedSlots.length > 0;
    }

    _anyMonitorFullscreen() {
        const count = Math.min(
            Main.layoutManager?.monitors?.length ?? 0,
            global.display?.get_n_monitors?.() ?? 0,
        );
        for (let i = 0; i < count; i++) {
            try {
                if (global.display.get_monitor_in_fullscreen(i))
                    return true;
            } catch {}
        }
        return false;
    }

    _canRunAutoTick() {
        return shouldRunAutoTick({
            enabled: this._enabled && !this._destroyed,
            autoChange: this._settings.get_boolean(BG_KEYS.AUTO_CHANGE),
            paused: this._settings.get_boolean(BG_KEYS.PAUSED),
            locked: Boolean(Main.sessionMode?.isLocked || Main.screenShield?.locked || isLockAnimating()),
            shieldActive: Boolean(Main.screenShield?.active),
            monitorsOff: this._monitorsOff,
            fullscreen: this._anyMonitorFullscreen(),
            pauseFullscreen: this._settings.get_boolean(BG_KEYS.PAUSE_FULLSCREEN),
            monitorCount: Main.layoutManager?.monitors?.length ?? 0,
        });
    }

    _onGateChanged(withSettleDelay = false) {
        if (!this._enabled || this._destroyed)
            return;
        if (this._settleId) {
            GLib.source_remove(this._settleId);
            this._settleId = 0;
        }
        if (!this._canRunAutoTick()) {
            this._clearTimer();
            return;
        }
        if (withSettleDelay) {
            this._settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAKE_SETTLE_MS, () => {
                this._settleId = 0;
                if (this._enabled && !this._destroyed)
                    this._armTimer();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            this._armTimer();
        }
    }

    _clearTimer() {
        this._cancelVideoWait();
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
    }

    _armTimer() {
        this._clearTimer();
        if (!this._canRunAutoTick())
            return;
        const specs = this._getSlotSpecs();
        if (!this._playlist.canAdvance(specs))
            return;

        const intervalSec = clampIntervalSeconds(this._settings.get_int(BG_KEYS.INTERVAL_SECONDS));
        const nowUs = GLib.get_monotonic_time();
        if (!this._nextDueUs || this._nextDueUs <= 0)
            this._nextDueUs = nowUs + intervalSec * 1_000_000;

        const delaySec = computeNextDelaySeconds(nowUs, this._nextDueUs, intervalSec);
        if (delaySec === 0) {
            if (!this._settleId) {
                this._settleId = GLib.timeout_add(GLib.PRIORITY_LOW, WAKE_SETTLE_MS, () => {
                    this._settleId = 0;
                    if (this._canRunAutoTick())
                        this._autoAdvance();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, delaySec, () => {
            this._timerId = 0;
            if (!this._canRunAutoTick())
                return GLib.SOURCE_REMOVE;
            this._autoAdvance();
            return GLib.SOURCE_REMOVE;
        });
    }

    getStatusJson() {
        const enabled = this._enabled;
        const paused = this._settings.get_boolean(BG_KEYS.PAUSED);
        const autoChange = this._settings.get_boolean(BG_KEYS.AUTO_CHANGE);
        const multiMonitor = this._settings.get_boolean(BG_KEYS.MULTI_MONITOR);
        const specs = this._getSlotSpecs();
        const canAdvance = enabled && this._playlist.canAdvance(specs);

        const uniqueFolders = new Set(specs.map(s => s.folderPath));
        let totalImages = 0;
        for (const f of uniqueFolders)
            totalImages += this._playlist.getFolderCount(f);

        const connectors = this._computeMonitorConnectors();
        const monitors = connectors.map((connector, index) => {
            const spec = specs.find(s => s.monitorIndices.includes(index));
            const folder = spec?.folderPath ?? '';
            const count = folder ? this._playlist.getFolderCount(folder) : 0;
            const slotKey = multiMonitor ? connector : 'shared';
            const currentFile = (this._isSingleFile()
                ? this._singleFile() : this._playlist.getAssignment(slotKey)) ?? '';
            return {
                index,
                connector,
                folder,
                count,
                currentFile,
                currentName: currentFile ? GLib.path_get_basename(currentFile) : '',
            };
        });

        return JSON.stringify({
            enabled,
            canAdvance,
            paused,
            autoChange,
            multiMonitor,
            totalImages,
            truncated: [...uniqueFolders].some(f => this._truncated.has(f)),
            monitors,
            singleFile: this._isSingleFile(),
            live: this._hub?.status() ?? null,
        });
    }

    forcePublishStatus() {
        this._lastPublishedStatus = null;
        this._publishStatus();
    }

    _publishStatus() {
        if (this._destroyed || !this._onStatusChanged)
            return;
        const json = this.getStatusJson();
        if (json === this._lastPublishedStatus)
            return;
        this._lastPublishedStatus = json;
        this._onStatusChanged(json);
    }

    async _loadPersistedStateAsync() {
        this._stateCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._stateCancellable = cancellable;
        const file = Gio.File.new_for_path(stateFilePath());

        try {
            const bytes = await new Promise((resolve, reject) => {
                file.load_contents_async(cancellable, (src, res) => {
                    try {
                        const [ok, content] = src.load_contents_finish(res);
                        resolve(ok ? content : null);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (cancellable.is_cancelled() || this._destroyed)
                return;
            if (bytes && bytes.length > 0) {
                const parsed = JSON.parse(new TextDecoder().decode(bytes));
                if (parsed?.assignments && typeof parsed.assignments === 'object')
                    this._savedAssignments = parsed.assignments;
                if (parsed && !this._settings.get_boolean(BG_KEYS.CHANGE_ON_STARTUP))
                    this._playlist.importState(parsed);
            }
        } catch {
            // Missing or unreadable state file on first run is expected.
        } finally {
            if (this._stateCancellable === cancellable)
                this._stateCancellable = null;
            this._stateLoaded = true;
        }
    }

    _scheduleSaveState() {
        if (this._destroyed)
            return;
        if (this._saveDebounceId) {
            GLib.source_remove(this._saveDebounceId);
            this._saveDebounceId = 0;
        }
        this._saveDebounceId = GLib.timeout_add(GLib.PRIORITY_LOW, STATE_SAVE_DEBOUNCE_MS, () => {
            this._saveDebounceId = 0;
            this._writePersistedStateAsync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _writePersistedStateAsync() {
        this._writeCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._writeCancellable = cancellable;

        const path = stateFilePath();
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
        } catch {
            return;
        }

        const payload = JSON.stringify(this._playlist.exportState());
        const bytes = new GLib.Bytes(new TextEncoder().encode(payload));
        const file = Gio.File.new_for_path(path);
        file.replace_contents_bytes_async(
            bytes,
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            cancellable,
            (src, res) => {
                try {
                    src.replace_contents_finish(res);
                } catch {}
                if (this._writeCancellable === cancellable)
                    this._writeCancellable = null;
            },
        );
    }
}
