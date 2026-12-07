// Shared constants, path/image helpers, JSON mappers, and authoritative
// enable/disable UI & context-menu state evaluators for the Background Manager.
// Intentionally free of GTK/Adw and GNOME Shell imports so Shell runtime,
// GTK4 Preferences, and headless GJS unit tests share the exact same rules.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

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

const SUPPORTED_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.png', '.webp', '.avif', '.jxl',
    '.bmp', '.tif', '.tiff', '.svg', '.gif',
]);

const SUPPORTED_MIMES = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/jxl',
    'image/bmp', 'image/x-ms-bmp', 'image/tiff', 'image/svg+xml', 'image/gif',
]);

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
 */
export function computeUiState(cfg, {canAdvance = false, customIntervalSelected = false} = {}) {
    const enabled = Boolean(cfg?.enabled);
    const multiMonitor = Boolean(cfg?.multiMonitor);
    const perMonitorFolders = Boolean(cfg?.perMonitorFolders);
    const autoChange = Boolean(cfg?.autoChange);

    return {
        masterEnabled: enabled,
        nextButtonSensitive: enabled && Boolean(canAdvance),
        pauseButtonSensitive: enabled && autoChange,
        imageSourceSensitive: enabled,
        multiMonitorSensitive: enabled,
        nextScopeSensitive: enabled && multiMonitor,
        perMonitorFoldersSensitive: enabled && multiMonitor,
        monitorListVisible: multiMonitor && perMonitorFolders,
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
