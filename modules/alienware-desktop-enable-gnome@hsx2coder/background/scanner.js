// Asynchronous, bounded, symlink-safe folder scanner and deduplicated
// Gio.FileMonitor catalog for wallpaper directories.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {expandFolderPath, isSupportedImage, isVideoName} from './constants.js';

export const DEFAULT_MAX_DEPTH = 4;
export const DEFAULT_MAX_FILES = 5000;
export const MAX_TOTAL_WATCHES = 64;
export const MAX_SUBDIR_WATCHES = MAX_TOTAL_WATCHES;
export const WATCH_DEBOUNCE_MS = 1500;

const SCAN_ATTRS = [
    'standard::name',
    'standard::type',
    'standard::content-type',
    'standard::is-hidden',
    'time::modified',
    'unix::device',
    'unix::inode',
].join(',');

function enumerateChildrenAsync(dirFile, cancellable) {
    return new Promise((resolve, reject) => {
        dirFile.enumerate_children_async(
            SCAN_ATTRS,
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW,
            cancellable,
            (src, res) => {
                try {
                    resolve(src.enumerate_children_finish(res));
                } catch (e) {
                    reject(e);
                }
            },
        );
    });
}

function nextFilesAsync(enumerator, count, cancellable) {
    return new Promise((resolve, reject) => {
        enumerator.next_files_async(count, GLib.PRIORITY_LOW, cancellable, (src, res) => {
            try {
                resolve(src.next_files_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function queryRootInfoAsync(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.query_info_async(
            'standard::type,unix::device,unix::inode',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW,
            cancellable,
            (src, res) => {
                try {
                    resolve(src.query_info_finish(res));
                } catch (e) {
                    reject(e);
                }
            },
        );
    });
}

function isCancelledError(err) {
    return Boolean(err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

function dirIdentity(info, fallbackPath) {
    const dev = info?.get_attribute_uint32?.('unix::device') ?? 0;
    const ino = info?.get_attribute_uint64?.('unix::inode') ?? 0;
    if (dev || ino)
        return `${dev}:${ino}`;
    return fallbackPath;
}

/**
 * Scan a folder asynchronously for supported wallpaper images.
 * Uses unix device:inode deduplication to prevent symlink cycles, enforces
 * maxDepth and maxFiles bounds, and never blocks the main loop.
 */
export async function scanFolderAsync(rawFolderPath, {
    includeSubfolders = false,
    includeVideos = false,
    cancellable = null,
    maxDepth = DEFAULT_MAX_DEPTH,
    maxFiles = DEFAULT_MAX_FILES,
} = {}) {
    const path = expandFolderPath(rawFolderPath);
    if (!path)
        return {path: '', files: [], dirs: [], truncated: false, error: 'empty'};

    const rootFile = Gio.File.new_for_path(path);
    let rootInfo;
    try {
        rootInfo = await queryRootInfoAsync(rootFile, cancellable);
    } catch (e) {
        if (isCancelledError(e))
            return {path, files: [], dirs: [], truncated: false, error: 'cancelled'};
        return {path, files: [], dirs: [], truncated: false, error: 'missing'};
    }

    if (rootInfo.get_file_type() !== Gio.FileType.DIRECTORY)
        return {path, files: [], dirs: [], truncated: false, error: 'not-a-directory'};

    const files = [];
    const dirs = [path];
    const visitedDirs = new Set([dirIdentity(rootInfo, path)]);
    const queue = [{dirPath: path, depth: 0}];
    let queueIdx = 0;
    let truncated = false;

    while (queueIdx < queue.length && !truncated) {
        if (cancellable?.is_cancelled())
            return {path, files: [], dirs: [], truncated: false, error: 'cancelled'};

        const {dirPath, depth} = queue[queueIdx++];
        const dirFile = Gio.File.new_for_path(dirPath);
        let enumerator = null;

        try {
            enumerator = await enumerateChildrenAsync(dirFile, cancellable);
            while (!truncated) {
                if (cancellable?.is_cancelled())
                    return {path, files: [], dirs: [], truncated: false, error: 'cancelled'};

                const batch = await nextFilesAsync(enumerator, 128, cancellable);
                if (!batch || batch.length === 0)
                    break;

                for (const info of batch) {
                    const name = info.get_name();
                    if (!name || info.get_is_hidden() || name.startsWith('.'))
                        continue;

                    const ftype = info.get_file_type();
                    const childPath = GLib.build_filenamev([dirPath, name]);

                    if (ftype === Gio.FileType.DIRECTORY) {
                        if (includeSubfolders && depth < maxDepth) {
                            const id = dirIdentity(info, childPath);
                            if (!visitedDirs.has(id)) {
                                visitedDirs.add(id);
                                dirs.push(childPath);
                                queue.push({dirPath: childPath, depth: depth + 1});
                            }
                        }
                        continue;
                    }

                    if (ftype !== Gio.FileType.REGULAR && ftype !== Gio.FileType.SYMBOLIC_LINK)
                        continue;

                    const contentType = info.get_content_type();
                    if (!isSupportedImage(name, contentType) && !(includeVideos && isVideoName(name)))
                        continue;

                    const mtime = info.get_attribute_uint64('time::modified') ?? 0;
                    files.push({path: childPath, name, mtime});
                    if (files.length >= maxFiles) {
                        truncated = true;
                        break;
                    }
                }
            }
        } catch (e) {
            if (isCancelledError(e))
                return {path, files: [], dirs: [], truncated: false, error: 'cancelled'};
            if (depth === 0)
                return {path, files: [], dirs: [], truncated: false, error: e.message || 'unreadable'};
        } finally {
            try {
                enumerator?.close(null);
            } catch {}
        }
    }

    return {path, files, dirs, truncated, error: null};
}

/**
 * Maintains deduplicated async folder scans and bounded directory watches.
 */
export class FolderCatalog {
    constructor(onFolderUpdated) {
        this._onFolderUpdated = onFolderUpdated;
        this._includeSubfolders = false;
        this._includeVideos = false;
        this._destroyed = false;
        /** @type {Map<string, {cancellable: Gio.Cancellable|null, monitors: Map<string, {monitor: Gio.FileMonitor, id: number}>, debounceId: number, dirs: string[]}>} */
        this._entries = new Map();
    }

    setFolders(folderPaths, includeSubfolders, includeVideos = false) {
        if (this._destroyed)
            return;
        const subChanged = this._includeSubfolders !== Boolean(includeSubfolders) ||
            this._includeVideos !== Boolean(includeVideos);
        this._includeSubfolders = Boolean(includeSubfolders);
        this._includeVideos = Boolean(includeVideos);

        const nextSet = new Set();
        for (const p of folderPaths ?? []) {
            const expanded = expandFolderPath(p);
            if (expanded)
                nextSet.add(expanded);
        }

        for (const existing of Array.from(this._entries.keys())) {
            if (!nextSet.has(existing))
                this._removeEntry(existing);
        }

        for (const folderPath of nextSet) {
            const existing = this._entries.get(folderPath);
            if (!existing) {
                this._entries.set(folderPath, {
                    cancellable: null,
                    monitors: new Map(),
                    debounceId: 0,
                    dirs: [folderPath],
                });
                this.rescanFolder(folderPath);
            } else if (subChanged) {
                this.rescanFolder(folderPath);
            }
        }
        this._syncAllMonitors();
    }

    rescanFolder(folderPath) {
        if (this._destroyed)
            return;
        const entry = this._entries.get(folderPath);
        if (!entry)
            return;

        entry.cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        entry.cancellable = cancellable;

        scanFolderAsync(folderPath, {
            includeSubfolders: this._includeSubfolders,
            includeVideos: this._includeVideos,
            cancellable,
        }).then(result => {
            if (this._destroyed || entry.cancellable !== cancellable || result.error === 'cancelled')
                return;
            entry.cancellable = null;
            entry.dirs = result.dirs.length ? result.dirs : [folderPath];
            this._syncAllMonitors();
            this._onFolderUpdated?.(folderPath, result);
        }).catch(e => {
            if (!isCancelledError(e))
                console.warn(`[DING] Background scan failed for ${folderPath}: ${e.message}`);
        });
    }

    _syncAllMonitors() {
        const desiredByFolder = new Map();
        for (const folderPath of this._entries.keys())
            desiredByFolder.set(folderPath, new Set());

        let remaining = MAX_TOTAL_WATCHES;
        // Prioritize every configured root folder first, then add subdirectories
        // up to the global inotify budget across all entries combined.
        for (const folderPath of this._entries.keys()) {
            if (remaining <= 0)
                break;
            desiredByFolder.get(folderPath).add(folderPath);
            remaining--;
        }

        if (this._includeSubfolders && remaining > 0) {
            for (const [folderPath, entry] of this._entries.entries()) {
                if (remaining <= 0)
                    break;
                const set = desiredByFolder.get(folderPath);
                for (const dir of entry.dirs) {
                    if (remaining <= 0)
                        break;
                    if (!set.has(dir)) {
                        set.add(dir);
                        remaining--;
                    }
                }
            }
        }

        for (const [folderPath, entry] of this._entries.entries()) {
            const desiredSet = desiredByFolder.get(folderPath);
            for (const [dir, rec] of Array.from(entry.monitors.entries())) {
                if (!desiredSet.has(dir)) {
                    try {
                        rec.monitor.disconnect(rec.id);
                        rec.monitor.cancel();
                    } catch {}
                    entry.monitors.delete(dir);
                }
            }

            for (const dir of desiredSet) {
                if (entry.monitors.has(dir))
                    continue;
                try {
                    const monitor = Gio.File.new_for_path(dir).monitor_directory(Gio.FileMonitorFlags.NONE, null);
                    const id = monitor.connect('changed', (_m, _file, _other, eventType) => {
                        // Ignore ATTRIBUTE_CHANGED and mid-write CHANGED chunks;
                        // wait for CHANGES_DONE_HINT / CREATED / DELETED / MOVED_*.
                        if (eventType === Gio.FileMonitorEvent.ATTRIBUTE_CHANGED ||
                            eventType === Gio.FileMonitorEvent.CHANGED)
                            return;
                        this._scheduleRescan(folderPath, entry);
                    });
                    entry.monitors.set(dir, {monitor, id});
                } catch {
                    // Unwatchable directory (e.g. FUSE / missing): ignore quietly.
                }
            }
        }
    }

    _scheduleRescan(folderPath, entry) {
        if (this._destroyed || !this._entries.has(folderPath))
            return;
        if (entry.debounceId) {
            GLib.source_remove(entry.debounceId);
            entry.debounceId = 0;
        }
        entry.debounceId = GLib.timeout_add(GLib.PRIORITY_LOW, WATCH_DEBOUNCE_MS, () => {
            entry.debounceId = 0;
            this.rescanFolder(folderPath);
            return GLib.SOURCE_REMOVE;
        });
    }

    _removeEntry(folderPath) {
        const entry = this._entries.get(folderPath);
        if (!entry)
            return;
        this._entries.delete(folderPath);
        if (entry.debounceId) {
            GLib.source_remove(entry.debounceId);
            entry.debounceId = 0;
        }
        entry.cancellable?.cancel();
        entry.cancellable = null;
        for (const rec of entry.monitors.values()) {
            try {
                rec.monitor.disconnect(rec.id);
                rec.monitor.cancel();
            } catch {}
        }
        entry.monitors.clear();
    }

    destroy() {
        this._destroyed = true;
        for (const folderPath of Array.from(this._entries.keys()))
            this._removeEntry(folderPath);
    }
}
