// Shared constants, path/image helpers, JSON mappers, and authoritative
// enable/disable UI & context-menu state evaluators for the Background Manager.
// Intentionally free of GTK/Adw and GNOME Shell imports so Shell runtime,
// GTK4 Preferences, and headless GJS unit tests share the exact same rules.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {VIDEO_EXTENSIONS} from '../../../lib/liveWallpaper/media.js';

export const DING_SCHEMA_ID = 'org.gnome.shell.extensions.ding';
export const GNOME_BACKGROUND_SCHEMA_ID = 'org.gnome.desktop.background';

export const BG_KEYS = Object.freeze({
    ENABLED: 'background-enabled',
    FOLDER: 'background-folder',
    INCLUDE_SUBFOLDERS: 'background-include-subfolders',
    MULTI_MONITOR: 'background-multi-monitor',
    PER_MONITOR_FOLDERS: 'background-per-monitor-folders',
    MONITOR_FOLDERS: 'background-monitor-folders',
    AUTO_CHANGE: 'background-auto-change',
    PAUSED: 'background-paused',
    INTERVAL_SECONDS: 'background-interval-seconds',
    ORDER: 'background-order',
    STYLE: 'background-style',
    PAUSE_FULLSCREEN: 'background-pause-fullscreen',
    CHANGE_ON_STARTUP: 'background-change-on-startup',
    NEXT_SCOPE: 'background-next-scope',
    CONTEXT_NEXT_BACKGROUND: 'context-next-background',
    SOURCE: 'background-source',
    FILE: 'background-file',
    LIVE_ENABLED: 'background-live-enabled',
    LIVE_ON_LOCK: 'background-live-on-lock',
    LIVE_PAUSE: 'background-live-pause',
    LIVE_PAUSE_ON_BATTERY: 'background-live-pause-on-battery',
    LIVE_VOLUME: 'background-live-volume',
    LIVE_DECODER: 'background-live-decoder',
    LIVE_FINISH_VIDEO: 'background-live-finish-video',
});

export const MIN_INTERVAL_SECONDS = 10;
export const MAX_INTERVAL_SECONDS = 86400;
export const DEFAULT_INTERVAL_SECONDS = 300;

export const INTERVAL_PRESETS = Object.freeze([
    {seconds: 30, label: '30 seconds'},
    {seconds: 60, label: '1 minute'},
    {seconds: 120, label: '2 minutes'},
    {seconds: 300, label: '5 minutes'},
    {seconds: 600, label: '10 minutes'},
    {seconds: 900, label: '15 minutes'},
    {seconds: 1800, label: '30 minutes'},
    {seconds: 3600, label: '1 hour'},
]);

export const ORDER_OPTIONS = Object.freeze([
    {id: 'shuffle', label: 'Shuffle (No Repeats)'},
    {id: 'name-asc', label: 'Name (A \u2192 Z)'},
    {id: 'name-desc', label: 'Name (Z \u2192 A)'},
    {id: 'mtime-desc', label: 'Newest First'},
]);

export const STYLE_OPTIONS = Object.freeze([
    {id: 'zoom', label: 'Fill (Zoom)'},
    {id: 'scaled', label: 'Fit (Scaled)'},
    {id: 'stretched', label: 'Stretch'},
    {id: 'centered', label: 'Center'},
    {id: 'wallpaper', label: 'Tile'},
]);

export const NEXT_SCOPE_OPTIONS = Object.freeze([
    {id: 'current-monitor', label: 'Current Monitor'},
    {id: 'all-monitors', label: 'All Monitors'},
]);

export const SOURCE_OPTIONS = Object.freeze([
    {id: 'folder', label: 'Slideshow from a folder'},
    {id: 'file', label: 'One picture or video'},
]);

export const LIVE_PAUSE_OPTIONS = Object.freeze([
    {id: 'maximized', label: 'Maximized window'},
    {id: 'fullscreen', label: 'Fullscreen window'},
    {id: 'never', label: 'Never'},
]);

export const LIVE_DECODER_OPTIONS = Object.freeze([
    {id: 'auto', label: 'Automatic (hardware)'},
    {id: 'power-saving', label: 'Power saving (integrated GPU)'},
    {id: 'software', label: 'Software only'},
]);

// renderer states as the hub reports them
export const LIVE_STATE_LABELS = Object.freeze({
    playing: 'playing',
    loading: 'starting',
    error: 'cannot be played, showing a still',
    covered: 'paused behind a window',
    hidden: 'paused, not visible',
    battery: 'paused on battery',
    'screen-off': 'paused, screen is off',
    'lock-still': 'still on the lock screen',
});

/** Text of the "Now Playing" row; live: the hub status or null */
export function describeLive(live, liveEnabled) {
    if (!liveEnabled)
        return 'Turned off.';
    if (live?.error)
        return live.error;
    if (!live?.items?.length)
        return 'No video or animation on screen.';
    return live.items
        .map(({name, state}) => `${name}: ${LIVE_STATE_LABELS[state] ?? state}`)
        .join('\n');
}

/** Subtitle of "Animate the Lock Screen"; lockFile: the lock screen's own file, or '' */
export function describeLockRow(lockFile) {
    if (!lockFile)
        return 'Off: the lock screen shows one still frame.';
    return `The lock screen has its own file, ${GLib.path_get_basename(lockFile)}, set in Lock Screen → Background. ` +
        'Clear it there to show this wallpaper.';
}

/** Status of the single file source; name: its base name, exists: it is a file */
export function describeSingleFile(name, exists, liveEnabled) {
    if (!name)
        return 'Choose a picture or video below.';
    if (!exists)
        return `File not found: ${name}`;
    if (isVideoName(name))
        return liveEnabled ? `Showing ${name}` : `${name} does not play: "Play Videos and Animations" is off.`;
    return isSupportedImage(name) ? `Showing ${name}` : `Not a picture or video: ${name}`;
}

const SUPPORTED_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.png', '.webp', '.avif', '.jxl',
    '.bmp', '.tif', '.tiff', '.svg', '.gif',
]);

const SUPPORTED_MIMES = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/jxl',
    'image/bmp', 'image/x-ms-bmp', 'image/tiff', 'image/svg+xml', 'image/gif',
]);

export function isVideoName(name) {
    const lower = String(name ?? '').toLowerCase();
    return VIDEO_EXTENSIONS.some(ext => lower.endsWith(`.${ext}`));
}

/** Clamp slideshow interval to schema bounds [10, 86400]. */
export function clampIntervalSeconds(value) {
    const num = Number(value);
    if (!Number.isFinite(num))
        return DEFAULT_INTERVAL_SECONDS;
    return Math.max(MIN_INTERVAL_SECONDS, Math.min(MAX_INTERVAL_SECONDS, Math.round(num)));
}

/** Human-readable duration formatter (e.g. 90 -> "1 min 30 sec"). */
export function formatDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (total < 60)
        return `${total} sec`;
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const parts = [];
    if (hours > 0)
        parts.push(`${hours} hr`);
    if (mins > 0)
        parts.push(`${mins} min`);
    if (secs > 0)
        parts.push(`${secs} sec`);
    return parts.join(' ');
}

/** Expand "~/", "$HOME/", and file:// URIs into a normalized filesystem path. */
export function expandFolderPath(value, homeDir = GLib.get_home_dir()) {
    const raw = String(value ?? '').trim();
    if (!raw)
        return '';
    let path = raw;
    if (raw.startsWith('file://')) {
        try {
            path = Gio.File.new_for_uri(raw).get_path() ?? '';
        } catch {
            return '';
        }
    } else if (raw === '~' || raw === '$HOME') {
        path = homeDir;
    } else if (raw.startsWith('~/') || raw.startsWith('$HOME/')) {
        path = GLib.build_filenamev([homeDir, raw.substring(raw.indexOf('/') + 1)]);
    }
    if (!path)
        return '';
    if (path.length > 1 && path.endsWith('/'))
        path = path.replace(/\/+$/, '') || '/';
    return path;
}

/** Return true if filename/MIME represents a displayable wallpaper image. */
export function isSupportedImage(name, contentType = null) {
    if (!name || typeof name !== 'string' || name.startsWith('.'))
        return false;
    const lower = name.toLowerCase();
    if (lower.endsWith('.xml'))
        return false;
    const dot = lower.lastIndexOf('.');
    if (dot > 0 && SUPPORTED_EXTENSIONS.has(lower.slice(dot)))
        return true;
    if (contentType && SUPPORTED_MIMES.has(String(contentType).toLowerCase()))
        return true;
    return false;
}

/** Safely parse background-monitor-folders JSON into a clean {connector: path} map. */
export function parseMonitorFolders(rawJson) {
    if (!rawJson || typeof rawJson !== 'string')
        return {};
    try {
        const parsed = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const out = {};
        for (const [k, v] of Object.entries(parsed)) {
            if (typeof k !== 'string' || !k.trim() || typeof v !== 'string')
                continue;
            const trimmed = v.trim();
            if (trimmed)
                out[k.trim()] = trimmed;
        }
        return out;
    } catch {
        return {};
    }
}

/** Deterministically serialize a {connector: path} map, omitting empty entries. */
export function serializeMonitorFolders(map) {
    if (!map || typeof map !== 'object')
        return '{}';
    const clean = {};
    for (const k of Object.keys(map).sort()) {
        const v = typeof map[k] === 'string' ? map[k].trim() : '';
        if (k.trim() && v)
            clean[k.trim()] = v;
    }
    return JSON.stringify(clean);
}

/**
 * Authoritative UI sensitivity & visibility matrix shared by Prefs & tests.
 *
 * @param {object} cfg
 * @param {boolean} cfg.enabled
 * @param {boolean} cfg.multiMonitor
 * @param {boolean} cfg.perMonitorFolders
 * @param {boolean} cfg.autoChange
 * @param {object} [opts]
 * @param {boolean} [opts.canAdvance]
 * @param {boolean} [opts.customIntervalSelected]
 *
 * cfg.singleFile: one file instead of a folder, so nothing to rotate;
 * cfg.liveEnabled: videos and animations play.
 */
export function computeUiState(cfg, {canAdvance = false, customIntervalSelected = false} = {}) {
    const enabled = Boolean(cfg?.enabled);
    const multiMonitor = Boolean(cfg?.multiMonitor);
    const perMonitorFolders = Boolean(cfg?.perMonitorFolders);
    const autoChange = Boolean(cfg?.autoChange);
    const singleFile = Boolean(cfg?.singleFile);
    const liveEnabled = cfg?.liveEnabled !== false;

    return {
        masterEnabled: enabled,
        nextButtonSensitive: enabled && Boolean(canAdvance),
        pauseButtonSensitive: enabled && autoChange,
        imageSourceSensitive: enabled,
        multiMonitorSensitive: enabled,
        nextScopeSensitive: enabled && multiMonitor,
        perMonitorFoldersSensitive: enabled && multiMonitor,
        folderRowsVisible: !singleFile,
        fileRowVisible: singleFile,
        rotationVisible: !singleFile,
        liveRowsSensitive: liveEnabled,
        finishVideoSensitive: liveEnabled && enabled && autoChange && !singleFile,
        monitorListVisible: multiMonitor && perMonitorFolders && !singleFile,
        monitorListSensitive: enabled && multiMonitor && perMonitorFolders,
        autoChangeSensitive: enabled,
        slideshowControlsSensitive: enabled && autoChange,
        customIntervalVisible: Boolean(customIntervalSelected),
        orderSensitive: enabled,
        displaySensitive: enabled,
        contextNextSensitive: enabled,
    };
}

/**
 * Visibility & sensitivity of the desktop right-click "Next background" item.
 */
export function computeMenuState({backgroundEnabled, contextNextEnabled, canAdvance}) {
    const visible = Boolean(backgroundEnabled) && Boolean(contextNextEnabled);
    return {
        visible,
        sensitive: visible && Boolean(canAdvance),
    };
}
