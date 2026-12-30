// Pure, headless-testable playlist, multi-monitor distinct assignment,
// quarantine, and idle-gating scheduler logic for the Background Manager.
import {clampIntervalSeconds} from './constants.js';

const NAME_COLLATOR = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});

/**
 * Gate automatic slideshow ticks so zero work happens when the screen is off,
 * locked, shielded, has 0 monitors, paused, or running a fullscreen app.
 */
export function shouldRunAutoTick({
    enabled,
    autoChange,
    paused,
    locked,
    shieldActive,
    monitorsOff,
    fullscreen,
    pauseFullscreen,
    monitorCount,
}) {
    if (!enabled || !autoChange || paused)
        return false;
    if (locked || shieldActive || monitorsOff)
        return false;
    if (!monitorCount || monitorCount <= 0)
        return false;
    if (pauseFullscreen && fullscreen)
        return false;
    return true;
}

/**
 * Compute remaining seconds until nextDueUs; returns 0 if already overdue.
 *
 * @param {number} nowUs monotonic microseconds
 * @param {number} nextDueUs target monotonic microseconds (0 = unset)
 * @param {number} intervalSeconds configured interval in seconds
 */
export function computeNextDelaySeconds(nowUs, nextDueUs, intervalSeconds) {
    const interval = clampIntervalSeconds(intervalSeconds);
    if (!nextDueUs || nextDueUs <= 0)
        return interval;
    const remainingUs = nextDueUs - nowUs;
    if (remainingUs <= 0)
        return 0;
    return Math.max(1, Math.min(interval, Math.ceil(remainingUs / 1_000_000)));
}

function sortFiles(files, order) {
    const copy = files.slice();
    if (order === 'name-asc') {
        copy.sort((a, b) => NAME_COLLATOR.compare(a.name, b.name) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    } else if (order === 'name-desc') {
        copy.sort((a, b) => NAME_COLLATOR.compare(b.name, a.name) || (b.path < a.path ? -1 : b.path > a.path ? 1 : 0));
    } else if (order === 'mtime-desc') {
        copy.sort((a, b) => (b.mtime - a.mtime) || NAME_COLLATOR.compare(a.name, b.name));
    }
    return copy;
}

export class PlaylistEngine {
    constructor({order = 'shuffle', rng = Math.random} = {}) {
        this._order = order || 'shuffle';
        this._rng = typeof rng === 'function' ? rng : Math.random;
        /** @type {Map<string, Array<{path: string, name: string, mtime: number}>>} */
        this._catalogs = new Map();
        /** @type {Map<string, Array<{path: string, name: string, mtime: number}>>} */
        this._sortedCache = new Map();
        /** @type {Set<string>} */
        this._badFiles = new Set();
        /** @type {Map<string, string[]>} */
        this._queues = new Map();
        /** @type {Map<string, number>} */
        this._cursors = new Map();
        /** @type {Map<string, string>} */
        this._lastPicked = new Map();
        /** @type {Map<string, string>} */
        this._assignments = new Map();
        /** @type {Map<string, string>} what a slot that went away was showing */
        this._left = new Map();
    }

    get order() {
        return this._order;
    }

    setOrder(order) {
        const next = order || 'shuffle';
        if (this._order === next)
            return false;
        this._order = next;
        this._sortedCache.clear();
        this._queues.clear();
        this._cursors.clear();
        return true;
    }

    hasCatalog(folderPath) {
        return this._catalogs.has(folderPath);
    }

    /**
     * Update file catalog for a folder. Preserves still-existing assignments
     * and returns true if any active assignment pointed to a deleted file.
     */
    setFolderFiles(folderPath, files) {
        if (!folderPath)
            return false;
        const list = Array.isArray(files) ? files.slice() : [];
        this._catalogs.set(folderPath, list);
        this._sortedCache.delete(folderPath);

        const validPaths = new Set(list.map(f => f.path));

        // Clear quarantine for files inside this folder so fixed/replaced files
        // get a fresh chance after a folder rescan.
        const prefix = folderPath === '/' ? '/' : `${folderPath}/`;
        for (const bad of Array.from(this._badFiles)) {
            if (bad.startsWith(prefix))
                this._badFiles.delete(bad);
        }

        const q = this._queues.get(folderPath);
        if (q) {
            const filtered = q.filter(p => validPaths.has(p));
            this._queues.set(folderPath, filtered);
        }

        let invalidated = false;
        for (const [slotKey, assigned] of this._assignments.entries()) {
            if (!validPaths.has(assigned) && assigned.startsWith(prefix)) {
                this._assignments.delete(slotKey);
                invalidated = true;
            }
        }
        return invalidated;
    }

    removeFolder(folderPath) {
        this._catalogs.delete(folderPath);
        this._sortedCache.delete(folderPath);
        this._queues.delete(folderPath);
        this._cursors.delete(folderPath);
        this._lastPicked.delete(folderPath);
    }

    pruneFolders(activeFolderPaths) {
        const activeSet = new Set(activeFolderPaths ?? []);
        for (const folderPath of Array.from(this._catalogs.keys())) {
            if (!activeSet.has(folderPath))
                this.removeFolder(folderPath);
        }
        for (const folderPath of Array.from(this._queues.keys())) {
            if (!activeSet.has(folderPath))
                this.removeFolder(folderPath);
        }
    }

    getFolderCount(folderPath) {
        return this.getUsableFiles(folderPath).length;
    }

    getUsableFiles(folderPath) {
        if (!folderPath)
            return [];
        const cached = this._sortedCache.get(folderPath);
        if (cached)
            return cached;
        const raw = this._catalogs.get(folderPath);
        if (!raw || raw.length === 0)
            return [];
        const usable = raw.filter(f => !this._badFiles.has(f.path));
        const ordered = this._order === 'shuffle' ? usable : sortFiles(usable, this._order);
        this._sortedCache.set(folderPath, ordered);
        return ordered;
    }

    markBad(filePath) {
        if (!filePath)
            return;
        this._badFiles.add(filePath);
        this._sortedCache.clear();
        for (const [folderPath, q] of this._queues.entries())
            this._queues.set(folderPath, q.filter(p => p !== filePath));
        for (const [folderPath, last] of this._lastPicked.entries()) {
            if (last === filePath) {
                const cur = this._cursors.get(folderPath) ?? 0;
                if (cur > 0)
                    this._cursors.set(folderPath, cur - 1);
                this._lastPicked.delete(folderPath);
            }
        }
        for (const [slotKey, assigned] of this._assignments.entries()) {
            if (assigned === filePath)
                this._assignments.delete(slotKey);
        }
    }

    getAssignment(slotKey) {
        return this._assignments.get(slotKey) ?? null;
    }

    _refillShuffleQueue(folderPath, usablePaths) {
        const bag = usablePaths.slice();
        for (let i = bag.length - 1; i > 0; i--) {
            const j = Math.floor(this._rng() * (i + 1));
            const tmp = bag[i];
            bag[i] = bag[j];
            bag[j] = tmp;
        }
        // Prevent back-to-back repeat across bag boundary when pool >= 2.
        const last = this._lastPicked.get(folderPath);
        if (bag.length >= 2 && last && bag[bag.length - 1] === last) {
            const swapIdx = 0;
            const tmp = bag[bag.length - 1];
            bag[bag.length - 1] = bag[swapIdx];
            bag[swapIdx] = tmp;
        }
        this._queues.set(folderPath, bag);
        return bag;
    }

    _pickNext(folderPath, avoidSet = null) {
        const usable = this.getUsableFiles(folderPath);
        if (usable.length === 0)
            return null;
        const usablePaths = usable.map(f => f.path);
        const usableSet = new Set(usablePaths);

        if (this._order === 'shuffle') {
            let queue = (this._queues.get(folderPath) ?? []).filter(p => usableSet.has(p));
            if (queue.length === 0)
                queue = this._refillShuffleQueue(folderPath, usablePaths);

            let pickIdx = -1;
            if (avoidSet && avoidSet.size > 0) {
                for (let i = queue.length - 1; i >= 0; i--) {
                    if (!avoidSet.has(queue[i])) {
                        pickIdx = i;
                        break;
                    }
                }
                if (pickIdx === -1) {
                    // Refill a fresh bag if remaining items in current bag are all currently displayed.
                    const fresh = this._refillShuffleQueue(folderPath, usablePaths);
                    for (let i = fresh.length - 1; i >= 0; i--) {
                        if (!avoidSet.has(fresh[i])) {
                            pickIdx = i;
                            break;
                        }
                    }
                    queue = fresh;
                }
            }

            if (pickIdx === -1)
                pickIdx = queue.length - 1;

            const chosen = queue.splice(pickIdx, 1)[0];
            this._queues.set(folderPath, queue);
            this._lastPicked.set(folderPath, chosen);
            return chosen;
        }

        // Deterministic ordered modes (name-asc / name-desc / mtime-desc)
        const n = usablePaths.length;
        const last = this._lastPicked.get(folderPath);
        const lastPos = last ? usablePaths.indexOf(last) : -1;
        let cursor = lastPos >= 0
            ? (lastPos + 1) % n
            : (this._cursors.get(folderPath) ?? 0);
        if (cursor >= n || cursor < 0)
            cursor = 0;

        let chosen = null;
        for (let step = 0; step < n; step++) {
            const idx = (cursor + step) % n;
            const candidate = usablePaths[idx];
            if (!avoidSet || !avoidSet.has(candidate)) {
                chosen = candidate;
                this._cursors.set(folderPath, (idx + 1) % n);
                break;
            }
        }
        if (!chosen) {
            chosen = usablePaths[cursor];
            this._cursors.set(folderPath, (cursor + 1) % n);
        }
        this._lastPicked.set(folderPath, chosen);
        return chosen;
    }

    /**
     * Reconcile active slots against slotSpecs, preserving valid current
     * assignments or restoring savedAssignments (unless changeOnStartup is true).
     */
    syncSlots(slotSpecs, {savedAssignments = null, changeOnStartup = false} = {}) {
        const specs = Array.isArray(slotSpecs) ? slotSpecs : [];
        const activeKeys = new Set(specs.map(s => s.slotKey));
        const changedSlots = [];

        // Drop slots no longer present, remembering their wallpaper for when
        // the monitor is plugged in again.
        for (const key of Array.from(this._assignments.keys())) {
            if (!activeKeys.has(key)) {
                this._left.set(key, this._assignments.get(key));
                this._assignments.delete(key);
            }
        }

        // Precompute usable sets per folder for O(1) validation.
        const usableMap = new Map();
        const getSet = folderPath => {
            if (!usableMap.has(folderPath))
                usableMap.set(folderPath, new Set(this.getUsableFiles(folderPath).map(f => f.path)));
            return usableMap.get(folderPath);
        };

        // Pass 1: validate existing assignments (or restore saved state).
        // If a folder's initial async scan hasn't finished yet, keep its parked
        // assignment untouched so lock/unlock never wipes active wallpapers.
        const usedOnOtherSlots = new Set();
        for (const {slotKey, folderPath} of specs) {
            if (!this._catalogs.has(folderPath)) {
                const parked = this._assignments.get(slotKey);
                if (parked)
                    usedOnOtherSlots.add(parked);
                continue;
            }
            const set = getSet(folderPath);
            if (!set.size) {
                if (this._assignments.has(slotKey)) {
                    this._assignments.delete(slotKey);
                    changedSlots.push(slotKey);
                }
                continue;
            }

            const current = this._assignments.get(slotKey);
            if (current && set.has(current)) {
                usedOnOtherSlots.add(current);
                continue;
            }

            if (current && !set.has(current))
                this._assignments.delete(slotKey);

            // what it showed last in this session, else what was saved at login
            const left = this._left.get(slotKey);
            this._left.delete(slotKey);
            const candidate = left ?? (changeOnStartup ? null : savedAssignments?.[slotKey]);
            if (typeof candidate === 'string' && set.has(candidate) &&
                (!usedOnOtherSlots.has(candidate) || set.size === 1)) {
                this._assignments.set(slotKey, candidate);
                usedOnOtherSlots.add(candidate);
                changedSlots.push(slotKey);
            }
        }

        // Pass 2: pick wallpapers for any remaining unassigned slots with images.
        for (const {slotKey, folderPath} of specs) {
            if (this._assignments.has(slotKey) || !this._catalogs.has(folderPath))
                continue;
            const set = getSet(folderPath);
            if (!set.size)
                continue;
            const avoid = new Set(usedOnOtherSlots);
            if (changeOnStartup && savedAssignments && typeof savedAssignments[slotKey] === 'string' && set.size >= 2)
                avoid.add(savedAssignments[slotKey]);
            let chosen = this._pickNext(folderPath, avoid);
            if (!chosen)
                chosen = this._pickNext(folderPath, usedOnOtherSlots);
            if (chosen) {
                this._assignments.set(slotKey, chosen);
                usedOnOtherSlots.add(chosen);
                changedSlots.push(slotKey);
            }
        }

        return {
            changedSlots,
            assignments: new Map(this._assignments),
        };
    }

    /**
     * Advance specified targetSlotKeys to fresh images while keeping other active
     * slots distinct whenever the folder pool allows.
     */
    advance(targetSlotKeys, slotSpecs) {
        const specs = Array.isArray(slotSpecs) ? slotSpecs : [];
        const targets = new Set(targetSlotKeys ?? specs.map(s => s.slotKey));
        const changedSlots = [];

        for (const {slotKey, folderPath} of specs) {
            // a folder still being scanned (right after an unlock) keeps what it shows
            if (!targets.has(slotKey) || !this._catalogs.has(folderPath))
                continue;
            const usable = this.getUsableFiles(folderPath);
            if (usable.length === 0) {
                if (this._assignments.has(slotKey)) {
                    this._assignments.delete(slotKey);
                    changedSlots.push(slotKey);
                }
                continue;
            }

            const prev = this._assignments.get(slotKey) ?? null;
            if (usable.length === 1) {
                if (prev !== usable[0].path) {
                    this._assignments.set(slotKey, usable[0].path);
                    changedSlots.push(slotKey);
                }
                continue;
            }

            const avoid = new Set();
            if (prev)
                avoid.add(prev);
            for (const other of specs) {
                if (other.slotKey === slotKey)
                    continue;
                const otherPath = this._assignments.get(other.slotKey);
                if (otherPath)
                    avoid.add(otherPath);
            }

            // If pool isn't large enough to avoid every other monitor, still strictly
            // prioritize avoiding this slot's own previous wallpaper.
            let chosen = this._pickNext(folderPath, avoid);
            if (!chosen || chosen === prev) {
                const onlyPrev = prev ? new Set([prev]) : null;
                chosen = this._pickNext(folderPath, onlyPrev);
            }

            if (chosen && chosen !== prev) {
                this._assignments.set(slotKey, chosen);
                changedSlots.push(slotKey);
            }
        }

        return {
            changedSlots,
            assignments: new Map(this._assignments),
        };
    }

    /** True if at least one active slot can meaningfully advance/load an image. */
    canAdvance(slotSpecs) {
        for (const {slotKey, folderPath} of slotSpecs ?? []) {
            const count = this.getUsableFiles(folderPath).length;
            if (count >= 2 || (count === 1 && !this._assignments.has(slotKey)))
                return true;
        }
        return false;
    }

    exportState() {
        const assignments = {};
        for (const [k, v] of this._assignments.entries())
            assignments[k] = v;
        const queues = {};
        for (const [k, v] of this._queues.entries())
            queues[k] = v.slice();
        const cursors = {};
        for (const [k, v] of this._cursors.entries())
            cursors[k] = v;
        const lastPicked = {};
        for (const [k, v] of this._lastPicked.entries())
            lastPicked[k] = v;
        return {order: this._order, assignments, queues, cursors, lastPicked};
    }

    importState(state) {
        if (!state || typeof state !== 'object')
            return;
        this._sortedCache.clear();
        // the order is a setting, which may have changed since this was saved:
        // the queues and cursors of another order are dropped
        const sameOrder = typeof state.order !== 'string' || state.order === this._order;
        this._assignments.clear();
        if (state.assignments && typeof state.assignments === 'object') {
            for (const [k, v] of Object.entries(state.assignments)) {
                if (typeof v === 'string' && v)
                    this._assignments.set(k, v);
            }
        }
        this._queues.clear();
        if (sameOrder && state.queues && typeof state.queues === 'object') {
            for (const [k, v] of Object.entries(state.queues)) {
                if (Array.isArray(v))
                    this._queues.set(k, v.filter(x => typeof x === 'string' && x));
            }
        }
        this._cursors.clear();
        if (sameOrder && state.cursors && typeof state.cursors === 'object') {
            for (const [k, v] of Object.entries(state.cursors)) {
                if (Number.isInteger(v) && v >= 0)
                    this._cursors.set(k, v);
            }
        }
        this._lastPicked.clear();
        if (state.lastPicked && typeof state.lastPicked === 'object') {
            for (const [k, v] of Object.entries(state.lastPicked)) {
                if (typeof v === 'string' && v)
                    this._lastPicked.set(k, v);
            }
        }
    }
}
