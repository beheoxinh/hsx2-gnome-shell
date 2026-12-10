// Keyboard Shortcut: the undo ledger (spec §5.4). Pure: backends and the
// store are injected.
//
// Snapshot (GCM key keyboard-snapshot): {"<option id>": [{action, prior}]},
// one entry per removed or added element, written before the change it undoes.
// An option may gain entries while it stays on (G2); Optimizer would replace
// them, so the shell uses this ledger with the same change kinds.

import {KINDS, parseSnapshot, reinsert} from '../optimize/actions.js';

/** the snapshot store over the GCM settings */
export function keyboardStore(settings) {
    return {
        read: () => settings.get_string('keyboard-snapshot'),
        write: text => settings.set_string('keyboard-snapshot', text),
    };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function failText(action, e) {
    return `Could not change ${action?.key ?? 'a setting'}: ${e?.message ?? e}`;
}

export class KeyboardLedger {
    /**
     * @param {object} p
     * @param {{read(): string, write(text: string): void}} p.store
     * @param {{settings}} p.backends
     */
    constructor({store, backends}) {
        this._store = store;
        this._backends = backends;
    }

    _read() {
        return parseSnapshot(this._store.read());
    }

    /** writes only a real change, so an empty '' default stays '' */
    _write(snap) {
        for (const id of Object.keys(snap)) {
            if (!snap[id]?.length)
                delete snap[id];
        }
        if (!same(snap, this._read()))
            this._store.write(JSON.stringify(snap));
    }

    async _probe(action) {
        const kind = KINDS[action?.kind];
        if (!kind)
            return {available: false, reason: `Unknown change kind ${action?.kind}`, atTarget: false};
        try {
            return await kind.probe(action, this._backends);
        } catch (e) {
            return {available: false, reason: `${e?.message ?? e}`, atTarget: false};
        }
    }

    /** @returns {{action, prior}[]} the entries of option `id` */
    entries(id) {
        return this._read()[id] ?? [];
    }

    /**
     * Move each action to its target, saving its prior first. An action at its
     * target is skipped. A write that fails is undone and its entry dropped;
     * the entry stays if the undo fails too.
     *
     * @param {string} id option id
     * @param {object[]} actions
     * @returns {Promise<string[]>} failures
     */
    async apply(id, actions) {
        const failures = [];
        for (const action of actions) {
            const probe = await this._probe(action);
            if (!probe.available) {
                failures.push(probe.reason);
                continue;
            }
            if (probe.atTarget)
                continue;
            const kind = KINDS[action.kind];
            let entry;
            try {
                entry = {action, prior: await kind.capture(action, this._backends)};
                if (action.kind === 'gsetting-list') {
                    const order = this._knownOrder(action, entry.prior.before);
                    if (!same(order, entry.prior.before))
                        entry.prior.order = order;
                }
            } catch (e) {
                failures.push(failText(action, e));
                continue;
            }
            const snap = this._read();
            (snap[id] ??= []).push(entry);
            this._write(snap);
            try {
                await kind.write(action, this._backends);
            } catch (e) {
                failures.push(failText(action, e));
                try {
                    await kind.revert(action, entry.prior, this._backends);
                    this._drop(id, entry);
                } catch (e2) {
                    failures.push(`Undo also failed: ${failText(action, e2)}`);
                }
            }
        }
        return failures;
    }

    /**
     * The list order as it was before any entry on this key: an earlier entry
     * (of any option) saw the list before its own removal, a later one only
     * after it. Without this, two options that removed neighbours and are
     * released first-applied-first put them back swapped.
     */
    _knownOrder(action, before) {
        let order = before;
        for (const list of Object.values(this._read())) {
            for (const {action: a, prior} of Array.isArray(list) ? list : []) {
                if (a?.kind !== 'gsetting-list' || a.schema !== action.schema ||
                    a.path !== action.path || a.key !== action.key)
                    continue;
                let merged = [...(prior?.order ?? prior?.before ?? [])];
                for (const e of order) {
                    if (!merged.includes(e))
                        merged = reinsert(merged, e, order);
                }
                order = merged;
            }
        }
        return order;
    }

    _drop(id, entry) {
        const snap = this._read();
        const list = snap[id] ?? [];
        const i = list.findIndex(e => same(e, entry));
        if (i >= 0)
            list.splice(i, 1);
        this._write(snap);
    }

    /**
     * Give back what option `id` changed, except what an option still needs.
     * `owner(action, prior)` names the option that needs an entry: `id` keeps
     * it, another id takes it over, null lets it go back. Entries go back last
     * first. A single-key entry goes back only while the key is still at the
     * target, so a later change by the user stays. An entry whose setting is
     * no longer installed is dropped; one whose undo fails is kept.
     *
     * @param {string} id option id
     * @param {(action: object, prior: object) => string|null} owner
     * @returns {Promise<string[]>} failures
     */
    async release(id, owner) {
        const snap = this._read();
        const entries = snap[id] ?? [];
        const stay = [];
        const back = [];
        let moved = false;
        for (const entry of entries) {
            const to = owner(entry.action, entry.prior);
            if (to === id) {
                stay.push(entry);
            } else if (to) {
                (snap[to] ??= []).push(entry);
                moved = true;
            } else {
                back.push(entry);
            }
        }
        if (!back.length && !moved)
            return [];
        snap[id] = [...stay, ...back];
        this._write(snap);

        const failures = [];
        const kept = new Set();
        for (const entry of [...back].reverse()) {
            const probe = await this._probe(entry.action);
            if (!probe.available)
                continue;
            if (entry.action.kind === 'gsetting' && !probe.atTarget)
                continue;
            try {
                await KINDS[entry.action.kind].revert(entry.action, entry.prior, this._backends);
            } catch (e) {
                failures.push(failText(entry.action, e));
                kept.add(entry);
            }
        }
        const latest = this._read();
        latest[id] = (latest[id] ?? []).filter(e => !back.some(b => same(b, e)) || [...kept].some(k => same(k, e)));
        this._write(latest);
        return failures;
    }
}
