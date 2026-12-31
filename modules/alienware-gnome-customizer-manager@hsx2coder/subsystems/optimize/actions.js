/**
 * Gnome Optimize › apply and restore. The Optimizer runs in prefs only. The
 * shell imports KINDS and parseSnapshot for the Keyboard Shortcut ledger
 * (subsystems/keyboard/ledger.js). Backends are injected (backends.js has the
 * real ones), so this file imports no Gio and runs under plain gjs with fakes.
 *
 * Snapshot (GCM key optimize-snapshot): {"<item id>": [{i, action, prior}]}.
 * An entry carries the action it undoes, so Restore works from the snapshot
 * alone, even after the item left the catalog. Entries are written before the
 * first change of an item (write-ahead) and a second apply keeps them.
 */

/** @returns {object} the snapshot; {} for bad JSON or anything but an object */
export function parseSnapshot(text) {
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

/** the snapshot store over the GCM settings */
export function settingsStore(settings) {
    return {
        read: () => settings.get_string('optimize-snapshot'),
        write: text => settings.set_string('optimize-snapshot', text),
    };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function gsettingOpen(action, backends) {
    const s = backends.settings.open(action.schema, action.dir ?? null, action.path ?? null);
    if (!s)
        return {reason: `The settings ${action.schema} are not installed`};
    if (!s.has(action.key))
        return {reason: `The settings ${action.schema} have no key ${action.key}`};
    return {s};
}

/**
 * One entry per action kind:
 *   probe(action) → {available, reason, atTarget}
 *   capture(action) → prior state
 *   write(action) moves to the target
 *   revert(action, prior) moves back to the prior
 *   resetWithout(action) undoes an action that has no snapshot entry; a kind
 *   without it cannot be undone then, because its prior is unknown
 *   changed(action, prior), optional: part of the change is still in place
 *   although the action is not at its target (a write that stopped halfway);
 *   such an entry is kept and undone like one at its target
 */
export const KINDS = {
    gsetting: {
        async probe(action, backends) {
            const {s, reason} = gsettingOpen(action, backends);
            if (!s)
                return {available: false, reason, atTarget: false};
            return {available: true, reason: null, atTarget: same(s.get(action.key), action.target)};
        },
        async capture(action, backends) {
            const {s} = gsettingOpen(action, backends);
            return {value: s.get(action.key), userSet: s.isUserSet(action.key)};
        },
        async write(action, backends) {
            const {s} = gsettingOpen(action, backends);
            await s.set(action.key, action.type, action.target);
        },
        // action.restore 'default': the prior is not worth giving back (a
        // broken value the action repaired), so the undo resets the key
        async revert(action, prior, backends) {
            const {s} = gsettingOpen(action, backends);
            if (prior.userSet && action.restore !== 'default')
                await s.set(action.key, action.type, prior.value);
            else
                await s.reset(action.key);
        },
        async resetWithout(action, backends) {
            const {s} = gsettingOpen(action, backends);
            await s.reset(action.key);
        },
    },
};

/**
 * Put `element` back into `list` next to the neighbours it had in `before`:
 * after the nearest earlier one still present, else before the nearest later
 * one, else at the end. Undoing removals one by one in any order this way
 * gives back the order of `before`.
 *
 * @param {string[]} list
 * @param {string} element
 * @param {string[]} before the list as it was when `element` was removed
 * @returns {string[]} a new list
 */
export function reinsert(list, element, before) {
    if (list.includes(element))
        return [...list];
    const out = [...list];
    const at = before.indexOf(element);
    for (let i = at - 1; at >= 0 && i >= 0; i--) {
        const j = out.indexOf(before[i]);
        if (j >= 0) {
            out.splice(j + 1, 0, element);
            return out;
        }
    }
    for (let i = at + 1; at >= 0 && i < before.length; i++) {
        const j = out.indexOf(before[i]);
        if (j >= 0) {
            out.splice(j, 0, element);
            return out;
        }
    }
    out.push(element);
    return out;
}

function listOf(s, action) {
    const value = s.get(action.key);
    if (!Array.isArray(value))
        throw new Error(`${action.key} is not a list`);
    return value;
}

/**
 * One element of an `as` key: {schema, dir, path, key, remove: [e], add: [e]}.
 * Prior: {before: the whole list, userSet}. The undo touches only the
 * elements of the action, so other changes to the list are kept; a list that
 * ends up equal to its default is reset instead of written.
 */
KINDS['gsetting-list'] = {
    async probe(action, backends) {
        const {s, reason} = gsettingOpen(action, backends);
        if (!s)
            return {available: false, reason, atTarget: false};
        const list = listOf(s, action);
        return {
            available: true,
            reason: null,
            atTarget: action.remove.every(e => !list.includes(e)) && action.add.every(e => list.includes(e)),
        };
    },
    async capture(action, backends) {
        const {s} = gsettingOpen(action, backends);
        return {before: listOf(s, action), userSet: s.isUserSet(action.key)};
    },
    async write(action, backends) {
        const {s} = gsettingOpen(action, backends);
        const list = listOf(s, action);
        const next = list.filter(e => !action.remove.includes(e));
        for (const e of action.add) {
            if (!next.includes(e))
                next.push(e);
        }
        if (!same(next, list))
            await s.set(action.key, 'as', next);
    },
    async changed(action, prior, backends) {
        const {s} = gsettingOpen(action, backends);
        const list = listOf(s, action);
        return action.remove.some(e => !list.includes(e)) || action.add.some(e => list.includes(e));
    },
    async revert(action, prior, backends) {
        const {s} = gsettingOpen(action, backends);
        const list = listOf(s, action);
        let next = list.filter(e => !action.add.includes(e));
        for (const e of action.remove)
            next = reinsert(next, e, prior.order ?? prior.before);
        if (same(next, list))
            return;
        const def = s.defaultValue?.(action.key);
        if (def !== undefined && same(next, def))
            await s.reset(action.key);
        else
            await s.set(action.key, 'as', next);
    },
};

const ENABLED = ['enabled', 'enabled-runtime'];
const MASKED = ['masked', 'masked-runtime'];

async function unitState(action, backends) {
    if (!backends.units)
        throw new Error('Services cannot be changed from here');
    const st = await backends.units.state(action.unit);
    if (!st)
        throw new Error(`The service ${action.unit} is not installed`);
    return st;
}

/** disable: not enabled and stopped; mask: masked and stopped */
function unitAtTarget(action, st) {
    const off = action.mode === 'mask' ? MASKED.includes(st.fileState) : !ENABLED.includes(st.fileState);
    return off && !st.active;
}

KINDS.unit = {
    async probe(action, backends) {
        return {available: true, reason: null, atTarget: unitAtTarget(action, await unitState(action, backends))};
    },
    async capture(action, backends) {
        const {fileState, active} = await unitState(action, backends);
        return {fileState, active};
    },
    /** file change, then stop; after a failed stop, changed() lets the
     * Optimizer take the file change back and report an undo that fails */
    async write(action, backends) {
        const units = backends.units;
        const st = await unitState(action, backends);
        const mask = action.mode === 'mask';
        if (mask ? !MASKED.includes(st.fileState) : ENABLED.includes(st.fileState))
            await (mask ? units.mask(action.unit) : units.disable(action.unit));
        if (st.active)
            await units.stop(action.unit);
    },
    /** the file change of this action is still in place: masked, or no longer enabled */
    async changed(action, prior, backends) {
        const st = await unitState(action, backends);
        return action.mode === 'mask'
            ? MASKED.includes(st.fileState) && !MASKED.includes(prior.fileState)
            : ENABLED.includes(prior.fileState) && !ENABLED.includes(st.fileState);
    },
    /** back to the prior, touching only what differs from it now */
    async revert(action, prior, backends) {
        const units = backends.units;
        const st = await unitState(action, backends);
        if (action.mode === 'mask') {
            if (MASKED.includes(st.fileState) && !MASKED.includes(prior.fileState))
                await units.unmask(action.unit);
        } else if (ENABLED.includes(prior.fileState) && !ENABLED.includes(st.fileState)) {
            await units.enable(action.unit);
        }
        if (prior.active && !st.active)
            await units.start(action.unit);
    },
    // no resetWithout: the state before an unrecorded change is unknown
};

function cursorOf(backends) {
    if (!backends.cursor)
        throw new Error('The pointer theme cannot be changed from here');
    return backends.cursor;
}

/** target: the pointer theme in use is a still copy made by cursor.js */
KINDS.cursor = {
    async probe(action, backends) {
        const cursor = cursorOf(backends);
        const {theme} = await cursor.current();
        const info = await cursor.info(theme);
        if (info.stillOf)
            return {available: true, reason: null, atTarget: true};
        if (!info.found)
            return {available: false, reason: `The pointer theme ${theme} was not found`, atTarget: false};
        if (!info.animated)
            return {available: false, reason: `The pointer theme ${theme} has no animated pointers`, atTarget: false};
        return {available: true, reason: null, atTarget: false};
    },
    async capture(action, backends) {
        const {theme, userSet} = await cursorOf(backends).current();
        return {theme, userSet};
    },
    async write(action, backends) {
        const cursor = cursorOf(backends);
        const {theme} = await cursor.current();
        const built = await cursor.build(theme);
        if (!built.animated)
            throw new Error(`The pointer theme ${theme} has no animated pointers`);
        await cursor.set(built.name);
    },
    /** switch back first, then delete the still copy that is no longer in use */
    async revert(action, prior, backends) {
        const cursor = cursorOf(backends);
        const {theme} = await cursor.current();
        if (prior.userSet)
            await cursor.set(prior.theme);
        else
            await cursor.reset();
        if ((await cursor.info(theme)).stillOf)
            await cursor.remove(theme);
    },
    /** the still copy names its base theme, so it can be undone without an entry */
    async resetWithout(action, backends) {
        const cursor = cursorOf(backends);
        const {theme} = await cursor.current();
        const {stillOf} = await cursor.info(theme);
        if (!stillOf)
            return;
        await cursor.set(stillOf);
        await cursor.remove(theme);
    },
};

function kindOf(action) {
    const kind = KINDS[action?.kind];
    if (!kind)
        throw new Error(`Unknown change kind ${action?.kind}`);
    return kind;
}

function failText(action, e) {
    const what = action.key ?? action.unit ?? 'the pointer theme';
    return `Could not change ${what}: ${e?.message ?? e}`;
}

const IN_PROGRESS = 'This change is already in progress';

export class Optimizer {
    /**
     * @param {object} p
     * @param {object[]} p.catalog items (catalog.js)
     * @param {{read(): string, write(text: string): void}} p.store snapshot store
     * @param {{settings, units?, cursor?}} p.backends
     */
    constructor({catalog, store, backends}) {
        this._catalog = catalog;
        this._store = store;
        this._backends = backends;
        this._busy = new Set(); // item ids with an apply or restore in flight
        this._runs = 0; // counts applies and restores, so a slow status() sees one started
    }

    _read() {
        return parseSnapshot(this._store.read());
    }

    _write(snap) {
        const text = JSON.stringify(snap);
        if (text !== this._store.read())
            this._store.write(text);
    }

    async _probe(action) {
        try {
            return await kindOf(action).probe(action, this._backends);
        } catch (e) {
            return {available: false, reason: `${e?.message ?? e}`, atTarget: false};
        }
    }

    async _probeAll(actions) {
        const probes = [];
        for (const action of actions)
            probes.push(await this._probe(action));
        return probes;
    }

    /** probe of an entry's action, reusing the item's probe when it is the same action */
    async _probeEntry(entry, actions, probes) {
        return same(entry.action, actions?.[entry.i]) ? probes[entry.i] : this._probe(entry.action);
    }

    /** an entry whose action is off its target but partly still in place */
    async _changed(entry) {
        const kind = KINDS[entry.action?.kind];
        if (!kind?.changed)
            return false;
        try {
            return await kind.changed(entry.action, entry.prior, this._backends);
        } catch {
            return false;
        }
    }

    /**
     * Applied: every action at its target. Partly applied: some are, or an
     * entry's change is partly still in place. Any other entry whose action is
     * no longer at its target was undone elsewhere (or never written): it is
     * dropped, so Restore never undoes a later choice. The drop is skipped when
     * an apply or restore started while this ran, since the probes are older.
     */
    async status(item) {
        const runs = this._runs;
        const before = JSON.stringify(this._read()[item.id] ?? null);
        const probes = await this._probeAll(item.actions);
        const unavailable = probes.find(p => !p.available);
        let entries = this._read()[item.id] ?? [];
        const kept = [];
        let moved = false;
        for (const entry of entries) {
            if ((await this._probeEntry(entry, item.actions, probes)).atTarget) {
                kept.push(entry);
            } else if (await this._changed(entry)) {
                kept.push(entry);
                moved = true;
            }
        }
        const unchanged = () => this._runs === runs && !this._busy.has(item.id) &&
            JSON.stringify(this._read()[item.id] ?? null) === before;
        if (kept.length !== entries.length && unchanged()) {
            entries = kept;
            const latest = this._read();
            if (kept.length)
                latest[item.id] = kept;
            else
                delete latest[item.id];
            this._write(latest);
        }
        const at = probes.map(p => p.atTarget);
        const applied = at.length > 0 && at.every(Boolean);
        const some = at.some(Boolean) || moved;
        const hasEntry = i => entries.some(e => e.i === i && same(e.action, item.actions[i]));
        const restorable = some && item.actions.every((a, i) =>
            !at[i] || hasEntry(i) || !!kindOf(a).resetWithout);
        return {
            applied,
            partial: !applied && some,
            available: !unavailable,
            reason: unavailable?.reason ?? null,
            restorable,
        };
    }

    async apply(item) {
        if (this._busy.has(item.id))
            throw new Error(IN_PROGRESS);
        this._busy.add(item.id);
        try {
            const probes = await this._probeAll(item.actions);
            const unavailable = probes.find(p => !p.available);
            if (unavailable)
                throw new Error(unavailable.reason);
            if (probes.every(p => p.atTarget))
                return; // nothing to change, and a snapshot of the target is no prior

            this._runs++;
            // write-ahead: every prior is saved before the first change
            const snap = this._read();
            const entries = [];
            for (const [i, action] of item.actions.entries()) {
                const old = (snap[item.id] ?? []).find(e => e.i === i && same(e.action, action));
                entries.push(old ?? {i, action, prior: await kindOf(action).capture(action, this._backends)});
            }
            snap[item.id] = entries;
            this._write(snap);

            for (const [i, action] of item.actions.entries()) {
                if (probes[i].atTarget)
                    continue;
                try {
                    await kindOf(action).write(action, this._backends);
                } catch (e) {
                    const message = failText(action, e);
                    const left = await this._revert(item.id, item.actions);
                    throw new Error(left.length ? `${message}. Undo also failed: ${left.join('; ')}` : message);
                }
            }
        } finally {
            this._busy.delete(item.id);
        }
    }

    async restore(item) {
        if (this._busy.has(item.id))
            throw new Error(IN_PROGRESS);
        this._busy.add(item.id);
        this._runs++;
        try {
            const left = await this._revert(item.id, item.actions);
            if (left.length)
                throw new Error(left.join('; '));
        } finally {
            this._busy.delete(item.id);
        }
    }

    /**
     * Undo an item, last action first: entries go back to their prior; with
     * `actions`, an action without an entry is reset when its kind can. Only
     * actions still at their target, or whose entry's change is partly still
     * in place, are touched. The item's entries are dropped, except those
     * whose undo failed.
     * @param {string} id item id
     * @param {object[]|null} actions the catalog actions, null for entries only
     * @returns {Promise<string[]>} failures, empty when everything went back
     */
    async _revert(id, actions) {
        const entries = this._read()[id] ?? [];
        const steps = actions
            ? actions.map((action, i) => ({action, entry: entries.find(e => e.i === i && same(e.action, action))}))
            : entries.map(entry => ({action: entry.action, entry}));
        const failed = [];
        const keep = [];
        for (const {action, entry} of steps.reverse()) {
            if (!(await this._probe(action)).atTarget && !(entry && await this._changed(entry)))
                continue;
            try {
                const kind = kindOf(action);
                if (entry)
                    await kind.revert(action, entry.prior, this._backends);
                else if (kind.resetWithout)
                    await kind.resetWithout(action, this._backends);
            } catch (e) {
                failed.push(failText(action, e));
                if (entry)
                    keep.push(entry);
            }
        }
        const latest = this._read();
        if (keep.length)
            latest[id] = keep.sort((a, b) => a.i - b.i);
        else
            delete latest[id];
        this._write(latest);
        return failed;
    }

    async applyRecommended() {
        const done = [];
        const failed = [];
        for (const item of this._catalog) {
            if (!item.recommended)
                continue;
            const st = await this.status(item);
            if (!st.available || st.applied)
                continue;
            try {
                await this.apply(item);
                done.push(item.id);
            } catch (e) {
                failed.push({id: item.id, message: `${e?.message ?? e}`});
            }
        }
        return {done, failed};
    }

    /** undoes every snapshot entry, also of items no longer in the catalog */
    async restoreAll() {
        const done = [];
        const failed = [];
        for (const id of Object.keys(this._read())) {
            if (this._busy.has(id)) {
                failed.push({id, message: IN_PROGRESS});
                continue;
            }
            this._busy.add(id);
            this._runs++;
            try {
                const left = await this._revert(id, null);
                if (left.length)
                    failed.push({id, message: left.join('; ')});
                else
                    done.push(id);
            } finally {
                this._busy.delete(id);
            }
        }
        return {done, failed};
    }
}
