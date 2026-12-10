// Keyboard Shortcut: one reconcile pass (spec §5.4). Gives back what an option
// no longer needs, clears what the active options forbid, syncs the runtime
// parts, and writes keyboard-status when its text changes. Pure: settings,
// the ledger and the runtime parts are injected.

import {KEYS, OPTIONS} from './rules.js';
import {ownerOf, planConflicts, problemsOf, statusEntry} from './planner.js';

const IDS = OPTIONS.map(o => o.id);
const text = e => `${e?.message ?? e}`;

export class KeyboardController {
    /**
     * @param {object} p
     * @param {{getBoolean(k: string): boolean, getStrv(k: string): string[],
     *   getString(k: string): string, setString(k: string, v: string): void}} p.gcm
     * @param {import('./ledger.js').KeyboardLedger} p.ledger
     * @param {() => object[]} p.readRefs
     * @param {(refs: object[], o: {fixOverlayKey: boolean}) => object} p.readWorld
     * @param {{ctrlShift: {sync(on: boolean): string|null}, screenshot: {sync(on: boolean): string|null}}} p.runtime
     */
    constructor({gcm, ledger, readRefs, readWorld, runtime}) {
        this._gcm = gcm;
        this._ledger = ledger;
        this._readRefs = readRefs;
        this._readWorld = readWorld;
        this._runtime = runtime;
        this._running = null;
        this._done = null;
        this._dirty = false;
        this._fix = false;
        this._stopped = false;
    }

    /**
     * Run a pass. A call while a pass runs makes that pass loop once more and
     * returns the same promise.
     *
     * @param {{fixOverlayKey?: boolean}} [o] repair an empty overlay-key in this pass
     * @returns {Promise<void>}
     */
    reconcile({fixOverlayKey = false} = {}) {
        if (this._stopped)
            return Promise.resolve();
        this._fix ||= fixOverlayKey;
        if (this._running) {
            this._dirty = true;
            return this._running;
        }
        // stored before the pass starts, so a call from inside the pass joins it
        const running = new Promise(resolve => {
            this._done = resolve;
        });
        this._running = running;
        this._loop();
        return running;
    }

    async _loop() {
        try {
            do {
                this._dirty = false;
                const fix = this._fix;
                this._fix = false;
                await this._pass(fix);
            } while (this._dirty && !this._stopped);
        } catch (e) {
            console.error(`[gnome-customizer-manager] keyboard pass failed: ${text(e)}`);
        } finally {
            const done = this._done;
            this._running = null;
            this._done = null;
            done();
        }
    }

    stop() {
        this._stopped = true;
    }

    async _pass(fixOverlayKey) {
        const g = this._gcm;
        const on = Object.fromEntries(OPTIONS.map(o => [o.id, g.getBoolean(o.key)]));
        const opts = {arm: g.getStrv(KEYS.arm), screenshotKey: g.getStrv(KEYS.screenshotKey)[0] ?? null};
        const active = IDS.filter(id => on[id]);
        const r = Object.fromEntries(IDS.map(id => [id, {problem: null, warning: null, runtimeProblem: null, failures: []}]));

        for (const id of IDS) {
            try {
                const owner = (action, prior) => ownerOf(action, prior, {active, self: id, opts});
                r[id].failures.push(...await this._ledger.release(id, owner));
            } catch (e) {
                r[id].runtimeProblem ??= text(e);
            }
            if (this._stopped)
                return;
        }

        let world = null;
        if (active.length) {
            try {
                world = this._readWorld(this._readRefs(), {fixOverlayKey});
            } catch (e) {
                for (const id of active)
                    r[id].runtimeProblem ??= `Could not read the settings: ${text(e)}`;
            }
        }
        for (const id of world ? active : []) {
            try {
                Object.assign(r[id], problemsOf(id, world, opts));
                r[id].failures.push(...await this._ledger.apply(id, planConflicts(id, world, opts)));
            } catch (e) {
                r[id].runtimeProblem ??= text(e);
            }
            if (this._stopped)
                return;
        }

        const keyProblem = problemsOf('screenshot', null, opts).problem;
        this._sync('ctrl-shift', 'ctrlShift', on['ctrl-shift'], r);
        this._sync('screenshot', 'screenshot', on.screenshot && !keyProblem, r);

        const status = {};
        for (const id of IDS)
            status[id] = statusEntry({on: on[id], ...r[id], entries: this._ledger.entries(id)});
        const next = JSON.stringify(status);
        if (next !== g.getString(KEYS.status))
            g.setString(KEYS.status, next);
    }

    _sync(id, part, want, r) {
        try {
            const problem = this._runtime[part]?.sync(want) ?? null;
            r[id].runtimeProblem ??= problem;
        } catch (e) {
            r[id].runtimeProblem ??= text(e);
        }
    }
}
